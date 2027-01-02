/**
 * Behaviour tests for web/js/l10n/exports.js: subtitle layout (wrapLines), cue timing (buildCues) and the
 * interchange formats (SRT, WebVTT, plain text, CSV, JSON, TMX).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  wrapLines, buildCues, toSrt, toVtt, toTxt, toCsv, toJson, toTmx, displayWidth,
} from '../../web/js/l10n/exports.js';

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

/** @typedef {import('../../web/js/types.js').Segment} Segment */

/**
 * @param {number} seq
 * @param {number} t0
 * @param {number} t1
 * @param {string} source
 * @param {string} target
 * @param {object} [over]   shallow overrides; `source`/`target` objects are merged
 * @returns {Segment}
 */
function seg(seq, t0, t1, source, target, over = {}) {
  const { source: sourceOver, target: targetOver, ...rest } = /** @type {any} */ (over);
  return /** @type {Segment} */ ({
    id: `s${seq}`, seq, side: 'b', t0, t1,
    source: { lang: 'en', text: source, final: true, ...sourceOver },
    target: { lang: 'hi', text: target, final: true, ...targetOver },
    adaptations: [], terms: null, tm: null, verify: null, notes: [], ms: {},
    ...rest,
  });
}

/** Deterministic pseudo-random numbers (mulberry32), so property checks are reproducible. */
function prng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    /** @param {number} lo @param {number} hi inclusive */
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
    /** @template T @param {T[]} list @returns {T} */
    pick: (list) => list[Math.floor(next() * list.length)],
  };
}

/** @param {string} text @param {string} lang @param {'word'|'grapheme'} granularity @returns {Set<number>} */
function boundaries(text, lang, granularity) {
  const set = new Set([text.length]);
  for (const { index } of new Intl.Segmenter(lang, { granularity }).segment(text)) set.add(index);
  return set;
}

const stripSpaces = (text) => text.replace(/\s+/gu, '');

/**
 * Checks what must hold for every wrap of single-spaced text, whatever the script: the lines are the text (nothing
 * lost, added or reordered), no line has outer whitespace, and every break falls on a word boundary of the
 * language's segmenter and on a grapheme-cluster boundary.
 * @returns {number[]} the UTF-16 offsets in `text` where lines end (last line excluded)
 */
function assertSoundBreaks(text, lang, lines) {
  const words = boundaries(text, lang, 'word');
  const clusters = boundaries(text, 'en', 'grapheme');
  const offsets = [];
  let at = 0;
  for (const line of lines) {
    assert.ok(line.length > 0, 'no empty lines');
    assert.equal(line, line.trim(), `line has outer whitespace: ${JSON.stringify(line)}`);
    while (/\s/u.test(text[at] ?? '')) at++;
    assert.ok(text.startsWith(line, at), `line ${JSON.stringify(line)} is not the text at offset ${at}`);
    at += line.length;
    offsets.push(at);
  }
  assert.equal(text.slice(at).trim(), '', 'the lines cover the whole text');
  offsets.pop();
  for (const offset of offsets) {
    assert.ok(clusters.has(offset), `break at ${offset} splits a grapheme cluster in ${JSON.stringify(lines)}`);
    assert.ok(words.has(offset), `break at ${offset} is not a word boundary in ${JSON.stringify(lines)}`);
  }
  return offsets;
}

/** @param {string[]} lines @param {number} maxChars */
function assertFits(lines, maxChars) {
  for (const line of lines) {
    assert.ok(displayWidth(line) <= maxChars, `${JSON.stringify(line)} is ${displayWidth(line)} columns wide, limit ${maxChars}`);
  }
}

/** Fewest lines space-separated words need when every line is filled to the brim. */
function greedyLineCount(text, maxChars) {
  let count = 0;
  let width = Infinity;
  for (const word of text.split(' ')) {
    const w = displayWidth(word);
    if (width + 1 + w <= maxChars) width += 1 + w;
    else { count++; width = w; }
  }
  return count;
}

const widths = (lines) => lines.map((line) => displayWidth(line));
const spread = (lines) => Math.max(...widths(lines)) - Math.min(...widths(lines));

const SAMPLES = {
  en: 'I went to the market yesterday because we needed rice, lentils and a little bit of sugar for the festival.',
  hi: 'मैं कल बाज़ार गया था क्योंकि हमें त्योहार के लिए चावल, दाल और थोड़ी चीनी चाहिए थी।',
  ar: 'ذهبت إلى السوق أمس لأننا كنا بحاجة إلى الأرز والعدس وقليل من السكر للعيد.',
  ja: '昨日は市場に行きました。お祭りのために米と豆と砂糖が少し必要だったからです。',
  th: 'เมื่อวานฉันไปตลาดเพราะเราต้องการข้าวถั่วและน้ำตาลเล็กน้อยสำหรับเทศกาล',
  zh: '我们明天下午三点在北京开会，请大家准时参加。',
  he: 'שלום לכולם, אני שמח מאוד לפגוש אתכם היום בפגישה החשובה הזאת.',
  ko: '저는 어제 시장에 갔습니다. 축제를 위해 쌀과 콩이 필요했기 때문입니다.',
};

// ---------------------------------------------------------------------------------------------
// displayWidth
// ---------------------------------------------------------------------------------------------

describe('displayWidth', () => {
  test('counts Latin, Devanagari, Arabic and Thai letters as one column', () => {
    assert.equal(displayWidth('hello'), 5);
    assert.equal(displayWidth('कमल'), 3);
    assert.equal(displayWidth('سلام'), 4);
    assert.equal(displayWidth('กขค'), 3);
  });

  test('counts East Asian wide and fullwidth characters as two columns', () => {
    assert.equal(displayWidth('日本語'), 6);
    assert.equal(displayWidth('ひらがなカタカナ'), 16);
    assert.equal(displayWidth('한국어'), 6);
    assert.equal(displayWidth('Ａ１！'), 6);          // fullwidth forms
    assert.equal(displayWidth('、。「」'), 8);        // CJK punctuation
    assert.equal(displayWidth('ｱｲｳ'), 3);            // halfwidth katakana stay narrow
  });

  test('counts combining marks and invisible characters as zero', () => {
    assert.equal(displayWidth('e\u0301'), 1);                 // e + combining acute
    assert.equal(displayWidth('مُحَمَّد'), 4);                   // Arabic vowel points
    assert.equal(displayWidth('สวัสดี'), 4);                   // Thai upper vowels
    assert.equal(displayWidth('क्ष'), 2);                      // virama
    assert.equal(displayWidth('a\u200Bb\u200Dc\u2060d'), 4);  // ZWSP, ZWJ, word joiner
    assert.equal(displayWidth('\u200Fשלום'), 4);              // direction mark
    assert.equal(displayWidth('が'), 2);                       // decomposed kana + dakuten stays one wide cell
  });

  test('counts an emoji cluster as two columns however many code points it has', () => {
    assert.equal(displayWidth('👍'), 2);
    assert.equal(displayWidth('👍🏽'), 2);
    assert.equal(displayWidth('👨‍👩‍👧‍👦'), 2);
    assert.equal(displayWidth('🇮🇳'), 2);
    assert.equal(displayWidth('1️⃣'), 2);
  });

  test('is zero for empty, null and undefined', () => {
    assert.equal(displayWidth(''), 0);
    assert.equal(displayWidth(/** @type {any} */ (null)), 0);
    assert.equal(displayWidth(/** @type {any} */ (undefined)), 0);
  });
});

// ---------------------------------------------------------------------------------------------
// wrapLines
// ---------------------------------------------------------------------------------------------

describe('wrapLines: basics', () => {
  test('returns short text as one line and nothing for blank text', () => {
    assert.deepEqual(wrapLines('Hello world', 'en', 42, 2), ['Hello world']);
    assert.deepEqual(wrapLines('', 'en', 42, 2), []);
    assert.deepEqual(wrapLines('  \n\t ', 'en', 42, 2), []);
    assert.deepEqual(wrapLines(/** @type {any} */ (null), 'en', 42, 2), []);
  });

  test('defaults to 42 columns', () => {
    const text = 'The quick brown fox jumps over the lazy dog, and then it runs back home.';
    assert.deepEqual(wrapLines(text, 'en'), wrapLines(text, 'en', 42, 2));
    assertFits(wrapLines(text, 'en'), 42);
  });

  test('collapses runs of whitespace and line breaks into single spaces', () => {
    assert.deepEqual(wrapLines('  one \n\n two\t three  ', 'en', 42, 2), ['one two three']);
  });

  test('returns as many lines as the text needs when it cannot fit in maxLines × maxChars', () => {
    const lines = wrapLines(SAMPLES.en, 'en', 20, 2);
    assert.ok(lines.length > 2, `expected more than 2 lines, got ${lines.length}`);
    assertFits(lines, 20);
    assertSoundBreaks(SAMPLES.en, 'en', lines);
  });

  test('gives a word wider than the limit a line of its own instead of cutting it', () => {
    assert.deepEqual(wrapLines('Supercalifragilisticexpialidocious is a word', 'en', 10, 2), ['Supercalifragilisticexpialidocious', 'is a word']);
    assert.deepEqual(wrapLines('विश्वविद्यालय', 'hi', 4, 2), ['विश्वविद्यालय']);
  });

  test('cuts a token that is too long for any line only after its punctuation', () => {
    const lines = wrapLines('https://example.com/a/very/long/path/that/never/ends/index.html', 'en', 20, 2);
    assert.equal(lines.join(''), 'https://example.com/a/very/long/path/that/never/ends/index.html');
    assertFits(lines, 20);
    for (const line of lines.slice(0, -1)) assert.match(line, /[/.]$/, `line ${line} should end after punctuation`);
  });

  test('never breaks at a no-break space', () => {
    assert.deepEqual(wrapLines('10\u00A0km away from here', 'en', 8, 2), ['10\u00A0km', 'away', 'from', 'here']);
  });

  test('tolerates unknown, missing and malformed language tags', () => {
    for (const lang of ['auto', '', undefined, null, 'not a tag!!', 'und', 'xx-YY']) {
      assert.deepEqual(wrapLines('hello there', /** @type {any} */ (lang), 6, 2), ['hello', 'there'], `lang ${String(lang)}`);
    }
  });

  test('falls back to the default width for a limit that is not a positive number', () => {
    for (const bad of [0, -5, NaN, Infinity, /** @type {any} */ ('12')]) {
      assert.deepEqual(wrapLines('Hello world', 'en', bad, 2), ['Hello world']);
    }
  });
});

describe('wrapLines: punctuation', () => {
  test('keeps closing punctuation with the word before it and opening punctuation with the word after', () => {
    const text = 'He said (quietly) "no way" — then left... 50% of $20 is 10 €.';
    for (const maxChars of [8, 12, 16, 24]) {
      const lines = wrapLines(text, 'en', maxChars, 2);
      assert.equal(lines.join(' '), text);
      for (const line of lines) {
        assert.doesNotMatch(line, /^[)\]}.,;:!?%…]/u, `line starts with closing punctuation: ${line}`);
        assert.doesNotMatch(line, /[([{$]$/u, `line ends with opening punctuation: ${line}`);
        assert.doesNotMatch(line, /^"$|^" | "$/u, `a quotation mark is cut off from its word: ${line}`);
      }
    }
  });

  test('prefers to break after punctuation over an even split', () => {
    assert.deepEqual(wrapLines('one two three, four five six seven eight', 'en', 30, 2), ['one two three,', 'four five six seven eight']);
  });

  test('prefers to break before a conjunction-like word rather than after it', () => {
    // An even split is possible on either side of "and"; the conjunction must open the second line.
    const lines = wrapLines('She stayed at home and he drove to town', 'en', 24, 2);
    assert.equal(lines.length, 2);
    assert.match(lines[1], /^and /);
    const hindi = wrapLines('वह घर पर रही और वह शहर चला गया', 'hi', 18, 2);
    assert.equal(hindi.length, 2);
    assert.match(hindi[1], /^और /u);
  });

  test('does not treat the period of a title as the end of a sentence', () => {
    const lines = wrapLines('The meeting with Dr. Smith is at noon on Tuesday. Please come.', 'en', 30, 2);
    assert.ok(!lines.some((line) => /Dr\.$/.test(line)), `a line ends with the title: ${JSON.stringify(lines)}`);
  });
});

describe('wrapLines: balance', () => {
  test('splits evenly when nothing favours one break over another', () => {
    assert.deepEqual(wrapLines('aaaa bbbb cccc dddd eeee ffff', 'en', 20, 2), ['aaaa bbbb cccc', 'dddd eeee ffff']);
  });

  test('makes the lower line the longer one when the split cannot be even (bottom-heavy pyramid)', () => {
    assert.deepEqual(wrapLines('aaaa bbbb cccc dddd eeee', 'en', 20, 2), ['aaaa bbbb', 'cccc dddd eeee']);
    assert.deepEqual(wrapLines('aaaa bbbb cccc', 'en', 10, 2), ['aaaa', 'bbbb cccc']);
  });

  test('does not leave a widow word on the last line when a balanced split exists', () => {
    const lines = wrapLines('The quick brown fox jumps over the lazy dog today', 'en', 42, 2);
    assert.equal(lines.length, 2);
    assert.ok(spread(lines) <= 8, `lines differ by ${spread(lines)} columns: ${JSON.stringify(lines)}`);
  });

  test('property: uses the fewest lines, and among those the least ragged, earlier lines narrower on a tie', () => {
    const random = prng(20270102);
    const letters = 'bcdfgkmpqrtvxz';   // no vowels: none of these "words" is a conjunction or a preposition
    for (let round = 0; round < 300; round++) {
      const words = Array.from({ length: random.int(2, 9) }, () => Array.from({ length: random.int(1, 9) }, () => random.pick([...letters])).join(''));
      const maxChars = random.int(9, 30);
      const text = words.join(' ');
      const lines = wrapLines(text, 'en', maxChars, 2);
      assert.equal(lines.join(' '), text);
      assertFits(lines, maxChars);
      assert.equal(lines.length, greedyLineCount(text, maxChars), `line count for ${JSON.stringify(text)} at ${maxChars}`);

      // Every way to cut the words into that many lines that fit, scored like the contract says.
      const wordWidths = words.map((word) => word.length);
      /** @type {number[][]} */
      const candidates = [];
      const cut = (from, left, acc) => {
        if (left === 1) {
          const width = wordWidths.slice(from).reduce((a, b) => a + b, 0) + (words.length - from - 1);
          if (width <= maxChars) candidates.push([...acc, width]);
          return;
        }
        let width = -1;
        for (let to = from + 1; to <= words.length - (left - 1); to++) {
          width += wordWidths[to - 1] + 1;
          if (width > maxChars) break;
          cut(to, left - 1, [...acc, width]);
        }
      };
      cut(0, lines.length, []);
      const ragged = (ws) => ws.reduce((sum, w) => sum + w * w, 0);
      const topHeavy = (ws) => ws.reduce((sum, w, i) => sum + w * (ws.length - i), 0);
      const least = Math.min(...candidates.map(ragged));
      const mine = widths(lines);
      assert.equal(ragged(mine), least, `${JSON.stringify(lines)} at ${maxChars} is not the most even split`);
      const lightestTop = Math.min(...candidates.filter((ws) => ragged(ws) === least).map(topHeavy));
      assert.equal(topHeavy(mine), lightestTop, `${JSON.stringify(lines)} at ${maxChars} is top-heavy`);
    }
  });
});

describe('wrapLines: scripts', () => {
  test('English: breaks at spaces, respects the width, uses the fewest lines', () => {
    for (const maxChars of [16, 24, 32, 42]) {
      const lines = wrapLines(SAMPLES.en, 'en', maxChars, 2);
      assertSoundBreaks(SAMPLES.en, 'en', lines);
      assertFits(lines, maxChars);
      assert.equal(lines.length, greedyLineCount(SAMPLES.en, maxChars));
    }
    assert.deepEqual(wrapLines(SAMPLES.en, 'en', 32, 2), [
      'I went to the market yesterday',
      'because we needed rice,',
      'lentils and a little bit',
      'of sugar for the festival.',
    ]);
  });

  test('Hindi: never splits a conjunct or separates a matra from its consonant', () => {
    for (const maxChars of [8, 14, 20, 32, 42]) {
      const lines = wrapLines(SAMPLES.hi, 'hi', maxChars, 2);
      const offsets = assertSoundBreaks(SAMPLES.hi, 'hi', lines);
      assertFits(lines, maxChars);
      assert.equal(lines.length, greedyLineCount(SAMPLES.hi, maxChars));
      for (const offset of offsets) assert.equal(SAMPLES.hi[offset], ' ', 'Hindi breaks only at spaces');
    }
    // Even at one column a word stays whole: conjuncts (क्ष, द्य, र्थ, स्त्र) are single clusters.
    assert.deepEqual(wrapLines('क्षत्रिय विद्यार्थी स्त्री', 'hi', 1, 2), ['क्षत्रिय', 'विद्यार्थी', 'स्त्री']);
  });

  test('Hindi: keeps the danda with its sentence and balances the lines', () => {
    const lines = wrapLines('नमस्ते दुनिया। आप कैसे हैं? मैं बिल्कुल ठीक हूँ।', 'hi', 24, 2);
    assert.deepEqual(lines, ['नमस्ते दुनिया। आप कैसे हैं?', 'मैं बिल्कुल ठीक हूँ।']);
    for (const line of lines) assert.doesNotMatch(line, /^[।?]/u);
  });

  test('Arabic (right-to-left): lines are in logical order, break at spaces, respect the width', () => {
    for (const maxChars of [12, 18, 24, 32, 42]) {
      const lines = wrapLines(SAMPLES.ar, 'ar', maxChars, 2);
      const offsets = assertSoundBreaks(SAMPLES.ar, 'ar', lines);
      assertFits(lines, maxChars);
      assert.equal(lines.length, greedyLineCount(SAMPLES.ar, maxChars));
      for (const offset of offsets) assert.equal(SAMPLES.ar[offset], ' ');
    }
    const three = wrapLines(SAMPLES.ar, 'ar', 32, 2);
    assert.equal(three.length, 3);
    assert.ok(spread(three) <= 8, `uneven: ${JSON.stringify(widths(three))}`);
    assert.ok(three[0].startsWith('ذهبت'), 'the first line holds the first words of the sentence');
  });

  test('Arabic: vowel points take no room and punctuation stays attached', () => {
    const pointed = 'ذَهَبْتُ إِلَى السُّوقِ';
    assert.equal(displayWidth(pointed), 14);                        // 4 + 1 + 3 + 1 + 5 letters and spaces; the points add nothing
    assert.deepEqual(wrapLines(pointed, 'ar', 14, 2), [pointed]);
    assert.deepEqual(wrapLines(pointed, 'ar', 13, 2), ['ذَهَبْتُ', 'إِلَى السُّوقِ']);
    const lines = wrapLines('قال: «مرحبا» ثم ذهب، ولم يعد أبدًا!', 'ar', 18, 2);
    assertFits(lines, 18);
    for (const line of lines) {
      assert.doesNotMatch(line, /^[،؛:!؟»]/u);
      assert.doesNotMatch(line, /«$/u);
    }
  });

  test('Hebrew (right-to-left): breaks at spaces and balances', () => {
    const lines = wrapLines(SAMPLES.he, 'he', 30, 2);
    assertSoundBreaks(SAMPLES.he, 'he', lines);
    assertFits(lines, 30);
    assert.equal(lines.length, 2);
    assert.ok(spread(lines) <= 6);
  });

  test('Japanese: counts two columns per character and breaks only between words', () => {
    for (const maxChars of [12, 16, 20, 26, 32]) {
      const lines = wrapLines(SAMPLES.ja, 'ja', maxChars, 2);
      assertSoundBreaks(SAMPLES.ja, 'ja', lines);
      assertFits(lines, maxChars);
      assert.equal(lines.join(''), SAMPLES.ja);
      for (const line of lines) assert.ok([...line].length <= maxChars / 2, `${line} has more than ${maxChars / 2} full-width characters`);
    }
  });

  test('Japanese: follows kinsoku — no line starts with closing punctuation, small kana or a long-vowel mark, none ends with an opening bracket', () => {
    const text = '彼は「ちょっと待って」と言って、コーヒーを飲みながらニュースをチェックしていました。';
    for (const maxChars of [8, 10, 12, 14, 16, 20]) {
      const lines = wrapLines(text, 'ja', maxChars, 2);
      assert.equal(lines.join(''), text);
      for (const line of lines) {
        assert.doesNotMatch(line, /^[、。」）ーっゃゅょッャュョ]/u, `bad line start at ${maxChars}: ${line}`);
        assert.doesNotMatch(line, /[「（]$/u, `bad line end at ${maxChars}: ${line}`);
      }
    }
  });

  test('Japanese: keeps particles and inflections with their word, and numbers with their counters', () => {
    assert.deepEqual(wrapLines(SAMPLES.ja, 'ja', 26, 2), ['昨日は市場に行きました。', 'お祭りのために', '米と豆と砂糖が少し', '必要だったからです。']);
    assert.deepEqual(wrapLines('第3回会議は2027年1月5日に開かれます', 'ja', 14, 2), ['第3回会議は', '2027年1月5日に', '開かれます']);
    assert.deepEqual(wrapLines('会議には五人の学生と二十人の先生が参加しました', 'ja', 16, 2), ['会議には', '五人の学生と', '二十人の先生が', '参加しました']);
  });

  test('Chinese: breaks between words, keeps punctuation and Han numerals with what they belong to', () => {
    for (const maxChars of [8, 12, 20]) {
      const lines = wrapLines(SAMPLES.zh, 'zh-Hans', maxChars, 2);
      assertSoundBreaks(SAMPLES.zh, 'zh-Hans', lines);
      assertFits(lines, maxChars);
      for (const line of lines) {
        assert.doesNotMatch(line, /^[，。]/u);
        assert.doesNotMatch(line, /三$/u, 'the hour stays with 点');
      }
    }
    assert.deepEqual(wrapLines(SAMPLES.zh, 'zh-Hans', 20, 2), ['我们明天下午', '三点在北京开会，', '请大家准时参加。']);
  });

  test('Thai: breaks only at dictionary word boundaries, never strands a vowel or tone mark', () => {
    for (const maxChars of [8, 12, 18, 24, 30]) {
      const lines = wrapLines(SAMPLES.th, 'th', maxChars, 2);
      assertSoundBreaks(SAMPLES.th, 'th', lines);
      assertFits(lines, maxChars);
      assert.equal(lines.join(''), SAMPLES.th);
      for (const line of lines) assert.doesNotMatch(line, /^\p{M}/u, `line starts with a combining mark: ${line}`);
    }
    const three = wrapLines(SAMPLES.th, 'th', 24, 2);
    assert.equal(three.length, 3);
    assert.ok(spread(three) <= 6, `uneven: ${JSON.stringify(widths(three))}`);
    assert.deepEqual(wrapLines('สวัสดีครับ', 'th', 1, 2), ['สวัสดี', 'ครับ']);
  });

  test('Thai: prefers the spaces the writer put between phrases', () => {
    // An even split would fall inside the second phrase; the space is the better place.
    const lines = wrapLines('เมื่อวานฉันไปตลาด เพราะเราต้องการข้าวและน้ำตาล', 'th', 30, 2);
    assert.deepEqual(lines, ['เมื่อวานฉันไปตลาด', 'เพราะเราต้องการข้าวและน้ำตาล']);
  });

  test('Korean: breaks at spaces, not inside a word, although Hangul is wide', () => {
    const lines = wrapLines(SAMPLES.ko, 'ko', 30, 2);
    const offsets = assertSoundBreaks(SAMPLES.ko, 'ko', lines);
    assertFits(lines, 30);
    for (const offset of offsets) assert.equal(SAMPLES.ko[offset], ' ');
  });

  test('emoji sequences, flags and combining sequences are never split', () => {
    assert.deepEqual(wrapLines('👨‍👩‍👧‍👦🇮🇳👍🏽1️⃣', 'en', 2, 2), ['👨‍👩‍👧‍👦', '🇮🇳', '👍🏽', '1️⃣']);
    const text = 'cafe\u0301 👨‍👩‍👧‍👦 नमस्ते 🇯🇵 日本';
    for (const maxChars of [1, 2, 4, 6, 9]) assertSoundBreaks(text, 'en', wrapLines(text, 'en', maxChars, 2));
  });

  test('mixed scripts in one line are measured per character', () => {
    const text = 'Tokyo 東京 is नमस्ते big';
    const lines = wrapLines(text, 'en', 12, 2);
    assertSoundBreaks(text, 'en', lines);
    assertFits(lines, 12);
    assert.deepEqual(lines, ['Tokyo 東京', 'is नमस्ते big']);
  });

  test('property: random multilingual text is never lost, reordered or cut inside a word', () => {
    const random = prng(7);
    const langs = /** @type {(keyof typeof SAMPLES)[]} */ (Object.keys(SAMPLES));
    for (let round = 0; round < 200; round++) {
      const lang = random.pick(langs);
      const words = SAMPLES[lang].split(' ');
      const from = random.int(0, words.length - 1);
      const text = words.slice(from, random.int(from + 1, words.length)).join(' ');
      const maxChars = random.int(1, 44);
      const lines = wrapLines(text, lang, maxChars, random.int(1, 3));
      assertSoundBreaks(text, lang, lines);
      assert.equal(stripSpaces(lines.join('')), stripSpaces(text));
    }
  });
});

// ---------------------------------------------------------------------------------------------
// buildCues
// ---------------------------------------------------------------------------------------------

const LONG_EN = 'This is the first sentence of a fairly long utterance. Here comes the second one, which is a little bit longer than the first. And finally the third sentence wraps it all up nicely for everyone.';
const LONG_HI = 'मैं बाज़ार गया क्योंकि हमें त्योहार के लिए चावल, दाल और थोड़ी चीनी चाहिए थी। फिर मैं घर आया और परिवार के सभी लोगों के लिए खाना बनाया।';

describe('buildCues: selection', () => {
  const segments = [
    seg(1, 0, 2000, 'Hello there.', 'नमस्ते।'),
    seg(2, 3000, 4000, 'Still typing', 'अभी', { source: { final: false }, target: { final: false } }),
    seg(3, 5000, 6000, 'Only source.', '   '),
    seg(4, 7000, 8000, '', 'केवल अनुवाद।'),
    seg(5, 9000, 10000, 'Pending translation.', 'अनुवाद हो रहा है', { target: { final: false } }),
  ];

  test('defaults to the target side and skips segments whose target is not final or blank', () => {
    const cues = buildCues(segments);
    assert.deepEqual(cues.map((cue) => cue.lines), [['नमस्ते।'], ['केवल अनुवाद।']]);
    assert.deepEqual(cues.map((cue) => cue.index), [1, 2]);
    assert.ok(cues.every((cue) => cue.lang === 'hi'));
    assert.deepEqual(buildCues(segments, { which: 'target' }), cues);
  });

  test("'source' uses only final, non-empty source text and carries the source language", () => {
    const cues = buildCues(segments, { which: 'source' });
    assert.deepEqual(cues.map((cue) => cue.lines), [['Hello there.'], ['Only source.'], ['Pending translation.']]);
    assert.ok(cues.every((cue) => cue.lang === 'en'));
  });

  test("'bilingual' puts the source line above the target line and shows whichever side is finished", () => {
    const cues = buildCues(segments, { which: 'bilingual' });
    assert.deepEqual(cues.map((cue) => cue.lines), [
      ['Hello there.', 'नमस्ते।'],
      ['Only source.'],
      ['केवल अनुवाद।'],
      ['Pending translation.'],
    ]);
    assert.equal(cues[0].lang, 'hi');
    assert.deepEqual(cues[0].lineLangs, ['en', 'hi']);
    assert.equal(cues[1].lang, 'en');
    assert.equal(cues[2].lang, 'hi');
  });

  test('times are seconds and the index starts at 1', () => {
    const [first, second] = buildCues([seg(1, 1500, 4250, 'One.', 'एक।'), seg(2, 61000, 63500, 'Two.', 'दो।')]);
    assert.deepEqual([first.index, first.start, first.end], [1, 1.5, 4.25]);
    assert.deepEqual([second.index, second.start, second.end], [2, 61, 63.5]);
  });

  test('uses the detected language when the stated one is auto', () => {
    const [cue] = buildCues([seg(1, 0, 1000, 'Bonjour.', 'x', { source: { lang: 'auto', detected: 'fr' } })], { which: 'source' });
    assert.equal(cue.lang, 'fr');
  });

  test('returns nothing for no segments, null and junk entries', () => {
    assert.deepEqual(buildCues([]), []);
    assert.deepEqual(buildCues(/** @type {any} */ (null)), []);
    assert.deepEqual(buildCues(/** @type {any} */ ([null, {}, { source: {}, target: null }])), []);
  });

  test('orders cues by when segments were said, not by array order', () => {
    const cues = buildCues([seg(2, 5000, 6000, 'Second.', 'x'), seg(1, 0, 1000, 'First.', 'x')], { which: 'source' });
    assert.deepEqual(cues.map((cue) => cue.lines[0]), ['First.', 'Second.']);
  });

  test('does not mutate the segments', () => {
    const input = [seg(1, 0, 9000, LONG_EN, LONG_HI)];
    const before = JSON.stringify(input);
    buildCues(input, { which: 'bilingual' });
    assert.equal(JSON.stringify(input), before);
  });
});

describe('buildCues: splitting long segments', () => {
  test('splits at sentence boundaries and divides the time in proportion to text length', () => {
    const cues = buildCues([seg(1, 0, 12000, LONG_EN, 'x')], { which: 'source' });
    assert.deepEqual(cues.map((cue) => cue.lines.join(' ')), [
      'This is the first sentence of a fairly long utterance.',
      'Here comes the second one, which is a little bit longer than the first.',
      'And finally the third sentence wraps it all up nicely for everyone.',
    ]);
    const lengths = cues.map((cue) => displayWidth(cue.lines.join(' ')));
    const total = lengths.reduce((a, b) => a + b, 0);
    let before = 0;
    cues.forEach((cue, i) => {
      const due = 12 * before / total;
      assert.ok(Math.abs(cue.start - due) <= 0.001, `cue ${i + 1} starts at ${cue.start}, its share of the time starts at ${due}`);
      before += lengths[i];
    });
    assert.equal(cues[2].end, 12);
    for (const cue of cues) {
      assert.ok(cue.lines.length <= 2);
      assertFits(cue.lines, 42);
    }
  });

  test('splits a sentence that is too long for one cue at a clause boundary', () => {
    const text = 'I went to the market because we needed rice, lentils and a little bit of sugar for the festival.';
    const cues = buildCues([seg(1, 0, 8000, text, 'x')], { which: 'source', maxCharsPerLine: 32 });
    assert.equal(cues.length, 2);
    assert.match(cues[0].lines.at(-1), /,$/);
    assert.equal(cues.map((cue) => cue.lines.join(' ')).join(' '), text);
  });

  test('splits Hindi at the danda and Japanese at the ideographic full stop', () => {
    const hindi = buildCues([seg(1, 0, 9000, 'x', LONG_HI)]);
    assert.equal(hindi.length, 2);
    assert.match(hindi[0].lines.at(-1), /।$/u);
    assert.match(hindi[1].lines[0], /^फिर/u);
    const japanese = buildCues([seg(1, 0, 9000, 'x', `${SAMPLES.ja}${SAMPLES.ja}`, { target: { lang: 'ja' } })], { maxCharsPerLine: 32 });
    assert.equal(japanese.length, 4);
    for (const cue of japanese) {
      assert.ok(cue.lines.length <= 2);
      assertFits(cue.lines, 32);
      assert.match(cue.lines.at(-1), /。$/u, `cue should end with a sentence: ${JSON.stringify(cue.lines)}`);
    }
    assert.equal(japanese.flatMap((cue) => cue.lines).join(''), `${SAMPLES.ja}${SAMPLES.ja}`);
  });

  test('honours maxCharsPerLine and maxLines', () => {
    const cues = buildCues([seg(1, 0, 20000, LONG_EN, 'x')], { which: 'source', maxCharsPerLine: 20, maxLines: 3 });
    for (const cue of cues) {
      assert.ok(cue.lines.length <= 3);
      assertFits(cue.lines, 20);
    }
    const single = buildCues([seg(1, 0, 20000, LONG_EN, 'x')], { which: 'source', maxLines: 1 });
    assert.ok(single.every((cue) => cue.lines.length === 1));
    assert.equal(single.map((cue) => cue.lines[0]).join(' '), LONG_EN);
  });

  test('bilingual: both sides are cut into the same number of cues, one line each', () => {
    const cues = buildCues([seg(1, 0, 20000, LONG_EN, LONG_HI)], { which: 'bilingual' });
    assert.ok(cues.length > 2);
    for (const cue of cues) {
      assert.deepEqual(cue.lineLangs, ['en', 'hi']);
      assert.equal(cue.lines.length, 2);
      assertFits(cue.lines, 42);
    }
    assert.equal(cues.map((cue) => cue.lines[0]).join(' '), LONG_EN);
    assert.equal(cues.map((cue) => cue.lines[1]).join(' '), LONG_HI);
  });
});

describe('buildCues: timing', () => {
  const greeting = 'Hello, how are you doing today my friend?';   // 41 columns → 2.412 s at 17 cps

  test('extends a cue that was spoken faster than it can be read, up to the reading-speed limit', () => {
    const [cue] = buildCues([seg(1, 0, 300, greeting, 'x')], { which: 'source' });
    assert.deepEqual([cue.start, cue.end], [0, 2.412]);
    const [slow] = buildCues([seg(1, 0, 300, greeting, 'x')], { which: 'source', cps: 10 });
    assert.equal(slow.end, 4.1);
  });

  test('extends only while there is room before the next cue', () => {
    const cues = buildCues([seg(1, 0, 300, greeting, 'x'), seg(2, 1500, 1800, 'Fine.', 'y')], { which: 'source' });
    assert.deepEqual([cues[0].start, cues[0].end], [0, 1.449]);
    assert.equal(cues[1].start, 1.5);
  });

  test('never shows a cue for less than minDur or more than maxDur', () => {
    const [blink] = buildCues([seg(1, 2000, 2100, 'OK.', 'x')], { which: 'source' });
    assert.deepEqual([blink.start, blink.end], [2, 3]);
    const [slow] = buildCues([seg(1, 0, 60000, 'Short.', 'x')], { which: 'source' });
    assert.deepEqual([slow.start, slow.end], [0, 7]);
    const [custom] = buildCues([seg(1, 0, 60000, 'Short.', 'x')], { which: 'source', minDur: 2, maxDur: 3.5 });
    assert.equal(custom.end, 3.5);
  });

  test('pushes a cue back rather than overlap the one before it when speech is denser than minDur', () => {
    const cues = buildCues([seg(1, 0, 200, 'One.', 'x'), seg(2, 300, 500, 'Two.', 'x'), seg(3, 600, 800, 'Three.', 'x')], { which: 'source' });
    assert.deepEqual(cues.map((cue) => [cue.start, cue.end]), [[0, 1], [1.051, 2.051], [2.102, 3.102]]);
  });

  test('copes with missing and nonsensical times', () => {
    const cues = buildCues([
      seg(1, 1000, 500, 'Ends before it starts.', 'x'),
      seg(2, /** @type {any} */ (undefined), /** @type {any} */ (null), 'No times at all.', 'x'),
      seg(3, NaN, Infinity, 'Not numbers.', 'x'),
      seg(4, -500, 200, 'Negative start.', 'x'),
    ], { which: 'source' });
    assert.equal(cues.length, 4);
    for (const [i, cue] of cues.entries()) {
      assert.ok(Number.isFinite(cue.start) && Number.isFinite(cue.end) && cue.start >= 0, JSON.stringify(cue));
      const duration = Math.round((cue.end - cue.start) * 1000);
      assert.ok(duration >= 1000 && duration <= 7000, `cue ${cue.index} lasts ${duration} ms`);
      if (i) assert.ok(cues[i - 1].end <= cue.start - 0.05);
    }
  });

  test('falls back to defaults for options that are not positive numbers, and keeps maxDur ≥ minDur', () => {
    const input = [seg(1, 0, 300, greeting, 'x')];
    const expected = buildCues(input, { which: 'source' });
    assert.deepEqual(buildCues(input, { which: 'source', minDur: 0, maxDur: NaN, cps: -1, maxLines: 0, maxCharsPerLine: /** @type {any} */ ('x') }), expected);
    assert.deepEqual(buildCues(input, { which: /** @type {any} */ ('nonsense') }), buildCues(input, { which: 'target' }));
    const [cue] = buildCues([seg(1, 0, 60000, 'Short.', 'x')], { which: 'source', minDur: 5, maxDur: 2 });
    assert.equal(cue.end - cue.start, 5);
  });

  // ----- property checks over generated sessions -----

  const POOL = {
    en: ['Hello there.', 'Yes.', 'I went to the market because we needed rice, lentils and a little bit of sugar.', 'Where is the station?', 'It costs $20, which is about 1,700 rupees — not cheap!', 'Please wait a moment while I check the schedule for tomorrow morning.'],
    hi: ['नमस्ते।', 'हाँ।', 'मैं बाज़ार गया क्योंकि हमें त्योहार के लिए चावल, दाल और थोड़ी चीनी चाहिए थी।', 'स्टेशन कहाँ है?', 'कृपया एक क्षण प्रतीक्षा करें, मैं कल सुबह की समय-सारणी देखता हूँ।'],
    ar: ['مرحبا.', 'نعم.', 'ذهبت إلى السوق أمس لأننا كنا بحاجة إلى الأرز والعدس وقليل من السكر للعيد.', 'أين المحطة؟', 'من فضلك انتظر لحظة، سأتحقق من جدول الغد.'],
    ja: ['こんにちは。', 'はい。', '昨日は市場に行きました。お祭りのために米と豆と砂糖が少し必要だったからです。', '駅はどこですか？', '少々お待ちください、明日の朝の時刻表を確認します。'],
    th: ['สวัสดีครับ', 'ใช่', 'เมื่อวานฉันไปตลาดเพราะเราต้องการข้าวถั่วและน้ำตาลเล็กน้อยสำหรับเทศกาล', 'สถานีอยู่ที่ไหน', 'กรุณารอสักครู่ ฉันจะตรวจสอบตารางเวลาของพรุ่งนี้เช้า'],
  };
  const POOL_LANGS = /** @type {(keyof typeof POOL)[]} */ (Object.keys(POOL));

  /** @param {ReturnType<typeof prng>} random @param {keyof typeof POOL} lang @returns {string} */
  const utterance = (random, lang) => Array.from({ length: random.int(1, 4) }, () => random.pick(POOL[lang])).join(' ');

  /** A session with gaps, overlaps, bursts, zero-length and unfinished segments. */
  function session(random) {
    const srcLang = random.pick(POOL_LANGS);
    const tgtLang = random.pick(POOL_LANGS.filter((lang) => lang !== srcLang));
    const segments = [];
    let clock = random.int(0, 5000);
    const count = random.int(1, 14);
    for (let seq = 1; seq <= count; seq++) {
      const spoken = random.pick([0, 0, random.int(1, 400), random.int(400, 4000), random.int(4000, 30000)]);
      segments.push(seg(seq, clock, clock + spoken, utterance(random, srcLang), utterance(random, tgtLang), {
        source: { lang: srcLang, final: random.next() > 0.1 },
        target: { lang: tgtLang, final: random.next() > 0.15 },
      }));
      clock += random.pick([0, random.int(0, 300), random.int(300, 3000), spoken + random.int(0, 2000), random.int(8000, 20000)]);
      if (random.next() < 0.1) clock = Math.max(0, clock - random.int(0, 3000));   // out-of-order start
    }
    return { segments, srcLang, tgtLang };
  }

  test('property: cues are numbered, in time order, never overlap and keep their duration within bounds', () => {
    const random = prng(20270102);
    for (let round = 0; round < 250; round++) {
      const { segments } = session(random);
      const which = random.pick(/** @type {const} */ (['target', 'source', 'bilingual']));
      const minDur = random.pick([1, 0.5, 1.2, 2]);
      const maxDur = random.pick([7, 3, 5.5, 10]);
      const opts = { which, minDur, maxDur, cps: random.pick([17, 12, 21, 25]), maxCharsPerLine: random.pick([16, 20, 32, 42]), maxLines: random.pick([1, 2, 2, 3]) };
      const cues = buildCues(segments, opts);
      const label = `round ${round} ${JSON.stringify(opts)}`;
      cues.forEach((cue, i) => {
        assert.equal(cue.index, i + 1, label);
        assert.ok(cue.start >= 0, label);
        assert.equal(Math.round(cue.start * 1000) / 1000, cue.start, `${label}: start is a whole millisecond`);
        assert.equal(Math.round(cue.end * 1000) / 1000, cue.end, `${label}: end is a whole millisecond`);
        const duration = cue.end - cue.start;
        assert.ok(duration >= minDur - 1e-9, `${label}: cue ${cue.index} lasts ${duration}s, less than ${minDur}`);
        assert.ok(duration <= Math.max(minDur, maxDur) + 1e-9, `${label}: cue ${cue.index} lasts ${duration}s, more than ${maxDur}`);
        if (i) {
          assert.ok(cue.start >= cues[i - 1].start, `${label}: cue ${cue.index} starts before the previous one`);
          assert.ok(cues[i - 1].end <= cue.start - 0.05, `${label}: cue ${i} ends at ${cues[i - 1].end}, next starts at ${cue.start}`);
        }
        assert.ok(cue.lines.length >= 1 && cue.lines.every((line) => line.trim() === line && line !== ''), label);
        assert.ok(typeof cue.lang === 'string' && cue.lang.length > 0, label);
      });
    }
  });

  test('property: every finished word ends up in exactly one cue, in the order it was said, within the line budget', () => {
    const random = prng(99);
    for (let round = 0; round < 150; round++) {
      const { segments } = session(random);
      const which = random.pick(/** @type {const} */ (['target', 'source']));
      const maxCharsPerLine = random.pick([20, 32, 42]);
      const maxLines = random.pick([1, 2, 3]);
      const cues = buildCues(segments, { which, maxCharsPerLine, maxLines });
      const said = segments
        .map((segment, order) => ({ segment, order }))
        .filter(({ segment }) => segment[which].final)
        .sort((a, b) => a.segment.t0 - b.segment.t0 || a.order - b.order)
        .map(({ segment }) => segment[which].text);
      assert.equal(stripSpaces(cues.flatMap((cue) => cue.lines).join('')), stripSpaces(said.join('')), `round ${round}`);
      for (const cue of cues) {
        assert.ok(cue.lines.length <= maxLines, `round ${round}: ${cue.lines.length} lines > ${maxLines}`);
        assertFits(cue.lines, maxCharsPerLine);
        assert.equal(cue.lang, segments[0][which].lang);
      }
    }
  });

  test('property: a cue never appears before its segment was spoken', () => {
    const random = prng(5);
    for (let round = 0; round < 100; round++) {
      const { segments } = session(random);
      // One short, unique marker per segment keeps cue ↔ segment matching trivial.
      segments.forEach((segment, i) => { segment.source.text = `Marker${i}.`; segment.source.final = true; });
      const cues = buildCues(segments, { which: 'source' });
      assert.equal(cues.length, segments.length);
      for (const cue of cues) {
        const segment = segments.find((candidate) => candidate.source.text === cue.lines[0]);
        assert.ok(segment, 'cue text is a segment text');
        assert.ok(cue.start >= segment.t0 / 1000, `round ${round}: cue at ${cue.start}s, said at ${segment.t0}ms`);
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------
// SRT and WebVTT
// ---------------------------------------------------------------------------------------------

const GOLDEN_CUES = [
  { index: 1, start: 0, end: 1.5, lines: ['Tom & Jerry say:', '<i>1 < 2</i> --> true'], lang: 'en' },
  { index: 2, start: 3661.001, end: 3663.25, lines: ['नमस्ते, आप कैसे हैं?'], lang: 'hi' },
  { index: 3, start: 3663.3, end: 3665, lines: ['مرحبا بكم', 'في الاجتماع'], lang: 'ar' },
  { index: 4, start: 360000, end: 360001.9996, lines: ['こんにちは'], lang: 'ja' },
];

describe('toSrt', () => {
  test('golden sample: comma milliseconds, blank line between cues, \\n endings, trailing newline, text untouched', () => {
    assert.equal(toSrt(GOLDEN_CUES), [
      '1',
      '00:00:00,000 --> 00:00:01,500',
      'Tom & Jerry say:',
      '<i>1 < 2</i> --> true',
      '',
      '2',
      '01:01:01,001 --> 01:01:03,250',
      'नमस्ते, आप कैसे हैं?',
      '',
      '3',
      '01:01:03,300 --> 01:01:05,000',
      'مرحبا بكم',
      'في الاجتماع',
      '',
      '4',
      '100:00:00,000 --> 100:00:02,000',
      'こんにちは',
      '',
    ].join('\n'));
  });

  test('has no carriage returns and exactly one trailing newline', () => {
    const srt = toSrt(GOLDEN_CUES);
    assert.ok(!srt.includes('\r'));
    assert.ok(srt.endsWith('こんにちは\n') && !srt.endsWith('\n\n'));
  });

  test('end to end from segments', () => {
    const segments = [seg(1, 0, 2000, 'Hello there.', 'नमस्ते।'), seg(2, 9100, 9300, 'OK.', 'ठीक है।')];
    assert.equal(toSrt(buildCues(segments)), '1\n00:00:00,000 --> 00:00:02,000\nनमस्ते।\n\n2\n00:00:09,100 --> 00:00:10,100\nठीक है।\n');
    assert.equal(
      toSrt(buildCues(segments, { which: 'bilingual' })),
      '1\n00:00:00,000 --> 00:00:02,000\nHello there.\nनमस्ते।\n\n2\n00:00:09,100 --> 00:00:10,100\nOK.\nठीक है।\n',
    );
  });

  test('numbers cues by position and drops cues and lines without text', () => {
    const srt = toSrt([
      { index: 7, start: 0, end: 1, lines: ['first'], lang: 'en' },
      { index: 8, start: 1, end: 2, lines: ['', '   '], lang: 'en' },
      { index: 9, start: 2, end: 3, lines: ['', 'second'], lang: 'en' },
    ]);
    assert.equal(srt, '1\n00:00:00,000 --> 00:00:01,000\nfirst\n\n2\n00:00:02,000 --> 00:00:03,000\nsecond\n');
  });

  test('a line break inside a line cannot break the file structure', () => {
    const srt = toSrt([{ index: 1, start: 0, end: 1, lines: ['one\n\ntwo\r\nthree'], lang: 'en' }]);
    assert.equal(srt, '1\n00:00:00,000 --> 00:00:01,000\none two three\n');
  });

  test('is empty for no cues', () => {
    assert.equal(toSrt([]), '');
    assert.equal(toSrt(/** @type {any} */ (null)), '');
  });
});

describe('toVtt', () => {
  test('golden sample: header, cue ids, dot milliseconds, escaped text, no cue settings', () => {
    assert.equal(toVtt(GOLDEN_CUES), [
      'WEBVTT',
      '',
      '1',
      '00:00:00.000 --> 00:00:01.500',
      'Tom &amp; Jerry say:',
      '&lt;i&gt;1 &lt; 2&lt;/i&gt; --&gt; true',
      '',
      '2',
      '01:01:01.001 --> 01:01:03.250',
      'नमस्ते, आप कैसे हैं?',
      '',
      '3',
      '01:01:03.300 --> 01:01:05.000',
      'مرحبا بكم',
      'في الاجتماع',
      '',
      '4',
      '100:00:00.000 --> 100:00:02.000',
      'こんにちは',
      '',
    ].join('\n'));
  });

  test('puts the title on the header line, kept to one line and free of the cue arrow', () => {
    assert.ok(toVtt(GOLDEN_CUES, { title: 'Team meeting' }).startsWith('WEBVTT - Team meeting\n\n1\n'));
    assert.ok(toVtt(GOLDEN_CUES, { title: 'बैठक — 2 जनवरी' }).startsWith('WEBVTT - बैठक — 2 जनवरी\n\n'));
    assert.ok(toVtt([], { title: ' a\n\nb --> c ' }).startsWith('WEBVTT - a b -> c\n'));
    assert.ok(toVtt(GOLDEN_CUES, { title: '   ' }).startsWith('WEBVTT\n\n'));
  });

  test('every timing line is well-formed and no cue text contains the arrow', () => {
    const lines = toVtt(GOLDEN_CUES, { title: 'x' }).split('\n');
    const timings = lines.filter((line) => line.includes('-->'));
    assert.equal(timings.length, GOLDEN_CUES.length);
    for (const timing of timings) assert.match(timing, /^\d{2,}:[0-5]\d:[0-5]\d\.\d{3} --> \d{2,}:[0-5]\d:[0-5]\d\.\d{3}$/);
  });

  test('is just the header for no cues', () => {
    assert.equal(toVtt([]), 'WEBVTT\n');
    assert.equal(toVtt(/** @type {any} */ (null)), 'WEBVTT\n');
  });

  test('end to end from segments', () => {
    const vtt = toVtt(buildCues([seg(1, 500, 2500, 'R&D <b>', 'अनुसंधान & विकास')], { which: 'bilingual' }), { title: 'Demo' });
    assert.equal(vtt, 'WEBVTT - Demo\n\n1\n00:00:00.500 --> 00:00:02.500\nR&amp;D &lt;b&gt;\nअनुसंधान &amp; विकास\n');
  });
});

describe('subtitle direction marks', () => {
  const RLM = '\u200F';
  const LRM = '\u200E';

  test('a right-to-left line that opens with a Latin word gets a right-to-left mark', () => {
    const cue = { index: 1, start: 0, end: 1, lines: ['WhatsApp هو تطبيق', 'مرحبا بكم في WhatsApp'], lang: 'ar' };
    assert.equal(toSrt([cue]), `1\n00:00:00,000 --> 00:00:01,000\n${RLM}WhatsApp هو تطبيق\nمرحبا بكم في WhatsApp\n`);
    assert.ok(toVtt([cue]).includes(`\n${RLM}WhatsApp هو تطبيق\nمرحبا`));
  });

  test('Hebrew and Urdu are treated the same way', () => {
    assert.ok(toSrt([{ index: 1, start: 0, end: 1, lines: ['iPhone הוא טלפון'], lang: 'he' }]).includes(`${RLM}iPhone`));
    assert.ok(toSrt([{ index: 1, start: 0, end: 1, lines: ['Google ایک کمپنی ہے'], lang: 'ur' }]).includes(`${RLM}Google`));
  });

  test('a left-to-right line that opens with an Arabic word gets a left-to-right mark', () => {
    const srt = toSrt([{ index: 1, start: 0, end: 1, lines: ['سلام means peace'], lang: 'en' }]);
    assert.ok(srt.includes(`${LRM}سلام means peace`));
  });

  test('lines written in one direction, or without letters of their own language, are left alone', () => {
    const cues = [
      { index: 1, start: 0, end: 1, lines: ['مرحبا بكم'], lang: 'ar' },
      { index: 2, start: 1, end: 2, lines: ['OK 123'], lang: 'ar' },
      { index: 3, start: 2, end: 3, lines: ['Hello'], lang: 'en' },
      { index: 4, start: 3, end: 4, lines: ['٣ + ٤'], lang: 'ar' },
    ];
    const srt = toSrt(cues);
    assert.ok(!srt.includes(RLM) && !srt.includes(LRM));
  });

  test('bilingual cues are marked per line, by the language of each line', () => {
    const [cue] = buildCues([seg(1, 0, 2000, 'سلام means peace', 'WhatsApp هو تطبيق', { target: { lang: 'ar' } })], { which: 'bilingual' });
    assert.equal(toSrt([cue]), `1\n00:00:00,000 --> 00:00:02,000\n${LRM}سلام means peace\n${RLM}WhatsApp هو تطبيق\n`);
  });

  test('directionMarks: false writes the text exactly as it is', () => {
    const cue = { index: 1, start: 0, end: 1, lines: ['WhatsApp هو تطبيق'], lang: 'ar' };
    assert.equal(toSrt([cue], { directionMarks: false }), '1\n00:00:00,000 --> 00:00:01,000\nWhatsApp هو تطبيق\n');
    assert.ok(!toVtt([cue], { directionMarks: false }).includes(RLM));
  });
});

// ---------------------------------------------------------------------------------------------
// Plain text
// ---------------------------------------------------------------------------------------------

describe('toTxt', () => {
  const segments = [
    seg(1, 5000, 7000, 'Hello there.', 'नमस्ते।'),
    seg(2, 65000, 70000, 'How  are\nyou?', 'आप कैसे हैं?'),
    seg(3, 80000, 81000, 'Not done', 'अधूरा', { source: { final: false }, target: { final: false } }),
    seg(4, 3725000, 3726000, 'Goodbye.', 'अलविदा।'),
  ];

  test('writes one paragraph per finished segment, target side by default', () => {
    assert.equal(toTxt(segments), 'नमस्ते।\n\nआप कैसे हैं?\n\nअलविदा।\n');
    assert.equal(toTxt(segments, { which: 'target' }), toTxt(segments));
  });

  test("'source' writes the source text, on one line per paragraph", () => {
    assert.equal(toTxt(segments, { which: 'source' }), 'Hello there.\n\nHow are you?\n\nGoodbye.\n');
  });

  test("'bilingual' puts the source first, then the target", () => {
    assert.equal(toTxt(segments, { which: 'bilingual' }), 'Hello there.\nनमस्ते।\n\nHow are you?\nआप कैसे हैं?\n\nGoodbye.\nअलविदा।\n');
  });

  test('timestamps are m:ss, and h:mm:ss from one hour on', () => {
    assert.equal(toTxt(segments, { timestamps: true, locale: 'en' }), '[0:05] नमस्ते।\n\n[1:05] आप कैसे हैं?\n\n[1:02:05] अलविदा।\n');
    assert.equal(
      toTxt(segments, { which: 'bilingual', timestamps: true, locale: 'en-US' }),
      '[0:05] Hello there.\nनमस्ते।\n\n[1:05] How are you?\nआप कैसे हैं?\n\n[1:02:05] Goodbye.\nअलविदा।\n',
    );
  });

  test("timestamps use the locale's digits", () => {
    const one = [seg(1, 65000, 70000, 'a', 'b')];
    assert.equal(toTxt(one, { timestamps: true, locale: 'ar-EG' }), '[١:٠٥] b\n');
    assert.equal(toTxt(one, { timestamps: true, locale: 'fa-IR' }), '[۱:۰۵] b\n');
    assert.equal(toTxt(one, { timestamps: true, locale: 'bn-BD' }), '[১:০৫] b\n');
    assert.equal(toTxt(one, { timestamps: true, locale: 'hi-IN-u-nu-deva' }), '[१:०५] b\n');
    assert.equal(toTxt(one, { timestamps: true, locale: 'hi-IN' }), '[1:05] b\n');
    assert.equal(toTxt([seg(1, 3725000, 0, 'a', 'b')], { timestamps: true, locale: 'ar-EG' }), '[١:٠٢:٠٥] b\n');
  });

  test('timestamps never group digits and fall back to Latin digits for a missing or invalid locale', () => {
    const late = [seg(1, 1000 * 3600 * 1234 + 59000, 0, 'a', 'b')];
    assert.equal(toTxt(late, { timestamps: true, locale: 'en-IN' }), '[1234:00:59] b\n');
    assert.equal(toTxt(late, { timestamps: true }), '[1234:00:59] b\n');
    assert.equal(toTxt(late, { timestamps: true, locale: 'not a locale' }), '[1234:00:59] b\n');
  });

  test('a segment without a start time is written without a timestamp', () => {
    assert.equal(toTxt([seg(1, NaN, 0, 'a', 'b')], { timestamps: true, locale: 'en' }), 'b\n');
  });

  test('is empty when nothing is finished', () => {
    assert.equal(toTxt([]), '');
    assert.equal(toTxt(/** @type {any} */ (null)), '');
    assert.equal(toTxt([segments[2]], { which: 'bilingual' }), '');
  });
});

// ---------------------------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------------------------

/** A strict RFC 4180 reader: CRLF records, quoted fields with doubled quotes. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') {
      assert.equal(field, '', 'a quote may only open a field');
      quoted = true;
    } else if (char === ',') {
      row.push(field); field = '';
    } else if (char === '\r' && text[i + 1] === '\n') {
      row.push(field); rows.push(row); row = []; field = ''; i++;
    } else {
      assert.ok(char !== '\r' && char !== '\n', 'a bare line break must be quoted');
      field += char;
    }
  }
  assert.ok(!quoted, 'unterminated quoted field');
  assert.deepEqual([row, field], [[], ''], 'the file ends with a record terminator');
  return rows;
}

const CSV_HEADER = 'seq,side,start_ms,end_ms,source_lang,source,target_lang,target,romanized';

describe('toCsv', () => {
  test('golden sample: header, CRLF records, fields quoted only when needed', () => {
    const csv = toCsv([
      seg(1, 0, 2000.4, 'Hello there.', 'नमस्ते।', { target: { roman: 'namaste.' } }),
      seg(2, 2500, 9000, 'Rice, lentils and "sugar"', 'चावल, दाल\nऔर चीनी', { side: 'a', target: { roman: 'chaval, dal aur chini' } }),
    ]);
    assert.equal(csv, [
      CSV_HEADER,
      '1,b,0,2000,en,Hello there.,hi,नमस्ते।,namaste.',
      '2,a,2500,9000,en,"Rice, lentils and ""sugar""",hi,"चावल, दाल\nऔर चीनी","chaval, dal aur chini"',
      '',
    ].join('\r\n'));
  });

  test('round-trips through an RFC 4180 reader', () => {
    const segments = [
      seg(1, 10, 20, 'a "quoted" word', 'شرح، مع فاصلة', { target: { lang: 'ar', roman: 'sharh, ma fasila' } }),
      seg(2, 30, 40, 'line one\r\nline two', '「引用」,テスト', { target: { lang: 'ja' } }),
      seg(3, 50, 60, '""', ',', { side: 'a' }),
    ];
    const rows = parseCsv(toCsv(segments));
    assert.deepEqual(rows[0], CSV_HEADER.split(','));
    assert.deepEqual(rows.slice(1), [
      ['1', 'b', '10', '20', 'en', 'a "quoted" word', 'ar', 'شرح، مع فاصلة', 'sharh, ma fasila'],
      ['2', 'b', '30', '40', 'en', 'line one\r\nline two', 'ja', '「引用」,テスト', ''],
      ['3', 'a', '50', '60', 'en', '""', 'hi', ',', ''],
    ]);
  });

  test('property: any text survives quoting', () => {
    const random = prng(4180);
    const alphabet = ['"', ',', '\r', '\n', ' ', 'a', 'é', 'ह', 'ي', '語', '👍', "'", ';', '\t'];
    const segments = Array.from({ length: 120 }, (_, i) => {
      const text = () => `x${Array.from({ length: random.int(0, 8) }, () => random.pick(alphabet)).join('')}x`;
      return seg(i + 1, i * 100, i * 100 + 50, text(), text(), { target: { roman: text() } });
    });
    const rows = parseCsv(toCsv(segments));
    assert.equal(rows.length, segments.length + 1);
    segments.forEach((segment, i) => {
      assert.equal(rows[i + 1].length, 9);
      assert.deepEqual([rows[i + 1][5], rows[i + 1][7], rows[i + 1][8]], [segment.source.text, segment.target.text, segment.target.roman]);
    });
  });

  test('optional UTF-8 byte-order mark', () => {
    const segments = [seg(1, 0, 1, 'a', 'b')];
    assert.ok(toCsv(segments, { bom: true }).startsWith(`\uFEFF${CSV_HEADER}\r\n`));
    assert.ok(toCsv(segments).startsWith(`${CSV_HEADER}\r\n`));
    assert.ok(toCsv(segments, { bom: false }).startsWith('seq,'));
  });

  test('leaves a side that is not final empty and skips segments with nothing final', () => {
    const rows = parseCsv(toCsv([
      seg(1, 0, 1000, 'Source only', 'आधा', { target: { final: false, roman: 'aadha' } }),
      seg(2, 2000, 3000, 'typing', 'x', { source: { final: false }, target: { final: false } }),
      seg(3, 4000, 5000, '', 'केवल लक्ष्य'),
    ]));
    assert.deepEqual(rows.slice(1), [
      ['1', 'b', '0', '1000', 'en', 'Source only', 'hi', '', ''],
      ['3', 'b', '4000', '5000', 'en', '', 'hi', 'केवल लक्ष्य', ''],
    ]);
  });

  test('writes unknown times as empty cells and detected languages in place of auto', () => {
    const rows = parseCsv(toCsv([seg(1, NaN, /** @type {any} */ (undefined), 'Bonjour', 'Hello', { source: { lang: 'auto', detected: 'fr' }, target: { lang: 'en' } })]));
    assert.deepEqual(rows[1], ['1', 'b', '', '', 'fr', 'Bonjour', 'en', 'Hello', '']);
  });

  test('defuses cells a spreadsheet would run as a formula, unless asked not to', () => {
    const segments = [
      seg(1, 0, 1, '=HYPERLINK("http://evil.example","click")', '+1 555 0100', { target: { roman: '@SUM(A1)' } }),
      seg(2, 2, 3, '-5 degrees', 'ठीक है'),
    ];
    const rows = parseCsv(toCsv(segments));
    assert.deepEqual([rows[1][5], rows[1][7], rows[1][8]], ["'=HYPERLINK(\"http://evil.example\",\"click\")", "'+1 555 0100", "'@SUM(A1)"]);
    assert.deepEqual([rows[2][5], rows[2][7]], ["'-5 degrees", 'ठीक है']);
    const raw = parseCsv(toCsv(segments, { formulas: true }));
    assert.deepEqual([raw[1][5], raw[1][7], raw[1][8], raw[2][5]], ['=HYPERLINK("http://evil.example","click")', '+1 555 0100', '@SUM(A1)', '-5 degrees']);
  });

  test('is just the header for no segments', () => {
    assert.equal(toCsv([]), `${CSV_HEADER}\r\n`);
    assert.equal(toCsv(/** @type {any} */ (null)), `${CSV_HEADER}\r\n`);
  });
});

// ---------------------------------------------------------------------------------------------
// JSON
// ---------------------------------------------------------------------------------------------

describe('toJson', () => {
  const session = { id: 'sess-1', kind: 'converse', startedAt: 1767312000000, a: { lang: 'hi' }, b: { lang: 'en' } };
  const segments = [
    seg(1, 0, 2000, 'Hello there.', 'नमस्ते।', { target: { engine: 'mt-google', roman: 'namaste.' }, starred: true }),
    seg(2, 3000, 4000, 'Unfinished', '', { source: { final: false }, target: { final: false } }),
  ];

  test('is a versioned envelope that parses back to the same data', () => {
    const parsed = JSON.parse(toJson(session, segments));
    assert.deepEqual(Object.keys(parsed), ['format', 'version', 'session', 'segments']);
    assert.equal(parsed.format, 'l10n-session');
    assert.equal(parsed.version, 1);
    assert.deepEqual(parsed.session, session);
    assert.deepEqual(parsed.segments, JSON.parse(JSON.stringify(segments)));
  });

  test('keeps every segment, finished or not, in the order given', () => {
    const parsed = JSON.parse(toJson(session, [segments[1], segments[0]]));
    assert.deepEqual(parsed.segments.map((segment) => segment.seq), [2, 1]);
  });

  test('is pretty-printed with two spaces and ends with a newline', () => {
    const json = toJson(session, segments);
    assert.ok(json.startsWith('{\n  "format": "l10n-session",\n  "version": 1,\n  "session": {\n    "a": {\n      "lang": "hi"\n    },\n'));
    assert.ok(json.endsWith('\n}\n'));
    assert.ok(!json.includes('\r') && !json.includes('\t'));
  });

  test('is stable: the same data gives the same text whatever order its properties were set in', () => {
    const shuffled = (value) => {
      if (Array.isArray(value)) return value.map(shuffled);
      if (value === null || typeof value !== 'object') return value;
      return Object.fromEntries(Object.keys(value).reverse().map((key) => [key, shuffled(value[key])]));
    };
    assert.equal(toJson(shuffled(session), shuffled(segments)), toJson(session, segments));
    assert.equal(toJson(session, segments), toJson(session, segments));
  });

  test('keeps non-Latin text readable rather than escaped', () => {
    const json = toJson(session, [seg(1, 0, 1, 'مرحبا', '日本語 👍')]);
    assert.ok(json.includes('"مرحبا"') && json.includes('"日本語 👍"'));
  });

  test('accepts any iterable of segments and a missing session', () => {
    const parsed = JSON.parse(toJson(null, new Set(segments)));
    assert.equal(parsed.session, null);
    assert.equal(parsed.segments.length, 2);
    assert.deepEqual(JSON.parse(toJson(undefined, /** @type {any} */ (null))), { format: 'l10n-session', version: 1, session: null, segments: [] });
  });

  test('refuses segments that are not a list instead of writing an archive without segments', () => {
    assert.throws(() => toJson(segments, /** @type {any} */ ({ title: 'swapped arguments' })), TypeError);
    assert.throws(() => toJson(session, /** @type {any} */ (42)), TypeError);
  });

  test('leaves out what JSON cannot carry — functions, live objects, cycles — and keeps dates', () => {
    /** @type {any} */
    const live = { id: 'x', startedAt: new Date(Date.UTC(2027, 0, 2, 9, 30)), stop() {}, stream: new (class MediaStreamLike {})(), count: 10n, tags: ['a', undefined, () => 1] };
    live.self = live;
    const parsed = JSON.parse(toJson(live, []));
    assert.deepEqual(parsed.session, { count: '10', id: 'x', startedAt: '2027-01-02T09:30:00.000Z', tags: ['a', null, null] });
  });
});

// ---------------------------------------------------------------------------------------------
// TMX
// ---------------------------------------------------------------------------------------------

const unescapeXml = (text) => text
  .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** @param {string} raw the inside of a start tag after its name @returns {Record<string, string>} */
function attributes(raw) {
  const found = {};
  for (const [, name, value] of raw.matchAll(/([\w:-]+)="([^"<]*)"/g)) found[name] = unescapeXml(value);
  return found;
}

/**
 * A small reader for the TMX this module writes. Checks well-formedness on the way: one declaration, every tag
 * closed in order, no stray `<` or `&` in text.
 * @returns {{header: Record<string, string>, version: string, units: {srclang: string, props: Record<string, string>, variants: {lang: string, text: string}[]}[]}}
 */
function parseTmx(xml) {
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n'), 'starts with the XML declaration');
  const body = xml.slice(xml.indexOf('?>') + 2);
  const stack = [];
  let last = 0;
  const open = [];
  for (const match of body.matchAll(/<(\/?)([\w:-]+)((?:\s+[\w:-]+="[^"<]*")*)\s*(\/?)>/g)) {
    const between = body.slice(last, match.index);
    assert.doesNotMatch(between, /[<>]/, `stray markup in ${JSON.stringify(between)}`);
    assert.doesNotMatch(between, /&(?!(?:amp|lt|gt|quot|apos|#\d+);)/, `unescaped & in ${JSON.stringify(between)}`);
    last = match.index + match[0].length;
    const [, closing, name, attrs, selfClosing] = match;
    if (closing) assert.equal(stack.pop(), name, `</${name}> closes the innermost open element`);
    else if (!selfClosing) stack.push(name);
    open.push({ closing: Boolean(closing), name, attrs: attributes(attrs), text: '' });
    if (closing) open[open.length - 1].text = between;
  }
  assert.deepEqual(stack, [], 'every element is closed');
  assert.equal(body.slice(last).trim(), '', 'nothing follows the root element');

  const result = { header: {}, version: '', units: [] };
  let unit = null;
  let pending = null;
  for (const tag of open) {
    if (!tag.closing && tag.name === 'tmx') result.version = tag.attrs.version;
    else if (!tag.closing && tag.name === 'header') result.header = tag.attrs;
    else if (!tag.closing && tag.name === 'tu') { unit = { srclang: tag.attrs.srclang, props: {}, variants: [] }; result.units.push(unit); }
    else if (!tag.closing && (tag.name === 'tuv' || tag.name === 'prop')) pending = tag.attrs;
    else if (tag.closing && tag.name === 'seg') unit.variants.push({ lang: pending['xml:lang'], text: unescapeXml(tag.text) });
    else if (tag.closing && tag.name === 'prop') unit.props[pending.type] = unescapeXml(tag.text);
  }
  return result;
}

describe('toTmx', () => {
  const segments = [
    seg(1, 0, 2000, 'Hello there.', 'नमस्ते।', { target: { engine: 'mt-google' } }),
    seg(2, 3000, 4000, 'R&D costs < $5 & "quotes" > \'apostrophes\'', 'अनुसंधान & विकास <b>बोल्ड</b>'),
    seg(3, 5000, 6000, 'Unfinished target', 'अधूरा', { target: { final: false } }),
    seg(4, 7000, 8000, 'No target at all', '   '),
    seg(5, 9000, 10000, '', 'केवल लक्ष्य'),
    seg(6, 11000, 12000, 'مرحبا بكم', '皆さん、こんにちは', { source: { lang: 'ar' }, target: { lang: 'ja', engine: 'mt-llm' } }),
  ];

  test('is well-formed TMX 1.4 with the required header attributes', () => {
    const xml = toTmx(segments, { srcLang: 'en', tgtLang: 'hi' });
    const tmx = parseTmx(xml);
    assert.equal(tmx.version, '1.4');
    for (const required of ['creationtool', 'creationtoolversion', 'segtype', 'o-tmf', 'adminlang', 'srclang', 'datatype']) {
      assert.ok(tmx.header[required], `header has ${required}`);
    }
    assert.match(xml, /<tmx version="1\.4">\n {2}<header [^>]*\/>\n {2}<body>\n/);
    assert.ok(xml.endsWith('  </body>\n</tmx>\n'));
    assert.ok(!xml.includes('\r'));
  });

  test('has one unit per segment whose source and target are both final and non-empty, and parses back to the same texts', () => {
    const tmx = parseTmx(toTmx(segments, { srcLang: 'en', tgtLang: 'hi' }));
    assert.deepEqual(tmx.units.map((unit) => unit.variants), [
      [{ lang: 'en', text: 'Hello there.' }, { lang: 'hi', text: 'नमस्ते।' }],
      [{ lang: 'en', text: 'R&D costs < $5 & "quotes" > \'apostrophes\'' }, { lang: 'hi', text: 'अनुसंधान & विकास <b>बोल्ड</b>' }],
      [{ lang: 'ar', text: 'مرحبا بكم' }, { lang: 'ja', text: '皆さん、こんにちは' }],
    ]);
  });

  test('escapes markup characters in text', () => {
    const xml = toTmx(segments, { srcLang: 'en', tgtLang: 'hi' });
    assert.ok(xml.includes('<seg>R&amp;D costs &lt; $5 &amp; &quot;quotes&quot; &gt; \'apostrophes\'</seg>'));
    assert.ok(xml.includes('<seg>अनुसंधान &amp; विकास &lt;b&gt;बोल्ड&lt;/b&gt;</seg>'));
  });

  test("takes xml:lang from each segment's own languages, not from the options", () => {
    const tmx = parseTmx(toTmx(segments, { srcLang: 'en', tgtLang: 'hi' }));
    assert.deepEqual(tmx.units.map((unit) => unit.srclang), ['en', 'en', 'ar']);
    assert.deepEqual(tmx.units[2].variants.map((variant) => variant.lang), ['ar', 'ja']);
  });

  test('a two-way conversation keeps each direction apart', () => {
    const conversation = [
      seg(1, 0, 1000, 'Where is the station?', 'स्टेशन कहाँ है?', { side: 'a' }),
      seg(2, 2000, 3000, 'सीधे जाइए।', 'Go straight.', { side: 'b', source: { lang: 'hi' }, target: { lang: 'en' } }),
    ];
    const both = parseTmx(toTmx(conversation, { srcLang: 'en', tgtLang: 'hi' }));
    assert.equal(both.header.srclang, 'en');          // every unit has an English variant
    assert.deepEqual(both.units.map((unit) => unit.srclang), ['en', 'hi']);
    assert.deepEqual(both.units[1].variants, [{ lang: 'hi', text: 'सीधे जाइए।' }, { lang: 'en', text: 'Go straight.' }]);
    assert.equal(parseTmx(toTmx(conversation)).header.srclang, '*all*');
  });

  test('header srclang: the one source language when there is one, *all* when the option does not cover every unit', () => {
    assert.equal(parseTmx(toTmx(segments.slice(0, 2))).header.srclang, 'en');
    assert.equal(parseTmx(toTmx(segments, { srcLang: 'en', tgtLang: 'hi' })).header.srclang, '*all*');   // unit 3 is ar → ja
    assert.equal(parseTmx(toTmx(segments.slice(0, 2), { srcLang: 'EN', tgtLang: 'hi' })).header.srclang, 'EN');
  });

  test("falls back to the options, then to detection, where a segment's language is auto", () => {
    const auto = [
      seg(1, 0, 1, 'Bonjour', 'Hello', { source: { lang: 'auto', detected: 'fr' }, target: { lang: 'en' } }),
      seg(2, 2, 3, 'Hola', 'Hello', { source: { lang: 'auto' }, target: { lang: 'en' } }),
      seg(3, 4, 5, 'Ciao', 'Hello', { source: { lang: '' }, target: { lang: 'en' } }),
    ];
    assert.deepEqual(parseTmx(toTmx(auto, { srcLang: 'es', tgtLang: 'en' })).units.map((unit) => unit.variants[0].lang), ['fr', 'es', 'es']);
    assert.deepEqual(parseTmx(toTmx(auto)).units.map((unit) => unit.variants[0].lang), ['fr', 'und', 'und']);
  });

  test('records the engine that translated a unit', () => {
    const tmx = parseTmx(toTmx(segments));
    assert.deepEqual(tmx.units.map((unit) => unit.props), [{ 'x-l10n-engine': 'mt-google' }, {}, { 'x-l10n-engine': 'mt-llm' }]);
  });

  test('stays well-formed with control characters, lone surrogates and hostile language tags', () => {
    const nasty = [seg(1, 0, 1, 'bell\u0007 null\u0000 lone\uD800 ok\tтаб\nline\rcr 👍', 'x]]>y <!-- c --> &amp;', {
      source: { lang: 'en"><evil a="' },
      target: { engine: '<script>&' },
    })];
    const tmx = parseTmx(toTmx(nasty));
    assert.equal(tmx.units.length, 1);
    assert.equal(tmx.units[0].variants[0].text, 'bell null lone ok\tтаб\nline\rcr 👍');
    assert.equal(tmx.units[0].variants[1].text, 'x]]>y <!-- c --> &amp;');
    assert.equal(tmx.units[0].variants[0].lang, 'en"><evil a="');
    assert.equal(tmx.units[0].props['x-l10n-engine'], '<script>&');
  });

  test('is an empty, valid memory for no usable segments', () => {
    const tmx = parseTmx(toTmx([]));
    assert.deepEqual(tmx.units, []);
    assert.equal(tmx.header.srclang, '*all*');
    assert.deepEqual(parseTmx(toTmx(/** @type {any} */ (null), { srcLang: 'en' })).units, []);
    assert.equal(parseTmx(toTmx([segments[2], segments[3], segments[4]], { srcLang: 'en', tgtLang: 'hi' })).units.length, 0);
  });

  test('can be imported by the translation memory (l10n/tm.js)', async () => {
    const { TranslationMemory, MemoryStorage } = await import('../../web/js/l10n/tm.js');
    const memory = new TranslationMemory(new MemoryStorage());
    const imported = await memory.importTmx(toTmx(segments, { srcLang: 'en', tgtLang: 'hi' }));
    assert.equal(imported, 3);
    assert.equal((await memory.lookup('en', 'hi', 'Hello there.'))?.target, 'नमस्ते।');
    assert.equal((await memory.lookup('en', 'hi', 'R&D costs < $5 & "quotes" > \'apostrophes\''))?.target, 'अनुसंधान & विकास <b>बोल्ड</b>');
    assert.equal((await memory.lookup('ar', 'ja', 'مرحبا بكم'))?.target, '皆さん、こんにちは');
  });
});
