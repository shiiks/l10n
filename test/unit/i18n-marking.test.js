import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { i18n, markFor, marksIn, stripMarks } from '../../web/js/core/i18n.js';

describe('invisible marks', () => {
  test('a mark round-trips any message number and is made of ignorable characters only', () => {
    for (const index of [0, 1, 2, 3, 4, 15, 16, 255, 256, 1023, 4096, 65535]) {
      const mark = markFor(index);
      assert.deepEqual(marksIn(`before${mark}after`), [index]);
      assert.match(mark, /^[\u2060-\u2064]+$/);
      assert.equal(/\p{Default_Ignorable_Code_Point}/u.test(mark[0]), true);
    }
  });

  test('several marks in one text are read in order; text without marks has none', () => {
    assert.deepEqual(marksIn(`a${markFor(7)} b${markFor(300)} c${markFor(7)}`), [7, 300, 7]);
    assert.deepEqual(marksIn('plain text'), []);
    assert.deepEqual(marksIn(''), []);
    assert.deepEqual(marksIn(undefined), []);
  });

  test('stripMarks gives back the visible text exactly', () => {
    assert.equal(stripMarks(`Save${markFor(12)} · Cancel${markFor(13)}`), 'Save · Cancel');
    assert.equal(stripMarks('no marks'), 'no marks');
  });
});

describe('marking in the runtime', () => {
  const setUp = () => {
    i18n.fallback = { 'a.save': 'Save', 'a.files': '{count, plural, one {# file} other {# files}}', 'a.hello': 'Hello {name}' };
    i18n.messages = { 'a.save': 'Speichern', 'a.files': '{count, plural, one {# Datei} other {# Dateien}}' };
    i18n.locale = 'de';
    i18n.fmtLocale = 'de';
    i18n._keyIndex = null;
    i18n.marking = false;
  };

  test('off by default: texts are exactly the messages', () => {
    setUp();
    assert.equal(i18n.t('a.save'), 'Speichern');
    assert.deepEqual(i18n.keysIn(i18n.t('a.save')), []);
  });

  test('on: every text names its message, untranslated ones included, and looks the same', () => {
    setUp();
    const changes = [];
    const off = i18n.on('change', (payload) => changes.push(payload));
    i18n.setMarking(true);
    i18n.setMarking(true);
    assert.equal(changes.length, 1, 'turning it on redraws once');
    const line = `${i18n.t('a.save')} — ${i18n.t('a.files', { count: 3 })} — ${i18n.t('a.hello', { name: 'Asha' })}`;
    assert.equal(stripMarks(line), 'Speichern — 3 Dateien — Hello Asha');
    assert.deepEqual(i18n.keysIn(line), ['a.save', 'a.files', 'a.hello']);
    assert.equal(i18n.t('a.unknown'), 'a.unknown', 'a key that does not exist stays bare');
    i18n.setMarking(false);
    assert.equal(i18n.t('a.save'), 'Speichern');
    assert.equal(changes.length, 2);
    off();
  });

  test('patch replaces one message of the locale in use, never the English catalogue', () => {
    setUp();
    i18n.patch('de', 'a.save', 'Sichern');
    assert.equal(i18n.t('a.save'), 'Sichern');
    i18n.patch('fr', 'a.save', 'Enregistrer');
    assert.equal(i18n.t('a.save'), 'Sichern', 'another locale is ignored');
    i18n.messages = i18n.fallback;
    i18n.patch('de', 'a.save', 'Broken');
    assert.equal(i18n.fallback['a.save'], 'Save');
  });
});
