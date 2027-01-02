/**
 * Session orchestrator — every flow with scripted engines, a MemoryDb and a fake capture module. No DOM, no network.
 *   node --test "test/unit/session.test.js"
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { Session, settingsView, normaliseText, sameLang } from '../../web/js/pipeline/session.js';
import { createEnricher, wordCount } from '../../web/js/pipeline/enrich.js';
import * as engines from '../../web/js/engines/registry.js';
import { Store } from '../../web/js/core/store.js';
import { MemoryDb } from '../../web/js/core/db.js';
import { AppError } from '../../web/js/core/util.js';

// ---------------------------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------------------------

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait until `condition()` holds (the chain runs on promises and a few timers). */
async function until(condition, what = 'condition', ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (condition()) return;
    await tick(2);
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** A promise that the test settles by hand. */
function gate() {
  let open;
  let fail;
  const promise = new Promise((resolve, reject) => { open = resolve; fail = reject; });
  return { promise, open, fail };
}

function makeStore(values = {}) {
  const store = new Store({ storage: null, session: null });
  store.set('langs.a', 'en');
  store.set('langs.b', 'hi');
  store.set('features.tm', false);
  for (const [path, value] of Object.entries(values)) store.set(path, value);
  return store;
}

/** A streaming recogniser the test drives by hand: stt.last.onInterim('…'), stt.last.onFinal('…'). */
function fakeStreamStt(extra = {}) {
  const stt = {
    id: 'fake-stream', kind: 'stt', where: 'device', modes: { listen: true }, supports: () => true,
    sessions: [],
    get last() { return stt.sessions[stt.sessions.length - 1]; },
    listen(opts) {
      const handle = { opts, paused: 0, resumed: 0, stopped: 0, aborted: 0, stop() { handle.stopped++; }, abort() { handle.aborted++; }, pause() { handle.paused++; }, resume() { handle.resumed++; } };
      stt.sessions.push({ ...opts, handle });
      return handle;
    },
    ...extra,
  };
  return stt;
}

/** A chunk transcriber that answers from a script: strings, {text, lang} objects, errors or gates. */
function fakeChunkStt(script = [], extra = {}) {
  const stt = {
    id: 'fake-chunk', kind: 'stt', where: 'device', modes: { transcribe: true, auto: true }, supports: () => true,
    calls: [],
    script: [...script],
    async transcribe(chunk, lang, opts) {
      stt.calls.push({ samples: chunk.length, lang });
      let next = stt.script.shift();
      if (next && typeof next.then === 'function') next = await next;
      if (next instanceof Error) throw next;
      if (opts?.signal?.aborted) throw new AppError('aborted');
      return typeof next === 'string' ? { text: next } : next || { text: '' };
    },
    ...extra,
  };
  return stt;
}

/** A translator: `reply(text, src, tgt, opts)` may return a string, an object, a promise, or throw. */
function fakeMt(reply = (text, src, tgt) => `[${tgt}] ${text}`, extra = {}) {
  const mt = {
    id: 'fake-mt', kind: 'mt', where: 'device', supports: () => true,
    calls: [],
    async translate(text, src, tgt, opts = {}) {
      mt.calls.push({ text, src, tgt, opts });
      const out = await reply(text, src, tgt, opts);
      if (opts.signal?.aborted) throw new AppError('aborted');
      return typeof out === 'string' ? { text: out } : out;
    },
    ...extra,
  };
  return mt;
}

/** A voice. With `hold` every utterance waits until the test calls tts.finish(). */
function fakeTts({ hold = false, ...extra } = {}) {
  const tts = {
    id: 'fake-tts', kind: 'tts', where: 'device', supports: () => true,
    calls: [], cancelled: 0, pending: [],
    speak(text, lang, opts = {}) {
      tts.calls.push({ text, lang, opts });
      if (!hold) return Promise.resolve();
      return new Promise((resolve) => {
        tts.pending.push(resolve);
        opts.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
    },
    finish() { const done = tts.pending.shift(); if (done) done(); },
    cancel() { tts.cancelled++; for (const done of tts.pending.splice(0)) done(); },
    ...extra,
  };
  return tts;
}

/** A live speech-to-speech engine; every open() is recorded with its options so the test can play the server. */
function fakeLive(extra = {}) {
  const live = {
    id: 'fake-live', kind: 'realtime', where: 'gemini', supports: (lang) => lang !== 'xx',
    opened: [],
    byTarget(target) { return live.opened.find((rt) => rt.options.target === target); },
    open(options) {
      const rt = {
        options, connected: false, closed: false, paused: false, samples: 0, ends: 0, drains: 0, restarts: [], scheduled: new Set(),
        async connect() { rt.connected = true; },
        sendSamples(samples) { rt.samples += samples.length; },
        endAudioStream() { rt.ends++; },
        async drain() { rt.drains++; return 'done'; },
        async restart(next) { rt.restarts.push(next); },
        setPaused(paused) { rt.paused = paused; },
        close() { rt.closed = true; },
      };
      live.opened.push(rt);
      return rt;
    },
    ...extra,
  };
  return live;
}

/** capture.js stand-in: sessions are recorded; the test calls session.opts.onChunk / onSamples / onLevel itself. */
function fakeCapture() {
  const capture = {
    MIC_CONSTRAINTS: { audio: true },
    sessions: [],
    get last() { return capture.sessions[capture.sessions.length - 1]; },
    make(kind, source, opts) {
      const session = {
        kind, source, opts, muted: false, closed: false, flushes: 0, volume: opts.originalVolume, log: [],
        async resume() {},
        setMuted(value) { session.muted = Boolean(value); session.log.push(value ? 'mute' : 'unmute'); },
        setOriginalVolume(value) { session.volume = value; },
        async flush() { session.flushes++; session.log.push('flush'); if (session.tail) { const tail = session.tail; session.tail = null; opts.onChunk?.(tail.chunk, tail.times); } },
        close() { session.closed = true; },
      };
      capture.sessions.push(session);
      return session;
    },
    async openStreamSession(stream, opts) { return capture.make('stream', stream, opts); },
    async openElementSession(element, opts) { return capture.make('element', element, opts); },
  };
  return capture;
}

function fakeMic() {
  const mic = {
    asked: 0, stopped: 0,
    getUserMedia: async () => {
      mic.asked++;
      const track = { kind: 'audio', readyState: 'live', stop() { mic.stopped++; } };
      return { getTracks: () => [track], getAudioTracks: () => [track] };
    },
  };
  return mic;
}

/** adapt.js stand-in that records who each adaptation was made for. */
function fakeAdapt() {
  const adapt = {
    calls: [],
    defaultPrefs: (locale, timeZone) => ({ locale, measurement: 'metric', currency: 'XXX', timeZone: timeZone || 'UTC', numbering: 'western' }),
    adapt(text, srcLang, prefs, ctx) {
      adapt.calls.push({ text, srcLang, prefs, ctx });
      return /\d/.test(text) ? [{ kind: 'length', start: 0, end: 1, source: text, value: 1, unit: 'mile', out: null, approx: false, status: 'info', note: prefs.locale }] : [];
    },
  };
  return adapt;
}

const fakeRomanize = { canRomanize: (script) => script === 'Deva', romanize: (text, lang) => `rom(${lang})` };

function fakeRouter(mode = 'default', headphones = null) {
  return { mode, node: (side) => ({ lane: side }), headphonesLikely: () => headphones };
}

class FakeMedia extends EventTarget {
  constructor() { super(); this.paused = false; this.ended = false; this.currentTime = 0; }
}

const MY_PREFS = Object.freeze({ locale: 'en-US', measurement: 'us', currency: 'USD', timeZone: 'America/New_York', numbering: 'western' });
const chunk = (ms = 1000) => new Float32Array(16 * ms);

/**
 * Build a session with fakes. `register` lists the engines; everything else has a sensible default.
 */
function setup({ config = {}, store = makeStore(), register = [], deps = {} } = {}) {
  engines.clearRegistry();
  for (const engine of register) engines.registerEngine(engine);
  const capture = fakeCapture();
  const mic = fakeMic();
  const adapt = fakeAdapt();
  const full = { kind: 'converse', a: { lang: 'en' }, b: { lang: 'hi' }, input: { type: 'mic' }, mode: 'chunked', turn: 'manual', ...config };
  const session = new Session(full, {
    store, engines, db: null, router: null,
    prefs: () => MY_PREFS,
    rates: () => null,
    getUserMedia: mic.getUserMedia,
    terms: () => [],
    timing: { flushDelayMs: 5, graceMs: 40, drainCeilingMs: 400 },
    ...deps,
    modules: { capture, adapt, romanize: fakeRomanize, notes: null, realtime: null, ...(deps.modules || {}) },
  });
  const ev = { segments: [], states: [], errors: [], levels: [], usage: [], routes: [] };
  session.on('segment', (seg) => ev.segments.push(JSON.parse(JSON.stringify(seg))));
  session.on('state', (state) => ev.states.push({ ...state }));
  session.on('error', (err) => ev.errors.push(err));
  session.on('level', (level) => ev.levels.push(level));
  session.on('usage', (usage) => ev.usage.push(usage));
  session.on('route', (route) => ev.routes.push(route));
  sessions.push(session);
  return { session, ev, store, capture, mic, adapt };
}

/** Phases in order, without repeats. */
const phases = (ev) => ev.states.map((state) => (state.side ? `${state.phase}:${state.side}` : state.phase));
const finals = (ev) => ev.segments.filter((seg) => seg.target.final);

const sessions = [];
beforeEach(() => { engines.clearRegistry(); });
afterEach(async () => {
  for (const session of sessions.splice(0)) await session.stop().catch(() => {});
  engines.clearRegistry();
});

// ---------------------------------------------------------------------------------------------
// Helpers of the module
// ---------------------------------------------------------------------------------------------

test('settingsView lays nested and dotted overrides over the store', () => {
  const store = makeStore();
  const view = settingsView(store, { engines: { stt: 'whisper' }, 'features.verify': true, transcribeOnly: true });
  assert.equal(view.get('engines.stt'), 'whisper');
  assert.equal(view.get('features.verify'), true);
  assert.equal(view.get('engines.mt'), store.get('engines.mt'));
  assert.equal(view.get('engines').stt, 'whisper');
  assert.equal(view.get('engines').mt, store.get('engines.mt'));
  assert.equal(view.get('transcribeOnly'), undefined);
  assert.equal(store.get('engines.stt'), 'auto', 'the store itself is untouched');
  assert.equal(settingsView(store, { transcribeOnly: true }), store, 'no settings overridden: the store is used as it is');
});

test('normaliseText: NFC, single line for speech, line breaks kept for typed text', () => {
  assert.equal(normaliseText('  cafe\u0301   au\tlait \n'), 'café au lait');
  assert.equal(normaliseText('one  two\r\n\r\n\r\n\r\nthree ', true), 'one two\n\nthree');
  assert.equal(normaliseText(null), '');
  assert.equal(sameLang('pt-BR', 'pt'), true);
  assert.equal(sameLang('en', 'hi'), false);
  assert.equal(sameLang('', ''), false);
});

test('wordCount counts words in scripts without spaces', () => {
  assert.equal(wordCount('Yes, thanks', 'en'), 2);
  assert.ok(wordCount('今日は天気がいいですね', 'ja') >= 3);
  assert.equal(wordCount('नमस्ते दुनिया कैसे हो', 'hi'), 4);
  assert.equal(wordCount('', 'en'), 0);
});

// ---------------------------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------------------------

test('capabilities: auto turns need a transcriber that detects the language; realtime needs a live engine', () => {
  const store = makeStore();
  const config = { kind: 'converse', a: { lang: 'en' }, b: { lang: 'hi' }, input: { type: 'mic' }, mode: 'chunked', turn: 'auto' };
  engines.clearRegistry();
  engines.registerEngine(fakeStreamStt());
  let caps = Session.capabilities(config, store, engines);
  assert.deepEqual(caps, { autoTurn: false, realtime: false, reasons: ['auto-turn-no-engine', 'realtime-not-available'] });

  engines.registerEngine(fakeChunkStt([], { supports: (lang) => lang !== 'hi' }));
  caps = Session.capabilities(config, store, engines);
  assert.equal(caps.autoTurn, false);
  assert.ok(caps.reasons.includes('auto-turn-unsupported-language'));

  engines.clearRegistry();
  engines.registerEngine(fakeChunkStt());
  engines.registerEngine(fakeLive());
  caps = Session.capabilities(config, store, engines);
  assert.deepEqual(caps, { autoTurn: true, realtime: true, reasons: [] });

  caps = Session.capabilities({ ...config, b: { lang: 'xx' } }, store, engines);
  assert.equal(caps.realtime, false);
  assert.deepEqual(caps.reasons, ['realtime-unsupported-language']);

  engines.clearRegistry();
  engines.registerEngine(fakeLive({ needs: ['gemini-token'] }));
  caps = Session.capabilities(config, store, engines);
  assert.equal(caps.realtime, false);
  assert.ok(caps.reasons.includes('realtime-key-missing'));

  assert.equal(Session.capabilities({ ...config, overrides: { transcribeOnly: true } }, makeStore({ 'keys.gemini': 'k' }), engines).realtime, false);
});

// ---------------------------------------------------------------------------------------------
// Flow 1 — conversation, manual turns
// ---------------------------------------------------------------------------------------------

test('manual turns with a streaming recogniser: interim → final → translation spoken to the other side', async () => {
  const stt = fakeStreamStt();
  const mt = fakeMt();
  const tts = fakeTts({ hold: true });
  const { session, ev } = setup({ register: [stt, mt, tts] });

  await session.start();
  assert.deepEqual(ev.states, [{ phase: 'connecting', side: null }, { phase: 'idle', side: null, detail: 'manual' }]);
  assert.equal(ev.routes.length, 1, 'the privacy route is announced');
  await session.start();
  assert.equal(ev.states.length, 2, 'start() on a running session does nothing');

  session.setActiveSide('a');
  assert.deepEqual(session.state, { phase: 'listening', side: 'a' });
  assert.equal(stt.last.lang, 'en');

  stt.last.onInterim('hello wor');
  stt.last.onInterim('hello world how');
  stt.last.onFinal('Hello world, how are you?');
  await until(() => tts.calls.length === 1, 'speech');

  assert.equal(ev.segments.length, 4);
  const [first, second, heard, done] = ev.segments;
  assert.equal(new Set(ev.segments.map((seg) => seg.id)).size, 1, 'one segment, re-emitted');
  assert.deepEqual([first.source.text, first.source.final, first.target.final], ['hello wor', false, false]);
  assert.equal(second.source.text, 'hello world how');
  assert.deepEqual([heard.source.text, heard.source.final, heard.target.final], ['Hello world, how are you?', true, false]);
  assert.equal(done.side, 'a');
  assert.deepEqual(done.source, { lang: 'en', text: 'Hello world, how are you?', final: true });
  assert.deepEqual(done.target, { lang: 'hi', text: '[hi] Hello world, how are you?', final: true, engine: 'fake-mt' });
  assert.equal(typeof done.ms.mt, 'number');
  assert.equal(done.ms.total, done.ms.mt);
  assert.ok(done.t1 >= done.t0);
  assert.deepEqual(mt.calls.map((call) => [call.text, call.src, call.tgt]), [['Hello world, how are you?', 'en', 'hi']]);
  assert.deepEqual([tts.calls[0].text, tts.calls[0].lang], ['[hi] Hello world, how are you?', 'hi']);
  assert.deepEqual(session.state, { phase: 'speaking', side: 'a' });

  tts.finish();
  await until(() => session.state.phase === 'listening', 'listening again');
  assert.deepEqual(phases(ev), ['connecting', 'idle', 'listening:a', 'thinking:a', 'speaking:a', 'listening:a']);

  // The other side answers.
  session.setActiveSide('b');
  assert.equal(stt.sessions[0].handle.stopped, 1, 'the first side is no longer heard');
  assert.equal(stt.last.lang, 'hi');
  stt.last.onFinal('मैं ठीक हूँ, धन्यवाद');
  await until(() => tts.calls.length === 2, 'second speech');
  const reply = finals(ev).at(-1);
  assert.equal(reply.side, 'b');
  assert.equal(reply.seq, 2);
  assert.deepEqual([reply.source.lang, reply.target.lang, tts.calls[1].lang], ['hi', 'en', 'en']);
  tts.finish();

  session.setActiveSide(null);
  await until(() => session.state.phase === 'idle', 'idle');
  assert.deepEqual(session.state, { phase: 'idle', side: null, detail: 'manual' });
  session.setActiveSide('c');
  assert.equal(session.state.phase, 'idle', 'an unknown side is treated as nobody');
});

test('manual turns with a chunk transcriber: the microphone is cut into utterances in the tapped language', async () => {
  const stt = fakeChunkStt(['good morning', '', 'नमस्ते']);
  const mt = fakeMt();
  const tts = fakeTts();
  const { session, ev, capture, mic } = setup({ register: [stt, mt, tts] });
  await session.start();
  assert.equal(mic.asked, 0, 'the microphone is not opened before a side is tapped');

  session.setActiveSide('a');
  await until(() => capture.sessions.length === 1, 'capture');
  assert.equal(mic.asked, 1);
  capture.last.opts.onLevel(0.2);
  assert.deepEqual(ev.levels.at(-1), { rms: 0.2, side: 'a' });
  capture.last.opts.onChunk(chunk(1200), { t0: 500, t1: 1700 });
  capture.last.opts.onChunk(chunk(400), { t0: 2000, t1: 2400 });       // transcribes to nothing: no segment
  await until(() => finals(ev).length === 1, 'first translation');
  const seg = finals(ev)[0];
  assert.deepEqual([seg.side, seg.source.text, seg.target.text], ['a', 'good morning', '[hi] good morning']);
  assert.equal(seg.t1 - seg.t0, 1200, 'times come from the captured audio');
  assert.equal(typeof seg.ms.stt, 'number');
  assert.deepEqual(stt.calls.map((call) => call.lang), ['en', 'en']);

  // Switching sides flushes what the first side was still saying, then listens in the other language.
  const first = capture.last;
  session.setActiveSide('b');
  await until(() => capture.sessions.length === 2 && first.closed, 'second capture');
  assert.equal(first.flushes, 1);
  assert.equal(mic.asked, 1, 'the same microphone stream is reused');
  capture.last.opts.onChunk(chunk(900), { t0: 0, t1: 900 });
  await until(() => finals(ev).length === 2, 'second translation');
  assert.deepEqual([finals(ev)[1].side, stt.calls.at(-1).lang, finals(ev)[1].target.lang], ['b', 'hi', 'en']);

  session.setActiveSide(null);
  await until(() => capture.last.closed && mic.stopped === 1, 'microphone released');
  assert.deepEqual(session.state, { phase: 'idle', side: null, detail: 'manual' });
});

// ---------------------------------------------------------------------------------------------
// Flow 2 — conversation, one open microphone
// ---------------------------------------------------------------------------------------------

test('auto turns: one microphone, language detected per utterance, side by script, report, function words, previous speaker', async () => {
  const stt = fakeChunkStt([
    { text: 'where is the station', lang: 'hi' },           // Latin script: English, whatever the engine claims → a
    { text: 'स्टेशन पास में है' },                              // Devanagari → b
    { text: '12345' },                                      // nothing decides → the previous speaker (b)
    { text: 'thank you very much', lang: 'en' },
  ]);
  const mt = fakeMt();
  const tts = fakeTts();
  const { session, ev, capture, mic } = setup({ config: { turn: 'auto' }, register: [stt, mt, tts] });
  await session.start();
  assert.equal(session.flow, 'auto');
  assert.deepEqual(session.state, { phase: 'listening', side: null });
  assert.equal(mic.asked, 1);
  session.setActiveSide('a');
  assert.deepEqual(session.state, { phase: 'listening', side: null }, 'setActiveSide is ignored with an open microphone');

  for (let i = 0; i < 4; i++) capture.last.opts.onChunk(chunk(), { t0: i * 2000, t1: i * 2000 + 1000 });
  await until(() => finals(ev).length === 4, 'four translations');
  assert.deepEqual(stt.calls.map((call) => call.lang), ['auto', 'auto', 'auto', 'auto']);
  assert.deepEqual(finals(ev).map((seg) => seg.side), ['a', 'b', 'b', 'a']);
  assert.deepEqual(finals(ev).map((seg) => `${seg.source.lang}>${seg.target.lang}`), ['en>hi', 'hi>en', 'hi>en', 'en>hi']);
  assert.deepEqual(finals(ev).map((seg) => seg.seq), [1, 2, 3, 4], 'in the order they were said');
  assert.deepEqual(tts.calls.map((call) => call.lang), ['hi', 'en', 'en', 'hi']);
  capture.last.opts.onLevel(0.1);
  assert.deepEqual(ev.levels.at(-1), { rms: 0.1 });

  // Two languages in the same script: the engine's report, then function words, else the previous speaker.
  const same = fakeChunkStt([
    { text: 'OK', lang: 'es' },
    { text: 'the weather is nice and the sun is out today' },
    { text: 'OK' },
    { text: 'el tiempo es muy bueno y la casa es grande' },
    { text: 'Vale', lang: 'ca' },                           // a language that is neither: the previous speaker
  ]);
  const two = setup({ config: { turn: 'auto', b: { lang: 'es' } }, store: makeStore({ 'audio.speak': false }), register: [same, fakeMt(), fakeTts()] });
  await two.session.start();
  for (let i = 0; i < 5; i++) two.capture.last.opts.onChunk(chunk(), { t0: i * 2000, t1: i * 2000 + 1000 });
  await until(() => finals(two.ev).length === 5, 'five translations');
  assert.deepEqual(finals(two.ev).map((seg) => seg.side), ['b', 'a', 'a', 'b', 'b']);
});

test('a transcriber that falls behind drops the oldest utterance and says so once', async () => {
  const hold = gate();
  const stt = fakeChunkStt([hold.promise.then(() => 'first'), ...Array.from({ length: 12 }, (_, i) => `utterance ${i}`)]);
  const { session, ev, capture } = setup({ config: { turn: 'auto' }, register: [stt, fakeMt(), fakeTts()] });
  await session.start();
  for (let i = 0; i < 12; i++) capture.last.opts.onChunk(chunk(), { t0: i * 1000, t1: i * 1000 + 900 });
  assert.deepEqual(ev.errors.map((err) => [err.code, err.fatal]), [['overloaded', false]]);
  hold.open();
  await until(() => finals(ev).length === 9, 'the first utterance and the eight that were kept');
});

// ---------------------------------------------------------------------------------------------
// The chain
// ---------------------------------------------------------------------------------------------

test('translation memory: an exact hit short-circuits machine translation', async () => {
  const stt = fakeStreamStt();
  const mt = fakeMt(() => 'नमस्ते दोस्त');
  const { session, ev } = setup({ store: makeStore({ 'features.tm': true, 'audio.speak': false }), register: [stt, mt, fakeTts()], deps: { db: new MemoryDb() } });
  await session.start();
  session.setActiveSide('a');
  stt.last.onFinal('Hello, friend!');
  await until(() => finals(ev).length === 1, 'first');
  assert.equal(finals(ev)[0].tm, null);
  await tick(10);                                  // the memory is written off the hot path
  stt.last.onFinal('hello, FRIEND');               // same sentence after normalisation
  await until(() => finals(ev).length === 2, 'second');
  const hit = finals(ev)[1];
  assert.equal(mt.calls.length, 1, 'the engine was not asked again');
  assert.deepEqual(hit.tm, { kind: 'exact', score: 1 });
  assert.deepEqual([hit.target.text, hit.target.engine], ['नमस्ते दोस्त', 'tm']);

  // Off: the engine is asked every time.
  const again = setup({ store: makeStore({ 'features.tm': false, 'audio.speak': false }), register: [stt, mt, fakeTts()] });
  await again.session.start();
  again.session.setActiveSide('a');
  stt.last.onFinal('Hello, friend!');
  stt.last.onFinal('Hello, friend!');
  await until(() => finals(again.ev).length === 2, 'both');
  assert.equal(mt.calls.length, 3);
  assert.equal(finals(again.ev)[1].tm, null);
});

test('glossary: placeholders for plain engines, a prompt block for LLM engines, verification either way', async () => {
  const terms = [
    { id: 't1', source: 'Acme Cloud', target: 'एक्मे क्लाउड', srcLang: 'en', tgtLang: 'hi' },
    { id: 't2', source: 'Wi-Fi', target: null },
    { id: 't3', source: 'Bonjour', target: 'Hello', srcLang: 'fr', tgtLang: 'en' },   // another pair: ignored
  ];
  const stt = fakeStreamStt();
  const plain = fakeMt((text) => `अनुवाद: ${text}`);
  const one = setup({ store: makeStore({ 'audio.speak': false }), register: [stt, plain, fakeTts()], deps: { terms: () => terms } });
  await one.session.start();
  one.session.setActiveSide('a');
  assert.deepEqual(stt.last.phrases, ['Acme Cloud', 'Wi-Fi'], 'source terms bias the recogniser');
  stt.last.onFinal('Acme Cloud needs Wi-Fi');
  await until(() => finals(one.ev).length === 1, 'plain');
  const sent = plain.calls[0].text;
  assert.ok(!sent.includes('Acme') && !sent.includes('Wi-Fi'), `terms are hidden from the engine: ${sent}`);
  assert.equal(plain.calls[0].opts.glossary, undefined);
  let seg = finals(one.ev)[0];
  assert.ok(seg.target.text.includes('एक्मे क्लाउड') && seg.target.text.includes('Wi-Fi'), seg.target.text);
  assert.equal(seg.terms.hits.length, 2);
  assert.equal(seg.terms.misses.length, 0);

  // An engine that loses the placeholder: the miss is flagged.
  const lossy = fakeMt(() => 'कुछ और');
  const two = setup({ store: makeStore({ 'audio.speak': false }), register: [stt, lossy, fakeTts()], deps: { terms: () => terms } });
  await two.session.start();
  two.session.setActiveSide('a');
  stt.last.onFinal('Acme Cloud is down');
  await until(() => finals(two.ev).length === 1, 'lossy');
  seg = finals(two.ev)[0];
  assert.deepEqual([seg.terms.hits.length, seg.terms.misses.length], [0, 1]);
  assert.equal(seg.terms.misses[0].term.id, 't1');

  // An LLM engine reads the glossary instead.
  const llm = fakeMt(() => 'एक्मे क्लाउड को Wi-Fi चाहिए', { id: 'fake-llm', llm: true });
  const three = setup({ store: makeStore({ 'audio.speak': false, 'features.formality': 'formal' }), register: [stt, llm, fakeTts()], deps: { terms: () => terms } });
  await three.session.start();
  three.session.setActiveSide('a');
  stt.last.onFinal('Acme Cloud needs Wi-Fi');
  await until(() => finals(three.ev).length === 1, 'llm');
  assert.equal(llm.calls[0].text, 'Acme Cloud needs Wi-Fi', 'the text is sent as it is');
  assert.ok(llm.calls[0].opts.glossary.includes('Acme Cloud') && llm.calls[0].opts.glossary.includes('एक्मे क्लाउड'));
  assert.ok(!llm.calls[0].opts.glossary.includes('Bonjour'));
  assert.equal(llm.calls[0].opts.formality, 'formal');
  assert.equal(finals(three.ev)[0].terms.hits.length, 2);
  stt.last.onFinal('And it needs it now');
  await until(() => finals(three.ev).length === 2, 'llm context');
  assert.deepEqual(llm.calls[1].opts.context, [{ source: 'Acme Cloud needs Wi-Fi', target: 'एक्मे क्लाउड को Wi-Fi चाहिए' }]);

  // Feature off: nothing is protected, nothing is verified.
  const off = setup({ store: makeStore({ 'audio.speak': false, 'features.glossary': false }), register: [stt, plain, fakeTts()], deps: { terms: () => terms } });
  await off.session.start();
  off.session.setActiveSide('a');
  assert.deepEqual(stt.last.phrases, []);
  stt.last.onFinal('Acme Cloud needs Wi-Fi');
  await until(() => finals(off.ev).length === 1, 'off');
  assert.equal(plain.calls.at(-1).text, 'Acme Cloud needs Wi-Fi');
  assert.equal(finals(off.ev)[0].terms, null);
});

test('adaptation is made for the listener: my preferences for what they say, their locale for what I say', async () => {
  const stt = fakeStreamStt();
  const rates = { base: 'USD', rates: { INR: 90 }, source: 'static' };
  const { session, ev, adapt } = setup({ store: makeStore({ 'audio.speak': false }), register: [stt, fakeMt(), fakeTts()], deps: { rates: () => rates, now: () => 1_800_000_000_000 } });
  await session.start();
  session.setActiveSide('a');
  stt.last.onFinal('It is 5 miles away');
  await until(() => finals(ev).length === 1, 'a spoke');
  session.setActiveSide('b');
  stt.last.onFinal('यह 8 किलोमीटर दूर है');
  await until(() => finals(ev).length === 2, 'b spoke');

  const [forThem, forMe] = adapt.calls;
  assert.equal(forThem.text, 'It is 5 miles away');
  assert.equal(forThem.srcLang, 'en');
  assert.equal(forThem.prefs.locale, 'hi-IN', "side b's listener gets the defaults of their language's locale");
  assert.equal(forThem.prefs.timeZone, MY_PREFS.timeZone, 'in the time zone both people are in');
  assert.equal(forThem.ctx.srcRegion, 'US');
  assert.equal(forThem.ctx.rates, rates);
  assert.equal(forThem.ctx.now.getTime(), 1_800_000_000_000);
  assert.equal(forMe.prefs, MY_PREFS, 'what they say is adapted with my own preferences');
  assert.equal(forMe.srcLang, 'hi');
  assert.equal(forMe.ctx.srcRegion, 'IN');
  assert.equal(finals(ev)[0].adaptations[0].note, 'hi-IN');
  assert.equal(finals(ev)[1].adaptations[0].note, 'en-US');

  const off = setup({ store: makeStore({ 'audio.speak': false, 'features.adapt': false }), register: [stt, fakeMt(), fakeTts()] });
  await off.session.start();
  off.session.setActiveSide('a');
  stt.last.onFinal('It is 5 miles away');
  await until(() => finals(off.ev).length === 1, 'adapt off');
  assert.equal(off.adapt.calls.length, 0);
  assert.deepEqual(finals(off.ev)[0].adaptations, []);
});

test('romanization: the engine\'s own first, the transliterator as fallback, none for my own script or when off', async () => {
  const stt = fakeStreamStt();
  const replies = [{ text: 'नमस्ते दुनिया', roman: 'namaste duniya' }, { text: 'शुभ रात्रि' }, { text: 'Good night' }];
  const mt = fakeMt(() => replies.shift());
  const { session, ev } = setup({ store: makeStore({ 'audio.speak': false }), register: [stt, mt, fakeTts()] });
  await session.start();
  session.setActiveSide('a');
  stt.last.onFinal('Hello world');
  stt.last.onFinal('Good night');
  await until(() => finals(ev).length === 2, 'two');
  session.setActiveSide('b');
  stt.last.onFinal('शुभ रात्रि');
  await until(() => finals(ev).length === 3, 'three');
  assert.equal(finals(ev)[0].target.roman, 'namaste duniya', 'engine-provided');
  assert.equal(finals(ev)[1].target.roman, 'rom(hi)', 'offline fallback');
  assert.equal('roman' in finals(ev)[2].target, false, 'a translation in my own script needs none');

  const off = setup({ store: makeStore({ 'audio.speak': false, 'features.romanize': 'off' }), register: [stt, fakeMt(() => ({ text: 'नमस्ते', roman: 'namaste' })), fakeTts()] });
  await off.session.start();
  off.session.setActiveSide('a');
  stt.last.onFinal('Hello');
  await until(() => finals(off.ev).length === 1, 'off');
  assert.equal('roman' in finals(off.ev)[0].target, false);

  // 'auto' is about my script: a Hindi speaker reading Hindi does not need it, 'on' gives it anyway.
  for (const [policy, expected] of [['auto', undefined], ['on', 'rom(hi)']]) {
    const mine = setup({
      config: { a: { lang: 'hi' }, b: { lang: 'en' } },
      store: makeStore({ 'audio.speak': false, 'features.romanize': policy }), register: [stt, fakeMt(() => 'नमस्ते'), fakeTts()],
    });
    await mine.session.start();
    mine.session.setActiveSide('b');
    stt.last.onFinal('Hello');
    await until(() => finals(mine.ev).length === 1, policy);
    assert.equal(finals(mine.ev)[0].target.roman, expected, policy);
  }
});

// ---------------------------------------------------------------------------------------------
// Voice and ducking
// ---------------------------------------------------------------------------------------------

test('ducking: the recogniser is paused while the app speaks, and speech never overlaps', async () => {
  const stt = fakeStreamStt();
  const tts = fakeTts({ hold: true });
  const { session, ev } = setup({ store: makeStore({ 'audio.duck': 'on', 'audio.rate': 1.2, 'audio.voices': { hi: 'voice-1' } }), register: [stt, fakeMt(), tts] });
  await session.start();
  session.setActiveSide('a');
  const handle = stt.last.handle;
  stt.last.onFinal('first sentence');
  stt.last.onFinal('second sentence');
  await until(() => tts.calls.length === 1 && finals(ev).length === 2, 'first utterance speaking, second translated');
  assert.deepEqual([handle.paused, handle.resumed], [1, 0]);
  assert.equal(tts.calls.length, 1, 'the second waits for the first');
  assert.deepEqual([tts.calls[0].opts.rate, tts.calls[0].opts.voice], [1.2, 'voice-1']);
  stt.last.onInterim('this is the app hearing itself');
  assert.equal(ev.segments.some((seg) => seg.source.text.includes('hearing itself')), false, 'nothing is heard while ducked');
  tts.finish();
  await until(() => tts.calls.length === 2, 'second utterance');
  assert.equal(handle.resumed, 0, 'still ducked between two utterances');
  tts.finish();
  await until(() => handle.resumed === 1, 'resumed');
  assert.deepEqual(session.state, { phase: 'listening', side: 'a' });
  assert.equal(typeof finals(ev)[0].id, 'string');
});

test('ducking policy: off never, auto unless headphones or split-ear, a chunk microphone is muted', async () => {
  const run = async (values, router) => {
    const stt = fakeStreamStt();
    const tts = fakeTts({ hold: true });
    const made = setup({ store: makeStore(values), register: [stt, fakeMt(), tts], deps: { router } });
    await made.session.start();
    made.session.setActiveSide('a');
    stt.last.onFinal('a sentence to speak');
    await until(() => tts.calls.length === 1, 'speaking');
    const paused = stt.last.handle.paused;
    tts.finish();
    return paused;
  };
  assert.equal(await run({ 'audio.duck': 'off' }, null), 0);
  assert.equal(await run({ 'audio.duck': 'auto' }, null), 1, 'no router: assume a loudspeaker');
  assert.equal(await run({ 'audio.duck': 'auto' }, fakeRouter('default', null)), 1, 'unknown output: assume a loudspeaker');
  assert.equal(await run({ 'audio.duck': 'auto' }, fakeRouter('default', true)), 0, 'headphones');
  assert.equal(await run({ 'audio.duck': 'auto' }, fakeRouter('split', null)), 0, 'two people sharing earbuds');
  assert.equal(await run({ 'audio.duck': 'on' }, fakeRouter('split', true)), 1);

  const stt = fakeChunkStt(['hello there']);
  const tts = fakeTts({ hold: true });
  const { session, capture } = setup({ config: { turn: 'auto' }, register: [stt, fakeMt(), tts] });
  await session.start();
  capture.last.opts.onChunk(chunk(), { t0: 0, t1: 1000 });
  await until(() => tts.calls.length === 1, 'speaking');
  assert.equal(capture.last.muted, true);
  tts.finish();
  await until(() => capture.last.muted === false, 'unmuted');
});

test('a routable voice plays into the listener\'s lane of the output router; no voice is a quiet, single warning', async () => {
  const stt = fakeStreamStt();
  const tts = fakeTts({ routable: true });
  const { session } = setup({ register: [stt, fakeMt(), tts], deps: { router: fakeRouter('split') } });
  await session.start();
  session.setActiveSide('a');
  stt.last.onFinal('for the other person');
  await until(() => tts.calls.length === 1, 'spoken');
  assert.deepEqual(tts.calls[0].opts.destination, { lane: 'b' }, 'what a says is for b to hear');
  session.setActiveSide('b');
  stt.last.onFinal('मेरे लिए');
  await until(() => tts.calls.length === 2, 'spoken back');
  assert.deepEqual(tts.calls[1].opts.destination, { lane: 'a' });

  const mute = setup({ register: [stt, fakeMt(), fakeTts({ supports: () => false })] });
  await mute.session.start();
  mute.session.setActiveSide('a');
  stt.last.onFinal('nobody can say this');
  stt.last.onFinal('nor this');
  await until(() => finals(mute.ev).length === 2 && mute.ev.errors.length > 0, 'warning');
  await tick(5);
  assert.deepEqual(mute.ev.errors.map((err) => [err.code, err.fatal]), [['no-voice', false]]);
  assert.deepEqual(mute.session.state, { phase: 'listening', side: 'a' });
});

test('replay speaks a translation again, also after the session stopped', async () => {
  const stt = fakeStreamStt();
  const tts = fakeTts();
  const { session, ev } = setup({ register: [stt, fakeMt(), tts] });
  await session.start();
  session.setActiveSide('a');
  stt.last.onFinal('say it again');
  await until(() => tts.calls.length === 1, 'spoken');
  const id = finals(ev)[0].id;
  session.replay(id);
  await until(() => tts.calls.length === 2, 'replayed');
  assert.equal(tts.calls[1].text, '[hi] say it again');
  session.replay('no-such-segment');
  await session.stop();
  session.replay(id);
  await until(() => tts.calls.length === 3, 'replayed after stop');
  await until(() => session.state.phase === 'idle', 'idle after the replay');
});

// ---------------------------------------------------------------------------------------------
// Enrichments
// ---------------------------------------------------------------------------------------------

test('meaning check and notes re-emit the segment after it was spoken; short segments are skipped', async () => {
  const stt = fakeStreamStt();
  const back = gate();
  const mt = fakeMt(async (text, src, tgt) => {
    if (src === 'hi') { await back.promise; return 'I will not come to the office tomorrow'; }
    return 'मैं कल दफ़्तर आऊँगा';
  });
  const tts = fakeTts();
  const notes = { calls: [], createNotesEngine: () => ({ annotate: async (input, opts) => { notes.calls.push({ input, opts }); return [{ type: 'register', text: 'polite form' }]; }, cancelAll() {} }) };
  const store = makeStore({ 'features.verify': true, 'features.notes': true, 'keys.anthropic': 'sk-test', 'ui.locale': 'hi' });
  const { session, ev } = setup({ store, register: [stt, mt, tts], deps: { modules: { notes } } });
  await session.start();
  session.setActiveSide('a');
  stt.last.onFinal('I will come to the office tomorrow');
  await until(() => tts.calls.length === 1, 'spoken before the check finished');
  assert.equal(finals(ev).at(-1).verify, null);
  await until(() => notes.calls.length === 1 && ev.segments.at(-1).notes.length === 1, 'notes');
  assert.deepEqual(ev.segments.at(-1).notes, [{ type: 'register', text: 'polite form' }]);
  assert.deepEqual(notes.calls[0].input, {
    source: 'I will come to the office tomorrow', target: 'मैं कल दफ़्तर आऊँगा', srcLang: 'en', tgtLang: 'hi', uiLang: 'hi', context: [],
  });
  assert.deepEqual([notes.calls[0].opts.provider, notes.calls[0].opts.apiKey], ['claude', 'sk-test']);

  back.open();
  await until(() => ev.segments.at(-1).verify, 'meaning check');
  const checked = ev.segments.at(-1);
  assert.equal(checked.id, finals(ev)[0].id, 'the same segment, re-emitted');
  assert.equal(checked.verify.back, 'I will not come to the office tomorrow');
  assert.ok(checked.verify.flags.includes('negation-mismatch'), JSON.stringify(checked.verify));
  assert.notEqual(checked.verify.level, 'ok');
  assert.deepEqual(mt.calls.at(-1).src, 'hi');

  const before = ev.segments.length;
  const calls = mt.calls.length;
  stt.last.onFinal('Yes, thanks');
  await until(() => tts.calls.length === 2, 'short one spoken');
  await tick(20);
  assert.equal(mt.calls.length, calls + 1, 'no back-translation for two words');
  assert.equal(ev.segments.length, before + 2, 'source final + translation, nothing more');
});

test('enrichments are cancelled by stop(): nothing is emitted afterwards', async () => {
  const stt = fakeStreamStt();
  const back = gate();
  const mt = fakeMt(async (text, src) => { if (src === 'hi') await back.promise; return 'कुछ अनुवादित पाठ यहाँ है'; });
  const { session, ev } = setup({ store: makeStore({ 'features.verify': true, 'audio.speak': false }), register: [stt, mt, fakeTts()] });
  await session.start();
  session.setActiveSide('a');
  stt.last.onFinal('this sentence is long enough to check');
  await until(() => mt.calls.length === 2, 'back-translation in flight');
  await session.stop();
  const count = ev.segments.length;
  back.open();
  await tick(20);
  assert.equal(ev.segments.length, count);
  assert.equal(ev.segments.at(-1).verify, null);
});

test('createEnricher: off by default, independent failures, bounded queue', async () => {
  const store = makeStore({ 'features.verify': true, 'features.notes': true, 'keys.gemini': 'g' });
  engines.registerEngine(fakeMt(() => { throw new AppError('network'); }));
  const updates = [];
  const enricher = createEnricher({
    store, engines, verify: { compare: () => ({ score: 1, level: 'ok', flags: [] }) },
    loadNotes: async () => ({ annotate: async (input, opts) => [{ type: 'idiom', text: opts.provider }] }),
    uiLang: () => 'en', onUpdate: (seg) => updates.push(seg.id),
  });
  const seg = (id, text = 'a sentence with enough words') => ({ id, source: { lang: 'en', text, final: true }, target: { lang: 'hi', text: 'पर्याप्त शब्दों वाला वाक्य', final: true, engine: 'x' }, notes: [], verify: null });
  const one = seg('one');
  enricher.add(one);
  await enricher.idle();
  assert.deepEqual(updates, ['one'], 'the notes arrived although the meaning check failed');
  assert.deepEqual(one.notes, [{ type: 'idiom', text: 'gemini' }]);
  assert.equal(one.verify, null);

  enricher.add(seg('short', 'too short'));
  enricher.add({ ...seg('same'), target: { lang: 'en', text: 'x y z w', final: true, engine: 'none' } });
  enricher.add({ ...seg('failed'), target: { lang: 'hi', text: 'x', final: true, error: 'network' } });
  assert.equal(enricher.pending, 0);

  store.set('privacy.localOnly', true);
  const local = seg('local');
  enricher.add(local);
  await enricher.idle();
  assert.deepEqual(local.notes, [], 'no cloud notes in local-only mode');

  store.set('features.verify', false);
  store.set('features.notes', false);
  enricher.add(seg('off'));
  assert.equal(enricher.pending, 0);
});

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

test('a failed translation marks the segment and the session goes on', async () => {
  const stt = fakeStreamStt();
  let fail = true;
  const mt = fakeMt((text) => { if (fail) throw new AppError('network', 'offline', { engine: 'fake-mt' }); return `ok ${text}`; });
  const tts = fakeTts();
  const { session, ev } = setup({ register: [stt, mt, tts] });
  await session.start();
  session.setActiveSide('a');
  stt.last.onFinal('this will fail');
  await until(() => ev.errors.length === 1, 'error');
  assert.deepEqual(ev.errors[0], { code: 'network', message: 'offline', fatal: false, data: { engine: 'fake-mt' } });
  const failed = ev.segments.at(-1);
  assert.deepEqual([failed.target.final, failed.target.error, failed.target.text], [true, 'network', '']);
  assert.equal(tts.calls.length, 0);
  assert.deepEqual(session.state, { phase: 'listening', side: 'a' });
  fail = false;
  stt.last.onFinal('this will work');
  await until(() => tts.calls.length === 1, 'recovered');
  assert.equal(finals(ev).at(-1).target.text, 'ok this will work');
});

test('fatal errors end the session: no engine, missing key, local-only, microphone refused, recogniser refused', async () => {
  // No translator for the pair.
  let made = setup({ store: makeStore({ 'engines.mt': 'fake-mt' }), register: [fakeStreamStt(), fakeMt(undefined, { supports: (src, tgt) => tgt !== 'hi' }), fakeTts()] });
  await made.session.start();
  assert.deepEqual(made.ev.errors.map((err) => [err.code, err.fatal]), [['unsupported-language', true]]);
  assert.deepEqual(made.session.state, { phase: 'error', side: null });
  assert.equal(made.session.running, false);

  // The chosen engine needs a key.
  made = setup({ store: makeStore({ 'engines.mt': 'fake-mt' }), register: [fakeStreamStt(), fakeMt(undefined, { needs: ['gemini'] }), fakeTts()] });
  await made.session.start();
  assert.deepEqual(made.ev.errors.map((err) => [err.code, err.fatal, err.data.needs]), [['key-missing', true, ['gemini']]]);

  // Local-only mode with cloud engines only.
  made = setup({ store: makeStore({ 'privacy.localOnly': true }), register: [fakeStreamStt(), fakeMt(undefined, { where: 'google' }), fakeTts()] });
  await made.session.start();
  assert.deepEqual(made.ev.errors.map((err) => [err.code, err.fatal]), [['local-only', true]]);

  // The microphone is refused.
  made = setup({
    config: { turn: 'auto' }, register: [fakeChunkStt(), fakeMt(), fakeTts()],
    deps: { getUserMedia: async () => { throw Object.assign(new Error('denied'), { name: 'NotAllowedError' }); } },
  });
  await made.session.start();
  assert.deepEqual(made.ev.errors.map((err) => [err.code, err.fatal]), [['mic-denied', true]]);
  assert.equal(made.session.state.phase, 'error');
  made = setup({
    config: { turn: 'auto' }, register: [fakeChunkStt(), fakeMt(), fakeTts()],
    deps: { getUserMedia: async () => { throw Object.assign(new Error('none'), { name: 'NotFoundError' }); } },
  });
  await made.session.start();
  assert.deepEqual(made.ev.errors.map((err) => err.code), ['mic-unavailable']);

  // The recogniser reports it mid-session.
  const stt = fakeStreamStt();
  made = setup({ register: [stt, fakeMt(), fakeTts()] });
  await made.session.start();
  made.session.setActiveSide('a');
  stt.last.onError(new AppError('network', 'hiccup'));
  assert.deepEqual(made.ev.errors.map((err) => [err.code, err.fatal]), [['network', false]]);
  assert.equal(made.session.running, true);
  stt.last.onError(new AppError('mic-denied', 'blocked'));
  assert.deepEqual(made.ev.errors.at(-1), { code: 'mic-denied', message: 'blocked', fatal: true, data: {} });
  assert.equal(made.session.state.phase, 'error');
  assert.equal(stt.last.handle.aborted, 1);
  await made.session.stop({ drain: false });
  assert.equal(made.session.state.phase, 'error', 'stop() after a fatal error keeps the error visible');

  // …and the session can be started again.
  await made.session.start();
  assert.deepEqual(made.session.state, { phase: 'idle', side: null, detail: 'manual' });

  // A conversation needs two known languages.
  made = setup({ config: { b: { lang: 'auto' } }, register: [fakeStreamStt(), fakeMt(), fakeTts()] });
  await made.session.start();
  assert.deepEqual(made.ev.errors.map((err) => [err.code, err.fatal]), [['unsupported-language', true]]);
});

// ---------------------------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------------------------

test('history: a session record on start and stop, final segments in batches, enrichments update them', async () => {
  const db = new MemoryDb();
  const puts = [];
  const putMany = db.putMany.bind(db);
  db.putMany = (name, rows) => { puts.push([name, rows.length]); return putMany(name, rows); };
  const stt = fakeStreamStt();
  let clock = 1_000_000;
  const { session, ev } = setup({
    store: makeStore({ 'audio.speak': false, 'features.verify': true }), register: [stt, fakeMt((text, src) => (src === 'hi' ? 'back again' : `[hi] ${text}`)), fakeTts()],
    deps: { db, now: () => clock },
  });
  await session.start();
  await tick(5);
  let record = await db.get('sessions', session.id);
  assert.deepEqual(record, { id: session.id, kind: 'converse', mode: 'chunked', a: 'en', b: 'hi', startedAt: 1_000_000, endedAt: null, count: 0, title: '' });

  session.setActiveSide('a');
  stt.last.onInterim('interim results are never stored');
  clock += 1500;
  stt.last.onFinal('The first thing that was said');
  stt.last.onFinal('The second thing that was said');
  await until(() => finals(ev).length >= 2 && ev.segments.at(-1).verify, 'both translated and checked');
  await tick(30);
  const rows = await db.all('segments', { index: 'bySession' });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => [row.sessionId, row.seq, row.source.text, row.target.final]), [
    [session.id, 1, 'The first thing that was said', true],
    [session.id, 2, 'The second thing that was said', true],
  ]);
  assert.ok(rows.every((row) => row.verify && row.verify.back === 'back again'), 'the enriched segment replaced the first write');
  const writes = puts.filter(([name]) => name === 'segments');
  assert.ok(writes.length >= 1 && writes.length <= 3, `batched writes: ${JSON.stringify(puts)}`);
  assert.equal(rows[0].t0, 0);
  assert.equal(rows[0].t1, 1500);

  clock += 500;
  await session.stop();
  await tick(5);
  record = await db.get('sessions', session.id);
  assert.deepEqual(record, { id: session.id, kind: 'converse', mode: 'chunked', a: 'en', b: 'hi', startedAt: 1_000_000, endedAt: 1_002_000, count: 2, title: 'The first thing that was said' });

  // Restarting continues the same record.
  await session.start();
  session.setActiveSide('a');
  stt.last.onFinal('And a third thing after the restart');
  await until(() => finals(ev).some((seg) => seg.seq === 3), 'third');
  await session.stop();
  await tick(10);
  assert.equal((await db.get('sessions', session.id)).count, 3);
  assert.equal(await db.count('segments'), 3);
  assert.equal(await db.count('sessions'), 1);
});

test('history off, or a text session: nothing is stored', async () => {
  const db = new MemoryDb();
  const stt = fakeStreamStt();
  const { session, ev } = setup({ store: makeStore({ 'privacy.history': false, 'audio.speak': false }), register: [stt, fakeMt(), fakeTts()], deps: { db } });
  await session.start();
  session.setActiveSide('a');
  stt.last.onFinal('do not remember this');
  await until(() => finals(ev).length === 1, 'translated');
  await session.stop();
  await tick(20);
  assert.equal(await db.count('sessions'), 0);
  assert.equal(await db.count('segments'), 0);

  const text = setup({ config: { kind: 'text', input: { type: 'none' } }, register: [fakeMt()], deps: { db } });
  await text.session.pushText('typed text is not history', 'a');
  await tick(20);
  assert.equal(await db.count('sessions'), 0);
  assert.equal(await db.count('segments'), 0);
});

test('a storage failure is reported once and never stops the interpreter', async () => {
  const db = new MemoryDb();
  db.put = () => Promise.reject(new Error('quota exceeded'));
  db.putMany = () => Promise.reject(new Error('quota exceeded'));
  const stt = fakeStreamStt();
  const { session, ev } = setup({ store: makeStore({ 'audio.speak': false }), register: [stt, fakeMt(), fakeTts()], deps: { db } });
  await session.start();
  session.setActiveSide('a');
  stt.last.onFinal('still translated');
  await until(() => finals(ev).length === 1, 'translated');
  await tick(30);
  assert.deepEqual(ev.errors.map((err) => [err.code, err.fatal]), [['storage', false]]);
  assert.equal(session.running, true);
});

// ---------------------------------------------------------------------------------------------
// Stop and drain
// ---------------------------------------------------------------------------------------------

test('stop({drain:true}) lets the last translation finish and be spoken', async () => {
  const stt = fakeStreamStt();
  const slow = gate();
  const mt = fakeMt(async (text) => { await slow.promise; return `[hi] ${text}`; });
  const tts = fakeTts({ hold: true });
  const { session, ev } = setup({ register: [stt, mt, tts] });
  await session.start();
  session.setActiveSide('a');
  stt.last.onInterim('one last');
  const handle = stt.last.handle;
  let stopped = false;
  const stopping = session.stop({ drain: true }).then(() => { stopped = true; });
  assert.equal(session.state.phase, 'draining');
  assert.equal(handle.stopped, 1, 'the recogniser is asked to finish, not aborted');
  stt.last.onFinal('one last thing');                     // its last result arrives after stop()
  await until(() => mt.calls.length === 1, 'translation started');
  slow.open();
  await until(() => tts.calls.length === 1, 'speech started');
  await tick(10);
  assert.equal(stopped, false, 'still waiting for the voice');
  tts.finish();
  await stopping;
  assert.equal(finals(ev).at(-1).target.text, '[hi] one last thing');
  assert.deepEqual(phases(ev).slice(-2), ['draining', 'idle']);
  assert.equal(tts.cancelled, 1);
});

test('drain: an interim result that never became final is translated as it stands; the wait has a ceiling', async () => {
  const stt = fakeStreamStt();
  const never = gate();
  const mt = fakeMt(async (text) => { if (text.includes('stuck')) await never.promise; return `[hi] ${text}`; });
  const { session, ev } = setup({ store: makeStore({ 'audio.speak': false }), register: [stt, mt, fakeTts()] });
  await session.start();
  session.setActiveSide('a');
  stt.last.onInterim('half a sentence');
  await session.stop({ drain: true });
  assert.equal(finals(ev).at(-1).target.text, '[hi] half a sentence');

  await session.start();
  session.setActiveSide('a');
  stt.last.onFinal('this one is stuck');
  await until(() => mt.calls.length === 2, 'in flight');
  const started = Date.now();
  await session.stop({ drain: true });
  assert.ok(Date.now() - started < 1500, 'the ceiling ended the wait');
  assert.equal(session.state.phase, 'idle');
  const count = ev.segments.length;
  never.open();
  await tick(20);
  assert.equal(ev.segments.length, count, 'a translation that arrives after the stop is dropped');
});

test('stop() without drain cuts everything off; the session can be started again', async () => {
  const stt = fakeChunkStt(['spoken words']);
  const tts = fakeTts({ hold: true });
  const { session, ev, capture, mic } = setup({ config: { turn: 'auto' }, register: [stt, fakeMt(), tts] });
  await session.start();
  capture.last.opts.onChunk(chunk(), { t0: 0, t1: 1000 });
  await until(() => tts.calls.length === 1, 'speaking');
  await session.stop();
  assert.equal(tts.cancelled, 1);
  assert.equal(tts.calls[0].opts.signal.aborted, true);
  assert.equal(capture.last.closed, true);
  assert.equal(mic.stopped, 1, 'the microphone is released');
  assert.deepEqual(session.state, { phase: 'idle', side: null });
  assert.deepEqual(ev.levels.at(-1), { rms: 0 });
  capture.sessions[0].opts.onChunk(chunk(), { t0: 0, t1: 1000 });       // a late chunk from the closed capture
  await tick(10);
  assert.equal(stt.calls.length, 1);

  stt.script.push('after the restart');
  await session.start();
  assert.equal(capture.sessions.length, 2);
  assert.equal(mic.asked, 2);
  capture.last.opts.onChunk(chunk(), { t0: 0, t1: 1000 });
  await until(() => finals(ev).length === 2, 'translated after restart');
  assert.equal(finals(ev)[1].seq, 2);
  await session.stop();
  await session.stop();
  assert.equal(ev.states.filter((state) => state.phase === 'idle').length, 2, 'stopping twice announces idle once per stop');
});

// ---------------------------------------------------------------------------------------------
// Flow 3 — conversation through two live sessions
// ---------------------------------------------------------------------------------------------

test('realtime conversation: two live sessions, the one with output makes the segment, the other stays silent', async () => {
  const live = fakeLive();
  const router = fakeRouter('split');
  const terms = [{ id: 't1', source: 'Acme Cloud', target: 'एक्मे क्लाउड', srcLang: 'en', tgtLang: 'hi' }];
  const realtime = { buildInstruction: ({ terms: list, srcLang, tgtLang, formality }) => (list.length ? `glossary ${srcLang}>${tgtLang}: ${list.map((term) => term.source).join(',')} (${formality})` : '') };
  const { session, ev, capture, mic, adapt } = setup({
    config: { mode: 'realtime', turn: 'auto' }, register: [live, fakeMt(), fakeTts()],
    deps: { router, terms: () => terms, modules: { realtime } },
  });
  await session.start();
  assert.equal(session.flow, 'realtime');
  assert.equal(live.opened.length, 2);
  const toMe = live.byTarget('en');
  const toThem = live.byTarget('hi');
  assert.deepEqual([toMe.options.id, toMe.options.source, toMe.options.echoTarget, toMe.options.destination], ['to-a', 'hi', false, { lane: 'a' }]);
  assert.deepEqual([toThem.options.id, toThem.options.source, toThem.options.echoTarget, toThem.options.destination], ['to-b', 'en', false, { lane: 'b' }]);
  assert.equal(toThem.options.systemInstruction, 'glossary en>hi: Acme Cloud (auto)');
  assert.equal('systemInstruction' in toMe.options, false, 'no terms for that direction: no instruction');
  assert.ok(toMe.connected && toThem.connected);
  assert.deepEqual(session.state, { phase: 'listening', side: null });
  assert.equal(mic.asked, 1);

  // One microphone feeds both.
  capture.last.opts.onSamples(new Float32Array(1600), { t0: 0, t1: 100 });
  assert.deepEqual([toMe.samples, toThem.samples], [1600, 1600]);
  capture.last.opts.onLevel(0.3);
  assert.deepEqual(ev.levels.at(-1), { rms: 0.3 });

  // I speak English: both hear it, only the session targeting Hindi talks.
  toMe.options.onTranscript({ kind: 'input', text: 'It is 5 miles', final: false, lang: 'en', id: 'to-a' });
  toThem.options.onTranscript({ kind: 'input', text: 'It is 5 miles', final: false, lang: 'en', id: 'to-b' });
  assert.equal(ev.segments.length, 0, 'no segment before there is a translation');
  toThem.options.onTranscript({ kind: 'output', text: 'यह 8', final: false, lang: 'hi', id: 'to-b' });
  assert.equal(ev.segments.length, 1);
  assert.deepEqual([ev.segments[0].side, ev.segments[0].source.text, ev.segments[0].target.text, ev.segments[0].target.final], ['a', 'It is 5 miles', 'यह 8', false]);
  assert.deepEqual(session.state, { phase: 'speaking', side: 'a' });
  toThem.options.onTranscript({ kind: 'input', text: 'It is 5 miles away', final: false, lang: 'en', id: 'to-b' });
  toThem.options.onTranscript({ kind: 'output', text: 'यह 8 किलोमीटर दूर है', final: false, lang: 'hi', id: 'to-b' });
  toMe.options.onTurn({ input: 'It is 5 miles away', output: '', inLang: 'en', outLang: 'en', by: 'silence', seq: 1, id: 'to-a' });
  toThem.options.onTranscript({ kind: 'input', text: 'It is 5 miles away', final: true, lang: 'en', id: 'to-b' });
  toThem.options.onTranscript({ kind: 'output', text: 'यह 8 किलोमीटर दूर है', final: true, lang: 'hi', id: 'to-b' });
  toThem.options.onTurn({ input: 'It is 5 miles away', output: 'यह 8 किलोमीटर दूर है', inLang: 'en', outLang: 'hi', by: 'turnComplete', seq: 1, id: 'to-b' });

  assert.equal(finals(ev).length, 1);
  const mine = finals(ev)[0];
  assert.equal(new Set(ev.segments.map((seg) => seg.id)).size, 1, 'the silent session made no segment');
  assert.deepEqual([mine.side, mine.source.lang, mine.source.text, mine.target.lang, mine.target.text, mine.target.engine], ['a', 'en', 'It is 5 miles away', 'hi', 'यह 8 किलोमीटर दूर है', 'fake-live']);
  assert.equal(mine.target.roman, 'rom(hi)', 'the chain runs on the transcripts');
  assert.equal(mine.adaptations.length, 1);
  assert.equal(adapt.calls[0].prefs.locale, 'hi-IN');
  await until(() => session.state.phase === 'listening', 'listening again');

  // They answer in Hindi: now the other session talks, without any interim transcript first.
  toMe.options.onTurn({ input: 'धन्यवाद', output: 'Thank you', inLang: 'hi', outLang: 'en', by: 'generationComplete', seq: 2, id: 'to-a' });
  toThem.options.onTurn({ input: 'धन्यवाद', output: '', inLang: 'hi', outLang: 'hi', by: 'silence', seq: 2, id: 'to-b' });
  const theirs = finals(ev)[1];
  assert.deepEqual([theirs.side, theirs.seq, theirs.source.lang, theirs.target.lang, theirs.target.text], ['b', 2, 'hi', 'en', 'Thank you']);
  assert.equal(adapt.calls.at(-1).prefs, MY_PREFS);

  // Usage is the sum of both sessions.
  toMe.options.onUsage({ secondsIn: 10, secondsOut: 2, tokens: 300, estCostUsd: 0.01, id: 'to-a' });
  toThem.options.onUsage({ secondsIn: 10, secondsOut: 4, tokens: 350, estCostUsd: 0.02, id: 'to-b' });
  assert.deepEqual(ev.usage.at(-1), { secondsIn: 20, secondsOut: 6, tokens: 650, estCostUsd: 0.03 });

  // A changed glossary restarts the session that carries it.
  terms.push({ id: 't2', source: 'Zephyr', target: 'ज़ेफ़र', srcLang: 'en', tgtLang: 'hi' });
  await session.reloadGlossary();
  assert.deepEqual(toThem.restarts, [{ systemInstruction: 'glossary en>hi: Acme Cloud,Zephyr (auto)' }]);
  assert.deepEqual(toMe.restarts, []);

  // Connection trouble shows, and clears.
  toMe.options.onState('reconnecting', { id: 'to-a' });
  assert.deepEqual(session.state, { phase: 'listening', side: null, detail: 'reconnecting' });
  toMe.options.onState('live', { id: 'to-a' });
  assert.deepEqual(session.state, { phase: 'listening', side: null });
  toMe.options.onError(new AppError('setup-degraded', 'no instruction'));
  toMe.options.onError(new AppError('network', 'blip', { fatal: false }));
  assert.deepEqual(ev.errors.map((err) => [err.code, err.fatal]), [['network', false]]);

  // Draining ends the audio, waits for both, then closes them.
  await session.stop({ drain: true });
  assert.deepEqual([toMe.ends, toMe.drains, toMe.closed, toThem.ends, toThem.drains, toThem.closed], [1, 1, true, 1, 1, true]);
  assert.equal(capture.last.flushes, 1);
  assert.equal(capture.last.closed, true);
  assert.equal(mic.stopped, 1);

  toThem.options.onError(new AppError('session-lost', 'gone', { fatal: true }));
  assert.equal(ev.errors.length, 1, 'a closed session reports nothing');
});

test('realtime: a fatal live error ends the session; ducking is only on request', async () => {
  const live = fakeLive();
  const { session, ev, capture } = setup({ config: { mode: 'realtime' }, store: makeStore({ 'audio.duck': 'on' }), register: [live, fakeMt(), fakeTts()] });
  await session.start();
  const toThem = live.byTarget('hi');
  const source = { id: 1 };
  toThem.options.onTranscript({ kind: 'output', text: 'नमस्ते', final: false, lang: 'hi' });
  assert.equal(capture.last.muted, true, "duck 'on': the microphone closes while the interpreter talks");
  assert.equal(toThem.paused, true);
  toThem.scheduled.add(source);                       // its audio is still playing when the turn ends
  toThem.options.onTurn({ input: 'hello', output: 'नमस्ते', inLang: 'en', outLang: 'hi' });
  await tick(30);
  assert.equal(capture.last.muted, true);
  assert.equal(session.state.phase, 'speaking');
  toThem.scheduled.delete(source);
  await until(() => capture.last.muted === false && toThem.paused === false, 'unducked after playout');
  assert.equal(session.state.phase, 'listening');

  toThem.options.onError(new AppError('session-lost', 'gone', { fatal: true }));
  assert.deepEqual(ev.errors.map((err) => [err.code, err.fatal]), [['session-lost', true]]);
  assert.equal(session.state.phase, 'error');
  assert.ok(live.opened.every((rt) => rt.closed));

  const auto = setup({ config: { mode: 'realtime' }, store: makeStore({ 'audio.duck': 'auto' }), register: [live, fakeMt(), fakeTts()] });
  await auto.session.start();
  live.opened.at(-1).options.onTranscript({ kind: 'output', text: 'नमस्ते', final: false, lang: 'hi' });
  assert.equal(auto.capture.last.muted, false, 'a simultaneous interpreter does not close the microphone by default');
});

test('realtime falls back to chunked when the live model does not know a language; other problems are fatal', async () => {
  const live = fakeLive();
  const stt = fakeChunkStt([{ text: 'hello there my friend' }]);
  const { session, ev, capture } = setup({ config: { mode: 'realtime', turn: 'auto', b: { lang: 'xx' } }, register: [live, stt, fakeMt(), fakeTts()] });
  await session.start();
  assert.equal(live.opened.length, 0);
  assert.equal(session.flow, 'auto');
  assert.deepEqual(session.state, { phase: 'listening', side: null, detail: 'realtime-unsupported-language' });
  capture.last.opts.onChunk(chunk(), { t0: 0, t1: 1000 });
  await until(() => finals(ev).length === 1, 'translated by the chunked chain');
  assert.equal(finals(ev)[0].target.engine, 'fake-mt');

  const manual = setup({ config: { mode: 'realtime', turn: 'manual', b: { lang: 'xx' } }, register: [live, fakeStreamStt(), fakeMt(), fakeTts()] });
  await manual.session.start();
  assert.equal(manual.session.flow, 'manual');
  manual.session.setActiveSide('a');
  assert.deepEqual(manual.session.state, { phase: 'listening', side: 'a', detail: 'realtime-unsupported-language' });

  const keyless = setup({ config: { mode: 'realtime' }, register: [fakeLive({ needs: ['gemini-token'] }), fakeChunkStt(), fakeMt(), fakeTts()] });
  await keyless.session.start();
  assert.deepEqual(keyless.ev.errors.map((err) => [err.code, err.fatal]), [['key-missing', true]]);

  const refused = setup({ config: { mode: 'realtime' }, register: [fakeLive({ open(options) { return { options, connect: async () => { throw new AppError('key-invalid', 'bad key'); }, close() { this.closed = true; } }; } }), fakeMt(), fakeTts()] });
  await refused.session.start();
  assert.deepEqual(refused.ev.errors.map((err) => [err.code, err.fatal]), [['key-invalid', true]]);
  assert.equal(refused.mic.asked, 0, 'the microphone is not opened when the live session cannot connect');
});

// ---------------------------------------------------------------------------------------------
// Flow 4 — one-way listening
// ---------------------------------------------------------------------------------------------

test('listen to the microphone: streaming recognition of a known language, everything is side b for me', async () => {
  const stt = fakeStreamStt();
  const tts = fakeTts({ routable: true });
  const { session, ev } = setup({ config: { kind: 'listen', b: { lang: 'hi' }, turn: 'auto' }, register: [stt, fakeMt(), tts], deps: { router: fakeRouter() } });
  await session.start();
  assert.equal(session.flow, 'listen');
  assert.deepEqual(session.state, { phase: 'listening', side: 'b' });
  assert.equal(stt.last.lang, 'hi');
  stt.last.onFinal('आज मौसम अच्छा है');
  await until(() => tts.calls.length === 1, 'spoken');
  const seg = finals(ev)[0];
  assert.deepEqual([seg.side, seg.source.lang, seg.target.lang], ['b', 'hi', 'en']);
  assert.deepEqual(tts.calls[0].opts.destination, { lane: 'main' }, 'one listener: the centre lane');
});

test('listen with source auto: a detecting transcriber, then the translator, names the language', async () => {
  const stt = fakeChunkStt([{ text: 'आज मौसम अच्छा है', lang: 'hi' }, { text: 'bonjour tout le monde' }]);
  const mt = fakeMt((text, src) => (src === 'auto' ? { text: 'hello everyone', detected: 'fr' } : 'the weather is nice today'));
  const { session, ev, capture } = setup({ config: { kind: 'listen', b: { lang: 'auto' }, turn: 'auto' }, store: makeStore({ 'audio.speak': false }), register: [fakeStreamStt(), stt, mt, fakeTts()] });
  await session.start();
  capture.last.opts.onChunk(chunk(), { t0: 0, t1: 1000 });
  capture.last.opts.onChunk(chunk(), { t0: 2000, t1: 3000 });
  await until(() => finals(ev).length === 2, 'both');
  assert.deepEqual(stt.calls.map((call) => call.lang), ['auto', 'auto']);
  assert.deepEqual([finals(ev)[0].source.lang, finals(ev)[0].source.detected, mt.calls[0].src], ['hi', 'hi', 'hi']);
  assert.deepEqual([finals(ev)[1].source.lang, finals(ev)[1].source.detected, mt.calls[1].src], ['fr', 'fr', 'auto']);
});

test('listen to a file: original kept audible, media time on segments, a pause hands over the tail', async () => {
  const media = new FakeMedia();
  const stt = fakeChunkStt(['पहला वाक्य', 'आख़िरी शब्द']);
  const store = makeStore({ 'audio.originalVolume': 0.3 });
  const { session, ev, capture, mic } = setup({
    config: { kind: 'listen', b: { lang: 'hi' }, input: { type: 'file', element: media }, turn: 'auto' },
    store, register: [fakeStreamStt(), stt, fakeMt(), fakeTts()], deps: { router: fakeRouter() },
  });
  await session.start();
  assert.equal(mic.asked, 0, 'no microphone for a file');
  const cap = capture.last;
  assert.deepEqual([cap.kind, cap.source, cap.opts.originalVolume, cap.opts.destination], ['element', media, 0.3, { lane: 'main' }]);
  store.set('audio.originalVolume', 0.5);
  assert.equal(cap.volume, 0.5, 'the volume follows the setting while playing');

  cap.opts.onChunk(chunk(2000), { t0: 0, t1: 2000, media: { t0: 61000, t1: 63000 } });
  await until(() => finals(ev).length === 1, 'first');
  assert.deepEqual([finals(ev)[0].t0, finals(ev)[0].t1], [61000, 63000], 'subtitles need the file\'s own clock');
  assert.equal(cap.muted, false, 'the app\'s voice is not in the file: no ducking');

  // The user pauses: the last words must not wait for the next pause in speech.
  cap.tail = { chunk: chunk(700), times: { t0: 2500, t1: 3200, media: { t0: 63500, t1: 64200 } } };
  media.paused = true;
  media.dispatchEvent(new Event('pause'));
  await until(() => finals(ev).length === 2, 'tail');
  assert.deepEqual(cap.log, ['flush', 'mute'], 'flushed first, then muted');
  assert.deepEqual([finals(ev)[1].t0, finals(ev)[1].t1], [63500, 64200]);
  await until(() => session.state.detail === 'paused', 'paused state');
  assert.deepEqual(session.state, { phase: 'listening', side: 'b', detail: 'paused' });
  media.dispatchEvent(new Event('ended'));
  assert.equal(cap.flushes, 1, 'already paused: nothing more to hand over');

  media.paused = false;
  media.dispatchEvent(new Event('play'));
  assert.equal(cap.muted, false);
  assert.notEqual(session.state.detail, 'paused');

  await session.stop();
  media.dispatchEvent(new Event('pause'));
  assert.equal(cap.flushes, 1, 'the listeners are gone after stop()');
});

test('listen to a tab or file through a recogniser that takes a media track', async () => {
  const track = { kind: 'audio', readyState: 'live' };
  const tab = { getAudioTracks: () => [track], getTracks: () => [track] };
  const stt = fakeStreamStt({ modes: { listen: true, track: true } });
  const { session, ev, capture, mic } = setup({
    config: { kind: 'listen', b: { lang: 'hi' }, input: { type: 'tab', stream: tab }, turn: 'auto' },
    store: makeStore({ 'audio.speak': false }), register: [stt, fakeChunkStt(), fakeMt(), fakeTts()],
  });
  await session.start();
  assert.equal(stt.last.track, track);
  assert.equal(mic.asked, 0);
  assert.equal(capture.last.source, tab, 'a capture session runs beside it for the level meter');
  assert.equal(capture.last.opts.onChunk, undefined);
  capture.last.opts.onLevel(0.4);
  assert.deepEqual(ev.levels.at(-1), { rms: 0.4, side: 'b' });
  stt.last.onFinal('टैब से आवाज़');
  await until(() => finals(ev).length === 1, 'translated');
  await session.stop();
  assert.equal(capture.last.closed, true);

  // No track support: the tab is cut into chunks instead.
  const chunks = fakeChunkStt(['टैब से आवाज़']);
  const plain = setup({
    config: { kind: 'listen', b: { lang: 'hi' }, input: { type: 'tab', stream: tab }, turn: 'auto' },
    store: makeStore({ 'audio.speak': false }), register: [fakeStreamStt(), chunks, fakeMt(), fakeTts()],
  });
  await plain.session.start();
  plain.capture.last.opts.onChunk(chunk(), { t0: 0, t1: 1000 });
  await until(() => finals(plain.ev).length === 1, 'chunked');
  assert.equal(chunks.calls[0].lang, 'hi');

  const silent = setup({
    config: { kind: 'listen', b: { lang: 'hi' }, input: { type: 'tab', stream: tab }, turn: 'auto' }, register: [fakeChunkStt(), fakeMt(), fakeTts()],
    deps: { modules: { capture: { openStreamSession: async () => { throw new AppError('no-audio-track', 'shared without audio'); } } } },
  });
  await silent.session.start();
  assert.deepEqual(silent.ev.errors.map((err) => [err.code, err.fatal]), [['tab-no-audio', true]]);
});

test('realtime listening to a file: one live session for my language, paused with the media', async () => {
  const media = new FakeMedia();
  const live = fakeLive();
  const { session, ev, capture } = setup({
    config: { kind: 'listen', mode: 'realtime', b: { lang: 'auto' }, input: { type: 'file', element: media }, turn: 'auto' },
    store: makeStore({ 'features.echoTarget': true }), register: [live, fakeMt(), fakeTts()], deps: { router: fakeRouter() },
  });
  await session.start();
  assert.equal(live.opened.length, 1);
  const rt = live.opened[0];
  assert.deepEqual([rt.options.target, rt.options.id, rt.options.echoTarget, rt.options.destination], ['en', 'to-main', true, { lane: 'main' }]);
  assert.equal('source' in rt.options, false, 'the model detects the language');
  assert.equal(capture.last.kind, 'element');
  assert.deepEqual(session.state, { phase: 'listening', side: 'b' });

  capture.last.opts.onSamples(new Float32Array(1600), { t0: 0, t1: 100 });
  media.currentTime = 12.5;
  rt.options.onTranscript({ kind: 'input', text: 'bonjour', final: false, lang: 'fr' });
  rt.options.onTranscript({ kind: 'output', text: 'hello', final: false, lang: 'en' });
  media.currentTime = 14;
  rt.options.onTurn({ input: 'bonjour à tous', output: 'hello everyone', inLang: 'fr', outLang: 'en' });
  const seg = finals(ev)[0];
  assert.deepEqual([seg.side, seg.source.lang, seg.source.detected, seg.target.lang, seg.t0, seg.t1], ['b', 'fr', 'fr', 'en', 12500, 14000]);

  media.paused = true;
  media.dispatchEvent(new Event('pause'));
  await until(() => rt.paused === true, 'live session paused');
  assert.deepEqual(capture.last.log, ['flush', 'mute']);
  media.paused = false;
  media.dispatchEvent(new Event('play'));
  assert.deepEqual([rt.paused, capture.last.muted], [false, false]);
});

// ---------------------------------------------------------------------------------------------
// Flow 5 — typed text
// ---------------------------------------------------------------------------------------------

test('text: same chain, no voice, language detected by the translator, then offline', async () => {
  const replies = [{ text: 'नमस्ते\nदुनिया', detected: 'en' }, { text: 'Good morning' }];
  const mt = fakeMt(() => replies.shift());
  const tts = fakeTts();
  const { session, ev, adapt } = setup({ config: { kind: 'text', a: { lang: 'auto' }, b: { lang: 'hi' }, input: { type: 'none' } }, register: [mt, tts] });
  const seg = await session.pushText('  Hello  \n world, it is 5 miles  ', 'a');
  assert.deepEqual(phases(ev), ['thinking:a', 'idle'], 'no start() needed; the view gets a progress state');
  assert.deepEqual([mt.calls[0].text, mt.calls[0].src, mt.calls[0].tgt], ['Hello\nworld, it is 5 miles', 'auto', 'hi']);
  assert.deepEqual(seg.source, { lang: 'en', text: 'Hello\nworld, it is 5 miles', final: true, detected: 'en' });
  assert.equal(seg.target.text, 'नमस्ते\nदुनिया');
  assert.equal(seg.target.final, true);
  assert.equal(adapt.calls[0].prefs.locale, 'hi-IN', 'adapted for readers of the target language');
  assert.equal(tts.calls.length, 0);
  assert.equal(ev.segments.length, 2, 'source, then translation');

  const other = await session.pushText('सुप्रभात', 'a');               // the engine reports nothing: the script decides
  assert.deepEqual([other.source.lang, other.source.detected], ['hi', 'hi']);
  assert.equal(await session.pushText('   ', 'a'), null);

  session.replay(seg.id);
  await until(() => tts.calls.length === 1, 'spoken on request');
  assert.equal(tts.calls[0].lang, 'hi');
});

test('text: a new request supersedes the one in flight', async () => {
  const slow = gate();
  const mt = fakeMt(async (text, src, tgt, opts) => {
    if (text === 'first') await Promise.race([slow.promise, new Promise((resolve) => opts.signal.addEventListener('abort', resolve))]);
    return `[hi] ${text}`;
  });
  const { session, ev } = setup({ config: { kind: 'text', a: { lang: 'en' }, b: { lang: 'hi' }, input: { type: 'none' } }, register: [mt] });
  const first = session.pushText('first', 'a');
  await until(() => mt.calls.length === 1, 'first in flight');
  const second = await session.pushText('second', 'a');
  await first;
  assert.equal(second.target.text, '[hi] second');
  assert.deepEqual(finals(ev).map((seg) => seg.source.text), ['second'], 'the superseded request never produced a translation');
  assert.equal(session.segments.size, 1);
});

test('typed text in a conversation is spoken to the other side', async () => {
  const tts = fakeTts();
  const { session, ev } = setup({ register: [fakeStreamStt(), fakeMt(), tts] });
  await session.start();
  const seg = await session.pushText('typed instead of spoken', 'b');
  assert.deepEqual([seg.side, seg.source.lang, seg.target.lang], ['b', 'hi', 'en']);
  await until(() => tts.calls.length === 1, 'spoken');
  assert.equal(tts.calls[0].lang, 'en');
  assert.equal(finals(ev).length, 1);
});

// ---------------------------------------------------------------------------------------------
// Transcribe only (room hosts)
// ---------------------------------------------------------------------------------------------

test('transcribeOnly: speech-to-text and nothing else; the target mirrors the source', async () => {
  const stt = fakeStreamStt();
  const mt = fakeMt();
  const tts = fakeTts();
  const live = fakeLive();
  const { session, ev } = setup({
    config: { kind: 'listen', a: { lang: 'en' }, b: { lang: 'en' }, mode: 'realtime', turn: 'auto', overrides: { transcribeOnly: true } },
    store: makeStore({ 'features.verify': true, 'features.notes': true, 'keys.gemini': 'k' }), register: [stt, mt, tts, live],
  });
  await session.start();
  assert.equal(live.opened.length, 0, 'a live session would translate');
  stt.last.onInterim('welcome every');
  stt.last.onFinal('Welcome everyone, it is 5 miles to the venue');
  await tick(20);
  assert.equal(ev.segments.length, 2);
  assert.deepEqual(ev.segments[0].target, { lang: 'en', text: 'welcome every', final: false });
  assert.deepEqual(ev.segments[1].target, { lang: 'en', text: 'Welcome everyone, it is 5 miles to the venue', final: true, engine: 'none' });
  assert.equal(ev.segments[1].id, ev.segments[0].id);
  assert.deepEqual([ev.segments[1].adaptations, ev.segments[1].verify, ev.segments[1].notes], [[], null, []]);
  assert.equal(mt.calls.length, 0);
  assert.equal(tts.calls.length, 0);
  assert.deepEqual(session.state, { phase: 'listening', side: 'b' });

  // No translator at all is fine.
  const bare = setup({ config: { kind: 'listen', a: { lang: 'hi' }, b: { lang: 'hi' }, turn: 'auto', overrides: { transcribeOnly: true } }, register: [fakeStreamStt()] });
  await bare.session.start();
  assert.equal(bare.ev.errors.length, 0);
});

test('overrides choose engines for this session only', async () => {
  const first = fakeMt(() => 'from the default', { id: 'mt-one' });
  const second = fakeMt(() => 'from the override', { id: 'mt-two' });
  const stt = fakeStreamStt();
  const { session, ev, store } = setup({
    config: { overrides: { engines: { mt: 'mt-two' }, audio: { speak: false } } }, register: [stt, first, second, fakeTts()],
  });
  await session.start();
  session.setActiveSide('a');
  stt.last.onFinal('which engine');
  await until(() => finals(ev).length === 1, 'translated');
  assert.equal(finals(ev)[0].target.engine, 'mt-two');
  assert.equal(store.get('engines.mt'), 'google');
});
