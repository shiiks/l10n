import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  GOOGLE_URL, MAX_CHARS, MYMEMORY_MAX_BYTES, MYMEMORY_URL,
  createGoogleTranslator, engines, fromGoogleCode, parseGoogleResponse, splitText, toGoogleCode,
} from '../../web/js/engines/mt-google.js';

// --- fixtures: answers captured from translate.googleapis.com on 2027-01-01 (client=gtx, dt=t, dt=rm) -----------

/** en → hi, two sentences: one romanization entry for the whole target. */
const EN_HI = [[['रेलवे स्टेशन कितनी दूर है? ', 'How far is the train station? ', null, null, 3, null, null, [[]], [[['458941ec00fd20f22c6168237a5d2eaa', 'en_hi_2023q1.md']]]], ['यह यहां से लगभग 5 मील की दूरी पर है.', 'It is about 5 miles from here.', null, null, 3, null, null, [[]], [[['458941ec00fd20f22c6168237a5d2eaa', 'en_hi_2023q1.md']]]], [null, null, 'railway station kitni door hai? yah yahan se lagbhag 5 meal ki doori par hai.']], null, 'en', null, null, null, 1, [], [['en'], null, [1], ['en']]];
/** hi → en: the romanization is of the SOURCE (index 3). */
const HI_EN = [[['hello how are you? ', 'नमस्ते, आप कैसे हैं? ', null, null, 10], ['How far is the station?', 'स्टेशन कितनी दूर है?', null, null, 3, null, null, [[]], [[['d75654d73a81ccb2a42c80ab85715515', 'hi_en_2023q1.md']]]], [null, null, null, 'namaste, aap kaise han? station kitni door hai?']], null, 'hi', null, null, null, 1, [], [['hi'], null, [1], ['hi']]];
/** en → zh-CN. */
const EN_ZH = [[['车站在哪里？', 'Where is the station?', null, null, 3, null, null, [[]], [[['6ffafab0da7e640be86ac09d0d5e539c', 'en_zh_2023q1.md']]]], [null, null, 'Chēzhàn zài nǎlǐ?']], null, 'en', null, null, null, 1, [], [['en'], null, [1], ['en']]];
/** sl=auto, Japanese input → en. */
const JA_EN = [[['Where is the station?', '駅はどこですか？', null, null, 3, null, null, [[]], [[['8610ded6ae1f9c19659bfa9bcb7344e7', 'ja_en_2023q1.md']]]], [null, null, null, 'Eki wa dokodesu ka?']], null, 'ja', null, null, null, 1, [], [['ja'], null, [1], ['ja']]];
/** Line breaks survive inside the sentence entries. */
const MULTILINE = [[['पहली पंक्ति.\n', 'First line.\n', null, null, 3, null, null, [[]], [[['458941ec00fd20f22c6168237a5d2eaa', 'en_hi_2023q1.md'], true]]], ['दूसरी पंक्ति यहाँ.\n\n', 'Second line here.\n\n', null, null, 3, null, null, [[]], [[['458941ec00fd20f22c6168237a5d2eaa', 'en_hi_2023q1.md'], true]]], ['तीसरा पैराग्राफ.', 'Third paragraph.', null, null, 3, null, null, [[]], [[['458941ec00fd20f22c6168237a5d2eaa', 'en_hi_2023q1.md']]]], [null, null, 'pehli pankti.\ndusri pankti yahan.\n\nteesra paragraf.']], null, 'en', null, null, null, 1, [], [['en'], null, [1], ['en']]];
/** sl=auto, "ok" → hi: detection with a confidence below 1. */
const SHORT_AUTO = [[['ठीक है', 'ok', null, null, 10], [null, null, 'theek hai']], null, 'en', null, null, null, 0.9121887, [], [['en'], null, [0.9121887], ['en']]];
/** sl=auto, mixed French + Hindi input → en: no romanization entry at all. */
const MIXED_AUTO = [[['Good morning, how are you doing? ', 'Bonjour, comment allez-vous? ', null, null, 10], ['मैं ठीक हूँ।', 'मैं ठीक हूँ।', null, null, 3, null, null, [[]], [[['8735bd792ef0a942ca930eb98ea0a745', 'fr_en_2023q1.md']]]]], null, 'fr', null, null, null, 0.7249845, [], [['fr'], null, [0.7249845], ['fr']]];
/** Empty input. */
const EMPTY = [[['', '', null, null, 5]], null, 'en', null, null, null, 0, [], [['en'], null, [0], ['en']]];
/** What the endpoint answers once it rate-limits an address: a redirect to google.com/sorry (body captured). */
const SORRY_HTML = '<HTML><HEAD><meta http-equiv="content-type" content="text/html;charset=utf-8">\n<TITLE>302 Moved</TITLE></HEAD><BODY>\n<H1>302 Moved</H1>\nThe document has moved\n<A HREF="https://www.google.com/sorry/index?continue=https://translate.googleapis.com/translate_a/single">here</A>.\n</BODY></HTML>\n';
/** MyMemory with the daily allowance used up (captured 2027-01-01; HTTP 429). */
const MYMEMORY_QUOTA = { responseData: { translatedText: 'MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS FOR TODAY. NEXT AVAILABLE IN  24 HOURS 00 MINUTES 00 SECONDS VISIT HTTPS://MYMEMORY.TRANSLATED.NET/DOC/USAGELIMITS.PHP TO TRANSLATE MORE' }, quotaFinished: null, mtLangSupported: null, responseDetails: 'MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS FOR TODAY. NEXT AVAILABLE IN  24 HOURS 00 MINUTES 00 SECONDS VISIT HTTPS://MYMEMORY.TRANSLATED.NET/DOC/USAGELIMITS.PHP TO TRANSLATE MORE', responseStatus: 429, responderId: null, exception_code: null, matches: '' };
/** MyMemory success — the documented shape (not captured: the allowance was used up when the fixtures were taken). */
const myMemoryOk = (text) => ({ responseData: { translatedText: text, match: 0.85 }, quotaFinished: false, responseDetails: '', responseStatus: 200, matches: [] });
/** MyMemory's answer to an unknown language code (documented shape, HTTP 200 with responseStatus 403). */
const MYMEMORY_BAD_LANG = { responseData: { translatedText: "'XX' IS AN INVALID TARGET LANGUAGE . EXAMPLE: LANGPAIR=EN|IT USING 2 LETTER ISO OR RFC3066 LIKE ZH-CN. ALMOST ALL LANGUAGES SUPPORTED BUT SOME MAY HAVE NO CONTENT" }, responseDetails: "'XX' IS AN INVALID TARGET LANGUAGE . EXAMPLE: LANGPAIR=EN|IT USING 2 LETTER ISO OR RFC3066 LIKE ZH-CN. ALMOST ALL LANGUAGES SUPPORTED BUT SOME MAY HAVE NO CONTENT", responseStatus: '403', matches: '' };

// --- helpers -------------------------------------------------------------------------------------------------

const json = (body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

/**
 * A fetch that routes by service and records the requests.
 * @param {{google?: Function|any, mymemory?: Function|any}} routes  a value is the answer; a function gets (text, call)
 */
function fakeFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const address = new URL(String(url));
    const service = address.hostname.includes('mymemory') ? 'mymemory' : 'google';
    const text = service === 'google' ? new URLSearchParams(String(init.body || '')).get('q') : address.searchParams.get('q');
    const call = { service, url: String(url), address, init, text };
    calls.push(call);
    const route = routes[service];
    const answer = typeof route === 'function' ? await route(text, call) : route;
    if (answer === undefined) throw new TypeError('Failed to fetch');
    if (answer instanceof Error) throw answer;
    return answer instanceof Response ? answer : json(answer);
  };
  return { fetchImpl, calls, of: (service) => calls.filter((call) => call.service === service) };
}

async function failure(promise) {
  try { await promise; } catch (err) { return err; }
  assert.fail('expected a rejection');
}

/** Translator that never consults the app's language registry (built-in code tables only). */
const translator = (routes, extra = {}) => {
  const fake = fakeFetch(routes);
  return { ...fake, mt: createGoogleTranslator({ fetchImpl: fake.fetchImpl, languages: null, timeoutMs: 500, ...extra }) };
};

// --- request shape ---------------------------------------------------------------------------------------------

test('sends a CORS-simple POST with the text in the form body, not in the URL', async () => {
  const { mt, calls } = translator({ google: EN_HI });
  await mt.translate('How far is the train station? It is about 5 miles from here.', 'en', 'hi');
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.url, `${GOOGLE_URL}?client=gtx&sl=en&tl=hi&dt=t&dt=rm`);
  assert.equal(call.init.method, 'POST');
  assert.deepEqual(call.init.headers, { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' });
  assert.equal(call.init.body, `q=${encodeURIComponent('How far is the train station? It is about 5 miles from here.')}`);
  assert.ok(!call.url.includes('station'));
});

// --- the positional answer ---------------------------------------------------------------------------------

test('en → hi: translation, romanization of the target, the given source as detected', async () => {
  const { mt } = translator({ google: EN_HI });
  const out = await mt.translate('How far is the train station? It is about 5 miles from here.', 'en', 'hi');
  assert.deepEqual(out, {
    text: 'रेलवे स्टेशन कितनी दूर है? यह यहां से लगभग 5 मील की दूरी पर है.',
    engine: 'google',
    detected: 'en',
    roman: 'railway station kitni door hai? yah yahan se lagbhag 5 meal ki doori par hai.',
    confidence: 1,
  });
});

test('hi → en: the romanization belongs to the source, so `roman` stays unset', async () => {
  const { mt } = translator({ google: HI_EN });
  const out = await mt.translate('नमस्ते, आप कैसे हैं? स्टेशन कितनी दूर है?', 'hi', 'en');
  assert.equal(out.text, 'hello how are you? How far is the station?');
  assert.equal(out.roman, undefined);
  assert.equal(out.sourceRoman, 'namaste, aap kaise han? station kitni door hai?');
  assert.equal(out.detected, 'hi');
});

test('auto: the detected language comes back as an app code, with its confidence', async () => {
  const japanese = translator({ google: JA_EN });
  const ja = await japanese.mt.translate('駅はどこですか？', 'auto', 'en');
  assert.equal(japanese.calls[0].address.searchParams.get('sl'), 'auto');
  assert.equal(ja.text, 'Where is the station?');
  assert.equal(ja.detected, 'ja');
  assert.equal(ja.sourceRoman, 'Eki wa dokodesu ka?');

  const short = await translator({ google: SHORT_AUTO }).mt.translate('ok', 'auto', 'hi');
  assert.deepEqual(short, { text: 'ठीक है', engine: 'google', detected: 'en', roman: 'theek hai', confidence: 0.9121887 });

  const mixed = await translator({ google: MIXED_AUTO }).mt.translate('Bonjour, comment allez-vous? मैं ठीक हूँ।', 'auto', 'en');
  assert.equal(mixed.detected, 'fr');
  assert.equal(mixed.confidence, 0.7249845);
  assert.equal(mixed.roman, undefined);
  assert.equal(mixed.sourceRoman, undefined);
});

test('line breaks and paragraph gaps survive', async () => {
  const { mt } = translator({ google: MULTILINE });
  const out = await mt.translate('First line.\nSecond line here.\n\nThird paragraph.', 'en', 'hi');
  assert.equal(out.text, 'पहली पंक्ति.\nदूसरी पंक्ति यहाँ.\n\nतीसरा पैराग्राफ.');
  assert.equal(out.roman, 'pehli pankti.\ndusri pankti yahan.\n\nteesra paragraf.');
});

test('parseGoogleResponse reads the captured shapes and rejects anything else', () => {
  assert.deepEqual(parseGoogleResponse(EN_ZH), { text: '车站在哪里？', detected: 'en', roman: 'Chēzhàn zài nǎlǐ?', confidence: 1 });
  assert.deepEqual(parseGoogleResponse(EMPTY), { text: '', detected: 'en', confidence: 0 });
  assert.deepEqual(parseGoogleResponse([null, null, 'en']), { text: '', detected: 'en' });
  for (const bad of [undefined, null, {}, 'text', { data: [] }, [['not an entry list']].map(() => 'x'), ['string first']]) {
    assert.throws(() => parseGoogleResponse(bad), (err) => err.code === 'bad-response', JSON.stringify(bad));
  }
});

// --- language codes ----------------------------------------------------------------------------------------

test('app codes map to the endpoint’s codes and back', async () => {
  assert.equal(toGoogleCode('auto', null), 'auto');
  assert.equal(toGoogleCode('zh-Hans', null), 'zh-CN');
  assert.equal(toGoogleCode('zh-Hant', null), 'zh-TW');
  assert.equal(toGoogleCode('he', null), 'iw');
  assert.equal(toGoogleCode('pt-BR', null), 'pt');
  assert.equal(toGoogleCode('pt-PT', null), 'pt-PT');
  assert.equal(toGoogleCode('hi-IN', null), 'hi');
  assert.equal(fromGoogleCode('zh-CN', null), 'zh-Hans');
  assert.equal(fromGoogleCode('iw', null), 'he');
  assert.equal(fromGoogleCode('hi', null), 'hi');

  // The app's language registry wins over the built-in tables.
  const registry = {
    LANGUAGES: [{ code: 'mni-Mtei', s: { gt: 'mni-Mtei' } }, { code: 'fil', s: { gt: 'fil' } }],
    getLang: (code) => registry.LANGUAGES.find((lang) => lang.code === code) || null,
    resolveLang: (tag) => (tag === 'x-odd' ? { code: 'odd' } : null),
  };
  assert.equal(toGoogleCode('fil', registry), 'fil');
  assert.equal(toGoogleCode('fil', null), 'tl');
  assert.equal(fromGoogleCode('mni-Mtei', registry), 'mni-Mtei');
  assert.equal(fromGoogleCode('x-odd', registry), 'odd');

  const { mt, calls } = translator({ google: EN_ZH });
  const out = await mt.translate('Where is the station?', 'en', 'zh-Hans');
  assert.equal(calls[0].address.searchParams.get('tl'), 'zh-CN');
  assert.equal(out.roman, 'Chēzhàn zài nǎlǐ?');
});

// --- shortcuts and the cache -------------------------------------------------------------------------------

test('empty input and same-language pairs never reach the network', async () => {
  const { mt, calls } = translator({ google: EN_HI });
  assert.deepEqual(await mt.translate('   ', 'en', 'hi'), { text: '', engine: 'google' });
  assert.deepEqual(await mt.translate(null, 'auto', 'hi'), { text: '', engine: 'google' });
  assert.deepEqual(await mt.translate('Same words', 'en', 'en'), { text: 'Same words', detected: 'en', engine: 'google' });
  assert.equal(calls.length, 0);
});

test('a repeated request is answered from the cache, as a fresh object', async () => {
  const { mt, calls } = translator({ google: EN_HI });
  const first = await mt.translate('How far?', 'en', 'hi');
  first.text = 'tampered';
  const second = await mt.translate('How far?', 'en', 'hi');
  assert.equal(calls.length, 1);
  assert.equal(second.text, 'रेलवे स्टेशन कितनी दूर है? यह यहां से लगभग 5 मील की दूरी पर है.');
  await mt.translate('How far?', 'en', 'ta');
  await mt.translate('How far?', 'auto', 'hi');
  assert.equal(calls.length, 3, 'another pair is another request');
});

// --- long text ---------------------------------------------------------------------------------------------

test('splitText cuts at sentence boundaries and rebuilds the input exactly', () => {
  const sentence = 'स्टेशन यहाँ से लगभग पाँच मील दूर है और वहाँ पहुँचने में बीस मिनट लगते हैं। ';
  const long = sentence.repeat(60);                       // ~4600 UTF-16 units, as in the captured long-text probe
  const pieces = splitText(long, MAX_CHARS, { lang: 'hi' });
  assert.equal(pieces.length, 3);
  assert.equal(pieces.join(''), long);
  for (const piece of pieces) {
    assert.ok(piece.length <= MAX_CHARS);
    assert.ok(piece.trimEnd().endsWith('।'), 'pieces end where a sentence ends');
  }
  assert.deepEqual(splitText('short', 1800), ['short']);
  assert.deepEqual(splitText('', 1800), []);
});

test('splitText falls back to words, then to code points, and never splits a surrogate pair', () => {
  const words = 'alpha beta gamma delta epsilon zeta eta theta';
  const byWord = splitText(words, 12);
  assert.equal(byWord.join(''), words);
  assert.ok(byWord.every((piece) => piece.length <= 12));
  assert.ok(byWord.length > 3);

  const emoji = '😀'.repeat(10);                          // one unspaced "word" of 20 UTF-16 units
  const byChar = splitText(emoji, 6);
  assert.equal(byChar.join(''), emoji);
  for (const piece of byChar) assert.equal(piece.length % 2, 0, 'whole code points only');

  const bytes = splitText('नमस्ते दुनिया। फिर मिलेंगे।', 30, { measure: (piece) => new TextEncoder().encode(piece).length });
  assert.ok(bytes.every((piece) => new TextEncoder().encode(piece).length <= 30));
  assert.equal(bytes.join(''), 'नमस्ते दुनिया। फिर मिलेंगे।');
});

test('long text goes piece by piece and the answers are stitched back together', async () => {
  const source = Array.from({ length: 90 }, (_, i) => `Sentence number ${i + 1} is here.`).join(' ');
  assert.ok(source.length > MAX_CHARS);
  const { mt, calls } = translator({
    google: (text) => [[[`«${text}»`, text, null, null, 3], [null, null, `r(${text.length})`]], null, 'en', null, null, null, 1],
  });
  const out = await mt.translate(source, 'en', 'hi');
  assert.ok(calls.length >= 2);
  for (const call of calls) assert.ok(call.text.length <= MAX_CHARS);
  assert.equal(calls.map((call) => call.text).join(' '), source, 'every sentence was sent exactly once, in order');
  assert.equal(out.text, calls.map((call) => `«${call.text}»`).join(' '));
  assert.equal(out.roman, calls.map((call) => `r(${call.text.length})`).join(' '));
  assert.equal(out.detected, 'en');
});

test('a romanization with holes is dropped rather than shown partly', async () => {
  const source = Array.from({ length: 90 }, (_, i) => `Sentence number ${i + 1} is here.`).join(' ');
  let n = 0;
  const { mt } = translator({
    google: (text) => (n++ === 0
      ? [[[text, text, null, null, 3], [null, null, 'roman']], null, 'en']
      : [[[text, text, null, null, 3]], null, 'en']),
  });
  const out = await mt.translate(source, 'en', 'hi');
  assert.equal(out.roman, undefined);
});

test('pieces of an unspaced source are joined with spaces in a spaced target, and the reverse', async () => {
  const japanese = '駅はどこですか。'.repeat(8);
  const toEnglish = translator({ google: (text) => [[[`[${text.length}]`, text]], null, 'ja'] }, { maxChars: 20 });
  const en = await toEnglish.mt.translate(japanese, 'ja', 'en');
  assert.equal(en.text, toEnglish.calls.map((call) => `[${call.text.length}]`).join(' '));

  const english = 'Where is it? '.repeat(6).trim();
  const toJapanese = translator({ google: (text) => [[['どこ。', text]], null, 'en'] }, { maxChars: 30 });
  const ja = await toJapanese.mt.translate(english, 'en', 'ja');
  assert.ok(toJapanese.calls.length > 1);
  assert.ok(!ja.text.includes(' '));
});

// --- fallback ----------------------------------------------------------------------------------------------

test('when Google cannot be reached the text goes to MyMemory (text only, not cached)', async () => {
  const { mt, of } = translator({ google: undefined, mymemory: myMemoryOk('स्टेशन कितनी दूर है?') });
  const out = await mt.translate('How far is the station?', 'en', 'hi');
  assert.deepEqual(out, { text: 'स्टेशन कितनी दूर है?', engine: 'mymemory', detected: 'en' });
  const [call] = of('mymemory');
  assert.ok(call.url.startsWith(`${MYMEMORY_URL}?q=`));
  assert.equal(call.address.searchParams.get('q'), 'How far is the station?');
  assert.equal(call.address.searchParams.get('langpair'), 'en|hi');
  assert.equal(call.init.method, 'GET');

  await mt.translate('How far is the station?', 'en', 'hi');
  assert.equal(of('google').length, 2, 'Google is tried again next time');
});

test('the rate-limit page (HTML instead of the array) and HTTP errors also trigger the fallback', async () => {
  for (const google of [json(SORRY_HTML, 200), () => json(SORRY_HTML, 429), () => json('oops', 503), { unexpected: true }]) {
    const { mt, of } = translator({ google, mymemory: myMemoryOk('hola &amp; adi&#243;s &quot;amigo&quot;') });
    const out = await mt.translate('hello & goodbye "friend"', 'en', 'es');
    assert.equal(out.engine, 'mymemory');
    assert.equal(out.text, 'hola & adiós "amigo"', 'HTML entities are decoded');
    assert.equal(of('mymemory').length, 1);
  }
});

test('MyMemory gets app codes mapped, a guessed source for auto, and pieces under its byte limit', async () => {
  const chinese = translator({ google: undefined, mymemory: myMemoryOk('x') });
  await chinese.mt.translate('Where is the station?', 'en', 'zh-Hans');
  assert.equal(chinese.of('mymemory')[0].address.searchParams.get('langpair'), 'en|zh-CN');

  const auto = translator({ google: undefined, mymemory: myMemoryOk('How far is the station?') });
  const out = await auto.mt.translate('स्टेशन कितनी दूर है?', 'auto', 'en');
  assert.equal(auto.of('mymemory')[0].address.searchParams.get('langpair'), 'hi|en', 'the source is guessed on the device');
  assert.equal(out.detected, undefined, 'a guess is not reported as detection');

  const long = 'स्टेशन यहाँ से लगभग पाँच मील दूर है। '.repeat(12);
  const hindi = translator({ google: undefined, mymemory: (text) => myMemoryOk(`<${text.length}>`) });
  const stitched = await hindi.mt.translate(long, 'hi', 'en');
  const sent = hindi.of('mymemory');
  assert.ok(sent.length > 1);
  for (const call of sent) assert.ok(new TextEncoder().encode(call.text).length <= MYMEMORY_MAX_BYTES);
  assert.equal(stitched.text, sent.map((call) => `<${call.text.length}>`).join(' ') + ' ');
});

test('fallback off: the Google failure is reported and MyMemory is never contacted', async () => {
  const off = translator({ google: undefined, mymemory: myMemoryOk('x') }, { fallback: false });
  const err = await failure(off.mt.translate('hello', 'en', 'hi'));
  assert.equal(err.code, 'network');
  assert.equal(err.data.engine, 'google');
  assert.equal(off.of('mymemory').length, 0);
  assert.equal(off.mt.fallbackWhere, null);

  // A function is asked on every call, so a setting can switch the fallback while the app runs.
  let allowed = false;
  const switchable = translator({ google: undefined, mymemory: myMemoryOk('नमस्ते') }, { fallback: () => allowed });
  assert.equal(switchable.mt.fallbackWhere, null);
  assert.equal((await failure(switchable.mt.translate('hello', 'en', 'hi'))).code, 'network');
  allowed = true;
  assert.equal(switchable.mt.fallbackWhere, 'mymemory');
  assert.equal((await switchable.mt.translate('hello', 'en', 'hi')).engine, 'mymemory');

  assert.equal(translator({ google: EN_HI }).mt.fallbackWhere, 'mymemory', 'on by default');
});

// --- error mapping -----------------------------------------------------------------------------------------

test('both services failing: the error says what is most useful', async () => {
  // MyMemory's allowance used up (captured body) → quota.
  const quota = translator({ google: undefined, mymemory: () => json(MYMEMORY_QUOTA, 429) });
  const limited = await failure(quota.mt.translate('hello', 'en', 'hi'));
  assert.equal(limited.code, 'quota');
  assert.equal(limited.data.via, 'mymemory');

  // MyMemory does not know the language → unsupported-language.
  const unknown = translator({ google: undefined, mymemory: MYMEMORY_BAD_LANG });
  const unsupported = await failure(unknown.mt.translate('hello', 'en', 'xx'));
  assert.equal(unsupported.code, 'unsupported-language');
  assert.equal(unsupported.data.lang, 'xx');

  // Neither answers → the primary failure (network), not the fallback's.
  const offline = translator({ google: undefined, mymemory: undefined });
  const down = await failure(offline.mt.translate('hello', 'en', 'hi'));
  assert.equal(down.code, 'network');
  assert.equal(down.data.via, undefined);

  // Google rate-limits with a status, MyMemory is down → quota from Google.
  const both = translator({ google: () => json(SORRY_HTML, 429), mymemory: undefined });
  const googleQuota = await failure(both.mt.translate('hello', 'en', 'hi'));
  assert.equal(googleQuota.code, 'quota');
  assert.equal(googleQuota.data.status, 429);
});

test('HTTP statuses of the Google endpoint map to codes (fallback off)', async () => {
  for (const [status, code] of [[429, 'quota'], [500, 'provider-error'], [503, 'provider-error'], [400, 'bad-request'], [404, 'bad-request']]) {
    const { mt } = translator({ google: () => json('x', status) }, { fallback: false });
    const err = await failure(mt.translate('hello', 'en', 'hi'));
    assert.equal(err.code, code, `HTTP ${status}`);
    assert.equal(err.data.status, status);
  }
  const html = translator({ google: json(SORRY_HTML, 200) }, { fallback: false });
  assert.equal((await failure(html.mt.translate('hello', 'en', 'hi'))).code, 'bad-response');
});

test('abort: no request when already aborted, no fallback when aborted mid-flight; a silent endpoint times out', async () => {
  const hanging = (calls) => (url, init) => new Promise((resolve, reject) => {
    calls.push(String(url));
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });

  const before = new AbortController();
  before.abort();
  const idle = translator({ google: EN_HI });
  assert.equal((await failure(idle.mt.translate('hello', 'en', 'hi', { signal: before.signal }))).code, 'aborted');
  assert.equal(idle.calls.length, 0);

  const seen = [];
  const mt = createGoogleTranslator({ fetchImpl: hanging(seen), languages: null, timeoutMs: 5000 });
  const controller = new AbortController();
  const pending = failure(mt.translate('hello', 'en', 'hi', { signal: controller.signal }));
  setTimeout(() => controller.abort(), 10);
  assert.equal((await pending).code, 'aborted');
  assert.equal(seen.length, 1, 'an aborted request does not go to the fallback');

  const slowCalls = [];
  const slow = createGoogleTranslator({ fetchImpl: hanging(slowCalls), languages: null, timeoutMs: 15, fallback: false });
  assert.equal((await failure(slow.translate('hello', 'en', 'hi'))).code, 'timeout');
});

// --- the engine descriptor ---------------------------------------------------------------------------------

test('engines: the google descriptor', async () => {
  assert.equal(engines.length, 1);
  const [google] = engines;
  assert.equal(google.id, 'google');
  assert.equal(google.kind, 'mt');
  assert.equal(google.where, 'google');
  assert.equal(google.needs, undefined, 'works without a key');

  assert.equal(google.supports('en', 'hi'), true);
  assert.equal(google.supports('auto', 'hi'), true);
  assert.equal(google.supports('hi', 'en'), true);
  assert.equal(google.supports('en', 'auto'), false);
  assert.equal(google.supports('en', 'x-not-a-language'), false);
  assert.equal(google.supports('x-not-a-language', 'en'), false);

  // create(ctx): fetch and the fallback switch are read from the context on every call.
  const fake = fakeFetch({ google: undefined, mymemory: myMemoryOk('नमस्ते') });
  const settings = { 'engines.mtFallback': undefined };
  const ctx = { store: { get: (path) => settings[path] }, keys: () => ({}), fetchImpl: undefined, audioContext: () => null, onProgress() {} };
  const mt = google.create(ctx);
  ctx.fetchImpl = fake.fetchImpl;                     // set after creation, as registry.configure() may do

  assert.equal(mt.fallbackWhere, 'mymemory', 'undefined counts as on');
  assert.equal((await mt.translate('hello', 'en', 'hi')).engine, 'mymemory');

  settings['engines.mtFallback'] = false;
  assert.equal(mt.fallbackWhere, null);
  assert.equal((await failure(mt.translate('hello again', 'en', 'hi'))).code, 'network');
  assert.equal(fake.of('mymemory').length, 1);

  settings['engines.mtFallback'] = true;
  assert.equal(mt.fallbackWhere, 'mymemory');
});
