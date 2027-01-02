import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { parseMessage, formatMessage, messageArgs, pseudoLocalize, i18n, t, fmt, RTL_LANGS, NATIVE_DIGITS } from '../../web/js/core/i18n.js';

const DEVANAGARI_DIGITS = /[०-९]/u;
const ARABIC_INDIC_DIGITS = /[٠-٩]/u;
const ASCII_DIGITS = /[0-9]/;

// ---------------------------------------------------------------------------------------------
// parseMessage
// ---------------------------------------------------------------------------------------------
describe('parseMessage', () => {
  test('plain text is a single text node, the empty message has none', () => {
    assert.deepEqual(parseMessage('Hello, world'), ['Hello, world']);
    assert.deepEqual(parseMessage(''), []);
    assert.deepEqual(parseMessage('नमस्ते दुनिया'), ['नमस्ते दुनिया']);
  });

  test('simple arguments, with or without inner spaces', () => {
    assert.deepEqual(parseMessage('Hi {name}!'), ['Hi ', { arg: 'name' }, '!']);
    assert.deepEqual(parseMessage('{ name }'), [{ arg: 'name' }]);
    assert.deepEqual(parseMessage('{a}{b}'), [{ arg: 'a' }, { arg: 'b' }]);
  });

  test('typed arguments keep their type and style', () => {
    assert.deepEqual(parseMessage('{n, number}'), [{ arg: 'n', type: 'number' }]);
    assert.deepEqual(parseMessage('{n, number, percent}'), [{ arg: 'n', type: 'number', style: 'percent' }]);
    assert.deepEqual(parseMessage('{d,date,long}'), [{ arg: 'd', type: 'date', style: 'long' }]);
    assert.deepEqual(parseMessage('{d, time, short}'), [{ arg: 'd', type: 'time', style: 'short' }]);
  });

  test('plural blocks expose options, exact selectors, "#" and the offset', () => {
    const [node] = parseMessage('{n, plural, offset:1 =0 {none} one {# more} other {# more}}');
    assert.equal(typeof node, 'object');
    const block = /** @type {any} */ (node);
    assert.equal(block.arg, 'n');
    assert.equal(block.type, 'plural');
    assert.equal(block.offset, 1);
    assert.deepEqual(Object.keys(block.options), ['=0', 'one', 'other']);
    assert.deepEqual(block.options.one, [{ arg: '#' }, ' more']);
  });

  test('select and selectordinal blocks are recognised, also without optional spaces and across lines', () => {
    const select = /** @type {any} */ (parseMessage('{g,select,female{her}male{his}other{their}}')[0]);
    assert.equal(select.type, 'select');
    assert.deepEqual(Object.keys(select.options), ['female', 'male', 'other']);
    const ordinal = /** @type {any} */ (parseMessage('{n, selectordinal,\n  one {#st}\n  other {#th}\n}')[0]);
    assert.equal(ordinal.type, 'selectordinal');
    assert.deepEqual(Object.keys(ordinal.options), ['one', 'other']);
  });

  test('"#" is only special inside plural and selectordinal', () => {
    assert.deepEqual(parseMessage('Issue #5'), ['Issue #5']);
    const select = /** @type {any} */ (parseMessage('{g, select, other {#1}}')[0]);
    assert.deepEqual(select.options.other, ['#1']);
  });

  test('the same source parses to the same structure every time', () => {
    const source = '{n, plural, one {# {unit}} other {# {unit}s}}';
    assert.deepEqual(parseMessage(source), parseMessage(source));
  });

  const MALFORMED = [
    ['{', /expected an identifier/],
    ['{}', /expected an identifier/],
    ['{name', /expected "," or "\}"/],
    ['{first name}', /expected "," or "\}"/],
    ['{n,', /expected an identifier/],
    ['{n, number', /expected "\}"/],
    ['{n, plural}', /expected "," after "plural"/],
    ['{n, plural, one {x}}', /"plural" needs an "other" option/],
    ['{g, select, a {x}}', /"select" needs an "other" option/],
    ['{n, selectordinal, one {x}}', /"selectordinal" needs an "other" option/],
    ['{n, plural, one x other {y}}', /expected "\{" after option "one"/],
    ['{n, plural, offset:x other {y}}', /bad plural offset/],
    ['{g, select, other {x}', /unterminated argument/],
    ['{n, plural, other {{b}}', /unterminated argument/],
    ['a } b', /unmatched "\}"/],
    ['{n, plural, other {x}} }', /unmatched "\}"/],
  ];
  for (const [source, expected] of MALFORMED) {
    test(`rejects ${JSON.stringify(source)} with a message that says what and where`, () => {
      assert.throws(() => parseMessage(source), (err) => {
        assert.ok(err instanceof SyntaxError);
        assert.match(err.message, expected);
        assert.match(err.message, /at offset \d+/);
        assert.ok(err.message.includes(JSON.stringify(source)), 'the message quotes the source');
        return true;
      });
    });
  }

  test('a malformed message keeps failing (errors are not cached as successes)', () => {
    assert.throws(() => parseMessage('{oops'), SyntaxError);
    assert.throws(() => parseMessage('{oops'), SyntaxError);
  });
});

// ---------------------------------------------------------------------------------------------
// formatMessage
// ---------------------------------------------------------------------------------------------
describe('formatMessage: arguments', () => {
  test('substitutes strings, including non-Latin and right-to-left text', () => {
    assert.equal(formatMessage('Hello, {name}!', { name: 'Zoë' }), 'Hello, Zoë!');
    assert.equal(formatMessage('नमस्ते, {name}!', { name: 'ज़ोया' }, 'hi'), 'नमस्ते, ज़ोया!');
    assert.equal(formatMessage('مرحبا يا {name}', { name: 'ليلى' }, 'ar'), 'مرحبا يا ليلى');
    assert.equal(formatMessage('{a}{b}', { a: '👩‍👩‍👧', b: '日本' }), '👩‍👩‍👧日本');
  });

  test('accepts a parsed message as well as a source string', () => {
    assert.equal(formatMessage(parseMessage('{a} + {a}'), { a: 'x' }), 'x + x');
  });

  test('a missing argument stays visible instead of printing "undefined"', () => {
    assert.equal(formatMessage('Hi {name}', {}), 'Hi {name}');
    assert.equal(formatMessage('Hi {name}'), 'Hi {name}');
    assert.equal(formatMessage('Hi {name}', { name: null }), 'Hi {name}');
  });

  test('falsy values are real values', () => {
    assert.equal(formatMessage('{n}|{s}|{b}', { n: 0, s: '', b: false }), '0||false');
  });

  test('argument names never resolve to Object.prototype members', () => {
    assert.equal(formatMessage('{constructor} {toString}', {}), '{constructor} {toString}');
    assert.equal(formatMessage('{constructor}', { constructor: 'ok' }), 'ok');
  });

  test('plain numeric arguments use the digits and grouping of the locale', () => {
    assert.equal(formatMessage('{n}', { n: 1234567.5 }, 'en'), new Intl.NumberFormat('en').format(1234567.5));
    assert.equal(formatMessage('{n}', { n: 1234567.5 }, 'de'), new Intl.NumberFormat('de').format(1234567.5));
    const hindi = formatMessage('{n}', { n: 1234567 }, 'hi-IN-u-nu-deva');
    assert.equal(hindi, new Intl.NumberFormat('hi-IN-u-nu-deva').format(1234567));
    assert.match(hindi, DEVANAGARI_DIGITS);
    assert.doesNotMatch(hindi, ASCII_DIGITS);
    const arabic = formatMessage('{n}', { n: 2027 }, 'ar-EG-u-nu-arab');
    assert.match(arabic, ARABIC_INDIC_DIGITS);
    assert.doesNotMatch(arabic, ASCII_DIGITS);
  });

  test('a numeric string is text and is not reformatted', () => {
    assert.equal(formatMessage('{code}', { code: '004711' }, 'de'), '004711');
  });

  test('number styles: default, integer, percent, compact', () => {
    const cases = [
      ['{n, number}', 1234.56, 'de', undefined],
      ['{n, number, integer}', 1234.56, 'de', { maximumFractionDigits: 0 }],
      ['{n, number, percent}', 0.42, 'ar-EG', { style: 'percent' }],
      ['{n, number, percent}', 0.42, 'hi-IN-u-nu-deva', { style: 'percent' }],
      ['{n, number, compact}', 12345, 'ja', { notation: 'compact' }],
    ];
    for (const [source, value, locale, options] of cases) {
      assert.equal(formatMessage(source, { n: value }, locale), new Intl.NumberFormat(locale, options).format(value), `${source} in ${locale}`);
    }
    assert.match(formatMessage('{n, number, percent}', { n: 0.42 }, 'hi-IN-u-nu-deva'), DEVANAGARI_DIGITS);
  });

  test('date and time arguments follow the locale and the requested style', () => {
    const when = new Date(Date.UTC(2027, 0, 2, 12, 30));
    for (const locale of ['en', 'ja', 'ar-EG', 'hi-IN-u-nu-deva']) {
      assert.equal(formatMessage('{d, date}', { d: when }, locale), new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(when));
      assert.equal(formatMessage('{d, date, long}', { d: when }, locale), new Intl.DateTimeFormat(locale, { dateStyle: 'long' }).format(when));
      assert.equal(formatMessage('{d, date, full}', { d: when }, locale), new Intl.DateTimeFormat(locale, { dateStyle: 'full' }).format(when));
      assert.equal(formatMessage('{d, time}', { d: when }, locale), new Intl.DateTimeFormat(locale, { timeStyle: 'short' }).format(when));
      assert.equal(formatMessage('{d, time, medium}', { d: when }, locale), new Intl.DateTimeFormat(locale, { timeStyle: 'medium' }).format(when));
    }
    assert.notEqual(formatMessage('{d, date, long}', { d: when }, 'ja'), formatMessage('{d, date, long}', { d: when }, 'en'));
  });
});

describe('formatMessage: plural', () => {
  const ALL = '{n, plural, zero {zero} one {one} two {two} few {few} many {many} other {other}}';

  /** CLDR cardinal categories. */
  const CARDINAL = {
    en: [[0, 'other'], [1, 'one'], [2, 'other'], [1.5, 'other'], [100, 'other']],
    hi: [[0, 'one'], [1, 'one'], [2, 'other'], [10, 'other']],
    ar: [[0, 'zero'], [1, 'one'], [2, 'two'], [3, 'few'], [10, 'few'], [11, 'many'], [99, 'many'], [100, 'other'], [102, 'other'], [103, 'few'], [111, 'many']],
    ru: [[1, 'one'], [21, 'one'], [2, 'few'], [4, 'few'], [22, 'few'], [0, 'many'], [5, 'many'], [11, 'many'], [12, 'many'], [20, 'many'], [1.5, 'other']],
    ja: [[0, 'other'], [1, 'other'], [2, 'other'], [100, 'other']],
    pl: [[1, 'one'], [2, 'few'], [4, 'few'], [22, 'few'], [0, 'many'], [5, 'many'], [12, 'many'], [21, 'many'], [112, 'many'], [1.5, 'other']],
  };
  for (const [locale, rows] of Object.entries(CARDINAL)) {
    test(`selects the CLDR category for ${locale}`, () => {
      for (const [n, category] of rows) assert.equal(formatMessage(ALL, { n }, locale), category, `${locale} ${n}`);
    });
  }

  test('a category the message lacks falls back to "other"', () => {
    assert.equal(formatMessage('{n, plural, one {one} other {other}}', { n: 3 }, 'ar'), 'other');
    assert.equal(formatMessage('{n, plural, other {only}}', { n: 1 }, 'en'), 'only');
  });

  test('exact selectors win over categories', () => {
    const source = '{n, plural, =0 {nobody} =1 {just you} one {one} other {# people}}';
    assert.equal(formatMessage(source, { n: 0 }), 'nobody');
    assert.equal(formatMessage(source, { n: 1 }), 'just you');
    assert.equal(formatMessage(source, { n: 5 }), '5 people');
    assert.equal(formatMessage('{n, plural, =0 {خالٍ} zero {zero} other {other}}', { n: 0 }, 'ar'), 'خالٍ');
  });

  test('"#" is the number in the digits and grouping of the locale', () => {
    const source = '{n, plural, one {# file} other {# files}}';
    assert.equal(formatMessage(source, { n: 1 }), '1 file');
    assert.equal(formatMessage(source, { n: 12345 }, 'en'), `${new Intl.NumberFormat('en').format(12345)} files`);
    assert.equal(formatMessage(source, { n: 12345 }, 'de'), `${new Intl.NumberFormat('de').format(12345)} files`);
    const hindi = formatMessage('{n, plural, one {# फ़ाइल} other {# फ़ाइलें}}', { n: 1234 }, 'hi-IN-u-nu-deva');
    assert.equal(hindi, `${new Intl.NumberFormat('hi-IN-u-nu-deva').format(1234)} फ़ाइलें`);
    assert.match(hindi, DEVANAGARI_DIGITS);
    const arabic = formatMessage('{n, plural, zero {لا ملفات} one {ملف واحد} two {ملفان} few {# ملفات} many {# ملفًا} other {# ملف}}', { n: 11 }, 'ar-EG-u-nu-arab');
    assert.equal(arabic, `${new Intl.NumberFormat('ar-EG-u-nu-arab').format(11)} ملفًا`);
    assert.match(arabic, ARABIC_INDIC_DIGITS);
  });

  test('numeric strings count as numbers', () => {
    assert.equal(formatMessage('{n, plural, one {# file} other {# files}}', { n: '1' }), '1 file');
  });

  test('offset: exact selectors see the value, categories and "#" see value − offset', () => {
    const source = '{n, plural, offset:1 =0 {nobody} =1 {you} one {you and # other} other {you and # others}}';
    assert.equal(formatMessage(source, { n: 0 }), 'nobody');
    assert.equal(formatMessage(source, { n: 1 }), 'you');
    assert.equal(formatMessage(source, { n: 2 }), 'you and 1 other');
    assert.equal(formatMessage(source, { n: 4 }), 'you and 3 others');
    assert.equal(formatMessage('{n, plural, offset: 2 other {#}}', { n: 5 }), '3', 'a space after "offset:" is allowed');
  });

  test('selectordinal uses ordinal rules', () => {
    const source = '{n, selectordinal, one {#st} two {#nd} few {#rd} other {#th}}';
    const expected = { 1: '1st', 2: '2nd', 3: '3rd', 4: '4th', 11: '11th', 12: '12th', 13: '13th', 21: '21st', 22: '22nd', 23: '23rd', 101: '101st' };
    for (const [n, text] of Object.entries(expected)) assert.equal(formatMessage(source, { n: Number(n) }, 'en'), text);
    // Japanese has a single ordinal form; the cardinal "one" of English must not leak in.
    assert.equal(formatMessage('{n, selectordinal, one {wrong} other {第#}}', { n: 1 }, 'ja'), '第1');
  });
});

describe('formatMessage: select and nesting', () => {
  const GENDER = '{g, select, female {her} male {his} other {their}}';

  test('picks the matching option, "other" otherwise', () => {
    assert.equal(formatMessage(GENDER, { g: 'female' }), 'her');
    assert.equal(formatMessage(GENDER, { g: 'male' }), 'his');
    assert.equal(formatMessage(GENDER, { g: 'unknown' }), 'their');
    assert.equal(formatMessage(GENDER, {}), 'their');
  });

  test('values are matched as strings', () => {
    assert.equal(formatMessage('{on, select, true {yes} false {no} other {?}}', { on: true }), 'yes');
    assert.equal(formatMessage('{n, select, 1 {first} other {rest}}', { n: 1 }), 'first');
  });

  test('a value named like an Object.prototype member selects "other"', () => {
    for (const g of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) assert.equal(formatMessage(GENDER, { g }), 'their');
  });

  test('plural inside select', () => {
    const source = '{g, select, female {{n, plural, one {her # photo} other {her # photos}}} other {{n, plural, one {their # photo} other {their # photos}}}}';
    assert.equal(formatMessage(source, { g: 'female', n: 1 }), 'her 1 photo');
    assert.equal(formatMessage(source, { g: 'x', n: 2 }), 'their 2 photos');
  });

  test('select inside plural still sees "#" of the enclosing plural', () => {
    const source = '{n, plural, one {{g, select, female {# guest (she)} other {# guest}}} other {{g, select, female {# guests (she)} other {# guests}}}}';
    assert.equal(formatMessage(source, { n: 1, g: 'female' }), '1 guest (she)');
    assert.equal(formatMessage(source, { n: 3, g: 'm' }), '3 guests');
  });

  test('nested plurals: "#" belongs to the innermost one', () => {
    const source = '{a, plural, other {{b, plural, one {# inner of {a}} other {# inners of {a}}}}}';
    assert.equal(formatMessage(source, { a: 7, b: 1 }), '1 inner of 7');
    assert.equal(formatMessage(source, { a: 7, b: 2 }), '2 inners of 7');
  });

  test('arguments inside options are substituted', () => {
    assert.equal(formatMessage('{n, plural, one {{who} has # line} other {{who} has # lines}}', { n: 2, who: 'Aiko' }), 'Aiko has 2 lines');
  });
});

describe('formatMessage: apostrophes', () => {
  test('a lone apostrophe is just an apostrophe', () => {
    assert.equal(formatMessage("It's {n} o'clock", { n: 5 }), "It's 5 o'clock");
    assert.equal(formatMessage("l'heure d'été", {}, 'fr'), "l'heure d'été");
  });

  test('a doubled apostrophe is one apostrophe', () => {
    assert.equal(formatMessage("It''s here"), "It's here");
  });

  test('quoted braces are literal text', () => {
    assert.equal(formatMessage("Use '{'name'}' for {name}", { name: 'Mia' }), 'Use {name} for Mia');
    assert.equal(formatMessage("'{name} stays'", { name: 'Mia' }), '{name} stays');
    assert.equal(formatMessage("'{'' quoted }' {name}", { name: 'Mia' }), "{' quoted } Mia", 'a doubled apostrophe inside quoted text');
  });

  test('"#" can be quoted inside a plural and is literal outside one', () => {
    assert.equal(formatMessage("{n, plural, one {'#'# item} other {#'#' items}}", { n: 1 }), '#1 item');
    assert.equal(formatMessage("{n, plural, one {'#'# item} other {# '#' items}}", { n: 2 }), '2 # items');
    assert.equal(formatMessage('Ticket #{n}', { n: 7 }), 'Ticket #7');
    assert.equal(formatMessage("Ticket '#' {n}", { n: 7 }), "Ticket '#' 7", 'outside a plural the apostrophes around # are ordinary text');
  });
});

// ---------------------------------------------------------------------------------------------
// messageArgs
// ---------------------------------------------------------------------------------------------
describe('messageArgs', () => {
  test('collects every argument, at any depth, and never "#"', () => {
    const ast = parseMessage('{a} {b, plural, one {# {c}} other {{d, select, x {{e}} other {}}}} {f, number} {g, date}');
    assert.deepEqual([...messageArgs(ast)].sort(), ['a', 'b', 'c', 'd', 'e', 'f', 'g']);
  });

  test('a message without arguments has none; repeated arguments count once', () => {
    assert.equal(messageArgs(parseMessage("Nothing '{here}'")).size, 0);
    assert.deepEqual([...messageArgs(parseMessage('{x} {x} {x}'))], ['x']);
  });
});

// ---------------------------------------------------------------------------------------------
// pseudoLocalize
// ---------------------------------------------------------------------------------------------
describe('pseudoLocalize', () => {
  const SOURCES = [
    'Save',
    'Hello {name}, welcome back',
    '{count, plural, =0 {No listeners yet} one {# listener} other {# listeners}}',
    '{g, select, female {She shared {n, plural, one {# file} other {# files}}} other {They shared {n, plural, one {# file} other {# files}}}}',
    "Type '{'name'}' to insert {name}",
    '{when, date, long} at {when, time}',
  ];
  const PARAMS = { name: 'ज़ोया', count: 2, g: 'female', n: 1, when: new Date(Date.UTC(2027, 0, 2, 9, 5)) };

  test('en-XA keeps every argument and still formats', () => {
    for (const source of SOURCES) {
      const pseudo = pseudoLocalize(source, 'en-XA');
      assert.deepEqual([...messageArgs(pseudo)].sort(), [...messageArgs(parseMessage(source))].sort(), source);
      const out = formatMessage(pseudo, PARAMS, 'en');
      assert.ok(out.startsWith('[') && out.endsWith(']'), `bracketed: ${out}`);
      assert.doesNotMatch(out, /[{}]/u.test(formatMessage(source, PARAMS, 'en')) ? /$^/ : /[{}]/, 'no unresolved placeholder');
    }
  });

  test('en-XA accents the text, lengthens it, and leaves argument values alone', () => {
    const out = formatMessage(pseudoLocalize('Hello {name}, welcome back', 'en-XA'), { name: 'ज़ोया' }, 'en');
    assert.ok(out.includes('ज़ोया'), 'the value is untouched');
    assert.doesNotMatch(out, /Hello|welcome|back/);
    assert.ok(out.length > 'Hello ज़ोया, welcome back'.length * 1.2, 'noticeably longer than the source');
    assert.equal(out.normalize('NFD').replace(/\p{M}/gu, '').length > 0, true);
  });

  test('en-XA plural and select logic still works', () => {
    const source = '{count, plural, =0 {No listeners yet} one {# listener} other {# listeners}}';
    const pseudo = pseudoLocalize(source, 'en-XA');
    const outputs = [0, 1, 5].map((count) => formatMessage(pseudo, { count }, 'en'));
    assert.equal(new Set(outputs).size, 3, 'three different branches');
    assert.doesNotMatch(outputs[0], /\d/);
    assert.ok(outputs[1].includes('1') && outputs[2].includes('5'));
  });

  test('en-XA keeps quoted braces literal', () => {
    const out = formatMessage(pseudoLocalize("Type '{'name'}' to insert {name}", 'en-XA'), { name: 'Mia' }, 'en');
    assert.ok(out.includes('{') && out.includes('}') && out.includes('Mia'), out);
  });

  test('ar-XB wraps each run of text in a balanced right-to-left override and keeps arguments', () => {
    for (const source of SOURCES) {
      const pseudo = pseudoLocalize(source, 'ar-XB');
      assert.deepEqual([...messageArgs(pseudo)].sort(), [...messageArgs(parseMessage(source))].sort(), source);
      const out = formatMessage(pseudo, PARAMS, 'en');
      const opened = (out.match(/\u202E/g) || []).length;
      assert.ok(opened > 0, 'has an override');
      assert.equal(opened, (out.match(/\u202C/g) || []).length, 'every override is closed');
      assert.equal(out.replace(/[\u202E\u202C]/g, ''), formatMessage(source, PARAMS, 'en'), 'the text itself is unchanged');
    }
  });

  test('a malformed source is rejected like any other message', () => {
    assert.throws(() => pseudoLocalize('{broken', 'en-XA'), SyntaxError);
  });
});

// ---------------------------------------------------------------------------------------------
// Runtime: loading, negotiation, fallback, direction, formatting locale
// ---------------------------------------------------------------------------------------------
const BASE_URL = 'https://app.test/locales/';

const ENGLISH = {
  'common.save': 'Save',
  'common.lang.auto': 'Detect language',
  'common.greeting': 'Hello, {name}!',
  'common.files': '{n, plural, one {# file} other {# files}}',
  'common.total': 'Total: {n}',
  'common.onlyEnglish': 'English only',
};
const LOCALES = {
  'en.json': ENGLISH,
  'hi.json': { 'common.save': 'सहेजें', 'common.greeting': 'नमस्ते, {name}!', 'common.total': 'कुल: {n}' },
  'ar.json': { 'common.save': 'حفظ', 'common.greeting': 'مرحبا يا {name}!' },
  'he.json': { 'common.save': 'שמירה' },
  'ja.json': { 'common.save': '保存' },
  'fr.json': { 'common.save': 'Enregistrer' },
  'zh-Hans.json': { 'common.save': '保存' },
  'zh-Hant.json': { 'common.save': '儲存' },
  'pt-BR.json': { 'common.save': 'Salvar' },
  'de.json': { 'common.save': 'Speichern', 'common.greeting': 'Hallo, {name' },
  'index.json': ['en', 'ar', 'de', 'fr', 'he', 'hi', 'ja', 'pt-BR', 'zh-Hans', 'zh-Hant'].map((tag) => ({ tag, name: tag, english: tag })),
};

/**
 * A fetch stand-in serving `files` from BASE_URL; unknown files are 404. `delays` (ms by file name) simulates slow responses.
 * @param {Record<string, unknown>} files @param {Record<string, number>} [delays]
 */
function fakeFetch(files, delays = {}) {
  const requested = [];
  const fetchImpl = async (url) => {
    const name = String(url).slice(BASE_URL.length);
    requested.push(name);
    if (delays[name]) await new Promise((resolve) => setTimeout(resolve, delays[name]));
    if (!String(url).startsWith(BASE_URL) || !Object.hasOwn(files, name)) return { ok: false, status: 404, json: async () => { throw new Error('no body'); } };
    return { ok: true, status: 200, json: async () => structuredClone(files[name]) };
  };
  return Object.assign(fetchImpl, { requested });
}

/** Re-initialise the shared runtime against fixture catalogues. */
async function boot(files = LOCALES, delays = {}) {
  const fetchImpl = fakeFetch(files, delays);
  i18n.region = '';
  i18n.digits = 'auto';
  i18n.langFallback = () => undefined;
  await i18n.init({ baseUrl: BASE_URL, fetchImpl: /** @type {any} */ (fetchImpl) });
  await i18n.setLocale('en');
  return fetchImpl;
}

describe('i18n runtime', () => {
  let warn;
  let error;
  beforeEach(() => {
    warn = mock.method(console, 'warn', () => {});
    error = mock.method(console, 'error', () => {});
  });
  afterEach(() => mock.restoreAll());

  test('init loads English and the locale index through the injected fetch', async () => {
    const fetchImpl = await boot();
    assert.deepEqual(fetchImpl.requested.slice(0, 2).sort(), ['en.json', 'index.json']);
    assert.equal(i18n.locale, 'en');
    assert.equal(i18n.dir, 'ltr');
    assert.equal(t('common.save'), 'Save');
    assert.deepEqual(i18n.available.map((entry) => entry.tag), LOCALES['index.json'].map((entry) => entry.tag));
  });

  test('init survives a missing index and a failing network', async () => {
    i18n.region = '';
    i18n.digits = 'auto';
    await i18n.init({ baseUrl: BASE_URL, fetchImpl: /** @type {any} */ (async () => { throw new TypeError('offline'); }) });
    await i18n.setLocale('hi');
    assert.equal(i18n.locale, 'en');
    assert.equal(t('common.save'), 'common.save', 'with nothing loaded the key itself is shown');
  });

  describe('negotiate', () => {
    const CASES = [
      [['zh-TW'], 'zh-Hant'],
      [['zh-HK'], 'zh-Hant'],
      [['zh-MO'], 'zh-Hant'],
      [['zh-Hant-TW'], 'zh-Hant'],
      [['zh-CN'], 'zh-Hans'],
      [['zh-SG'], 'zh-Hans'],
      [['zh'], 'zh-Hans'],
      [['zh-Hans-CN'], 'zh-Hans'],
      [['hi-IN'], 'hi'],
      [['hi'], 'hi'],
      [['ar-EG'], 'ar'],
      [['pt-BR'], 'pt-BR'],
      [['pt-PT'], 'pt-BR'],
      [['pt'], 'pt-BR'],
      [['en-GB'], 'en'],
      [['ZH-tw'], 'zh-Hant'],
      [['HI-in'], 'hi'],
      [['sw', 'ar-SA', 'hi'], 'ar'],
      [['sw', 'xh'], 'en'],
      [['', undefined, 'ja-JP'], 'ja'],
      [[], 'en'],
    ];
    for (const [preferred, expected] of CASES) {
      test(`${JSON.stringify(preferred)} → ${expected}`, async () => {
        await boot();
        assert.equal(i18n.negotiate(/** @type {string[]} */ (preferred)), expected);
      });
    }
  });

  test('setLocale loads the catalogue and t() formats with it', async () => {
    const fetchImpl = await boot();
    await i18n.setLocale('hi');
    assert.ok(fetchImpl.requested.includes('hi.json'));
    assert.equal(i18n.locale, 'hi');
    assert.equal(t('common.save'), 'सहेजें');
    assert.equal(t('common.greeting', { name: 'ज़ोया' }), 'नमस्ते, ज़ोया!');
    assert.equal(i18n.has('common.save'), true);
    assert.equal(i18n.has('common.nope'), false);
  });

  test('a key the locale lacks falls back to English, with English plural rules', async () => {
    await boot();
    await i18n.setLocale('ja');
    assert.equal(t('common.save'), '保存');
    assert.equal(t('common.onlyEnglish'), 'English only');
    assert.equal(i18n.has('common.onlyEnglish'), true);
    // Japanese has no "one" category; the English sentence must still say "1 file".
    assert.equal(t('common.files', { n: 1 }), '1 file');
    assert.equal(t('common.files', { n: 3 }), '3 files');
    await i18n.setLocale('fr');
    // French counts 0 as "one"; the English sentence must still say "0 files".
    assert.equal(t('common.files', { n: 0 }), '0 files');
    assert.equal(warn.mock.callCount(), 0, 'falling back to English is not worth a warning');
  });

  test('a locale that is not shipped falls back to English entirely', async () => {
    const fetchImpl = await boot();
    const changes = [];
    const off = i18n.on('change', (change) => changes.push(change));
    await i18n.setLocale('sw');
    off();
    assert.ok(fetchImpl.requested.includes('sw.json'), 'it was asked for');
    assert.equal(i18n.locale, 'en');
    assert.equal(i18n.dir, 'ltr');
    assert.equal(t('common.greeting', { name: 'Asha' }), 'Hello, Asha!');
    assert.deepEqual(changes, [{ locale: 'en', dir: 'ltr' }]);
  });

  test('a key nobody has is returned as is and reported once', async () => {
    await boot();
    assert.equal(t('common.missing.everywhere'), 'common.missing.everywhere');
    assert.equal(t('common.missing.everywhere'), 'common.missing.everywhere');
    assert.equal(warn.mock.callCount(), 1);
  });

  test('a broken translation falls back to the English message', async () => {
    await boot();
    await i18n.setLocale('de');
    assert.equal(t('common.save'), 'Speichern');
    assert.equal(t('common.greeting', { name: 'Uwe' }), 'Hello, Uwe!');
    assert.equal(error.mock.callCount(), 1);
  });

  test('direction follows the language; every change is announced', async () => {
    await boot();
    const changes = [];
    const off = i18n.on('change', (change) => changes.push(change));
    const expected = [['ar', 'rtl'], ['he', 'rtl'], ['hi', 'ltr'], ['ja', 'ltr'], ['ar-XB', 'rtl'], ['en-XA', 'ltr'], ['en', 'ltr']];
    for (const [tag, dir] of expected) {
      await i18n.setLocale(tag);
      assert.equal(i18n.dir, dir, tag);
      assert.equal(i18n.locale, tag);
    }
    off();
    assert.deepEqual(changes, expected.map(([locale, dir]) => ({ locale, dir })));
    for (const lang of ['ar', 'fa', 'he', 'ur']) assert.ok(RTL_LANGS.has(lang), `${lang} is right-to-left`);
    for (const lang of ['en', 'hi', 'ja', 'ru']) assert.ok(!RTL_LANGS.has(lang), `${lang} is left-to-right`);
  });

  test('right-to-left text with arguments comes out intact', async () => {
    await boot();
    await i18n.setLocale('ar');
    assert.equal(t('common.greeting', { name: 'ليلى' }), 'مرحبا يا ليلى!');
    assert.equal(t('common.greeting', { name: 'Zoë' }), 'مرحبا يا Zoë!');
  });

  test('when two locale changes overlap, the later one wins', async () => {
    await boot(LOCALES, { 'hi.json': 40 });
    const slow = i18n.setLocale('hi');
    const fast = i18n.setLocale('ar');
    await Promise.all([slow, fast]);
    assert.equal(i18n.locale, 'ar');
    assert.equal(i18n.dir, 'rtl');
    assert.equal(t('common.save'), 'حفظ');
  });

  test('pseudo-locales are derived from English without a network request', async () => {
    const fetchImpl = await boot();
    const before = fetchImpl.requested.length;
    await i18n.setLocale('en-XA');
    assert.equal(fetchImpl.requested.length, before);
    const pseudo = t('common.greeting', { name: 'ज़ोया' });
    assert.ok(pseudo.startsWith('[') && pseudo.endsWith(']') && pseudo.includes('ज़ोया'), pseudo);
    assert.notEqual(t('common.files', { n: 1 }), t('common.files', { n: 2 }));
    for (const key of Object.keys(ENGLISH)) assert.doesNotThrow(() => t(key, { name: 'x', n: 2 }));
    assert.equal(error.mock.callCount(), 0, 'every pseudo-localized message formats');
    await i18n.setLocale('ar-XB');
    assert.ok(t('common.save').includes('Save'));
    assert.match(t('common.save'), /^\u202E.*\u202C$/u);
  });

  describe('_formatLocale', () => {
    const CASES = [
      ['en', {}, 'en'],
      ['en', { region: 'IN' }, 'en-IN'],
      ['hi', { region: 'IN', digits: 'native' }, 'hi-IN-u-nu-deva'],
      ['hi', { digits: 'native' }, 'hi-u-nu-deva'],
      ['hi', { region: 'IN', digits: 'latn' }, 'hi-IN-u-nu-latn'],
      ['ar', { region: 'EG', digits: 'native' }, 'ar-EG-u-nu-arab'],
      ['ar', { region: 'EG', digits: 'latn' }, 'ar-EG-u-nu-latn'],
      ['ur', { region: 'PK', digits: 'native' }, 'ur-PK-u-nu-arabext'],
      ['de', { region: 'AT', digits: 'native' }, 'de-AT'],
      ['de', { region: 'AT', digits: 'auto' }, 'de-AT'],
      ['zh-Hant', { region: 'TW' }, 'zh-Hant-TW'],
      ['pt-BR', { region: 'PT' }, 'pt-BR'],
      ['es-419', { region: 'MX' }, 'es-419'],
      ['en-XA', { region: 'GB' }, 'en-GB'],
      ['ar-XB', { digits: 'native' }, 'ar-u-nu-arab'],
    ];
    for (const [tag, options, expected] of CASES) {
      test(`${tag} ${JSON.stringify(options)} → ${expected}`, async () => {
        await boot();
        i18n.region = options.region || '';
        i18n.digits = options.digits || 'auto';
        const locale = i18n._formatLocale(tag);
        assert.equal(locale, expected);
        assert.doesNotThrow(() => new Intl.NumberFormat(locale), 'usable with Intl');
      });
    }

    test('every native numbering system in the table is one Intl knows', () => {
      const known = new Set(Intl.supportedValuesOf('numberingSystem'));
      for (const [lang, system] of Object.entries(NATIVE_DIGITS)) assert.ok(known.has(system), `${lang}: ${system}`);
    });
  });

  test('setLocale applies region and digits to messages', async () => {
    await boot();
    await i18n.setLocale('hi', { region: 'IN', digits: 'native' });
    assert.equal(i18n.fmtLocale, 'hi-IN-u-nu-deva');
    const total = t('common.total', { n: 1234567 });
    assert.equal(total, `कुल: ${new Intl.NumberFormat('hi-IN-u-nu-deva').format(1234567)}`);
    assert.match(total, DEVANAGARI_DIGITS);
    assert.doesNotMatch(total, ASCII_DIGITS);
  });

  test('setFormatting changes the formatting locale without reloading messages', async () => {
    const fetchImpl = await boot();
    await i18n.setLocale('ar');
    const before = fetchImpl.requested.length;
    const changes = [];
    const off = i18n.on('change', (change) => changes.push(change));
    i18n.setFormatting({ region: 'EG', digits: 'native' });
    off();
    assert.equal(fetchImpl.requested.length, before);
    assert.equal(i18n.fmtLocale, 'ar-EG-u-nu-arab');
    assert.equal(i18n.locale, 'ar');
    assert.deepEqual(changes, [{ locale: 'ar', dir: 'rtl' }]);
    i18n.setFormatting({ digits: 'latn' });
    assert.equal(i18n.fmtLocale, 'ar-EG-u-nu-latn');
    assert.doesNotMatch(fmt.number(2027), ARABIC_INDIC_DIGITS);
  });

  test('bundle() gives the messages of another language without switching', async () => {
    await boot();
    const hindi = await i18n.bundle('hi-IN');
    assert.equal(hindi('common.greeting', { name: 'Tom' }), 'नमस्ते, Tom!');
    assert.equal(hindi('common.onlyEnglish'), null, 'no silent English inside another language');
    assert.equal(i18n.locale, 'en');
    assert.equal(await i18n.bundle('sw'), null);
    const english = await i18n.bundle('en-GB');
    assert.equal(english('common.save'), 'Save');
  });

  test('langName is localised and falls back to the registry', async () => {
    await boot();
    assert.equal(i18n.langName('hi'), new Intl.DisplayNames(['en'], { type: 'language' }).of('hi'));
    assert.equal(i18n.langName('auto'), 'Detect language');
    assert.equal(i18n.langName(''), 'Detect language');
    await i18n.setLocale('hi');
    assert.equal(i18n.langName('ja'), new Intl.DisplayNames(['hi'], { type: 'language' }).of('ja'));
    assert.match(i18n.langName('ja'), /\p{Script=Deva}/u);
    i18n.langFallback = (code) => (code === 'zz-made-up' ? 'Registry name' : undefined);
    assert.equal(i18n.langName('zz-made-up'), 'Registry name');
  });
});

// ---------------------------------------------------------------------------------------------
// fmt helpers
// ---------------------------------------------------------------------------------------------
describe('fmt helpers', () => {
  const SETUPS = [
    ['en', {}, 'en'],
    ['hi', { region: 'IN', digits: 'native' }, 'hi-IN-u-nu-deva'],
    ['ar', { region: 'EG', digits: 'native' }, 'ar-EG-u-nu-arab'],
    ['ja', { region: 'JP' }, 'ja-JP'],
  ];
  const WHEN = new Date(Date.UTC(2027, 0, 2, 9, 5));

  for (const [tag, options, locale] of SETUPS) {
    describe(locale, () => {
      beforeEach(async () => {
        await boot();
        await i18n.setLocale(tag, options);
        assert.equal(i18n.fmtLocale, locale);
      });

      test('number, percent, compact, currency, unit', () => {
        assert.equal(fmt.number(1234567.891), new Intl.NumberFormat(locale).format(1234567.891));
        assert.equal(fmt.number(0.5, { maximumFractionDigits: 0 }), new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(0.5));
        assert.equal(fmt.percent(0.256), new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 0 }).format(0.256));
        assert.equal(fmt.percent(0.256, 1), new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format(0.256));
        assert.equal(fmt.compact(15300), new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(15300));
        assert.equal(fmt.currency(1999.5, 'INR'), new Intl.NumberFormat(locale, { style: 'currency', currency: 'INR' }).format(1999.5));
        assert.equal(fmt.unit(3.25, 'kilometer'), new Intl.NumberFormat(locale, { style: 'unit', unit: 'kilometer', unitDisplay: 'short', maximumFractionDigits: 1 }).format(3.25));
      });

      test('clock uses locale digits and zero-pads minutes and seconds', () => {
        const plain = new Intl.NumberFormat(locale, { useGrouping: false });
        const two = new Intl.NumberFormat(locale, { minimumIntegerDigits: 2, useGrouping: false });
        assert.equal(fmt.clock(75_000), `${plain.format(1)}:${two.format(15)}`);
        assert.equal(fmt.clock(5_000), `${plain.format(0)}:${two.format(5)}`);
        assert.equal(fmt.clock(3_723_000), `${plain.format(1)}:${two.format(2)}:${two.format(3)}`);
        assert.equal(fmt.clock(-10), fmt.clock(0), 'never negative');
      });

      test('duration names the units and skips empty ones', () => {
        const digits = (n) => new Intl.NumberFormat(locale, { useGrouping: false }).format(n);
        const long = fmt.duration(3_723_000);
        for (const part of [1, 2, 3]) assert.ok(long.includes(digits(part)), `${long} shows ${digits(part)}`);
        const minutes = fmt.duration(120_000);
        assert.ok(minutes.includes(digits(2)));
        assert.ok(!minutes.includes(digits(0)), `no "0 seconds" in ${minutes}`);
        assert.ok(fmt.duration(0).includes(digits(0)), 'zero is still shown as a duration');
        assert.notEqual(fmt.duration(75_000), fmt.clock(75_000));
      });

      test('relative picks a sensible unit', () => {
        const now = Date.UTC(2027, 0, 2, 12);
        const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
        assert.equal(fmt.relative(now - 30_000, now), rtf.format(-30, 'second'));
        assert.equal(fmt.relative(now - 3 * 60_000, now), rtf.format(-3, 'minute'));
        assert.equal(fmt.relative(now + 2 * 3_600_000, now), rtf.format(2, 'hour'));
        assert.equal(fmt.relative(new Date(now - 86_400_000), now), rtf.format(-1, 'day'));
        assert.equal(fmt.relative(now + 3 * 7 * 86_400_000, now), rtf.format(3, 'week'));
        assert.equal(fmt.relative(now - 400 * 86_400_000, now), rtf.format(-1, 'year'));
      });

      test('list, date, time, bytes', () => {
        const items = ['हिन्दी', 'العربية', '日本語'];
        assert.equal(fmt.list(items), new Intl.ListFormat(locale, { style: 'long', type: 'conjunction' }).format(items));
        assert.equal(fmt.list(items, 'disjunction'), new Intl.ListFormat(locale, { style: 'long', type: 'disjunction' }).format(items));
        assert.equal(fmt.list(['solo']), 'solo');
        assert.equal(fmt.date(WHEN), new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(WHEN));
        assert.equal(fmt.date(WHEN.getTime(), { dateStyle: 'full', timeZone: 'UTC' }), new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeZone: 'UTC' }).format(WHEN));
        assert.equal(fmt.time(WHEN), new Intl.DateTimeFormat(locale, { timeStyle: 'short' }).format(WHEN));
        const unit = (value, name, digits) => new Intl.NumberFormat(locale, { style: 'unit', unit: name, unitDisplay: 'short', maximumFractionDigits: digits }).format(value);
        assert.equal(fmt.bytes(512), unit(512, 'byte', 0));
        assert.equal(fmt.bytes(1_500_000), unit(1.5, 'megabyte', 1));
        assert.equal(fmt.bytes(25_000_000), unit(25, 'megabyte', 0));
        assert.equal(fmt.bytes(3_200_000_000_000), unit(3200, 'gigabyte', 0));
      });
    });
  }

  test('native digits really are native', async () => {
    await boot();
    await i18n.setLocale('hi', { region: 'IN', digits: 'native' });
    for (const text of [fmt.number(2027), fmt.percent(0.5), fmt.clock(75_000), fmt.bytes(2048), fmt.duration(61_000)]) {
      assert.match(text, DEVANAGARI_DIGITS, text);
      assert.doesNotMatch(text, ASCII_DIGITS, text);
    }
    await i18n.setLocale('ar', { region: 'EG', digits: 'latn' });
    for (const text of [fmt.number(2027), fmt.percent(0.5), fmt.clock(75_000)]) {
      assert.match(text, ASCII_DIGITS, text);
      assert.doesNotMatch(text, ARABIC_INDIC_DIGITS, text);
    }
  });
});
