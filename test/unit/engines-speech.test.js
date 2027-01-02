// Browser speech engines under Node: stt-webspeech.js, tts-browser.js and tts-audio.js against scripted fakes of
// SpeechRecognition, speechSynthesis and AudioContext, with fake timers.
//
//   node --test "test/unit/engines-speech.test.js"
//
// The engines read the language registry (web/js/core/languages.js). The unit tests pin it to a small fixed table
// through a module hook, so they test the engines and not the registry's data; the last test runs the engines
// against the real registry when it is on disk.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { register } from 'node:module';

const FAKE_LANGUAGES = `
const LANGS = {
  en: { code: 'en', region: 'US', s: { ws: 'en-US' } },
  hi: { code: 'hi', region: 'IN', s: { ws: 'hi-IN' } },
  ja: { code: 'ja', region: 'JP', s: { ws: 'ja-JP' } },
  ar: { code: 'ar', region: 'SA', s: { ws: 'ar-SA' } },
  'zh-Hans': { code: 'zh-Hans', region: 'CN', s: { ws: 'cmn-Hans-CN' } },
  'pt-BR': { code: 'pt-BR', region: 'BR', s: { ws: 'pt-BR' } },
  sa: { code: 'sa', region: 'IN', s: {} },
};
export const LANGUAGES = Object.values(LANGS);
export const getLang = (code) => LANGS[code];
export const resolveLang = (tag) => LANGS[tag] || LANGS[String(tag).split('-')[0]] || null;
export const supports = (code, engine) => Boolean(LANGS[code]?.s?.[engine]);
`;
const HOOK = `
const FAKE = 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(FAKE_LANGUAGES)});
export async function resolve(specifier, context, next) {
  if (/core\\/languages\\.js$/.test(specifier) && !String(context.parentURL || '').includes('real-registry')) {
    return { url: FAKE, shortCircuit: true };
  }
  return next(specifier, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(HOOK)}`);

const stt = await import('../../web/js/engines/stt-webspeech.js');
const tts = await import('../../web/js/engines/tts-browser.js');
const audio = await import('../../web/js/engines/tts-audio.js');

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

/** Let promise continuations run (setImmediate is never mocked here). */
const flush = async (rounds = 3) => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
};

const fakeStore = (values = {}) => ({ get: (path) => values[path] });

/** Replace a global for one test. */
// The engines are exercised as Chrome runs them unless a test installs another browser: there the speech
// services of the browser are Google's.
const CHROME = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';
Object.defineProperty(globalThis, 'navigator', { value: { userAgent: CHROME, language: 'en-US', languages: ['en-US'], onLine: true }, configurable: true, writable: true });

function setGlobal(t, name, value) {
  const had = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  t.after(() => {
    if (had) Object.defineProperty(globalThis, name, had); else delete globalThis[name];
  });
}

function fakeTimers(t, apis = ['setTimeout', 'setInterval', 'Date']) {
  mock.timers.enable({ apis, now: 1_700_000_000_000 });
  t.after(() => mock.timers.reset());
  return mock.timers;
}

/** A recognition result list as browsers deliver it. entries: [text, isFinal, confidence?] */
function results(...entries) {
  return entries.map(([transcript, isFinal, confidence = isFinal ? 0.9 : 0.1, extra = {}]) => Object.assign(
    [{ transcript, confidence }],
    { isFinal: Boolean(isFinal), ...extra },
  ));
}

/** Scripted SpeechRecognition: records what the engine does; the test plays the browser's part. */
function makeRecognition({ modern = false, availability = null, install = null } = {}) {
  class FakeRecognition {
    static instances = [];
    static availableCalls = [];
    static installCalls = [];
    constructor() {
      this.calls = [];
      this.running = false;
      FakeRecognition.instances.push(this);
    }
    start(...args) {
      if (this.running) throw Object.assign(new Error('already started'), { name: 'InvalidStateError' });
      if (FakeRecognition.startThrows) throw Object.assign(new Error('busy'), { name: 'InvalidStateError' });
      this.running = true;
      this.startArgs = args;
      this.calls.push('start');
    }
    stop() { this.calls.push('stop'); }
    abort() { this.calls.push('abort'); }
    // --- the browser's side ---
    emitStart() { this.onstart?.({}); this.onaudiostart?.({}); }
    emitResult(list, resultIndex = 0) { this.onresult?.({ resultIndex, results: list }); }
    emitError(error) { this.onerror?.({ error }); }
    emitEnd() { this.running = false; this.onend?.({}); }
    static get last() { return FakeRecognition.instances[FakeRecognition.instances.length - 1]; }
  }
  if (modern) {
    // The unprefixed, current interface: start(track), phrases, on-device members.
    Object.defineProperty(FakeRecognition.prototype, 'phrases', {
      get() { return this._phrases || []; },
      set(value) { this._phrases = value; },
      configurable: true,
    });
    Object.defineProperty(FakeRecognition.prototype, 'unspokenPunctuation', {
      get() { return this._punctuation || false; },
      set(value) { this._punctuation = value; },
      configurable: true,
    });
  }
  if (availability) {
    FakeRecognition.available = async (options) => {
      FakeRecognition.availableCalls.push(options);
      const status = availability[options.langs[0]];
      if (status instanceof Error) throw status;
      return status || 'unavailable';
    };
    FakeRecognition.install = async (options) => {
      FakeRecognition.installCalls.push(options);
      if (install) return install(options, availability);
      availability[options.langs[0]] = 'available';
      return true;
    };
  }
  return FakeRecognition;
}

class FakePhrase {
  constructor(phrase, boost) { this.phrase = phrase; this.boost = boost; }
}

/** Collects everything listen() reports. */
function recorder() {
  const log = { interim: [], finals: [], metas: [], states: [], errors: [] };
  return {
    log,
    callbacks: {
      onInterim: (text) => log.interim.push(text),
      onFinal: (text, meta) => { log.finals.push(text); log.metas.push(meta); },
      onState: (state) => log.states.push(state),
      onError: (err) => log.errors.push(err),
    },
  };
}

/** Start listening with a fake recogniser installed; returns once the first session has been started. */
async function startListening(t, { Recognition = makeRecognition(), store = fakeStore(), opts = {}, legacyOnly = false } = {}) {
  fakeTimers(t);
  stt.resetOnDevice();
  setGlobal(t, legacyOnly ? 'webkitSpeechRecognition' : 'SpeechRecognition', Recognition);
  if (legacyOnly) setGlobal(t, 'SpeechRecognition', undefined);
  const { log, callbacks } = recorder();
  const engine = stt.createWebSpeechStt({ store });
  const handle = engine.listen({ lang: 'hi', ...callbacks, ...opts });
  await flush();
  return { Recognition, handle, log, engine };
}

// ---------------------------------------------------------------------------------------------
// stt-webspeech: descriptor
// ---------------------------------------------------------------------------------------------

test('webspeech descriptor: shape, availability and language support', (t) => {
  const [descriptor] = stt.engines;
  assert.equal(stt.engines.length, 1);
  assert.equal(descriptor.id, 'webspeech');
  assert.equal(descriptor.kind, 'stt');
  assert.equal(descriptor.modes.listen, true);
  assert.equal(typeof descriptor.create, 'function');
  assert.equal(descriptor.needs, undefined);

  setGlobal(t, 'SpeechRecognition', undefined);
  setGlobal(t, 'webkitSpeechRecognition', undefined);
  assert.equal(descriptor.available(), false);
  assert.equal(descriptor.modes.track, false);
  globalThis.webkitSpeechRecognition = makeRecognition();
  assert.equal(descriptor.available(), true, 'the prefixed constructor (Safari) counts');
  assert.equal(descriptor.modes.track, false, 'a prefixed-only browser cannot take a track');

  assert.equal(descriptor.supports('hi'), true);
  assert.equal(descriptor.supports('zh-Hans'), true);
  assert.equal(descriptor.supports('sa'), false, 'a language without a Web Speech tag');
  assert.equal(descriptor.supports('xx'), false);
  assert.equal(descriptor.supports('auto'), false, 'the API cannot detect the language');
  assert.equal(stt.speechTag('hi'), 'hi-IN');
  assert.equal(stt.speechTag('zh-Hans'), 'cmn-Hans-CN');
  assert.equal(stt.speechTag('hi-IN'), 'hi-IN', 'resolved through the registry aliases');
  assert.equal(stt.speechTag(''), null);
});

test('webspeech: track support is detected conservatively', (t) => {
  setGlobal(t, 'SpeechRecognition', makeRecognition({ modern: false }));
  assert.equal(stt.canRecognizeTracks(), false, 'no `phrases` attribute: an old Chrome, Android, ChromeOS');
  globalThis.SpeechRecognition = makeRecognition({ modern: true });
  assert.equal(stt.canRecognizeTracks(), true);
  assert.equal(stt.engines[0].modes.track, true);
});

// ---------------------------------------------------------------------------------------------
// stt-webspeech: results
// ---------------------------------------------------------------------------------------------

test('webspeech: configures the recogniser, reports interim and final text', async (t) => {
  const { Recognition, log } = await startListening(t);
  const rec = Recognition.last;
  assert.equal(Recognition.instances.length, 1);
  assert.deepEqual(rec.calls, ['start']);
  assert.deepEqual(rec.startArgs, [], 'the microphone: plain start()');
  assert.equal(rec.lang, 'hi-IN');
  assert.equal(rec.continuous, true);
  assert.equal(rec.interimResults, true);
  assert.equal(rec.processLocally, undefined, 'cloud recognition is not flagged as local');
  assert.deepEqual(log.states, ['starting']);

  rec.emitStart();
  assert.deepEqual(log.states, ['starting', 'listening']);

  rec.emitResult(results(['नम', false]));
  rec.emitResult(results(['नमस्ते दु', false]));
  assert.deepEqual(log.interim, ['नम', 'नमस्ते दु']);
  assert.deepEqual(log.finals, []);

  rec.emitResult(results([' नमस्ते दुनिया ', true, 0.87]));
  assert.deepEqual(log.finals, ['नमस्ते दुनिया'], 'trimmed');
  assert.deepEqual(log.metas[0], { lang: 'hi-IN', where: 'google', confidence: 0.87 });
  assert.equal(log.interim.at(-1), '', 'the interim line is cleared once the utterance is final');

  // A second utterance in the same session: two results, the first already delivered.
  rec.emitResult(results(['नमस्ते दुनिया', true], ['आप कैसे', false]), 1);
  rec.emitResult(results(['नमस्ते दुनिया', true], ['आप कैसे हैं', true]), 1);
  assert.deepEqual(log.finals, ['नमस्ते दुनिया', 'आप कैसे हैं']);
  assert.deepEqual(log.errors, []);
});

test('webspeech: a final is never delivered twice', async (t) => {
  const { Recognition, log } = await startListening(t);
  const rec = Recognition.last;
  rec.emitStart();
  const list = results(['one', true], ['two', true]);
  rec.emitResult(list, 0);
  rec.emitResult(list, 0);                     // the whole list again (Android does this)
  rec.emitResult(results(['one', true], ['two', true], ['three', false]), 0);
  rec.emitResult(results(['one', true], ['two', true], ['three', true]), 1);
  rec.emitResult(results(['one', true], ['two', true], ['three', true]), 2);
  assert.deepEqual(log.finals, ['one', 'two', 'three']);

  // Empty finals are dropped; a final that arrives before an earlier result is final does not hide that one.
  rec.emitResult(results(['one', true], ['two', true], ['three', true], ['   ', true], ['four', false], ['five', true]), 3);
  assert.deepEqual(log.finals, ['one', 'two', 'three', 'five']);
  assert.equal(log.interim.at(-1), 'four');
  rec.emitResult(results(['one', true], ['two', true], ['three', true], ['   ', true], ['four', true], ['five', true]), 4);
  assert.deepEqual(log.finals, ['one', 'two', 'three', 'five', 'four']);
});

test('webspeech: result timestamps become wall-clock t0/t1 where the browser reports them', async (t) => {
  const { Recognition, log } = await startListening(t);
  const rec = Recognition.last;
  mock.timers.tick(40);
  rec.emitStart();                             // audio starts 40 ms after start()
  const base = Date.now();
  rec.emitResult(results(['timed', true, 0.5, { speechStartTime: 1.25, speechEndTime: 2.5 }]));
  assert.equal(log.metas[0].t0, base + 1250);
  assert.equal(log.metas[0].t1, base + 2500);
});

test('webspeech on Android: growing "finals" with confidence 0 are interim; the last one is delivered once', async (t) => {
  setGlobal(t, 'navigator', { userAgent: 'Mozilla/5.0 (Linux; Android 16; Pixel 9) Chrome/150.0 Mobile' });
  const { Recognition, log } = await startListening(t);
  const rec = Recognition.last;
  rec.emitStart();
  rec.emitResult(results(['hello', true, 0]));
  rec.emitResult(results(['hello there', true, 0]));
  assert.deepEqual(log.finals, [], 'not final yet');
  assert.deepEqual(log.interim, ['hello', 'hello there']);
  rec.emitResult(results(['hello there friend', true, 0.93]));
  assert.deepEqual(log.finals, ['hello there friend']);
  rec.emitEnd();
  assert.deepEqual(log.finals, ['hello there friend'], 'nothing is repeated when the session ends');

  // A session that ends without a real final: what it had is the utterance.
  mock.timers.tick(stt.RESTART_MS);
  const next = Recognition.last;
  assert.notEqual(next, rec);
  next.emitStart();
  next.emitResult(results(['see you', true, 0]));
  next.emitEnd();
  assert.deepEqual(log.finals, ['hello there friend', 'see you']);
  assert.equal(log.interim.at(-1), '');
});

// ---------------------------------------------------------------------------------------------
// stt-webspeech: restart and back-off
// ---------------------------------------------------------------------------------------------

test('webspeech: restarts after the browser ends a healthy session', async (t) => {
  const { Recognition, log } = await startListening(t);
  const first = Recognition.last;
  first.emitStart();
  first.emitResult(results(['hello', true]));
  first.emitEnd();
  assert.equal(Recognition.instances.length, 1, 'not immediately');
  mock.timers.tick(stt.RESTART_MS - 1);
  assert.equal(Recognition.instances.length, 1);
  mock.timers.tick(1);
  assert.equal(Recognition.instances.length, 2, 'a fresh recogniser after 250 ms');
  assert.deepEqual(Recognition.last.calls, ['start']);
  assert.equal(Recognition.last.lang, 'hi-IN');
  assert.deepEqual(log.states, ['starting', 'listening'], 'the gap between healthy sessions is not reported');

  // A long silent session ('no-speech') is healthy too.
  const second = Recognition.last;
  second.emitStart();
  mock.timers.tick(8000);
  second.emitError('no-speech');
  second.emitEnd();
  mock.timers.tick(stt.RESTART_MS);
  assert.equal(Recognition.instances.length, 3);
  assert.deepEqual(log.errors, [], "'no-speech' is never reported");
});

test('webspeech: backs off while sessions keep failing, and recovers', async (t) => {
  const { Recognition, log } = await startListening(t);
  const delays = [];
  for (let i = 0; i < 8; i++) {
    const rec = Recognition.last;
    rec.emitError('aborted');                 // another page took the recogniser: ends at once, no result
    rec.emitEnd();
    const count = Recognition.instances.length;
    let waited = 0;
    while (Recognition.instances.length === count && waited < 20000) { mock.timers.tick(50); waited += 50; }
    delays.push(waited);
  }
  assert.deepEqual(delays, [250, 500, 1000, 2000, 4000, 8000, 8000, 8000]);
  assert.equal(stt.BACKOFF_MAX_MS, 8000);
  assert.deepEqual(log.errors, [], "'aborted' is never reported");
  assert.equal(log.states.at(-1), 'reconnecting');

  // One healthy session and the delay is short again.
  const rec = Recognition.last;
  rec.emitStart();
  assert.equal(log.states.at(-1), 'listening');
  rec.emitResult(results(['back', true]));
  rec.emitEnd();
  mock.timers.tick(stt.RESTART_MS);
  assert.equal(Recognition.last.calls[0], 'start');
  assert.notEqual(Recognition.last, rec);
});

test('webspeech: a start() that throws is retried with back-off', async (t) => {
  const Recognition = makeRecognition();
  Recognition.startThrows = true;
  const { log } = await startListening(t, { Recognition });
  assert.equal(Recognition.instances.length, 1);
  assert.equal(log.states.at(-1), 'reconnecting');
  mock.timers.tick(250);
  assert.equal(Recognition.instances.length, 2);
  Recognition.startThrows = false;
  mock.timers.tick(500);
  assert.equal(Recognition.instances.length, 3);
  assert.deepEqual(Recognition.last.calls, ['start']);
  assert.deepEqual(log.errors, []);
});

// ---------------------------------------------------------------------------------------------
// stt-webspeech: errors
// ---------------------------------------------------------------------------------------------

test('webspeech: error codes are mapped; fatal ones stop listening', async (t) => {
  const fatal = [
    ['not-allowed', 'mic-denied'],
    ['service-not-allowed', 'mic-denied'],
    ['language-not-supported', 'unsupported-language'],
    ['audio-capture', 'mic-unavailable'],
  ];
  fakeTimers(t);
  for (const [browserCode, appCode] of fatal) {
    stt.resetOnDevice();
    const Recognition = makeRecognition();
    globalThis.SpeechRecognition = Recognition;
    const { log, callbacks } = recorder();
    stt.createWebSpeechStt({ store: fakeStore() }).listen({ lang: 'hi', ...callbacks });
    await flush();
    const rec = Recognition.last;
    rec.emitStart();
    rec.emitError(browserCode);
    rec.emitEnd();
    mock.timers.tick(60000);
    assert.equal(log.errors.length, 1, browserCode);
    assert.equal(log.errors[0].name, 'AppError');
    assert.equal(log.errors[0].code, appCode, browserCode);
    assert.notEqual(log.errors[0].data.retrying, true);
    assert.equal(log.states.at(-1), 'stopped', browserCode);
    assert.equal(Recognition.instances.length, 1, `${browserCode}: no restart`);
  }
  delete globalThis.SpeechRecognition;
});

test('webspeech: a network outage is reported once and listening recovers by itself', async (t) => {
  const { Recognition, log } = await startListening(t);
  for (let i = 0; i < 3; i++) {
    const rec = Recognition.last;
    rec.emitStart();
    rec.emitError('network');
    rec.emitEnd();
    mock.timers.tick(8000);
  }
  assert.equal(Recognition.instances.length, 4, 'still trying');
  assert.equal(log.errors.length, 1, 'one report for the whole outage');
  assert.equal(log.errors[0].code, 'network');
  assert.equal(log.errors[0].data.retrying, true);
  assert.ok(log.states.includes('reconnecting'));

  const rec = Recognition.last;
  rec.emitStart();
  rec.emitResult(results(['online again', true]));
  assert.deepEqual(log.finals, ['online again']);
  rec.emitError('network');
  assert.equal(log.errors.length, 2, 'a new outage after a recovery is reported again');

  // An error code this module does not know is reported the same way, under a code of its own.
  rec.emitEnd();
  mock.timers.tick(8000);
  Recognition.last.emitError('bad-grammar');
  assert.equal(log.errors.at(-1).code, 'stt-failed');
  assert.equal(log.errors.at(-1).data.reason, 'bad-grammar');
  assert.equal(log.errors.at(-1).data.retrying, true);
});

test('webspeech: unsupported language and missing API fail with codes, not strings', async (t) => {
  fakeTimers(t);
  setGlobal(t, 'SpeechRecognition', makeRecognition());
  let { log, callbacks } = recorder();
  const handle = stt.createWebSpeechStt({ store: fakeStore() }).listen({ lang: 'sa', ...callbacks });
  assert.deepEqual(log.errors, [], 'nothing is reported before the caller has the handle');
  await flush();
  assert.equal(log.errors[0].code, 'unsupported-language');
  assert.equal(log.errors[0].data.lang, 'sa');
  assert.equal(log.states.at(-1), 'stopped');
  assert.equal(handle.state, 'stopped');
  assert.equal(globalThis.SpeechRecognition.instances.length, 0);

  globalThis.SpeechRecognition = undefined;
  setGlobal(t, 'webkitSpeechRecognition', undefined);
  ({ log, callbacks } = recorder());
  stt.createWebSpeechStt({ store: fakeStore() }).listen({ lang: 'hi', ...callbacks });
  await flush();
  assert.equal(log.errors[0].code, 'not-supported');
});

test('webspeech: a throwing callback does not break listening', async (t) => {
  t.mock.method(console, 'error', () => {});
  let finals = 0;
  const { Recognition } = await startListening(t, { opts: { onFinal: () => { finals += 1; throw new Error('ui bug'); } } });
  const rec = Recognition.last;
  rec.emitStart();
  rec.emitResult(results(['a', true]));
  rec.emitResult(results(['a', true], ['b', true]), 1);
  assert.equal(finals, 2);
  rec.emitEnd();
  mock.timers.tick(stt.RESTART_MS);
  assert.equal(Recognition.instances.length, 2);
});

// ---------------------------------------------------------------------------------------------
// stt-webspeech: pause / resume / stop / abort
// ---------------------------------------------------------------------------------------------

test('webspeech: pause() releases the recogniser and nothing in flight is delivered', async (t) => {
  const { Recognition, handle, log } = await startListening(t);
  const rec = Recognition.last;
  rec.emitStart();
  rec.emitResult(results(['half a sent', false]));
  handle.pause();
  assert.deepEqual(rec.calls, ['start', 'abort']);
  assert.equal(log.states.at(-1), 'paused');
  assert.equal(log.interim.at(-1), '', 'the interim line is cleared');

  // What the aborted recogniser still sends (the app's own voice, typically) is dropped.
  rec.emitResult(results(['half a sentence', true]));
  rec.emitError('aborted');
  rec.emitEnd();
  mock.timers.tick(60000);
  assert.deepEqual(log.finals, []);
  assert.deepEqual(log.errors, []);
  assert.equal(Recognition.instances.length, 1, 'no restart while paused');

  handle.resume();
  assert.equal(log.states.at(-1), 'starting');
  mock.timers.tick(stt.RESUME_MS - 1);
  assert.equal(Recognition.instances.length, 1);
  mock.timers.tick(1);
  assert.equal(Recognition.instances.length, 2, 'listening again 200 ms after resume()');
  const next = Recognition.last;
  next.emitStart();
  next.emitResult(results(['after the pause', true]));
  assert.deepEqual(log.finals, ['after the pause']);
  assert.equal(log.states.at(-1), 'listening');

  handle.pause();
  handle.pause();                                // idempotent
  assert.deepEqual(next.calls, ['start', 'abort']);
});

test('webspeech: resume() waits for the aborted recogniser to end (bounded)', async (t) => {
  const { Recognition, handle } = await startListening(t);
  const rec = Recognition.last;
  rec.emitStart();
  handle.pause();
  handle.resume();
  mock.timers.tick(stt.RESUME_MS);
  assert.equal(Recognition.instances.length, 1, 'the old recogniser still holds the microphone');
  rec.emitEnd();
  assert.equal(Recognition.instances.length, 2, 'started the moment it let go');

  // A browser that never reports 'end' after abort() cannot block listening for more than a second.
  const second = Recognition.last;
  second.emitStart();
  handle.pause();
  handle.resume();
  mock.timers.tick(stt.RESUME_MS);
  assert.equal(Recognition.instances.length, 2);
  mock.timers.tick(1000);
  assert.equal(Recognition.instances.length, 3);
});

test('webspeech: pause during a restart gap keeps the engine off until resume', async (t) => {
  const { Recognition, handle } = await startListening(t);
  const rec = Recognition.last;
  rec.emitStart();
  rec.emitResult(results(['x', true]));
  rec.emitEnd();
  handle.pause();                                // between two sessions
  mock.timers.tick(5000);
  assert.equal(Recognition.instances.length, 1);
  handle.resume();
  mock.timers.tick(stt.RESUME_MS);
  assert.equal(Recognition.instances.length, 2);
});

test('webspeech: stop() delivers what was being said, then stops for good', async (t) => {
  const { Recognition, handle, log } = await startListening(t);
  const rec = Recognition.last;
  rec.emitStart();
  rec.emitResult(results(['last wor', false]));
  handle.stop();
  assert.deepEqual(rec.calls, ['start', 'stop'], 'stop(), not abort(): the recogniser finalises the utterance');
  rec.emitResult(results(['last words', true]));
  rec.emitEnd();
  assert.deepEqual(log.finals, ['last words']);
  assert.equal(log.states.at(-1), 'stopped');
  mock.timers.tick(60000);
  assert.equal(Recognition.instances.length, 1, 'no restart');
  handle.resume();
  handle.stop();
  mock.timers.tick(60000);
  assert.equal(Recognition.instances.length, 1);
});

test('webspeech: stop() does not wait forever for a recogniser that never ends', async (t) => {
  const { Recognition, handle, log } = await startListening(t);
  Recognition.last.emitStart();
  handle.stop();
  assert.notEqual(log.states.at(-1), 'stopped');
  mock.timers.tick(1500);
  assert.equal(log.states.at(-1), 'stopped');
  assert.ok(Recognition.last.calls.includes('abort'));
});

test('webspeech: abort() ends at once and silences every later event', async (t) => {
  const { Recognition, handle, log } = await startListening(t);
  const rec = Recognition.last;
  rec.emitStart();
  handle.abort();
  assert.deepEqual(rec.calls, ['start', 'abort']);
  assert.equal(log.states.at(-1), 'stopped');
  rec.emitResult(results(['too late', true]));
  rec.emitError('network');
  rec.emitEnd();
  mock.timers.tick(60000);
  assert.deepEqual(log.finals, []);
  assert.deepEqual(log.errors, []);
  assert.equal(Recognition.instances.length, 1);

  // abort() before the start-up has finished: the recogniser is never created.
  const second = recorder();
  const early = stt.createWebSpeechStt({ store: fakeStore() }).listen({ lang: 'hi', ...second.callbacks });
  early.abort();
  await flush();
  assert.equal(Recognition.instances.length, 1);
  assert.deepEqual(second.log.errors, []);
});

// ---------------------------------------------------------------------------------------------
// stt-webspeech: MediaStreamTrack input
// ---------------------------------------------------------------------------------------------

function fakeTrack(overrides = {}) {
  const listeners = new Map();
  return {
    kind: 'audio',
    readyState: 'live',
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
    end() { this.readyState = 'ended'; listeners.get('ended')?.(); },
    listeners,
    ...overrides,
  };
}

test('webspeech: a track is handed to start() where the browser takes one, on every restart', async (t) => {
  const track = fakeTrack();
  const { Recognition, log } = await startListening(t, { Recognition: makeRecognition({ modern: true }), opts: { track } });
  const rec = Recognition.last;
  assert.deepEqual(rec.startArgs, [track]);
  rec.emitStart();
  rec.emitResult(results(['from the tab', true]));
  rec.emitEnd();
  mock.timers.tick(stt.RESTART_MS);
  assert.deepEqual(Recognition.last.startArgs, [track]);
  assert.notEqual(Recognition.last, rec);

  // The shared tab was closed: the recogniser finishes and listening stops.
  Recognition.last.emitStart();
  track.end();
  assert.ok(Recognition.last.calls.includes('stop'));
  Recognition.last.emitEnd();
  assert.equal(log.states.at(-1), 'stopped');
  assert.equal(track.listeners.size, 0, 'the track listener is removed');
  mock.timers.tick(60000);
  assert.equal(Recognition.instances.length, 2);
});

test('webspeech: without track support the microphone is used — unless the track is required', async (t) => {
  const track = fakeTrack();
  const legacy = await startListening(t, { Recognition: makeRecognition({ modern: false }), opts: { track } });
  assert.deepEqual(legacy.Recognition.last.startArgs, [], 'plain start(): the default microphone');
  assert.deepEqual(legacy.log.errors, []);
  legacy.handle.abort();

  const { log, callbacks } = recorder();
  stt.createWebSpeechStt({ store: fakeStore() }).listen({ lang: 'hi', track, requireTrack: true, ...callbacks });
  await flush();
  assert.equal(log.errors[0].code, 'not-supported');
  assert.equal(log.errors[0].data.feature, 'speech-track');
  assert.equal(legacy.Recognition.instances.length, 1, 'the microphone is not opened instead of the tab');
});

test('webspeech: a track that is not live audio is refused', async (t) => {
  const { Recognition, log } = await startListening(t, {
    Recognition: makeRecognition({ modern: true }),
    opts: { track: fakeTrack({ readyState: 'ended' }) },
  });
  assert.equal(log.errors[0].code, 'no-audio-track');
  assert.equal(Recognition.instances.length, 0);
});

// ---------------------------------------------------------------------------------------------
// stt-webspeech: on-device recognition, local-only, phrases, truthful `where`
// ---------------------------------------------------------------------------------------------

test('webspeech: onDevice() asks the browser per language and remembers the answer', async (t) => {
  stt.resetOnDevice();
  const Recognition = makeRecognition({ modern: true, availability: { 'hi-IN': 'available', 'en-US': 'downloadable', 'ja-JP': new TypeError('boom') } });
  setGlobal(t, 'SpeechRecognition', Recognition);
  assert.equal(stt.onDeviceCached('hi'), undefined);
  assert.equal(await stt.onDevice('hi'), 'available');
  assert.deepEqual(Recognition.availableCalls[0], { langs: ['hi-IN'], processLocally: true });
  assert.equal(await stt.onDevice('en'), 'downloadable');
  assert.equal(await stt.onDevice('ar'), 'unavailable');
  assert.equal(await stt.onDevice('ja'), 'unavailable', 'a throwing available() is "unavailable", not an exception');
  assert.equal(await stt.onDevice('sa'), 'unavailable', 'no Web Speech tag');
  assert.equal(stt.onDeviceCached('hi'), 'available');
  assert.equal(stt.onDeviceCached('en'), 'downloadable');

  // A browser without the API.
  stt.resetOnDevice();
  globalThis.SpeechRecognition = makeRecognition();
  assert.equal(await stt.onDevice('hi'), 'unavailable');
});

test('webspeech: headless Chromium is never asked about on-device recognition (the call crashes the page)', async (t) => {
  stt.resetOnDevice();
  const Recognition = makeRecognition({ modern: true, availability: { 'hi-IN': 'available' } });
  setGlobal(t, 'SpeechRecognition', Recognition);
  setGlobal(t, 'navigator', { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.8154.112 Safari/537.36' });
  assert.equal(await stt.onDevice('hi'), 'unavailable');
  assert.equal(stt.engines[0].where(fakeStore(), { lang: 'hi' }), 'google');
  await assert.rejects(stt.installOnDevice('hi'), (err) => err.code === 'not-supported');
  assert.deepEqual(Recognition.availableCalls, []);
  assert.deepEqual(Recognition.installCalls, []);
});

test('webspeech: `where` is truthful — device only once the browser has said so', async (t) => {
  stt.resetOnDevice();
  const availability = { 'hi-IN': 'available', 'en-US': 'downloadable' };
  setGlobal(t, 'SpeechRecognition', makeRecognition({ modern: true, availability }));
  const [descriptor] = stt.engines;
  const store = fakeStore();
  const seen = [];
  const off = stt.watchOnDevice((tag, status) => seen.push([tag, status]));
  t.after(off);

  assert.equal(descriptor.where(store, { lang: 'hi' }), 'google', 'not known yet: never claim the device');
  await flush();
  assert.deepEqual(seen, [['hi-IN', 'available']], 'the first question started the probe');
  assert.equal(descriptor.where(store, { lang: 'hi' }), 'device');
  assert.equal(descriptor.where(store, { lang: 'en' }), 'google');
  await flush();
  assert.equal(descriptor.where(store, { lang: 'en' }), 'google', 'a downloadable pack is not in use');
  assert.equal(descriptor.where(store, { lang: 'sa' }), 'google');
  assert.equal(descriptor.where(store, {}), 'google');

  // Installing the pack flips the route, and listeners hear about it.
  assert.equal(await stt.installOnDevice('en'), 'available');
  assert.deepEqual(globalThis.SpeechRecognition.installCalls, [{ langs: ['en-US'], processLocally: true }]);
  assert.equal(descriptor.where(store, { lang: 'en' }), 'device');
  assert.deepEqual(seen.slice(1), [['en-US', 'downloadable'], ['en-US', 'downloading'], ['en-US', 'available']]);
});

test('webspeech: installOnDevice() failures are codes', async (t) => {
  stt.resetOnDevice();
  const availability = { 'hi-IN': 'downloadable' };
  const gesture = () => { throw Object.assign(new Error('needs activation'), { name: 'NotAllowedError' }); };
  setGlobal(t, 'SpeechRecognition', makeRecognition({ modern: true, availability, install: gesture }));
  await assert.rejects(stt.installOnDevice('hi'), (err) => err.code === 'needs-gesture');
  assert.equal(stt.onDeviceCached('hi'), 'downloadable', 'the status is put right again after a failed install');

  globalThis.SpeechRecognition = makeRecognition({ modern: true, availability, install: async () => { throw new Error('offline'); } });
  await assert.rejects(stt.installOnDevice('hi'), (err) => err.code === 'network' && err.data.stage === 'install');

  globalThis.SpeechRecognition = makeRecognition({ modern: true, availability, install: async () => false });
  assert.equal(await stt.installOnDevice('hi'), 'downloadable', 'install() resolved false: nothing changed');

  await assert.rejects(stt.installOnDevice('sa'), (err) => err.code === 'unsupported-language');
  globalThis.SpeechRecognition = makeRecognition();
  await assert.rejects(stt.installOnDevice('hi'), (err) => err.code === 'not-supported');
});

test('webspeech: on-device recognition is used when available, with phrases', async (t) => {
  setGlobal(t, 'SpeechRecognitionPhrase', FakePhrase);
  const Recognition = makeRecognition({ modern: true, availability: { 'hi-IN': 'available' } });
  const { handle, log } = await startListening(t, {
    Recognition,
    opts: { phrases: ['Bhashini', ' Kozhikode ', 'Bhashini', '', 42] },
  });
  const rec = Recognition.last;
  assert.equal(rec.processLocally, true);
  assert.equal(rec.unspokenPunctuation, true, 'on-device text is punctuated for the translator');
  assert.deepEqual(rec.phrases.map((p) => [p.phrase, p.boost]), [['Bhashini', 3], ['Kozhikode', 3]]);
  assert.equal(handle.where, 'device');
  rec.emitStart();
  rec.emitResult(results(['स्थानीय', true]));
  assert.equal(log.metas[0].where, 'device');
  assert.equal(stt.engines[0].where(fakeStore(), { lang: 'hi' }), 'device');

  // Restarts stay on the device.
  rec.emitEnd();
  mock.timers.tick(stt.RESTART_MS);
  assert.equal(Recognition.last.processLocally, true);
  assert.equal(Recognition.last.phrases.length, 2);
});

test('webspeech: phrases are skipped silently where they are not supported', async (t) => {
  setGlobal(t, 'SpeechRecognitionPhrase', FakePhrase);
  // Cloud recognition: phrases would only produce 'phrases-not-supported'.
  const cloud = await startListening(t, {
    Recognition: makeRecognition({ modern: true, availability: { 'hi-IN': 'downloadable' } }),
    opts: { phrases: ['Bhashini'] },
  });
  assert.deepEqual(cloud.Recognition.last.phrases, []);
  assert.equal(cloud.Recognition.last.processLocally, undefined);
  assert.equal(cloud.handle.where, 'google');
  cloud.handle.abort();

  // On-device, but the recogniser refuses them after all: carry on without, and never tell the user.
  stt.resetOnDevice();
  const Recognition = makeRecognition({ modern: true, availability: { 'hi-IN': 'available' } });
  globalThis.SpeechRecognition = Recognition;
  const { log, callbacks } = recorder();
  stt.createWebSpeechStt({ store: fakeStore() }).listen({ lang: 'hi', phrases: ['Bhashini'], ...callbacks });
  await flush();
  const rec = Recognition.last;
  assert.equal(rec.phrases.length, 1);
  rec.emitError('phrases-not-supported');
  assert.ok(rec.calls.includes('abort'));
  rec.emitEnd();
  mock.timers.tick(stt.RESTART_MS);
  assert.equal(Recognition.instances.length, 2, 'restarted without a back-off');
  assert.deepEqual(Recognition.last.phrases, []);
  assert.equal(Recognition.last.processLocally, true);
  assert.deepEqual(log.errors, []);
  assert.ok(!log.states.includes('reconnecting'));
});

test('webspeech: privacy.localOnly requires on-device recognition', async (t) => {
  const store = fakeStore({ 'privacy.localOnly': true });
  const refused = await startListening(t, {
    Recognition: makeRecognition({ modern: true, availability: { 'hi-IN': 'downloadable' } }),
    store,
  });
  assert.equal(refused.log.errors[0].code, 'local-only');
  assert.equal(refused.log.errors[0].data.status, 'downloadable');
  assert.equal(refused.log.states.at(-1), 'stopped');
  assert.equal(refused.Recognition.instances.length, 0, 'no audio goes to the cloud recogniser');

  // A browser without on-device recognition at all.
  stt.resetOnDevice();
  globalThis.SpeechRecognition = makeRecognition();
  let { log, callbacks } = recorder();
  stt.createWebSpeechStt({ store }).listen({ lang: 'hi', ...callbacks });
  await flush();
  assert.equal(log.errors[0].code, 'local-only');
  assert.equal(globalThis.SpeechRecognition.instances.length, 0);

  // Available: it listens, locally.
  stt.resetOnDevice();
  const Recognition = makeRecognition({ modern: true, availability: { 'hi-IN': 'available' } });
  globalThis.SpeechRecognition = Recognition;
  ({ log, callbacks } = recorder());
  stt.createWebSpeechStt({ store }).listen({ lang: 'hi', ...callbacks });
  await flush();
  assert.deepEqual(log.errors, []);
  assert.equal(Recognition.last.processLocally, true);

  // The pack disappears mid-session: with local-only there is no falling back to the cloud.
  Recognition.last.emitError('language-not-supported');
  assert.equal(log.errors[0].code, 'local-only');
  Recognition.last.emitEnd();
  mock.timers.tick(60000);
  assert.equal(Recognition.instances.length, 1);
  assert.equal(stt.engines[0].where(store, { lang: 'hi' }), 'google', '`where` no longer claims the device');
});

test('webspeech: a language pack that fails falls back to the cloud, and `where` follows', async (t) => {
  const Recognition = makeRecognition({ modern: true, availability: { 'hi-IN': 'available' } });
  const { handle, log } = await startListening(t, { Recognition });
  const rec = Recognition.last;
  assert.equal(handle.where, 'device');
  rec.emitError('service-not-allowed');          // what the spec says a missing pack produces
  rec.emitEnd();
  mock.timers.tick(stt.RESTART_MS);
  assert.equal(Recognition.instances.length, 2);
  assert.equal(Recognition.last.processLocally, undefined);
  assert.equal(handle.where, 'google');
  assert.equal(stt.engines[0].where(fakeStore(), { lang: 'hi' }), 'google');
  assert.deepEqual(log.errors, []);
  Recognition.last.emitStart();
  Recognition.last.emitResult(results(['cloud', true]));
  assert.equal(log.metas[0].where, 'google');
  // The same error from the cloud recogniser is a real refusal.
  Recognition.last.emitError('service-not-allowed');
  assert.equal(log.errors[0].code, 'mic-denied');
});

// ---------------------------------------------------------------------------------------------
// tts-browser: voices (pure)
// ---------------------------------------------------------------------------------------------

const voice = (name, lang, extra = {}) => ({ voiceURI: `urn:${name}`, name, lang, localService: true, default: false, ...extra });

const VOICES = [
  voice('Samantha', 'en-US', { default: true }),
  voice('Daniel', 'en-GB'),
  voice('Google US English', 'en-US', { localService: false }),
  voice('Lekha', 'hi-IN'),
  voice('Google हिन्दी', 'hi-IN', { localService: false }),
  voice('Kyoko', 'ja-JP'),
  voice('Tingting', 'zh-CN'),
  voice('Meijia', 'zh-TW'),
  voice('Luciana', 'pt-BR'),
  voice('Joana', 'pt-PT'),
  voice('Android English', 'en_IN'),
  voice('Google español', 'es-ES', { localService: false }),
];

test('tts voice choice: the user\'s pick → exact tag → same language → none', () => {
  const pick = (tag, opts) => tts.chooseVoice(VOICES, tag, opts)?.name ?? null;
  assert.equal(pick('hi-IN', { preferred: 'urn:Google हिन्दी' }), 'Google हिन्दी', 'the chosen voice wins');
  assert.equal(pick('hi-IN', { preferred: 'urn:gone' }), 'Lekha', 'a pick that no longer exists is ignored');
  assert.equal(pick('hi-IN'), 'Lekha', 'exact tag; a voice on the device before a remote one');
  assert.equal(pick('en-US'), 'Samantha', 'exact tag, the platform default first');
  assert.equal(pick('en-GB'), 'Daniel');
  assert.equal(pick('en-IN'), 'Android English', "'en_IN' (Android's spelling) is the same tag");
  assert.equal(pick('en-AU'), 'Samantha', 'same language when the region has no voice');
  assert.equal(pick('pt-PT'), 'Joana');
  assert.equal(pick('pt'), 'Luciana', 'a bare language takes the first voice of the language');
  assert.equal(pick('HI-in'), 'Lekha', 'case-insensitive');
  assert.equal(pick('bn-IN'), null, 'no voice of that language: nothing, not a wrong-language voice');
  assert.equal(pick(''), null);
});

test('tts voice choice: Chinese tags, scripts and local-only', () => {
  const pick = (tag, opts) => tts.chooseVoice(VOICES, tag, opts)?.name ?? null;
  assert.equal(pick('zh-Hans-CN'), 'Tingting');
  assert.equal(pick('cmn-Hans-CN'), 'Tingting', "the recogniser's 'cmn' is 'zh' for voices");
  assert.equal(pick('zh-Hant-TW'), 'Meijia');
  assert.equal(pick('zh-Hant-HK'), 'Meijia', 'the same script in another region');
  assert.equal(tts.chooseVoice([voice('Meijia', 'zh-TW')], 'zh-Hans-CN'), null, 'a Traditional voice does not read Simplified text');

  assert.equal(pick('es-ES'), 'Google español');
  assert.equal(pick('es-ES', { localOnly: true }), null, 'local-only: a remote voice is not an option');
  assert.equal(pick('hi-IN', { localOnly: true, preferred: 'urn:Google हिन्दी' }), 'Lekha', 'even when it is the user\'s pick');
  assert.deepEqual(tts.rankVoices(VOICES, 'en-US').map((v) => v.name), ['Samantha', 'Google US English', 'Daniel', 'Android English']);

  // Codes that differ between the registry and voice lists.
  assert.equal(tts.chooseVoice([voice('Nora', 'nb-NO')], 'no-NO')?.name, 'Nora', "Norwegian: 'no' and 'nb'");
  assert.equal(tts.chooseVoice([voice('Carmit', 'iw-IL')], 'he-IL')?.name, 'Carmit');
  const cantonese = [voice('Tingting', 'zh-CN'), voice('Sinji', 'zh-HK'), voice('Android Cantonese', 'yue_HK')];
  assert.equal(tts.chooseVoice(cantonese.slice(0, 2), 'yue-HK')?.name, 'Sinji', "Cantonese voices are tagged 'zh-HK' on desktop");
  assert.equal(tts.chooseVoice(cantonese, 'yue-HK')?.name, 'Android Cantonese', "and 'yue-HK' on Android");
  assert.equal(tts.chooseVoice(cantonese.slice(0, 1), 'yue-HK'), null, 'a Mandarin voice is not Cantonese');
});

test('tts: speechLocale() builds the tag to speak with', () => {
  assert.equal(tts.speechLocale('hi'), 'hi-IN');
  assert.equal(tts.speechLocale('zh-Hans'), 'zh-Hans-CN');
  assert.equal(tts.speechLocale('pt-BR'), 'pt-BR', 'a code that already has its region is left alone');
  assert.equal(tts.speechLocale('xx-YY'), 'xx-YY', 'unknown to the registry: used as it is');
});

// ---------------------------------------------------------------------------------------------
// tts-browser: sentence splitting (pure)
// ---------------------------------------------------------------------------------------------

test('tts splitting: short text is one utterance; long text breaks at sentence boundaries', () => {
  assert.deepEqual(tts.splitForSpeech('Hello there.', 'en'), ['Hello there.']);
  assert.deepEqual(tts.splitForSpeech('   ', 'en'), []);
  assert.deepEqual(tts.splitForSpeech('', 'en'), []);
  assert.deepEqual(tts.splitForSpeech(null, 'en'), []);

  const sentences = [
    'The meeting starts at nine in the main hall.',
    'Please bring the signed forms and two photographs!',
    'Will the doctor, Mr. Rao, be there by 10.30 a.m.?',
    'Nobody knows yet.',
    'We will send a message as soon as the schedule has been confirmed by the office.',
  ];
  const text = sentences.join(' ');
  const pieces = tts.splitForSpeech(text, 'en', 100);
  assert.ok(pieces.length >= 3);
  for (const piece of pieces) assert.ok(piece.length <= 100, `"${piece}" is ${piece.length} long`);
  assert.equal(pieces.join(' '), text, 'nothing lost, nothing reordered');
  for (const piece of pieces) assert.match(piece, /[.!?]$/, `"${piece}" ends with a sentence`);
  assert.ok(pieces.some((piece) => piece.includes('Mr. Rao, be there by 10.30 a.m.?')), 'abbreviations and decimals are not boundaries');

  // Default limit.
  const long = Array.from({ length: 12 }, (_, i) => `This is sentence number ${i + 1} of the long text.`).join(' ');
  const auto = tts.splitForSpeech(long, 'en');
  assert.ok(auto.length > 1);
  for (const piece of auto) assert.ok(piece.length <= tts.MAX_CHARS);
  assert.equal(auto.join(' '), long);
});

test('tts splitting: an over-long sentence breaks at clauses, then between words — never inside one', () => {
  const clauses = 'When the train finally arrived at the station, which was much later than anyone had expected, the passengers who had been waiting since the early morning, tired and hungry, rushed towards the doors';
  const pieces = tts.splitForSpeech(clauses, 'en', 80);
  assert.ok(pieces.length >= 3);
  for (const piece of pieces) assert.ok(piece.length <= 80);
  assert.equal(pieces.join(' '), clauses);
  assert.ok(pieces.slice(0, -1).filter((piece) => piece.endsWith(',')).length >= 2, 'breaks fall after commas');

  const noPunctuation = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ');
  const words = tts.splitForSpeech(noPunctuation, 'en', 50);
  for (const piece of words) assert.ok(piece.length <= 50);
  assert.equal(words.join(' '), noPunctuation, 'cut only at spaces');

  // A single "word" longer than the limit stays whole.
  const url = `see ${'a'.repeat(120)} now`;
  assert.ok(tts.splitForSpeech(url, 'en', 50).some((piece) => piece.includes('a'.repeat(120))));
});

test('tts splitting: Hindi (danda), Arabic and scripts without spaces', () => {
  const hindi = 'बैठक सुबह नौ बजे मुख्य हॉल में शुरू होगी। कृपया हस्ताक्षरित फॉर्म और दो तस्वीरें साथ लाएँ। क्या डॉक्टर साहब समय पर पहुँचेंगे? अभी किसी को नहीं पता।';
  const hi = tts.splitForSpeech(hindi, 'hi-IN', 70);
  assert.ok(hi.length >= 2);
  for (const piece of hi) assert.ok(piece.length <= 70);
  assert.equal(hi.join(' '), hindi);
  for (const piece of hi) assert.match(piece, /[।?]$/u);

  const arabic = 'يبدأ الاجتماع في الساعة التاسعة صباحا في القاعة الرئيسية. يرجى إحضار النماذج الموقعة وصورتين. هل سيصل الطبيب في الوقت المحدد؟ لا أحد يعرف حتى الآن.';
  const ar = tts.splitForSpeech(arabic, 'ar', 60);
  assert.ok(ar.length >= 2);
  assert.equal(ar.join(' '), arabic);

  // Japanese: no spaces, a denser default limit, sentence marks are 。
  const japanese = '会議は午前九時にメインホールで始まります。署名済みの書類と写真を二枚お持ちください。先生は時間どおりに到着されますか。まだ誰にもわかりません。決まり次第、事務局からご連絡いたします。';
  const ja = tts.splitForSpeech(japanese, 'ja');
  assert.ok(ja.length >= 2, 'dense scripts are split earlier');
  for (const piece of ja) assert.ok(piece.length <= tts.MAX_CHARS_DENSE);
  assert.equal(ja.join(''), japanese);
  for (const piece of ja) assert.match(piece, /。$/u);

  // One long Chinese sentence: broken after the enumeration commas, not inside words.
  const chinese = `我们今天要讨论的内容包括${Array.from({ length: 12 }, () => '市场调研报告').join('、')}。`;
  const zh = tts.splitForSpeech(chinese, 'zh-Hans-CN');
  assert.ok(zh.length >= 2);
  for (const piece of zh) assert.ok(piece.length <= tts.MAX_CHARS_DENSE);
  assert.equal(zh.join(''), chinese);
  for (const piece of zh.slice(0, -1)) assert.match(piece, /、$/u);
});

// ---------------------------------------------------------------------------------------------
// tts-browser: speaking (fake speechSynthesis)
// ---------------------------------------------------------------------------------------------

class FakeUtterance {
  constructor(text) { this.text = text; this.rate = 1; }
}

class FakeSynth {
  constructor(voiceList = VOICES) {
    this.voiceList = voiceList;
    this.calls = [];
    this.spoken = [];
    this.speaking = false;
    this.pending = false;
    this.current = null;
    this.listeners = new Map();
  }
  getVoices() { return this.voiceList; }
  addEventListener(type, fn) { this.listeners.set(type, fn); }
  speak(utterance) {
    this.calls.push('speak');
    assert.equal(this.current, null, 'an utterance was handed over while another was still being spoken');
    this.spoken.push(utterance);
    this.current = utterance;
  }
  cancel() { this.calls.push('cancel'); this.speaking = false; this.current = null; }
  pause() { this.calls.push('pause'); }
  resume() { this.calls.push('resume'); }
  // --- the browser's side ---
  start() { this.speaking = true; this.current.onstart?.({}); }
  end() { const u = this.current; this.speaking = false; this.current = null; u.onend?.({}); }
  fail(error) { const u = this.current; this.speaking = false; this.current = null; u.onerror?.({ error }); }
  loadVoices(list) { this.voiceList = list; this.listeners.get('voiceschanged')?.(); }
  get texts() { return this.spoken.map((u) => u.text); }
}

function installSynth(t, voiceList) {
  const synth = new FakeSynth(voiceList);
  setGlobal(t, 'speechSynthesis', synth);
  setGlobal(t, 'SpeechSynthesisUtterance', FakeUtterance);
  fakeTimers(t);
  t.after(() => tts.cancel());
  return synth;
}

/** Track a promise's outcome without awaiting it. */
function watch(promise) {
  const state = { settled: false, error: null };
  promise.then(() => { state.settled = true; }, (err) => { state.settled = true; state.error = err; });
  return state;
}

test('browser tts descriptor: shape, availability, support and truthful `where`', (t) => {
  const [descriptor] = tts.engines;
  assert.equal(descriptor.id, 'browser');
  assert.equal(descriptor.kind, 'tts');
  assert.notEqual(descriptor.routable, true, 'speechSynthesis cannot be routed to one ear');

  setGlobal(t, 'speechSynthesis', undefined);
  setGlobal(t, 'SpeechSynthesisUtterance', undefined);
  assert.equal(descriptor.available(), false);
  assert.equal(descriptor.where(fakeStore(), { lang: 'hi' }), 'device');

  const synth = installSynth(t, []);
  assert.equal(descriptor.available(), true);
  assert.equal(descriptor.supports('bn'), true, 'voices not loaded yet: nothing can be ruled out');
  assert.equal(descriptor.where(fakeStore(), { lang: 'hi' }), 'device');

  synth.loadVoices(VOICES);
  assert.equal(descriptor.supports('hi'), true);
  assert.equal(descriptor.supports('en'), true);
  assert.equal(descriptor.supports('zh-Hans'), true);
  assert.equal(descriptor.supports('ar'), false, 'no Arabic voice on this system');

  assert.equal(descriptor.where(fakeStore(), { lang: 'hi' }), 'device', 'Lekha runs on the device');
  assert.equal(descriptor.where(fakeStore({ 'audio.voices': { hi: 'urn:Google हिन्दी' } }), { lang: 'hi' }), 'google', 'the chosen voice is a remote one');
  assert.equal(descriptor.where(fakeStore({ 'audio.voices': { hi: 'urn:Google हिन्दी' }, 'privacy.localOnly': true }), { lang: 'hi' }), 'device',
    'local-only: the remote voice would not be used');
  synth.loadVoices([voice('Google हिन्दी', 'hi-IN', { localService: false })]);
  assert.equal(descriptor.where(fakeStore(), { lang: 'hi' }), 'google', 'the only Hindi voice is remote');
  assert.equal(descriptor.where(fakeStore(), {}), 'device');
});

test('browser tts: voices(lang) lists the voices of a language, best first', (t) => {
  installSynth(t);
  const engine = tts.createBrowserTts({ store: fakeStore() });
  assert.deepEqual(engine.voices('hi'), [
    { voiceURI: 'urn:Lekha', name: 'Lekha', lang: 'hi-IN', local: true },
    { voiceURI: 'urn:Google हिन्दी', name: 'Google हिन्दी', lang: 'hi-IN', local: false },
  ]);
  assert.equal(engine.voices().length, VOICES.length);
  assert.deepEqual(engine.voices('ar'), []);
  const local = tts.createBrowserTts({ store: fakeStore({ 'privacy.localOnly': true }) });
  assert.deepEqual(local.voices('hi').map((v) => v.name), ['Lekha']);
});

test('browser tts: speaks with the right voice, tag and rate, and resolves at the end', async (t) => {
  const synth = installSynth(t);
  const store = fakeStore({ 'audio.rate': 1.25, 'audio.voices': { en: 'urn:Daniel' } });
  const engine = tts.createBrowserTts({ store });

  const done = watch(engine.speak('नमस्ते दुनिया', 'hi'));
  await flush();
  assert.deepEqual(synth.calls, ['resume', 'speak'], 'resume() first: Chrome can be stuck paused');
  const [utterance] = synth.spoken;
  assert.equal(utterance.text, 'नमस्ते दुनिया');
  assert.equal(utterance.lang, 'hi-IN');
  assert.equal(utterance.voice.name, 'Lekha');
  assert.equal(utterance.rate, 1.25, 'the rate from the settings');
  assert.equal(done.settled, false, 'not resolved while speaking');
  synth.start();
  synth.end();
  await flush();
  assert.equal(done.settled, true);
  assert.equal(done.error, null);

  // The user's voice for the language, and explicit options.
  const second = watch(engine.speak('Good morning', 'en', { rate: 0.8 }));
  await flush();
  assert.equal(synth.spoken[1].voice.name, 'Daniel');
  assert.equal(synth.spoken[1].lang, 'en-GB');
  assert.equal(synth.spoken[1].rate, 0.8);
  synth.start(); synth.end();
  await flush();
  assert.equal(second.settled, true);

  const third = watch(engine.speak('Good morning', 'en', { voice: 'urn:Samantha', rate: 9 }));
  await flush();
  assert.equal(synth.spoken[2].voice.name, 'Samantha');
  assert.equal(synth.spoken[2].rate, 2, 'rates are clamped to 0.5–2');
  synth.start(); synth.end();
  await flush();
  assert.equal(third.settled, true);

  // Nothing to say.
  await engine.speak('   ', 'en');
  await engine.speak('', 'en');
  assert.equal(synth.spoken.length, 3);
});

test('browser tts: utterances queue and never overlap', async (t) => {
  const synth = installSynth(t);
  const engine = tts.createBrowserTts({ store: fakeStore() });
  const first = watch(engine.speak('one', 'en'));
  const second = watch(engine.speak('दो', 'hi'));
  const third = watch(engine.speak('three', 'en'));
  await flush();
  assert.deepEqual(synth.texts, ['one'], 'only the first is handed to the browser');
  assert.equal(tts.speaking(), true);
  synth.start();
  await flush();
  assert.deepEqual(synth.texts, ['one']);
  synth.end();
  await flush();
  assert.equal(first.settled, true);
  assert.deepEqual(synth.texts, ['one', 'दो']);
  assert.equal(second.settled, false);
  synth.start(); synth.end();
  await flush();
  assert.deepEqual(synth.texts, ['one', 'दो', 'three']);
  synth.start(); synth.end();
  await flush();
  assert.equal(third.settled, true);
  assert.equal(tts.speaking(), false);
});

test('browser tts: long text is spoken as several utterances, in order', async (t) => {
  const synth = installSynth(t);
  const engine = tts.createBrowserTts({ store: fakeStore() });
  const text = Array.from({ length: 10 }, (_, i) => `This is sentence number ${i + 1} of a rather long answer.`).join(' ');
  const done = watch(engine.speak(text, 'en'));
  for (let i = 0; i < 20 && !done.settled; i++) {
    await flush();
    if (synth.current) { synth.start(); synth.end(); }
  }
  assert.equal(done.settled, true);
  assert.ok(synth.spoken.length >= 3);
  for (const utterance of synth.spoken) assert.ok(utterance.text.length <= tts.MAX_CHARS);
  assert.equal(synth.texts.join(' '), text);

  // Slower speech: shorter pieces, so each still fits in Chrome's window.
  synth.spoken.length = 0;
  const slow = watch(engine.speak(text, 'en', { rate: 0.5 }));
  for (let i = 0; i < 40 && !slow.settled; i++) {
    await flush();
    if (synth.current) { synth.start(); synth.end(); }
  }
  for (const utterance of synth.spoken) assert.ok(utterance.text.length <= tts.MAX_CHARS / 2);
  assert.equal(synth.texts.join(' '), text);
});

test('browser tts: an aborted signal cancels and resolves', async (t) => {
  const synth = installSynth(t);
  const engine = tts.createBrowserTts({ store: fakeStore() });

  const aborted = new AbortController();
  aborted.abort();
  await engine.speak('never', 'en', { signal: aborted.signal });
  assert.equal(synth.spoken.length, 0, 'already aborted: nothing is spoken');

  const speaking = new AbortController();
  const queued = new AbortController();
  const first = watch(engine.speak('first', 'en', { signal: speaking.signal }));
  const second = watch(engine.speak('second', 'en', { signal: queued.signal }));
  const third = watch(engine.speak('third', 'en'));
  await flush();
  synth.start();

  queued.abort();                                   // waiting in the queue: removed
  await flush();
  assert.equal(second.settled, true);
  assert.equal(second.error, null);
  assert.equal(synth.calls.includes('cancel'), false, 'the speech in progress is untouched');

  speaking.abort();                                 // being spoken: cut off
  await flush();
  assert.equal(first.settled, true);
  assert.equal(first.error, null, 'resolves, does not reject');
  assert.equal(synth.calls.at(-1), 'cancel');

  mock.timers.tick(100);                            // the pause after a cancel
  await flush();
  assert.deepEqual(synth.texts, ['first', 'third'], 'the queue goes on with the next caller');
  synth.start(); synth.end();
  await flush();
  assert.equal(third.settled, true);
});

test('browser tts: cancel() silences everything and resolves every pending speak()', async (t) => {
  const synth = installSynth(t);
  const engine = tts.createBrowserTts({ store: fakeStore() });
  const all = [engine.speak('one', 'en'), engine.speak('two', 'en'), engine.speak('three', 'en')].map(watch);
  await flush();
  synth.start();
  engine.cancel();
  await flush();
  assert.deepEqual(all.map((s) => [s.settled, s.error]), [[true, null], [true, null], [true, null]]);
  assert.ok(synth.calls.includes('cancel'));
  assert.deepEqual(synth.texts, ['one']);
  assert.equal(tts.speaking(), false);

  // The engine is usable afterwards.
  mock.timers.tick(100);
  const again = watch(engine.speak('again', 'en'));
  await flush();
  mock.timers.tick(100);
  await flush();
  assert.equal(synth.texts.at(-1), 'again');
  synth.start(); synth.end();
  await flush();
  assert.equal(again.settled, true);
});

test('browser tts: failures are AppError codes', async (t) => {
  const synth = installSynth(t);
  const engine = tts.createBrowserTts({ store: fakeStore() });

  const failed = watch(engine.speak('hello', 'en'));
  await flush();
  synth.start();
  synth.fail('synthesis-failed');
  await flush();
  assert.equal(failed.error.name, 'AppError');
  assert.equal(failed.error.code, 'tts-failed');
  assert.equal(failed.error.data.reason, 'synthesis-failed');

  const blocked = watch(engine.speak('hello', 'en'));
  await flush();
  synth.fail('not-allowed');
  await flush();
  assert.equal(blocked.error.code, 'tts-failed');
  assert.equal(blocked.error.data.reason, 'not-allowed', 'the UI can tell "needs a user gesture" from the reason');

  const noVoice = watch(engine.speak('hello', 'en'));
  await flush();
  synth.fail('voice-unavailable');
  await flush();
  assert.equal(noVoice.error.code, 'no-voice');

  // Interrupted by somebody else's cancel(): an ending, not a failure.
  const interrupted = watch(engine.speak('hello', 'en'));
  await flush();
  synth.start();
  synth.fail('interrupted');
  await flush();
  assert.equal(interrupted.settled, true);
  assert.equal(interrupted.error, null);

  // A voice list without a voice for the language.
  const arabic = watch(engine.speak('مرحبا', 'ar'));
  await flush();
  assert.equal(arabic.error.code, 'no-voice');
  assert.equal(arabic.error.data.lang, 'ar');
  assert.equal(synth.texts.includes('مرحبا'), false, 'not read out by a voice of another language');

  // Local-only with nothing but a remote voice.
  const local = tts.createBrowserTts({ store: fakeStore({ 'privacy.localOnly': true }) });
  await assert.rejects(local.speak('hola', 'es-ES'), (err) => err.code === 'no-voice' && err.data.localOnly === true);

  // A failure does not block the queue.
  const after = watch(engine.speak('still works', 'en'));
  await flush();
  synth.start(); synth.end();
  await flush();
  assert.equal(after.settled, true);
  assert.equal(after.error, null);
});

test('browser tts: waits for the voice list, and speaks by tag when the platform lists none', async (t) => {
  const synth = installSynth(t, []);
  const engine = tts.createBrowserTts({ store: fakeStore() });
  const first = watch(engine.speak('नमस्ते', 'hi'));
  await flush();
  assert.equal(synth.spoken.length, 0, 'waiting for voiceschanged');
  synth.loadVoices(VOICES);
  await flush();
  assert.equal(synth.spoken[0].voice.name, 'Lekha');
  synth.start(); synth.end();
  await flush();
  assert.equal(first.settled, true);

  synth.voiceList = [];
  const second = watch(engine.speak('नमस्ते', 'hi'));
  await flush();
  mock.timers.tick(1000);                           // the list never arrives (some Android builds)
  await flush();
  assert.equal(synth.spoken[1].voice, undefined);
  assert.equal(synth.spoken[1].lang, 'hi-IN', 'the browser picks its default voice for the tag');
  synth.start(); synth.end();
  await flush();
  assert.equal(second.settled, true);
  assert.equal(second.error, null);
});

test('browser tts: keep-alive nudges a long utterance on desktop, never on Android', async (t) => {
  const synth = installSynth(t);
  const engine = tts.createBrowserTts({ store: fakeStore() });
  const done = watch(engine.speak('a long story', 'en'));
  await flush();
  synth.start();
  mock.timers.tick(9500);
  assert.equal(synth.calls.includes('pause'), false);
  mock.timers.tick(500);
  assert.deepEqual(synth.calls.slice(-2), ['pause', 'resume'], 'after 10 s');
  mock.timers.tick(10000);
  assert.equal(synth.calls.filter((c) => c === 'pause').length, 2, 'and every 10 s');
  synth.end();
  await flush();
  assert.equal(done.settled, true);
  mock.timers.tick(30000);
  assert.equal(synth.calls.filter((c) => c === 'pause').length, 2, 'the timer stops with the utterance');

  setGlobal(t, 'navigator', { userAgent: 'Mozilla/5.0 (Linux; Android 16) Chrome/150 Mobile' });
  const android = watch(engine.speak('a long story', 'en'));
  await flush();
  synth.start();
  mock.timers.tick(25000);
  assert.equal(synth.calls.filter((c) => c === 'pause').length, 2, 'pause()/resume() kills audio on Android');
  synth.end();
  await flush();
  assert.equal(android.settled, true);
});

test('browser tts: lost events cannot hang the queue', async (t) => {
  const synth = installSynth(t);
  const engine = tts.createBrowserTts({ store: fakeStore() });

  // 'end' never fires (the utterance was garbage-collected, a browser bug): the engine going idle is the end.
  const lostEnd = watch(engine.speak('one', 'en'));
  await flush();
  synth.start();
  mock.timers.tick(3000);
  await flush();
  assert.equal(lostEnd.settled, false, 'still speaking');
  synth.speaking = false;
  synth.current = null;
  mock.timers.tick(1000);
  await flush();
  assert.equal(lostEnd.settled, true);
  assert.equal(lostEnd.error, null);

  // 'start' never fires but the engine is speaking: fine.
  const lostStart = watch(engine.speak('two', 'en'));
  await flush();
  synth.speaking = true;
  mock.timers.tick(9000);
  await flush();
  assert.equal(lostStart.settled, false, 'speaking counts as started');
  synth.end();
  await flush();
  assert.equal(lostStart.settled, true);

  // Nothing ever happens (audio focus held by the recogniser on Android): fail after 8 s instead of hanging.
  const silent = watch(engine.speak('three', 'en'));
  await flush();
  synth.pending = true;
  mock.timers.tick(8000);
  await flush();
  assert.equal(silent.error.code, 'tts-failed');
  assert.equal(silent.error.data.reason, 'no-start');
  assert.equal(synth.calls.at(-1), 'cancel');
  synth.pending = false;
});

test('browser tts: unlock() speaks one empty utterance, once', (t) => {
  const synth = installSynth(t);
  tts.unlock();
  tts.unlock();
  assert.deepEqual(synth.calls, ['resume', 'speak']);
  assert.equal(synth.spoken[0].text, '');
  synth.current = null;
});

// ---------------------------------------------------------------------------------------------
// tts-audio (fake AudioContext)
// ---------------------------------------------------------------------------------------------

class FakeAudioContext {
  constructor(state = 'running') {
    this.state = state;
    this.destination = { name: 'speakers' };
    this.sources = [];
    this.decoded = [];
    this.resumes = 0;
  }
  decodeAudioData(bytes) {
    const view = new Uint8Array(bytes);
    this.decoded.push(view);
    if (view[0] === 0xff) return Promise.reject(new Error('EncodingError'));
    return Promise.resolve({ duration: view.length / 10, id: view[0] });
  }
  resume() { this.resumes += 1; if (this.canResume) this.state = 'running'; return Promise.resolve(); }
  createBufferSource() {
    const source = {
      playbackRate: { value: 1 },
      connectedTo: null,
      started: false,
      stopped: false,
      connect(node) { this.connectedTo = node; },
      disconnect() { this.connectedTo = null; },
      start() { this.started = true; },
      stop() { this.stopped = true; },
      finish() { this.onended?.({}); },
    };
    this.sources.push(source);
    return source;
  }
}

test('tts-audio: plays bytes or base64 into the given destination, in order', async (t) => {
  fakeTimers(t);
  const context = new FakeAudioContext();
  const ear = { name: 'left ear' };
  const clipA = new Uint8Array([1, 2, 3, 4, 5]);
  const clipB = Buffer.from([2, 9, 9]).toString('base64');

  const first = watch(audio.playAudio(clipA.buffer, { context, destination: ear }));
  const second = watch(audio.playAudio(clipB, { context, rate: 1.5 }));
  const third = watch(audio.playAudio(new Uint8Array([7, 3, 1, 1]).subarray(1), { context }));
  assert.equal(audio.audioPlaying(), true);
  await flush();
  assert.equal(context.decoded.length, 3, 'decoding starts at once for every clip');
  assert.deepEqual([...context.decoded[2]], [3, 1, 1], 'a typed-array view is decoded as the view, not its whole buffer');
  assert.equal(clipA.length, 5, "the caller's buffer is not detached");
  assert.equal(context.sources.length, 1, 'one clip at a time');
  assert.equal(context.sources[0].buffer.id, 1);
  assert.equal(context.sources[0].connectedTo, ear);
  assert.equal(context.sources[0].started, true);
  assert.equal(first.settled, false);

  context.sources[0].finish();
  await flush();
  assert.equal(first.settled, true);
  assert.equal(context.sources.length, 2);
  assert.equal(context.sources[1].buffer.id, 2);
  assert.equal(context.sources[1].connectedTo, context.destination, 'default destination: the context output');
  assert.equal(context.sources[1].playbackRate.value, 1.5);

  context.sources[1].finish();
  await flush();
  assert.equal(second.settled, true);
  assert.equal(context.sources[2].buffer.id, 3);
  context.sources[2].finish();
  await flush();
  assert.equal(third.settled, true);
  assert.equal(audio.audioPlaying(), false);

  // Without a context the clip plays in the destination's own context (a node cannot be fed from another one).
  const other = new FakeAudioContext();
  const routed = watch(audio.playWav(new Uint8Array([4, 4]), { destination: { name: 'right ear', context: other } }));
  await flush();
  assert.equal(other.sources.length, 1);
  assert.equal(other.sources[0].connectedTo.name, 'right ear');
  other.sources[0].finish();
  await flush();
  assert.equal(routed.settled, true);
  assert.equal(audio.playWav, audio.playAudio, 'playWav is the name the offline-box client looks for');

  // data: URLs and URL-safe base64 are accepted.
  assert.deepEqual([...new Uint8Array(audio.toArrayBuffer('data:audio/wav;base64,AQID'))], [1, 2, 3]);
  assert.deepEqual([...new Uint8Array(audio.toArrayBuffer('-_8'))], [251, 255]);
});

test('tts-audio: abort and cancelAudio() stop playback and resolve', async (t) => {
  fakeTimers(t);
  const context = new FakeAudioContext();
  const bytes = () => new Uint8Array([1, 1, 1, 1]).buffer;

  const aborted = new AbortController();
  aborted.abort();
  await audio.playAudio(bytes(), { context, signal: aborted.signal });
  assert.equal(context.decoded.length, 0, 'already aborted: not even decoded');

  const playing = new AbortController();
  const queued = new AbortController();
  const first = watch(audio.playAudio(bytes(), { context, signal: playing.signal }));
  const second = watch(audio.playAudio(bytes(), { context, signal: queued.signal }));
  const third = watch(audio.playAudio(bytes(), { context }));
  await flush();
  queued.abort();
  await flush();
  assert.equal(second.settled, true);
  assert.equal(context.sources[0].stopped, false);
  playing.abort();
  await flush();
  assert.equal(first.settled, true);
  assert.equal(first.error, null);
  assert.equal(context.sources[0].stopped, true);
  assert.equal(context.sources.length, 2, 'the third clip follows');

  const fourth = watch(audio.playAudio(bytes(), { context }));
  await flush();
  audio.cancelAudio();
  await flush();
  assert.deepEqual([third.settled, third.error, fourth.settled, fourth.error], [true, null, true, null]);
  assert.equal(context.sources[1].stopped, true);
  assert.equal(context.sources.length, 2, 'the queued clip never started');
  assert.equal(audio.audioPlaying(), false);
});

test('tts-audio: failures are tts-failed with a reason; the queue carries on', async (t) => {
  fakeTimers(t);
  const context = new FakeAudioContext();
  const bad = watch(audio.playAudio(new Uint8Array([0xff, 0, 0]), { context }));
  const good = watch(audio.playAudio(new Uint8Array([5, 5]), { context }));
  await flush();
  assert.equal(bad.error.name, 'AppError');
  assert.equal(bad.error.code, 'tts-failed');
  assert.equal(bad.error.data.reason, 'decode');
  assert.equal(context.sources.length, 1, 'the next clip plays');
  context.sources[0].finish();
  await flush();
  assert.equal(good.settled, true);
  assert.equal(good.error, null);

  await assert.rejects(audio.playAudio(new ArrayBuffer(0), { context }), (err) => err.code === 'tts-failed' && err.data.reason === 'empty');
  await assert.rejects(audio.playAudio('not base64 !!!', { context }), (err) => err.code === 'tts-failed' && err.data.reason === 'decode');
  await assert.rejects(audio.playAudio(/** @type {any} */ (42), { context }), (err) => err.code === 'tts-failed');

  // No Web Audio at all (Node): a code, not a ReferenceError.
  await assert.rejects(audio.playAudio(new Uint8Array([1])), (err) => err.code === 'tts-failed' && err.data.reason === 'not-supported');
});

test('tts-audio: a suspended context is resumed, or reported instead of hanging', async (t) => {
  fakeTimers(t);
  const locked = new FakeAudioContext('suspended');
  const refused = watch(audio.playAudio(new Uint8Array([1, 1]), { context: locked }));
  await flush();
  mock.timers.tick(400);
  await flush();
  assert.equal(locked.resumes, 1);
  assert.equal(refused.error.code, 'tts-failed');
  assert.equal(refused.error.data.reason, 'suspended');
  assert.equal(locked.sources.length, 0);

  const sleepy = new FakeAudioContext('suspended');
  sleepy.canResume = true;
  const played = watch(audio.playAudio(new Uint8Array([1, 1]), { context: sleepy }));
  await flush();
  assert.equal(sleepy.sources.length, 1);
  sleepy.sources[0].finish();
  await flush();
  assert.equal(played.settled, true);
  assert.equal(played.error, null);
});

test('tts-audio: a clip whose "ended" event is lost does not block the queue', async (t) => {
  fakeTimers(t);
  const context = new FakeAudioContext();
  const first = watch(audio.playAudio(new Uint8Array(20).fill(1), { context }));     // 2 s
  const second = watch(audio.playAudio(new Uint8Array([2]), { context }));
  await flush();
  mock.timers.tick(3000);
  await flush();
  assert.equal(first.settled, false, 'within the grace period');
  mock.timers.tick(600);
  await flush();
  assert.equal(first.settled, true);
  assert.equal(context.sources.length, 2);
  context.sources[1].finish();
  await flush();
  assert.equal(second.settled, true);
});

// ---------------------------------------------------------------------------------------------
// The real language registry
// ---------------------------------------------------------------------------------------------

const REAL_REGISTRY = new URL('../../web/js/core/languages.js', import.meta.url);

test('engines work with the real language registry', { skip: existsSync(REAL_REGISTRY) ? false : 'web/js/core/languages.js is not on disk yet' }, async (t) => {
  const realStt = await import('../../web/js/engines/stt-webspeech.js?real-registry');
  const realTts = await import('../../web/js/engines/tts-browser.js?real-registry');
  const [webspeech] = realStt.engines;
  for (const lang of ['en', 'hi', 'bn', 'ta', 'ja', 'ar', 'es']) {
    assert.equal(webspeech.supports(lang), true, `${lang} has a Web Speech tag`);
    assert.match(realStt.speechTag(lang), /^[a-z]{2,3}(-[A-Za-z]{4})?-[A-Z]{2}$/, `${lang}: a full tag`);
  }
  assert.equal(realStt.speechTag('hi'), 'hi-IN');
  assert.equal(realStt.speechTag('en-IN'), 'en-IN', 'a regional variant the recogniser has');
  assert.equal(realStt.speechTag('hi-US'), 'hi-IN', 'no such variant: the default tag of the language');
  assert.equal(webspeech.supports('auto'), false);
  assert.equal(webspeech.supports('zz-nonexistent'), false);
  assert.equal(realTts.speechLocale('hi'), 'hi-IN');
  assert.match(realTts.speechLocale('en'), /^en-[A-Z]{2}$/);

  setGlobal(t, 'speechSynthesis', new FakeSynth(VOICES));
  setGlobal(t, 'SpeechSynthesisUtterance', FakeUtterance);
  const [browser] = realTts.engines;
  assert.equal(browser.supports('hi'), true);
  assert.equal(browser.supports('ja'), true);
  assert.equal(browser.where(fakeStore(), { lang: 'hi' }), 'device');
});


test('browser speech services are named truthfully: Google in Chrome, the browser maker elsewhere', async (t) => {
  const { browserCloud } = await import('../../web/js/core/util.js');
  assert.equal(browserCloud(), 'google');
  const agents = {
    edge: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0',
    safari: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.2 Safari/605.1.15',
    firefox: 'Mozilla/5.0 (X11; Linux x86_64; rv:160.0) Gecko/20100101 Firefox/160.0',
    samsung: 'Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/30.0 Chrome/150.0.0.0 Mobile Safari/537.36',
  };
  for (const [name, userAgent] of Object.entries(agents)) {
    setGlobal(t, 'navigator', { userAgent });
    assert.equal(browserCloud(), 'vendor', name);
  }
  // Where the browser lists its brands, they decide: a Chromium browser that is not Chrome is not Google's cloud.
  setGlobal(t, 'navigator', { userAgent: CHROME, userAgentData: { brands: [{ brand: 'Chromium', version: '159' }, { brand: 'Microsoft Edge', version: '159' }] } });
  assert.equal(browserCloud(), 'vendor');
  setGlobal(t, 'navigator', { userAgent: CHROME, userAgentData: { brands: [{ brand: 'Chromium', version: '159' }, { brand: 'Google Chrome', version: '159' }] } });
  assert.equal(browserCloud(), 'google');
});
