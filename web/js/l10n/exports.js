/**
 * Subtitles and interchange formats for a session transcript. Pure: no DOM, no network, runs under Node.
 *
 *   wrapLines, buildCues            script-aware subtitle layout and timing
 *   toSrt, toVtt                    subtitle files
 *   toTxt, toCsv, toJson, toTmx     transcript, spreadsheet, archive and translation-memory interchange
 *
 * Layout works on "atoms": text that must stay on one line — a word with the punctuation that clings to it. Atoms
 * come from `Intl.Segmenter` word boundaries, so Hindi conjuncts, Thai words and CJK text are cut only between
 * words and a grapheme cluster is never split. Lines and cues are chosen by one optimiser: the fewest groups that
 * fit, then the least ragged ones, crediting breaks after punctuation and before conjunction-like words.
 *
 * Nothing here rewrites text: apart from collapsing whitespace, what a segment says is what the export says.
 */

/** @typedef {import('../types.js').Segment} Segment */

/**
 * One subtitle. Times are seconds from the start of the session, always a whole number of milliseconds.
 * @typedef {Object} Cue
 * @property {number} index          1-based position
 * @property {number} start
 * @property {number} end
 * @property {string[]} lines
 * @property {string} lang           BCP-47 language of the lines (of the target lines when the cue is bilingual)
 * @property {string[]} [lineLangs]  only on cues that mix two languages: the language of each line, source first
 */

/** @typedef {'target'|'source'|'bilingual'} Which   which side(s) of a segment an export shows */

/** Stands in for "no particular language" wherever Intl needs a locale; never the ambient default. */
const NEUTRAL_LOCALE = 'en';

// ---------------------------------------------------------------------------------------------
// Display width
// ---------------------------------------------------------------------------------------------

/**
 * East Asian Wide and Fullwidth blocks (UAX #11, Unicode 17) as inclusive [first, last] pairs. Together with the
 * emoji property below this reproduces the W/F set of EastAsianWidth.txt exactly; emoji are matched by property so
 * that new ones need no table update.
 */
const WIDE_RANGES = [
  [0x1100, 0x115F],   // Hangul leading consonants
  [0x2329, 0x232A],   // angle brackets
  [0x2630, 0x2637],   // trigrams
  [0x268A, 0x268F],   // digrams
  [0x2E80, 0x303E],   // CJK radicals, ideographic description, CJK symbols and punctuation
  [0x3041, 0x3247],   // kana, bopomofo, Hangul compatibility jamo, enclosed CJK
  [0x3250, 0xA4C6],   // CJK compatibility, unified ideographs (with extension A), Yi
  [0xA960, 0xA97C],   // Hangul jamo extended-A
  [0xAC00, 0xD7A3],   // Hangul syllables
  [0xF900, 0xFAFF],   // CJK compatibility ideographs
  [0xFE10, 0xFE19],   // vertical forms
  [0xFE30, 0xFE6B],   // CJK compatibility forms, small form variants
  [0xFF01, 0xFF60],   // fullwidth ASCII
  [0xFFE0, 0xFFE6],   // fullwidth signs
  [0x16FE0, 0x1B2FB], // Tangut, Khitan, kana supplements, Nushu
  [0x1D300, 0x1D376], // Tai Xuan Jing, counting rods
  [0x1F200, 0x1F265], // enclosed ideographic supplement
  [0x20000, 0x3FFFD], // supplementary ideographic planes
];

const EMOJI = /\p{Emoji_Presentation}/u;

/** A cluster drawn as one emoji: a flag, a keycap, a ZWJ family, or a symbol asked to be an emoji by U+FE0F. */
const EMOJI_CLUSTER = /\p{Emoji_Presentation}|\uFE0F/u;

/** Takes no room of its own: non-spacing and enclosing marks, controls, invisible format characters, conjoining jamo. */
const ZERO_WIDTH = /[\p{Mn}\p{Me}\p{Cc}\p{Default_Ignorable_Code_Point}\u1160-\u11FF\uD7B0-\uD7FF]/u;

/** @param {string} char one code point @returns {boolean} occupies two columns */
function isWide(char) {
  const code = /** @type {number} */ (char.codePointAt(0));
  if (code < 0x1100) return false;
  return WIDE_RANGES.some(([first, last]) => code >= first && code <= last) || EMOJI.test(char);
}

/** @param {string} char one code point @returns {0|1|2} */
function charWidth(char) {
  if (ZERO_WIDTH.test(char)) return 0;
  return isWide(char) ? 2 : 1;
}

/** @param {string} cluster one grapheme cluster @returns {number} */
function clusterWidth(cluster) {
  if (EMOJI_CLUSTER.test(cluster)) return 2;
  let width = 0;
  for (const char of cluster) width += charWidth(char);
  return width;
}

/**
 * Columns a text occupies on screen, the way subtitle limits count them: East Asian wide and fullwidth characters
 * and emoji take two, combining marks and invisible characters none, everything else one. Characters of ambiguous
 * East Asian width count as narrow.
 * @param {string} text
 * @returns {number}
 */
export function displayWidth(text) {
  let width = 0;
  for (const { segment } of segmenter(NEUTRAL_LOCALE, 'grapheme').segment(String(text ?? ''))) width += clusterWidth(segment);
  return width;
}

// ---------------------------------------------------------------------------------------------
// Languages
// ---------------------------------------------------------------------------------------------

/** @type {Map<string, Intl.Segmenter>} */
const segmenters = new Map();

/**
 * @param {string} locale
 * @param {'grapheme'|'word'|'sentence'} granularity
 * @returns {Intl.Segmenter}
 */
function segmenter(locale, granularity) {
  const key = `${granularity} ${locale}`;
  let found = segmenters.get(key);
  if (!found) segmenters.set(key, found = new Intl.Segmenter(locale, { granularity }));
  return found;
}

/** Scripts written right to left. */
const RTL_SCRIPTS = new Set(['Arab', 'Hebr', 'Syrc', 'Thaa', 'Nkoo', 'Adlm', 'Rohg', 'Mand', 'Samr']);

/** @typedef {{tag: string, language: string, rtl: boolean|undefined}} LangInfo   rtl is undefined when unknown */

/** @type {Map<string, LangInfo>} */
const langInfos = new Map();

/**
 * What Intl knows about a language tag. Anything it cannot parse ('auto', '', undefined) gets neutral rules.
 * @param {unknown} lang
 * @returns {LangInfo}
 */
function langInfo(lang) {
  const key = String(lang ?? '');
  let info = langInfos.get(key);
  if (!info) {
    info = { tag: NEUTRAL_LOCALE, language: '', rtl: undefined };
    try {
      const locale = new Intl.Locale(key);
      const script = locale.maximize().script;
      if (locale.language !== 'und') {
        info = { tag: locale.toString(), language: locale.language, rtl: script ? RTL_SCRIPTS.has(script) : undefined };
      }
    } catch { /* not a language tag: keep the neutral rules */ }
    langInfos.set(key, info);
  }
  return info;
}

/** @param {string} words space-separated @returns {Set<string>} */
const wordSet = (words) => new Set(words.normalize('NFC').split(' '));

/** @param {Record<string, string>} table @returns {Record<string, Set<string>>} */
const wordSets = (table) => Object.fromEntries(Object.entries(table).map(([language, words]) => [language, wordSet(words)]));

/**
 * Words that open a phrase — conjunctions, prepositions, articles — by language. A line may well start with one
 * and should not end with one. Lower case, as the word segmenter yields them. Words that are just as often
 * something else (German and Dutch separable verb prefixes, Hindi पर) are left out on purpose.
 */
const PHRASE_OPENERS = wordSets({
  en: 'and but or nor so yet because although though while when where whereas if unless until since that which who whose than as of in on at to by for with from into onto about between during without within against a an the my your his its our their',
  es: 'y e o u ni pero sino que porque aunque cuando donde si mientras como pues de del en a al por para con sin sobre entre hasta desde hacia el la los las un una unos unas mi mis tu tus su sus',
  fr: 'et ou mais donc ni car que qui quand si comme lorsque puisque de du des en à au aux dans par pour sur avec sans sous chez vers entre le la les un une mon ma mes ton ta tes son sa ses notre votre nos vos leur leurs ce cet cette ces',
  de: 'und oder aber denn sondern weil dass wenn als ob obwohl während damit bevor nachdem in im am beim von vom zum zur für über unter gegen ohne der die das den dem des ein eine einen einem einer eines mein dein unser euer',
  it: 'e ed o ma né che perché quando se mentre come di del dello della dei degli delle a al allo alla ai agli alle da dal dalla dai dalle in nel nello nella nei nelle su sul sulla con per tra fra il lo la i gli le un uno una mio mia tuo tua suo sua',
  pt: 'e ou mas nem que porque quando se enquanto como embora de do da dos das em no na nos nas a ao à aos às por para com sem sobre entre até desde o os as um uma uns umas meu minha teu tua seu sua',
  nl: 'en of maar want dus dat omdat als wanneer terwijl hoewel toen van met naar tot zonder tegen tijdens de het een mijn jouw ons onze hun',
  ru: 'и а но или что чтобы потому когда если хотя пока как где в во на с со к ко у о об от до из за по под над при про для без через между',
  uk: 'і й та а але або чи що щоб бо коли якщо хоча як де в у на з із зі до від за по під над при про для без через між',
  pl: 'i a ale lub albo czy że żeby bo ponieważ kiedy gdy jeśli choć jak gdzie w we na z ze do od za po pod nad przy o u dla bez przez między',
  tr: 've veya ya ama fakat ancak çünkü eğer bir',
  id: 'dan atau tetapi tapi karena sebab jika kalau ketika bahwa yang di ke dari pada untuk dengan oleh dalam tanpa sampai hingga',
  vi: 'và hoặc nhưng vì nếu khi mà của ở trong trên với cho từ đến',
  hi: 'और या तथा एवं लेकिन मगर किंतु परंतु बल्कि कि क्योंकि इसलिए ताकि जबकि अगर यदि जब',
  ur: 'اور یا لیکن مگر بلکہ کہ کیونکہ اگر جب تاکہ',
  pa: 'ਅਤੇ ਜਾਂ ਪਰ ਕਿ ਕਿਉਂਕਿ ਜੇ ਜਦੋਂ',
  bn: 'এবং ও আর কিন্তু অথবা বা কারণ তাই যদি যখন যে',
  mr: 'आणि व किंवा परंतु की कारण जर',
  gu: 'અને કે પરંતુ અથવા કારણ જો',
  ta: 'மற்றும் அல்லது ஆனால் ஏனெனில் எனவே ஆகவே',
  te: 'మరియు లేదా కానీ కాని ఎందుకంటే కాబట్టి',
  kn: 'ಮತ್ತು ಅಥವಾ ಆದರೆ ಏಕೆಂದರೆ ಆದ್ದರಿಂದ',
  ml: 'എന്നാൽ പക്ഷേ അല്ലെങ്കിൽ കാരണം അതിനാൽ',
  ar: 'و أو او ثم لكن بل أن ان إن حتى لأن لان إذا اذا إذ عندما بينما كما أم في من إلى الى على عن مع منذ حول بين عند بعد قبل خلال',
  fa: 'و یا اما ولی که چون زیرا اگر تا پس در به از با بر برای بدون',
  he: 'או אבל כי אם אך אלא כאשר כמו של על אל עם את מן עד בין לפני אחרי',
  th: 'และ หรือ แต่ เพราะ ถ้า เมื่อ ซึ่ง เพื่อ',
  ko: '그리고 그러나 하지만 그런데 그래서 또는 혹은 그러면 왜냐하면',
  zh: '和 或 但 但是 可是 而且 并且 並且 或者 因为 因為 所以 如果 虽然 雖然 然后 然後',
});

/**
 * Words that close a phrase — postpositions, auxiliaries, sentence particles — by language. They belong to what
 * precedes them: a line should not start with one, and the boundary after one is a good place to break.
 */
const PHRASE_CLOSERS = wordSets({
  hi: 'ने को से में का की के तक लिए लिये साथ है हैं था थी थे हूँ हो गया गई गए रहा रही रहे वाला वाली वाले भी ही',
  ur: 'نے کو سے کا کی کے تک لیے ساتھ ہے ہیں تھا تھی تھے ہوں ہو گیا گئی گئے رہا رہی رہے بھی ہی',
  pa: 'ਨੇ ਨੂੰ ਤੋਂ ਵਿੱਚ ਵਿਚ ਦਾ ਦੀ ਦੇ ਤੱਕ ਲਈ ਨਾਲ ਹੈ ਹਨ ਸੀ ਸਨ ਵੀ ਹੀ',
  bn: 'থেকে দিয়ে জন্য সাথে সঙ্গে কাছে মধ্যে পর্যন্ত',
  mr: 'आहे आहेत होता होती होते',
  gu: 'છે છું છો હતો હતી હતા હતું માટે સાથે',
  fa: 'را است هست بود شد هم نیز',
  tr: 'için gibi kadar ile göre de da mi mı mu mü ki',
  th: 'ครับ ค่ะ คะ นะ จ้ะ จ๊ะ',
  zh: '的 了 吗 嗎 呢 吧 啊 呀 着 著 过 過 们 們 得 地',
});

/** Titles that end in a period without ending the sentence (lower case, without the period). */
const TITLES = wordSet('mr mrs ms mx dr dra prof st mt vs sr sra srta gen col lt capt sgt rev sen rep gov hr mme mlle sig dott डॉ प्रो मि');

// ---------------------------------------------------------------------------------------------
// Where a line may break
// ---------------------------------------------------------------------------------------------

/** @param {...string} parts pieces of a character class @returns {RegExp} */
const charClass = (...parts) => new RegExp(`[${parts.join('')}]`, 'u');

/** Never first on a line. */
const NO_LINE_START = charClass(
  '\\p{Pe}\\p{Pf}\\p{Pd}',                   // closing brackets and quotes, hyphens and dashes
  '\\p{Terminal_Punctuation}',               // , . : ; ! ? 、 。 । ، ؟ …
  '\\p{Lm}',                                 // length and iteration marks: ー 々 ゝ ๆ
  '\u2026\u2025\u30FB\uFF65\u00B7',          // leaders and middle dots: … ‥ ・ ･ ·
  '%\uFF05\u2030\u2031\u2032-\u2034\u00B0\u2103\u2109\u00A2\uFFE0',   // postfix units: % ％ ‰ ‱ ′ ″ ‴ ° ℃ ℉ ¢ ￠
  '/\uFF0F~\uFF5E',                          // slashes and tildes
  'ぁぃぅぇぉっゃゅょゎゕゖァィゥェォッャュョヮヵヶ\u31F0-\u31FF\uFF67-\uFF6F',   // small kana
  '\u0E2F\u0F0B\u1361',                      // Thai paiyannoi, Tibetan tsheg, Ethiopic wordspace
);

/** Never last on a line. */
const NO_LINE_END = charClass(
  '\\p{Ps}\\p{Pi}',                          // opening brackets and quotes
  '\\p{Sc}',                                 // currency signs: $20, ￥100
  '\u00A1\u00BF#\uFF03@\uFF20+\uFF0B\u2212\u00B1',   // prefixes: ¡ ¿ # ＃ @ ＠ + ＋ − ±
);

/** Never next to a break on either side: straight quotes, no-break spaces and joiners. */
const NO_BREAK_BESIDE = /["'\uFF02\uFF07\u00A0\u2007\u202F\u2060\uFEFF]/u;

/** A line may end after these even where the script writes spaces: em dash, horizontal bar, danda, tsheg, Ethiopic wordspace. */
const BREAK_AFTER = /[\u2014\u2015\u0964\u0965\u0F0B\u1361]/u;

/** Scripts written without spaces between words. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Bopomofo}\p{Script=Yi}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

const HANGUL = /\p{Script=Hangul}/u;
const DIGIT = /\p{Nd}/u;
const CJK_LETTER = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/** @param {string} char @returns {boolean} a break may fall next to it without a space (Korean spaces its words) */
const isUnspaced = (char) => UNSPACED.test(char) || (isWide(char) && !HANGUL.test(char));

/** @param {string} char @returns {boolean} */
const cannotStartLine = (char) => NO_LINE_START.test(char) || NO_BREAK_BESIDE.test(char);

/** @param {string} char @returns {boolean} */
const cannotEndLine = (char) => NO_LINE_END.test(char) || NO_BREAK_BESIDE.test(char);

/**
 * May a line end between two characters that no space separates?
 * @param {string} before
 * @param {string} after
 * @returns {boolean}
 */
function mayBreakBetween(before, after) {
  if (cannotEndLine(before) || cannotStartLine(after)) return false;
  if (DIGIT.test(before) && CJK_LETTER.test(after)) return false;   // 3人, 5月, 2027年: a counter stays with its number
  return isUnspaced(before) || isUnspaced(after) || BREAK_AFTER.test(before);
}

/**
 * Inside a token that is too long for any line (a URL, a hyphenated chain), a line may end after punctuation.
 * @param {string} before   last character of a punctuation token
 * @param {string} after
 * @returns {boolean}
 */
const mayBreakInsideToken = (before, after) => !cannotEndLine(before) && !cannotStartLine(after);

const HIRAGANA = /\p{Script=Hiragana}/u;
const KANA_HOST = /[\p{L}\p{N}\p{M}\p{Pe}\p{Pf}]/u;

/**
 * Hiragana that follows a word or a closing bracket without a pause continues it: an inflection (食べ|ました), a
 * particle (私|は, 」|と). The word segmenter sees a boundary there; a Japanese reader does not.
 * @param {string} before
 * @param {string} after
 * @returns {boolean}
 */
const continuesInKana = (before, after) => HIRAGANA.test(after) && KANA_HOST.test(before);

const HAN_NUMERAL = /[〇一二三四五六七八九十百千万萬亿億两兩]/u;
const HAN = /\p{Script=Han}/u;

/**
 * A number written in Han numerals reads on into its counter or unit: 三|点, 五|个, 二十|人. The word segmenter puts
 * a boundary after the numeral; a line break there strands the number.
 * @param {string} before
 * @param {string} after
 * @returns {boolean}
 */
const countsInHan = (before, after) => HAN_NUMERAL.test(before) && HAN.test(after);

// ---------------------------------------------------------------------------------------------
// Text → atoms
// ---------------------------------------------------------------------------------------------

/** Whitespace a line may break at (no-break spaces are not in here); U+200B is an invisible break opportunity. */
const SPACE_RUNS = /[\t\n\v\f\r \u0085\u1680\u2000-\u2006\u2008-\u200B\u2028\u2029\u205F\u3000]+/g;

/** What a run of whitespace collapses to: a space, or the ideographic or zero-width space when the run is only that. */
const GAPS = ' \u3000\u200B';
const GAP_SPLIT = /([ \u3000\u200B])/;
const EDGE_GAPS = /^[ \u3000\u200B]+|[ \u3000\u200B]+$/g;

/** @param {unknown} text @returns {string} trimmed, every whitespace run a single character */
function collapseSpaces(text) {
  return String(text ?? '').replace(SPACE_RUNS, (run) => {
    if (!/[^\u3000]/.test(run)) return '\u3000';
    if (!/[^\u200B]/.test(run)) return '\u200B';
    return ' ';
  }).replace(EDGE_GAPS, '');
}

/** Vowel points and the tatweel, which Arabic and Hebrew spelling may or may not write. */
const POINTING = /[\u0591-\u05BD\u05BF\u05C1\u05C2\u05C4\u05C5\u05C7\u0640\u064B-\u065F\u0670]/g;

/** @param {string} word @param {string} tag @returns {string} the form the word tables are written in */
const fold = (word, tag) => word.normalize('NFC').toLocaleLowerCase(tag).replace(POINTING, '');

/** @param {string} text non-empty @returns {string} its first code point */
const firstChar = (text) => String.fromCodePoint(/** @type {number} */ (text.codePointAt(0)));

/** @param {string} text non-empty @returns {string} its last code point */
function lastChar(text) {
  const end = text.length;
  const pair = end > 1 && (text.charCodeAt(end - 1) & 0xFC00) === 0xDC00 && (text.charCodeAt(end - 2) & 0xFC00) === 0xD800;
  return text.slice(end - (pair ? 2 : 1));
}

/**
 * @param {string} text
 * @returns {{starts: Uint8Array, widthTo: Uint32Array}} per UTF-16 offset: does a grapheme cluster start here (the
 *   end of the text counts), and the display width of everything before it
 */
function measureClusters(text) {
  const starts = new Uint8Array(text.length + 1);
  const widthTo = new Uint32Array(text.length + 1);
  let width = 0;
  for (const { segment, index } of segmenter(NEUTRAL_LOCALE, 'grapheme').segment(text)) {
    starts[index] = 1;
    widthTo[index] = width;
    width += clusterWidth(segment);
  }
  starts[text.length] = 1;
  widthTo[text.length] = width;
  return { starts, widthTo };
}

/**
 * A piece of text between two word boundaries.
 * @typedef {Object} Token
 * @property {number} start   UTF-16 offsets in the collapsed text
 * @property {number} end
 * @property {string} gap     the whitespace character in front of it, '' when it touches the previous token
 * @property {string} word    folded form when it is a word, '' for punctuation and symbols
 */

/**
 * @param {string} text           collapsed text
 * @param {string} tag            locale for word segmentation
 * @param {Uint8Array} starts     grapheme cluster starts
 * @returns {Token[]}
 */
function tokenize(text, tag, starts) {
  /** @type {Token[]} */
  const tokens = [];
  let gap = '';
  for (const { segment, index, isWordLike } of segmenter(tag, 'word').segment(text)) {
    let end = index;
    for (const piece of segment.split(GAP_SPLIT)) {
      const start = end;
      end += piece.length;
      if (!piece) continue;
      const previous = tokens[tokens.length - 1];
      if (previous && !starts[start]) {   // a boundary inside a grapheme cluster is not a boundary
        previous.end = end;
        gap = '';
      } else if (piece.length === 1 && GAPS.includes(piece)) {
        gap = piece;
      } else {
        tokens.push({ start, end, gap, word: isWordLike ? fold(piece, tag) : '' });
        gap = '';
      }
    }
  }
  return tokens;
}

/**
 * Tokens that no line break may separate.
 * @typedef {Object} Run
 * @property {number} start
 * @property {number} end
 * @property {string} gap
 * @property {boolean} weak       separable from the previous run only as a last resort: inside a long token,
 *                                where kana continue a Japanese word, or between a Han numeral and its counter
 * @property {string[]} words     folded words it contains
 * @property {boolean} endsBare   its last token is a word: no punctuation trails it
 */

/**
 * @param {Token[]} tokens
 * @param {string} text
 * @returns {Run[]}
 */
function joinInseparable(tokens, text) {
  /** @type {Run[]} */
  const runs = [];
  tokens.forEach((token, i) => {
    const previous = tokens[i - 1];
    let bond = 'free';
    if (previous && !token.gap) {
      const before = lastChar(text.slice(previous.start, previous.end));
      const after = firstChar(text.slice(token.start, token.end));
      if (!mayBreakBetween(before, after)) bond = !previous.word && mayBreakInsideToken(before, after) ? 'weak' : 'none';
      else if (continuesInKana(before, after) || countsInHan(before, after)) bond = 'weak';
    }
    if (bond === 'none') {
      const run = runs[runs.length - 1];
      run.end = token.end;
      if (token.word) run.words.push(token.word);
      run.endsBare = Boolean(token.word);
    } else {
      runs.push({ start: token.start, end: token.end, gap: token.gap, weak: bond === 'weak', words: token.word ? [token.word] : [], endsBare: Boolean(token.word) });
    }
  });
  return runs;
}

/**
 * Weak bonds hold unless the chain they form is wider than a line; then every bond in it may give, at a price.
 * @param {Run[]} runs
 * @param {Uint32Array} widthTo
 * @param {number} maxChars
 * @returns {Run[]}
 */
function sealWeakBonds(runs, widthTo, maxChars) {
  /** @type {Run[]} */
  const sealed = [];
  for (let from = 0; from < runs.length;) {
    let to = from + 1;
    while (to < runs.length && runs[to].weak) to++;
    const chain = runs.slice(from, to);
    const last = chain[chain.length - 1];
    if (chain.length > 1 && widthTo[last.end] - widthTo[chain[0].start] <= maxChars) {
      sealed.push({ ...chain[0], end: last.end, words: chain.flatMap((run) => run.words), endsBare: last.endsBare });
    } else {
      sealed.push(...chain);
    }
    from = to;
  }
  return sealed;
}

/**
 * Text that stays on one line.
 * @typedef {Object} Atom
 * @property {string} text
 * @property {number} width           display columns
 * @property {string} gap             whitespace written before it unless it starts a line
 * @property {number} gapWidth
 * @property {number} start           UTF-16 offset in the collapsed text
 * @property {string} word            its folded word when it holds exactly one, else ''
 * @property {boolean} endsBare       no punctuation trails its last word
 * @property {boolean} weak           see Run
 * @property {boolean} opensSentence
 * @property {number} quality         how good the boundary before it is for a break, in BREAK units (negative: avoid)
 */

/**
 * @param {unknown} text
 * @param {unknown} lang
 * @param {number} maxChars
 * @returns {Atom[]}
 */
function toAtoms(text, lang, maxChars) {
  const { tag, language } = langInfo(lang);
  const clean = collapseSpaces(text);
  const { starts, widthTo } = measureClusters(clean);
  const runs = sealWeakBonds(joinInseparable(tokenize(clean, tag, starts), clean), widthTo, maxChars);
  /** @type {Atom[]} */
  const atoms = runs.map((run) => ({
    text: clean.slice(run.start, run.end),
    width: widthTo[run.end] - widthTo[run.start],
    gap: run.gap,
    gapWidth: run.gap ? clusterWidth(run.gap) : 0,
    start: run.start,
    word: run.words.length === 1 ? run.words[0] : '',
    endsBare: run.endsBare,
    weak: run.weak,
    opensSentence: false,
    quality: 0,
  }));
  rateBreaks(atoms, language, sentenceStarts(clean, tag));
  return atoms;
}

/** @param {string} text @param {string} tag @returns {Set<number>} offsets where a sentence starts */
function sentenceStarts(text, tag) {
  const offsets = new Set();
  for (const { index } of segmenter(tag, 'sentence').segment(text)) offsets.add(index);
  return offsets;
}

// ---------------------------------------------------------------------------------------------
// How good a break is
// ---------------------------------------------------------------------------------------------

/**
 * Break preferences, in the unit raggedness is measured in: 1 is a line (or cue) that misses its ideal width by
 * the whole limit. So with 42 columns, `clause` outweighs two lines that differ by about 17 columns.
 */
const BREAK = {
  sentence: 0.16,      // after the end of a sentence
  clause: 0.08,        // after , ; : — … and at a space inside unspaced scripts
  phrase: 0.02,        // before a phrase opener, after a phrase closer
  stranded: 0.04,      // after a phrase opener, before a phrase closer, after a title
  lastResort: 2,       // at a weak bond: inside a token or a Japanese phrase too long for a line
};

/** Among otherwise equal layouts, each column kept out of an earlier group is worth this much. */
const BOTTOM_HEAVY = 1e-7;

/** Breaks between cues lean on punctuation twice as much as breaks between lines. */
const CUE_BREAK_WEIGHT = 2;

/** What one cue more than necessary must save in break cost to be worth it: more than a clause boundary is. */
const EXTRA_GROUP = 0.12;

const SENTENCE_MARK = /\p{Sentence_Terminal}/u;
const CLAUSE_MARK = /[\p{Terminal_Punctuation}\u2013\u2014\u2025\u2026]/u;
const TRAILING_CLOSERS = /[\p{Pe}\p{Pf}"'\uFF02\uFF07]+$/u;
const ELLIPSIS_DOTS = /\.{2,}$/;
const INITIAL = /^\p{Lu}\.$/u;
const ABBREVIATION = /^(\p{L}[\p{L}\p{M}]*)\.$/u;

/** @param {string} text an atom @returns {boolean} "Dr.", "J.": the period does not end a sentence */
function isAbbreviation(text) {
  if (INITIAL.test(text)) return true;
  const match = ABBREVIATION.exec(text);
  return Boolean(match) && TITLES.has(match[1].normalize('NFC').toLowerCase());
}

/**
 * @param {Atom} before
 * @param {Atom} after
 * @returns {boolean} the text pauses between the two without ending a sentence
 */
function pausesBetween(before, after) {
  const bare = before.text.replace(TRAILING_CLOSERS, '');
  if (bare && (ELLIPSIS_DOTS.test(bare) || (CLAUSE_MARK.test(lastChar(bare)) && !SENTENCE_MARK.test(lastChar(bare))))) return true;
  // Thai, Japanese and Chinese write a space only between phrases.
  return Boolean(after.gap) && isUnspaced(lastChar(before.text)) && isUnspaced(firstChar(after.text));
}

/**
 * Sets `opensSentence` and `quality` on every atom but the first.
 * @param {Atom[]} atoms
 * @param {string} language            primary language subtag
 * @param {Set<number>} sentenceAt     offsets where the segmenter starts a sentence
 */
function rateBreaks(atoms, language, sentenceAt) {
  const openers = PHRASE_OPENERS[language];
  const closers = PHRASE_CLOSERS[language];
  /** @param {Atom} atom */
  const opens = (atom) => atom.endsBare && Boolean(openers?.has(atom.word));
  /** @param {Atom} atom */
  const closes = (atom) => Boolean(closers?.has(atom.word));
  for (let i = 1; i < atoms.length; i++) {
    const before = atoms[i - 1];
    const after = atoms[i];
    const title = isAbbreviation(before.text);
    after.opensSentence = sentenceAt.has(after.start) && !title;
    let quality = 0;
    if (after.opensSentence) quality += BREAK.sentence;
    else if (pausesBetween(before, after)) quality += BREAK.clause;
    if (opens(after) || closes(before)) quality += BREAK.phrase;
    if (opens(before) || closes(after) || title) quality -= BREAK.stranded;
    if (after.weak) quality -= BREAK.lastResort;
    after.quality = quality;
  }
}

// ---------------------------------------------------------------------------------------------
// Atoms → balanced groups (lines, cues)
// ---------------------------------------------------------------------------------------------

/**
 * How a list of atoms may be cut into consecutive groups.
 * @typedef {Object} Layout
 * @property {Atom[]} atoms
 * @property {(from: number, to: number) => number} span    width of atoms[from..to) written on one line
 * @property {(from: number, to: number) => boolean} fits   may atoms[from..to) form one group? If so, so may any part of it.
 * @property {number} scale                                 the width raggedness is measured against
 * @property {number} weight                                how much break quality counts against raggedness
 * @property {Int32Array} ends                              for every start, where the fullest group starting there ends
 * @property {boolean} spare                                may one group more than necessary be used for better breaks?
 */

/** @param {Atom[]} atoms @returns {(from: number, to: number) => number} width of atoms[from..to) on one line */
function ruler(atoms) {
  const upTo = new Float64Array(atoms.length + 1);
  atoms.forEach((atom, i) => { upTo[i + 1] = upTo[i] + atom.gapWidth + atom.width; });
  return (from, to) => (to > from ? upTo[to] - upTo[from] - atoms[from].gapWidth : 0);
}

/**
 * Groups are lines of at most `maxChars` columns; an atom wider than that gets a line of its own.
 * @param {Atom[]} atoms
 * @param {number} maxChars
 * @returns {Layout}
 */
function lineLayout(atoms, maxChars) {
  const span = ruler(atoms);
  /** @type {Layout['fits']} */
  const fits = (from, to) => to - from === 1 || span(from, to) <= maxChars;
  return { atoms, span, fits, scale: maxChars, weight: 1, ends: firstFitEnds(atoms.length, fits), spare: false };
}

/**
 * Groups are cues: atoms that wrap into at most `maxLines` lines.
 * @param {Atom[]} atoms
 * @param {number} maxChars
 * @param {number} maxLines
 * @returns {Layout}
 */
function cueLayout(atoms, maxChars, maxLines) {
  const lines = lineLayout(atoms, maxChars);
  const reach = Int32Array.from(atoms, (_, from) => {
    let to = from;
    for (let line = 0; line < maxLines && to < atoms.length; line++) to = lines.ends[to];
    return to;
  });
  /** @type {Layout['fits']} */
  const fits = (from, to) => to <= reach[from];
  return { atoms, span: lines.span, fits, scale: maxChars * maxLines, weight: CUE_BREAK_WEIGHT, ends: firstFitEnds(atoms.length, fits), spare: true };
}

/**
 * @param {number} count          number of atoms
 * @param {Layout['fits']} fits
 * @returns {Int32Array} for every start, where the fullest group starting there ends. Filling groups to the brim
 *   one after another ("first fit") uses the fewest groups.
 */
function firstFitEnds(count, fits) {
  const ends = new Int32Array(count);
  let to = 0;
  for (let from = 0; from < count; from++) {
    to = Math.max(to, from + 1);
    while (to < count && fits(from, to + 1)) to++;
    ends[from] = to;
  }
  return ends;
}

/**
 * Cuts atoms[lo..hi) into exactly `parts` groups that fit. Of all such cuts it picks the one with the least
 * raggedness after crediting each break's quality; ties go to the cut that keeps earlier groups narrower (the
 * bottom-heavy pyramid). `parts` must be feasible: at least the first-fit count, at most the number of atoms.
 * @param {Layout} layout
 * @param {number} parts
 * @param {number} lo
 * @param {number} hi
 * @returns {{starts: number[], cost: number}} index of the first atom of each group, and what the cut costs
 */
function partition({ atoms, span, fits, scale, weight }, parts, lo, hi) {
  const count = hi - lo;
  const ideal = span(lo, hi) / parts;
  /** best[p][n]: least cost of the first n atoms in p groups; cut[p][n]: how many atoms precede the last of them */
  const best = [new Float64Array(count + 1).fill(Infinity)];
  const cut = [new Int32Array(count + 1)];
  best[0][0] = 0;
  for (let p = 1; p <= parts; p++) {
    best[p] = new Float64Array(count + 1).fill(Infinity);
    cut[p] = new Int32Array(count + 1);
    const earliness = BOTTOM_HEAVY * (parts - p);
    for (let n = p; n <= count - (parts - p); n++) {
      for (let m = n - 1; m >= p - 1 && fits(lo + m, lo + n); m--) {
        const width = span(lo + m, lo + n);
        const ragged = ((width - ideal) / scale) ** 2 + earliness * (width / scale);
        const cost = best[p - 1][m] + ragged - (m > 0 ? weight * atoms[lo + m].quality : 0);
        if (cost < best[p][n]) {
          best[p][n] = cost;
          cut[p][n] = m;
        }
      }
    }
  }
  const starts = new Array(parts);
  for (let p = parts, n = count; p >= 1; p--) {
    n = cut[p][n];
    starts[p - 1] = lo + n;
  }
  return { starts, cost: best[parts][count] };
}

/** Long texts are balanced this many groups at a time, which keeps the work linear in their length. */
const BLOCK = 24;

/**
 * The fewest groups atoms[lo..hi) fit into, balanced. A layout with a group to spare takes one more than the
 * fewest when that buys clearly better breaks.
 * @param {Layout} layout
 * @param {number} [lo]
 * @param {number} [hi]
 * @returns {number[]} index of the first atom of each group
 */
function balancedStarts(layout, lo = 0, hi = layout.atoms.length) {
  const starts = [];
  let blockStart = lo;
  let groups = 0;
  for (let at = lo; at < hi;) {
    at = Math.min(layout.ends[at], hi);
    groups++;
    if (groups < BLOCK && at < hi) continue;
    let chosen = partition(layout, groups, blockStart, at);
    if (layout.spare && at - blockStart > groups) {
      const roomier = partition(layout, groups + 1, blockStart, at);
      if (roomier.cost + EXTRA_GROUP < chosen.cost) chosen = roomier;
    }
    starts.push(...chosen.starts);
    blockStart = at;
    groups = 0;
  }
  return starts;
}

/** @param {Atom[]} atoms @param {number} from @param {number} to @returns {string} atoms[from..to) as one line */
function joinAtoms(atoms, from, to) {
  let line = atoms[from].text;
  for (let i = from + 1; i < to; i++) line += atoms[i].gap + atoms[i].text;
  return line;
}

/** @param {Atom[]} atoms @param {number} maxChars @returns {string[]} balanced lines */
function wrapAtoms(atoms, maxChars) {
  const starts = balancedStarts(lineLayout(atoms, maxChars));
  return starts.map((from, i) => joinAtoms(atoms, from, starts[i + 1] ?? atoms.length));
}

/** @param {unknown} value @param {number} fallback @returns {number} a whole number ≥ 1 */
const wholeAtLeastOne = (value, fallback) => Math.max(1, Math.floor(positive(value, fallback)));

/** @param {unknown} value @param {number} fallback @returns {number} */
const positive = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback);

/**
 * Balanced line breaking for subtitles.
 *
 * Lines break only at `Intl.Segmenter` word boundaries for `lang` — at spaces where the script writes them,
 * between words where it does not (Chinese, Japanese, Thai, Lao, Khmer, Burmese) — never inside a grapheme
 * cluster, never before closing or after opening punctuation. The result has the fewest lines that respect
 * `maxChars`; among those, lines of even width that end after punctuation and start with conjunction-like words
 * win, the lower line being the longer one when it is a toss-up.
 *
 * `maxLines` is the caller's budget and does not bend the result: when the text cannot fit in
 * `maxLines × maxChars` there are simply more lines (split the cue, see buildCues). A single word wider than
 * `maxChars` gets a line of its own; only tokens like URLs are cut, after their punctuation.
 *
 * @param {string} text
 * @param {string} lang         BCP-47; unknown tags get language-neutral rules
 * @param {number} [maxChars]   display columns per line (see displayWidth), default 42
 * @param {number} [maxLines]   default 2
 * @returns {string[]}          [] for blank text
 */
export function wrapLines(text, lang, maxChars = 42, maxLines = 2) {
  const columns = wholeAtLeastOne(maxChars, 42);
  const atoms = toAtoms(text, lang, columns);
  return atoms.length ? wrapAtoms(atoms, columns) : [];
}

// ---------------------------------------------------------------------------------------------
// Segments → cues
// ---------------------------------------------------------------------------------------------

/**
 * Blank time between two cues, in ms. The contract is `end <= nextStart - 0.05` in seconds; the extra
 * millisecond keeps that true when it is evaluated in floating point.
 */
const GAP_MS = 51;

const WHICH = ['target', 'source', 'bilingual'];

/** @param {unknown} which @returns {Which} */
const whichOf = (which) => /** @type {Which} */ (WHICH.includes(/** @type {string} */ (which)) ? which : 'target');

/** @param {{text?: unknown, final?: unknown}|null|undefined} side @returns {string} its text once it is final, else '' */
const finalText = (side) => (side && side.final && typeof side.text === 'string' ? side.text.trim() : '');

/**
 * @param {{lang?: string, detected?: string}|null|undefined} side
 * @param {string} [fallback]
 * @returns {string} the language a side is in: as stated, else as detected, else the fallback, else 'und'
 */
function sideLang(side, fallback) {
  const lang = side?.lang;
  return lang && lang !== 'auto' ? lang : side?.detected || fallback || 'und';
}

/**
 * @param {Segment} segment
 * @param {Which} which
 * @returns {{text: string, lang: string}[]} the finished texts an export for `which` shows, source first
 */
function sidesOf(segment, which) {
  const sides = [];
  const source = which === 'target' ? '' : finalText(segment?.source);
  const target = which === 'source' ? '' : finalText(segment?.target);
  if (source) sides.push({ text: source, lang: sideLang(segment.source) });
  if (target) sides.push({ text: target, lang: sideLang(segment.target) });
  return sides;
}

/**
 * Index ranges of the atoms that share a cue. Whole sentences stay together and share a cue while they fit; only
 * a sentence too long for one cue is cut, into the fewest balanced parts at its best clause boundaries.
 * @param {Layout} layout a cue layout
 * @returns {[number, number][]}
 */
function cueRanges(layout) {
  const { atoms, fits } = layout;
  /** @type {[number, number][]} */
  const ranges = [];
  /** @param {number} from @param {number} to */
  const close = (from, to) => {
    if (fits(from, to)) {
      ranges.push([from, to]);
    } else {
      const starts = balancedStarts(layout, from, to);
      starts.forEach((start, i) => ranges.push([start, starts[i + 1] ?? to]));
    }
  };
  const sentences = atoms.flatMap((atom, i) => (i > 0 && atom.opensSentence ? [i] : []));
  let from = 0;
  sentences.forEach((start, i) => {
    if (fits(from, sentences[i + 1] ?? atoms.length)) return;   // the sentence starting here still fits in the open cue
    close(from, start);
    from = start;
  });
  if (atoms.length) close(from, atoms.length);
  return ranges;
}

/**
 * Halves the widest ranges until there are `count` of them (or nothing is left to halve).
 * @param {[number, number][]} ranges
 * @param {number} count
 * @param {Layout} layout
 */
function growTo(ranges, count, layout) {
  while (ranges.length < count) {
    let widest = -1;
    ranges.forEach(([from, to], i) => {
      if (to - from > 1 && (widest < 0 || layout.span(from, to) > layout.span(...ranges[widest]))) widest = i;
    });
    if (widest < 0) return;
    const [from, to] = ranges[widest];
    const [, middle] = partition(layout, 2, from, to).starts;
    ranges.splice(widest, 1, [from, middle], [middle, to]);
  }
}

/**
 * The text of one cue, before it has a time.
 * @typedef {Object} CuePart
 * @property {string[]} lines
 * @property {string[]} langs   language of each line
 * @property {number} load      columns the viewer has to read (the longer side of a bilingual cue)
 */

/**
 * Lays the text(s) of one segment out as cues. Two sides share the line budget (one line each when the budget is
 * two) and are cut into the same number of cues, source lines above target lines.
 * @param {{text: string, lang: string}[]} sides
 * @param {CueOptions} o
 * @returns {CuePart[]}
 */
function layOut(sides, o) {
  const linesEach = Math.max(1, Math.floor(o.maxLines / sides.length));
  const tracks = sides.map(({ text, lang }) => {
    const layout = cueLayout(toAtoms(text, lang, o.maxChars), o.maxChars, linesEach);
    return { lang, layout, ranges: cueRanges(layout) };
  });
  const count = Math.max(...tracks.map((track) => track.ranges.length));
  for (const track of tracks) growTo(track.ranges, count, track.layout);
  return Array.from({ length: count }, (_, i) => {
    /** @type {CuePart} */
    const part = { lines: [], langs: [], load: 1 };
    for (const { lang, layout, ranges } of tracks) {
      if (!ranges[i]) continue;
      const lines = wrapAtoms(layout.atoms.slice(...ranges[i]), o.maxChars);
      part.lines.push(...lines);
      part.langs.push(...lines.map(() => lang));
      part.load = Math.max(part.load, layout.span(...ranges[i]));
    }
    return part;
  });
}

/**
 * @typedef {Object} CueOptions   buildCues options, validated; durations in ms
 * @property {Which} which
 * @property {number} maxChars
 * @property {number} maxLines
 * @property {number} minDur
 * @property {number} maxDur
 * @property {number} cps
 */

/** @param {Record<string, unknown>} opts @returns {CueOptions} */
function cueOptions(opts) {
  const minDur = Math.round(positive(opts.minDur, 1) * 1000);
  return {
    which: whichOf(opts.which),
    maxChars: wholeAtLeastOne(opts.maxCharsPerLine, 42),
    maxLines: wholeAtLeastOne(opts.maxLines, 2),
    minDur,
    maxDur: Math.max(minDur, Math.round(positive(opts.maxDur, 7) * 1000)),
    cps: positive(opts.cps, 17),
  };
}

/**
 * What one segment contributes: when it was said, and its cues still without times.
 * @typedef {Object} Utterance
 * @property {number} start     ms
 * @property {number} end       ms; equal to start when the segment does not say when it ended
 * @property {CuePart[]} parts
 */

/**
 * @param {Iterable<Segment>|null|undefined} segments
 * @param {CueOptions} o
 * @returns {Utterance[]} in the order they were said; a segment without a usable t0 follows the one before it
 */
function utterancesOf(segments, o) {
  /** @type {(Utterance & {order: number})[]} */
  const utterances = [];
  let lastStart = 0;
  Array.from(segments ?? []).forEach((segment, order) => {
    const sides = sidesOf(segment, o.which);
    if (!sides.length) return;
    const start = Number.isFinite(segment.t0) ? Math.max(0, Math.round(segment.t0)) : lastStart;
    const end = Number.isFinite(segment.t1) ? Math.max(start, Math.round(segment.t1)) : start;
    const parts = layOut(sides, o);
    if (parts.length) utterances.push({ start, end, parts, order });
    lastStart = start;
  });
  return utterances.sort((a, b) => a.start - b.start || a.order - b.order);
}

/** @param {number} value @param {number} min @param {number} max @returns {number} */
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/**
 * Gives every cue its time on screen.
 *
 * A segment's cues share its time in proportion to their length. The segment gets the time it was spoken in,
 * stretched to the reading time of its text (`cps`) when nothing else wants the screen yet. Every cue then lasts
 * between `minDur` and `maxDur`, gives way `GAP_MS` before the next one is due, and — where speech is denser
 * than `minDur` allows — pushes the next one back rather than overlap it or vanish unread.
 *
 * @param {Utterance[]} utterances
 * @param {CueOptions} o
 * @returns {Cue[]}
 */
function schedule(utterances, o) {
  /** @type {Cue[]} */
  const cues = [];
  let free = -Infinity;   // when the screen is free again: the end of the previous cue plus the gap
  utterances.forEach((utterance, u) => {
    const nextStart = utterances[u + 1]?.start ?? Infinity;
    const start = Math.max(utterance.start, free);
    const load = utterance.parts.reduce((sum, part) => sum + part.load, 0);
    const reading = Math.round(load / o.cps * 1000);
    const spoken = utterance.end > utterance.start ? Math.max(utterance.end, start) : start + reading;
    const end = Math.max(spoken, Math.min(start + reading, nextStart - GAP_MS));
    /** @param {number} read columns read so far @returns {number} the moment that much of the text is due */
    const due = (read) => Math.round(start + (end - start) * (read / load));
    let read = 0;
    utterance.parts.forEach((part, p) => {
      const from = Math.max(due(read), free);
      read += part.load;
      const to = due(read);
      const giveWay = (p + 1 < utterance.parts.length ? to : nextStart) - GAP_MS;
      const wanted = clamp(to - from, o.minDur, o.maxDur);
      const until = from + Math.max(o.minDur, Math.min(wanted, giveWay - from));
      cues.push(toCue(cues.length + 1, from, until, part));
      free = until + GAP_MS;
    });
  });
  return cues;
}

/**
 * @param {number} index
 * @param {number} from    ms
 * @param {number} until   ms
 * @param {CuePart} part
 * @returns {Cue}
 */
function toCue(index, from, until, part) {
  /** @type {Cue} */
  const cue = { index, start: from / 1000, end: until / 1000, lines: part.lines, lang: part.langs[part.langs.length - 1] };
  if (part.langs.some((lang) => lang !== cue.lang)) cue.lineLangs = part.langs;
  return cue;
}

/**
 * Turns a session's segments into subtitle cues.
 *
 * Only finished text counts: a side is used once it is `final` and not blank ('bilingual' shows whichever sides
 * are). Segments are taken in the order they were said (`t0`). Text that does not fit one cue is split — whole
 * sentences first, a long sentence at its clause boundaries — and the parts share the segment's time in
 * proportion to their length. Bilingual cues put the source above the target, one line each under the default
 * two-line budget, both cut into the same number of cues.
 *
 * Timing guarantees, for any input: cues are in time order, `index` counts from 1, every duration lies in
 * [minDur, maxDur], and `end <= next.start - 0.05`. `cps` counts display columns per second (see displayWidth),
 * so a Han character or a kana reads as two.
 *
 * @param {Iterable<Segment>} segments
 * @param {{which?: Which, maxCharsPerLine?: number, maxLines?: number, minDur?: number, maxDur?: number, cps?: number}} [opts]
 *   defaults: which 'target', 42 columns, 2 lines, 1–7 s, 17 columns per second
 * @returns {Cue[]}
 */
export function buildCues(segments, opts = {}) {
  const o = cueOptions(opts);
  return schedule(utterancesOf(segments, o), o);
}

// ---------------------------------------------------------------------------------------------
// Cues → SRT, WebVTT
// ---------------------------------------------------------------------------------------------

const RLM = '\u200F';
const LRM = '\u200E';
const LETTER = /\p{L}/u;
const RTL_LETTER = /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Adlam}]/u;

/**
 * Players take a line's direction from its first strong character. When a line of a right-to-left language opens
 * with a Latin word (or the reverse), that guess is wrong and the line is drawn in the wrong order; an invisible
 * direction mark in front settles it. Lines written in one direction only are left alone.
 * @param {string} line
 * @param {string} lang
 * @returns {string} RLM, LRM or ''
 */
function directionMark(line, lang) {
  const { rtl } = langInfo(lang);
  if (rtl === undefined) return '';
  let firstIsRtl;
  let hasOwnDirection = false;
  for (const char of line) {
    if (!LETTER.test(char)) continue;
    const isRtl = RTL_LETTER.test(char);
    firstIsRtl ??= isRtl;
    if (isRtl === rtl) hasOwnDirection = true;
  }
  if (!hasOwnDirection || firstIsRtl === rtl) return '';
  return rtl ? RLM : LRM;
}

/**
 * @param {Cue} cue
 * @param {boolean} directionMarks
 * @returns {string[]} the lines as a subtitle file can carry them: each on one line, none blank
 */
function printableLines(cue, directionMarks) {
  const lines = [];
  Array.from(cue?.lines ?? []).forEach((line, i) => {
    const text = String(line ?? '').replace(/\s*[\r\n]+\s*/g, ' ').trim();
    if (text) lines.push(directionMarks ? directionMark(text, cue.lineLangs?.[i] ?? cue.lang) + text : text);
  });
  return lines;
}

/**
 * @param {number} seconds
 * @param {string} fraction   what separates seconds from milliseconds
 * @returns {string} HH:MM:SS<fraction>mmm
 */
function clock(seconds, fraction) {
  const ms = Number.isFinite(seconds) ? Math.max(0, Math.round(seconds * 1000)) : 0;
  /** @param {number} value @param {number} [size] */
  const pad = (value, size = 2) => String(value).padStart(size, '0');
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}${fraction}${pad(ms % 1000, 3)}`;
}

/**
 * @param {Iterable<Cue>} cues
 * @param {{directionMarks?: boolean}} opts
 * @param {string} fraction
 * @param {(line: string) => string} escape
 * @returns {string[]} one block per cue that has text, numbered from 1 in the order given
 */
function cueBlocks(cues, opts, fraction, escape) {
  const blocks = [];
  for (const cue of cues ?? []) {
    const lines = printableLines(cue, opts?.directionMarks !== false);
    if (!lines.length) continue;
    blocks.push(`${blocks.length + 1}\n${clock(cue.start, fraction)} --> ${clock(cue.end, fraction)}\n${lines.map(escape).join('\n')}`);
  }
  return blocks;
}

/**
 * SubRip. Cues are numbered by position, separated by a blank line, with `\n` line endings and a final newline;
 * no cues give ''. SubRip has no escaping, so text is written as it is (a line break inside a line becomes a space).
 *
 * @param {Iterable<Cue>} cues
 * @param {{directionMarks?: boolean}} [opts]   directionMarks (default true): see toVtt
 * @returns {string}
 */
export function toSrt(cues, opts = {}) {
  const blocks = cueBlocks(cues, opts, ',', (line) => line);
  return blocks.length ? `${blocks.join('\n\n')}\n` : '';
}

/** @type {Record<string, string>} */
const VTT_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };

/**
 * WebVTT: the 'WEBVTT' header (with the title after ' - ' when given), then numbered cues without settings, text
 * escaped (& < >), `\n` line endings, a final newline.
 *
 * @param {Iterable<Cue>} cues
 * @param {{title?: string, directionMarks?: boolean}} [opts]
 *   directionMarks (default true): a line that mixes writing directions and starts in the other one than its
 *   language's gets an invisible U+200F / U+200E in front, so players lay it out in the right order.
 * @returns {string}
 */
export function toVtt(cues, opts = {}) {
  const title = String(opts.title ?? '').replace(/\s+/g, ' ').replace(/-->/g, '->').trim();
  const blocks = cueBlocks(cues, opts, '.', (line) => line.replace(/[&<>]/g, (char) => VTT_ESCAPES[char]));
  return `${[title ? `WEBVTT - ${title}` : 'WEBVTT', ...blocks].join('\n\n')}\n`;
}

// ---------------------------------------------------------------------------------------------
// Segments → plain text
// ---------------------------------------------------------------------------------------------

/**
 * @param {unknown} locale
 * @returns {(ms: number) => string} m:ss (h:mm:ss from one hour on) in the locale's digits
 */
function timestampFormatter(locale) {
  /** @param {Intl.NumberFormatOptions} options */
  const digits = (options) => {
    try {
      return new Intl.NumberFormat(/** @type {string} */ (locale) || NEUTRAL_LOCALE, { useGrouping: false, ...options });
    } catch {
      return new Intl.NumberFormat(NEUTRAL_LOCALE, { useGrouping: false, ...options });
    }
  };
  const leading = digits({});
  const padded = digits({ minimumIntegerDigits: 2 });
  return (ms) => {
    const seconds = Math.max(0, Math.floor(ms / 1000));
    const [h, m, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
    return h ? `${leading.format(h)}:${padded.format(m)}:${padded.format(s)}` : `${leading.format(m)}:${padded.format(s)}`;
  };
}

/**
 * A readable transcript: one paragraph per segment, paragraphs separated by a blank line, in the order given.
 * Only finished, non-blank text is written; 'bilingual' puts the source on the first line and the target on the
 * next. With `timestamps`, a paragraph starts with the time it was said in brackets — `[1:05] …`.
 *
 * @param {Iterable<Segment>} segments
 * @param {{which?: Which, timestamps?: boolean, locale?: string}} [opts]
 *   locale: BCP-47 whose digits the timestamps use ('ar-EG' → ٠:٠٥); default 'en'
 * @returns {string}
 */
export function toTxt(segments, opts = {}) {
  const which = whichOf(opts.which);
  const stamp = opts.timestamps ? timestampFormatter(opts.locale) : null;
  const paragraphs = [];
  for (const segment of segments ?? []) {
    const lines = sidesOf(segment, which).map((side) => collapseSpaces(side.text)).filter(Boolean);
    if (!lines.length) continue;
    if (stamp && Number.isFinite(segment.t0)) lines[0] = `[${stamp(segment.t0)}] ${lines[0]}`;
    paragraphs.push(lines.join('\n'));
  }
  return paragraphs.length ? `${paragraphs.join('\n\n')}\n` : '';
}

// ---------------------------------------------------------------------------------------------
// Segments → CSV
// ---------------------------------------------------------------------------------------------

const CSV_HEADER = ['seq', 'side', 'start_ms', 'end_ms', 'source_lang', 'source', 'target_lang', 'target', 'romanized'];

/** A cell that starts like this is run as a formula by spreadsheets. */
const FORMULA_START = /^[=+\-@\t\r]/;

/** @param {unknown} value @returns {string} one RFC 4180 field */
function csvField(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]|^\s|\s$/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** @param {unknown} ms @returns {number|string} whole milliseconds, '' when unknown */
const wholeMs = (ms) => (typeof ms === 'number' && Number.isFinite(ms) ? Math.round(ms) : '');

/**
 * The transcript as a spreadsheet: RFC 4180 (CRLF records, fields quoted when they hold a comma, a quote or a
 * line break, quotes doubled) with the header `seq,side,start_ms,end_ms,source_lang,source,target_lang,target,romanized`.
 * One row per segment that has finished text, in the order given; a side that is not final stays empty.
 *
 * Transcripts carry what other people said, so a text cell that a spreadsheet would run as a formula (it starts
 * with `=`, `+`, `-` or an at sign) is written with a leading apostrophe. Pass `formulas: true` to keep such cells as
 * they are.
 *
 * @param {Iterable<Segment>} segments
 * @param {{bom?: boolean, formulas?: boolean}} [opts]   bom: start with a UTF-8 byte-order mark, which Excel needs
 * @returns {string}
 */
export function toCsv(segments, opts = {}) {
  /** @param {string} text */
  const cell = (text) => (!opts.formulas && FORMULA_START.test(text) ? `'${text}` : text);
  /** @type {(string|number)[][]} */
  const rows = [CSV_HEADER];
  for (const segment of segments ?? []) {
    const source = finalText(segment?.source);
    const target = finalText(segment?.target);
    if (!source && !target) continue;
    rows.push([
      segment.seq, segment.side, wholeMs(segment.t0), wholeMs(segment.t1),
      sideLang(segment.source), cell(source),
      sideLang(segment.target), cell(target), cell(target ? String(segment.target.roman ?? '').trim() : ''),
    ]);
  }
  return `${opts.bom ? '\uFEFF' : ''}${rows.map((row) => row.map(csvField).join(',')).join('\r\n')}\r\n`;
}

// ---------------------------------------------------------------------------------------------
// Session → JSON
// ---------------------------------------------------------------------------------------------

/**
 * @param {unknown} value
 * @param {Set<object>} [ancestors]
 * @returns {unknown} the JSON-able part of a value with object keys in code-unit order: plain objects, arrays and
 *   primitives survive, as does anything with a toJSON (dates); streams, DOM nodes, functions and cycles do not
 */
function canonical(value, ancestors = new Set()) {
  if (typeof value === 'bigint') return String(value);
  if (value === null || typeof value !== 'object') return typeof value === 'function' || typeof value === 'symbol' ? undefined : value;
  if (typeof (/** @type {{toJSON?: unknown}} */ (value)).toJSON === 'function') return value;
  const proto = Object.getPrototypeOf(value);
  const plain = proto === null || proto === Object.prototype;
  if ((!plain && !Array.isArray(value)) || ancestors.has(value)) return undefined;
  ancestors.add(value);
  const copy = Array.isArray(value)
    ? value.map((item) => canonical(item, ancestors) ?? null)
    : Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key], ancestors)]));
  ancestors.delete(value);
  return copy;
}

/**
 * The whole session as an archive: `{ format: 'l10n-session', version: 1, session, segments }`, pretty-printed
 * with two spaces and a final newline. Stable: the same data always gives the same text, whatever order its
 * properties were set in — below the four top-level keys, object keys are sorted. Segments keep every field and
 * the order given, finished or not.
 *
 * @param {object|null|undefined} session   the session record (id, start time, languages, …)
 * @param {Iterable<Segment>|null|undefined} segments
 * @returns {string}
 * @throws {TypeError} when `segments` is not iterable (arguments swapped, say): better no file than an archive
 *   that silently holds no segments
 */
export function toJson(session, segments) {
  const archive = {
    format: 'l10n-session',
    version: 1,
    session: canonical(session) ?? null,
    segments: canonical([...(segments ?? [])]),
  };
  return `${JSON.stringify(archive, null, 2)}\n`;
}

// ---------------------------------------------------------------------------------------------
// Segments → TMX
// ---------------------------------------------------------------------------------------------

/** Written as the creation tool; l10n/tm.js recognises its own dialect by it when the file is imported. */
const TMX_TOOL = 'l10n';
const TMX_TOOL_VERSION = '2.0';

/** The property l10n/tm.js reads the translating engine from. */
const TMX_ENGINE_PROP = 'x-l10n-engine';

/** Characters XML 1.0 cannot carry at all: most C0 controls, U+FFFE, U+FFFF, lone surrogates. */
const XML_ILLEGAL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|\p{Cs}/gu;

/** A carriage return is escaped too: written raw, XML parsers turn it into a line feed. */
/** @type {Record<string, string>} */
const XML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\r': '&#13;' };

/** @param {unknown} text @returns {string} safe as element content and inside a double-quoted attribute */
const escapeXml = (text) => String(text).replace(XML_ILLEGAL, '').replace(/[&<>"\r]/g, (char) => XML_ESCAPES[char]);

/** @param {string} a @param {string} b @returns {boolean} the same language tag */
const sameLang = (a, b) => a.toLowerCase() === b.toLowerCase();

/**
 * @param {{src: string, tgt: string}[]} units
 * @param {string} [wanted]   the session's source language
 * @returns {string} the header's `srclang`: `wanted` when every unit has a variant in it, else the language every
 *   unit was translated from, else '*all*'
 */
function headerSourceLang(units, wanted) {
  if (wanted) return units.every((unit) => sameLang(unit.src, wanted) || sameLang(unit.tgt, wanted)) ? wanted : '*all*';
  const first = units[0]?.src;
  return first && units.every((unit) => sameLang(unit.src, first)) ? first : '*all*';
}

/**
 * The transcript as a translation memory: TMX 1.4b, one `<tu>` per segment whose source and target are both
 * final and not blank, in the order given. Each unit names its own source language (`srclang`), carries the
 * source variant first, and records the engine that translated it; `xml:lang` comes from the segment.
 *
 * The header's `srclang` is `opts.srcLang` when every unit has a variant in it, else the one language every
 * unit was translated from, else `*all*` (a conversation runs both ways).
 *
 * @param {Iterable<Segment>} segments
 * @param {{srcLang?: string, tgtLang?: string}} [opts]
 *   the session's language pair: names the header's source language and stands in where a segment does not say
 *   what language a side is in ('auto' that was never detected)
 * @returns {string}
 */
export function toTmx(segments, opts = {}) {
  const units = [];
  for (const segment of segments ?? []) {
    const source = finalText(segment?.source);
    const target = finalText(segment?.target);
    if (!source || !target) continue;
    units.push({
      source,
      target,
      src: sideLang(segment.source, opts.srcLang),
      tgt: sideLang(segment.target, opts.tgtLang),
      engine: segment.target.engine,
    });
  }
  const srclang = headerSourceLang(units, opts.srcLang);
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<tmx version="1.4">',
    `  <header creationtool="${TMX_TOOL}" creationtoolversion="${TMX_TOOL_VERSION}" segtype="sentence" o-tmf="${TMX_TOOL}" adminlang="en" srclang="${escapeXml(srclang)}" datatype="plaintext"/>`,
    '  <body>',
  ];
  for (const unit of units) {
    lines.push(`    <tu srclang="${escapeXml(unit.src)}">`);
    if (unit.engine) lines.push(`      <prop type="${TMX_ENGINE_PROP}">${escapeXml(unit.engine)}</prop>`);
    lines.push(
      `      <tuv xml:lang="${escapeXml(unit.src)}"><seg>${escapeXml(unit.source)}</seg></tuv>`,
      `      <tuv xml:lang="${escapeXml(unit.tgt)}"><seg>${escapeXml(unit.target)}</seg></tuv>`,
      '    </tu>',
    );
  }
  lines.push('  </body>', '</tmx>', '');
  return lines.join('\n');
}
