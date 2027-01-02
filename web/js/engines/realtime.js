/**
 * Realtime speech-to-speech translation with Gemini Live Translate.
 *
 * Streams 16 kHz PCM to the Live API over a WebSocket and plays the translated 24 kHz speech as it arrives. One model
 * replaces the whole transcribe → translate → speak chain, so the listener hears the translation about a second
 * behind the speaker, with the speaker's pacing and intonation.
 *
 *   const live = engine.open({ target: 'hi', destination: router.node('a'), onTurn, onTranscript, onState, onError });
 *   await live.connect();                     // rejects with an AppError; nothing is sent before this
 *   await live.attachStream(micStream);       // or feed live.sendSamples(float32_16k) yourself
 *   live.setPaused(true);                     // mic ducked or muted: input is dropped, the session is kept alive
 *   await live.restart({ systemInstruction }); // a changed glossary needs a new session
 *   await live.drain(); live.close();
 *
 * Protocol notes (verified against the service documentation, January 2027):
 *  - `translationConfig` (and the optional `speechConfig`) live in `generationConfig`; the transcription toggles and
 *    `systemInstruction` are top-level setup keys. Everything is fixed at setup: a new target language, glossary
 *    instruction or voice means a new session (`restart`, `setTarget`).
 *  - The system instruction may only steer translation (terminology, register). The model does not convert units,
 *    currencies or number systems; the app localises quantities on the transcripts instead (l10n/adapt.js).
 *  - gemini-4-live-translate sessions last up to 60 minutes and the server refreshes its connections by itself, so
 *    `sessionResumption` and `contextWindowCompression` are only sent to the older preview model, which recycles its
 *    connection every ~10 minutes and needs the resume handle.
 *  - Before a session ends the server sends `goAway` (about 50 s ahead). The replacement socket is opened at once and
 *    swapped in when it is ready (make-before-break); the retiring socket keeps delivering its last sentence.
 *  - A session with no client message for 120 s is closed with code 1008 and no goAway. WebSocket pings do not count,
 *    so while the input is quiet (microphone paused or ducked) a 100 ms block of PCM silence is sent every 30 s. If
 *    the close happens anyway (a frozen tab), it is a routine reconnect, not an error.
 *  - The translate model is a continuous interpreter and may never send turnComplete, so a turn is also finalized on
 *    generationComplete, on interrupted and after a gap in the transcripts.
 *  - Input that pauses for more than a second must be flushed with `realtimeInput.audioStreamEnd`.
 *
 * Failures are AppError codes (core/util.js): 'key-missing', 'key-invalid', 'quota', 'network', 'timeout',
 * 'overloaded', 'unsupported-language', 'bad-request' (setup rejected), 'bad-response' (token endpoint),
 * 'session-lost', 'not-supported', 'aborted' (closed while connecting) and the non-fatal 'setup-degraded'.
 * `err.data.fatal` tells whether the session has ended.
 *
 * This module must not import registry.js statically (see the registry's header).
 */
import { AppError } from '../core/util.js';
import {
  SAMPLE_RATE, getAudioContext, openElementSession, openStreamSession,
  floatToPcm16, pcm16ToFloat, bytesToBase64, base64ToBytes, rmsOf,
} from '../audio/capture.js';
import { promptBlock } from '../l10n/glossary.js';

/** @typedef {import('../l10n/glossary.js').Term} Term */

/**
 * @typedef {Object} LanguageRegistry   the parts of core/languages.js this module reads
 * @property {(code: string) => ({code: string, s?: Record<string, string>}|null|undefined)} [getLang]
 * @property {(tag: string) => any} [resolveLang]
 * @property {(code: string, engine: string) => boolean} [supports]
 * @property {{code: string, s?: Record<string, string>}[]} [LANGUAGES]
 */

/**
 * The app's language registry maps app codes to each engine's own codes. It is loaded tolerantly so this engine still
 * works from its own table (SUPPORTED) in a build or a test without the registry.
 * @type {LanguageRegistry|null}
 */
const registry = await import(new URL('../core/languages.js', import.meta.url).href).catch(() => null);

/** The current model, and the preview it replaced (same protocol, manual session resumption). */
export const DEFAULT_MODEL = 'gemini-4-live-translate';
export const PREVIEW_MODEL = 'gemini-3.5-live-translate-preview';

/** Target languages the translate model documents, as the BCP-47 codes it expects. */
export const SUPPORTED = new Set(['af', 'ak', 'sq', 'am', 'ar', 'hy', 'az', 'eu', 'be', 'bn', 'bg', 'my', 'ca', 'zh-Hans', 'zh-Hant', 'hr', 'cs', 'da', 'nl', 'en', 'et', 'fil', 'fi', 'fr', 'gl', 'ka', 'de', 'el', 'gu', 'ha', 'he', 'hi', 'hu', 'is', 'id', 'it', 'ja', 'jv', 'kn', 'kk', 'km', 'rw', 'ko', 'lo', 'lv', 'lt', 'mk', 'ms', 'ml', 'mr', 'mn', 'ne', 'no', 'nb', 'fa', 'pl', 'pt-BR', 'pt-PT', 'pa', 'ro', 'ru', 'sr', 'sd', 'si', 'sk', 'sl', 'es', 'su', 'sw', 'sv', 'ta', 'te', 'th', 'tr', 'uk', 'ur', 'uz', 'vi', 'zu']);

/** App and legacy codes that differ from the model's. */
const LIVE_ALIASES = { 'zh-CN': 'zh-Hans', 'zh-SG': 'zh-Hans', 'zh-TW': 'zh-Hant', 'zh-HK': 'zh-Hant', zh: 'zh-Hans', pt: 'pt-BR', iw: 'he', tl: 'fil', in: 'id', jw: 'jv' };

/** @param {string} code @returns {{code: string, s?: Record<string, string>}|null} the registry's entry, if it has one */
function registryLang(code) {
  if (!registry?.getLang) return null;
  try {
    const direct = registry.getLang(code);
    if (direct) return direct;
    const resolved = registry.resolveLang?.(code);
    if (!resolved) return null;
    return typeof resolved === 'string' ? registry.getLang(resolved) || null : resolved;
  } catch {
    return null;
  }
}

/**
 * The code the translate model expects for an app language code ('zh-CN' → 'zh-Hans', 'pt' → 'pt-BR').
 * A code the model does not know is returned unchanged; ask `supports()` first.
 * @param {string} code @returns {string}
 */
export function toLiveCode(code) {
  const known = registryLang(code)?.s?.live;
  if (known) return known;
  if (LIVE_ALIASES[code]) return LIVE_ALIASES[code];
  if (SUPPORTED.has(code)) return code;
  const base = String(code || '').split('-')[0];
  return SUPPORTED.has(LIVE_ALIASES[base] || base) ? (LIVE_ALIASES[base] || base) : code;
}

/**
 * Can the model translate into this language? The language registry decides when it knows the language;
 * the documented table decides otherwise.
 * @param {string} code @returns {boolean}
 */
export function supports(code) {
  if (!code || code === 'auto') return false;
  const lang = registryLang(code);
  if (lang) return Boolean(lang.s?.live);
  return SUPPORTED.has(toLiveCode(code));
}

/** The app code for a language code the model reports ('zh-Hans', 'pt-BR', 'en-US'). @param {string} tag @returns {string} */
export function fromLiveCode(tag) {
  if (!tag) return '';
  const match = registry?.LANGUAGES?.find((lang) => lang?.s?.live === tag);
  if (match?.code) return match.code;
  return registryLang(tag)?.code || tag;
}

// ---------------------------------------------------------------------------------------------
// System instruction: terminology and register for the interpreter
// ---------------------------------------------------------------------------------------------

/** Glossary lines beyond this are left out: the instruction is read once per session and should stay small. */
const INSTRUCTION_MAX_TERMS = 60;

const REGISTER_LINES = {
  formal: 'Use a formal, polite register and the formal forms of address of the target language.',
  casual: 'Use a casual, friendly register and the familiar forms of address of the target language.',
};

/**
 * A compact system instruction for a Live Translate session: the glossary terms that apply to the language pair and
 * the register. Returns '' when there is nothing to say, so no instruction is sent.
 *
 * It only ever guides translation. It never asks for unit, currency or number-system conversion: the model does not
 * support that (such instructions are ignored or degrade the translation); the app localises quantities on the
 * transcripts instead.
 *
 * @param {{terms?: Term[], srcLang?: string, tgtLang?: string, formality?: 'auto'|'formal'|'casual', maxTerms?: number}} [input]
 * @returns {string}
 */
export function buildInstruction({ terms = [], srcLang, tgtLang, formality = 'auto', maxTerms = INSTRUCTION_MAX_TERMS } = {}) {
  const lines = [];
  const register = REGISTER_LINES[formality];
  if (register) lines.push(register);
  const source = srcLang && srcLang !== 'auto' ? srcLang : undefined;
  const glossary = Array.isArray(terms) && terms.length ? promptBlock(terms, { srcLang: source, tgtLang, max: maxTerms }) : '';
  if (glossary) lines.push(glossary);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------

const ENDPOINT = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const CONSTRAINED_ENDPOINT = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained';
const REST = 'https://generativelanguage.googleapis.com/v1beta';
const INPUT_RATE = SAMPLE_RATE;
const OUTPUT_RATE = 24000;
const CONNECT_TIMEOUT_MS = 15000;
/** Resume handles (preview model) stay valid for 2 h. */
const HANDLE_TTL_MS = 2 * 60 * 60 * 1000;
/** Audio is billed at 25 tokens per second, both directions. */
const TOKENS_PER_SECOND = 25;
/** Paid tier, USD per million tokens (unchanged from the preview model); the free tier is $0. */
const PRICE_PER_M = { input: 3.5, output: 21 };
/** The service closes a session that sent nothing for this long (code 1008, no goAway). */
const IDLE_TIMEOUT_MS = 120000;
/** Silence is sent once the client has been quiet for this long: three chances before the idle timeout. */
const KEEPALIVE_MS = 30000;
/** Samples of silence per keep-alive message (100 ms, the chunk size the service recommends). */
const KEEPALIVE_SAMPLES = INPUT_RATE / 10;
/** Input that stalls for longer than this is flushed with audioStreamEnd. */
const STALL_MS = 1200;
const WATCHDOG_MS = 400;
/** A transcript that stops growing for this long ends the turn. */
const FINALIZE_GAP_MS = 2000;
/** How long a retired socket may keep delivering its last sentence. */
const RETIRE_MS = 6000;
/** A socket that lived at least this long was a working session: its loss starts a fresh series of reconnects. */
const STABLE_MS = 5000;
const MAX_RECONNECTS = 6;
const MAX_TRANSIENT_RETRIES = 3;
const QUOTA_RE = /quota|resource.?exhausted|rate.?limit/i;
/** Failures worth another attempt; anything else (a refused key, a rejected setup) would fail the same way again. */
const TRANSIENT = ['network', 'timeout', 'overloaded'];

/** @param {string} model  true for models that need the client to resume sessions (the 3.5 preview) */
const usesManualResumption = (model) => /^gemini-3\.5-live-translate/.test(model);

const cancelled = () => new AppError('aborted', 'the live session was closed', { fatal: false });
const isCancelled = (err) => err instanceof AppError && err.code === 'aborted';

/** @param {{onopen: any, onmessage: any, onerror: any, onclose: any, close: Function}|null|undefined} ws @param {string} reason */
function closeQuietly(ws, reason) {
  if (!ws) return;
  ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
  try { ws.close(1000, reason); } catch { /* already closed */ }
}

/** @param {unknown} data @returns {any|null} */
function parseMessage(data) {
  let raw = data;
  if (data instanceof ArrayBuffer) raw = new TextDecoder().decode(data);
  else if (ArrayBuffer.isView(data)) raw = new TextDecoder().decode(/** @type {any} */ (data));
  if (typeof raw !== 'string') return null;
  try { return JSON.parse(raw); } catch { return null; }
}

/** Seconds in a protobuf Duration as it appears on the wire ('50s', {seconds: 50}, 50). @param {any} duration */
export function parseDuration(duration) {
  if (typeof duration === 'number') return duration;
  const match = /^([\d.]+)s$/.exec(duration || '');
  return match ? parseFloat(match[1]) : (duration?.seconds ? Number(duration.seconds) : 0);
}

let silenceBase64 = '';
/** 100 ms of PCM silence, base64. */
function silence() {
  silenceBase64 ||= bytesToBase64(new Uint8Array(KEEPALIVE_SAMPLES * 2));
  return silenceBase64;
}

// ---------------------------------------------------------------------------------------------
// The session
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {Object} Turn   one finalized utterance: what was heard and what was said, together
 * @property {string} input      transcript of the speech the model heard ('' when it produced output only)
 * @property {string} output     transcript of the translated speech ('' when the model stayed silent)
 * @property {string} inLang     app language code of the input (detected by the model; `source` until it reports one)
 * @property {string} outLang    app language code of the output (the target)
 * @property {'turnComplete'|'generationComplete'|'interrupted'|'silence'|'close'|'language-change'} by   what ended it
 * @property {number} seq        1, 2, 3 … per translator
 * @property {string} id         the translator's id (opts.id)
 *
 * @typedef {Object} RealtimeOptions
 * @property {string} target                  app language code to translate into, e.g. 'hi', 'zh-Hans'
 * @property {string} [source]                expected source language (a label for transcripts; the model detects it)
 * @property {boolean} [echoTarget=false]     re-speak input that is already in the target language
 * @property {AudioNode} [destination]        where the translated speech plays (default: the context's output), e.g.
 *                                            one ear of the OutputRouter
 * @property {string} [systemInstruction]     terminology and register (see buildInstruction); setup only
 * @property {string} [voice]                 preset voice name; default: the model mirrors each speaker's voice
 * @property {string} [id]                    names this session in callbacks and storage (e.g. 'a' / 'b')
 * @property {(turn: Turn) => void} [onTurn]  once per finalized turn, both texts together
 * @property {(update: {kind: 'input'|'output', text: string, final: boolean, lang: string, id: string}) => void} [onTranscript]
 *                                            the growing transcript of the current turn, then its final form
 * @property {(state: 'connecting'|'live'|'switching'|'reconnecting'|'closed', detail: Record<string, any>) => void} [onState]
 * @property {(err: AppError) => void} [onError]   err.data.fatal: the session ended and will not reconnect
 * @property {(usage: {secondsIn: number, secondsOut: number, tokens: number, estCostUsd: number, id: string}) => void} [onUsage]
 * @property {(rms: number) => void} [onLevel]      input level per 100 ms batch; 0 once when paused
 *
 * @typedef {Object} TranslatorDeps   credentials and injectables (the engine descriptor fills these in)
 * @property {string} [apiKey]                Gemini API key
 * @property {string} [tokenEndpoint]         URL that answers POST with {token, expires_at}: an ephemeral token minted
 *                                            by your server (server/token-server.js); used instead of the key when set
 * @property {string} [model]                 default DEFAULT_MODEL
 * @property {AudioContext} [audioContext]    default: the app's shared context (audio/capture.js)
 * @property {string} [endpoint]              WebSocket URL override, for tests against a mock
 * @property {typeof fetch} [fetchImpl]
 * @property {typeof WebSocket} [WebSocketImpl]
 * @property {() => number} [now]             monotonic milliseconds (default performance.now)
 * @property {Pick<Storage, 'getItem'|'setItem'|'removeItem'>|null} [storage]   where the preview model's resume handle
 *                                            is kept across a reload (default sessionStorage)
 * @property {boolean} [persistHandle=true]
 * @property {number} [keepAliveMs=30000]     quiet time after which silence is sent; 0 turns the keep-alive off
 * @property {(text: string, final: boolean, lang: string) => void} [onInputText]    v1 callbacks, still honoured
 * @property {(text: string, final: boolean, lang: string) => void} [onOutputText]
 *
 * @typedef {{ws: WebSocket, done: boolean, signature: string, readyAt: number}} Link   one socket and its setup
 */

export class RealtimeTranslator {
  static DEFAULT_MODEL = DEFAULT_MODEL;
  static PREVIEW_MODEL = PREVIEW_MODEL;
  static ENDPOINT = ENDPOINT;
  static CONSTRAINED_ENDPOINT = CONSTRAINED_ENDPOINT;
  static INPUT_RATE = INPUT_RATE;
  static OUTPUT_RATE = OUTPUT_RATE;
  static IDLE_TIMEOUT_MS = IDLE_TIMEOUT_MS;
  static KEEPALIVE_MS = KEEPALIVE_MS;
  static SUPPORTED = SUPPORTED;
  static toLiveCode = toLiveCode;
  static supports = supports;
  static parseDuration = parseDuration;

  /** @param {RealtimeOptions & TranslatorDeps & {targetLang?: string, echoTargetLanguage?: boolean}} opts */
  constructor(opts) {
    this.opts = opts || /** @type {any} */ ({});
    this.id = String(this.opts.id ?? '');
    this.model = this.opts.model || DEFAULT_MODEL;
    this.endpoint = this.opts.endpoint || null;
    /** The session configuration; every field is fixed at setup. */
    this.cfg = {
      target: this.opts.target || this.opts.targetLang || '',
      source: this.opts.source || '',
      echoTarget: Boolean(this.opts.echoTarget ?? this.opts.echoTargetLanguage),
      systemInstruction: String(this.opts.systemInstruction || '').trim(),
      voice: String(this.opts.voice || '').trim(),
    };
    this.now = this.opts.now || (() => performance.now());
    this.keepAliveMs = Number.isFinite(this.opts.keepAliveMs) ? Math.max(0, Number(this.opts.keepAliveMs)) : KEEPALIVE_MS;

    /** @type {Link|null} */ this.link = null;       // the active socket
    /** @type {Link|null} */ this.retiring = null;   // old socket still delivering its last sentence after a swap
    /** @type {Link|null} */ this.opening = null;    // socket whose setup is in flight
    this.ready = false;
    this.active = false;      // intent: keep the session alive
    this.closed = false;      // close() ran: callbacks go quiet
    /** @type {'connecting'|'live'|'switching'|'reconnecting'|'closed'} */
    this.state = 'closed';
    this.gen = 0;             // bumped by close(); in-flight opens from an older generation are discarded
    /** @type {Promise<void>|null} */ this.rolling = null;
    this.rolloverAgain = false;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.retireTimer = null;
    /** @type {string|null} */ this.resumeHandle = null;
    /** @type {'full'|'minimal'} 'minimal' once the server rejected the optional setup fields */
    this.setupMode = 'full';
    /** Which dropped fields the app has been told about (one 'setup-degraded' per set). */
    this.degradedReported = '';
    /** @type {{value: string, expiresAt: number}|null} cached ephemeral token */
    this.token = null;

    this.inText = ''; this.inLang = '';
    this.outText = ''; this.outLang = '';
    this.finalizeTimer = null;
    this.turns = 0;

    this.paused = false;
    this.streaming = false;   // audio sent since the last audioStreamEnd
    this.lastSendAt = 0;      // last audio message
    this.lastClientAt = 0;    // last message of any kind (what the service's idle timer watches)
    this.watchdog = null;
    /** @type {{resolve: (why: any) => void, timer: any, idleTimer: any, received: boolean, completed: boolean}|null} */
    this.drainState = null;

    /** @type {AudioContext|null} */ this.ctx = this.opts.audioContext || null;
    /** @type {AudioNode|null} */ this.destination = this.opts.destination || null;
    /** @type {GainNode|null} */ this.gain = null;
    this.playback = true;
    this.nextStart = 0;
    /** @type {Set<AudioBufferSourceNode>} */ this.scheduled = new Set();
    /** @type {import('../audio/capture.js').CaptureSession|null} */ this.capture = null;

    this.usage = { secondsIn: 0, secondsOut: 0, tokens: 0 };
    this.usageReportedAt = -Infinity;
    this.usageDirty = false;
    this.stats = {
      chunksSent: 0, audioChunksReceived: 0, reconnects: 0, rollovers: 0, audioStreamEnds: 0,
      keepAlives: 0, idleCloses: 0, turns: 0, finalizedBy: /** @type {Record<string, number>} */ ({}),
    };

    if (this.ctx) this._output();
    this._loadHandle();
  }

  // ---------------------------------------------------------------------------
  // Connection lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Open the session. Resolves once the server acknowledged the setup; rejects with an AppError.
   * @returns {Promise<void>}
   */
  async connect() {
    if (this.closed) throw cancelled();
    if (this.active) return;
    this._checkEnvironment();
    this._checkTarget(this.cfg.target);
    if (!this.opts.apiKey && !this.opts.tokenEndpoint) {
      throw new AppError('key-missing', 'Gemini Live needs an API key or a token endpoint', { engine: 'gemini-live', needs: ['gemini-token'], fatal: true });
    }
    this.active = true;
    this.reconnectAttempts = 0;
    const gen = this.gen;
    this._state('connecting');
    try {
      this._output();
      await this._preflight();
      const link = await this._openWithFallback();
      if (gen !== this.gen || !this.active) { closeQuietly(link.ws, 'client closed'); throw cancelled(); }
      this.link = link;
      this._afterSocketReady();
    } catch (err) {
      if (gen === this.gen && !this.closed) {
        this.active = false;
        this._state('closed', { reason: err?.code || 'generic' });
      }
      if (err instanceof AppError && err.code !== 'aborted') err.data.fatal = true;
      throw err;
    }
  }

  _checkEnvironment() {
    if (typeof this._socketImpl() !== 'function') {
      throw new AppError('not-supported', 'WebSocket is not available', { feature: 'websocket', fatal: true });
    }
  }

  /** @param {string} target */
  _checkTarget(target) {
    if (!supports(target)) {
      throw new AppError('unsupported-language', `Gemini Live cannot translate into ${target || '(none)'}`, { lang: target, engine: 'gemini-live', fatal: true });
    }
  }

  _socketImpl() { return this.opts.WebSocketImpl || globalThis.WebSocket; }
  _fetch() { return this.opts.fetchImpl || globalThis.fetch; }

  /** A REST call that fails fast with a clear reason; WebSocket handshake errors are opaque. */
  async _preflight() {
    if (this.endpoint || this.opts.tokenEndpoint || !this.opts.apiKey) return;
    let res;
    try {
      res = await this._fetch()(`${REST}/models?pageSize=1`, { headers: { 'x-goog-api-key': this.opts.apiKey } });
    } catch {
      return; // offline or blocked: let the socket report it
    }
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      throw new AppError('key-invalid', 'Gemini rejected the API key', { engine: 'gemini-live', status: res.status });
    }
  }

  /** The WebSocket URL with its credential: the API key, or an ephemeral token from the token endpoint. */
  async _credentials() {
    const withParam = (base, name, value) => `${base}${base.includes('?') ? '&' : '?'}${name}=${encodeURIComponent(value)}`;
    if (!this.opts.tokenEndpoint) return withParam(this.endpoint || ENDPOINT, 'key', this.opts.apiKey || '');

    // A token starts one session. Resuming a session (preview model) does not consume a use, and a fresh token would
    // fork the session's identity, so the token is reused while a resume handle exists; a new session gets a new one.
    const reusable = this.token && this.resumeHandle && this.token.expiresAt - Date.now() > 60000;
    if (!reusable) {
      let res;
      try {
        // Default credentials mode: cookies reach a same-origin endpoint, and a cross-origin one answering '*' works.
        res = await this._fetch()(this.opts.tokenEndpoint, { method: 'POST' });
      } catch (err) {
        throw new AppError('network', `token endpoint unreachable: ${err?.message || err}`, { stage: 'token' });
      }
      if (!res.ok) {
        const code = res.status === 401 || res.status === 403 ? 'key-invalid' : res.status === 429 ? 'quota' : 'bad-response';
        throw new AppError(code, `token endpoint answered ${res.status}`, { stage: 'token', status: res.status });
      }
      const data = await res.json().catch(() => null);
      if (!data?.token) throw new AppError('bad-response', 'token endpoint returned no token', { stage: 'token' });
      const expiresAt = Date.parse(data.expires_at || data.expiresAt || '') || Date.now() + 25 * 60 * 1000;
      this.token = { value: String(data.token), expiresAt };
    }
    return withParam(this.endpoint || CONSTRAINED_ENDPOINT, 'access_token', this.token.value);
  }

  /**
   * Open a socket and resolve once the server acknowledges setup.
   *  - closed with 1007 before that: the setup was rejected. Give up a stale resume handle first, then the optional
   *    fields (a glossary instruction or voice the server refuses must not cost the user the whole session).
   *  - closed with 1008: the credential was refused. A token gets one more try with a fresh one.
   *  - anything else is transient and retried with backoff.
   * @returns {Promise<Link>}
   */
  async _openWithFallback() {
    let transientTries = 0;
    let freshTokenTried = false;
    for (;;) {
      if (!this.active) throw cancelled();
      try {
        return await this._openSocket();
      } catch (err) {
        if (isCancelled(err)) throw err;
        if (!this.active) throw cancelled();
        const closeCode = err?.closeCode;
        const reason = String(err?.closeReason || '');
        if (closeCode === 1007) {
          if (this.resumeHandle && this.setupMode === 'full') {
            this.resumeHandle = null;
            this._saveHandle();
            this._state('connecting', { reason: 'resume-failed' });
          } else if (this.setupMode === 'full' && this._droppedInMinimal().length) {
            this.setupMode = 'minimal';
          } else {
            const language = /language/i.test(reason);
            throw new AppError(language ? 'unsupported-language' : 'bad-request', `the live session setup was rejected: ${reason}`,
              { engine: 'gemini-live', closeCode, reason, ...(language ? { lang: this.cfg.target } : {}) });
          }
        } else if (closeCode === 1008) {
          if (this.opts.tokenEndpoint && !freshTokenTried) {
            freshTokenTried = true;
            this.token = null;
          } else {
            const model = /model|not.?found/i.test(reason);
            throw new AppError(model ? 'bad-request' : 'key-invalid', `the live session was refused: ${reason}`,
              { engine: 'gemini-live', closeCode, reason, ...(model ? { field: 'model' } : {}) });
          }
        } else if (closeCode === 1011 && QUOTA_RE.test(reason)) {
          throw new AppError('quota', 'Gemini quota exceeded', { engine: 'gemini-live', closeCode, reason });
        } else if (err instanceof AppError && !TRANSIENT.includes(err.code)) {
          throw err; // the token endpoint said no: retrying will not change its mind
        } else if (transientTries < MAX_TRANSIENT_RETRIES) {
          const delayMs = 500 * 2 ** transientTries++;
          this._state(this.state, { reason: 'retry', delayMs, attempt: transientTries });
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        } else if (err instanceof AppError) {
          throw err;
        } else {
          throw new AppError(closeCode === 1011 ? 'overloaded' : 'network', `could not open the live session (${closeCode ?? 'no close code'} ${reason})`.trim(),
            { engine: 'gemini-live', closeCode, reason });
        }
      }
    }
  }

  /** @returns {Promise<Link>} */
  _openSocket() {
    const gen = this.gen;
    return new Promise((resolve, reject) => {
      this._credentials().then((url) => {
        if (gen !== this.gen || !this.active) { reject(cancelled()); return; }
        const Socket = this._socketImpl();
        /** @type {WebSocket} */ let ws;
        try {
          ws = new Socket(url);
        } catch (err) {
          reject(new AppError('network', `could not open a WebSocket: ${err?.message || err}`, { stage: 'socket' }));
          return;
        }
        ws.binaryType = 'arraybuffer'; // decoded synchronously, so message order is preserved
        /** @type {Link} */
        const link = { ws, done: false, signature: '', readyAt: 0 };
        this.opening = link;

        const settle = () => {
          clearTimeout(timeout);
          if (this.opening === link) this.opening = null;
        };
        const timeout = setTimeout(() => {
          if (link.done) return;
          closeQuietly(ws, 'connect timeout');
          settle();
          reject(new AppError('timeout', 'the Live API did not answer in time', { engine: 'gemini-live', stage: 'setup' }));
        }, CONNECT_TIMEOUT_MS);

        ws.onopen = () => {
          link.signature = this._signature();
          ws.send(JSON.stringify(this._setupMessage()));
        };
        ws.onmessage = (event) => {
          const msg = parseMessage(event.data);
          if (!msg) return;
          if (msg.setupComplete !== undefined && !link.done) {
            link.done = true;
            settle();
            if (gen !== this.gen || !this.active) {
              closeQuietly(ws, 'client closed');
              reject(cancelled());
              return;
            }
            resolve(link);
            return;
          }
          if (link === this.link) this._handle(msg);
          else if (link === this.retiring) this._handle(msg, true);
          else if (msg.sessionResumptionUpdate) this._handle({ sessionResumptionUpdate: msg.sessionResumptionUpdate });
          // Anything else from a socket that is not (or no longer) the active one is ignored.
        };
        ws.onerror = () => { /* onclose carries the detail */ };
        ws.onclose = (event) => {
          if (!link.done) {
            settle();
            if (gen !== this.gen || !this.active) { reject(cancelled()); return; }
            reject(Object.assign(new Error('closed before setup completed'), { closeCode: event.code, closeReason: event.reason }));
            return;
          }
          if (link === this.link) this._onActiveClose(event, link);
          else if (link === this.retiring) this._retireDone();
        };
      }, reject);
    });
  }

  _afterSocketReady() {
    const now = this.now();
    this.ready = true;
    this.streaming = false;
    this.link.readyAt = now;
    this.lastClientAt = now; // the setup message counts as client activity
    const dropped = this.setupMode === 'minimal' ? this._droppedInMinimal() : [];
    this._state('live', dropped.length ? { degraded: dropped } : {});
    if (dropped.length && this.degradedReported !== dropped.join()) {
      this.degradedReported = dropped.join();
      this._error(new AppError('setup-degraded', 'the server refused optional session settings; continuing without them', { dropped, fatal: false }));
    }
    if (!this.watchdog) this.watchdog = setInterval(() => this._tick(), WATCHDOG_MS);
    // Settings changed while this socket was connecting: its setup is stale.
    if (this.link.signature !== this._signature()) this._rollover('settings');
  }

  /** What distinguishes one setup from another, for detecting a stale socket. */
  _signature() {
    const { target, echoTarget, systemInstruction, voice } = this.cfg;
    return JSON.stringify([toLiveCode(target), echoTarget, systemInstruction, voice]);
  }

  /** Optional setup fields a 'minimal' setup leaves out for the current configuration. @returns {string[]} */
  _droppedInMinimal() {
    const full = this._setupMessage('full').setup;
    const minimal = this._setupMessage('minimal').setup;
    const dropped = Object.keys(full).filter((key) => !(key in minimal));
    if (full.generationConfig.speechConfig && !minimal.generationConfig.speechConfig) dropped.push('voice');
    return dropped;
  }

  /**
   * The first message on a socket.
   * @param {'full'|'minimal'} [mode]
   * @returns {{setup: Record<string, any>}}
   */
  _setupMessage(mode = this.setupMode) {
    const { target, echoTarget, systemInstruction, voice } = this.cfg;
    const optional = mode !== 'minimal';
    const manual = usesManualResumption(this.model);
    /** @type {Record<string, any>} */
    const generationConfig = {
      responseModalities: ['AUDIO'],
      translationConfig: { targetLanguageCode: toLiveCode(target), echoTargetLanguage: echoTarget },
    };
    // Preset voices belong to the extended voice library of gemini-4-live-translate; the preview model has none.
    if (voice && optional && !manual) generationConfig.speechConfig = { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } };
    /** @type {Record<string, any>} */
    const setup = { model: `models/${this.model}` };
    if (systemInstruction && optional) setup.systemInstruction = { parts: [{ text: systemInstruction }] };
    setup.generationConfig = generationConfig;
    setup.inputAudioTranscription = {};
    setup.outputAudioTranscription = {};
    if (manual && optional) {
      setup.sessionResumption = this.resumeHandle ? { handle: this.resumeHandle } : {};
      // Lifts the preview model's 15-minute audio cap. Small explicit bounds keep each compression cheap and stop
      // per-turn billing (which re-reads the whole context) from growing first; translation needs no long history.
      // 25 600 tokens ≈ 17 min of audio.
      setup.contextWindowCompression = { triggerTokens: 25600, slidingWindow: { targetTokens: 12800 } };
    }
    return { setup };
  }

  /**
   * Open the replacement socket now and swap when it is ready. On a server-initiated recycle (and a restart that keeps
   * the language) the old socket is kept as `retiring` so the sentence it was translating still arrives; when the
   * target language changes it is closed at once. A change that arrives mid-swap runs one more swap afterwards.
   * @param {string} reason @param {{graceful?: boolean}} [options]
   * @returns {Promise<void>} settles when the swap (and any follow-up) ended, successfully or not
   */
  _rollover(reason, { graceful = false } = {}) {
    if (!this.active) return Promise.resolve();
    if (this.rolling) { this.rolloverAgain = true; return this.rolling; }
    const run = async () => {
      let why = reason;
      let gentle = graceful;
      for (;;) {
        this.rolloverAgain = false;
        await this._rolloverOnce(why, gentle);
        // With no live socket the reconnect path (already armed) applies the current settings; a second opener
        // here would race it.
        if (!this.rolloverAgain || !this.link || !this.active) break;
        why = 'settings';
        gentle = false;
      }
    };
    this.rolling = run().finally(() => { this.rolling = null; this.rolloverAgain = false; });
    return this.rolling;
  }

  /** @param {string} reason @param {boolean} graceful */
  async _rolloverOnce(reason, graceful) {
    const old = this.link;
    this._state('switching', { reason });
    try {
      const next = await this._openWithFallback();
      if (!this.active) { closeQuietly(next.ws, 'client closed'); return; }
      this.link = next;
      this.stats.rollovers++;
      if (old && old !== next) {
        if (graceful) this._retire(old);
        else closeQuietly(old.ws, reason);
      }
      this._afterSocketReady();
    } catch (err) {
      if (isCancelled(err) || !this.active) return;
      const stale = this.link;
      if (stale) {
        // The old socket is healthy but the new settings never took effect: drop it so the ordinary reconnect
        // applies them (it reads the current configuration). A refusal that a retry cannot cure ends the session
        // below and is reported there, once.
        if (TRANSIENT.includes(err?.code)) {
          err.data = { ...err.data, fatal: false, during: reason };
          this._error(err);
        }
        this.link = null;
        this.ready = false;
        this.streaming = false;
        closeQuietly(stale.ws, reason);
        this._finalize('close');
      }
      // Otherwise the old socket died while the replacement was connecting.
      this._scheduleReconnect({ code: 0, reason: err?.code || '' }, { cause: err });
    }
  }

  /** @param {Link} link */
  _retire(link) {
    if (this.retiring) this._retireDone();
    this.retiring = link;
    link.ws.onerror = null;
    this.retireTimer = setTimeout(() => { if (this.retiring === link) this._retireDone(); }, RETIRE_MS);
  }

  _retireDone() {
    clearTimeout(this.retireTimer);
    const link = this.retiring;
    this.retiring = null;
    if (link) closeQuietly(link.ws, 'retired');
  }

  /** @param {{code: number, reason?: string}} event @param {Link} link */
  _onActiveClose(event, link) {
    const now = this.now();
    this.ready = false;
    this.streaming = false;
    this.link = null;
    this._flushPlayback();
    this._finalize('close');
    if (!this.active) { this._state('closed', { reason: 'closed' }); return; }
    if (this.rolling) { this._state('switching', { reason: 'closed-early' }); return; } // the replacement is on its way
    const stable = now - link.readyAt >= STABLE_MS;
    if (stable) this.reconnectAttempts = 0;
    // 1008 on a working session is routine: the idle timeout, or a goAway deadline that passed.
    const idle = event.code === 1008 && (/inactiv/i.test(event.reason || '') || now - this.lastClientAt >= IDLE_TIMEOUT_MS - 5000);
    if (idle) this.stats.idleCloses++;
    this._scheduleReconnect(event, { routine: event.code === 1008 && stable, idle });
  }

  /**
   * @param {{code: number, reason?: string}} event
   * @param {{routine?: boolean, idle?: boolean, cause?: AppError}} [how]
   */
  _scheduleReconnect(event, { routine = false, idle = false, cause } = {}) {
    const data = { engine: 'gemini-live', closeCode: event.code, reason: event.reason || '' };
    if (event.code === 1011 && QUOTA_RE.test(event.reason || '')) {
      this._giveUp(new AppError('quota', 'Gemini quota exceeded', data));
      return;
    }
    if (cause && !TRANSIENT.includes(cause.code)) {
      this._giveUp(cause); // refused credentials, a rejected setup: another attempt would fail the same way
      return;
    }
    if (this.reconnectAttempts >= MAX_RECONNECTS) {
      this._giveUp(new AppError('session-lost', 'the live session was lost and could not be restored', data));
      return;
    }
    const delayMs = routine ? 0 : 500 * 2 ** this.reconnectAttempts;
    this.reconnectAttempts++;
    this.stats.reconnects++;
    this._state('reconnecting', { reason: idle ? 'idle' : routine ? 'expired' : 'dropped', delayMs, attempt: this.reconnectAttempts, closeCode: event.code });
    clearTimeout(this.reconnectTimer);
    const gen = this.gen;
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (!this.active || this.link || this.rolling) return; // a rollover may have completed meanwhile
      try {
        const link = await this._openWithFallback();
        if (gen !== this.gen || !this.active || this.link) { closeQuietly(link.ws, 'client closed'); return; }
        this.link = link;
        this._afterSocketReady();
      } catch (err) {
        if (isCancelled(err)) return;
        this._giveUp(err instanceof AppError ? err : new AppError('session-lost', String(err?.message || err), data));
      }
    }, delayMs);
  }

  /** @param {AppError} err */
  _giveUp(err) {
    this.active = false;
    this.ready = false;
    clearInterval(this.watchdog); this.watchdog = null;
    clearTimeout(this.reconnectTimer); this.reconnectTimer = null;
    this._resolveDrain('closed');
    err.data = { ...err.data, fatal: true };
    this._error(err);
    this._state('closed', { reason: err.code });
  }

  /** End the session. The pending turn is delivered first; the resume handle is dropped. Safe to call twice. */
  close() {
    if (this.closed) return;
    this.active = false;
    this.gen++;
    clearTimeout(this.reconnectTimer); this.reconnectTimer = null;
    clearInterval(this.watchdog); this.watchdog = null;
    this._finalize('close');
    this._resolveDrain('closed');
    this._flushPlayback();
    this.detachInput();
    // Detach first: the close event fires later and must not report state for a session the app has moved past.
    closeQuietly(this.link?.ws, 'client closed');
    closeQuietly(this.retiring?.ws, 'client closed');
    // The in-flight socket keeps its handlers so its promise settles (as cancelled).
    if (this.opening) { try { this.opening.ws.close(1000, 'client closed'); } catch { /* not open yet */ } }
    clearTimeout(this.retireTimer);
    this.link = this.retiring = null;
    this.ready = false;
    this.resumeHandle = null;
    this._saveHandle();
    this._reportUsage(true);
    this._state('closed', { reason: 'closed' });
    this.closed = true;
    if (this.gain) { try { this.gain.disconnect(); } catch { /* not connected */ } }
  }

  // ---------------------------------------------------------------------------
  // Configuration. Everything is fixed at setup, so a change means a new socket.
  // A change while a socket is still connecting is applied by _afterSocketReady,
  // which compares the setup it sent with the current configuration.
  // ---------------------------------------------------------------------------

  /**
   * Start a new session with changed settings: a new glossary instruction, voice, target language. The old session's
   * resume handle is dropped (this is a new session, not a continuation). When the language stays the same, the
   * sentence being translated still arrives from the old session.
   * @param {Partial<Pick<RealtimeOptions, 'target'|'source'|'echoTarget'|'systemInstruction'|'voice'>> & {force?: boolean}} [options]
   *   force: restart even when nothing changed
   * @returns {Promise<void>} resolves when the new session is live or the attempt ended; failures go to onError and
   *   the ordinary reconnect takes over
   */
  async restart(options = {}) {
    if (this.closed) throw cancelled();
    const before = this._signature();
    const previousTarget = this.cfg.target;
    if (options.target !== undefined && options.target !== previousTarget) {
      this._checkTarget(options.target);
      this._finalize('language-change'); // the turn in progress belongs to the old language
      this.cfg.target = options.target;
    }
    if (options.source !== undefined) this.cfg.source = options.source || '';
    if (options.echoTarget !== undefined) this.cfg.echoTarget = Boolean(options.echoTarget);
    if (options.systemInstruction !== undefined) this.cfg.systemInstruction = String(options.systemInstruction || '').trim();
    if (options.voice !== undefined) this.cfg.voice = String(options.voice || '').trim();
    const changed = before !== this._signature();
    if (changed || options.force) {
      this.setupMode = 'full'; // the new settings deserve a fresh try
      this.degradedReported = '';
      this.resumeHandle = null;
      this._saveHandle();
    }
    if (!this.active) return this.connect();
    if (!changed && !options.force) return undefined;
    const sameLanguage = previousTarget === this.cfg.target;
    // Not live yet (connecting, or between reconnect attempts): the socket being opened reads this configuration,
    // or is found stale by _afterSocketReady.
    if (!this.ready) return this.rolling || undefined;
    return this._rollover('restart', { graceful: sameLanguage });
  }

  /** Change the target language mid-session. @param {string} code */
  setTarget(code) {
    if (code === this.cfg.target) return;
    this._checkTarget(code);
    this._finalize('language-change'); // the turn in progress belongs to the old language
    this.cfg.target = code;
    if (this.ready) this._rollover('target');
  }

  /** @param {boolean} enabled */
  setEchoTarget(enabled) {
    if (Boolean(enabled) === this.cfg.echoTarget) return;
    this.cfg.echoTarget = Boolean(enabled);
    if (this.ready) this._rollover('echo');
  }

  /** v1 names. */
  setTargetLang(code) { this.setTarget(code); }
  setEchoTargetLanguage(enabled) { this.setEchoTarget(enabled); }

  // ---------------------------------------------------------------------------
  // Outbound audio: Float32 @ 16 kHz → PCM16 → base64 → realtimeInput
  // ---------------------------------------------------------------------------

  /** Capture a MediaStream (microphone, shared tab) into the session. The stream's tracks stay the caller's to stop. */
  attachStream(stream) {
    return this._attach((options) => openStreamSession(stream, options));
  }

  /**
   * Capture a <video>/<audio> element into the session (see capture.js openElementSession).
   * @param {HTMLMediaElement} mediaEl @param {{destination?: AudioNode, originalVolume?: number}} [options]
   */
  attachElement(mediaEl, options = {}) {
    return this._attach((base) => openElementSession(mediaEl, { ...options, ...base }));
  }

  /** @param {(options: import('../audio/capture.js').CaptureOptions) => Promise<import('../audio/capture.js').CaptureSession>} open */
  async _attach(open) {
    if (this.closed) throw cancelled();
    this.detachInput();
    const session = await open({ context: this._context(), onSamples: (samples) => this.sendSamples(samples) });
    if (this.closed) { session.close(); throw cancelled(); }
    this.detachInput();
    this.capture = session;
    session.setMuted(this.paused);
    return session;
  }

  /** Stop capturing the attached input (close() does this too). */
  detachInput() {
    const session = this.capture;
    this.capture = null;
    if (session) { try { session.close(); } catch { /* already closed */ } }
  }

  /**
   * Pause or resume the input: while the app itself speaks (ducking), while the user muted the microphone, while a
   * video is paused. Paused input is dropped and the server is told the stream ended; the session stays open and is
   * kept alive with silence.
   * @param {boolean} paused
   */
  setPaused(paused) {
    const next = Boolean(paused);
    if (next === this.paused) return;
    this.paused = next;
    if (this.capture) this.capture.setMuted(next);
    if (next) {
      this.endAudioStream();
      if (!this.closed) this.opts.onLevel?.(0);
    }
  }

  _canSend() {
    return this.ready && this.link && this.link.ws.readyState === 1; // WebSocket.OPEN
  }

  /** @param {Float32Array} float32  mono samples at 16 kHz; 100 ms batches suit the service best */
  sendSamples(float32) {
    if (this.paused || this.closed || !float32?.length) return;
    this.opts.onLevel?.(rmsOf(float32));
    if (!this._canSend()) return;
    this._sendAudio(bytesToBase64(floatToPcm16(float32)), float32.length / INPUT_RATE);
    this.stats.chunksSent++;
  }

  /** @param {string} base64 @param {number} seconds */
  _sendAudio(base64, seconds) {
    this.link.ws.send(JSON.stringify({ realtimeInput: { audio: { mimeType: `audio/pcm;rate=${INPUT_RATE}`, data: base64 } } }));
    this.streaming = true;
    this.lastSendAt = this.lastClientAt = this.now();
    this._addUsage(seconds, 0);
  }

  /** Tell the server the input paused (mute, ducking, a paused video) so what it has buffered is translated now. */
  endAudioStream() {
    if (!this.streaming || !this._canSend()) return;
    this.link.ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
    this.streaming = false;
    this.lastClientAt = this.now();
    this.stats.audioStreamEnds++;
  }

  /** Every 400 ms: flush stalled input, and keep a quiet session from being closed for inactivity. */
  _tick() {
    if (!this._canSend()) return;
    const now = this.now();
    if (this.streaming && now - this.lastSendAt > STALL_MS) this.endAudioStream();
    if (this.keepAliveMs > 0 && now - this.lastClientAt >= this.keepAliveMs) {
      // Billed like any input audio: 0.1 s per 30 s of quiet. The stall check above ends the stream again.
      this._sendAudio(silence(), KEEPALIVE_SAMPLES / INPUT_RATE);
      this.stats.keepAlives++;
    }
  }

  /**
   * After the input ended, wait for the translation of what was said to arrive and finish playing: resolves once a
   * completion (or the silence finalizer) fired since the drain began and nothing is still scheduled, or after
   * `idleMs` if nothing arrives at all, or at `maxMs`.
   * @param {{maxMs?: number, idleMs?: number}} [options]
   * @returns {Promise<'done'|'idle'|'timeout'|'inactive'|'superseded'|'cancelled'|'closed'>}
   */
  drain({ maxMs = 8000, idleMs = 1500 } = {}) {
    this._resolveDrain('superseded');
    if (!this.active || !this.ready) return Promise.resolve(/** @type {'inactive'} */ ('inactive'));
    return new Promise((resolve) => {
      const state = { resolve, received: false, completed: false, timer: null, idleTimer: null };
      state.timer = setTimeout(() => this._resolveDrain('timeout'), maxMs);
      state.idleTimer = setTimeout(() => { if (!state.received) this._resolveDrain('idle'); }, idleMs);
      this.drainState = state;
    });
  }

  cancelDrain() { this._resolveDrain('cancelled'); }

  /** @param {string} why */
  _resolveDrain(why) {
    const state = this.drainState;
    if (!state) return;
    clearTimeout(state.timer); clearTimeout(state.idleTimer);
    this.drainState = null;
    state.resolve(why);
  }

  _checkDrain() {
    const state = this.drainState;
    if (!state || !state.completed) return;
    if (this.scheduled.size === 0 || !this.playback) this._resolveDrain('done');
  }

  // ---------------------------------------------------------------------------
  // Inbound messages. Every key is checked independently because one message
  // can bundle audio, transcripts and completion flags.
  // ---------------------------------------------------------------------------

  /** @param {any} msg @param {boolean} [fromRetiring] */
  _handle(msg, fromRetiring = false) {
    if (msg.usageMetadata?.totalTokenCount) { this.usage.tokens += msg.usageMetadata.totalTokenCount; this.usageDirty = true; }
    if (!fromRetiring) {
      const update = msg.sessionResumptionUpdate;
      if (update?.resumable && update.newHandle) { this.resumeHandle = update.newHandle; this._saveHandle(); }
      // A notice that arrives while a replacement is already being opened (a repeated goAway, or one during a
      // settings change) needs nothing more.
      if (msg.goAway && !this.rolling) this._rollover('go-away', { graceful: true });
    }
    const content = msg.serverContent;
    if (!content) return;

    if (content.interrupted) this._flushPlayback();

    if (content.inputTranscription?.text) {
      this.inText += content.inputTranscription.text;
      if (content.inputTranscription.languageCode) this.inLang = content.inputTranscription.languageCode;
      this._transcript('input', this.inText.trim(), false);
      this._armFinalize();
      if (this.drainState) this.drainState.received = true;
    }
    if (content.outputTranscription?.text) {
      this.outText += content.outputTranscription.text;
      if (content.outputTranscription.languageCode) this.outLang = content.outputTranscription.languageCode;
      this._transcript('output', this.outText.trim(), false);
      this._armFinalize();
      if (this.drainState) this.drainState.received = true;
    }
    for (const part of content.modelTurn?.parts || []) {
      if (part.inlineData?.data) {
        this._playPcm(part.inlineData.data, part.inlineData.mimeType);
        if (this.drainState) this.drainState.received = true;
      }
    }
    if (content.interrupted) this._finalize('interrupted');
    else if (content.generationComplete) this._finalize('generationComplete');
    else if (content.turnComplete) this._finalize('turnComplete');
  }

  /** App language codes of the current turn's two sides. */
  _langs() {
    const liveTarget = toLiveCode(this.cfg.target);
    return {
      inLang: this.inLang ? fromLiveCode(this.inLang) : this.cfg.source,
      outLang: !this.outLang || this.outLang === liveTarget ? this.cfg.target : fromLiveCode(this.outLang),
    };
  }

  /** @param {'input'|'output'} kind @param {string} text @param {boolean} final */
  _transcript(kind, text, final) {
    if (this.closed) return;
    const { inLang, outLang } = this._langs();
    const lang = kind === 'input' ? inLang : outLang;
    this.opts.onTranscript?.({ kind, text, final, lang, id: this.id });
    (kind === 'input' ? this.opts.onInputText : this.opts.onOutputText)?.(text, final, lang);
  }

  /** The continuous translate model may never send turnComplete; a gap in the transcripts ends a turn. */
  _armFinalize() {
    clearTimeout(this.finalizeTimer);
    this.finalizeTimer = setTimeout(() => this._finalize('silence'), FINALIZE_GAP_MS);
  }

  /** @param {string} by */
  _finalize(by) {
    clearTimeout(this.finalizeTimer); this.finalizeTimer = null;
    const input = this.inText.trim();
    const output = this.outText.trim();
    if (this.drainState && this.drainState.received) { this.drainState.completed = true; this._checkDrain(); }
    if (!input && !output) return;
    this.inText = ''; this.outText = '';
    this.stats.finalizedBy[by] = (this.stats.finalizedBy[by] || 0) + 1;
    this.stats.turns = ++this.turns;
    if (input) this._transcript('input', input, true);
    if (output) this._transcript('output', output, true);
    if (!this.closed) this.opts.onTurn?.({ input, output, ...this._langs(), by: /** @type {any} */ (by), seq: this.turns, id: this.id });
  }

  // ---------------------------------------------------------------------------
  // Playback: PCM16 @ 24 kHz scheduled back-to-back on the AudioContext clock
  // ---------------------------------------------------------------------------

  /** @returns {AudioContext} */
  _context() {
    this.ctx ||= getAudioContext();
    return this.ctx;
  }

  /** The gain every translated sample goes through, connected to the chosen destination. @returns {GainNode} */
  _output() {
    if (!this.gain) {
      const ctx = this._context();
      this.gain = ctx.createGain();
      this.gain.gain.value = this.playback ? 1 : 0;
      this.gain.connect(this.destination || ctx.destination);
    }
    return this.gain;
  }

  /**
   * Play into another node from now on (the output router changed mode). Null: the context's own output.
   * @param {AudioNode|null} node
   */
  setDestination(node) {
    this.destination = node || null;
    if (!this.gain) return;
    try { this.gain.disconnect(); } catch { /* not connected */ }
    this.gain.connect(this.destination || this.ctx.destination);
  }

  /** @param {string} base64 @param {string} [mimeType] */
  _playPcm(base64, mimeType) {
    if (mimeType && !mimeType.startsWith('audio/pcm')) return; // only raw PCM is documented
    const rate = Number(/rate=(\d+)/.exec(mimeType || '')?.[1]) || OUTPUT_RATE;
    const samples = pcm16ToFloat(base64ToBytes(base64));
    if (samples.length === 0) return;
    const ctx = this._context();
    const buffer = ctx.createBuffer(1, samples.length, rate);
    buffer.getChannelData(0).set(samples);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this._output());
    // A short lead absorbs network jitter between consecutive chunks.
    const startAt = Math.max(ctx.currentTime + 0.06, this.nextStart);
    source.start(startAt);
    this.nextStart = startAt + buffer.duration;
    this.scheduled.add(source);
    source.onended = () => { this.scheduled.delete(source); this._checkDrain(); };
    this.stats.audioChunksReceived++;
    this._addUsage(0, buffer.duration);
    if (ctx.state === 'suspended') ctx.resume().catch(() => { /* needs a user gesture; the app asks for one */ });
  }

  _flushPlayback() {
    for (const source of this.scheduled) {
      source.onended = null;
      try { source.stop(); } catch { /* not started */ }
    }
    this.scheduled.clear();
    this.nextStart = 0;
    this._checkDrain();
  }

  /** Mute or unmute the translated speech (transcripts keep coming). @param {boolean} enabled */
  setPlayback(enabled) {
    this.playback = Boolean(enabled);
    if (this.gain) this.gain.gain.value = this.playback ? 1 : 0;
  }

  // ---------------------------------------------------------------------------
  // Usage and cost estimate from the audio clock (25 tokens per second each way)
  // ---------------------------------------------------------------------------

  /** @param {number} secondsIn @param {number} secondsOut */
  _addUsage(secondsIn, secondsOut) {
    this.usage.secondsIn += secondsIn;
    this.usage.secondsOut += secondsOut;
    this.usageDirty = true;
    this._reportUsage(false);
  }

  /** At most one report a second, plus a last one on close. @param {boolean} force */
  _reportUsage(force) {
    if (!this.usageDirty || this.closed) return;
    const now = this.now();
    if (!force && now - this.usageReportedAt < 1000) return;
    this.usageReportedAt = now;
    this.usageDirty = false;
    const estCostUsd = (this.usage.secondsIn * TOKENS_PER_SECOND * PRICE_PER_M.input
      + this.usage.secondsOut * TOKENS_PER_SECOND * PRICE_PER_M.output) / 1e6;
    this.opts.onUsage?.({ ...this.usage, estCostUsd, id: this.id });
  }

  // ---------------------------------------------------------------------------
  // Resume-handle persistence (preview model only): survives a page reload;
  // an explicit close() ends the session and drops it.
  // ---------------------------------------------------------------------------

  _storage() {
    if (this.opts.persistHandle === false || !usesManualResumption(this.model)) return null;
    if (this.opts.storage !== undefined) return this.opts.storage;
    try { return globalThis.sessionStorage || null; } catch { return null; }
  }

  _handleKey() { return `l10n.rt.handle.${this.model}${this.id ? `.${this.id}` : ''}`; }

  _loadHandle() {
    try {
      const saved = JSON.parse(this._storage()?.getItem(this._handleKey()) || 'null');
      if (saved?.handle && Date.now() - saved.ts < HANDLE_TTL_MS) this.resumeHandle = saved.handle;
    } catch { /* storage unavailable */ }
  }

  _saveHandle() {
    try {
      const storage = this._storage();
      if (!storage) return;
      if (this.resumeHandle) storage.setItem(this._handleKey(), JSON.stringify({ handle: this.resumeHandle, ts: Date.now() }));
      else storage.removeItem(this._handleKey());
    } catch { /* storage unavailable */ }
  }

  /** @param {'connecting'|'live'|'switching'|'reconnecting'|'closed'} state @param {Record<string, any>} [detail] */
  _state(state, detail = {}) {
    if (this.closed) return;
    this.state = state;
    this.opts.onState?.(state, { ...detail, id: this.id });
  }

  /** @param {AppError} err */
  _error(err) {
    if (this.closed) return;
    err.data = { fatal: false, ...err.data, id: this.id };
    this.opts.onError?.(err);
  }
}

// ---------------------------------------------------------------------------------------------
// Engine descriptor
// ---------------------------------------------------------------------------------------------

/**
 * The `?rtEndpoint=` test hook: points the session at a mock Live API. Honoured for loopback addresses only, because
 * the URL receives the user's key and microphone audio and a link must not be able to send those elsewhere.
 * @param {string} [search]  location.search
 * @returns {string|undefined}
 */
export function endpointOverride(search = globalThis.location?.search || '') {
  let value;
  try { value = new URLSearchParams(search).get('rtEndpoint'); } catch { return undefined; }
  if (!value) return undefined;
  try {
    const url = new URL(value);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return loopback && (url.protocol === 'ws:' || url.protocol === 'wss:') ? value : undefined;
  } catch {
    return undefined;
  }
}

/** @type {import('./registry.js').EngineDescriptor[]} */
export const engines = [{
  id: 'gemini-live',
  kind: 'realtime',
  where: 'gemini',
  needs: ['gemini-token'],
  supports: (lang) => supports(lang),
  available: () => typeof globalThis.WebSocket === 'function'
    && typeof (globalThis.AudioContext || /** @type {any} */ (globalThis).webkitAudioContext) === 'function',
  /** @param {import('./registry.js').EngineContext} ctx */
  create(ctx) {
    return {
      /** The glossary and register as a session instruction; pass the result as `systemInstruction`. */
      buildInstruction,
      /**
       * A live session, not yet connected: `await session.connect()`, then `attachStream()` or `sendSamples()`.
       * Credentials and the model are read from the settings at this moment.
       * @param {RealtimeOptions & {endpoint?: string}} options
       * @returns {RealtimeTranslator}
       */
      open(options) {
        const { store } = ctx;
        return new RealtimeTranslator({
          echoTarget: Boolean(store.get('features.echoTarget')),
          ...options,
          apiKey: ctx.keys().gemini || '',
          tokenEndpoint: store.get('engines.tokenEndpoint') || '',
          model: store.get('engines.liveModel') || DEFAULT_MODEL,
          audioContext: ctx.audioContext() || undefined,
          fetchImpl: ctx.fetchImpl,
          endpoint: options?.endpoint || endpointOverride(),
        });
      },
    };
  },
}];
