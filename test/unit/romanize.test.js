// Script bridge: romanize.js — Latin letters for people who speak a language they cannot read.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { romanize, canRomanize, isApproximate } from '../../web/js/l10n/romanize.js';

/**
 * Assert a table of source → romanisation pairs.
 * @param {string|undefined} lang
 * @param {Record<string, string>} pairs
 * @param {{style?: 'simple'|'iso'}} [opts]
 */
function expectAll(lang, pairs, opts) {
  for (const [source, expected] of Object.entries(pairs)) {
    assert.equal(romanize(source, lang, opts), expected.normalize('NFC'), `${lang ?? '(no lang)'} ${opts?.style ?? 'simple'}: ${source}`);
  }
}

describe('canRomanize / isApproximate', () => {
  test('true for every script with a transliterator, case-insensitively', () => {
    for (const script of ['Deva', 'Beng', 'Guru', 'Gujr', 'Orya', 'Taml', 'Telu', 'Knda', 'Mlym', 'Sinh', 'Cyrl', 'Grek', 'Hang', 'Hira', 'Kana', 'Arab', 'Hebr']) {
      assert.equal(canRomanize(script), true, script);
      assert.equal(canRomanize(script.toLowerCase()), true, script.toLowerCase());
    }
  });

  test('false for Han, Thai, Latin itself, unknown codes and non-strings', () => {
    for (const script of ['Hani', 'Thai', 'Latn', 'Zyyy', 'Khmr', 'Xxxx', '', 'Devanagari', 'toString', null, undefined, 42]) {
      assert.equal(canRomanize(/** @type {any} */ (script)), false, String(script));
    }
  });

  test('only the vowel-less scripts are flagged approximate', () => {
    assert.equal(isApproximate('Arab'), true);
    assert.equal(isApproximate('hebr'), true);
    for (const script of ['Deva', 'Taml', 'Cyrl', 'Hang', 'Kana', 'Latn', 'Hani', null]) {
      assert.equal(isApproximate(/** @type {any} */ (script)), false, String(script));
    }
  });
});

describe('Devanagari', () => {
  test('Hindi: the everyday spelling, with schwa deletion', () => {
    expectAll('hi', {
      'नमस्ते': 'namaste',
      'आप कैसे हैं': 'aap kaise hain',
      'धन्यवाद': 'dhanyavaad',
      'मैं ठीक हूँ': 'main theek hoon',
      'कमल': 'kamal',
      'लड़का': 'ladka',
      'समझना': 'samajhna',
      'पानी': 'paani',
      'किताब': 'kitaab',
      'दोस्त': 'dost',
      'शुक्रिया': 'shukriya',
      'क्या': 'kya',
      'हाँ': 'haan',
    });
  });

  test('Hindi: medial schwas fall only between vowel-consonant and consonant-vowel', () => {
    expectAll('hi', {
      'आदमी': 'aadmi',
      'जानवर': 'jaanvar',
      'मतलब': 'matlab',
      'सरकार': 'sarkaar',
      'उपयोग': 'upyog',
      'हंसना': 'hansna',
      'विद्यालय': 'vidyaalay',
    });
  });

  test('Hindi: the final schwa survives where it must be spoken', () => {
    expectAll('hi', {
      'न': 'na', // a one-syllable word
      'व': 'va',
      'मित्र': 'mitra', // after a conjunct ending in a glide
      'सत्य': 'satya',
      'प्रिय': 'priya', // …iya
      'शब्द': 'shabd', // but not after other conjuncts
      'धर्म': 'dharm',
    });
  });

  test('nukta letters, whether precomposed, decomposed or NFD', () => {
    expectAll('hi', {
      'क़लम': 'qalam',
      '\u0958\u0932\u092e': 'qalam',
      '\u0915\u093c\u0932\u092e': 'qalam',
      'ख़बर': 'khabar',
      'ग़लत': 'galat',
      'ज़रूर': 'zaroor',
      'फ़ोन': 'fon',
      'पढ़ना': 'padhna',
    });
    assert.equal(romanize('ज़रूर'.normalize('NFD'), 'hi'), 'zaroor');
  });

  test('nasal marks: m before labials, n otherwise', () => {
    expectAll('hi', { 'हिंदी': 'hindi', 'गंगा': 'ganga', 'पंजाब': 'panjaab', 'मुंबई': 'mumbai', 'संस्कृत': 'sanskrit', 'अङ्क': 'ank', 'पञ्च': 'panch' });
  });

  test('conjuncts, joiners, visarga, candra vowels, om', () => {
    expectAll('hi', {
      'ज्ञान': 'gyaan',
      'बच्चा': 'bachcha',
      'क्‍ष': 'ksha', // with ZWJ
      'क्‌ष': 'ksha', // with ZWNJ
      'दुःख': 'duhkh',
      'कृपया': 'kripya',
      'बॉल': 'bol',
      'ॐ': 'om',
    });
  });

  test('Sanskrit keeps every inherent vowel', () => {
    expectAll('sa', { 'धर्मक्षेत्रे कुरुक्षेत्रे': 'dharmakshetre kurukshetre', 'रामः': 'raamah', 'कमल': 'kamala', 'योग': 'yoga', 'सोऽहम्': 'soham' });
    expectAll('sa', { 'सोऽहम्': 'sō\u2019ham', 'कमल': 'kamala' }, { style: 'iso' }); // avagraha
  });

  test('Sindhi implosives are read as their plain partners', () => {
    assert.equal(romanize('ॻ ॼ ॾ ॿ', 'sd'), 'ga ja da ba');
  });

  test('Marathi and Nepali differ from Hindi where their speakers do', () => {
    expectAll('mr', { 'नमस्कार': 'namaskaar', 'मी ठीक आहे': 'mi theek aahe', 'शब्द': 'shabda', 'ज्ञान': 'dnyaan', 'कृपया': 'krupya', 'मराठी': 'maraathi' });
    expectAll('ne', { 'नमस्ते': 'namaste', 'मेरो नाम': 'mero naam', 'राम्रो': 'raamro', 'हुन्छ': 'hunchha', 'छ': 'chha', 'नेपाली': 'nepaali' });
  });

  test('a language that is not written in Devanagari falls back to the Hindi reading', () => {
    assert.equal(romanize('कमल', 'en'), 'kamal');
    assert.equal(romanize('कमल'), 'kamal');
    assert.equal(romanize('कमल', 'hi-IN'), 'kamal');
    assert.equal(romanize('कमल', 'HI_in'), 'kamal');
  });

  test('iso: ISO 15919 with diacritics', () => {
    expectAll('hi', {
      'नमस्ते': 'namastē',
      'आप कैसे हैं': 'āp kaisē haiṁ',
      'मैं ठीक हूँ': 'maiṁ ṭhīk hūm\u0310',
      'लड़का': 'laṛkā',
      'ज्ञान': 'jñān',
      'कृष्ण': 'kr\u0325ṣṇ',
      'ख़बर': 'k\u035fhabar',
      'शब्द': 'śabd',
      'दुःख': 'duḥkh',
    }, { style: 'iso' });
    expectAll('sa', { 'संस्कृतम्': 'saṁskr\u0325tam', 'ऋषिः': 'r\u0325ṣiḥ' }, { style: 'iso' });
  });
});

describe('Bengali and Assamese', () => {
  test('Bengali', () => {
    expectAll('bn', {
      'ধন্যবাদ': 'dhanyabaad',
      'নমস্কার': 'namaskaar',
      'আপনি কেমন আছেন': 'aapni keman aachhen',
      'আমি ভালো আছি': 'aami bhaalo aachhi',
      'বাংলা': 'baangla', // ং is ng
      'কলকাতা': 'kalkaata',
      'সংবাদ': 'sangbaad',
      'উৎসব': 'utsab', // khanda ta
      'সময়': 'samay', // য় is y …
      'যোগ': 'jog', // … য is j …
      'হ্যাঁ': 'hyaan', // … and ya-phala is y
      'বিশ্ব': 'bishwa', // ba-phala
      'চাঁদ': 'chaand',
      'অ্যাপ': 'ep', // the vowel of "app"
    });
  });

  test('Assamese: ৰ and ৱ, and no affricates', () => {
    expectAll('as', { 'ৰাতি': 'raati', 'ৱাহ': 'waah', 'আছে': 'aase', 'চাহ': 'saah', 'আপুনি': 'aapuni' });
  });

  test('without a language, ৰ / ৱ are enough to read the text as Assamese', () => {
    assert.equal(romanize('ৰাতি আছে'), 'raati aase');
    assert.equal(romanize('আছে'), 'aachhe');
  });

  test('iso', () => {
    expectAll('bn', { 'ধন্যবাদ': 'dhanyabād', 'বাংলা': 'bāṁlā', 'সময়': 'samaẏ', 'বড়': 'baṛ' }, { style: 'iso' });
  });
});

describe('Gurmukhi', () => {
  test('Punjabi: tippi, bindi, addak, carriers, nukta letters', () => {
    expectAll('pa', {
      'ਸਤ ਸ੍ਰੀ ਅਕਾਲ': 'sat sri akaal',
      'ਧੰਨਵਾਦ': 'dhannvaad', // tippi
      'ਪੰਜਾਬੀ': 'panjaabi',
      'ਤੁਸੀਂ ਕਿਵੇਂ ਹੋ': 'tuseen kiven ho', // bindi
      'ਪੱਕਾ': 'pakka', // addak doubles the next consonant
      'ਇੱਥੇ': 'itthe', // iri + sign, addak before an aspirate
      'ਉਹ': 'uh', // ura + sign
      'ਮੈਂ ਠੀਕ ਹਾਂ': 'main theek haan',
      'ਗੁਰਮੁਖੀ': 'gurmukhi',
      'ਜ਼ਿੰਦਗੀ': 'zindgi',
      'ਸ਼ੁਕਰੀਆ': 'shukreea',
      'ਕੁੜੀ': 'kudi',
    });
  });

  test('iso', () => {
    expectAll('pa', { 'ਪੰਜਾਬੀ': 'paṁjābī', 'ਪੱਕਾ': 'pakkā', 'ਸ਼ੁਕਰੀਆ': 'śukrīā', 'ਕੁੜੀ': 'kuṛī' }, { style: 'iso' });
  });
});

describe('Gujarati and Odia', () => {
  test('Gujarati', () => {
    expectAll('gu', {
      'નમસ્તે': 'namaste',
      'આભાર': 'aabhaar',
      'તમે કેમ છો': 'tame kem chho',
      'ગુજરાતી': 'gujraati',
      'ધન્યવાદ': 'dhanyavaad',
      'શુભ સવાર': 'shubh savaar',
      'મારું નામ': 'maarun naam',
      'જ્ઞાન': 'gnaan',
    });
    expectAll('gu', { 'ગુજરાતી': 'gujrātī', 'શુભ': 'śubh' }, { style: 'iso' });
  });

  test('Odia drops only the final inherent vowel', () => {
    expectAll('or', {
      'ନମସ୍କାର': 'namaskaar',
      'ଧନ୍ୟବାଦ': 'dhanyabaad',
      'ଆପଣ କେମିତି ଅଛନ୍ତି': 'aapan kemiti achhanti',
      'ଓଡ଼ିଆ': 'oria',
      'ଭୁବନେଶ୍ୱର': 'bhubaneshwar',
      'ଶୁଭ ସକାଳ': 'shubh sakaal',
      'ନାହିଁ': 'naahin',
      'ଯୋଗ': 'jog',
    });
    expectAll('or', { 'ଓଡ଼ିଆ': 'ōṛiā', 'ସକାଳ': 'sakāḷ' }, { style: 'iso' });
  });
});

describe('Dravidian scripts keep their vowels', () => {
  test('Telugu', () => {
    expectAll('te', {
      'నమస్కారం': 'namaskaaram',
      'ధన్యవాదాలు': 'dhanyavaadaalu',
      'మీరు ఎలా ఉన్నారు': 'meeru ela unnaaru',
      'తెలుగు': 'telugu',
      'అవును': 'avunu',
      'కాదు': 'kaadu',
      'శుభోదయం': 'shubhodayam',
      'సంతోషం': 'santosham',
      'హైదరాబాద్': 'haidaraabaad',
    });
    expectAll('te', { 'నమస్కారం': 'namaskāraṁ', 'తెలుగు': 'telugu', 'శుభోదయం': 'śubhōdayaṁ' }, { style: 'iso' });
  });

  test('Kannada', () => {
    expectAll('kn', {
      'ಧನ್ಯವಾದ': 'dhanyavaada',
      'ನಮಸ್ಕಾರ': 'namaskaara',
      'ಕನ್ನಡ': 'kannada',
      'ಬೆಂಗಳೂರು': 'bengalooru',
      'ಹೇಗಿದ್ದೀರಿ': 'hegiddeeri',
      'ಹೌದು': 'haudu',
      'ಇಲ್ಲ': 'illa',
      'ಸಂತೋಷ': 'santosha',
    });
    expectAll('kn', { 'ಕನ್ನಡ': 'kannaḍa', 'ಬೆಂಗಳೂರು': 'beṁgaḷūru', 'ಹೇಗಿದ್ದೀರಿ': 'hēgiddīri' }, { style: 'iso' });
  });

  test('Malayalam: chillus, half-u, റ്റ and ന്റ', () => {
    expectAll('ml', {
      'നന്ദി': 'nandi',
      'നമസ്കാരം': 'namaskaaram',
      'മലയാളം': 'malayaalam',
      'എന്റെ പേര്': 'ente peru',
      'അവൻ': 'avan', // chillu n
      'അവൾ': 'aval', // chillu ḷ
      'പാൽ': 'paal',
      'ഞങ്ങൾ': 'njangal',
      'വെള്ളം': 'vellam',
      'കാറ്റ്': 'kaattu',
      'കേരളം': 'keralam',
    });
    expectAll('ml', { 'മലയാളം': 'malayāḷaṁ', 'അവൻ': 'avan', 'പേര്': 'pērŭ', 'കാറ്റ്': 'kāṟṟŭ' }, { style: 'iso' });
  });

  test('Tamil: one letter per stop, voiced by position', () => {
    expectAll('ta', {
      'வணக்கம்': 'vanakkam', // doubled → voiceless
      'நன்றி': 'nandri', // ன்ற
      'தமிழ்': 'tamizh',
      'எங்கே': 'enge', // after a nasal → voiced
      'தம்பி': 'tambi',
      'இந்த': 'inda',
      'பஞ்சு': 'panju',
      'படம்': 'padam', // between vowels → voiced
      'அவர்கள்': 'avargal',
      'வெற்றி': 'vetri', // ற்ற
      'ஒன்று': 'ondru',
      'காற்று': 'kaatru',
      'உங்கள் பெயர் என்ன': 'ungal peyar enna',
      'இல்லை': 'illai',
      'அம்மா': 'amma',
      'பச்சை': 'pachchai',
      'ஃபோன்': 'fon', // aytham + pa
    });
  });

  test('Tamil iso is the plain letter-for-letter ISO 15919', () => {
    expectAll('ta', { 'வணக்கம்': 'vaṇakkam', 'நன்றி': 'naṉṟi', 'தமிழ்': 'tamiḻ', 'எங்கே': 'eṅkē', 'படம்': 'paṭam' }, { style: 'iso' });
  });
});

describe('Sinhala', () => {
  test('simple, with prenasalised stops and ZWJ conjuncts', () => {
    expectAll('si', {
      'ආයුබෝවන්': 'aayubovan',
      'ස්තූතියි': 'stootiyi',
      'ශ්‍රී ලංකා': 'shri lanka',
      'සිංහල': 'sinhala',
      'කොහොමද': 'kohomada',
      'අම්මා': 'amma',
      'ගෙදර': 'gedara',
      'කොළඹ': 'kolamba', // ඹ = mb
      'ගඟ': 'ganga', // ඟ = ng
      'නැහැ': 'naehae',
    });
  });

  test('iso', () => {
    expectAll('si', { 'සිංහල': 'siṁhala', 'කොළඹ': 'koḷam\u0306ba', 'ආයුබෝවන්': 'āyubōvan', 'නැහැ': 'næhæ' }, { style: 'iso' });
  });
});

describe('Cyrillic', () => {
  test('Russian', () => {
    expectAll('ru', {
      'Привет': 'Privet',
      'Спасибо': 'Spasibo',
      'Здравствуйте': 'Zdravstvuyte',
      'Пожалуйста': 'Pozhaluysta',
      'хорошо': 'khorosho',
      'Москва': 'Moskva',
      'Ельцин': 'Yeltsin', // е at the start of a word
      'объект': 'obyekt', // е after the hard sign
      'Достоевский': 'Dostoyevskiy', // е after a vowel
      'новый': 'novy',
      'Ёлка': 'Yolka',
      'Я люблю тебя': 'Ya lyublyu tebya',
    });
  });

  test('capitals are kept, also for letters that become several', () => {
    expectAll('ru', { 'Щука': 'Shchuka', 'ЩИ': 'SHCHI', 'ПРИВЕТ МИР': 'PRIVET MIR', 'щи': 'shchi' });
  });

  test('Ukrainian: г is h, и is y, і is i', () => {
    expectAll('uk', {
      'Дякую': 'Diakuiu',
      'Київ': 'Kyiv',
      'Україна': 'Ukraina',
      'Добрий день': 'Dobryi den',
      'Привіт': 'Pryvit',
      'Харків': 'Kharkiv',
      'Запоріжжя': 'Zaporizhzhia',
      'Згурський': 'Zghurskyi',
      'їжак': 'yizhak',
      'ґанок': 'ganok',
      'голова': 'holova',
    });
  });

  test('Bulgarian: щ is sht, ъ is a', () => {
    expectAll('bg', { 'Благодаря': 'Blagodarya', 'Здравейте': 'Zdraveyte', 'Добър ден': 'Dobar den', 'София': 'Sofia', 'Моля': 'Molya', 'щастие': 'shtastie', 'хляб': 'hlyab' });
  });

  test('Serbian: its own Latin alphabet', () => {
    expectAll('sr', { 'Хвала': 'Hvala', 'Здраво': 'Zdravo', 'Београд': 'Beograd', 'Љубав': 'Ljubav', 'Њујорк': 'Njujork', 'Ђоковић': 'Đoković', 'Џем': 'Džem', 'чаша': 'čaša', 'жена': 'žena' });
    assert.equal(romanize('Хвала', 'sr-Cyrl-RS'), 'Hvala');
  });

  test('without a language, distinctive letters choose the reading', () => {
    assert.equal(romanize('Дякую за їжу'), 'Diakuiu za yizhu'); // ї → Ukrainian
    assert.equal(romanize('Привет'), 'Privet'); // nothing distinctive → Russian
    assert.equal(romanize('Привет', 'hi'), 'Privet'); // a language of another script does not apply
  });

  test('iso: ISO 9', () => {
    expectAll('ru', { 'Пожалуйста': 'Požalujsta', 'хорошо': 'horošo', 'Щука': 'Ŝuka', 'объект': 'obʺekt', 'Юрий': 'Ûrij' }, { style: 'iso' });
    expectAll('uk', { 'Київ': 'Kiïv', 'Привіт': 'Privìt' }, { style: 'iso' });
  });

  test('stress marks from dictionaries are dropped', () => {
    assert.equal(romanize('приве\u0301т', 'ru'), 'privet');
  });
});

describe('Greek', () => {
  test('modern pronunciation of the digraphs, accents stripped', () => {
    expectAll('el', {
      'Ευχαριστώ': 'Efcharisto', // ευ before a voiceless consonant
      'Ευρώπη': 'Evropi', // ευ before a voiced one
      'Αυτό': 'Afto',
      'αύριο': 'avrio',
      'Καλημέρα': 'Kalimera',
      'Γεια σου': 'Geia sou', // ου
      'ούζο': 'ouzo',
      'Αθήνα': 'Athina',
      'Θεσσαλονίκη': 'Thessaloniki',
      'μπύρα': 'byra', // μπ at the start
      'Μπορώ': 'Boro',
      'έμπορος': 'emporos', // μπ inside
      'άγγελος': 'angelos', // γγ
      'έλεγχος': 'elenchos', // γχ
      'ντομάτα': 'domata',
      'πέντε': 'pente',
      'όχι': 'ochi',
    });
  });

  test('a diaeresis keeps two vowels apart; capitals are kept', () => {
    expectAll('el', { 'Αϋπνία': 'Aypnia', 'προϊόν': 'proion', 'ΑΘΗΝΑ': 'ATHINA', 'Ψυχή': 'Psychi' });
  });

  test('polytonic and decomposed input read the same', () => {
    assert.equal(romanize('ἄνθρωπος', 'el'), 'anthropos');
    assert.equal(romanize('Καλημέρα'.normalize('NFD'), 'el'), 'Kalimera');
  });

  test('iso keeps η and ω distinct and does not merge consonant digraphs', () => {
    expectAll('el', { 'Αθήνα': 'Athīna', 'Παρακαλώ': 'Parakalō', 'μπύρα': 'mpyra', 'ούζο': 'ouzo' }, { style: 'iso' });
  });
});

describe('Hangul: Revised Romanization', () => {
  test('syllables are decomposed arithmetically', () => {
    expectAll('ko', { '안녕하세요': 'annyeonghaseyo', '서울': 'seoul', '김치': 'gimchi', '부산': 'busan', '한글': 'hangeul', '사랑해요': 'saranghaeyo', '학교': 'hakgyo', '네': 'ne' });
  });

  test('sound changes between syllables', () => {
    expectAll('ko', {
      '감사합니다': 'gamsahamnida', // ㅂ + ㄴ → mn
      '고맙습니다': 'gomapseumnida',
      '한국어': 'hangugeo', // a final moves onto a following vowel
      '맛있어요': 'masisseoyo',
      '없어요': 'eopseoyo',
      '읽어요': 'ilgeoyo',
      '좋아요': 'joayo', // ㅎ is silent before a vowel
      '좋다': 'jota', // and aspirates a following stop
      '많다': 'manta',
      '같이': 'gachi', // palatalisation
      '독립': 'dongnip',
      '종로': 'jongno',
      '신라': 'silla',
      '설날': 'seollal',
      '국물': 'gungmul',
      '대한민국': 'daehanminguk',
    });
  });

  test('the examples of the official romanisation rules (National Institute of Korean Language)', () => {
    // Not covered, because they depend on the word's make-up rather than on its letters: ㄴ-insertion
    // (알약 allyak, 학여울 Hangnyeoul), 신문로 Sinmunno, and ㅎ after ㄱ ㄷ ㅂ in verbs (잡혀 japyeo; nouns keep the h).
    expectAll('ko', {
      '구미': 'gumi', '영동': 'yeongdong', '백암': 'baegam', '옥천': 'okcheon', '합덕': 'hapdeok', '호법': 'hobeop',
      '월곶': 'wolgot', '벚꽃': 'beotkkot', '한밭': 'hanbat', '구리': 'guri', '설악': 'seorak', '칠곡': 'chilgok',
      '임실': 'imsil', '울릉': 'ulleung', '대관령': 'daegwallyeong', '백마': 'baengma', '왕십리': 'wangsimni',
      '별내': 'byeollae', '해돋이': 'haedoji', '좋고': 'joko', '놓다': 'nota', '낳지': 'nachi', '묵호': 'mukho',
      '집현전': 'jiphyeonjeon', '압구정': 'apgujeong', '낙동강': 'nakdonggang', '죽변': 'jukbyeon', '울산': 'ulsan',
      '팔당': 'paldang', '샛별': 'saetbyeol', '독도': 'dokdo', '경복궁': 'gyeongbokgung', '불국사': 'bulguksa',
      '속리산': 'songnisan', '청량리': 'cheongnyangni', '촉석루': 'chokseongnu', '의정부시': 'uijeongbusi', '광희문': 'gwanghuimun',
    });
  });

  test('conjoining jamo and lone compatibility jamo', () => {
    assert.equal(romanize('\u1112\u1161\u11ab\u1100\u1173\u11af', 'ko'), 'hangeul');
    assert.equal(romanize('ㅋㅋㅋ ㅠㅠ', 'ko'), 'kkk yuyu');
  });

  test('the style does not change Hangul', () => {
    assert.equal(romanize('감사합니다', 'ko', { style: 'iso' }), 'gamsahamnida');
  });
});

describe('Kana: Hepburn', () => {
  test('hiragana', () => {
    expectAll('ja', {
      'ありがとう': 'arigatou',
      'さようなら': 'sayounara',
      'おはよう': 'ohayou',
      'すし': 'sushi',
      'ふじさん': 'fujisan',
      'えんぴつ': 'enpitsu',
      'きょう': 'kyou', // yōon
      'しゃしん': 'shashin',
      'がっこう': 'gakkou', // sokuon
      'ざっし': 'zasshi',
      'まっちゃ': 'matcha',
      'しんや': "shin'ya", // ん before y
      'じゅんいち': "jun'ichi", // ん before a vowel
    });
  });

  test('katakana, the long vowel mark, loanword digraphs, half-width forms', () => {
    expectAll('ja', {
      'ラーメン': 'raamen',
      'コーヒー': 'koohii',
      'ニッポン': 'nippon',
      'チョコレート': 'chokoreeto',
      'ファイル': 'fairu',
      'パーティー': 'paatii',
      'ヴァイオリン': 'vaiorin',
      'ｶﾀｶﾅ': 'katakana',
      'か\u3099っこう': 'gakkou', // combining voicing mark
    });
  });

  test('the particle は is read wa in greetings and after a word', () => {
    expectAll('ja', { 'こんにちは': 'konnichiwa', 'こんばんは': 'konbanwa', 'はい': 'hai', 'はは': 'haha' });
    assert.equal(romanize('私は学生です', 'ja'), '私wa学生desu'); // kanji stay: reading them needs a dictionary
  });

  test('iso: macrons for long vowels', () => {
    expectAll('ja', { 'ありがとう': 'arigatō', 'とうきょう': 'tōkyō', 'ラーメン': 'rāmen', 'コーヒー': 'kōhī', 'すし': 'sushi' }, { style: 'iso' });
  });
});

describe('Arabic script (approximate)', () => {
  test('unvowelled Arabic: consonants plus the long vowels', () => {
    expectAll('ar', { 'سلام': 'slaam', 'كتاب': 'ktaab', 'الكتاب': 'al-ktaab', 'مرحبا': 'mrhbaa', 'يوم': 'yoom', 'علي': 'alee', 'شكرا': 'shkraa' });
  });

  test('vowelled Arabic is read exactly', () => {
    expectAll('ar', { 'مَرْحَبًا': 'marhaban', 'السَّلَامُ عَلَيْكُمْ': 'as-salaamu alaykum', 'كِتَابٌ': 'kitaabun', 'مُحَمَّد': 'muhammad', 'يَوْم': 'yawm' });
  });

  test('Persian: single long vowels, v, silent final he, ZWNJ', () => {
    expectAll('fa', { 'سلام': 'slam', 'ایران': 'iran', 'خوب': 'khub', 'دوست': 'dust', 'خانه': 'khane', 'این': 'in', 'می‌خواهم': 'mikhvahm', 'چطور': 'chtur' });
  });

  test('Urdu: retroflex and aspirate letters, ے, nasal ں', () => {
    expectAll('ur', { 'آپ کیسے ہیں': 'aap keese heen', 'پاکستان': 'paakstaan', 'اردو': 'ardo', 'بھارت': 'bhaart', 'شکریہ': 'shkreea', 'ہے': 'he', 'لڑکا': 'lrkaa' });
  });

  test('without a language, distinctive letters choose the reading', () => {
    assert.equal(romanize('یہ کتاب ہے'), romanize('یہ کتاب ہے', 'ur'));
    assert.equal(romanize('این کتاب است'), romanize('این کتاب است', 'fa'));
    assert.equal(romanize('هذا كتاب'), romanize('هذا كتاب', 'ar'));
  });

  test('digits and punctuation of the script become ASCII', () => {
    assert.equal(romanize('٣٫٥', 'ar'), '3.5');
    assert.equal(romanize('۱۲۳۴', 'fa'), '1234');
    assert.equal(romanize('سلام، خوب؟', 'fa'), 'slam, khub?');
    assert.equal(romanize('ہے۔', 'ur'), 'he.');
  });

  test('iso: diacritics and long vowels with macrons', () => {
    expectAll('ar', { 'كتاب': 'ktāb', 'شكرا': 'škrā', 'مَرْحَبًا': 'marḥaban', 'عربي': 'ʿrbī' }, { style: 'iso' });
  });

  test('presentation forms and tatweel are folded', () => {
    assert.equal(romanize('ﺳﻼﻡ', 'ar'), 'slaam');
    assert.equal(romanize('ســـلام', 'ar'), 'slaam');
  });

  test('the output is plain left-to-right Latin', () => {
    for (const [lang, text] of [['ar', 'مرحبا بالعالم'], ['ur', 'آپ کا شکریہ'], ['fa', 'خیلی ممنون']]) {
      assert.match(romanize(text, lang), /^[a-z' -]+$/, text);
    }
  });
});

describe('Hebrew (approximate)', () => {
  test('unpointed: consonants and vowel letters', () => {
    expectAll('he', { 'שלום': 'shlom', 'תודה': 'toda', 'בוקר טוב': 'bokr tov', 'אני': 'ani', 'אתה': 'ata', 'היא': 'hi', 'כן': 'kn', 'עברית': 'avrit' });
  });

  test('pointed text is read with its vowels', () => {
    expectAll('he', { 'שָׁלוֹם': 'shalom', 'תּוֹדָה': 'toda', 'שִׁיר': 'shir', 'בַּיִת': 'bayit' });
  });

  test('iso is consonant for consonant', () => {
    expectAll('he', { 'שלום': 'šlwm', 'ישראל': 'yšrʾl' }, { style: 'iso' });
    assert.match(romanize('שלום עולם', 'he'), /^[a-z ]+$/);
  });
});

describe('what romanize leaves alone', () => {
  test('Han and Thai are returned unchanged', () => {
    assert.equal(romanize('你好，世界', 'zh'), '你好，世界');
    assert.equal(romanize('สวัสดีครับ ๑๒๓', 'th'), 'สวัสดีครับ ๑๒๓');
    assert.equal(romanize('漢字', 'ja', { style: 'iso' }), '漢字');
  });

  test('Latin text is returned byte for byte, in both styles', () => {
    const samples = ['Hello, world!', 'Déjà vu — 100% naïve café №5', 'Đoković čaša', 'Tiếng Việt', 'İstanbul ığdır', 'e\u0301 (decomposed)', 'a\u200db'];
    for (const sample of samples) {
      assert.equal(romanize(sample, 'en'), sample);
      assert.equal(romanize(sample, 'hi', { style: 'iso' }), sample);
    }
  });

  test('romanising twice changes nothing more', () => {
    const samples = [
      ['hi', 'आप कैसे हैं? मैं ठीक हूँ।'], ['ta', 'வணக்கம்'], ['ru', 'Здравствуйте'], ['sr', 'Ђоковић'], ['el', 'Ευχαριστώ'],
      ['ko', '감사합니다'], ['ja', 'ありがとう'], ['ar', 'السَّلَامُ عَلَيْكُمْ'], ['he', 'שלום'], ['bn', 'ধন্যবাদ'],
    ];
    for (const [lang, text] of samples) {
      for (const style of /** @type {const} */ (['simple', 'iso'])) {
        const once = romanize(text, lang, { style });
        assert.equal(romanize(once, lang, { style }), once, `${lang} ${style}`);
      }
    }
  });

  test('ASCII digits, punctuation, symbols and emoji pass through', () => {
    assert.equal(romanize('मुझे 2 किलो आलू चाहिए, ₹५०० में? 😀👍🏽 👨‍👩‍👧 OK!', 'hi'), 'mujhe 2 kilo aalu chaahie, ₹500 men? 😀👍🏽 👨‍👩‍👧 OK!');
    assert.equal(romanize('❤️ नमस्ते ❤️', 'hi'), '❤️ namaste ❤️');
    assert.equal(romanize('(धन्यवाद) — "नमस्ते"… 50% #1', 'hi'), '(dhanyavaad) — "namaste"… 50% #1');
  });

  test('native digits become 0-9 and the danda a full stop', () => {
    assert.equal(romanize('१२३ ৪৫৬ ੭੮੯ ૧૨૩ ୪୫୬ ௭௮௯ ౧౨౩ ೪೫೬ ൭൮൯ ෦෧෨'), '123 456 789 123 456 789 123 456 789 012');
    assert.equal(romanize('मैं भारत जा रहा हूँ। ठीक है॥', 'hi'), 'main bhaarat ja raha hoon. theek hai.');
  });
});

describe('mixed-script text', () => {
  test('each run is read in its own script', () => {
    assert.equal(
      romanize('Delhi से मुंबई 1,400 km दूर है। Привет, 안녕, ありがとう, Ευχαριστώ, 你好, สวัสดี!', 'hi'),
      'Delhi se mumbai 1,400 km door hai. Privet, annyeong, arigatou, Efcharisto, 你好, สวัสดี!',
    );
  });

  test('code-switched Hindi keeps its English words', () => {
    assert.equal(romanize('मेरा WhatsApp नंबर 98765 है', 'hi'), 'mera WhatsApp nambar 98765 hai');
  });

  test('right-to-left and left-to-right runs in one line', () => {
    assert.equal(romanize('Hello שלום world سلام 123', 'ar'), 'Hello shlom world slaam 123');
  });

  test('the language applies only to runs of its script', () => {
    // Ukrainian text inside a Hindi message: the Devanagari is read as Hindi, the Cyrillic by its letters.
    assert.equal(romanize('कमल — Київ', 'hi'), 'kamal — Kyiv');
  });
});

describe('robustness', () => {
  test('empty and non-string input give an empty string', () => {
    for (const input of ['', null, undefined, 42, {}, []]) assert.equal(romanize(/** @type {any} */ (input), 'hi'), '');
  });

  test('unknown options fall back to the simple style', () => {
    assert.equal(romanize('नमस्ते', 'hi', /** @type {any} */ ({ style: 'fancy' })), 'namaste');
    assert.equal(romanize('नमस्ते', 'hi', null), 'namaste');
    assert.equal(romanize('नमस्ते', /** @type {any} */ (7)), 'namaste');
  });

  test('unassigned code points, lone surrogates and stray marks never throw', () => {
    const odd = [
      '\u0378', '\u0984', '\u0a04', '\u0b84', '\u0d80', '\u{e0fff}', '\ud800', '\udc00', '\ufffe', '\u0000',
      '\u094d', '\u093c', '\u093e\u093e', '\u0902', '\u0a71', '\u0d4d', '\u3099', '\u30fc', 'っ', 'ー', '\u0651', '\u05bc', '\u200d\u200c',
      'क\u0378ख', 'नम\u{10ffff}स्ते', 'क्', 'क़्', '्क', 'ｯ', 'ㅎ', '\u1100',
    ];
    for (const text of odd) {
      for (const style of /** @type {const} */ (['simple', 'iso'])) {
        assert.equal(typeof romanize(text, 'hi', { style }), 'string', JSON.stringify(text));
        assert.equal(typeof romanize(`अ${text}ب${text}か`, undefined, { style }), 'string', JSON.stringify(text));
      }
    }
  });

  test('every code point of the handled blocks can be romanised on its own and in context', () => {
    const blocks = [[0x0370, 0x052f], [0x0590, 0x06ff], [0x0900, 0x0dff], [0x1100, 0x11ff], [0x3040, 0x30ff], [0xac00, 0xac80], [0xfb1d, 0xfefc], [0xff66, 0xff9f]];
    for (const [from, to] of blocks) {
      for (let cp = from; cp <= to; cp += 1) {
        const ch = String.fromCodePoint(cp);
        assert.equal(typeof romanize(ch), 'string');
        assert.equal(typeof romanize(ch + ch + 'a' + ch, 'xx', { style: 'iso' }), 'string');
      }
    }
  });

  test('the result is deterministic and NFC', () => {
    const text = 'कृष्ण ने ज़रूर कहा: "Ευχαριστώ, спасибо, 감사합니다"';
    const first = romanize(text, 'hi', { style: 'iso' });
    assert.equal(romanize(text, 'hi', { style: 'iso' }), first);
    assert.equal(first, first.normalize('NFC'));
  });

  test('long input stays linear enough to use on a live transcript', () => {
    const text = 'आप कैसे हैं? мы идём домой. 안녕하세요. '.repeat(2000);
    const started = performance.now();
    const out = romanize(text, 'hi');
    assert.ok(out.startsWith('aap kaise hain? my idyom domoy. annyeonghaseyo. '));
    assert.ok(performance.now() - started < 2000, 'romanising ~80k characters took too long');
  });
});
