// Script bridge: detect.js — which script is this text in, and which language is it likely to be?
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { scriptOf, scriptsIn, guessLanguage, isRtlScript } from '../../web/js/l10n/detect.js';

/** @param {string} text @param {string[]} [candidates] */
const langOf = (text, candidates) => guessLanguage(text, candidates)?.lang ?? null;

describe('scriptOf', () => {
  test('names the script of text in one writing system', () => {
    const samples = {
      Latn: 'Hello, world', Deva: 'नमस्ते दुनिया', Beng: 'ধন্যবাদ', Guru: 'ਪੰਜਾਬੀ', Gujr: 'ગુજરાતી', Orya: 'ଓଡ଼ିଆ', Taml: 'தமிழ்',
      Telu: 'తెలుగు', Knda: 'ಕನ್ನಡ', Mlym: 'മലയാളം', Sinh: 'සිංහල', Arab: 'مرحبا بالعالم', Hebr: 'שלום עולם', Cyrl: 'Привет, мир',
      Grek: 'Γειά σου κόσμε', Hang: '안녕하세요', Hira: 'こんにちは', Kana: 'カタカナ', Hani: '你好世界', Thai: 'สวัสดี', Laoo: 'ສະບາຍດີ',
      Khmr: 'សួស្តី', Mymr: 'မင်္ဂလာပါ', Geor: 'გამარჯობა', Armn: 'Բարեւ', Ethi: 'ሰላም', Thaa: 'ދިވެހި', Tibt: 'བཀྲ་ཤིས',
    };
    for (const [script, text] of Object.entries(samples)) assert.equal(scriptOf(text), script, text);
  });

  test("is 'Zyyy' when nothing in the text belongs to a script", () => {
    for (const text of ['', '   ', '12345', '!?…—«»', '😀👍🏽', '€ 5.00 + 3%', '\u0301', '\u200d', '\u0378', '\u{e0fff}']) {
      assert.equal(scriptOf(text), 'Zyyy', JSON.stringify(text));
    }
  });

  test('native digits belong to their script, as Unicode classifies them', () => {
    assert.equal(scriptOf('٣٤٥'), 'Arab');
    assert.equal(scriptOf('१२३'), 'Deva');
    assert.equal(scriptOf('１２３'), 'Zyyy'); // full-width digits are Common
  });

  test('digits, punctuation, emoji and combining marks carry no vote', () => {
    assert.equal(scriptOf('12345 67890 !!! नमस्ते 😀😀😀'), 'Deva');
    assert.equal(scriptOf('$$$ 100% — да'), 'Cyrl');
    assert.equal(scriptOf('e\u0301\u0301\u0301\u0301'), 'Latn');
    assert.deepEqual(scriptsIn('a\u0301\u0302\u0303 б'), [{ script: 'Latn', share: 0.5 }, { script: 'Cyrl', share: 0.5 }]);
  });

  test('the dominant script wins in mixed text', () => {
    assert.equal(scriptOf('Hello नमस्ते दुनिया'), 'Deva');
    assert.equal(scriptOf('नमस्ते, my dear friends'), 'Latn');
    assert.equal(scriptOf('iPhone は最高です'), 'Latn'); // 6 Latin letters against 1 kana + 2 kanji + 2 kana by script
  });

  test('half-width, supplementary-plane and historic scripts are recognised', () => {
    assert.equal(scriptOf('ｶﾀｶﾅ'), 'Kana');
    assert.equal(scriptOf('𐤀𐤁𐤂'), 'Phnx');
    assert.equal(scriptOf('𠀀𠀁'), 'Hani');
    assert.equal(scriptOf('𞤀𞤣𞤤𞤢𞤥'), 'Adlm');
  });

  test('non-string input is treated as empty', () => {
    for (const input of [null, undefined, 42, {}, []]) {
      assert.equal(scriptOf(/** @type {any} */ (input)), 'Zyyy');
      assert.deepEqual(scriptsIn(/** @type {any} */ (input)), []);
    }
  });
});

describe('scriptsIn', () => {
  test('shares are fractions of the script-bearing code points, largest first', () => {
    assert.deepEqual(scriptsIn('नमस्ते world 123 😀'), [{ script: 'Deva', share: 6 / 11 }, { script: 'Latn', share: 5 / 11 }]);
    assert.deepEqual(scriptsIn('abc'), [{ script: 'Latn', share: 1 }]);
  });

  test('shares add up to 1 and are sorted', () => {
    const result = scriptsIn('English, हिन्दी, العربية, 日本語 にほんご, 한국어, ελληνικά, עברית');
    assert.ok(result.length >= 8);
    assert.ok(Math.abs(result.reduce((sum, r) => sum + r.share, 0) - 1) < 1e-9);
    for (let i = 1; i < result.length; i += 1) assert.ok(result[i - 1].share >= result[i].share);
    for (const { script, share } of result) {
      assert.match(script, /^[A-Z][a-z]{3}$/);
      assert.ok(share > 0 && share <= 1);
    }
  });

  test('ties keep the order of first appearance', () => {
    assert.deepEqual(scriptsIn('ab аб').map((r) => r.script), ['Latn', 'Cyrl']);
    assert.deepEqual(scriptsIn('аб ab').map((r) => r.script), ['Cyrl', 'Latn']);
    assert.deepEqual(scriptsIn('漢字かなカナ').map((r) => r.script), ['Hani', 'Hira', 'Kana']);
  });

  test('code points are counted, not UTF-16 units', () => {
    assert.deepEqual(scriptsIn('𠀀a'), [{ script: 'Hani', share: 0.5 }, { script: 'Latn', share: 0.5 }]);
  });

  test('nothing to report for text without letters', () => {
    assert.deepEqual(scriptsIn(''), []);
    assert.deepEqual(scriptsIn('123 😀 !'), []);
  });
});

describe('isRtlScript', () => {
  test('right-to-left scripts', () => {
    for (const script of ['Arab', 'Hebr', 'Thaa', 'Syrc', 'Nkoo', 'Adlm', 'Rohg', 'Samr', 'Mand']) assert.equal(isRtlScript(script), true, script);
  });

  test('left-to-right scripts', () => {
    for (const script of ['Latn', 'Deva', 'Beng', 'Taml', 'Cyrl', 'Grek', 'Hani', 'Hira', 'Kana', 'Hang', 'Thai', 'Zyyy', 'Mong']) assert.equal(isRtlScript(script), false, script);
  });

  test('is case-insensitive and rejects anything that is not a script code', () => {
    assert.equal(isRtlScript('arab'), true);
    assert.equal(isRtlScript('HEBR'), true);
    for (const input of ['', 'Ara', 'Arabic', 'ar', 'rtl', null, undefined, 5, {}]) assert.equal(isRtlScript(/** @type {any} */ (input)), false, String(input));
  });

  test('agrees with scriptOf on real text', () => {
    assert.equal(isRtlScript(scriptOf('مرحبا بالعالم')), true);
    assert.equal(isRtlScript(scriptOf('שלום')), true);
    assert.equal(isRtlScript(scriptOf('اردو میں لکھیں')), true);
    assert.equal(isRtlScript(scriptOf('नमस्ते')), false);
    assert.equal(isRtlScript(scriptOf('Hello')), false);
  });
});

describe('guessLanguage: the script decides', () => {
  test('scripts with one main language', () => {
    const samples = {
      pa: 'ਸਤ ਸ੍ਰੀ ਅਕਾਲ', gu: 'તમે કેમ છો', or: 'ନମସ୍କାର', ta: 'வணக்கம்', te: 'నమస్కారం', kn: 'ನಮಸ್ಕಾರ', ml: 'നമസ്കാരം', si: 'ආයුබෝවන්',
      el: 'Καλημέρα', ko: '안녕하세요', th: 'สวัสดีครับ', lo: 'ສະບາຍດີ', km: 'សួស្តី', my: 'မင်္ဂလာပါ', ka: 'გამარჯობა', hy: 'Բարեւ', am: 'ሰላም',
    };
    for (const [lang, text] of Object.entries(samples)) {
      const guess = guessLanguage(text);
      assert.equal(guess.lang, lang, text);
      assert.equal(guess.method, 'script');
      assert.ok(guess.confidence >= 0.8, `${lang}: ${guess.confidence}`);
    }
  });

  test('Devanagari is Hindi unless the words say otherwise', () => {
    assert.equal(langOf('नमस्ते'), 'hi');
    assert.equal(langOf('आप कैसे हैं'), 'hi');
    assert.equal(langOf('तुम्ही कसे आहात'), 'mr');
    assert.equal(langOf('मी ठीक आहे'), 'mr');
    assert.equal(langOf('तपाईंलाई कस्तो छ'), 'ne');
    assert.equal(langOf('मेरो नाम राम हो'), 'ne');
  });

  test('Bengali script: ৰ and ৱ mark Assamese', () => {
    assert.equal(langOf('তুমি কেমন আছো'), 'bn');
    assert.equal(langOf('ধন্যবাদ'), 'bn');
    assert.equal(langOf('ৰাতি'), 'as');
    assert.equal(langOf('ৱাহ'), 'as');
    assert.equal(langOf('আপুনি কেনে আছে'), 'as');
  });

  test('Arabic script: letters that only some languages use', () => {
    assert.equal(langOf('هذا كتاب'), 'ar');
    assert.equal(langOf('كتاب المدرسة'), 'ar'); // ة, ك, the article
    for (const urdu of ['ٹھیک', 'گاڑی', 'ڈاک', 'کتابیں', 'یہ کتاب ہے', 'آپ کیسے ہیں']) assert.equal(langOf(urdu), 'ur', urdu); // ٹ ڑ ڈ ں ے
    for (const persian of ['پژوهش گران', 'چطور', 'این کتاب است', 'خیلی ممنون']) assert.equal(langOf(persian), 'fa', persian); // پ چ ژ گ, no Urdu letters
    assert.equal(langOf('ټول ښه دي'), 'ps');
    assert.equal(langOf('ستاسو نوم څه دی'), 'ps');
    assert.equal(langOf('ڇا حال آهي'), 'sd');
  });

  test('Cyrillic: distinctive letters and words', () => {
    assert.equal(langOf('Привет, как дела'), 'ru');
    assert.equal(langOf('это хорошо'), 'ru');
    assert.equal(langOf('Дякую, як справи'), 'uk');
    assert.equal(langOf('їжак'), 'uk');
    assert.equal(langOf('Благодаря много'), 'bg');
    assert.equal(langOf('Хвала, како си'), 'sr');
    assert.equal(langOf('Ђоковић'), 'sr');
  });

  test('Han, kana and hangul', () => {
    assert.equal(langOf('你好世界'), 'zh');
    assert.equal(langOf('こんにちは'), 'ja');
    assert.equal(langOf('カタカナ'), 'ja');
    assert.equal(langOf('日本語を勉強しています'), 'ja'); // kanji among kana are Japanese
    assert.equal(langOf('東京駅'), 'ja'); // 駅 is a Japanese-only form
    assert.equal(langOf('한국어'), 'ko');
    assert.equal(langOf('漢字 한국어를 공부합니다'), 'ko'); // hanja among hangul are Korean
    assert.equal(langOf('我喜歡の感覺，真的很不錯啊朋友們'), 'zh'); // one decorative の does not make it Japanese
  });

  test('Hebrew script: Hebrew and Yiddish', () => {
    assert.equal(langOf('שלום, מה שלומך'), 'he');
    assert.equal(langOf('אַ גוטן טאָג איז'), 'yi');
  });
});

describe('guessLanguage: function words decide among Latin-script languages', () => {
  const sentences = {
    en: ['The quick brown fox', 'Hello, how are you?', 'What is this for'],
    es: ['Hola, ¿cómo estás?', 'El niño está aquí'],
    fr: ['Bonjour, comment ça va', 'Où est la gare'],
    de: ['Guten Morgen, wie geht es dir', 'Ich bin müde'],
    it: ['Grazie mille, come stai', 'Dove sei'],
    pt: ['Obrigado, você está bem', 'Não sei'],
    id: ['Terima kasih banyak', 'Saya tidak tahu'],
    tr: ['Teşekkür ederim', 'Ben iyi değilim'],
    vi: ['Xin chào bạn', 'Tôi không biết'],
    nl: ['Dank je wel, hoe gaat het', 'Ik weet het niet'],
    sw: ['Asante sana', 'Habari ya asubuhi'],
  };

  for (const [lang, samples] of Object.entries(sentences)) {
    test(lang, () => {
      for (const text of samples) {
        const guess = guessLanguage(text);
        assert.equal(guess?.lang, lang, text);
        assert.equal(guess.method, 'stopwords', text);
      }
    });
  }

  test('case and typographic apostrophes do not matter', () => {
    assert.equal(langOf('THE QUICK BROWN FOX IS HERE'), 'en');
    assert.equal(langOf('C’est très bien'), 'fr');
    assert.equal(langOf('İYİ GÜNLER, TEŞEKKÜR EDERİM'), 'tr');
  });

  test('Latin letters without a known word name no language', () => {
    assert.equal(guessLanguage('xyz'), null);
    assert.equal(guessLanguage('Zxqv Brrk'), null);
  });

  test('Hindi typed in Latin letters is recognised by its words', () => {
    assert.equal(langOf('aap kaise hain'), 'hi');
    assert.equal(langOf('mujhe nahi pata'), 'hi');
  });
});

describe('guessLanguage: candidates', () => {
  test('the answer is always one of the candidates, spelled as given', () => {
    assert.equal(langOf('नमस्ते', ['mr', 'en']), 'mr');
    assert.equal(langOf('नमस्ते', ['ne']), 'ne');
    assert.equal(langOf('नमस्ते', ['en', 'hi-IN']), 'hi-IN');
    assert.equal(langOf('obrigado, você está bem', ['pt-BR', 'en-US']), 'pt-BR');
    assert.equal(langOf('hello, how are you', ['hi', 'en']), 'en');
    assert.equal(langOf('bonjour, merci', ['en', 'fr']), 'fr');
    assert.equal(langOf('ৰাতি', ['bn', 'hi']), 'bn'); // Assamese is not on offer
    assert.equal(langOf('Привет', ['uk', 'bg']), 'uk');
    assert.equal(langOf('سلام', ['ur', 'en']), 'ur');
  });

  test('evidence still chooses between candidates of one script', () => {
    assert.equal(langOf('तुम्ही कसे आहात', ['hi', 'mr']), 'mr');
    assert.equal(langOf('आप कैसे हैं', ['hi', 'mr']), 'hi');
    assert.equal(langOf('ধন্যবাদ', ['as', 'bn']), 'bn');
    assert.equal(langOf('ৰাতি ভাল', ['bn', 'as']), 'as');
    assert.equal(langOf('یہ کتاب ہے', ['ar', 'fa', 'ur']), 'ur');
    assert.equal(langOf('این کتاب است', ['ar', 'fa', 'ur']), 'fa');
    assert.equal(langOf('Дякую', ['ru', 'uk']), 'uk');
  });

  test('Chinese variants are told apart by their characters', () => {
    assert.equal(langOf('这个时候', ['zh-Hans', 'zh-Hant']), 'zh-Hans');
    assert.equal(langOf('這個時候', ['zh-Hans', 'zh-Hant']), 'zh-Hant');
    assert.equal(langOf('這個時候', ['zh-Hant', 'ja']), 'zh-Hant');
    assert.equal(langOf('ありがとう', ['zh-Hant', 'ja']), 'ja');
  });

  test('null when no candidate is written in the script of the text', () => {
    assert.equal(guessLanguage('நன்றி', ['en', 'hi']), null);
    assert.equal(guessLanguage('hello', ['hi', 'ta']), null);
    assert.equal(guessLanguage('Привет', ['ja', 'ko']), null);
  });

  test('a conversation between two languages: each side is recognised', () => {
    const pair = ['hi', 'en'];
    assert.equal(langOf('मुझे स्टेशन जाना है', pair), 'hi');
    assert.equal(langOf('Where is the station?', pair), 'en');
    assert.equal(langOf('मैं office जा रहा हूँ', pair), 'hi'); // an embedded English word does not flip it
    const rtl = ['ar', 'he'];
    assert.equal(langOf('أين المحطة؟', rtl), 'ar');
    assert.equal(langOf('איפה התחנה?', rtl), 'he');
  });

  test('an empty, missing or malformed candidate list means no restriction', () => {
    assert.equal(langOf('नमस्ते', []), 'hi');
    assert.equal(langOf('नमस्ते', null), 'hi');
    assert.equal(langOf('नमस्ते', /** @type {any} */ ('hi')), 'hi');
    assert.equal(langOf('नमस्ते', ['not a tag', 'hi']), 'hi');
    assert.equal(langOf('नमस्ते', /** @type {any} */ ([null, 42])), 'hi');
  });
});

describe('guessLanguage: result shape', () => {
  const samples = [
    'नमस्ते', 'आप कैसे हैं', 'Hello, how are you?', 'مرحبا', 'یہ کتاب ہے', 'Привет', '你好', 'こんにちは', '안녕하세요', 'שלום',
    'मैं office जा रहा हूँ', 'I love दिल्ली', 'ৰাতি', 'Γειά σου', 'x नमस्ते y',
  ];

  test('confidence is a number from 0 to 1 and the method is one of two', () => {
    for (const text of samples) {
      for (const candidates of [undefined, ['hi', 'en', 'ar', 'ur', 'ru', 'zh', 'ja', 'ko', 'he', 'as', 'el']]) {
        const guess = guessLanguage(text, candidates);
        assert.ok(guess, text);
        assert.deepEqual(Object.keys(guess).sort(), ['confidence', 'lang', 'method']);
        assert.ok(Number.isFinite(guess.confidence) && guess.confidence > 0 && guess.confidence <= 1, `${text}: ${guess.confidence}`);
        assert.ok(guess.method === 'script' || guess.method === 'stopwords', guess.method);
      }
    }
  });

  test('more evidence gives more confidence', () => {
    assert.ok(guessLanguage('आप कैसे हैं और यह क्या है').confidence > guessLanguage('नमस्ते').confidence);
    assert.ok(guessLanguage('the cat is on the table and it is not mine').confidence > guessLanguage('the cat').confidence);
    // a script shared by many languages is less certain than a script with one
    assert.ok(guessLanguage('வணக்கம்').confidence > guessLanguage('Привет').confidence);
    // text mixing scripts is less certain than text in one
    assert.ok(guessLanguage('नमस्ते दोस्त').confidence > guessLanguage('नमस्ते friend').confidence);
  });

  test('the method tells whether words or the script decided', () => {
    assert.equal(guessLanguage('நன்றி').method, 'script');
    assert.equal(guessLanguage('नमस्ते').method, 'script');
    assert.equal(guessLanguage('आप कैसे हैं').method, 'stopwords');
    assert.equal(guessLanguage('Hello, how are you?').method, 'stopwords');
  });

  test('null for text without letters and for non-strings', () => {
    for (const input of ['', '   ', '12345', '😀', '!?', '\u0378', null, undefined, 42, {}]) {
      assert.equal(guessLanguage(/** @type {any} */ (input)), null, String(input));
      assert.equal(guessLanguage(/** @type {any} */ (input), ['hi', 'en']), null, String(input));
    }
  });

  test('decomposed input is read like composed input', () => {
    assert.deepEqual(guessLanguage('Où est la gare'.normalize('NFD')), guessLanguage('Où est la gare'));
    assert.deepEqual(guessLanguage('ज़रूर क़लम'.normalize('NFD')), guessLanguage('ज़रूर क़लम'));
  });

  test('is deterministic and does not throw on odd input', () => {
    const odd = ['\ud800', '\udc00abc', 'a\u0000b', '\u{10ffff}', 'नम\u0378स्ते', '\u200f\u200e', 'ｈｅｌｌｏ', 'ⓗⓔⓛⓛⓞ', '𝒽𝑒𝓁𝓁𝑜'];
    for (const text of odd) {
      assert.deepEqual(guessLanguage(text), guessLanguage(text), JSON.stringify(text));
      assert.equal(typeof scriptOf(text), 'string');
    }
  });
});
