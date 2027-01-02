import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalise, tokenise, similarity, align, band, scoreAttempt, phraseRuns, simulateHeard, graphemes, BANDS } from '../../web/js/ui/practice-score.js';
import { chrF } from '../../web/js/l10n/verify.js';

test('normalise: NFKC, case, punctuation, spaces — combining marks stay', () => {
  assert.equal(normalise('  ¡Hola,   MUNDO!  ', 'es'), 'hola mundo');
  assert.equal(normalise('ＡＢＣ　１２３'), 'abc 123');                     // full-width forms fold to ASCII
  assert.equal(normalise('नमस्ते! आप कैसे हैं?', 'hi'), 'नमस्ते आप कैसे हैं');   // matras and virama untouched
  assert.equal(normalise('مَرْحَبًا، كيف حالك؟', 'ar'), 'مَرْحَبًا كيف حالك');         // harakat kept, Arabic punctuation gone
  assert.equal(normalise('İstanbul', 'tr'), 'istanbul');                  // Turkish dotted capital I
  assert.equal(normalise('e\u0301cole'), normalise('école'));             // decomposed = precomposed
  assert.equal(normalise(''), '');
  assert.equal(normalise(/** @type {any} */ (null)), '');
});

test('tokenise: words with offsets; unspaced scripts align by grapheme', () => {
  const en = tokenise("Don't walk — it's crowded.", 'en');
  assert.deepEqual(en.map((token) => token.norm), ['don t', 'walk', 'it s', 'crowded'].map((word) => word.replace(' ', '')));
  assert.equal("Don't walk — it's crowded.".slice(en[3].start, en[3].end), 'crowded');
  assert.deepEqual(en[1].units, ['walk']);

  const zh = tokenise('你好，火车站在哪里？', 'zh-Hans');
  assert.equal(zh.map((token) => token.text).join(''), '你好火车站在哪里');
  assert.deepEqual(zh.flatMap((token) => token.units), Array.from('你好火车站在哪里'));

  const ta = tokenise('வணக்கம்! ரயில் நிலையம் எங்கே?', 'ta');
  assert.deepEqual(ta.map((token) => token.text), ['வணக்கம்', 'ரயில்', 'நிலையம்', 'எங்கே']);
  assert.deepEqual(ta[0].units, ['வணக்கம்']);                            // a spaced script: the word is the unit
});

test('graphemes and similarity count user-perceived characters', () => {
  assert.equal(graphemes('क्षि', 'hi').length <= 2, true);               // a conjunct is not four letters
  assert.equal(similarity('station', 'station'), 1);
  assert.ok(similarity('kilometre', 'kilometer') >= 0.7);
  assert.ok(similarity('train', 'plane') < 0.7);
  assert.equal(similarity('', 'x'), 0);
});

test('a perfect attempt scores 100 whatever the punctuation or case', () => {
  const attempt = scoreAttempt('¿A qué distancia está la estación de tren?', 'a qué distancia está la estación de tren', 'es', { chrF });
  assert.equal(attempt.score, 100);
  assert.equal(attempt.band, 'great');
  assert.ok(attempt.words.every((word) => word.said));
  assert.deepEqual(attempt.extra, []);
});

test('a missed word is marked and costs points; an extra word costs less', () => {
  const phrase = 'Where is the railway station?';
  const missed = scoreAttempt(phrase, 'where is the station', 'en', { chrF });
  assert.deepEqual(missed.words.filter((word) => !word.said).map((word) => word.text), ['railway']);
  assert.ok(missed.score < 100 && missed.score >= BANDS.good, `score ${missed.score}`);

  const extra = scoreAttempt(phrase, 'where is the big railway station', 'en', { chrF });
  assert.deepEqual(extra.extra, ['big']);
  assert.ok(extra.words.every((word) => word.said));
  assert.ok(extra.score > missed.score, `${extra.score} > ${missed.score}`);
  assert.ok(extra.score < 100);
});

test('nothing heard is "silent"; unrelated speech is "again"', () => {
  assert.equal(scoreAttempt('Good morning', '', 'en').band, 'silent');
  assert.equal(scoreAttempt('Good morning', '   ', 'en').score, 0);
  const wrong = scoreAttempt('Good morning', 'thank you very much', 'en', { chrF });
  assert.equal(wrong.band, 'again');
  assert.equal(wrong.score, 0);
  assert.equal(scoreAttempt('', 'hello', 'en').band, 'silent');           // nothing to compare with
});

test('Devanagari: word order matters and a near spelling still counts', () => {
  const phrase = 'यहाँ से रेलवे स्टेशन कितनी दूर है?';
  const full = scoreAttempt(phrase, 'यहाँ से रेलवे स्टेशन कितनी दूर है', 'hi', { chrF });
  assert.equal(full.score, 100);
  // The recogniser writes यहां (anusvara) for यहाँ (chandrabindu): two graphemes, so it is a miss of that word only.
  const spelled = scoreAttempt(phrase, 'यहां से रेलवे स्टेशन कितनी दूर है', 'hi', { chrF });
  assert.equal(spelled.words.filter((word) => !word.said).length, 1);
  assert.ok(spelled.score >= BANDS.good, `score ${spelled.score}`);
  const half = scoreAttempt(phrase, 'रेलवे स्टेशन', 'hi', { chrF });
  assert.deepEqual(half.words.filter((word) => word.said).map((word) => word.text), ['रेलवे', 'स्टेशन']);
  assert.ok(half.score < BANDS.good);
});

test('Tamil and Arabic phrases align word by word', () => {
  const ta = scoreAttempt('இங்கிருந்து ரயில் நிலையம் எவ்வளவு தூரம்?', 'இங்கிருந்து ரயில் நிலையம் தூரம்', 'ta', { chrF });
  assert.deepEqual(ta.words.map((word) => word.said), [true, true, true, false, true]);
  const ar = scoreAttempt('كم تبعد محطة القطار من هنا؟', 'كم تبعد محطة القطار', 'ar', { chrF });
  assert.deepEqual(ar.words.map((word) => word.said), [true, true, true, true, false, false]);
  assert.ok(ar.score > 40 && ar.score < 90, `score ${ar.score}`);
});

test('Chinese without spaces: scored by character, shown by word', () => {
  const phrase = '请问，火车站离这里有多远？';
  const full = scoreAttempt(phrase, '请问火车站离这里有多远', 'zh-Hans', { chrF });
  assert.equal(full.score, 100);
  const part = scoreAttempt(phrase, '火车站有多远', 'zh-Hans', { chrF });
  assert.ok(part.score > 40 && part.score < 90, `score ${part.score}`);
  const saidText = part.words.filter((word) => word.said).map((word) => word.text).join('');
  assert.ok(saidText.includes('火车站'));
  assert.ok(!saidText.includes('请问'));
  // Every character of the phrase is still there when the runs are joined.
  assert.equal(phraseRuns(phrase, part.words).map((run) => run.text).join(''), phrase);
});

test('phraseRuns gives the phrase back exactly, with gaps between words', () => {
  const phrase = '  ¡Hola!  ¿Qué tal? ';
  const { words } = align(phrase, 'hola', 'es');
  const runs = phraseRuns(phrase, words);
  assert.equal(runs.map((run) => run.text).join(''), phrase);
  assert.deepEqual(runs.filter((run) => run.kind !== 'gap').map((run) => [run.text, run.kind]), [['Hola', 'said'], ['Qué', 'missed'], ['tal', 'missed']]);
});

test('bands', () => {
  assert.equal(band(100), 'great');
  assert.equal(band(90), 'great');
  assert.equal(band(89), 'good');
  assert.equal(band(70), 'good');
  assert.equal(band(69), 'close');
  assert.equal(band(40), 'close');
  assert.equal(band(39), 'again');
  assert.equal(band(0), 'again');
});

test('works without chrF (fallback similarity) and gives a comparable score', () => {
  const phrase = 'Where is the railway station?';
  const withChrF = scoreAttempt(phrase, 'where is the station', 'en', { chrF }).score;
  const without = scoreAttempt(phrase, 'where is the station', 'en').score;
  assert.ok(Math.abs(withChrF - without) <= 10, `${withChrF} vs ${without}`);
  assert.equal(scoreAttempt(phrase, 'Where is the railway station', 'en').score, 100);
});

test('simulateHeard: first try misses a word, second try is complete', () => {
  const phrase = 'नमस्ते! यहाँ से रेलवे स्टेशन कितनी दूर है?';
  const first = scoreAttempt(phrase, simulateHeard(phrase, 'hi', 1), 'hi', { chrF });
  const second = scoreAttempt(phrase, simulateHeard(phrase, 'hi', 2), 'hi', { chrF });
  assert.equal(first.words.filter((word) => !word.said).length, 1);
  assert.ok(first.score < second.score);
  assert.equal(second.score, 100);
  const zh = '请问火车站离这里有多远';
  assert.equal(scoreAttempt(zh, simulateHeard(zh, 'zh-Hans', 2), 'zh-Hans').score, 100);
});
