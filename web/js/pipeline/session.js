/**
 * Session — the interpreter itself. Speech, media or typed text goes in on one side; segments come out, translated,
 * localised for whoever listens, spoken, and (optionally) checked and annotated.
 *
 *   kind       mode       what runs
 *   converse   chunked    turn 'manual': the tapped side is heard in its own language (streaming recognition, or the
 *                         microphone cut into utterances for a chunk transcriber). turn 'auto': one open microphone,
 *                         a transcriber that detects the language, and guessLanguage() to decide who spoke.
 *   converse   realtime   two live speech-to-speech sessions fed by the same microphone, one per target language;
 *                         the one whose target differs from what was said produces the translation.
 *   listen     chunked    one-way: microphone, a shared tab or a media file → my language.
 *   listen     realtime   one live session targeting my language.
 *   text       —          pushText() only; no audio input.
 *
 * Every final utterance goes through one chain (docs/ARCHITECTURE.md, "Pipeline"):
 *   normalise → translation memory → glossary protect / MT / restore (promptBlock for LLM engines) → glossary verify
 *   → TM store → adapt() for the listener → romanization → speak → enrichments (pipeline/enrich.js).
 * Realtime turns arrive translated and spoken, so they enter the chain after the TM store.
 *
 * Nothing here touches the DOM: engines, the database, the output router, the clock and even the feature modules
 * are injected (deps), so the whole orchestration runs under Node with fakes. Failures are AppError codes.
 */
import { Emitter } from '../core/bus.js';
import { AppError, uid } from '../core/util.js';
import * as registry from '../engines/registry.js';
import { createEnricher } from './enrich.js';

/** @typedef {import('../types.js').Segment} Segment */
/** @typedef {import('../types.js').Side} Side */
/** @typedef {import('../types.js').SessionConfig} SessionConfig */
/** @typedef {import('../types.js').SessionState} SessionState */
/** @typedef {import('../types.js').LocalePrefs} LocalePrefs */

/**
 * @typedef {Object} SessionDeps
 * @property {{get: (path: string) => any, subscribe?: (path: string, fn: Function) => () => void}} store
 * @property {typeof import('../engines/registry.js')} [engines]   the engine registry (default: the real one)
 * @property {any} [db]                       database handle from core/db.js, or null (nothing is saved)
 * @property {any} [router]                   OutputRouter, or null (engines play to the default output)
 * @property {() => LocalePrefs} [prefs]      how the device owner (side a) wants quantities expressed
 * @property {() => any} [rates]              FX rates for adapt(), or null
 * @property {() => number} [now]             clock in ms (default Date.now)
 * @property {() => Promise<MediaStream>} [getUserMedia]   microphone (default navigator.mediaDevices.getUserMedia)
 * @property {() => any[]|Promise<any[]>} [terms]          glossary terms (default: the 'terms' store of db)
 * @property {Record<string, any>} [modules]  replacements for the lazily loaded feature modules: glossary, tm, detect,
 *                                            adapt, romanize, verify, languages, capture, dbm (core/db.js), notes
 * @property {Partial<typeof TIMING>} [timing]
 */

/**
 * The record kept in the 'sessions' store while history is on. Segments are stored as they are, plus `sessionId`.
 * @typedef {Object} SessionRecord
 * @property {string} id
 * @property {'converse'|'listen'|'text'} kind
 * @property {'chunked'|'realtime'} mode   what actually ran (realtime may have fallen back)
 * @property {string} a    language code of side a
 * @property {string} b    language code of side b ('auto' allowed)
 * @property {number} startedAt   epoch ms
 * @property {number|null} endedAt
 * @property {number} count       final segments so far
 * @property {string} title       first words heard, for lists ('' until something was said)
 */

export const TIMING = Object.freeze({
  /** stop({drain:true}) never waits longer than this for the last translation. */
  drainCeilingMs: 10000,
  /** How long a stopped recogniser may still deliver its last final result. */
  graceMs: 1500,
  /** Segment writes are collected for this long and stored in one transaction. */
  flushDelayMs: 800,
  /** Realtime drain: ceiling and idle time handed to the live session. */
  liveDrainMs: 8000,
  liveIdleMs: 1500,
});

/** Utterances waiting for a chunk transcriber; beyond this the oldest is dropped ('overloaded'). */
const MAX_QUEUE = 8;
/** Previous sentence pairs handed to LLM translators for continuity. */
const CONTEXT_PAIRS = 3;
/** Glossary phrases offered to a recogniser for contextual biasing. */
const MAX_PHRASES = 100;
/** Below this, guessLanguage() is only naming a prior among languages that share a script, not deciding. */
const TEXT_CERTAINTY = 0.6;
/** How long a live session's last audio may still be playing after its turn ended. */
const LIVE_PLAYOUT_MS = 20000;
/** Errors after which a session cannot go on. */
const FATAL = new Set([
  'mic-denied', 'mic-unavailable', 'insecure', 'not-supported', 'key-missing', 'key-invalid', 'local-only',
  'capture-failed', 'no-audio-track', 'tab-no-audio', 'session-lost', 'unsupported-language',
]);
/** Translation errors that will repeat for every sentence. */
const FATAL_MT = new Set(['key-missing', 'key-invalid', 'local-only']);

const MODULES = {
  glossary: '../l10n/glossary.js', tm: '../l10n/tm.js', detect: '../l10n/detect.js', adapt: '../l10n/adapt.js',
  romanize: '../l10n/romanize.js', verify: '../l10n/verify.js', languages: '../core/languages.js',
  capture: '../audio/capture.js', dbm: '../core/db.js', notes: '../engines/notes.js', realtime: '../engines/realtime.js',
};
/** @type {Map<string, Promise<any>>} */
const loaded = new Map();

/**
 * Import a feature module on first use. A module that is missing or broken yields null — its feature is skipped,
 * the session goes on — and is tried again by the next session.
 * @param {keyof typeof MODULES} name
 * @returns {Promise<any>}
 */
export function loadModule(name) {
  let pending = loaded.get(name);
  if (!pending) {
    pending = import(new URL(MODULES[name], import.meta.url).href).catch(() => { loaded.delete(name); return null; });
    loaded.set(name, pending);
  }
  return pending;
}

/** @param {Side} side @returns {Side} */
const other = (side) => (side === 'a' ? 'b' : 'a');

/** Primary language subtag, lower case. @param {string} code */
const baseOf = (code) => String(code || '').toLowerCase().split(/[-_]/)[0];

/** Same language, whatever the script or region subtags. @param {string} x @param {string} y */
export const sameLang = (x, y) => Boolean(x) && Boolean(y) && baseOf(x) === baseOf(y);

/** @param {any} value */
const isPlain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

/**
 * A read-only view of the settings with a session's overrides on top. Overrides may be nested
 * (`{engines: {stt: 'whisper'}}`) or dotted (`{'features.verify': false}`); `transcribeOnly` is not a setting.
 * @param {{get: (path: string) => any}} store @param {Record<string, any>} [overrides]
 * @returns {{get: (path: string) => any}}
 */
export function settingsView(store, overrides) {
  /** @type {Record<string, any>} */
  const flat = {};
  const walk = (node, prefix) => {
    for (const [key, value] of Object.entries(node || {})) {
      if (!prefix && key === 'transcribeOnly') continue;
      const path = prefix ? `${prefix}.${key}` : key;
      if (isPlain(value)) walk(value, path); else flat[path] = value;
    }
  };
  walk(overrides, '');
  const paths = Object.keys(flat);
  if (!paths.length) return store;
  return {
    get(path) {
      if (path in flat) return flat[path];
      const base = store.get(path);
      const below = paths.filter((candidate) => candidate.startsWith(`${path}.`));
      if (!below.length) return base;
      const copy = isPlain(base) ? structuredClone(base) : {};
      for (const candidate of below) {
        const keys = candidate.slice(path.length + 1).split('.');
        let node = copy;
        for (const key of keys.slice(0, -1)) node = isPlain(node[key]) ? node[key] : (node[key] = {});
        node[keys[keys.length - 1]] = flat[candidate];
      }
      return copy;
    },
  };
}

/**
 * Source text as the chain wants it: NFC, no control characters, runs of blanks collapsed. Typed text keeps its
 * line breaks; speech is one line.
 * @param {string} text @param {boolean} [keepLines]
 */
export function normaliseText(text, keepLines = false) {
  const clean = String(text ?? '').normalize('NFC').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  if (!keepLines) return clean.replace(/\s+/g, ' ').trim();
  return clean.replace(/\r\n?/g, '\n').split('\n').map((line) => line.replace(/[^\S\n]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Likely script of a language when the registry is not there to say. @param {string} code */
function likelyScript(code) {
  try { return new Intl.Locale(code).maximize().script || ''; } catch { return ''; }
}

/** Likely locale ('hi' → 'hi-IN') when the registry is not there to say. @param {string} code */
function likelyLocale(code) {
  try {
    const locale = new Intl.Locale(code).maximize();
    return locale.region ? `${locale.language}-${locale.region}` : code;
  } catch { return code; }
}

/** @param {string} locale */
function regionOfLocale(locale) {
  try { return new Intl.Locale(locale).maximize().region || ''; } catch { return ''; }
}

/** @param {any} err */
const codeOf = (err) => (err && typeof err.code === 'string' && err.code) || (err?.name === 'AbortError' ? 'aborted' : 'generic');

/** @param {number} ms @returns {Promise<void>} */
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * What a configuration can do with the engines and keys at hand, so the UI offers only what works.
 * `autoTurn`: for a conversation, one open microphone with speaker detection; for listening, a source language of
 * 'auto'. `realtime`: live speech-to-speech for the language(s) involved. `reasons` are machine codes:
 * 'auto-turn-no-engine', 'auto-turn-unsupported-language', 'realtime-key-missing', 'realtime-unsupported-language',
 * 'realtime-local-only', 'realtime-not-available'.
 * @param {SessionConfig} config @param {{get: (path: string) => any}} store
 * @param {typeof import('../engines/registry.js')} [engines]
 * @returns {{autoTurn: boolean, realtime: boolean, reasons: string[]}}
 */
function capabilities(config, store, engines = registry) {
  const settings = settingsView(store, config?.overrides);
  const a = config?.a?.lang || '';
  const b = config?.b?.lang || '';
  /** @type {string[]} */
  const reasons = [];
  const knows = (descriptor, lang) => {
    if (!lang || lang === 'auto') return true;
    try { return Boolean(descriptor.supports(lang)); } catch { return false; }
  };

  const detectors = engines.candidates('stt', settings, { lang: 'auto', need: 'transcribe' });
  const autoTurn = detectors.some((descriptor) => knows(descriptor, a) && knows(descriptor, b));
  if (!autoTurn) reasons.push(detectors.length ? 'auto-turn-unsupported-language' : 'auto-turn-no-engine');

  const targets = config?.kind === 'converse' ? [a, b] : [a];
  let realtime = !config?.overrides?.transcribeOnly;
  for (const lang of targets) {
    if (!lang || lang === 'auto' || engines.candidates('realtime', settings, { lang }).length) continue;
    realtime = false;
    const why = engines.listEngines('realtime').map((descriptor) => engines.unusableReason(descriptor, settings, { lang })).filter(Boolean);
    const reason = `realtime-${why[0] || 'not-available'}`;
    if (!reasons.includes(reason)) reasons.push(reason);
  }
  if (targets.some((lang) => !lang || lang === 'auto')) realtime = false;
  return { autoTurn, realtime, reasons };
}

export class Session extends Emitter {
  /**
   * @param {SessionConfig} config
   * @param {SessionDeps} deps
   */
  constructor(config, deps) {
    super();
    if (!config || !deps || !deps.store) throw new AppError('invalid', 'a session needs a configuration and a settings store');
    this.config = config;
    this.deps = deps;
    this.id = uid('s');
    this.engines = deps.engines || registry;
    this.db = deps.db || null;
    this.router = deps.router || null;
    this.now = deps.now || Date.now;
    this.settings = settingsView(deps.store, config.overrides);
    this.transcribeOnly = Boolean(config.overrides?.transcribeOnly);
    this.timing = { ...TIMING, ...(deps.timing || {}) };
    /** Every segment of this session by id (interim ones included). @type {Map<string, Segment>} */
    this.segments = new Map();
    /** What is running: 'manual' | 'auto' | 'listen' | 'realtime' | 'text' | null. */
    this.flow = null;

    /** @type {SessionState} */
    this._state = { phase: 'idle', side: null };
    this._run = 0;              // generation: bumped by stop() and fatal errors, so late callbacks can tell
    this._started = false;
    this._seq = 0;
    this._startedAt = 0;        // first start(): the origin of t0/t1 and of the history record
    this._finals = 0;
    this._title = '';
    /** @type {Record<string, any>} the feature modules, once loaded */
    this._mods = {};
    this._ready = null;
    /** @type {any[]} */ this._terms = [];
    this._tm = null;
    /** @type {Side|null} */ this._activeSide = null;
    /** @type {Side|null} */ this._lastSide = null;
    /** @type {any} the open input: a streaming recogniser or a capture session with a transcriber */
    this._ear = null;
    /** @type {any[]} ears that were closed gracefully and may still deliver */
    this._closing = [];
    /** @type {any[]} live speech-to-speech links */
    this._links = [];
    this._stream = null;        // the microphone stream this session opened
    this._detail = undefined;   // state detail while listening, e.g. 'realtime-unsupported-language'
    this._thinking = 0;             // transcriptions and translations in flight
    /** @type {Side|null} */ this._thinkingSide = null;
    this._speechPending = 0;        // translations queued for, or being spoken by, the voice
    /** @type {Side|null} */ this._speakingSide = null;
    this._ducked = false;
    this._mediaPaused = false;
    this._chain = Promise.resolve();
    this._speech = Promise.resolve();
    this._abort = new AbortController();
    this._textAbort = null;
    this._tts = null;
    this._enricher = null;
    /** @type {Map<string, any>} segments waiting to be written */
    this._dirty = new Map();
    this._flushTimer = null;
    this._reported = new Set();
    /** @type {Array<() => void>} */ this._offs = [];
    this._usage = new Map();
  }

  /** See capabilities() above. */
  static capabilities(config, store, engines) {
    return capabilities(config, store, engines);
  }

  /** @returns {SessionState} */
  get state() { return this._state; }

  /** True between start() and stop(). */
  get running() { return this._started; }

  // ---------------------------------------------------------------------------------------------
  // Settings, state, errors
  // ---------------------------------------------------------------------------------------------

  /** @param {string} path */
  _get(path) { return this.settings.get(path); }

  /** @param {import('../types.js').Phase} phase @param {Side|null} [side] @param {string} [detail] */
  _set(phase, side = null, detail) {
    const previous = this._state;
    if (previous.phase === phase && (previous.side || null) === side && previous.detail === detail) return;
    this._state = detail === undefined ? { phase, side } : { phase, side, detail };
    this.emit('state', this._state);
  }

  /** The state when nothing is being translated or spoken. */
  _rest() {
    if (!this._started) return this._set('idle');
    if (this.flow === 'manual') {
      if (this._activeSide) return this._set('listening', this._activeSide, this._detail);
      return this._set('idle', null, 'manual');
    }
    if (this.flow === 'text') return this._set('idle');
    return this._set('listening', this.flow === 'listen' || this.config.kind === 'listen' ? 'b' : null, this._mediaPaused ? 'paused' : this._detail);
  }

  /** Recompute the phase from what is going on. Draining and errors are set by their owners. */
  _refresh() {
    if (this._state.phase === 'draining' || this._state.phase === 'error' || this._state.phase === 'connecting') return;
    const talking = this._links.find((link) => link.talking);
    if (talking) return this._set('speaking', talking.speaker);
    if (this._speechPending > 0) return this._set('speaking', this._speakingSide);
    if (this._thinking > 0) return this._set('thinking', this._thinkingSide);
    return this._rest();
  }

  /**
   * Tell the UI about a failure. A fatal one ends the session.
   * @param {any} err @param {boolean} fatal @param {string} [once]  report this key only once per run
   */
  _report(err, fatal, once) {
    if (codeOf(err) === 'aborted') return;
    if (once) {
      if (this._reported.has(once)) return;
      this._reported.add(once);
    }
    const code = codeOf(err);
    const payload = { code, message: String(err?.message || code), fatal: Boolean(fatal), data: err?.data || {} };
    if (fatal) {
      this._teardown();
      this._started = false;
      this._run += 1;
      this._saveSession(true);
      this._set('error');
    }
    this.emit('error', payload);
  }

  // ---------------------------------------------------------------------------------------------
  // Preparation: feature modules, glossary, translation memory
  // ---------------------------------------------------------------------------------------------

  /** Load what the chain needs. Idempotent; pushText() and replay() work without start(). */
  _prepare() {
    if (!this._ready) {
      this._ready = this._load().catch((err) => { this._ready = null; throw err; });
    }
    return this._ready;
  }

  async _load() {
    const given = this.deps.modules || {};
    const names = ['glossary', 'tm', 'detect', 'adapt', 'romanize', 'verify', 'languages', 'dbm'];
    const mods = await Promise.all(names.map((name) => (name in given ? given[name] : loadModule(/** @type {any} */ (name)))));
    names.forEach((name, i) => { this._mods[name] = mods[i] || null; });
    await this._loadTerms();
    const { tm, dbm } = this._mods;
    if (tm && !this._tm) {
      try {
        const storage = this.db && dbm?.tmStorage ? dbm.tmStorage(this.db) : new tm.MemoryStorage();
        this._tm = new tm.TranslationMemory(storage);
      } catch { this._tm = null; }
    }
    this._enricher = createEnricher({
      store: this.settings,
      engines: this.engines,
      verify: this._mods.verify,
      loadNotes: () => ('notes' in given ? Promise.resolve(given.notes) : loadModule('notes')),
      uiLang: () => this._uiLang(),
      onUpdate: (seg) => { this.emit('segment', seg); this._saveSegment(seg); },
    });
  }

  async _loadTerms() {
    try {
      const terms = this.deps.terms ? await this.deps.terms() : this.db ? await this.db.all('terms') : [];
      this._terms = Array.isArray(terms) ? terms : [];
    } catch { this._terms = []; }
  }

  /**
   * Read the glossary again (call after it was edited, or set store path 'rt.glossary' to anything new).
   * Live sessions carry the glossary in their instruction, so they are restarted when it changed.
   */
  async reloadGlossary() {
    await this._loadTerms();
    await Promise.all(this._links.map(async (link) => {
      const instruction = await this._instruction(link);
      if (instruction === link.instruction) return;
      link.instruction = instruction;
      try {
        if (typeof link.rt.restart === 'function') await link.rt.restart({ systemInstruction: instruction });
      } catch (err) { this._report(err, false); }
    }));
  }

  _uiLang() {
    const wanted = this._get('ui.locale');
    if (wanted && wanted !== 'auto') return wanted;
    return this.config.a?.lang && this.config.kind !== 'text' ? this.config.a.lang : 'en';
  }

  /** Glossary terms in force for a direction ([] when the feature is off). @param {string} src @param {string} tgt */
  _termsFor(src, tgt) {
    if (this._get('features.glossary') === false || !this._mods.glossary || !this._terms.length) return [];
    const fits = (scope, lang) => !scope || !lang || lang === 'auto' || sameLang(scope, lang);
    return this._terms.filter((term) => term && fits(term.srcLang, src) && fits(term.tgtLang, tgt));
  }

  /** Source-side glossary terms as recognition hints. @param {string} lang */
  _phrases(lang) {
    if (this._get('features.glossary') === false) return [];
    const seen = new Set();
    for (const term of this._terms) {
      if (!term?.source || (term.srcLang && lang !== 'auto' && !sameLang(term.srcLang, lang))) continue;
      seen.add(String(term.source).normalize('NFC'));
      if (seen.size >= MAX_PHRASES) break;
    }
    return [...seen];
  }

  // ---------------------------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------------------------

  /** Open the input and start interpreting. Calling it on a running session does nothing. */
  async start() {
    if (this._started) return;
    const run = ++this._run;
    this._started = true;
    this._abort = new AbortController();
    this._reported.clear();
    this._detail = undefined;
    this._mediaPaused = false;
    this._ducked = false;
    if (!this._startedAt) this._startedAt = this.now();
    this._set('connecting');
    try {
      await this._prepare();
      if (run !== this._run) return;
      this._watchSettings();
      await this._open(run);
      if (run !== this._run) return;
      this._emitRoute();
      this._saveSession(false);
      if (this._state.phase === 'connecting') this._rest();
    } catch (err) {
      if (run !== this._run) return;
      this._report(err, true);
    }
  }

  /**
   * Stop. With `drain`, what was already said is still translated and spoken (up to a ceiling); without it
   * everything is cut off at once.
   * @param {{drain?: boolean}} [opts]
   */
  async stop(opts = {}) {
    const busy = this._started || this._speechPending > 0 || this._thinking > 0;
    if (!busy) {
      if (this._state.phase !== 'idle' && this._state.phase !== 'error') this._set('idle');
      return;
    }
    const run = this._run;
    if (opts.drain && this._started && this._state.phase !== 'error') {
      this._set('draining');
      await Promise.race([this._drain(), pause(this.timing.drainCeilingMs)]);
      if (run !== this._run) return;       // stopped again, or failed, meanwhile
    }
    this._run += 1;
    this._started = false;
    this._teardown();
    this._saveSession(true);
    this._flush();
    this.emit('level', { rms: 0 });
    this._set('idle');
  }

  /** Let everything that was heard come out: the input's tail, the translations, the speech. */
  async _drain() {
    // The open input joins the ones that are already finishing; _teardown() closes them all.
    if (this._ear) { this._closing.push(this._ear); this._ear = null; }
    await Promise.all(this._closing.map((ear) => ear.finish().catch(() => {})));
    await Promise.all(this._links.map(async (link) => {
      try {
        link.rt.endAudioStream?.();
        if (typeof link.rt.drain === 'function') await link.rt.drain({ maxMs: this.timing.liveDrainMs, idleMs: this.timing.liveIdleMs });
      } catch { /* a live session that cannot drain is simply closed */ }
    }));
    // Translations queue speech, so wait for the chain first, then for the voice.
    let chain;
    do { chain = this._chain; await chain.catch(() => {}); } while (chain !== this._chain);
    let speech;
    do { speech = this._speech; await speech.catch(() => {}); } while (speech !== this._speech);
  }

  /** Cut everything off: input, translations in flight, speech, enrichments. */
  _teardown() {
    this._abort.abort();
    this._textAbort?.abort();
    for (const off of this._offs.splice(0)) { try { off(); } catch { /* already gone */ } }
    for (const ear of [this._ear, ...this._closing]) { try { ear?.close(); } catch { /* already closed */ } }
    this._ear = null;
    this._closing = [];
    for (const link of this._links.splice(0)) { try { link.rt.close?.(); } catch { /* already closed */ } }
    if (this._stream) {
      try { for (const track of this._stream.getTracks()) track.stop(); } catch { /* not ours to stop */ }
      this._stream = null;
    }
    try { this._tts?.cancel?.(); } catch { /* nothing was speaking */ }
    this._enricher?.cancel();
    this._activeSide = null;
    this._thinking = 0;
    this._speechPending = 0;
    this._ducked = false;
    this._mediaPaused = false;
    this._chain = Promise.resolve();
    this._speech = Promise.resolve();
    this.flow = null;
  }

  /** React to settings that change what a running session does. */
  _watchSettings() {
    const store = this.deps.store;
    if (typeof store.subscribe !== 'function') return;
    this._offs.push(store.subscribe('rt.glossary', () => { this.reloadGlossary().catch(() => {}); }));
    this._offs.push(store.subscribe('audio.originalVolume', () => {
      this._ear?.session?.setOriginalVolume?.(this._originalVolume());
    }));
  }

  _emitRoute() {
    try {
      const { a, b, input } = this.config;
      const route = this.engines.privacyRoute?.(this.settings, {
        a: a.lang, b: b.lang, mode: this.flow === 'realtime' ? 'realtime' : 'chunked',
        need: input?.type === 'tab' || input?.type === 'file' ? 'track' : 'listen',
        speak: !this.transcribeOnly && this._get('audio.speak') !== false,
      });
      if (route) this.emit('route', route);
    } catch { /* the route is informational */ }
  }

  /** Choose and open the flow for this configuration. @param {number} run */
  async _open(run) {
    const { kind, mode, turn } = this.config;
    if (kind === 'text') { this.flow = 'text'; return; }
    if (kind === 'converse' && (!this.config.a?.lang || !this.config.b?.lang || this.config.b.lang === 'auto' || this.config.a.lang === 'auto')) {
      throw new AppError('unsupported-language', 'a conversation needs two known languages', { lang: 'auto' });
    }
    if (mode === 'realtime' && !this.transcribeOnly) {
      const plan = this._realtimePlan();
      if (plan) { await this._openRealtime(run, plan); return; }
      this._detail = 'realtime-unsupported-language';
    }
    if (kind === 'listen') { await this._openListen(run); return; }
    const auto = turn === 'auto' && capabilities(this.config, this.deps.store, this.engines).autoTurn;
    if (auto) { await this._openAuto(run); return; }
    if (turn === 'auto' && !this._detail) this._detail = 'auto-turn-unavailable';
    this._openManual();
  }

  // ---------------------------------------------------------------------------------------------
  // Flow 1 — conversation, manual turns
  // ---------------------------------------------------------------------------------------------

  _openManual() {
    this.flow = 'manual';
    // Fail now, not at the first tap, when a side cannot be heard or translated at all.
    for (const side of /** @type {Side[]} */ (['a', 'b'])) {
      this.engines.requireEngine('stt', this.settings, { lang: this.config[side].lang, need: 'listen' });
      if (!this.transcribeOnly) this.engines.requireEngine('mt', this.settings, { lang: this.config[side].lang, tgt: this.config[other(side)].lang });
    }
  }

  /**
   * Manual turns: who is speaking now ('a' | 'b'), or null to stop listening. Ignored by flows that keep one
   * microphone open for both sides.
   * @param {Side|null} side
   */
  setActiveSide(side) {
    if (!this._started || this.flow !== 'manual') return;
    const next = side === 'a' || side === 'b' ? side : null;
    if (next === this._activeSide) return;
    const run = this._run;
    this._retire(this._ear);
    this._ear = null;
    this._activeSide = next;
    this._refresh();
    if (!next) return;
    this._hear(next).catch((err) => { if (run === this._run) this._report(err, FATAL.has(codeOf(err))); });
  }

  /** Open the input for one side of a manual conversation. @param {Side} side */
  async _hear(side) {
    const run = this._run;
    const lang = this.config[side].lang;
    const stt = this.engines.requireEngine('stt', this.settings, { lang, need: 'listen' });
    const ear = stt.modes?.listen
      ? this._streamEar(stt, { lang, side })
      : await this._chunkEar(stt, { lang, side, source: 'mic' });
    if (run !== this._run || this._activeSide !== side) { ear.close(); return; }
    this._ear = ear;
    if (this._ducked) ear.mute(true);
  }

  /** Stop an ear but let it deliver what it already heard. @param {any} ear */
  _retire(ear) {
    if (!ear) return;
    this._closing.push(ear);
    ear.finish().catch(() => {}).then(() => {
      const at = this._closing.indexOf(ear);
      if (at !== -1) this._closing.splice(at, 1);
      ear.close();
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Flow 2 — conversation, one open microphone
  // ---------------------------------------------------------------------------------------------

  /** @param {number} run */
  async _openAuto(run) {
    const { a, b } = this.config;
    const descriptor = this.engines.candidates('stt', this.settings, { lang: 'auto', need: 'transcribe' })
      .find((candidate) => candidate.supports(a.lang) && candidate.supports(b.lang));
    const stt = descriptor ? this.engines.instanceOf(descriptor, this.settings) : this.engines.requireEngine('stt', this.settings, { lang: 'auto', need: 'transcribe' });
    if (!this.transcribeOnly) {
      this.engines.requireEngine('mt', this.settings, { lang: a.lang, tgt: b.lang });
      this.engines.requireEngine('mt', this.settings, { lang: b.lang, tgt: a.lang });
    }
    const ear = await this._chunkEar(stt, { lang: 'auto', side: null, source: 'mic' });
    if (run !== this._run) { ear.close(); return; }
    this.flow = 'auto';
    this._ear = ear;
  }

  /**
   * Who said this? The text itself decides when it can (its script first, function words second); otherwise the
   * language the transcriber reported; when nothing decides, the previous speaker keeps the floor.
   * @param {string} text @param {string} [reported]
   * @returns {Side}
   */
  _sideOf(text, reported) {
    const { a, b } = this.config;
    const match = (code) => (sameLang(code, a.lang) ? 'a' : sameLang(code, b.lang) ? 'b' : null);
    let guess = null;
    try { guess = this._mods.detect?.guessLanguage(text, [a.lang, b.lang]) || null; } catch { guess = null; }
    /** @type {Side|null} */
    let side = null;
    if (guess && guess.confidence >= TEXT_CERTAINTY) side = match(guess.lang);
    if (!side && reported) side = match(reported);
    return side || this._lastSide || 'a';
  }

  // ---------------------------------------------------------------------------------------------
  // Flow 4 — one-way listening (microphone, shared tab, media file), chunked
  // ---------------------------------------------------------------------------------------------

  /** @param {number} run */
  async _openListen(run) {
    const { a, b, input } = this.config;
    const source = input?.type === 'tab' || input?.type === 'file' ? input.type : 'mic';
    const lang = b.lang || 'auto';
    if (!this.transcribeOnly) this.engines.requireEngine('mt', this.settings, { lang, tgt: a.lang });
    const need = source === 'mic' ? 'listen' : 'track';
    const stt = this.engines.requireEngine('stt', this.settings, { lang, need });
    let ear;
    if (source === 'mic' && stt.modes?.listen && lang !== 'auto') {
      ear = this._streamEar(stt, { lang, side: 'b' });
    } else if (source !== 'mic' && stt.modes?.track && lang !== 'auto' && this._trackOf(source)) {
      ear = await this._trackEar(stt, { lang, side: 'b', source });
    } else {
      const chunker = stt.modes?.transcribe ? stt : this.engines.requireEngine('stt', this.settings, { lang, need: 'transcribe' });
      ear = await this._chunkEar(chunker, { lang, side: 'b', source });
    }
    if (run !== this._run) { ear.close(); return; }
    this.flow = 'listen';
    this._ear = ear;
  }

  /** The audio track of a tab or file input, when the platform can hand one out. @param {string} source */
  _trackOf(source) {
    const { stream, element } = this.config.input || {};
    try {
      if (source === 'tab') return stream?.getAudioTracks?.()[0] || null;
      const captured = /** @type {any} */ (element)?.captureStream?.() || /** @type {any} */ (element)?.mozCaptureStream?.();
      return captured?.getAudioTracks?.()[0] || null;
    } catch { return null; }
  }

  // ---------------------------------------------------------------------------------------------
  // Ears: where utterances come from
  // ---------------------------------------------------------------------------------------------

  /** ms since the session first started — or, for a media file, the file's own time. */
  _clock() {
    const element = this.config.input?.type === 'file' ? this.config.input.element : null;
    if (element && Number.isFinite(element.currentTime)) return Math.round(element.currentTime * 1000);
    return Math.max(0, Math.round(this.now() - this._startedAt));
  }

  /** Target language for what a side says. @param {Side} side */
  _targetFor(side) {
    if (this.config.kind === 'listen') return this.config.a.lang;
    return this.config[other(side)].lang;
  }

  /** @param {Side} side @param {string} srcLang @returns {Segment} */
  _segment(side, srcLang) {
    const tgtLang = this.transcribeOnly ? srcLang : this._targetFor(side);
    /** @type {Segment} */
    const seg = {
      id: uid('g'), seq: ++this._seq, side, t0: this._clock(), t1: 0,
      source: { lang: srcLang, text: '', final: false },
      target: { lang: tgtLang, text: '', final: false },
      adaptations: [], terms: null, tm: null, verify: null, notes: [], ms: {},
    };
    this.segments.set(seg.id, seg);
    return seg;
  }

  /**
   * A streaming recogniser (Web Speech): interim results update one segment, a final result sends it down the chain.
   * @param {any} stt @param {{lang: string, side: Side, track?: MediaStreamTrack}} opts
   */
  _streamEar(stt, { lang, side, track }) {
    const run = this._run;
    const ear = { kind: 'stream', side, lang, seg: null, dead: false, handle: null, muted: false, session: null, waiters: [] };
    const live = () => !ear.dead && run === this._run;
    const settle = () => { for (const done of ear.waiters.splice(0)) done(); };
    const open = () => stt.listen({
      lang,
      ...(track ? { track } : {}),
      phrases: this._phrases(lang),
      onInterim: (text) => {
        if (!live() || ear.muted) return;
        const clean = normaliseText(text);
        if (!clean) return;
        if (!ear.seg) ear.seg = this._segment(side, lang);
        ear.seg.source.text = clean;
        if (this.transcribeOnly) ear.seg.target.text = clean;
        this.emit('segment', ear.seg);
      },
      onFinal: (text, meta) => {
        if (!live()) return;
        const seg = ear.seg || (normaliseText(text) ? this._segment(side, lang) : null);
        ear.seg = null;
        if (seg) {
          seg.source.text = normaliseText(text) || seg.source.text;
          if (Number.isFinite(meta?.ms)) seg.ms.stt = Math.round(meta.ms);
          this._utterance(seg);
        }
        settle();
      },
      onState: () => {},
      onError: (err) => { if (live()) this._report(err, FATAL.has(codeOf(err))); },
    });
    ear.handle = open();
    ear.mute = (muted) => {
      if (ear.dead || muted === ear.muted) return;
      ear.muted = muted;
      this._applyMute(ear);
      if (muted) {
        if (typeof ear.handle?.pause === 'function') ear.handle.pause();
        else { try { ear.handle?.abort(); } catch { /* already stopped */ } ear.handle = null; }
      } else if (ear.handle && typeof ear.handle.resume === 'function') ear.handle.resume();
      else if (!ear.handle) ear.handle = open();
    };
    // Stop listening, then give the recogniser a moment to hand over its last result.
    ear.finish = async () => {
      if (ear.dead) return;
      try { ear.handle?.stop(); } catch { /* already stopped */ }
      // With words on screen the final result is certainly coming; without, it may still (a short last word).
      const wait = ear.seg ? this.timing.graceMs : this.timing.graceMs / 5;
      await Promise.race([new Promise((resolve) => ear.waiters.push(resolve)), pause(wait)]);
      if (ear.seg && live()) { const seg = ear.seg; ear.seg = null; this._utterance(seg); }
    };
    ear.close = () => {
      if (ear.dead) return;
      ear.dead = true;
      try { ear.handle?.abort(); } catch { /* already stopped */ }
      ear.session?.close();
      if (ear.seg) this._abandon(ear.seg);
      ear.seg = null;
      settle();
    };
    return ear;
  }

  /**
   * A recogniser listening to a media track (shared tab, media file) instead of the microphone. A capture session
   * runs beside it for the level meter and, for files, the volume of the original sound.
   * @param {any} stt @param {{lang: string, side: Side, source: string}} opts
   */
  async _trackEar(stt, { lang, side, source }) {
    const ear = this._streamEar(stt, { lang, side, track: this._trackOf(source) });
    try {
      ear.session = await this._capture(source, { onLevel: (rms) => this.emit('level', { rms, side }) });
      if (source === 'file') this._followMedia(ear);
    } catch { /* the meter is optional here */ }
    return ear;
  }

  /**
   * The microphone, a tab or a file cut into utterances at pauses, each transcribed by a chunk engine.
   * `side` null = decide per utterance (auto turns).
   * @param {any} stt @param {{lang: string, side: Side|null, source: string}} opts
   */
  async _chunkEar(stt, { lang, side, source }) {
    const run = this._run;
    const ear = { kind: 'chunk', side, lang, stt, dead: false, muted: false, queue: [], pumping: null, session: null, openedAt: 0 };
    ear.session = await this._capture(source, {
      onChunk: (chunk, times) => {
        if (ear.dead || run !== this._run) return;
        if (ear.queue.length >= MAX_QUEUE) {
          ear.queue.shift();
          this._report(new AppError('overloaded', 'speech is arriving faster than it can be transcribed'), false, 'overloaded');
        }
        ear.queue.push({ chunk, times });
        if (!ear.pumping) ear.pumping = this._pump(ear, run).finally(() => { ear.pumping = null; });
      },
      onLevel: (rms) => { if (!ear.dead) this.emit('level', side ? { rms, side } : { rms }); },
    });
    ear.openedAt = Math.max(0, Math.round(this.now() - this._startedAt));
    ear.mute = (muted) => { ear.muted = muted; this._applyMute(ear); };
    ear.finish = async () => {
      if (ear.dead) return;
      try { await ear.session.flush(); } catch { /* nothing pending */ }
      ear.session.setMuted(true);
      while (ear.pumping) await ear.pumping;
    };
    ear.close = () => {
      if (ear.dead) return;
      ear.dead = true;
      ear.queue.length = 0;
      ear.release?.();
      try { ear.session.close(); } catch { /* already closed */ }
      if (source === 'mic') this._releaseMic();
    };
    if (source === 'file') this._followMedia(ear);
    return ear;
  }

  /** Transcribe queued utterances one at a time, in order. @param {any} ear @param {number} run */
  async _pump(ear, run) {
    while (ear.queue.length && !ear.dead && run === this._run) {
      const { chunk, times } = ear.queue.shift();
      this._busy(1, ear.side);
      try {
        await this._heard(ear, run, chunk, times);      // hands over to the chain before "thinking" is released
      } finally {
        if (run === this._run) this._busy(-1);
      }
    }
  }

  /**
   * Transcribe one captured utterance and pass it on.
   * @param {any} ear @param {number} run @param {Float32Array} chunk @param {any} times
   */
  async _heard(ear, run, chunk, times) {
    const started = this.now();
    let result = null;
    try {
      result = await ear.stt.transcribe(chunk, ear.lang, { signal: this._abort.signal });
    } catch (err) {
      if (run === this._run) this._report(err, FATAL.has(codeOf(err)) && codeOf(err) !== 'unsupported-language');
    }
    if (run !== this._run || ear.dead) return;
    const text = normaliseText(result?.text);
    if (!text) return;
    {
      /** @type {Side} */
      const side = ear.side || this._sideOf(text, result.lang);
      let lang = ear.lang;
      if (lang === 'auto') {
        lang = this.config.kind === 'converse' ? this.config[side].lang : this._known(result.lang) || 'auto';
      }
      const seg = this._segment(side, lang);
      if (times?.media) { seg.t0 = times.media.t0; seg.t1 = times.media.t1; }
      else if (times) { seg.t0 = ear.openedAt + times.t0; seg.t1 = ear.openedAt + times.t1; }
      if (ear.lang === 'auto' && result.lang) seg.source.detected = this._known(result.lang) || result.lang;
      seg.source.text = text;
      seg.ms.stt = Math.max(0, Math.round(this.now() - started));
      this._utterance(seg, { timed: Boolean(times) });
    }
  }

  /** An app language code for whatever an engine reported, or '' when unknown. @param {string} [code] */
  _known(code) {
    if (!code || code === 'auto' || code === 'und') return '';
    const languages = this._mods.languages;
    try { return languages?.resolveLang?.(code)?.code || (languages ? '' : code) || code; } catch { return code; }
  }

  /**
   * Open a capture session on the configured input.
   * @param {string} source 'mic' | 'tab' | 'file'
   * @param {Record<string, any>} handlers  onChunk / onSamples / onLevel
   */
  async _capture(source, handlers) {
    const capture = 'capture' in (this.deps.modules || {}) ? this.deps.modules.capture : await loadModule('capture');
    if (!capture) throw new AppError('not-supported', 'audio capture is not available', { feature: 'capture' });
    this._mods.capture = capture;
    const { stream, element } = this.config.input || {};
    let session;
    try {
      if (source === 'file') {
        if (!element) throw new AppError('file-unreadable', 'no media element to listen to');
        const destination = this.router ? this.router.node('main') : undefined;
        session = await capture.openElementSession(element, { ...handlers, originalVolume: this._originalVolume(), ...(destination ? { destination } : {}) });
      } else if (source === 'tab') {
        if (!stream) throw new AppError('tab-no-audio', 'no shared tab to listen to');
        session = await capture.openStreamSession(stream, handlers);
      } else {
        session = await capture.openStreamSession(await this._mic(capture), handlers);
      }
    } catch (err) {
      if (source === 'mic') this._releaseMic();
      if (codeOf(err) === 'no-audio-track' && source === 'tab') throw new AppError('tab-no-audio', err.message);
      throw err;
    }
    try { await session.resume?.(); } catch { /* resumes on the next user gesture */ }
    return session;
  }

  _originalVolume() {
    const volume = Number(this._get('audio.originalVolume'));
    return Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 0.12;
  }

  /** The microphone stream of this session (opened once, shared by everything that listens). @param {any} capture */
  async _mic(capture) {
    if (this._stream) return this._stream;
    const ask = this.deps.getUserMedia || (() => {
      const devices = globalThis.navigator?.mediaDevices;
      if (!devices?.getUserMedia) {
        const insecure = globalThis.isSecureContext === false;
        throw new AppError(insecure ? 'insecure' : 'not-supported', 'the microphone is not available here', { feature: 'getUserMedia' });
      }
      return devices.getUserMedia(capture?.MIC_CONSTRAINTS || { audio: true });
    });
    const run = this._run;
    let stream;
    try {
      stream = await ask();
    } catch (err) {
      if (err instanceof AppError) throw err;
      const denied = err?.name === 'NotAllowedError' || err?.name === 'SecurityError';
      throw new AppError(denied ? 'mic-denied' : 'mic-unavailable', String(err?.message || err?.name || 'microphone'), { name: err?.name || '' });
    }
    if (run !== this._run) {
      try { for (const track of stream.getTracks()) track.stop(); } catch { /* not a real stream */ }
      throw new AppError('aborted', 'stopped while opening the microphone');
    }
    this._stream = stream;
    return stream;
  }

  /** Give the microphone back once nothing listens to it any more. */
  _releaseMic() {
    const inUse = [this._ear, ...this._closing].some((ear) => ear && !ear.dead && ear.kind === 'chunk') || this._links.length > 0;
    if (inUse || !this._stream) return;
    try { for (const track of this._stream.getTracks()) track.stop(); } catch { /* not a real stream */ }
    this._stream = null;
  }

  /**
   * A media file is the clock: while it is paused nothing is captured, and a pause hands over what was heard so far
   * (the tail batch, the pending utterance, and end-of-audio for a live session).
   * @param {any} ear
   */
  _followMedia(ear) {
    const element = this.config.input?.element;
    if (!element?.addEventListener) return;
    const run = this._run;
    const alive = () => run === this._run && !ear.dead;
    const onPlay = () => {
      if (!alive()) return;
      this._mediaPaused = false;
      this._applyMute(ear);
      ear.session?.resume?.().catch?.(() => {});
      this._refresh();
    };
    const onPause = async () => {
      if (!alive() || this._mediaPaused) return;
      this._mediaPaused = true;
      try { await ear.session?.flush?.(); } catch { /* nothing pending */ }
      if (!alive()) return;
      this._applyMute(ear);
      for (const link of this._links) {
        try { if (typeof link.rt.setPaused !== 'function') link.rt.endAudioStream?.(); } catch { /* not connected */ }
      }
      this._refresh();
    };
    element.addEventListener('play', onPlay);
    element.addEventListener('pause', onPause);
    element.addEventListener('ended', onPause);
    ear.release = () => {
      element.removeEventListener('play', onPlay);
      element.removeEventListener('pause', onPause);
      element.removeEventListener('ended', onPause);
    };
    if (element.paused || element.ended) {
      this._mediaPaused = true;
      this._applyMute(ear);
    }
  }

  /** Capture is muted while the app speaks (ducking) and while a media file is paused. @param {any} ear */
  _applyMute(ear) {
    if (!ear || ear.dead) return;
    const muted = Boolean(ear.muted || this._mediaPaused);
    ear.session?.setMuted?.(muted);
    if (ear.kind !== 'live') return;
    // A paused live session is told the audio ended and is kept alive with silence.
    for (const link of this._links) { try { link.rt.setPaused?.(muted); } catch { /* not connected */ } }
  }

  // ---------------------------------------------------------------------------------------------
  // Flow 3 and 4 — live speech-to-speech
  // ---------------------------------------------------------------------------------------------

  /**
   * The live sessions this configuration needs, or null when the live model does not know one of the languages
   * (the caller falls back to chunked). Anything else that is wrong — no key, local-only — is thrown.
   * @returns {Array<{engine: any, target: string, source: string, speaker: Side, listener: string}>|null}
   */
  _realtimePlan() {
    const { kind, a, b } = this.config;
    const wanted = kind === 'converse'
      ? [{ target: a.lang, source: b.lang, speaker: /** @type {Side} */ ('b'), listener: 'a' }, { target: b.lang, source: a.lang, speaker: /** @type {Side} */ ('a'), listener: 'b' }]
      : [{ target: a.lang, source: b.lang || 'auto', speaker: /** @type {Side} */ ('b'), listener: 'main' }];
    const plan = [];
    for (const want of wanted) {
      const engine = this.engines.resolveEngine('realtime', this.settings, { lang: want.target });
      if (!engine) {
        const descriptors = this.engines.listEngines('realtime');
        const why = descriptors.map((descriptor) => this.engines.unusableReason(descriptor, this.settings, { lang: want.target }));
        if (why.length && why.every((reason) => reason === 'unsupported-language')) return null;
        const data = { kind: 'realtime', lang: want.target, engine: descriptors[0]?.id || '' };
        const keyless = descriptors[why.indexOf('key-missing')];
        if (keyless) throw new AppError('key-missing', 'the live engine needs a key', { ...data, engine: keyless.id, needs: this.engines.missingKeys(keyless, this.settings) });
        if (why.includes('local-only')) throw new AppError('local-only', 'live translation is a cloud service', data);
        throw new AppError('not-supported', 'no live engine is available', data);
      }
      plan.push({ ...want, engine });
    }
    return plan;
  }

  /** The glossary and register as an instruction for a live session ('' when there is nothing to say). @param {any} link */
  async _instruction(link) {
    const srcLang = link.source === 'auto' ? undefined : link.source;
    const terms = this._termsFor(srcLang, link.target);
    const formality = this._get('features.formality') || 'auto';
    if (!terms.length && formality === 'auto') return '';
    const options = { terms, srcLang, tgtLang: link.target, formality };
    try {
      if (typeof link.engine.buildInstruction === 'function') return link.engine.buildInstruction(options) || '';
      const given = this.deps.modules || {};
      const realtime = 'realtime' in given ? given.realtime : await loadModule('realtime');
      if (typeof realtime?.buildInstruction === 'function') return realtime.buildInstruction(options) || '';
      return terms.length ? this._mods.glossary.promptBlock(terms, { srcLang, tgtLang: link.target }) : '';
    } catch { return ''; }
  }

  /** @param {number} run @param {NonNullable<ReturnType<Session['_realtimePlan']>>} plan */
  async _openRealtime(run, plan) {
    const source = this.config.input?.type === 'tab' || this.config.input?.type === 'file' ? this.config.input.type : 'mic';
    const echoTarget = this.config.kind === 'listen' && Boolean(this._get('features.echoTarget'));
    const voice = this._get('audio.liveVoice') || undefined;
    try {
      for (const want of plan) {
        const link = { ...want, id: `to-${want.listener}`, rt: null, seg: null, heard: '', heardLang: '', instruction: '', startedAt: 0, talking: false, state: '' };
        link.instruction = await this._instruction(link);
        if (run !== this._run) return;
        const destination = this.router ? this.router.node(want.listener) : undefined;
        link.rt = await want.engine.open({
          id: link.id,
          target: want.target,
          ...(want.source && want.source !== 'auto' ? { source: want.source } : {}),
          echoTarget,
          ...(destination ? { destination } : {}),
          ...(link.instruction ? { systemInstruction: link.instruction } : {}),
          ...(voice ? { voice } : {}),
          onTurn: (turn) => { if (run === this._run) this._liveTurn(link, turn); },
          onTranscript: (update) => { if (run === this._run) this._liveTranscript(link, update); },
          onState: (state) => { if (run === this._run) this._liveState(link, state); },
          onError: (err) => { if (run === this._run) this._liveError(link, err); },
          onUsage: (usage) => { if (run === this._run) this._liveUsage(link, usage); },
          onLevel: () => {},
        });
        this._links.push(link);
      }
      await Promise.all(this._links.map((link) => (typeof link.rt.connect === 'function' ? link.rt.connect() : null)));
      if (run !== this._run) return;
      const ear = { kind: 'live', side: null, dead: false, muted: false, session: null };
      ear.session = await this._capture(source, {
        onSamples: (samples) => { for (const link of this._links) link.rt.sendSamples(samples); },
        onLevel: (rms) => { if (!ear.dead) this.emit('level', { rms }); },
      });
      ear.mute = (muted) => { ear.muted = muted; this._applyMute(ear); };
      ear.finish = async () => {
        try { await ear.session.flush(); } catch { /* nothing pending */ }
        ear.session.setMuted(true);
      };
      ear.close = () => {
        if (ear.dead) return;
        ear.dead = true;
        ear.release?.();
        try { ear.session.close(); } catch { /* already closed */ }
      };
      if (run !== this._run) { ear.close(); return; }
      if (source === 'file') this._followMedia(ear);
      this.flow = 'realtime';
      this._ear = ear;
    } catch (err) {
      for (const link of this._links.splice(0)) { try { link.rt.close?.(); } catch { /* never opened */ } }
      throw err;
    }
  }

  /**
   * The growing transcripts of a turn. Only a link that is producing output is showing a translation: its segment
   * appears with the first translated words, and the link that merely hears its own target language stays silent.
   * @param {any} link @param {{kind: 'input'|'output', text: string, final: boolean, lang?: string}} update
   */
  _liveTranscript(link, update) {
    const text = normaliseText(update?.text);
    if (!text) return;
    if (update.kind === 'input') {
      link.heard = text;
      link.heardLang = this._known(update.lang) || link.heardLang;
      if (!link.startedAt) { link.startedAt = this.now(); link.heardAt = this._clock(); }
      if (link.seg && !update.final) { link.seg.source.text = text; this.emit('segment', link.seg); }
      return;
    }
    if (update.final) return;                 // the finished turn follows at once (onTurn)
    if (!link.seg) {
      link.seg = this._segment(link.speaker, this._liveSource(link));
      link.seg.target.engine = link.engine.id || 'gemini-live';
      if (link.startedAt) {          // the turn began when its first words were heard, not when the translation did
        link.seg.t0 = Math.min(link.seg.t0, link.heardAt);
        link.seg.ms.total = Math.max(0, Math.round(this.now() - link.startedAt));
      }
    }
    link.seg.source.text = link.heard;
    link.seg.target.text = text;
    this.emit('segment', link.seg);
    if (!link.talking) {
      link.talking = true;
      this._duck(true);
      this._refresh();
    }
  }

  /** Language of what a link is hearing: what the model detected, else what the configuration says. @param {any} link */
  _liveSource(link) {
    return link.heardLang || (link.source && link.source !== 'auto' ? link.source : 'auto');
  }

  /**
   * A finished turn. Without output it was speech already in this link's target language: the other link
   * translates it, this one stays silent.
   * @param {any} link @param {{input?: string, output?: string, inLang?: string, outLang?: string}} turn
   */
  _liveTurn(link, turn) {
    const output = normaliseText(turn?.output);
    const input = normaliseText(turn?.input) || link.heard;
    const seg = link.seg;
    link.heardLang = this._known(turn?.inLang) || link.heardLang;
    const srcLang = this._liveSource(link);
    link.seg = null;
    link.heard = '';
    link.heardLang = '';
    link.startedAt = 0;
    if (link.talking) this._liveQuiet(link);
    if (!output) {
      if (seg) this._abandon(seg);
      return;
    }
    const made = seg || this._segment(link.speaker, srcLang);
    made.source.text = input;
    if (srcLang !== 'auto') {
      made.source.lang = srcLang;
      if (!link.source || link.source === 'auto') made.source.detected = srcLang;
    }
    made.target.text = output;
    made.target.engine = link.engine.id || 'gemini-live';
    this._utterance(made, { translated: true });
  }

  /** A link finished a turn: it counts as talking until its audio has played out. @param {any} link */
  _liveQuiet(link) {
    const run = this._run;
    const done = () => {
      if (run !== this._run) return;
      link.talking = false;
      if (!this._links.some((candidate) => candidate.talking) && this._speechPending === 0) this._duck(false);
      this._refresh();
    };
    const started = this.now();
    const check = () => {
      if (run !== this._run) return;
      const playing = Number(link.rt?.scheduled?.size) > 0;
      if (playing && this.now() - started < LIVE_PLAYOUT_MS) {
        const timer = setTimeout(check, 120);
        /** @type {any} */ (timer)?.unref?.();
      } else done();
    };
    check();
  }

  /** Connection state of a live link. @param {any} link @param {string} state */
  _liveState(link, state) {
    link.state = state;
    if (this._state.phase === 'draining' || this._state.phase === 'error' || this._state.phase === 'connecting') return;
    if (state === 'reconnecting') this._detail = 'reconnecting';
    else if (this._detail === 'reconnecting' && !this._links.some((candidate) => candidate.state === 'reconnecting')) this._detail = undefined;
    this._refresh();
  }

  /** @param {any} link @param {any} err */
  _liveError(link, err) {
    const code = codeOf(err);
    if (code === 'setup-degraded' || code === 'aborted') return;      // the session works; nothing for the user to do
    this._report(err, err?.data?.fatal === true);
  }

  /** Usage of all live sessions together. @param {any} link @param {Record<string, any>} usage */
  _liveUsage(link, usage) {
    this._usage.set(link.id, usage || {});
    /** @type {Record<string, any>} */
    const total = {};
    for (const one of this._usage.values()) {
      for (const [key, value] of Object.entries(one)) {
        if (typeof value === 'number') total[key] = (total[key] || 0) + value;
      }
    }
    this.emit('usage', total);
  }

  // ---------------------------------------------------------------------------------------------
  // The chain
  // ---------------------------------------------------------------------------------------------

  /**
   * A transcription or translation started (+1) or finished (−1).
   * @param {number} delta @param {Side|null} [side]
   */
  _busy(delta, side) {
    this._thinking = Math.max(0, this._thinking + delta);
    if (side !== undefined && delta > 0) this._thinkingSide = side;
    this._refresh();
  }

  /**
   * A final utterance enters the chain. Utterances are processed one after the other, in the order they were said.
   * @param {Segment} seg @param {{translated?: boolean, timed?: boolean, signal?: AbortSignal}} [opts]
   * @returns {Promise<void>}
   */
  _utterance(seg, opts = {}) {
    const run = this._run;
    seg.source.text = normaliseText(seg.source.text, this.config.kind === 'text');
    seg.source.final = true;
    if (!opts.timed) seg.t1 = Math.max(seg.t0, this._clock());
    this._lastSide = seg.side;
    if (!this._title && seg.source.text) this._title = Array.from(seg.source.text).slice(0, 80).join('');
    if (this.transcribeOnly) {
      seg.target = { lang: seg.source.lang, text: seg.source.text, final: true, engine: 'none' };
      seg.ms.total = seg.ms.stt || 0;
      this._done(seg);
      return Promise.resolve();
    }
    if (opts.translated) {           // a live turn: already translated and spoken
      this._finish(seg);
      return Promise.resolve();
    }
    this.emit('segment', seg);
    this._busy(1, seg.side);         // counted from now, not from its turn in the queue: no flicker back to "listening"
    const job = () => (run === this._run ? this._process(seg, run, opts) : undefined);
    const next = this._chain.then(job, job);
    this._chain = next.catch(() => {});
    return next;
  }

  /** @param {Segment} seg */
  _done(seg) {
    this._finals += 1;
    this.emit('segment', seg);
    this._saveSegment(seg);
  }

  /** An interim segment that will never become final (its turn was cut off). @param {Segment} seg */
  _abandon(seg) {
    seg.source.final = true;
    seg.target.final = true;
    seg.target.error = 'cancelled';
    this.emit('segment', seg);
  }

  /** Translate, localise, publish and speak one utterance. @param {Segment} seg @param {number} run @param {{signal?: AbortSignal}} opts */
  async _process(seg, run, opts) {
    const signal = opts.signal || this._abort.signal;
    try {
      if (!seg.source.text) { this.segments.delete(seg.id); return; }
      await this._translate(seg, signal);
      if (run !== this._run || signal.aborted) throw new AppError('aborted');
      seg.ms.total = (seg.ms.stt || 0) + (seg.ms.mt || 0);
      this._finish(seg);
      this._say(seg);            // queued before "thinking" ends, so the state goes straight to "speaking"
    } catch (err) {
      if (run !== this._run || signal.aborted) {
        if (signal !== this._abort.signal) this.segments.delete(seg.id);     // superseded typed text
        return;
      }
      seg.target.final = true;
      seg.target.error = codeOf(err);
      this.emit('segment', seg);
      this._report(err, FATAL_MT.has(codeOf(err)));
    } finally {
      if (run === this._run) this._busy(-1);
    }
  }

  /** Steps 5–8 for a translated segment: localise, publish, enrich. @param {Segment} seg */
  _finish(seg) {
    this._localise(seg);
    seg.target.final = true;
    this._done(seg);
    this._enricher?.add(seg, { context: this._context(seg) });
  }

  /**
   * Steps 2–4: translation memory, glossary-aware machine translation, memory store.
   * @param {Segment} seg @param {AbortSignal} signal
   */
  async _translate(seg, signal) {
    const { glossary } = this._mods;
    const text = seg.source.text;
    const tgtLang = seg.target.lang;
    let srcLang = seg.source.lang;
    const started = this.now();
    const took = () => Math.max(0, Math.round(this.now() - started));

    if (srcLang !== 'auto' && sameLang(srcLang, tgtLang) && srcLang === tgtLang) {
      seg.target.text = text;
      seg.target.engine = 'none';
      seg.ms.mt = 0;
      return;
    }

    const memory = this._get('features.tm') !== false && srcLang !== 'auto' ? this._tm : null;
    if (memory) {
      let hit = null;
      try { hit = await memory.lookup(srcLang, tgtLang, text); } catch { hit = null; }
      if (signal.aborted) throw new AppError('aborted');
      if (hit && hit.kind === 'exact' && hit.target) {
        seg.target.text = hit.target;
        seg.target.engine = 'tm';
        seg.tm = { kind: 'exact', score: hit.score ?? 1 };
        seg.ms.mt = took();
        return;
      }
    }

    const engine = this.engines.requireEngine('mt', this.settings, { lang: srcLang, tgt: tgtLang });
    const scope = { srcLang: srcLang === 'auto' ? undefined : srcLang, tgtLang };
    const terms = this._termsFor(srcLang, tgtLang);
    const formality = this._get('features.formality') || 'auto';
    let result;
    if (engine.llm) {
      const block = terms.length ? glossary.promptBlock(terms, { ...scope, text }) : '';
      result = await engine.translate(text, srcLang, tgtLang, { ...(block ? { glossary: block } : {}), formality, context: this._context(seg), signal });
    } else {
      const guarded = terms.length ? glossary.protect(text, terms, scope) : { text, slots: [] };
      result = await engine.translate(guarded.text, srcLang, tgtLang, { formality, signal });
      if (guarded.slots.length) {
        // The engine's own romanization still has the placeholders in it.
        result = { ...result, text: glossary.restore(String(result?.text ?? ''), guarded.slots).text, roman: undefined };
      }
    }
    if (signal.aborted) throw new AppError('aborted');
    const translated = String(result?.text ?? '').trim();
    if (!translated) throw new AppError('empty-translation', 'the engine returned nothing', { engine: engine.id });
    seg.target.text = translated;
    seg.target.engine = engine.id;
    if (result.roman) seg.target.roman = String(result.roman);
    seg.ms.mt = took();

    if (srcLang === 'auto') {
      let detected = this._known(result.detected);
      if (!detected) {
        try { detected = this._mods.detect?.guessLanguage(text)?.lang || ''; } catch { detected = ''; }
      }
      if (detected) { seg.source.detected = detected; seg.source.lang = detected; srcLang = detected; }
    }
    if (memory || (this._tm && this._get('features.tm') !== false && srcLang !== 'auto')) {
      this._tm.store(srcLang, tgtLang, text, translated, { engine: engine.id }).catch(() => {});
    }
  }

  /** Up to three earlier sentence pairs, oriented like this segment's direction, for LLM translators. @param {Segment} seg */
  _context(seg) {
    const pairs = [];
    const all = [...this.segments.values()];
    for (let i = all.length - 1; i >= 0 && pairs.length < CONTEXT_PAIRS; i--) {
      const earlier = all[i];
      if (earlier === seg || earlier.seq >= seg.seq || !earlier.target.final || earlier.target.error || !earlier.target.text) continue;
      if (sameLang(earlier.source.lang, seg.source.lang)) pairs.unshift({ source: earlier.source.text, target: earlier.target.text });
      else if (sameLang(earlier.target.lang, seg.source.lang)) pairs.unshift({ source: earlier.target.text, target: earlier.source.text });
    }
    return pairs;
  }

  /** Who reads/hears the translation of a segment: 'a', 'b', or 'main' for one-way listening. @param {Segment} seg */
  _listener(seg) {
    return this.config.kind === 'listen' ? 'main' : other(seg.side);
  }

  /**
   * How the listener of a segment wants quantities expressed. The device owner's own preferences apply when the
   * translation is for them; the other party gets the defaults of their language's home locale.
   * @param {Segment} seg @returns {{prefs: LocalePrefs, srcRegion: string}|null}
   */
  _prefsFor(seg) {
    const { adapt, languages } = this._mods;
    if (!adapt) return null;
    const localeOf = (code) => {
      try { return languages?.localeFor?.(code) || likelyLocale(code); } catch { return likelyLocale(code); }
    };
    let mine = null;
    try { mine = this.deps.prefs ? this.deps.prefs() : null; } catch { mine = null; }
    if (!mine) mine = adapt.defaultPrefs(localeOf(this.config.a.lang));
    const forOwner = this.config.kind === 'text' ? sameLang(seg.target.lang, mine.locale) : this._listener(seg) !== 'b';
    const theirs = (code) => adapt.defaultPrefs(localeOf(code), mine.timeZone);
    const prefs = forOwner ? mine : theirs(seg.target.lang);
    const speakerIsOwner = this.config.kind === 'text' ? sameLang(seg.source.lang, mine.locale) : seg.side === 'a';
    const srcRegion = regionOfLocale(speakerIsOwner ? mine.locale : localeOf(seg.source.lang));
    return { prefs, srcRegion };
  }

  /** Steps 3b, 5 and 6: glossary verification, locale adaptation, romanization. @param {Segment} seg */
  _localise(seg) {
    const { glossary, adapt } = this._mods;
    const srcLang = seg.source.lang === 'auto' ? undefined : seg.source.lang;
    const terms = this._termsFor(seg.source.lang, seg.target.lang);
    if (terms.length && seg.target.engine !== 'none') {
      try {
        const checked = glossary.verify(seg.source.text, seg.target.text, terms, { srcLang, tgtLang: seg.target.lang });
        seg.terms = checked.hits.length || checked.misses.length ? { hits: checked.hits, misses: checked.misses } : null;
      } catch { seg.terms = null; }
    }
    if (adapt && this._get('features.adapt') !== false && srcLang) {
      try {
        const listener = this._prefsFor(seg);
        let rates = null;
        try { rates = this.deps.rates ? this.deps.rates() : null; } catch { rates = null; }
        seg.adaptations = adapt.adapt(seg.source.text, srcLang, listener.prefs, {
          ...(rates ? { rates } : {}), now: new Date(this.now()), srcRegion: listener.srcRegion,
        }) || [];
      } catch { seg.adaptations = []; }
    }
    this._romanise(seg);
  }

  /**
   * Romanization of the translation, for a reader who cannot read its script: the engine's own when it sent one,
   * else the offline transliterator. 'auto' romanizes only when the script differs from the device owner's.
   * @param {Segment} seg
   */
  _romanise(seg) {
    const policy = this._get('features.romanize') ?? 'auto';
    const { detect, romanize, languages } = this._mods;
    const drop = () => { delete seg.target.roman; };
    if (policy === 'off' || seg.target.engine === 'none' || !seg.target.text) return drop();
    let script = '';
    try { script = detect ? detect.scriptOf(seg.target.text) : ''; } catch { script = ''; }
    if (!script || script === 'Zyyy') {
      try { script = languages?.getLang?.(seg.target.lang)?.script || likelyScript(seg.target.lang); } catch { script = likelyScript(seg.target.lang); }
    }
    if (!script || script === 'Latn') return drop();
    if (policy === 'auto') {
      const ownerLang = this.config.kind === 'text' ? this._uiLang() : this.config.a.lang;
      let mine = '';
      try { mine = languages?.getLang?.(ownerLang)?.script || likelyScript(ownerLang); } catch { mine = likelyScript(ownerLang); }
      if (mine === script) return drop();
    }
    if (seg.target.roman) return undefined;
    try {
      if (!romanize || !romanize.canRomanize(script)) return drop();
      const roman = romanize.romanize(seg.target.text, seg.target.lang);
      if (roman && roman !== seg.target.text) seg.target.roman = roman; else drop();
    } catch { drop(); }
    return undefined;
  }

  // ---------------------------------------------------------------------------------------------
  // Voice
  // ---------------------------------------------------------------------------------------------

  /** Should the microphone close while the app speaks? */
  _shouldDuck() {
    const setting = this._get('audio.duck') || 'auto';
    if (setting === 'on') return true;
    if (setting === 'off') return false;
    // A live interpreter talks while the speaker is still talking: closing the microphone would cut the speaker off.
    // The microphone's echo cancellation keeps the app's voice out instead, unless ducking is asked for.
    if (this.flow === 'realtime') return false;
    // Two people sharing earbuds, or everything on headphones: the microphone does not hear the app.
    if (!this.router) return true;
    try {
      if (this.router.mode === 'split') return false;
      return this.router.headphonesLikely?.() !== true;
    } catch { return true; }
  }

  /** @param {boolean} on */
  _duck(on) {
    const input = this.config.input?.type || 'mic';
    if (input === 'tab' || input === 'file') return;      // the app's voice is not in a tab's or a file's audio
    const want = on && this._shouldDuck();
    if (want === this._ducked) return;
    this._ducked = want;
    for (const ear of [this._ear, ...this._closing]) { try { ear?.mute?.(want); } catch { /* ear is gone */ } }
  }

  /**
   * Queue a translation for speaking. Utterances never overlap; the chain does not wait for the voice.
   * @param {Segment} seg @param {{replay?: boolean}} [opts]
   */
  _say(seg, opts = {}) {
    if (!opts.replay && (this.config.kind === 'text' || this._get('audio.speak') === false)) return;
    const text = seg.target.text;
    if (!text || seg.target.error) return;
    const run = this._run;
    const signal = this._abort.signal;
    const lang = seg.target.lang;
    this._speechPending += 1;
    if (this._speechPending === 1) this._speakingSide = seg.side;
    this._refresh();
    const job = async () => {
      try {
        if (signal.aborted || run !== this._run) return;
        let tts;
        try {
          tts = this.engines.requireEngine('tts', this.settings, { lang });
        } catch (err) {
          const voiceless = codeOf(err) === 'unsupported-language' || codeOf(err) === 'not-supported';
          this._report(voiceless ? new AppError('no-voice', err.message, { ...err.data, lang }) : err, false, `tts:${lang}`);
          return;
        }
        this._tts = tts;
        const listener = this._listener(seg);
        const destination = tts.routable && this.router ? this.router.node(listener) : undefined;
        const voice = this._get('audio.voices')?.[lang];
        const rate = Number(this._get('audio.rate')) || 1;
        this._speakingSide = seg.side;
        this._duck(true);
        this._refresh();
        const started = this.now();
        await tts.speak(text, lang, { rate, ...(voice ? { voice } : {}), ...(destination ? { destination } : {}), signal });
        if (!opts.replay) seg.ms.tts = Math.max(0, Math.round(this.now() - started));
      } catch (err) {
        if (!signal.aborted && run === this._run) this._report(err, false);
      } finally {
        if (run === this._run) {
          this._speechPending = Math.max(0, this._speechPending - 1);
          if (this._speechPending === 0 && !this._links.some((link) => link.talking)) this._duck(false);
          this._refresh();
        }
      }
    };
    this._speech = this._speech.then(job, job);
  }

  /** Speak a segment's translation again. @param {string} segmentId */
  replay(segmentId) {
    const seg = this.segments.get(segmentId);
    if (!seg || !seg.target.final) return;
    if (this._abort.signal.aborted) this._abort = new AbortController();
    this._say(seg, { replay: true });
  }

  // ---------------------------------------------------------------------------------------------
  // Typed input
  // ---------------------------------------------------------------------------------------------

  /**
   * Typed text through the same chain. `side` is who "says" it: the text is in that side's language (which may be
   * 'auto') and is translated for the other side. In a text session a new call supersedes the one in flight.
   * @param {string} text @param {Side} [side]
   * @returns {Promise<Segment|null>} the segment, or null for empty input
   */
  async pushText(text, side = 'a') {
    const speaker = side === 'b' ? 'b' : 'a';
    const isText = this.config.kind === 'text';
    if (!normaliseText(text, isText)) return null;
    if (this._abort.signal.aborted && !this._started) this._abort = new AbortController();
    if (!this._startedAt) this._startedAt = this.now();
    const run = this._run;
    let signal = this._abort.signal;
    if (isText) {
      this._textAbort?.abort();
      this._textAbort = new AbortController();
      signal = this._textAbort.signal;
    }
    try {
      await this._prepare();
    } catch (err) {
      this._report(err, false);
      return null;
    }
    if (run !== this._run || signal.aborted) return null;
    const srcLang = this.config.kind === 'listen' ? (this.config.b.lang || 'auto') : (this.config[speaker].lang || 'auto');
    const seg = this._segment(this.config.kind === 'listen' ? 'b' : speaker, srcLang);
    seg.source.text = text;
    await this._utterance(seg, { signal });
    return seg;
  }

  // ---------------------------------------------------------------------------------------------
  // History
  // ---------------------------------------------------------------------------------------------

  _history() {
    return Boolean(this.db) && this.config.kind !== 'text' && this._get('privacy.history') !== false;
  }

  /** Write the session record (never awaited by the caller). @param {boolean} ended */
  _saveSession(ended) {
    if (!this._history() || !this._startedAt) return;
    /** @type {SessionRecord} */
    const record = {
      id: this.id, kind: this.config.kind, mode: this.flow === 'realtime' || (ended && this._wasRealtime) ? 'realtime' : 'chunked',
      a: this.config.a?.lang || '', b: this.config.b?.lang || '',
      startedAt: this._startedAt, endedAt: ended ? this.now() : null, count: this._finals, title: this._title,
    };
    if (this.flow === 'realtime') this._wasRealtime = true;
    Promise.resolve().then(() => this.db.put('sessions', record)).catch((err) => this._storageFailed(err));
  }

  /** @param {Segment} seg */
  _saveSegment(seg) {
    if (!this._history() || !seg.target.final) return;
    this._dirty.set(seg.id, seg);
    if (this._flushTimer) return;
    this._flushTimer = setTimeout(() => this._flush(), this.timing.flushDelayMs);
    /** @type {any} */ (this._flushTimer)?.unref?.();
  }

  /** Store the collected segments in one go. */
  _flush() {
    if (this._flushTimer) { clearTimeout(this._flushTimer); this._flushTimer = null; }
    if (!this._dirty.size || !this.db) return;
    const rows = [...this._dirty.values()].map((seg) => ({ ...JSON.parse(JSON.stringify(seg)), sessionId: this.id }));
    this._dirty.clear();
    const write = typeof this.db.putMany === 'function'
      ? () => this.db.putMany('segments', rows)
      : () => Promise.all(rows.map((row) => this.db.put('segments', row)));
    Promise.resolve().then(write).catch((err) => this._storageFailed(err));
  }

  /** @param {any} err */
  _storageFailed(err) {
    this._report(new AppError('storage', String(err?.message || err)), false, 'storage');
  }
}
