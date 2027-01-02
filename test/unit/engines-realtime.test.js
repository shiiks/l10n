// Gemini Live engine: everything that runs without a browser.
//   node --test "test/unit/engines-realtime.test.js"
//
// The translator is driven through a scripted WebSocket and a recording AudioContext, with node:test fake timers
// where time matters (keep-alive, backoff, retirement). The last section runs it over real sockets against the
// protocol mock (test/e2e/mocks/mock-live.mjs), using Node's own WebSocket.
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  RealtimeTranslator, buildInstruction, toLiveCode, supports, fromLiveCode, endpointOverride, parseDuration,
  engines, DEFAULT_MODEL, PREVIEW_MODEL, SUPPORTED,
} from '../../web/js/engines/realtime.js';
import { AppError } from '../../web/js/core/util.js';
import { start as startMock } from '../e2e/mocks/mock-live.mjs';

// ---------------------------------------------------------------------------------------------
// Doubles
// ---------------------------------------------------------------------------------------------

/** A WebSocket the test plays the server side of. */
class FakeSocket {
  /** @type {FakeSocket[]} */
  static instances = [];
  static last() { return FakeSocket.instances[FakeSocket.instances.length - 1]; }

  constructor(url) {
    this.url = url;
    this.readyState = 0;
    /** @type {any[]} */ this.sent = [];
    this.closedWith = null;
    this.onopen = this.onmessage = this.onerror = this.onclose = null;
    FakeSocket.instances.push(this);
  }
  send(data) { this.sent.push(JSON.parse(data)); }
  /** The client closes: the close event arrives later, as in a browser. */
  close(code, reason) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closedWith = { code, reason };
    queueMicrotask(() => this.onclose?.({ code: code ?? 1005, reason: reason || '' }));
  }
  // --- the server's side ---
  open() { this.readyState = 1; this.onopen?.(); }
  accept() { this.open(); this.serverSend({ setupComplete: {} }); }
  serverSend(message) { this.onmessage?.({ data: JSON.stringify(message) }); }
  serverClose(code, reason = '') { this.readyState = 3; this.onclose?.({ code, reason }); }
  get setup() { return this.sent[0]?.setup; }
  get audio() { return this.sent.filter((message) => message.realtimeInput?.audio); }
  get streamEnds() { return this.sent.filter((message) => message.realtimeInput?.audioStreamEnd); }
}

class FakeAudioContext {
  constructor() {
    this.currentTime = 0;
    this.state = 'running';
    this.destination = { name: 'context output' };
    this.gains = [];
    this.sources = [];
  }
  createGain() {
    const node = { gain: { value: 1 }, connections: [], connect(target) { this.connections.push(target); }, disconnect() { this.connections = []; } };
    this.gains.push(node);
    return node;
  }
  createBuffer(channels, length, sampleRate) {
    const data = new Float32Array(length);
    return { length, sampleRate, duration: length / sampleRate, getChannelData: () => data };
  }
  createBufferSource() {
    const source = { buffer: null, to: null, startAt: null, stopped: false, onended: null,
      connect(target) { this.to = target; }, start(at) { this.startAt = at; }, stop() { this.stopped = true; } };
    this.sources.push(source);
    return source;
  }
  resume() { return Promise.resolve(); }
}

/** Let promise continuations run (setImmediate is never faked here). */
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Fake timers for a test; returns advance(ms), which lets promises settle between steps. */
function fakeTime(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_700_000_000_000 });
  return async (ms, step = 100) => {
    for (let done = 0; done < ms; done += step) {
      t.mock.timers.tick(Math.min(step, ms - done));
      await flush();
    }
  };
}

function make(extra = {}) {
  const events = { states: [], errors: [], turns: [], transcripts: [], usage: [], levels: [] };
  const ctx = new FakeAudioContext();
  const rt = new RealtimeTranslator({
    apiKey: 'test-key', target: 'hi', audioContext: /** @type {any} */ (ctx), endpoint: 'ws://mock.test/live',
    WebSocketImpl: /** @type {any} */ (FakeSocket), now: () => Date.now(), storage: null,
    onState: (state, detail) => events.states.push([state, detail]),
    onError: (err) => events.errors.push(err),
    onTurn: (turn) => events.turns.push(turn),
    onTranscript: (update) => events.transcripts.push(update),
    onUsage: (usage) => events.usage.push(usage),
    onLevel: (rms) => events.levels.push(rms),
    ...extra,
  });
  created.push(rt);
  return { rt, events, ctx };
}

/** Every translator a test made is closed afterwards, so a failing test cannot leave timers running. */
const created = [];
afterEach(() => { for (const rt of created.splice(0)) { try { rt.close(); } catch { /* fake timers already gone */ } } });

/** connect() and accept the setup; returns the socket. */
async function connected(rt) {
  const pending = rt.connect();
  await flush();
  const socket = FakeSocket.last();
  socket.accept();
  await pending;
  return socket;
}

const stateNames = (events) => events.states.map(([state]) => state);
const tone = (samples = 1600) => Float32Array.from({ length: samples }, (_, i) => Math.sin(i / 5) * 0.5);
const pcmBase64 = (samples) => Buffer.from(new Int16Array(samples).fill(8000).buffer).toString('base64');
const audioMessage = (samples = 2400) => ({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcmBase64(samples) } }] } } });

beforeEach(() => { FakeSocket.instances = []; });

// ---------------------------------------------------------------------------------------------
// Languages
// ---------------------------------------------------------------------------------------------

describe('language codes', () => {
  test('app codes map onto the model’s codes', () => {
    assert.equal(toLiveCode('hi'), 'hi');
    assert.equal(toLiveCode('zh-CN'), 'zh-Hans');
    assert.equal(toLiveCode('zh-TW'), 'zh-Hant');
    assert.equal(toLiveCode('zh-Hans'), 'zh-Hans');
    assert.equal(toLiveCode('pt-BR'), 'pt-BR');
    assert.equal(toLiveCode('pt-PT'), 'pt-PT');
    assert.equal(RealtimeTranslator.toLiveCode('zh-CN'), 'zh-Hans');
  });

  test('supports() follows the documented table', () => {
    for (const code of ['hi', 'en', 'ta', 'ur', 'zh-Hans', 'pt-BR', 'fil', 'he']) assert.equal(supports(code), true, code);
    for (const code of ['', 'auto', 'xx', 'tlh']) assert.equal(supports(code), false, code);
    assert.equal(RealtimeTranslator.supports('hi'), true);
    assert.equal(SUPPORTED.size, 79);
    assert.equal(RealtimeTranslator.SUPPORTED, SUPPORTED);
  });

  test('codes the model reports map back to app codes', () => {
    assert.equal(fromLiveCode(''), '');
    assert.equal(fromLiveCode('hi'), 'hi');
    assert.equal(typeof fromLiveCode('zh-Hans'), 'string');
  });

  test('durations on the wire', () => {
    assert.equal(parseDuration('50s'), 50);
    assert.equal(parseDuration('1.5s'), 1.5);
    assert.equal(parseDuration({ seconds: '7' }), 7);
    assert.equal(parseDuration(3), 3);
    assert.equal(parseDuration(undefined), 0);
  });
});

// ---------------------------------------------------------------------------------------------
// Instruction builder
// ---------------------------------------------------------------------------------------------

describe('buildInstruction', () => {
  const terms = [
    { id: '1', source: 'deployment pipeline', target: 'परिनियोजन पाइपलाइन', srcLang: 'en', tgtLang: 'hi' },
    { id: '2', source: 'Cloud Run', target: null },
    { id: '3', source: 'invoice', target: 'Rechnung', srcLang: 'en', tgtLang: 'de' },
  ];

  test('nothing to say → no instruction', () => {
    assert.equal(buildInstruction(), '');
    assert.equal(buildInstruction({ terms: [], srcLang: 'en', tgtLang: 'hi', formality: 'auto' }), '');
    assert.equal(buildInstruction({ terms: [terms[2]], srcLang: 'en', tgtLang: 'hi' }), '', 'a term of another language pair does not apply');
  });

  test('glossary terms of the pair, with do-not-translate terms', () => {
    const text = buildInstruction({ terms, srcLang: 'en', tgtLang: 'hi' });
    assert.match(text, /deployment pipeline → परिनियोजन पाइपलाइन/);
    assert.match(text, /Cloud Run \(keep unchanged\)/);
    assert.doesNotMatch(text, /Rechnung/);
  });

  test('register', () => {
    assert.match(buildInstruction({ formality: 'formal', tgtLang: 'hi' }), /formal/);
    assert.match(buildInstruction({ formality: 'casual', tgtLang: 'hi' }), /casual/);
    const both = buildInstruction({ terms, srcLang: 'en', tgtLang: 'hi', formality: 'formal' });
    assert.ok(both.indexOf('formal') < both.indexOf('Cloud Run'), 'register first, glossary after');
  });

  test('an unknown source language still gets the glossary', () => {
    assert.match(buildInstruction({ terms, srcLang: 'auto', tgtLang: 'hi' }), /Cloud Run/);
  });

  test('it is compact: the number of terms is capped', () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ id: String(i), source: `term${i}`, target: `ziel${i}` }));
    const lines = buildInstruction({ terms: many, tgtLang: 'de' }).split('\n');
    assert.equal(lines.length, 61, 'heading + 60 terms');
    assert.equal(buildInstruction({ terms: many, tgtLang: 'de', maxTerms: 5 }).split('\n').length, 6);
  });

  test('never asks for unit, currency or number conversion', () => {
    for (const formality of /** @type {const} */ (['auto', 'formal', 'casual'])) {
      const text = buildInstruction({ terms, srcLang: 'en', tgtLang: 'hi', formality });
      assert.doesNotMatch(text, /convert|currenc|unit|metric|imperial|lakh|crore|numeral|number|digit|format/i);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Setup message
// ---------------------------------------------------------------------------------------------

describe('setup message', () => {
  test('gemini-4-live-translate: translation config and transcripts, nothing else', async () => {
    const { rt } = make();
    const socket = await connected(rt);
    assert.equal(rt.model, DEFAULT_MODEL);
    assert.equal(DEFAULT_MODEL, 'gemini-4-live-translate');
    assert.deepEqual(socket.sent[0], {
      setup: {
        model: 'models/gemini-4-live-translate',
        generationConfig: {
          responseModalities: ['AUDIO'],
          translationConfig: { targetLanguageCode: 'hi', echoTargetLanguage: false },
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
      },
    });
    assert.equal(socket.url, 'ws://mock.test/live?key=test-key');
    rt.close();
  });

  test('gemini-4-live-translate: glossary instruction, preset voice, echo, mapped target', async () => {
    const { rt } = make({ target: 'zh-CN', echoTarget: true, systemInstruction: '  Use formal address.  ', voice: 'Kore' });
    const { setup } = await connected(rt);
    assert.deepEqual(setup.systemInstruction, { parts: [{ text: 'Use formal address.' }] });
    assert.deepEqual(setup.generationConfig, {
      responseModalities: ['AUDIO'],
      translationConfig: { targetLanguageCode: 'zh-Hans', echoTargetLanguage: true },
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } },
    });
    assert.equal('sessionResumption' in setup, false);
    assert.equal('contextWindowCompression' in setup, false);
    assert.equal(setup.generationConfig.inputAudioTranscription, undefined, 'transcription toggles are top-level');
    rt.close();
  });

  test('preview model: manual session resumption and context compression, no preset voice', async () => {
    const { rt } = make({ model: PREVIEW_MODEL, voice: 'Kore', systemInstruction: 'Be formal.' });
    const { setup } = await connected(rt);
    assert.equal(setup.model, 'models/gemini-3.5-live-translate-preview');
    assert.deepEqual(setup.sessionResumption, {});
    assert.deepEqual(setup.contextWindowCompression, { triggerTokens: 25600, slidingWindow: { targetTokens: 12800 } });
    assert.equal(setup.generationConfig.speechConfig, undefined);
    assert.deepEqual(setup.systemInstruction, { parts: [{ text: 'Be formal.' }] });
    rt.close();
  });

  test('v1 option names still work', async () => {
    const { rt } = make({ target: undefined, targetLang: 'ta', echoTargetLanguage: true });
    const { setup } = await connected(rt);
    assert.deepEqual(setup.generationConfig.translationConfig, { targetLanguageCode: 'ta', echoTargetLanguage: true });
    rt.close();
  });
});

// ---------------------------------------------------------------------------------------------
// Connecting: credentials and refusals
// ---------------------------------------------------------------------------------------------

describe('connect', () => {
  test('no key and no token endpoint → key-missing, nothing is opened', async () => {
    const { rt, events } = make({ apiKey: '' });
    await assert.rejects(rt.connect(), (err) => err instanceof AppError && err.code === 'key-missing' && err.data.fatal === true);
    assert.equal(FakeSocket.instances.length, 0);
    assert.deepEqual(stateNames(events), []);
  });

  test('a target the model cannot speak → unsupported-language', async () => {
    const { rt } = make({ target: 'xx' });
    await assert.rejects(rt.connect(), (err) => err.code === 'unsupported-language' && err.data.lang === 'xx');
    assert.equal(FakeSocket.instances.length, 0);
  });

  test('the API key is checked over REST first, in a header, and a refusal is key-invalid', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => { calls.push([url, init]); return { status: 403, ok: false }; };
    const { rt, events } = make({ endpoint: undefined, fetchImpl });
    await assert.rejects(rt.connect(), (err) => err.code === 'key-invalid' && err.data.fatal === true);
    assert.equal(calls.length, 1);
    assert.match(calls[0][0], /^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\?pageSize=1$/);
    assert.equal(calls[0][1].headers['x-goog-api-key'], 'test-key');
    assert.equal(FakeSocket.instances.length, 0);
    assert.deepEqual(stateNames(events), ['connecting', 'closed']);
    assert.equal(rt.active, false);
  });

  test('the real endpoint carries the key; an unreachable preflight is left to the socket', async () => {
    const { rt } = make({ endpoint: undefined, fetchImpl: async () => { throw new TypeError('offline'); } });
    const socket = await connected(rt);
    assert.equal(socket.url, `${RealtimeTranslator.ENDPOINT}?key=test-key`);
    rt.close();
  });

  test('token endpoint: POST, constrained endpoint, access_token; a new session gets a new token', async (t) => {
    const advance = fakeTime(t);
    let minted = 0;
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push([url, init]);
      return { ok: true, status: 200, json: async () => ({ token: `auth_tokens/t${++minted}`, expires_at: new Date(Date.now() + 1800e3).toISOString() }) };
    };
    const { rt } = make({ apiKey: '', endpoint: undefined, tokenEndpoint: 'https://example.test/api/token', fetchImpl });
    const first = await connected(rt);
    assert.deepEqual(calls[0], ['https://example.test/api/token', { method: 'POST' }]);
    assert.equal(first.url, `${RealtimeTranslator.CONSTRAINED_ENDPOINT}?access_token=auth_tokens%2Ft1`);

    await advance(6000);
    first.serverClose(1006);
    await advance(600);
    assert.equal(FakeSocket.instances.length, 2);
    assert.match(FakeSocket.last().url, /access_token=auth_tokens%2Ft2$/, 'tokens start one session each');
    rt.close();
  });

  test('token endpoint failures are classified', async () => {
    const cases = [
      [async () => ({ ok: false, status: 401 }), 'key-invalid'],
      [async () => ({ ok: false, status: 429 }), 'quota'],
      [async () => ({ ok: false, status: 502 }), 'bad-response'],
      [async () => ({ ok: true, status: 200, json: async () => ({}) }), 'bad-response'],
    ];
    for (const [fetchImpl, code] of cases) {
      const { rt } = make({ apiKey: '', tokenEndpoint: '/api/token', fetchImpl });
      await assert.rejects(rt.connect(), (err) => err.code === code && err.data.stage === 'token', String(code));
      assert.equal(FakeSocket.instances.length, 0);
    }
  });

  test('a refused token is replaced once, then it is key-invalid', async () => {
    let minted = 0;
    const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ token: `t${++minted}` }) });
    const { rt } = make({ apiKey: '', tokenEndpoint: '/api/token', fetchImpl });
    const pending = rt.connect();
    pending.catch(() => {});
    await flush();
    FakeSocket.last().serverClose(1008, 'invalid token');
    await flush();
    assert.equal(FakeSocket.instances.length, 2);
    assert.match(FakeSocket.last().url, /access_token=t2$/);
    FakeSocket.last().serverClose(1008, 'invalid token');
    await assert.rejects(pending, (err) => err.code === 'key-invalid');
    assert.equal(minted, 2);
  });

  test('a refused key is not retried', async () => {
    const { rt } = make();
    const pending = rt.connect();
    pending.catch(() => {});
    await flush();
    FakeSocket.last().serverClose(1008, 'API key not valid');
    await assert.rejects(pending, (err) => err.code === 'key-invalid' && err.data.closeCode === 1008);
    assert.equal(FakeSocket.instances.length, 1);
  });

  test('an unknown model is a bad request, not a bad key', async () => {
    const { rt } = make({ model: 'gemini-9-live-translate' });
    const pending = rt.connect();
    pending.catch(() => {});
    await flush();
    FakeSocket.last().serverClose(1008, 'models/gemini-9-live-translate is not found for API version v1beta');
    await assert.rejects(pending, (err) => err.code === 'bad-request' && err.data.field === 'model');
  });

  test('a rejected target language → unsupported-language without retries', async () => {
    const { rt } = make();
    const pending = rt.connect();
    pending.catch(() => {});
    await flush();
    FakeSocket.last().open();
    FakeSocket.last().serverClose(1007, 'unsupported target language hi');
    await assert.rejects(pending, (err) => err.code === 'unsupported-language' && err.data.lang === 'hi');
    assert.equal(FakeSocket.instances.length, 1);
  });

  test('a rejected instruction or voice costs the options, not the session', async () => {
    const { rt, events } = make({ systemInstruction: 'Glossary…', voice: 'voice_custom' });
    const pending = rt.connect();
    await flush();
    const first = FakeSocket.last();
    first.open();
    assert.ok(first.setup.systemInstruction);
    first.serverClose(1007, 'unsupported voice voice_custom');
    await flush();
    const second = FakeSocket.last();
    assert.notEqual(second, first);
    second.open();
    assert.equal(second.setup.systemInstruction, undefined);
    assert.equal(second.setup.generationConfig.speechConfig, undefined);
    second.serverSend({ setupComplete: {} });
    await pending;
    assert.deepEqual(events.states.at(-1), ['live', { degraded: ['systemInstruction', 'voice'], id: '' }]);
    assert.equal(events.errors.length, 1);
    assert.equal(events.errors[0].code, 'setup-degraded');
    assert.deepEqual(events.errors[0].data.dropped, ['systemInstruction', 'voice']);
    assert.equal(events.errors[0].data.fatal, false);
    rt.close();
  });

  test('a socket that cannot be opened is retried with backoff, then it is a network error', async (t) => {
    const advance = fakeTime(t);
    const { rt, events } = make();
    const pending = rt.connect();
    pending.catch(() => {});
    await flush();
    for (const wait of [500, 1000, 2000]) {
      FakeSocket.last().serverClose(1006);
      await flush();
      const before = FakeSocket.instances.length;
      await advance(wait - 100);
      assert.equal(FakeSocket.instances.length, before, `waits ${wait} ms`);
      await advance(200);
      assert.equal(FakeSocket.instances.length, before + 1);
    }
    FakeSocket.last().serverClose(1006);
    await assert.rejects(pending, (err) => err.code === 'network' && err.data.fatal === true);
    assert.equal(FakeSocket.instances.length, 4);
    assert.equal(stateNames(events).at(-1), 'closed');
  });

  test('a server that never answers → timeout', async (t) => {
    const advance = fakeTime(t);
    const { rt } = make();
    const pending = rt.connect();
    pending.catch(() => {});
    await flush();
    // Four attempts of 15 s with 0.5 + 1 + 2 s of backoff between them.
    await advance(4 * 15000 + 3500 + 500, 500);
    await assert.rejects(pending, (err) => err.code === 'timeout');
    assert.equal(FakeSocket.instances.length, 4);
    assert.ok(FakeSocket.instances.every((socket) => socket.closedWith), 'abandoned sockets are closed');
  });

  test('close() while connecting cancels with "aborted" and later messages are ignored', async () => {
    const { rt, events } = make();
    const pending = rt.connect();
    pending.catch(() => {});
    await flush();
    const socket = FakeSocket.last();
    rt.close();
    await assert.rejects(pending, (err) => err.code === 'aborted');
    assert.ok(socket.closedWith);
    assert.deepEqual(stateNames(events), ['connecting', 'closed']);
    assert.equal(events.errors.length, 0);
    await assert.rejects(rt.connect(), (err) => err.code === 'aborted', 'a closed translator stays closed');
  });

  test('no WebSocket → not-supported', async () => {
    const original = globalThis.WebSocket;
    const { rt } = make({ WebSocketImpl: undefined });
    try {
      // @ts-ignore
      delete globalThis.WebSocket;
      await assert.rejects(rt.connect(), (err) => err.code === 'not-supported');
    } finally {
      globalThis.WebSocket = original;
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Audio out: sending, stalls, pausing, keep-alive
// ---------------------------------------------------------------------------------------------

describe('input', () => {
  test('samples become 16 kHz PCM16 chunks; the level is reported', async () => {
    const { rt, events } = make();
    const socket = await connected(rt);
    rt.sendSamples(Float32Array.from([0, 0.5, -0.5, 1, -1, 2]));
    const { audio } = socket.sent[1].realtimeInput;
    assert.equal(audio.mimeType, 'audio/pcm;rate=16000');
    const pcm = new Int16Array(Uint8Array.from(Buffer.from(audio.data, 'base64')).buffer);
    assert.deepEqual([...pcm], [0, 16383, -16384, 32767, -32768, 32767]);
    assert.equal(events.levels.length, 1);
    assert.ok(events.levels[0] > 0.5);
    assert.equal(rt.stats.chunksSent, 1);
    rt.close();
  });

  test('nothing is sent before the session is live or after it closed', async () => {
    const { rt } = make();
    rt.sendSamples(tone());
    const socket = await connected(rt);
    rt.close();
    rt.sendSamples(tone());
    assert.equal(socket.audio.length, 0);
  });

  test('input that stalls for more than a second is flushed with audioStreamEnd, once', async (t) => {
    const advance = fakeTime(t);
    const { rt } = make({ keepAliveMs: 0 });
    const socket = await connected(rt);
    for (let i = 0; i < 5; i++) { rt.sendSamples(tone()); await advance(100); }
    assert.equal(socket.streamEnds.length, 0);
    await advance(2000);
    assert.equal(socket.streamEnds.length, 1);
    assert.deepEqual(socket.sent.at(-1), { realtimeInput: { audioStreamEnd: true } });
    await advance(5000);
    assert.equal(socket.streamEnds.length, 1);
    rt.sendSamples(tone());
    await advance(2000);
    assert.equal(socket.streamEnds.length, 2, 'a new burst of audio is flushed again');
    rt.close();
  });

  test('pausing drops the input, ends the stream at once and reports level 0', async (t) => {
    const advance = fakeTime(t);
    const { rt, events } = make({ keepAliveMs: 0 });
    const socket = await connected(rt);
    rt.sendSamples(tone());
    rt.setPaused(true);
    assert.equal(socket.streamEnds.length, 1);
    assert.equal(events.levels.at(-1), 0);
    rt.sendSamples(tone());
    rt.sendSamples(tone());
    assert.equal(socket.audio.length, 1, 'paused input is dropped');
    assert.equal(events.levels.length, 2);
    await advance(3000);
    assert.equal(socket.streamEnds.length, 1);
    rt.setPaused(false);
    rt.sendSamples(tone());
    assert.equal(socket.audio.length, 2);
    rt.close();
  });

  test('keep-alive: silence after 30 s without a client message, again every 30 s, never while audio flows', async (t) => {
    const advance = fakeTime(t);
    const { rt, events } = make();
    const socket = await connected(rt);
    assert.equal(RealtimeTranslator.KEEPALIVE_MS, 30000);
    assert.ok(RealtimeTranslator.KEEPALIVE_MS * 3 < RealtimeTranslator.IDLE_TIMEOUT_MS, 'three chances before the 120 s timeout');

    // Audio flowing for 40 s: no silence is added.
    for (let i = 0; i < 400; i++) { rt.sendSamples(tone()); await advance(100); }
    assert.equal(rt.stats.keepAlives, 0);
    assert.equal(socket.audio.length, 400);

    // The microphone is paused (ducked). The stream is ended; 29.5 s later still nothing more has been sent.
    rt.setPaused(true);
    const quietFrom = socket.sent.length;
    await advance(29500);
    assert.equal(socket.sent.length, quietFrom);

    // At 30 s: one 100 ms block of zeros, then (input stalled) audioStreamEnd.
    await advance(2500);
    assert.equal(rt.stats.keepAlives, 1);
    const [silenceMessage, end] = socket.sent.slice(quietFrom);
    assert.equal(silenceMessage.realtimeInput.audio.mimeType, 'audio/pcm;rate=16000');
    const bytes = Buffer.from(silenceMessage.realtimeInput.audio.data, 'base64');
    assert.equal(bytes.length, 3200);
    assert.ok(bytes.every((byte) => byte === 0));
    assert.deepEqual(end, { realtimeInput: { audioStreamEnd: true } });
    assert.equal(socket.sent.length, quietFrom + 2);

    // Two more minutes of quiet: the gap between client messages never reaches 120 s (it stays near 30 s).
    await advance(120000, 200);
    assert.equal(rt.stats.keepAlives, 4);
    assert.equal(socket.audio.length, 404);
    assert.equal(rt.stats.chunksSent, 400, 'silence is not counted as captured audio');
    assert.ok(Math.abs(rt.usage.secondsIn - 40.4) < 1e-6, 'but it is billed: 4 × 0.1 s');
    assert.equal(events.errors.length, 0);

    // Speech resumes: the keep-alive stops.
    rt.setPaused(false);
    for (let i = 0; i < 350; i++) { rt.sendSamples(tone()); await advance(100); }
    assert.equal(rt.stats.keepAlives, 4);
    rt.close();
  });

  test('keepAliveMs: 0 turns the keep-alive off; nothing is sent while reconnecting', async (t) => {
    const advance = fakeTime(t);
    const { rt } = make({ keepAliveMs: 0 });
    const socket = await connected(rt);
    await advance(200000, 1000);
    assert.equal(socket.sent.length, 1);
    rt.close();
  });
});

// ---------------------------------------------------------------------------------------------
// Close codes on a live session
// ---------------------------------------------------------------------------------------------

describe('close codes', () => {
  test('1008 after idling is a clean, immediate reconnect, not an error', async (t) => {
    const advance = fakeTime(t);
    const { rt, events } = make({ keepAliveMs: 0 });
    const first = await connected(rt);
    await advance(125000, 1000);
    first.serverClose(1008, 'Session closed due to client inactivity.');
    assert.deepEqual(events.states.at(-1), ['reconnecting', { reason: 'idle', delayMs: 0, attempt: 1, closeCode: 1008, id: '' }]);
    await advance(1);
    const second = FakeSocket.last();
    assert.notEqual(second, first);
    second.accept();
    await flush();
    assert.equal(rt.ready, true);
    assert.deepEqual(stateNames(events), ['connecting', 'live', 'reconnecting', 'live']);
    assert.equal(events.errors.length, 0);
    assert.equal(rt.stats.idleCloses, 1);
    assert.equal(rt.stats.reconnects, 1);
    rt.sendSamples(tone());
    assert.equal(second.audio.length, 1, 'audio flows on the new session');
    rt.close();
  });

  test('1008 without a reason after two minutes of quiet is still recognised as the idle timeout', async (t) => {
    const advance = fakeTime(t);
    const { rt, events } = make({ keepAliveMs: 0 });
    const first = await connected(rt);
    await advance(120000, 1000);
    first.serverClose(1008);
    assert.equal(events.states.at(-1)[1].reason, 'idle');
    rt.close();
  });

  test('1008 on a busy session (a goAway deadline that passed) reconnects at once as "expired"', async (t) => {
    const advance = fakeTime(t);
    const { rt, events } = make();
    const first = await connected(rt);
    for (let i = 0; i < 100; i++) { rt.sendSamples(tone()); await advance(100); }
    first.serverClose(1008, 'Session deadline exceeded after GoAway.');
    assert.deepEqual(events.states.at(-1)[1], { reason: 'expired', delayMs: 0, attempt: 1, closeCode: 1008, id: '' });
    assert.equal(rt.stats.idleCloses, 0);
    rt.close();
  });

  test('an abrupt drop reconnects with backoff and delivers the pending turn first', async (t) => {
    const advance = fakeTime(t);
    const { rt, events } = make();
    const first = await connected(rt);
    await advance(6000);
    first.serverSend({ serverContent: { inputTranscription: { text: 'half a sent' } } });
    first.serverClose(1006);
    assert.equal(events.turns.length, 1);
    assert.equal(events.turns[0].by, 'close');
    assert.deepEqual(events.states.at(-1)[1], { reason: 'dropped', delayMs: 500, attempt: 1, closeCode: 1006, id: '' });
    await advance(400);
    assert.equal(FakeSocket.instances.length, 1);
    await advance(200);
    assert.equal(FakeSocket.instances.length, 2);
    FakeSocket.last().accept();
    await flush();
    assert.equal(rt.ready, true);
    assert.equal(events.errors.length, 0);
    rt.close();
  });

  test('a quota close ends the session with "quota"', async () => {
    const { rt, events } = make();
    const socket = await connected(rt);
    socket.serverClose(1011, 'You exceeded your current quota, please check your plan and billing details.');
    assert.equal(events.errors.length, 1);
    assert.equal(events.errors[0].code, 'quota');
    assert.equal(events.errors[0].data.fatal, true);
    assert.deepEqual(events.states.at(-1), ['closed', { reason: 'quota', id: '' }]);
    assert.equal(rt.active, false);
    await flush();
    assert.equal(FakeSocket.instances.length, 1, 'no reconnect');
  });

  test('a session that keeps dying right after setup is given up as session-lost', async (t) => {
    const advance = fakeTime(t);
    const { rt, events } = make();
    let socket = await connected(rt);
    for (let attempt = 0; attempt < 6; attempt++) {
      socket.serverClose(1008, 'policy');
      assert.equal(events.states.at(-1)[1].delayMs, 500 * 2 ** attempt, 'an unstable 1008 is not routine: backoff');
      await advance(500 * 2 ** attempt + 100);
      socket = FakeSocket.last();
      socket.accept();
      await flush();
    }
    socket.serverClose(1008, 'policy');
    assert.equal(events.errors.length, 1);
    assert.equal(events.errors[0].code, 'session-lost');
    assert.equal(events.errors[0].data.fatal, true);
    assert.equal(stateNames(events).at(-1), 'closed');
    assert.equal(FakeSocket.instances.length, 7);
  });

  test('a reconnect that is refused ends the session with the refusal', async (t) => {
    const advance = fakeTime(t);
    const { rt, events } = make();
    const first = await connected(rt);
    await advance(6000);
    first.serverClose(1006);
    await advance(600);
    FakeSocket.last().serverClose(1008, 'API key not valid');
    await flush();
    assert.equal(events.errors.at(-1).code, 'key-invalid');
    assert.equal(events.errors.at(-1).data.fatal, true);
    assert.equal(rt.active, false);
  });

  test('close() is quiet: no state or error after it, sockets closed with 1000', async () => {
    const { rt, events } = make();
    const socket = await connected(rt);
    rt.close();
    rt.close();
    assert.deepEqual(socket.closedWith, { code: 1000, reason: 'client closed' });
    const seen = events.states.length;
    socket.serverSend({ serverContent: { inputTranscription: { text: 'late' } } });
    await flush();
    assert.equal(events.states.length, seen);
    assert.equal(events.transcripts.length, 0);
    assert.deepEqual(stateNames(events), ['connecting', 'live', 'closed']);
  });
});

// ---------------------------------------------------------------------------------------------
// goAway: make-before-break
// ---------------------------------------------------------------------------------------------

describe('rollover', () => {
  test('goAway opens the replacement first, swaps when it is ready, and lets the old socket finish its sentence', async (t) => {
    const advance = fakeTime(t);
    const { rt, events } = make();
    const old = await connected(rt);
    rt.sendSamples(tone());
    old.serverSend({ goAway: { timeLeft: '50s' } });
    await flush();
    assert.equal(FakeSocket.instances.length, 2, 'the replacement is opened at once');
    const next = FakeSocket.last();
    assert.equal(old.closedWith, null, 'the old socket stays open');
    old.serverSend({ goAway: { timeLeft: '40s' } });
    await flush();
    assert.equal(FakeSocket.instances.length, 2, 'a repeated notice does not open a third socket');
    rt.sendSamples(tone());
    assert.equal(old.audio.length, 2, 'audio keeps going to the old socket until the swap');

    next.accept();
    await flush();
    assert.equal(rt.link.ws, next);
    assert.equal(rt.retiring.ws, old);
    assert.equal(rt.stats.rollovers, 1);
    rt.sendSamples(tone());
    assert.equal(next.audio.length, 1);
    assert.equal(old.audio.length, 2);

    // The sentence the old socket was translating still arrives, and is one turn.
    old.serverSend({ serverContent: { inputTranscription: { text: 'last words', languageCode: 'en' } } });
    old.serverSend({ serverContent: { outputTranscription: { text: 'अंतिम शब्द', languageCode: 'hi' }, generationComplete: true } });
    assert.deepEqual(events.turns.map((turn) => [turn.input, turn.output]), [['last words', 'अंतिम शब्द']]);
    old.serverSend({ goAway: { timeLeft: '1s' } });
    await flush();
    assert.equal(FakeSocket.instances.length, 2, 'a goAway from the retiring socket is ignored');

    await advance(6100);
    assert.deepEqual(old.closedWith, { code: 1000, reason: 'retired' });
    assert.equal(rt.retiring, null);
    assert.deepEqual(stateNames(events), ['connecting', 'live', 'switching', 'live'], 'one swap, although the notice came twice');
    assert.equal(events.states[2][1].reason, 'go-away');
    assert.equal(FakeSocket.instances.length, 2);
    assert.equal(events.errors.length, 0);
    assert.equal(rt.stats.reconnects, 0);
    rt.close();
  });

  test('the old socket closing before the replacement is ready does not start a second connection', async (t) => {
    const advance = fakeTime(t);
    const { rt, events } = make();
    const old = await connected(rt);
    old.serverSend({ goAway: { timeLeft: '0.1s' } });
    await flush();
    const next = FakeSocket.last();
    old.serverClose(1008, 'Session deadline exceeded after GoAway.');
    await advance(3000);
    assert.equal(FakeSocket.instances.length, 2);
    assert.equal(rt.ready, false);
    next.accept();
    await flush();
    assert.equal(rt.ready, true);
    assert.equal(rt.link.ws, next);
    assert.equal(events.errors.length, 0);
    assert.equal(rt.stats.reconnects, 0);
    rt.close();
  });

  test('a replacement that cannot be opened falls back to the ordinary reconnect', async (t) => {
    const advance = fakeTime(t);
    const { rt, events } = make();
    const old = await connected(rt);
    await advance(6000);
    old.serverSend({ goAway: { timeLeft: '50s' } });
    await flush();
    // Four failed attempts (0.5 + 1 + 2 s of backoff between them).
    for (let i = 0; i < 4; i++) { FakeSocket.last().serverClose(1006); await advance(500 * 2 ** i + 100); }
    assert.equal(events.errors.length, 1);
    assert.equal(events.errors[0].code, 'network');
    assert.equal(events.errors[0].data.fatal, false);
    assert.equal(stateNames(events).at(-1), 'reconnecting');
    await advance(1000);
    FakeSocket.last().accept();
    await flush();
    assert.equal(rt.ready, true);
    assert.ok(old.closedWith, 'the stale socket was dropped');
    rt.close();
  });

  test('preview model: the resume handle is stored, used on reconnect, dropped when refused and on close', async (t) => {
    const advance = fakeTime(t);
    const store = new Map();
    const storage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => { store.set(key, value); }, removeItem: (key) => { store.delete(key); } };
    const { rt } = make({ model: PREVIEW_MODEL, id: 'a', storage });
    const first = await connected(rt);
    first.serverSend({ sessionResumptionUpdate: { newHandle: 'h1', resumable: true } });
    const key = 'l10n.rt.handle.gemini-3.5-live-translate-preview.a';
    assert.equal(JSON.parse(store.get(key)).handle, 'h1');

    // A page reload: a new translator with the same id picks the handle up; another id does not.
    assert.equal(make({ model: PREVIEW_MODEL, id: 'a', storage }).rt.resumeHandle, 'h1');
    assert.equal(make({ model: PREVIEW_MODEL, id: 'b', storage }).rt.resumeHandle, null);
    assert.equal(make({ id: 'a', storage }).rt.resumeHandle, null, 'the current model does not resume manually');

    await advance(6000);
    first.serverClose(1006);
    await advance(600);
    const second = FakeSocket.last();
    second.open();
    assert.deepEqual(second.setup.sessionResumption, { handle: 'h1' });
    second.serverClose(1007, 'invalid session resumption handle');
    await flush();
    const third = FakeSocket.last();
    third.open();
    assert.deepEqual(third.setup.sessionResumption, {}, 'a refused handle is dropped and the session starts fresh');
    assert.equal(store.has(key), false);
    third.serverSend({ setupComplete: {} });
    third.serverSend({ sessionResumptionUpdate: { newHandle: 'h2', resumable: true } });
    await flush();
    assert.equal(rt.ready, true);
    assert.equal(JSON.parse(store.get(key)).handle, 'h2');
    rt.close();
    assert.equal(store.has(key), false);
  });
});

// ---------------------------------------------------------------------------------------------
// restart / setTarget
// ---------------------------------------------------------------------------------------------

describe('restart', () => {
  test('a changed glossary opens a new session; the old one finishes its sentence', async () => {
    const { rt, events } = make({ systemInstruction: 'Glossary A' });
    const old = await connected(rt);
    const pending = rt.restart({ systemInstruction: 'Glossary B', voice: 'Kore' });
    await flush();
    const next = FakeSocket.last();
    assert.notEqual(next, old);
    next.accept();
    await pending;
    assert.deepEqual(next.setup.systemInstruction, { parts: [{ text: 'Glossary B' }] });
    assert.equal(next.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Kore');
    assert.equal(rt.link.ws, next);
    assert.equal(rt.retiring.ws, old, 'same language: graceful');
    assert.equal(events.states.at(-2)[1].reason, 'restart');
    assert.equal(events.errors.length, 0);
    rt.close();
  });

  test('nothing changed → nothing happens, unless forced', async () => {
    const { rt } = make({ systemInstruction: 'Glossary A' });
    await connected(rt);
    await rt.restart({ systemInstruction: 'Glossary A' });
    await rt.restart({});
    assert.equal(FakeSocket.instances.length, 1);
    const pending = rt.restart({ force: true });
    await flush();
    assert.equal(FakeSocket.instances.length, 2);
    FakeSocket.last().accept();
    await pending;
    rt.close();
  });

  test('a new target language cuts the old session at once and ends the turn in progress', async () => {
    const { rt, events } = make();
    const old = await connected(rt);
    old.serverSend({ serverContent: { inputTranscription: { text: 'hello', languageCode: 'en' } } });
    const pending = rt.restart({ target: 'fr' });
    assert.equal(events.turns.length, 1);
    assert.equal(events.turns[0].by, 'language-change');
    assert.equal(events.turns[0].outLang, 'hi');
    await flush();
    const next = FakeSocket.last();
    next.accept();
    await pending;
    assert.equal(next.setup.generationConfig.translationConfig.targetLanguageCode, 'fr');
    assert.deepEqual(old.closedWith, { code: 1000, reason: 'restart' });
    assert.equal(rt.retiring, null);
    await assert.rejects(rt.restart({ target: 'xx' }), (err) => err.code === 'unsupported-language');
    assert.equal(rt.cfg.target, 'fr');
    rt.close();
  });

  test('a restart the service refuses outright ends the session with one fatal error', async () => {
    const { rt, events } = make();
    const old = await connected(rt);
    const pending = rt.restart({ target: 'fr' });
    await flush();
    FakeSocket.last().open();
    FakeSocket.last().serverClose(1007, 'unsupported target language fr');
    await pending;
    assert.deepEqual(events.errors.map((err) => [err.code, err.data.fatal]), [['unsupported-language', true]]);
    assert.equal(stateNames(events).at(-1), 'closed');
    assert.ok(old.closedWith, 'the old session was not left running with the old language');
    assert.equal(rt.active, false);
  });

  test('restart before connect() connects; after close() it is refused', async () => {
    const { rt } = make();
    const pending = rt.restart({ systemInstruction: 'X' });
    await flush();
    FakeSocket.last().accept();
    await pending;
    assert.equal(FakeSocket.last().setup.systemInstruction.parts[0].text, 'X');
    rt.close();
    await assert.rejects(rt.restart({ systemInstruction: 'Y' }), (err) => err.code === 'aborted');
  });

  test('settings changed while a socket was connecting are applied by a follow-up swap', async () => {
    const { rt } = make();
    const pending = rt.connect();
    await flush();
    const first = FakeSocket.last();
    first.open();
    rt.setEchoTarget(true);
    first.serverSend({ setupComplete: {} });
    await pending;
    await flush();
    const second = FakeSocket.last();
    assert.notEqual(second, first, 'the stale setup is replaced');
    second.accept();
    await flush();
    assert.equal(second.setup.generationConfig.translationConfig.echoTargetLanguage, true);
    assert.equal(rt.link.ws, second);
    rt.close();
  });

  test('setTarget swaps the session and refuses unsupported languages', async () => {
    const { rt } = make();
    const old = await connected(rt);
    assert.throws(() => rt.setTarget('xx'), (err) => err.code === 'unsupported-language');
    rt.setTargetLang('ta');
    await flush();
    const next = FakeSocket.last();
    next.accept();
    await flush();
    assert.equal(next.setup.generationConfig.translationConfig.targetLanguageCode, 'ta');
    assert.ok(old.closedWith);
    rt.setTarget('ta');
    await flush();
    assert.equal(FakeSocket.instances.length, 2);
    rt.close();
  });
});

// ---------------------------------------------------------------------------------------------
// Transcripts and turns
// ---------------------------------------------------------------------------------------------

describe('turns', () => {
  test('onTurn fires once per finalized turn with both texts; transcripts stream before it', async () => {
    const { rt, events } = make({ id: 'b', source: 'en' });
    const socket = await connected(rt);
    socket.serverSend({ serverContent: { inputTranscription: { text: 'Where is ', languageCode: 'en' } } });
    socket.serverSend({ serverContent: { inputTranscription: { text: 'the station?' } } });
    socket.serverSend({ serverContent: { outputTranscription: { text: 'स्टेशन कहाँ है?', languageCode: 'hi' } } });
    assert.equal(events.turns.length, 0);
    socket.serverSend({ serverContent: { generationComplete: true } });
    socket.serverSend({ serverContent: { turnComplete: true }, usageMetadata: { totalTokenCount: 250 } });
    assert.deepEqual(events.turns, [{ input: 'Where is the station?', output: 'स्टेशन कहाँ है?', inLang: 'en', outLang: 'hi', by: 'generationComplete', seq: 1, id: 'b' }]);
    assert.deepEqual(events.transcripts, [
      { kind: 'input', text: 'Where is', final: false, lang: 'en', id: 'b' },
      { kind: 'input', text: 'Where is the station?', final: false, lang: 'en', id: 'b' },
      { kind: 'output', text: 'स्टेशन कहाँ है?', final: false, lang: 'hi', id: 'b' },
      { kind: 'input', text: 'Where is the station?', final: true, lang: 'en', id: 'b' },
      { kind: 'output', text: 'स्टेशन कहाँ है?', final: true, lang: 'hi', id: 'b' },
    ]);
    assert.equal(rt.usage.tokens, 250);

    socket.serverSend({ serverContent: { inputTranscription: { text: 'Thanks' }, outputTranscription: { text: 'धन्यवाद' }, turnComplete: true } });
    assert.equal(events.turns.length, 2);
    assert.equal(events.turns[1].by, 'turnComplete');
    assert.equal(events.turns[1].seq, 2);
    assert.deepEqual(rt.stats.finalizedBy, { generationComplete: 1, turnComplete: 1 });
    rt.close();
  });

  test('the model never says turnComplete: a two-second gap ends the turn', async (t) => {
    const advance = fakeTime(t);
    const { rt, events } = make({ source: 'ta' });
    const socket = await connected(rt);
    socket.serverSend({ serverContent: { inputTranscription: { text: 'வணக்கம்' } } });
    await advance(1500);
    socket.serverSend({ serverContent: { outputTranscription: { text: 'नमस्ते' } } });
    await advance(1900);
    assert.equal(events.turns.length, 0, 'each transcript pushes the gap out');
    await advance(200);
    assert.deepEqual(events.turns, [{ input: 'வணக்கம்', output: 'नमस्ते', inLang: 'ta', outLang: 'hi', by: 'silence', seq: 1, id: '' }]);
    rt.close();
  });

  test('interrupted stops playback and ends the turn; an output-only turn is still a turn', async () => {
    const { rt, events, ctx } = make();
    const socket = await connected(rt);
    socket.serverSend(audioMessage());
    socket.serverSend({ serverContent: { outputTranscription: { text: 'आधा वाक्य' } } });
    socket.serverSend({ serverContent: { interrupted: true } });
    assert.equal(ctx.sources[0].stopped, true);
    assert.deepEqual(events.turns.map((turn) => [turn.input, turn.output, turn.by]), [['', 'आधा वाक्य', 'interrupted']]);
    rt.close();
  });

  test('close() delivers the pending turn first', async () => {
    const { rt, events } = make();
    const socket = await connected(rt);
    socket.serverSend({ serverContent: { inputTranscription: { text: 'unfinished' } } });
    rt.close();
    assert.deepEqual(events.turns.map((turn) => [turn.input, turn.by]), [['unfinished', 'close']]);
  });

  test('v1 callbacks are still honoured', async () => {
    const seen = [];
    const { rt } = make({ onInputText: (text, final, lang) => seen.push(['in', text, final, lang]), onOutputText: (text, final, lang) => seen.push(['out', text, final, lang]) });
    const socket = await connected(rt);
    socket.serverSend({ serverContent: { inputTranscription: { text: 'hi', languageCode: 'en' }, outputTranscription: { text: 'नमस्ते' }, turnComplete: true } });
    assert.deepEqual(seen, [['in', 'hi', false, 'en'], ['out', 'नमस्ते', false, 'hi'], ['in', 'hi', true, 'en'], ['out', 'नमस्ते', true, 'hi']]);
    rt.close();
  });
});

// ---------------------------------------------------------------------------------------------
// Playback, drain, usage
// ---------------------------------------------------------------------------------------------

describe('playback', () => {
  test('translated speech plays into the provided node, back to back, at 24 kHz', async () => {
    const ear = { name: 'left ear' };
    const { rt, ctx } = make({ destination: /** @type {any} */ (ear) });
    const socket = await connected(rt);
    assert.equal(ctx.gains.length, 1);
    assert.deepEqual(ctx.gains[0].connections, [ear]);

    socket.serverSend(audioMessage(2400));
    socket.serverSend(audioMessage(4800));
    const [first, second] = ctx.sources;
    assert.equal(first.to, ctx.gains[0]);
    assert.equal(first.buffer.sampleRate, 24000);
    assert.equal(first.buffer.duration, 0.1);
    assert.ok(Math.abs(first.buffer.getChannelData(0)[0] - 8000 / 32768) < 1e-6);
    assert.ok(Math.abs(first.startAt - 0.06) < 1e-9, 'a short lead absorbs jitter');
    assert.ok(Math.abs(second.startAt - 0.16) < 1e-9, 'the next chunk follows without a gap');
    assert.equal(rt.stats.audioChunksReceived, 2);

    rt.setDestination(null);
    assert.deepEqual(ctx.gains[0].connections, [ctx.destination]);
    rt.setPlayback(false);
    assert.equal(ctx.gains[0].gain.value, 0);
    rt.setPlayback(true);
    assert.equal(ctx.gains[0].gain.value, 1);
    rt.close();
    assert.equal(first.stopped, true);
    assert.deepEqual(ctx.gains[0].connections, []);
  });

  test('without a destination it plays on the context output; non-PCM data is ignored', async () => {
    const { rt, ctx } = make();
    const socket = await connected(rt);
    assert.deepEqual(ctx.gains[0].connections, [ctx.destination]);
    socket.serverSend({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/ogg', data: 'AAAA' } }, { text: 'x' }] } } });
    assert.equal(ctx.sources.length, 0);
    rt.close();
  });

  test('drain waits for the translation to arrive and finish playing', async (t) => {
    const advance = fakeTime(t);
    const { rt, ctx } = make();
    const socket = await connected(rt);

    let outcome = null;
    rt.drain().then((why) => { outcome = why; });
    await advance(1400);
    assert.equal(outcome, null);
    await advance(200);
    assert.equal(outcome, 'idle', 'nothing arrived at all');

    outcome = null;
    rt.drain().then((why) => { outcome = why; });
    socket.serverSend(audioMessage());
    socket.serverSend({ serverContent: { outputTranscription: { text: 'अंत' }, generationComplete: true } });
    await advance(3000);
    assert.equal(outcome, null, 'the audio is still playing');
    ctx.sources.at(-1).onended();
    await flush();
    assert.equal(outcome, 'done');

    outcome = null;
    rt.drain({ maxMs: 4000 }).then((why) => { outcome = why; });
    socket.serverSend(audioMessage());
    await advance(4100);
    assert.equal(outcome, 'timeout', 'audio without any completion');

    const superseded = rt.drain();
    const cancelledDrain = rt.drain();
    assert.equal(await superseded, 'superseded');
    rt.cancelDrain();
    assert.equal(await cancelledDrain, 'cancelled');
    const closing = rt.drain();
    rt.close();
    assert.equal(await closing, 'closed');
    assert.equal(await rt.drain(), 'inactive');
  });

  test('usage: seconds each way, tokens, estimated cost; at most one report a second and a last one on close', async (t) => {
    const advance = fakeTime(t);
    const { rt, events } = make({ id: 'a' });
    const socket = await connected(rt);
    for (let i = 0; i < 10; i++) rt.sendSamples(tone(1600));
    socket.serverSend(audioMessage(24000));
    socket.serverSend({ usageMetadata: { totalTokenCount: 50 } });
    assert.equal(events.usage.length, 1, 'throttled');
    await advance(1100);
    rt.sendSamples(tone(1600));
    assert.equal(events.usage.length, 2);
    rt.close();
    assert.equal(events.usage.length, 2, 'nothing new since the last report');
    const last = events.usage.at(-1);
    assert.ok(Math.abs(last.secondsIn - 1.1) < 1e-9);
    assert.equal(last.secondsOut, 1);
    assert.equal(last.tokens, 50);
    assert.equal(last.id, 'a');
    assert.ok(Math.abs(last.estCostUsd - (1.1 * 25 * 3.5 + 1 * 25 * 21) / 1e6) < 1e-12);
  });
});

// ---------------------------------------------------------------------------------------------
// Descriptor and the test hook
// ---------------------------------------------------------------------------------------------

describe('engine descriptor', () => {
  const [descriptor] = engines;

  test('shape', () => {
    assert.equal(engines.length, 1);
    assert.equal(descriptor.id, 'gemini-live');
    assert.equal(descriptor.kind, 'realtime');
    assert.equal(descriptor.where, 'gemini');
    assert.deepEqual(descriptor.needs, ['gemini-token']);
    assert.equal(descriptor.supports('hi'), true);
    assert.equal(descriptor.supports('xx'), false);
    assert.equal(descriptor.supports('auto'), false);
    assert.equal(descriptor.available(), false, 'Node has WebSocket but no AudioContext');
  });

  test('open() reads credentials, model and defaults from the settings', async () => {
    const settings = { 'engines.tokenEndpoint': '', 'engines.liveModel': '', 'features.echoTarget': true };
    const ctx = new FakeAudioContext();
    const context = { store: { get: (path) => settings[path] }, keys: () => ({ gemini: 'user-key' }), fetchImpl: undefined, audioContext: () => ctx, onProgress() {} };
    const engine = descriptor.create(/** @type {any} */ (context));
    const turns = [];
    const rt = engine.open({ target: 'hi', id: 'a', endpoint: 'ws://mock.test/live', WebSocketImpl: FakeSocket, onTurn: (turn) => turns.push(turn) });
    assert.ok(rt instanceof RealtimeTranslator);
    assert.equal(engine.buildInstruction, buildInstruction, 'the instruction builder travels with the engine');
    assert.equal(rt.active, false, 'not connected yet');
    assert.equal(rt.model, 'gemini-4-live-translate');
    const socket = await connected(rt);
    assert.equal(socket.url, 'ws://mock.test/live?key=user-key');
    assert.equal(socket.setup.generationConfig.translationConfig.echoTargetLanguage, true);
    rt.close();

    settings['engines.liveModel'] = PREVIEW_MODEL;
    settings['engines.tokenEndpoint'] = 'https://example.test/api/token';
    const other = engine.open({ target: 'hi', echoTarget: false });
    assert.equal(other.model, PREVIEW_MODEL);
    assert.equal(other.opts.tokenEndpoint, 'https://example.test/api/token');
    assert.equal(other.cfg.echoTarget, false);
    assert.equal(other.ctx, ctx);
  });

  test('?rtEndpoint= is honoured for loopback WebSocket URLs only', () => {
    assert.equal(endpointOverride('?rtEndpoint=ws://localhost:9001'), 'ws://localhost:9001');
    assert.equal(endpointOverride('?x=1&rtEndpoint=ws%3A%2F%2F127.0.0.1%3A9001%2Fws'), 'ws://127.0.0.1:9001/ws');
    assert.equal(endpointOverride('?rtEndpoint=ws://[::1]:9001'), 'ws://[::1]:9001');
    assert.equal(endpointOverride('?rtEndpoint=wss://evil.example/ws'), undefined, 'a link must not redirect the key and the microphone');
    assert.equal(endpointOverride('?rtEndpoint=ws://localhost.evil.example'), undefined);
    assert.equal(endpointOverride('?rtEndpoint=http://localhost:9001'), undefined);
    assert.equal(endpointOverride('?rtEndpoint=nonsense'), undefined);
    assert.equal(endpointOverride(''), undefined);
    assert.equal(endpointOverride(), undefined);
  });
});

// ---------------------------------------------------------------------------------------------
// Over real sockets, against the protocol mock
// ---------------------------------------------------------------------------------------------

describe('against the mock Live API', () => {
  const waitFor = async (condition, ms = 5000) => {
    const until = Date.now() + ms;
    while (!condition()) {
      if (Date.now() > until) throw new Error('timed out waiting');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const live = (extra) => {
    const events = { states: [], errors: [], turns: [] };
    const rt = new RealtimeTranslator({
      target: 'hi', audioContext: /** @type {any} */ (new FakeAudioContext()), storage: null,
      onState: (state, detail) => events.states.push([state, detail]), onError: (err) => events.errors.push(err), onTurn: (turn) => events.turns.push(turn),
      ...extra,
    });
    created.push(rt);
    return { rt, events };
  };

  test('token endpoint, glossary instruction and voice reach the service; a turn comes back', async () => {
    const mock = await startMock({ recycleAt: 0 });
    const { rt, events } = live({ tokenEndpoint: mock.tokenUrl, endpoint: mock.constrainedUrl, systemInstruction: 'Cloud Run (keep unchanged)', voice: 'Kore', id: 'a' });
    try {
      await rt.connect();
      for (let i = 0; i < 10; i++) rt.sendSamples(tone());
      await waitFor(() => events.turns.length === 1);
      assert.deepEqual(events.turns[0], { input: 'heard 3200B x10 (turn 1)', output: 'translated turn 1', inLang: 'en', outLang: 'hi', by: 'generationComplete', seq: 1, id: 'a' });
      assert.equal(rt.stats.audioChunksReceived, 1);
      assert.equal(rt.usage.tokens, 250);
      const [connection] = mock.stats().connections;
      assert.equal(connection.auth, 'token');
      assert.equal(connection.model, 'models/gemini-4-live-translate');
      assert.equal(connection.systemInstruction, 'Cloud Run (keep unchanged)');
      assert.equal(connection.voice, 'Kore');
      assert.deepEqual(connection.fields, ['model', 'systemInstruction', 'generationConfig', 'inputAudioTranscription', 'outputAudioTranscription']);
      assert.equal(connection.chunks, 10);
      assert.equal(events.errors.length, 0);
    } finally {
      rt.close();
      await mock.close();
    }
  });

  test('the idle timeout (1008) is survived: the session reconnects and works again', async () => {
    const mock = await startMock({ recycleAt: 0, idleMs: 250 });
    const { rt, events } = live({ apiKey: 'k', endpoint: mock.url, keepAliveMs: 0 });
    try {
      await rt.connect();
      await waitFor(() => events.states.filter(([state]) => state === 'live').length === 2);
      assert.equal(events.states[2][0], 'reconnecting');
      assert.equal(events.states[2][1].reason, 'idle');
      assert.equal(events.errors.length, 0);
      assert.equal(rt.stats.idleCloses, 1);
      for (let i = 0; i < 10; i++) rt.sendSamples(tone());
      await waitFor(() => events.turns.length === 1);
      const { connections } = mock.stats();
      assert.equal(connections[0].closeCode, 1008);
      assert.equal(connections[0].closeReason, 'Session closed due to client inactivity.');
      assert.equal(connections[1].chunks, 10);
    } finally {
      rt.close();
      await mock.close();
    }
  });

  test('keep-alive silence holds an idle session open', async () => {
    // Without the keep-alive this session would be closed after 2.2 s. (The stream end that follows each block of
    // silence comes up to 1.6 s later, so the longest gap between client messages here is about 1.6 s.)
    const mock = await startMock({ recycleAt: 0, idleMs: 2200 });
    const { rt, events } = live({ apiKey: 'k', endpoint: mock.url, keepAliveMs: 300 });
    try {
      await rt.connect();
      rt.setPaused(true);
      await new Promise((resolve) => setTimeout(resolve, 5000));
      const { connections } = mock.stats();
      assert.equal(connections.length, 1, 'never closed, never reconnected');
      assert.equal(connections[0].closeCode, null);
      assert.ok(connections[0].silentChunks >= 2, `silent chunks: ${connections[0].silentChunks}`);
      assert.equal(connections[0].chunks, connections[0].silentChunks, 'nothing but silence was sent');
      assert.equal(stateNamesOf(events), 'connecting,live');
    } finally {
      rt.close();
      await mock.close();
    }
  });

  test('quota, refused key, rejected setup and unsupported voice as the service reports them', async () => {
    const mock = await startMock({ recycleAt: 0 });
    try {
      const quota = live({ apiKey: 'quota-key', endpoint: mock.url });
      await quota.rt.connect();
      await waitFor(() => quota.events.errors.length === 1);
      assert.equal(quota.events.errors[0].code, 'quota');
      assert.equal(quota.events.errors[0].data.fatal, true);

      const refused = live({ apiKey: 'invalid-key', endpoint: mock.url });
      await assert.rejects(refused.rt.connect(), (err) => err.code === 'key-invalid');

      const degraded = live({ apiKey: 'k', endpoint: mock.url, systemInstruction: 'REJECT-INSTRUCTION', voice: 'Kore' });
      await degraded.rt.connect();
      assert.equal(degraded.events.errors[0].code, 'setup-degraded');
      assert.equal(mock.stats().connections.at(-1).systemInstruction, null);
      degraded.rt.close();
    } finally {
      await mock.close();
    }
  });
});

function stateNamesOf(events) { return events.states.map(([state]) => state).join(); }

// ---------------------------------------------------------------------------------------------
// server/token-server.js: the ephemeral-token endpoint a deployment runs next to the app
// ---------------------------------------------------------------------------------------------

describe('token server', async () => {
  const { tokenRequest, createTokenServer, DEFAULT_MODEL: SERVER_MODEL } = await import('../../server/token-server.js');

  /** Run the server on a free port with a scripted Gemini API. */
  async function serveTokens(options, upstream) {
    const calls = [];
    const fetchImpl = async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return upstream(calls.length); };
    const logged = [];
    const server = createTokenServer({ apiKey: 'server-secret', fetchImpl, log: (line) => logged.push(line), ...options });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    const close = () => new Promise((resolve) => { server.close(() => resolve(undefined)); server.closeAllConnections(); });
    return { url: `http://127.0.0.1:${port}/api/token`, calls, logged, close };
  }
  const minted = () => ({ ok: true, status: 200, json: async () => ({ name: 'auth_tokens/abc', expireTime: '2027-01-02T12:05:00Z' }) });

  test('the token fixes the model, audio output and transcripts, and leaves the rest to the browser', () => {
    const now = Date.parse('2027-01-02T11:00:00Z');
    const request = tokenRequest({ now });
    assert.equal(SERVER_MODEL, DEFAULT_MODEL, 'the server and the app default to the same model');
    assert.deepEqual(request, {
      uses: 1,
      expireTime: '2027-01-02T12:05:00.000Z',
      newSessionExpireTime: '2027-01-02T11:02:00.000Z',
      bidiGenerateContentSetup: {
        model: 'models/gemini-4-live-translate',
        generationConfig: { responseModalities: ['AUDIO'] },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
      },
      lock_additional_fields: [],
    });
    const text = JSON.stringify(request);
    for (const field of ['translationConfig', 'targetLanguageCode', 'systemInstruction', 'speechConfig', 'sessionResumption']) {
      assert.equal(text.includes(field), false, `${field} is the browser's to set`);
    }
    assert.equal(tokenRequest({ model: PREVIEW_MODEL, now }).bidiGenerateContentSetup.model, `models/${PREVIEW_MODEL}`);
  });

  test('POST /api/token mints a token with the server’s key and answers in the shape the engine reads', async () => {
    const service = await serveTokens({ origin: 'https://app.example' }, minted);
    try {
      const res = await fetch(service.url, { method: 'POST' });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { token: 'auth_tokens/abc', expires_at: '2027-01-02T12:05:00Z' });
      assert.equal(res.headers.get('access-control-allow-origin'), 'https://app.example');
      assert.equal(res.headers.get('access-control-allow-credentials'), 'true');
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const [call] = service.calls;
      assert.equal(call.url, 'https://generativelanguage.googleapis.com/v1beta/auth_tokens');
      assert.equal(call.init.headers['x-goog-api-key'], 'server-secret');
      assert.deepEqual(call.body.lock_additional_fields, []);
      assert.equal(call.body.uses, 1);

      const preflight = await fetch(service.url, { method: 'OPTIONS' });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('access-control-allow-methods'), 'POST, OPTIONS');
      assert.equal((await fetch(service.url)).status, 404, 'GET is not offered');
      assert.equal((await fetch(service.url.replace('/api/token', '/'), { method: 'POST' })).status, 404);
    } finally {
      await service.close();
    }
  });

  test('a refusal by the Gemini API is a 502 that does not leak the reason; requests are rate-limited per address', async () => {
    const service = await serveTokens({ perMinute: 2 }, (n) => (n === 1 ? { ok: false, status: 403, text: async () => 'API key server-secret is not valid' } : minted()));
    try {
      const refused = await fetch(service.url, { method: 'POST' });
      assert.equal(refused.status, 502);
      assert.deepEqual(await refused.json(), { error: 'could not mint a token' });
      assert.match(service.logged[0], /auth_tokens 403/);
      assert.equal((await fetch(service.url, { method: 'POST' })).status, 200);
      assert.equal((await fetch(service.url, { method: 'POST' })).status, 429);
      assert.equal(service.calls.length, 2);
    } finally {
      await service.close();
    }
  });
});
