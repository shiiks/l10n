/**
 * Machine translation without a key: Google's public `translate_a/single` endpoint, with MyMemory as the fallback.
 *
 * One request returns three things the app uses: the translation, the detected source language and a romanization
 * (the script bridge), so `translate()` resolves to `{ text, detected, roman }`.
 *
 * Request (verified against the live endpoint, 2027-01-01):
 *
 *   POST https://translate.googleapis.com/translate_a/single?client=gtx&sl=<src|auto>&tl=<tgt>&dt=t&dt=rm
 *   Content-Type: application/x-www-form-urlencoded;charset=UTF-8        body: q=<text>
 *
 * POST keeps long or non-Latin text out of the URL (1800 Devanagari characters are ~14 kB percent-encoded) and is a
 * CORS "simple request", so browsers send it without a preflight; the endpoint answers `access-control-allow-origin: *`.
 *
 * Response — a positional JSON array:
 *
 *   data[0]   sentence entries, in order: [target, source, null, null, n, …]; target and source keep their trailing
 *             space or newline, so joining the targets rebuilds the text.
 *             When a non-Latin script is involved, ONE more entry follows them:
 *               [null, null, <romanization of the whole TARGET>, <romanization of the whole SOURCE>]
 *             index 2 is there when the target is non-Latin (en→hi: "railway station kitni door hai?"), index 3 when
 *             the source is (hi→en), both for hi→ta; the entry is absent for en→es.
 *   data[2]   the source language: the one asked for, or the detected one with sl=auto ("hi", "zh-CN", "iw"…)
 *   data[6]   detection confidence 0..1
 *   data[8]   [[languages], null, [confidences], [languages]] — candidates, not used
 *
 * The endpoint is unofficial and rate-limits by IP: it then answers `302 → google.com/sorry` (an HTML page without
 * CORS headers, so a browser reports a plain network failure). Anything that is not the array above counts as a
 * failure and the request goes to MyMemory (api.mymemory.translated.net), which returns text only — no romanization,
 * no detection — and allows ~500 bytes per request and a small daily allowance.
 */
import { AppError } from '../core/util.js';
import * as appLanguages from '../core/languages.js';

export const GOOGLE_URL = 'https://translate.googleapis.com/translate_a/single';
export const MYMEMORY_URL = 'https://api.mymemory.translated.net/get';
/** Longer input is split on sentence boundaries and sent piece by piece. */
export const MAX_CHARS = 1800;
/** MyMemory refuses queries above 500 bytes of UTF-8. */
export const MYMEMORY_MAX_BYTES = 450;

const DEFAULT_TIMEOUT_MS = 10000;
const CACHE_SIZE = 200;

/** App code → endpoint code, where they differ and the language registry is not there to say. */
const TO_GOOGLE = { 'zh-Hans': 'zh-CN', 'zh-Hant': 'zh-TW', zh: 'zh-CN', 'zh-HK': 'zh-TW', he: 'iw', fil: 'tl', jv: 'jw', nb: 'no', 'pt-BR': 'pt' };
/** Region-tagged codes the endpoint understands as they are. */
const GOOGLE_REGIONAL = new Set(['zh-CN', 'zh-TW', 'pt-PT', 'fr-CA']);
/** Endpoint code → app code, for detected languages. */
const FROM_GOOGLE = { 'zh-CN': 'zh-Hans', 'zh-TW': 'zh-Hant', iw: 'he', tl: 'fil', jw: 'jv', no: 'nb' };
/** App code → MyMemory code (RFC 3066), where they differ. */
const TO_MYMEMORY = { 'zh-Hans': 'zh-CN', 'zh-Hant': 'zh-TW', zh: 'zh-CN', fil: 'tl', nb: 'no' };
/** Languages written without spaces between sentences. */
const UNSPACED = /^(ja|zh|yue|th|lo|km|my)\b/;

/**
 * @typedef {Object} GoogleTranslation
 * @property {string} text            the translation
 * @property {string} [detected]      app code of the source language the service recognised (always set by Google)
 * @property {string} [roman]         romanization of `text`, when the target is not written in Latin script
 * @property {string} [sourceRoman]   romanization of the input, when the source is not written in Latin script
 * @property {number} [confidence]    detection confidence 0..1
 * @property {'google'|'mymemory'} engine   which service answered
 *
 * @typedef {Object} LanguageRegistry   the parts of web/js/core/languages.js this module reads
 * @property {(code: string) => ({code: string, s?: Record<string, string>}|null|undefined)} [getLang]
 * @property {(tag: string) => any} [resolveLang]
 * @property {{code: string, s?: Record<string, string>}[]} [LANGUAGES]
 */

/** @type {Promise<any>|null} */
let detectLoad = null;
function loadDetect() {
  detectLoad ||= import(new URL('../l10n/detect.js', import.meta.url).href).catch(() => null);
  return detectLoad;
}

/** @param {string} code  app code or 'auto' @param {LanguageRegistry|null} registry */
export function toGoogleCode(code, registry) {
  if (!code || code === 'auto') return 'auto';
  const known = registry?.getLang?.(code)?.s?.gt;
  if (known) return known;
  if (TO_GOOGLE[code]) return TO_GOOGLE[code];
  return GOOGLE_REGIONAL.has(code) ? code : code.split('-')[0];
}

/** @param {string} code  endpoint code @param {LanguageRegistry|null} registry @returns {string} app code */
export function fromGoogleCode(code, registry) {
  if (Array.isArray(registry?.LANGUAGES)) {
    const match = registry.LANGUAGES.find((lang) => lang?.s?.gt === code);
    if (match?.code) return match.code;
  }
  if (FROM_GOOGLE[code]) return FROM_GOOGLE[code];
  const resolved = registry?.resolveLang?.(code);
  return (typeof resolved === 'string' ? resolved : resolved?.code) || code;
}

/**
 * Read the endpoint's positional array (shape documented at the top of this file).
 * @param {any} data
 * @returns {{text: string, detected?: string, roman?: string, sourceRoman?: string, confidence?: number}}
 *   `detected` is the endpoint's own code
 * @throws {AppError} bad-response when `data` is not that array
 */
export function parseGoogleResponse(data) {
  if (!Array.isArray(data) || (data[0] !== null && !Array.isArray(data[0]))) {
    throw new AppError('bad-response', 'unexpected answer from the translation endpoint', { engine: 'google' });
  }
  let text = '';
  let roman;
  let sourceRoman;
  for (const entry of data[0] || []) {
    if (!Array.isArray(entry)) continue;
    if (typeof entry[0] === 'string') {
      text += entry[0];
    } else if (entry[0] === null && entry[1] === null) {
      if (typeof entry[2] === 'string' && entry[2]) roman = entry[2];
      if (typeof entry[3] === 'string' && entry[3]) sourceRoman = entry[3];
    }
  }
  const result = { text };
  if (typeof data[2] === 'string' && data[2]) result.detected = data[2];
  if (roman) result.roman = roman;
  if (sourceRoman) result.sourceRoman = sourceRoman;
  if (typeof data[6] === 'number') result.confidence = data[6];
  return result;
}

const utf8 = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
/** @param {string} text */
const byteLength = (text) => (utf8 ? utf8.encode(text).length : text.length * 3);

/**
 * @param {string} text @param {'sentence'|'word'} granularity @param {string} [lang]
 * @returns {string[]} segments that concatenate back to `text`
 */
function segments(text, granularity, lang) {
  if (typeof Intl !== 'undefined' && Intl.Segmenter) {
    for (const locale of [lang && lang !== 'auto' ? lang : undefined, undefined]) {
      try {
        return Array.from(new Intl.Segmenter(locale, { granularity }).segment(text), (part) => part.segment);
      } catch { /* not a locale the runtime knows: use its default rules */ }
    }
  }
  const pattern = granularity === 'sentence' ? /[^.!?。！？।॥\n]*[.!?。！？।॥\n]+\s*|[^.!?。！？।॥\n]+$/gu : /\s*\S+\s*/gu;
  return text.match(pattern) || [text];
}

/**
 * Split text into pieces no larger than `max`, at sentence boundaries where possible, else between words, else
 * between code points. The pieces concatenate back to the input exactly.
 * @param {string} text
 * @param {number} [max=1800]
 * @param {{lang?: string, measure?: (piece: string) => number}} [opts]  `measure` defaults to UTF-16 length
 * @returns {string[]}
 */
export function splitText(text, max = MAX_CHARS, opts = {}) {
  const measure = opts.measure || ((piece) => piece.length);
  if (measure(text) <= max) return text ? [text] : [];

  /** @type {string[]} */
  const pieces = [];
  let current = '';
  const add = (unit) => {
    if (current && measure(current + unit) > max) { pieces.push(current); current = ''; }
    current += unit;
  };
  for (const sentence of segments(text, 'sentence', opts.lang)) {
    if (measure(sentence) <= max) { add(sentence); continue; }
    for (const word of segments(sentence, 'word', opts.lang)) {
      if (measure(word) <= max) { add(word); continue; }
      for (const char of word) add(char);          // one "word" longer than the limit: a URL, unspaced text
    }
  }
  if (current) pieces.push(current);
  return pieces;
}

/** Decode the few HTML entities MyMemory leaves in its text. @param {string} text */
function decodeEntities(text) {
  return text
    .replace(/&#(\d+);/g, (_, digits) => String.fromCodePoint(Number(digits)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/**
 * fetch with a timeout; failures become AppErrors (`aborted`, `timeout`, `network`).
 * @param {typeof fetch} fetchImpl @param {string} url @param {RequestInit} init
 * @param {{signal?: AbortSignal, timeoutMs: number, data: Record<string, any>}} ctl
 * @returns {Promise<Response>}
 */
async function request(fetchImpl, url, init, { signal, timeoutMs, data }) {
  if (signal?.aborted) throw new AppError('aborted', 'aborted', data);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (signal?.aborted) throw new AppError('aborted', 'aborted', data);
    if (timedOut) throw new AppError('timeout', `no answer within ${timeoutMs} ms`, data);
    throw new AppError('network', String(err?.message || err), data);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** @param {Response} res @returns {Promise<any>} the JSON body, or undefined when it is not JSON */
async function readJson(res) {
  try { return JSON.parse(await res.text()); } catch { return undefined; }
}

/**
 * Translate piece by piece and stitch the answers together with the white space the input had between pieces.
 * @param {string[]} pieces
 * @param {string} tgt
 * @param {(piece: string) => Promise<{text: string, roman?: string, sourceRoman?: string, detected?: string, confidence?: number}>} translatePiece
 */
async function stitch(pieces, tgt, translatePiece) {
  let text = '';
  /** @type {string[]} */ const romans = [];
  /** @type {string[]} */ const sourceRomans = [];
  let translated = 0;
  let first = null;
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i];
    const core = piece.trim();
    if (!core) { text += piece; continue; }
    const lead = piece.slice(0, piece.indexOf(core));
    let tail = piece.slice(lead.length + core.length);
    const out = await translatePiece(core);
    first ||= out;
    translated++;
    if (i < pieces.length - 1) {
      // Sentences of an unspaced source (ja, zh, th) need a space in a spaced target, and the other way round.
      if (tail === '' && !UNSPACED.test(tgt)) tail = ' ';
      else if (tail === ' ' && UNSPACED.test(tgt)) tail = '';
    }
    text += lead + out.text.trim() + tail;
    if (out.roman) romans.push(out.roman.trim());
    if (out.sourceRoman) sourceRomans.push(out.sourceRoman.trim());
  }
  return {
    text,
    detected: first?.detected,
    confidence: first?.confidence,
    // A romanization with holes would mislead: all pieces or none.
    roman: romans.length === translated && translated ? romans.join(' ') : undefined,
    sourceRoman: sourceRomans.length === translated && translated ? sourceRomans.join(' ') : undefined,
  };
}

/**
 * @param {Object} [config]
 * @param {typeof fetch} [config.fetchImpl]
 * @param {boolean|(() => boolean)} [config.fallback=true]   use MyMemory when the Google endpoint fails (a function
 *   is asked on every call, so a setting can switch it)
 * @param {number} [config.timeoutMs=10000]    per request
 * @param {number} [config.maxChars=1800]
 * @param {LanguageRegistry|null} [config.languages]  language registry; default: the app's (core/languages.js)
 * @param {string} [config.googleUrl]  @param {string} [config.myMemoryUrl]   endpoint overrides (tests)
 * @returns {{id: 'google', translate: (text: string, src: string, tgt: string, opts?: {signal?: AbortSignal}) => Promise<GoogleTranslation>,
 *   supports: (lang: string) => boolean, readonly fallbackWhere: 'mymemory'|null}}
 *   fallbackWhere: the second service text may be sent to (for the privacy sheet), or null when the fallback is off
 */
export function createGoogleTranslator(config = {}) {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, maxChars = MAX_CHARS } = config;
  const useFallback = () => (typeof config.fallback === 'function' ? config.fallback() : config.fallback) !== false;
  const googleUrl = config.googleUrl || GOOGLE_URL;
  const myMemoryUrl = config.myMemoryUrl || MYMEMORY_URL;
  const fetcher = () => config.fetchImpl || globalThis.fetch;
  /** @type {Map<string, GoogleTranslation>} recent answers, least recently used first */
  const cache = new Map();

  /** @param {string} text @param {string} sl @param {string} tl @param {string} src @param {string} tgt @param {LanguageRegistry|null} registry @param {AbortSignal} [signal] */
  async function viaGoogle(text, sl, tl, src, tgt, registry, signal) {
    const data = { engine: 'google' };
    const url = `${googleUrl}?client=gtx&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&dt=t&dt=rm`;
    const out = await stitch(splitText(text, maxChars, { lang: src }), tgt, async (piece) => {
      const res = await request(fetcher(), url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: `q=${encodeURIComponent(piece)}`,
      }, { signal, timeoutMs, data });
      if (!res.ok) {
        const code = res.status === 429 ? 'quota' : res.status >= 500 ? 'provider-error' : 'bad-request';
        throw new AppError(code, `translation endpoint answered ${res.status}`, { ...data, status: res.status });
      }
      return parseGoogleResponse(await readJson(res));
    });
    /** @type {GoogleTranslation} */
    const result = { text: out.text, engine: 'google' };
    // With an explicit source the endpoint only echoes it back; with sl=auto this is what it recognised.
    if (src !== 'auto') result.detected = src;
    else if (out.detected) result.detected = fromGoogleCode(out.detected, registry);
    if (out.roman) result.roman = out.roman;
    if (out.sourceRoman) result.sourceRoman = out.sourceRoman;
    if (typeof out.confidence === 'number') result.confidence = out.confidence;
    return result;
  }

  /** @param {string} text @param {string} src @param {string} tgt @param {AbortSignal} [signal] */
  async function viaMyMemory(text, src, tgt, signal) {
    const data = { engine: 'google', via: 'mymemory' };
    let from = src;
    if (from === 'auto') {
      // MyMemory needs a source language; guess it on the device before asking the service to.
      const detect = await loadDetect();
      let guess = null;
      try { guess = detect?.guessLanguage?.(text) || null; } catch { /* no guess */ }
      from = guess?.lang || 'Autodetect';
    }
    const pair = `${TO_MYMEMORY[from] || from}|${TO_MYMEMORY[tgt] || tgt}`;
    const pieces = splitText(text, MYMEMORY_MAX_BYTES, { lang: src, measure: byteLength });
    const out = await stitch(pieces, tgt, async (piece) => {
      const url = `${myMemoryUrl}?q=${encodeURIComponent(piece)}&langpair=${encodeURIComponent(pair)}`;
      const res = await request(fetcher(), url, { method: 'GET' }, { signal, timeoutMs, data });
      const body = await readJson(res);
      const status = Number(body?.responseStatus) || res.status;
      const answer = body?.responseData?.translatedText;
      const details = `${typeof body?.responseDetails === 'string' ? body.responseDetails : ''} ${typeof answer === 'string' ? answer : ''}`;
      if (res.status === 429 || status === 429 || /MYMEMORY WARNING/i.test(details)) {
        throw new AppError('quota', 'MyMemory daily allowance used up', { ...data, status: 429 });
      }
      if (/INVALID (SOURCE |TARGET )?LANGUAGE|IS AN INVALID/i.test(details)) {
        throw new AppError('unsupported-language', 'MyMemory does not know this language pair', { ...data, lang: tgt, status });
      }
      if (!res.ok || status !== 200 || typeof answer !== 'string') {
        throw new AppError(res.status >= 500 ? 'provider-error' : 'bad-response', `MyMemory answered ${status}`, { ...data, status });
      }
      return { text: decodeEntities(answer) };
    });
    /** @type {GoogleTranslation} */
    const result = { text: out.text, engine: 'mymemory' };
    if (src !== 'auto') result.detected = src;
    return result;
  }

  return {
    id: 'google',
    supports: () => true,
    get fallbackWhere() { return useFallback() ? /** @type {'mymemory'} */ ('mymemory') : null; },

    /**
     * @param {string} text
     * @param {string} src   app language code, or 'auto' to detect
     * @param {string} tgt   app language code
     * @param {{signal?: AbortSignal}} [opts]   glossary/formality/context do not apply to this engine
     * @returns {Promise<GoogleTranslation>}
     */
    async translate(text, src, tgt, opts = {}) {
      const input = String(text ?? '');
      if (!input.trim()) return { text: '', engine: 'google' };
      if (src !== 'auto' && src === tgt) return { text: input, detected: src, engine: 'google' };

      const registry = config.languages === undefined ? appLanguages : config.languages;
      const sl = toGoogleCode(src, registry);
      const tl = toGoogleCode(tgt, registry);
      const key = `${sl}\u0000${tl}\u0000${input}`;
      const hit = cache.get(key);
      if (hit) {
        cache.delete(key);
        cache.set(key, hit);
        return { ...hit };
      }

      let result;
      try {
        result = await viaGoogle(input, sl, tl, src, tgt, registry, opts.signal);
      } catch (primary) {
        if (!useFallback() || primary?.code === 'aborted') throw primary;
        try {
          result = await viaMyMemory(input, src, tgt, opts.signal);
        } catch (secondary) {
          // Say what the fallback learned when it got an answer (quota, unknown language); else why Google failed.
          throw secondary?.code && !['network', 'timeout', 'bad-response'].includes(secondary.code) ? secondary : primary;
        }
      }
      if (result.engine === 'google') {
        // Fallback answers are not remembered: they lack romanization and detection, and Google may be back next time.
        cache.set(key, result);
        if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value);
      }
      return { ...result };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Engine descriptor
// ---------------------------------------------------------------------------------------------

/** The endpoint's code for an app language, or '' when the language registry lists none. @param {string} lang */
const googleCode = (lang) => (lang && lang !== 'auto' && appLanguages.getLang(lang)?.s?.gt) || '';

/**
 * The keyless default translator. Text goes to Google; when that endpoint fails it goes to MyMemory instead, unless
 * the setting `engines.mtFallback` is false (undefined counts as on).
 */
export const mtGoogle = {
  id: 'google',
  kind: /** @type {'mt'} */ ('mt'),
  where: /** @type {'google'} */ ('google'),
  supports: (src, tgt) => (src === 'auto' || Boolean(googleCode(src))) && (tgt === undefined || Boolean(googleCode(tgt))),
  /** The second service a text may go to when the first does not answer (shown in the privacy panel). */
  alsoWhere: (/** @type {{get: (path: string) => any}} */ store) => (store.get('engines.mtFallback') === false ? null : /** @type {'mymemory'} */ ('mymemory')),
  /** @param {import('./registry.js').EngineContext} ctx */
  create: (ctx) => createGoogleTranslator({
    get fetchImpl() { return ctx.fetchImpl; },
    fallback: () => ctx.store.get('engines.mtFallback') !== false,
    languages: appLanguages,
  }),
};

export const engines = [mtGoogle];
