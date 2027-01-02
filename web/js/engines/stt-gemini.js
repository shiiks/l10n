/**
 * Speech-to-text by Gemini: an audio chunk goes to generateContent as inline WAV and comes back as a transcript.
 * Slower and costlier than a speech recogniser, but it understands every language the app lists, mixed-language
 * speech included, and needs only the Gemini key the user may already have.
 *
 * `transcribe(float32Mono16k, lang | 'auto', { signal?, candidates? })` → `{ text, lang }`.
 * With 'auto' the model answers strict JSON `{"text": "...", "lang": "<BCP 47>"}`.
 * Failures are the AppErrors of llm.js.
 */
import { getLang } from '../core/languages.js';
import { encodeWavBase64 } from '../audio/capture.js';
import { callGemini, geminiModelFor } from './llm.js';
import { appLanguage, describeLanguage } from './mt-llm.js';
import { cleanTranscript } from './stt-whisper.js';

/** Audio shorter than this (at 16 kHz) cannot hold a word. */
const MIN_SAMPLES = 1600;
/** generateContent takes at most 20 MB per request; base64 WAV at 16 kHz is ~43 kB per second. Stay well inside. */
export const MAX_SAMPLES = 16000 * 300;

/** JSON Schema of the answer when the model also has to name the language. */
export const AUTO_TRANSCRIPT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    text: { type: 'string', description: 'the verbatim transcript; empty when there is no speech' },
    lang: { type: 'string', description: 'BCP 47 code of the language spoken, e.g. "hi", "en", "pt-BR"; empty when there is no speech' },
  },
  required: ['text', 'lang'],
});

/** Drop annotations ("[music]", "(silence)"); unlike Whisper, Gemini does not invent stock phrases for silence. @param {string} text */
const clean = (text) => cleanTranscript(text, { quiet: false });

const RULES = [
  'Write exactly what is said, in the script the language is normally written in. Do not translate, summarise, correct or answer it.',
  'Use ordinary punctuation. Leave out sounds that are not words (music, noise, laughter) and do not describe them.',
];

/**
 * @param {string} lang  app code or 'auto'
 * @param {string[]} [candidates]  for 'auto': the languages the caller expects
 * @returns {string}
 */
export function buildTranscribePrompt(lang, candidates) {
  if (lang && lang !== 'auto') {
    return [
      `Transcribe the ${describeLanguage(lang)} speech in this audio verbatim.`,
      ...RULES,
      'Reply with ONLY the transcript. If there is no speech, reply with nothing.',
    ].join('\n');
  }
  const expected = (candidates || []).filter(Boolean);
  return [
    'Transcribe the speech in this audio verbatim, in the language it is spoken in.',
    ...(expected.length ? [`The speaker is most likely using one of: ${expected.map(describeLanguage).join(', ')}.`] : []),
    ...RULES,
    'Reply with one JSON object and nothing else: {"text": "<the transcript>", "lang": "<BCP 47 code of the language spoken>"}. If there is no speech, both are empty strings.',
  ].join('\n');
}

/**
 * @typedef {Object} GeminiSttConfig
 * @property {() => string} apiKey   read on every call
 * @property {() => string} [model]  '' or missing = llm.js's default
 * @property {typeof fetch} [fetchImpl]
 * @property {number} [timeoutMs]  @property {number} [retries]  @property {number} [backoffMs]
 */

/**
 * @param {GeminiSttConfig} config
 * @returns {{transcribe: (audio: Float32Array, lang: string, opts?: {signal?: AbortSignal, candidates?: string[]}) => Promise<{text: string, lang: string, usage?: {input: number, output: number}}>}}
 */
export function createGeminiStt(config) {
  return {
    async transcribe(audio, lang, opts = {}) {
      const auto = !lang || lang === 'auto';
      if (!audio || audio.length < MIN_SAMPLES) return { text: '', lang: auto ? '' : lang };
      const samples = audio.length > MAX_SAMPLES ? audio.subarray(0, MAX_SAMPLES) : audio;
      const result = await callGemini({
        apiKey: config.apiKey(),
        model: config.model?.() || undefined,
        // Audio first, then the instruction (v1 order: the model attends to the request last).
        parts: [
          { inline_data: { mime_type: 'audio/wav', data: encodeWavBase64(samples) } },
          { text: buildTranscribePrompt(lang, opts.candidates) },
        ],
        json: auto ? AUTO_TRANSCRIPT_SCHEMA : undefined,
        // ~30 s of fast speech is well under 1000 tokens in any script; longer chunks get proportionally more.
        maxTokens: Math.min(8192, Math.max(1024, Math.ceil(samples.length / 16000) * 40)),
        signal: opts.signal,
        fetchImpl: config.fetchImpl,
        timeoutMs: config.timeoutMs,
        retries: config.retries,
        backoffMs: config.backoffMs,
      });
      if (!auto) return { text: clean(result.text), lang, usage: result.usage };

      const reply = result.json;
      if (reply && typeof reply === 'object' && typeof reply.text === 'string') {
        const text = clean(reply.text);
        return { text, lang: text ? appLanguage(reply.lang) || '' : '', usage: result.usage };
      }
      // The model ignored the format: what it wrote is still the transcript; the language stays unknown.
      return { text: clean(result.text), lang: '', usage: result.usage };
    },
  };
}

/** @typedef {import('./registry.js').EngineContext} EngineContext */

export const sttGemini = {
  id: 'gemini',
  kind: /** @type {'stt'} */ ('stt'),
  where: /** @type {'gemini'} */ ('gemini'),
  needs: ['gemini'],
  modes: { transcribe: true, auto: true },
  supports: (lang) => lang === 'auto' || Boolean(getLang(lang)),
  /** @param {EngineContext} ctx */
  create: (ctx) => createGeminiStt({
    apiKey: () => String(ctx.keys()?.gemini || '').trim(),
    model: () => geminiModelFor(ctx.store),
    get fetchImpl() { return ctx.fetchImpl; },
  }),
};

export const engines = [sttGemini];
