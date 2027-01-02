#!/usr/bin/env node
/**
 * Mock of the l10n engine box: a deterministic, protocol-faithful implementation of the Local Engine Protocol v1
 * (docs/ENGINE-PROTOCOL.md) for tests and for UI work without a Raspberry Pi. No models: every answer is derived
 * from the request, so tests can predict it exactly.
 *
 *   node test/e2e/mocks/mock-box.mjs [--port 8642] [--host 127.0.0.1] [--root web] [--latency 0] [--quiet]
 *
 *   import { start } from './mocks/mock-box.mjs';
 *   const box = await start({ port: 0 });      // → { url, wsUrl, port, close(), stats(), reset(), set(), inject(), publish() }
 *
 * What each endpoint answers
 *   GET  /v1/info                  the capability document (languages and flags are options of start()).
 *   POST /v1/stt?lang=<code|auto>  { text, lang, ms }. WAV (audio/wav) or raw PCM16 (application/octet-stream, ?rate=).
 *                                  text = '<"mock transcript" in that language> <duration> ms'; digital silence → ''.
 *                                  auto: a tone of 600 Hz or more is "heard" as Hindi, anything else as English.
 *   POST /v1/translate             { text: '[<tgt>] ' + text, src, ms }. Glossary entries with a target replace their
 *                                  source term, entries with target null are kept verbatim (reported in stats()).
 *                                  src 'auto' is detected from the script (Devanagari → hi, Latin → en, …).
 *   POST /v1/tts                   audio/wav, mono PCM16 at tts.sampleRate: a tone whose length grows with the text
 *                                  (60 ms per grapheme, divided by rate) and whose pitch depends on the voice.
 *   WS   /v1/rooms/<code>          the rooms hub: relays host → guests and guests → host, adds `tr` to final segments
 *                                  for guests in another language, answers pings when no host is connected.
 *   POST /v1/rooms/<code>/speak    hub-side microphone: transcribes like /v1/stt and publishes a final segment.
 *   WS   /v1/stream                partial / final / translation events (+ audio when speak=1) from an energy VAD.
 *   GET  /                         the static app from --root, or a one-line landing page.
 *
 * Where the protocol document is silent, this mock makes the following choices (additive; a client must not need them):
 *   - hub: frames relayed to the host carry `from: <guest id>`; a host frame with `to: <guest id>` goes to that guest
 *     only; a guest that disconnects without `bye` is reported to the host as `{t:'bye', from}`; guests already in the
 *     room are replayed to a host that connects later; `join` is answered with a hub `hello` when no host is
 *     connected; a second host is refused (close 4409, reason "room_taken").
 *   - WebSocket errors are close frames: code 4000 + the HTTP status, reason = the machine code
 *     (4400 "bad_request", 4400 "unsupported_language", …) so that browsers can read them.
 *   - status codes: bad_request 400, unsupported_language 400, too_large 413, busy 503 (+ Retry-After),
 *     model_not_loaded 503, internal 500; unknown paths 404 and wrong methods 405 with code bad_request.
 */
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

export const PROTOCOL = 1;
export const DEFAULT_PORT = 8642;

const DEFAULTS = {
  name: 'l10n-box-mock',
  version: '0.1.0',
  sttLanguages: ['en', 'hi', 'bn', 'ta', 'te', 'mr', 'gu', 'kn', 'ml', 'pa', 'ur', 'ar', 'es', 'fr', 'de', 'pt', 'ja', 'zh-Hans'],
  mtLanguages: ['en', 'hi', 'bn', 'ta', 'te', 'mr', 'gu', 'kn', 'ml', 'pa', 'ur', 'ar', 'es', 'fr', 'de', 'pt', 'ru', 'ja', 'ko', 'zh-Hans'],
  ttsLanguages: ['en', 'hi', 'ta'],
  voices: [
    { id: 'en-f1', lang: 'en', name: 'Mock English (female)' },
    { id: 'en-m1', lang: 'en', name: 'Mock English (male)' },
    { id: 'hi-f1', lang: 'hi', name: 'Mock Hindi (female)' },
    { id: 'ta-f1', lang: 'ta', name: 'Mock Tamil (female)' },
  ],
  pairs: null,             // null = any pair; or ['en>hi', 'hi>en']
  auto: true,              // stt.auto
  streaming: true,         // stt.streaming (WS /v1/stream)
  rooms: true,
  sampleRate: 22050,       // tts.sampleRate
  busy: false,             // load.busy
  queue: 0,                // load.queue
  latencyMs: 0,            // artificial delay before every HTTP answer
  maxSttSeconds: 30,
  maxTextChars: 5000,
  maxBodyBytes: 8 * 1024 * 1024,
  root: '',                // directory served at / (the app), '' = landing page only
  quiet: true,
};

const STATUS = { bad_request: 400, unsupported_language: 400, model_not_loaded: 503, busy: 503, too_large: 413, internal: 500 };

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Expose-Headers': 'X-L10n-Ms',
};
const PREFLIGHT = {
  ...CORS,
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type',
  'Access-Control-Allow-Private-Network': 'true',
  'Access-Control-Max-Age': '600',
};

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.wasm': 'application/wasm', '.wav': 'audio/wav',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};

/** "mock transcript" in the language's own script, so downstream code sees realistic text. */
const PHRASES = {
  en: 'mock transcript', hi: 'नकली प्रतिलेख', ur: 'نقلی متن', ar: 'نص تجريبي', bn: 'নমুনা পাঠ্য', ta: 'மாதிரி உரை',
  es: 'transcripción simulada', fr: 'transcription simulée', de: 'simuliertes Transkript', ja: '模擬文字起こし', 'zh-Hans': '模拟转写',
};

/** Script → language used by `src: "auto"`. Order breaks ties. */
const SCRIPTS = [
  ['Devanagari', 'hi'], ['Bengali', 'bn'], ['Gurmukhi', 'pa'], ['Gujarati', 'gu'], ['Tamil', 'ta'], ['Telugu', 'te'],
  ['Kannada', 'kn'], ['Malayalam', 'ml'], ['Arabic', 'ar'], ['Cyrillic', 'ru'], ['Hangul', 'ko'], ['Hiragana', 'ja'],
  ['Katakana', 'ja'], ['Han', 'zh-Hans'], ['Latin', 'en'],
].map(([script, lang]) => ({ lang, script, re: new RegExp(`\\p{Script=${script}}`, 'gu') }));
const URDU_LETTERS = /[ٹڈڑںےھکگپچژی]/u;
const NO_SPACE_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const WORD_CHAR = /[\p{L}\p{N}\p{M}_]/u;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

class HttpError extends Error {
  /** @param {keyof typeof STATUS} code @param {string} message @param {number} [status] @param {Record<string,string>} [headers] */
  constructor(code, message, status, headers) {
    super(message);
    this.code = code;
    this.status = status || STATUS[code] || 500;
    this.headers = headers || {};
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Audio helpers
// ---------------------------------------------------------------------------------------------------------------

/**
 * Locate the PCM data of a WAV file.
 * @param {Buffer} buf
 * @returns {{format:number, channels:number, sampleRate:number, bits:number, offset:number, bytes:number}}
 */
export function parseWav(buf) {
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') {
    throw new HttpError('bad_request', 'body is not a RIFF/WAVE file');
  }
  let fmt = null;
  let data = null;
  let pos = 12;
  while (pos + 8 <= buf.length && !data) {
    const id = buf.toString('latin1', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === 'fmt ' && body + 16 <= buf.length) {
      let format = buf.readUInt16LE(body);
      if (format === 0xfffe && size >= 26) format = buf.readUInt16LE(body + 24);   // WAVE_FORMAT_EXTENSIBLE
      fmt = { format, channels: buf.readUInt16LE(body + 2), sampleRate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
    } else if (id === 'data') {
      const available = buf.length - body;
      data = { offset: body, bytes: size === 0 || size === 0xffffffff || size > available ? available : size };
    }
    pos = body + size + (size % 2);
  }
  if (!fmt || !data) throw new HttpError('bad_request', 'WAV file has no fmt/data chunk');
  return { ...fmt, ...data };
}

/** @param {Buffer} buf @param {number} offset @param {number} bytes @returns {Int16Array} little-endian PCM16 */
function pcm16(buf, offset, bytes) {
  const count = bytes >> 1;
  const out = new Int16Array(count);
  for (let i = 0; i < count; i++) out[i] = buf.readInt16LE(offset + i * 2);
  return out;
}

/** @param {Int16Array} samples @param {number} rate */
function analyse(samples, rate) {
  let peak = 0;
  let sum = 0;
  let crossings = 0;
  for (let i = 0; i < samples.length; i++) {
    const value = samples[i];
    const abs = value < 0 ? -value : value;
    if (abs > peak) peak = abs;
    sum += value * value;
    if (i > 0 && (samples[i - 1] < 0) !== (value < 0)) crossings++;
  }
  return {
    peak: peak / 32768,
    rms: samples.length ? Math.sqrt(sum / samples.length) / 32768 : 0,
    hz: samples.length ? (crossings * rate) / (2 * samples.length) : 0,
    ms: Math.round((samples.length / rate) * 1000),
  };
}

/** @param {number} count samples @param {number} rate @param {number} hz @returns {Int16Array} a tone with 10 ms fades */
function tone(count, rate, hz, gain = 0.25) {
  const out = new Int16Array(count);
  const fade = Math.max(1, Math.min(Math.round(rate * 0.01), count >> 1));
  for (let i = 0; i < count; i++) {
    const envelope = Math.min(1, i / fade, (count - 1 - i) / fade);
    out[i] = Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * gain * envelope * 32767);
  }
  return out;
}

/** @param {Int16Array} samples @param {number} rate @returns {Buffer} mono 16-bit PCM WAV */
export function wavFile(samples, rate) {
  const buf = Buffer.alloc(44 + samples.length * 2);
  buf.write('RIFF', 0, 'latin1'); buf.writeUInt32LE(36 + samples.length * 2, 4); buf.write('WAVE', 8, 'latin1');
  buf.write('fmt ', 12, 'latin1'); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'latin1'); buf.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) buf.writeInt16LE(samples[i], 44 + i * 2);
  return buf;
}

// ---------------------------------------------------------------------------------------------------------------
// The "engines"
// ---------------------------------------------------------------------------------------------------------------

/** @param {string} lang @param {number} ms */
const transcript = (lang, ms) => `${PHRASES[lang] || PHRASES.en} ${ms} ms`;

/** @param {string} text @param {string[]} languages @returns {string} language guessed from the dominant script */
export function detectLanguage(text, languages) {
  let best = null;
  let bestCount = 0;
  for (const entry of SCRIPTS) {
    const count = (text.match(entry.re) || []).length;
    if (count > bestCount) { best = entry; bestCount = count; }
  }
  let lang = best ? best.lang : 'en';
  if (best?.script === 'Han' && /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) lang = 'ja';
  if (best?.script === 'Arabic' && URDU_LETTERS.test(text)) lang = 'ur';
  if (languages.includes(lang)) return lang;
  return languages.includes('en') ? 'en' : languages[0] || lang;
}

/**
 * Apply a glossary to the (untranslated) text the way a real engine's placeholder pass would.
 * @param {string} text @param {{source:string, target:string|null}[]} glossary
 * @returns {{text:string, kept:string[], replaced:{source:string, target:string}[]}}
 */
export function applyGlossary(text, glossary) {
  const kept = [];
  const replaced = [];
  const terms = glossary
    .map((term) => ({ source: term.source.normalize('NFC'), target: term.target == null ? null : String(term.target) }))
    .filter((term) => term.source.trim())
    .sort((a, b) => b.source.length - a.source.length);
  if (!terms.length) return { text, kept, replaced };
  const pattern = terms.map((term) => {
    const chars = Array.from(term.source);
    const bounded = !NO_SPACE_SCRIPT.test(term.source);
    const before = bounded && WORD_CHAR.test(chars[0]) ? '(?<![\\p{L}\\p{N}\\p{M}_])' : '';
    const after = bounded && WORD_CHAR.test(chars[chars.length - 1]) ? '(?![\\p{L}\\p{N}\\p{M}_])' : '';
    return `(${before}${escapeRegExp(term.source)}${after})`;
  }).join('|');
  const out = text.normalize('NFC').replace(new RegExp(pattern, 'giu'), (match, ...groups) => {
    const term = terms[groups.findIndex((group) => group !== undefined)];
    if (term.target === null) { kept.push(match); return match; }
    replaced.push({ source: match, target: term.target });
    return term.target;
  });
  return { text: out, kept, replaced };
}

// ---------------------------------------------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------------------------------------------

/**
 * Start a mock box.
 * @param {Partial<typeof DEFAULTS> & {port?: number, host?: string}} [options]  port 0 picks a free port
 * @returns {Promise<{
 *   url: string, wsUrl: string, port: number, server: import('node:http').Server,
 *   close: () => Promise<void>,
 *   stats: () => any,
 *   reset: () => void,
 *   set: (patch: Partial<typeof DEFAULTS>) => void,
 *   inject: (endpoint: 'info'|'stt'|'translate'|'tts'|'speak', fault?: {code?: string, status?: number, times?: number, retryAfter?: number, hang?: boolean, body?: string, contentType?: string}) => void,
 *   publish: (code: string, segment: {text: string, lang: string, final?: boolean}) => any,
 * }>}
 */
export async function start(options = {}) {
  const { port = DEFAULT_PORT, host = '127.0.0.1', ...overrides } = options;
  const config = { ...DEFAULTS, ...overrides };
  const root = config.root ? resolve(config.root) : '';
  const log = (...args) => { if (!config.quiet) console.log('[mock-box]', ...args); };

  /** @type {Map<string, any>} */
  const rooms = new Map();
  /** @type {Set<import('ws').WebSocket>} */
  const sockets = new Set();
  /** @type {Set<import('node:http').ServerResponse>} */
  const hanging = new Set();
  /** @type {Map<string, any[]>} */
  const faults = new Map();
  let counters;
  const reset = () => {
    counters = {
      requests: { total: 0, preflight: 0, info: 0, stt: 0, translate: 0, tts: 0, speak: 0, static: 0, other: 0 },
      errors: {},
      last: { stt: null, translate: null, tts: null, speak: null },
      streams: { opened: 0, closed: 0, frames: 0, bytes: 0, utterances: 0, ended: 0 },
      hub: { connections: 0, relayed: 0, translated: 0, published: 0, pings: 0 },
    };
  };
  reset();

  const info = () => ({
    name: config.name, version: config.version, protocol: PROTOCOL,
    stt: { engine: 'mock-stt', languages: [...config.sttLanguages], auto: config.auto, streaming: config.streaming },
    mt: { engine: 'mock-mt', languages: [...config.mtLanguages], pairs: config.pairs ? [...config.pairs] : null },
    tts: { engine: 'mock-tts', languages: [...config.ttsLanguages], voices: config.voices.map((voice) => ({ ...voice })), sampleRate: config.sampleRate },
    rooms: config.rooms,
    load: { busy: config.busy, queue: config.queue },
  });

  // ---- engines ------------------------------------------------------------------------------------------------

  /** @param {Buffer} body @param {string} contentType @param {URLSearchParams} params */
  function decodeAudio(body, contentType, params) {
    const type = contentType.split(';')[0].trim().toLowerCase();
    let samples;
    let rate;
    if (type === 'audio/wav' || type === 'audio/x-wav' || type === 'audio/wave' || type === 'audio/vnd.wave') {
      const wav = parseWav(body);
      if (wav.format !== 1 || wav.bits !== 16) throw new HttpError('bad_request', 'WAV must be 16-bit PCM');
      if (wav.channels !== 1) throw new HttpError('bad_request', 'WAV must be mono');
      if (wav.bytes % 2) throw new HttpError('bad_request', 'WAV data has an odd number of bytes');
      samples = pcm16(body, wav.offset, wav.bytes);
      rate = wav.sampleRate;
    } else if (type === 'application/octet-stream') {
      rate = params.has('rate') ? Number(params.get('rate')) : 16000;
      if (body.length % 2) throw new HttpError('bad_request', 'raw PCM16 has an odd number of bytes');
      samples = pcm16(body, 0, body.length);
    } else {
      throw new HttpError('bad_request', `unsupported Content-Type "${type || '(none)'}": send audio/wav or application/octet-stream`, 415);
    }
    if (!Number.isFinite(rate) || rate < 8000 || rate > 48000) throw new HttpError('bad_request', 'sample rate must be 8000–48000 Hz');
    if (samples.length / rate > config.maxSttSeconds) {
      throw new HttpError('too_large', `audio is longer than ${config.maxSttSeconds} s`);
    }
    return { samples, rate, type };
  }

  /** @param {string|null} requested @returns {string} validated `lang` parameter of the STT endpoints */
  function sttLanguage(requested) {
    const lang = requested || 'auto';
    if (lang === 'auto') {
      if (!config.auto) throw new HttpError('unsupported_language', 'this box cannot detect the spoken language; pass lang');
      return lang;
    }
    if (!config.sttLanguages.includes(lang)) throw new HttpError('unsupported_language', `speech recognition has no model for "${lang}"`);
    return lang;
  }

  /** @param {Int16Array} samples @param {number} rate @param {string} lang validated code or 'auto' */
  function recognise(samples, rate, lang) {
    const audio = analyse(samples, rate);
    let detected = lang;
    if (lang === 'auto') {
      const guess = audio.hz >= 600 ? 'hi' : 'en';
      detected = config.sttLanguages.includes(guess) ? guess : config.sttLanguages[0] || 'en';
    }
    const silent = audio.peak < 0.002 || samples.length === 0;
    return { text: silent ? '' : transcript(detected, audio.ms), lang: detected, audio };
  }

  /** @param {string} src @param {string} tgt */
  function checkPair(src, tgt) {
    if (!config.mtLanguages.includes(tgt)) throw new HttpError('unsupported_language', `translation has no model for "${tgt}"`);
    if (src !== 'auto' && !config.mtLanguages.includes(src)) throw new HttpError('unsupported_language', `translation has no model for "${src}"`);
    if (src !== 'auto' && config.pairs && !config.pairs.includes(`${src}>${tgt}`)) {
      throw new HttpError('unsupported_language', `translation pair ${src}>${tgt} is not available`);
    }
  }

  /** @param {string} text @param {string} tgt */
  const translated = (text, tgt) => `[${tgt}] ${text}`;

  /** @param {string} text @param {string} lang @param {string} [voiceId] @param {number} [rate] */
  function synthesise(text, lang, voiceId, rate = 1) {
    const voice = voiceId ? config.voices.find((item) => item.id === voiceId) : config.voices.find((item) => item.lang === lang);
    const count = [...graphemes.segment(text)].length;
    const seconds = Math.min(12, Math.max(0.25, count * 0.06)) / rate;
    const index = Math.max(0, config.voices.indexOf(voice));
    const hz = 330 + index * 55;
    return { samples: tone(Math.max(1, Math.round(seconds * config.sampleRate)), config.sampleRate, hz), seconds, voice: voice?.id || null, hz };
  }

  // ---- rooms hub ----------------------------------------------------------------------------------------------

  function getRoom(code) {
    let room = rooms.get(code);
    if (!room) {
      room = { code, createdAt: Date.now(), host: null, hostLang: '', guests: new Map(), hello: null, nextGuest: 1, seq: 0, lastLang: '' };
      rooms.set(code, room);
    }
    return room;
  }

  const send = (ws, message) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(message)); };

  /** Deliver a host-side message to one guest, translating final segments into the guest's language. */
  function deliver(room, guest, message) {
    let out = message;
    if (message.t === 'seg' && message.final === true && typeof message.text === 'string' && !message.tr) {
      const from = message.lang || room.hostLang || room.hello?.room?.lang || '';
      const to = guest.lang;
      if (to && from && to !== from && config.mtLanguages.includes(to) && message.text.trim()) {
        out = { ...message, tr: { lang: to, text: translated(message.text, to) } };
        counters.hub.translated++;
      }
    }
    send(guest.ws, out);
  }

  /** @param {any} room @param {any} message a host → guest frame */
  function broadcast(room, message) {
    if (message.t === 'seg' && message.lang) room.lastLang = message.lang;
    if (typeof message.to === 'string') {
      const { to, ...rest } = message;
      const guest = room.guests.get(to);
      if (guest) deliver(room, guest, rest);
      return;
    }
    for (const guest of room.guests.values()) deliver(room, guest, message);
    counters.hub.relayed++;
  }

  /** Publish a segment from the hub itself (hub-side microphone, or tests). */
  function publish(code, segment) {
    const room = getRoom(code);
    room.seq += 1;
    const message = { t: 'seg', id: `h${room.seq}`, seq: room.seq, lang: segment.lang, text: segment.text, final: segment.final !== false, ts: Date.now() };
    broadcast(room, message);
    counters.hub.published++;
    return { id: message.id, seq: message.seq, listeners: room.guests.size };
  }

  /** Room info for guests that join while no host is connected. */
  const hubHello = (room) => ({
    t: 'hello', v: 1, hub: true,
    room: room.hello?.room || { name: room.code, lang: room.lastLang || room.hostLang || '', startedAt: room.createdAt },
  });

  function releaseRoom(room) {
    if (!room.host && room.guests.size === 0) rooms.delete(room.code);
  }

  /** @param {import('ws').WebSocket} ws @param {string} code @param {URLSearchParams} params */
  function onRoomSocket(ws, code, params) {
    const role = params.get('role');
    const lang = params.get('lang') || '';
    counters.hub.connections++;
    if (role !== 'host' && role !== 'guest') { ws.close(4400, 'bad_request'); return; }
    const room = getRoom(code);

    const parse = (data, isBinary) => {
      if (isBinary) return null;
      try {
        const message = JSON.parse(data.toString('utf8'));
        return message && typeof message === 'object' && typeof message.t === 'string' ? message : null;
      } catch { return null; }
    };

    if (role === 'host') {
      if (room.host) { ws.close(4409, 'room_taken'); releaseRoom(room); return; }
      room.host = ws;
      room.hostLang = lang;
      log(`room ${code}: host connected (${lang || 'no lang'}), ${room.guests.size} guest(s) waiting`);
      for (const guest of room.guests.values()) {
        if (guest.joined) send(ws, { t: 'join', v: 1, lang: guest.lang, ...(guest.name ? { name: guest.name } : {}), from: guest.id });
      }
      ws.on('message', (data, isBinary) => {
        const message = parse(data, isBinary);
        if (!message) return;
        if (message.t === 'hello') room.hello = { t: 'hello', v: message.v ?? 1, room: message.room };
        broadcast(room, message);
      });
      ws.on('close', () => {
        if (room.host === ws) room.host = null;
        log(`room ${code}: host left`);
        releaseRoom(room);
      });
      return;
    }

    const guest = { id: `g${room.nextGuest++}`, ws, lang, name: '', joined: false, left: false };
    room.guests.set(guest.id, guest);
    log(`room ${code}: guest ${guest.id} connected (${lang || 'no lang'})`);
    ws.on('message', (data, isBinary) => {
      const message = parse(data, isBinary);
      if (!message) return;
      if (message.t === 'join') {
        guest.joined = true;
        if (typeof message.lang === 'string' && message.lang) guest.lang = message.lang;
        if (typeof message.name === 'string') guest.name = message.name;
        if (!room.host) send(ws, hubHello(room));
      } else if (message.t === 'lang') {
        if (typeof message.lang === 'string' && message.lang) guest.lang = message.lang;
      } else if (message.t === 'ping') {
        counters.hub.pings++;
        if (!room.host) { send(ws, { t: 'pong', ts: message.ts }); return; }
      } else if (message.t === 'bye') {
        guest.left = true;
      }
      send(room.host, { ...message, from: guest.id });
    });
    ws.on('close', () => {
      room.guests.delete(guest.id);
      if (!guest.left) send(room.host, { t: 'bye', from: guest.id });
      log(`room ${code}: guest ${guest.id} left`);
      releaseRoom(room);
    });
  }

  // ---- streaming pipeline ---------------------------------------------------------------------------------------

  /** @param {import('ws').WebSocket} ws @param {URLSearchParams} params */
  function onStreamSocket(ws, params) {
    const src = params.get('src') || 'auto';
    const tgt = params.get('tgt') || '';
    const speak = params.get('speak') === '1';
    counters.streams.opened++;
    ws.on('close', () => { counters.streams.closed++; });

    if (src === 'auto' ? !config.auto : !config.sttLanguages.includes(src)) { ws.close(4400, 'unsupported_language'); return; }
    if (!tgt) { ws.close(4400, 'bad_request'); return; }
    if (!config.mtLanguages.includes(tgt) || (speak && !config.ttsLanguages.includes(tgt))) { ws.close(4400, 'unsupported_language'); return; }

    const RATE = 16000;
    const THRESHOLD = 0.01;
    const PAUSE_MS = 300;
    const PARTIAL_MS = 500;
    const MAX_MS = 10000;
    let clock = 0;                 // ms of audio received
    let utterance = null;          // { t0, t1, chunks: Int16Array[], nextPartial }
    let count = 0;
    log(`stream: ${src} → ${tgt}${speak ? ' +speech' : ''}`);

    const finish = () => {
      if (!utterance) return;
      const { t0, t1, chunks } = utterance;
      utterance = null;
      const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
      const samples = new Int16Array(total);
      let offset = 0;
      for (const chunk of chunks) { samples.set(chunk, offset); offset += chunk.length; }
      const heard = recognise(samples, RATE, src);
      const id = `u${++count}`;
      counters.streams.utterances++;
      const text = transcript(heard.lang, t1 - t0);
      send(ws, { type: 'final', id, text, lang: heard.lang, t0, t1 });
      send(ws, { type: 'translation', id, text: translated(text, tgt), lang: tgt, ms: config.latencyMs });
      if (speak && ws.readyState === 1) {
        const speech = synthesise(text, tgt);
        send(ws, { type: 'audio', id, rate: config.sampleRate });
        const frame = Math.round(config.sampleRate / 10);
        for (let i = 0; i < speech.samples.length; i += frame) {
          const part = speech.samples.subarray(i, i + frame);
          ws.send(Buffer.from(part.buffer, part.byteOffset, part.byteLength), { binary: true });
        }
        send(ws, { type: 'audio-end', id });
      }
    };

    ws.on('message', (data, isBinary) => {
      if (!isBinary) {
        let message = null;
        try { message = JSON.parse(data.toString('utf8')); } catch { /* not a control message */ }
        if (message?.type === 'end') {
          counters.streams.ended++;
          finish();
          ws.close(1000, 'end');
        }
        return;
      }
      const buf = /** @type {Buffer} */ (data);
      if (buf.length % 2) { ws.close(4400, 'bad_request'); return; }
      counters.streams.frames++;
      counters.streams.bytes += buf.length;
      const samples = pcm16(buf, 0, buf.length);
      const ms = (samples.length / RATE) * 1000;
      const start = clock;
      clock += ms;
      const loud = analyse(samples, RATE).rms >= THRESHOLD;
      if (loud) {
        if (!utterance) utterance = { t0: Math.round(start), t1: Math.round(clock), chunks: [], nextPartial: PARTIAL_MS, quiet: 0 };
        utterance.chunks.push(samples);
        utterance.t1 = Math.round(clock);
        utterance.quiet = 0;
        const heard = utterance.t1 - utterance.t0;
        if (heard >= utterance.nextPartial) {
          utterance.nextPartial += PARTIAL_MS;
          send(ws, { type: 'partial', text: `mock partial ${heard} ms` });
        }
        if (heard >= MAX_MS) finish();
      } else if (utterance) {
        utterance.quiet += ms;
        if (utterance.quiet >= PAUSE_MS) finish();
      }
    });
  }

  // ---- HTTP ---------------------------------------------------------------------------------------------------

  /** @param {import('node:http').IncomingMessage} req @param {number} limit */
  function readBody(req, limit) {
    return new Promise((done, fail) => {
      const chunks = [];
      let size = 0;
      let over = false;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > limit) { over = true; chunks.length = 0; return; }   // keep draining so the client can read the answer
        chunks.push(chunk);
      });
      req.on('end', () => (over ? fail(new HttpError('too_large', `request body is larger than ${limit} bytes`)) : done(Buffer.concat(chunks))));
      req.on('error', fail);
    });
  }

  /** @param {import('node:http').IncomingMessage} req */
  async function readJson(req) {
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const body = await readBody(req, 1024 * 1024);
    if (type !== 'application/json') throw new HttpError('bad_request', 'expected Content-Type: application/json', 415);
    let value;
    try { value = JSON.parse(body.toString('utf8')); } catch { throw new HttpError('bad_request', 'body is not valid JSON'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError('bad_request', 'body must be a JSON object');
    return value;
  }

  const sendJson = (res, status, body, headers = {}) => {
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    res.writeHead(status, { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': payload.length, 'Cache-Control': 'no-store', ...headers });
    res.end(payload);
  };

  const sendError = (res, err) => {
    const code = err instanceof HttpError ? err.code : 'internal';
    const status = err instanceof HttpError ? err.status : 500;
    counters.errors[code] = (counters.errors[code] || 0) + 1;
    if (!(err instanceof HttpError)) console.error('[mock-box] internal error', err);
    sendJson(res, status, { error: { code, message: err.message || code } }, err instanceof HttpError ? err.headers : {});
  };

  /** Apply a queued fault for this endpoint. @returns {boolean} true when the request was answered (or left hanging) */
  function faulted(endpoint, res) {
    const queue = faults.get(endpoint);
    if (!queue?.length) return false;
    const fault = queue[0];
    if (--fault.times <= 0) queue.shift();
    if (fault.hang) { hanging.add(res); res.on('close', () => hanging.delete(res)); return true; }
    if (fault.body !== undefined) {
      res.writeHead(fault.status || 200, { ...CORS, 'Content-Type': fault.contentType || 'text/plain' });
      res.end(fault.body);
      return true;
    }
    const code = fault.code || 'busy';
    const headers = fault.retryAfter !== undefined ? { 'Retry-After': String(fault.retryAfter) } : {};
    sendError(res, new HttpError(code, `injected ${code}`, fault.status, headers));
    return true;
  }

  async function handleStt(req, res, url, speakCode) {
    const started = performance.now();
    const lang = sttLanguage(url.searchParams.get('lang'));
    const body = await readBody(req, config.maxBodyBytes);
    const { samples, rate, type } = decodeAudio(body, String(req.headers['content-type'] || ''), url.searchParams);
    const heard = recognise(samples, rate, lang);
    const record = { lang, detected: heard.lang, rate, samples: samples.length, ms: heard.audio.ms, hz: Math.round(heard.audio.hz), contentType: type, text: heard.text };
    const ms = Math.round(performance.now() - started) + config.latencyMs;
    if (speakCode === undefined) {
      counters.last.stt = record;
      sendJson(res, 200, { text: heard.text, lang: heard.lang, ms });
      return;
    }
    const published = heard.text ? publish(speakCode, { text: heard.text, lang: heard.lang, final: true }) : null;
    counters.last.speak = { ...record, room: speakCode, published };
    sendJson(res, 200, { text: heard.text, lang: heard.lang, ms, ...(published || { listeners: getRoom(speakCode).guests.size }) });
    releaseRoom(getRoom(speakCode));
  }

  async function handleTranslate(req, res) {
    const started = performance.now();
    const body = await readJson(req);
    const { text, src, tgt } = body;
    if (typeof text !== 'string') throw new HttpError('bad_request', '"text" must be a string');
    if (typeof src !== 'string' || !src) throw new HttpError('bad_request', '"src" must be a language code or "auto"');
    if (typeof tgt !== 'string' || !tgt || tgt === 'auto') throw new HttpError('bad_request', '"tgt" must be a language code');
    if (Array.from(text).length > config.maxTextChars) throw new HttpError('too_large', `text is longer than ${config.maxTextChars} characters`);
    let glossary = [];
    if (body.glossary !== undefined && body.glossary !== null) {
      if (!Array.isArray(body.glossary) || body.glossary.some((term) => !term || typeof term.source !== 'string' || !(term.target === null || typeof term.target === 'string'))) {
        throw new HttpError('bad_request', '"glossary" must be an array of { source: string, target: string | null }');
      }
      glossary = body.glossary;
    }
    checkPair(src, tgt);
    const detected = src === 'auto' ? detectLanguage(text, config.mtLanguages) : src;
    const applied = applyGlossary(text, glossary);
    counters.last.translate = { text, src, tgt, detected, glossary: { terms: glossary.length, kept: applied.kept, replaced: applied.replaced } };
    const out = text.trim() ? translated(applied.text, tgt) : '';
    sendJson(res, 200, { text: out, src: detected, ms: Math.round(performance.now() - started) + config.latencyMs });
  }

  async function handleTts(req, res) {
    const started = performance.now();
    const body = await readJson(req);
    const { text, lang, voice } = body;
    const rate = body.rate === undefined || body.rate === null ? 1 : body.rate;
    if (typeof text !== 'string' || !text.trim()) throw new HttpError('bad_request', '"text" must be a non-empty string');
    if (typeof lang !== 'string' || !lang) throw new HttpError('bad_request', '"lang" must be a language code');
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0.25 || rate > 4) throw new HttpError('bad_request', '"rate" must be a number between 0.25 and 4');
    if (Array.from(text).length > config.maxTextChars) throw new HttpError('too_large', `text is longer than ${config.maxTextChars} characters`);
    if (!config.ttsLanguages.includes(lang)) throw new HttpError('unsupported_language', `speech synthesis has no voice for "${lang}"`);
    if (voice !== undefined && voice !== null) {
      const known = typeof voice === 'string' && config.voices.find((item) => item.id === voice);
      if (!known) throw new HttpError('bad_request', `unknown voice "${voice}"`);
      if (known.lang !== lang) throw new HttpError('bad_request', `voice "${voice}" does not speak "${lang}"`);
    }
    const speech = synthesise(text, lang, voice || undefined, rate);
    const wav = wavFile(speech.samples, config.sampleRate);
    counters.last.tts = { text, lang, voice: speech.voice, rate, seconds: speech.seconds, hz: speech.hz, bytes: wav.length };
    res.writeHead(200, {
      ...CORS, 'Content-Type': 'audio/wav', 'Content-Length': wav.length, 'Cache-Control': 'no-store',
      'X-L10n-Ms': String(Math.round(performance.now() - started) + config.latencyMs),
    });
    res.end(wav);
  }

  async function handleStatic(req, res, url) {
    counters.requests.static++;
    if (!root) {
      if (url.pathname !== '/' && url.pathname !== '/index.html') { res.writeHead(404, { ...CORS, 'Content-Type': 'text/plain; charset=utf-8' }).end('not found'); return; }
      const page = `<!doctype html><meta charset="utf-8"><title>${config.name}</title><p>${config.name} ${config.version} — Local Engine Protocol v${PROTOCOL}. Start with <code>--root web</code> to serve the app here.</p>`;
      res.writeHead(200, { ...CORS, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(req.method === 'HEAD' ? undefined : page);
      return;
    }
    let path;
    try { path = normalize(decodeURIComponent(url.pathname)); } catch { path = '/'; }
    if (path.endsWith(sep) || path === '/') path = join(path, 'index.html');
    let file = join(root, path);
    if (file !== root && !file.startsWith(root + sep)) { res.writeHead(403, CORS).end('forbidden'); return; }
    let found = await stat(file).catch(() => null);
    if (found?.isDirectory()) { file = join(file, 'index.html'); found = await stat(file).catch(() => null); }
    if (!found) { res.writeHead(404, { ...CORS, 'Content-Type': 'text/plain; charset=utf-8' }).end('not found'); return; }
    const body = await readFile(file);
    res.writeHead(200, { ...CORS, 'Content-Type': MIME[extname(file).toLowerCase()] || 'application/octet-stream', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://box');
    const path = url.pathname;
    counters.requests.total++;
    try {
      if (req.method === 'OPTIONS') {
        counters.requests.preflight++;
        res.writeHead(204, PREFLIGHT).end();
        return;
      }
      if (config.latencyMs) await sleep(config.latencyMs);
      const speak = /^\/v1\/rooms\/([^/]+)\/speak$/.exec(path);
      const routes = {
        '/v1/info': ['GET', 'info'], '/v1/stt': ['POST', 'stt'], '/v1/translate': ['POST', 'translate'], '/v1/tts': ['POST', 'tts'],
      };
      const route = speak ? ['POST', 'speak'] : routes[path];
      if (route) {
        const [method, endpoint] = route;
        if (req.method !== method) throw new HttpError('bad_request', `${path} only accepts ${method}`, 405, { Allow: `${method}, OPTIONS` });
        counters.requests[endpoint]++;
        log(`${req.method} ${path}${url.search}`);
        if (faulted(endpoint, res)) { req.resume(); return; }
        if (endpoint === 'info') sendJson(res, 200, info());
        else if (endpoint === 'stt') await handleStt(req, res, url);
        else if (endpoint === 'translate') await handleTranslate(req, res);
        else if (endpoint === 'tts') await handleTts(req, res);
        else {
          if (!config.rooms) throw new HttpError('bad_request', 'rooms are not enabled on this box', 404);
          let code;
          try { code = decodeURIComponent(speak[1]); } catch { throw new HttpError('bad_request', 'malformed room code'); }
          await handleStt(req, res, url, code);
        }
        return;
      }
      if (path === '/v1/stream' || /^\/v1\/rooms\/[^/]+$/.test(path)) {
        throw new HttpError('bad_request', `${path} is a WebSocket endpoint`, 426, { Upgrade: 'websocket', Connection: 'Upgrade' });
      }
      if (path === '/v1' || path.startsWith('/v1/')) {
        counters.requests.other++;
        throw new HttpError('bad_request', `no such endpoint: ${req.method} ${path}`, 404);
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError('bad_request', `${path} only accepts GET`, 405, { Allow: 'GET, HEAD, OPTIONS' });
      await handleStatic(req, res, url);
    } catch (err) {
      if (res.headersSent) { res.destroy(); return; }
      req.resume();
      sendError(res, err);
    }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', 'http://box');
    const room = /^\/v1\/rooms\/([^/]+)$/.exec(url.pathname);
    let code = null;
    if (room && config.rooms) { try { code = decodeURIComponent(room[1]); } catch { code = null; } }
    const accept = (handler) => wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.add(ws);
      ws.on('close', () => sockets.delete(ws));
      ws.on('error', () => {});
      handler(ws);
    });
    if (code) { accept((ws) => onRoomSocket(ws, code, url.searchParams)); return; }
    if (url.pathname === '/v1/stream' && config.streaming) { accept((ws) => onStreamSocket(ws, url.searchParams)); return; }
    const body = JSON.stringify({ error: { code: 'bad_request', message: `no such WebSocket endpoint: ${url.pathname}` } });
    socket.end(`HTTP/1.1 404 Not Found\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
  });

  await new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(port, host, () => { server.off('error', fail); done(undefined); });
  });
  const actual = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  const name = host === '0.0.0.0' || host === '::' || host === '127.0.0.1' ? 'localhost' : host;

  return {
    url: `http://${name}:${actual}`,
    wsUrl: `ws://${name}:${actual}`,
    port: actual,
    server,
    async close() {
      for (const ws of sockets) ws.terminate();
      for (const res of hanging) res.destroy();
      await new Promise((done) => wss.close(() => done(undefined)));
      await new Promise((done) => { server.close(() => done(undefined)); server.closeAllConnections?.(); });
    },
    stats() {
      const snapshot = structuredClone(counters);
      snapshot.rooms = {};
      for (const room of rooms.values()) {
        snapshot.rooms[room.code] = {
          host: Boolean(room.host), hostLang: room.hostLang, seq: room.seq,
          guests: [...room.guests.values()].map((guest) => ({ id: guest.id, lang: guest.lang, name: guest.name, joined: guest.joined })),
        };
      }
      return snapshot;
    },
    reset,
    set(patch) { Object.assign(config, patch); },
    inject(endpoint, fault = {}) {
      const queue = faults.get(endpoint) || [];
      queue.push({ times: 1, ...fault });
      faults.set(endpoint, queue);
    },
    publish,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const arg = (flag, fallback) => {
    const index = args.indexOf(`--${flag}`);
    return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
  };
  if (args.includes('--help') || args.includes('-h')) {
    console.log('usage: node test/e2e/mocks/mock-box.mjs [--port 8642] [--host 127.0.0.1] [--root <dir>] [--latency <ms>] [--quiet]');
    process.exit(0);
  }
  const box = await start({
    port: Number(arg('port', process.env.PORT || DEFAULT_PORT)),
    host: arg('host', '127.0.0.1'),
    root: arg('root', ''),
    latencyMs: Number(arg('latency', 0)),
    quiet: args.includes('--quiet'),
  });
  console.log(`mock l10n box on ${box.url}  (protocol v${PROTOCOL}; info: ${box.url}/v1/info)`);
  const stop = () => box.close().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
