// Behaviour tests for web/js/l10n/glossary.js: terminology control around machine translation.
// Run: node --test "test/unit/glossary.test.js"
//
// One test at the end talks to the real translation endpoint. It skips itself when the network is not there
// (or when L10N_OFFLINE=1), so the suite is safe to run anywhere.

import test from 'node:test';
import assert from 'node:assert/strict';

import { protect, restore, verify, promptBlock, parseCsv, toCsv } from '../../web/js/l10n/glossary.js';

/** @typedef {import('../../web/js/l10n/glossary.js').Term} Term */
/** @typedef {import('../../web/js/l10n/glossary.js').Slot} Slot */

let nextId = 0;

/**
 * @param {string} source @param {string|null} [target] @param {Partial<Term>} [more]
 * @returns {Term}
 */
function term(source, target = null, more = {}) {
  nextId += 1;
  return { id: `t${nextId}`, source, target, ...more };
}

/** What protect() found, in text order. @param {string} text @param {Term[]} terms @param {{srcLang?: string, tgtLang?: string}} [opts] */
const foundIn = (text, terms, opts) => protect(text, terms, opts).slots.map((slot) => slot.found);

/** protect() then restore() with no engine in between. @param {string} text @param {Term[]} terms @param {{srcLang?: string, tgtLang?: string}} [opts] */
function roundTrip(text, terms, opts) {
  const guarded = protect(text, terms, opts);
  return restore(guarded.text, guarded.slots).text;
}

const NOKIA = term('Nokia');                                   // do not translate
const SAMSUNG_HI = term('Samsung', 'सैमसंग');

// ---------------------------------------------------------------------------------------------
// protect: what counts as an occurrence
// ---------------------------------------------------------------------------------------------

test('protect replaces a term by a placeholder and describes it in a slot', () => {
  const { text, slots } = protect('Nokia sells phones to Samsung.', [NOKIA, SAMSUNG_HI], { srcLang: 'en', tgtLang: 'hi' });
  assert.equal(slots.length, 2);
  assert.equal(text, `${slots[0].placeholder} sells phones to ${slots[1].placeholder}.`);
  assert.deepEqual(slots.map((slot) => [slot.term, slot.found, slot.index]), [[NOKIA, 'Nokia', 0], [SAMSUNG_HI, 'Samsung', 1]]);
  assert.ok(!text.includes('Nokia') && !text.includes('Samsung'));
});

test('a placeholder is plain ASCII letters and digits, which engines treat as a name', () => {
  const { slots } = protect('Nokia and Samsung', [NOKIA, SAMSUNG_HI]);
  for (const slot of slots) assert.match(slot.placeholder, /^[A-Z]+\d+[A-Z]+$/);
  assert.notEqual(slots[0].placeholder, slots[1].placeholder);
});

test('a term matches whole words only in scripts that put spaces between words', () => {
  const app = term('app', 'ऐप');
  assert.deepEqual(foundIn('An apple a day. Snapple? Happy apps.', [app], { srcLang: 'en' }), []);
  assert.deepEqual(foundIn('Open the app, then close the app.', [app], { srcLang: 'en' }), ['app']);
  assert.equal(protect('Open the app, then close the app.', [app], { srcLang: 'en' }).slots[0].count, 2);
  assert.deepEqual(foundIn('(app) "app" app-store', [app], { srcLang: 'en' }).length, 1);
});

test('punctuation, brackets and quotes around a term do not hide it', () => {
  const { text, slots } = protect('We chose "Nokia" (Nokia), not nokia!', [term('Nokia', 'नोकिया')], { srcLang: 'en' });
  const p = slots[0].placeholder;
  assert.equal(text, `We chose "${p}" (${p}), not ${p}!`);
});

test('Hindi: a term is not found inside an inflected word', () => {
  const bhasha = term('भाषा', 'language', { srcLang: 'hi' });
  assert.deepEqual(foundIn('यह भाषा सरल है।', [bhasha], { srcLang: 'hi' }), ['भाषा']);
  assert.deepEqual(foundIn('कई भाषाओं में उपलब्ध है।', [bhasha], { srcLang: 'hi' }), []);
  assert.deepEqual(foundIn('मुझे यह भाषा। पसंद है', [bhasha], { srcLang: 'hi' }), ['भाषा'], 'a danda ends the word');
});

test('Hindi: multi-word terms and terms next to Latin text', () => {
  const ai = term('कृत्रिम बुद्धिमत्ता', 'artificial intelligence');
  const upi = term('UPI');
  const { text, slots } = protect('कृत्रिम बुद्धिमत्ता से UPI भुगतान सुरक्षित होता है।', [ai, upi], { srcLang: 'hi', tgtLang: 'en' });
  assert.equal(text, `${slots[0].placeholder} से ${slots[1].placeholder} भुगतान सुरक्षित होता है।`);
  assert.deepEqual(slots.map((slot) => slot.term), [ai, upi]);
});

test('Hindi: precomposed and decomposed nukta letters are the same term (NFC)', () => {
  const zamanat = term('\u095Bमानत', 'bail');                  // ज़ as one code point
  assert.deepEqual(foundIn('उसे \u091C\u093Cमानत मिल गई।', [zamanat], { srcLang: 'hi' }).length, 1);
});

test('Tamil: whole words match, case-marked forms are different words', () => {
  const ai = term('செயற்கை நுண்ணறிவு', 'AI', { srcLang: 'ta' });
  const chennai = term('சென்னை', 'Chennai');
  assert.deepEqual(foundIn('செயற்கை நுண்ணறிவு வேகமாக வளர்கிறது.', [ai], { srcLang: 'ta' }), ['செயற்கை நுண்ணறிவு']);
  assert.deepEqual(foundIn('நான் சென்னை செல்கிறேன்.', [chennai], { srcLang: 'ta' }), ['சென்னை']);
  assert.deepEqual(foundIn('நான் சென்னையில் இருக்கிறேன்.', [chennai], { srcLang: 'ta' }), []);
});

test('Bengali and Telugu terms are found as words', () => {
  assert.deepEqual(foundIn('কৃত্রিম বুদ্ধিমত্তা আমাদের কাজ বদলে দিচ্ছে।', [term('কৃত্রিম বুদ্ধিমত্তা', 'AI')], { srcLang: 'bn' }).length, 1);
  assert.deepEqual(foundIn('మేము యంత్ర అభ్యాసం వాడుతున్నాము.', [term('యంత్ర అభ్యాసం', 'machine learning')], { srcLang: 'te' }).length, 1);
});

test('Chinese, Japanese and Thai: a term may sit anywhere, because words are not spaced', () => {
  const ml = term('机器学习', 'machine learning');
  const zh = protect('我们用机器学习技术来翻译。', [ml], { srcLang: 'zh-CN', tgtLang: 'en' });
  assert.equal(zh.text, `我们用${zh.slots[0].placeholder}技术来翻译。`);

  const tower = term('東京タワー', 'Tokyo Tower');
  const ja = protect('明日は東京タワーに行きます。', [tower], { srcLang: 'ja', tgtLang: 'en' });
  assert.equal(ja.text, `明日は${ja.slots[0].placeholder}に行きます。`);

  const bangkok = term('กรุงเทพ', 'Bangkok');
  const th = protect('ฉันอยู่ที่กรุงเทพมหานคร', [bangkok], { srcLang: 'th', tgtLang: 'en' });
  assert.equal(th.text, `ฉันอยู่ที่${th.slots[0].placeholder}มหานคร`);
});

test('a Latin term inside Japanese text is found, and still not inside a longer Latin word', () => {
  const api = term('API');
  assert.deepEqual(foundIn('このAPIは便利です。', [api], { srcLang: 'ja' }), ['API']);
  assert.deepEqual(foundIn('このRAPIDは便利です。', [api], { srcLang: 'ja' }), []);
});

test('a match never cuts a user-perceived character in two', () => {
  assert.deepEqual(foundIn('ฉันกินข้าว', [term('ก', 'k')], { srcLang: 'th' }), [], 'ก + vowel sign is one character');
  assert.deepEqual(foundIn('ฉันกบ', [term('ก', 'k')], { srcLang: 'th' }), ['ก']);
});

test('Arabic and Hebrew: terms are found in right-to-left text, as whole words', () => {
  const ai = term('الذكاء الاصطناعي', 'AI', { srcLang: 'ar' });
  const ar = protect('يعتمد التطبيق على الذكاء الاصطناعي اليوم.', [ai], { srcLang: 'ar', tgtLang: 'en' });
  assert.equal(ar.text, `يعتمد التطبيق على ${ar.slots[0].placeholder} اليوم.`);

  const science = term('علم', 'science');
  assert.deepEqual(foundIn('هذا علم مفيد', [science], { srcLang: 'ar' }), ['علم']);
  assert.deepEqual(foundIn('هذا معلم جيد وهؤلاء علماء', [science], { srcLang: 'ar' }), []);

  const cloud = term('ענן', 'cloud');
  assert.deepEqual(foundIn('הקבצים נשמרים בתוך ענן מאובטח', [cloud], { srcLang: 'he' }), ['ענן']);
  assert.deepEqual(foundIn('יש היום עננים בשמיים', [cloud], { srcLang: 'he' }), []);
});

test('Arabic: the conjunctions, prepositions and article written onto a word do not hide the term', () => {
  const ai = term('الذكاء الاصطناعي', 'AI');
  const and = protect('والذكاء الاصطناعي مهم', [ai], { srcLang: 'ar', tgtLang: 'en' });
  assert.equal(and.text, `و${and.slots[0].placeholder} مهم`);

  const server = term('خادم', 'server');
  for (const word of ['خادم', 'الخادم', 'والخادم', 'بالخادم', 'للخادم', 'كخادم', 'فالخادم', 'ولخادم']) {
    assert.deepEqual(foundIn(`هذا ${word} جديد`, [server], { srcLang: 'ar' }), ['خادم'], word);
  }
  assert.deepEqual(foundIn('هذا مخادم جديد', [server], { srcLang: 'ar' }), [], 'م is not such a word');
  assert.deepEqual(foundIn('هذا الخادمون جديد', [server], { srcLang: 'ar' }), [], 'an ending still makes another word');
  assert.deepEqual(foundIn('یہ الخادم ہے', [server], { srcLang: 'ur' }), [], 'Arabic grammar is not applied to Urdu');
});

test('Hebrew: prefixed prepositions, article and conjunction do not hide the term', () => {
  const cloud = term('ענן', 'cloud');
  for (const word of ['ענן', 'בענן', 'הענן', 'והענן', 'לענן', 'מהענן', 'שבענן']) {
    assert.deepEqual(foundIn(`הקבצים ${word} שלנו`, [cloud], { srcLang: 'he' }), ['ענן'], word);
  }
  assert.deepEqual(foundIn('הקבצים מעננים שלנו', [cloud], { srcLang: 'he' }), []);
  assert.deepEqual(foundIn('הקבצים קענן שלנו', [cloud], { srcLang: 'he' }), [], 'ק is not a prefix');
});

test('Arabic vowel signs, tatweel and Hebrew points do not hide a term, and leave with it', () => {
  const ai = term('الذكاء الاصطناعي', 'AI');
  const voweled = protect('الذَّكاءُ الاصطناعيُّ مهم', [ai], { srcLang: 'ar' });
  assert.equal(voweled.text, `${voweled.slots[0].placeholder} مهم`, 'no vowel sign is left hanging on the placeholder');
  assert.equal(protect('الذكـــاء الاصطناعي مهم', [ai], { srcLang: 'ar' }).slots.length, 1);
  assert.equal(protect('الذكاء الاصطناعي مهم', [term('الذَّكاء الاصطناعي', 'AI')], { srcLang: 'ar' }).slots.length, 1);

  const peace = protect('שָׁלוֹם עולם', [term('שלום', 'peace')], { srcLang: 'he' });
  assert.equal(peace.text, `${peace.slots[0].placeholder} עולם`);
  assert.equal(verify('peace now', 'שָׁלוֹם עכשיו', [term('peace', 'שלום')]).hits.length, 1);
});

test('a change of script separates a name from an ending in another script', () => {
  const whatsapp = term('WhatsApp');
  const ta = protect('WhatsAppல் செய்தி அனுப்பு', [whatsapp], { srcLang: 'ta', tgtLang: 'en' });
  assert.equal(ta.text, `${ta.slots[0].placeholder}ல் செய்தி அனுப்பு`);
  const hi = protect('UPIसे भुगतान करें', [term('UPI')], { srcLang: 'hi', tgtLang: 'en' });
  assert.equal(hi.text, `${hi.slots[0].placeholder}से भुगतान करें`);
  assert.deepEqual(foundIn('Nokia를 샀다', [NOKIA], { srcLang: 'ko' }), ['Nokia']);
  assert.deepEqual(foundIn('WhatsApps and WhatsApp2', [whatsapp], { srcLang: 'en' }), [], 'letters of its own script and digits do not');
});

test('an emoji term is taken whole, with its variation selector', () => {
  const heart = term('❤️', 'love');
  assert.equal(roundTrip('I ❤️ pizza', [heart], { srcLang: 'en' }), 'I love pizza');
  assert.deepEqual(foundIn('a family 👩‍👩‍👧 here', [term('👩', 'woman')], { srcLang: 'en' }), [], 'not a part of a joined emoji');
});

test('a Latin brand inside Arabic or Urdu text is found, with or without direction marks', () => {
  assert.deepEqual(foundIn('اشتريت هاتف Nokia أمس', [NOKIA], { srcLang: 'ar' }), ['Nokia']);
  assert.deepEqual(foundIn('اشتريت هاتف \u200ENokia\u200E أمس', [NOKIA], { srcLang: 'ar' }), ['Nokia']);
  assert.deepEqual(foundIn('میں نے کل Nokia فون خریدا', [NOKIA], { srcLang: 'ur' }), ['Nokia']);
});

test('an apostrophe separates a term from a possessive or an elided article', () => {
  const acme = protect("Acme's plan", [term('Acme')], { srcLang: 'en' });
  assert.equal(acme.text, `${acme.slots[0].placeholder}'s plan`);
  const api = protect("Utilisez l'API publique", [term('API')], { srcLang: 'fr' });
  assert.equal(api.text, `Utilisez l'${api.slots[0].placeholder} publique`);
});

test('the text is compared in NFC, and protect returns NFC', () => {
  const cafe = term('caf\u00E9', 'कैफ़े');
  const { text, slots } = protect('The cafe\u0301 is open', [cafe], { srcLang: 'en' });
  assert.equal(slots.length, 1);
  assert.equal(slots[0].found, 'caf\u00E9');
  assert.equal(text, text.normalize('NFC'));
  assert.equal(protect('cafe\u0301 au lait', []).text, 'caf\u00E9 au lait');
});

test('any run of white space in the text matches a space in the term', () => {
  const ml = term('machine learning', 'मशीन लर्निंग');
  assert.deepEqual(foundIn('machine\u00A0learning and machine\n  learning', [ml], { srcLang: 'en' }).length, 1);
  assert.equal(protect('machine\u00A0learning and machine\n  learning', [ml], { srcLang: 'en' }).slots[0].count, 2);
});

// ---------------------------------------------------------------------------------------------
// protect: case
// ---------------------------------------------------------------------------------------------

test('case does not matter by default, in any script that has case', () => {
  assert.deepEqual(foundIn('NOKIA, nokia and NoKiA', [NOKIA], { srcLang: 'en' }), ['NOKIA', 'nokia', 'NoKiA']);
  assert.deepEqual(foundIn('Die HAUPTSTRASSE ist gesperrt', [term('Hauptstraße')], { srcLang: 'de' }), ['HAUPTSTRASSE']);
  assert.deepEqual(foundIn('Ο ΚΟΣΜΟΣ αλλάζει', [term('κοσμος')], { srcLang: 'el' }), ['ΚΟΣΜΟΣ']);
  assert.deepEqual(foundIn('Я люблю МОСКВУ', [term('Москву')], { srcLang: 'ru' }), ['МОСКВУ']);
});

test('the case fold does not depend on the language: Turkish dotted and dotless i', () => {
  const istanbul = term('istanbul');
  assert.deepEqual(foundIn('İstanbul güzel', [istanbul], { srcLang: 'tr' }), ['İstanbul']);
  assert.deepEqual(foundIn('ISTANBUL is big', [istanbul], { srcLang: 'en' }), ['ISTANBUL']);
});

test('a case-sensitive term matches its exact case only', () => {
  const us = term('US', 'अमेरिका', { caseSensitive: true });
  assert.deepEqual(foundIn('Tell us about the US market, not the Us one', [us], { srcLang: 'en' }), ['US']);
});

// ---------------------------------------------------------------------------------------------
// protect: overlaps and repeats
// ---------------------------------------------------------------------------------------------

test('where terms overlap, the longest wins', () => {
  const machine = term('machine', 'यंत्र');
  const ml = term('machine learning', 'मशीन लर्निंग');
  const model = term('machine learning model', 'एमएल मॉडल');
  const { slots } = protect('A machine learning model beats a machine, and machine learning wins.', [machine, ml, model], { srcLang: 'en' });
  assert.deepEqual(slots.map((slot) => slot.term), [model, machine, ml]);
});

test('the longest wins even when a shorter term starts earlier or is listed first', () => {
  const ny = term('New York', 'न्यूयॉर्क');
  const nyu = term('York University', 'यॉर्क विश्वविद्यालय');
  assert.deepEqual(foundIn('She studies at New York University.', [ny, nyu], { srcLang: 'en' }), ['York University']);
  const zhShort = term('学习', 'study');
  const zhLong = term('机器学习', 'machine learning');
  assert.deepEqual(foundIn('机器学习很有趣', [zhShort, zhLong], { srcLang: 'zh' }), ['机器学习']);
});

test('every occurrence is protected; occurrences that restore to the same text share a slot', () => {
  const nokia = term('Nokia', 'नोकिया');
  const { text, slots } = protect('Nokia makes phones. I like Nokia. nokia rocks.', [nokia], { srcLang: 'en' });
  assert.equal(slots.length, 1);
  assert.equal(slots[0].count, 3);
  assert.equal(text.split(slots[0].placeholder).length - 1, 3);
  assert.ok(!/nokia/i.test(text));
});

test('a do-not-translate term keeps each spelling it was found in', () => {
  const { text, slots } = protect('Nokia first, then nokia, then Nokia again', [NOKIA], { srcLang: 'en' });
  assert.deepEqual(slots.map((slot) => [slot.found, slot.count]), [['Nokia', 2], ['nokia', 1]]);
  assert.equal(restore(text, slots).text, 'Nokia first, then nokia, then Nokia again');
});

test('slot numbers stay distinct past nine terms', () => {
  const names = ['Asha', 'Bela', 'Chitra', 'Deepa', 'Esha', 'Farah', 'Gita', 'Hema', 'Indu', 'Jaya', 'Kavya', 'Lata'];
  const terms = names.map((name) => term(name, `«${name}»`));
  const guarded = protect(names.join(' met '), terms, { srcLang: 'en' });
  assert.equal(guarded.slots.length, 12);
  assert.deepEqual(guarded.slots.map((slot) => slot.index), names.map((_, i) => i));
  assert.equal(restore(guarded.text, guarded.slots).text, names.map((name) => `«${name}»`).join(' met '));
});

test('a text that already contains the placeholder letters gets different ones', () => {
  const plain = protect('Nokia', [NOKIA]).slots[0].placeholder;
  const sentinel = plain.replace(/\d+/, ' ').split(' ')[0];
  const source = `The code ${sentinel} belongs to Nokia`;
  const { text, slots } = protect(source, [NOKIA], { srcLang: 'en' });
  assert.equal(slots.length, 1);
  assert.ok(!slots[0].placeholder.includes(sentinel));
  assert.equal(restore(text, slots).text, source);
});

test('protect is calm about missing or odd input', () => {
  assert.deepEqual(protect('Nokia', []), { text: 'Nokia', slots: [] });
  assert.deepEqual(protect('Nokia', /** @type {any} */ (null)), { text: 'Nokia', slots: [] });
  assert.deepEqual(protect(/** @type {any} */ (null), [NOKIA]), { text: '', slots: [] });
  assert.deepEqual(protect('', [NOKIA]), { text: '', slots: [] });
  const odd = /** @type {any[]} */ ([null, { id: 'x' }, term(''), term('   '), NOKIA]);
  assert.deepEqual(foundIn('Nokia here', odd), ['Nokia']);
});

// ---------------------------------------------------------------------------------------------
// protect: language pairs
// ---------------------------------------------------------------------------------------------

test('a term scoped to a language pair applies to that pair only', () => {
  const cloud = term('cloud', 'क्लाउड', { srcLang: 'en', tgtLang: 'hi' });
  const text = 'Move it to the cloud';
  assert.equal(protect(text, [cloud], { srcLang: 'en', tgtLang: 'hi' }).slots.length, 1);
  assert.equal(protect(text, [cloud], { srcLang: 'en', tgtLang: 'ta' }).slots.length, 0);
  assert.equal(protect(text, [cloud], { srcLang: 'hi', tgtLang: 'en' }).slots.length, 0);
  assert.equal(protect(text, [cloud], { srcLang: 'fr', tgtLang: 'hi' }).slots.length, 0);
});

test('an unset language on the term, or an unknown one on the session, excludes nothing', () => {
  const anyPair = term('cloud', 'क्लाउड');
  const toHindi = term('server', 'सर्वर', { tgtLang: 'hi' });
  const fromEnglish = term('router', 'राउटर', { srcLang: 'en' });
  const text = 'cloud server router';
  assert.deepEqual(foundIn(text, [anyPair, toHindi, fromEnglish], { srcLang: 'en', tgtLang: 'hi' }), ['cloud', 'server', 'router']);
  assert.deepEqual(foundIn(text, [anyPair, toHindi, fromEnglish], { srcLang: 'en', tgtLang: 'ta' }), ['cloud', 'router']);
  assert.deepEqual(foundIn(text, [anyPair, toHindi, fromEnglish], { srcLang: 'de', tgtLang: 'hi' }), ['cloud', 'server']);
  assert.deepEqual(foundIn(text, [anyPair, toHindi, fromEnglish], { srcLang: 'auto', tgtLang: 'hi' }), ['cloud', 'server', 'router']);
  assert.deepEqual(foundIn(text, [anyPair, toHindi, fromEnglish]), ['cloud', 'server', 'router']);
});

test('regional and script variants of a language are told apart only where the term says so', () => {
  const text = 'cloud';
  const applies = (/** @type {string} */ termLang, /** @type {string} */ sessionLang) =>
    protect(text, [term('cloud', 'x', { tgtLang: termLang })], { srcLang: 'en', tgtLang: sessionLang }).slots.length === 1;
  assert.ok(applies('hi', 'hi-IN'));
  assert.ok(applies('hi-IN', 'hi'));
  assert.ok(applies('zh', 'zh-TW'));
  assert.ok(applies('zh-Hans', 'zh-CN'));
  assert.ok(!applies('zh-Hans', 'zh-TW'));
  assert.ok(applies('pt-BR', 'pt'));
  assert.ok(!applies('pt-BR', 'pt-PT'));
  assert.ok(applies('EN_us', 'en-US'), 'tags are compared canonically');
});

test('of two terms with the same source, the one scoped to the pair wins over the general one', () => {
  const general = term('bank', 'Bank');
  const hindi = term('bank', 'बैंक', { tgtLang: 'hi' });
  assert.equal(roundTrip('the bank', [general, hindi], { srcLang: 'en', tgtLang: 'hi' }), 'the बैंक');
  assert.equal(roundTrip('the bank', [general, hindi], { srcLang: 'en', tgtLang: 'de' }), 'the Bank');
});

// ---------------------------------------------------------------------------------------------
// restore
// ---------------------------------------------------------------------------------------------

test('restore puts the target back, or the words found when the term is do-not-translate', () => {
  const guarded = protect('NOKIA sells phones to Samsung.', [NOKIA, SAMSUNG_HI], { srcLang: 'en', tgtLang: 'hi' });
  const [a, b] = guarded.slots.map((slot) => slot.placeholder);
  const result = restore(`${a} ${b} को फोन बेचता है।`, guarded.slots);
  assert.deepEqual(result, { text: 'NOKIA सैमसंग को फोन बेचता है।', restored: 2, lost: [] });
});

test('protect then restore, with no engine in between, swaps terms for targets and changes nothing else', () => {
  const cases = [
    ['Nokia sells phones to Samsung.', [NOKIA, SAMSUNG_HI], 'Nokia sells phones to सैमसंग.'],
    ['यह भाषा सरल है।', [term('भाषा', 'language')], 'यह language सरल है।'],
    ['நான் சென்னை செல்கிறேன்.', [term('சென்னை', 'Chennai')], 'நான் Chennai செல்கிறேன்.'],
    ['我们用机器学习技术来翻译。', [term('机器学习', 'ML')], '我们用ML技术来翻译。'],
    ['يعتمد التطبيق على الذكاء الاصطناعي اليوم.', [term('الذكاء الاصطناعي', 'AI')], 'يعتمد التطبيق على AI اليوم.'],
    ['הקבצים נשמרים בתוך ענן מאובטח', [term('ענן', 'cloud')], 'הקבצים נשמרים בתוך cloud מאובטח'],
    ['Emoji 👩‍👩‍👧 next to Nokia 🎉', [NOKIA], 'Emoji 👩‍👩‍👧 next to Nokia 🎉'],
  ];
  for (const [text, terms, expected] of cases) {
    assert.equal(roundTrip(/** @type {string} */ (text), /** @type {Term[]} */ (terms)), expected);
  }
});

/** Two slots, numbered 0 (Nokia, do not translate) and 1 (Samsung → सैमसंग). */
function twoSlots() {
  const { slots } = protect('Nokia sells phones to Samsung', [NOKIA, SAMSUNG_HI], { srcLang: 'en', tgtLang: 'hi' });
  const sentinel = slots[0].placeholder.replace(/\d+/, ' ').split(' ')[0];
  return { slots, S: sentinel, s: sentinel.toLowerCase(), P0: slots[0].placeholder, P1: slots[1].placeholder };
}

const fullWidth = (/** @type {string} */ value) => Array.from(value, (ch) => String.fromCodePoint(/** @type {number} */ (ch.codePointAt(0)) + 0xfee0)).join('');

test('restore accepts what engines do to a placeholder', () => {
  const { slots, S, s, P0, P1 } = twoSlots();
  const expected = 'Nokia सैमसंग को फोन बेचता है';
  const title = S[0] + s.slice(1);
  /** @type {[string, string][]} */
  const deformations = [
    ['untouched', `${P0} ${P1} को फोन बेचता है`],
    ['spaces inside', `${S} 0 ${S} ${S}1 ${S} को फोन बेचता है`],
    ['spaces between the letters', `${Array.from(S).join(' ')}0${S} ${P1} को फोन बेचता है`],
    ['no-break and ideographic spaces inside', `${S}\u00A00\u00A0${S} ${S}\u30001${S} को फोन बेचता है`],
    ['invisible characters inside', `${S}\u200B0\u200B${S} ${S}\u200C1\u2060${S} को फोन बेचता है`],
    ['lower case', `${s}0${s} ${s}1${s} को फोन बेचता है`],
    ['sentence case', `${title}0${s} ${title}1${title} को फोन बेचता है`],
    ['full-width letters and digits', `${fullWidth(P0)} ${fullWidth(P1)} को फोन बेचता है`],
    ['full-width lower case', `${fullWidth(`${s}0${s}`)} ${fullWidth(`${s}1${s}`)} को फोन बेचता है`],
    ['Devanagari digits', `${S}०${S} ${S}१${S} को फोन बेचता है`],
    ['Bengali digits', `${S}০${S} ${S}১${S} को फोन बेचता है`],
    ['Tamil digits', `${S}௦${S} ${S}௧${S} को फोन बेचता है`],
    ['Arabic-Indic digits', `${S}٠${S} ${S}١${S} को फोन बेचता है`],
    ['Persian and Urdu digits', `${S}۰${S} ${S}۱${S} को फोन बेचता है`],
    ['Thai digits', `${S}๐${S} ${S}๑${S} को फोन बेचता है`],
    ['a leading zero', `${S}00${S} ${S}01${S} को फोन बेचता है`],
    ['closing letters lost', `${S}0 ${S}1 को फोन बेचता है`],
    ['closing letters lost on one', `${S}0 ${P1} को फोन बेचता है`],
    ['opening letters lost on one', `${P0} 1${S} को फोन बेचता है`],
    ['opening letters lost', `0${S} 1${S} को फोन बेचता है`],
    ['said twice in a row', `${P0} ${P0} ${P1} को फोन बेचता है`],
    ['said twice without a space', `${P0}${P0} ${P1}${P1} को फोन बेचता है`],
  ];
  for (const [name, output] of deformations) {
    assert.deepEqual(restore(output, slots), { text: expected, restored: 2, lost: [] }, name);
  }
});

test('restore follows the engine when it reorders placeholders', () => {
  const { slots, P0, P1 } = twoSlots();
  assert.equal(restore(`${P1} को ${P0} फोन बेचता है`, slots).text, 'सैमसंग को Nokia फोन बेचता है');
});

test('restore keeps the brackets, quotes and punctuation an engine puts around a placeholder', () => {
  const { slots, P0, P1 } = twoSlots();
  assert.equal(restore(`「${P0}」（${P1}）、${P0}。`, slots).text, '「Nokia」（सैमसंग）、Nokia。');
  assert.equal(restore(`"${P0}" [${P1}] <${P0}>?`, slots).text, '"Nokia" [सैमसंग] <Nokia>?');
});

test('restore finds a placeholder with suffixes, particles or conjunctions attached', () => {
  const { slots, P0, P1 } = twoSlots();
  assert.equal(restore(`${P1}க்கு ${P0}-এর`, slots).text, 'सैमसंगக்கு Nokia-এর');
  assert.equal(restore(`${P0}'s phones`, slots).text, "Nokia's phones");
});

test('restore leaves the numbers of the text alone', () => {
  const { slots, P0, P1 } = twoSlots();
  assert.equal(restore(`${P0} 3310 costs 500 at ${P1}`, slots).text, 'Nokia 3310 costs 500 at सैमसंग');
  assert.equal(restore(`在2024年${P0}3310发布`, slots).text, '在2024年Nokia3310发布');
  assert.equal(restore(`在2024${P0}大会上`, slots).text, '在2024Nokia大会上');
  const { S } = twoSlots();
  assert.equal(restore(`3310${S} 0 ${S} and 7${S} 1 ${S}`, slots).text, '3310Nokia and 7सैमसंग', 'a number glued to a spaced-out placeholder');
  assert.equal(restore(`5${S} ${P0}`, slots).text, '5 Nokia', 'a number before a remnant stays, the remnant goes');
});

test('restore in right-to-left output: logical order, glued conjunction, native digits', () => {
  const samsungAr = term('Samsung', 'سامسونج');
  const { slots } = protect('Nokia sued Samsung', [NOKIA, samsungAr], { srcLang: 'en', tgtLang: 'ar' });
  const [a, b] = slots.map((slot) => slot.placeholder);
  assert.equal(restore(`رفعت ${a} دعوى ضد ${b}.`, slots).text, 'رفعت Nokia دعوى ضد سامسونج.');
  assert.equal(restore(`${a} و${b}`, slots).text, 'Nokia وسامسونج');
  const arabicDigits = b.replace('1', '١');
  assert.equal(restore(`\u200F${a}\u200F ضد ${arabicDigits}`, slots).text, '\u200FNokia\u200F ضد سامسونج');

  const hebrew = protect('Nokia is here', [term('Nokia', 'נוקיה')], { srcLang: 'en', tgtLang: 'he' });
  assert.equal(restore(`${hebrew.slots[0].placeholder} נמצאת כאן`, hebrew.slots).text, 'נוקיה נמצאת כאן');
});

test('restore removes the spaces an engine puts around a placeholder in scripts written without spaces', () => {
  const ja = protect('Tokyo Tower is tall', [term('Tokyo Tower', '東京タワー')], { srcLang: 'en', tgtLang: 'ja' });
  assert.equal(restore(`明日は ${ja.slots[0].placeholder} に行きます。`, ja.slots).text, '明日は東京タワーに行きます。');
  const zh = protect('We use machine learning', [term('machine learning', '机器学习')], { srcLang: 'en', tgtLang: 'zh-CN' });
  assert.equal(restore(`我们在 ${zh.slots[0].placeholder} 中使用它`, zh.slots).text, '我们在机器学习中使用它');
  const latin = protect('Nokia is here', [NOKIA], { srcLang: 'en', tgtLang: 'ja' });
  assert.equal(restore(`これは ${latin.slots[0].placeholder} です`, latin.slots).text, 'これは Nokia です', 'a Latin name keeps its spaces');
});

test('restore makes a Korean particle agree with the restored word', () => {
  const samsung = protect('I bought Samsung', [term('Samsung', '삼성')], { srcLang: 'en', tgtLang: 'ko' });
  assert.equal(restore(`나는 ${samsung.slots[0].placeholder}를 샀다`, samsung.slots).text, '나는 삼성을 샀다');
  const nokia = protect('I bought Nokia', [term('Nokia', '노키아')], { srcLang: 'en', tgtLang: 'ko' });
  assert.equal(restore(`나는 ${nokia.slots[0].placeholder}을 샀다`, nokia.slots).text, '나는 노키아를 샀다');
});

test('a placeholder that did not come back is reported as lost', () => {
  const { slots, P1 } = twoSlots();
  const result = restore(`${P1} को फोन बेचता है`, slots);
  assert.equal(result.text, 'सैमसंग को फोन बेचता है');
  assert.equal(result.restored, 1);
  assert.deepEqual(result.lost, [slots[0]]);

  const none = restore('फोन बेचता है', slots);
  assert.deepEqual(none, { text: 'फोन बेचता है', restored: 0, lost: slots });
});

test('what is left of a broken placeholder does not leak into the text', () => {
  const { slots, S, s, P0, P1 } = twoSlots();
  /** @type {[string, string, string, number][]} */
  const cases = [
    ['letters without a number', `${S} sells phones to ${P1}.`, 'sells phones to सैमसंग.', 1],
    ['letters without a number, in the middle', `${P1} buys ${S} phones`, 'सैमसंग buys phones', 1],
    ['letters without a number, before a full stop', `Phones are sold to ${S}.`, 'Phones are sold to.', 0],
    ['a number no slot has', `${P0} sells ${S}7${S} phones to ${P1}`, 'Nokia sells phones to सैमसंग', 2],
    ['lower-case remnant', `${P0} and ${s} and ${P1}`, 'Nokia and and सैमसंग', 2],
    ['remnant at the end', `${P0} sells phones to ${S}`, 'Nokia sells phones to', 1],
  ];
  for (const [name, output, expected, restored] of cases) {
    const result = restore(output, slots);
    assert.equal(result.text, expected, name);
    assert.equal(result.restored, restored, name);
    assert.equal(result.restored + result.lost.length, slots.length, name);
    assert.ok(!result.text.toUpperCase().includes(S), name);
  }
});

test('restore with nothing to restore returns the text as it is', () => {
  assert.deepEqual(restore('कुछ नहीं बदला', []), { text: 'कुछ नहीं बदला', restored: 0, lost: [] });
  assert.deepEqual(restore('unchanged', /** @type {any} */ (undefined)), { text: 'unchanged', restored: 0, lost: [] });
  assert.deepEqual(restore(/** @type {any} */ (null), []), { text: '', restored: 0, lost: [] });
});

test('restore also serves slots with placeholders of another format', () => {
  const slots = /** @type {Slot[]} */ ([
    { placeholder: '⟦0⟧', term: term('Nokia'), found: 'Nokia', index: 0, count: 1 },
    { placeholder: '⟦1⟧', term: term('Samsung', 'सैमसंग'), found: 'Samsung', index: 1, count: 1 },
  ]);
  assert.deepEqual(restore('⟦0⟧ बेचता है', slots), { text: 'Nokia बेचता है', restored: 1, lost: [slots[1]] });
});

// ---------------------------------------------------------------------------------------------
// verify
// ---------------------------------------------------------------------------------------------

const ML_HI = term('machine learning', 'मशीन लर्निंग');
const CLOUD_HI = term('cloud', 'क्लाउड');

test('verify reports which terms of the source made it into the translation', () => {
  const source = 'Nokia uses machine learning in the cloud.';
  const terms = [NOKIA, ML_HI, CLOUD_HI, term('router', 'राउटर')];
  const good = verify(source, 'Nokia क्लाउड में मशीन लर्निंग का उपयोग करता है।', terms, { srcLang: 'en', tgtLang: 'hi' });
  assert.deepEqual(good.hits, [{ term: NOKIA, found: 'Nokia' }, { term: ML_HI, found: 'machine learning' }, { term: CLOUD_HI, found: 'cloud' }]);
  assert.deepEqual(good.misses, []);

  const bad = verify(source, 'नोकिया बादल में यंत्र अधिगम का उपयोग करता है।', terms, { srcLang: 'en', tgtLang: 'hi' });
  assert.deepEqual(bad.hits, []);
  assert.deepEqual(bad.misses.map((miss) => miss.term), [NOKIA, ML_HI, CLOUD_HI]);

  const mixed = verify(source, 'Nokia बादल में मशीन लर्निंग का उपयोग करता है।', terms, { srcLang: 'en', tgtLang: 'hi' });
  assert.deepEqual(mixed.hits.map((hit) => hit.term), [NOKIA, ML_HI]);
  assert.deepEqual(mixed.misses.map((miss) => miss.term), [CLOUD_HI]);
});

test('verify lists a term once however often it occurs, and not at all when the source lacks it', () => {
  const result = verify('cloud, cloud and more cloud', 'क्लाउड, क्लाउड और क्लाउड', [CLOUD_HI, ML_HI], { srcLang: 'en' });
  assert.deepEqual(result, { hits: [{ term: CLOUD_HI, found: 'cloud' }], misses: [] });
  assert.deepEqual(verify('nothing relevant', 'कुछ नहीं', [CLOUD_HI, ML_HI]), { hits: [], misses: [] });
});

test('verify uses the matching rules of protect: boundaries, longest match, language pair', () => {
  const app = term('app', 'ऐप');
  assert.deepEqual(verify('An apple a day', 'रोज़ एक सेब', [app], { srcLang: 'en' }), { hits: [], misses: [] });
  const machine = term('machine', 'यंत्र');
  const longest = verify('machine learning', 'मशीन लर्निंग', [machine, ML_HI], { srcLang: 'en' });
  assert.deepEqual(longest, { hits: [{ term: ML_HI, found: 'machine learning' }], misses: [] });
  const scoped = term('cloud', 'மேகக்கணி', { tgtLang: 'ta' });
  assert.deepEqual(verify('the cloud', 'क्लाउड', [scoped], { srcLang: 'en', tgtLang: 'hi' }), { hits: [], misses: [] });
  assert.equal(verify('the cloud', 'क्लाउड', [scoped], { srcLang: 'en', tgtLang: 'ta' }).misses.length, 1);
});

test('verify compares the target without regard to case, unless the term is case-sensitive', () => {
  const server = term('server', 'Server');
  assert.equal(verify('the server', 'der SERVER läuft', [server]).hits.length, 1);
  const exact = term('US', 'USA', { caseSensitive: true });
  assert.equal(verify('in the US', 'in den USA', [exact]).hits.length, 1);
  assert.equal(verify('in the US', 'in den usa', [exact]).misses.length, 1);
});

test('verify: a do-not-translate term must appear as it was said', () => {
  assert.equal(verify('I like NOKIA phones', 'मुझे Nokia फोन पसंद हैं', [NOKIA]).hits.length, 1);
  assert.equal(verify('I like Nokia phones', 'मुझे नोकिया फोन पसंद हैं', [NOKIA]).misses.length, 1);
  const found = verify('I like NOKIA phones', 'मुझे नोकिया फोन पसंद हैं', [NOKIA]).misses[0].found;
  assert.equal(found, 'NOKIA');
});

test('verify accepts the endings and prefixes a target language attaches', () => {
  assert.equal(verify('in the cloud', 'மேகக்கணியில் உள்ளது', [term('cloud', 'மேகக்கணி')]).hits.length, 1);
  assert.equal(verify('AI matters', 'والذكاء الاصطناعي مهم', [term('AI', 'الذكاء الاصطناعي')]).hits.length, 1);
  assert.equal(verify('the server', 'Der Datenbankserver läuft', [term('server', 'Server')]).hits.length, 1);
  assert.equal(verify('Samsung phones', '삼성의 휴대폰', [term('Samsung', '삼성')]).hits.length, 1);
});

test('verify compares in NFC and ignores invisible characters', () => {
  const cafe = term('coffee shop', 'caf\u00E9');
  assert.equal(verify('a coffee shop', 'un cafe\u0301 ouvert', [cafe]).hits.length, 1);
  const ai = term('AI', 'الذكاء الاصطناعي');
  assert.equal(verify('AI matters', '\u200Fالذكاء\u200F الاصطناعي مهم', [ai]).hits.length, 1);
});

test('verify: an acronym must stand as a word, not be letters of another word', () => {
  const ai = term('artificial intelligence', 'AI');
  const check = (/** @type {string} */ target) => verify('artificial intelligence helps', target, [ai]).hits.length === 1;
  assert.ok(check('AI helps'));
  assert.ok(check('ai helps'), 'case still does not matter');
  assert.ok(check('Several AIs help'), 'a plural ending on the capitals');
  assert.ok(check("L'AI aide"), 'after an elided article');
  assert.ok(check('AI-based tools help'));
  assert.ok(check('このAIは役に立つ'), 'next to letters of another script');
  assert.ok(check('AIはここ'));
  assert.ok(!check('He said it helps again'));
  assert.ok(!check('The main aim is to maintain it'));
  assert.ok(!check('MAIL helps'));

  const mfa = term('Foreign Ministry', 'МИД');
  assert.equal(verify('the Foreign Ministry said', 'представитель МИДа заявил', [mfa]).hits.length, 1);
  assert.equal(verify('the Foreign Ministry said', 'это МИДИ-файл', [mfa]).misses.length, 1);

  const upi = term('UPI');
  assert.equal(verify('Pay by UPI', 'UPI से भुगतान करें', [upi]).hits.length, 1);
  assert.equal(verify('Pay by upi', 'The room is occupied', [upi]).misses.length, 1);
});

test('verify is calm about missing input', () => {
  assert.deepEqual(verify(/** @type {any} */ (null), /** @type {any} */ (undefined), [NOKIA]), { hits: [], misses: [] });
  assert.deepEqual(verify('Nokia', 'Nokia', /** @type {any} */ (null)), { hits: [], misses: [] });
  assert.equal(verify('Nokia', /** @type {any} */ (null), [NOKIA]).misses.length, 1);
});

// ---------------------------------------------------------------------------------------------
// promptBlock
// ---------------------------------------------------------------------------------------------

test('promptBlock lists each applicable term on a line under a one-line heading', () => {
  const block = promptBlock([NOKIA, ML_HI], { srcLang: 'en', tgtLang: 'hi' });
  const [heading, ...lines] = block.split('\n');
  assert.ok(heading.length > 10 && !heading.includes('→'));
  assert.match(heading, /glossary/i);
  assert.deepEqual(lines, ['Nokia (keep unchanged)', 'machine learning → मशीन लर्निंग']);
});

test('promptBlock is empty when no term applies', () => {
  assert.equal(promptBlock([], { srcLang: 'en', tgtLang: 'hi' }), '');
  assert.equal(promptBlock(/** @type {any} */ (null), {}), '');
  assert.equal(promptBlock([term('cloud', 'மேகக்கணி', { tgtLang: 'ta' })], { srcLang: 'en', tgtLang: 'hi' }), '');
  assert.equal(promptBlock([term('', 'x')]), '');
});

test('promptBlock leaves out terms of other language pairs', () => {
  const tamil = term('cloud', 'மேகக்கணி', { srcLang: 'en', tgtLang: 'ta' });
  const hindi = term('cloud', 'क्लाउड', { srcLang: 'en', tgtLang: 'hi' });
  const arabic = term('server', 'خادم', { tgtLang: 'ar' });
  const lines = (/** @type {string} */ tgtLang) => promptBlock([tamil, hindi, arabic, NOKIA], { srcLang: 'en', tgtLang }).split('\n').slice(1);
  assert.deepEqual(lines('ta'), ['cloud → மேகக்கணி', 'Nokia (keep unchanged)']);
  assert.deepEqual(lines('hi'), ['cloud → क्लाउड', 'Nokia (keep unchanged)']);
  assert.deepEqual(lines('ar'), ['server → خادم', 'Nokia (keep unchanged)']);
});

test('promptBlock lists at most 100 terms, or fewer on request', () => {
  const many = Array.from({ length: 150 }, (_, i) => term(`term${i}`, `लक्ष्य${i}`));
  const lines = promptBlock(many, { srcLang: 'en', tgtLang: 'hi' }).split('\n').slice(1);
  assert.equal(lines.length, 100);
  assert.equal(lines[0], 'term0 → लक्ष्य0');
  assert.equal(lines[99], 'term99 → लक्ष्य99');
  assert.equal(promptBlock(many, { max: 5 }).split('\n').length, 6);
  assert.equal(promptBlock(many, { max: 1000 }).split('\n').length, 101);
});

test('promptBlock can be limited to the terms that occur in one text', () => {
  const block = promptBlock([NOKIA, ML_HI, CLOUD_HI], { srcLang: 'en', tgtLang: 'hi', text: 'We moved machine learning to the cloud.' });
  assert.deepEqual(block.split('\n').slice(1), ['machine learning → मशीन लर्निंग', 'cloud → क्लाउड']);
  assert.equal(promptBlock([NOKIA, ML_HI], { text: 'Nothing here.' }), '');
});

test('promptBlock keeps every term on one line and each source once', () => {
  const messy = term('machine\n learning', '  मशीन\tलर्निंग ');
  const general = term('bank', 'Bank');
  const hindi = term('bank', 'बैंक', { tgtLang: 'hi' });
  const lines = promptBlock([messy, general, hindi], { srcLang: 'en', tgtLang: 'hi' }).split('\n').slice(1);
  assert.deepEqual(lines, ['machine learning → मशीन लर्निंग', 'bank → बैंक']);
});

// ---------------------------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------------------------

/** Terms without their ids. @param {Term[]} terms */
const withoutIds = (terms) => terms.map(({ id, ...rest }) => rest);

test('parseCsv reads source,target,srcLang,tgtLang,note without a header row', () => {
  const terms = parseCsv('machine learning,मशीन लर्निंग,en,hi,approved 2026\nNokia,,,,brand\ncloud,மேகக்கணி,en,ta\n');
  assert.deepEqual(withoutIds(terms), [
    { source: 'machine learning', target: 'मशीन लर्निंग', srcLang: 'en', tgtLang: 'hi', note: 'approved 2026' },
    { source: 'Nokia', target: null, note: 'brand' },
    { source: 'cloud', target: 'மேகக்கணி', srcLang: 'en', tgtLang: 'ta' },
  ]);
});

test('parseCsv detects a header row, in any column order and spelling', () => {
  const terms = parseCsv('Target,Source,Notes,Target Lang\nक्लाउड,cloud,infra,hi\n');
  assert.deepEqual(withoutIds(terms), [{ source: 'cloud', target: 'क्लाउड', tgtLang: 'hi', note: 'infra' }]);
  const plain = parseCsv('source,target,srcLang,tgtLang,note\ncloud,क्लाउड,en,hi,\n');
  assert.deepEqual(withoutIds(plain), [{ source: 'cloud', target: 'क्लाउड', srcLang: 'en', tgtLang: 'hi' }]);
  const notHeader = parseCsv('source,fuente\ntarget,objetivo\n');
  assert.deepEqual(notHeader.map((t) => t.source), ['source', 'target'], 'a row of ordinary words is data');
});

test('parseCsv accepts tab-separated text, also when terms contain commas', () => {
  const terms = parseCsv('source\ttarget\tsrcLang\ttgtLang\nHello, world\tनमस्ते, दुनिया\ten\thi\nNokia\t\t\t\n');
  assert.deepEqual(withoutIds(terms), [
    { source: 'Hello, world', target: 'नमस्ते, दुनिया', srcLang: 'en', tgtLang: 'hi' },
    { source: 'Nokia', target: null },
  ]);
});

test('parseCsv honours RFC 4180 quoting: commas, doubled quotes and line breaks inside fields', () => {
  const csv = 'source,target,srcLang,tgtLang,note\r\n'
    + '"Hello, world","नमस्ते, दुनिया",en,hi,"said ""warmly""\nat the start"\r\n'
    + '"5"" screen","5 इंच की स्क्रीन",en,hi,\r\n';
  assert.deepEqual(withoutIds(parseCsv(csv)), [
    { source: 'Hello, world', target: 'नमस्ते, दुनिया', srcLang: 'en', tgtLang: 'hi', note: 'said "warmly"\nat the start' },
    { source: '5" screen', target: '5 इंच की स्क्रीन', srcLang: 'en', tgtLang: 'hi' },
  ]);
});

test('parseCsv drops a byte-order mark, skips empty lines and rows without a source', () => {
  const terms = parseCsv('\uFEFFsource,target\r\n\r\ncloud,क्लाउड\r\n\n   \n,orphan target\n,,,\nNokia,\n\n');
  assert.deepEqual(withoutIds(terms), [{ source: 'cloud', target: 'क्लाउड' }, { source: 'Nokia', target: null }]);
  assert.deepEqual(parseCsv(''), []);
  assert.deepEqual(parseCsv('\uFEFF'), []);
  assert.deepEqual(parseCsv(/** @type {any} */ (null)), []);
  assert.equal(parseCsv('\uFEFFcloud,क्लाउड')[0].source, 'cloud', 'the mark is not part of the first term');
});

test('parseCsv treats a blank target as do-not-translate and trims and normalises values', () => {
  const [nokia, cafe] = parseCsv('  Nokia  ,   \ncafe\u0301 , cafe\u0301\n');
  assert.equal(nokia.source, 'Nokia');
  assert.equal(nokia.target, null);
  assert.equal(cafe.source, 'caf\u00E9');
  assert.equal(cafe.target, 'caf\u00E9');
});

test('parseCsv gives a term without an id a stable one, made of its source and languages', () => {
  const csv = 'cloud,क्लाउड,en,hi\ncloud,மேகக்கணி,en,ta\ncloud,Wolke\nNokia,\n';
  const first = parseCsv(csv);
  const second = parseCsv(csv);
  assert.deepEqual(first.map((t) => t.id), second.map((t) => t.id));
  assert.equal(new Set(first.map((t) => t.id)).size, 4, 'the same source for another pair is another term');
  for (const t of first) assert.ok(typeof t.id === 'string' && t.id.length >= 8);
  assert.equal(parseCsv('cloud,nuage,en,hi')[0].id, first[0].id, 'the id does not depend on the target');
  assert.equal(parseCsv('a,b\ncloud,क्लाउड,EN,hi')[1].id, first[0].id, 'nor on the position or the spelling of the tag');
});

test('parseCsv keeps ids and the case-sensitive flag when the file has them; a repeated id replaces the earlier row', () => {
  const terms = parseCsv('id,source,target,caseSensitive\nabc,US,अमेरिका,true\ndef,cloud,क्लाउड,\nabc,US,यूएस,yes\n');
  assert.deepEqual(terms, [
    { id: 'abc', source: 'US', target: 'यूएस', caseSensitive: true },
    { id: 'def', source: 'cloud', target: 'क्लाउड' },
  ]);
});

test('parseCsv reads right-to-left terms and semicolon-separated files', () => {
  const terms = parseCsv('source;target;srcLang;tgtLang\nالذكاء الاصطناعي;artificial intelligence;ar;en\nענן;cloud, the;he;en\n');
  assert.deepEqual(withoutIds(terms), [
    { source: 'الذكاء الاصطناعي', target: 'artificial intelligence', srcLang: 'ar', tgtLang: 'en' },
    { source: 'ענן', target: 'cloud, the', srcLang: 'he', tgtLang: 'en' },
  ]);
});

test('toCsv writes RFC 4180 text that parseCsv reads back to the same terms', () => {
  /** @type {Term[]} */
  const terms = [
    { id: 'a1', source: 'Hello, world', target: 'नमस्ते, दुनिया', srcLang: 'en', tgtLang: 'hi', note: 'said "warmly"\nat the start' },
    { id: 'a2', source: 'Nokia', target: null },
    { id: 'a3', source: 'US', target: 'அமெரிக்கா', tgtLang: 'ta', caseSensitive: true },
    { id: 'a4', source: 'الذكاء الاصطناعي', target: 'AI; "the" one', srcLang: 'ar', tgtLang: 'en' },
    { id: 'a5', source: '机器学习', target: 'machine\tlearning', srcLang: 'zh-Hans', note: 'tab inside' },
    { id: 'a6', source: '5" screen', target: '"quoted"' },
    { id: 'a7', source: 'source', target: 'target', note: 'looks like a header' },
  ];
  const csv = toCsv(terms);
  assert.deepEqual(parseCsv(csv), terms);
  assert.ok(csv.endsWith('\r\n') && !/[^\r]\n/.test(csv.replace(/"(?:[^"]|"")*"/g, '""')), 'records end in CRLF');
  assert.ok(csv.includes('"Hello, world"') && csv.includes('"said ""warmly""\nat the start"'));
  assert.deepEqual(parseCsv(toCsv(parseCsv(csv))), terms, 'and again');
});

test('toCsv can start with a byte-order mark, and an empty glossary is a header alone', () => {
  const csv = toCsv([{ id: 'a1', source: 'cloud', target: 'क्लाउड' }], { bom: true });
  assert.equal(csv.codePointAt(0), 0xfeff);
  assert.deepEqual(parseCsv(csv), [{ id: 'a1', source: 'cloud', target: 'क्लाउड' }]);
  assert.ok(!toCsv([{ id: 'a1', source: 'cloud', target: 'क्लाउड' }]).startsWith('\uFEFF'));
  assert.deepEqual(parseCsv(toCsv([])), []);
  assert.deepEqual(parseCsv(toCsv(/** @type {any} */ (null))), []);
});

test('ids generated on import survive an export and a second import', () => {
  const imported = parseCsv('cloud,क्लाउड,en,hi\nNokia,\n');
  assert.deepEqual(parseCsv(toCsv(imported)), imported);
});

// ---------------------------------------------------------------------------------------------
// Live round trip through a real engine
// ---------------------------------------------------------------------------------------------

const ENDPOINT = 'https://translate.googleapis.com/translate_a/single';

/**
 * @param {string} text @param {string} sl @param {string} tl @param {number} timeoutMs
 * @returns {Promise<string|null>} the translation, or null when the endpoint cannot be used right now
 */
async function googleTranslate(text, sl, tl, timeoutMs) {
  try {
    const url = `${ENDPOINT}?client=gtx&dt=t&sl=${sl}&tl=${tl}&q=${encodeURIComponent(text)}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return null;
    const body = await response.json();
    if (!Array.isArray(body?.[0])) return null;
    return body[0].map((/** @type {any[]} */ chunk) => chunk?.[0] ?? '').join('');
  } catch {
    return null;
  }
}

test('live: placeholders survive a real engine and come back as the glossary says (en → hi)', async (t) => {
  if (process.env.L10N_OFFLINE === '1') { t.skip('L10N_OFFLINE=1'); return; }
  if (await googleTranslate('Good morning', 'en', 'hi', 4000) === null) { t.skip('translation endpoint not reachable'); return; }

  const pixel = term('Pixel Buds');                                            // do not translate
  const ml = term('machine learning', 'मशीन लर्निंग', { srcLang: 'en', tgtLang: 'hi' });
  const source = 'Our new Pixel Buds use machine learning to translate speech, and machine learning keeps improving.';
  const guarded = protect(source, [pixel, ml], { srcLang: 'en', tgtLang: 'hi' });
  assert.equal(guarded.slots.length, 2);

  const translated = await googleTranslate(guarded.text, 'en', 'hi', 15000);
  if (translated === null) { t.skip('translation endpoint stopped answering'); return; }
  t.diagnostic(`engine output: ${translated}`);

  const result = restore(translated, guarded.slots);
  t.diagnostic(`restored:      ${result.text}`);
  assert.deepEqual(result.lost, []);
  assert.equal(result.restored, 2);
  assert.ok(result.text.includes('Pixel Buds'));
  assert.ok(result.text.includes('मशीन लर्निंग'));
  for (const slot of guarded.slots) assert.ok(!result.text.includes(slot.placeholder));
  assert.match(result.text, /\p{Script=Devanagari}/u, 'the sentence around the terms was translated');
  assert.deepEqual(verify(source, result.text, [pixel, ml], { srcLang: 'en', tgtLang: 'hi' }).misses, []);
});
