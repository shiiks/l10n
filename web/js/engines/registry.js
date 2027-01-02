/**
 * Engine registry: every speech-to-text, translation, text-to-speech and realtime engine the app can use, how one is
 * chosen for a language, and where each choice sends data (the privacy route shown in the UI).
 *
 * Writing an engine
 * -----------------
 * An engine module exports `engines`: an array of descriptors (see EngineDescriptor). The registry imports the
 * built-in modules listed in BUILTINS while it loads and tolerates the ones that are missing or fail, so
 * `await import('./registry.js')` always yields a registry that is ready to use.
 *
 * Because of that, an engine module must NOT import this file statically (the two would wait for each other).
 * A module outside BUILTINS registers itself later with `(await import('./registry.js')).registerEngine(descriptor)`.
 *
 * A descriptor either carries its methods directly (a singleton engine) or has `create(ctx)`, which is called once per
 * settings store and returns a plain object with the methods. Methods by kind:
 *
 *   stt       listen({lang, onInterim, onFinal, onState, onError}) → {stop(), abort(), pause?(), resume?()}   (modes.listen)
 *             transcribe(float32Mono16k, lang | 'auto', opts?) → Promise<{text, lang?}>                       (modes.transcribe)
 *   mt        translate(text, src | 'auto', tgt, {glossary?, formality?, context?, signal?}) → Promise<{text, detected?, roman?}>
 *   tts       speak(text, lang, {rate?, voice?, destination?, signal?}) → Promise<void>,  cancel()
 *   realtime  open(options) → a live speech-to-speech session (see realtime.js)
 *
 * Failures are AppError codes (core/util.js), never English sentences.
 */
import { AppError } from '../core/util.js';

/** @typedef {import('../types.js').Where} Where */
/** @typedef {import('../types.js').PrivacyRoute} PrivacyRoute */
/** @typedef {'stt'|'mt'|'tts'|'realtime'} Kind */
/** @typedef {{get: (path: string) => any}} StoreLike */

/**
 * @typedef {Object} EngineContext   what `create(ctx)` receives
 * @property {StoreLike} store
 * @property {() => Record<string, string>} keys          the user's API keys (`store.get('keys')`)
 * @property {typeof fetch|undefined} fetchImpl           injected fetch, or undefined for the ambient one
 * @property {() => AudioContext|null} audioContext       the app's shared audio context (null outside a browser)
 * @property {(info: {engine: string, file?: string, loaded?: number, total?: number, progress?: number}) => void} onProgress   model downloads
 */

/**
 * @typedef {Object} EngineDescriptor
 * @property {string} id                      unique within its kind, e.g. 'webspeech', 'google', 'browser'
 * @property {Kind} kind
 * @property {Where | ((store: StoreLike, opts: ResolveOptions) => Where)} where   where the data goes
 * @property {string[]} [needs]               credentials it cannot work without: 'gemini' | 'anthropic' | 'bhashini' |
 *                                            'box' | 'gemini-token' (an API key or a token endpoint)
 * @property {(lang: string, tgt?: string) => boolean} supports   stt/tts: one language ('auto' allowed for stt with
 *                                            modes.auto); mt: source (may be 'auto') and target
 * @property {{listen?: boolean, transcribe?: boolean, auto?: boolean, track?: boolean}} [modes]   stt only: streams
 *                                            from the microphone / transcribes audio chunks / can detect the language
 *                                            itself / can listen to a given MediaStreamTrack (tab or file audio)
 * @property {() => boolean} [available]      false when the environment cannot run it (no SpeechRecognition, no WebGPU…)
 * @property {boolean} [llm]                  mt: takes the glossary as prompt text (glossary.promptBlock) rather than placeholders
 * @property {boolean} [routable]             tts: renders through Web Audio and honours opts.destination (split-ear routing)
 * @property {(store: StoreLike, opts: ResolveOptions) => Where|null} [alsoWhere]   a second place data may go (a
 *                                            fallback service that takes over when the first does not answer)
 * @property {(ctx: EngineContext) => Object} [create]   factory; omit when the descriptor carries the methods itself
 */

/**
 * @typedef {Object} ResolveOptions
 * @property {string} [lang]     stt/tts: the language; mt: the source language (or 'auto')
 * @property {string} [tgt]      mt: the target language
 * @property {'listen'|'transcribe'|'track'} [need]   stt: live microphone (default), audio chunks, or a media track
 */

/** Data that stays on the user's own hardware. */
export const LOCAL_WHERE = Object.freeze(['device', 'box']);

/** Built-in engine modules, imported (tolerantly) while this module loads. */
const BUILTINS = [
  './stt-webspeech.js', './stt-whisper.js', './stt-gemini.js', './bhashini.js',
  './mt-google.js', './mt-llm.js', './mt-device.js',
  './tts-browser.js', './local.js', './realtime.js',
];

/** Which engine an 'auto' or unusable choice falls back to, best first. */
const PREFERENCE = {
  'stt:listen': ['webspeech', 'box', 'whisper', 'bhashini', 'gemini'],
  'stt:track': ['webspeech', 'box', 'whisper', 'bhashini', 'gemini'],
  'stt:transcribe': ['box', 'whisper', 'bhashini', 'gemini'],
  mt: ['google', 'device', 'box', 'bhashini', 'gemini', 'claude'],
  tts: ['browser', 'box', 'bhashini'],
  realtime: ['gemini-live'],
};

/** Settings path that names the user's choice for a kind. */
const SETTING = { stt: 'engines.stt', mt: 'engines.mt', tts: 'engines.tts', realtime: '' };

/** How each credential in `needs` is satisfied. */
const CREDENTIALS = {
  gemini: (store) => Boolean(store.get('keys.gemini')),
  anthropic: (store) => Boolean(store.get('keys.anthropic')),
  bhashini: (store) => Boolean(store.get('keys.bhashiniUser') && store.get('keys.bhashiniKey')),
  box: (store) => Boolean(store.get('engines.boxUrl')),
  'gemini-token': (store) => Boolean(store.get('keys.gemini') || store.get('engines.tokenEndpoint')),
};

/** @type {Map<string, EngineDescriptor>} */
const registry = new Map();
/** @type {WeakMap<object, Map<string, any>>} instances per settings store */
let instances = new WeakMap();
/** Built-in modules that could not be loaded: [{module, error}] — shown by Diagnostics. */
export const loadErrors = [];

const shared = {
  /** @type {typeof fetch|undefined} */ fetchImpl: undefined,
  /** @type {(() => AudioContext|null)|undefined} */ audioContext: undefined,
  /** @type {((info: any) => void)|undefined} */ onProgress: undefined,
};

/**
 * App-level dependencies handed to engine factories.
 * @param {{fetchImpl?: typeof fetch, audioContext?: () => AudioContext|null, onProgress?: (info: any) => void}} options
 */
export function configure(options) {
  Object.assign(shared, options);
}

const keyOf = (kind, id) => `${kind}:${id}`;

/**
 * Add an engine. Registering the same descriptor twice is harmless; a different engine under a taken id is refused.
 * @param {EngineDescriptor} descriptor
 * @returns {EngineDescriptor}
 */
export function registerEngine(descriptor) {
  if (!descriptor || typeof descriptor !== 'object') throw new AppError('engine-invalid', 'an engine descriptor must be an object');
  const { id, kind } = descriptor;
  if (typeof id !== 'string' || !id || !['stt', 'mt', 'tts', 'realtime'].includes(kind)) {
    throw new AppError('engine-invalid', 'an engine needs an id and a kind of stt, mt, tts or realtime', { engine: String(id) });
  }
  if (typeof descriptor.supports !== 'function') {
    throw new AppError('engine-invalid', `engine ${kind}:${id} needs supports(lang)`, { engine: id });
  }
  const key = keyOf(kind, id);
  const known = registry.get(key);
  if (known && known !== descriptor) throw new AppError('engine-duplicate', `engine ${key} is already registered`, { engine: id });
  registry.set(key, descriptor);
  return descriptor;
}

/** @param {Kind} kind @returns {EngineDescriptor[]} in registration order */
export function listEngines(kind) {
  return [...registry.values()].filter((descriptor) => descriptor.kind === kind);
}

/** @param {Kind} kind @param {string} id @returns {EngineDescriptor|null} */
export function getEngine(kind, id) {
  return registry.get(keyOf(kind, id)) || null;
}

/**
 * Credentials an engine needs that the settings do not have.
 * @param {EngineDescriptor} descriptor @param {StoreLike} store
 * @returns {string[]} e.g. ['gemini']
 */
export function missingKeys(descriptor, store) {
  return (descriptor.needs || []).filter((need) => {
    const check = CREDENTIALS[need];
    return check ? !check(store) : false;
  });
}

/**
 * Where an engine sends data under the current settings.
 * @param {EngineDescriptor} descriptor @param {StoreLike} store @param {ResolveOptions} [opts]
 * @returns {Where}
 */
export function whereOf(descriptor, store, opts = {}) {
  if (typeof descriptor.where !== 'function') return descriptor.where;
  try { return descriptor.where(store, opts); } catch { return 'google'; }
}

/** @param {Where} where */
export const isLocal = (where) => LOCAL_WHERE.includes(where);

/**
 * Why an engine cannot be used right now, or null when it can.
 * @param {EngineDescriptor} descriptor @param {StoreLike} store @param {ResolveOptions} [opts]
 * @returns {'not-available'|'key-missing'|'unsupported-language'|'unsupported-mode'|'local-only'|null}
 */
export function unusableReason(descriptor, store, opts = {}) {
  try {
    if (descriptor.available && descriptor.available() === false) return 'not-available';
  } catch { return 'not-available'; }
  if (descriptor.kind === 'stt') {
    const need = opts.need || 'listen';
    const modes = descriptor.modes || {};
    // A chunk transcriber can serve the microphone too (the session cuts the audio at pauses); a media track needs
    // either track support or chunk transcription.
    const able = need === 'transcribe' ? modes.transcribe : need === 'track' ? (modes.track || modes.transcribe) : (modes.listen || modes.transcribe);
    if (!able) return 'unsupported-mode';
    if (opts.lang === 'auto' && !modes.auto) return 'unsupported-mode';
  }
  if (store.get('privacy.localOnly') && !isLocal(whereOf(descriptor, store, opts))) return 'local-only';
  if (missingKeys(descriptor, store).length) return 'key-missing';
  if (opts.lang || opts.tgt) {
    let ok = false;
    try { ok = Boolean(descriptor.supports(opts.lang || 'auto', opts.tgt)); } catch { ok = false; }
    if (!ok) return 'unsupported-language';
  }
  return null;
}

/**
 * The engines that could serve a request, best first: the user's choice, then the fallbacks.
 * @param {Kind} kind @param {StoreLike} store @param {ResolveOptions} [opts]
 * @returns {EngineDescriptor[]}
 */
export function candidates(kind, store, opts = {}) {
  const chosen = SETTING[kind] ? store.get(SETTING[kind]) : '';
  const order = PREFERENCE[kind === 'stt' ? `stt:${opts.need || 'listen'}` : kind] || [];
  const ids = [];
  if (chosen && chosen !== 'auto') ids.push(chosen);
  for (const id of order) if (!ids.includes(id)) ids.push(id);
  for (const descriptor of listEngines(kind)) if (!ids.includes(descriptor.id)) ids.push(descriptor.id);
  return ids.map((id) => getEngine(kind, id)).filter((descriptor) => descriptor && !unusableReason(descriptor, store, opts));
}

/**
 * What would be used and why — for Settings, Diagnostics and error messages.
 * @param {Kind} kind @param {StoreLike} store @param {ResolveOptions} [opts]
 * @returns {{chosen: string, resolved: string|null, where: Where|null, fallback: boolean, reason: string|null}}
 *   chosen: the setting ('auto' included); reason: why the chosen engine is not the one in use (null when it is)
 */
export function explain(kind, store, opts = {}) {
  const chosen = (SETTING[kind] && store.get(SETTING[kind])) || 'auto';
  const [first] = candidates(kind, store, opts);
  const picked = chosen !== 'auto' ? getEngine(kind, chosen) : null;
  const reason = chosen === 'auto' ? null : !picked ? 'not-available' : unusableReason(picked, store, opts);
  return {
    chosen,
    resolved: first ? first.id : null,
    where: first ? whereOf(first, store, opts) : null,
    fallback: Boolean(first && chosen !== 'auto' && first.id !== chosen),
    reason,
  };
}

/** @param {StoreLike} store @returns {EngineContext} */
function contextFor(store) {
  return {
    store,
    keys: () => store.get('keys') || {},
    get fetchImpl() { return shared.fetchImpl; },
    audioContext: () => (shared.audioContext ? shared.audioContext() : null),
    onProgress: (info) => { try { shared.onProgress?.(info); } catch { /* a progress listener must not break an engine */ } },
  };
}

/**
 * The usable engine object for a descriptor: the descriptor itself, or what its factory made for this store.
 * The result always has `id`, `kind`, `descriptor` and the methods of its kind.
 * @param {EngineDescriptor} descriptor @param {StoreLike} store
 * @returns {any}
 */
export function instanceOf(descriptor, store) {
  if (typeof descriptor.create !== 'function') return descriptor;
  let perStore = instances.get(store);
  if (!perStore) instances.set(store, (perStore = new Map()));
  const key = keyOf(descriptor.kind, descriptor.id);
  let instance = perStore.get(key);
  if (!instance) {
    instance = descriptor.create(contextFor(store));
    if (!instance || typeof instance !== 'object') throw new AppError('engine-invalid', `engine ${key} did not create an object`, { engine: descriptor.id });
    for (const name of ['id', 'kind', 'modes', 'llm', 'routable', 'needs']) {
      if (!(name in instance) && descriptor[name] !== undefined) instance[name] = descriptor[name];
    }
    instance.descriptor = descriptor;
    perStore.set(key, instance);
  }
  return instance;
}

/**
 * The engine to use: the user's choice when it can serve the request, otherwise the best fallback.
 * @param {Kind} kind @param {StoreLike} store @param {ResolveOptions} [opts]
 * @returns {any|null} an engine object (see instanceOf), or null when nothing can serve the request
 */
export function resolveEngine(kind, store, opts = {}) {
  for (const descriptor of candidates(kind, store, opts)) {
    try { return instanceOf(descriptor, store); } catch (err) { console.warn('[engines]', descriptor.id, err); }
  }
  return null;
}

/**
 * Like resolveEngine, but failing with the reason the UI should show.
 * @param {Kind} kind @param {StoreLike} store @param {ResolveOptions} [opts]
 */
export function requireEngine(kind, store, opts = {}) {
  const engine = resolveEngine(kind, store, opts);
  if (engine) return engine;
  const { chosen, reason } = explain(kind, store, opts);
  const picked = chosen !== 'auto' ? getEngine(kind, chosen) : null;
  const data = { engine: chosen, kind, lang: opts.tgt || opts.lang || '' };
  if (reason === 'key-missing' && picked) throw new AppError('key-missing', `engine ${chosen} needs a key`, { ...data, needs: missingKeys(picked, store) });
  if (store.get('privacy.localOnly')) throw new AppError('local-only', `no on-device ${kind} engine for this language`, data);
  throw new AppError(reason === 'not-available' ? 'not-supported' : 'unsupported-language', `no ${kind} engine can serve this request`, data);
}

/** Forget engine instances (after keys or endpoints change, and in tests). @param {StoreLike} [store] */
export function resetInstances(store) {
  if (store) instances.delete(store); else instances = new WeakMap();
}

const RANK = { device: 0, box: 1 };
/** The less private of two stages. */
function worse(x, y) {
  if (!x) return y;
  if (!y) return x;
  return (RANK[y.where] ?? 2) > (RANK[x.where] ?? 2) ? y : x;
}

/**
 * Where each stage of the pipeline sends data for a pair of languages.
 * In a two-way conversation a stage may use different engines per direction; the less private one is reported.
 * @param {StoreLike} store
 * @param {{a?: string, b?: string, mode?: 'chunked'|'realtime', need?: 'listen'|'transcribe'|'track', speak?: boolean}} [opts]
 * @returns {PrivacyRoute}
 */
export function privacyRoute(store, opts = {}) {
  const a = opts.a || store.get('langs.a') || 'en';
  const b = opts.b || store.get('langs.b') || 'en';
  const mode = opts.mode || store.get('engines.mode') || 'chunked';
  const stage = (kind, options) => {
    const [descriptor] = candidates(kind, store, options);
    if (!descriptor) return null;
    const also = typeof descriptor.alsoWhere === 'function' ? descriptor.alsoWhere(store, options) : null;
    return { id: descriptor.id, where: whereOf(descriptor, store, options), ...(also ? { also } : {}) };
  };
  if (mode === 'realtime') {
    const live = stage('realtime', { lang: a }) || stage('realtime', { lang: b });
    if (live) return { stt: live, mt: live, tts: live };
  }
  const need = opts.need || 'listen';
  const speak = opts.speak ?? store.get('audio.speak') !== false;
  return {
    stt: worse(b === 'auto' ? null : stage('stt', { lang: a, need }), stage('stt', { lang: b, need })),
    mt: worse(stage('mt', { lang: b, tgt: a }), b === 'auto' ? null : stage('mt', { lang: a, tgt: b })),
    tts: speak ? worse(stage('tts', { lang: a }), b === 'auto' ? null : stage('tts', { lang: b })) : null,
  };
}

/**
 * Every engine of a kind with its status — the rows of the engine pickers in Settings.
 * @param {Kind} kind @param {StoreLike} store @param {ResolveOptions} [opts]
 * @returns {Array<{id: string, where: Where, usable: boolean, reason: string|null, missing: string[]}>}
 */
export function engineStatus(kind, store, opts = {}) {
  return listEngines(kind).map((descriptor) => {
    const reason = unusableReason(descriptor, store, opts);
    return { id: descriptor.id, where: whereOf(descriptor, store, opts), usable: !reason, reason, missing: missingKeys(descriptor, store) };
  });
}

/** Remove every engine (tests only). */
export function clearRegistry() {
  registry.clear();
  resetInstances();
}

/**
 * Import the built-in engine modules and register what they export. Safe to call again.
 * @param {string[]} [modules]
 */
export async function loadBuiltins(modules = BUILTINS) {
  await Promise.all(modules.map(async (path) => {
    try {
      const mod = await import(path);
      for (const descriptor of mod.engines || []) {
        try { registerEngine(descriptor); } catch (err) { loadErrors.push({ module: path, error: String(err?.message || err) }); }
      }
    } catch (err) {
      loadErrors.push({ module: path, error: String(err?.message || err) });
    }
  }));
}

await loadBuiltins();
