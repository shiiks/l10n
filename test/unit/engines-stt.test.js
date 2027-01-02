import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_WHISPER_MODEL, TRANSFORMERS_URL, WHISPER_MODELS,
  appCodeForWhisper, cleanTranscript, collapseRepeats, createWhisper, detectWhisperLanguage, engines as whisperEngines, whisperCode,
} from '../../web/js/engines/stt-whisper.js';
import { AUTO_TRANSCRIPT_SCHEMA, MAX_SAMPLES, buildTranscribePrompt, createGeminiStt, engines as geminiEngines } from '../../web/js/engines/stt-gemini.js';
import { GEMINI_BASE_URL, GEMINI_MODEL, resetLlmState } from '../../web/js/engines/llm.js';

// --- helpers ---------------------------------------------------------------------------------

/** Speech-level audio: a 220 Hz tone at 16 kHz. */
const voice = (seconds = 1, level = 0.3) => Float32Array.from({ length: Math.round(16000 * seconds) }, (_, i) => Math.sin((2 * Math.PI * 220 * i) / 16000) * level);

async function failure(promise) {
  try { await promise; } catch (err) { return err; }
  assert.fail('expected a rejection');
}

const silenced = async (fn) => {
  const { warn } = console;
  console.warn = () => {};
  try { return await fn(); } finally { console.warn = warn; }
};

/** Whisper's language tokens, as in `model.generation_config.lang_to_id` (ids of the multilingual models). */
const LANG_TO_ID = { '<|en|>': 50259, '<|zh|>': 50260, '<|de|>': 50261, '<|es|>': 50262, '<|fr|>': 50265, '<|pt|>': 50267, '<|hi|>': 50276, '<|ta|>': 50287 };
const VOCAB = 51865;

/**
 * A stand-in for the transformers.js module: `pipeline()` returns a callable with `.model` and `.processor`,
 * like the real automatic-speech-recognition pipeline.
 * @param {Object} [script]
 * @param {(audio: Float32Array, options: any) => any} [script.say]      the pipeline's answer
 * @param {Record<string, number>} [script.scores]                       language token → logit for the detection step
 * @param {(device: string) => void} [script.onBuild]                    called for every pipeline() call (may throw)
 * @param {boolean} [script.bare]                                        a pipeline without model/processor (no detection)
 */
function fakeLibrary(script = {}) {
  const log = { loads: 0, builds: [], calls: [], forward: [], active: 0, maxActive: 0 };
  class Tensor {
    constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; }
  }
  const lib = {
    Tensor,
    async pipeline(task, model, options) {
      log.builds.push({ task, model, device: options.device });
      options.progress_callback?.({ status: 'initiate', file: 'config.json' });
      options.progress_callback?.({ status: 'progress', file: 'onnx/encoder_model.onnx', progress: 50, loaded: 500, total: 1000 });
      script.onBuild?.(options.device);
      options.progress_callback?.({ status: 'progress', file: 'onnx/encoder_model.onnx', progress: 100, loaded: 1000, total: 1000 });
      options.progress_callback?.({ status: 'ready', task, model });
      const asr = async (audio, opts) => {
        log.active++;
        log.maxActive = Math.max(log.maxActive, log.active);
        await new Promise((resolve) => setTimeout(resolve, 2));
        log.active--;
        log.calls.push({ samples: audio.length, opts });
        return script.say ? script.say(audio, opts) : { text: ' hello world ' };
      };
      if (!script.bare) {
        asr.processor = async (audio) => ({ input_features: { samples: audio.length } });
        asr.model = Object.assign(async (inputs) => {
          log.forward.push(inputs);
          const data = new Float32Array(VOCAB).fill(-10);
          for (const [token, score] of Object.entries(script.scores || { '<|en|>': 5 })) data[LANG_TO_ID[token]] = score;
          data[1234] = 99;   // an ordinary word token scoring higher than any language must not win
          return { logits: { data, dims: [1, 1, VOCAB] } };
        }, { generation_config: { lang_to_id: LANG_TO_ID, decoder_start_token_id: 50258 } });
      }
      return asr;
    },
  };
  return { lib, log, loadLibrary: async () => { log.loads++; return lib; } };
}

const whisper = (script, extra = {}) => {
  const fake = fakeLibrary(script);
  return { ...fake, stt: createWhisper({ loadLibrary: fake.loadLibrary, pickDevice: async () => 'wasm', ...extra }) };
};

beforeEach(() => resetLlmState());

// =============================================================================================
// Whisper
// =============================================================================================

test('whisper: the library is the build v1 pinned, and the three models map to their repositories', () => {
  assert.equal(TRANSFORMERS_URL, 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.1');
  assert.deepEqual({ ...WHISPER_MODELS }, { tiny: 'Xenova/whisper-tiny', base: 'Xenova/whisper-base', small: 'Xenova/whisper-small' });
  assert.equal(DEFAULT_WHISPER_MODEL, 'base');
});

test('whisper: transcribes with the language’s Whisper code, as v1 did', async () => {
  const { stt, log } = whisper({ say: () => ({ text: ' स्टेशन कहाँ है? ' }) });
  const out = await stt.transcribe(voice(1), 'hi');
  assert.deepEqual(out, { text: 'स्टेशन कहाँ है?', lang: 'hi' });
  assert.deepEqual(log.builds, [{ task: 'automatic-speech-recognition', model: 'Xenova/whisper-base', device: 'wasm' }]);
  assert.deepEqual(log.calls, [{ samples: 16000, opts: { language: 'hi', task: 'transcribe', chunk_length_s: 30 } }]);
  assert.equal(log.forward.length, 0, 'no detection step when the language is given');

  await stt.transcribe(voice(0.5), 'zh-Hant');
  assert.equal(log.calls[1].opts.language, 'zh');
  await stt.transcribe(voice(0.5), 'pt-BR');
  assert.equal(log.calls[2].opts.language, 'pt');
});

test('whisper: the model is loaded once, however many callers ask at the same time', async () => {
  const { stt, log } = whisper();
  const results = await Promise.all([stt.transcribe(voice(0.3), 'en'), stt.transcribe(voice(0.3), 'en'), stt.preload(), stt.transcribe(voice(0.3), 'hi')]);
  assert.equal(log.loads, 1);
  assert.equal(log.builds.length, 1);
  assert.equal(results[0].text, 'hello world');
  assert.equal(log.maxActive, 1, 'inferences run one at a time');
  assert.equal(log.calls.length, 3);
});

test('whisper: the model follows the setting; unknown values fall back to base', async () => {
  let choice = 'tiny';
  const { stt, log } = whisper({}, { model: () => choice });
  await stt.transcribe(voice(0.3), 'en');
  choice = 'small';
  await stt.transcribe(voice(0.3), 'en');
  choice = 'small';
  await stt.transcribe(voice(0.3), 'en');
  choice = 'enormous';
  await stt.transcribe(voice(0.3), 'en');
  choice = 'onnx-community/whisper-large-v3-turbo';
  await stt.transcribe(voice(0.3), 'en');
  choice = '';
  await stt.transcribe(voice(0.3), 'en');
  assert.deepEqual(log.builds.map((build) => build.model), [
    'Xenova/whisper-tiny', 'Xenova/whisper-small', 'Xenova/whisper-base', 'onnx-community/whisper-large-v3-turbo',
  ]);
});

test('whisper: WebGPU when there is an adapter, WASM when it fails to start', async () => {
  const gpu = whisper({}, { pickDevice: async () => 'webgpu' });
  await gpu.stt.transcribe(voice(0.3), 'en');
  assert.deepEqual(gpu.log.builds.map((build) => build.device), ['webgpu']);
  assert.equal(gpu.stt.device, 'webgpu');

  const broken = whisper({ onBuild: (device) => { if (device === 'webgpu') throw new Error('no adapter after all'); } }, { pickDevice: async () => 'webgpu' });
  assert.equal(broken.stt.device, null);
  const out = await silenced(() => broken.stt.transcribe(voice(0.3), 'en'));
  assert.equal(out.text, 'hello world');
  assert.deepEqual(broken.log.builds.map((build) => build.device), ['webgpu', 'wasm']);
  assert.equal(broken.stt.device, 'wasm');
});

test('whisper: a failed load is reported and can be retried', async () => {
  let online = false;
  const fake = fakeLibrary();
  const stt = createWhisper({
    loadLibrary: async () => { if (!online) throw new TypeError('Failed to fetch dynamically imported module'); return fake.lib; },
    pickDevice: async () => 'wasm',
  });
  const [first, second] = await Promise.all([failure(stt.transcribe(voice(0.3), 'en')), failure(stt.transcribe(voice(0.3), 'en'))]);
  assert.equal(first.code, 'network');
  assert.equal(second.code, 'network');
  assert.deepEqual(first.data, { engine: 'whisper', model: 'Xenova/whisper-base' });
  online = true;
  assert.equal((await stt.transcribe(voice(0.3), 'en')).text, 'hello world');

  const unfit = whisper({ onBuild: () => { throw new Error('Aborted(). Build with -sASSERTIONS for more info.'); } });
  assert.equal((await failure(unfit.stt.transcribe(voice(0.3), 'en'))).code, 'not-supported');
  assert.equal(unfit.log.builds.length, 1, 'WASM failing has nothing to fall back to');

  const blocked = whisper({ onBuild: () => { throw new Error('Unauthorized access to file: "https://huggingface.co/…"'); } });
  assert.equal((await failure(blocked.stt.transcribe(voice(0.3), 'en'))).code, 'network');

  const odd = createWhisper({ loadLibrary: async () => ({}), pickDevice: async () => 'wasm' });
  assert.equal((await failure(odd.transcribe(voice(0.3), 'en'))).code, 'not-supported');
});

test('whisper: download progress per file, then ready', async () => {
  const seen = [];
  const { stt } = whisper({}, { model: () => 'tiny', onProgress: (info) => seen.push(info) });
  await stt.preload();
  assert.deepEqual(seen, [
    { engine: 'whisper', model: 'Xenova/whisper-tiny', file: 'onnx/encoder_model.onnx', loaded: 500, total: 1000, progress: 0.5 },
    { engine: 'whisper', model: 'Xenova/whisper-tiny', file: 'onnx/encoder_model.onnx', loaded: 1000, total: 1000, progress: 1 },
    { engine: 'whisper', model: 'Xenova/whisper-tiny', progress: 1 },
  ]);
});

test('whisper: languages it does not know, and audio too short to hold a word', async () => {
  const { stt, log } = whisper();
  const err = await failure(stt.transcribe(voice(0.3), 'x-unknown'));
  assert.equal(err.code, 'unsupported-language');
  assert.deepEqual(err.data, { engine: 'whisper', lang: 'x-unknown' });
  assert.deepEqual(await stt.transcribe(new Float32Array(100), 'hi'), { text: '', lang: 'hi' });
  assert.deepEqual(await stt.transcribe(new Float32Array(0), 'auto'), { text: '', lang: '' });
  assert.equal(log.loads, 0, 'nothing was loaded for either');
});

test('whisper auto: the language is the most likely language token, and it is passed to the transcription', async () => {
  const { stt, log } = whisper({ scores: { '<|en|>': 2, '<|hi|>': 7, '<|ta|>': 3 }, say: () => ({ text: 'नमस्ते' }) });
  const out = await stt.transcribe(voice(1), 'auto');
  assert.deepEqual(out, { text: 'नमस्ते', lang: 'hi' });
  assert.equal(log.calls[0].opts.language, 'hi');
  const [step] = log.forward;
  assert.deepEqual(step.input_features, { samples: 16000 });
  assert.equal(step.decoder_input_ids.type, 'int64');
  assert.deepEqual([...step.decoder_input_ids.data], [50258n], 'one decoder step after <|startoftranscript|>');
  assert.deepEqual(step.decoder_input_ids.dims, [1, 1]);
});

test('whisper auto: candidates restrict the choice; a single candidate needs no detection', async () => {
  const both = whisper({ scores: { '<|en|>': 2, '<|hi|>': 7, '<|ta|>': 6, '<|es|>': 9 }, say: () => ({ text: 'வணக்கம்' }) });
  const out = await both.stt.transcribe(voice(1), 'auto', { candidates: ['en', 'ta'] });
  assert.equal(out.lang, 'ta', 'Spanish and Hindi score higher but are not expected');
  assert.equal(both.log.calls[0].opts.language, 'ta');

  const one = whisper({ scores: { '<|es|>': 9 } });
  const single = await one.stt.transcribe(voice(1), 'auto', { candidates: ['hi'] });
  assert.equal(single.lang, 'hi');
  assert.equal(one.log.forward.length, 0);
  assert.equal(one.log.calls[0].opts.language, 'hi');
});

test('whisper auto: only the first 30 s are looked at to find the language', async () => {
  const { stt, log } = whisper({ scores: { '<|fr|>': 4 } });
  await stt.transcribe(voice(31, 0.2), 'auto');
  assert.deepEqual(log.forward[0].input_features, { samples: 30 * 16000 });
  assert.equal(log.calls[0].samples, 31 * 16000, 'the whole chunk is transcribed');
});

test('whisper auto: app codes that share a Whisper code are told apart by candidates, then by the text', async () => {
  assert.equal(appCodeForWhisper('hi'), 'hi');
  assert.equal(appCodeForWhisper('zh', ['en', 'zh-Hant']), 'zh-Hant');
  assert.equal(appCodeForWhisper('zh', [], '車站在哪裡？請問'), 'zh-Hant');
  assert.equal(appCodeForWhisper('zh', [], '车站在哪里？请问'), 'zh-Hans');
  assert.equal(appCodeForWhisper('pt', ['pt-PT', 'en']), 'pt-PT');
  assert.ok(['pt-BR', 'pt-PT'].includes(appCodeForWhisper('pt')));
  assert.equal(appCodeForWhisper('xx'), 'xx', 'a code the registry does not list is passed through');

  const { stt } = whisper({ scores: { '<|zh|>': 8 }, say: () => ({ text: '車站在哪裡？請問' }) });
  assert.equal((await stt.transcribe(voice(1), 'auto')).lang, 'zh-Hant');
});

test('whisper auto: when the library cannot tell, the language is guessed from the text', async () => {
  const bare = whisper({ bare: true, say: () => ({ text: 'स्टेशन कहाँ है?' }) });
  const out = await bare.stt.transcribe(voice(1), 'auto');
  assert.deepEqual(out, { text: 'स्टेशन कहाँ है?', lang: 'hi' });
  assert.equal(bare.log.calls[0].opts.language, null);

  const restricted = whisper({ bare: true, say: () => ({ text: 'மிக்க நன்றி நண்பரே' }) });
  assert.equal((await restricted.stt.transcribe(voice(1), 'auto', { candidates: ['en', 'ta'] })).lang, 'ta');

  const silent = whisper({ bare: true, say: () => ({ text: ' [BLANK_AUDIO] ' }) });
  assert.deepEqual(await silent.stt.transcribe(voice(1), 'auto'), { text: '', lang: '' });

  // A detection step that throws must not cost the transcript.
  const fake = fakeLibrary({ say: () => ({ text: 'Where is the station?' }) });
  const stt = createWhisper({
    loadLibrary: async () => ({ ...fake.lib, Tensor: class { constructor() { throw new Error('no BigInt64Array here'); } } }),
    pickDevice: async () => 'wasm',
  });
  const survived = await silenced(() => stt.transcribe(voice(1), 'auto'));
  assert.deepEqual(survived, { text: 'Where is the station?', lang: 'en' });
});

test('detectWhisperLanguage: null for a pipeline without the needed parts', async () => {
  const { lib } = fakeLibrary();
  assert.equal(await detectWhisperLanguage(async () => ({}), lib, voice(0.5)), null);
  const asr = await lib.pipeline('automatic-speech-recognition', 'm', {});
  assert.equal(await detectWhisperLanguage(asr, {}, voice(0.5)), null, 'no Tensor class');
  assert.equal(await detectWhisperLanguage(asr, lib, voice(0.5)), 'en');
  assert.equal(await detectWhisperLanguage(asr, lib, voice(0.5), ['de', 'fr']), 'de', 'ties go to the first allowed token');
});

test('cleanTranscript drops what Whisper makes up for silence and noise', () => {
  for (const noise of ['[Music]', '(applause)', ' [BLANK_AUDIO] ', '(upbeat music)', '...', '♪♪', '♪ ♪ ♪', '', '   ', null, undefined, '。']) {
    assert.equal(cleanTranscript(noise), '', String(noise));
  }
  for (const phrase of ['Thank you.', 'thank you', 'Thanks for watching!', 'you', 'You', 'ご視聴ありがとうございました']) {
    assert.equal(cleanTranscript(phrase), '', phrase);
    assert.equal(cleanTranscript(phrase, { quiet: true }), '', phrase);
    assert.equal(cleanTranscript(phrase, { quiet: false }), phrase, `${phrase} — said aloud, it is speech`);
  }
  for (const speech of ['Thank you very much.', 'Where is the station?', 'धन्यवाद', '(and then) he left', 'You are right', '[1] first item and more']) {
    assert.equal(cleanTranscript(speech), speech);
  }
  assert.equal(cleanTranscript('  padded  '), 'padded');
});

test('collapseRepeats undoes decoding loops and leaves ordinary repetition and numbers alone', () => {
  // Output of whisper-tiny (q8, WASM) on a Hindi FLEURS clip, 2027-01-02 — shortened.
  assert.equal(collapseRepeats(`${'7th, '.repeat(150)}7th,`), '7th,');
  // The same failure on a Tamil clip: two loops, one after the other.
  const tamil = `இது நான் ${'என்று திரும்பில் '.repeat(20)}${'என்பில் '.repeat(12)}என்பில`;
  assert.equal(collapseRepeats(tamil), 'இது நான் என்று திரும்பில் என்பில');
  assert.equal(collapseRepeats('駅はどこですか。'.repeat(6)), '駅はどこですか。', 'scripts without spaces');
  assert.equal(collapseRepeats('and then and then and then and then we left'), 'and then we left');

  for (const fine of [
    'no, no, no',                                      // three times is emphasis
    'It costs 100000000 rupees',                       // digits are never a loop
    '1 1 1 1 1 1',
    'very very good, very very good',
    'The station is far. The station is near.',
    'ha ha',
    '',
  ]) assert.equal(collapseRepeats(fine), fine, fine);
  assert.equal(cleanTranscript(`${'Thank you. '.repeat(30)}`), '', 'a loop of a stock phrase is still a hallucination');
  assert.equal(cleanTranscript(`So ${'okay '.repeat(9)}let us go`), 'So okay let us go');
});

test('whisper: stock phrases are dropped for near-silent audio only', async () => {
  const thanks = { say: () => ({ text: ' Thank you. ' }) };
  const loud = await whisper(thanks).stt.transcribe(voice(1, 0.3), 'en');
  assert.equal(loud.text, 'Thank you.', 'a clearly audible "Thank you." is kept');
  const hiss = await whisper(thanks).stt.transcribe(voice(1, 0.004), 'en');
  assert.equal(hiss.text, '', 'the same words from near silence are a hallucination');
  const music = await whisper({ say: () => ({ text: '[Music]' }) }).stt.transcribe(voice(1, 0.3), 'en');
  assert.equal(music.text, '', 'annotations are dropped at any level');
});

test('whisper: a chunked answer (array) is joined', async () => {
  const { stt } = whisper({ say: () => [{ text: 'first part' }, { text: 'second part' }] });
  assert.equal((await stt.transcribe(voice(1), 'en')).text, 'first part second part');
});

test('whisper descriptor', async () => {
  assert.equal(whisperEngines.length, 1);
  const [engine] = whisperEngines;
  assert.equal(engine.id, 'whisper');
  assert.equal(engine.kind, 'stt');
  assert.equal(engine.where, 'device');
  assert.equal(engine.needs, undefined);
  assert.deepEqual(engine.modes, { transcribe: true, auto: true });
  assert.equal(engine.available(), true);
  assert.equal(engine.supports('auto'), true);
  assert.equal(engine.supports('hi'), true);
  assert.equal(engine.supports('zh-Hant'), true);
  assert.equal(engine.supports('x-unknown'), false);
  assert.equal(whisperCode('hi'), 'hi');
  assert.equal(whisperCode('auto'), '');

  const instance = engine.create({ store: { get: () => 'tiny' }, keys: () => ({}), fetchImpl: undefined, audioContext: () => null, onProgress() {} });
  assert.equal(typeof instance.transcribe, 'function');
  assert.equal(typeof instance.preload, 'function');
  assert.equal(instance.device, null);
});

// =============================================================================================
// Gemini
// =============================================================================================

function geminiFetch(...answers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    const next = answers.length > 1 ? answers.shift() : answers[0];
    return next instanceof Response ? next : new Response(JSON.stringify(next), { status: 200 });
  };
  return { fetchImpl, calls };
}
const geminiSays = (text) => ({
  candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 6 }, modelVersion: GEMINI_MODEL,
});
const gemini = (fetchImpl, extra = {}) => createGeminiStt({ apiKey: () => 'AIza-test', fetchImpl, retries: 0, backoffMs: 1, timeoutMs: 500, ...extra });

test('gemini stt: inline 16 kHz WAV first, then the instruction naming the language', async () => {
  const { fetchImpl, calls } = geminiFetch(geminiSays(' स्टेशन कहाँ है? '));
  const audio = voice(1);
  const out = await gemini(fetchImpl).transcribe(audio, 'hi');
  assert.deepEqual(out, { text: 'स्टेशन कहाँ है?', lang: 'hi', usage: { input: 50, output: 6 } });

  const [call] = calls;
  assert.equal(call.url, `${GEMINI_BASE_URL}/models/${GEMINI_MODEL}:generateContent`);
  assert.equal(call.headers['x-goog-api-key'], 'AIza-test');
  const [{ role, parts }] = call.body.contents;
  assert.equal(role, 'user');
  assert.equal(parts.length, 2);
  assert.equal(parts[0].inline_data.mime_type, 'audio/wav');
  const wav = Buffer.from(parts[0].inline_data.data, 'base64');
  assert.equal(wav.length, 44 + audio.length * 2);
  assert.equal(wav.subarray(0, 4).toString(), 'RIFF');
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt16LE(22), 1, 'mono');
  assert.match(parts[1].text, /^Transcribe the Hindi \(hi\) speech in this audio verbatim\./);
  assert.match(parts[1].text, /Do not translate/);
  assert.match(parts[1].text, /Reply with ONLY the transcript\. If there is no speech, reply with nothing\.$/);
  assert.equal(call.body.generationConfig.responseMimeType, undefined, 'plain text when the language is given');
  assert.ok(call.body.generationConfig.maxOutputTokens >= 1024);
});

test('gemini stt auto: strict JSON { text, lang } with the schema; the language comes back as an app code', async () => {
  const { fetchImpl, calls } = geminiFetch(
    geminiSays('{"text":"நிலையம் எங்கே?","lang":"ta-IN"}'),
    geminiSays('{"text":"","lang":""}'),
    geminiSays('{"text":"Olá, tudo bem?","lang":"pt"}'),
    geminiSays('Just the words, no JSON'),
    geminiSays('{"text":"[music]","lang":"en"}'),
  );
  const stt = gemini(fetchImpl);
  const tamil = await stt.transcribe(voice(1), 'auto', { candidates: ['en', 'ta'] });
  assert.equal(tamil.text, 'நிலையம் எங்கே?');
  assert.equal(tamil.lang, 'ta');
  assert.equal(calls[0].body.generationConfig.responseMimeType, 'application/json');
  assert.deepEqual(calls[0].body.generationConfig.responseJsonSchema, AUTO_TRANSCRIPT_SCHEMA);
  const prompt = calls[0].body.contents[0].parts[1].text;
  assert.match(prompt, /most likely using one of: English \(en\), Tamil \(ta\)\./);
  assert.match(prompt, /\{"text": "<the transcript>", "lang": "<BCP 47 code of the language spoken>"\}/);

  assert.deepEqual(await stt.transcribe(voice(1), 'auto'), { text: '', lang: '', usage: { input: 50, output: 6 } });
  assert.equal((await stt.transcribe(voice(1), 'auto')).lang, 'pt-BR');
  assert.deepEqual(await stt.transcribe(voice(1), 'auto'), { text: 'Just the words, no JSON', lang: '', usage: { input: 50, output: 6 } });
  assert.deepEqual(await stt.transcribe(voice(1), 'auto'), { text: '', lang: '', usage: { input: 50, output: 6 } }, 'an annotation is not speech');
});

test('gemini stt: annotations are dropped, but "Thank you." is speech', async () => {
  const { fetchImpl } = geminiFetch(geminiSays('(silence)'), geminiSays('Thank you.'), geminiSays(''));
  const stt = gemini(fetchImpl);
  assert.equal((await stt.transcribe(voice(1), 'en')).text, '');
  assert.equal((await stt.transcribe(voice(1), 'en')).text, 'Thank you.');
  assert.equal((await stt.transcribe(voice(1), 'en')).text, '');
});

test('gemini stt: no request for audio too short to hold a word; very long audio is capped', async () => {
  const { fetchImpl, calls } = geminiFetch(geminiSays('ok'));
  const stt = gemini(fetchImpl);
  assert.deepEqual(await stt.transcribe(new Float32Array(500), 'hi'), { text: '', lang: 'hi' });
  assert.deepEqual(await stt.transcribe(null, 'auto'), { text: '', lang: '' });
  assert.equal(calls.length, 0);

  await stt.transcribe(new Float32Array(MAX_SAMPLES + 16000), 'en');
  const wav = Buffer.from(calls[0].body.contents[0].parts[0].inline_data.data, 'base64');
  assert.equal(wav.length, 44 + MAX_SAMPLES * 2);
});

test('gemini stt: prompts', () => {
  assert.match(buildTranscribePrompt('ta'), /Tamil \(ta\)/);
  assert.doesNotMatch(buildTranscribePrompt('ta'), /JSON/);
  assert.match(buildTranscribePrompt('auto'), /in the language it is spoken in/);
  assert.doesNotMatch(buildTranscribePrompt('auto'), /most likely/);
  assert.match(buildTranscribePrompt('auto', ['hi', 'en']), /one of: Hindi \(hi\), English \(en\)/);
});

test('gemini stt: failures are llm.js codes; key and model are read at call time', async () => {
  let key = '';
  let model = '';
  const { fetchImpl, calls } = geminiFetch(
    new Response(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'quota' } }), { status: 429 }),
    geminiSays('hello'),
  );
  const stt = gemini(fetchImpl, { apiKey: () => key, model: () => model });
  assert.equal((await failure(stt.transcribe(voice(0.5), 'en'))).code, 'key-missing');
  key = 'AIza-later';
  const limited = await failure(stt.transcribe(voice(0.5), 'en'));
  assert.equal(limited.code, 'quota');
  assert.equal(limited.data.engine, 'gemini');
  model = 'gemini-helium';
  assert.equal((await stt.transcribe(voice(0.5), 'en')).text, 'hello');
  assert.ok(calls[1].url.endsWith('/models/gemini-helium:generateContent'));
  assert.equal(calls[1].headers['x-goog-api-key'], 'AIza-later');
});

test('gemini stt descriptor', async () => {
  assert.equal(geminiEngines.length, 1);
  const [engine] = geminiEngines;
  assert.equal(engine.id, 'gemini');
  assert.equal(engine.kind, 'stt');
  assert.equal(engine.where, 'gemini');
  assert.deepEqual(engine.needs, ['gemini']);
  assert.deepEqual(engine.modes, { transcribe: true, auto: true });
  assert.equal(engine.supports('auto'), true);
  assert.equal(engine.supports('hi'), true);
  assert.equal(engine.supports('x-unknown'), false);

  const { fetchImpl, calls } = geminiFetch(geminiSays('bonjour'));
  const settings = { 'engines.geminiModel': 'gemini-helium' };
  const instance = engine.create({ store: { get: (path) => settings[path] }, keys: () => ({ gemini: ' AIza-user ' }), fetchImpl, audioContext: () => null, onProgress() {} });
  assert.deepEqual(await instance.transcribe(voice(0.5), 'fr'), { text: 'bonjour', lang: 'fr', usage: { input: 50, output: 6 } });
  assert.ok(calls[0].url.endsWith('/models/gemini-helium:generateContent'));
  assert.equal(calls[0].headers['x-goog-api-key'], 'AIza-user');
});
