/**
 * Bhashini — India's national language platform (MeitY): speech recognition (IndicConformer), translation
 * (IndicTrans2) and speech synthesis for the scheduled Indian languages and English, free with a ULCA account.
 *
 * Two steps, both callable straight from a browser:
 *
 *   1. config    POST <configUrl>   headers userID + ulcaApiKey
 *                body { pipelineTasks: [{ taskType, config: { language } }], pipelineRequestConfig: { pipelineId } }
 *                → { pipelineResponseConfig: [{ taskType, config: [{ serviceId, language, … }] }],
 *                    pipelineInferenceAPIEndPoint: { callbackUrl, inferenceApiKey: { name, value } } }
 *   2. compute   POST <callbackUrl>   header <inferenceApiKey.name>: <value>
 *                body { pipelineTasks: [{ taskType, config: { language, serviceId, … } }], inputData }
 *                → { pipelineResponse: [{ taskType, output: [{ source, target }] | audio: [{ audioContent }] }] }
 *
 * The config answer (service ids, endpoint and its key) is cached per task and language pair; when the endpoint
 * later refuses its key (401/403: it expired) the entry is dropped and the call is repeated once with a fresh one.
 *
 * Credentials (userID + ulcaApiKey) come from bhashini.gov.in → ULCA → My Profile; in the app they are
 * `keys.bhashiniUser` and `keys.bhashiniKey`.
 *
 * Failures are AppErrors: key-missing, key-invalid, unsupported-language, quota, provider-error, bad-request,
 * bad-response, network, timeout, aborted — `error.data` carries `{ engine: 'bhashini', task, lang?, status? }`.
 */
import { AppError } from '../core/util.js';
import { LANGUAGES, getLang } from '../core/languages.js';
import { guessLanguage } from '../l10n/detect.js';
import { base64ToBytes, encodeWavBase64 } from '../audio/capture.js';

export const BHASHINI_CONFIG_URL = 'https://meity-auth.ulcacontrib.org/ulca/apis/v0/model/getModelsPipeline';
/** MeitY's public pipeline. */
export const BHASHINI_PIPELINE_ID = '64392f96daac500b55c543cd';
/** Sample rate asked of the synthesizer. */
export const BHASHINI_TTS_RATE = 22050;

const CONFIG_TIMEOUT_MS = 15000;
const COMPUTE_TIMEOUT_MS = 30000;
/** Audio shorter than this (at 16 kHz) cannot hold a word. */
const MIN_SAMPLES = 1600;

/**
 * Bhashini's code for an app language, or '' when the platform does not serve it.
 * @param {string} lang  app language code
 * @returns {string}
 */
export function bhashiniCode(lang) {
  return (lang && lang !== 'auto' && getLang(lang)?.s?.bh) || '';
}

/** @returns {string[]} app codes of the languages Bhashini serves */
export function bhashiniLanguages() {
  return LANGUAGES.filter((lang) => lang?.s?.bh).map((lang) => lang.code);
}

/**
 * @typedef {Object} BhashiniPipeline   one cached config answer
 * @property {string} url                     inference endpoint
 * @property {string} authName                header that carries the inference key
 * @property {string} authValue
 * @property {Record<string, string>} serviceIds   taskType → serviceId
 *
 * @typedef {Object} BhashiniClient
 * @property {(audio: Float32Array, lang: string, opts?: {signal?: AbortSignal}) => Promise<string>} transcribe
 *   16 kHz mono samples → transcript ('' when nothing was recognised)
 * @property {(text: string, src: string, tgt: string, opts?: {signal?: AbortSignal}) => Promise<string>} translate
 * @property {(text: string, lang: string, opts?: {gender?: 'female'|'male', signal?: AbortSignal}) => Promise<Uint8Array>} synthesize
 *   → a WAV file
 * @property {(lang: string, tgt?: string) => boolean} supports
 * @property {() => void} reset   forget the cached pipelines
 */

/**
 * @param {Object} config
 * @param {string} config.userID
 * @param {string} config.ulcaApiKey
 * @param {typeof fetch} [config.fetchImpl]
 * @param {string} [config.configUrl]    config endpoint override (tests, a proxy)
 * @param {string} [config.pipelineId]
 * @param {number} [config.timeoutMs]    per compute request (config requests: half of it, at most 15 s)
 * @returns {BhashiniClient}
 */
export function createBhashini(config) {
  const userID = String(config?.userID || '').trim();
  const ulcaApiKey = String(config?.ulcaApiKey || '').trim();
  const configUrl = config?.configUrl || BHASHINI_CONFIG_URL;
  const pipelineId = config?.pipelineId || BHASHINI_PIPELINE_ID;
  const computeTimeout = config?.timeoutMs || COMPUTE_TIMEOUT_MS;
  const configTimeout = Math.min(CONFIG_TIMEOUT_MS, computeTimeout);
  const fetcher = () => config?.fetchImpl || globalThis.fetch;
  /** @type {Map<string, Promise<BhashiniPipeline>>} task signature → config answer, shared by concurrent callers */
  const pipelines = new Map();

  /**
   * POST JSON and return the parsed answer.
   * @param {string} url @param {Record<string, string>} headers @param {any} body
   * @param {{task: string, step: 'config'|'compute', timeoutMs: number, signal?: AbortSignal, data: Record<string, any>}} ctl
   */
  async function post(url, headers, body, { step, timeoutMs, signal, data }) {
    if (signal?.aborted) throw new AppError('aborted', 'aborted', data);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    let res;
    let raw = '';
    try {
      res = await fetcher()(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      raw = await res.text();
    } catch (err) {
      if (signal?.aborted) throw new AppError('aborted', 'aborted', data);
      if (timedOut) throw new AppError('timeout', `no answer within ${timeoutMs} ms`, data);
      throw new AppError('network', String(err?.message || err), data);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
    if (!res.ok) {
      const status = res.status;
      const code = status === 401 || status === 403 ? 'key-invalid'
        : status === 429 ? 'quota'
          : status === 408 || status === 504 ? 'timeout'
            : status >= 500 ? 'provider-error' : 'bad-request';
      throw new AppError(code, `Bhashini ${step} call answered ${status}`, { ...data, status, step });
    }
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* reported below */ }
    throw new AppError('bad-response', `Bhashini ${step} answer is not JSON`, { ...data, step });
  }

  /**
   * Service id and inference endpoint for one task (cached; a failed lookup is not remembered).
   * @param {string} taskType @param {Record<string, string>} language @param {Record<string, any>} data
   * @param {AbortSignal} [signal]
   * @returns {Promise<BhashiniPipeline>}
   */
  function getPipeline(taskType, language, data, signal) {
    const key = JSON.stringify([taskType, language]);
    const cached = pipelines.get(key);
    if (cached) return cached;
    const load = (async () => {
      if (!userID || !ulcaApiKey) {
        throw new AppError('key-missing', 'Bhashini credentials missing', { ...data, needs: ['bhashini'] });
      }
      const answer = await post(configUrl, { userID, ulcaApiKey }, {
        pipelineTasks: [{ taskType, config: { language } }],
        pipelineRequestConfig: { pipelineId },
      }, { task: taskType, step: 'config', timeoutMs: configTimeout, signal, data });
      const endpoint = answer.pipelineInferenceAPIEndPoint;
      if (typeof endpoint?.callbackUrl !== 'string' || !endpoint.callbackUrl) {
        throw new AppError('bad-response', 'Bhashini config answer has no inference endpoint', { ...data, step: 'config' });
      }
      /** @type {Record<string, string>} */
      const serviceIds = {};
      for (const task of Array.isArray(answer.pipelineResponseConfig) ? answer.pipelineResponseConfig : []) {
        const options = Array.isArray(task?.config) ? task.config : [];
        // The pipeline may list several services; prefer the one for exactly this language pair.
        const match = options.find((option) => option?.language?.sourceLanguage === language.sourceLanguage
          && (!language.targetLanguage || option.language.targetLanguage === language.targetLanguage)) || options[0];
        if (typeof match?.serviceId === 'string' && match.serviceId) serviceIds[task.taskType] = match.serviceId;
      }
      if (!serviceIds[taskType]) {
        // The platform knows the account but has no model for this language (pair).
        throw new AppError('unsupported-language', `Bhashini has no ${taskType} service for this language`, data);
      }
      return {
        url: endpoint.callbackUrl,
        authName: endpoint.inferenceApiKey?.name || 'Authorization',
        authValue: endpoint.inferenceApiKey?.value || '',
        serviceIds,
      };
    })();
    pipelines.set(key, load);
    load.catch(() => { if (pipelines.get(key) === load) pipelines.delete(key); });
    return load;
  }

  /**
   * Run one task and return its entry of the answer.
   * @param {string} taskType @param {Record<string, string>} language
   * @param {Record<string, any>} taskConfig  task settings besides language and serviceId
   * @param {Record<string, any>} inputData
   * @param {{signal?: AbortSignal, lang: string}} ctl
   * @returns {Promise<any>}
   */
  async function run(taskType, language, taskConfig, inputData, { signal, lang }) {
    const data = { engine: 'bhashini', task: taskType, lang };
    const key = JSON.stringify([taskType, language]);
    for (let attempt = 0; ; attempt++) {
      const pending = getPipeline(taskType, language, data, signal);
      const pipeline = await pending;
      try {
        const answer = await post(pipeline.url, { [pipeline.authName]: pipeline.authValue }, {
          pipelineTasks: [{ taskType, config: { language, serviceId: pipeline.serviceIds[taskType], ...taskConfig } }],
          inputData,
        }, { task: taskType, step: 'compute', timeoutMs: computeTimeout, signal, data });
        const entries = Array.isArray(answer.pipelineResponse) ? answer.pipelineResponse : [];
        return entries.find((entry) => entry?.taskType === taskType) || null;
      } catch (err) {
        // The inference key of a cached config answer has expired: fetch a new one, once.
        if (err?.code !== 'key-invalid' || attempt > 0) throw err;
        if (pipelines.get(key) === pending) pipelines.delete(key);
      }
    }
  }

  /** @param {string} lang @param {string} task @returns {string} Bhashini's code */
  function codeFor(lang, task) {
    const code = bhashiniCode(lang);
    if (!code) throw new AppError('unsupported-language', `Bhashini has no ${task} model for ${lang}`, { engine: 'bhashini', task, lang });
    return code;
  }

  return {
    supports: (lang, tgt) => Boolean(bhashiniCode(lang)) && (tgt === undefined || Boolean(bhashiniCode(tgt))),
    reset: () => pipelines.clear(),

    async transcribe(audio, lang, opts = {}) {
      const language = { sourceLanguage: codeFor(lang, 'asr') };
      if (!audio || audio.length < MIN_SAMPLES) return '';
      const entry = await run('asr', language, { audioFormat: 'wav', samplingRate: 16000 },
        { audio: [{ audioContent: encodeWavBase64(audio) }] }, { signal: opts.signal, lang });
      const text = entry?.output?.[0]?.source;
      return typeof text === 'string' ? text.trim() : '';
    },

    async translate(text, src, tgt, opts = {}) {
      const language = { sourceLanguage: codeFor(src, 'translation'), targetLanguage: codeFor(tgt, 'translation') };
      const input = String(text ?? '');
      if (!input.trim()) return '';
      if (language.sourceLanguage === language.targetLanguage) return input;
      const entry = await run('translation', language, {}, { input: [{ source: input }] }, { signal: opts.signal, lang: tgt });
      const target = entry?.output?.[0]?.target;
      if (typeof target !== 'string') {
        throw new AppError('bad-response', 'Bhashini returned no translation', { engine: 'bhashini', task: 'translation', lang: tgt });
      }
      return target.trim();
    },

    async synthesize(text, lang, opts = {}) {
      const language = { sourceLanguage: codeFor(lang, 'tts') };
      const input = String(text ?? '').trim();
      const data = { engine: 'bhashini', task: 'tts', lang };
      if (!input) throw new AppError('bad-request', 'nothing to speak', data);
      const gender = opts.gender === 'male' ? 'male' : 'female';
      const entry = await run('tts', language, { gender, samplingRate: BHASHINI_TTS_RATE },
        { input: [{ source: input }] }, { signal: opts.signal, lang });
      const audio = entry?.audio?.[0]?.audioContent;
      if (typeof audio !== 'string' || !audio) throw new AppError('bad-response', 'Bhashini returned no audio', data);
      try {
        return base64ToBytes(audio);
      } catch {
        throw new AppError('bad-response', 'Bhashini returned audio that is not base64', data);
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Engine descriptors
// ---------------------------------------------------------------------------------------------

/** @typedef {import('./registry.js').EngineContext} EngineContext */

/** @type {WeakMap<object, {userID: string, ulcaApiKey: string, client: BhashiniClient}>} one client per settings store */
const clients = new WeakMap();

/**
 * The client for the credentials currently in the settings (rebuilt when they change, so its cache never outlives them).
 * @param {EngineContext} ctx
 * @returns {BhashiniClient}
 */
function clientFor(ctx) {
  const keys = ctx.keys() || {};
  const userID = String(keys.bhashiniUser || '').trim();
  const ulcaApiKey = String(keys.bhashiniKey || '').trim();
  const known = clients.get(ctx.store);
  if (known && known.userID === userID && known.ulcaApiKey === ulcaApiKey) return known.client;
  const client = createBhashini({
    userID,
    ulcaApiKey,
    fetchImpl: /** @type {typeof fetch} */ ((input, init) => (ctx.fetchImpl || globalThis.fetch)(input, init)),
  });
  clients.set(ctx.store, { userID, ulcaApiKey, client });
  return client;
}

/** @typedef {(bytes: Uint8Array, opts: {context?: AudioContext|null, destination?: AudioNode, signal?: AbortSignal, rate?: number}) => Promise<void>} AudioPlayer */

/** @type {Promise<AudioPlayer>|null} the shared audio player (tts-audio.js), loaded on first use: it needs Web Audio */
let playerLoad = null;

/**
 * Use another audio player than tts-audio.js (tests; hosts with their own audio output). Null restores the default.
 * @param {AudioPlayer|null} playAudio
 */
export function useAudioPlayer(playAudio) {
  playerLoad = playAudio ? Promise.resolve(playAudio) : null;
}

/** @returns {Promise<AudioPlayer>} */
function loadPlayer() {
  playerLoad ||= import('./tts-audio.js').then((mod) => mod.playAudio, (err) => {
    playerLoad = null;
    throw new AppError('not-supported', `audio playback is unavailable: ${err?.message || err}`, { engine: 'bhashini', task: 'tts' });
  });
  return playerLoad;
}

/** @param {any} err */
const isAbort = (err) => err?.code === 'aborted' || err?.name === 'AbortError';

/** Speech-to-text on audio chunks (no language detection: the language must be given). */
export const sttBhashini = {
  id: 'bhashini',
  kind: /** @type {'stt'} */ ('stt'),
  where: /** @type {'bhashini'} */ ('bhashini'),
  needs: ['bhashini'],
  modes: { transcribe: true },
  supports: (lang) => Boolean(bhashiniCode(lang)),
  /** @param {EngineContext} ctx */
  create: (ctx) => ({
    /**
     * @param {Float32Array} audio  16 kHz mono
     * @param {string} lang
     * @param {{signal?: AbortSignal}} [opts]
     * @returns {Promise<{text: string, lang: string}>}
     */
    async transcribe(audio, lang, opts = {}) {
      return { text: await clientFor(ctx).transcribe(audio, lang, opts), lang };
    },
  }),
};

/** Translation between English and the Indian languages, and between Indian languages. */
export const mtBhashini = {
  id: 'bhashini',
  kind: /** @type {'mt'} */ ('mt'),
  where: /** @type {'bhashini'} */ ('bhashini'),
  needs: ['bhashini'],
  // 'auto' is resolved on the device (by script and function words) before the text is sent.
  supports: (src, tgt) => (src === 'auto' || Boolean(bhashiniCode(src))) && (tgt === undefined || Boolean(bhashiniCode(tgt))),
  /** @param {EngineContext} ctx */
  create: (ctx) => ({
    /**
     * @param {string} text
     * @param {string} src  app language code, or 'auto'
     * @param {string} tgt
     * @param {{signal?: AbortSignal}} [opts]   glossary/formality/context do not apply to this engine
     * @returns {Promise<{text: string, detected?: string}>}
     */
    async translate(text, src, tgt, opts = {}) {
      const input = String(text ?? '');
      if (!input.trim()) return { text: '' };
      let from = src;
      if (from === 'auto') {
        from = guessLanguage(input, bhashiniLanguages())?.lang || '';
        if (!from) throw new AppError('unsupported-language', 'the language of this text is not one Bhashini serves', { engine: 'bhashini', task: 'translation', lang: 'auto' });
      }
      return { text: await clientFor(ctx).translate(input, from, tgt, { signal: opts.signal }), detected: from };
    },
  }),
};

/** Speech synthesis, rendered through Web Audio so it can be routed (split-ear, a chosen output device). */
export const ttsBhashini = {
  id: 'bhashini',
  kind: /** @type {'tts'} */ ('tts'),
  where: /** @type {'bhashini'} */ ('bhashini'),
  needs: ['bhashini'],
  routable: true,
  supports: (lang) => Boolean(bhashiniCode(lang)),
  /** @param {EngineContext} ctx */
  create: (ctx) => {
    /** @type {Set<AbortController>} utterances being fetched or played */
    const active = new Set();
    return {
      /**
       * Resolves when the utterance has been played, or was cancelled.
       * @param {string} text
       * @param {string} lang
       * @param {{rate?: number, voice?: string, destination?: AudioNode, signal?: AbortSignal}} [opts]
       *   voice: 'female' (default) or 'male'
       * @returns {Promise<void>}
       */
      async speak(text, lang, opts = {}) {
        if (!String(text ?? '').trim()) return;
        const controller = new AbortController();
        const onAbort = () => controller.abort();
        if (opts.signal?.aborted) return;
        opts.signal?.addEventListener('abort', onAbort, { once: true });
        active.add(controller);
        try {
          const voice = opts.voice || ctx.store.get('audio.voices')?.[lang];
          const bytes = await clientFor(ctx).synthesize(text, lang, { gender: voice === 'male' ? 'male' : 'female', signal: controller.signal });
          const playAudio = await loadPlayer();
          if (controller.signal.aborted) return;
          // The platform has no speaking-rate setting: the rate is applied on playback (tts-audio.js resamples).
          await playAudio(bytes, { context: ctx.audioContext() || undefined, destination: opts.destination, signal: controller.signal, rate: opts.rate });
        } catch (err) {
          if (controller.signal.aborted && isAbort(err)) return;   // cancelled: not a failure
          throw err;
        } finally {
          active.delete(controller);
          opts.signal?.removeEventListener('abort', onAbort);
        }
      },
      /** Stop everything this engine is saying or about to say. */
      cancel() {
        for (const controller of active) controller.abort();
      },
    };
  },
};

export const engines = [sttBhashini, mtBhashini, ttsBhashini];
