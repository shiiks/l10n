// Translation memory: normalisation, similarity, lookups, use counts, TMX 1.4b export and import.
//   node --test test/unit/tm.test.js
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { normalize, similarity, TranslationMemory, MemoryStorage } from '../../web/js/l10n/tm.js';

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

const START = Date.UTC(2027, 0, 2, 9, 30, 0);
const SECOND = 1000;

/** A clock that starts at START and moves one second forward every time it is read. */
function ticking(start = START) {
  let next = start;
  const now = () => {
    const current = next;
    next += SECOND;
    return current;
  };
  return now;
}

/** A memory over its own MemoryStorage with a ticking clock. */
function newMemory(options = {}) {
  const storage = new MemoryStorage();
  const tm = new TranslationMemory(storage, { now: ticking(), ...options });
  return { tm, storage };
}

/** Everything in a storage, in key order. */
async function entriesOf(storage) {
  return (await storage.all()).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

const ZWNJ = '\u200C';
const ZWJ = '\u200D';
const ZWSP = '\u200B';
const RLM = '\u200F';
const LRM = '\u200E';

// ---------------------------------------------------------------------------------------------
// normalize
// ---------------------------------------------------------------------------------------------

describe('normalize', () => {
  test('Latin: case, whitespace and closing punctuation do not matter', () => {
    assert.equal(normalize('  Hello,   WORLD!!  '), 'hello, world');
    assert.equal(normalize('Hello, world.'), 'hello, world');
    assert.equal(normalize('hello,\tworld\n'), 'hello, world');
    assert.equal(normalize('Hello,\u00A0world…'), 'hello, world');
    assert.equal(normalize('Hello, world ?!'), 'hello, world');
    assert.equal(normalize('Comment ça va\u202F?'), 'comment ça va');   // French: narrow no-break space before «?»
  });

  test('punctuation inside the sentence stays', () => {
    assert.equal(normalize('3.5 km.'), '3.5 km');
    assert.equal(normalize('Wait... what?'), 'wait... what');
    assert.equal(normalize('e.g. this'), 'e.g. this');
    assert.equal(normalize('Is it 5:30? No.'), 'is it 5:30? no');
    assert.equal(normalize('a; b;'), 'a; b;');
  });

  test('composed and decomposed spellings are one (NFC)', () => {
    assert.equal(normalize('Cafe\u0301'), normalize('CAFÉ'));
    assert.equal(normalize('Cafe\u0301'), 'caf\u00E9');
    assert.equal(normalize('\u0915\u093C'), normalize('\u0958'));   // क + nukta and the precomposed क़
    assert.equal(normalize('한글'), normalize('한글'.normalize('NFD')));
  });

  test('case folding is full and independent of any locale', () => {
    assert.equal(normalize('STRASSE'), normalize('Straße'));
    assert.equal(normalize('ΟΔΟΣ'), normalize('οδος'));       // final sigma
    assert.equal(normalize('ПРИВЕТ'), 'привет');
    assert.equal(normalize('İSTANBUL'), normalize('istanbul'));
    assert.notEqual(normalize('ısı'), normalize('isi'));        // the Turkic dotless ı is its own letter
    assert.equal(normalize('ǅ'), normalize('ǆ'));               // titlecase digraph
  });

  test('Devanagari: danda, double danda and question mark close a sentence', () => {
    assert.equal(normalize('आप कैसे हैं।'), 'आप कैसे हैं');
    assert.equal(normalize('आप  कैसे हैं ।'), 'आप कैसे हैं');
    assert.equal(normalize('श्लोक समाप्त ॥'), 'श्लोक समाप्त');
    assert.equal(normalize('आप कैसे हैं?'), 'आप कैसे हैं');
    assert.equal(normalize('नहीं। हाँ।'), 'नहीं। हाँ');           // only the closing danda goes
  });

  test('other Indic scripts keep their letters and lose their closing mark', () => {
    assert.equal(normalize('আপনি কেমন আছেন?'), 'আপনি কেমন আছেন');
    assert.equal(normalize('আমি ভালো আছি।'), 'আমি ভালো আছি');
    assert.equal(normalize('நீங்கள் எப்படி இருக்கிறீர்கள்?'), 'நீங்கள் எப்படி இருக்கிறீர்கள்');
    assert.equal(normalize('ਤੁਸੀਂ ਕਿਵੇਂ ਹੋ।'), 'ਤੁਸੀਂ ਕਿਵੇਂ ਹੋ');
  });

  test('Arabic script: Arabic question mark, Urdu full stop, directional marks', () => {
    assert.equal(normalize('كيف حالك؟'), 'كيف حالك');
    assert.equal(normalize('مرحبا!'), 'مرحبا');
    assert.equal(normalize('آپ کیسے ہیں۔'), 'آپ کیسے ہیں');
    assert.equal(normalize(`${RLM}كيف حالك؟${RLM}`), 'كيف حالك');
    assert.equal(normalize('أين  المحطة ؟'), 'أين المحطة');
    assert.equal(normalize(`${RLM}שלום${RLM}!`), 'שלום');
    assert.equal(normalize(`iPhone${LRM} جديد.`), 'iphone جديد');
  });

  test('CJK: fullwidth and ideographic punctuation and the ideographic space', () => {
    assert.equal(normalize('你好吗？'), '你好吗');
    assert.equal(normalize('こんにちは。'), 'こんにちは');
    assert.equal(normalize('すごい！'), 'すごい');
    assert.equal(normalize('然后……'), '然后');
    assert.equal(normalize('你好　世界'), '你好 世界');
    assert.equal(normalize('今天，天气很好。'), '今天，天气很好');   // the comma inside stays
    assert.equal(normalize('안녕하세요?'), '안녕하세요');
  });

  test('closing marks of further scripts', () => {
    assert.equal(normalize('ជំរាបសួរ។'), 'ជំរាបសួរ');       // Khmer khan
    assert.equal(normalize('ሰላም።'), 'ሰላም');                 // Ethiopic full stop
    assert.equal(normalize('བཀྲ་ཤིས།'), 'བཀྲ་ཤིས');         // Tibetan shad
    assert.equal(normalize('Τι κάνεις;'), normalize('τι κάνεις'));   // Greek question mark
    assert.equal(normalize('Τι κάνεις\u037E'), normalize('τι κάνεις'));
    assert.equal(normalize('Ναι; Όχι.'), 'ναι; όχι');
  });

  test('the marks Spanish opens a sentence with are dropped', () => {
    assert.equal(normalize('¿Cómo estás?'), 'cómo estás');
    assert.equal(normalize('¡Hola!'), normalize('hola'));
    assert.equal(normalize('Hola, ¿qué tal?'), 'hola, ¿qué tal');   // only at the start
  });

  test('invisible characters are removed', () => {
    assert.equal(normalize(`ไป${ZWSP}ไหน`), 'ไปไหน');
    assert.equal(normalize('\uFEFFhello'), 'hello');
    assert.equal(normalize('co\u00ADoperate'), 'cooperate');
    assert.equal(normalize('word\u2060joiner'), 'wordjoiner');
    assert.equal(normalize(`Auf${ZWNJ}lage`), 'auflage');           // a joiner means nothing in Latin script
    assert.equal(normalize(`中${ZWJ}文`), '中文');
  });

  test('joiners stay inside Arabic-script and Indic words, where they are spelling', () => {
    const persian = `می${ZWNJ}خواهم`;
    assert.equal(normalize(persian), persian);
    assert.notEqual(normalize(persian), normalize('میخواهم'));
    const devanagari = `क्${ZWJ}ष`;
    assert.equal(normalize(devanagari), devanagari);
    const bengali = `র${ZWJ}্যাব কোথায়`.normalize('NFC');
    assert.equal(normalize(bengali), bengali);
    const sinhala = `ශ්${ZWJ}රී ලංකා`;
    assert.equal(normalize(sinhala), sinhala);
    const malayalam = `അവന്${ZWJ}`;                                  // a joiner at the end of a word joins nothing
    assert.equal(normalize(malayalam), 'അവന്');
  });

  test('joiners at the edge of a word, or doubled, are noise even there', () => {
    assert.equal(normalize(`می${ZWNJ} خواهم`), 'می خواهم');
    assert.equal(normalize(`${ZWNJ}سلام`), 'سلام');
    assert.equal(normalize(`می${ZWNJ}${ZWNJ}خواهم`), `می${ZWNJ}خواهم`);
    assert.equal(normalize(`हिन्दी${ZWJ} abc`), 'हिन्दी abc');
    assert.equal(normalize(`क${ZWNJ}a`), 'कa');                     // between two scripts
  });

  test('text without words normalises to the empty string', () => {
    for (const text of ['', '   ', '?', '...', '！？', '।', '¿?', `${ZWSP}${RLM}`, null, undefined]) {
      assert.equal(normalize(text), '', JSON.stringify(text));
    }
  });

  test('non-strings are read as their text', () => {
    assert.equal(normalize(42), '42');
    assert.equal(normalize(true), 'true');
  });

  test('normalising twice changes nothing more', () => {
    const samples = [
      '  Hello,   WORLD!!  ', 'STRASSE', 'İSTANBUL', 'ΟΔΟΣ;', 'आप कैसे हैं।', 'كيف حالك؟', `می${ZWNJ}خواهم.`,
      '你好吗？', '¿Cómo estás?', 'He said "go."', 'wait... what?', '𝒜 + 😀!', 'a . b . .',
    ];
    for (const text of samples) {
      const once = normalize(text);
      assert.equal(normalize(once), once, JSON.stringify(text));
      assert.equal(once, once.normalize('NFC'), JSON.stringify(text));
    }
  });
});

// ---------------------------------------------------------------------------------------------
// similarity
// ---------------------------------------------------------------------------------------------

describe('similarity', () => {
  test('is 1 for sentences that normalise to the same text', () => {
    assert.equal(similarity('Hello world.', 'hello   WORLD'), 1);
    assert.equal(similarity('आप कैसे हैं।', 'आप कैसे हैं'), 1);
    assert.equal(similarity('كيف حالك؟', 'كيف  حالك'), 1);
    assert.equal(similarity('你好吗？', '你好吗'), 1);
  });

  test('is 0 for sentences with no character trigram in common', () => {
    assert.equal(similarity('abc', 'xyz'), 0);
    assert.equal(similarity('hello', 'नमस्ते'), 0);
    assert.equal(similarity('你好', 'مرحبا'), 0);
  });

  test('very short strings: equal is 1, different is 0, a shared start is in between', () => {
    assert.equal(similarity('a', 'a'), 1);
    assert.equal(similarity('a', 'b'), 0);
    assert.equal(similarity('好', '好'), 1);
    assert.equal(similarity('好', '坏'), 0);
    assert.equal(similarity('', ''), 1);
    assert.equal(similarity('', 'a'), 0);
    assert.equal(similarity('?', 'a'), 0);
    const shared = similarity('ab', 'ac');
    assert.ok(shared > 0 && shared < 1, String(shared));
    assert.ok(similarity('ab', 'ab') > similarity('ab', 'ac'));
  });

  test('is symmetric and stays within 0..1', () => {
    const samples = ['', 'a', 'ab', 'Hello world', 'hello there world', 'आप कैसे हैं', 'आप कहाँ हैं', 'كيف حالك', '今天天气很好', 'ไปไหนมา', '😀😀😀'];
    for (const a of samples) {
      for (const b of samples) {
        const score = similarity(a, b);
        assert.ok(score >= 0 && score <= 1, `${a} / ${b}: ${score}`);
        assert.equal(score, similarity(b, a), `${a} / ${b}`);
        if (a !== b) assert.ok(score < 1, `${a} / ${b}: ${score}`);
      }
    }
  });

  test('a repeated trigram counts as often as it occurs', () => {
    assert.ok(similarity('aaaa', 'aaaaaaaa') < 1);
    assert.equal(similarity('aaaaaaaa', 'aaab'), 0.375);   // 3 shared of 10 + 6 trigrams: «aaa» is shared once, not six times
    assert.equal(similarity('aaab', 'aaaaaaaa'), 0.375);
    assert.ok(similarity('no no no', 'no') < similarity('no no no', 'no no'));
  });

  test('the nearer sentence scores higher', () => {
    const base = 'The meeting starts at five in the evening';
    const near = similarity(base, 'The meeting starts at six in the evening');
    const far = similarity(base, 'The train leaves at six in the morning');
    assert.ok(near > 0.85, String(near));
    assert.ok(far < near && far < 0.6, String(far));
  });

  test('scripts written without spaces are compared character by character', () => {
    const chinese = similarity('今天天气很好', '今天天气不好');
    assert.ok(chinese > 0.5 && chinese < 1, String(chinese));
    const japanese = similarity('駅はどこですか', '駅はどこにありますか');
    assert.ok(japanese > 0.4 && japanese < 1, String(japanese));
    const thai = similarity('ห้องน้ำอยู่ที่ไหน', 'ห้องน้ำอยู่ตรงไหน');
    assert.ok(thai > 0.6 && thai < 1, String(thai));
    assert.ok(similarity('今天天气很好', '今天天气不好') > similarity('今天天气很好', '明天我们去北京'));
  });

  test('right-to-left and Indic sentences that differ in one word are close, not equal', () => {
    const arabic = similarity('الاجتماع يبدأ في الساعة الخامسة مساء', 'الاجتماع يبدأ في الساعة السادسة مساء');
    assert.ok(arabic > 0.8 && arabic < 1, String(arabic));
    const hindi = similarity('बैठक शाम पाँच बजे शुरू होगी', 'बैठक शाम छह बजे शुरू होगी');
    assert.ok(hindi > 0.7 && hindi < 1, String(hindi));
    const hebrew = similarity('איפה תחנת הרכבת', 'איפה תחנת האוטובוס');
    assert.ok(hebrew > 0.5 && hebrew < 1, String(hebrew));
  });

  test('characters outside the BMP are whole characters', () => {
    assert.equal(similarity('𠮷', '𠮸'), 0);                 // they share a high surrogate, and nothing else
    const mixed = similarity('𠮷野家', '吉野家');
    assert.ok(mixed > 0 && mixed < 1, String(mixed));
    assert.equal(similarity('😀 ok', '😀 OK!'), 1);
  });
});

// ---------------------------------------------------------------------------------------------
// store and exact lookup
// ---------------------------------------------------------------------------------------------

describe('TranslationMemory: store and exact lookup', () => {
  test('refuses a storage that lacks part of the interface', () => {
    assert.throws(() => new TranslationMemory(null), TypeError);
    assert.throws(() => new TranslationMemory({ get() {}, put() {} }), TypeError);
    assert.doesNotThrow(() => new TranslationMemory(new MemoryStorage()));
  });

  test('store() writes one entry under src|tgt|normalized text', async () => {
    const { tm, storage } = newMemory();
    const entry = await tm.store('en', 'hi', 'Thank you very much.', 'बहुत बहुत धन्यवाद।', { engine: 'google' });
    assert.deepEqual(entry, {
      key: 'en|hi|thank you very much',
      pair: 'en|hi',
      source: 'Thank you very much.',
      target: 'बहुत बहुत धन्यवाद।',
      engine: 'google',
      uses: 1,
      createdAt: START,
      updatedAt: START,
    });
    assert.deepEqual(await storage.all(), [entry]);
    assert.deepEqual(await storage.get('en|hi|thank you very much'), entry);
  });

  test('an exact hit does not depend on case, spacing, invisible characters or closing punctuation', async () => {
    const { tm } = newMemory();
    await tm.store('en', 'hi', 'Thank you very much.', 'बहुत बहुत धन्यवाद।', { engine: 'google' });
    for (const text of ['Thank you very much.', 'thank you   very much', 'THANK YOU VERY MUCH!', ' Thank you\u00A0very much… ', `Thank${ZWSP} you very much`]) {
      const hit = await tm.lookup('en', 'hi', text);
      assert.equal(hit?.kind, 'exact', text);
      assert.equal(hit.score, 1, text);
      assert.equal(hit.target, 'बहुत बहुत धन्यवाद।', text);
      assert.equal(hit.entry.source, 'Thank you very much.', text);
    }
  });

  test('exact hits in Devanagari, Arabic script and CJK', async () => {
    const { tm } = newMemory();
    await tm.store('hi', 'en', 'मुझे पानी चाहिए।', 'I need water.');
    await tm.store('ar', 'en', 'أين المحطة.', 'Where the station is.');
    await tm.store('ur', 'en', 'آپ کا شکریہ۔', 'Thank you.');
    await tm.store('zh-Hans', 'en', '今天天气很好。', 'The weather is nice today.');
    assert.equal((await tm.lookup('hi', 'en', 'मुझे  पानी चाहिए'))?.target, 'I need water.');
    assert.equal((await tm.lookup('ar', 'en', `${RLM}أين المحطة`))?.target, 'Where the station is.');
    assert.equal((await tm.lookup('ur', 'en', 'آپ کا شکریہ'))?.target, 'Thank you.');
    assert.equal((await tm.lookup('zh-Hans', 'en', '今天天气很好！'))?.target, 'The weather is nice today.');
  });

  test('a sentence that was never stored is a miss, and so is a near one unless fuzzy is asked for', async () => {
    const { tm } = newMemory();
    await tm.store('en', 'hi', 'Please sign the delivery form at the front desk', 'कृपया फ्रंट डेस्क पर डिलीवरी फ़ॉर्म पर हस्ताक्षर करें');
    assert.equal(await tm.lookup('en', 'hi', 'Where is the station'), null);
    assert.equal(await tm.lookup('en', 'hi', 'Please sign the delivery forms at the front desk'), null);
    assert.equal(await tm.lookup('en', 'hi', 'Please sign the delivery forms at the front desk', { fuzzy: false }), null);
  });

  test('language pairs are separate memories', async () => {
    const { tm } = newMemory();
    await tm.store('en', 'hi', 'Good morning', 'सुप्रभात');
    await tm.store('en', 'ur', 'Good morning', 'صبح بخیر');
    assert.equal((await tm.lookup('en', 'hi', 'good morning'))?.target, 'सुप्रभात');
    assert.equal((await tm.lookup('en', 'ur', 'good morning'))?.target, 'صبح بخیر');
    assert.equal(await tm.lookup('en', 'ar', 'Good morning'), null);
    assert.equal(await tm.lookup('hi', 'en', 'Good morning'), null);
    assert.equal(await tm.lookup('en', 'ar', 'Good morning', { fuzzy: true, min: 0.1 }), null);
    assert.equal(await tm.lookup('hi', 'en', 'Good morning', { fuzzy: true, min: 0.1 }), null);
  });

  test('storing again counts a use, keeps the latest target and the first creation time', async () => {
    const { tm, storage } = newMemory();
    await tm.store('en', 'hi', 'Good morning', 'शुभ प्रभात', { engine: 'google' });
    await tm.store('en', 'hi', 'good morning!', 'सुप्रभात', { engine: 'gemini' });
    const third = await tm.store('en', 'hi', 'GOOD MORNING', 'सुप्रभात');
    assert.equal(third.uses, 3);
    assert.equal(third.target, 'सुप्रभात');
    assert.equal(third.source, 'GOOD MORNING');
    assert.equal(third.engine, 'gemini');               // no engine given: the known one stays
    assert.equal(third.createdAt, START);
    assert.equal(third.updatedAt, START + 2 * SECOND);
    assert.equal((await storage.all()).length, 1);
    assert.equal((await tm.lookup('en', 'hi', 'Good morning')).target, 'सुप्रभात');
  });

  test('looking up does not count as a use', async () => {
    const { tm, storage } = newMemory();
    await tm.store('en', 'hi', 'Good morning', 'सुप्रभात');
    const before = await storage.all();
    await tm.lookup('en', 'hi', 'Good morning');
    await tm.lookup('en', 'hi', 'Good mornings', { fuzzy: true });
    assert.deepEqual(await storage.all(), before);
  });

  test('stores that overlap lose no use', async () => {
    const { tm } = newMemory();
    await Promise.all(Array.from({ length: 25 }, () => tm.store('en', 'hi', 'Good morning', 'सुप्रभात')));
    assert.equal((await tm.lookup('en', 'hi', 'Good morning')).entry.uses, 25);
  });

  test('an entry without an engine records null', async () => {
    const { tm } = newMemory();
    assert.equal((await tm.store('en', 'hi', 'Good night', 'शुभ रात्रि')).engine, null);
  });

  test('nothing is stored for an empty sentence, an empty translation or an unusable language code', async () => {
    const { tm, storage } = newMemory();
    assert.equal(await tm.store('en', 'hi', '   ', 'कुछ'), null);
    assert.equal(await tm.store('en', 'hi', '?!', 'कुछ'), null);
    assert.equal(await tm.store('en', 'hi', 'Hello', ''), null);
    assert.equal(await tm.store('en', 'hi', 'Hello', '   '), null);
    assert.equal(await tm.store('en', 'hi', 'Hello', undefined), null);
    assert.equal(await tm.store('', 'hi', 'Hello', 'नमस्ते'), null);
    assert.equal(await tm.store('en', 'h|i', 'Hello', 'नमस्ते'), null);
    assert.equal(await tm.store(undefined, 'hi', 'Hello', 'नमस्ते'), null);
    assert.deepEqual(await storage.all(), []);
    assert.equal(await tm.lookup('en', 'hi', ''), null);
    assert.equal(await tm.lookup('en', 'hi', '...', { fuzzy: true, min: 0 }), null);
    assert.equal(await tm.lookup(null, 'hi', 'Hello'), null);
  });

  test('the clock defaults to Date.now', async () => {
    const tm = new TranslationMemory(new MemoryStorage());
    const before = Date.now();
    const entry = await tm.store('en', 'hi', 'Hello', 'नमस्ते');
    assert.ok(entry.createdAt >= before && entry.createdAt <= Date.now());
    assert.equal(entry.updatedAt, entry.createdAt);
  });

  test('records in storage that are not entries are ignored', async () => {
    const { tm, storage } = newMemory();
    await storage.put('en|hi|broken', { key: 'en|hi|broken', pair: 'en|hi', source: 'broken' });
    await storage.put('junk', 'not an entry');
    await tm.store('en', 'hi', 'Hello', 'नमस्ते');
    assert.equal(await tm.lookup('en', 'hi', 'broken'), null);
    assert.equal(await tm.lookup('en', 'hi', 'brokem', { fuzzy: true, min: 0.3 }), null);
    assert.deepEqual(await tm.stats(), { entries: 1, pairs: { 'en|hi': 1 }, uses: 1 });
    assert.equal((await tm.exportTmx()).match(/<tu\b/g).length, 1);
  });
});

// ---------------------------------------------------------------------------------------------
// questions and statements
// ---------------------------------------------------------------------------------------------

describe('TranslationMemory: questions and statements', () => {
  test('a question and a statement made of the same words keep separate translations', async () => {
    const { tm, storage } = newMemory();
    await tm.store('hi', 'en', 'ठीक है?', 'Is that okay?');
    await tm.store('hi', 'en', 'ठीक है।', 'That is fine.');
    assert.equal((await tm.lookup('hi', 'en', 'ठीक है?')).target, 'Is that okay?');
    assert.equal((await tm.lookup('hi', 'en', 'ठीक  है ।')).target, 'That is fine.');
    assert.deepEqual((await entriesOf(storage)).map((entry) => entry.key), ['hi|en|ठीक है', 'hi|en|ठीक है?']);
  });

  test('question marks of every script ask the same question', async () => {
    const { tm } = newMemory();
    await tm.store('ar', 'en', 'هل أنت بخير؟', 'Are you okay?');
    await tm.store('zh-Hans', 'en', '你好吗？', 'How are you?');
    await tm.store('el', 'en', 'Τι κάνεις;', 'How are you?');
    assert.equal((await tm.lookup('ar', 'en', 'هل أنت بخير?'))?.kind, 'exact');
    assert.equal((await tm.lookup('zh-Hans', 'en', '你好吗?'))?.kind, 'exact');
    assert.equal((await tm.lookup('el', 'en', 'τι κάνεις?'))?.kind, 'exact');
    assert.equal(await tm.lookup('ar', 'en', 'هل أنت بخير.'), null);
    assert.equal(await tm.lookup('zh-Hans', 'en', '你好吗。'), null);
  });

  test('a statement is not an exact hit for the question, and the other way round', async () => {
    const { tm } = newMemory();
    await tm.store('en', 'hi', 'You are coming?', 'आप आ रहे हैं?');
    assert.equal(await tm.lookup('en', 'hi', 'You are coming.'), null);
    const other = newMemory().tm;
    await other.store('en', 'hi', 'You are coming.', 'आप आ रहे हैं।');
    assert.equal(await other.lookup('en', 'hi', 'You are coming?'), null);
  });

  test('a fuzzy lookup may offer the one for the other, but never as the same sentence', async () => {
    const { tm } = newMemory();
    await tm.store('en', 'hi', 'You are coming?', 'आप आ रहे हैं?');
    const hit = await tm.lookup('en', 'hi', 'You are coming.', { fuzzy: true });
    assert.equal(hit.kind, 'fuzzy');
    assert.ok(hit.score < 1 && hit.score >= 0.85, String(hit.score));
  });

  test('a sentence without closing punctuation takes the question\'s translation when it has none of its own', async () => {
    const { tm, storage } = newMemory();
    await tm.store('en', 'hi', 'How are you?', 'आप कैसे हैं?', { engine: 'google' });
    const hit = await tm.lookup('en', 'hi', 'how are you');       // speech recognisers rarely punctuate
    assert.equal(hit.kind, 'exact');
    assert.equal(hit.target, 'आप कैसे हैं?');

    // used with that translation, it is the question's entry that is used again
    const used = await tm.store('en', 'hi', 'how are you', 'आप कैसे हैं?');
    assert.equal(used.key, 'en|hi|how are you?');
    assert.equal(used.uses, 2);
    assert.equal((await storage.all()).length, 1);

    // given a translation of its own, it is its own entry from then on
    await tm.store('en', 'hi', 'how are you', 'तुम कैसे हो');
    assert.equal((await tm.lookup('en', 'hi', 'How are you')).target, 'तुम कैसे हो');
    assert.equal((await tm.lookup('en', 'hi', 'How are you?')).target, 'आप कैसे हैं?');
    assert.equal((await storage.all()).length, 2);
  });

  test('a question does not take the translation of an unpunctuated sentence', async () => {
    const { tm } = newMemory();
    await tm.store('en', 'hi', 'you are coming', 'आप आ रहे हैं');
    assert.equal(await tm.lookup('en', 'hi', 'You are coming?'), null);
    assert.equal((await tm.lookup('en', 'hi', 'You are coming.')).target, 'आप आ रहे हैं');
  });
});

// ---------------------------------------------------------------------------------------------
// fuzzy lookup
// ---------------------------------------------------------------------------------------------

describe('TranslationMemory: fuzzy lookup', () => {
  const FIVE = 'The meeting starts at five in the evening';
  const SIX = 'The meeting starts at six in the evening';

  test('finds the closest sentence of the pair and reports how close it is', async () => {
    const { tm } = newMemory();
    await tm.store('en', 'hi', FIVE, 'बैठक शाम पाँच बजे शुरू होती है', { engine: 'google' });
    await tm.store('en', 'hi', 'The train leaves at six in the morning', 'ट्रेन सुबह छह बजे निकलती है');
    const hit = await tm.lookup('en', 'hi', SIX, { fuzzy: true });
    assert.equal(hit.kind, 'fuzzy');
    assert.equal(hit.target, 'बैठक शाम पाँच बजे शुरू होती है');
    assert.equal(hit.entry.source, FIVE);
    assert.equal(hit.score, similarity(FIVE, SIX));
    assert.ok(hit.score >= 0.85 && hit.score < 1);
  });

  test('an exact hit wins over any fuzzy one', async () => {
    const { tm } = newMemory();
    await tm.store('en', 'hi', FIVE, 'पाँच');
    await tm.store('en', 'hi', SIX, 'छह');
    const hit = await tm.lookup('en', 'hi', `${SIX}.`, { fuzzy: true });
    assert.deepEqual([hit.kind, hit.score, hit.target], ['exact', 1, 'छह']);
  });

  test('of several candidates the most similar is chosen, whatever the order they were stored in', async () => {
    const query = 'Please sign the delivery form at the front desk today';
    const candidates = [
      'Please sign the delivery form at the back desk today',
      'Please sign the delivery form at the front desk today, sir',
      'Please sign the delivery forms at the front desk today',
    ];
    const best = candidates.reduce((a, b) => (similarity(query, a) >= similarity(query, b) ? a : b));
    for (const order of [candidates, [...candidates].reverse()]) {
      const { tm } = newMemory();
      for (const text of order) await tm.store('en', 'hi', text, `अनुवाद: ${text}`);
      const hit = await tm.lookup('en', 'hi', query, { fuzzy: true, min: 0.5 });
      assert.equal(hit.entry.source, best);
      assert.equal(hit.score, similarity(query, best));
    }
  });

  test('of equally similar candidates the most recently used is chosen', async () => {
    const query = 'Turn left at the rank';
    assert.equal(similarity(query, 'Turn left at the bank'), similarity(query, 'Turn left at the tank'));
    const { tm } = newMemory();
    await tm.store('en', 'hi', 'Turn left at the bank', 'बैंक');
    await tm.store('en', 'hi', 'Turn left at the tank', 'टंकी');
    assert.equal((await tm.lookup('en', 'hi', query, { fuzzy: true })).target, 'टंकी');
    await tm.store('en', 'hi', 'Turn left at the bank', 'बैंक');
    assert.equal((await tm.lookup('en', 'hi', query, { fuzzy: true })).target, 'बैंक');
  });

  test('the default threshold is 0.85', async () => {
    const stored = 'बैठक शाम पाँच बजे शुरू होगी';
    const asked = 'बैठक शाम छह बजे शुरू होगी';
    const score = similarity(stored, asked);
    assert.ok(score > 0.8 && score < 0.85, `test sentences must sit just under the default: ${score}`);
    const { tm } = newMemory();
    await tm.store('hi', 'en', stored, 'The meeting will start at five in the evening');
    assert.equal(await tm.lookup('hi', 'en', asked, { fuzzy: true }), null);
    assert.equal(await tm.lookup('hi', 'en', asked, { fuzzy: true, min: undefined }), null);
    const hit = await tm.lookup('hi', 'en', asked, { fuzzy: true, min: 0.8 });
    assert.equal(hit.kind, 'fuzzy');
    assert.equal(hit.score, score);
    assert.equal(hit.target, 'The meeting will start at five in the evening');
  });

  test('min is inclusive: a match scoring exactly min is a hit, one just under is not', async () => {
    const { tm } = newMemory();
    await tm.store('en', 'hi', FIVE, 'पाँच');
    const score = similarity(FIVE, SIX);
    assert.equal((await tm.lookup('en', 'hi', SIX, { fuzzy: true, min: score }))?.score, score);
    assert.equal(await tm.lookup('en', 'hi', SIX, { fuzzy: true, min: score + 0.001 }), null);
    assert.equal(await tm.lookup('en', 'hi', SIX, { fuzzy: true, min: 1 }), null);
  });

  test('fuzzy matching works for right-to-left and unsegmented scripts', async () => {
    const { tm } = newMemory();
    await tm.store('ar', 'en', 'الاجتماع يبدأ في الساعة الخامسة مساء', 'The meeting starts at five in the evening');
    await tm.store('zh-Hans', 'en', '请在前台签署这份送货单', 'Please sign this delivery note at the front desk');
    await tm.store('th', 'en', 'ห้องน้ำอยู่ที่ไหนครับ', 'Where is the restroom?');
    const arabic = await tm.lookup('ar', 'en', 'الاجتماع يبدأ في الساعة السادسة مساء؟', { fuzzy: true });
    assert.equal(arabic?.kind, 'fuzzy');
    assert.equal(arabic.target, 'The meeting starts at five in the evening');
    const chinese = await tm.lookup('zh-Hans', 'en', '请在前台签署这张送货单。', { fuzzy: true, min: 0.7 });
    assert.equal(chinese?.target, 'Please sign this delivery note at the front desk');
    const thai = await tm.lookup('th', 'en', 'ห้องน้ำอยู่ตรงไหนครับ', { fuzzy: true, min: 0.6 });
    assert.equal(thai?.target, 'Where is the restroom?');
  });

  test('a fuzzy hit never crosses into another language pair', async () => {
    const { tm } = newMemory();
    await tm.store('en', 'ur', FIVE, 'میٹنگ شام پانچ بجے شروع ہوتی ہے');
    assert.equal(await tm.lookup('en', 'hi', SIX, { fuzzy: true }), null);
    assert.equal((await tm.lookup('en', 'ur', SIX, { fuzzy: true }))?.kind, 'fuzzy');
  });

  test('a memory opened over existing storage finds what an earlier one stored', async () => {
    const { tm, storage } = newMemory();
    await tm.store('en', 'hi', FIVE, 'पाँच');
    const reopened = new TranslationMemory(storage, { now: ticking(START + 60 * SECOND) });
    assert.equal((await reopened.lookup('en', 'hi', SIX, { fuzzy: true }))?.target, 'पाँच');
    await reopened.store('en', 'hi', 'Where is the railway station', 'रेलवे स्टेशन कहाँ है');
    assert.equal((await reopened.lookup('en', 'hi', 'Where is the railway stations', { fuzzy: true }))?.target, 'रेलवे स्टेशन कहाँ है');
  });

  test('an entry deleted from storage is no longer offered', async () => {
    const { tm, storage } = newMemory();
    const entry = await tm.store('en', 'hi', FIVE, 'पाँच');
    assert.equal((await tm.lookup('en', 'hi', SIX, { fuzzy: true }))?.target, 'पाँच');
    await storage.delete(entry.key);
    assert.equal(await tm.lookup('en', 'hi', SIX, { fuzzy: true }), null);
    assert.equal(await tm.lookup('en', 'hi', FIVE), null);
  });

  test('only the 5000 most recently used entries of the pair are scanned', async () => {
    const old = 'Please sign the delivery form at the front desk';
    const near = 'Please sign the delivery forms at the front desk';
    const { tm, storage } = newMemory();
    await tm.store('en', 'hi', old, 'पुराना');
    await tm.store('en', 'ur', old, 'پرانا');                       // another pair: its own 5000
    for (let i = 0; i < 4999; i += 1) await tm.store('en', 'hi', `filler number ${i} xyz`, `भराव ${i}`);
    assert.equal((await tm.lookup('en', 'hi', near, { fuzzy: true }))?.target, 'पुराना', 'the 5000th most recent is still scanned');

    await tm.store('en', 'hi', 'one filler more xyz', 'एक और');
    assert.equal(await tm.lookup('en', 'hi', near, { fuzzy: true }), null, 'the 5001st is not');
    assert.equal((await tm.lookup('en', 'hi', old))?.kind, 'exact', 'exact lookups have no such limit');
    assert.equal((await tm.lookup('en', 'ur', near, { fuzzy: true }))?.target, 'پرانا');

    const reopened = new TranslationMemory(storage, { now: ticking(START + 86400 * SECOND) });
    assert.equal(await reopened.lookup('en', 'hi', near, { fuzzy: true }), null, 'the same after reopening');

    await reopened.store('en', 'hi', old, 'पुराना');                 // used again: most recent now
    assert.equal((await reopened.lookup('en', 'hi', near, { fuzzy: true }))?.target, 'पुराना');
    const again = new TranslationMemory(storage, { now: ticking(START + 2 * 86400 * SECOND) });
    assert.equal((await again.lookup('en', 'hi', near, { fuzzy: true }))?.target, 'पुराना');
  });
});

// ---------------------------------------------------------------------------------------------
// stats and clear
// ---------------------------------------------------------------------------------------------

describe('TranslationMemory: stats and clear', () => {
  test('an empty memory', async () => {
    const { tm } = newMemory();
    assert.deepEqual(await tm.stats(), { entries: 0, pairs: {}, uses: 0 });
  });

  test('counts entries, entries per pair and uses', async () => {
    const { tm } = newMemory();
    await tm.store('en', 'hi', 'Good morning', 'सुप्रभात');
    await tm.store('en', 'hi', 'Good morning.', 'सुप्रभात');
    await tm.store('en', 'hi', 'Good night', 'शुभ रात्रि');
    await tm.store('hi', 'en', 'धन्यवाद', 'Thank you');
    await tm.store('en', 'ar', 'Good morning', 'صباح الخير');
    await tm.store('en', 'ar', 'Good morning', 'صباح الخير');
    await tm.store('en', 'ar', 'Good morning', 'صباح الخير');
    assert.deepEqual(await tm.stats(), { entries: 4, pairs: { 'en|ar': 1, 'en|hi': 2, 'hi|en': 1 }, uses: 7 });
  });

  test('clear() forgets everything, for exact and fuzzy lookups alike', async () => {
    const { tm, storage } = newMemory();
    await tm.store('en', 'hi', 'The meeting starts at five in the evening', 'पाँच');
    assert.ok(await tm.lookup('en', 'hi', 'The meeting starts at six in the evening', { fuzzy: true }));
    await tm.clear();
    assert.deepEqual(await storage.all(), []);
    assert.deepEqual(await tm.stats(), { entries: 0, pairs: {}, uses: 0 });
    assert.equal(await tm.lookup('en', 'hi', 'The meeting starts at five in the evening'), null);
    assert.equal(await tm.lookup('en', 'hi', 'The meeting starts at six in the evening', { fuzzy: true }), null);
    const entry = await tm.store('en', 'hi', 'The meeting starts at five in the evening', 'पाँच');
    assert.equal(entry.uses, 1);
  });
});

// ---------------------------------------------------------------------------------------------
// TMX export
// ---------------------------------------------------------------------------------------------

/** The attributes of the first start tag with this name in a document, as written. */
function attributesOfTag(xml, name) {
  const tag = new RegExp(`<${name}\\b([^>]*)>`).exec(xml);
  assert.ok(tag, `no <${name}> in the document`);
  return Object.fromEntries(Array.from(tag[1].matchAll(/([\w:-]+)="([^"]*)"/g), ([, attr, value]) => [attr, value]));
}

describe('TranslationMemory: exportTmx', () => {
  test('an empty memory exports a complete, empty TMX 1.4 document', async () => {
    const { tm } = newMemory();
    const xml = await tm.exportTmx();
    assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<tmx version="1\.4">/);
    assert.match(xml, /<body>\s*<\/body>\s*<\/tmx>\s*$/);
    assert.doesNotMatch(xml, /<tu\b/);
  });

  test('the header names the tool and the format', async () => {
    const { tm } = newMemory();
    const header = attributesOfTag(await tm.exportTmx(), 'header');
    assert.equal(header.creationtool, 'l10n');
    assert.equal(header.segtype, 'sentence');
    assert.equal(header['o-tmf'], 'l10n');
    assert.equal(header.adminlang, 'en');
    assert.equal(header.srclang, '*all*');
    assert.equal(header.datatype, 'plaintext');
    assert.ok(header.creationtoolversion, 'creationtoolversion is required by the TMX DTD');
    assert.equal(header.creationdate, '20270102T093000Z');
  });

  test('every entry is one <tu> with its use count, dates and two language variants, source first', async () => {
    const { tm } = newMemory();
    await tm.store('en', 'hi', 'Good morning', 'सुप्रभात', { engine: 'google' });
    await tm.store('en', 'hi', 'Good morning', 'सुप्रभात', { engine: 'google' });
    await tm.store('ar', 'en', 'صباح الخير', 'Good morning');
    const xml = await tm.exportTmx();
    const units = xml.match(/<tu\b[\s\S]*?<\/tu>/g);
    assert.equal(units.length, 2);

    const english = units.find((unit) => unit.includes('सुप्रभात'));
    assert.deepEqual(attributesOfTag(english, 'tu'), {
      srclang: 'en', usagecount: '2', creationdate: '20270102T093000Z', changedate: '20270102T093001Z',
    });
    assert.deepEqual(
      Array.from(english.matchAll(/<tuv xml:lang="([^"]+)"><seg>([^<]*)<\/seg><\/tuv>/g), ([, lang, seg]) => [lang, seg]),
      [['en', 'Good morning'], ['hi', 'सुप्रभात']],
    );
    assert.match(english, /<prop type="x-l10n-engine">google<\/prop>/);

    const arabic = units.find((unit) => unit.includes('صباح الخير'));
    assert.equal(attributesOfTag(arabic, 'tu').usagecount, '1');
    assert.deepEqual(Array.from(arabic.matchAll(/<tuv xml:lang="([^"]+)">/g), ([, lang]) => lang), ['ar', 'en']);
    assert.doesNotMatch(arabic, /<prop/);
  });

  test('markup characters in sentences are escaped', async () => {
    const { tm } = newMemory();
    await tm.store('en', 'hi', 'Tom & Jerry say "1 < 2 > 0" — it\'s true', 'टॉम & जेरी कहते हैं "1 < 2 > 0"', { engine: 'a"b<c>&d' });
    const xml = await tm.exportTmx();
    assert.ok(xml.includes('<seg>Tom &amp; Jerry say &quot;1 &lt; 2 &gt; 0&quot; — it\'s true</seg>'));
    assert.ok(xml.includes('<seg>टॉम &amp; जेरी कहते हैं &quot;1 &lt; 2 &gt; 0&quot;</seg>'));
    assert.ok(xml.includes('<prop type="x-l10n-engine">a&quot;b&lt;c&gt;&amp;d</prop>'));
    assert.doesNotMatch(xml, /&(?!(?:amp|lt|gt|quot|#13);)/, 'no bare ampersand');
    for (const [, seg] of xml.matchAll(/<seg>([\s\S]*?)<\/seg>/g)) assert.doesNotMatch(seg, /[<>"]/);
  });

  test('characters XML cannot carry are left out of the document', async () => {
    const { tm } = newMemory();
    await tm.store('en', 'de', 'bell\u0007 and lone \uD83D surrogate', 'Glocke\u0000\uFFFF');
    const xml = await tm.exportTmx();
    assert.doesNotMatch(xml, /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/);
    assert.equal(xml, xml.toWellFormed());
    assert.ok(xml.includes('<seg>bell and lone  surrogate</seg>'));
    assert.ok(xml.includes('<seg>Glocke</seg>'));
  });

  test('the document does not depend on the order entries were stored in', async () => {
    const sentences = [['en', 'hi', 'One', 'एक'], ['en', 'ar', 'Two', 'اثنان'], ['hi', 'en', 'तीन', 'Three'], ['en', 'hi', 'Four', 'चार']];
    const forward = new TranslationMemory(new MemoryStorage(), { now: () => START });
    const backward = new TranslationMemory(new MemoryStorage(), { now: () => START });
    for (const sentence of sentences) await forward.store(...sentence);
    for (const sentence of [...sentences].reverse()) await backward.store(...sentence);
    assert.equal(await forward.exportTmx(), await backward.exportTmx());
  });
});

// ---------------------------------------------------------------------------------------------
// TMX round trip
// ---------------------------------------------------------------------------------------------

describe('TranslationMemory: TMX round trip', () => {
  const SENTENCES = [
    ['en', 'hi', 'Tom & Jerry: is 1 < 2 > 0?', 'टॉम & जेरी: क्या 1 < 2 > 0 है?', 'google'],
    ['en', 'fr', 'She said "yes" and \'no\'.', 'Elle a dit « oui » et "non".', 'gemini'],
    ['ar', 'en', 'مرحبا بكم في "المتجر" & <أهلا>', 'Welcome to the "store" & <hello>', 'gemini'],
    ['he', 'en', 'יש לי iPhone 15 & מטען', 'I have an iPhone 15 & a charger', undefined],
    ['ur', 'hi', 'آپ کیسے ہیں؟', 'आप कैसे हैं?', 'bhashini'],
    ['fa', 'en', `می${ZWNJ}خواهم بروم`, 'I want to go', 'google'],
    ['hi', 'en', 'मुझे ₹500 चाहिए।', 'I need ₹500.', 'bhashini'],
    ['bn', 'en', `র${ZWJ}্যাব কোথায়?`.normalize('NFC'), 'Where is RAB?', 'google'],
    ['ta', 'en', 'நன்றி, மீண்டும் வருக!', 'Thank you, come again!', undefined],
    ['zh-Hans', 'pt-BR', '今天天气很好。', 'O tempo está ótimo hoje.', 'google'],
    ['en', 'ja', 'Party 🎉 at 𠮷野家', '𠮷野家でパーティー 🎉', 'gemini'],
    ['en', 'de', 'line one\nline two', 'Zeile eins\nZeile zwei', undefined],
    ['en', 'es', 'CDATA ends with ]]> and &amp; is an entity', 'CDATA termina con ]]> y &amp; es una entidad', 'google'],
    ['en', 'it', 'A <b>bold</b> <seg> </tu> claim', 'Un\'affermazione <b>audace</b>', 'google'],
  ];

  async function filled() {
    const memory = newMemory();
    for (const [src, tgt, text, target, engine] of SENTENCES) await memory.tm.store(src, tgt, text, target, { engine });
    await memory.tm.store('en', 'hi', SENTENCES[0][2], SENTENCES[0][3]);   // used twice
    await memory.tm.store('ur', 'hi', 'آپ کیسے ہیں؟', 'आप कैसे हैं?');
    await memory.tm.store('ur', 'hi', 'آپ کیسے ہیں؟', 'आप कैसे हैं?');      // used three times
    return memory;
  }

  test('importing an export restores every entry exactly', async () => {
    const original = await filled();
    const xml = await original.tm.exportTmx();
    const copy = newMemory({ now: () => START + 365 * 86400 * SECOND });
    assert.equal(await copy.tm.importTmx(xml), SENTENCES.length);
    assert.deepEqual(await entriesOf(copy.storage), await entriesOf(original.storage));
    assert.deepEqual(await copy.tm.stats(), await original.tm.stats());
    assert.equal(await copy.tm.exportTmx(), xml.replace(/(<header[^>]*creationdate=")[^"]*/, `$1${'20280102T093000Z'}`));
  });

  test('every sentence is found again after the round trip, with its translation', async () => {
    const original = await filled();
    const copy = newMemory();
    await copy.tm.importTmx(await original.tm.exportTmx());
    for (const [src, tgt, text, target] of SENTENCES) {
      const hit = await copy.tm.lookup(src, tgt, text);
      assert.equal(hit?.kind, 'exact', text);
      assert.equal(hit.target, target, text);
      assert.equal(hit.entry.source, text, text);
    }
    assert.equal((await copy.tm.lookup('en', 'hi', SENTENCES[0][2])).entry.uses, 2);
    assert.equal((await copy.tm.lookup('ur', 'hi', 'آپ کیسے ہیں')).entry.uses, 3);
    assert.equal((await copy.tm.lookup('he', 'en', 'יש לי iPhone 15 & מטען')).entry.engine, null);
  });

  test('importing the same file twice changes nothing more', async () => {
    const original = await filled();
    const xml = await original.tm.exportTmx();
    const copy = newMemory();
    await copy.tm.importTmx(xml);
    const once = await entriesOf(copy.storage);
    assert.equal(await copy.tm.importTmx(xml), SENTENCES.length);
    assert.deepEqual(await entriesOf(copy.storage), once);
  });

  test('an import merges with what is remembered: latest translation, never a lower use count', async () => {
    const original = newMemory();
    await original.tm.store('en', 'hi', 'Good morning', 'सुप्रभात', { engine: 'google' });
    const xml = await original.tm.exportTmx();

    const other = newMemory({ now: ticking(START - 3600 * SECOND) });
    for (let i = 0; i < 5; i += 1) await other.tm.store('en', 'hi', 'good morning', 'शुभ प्रभात', { engine: 'gemini' });
    await other.tm.store('en', 'hi', 'Good night', 'शुभ रात्रि');
    assert.equal(await other.tm.importTmx(xml), 1);

    const merged = (await other.tm.lookup('en', 'hi', 'Good morning')).entry;
    assert.equal(merged.target, 'सुप्रभात');
    assert.equal(merged.uses, 5);
    assert.equal(merged.createdAt, START - 3600 * SECOND);
    assert.equal(merged.updatedAt, START);
    assert.equal((await other.tm.lookup('en', 'hi', 'Good night')).target, 'शुभ रात्रि');
    assert.deepEqual(await other.tm.stats(), { entries: 2, pairs: { 'en|hi': 2 }, uses: 6 });
  });

  test('imported sentences are found by fuzzy lookups at once', async () => {
    const original = newMemory();
    await original.tm.store('en', 'hi', 'The meeting starts at five in the evening', 'पाँच');
    const copy = newMemory();
    await copy.tm.store('en', 'hi', 'Hello', 'नमस्ते');
    assert.equal(await copy.tm.lookup('en', 'hi', 'The meeting starts at six in the evening', { fuzzy: true }), null);
    await copy.tm.importTmx(await original.tm.exportTmx());
    assert.equal((await copy.tm.lookup('en', 'hi', 'The meeting starts at six in the evening', { fuzzy: true }))?.target, 'पाँच');
  });
});

// ---------------------------------------------------------------------------------------------
// TMX written by other tools
// ---------------------------------------------------------------------------------------------

/**
 * What a desktop CAT tool exports: a DOCTYPE, header properties, upper-case region tags, dates and user ids on
 * units or on variants, inline formatting codes, attributes in any order and either kind of quote.
 */
const FOREIGN_TMX = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE tmx SYSTEM "tmx14.dtd">
<tmx version="1.4">
  <header creationtool="Studio Language Platform" creationtoolversion="8.1" o-tmf="TM8 Format" datatype="xml" segtype="sentence" adminlang="en-US" srclang="en-US" creationdate="20230412T093012Z" creationid="OFFICE\\asha">
    <prop type="x-Recognizers">RecognizeAll</prop>
    <prop type="x-l10n-engine">not an engine: header property</prop>
    <note>Hotel front desk phrases &amp; signage</note>
  </header>
  <body>
    <!-- 1: dates and usage on the unit, inline formatting codes in the segment -->
    <tu creationdate="20230412T093012Z" creationid="OFFICE\\asha" changedate="20230420T080000Z" changeid="OFFICE\\ravi" lastusagedate="20230501T101500Z" usagecount="3" tuid="17">
      <prop type="x-LastUsedBy">OFFICE\\ravi</prop>
      <prop type="x-Context">0, 0</prop>
      <tuv xml:lang="en-US">
        <seg>Where is the <bpt i="1" type="bold">&lt;b&gt;</bpt>railway station<ept i="1">&lt;/b&gt;</ept>?</seg>
      </tuv>
      <tuv xml:lang="hi-IN">
        <seg>रेलवे स्टेशन कहाँ है?</seg>
      </tuv>
    </tu>

    <!-- 2: one source, three targets -->
    <tu tuid="18">
      <note>legal footer</note>
      <tuv xml:lang="en-US"><seg>Terms &amp; conditions apply.</seg></tuv>
      <tuv xml:lang="hi-IN"><seg>नियम और शर्तें लागू हैं।</seg></tuv>
      <tuv xml:lang="ur-PK"><seg>شرائط و ضوابط لاگو ہیں۔</seg></tuv>
      <tuv xml:lang="ar-SA"><seg>تطبق الشروط والأحكام.</seg></tuv>
    </tu>

    <!-- 3: target written first, single quotes, attributes in another order, CDATA and character references -->
    <tu usagecount='12' tuid='19'>
      <tuv changedate='20240105T120000Z' xml:lang='hi-IN' creationdate='20240101T000000Z'><seg>कीमत: &#8377;500 &lt; &#x20B9;1,000 &amp; &quot;मुफ़्त&quot; डिलीवरी</seg></tuv>
      <tuv creationid='asha' xml:lang='en-US'><seg><![CDATA[Price: ₹500 < ₹1,000 & "free" delivery]]></seg></tuv>
    </tu>

    <!-- 4: a unit that names its own source language -->
    <tu srclang="hi-IN">
      <tuv xml:lang="en-US"><seg>Thank you</seg></tuv>
      <tuv xml:lang="hi-IN"><seg>धन्यवाद</seg></tuv>
    </tu>

    <!-- 5: nothing to pair with -->
    <tu><tuv xml:lang="en-US"><seg>Orphan sentence</seg></tuv></tu>

    <!-- 6: an empty translation -->
    <tu>
      <tuv xml:lang="en-US"><seg>Not translated yet</seg></tuv>
      <tuv xml:lang="hi-IN"><seg></seg></tuv>
    </tu>

    <!-- 7: a placeholder where the line breaks -->
    <tu>
      <tuv xml:lang="en-US"><seg>Check-out<ph x="1" type="lb"/>before noon</seg></tuv>
      <tuv xml:lang="ar-SA"><seg>تسجيل المغادرة<ph x="1" type="lb"/>قبل الظهر</seg></tuv>
    </tu>

    <!-- 8: <tu><tuv xml:lang="en-US"><seg>Commented out</seg></tuv><tuv xml:lang="hi-IN"><seg>टिप्पणी</seg></tuv></tu> -->

    <!-- 9: two regions of one language -->
    <tu>
      <tuv xml:lang="en-US"><seg>Elevator</seg></tuv>
      <tuv xml:lang="en-GB"><seg>Lift</seg></tuv>
    </tu>

    <!-- 10: upper-case elements, the old 'lang' attribute, an apostrophe entity -->
    <TU>
      <TUV LANG="EN-US"><SEG>Don&apos;t disturb</SEG></TUV>
      <TUV LANG="ZH-CN"><SEG>请勿打扰</SEG></TUV>
    </TU>
  </body>
</tmx>
`;

describe('TranslationMemory: importing TMX written by other tools', () => {
  const IMPORT_TIME = Date.UTC(2027, 5, 1, 12, 0, 0);

  async function imported(options = {}) {
    const memory = newMemory({ now: () => IMPORT_TIME, ...options });
    const count = await memory.tm.importTmx(FOREIGN_TMX);
    return { ...memory, count };
  }

  test('imports every pair that has the source language on one side, and counts them', async () => {
    const { tm, count, storage } = await imported();
    assert.equal(count, 8);
    assert.deepEqual(await tm.stats(), {
      entries: 8,
      pairs: { 'en|ar': 2, 'en|hi': 3, 'en|ur': 1, 'en|zh': 1, 'hi|en': 1 },
      uses: 15,
    });
    for (const entry of await storage.all()) assert.equal(entry.engine, 'tmx', entry.key);
  });

  test('region tags are reduced to the language, so lookups by app code hit', async () => {
    const { tm } = await imported();
    assert.equal((await tm.lookup('en', 'hi', 'Terms & conditions apply'))?.target, 'नियम और शर्तें लागू हैं।');
    assert.equal(await tm.lookup('en-US', 'hi-IN', 'Terms & conditions apply'), null);
  });

  test('inline formatting codes are left out, use count and dates are read from the unit', async () => {
    const { tm } = await imported();
    const hit = await tm.lookup('en', 'hi', 'Where is the railway station?');
    assert.equal(hit?.kind, 'exact');
    assert.equal(hit.entry.source, 'Where is the railway station?');
    assert.equal(hit.target, 'रेलवे स्टेशन कहाँ है?');
    assert.equal(hit.entry.uses, 3);
    assert.equal(hit.entry.createdAt, Date.UTC(2023, 3, 12, 9, 30, 12));
    assert.equal(hit.entry.updatedAt, Date.UTC(2023, 4, 1, 10, 15, 0));
  });

  test('a unit with several languages pairs its source with each, and not the targets with each other', async () => {
    const { tm } = await imported();
    assert.equal((await tm.lookup('en', 'hi', 'Terms & conditions apply.')).target, 'नियम और शर्तें लागू हैं।');
    assert.equal((await tm.lookup('en', 'ur', 'Terms & conditions apply.')).target, 'شرائط و ضوابط لاگو ہیں۔');
    assert.equal((await tm.lookup('en', 'ar', 'Terms & conditions apply.')).target, 'تطبق الشروط والأحكام.');
    assert.equal(await tm.lookup('hi', 'ur', 'नियम और शर्तें लागू हैं।'), null);
    assert.equal(await tm.lookup('hi', 'en', 'नियम और शर्तें लागू हैं।'), null);
  });

  test('the source is the variant in the file\'s source language, wherever it stands', async () => {
    const { tm } = await imported();
    const hit = await tm.lookup('en', 'hi', 'Price: ₹500 < ₹1,000 & "free" delivery');
    assert.equal(hit?.kind, 'exact');
    assert.equal(hit.entry.source, 'Price: ₹500 < ₹1,000 & "free" delivery');        // CDATA, as written
    assert.equal(hit.target, 'कीमत: ₹500 < ₹1,000 & "मुफ़्त" डिलीवरी');               // entities resolved
    assert.equal(hit.entry.uses, 12);
    assert.equal(hit.entry.createdAt, Date.UTC(2024, 0, 1));                          // dated on the variant
    assert.equal(hit.entry.updatedAt, Date.UTC(2024, 0, 5, 12));
  });

  test('a unit may name its own source language', async () => {
    const { tm } = await imported();
    assert.equal((await tm.lookup('hi', 'en', 'धन्यवाद'))?.target, 'Thank you');
    assert.equal(await tm.lookup('en', 'hi', 'Thank you'), null);
  });

  test('units with one variant, an empty translation, or two regions of one language are skipped', async () => {
    const { tm } = await imported();
    assert.equal(await tm.lookup('en', 'hi', 'Orphan sentence', { fuzzy: true, min: 0.5 }), null);
    assert.equal(await tm.lookup('en', 'hi', 'Not translated yet'), null);
    assert.equal(await tm.lookup('en', 'en', 'Elevator'), null);
    assert.equal(await tm.lookup('en', 'hi', 'Commented out'), null);
  });

  test('a placeholder inside a segment separates the words around it', async () => {
    const { tm } = await imported();
    const hit = await tm.lookup('en', 'ar', 'Check-out before noon');
    assert.equal(hit?.target, 'تسجيل المغادرة قبل الظهر');
  });

  test('upper-case markup and the TMX 1.1 lang attribute are understood; undated units get the import time', async () => {
    const { tm } = await imported();
    const hit = await tm.lookup('en', 'zh', "Don't disturb");
    assert.equal(hit?.target, '请勿打扰');
    assert.equal(hit.entry.uses, 0);
    assert.equal(hit.entry.createdAt, IMPORT_TIME);
    assert.equal(hit.entry.updatedAt, IMPORT_TIME);
  });

  test('an injected resolver decides the app code of each language tag', async () => {
    const codes = { 'en-us': 'en', 'hi-in': 'hi', 'ur-pk': 'ur', 'ar-sa': 'ar', 'zh-cn': 'zh-Hans', 'en-gb': 'en' };
    const seen = new Set();
    const resolveLang = (tag) => {
      seen.add(tag);
      return { code: codes[tag.toLowerCase()] };
    };
    const { tm, count } = await imported({ resolveLang });
    assert.equal(count, 8);
    assert.equal((await tm.lookup('en', 'zh-Hans', "Don't disturb"))?.target, '请勿打扰');
    assert.equal(await tm.lookup('en', 'zh', "Don't disturb"), null);
    assert.ok(seen.has('ZH-CN') && seen.has('hi-IN'));
  });

  test('a resolver that throws or has no answer falls back to the language of the tag', async () => {
    const { tm, count } = await imported({ resolveLang: (tag) => { if (tag.startsWith('hi')) throw new Error('unknown'); return null; } });
    assert.equal(count, 8);
    assert.equal((await tm.lookup('en', 'hi', 'Terms & conditions apply'))?.kind, 'exact');
  });

  test('a file cut off in the middle gives the units that were complete', async () => {
    const cut = FOREIGN_TMX.slice(0, FOREIGN_TMX.indexOf('<!-- 3:'));
    const { tm } = newMemory();
    assert.equal(await tm.importTmx(cut), 4);
    const midSegment = FOREIGN_TMX.slice(0, FOREIGN_TMX.indexOf('शर्तें'));
    assert.equal(await newMemory().tm.importTmx(midSegment), 1);
  });

  test('UTF-16 bytes, as desktop tools save them, are decoded', async () => {
    const text = FOREIGN_TMX.replace('encoding="utf-8"', 'encoding="utf-16"');
    const bytes = new Uint8Array(2 + text.length * 2);
    bytes.set([0xFF, 0xFE]);
    for (let i = 0; i < text.length; i += 1) {
      const unit = text.charCodeAt(i);
      bytes[2 + i * 2] = unit & 0xFF;
      bytes[3 + i * 2] = unit >> 8;
    }
    const fromView = newMemory();
    assert.equal(await fromView.tm.importTmx(bytes), 8);
    assert.equal((await fromView.tm.lookup('en', 'ur', 'Terms & conditions apply'))?.target, 'شرائط و ضوابط لاگو ہیں۔');
    const fromBuffer = newMemory();
    assert.equal(await fromBuffer.tm.importTmx(bytes.buffer), 8);
    const utf8 = newMemory();
    assert.equal(await utf8.tm.importTmx(new TextEncoder().encode(FOREIGN_TMX)), 8);
    assert.equal((await utf8.tm.lookup('en', 'hi', 'Where is the railway station'))?.target, 'रेलवे स्टेशन कहाँ है?');
  });

  test('a minimal file without header, dates or line breaks', async () => {
    const xml = '<tmx version="1.4"><body><tu><tuv xml:lang="fr"><seg>Bonjour&#160;!</seg></tuv><tuv xml:lang="he"><seg>שלום!</seg></tuv></tu></body></tmx>';
    const { tm } = newMemory();
    assert.equal(await tm.importTmx(xml), 1);
    const hit = await tm.lookup('fr', 'he', 'bonjour');
    assert.equal(hit?.target, 'שלום!');
    assert.equal(hit.entry.source, 'Bonjour\u00A0!');
  });

  test('a doubly escaped entity is resolved once', async () => {
    const xml = '<tmx><body><tu><tuv xml:lang="en"><seg>Write &amp;lt; for &lt;</seg></tuv><tuv xml:lang="de"><seg>Schreibe &amp;lt; für &lt;</seg></tuv></tu></body></tmx>';
    const { tm } = newMemory();
    await tm.importTmx(xml);
    assert.equal((await tm.lookup('en', 'de', 'Write &lt; for <'))?.target, 'Schreibe &lt; für <');
  });

  test('the same sentence twice in one file is one entry: the later translation', async () => {
    const unit = (target) => `<tu><tuv xml:lang="en"><seg>Good morning</seg></tuv><tuv xml:lang="hi"><seg>${target}</seg></tuv></tu>`;
    const { tm, storage } = newMemory();
    assert.equal(await tm.importTmx(`<tmx><body>${unit('शुभ प्रभात')}${unit('सुप्रभात')}</body></tmx>`), 1);
    assert.equal((await storage.all()).length, 1);
    assert.equal((await tm.lookup('en', 'hi', 'Good morning')).target, 'सुप्रभात');
  });

  test('text that is not TMX imports nothing and does not throw', async () => {
    const { tm, storage } = newMemory();
    for (const input of ['', 'plain text', '<html><body><p>hi</p></body></html>', '{"tmx": true}', '<tmx><body><tu><tuv xml:lang="en"><seg>unclosed', '<!-- <tu>', '<![CDATA[', null, undefined, 42]) {
      assert.equal(await tm.importTmx(input), 0, JSON.stringify(input));
    }
    assert.deepEqual(await storage.all(), []);
  });

  test('a large broken document is read in reasonable time', async () => {
    const { tm } = newMemory();
    const started = performance.now();
    assert.equal(await tm.importTmx(`<tmx><body>${'<tu><tuv xml:lang="en"><seg>'.repeat(20000)}`), 0);
    assert.equal(await tm.importTmx(`<tmx><body><tu ${'a="b" '.repeat(50000)}`), 0);
    assert.equal(await tm.importTmx(`<tmx><body>${'<!--'.repeat(50000)}${'&'.repeat(50000)}`), 0);
    assert.ok(performance.now() - started < 5000);
  });
});

// ---------------------------------------------------------------------------------------------
// MemoryStorage
// ---------------------------------------------------------------------------------------------

describe('MemoryStorage', () => {
  test('every method is asynchronous', async () => {
    const storage = new MemoryStorage();
    for (const pending of [storage.put('k', { a: 1 }), storage.get('k'), storage.all(), storage.delete('k'), storage.clear()]) {
      assert.ok(pending instanceof Promise);
      await pending;
    }
  });

  test('put, get, delete, all, clear', async () => {
    const storage = new MemoryStorage();
    assert.equal(await storage.get('missing'), undefined);
    assert.deepEqual(await storage.all(), []);
    await storage.put('a', { key: 'a', n: 1 });
    await storage.put('b', { key: 'b', n: 2 });
    await storage.put('a', { key: 'a', n: 3 });
    assert.deepEqual(await storage.get('a'), { key: 'a', n: 3 });
    assert.deepEqual(await storage.all(), [{ key: 'a', n: 3 }, { key: 'b', n: 2 }]);
    await storage.delete('a');
    await storage.delete('never there');
    assert.equal(await storage.get('a'), undefined);
    assert.deepEqual(await storage.all(), [{ key: 'b', n: 2 }]);
    await storage.clear();
    assert.deepEqual(await storage.all(), []);
  });

  test('stores and returns copies, so a caller cannot change what is stored', async () => {
    const storage = new MemoryStorage();
    const value = { key: 'a', nested: { n: 1 } };
    await storage.put('a', value);
    value.nested.n = 2;
    (await storage.get('a')).nested.n = 3;
    (await storage.all())[0].nested.n = 4;
    assert.deepEqual(await storage.get('a'), { key: 'a', nested: { n: 1 } });
  });

  test('two storages share nothing', async () => {
    const first = new MemoryStorage();
    const second = new MemoryStorage();
    await first.put('a', { key: 'a' });
    assert.equal(await second.get('a'), undefined);
  });
});
