import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  compactLocale, compactScale, describeMagnitude, foldKey, foldText, indianScale, indianScaleLabel, languageOf,
  magnitudeInfo, magnitudeValue, magnitudeWordsFor, matchNumberWords, numberSeparators, parseLocalizedNumber,
  parseNumberDetail, precisionOf, resolveLocale, toDigits, usesEnglishWords,
} from '../../web/js/l10n/numerals.js';

const NBSP = '\u00A0';
const NNBSP = '\u202F';

/** Number words are matched on folded, lower-cased text: do what adapt.js does. */
const words = (text, lang) => matchNumberWords(foldText(text).lower, 0, lang);

describe('toDigits', () => {
  it('transliterates every supported script to Latin digits', () => {
    const samples = {
      deva: '०१२३४५६७८९', beng: '০১২৩৪৫৬৭৮৯', guru: '੦੧੨੩੪੫੬੭੮੯', gujr: '૦૧૨૩૪૫૬૭૮૯', orya: '୦୧୨୩୪୫୬୭୮୯',
      tamldec: '௦௧௨௩௪௫௬௭௮௯', telu: '౦౧౨౩౪౫౬౭౮౯', knda: '೦೧೨೩೪೫೬೭೮೯', mlym: '൦൧൨൩൪൫൬൭൮൯', arab: '٠١٢٣٤٥٦٧٨٩',
      arabext: '۰۱۲۳۴۵۶۷۸۹', thai: '๐๑๒๓๔๕๖๗๘๙', fullwide: '０１２３４５６７８９',
    };
    for (const [system, digits] of Object.entries(samples)) {
      assert.equal(toDigits(digits, 'latn'), '0123456789', system);
      assert.equal(toDigits('0123456789', system), digits, system);
    }
  });

  it('defaults to Latin digits and leaves everything that is not a digit alone', () => {
    assert.equal(toDigits('₹१२,५००.५० लगभग'), '₹12,500.50 लगभग');
    assert.equal(toDigits('السعر ٣٫٥ ريال', 'latn'), 'السعر 3٫5 ريال');
  });

  it('converts between two non-Latin scripts', () => {
    assert.equal(toDigits('٢٠٢٧', 'deva'), '२०२७');
    assert.equal(toDigits('२०२७', 'arabext'), '۲۰۲۷');
  });

  it("treats Intl's 'taml' as the decimal Tamil digits", () => {
    assert.equal(toDigits('2027', 'taml'), '௨௦௨௭');
  });

  it('returns the input for an unknown numbering system and tolerates non-strings', () => {
    assert.equal(toDigits('123', 'klingon'), '123');
    assert.equal(toDigits(undefined, 'latn'), '');
    assert.equal(toDigits(null), '');
  });
});

describe('parseLocalizedNumber', () => {
  it('parses the contract examples', () => {
    assert.equal(parseLocalizedNumber('1,00,000'), 100000);
    assert.equal(parseLocalizedNumber('1.000,5', 'de'), 1000.5);
    assert.equal(parseLocalizedNumber('१२,५००'), 12500);
    assert.equal(parseLocalizedNumber('٣٫٥'), 3.5);
  });

  it('parses Western and Indian grouping', () => {
    assert.equal(parseLocalizedNumber('1,234,567.89', 'en'), 1234567.89);
    assert.equal(parseLocalizedNumber('12,34,567', 'hi'), 1234567);
    assert.equal(parseLocalizedNumber('12,34,567.5', 'en-IN'), 1234567.5);
    assert.equal(parseLocalizedNumber('1,23,45,67,890', 'en-IN'), 1234567890);
  });

  it('parses European formats, with every kind of space as a thousands mark', () => {
    assert.equal(parseLocalizedNumber('1.234.567,89', 'de'), 1234567.89);
    assert.equal(parseLocalizedNumber('1 234 567,89', 'fr'), 1234567.89);
    assert.equal(parseLocalizedNumber(`1${NBSP}234${NBSP}567,89`, 'fr'), 1234567.89);
    assert.equal(parseLocalizedNumber(`1${NNBSP}234${NNBSP}567,89`, 'fr'), 1234567.89);
    assert.equal(parseLocalizedNumber("1'234'567.89", 'de-CH'), 1234567.89);
    assert.equal(parseLocalizedNumber('1’234’567', 'de-CH'), 1234567);
  });

  it('lets the language decide what a lone separator means', () => {
    assert.equal(parseLocalizedNumber('1,234', 'en'), 1234);
    assert.equal(parseLocalizedNumber('1,234', 'de'), 1.234);
    assert.equal(parseLocalizedNumber('1.234', 'de'), 1234);
    assert.equal(parseLocalizedNumber('1.234', 'en'), 1.234);
    assert.equal(parseLocalizedNumber('5,5', 'de'), 5.5);
    assert.equal(parseLocalizedNumber('1.5', 'de'), 1.5, 'a dot that cannot be grouping is a decimal point everywhere');
  });

  it('parses digits of Indian scripts, Arabic-Indic and Extended Arabic-Indic', () => {
    assert.equal(parseLocalizedNumber('১২,৩৪,৫৬৭', 'bn'), 1234567);
    assert.equal(parseLocalizedNumber('૧૨૫', 'gu'), 125);
    assert.equal(parseLocalizedNumber('੧੨੫', 'pa'), 125);
    assert.equal(parseLocalizedNumber('௧௨௫', 'ta'), 125);
    assert.equal(parseLocalizedNumber('౧౨౫.౫', 'te'), 125.5);
    assert.equal(parseLocalizedNumber('೧೨೫', 'kn'), 125);
    assert.equal(parseLocalizedNumber('൧൨൫', 'ml'), 125);
    assert.equal(parseLocalizedNumber('୧୨୫', 'or'), 125);
    assert.equal(parseLocalizedNumber('١٬٢٣٤٫٥', 'ar'), 1234.5);
    assert.equal(parseLocalizedNumber('۱۲۳', 'fa'), 123);
    assert.equal(parseLocalizedNumber('１２３', 'ja'), 123);
  });

  it('reads signs, including the typographic minus', () => {
    assert.equal(parseLocalizedNumber('-5'), -5);
    assert.equal(parseLocalizedNumber('\u22125.5'), -5.5);
    assert.equal(parseLocalizedNumber('+12'), 12);
    assert.equal(parseLocalizedNumber(' 42 '), 42);
  });

  it('returns NaN for anything that is not one well-formed number', () => {
    for (const bad of ['', 'abc', '1,2,3', '12,3456', '1.2.3', '1,5', '5 miles', '1..2', '٣٫٥٫١', ',', '1 23']) {
      assert.ok(Number.isNaN(parseLocalizedNumber(bad, 'en')), JSON.stringify(bad));
    }
    assert.ok(Number.isNaN(parseLocalizedNumber(/** @type {any} */ (12))));
    assert.ok(Number.isNaN(parseLocalizedNumber(/** @type {any} */ (null))));
  });
});

describe('parseNumberDetail', () => {
  it('remembers how precisely the number was written', () => {
    assert.deepEqual(parseNumberDetail('1200', 'en'), { value: 1200, decimals: 0, significant: 2 });
    assert.deepEqual(parseNumberDetail('98.6', 'en'), { value: 98.6, decimals: 1, significant: 3 });
    assert.deepEqual(parseNumberDetail('5', 'en'), { value: 5, decimals: 0, significant: 1 });
    assert.deepEqual(parseNumberDetail('0.30', 'en'), { value: 0.3, decimals: 2, significant: 2 });
    assert.deepEqual(parseNumberDetail('१०५', 'hi'), { value: 105, decimals: 0, significant: 3 });
    assert.equal(parseNumberDetail('nope', 'en'), null);
  });
});

describe('magnitudeValue', () => {
  it('knows the contract words and abbreviations', () => {
    const expected = {
      lakh: 1e5, lac: 1e5, 'लाख': 1e5, crore: 1e7, 'करोड़': 1e7, million: 1e6, billion: 1e9, thousand: 1e3, 'हज़ार': 1e3,
      k: 1e3, m: 1e6, bn: 1e9,
    };
    for (const [word, value] of Object.entries(expected)) assert.equal(magnitudeValue(word), value, word);
  });

  it('ignores case, plural forms, a trailing dot, and the nukta people leave out', () => {
    assert.equal(magnitudeValue('Million'), 1e6);
    assert.equal(magnitudeValue('CRORE'), 1e7);
    assert.equal(magnitudeValue('lakhs'), 1e5);
    assert.equal(magnitudeValue('crores'), 1e7);
    assert.equal(magnitudeValue('Cr.'), 1e7);
    assert.equal(magnitudeValue('करोड'), 1e7);
    assert.equal(magnitudeValue('हजार'), 1e3);
    assert.equal(magnitudeValue('hazaar'), 1e3);
  });

  it('knows lakh and crore in the languages of South Asia, including right-to-left Urdu', () => {
    const lakh = { bn: 'লাখ', mr: 'लाख', gu: 'લાખ', pa: 'ਲੱਖ', ta: 'லட்சம்', te: 'లక్ష', kn: 'ಲಕ್ಷ', ml: 'ലക്ഷം', or: 'ଲକ୍ଷ', as: 'লাখ', ur: 'لاکھ', ne: 'लाख' };
    const crore = { bn: 'কোটি', mr: 'कोटी', gu: 'કરોડ', pa: 'ਕਰੋੜ', ta: 'கோடி', te: 'కోటి', kn: 'ಕೋಟಿ', ml: 'കോടി', or: 'କୋଟି', as: 'কোটি', ur: 'کروڑ', ne: 'करोड' };
    for (const [lang, word] of Object.entries(lakh)) assert.equal(magnitudeValue(word, lang), 1e5, `${lang} lakh`);
    for (const [lang, word] of Object.entries(crore)) assert.equal(magnitudeValue(word, lang), 1e7, `${lang} crore`);
  });

  it('a non-Latin word means the same whatever the text was labelled as', () => {
    assert.equal(magnitudeValue('लाख', 'en'), 1e5);
    assert.equal(magnitudeValue('کروڑ', 'en'), 1e7);
    assert.equal(magnitudeValue('万', 'en'), 1e4);
  });

  it('uses the long scale where the language does: "Billion" is 1e12 in German and French', () => {
    assert.equal(magnitudeValue('billion', 'en'), 1e9);
    assert.equal(magnitudeValue('Billion', 'de'), 1e12);
    assert.equal(magnitudeValue('Milliarde', 'de'), 1e9);
    assert.equal(magnitudeValue('Milliarden', 'de'), 1e9);
    assert.equal(magnitudeValue('billion', 'fr'), 1e12);
    assert.equal(magnitudeValue('milliard', 'fr'), 1e9);
    assert.equal(magnitudeValue('millón', 'es'), 1e6);
    assert.equal(magnitudeValue('millon', 'es'), 1e6);
    assert.equal(magnitudeValue('billion', 'hi'), 1e9, 'English words are mixed into Hindi');
  });

  it('knows the East Asian myriads', () => {
    assert.equal(magnitudeValue('万', 'ja'), 1e4);
    assert.equal(magnitudeValue('億', 'ja'), 1e8);
    assert.equal(magnitudeValue('亿', 'zh'), 1e8);
    assert.equal(magnitudeValue('억', 'ko'), 1e8);
  });

  it('returns null for words that are not magnitudes', () => {
    assert.equal(magnitudeValue('banana'), null);
    assert.equal(magnitudeValue(''), null);
    assert.equal(magnitudeValue('lakh', 'de'), null, 'German text does not borrow English number words');
    assert.equal(magnitudeValue(/** @type {any} */ (undefined)), null);
    assert.equal(magnitudeValue(/** @type {any} */ (7)), null);
  });
});

describe('magnitudeInfo', () => {
  it('says which counting system a word belongs to', () => {
    assert.deepEqual(magnitudeInfo('lakh'), { value: 1e5, scale: 'indian' });
    assert.deepEqual(magnitudeInfo('करोड़'), { value: 1e7, scale: 'indian' });
    assert.deepEqual(magnitudeInfo('अरब'), { value: 1e9, scale: 'indian' });
    assert.deepEqual(magnitudeInfo('million'), { value: 1e6, scale: 'western' });
    assert.deepEqual(magnitudeInfo('thousand'), { value: 1e3, scale: 'neutral' });
    assert.deepEqual(magnitudeInfo('万', 'ja'), { value: 1e4, scale: 'myriad' });
    assert.deepEqual(magnitudeInfo('cr'), { value: 1e7, scale: 'indian' });
    assert.deepEqual(magnitudeInfo('k'), { value: 1e3, scale: 'neutral' });
  });

  it('offers English words to English and South Asian text only', () => {
    assert.ok(magnitudeWordsFor('en').has('million'));
    assert.ok(magnitudeWordsFor('ta').has('crore'));
    assert.ok(!magnitudeWordsFor('de').has('lakh'));
    assert.ok(magnitudeWordsFor('de').has(foldKey('लाख')), 'Devanagari words are offered everywhere');
    assert.ok(usesEnglishWords('hi-IN') && usesEnglishWords('en') && usesEnglishWords('') && !usesEnglishWords('fr'));
  });
});

describe('describeMagnitude', () => {
  const plain = (locale, value) => new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value);
  const compact = (locale, value) => new Intl.NumberFormat(locale, { notation: 'compact', compactDisplay: 'long', maximumFractionDigits: 2 }).format(value);

  it('matches the contract examples', () => {
    assert.equal(describeMagnitude(2500000, 'indian', 'en-IN'), '25 lakh');
    assert.equal(describeMagnitude(2500000, 'western', 'en-US'), compact('en-US', 2500000));
    assert.match(describeMagnitude(2500000, 'western', 'en-US'), /^2\.5 million$/u);
  });

  it('says lakh and crore in the listener’s language, with numbers formatted by Intl', () => {
    const labels = {
      en: ['lakh', 'crore'], hi: ['लाख', 'करोड़'], bn: ['লাখ', 'কোটি'], mr: ['लाख', 'कोटी'], gu: ['લાખ', 'કરોડ'], pa: ['ਲੱਖ', 'ਕਰੋੜ'],
      ta: ['லட்சம்', 'கோடி'], te: ['లక్ష', 'కోటి'], kn: ['ಲಕ್ಷ', 'ಕೋಟಿ'], ml: ['ലക്ഷം', 'കോടി'], or: ['ଲକ୍ଷ', 'କୋଟି'], as: ['লাখ', 'কোটি'],
      ur: ['لاکھ', 'کروڑ'], ne: ['लाख', 'करोड'],
    };
    for (const [lang, [lakh, crore]] of Object.entries(labels)) {
      const locale = resolveLocale(`${lang}-IN`);
      assert.equal(describeMagnitude(2500000, 'indian', `${lang}-IN`), `${plain(locale, 25)} ${lakh}`, `${lang} lakh`);
      assert.equal(describeMagnitude(30000000, 'indian', `${lang}-IN`), `${plain(locale, 3)} ${crore}`, `${lang} crore`);
    }
  });

  it('keeps fractions of a lakh or crore to two decimals', () => {
    assert.equal(describeMagnitude(1234567, 'indian', 'en-IN'), '12.35 lakh');
    assert.equal(describeMagnitude(15000000, 'indian', 'en-IN'), '1.5 crore');
  });

  it('prefers "10,000 crore" and "lakh crore" over arab and kharab', () => {
    assert.equal(describeMagnitude(1e11, 'indian', 'en-IN'), '10,000 crore');
    assert.equal(describeMagnitude(1e12, 'indian', 'en-IN'), '1 lakh crore');
    assert.equal(describeMagnitude(5e12, 'indian', 'hi-IN'), `${plain('hi-IN', 5)} लाख करोड़`);
  });

  it('uses million, billion and trillion from Intl for Western counting', () => {
    assert.equal(describeMagnitude(30000000, 'western', 'en-US'), compact('en-US', 30000000));
    assert.equal(describeMagnitude(1.5e9, 'western', 'de'), compact('de', 1.5e9));
    assert.equal(describeMagnitude(2e12, 'western', 'fr-FR'), compact('fr-FR', 2e12));
    assert.match(describeMagnitude(7e9, 'western', 'en-GB'), /billion/u);
  });

  it('does not say "crore" to a Western listener whose locale is Indian English', () => {
    assert.equal(describeMagnitude(30000000, 'western', 'en-IN'), compact('en', 30000000));
  });

  it('returns the plain number below one lakh or one million', () => {
    assert.equal(describeMagnitude(99999, 'indian', 'en-IN'), plain('en-IN', 99999));
    assert.equal(describeMagnitude(500000, 'western', 'en-US'), '500,000');
    assert.equal(describeMagnitude(500000, 'western', 'de-DE'), plain('de-DE', 500000));
  });

  it('never depends on the ambient locale: unknown locales resolve to English', () => {
    assert.equal(describeMagnitude(2500000, 'indian', 'zz-ZZ'), '25 lakh');
    assert.equal(describeMagnitude(2500000, 'western', /** @type {any} */ (undefined)), compact('en', 2500000));
    assert.equal(describeMagnitude(NaN, 'western', 'en'), '');
  });
});

describe('scales and locale helpers', () => {
  it('picks the lakh/crore divisor', () => {
    assert.equal(indianScale(99999), null);
    assert.deepEqual(indianScale(250000), { divisor: 1e5, words: ['lakh'] });
    assert.deepEqual(indianScale(3e7), { divisor: 1e7, words: ['crore'] });
    assert.deepEqual(indianScale(1e11), { divisor: 1e7, words: ['crore'] });
    assert.deepEqual(indianScale(2e12), { divisor: 1e12, words: ['lakh', 'crore'] });
    assert.equal(indianScaleLabel(['lakh', 'crore'], 'hi-IN'), 'लाख करोड़');
    assert.equal(indianScaleLabel(['crore'], 'sv-SE'), 'crore', 'languages without an entry get the English words');
  });

  it('recognises which counting system a locale’s compact notation uses', () => {
    assert.equal(compactScale('en-US'), 'western');
    assert.equal(compactScale('en-IN'), 'indian');
    assert.equal(compactScale('ja'), 'myriad');
    assert.equal(compactLocale('en-IN', 'western'), 'en');
    assert.equal(compactLocale('en-US', 'indian'), null);
    assert.equal(compactLocale('en-IN', 'indian'), 'en-IN');
  });

  it('resolves locales and separators explicitly', () => {
    assert.equal(resolveLocale('hi-IN'), 'hi-IN');
    assert.equal(resolveLocale('zz-ZZ'), 'en');
    assert.equal(resolveLocale('not a locale'), 'en');
    assert.equal(resolveLocale(/** @type {any} */ (undefined)), 'en');
    assert.equal(languageOf('zh_Hant'), 'zh');
    assert.equal(languageOf('EN-us'), 'en');
    assert.equal(languageOf(undefined), '');
    assert.deepEqual(numberSeparators('de'), { decimal: ',', group: '.' });
    assert.deepEqual(numberSeparators('en'), { decimal: '.', group: ',' });
    assert.deepEqual(numberSeparators('zz-ZZ'), { decimal: '.', group: ',' });
    assert.equal(numberSeparators('fr').decimal, ',');
  });
});

describe('foldText', () => {
  it('folds digits, look-alikes and compatibility forms while keeping a map back to the original', () => {
    const text = 'कीमत ₹१२,५०० है';
    const folded = foldText(text);
    const at = folded.lower.indexOf('12,500');
    assert.ok(at > 0);
    assert.equal(text.slice(folded.starts[at], folded.ends[at + 5]), '१२,५००');
    assert.equal(folded.lower.length, folded.cased.length);
    assert.equal(folded.starts.length, folded.lower.length);
  });

  it('expands one character into several units that all point at it', () => {
    const folded = foldText('25℃');
    assert.equal(folded.cased, '25°C');
    assert.equal(folded.lower, '25°c');
    assert.deepEqual(folded.starts, [0, 1, 2, 2]);
    assert.deepEqual(folded.ends, [1, 2, 3, 3]);
    assert.equal(foldText('５ｋｍ').lower, '5km');
  });

  it('handles characters outside the BMP without losing count', () => {
    const text = '🚗 5 km';
    const folded = foldText(text);
    const at = folded.lower.indexOf('5');
    assert.equal(text.slice(folded.starts[at], folded.ends[at]), '5');
    assert.equal(folded.starts[at], 3, 'the emoji is two UTF-16 units');
  });

  it('removes accents on Latin letters only, nuktas, Arabic vowel points and invisible characters', () => {
    assert.equal(foldKey('Millón'), 'millon');
    assert.equal(foldKey('mille\u0301simo'), 'millesimo');
    assert.equal(foldKey('हज़ार'), foldKey('हजार'));
    assert.equal(foldKey('पाँच'), foldKey('पांच'));
    assert.equal(foldKey('مُحَمَّد'), 'محمد');
    assert.equal(foldKey('kilo\u00ADmeter\u200B'), 'kilometer');
    assert.equal(foldKey('й'), foldKey('и\u0306'), 'precomposed and decomposed й fold alike');
    assert.notEqual(foldKey('й'), foldKey('и'), 'Cyrillic й is a letter, not и with an accent');
  });

  it('unifies dashes, primes and degree signs but keeps spaces and superscripts distinct', () => {
    assert.equal(foldKey('5–10'), '5-10');
    assert.equal(foldKey('5′10″'), '5\'10"');
    assert.equal(foldKey('20º'), '20°');
    assert.equal(foldKey(`5${NBSP}km`), `5${NBSP}km`);
    assert.equal(foldKey('m²'), 'm²');
  });
});

describe('matchNumberWords', () => {
  it('reads English cardinals up to the hundreds', () => {
    assert.deepEqual(words('five miles', 'en'), { value: 5, end: 4 });
    assert.deepEqual(words('Twenty-five dollars', 'en'), { value: 25, end: 11 });
    assert.deepEqual(words('ninety nine', 'en'), { value: 99, end: 11 });
    assert.deepEqual(words('a hundred dollars', 'en'), { value: 100, end: 9 });
    assert.deepEqual(words('one hundred and fifty', 'en'), { value: 150, end: 21 });
    assert.deepEqual(words('fifteen hundred', 'en'), { value: 1500, end: 15 });
    assert.deepEqual(words('zero degrees', 'en'), { value: 0, end: 4 });
  });

  it('reads halves', () => {
    assert.deepEqual(words('two and a half million', 'en'), { value: 2.5, end: 14 });
    assert.deepEqual(words('half a mile', 'en'), { value: 0.5, end: 6 });
    assert.deepEqual(words('half an acre', 'en'), { value: 0.5, end: 7 });
    assert.deepEqual(words('a half', 'en'), { value: 0.5, end: 6 });
  });

  it('flags a bare article and refuses runs that are not one number', () => {
    assert.deepEqual(words('a million', 'en'), { value: 1, end: 1, article: true });
    assert.equal(words('nineteen ninety', 'en').value, null);
    assert.equal(words('twenty thirty', 'en').value, null);
    assert.equal(words('miles', 'en'), null);
    assert.equal(words('and five', 'en'), null);
  });

  it('only reads English words where English applies', () => {
    assert.equal(words('five', 'de'), null);
    assert.equal(words('five', 'fr'), null);
    assert.deepEqual(words('five', 'hi'), { value: 5, end: 4 });
  });

  it('reads Hindi cardinals and the fraction words', () => {
    assert.equal(words('पाँच किलोमीटर', 'hi').value, 5);
    assert.equal(words('पांच', 'hi').value, 5);
    assert.equal(words('बीस डॉलर', 'hi').value, 20);
    assert.equal(words('निन्यानवे', 'hi').value, 99);
    assert.equal(words('डेढ़ किलो', 'hi').value, 1.5);
    assert.equal(words('ढाई लाख', 'hi').value, 2.5);
    assert.equal(words('साढ़े तीन किलो', 'hi').value, 3.5);
    assert.equal(words('सवा दो', 'hi').value, 2.25);
    assert.equal(words('पौने चार', 'hi').value, 3.75);
    assert.equal(words('दो तीन', 'hi').value, null, '"two three" means two or three');
    assert.equal(words('किलोमीटर', 'hi'), null);
  });

  it('reports where the words end so callers can keep reading', () => {
    const lower = foldText('about twenty-five miles').lower;
    const found = matchNumberWords(lower, 6, 'en');
    assert.equal(found.value, 25);
    assert.equal(lower.slice(6, found.end), 'twenty-five');
  });
});

describe('precisionOf', () => {
  it('derives precision from a spoken value', () => {
    assert.deepEqual(precisionOf(2.5), { significant: 2, decimals: 1 });
    assert.deepEqual(precisionOf(100), { significant: 1, decimals: 0 });
    assert.deepEqual(precisionOf(25), { significant: 2, decimals: 0 });
    assert.deepEqual(precisionOf(0.5), { significant: 1, decimals: 1 });
  });
});
