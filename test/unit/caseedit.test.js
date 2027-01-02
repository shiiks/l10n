import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { casesOf, readCase, messageFromCases, caseLabels } from '../../web/js/l10n/caseedit.js';
import { formatMessage } from '../../web/js/core/i18n.js';

const FILES = '{count, plural, one {# file} other {# files}}';

describe('casesOf', () => {
  test('a message without choices is edited as one text', () => {
    assert.equal(casesOf('Save', 'Speichern', 'de'), null);
    assert.equal(casesOf('Hello {name}', '', 'de'), null);
    assert.equal(casesOf('{broken', '', 'de'), null);
  });

  test('English plural becomes one sentence per case of the target language', () => {
    const hindi = casesOf(FILES, '', 'hi');
    assert.deepEqual(hindi.map((item) => item.path[0].key), ['one', 'other']);
    assert.ok(hindi.every((item) => /\d/.test(item.english)), 'each sentence carries an example number');
    assert.ok(hindi.every((item) => item.text === ''));

    const arabic = casesOf(FILES, '', 'ar');
    assert.deepEqual(arabic.map((item) => item.path[0].key), ['zero', 'one', 'two', 'few', 'many', 'other']);

    const japanese = casesOf(FILES, '', 'ja');
    assert.deepEqual(japanese.map((item) => item.path[0].key), ['other']);
  });

  test('a language with one case still gets the sentence with its number', () => {
    const japanese = casesOf(FILES, '{count, plural, other {#個のファイル}}', 'ja');
    assert.equal(japanese.length, 1);
    assert.match(japanese[0].text, /^\d+個のファイル$/);
  });

  test('the translation in use fills each case, from the branch of the TARGET category', () => {
    const russian = '{count, plural, one {# файл} few {# файла} many {# файлов} other {# файла}}';
    const cases = casesOf(FILES, russian, 'ru');
    const byKey = Object.fromEntries(cases.map((item) => [item.path[0].key, item.text.replace(/[\d\s.,]+/, '').trim()]));
    assert.equal(byKey.one, 'файл');
    assert.equal(byKey.few, 'файла');
    assert.equal(byKey.many, 'файлов');
  });

  test('exact cases and arguments show as people write them', () => {
    const cases = casesOf('{count, plural, =0 {No files for {name}} one {# file for {name}} other {# files for {name}}}', '', 'en');
    assert.deepEqual(cases.map((item) => item.path[0].key), ['=0', 'one', 'other']);
    assert.equal(cases[0].english, 'No files for {name}');
    assert.equal(cases[1].english, '1 file for {name}');
    assert.match(cases[2].english, /^\d+ files for \{name\}$/);
  });

  test('a translation with another shape leaves the cases empty instead of guessing', () => {
    const cases = casesOf(FILES, 'Dateien', 'de');
    assert.ok(cases.every((item) => item.text === ''));
  });

  test('named choices keep their names', () => {
    const cases = casesOf('{who, select, me {You said} other {They said}}', '{who, select, me {Du sagtest} other {Sie sagten}}', 'de');
    assert.deepEqual(cases.map((item) => item.text), ['Du sagtest', 'Sie sagten']);
    assert.deepEqual(caseLabels(cases[0]), [{ kind: 'named', name: 'me' }]);
  });
});

describe('writing the sentences back', () => {
  test('round trip: the sentences give a message that formats correctly', () => {
    const cases = casesOf(FILES, '', 'hi');
    const texts = cases.map((item) => item.english.replace('files', 'फ़ाइलें').replace('file', 'फ़ाइल'));
    const built = messageFromCases(FILES, cases, texts, 'hi');
    assert.ok('message' in built, JSON.stringify(built));
    assert.equal(formatMessage(built.message, { count: 1 }, 'hi-u-nu-latn'), '1 फ़ाइल');
    assert.equal(formatMessage(built.message, { count: 7 }, 'hi-u-nu-latn'), '7 फ़ाइलें');
  });

  test('editing an existing translation keeps the other cases', () => {
    const russian = '{count, plural, one {# файл} few {# файла} many {# файлов} other {# файла}}';
    const cases = casesOf(FILES, russian, 'ru');
    const texts = cases.map((item) => item.text);
    const many = cases.findIndex((item) => item.path[0].key === 'many');
    texts[many] = texts[many].replace('файлов', 'документов');
    const built = messageFromCases(FILES, cases, texts, 'ru');
    assert.ok('message' in built);
    assert.equal(formatMessage(built.message, { count: 5 }, 'ru'), '5 документов');
    assert.equal(formatMessage(built.message, { count: 2 }, 'ru'), '2 файла');
    assert.equal(formatMessage(built.message, { count: 21 }, 'ru'), '21 файл');
  });

  test('the number may be written in the digits of the language', () => {
    const cases = casesOf(FILES, '', 'hi');
    const other = cases.find((item) => item.path[0].key === 'other');
    const devanagari = other.english.replace(/\d/g, (digit) => String.fromCodePoint(0x966 + Number(digit))).replace('files', 'फ़ाइलें');
    const read = readCase(other, devanagari, 'hi');
    assert.ok('nodes' in read, JSON.stringify(read));
    assert.ok(read.nodes.some((node) => typeof node !== 'string' && node.arg === '#'));
  });

  test('a case that is one number alone may spell the number out', () => {
    const cases = casesOf(FILES, '', 'en');
    const one = cases.find((item) => item.path[0].key === 'one');
    assert.ok('nodes' in readCase(one, 'a single file', 'en'));
    const other = cases.find((item) => item.path[0].key === 'other');
    assert.deepEqual(readCase(other, 'several files', 'en'), { problem: 'number' });
  });

  test('problems are named: empty, lost or invented argument, stray brace', () => {
    const source = '{count, plural, one {# file for {name}} other {# files for {name}}}';
    const cases = casesOf(source, '', 'en');
    const other = cases[cases.length - 1];
    const number = other.unit.numbered.number;
    assert.deepEqual(readCase(other, '   ', 'en'), { problem: 'empty' });
    assert.deepEqual(readCase(other, `${number} files`, 'en'), { problem: 'arguments' });
    assert.deepEqual(readCase(other, `${number} files for {nom}`, 'en'), { problem: 'arguments' });
    assert.deepEqual(readCase(other, `${number} files for {name} }`, 'en'), { problem: 'syntax' });
    assert.ok('nodes' in readCase(other, `${number} files for { name }`, 'en'), 'spaces inside the braces are forgiven');
    const built = messageFromCases(source, cases, cases.map((item, index) => (index === 0 ? item.english : '')), 'en');
    assert.deepEqual(built, { problem: 'empty', index: 1 });
  });

  test('apostrophes and symbols in a sentence survive as plain text', () => {
    const cases = casesOf(FILES, '', 'fr');
    const texts = cases.map((item) => item.english.replace(/files?/, "fichiers d'aujourd'hui #1"));
    const built = messageFromCases(FILES, cases, texts, 'fr');
    assert.ok('message' in built, JSON.stringify(built));
    assert.equal(formatMessage(built.message, { count: 3 }, 'fr'), "3 fichiers d'aujourd'hui #1");
  });

  test('labels say whether a case is one number or a group', () => {
    const cases = casesOf('{count, plural, =0 {No files} one {# file} other {# files}}', '', 'en');
    assert.deepEqual(caseLabels(cases[0]), [{ kind: 'exact', number: 0 }]);
    assert.deepEqual(caseLabels(cases[1]), [{ kind: 'exact', number: 1 }]);
    assert.equal(caseLabels(cases[2])[0].kind, 'like');
  });
});

describe('every message of the app that has cases', async () => {
  const { readFileSync } = await import('node:fs');
  const catalogue = JSON.parse(readFileSync(new URL('../../web/locales/en.json', import.meta.url), 'utf8'));
  for (const tag of ['hi', 'ar', 'ru', 'ja', 'pl']) {
    test(`round-trips through the editor for ${tag}`, () => {
      let seen = 0;
      for (const [key, english] of Object.entries(catalogue)) {
        const cases = casesOf(english, '', tag);
        if (!cases) continue;
        seen += 1;
        const built = messageFromCases(english, cases, cases.map((item) => item.english), tag);
        assert.ok('message' in built, `${key}: ${JSON.stringify(built)}`);
        const again = casesOf(english, built.message, tag);
        assert.deepEqual(again.map((item) => item.text), cases.map((item) => item.english), key);
      }
      assert.ok(seen > 5, `only ${seen} messages with cases`);
    });
  }
});
