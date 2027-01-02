import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  ANTHROPIC_URL, ANTHROPIC_VERSION, CLAUDE_MODEL, GEMINI_BASE_URL, GEMINI_MODEL,
  callClaude, callGemini, claudeFastTuning, claudeModelFor, geminiFastThinking, geminiModelFor, parseJsonReply, resetLlmState,
} from '../../web/js/engines/llm.js';
import { AppError } from '../../web/js/core/util.js';

// --- helpers ---------------------------------------------------------------------------------

/** A fetch that answers from a queue and records every request. */
function fakeFetch(...answers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init, headers: init.headers, body: JSON.parse(init.body) });
    const next = answers.length > 1 ? answers.shift() : answers[0];
    if (typeof next === 'function') return next(url, init);
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetchImpl, calls };
}

const jsonResponse = (body, status = 200, headers = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });

const claudeAnswer = (text, extra = {}) => ({
  id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-5',
  content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 12, output_tokens: 7 }, ...extra,
});
const geminiAnswer = (text, extra = {}) => ({
  candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4, thoughtsTokenCount: 2 }, modelVersion: 'gemini-3.5-flash-lite', ...extra,
});

/** Captured 2027-01-01 from api.anthropic.com with a wrong key (status 401). */
const ANTHROPIC_BAD_KEY = { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' }, request_id: 'req_011CicNAueBTF8LMsRTF5uKn' };
/** Captured 2027-01-01 from generativelanguage.googleapis.com with a wrong key (status 400). */
const GEMINI_BAD_KEY = {
  error: {
    code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT',
    details: [
      { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID', domain: 'googleapis.com', metadata: { service: 'generativelanguage.googleapis.com' } },
      { '@type': 'type.googleapis.com/google.rpc.LocalizedMessage', locale: 'en-US', message: 'API key not valid. Please pass a valid API key.' },
    ],
  },
};
/** Captured 2027-01-01: no usable key (status 403). */
const GEMINI_DENIED = {
  error: {
    code: 403, message: 'Permission denied on the service.', status: 'PERMISSION_DENIED',
    details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'ACCESS_DENIED', domain: 'googleapis.com', metadata: { service: 'generativelanguage.googleapis.com' } }],
  },
};

const quick = { retries: 0, backoffMs: 1, timeoutMs: 500 };
const user = [{ role: 'user', content: 'hello' }];

async function failure(promise) {
  try { await promise; } catch (err) { return err; }
  assert.fail('expected a rejection');
}

beforeEach(() => resetLlmState());

// --- Claude: request shape --------------------------------------------------------------------

test('callClaude sends the Messages API shape with browser-access headers', async () => {
  const { fetchImpl, calls } = fakeFetch(jsonResponse(claudeAnswer('नमस्ते')));
  const result = await callClaude({ apiKey: 'sk-ant-test', system: 'be brief', messages: user, maxTokens: 300, fetchImpl, ...quick });

  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.url, ANTHROPIC_URL);
  assert.equal(call.init.method, 'POST');
  assert.deepEqual(call.headers, {
    'content-type': 'application/json',
    'x-api-key': 'sk-ant-test',
    'anthropic-version': ANTHROPIC_VERSION,
    'anthropic-dangerous-direct-browser-access': 'true',
  });
  assert.equal(call.body.model, CLAUDE_MODEL);
  assert.equal(call.body.max_tokens, 300);
  assert.equal(call.body.system, 'be brief');
  assert.deepEqual(call.body.messages, user);
  // Sampling parameters are rejected by current models and must never be sent.
  for (const banned of ['temperature', 'top_p', 'top_k']) assert.ok(!(banned in call.body), banned);
  // The default model thinks adaptively unless told not to; `fast` (the default) switches that off.
  assert.deepEqual(call.body.thinking, { type: 'disabled' });

  assert.deepEqual(result, { text: 'नमस्ते', stopReason: 'end_turn', truncated: false, usage: { input: 12, output: 7 }, model: 'claude-sonnet-5' });
});

test('callClaude: fast:false sends no tuning; no system field when there is no system prompt', async () => {
  const { fetchImpl, calls } = fakeFetch(jsonResponse(claudeAnswer('ok')));
  await callClaude({ apiKey: 'k', messages: user, fast: false, fetchImpl, ...quick });
  assert.ok(!('thinking' in calls[0].body));
  assert.ok(!('output_config' in calls[0].body));
  assert.ok(!('system' in calls[0].body));
  assert.equal(calls[0].body.max_tokens, 2048);
});

test('claudeFastTuning picks the switch each model family accepts', () => {
  assert.deepEqual(claudeFastTuning('claude-sonnet-5'), { thinking: { type: 'disabled' } });
  assert.deepEqual(claudeFastTuning('claude-haiku-5-5'), { thinking: { type: 'disabled' } });
  assert.deepEqual(claudeFastTuning('claude-sonnet-5-5'), { thinking: { type: 'between_tools' } });
  assert.deepEqual(claudeFastTuning('claude-opus-5'), { output_config: { effort: 'low' } });
  assert.deepEqual(claudeFastTuning('claude-fable-5-2'), { output_config: { effort: 'low' } });
  assert.equal(claudeFastTuning('claude-haiku-4-5-20251001'), null);
  assert.equal(claudeFastTuning('some-future-model'), null);
});

test('callClaude joins text blocks and ignores thinking blocks', async () => {
  const answer = claudeAnswer('', { content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'Hola, ' }, { type: 'text', text: 'mundo ' }] });
  const { fetchImpl } = fakeFetch(jsonResponse(answer));
  const result = await callClaude({ apiKey: 'k', messages: user, fetchImpl, ...quick });
  assert.equal(result.text, 'Hola, mundo');
});

test('callClaude: a model whose tuning is rejected is repeated without it, and not tuned again', async () => {
  const bad = jsonResponse({ type: 'error', error: { type: 'invalid_request_error', message: 'thinking: unsupported' } }, 400);
  const { fetchImpl, calls } = fakeFetch(bad, jsonResponse(claudeAnswer('one')), jsonResponse(claudeAnswer('two')));
  const first = await callClaude({ apiKey: 'k', messages: user, fetchImpl, ...quick });
  assert.equal(first.text, 'one');
  assert.equal(calls.length, 2);
  assert.ok('thinking' in calls[0].body);
  assert.ok(!('thinking' in calls[1].body));

  const second = await callClaude({ apiKey: 'k', messages: user, fetchImpl, ...quick });
  assert.equal(second.text, 'two');
  assert.equal(calls.length, 3);
  assert.ok(!('thinking' in calls[2].body));
});

test('callClaude: a 400 that is not about tuning still fails as bad-request', async () => {
  const bad = () => jsonResponse({ type: 'error', error: { type: 'invalid_request_error', message: 'messages: empty' } }, 400);
  const { fetchImpl, calls } = fakeFetch(bad);
  const err = await failure(callClaude({ apiKey: 'k', messages: [], fetchImpl, ...quick }));
  assert.equal(err.code, 'bad-request');
  assert.equal(calls.length, 2);          // with tuning, then without
});

// --- Claude: failures -------------------------------------------------------------------------

test('callClaude without a key fails before any request', async () => {
  const { fetchImpl, calls } = fakeFetch(jsonResponse(claudeAnswer('x')));
  const err = await failure(callClaude({ apiKey: '', messages: user, fetchImpl }));
  assert.ok(err instanceof AppError);
  assert.equal(err.code, 'key-missing');
  assert.deepEqual(err.data, { provider: 'anthropic', engine: 'claude', model: CLAUDE_MODEL });
  assert.equal(calls.length, 0);
});

test('callClaude maps a rejected key (captured 401 body)', async () => {
  const { fetchImpl } = fakeFetch(jsonResponse(ANTHROPIC_BAD_KEY, 401));
  const err = await failure(callClaude({ apiKey: 'wrong', messages: user, fetchImpl, ...quick }));
  assert.equal(err.code, 'key-invalid');
  assert.equal(err.data.status, 401);
  assert.equal(err.data.type, 'authentication_error');
  assert.equal(err.data.requestId, 'req_011CicNAueBTF8LMsRTF5uKn');
  assert.equal(err.data.provider, 'anthropic');
});

test('callClaude maps HTTP statuses to codes', async () => {
  const cases = [
    [403, 'permission_error', 'key-invalid'], [429, 'rate_limit_error', 'quota'], [402, 'billing_error', 'quota'],
    [529, 'overloaded_error', 'overloaded'], [503, 'api_error', 'overloaded'], [500, 'api_error', 'provider-error'],
    [404, 'not_found_error', 'model-not-found'], [413, 'request_too_large', 'too-large'], [504, 'timeout_error', 'timeout'],
  ];
  for (const [status, type, code] of cases) {
    resetLlmState();
    const { fetchImpl } = fakeFetch(() => jsonResponse({ type: 'error', error: { type, message: 'm' } }, status));
    const err = await failure(callClaude({ apiKey: 'k', messages: user, fast: false, fetchImpl, ...quick }));
    assert.equal(err.code, code, `HTTP ${status}`);
    assert.equal(err.data.status, status);
    assert.equal(err.data.type, type);
  }
});

test('callClaude: rate limit with a short retry-after waits and retries; a long one fails as quota', async () => {
  const limited = (seconds) => jsonResponse({ type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }, 429, { 'retry-after': String(seconds) });
  const short = fakeFetch(limited(0.01), jsonResponse(claudeAnswer('after the wait')));
  const result = await callClaude({ apiKey: 'k', messages: user, fetchImpl: short.fetchImpl, retries: 1, backoffMs: 1 });
  assert.equal(result.text, 'after the wait');
  assert.equal(short.calls.length, 2);

  const long = fakeFetch(() => limited(60));
  const err = await failure(callClaude({ apiKey: 'k', messages: user, fetchImpl: long.fetchImpl, retries: 2, backoffMs: 1 }));
  assert.equal(err.code, 'quota');
  assert.equal(err.data.retryAfterMs, 60000);
  assert.equal(long.calls.length, 1);
});

test('callClaude retries overloads and network failures, then gives up with the last failure', async () => {
  const overloaded = () => jsonResponse({ type: 'error', error: { type: 'overloaded_error', message: 'busy' } }, 529);
  const recovering = fakeFetch(overloaded, new TypeError('Failed to fetch'), jsonResponse(claudeAnswer('made it')));
  const result = await callClaude({ apiKey: 'k', messages: user, fast: false, fetchImpl: recovering.fetchImpl, retries: 2, backoffMs: 1 });
  assert.equal(result.text, 'made it');
  assert.equal(recovering.calls.length, 3);

  const down = fakeFetch(() => { throw new TypeError('Failed to fetch'); });
  const err = await failure(callClaude({ apiKey: 'k', messages: user, fast: false, fetchImpl: down.fetchImpl, retries: 1, backoffMs: 1 }));
  assert.equal(err.code, 'network');
  assert.equal(down.calls.length, 2);
});

test('callClaude: refusal, empty truncated answer, non-JSON and content-less answers', async () => {
  const refusal = fakeFetch(jsonResponse(claudeAnswer('', { content: [], stop_reason: 'refusal', stop_details: { category: 'cyber' } })));
  const refused = await failure(callClaude({ apiKey: 'k', messages: user, fetchImpl: refusal.fetchImpl, ...quick }));
  assert.equal(refused.code, 'refused');
  assert.equal(refused.data.category, 'cyber');

  const cut = fakeFetch(jsonResponse(claudeAnswer('', { content: [{ type: 'thinking', thinking: '…' }], stop_reason: 'max_tokens' })));
  assert.equal((await failure(callClaude({ apiKey: 'k', messages: user, fetchImpl: cut.fetchImpl, ...quick }))).code, 'bad-response');

  const partial = fakeFetch(jsonResponse(claudeAnswer('half a sent', { stop_reason: 'max_tokens' })));
  const half = await callClaude({ apiKey: 'k', messages: user, fetchImpl: partial.fetchImpl, ...quick });
  assert.equal(half.truncated, true);
  assert.equal(half.text, 'half a sent');

  const html = fakeFetch(jsonResponse('<html>gateway</html>', 200));
  assert.equal((await failure(callClaude({ apiKey: 'k', messages: user, fetchImpl: html.fetchImpl, ...quick }))).code, 'bad-response');

  const hollow = fakeFetch(jsonResponse({ type: 'message' }));
  assert.equal((await failure(callClaude({ apiKey: 'k', messages: user, fetchImpl: hollow.fetchImpl, ...quick }))).code, 'bad-response');
});

// --- abort and timeout -----------------------------------------------------------------------

/** A fetch that never answers but honours its AbortSignal, as the real one does. */
const hangingFetch = (calls = []) => (url, init) => new Promise((resolve, reject) => {
  calls.push(init);
  init.signal.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })));
});

test('an aborted signal fails as aborted without a request; aborting mid-flight cancels the fetch', async () => {
  const already = new AbortController();
  already.abort();
  const idle = fakeFetch(jsonResponse(claudeAnswer('x')));
  assert.equal((await failure(callClaude({ apiKey: 'k', messages: user, signal: already.signal, fetchImpl: idle.fetchImpl }))).code, 'aborted');
  assert.equal(idle.calls.length, 0);

  const controller = new AbortController();
  const seen = [];
  const pending = failure(callGemini({ apiKey: 'k', parts: [{ text: 'hi' }], signal: controller.signal, fetchImpl: hangingFetch(seen), retries: 3, backoffMs: 1 }));
  setTimeout(() => controller.abort(), 10);
  const err = await pending;
  assert.equal(err.code, 'aborted');
  assert.equal(seen.length, 1, 'an aborted call is not retried');
  assert.equal(seen[0].signal.aborted, true);
});

test('aborting during a retry wait stops the retries', async () => {
  const controller = new AbortController();
  const { fetchImpl, calls } = fakeFetch(() => jsonResponse({ error: { code: 503, status: 'UNAVAILABLE', message: 'busy' } }, 503));
  const pending = failure(callGemini({ apiKey: 'k', parts: [{ text: 'hi' }], signal: controller.signal, fetchImpl, retries: 5, backoffMs: 200 }));
  setTimeout(() => controller.abort(), 20);
  const err = await pending;
  assert.equal(err.code, 'aborted');
  assert.equal(calls.length, 1);
});

test('no answer within timeoutMs fails as timeout (and is retried like any transient failure)', async () => {
  const seen = [];
  const err = await failure(callClaude({ apiKey: 'k', messages: user, fetchImpl: hangingFetch(seen), timeoutMs: 15, retries: 1, backoffMs: 1 }));
  assert.equal(err.code, 'timeout');
  assert.equal(seen.length, 2);
});

// --- Gemini: request shape --------------------------------------------------------------------

test('callGemini sends generateContent with the key in a header, never in the URL', async () => {
  const { fetchImpl, calls } = fakeFetch(jsonResponse(geminiAnswer('hola')));
  const result = await callGemini({ apiKey: 'AIza-test', system: 'translate', parts: [{ text: 'hello' }], maxTokens: 64, fetchImpl, ...quick });

  const [call] = calls;
  assert.equal(call.url, `${GEMINI_BASE_URL}/models/${GEMINI_MODEL}:generateContent`);
  assert.ok(!call.url.includes('AIza-test'));
  assert.deepEqual(call.headers, { 'content-type': 'application/json', 'x-goog-api-key': 'AIza-test' });
  assert.deepEqual(call.body, {
    contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
    system_instruction: { parts: [{ text: 'translate' }] },
    generationConfig: { maxOutputTokens: 64 },       // flash-lite: no thinking config needed
  });
  assert.deepEqual(result, {
    text: 'hola', stopReason: 'STOP', truncated: false,
    usage: { input: 9, output: 6 },                   // thinking tokens are billed as output
    model: 'gemini-3.5-flash-lite',
  });
});

test('callGemini: plain call has no generationConfig; explicit contents and url override are used as given', async () => {
  const { fetchImpl, calls } = fakeFetch(() => jsonResponse(geminiAnswer('ok')));
  await callGemini({ apiKey: 'k', parts: [{ text: 'a' }], fetchImpl, ...quick });
  assert.ok(!('generationConfig' in calls[0].body));
  assert.ok(!('system_instruction' in calls[0].body));

  const contents = [{ role: 'user', parts: [{ text: 'a' }] }, { role: 'model', parts: [{ text: 'b' }] }, { role: 'user', parts: [{ text: 'c' }] }];
  await callGemini({ apiKey: 'k', contents, url: 'http://localhost:1/proxy', model: 'gemini-x/odd', fetchImpl, ...quick });
  assert.equal(calls[1].url, 'http://localhost:1/proxy');
  assert.deepEqual(calls[1].body.contents, contents);
});

test('callGemini: thinking level per model family', async () => {
  assert.equal(geminiFastThinking('gemini-3.5-flash-lite'), null);
  assert.equal(geminiFastThinking('gemini-helium'), 'minimal');
  assert.equal(geminiFastThinking('gemini-4-hydrogen'), 'low');
  assert.equal(geminiFastThinking('gemini-2.5-flash'), null);

  const { fetchImpl, calls } = fakeFetch(() => jsonResponse(geminiAnswer('ok')));
  await callGemini({ apiKey: 'k', model: 'gemini-helium', parts: [{ text: 'a' }], fetchImpl, ...quick });
  assert.deepEqual(calls[0].body.generationConfig, { thinkingConfig: { thinkingLevel: 'minimal' } });
  assert.ok(calls[0].url.endsWith('/models/gemini-helium:generateContent'));
  await callGemini({ apiKey: 'k', model: 'gemini-helium', parts: [{ text: 'a' }], fast: false, fetchImpl, ...quick });
  assert.ok(!('generationConfig' in calls[1].body));
});

test('callGemini json: asks for JSON (with a schema when given) and parses the reply', async () => {
  const schema = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] };
  const { fetchImpl, calls } = fakeFetch(jsonResponse(geminiAnswer('{"text":"नमस्ते","lang":"hi"}')), jsonResponse(geminiAnswer('not json at all')));
  const result = await callGemini({ apiKey: 'k', parts: [{ text: 'a' }], json: schema, fetchImpl, ...quick });
  assert.deepEqual(calls[0].body.generationConfig, { responseMimeType: 'application/json', responseJsonSchema: schema });
  assert.deepEqual(result.json, { text: 'नमस्ते', lang: 'hi' });

  const loose = await callGemini({ apiKey: 'k', parts: [{ text: 'a' }], json: true, fetchImpl, ...quick });
  assert.deepEqual(calls[1].body.generationConfig, { responseMimeType: 'application/json' });
  assert.equal(loose.json, undefined);
  assert.equal(loose.text, 'not json at all');
});

test('callGemini: when the API rejects the structured-output fields the request is repeated without them', async () => {
  const bad = jsonResponse({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Unknown name "responseJsonSchema"' } }, 400);
  const { fetchImpl, calls } = fakeFetch(bad, jsonResponse(geminiAnswer('```json\n{"text":"x"}\n```')));
  const result = await callGemini({ apiKey: 'k', parts: [{ text: 'a' }], json: { type: 'object' }, fetchImpl, ...quick });
  assert.equal(calls.length, 2);
  assert.ok(!('generationConfig' in calls[1].body));
  assert.deepEqual(result.json, { text: 'x' });
});

test('callGemini ignores thought parts', async () => {
  const answer = geminiAnswer('', { candidates: [{ content: { parts: [{ text: 'let me think', thought: true }, { text: 'Bonjour' }] }, finishReason: 'STOP' }] });
  const { fetchImpl } = fakeFetch(jsonResponse(answer));
  assert.equal((await callGemini({ apiKey: 'k', parts: [{ text: 'a' }], fetchImpl, ...quick })).text, 'Bonjour');
});

// --- Gemini: failures -------------------------------------------------------------------------

test('callGemini maps an invalid key (captured 400 body) and a denied service (captured 403 body)', async () => {
  const invalid = fakeFetch(() => jsonResponse(GEMINI_BAD_KEY, 400));
  const err = await failure(callGemini({ apiKey: 'wrong', parts: [{ text: 'a' }], fetchImpl: invalid.fetchImpl, ...quick }));
  assert.equal(err.code, 'key-invalid');
  assert.equal(err.data.type, 'API_KEY_INVALID');
  assert.equal(err.data.status, 400);
  assert.equal(err.data.provider, 'gemini');
  assert.equal(err.message, 'API key not valid. Please pass a valid API key.');
  assert.equal(invalid.calls.length, 1, 'a bad key is not a tuning problem: no second request');

  const denied = fakeFetch(() => jsonResponse(GEMINI_DENIED, 403));
  const second = await failure(callGemini({ apiKey: 'k', parts: [{ text: 'a' }], fetchImpl: denied.fetchImpl, ...quick }));
  assert.equal(second.code, 'key-invalid');
  assert.equal(second.data.type, 'ACCESS_DENIED');
});

test('callGemini maps quota (with RetryInfo), precondition, missing model, overload', async () => {
  const quota = {
    error: {
      code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded',
      details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '41s' }],
    },
  };
  const limited = fakeFetch(() => jsonResponse(quota, 429));
  const err = await failure(callGemini({ apiKey: 'k', parts: [{ text: 'a' }], fetchImpl: limited.fetchImpl, retries: 2, backoffMs: 1 }));
  assert.equal(err.code, 'quota');
  assert.equal(err.data.retryAfterMs, 41000);
  assert.equal(err.data.type, 'RESOURCE_EXHAUSTED');
  assert.equal(limited.calls.length, 1, 'a 41 s wait is not worth holding a conversation for');

  const cases = [
    [400, 'FAILED_PRECONDITION', 'account-restricted'], [404, 'NOT_FOUND', 'model-not-found'],
    [503, 'UNAVAILABLE', 'overloaded'], [500, 'INTERNAL', 'provider-error'], [504, 'DEADLINE_EXCEEDED', 'timeout'],
  ];
  for (const [status, name, code] of cases) {
    const { fetchImpl } = fakeFetch(() => jsonResponse({ error: { code: status, status: name, message: 'm' } }, status));
    const failed = await failure(callGemini({ apiKey: 'k', parts: [{ text: 'a' }], fetchImpl, ...quick }));
    assert.equal(failed.code, code, name);
  }
});

test('callGemini: blocked prompt, blocked answer, no candidates, empty truncated answer', async () => {
  const blockedPrompt = fakeFetch(jsonResponse({ promptFeedback: { blockReason: 'SAFETY' } }));
  const first = await failure(callGemini({ apiKey: 'k', parts: [{ text: 'a' }], fetchImpl: blockedPrompt.fetchImpl, ...quick }));
  assert.equal(first.code, 'refused');
  assert.equal(first.data.reason, 'SAFETY');

  const blockedAnswer = fakeFetch(jsonResponse({ candidates: [{ finishReason: 'RECITATION' }] }));
  assert.equal((await failure(callGemini({ apiKey: 'k', parts: [{ text: 'a' }], fetchImpl: blockedAnswer.fetchImpl, ...quick }))).code, 'refused');

  const none = fakeFetch(jsonResponse({ candidates: [] }));
  assert.equal((await failure(callGemini({ apiKey: 'k', parts: [{ text: 'a' }], fetchImpl: none.fetchImpl, ...quick }))).code, 'bad-response');

  const cut = fakeFetch(jsonResponse({ candidates: [{ content: { parts: [] }, finishReason: 'MAX_TOKENS' }] }));
  assert.equal((await failure(callGemini({ apiKey: 'k', parts: [{ text: 'a' }], fetchImpl: cut.fetchImpl, ...quick }))).code, 'bad-response');

  const empty = fakeFetch(jsonResponse({ candidates: [{ content: { parts: [{ text: '' }] }, finishReason: 'STOP' }] }));
  assert.equal((await callGemini({ apiKey: 'k', parts: [{ text: 'a' }], fetchImpl: empty.fetchImpl, ...quick })).text, '', 'silence is a valid answer');
});

test('callGemini without a key fails before any request', async () => {
  const { fetchImpl, calls } = fakeFetch(jsonResponse(geminiAnswer('x')));
  const err = await failure(callGemini({ apiKey: '', parts: [{ text: 'a' }], fetchImpl }));
  assert.equal(err.code, 'key-missing');
  assert.deepEqual(err.data, { provider: 'gemini', engine: 'gemini', model: GEMINI_MODEL });
  assert.equal(calls.length, 0);
});

// --- helpers of the module ---------------------------------------------------------------------

test('parseJsonReply tolerates fences and surrounding text', () => {
  assert.deepEqual(parseJsonReply('{"a":1}'), { a: 1 });
  assert.deepEqual(parseJsonReply('  [1, 2]  '), [1, 2]);
  assert.deepEqual(parseJsonReply('```json\n{"text":"नमस्ते"}\n```'), { text: 'नमस्ते' });
  assert.deepEqual(parseJsonReply('```\n{"a":{"b":[1]}}\n```'), { a: { b: [1] } });
  assert.deepEqual(parseJsonReply('Here you go: {"lang":"hi","text":"a } b"} — done'), { lang: 'hi', text: 'a } b' });
  assert.equal(parseJsonReply('"just a string"'), 'just a string');
  assert.equal(parseJsonReply('no json here'), undefined);
  assert.equal(parseJsonReply('{"broken": '), undefined);
  assert.equal(parseJsonReply(''), undefined);
  assert.equal(parseJsonReply(null), undefined);
});

test('model ids come from the settings, falling back to the defaults', () => {
  const store = (values) => ({ get: (path) => values[path] });
  assert.equal(claudeModelFor(store({})), CLAUDE_MODEL);
  assert.equal(claudeModelFor(store({ 'engines.claudeModel': '  claude-opus-5  ' })), 'claude-opus-5');
  assert.equal(claudeModelFor(null), CLAUDE_MODEL);
  assert.equal(geminiModelFor(store({ 'engines.geminiModel': '' })), GEMINI_MODEL);
  assert.equal(geminiModelFor(store({ 'engines.geminiModel': 'gemini-helium' })), 'gemini-helium');
  // Verified against the official model lists on 2027-01-01.
  assert.equal(CLAUDE_MODEL, 'claude-sonnet-5');
  assert.equal(GEMINI_MODEL, 'gemini-3.5-flash-lite');
});
