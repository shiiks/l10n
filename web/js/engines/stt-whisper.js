/**
 * Whisper in the browser (transformers.js): speech-to-text on the device, no key, audio never leaves the page.
 *
 * The library and the model come from a CDN on first use (then from the browser's cache): the model is loaded once
 * per page however many callers ask (single flight), on WebGPU when there is a usable adapter and on WebAssembly
 * otherwise, with a second try on WebAssembly when WebGPU fails to start.
 *
 * Language: transformers.js 3.7.1 does not detect the spoken language — without one it assumes English. For 'auto'
 * this module does what Whisper itself does: one decoder step after <|startoftranscript|> and the most likely
 * language token (among `opts.candidates` when given). If that is not possible with the loaded library, the audio is
 * transcribed without a language and the language is guessed from the text (l10n/detect.js).
 *
 * Whisper invents text for silence and noise ("Thank you.", "[Music]") and can loop on a phrase; `cleanTranscript`
 * drops the first and collapses the second.
 *
 * Failures are AppErrors: `network` (the library or model could not be downloaded), `not-supported` (this device
 * cannot run the model), `unsupported-language`.
 */
import { AppError } from '../core/util.js';
import { LANGUAGES, getLang } from '../core/languages.js';
import { guessLanguage } from '../l10n/detect.js';

/** Pinned: the version v1 shipped with and was tested against. */
export const TRANSFORMERS_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.1';
/** Setting `engines.whisperModel` → model repository. */
export const WHISPER_MODELS = Object.freeze({
  tiny: 'Xenova/whisper-tiny',
  base: 'Xenova/whisper-base',
  small: 'Xenova/whisper-small',
});
export const DEFAULT_WHISPER_MODEL = 'base';

const SAMPLE_RATE = 16000;
/** Whisper's window: language detection looks at the first 30 s. */
const WINDOW_SAMPLES = 30 * SAMPLE_RATE;
/** Audio shorter than this cannot hold a word. */
const MIN_SAMPLES = SAMPLE_RATE / 10;
/** Below this RMS a chunk is background noise rather than a voice close to a microphone. */
const QUIET_RMS = 0.015;

/** Annotations instead of speech: "[Music]", "(applause)", "♪ ♪", "...". */
const NOT_SPEECH = /^[\s[(].*[\])]\s*$|^[\s\p{P}\p{S}]*$/u;
/** What Whisper "hears" in silence and noise. These are also things people say, so they are only dropped for quiet audio. */
const SILENCE_PHRASES = /^(thank you\.?|thanks for watching[.!]?|you|bye\.?|ご視聴ありがとうございました。?|謝謝觀看。?|谢谢观看。?)$/i;

/**
 * Undo a decoding loop: Whisper (the small models above all) can get stuck repeating a word or phrase until the token
 * limit ("7th, 7th, 7th, …" — seen with whisper-tiny on Hindi). A phrase said four or more times in a row is kept once.
 * Runs of digits are left alone ("100000000" is a number, not a loop).
 * @param {string} text
 * @returns {string}
 */
export function collapseRepeats(text) {
  return String(text ?? '').replace(/(.{2,60}?)(?:\s*\1){3,}/gsu, (run, unit) => (/\p{L}/u.test(unit) ? unit : run));
}

/**
 * Drop what Whisper makes up when there is no speech, and undo decoding loops.
 * @param {string} text
 * @param {{quiet?: boolean}} [opts]  quiet: the audio was near silence (default true: always drop the stock phrases, as v1 did)
 * @returns {string} the transcript, or '' when it is a hallucination
 */
export function cleanTranscript(text, opts = {}) {
  const value = collapseRepeats(String(text ?? '').trim()).trim();
  if (NOT_SPEECH.test(value)) return '';
  if (opts.quiet !== false && SILENCE_PHRASES.test(value)) return '';
  return value;
}

/** @param {Float32Array} samples */
function rms(samples) {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return samples.length ? Math.sqrt(sum / samples.length) : 0;
}

/** Whisper's code for an app language, or ''. @param {string} lang */
export function whisperCode(lang) {
  return (lang && lang !== 'auto' && getLang(lang)?.s?.wh) || '';
}

/**
 * App code for a language Whisper named.
 * @param {string} code          Whisper's code ('hi', 'zh', 'pt')
 * @param {string[]} [candidates]  app codes the caller expects; one of them wins when it maps to `code`
 * @param {string} [text]        the transcript, to tell apart app languages that share a Whisper code (zh-Hans / zh-Hant)
 * @returns {string}
 */
export function appCodeForWhisper(code, candidates, text) {
  const wanted = (candidates || []).filter((candidate) => whisperCode(candidate) === code);
  if (wanted.length === 1) return wanted[0];
  const pool = wanted.length ? wanted : LANGUAGES.filter((lang) => lang?.s?.wh === code).map((lang) => lang.code);
  if (pool.length > 1 && text) {
    const guess = guessLanguage(text, pool);
    if (guess?.lang) return guess.lang;
  }
  if (pool.includes(code)) return code;
  return pool[0] || code;
}

/** @returns {Promise<'webgpu'|'wasm'>} */
async function pickDevice() {
  // navigator.gpu can exist without a usable adapter (headless, blocked GPU).
  const gpu = typeof navigator !== 'undefined' ? /** @type {any} */ (navigator).gpu : null;
  if (!gpu) return 'wasm';
  try {
    return (await gpu.requestAdapter()) ? 'webgpu' : 'wasm';
  } catch {
    return 'wasm';
  }
}

/**
 * The spoken language, the way Whisper finds it: the most likely language token after <|startoftranscript|>.
 * @param {any} asr   a transformers.js automatic-speech-recognition pipeline
 * @param {any} lib   the transformers.js module (for Tensor)
 * @param {Float32Array} audio
 * @param {string[]} [allowed]  Whisper codes to choose from (default: all the model knows)
 * @returns {Promise<string|null>} Whisper's code, or null when this pipeline cannot tell
 */
export async function detectWhisperLanguage(asr, lib, audio, allowed) {
  const config = asr?.model?.generation_config;
  const langToId = config?.lang_to_id;
  const start = config?.decoder_start_token_id;
  if (!langToId || typeof start !== 'number' || typeof asr.processor !== 'function' || typeof lib?.Tensor !== 'function') return null;
  const { input_features: features } = await asr.processor(audio.length > WINDOW_SAMPLES ? audio.subarray(0, WINDOW_SAMPLES) : audio);
  const ids = new lib.Tensor('int64', BigInt64Array.from([BigInt(start)]), [1, 1]);
  const { logits } = await asr.model({ input_features: features, decoder_input_ids: ids });
  const scores = logits?.data;
  const vocab = logits?.dims?.at(-1);
  if (!scores || !vocab) return null;
  const offset = scores.length - vocab;            // the last (only) decoder position
  let best = null;
  let bestScore = -Infinity;
  for (const [token, id] of Object.entries(langToId)) {
    const code = token.replace(/^<\|/, '').replace(/\|>$/, '');
    if (allowed?.length && !allowed.includes(code)) continue;
    const score = scores[offset + Number(id)];
    if (score > bestScore) { bestScore = score; best = code; }
  }
  return best;
}

/**
 * @typedef {Object} WhisperConfig
 * @property {() => string} [model]   'tiny' | 'base' | 'small' (or a model repository id); read on every call
 * @property {(info: {engine: 'whisper', model: string, file?: string, loaded?: number, total?: number, progress?: number}) => void} [onProgress]
 *   download progress per file (progress 0..1); a call without `file` and progress 1 means the model is ready
 * @property {() => Promise<any>} [loadLibrary]   loads the transformers.js module (its pipeline and Tensor are used); default: the pinned CDN build
 * @property {() => Promise<'webgpu'|'wasm'>} [pickDevice]
 */

/**
 * @param {WhisperConfig} [config]
 * @returns {{
 *   transcribe: (audio: Float32Array, lang: string, opts?: {candidates?: string[]}) => Promise<{text: string, lang: string}>,
 *   preload: () => Promise<void>,
 *   readonly device: 'webgpu'|'wasm'|null,
 * }}
 */
export function createWhisper(config = {}) {
  const loadLibrary = config.loadLibrary || (() => import(/* @vite-ignore */ TRANSFORMERS_URL));
  const chooseDevice = config.pickDevice || pickDevice;
  /** @type {Map<string, Promise<{asr: any, lib: any, device: 'webgpu'|'wasm'}>>} model → its load, shared by concurrent callers */
  const loads = new Map();
  /** @type {'webgpu'|'wasm'|null} */
  let device = null;
  /** One inference at a time: an ONNX session cannot run two. */
  let queue = Promise.resolve();

  const modelId = () => {
    const choice = String(config.model?.() || '').trim() || DEFAULT_WHISPER_MODEL;
    return WHISPER_MODELS[choice] || (choice.includes('/') ? choice : WHISPER_MODELS[DEFAULT_WHISPER_MODEL]);
  };

  /** @param {string} model */
  function load(model) {
    const known = loads.get(model);
    if (known) return known;
    const data = { engine: 'whisper', model };
    const pending = (async () => {
      let lib;
      try {
        lib = await loadLibrary();
      } catch (err) {
        throw new AppError('network', `could not load the speech library: ${err?.message || err}`, data);
      }
      if (typeof lib?.pipeline !== 'function') throw new AppError('not-supported', 'the speech library has no pipeline()', data);
      const progress_callback = (p) => {
        if (!config.onProgress || !p) return;
        if (p.status === 'progress') {
          const fraction = Number(p.progress) / 100;
          config.onProgress({ engine: 'whisper', model, file: p.file, loaded: p.loaded, total: p.total, progress: Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0 });
        } else if (p.status === 'ready') {
          config.onProgress({ engine: 'whisper', model, progress: 1 });
        }
      };
      const want = await chooseDevice();
      const build = (on) => lib.pipeline('automatic-speech-recognition', model, { device: on, progress_callback });
      let asr;
      let used = want;
      try {
        try {
          asr = await build(want);
        } catch (err) {
          if (want === 'wasm') throw err;
          console.warn('[whisper] WebGPU failed, falling back to WASM', err);
          used = 'wasm';
          asr = await build('wasm');
        }
      } catch (err) {
        const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
        const fetchFailure = /fetch|network|load failed|ERR_|status code|Unauthorized|404/i.test(String(err?.message || err));
        throw new AppError(offline || fetchFailure ? 'network' : 'not-supported', `could not load the Whisper model: ${err?.message || err}`, data);
      }
      device = used;
      return { asr, lib, device: used };
    })();
    loads.set(model, pending);
    pending.catch(() => { if (loads.get(model) === pending) loads.delete(model); });   // allow a retry after a failed load
    return pending;
  }

  /** @template T @param {() => Promise<T>} job @returns {Promise<T>} */
  function inTurn(job) {
    const run = queue.then(job, job);
    queue = run.then(() => {}, () => {});
    return run;
  }

  return {
    get device() { return device; },

    /** Download and start the model now (Settings: "make available offline"). */
    async preload() {
      await load(modelId());
    },

    /**
     * @param {Float32Array} audio  16 kHz mono
     * @param {string} lang         app language code, or 'auto'
     * @param {{candidates?: string[]}} [opts]  for 'auto': the languages the caller expects (e.g. both sides of a conversation)
     */
    async transcribe(audio, lang, opts = {}) {
      const auto = !lang || lang === 'auto';
      const given = auto ? '' : whisperCode(lang);
      if (!auto && !given) throw new AppError('unsupported-language', `Whisper does not know ${lang}`, { engine: 'whisper', lang });
      if (!audio || audio.length < MIN_SAMPLES) return { text: '', lang: auto ? '' : lang };

      const { asr, lib } = await load(modelId());
      return inTurn(async () => {
        const candidates = Array.isArray(opts.candidates) ? opts.candidates.filter((code) => whisperCode(code)) : [];
        let language = given;
        if (auto) {
          if (candidates.length === 1) {
            language = whisperCode(candidates[0]);
          } else {
            try {
              language = (await detectWhisperLanguage(asr, lib, audio, candidates.map(whisperCode))) || '';
            } catch (err) {
              console.warn('[whisper] language detection failed', err);
            }
          }
        }
        const out = await asr(audio, { language: language || null, task: 'transcribe', chunk_length_s: 30 });
        const text = cleanTranscript(Array.isArray(out) ? out.map((part) => part?.text || '').join(' ') : out?.text, { quiet: rms(audio) < QUIET_RMS });
        if (!auto) return { text, lang };
        if (language) return { text, lang: appCodeForWhisper(language, candidates, text) };
        // The library could not tell: go by what the text looks like.
        const guess = text ? guessLanguage(text, candidates.length ? candidates : null) : null;
        return { text, lang: guess?.lang || '' };
      });
    },
  };
}

/** @typedef {import('./registry.js').EngineContext} EngineContext */

export const sttWhisper = {
  id: 'whisper',
  kind: /** @type {'stt'} */ ('stt'),
  where: /** @type {'device'} */ ('device'),
  modes: { transcribe: true, auto: true },
  supports: (lang) => lang === 'auto' || Boolean(whisperCode(lang)),
  available: () => typeof WebAssembly !== 'undefined',
  /** @param {EngineContext} ctx */
  create: (ctx) => createWhisper({
    model: () => ctx.store.get('engines.whisperModel'),
    onProgress: (info) => ctx.onProgress(info),
  }),
};

export const engines = [sttWhisper];
