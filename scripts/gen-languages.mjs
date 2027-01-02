#!/usr/bin/env node
// Generates web/js/core/languages.data.js — the rows of the language registry.
//
//   node scripts/gen-languages.mjs            write the data file (refuses to drop hand edits, see below)
//   node scripts/gen-languages.mjs --check    exit 1 when the data file is not what this script produces (CI)
//   node scripts/gen-languages.mjs --force    write even when rows on disk differ from the generated ones
//   node scripts/gen-languages.mjs --print    print the generated file to stdout, write nothing
//
// Every fact in the data file comes from a table in THIS file:
//   ENGINE_TABLES   which engine understands which language, and under which code
//   OVERRIDES       names / autonyms / scripts / regions that ICU lacks or gets wrong for a language picker
//   SEARCH_ALIASES  other names people type for a language
// Whatever is not overridden is filled in from ICU (Intl.DisplayNames, Intl.Locale#maximize). ICU data changes
// between Node releases, and people fix rows by hand in the data file: both would be lost by a blind rewrite. So the
// script compares what it is about to write with the rows on disk and stops, listing the differences, unless --force
// is given. The fix for a wrong row is a line in OVERRIDES, never an edit of the generated file.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const OUT = fileURLToPath(new URL('../web/js/core/languages.data.js', import.meta.url));

/** Engines in the order they are written in a row. */
const ENGINES = ['ws', 'wh', 'live', 'bh', 'gt', 'cmt'];

/**
 * Engine support. A token is an app code, or `app=engineCode` when the engine wants another code.
 * Sources and how far each was verified: see HEADER below (it is copied into the data file).
 */
const ENGINE_TABLES = {
  // Google Translate web endpoint: the `tl` keys of translate.googleapis.com/translate_a/l?client=gtx&hl=en
  gt: `
    aa ab ace ach af ak alz am ar as av awa ay az ba bal ban bbc bci be bem ber ber-Latn bew bg bho bik bm bn bo br
    bs bts btx bua ca ce ceb cgg ch chk chm ckb cnh co crh crh-Latn crs cs cv cy da de din doi dov dv dyu dz ee el
    en eo es et eu fa fa-AF ff fi fil=tl fj fo fon fr fr-CA fur fy ga gaa gd gl gn gu gv ha haw he=iw hi hil hmn hr
    hrx ht hu hy iba id ig ilo is it iu iu-Latn ja jam jv=jw ka kac kek kg kha kk kl km kn ko kok=gom kr kri ktu ku
    kv ky la lb lg li lij lmo ln lo lt ltg lua luo lus lv mad mai mak mam mfe mg mh mi min mk ml mn mni=mni-Mtei mr
    ms ms-Arab mt mwr my ndc=ndc-ZW ne new nhe nl no nqo=bm-Nkoo nr nso nus ny oc om or os pa pa-Arab pag pam pap pl
    ps pt-BR=pt pt-PT qu rn ro rom ru rw sa sah sat sat-Latn scn sd se sg shn si sk sl sm sn so sq sr ss st su sus
    sv sw szl ta tcy te tet tg th ti tiv tk tn to tpi tr trp ts tt tum ty tyv udm ug uk ur uz ve vec vi war wo xh yi
    yo yua yue zap zh-Hans=zh-CN zh-Hant=zh-TW zu
  `,
  // openai/whisper tokenizer.py LANGUAGES (large-v3: 100 languages incl. yue). Regional rows reuse the base code.
  wh: `
    af am ar as az ba be bg bn bo br bs ca cs cy da de el en es et eu fa fa-AF=fa fi fil=tl fo fr fr-CA=fr gl gu ha
    haw he hi hr ht hu hy id is it ja jv=jw ka kk km kn ko la lb ln lo lt lv mg mi mk ml mn mr ms mt my ne nl no oc
    pa pl ps pt-BR=pt pt-PT=pt ro ru sa sd si sk sl sn so sq sr su sv sw ta te tg th tk tr tt uk ur uz vi yi yo yue
    zh-Hans=zh zh-Hant=zh
  `,
  // Gemini Live translate targets: RealtimeTranslator.SUPPORTED of v1 (git show 9a1b329:web/realtime.js)
  live: `
    af ak am ar az be bg bn ca cs da de el en es et eu fa fa-AF=fa fi fil fr fr-CA=fr gl gu ha he hi hr hu hy id is
    it ja jv ka kk km kn ko lo lt lv mk ml mn mr ms my ne nl no pa pl pt-BR pt-PT ro ru rw sd si sk sl sq sr su sv
    sw ta te th tr uk ur uz vi zh-Hans zh-Hant zu
  `,
  // Chrome built-in Translator API language packs (39 codes of the Chrome documentation table)
  cmt: `
    ar bg bn cs da de el en es fi fr fr-CA=fr he hi hr hu id it ja kn ko lt mr nl no pl pt-BR=pt pt-PT=pt ro ru sk
    sl sv ta te th tr uk vi zh-Hans=zh zh-Hant
  `,
  // Web Speech API recognition in Chrome: the default tag per language (other regions: WEB_SPEECH_TAGS)
  ws: `
    af=af-ZA am=am-ET ar=ar-EG az=az-AZ bg=bg-BG bn=bn-BD bs=bs-BA ca=ca-ES cs=cs-CZ da=da-DK de=de-DE el=el-GR
    en=en-US es=es-ES et=et-EE eu=eu-ES fa=fa-IR fi=fi-FI fil=fil-PH fr=fr-FR fr-CA gl=gl-ES gu=gu-IN he=he-IL
    hi=hi-IN hr=hr-HR hu=hu-HU hy=hy-AM id=id-ID is=is-IS it=it-IT ja=ja-JP jv=jv-ID ka=ka-GE kk=kk-KZ km=km-KH
    kn=kn-IN ko=ko-KR lo=lo-LA lt=lt-LT lv=lv-LV mk=mk-MK ml=ml-IN mn=mn-MN mr=mr-IN ms=ms-MY my=my-MM ne=ne-NP
    nl=nl-NL no=nb-NO pa=pa-Guru-IN pl=pl-PL pt-BR pt-PT ro=ro-RO ru=ru-RU si=si-LK sk=sk-SK sl=sl-SI sq=sq-AL
    sr=sr-RS su=su-ID sv=sv-SE sw=sw-TZ ta=ta-IN te=te-IN th=th-TH tr=tr-TR uk=uk-UA ur=ur-PK uz=uz-UZ vi=vi-VN
    yue=yue-Hant-HK zh-Hans=cmn-Hans-CN zh-Hant=cmn-Hant-TW zu=zu-ZA
  `,
  // Bhashini (ULCA codes): the 22 scheduled languages of India + English. Konkani is 'gom' on Bhashini.
  bh: `
    as bn brx doi en gu hi kn kok=gom ks mai ml mni mr ne or pa sa sat sd ta te ur
  `,
};

/** Languages with more than one Web Speech region: every tag Chrome's recogniser accepts for them. */
const WEB_SPEECH_TAGS = {
  ar: 'ar-AE ar-BH ar-DZ ar-EG ar-IL ar-IQ ar-JO ar-KW ar-LB ar-MA ar-MR ar-OM ar-PS ar-QA ar-SA ar-SY ar-TN ar-YE',
  bn: 'bn-BD bn-IN',
  de: 'de-AT de-CH de-DE',
  en: 'en-AU en-CA en-GB en-GH en-HK en-IE en-IN en-KE en-NG en-NZ en-PH en-PK en-SG en-TZ en-US en-ZA',
  es: 'es-AR es-BO es-CL es-CO es-CR es-DO es-EC es-ES es-GT es-HN es-MX es-NI es-PA es-PE es-PR es-PY es-SV es-US es-UY es-VE',
  fr: 'fr-BE fr-CA fr-CH fr-FR',
  it: 'it-CH it-IT',
  nl: 'nl-BE nl-NL',
  sw: 'sw-KE sw-TZ',
  ta: 'ta-IN ta-LK ta-MY ta-SG',
  ur: 'ur-IN ur-PK',
  'zh-Hans': 'cmn-Hans-CN cmn-Hans-HK',
};

/** The 22 languages of the Eighth Schedule to the Constitution of India. */
const SCHEDULED_INDIAN = 'as bn brx doi gu hi kn ks kok mai ml mni mr ne or pa sa sat sd ta te ur'.split(' ');

/** Scripts written right to left (of the scripts used by any row, plus the ones a future row may bring). */
const RTL_SCRIPTS = new Set(['Arab', 'Hebr', 'Thaa', 'Syrc', 'Nkoo', 'Adlm', 'Rohg', 'Mand', 'Samr']);

/**
 * Manual data, one language per line:  code | English name | autonym | script | region
 * '=' (or a missing column) keeps what ICU says. Autonyms taken from ICU get their first letter capitalised (a
 * language picker is a list, and CLDR title-cases language names in lists); autonyms given here are used verbatim,
 * which is how 'isiZulu' keeps its lower-case prefix.
 * Where the autonym column repeats the English name, no attested autonym was found (marked "?" at the line end).
 */
const OVERRIDES = parseTable(`
  aa       | =                           | Qafar af
  ab       | Abkhaz                      | Аԥсшәа
  ace      | =                           | Bahsa Acèh
  ach      | Acholi                      | Acoli
  ak       | =                           | Akan
  alz      | Alur                        | Alur                    | Latn | CD      ?
  av       | Avar                        | Авар мацӀ
  awa      | =                           | अवधी
  ay       | =                           | Aymar aru
  az       | =                           | Azərbaycanca
  ba       | =                           | Башҡортса
  bal      | Balochi                     | بلۏچی
  ban      | =                           | Basa Bali
  bbc      | =                           | Hata Batak Toba
  bci      | Baoulé                      | Wawle                   | Latn | CI
  bew      | =                           | Basè Betawi
  bik      | =                           | Bikol
  bm       | =                           | Bamanankan
  bn       | Bengali                     | =
  bts      | Batak Simalungun            | Sahap Simalungun        | Latn | ID
  btx      | Batak Karo                  | Cakap Karo              | Latn | ID
  bua      | Buryat                      | Буряад хэлэн
  ber      | Tamazight (Tifinagh)        | ⵜⴰⵎⴰⵣⵉⵖⵜ                | Tfng | MA
  ber-Latn | Tamazight (Latin)           | Tamaziɣt                | Latn | MA
  ce       | =                           | Нохчийн мотт
  cgg      | Kiga                        | Rukiga
  ch       | =                           | Chamoru
  chk      | =                           | Chuuk
  chm      | Meadow Mari                 | Олык марий
  ckb      | Kurdish (Sorani)            | کوردیی ناوەندی
  cnh      | Hakha Chin                  | Laiholh                 | Latn | MM
  co       | =                           | Corsu
  crh      | Crimean Tatar (Cyrillic)    | Къырымтатарджа          | Cyrl | UA
  crh-Latn | =                           | Qırımtatarca            | Latn | UA
  crs      | Seychellois Creole          | Seselwa
  din      | =                           | Thuɔŋjäŋ
  dov      | Dombe                       | Dombe                   | Latn | ZW      ?
  dv       | Dhivehi                     | ދިވެހި
  dyu      | =                           | Julakan
  fa-AF    | =                           | دری
  ff       | =                           | Fulfulde
  fj       | =                           | Vosa Vakaviti
  fon      | =                           | Fɔ̀ngbè
  fr-CA    | French (Canada)             | Français (Canada)
  gn       | =                           | Avañe’ẽ
  hil      | =                           | Hiligaynon
  hmn      | =                           | Hmoob
  hrx      | Hunsrik                     | Hunsrik                 | Latn | BR
  ht       | =                           | Kreyòl ayisyen
  iba      | =                           | Jaku Iban
  id       | =                           | Bahasa Indonesia
  ilo      | Ilocano                     | Ilokano
  iu       | =                           | ᐃᓄᒃᑎᑐᑦ
  iu-Latn  | =                           | Inuktitut
  jam      | Jamaican Patois             | Patwa
  jv       | =                           | Basa Jawa
  kac      | Jingpo                      | Jinghpaw
  kek      | =                           | Qʼeqchiʼ
  kg       | Kikongo                     | Kikongo
  kha      | =                           | Khasi                                            ?
  kr       | =                           | Kanuri
  kri      | =                           | Krio
  ktu      | Kituba                      | Kituba                  | Latn | CD
  ku       | Kurdish (Kurmanji)          | Kurdî (Kurmancî)
  kv       | =                           | Коми кыв
  la       | =                           | Latina
  lg       | Luganda                     | =
  li       | =                           | Limburgs
  ltg      | =                           | Latgaļu
  lua      | Tshiluba                    | Cilubà
  lus      | =                           | Mizo ṭawng
  mad      | =                           | Madhurâ
  mak      | Makassar                    | Basa Mangkasara’
  mam      | Mam                         | Qyool Mam               | Latn | GT
  mfe      | Mauritian Creole            | Kreol morisien
  mh       | =                           | Kajin Ṃajeḷ
  mi       | =                           | Māori
  min      | =                           | Baso Minangkabau
  mni      | Manipuri (Meitei)           | ꯃꯩꯇꯩꯂꯣꯟ                 | Mtei | IN
  ms       | =                           | Bahasa Melayu
  ms-Arab  | Malay (Jawi)                | بهاس ملايو
  mwr      | =                           | मारवाड़ी
  ndc      | Ndau                        | Ndau                    | Latn | ZW      ?
  new      | Newari (Nepal Bhasa)        | नेपाल भाषा
  nhe      | Nahuatl (Eastern Huasteca)  | Nawatlajtoli            | Latn | MX
  no       | =                           | Norsk
  nqo      | =                           | ߒߞߏ
  nr       | =                           | isiNdebele
  nso      | Sepedi                      | Sepedi
  ny       | Chichewa                    | Chichewa
  om       | =                           | Afaan Oromoo
  os       | Ossetian                    | Ирон
  pa-Arab  | Punjabi (Shahmukhi)         | پنجابی
  pag      | =                           | Pangasinan
  pam      | Kapampangan                 | Kapampangan
  pap      | =                           | Papiamentu
  pt-BR    | Portuguese (Brazil)         | Português (Brasil)
  pt-PT    | Portuguese (Portugal)       | Português (Portugal)
  rom      | Romani                      | Rromani ćhib
  sa       | =                           | संस्कृतम्
  sah      | =                           | Саха тыла
  sat-Latn | =                           | Santali
  sm       | =                           | Gagana Sāmoa
  sn       | =                           | chiShona
  ss       | =                           | siSwati
  st       | Sesotho                     | =
  sus      | =                           | Sosoxui
  tet      | =                           | Tetun
  tcy      | =                           | ತುಳು
  tiv      | =                           | Tiv
  to       | =                           | Lea faka-Tonga
  tpi      | =                           | Tok Pisin
  trp      | Kokborok                    | Kokborok                | Latn | IN
  ts       | =                           | Xitsonga
  tt       | =                           | Татарча
  tum      | =                           | Chitumbuka
  ty       | =                           | Reo Tahiti
  tyv      | Tuvan                       | Тыва дыл
  udm      | =                           | Удмурт кыл
  uz       | =                           | Oʻzbekcha
  ve       | =                           | Tshivenḓa
  vec      | =                           | Vèneto
  war      | =                           | Winaray
  xh       | =                           | isiXhosa
  yo       | =                           | Yorùbá
  yua      | Yucatec Maya                | Maayaʼ tʼaan            | Latn | MX
  zap      | =                           | Zapotec                                          ?
  zh-Hans  | Chinese (Simplified)        | 简体中文
  zh-Hant  | Chinese (Traditional)       | 繁體中文
  zu       | =                           | isiZulu
`);

/** Other names people search for: exonyms, older names, names in a second script. `;`-separated. */
const SEARCH_ALIASES = {
  ab: 'Abkhazian', ak: 'Twi', as: 'Asamiya', av: 'Avaric', bal: 'Baluchi', ber: 'Berber; Amazigh',
  'ber-Latn': 'Berber; Amazigh; Tamazight', bn: 'Bangla', brx: 'Boro; बड़ो', bua: 'Buriat', ca: 'Valencian',
  ceb: 'Bisaya; Visayan', cgg: 'Chiga', chm: 'Mari', ckb: 'Sorani; Central Kurdish; سۆرانی; کوردی', cnh: 'Lai; Laiholh',
  crs: 'Seselwa; Kreol', dv: 'Maldivian; Divehi', es: 'Castilian; Castellano', fa: 'Farsi',
  'fa-AF': 'Afghan Persian; Dari Persian', ff: 'Fulani; Pulaar; Peul', fil: 'Tagalog; Pilipino', 'fr-CA': 'Canadian French; Québécois',
  fy: 'Frisian; West Frisian', gd: 'Scots Gaelic', hi: 'हिंदी', hil: 'Ilonggo', ht: 'Kreyol', id: 'Bahasa',
  ilo: 'Iloko', iu: 'Inuktut', 'iu-Latn': 'Inuktut', jam: 'Jamaican Creole', kac: 'Kachin', kg: 'Kongo',
  kha: 'Ka Ktien Khasi', kl: 'Greenlandic', km: 'Cambodian', kok: 'Goan Konkani; Konknni; ಕೊಂಕಣಿ',
  ks: 'Koshur; कॉशुर', ku: 'Kurmanji; Northern Kurdish', ky: 'Kirghiz', lg: 'Ganda', lo: 'Laotian',
  lua: 'Luba-Kasai; Luba-Lulua', lus: 'Lushai', mak: 'Makasar', mfe: 'Morisyen', min: 'Minang',
  mni: 'Meiteilon; Meetei; মৈতৈলোন্; মণিপুরী', ms: 'Malaysian', 'ms-Arab': 'Jawi', mwr: 'Marwadi; Rajasthani',
  my: 'Myanmar', ndc: 'chiNdau', new: 'Newar; Nepal Bhasa', nl: 'Flemish; Vlaams', no: 'Bokmål; Norsk bokmål',
  nqo: 'NKo; Manding', nr: 'South Ndebele; Southern Ndebele', nso: 'Northern Sotho; Sesotho sa Leboa; Pedi',
  ny: 'Nyanja; Chinyanja', or: 'Oriya', os: 'Ossetic', pa: 'Panjabi; Gurmukhi', 'pa-Arab': 'Panjabi; Western Punjabi; Shahmukhi',
  pam: 'Pampanga', ps: 'Pushto; Pakhto', 'pt-BR': 'Brazilian Portuguese', 'pt-PT': 'European Portuguese',
  rn: 'Kirundi', ro: 'Moldovan; Moldavian', rw: 'Rwanda', sah: 'Sakha', sat: 'Santhali; Ol Chiki',
  'sat-Latn': 'Santhali', sd: 'सिन्धी', se: 'Sami; Saami', si: 'Sinhalese', ss: 'Swazi; Swati', st: 'Sotho; Southern Sotho',
  trp: 'Tripuri; Kókborok', tyv: 'Tuvinian', ug: 'Uighur', war: 'Waray-Waray', yue: '广东话; 廣東話; 粤语',
  zap: 'Diidxazá', 'zh-Hans': 'Mandarin; 中文; 普通话', 'zh-Hant': 'Mandarin; 中文; 國語',
};

const HEADER = `// GENERATED by scripts/gen-languages.mjs — do not edit by hand: fix the tables in that script and re-run it.
//
// The rows of the language registry (web/js/core/languages.js turns them into Lang objects).
//
// Row: [code, English name, autonym, ISO 15924 script, rtl, default region, engines, group?]
//   engines  space-separated engine ids; 'gt' means the engine uses the app code, 'gt:iw' that it wants 'iw'.
//            ws = Web Speech API (Chrome) · wh = Whisper · live = Gemini Live translate · bh = Bhashini
//            gt = Google Translate web endpoint · cmt = Chrome on-device Translator API
//
// Where the engine data comes from, and how far it was checked (2027-01-01/02):
//   gt    VERIFIED against the live endpoint: every \`tl\` key of
//         https://translate.googleapis.com/translate_a/l?client=gtx&hl=en (249 codes). The value is the code the
//         endpoint itself lists (iw, jw, tl, zh-CN, zh-TW, pt = Brazilian, gom, mni-Mtei, bm-Nkoo, ndc-ZW …).
//   wh    VERIFIED against openai/whisper whisper/tokenizer.py LANGUAGES (100 codes, large-v3 adds yue). Rows that are
//         regional forms of a Whisper language reuse its code (pt-PT → pt, fr-CA → fr, fa-AF → fa, both zh rows → zh).
//   live  COPIED from v1 (RealtimeTranslator.SUPPORTED in git 9a1b329:web/realtime.js, itself from the Gemini Live
//         documentation table); not re-checked against the current documentation. fr-CA and fa-AF reuse fr / fa.
//   cmt   VERIFIED against the Chrome Translator API documentation table (39 codes; same list as Chromium's
//         components/on_device_translation/public/supported_languages.cc, per the platform research report).
//         pt-BR and pt-PT both use the 'pt' pack, fr-CA uses 'fr', zh-Hans uses 'zh'.
//   ws    APPROXIMATE. Chrome publishes no list for webkitSpeechRecognition. The rows are the union of the language
//         menu of Chrome's own Web Speech demo and the languages Google Cloud Speech-to-Text v1 serves with its
//         default model (the service Chrome's recogniser is backed by). A tag listed here can still fail on a
//         device; engines must treat 'language-not-supported' as a normal outcome. On-device recognition
//         (processLocally) covers far fewer languages and is not described here.
//   bh    The 22 scheduled languages + English, with the codes of the ULCA schema (ULCA-org/ULCA common-schemas)
//         and the Bhashini pipeline documentation (which writes Konkani as 'gom'). VERIFIED for the codes; which
//         task (speech, translation, voice) a language really has on a given day depends on the pipeline, and
//         'doi' / 'sat' appear in the schema and the model lists but in no documented example request.
//
// Scripts: a row states the script its engines read and write. Manipuri (mni) is listed as Meetei Mayek (Mtei)
// because that is what Google serves (its code is mni-Mtei); that Bhashini's 'mni' is Meetei Mayek too is FROM
// MEMORY of the IndicTrans2 deployment, not verified — its models also exist for Bengali-script Manipuri.
// Kashmiri and Sindhi are the Arabic-script forms (Bhashini also has Devanagari voices for both).
//
// Names: ICU (CLDR) English names and autonyms, reviewed by hand; corrections are the OVERRIDES table of the
// generator. Autonyms for languages ICU has no locale for come from MediaWiki's language-name table and the
// infoboxes of the English Wikipedia articles; five rows (alz, dov, kha, ndc, zap) carry the English name because no
// attested autonym was found. Script and region are CLDR's likely subtags unless overridden.
`;

// ----------------------------------------------------------------------------------------------------------------

/** @param {string} text  @returns {Map<string, {name?: string, autonym?: string, script?: string, region?: string}>} */
function parseTable(text) {
  const table = new Map();
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\s+\?\s*$/, '').trim();
    if (!line) continue;
    const [code, name, autonym, script, region] = line.split('|').map((cell) => cell.trim());
    const keep = (value) => (value && value !== '=' ? value : undefined);
    if (table.has(code)) throw new Error(`OVERRIDES lists ${code} twice`);
    table.set(code, { name: keep(name), autonym: keep(autonym), script: keep(script), region: keep(region) });
  }
  return table;
}

/** @param {string} text  'hi kok=gom' → Map { hi → hi, kok → gom } */
function parseEngineTable(text) {
  const map = new Map();
  for (const token of text.split(/\s+/).filter(Boolean)) {
    const [app, engineCode = app] = token.split('=');
    if (map.has(app)) throw new Error(`engine table lists ${app} twice`);
    map.set(app, engineCode);
  }
  return map;
}

/** ICU's display name of `code` in `locale`, or undefined when ICU has no real name (it would echo the code). */
function icuName(code, locale) {
  try {
    if (Intl.DisplayNames.supportedLocalesOf([locale]).length === 0) return undefined;
    return new Intl.DisplayNames(locale, { type: 'language', fallback: 'none' }).of(code) || undefined;
  } catch {
    return undefined;
  }
}

/** Scripts whose letters have case in everyday writing (Georgian has capitals in Unicode, but does not use them). */
const CASED_SCRIPTS = new Set(['Latn', 'Cyrl', 'Grek', 'Armn']);

/** Upper-case the first letter the way `lang` does it (Turkish i → İ); scripts without case are left alone. */
function capitalise(text, lang, script) {
  if (!CASED_SCRIPTS.has(script)) return text;
  const [first = '', ...rest] = Array.from(text);
  return first.toLocaleUpperCase(lang) + rest.join('');
}

/** Build one row from ICU + the manual tables. Throws when a fact is missing: no guessing. */
function buildRow(code, engines) {
  const override = OVERRIDES.get(code) || {};
  const likely = new Intl.Locale(code).maximize();
  const language = new Intl.Locale(code).language;

  const name = override.name || icuName(code, 'en');
  const icuAutonym = icuName(code, code);
  const script = override.script || likely.script;
  const autonym = override.autonym || (icuAutonym && capitalise(icuAutonym, language, script));
  const region = override.region || likely.region;
  for (const [field, value] of Object.entries({ name, autonym, script, region })) {
    if (!value) throw new Error(`${code}: ICU has no ${field}; add it to OVERRIDES`);
  }
  if (override.name && override.name === icuName(code, 'en')) notes.push(`${code}: name override equals ICU ("${name}")`);

  const support = ENGINES.filter((engine) => engines[engine].has(code))
    .map((engine) => (engines[engine].get(code) === code ? engine : `${engine}:${engines[engine].get(code)}`))
    .join(' ');
  const row = [code, name.normalize('NFC'), autonym.normalize('NFC'), script, RTL_SCRIPTS.has(script), region, support];
  if (SCHEDULED_INDIAN.includes(code)) row.push('indian');
  return row;
}

const quote = (text) => `'${String(text).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

function formatRow(row) {
  const [code, name, autonym, script, rtl, region, support, group] = row;
  const cells = [quote(name), quote(autonym), quote(script), String(rtl), quote(region), quote(support)];
  if (group) cells.push(quote(group));
  return `  [${`${quote(code)},`.padEnd(12)}${cells.join(', ')}],`;
}

function formatRecord(name, doc, record) {
  const lines = Object.keys(record).sort().map((key) => `  ${quote(key)}: ${quote(record[key])},`);
  return `${doc}\nexport const ${name} = {\n${lines.join('\n')}\n};\n`;
}

/** @type {string[]} */
const notes = [];

function generate() {
  const engines = Object.fromEntries(ENGINES.map((engine) => [engine, parseEngineTable(ENGINE_TABLES[engine])]));
  const codes = [...new Set(ENGINES.flatMap((engine) => [...engines[engine].keys()]))].sort();

  for (const code of OVERRIDES.keys()) if (!codes.includes(code)) throw new Error(`OVERRIDES has ${code}, which no engine lists`);
  for (const code of Object.keys(SEARCH_ALIASES)) if (!codes.includes(code)) throw new Error(`SEARCH_ALIASES has ${code}, which no engine lists`);
  for (const code of Object.keys(WEB_SPEECH_TAGS)) {
    const tags = WEB_SPEECH_TAGS[code].split(' ');
    if (!tags.includes(engines.ws.get(code))) throw new Error(`WEB_SPEECH_TAGS.${code} lacks the default tag ${engines.ws.get(code)}`);
  }
  for (const code of SCHEDULED_INDIAN) if (!codes.includes(code)) throw new Error(`scheduled language ${code} is missing`);

  const rows = codes.map((code) => buildRow(code, engines));
  const body = [
    HEADER,
    '/**',
    ' * @typedef {[code: string, name: string, autonym: string, script: string, rtl: boolean, region: string,',
    ' *            engines: string, group?: string]} LanguageRow',
    ' */',
    '',
    '/** @type {LanguageRow[]} */',
    'export const LANGUAGE_ROWS = [',
    ...rows.map(formatRow),
    '];',
    '',
    formatRecord(
      'WEB_SPEECH_TAGS',
      '/**\n * Every Web Speech tag of the languages Chrome recognises in more than one region (the row holds the default).\n * @type {Record<string, string>}\n */',
      WEB_SPEECH_TAGS,
    ),
    formatRecord(
      'SEARCH_ALIASES',
      '/**\n * Other names people type when they look for a language (exonyms, older names, a second script); `;`-separated.\n * @type {Record<string, string>}\n */',
      SEARCH_ALIASES,
    ),
  ].join('\n');
  return { text: body, rows };
}

/** Rows of the file on disk, keyed by code, as the exact source line (so any hand edit shows up). */
function rowsOnDisk() {
  const found = new Map();
  if (!existsSync(OUT)) return found;
  for (const line of readFileSync(OUT, 'utf8').split('\n')) {
    const match = /^\s*\[\s*'([^']+)',/.exec(line);
    if (match) found.set(match[1], line.trim());
  }
  return found;
}

function main() {
  const flags = new Set(process.argv.slice(2));
  const { text, rows } = generate();
  if (flags.has('--print')) { process.stdout.write(text); return; }

  const current = existsSync(OUT) ? readFileSync(OUT, 'utf8') : null;
  if (current === text) { console.log(`languages.data.js is up to date (${rows.length} languages)`); return; }
  if (flags.has('--check')) {
    console.error('languages.data.js differs from what scripts/gen-languages.mjs generates; run the script.');
    process.exit(1);
  }

  const before = rowsOnDisk();
  const after = new Map(rows.map((row) => [row[0], formatRow(row).trim()]));
  const changed = [...before.keys()].filter((code) => after.has(code) && after.get(code) !== before.get(code));
  const removed = [...before.keys()].filter((code) => !after.has(code));
  const added = [...after.keys()].filter((code) => !before.has(code));
  for (const code of changed) console.log(`changed ${code}\n  on disk:   ${before.get(code)}\n  generated: ${after.get(code)}`);
  if (removed.length) console.log(`removed: ${removed.join(' ')}`);
  if (added.length && before.size) console.log(`added: ${added.join(' ')}`);
  for (const note of notes) console.log(`note: ${note}`);

  if ((changed.length || removed.length) && !flags.has('--force')) {
    console.error(`\n${changed.length} row(s) on disk differ from the generated ones and ${removed.length} would disappear.`);
    console.error('If a row was fixed by hand, move the fix into OVERRIDES in this script. Re-run with --force to overwrite.');
    process.exit(1);
  }
  writeFileSync(OUT, text);
  console.log(`wrote ${OUT} (${rows.length} languages)`);
}

main();
