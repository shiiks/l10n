/**
 * Client for the offline engine box — the Raspberry Pi appliance (or a laptop in development) that runs speech
 * recognition, translation and speech synthesis on the local network. Speaks the Local Engine Protocol v1
 * (docs/ENGINE-PROTOCOL.md).
 *
 * Pure: imports and runs under Node 22. Audio is encoded without DOM APIs; only `tts.speak` needs a browser
 * (Web Audio). Network access goes through the injected `fetchImpl` / `WebSocketImpl`, never at import time.
 * Every failure is an AppError with a machine code (see ERROR_CODES and the table below); the UI localizes it.
 *
 *   box-unreachable       nothing answered at the URL. data: { url, reason: 'network' | 'timeout' | 'not-configured' |
 *                         'mixed-content' | 'permission-denied' | 'connection-lost' }
 *   timeout               the box is alive but this request took too long. data: { url, op, ms }
 *   unsupported-language  data: { engine, kind: 'stt'|'mt'|'tts', lang, src?, tgt? }
 *   busy                  the box is at capacity (after the automatic retries). data: { retryAfter? }
 *   too-large             more than 30 s of audio, or text the box refuses even sentence by sentence
 *   model-not-loaded      the box has no model ready for this request (still starting, or not installed)
 *   bad-request           the box rejected the request as malformed
 *   bad-response          the answer is not what the protocol promises (not a box, or another protocol version)
 *   box-error             the box failed internally
 *   not-supported         this environment or box lacks the capability (Web Audio, WebSocket, streaming)
 *   tts-failed            the audio could not be played (e.g. audio output is still locked by the autoplay policy)
 *   aborted               the caller's AbortSignal fired (error.name is 'AbortError')
 */
import { AppError } from '../core/util.js';

export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 8642;
/** Where a box usually lives: the same machine (the box's own browser) or the appliance's mDNS name. */
export const DEFAULT_BOX_URLS = Object.freeze(['http://localhost:8642', 'http://l10n-box.local:8642']);
/** Sample rate the box expects for recognition input. */
export const SAMPLE_RATE = 16000;
/** Protocol limit for one recognition request. */
export const MAX_STT_SECONDS = 30;
/** Streaming frames are 100 ms of 16 kHz audio. */
export const STREAM_FRAME_SAMPLES = 1600;

/** Protocol error code → AppError code. */
export const ERROR_CODES = Object.freeze({
  bad_request: 'bad-request',
  unsupported_language: 'unsupported-language',
  model_not_loaded: 'model-not-loaded',
  busy: 'busy',
  too_large: 'too-large',
  internal: 'box-error',
});

/** Default time limits in ms. Recognition and synthesis on a Pi are slow; probes must be quick. */
const TIMEOUTS = Object.freeze({
  info: 4000, health: 2500, probe: 1500, stt: 30000, translate: 20000, tts: 30000,
  connect: 6000,   // WebSocket handshake of a stream
  accept: 200,     // after the handshake: how long the box has to refuse a stream before it counts as accepted
  drain: 10000,    // after end(): how long the box has to finish pending utterances
});
/** `busy` answers are retried: the box queues little, and an interpreter must not drop an utterance lightly. */
const RETRY = Object.freeze({ busy: 2, delayMs: 300, maxDelayMs: 2000 });
/** While the box is known to be unreachable, `supports()` asks again at most this often (ms). */
const REPROBE_MS = 5000;

const JSON_HEADERS = Object.freeze({ 'Content-Type': 'application/json' });
const STREAM_MAX_BUFFERED = 1024 * 1024;   // ~30 s of unsent audio: the link is gone, stop queueing
const STREAM_MAX_QUEUED = 50;              // frames kept while the socket is still connecting (5 s)
// Module specifiers kept in variables: both files are optional siblings written by other modules.
const TTS_AUDIO_MODULE = './tts-audio.js';
const REGISTRY_MODULE = './registry.js';

/**
 * @typedef {Object} BoxInfo   GET /v1/info, validated and normalised
 * @property {string} name
 * @property {string} version
 * @property {number} protocol
 * @property {{engine: string, languages: string[], auto: boolean, streaming: boolean}} stt
 * @property {{engine: string, languages: string[], pairs: string[]|null}} mt     pairs: null = any to any, else 'src>tgt'
 * @property {{engine: string, languages: string[], voices: {id: string, lang: string, name: string}[], sampleRate: number}} tts
 * @property {boolean} rooms
 * @property {{busy: boolean, queue: number}} load
 *
 * @typedef {{protocol: string, hostname: string, origin: string}} PageLocation
 *
 * @typedef {Object} BoxOptions
 * @property {string} [baseUrl]                 e.g. 'http://l10n-box.local:8642' (normalised with normalizeBoxUrl)
 * @property {typeof fetch} [fetchImpl]         default globalThis.fetch
 * @property {any} [WebSocketImpl]              default globalThis.WebSocket
 * @property {Partial<typeof TIMEOUTS>} [timeouts]
 * @property {Partial<typeof RETRY>} [retry]
 * @property {PageLocation|null} [page]         the page making the requests; default: the current location (none in Node)
 * @property {{query: (descriptor: any) => Promise<{state: string}>}|null} [permissions]  default navigator.permissions
 * @property {() => Promise<any>} [loadPlayer]  resolves to the tts-audio module (or null); default: lazy import
 *
 * @typedef {{signal?: AbortSignal, timeoutMs?: number}} CallOptions
 * @typedef {{source: string, target?: string|null, srcLang?: string, tgtLang?: string}} GlossaryEntry
 *
 * @typedef {Object} StreamOptions
 * @property {string} [src]                     source language or 'auto' (default)
 * @property {string} tgt                       target language
 * @property {boolean} [speak]                  also receive synthesized speech
 * @property {(text: string) => void} [onPartial]
 * @property {(final: {id: string, text: string, lang: string, t0: number, t1: number}) => void} [onFinal]
 * @property {(translation: {id: string, text: string, lang: string, ms: number}) => void} [onTranslation]
 * @property {(audio: {id: string, rate: number, pcm: Int16Array}) => void} [onAudio]
 * @property {(end: {id: string}) => void} [onAudioEnd]
 * @property {(state: 'connecting'|'open'|'ending'|'closed') => void} [onState]
 * @property {(err: AppError) => void} [onError]
 *
 * @typedef {Object} BoxStream
 * @property {Promise<void>} ready              resolves when the box has accepted the stream; rejects with the AppError
 *                                              otherwise. A box can only refuse after the WebSocket handshake (a close
 *                                              frame is the one error a browser can read), so "accepted" means: open,
 *                                              and the box answered with an event or did not refuse within
 *                                              `timeouts.accept`. Audio pushed meanwhile is not held back.
 * @property {Promise<void>} done               resolves when the stream has closed (never rejects)
 * @property {(samples: Float32Array|Int16Array) => boolean} push   16 kHz mono; re-framed to 100 ms frames
 * @property {() => Promise<void>} end          flush, ask the box to finish pending utterances, wait for it to close
 * @property {() => void} close                 stop now
 * @property {() => {state: string, sent: number, dropped: number}} stats
 *
 * @typedef {ReturnType<typeof createBox>} Box
 */

const now = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
/** Locale-independent key for comparing terms and language tags. @param {string} text */
const fold = (text) => text.normalize('NFKC').toLowerCase();

/** @returns {AppError} */
function abortError() {
  const err = new AppError('aborted', 'the request was aborted');
  err.name = 'AbortError';
  return err;
}

// ---------------------------------------------------------------------------------------------------------------
// URLs and network reachability
// ---------------------------------------------------------------------------------------------------------------

/**
 * Canonical base URL of a box from whatever a person typed: 'l10n-box.local' → 'http://l10n-box.local:8642',
 * '192.168.1.20:9000/' → 'http://192.168.1.20:9000'. An explicit scheme is kept as typed (no default port added).
 * @param {unknown} input
 * @returns {string} '' when the input is empty or not an http(s)/ws(s) URL
 */
export function normalizeBoxUrl(input) {
  let text = String(input ?? '').trim();
  if (!text) return '';
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  if (!hasScheme) text = `http://${text}`;
  let url;
  try { url = new URL(text); } catch { return ''; }
  if (url.protocol === 'ws:') url.protocol = 'http:';
  else if (url.protocol === 'wss:') url.protocol = 'https:';
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
  if (!hasScheme && !url.port) url.port = String(DEFAULT_PORT);
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
}

/**
 * Address space of a host name, as browsers with Local Network Access classify it before resolving DNS.
 * @param {string} hostname  as `URL.hostname` gives it
 * @returns {'loopback'|'local'|'public'|'unknown'}  'unknown': a DNS name that may resolve anywhere
 */
export function addressSpace(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return 'unknown';
  if (host === 'localhost' || host.endsWith('.localhost')) return 'loopback';
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a === 127) return 'loopback';
    const local = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
    return local ? 'local' : 'public';
  }
  if (host.includes(':')) {
    if (host === '::1') return 'loopback';
    return /^f[cd]/.test(host) || /^fe[89ab]/.test(host) ? 'local' : 'public';   // unique local, link-local
  }
  return host.endsWith('.local') ? 'local' : 'unknown';
}

/** @returns {PageLocation|null} */
function currentPage() {
  const location = /** @type {any} */ (globalThis).location;
  if (!location || typeof location.protocol !== 'string' || !/^https?:$/.test(location.protocol)) return null;
  return { protocol: location.protocol, hostname: location.hostname, origin: location.origin };
}

/**
 * What stands between a page and a box on the local network: mixed content (an https page and an http box) and the
 * Local Network Access permission (Chrome 142+; 'local-network' / 'loopback-network' since 145).
 * @param {string} baseUrl
 * @param {PageLocation|null} [page]  default: the current page; null (Node, workers without location) = no restrictions
 * @returns {{space: 'loopback'|'local'|'public'|'unknown', sameOrigin: boolean, mixedContent: boolean,
 *   permission: 'local-network'|'loopback-network'|null, targetAddressSpace: 'local'|undefined}}
 */
export function networkAccess(baseUrl, page = currentPage()) {
  let url = null;
  try { url = new URL(baseUrl); } catch { /* not a URL */ }
  const space = url ? addressSpace(url.hostname) : 'unknown';
  const none = { space, sameOrigin: false, mixedContent: false, permission: null, targetAddressSpace: undefined };
  if (!url || !page) return none;
  if (url.origin === page.origin) return { ...none, sameOrigin: true };
  const rank = { public: 0, unknown: 0, local: 1, loopback: 2 };
  const from = rank[addressSpace(page.hostname)];
  // A box is a LAN device: a bare DNS name is taken to be local, which is what the request then declares.
  const to = space === 'unknown' ? 1 : rank[space];
  const mixedContent = page.protocol === 'https:' && url.protocol === 'http:' && space !== 'loopback';
  return {
    space,
    sameOrigin: false,
    mixedContent,
    permission: to > from ? (to === 2 ? 'loopback-network' : 'local-network') : null,
    // Declaring the target lifts the mixed-content block in browsers with Local Network Access. Never declared
    // otherwise: a wrong declaration makes the browser fail a request that would have worked.
    targetAddressSpace: mixedContent ? 'local' : undefined,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Audio encoding (no DOM APIs)
// ---------------------------------------------------------------------------------------------------------------

/** @param {number} sample −1…1 @returns {number} 16-bit PCM */
const toPcm16 = (sample) => {
  const s = Math.max(-1, Math.min(1, sample)) || 0;   // NaN → 0
  return Math.round(s < 0 ? s * 0x8000 : s * 0x7fff);
};

/**
 * Mono 16-bit PCM WAV file.
 * @param {Float32Array|Int16Array} samples  floats in −1…1 (clipped) or PCM16
 * @param {number} [sampleRate]
 * @returns {ArrayBuffer}
 */
export function encodeWav(samples, sampleRate = SAMPLE_RATE) {
  const count = samples.length;
  const buffer = new ArrayBuffer(44 + count * 2);
  const view = new DataView(buffer);
  const ascii = (offset, text) => { for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i)); };
  ascii(0, 'RIFF'); view.setUint32(4, 36 + count * 2, true); ascii(8, 'WAVE');
  ascii(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  ascii(36, 'data'); view.setUint32(40, count * 2, true);
  if (samples instanceof Int16Array) {
    for (let i = 0; i < count; i++) view.setInt16(44 + i * 2, samples[i], true);
  } else {
    for (let i = 0; i < count; i++) view.setInt16(44 + i * 2, toPcm16(samples[i]), true);
  }
  return buffer;
}

/**
 * Read the header of a WAV file.
 * @param {ArrayBuffer|ArrayBufferView} data
 * @returns {{format: number, channels: number, sampleRate: number, bitsPerSample: number, dataOffset: number,
 *   dataBytes: number, frames: number, seconds: number}}
 * @throws {AppError} 'bad-response' when the bytes are not a WAV file
 */
export function parseWav(data) {
  const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset) => String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
  const invalid = (detail) => new AppError('bad-response', `not a WAV file: ${detail}`, { reason: 'wav' });
  if (bytes.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw invalid('no RIFF/WAVE header');
  let fmt = null;
  let body = null;
  let pos = 12;
  while (pos + 8 <= bytes.length && !body) {
    const id = tag(pos);
    const size = view.getUint32(pos + 4, true);
    const start = pos + 8;
    if (id === 'fmt ' && start + 16 <= bytes.length) {
      let format = view.getUint16(start, true);
      if (format === 0xfffe && size >= 26 && start + 26 <= bytes.length) format = view.getUint16(start + 24, true);   // extensible
      fmt = { format, channels: view.getUint16(start + 2, true), sampleRate: view.getUint32(start + 4, true), bitsPerSample: view.getUint16(start + 14, true) };
    } else if (id === 'data') {
      const available = bytes.length - start;
      // Streamed files leave the size at 0 or 0xFFFFFFFF: the data then runs to the end.
      body = { dataOffset: start, dataBytes: size === 0 || size === 0xffffffff || size > available ? available : size };
    }
    pos = start + size + (size % 2);
  }
  if (!fmt) throw invalid('no fmt chunk');
  if (!body) throw invalid('no data chunk');
  if (!fmt.channels || !fmt.sampleRate || !fmt.bitsPerSample) throw invalid('empty format');
  const frames = Math.floor(body.dataBytes / (fmt.channels * (fmt.bitsPerSample / 8)));
  return { ...fmt, ...body, frames, seconds: frames / fmt.sampleRate };
}

// ---------------------------------------------------------------------------------------------------------------
// Languages
// ---------------------------------------------------------------------------------------------------------------

/** @param {string} tag @returns {{language: string, script: string, region: string}} */
function subtags(tag) {
  const parts = fold(String(tag || '')).split(/[-_]/);
  const out = { language: parts[0] || '', script: '', region: '' };
  for (const part of parts.slice(1)) {
    if (part.length === 4 && !out.script) out.script = part;
    else if ((part.length === 2 || /^\d{3}$/.test(part)) && !out.region) out.region = part;
  }
  return out;
}

/**
 * The box's own code for a language the app asks for. Exact match first; then the bare language on either side
 * ('pt-BR' ↔ 'pt', 'zh' ↔ 'zh-Hans'); then another region of the same language ('pt-BR' ↔ 'pt-PT').
 * A different script never matches ('zh-Hans' is not 'zh-Hant').
 * @param {string[]} available @param {string} lang
 * @returns {string|null}
 */
export function matchLanguage(available, lang) {
  if (!lang || !Array.isArray(available)) return null;
  const wanted = fold(lang);
  const exact = available.find((code) => fold(code) === wanted);
  if (exact) return exact;
  const want = subtags(lang);
  let regional = null;
  for (const code of available) {
    const have = subtags(code);
    if (have.language !== want.language) continue;
    if (have.script && want.script && have.script !== want.script) continue;
    const bare = (!have.script && !have.region) || (!want.script && !want.region);
    if (bare) return code;
    if (!regional) regional = code;
  }
  return regional;
}

/** @param {string} a @param {string} b */
function sameLanguage(a, b) {
  const x = subtags(a);
  const y = subtags(b);
  return x.language === y.language && (!x.script || !y.script || x.script === y.script);
}

// ---------------------------------------------------------------------------------------------------------------
// The box
// ---------------------------------------------------------------------------------------------------------------

/**
 * @param {any} raw @param {string} url
 * @returns {BoxInfo}
 */
function normalizeInfo(raw, url) {
  const invalid = (reason, extra) => new AppError('bad-response', `not an l10n box (${reason})`, { url, op: 'info', reason, ...extra });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid('shape');
  if (!Number.isInteger(raw.protocol)) throw invalid('shape');
  if (raw.protocol !== PROTOCOL_VERSION) throw invalid('protocol', { protocol: raw.protocol });
  const text = (value) => (typeof value === 'string' ? value : '');
  const codes = (value) => (Array.isArray(value) ? value.filter((code) => typeof code === 'string' && code) : []);
  const section = (value) => (value && typeof value === 'object' ? value : {});
  const stt = section(raw.stt);
  const mt = section(raw.mt);
  const tts = section(raw.tts);
  const load = section(raw.load);
  const voices = Array.isArray(tts.voices) ? tts.voices : [];
  return deepFreeze({
    name: text(raw.name) || 'l10n box',
    version: text(raw.version),
    protocol: raw.protocol,
    stt: { engine: text(stt.engine), languages: codes(stt.languages), auto: stt.auto === true, streaming: stt.streaming === true },
    mt: { engine: text(mt.engine), languages: codes(mt.languages), pairs: Array.isArray(mt.pairs) ? codes(mt.pairs) : null },
    tts: {
      engine: text(tts.engine),
      languages: codes(tts.languages),
      voices: voices.filter((voice) => voice && typeof voice.id === 'string' && voice.id)
        .map((voice) => ({ id: voice.id, lang: text(voice.lang), name: text(voice.name) || voice.id })),
      sampleRate: Number.isFinite(tts.sampleRate) && tts.sampleRate > 0 ? tts.sampleRate : 22050,
    },
    rooms: raw.rooms === true,
    load: { busy: load.busy === true, queue: Number.isFinite(load.queue) ? load.queue : 0 },
  });
}

/** @template T @param {T} value @returns {T} */
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/**
 * Create a client for one box. Nothing is sent until a method is called.
 * @param {BoxOptions} [options]
 */
export function createBox(options = {}) {
  const baseUrl = normalizeBoxUrl(options.baseUrl);
  const fetchImpl = options.fetchImpl || ((input, init) => globalThis.fetch(input, init));
  const WebSocketImpl = options.WebSocketImpl || /** @type {any} */ (globalThis).WebSocket;
  const timeouts = { ...TIMEOUTS, ...options.timeouts };
  const retry = { ...RETRY, ...options.retry };
  const access = networkAccess(baseUrl, options.page === undefined ? currentPage() : options.page);
  const permissions = options.permissions === undefined ? /** @type {any} */ (globalThis).navigator?.permissions : options.permissions;
  const loadPlayer = options.loadPlayer || defaultPlayerLoader;

  /** @type {BoxInfo|null} */
  let cached = null;
  /** @type {Promise<BoxInfo>|null} */
  let pending = null;
  /** The last exchange got no answer at all (the box is off, or out of reach). Cleared by the next answer. */
  let down = false;
  let probedAt = 0;
  const counters = {
    requests: 0,
    failures: 0,
    retries: 0,
    /** @type {Record<string, {serverMs: number|null, totalMs: number, at: number}>} */
    last: {},
  };

  // ---- transport --------------------------------------------------------------------------------------------

  /** @param {string} reason @param {unknown} [cause] */
  const unreachable = (reason, cause) => new AppError(
    'box-unreachable',
    baseUrl ? `no answer from the box at ${baseUrl} (${reason})` : 'no engine box is configured',
    { url: baseUrl, reason, ...(cause ? { cause: String(/** @type {any} */ (cause)?.message || cause) } : {}) },
  );

  /** Why a request that never got an answer may have failed: the browser can block it before it leaves. */
  async function diagnose() {
    if (access.permission && permissions && typeof permissions.query === 'function') {
      try {
        const status = await permissions.query({ name: access.permission });
        if (status?.state === 'denied') return 'permission-denied';
        return 'network';
      } catch {
        // This browser has no Local Network Access: an https page cannot reach an http box at all.
      }
    }
    return access.mixedContent ? 'mixed-content' : 'network';
  }

  /** @param {Response} response @param {string} op */
  async function httpError(response, op) {
    let body = null;
    try { body = await response.json(); } catch { /* not the documented error shape */ }
    const serverCode = typeof body?.error?.code === 'string' ? body.error.code : '';
    const message = typeof body?.error?.message === 'string' && body.error.message ? body.error.message : `HTTP ${response.status}`;
    const status = response.status;
    let code;
    if (Object.hasOwn(ERROR_CODES, serverCode)) code = ERROR_CODES[serverCode];
    else if (status === 413) code = 'too-large';
    else if (status === 429 || status === 503) code = 'busy';
    else if (status === 404) code = 'bad-response';      // nothing at this path: not a box, or an older one
    else if (status >= 500) code = 'box-error';
    else code = 'bad-request';
    /** @type {Record<string, any>} */
    const data = { url: baseUrl, op, status, serverCode };
    const header = response.headers?.get?.('retry-after');
    const retryAfter = header ? Number(header) : NaN;   // seconds; the HTTP-date form is ignored
    if (Number.isFinite(retryAfter) && retryAfter >= 0) data.retryAfter = retryAfter;
    return new AppError(code, message, data);
  }

  /**
   * One HTTP exchange under a time limit that also covers reading the body.
   * @param {string} op
   * @param {string} path
   * @param {{method?: string, headers?: Record<string, string>, body?: any, timeoutMs: number, signal?: AbortSignal, as: 'json'|'binary'}} req
   * @returns {Promise<{data: any, response: Response, totalMs: number}>}
   */
  async function exchange(op, path, req) {
    if (!baseUrl) throw unreachable('not-configured');
    if (req.signal?.aborted) throw abortError();
    const controller = new AbortController();
    const TIMED_OUT = {};
    const ABORTED = {};
    let timer = null;
    let onAbort = null;
    const guard = new Promise((_, reject) => {
      timer = setTimeout(() => { reject(TIMED_OUT); controller.abort(); }, req.timeoutMs);
      if (req.signal) {
        onAbort = () => { reject(ABORTED); controller.abort(); };
        req.signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    guard.catch(() => {});
    const started = now();
    counters.requests++;
    try {
      const work = (async () => {
        /** @type {any} */
        const init = { method: req.method || 'GET', headers: req.headers, body: req.body, signal: controller.signal, cache: 'no-store' };
        if (access.targetAddressSpace) init.targetAddressSpace = access.targetAddressSpace;
        const response = await fetchImpl(`${baseUrl}${path}`, init);
        if (!response.ok) throw await httpError(response, op);
        if (req.as === 'binary') return { data: await response.arrayBuffer(), response };
        let data;
        try { data = await response.json(); } catch { throw new AppError('bad-response', 'the box did not answer with JSON', { url: baseUrl, op, reason: 'json' }); }
        return { data, response };
      })();
      work.catch(() => {});   // when the guard wins, the late failure must not surface as unhandled
      const result = await Promise.race([work, guard]);
      down = false;
      return { ...result, totalMs: Math.round(now() - started) };
    } catch (err) {
      counters.failures++;
      if (err === ABORTED || req.signal?.aborted) throw abortError();
      if (err === TIMED_OUT) throw await timeoutError(op, req.timeoutMs);
      if (err instanceof AppError) { down = false; throw err; }   // it answered, if only to refuse
      down = true;
      throw unreachable(await diagnose(), err);
    } finally {
      clearTimeout(timer);
      if (onAbort) req.signal.removeEventListener('abort', onAbort);
    }
  }

  /** A timed-out probe means "unreachable"; a timed-out job asks the box whether it is still there. */
  async function timeoutError(op, ms) {
    const alive = op !== 'info' && await ping({ timeoutMs: timeouts.probe }).then(() => true, () => false);
    down = !alive;
    if (!alive) return unreachable('timeout');
    return new AppError('timeout', `the box took longer than ${ms} ms`, { url: baseUrl, op, ms });
  }

  /** @param {number} ms @param {AbortSignal} [signal] */
  function pause(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(abortError()); return; }
      const onAbort = () => { clearTimeout(timer); reject(abortError()); };
      const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(undefined); }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * Run a job, retrying while the box says it is busy.
   * @template T @param {() => Promise<T>} attempt @param {AbortSignal} [signal]
   * @returns {Promise<T>}
   */
  async function whileBusy(attempt, signal) {
    for (let tries = 0; ; tries++) {
      try {
        return await attempt();
      } catch (err) {
        if (!(err instanceof AppError) || err.code !== 'busy' || tries >= retry.busy) throw err;
        const asked = typeof err.data.retryAfter === 'number' ? err.data.retryAfter * 1000 : retry.delayMs * 2 ** tries;
        counters.retries++;
        await pause(Math.min(retry.maxDelayMs, asked), signal);
      }
    }
  }

  /** @param {string} op @param {{response: Response, totalMs: number}} result @param {unknown} [serverMs] */
  function record(op, result, serverMs) {
    let reported = typeof serverMs === 'number' ? serverMs : NaN;
    if (!Number.isFinite(reported)) {
      const header = result.response.headers?.get?.('x-l10n-ms');   // cross-origin pages only see it when exposed
      if (header) reported = Number(header);
    }
    counters.last[op] = { serverMs: Number.isFinite(reported) ? reported : null, totalMs: result.totalMs, at: Date.now() };
    return counters.last[op];
  }

  // ---- capabilities -----------------------------------------------------------------------------------------

  /** Fetch /v1/info now and refresh the cache. @param {CallOptions} [opts] @returns {Promise<BoxInfo>} */
  async function ping(opts = {}) {
    const { data } = await exchange('info', '/v1/info', { timeoutMs: opts.timeoutMs ?? timeouts.info, signal: opts.signal, as: 'json' });
    cached = normalizeInfo(data, baseUrl);
    return cached;
  }

  /**
   * The box's capabilities. Cached after the first answer; concurrent callers share one request.
   * @param {{refresh?: boolean, timeoutMs?: number}} [opts]  refresh: ask the box again
   * @returns {Promise<BoxInfo>}
   */
  function info(opts = {}) {
    if (cached && !opts.refresh) return Promise.resolve(cached);
    if (!pending) {
      const request = ping({ timeoutMs: opts.timeoutMs }).finally(() => { if (pending === request) pending = null; });
      pending = request;
    }
    return pending;
  }

  /**
   * Is the box answering, and how fast? Never throws.
   * @param {CallOptions} [opts]
   * @returns {Promise<{ok: boolean, latencyMs: number, busy?: boolean, queue?: number, code?: string, reason?: string}>}
   */
  async function health(opts = {}) {
    const started = now();
    try {
      const fresh = await ping({ timeoutMs: opts.timeoutMs ?? timeouts.health, signal: opts.signal });
      return { ok: true, latencyMs: Math.round(now() - started), busy: fresh.load.busy, queue: fresh.load.queue };
    } catch (err) {
      return { ok: false, latencyMs: Math.round(now() - started), code: err?.code || 'box-unreachable', reason: err?.data?.reason };
    }
  }

  /** @param {'stt'|'mt'|'tts'} kind @param {string} lang @param {BoxInfo} box @param {Record<string, any>} [extra] */
  const unsupported = (kind, lang, box, extra) => new AppError(
    'unsupported-language',
    `${box.name} has no ${kind} model for "${lang}"`,
    { url: baseUrl, engine: box.name, kind, lang, ...extra },
  );

  /** @param {BoxInfo} box @param {string} src box code or 'auto' @param {string} tgt box code */
  const pairAllowed = (box, src, tgt) => !box.mt.pairs || src === 'auto' || box.mt.pairs.some((pair) => fold(pair) === fold(`${src}>${tgt}`));

  /**
   * Can the box handle this language? Synchronous, so it answers from what is known:
   *  - before the first `info()`: true (nothing rules it out yet — the call itself verifies and fails with
   *    'unsupported-language');
   *  - while the box is known to be unreachable (its last exchange got no answer): false, so that an engine
   *    registry falls back to another engine; the box is asked again in the background, at most every 5 s, and
   *    counts again from its next answer;
   *  - otherwise: from the last known capabilities.
   * @param {'stt'|'mt'|'tts'|'rooms'|'stream'} kind
   * @param {string} [lang]  for 'stt' also 'auto'; for 'mt' the source language (or 'auto')
   * @param {string} [tgt]   for 'mt': the target language
   * @returns {boolean}
   */
  function supports(kind, lang, tgt) {
    if (down) {
      if (Date.now() - probedAt >= REPROBE_MS) {
        probedAt = Date.now();
        info({ refresh: true, timeoutMs: timeouts.probe }).catch(() => {});
      }
      return false;
    }
    const box = cached;
    if (!box) return true;
    if (kind === 'rooms') return box.rooms;
    if (kind === 'stream') return box.stt.streaming;
    if (kind === 'stt') return lang === 'auto' ? box.stt.auto : Boolean(matchLanguage(box.stt.languages, lang));
    if (kind === 'tts') return Boolean(matchLanguage(box.tts.languages, lang));
    if (kind === 'mt') {
      const src = lang === 'auto' ? 'auto' : matchLanguage(box.mt.languages, lang);
      if (!src) return false;
      if (tgt === undefined) return true;
      const target = matchLanguage(box.mt.languages, tgt);
      return Boolean(target) && pairAllowed(box, src, target);
    }
    return false;
  }

  // ---- speech to text ---------------------------------------------------------------------------------------

  /**
   * @param {Float32Array|Int16Array} audio @param {number} sampleRate @param {string} op
   * @returns {ArrayBuffer|null} null when there is nothing to send
   */
  function wavBody(audio, sampleRate, op) {
    if (!(audio instanceof Float32Array) && !(audio instanceof Int16Array)) {
      throw new AppError('bad-request', 'audio must be a Float32Array or Int16Array of mono samples', { url: baseUrl, op });
    }
    if (!audio.length) return null;
    const seconds = audio.length / sampleRate;
    if (seconds > MAX_STT_SECONDS) {
      throw new AppError('too-large', `audio is ${seconds.toFixed(1)} s; the box accepts ${MAX_STT_SECONDS} s per request`, { url: baseUrl, op, seconds, max: MAX_STT_SECONDS });
    }
    return encodeWav(audio, sampleRate);
  }

  /** @param {BoxInfo} box @param {string} lang @returns {string} the `lang` query value */
  function sttCode(box, lang) {
    if (lang === 'auto') {
      if (!box.stt.auto) throw unsupported('stt', 'auto', box);
      return 'auto';
    }
    const code = matchLanguage(box.stt.languages, lang);
    if (!code) throw unsupported('stt', lang, box);
    return code;
  }

  /** @param {string} op @param {string} path @param {ArrayBuffer} wav @param {CallOptions} opts */
  async function postAudio(op, path, wav, opts) {
    const result = await whileBusy(() => exchange(op, path, {
      method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wav,
      timeoutMs: opts.timeoutMs ?? timeouts.stt, signal: opts.signal, as: 'json',
    }), opts.signal);
    if (!result.data || typeof result.data.text !== 'string') {
      throw new AppError('bad-response', 'the box answered without a transcript', { url: baseUrl, op, reason: 'shape' });
    }
    return result;
  }

  /**
   * Transcribe one chunk of speech.
   * @param {Float32Array|Int16Array} audio  mono, 16 kHz unless opts.sampleRate says otherwise; at most 30 s
   * @param {string} [lang]  language code, or 'auto' to let the box detect it
   * @param {CallOptions & {sampleRate?: number}} [opts]
   * @returns {Promise<{text: string, lang?: string, ms?: number}>}  lang: the detected language for 'auto'
   */
  async function transcribe(audio, lang = 'auto', opts = {}) {
    const wav = wavBody(audio, opts.sampleRate || SAMPLE_RATE, 'stt');
    if (!wav) return { text: '', lang: lang === 'auto' ? undefined : lang };
    const box = await info();
    const code = sttCode(box, lang);
    let result;
    try {
      result = await postAudio('stt', `/v1/stt?lang=${encodeURIComponent(code)}`, wav, opts);
    } catch (err) {
      throw staleCapabilities(err, 'stt', lang);
    }
    const { data } = result;
    const heard = typeof data.lang === 'string' && data.lang && data.lang !== 'auto' ? data.lang : undefined;
    const timing = record('stt', result, data.ms);
    return { text: data.text.trim(), lang: lang === 'auto' ? heard : lang, ms: timing.serverMs ?? undefined };
  }

  /**
   * The box refused a language its capabilities promised: complete the error for the UI and re-read /v1/info.
   * @param {any} err @param {'stt'|'mt'|'tts'} kind @param {string} lang @param {Record<string, any>} [extra]
   */
  function staleCapabilities(err, kind, lang, extra) {
    if (err instanceof AppError && err.code === 'unsupported-language') {
      err.data = { ...err.data, engine: cached?.name || 'l10n box', kind, lang, ...extra };
      info({ refresh: true }).catch(() => {});
    }
    return err;
  }

  // ---- translation ------------------------------------------------------------------------------------------

  /**
   * Terms worth sending: applicable to this pair, present in the text, de-duplicated.
   * @param {GlossaryEntry[]|undefined} terms @param {string} text @param {string} src @param {string} tgt
   * @returns {{source: string, target: string|null}[]}
   */
  function glossaryFor(terms, text, src, tgt) {
    if (!Array.isArray(terms) || !terms.length) return [];
    const haystack = fold(text);
    const seen = new Set();
    const out = [];
    for (const term of terms) {
      if (!term || typeof term.source !== 'string') continue;
      const source = term.source.normalize('NFC').trim();
      const key = fold(source);
      if (!source || seen.has(key) || !haystack.includes(key)) continue;
      if (term.srcLang && src !== 'auto' && !sameLanguage(term.srcLang, src)) continue;
      if (term.tgtLang && !sameLanguage(term.tgtLang, tgt)) continue;
      seen.add(key);
      out.push({ source, target: typeof term.target === 'string' && term.target.trim() ? term.target.normalize('NFC').trim() : null });
    }
    return out;
  }

  /** @param {Record<string, any>} body @param {CallOptions} opts */
  async function postTranslate(body, opts) {
    const result = await whileBusy(() => exchange('translate', '/v1/translate', {
      method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body),
      timeoutMs: opts.timeoutMs ?? timeouts.translate, signal: opts.signal, as: 'json',
    }), opts.signal);
    if (!result.data || typeof result.data.text !== 'string') {
      throw new AppError('bad-response', 'the box answered without a translation', { url: baseUrl, op: 'translate', reason: 'shape' });
    }
    return result;
  }

  /**
   * Translate `text`, halving it at sentence (then word) boundaries when the box says it is too large.
   * @param {string} text @param {Record<string, any>} request  body without `text`
   * @param {CallOptions} opts @param {number} depth
   * @returns {Promise<{text: string, src?: string, ms: number}>}
   */
  async function translatePiece(text, request, opts, depth) {
    try {
      const result = await postTranslate({ ...request, text }, opts);
      const timing = record('mt', result, result.data.ms);
      return { text: result.data.text, src: typeof result.data.src === 'string' ? result.data.src : undefined, ms: timing.serverMs ?? 0 };
    } catch (err) {
      if (!(err instanceof AppError) || err.code !== 'too-large' || depth >= 6) throw err;
      const cut = splitPoint(text);
      const first = text.slice(0, cut).trimEnd();
      const rest = text.slice(cut).trimStart();
      if (!first || !rest) throw err;
      const gap = text.slice(first.length, text.length - rest.length);   // the whitespace the cut fell into
      // Sequential on purpose: order matters and the box has one translator.
      const head = await translatePiece(first, request, opts, depth + 1);
      const tail = await translatePiece(rest, { ...request, src: request.src === 'auto' && head.src ? head.src : request.src }, opts, depth + 1);
      return { text: joinPieces(head.text, gap, tail.text), src: head.src, ms: head.ms + tail.ms };
    }
  }

  /**
   * Translate text.
   * @param {string} text
   * @param {string} src  language code or 'auto'
   * @param {string} tgt
   * @param {CallOptions & {glossary?: GlossaryEntry[]}} [opts]  glossary: target null/'' = keep the source form
   * @returns {Promise<{text: string, detected?: string, ms?: number}>}  detected: set when src was 'auto'
   */
  async function translate(text, src, tgt, opts = {}) {
    const input = String(text ?? '');
    const from = src || 'auto';
    if (!input.trim()) return { text: '', detected: undefined };
    const box = await info();
    const target = tgt && tgt !== 'auto' ? matchLanguage(box.mt.languages, tgt) : null;
    if (!target) throw unsupported('mt', String(tgt || ''), box, { src: from, tgt });
    const source = from === 'auto' ? 'auto' : matchLanguage(box.mt.languages, from);
    if (!source) throw unsupported('mt', from, box, { src: from, tgt });
    if (source !== 'auto' && fold(source) === fold(target)) return { text: input, detected: undefined };
    if (!pairAllowed(box, source, target)) throw unsupported('mt', tgt, box, { src: from, tgt, reason: 'pair' });
    /** @type {Record<string, any>} */
    const request = { src: source, tgt: target };
    const glossary = glossaryFor(opts.glossary, input, from, tgt);
    if (glossary.length) request.glossary = glossary;
    let out;
    try {
      out = await translatePiece(input.trim(), request, opts, 0);
    } catch (err) {
      throw staleCapabilities(err, 'mt', tgt, { src: from, tgt });
    }
    const detected = from === 'auto' && out.src && out.src !== 'auto' ? out.src : undefined;
    return { text: out.text.trim(), detected, ms: out.ms };
  }

  // ---- text to speech ---------------------------------------------------------------------------------------

  /** @param {BoxInfo} box @param {string} code box language @param {string} [wanted] */
  function voiceFor(box, code, wanted) {
    if (!wanted) return undefined;
    const voice = box.tts.voices.find((item) => item.id === wanted);
    // Settings may hold a voice of another engine (a browser voiceURI) or of another language: let the box choose.
    return voice && (!voice.lang || matchLanguage([voice.lang], code)) ? voice.id : undefined;
  }

  /**
   * Synthesize speech.
   * @param {string} text
   * @param {string} lang
   * @param {CallOptions & {voice?: string, rate?: number}} [opts]  voice: an id from info().tts.voices; rate 0.5–2
   * @returns {Promise<ArrayBuffer>}  WAV, mono 16-bit PCM at info().tts.sampleRate
   */
  async function synthesize(text, lang, opts = {}) {
    const input = String(text ?? '').trim();
    const box = await info();
    const code = matchLanguage(box.tts.languages, lang);
    if (!code) throw unsupported('tts', lang, box);
    if (!input) return encodeWav(new Int16Array(0), box.tts.sampleRate);
    /** @type {Record<string, any>} */
    const body = { text: input, lang: code };
    const voice = voiceFor(box, code, opts.voice);
    if (voice) body.voice = voice;
    body.rate = typeof opts.rate === 'number' && Number.isFinite(opts.rate) ? Math.min(2, Math.max(0.5, opts.rate)) : 1;
    let result;
    try {
      result = await whileBusy(() => exchange('tts', '/v1/tts', {
        method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body),
        timeoutMs: opts.timeoutMs ?? timeouts.tts, signal: opts.signal, as: 'binary',
      }), opts.signal);
    } catch (err) {
      throw staleCapabilities(err, 'tts', lang);
    }
    try {
      parseWav(result.data);
    } catch {
      throw new AppError('bad-response', 'the box did not answer with WAV audio', { url: baseUrl, op: 'tts', reason: 'wav' });
    }
    record('tts', result);
    return result.data;
  }

  // Playback: utterances are fetched at once but played one after another; cancel() silences all of them.
  let generation = 0;
  let tail = Promise.resolve();
  /** @type {{stop: () => void}|null} */
  let playing = null;
  /** @type {Set<AbortController>} */
  const fetching = new Set();

  /**
   * Speak through Web Audio (browser only). Resolves when the utterance has been played, cancelled or aborted.
   * @param {string} text
   * @param {string} lang
   * @param {{voice?: string, rate?: number, destination?: AudioNode, signal?: AbortSignal}} [opts]
   *   destination: node to play into (split-ear routing); default: the context's output
   * @returns {Promise<void>}
   */
  async function speak(text, lang, opts = {}) {
    const input = String(text ?? '').trim();
    if (!input || opts.signal?.aborted) return;
    const mine = generation;
    const stopped = () => mine !== generation || Boolean(opts.signal?.aborted);
    const request = new AbortController();
    fetching.add(request);
    /** @type {{done: Promise<void>, stop: () => void}|null} */
    let handle = null;
    const onAbort = () => { request.abort(); handle?.stop(); };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const audio = synthesize(input, lang, { voice: opts.voice, rate: opts.rate, signal: request.signal });
    audio.catch(() => {});
    let release = () => {};
    const gate = new Promise((resolve) => { release = () => resolve(undefined); });
    const before = tail;
    tail = before.then(() => gate);
    try {
      await before;
      if (stopped()) return;
      let wav;
      try {
        wav = await audio;
      } catch (err) {
        if (stopped()) return;
        throw err;
      }
      if (stopped()) return;
      handle = await startPlayback(await loadPlayer(), wav, opts.destination);
      if (stopped()) { handle.stop(); return; }
      playing = handle;
      await handle.done;
    } finally {
      if (playing === handle) playing = null;
      fetching.delete(request);
      opts.signal?.removeEventListener('abort', onAbort);
      release();
    }
  }

  /** Stop speaking: the current utterance, and every one still waiting or being fetched. */
  function cancel() {
    generation++;
    for (const request of fetching) request.abort();
    playing?.stop();
  }

  // ---- rooms ------------------------------------------------------------------------------------------------

  const wsBase = baseUrl.replace(/^http/, 'ws');

  /**
   * WebSocket URL of a room on the box's hub.
   * @param {string} code @param {'host'|'guest'} [role] @param {string} [lang]  the host's spoken / the guest's wanted language
   * @returns {string}
   */
  function roomsUrl(code, role = 'guest', lang) {
    const query = `role=${role === 'host' ? 'host' : 'guest'}${lang ? `&lang=${encodeURIComponent(lang)}` : ''}`;
    return `${wsBase}/v1/rooms/${encodeURIComponent(code)}?${query}`;
  }

  /**
   * Hub-side microphone: the box transcribes this audio and publishes it to the room as a final segment.
   * @param {string} code
   * @param {Float32Array|Int16Array} audio  as for stt.transcribe
   * @param {string} [lang]
   * @param {CallOptions & {sampleRate?: number}} [opts]
   * @returns {Promise<{text: string, lang?: string, ms?: number, id?: string, seq?: number, listeners?: number}>}
   */
  async function roomSpeak(code, audio, lang = 'auto', opts = {}) {
    const wav = wavBody(audio, opts.sampleRate || SAMPLE_RATE, 'speak');
    if (!wav) return { text: '', lang: lang === 'auto' ? undefined : lang };
    const box = await info();
    if (!box.rooms) throw new AppError('not-supported', `${box.name} has no rooms hub`, { url: baseUrl, feature: 'rooms', engine: box.name });
    const query = sttCode(box, lang);
    let result;
    try {
      result = await postAudio('speak', `/v1/rooms/${encodeURIComponent(code)}/speak?lang=${encodeURIComponent(query)}`, wav, opts);
    } catch (err) {
      throw staleCapabilities(err, 'stt', lang);
    }
    const { data } = result;
    const heard = typeof data.lang === 'string' && data.lang && data.lang !== 'auto' ? data.lang : undefined;
    return {
      text: data.text.trim(),
      lang: lang === 'auto' ? heard : lang,
      ms: typeof data.ms === 'number' ? data.ms : undefined,
      id: typeof data.id === 'string' ? data.id : undefined,
      seq: typeof data.seq === 'number' ? data.seq : undefined,
      listeners: typeof data.listeners === 'number' ? data.listeners : undefined,
    };
  }

  // ---- streaming (optional upgrade, advertised by info().stt.streaming) --------------------------------------

  /**
   * Low-latency pipeline on the box: push microphone audio, receive partial and final transcripts, translations
   * and (with `speak`) synthesized speech. Errors arrive through `onError` and reject `ready`.
   * @param {StreamOptions} opts
   * @returns {BoxStream}
   */
  function stream(opts) {
    const src = opts.src || 'auto';
    /** @type {'connecting'|'open'|'ending'|'closed'} */
    let state = 'connecting';
    /** @type {any} */
    let socket = null;
    let opened = false;
    let failed = false;
    let sent = 0;
    let dropped = 0;
    let fill = 0;
    let frame = new Int16Array(STREAM_FRAME_SAMPLES);
    /** @type {Int16Array[]} */
    const queued = [];
    /** @type {{id: string, rate: number}|null} */
    let speech = null;
    let openTimer = null;
    let acceptTimer = null;
    let drainTimer = null;
    let settleReady;
    let failReady;
    let settleDone;
    /** @type {Promise<void>} */
    const ready = new Promise((resolve, reject) => { settleReady = resolve; failReady = reject; });
    /** @type {Promise<void>} */
    const done = new Promise((resolve) => { settleDone = resolve; });
    ready.catch(() => {});

    const emit = (name, payload) => {
      try { opts[name]?.(payload); } catch (err) { console.error(`[box] stream ${name} handler threw`, err); }
    };
    const setState = (next) => { if (state !== next) { state = next; emit('onState', next); } };
    const isClosed = () => state === 'closed';   // read through a function: close() may run during any await
    const fail = (err) => {
      if (failed) return;
      failed = true;
      failReady(err);
      emit('onError', err);
    };
    /** The box took the stream: it sent an event, outlived the refusal window, or closed it normally. */
    const accept = () => {
      clearTimeout(acceptTimer);
      if (!failed) settleReady();   // a no-op once `ready` has settled
    };
    const finish = () => {
      clearTimeout(openTimer);
      clearTimeout(acceptTimer);
      clearTimeout(drainTimer);
      if (state === 'closed') return;
      setState('closed');
      failReady(abortError());   // closed before the box accepted it; a no-op once `ready` has settled
      settleDone();
    };

    const onMessage = (data) => {
      accept();
      if (typeof data !== 'string') {
        const pcm = toInt16(data);
        if (pcm && speech) emit('onAudio', { id: speech.id, rate: speech.rate, pcm });
        return;
      }
      let message;
      try { message = JSON.parse(data); } catch { return; }
      if (!message || typeof message !== 'object') return;
      if (message.type === 'partial') emit('onPartial', String(message.text ?? ''));
      else if (message.type === 'final') emit('onFinal', { id: String(message.id ?? ''), text: String(message.text ?? ''), lang: String(message.lang ?? ''), t0: Number(message.t0) || 0, t1: Number(message.t1) || 0 });
      else if (message.type === 'translation') emit('onTranslation', { id: String(message.id ?? ''), text: String(message.text ?? ''), lang: String(message.lang ?? ''), ms: Number(message.ms) || 0 });
      else if (message.type === 'audio') speech = { id: String(message.id ?? ''), rate: Number(message.rate) || 22050 };
      else if (message.type === 'audio-end') { speech = null; emit('onAudioEnd', { id: String(message.id ?? '') }); }
    };

    const onClose = (event) => {
      const code = Number(event?.code) || 1006;
      const reason = String(event?.reason || '');
      if (Object.hasOwn(ERROR_CODES, reason)) {
        const data = { url: baseUrl, op: 'stream', serverCode: reason, status: code };
        if (reason === 'unsupported_language') Object.assign(data, { engine: cached?.name || 'l10n box', kind: 'stt', lang: src, src, tgt: opts.tgt });
        fail(new AppError(ERROR_CODES[reason], `the box closed the stream: ${reason}`, data));
      } else if (!opened && state !== 'closed') {
        fail(unreachable('network'));
      } else if ((state === 'open' || state === 'ending') && code !== 1000 && code !== 1001) {
        fail(unreachable('connection-lost'));
      } else if (state === 'ending') {
        accept();   // ended and closed normally inside the refusal window
      }
      finish();
    };

    const transmit = (/** @type {Int16Array} */ samples) => {
      if (state === 'open') {
        if (socket.bufferedAmount > STREAM_MAX_BUFFERED) { dropped++; return; }
        socket.send(samples.buffer.byteLength === samples.byteLength ? samples.buffer : samples.slice().buffer);
        sent++;
      } else if (state === 'connecting') {
        queued.push(samples);
        if (queued.length > STREAM_MAX_QUEUED) { queued.shift(); dropped++; }
      }
    };

    (async () => {
      try {
        if (typeof WebSocketImpl !== 'function') throw new AppError('not-supported', 'WebSocket is not available', { feature: 'websocket' });
        const box = await info();
        if (!box.stt.streaming) throw new AppError('not-supported', `${box.name} does not stream`, { url: baseUrl, feature: 'stream', engine: box.name });
        const from = sttCode(box, src);
        const to = opts.tgt ? matchLanguage(box.mt.languages, opts.tgt) : null;
        if (!to) throw unsupported('mt', String(opts.tgt || ''), box, { src, tgt: opts.tgt });
        if (opts.speak && !matchLanguage(box.tts.languages, opts.tgt)) throw unsupported('tts', opts.tgt, box);
        if (isClosed()) return;
        socket = new WebSocketImpl(`${wsBase}/v1/stream?src=${encodeURIComponent(from)}&tgt=${encodeURIComponent(to)}&speak=${opts.speak ? 1 : 0}`);
        socket.binaryType = 'arraybuffer';
        openTimer = setTimeout(() => { fail(unreachable('timeout')); try { socket.close(); } catch { /* already closed */ } finish(); }, timeouts.connect);
        socket.onopen = () => {
          clearTimeout(openTimer);
          if (state !== 'connecting') { try { socket.close(1000); } catch { /* closing */ } return; }
          opened = true;
          setState('open');
          for (const samples of queued.splice(0)) transmit(samples);
          acceptTimer = setTimeout(accept, timeouts.accept);
        };
        socket.onmessage = (event) => onMessage(event.data);
        socket.onerror = () => {};   // 'close' follows and carries the details
        socket.onclose = onClose;
      } catch (err) {
        fail(err instanceof AppError ? err : unreachable('network', err));
        finish();
      }
    })();

    /** @param {Float32Array|Int16Array} samples */
    const push = (samples) => {
      if (state !== 'connecting' && state !== 'open') return false;
      const ints = samples instanceof Int16Array;
      let index = 0;
      while (index < samples.length) {
        const take = Math.min(frame.length - fill, samples.length - index);
        if (ints) frame.set(samples.subarray(index, index + take), fill);
        else for (let k = 0; k < take; k++) frame[fill + k] = toPcm16(samples[index + k]);
        fill += take;
        index += take;
        if (fill === frame.length) {
          transmit(frame);
          frame = new Int16Array(STREAM_FRAME_SAMPLES);   // the sent frame may still be queued by the socket
          fill = 0;
        }
      }
      return true;
    };
    const close = () => {
      if (state === 'closed') return;
      try { socket?.close(1000); } catch { /* not open yet */ }
      finish();
    };
    const end = () => {
      if (state === 'open') {
        if (fill) { transmit(frame.slice(0, fill)); fill = 0; }
        try { socket.send(JSON.stringify({ type: 'end' })); } catch { /* closing */ }
        setState('ending');
        drainTimer = setTimeout(close, timeouts.drain);
      } else if (state === 'connecting') {
        close();
      }
      return done;
    };

    return { ready, done, push, end, close, stats: () => ({ state, sent, dropped }) };
  }

  return {
    /** Normalised base URL ('' when none was given). */
    baseUrl,
    /** Mixed-content / Local Network Access situation of this page and this box. */
    access,
    /** Last known capabilities without a request (null before the first answer). @returns {BoxInfo|null} */
    get cached() { return cached; },
    /** False while the last exchange got no answer at all; true before anything was tried. */
    get reachable() { return !down; },
    info,
    health,
    supports,
    stt: { transcribe },
    mt: { translate },
    tts: { synthesize, speak, cancel },
    roomsUrl,
    rooms: { url: roomsUrl, speak: roomSpeak },
    stream,
    /** Request counters and the latest timings per stage ('stt' | 'mt' | 'tts'): server-reported and round-trip ms. */
    stats: () => ({ requests: counters.requests, failures: counters.failures, retries: counters.retries, last: { ...counters.last } }),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Text helpers for oversized translations
// ---------------------------------------------------------------------------------------------------------------

// Scripts written without spaces between words; the CJK ones also take no space between sentences.
const UNSPACED = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Thai}\\p{Script=Lao}\\p{Script=Khmer}\\p{Script=Myanmar}\\u3000-\\u303f\\uff00-\\uffef';
const CJK = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\u3000-\\u303f\\uff00-\\uffef';
const ENDS_UNSPACED = new RegExp(`[${UNSPACED}]$`, 'u');
const STARTS_UNSPACED = new RegExp(`^[${UNSPACED}]`, 'u');
const ENDS_CJK = new RegExp(`[${CJK}]$`, 'u');
const STARTS_CJK = new RegExp(`^[${CJK}]`, 'u');

/**
 * Where to cut a text in two, nearest the middle: at a sentence boundary; else after whitespace; else, in scripts
 * written without spaces, at a word boundary. Never inside a word or a run of Latin-like characters.
 * @param {string} text @returns {number} UTF-16 offset, 0 when the text cannot be cut
 */
function splitPoint(text) {
  const middle = text.length / 2;
  /** @param {'sentence'|'word'} granularity @param {(at: number) => boolean} accept */
  const nearest = (granularity, accept) => {
    let best = 0;
    for (const part of new Intl.Segmenter(undefined, { granularity }).segment(text)) {
      const at = part.index;
      if (at > 0 && Math.abs(at - middle) < Math.abs(best - middle) && accept(at)) best = at;
    }
    return best;
  };
  try {
    return nearest('sentence', () => true)
      || nearest('word', (at) => /\s/u.test(text[at - 1]))
      || nearest('word', (at) => ENDS_UNSPACED.test(text.slice(0, at)) && STARTS_UNSPACED.test(text.slice(at)));
  } catch {
    return 0;   // no Intl.Segmenter: the caller reports the text as too large
  }
}

/**
 * Join two translated pieces the way the source separated them.
 * @param {string} head @param {string} gap  whitespace between the pieces in the source ('' when there was none)
 * @param {string} tail
 */
function joinPieces(head, gap, tail) {
  const left = head.trimEnd();
  const right = tail.trimStart();
  if (!left || !right) return left + right;
  if (/[\r\n]/.test(gap)) return left + gap + right;                           // line and paragraph breaks stay
  if (ENDS_CJK.test(left) && STARTS_CJK.test(right)) return left + right;      // no spaces between CJK sentences
  if (gap) return left + gap + right;
  return ENDS_UNSPACED.test(left) && STARTS_UNSPACED.test(right) ? left + right : `${left} ${right}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Playback (browser)
// ---------------------------------------------------------------------------------------------------------------

/** @param {any} data @returns {Int16Array|null} little-endian PCM16 from a binary WebSocket frame */
function toInt16(data) {
  let bytes = null;
  if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
  else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (!bytes || bytes.byteLength < 2) return null;
  const count = bytes.byteLength >> 1;
  const view = new DataView(bytes.buffer, bytes.byteOffset, count * 2);
  const out = new Int16Array(count);
  for (let i = 0; i < count; i++) out[i] = view.getInt16(i * 2, true);
  return out;
}

/** @type {Promise<any>|null} */
let playerModule = null;
/** The shared WAV player of the PCM-producing engines, when the app ships one. */
function defaultPlayerLoader() {
  if (!playerModule) playerModule = import(TTS_AUDIO_MODULE).catch(() => null);
  return playerModule;
}

/** @type {BaseAudioContext|null} */
let sharedContext = null;

/**
 * Play a WAV file into `destination`.
 * @param {any} player  the tts-audio module, or null for the built-in player
 * @param {ArrayBuffer} wav
 * @param {AudioNode} [destination]
 * @returns {Promise<{done: Promise<void>, stop: () => void}>}
 */
async function startPlayback(player, wav, destination) {
  const external = player && (player.playWav || player.default?.playWav);
  if (typeof external === 'function') {
    const control = new AbortController();
    const done = Promise.resolve(external(wav, { destination, signal: control.signal })).then(() => undefined, (err) => {
      if (control.signal.aborted || err?.name === 'AbortError' || err?.code === 'aborted') return undefined;
      throw err;
    });
    return { done, stop: () => control.abort() };
  }
  return playBuffer(wav, destination);
}

/**
 * Built-in player: PCM16 is converted directly, anything else goes through decodeAudioData.
 * @param {ArrayBuffer} wav @param {AudioNode} [destination]
 * @returns {Promise<{done: Promise<void>, stop: () => void}>}
 */
async function playBuffer(wav, destination) {
  /** @type {any} */
  let context = destination?.context;
  if (!context) {
    const Context = /** @type {any} */ (globalThis).AudioContext || /** @type {any} */ (globalThis).webkitAudioContext;
    if (!Context) throw new AppError('not-supported', 'Web Audio is not available', { feature: 'web-audio' });
    context = sharedContext || (sharedContext = new Context());
  }
  if (context.state === 'suspended' && typeof context.resume === 'function') {
    // Without a user gesture resume() stays pending: give it a moment, then report instead of hanging.
    await Promise.race([Promise.resolve(context.resume()).catch(() => {}), new Promise((resolve) => setTimeout(resolve, 400))]);
    if (context.state === 'suspended') throw new AppError('tts-failed', 'audio output is suspended until the user interacts with the page', { reason: 'suspended' });
  }
  const meta = parseWav(wav);
  let buffer;
  if (meta.format === 1 && meta.bitsPerSample === 16) {
    if (!meta.frames) return { done: Promise.resolve(), stop: () => {} };
    buffer = context.createBuffer(meta.channels, meta.frames, meta.sampleRate);
    const view = new DataView(wav, meta.dataOffset, meta.frames * meta.channels * 2);
    for (let channel = 0; channel < meta.channels; channel++) {
      const out = buffer.getChannelData(channel);
      for (let i = 0; i < meta.frames; i++) out[i] = view.getInt16((i * meta.channels + channel) * 2, true) / 32768;
    }
  } else {
    try {
      buffer = await context.decodeAudioData(wav.slice(0));
    } catch {
      throw new AppError('tts-failed', 'the audio could not be decoded', { reason: 'decode' });
    }
  }
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.connect(destination || context.destination);
  let settle = () => {};
  /** @type {Promise<void>} */
  const done = new Promise((resolve) => { settle = () => resolve(undefined); });
  // The watchdog covers contexts that stop rendering mid-way (device lost, page frozen): never hang the pipeline.
  const watchdog = setTimeout(() => finish(), (buffer.duration || meta.seconds) * 1000 + 2000);
  function finish() {
    clearTimeout(watchdog);
    source.onended = null;
    try { source.disconnect(); } catch { /* already disconnected */ }
    settle();
  }
  source.onended = finish;
  source.start();
  return { done, stop: () => { try { source.stop(); } catch { /* not started */ } finish(); } };
}

// ---------------------------------------------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------------------------------------------

/**
 * Ask one URL whether a box lives there.
 * @param {string} baseUrl
 * @param {{timeoutMs?: number, signal?: AbortSignal, fetchImpl?: typeof fetch, page?: PageLocation|null}} [opts]
 * @returns {Promise<{ok: boolean, url: string, latencyMs: number, info: BoxInfo|null, code?: string, reason?: string}>}
 */
export async function probe(baseUrl, opts = {}) {
  const box = createBox({ baseUrl, fetchImpl: opts.fetchImpl, page: opts.page, permissions: null });
  const result = await box.health({ timeoutMs: opts.timeoutMs ?? TIMEOUTS.probe, signal: opts.signal });
  return { ok: result.ok, url: box.baseUrl, latencyMs: result.latencyMs, info: box.cached, code: result.code, reason: result.reason };
}

/**
 * Places worth probing, most specific first: the configured URL, the page's own origin (the box serves the app),
 * then the defaults.
 * @param {string} [configured] @param {PageLocation|null} [page]
 * @returns {string[]}
 */
export function boxCandidates(configured, page = currentPage()) {
  /** @type {string[]} */
  const list = [];
  for (const url of [configured, page?.origin, ...DEFAULT_BOX_URLS]) {
    const normal = normalizeBoxUrl(url);
    if (normal && !list.includes(normal)) list.push(normal);
  }
  return list;
}

/**
 * Find a box: probe every candidate at once and return the first reachable one in list order. A later candidate
 * wins only after every earlier one has failed or `graceMs` after it answered, so one dead address costs little.
 * @param {string[]} [candidates]  default: boxCandidates()
 * @param {{timeoutMs?: number, graceMs?: number, fetchImpl?: typeof fetch, page?: PageLocation|null}} [opts]
 * @returns {Promise<string|null>} base URL, or null when nothing answered
 */
export function discover(candidates = boxCandidates(), opts = {}) {
  const urls = [...new Set(candidates.map(normalizeBoxUrl).filter(Boolean))];
  if (!urls.length) return Promise.resolve(null);
  const graceMs = opts.graceMs ?? 250;
  const losers = new AbortController();
  return new Promise((resolve) => {
    /** @type {(boolean|undefined)[]} */
    const answers = urls.map(() => undefined);
    let settled = false;
    let grace = null;
    const settle = (/** @type {string|null} */ url) => {
      if (settled) return;
      settled = true;
      clearTimeout(grace);
      losers.abort();
      resolve(url);
    };
    const review = () => {
      const first = answers.indexOf(true);
      if (first < 0) {
        if (answers.every((answer) => answer === false)) settle(null);
      } else if (answers.slice(0, first).every((answer) => answer === false)) {
        settle(urls[first]);
      } else if (!grace) {
        grace = setTimeout(() => settle(urls[answers.indexOf(true)]), graceMs);
      }
    };
    urls.forEach((url, index) => {
      probe(url, { timeoutMs: opts.timeoutMs, fetchImpl: opts.fetchImpl, page: opts.page, signal: losers.signal })
        .then((result) => { answers[index] = result.ok; }, () => { answers[index] = false; })
        .then(review);
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Engine descriptors
// ---------------------------------------------------------------------------------------------------------------

/** @type {Map<string, Box>} */
const boxes = new Map();
/** @type {Box|null} */
let active = null;

/**
 * The shared client for a URL (one per box, so capabilities are fetched once).
 * @param {string} baseUrl
 * @returns {Box}
 */
export function boxFor(baseUrl) {
  const url = normalizeBoxUrl(baseUrl);
  let box = boxes.get(url);
  if (!box) {
    box = createBox({ baseUrl: url });
    boxes.set(url, box);
  }
  return box;
}

/**
 * Point the engine descriptors at a box: a URL (shared client), a box made with createBox, or null for none.
 * @param {string|Box|null|undefined} target
 * @returns {Box|null}
 */
export function useBox(target) {
  if (!target) active = null;
  else if (typeof target === 'string') active = normalizeBoxUrl(target) ? boxFor(target) : null;
  else active = target;
  return active;
}

/** The box the descriptors currently use. @returns {Box|null} */
export function currentBox() {
  return active;
}

/**
 * Keep the descriptors on the box configured in settings (`engines.boxUrl`), and read that box's capabilities
 * right away: until they are known the descriptors cannot tell which languages the box has, or that it is off.
 * @param {{get: (path: string) => any, subscribe: (path: string, fn: (value: any) => void) => () => void}} store
 * @param {{warm?: boolean}} [opts]  warm: false = do not contact the box until it is used
 * @returns {() => void} unsubscribe
 */
export function followStore(store, opts = {}) {
  const apply = () => {
    const box = useBox(store.get('engines.boxUrl') || null);
    if (box && opts.warm !== false) box.info().catch(() => {});
  };
  apply();
  return store.subscribe('engines.boxUrl', apply);
}

/** @returns {Box} */
function requireBox() {
  if (!active) throw new AppError('box-unreachable', 'no engine box is configured', { url: '', reason: 'not-configured' });
  return active;
}

/** Speech recognition on the box. */
export const sttBox = {
  id: 'box',
  kind: 'stt',
  where: 'box',
  needs: ['box'],
  /** Transcribes chunks (the session cuts microphone audio at pauses); 'auto' is checked per box in supports(). */
  modes: { transcribe: true, auto: true },
  /** @param {string} lang code or 'auto' */
  supports: (lang) => Boolean(active) && active.supports('stt', lang),
  /** @type {Box['stt']['transcribe']} */
  transcribe: async (audio, lang, opts) => requireBox().stt.transcribe(audio, lang, opts),
};

/** Translation on the box. */
export const mtBox = {
  id: 'box',
  kind: 'mt',
  where: 'box',
  needs: ['box'],
  /** @param {string} lang source (or the only language asked about) @param {string} [tgt] */
  supports: (lang, tgt) => Boolean(active) && active.supports('mt', lang, tgt),
  /** @type {Box['mt']['translate']} */
  translate: async (text, src, tgt, opts) => requireBox().mt.translate(text, src, tgt, opts),
};

/** Speech synthesis on the box, played through Web Audio (so it can be routed per ear / per device). */
export const ttsBox = {
  id: 'box',
  kind: 'tts',
  where: 'box',
  needs: ['box'],
  /** Renders through Web Audio and honours opts.destination. */
  routable: true,
  /** @param {string} lang */
  supports: (lang) => Boolean(active) && active.supports('tts', lang),
  /** @type {Box['tts']['synthesize']} */
  synthesize: async (text, lang, opts) => requireBox().tts.synthesize(text, lang, opts),
  /** @type {Box['tts']['speak']} */
  speak: async (text, lang, opts) => requireBox().tts.speak(text, lang, opts),
  cancel: () => { active?.tts.cancel(); },
};

/** The three descriptors. `registry.js` imports this module and registers them itself. */
export const engines = Object.freeze([sttBox, mtBox, ttsBox]);

/**
 * Register the descriptors by hand — only needed for a registry that did not load this module as a built-in
 * (or was cleared). Engines the registry already has are left alone.
 * @param {{registerEngine: (descriptor: any) => any, getEngine?: (kind: string, id: string) => any}} [registry]
 *   the registry module; default: `./registry.js`, imported lazily (never statically: it imports this module)
 * @returns {Promise<boolean>} true when at least one descriptor was added
 */
export async function registerBoxEngines(registry) {
  let target = registry;
  if (!target) {
    try { target = await import(REGISTRY_MODULE); } catch { return false; }
  }
  if (typeof target?.registerEngine !== 'function') return false;
  let added = false;
  for (const engine of engines) {
    try {
      if (typeof target.getEngine === 'function' && target.getEngine(engine.kind, engine.id)) continue;
      target.registerEngine(engine);
      added = true;
    } catch { /* the registry refused it: the exports above still work */ }
  }
  return added;
}
