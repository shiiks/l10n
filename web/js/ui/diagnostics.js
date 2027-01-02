/**
 * Diagnostics: "what will work here, how fast, and where does my audio go?" for this exact device and browser.
 * Rendered inside Settings › Diagnostics (web/js/ui/views/settings/diagnostics.js) and on the bare page
 * web/dev/diagnostics.html.
 *
 *   renderDiagnostics(container, app, opts?) → Promise<cleanup>
 *
 * The first half of this file is pure logic with no DOM access — the probe runner with time limits, the result
 * model, the latency budgets and the report builder — and is unit-tested in test/unit/diagnostics.test.js.
 * Nothing in the report ever carries a key, a token, a transcript or the credentials of the box address.
 */
import { h, mount, Scope } from '../core/dom.js';
import { t, fmt, i18n } from '../core/i18n.js';
import { AppError, copyText, debounce } from '../core/util.js';
import { VERSION } from '../version.js';
import { icon } from './icons.js';

// =================================================================================================================
// Pure logic
// =================================================================================================================

/** @typedef {'works'|'limited'|'unavailable'|'permission'|'unknown'} CheckState */
/** @typedef {{id: string, type: 'code'|'number'|'bytes'|'bool'|'avail'|'count'|'memory'|'speed', value: any, lang?: string, from?: string, to?: string}} Fact */
/** @typedef {{state: CheckState, variant: string, facts: Fact[], ms?: number, error?: string}} CheckResult */
/** @typedef {'instant'|'conversational'|'usable'|'slow'} Budget */

export const STATES = /** @type {CheckState[]} */ (['works', 'limited', 'unavailable', 'permission', 'unknown']);
export const GROUPS = ['speechIn', 'translation', 'voiceOut', 'routing', 'offline', 'sharing', 'device'];
/** A probe that has not answered after this long is reported as "unknown". */
export const PROBE_TIMEOUT_MS = 3000;

/** Plain-language latency budgets: the first whose `under` is above the measurement wins. */
export const BUDGETS = Object.freeze([
  Object.freeze({ id: 'instant', under: 300 }),
  Object.freeze({ id: 'conversational', under: 1000 }),
  Object.freeze({ id: 'usable', under: 3000 }),
  Object.freeze({ id: 'slow', under: Infinity }),
]);

/** @param {number} ms @returns {Budget|null} null when there is nothing to classify */
export function classifyLatency(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null;
  return /** @type {Budget} */ (BUDGETS.find((budget) => ms < budget.under).id);
}

/** Where a measurement sits on a bar, 0..1. A square-root scale keeps "instant" visible next to "slow". @param {number} ms */
export function barPosition(ms, fullScaleMs = 4000) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return 0;
  return Math.min(1, Math.sqrt(ms / fullScaleMs));
}

/** @param {number[]} samples @returns {{count: number, median: number|null, min: number|null, max: number|null}} */
export function stats(samples) {
  const sorted = (samples || []).filter((n) => typeof n === 'number' && Number.isFinite(n)).sort((x, y) => x - y);
  if (!sorted.length) return { count: 0, median: null, min: null, max: null };
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return { count: sorted.length, median, min: sorted[0], max: sorted[sorted.length - 1] };
}

/** @param {CheckState} state @param {string} [variant] @param {Fact[]} [facts] @returns {CheckResult} */
export const outcome = (state, variant, facts) => ({ state, variant: variant || state, facts: facts || [] });

/**
 * Run one probe so that nothing it does can break the panel: a throw, a rejection, a malformed answer or no answer
 * within the time limit all become "unknown".
 * @param {(env: any) => any} probe @param {any} [env] @param {{timeoutMs?: number, now?: () => number}} [opts]
 * @returns {Promise<CheckResult>}
 */
export async function runProbe(probe, env, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
  const now = opts.now || (() => (globalThis.performance ? performance.now() : Date.now()));
  const started = now();
  let timer;
  /** @type {CheckResult} */
  let result;
  try {
    const answer = await Promise.race([
      Promise.resolve().then(() => probe(env)),
      new Promise((resolve) => { timer = setTimeout(() => resolve(outcome('unknown', 'timeout')), timeoutMs); }),
    ]);
    result = answer && STATES.includes(answer.state)
      ? { state: answer.state, variant: answer.variant || answer.state, facts: Array.isArray(answer.facts) ? answer.facts : [] }
      : outcome('unknown', 'error');
  } catch (err) {
    result = { ...outcome('unknown', 'error'), error: String(err?.name || 'Error') };
  } finally {
    clearTimeout(timer);
  }
  result.ms = Math.max(0, Math.round(now() - started));
  return result;
}

/**
 * Run every check at once. `onResult(id, result)` fires as each one answers.
 * @param {Array<{id: string, run: (env: any) => any}>} checks @param {any} env
 * @param {{timeoutMs?: number, onResult?: (id: string, result: CheckResult) => void}} [opts]
 * @returns {Promise<Record<string, CheckResult>>}
 */
export async function runChecks(checks, env, opts = {}) {
  /** @type {Record<string, CheckResult>} */
  const results = {};
  await Promise.all(checks.map(async (check) => {
    const result = await runProbe(check.run, env, opts);
    results[check.id] = result;
    try { opts.onResult?.(check.id, result); } catch { /* a listener must not break the run */ }
  }));
  return results;
}

/** One verdict for a list of "available | downloadable | downloading | unavailable" answers. @param {string[]} statuses */
export function availabilityVerdict(statuses) {
  if (!statuses.length || statuses.every((status) => status === 'unavailable')) return { state: 'unavailable', variant: 'unavailable' };
  if (statuses.every((status) => status === 'available')) return { state: 'works', variant: 'works' };
  if (statuses.includes('unavailable')) return { state: 'limited', variant: 'partial' };
  return { state: 'limited', variant: 'download' };
}

const AVAILABILITY = ['available', 'downloadable', 'downloading', 'unavailable'];
const availability = (status) => (AVAILABILITY.includes(status) ? status : 'unavailable');
const primary = (tag) => String(tag || '').replace('_', '-').split('-')[0].toLowerCase();
const VOICE_ALIASES = { fil: ['tl'], tl: ['fil'], nb: ['no'], no: ['nb'], zh: ['cmn', 'yue'], he: ['iw'], id: ['in'] };
/** @param {string} voiceLang @param {string} lang */
export function voiceSpeaks(voiceLang, lang) {
  const voice = primary(voiceLang);
  const want = primary(lang);
  return Boolean(voice) && (voice === want || (VOICE_ALIASES[want] || []).includes(voice));
}
const unique = (list) => [...new Set(list.filter(Boolean))];
const present = (ok) => outcome(ok ? 'works' : 'unavailable');
/** A tiny module that only validates where WebAssembly SIMD is supported. */
const WASM_SIMD = [0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11];

/**
 * The capability checks. `run(env)` reads only from `env` (see browserEnv) so that tests can hand it a fake browser;
 * `variants` lists every outcome it can produce (each has a sentence `diag.check.<id>.<variant>`); `api` is the
 * browser feature that was looked at, shown under "details".
 */
export const CHECKS = [
  // ---- speech in -------------------------------------------------------------------------------------------
  {
    id: 'mic', group: 'speechIn', api: 'navigator.permissions.query({ name: "microphone" })',
    variants: ['works', 'ask', 'denied', 'noquery', 'unavailable', 'insecure'],
    async run({ win, nav }) {
      if (win.isSecureContext === false) return outcome('unavailable', 'insecure');
      if (typeof nav?.mediaDevices?.getUserMedia !== 'function') return outcome('unavailable');
      if (typeof nav.permissions?.query !== 'function') return outcome('unknown', 'noquery');
      let status;
      try { status = await nav.permissions.query({ name: 'microphone' }); } catch { return outcome('unknown', 'noquery'); }
      if (status?.state === 'granted') return outcome('works');
      return outcome('permission', status?.state === 'denied' ? 'denied' : 'ask');
    },
  },
  {
    id: 'recognition', group: 'speechIn', api: 'SpeechRecognition', variants: ['works', 'prefixed', 'unavailable'],
    run({ win }) {
      if (typeof win.SpeechRecognition === 'function') return outcome('works');
      return typeof win.webkitSpeechRecognition === 'function' ? outcome('limited', 'prefixed') : outcome('unavailable');
    },
  },
  {
    id: 'recognitionLocal', group: 'speechIn', api: 'SpeechRecognition.available({ langs, processLocally: true })',
    variants: ['works', 'download', 'partial', 'unavailable'],
    async run({ win, a, b, automated, speechTag }) {
      const Ctor = win.SpeechRecognition;
      if (typeof Ctor?.available !== 'function') return outcome('unavailable');
      // The headless test browser has no speech service behind this call and takes the page down instead of answering.
      if (automated) return outcome('unknown', 'automated');
      const langs = unique([a, b]);
      const statuses = await Promise.all(langs.map(async (lang) => {
        const tag = speechTag ? speechTag(lang) : lang;
        if (!tag) return 'unavailable';
        try { return availability(await Ctor.available({ langs: [tag], processLocally: true })); } catch { return 'unavailable'; }
      }));
      const verdict = availabilityVerdict(statuses);
      return outcome(/** @type {CheckState} */ (verdict.state), verdict.variant, langs.map((lang, i) => ({ id: 'lang', type: 'avail', lang, value: statuses[i] })));
    },
  },
  {
    id: 'recognitionTrack', group: 'speechIn', api: 'SpeechRecognition.start(audioTrack)', variants: ['works', 'unavailable'],
    run({ win, canRecognizeTracks }) {
      if (typeof canRecognizeTracks === 'function') return present(Boolean(canRecognizeTracks()));
      const Ctor = win.SpeechRecognition;
      return present(typeof Ctor === 'function' && 'phrases' in Ctor.prototype);
    },
  },
  {
    id: 'displayMedia', group: 'speechIn', api: 'navigator.mediaDevices.getDisplayMedia', variants: ['works', 'unavailable'],
    run: ({ nav }) => present(typeof nav?.mediaDevices?.getDisplayMedia === 'function'),
  },
  {
    id: 'audioWorklet', group: 'speechIn', api: 'AudioWorkletNode', variants: ['works', 'unavailable'],
    run({ win }) {
      const Ctx = win.AudioContext || win.webkitAudioContext;
      return present(typeof win.AudioWorkletNode === 'function' && typeof Ctx === 'function' && 'audioWorklet' in Ctx.prototype);
    },
  },
  // ---- translation -----------------------------------------------------------------------------------------
  {
    id: 'translator', group: 'translation', api: 'Translator.availability({ sourceLanguage, targetLanguage })',
    variants: ['works', 'download', 'partial', 'unavailable'],
    async run({ win, a, b, automated }) {
      const Translator = win.Translator;
      if (typeof Translator?.availability !== 'function') return outcome('unavailable');
      if (!a || !b || a === b) return outcome('unavailable');
      if (automated) return outcome('unknown', 'automated');
      const pairs = [[a, b], [b, a]];
      const statuses = await Promise.all(pairs.map(async ([from, to]) => {
        try { return availability(await Translator.availability({ sourceLanguage: from, targetLanguage: to })); } catch { return 'unavailable'; }
      }));
      const verdict = availabilityVerdict(statuses);
      return outcome(/** @type {CheckState} */ (verdict.state), verdict.variant, pairs.map(([from, to], i) => ({ id: 'pair', type: 'avail', from, to, value: statuses[i] })));
    },
  },
  {
    id: 'languageDetector', group: 'translation', api: 'LanguageDetector.availability()', variants: ['works', 'download', 'unavailable'],
    async run({ win, automated }) {
      const Detector = win.LanguageDetector;
      if (typeof Detector?.availability !== 'function') return outcome('unavailable');
      if (automated) return outcome('unknown', 'automated');
      const status = availability(await Detector.availability());
      const verdict = availabilityVerdict([status]);
      return outcome(/** @type {CheckState} */ (verdict.state), verdict.variant, [{ id: 'status', type: 'avail', value: status }]);
    },
  },
  {
    id: 'webgpu', group: 'translation', api: 'navigator.gpu.requestAdapter()', variants: ['works', 'fallback', 'unavailable'],
    async run({ nav, automated }) {
      if (typeof nav?.gpu?.requestAdapter !== 'function') return outcome('unavailable');
      // A headless test browser has no adapter and logs a console warning for every request.
      if (automated) return outcome('unknown', 'automated');
      const adapter = await nav.gpu.requestAdapter();
      if (!adapter) return outcome('unavailable');
      const info = adapter.info || {};
      const name = unique([info.vendor, info.architecture, info.description || info.device]).join(' · ');
      const facts = name ? [/** @type {Fact} */ ({ id: 'adapter', type: 'code', value: name })] : [];
      return info.isFallbackAdapter || adapter.isFallbackAdapter ? outcome('limited', 'fallback', facts) : outcome('works', 'works', facts);
    },
  },
  {
    id: 'wasm', group: 'translation', api: 'WebAssembly · crossOriginIsolated · SharedArrayBuffer', variants: ['works', 'nothreads', 'nosimd', 'unavailable'],
    run({ win }) {
      const WA = win.WebAssembly;
      if (typeof WA?.validate !== 'function') return outcome('unavailable');
      let simd = false;
      try { simd = Boolean(WA.validate(new Uint8Array(WASM_SIMD))); } catch { simd = false; }
      const threads = win.crossOriginIsolated === true && typeof win.SharedArrayBuffer === 'function';
      const facts = [/** @type {Fact} */ ({ id: 'simd', type: 'bool', value: simd }), /** @type {Fact} */ ({ id: 'threads', type: 'bool', value: threads })];
      if (!simd) return outcome('limited', 'nosimd', facts);
      return threads ? outcome('works', 'works', facts) : outcome('limited', 'nothreads', facts);
    },
  },
  // ---- voice out -------------------------------------------------------------------------------------------
  {
    id: 'voices', group: 'voiceOut', api: 'speechSynthesis.getVoices()', variants: ['works', 'partial', 'novoice', 'unavailable'],
    async run({ win, a, b, voicesWaitMs = 1500 }) {
      const synth = win.speechSynthesis;
      if (!synth || typeof synth.getVoices !== 'function' || typeof win.SpeechSynthesisUtterance !== 'function') return outcome('unavailable');
      let list = synth.getVoices() || [];
      if (!list.length && typeof synth.addEventListener === 'function') {
        // Browsers fill the list a moment after the first question.
        await new Promise((resolve) => {
          const done = () => { clearTimeout(timer); synth.removeEventListener?.('voiceschanged', done); resolve(undefined); };
          const timer = setTimeout(done, voicesWaitMs);
          synth.addEventListener('voiceschanged', done);
        });
        list = synth.getVoices() || [];
      }
      const langs = unique([a, b]);
      const counts = langs.map((lang) => list.filter((voice) => voiceSpeaks(voice.lang, lang)).length);
      const facts = langs.map((lang, i) => /** @type {Fact} */ ({ id: 'voices', type: 'count', lang, value: counts[i] }));
      facts.push({ id: 'allVoices', type: 'number', value: list.length });
      if (counts.every((count) => count > 0)) return outcome('works', 'works', facts);
      return counts.some((count) => count > 0) ? outcome('limited', 'partial', facts) : outcome('unavailable', 'novoice', facts);
    },
  },
  {
    id: 'webAudio', group: 'voiceOut', api: 'AudioContext', variants: ['works', 'unavailable'],
    run: ({ win }) => present(typeof (win.AudioContext || win.webkitAudioContext) === 'function'),
  },
  // ---- audio routing ---------------------------------------------------------------------------------------
  {
    id: 'stereo', group: 'routing', api: 'StereoPannerNode', variants: ['works', 'unavailable'],
    run: ({ win }) => present(typeof win.StereoPannerNode === 'function'),
  },
  {
    id: 'sinkElement', group: 'routing', api: 'HTMLMediaElement.setSinkId', variants: ['works', 'unavailable'],
    run: ({ win }) => present(typeof win.HTMLMediaElement === 'function' && 'setSinkId' in win.HTMLMediaElement.prototype),
  },
  {
    id: 'sinkContext', group: 'routing', api: 'AudioContext.setSinkId', variants: ['works', 'unavailable'],
    run: ({ win }) => present(typeof win.AudioContext === 'function' && 'setSinkId' in win.AudioContext.prototype),
  },
  // ---- offline & storage -----------------------------------------------------------------------------------
  {
    id: 'serviceWorker', group: 'offline', api: 'navigator.serviceWorker.controller', variants: ['works', 'inactive', 'unavailable'],
    run({ nav }) {
      if (!nav?.serviceWorker) return outcome('unavailable');
      return nav.serviceWorker.controller ? outcome('works') : outcome('limited', 'inactive');
    },
  },
  {
    id: 'cacheStorage', group: 'offline', api: 'caches', variants: ['works', 'unavailable'],
    async run({ win }) {
      if (typeof win.caches?.keys !== 'function') return outcome('unavailable');
      const names = await win.caches.keys();
      return outcome('works', 'works', [{ id: 'caches', type: 'number', value: names.length }]);
    },
  },
  {
    id: 'indexedDb', group: 'offline', api: 'indexedDB.open()', variants: ['works', 'unavailable'],
    async run({ win }) {
      const idb = win.indexedDB;
      if (typeof idb?.open !== 'function') return outcome('unavailable');
      const ok = await new Promise((resolve) => {
        let request;
        try { request = idb.open('l10n-diagnostics-probe', 1); } catch { resolve(false); return; }
        request.onerror = () => resolve(false);
        request.onblocked = () => resolve(false);
        request.onsuccess = () => {
          try { request.result.close(); idb.deleteDatabase('l10n-diagnostics-probe'); } catch { /* the check itself succeeded */ }
          resolve(true);
        };
      });
      return present(ok);
    },
  },
  {
    id: 'storage', group: 'offline', api: 'navigator.storage.estimate() · persisted()', variants: ['works', 'volatile', 'low', 'unavailable'],
    async run({ nav }) {
      if (typeof nav?.storage?.estimate !== 'function') return outcome('unavailable');
      const estimate = (await nav.storage.estimate()) || {};
      let persisted = false;
      try { persisted = typeof nav.storage.persisted === 'function' ? Boolean(await nav.storage.persisted()) : false; } catch { persisted = false; }
      const usage = Number(estimate.usage) || 0;
      const quota = Number(estimate.quota) || 0;
      /** @type {Fact[]} */
      const facts = [{ id: 'usage', type: 'bytes', value: usage }, { id: 'quota', type: 'bytes', value: quota }, { id: 'persisted', type: 'bool', value: persisted }];
      if (quota && quota - usage < 200e6) return outcome('limited', 'low', facts);
      return outcome('works', persisted ? 'works' : 'volatile', facts);
    },
  },
  {
    id: 'wakeLock', group: 'offline', api: 'navigator.wakeLock', variants: ['works', 'unavailable'],
    run: ({ nav }) => present(typeof nav?.wakeLock?.request === 'function'),
  },
  // ---- sharing & rooms -------------------------------------------------------------------------------------
  {
    id: 'webrtc', group: 'sharing', api: 'RTCPeerConnection', variants: ['works', 'unavailable'],
    run: ({ win }) => present(typeof win.RTCPeerConnection === 'function'),
  },
  {
    id: 'share', group: 'sharing', api: 'navigator.share', variants: ['works', 'unavailable'],
    run: ({ nav }) => present(typeof nav?.share === 'function'),
  },
  {
    id: 'barcode', group: 'sharing', api: 'BarcodeDetector.getSupportedFormats()', variants: ['works', 'unavailable'],
    async run({ win }) {
      const Detector = win.BarcodeDetector;
      if (typeof Detector !== 'function') return outcome('unavailable');
      if (typeof Detector.getSupportedFormats !== 'function') return outcome('works');
      const formats = (await Detector.getSupportedFormats()) || [];
      return present(formats.includes('qr_code'));
    },
  },
  {
    id: 'pip', group: 'sharing', api: 'documentPictureInPicture', variants: ['works', 'unavailable'],
    run: ({ win }) => present(Boolean(win.documentPictureInPicture) && typeof win.documentPictureInPicture.requestWindow === 'function'),
  },
  // ---- device ----------------------------------------------------------------------------------------------
  {
    id: 'secure', group: 'device', api: 'isSecureContext', variants: ['works', 'unavailable'],
    run: ({ win }) => present(win.isSecureContext === true),
  },
  {
    id: 'network', group: 'device', api: 'navigator.onLine · navigator.connection', variants: ['works', 'slow', 'saver', 'offline'],
    run({ nav }) {
      const connection = nav?.connection || {};
      /** @type {Fact[]} */
      const facts = [];
      if (connection.effectiveType) facts.push({ id: 'connection', type: 'code', value: String(connection.effectiveType) });
      if (typeof connection.downlink === 'number') facts.push({ id: 'downlink', type: 'speed', value: connection.downlink });
      if (typeof connection.saveData === 'boolean') facts.push({ id: 'saveData', type: 'bool', value: connection.saveData });
      if (nav?.onLine === false) return outcome('limited', 'offline', facts);
      if (connection.saveData === true) return outcome('limited', 'saver', facts);
      if (['slow-2g', '2g'].includes(connection.effectiveType)) return outcome('limited', 'slow', facts);
      return outcome('works', 'works', facts);
    },
  },
  {
    id: 'cpu', group: 'device', api: 'navigator.hardwareConcurrency · navigator.deviceMemory', variants: ['works', 'modest', 'nodata'],
    run({ nav }) {
      const cores = Number(nav?.hardwareConcurrency) || 0;
      const memory = Number(nav?.deviceMemory) || 0;
      /** @type {Fact[]} */
      const facts = [];
      if (cores) facts.push({ id: 'cores', type: 'number', value: cores });
      if (memory) facts.push({ id: 'memory', type: 'memory', value: memory });
      if (!cores && !memory) return outcome('unknown', 'nodata');
      return (cores && cores < 4) || (memory && memory < 4) ? outcome('limited', 'modest', facts) : outcome('works', 'works', facts);
    },
  },
  {
    id: 'engines', group: 'device', api: 'engines/registry.js · loadErrors', variants: ['works', 'failed', 'nodata'],
    run({ loadErrors }) {
      if (!Array.isArray(loadErrors)) return outcome('unknown', 'nodata');
      if (!loadErrors.length) return outcome('works');
      return outcome('limited', 'failed', loadErrors.map((entry) => ({ id: 'module', type: 'code', value: String(entry?.module || '').replace(/^\.\//, '') })));
    },
  },
];

/** The message key of the sentence that explains a result. @param {string} id @param {CheckResult} result */
export function consequenceKey(id, result) {
  if (result.state === 'unknown' && ['timeout', 'error', 'automated'].includes(result.variant)) return `diag.unknown.${result.variant}`;
  return `diag.check.${id}.${result.variant || result.state}`;
}

/** @param {Record<string, CheckResult>} results @returns {Record<CheckState, number> & {total: number}} */
export function summarize(results) {
  const counts = { works: 0, limited: 0, unavailable: 0, permission: 0, unknown: 0, total: 0 };
  for (const result of Object.values(results || {})) {
    if (!result || !(result.state in counts)) continue;
    counts[result.state] += 1;
    counts.total += 1;
  }
  return counts;
}

/**
 * The headline: 'ready' (nothing to look at), 'limits' (works, some things do not), 'blocked' (something the app
 * cannot do without is missing; `blockers` names the checks).
 * @param {Record<string, CheckResult>} results
 * @returns {{level: 'ready'|'limits'|'blocked', blockers: string[]}}
 */
export function verdict(results) {
  const state = (id) => results?.[id]?.state;
  const blockers = [];
  if (state('secure') === 'unavailable') blockers.push('secure');
  if (state('mic') === 'unavailable' || results?.mic?.variant === 'denied') blockers.push('mic');
  if (state('webAudio') === 'unavailable') blockers.push('webAudio');
  if (state('recognition') === 'unavailable' && state('audioWorklet') === 'unavailable') blockers.push('recognition');
  if (blockers.length) return { level: 'blocked', blockers };
  const counts = summarize(results);
  return { level: counts.limited + counts.unavailable + counts.permission > 0 ? 'limits' : 'ready', blockers };
}

/**
 * A box address that is safe to show and export: no user name, password, query or fragment.
 * @param {string} url @returns {string} '' when there is nothing usable
 */
export function sanitizeBoxUrl(url) {
  const text = String(url || '').trim();
  if (!text) return '';
  try {
    const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`;
  } catch {
    return '';
  }
}

/**
 * The settings that matter for support — choices only. Keys are reported as present or absent, never by value.
 * @param {(path: string) => any} get  e.g. (path) => store.get(path)
 */
export function reportSettings(get) {
  const read = (path) => { try { return get(path); } catch { return undefined; } };
  const engines = read('engines') || {};
  const keys = read('keys') || {};
  return {
    mode: engines.mode || 'chunked',
    stt: engines.stt || 'auto',
    mt: engines.mt || 'auto',
    tts: engines.tts || 'auto',
    whisperModel: engines.whisperModel || '',
    mtFallback: Boolean(engines.mtFallback),
    box: sanitizeBoxUrl(engines.boxUrl),
    tokenEndpoint: Boolean(engines.tokenEndpoint),
    keysPresent: {
      gemini: Boolean(keys.gemini),
      anthropic: Boolean(keys.anthropic),
      bhashini: Boolean(keys.bhashiniUser && keys.bhashiniKey),
    },
    localOnly: Boolean(read('privacy.localOnly')),
    speak: read('audio.speak') !== false,
    routing: read('audio.routing') || 'default',
  };
}

/** Browser name and version from user-agent data, without guessing from the long string. @param {any} uaData */
export function describeBrowser(uaData) {
  const brands = Array.isArray(uaData?.brands) ? uaData.brands : [];
  const real = brands.filter((entry) => entry?.brand && !/not.?a.?brand/i.test(entry.brand));
  const best = real.find((entry) => !/^chromium$/i.test(entry.brand)) || real[0];
  return { name: best ? String(best.brand) : '', version: best ? String(best.version || '') : '', platform: String(uaData?.platform || ''), mobile: Boolean(uaData?.mobile) };
}

const isLocalWhere = (where) => where === 'device' || where === 'box';

/** @param {any} route a PrivacyRoute or null */
export function routeSummary(route) {
  if (!route) return null;
  const stage = (entry) => (entry ? { engine: String(entry.id), where: String(entry.where), ...(entry.also ? { also: String(entry.also) } : {}) } : null);
  const stages = { stt: stage(route.stt), mt: stage(route.mt), tts: stage(route.tts) };
  const used = Object.values(stages).filter(Boolean);
  const live = Boolean(stages.stt && stages.mt && stages.tts && stages.stt.engine === stages.mt.engine && stages.mt.engine === stages.tts.engine);
  const away = used.filter((entry) => !isLocalWhere(entry.where) || (entry.also && !isLocalWhere(entry.also)));
  return {
    ...stages,
    live,
    /** every stage that runs stays on this device */
    onDevice: used.length > 0 && Boolean(stages.stt && stages.mt) && used.every((entry) => entry.where === 'device' && !entry.also),
    /** every stage stays on the user's own hardware (this device or their box) */
    local: used.length > 0 && away.length === 0,
    away: away.length,
    providers: unique(used.flatMap((entry) => [entry.where, entry.also]).filter((where) => where && !isLocalWhere(where))),
  };
}

/**
 * The exportable report: a plain object with nothing secret in it. Every field is picked by name, so a key, a token or
 * a transcript cannot ride along by accident.
 * @param {{version?: string, when?: Date|number, demo?: boolean, browser?: any, langs?: {a?: string, b?: string, ui?: string},
 *   results?: Record<string, CheckResult>, route?: any, speed?: any, settings?: any}} input
 */
export function buildReport(input = {}) {
  const results = input.results || {};
  const browser = input.browser || {};
  const speed = input.speed;
  return {
    app: { name: 'l10n', version: String(input.version || '') },
    generatedAt: new Date(input.when ?? Date.now()).toISOString(),
    demo: Boolean(input.demo),
    browser: {
      userAgent: String(browser.userAgent || ''),
      brands: (Array.isArray(browser.brands) ? browser.brands : []).map((entry) => ({ brand: String(entry?.brand || ''), version: String(entry?.version || '') })),
      platform: String(browser.platform || ''),
      mobile: Boolean(browser.mobile),
      languages: (Array.isArray(browser.languages) ? browser.languages : []).map(String),
      viewport: browser.viewport ? { width: Number(browser.viewport.width) || 0, height: Number(browser.viewport.height) || 0, dpr: Number(browser.viewport.dpr) || 1 } : null,
    },
    languages: { a: String(input.langs?.a || ''), b: String(input.langs?.b || ''), ui: String(input.langs?.ui || '') },
    summary: summarize(results),
    verdict: verdict(results).level,
    capabilities: CHECKS.filter((check) => results[check.id]).map((check) => {
      const result = results[check.id];
      return {
        id: check.id,
        group: check.group,
        state: result.state,
        variant: result.variant,
        facts: (result.facts || []).map((fact) => ({ id: String(fact.id), type: fact.type, value: fact.value, ...(fact.lang ? { lang: fact.lang } : {}), ...(fact.from ? { from: fact.from, to: fact.to } : {}) })),
        ...(typeof result.ms === 'number' ? { ms: result.ms } : {}),
        ...(result.error ? { error: String(result.error).slice(0, 60) } : {}),
      };
    }),
    route: routeSummary(input.route),
    speed: speed && Array.isArray(speed.stages) ? {
      ranAt: new Date(speed.ranAt ?? Date.now()).toISOString(),
      simulated: Boolean(speed.simulated),
      totalMs: typeof speed.totalMs === 'number' ? Math.round(speed.totalMs) : null,
      stages: speed.stages.map((stage) => ({
        id: String(stage.id),
        status: String(stage.status),
        ...(stage.engine ? { engine: String(stage.engine) } : {}),
        ...(stage.where ? { where: String(stage.where) } : {}),
        ...(stage.status === 'done' ? { samplesMs: (stage.samples || []).map((n) => Math.round(n)), medianMs: Math.round(stage.median), minMs: Math.round(stage.min), maxMs: Math.round(stage.max), budget: stage.budget } : {}),
        ...(stage.reason ? { reason: String(stage.reason) } : {}),
        // Only the error code: an engine's message can quote the address it called, and that may hold a key.
        ...(stage.status === 'error' ? { error: String(stage.error?.code || 'error').slice(0, 40) } : {}),
      })),
    } : null,
    settings: input.settings || null,
  };
}

/**
 * The report as text in the interface language. `L` supplies the words and number formats, so this stays pure:
 *   { t(key, params), ms(n), bytes(n), number(n), unit(n, unit), date(when), langName(code), engineName(id), whereName(where) }
 * @param {ReturnType<typeof buildReport>} report @param {any} L
 * @returns {string}
 */
export function formatReportText(report, L) {
  const lines = [];
  const push = (line = '') => lines.push(line);
  const indent = (line) => push(`  ${line}`);
  push(L.t('diag.report.title', { date: L.date(new Date(report.generatedAt)) }));
  push(L.t('diag.report.version', { version: report.app.version }));
  const browser = describeBrowser(report.browser);
  push(browser.name
    ? L.t('diag.report.browser', { browser: `${browser.name} ${browser.version}`.trim(), platform: browser.platform || L.t('diag.report.platformUnknown') })
    : L.t('diag.report.userAgent', { agent: report.browser.userAgent }));
  if (report.languages.a && report.languages.b) push(L.t('diag.report.languages', { a: L.langName(report.languages.a), b: L.langName(report.languages.b) }));
  if (report.demo) push(L.t('diag.report.demo'));
  push();
  push(L.t(`diag.verdict.${report.verdict}`));
  push(L.t('diag.report.summary', { works: report.summary.works, limited: report.summary.limited, unavailable: report.summary.unavailable, permission: report.summary.permission, unknown: report.summary.unknown }));

  push();
  push(L.t('diag.route.title'));
  if (!report.route) indent(L.t('diag.route.failed'));
  else {
    for (const [stage, key] of [['stt', 'hear'], ['mt', 'translate'], ['tts', 'speak']]) {
      const entry = report.route[stage];
      indent(entry
        ? L.t('diag.report.routeLine', { step: L.t(`diag.route.${key}`), engine: L.engineName(entry.engine), place: L.whereName(entry.where) })
        : L.t('diag.report.routeNone', { step: L.t(`diag.route.${key}`) }));
    }
    indent(L.t(report.route.onDevice ? 'diag.route.allDevice' : report.route.local ? 'diag.route.allLocal' : 'diag.route.away', { count: report.route.away }));
  }

  if (report.speed) {
    push();
    push(L.t('diag.speed.title'));
    if (report.speed.simulated) indent(L.t('diag.speed.simulated'));
    for (const stage of report.speed.stages) {
      const name = L.t(`diag.speed.stage.${stage.id}`);
      if (stage.status === 'done') {
        indent(L.t('diag.report.speedLine', { stage: name, median: L.ms(stage.medianMs), min: L.ms(stage.minMs), max: L.ms(stage.maxMs), budget: L.t(`diag.budget.${stage.budget}`) }));
      } else if (stage.status === 'skipped') {
        indent(L.t('diag.report.speedSkipped', { stage: name, reason: L.t(`diag.speed.skip.${stage.reason}`) }));
      } else if (stage.status === 'error') {
        indent(L.t('diag.report.speedFailed', { stage: name, code: stage.error }));
      } else {
        indent(L.t('diag.report.speedStopped', { stage: name }));
      }
    }
  }

  for (const group of GROUPS) {
    const rows = report.capabilities.filter((row) => row.group === group);
    if (!rows.length) continue;
    push();
    push(L.t(`diag.group.${group}`));
    for (const row of rows) {
      indent(L.t('diag.report.line', { state: L.t(`diag.state.${row.state}`), title: L.t(`diag.check.${row.id}.title`), note: L.t(consequenceKey(row.id, /** @type {any} */ (row))) }));
      for (const fact of row.facts) lines.push(`      ${factLabel(fact, L)}: ${factValue(fact, L)}`);
    }
  }

  if (report.settings) {
    const s = report.settings;
    const keys = Object.entries(s.keysPresent || {}).filter(([, on]) => on).map(([name]) => name);
    push();
    push(L.t('diag.report.settings'));
    indent(L.t('diag.report.setting.mode', { mode: s.mode }));
    indent(L.t('diag.report.setting.engines', { stt: s.stt, mt: s.mt, tts: s.tts }));
    indent(L.t('diag.report.setting.localOnly', { on: s.localOnly ? 'yes' : 'no' }));
    indent(L.t('diag.report.setting.box', { set: s.box ? 'yes' : 'no', url: s.box }));
    indent(L.t('diag.report.setting.keys', { count: keys.length, names: keys.join(', ') }));
  }
  return lines.join('\n');
}

/** @param {Fact} fact @param {any} L */
export function factLabel(fact, L) {
  if (fact.id === 'pair') return L.t('diag.fact.pair', { from: L.langName(fact.from), to: L.langName(fact.to) });
  if (fact.lang) return L.langName(fact.lang);
  return L.t(`diag.fact.${fact.id}`);
}

/** @param {Fact} fact @param {any} L */
export function factValue(fact, L) {
  switch (fact.type) {
    case 'avail': return L.t(`diag.avail.${availability(fact.value)}`);
    case 'bool': return L.t(fact.value ? 'diag.fact.yes' : 'diag.fact.no');
    case 'bytes': return L.bytes(Number(fact.value) || 0);
    case 'count': return L.t('diag.fact.voiceCount', { count: Number(fact.value) || 0 });
    case 'memory': return L.unit(Number(fact.value) || 0, 'gigabyte');
    case 'speed': return L.unit(Number(fact.value) || 0, 'megabit-per-second');
    case 'number': return L.number(Number(fact.value) || 0);
    default: return String(fact.value ?? '');
  }
}

const isAbort = (err) => err?.name === 'AbortError' || err?.code === 'aborted' || err?.code === 'cancelled';

/** A pause that ends early (rejecting) when the signal aborts. @param {number} ms @param {AbortSignal} [signal] */
export function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new AppError('aborted')); return; }
    const onAbort = () => { clearTimeout(timer); reject(new AppError('aborted')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(undefined); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Run the stages of a speed test one after another. A stage is `{ id, run(ctx) }`; `run` resolves to
 * `{ samples: number[], engine?, where? }` or `{ skipped: reason, engine?, where? }`, or throws. One stage failing never
 * stops the others; aborting the signal marks the running and the remaining stages as cancelled.
 * @param {Array<{id: string, run: (ctx: {signal?: AbortSignal, now: () => number, done: any[]}) => Promise<any>}>} stages
 * @param {{signal?: AbortSignal, onUpdate?: (results: any[]) => void, now?: () => number}} [opts]
 * @returns {Promise<any[]>}
 */
export async function runStages(stages, opts = {}) {
  const now = opts.now || (() => (globalThis.performance ? performance.now() : Date.now()));
  const results = stages.map((stage) => /** @type {any} */ ({ id: stage.id, status: 'pending' }));
  const publish = () => { try { opts.onUpdate?.(results.map((entry) => ({ ...entry }))); } catch { /* a listener must not break the run */ } };
  for (let i = 0; i < stages.length; i += 1) {
    const id = stages[i].id;
    if (opts.signal?.aborted) { results[i] = { id, status: 'cancelled' }; continue; }
    results[i] = { id, status: 'running' };
    publish();
    try {
      const out = (await stages[i].run({ signal: opts.signal, now, done: results })) || {};
      const meta = { ...(out.engine ? { engine: out.engine } : {}), ...(out.where ? { where: out.where } : {}) };
      if (out.skipped) results[i] = { id, status: 'skipped', reason: String(out.skipped), ...meta };
      else {
        const summary = stats(out.samples);
        results[i] = summary.count
          ? { id, status: 'done', ...meta, samples: out.samples.slice(), ...summary, budget: classifyLatency(summary.median) }
          : { id, status: 'error', ...meta, error: { code: 'no-samples' } };
      }
    } catch (err) {
      results[i] = opts.signal?.aborted || isAbort(err)
        ? { id, status: 'cancelled' }
        : { id, status: 'error', error: { code: String(err?.code || err?.name || 'error'), cause: err } };
    }
    publish();
  }
  publish();
  return results;
}

/** Time `fn` `times` times. @param {() => Promise<any>} fn @param {number} times @param {{now: () => number, signal?: AbortSignal}} ctx */
export async function timeRuns(fn, times, ctx) {
  const samples = [];
  for (let i = 0; i < times; i += 1) {
    if (ctx.signal?.aborted) throw new AppError('aborted');
    const started = ctx.now();
    await fn(i);
    samples.push(ctx.now() - started);
  }
  return samples;
}

/** What a reply costs before the listener hears it: translation plus the start of the voice. @param {any[]} stages */
export function replyTime(stages) {
  const parts = (stages || []).filter((stage) => (stage.id === 'mt' || stage.id === 'tts') && stage.status === 'done');
  return parts.length ? parts.reduce((sum, stage) => sum + stage.median, 0) : null;
}

/** What the probes look at. Tests pass their own. @param {Record<string, any>} [overrides] */
export function browserEnv(overrides = {}) {
  const win = /** @type {any} */ (globalThis);
  const nav = win.navigator;
  let automated = false;
  try { automated = /HeadlessChrome/i.test(String(nav?.userAgent || '')); } catch { automated = false; }
  return { win, nav, a: 'en', b: '', automated, speechTag: null, canRecognizeTracks: null, loadErrors: null, ...overrides };
}

// =================================================================================================================
// The panel
// =================================================================================================================

const STATE_ICON = { works: 'check-circle', limited: 'alert', unavailable: 'x', permission: 'lock', unknown: 'help' };
const GROUP_ICON = { speechIn: 'mic', translation: 'languages', voiceOut: 'volume', routing: 'headphones', offline: 'database', sharing: 'users', device: 'cpu' };
const WHERE_ICON = { device: 'shield', box: 'box' };
const STEP_ICON = { stt: 'ear', mt: 'languages', tts: 'volume' };
const BUDGET_TONE = { instant: 'ok', conversational: 'ok', usable: 'warn', slow: 'bad' };
const BUDGET_ICON = { instant: 'zap', conversational: 'check-circle', usable: 'clock', slow: 'alert' };
/** Where a result has a next step inside the app: Settings section by `<check>:<variant>`. */
const NEXT_STEP = {
  'recognitionLocal:download': 'engines', 'translator:download': 'engines', 'translator:partial': 'engines',
  'voices:partial': 'audio', 'voices:novoice': 'audio', 'engines:failed': 'engines',
};
/** Short sentences sent to the translation engine by the speed test (never shown). */
const SAMPLES = ['Where is the nearest pharmacy?', 'The train leaves at half past three.', 'Thank you, that was very kind of you.'];
const SIMULATED = { mt: [212, 187, 264], tts: [148], box: [38, 44, 35], live: [640] };

let uidCounter = 0;

/** Words and formats for the text report and the fact lists. @param {any} app */
function localizer(app) {
  return {
    t,
    ms: formatMs,
    bytes: (n) => fmt.bytes(n),
    number: (n) => fmt.number(n),
    unit: (n, unit) => fmt.unit(n, unit),
    date: (when) => fmt.date(when, { dateStyle: 'medium', timeStyle: 'short' }),
    langName: (code) => i18n.langName(code) || code,
    engineName: (id) => app.engineName?.(id) || id,
    whereName: (where) => (i18n.has(`privacy.where.${where}`) ? t(`privacy.where.${where}`) : where),
  };
}

/** @param {number} ms */
function formatMs(ms) {
  if (ms < 1000) return fmt.unit(Math.round(ms), 'millisecond', { maximumFractionDigits: 0 });
  return fmt.unit(ms / 1000, 'second', { maximumFractionDigits: ms < 10000 ? 2 : 1 });
}

/**
 * Render the diagnostics panel into `container`.
 * @param {HTMLElement} container
 * @param {typeof import('../app.js').app} app
 * @param {{env?: Record<string, any>, route?: any, timeoutMs?: number}} [opts]  overrides for the dev page and tests:
 *   a fake browser for the probes, a fixed privacy route, a shorter probe time limit
 * @returns {Promise<() => void>} cleanup: stops a running speed test, listeners and timers
 */
export async function renderDiagnostics(container, app, opts = {}) {
  const scope = new Scope();
  const store = app.store;
  const L = localizer(app);
  const uid = `diag${uidCounter += 1}`;
  let disposed = false;

  /** @type {Record<string, CheckResult>} */
  let results = {};
  /** @type {any} PrivacyRoute, null when it could not be worked out, undefined while loading */
  let route;
  /** @type {{ranAt: number, simulated: boolean, stages: any[], totalMs: number|null}|null} */
  let speed = null;
  /** @type {AbortController|null} */
  let running = null;
  let probing = false;
  let probeRun = 0;
  const open = new Set();        // expanded rows
  const openGroups = new Set();  // expanded groups
  let groupsTouched = false;

  const langs = () => ({ a: store.get('langs.a') || 'en', b: store.get('langs.b') || '' });
  const langLabel = (code) => h('span', { lang: code, dir: 'auto' }, L.langName(code));

  // ---- helpers from modules that may not be part of the build ----------------------------------------------
  const registryReady = Promise.resolve().then(() => app.engines()).catch(() => null);
  const speechReady = import('../engines/stt-webspeech.js').catch(() => null);

  async function makeEnv() {
    const [registry, speech] = await Promise.all([registryReady, speechReady]);
    return browserEnv({
      ...langs(),
      speechTag: typeof speech?.speechTag === 'function' ? speech.speechTag : null,
      canRecognizeTracks: typeof speech?.canRecognizeTracks === 'function' ? speech.canRecognizeTracks : null,
      loadErrors: registry ? registry.loadErrors || [] : null,
      ...opts.env,
    });
  }

  // ---- summary ---------------------------------------------------------------------------------------------
  const verdictIcon = h('div.diag-verdict-icon');
  const verdictTitle = h('h2.diag-verdict-title', { id: `${uid}-verdict` });
  const verdictNote = h('p.diag-verdict-note');
  const counts = h('div.diag-counts.cluster');
  const rerunButton = h('button.btn.btn-outline', { type: 'button', onclick: () => probe() }, [icon('refresh', { class: 'icon-sm' }), h('span', t('diag.action.recheck'))]);
  const summary = h('section.diag-summary.card', { 'aria-labelledby': `${uid}-verdict` }, [
    h('div.diag-verdict', [verdictIcon, h('div.diag-verdict-text', { 'aria-live': 'polite' }, [verdictTitle, verdictNote])]),
    counts,
    h('div.diag-actions.cluster', [
      rerunButton,
      h('button.btn.btn-outline', { type: 'button', 'data-diag': 'copy-text', onclick: () => copyReport('text') }, [icon('copy', { class: 'icon-sm' }), h('span', t('diag.action.copyReport'))]),
      h('button.btn.btn-ghost', { type: 'button', 'data-diag': 'copy-json', onclick: () => copyReport('json') }, [icon('download', { class: 'icon-sm' }), h('span', t('diag.action.copyJson'))]),
    ]),
  ]);

  function renderSummary() {
    const pending = CHECKS.length - Object.keys(results).length;
    const pair = langs();
    const forPair = pair.b ? t('diag.summary.pair', { a: L.langName(pair.a), b: L.langName(pair.b) }) : '';
    if (pending > 0) {
      summary.dataset.level = 'checking';
      mount(verdictIcon, [h('span.spinner')]);
      verdictTitle.textContent = t('diag.verdict.checking');
      verdictNote.textContent = forPair;
      mount(counts, []);
      return;
    }
    const { level, blockers } = verdict(results);
    summary.dataset.level = level;
    mount(verdictIcon, [icon(level === 'ready' ? 'check-circle' : level === 'limits' ? 'info' : 'alert')]);
    verdictTitle.textContent = t(`diag.verdict.${level}`);
    verdictNote.textContent = level === 'blocked'
      ? t('diag.verdict.blockedNote', { items: fmt.list(blockers.map((id) => t(`diag.check.${id}.title`))) })
      : forPair;
    const tally = summarize(results);
    mount(counts, STATES.filter((state) => tally[state] > 0).map((state) => h('span.chip.chip-lg.diag-count', { 'data-state': state }, [
      icon(STATE_ICON[state], { class: 'icon-sm' }),
      h('span', t(`diag.count.${state}`, { count: tally[state] })),
    ])));
  }

  // ---- where things run ------------------------------------------------------------------------------------
  const routeBody = h('div.diag-route-body');
  const routeSection = h('section.diag-section', { 'aria-labelledby': `${uid}-route` }, [
    h('div.section-head', [
      h('div', [h('h2.h-section', { id: `${uid}-route` }, t('diag.route.title')), h('p.hint', t('diag.route.lead'))]),
      h('a.btn.btn-sm.btn-outline.diag-nowrap', { href: '#/settings/engines' }, t('diag.link.engines')),
    ]),
    routeBody,
  ]);

  function whereChip(where) {
    const local = isLocalWhere(where);
    return h('span.route', { 'data-level': local ? 'device' : 'cloud' }, [icon(WHERE_ICON[where] || 'cloud'), h('span', L.whereName(where))]);
  }

  function renderRoute() {
    if (route === undefined) { mount(routeBody, [h('div.skeleton.diag-route-skeleton', { 'aria-hidden': 'true' }), h('span.sr-only', t('diag.route.loading'))]); return; }
    const info = routeSummary(route);
    if (!info) {
      mount(routeBody, [h('div.banner.banner-bad', { role: 'alert' }, [icon('alert'), h('div.stack.stack-2', [
        h('span', t('diag.route.failed')),
        h('div', [h('button.btn.btn-sm.btn-outline', { type: 'button', onclick: () => loadRoute() }, t('common.retry'))]),
      ])])]);
      return;
    }
    const tone = info.onDevice ? 'device' : info.local ? 'local' : 'cloud';
    const headline = info.onDevice ? t('diag.route.allDevice') : info.local ? t('diag.route.allLocal') : t('diag.route.away', { count: info.away });
    const steps = [['stt', 'hear'], ['mt', 'translate'], ['tts', 'speak']].map(([kind, key], index) => {
      const stage = info[kind];
      return h('li.diag-step', { 'data-stage': kind, 'data-where': stage ? (isLocalWhere(stage.where) ? 'local' : 'cloud') : 'none' }, [
        index > 0 ? h('span.diag-step-arrow', { 'aria-hidden': 'true' }, [icon('arrow-right', { class: 'flip-rtl' })]) : null,
        h('div.diag-step-card', [
          h('div.diag-step-head', [h('span.diag-step-icon', [icon(STEP_ICON[kind])]), h('span.h-label', t(`diag.route.${key}`))]),
          stage
            ? h('div.diag-step-engine', L.engineName(stage.engine))
            : h('div.diag-step-engine.diag-step-none', t(kind === 'tts' ? 'diag.route.voiceOff' : 'diag.route.noEngine')),
          stage ? whereChip(stage.where) : null,
          stage?.also ? h('p.hint', t('diag.route.also', { provider: L.whereName(stage.also) })) : null,
        ]),
      ]);
    });
    mount(routeBody, [
      h('div.diag-route', { 'data-tone': tone }, [
        h('p.diag-route-headline', [icon(info.local ? 'shield' : 'cloud'), h('span', headline)]),
        h('ol.diag-steps', steps),
        info.live ? h('p.hint', t('diag.route.live')) : null,
        !info.local && info.providers.length ? h('p.hint', t('diag.route.providers', { providers: fmt.list(info.providers.map((where) => L.whereName(where))) })) : null,
        app.demo ? h('p.hint', t('diag.route.demo')) : null,
      ]),
    ]);
  }

  async function loadRoute() {
    route = undefined;
    renderRoute();
    let next = null;
    try { next = opts.route !== undefined ? opts.route : await app.privacyRoute(); } catch { next = null; }
    if (disposed) return;
    route = next;
    renderRoute();
  }

  // ---- speed test ------------------------------------------------------------------------------------------
  const speedStatus = h('p.diag-speed-status', { 'aria-live': 'polite' });
  const speedButton = h('button.btn.btn-primary', { type: 'button', 'data-diag': 'speed-run', onclick: () => (running ? stopSpeed() : runSpeed()) });
  const liveBox = /** @type {HTMLInputElement} */ (h('input.diag-tick', { type: 'checkbox', id: `${uid}-live` }));
  const liveOption = h('div.diag-live');
  const speedNotice = h('div.diag-speed-notice');
  const speedRows = h('div.diag-speed-rows');
  const speedLegend = h('ul.diag-legend', { 'aria-label': t('diag.budget.legendLabel') }, BUDGETS.map((budget, index) => h('li.diag-legend-item', { 'data-tone': BUDGET_TONE[budget.id] }, [
    icon(BUDGET_ICON[budget.id], { class: 'icon-sm' }),
    h('span', Number.isFinite(budget.under)
      ? t('diag.budget.under', { name: t(`diag.budget.${budget.id}`), time: formatMs(budget.under) })
      : t('diag.budget.over', { name: t(`diag.budget.${budget.id}`), time: formatMs(BUDGETS[index - 1].under) })),
  ])));
  const speedSection = h('section.diag-section', { 'aria-labelledby': `${uid}-speed` }, [
    h('div.section-head', [h('div', [h('h2.h-section', { id: `${uid}-speed` }, t('diag.speed.title')), h('p.hint', t('diag.speed.lead'))])]),
    h('div.card.diag-speed', [
      h('div.diag-speed-top', [h('div.diag-speed-headline', [speedStatus]), speedButton]),
      liveOption,
      speedNotice,
      speedRows,
      speedLegend,
    ]),
  ]);

  const hasLiveKey = () => Boolean(store.get('keys.gemini') || store.get('engines.tokenEndpoint'));

  function renderSpeedChrome() {
    mount(speedButton, running
      ? [icon('stop', { class: 'icon-sm' }), h('span', t('diag.speed.stop'))]
      : [icon(speed ? 'refresh' : 'gauge', { class: 'icon-sm' }), h('span', t(speed ? 'diag.speed.again' : 'diag.speed.run'))]);
    speedButton.classList.toggle('btn-primary', !running);
    speedButton.classList.toggle('btn-danger', Boolean(running));
    liveBox.disabled = Boolean(running);
    mount(liveOption, hasLiveKey()
      ? [h('label.diag-live-label', { for: `${uid}-live` }, [liveBox, h('span.diag-live-text', [h('span.strong', t('diag.speed.liveOption')), h('span.hint', t('diag.speed.liveHint'))])])]
      : [h('p.diag-live-missing', [icon('key', { class: 'icon-sm' }), h('span', t('diag.speed.liveNeedsKey')), h('a.diag-inline-link', { href: '#/settings/engines?focus=keys.gemini' }, t('diag.link.addKey'))])]);
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    mount(speedNotice, [
      offline ? h('div.banner.banner-warn', [icon('wifi-off'), h('span', t('diag.speed.offline'))]) : null,
      speed?.simulated ? h('div.banner', [icon('flask'), h('span', t('diag.speed.simulated'))]) : null,
    ]);
  }

  function renderSpeedHeadline() {
    if (running) { mount(speedStatus, [h('span.spinner'), h('span', t('diag.speed.running'))]); return; }
    if (!speed) { mount(speedStatus, [h('span.muted', t('diag.speed.idle'))]); return; }
    const total = replyTime(speed.stages);
    const stopped = speed.stages.some((stage) => stage.status === 'cancelled');
    if (total == null) {
      mount(speedStatus, [h('span.muted', t(stopped ? 'diag.speed.stopped' : 'diag.speed.nothing'))]);
      return;
    }
    const budget = classifyLatency(total);
    mount(speedStatus, [
      h('span.diag-speed-total', [h('span.stat-value', formatMs(total)), h('span.chip.chip-lg.diag-budget', { 'data-tone': BUDGET_TONE[budget] }, [icon(BUDGET_ICON[budget], { class: 'icon-sm' }), h('span', t(`diag.budget.${budget}`))])]),
      h('span.stat-label', t(stopped ? 'diag.speed.totalStopped' : 'diag.speed.total')),
    ]);
  }

  function speedRow(stage) {
    const pair = langs();
    const title = t(`diag.speed.stage.${stage.id}`);
    const engine = stage.engine ? h('span.diag-speed-engine', [h('span', L.engineName(stage.engine)), stage.where ? whereChip(stage.where) : null]) : null;
    /** @type {any[]} */
    let body;
    if (stage.status === 'done') {
      body = [
        h('div.diag-bar', { 'aria-hidden': 'true', 'data-tone': BUDGET_TONE[stage.budget] }, [
          h('i.diag-bar-fill', { style: { '--v': String(barPosition(stage.median)) } }),
          ...BUDGETS.filter((budget) => Number.isFinite(budget.under)).map((budget) => h('i.diag-bar-tick', { style: { '--v': String(barPosition(budget.under)) } })),
        ]),
        h('div.diag-speed-numbers', [
          h('span.diag-speed-median.tnum', formatMs(stage.median)),
          h('span.chip.diag-budget', { 'data-tone': BUDGET_TONE[stage.budget] }, [icon(BUDGET_ICON[stage.budget], { class: 'icon-sm' }), h('span', t(`diag.budget.${stage.budget}`))]),
          stage.count > 1 ? h('span.hint.tnum', t('diag.speed.range', { min: formatMs(stage.min), max: formatMs(stage.max), count: stage.count })) : h('span.hint', t('diag.speed.once')),
        ]),
      ];
    } else if (stage.status === 'running') {
      body = [h('div.progress.diag-bar-busy', { 'aria-hidden': 'true' }, [h('i.progress-fill.diag-bar-sweep')]), h('p.hint', t('diag.speed.measuring'))];
    } else if (stage.status === 'skipped') {
      const link = stage.reason === 'noBox' ? ['#/settings/engines?focus=engines.boxUrl', t('diag.link.setBox')]
        : stage.reason === 'noKey' ? ['#/settings/engines?focus=keys.gemini', t('diag.link.addKey')] : null;
      body = [h('p.diag-speed-note', [icon('info', { class: 'icon-sm' }), h('span', t(`diag.speed.skip.${stage.reason}`)), link ? h('a.diag-inline-link', { href: link[0] }, link[1]) : null])];
    } else if (stage.status === 'error') {
      const message = (stage.error?.cause && app.errorText(stage.error.cause)) || t('error.generic');
      body = [h('p.diag-speed-note.diag-speed-error', { role: 'alert' }, [icon('alert', { class: 'icon-sm' }), h('span', t('diag.speed.failed', { message })), h('a.diag-inline-link', { href: '#/settings/engines' }, t('diag.link.engines'))])];
    } else if (stage.status === 'cancelled') {
      body = [h('p.diag-speed-note', [icon('stop', { class: 'icon-sm' }), h('span', t('diag.speed.stageStopped'))])];
    } else {
      body = [h('p.hint', t('diag.speed.waiting'))];
    }
    return h('div.diag-speed-row', { 'data-stage': stage.id, 'data-status': stage.status }, [
      h('div.diag-speed-rowhead', [
        h('div', [
          h('div.row-title', title),
          h('div.row-sub', stage.id === 'mt' ? t('diag.speed.stage.mtSub', { a: L.langName(pair.a), b: L.langName(pair.b || pair.a) }) : t(`diag.speed.stage.${stage.id}Sub`)),
        ]),
        engine,
      ]),
      ...body,
    ]);
  }

  function renderSpeed(stages = speed?.stages) {
    renderSpeedChrome();
    renderSpeedHeadline();
    mount(speedRows, (stages || []).map(speedRow));
    speedLegend.hidden = !(stages || []).some((stage) => stage.status === 'done');
  }

  /** The measurements, each bound to the engine the settings choose right now. */
  async function speedStages() {
    const { a, b } = langs();
    const withLive = hasLiveKey() && liveBox.checked;
    const boxUrl = store.get('engines.boxUrl');
    if (app.demo) {
      const scripted = (id, engine, where) => ({ id, run: async (ctx) => { const samples = []; for (const ms of SIMULATED[id]) { await pause(Math.min(ms, 260), ctx.signal); samples.push(ms); } return { samples, engine, where }; } });
      const info = routeSummary(route) || /** @type {any} */ ({});
      return [
        scripted('mt', info.mt?.engine || 'google', info.mt?.where || 'google'),
        scripted('tts', info.tts?.engine || 'browser', info.tts?.where || 'device'),
        boxUrl ? scripted('box', 'box', 'box') : { id: 'box', run: async () => ({ skipped: 'noBox' }) },
        withLive ? scripted('live', 'gemini-live', 'gemini') : { id: 'live', run: async () => ({ skipped: hasLiveKey() ? 'liveOff' : 'noKey' }) },
      ];
    }
    const registry = await registryReady;
    const describe = (engine, kind, options) => {
      const descriptor = engine.descriptor || engine;
      let where = '';
      try { where = registry.whereOf(descriptor, store, options); } catch { where = ''; }
      return { engine: descriptor.id || engine.id, where };
    };
    let spoken = '';   // a phrase in the other language for the voice test: the first translation, when there is one
    return [
      {
        id: 'mt',
        async run(ctx) {
          if (!registry) throw new AppError('not-supported');
          if (!b || a === b) return { skipped: 'samePair' };
          const engine = registry.requireEngine('mt', store, { lang: a, tgt: b });
          const meta = describe(engine, 'mt', { lang: a, tgt: b });
          let texts = SAMPLES;
          if (a !== 'en') {
            // The samples are English: put them into the first language before the clock starts.
            const prepare = registry.requireEngine('mt', store, { lang: 'en', tgt: a });
            texts = [];
            for (const sample of SAMPLES) texts.push((await prepare.translate(sample, 'en', a, { signal: ctx.signal }))?.text || sample);
          }
          const samples = await timeRuns(async (i) => {
            const out = await engine.translate(texts[i], a, b, { signal: ctx.signal });
            if (i === 0) spoken = out?.text || '';
          }, texts.length, ctx);
          return { samples, ...meta };
        },
      },
      {
        id: 'tts',
        async run(ctx) {
          if (!registry) throw new AppError('not-supported');
          const lang = b || a;
          const engine = registry.requireEngine('tts', store, { lang });
          const meta = describe(engine, 'tts', { lang });
          const phrase = spoken || (lang === 'en' ? SAMPLES[0] : '1, 2, 3');
          if (meta.engine === 'browser') {
            const speechLocale = (await import('../engines/tts-browser.js').catch(() => null))?.speechLocale;
            const tag = (typeof speechLocale === 'function' && speechLocale(lang)) || lang;
            return { samples: [await silentFirstAudio(phrase, tag, ctx)], ...meta };
          }
          if (typeof engine.synthesize === 'function') {
            return { samples: await timeRuns(() => engine.synthesize(phrase, lang, { signal: ctx.signal }), 1, ctx), ...meta };
          }
          return { skipped: 'silent', ...meta };
        },
      },
      {
        id: 'box',
        async run(ctx) {
          if (!boxUrl) return { skipped: 'noBox' };
          const local = await import('../engines/local.js');
          const samples = [];
          for (let i = 0; i < 3; i += 1) {
            const answer = await local.probe(boxUrl, { timeoutMs: PROBE_TIMEOUT_MS, signal: ctx.signal });
            if (ctx.signal?.aborted) throw new AppError('aborted');
            if (!answer.ok) throw new AppError(answer.code || 'box-unreachable', 'the box did not answer', { url: sanitizeBoxUrl(boxUrl), reason: answer.reason });
            samples.push(answer.latencyMs);
          }
          return { samples, engine: 'box', where: 'box' };
        },
      },
      {
        id: 'live',
        async run(ctx) {
          if (!hasLiveKey()) return { skipped: 'noKey' };
          if (!withLive) return { skipped: 'liveOff' };
          if (!registry) throw new AppError('not-supported');
          const target = b || a;
          const engine = registry.requireEngine('realtime', store, { lang: target });
          const live = engine.open({ target, onState() {}, onError() {}, onTurn() {}, onTranscript() {} });
          const stop = () => { try { live.close(); } catch { /* already closed */ } };
          ctx.signal?.addEventListener('abort', stop, { once: true });
          try {
            const samples = await timeRuns(() => live.connect(), 1, ctx);
            return { samples, engine: 'gemini-live', where: 'gemini' };
          } finally {
            ctx.signal?.removeEventListener('abort', stop);
            stop();
          }
        },
      },
    ];
  }

  /**
   * Time from asking the device's own voice to speak until it starts, at volume zero — nothing is heard.
   * @param {string} text @param {string} tag @param {{signal?: AbortSignal, now: () => number}} ctx
   * @returns {Promise<number>}
   */
  function silentFirstAudio(text, tag, ctx) {
    const synth = globalThis.speechSynthesis;
    const Utterance = /** @type {any} */ (globalThis).SpeechSynthesisUtterance;
    if (!synth || typeof Utterance !== 'function') return Promise.reject(new AppError('not-supported', 'no speech synthesis', { feature: 'speech-synthesis' }));
    return new Promise((resolve, reject) => {
      const utterance = new Utterance(text);
      utterance.lang = tag;
      utterance.volume = 0;
      const voice = (synth.getVoices() || []).find((entry) => voiceSpeaks(entry.lang, tag));
      if (voice) utterance.voice = voice;
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ctx.signal?.removeEventListener('abort', onAbort);
        try { synth.cancel(); } catch { /* nothing was speaking */ }
        fn(value);
      };
      const onAbort = () => finish(reject, new AppError('aborted'));
      const timer = setTimeout(() => finish(reject, new AppError(voice ? 'timeout' : 'no-voice', 'the voice did not start', { lang: tag })), 6000);
      ctx.signal?.addEventListener('abort', onAbort, { once: true });
      const started = ctx.now();
      utterance.onstart = () => finish(resolve, ctx.now() - started);
      utterance.onend = () => finish(resolve, ctx.now() - started);
      utterance.onerror = (event) => finish(reject, new AppError('tts-failed', 'the voice failed', { reason: event?.error, lang: tag }));
      try { synth.speak(utterance); } catch (err) { finish(reject, err); }
    });
  }

  async function runSpeed() {
    if (running) return;
    const controller = new AbortController();
    running = controller;
    const simulated = Boolean(app.demo);
    renderSpeed([]);
    let stages;
    try {
      stages = await runStages(await speedStages(), { signal: controller.signal, onUpdate: (snapshot) => { if (!disposed && running === controller) renderSpeed(snapshot); } });
    } catch (err) {
      stages = [{ id: 'mt', status: 'error', error: { code: String(err?.code || 'error'), cause: err } }];
    }
    if (running === controller) running = null;
    if (disposed) return;
    speed = { ranAt: Date.now(), simulated, stages, totalMs: replyTime(stages) };
    renderSpeed();
  }

  function stopSpeed() {
    running?.abort();
  }

  // ---- capability groups -----------------------------------------------------------------------------------
  /** @type {Map<string, {update: () => void}>} */
  const rows = new Map();
  /** @type {Map<string, {update: () => void, setOpen: (on: boolean) => void}>} */
  const groups = new Map();
  const expandAll = h('button.btn.btn-sm.btn-ghost', { type: 'button', 'data-diag': 'expand-all', onclick: () => {
    const all = GROUPS.every((group) => openGroups.has(group));
    groupsTouched = true;
    for (const group of GROUPS) groups.get(group).setOpen(!all);
    renderExpandAll();
  } });
  function renderExpandAll() {
    const all = GROUPS.every((group) => openGroups.has(group));
    expandAll.textContent = t(all ? 'diag.caps.collapseAll' : 'diag.caps.expandAll');
    expandAll.setAttribute('aria-expanded', String(all));
  }

  function buildRow(check) {
    const detailsId = `${uid}-d-${check.id}`;
    const stateIcon = h('span.diag-row-icon');
    const title = h('span.diag-row-title', t(`diag.check.${check.id}.title`));
    const stateLabel = h('span.diag-row-state');
    const note = h('span.diag-row-note');
    const chevron = icon('chevron-down', { class: 'icon-sm diag-row-chevron' });
    const details = h('div.diag-details', { id: detailsId, hidden: true });
    const button = h('button.diag-row-button', { type: 'button', 'aria-expanded': 'false', 'aria-controls': detailsId, onclick: () => {
      if (open.has(check.id)) open.delete(check.id); else open.add(check.id);
      update();
    } }, [stateIcon, h('span.diag-row-main', [h('span.diag-row-line', [title, stateLabel]), note]), chevron]);
    const el = h('li.diag-row', { 'data-check': check.id, 'data-state': 'checking' }, [button, details]);

    function update() {
      const result = results[check.id];
      const expanded = open.has(check.id);
      button.setAttribute('aria-expanded', String(expanded));
      details.hidden = !expanded;
      if (!result) {
        el.dataset.state = 'checking';
        mount(stateIcon, [h('span.spinner')]);
        stateLabel.textContent = t('diag.state.checking');
        note.textContent = '';
        mount(details, [h('p.hint', t('diag.state.checking'))]);
        return;
      }
      el.dataset.state = result.state;
      el.dataset.variant = result.variant;
      mount(stateIcon, [icon(STATE_ICON[result.state])]);
      stateLabel.textContent = t(`diag.state.${result.state}`);
      note.textContent = t(consequenceKey(check.id, result));
      if (!expanded) { mount(details, []); return; }
      const next = NEXT_STEP[`${check.id}:${result.variant}`];
      mount(details, [
        h('dl.diag-facts', [
          ...result.facts.flatMap((fact) => [
            h('dt', fact.lang ? { lang: fact.lang, dir: 'auto' } : null, factLabel(fact, L)),
            h('dd', fact.type === 'code' ? { class: 'mono', dir: 'ltr' } : null, factValue(fact, L)),
          ]),
          h('dt', t('diag.fact.api')), h('dd.mono', { dir: 'ltr' }, check.api),
          result.error ? [h('dt', t('diag.fact.error')), h('dd.mono', { dir: 'ltr' }, result.error)] : null,
        ]),
        next ? h('a.btn.btn-sm.btn-outline', { href: `#/settings/${next}` }, t(next === 'audio' ? 'diag.link.audio' : 'diag.link.engines')) : null,
      ]);
    }
    rows.set(check.id, { update });
    return el;
  }

  function buildGroup(group) {
    const checks = CHECKS.filter((check) => check.group === group);
    const listId = `${uid}-g-${group}`;
    const tally = h('span.diag-group-tally');
    const list = h('ul.diag-rows', { id: listId }, checks.map(buildRow));
    const head = h('button.diag-group-head', { type: 'button', 'aria-expanded': 'false', 'aria-controls': listId, onclick: () => { groupsTouched = true; setOpen(!openGroups.has(group)); renderExpandAll(); } }, [
      h('span.diag-group-icon', [icon(GROUP_ICON[group])]),
      h('span.diag-group-text', [h('span.diag-group-name', t(`diag.group.${group}`)), tally]),
      icon('chevron-down', { class: 'diag-row-chevron' }),
    ]);
    const el = h('section.card.diag-group', { 'data-group': group }, [h('h3.diag-group-h', [head]), list]);

    function setOpen(on) {
      if (on) openGroups.add(group); else openGroups.delete(group);
      head.setAttribute('aria-expanded', String(on));
      list.hidden = !on;
    }
    function update() {
      const done = checks.map((check) => results[check.id]).filter(Boolean);
      const issues = done.filter((result) => result.state !== 'works').length;
      el.dataset.tone = done.length < checks.length ? 'checking' : issues ? 'issues' : 'ok';
      mount(tally, done.length < checks.length
        ? [h('span', t('diag.state.checking'))]
        : [icon(issues ? 'info' : 'check-circle', { class: 'icon-sm' }), h('span', t('diag.group.tally', { issues, total: checks.length }))]);
    }
    setOpen(false);
    groups.set(group, { update, setOpen });
    return el;
  }

  const capsBody = h('div.diag-groups', GROUPS.map(buildGroup));
  const capsSection = h('section.diag-section', { 'aria-labelledby': `${uid}-caps` }, [
    h('div.section-head', [h('div', [h('h2.h-section', { id: `${uid}-caps` }, t('diag.caps.title')), h('p.hint', t('diag.caps.lead'))]), expandAll]),
    capsBody,
  ]);

  function renderChecks() {
    for (const row of rows.values()) row.update();
    for (const group of groups.values()) group.update();
    // Until someone opens or closes a group themselves, the ones with something to look at are open.
    if (!groupsTouched && Object.keys(results).length === CHECKS.length) {
      for (const group of GROUPS) {
        const attention = CHECKS.some((check) => check.group === group && results[check.id] && results[check.id].state !== 'works');
        groups.get(group).setOpen(attention);
      }
    }
    renderExpandAll();
    renderSummary();
  }

  async function probe() {
    const run = probeRun += 1;
    probing = true;
    rerunButton.disabled = true;
    capsBody.setAttribute('aria-busy', 'true');
    const fresh = {};
    const env = await makeEnv();
    const finished = runChecks(CHECKS, env, {
      timeoutMs: opts.timeoutMs,
      onResult: (id, result) => { fresh[id] = result; },
    });
    // Answers normally arrive within a few milliseconds: wait a moment before showing "checking" so it never flashes.
    await Promise.race([finished, pause(300).catch(() => {})]);
    if (disposed || run !== probeRun) return;
    results = { ...fresh };
    renderChecks();
    await finished;
    if (disposed || run !== probeRun) return;
    results = { ...fresh };
    probing = false;
    rerunButton.disabled = false;
    capsBody.removeAttribute('aria-busy');
    renderChecks();
  }

  // ---- report ----------------------------------------------------------------------------------------------
  function currentReport() {
    const nav = /** @type {any} */ (typeof navigator === 'undefined' ? {} : navigator);
    const pair = langs();
    return buildReport({
      version: VERSION,
      demo: Boolean(app.demo),
      browser: {
        userAgent: nav.userAgent,
        brands: nav.userAgentData?.brands,
        platform: nav.userAgentData?.platform || nav.platform,
        mobile: nav.userAgentData?.mobile,
        languages: nav.languages,
        viewport: typeof innerWidth === 'number' ? { width: innerWidth, height: innerHeight, dpr: globalThis.devicePixelRatio } : null,
      },
      langs: { ...pair, ui: i18n.locale },
      results,
      route: route || null,
      speed,
      settings: reportSettings((path) => store.get(path)),
    });
  }

  /** @param {'text'|'json'} kind */
  async function copyReport(kind) {
    const report = currentReport();
    const text = kind === 'json' ? JSON.stringify(report, null, 2) : formatReportText(report, L);
    if (await copyText(text)) { app.toast(t('diag.copied'), { tone: 'ok' }); return; }
    // The clipboard said no: show the text so it can be selected by hand.
    const area = /** @type {HTMLTextAreaElement} */ (h('textarea.textarea.diag-report-text.mono', { readOnly: true, rows: 14, dir: 'ltr', 'aria-label': t('diag.copyFailed.title') }));
    area.value = text;
    app.openSheet({ title: t('diag.copyFailed.title'), body: h('div.stack', [h('p.muted', t('diag.copyFailed.hint')), area]), wide: true });
    setTimeout(() => { try { area.focus(); area.select(); } catch { /* the sheet closed */ } }, 50);
  }

  // ---- assemble and keep current ---------------------------------------------------------------------------
  container.classList.add('diag');
  mount(container, [summary, routeSection, speedSection, capsSection]);
  renderSummary();
  renderRoute();
  renderSpeed();

  const refreshRoute = debounce(() => { if (!disposed) loadRoute(); }, 150);
  const reprobe = debounce(() => { if (!disposed) probe(); }, 200);
  for (const path of ['engines', 'keys', 'privacy.localOnly', 'audio.speak']) {
    scope.add(store.subscribe(path, () => { refreshRoute(); if (!running) renderSpeedChrome(); }));
  }
  for (const path of ['langs.a', 'langs.b']) scope.add(store.subscribe(path, () => { refreshRoute(); reprobe(); }));
  if (typeof addEventListener === 'function') {
    const onNetwork = () => { reprobe(); refreshRoute(); if (!running) renderSpeedChrome(); };
    scope.on(globalThis, 'online', onNetwork);
    scope.on(globalThis, 'offline', onNetwork);
  }
  scope.add(() => { refreshRoute.cancel(); reprobe.cancel(); });

  loadRoute();
  await probe().catch((err) => { console.error('[diagnostics] the checks could not run', err); });
  void probing;

  return () => {
    disposed = true;
    running?.abort();
    running = null;
    scope.dispose();
  };
}
