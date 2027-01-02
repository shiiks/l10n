import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

import {
  BHASHINI_CONFIG_URL, BHASHINI_PIPELINE_ID, BHASHINI_TTS_RATE,
  bhashiniCode, bhashiniLanguages, createBhashini, engines, useAudioPlayer,
} from '../../web/js/engines/bhashini.js';
import { AppError } from '../../web/js/core/util.js';
import { MOCK_KEY, MOCK_USER, start } from '../e2e/mocks/mock-bhashini.mjs';

/** The protocol-faithful mock, started in-process. */
let mock;
before(async () => { mock = await start({ port: 0 }); });
after(async () => { await mock.close(); });

const client = (extra = {}) => createBhashini({ userID: MOCK_USER, ulcaApiKey: MOCK_KEY, configUrl: mock.configUrl, ...extra });

/** One second of a 440 Hz tone at 16 kHz. */
const tone = (seconds = 1) => Float32Array.from({ length: Math.round(16000 * seconds) }, (_, i) => Math.sin((2 * Math.PI * 440 * i) / 16000) * 0.4);

async function failure(promise) {
  try { await promise; } catch (err) { return err; }
  assert.fail('expected a rejection');
}

/** Lines the mock logged since `from`. */
const logSince = (from) => mock.stats().log.slice(from);

// --- against the mock ------------------------------------------------------------------------

test('translate: config then compute, with the service id and key the config answer issued', async () => {
  const from = mock.stats().log.length;
  const bhashini = client();
  assert.equal(await bhashini.translate('How far is the station?', 'en', 'hi'), '[hi] How far is the station?');
  assert.deepEqual(logSince(from), ['config ok: translation', 'translation: en→hi "How far is the station?"']);
});

test('the config answer is cached per task and language pair', async () => {
  const bhashini = client();
  const start0 = mock.stats();
  await bhashini.translate('one', 'en', 'hi');
  await bhashini.translate('two', 'en', 'hi');
  await Promise.all([bhashini.translate('three', 'en', 'hi'), bhashini.translate('four', 'en', 'hi')]);
  assert.equal(mock.stats().config - start0.config, 1);
  assert.equal(mock.stats().translation - start0.translation, 4);

  await bhashini.translate('five', 'hi', 'ta');
  assert.equal(mock.stats().config - start0.config, 2, 'another pair needs its own services');

  bhashini.reset();
  await bhashini.translate('six', 'en', 'hi');
  assert.equal(mock.stats().config - start0.config, 3);
});

test('concurrent first calls share one config request', async () => {
  const bhashini = client();
  const start0 = mock.stats().config;
  const out = await Promise.all(['a', 'b', 'c'].map((text) => bhashini.translate(text, 'en', 'mr')));
  assert.deepEqual(out, ['[mr] a', '[mr] b', '[mr] c']);
  assert.equal(mock.stats().config - start0, 1);
});

test('transcribe: sends a 16 kHz mono WAV and returns the transcript', async () => {
  const from = mock.stats().log.length;
  const audio = tone(1);
  const text = await client().transcribe(audio, 'hi');
  const bytes = 44 + audio.length * 2;
  assert.equal(text, `mock transcript ${bytes}B`);
  assert.deepEqual(logSince(from), ['config ok: asr', `asr: lang=hi format=wav@16000 wav16k=true bytes=${bytes}`]);
});

test('transcribe: audio too short to hold a word makes no request', async () => {
  const before0 = mock.stats();
  assert.equal(await client().transcribe(new Float32Array(800), 'hi'), '');
  assert.equal(await client().transcribe(null, 'hi'), '');
  assert.equal(mock.stats().config, before0.config);
  assert.equal(mock.stats().inference, before0.inference);
});

test('synthesize: returns the WAV file as bytes; gender defaults to female', async () => {
  const from = mock.stats().log.length;
  const bhashini = client();
  const wav = await bhashini.synthesize('नमस्ते', 'hi');
  assert.ok(wav instanceof Uint8Array);
  assert.equal(String.fromCharCode(...wav.subarray(0, 4)), 'RIFF');
  assert.equal(String.fromCharCode(...wav.subarray(8, 12)), 'WAVE');
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  assert.equal(view.getUint32(24, true), BHASHINI_TTS_RATE);
  assert.equal(wav.length, 44 + Math.round(BHASHINI_TTS_RATE * 0.4) * 2);

  await bhashini.synthesize('வணக்கம்', 'ta', { gender: 'male' });
  assert.deepEqual(logSince(from), ['config ok: tts', 'tts: lang=hi gender=female "नमस्ते"', 'config ok: tts', 'tts: lang=ta gender=male "வணக்கம்"']);
});

test('the mock saw no malformed request from the client', () => {
  const { log, badRequests } = mock.stats();
  assert.equal(badRequests, 0);
  assert.deepEqual(log.filter((line) => /bad shape|missing language|unexpected serviceId|wav16k=false/.test(line)), []);
});

test('wrong credentials: key-invalid, and the failed lookup is not cached', async () => {
  const bhashini = createBhashini({ userID: 'someone', ulcaApiKey: 'wrong', configUrl: mock.configUrl });
  const before0 = mock.stats().unauthorized;
  const err = await failure(bhashini.translate('hello', 'en', 'hi'));
  assert.ok(err instanceof AppError);
  assert.equal(err.code, 'key-invalid');
  assert.deepEqual(err.data, { engine: 'bhashini', task: 'translation', lang: 'hi', status: 401, step: 'config' });
  await failure(bhashini.translate('hello', 'en', 'hi'));
  assert.equal(mock.stats().unauthorized - before0, 2, 'the second call asked again');
});

test('missing credentials: key-missing without a request', async () => {
  const before0 = mock.stats();
  for (const creds of [{ userID: '', ulcaApiKey: MOCK_KEY }, { userID: MOCK_USER, ulcaApiKey: '  ' }, {}]) {
    const err = await failure(createBhashini({ ...creds, configUrl: mock.configUrl }).translate('hello', 'en', 'hi'));
    assert.equal(err.code, 'key-missing');
    assert.deepEqual(err.data.needs, ['bhashini']);
  }
  assert.equal(mock.stats().config, before0.config);
  assert.equal(mock.stats().unauthorized, before0.unauthorized);
});

test('a server that is not there: network', async () => {
  const bhashini = createBhashini({ userID: MOCK_USER, ulcaApiKey: MOCK_KEY, configUrl: 'http://127.0.0.1:9/config' });
  const err = await failure(bhashini.translate('hello', 'en', 'hi'));
  assert.equal(err.code, 'network');
  assert.equal(err.data.engine, 'bhashini');
});

// --- languages -------------------------------------------------------------------------------

test('languages come from the registry’s Bhashini codes', async () => {
  assert.equal(bhashiniCode('hi'), 'hi');
  assert.equal(bhashiniCode('en'), 'en');
  assert.equal(bhashiniCode('kok'), 'gom', 'the platform’s own code where it differs');
  assert.equal(bhashiniCode('fr'), '');
  assert.equal(bhashiniCode('auto'), '');
  assert.equal(bhashiniCode(''), '');
  const served = bhashiniLanguages();
  for (const code of ['en', 'hi', 'bn', 'ta', 'te', 'mr', 'gu', 'ur', 'kn', 'ml', 'pa', 'or', 'as']) assert.ok(served.includes(code), code);
  assert.ok(!served.includes('fr'));

  const bhashini = client();
  assert.equal(bhashini.supports('hi'), true);
  assert.equal(bhashini.supports('hi', 'ta'), true);
  assert.equal(bhashini.supports('fr'), false);
  assert.equal(bhashini.supports('hi', 'fr'), false);

  const before0 = mock.stats().config;
  for (const call of [
    () => bhashini.translate('bonjour', 'fr', 'hi'),
    () => bhashini.translate('hello', 'en', 'fr'),
    () => bhashini.transcribe(tone(0.2), 'ja'),
    () => bhashini.transcribe(tone(0.2), 'auto'),
    () => bhashini.synthesize('hola', 'es'),
  ]) {
    const err = await failure(call());
    assert.equal(err.code, 'unsupported-language');
    assert.equal(err.data.engine, 'bhashini');
  }
  assert.equal(mock.stats().config, before0, 'no request for a language the platform does not serve');
});

test('the platform’s code is what travels, not the app’s', async () => {
  const from = mock.stats().log.length;
  await client().translate('hello', 'en', 'kok');
  assert.deepEqual(logSince(from), ['config ok: translation', 'translation: en→gom "hello"']);
});

test('empty text and same-language pairs make no request', async () => {
  const before0 = mock.stats();
  const bhashini = client();
  assert.equal(await bhashini.translate('   ', 'en', 'hi'), '');
  assert.equal(await bhashini.translate('वही', 'hi', 'hi'), 'वही');
  assert.equal((await failure(bhashini.synthesize('  ', 'hi'))).code, 'bad-request');
  assert.equal(mock.stats().config, before0.config);
});

// --- protocol details with an injected fetch --------------------------------------------------

/** A scripted Bhashini: `config` and `compute` decide each answer. */
function scripted({ config, compute }) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const call = { url: String(url), headers: init.headers, body: JSON.parse(init.body), signal: init.signal };
    calls.push(call);
    const isConfig = call.url === BHASHINI_CONFIG_URL;
    const answer = await (isConfig ? config : compute)(call, calls.filter((c) => (c.url === BHASHINI_CONFIG_URL) === isConfig).length);
    if (answer instanceof Error) throw answer;
    return answer instanceof Response ? answer : new Response(JSON.stringify(answer), { status: 200 });
  };
  return { fetchImpl, calls, configs: () => calls.filter((c) => c.url === BHASHINI_CONFIG_URL), computes: () => calls.filter((c) => c.url !== BHASHINI_CONFIG_URL) };
}

const configAnswer = (taskType, { key = 'k1', serviceId = `svc-${taskType}`, name = 'Authorization', configs } = {}) => ({
  pipelineResponseConfig: [{ taskType, config: configs || [{ serviceId }] }],
  pipelineInferenceAPIEndPoint: { callbackUrl: 'https://dhruva.example/inference', inferenceApiKey: { name, value: key } },
});
const translated = (target) => ({ pipelineResponse: [{ taskType: 'translation', output: [{ source: 'x', target }] }] });

test('request shapes: production config URL, credential headers, pipeline id, then the issued endpoint and key', async () => {
  const server = scripted({ config: () => configAnswer('translation', { key: 'issued-key', name: 'X-Inference-Key', serviceId: 'ai4bharat/indictrans-v2' }), compute: () => translated(' नमस्ते ') });
  const bhashini = createBhashini({ userID: 'user-1', ulcaApiKey: 'ulca-key', fetchImpl: server.fetchImpl });
  assert.equal(await bhashini.translate('hello', 'en', 'hi'), 'नमस्ते');

  const [config] = server.configs();
  assert.equal(config.url, 'https://meity-auth.ulcacontrib.org/ulca/apis/v0/model/getModelsPipeline');
  assert.deepEqual(config.headers, { 'Content-Type': 'application/json', userID: 'user-1', ulcaApiKey: 'ulca-key' });
  assert.deepEqual(config.body, {
    pipelineTasks: [{ taskType: 'translation', config: { language: { sourceLanguage: 'en', targetLanguage: 'hi' } } }],
    pipelineRequestConfig: { pipelineId: BHASHINI_PIPELINE_ID },
  });

  const [compute] = server.computes();
  assert.equal(compute.url, 'https://dhruva.example/inference');
  assert.deepEqual(compute.headers, { 'Content-Type': 'application/json', 'X-Inference-Key': 'issued-key' });
  assert.deepEqual(compute.body, {
    pipelineTasks: [{ taskType: 'translation', config: { language: { sourceLanguage: 'en', targetLanguage: 'hi' }, serviceId: 'ai4bharat/indictrans-v2' } }],
    inputData: { input: [{ source: 'hello' }] },
  });
});

test('asr and tts task settings', async () => {
  const server = scripted({
    config: (call) => configAnswer(call.body.pipelineTasks[0].taskType),
    compute: (call) => (call.body.pipelineTasks[0].taskType === 'asr'
      ? { pipelineResponse: [{ taskType: 'asr', output: [{ source: ' स्टेशन कहाँ है ' }] }] }
      : { pipelineResponse: [{ taskType: 'tts', audio: [{ audioContent: 'UklGRg==' }] }] }),
  });
  const bhashini = createBhashini({ userID: 'u', ulcaApiKey: 'k', fetchImpl: server.fetchImpl });
  assert.equal(await bhashini.transcribe(tone(0.5), 'hi'), 'स्टेशन कहाँ है');
  assert.deepEqual(await bhashini.synthesize('नमस्ते', 'hi', { gender: 'male' }), new Uint8Array([0x52, 0x49, 0x46, 0x46]));

  const [asr, tts] = server.computes();
  assert.deepEqual(asr.body.pipelineTasks[0].config, { language: { sourceLanguage: 'hi' }, serviceId: 'svc-asr', audioFormat: 'wav', samplingRate: 16000 });
  assert.equal(typeof asr.body.inputData.audio[0].audioContent, 'string');
  assert.equal(atob(asr.body.inputData.audio[0].audioContent).slice(0, 4), 'RIFF');
  assert.deepEqual(tts.body.pipelineTasks[0].config, { language: { sourceLanguage: 'hi' }, serviceId: 'svc-tts', gender: 'male', samplingRate: 22050 });
  assert.deepEqual(tts.body.inputData, { input: [{ source: 'नमस्ते' }] });
});

test('among several services the one for this language pair is used', async () => {
  const configs = [
    { serviceId: 'svc-en-ta', language: { sourceLanguage: 'en', targetLanguage: 'ta' } },
    { serviceId: 'svc-en-hi', language: { sourceLanguage: 'en', targetLanguage: 'hi' } },
  ];
  const server = scripted({ config: () => configAnswer('translation', { configs }), compute: () => translated('ok') });
  await createBhashini({ userID: 'u', ulcaApiKey: 'k', fetchImpl: server.fetchImpl }).translate('hello', 'en', 'hi');
  assert.equal(server.computes()[0].body.pipelineTasks[0].config.serviceId, 'svc-en-hi');
});

test('an expired inference key: the config is fetched again, once', async () => {
  const server = scripted({
    config: (call, n) => configAnswer('translation', { key: `key-${n}` }),
    compute: (call) => (call.headers.Authorization === 'key-1' ? new Response('{"message":"expired"}', { status: 401 }) : translated('नमस्ते')),
  });
  const bhashini = createBhashini({ userID: 'u', ulcaApiKey: 'k', fetchImpl: server.fetchImpl });
  assert.equal(await bhashini.translate('hello', 'en', 'hi'), 'नमस्ते');
  assert.equal(server.configs().length, 2);
  assert.deepEqual(server.computes().map((call) => call.headers.Authorization), ['key-1', 'key-2']);
  await bhashini.translate('again', 'en', 'hi');
  assert.equal(server.configs().length, 2, 'the fresh key is cached');

  const stubborn = scripted({ config: () => configAnswer('translation'), compute: () => new Response('{}', { status: 403 }) });
  const err = await failure(createBhashini({ userID: 'u', ulcaApiKey: 'k', fetchImpl: stubborn.fetchImpl }).translate('hello', 'en', 'hi'));
  assert.equal(err.code, 'key-invalid');
  assert.equal(err.data.step, 'compute');
  assert.equal(stubborn.computes().length, 2, 'no endless loop');
});

test('error mapping', async () => {
  const run = async (routes, call = (b) => b.translate('hello', 'en', 'hi')) => {
    const server = scripted({ config: () => configAnswer('translation'), compute: () => translated('ok'), ...routes });
    return failure(call(createBhashini({ userID: 'u', ulcaApiKey: 'k', fetchImpl: server.fetchImpl, timeoutMs: 40 })));
  };
  const status = (code) => () => new Response('{"message":"x"}', { status: code });

  assert.equal((await run({ config: status(403) })).code, 'key-invalid');
  assert.equal((await run({ config: status(429) })).code, 'quota');
  assert.equal((await run({ config: status(500) })).code, 'provider-error');
  assert.equal((await run({ config: status(400) })).code, 'bad-request');
  assert.equal((await run({ compute: status(429) })).code, 'quota');
  assert.equal((await run({ compute: status(503) })).code, 'provider-error');
  assert.equal((await run({ compute: status(504) })).code, 'timeout');
  assert.equal((await run({ compute: status(422) })).code, 'bad-request');
  assert.equal((await run({ config: () => new TypeError('Failed to fetch') })).code, 'network');
  assert.equal((await run({ compute: () => new TypeError('Failed to fetch') })).code, 'network');
  assert.equal((await run({ config: () => new Response('<html>', { status: 200 }) })).code, 'bad-response');
  assert.equal((await run({ config: () => ({ pipelineResponseConfig: [] }) })).code, 'bad-response', 'no inference endpoint');
  assert.equal((await run({ compute: () => ({ pipelineResponse: [] }) })).code, 'bad-response', 'no translation in the answer');

  // The account is fine but the pipeline has no model for this language (pair).
  const noModel = await run({ config: () => ({ ...configAnswer('translation'), pipelineResponseConfig: [{ taskType: 'translation', config: [] }] }) });
  assert.equal(noModel.code, 'unsupported-language');
  assert.equal(noModel.data.lang, 'hi');

  const noAudio = await run({ config: () => configAnswer('tts'), compute: () => ({ pipelineResponse: [{ taskType: 'tts', audio: [] }] }) }, (b) => b.synthesize('नमस्ते', 'hi'));
  assert.equal(noAudio.code, 'bad-response');

  // An endpoint that never answers.
  const hang = (call) => new Promise((resolve, reject) => call.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
  assert.equal((await run({ compute: hang })).code, 'timeout');
});

test('abort', async () => {
  const hang = (call) => new Promise((resolve, reject) => call.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
  const server = scripted({ config: () => configAnswer('translation'), compute: hang });
  const bhashini = createBhashini({ userID: 'u', ulcaApiKey: 'k', fetchImpl: server.fetchImpl });
  const controller = new AbortController();
  const pending = failure(bhashini.translate('hello', 'en', 'hi', { signal: controller.signal }));
  setTimeout(() => controller.abort(), 10);
  assert.equal((await pending).code, 'aborted');

  const done = new AbortController();
  done.abort();
  const calls0 = server.calls.length;
  assert.equal((await failure(bhashini.translate('hello', 'en', 'hi', { signal: done.signal }))).code, 'aborted');
  assert.equal(server.calls.length, calls0);
});

// --- descriptors -----------------------------------------------------------------------------

/** An engine context whose fetch sends the production config URL to the mock. */
function context(keys = { bhashiniUser: MOCK_USER, bhashiniKey: MOCK_KEY }, settings = {}) {
  const ctx = {
    store: { get: (path) => settings[path] },
    keys: () => keys,
    fetchImpl: (url, init) => fetch(String(url) === BHASHINI_CONFIG_URL ? mock.configUrl : url, init),
    audioContext: () => null,
    onProgress() {},
  };
  return { ctx, keys, settings };
}

test('engines: three descriptors, all Bhashini-bound', () => {
  assert.deepEqual(engines.map((engine) => `${engine.kind}:${engine.id}`), ['stt:bhashini', 'mt:bhashini', 'tts:bhashini']);
  for (const engine of engines) {
    assert.equal(engine.where, 'bhashini');
    assert.deepEqual(engine.needs, ['bhashini']);
    assert.equal(typeof engine.create, 'function');
  }
  const [stt, mt, tts] = engines;
  assert.deepEqual(stt.modes, { transcribe: true });
  assert.equal(stt.supports('hi'), true);
  assert.equal(stt.supports('fr'), false);
  assert.equal(stt.supports('auto'), false);
  assert.equal(mt.supports('en', 'hi'), true);
  assert.equal(mt.supports('hi', 'ta'), true);
  assert.equal(mt.supports('auto', 'hi'), true);
  assert.equal(mt.supports('en', 'fr'), false);
  assert.equal(mt.supports('fr', 'hi'), false);
  assert.equal(tts.routable, true);
  assert.equal(tts.supports('ta'), true);
  assert.equal(tts.supports('es'), false);
});

test('stt engine: { text, lang }', async () => {
  const { ctx } = context();
  const stt = engines[0].create(ctx);
  const audio = tone(0.5);
  assert.deepEqual(await stt.transcribe(audio, 'ta'), { text: `mock transcript ${44 + audio.length * 2}B`, lang: 'ta' });
});

test('mt engine: { text, detected }; auto is resolved on the device before anything is sent', async () => {
  const { ctx } = context();
  const mt = engines[1].create(ctx);
  assert.deepEqual(await mt.translate('Where is the station?', 'en', 'hi'), { text: '[hi] Where is the station?', detected: 'en' });

  const from = mock.stats().log.length;
  assert.deepEqual(await mt.translate('நிலையம் எங்கே இருக்கிறது?', 'auto', 'hi'), { text: '[hi] நிலையம் எங்கே இருக்கிறது?', detected: 'ta' });
  assert.ok(logSince(from).includes('translation: ta→hi "நிலையம் எங்கே இருக்கிறது?"'));

  assert.deepEqual(await mt.translate('', 'auto', 'hi'), { text: '' });
  const thai = await failure(mt.translate('สถานีอยู่ที่ไหน', 'auto', 'hi'));
  assert.equal(thai.code, 'unsupported-language');
});

test('engines of one store share a client, and a changed credential replaces it', async () => {
  const { ctx, keys } = context();
  const [stt, mt] = [engines[0].create(ctx), engines[1].create(ctx)];
  const before0 = mock.stats().config;
  await mt.translate('one', 'en', 'bn');
  await engines[1].create(ctx).translate('two', 'en', 'bn');
  assert.equal(mock.stats().config - before0, 1, 'a second engine object reuses the cached pipeline');

  keys.bhashiniKey = 'revoked';
  assert.equal((await failure(mt.translate('three', 'en', 'bn'))).code, 'key-invalid');
  keys.bhashiniKey = '';
  assert.equal((await failure(stt.transcribe(tone(0.3), 'hi'))).code, 'key-missing');
  keys.bhashiniKey = MOCK_KEY;
  assert.equal((await mt.translate('four', 'en', 'bn')).text, '[bn] four');
});

test('tts engine: synthesizes, then plays through the shared audio player with the routing it was given', async () => {
  const played = [];
  useAudioPlayer(async (bytes, opts) => { played.push({ bytes, opts }); });
  try {
    const audioContext = { fake: 'context' };
    const destination = { fake: 'node' };
    const { ctx, settings } = context();
    ctx.audioContext = () => audioContext;
    const tts = engines[2].create(ctx);

    const from = mock.stats().log.length;
    await tts.speak('नमस्ते', 'hi', { destination, rate: 1.2 });
    assert.equal(played.length, 1);
    assert.equal(String.fromCharCode(...played[0].bytes.subarray(0, 4)), 'RIFF');
    assert.equal(played[0].opts.context, audioContext);
    assert.equal(played[0].opts.destination, destination);
    assert.equal(played[0].opts.rate, 1.2);
    assert.ok(played[0].opts.signal instanceof AbortSignal);
    assert.ok(logSince(from).includes('tts: lang=hi gender=female "नमस्ते"'));

    // The voice: the call's, else the one saved for the language.
    await tts.speak('नमस्ते', 'hi', { voice: 'male' });
    settings['audio.voices'] = { ta: 'male' };
    await tts.speak('வணக்கம்', 'ta');
    const lines = logSince(from);
    assert.ok(lines.includes('tts: lang=hi gender=male "नमस्ते"'));
    assert.ok(lines.includes('tts: lang=ta gender=male "வணக்கம்"'));

    const count = played.length;
    await tts.speak('   ', 'hi');
    assert.equal(played.length, count, 'nothing to say, nothing played');
    assert.equal((await failure(tts.speak('hola', 'es'))).code, 'unsupported-language');
  } finally {
    useAudioPlayer(null);
  }
});

test('tts engine: cancel() and an aborted signal end speak() quietly; a playback failure is reported', async () => {
  const { ctx } = context();
  const tts = engines[2].create(ctx);
  try {
    // Playback that lasts until it is aborted.
    let started = 0;
    useAudioPlayer((bytes, opts) => new Promise((resolve, reject) => {
      started++;
      opts.signal.addEventListener('abort', () => reject(new AppError('aborted', 'aborted')));
    }));
    const waitForStart = async (n) => { while (started < n) await new Promise((r) => setTimeout(r, 5)); };

    const speaking = tts.speak('नमस्ते', 'hi');
    await waitForStart(1);
    tts.cancel();
    assert.equal(await speaking, undefined);

    const controller = new AbortController();
    const second = tts.speak('नमस्ते', 'hi', { signal: controller.signal });
    await waitForStart(2);
    controller.abort();
    assert.equal(await second, undefined);

    const gone = new AbortController();
    gone.abort();
    const inference0 = mock.stats().tts;
    assert.equal(await tts.speak('नमस्ते', 'hi', { signal: gone.signal }), undefined);
    assert.equal(mock.stats().tts, inference0, 'already aborted: nothing is synthesized');

    useAudioPlayer(async () => { throw new AppError('tts-failed', 'decode error'); });
    assert.equal((await failure(tts.speak('नमस्ते', 'hi'))).code, 'tts-failed');
  } finally {
    useAudioPlayer(null);
  }
});
