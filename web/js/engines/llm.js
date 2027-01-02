/**
 * LLM transport — Claude (Anthropic Messages API) and Gemini (generateContent), called straight from the browser with
 * the user's own keys. Everything the app asks an LLM (translation, transcription of a chunk, interpreter's notes,
 * back-translation) goes through `callClaude` / `callGemini`, so request shapes, model-specific tuning, retries and
 * error mapping live in one place.
 *
 * Failures are `AppError`s with machine codes (the UI localises them):
 *
 *   key-missing        no API key was given
 *   key-invalid        the provider rejected the key (401, 403, Gemini's 400 API_KEY_INVALID)
 *   quota              rate or spend limit (429, 402); `data.retryAfterMs` when the provider says when to retry
 *   overloaded         the provider is overloaded (503, Anthropic's 529)
 *   account-restricted the project cannot use the API as it is (Gemini 400 FAILED_PRECONDITION: billing, region)
 *   model-not-found    404: the configured model id does not exist for this key
 *   too-large          413: the request is too big
 *   bad-request        any other 4xx — a bug in the request or a parameter this model does not accept
 *   provider-error     any other 5xx
 *   timeout            no answer in time (client-side, or 408/504)
 *   network            the request never got an answer (offline, DNS, CORS, blocked)
 *   aborted            the caller's AbortSignal fired
 *   refused            the model or a safety filter declined to answer
 *   bad-response       a 2xx answer without usable content
 *
 * `error.data` always carries `{ provider: 'anthropic'|'gemini', engine: 'claude'|'gemini', model }` and, for HTTP
 * failures, `{ status, type }` (the provider's own error type). `error.message` is the provider's English text, for
 * logs only.
 */
import { AppError } from '../core/util.js';

export const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
export const ANTHROPIC_VERSION = '2023-06-01';
export const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

/** Claude model for translation. Settings override: `engines.claudeModel`. */
export const CLAUDE_MODEL = 'claude-sonnet-5';
/** Claude model for small, fast side tasks (notes, language checks). */
export const CLAUDE_FAST_MODEL = 'claude-haiku-4-5-20251001';
/**
 * Gemini model for translation and chunk transcription. Verified against ai.google.dev on 2027-01-01: the fastest,
 * lowest-cost general model, recommended by Google for translation and latency-sensitive work; accepts audio input;
 * thinking is near-off by default. Settings override: `engines.geminiModel`.
 */
export const GEMINI_MODEL = 'gemini-3.5-flash-lite';
/** A stronger Gemini model for users who prefer quality over latency (set it as `engines.geminiModel`). */
export const GEMINI_QUALITY_MODEL = 'gemini-helium';

const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_RETRIES = 2;
const DEFAULT_BACKOFF_MS = 400;
/** A provider-requested wait longer than this is not worth holding a live conversation for: fail with `quota`. */
const MAX_RETRY_WAIT_MS = 5000;

/** The model ids in effect for a settings store. @param {{get: (path: string) => any}|null|undefined} store */
export const claudeModelFor = (store) => String(store?.get('engines.claudeModel') || '').trim() || CLAUDE_MODEL;
/** @param {{get: (path: string) => any}|null|undefined} store */
export const geminiModelFor = (store) => String(store?.get('engines.geminiModel') || '').trim() || GEMINI_MODEL;

/**
 * @typedef {Object} LlmUsage
 * @property {number} input    prompt tokens
 * @property {number} output   generated tokens (including thinking tokens where the provider bills them as output)
 *
 * @typedef {Object} LlmResult
 * @property {string} text         the model's text, trimmed
 * @property {string} stopReason   the provider's stop reason ('end_turn', 'max_tokens', 'STOP', 'MAX_TOKENS', …)
 * @property {boolean} truncated   the output hit the token limit
 * @property {LlmUsage} usage
 * @property {string} model
 * @property {any} [json]          callGemini with `json`: the parsed reply, or undefined when it was not valid JSON
 *
 * @typedef {Object} LlmCallOptions   shared by callClaude and callGemini
 * @property {string} apiKey
 * @property {string} [model]
 * @property {string} [system]        system prompt
 * @property {number} [maxTokens]     cap on generated tokens
 * @property {boolean} [fast=true]    favour latency: switch the model's thinking off, or to its lowest setting
 * @property {AbortSignal} [signal]
 * @property {typeof fetch} [fetchImpl]
 * @property {number} [timeoutMs=30000]   per attempt
 * @property {number} [retries=2]     extra attempts after an overload, a network failure or a short rate-limit wait
 * @property {number} [backoffMs=400] first retry delay; doubles each time
 * @property {string} [url]           endpoint override (a proxy, a test server)
 */

// ---------------------------------------------------------------------------------------------
// Model-specific tuning
// ---------------------------------------------------------------------------------------------

/**
 * Request fields that make a Claude model answer as fast as it can. Each family takes a different switch; sending
 * the wrong one is a 400, so unknown models get none.
 * @param {string} model
 * @returns {Record<string, any>|null}
 */
export function claudeFastTuning(model) {
  if (/^claude-sonnet-5-5\b/.test(model)) return { thinking: { type: 'between_tools' } };
  // Thinking cannot be switched off on these; the effort level is the control.
  if (/^claude-(fable|mythos)-/.test(model) || /^claude-(opus-5-[56]|sonnet-5-6)\b/.test(model) || /^claude-opus-5\b/.test(model)) {
    return { output_config: { effort: 'low' } };
  }
  // Adaptive thinking is on unless disabled.
  if (/^claude-(sonnet-5|haiku-5-5)\b/.test(model)) return { thinking: { type: 'disabled' } };
  // Claude 4.x (Haiku 4.5, Sonnet 4.6, Opus 4.6–4.8) answers without thinking unless asked to.
  return null;
}

/**
 * `thinkingLevel` that makes a Gemini model answer as fast as it can, or null to leave the model's default.
 * @param {string} model
 * @returns {'minimal'|'low'|null}
 */
export function geminiFastThinking(model) {
  if (/flash-lite/.test(model)) return null;                                   // near-off by default
  if (/^gemini-(helium|3\.6-flash|3-flash)/.test(model)) return 'minimal';
  if (/^gemini-(4-|3\.\d+-|3-)/.test(model)) return 'low';                     // 'minimal' is a 400 on these
  return null;                                                                 // 2.5 and older: thinkingBudget era
}

/** Models whose tuning fields the API rejected in this page session; they are called without from then on. */
const tuningRejected = new Set();

// ---------------------------------------------------------------------------------------------
// Claude
// ---------------------------------------------------------------------------------------------

/**
 * One Messages API call.
 * @param {LlmCallOptions & {messages: {role: 'user'|'assistant', content: any}[]}} opts
 * @returns {Promise<LlmResult>}
 */
export async function callClaude(opts) {
  const { apiKey, system, messages, signal, fetchImpl, fast = true } = opts;
  const model = opts.model || CLAUDE_MODEL;
  const meta = { provider: 'anthropic', engine: 'claude', model };
  if (!apiKey) throw new AppError('key-missing', 'Anthropic API key missing', meta);

  const base = { model, max_tokens: opts.maxTokens || 2048, messages };
  if (system) base.system = system;
  // Sampling parameters (temperature, top_p, top_k) are rejected by current Claude models: never sent.
  const tuning = fast ? claudeFastTuning(model) : null;

  const data = await withTuning(`anthropic:${model}`, tuning, (extra) => postJson({
    url: opts.url || ANTHROPIC_URL,
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': ANTHROPIC_VERSION,
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    body: { ...base, ...extra },
    describe: describeAnthropicError,
    meta, signal, fetchImpl, timeoutMs: opts.timeoutMs, retries: opts.retries, backoffMs: opts.backoffMs,
  }));

  const blocks = Array.isArray(data?.content) ? data.content : null;
  if (!blocks) throw new AppError('bad-response', 'Anthropic answer has no content', meta);
  const stopReason = String(data.stop_reason || '');
  if (stopReason === 'refusal') {
    throw new AppError('refused', 'Claude declined this request', { ...meta, category: data.stop_details?.category || null });
  }
  // The answer is a list of blocks (thinking, text, …): the text is every text block, in order.
  const text = blocks.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('').trim();
  const truncated = stopReason === 'max_tokens';
  if (!text && truncated) throw new AppError('bad-response', 'Claude used the whole token budget before answering', { ...meta, stopReason });
  return {
    text,
    stopReason,
    truncated,
    usage: { input: Number(data.usage?.input_tokens) || 0, output: Number(data.usage?.output_tokens) || 0 },
    model: String(data.model || model),
  };
}

/** @param {number} status @param {any} body @param {Headers} headers */
function describeAnthropicError(status, body, headers) {
  const error = body?.error || {};
  const header = headers?.get?.('retry-after');           // seconds; readable cross-origin (the API exposes all headers)
  const seconds = header ? Number(header) : NaN;
  return {
    type: typeof error.type === 'string' ? error.type : '',
    message: typeof error.message === 'string' ? error.message : '',
    keyInvalid: false,
    restricted: false,
    retryAfterMs: Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : undefined,
    requestId: typeof body?.request_id === 'string' ? body.request_id : undefined,
  };
}

// ---------------------------------------------------------------------------------------------
// Gemini
// ---------------------------------------------------------------------------------------------

/** Finish reasons that mean a filter stopped the answer. */
const GEMINI_BLOCKED = new Set(['SAFETY', 'RECITATION', 'LANGUAGE', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'OTHER']);

/**
 * One generateContent call. Give either `parts` (a single user turn: `[{text}, {inline_data: {mime_type, data}}]`) or
 * full `contents`.
 * @param {LlmCallOptions & {parts?: any[], contents?: any[], json?: boolean|object}} opts
 *   `json`: ask for a JSON reply (true, or a JSON Schema the reply must follow); the parsed value is `result.json`.
 * @returns {Promise<LlmResult>}
 */
export async function callGemini(opts) {
  const { apiKey, system, signal, fetchImpl, json, fast = true } = opts;
  const model = opts.model || GEMINI_MODEL;
  const meta = { provider: 'gemini', engine: 'gemini', model };
  if (!apiKey) throw new AppError('key-missing', 'Gemini API key missing', meta);

  const contents = opts.contents || [{ role: 'user', parts: opts.parts || [] }];
  const base = { contents };
  if (system) base.system_instruction = { parts: [{ text: system }] };
  const generationConfig = {};
  if (opts.maxTokens) generationConfig.maxOutputTokens = opts.maxTokens;

  // Optional fields: the structured-output switch and the thinking level. If the API rejects the request with them,
  // it is repeated without (the prompt still asks for JSON, and replies are parsed leniently).
  const tuning = {};
  if (json) {
    tuning.responseMimeType = 'application/json';
    if (typeof json === 'object') tuning.responseJsonSchema = json;
  }
  const level = fast ? geminiFastThinking(model) : null;
  if (level) tuning.thinkingConfig = { thinkingLevel: level };
  const hasTuning = Object.keys(tuning).length > 0;

  const data = await withTuning(`gemini:${model}`, hasTuning ? tuning : null, (extra) => {
    const config = { ...generationConfig, ...extra };
    return postJson({
      // The key travels in a header, never in the URL (URLs end up in logs, history and Referer).
      url: opts.url || `${GEMINI_BASE_URL}/models/${encodeURIComponent(model)}:generateContent`,
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: Object.keys(config).length ? { ...base, generationConfig: config } : base,
      describe: describeGeminiError,
      meta, signal, fetchImpl, timeoutMs: opts.timeoutMs, retries: opts.retries, backoffMs: opts.backoffMs,
    });
  });

  const blockReason = data?.promptFeedback?.blockReason;
  if (blockReason) throw new AppError('refused', `Gemini blocked the prompt: ${blockReason}`, { ...meta, reason: String(blockReason) });
  const candidate = Array.isArray(data?.candidates) ? data.candidates[0] : null;
  if (!candidate) throw new AppError('bad-response', 'Gemini answer has no candidates', meta);
  const stopReason = String(candidate.finishReason || '');
  const parts = Array.isArray(candidate.content?.parts) ? candidate.content.parts : [];
  // Thought summaries are parts flagged `thought`; they are not part of the answer.
  const text = parts.filter((part) => typeof part?.text === 'string' && !part.thought).map((part) => part.text).join('').trim();
  if (!text && GEMINI_BLOCKED.has(stopReason)) {
    throw new AppError('refused', `Gemini stopped: ${stopReason}`, { ...meta, reason: stopReason });
  }
  const truncated = stopReason === 'MAX_TOKENS';
  if (!text && truncated) throw new AppError('bad-response', 'Gemini used the whole token budget before answering', { ...meta, stopReason });

  const usage = data.usageMetadata || {};
  /** @type {LlmResult} */
  const result = {
    text,
    stopReason,
    truncated,
    usage: {
      input: Number(usage.promptTokenCount) || 0,
      output: (Number(usage.candidatesTokenCount) || 0) + (Number(usage.thoughtsTokenCount) || 0),
    },
    model: String(data.modelVersion || model),
  };
  if (json) result.json = parseJsonReply(text);
  return result;
}

/** @param {number} status @param {any} body */
function describeGeminiError(status, body) {
  const error = body?.error || {};
  const details = Array.isArray(error.details) ? error.details : [];
  const reason = details.map((detail) => detail?.reason).find((value) => typeof value === 'string') || '';
  const retryDelay = details.map((detail) => detail?.retryDelay).find((value) => typeof value === 'string');
  const seconds = retryDelay ? Number.parseFloat(retryDelay) : NaN;
  return {
    type: reason || (typeof error.status === 'string' ? error.status : ''),
    message: typeof error.message === 'string' ? error.message : '',
    keyInvalid: /^API_KEY_/.test(reason),
    restricted: status === 400 && error.status === 'FAILED_PRECONDITION',
    retryAfterMs: Number.isFinite(seconds) ? Math.round(seconds * 1000) : undefined,
    requestId: undefined,
  };
}

/**
 * Parse a model's JSON reply: tolerates code fences and text around the JSON value.
 * @param {string} text
 * @returns {any} the parsed value, or undefined when there is none
 */
export function parseJsonReply(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return undefined;
  const candidates = [raw, raw.replace(/^```[a-zA-Z]*\s*/, '').replace(/\s*```$/, '')];
  const open = raw.search(/[{[]/);
  const close = Math.max(raw.lastIndexOf('}'), raw.lastIndexOf(']'));
  if (open >= 0 && close > open) candidates.push(raw.slice(open, close + 1));
  for (const candidate of candidates) {
    try { return JSON.parse(candidate); } catch { /* try the next reading */ }
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------------------------

/**
 * Run `send(tuning)`; when the API answers 400 to a request that carried tuning fields, repeat it once without them
 * and stop sending them to this model. Keeps the app working when a user configures a model whose switches differ.
 * @template T
 * @param {string} key @param {Record<string, any>|null} tuning @param {(extra: Record<string, any>) => Promise<T>} send
 * @returns {Promise<T>}
 */
async function withTuning(key, tuning, send) {
  if (!tuning || tuningRejected.has(key)) return send({});
  try {
    return await send(tuning);
  } catch (err) {
    if (!(err instanceof AppError) || err.code !== 'bad-request') throw err;
    const result = await send({});
    tuningRejected.add(key);   // only once the plain request has worked: the 400 really was about the tuning
    return result;
  }
}

/** Forget which models rejected their tuning fields (tests). */
export function resetLlmState() {
  tuningRejected.clear();
}

/**
 * @param {number} status
 * @param {{keyInvalid: boolean, restricted: boolean}} info
 * @returns {string} AppError code
 */
function codeForStatus(status, info) {
  if (status === 401 || status === 403 || info.keyInvalid) return 'key-invalid';
  if (status === 429 || status === 402) return 'quota';
  if (status === 503 || status === 529) return 'overloaded';
  if (status === 408 || status === 504) return 'timeout';
  if (status === 404) return 'model-not-found';
  if (status === 413) return 'too-large';
  if (info.restricted) return 'account-restricted';
  return status >= 500 ? 'provider-error' : 'bad-request';
}

const RETRYABLE = new Set(['overloaded', 'provider-error', 'network', 'timeout']);

/**
 * @param {AbortSignal|undefined} signal @param {number} ms
 * @returns {Promise<void>} rejects with the signal's reason when it fires first
 */
function wait(signal, ms) {
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(new AppError('aborted', 'aborted')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * POST JSON, return the parsed 2xx body. Retries transient failures; maps everything else to AppError.
 * @param {{url: string, headers: Record<string, string>, body: any, meta: Record<string, any>,
 *   describe: (status: number, body: any, headers: Headers) => {type: string, message: string, keyInvalid: boolean, restricted: boolean, retryAfterMs?: number, requestId?: string},
 *   signal?: AbortSignal, fetchImpl?: typeof fetch, timeoutMs?: number, retries?: number, backoffMs?: number}} req
 * @returns {Promise<any>}
 */
async function postJson(req) {
  const { url, headers, meta, describe, signal } = req;
  const fetchImpl = req.fetchImpl || globalThis.fetch;
  const timeoutMs = req.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retries = req.retries ?? DEFAULT_RETRIES;
  const backoffMs = req.backoffMs ?? DEFAULT_BACKOFF_MS;
  const payload = JSON.stringify(req.body);

  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) throw new AppError('aborted', 'aborted', meta);
    /** @type {AppError} */
    let failure;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const res = await fetchImpl(url, { method: 'POST', headers, body: payload, signal: controller.signal });
      const raw = await res.text();
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { /* an HTML error page from a proxy, a truncated body */ }
      if (res.ok) {
        if (body && typeof body === 'object') return body;
        failure = new AppError('bad-response', 'the answer is not JSON', { ...meta, status: res.status });
      } else {
        const info = describe(res.status, body, res.headers);
        failure = new AppError(codeForStatus(res.status, info), info.message || `HTTP ${res.status}`, {
          ...meta, status: res.status, type: info.type,
          ...(info.retryAfterMs !== undefined ? { retryAfterMs: info.retryAfterMs } : {}),
          ...(info.requestId ? { requestId: info.requestId } : {}),
        });
      }
    } catch (err) {
      if (signal?.aborted) failure = new AppError('aborted', 'aborted', meta);
      else if (timedOut) failure = new AppError('timeout', `no answer within ${timeoutMs} ms`, meta);
      else failure = new AppError('network', String(err?.message || err), meta);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }

    const requested = failure.data.retryAfterMs;
    const retryable = RETRYABLE.has(failure.code)
      || (failure.code === 'quota' && typeof requested === 'number' && requested <= MAX_RETRY_WAIT_MS);
    if (!retryable || attempt >= retries) throw failure;
    const delay = typeof requested === 'number' && requested <= MAX_RETRY_WAIT_MS
      ? requested
      : Math.min(MAX_RETRY_WAIT_MS, backoffMs * 2 ** attempt * (1 + Math.random() * 0.25));
    try { await wait(signal, delay); } catch { throw new AppError('aborted', 'aborted', meta); }
  }
}
