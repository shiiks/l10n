// Meaning check: chrF, the word diff, and compare() with its flags and levels.
//   node --test test/unit/verify.test.js
//
// The calibration table further down is made of REAL round trips (OPUS-MT, sentence → pivot language → back), each
// judged by hand. It is what the ok/check/risk thresholds and the length bands in verify.js were set against.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { chrF, wordDiff, compare, THRESHOLDS } from '../../web/js/l10n/verify.js';

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

/** Deterministic PRNG (mulberry32) so the property tests fail reproducibly. */
function prng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = (random, list) => list[Math.floor(random() * list.length)];

function shuffled(random, list) {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

const textOf = (diff, ...ops) => diff.filter((part) => ops.includes(part.op)).map((part) => part.text).join('');
const removed = (diff) => diff.filter((part) => part.op === 'del').map((part) => part.text);
const added = (diff) => diff.filter((part) => part.op === 'ins').map((part) => part.text);
const eq = (text) => ({ op: 'eq', text });
const del = (text) => ({ op: 'del', text });
const ins = (text) => ({ op: 'ins', text });

/** The contract of wordDiff, checked on every diff these tests produce. */
function assertWellFormedDiff(diff, a, b) {
  assert.equal(textOf(diff, 'eq', 'del'), a.normalize('NFC'), 'eq + del must reproduce the source');
  assert.equal(textOf(diff, 'eq', 'ins'), b.normalize('NFC'), 'eq + ins must reproduce the back-translation');
  diff.forEach((part, i) => {
    assert.ok(['eq', 'del', 'ins'].includes(part.op));
    assert.notEqual(part.text, '', 'no empty parts');
    if (i > 0) {
      assert.notEqual(part.op, diff[i - 1].op, 'neighbouring parts of the same kind are merged');
      assert.ok(!(part.op === 'del' && diff[i - 1].op === 'ins'), 'inside a change, removed text comes first');
    }
  });
}

// ---------------------------------------------------------------------------------------------
// chrF
// ---------------------------------------------------------------------------------------------

describe('chrF', () => {
  const SAMPLES = [
    'Where is the nearest hospital?',
    'मुझे कल सुबह दिल्ली जाना है।',
    'நான் நாளை சென்னைக்கு போகிறேன்.',
    'أين أقرب صيدلية من هنا؟',
    'میری بیٹی کو کل رات سے بخار ہے۔',
    '私は明日東京に行きます。',
    '¿Dónde está la estación de tren más cercana?',
    'a',
    '😀 ok 👍🏽',
  ];

  test('a text scores exactly 1 against itself, whatever the script or length', () => {
    for (const text of SAMPLES) assert.equal(chrF(text, text), 1, text);
    assert.equal(chrF('abc', 'abc', { maxN: 2, beta: 1 }), 1);
    assert.equal(chrF('x'.repeat(500), 'x'.repeat(500)), 1);
  });

  test('texts without a character in common score 0', () => {
    assert.equal(chrF('abc', 'xyz'), 0);
    assert.equal(chrF('नमस्ते', 'hello'), 0);
    assert.equal(chrF('a', 'b'), 0);
  });

  test('empty input: 1 when both are empty, 0 when only one is', () => {
    assert.equal(chrF('', ''), 1);
    assert.equal(chrF('   ', '\n\t'), 1);
    assert.equal(chrF('', 'abc'), 0);
    assert.equal(chrF('abc', ''), 0);
    assert.equal(chrF(null, undefined), 1);
    assert.equal(chrF(undefined, 'abc'), 0);
  });

  test('the score stays within 0..1 for arbitrary pairs', () => {
    const random = prng(20270102);
    const alphabet = Array.from('abc अआइ कखग ابت 日本語 😀é');
    for (let round = 0; round < 300; round++) {
      const make = () => Array.from({ length: Math.floor(random() * 12) }, () => pick(random, alphabet)).join('');
      const [a, b] = [make(), make()];
      const score = chrF(a, b, { maxN: 1 + Math.floor(random() * 6), beta: pick(random, [0.5, 1, 2, 3]) });
      assert.ok(score >= 0 && score <= 1, `${JSON.stringify([a, b])} → ${score}`);
    }
  });

  test('short strings are defined: orders longer than the texts are skipped', () => {
    // 'abc' vs 'abd': unigrams 2/3, bigrams 1/2, trigrams 0/1 — orders 4..6 do not exist for three characters
    assert.ok(Math.abs(chrF('abc', 'abd') - (2 / 3 + 1 / 2 + 0) / 3) < 1e-12);
    assert.ok(Math.abs(chrF('abc', 'abd', { maxN: 2 }) - (2 / 3 + 1 / 2) / 2) < 1e-12);
    assert.equal(chrF('ab', 'ab'), 1);
    assert.equal(chrF('日', '日'), 1);
  });

  test('beta weighs recall: losing text costs more than gaining text', () => {
    const full = 'I lost my passport and I need to contact the embassy.';
    const half = 'I lost my passport.';
    assert.ok(chrF(full, half) < chrF(half, full));
    // unigrams only, 'abcd' vs 'ab': precision 1, recall 1/2
    assert.ok(Math.abs(chrF('abcd', 'ab', { maxN: 1, beta: 2 }) - (5 * 0.5) / (4 + 0.5)) < 1e-12);
    assert.ok(Math.abs(chrF('abcd', 'ab', { maxN: 1, beta: 1 }) - (2 * 0.5) / 1.5) < 1e-12);
  });

  test('symmetric for beta = 1, and for texts of equal length with any beta', () => {
    const random = prng(7);
    for (let round = 0; round < 50; round++) {
      const a = pick(random, SAMPLES);
      const b = pick(random, SAMPLES);
      assert.ok(Math.abs(chrF(a, b, { beta: 1 }) - chrF(b, a, { beta: 1 })) < 1e-12);
    }
    assert.ok(Math.abs(chrF('the cat sat', 'the cat ate') - chrF('the cat ate', 'the cat sat')) < 1e-12);
  });

  test('more damage, lower score', () => {
    const source = 'डॉक्टर ने कहा कि मुझे तीन दिन आराम करना चाहिए।';
    const oneWord = 'डॉक्टर ने कहा कि मुझे तीन दिन विश्राम करना चाहिए।';
    const manyWords = 'वैद्य ने बताया कि मुझे तीन दिन विश्राम करना होगा।';
    assert.ok(chrF(source, oneWord) > chrF(source, manyWords));
    assert.ok(chrF(source, manyWords) > chrF(source, 'आज मौसम अच्छा है।'));
  });

  test('compares NFC, case-folded, whitespace-normalised text', () => {
    assert.equal(chrF('café', 'cafe\u0301'), 1);
    assert.equal(chrF('फ़ोन', 'फ\u093cोन'), 1); // precomposed nukta letter vs letter + nukta
    assert.equal(chrF('Hello World', 'hello world'), 1);
    assert.equal(chrF('ΟΔΟΣ', 'οδός'.normalize('NFD').replace(/\u0301/g, '')), 1); // final sigma folds like sigma
    assert.equal(chrF('  turn   left\n now ', 'turn left now'), 1);
    assert.equal(chrF('مرحبا\u200f بك', 'مرحبا بك'), 1); // a right-to-left mark is not a difference
    assert.ok(chrF('turn left now', 'turnleftnow') < 1); // a missing space is
  });

  test('agrees with sacreBLEU (CHRF char_order=6, word_order=0, beta=2, whitespace=True) on reference pairs', () => {
    // values computed with sacreBLEU 2.6.0; source texts lower-cased because sacreBLEU folds case differently
    const reference = [
      ['where is the nearest hospital?', "where's the nearest hospital?", 0.837930754192],
      ['the landlord will pay the tenant 5,000 rupees by friday.', 'the householder will spend ten thousand dollars by friday.', 0.385895003188],
      ['डॉक्टर ने कहा कि मुझे तीन दिन आराम करना चाहिए।', 'डॉक्टर ने कहा कि मुझे तीन दिन विश्राम करना चाहिए।', 0.905387028376],
      ['فقدت جواز سفري وأحتاج إلى الاتصال بالسفارة.', 'لقد فقدت جواز سفري', 0.331269220798],
      ['si llueve mañana, aplazaremos el partido hasta el domingo.', 'vamos a posponer el juego hasta el domingo.', 0.420938546471],
      ['私は明日東京に行きます。', '私は今日東京に行きます。', 0.716323953824],
      ['நான் நாளை சென்னைக்கு போகிறேன்.', 'நான் இன்று சென்னைக்கு போகிறேன்.', 0.753371322378],
      ['abcd', 'ab', 0.471698113208],
      ['ab', 'abcdefgh', 0.55],
    ];
    for (const [a, b, expected] of reference) {
      assert.ok(Math.abs(chrF(a, b) - expected) < 1e-9, `${a} / ${b}: ${chrF(a, b)} ≠ ${expected}`);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// wordDiff
// ---------------------------------------------------------------------------------------------

describe('wordDiff', () => {
  test('identical texts are one unchanged part; empty texts give no parts', () => {
    assert.deepEqual(wordDiff('Where is the hospital?', 'Where is the hospital?', 'en'), [eq('Where is the hospital?')]);
    assert.deepEqual(wordDiff('मुझे कल सुबह दिल्ली जाना है।', 'मुझे कल सुबह दिल्ली जाना है।', 'hi'), [eq('मुझे कल सुबह दिल्ली जाना है।')]);
    assert.deepEqual(wordDiff('', '', 'en'), []);
    assert.deepEqual(wordDiff('', 'abc', 'en'), [ins('abc')]);
    assert.deepEqual(wordDiff('abc', '', 'en'), [del('abc')]);
    assert.deepEqual(wordDiff(null, undefined, 'en'), []);
  });

  test('Hindi: a replaced word and a changed full stop are separate changes', () => {
    const a = 'मुझे कल सुबह दिल्ली जाना है।';
    const b = 'मुझे कल शाम दिल्ली जाना है.';
    const diff = wordDiff(a, b, 'hi');
    assert.deepEqual(diff, [eq('मुझे कल '), del('सुबह'), ins('शाम'), eq(' दिल्ली जाना है'), del('।'), ins('.')]);
    assertWellFormedDiff(diff, a, b);
  });

  test('Hindi: a dropped clause is one removed run', () => {
    const a = 'मेरा बटुआ खो गया है, कृपया मेरी मदद कीजिए।';
    const b = 'मेरा बटुआ खो गया है.';
    assert.deepEqual(wordDiff(a, b, 'hi'), [eq('मेरा बटुआ खो गया है'), del(', कृपया मेरी मदद कीजिए।'), ins('.')]);
  });

  test('Tamil: words with vowel signs and pulli stay whole', () => {
    const a = 'நான் நாளை சென்னைக்கு போகிறேன்.';
    const b = 'நான் இன்று சென்னைக்கு போகிறேன்.';
    const diff = wordDiff(a, b, 'ta');
    assert.deepEqual(diff, [eq('நான் '), del('நாளை'), ins('இன்று'), eq(' சென்னைக்கு போகிறேன்.')]);
    assertWellFormedDiff(diff, a, b);
  });

  test('Japanese and Chinese: words are found without spaces', () => {
    assert.deepEqual(
      wordDiff('私は明日東京に行きます。', '私は今日東京に行きます。', 'ja'),
      [eq('私は'), del('明日'), ins('今日'), eq('東京に行きます。')],
    );
    assert.deepEqual(wordDiff('我明天去北京。', '我今天去北京。', 'zh'), [eq('我'), del('明天'), ins('今天'), eq('去北京。')]);
    const quoted = wordDiff('彼は「はい」と言った。', '彼女は「いいえ」と言った。', 'ja');
    assert.deepEqual(removed(quoted), ['彼', 'はい']); // the brackets around the replaced word are untouched
    assert.deepEqual(added(quoted), ['彼女', 'いいえ']);
    assert.deepEqual(wordDiff('彼は「はい」と言った。', '彼はと言った。', 'ja'), [eq('彼は'), del('「はい」'), eq('と言った。')]); // and leave with it
  });

  test('Thai: unspaced text is diffed by word, not as one blob', () => {
    const a = 'ฉันจะไปกรุงเทพพรุ่งนี้';
    const b = 'ฉันจะไปเชียงใหม่พรุ่งนี้';
    const diff = wordDiff(a, b, 'th');
    assertWellFormedDiff(diff, a, b);
    assert.ok(textOf(diff, 'eq').includes('ฉันจะไป'));
    assert.ok(removed(diff).join('').includes('กรุงเทพ'));
    assert.ok(added(diff).join('').includes('เชียงใหม่'));
  });

  test('right-to-left: Arabic and Urdu are diffed in logical order', () => {
    const a = 'المطعم مفتوح يوم الجمعة.';
    const b = 'المطعم ليس مفتوحاً يوم الجمعة';
    assert.deepEqual(wordDiff(a, b, 'ar'), [eq('المطعم '), del('مفتوح'), ins('ليس مفتوحاً'), eq(' يوم الجمعة'), del('.')]);

    const urA = 'میری بیٹی کو کل رات سے بخار ہے۔';
    const urB = 'میری بیٹی کو آج صبح سے بخار ہے۔';
    const ur = wordDiff(urA, urB, 'ur');
    assert.deepEqual(ur, [eq('میری بیٹی کو '), del('کل رات'), ins('آج صبح'), eq(' سے بخار ہے۔')]);
    assertWellFormedDiff(ur, urA, urB);
  });

  test('punctuation stays with its word: closing marks with the word before, opening marks with the word after', () => {
    assert.deepEqual(
      wordDiff('¿Dónde está la estación?', '¿Dónde queda la estación (central)?', 'es'),
      [eq('¿Dónde '), del('está'), ins('queda'), eq(' la estación'), del('?'), ins(' (central)?')],
    );
    assert.deepEqual(
      wordDiff('He said "yes" (twice).', 'He said "no" (twice)!', 'en'),
      [eq('He said "'), del('yes'), ins('no'), eq('" (twice'), del(').'), ins(')!')],
    );
    assert.deepEqual(wordDiff('Where is the hospital?', 'Where is the clinic?', 'en'), [eq('Where is the '), del('hospital'), ins('clinic'), eq('?')]);
    assert.deepEqual(wordDiff('He said (twice) yes.', 'He said yes.', 'en'), [eq('He said '), del('(twice) '), eq('yes.')]);
    assert.deepEqual(wordDiff('Where is the hospital?', 'Where is the hospital today?', 'en'), [eq('Where is the hospital'), del('?'), ins(' today?')]);
  });

  test('text without any word is still diffed', () => {
    assert.deepEqual(wordDiff('...', '!!!', 'en'), [del('...'), ins('!!!')]);
    assert.deepEqual(wordDiff('?', '?', 'en'), [eq('?')]);
  });

  test('words are equal only when identical; inputs are compared in NFC', () => {
    assert.deepEqual(wordDiff('Take it', 'take it', 'en'), [del('Take'), ins('take'), eq(' it')]);
    const composed = 'café au lait';
    const decomposed = 'cafe\u0301 au lait';
    assert.deepEqual(wordDiff(composed, decomposed, 'fr'), [eq(composed)]);
    assert.deepEqual(wordDiff('फ़ोन करो', 'फ\u093cोन करो', 'hi'), [eq('फ़ोन करो'.normalize('NFC'))]);
  });

  test('reconstruction holds for random shuffles, drops and insertions in several scripts', () => {
    const random = prng(0xc0ffee);
    const vocab = {
      en: "the train to Mumbai leaves from platform 4 at 6:30 in evening don't U.S. e-mail".split(' '),
      hi: 'मुझे कल सुबह दिल्ली जाना है डॉक्टर ने कहा कि तीन दिन आराम करना चाहिए फ़ोन'.split(' '),
      ta: 'நான் நாளை சென்னைக்கு போகிறேன் எனக்கு தண்ணீர் வேண்டும் இல்லை'.split(' '),
      ar: 'أين أقرب صيدلية من هنا لا أستطيع الحضور إلى الاجتماع غداً'.split(' '),
      ur: 'میری بیٹی کو کل رات سے بخار ہے آپ کی مدد کا بہت شکریہ'.split(' '),
      ja: ['私', 'は', '明日', '東京', 'に', '行きます', '今日', '大阪', 'から', '来ました'],
      th: ['ฉัน', 'จะ', 'ไป', 'กรุงเทพ', 'พรุ่งนี้', 'วันนี้', 'ไม่'],
    };
    const separators = { default: [' ', ' ', ' ', ', ', '. ', '? ', ' — ', '\n', '  ', ' (', ') ', ' "', '" ', '।', '؟ ', '، '], ja: ['', '', '、', '。', '「', '」'], th: ['', '', ' '] };
    for (let round = 0; round < 400; round++) {
      const lang = pick(random, Object.keys(vocab));
      const words = Array.from({ length: Math.floor(random() * 14) }, () => pick(random, vocab[lang]));
      const changed = shuffled(random, words)
        .filter(() => random() > 0.2)
        .flatMap((word) => (random() > 0.8 ? [word, pick(random, vocab[lang])] : [word]));
      const join = (list) => list.map((word) => word + pick(random, separators[lang] ?? separators.default)).join('');
      const a = (random() > 0.9 ? ' ' : '') + join(words);
      const b = join(random() > 0.5 ? changed : words);
      assertWellFormedDiff(wordDiff(a, b, lang), a, b);
      assertWellFormedDiff(wordDiff(b, a, lang), b, a);
    }
  });

  test('a shuffle keeps a longest common run of words unchanged', () => {
    const diff = wordDiff('one two three four five', 'four five one two three', 'en');
    assert.deepEqual(diff, [ins('four five '), eq('one two three'), del(' four five')]);
  });

  test('very long texts fall back to sentences and still pinpoint the changed words', () => {
    const sentence = (i, topic) => `Sentence number ${i} talks about ${topic}${i}.`;
    const a = Array.from({ length: 160 }, (_, i) => sentence(i, 'topic')).join(' ');
    const b = Array.from({ length: 160 }, (_, i) => sentence(i, [0, 80, 159].includes(i) ? 'changed' : 'topic')).join(' ');
    const started = performance.now();
    const diff = wordDiff(a, b, 'en');
    assert.ok(performance.now() - started < 2000, 'the fallback must stay fast');
    assertWellFormedDiff(diff, a, b);
    assert.deepEqual(removed(diff), ['topic0', 'topic80', 'topic159']);
    assert.deepEqual(added(diff), ['changed0', 'changed80', 'changed159']);
  });

  test('two long texts with nothing in common are replaced wholesale, quickly', () => {
    const a = Array.from({ length: 900 }, (_, i) => `alpha${i}`).join(' ');
    const b = Array.from({ length: 900 }, (_, i) => `beta${i}`).join(' ');
    const started = performance.now();
    const diff = wordDiff(a, b, 'en');
    assert.ok(performance.now() - started < 2000);
    assert.deepEqual(diff, [del(a), ins(b)]);
  });

  test('an unknown or malformed language tag does not throw', () => {
    for (const lang of ['auto', '', undefined, 'xx-not-a-tag-!!!', 'tlh']) {
      assertWellFormedDiff(wordDiff('one two three', 'one three', lang), 'one two three', 'one three');
    }
  });
});

// ---------------------------------------------------------------------------------------------
// compare: calibration on real round trips
// ---------------------------------------------------------------------------------------------

// [what happened, language, source, back-translation, expected level, expected flags]
// 'faithful' rows are round trips a bilingual reader accepts as the same meaning; every other group is a round trip
// of a deliberately wrong translation (a clause dropped, a number changed, polarity inverted, two roles swapped) or a
// plain mistranslation by the engine.
const ROUND_TRIPS = [
  // faithful
  ['faithful', 'en', 'Where is the nearest hospital?', 'Where\'s the nearest hospital?', 'ok', []],
  ['faithful', 'en', 'Please take this medicine twice a day after meals.', 'Take this medicine twice a day after meals.', 'ok', []],
  ['faithful', 'en', 'I would like to book a table for two people at eight o\'clock.', 'I\'d like to have a table on the eight o\'clock for two people.', 'ok', []],
  ['faithful', 'en', 'The doctor will see you in twenty minutes.', 'The doctor will see you in 20 minutes.', 'ok', []],
  ['faithful', 'en', 'I have been waiting here for more than an hour.', 'I\'ve been waiting here for more than an hour.', 'ok', []],
  ['faithful', 'en', 'Please sign here and write today\'s date.', 'Please sign here and write down today\'s date.', 'ok', []],
  ['faithful', 'en', 'What time does the last bus leave?', 'When does the last bus leave?', 'ok', []],
  ['faithful', 'en', 'Thank you very much for your help.', 'Thank you so much for your help.', 'ok', []],
  ['faithful', 'hi', 'मुझे कल सुबह दिल्ली जाना है।', 'मुझे कल सुबह दिल्ली जाना है.', 'ok', []],
  ['faithful', 'hi', 'क्या आप मुझे स्टेशन का रास्ता बता सकते हैं?', 'आप स्टेशन के लिए रास्ते मुझे बता सकते हैं?', 'ok', []],
  ['faithful', 'hi', 'डॉक्टर ने कहा कि मुझे तीन दिन आराम करना चाहिए।', 'डॉक्टर ने कहा कि मुझे तीन दिन विश्राम करना चाहिए।', 'ok', []],
  ['faithful', 'hi', 'मेरा बटुआ खो गया है, कृपया मेरी मदद कीजिए।', 'मेरा बटुआ खो गया है, कृपया मेरी मदद करें.', 'ok', []],
  ['faithful', 'hi', 'यह दवा खाने के बाद दिन में दो बार लेनी है।', 'यह दवा खाने के बाद एक दिन में दो बार लेता है.', 'ok', []],
  ['faithful', 'hi', 'बैठक सोमवार को सुबह 10 बजे शुरू होगी।', 'सभा 10 बजे सोमवार को शुरू होगी.', 'ok', []],
  ['faithful', 'hi', 'मेरी बेटी को कल रात से बुखार है।', 'मेरी बेटी कल रात से बुखार है.', 'ok', []],
  ['faithful', 'hi', 'कृपया यहाँ हस्ताक्षर कीजिए।', 'कृपया यहाँ पर हस्ताक्षर करें.', 'ok', []],
  ['faithful', 'hi', 'क्या आप थोड़ा धीरे बोल सकते हैं?', 'आप थोड़ा धीरे बात कर सकते हैं?', 'ok', []],
  ['faithful', 'hi', 'हमें यह काम शुक्रवार तक पूरा करना है।', 'हमें शुक्रवार तक इस काम को पूरा करना होगा.', 'ok', []],
  ['faithful', 'hi', 'आपकी मदद के लिए बहुत-बहुत धन्यवाद।', 'अपनी मदद के लिए बहुत बहुत धन्यवाद.', 'ok', []],
  ['faithful', 'es', 'Gire a la izquierda en el semáforo y siga recto hasta llegar a la plaza.', 'Gire a la izquierda en el semáforo y continúe recto hasta llegar a la plaza.', 'ok', []],
  ['faithful', 'es', 'Me han robado la cartera en el metro.', 'Me robaron la cartera en el metro.', 'ok', []],
  ['faithful', 'es', 'Mi hija tiene fiebre desde anoche.', 'Mi hija ha tenido fiebre desde anoche.', 'ok', []],
  ['faithful', 'es', 'Si llueve mañana, aplazaremos el partido hasta el domingo.', 'Si llueve mañana, pospondremos el juego hasta el domingo.', 'ok', []],
  ['faithful', 'es', 'No dé este medicamento a niños menores de cinco años.', 'No administre este medicamento a niños menores de cinco años.', 'ok', []],
  ['faithful', 'es', 'El cliente le envió al proveedor la factura equivocada.', 'El cliente envió la factura equivocada al proveedor.', 'ok', []],
  ['faithful', 'es', 'He perdido mi pasaporte y necesito contactar con la embajada.', 'Perdí mi pasaporte y necesito contactar con la embajada.', 'ok', []],
  ['faithful', 'ar', 'لا أستطيع الحضور إلى الاجتماع غداً لأنني مريض.', 'لا أستطيع الحضور إلى الإجتماع غداً لأنني مريضة', 'ok', []],
  ['faithful', 'ar', 'سُرق هاتفي في الحافلة هذا الصباح.', 'لقد سُرق هاتفي في الحافلة هذا الصباح', 'ok', []],
  ['faithful', 'ar', 'من فضلك تكلم ببطء، أنا لا أفهم.', 'أرجوك تحدث ببطء، أنا لا أفهم.', 'ok', []],
  ['faithful', 'ar', 'ابنتي تعاني من الحمى منذ الليلة الماضية.', 'ابنتي مصابة بالحمى منذ الليلة الماضية', 'ok', []],
  ['faithful', 'ar', 'يجب أن ننهي التقرير قبل اجتماع يوم الاثنين.', 'ويجب أن ننهي التقرير قبل جلسة الاثنين.', 'ok', []],
  ['faithful', 'ar', 'شكراً جزيلاً على مساعدتك.', 'شكراً جزيلاً لمساعدتك', 'ok', []],
  ['faithful', 'ar', 'لا تعطِ هذا الدواء للأطفال دون سن الخامسة.', 'لا تعطي هذا الدواء للأطفال دون الخامسة', 'ok', []],
  ['faithful', 'ar', 'هل يمكنك أن تدلني على الطريق إلى محطة القطار؟', 'هل يمكنك أن تريني الطريق إلى محطة القطار؟', 'ok', []],
  ['faithful', 'ur', 'قریب ترین ہسپتال کہاں ہے؟', 'قریبی ہسپتال کہاں ہے؟', 'ok', []],
  ['faithful', 'ur', 'میری بیٹی کو کل رات سے بخار ہے۔', 'میری بیٹی کل رات بخار ہے.', 'ok', []],
  ['faithful', 'ur', 'آپ کی مدد کا بہت شکریہ۔', 'آپ کی مدد کے لئے بہت شکریہ.', 'ok', []],
  // dropped
  ['dropped', 'en', 'Turn left at the traffic light and then walk straight until you reach the bank.', 'Turn left at the traffic light and then walk straight.', 'check', ['length-mismatch']],
  ['dropped', 'en', 'If it rains tomorrow, we will postpone the match to Sunday.', 'We\'ll postpone the match for Sunday.', 'risk', ['length-mismatch']],
  ['dropped', 'en', 'I lost my passport and I need to contact the embassy.', 'I lost my passport.', 'risk', ['length-mismatch']],
  ['dropped', 'hi', 'मेरा बटुआ खो गया है, कृपया मेरी मदद कीजिए।', 'मेरा बटुआ खो गया है.', 'risk', ['length-mismatch']],
  ['dropped', 'hi', 'अगर कल बारिश हुई तो हम मैच रविवार को खेलेंगे।', 'हम रविवार को मैच खेलेंगे.', 'risk', ['length-mismatch']],
  ['dropped', 'hi', 'मेरे पिताजी को दिल की बीमारी है और उन्हें रोज़ दवा लेनी पड़ती है।', 'मेरे पिताजी एक दिल की बीमारी है.', 'risk', ['length-mismatch']],
  ['dropped', 'es', 'Gire a la izquierda en el semáforo y siga recto hasta llegar a la plaza.', 'Gire a la izquierda en el semáforo y siga recto.', 'check', ['length-mismatch']],
  ['dropped', 'es', 'No puedo comer nada que contenga nueces porque soy alérgico.', 'No puedo comer nada que contenga nueces.', 'check', ['length-mismatch']],
  ['dropped', 'es', 'He perdido mi pasaporte y necesito contactar con la embajada.', 'Perdí mi pasaporte.', 'risk', ['length-mismatch']],
  ['dropped', 'ar', 'سأرسل لك العقد اليوم وسأتصل بك غداً لمناقشة التفاصيل.', 'سأرسل لك العقد اليوم', 'risk', ['length-mismatch']],
  ['dropped', 'ar', 'فقدت جواز سفري وأحتاج إلى الاتصال بالسفارة.', 'لقد فقدت جواز سفري', 'risk', ['length-mismatch']],
  ['dropped', 'ur', 'میرا بٹوہ کھو گیا ہے، براہ کرم میری مدد کریں۔', 'میں نے اپنا چہرہ کھو دیا ہے.', 'risk', ['length-mismatch']],
  // number
  ['number', 'en', 'The train to Mumbai leaves from platform 4 at 6:30 in the evening.', 'The train to Mumbai leaves from platform 14 at 6:30 p.m.', 'check', ['number-mismatch']],
  ['number', 'en', 'The doctor will see you in twenty minutes.', 'The doctor will see you in 70 minutes.', 'check', ['number-mismatch']],
  ['number', 'hi', 'डॉक्टर ने कहा कि मुझे तीन दिन आराम करना चाहिए।', 'डॉक्टर ने कहा कि मुझे तेरह दिन विश्राम करना चाहिए.', 'check', ['number-mismatch']],
  ['number', 'hi', 'बैठक सोमवार को सुबह 10 बजे शुरू होगी।', 'सभा 11 बजे सोमवार को शुरू होगी.', 'check', ['number-mismatch']],
  ['number', 'hi', 'दुकान रात नौ बजे बंद हो जाती है।', 'दुकान दस बजे बंद हो जाता है.', 'check', ['number-mismatch']],
  ['number', 'hi', 'टिकट की कीमत ढाई सौ रुपये है।', 'टिकट की कीमत दो सौ रुपये है.', 'check', ['number-mismatch']],
  ['number', 'es', 'Me gustaría reservar una habitación para dos noches.', 'Me gustaría reservar una habitación para doce noches.', 'check', ['number-mismatch']],
  ['number', 'es', 'Tome una pastilla cada ocho horas durante cinco días.', 'Tome una pastilla cada seis horas durante cinco días.', 'check', ['number-mismatch']],
  ['number', 'ar', 'سعر الغرفة ٢٠٠ درهم في الليلة.', 'سعر الغرفة 300 سهم في الليلة', 'check', ['number-mismatch']],
  ['number', 'ur', 'دکان رات نو بجے بند ہو جاتی ہے۔', 'کاروبار دس بجے بند ہے.', 'risk', ['number-mismatch']],
  // polarity
  ['polarity', 'en', 'You can park your car in front of the hotel.', 'You can\'t see your car in front of the hotel.', 'check', ['negation-mismatch']],
  ['polarity', 'en', 'The price includes breakfast but not dinner.', 'The cost also includes breakfast and dinner.', 'check', ['negation-mismatch']],
  ['polarity', 'hi', 'यह पानी पीने लायक है।', 'यह पीने के पानी के लायक नहीं है.', 'check', ['negation-mismatch']],
  ['polarity', 'hi', 'मुझे मसालेदार खाना पसंद नहीं है।', 'मैं गंध पसंद है.', 'risk', ['negation-mismatch']],
  ['polarity', 'hi', 'पाँच साल से कम उम्र के बच्चों को यह दवा न दें।', 'पाँच साल की उम्र में बच्चों को इस दवा के तहत दे दो.', 'risk', ['negation-mismatch']],
  ['polarity', 'es', 'El agua del grifo es potable.', 'El agua del grifo no es potable.', 'check', ['negation-mismatch']],
  ['polarity', 'es', 'El precio incluye el desayuno pero no la cena.', 'El precio incluye desayuno y cena.', 'check', ['negation-mismatch']],
  ['polarity', 'es', 'No dé este medicamento a niños menores de cinco años.', 'Dé este medicamento a niños menores de cinco años.', 'check', ['negation-mismatch']],
  ['polarity', 'ar', 'المطعم مفتوح يوم الجمعة.', 'المطعم ليس مفتوحاً يوم الجمعة', 'check', ['negation-mismatch']],
  ['polarity', 'ar', 'لا تعطِ هذا الدواء للأطفال دون سن الخامسة.', 'أعطي هذا الدواء للأطفال دون سن الخامسة', 'check', ['negation-mismatch']],
  ['polarity', 'ar', 'أنا نباتي ولا آكل اللحم.', 'أنا نباتي و آكل اللحم', 'check', ['negation-mismatch']],
  ['polarity', 'ur', 'مجھے مسالے دار کھانا پسند نہیں ہے۔', 'مَیں اپنی خوراک کھانا پسند کرتی ہوں ۔', 'risk', ['negation-mismatch']],
  // swapped
  ['swapped', 'en', 'The landlord will pay the tenant 5,000 rupees by Friday.', 'By Friday, 5,000 copies of the tract will be distributed to the householder.', 'check', []],
  ['swapped', 'en', 'She told him that the shop closes at nine.', 'He told her the store closes at 9:00.', 'check', []],
  ['swapped', 'es', 'María le prestó su coche a Juan la semana pasada.', 'Juan le prestó su coche a María la semana pasada.', 'check', []],
  ['swapped', 'ar', 'المدير أرسل الموظف إلى البنك.', 'الموظف أرسل المدير إلى المصرف', 'check', []],
  ['swapped', 'hi', 'मकान मालिक किरायेदार को पैसे देगा।', 'मज़दूर का घर उसके मालिक को दे देगा ।', 'check', []],
  ['swapped', 'ur', 'احمد نے علی کو پانچ سو روپے دیے۔', 'ابو احمد نے اُسے پانچ سو ڈالر دیا ۔', 'check', []],
  // mistranslated
  ['mistranslated', 'en', 'The landlord will pay the tenant 5,000 rupees by Friday.', 'The householder will spend ten thousand dollars by Friday.', 'risk', ['number-mismatch']],
  ['mistranslated', 'en', 'The customer sent the supplier the wrong invoice.', 'The client sent a wrong system into Karakey.', 'risk', []],
  ['mistranslated', 'hi', 'आखिरी बस कितने बजे जाती है?', 'पिछले बस कितने समय तक चला जाता है?', 'check', []],
  ['mistranslated', 'ur', 'یہ دوا دن میں دو بار کھانے کے بعد لینی ہے۔', 'یہ دو دفعہ کھانا کے دن میں ہوگا.', 'risk', []],
];

describe('compare: calibrated on real round trips', () => {
  test('the table covers en, hi, es and right-to-left languages, with faithful and unfaithful rows for each', () => {
    assert.ok(ROUND_TRIPS.length >= 16);
    for (const lang of ['en', 'hi', 'es', 'ar', 'ur']) {
      const rows = ROUND_TRIPS.filter((row) => row[1] === lang);
      assert.ok(rows.some((row) => row[0] === 'faithful'), `${lang}: faithful rows`);
      assert.ok(rows.some((row) => row[0] !== 'faithful'), `${lang}: unfaithful rows`);
    }
  });

  for (const [kind, lang, source, back, level, flags] of ROUND_TRIPS) {
    test(`${kind} (${lang}) → ${level}: ${source}`, () => {
      const result = compare(source, back, lang);
      assert.equal(result.level, level, `score ${result.score.toFixed(3)}, flags ${result.flags.join(',')}`);
      assert.deepEqual(result.flags, flags);
      assert.equal(kind === 'faithful', result.level === 'ok', 'only faithful round trips may be ok');
      assertWellFormedDiff(result.diff, source.trim(), back.trim());
    });
  }

  test('the documented thresholds are what the table was calibrated with', () => {
    assert.deepEqual({ ...THRESHOLDS }, { ok: 0.55, check: 0.35 });
    assert.ok(Object.isFrozen(THRESHOLDS));
  });

  test('the level is the score band lowered one step per flag (and per swap)', () => {
    const order = ['ok', 'check', 'risk'];
    for (const [, lang, source, back] of ROUND_TRIPS) {
      const { score, level, flags, swapped } = compare(source, back, lang);
      const band = score >= THRESHOLDS.ok ? 0 : score >= THRESHOLDS.check ? 1 : 2;
      assert.equal(level, order[Math.min(2, band + flags.length + (swapped ? 1 : 0))], source);
      assert.ok(score >= 0 && score <= 1);
    }
  });

  test('an identical round trip is ok with a perfect score and no flags', () => {
    for (const [, lang, source] of ROUND_TRIPS) {
      const result = compare(source, source, lang);
      assert.deepEqual([result.score, result.level, result.flags, result.swapped], [1, 'ok', [], null], source);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// compare: flags
// ---------------------------------------------------------------------------------------------

const flagsOf = (source, back, lang) => compare(source, back, lang).flags;

describe("compare: 'number-mismatch'", () => {
  test('a changed digit is flagged and the level is never ok', () => {
    const result = compare('The train leaves from platform 4.', 'The train leaves from platform 14.', 'en');
    assert.deepEqual(result.flags, ['number-mismatch']);
    assert.ok(result.score >= THRESHOLDS.ok, 'the wording is nearly identical');
    assert.equal(result.level, 'check');
  });

  test('a number that went missing or appeared is flagged', () => {
    assert.deepEqual(flagsOf('Take 2 tablets after meals.', 'Take tablets after meals.', 'en'), ['number-mismatch']);
    assert.deepEqual(flagsOf('Take the tablets after meals.', 'Take the 3 tablets after meals.', 'en'), ['number-mismatch']);
  });

  test('numbers are compared as multisets', () => {
    assert.deepEqual(flagsOf('3 apples and 3 pears', '3 apples and pears', 'en'), ['number-mismatch']);
    assert.deepEqual(flagsOf('from 3 to 5', 'from 5 to 3', 'en'), []); // same numbers; order is the diff's business
    assert.deepEqual(flagsOf('rooms 12 and 14', 'rooms 14 and 12', 'en'), []);
  });

  test('native-script digits equal ASCII digits', () => {
    const same = [
      ['hi', 'उसने ५ किताबें खरीदीं', 'उसने 5 किताबें खरीदीं'],
      ['hi', 'कीमत १२,५०० रुपये है', 'कीमत 12500 रुपये है'],
      ['ar', 'سعر الغرفة ٢٠٠ درهم في الليلة.', 'سعر الغرفة 200 درهم في الليلة.'],
      ['ar', 'الوزن ٣٫٥ كيلو', 'الوزن 3.5 كيلو'],
      ['fa', 'قیمت ۴۵۰ تومان است', 'قیمت 450 تومان است'],
      ['bn', 'আমার ৩টি বই আছে', 'আমার 3টি বই আছে'],
      ['ta', 'எனக்கு ௫ புத்தகங்கள் வேண்டும்', 'எனக்கு 5 புத்தகங்கள் வேண்டும்'],
      ['th', 'ห้อง ๑๒', 'ห้อง 12'],
      ['ur', 'دکان ۹ بجے بند ہوتی ہے', 'دکان 9 بجے بند ہوتی ہے'],
    ];
    for (const [lang, source, back] of same) assert.deepEqual(flagsOf(source, back, lang), [], source);
    assert.deepEqual(flagsOf('سعر الغرفة ٢٠٠ درهم', 'سعر الغرفة 300 درهم', 'ar'), ['number-mismatch']);
    assert.deepEqual(flagsOf('उसने ५ किताबें खरीदीं', 'उसने 6 किताबें खरीदीं', 'hi'), ['number-mismatch']);
  });

  test('English number words equal digits', () => {
    const same = [
      ['It costs 5 dollars', 'It costs five dollars'],
      ['The doctor will see you in twenty minutes.', 'The doctor will see you in 20 minutes.'],
      ['one hundred and twenty-five people came', '125 people came'],
      ['He owes five thousand two hundred rupees', 'He owes 5,200 rupees'],
      ['5 lakh rupees', '500,000 rupees'],
      ['a loan of 2.5 million', 'a loan of 2,500,000'],
      ['The shop closes at nine.', 'The shop closes at 9:00.'],
      ['two or three days', '2 or 3 days'],
    ];
    for (const [source, back] of same) assert.deepEqual(flagsOf(source, back, 'en'), [], source);
    assert.deepEqual(flagsOf('in twenty minutes', 'in 70 minutes', 'en'), ['number-mismatch']);
    assert.deepEqual(flagsOf('fifty-five people', '505 people', 'en'), ['number-mismatch']);
    assert.deepEqual(flagsOf('fifteen people', 'fifty people', 'en'), ['number-mismatch']);
  });

  test('Hindi number words equal digits, including सौ / हज़ार / लाख and the half forms', () => {
    const same = [
      ['उसने पाँच किताबें खरीदीं', 'उसने 5 किताबें खरीदीं'],
      ['उसने पांच किताबें खरीदीं', 'उसने पाँच किताबें खरीदीं'], // spelling variants of the same word
      ['पच्चीस हज़ार रुपये', '25,000 रुपये'],
      ['पच्चीस हजार रुपये', '25000 रुपये'],
      ['दो लाख पचास हज़ार', '2,50,000'],
      ['टिकट की कीमत ढाई सौ रुपये है', 'टिकट की कीमत 250 रुपये है'],
      ['साढ़े तीन सौ रुपये', '350 रुपये'],
      ['दो दिन बाद आना', '2 दिन बाद आना'],
      ['निन्यानवे रुपये', '99 रुपये'],
    ];
    for (const [source, back] of same) assert.deepEqual(flagsOf(source, back, 'hi'), [], source);
    assert.deepEqual(flagsOf('तीन दिन आराम करें', 'तेरह दिन आराम करें', 'hi'), ['number-mismatch']);
    assert.deepEqual(flagsOf('टिकट की कीमत ढाई सौ रुपये है', 'टिकट की कीमत दो सौ रुपये है', 'hi'), ['number-mismatch']);
  });

  test('Urdu and Spanish number words equal digits', () => {
    assert.deepEqual(flagsOf('احمد نے پانچ سو روپے دیے', 'احمد نے 500 روپے دیے', 'ur'), []);
    assert.deepEqual(flagsOf('دکان نو بجے بند ہوتی ہے', 'دکان دس بجے بند ہوتی ہے', 'ur'), ['number-mismatch']);
    assert.deepEqual(flagsOf('Cuesta dos mil quinientos pesos', 'Cuesta 2500 pesos', 'es'), []);
    assert.deepEqual(flagsOf('Tengo treinta y cinco años', 'Tengo 35 años', 'es'), []);
    assert.deepEqual(flagsOf('una habitación para dos noches', 'una habitación para doce noches', 'es'), ['number-mismatch']);
  });

  test('the ambiguous "one" / "एक" / "un" is not a number change', () => {
    assert.deepEqual(flagsOf('I need 1 ticket', 'I need a ticket', 'en'), []);
    assert.deepEqual(flagsOf('No one came', 'Nobody came', 'en'), []);
    assert.deepEqual(flagsOf('मुझे टैक्सी चाहिए', 'मुझे एक टैक्सी चाहिए', 'hi'), []);
    assert.deepEqual(flagsOf('Necesito un médico', 'Necesito médico', 'es'), []);
    assert.deepEqual(flagsOf('I need 1 ticket', 'I need 11 tickets', 'en'), ['number-mismatch']);
  });

  test('Hindi दो at the end of a clause is the verb "give", not the number 2', () => {
    assert.deepEqual(flagsOf('मुझे पानी दो।', 'मुझे पानी दीजिए।', 'hi'), []);
    assert.deepEqual(flagsOf('मुझे दो टिकट दो।', 'मुझे 2 टिकट दीजिए।', 'hi'), []);
  });

  test('grouping and decimal conventions do not matter, the value does', () => {
    const same = [
      ['en', 'It costs ₹1,00,000', 'It costs ₹100000'],
      ['de', 'Das kostet 1.234,5 Euro', 'Das kostet 1234,5 Euro'],
      ['fr', 'Cela coûte 5\u00a0000 euros', 'Cela coûte 5000 euros'],
      ['en', '3.50 dollars', '3.5 dollars'],
      ['en', 'at 6:30 in the evening', 'at 6:30 p.m.'],
    ];
    for (const [lang, source, back] of same) assert.deepEqual(flagsOf(source, back, lang), [], source);
    assert.deepEqual(flagsOf('version 2.4.1', 'version 2.4.2', 'en'), ['number-mismatch']);
    assert.deepEqual(flagsOf('on 12.05.2027', 'on 12.06.2027', 'de'), ['number-mismatch']);
    assert.deepEqual(flagsOf('It costs 5,000 rupees', 'It costs 50,000 rupees', 'en'), ['number-mismatch']);
    assert.deepEqual(flagsOf('at 6:30', 'at 6:45', 'en'), ['number-mismatch']);
  });

  test('a number written differently does not lower the score either', () => {
    assert.equal(compare('It costs one hundred and twenty-five rupees.', 'It costs 125 rupees.', 'en').level, 'ok');
    assert.equal(compare('इसकी कीमत पाँच सौ रुपये है।', 'इसकी कीमत 500 रुपये है।', 'hi').score, 1);
    assert.equal(compare('कीमत १२,५०० रुपये है', 'कीमत 12500 रुपये है', 'hi').score, 1);
  });
});

describe("compare: 'negation-mismatch'", () => {
  // [language, negated sentence, the same sentence affirmed]
  const POLARITY = [
    ['en', 'I do not know', 'I know'],
    ['en', "I don't know", 'I know'],
    ['en', 'I don’t know', 'I know'], // typographic apostrophe
    ['en', 'Never give this to children', 'Always give this to children'],
    ['hi', 'यह पानी पीने लायक नहीं है', 'यह पानी पीने लायक है'],
    ['hi', 'यह दवा मत लो', 'यह दवा लो'],
    ['hi', 'वहाँ न जाएँ', 'वहाँ जाएँ'],
    ['ur', 'مجھے معلوم نہیں', 'مجھے معلوم ہے'],
    ['bn', 'আমি যাব না', 'আমি যাব'],
    ['bn', 'আমি খাইনি', 'আমি খেয়েছি'],
    ['mr', 'मला माहित नाही', 'मला माहित आहे'],
    ['gu', 'મને ખબર નથી', 'મને ખબર છે'],
    ['pa', 'ਮੈਨੂੰ ਨਹੀਂ ਪਤਾ', 'ਮੈਨੂੰ ਪਤਾ ਹੈ'],
    ['ta', 'எனக்கு பணம் இல்லை', 'எனக்கு பணம் இருக்கிறது'],
    ['ta', 'அவன் வரவில்லை', 'அவன் வந்தான்'],
    ['ta', 'எனக்கு தெரியாது', 'எனக்கு தெரியும்'],
    ['te', 'నా దగ్గర డబ్బు లేదు', 'నా దగ్గర డబ్బు ఉంది'],
    ['te', 'అతను రాలేదు', 'అతను వచ్చాడు'],
    ['kn', 'ನನಗೆ ಹಣ ಇಲ್ಲ', 'ನನಗೆ ಹಣ ಇದೆ'],
    ['kn', 'ನನಗೆ ಗೊತ್ತಿಲ್ಲ', 'ನನಗೆ ಗೊತ್ತು'],
    ['ml', 'എനിക്ക് പണം ഇല്ല', 'എനിക്ക് പണം ഉണ്ട്'],
    ['ml', 'എനിക്ക് അറിയില്ല', 'എനിക്ക് അറിയാം'],
    ['es', 'El agua del grifo no es potable.', 'El agua del grifo es potable.'],
    ['es', 'Nunca voy', 'Siempre voy'],
    ['fr', "Je n'ai pas faim", "J'ai faim"],
    ['fr', 'Je ne sais pas', 'Je sais'],
    ['de', 'Ich habe kein Geld', 'Ich habe Geld'],
    ['de', 'Das ist nicht richtig', 'Das ist richtig'],
    ['it', 'Non lo so', 'Lo so'],
    ['pt', 'Eu não sei', 'Eu sei'],
    ['pt-BR', 'Eu não sei', 'Eu sei'],
    ['ru', 'Я не знаю', 'Я знаю'],
    ['ja', '私は行きません', '私は行きます'],
    ['ja', 'これは食べない', 'これは食べる'],
    ['ko', '저는 가지 않습니다', '저는 갑니다'],
    ['ko', '안 가요', '가요'],
    ['zh', '我不去', '我去'],
    ['zh-Hant', '我沒有錢', '我有錢'],
    ['ar', 'المطعم ليس مفتوحاً يوم الجمعة', 'المطعم مفتوح يوم الجمعة'],
    ['ar', 'أنا نباتي ولا آكل اللحم', 'أنا نباتي و آكل اللحم'],
    ['id', 'Saya tidak tahu', 'Saya tahu'],
    ['tr', 'Gelmiyorum', 'Geliyorum'],
    ['tr', 'Bu doğru değil', 'Bu doğru'],
  ];

  test('every language of the cue table is covered by an example', () => {
    const expected = 'en hi ur bn mr gu pa ta te kn ml es fr de it pt ru ja ko zh ar id tr'.split(' ');
    const covered = new Set(POLARITY.map(([lang]) => lang.split('-')[0]));
    assert.deepEqual(expected.filter((lang) => !covered.has(lang)), []);
  });

  for (const [lang, negated, affirmed] of POLARITY) {
    test(`${lang}: ${negated} ≠ ${affirmed}`, () => {
      assert.ok(flagsOf(negated, affirmed, lang).includes('negation-mismatch'), 'negation lost');
      assert.ok(flagsOf(affirmed, negated, lang).includes('negation-mismatch'), 'negation added');
      assert.ok(!flagsOf(negated, negated, lang).includes('negation-mismatch'));
      assert.notEqual(compare(negated, affirmed, lang).level, 'ok');
    });
  }

  test('a negation that is only worded differently is not a mismatch', () => {
    const same = [
      ['en', "I can't come", 'I cannot come'],
      ['en', "It isn't allowed", 'It is not allowed'],
      ['en', 'coffee without sugar', 'coffee with no sugar'],
      ['hi', 'बच्चों को यह दवा न दें', 'बच्चों को यह दवा नहीं देनी चाहिए'],
      ['fr', 'Je ne sais pas', "Je n'en sais rien"],
      ['es', 'No tengo nada', 'No tengo ninguna cosa'],
      ['ar', 'لا أستطيع الحضور', 'لن أستطيع الحضور'],
      ['ur', 'مجھے پسند نہیں ہے', 'مجھے پسند نہیں'],
    ];
    for (const [lang, source, back] of same) assert.ok(!flagsOf(source, back, lang).includes('negation-mismatch'), source);
  });

  test('look-alikes of negators are not negations', () => {
    const affirmative = [
      ['zh', '非常好', '很好'], // 非常 "very"
      ['zh', '特别好，别人也喜欢', '很好，其他人也喜欢'], // 特别 "especially", 别人 "other people"
      ['ja', '水が少ないです', '水が少しあります'], // 少ない "few"
      ['tr', 'Bu bir komedi', 'Bu komik'], // komedi is not "-medi"
      ['bn', 'তিনি পানি খান', 'তিনি জল খান'], // তিনি "he/she", পানি "water" end like the negative suffix
      ['ml', 'ഇത് എന്റെ ജില്ല', 'ഇത് എന്റെ പ്രദേശം'], // ജില്ല "district"
      ['ta', 'என் காது வலிக்கிறது', 'எனக்கு காது வலி'], // காது "ear"
      ['en', 'I know nothing about notes', 'I know nothing about notes'],
    ];
    for (const [lang, source, back] of affirmative) assert.ok(!flagsOf(source, back, lang).includes('negation-mismatch'), source);
  });

  test('a language without a cue table is never flagged for negation', () => {
    assert.deepEqual(flagsOf('Sijui', 'Najua', 'sw'), []);
    assert.deepEqual(flagsOf('I do not know', 'I know', 'tlh'), []);
  });
});

describe("compare: 'length-mismatch'", () => {
  test('a back-translation that lost half of a sentence is flagged', () => {
    const result = compare('I lost my passport and I need to contact the embassy.', 'I lost my passport.', 'en');
    assert.deepEqual(result.flags, ['length-mismatch']);
    assert.notEqual(result.level, 'ok');
  });

  test('a dropped final clause is flagged even when the rest came back word for word', () => {
    const source = 'Turn left at the traffic light and then walk straight until you reach the bank.';
    const result = compare(source, 'Turn left at the traffic light and then walk straight.', 'en');
    assert.ok(result.score >= THRESHOLDS.ok, 'the score alone would pass it');
    assert.deepEqual(result.flags, ['length-mismatch']);
    assert.equal(result.level, 'check');
  });

  test('a back-translation that grew a lot is flagged', () => {
    assert.deepEqual(
      flagsOf('Please sign here.', 'Please sign here, and then go to the second floor to pay the fee.', 'en'),
      ['length-mismatch'],
    );
    assert.deepEqual(
      flagsOf('You can park your car in front of the hotel.', 'In front of the hotel, you can watch your car in front of the hotel.', 'en'),
      ['length-mismatch'],
    );
  });

  test('short texts are not judged by length', () => {
    assert.deepEqual(flagsOf('Yes, please.', 'Yes.', 'en'), []);
    assert.deepEqual(flagsOf('ठीक है, धन्यवाद', 'ठीक', 'hi'), []);
    assert.deepEqual(flagsOf('أين أقرب صيدلية من هنا؟', 'أين أقرب صيدلية؟', 'ar'), []); // 23 → 16 code points
  });

  test('length is counted in code points, not UTF-16 units', () => {
    // 24 astral characters against 12: the ratio is exactly the 0.5 that is still allowed
    assert.deepEqual(flagsOf('😀'.repeat(24), '😀'.repeat(12), 'en'), []);
    assert.deepEqual(flagsOf('😀'.repeat(24), '😀'.repeat(11), 'en'), ['length-mismatch']);
    assert.deepEqual(flagsOf('😀'.repeat(10), '😀'.repeat(4), 'en'), []); // 10 code points (20 UTF-16 units): too short to judge
  });

  test('ordinary paraphrases stay unflagged', () => {
    assert.deepEqual(flagsOf('Please take this medicine twice a day after meals.', 'Take this medicine twice a day after meals.', 'en'), []);
    assert.deepEqual(flagsOf('क्या आप थोड़ा धीरे बोल सकते हैं?', 'आप थोड़ा धीरे बात कर सकते हैं?', 'hi'), []);
  });

  test('a number spelled out on one side and in digits on the other does not count as a length change', () => {
    assert.deepEqual(flagsOf('It costs one hundred and twenty-five thousand rupees.', 'It costs 125,000 rupees.', 'en'), []);
    assert.deepEqual(flagsOf('इसकी कीमत एक लाख पच्चीस हज़ार रुपये है।', 'इसकी कीमत 1,25,000 रुपये है।', 'hi'), []);
  });
});

describe("compare: 'empty'", () => {
  test('an empty back-translation is a risk with score 0', () => {
    const result = compare('Where is the hospital?', '', 'en');
    assert.deepEqual([result.score, result.level, result.flags], [0, 'risk', ['empty']]);
    assert.deepEqual(result.diff, [del('Where is the hospital?')]);
  });

  test('whitespace, null and undefined count as empty', () => {
    for (const back of ['   ', '\n', null, undefined]) {
      assert.deepEqual(flagsOf('मुझे मदद चाहिए', back, 'hi'), ['empty']);
      assert.equal(compare('मुझे मदद चाहिए', back, 'hi').level, 'risk');
    }
  });

  test('an empty source is flagged too; two empty texts are not trusted as ok', () => {
    assert.deepEqual(flagsOf('', 'Hello', 'en'), ['empty']);
    const both = compare('', '', 'en');
    assert.deepEqual([both.score, both.level, both.flags, both.diff], [1, 'check', ['empty'], []]);
  });

  test("'empty' is reported alone", () => {
    assert.deepEqual(flagsOf('I do not have 5 tickets', '', 'en'), ['empty']);
  });
});

describe('compare: levels and result shape', () => {
  test('two flags take an otherwise good score straight to risk', () => {
    const result = compare('Do not take more than 2 tablets a day.', 'Take more than 12 tablets a day.', 'en');
    assert.ok(result.score >= THRESHOLDS.ok);
    assert.deepEqual(result.flags, ['number-mismatch', 'negation-mismatch']);
    assert.equal(result.level, 'risk');
  });

  test('without flags the score alone decides', () => {
    assert.equal(compare('Thank you very much for your help.', 'Thank you so much for your help.', 'en').level, 'ok');
    const unrelated = compare('The customer sent the supplier the wrong invoice.', 'It will rain in the mountains tomorrow.', 'en');
    assert.deepEqual([unrelated.level, unrelated.flags], ['risk', []]);
    assert.ok(unrelated.score < THRESHOLDS.check);
  });

  test('two words that trade places around the verb are a reason to check, and are named', () => {
    const result = compare('María le prestó su coche a Juan la semana pasada.', 'Juan le prestó su coche a María la semana pasada.', 'es');
    assert.ok(result.score >= THRESHOLDS.ok, 'the score cannot see a swap');
    assert.deepEqual(result.swapped, ['María', 'Juan']);
    assert.deepEqual(result.flags, []);
    assert.equal(result.level, 'check');
    assert.deepEqual(removed(result.diff), ['María', 'Juan']);
    assert.deepEqual(added(result.diff), ['Juan', 'María']);

    assert.deepEqual(compare('राम ने श्याम को पैसे दिए।', 'श्याम ने राम को पैसे दिए।', 'hi').swapped, ['राम', 'श्याम']);
    assert.deepEqual(compare('المدير أرسل الموظف إلى البنك.', 'الموظف أرسل المدير إلى البنك.', 'ar').swapped, ['المدير', 'الموظف']);
    assert.deepEqual(compare('田中さんは佐藤さんに本を貸しました。', '佐藤さんは田中さんに本を貸しました。', 'ja').swapped, ['田中', '佐藤']);
  });

  test('a phrase that merely moved is not a swap', () => {
    const moved = [
      ['hi', 'राम ने श्याम को पैसे दिए।', 'श्याम को राम ने पैसे दिए।'], // free word order, same roles
      ['en', 'Tomorrow we meet at the station.', 'We meet at the station tomorrow.'],
      ['es', 'El cliente le envió al proveedor la factura equivocada.', 'El cliente envió la factura equivocada al proveedor.'],
      ['hi', 'अगर कल बारिश हुई तो हम मैच रविवार को खेलेंगे।', 'हम रविवार को मैच खेलेंगे अगर कल बारिश हुई।'],
    ];
    for (const [lang, source, back] of moved) {
      const result = compare(source, back, lang);
      assert.equal(result.swapped, null, source);
      assert.equal(result.level, 'ok', source);
    }
  });

  test('the result carries score, level, flags, diff and swapped; surrounding whitespace is ignored', () => {
    const result = compare('  Where is the nearest hospital?\n', "Where's the nearest hospital? ", 'en');
    assert.deepEqual(Object.keys(result).sort(), ['diff', 'flags', 'level', 'score', 'swapped']);
    assert.equal(result.level, 'ok');
    assertWellFormedDiff(result.diff, 'Where is the nearest hospital?', "Where's the nearest hospital?");
  });

  test('language tags with region or script work; unknown and malformed tags do not throw', () => {
    assert.deepEqual(flagsOf('我不去', '我去', 'zh-Hans'), ['negation-mismatch']);
    assert.deepEqual(flagsOf("I don't have 5", 'I have 6', 'EN_us'), ['number-mismatch', 'negation-mismatch']);
    assert.deepEqual(flagsOf('Nina vitabu 5', 'Nina vitabu 6', 'sw'), ['number-mismatch']);
    for (const lang of ['auto', '', undefined, null, 'xx-not-a-tag-!!!']) {
      assert.deepEqual(flagsOf('I have 5 books', 'I have 6 books', lang), ['number-mismatch']);
    }
  });
});
