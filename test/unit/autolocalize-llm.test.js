import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { interfacePrompt, readReply, llmInterfaceTranslator, ITEMS_PER_REQUEST } from '../../web/js/l10n/autolocalize-llm.js';
import { localizeCatalogue } from '../../web/js/l10n/autolocalize.js';
import { formatMessage } from '../../web/js/core/i18n.js';

describe('readReply', () => {
  test('an array of strings', () => {
    assert.deepEqual(readReply('["a", "b"]', 2), ['a', 'b']);
  });
  test('code fences and chatter around the JSON', () => {
    assert.deepEqual(readReply('```json\n["a", "b"]\n```', 2), ['a', 'b']);
    assert.deepEqual(readReply('Here you go: ["a", "b"] Hope it helps', 2), ['a', 'b']);
  });
  test('an object keyed by id, or wrapping the array', () => {
    assert.deepEqual(readReply('{"0": "a", "1": "b"}', 2), ['a', 'b']);
    assert.deepEqual(readReply('{"translations": ["a", "b"]}', 2), ['a', 'b']);
  });
  test('items echoed back as objects', () => {
    assert.deepEqual(readReply('[{"id": 0, "text": "a"}, {"id": 1, "translation": "b"}]', 2), ['a', 'b']);
  });
  test('line breaks are folded', () => {
    assert.deepEqual(readReply('["a\\n b"]', 1), ['a b']);
  });
  test('the wrong number of lines, or no JSON, is refused', () => {
    assert.equal(readReply('["a"]', 2), null);
    assert.equal(readReply('sorry, I cannot', 1), null);
    assert.equal(readReply('', 1), null);
    assert.equal(readReply('[1, 2]', 2), null);
    assert.equal(readReply('{"0": "a"}', 2), null);
  });
});

describe('interfacePrompt', () => {
  test('names the language and the rules that protect the app', () => {
    const prompt = interfacePrompt({ language: 'Maithili', tag: 'mai' });
    assert.match(prompt, /into Maithili \(mai\)/);
    assert.match(prompt, /ZXQ0ZXQ/);
    assert.match(prompt, /JSON array of strings/);
  });
});

describe('llmInterfaceTranslator', () => {
  const upper = (system, user) => JSON.stringify(JSON.parse(user).map((item) => item.text.toUpperCase().replace(/ZXQ(\d+)ZXQ/gi, 'ZXQ$1ZXQ')));

  test('sends each text with the note of its message and returns the lines in order', async () => {
    const seen = [];
    const translate = llmInterfaceTranslator({
      language: 'Hindi', notes: { 'mode.live': 'Label of the real-time mode switch.' },
      call: async ({ system, user }) => { seen.push({ system, items: JSON.parse(user) }); return upper(system, user); },
    });
    const out = await translate(['Live', 'Save'], 'hi', [{ key: 'mode.live' }, { key: 'common.save' }]);
    assert.deepEqual(out, ['LIVE', 'SAVE']);
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0].items, [{ id: 0, text: 'Live', note: 'Label of the real-time mode switch.' }, { id: 1, text: 'Save', note: '' }]);
    assert.match(seen[0].system, /into Hindi \(hi\)/);
  });

  test('many lines are split into requests that run side by side', async () => {
    let active = 0;
    let peak = 0;
    const sizes = [];
    const translate = llmInterfaceTranslator({
      language: 'Hindi', concurrency: 2,
      call: async ({ system, user }) => {
        active += 1; peak = Math.max(peak, active);
        sizes.push(JSON.parse(user).length);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return upper(system, user);
      },
    });
    const texts = Array.from({ length: ITEMS_PER_REQUEST * 2 + 5 }, (_, index) => `line ${index}`);
    const out = await translate(texts, 'hi', texts.map(() => ({ key: 'k' })));
    assert.deepEqual(out, texts.map((text) => text.toUpperCase()));
    assert.deepEqual(sizes.sort((x, y) => x - y), [5, ITEMS_PER_REQUEST, ITEMS_PER_REQUEST]);
    assert.equal(peak, 2);
  });

  test('a request that fails or answers badly leaves only its own lines empty', async () => {
    let calls = 0;
    const translate = llmInterfaceTranslator({
      language: 'Hindi', concurrency: 1,
      call: async ({ system, user }) => { calls += 1; if (calls === 1) throw new Error('overloaded'); if (calls === 2) return 'not json'; return upper(system, user); },
    });
    const texts = Array.from({ length: ITEMS_PER_REQUEST * 3 }, (_, index) => `t${index}`);
    const out = await translate(texts, 'hi', []);
    assert.equal(out.slice(0, ITEMS_PER_REQUEST * 2).join(''), '');
    assert.deepEqual(out.slice(ITEMS_PER_REQUEST * 2), texts.slice(ITEMS_PER_REQUEST * 2).map((text) => text.toUpperCase()));
  });

  test('works as the engine of localizeCatalogue, plurals included', async () => {
    const translate = llmInterfaceTranslator({ language: 'Russian', call: async ({ system, user }) => upper(system, user) });
    const out = await localizeCatalogue({ files: '{count, plural, one {# file} other {# files}} from {name}', save: 'Save' }, { tag: 'ru', translate });
    assert.deepEqual(out.failed, []);
    assert.equal(out.messages.save, 'SAVE');
    assert.equal(formatMessage(out.messages.files, { count: 3, name: 'Asha' }, 'ru'), '3 FILES FROM Asha');
  });
});
