// Unit tests for web/js/engines/local.js — the client for the offline engine box.
// Part 1 runs the client against the protocol mock (test/e2e/mocks/mock-box.mjs) started in-process;
// part 2 drives error mapping, timeouts and retries with a fake fetch.
//   node --test test/unit/local.test.js
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { start } from '../e2e/mocks/mock-box.mjs';
import { AppError } from '../../web/js/core/util.js';
import {
  createBox, boxFor, useBox, currentBox, followStore, discover, probe, boxCandidates, registerBoxEngines,
  normalizeBoxUrl, addressSpace, networkAccess, encodeWav, parseWav, matchLanguage,
  sttBox, mtBox, ttsBox, engines, ERROR_CODES, DEFAULT_BOX_URLS, MAX_STT_SECONDS, PROTOCOL_VERSION,
} from '../../web/js/engines/local.js';

// ---------------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------------

/** @param {number} seconds @param {number} hz @param {number} [rate] */
const tone = (seconds, hz, rate = 16000) => Float32Array.from({ length: Math.round(seconds * rate) }, (_, i) => Math.sin((2 * Math.PI * hz * i) / rate) * 0.3);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const noPlayer = async () => null;

/** Await a rejection and return the error, asserting it is an AppError with the given code. */
async function rejects(promise, code) {
  let error = null;
  try { await promise; } catch (err) { error = err; }
  assert.ok(error, `expected a rejection with code "${code}"`);
  assert.ok(error instanceof AppError, `expected an AppError, got ${error?.name}: ${error?.message}`);
  assert.equal(error.code, code);
  return error;
}

/** A port on which nothing listens. */
async function closedPort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, '127.0.0.1', () => done(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  await new Promise((done) => server.close(() => done(undefined)));
  return port;
}

const INFO = {
  name: 'fake-box', version: '9.9.9', protocol: 1,
  stt: { engine: 'stt', languages: ['en', 'hi'], auto: true, streaming: false },
  mt: { engine: 'mt', languages: ['en', 'hi', 'ta'], pairs: null },
  tts: { engine: 'tts', languages: ['en', 'hi'], voices: [{ id: 'hi-f1', lang: 'hi', name: 'Hindi' }], sampleRate: 22050 },
  rooms: true,
  load: { busy: false, queue: 0 },
};

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const fault = (code, status, headers) => json({ error: { code, message: `server says ${code}` } }, status, headers);
/** A fetch that never answers but honours the abort signal, like a real one. */
const hang = (_url, init) => new Promise((_, reject) => {
  init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })));
});

/**
 * Fake fetch: `routes` maps a path (without query) to a handler or a Response factory; every call is recorded.
 * @param {Record<string, (init: any, url: URL) => any>} routes
 */
function fakeFetch(routes) {
  const calls = [];
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    calls.push({ path: url.pathname, url, init });
    const handler = routes[url.pathname];
    if (!handler) return json({ error: { code: 'bad_request', message: 'no route' } }, 404);
    return handler(init, url);
  };
  return { fetchImpl: /** @type {any} */ (fetchImpl), calls, count: (path) => calls.filter((call) => call.path === path).length };
}

const FAST = { info: 400, health: 400, probe: 120, stt: 150, translate: 150, tts: 150, connect: 500, drain: 500 };

/** Minimal Web Audio stand-in: sources "play" for `playMs` and then fire onended. */
class FakeAudioContext {
  constructor({ state = 'running', playMs = 15, resumes = true } = {}) {
    this.state = state;
    this.playMs = playMs;
    this.resumes = resumes;
    this.destination = { context: this, label: 'speakers' };
    /** @type {any[]} */
    this.sources = [];
    this.log = [];
  }
  createBuffer(channels, length, sampleRate) {
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    return { numberOfChannels: channels, length, sampleRate, duration: length / sampleRate, getChannelData: (channel) => data[channel] };
  }
  createBufferSource() {
    const context = this;
    const source = {
      buffer: null, onended: null, connectedTo: null, started: false, stopped: false, timer: null,
      connect(node) { this.connectedTo = node; },
      disconnect() { this.disconnected = true; },
      start() {
        this.started = true;
        context.log.push(`start:${this.buffer.length}`);
        this.timer = setTimeout(() => { context.log.push(`end:${this.buffer.length}`); this.onended?.({}); }, context.playMs);
      },
      stop() { this.stopped = true; clearTimeout(this.timer); context.log.push(`stop:${this.buffer.length}`); },
    };
    this.sources.push(source);
    return source;
  }
  resume() {
    if (this.resumes) { this.state = 'running'; return Promise.resolve(); }
    return new Promise(() => {});   // like a browser that waits for a user gesture
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------------------------

describe('normalizeBoxUrl', () => {
  test('completes what people type', () => {
    const cases = {
      'l10n-box.local': 'http://l10n-box.local:8642',
      '  192.168.1.20  ': 'http://192.168.1.20:8642',
      '192.168.1.20:9000/': 'http://192.168.1.20:9000',
      'localhost:8642': 'http://localhost:8642',
      'http://l10n-box.local:8642/': 'http://l10n-box.local:8642',
      'http://box.lan': 'http://box.lan',                          // explicit scheme: the port is the person's choice
      'https://box.example/l10n/': 'https://box.example/l10n',     // behind a reverse proxy path
      'HTTP://Box.LOCAL:8642': 'http://box.local:8642',
      'ws://l10n-box.local:8642': 'http://l10n-box.local:8642',
      'wss://box.example': 'https://box.example',
      '[fe80::1]': 'http://[fe80::1]:8642',
      'http://user:secret@box.local:8642/?x=1#y': 'http://box.local:8642',
    };
    for (const [input, expected] of Object.entries(cases)) assert.equal(normalizeBoxUrl(input), expected, input);
  });

  test('rejects what cannot be a box address', () => {
    for (const input of ['', '   ', null, undefined, 'ftp://box.local', 'file:///etc/passwd', 'http://', 'a b c']) {
      assert.equal(normalizeBoxUrl(input), '', String(input));
    }
  });

  test('the defaults are already canonical', () => {
    for (const url of DEFAULT_BOX_URLS) assert.equal(normalizeBoxUrl(url), url);
  });
});

describe('addressSpace / networkAccess', () => {
  test('classifies host names the way Local Network Access does', () => {
    const cases = {
      localhost: 'loopback', 'app.localhost': 'loopback', '127.0.0.1': 'loopback', '127.9.9.9': 'loopback', '[::1]': 'loopback',
      '10.0.0.7': 'local', '172.16.5.5': 'local', '172.31.255.1': 'local', '192.168.1.20': 'local', '169.254.10.1': 'local',
      '100.100.1.1': 'local', '[fe80::1]': 'local', '[fd12:3456::1]': 'local', 'l10n-box.local': 'local', 'L10N-BOX.LOCAL.': 'local',
      '172.32.0.1': 'public', '8.8.8.8': 'public', '[2001:db8::1]': 'public',
      'raspberrypi': 'unknown', 'box.example.com': 'unknown', '': 'unknown',
    };
    for (const [host, expected] of Object.entries(cases)) assert.equal(addressSpace(host), expected, host);
  });

  test('an https page and an http box on the LAN: mixed content, lifted by declaring the target', () => {
    const page = { protocol: 'https:', hostname: 'l10n.example.org', origin: 'https://l10n.example.org' };
    assert.deepEqual(networkAccess('http://192.168.1.20:8642', page), {
      space: 'local', sameOrigin: false, mixedContent: true, permission: 'local-network', targetAddressSpace: 'local',
    });
    // A bare DNS name is assumed to be the LAN device it is configured as.
    const named = networkAccess('http://raspberrypi:8642', page);
    assert.equal(named.mixedContent, true);
    assert.equal(named.permission, 'local-network');
    assert.equal(named.targetAddressSpace, 'local');
  });

  test('localhost needs the loopback permission but is not mixed content', () => {
    const page = { protocol: 'https:', hostname: 'l10n.example.org', origin: 'https://l10n.example.org' };
    assert.deepEqual(networkAccess('http://localhost:8642', page), {
      space: 'loopback', sameOrigin: false, mixedContent: false, permission: 'loopback-network', targetAddressSpace: undefined,
    });
  });

  test('no restrictions when the box serves the app, on a LAN page, or outside a browser', () => {
    const boxPage = { protocol: 'http:', hostname: 'l10n-box.local', origin: 'http://l10n-box.local:8642' };
    assert.equal(networkAccess('http://l10n-box.local:8642', boxPage).sameOrigin, true);
    assert.equal(networkAccess('http://l10n-box.local:8642', boxPage).permission, null);
    const lanPage = { protocol: 'http:', hostname: '192.168.1.5', origin: 'http://192.168.1.5:8000' };
    const lan = networkAccess('http://192.168.1.20:8642', lanPage);
    assert.equal(lan.permission, null);
    assert.equal(lan.mixedContent, false);
    assert.equal(lan.targetAddressSpace, undefined);
    assert.deepEqual(networkAccess('http://192.168.1.20:8642', null), {
      space: 'local', sameOrigin: false, mixedContent: false, permission: null, targetAddressSpace: undefined,
    });
    assert.equal(networkAccess('http://192.168.1.20:8642').permission, null, 'Node has no page');
  });

  test('an https box never needs the declaration', () => {
    const page = { protocol: 'https:', hostname: 'l10n.example.org', origin: 'https://l10n.example.org' };
    const secure = networkAccess('https://box.example.com', page);
    assert.equal(secure.mixedContent, false);
    assert.equal(secure.targetAddressSpace, undefined);
  });
});

describe('WAV encoding', () => {
  test('encodes mono 16-bit PCM at 16 kHz without DOM APIs', () => {
    const wav = encodeWav(Float32Array.of(0, 0.5, -0.5, 1, -1));
    assert.ok(wav instanceof ArrayBuffer);
    const bytes = Buffer.from(wav);
    assert.equal(bytes.toString('latin1', 0, 4), 'RIFF');
    assert.equal(bytes.readUInt32LE(4), bytes.length - 8);
    assert.equal(bytes.toString('latin1', 8, 16), 'WAVEfmt ');
    assert.equal(bytes.readUInt16LE(20), 1, 'PCM');
    assert.equal(bytes.readUInt16LE(22), 1, 'mono');
    assert.equal(bytes.readUInt32LE(24), 16000);
    assert.equal(bytes.readUInt32LE(28), 32000, 'byte rate');
    assert.equal(bytes.readUInt16LE(32), 2, 'block align');
    assert.equal(bytes.readUInt16LE(34), 16, 'bits');
    assert.equal(bytes.toString('latin1', 36, 40), 'data');
    assert.equal(bytes.readUInt32LE(40), 10);
    assert.deepEqual([0, 1, 2, 3, 4].map((i) => bytes.readInt16LE(44 + i * 2)), [0, 16384, -16384, 32767, -32768]);
  });

  test('clips out-of-range floats, silences NaN, passes PCM16 through', () => {
    const clipped = Buffer.from(encodeWav(Float32Array.of(2, -3, NaN, Infinity)));
    assert.deepEqual([0, 1, 2, 3].map((i) => clipped.readInt16LE(44 + i * 2)), [32767, -32768, 0, 32767]);
    const ints = Buffer.from(encodeWav(Int16Array.of(-1, 12345, -32768), 22050));
    assert.equal(ints.readUInt32LE(24), 22050);
    assert.deepEqual([0, 1, 2].map((i) => ints.readInt16LE(44 + i * 2)), [-1, 12345, -32768]);
  });

  test('parseWav round-trips and reports the duration', () => {
    const meta = parseWav(encodeWav(new Float32Array(8000)));
    assert.deepEqual(meta, { format: 1, channels: 1, sampleRate: 16000, bitsPerSample: 16, dataOffset: 44, dataBytes: 16000, frames: 8000, seconds: 0.5 });
    assert.equal(parseWav(new Uint8Array(encodeWav(new Float32Array(16)))).frames, 16, 'typed arrays are accepted');
  });

  test('parseWav skips extra chunks and tolerates streamed sizes', () => {
    const plain = Buffer.from(encodeWav(Int16Array.of(1, 2, 3, 4), 22050));
    const list = Buffer.concat([Buffer.from('LIST'), Buffer.from([5, 0, 0, 0]), Buffer.from('abcde'), Buffer.from([0])]);   // odd size + pad byte
    const withList = Buffer.concat([plain.subarray(0, 36), list, plain.subarray(36)]);
    const meta = parseWav(withList.buffer.slice(withList.byteOffset, withList.byteOffset + withList.length));
    assert.equal(meta.sampleRate, 22050);
    assert.equal(meta.frames, 4);
    assert.equal(meta.dataOffset, 44 + list.length);
    const streamed = Buffer.from(plain);
    streamed.writeUInt32LE(0xffffffff, 40);
    assert.equal(parseWav(new Uint8Array(streamed)).frames, 4, 'size 0xFFFFFFFF means "to the end"');
  });

  test('parseWav fails with bad-response on anything else', () => {
    for (const bytes of [new ArrayBuffer(0), new TextEncoder().encode('<!doctype html><title>nope</title>').buffer, Buffer.from(encodeWav(new Float32Array(4))).subarray(0, 20)]) {
      assert.throws(() => parseWav(bytes), (err) => err instanceof AppError && err.code === 'bad-response');
    }
  });
});

describe('matchLanguage', () => {
  test('exact, bare-language and regional matches; never across scripts', () => {
    const box = ['en', 'hi', 'pt', 'zh-Hans', 'es-MX'];
    assert.equal(matchLanguage(box, 'hi'), 'hi');
    assert.equal(matchLanguage(box, 'HI'), 'hi');
    assert.equal(matchLanguage(box, 'pt-BR'), 'pt');
    assert.equal(matchLanguage(box, 'zh'), 'zh-Hans');
    assert.equal(matchLanguage(box, 'zh-Hans'), 'zh-Hans');
    assert.equal(matchLanguage(box, 'zh-Hant'), null);
    assert.equal(matchLanguage(box, 'es-ES'), 'es-MX');
    assert.equal(matchLanguage(box, 'es'), 'es-MX');
    assert.equal(matchLanguage(box, 'ta'), null);
    assert.equal(matchLanguage(box, ''), null);
    assert.equal(matchLanguage(['pt-PT', 'pt'], 'pt-BR'), 'pt', 'the bare language beats another region');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Against the protocol mock
// ---------------------------------------------------------------------------------------------------------------

describe('client against the mock box', () => {
  /** @type {Awaited<ReturnType<typeof start>>} */
  let mock;
  /** @param {import('../../web/js/engines/local.js').BoxOptions} [extra] */
  const newBox = (extra = {}) => createBox({ baseUrl: mock.url, loadPlayer: noPlayer, ...extra });

  before(async () => { mock = await start({ port: 0 }); });
  after(async () => { await mock.close(); });

  describe('info and health', () => {
    test('info() returns the normalised, frozen capability document', async () => {
      const info = await newBox().info();
      assert.equal(info.protocol, PROTOCOL_VERSION);
      assert.equal(info.name, 'l10n-box-mock');
      assert.ok(info.stt.languages.includes('hi'));
      assert.equal(info.stt.auto, true);
      assert.equal(info.mt.pairs, null);
      assert.equal(info.tts.sampleRate, 22050);
      assert.deepEqual(info.tts.voices.find((voice) => voice.id === 'hi-f1'), { id: 'hi-f1', lang: 'hi', name: 'Mock Hindi (female)' });
      assert.equal(info.rooms, true);
      assert.deepEqual(info.load, { busy: false, queue: 0 });
      assert.ok(Object.isFrozen(info) && Object.isFrozen(info.stt.languages), 'shared between callers, so immutable');
    });

    test('info() is cached, concurrent callers share one request, refresh asks again', async () => {
      mock.reset();
      const box = newBox();
      assert.equal(box.cached, null);
      const [a, b, c] = await Promise.all([box.info(), box.info(), box.info()]);
      assert.equal(a, b);
      assert.equal(b, c);
      assert.equal(await box.info(), a);
      assert.equal(box.cached, a);
      assert.equal(mock.stats().requests.info, 1);
      mock.set({ busy: true, queue: 3 });
      try {
        assert.deepEqual((await box.info()).load, { busy: false, queue: 0 }, 'still the cached document');
        assert.deepEqual((await box.info({ refresh: true })).load, { busy: true, queue: 3 });
        assert.equal(mock.stats().requests.info, 2);
      } finally {
        mock.set({ busy: false, queue: 0 });
      }
    });

    test('a failed info() is not cached', async () => {
      const box = newBox();
      mock.inject('info', { code: 'internal' });
      await rejects(box.info(), 'box-error');
      assert.equal(box.cached, null);
      assert.equal((await box.info()).name, 'l10n-box-mock');
    });

    test('health() reports reachability, latency and load, and never throws', async () => {
      const box = newBox();
      const health = await box.health();
      assert.equal(health.ok, true);
      assert.ok(Number.isFinite(health.latencyMs) && health.latencyMs >= 0);
      assert.equal(health.busy, false);
      assert.equal(health.queue, 0);
      assert.ok(box.cached, 'health refreshes the cached capabilities');

      const gone = createBox({ baseUrl: `http://127.0.0.1:${await closedPort()}` });
      const down = await gone.health();
      assert.equal(down.ok, false);
      assert.equal(down.code, 'box-unreachable');
      assert.equal(down.reason, 'network');
      assert.ok(Number.isFinite(down.latencyMs));

      const none = await createBox({}).health();
      assert.deepEqual({ ok: none.ok, code: none.code, reason: none.reason }, { ok: false, code: 'box-unreachable', reason: 'not-configured' });
    });

    test('supports() is optimistic before info() and exact after', async () => {
      const box = newBox();
      assert.equal(box.supports('stt', 'qaa'), true, 'nothing is ruled out before the capabilities are known');
      await box.info();
      assert.equal(box.supports('stt', 'hi'), true);
      assert.equal(box.supports('stt', 'auto'), true);
      assert.equal(box.supports('stt', 'qaa'), false);
      assert.equal(box.supports('stt', 'pt-BR'), true, 'regional variant of a language the box has');
      assert.equal(box.supports('mt', 'en'), true);
      assert.equal(box.supports('mt', 'en', 'hi'), true);
      assert.equal(box.supports('mt', 'auto', 'hi'), true);
      assert.equal(box.supports('mt', 'en', 'qaa'), false);
      assert.equal(box.supports('tts', 'hi'), true);
      assert.equal(box.supports('tts', 'fr'), false, 'the mock translates French but cannot speak it');
      assert.equal(box.supports('rooms'), true);
      assert.equal(box.supports('stream'), true);
      assert.equal(box.supports(/** @type {any} */ ('ocr'), 'en'), false);
    });
  });

  describe('stt.transcribe', () => {
    test('sends 16 kHz mono PCM16 WAV and returns the transcript', async () => {
      const box = newBox();
      const result = await box.stt.transcribe(tone(1.5, 440), 'en');
      assert.equal(result.text, 'mock transcript 1500 ms');
      assert.equal(result.lang, 'en');
      assert.equal(typeof result.ms, 'number');
      const seen = mock.stats().last.stt;
      assert.equal(seen.contentType, 'audio/wav');
      assert.equal(seen.rate, 16000);
      assert.equal(seen.samples, 24000);
      assert.equal(seen.lang, 'en');
    });

    test('honours the language and returns text in its script', async () => {
      const result = await newBox().stt.transcribe(tone(0.8, 300), 'hi');
      assert.deepEqual({ text: result.text, lang: result.lang }, { text: 'नकली प्रतिलेख 800 ms', lang: 'hi' });
    });

    test("'auto' returns the language the box detected", async () => {
      const box = newBox();
      assert.equal((await box.stt.transcribe(tone(1, 880), 'auto')).lang, 'hi');
      assert.equal((await box.stt.transcribe(tone(1, 300), 'auto')).lang, 'en');
      assert.equal((await box.stt.transcribe(tone(1, 300))).lang, 'en', "lang defaults to 'auto'");
      assert.equal(mock.stats().last.stt.lang, 'auto');
    });

    test('silence is an empty transcript, not an error', async () => {
      const result = await newBox().stt.transcribe(new Float32Array(16000), 'hi');
      assert.equal(result.text, '');
      assert.equal(result.lang, 'hi');
    });

    test('an empty buffer is answered without a request', async () => {
      mock.reset();
      const box = newBox();
      assert.deepEqual(await box.stt.transcribe(new Float32Array(0), 'en'), { text: '', lang: 'en' });
      assert.deepEqual(await box.stt.transcribe(new Float32Array(0), 'auto'), { text: '', lang: undefined });
      assert.equal(mock.stats().requests.total, 0);
    });

    test('accepts PCM16 and other sample rates', async () => {
      const box = newBox();
      const pcm = Int16Array.from(tone(1, 440), (sample) => Math.round(sample * 32767));
      assert.equal((await box.stt.transcribe(pcm, 'en')).text, 'mock transcript 1000 ms');
      assert.equal((await box.stt.transcribe(tone(1, 440, 8000), 'en', { sampleRate: 8000 })).text, 'mock transcript 1000 ms');
      assert.equal(mock.stats().last.stt.rate, 8000);
    });

    test("maps a regional code to the box's language and answers in the caller's code", async () => {
      const result = await newBox().stt.transcribe(tone(0.5, 440), 'pt-BR');
      assert.equal(mock.stats().last.stt.lang, 'pt');
      assert.equal(result.lang, 'pt-BR');
    });

    test('an unsupported language fails before any audio is uploaded', async () => {
      const box = newBox();
      await box.info();
      mock.reset();
      const err = await rejects(box.stt.transcribe(tone(1, 440), 'qaa'), 'unsupported-language');
      assert.equal(err.data.lang, 'qaa');
      assert.equal(err.data.kind, 'stt');
      assert.equal(err.data.engine, 'l10n-box-mock');
      assert.equal(err.data.url, mock.url);
      assert.equal(mock.stats().requests.stt, 0);
    });

    test("'auto' on a box without language detection is unsupported", async () => {
      mock.set({ auto: false });
      try {
        const err = await rejects(newBox().stt.transcribe(tone(1, 440), 'auto'), 'unsupported-language');
        assert.equal(err.data.lang, 'auto');
      } finally {
        mock.set({ auto: true });
      }
    });

    test(`more than ${MAX_STT_SECONDS} s is too-large without a request`, async () => {
      mock.reset();
      const err = await rejects(newBox().stt.transcribe(new Float32Array(16000 * MAX_STT_SECONDS + 1), 'en'), 'too-large');
      assert.equal(err.data.max, 30);
      assert.equal(mock.stats().requests.total, 0);
      assert.equal((await newBox().stt.transcribe(new Float32Array(16000 * MAX_STT_SECONDS), 'en')).text, '', 'exactly 30 s is accepted');
    });

    test('anything but sample arrays is a bad-request', async () => {
      await rejects(newBox().stt.transcribe(/** @type {any} */ ([0.1, 0.2]), 'en'), 'bad-request');
      await rejects(newBox().stt.transcribe(/** @type {any} */ (new ArrayBuffer(8)), 'en'), 'bad-request');
    });

    test("a language the box dropped since info() fails with the box's answer and refreshes the capabilities", async () => {
      const box = newBox();
      await box.info();
      mock.reset();
      mock.set({ sttLanguages: ['en'] });
      try {
        const err = await rejects(box.stt.transcribe(tone(0.5, 440), 'hi'), 'unsupported-language');
        assert.equal(err.data.lang, 'hi');
        assert.equal(err.data.engine, 'l10n-box-mock');
        assert.equal(err.data.serverCode, 'unsupported_language');
        await sleep(30);
        assert.equal(mock.stats().requests.info, 1, 'capabilities re-read in the background');
        assert.equal(box.supports('stt', 'hi'), false);
      } finally {
        mock.set({ sttLanguages: ['en', 'hi', 'bn', 'ta', 'te', 'mr', 'gu', 'kn', 'ml', 'pa', 'ur', 'ar', 'es', 'fr', 'de', 'pt', 'ja', 'zh-Hans'] });
      }
    });
  });

  describe('mt.translate', () => {
    test('translates and reports the server time', async () => {
      const result = await newBox().mt.translate('How far is the station?', 'en', 'hi');
      assert.equal(result.text, '[hi] How far is the station?');
      assert.equal(result.detected, undefined, 'nothing was detected: the source was given');
      assert.equal(typeof result.ms, 'number');
    });

    test("'auto' returns the detected source language", async () => {
      const box = newBox();
      const hindi = await box.mt.translate('नमस्ते, आप कैसे हैं?', 'auto', 'en');
      assert.deepEqual({ text: hindi.text, detected: hindi.detected }, { text: '[en] नमस्ते, आप कैसे हैं?', detected: 'hi' });
      assert.equal((await box.mt.translate('Where is the market?', 'auto', 'ta')).detected, 'en');
      assert.equal((await box.mt.translate('یہ کتنے کا ہے؟', 'auto', 'en')).detected, 'ur');
    });

    test('glossary: enforced targets, do-not-translate terms, only what applies', async () => {
      const box = newBox();
      const glossary = [
        { id: 't1', source: 'station', target: 'स्टेशन' },
        { id: 't2', source: 'l10n', target: null },                          // keep the source form
        { id: 't3', source: 'Station', target: 'duplicate' },                // same term in another case
        { id: 't4', source: 'airport', target: 'हवाई अड्डा' },                 // not in the text
        { id: 't5', source: 'far', target: 'lejos', tgtLang: 'es' },         // other target language
        { id: 't6', source: 'How', target: 'Wie', srcLang: 'de' },           // other source language
        { id: 't7', source: '   ', target: 'blank' },
        /** @type {any} */ (null),
      ];
      const result = await box.mt.translate('How far is the station from the L10N office?', 'en', 'hi', { glossary });
      assert.equal(result.text, '[hi] How far is the स्टेशन from the L10N office?');
      const seen = mock.stats().last.translate;
      assert.equal(seen.glossary.terms, 2, 'only the two applicable terms were sent');
      assert.deepEqual(seen.glossary.kept, ['L10N']);
      assert.deepEqual(seen.glossary.replaced, [{ source: 'station', target: 'स्टेशन' }]);
    });

    test('glossary matching is Unicode-aware (NFC, Devanagari word boundaries)', async () => {
      const box = newBox();
      const decomposed = 'cafe\u0301';   // e + combining acute
      const result = await box.mt.translate(`Meet me at the ${decomposed} near स्टेशन, not स्टेशनों.`, 'en', 'hi', {
        glossary: [{ source: 'café', target: null }, { source: 'स्टेशन', target: 'station' }],
      });
      assert.equal(result.text, '[hi] Meet me at the café near station, not स्टेशनों.');
    });

    test('empty text and same-language requests never reach the box', async () => {
      const box = newBox();
      await box.info();
      mock.reset();
      assert.deepEqual(await box.mt.translate('', 'en', 'hi'), { text: '', detected: undefined });
      assert.deepEqual(await box.mt.translate('  \n ', 'auto', 'hi'), { text: '', detected: undefined });
      assert.deepEqual(await box.mt.translate('Same words.', 'en', 'en'), { text: 'Same words.', detected: undefined });
      assert.equal(mock.stats().requests.total, 0);
    });

    test('unsupported languages fail without a request and name the language', async () => {
      const box = newBox();
      await box.info();
      mock.reset();
      const target = await rejects(box.mt.translate('Hello', 'en', 'qaa'), 'unsupported-language');
      assert.deepEqual({ lang: target.data.lang, kind: target.data.kind, src: target.data.src, tgt: target.data.tgt }, { lang: 'qaa', kind: 'mt', src: 'en', tgt: 'qaa' });
      const source = await rejects(box.mt.translate('Hello', 'qaa', 'en'), 'unsupported-language');
      assert.equal(source.data.lang, 'qaa');
      await rejects(box.mt.translate('Hello', 'en', 'auto'), 'unsupported-language');
      await rejects(box.mt.translate('Hello', 'en', /** @type {any} */ (undefined)), 'unsupported-language');
      assert.equal(mock.stats().requests.translate, 0);
    });

    test('a box with a fixed list of pairs only translates those', async () => {
      mock.set({ pairs: ['en>hi', 'hi>en'] });
      try {
        const box = newBox();
        assert.equal((await box.mt.translate('Hello', 'en', 'hi')).text, '[hi] Hello');
        assert.equal(box.supports('mt', 'en', 'hi'), true);
        assert.equal(box.supports('mt', 'en', 'ta'), false);
        const err = await rejects(box.mt.translate('Hello', 'en', 'ta'), 'unsupported-language');
        assert.equal(err.data.reason, 'pair');
        assert.equal(err.data.lang, 'ta');
      } finally {
        mock.set({ pairs: null });
      }
    });

    test('text the box calls too large is translated piece by piece, in order', async () => {
      mock.set({ maxTextChars: 60 });
      try {
        const box = newBox();
        await box.info();
        mock.reset();
        const text = 'The train leaves at nine. Please bring your ticket and a passport.\n\nThe platform is on the left. Thank you!';
        const result = await box.mt.translate(text, 'en', 'hi');
        const pieces = result.text.split(/\s*\[hi\] /).filter(Boolean);
        assert.ok(pieces.length >= 2, `expected several pieces, got ${JSON.stringify(result.text)}`);
        assert.equal(pieces.join(' ').replace(/\s+/g, ' '), text.replace(/\s+/g, ' '), 'nothing lost, order kept');
        assert.ok(result.text.includes('\n\n'), 'the paragraph break survives');
        assert.ok(mock.stats().requests.translate > 2);
        assert.ok(mock.stats().errors.too_large >= 1);

        const auto = await box.mt.translate('नमस्ते, आप कैसे हैं? मैं ठीक हूँ, धन्यवाद। आप कहाँ जा रहे हैं? स्टेशन कितनी दूर है?', 'auto', 'en');
        assert.equal(auto.detected, 'hi');

        const atom = 'x'.repeat(200);
        await rejects(box.mt.translate(atom, 'en', 'hi'), 'too-large');
      } finally {
        mock.set({ maxTextChars: 5000 });
      }
    });
  });

  describe('tts.synthesize', () => {
    test('returns a WAV at the advertised sample rate whose length follows the text', async () => {
      const box = newBox();
      const short = parseWav(await box.tts.synthesize('नमस्ते', 'hi'));
      const long = parseWav(await box.tts.synthesize('स्टेशन कितनी दूर है? क्या आप मुझे रास्ता बता सकते हैं?', 'hi'));
      assert.deepEqual({ format: short.format, channels: short.channels, bits: short.bitsPerSample, rate: short.sampleRate }, { format: 1, channels: 1, bits: 16, rate: 22050 });
      assert.ok(long.seconds > short.seconds * 2, `${long.seconds} vs ${short.seconds}`);
      assert.equal(box.stats().last.tts.serverMs !== null, true, 'X-L10n-Ms was read');
    });

    test('rate is sent, clamped to 0.5–2, and changes the duration', async () => {
      const box = newBox();
      const text = 'How far is the station from here?';
      const normal = parseWav(await box.tts.synthesize(text, 'en')).seconds;
      assert.equal(mock.stats().last.tts.rate, 1);
      const fast = parseWav(await box.tts.synthesize(text, 'en', { rate: 2 })).seconds;
      assert.ok(Math.abs(fast - normal / 2) < 0.01, `${fast} vs ${normal}`);
      await box.tts.synthesize(text, 'en', { rate: 9 });
      assert.equal(mock.stats().last.tts.rate, 2);
      await box.tts.synthesize(text, 'en', { rate: 0.1 });
      assert.equal(mock.stats().last.tts.rate, 0.5);
      await box.tts.synthesize(text, 'en', { rate: /** @type {any} */ ('fast') });
      assert.equal(mock.stats().last.tts.rate, 1);
    });

    test("uses the box's voices and ignores voices that are not its own", async () => {
      const box = newBox();
      await box.tts.synthesize('Hello there', 'en', { voice: 'en-m1' });
      assert.equal(mock.stats().last.tts.voice, 'en-m1');
      await box.tts.synthesize('Hello there', 'en', { voice: 'Google UK English Female' });   // a browser voiceURI from settings
      assert.equal(mock.stats().last.tts.voice, 'en-f1', 'the box chose its default');
      await box.tts.synthesize('Hello there', 'en', { voice: 'hi-f1' });                      // a voice of another language
      assert.equal(mock.stats().last.tts.voice, 'en-f1');
    });

    test('empty text is an empty WAV without a synthesis request', async () => {
      const box = newBox();
      await box.info();
      mock.reset();
      const meta = parseWav(await box.tts.synthesize('   ', 'hi'));
      assert.equal(meta.frames, 0);
      assert.equal(meta.sampleRate, 22050);
      assert.equal(mock.stats().requests.tts, 0);
    });

    test('an unsupported language fails without a request', async () => {
      const box = newBox();
      await box.info();
      mock.reset();
      const err = await rejects(box.tts.synthesize('Bonjour', 'fr'), 'unsupported-language');
      assert.deepEqual({ lang: err.data.lang, kind: err.data.kind }, { lang: 'fr', kind: 'tts' });
      assert.equal(mock.stats().requests.tts, 0);
    });
  });

  describe('tts.speak', () => {
    test('plays the synthesized audio into the destination node and resolves when it ends', async () => {
      const context = new FakeAudioContext();
      const destination = { context, label: 'left-ear' };
      const box = newBox();
      await box.tts.speak('नमस्ते', 'hi', { destination: /** @type {any} */ (destination) });
      assert.equal(context.sources.length, 1);
      const [source] = context.sources;
      assert.equal(source.connectedTo, destination);
      assert.equal(source.buffer.sampleRate, 22050);
      assert.ok(source.buffer.length > 1000);
      assert.ok(source.buffer.getChannelData(0).some((value) => Math.abs(value) > 0.05), 'PCM was converted to floats');
      assert.deepEqual(context.log, [`start:${source.buffer.length}`, `end:${source.buffer.length}`]);
    });

    test('utterances are fetched at once but played one after another', async () => {
      const context = new FakeAudioContext({ playMs: 25 });
      const destination = /** @type {any} */ ({ context });
      const box = newBox();
      await Promise.all([
        box.tts.speak('One', 'en', { destination }),
        box.tts.speak('Two is a longer sentence', 'en', { destination }),
        box.tts.speak('Three', 'en', { destination }),
      ]);
      assert.equal(context.log.length, 6);
      assert.ok(context.log.every((entry, index) => entry.startsWith(index % 2 === 0 ? 'start:' : 'end:')), context.log.join(' '));
      const lengths = context.sources.map((source) => source.buffer.length);
      assert.ok(lengths[1] > lengths[0] && lengths[1] > lengths[2], 'played in the order they were requested');
    });

    test('cancel() stops the current utterance and drops the queued ones', async () => {
      const context = new FakeAudioContext({ playMs: 5000 });
      const destination = /** @type {any} */ ({ context });
      const box = newBox();
      const first = box.tts.speak('A long announcement', 'en', { destination });
      const second = box.tts.speak('Never heard', 'en', { destination });
      while (!context.sources.length) await sleep(5);
      box.tts.cancel();
      await Promise.all([first, second]);   // both resolve
      assert.equal(context.sources.length, 1, 'the queued utterance never started');
      assert.equal(context.sources[0].stopped, true);
      await box.tts.speak('Back again', 'en', { destination: /** @type {any} */ ({ context: new FakeAudioContext() }) });   // usable after cancel
    });

    test('an AbortSignal stops one utterance only', async () => {
      const context = new FakeAudioContext({ playMs: 40 });
      const destination = /** @type {any} */ ({ context });
      const box = newBox();
      const control = new AbortController();
      const first = box.tts.speak('Interrupted sentence', 'en', { destination, signal: control.signal });
      const second = box.tts.speak('Still spoken', 'en', { destination });
      while (!context.sources.length) await sleep(2);
      control.abort();
      await first;
      await second;
      assert.equal(context.sources.length, 2);
      assert.equal(context.sources[0].stopped, true);
      assert.equal(context.sources[1].stopped, false);
      const aborted = new AbortController();
      aborted.abort();
      await box.tts.speak('Not even fetched', 'en', { destination, signal: aborted.signal });
      assert.equal(context.sources.length, 2);
    });

    test('empty text resolves immediately', async () => {
      mock.reset();
      await newBox().tts.speak('  ', 'en');
      assert.equal(mock.stats().requests.total, 0);
    });

    test('a suspended audio context resumes, or fails with tts-failed instead of hanging', async () => {
      const box = newBox();
      const sleepy = new FakeAudioContext({ state: 'suspended' });
      await box.tts.speak('Wake up', 'en', { destination: /** @type {any} */ ({ context: sleepy }) });
      assert.equal(sleepy.sources.length, 1);
      const locked = new FakeAudioContext({ state: 'suspended', resumes: false });
      const err = await rejects(box.tts.speak('Locked', 'en', { destination: /** @type {any} */ ({ context: locked }) }), 'tts-failed');
      assert.equal(err.data.reason, 'suspended');
      await box.tts.speak('The queue moved on', 'en', { destination: /** @type {any} */ ({ context: new FakeAudioContext() }) });
    });

    test('without Web Audio (Node) speak fails with not-supported; errors do not block later utterances', async () => {
      const box = newBox();
      assert.equal(/** @type {any} */ (globalThis).AudioContext, undefined);
      const err = await rejects(box.tts.speak('Hello', 'en'), 'not-supported');
      assert.equal(err.data.feature, 'web-audio');
      await rejects(box.tts.speak('Bonjour', 'fr'), 'unsupported-language');
      await box.tts.speak('Fine', 'en', { destination: /** @type {any} */ ({ context: new FakeAudioContext() }) });
    });

    test('plays through the shared tts-audio player when the app provides one', async () => {
      const played = [];
      const player = {
        playWav: (wav, opts) => new Promise((resolve, reject) => {
          played.push({ meta: parseWav(wav), destination: opts.destination });
          const timer = setTimeout(resolve, 5000);
          opts.signal.addEventListener('abort', () => { clearTimeout(timer); reject(Object.assign(new Error('stopped'), { name: 'AbortError' })); });
        }),
      };
      const box = newBox({ loadPlayer: async () => player });
      const destination = /** @type {any} */ ({ label: 'right-ear' });
      const speaking = box.tts.speak('Through the shared player', 'en', { destination });
      while (!played.length) await sleep(5);
      assert.equal(played[0].meta.sampleRate, 22050);
      assert.equal(played[0].destination, destination);
      box.tts.cancel();
      await speaking;   // cancel aborts the player and resolves
    });
  });

  describe('rooms', () => {
    test('roomsUrl() builds the hub address', () => {
      const box = newBox();
      assert.equal(box.roomsUrl('AB12', 'host', 'en'), `${mock.wsUrl}/v1/rooms/AB12?role=host&lang=en`);
      assert.equal(box.roomsUrl('AB12', 'guest', 'zh-Hans'), `${mock.wsUrl}/v1/rooms/AB12?role=guest&lang=zh-Hans`);
      assert.equal(box.roomsUrl('AB12'), `${mock.wsUrl}/v1/rooms/AB12?role=guest`);
      assert.equal(box.roomsUrl('a b/c', 'guest', 'hi'), `${mock.wsUrl}/v1/rooms/a%20b%2Fc?role=guest&lang=hi`);
      assert.equal(box.rooms.url('AB12', 'host', 'en'), box.roomsUrl('AB12', 'host', 'en'));
      assert.equal(createBox({ baseUrl: 'https://box.example/l10n' }).roomsUrl('X1', 'guest', 'ta'), 'wss://box.example/l10n/v1/rooms/X1?role=guest&lang=ta');
    });

    test('rooms.speak() makes the box the microphone: listeners get a final segment, translated for them', async () => {
      const box = newBox();
      const socket = new WebSocket(box.roomsUrl('MIC1', 'guest', 'hi'));
      const frames = [];
      socket.addEventListener('message', (event) => frames.push(JSON.parse(event.data)));
      await new Promise((done, fail) => { socket.addEventListener('open', done); socket.addEventListener('error', fail); });
      try {
        const result = await box.rooms.speak('MIC1', tone(1.2, 300), 'en');
        assert.equal(result.text, 'mock transcript 1200 ms');
        assert.equal(result.lang, 'en');
        assert.equal(result.listeners, 1);
        assert.equal(typeof result.id, 'string');
        while (!frames.length) await sleep(5);
        const [segment] = frames;
        assert.equal(segment.t, 'seg');
        assert.equal(segment.final, true);
        assert.equal(segment.text, 'mock transcript 1200 ms');
        assert.deepEqual(segment.tr, { lang: 'hi', text: '[hi] mock transcript 1200 ms' });
        assert.equal(segment.id, result.id);

        const silent = await box.rooms.speak('MIC1', new Float32Array(8000), 'en');
        assert.equal(silent.text, '');
        await sleep(30);
        assert.equal(frames.length, 1, 'silence publishes nothing');
        assert.deepEqual(await box.rooms.speak('MIC1', new Float32Array(0), 'en'), { text: '', lang: 'en' });
        await rejects(box.rooms.speak('MIC1', tone(1, 300), 'qaa'), 'unsupported-language');
      } finally {
        socket.close();
      }
    });

    test('rooms.speak() on a box without a hub is not-supported', async () => {
      mock.set({ rooms: false });
      try {
        const err = await rejects(newBox().rooms.speak('MIC2', tone(0.5, 300), 'en'), 'not-supported');
        assert.equal(err.data.feature, 'rooms');
      } finally {
        mock.set({ rooms: true });
      }
    });
  });

  describe('stream', () => {
    /** Collect every callback of a stream. */
    const recorder = () => {
      const events = [];
      return {
        events,
        handlers: {
          onPartial: (text) => events.push(['partial', text]),
          onFinal: (final) => events.push(['final', final]),
          onTranslation: (translation) => events.push(['translation', translation]),
          onAudio: (audio) => events.push(['audio', audio.id, audio.rate, audio.pcm.length]),
          onAudioEnd: (end) => events.push(['audio-end', end.id]),
          onState: (state) => events.push(['state', state]),
          onError: (err) => events.push(['error', err.code]),
        },
        of: (type) => events.filter((event) => event[0] === type),
      };
    };

    test('pushes 100 ms PCM frames and receives partials, a final and its translation', async () => {
      mock.reset();
      const box = newBox();
      const rec = recorder();
      const stream = box.stream({ src: 'en', tgt: 'hi', ...rec.handlers });
      assert.equal(stream.push(tone(0.37, 440)), true, 'audio pushed while connecting is kept');
      await stream.ready;
      stream.push(tone(0.86, 440));            // 1.23 s of speech in total, in uneven pieces
      stream.push(new Float32Array(8000));     // 0.5 s pause ends the utterance
      await stream.end();
      assert.deepEqual(rec.of('state').map((event) => event[1]), ['open', 'ending', 'closed']);
      assert.deepEqual(rec.of('partial').map((event) => event[1]), ['mock partial 500 ms', 'mock partial 1000 ms']);
      assert.deepEqual(rec.of('final').map((event) => event[1]), [{ id: 'u1', text: 'mock transcript 1300 ms', lang: 'en', t0: 0, t1: 1300 }]);
      assert.deepEqual(rec.of('translation').map((event) => event[1]), [{ id: 'u1', text: '[hi] mock transcript 1300 ms', lang: 'hi', ms: 0 }]);
      assert.equal(rec.of('error').length, 0);
      assert.equal(rec.of('audio').length, 0, 'no speech was asked for');
      const seen = mock.stats().streams;
      assert.equal(seen.bytes, Math.round(1.73 * 16000) * 2, 'every sample arrived, including the last partial frame');
      assert.equal(seen.frames, 18, '17 full 100 ms frames and the remainder');
      assert.deepEqual(stream.stats(), { state: 'closed', sent: 18, dropped: 0 });
      assert.equal(stream.push(tone(0.1, 440)), false, 'closed streams take no audio');
    });

    test('end() finishes an utterance that had no pause yet', async () => {
      const rec = recorder();
      const stream = newBox().stream({ src: 'auto', tgt: 'en', ...rec.handlers });
      await stream.ready;
      stream.push(Int16Array.from(tone(0.8, 880), (sample) => Math.round(sample * 32767)));   // PCM16 input, "Hindi" pitch
      await stream.end();
      assert.deepEqual(rec.of('final').map((event) => [event[1].lang, event[1].text]), [['hi', 'नकली प्रतिलेख 800 ms']]);
      assert.equal(rec.of('translation')[0][1].text, '[en] नकली प्रतिलेख 800 ms');
    });

    test('speak: true delivers the synthesized speech as PCM16 chunks', async () => {
      const rec = recorder();
      const stream = newBox().stream({ src: 'en', tgt: 'hi', speak: true, ...rec.handlers });
      await stream.ready;
      stream.push(tone(0.6, 440));
      await stream.end();
      const audio = rec.of('audio');
      assert.ok(audio.length > 2);
      assert.ok(audio.every((event) => event[1] === 'u1' && event[2] === 22050 && event[3] > 0));
      assert.deepEqual(rec.of('audio-end'), [['audio-end', 'u1']]);
      const order = rec.events.map((event) => event[0]).filter((type) => type !== 'state' && type !== 'partial');
      assert.deepEqual([order[0], order[1], order[2], order[order.length - 1]], ['final', 'translation', 'audio', 'audio-end']);
    });

    test('a box that does not stream is not-supported', async () => {
      mock.set({ streaming: false });
      try {
        const rec = recorder();
        const stream = newBox().stream({ src: 'en', tgt: 'hi', ...rec.handlers });
        const err = await rejects(stream.ready, 'not-supported');
        assert.equal(err.data.feature, 'stream');
        await stream.done;
        assert.deepEqual(rec.of('error'), [['error', 'not-supported']]);
        assert.equal(stream.stats().state, 'closed');
      } finally {
        mock.set({ streaming: true });
      }
    });

    test('languages are checked before connecting', async () => {
      const box = newBox();
      assert.equal((await rejects(box.stream({ src: 'qaa', tgt: 'hi' }).ready, 'unsupported-language')).data.kind, 'stt');
      assert.equal((await rejects(box.stream({ src: 'en', tgt: 'qaa' }).ready, 'unsupported-language')).data.kind, 'mt');
      assert.equal((await rejects(box.stream({ src: 'en', tgt: 'fr', speak: true }).ready, 'unsupported-language')).data.kind, 'tts');
      await rejects(box.stream(/** @type {any} */ ({ src: 'en' })).ready, 'unsupported-language');
    });

    test('ready waits for the box to accept: an event settles it at once, silence after the refusal window', async () => {
      /** A socket the test drives by hand. */
      class ManualSocket {
        static last = null;
        constructor(url) { this.url = url; this.sent = []; this.bufferedAmount = 0; ManualSocket.last = this; }
        send(data) { this.sent.push(data); }
        close(code = 1000) { queueMicrotask(() => this.onclose?.({ code, reason: '' })); }
      }
      const settled = (promise) => { const box = { state: 'pending' }; promise.then(() => { box.state = 'resolved'; }, () => { box.state = 'rejected'; }); return box; };
      const box = newBox({ WebSocketImpl: ManualSocket, timeouts: { ...FAST, accept: 60 } });
      await box.info();

      const quiet = box.stream({ src: 'en', tgt: 'hi' });
      await sleep(5);
      const socket = ManualSocket.last;
      assert.equal(socket.url, `${mock.url.replace(/^http/, 'ws')}/v1/stream?src=en&tgt=hi&speak=0`);
      const first = settled(quiet.ready);
      socket.onopen({});
      assert.equal(quiet.stats().state, 'open', 'audio flows from the handshake on');
      assert.equal(quiet.push(tone(0.1, 440)), true);
      assert.equal(socket.sent.length, 1);
      await sleep(20);
      assert.equal(first.state, 'pending', 'the box may still refuse');
      await sleep(70);
      assert.equal(first.state, 'resolved');
      quiet.close();
      await quiet.done;

      const lively = box.stream({ src: 'en', tgt: 'hi' });
      await sleep(5);
      const second = settled(lively.ready);
      ManualSocket.last.onopen({});
      ManualSocket.last.onmessage({ data: JSON.stringify({ type: 'partial', text: 'hel' }) });
      await sleep(0);
      assert.equal(second.state, 'resolved', 'the first event proves the stream was accepted');
      lively.close();
      await lively.done;

      const brief = box.stream({ src: 'en', tgt: 'hi' });
      await sleep(5);
      const third = settled(brief.ready);
      ManualSocket.last.onopen({});
      const finished = brief.end();   // the mock socket answers close(…) only when asked: close it as the box would
      ManualSocket.last.onclose({ code: 1000, reason: 'end' });
      await finished;
      await sleep(0);
      assert.equal(third.state, 'resolved', 'a stream that ended normally inside the window was accepted');

      const refused = box.stream({ src: 'en', tgt: 'hi' });
      await sleep(5);
      ManualSocket.last.onopen({});
      ManualSocket.last.onclose({ code: 4503, reason: 'busy' });
      assert.equal((await rejects(refused.ready, 'busy')).data.status, 4503);
      await refused.done;
    });

    test("the box's refusal arrives as an AppError (close code + reason)", async () => {
      const box = newBox();
      await box.info();
      mock.set({ mtLanguages: ['en'] });   // the box changed after the capabilities were read
      try {
        const rec = recorder();
        const stream = box.stream({ src: 'en', tgt: 'hi', ...rec.handlers });
        const err = await rejects(stream.ready, 'unsupported-language');
        assert.equal(err.data.serverCode, 'unsupported_language');
        await stream.done;
        assert.deepEqual(rec.of('error'), [['error', 'unsupported-language']]);
      } finally {
        mock.set({ mtLanguages: ['en', 'hi', 'bn', 'ta', 'te', 'mr', 'gu', 'kn', 'ml', 'pa', 'ur', 'ar', 'es', 'fr', 'de', 'pt', 'ru', 'ja', 'ko', 'zh-Hans'] });
      }
    });

    test('close() before the socket opens rejects ready as aborted and reports no error', async () => {
      const rec = recorder();
      const stream = newBox().stream({ src: 'en', tgt: 'hi', ...rec.handlers });
      stream.close();
      const err = await rejects(stream.ready, 'aborted');
      assert.equal(err.name, 'AbortError');
      await stream.done;
      assert.equal(rec.of('error').length, 0);
      stream.close();   // idempotent
    });

    test('an unreachable box and a missing WebSocket implementation fail cleanly', async () => {
      const gone = createBox({ baseUrl: `http://127.0.0.1:${await closedPort()}`, timeouts: FAST });
      await rejects(gone.stream({ src: 'en', tgt: 'hi' }).ready, 'box-unreachable');
      const crippled = createBox({ baseUrl: mock.url, WebSocketImpl: /** @type {any} */ ('none') });
      assert.equal((await rejects(crippled.stream({ src: 'en', tgt: 'hi' }).ready, 'not-supported')).data.feature, 'websocket');
    });

    test('a connection that dies mid-stream is reported once', async () => {
      const rec = recorder();
      const lone = await start({ port: 0 });
      const stream = createBox({ baseUrl: lone.url }).stream({ src: 'en', tgt: 'hi', ...rec.handlers });
      await stream.ready;
      await lone.close();   // terminates the socket without a close frame
      await stream.done;
      assert.deepEqual(rec.of('error'), [['error', 'box-unreachable']]);
    });
  });

  describe('busy boxes and bookkeeping', () => {
    test('busy answers are retried (honouring Retry-After) and then succeed', async () => {
      const box = newBox({ retry: { busy: 2, delayMs: 5 } });
      await box.info();
      mock.reset();
      mock.inject('translate', { code: 'busy', times: 2, retryAfter: 0 });
      const result = await box.mt.translate('Hello', 'en', 'hi');
      assert.equal(result.text, '[hi] Hello');
      assert.equal(mock.stats().requests.translate, 3);
      assert.equal(box.stats().retries, 2);
    });

    test('a box that stays busy fails with busy', async () => {
      const box = newBox({ retry: { busy: 1, delayMs: 5 } });
      await box.info();
      mock.reset();
      mock.inject('stt', { code: 'busy', times: 2 });
      const err = await rejects(box.stt.transcribe(tone(0.3, 440), 'en'), 'busy');
      assert.equal(err.data.status, 503);
      assert.equal(mock.stats().requests.stt, 2);
    });

    test("the box's error codes arrive as AppError codes over real HTTP", async () => {
      const box = newBox({ retry: { busy: 0 } });
      await box.info();
      mock.inject('tts', { code: 'model_not_loaded' });
      await rejects(box.tts.synthesize('Hello', 'en'), 'model-not-loaded');
      mock.inject('translate', { code: 'internal' });
      await rejects(box.mt.translate('Hello', 'en', 'hi'), 'box-error');
      mock.inject('translate', { status: 200, body: '<html>captive portal</html>', contentType: 'text/html' });
      await rejects(box.mt.translate('Hello', 'en', 'hi'), 'bad-response');
      mock.inject('tts', { status: 200, body: 'not audio', contentType: 'audio/wav' });
      await rejects(box.tts.synthesize('Hello', 'en'), 'bad-response');
    });

    test('a request the box never answers times out; the box is probed to tell slow from gone', async () => {
      const box = newBox({ timeouts: FAST });
      await box.info();
      mock.inject('translate', { hang: true });
      const started = Date.now();
      const err = await rejects(box.mt.translate('Hello', 'en', 'hi'), 'timeout');
      assert.ok(Date.now() - started < 2000);
      assert.deepEqual({ op: err.data.op, ms: err.data.ms, url: err.data.url }, { op: 'translate', ms: 150, url: mock.url });
    });

    test('stats() counts requests and keeps the latest timings per stage', async () => {
      const box = newBox();
      await box.stt.transcribe(tone(0.3, 440), 'en');
      await box.mt.translate('Hello', 'en', 'hi');
      await box.tts.synthesize('Hello', 'en');
      const stats = box.stats();
      assert.equal(stats.requests, 4, 'info + three jobs');
      assert.equal(stats.failures, 0);
      for (const stage of ['stt', 'mt', 'tts']) {
        assert.ok(Number.isFinite(stats.last[stage].totalMs), stage);
        assert.ok(Number.isFinite(stats.last[stage].serverMs), stage);
      }
    });
  });

  describe('discover and probe', () => {
    test('probe() describes what lives at a URL', async () => {
      const found = await probe(mock.url);
      assert.equal(found.ok, true);
      assert.equal(found.url, mock.url);
      assert.equal(found.info.name, 'l10n-box-mock');
      assert.ok(found.latencyMs >= 0);
      const missing = await probe(`http://127.0.0.1:${await closedPort()}`, { timeoutMs: 300 });
      assert.deepEqual({ ok: missing.ok, info: missing.info, code: missing.code }, { ok: false, info: null, code: 'box-unreachable' });
    });

    test('discover() finds the box among dead addresses', async () => {
      const dead = `http://127.0.0.1:${await closedPort()}`;
      assert.equal(await discover([dead, mock.url], { timeoutMs: 500 }), mock.url);
      assert.equal(await discover(['', 'not a url', dead, `${mock.url}/`, mock.url], { timeoutMs: 500 }), mock.url);
      assert.equal(await discover([dead], { timeoutMs: 300 }), null);
      assert.equal(await discover([], { timeoutMs: 300 }), null);
    });

    test('discover() ignores servers that are not boxes', async () => {
      const other = await start({ port: 0 });
      try {
        other.inject('info', { times: 50, status: 200, body: '<!doctype html><title>router admin</title>', contentType: 'text/html' });
        assert.equal(await discover([other.url, mock.url], { timeoutMs: 500 }), mock.url);
      } finally {
        await other.close();
      }
    });
  });

  describe('engine descriptors', () => {
    after(() => { useBox(null); });

    test('declare what the registry and the privacy route need', () => {
      assert.deepEqual(engines, [sttBox, mtBox, ttsBox]);
      assert.deepEqual(engines.map((engine) => [engine.id, engine.kind, engine.where, engine.needs]), [
        ['box', 'stt', 'box', ['box']], ['box', 'mt', 'box', ['box']], ['box', 'tts', 'box', ['box']],
      ]);
      for (const engine of engines) assert.equal(typeof engine.supports, 'function');
      assert.equal(typeof sttBox.transcribe, 'function');
      assert.equal(typeof mtBox.translate, 'function');
      assert.equal(typeof ttsBox.speak, 'function');
      assert.equal(typeof ttsBox.cancel, 'function');
    });

    test('without a box they support nothing and fail with box-unreachable', async () => {
      useBox(null);
      assert.equal(currentBox(), null);
      assert.equal(sttBox.supports('en'), false);
      assert.equal(mtBox.supports('en', 'hi'), false);
      assert.equal(ttsBox.supports('en'), false);
      const err = await rejects(sttBox.transcribe(tone(0.2, 440), 'en'), 'box-unreachable');
      assert.equal(err.data.reason, 'not-configured');
      await rejects(mtBox.translate('Hello', 'en', 'hi'), 'box-unreachable');
      await rejects(ttsBox.speak('Hello', 'en'), 'box-unreachable');
      ttsBox.cancel();   // harmless
    });

    test('useBox() points them at a box; one shared client per URL', async () => {
      const box = useBox(mock.url);
      assert.equal(box, boxFor(mock.url));
      assert.equal(box, boxFor(`${mock.url}/`), 'the URL is normalised');
      assert.equal(currentBox(), box);
      await box.info();
      assert.equal(sttBox.supports('hi'), true);
      assert.equal(sttBox.supports('qaa'), false);
      assert.equal(mtBox.supports('en', 'hi'), true);
      assert.equal(ttsBox.supports('fr'), false);
      assert.equal((await sttBox.transcribe(tone(0.5, 440), 'en')).text, 'mock transcript 500 ms');
      assert.equal((await mtBox.translate('Hello', 'en', 'hi')).text, '[hi] Hello');
      assert.equal(parseWav(await ttsBox.synthesize('Hello', 'en')).sampleRate, 22050);

      const own = createBox({ baseUrl: mock.url });
      assert.equal(useBox(own), own, 'a box made with createBox is used as it is');
      assert.equal(useBox('not a url'), null);
      assert.equal(useBox(undefined), null);
    });

    test('followStore() keeps them on the configured box', () => {
      const listeners = [];
      const settings = { 'engines.boxUrl': '' };
      const store = {
        get: (path) => settings[path],
        subscribe: (path, fn) => { listeners.push({ path, fn }); return () => listeners.splice(0); },
      };
      const stop = followStore(store, { warm: false });
      assert.equal(currentBox(), null);
      assert.equal(listeners[0].path, 'engines.boxUrl');
      settings['engines.boxUrl'] = 'l10n-box.local';
      listeners[0].fn(settings['engines.boxUrl']);
      assert.equal(currentBox().baseUrl, 'http://l10n-box.local:8642');
      settings['engines.boxUrl'] = '';
      listeners[0].fn('');
      assert.equal(currentBox(), null);
      stop();
      assert.equal(listeners.length, 0);
    });

    test('followStore() reads the capabilities of the configured box right away', async () => {
      const settings = { 'engines.boxUrl': mock.url };
      const stop = followStore({ get: (path) => settings[path], subscribe: () => () => {} });
      try {
        const box = currentBox();
        assert.equal(box.baseUrl, mock.url);
        await box.info();   // shares the request followStore started
        assert.equal(sttBox.supports('qaa'), false, 'the descriptors know what the box has before it is first used');
        assert.equal(ttsBox.supports('hi'), true);
      } finally {
        stop();
        useBox(null);
      }
    });

    test('a box that stopped answering supports nothing until it answers again', async () => {
      const lone = await start({ port: 0 });
      const box = createBox({ baseUrl: lone.url, timeouts: FAST });
      useBox(box);
      try {
        await box.info();
        assert.equal(box.reachable, true);
        assert.equal(mtBox.supports('en', 'hi'), true);
        const { port } = lone;
        await lone.close();
        await rejects(mtBox.translate('Hello', 'en', 'hi'), 'box-unreachable');
        assert.equal(box.reachable, false);
        assert.equal(mtBox.supports('en', 'hi'), false, 'the registry can fall back to another engine');
        assert.equal(sttBox.supports('en'), false);
        assert.notEqual(box.cached, null, 'the last known capabilities are kept for display');

        const back = await start({ port });
        try {
          // The supports() above asked the (then dead) box again in the background; a direct call finds it back.
          assert.equal((await box.health()).ok, true);
          assert.equal(box.reachable, true);
          assert.equal(mtBox.supports('en', 'hi'), true);
        } finally {
          await back.close();
        }
      } finally {
        useBox(null);
      }
    });

    test('an answer that refuses is still an answer: the box stays reachable', async () => {
      const box = newBox({ retry: { busy: 0 } });
      await box.info();
      mock.inject('translate', { code: 'busy' });
      await rejects(box.mt.translate('Hello', 'en', 'hi'), 'busy');
      assert.equal(box.reachable, true);
      assert.equal(box.supports('mt', 'en', 'hi'), true);
    });

    test('registerBoxEngines() adds them to a registry that lacks them', async () => {
      const added = [];
      assert.equal(await registerBoxEngines({ registerEngine: (engine) => added.push(engine) }), true);
      assert.deepEqual(added, [sttBox, mtBox, ttsBox]);

      const fresh = [];
      const partly = { getEngine: (kind, id) => (kind === 'mt' && id === 'box' ? {} : null), registerEngine: (engine) => fresh.push(engine.kind) };
      assert.equal(await registerBoxEngines(partly), true);
      assert.deepEqual(fresh, ['stt', 'tts'], 'an engine the registry already has is left alone');

      assert.equal(await registerBoxEngines({ registerEngine: () => { throw new Error('duplicate id'); } }), false);
      assert.equal(await registerBoxEngines(/** @type {any} */ ({ list: () => [] })), false, 'not a registry');
    });

    test('the real registry loads them itself and picks the box when it is configured', async () => {
      const registry = await import('../../web/js/engines/registry.js');
      assert.equal(registry.getEngine('stt', 'box'), sttBox);
      assert.equal(registry.getEngine('mt', 'box'), mtBox);
      assert.equal(registry.getEngine('tts', 'box'), ttsBox);
      assert.equal(await registerBoxEngines(), false, 'nothing left to add');

      const settings = { 'engines.boxUrl': mock.url, 'engines.stt': 'box', 'engines.mt': 'box', 'engines.tts': 'box' };
      const store = { get: (path) => settings[path] };
      const box = useBox(mock.url);
      await box.info();
      try {
        for (const kind of /** @type {const} */ (['stt', 'mt', 'tts'])) {
          assert.equal(registry.unusableReason(registry.getEngine(kind, 'box'), store, { lang: 'en', tgt: kind === 'mt' ? 'hi' : undefined, need: 'transcribe' }), null, kind);
        }
        assert.equal(registry.resolveEngine('stt', store, { lang: 'hi', need: 'transcribe' }), sttBox);
        assert.equal(registry.resolveEngine('stt', store, { lang: 'hi', need: 'listen' }), sttBox, 'chunk transcription serves the microphone too');
        assert.equal(registry.resolveEngine('stt', store, { lang: 'auto', need: 'transcribe' }), sttBox);
        assert.equal(registry.resolveEngine('mt', store, { lang: 'en', tgt: 'hi' }), mtBox);
        assert.equal(registry.resolveEngine('tts', store, { lang: 'hi' }), ttsBox);
        assert.equal(registry.unusableReason(ttsBox, store, { lang: 'fr' }), 'unsupported-language');
        assert.equal(registry.whereOf(sttBox, store), 'box');
        assert.equal(registry.isLocal(registry.whereOf(mtBox, store)), true, 'the box counts as local for the local-only lock');

        settings['engines.boxUrl'] = '';
        assert.equal(registry.unusableReason(sttBox, store, { lang: 'en', need: 'transcribe' }), 'key-missing');
        assert.deepEqual(registry.missingKeys(sttBox, store), ['box']);
      } finally {
        useBox(null);
      }
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Error mapping, timeouts and retries with a fake fetch
// ---------------------------------------------------------------------------------------------------------------

describe('error mapping (fake fetch)', () => {
  const URL_ = 'http://box.test:8642';
  const make = (routes, extra = {}) => {
    const fake = fakeFetch({ '/v1/info': () => json(INFO), ...routes });
    const box = createBox({ baseUrl: URL_, fetchImpl: fake.fetchImpl, timeouts: FAST, retry: { busy: 0 }, loadPlayer: noPlayer, page: null, ...extra });
    return { box, ...fake };
  };

  test('every protocol error code maps to its AppError code', async () => {
    const statuses = { bad_request: 400, unsupported_language: 400, model_not_loaded: 503, busy: 503, too_large: 413, internal: 500 };
    assert.deepEqual(Object.keys(ERROR_CODES).sort(), Object.keys(statuses).sort(), 'the documented codes, no more, no less');
    for (const [serverCode, expected] of Object.entries(ERROR_CODES)) {
      const { box } = make({ '/v1/translate': () => fault(serverCode, statuses[serverCode]) });
      const err = await rejects(box.mt.translate('Hello', 'en', 'hi'), expected);
      assert.equal(err.data.serverCode, serverCode);
      assert.equal(err.data.status, statuses[serverCode]);
      assert.equal(err.data.op, 'translate');
      assert.equal(err.data.url, URL_);
      assert.equal(err.message, `server says ${serverCode}`, 'the box’s own words are kept for the log');
    }
  });

  test('the code wins over the status; unknown codes fall back to the status', async () => {
    const codeWins = make({ '/v1/translate': () => fault('busy', 400) });
    await rejects(codeWins.box.mt.translate('Hello', 'en', 'hi'), 'busy');
    const unknown = make({ '/v1/translate': () => fault('constructor', 500) });   // must not resolve through Object.prototype
    await rejects(unknown.box.mt.translate('Hello', 'en', 'hi'), 'box-error');
  });

  test('error bodies that are not the documented shape are classified by status', async () => {
    const cases = { 413: 'too-large', 429: 'busy', 503: 'busy', 404: 'bad-response', 500: 'box-error', 502: 'box-error', 400: 'bad-request', 401: 'bad-request', 415: 'bad-request' };
    for (const [status, expected] of Object.entries(cases)) {
      const { box } = make({ '/v1/stt': () => new Response('<html>nginx</html>', { status: Number(status), headers: { 'Content-Type': 'text/html' } }) });
      const err = await rejects(box.stt.transcribe(tone(0.2, 440), 'en'), expected);
      assert.equal(err.data.status, Number(status));
      assert.equal(err.data.serverCode, '');
    }
  });

  test('answers that break the protocol are bad-response', async () => {
    const notJson = make({ '/v1/translate': () => new Response('OK', { status: 200 }) });
    assert.equal((await rejects(notJson.box.mt.translate('Hello', 'en', 'hi'), 'bad-response')).data.reason, 'json');
    const noText = make({ '/v1/translate': () => json({ translation: 'x' }) });
    assert.equal((await rejects(noText.box.mt.translate('Hello', 'en', 'hi'), 'bad-response')).data.reason, 'shape');
    const noTranscript = make({ '/v1/stt': () => json({ lang: 'en' }) });
    await rejects(noTranscript.box.stt.transcribe(tone(0.2, 440), 'en'), 'bad-response');
    const noAudio = make({ '/v1/tts': () => json({ ok: true }) });
    assert.equal((await rejects(noAudio.box.tts.synthesize('Hello', 'en'), 'bad-response')).data.reason, 'wav');
  });

  test('something that is not a box (or speaks another protocol version) is bad-response', async () => {
    for (const body of [null, [], 'box', { name: 'x' }, { protocol: '1' }, { protocol: 1.5 }]) {
      const { box } = make({ '/v1/info': () => json(body) });
      const err = await rejects(box.info(), 'bad-response');
      assert.equal(err.data.reason, 'shape', JSON.stringify(body));
    }
    const future = make({ '/v1/info': () => json({ ...INFO, protocol: 2 }) });
    const err = await rejects(future.box.info(), 'bad-response');
    assert.deepEqual({ reason: err.data.reason, protocol: err.data.protocol }, { reason: 'protocol', protocol: 2 });
    const html = make({ '/v1/info': () => new Response('<!doctype html>', { status: 200, headers: { 'Content-Type': 'text/html' } }) });
    await rejects(html.box.info(), 'bad-response');
  });

  test('a sparse capability document is tolerated and normalised', async () => {
    const { box } = make({ '/v1/info': () => json({ protocol: 1, stt: { languages: ['en', 7, ''] }, tts: { voices: [{ id: 'v1' }, { name: 'no id' }, null] } }) });
    const info = await box.info();
    assert.equal(info.name, 'l10n box');
    assert.deepEqual(info.stt, { engine: '', languages: ['en'], auto: false, streaming: false });
    assert.deepEqual(info.mt, { engine: '', languages: [], pairs: null });
    assert.deepEqual(info.tts, { engine: '', languages: [], voices: [{ id: 'v1', lang: '', name: 'v1' }], sampleRate: 22050 });
    assert.equal(info.rooms, false);
    assert.deepEqual(info.load, { busy: false, queue: 0 });
    await rejects(box.mt.translate('Hello', 'en', 'hi'), 'unsupported-language');
  });

  test('a network failure is box-unreachable and names the URL', async () => {
    const { box, calls } = make({ '/v1/info': () => { throw new TypeError('fetch failed'); } });
    const err = await rejects(box.mt.translate('Hello', 'en', 'hi'), 'box-unreachable');
    assert.deepEqual({ url: err.data.url, reason: err.data.reason, cause: err.data.cause }, { url: URL_, reason: 'network', cause: 'fetch failed' });
    assert.equal(calls.length, 1);
    assert.equal(box.stats().failures, 1);
  });

  test('no URL configured: box-unreachable (not-configured) without touching the network', async () => {
    const fake = fakeFetch({});
    const box = createBox({ baseUrl: '', fetchImpl: fake.fetchImpl });
    assert.equal(box.baseUrl, '');
    for (const attempt of [() => box.info(), () => box.stt.transcribe(tone(0.2, 440), 'en'), () => box.mt.translate('Hello', 'en', 'hi'), () => box.tts.synthesize('Hello', 'en')]) {
      const err = await rejects(attempt(), 'box-unreachable');
      assert.equal(err.data.reason, 'not-configured');
      assert.equal(err.data.url, '');
    }
    assert.equal(fake.calls.length, 0);
  });

  test('requests carry the documented methods, headers and bodies', async () => {
    const { box, calls } = make({
      '/v1/stt': () => json({ text: ' hello ', lang: 'en', ms: 12 }),
      '/v1/translate': () => json({ text: ' नमस्ते ', src: 'en', ms: 34 }),
      '/v1/tts': () => new Response(encodeWav(new Int16Array(2205), 22050), { status: 200, headers: { 'Content-Type': 'audio/wav', 'X-L10n-Ms': '56' } }),
    });
    assert.deepEqual(await box.stt.transcribe(tone(0.25, 440), 'hi'), { text: 'hello', lang: 'hi', ms: 12 });
    assert.deepEqual(await box.mt.translate('Hello', 'en', 'hi', { glossary: [{ source: 'hello', target: null }] }), { text: 'नमस्ते', detected: undefined, ms: 34 });
    await box.tts.synthesize('नमस्ते', 'hi', { voice: 'hi-f1', rate: 1.25 });

    const [info, stt, translate, tts] = calls;
    assert.equal(info.url.href, `${URL_}/v1/info`);
    assert.equal(info.init.method, 'GET');
    assert.equal(info.init.body, undefined);
    assert.equal(info.init.targetAddressSpace, undefined);

    assert.equal(stt.url.href, `${URL_}/v1/stt?lang=hi`);
    assert.equal(stt.init.method, 'POST');
    assert.deepEqual(stt.init.headers, { 'Content-Type': 'audio/wav' });
    assert.deepEqual(parseWav(stt.init.body), { format: 1, channels: 1, sampleRate: 16000, bitsPerSample: 16, dataOffset: 44, dataBytes: 8000, frames: 4000, seconds: 0.25 });

    assert.equal(translate.init.method, 'POST');
    assert.deepEqual(translate.init.headers, { 'Content-Type': 'application/json' });
    assert.deepEqual(JSON.parse(translate.init.body), { src: 'en', tgt: 'hi', glossary: [{ source: 'hello', target: null }], text: 'Hello' });

    assert.deepEqual(JSON.parse(tts.init.body), { text: 'नमस्ते', lang: 'hi', voice: 'hi-f1', rate: 1.25 });
    assert.equal(box.stats().last.tts.serverMs, 56);
    for (const call of calls) assert.ok(call.init.signal instanceof AbortSignal, 'every request can be cancelled');
  });
});

describe('timeouts and cancellation (fake fetch)', () => {
  const URL_ = 'http://box.test:8642';

  test('a box that never answers /v1/info is unreachable after the time limit', async () => {
    const fake = fakeFetch({ '/v1/info': hang });
    const box = createBox({ baseUrl: URL_, fetchImpl: fake.fetchImpl, timeouts: { ...FAST, info: 80 } });
    const started = Date.now();
    const err = await rejects(box.info(), 'box-unreachable');
    const elapsed = Date.now() - started;
    assert.equal(err.data.reason, 'timeout');
    assert.ok(elapsed >= 70 && elapsed < 1000, `took ${elapsed} ms`);
    assert.equal(fake.calls[0].init.signal.aborted, true, 'the pending request was cancelled');
  });

  test('the time limit holds even when fetch ignores the abort signal', async () => {
    const box = createBox({ baseUrl: URL_, fetchImpl: /** @type {any} */ (() => new Promise(() => {})), timeouts: { ...FAST, info: 60 } });
    const started = Date.now();
    await rejects(box.info(), 'box-unreachable');
    assert.ok(Date.now() - started < 1000);
  });

  test('a slow job on a living box is a timeout', async () => {
    const fake = fakeFetch({ '/v1/info': () => json(INFO), '/v1/translate': hang });
    const box = createBox({ baseUrl: URL_, fetchImpl: fake.fetchImpl, timeouts: FAST, page: null });
    const err = await rejects(box.mt.translate('Hello', 'en', 'hi'), 'timeout');
    assert.deepEqual(err.data, { url: URL_, op: 'translate', ms: 150 });
    assert.equal(fake.count('/v1/info'), 2, 'capabilities, then the "are you still there?" probe');
    assert.equal(fake.calls.find((call) => call.path === '/v1/translate').init.signal.aborted, true);
  });

  test('a job that times out on a box that has gone silent is box-unreachable', async () => {
    let infoCalls = 0;
    const fake = fakeFetch({ '/v1/info': (init) => (++infoCalls === 1 ? json(INFO) : hang('', init)), '/v1/stt': hang });
    const box = createBox({ baseUrl: URL_, fetchImpl: fake.fetchImpl, timeouts: FAST, page: null });
    const started = Date.now();
    const err = await rejects(box.stt.transcribe(tone(0.2, 440), 'en'), 'box-unreachable');
    assert.equal(err.data.reason, 'timeout');
    assert.ok(Date.now() - started < 2000);
  });

  test('a stalled response body is covered by the time limit too', async () => {
    const stalled = () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{"text":')); } }), { status: 200 });
    const fake = fakeFetch({ '/v1/info': () => json(INFO), '/v1/translate': stalled });
    const box = createBox({ baseUrl: URL_, fetchImpl: fake.fetchImpl, timeouts: FAST, page: null });
    await rejects(box.mt.translate('Hello', 'en', 'hi'), 'timeout');
  });

  test('per-call timeoutMs overrides the default', async () => {
    const fake = fakeFetch({ '/v1/info': () => json(INFO), '/v1/translate': hang });
    const box = createBox({ baseUrl: URL_, fetchImpl: fake.fetchImpl, timeouts: { ...FAST, translate: 60000 }, page: null });
    const started = Date.now();
    const err = await rejects(box.mt.translate('Hello', 'en', 'hi', { timeoutMs: 50 }), 'timeout');
    assert.equal(err.data.ms, 50);
    assert.ok(Date.now() - started < 2000);
  });

  test('an aborted signal rejects with an AbortError-named AppError and cancels the request', async () => {
    const fake = fakeFetch({ '/v1/info': () => json(INFO), '/v1/translate': hang });
    const box = createBox({ baseUrl: URL_, fetchImpl: fake.fetchImpl, timeouts: FAST, page: null });
    await box.info();

    const before = new AbortController();
    before.abort();
    const early = await rejects(box.mt.translate('Hello', 'en', 'hi', { signal: before.signal }), 'aborted');
    assert.equal(early.name, 'AbortError');
    assert.equal(fake.count('/v1/translate'), 0, 'nothing was sent');

    const during = new AbortController();
    const pending = box.mt.translate('Hello', 'en', 'hi', { signal: during.signal });
    await sleep(20);
    during.abort();
    const late = await rejects(pending, 'aborted');
    assert.equal(late.name, 'AbortError');
    assert.equal(fake.calls.at(-1).init.signal.aborted, true);
  });
});

describe('busy retries (fake fetch)', () => {
  const URL_ = 'http://box.test:8642';
  const busyThenOk = (busyAnswers, headers) => {
    let calls = 0;
    return () => (++calls <= busyAnswers ? fault('busy', 503, headers) : json({ text: 'ठीक है', src: 'en', ms: 1 }));
  };

  test('retries with backoff, then succeeds', async () => {
    const fake = fakeFetch({ '/v1/info': () => json(INFO), '/v1/translate': busyThenOk(2) });
    const box = createBox({ baseUrl: URL_, fetchImpl: fake.fetchImpl, retry: { busy: 2, delayMs: 20 }, page: null });
    const started = Date.now();
    assert.equal((await box.mt.translate('OK', 'en', 'hi')).text, 'ठीक है');
    const elapsed = Date.now() - started;
    assert.equal(fake.count('/v1/translate'), 3);
    assert.ok(elapsed >= 55, `20 ms + 40 ms of backoff, took ${elapsed} ms`);
    assert.equal(box.stats().retries, 2);
  });

  test('Retry-After (seconds) replaces the backoff, capped by maxDelayMs', async () => {
    const fake = fakeFetch({ '/v1/info': () => json(INFO), '/v1/translate': busyThenOk(1, { 'Retry-After': '30' }) });
    const box = createBox({ baseUrl: URL_, fetchImpl: fake.fetchImpl, retry: { busy: 1, delayMs: 5000, maxDelayMs: 40 }, page: null });
    const started = Date.now();
    await box.mt.translate('OK', 'en', 'hi');
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 35 && elapsed < 2000, `took ${elapsed} ms`);
  });

  test('gives up with busy after the configured retries and reports Retry-After', async () => {
    const fake = fakeFetch({ '/v1/info': () => json(INFO), '/v1/translate': busyThenOk(99, { 'Retry-After': '0' }) });
    const box = createBox({ baseUrl: URL_, fetchImpl: fake.fetchImpl, retry: { busy: 2, delayMs: 1 }, page: null });
    const err = await rejects(box.mt.translate('OK', 'en', 'hi'), 'busy');
    assert.equal(err.data.retryAfter, 0);
    assert.equal(fake.count('/v1/translate'), 3);
  });

  test('other errors are never retried', async () => {
    const fake = fakeFetch({ '/v1/info': () => json(INFO), '/v1/translate': () => fault('internal', 500) });
    const box = createBox({ baseUrl: URL_, fetchImpl: fake.fetchImpl, retry: { busy: 5, delayMs: 1 }, page: null });
    await rejects(box.mt.translate('OK', 'en', 'hi'), 'box-error');
    assert.equal(fake.count('/v1/translate'), 1);
  });

  test('aborting during the backoff stops the retries', async () => {
    const fake = fakeFetch({ '/v1/info': () => json(INFO), '/v1/translate': busyThenOk(99) });
    const box = createBox({ baseUrl: URL_, fetchImpl: fake.fetchImpl, retry: { busy: 5, delayMs: 10000 }, page: null });
    const control = new AbortController();
    const pending = box.mt.translate('OK', 'en', 'hi', { signal: control.signal });
    await sleep(30);
    control.abort();
    await rejects(pending, 'aborted');
    assert.equal(fake.count('/v1/translate'), 1);
  });
});

describe('browser network restrictions (fake page)', () => {
  const PAGE = { protocol: 'https:', hostname: 'l10n.example.org', origin: 'https://l10n.example.org' };
  const failing = () => fakeFetch({ '/v1/info': () => { throw new TypeError('Failed to fetch'); } });

  test('an https page declares the local target so the browser lifts the mixed-content block', async () => {
    const fake = fakeFetch({ '/v1/info': () => json(INFO), '/v1/translate': () => json({ text: 'x', src: 'en', ms: 1 }) });
    const box = createBox({ baseUrl: 'http://raspberrypi:8642', fetchImpl: fake.fetchImpl, page: PAGE, permissions: null });
    assert.equal(box.access.mixedContent, true);
    await box.mt.translate('Hello', 'en', 'hi');
    assert.deepEqual(fake.calls.map((call) => call.init.targetAddressSpace), ['local', 'local']);

    const loopback = fakeFetch({ '/v1/info': () => json(INFO) });
    await createBox({ baseUrl: 'http://localhost:8642', fetchImpl: loopback.fetchImpl, page: PAGE, permissions: null }).info();
    assert.equal(loopback.calls[0].init.targetAddressSpace, undefined, 'never declared when it is not needed');
  });

  test('a denied Local Network Access permission is reported as such', async () => {
    const asked = [];
    const permissions = { query: async (descriptor) => { asked.push(descriptor.name); return { state: 'denied' }; } };
    const box = createBox({ baseUrl: 'http://192.168.1.20:8642', fetchImpl: failing().fetchImpl, page: PAGE, permissions });
    const err = await rejects(box.info(), 'box-unreachable');
    assert.equal(err.data.reason, 'permission-denied');
    assert.deepEqual(asked, ['local-network']);

    const loop = createBox({ baseUrl: 'http://localhost:8642', fetchImpl: failing().fetchImpl, page: PAGE, permissions });
    await rejects(loop.info(), 'box-unreachable');
    assert.deepEqual(asked, ['local-network', 'loopback-network']);
  });

  test('with the permission granted (or still to be asked) the failure is the network', async () => {
    for (const state of ['granted', 'prompt']) {
      const box = createBox({ baseUrl: 'http://192.168.1.20:8642', fetchImpl: failing().fetchImpl, page: PAGE, permissions: { query: async () => ({ state }) } });
      assert.equal((await rejects(box.info(), 'box-unreachable')).data.reason, 'network');
    }
  });

  test('a browser without Local Network Access blocks an http box from an https page: mixed-content', async () => {
    const unknownName = { query: async () => { throw new TypeError("'local-network' is not a valid value for enumeration PermissionName"); } };
    const box = createBox({ baseUrl: 'http://192.168.1.20:8642', fetchImpl: failing().fetchImpl, page: PAGE, permissions: unknownName });
    assert.equal((await rejects(box.info(), 'box-unreachable')).data.reason, 'mixed-content');
    const noApi = createBox({ baseUrl: 'http://192.168.1.20:8642', fetchImpl: failing().fetchImpl, page: PAGE, permissions: null });
    assert.equal((await rejects(noApi.info(), 'box-unreachable')).data.reason, 'mixed-content');
    const sameOrigin = createBox({ baseUrl: PAGE.origin, fetchImpl: failing().fetchImpl, page: PAGE, permissions: unknownName });
    assert.equal((await rejects(sameOrigin.info(), 'box-unreachable')).data.reason, 'network');
  });

  test('boxCandidates(): the configured URL, the page itself (the box serves the app), then the defaults', () => {
    const boxPage = { protocol: 'http:', hostname: 'l10n-box.local', origin: 'http://l10n-box.local:8642' };
    assert.deepEqual(boxCandidates('192.168.1.20', PAGE), ['http://192.168.1.20:8642', 'https://l10n.example.org', 'http://localhost:8642', 'http://l10n-box.local:8642']);
    assert.deepEqual(boxCandidates('', boxPage), ['http://l10n-box.local:8642', 'http://localhost:8642'], 'duplicates collapse');
    assert.deepEqual(boxCandidates(undefined, null), ['http://localhost:8642', 'http://l10n-box.local:8642']);
    assert.deepEqual(boxCandidates(), [...DEFAULT_BOX_URLS], 'Node has no page');
  });
});

describe('discover() ordering (fake fetch)', () => {
  /** Hosts answer /v1/info after `delay` ms, as a box when `box` is true. */
  const network = (hosts) => {
    const aborted = [];
    const fetchImpl = (input, init) => new Promise((resolve, reject) => {
      const url = new URL(String(input));
      const host = hosts[url.hostname];
      if (!host) { reject(new TypeError('fetch failed')); return; }
      const timer = setTimeout(() => resolve(host.box === false ? new Response('<html>', { status: 200 }) : json({ ...INFO, name: url.hostname })), host.delay);
      init.signal.addEventListener('abort', () => { clearTimeout(timer); aborted.push(url.hostname); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); });
    });
    return { fetchImpl: /** @type {any} */ (fetchImpl), aborted };
  };
  const urls = (...hosts) => hosts.map((host) => `http://${host}:8642`);

  test('prefers the earlier candidate even when a later one answers first', async () => {
    const net = network({ 'configured.local': { delay: 60 }, 'fallback.local': { delay: 5 } });
    const started = Date.now();
    assert.equal(await discover(urls('configured.local', 'fallback.local'), { fetchImpl: net.fetchImpl, timeoutMs: 1000, graceMs: 300, page: null }), 'http://configured.local:8642');
    assert.ok(Date.now() - started < 300, 'settled as soon as the preferred one answered');
  });

  test('a dead preferred candidate does not delay the answer', async () => {
    const net = network({ 'fallback.local': { delay: 20 } });
    const started = Date.now();
    assert.equal(await discover(urls('dead.local', 'fallback.local'), { fetchImpl: net.fetchImpl, timeoutMs: 1000, graceMs: 800, page: null }), 'http://fallback.local:8642');
    assert.ok(Date.now() - started < 400, 'no need to wait for the grace period: the preferred one already failed');
  });

  test('a slow preferred candidate loses after the grace period, and its probe is cancelled', async () => {
    const net = network({ 'slow.local': { delay: 2000 }, 'fallback.local': { delay: 5 } });
    const started = Date.now();
    assert.equal(await discover(urls('slow.local', 'fallback.local'), { fetchImpl: net.fetchImpl, timeoutMs: 3000, graceMs: 60, page: null }), 'http://fallback.local:8642');
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 50 && elapsed < 1000, `took ${elapsed} ms`);
    assert.deepEqual(net.aborted, ['slow.local']);
  });

  test('unanswered probes time out; nothing found is null', async () => {
    const net = network({ 'silent.local': { delay: 60000 }, 'printer.local': { delay: 5, box: false } });
    const started = Date.now();
    assert.equal(await discover(urls('silent.local', 'printer.local', 'dead.local'), { fetchImpl: net.fetchImpl, timeoutMs: 80, page: null }), null);
    assert.ok(Date.now() - started < 1500);
  });

  test('the same address is probed once', async () => {
    const seen = [];
    const fetchImpl = async (input) => { seen.push(String(input)); return json(INFO); };
    assert.equal(await discover(['box.local', 'http://box.local:8642/', 'HTTP://BOX.local:8642'], { fetchImpl: /** @type {any} */ (fetchImpl), page: null }), 'http://box.local:8642');
    assert.deepEqual(seen, ['http://box.local:8642/v1/info']);
  });
});
