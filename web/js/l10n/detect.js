/**
 * Script bridge, part 1: which writing system is this text in, and which language is it most likely to be?
 *
 * Pure, offline and deterministic. Everything here is a heuristic meant to route text before an engine answers
 * (which side of a conversation spoke, whether a romanised line is worth showing); engines refine the result.
 *
 * - Scripts come from the Unicode Script property; Common and Inherited code points (digits, punctuation, emoji,
 *   combining marks) carry no vote.
 * - Languages come from the script first, then from letters that only some languages of that script use, then from
 *   small function-word profiles. Function words are only used for scripts that separate words with spaces.
 */

/** ISO 15924 codes, most frequent first so that the per-character lookup usually stops early. */
const SCRIPTS = (
  'Latn Deva Arab Cyrl Hani Hira Kana Hang Beng Guru Gujr Orya Taml Telu Knda Mlym Sinh Hebr Grek Thai ' +
  'Laoo Khmr Mymr Tibt Geor Armn Ethi Thaa Syrc Nkoo Mong Olck Mtei Adlm Rohg Cher Cans Tfng Java Bali Sund Bopo Yiii ' +
  'Aghb Ahom Armi Avst Bamu Bass Batk Berf Bhks Brah Brai Bugi Buhd Cakm Cari Cham Chrs Copt Cpmn Cprt Diak Dogr Dsrt ' +
  'Dupl Egyp Elba Elym Gara Glag Gong Gonm Goth Gran Gukh Hano Hatr Hluw Hmng Hmnp Hung Ital Jurc Kali Kawi Khar Khoj ' +
  'Kits Krai Kthi Lana Lepc Limb Lina Linb Lisu Lyci Lydi Mahj Maka Mand Mani Marc Medf Mend Merc Mero Modi Mroo Mult ' +
  'Nagm Nand Narb Nbat Newa Nshu Ogam Onao Orkh Osge Osma Ougr Palm Pauc Pcun Perm Phag Phli Phlp Phnx Plrd Prti Rjng ' +
  'Runr Samr Sarb Saur Seal Sgnw Shaw Shrd Sidd Sidt Sind Sogd Sogo Sora Soyo Sunu Sylo Tagb Takr Tale Talu Tang Tavt ' +
  'Tayo Tglg Tirh Tnsa Todr Tols Toto Tutg Ugar Vaii Vith Wara Wcho Xpeo Xsux Yezi Zanb'
).split(' ');

/** Scripts written right-to-left (CLDR script metadata). */
const RTL_SCRIPTS = new Set((
  'Arab Hebr Adlm Armi Avst Chrs Cprt Elym Gara Hatr Hung Khar Lydi Mand Mani Mend Merc Mero Narb Nbat Nkoo Orkh Ougr ' +
  'Palm Phli Phlp Phnx Prti Rohg Samr Sarb Sidt Sogd Sogo Syrc Thaa Yezi'
).split(' '));

const NO_SCRIPT = /^[\p{Script=Zyyy}\p{Script=Zinh}\p{Script=Zzzz}]$/u;

/** @type {Map<string, RegExp|null>} compiled lazily; null when this engine's Unicode data predates the script */
const SCRIPT_TESTS = new Map();

/** @param {string} code @returns {RegExp|null} */
function scriptTest(code) {
  let test = SCRIPT_TESTS.get(code);
  if (test === undefined) {
    try { test = new RegExp(`^\\p{Script=${code}}$`, 'u'); } catch { test = null; }
    SCRIPT_TESTS.set(code, test);
  }
  return test;
}

/**
 * Script of one code point, or null when it has none of its own (Common, Inherited, unassigned).
 * @param {string} ch   a single code point
 * @param {string|null} [hint]  script of the previous character: runs make this the usual answer
 * @returns {string|null}
 */
function scriptOfChar(ch, hint) {
  const cp = ch.codePointAt(0);
  if (cp < 0x80) return (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) ? 'Latn' : null;
  if (hint && scriptTest(hint)?.test(ch)) return hint;
  if (NO_SCRIPT.test(ch)) return null;
  for (const code of SCRIPTS) {
    if (code !== hint && scriptTest(code)?.test(ch)) return code;
  }
  return null;
}

/**
 * @param {string} text
 * @returns {Map<string, number>} code points per script, in order of first appearance
 */
function countScripts(text) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  let hint = null;
  for (const ch of text) {
    const script = scriptOfChar(ch, hint);
    if (!script) continue;
    counts.set(script, (counts.get(script) ?? 0) + 1);
    hint = script;
  }
  return counts;
}

/**
 * Scripts used in the text with their share of the script-bearing code points, largest first
 * (ties keep the order of first appearance).
 * @param {string} text
 * @returns {{script: string, share: number}[]}
 */
export function scriptsIn(text) {
  const counts = countScripts(typeof text === 'string' ? text : '');
  let total = 0;
  for (const n of counts.values()) total += n;
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .map(([script, n]) => ({ script, share: n / total }));
}

/**
 * Dominant script of the text as an ISO 15924 code; 'Zyyy' when nothing in it belongs to a script
 * (empty, digits, punctuation, emoji).
 * @param {string} text
 * @returns {string}
 */
export function scriptOf(text) {
  return scriptsIn(text)[0]?.script ?? 'Zyyy';
}

/**
 * @param {string} script ISO 15924 code (case-insensitive)
 * @returns {boolean}
 */
export function isRtlScript(script) {
  if (typeof script !== 'string' || script.length !== 4) return false;
  return RTL_SCRIPTS.has(script[0].toUpperCase() + script.slice(1).toLowerCase());
}

/* ------------------------------------------------------------------------------------------------------------------
 * Language guessing
 * ---------------------------------------------------------------------------------------------------------------- */

/**
 * Languages natively written in each writing system, most likely first: the first entry is the answer when nothing
 * else decides. 'Jpan' (kana, with or without kanji) and 'Kore' (hangul, with or without hanja) are the mixed
 * writing systems of Japanese and Korean; 'Hani' is text in Han characters only.
 * @type {Record<string, string[]>}
 */
const SYSTEM_LANGUAGES = {
  Latn: ['en', 'es', 'fr', 'de', 'it', 'pt', 'id', 'tr', 'vi', 'nl', 'sw'],
  Deva: ['hi', 'mr', 'ne', 'sa', 'kok', 'mai', 'bho', 'doi', 'brx', 'awa', 'mag', 'raj', 'hne', 'new', 'sd', 'ks'],
  Beng: ['bn', 'as', 'mni'],
  Guru: ['pa'], Gujr: ['gu'], Orya: ['or'], Taml: ['ta'], Telu: ['te'], Knda: ['kn', 'tcy'], Mlym: ['ml'], Sinh: ['si'],
  Arab: ['ar', 'fa', 'ur', 'ps', 'sd', 'ckb', 'ug', 'ks', 'pa'],
  Hebr: ['he', 'yi'],
  Cyrl: ['ru', 'uk', 'bg', 'sr', 'be', 'mk', 'kk', 'ky', 'mn', 'tg'],
  Grek: ['el'], Hani: ['zh', 'yue', 'ja', 'ko'], Jpan: ['ja'], Kore: ['ko'],
  Thai: ['th'], Laoo: ['lo'], Khmr: ['km'], Mymr: ['my'], Tibt: ['bo', 'dz'], Geor: ['ka'], Armn: ['hy'],
  Ethi: ['am', 'ti'], Thaa: ['dv'], Olck: ['sat'], Mtei: ['mni'], Syrc: ['syr'], Nkoo: ['nqo'], Mong: ['mn'],
  Tfng: ['zgh'], Cher: ['chr'], Cans: ['iu'], Adlm: ['ff'], Rohg: ['rhg'], Java: ['jv'], Yiii: ['ii'],
};

/** Writing systems that combine scripts: once the anchor scripts are present enough, Han characters belong to them. */
const MIXED_SYSTEMS = [
  { system: 'Jpan', anchors: ['Hira', 'Kana'] },
  { system: 'Kore', anchors: ['Hang'] },
];
/** A lone kana or hangul letter inside Chinese text (の is used decoratively) does not make it Japanese or Korean. */
const MIN_ANCHOR_SHARE = 0.1;

/** Latin words are routinely embedded in other scripts (brands, acronyms), rarely the reverse: a Latin letter counts less. */
const LATIN_WEIGHT = 0.4;

/** How sure the script alone makes us of the default language when several languages share it. */
const DEFAULT_PRIOR = { Deva: 0.75, Hani: 0.7, Cyrl: 0.6, Arab: 0.5 };
const SHARED_SCRIPT_PRIOR = 0.85;
const SINGLE_LANGUAGE_CERTAINTY = 0.95;
const SINGLE_CANDIDATE_CERTAINTY = 0.9;

const LETTER_WEIGHT = 1;
const WORD_WEIGHT = 2;
/** Added to the denominator of the evidence ratio so that one stray hit is not certainty. */
const EVIDENCE_SMOOTHING = 1;

const VIETNAMESE_LETTERS = 'ăđơư' + String.fromCodePoint(...Array.from({ length: 0x1ef9 - 0x1ea0 + 1 }, (_, i) => 0x1ea0 + i));

/**
 * Evidence within a writing system. `letters` are characters that only some languages of the script use;
 * `words` are frequent function words (case-folded, space separated); `prefixes` are word beginnings.
 * A feature listed by several languages is split between them, so only distinctive features move the result.
 * `romanised` marks a language profiled outside its own script: it needs positive evidence to be chosen.
 * @typedef {{lang: string, letters?: string, words?: string, prefixes?: string, romanised?: boolean}} Profile
 * @type {Record<string, Profile[]>}
 */
const PROFILES = {
  Latn: [
    { lang: 'en', words: 'the of and to in is you that it for was on are with as this be have from not what how where when i my your we they do can please thank thanks hello yes good morning am' },
    { lang: 'es', letters: 'ñ¿¡áéíóúü', words: 'el la de que y en un una es no los las por con para se su lo como más pero está muy gracias hola buenos días cómo estás dónde qué favor sí yo tú usted bien mi tu del al' },
    { lang: 'fr', letters: 'àâçèéêëîïôùûœ', words: "le la les de des du et un une est que qui dans pour pas ne je tu il elle nous vous ce cette au aux avec sur mais ou où merci bonjour bonsoir oui non comment ça va très bien plaît suis c'est j'ai n'est" },
    { lang: 'de', letters: 'äöüß', words: 'der die das und ist nicht ich du sie es ein eine zu den mit für auf dem von wir ihr was wie wo danke bitte guten morgen tag hallo ja nein auch aber oder wenn sind haben habe bin sehr gut mir mich dir' },
    { lang: 'it', letters: 'àèéìòù', words: 'il lo la i gli le di che e è un una per non con sono come ma più mi ti si ci del della al alla nel grazie ciao buongiorno buonasera sì no prego dove cosa questo questa molto bene sto stai io tu lei noi' },
    { lang: 'pt', letters: 'ãõáâàçéêíóôú', words: 'o a os as de do da dos das que e é em um uma para não com por se mais mas como está eu você ele ela nós meu minha seu sua obrigado obrigada olá bom dia boa tarde noite sim onde muito bem no na ao isso isto tudo' },
    { lang: 'id', words: 'yang dan di ke dari ini itu untuk dengan tidak ada saya kamu anda apa akan pada juga sudah bisa terima kasih selamat pagi siang malam bagaimana kabar baik tolong maaf berapa mana' },
    { lang: 'tr', letters: 'ığşçöü', words: 've bir bu için ile de da ne mi mı çok var yok ben sen biz siz evet hayır teşekkür ederim merhaba nasılsın nasıl lütfen iyi günaydın değil ama gibi daha kadar' },
    { lang: 'vi', letters: VIETNAMESE_LETTERS, words: 'là của và không có tôi bạn này được cho người với một những các ở đã sẽ rất cảm ơn xin chào gì như khi thì anh chị em' },
    { lang: 'nl', words: 'de het een en van ik je jij u niet dat is op te voor met zijn er maar ook naar wat hoe waar goed dank bedankt alstublieft hallo ja nee goedemorgen dit die aan bij nog wel geen heb ben we wij ze mijn jouw' },
    { lang: 'sw', words: 'na ya wa kwa ni za la katika hii huu hiyo yake sana asante habari ndiyo hapana tafadhali karibu nzuri mimi wewe yeye sisi hakuna pia lakini kama au' },
    // Hindi typed in Latin letters is how most Hindi speakers write online; only unmistakable words are listed.
    { lang: 'hi', romanised: true, words: 'hai hain nahi nahin kya aap tum mein aur yeh woh kaise kaisa kyun kyon kahan rahi rahe tha thi hoon mujhe tumhe accha achha theek thik bahut kuch lekin abhi meri apna karo karna gaya bhi ji haan namaste dhanyavaad shukriya kripya aapka aapko' },
  ],
  Deva: [
    { lang: 'hi', words: 'है हैं का की के में और नहीं से को यह वह था थी हूँ हूं क्या आप तुम मैं हम भी पर कि जो तो ही एक कर रहा रही रहे कैसे लिए कुछ बहुत' },
    { lang: 'mr', letters: 'ळ', words: 'आहे आहेत आणि नाही मी तू तुम्ही आम्ही काय कसे कसा कशी हे ही तो ती ते या च्या ला होते होता होती माझे माझा माझी तुमचे तुझे पण मला तुला आपण करा झाले असे म्हणून किंवा खूप येथे कुठे' },
    { lang: 'ne', words: 'छ छन् छु हो होइन र मा को लाई हुन्छ गर्नुहोस् गर्छ भयो थियो तपाईं तपाईंलाई म हामी तिमी के कस्तो छैन पनि यो त्यो मेरो तपाईंको नाम राम्रो धेरै कहाँ किन गर्न भने तर अनि सँग बाट देखि' },
    { lang: 'sa', words: 'अस्ति च न एव इति अहम् त्वम् भवति सः किम् तत् अपि हि तु' },
  ],
  Beng: [
    { lang: 'bn', letters: 'র', words: 'আমি তুমি আপনি এবং না কি কী আছে হয় করে এই সে তার আমার ধন্যবাদ কেমন আছেন ভালো' },
    { lang: 'as', letters: 'ৰৱ', words: 'আৰু মই আপুনি নহয় কৰে কৰক আছে এই কি' },
  ],
  Arab: [
    { lang: 'ar', letters: 'ةىكيأإؤ', prefixes: 'ال', words: 'في من على إلى الى هذا هذه أن ان ما لا هل هو هي أنا انا مع عن كان التي الذي ذلك كل شكرا مرحبا نعم كيف أين يا و' },
    { lang: 'fa', letters: 'پچژگکی', words: 'است این که را می برای با از در به هم آن شما من ما او هستم هست نیست بود شد خیلی ممنون سلام لطفا چه کجا چطور بله نه و' },
    { lang: 'ur', letters: 'پچژگکیٹڈڑںےہھۓ', words: 'ہے ہیں میں کے کی کا کو سے نے اور یہ وہ آپ تم ہم نہیں کیا کیسے ہوں تھا تھی پر بھی تو جو شکریہ جی ہاں' },
    { lang: 'ps', letters: 'پچژګکيیټډړڼښږڅځېۍ', words: 'دی ده په کې څه زه ته هغه دا نه يم يې کوي شته مننه ستاسو زما څنګه' },
    { lang: 'sd', letters: 'پچڄڃڇٺٽٿڀٻڏڊڌڍڻڳڱڦڪکگيھ۾۽ڙ', words: 'آهي آهن ۾ ۽ جو جي کي مان توهان نه ڇا هي اهو ٿو ٿي' },
    { lang: 'ckb', letters: 'پچژگکیڕڵۆێەڤ' },
    { lang: 'ug', letters: 'پچژگكيىۇۈۆۋېەڭھ' },
    { lang: 'ks', letters: 'پچگکیٹڈڑںےہھۄؠٲٳ' },
  ],
  Hebr: [
    { lang: 'he', words: 'של את לא על הוא היא אני זה עם כי גם מה יש אין אבל או תודה שלום כן' },
    { lang: 'yi', letters: 'ײױװ', words: 'איז און דער די דאָס פֿון מיט נישט איך דו וואָס אַ' },
  ],
  Cyrl: [
    { lang: 'ru', letters: 'ыэёъ', words: 'и в не на я что он с как это по но они мы вы ты она так его за от у же бы да нет спасибо привет здравствуйте пожалуйста где когда почему хорошо меня тебя есть был быть для или если' },
    { lang: 'uk', letters: 'іїєґ', words: 'і в не на я що він з як це та але вони ми ви ти вона так його за від у ж б ні дякую привіт будь ласка де коли чому добре мене тебе є був бути для або якщо й' },
    { lang: 'bg', letters: 'ъ', words: 'е са се да не че това този как какво съм си ще от по до като или но много благодаря здравей добър ден моля аз ти той тя ние вие те къде няма има и на в с за' },
    { lang: 'sr', letters: 'јљњћђџ', words: 'је и у на да се сам си смо не за од са што како где хвала здраво добар дан молим ја ти он она ми ви они ово то али или' },
    { lang: 'be', letters: 'ўіэыё', words: 'і не на што як гэта дзякуй калі так' },
    { lang: 'mk', letters: 'ѓќѕјљњџ', words: 'и на во да се е не со за од што како каде благодарам здраво' },
    { lang: 'kk', letters: 'әғқңөұүһі' },
    { lang: 'ky', letters: 'ңөү' },
    { lang: 'mn', letters: 'өү' },
    { lang: 'tg', letters: 'ғӣқӯҳҷ' },
  ],
  Hani: [
    { lang: 'yue', letters: '嘅咗喺嚟冇佢哋嗰咁乜嘢啲唔咩㗎喇噉睇瞓攞諗' },
    // Kanji forms and kokuji that Chinese does not use: Japanese written without any kana.
    { lang: 'ja', letters: '々円気駅読売広楽経済営変団対応図歳沢択込畑峠枠働' },
  ],
};

/** High-frequency characters that differ between Simplified and Traditional Chinese (same order in both strings). */
const HAN_VARIANT_MARKERS = {
  Hans: '们这国说时会来为个对学么还没过后开问请谢吗见东车电话语认识让给现样点欢爱买卖钱饭馆',
  Hant: '們這國說時會來為個對學麼還沒過後開問請謝嗎見東車電話語認識讓給現樣點歡愛買賣錢飯館',
};

/** Script subtags (explicit or likely) that stand for a writing system rather than one Unicode script. */
const SUBTAG_SYSTEMS = { Hans: ['Hani'], Hant: ['Hani'], Hanb: ['Hani'], Jpan: ['Jpan', 'Hani'], Kore: ['Kore', 'Hani'], Hira: ['Jpan'], Kana: ['Jpan'], Hang: ['Kore'] };

/**
 * @typedef {{lang: string, letters: Set<string>, words: Set<string>, prefixes: string[], romanised: boolean}} CompiledProfile
 * @type {Map<string, CompiledProfile[]>}
 */
const COMPILED = new Map();

/** @param {string} system @returns {CompiledProfile[]} */
function profilesFor(system) {
  let compiled = COMPILED.get(system);
  if (!compiled) {
    compiled = (PROFILES[system] ?? []).map((p) => ({
      lang: p.lang,
      letters: new Set(p.letters ?? ''),
      words: new Set(p.words ? p.words.normalize('NFC').split(' ') : []),
      prefixes: p.prefixes ? p.prefixes.split(' ') : [],
      romanised: Boolean(p.romanised),
    }));
    COMPILED.set(system, compiled);
  }
  return compiled;
}

/**
 * Case-fold without knowing the language: lower-case in the root locale and undo the dotted i that İ leaves behind.
 * @param {string} text
 */
function fold(text) {
  return text.toLocaleLowerCase('und').replace(/i\u0307/g, 'i');
}

/** Words of a space-separated script (letters, marks, digits, inner apostrophes and joiners). @param {string} folded */
function wordsOf(folded) {
  return folded
    .replace(/\u2019/g, "'")
    .split(/[^\p{L}\p{M}\p{Nd}'\u200c\u200d]+/u)
    .map((w) => w.replace(/^'+|'+$/g, ''))
    .filter(Boolean);
}

/**
 * Group script counts into writing systems and order them by how likely they are to carry the language.
 * @param {Map<string, number>} counts
 * @returns {{system: string, clarity: number}[]} clarity = this system's share of the (weighted) evidence
 */
function writingSystems(counts) {
  const pending = new Map(counts);
  /** @type {Map<string, number>} */
  const systems = new Map();
  let han = pending.get('Hani') ?? 0;
  for (const { system, anchors } of MIXED_SYSTEMS) {
    let anchored = 0;
    for (const script of anchors) { anchored += pending.get(script) ?? 0; pending.delete(script); }
    if (!anchored) continue;
    if (han && anchored / (anchored + han) >= MIN_ANCHOR_SHARE) { anchored += han; han = 0; }
    systems.set(system, anchored);
  }
  pending.delete('Hani');
  if (han) systems.set('Hani', han);
  for (const [script, n] of pending) systems.set(script, n);

  const weighted = [...systems].map(([system, n]) => ({ system, weight: system === 'Latn' ? n * LATIN_WEIGHT : n }));
  const total = weighted.reduce((sum, s) => sum + s.weight, 0);
  return weighted
    .sort((a, b) => b.weight - a.weight)
    .map(({ system, weight }) => ({ system, clarity: weight / total }));
}

/**
 * @typedef {{tag: string, base: string, systems: Set<string>, variant: string|null}} Candidate
 * @param {string} tag BCP-47-ish tag: 'hi', 'pt-BR', 'zh-Hant', 'sr-Latn'
 * @returns {Candidate|null}
 */
function parseCandidate(tag) {
  if (typeof tag !== 'string') return null;
  const parts = tag.trim().replace(/_/g, '-').split('-');
  const base = parts[0].toLowerCase();
  if (!/^[a-z]{2,3}$/.test(base)) return null;
  let subtag = parts.slice(1).find((p) => /^[A-Za-z]{4}$/.test(p)) ?? null;
  if (subtag) subtag = subtag[0].toUpperCase() + subtag.slice(1).toLowerCase();
  /** @type {Set<string>} */
  const systems = new Set();
  const add = (script) => { for (const s of SUBTAG_SYSTEMS[script] ?? [script]) systems.add(s); };
  let likely = null;
  try { likely = new Intl.Locale(parts.join('-')).maximize().script ?? null; } catch { /* not a valid tag: tables only */ }
  if (subtag) add(subtag);
  else {
    for (const [system, langs] of Object.entries(SYSTEM_LANGUAGES)) if (langs.includes(base)) systems.add(system);
    if (likely) add(likely);
    if (!systems.size) systems.add('Latn');
  }
  const variant = [subtag, likely].find((s) => s === 'Hans' || s === 'Hant') ?? null;
  return { tag, base, systems, variant };
}

/**
 * Letter and function-word evidence for each profiled language of `system` that is in `langs`.
 * @param {string} folded case-folded NFC text
 * @param {string} system
 * @param {Set<string>} langs
 * @returns {Map<string, {score: number, words: number}>}
 */
function gatherEvidence(folded, system, langs) {
  const profiles = profilesFor(system).filter((p) => langs.has(p.lang));
  /** @type {Map<string, {score: number, words: number}>} */
  const tally = new Map(profiles.map((p) => [p.lang, { score: 0, words: 0 }]));
  if (!profiles.length) return tally;
  /** @param {CompiledProfile[]} matches @param {number} weight @param {boolean} isWord */
  const credit = (matches, weight, isWord) => {
    for (const p of matches) {
      const entry = tally.get(p.lang);
      entry.score += weight / matches.length;
      if (isWord) entry.words += 1;
    }
  };
  for (const ch of folded) {
    const matches = profiles.filter((p) => p.letters.has(ch));
    if (matches.length) credit(matches, LETTER_WEIGHT, false);
  }
  for (const word of wordsOf(folded)) {
    const matches = profiles.filter((p) => p.words.has(word));
    if (matches.length) { credit(matches, WORD_WEIGHT, true); continue; }
    const prefixed = profiles.filter((p) => p.prefixes.some((prefix) => word.length > prefix.length + 1 && word.startsWith(prefix)));
    if (prefixed.length) credit(prefixed, LETTER_WEIGHT, true);
  }
  return tally;
}

/**
 * Pick between candidate tags of the same language that differ only in Han variant (zh-Hans / zh-Hant).
 * @param {Candidate[]} tags @param {string} text
 */
function pickVariant(tags, text) {
  if (tags.length < 2) return tags[0];
  let simplified = 0;
  let traditional = 0;
  for (const ch of text) {
    if (HAN_VARIANT_MARKERS.Hans.includes(ch)) simplified += 1;
    else if (HAN_VARIANT_MARKERS.Hant.includes(ch)) traditional += 1;
  }
  const wanted = traditional > simplified ? 'Hant' : 'Hans';
  return tags.find((c) => c.variant === wanted) ?? tags[0];
}

/**
 * Decide the language of text written in `system`.
 * @param {string} folded
 * @param {string} system
 * @param {string[]} langs       languages to choose from, in default order
 * @param {Set<string>} native   the ones natively written in `system` (the others need positive evidence)
 * @param {boolean} restricted   whether the caller supplied the candidates
 * @returns {{lang: string, certainty: number, method: 'script'|'stopwords'}|null}
 */
function decide(folded, system, langs, native, restricted) {
  const tally = gatherEvidence(folded, system, new Set(langs));
  const ranked = langs
    .map((lang, order) => ({ lang, order, score: tally.get(lang)?.score ?? 0, words: tally.get(lang)?.words ?? 0 }))
    .sort((a, b) => b.score - a.score || a.order - b.order);
  const best = ranked[0];
  if (best.score > 0) {
    const runnerUp = ranked[1]?.score ?? 0;
    let certainty = best.score / (best.score + runnerUp + EVIDENCE_SMOOTHING);
    if (langs.length === 1 && native.has(best.lang)) certainty = Math.max(certainty, SINGLE_CANDIDATE_CERTAINTY);
    const method = langs.length > 1 && best.words > 0 ? 'stopwords' : 'script';
    return { lang: best.lang, certainty, method };
  }
  const fallback = langs.find((lang) => native.has(lang));
  if (!fallback) return null;
  const nativeCount = langs.filter((lang) => native.has(lang)).length;
  if (nativeCount === 1) {
    return { lang: fallback, certainty: restricted ? SINGLE_CANDIDATE_CERTAINTY : SINGLE_LANGUAGE_CERTAINTY, method: 'script' };
  }
  if (restricted) return { lang: fallback, certainty: 1 / nativeCount, method: 'script' };
  // Latin letters alone say too little to name a language.
  if (system === 'Latn') return null;
  return { lang: fallback, certainty: DEFAULT_PRIOR[system] ?? SHARED_SCRIPT_PRIOR, method: 'script' };
}

/**
 * Guess the language of a text offline.
 *
 * Without candidates the answer is a bare language code ('hi', 'zh', 'pt'). With candidates the answer is always one
 * of them, returned exactly as given ('zh-Hant', 'pt-BR'), or null when none of them is written in the text's script.
 * `method` is 'stopwords' when function words decided between languages sharing a script, otherwise 'script'
 * (the script itself, or letters only some of its languages use).
 *
 * @param {string} text
 * @param {string[]|null} [candidates] language tags to choose from; empty or missing = unrestricted
 * @returns {{lang: string, confidence: number, method: 'script'|'stopwords'}|null}
 */
export function guessLanguage(text, candidates) {
  const normalized = typeof text === 'string' ? text.normalize('NFC') : '';
  const systems = writingSystems(countScripts(normalized));
  if (!systems.length) return null;
  const wanted = Array.isArray(candidates) ? candidates.map(parseCandidate).filter(Boolean) : [];
  const restricted = wanted.length > 0;
  const folded = fold(normalized);

  for (const { system, clarity } of systems) {
    const defaults = SYSTEM_LANGUAGES[system] ?? [];
    const profiled = profilesFor(system).map((p) => p.lang);
    /** @type {string[]} */
    let langs;
    /** @type {Set<string>} */
    let native;
    if (restricted) {
      const fitting = wanted.filter((c) => c.systems.has(system) || profiled.includes(c.base));
      native = new Set(fitting.filter((c) => c.systems.has(system)).map((c) => c.base));
      const bases = [...new Set(fitting.map((c) => c.base))];
      const rank = (lang) => { const i = defaults.indexOf(lang); return i < 0 ? defaults.length : i; };
      langs = bases.sort((a, b) => rank(a) - rank(b));
    } else {
      native = new Set(defaults);
      langs = [...new Set([...defaults, ...profiled])];
    }
    if (!langs.length) continue;
    const verdict = decide(folded, system, langs, native, restricted);
    if (!verdict) continue;
    const lang = restricted
      ? pickVariant(wanted.filter((c) => c.base === verdict.lang), normalized).tag
      : verdict.lang;
    const confidence = Math.round(Math.min(1, Math.max(0, clarity * verdict.certainty)) * 100) / 100;
    return { lang, confidence, method: verdict.method };
  }
  return null;
}
