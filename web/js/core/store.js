/**
 * Application state: a small path-addressed store with subscriptions.
 * Everything except the volatile `rt` branch is persisted to localStorage (API keys optionally to sessionStorage).
 */
import { Emitter } from './bus.js';

const STORAGE_KEY = 'l10n.v2';
const SECRETS_KEY = 'l10n.v2.keys';
const SCHEMA_VERSION = 1;

/** Factory so tests and resets get fresh objects. */
export function defaultState() {
  return {
    v: SCHEMA_VERSION,
    ui: {
      locale: 'auto',            // UI language tag or 'auto'
      theme: 'auto',             // 'auto' | 'light' | 'dark'
      textScale: 1,              // 0.85 … 1.6
      contrast: 'normal',        // 'normal' | 'high'
      motion: 'auto',            // 'auto' | 'reduced'
      digits: 'auto',            // 'auto' | 'latn' | 'native'
      onboarded: false,
      nav: 'converse',
      offlineAnnounced: false,   // the one-time "works offline now" toast has been shown
      deviceLocales: [],         // interface languages made on this device: [{tag, updatedAt, translated, total}]
    },
    langs: {
      a: '',                     // my language (filled on first run from the browser)
      b: '',                     // the other language
      recent: [],
    },
    locale: {                    // how quantities are localised for me
      region: '',                // ISO 3166 region ('' = from browser)
      measurement: 'auto',       // 'auto' | 'metric' | 'us' | 'uk'
      currency: 'auto',          // 'auto' | ISO 4217
      timeZone: 'auto',          // 'auto' | IANA
      numbering: 'auto',         // 'auto' | 'indian' | 'western'
    },
    engines: {
      mode: 'chunked',           // 'chunked' | 'realtime'
      stt: 'auto',               // 'auto' | 'webspeech' | 'whisper' | 'bhashini' | 'gemini' | 'box'
      whisperModel: 'base',      // 'tiny' | 'base' | 'small'
      mt: 'google',              // 'google' | 'bhashini' | 'gemini' | 'claude' | 'device' | 'box'
      mtFallback: true,        // when Google's endpoint fails, try MyMemory (a second company sees the text)
      tts: 'browser',            // 'browser' | 'bhashini' | 'box'
      tokenEndpoint: '',
      boxUrl: '',
      claudeModel: '',           // '' = engine default
      geminiModel: '',           // '' = engine default
      liveModel: '',             // '' = engine default (Gemini Live translate model)
    },
    keys: { gemini: '', anthropic: '', bhashiniUser: '', bhashiniKey: '' },
    audio: {
      speak: true,
      rate: 1,
      voices: {},                // lang → voiceURI
      liveVoice: '',             // preset voice of the real-time engine ('' = the engine's own choice)
      duck: 'auto',              // 'auto' | 'on' | 'off'  (pause the mic while the app speaks)
      routing: 'default',        // 'default' | 'split' | 'devices'
      sinkA: '',
      sinkB: '',
      originalVolume: 0.12,
    },
    features: {
      adapt: true,               // localise quantities
      glossary: true,
      tm: true,
      romanize: 'auto',          // 'auto' (when the reader's script differs) | 'on' | 'off'
      verify: false,             // meaning check (back-translation)
      notes: false,              // interpreter's notes (LLM)
      echoTarget: false,
      formality: 'auto',         // 'auto' | 'formal' | 'casual'
    },
    converse: { turn: 'auto', table: false },
    listen: { source: 'mic', from: 'auto', bilingual: true, captionScale: 1 },
    text: { from: 'auto', to: '' },   // to: '' follows the other party's language of the conversation
    rooms: { name: '', lang: '', transport: 'peer', speak: false, captionScale: 1 },
    privacy: { history: true, rememberKeys: true, localOnly: false },
    rt: {},                      // runtime-only, never persisted
  };
}

/** @param {any} target @param {any} source */
function deepMerge(target, source) {
  if (!source || typeof source !== 'object') return target;
  for (const [key, value] of Object.entries(source)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && target[key] && typeof target[key] === 'object' && !Array.isArray(target[key])) {
      deepMerge(target[key], value);
    } else if (key in target || typeof target !== 'object') {
      target[key] = value;
    } else {
      target[key] = value;
    }
  }
  return target;
}

/** One-time import of the v1 settings (individual `l10n.*` localStorage keys). @param {Storage} storage */
function migrateV1(storage, state) {
  const get = (key) => { try { return storage.getItem(key); } catch { return null; } };
  if (get('l10n.mode') == null && get('l10n.src') == null && get('l10n.apiKey') == null) return false;
  const provider = get('l10n.provider');
  const apiKey = get('l10n.apiKey') || '';
  if (get('l10n.src')) state.langs.a = get('l10n.src');
  if (get('l10n.tgt')) state.langs.b = get('l10n.tgt');
  if (get('l10n.mode') === 'realtime') state.engines.mode = 'realtime';
  if (provider === 'claude') { state.engines.mt = 'claude'; state.keys.anthropic = apiKey; } else {
    state.keys.gemini = apiKey;
    if (provider === 'gemini' || provider === 'bhashini') state.engines.mt = provider;
  }
  if (get('l10n.tts') === 'bhashini') state.engines.tts = 'bhashini';
  if (get('l10n.micEngine') === 'media') state.engines.stt = 'whisper';
  state.keys.bhashiniUser = get('l10n.bhashiniUserId') || '';
  state.keys.bhashiniKey = get('l10n.bhashiniKey') || '';
  state.engines.tokenEndpoint = get('l10n.tokenEndpoint') || '';
  state.features.echoTarget = get('l10n.echoTarget') === '1';
  return true;
}

export class Store extends Emitter {
  /**
   * @param {{storage?: Storage|null, session?: Storage|null}} [opts]
   */
  constructor(opts = {}) {
    super();
    this._storage = opts.storage === undefined ? safeStorage('localStorage') : opts.storage;
    this._session = opts.session === undefined ? safeStorage('sessionStorage') : opts.session;
    this.state = defaultState();
    this._timer = null;
    this._load();
  }

  _load() {
    if (!this._storage) return;
    let raw = null;
    try { raw = this._storage.getItem(STORAGE_KEY); } catch { /* storage blocked */ }
    if (raw) {
      try {
        const saved = JSON.parse(raw);
        delete saved.rt;
        deepMerge(this.state, saved);
      } catch { /* corrupted: keep defaults */ }
    } else if (migrateV1(this._storage, this.state)) {
      this._save();
    }
    if (!this.state.privacy.rememberKeys && this._session) {
      try { deepMerge(this.state.keys, JSON.parse(this._session.getItem(SECRETS_KEY) || '{}')); } catch { /* ignore */ }
    }
    this.state.v = SCHEMA_VERSION;
  }

  _save() {
    if (!this._storage) return;
    const { rt, ...persisted } = this.state;
    const remember = this.state.privacy.rememberKeys;
    const payload = remember ? persisted : { ...persisted, keys: { gemini: '', anthropic: '', bhashiniUser: '', bhashiniKey: '' } };
    try {
      this._storage.setItem(STORAGE_KEY, JSON.stringify(payload));
      if (this._session) {
        if (remember) this._session.removeItem(SECRETS_KEY);
        else this._session.setItem(SECRETS_KEY, JSON.stringify(this.state.keys));
      }
    } catch { /* quota or blocked: settings stay in memory */ }
  }

  /** Write pending changes now (call on pagehide). */
  flush() {
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    this._save();
  }

  /**
   * @param {string} path  dot path, e.g. 'ui.theme'
   * @returns {any}
   */
  get(path) {
    let node = this.state;
    for (const key of path.split('.')) {
      if (node == null) return undefined;
      node = node[key];
    }
    return node;
  }

  /**
   * @param {string} path
   * @param {any} value
   */
  set(path, value) {
    const keys = path.split('.');
    let node = this.state;
    for (const key of keys.slice(0, -1)) {
      if (node[key] == null || typeof node[key] !== 'object') node[key] = {};
      node = node[key];
    }
    const last = keys[keys.length - 1];
    if (Object.is(node[last], value)) return;
    node[last] = value;
    this._notify(path);
    if (keys[0] !== 'rt') {
      if (this._timer) clearTimeout(this._timer);
      this._timer = setTimeout(() => { this._timer = null; this._save(); }, 120);
    }
  }

  /** @param {string} path @param {(current: any) => any} fn */
  update(path, fn) {
    this.set(path, fn(this.get(path)));
  }

  /**
   * Subscribe to a path; fires for changes at, below or above it.
   * @param {string} path  dot path or '*'
   * @param {(value: any, changedPath: string) => void} fn
   * @returns {() => void}
   */
  subscribe(path, fn) {
    return this.on('change', (changed) => {
      if (path === '*' || changed === path || changed.startsWith(`${path}.`) || path.startsWith(`${changed}.`)) {
        fn(this.get(path === '*' ? changed : path), changed);
      }
    });
  }

  /** @param {string} path */
  _notify(path) {
    this.emit('change', path);
  }

  /** Remove every saved setting and return to defaults (keeps nothing, including keys). */
  reset() {
    this.state = defaultState();
    try {
      this._storage?.removeItem(STORAGE_KEY);
      this._session?.removeItem(SECRETS_KEY);
    } catch { /* ignore */ }
    this._notify('*');
  }
}

/** @param {'localStorage'|'sessionStorage'} name @returns {Storage|null} */
function safeStorage(name) {
  try {
    const storage = globalThis[name];
    if (!storage) return null;
    const probe = '__l10n_probe__';
    storage.setItem(probe, '1');
    storage.removeItem(probe);
    return storage;
  } catch {
    return null;
  }
}

export const store = new Store();
