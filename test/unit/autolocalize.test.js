import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseMessage, formatMessage } from '../../web/js/core/i18n.js';
import {
  serializeMessage, pluralSamples, distribute, assemble, planMessage, finishMessage, localizeCatalogue, lineBatcher, KEEP,
} from '../../web/js/l10n/autolocalize.js';

/** A stand-in engine: wraps each line in guillemets and leaves placeholders, numbers and words alone. */
const wrap = async (texts) => texts.map((text) => `«${text}»`);
/** Localise one message with a given engine. */
async function one(message, tag, translate = wrap, extra = {}) {
  const out = await localizeCatalogue({ m: message }, { tag, translate, ...extra });
  return { text: out.messages.m, out };
}
const options = (icu) => {
  const node = parseMessage(icu).find((part) => typeof part !== 'string' && part.options);
  return node ? Object.keys(node.options) : [];
};

describe('serializeMessage', () => {
  const samples = [
    'Plain text',
    'Hello {name}, you have {count, number} new messages',
    "It's {name}'s turn",
    "Use '{'curly'}' braces and a # sign",
    '{count, plural, =0 {Nothing yet} one {# file} other {# files}}',
    "{count, plural, one {It's # o'clock} other {'#' means number; # here}}",
    '{who, select, host {The host left} other {{who} left}}',
    '{n, plural, offset:1 =0 {Nobody} one {You and # other} other {You and # others}}',
    '{a, select, x {{n, plural, one {# thing} other {# things}}} other {none}}',
    '{rank, selectordinal, one {#st} two {#nd} few {#rd} other {#th}}',
  ];
  for (const source of samples) {
    test(`round trip: ${source}`, () => {
      const ast = parseMessage(source);
      const again = serializeMessage(ast);
      assert.deepEqual(parseMessage(again), ast);
      for (const value of [0, 1, 2, 5]) {
        const params = { name: 'Asha', count: value, n: value, who: 'Ravi', a: 'x', rank: value + 1 };
        assert.equal(formatMessage(again, params, 'en'), formatMessage(source, params, 'en'));
      }
    });
  }
});

describe('pluralSamples', () => {
  const summary = (tag, type = 'cardinal') => Object.fromEntries(pluralSamples(tag, type).map((entry) => [entry.category, [entry.sample, entry.only]]));

  test('English: one is exactly 1', () => {
    assert.deepEqual(summary('en'), { one: [1, true], other: [5, false] });
  });
  test('Russian: one, few, many — and one is not only 1', () => {
    const ru = summary('ru');
    assert.deepEqual(ru.one, [1, false]);
    assert.deepEqual(ru.few, [2, false]);
    assert.equal(ru.many[1], false);
  });
  test('Arabic has six categories; zero, one and two are single numbers', () => {
    const ar = summary('ar');
    assert.deepEqual(Object.keys(ar), ['zero', 'one', 'two', 'few', 'many', 'other']);
    assert.deepEqual([ar.zero, ar.one, ar.two], [[0, true], [1, true], [2, true]]);
    assert.deepEqual(ar.few, [3, false]);
  });
  test('Japanese has one form', () => {
    assert.deepEqual(summary('ja'), { other: [5, false] });
  });
  test('Hindi and French count 0 and 1 together; the example is 1', () => {
    assert.deepEqual(summary('hi').one, [1, false]);
    assert.deepEqual(summary('fr').one, [1, false]);
  });
  test('ordinals', () => {
    assert.deepEqual(Object.keys(summary('en', 'ordinal')), ['one', 'two', 'few', 'other']);
  });
  test('an unknown tag falls back to English rules instead of throwing', () => {
    assert.deepEqual(Object.keys(summary('not a tag')), ['one', 'other']);
  });
});

describe('distribute / assemble', () => {
  test('text around a choice is carried into every branch', () => {
    const sentences = distribute(parseMessage('You have {count, plural, one {# file} other {# files}} here'), 'en');
    assert.equal(sentences.length, 2);
    assert.deepEqual(sentences.map((sentence) => serializeMessage(sentence.nodes, true)), ['You have # file here', 'You have # files here']);
  });
  test('assemble is the inverse for the target language', () => {
    const sentences = distribute(parseMessage('{who, select, host {Host: } other {{who}: }}{n, plural, one {# line} other {# lines}}'), 'en');
    assert.equal(sentences.length, 4);
    const icu = serializeMessage(assemble(sentences));
    assert.equal(formatMessage(icu, { who: 'host', n: 1 }, 'en'), 'Host: 1 line');
    assert.equal(formatMessage(icu, { who: 'Ravi', n: 4 }, 'en'), 'Ravi: 4 lines');
  });
  test('too many combinations are not expanded', () => {
    const many = '{a, plural, one {1} other {2}}{b, plural, one {1} other {2}}{c, plural, one {1} other {2}}{d, plural, one {1} other {2}}{e, plural, one {1} other {2}}';
    assert.equal(distribute(parseMessage(many), 'ru'), null);
  });
});

describe('localizeCatalogue', () => {
  test('simple arguments come back as arguments', async () => {
    const { text } = await one('Hello {name}, welcome to {place}', 'hi');
    assert.equal(text, '«Hello {name}, welcome to {place}»');
    assert.equal(formatMessage(text, { name: 'आशा', place: 'दिल्ली' }, 'hi'), '«Hello आशा, welcome to दिल्ली»');
  });

  test('typed arguments keep their type and style', async () => {
    const { text } = await one('Updated {when, date, long} · {share, number, percent} done', 'de');
    assert.match(text, /\{when, date, long\}/);
    assert.match(text, /\{share, number, percent\}/);
  });

  test('a plural is expanded to the categories of the target language', async () => {
    const source = '{count, plural, one {# file} other {# files}}';
    assert.deepEqual(options((await one(source, 'ru')).text), ['one', 'few', 'many', 'other']);
    assert.deepEqual(options((await one(source, 'ar')).text), ['zero', 'one', 'two', 'few', 'many', 'other']);
    assert.deepEqual(options((await one(source, 'ja')).text), ['other']);
    assert.deepEqual(options((await one(source, 'en-GB')).text), ['one', 'other']);
  });

  test('each branch is translated with a real number, which becomes # again', async () => {
    const seen = [];
    const spy = async (texts) => { seen.push(...texts); return texts.map((text) => `«${text}»`); };
    const { text } = await one('{count, plural, one {# file} other {# files}}', 'ru', spy);
    // Russian "other" is reached by fractions only, so its example is a fraction.
    assert.deepEqual(seen, ['1 file', '2 files', '5 files', '1.5 files']);
    assert.equal(text, '{count, plural, one {«# file»} few {«# files»} many {«# files»} other {«# files»}}');
    assert.equal(formatMessage(text, { count: 3 }, 'ru'), '«3 files»');
  });

  test('a fraction written with either decimal mark, or in other digits, becomes # again', async () => {
    const answers = { '1 file': '1 файл', '2 files': '2 файла', '5 files': '5 файлов', '1.5 files': '1,5 файла' };
    const { text } = await one('{count, plural, one {# file} other {# files}}', 'ru', async (texts) => texts.map((line) => answers[line]));
    assert.equal(text, '{count, plural, one {# файл} few {# файла} many {# файлов} other {# файла}}');
    const arabic = { '1.5 files': '١٫٥ ملف' };
    const czech = await one('{count, plural, one {# file} other {# files}}', 'cs', async (texts) => texts.map((line) => arabic[line] || line));
    assert.match(czech.text, /many \{# ملف\}/);
  });

  test('the count argument written as {count} is treated like #', async () => {
    const seen = [];
    const spy = async (texts) => { seen.push(...texts); return texts.map((text) => `«${text}»`); };
    const { text } = await one('{count, plural, one {{count} guest} other {{count} guests}}', 'ru', spy);
    assert.deepEqual(seen.slice(0, 2), ['1 guest', '2 guests']);
    assert.equal(formatMessage(text, { count: 22 }, 'ru'), '«22 guests»');
  });

  test('an English "one" written in words is not reused where "one" covers more numbers', async () => {
    const seen = [];
    const spy = async (texts) => { seen.push(...texts); return texts.map((text) => `«${text}»`); };
    const source = '{n, plural, =0 {No one yet} one {One listener} other {# listeners}}';
    await one(source, 'ru', spy);
    assert.deepEqual(seen, ['No one yet', '1 listeners', '2 listeners', '5 listeners', '1.5 listeners']);
    seen.length = 0;
    const { text } = await one(source, 'ar', spy);   // Arabic "one" is exactly 1: the worded form is right
    assert.ok(seen.includes('One listener'));
    assert.equal(formatMessage(text, { n: 1 }, 'ar'), '«One listener»');
    assert.equal(formatMessage(text, { n: 0 }, 'ar'), '«No one yet»');
  });

  test('a number the engine spells out is accepted only for single-number categories', async () => {
    const spell = async (texts) => texts.map((text) => text.replace(/^1 /, 'a single ').replace(/^2 /, 'a pair of '));
    const ar = await one('{count, plural, one {# file} other {# files}}', 'ar', spell);
    assert.equal(formatMessage(ar.text, { count: 1 }, 'ar'), 'a single file');
    assert.equal(formatMessage(ar.text, { count: 2 }, 'ar'), 'a pair of files');
    // Russian "one" is 1, 21, 31…: a spelled-out 1 would be wrong for 21, so that branch falls back to "other".
    const ru = await one('{count, plural, one {# file} other {# files}}', 'ru', spell);
    assert.equal(formatMessage(ru.text, { count: 21 }, 'ru'), '21 files');
  });

  test('numbers in the target script and with grouping are recognised', async () => {
    const deva = async (texts) => texts.map((text) => text.replace(/\d/g, (digit) => String.fromCodePoint(0x0966 + Number(digit))));
    const hi = await one('{count, plural, one {# file} other {# files}}', 'hi', deva);
    assert.equal(hi.text, '{count, plural, one {# file} other {# files}}');
    const grouped = async (texts) => texts.map((text) => text.replace('1000000', '1 000 000'));
    const fr = await one('{count, plural, one {# file} other {# files}}', 'fr', grouped);
    assert.deepEqual(options(fr.text), ['one', 'many', 'other']);
    assert.equal(formatMessage(fr.text, { count: 2000000 }, 'fr'), `${new Intl.NumberFormat('fr').format(2000000)} files`);
  });

  test('select branches are whole sentences', async () => {
    const seen = [];
    const spy = async (texts) => { seen.push(...texts); return texts.map((text) => `«${text}»`); };
    const { text } = await one('{who, select, host {The host} other {{who}}} left the room', 'hi', spy);
    assert.deepEqual(seen, ['The host left the room', 'ZXQ0ZXQ left the room']);
    assert.equal(formatMessage(text, { who: 'Ravi' }, 'hi'), '«Ravi left the room»');
  });

  test('brand names are carried through untranslated', async () => {
    const shout = async (texts) => texts.map((text) => text.toUpperCase().replace(/ZXQ(\d+)ZXQ/gi, 'ZXQ$1ZXQ'));
    const { text } = await one('Sent to Google Translate by l10n on your iPhone', 'hi', shout);
    assert.equal(text, 'SENT TO Google Translate BY l10n ON YOUR iPhone');
    assert.ok(KEEP.includes('Google Translate'));
  });

  test('placeholders the engine bent are still recognised', async () => {
    const bend = async (texts) => texts.map((text) => text.replace(/ZXQ(\d+)ZXQ/g, (_, index) => `zxq ${index} zxq`));
    const { text, out } = await one('Hello {name}, meet {other}', 'hi', bend);
    assert.equal(out.failed.length, 0);
    assert.equal(formatMessage(text, { name: 'A', other: 'B' }, 'hi'), 'Hello A, meet B');
  });

  test('an engine may move arguments around', async () => {
    const swap = async (texts) => texts.map((text) => text.replace(/^(ZXQ0ZXQ) sent (ZXQ1ZXQ)$/, '$2 was sent by $1'));
    const { text } = await one('{sender} sent {file}', 'hi', swap);
    assert.equal(text, '{file} was sent by {sender}');
  });

  test('a message that loses an argument stays in English and is retried next time', async () => {
    const drop = async (texts) => texts.map((text) => text.replace(/ZXQ1ZXQ/g, ''));
    const { text, out } = await one('Hello {name}, meet {other}', 'hi', drop);
    assert.equal(text, 'Hello {name}, meet {other}');
    assert.deepEqual(out.failed, ['m']);
    assert.equal(out.sourceOf.m, undefined);
    assert.equal(out.translated, 0);
  });

  test('an empty or failing engine reply never produces a broken message', async () => {
    const empty = async (texts) => texts.map(() => '');
    assert.deepEqual((await one('Save', 'hi', empty)).out.failed, ['m']);
    const broken = async () => { throw new Error('offline'); };
    const result = await one('Save', 'hi', broken);
    assert.equal(result.text, 'Save');
    assert.deepEqual(result.out.failed, ['m']);
    const short = async () => ['only one line'];
    const two = await localizeCatalogue({ a: 'Save', b: 'Cancel' }, { tag: 'hi', translate: short });
    assert.deepEqual(two.failed.sort(), ['a', 'b']);
  });

  test('literal braces, apostrophes and # survive and are escaped again', async () => {
    const source = "Don't type '{'name'}' — it's filled in. {count, plural, one {'#'# tag} other {'#'# tags}}";
    const { text, out } = await one(source, 'de');
    assert.equal(out.failed.length, 0);
    assert.equal(formatMessage(text, { count: 3 }, 'de'), `«${formatMessage(source, { count: 3 }, 'en')}»`);
  });

  test('messages with nothing to translate are copied', async () => {
    let calls = 0;
    const count = async (texts) => { calls += 1; return texts; };
    const out = await localizeCatalogue({ a: '{count}', b: '—', c: 'l10n', d: '{done} / {total}' }, { tag: 'hi', translate: count });
    assert.equal(calls, 0);
    assert.equal(out.kept, 4);
    assert.deepEqual(out.messages, { a: '{count}', b: '—', c: 'l10n', d: '{done} / {total}' });
  });

  test('a message marked as a name is copied; extra names can be kept per message', async () => {
    const shout = async (texts) => texts.map((text) => text.toUpperCase().replace(/ZXQ(\d+)ZXQ/gi, 'ZXQ$1ZXQ'));
    const out = await localizeCatalogue({ brand: 'Two voices', line: 'Open Two voices now' }, {
      tag: 'hi', translate: shout, keepFor: (key) => (key === 'brand' ? true : ['Two voices']),
    });
    assert.deepEqual(out.messages, { brand: 'Two voices', line: 'OPEN Two voices NOW' });
    assert.equal(out.kept, 1);
  });

  test('leading and trailing white space is kept out of the engine and put back', async () => {
    const seen = [];
    const spy = async (texts) => { seen.push(...texts); return texts.map((text) => `«${text}»`); };
    const { text } = await one('  Saved \n', 'hi', spy);
    assert.deepEqual(seen, ['Saved']);
    assert.equal(text, '  «Saved» \n');
  });

  test('unchanged messages are reused; changed and new ones are translated', async () => {
    const first = await localizeCatalogue({ a: 'Save', b: 'Cancel' }, { tag: 'hi', translate: wrap });
    const seen = [];
    const spy = async (texts) => { seen.push(...texts); return texts.map((text) => `‹${text}›`); };
    const second = await localizeCatalogue({ a: 'Save', b: 'Cancel now', c: 'Close' }, { tag: 'hi', translate: spy, existing: first.messages, existingSource: first.sourceOf });
    assert.deepEqual(seen, ['Cancel now', 'Close']);
    assert.deepEqual(second.messages, { a: '«Save»', b: '‹Cancel now›', c: '‹Close›' });
    assert.deepEqual([second.reused, second.translated], [1, 2]);
  });

  test('progress is reported; stopping keeps what was done', async () => {
    const progress = [];
    const source = Object.fromEntries(Array.from({ length: 7 }, (_, index) => [`k${index}`, `Message ${index} text`]));
    await localizeCatalogue(source, { tag: 'hi', translate: wrap, batch: 3, onProgress: (done, total) => progress.push([done, total]) });
    assert.deepEqual(progress, [[0, 7], [3, 7], [6, 7], [7, 7]]);
    const controller = new AbortController();
    let calls = 0;
    const slow = async (texts) => { calls += 1; controller.abort(); return texts.map((text) => `«${text}»`); };
    const partial = await localizeCatalogue(source, { tag: 'hi', translate: slow, batch: 3, signal: controller.signal });
    assert.equal(calls, 1);
    assert.equal(partial.aborted, true);
    assert.equal(partial.translated, 3);                      // what was done is kept…
    assert.equal(partial.messages.k0, '«Message 0 text»');
    assert.equal(partial.messages.k6, 'Message 6 text');      // …the rest stays in English
    assert.deepEqual(Object.keys(partial.sourceOf), ['k0', 'k1', 'k2']);
  });

  test('every result parses and keeps its arguments, for a catalogue of awkward messages', async () => {
    const source = {
      a: '{count, plural, =0 {No segments} one {# segment} other {# segments}} · {minutes, plural, one {# minute} other {# minutes}}',
      b: '{name} shared {count, plural, one {a phrase} other {# phrases}} with you',
      c: "Couldn't reach {engine}. Check the key in Settings.",
      d: '{lang} → {target}',
      e: '{rank, selectordinal, one {#st place} two {#nd place} few {#rd place} other {#th place}}',
    };
    for (const tag of ['hi', 'ar', 'ru', 'ja', 'pl', 'cy', 'he']) {
      const out = await localizeCatalogue(source, { tag, translate: wrap });
      assert.deepEqual(out.failed, [], tag);
      for (const [key, message] of Object.entries(out.messages)) {
        for (const n of [0, 1, 2, 3, 7, 11, 21, 100, 1000000]) {
          const params = { count: n, minutes: n, rank: n, name: 'N', engine: 'E', lang: 'L', target: 'T' };
          assert.doesNotThrow(() => formatMessage(message, params, tag), `${tag} ${key} ${n}`);
          assert.ok(!/ZXQ|\uE000|\uE001/.test(formatMessage(message, params, tag)), `${tag} ${key} leaks a placeholder`);
        }
      }
    }
  });
});

describe('planMessage / finishMessage', () => {
  test('a plan lists one line per sentence; finishing with the wrong number of lines fails', () => {
    const plan = planMessage('{count, plural, one {# file} other {# files}}', 'en', null);
    assert.deepEqual(plan.units.map((unit) => unit.text), ['1 file', '5 files']);
    assert.equal(finishMessage(plan, ['1 Datei'], 'de'), null);
    assert.equal(finishMessage(plan, ['1 Datei', '5 Dateien'], 'de'), '{count, plural, one {# Datei} other {# Dateien}}');
  });
});

describe('lineBatcher', () => {
  test('joins lines into few requests and splits the reply', async () => {
    const requests = [];
    const batcher = lineBatcher(async (text) => { requests.push(text); return text.toUpperCase(); }, { maxChars: 30 });
    const out = await batcher(['one', 'two', 'three', 'a much longer line that fills a request', 'five'], 'hi');
    assert.deepEqual(out, ['ONE', 'TWO', 'THREE', 'A MUCH LONGER LINE THAT FILLS A REQUEST', 'FIVE']);
    assert.deepEqual(requests, ['one\ntwo\nthree', 'a much longer line that fills a request', 'five']);
  });
  test('falls back to one line per request when the reply has the wrong number of lines', async () => {
    let calls = 0;
    const merge = async (text) => { calls += 1; return text.replace(/\n/g, ' '); };
    const out = await lineBatcher(merge)(['a', 'b', 'c'], 'hi');
    assert.deepEqual(out, ['a', 'b', 'c']);
    assert.equal(calls, 4);
  });
  test('a failing line becomes an empty string, not an exception', async () => {
    const flaky = async (text) => { if (text.includes('b')) throw new Error('nope'); return text; };
    assert.deepEqual(await lineBatcher(flaky)(['a', 'b', 'c'], 'hi'), ['a', '', 'c']);
  });
});
