import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  LANGUAGES, ENGINES, getLang, resolveLang, supports, engineCode, speechTag, localeFor, byGroup, searchLanguages,
  foldForSearch,
} from '../../web/js/core/languages.js';
import { LANGUAGE_ROWS, WEB_SPEECH_TAGS, SEARCH_ALIASES } from '../../web/js/core/languages.data.js';

/** The 22 languages of the Eighth Schedule to the Constitution of India. */
const SCHEDULED = ['as', 'bn', 'brx', 'doi', 'gu', 'hi', 'kn', 'ks', 'kok', 'mai', 'ml', 'mni', 'mr', 'ne', 'or', 'pa', 'sa', 'sat', 'sd', 'ta', 'te', 'ur'];
const RTL_SCRIPTS = new Set(['Arab', 'Hebr', 'Thaa', 'Syrc', 'Nkoo', 'Adlm']);

const codes = (/** @type {{code: string}[]} */ langs) => langs.map((lang) => lang.code);
const code = (/** @type {string} */ tag) => resolveLang(tag)?.code ?? null;
const isWellFormed = (/** @type {string} */ tag) => { try { Intl.getCanonicalLocales(tag); return true; } catch { return false; } };

describe('registry data', () => {
  test('offers at least 130 languages, each code unique and a well-formed BCP-47 tag', () => {
    assert.ok(LANGUAGES.length >= 130, `only ${LANGUAGES.length} languages`);
    assert.equal(new Set(codes(LANGUAGES)).size, LANGUAGES.length);
    assert.equal(new Set(LANGUAGES.map((lang) => lang.code.toLowerCase())).size, LANGUAGES.length, 'codes differ only by case');
    for (const lang of LANGUAGES) assert.ok(isWellFormed(lang.code), `${lang.code} is not a BCP-47 tag`);
  });

  test('a code carries a script or region only in its canonical spelling', () => {
    for (const lang of LANGUAGES) {
      assert.match(lang.code, /^[a-z]{2,3}(-[A-Z][a-z]{3})?(-[A-Z]{2})?$/, lang.code);
    }
  });

  test('every language has an English name, an autonym and a region, in NFC without stray spaces', () => {
    for (const lang of LANGUAGES) {
      for (const field of ['name', 'autonym']) {
        const value = lang[field];
        assert.equal(typeof value, 'string', `${lang.code}.${field}`);
        assert.ok(value.length > 0, `${lang.code}.${field} is empty`);
        assert.equal(value, value.normalize('NFC'), `${lang.code}.${field} is not NFC`);
        assert.equal(value, value.trim(), `${lang.code}.${field} has outer spaces`);
      }
      assert.match(lang.region, /^(?:[A-Z]{2}|\d{3})$/, `${lang.code}.region`);
      assert.ok(isWellFormed(`${lang.code.split('-')[0]}-${lang.region}`), `${lang.code}.region`);
    }
  });

  test('English names are unique, so the picker never shows two identical entries', () => {
    const names = LANGUAGES.map((lang) => lang.name);
    assert.deepEqual(names.filter((name, i) => names.indexOf(name) !== i), []);
  });

  test('every script is a real ISO 15924 code', () => {
    const scripts = new Intl.DisplayNames('en', { type: 'script', fallback: 'none' });
    for (const lang of LANGUAGES) {
      assert.match(lang.script, /^[A-Z][a-z]{3}$/, lang.code);
      assert.ok(scripts.of(lang.script), `${lang.code}: unknown script ${lang.script}`);
    }
  });

  test('rtl is true exactly for right-to-left scripts', () => {
    for (const lang of LANGUAGES) {
      assert.equal(lang.rtl, RTL_SCRIPTS.has(lang.script), `${lang.code} (${lang.script})`);
    }
    assert.deepEqual(['ar', 'he', 'ur', 'fa', 'ks', 'sd', 'dv', 'nqo', 'yi', 'pa-Arab'].map((c) => getLang(c).rtl), Array(10).fill(true));
    assert.deepEqual(['hi', 'en', 'zh-Hans', 'ta', 'pa', 'mni'].map((c) => getLang(c).rtl), Array(6).fill(false));
  });

  test('an autonym is written in the script of its row', () => {
    /** Unicode scripts that make up the composite ISO 15924 codes. */
    const composite = { Jpan: ['Han', 'Hiragana', 'Katakana'], Kore: ['Hangul', 'Han'], Hans: ['Han'], Hant: ['Han'] };
    for (const lang of LANGUAGES) {
      const scripts = composite[lang.script] || [lang.script];
      const own = new RegExp(`[${scripts.map((script) => `\\p{Script=${script}}`).join('')}]`, 'u');
      const letters = Array.from(lang.autonym).filter((char) => /\p{L}/u.test(char));
      assert.ok(letters.some((char) => own.test(char)), `${lang.code}: "${lang.autonym}" has no ${lang.script} letter`);
      const foreign = letters.filter((char) => !own.test(char) && !/\p{Script=Common}/u.test(char));
      assert.deepEqual(foreign, [], `${lang.code}: "${lang.autonym}" mixes scripts`);
    }
  });

  test('autonyms of the major and the Indian languages are the expected ones', () => {
    const expected = {
      hi: 'हिन्दी', bn: 'বাংলা', ta: 'தமிழ்', te: 'తెలుగు', mr: 'मराठी', gu: 'ગુજરાતી', kn: 'ಕನ್ನಡ', ml: 'മലയാളം', pa: 'ਪੰਜਾਬੀ',
      or: 'ଓଡ଼ିଆ', as: 'অসমীয়া', ur: 'اردو', ne: 'नेपाली', sa: 'संस्कृतम्', ks: 'کٲشُر', sd: 'سنڌي', kok: 'कोंकणी', mai: 'मैथिली',
      doi: 'डोगरी', sat: 'ᱥᱟᱱᱛᱟᱲᱤ', mni: 'ꯃꯩꯇꯩꯂꯣꯟ', en: 'English', es: 'Español', fr: 'Français', de: 'Deutsch', ru: 'Русский',
      ar: 'العربية', he: 'עברית', ja: '日本語', ko: '한국어', 'zh-Hans': '简体中文', 'zh-Hant': '繁體中文', tr: 'Türkçe', el: 'Ελληνικά',
      ka: 'ქართული', zu: 'isiZulu', vi: 'Tiếng Việt', th: 'ไทย',
    };
    for (const [c, autonym] of Object.entries(expected)) assert.equal(getLang(c)?.autonym, autonym.normalize('NFC'), c);
  });

  test('the 22 scheduled languages of India are present and are exactly the "indian" group', () => {
    for (const c of SCHEDULED) assert.equal(getLang(c)?.group, 'indian', c);
    assert.deepEqual(codes(LANGUAGES.filter((lang) => lang.group === 'indian')).sort(), [...SCHEDULED].sort());
    for (const lang of LANGUAGES) assert.ok(lang.group === undefined || lang.group === 'indian', lang.code);
    for (const c of SCHEDULED) assert.ok(supports(c, 'bh'), `Bhashini must cover ${c}`);
  });

  test('engine support only names known engines, with well-formed codes', () => {
    for (const lang of LANGUAGES) {
      const engines = Object.keys(lang.s);
      assert.ok(engines.length > 0, `${lang.code} is supported by no engine`);
      for (const engine of engines) {
        assert.ok(ENGINES.includes(/** @type {any} */ (engine)), `${lang.code}: unknown engine ${engine}`);
        assert.ok(isWellFormed(lang.s[engine]), `${lang.code}.s.${engine} = ${lang.s[engine]}`);
      }
    }
  });

  test('Web Speech tags name a region; regional lists include the default tag and belong to a language', () => {
    for (const lang of LANGUAGES) {
      if (lang.s.ws) assert.ok(new Intl.Locale(lang.s.ws).region, `${lang.code}: ${lang.s.ws} has no region`);
    }
    for (const [c, list] of Object.entries(WEB_SPEECH_TAGS)) {
      const tags = list.split(' ');
      assert.ok(tags.includes(getLang(c)?.s.ws), `${c}: default tag missing from its regional list`);
      assert.equal(new Set(tags.map((tag) => new Intl.Locale(tag).region)).size, tags.length, `${c}: a region twice`);
    }
  });

  test('search aliases belong to languages of the registry', () => {
    for (const c of Object.keys(SEARCH_ALIASES)) assert.ok(getLang(c), c);
  });

  test('languages and their engine maps cannot be modified', () => {
    assert.ok(Object.isFrozen(LANGUAGES));
    const hindi = getLang('hi');
    assert.throws(() => { hindi.name = 'x'; }, TypeError);
    assert.throws(() => { /** @type {any} */ (hindi.s).gt = 'x'; }, TypeError);
    assert.throws(() => { /** @type {any} */ (LANGUAGES).push(hindi); }, TypeError);
    assert.equal(getLang('hi').name, 'Hindi');
  });

  test('the data file holds one row per language', () => {
    assert.equal(LANGUAGE_ROWS.length, LANGUAGES.length);
    assert.deepEqual(LANGUAGE_ROWS.map((row) => row[0]), codes(LANGUAGES));
  });
});

describe('getLang', () => {
  test('finds a language by its exact code', () => {
    const hindi = getLang('hi');
    assert.deepEqual(
      { code: hindi.code, name: hindi.name, script: hindi.script, rtl: hindi.rtl, region: hindi.region, group: hindi.group },
      { code: 'hi', name: 'Hindi', script: 'Deva', rtl: false, region: 'IN', group: 'indian' },
    );
    assert.equal(getLang('zh-Hans').name, 'Chinese (Simplified)');
    assert.equal(getLang('ur').script, 'Arab');
    assert.equal('group' in getLang('en'), false);
  });

  test('is strict: aliases, other spellings and junk are not codes', () => {
    for (const tag of ['hi-IN', 'HI', 'zh', 'iw', '', 'auto', undefined, null, 42]) {
      assert.equal(getLang(/** @type {any} */ (tag)), null, String(tag));
    }
  });
});

describe('resolveLang', () => {
  test('strips a region when the base language exists', () => {
    assert.equal(code('hi-IN'), 'hi');
    assert.equal(code('en-GB'), 'en');
    assert.equal(code('es-419'), 'es');
    assert.equal(code('ur-IN'), 'ur');
    assert.equal(code('ar-SA'), 'ar');
    assert.equal(code('fr-BE'), 'fr');
    assert.equal(code('fa-IR'), 'fa');
  });

  test('keeps regional and script variants that are languages of their own', () => {
    assert.equal(code('pt-PT'), 'pt-PT');
    assert.equal(code('pt-BR'), 'pt-BR');
    assert.equal(code('fr-CA'), 'fr-CA');
    assert.equal(code('fa-AF'), 'fa-AF');
    assert.equal(code('pa-Arab'), 'pa-Arab');
    assert.equal(code('sat-Latn-IN'), 'sat-Latn');
    assert.equal(code('ms-Arab-BN'), 'ms-Arab');
  });

  test('maps Chinese by script and region', () => {
    for (const tag of ['zh', 'zh-CN', 'zh-SG', 'zh-Hans', 'zh-Hans-CN', 'cmn-Hans-CN', 'cmn']) assert.equal(code(tag), 'zh-Hans', tag);
    for (const tag of ['zh-TW', 'zh-HK', 'zh-MO', 'zh-Hant', 'zh-Hant-HK', 'cmn-Hant-TW']) assert.equal(code(tag), 'zh-Hant', tag);
    assert.equal(code('yue-Hant-HK'), 'yue');
    assert.equal(code('zh-yue'), 'yue');
  });

  test('maps Portuguese: bare pt is Brazilian, other regions are European', () => {
    assert.equal(code('pt'), 'pt-BR');
    assert.equal(code('pt-AO'), 'pt-PT');
    assert.equal(code('pt-MZ'), 'pt-PT');
  });

  test('understands legacy and engine-specific codes', () => {
    const aliases = {
      iw: 'he', 'iw-IL': 'he', in: 'id', 'in-ID': 'id', tl: 'fil', 'tl-PH': 'fil', nb: 'no', 'nb-NO': 'no', nn: 'no',
      jw: 'jv', gom: 'kok', 'mni-Mtei': 'mni', 'mni-Beng': 'mni', 'bm-Nkoo': 'nqo', 'ndc-ZW': 'ndc', prs: 'fa-AF', ji: 'yi',
    };
    for (const [tag, expected] of Object.entries(aliases)) assert.equal(code(tag), expected, tag);
  });

  test('lets a region decide the script: Punjabi in Pakistan is Shahmukhi', () => {
    assert.equal(code('pa-PK'), 'pa-Arab');
    assert.equal(code('pa-IN'), 'pa');
    assert.equal(code('pa-Guru-IN'), 'pa');
    assert.equal(resolveLang('pa-PK').rtl, true);
  });

  test('is tolerant of case, underscores, spaces and POSIX suffixes', () => {
    assert.equal(code('HI'), 'hi');
    assert.equal(code('EN_us'), 'en');
    assert.equal(code('  hi-in '), 'hi');
    assert.equal(code('Zh-hANT'), 'zh-Hant');
    assert.equal(code('ZH_tw'), 'zh-Hant');
    assert.equal(code('PT-br'), 'pt-BR');
    assert.equal(code('en_US.UTF-8'), 'en');
    assert.equal(code('en-US-x-private'), 'en');
    assert.equal(code('hi-IN-u-nu-deva'), 'hi');
  });

  test('returns null for what is not a language of the registry', () => {
    for (const tag of ['', '  ', 'auto', 'und', 'xx', 'xx-YY', 'klingon', '!!', '123', undefined, null, 42, {}]) {
      assert.equal(resolveLang(/** @type {any} */ (tag)), null, String(tag));
    }
  });

  test('returns the registry object itself', () => {
    assert.equal(resolveLang('hi-IN'), getLang('hi'));
    for (const lang of LANGUAGES) assert.equal(resolveLang(lang.code), lang, lang.code);
  });

  test('resolves every code an engine uses back to a language that uses it', () => {
    for (const engine of ENGINES) {
      for (const lang of LANGUAGES) {
        const value = lang.s[engine];
        if (!value) continue;
        const resolved = resolveLang(value);
        assert.ok(resolved, `${engine} code ${value} does not resolve`);
        assert.equal(resolved.s[engine], value, `${engine} code ${value} resolved to ${resolved.code}`);
      }
    }
  });
});

describe('supports / engineCode', () => {
  test('Hindi is supported by every engine', () => {
    for (const engine of ENGINES) assert.equal(supports('hi', engine), true, engine);
    assert.deepEqual({ ...getLang('hi').s }, { ws: 'hi-IN', wh: 'hi', live: 'hi', bh: 'hi', gt: 'hi', cmt: 'hi' });
  });

  test('truth table for Indian languages', () => {
    const table = {
      //      ws     wh     live   bh    gt     cmt
      or:  [false, false, false, true, true,  false],
      as:  [false, true,  false, true, true,  false],
      sat: [false, false, false, true, true,  false],   // Google lists Santali (Ol Chiki)
      brx: [false, false, false, true, false, false],   // Bhashini only
      ks:  [false, false, false, true, false, false],   // Bhashini only
      ta:  [true,  true,  true,  true, true,  true],
      ur:  [true,  true,  true,  true, true,  false],
      ml:  [true,  true,  true,  true, true,  false],
    };
    for (const [c, row] of Object.entries(table)) {
      assert.deepEqual(ENGINES.map((engine) => supports(c, engine)), row, c);
    }
  });

  test('truth table samples for other languages', () => {
    assert.deepEqual(ENGINES.map((engine) => supports('en', engine)), [true, true, true, true, true, true]);
    assert.equal(supports('fr', 'bh'), false);
    assert.equal(supports('yue', 'wh'), true);
    assert.equal(supports('yue', 'live'), false);
    assert.equal(supports('ja', 'cmt'), true);
    assert.equal(supports('sw', 'cmt'), false);
    assert.equal(supports('awa', 'gt'), true);
    assert.equal(supports('awa', 'ws'), false);
  });

  test('gives the code each engine wants', () => {
    assert.equal(engineCode('he', 'gt'), 'iw');
    assert.equal(engineCode('fil', 'gt'), 'tl');
    assert.equal(engineCode('jv', 'gt'), 'jw');
    assert.equal(engineCode('zh-Hans', 'gt'), 'zh-CN');
    assert.equal(engineCode('zh-Hant', 'gt'), 'zh-TW');
    assert.equal(engineCode('pt-BR', 'gt'), 'pt');
    assert.equal(engineCode('pt-PT', 'gt'), 'pt-PT');
    assert.equal(engineCode('kok', 'gt'), 'gom');
    assert.equal(engineCode('kok', 'bh'), 'gom');
    assert.equal(engineCode('mni', 'gt'), 'mni-Mtei');
    assert.equal(engineCode('zh-Hans', 'ws'), 'cmn-Hans-CN');
    assert.equal(engineCode('zh-Hant', 'ws'), 'cmn-Hant-TW');
    assert.equal(engineCode('pa', 'ws'), 'pa-Guru-IN');
    assert.equal(engineCode('ur', 'ws'), 'ur-PK');
    assert.equal(engineCode('no', 'ws'), 'nb-NO');
    assert.equal(engineCode('zh-Hant', 'wh'), 'zh');
    assert.equal(engineCode('zh-Hans', 'live'), 'zh-Hans');
    assert.equal(engineCode('zh-Hans', 'cmt'), 'zh');
    assert.equal(engineCode('zh-Hant', 'cmt'), 'zh-Hant');
    assert.equal(engineCode('or', 'wh'), null);
  });

  test('accepts tags that resolve to a language; unknown codes and engines are unsupported', () => {
    assert.equal(supports('hi-IN', 'ws'), true);
    assert.equal(supports('zh-CN', 'gt'), true);
    assert.equal(supports('iw', 'cmt'), true);
    assert.equal(supports('xx', 'gt'), false);
    assert.equal(supports('auto', 'gt'), false);
    assert.equal(supports('hi', 'nope'), false);
    assert.equal(supports('hi', 'toString'), false);
    assert.equal(supports('hi', /** @type {any} */ (undefined)), false);
    assert.equal(supports(/** @type {any} */ (undefined), 'gt'), false);
  });
});

describe('speechTag', () => {
  test('picks the recogniser tag of the speaker\'s region', () => {
    assert.equal(speechTag('en', 'IN'), 'en-IN');
    assert.equal(speechTag('en', 'gb'), 'en-GB');
    assert.equal(speechTag('ur', 'IN'), 'ur-IN');
    assert.equal(speechTag('bn', 'IN'), 'bn-IN');
    assert.equal(speechTag('ta', 'LK'), 'ta-LK');
    assert.equal(speechTag('es', 'MX'), 'es-MX');
    assert.equal(speechTag('zh-Hans', 'HK'), 'cmn-Hans-HK');
  });

  test('falls back to the default tag, and to null when Chrome has no recogniser for the language', () => {
    assert.equal(speechTag('en'), 'en-US');
    assert.equal(speechTag('en', 'FR'), 'en-US');
    assert.equal(speechTag('hi', 'US'), 'hi-IN');
    assert.equal(speechTag('pa', 'PK'), 'pa-Guru-IN');
    assert.equal(speechTag('or', 'IN'), null);
    assert.equal(speechTag('xx', 'IN'), null);
  });
});

describe('localeFor', () => {
  test('joins the language with the listener\'s region, or its default region', () => {
    assert.equal(localeFor('hi', 'IN'), 'hi-IN');
    assert.equal(localeFor('hi'), 'hi-IN');
    assert.equal(localeFor('en', 'IN'), 'en-IN');
    assert.equal(localeFor('en'), 'en-US');
    assert.equal(localeFor('ur', 'IN'), 'ur-IN');
    assert.equal(localeFor('ur'), 'ur-PK');
    assert.equal(localeFor('ar', 'ae'), 'ar-AE');
    assert.equal(localeFor('ta', 'India'), 'ta-IN', 'an invalid region is ignored');
  });

  test('keeps a script that is part of the code', () => {
    assert.equal(localeFor('zh-Hans'), 'zh-Hans-CN');
    assert.equal(localeFor('zh-Hans', 'SG'), 'zh-Hans-SG');
    assert.equal(localeFor('zh-Hant'), 'zh-Hant-TW');
    assert.equal(localeFor('zh-Hant', 'HK'), 'zh-Hant-HK');
    assert.equal(localeFor('pa-Arab'), 'pa-Arab-PK');
  });

  test('spells out the script of a row when Intl would assume another one', () => {
    // Manipuri is written in Meetei Mayek here; CLDR's default for 'mni' is Bengali script.
    const manipuri = localeFor('mni');
    assert.ok(manipuri === 'mni-Mtei-IN' || manipuri === 'en-IN', manipuri);
    assert.equal(new Intl.Locale(localeFor('hi')).script, undefined, 'the default script is not repeated');
    assert.equal(new Intl.Locale(localeFor('ur')).script, undefined);
  });

  test('keeps a region that is part of the code', () => {
    assert.equal(localeFor('pt-BR', 'PT'), 'pt-BR');
    assert.equal(localeFor('pt-PT', 'BR'), 'pt-PT');
    assert.equal(localeFor('fr-CA', 'FR'), 'fr-CA');
  });

  test('accepts tags that resolve to a language', () => {
    assert.equal(localeFor('zh-TW', 'US'), 'zh-Hant-US');
    assert.equal(localeFor('iw'), 'he-IL');
    assert.equal(localeFor('hi-IN', 'US'), 'hi-US');
  });

  test('always returns a locale Intl has data for, whatever the device default', () => {
    const hasData = (/** @type {string} */ tag) => Intl.NumberFormat.supportedLocalesOf([tag]).length > 0;
    for (const lang of LANGUAGES) {
      const tag = localeFor(lang.code);
      assert.ok(hasData(tag), `${lang.code} → ${tag}`);
      const language = new Intl.Locale(lang.code).language;
      if (hasData(lang.code)) assert.equal(new Intl.Locale(tag).language, language, lang.code);
      else assert.equal(tag, `en-${lang.region}`, lang.code);
    }
    assert.equal(localeFor('xx', 'IN'), 'en-IN');
    assert.equal(localeFor('!!', 'IN'), 'en-IN');
    assert.equal(localeFor('!!'), 'en');
    assert.equal(localeFor(/** @type {any} */ (undefined), 'IN'), 'en-IN');
  });

  test('the result formats numbers the way the region does', () => {
    assert.equal(new Intl.NumberFormat(localeFor('en', 'IN')).format(1234567), '12,34,567');
    assert.equal(new Intl.NumberFormat(localeFor('en', 'US')).format(1234567), '1,234,567');
    assert.equal(new Intl.NumberFormat(localeFor('hi', 'IN'), { numberingSystem: 'latn' }).format(1234567), '12,34,567');
  });
});

describe('byGroup', () => {
  test('splits the registry into Indian and other languages, each sorted by English name', () => {
    const { indian, other } = byGroup();
    assert.equal(indian.length, 22);
    assert.equal(indian.length + other.length, LANGUAGES.length);
    assert.deepEqual(codes(indian).sort(), [...SCHEDULED].sort());
    assert.ok(other.every((lang) => lang.group !== 'indian'));
    const collator = new Intl.Collator('en', { sensitivity: 'base' });
    for (const list of [indian, other]) {
      for (let i = 1; i < list.length; i++) {
        assert.ok(collator.compare(list[i - 1].name, list[i].name) < 0, `${list[i - 1].name} before ${list[i].name}`);
      }
    }
    assert.equal(indian[0].name, 'Assamese');
    assert.equal(indian.at(-1).name, 'Urdu');
  });

  test('returns fresh arrays a caller may change', () => {
    const first = byGroup();
    first.indian.length = 0;
    first.other.reverse();
    assert.equal(byGroup().indian.length, 22);
    assert.equal(byGroup().other[0].name, 'Abkhaz');
  });
});

describe('searchLanguages', () => {
  const found = (/** @type {string} */ query, /** @type {string} */ uiLocale = 'en') => codes(searchLanguages(query, uiLocale));

  test('finds a language by its English name, whatever the case', () => {
    assert.deepEqual(found('Tamil'), ['ta']);
    assert.deepEqual(found('tamil'), ['ta']);
    assert.deepEqual(found('TAMIL'), ['ta']);
    assert.equal(found('hindi')[0], 'hi');
    assert.equal(found('Germ')[0], 'de');
  });

  test('finds a language by its autonym, in any script', () => {
    assert.deepEqual(found('हिन्दी'), ['hi']);
    assert.deepEqual(found('தமிழ்'), ['ta']);
    assert.deepEqual(found('தமி'), ['ta']);
    assert.deepEqual(found('বাংলা'), ['bn']);
    assert.deepEqual(found('ಕನ್ನ'), ['kn']);
    assert.deepEqual(found('ᱥᱟᱱ'), ['sat']);
    assert.deepEqual(found('日本'), ['ja']);
    assert.deepEqual(found('한국어'), ['ko']);
    assert.deepEqual(found('Deutsch'), ['de']);
    assert.deepEqual(found('Русс'), ['ru']);
    assert.deepEqual(found('русский'), ['ru']);
  });

  test('finds right-to-left autonyms, with or without vowel marks', () => {
    assert.deepEqual(found('اردو'), ['ur']);
    assert.deepEqual(found('اُردُو'), ['ur']);
    assert.deepEqual(found('עברית'), ['he']);
    assert.deepEqual(found('עִבְרִית'), ['he']);
    assert.equal(found('العربية')[0], 'ar');
    assert.deepEqual(found('کاشر'), [], 'a different letter is not an accent');
    assert.deepEqual(found('کٲشر'), ['ks']);
  });

  test('ignores accents and letter variants of Latin script', () => {
    assert.deepEqual(found('espanol'), ['es']);
    assert.deepEqual(found('ESPAÑOL'), ['es']);
    assert.deepEqual(found('francais'), ['fr', 'fr-CA']);
    assert.deepEqual(found('Tieng Viet'), ['vi']);
    assert.deepEqual(found('turkce'), ['tr']);
    assert.deepEqual(found('TÜRKÇE'), ['tr']);
    assert.deepEqual(found('İslenska'), ['is']);
    assert.deepEqual(found('foroyskt'), ['fo']);
    assert.deepEqual(found('nko'), ['nqo']);
    assert.deepEqual(found("N'Ko"), ['nqo']);
    assert.deepEqual(found('ozbekcha'), ['uz']);
  });

  test('does not treat Indic vowel signs as accents', () => {
    assert.deepEqual(found('हनद'), []);
    assert.deepEqual(found('तमल'), []);
  });

  test('finds a language by its name in the interface language', () => {
    assert.deepEqual(found('allemand', 'fr'), ['de']);
    assert.deepEqual(found('Alemán', 'es'), ['de']);
    assert.deepEqual(found('aleman', 'es'), ['de']);
    assert.deepEqual(found('जर्मन', 'hi'), ['de']);
    assert.deepEqual(found('ドイツ語', 'ja'), ['de']);
    assert.equal(found('الألمانية', 'ar')[0], 'de');
    assert.equal(found('الالمانية', 'ar')[0], 'de', 'hamza on alef is optional');
    assert.equal(found('印地', 'zh-Hans')[0], 'hi');
    assert.deepEqual(found('allemand', 'en'), [], 'French names are not searched in an English interface');
    assert.deepEqual(found('Tamil', 'not a locale'), ['ta'], 'an invalid UI locale only loses the localized names');
  });

  test('finds a language by another well-known name', () => {
    assert.deepEqual(found('Farsi'), ['fa']);
    assert.deepEqual(found('oriya'), ['or']);
    assert.deepEqual(found('Mandarin'), ['zh-Hans', 'zh-Hant']);
    assert.deepEqual(found('tagalog'), ['fil']);
    assert.deepEqual(found('meitei'), ['mni']);
    assert.deepEqual(found('মৈতৈলোন্'), ['mni']);
    assert.deepEqual(found('हिंदी'), ['hi']);
    assert.deepEqual(found('बड़ो'), ['brx']);
    assert.deepEqual(found('bokmal'), ['no']);
  });

  test('finds a language by its code or a code other systems use', () => {
    assert.equal(found('hi')[0], 'hi');
    assert.equal(found('zh-CN')[0], 'zh-Hans');
    assert.equal(found('zh_TW')[0], 'zh-Hant');
    assert.equal(found('iw')[0], 'he');
    assert.equal(found('pt-PT')[0], 'pt-PT');
    assert.equal(found('in')[0], 'id', 'the old code for Indonesian');
    assert.ok(found('in').includes('iu'), 'and still a text match: Inuktitut');
  });

  test('ranks names that start with the query before names that merely contain it', () => {
    const port = found('port');
    assert.deepEqual(port.slice(0, 2), ['pt-BR', 'pt-PT']);

    const chin = found('chin');
    assert.deepEqual(chin.slice(0, 2), ['zh-Hans', 'zh-Hant'], 'Chinese starts with "chin"');
    assert.ok(chin.indexOf('cnh') > 1, 'Hakha Chin has a word starting with it');
    assert.ok(chin.includes('ny'), 'Chichewa is also known as Chinyanja');
    assert.ok(chin.indexOf('zh-Hant') < chin.indexOf('ny'), 'a name outranks an alias');

    const mal = found('mal');
    const startsWithMal = mal.filter((c) => [getLang(c).name, getLang(c).autonym].some((name) => foldForSearch(name).startsWith('mal')));
    assert.deepEqual(mal.slice(0, startsWithMal.length), startsWithMal);
    assert.ok(mal.includes('ml') && mal.includes('ms') && mal.includes('mt') && mal.includes('mg'));
    assert.ok(mal.includes('so'), 'Somali contains "mal"');
    assert.ok(mal.indexOf('so') >= startsWithMal.length);

    assert.equal(found('simplified')[0], 'zh-Hans');
  });

  test('an exact name wins over longer names with the same start', () => {
    assert.equal(found('Malay')[0], 'ms');
    assert.ok(found('Malay').includes('ml'));
    assert.equal(found('Punjabi')[0], 'pa');
  });

  test('returns nothing for an unknown name and everything, by English name, for an empty query', () => {
    assert.deepEqual(found('xyzzy'), []);
    assert.deepEqual(found('   '), codes(searchLanguages('')));
    const all = searchLanguages('');
    assert.equal(all.length, LANGUAGES.length);
    assert.equal(all[0].name, 'Abkhaz');
    assert.deepEqual(codes(searchLanguages(/** @type {any} */ (undefined))), codes(all));
  });

  test('returns registry objects and a fresh array', () => {
    const result = searchLanguages('hindi');
    assert.equal(result[0], getLang('hi'));
    result.length = 0;
    assert.equal(searchLanguages('hindi')[0], getLang('hi'));
  });
});

describe('foldForSearch', () => {
  test('removes case, accents, apostrophes and punctuation', () => {
    assert.equal(foldForSearch('Français (Canada)'), 'francais canada');
    assert.equal(foldForSearch('  Tiếng   Việt '), 'tieng viet');
    assert.equal(foldForSearch('N’Ko'), 'nko');
    assert.equal(foldForSearch('ʻŌlelo Hawaiʻi'), 'olelo hawaii');
    assert.equal(foldForSearch('Føroyskt'), 'foroyskt');
    assert.equal(foldForSearch('İSTANBUL'), 'istanbul');
    assert.equal(foldForSearch('Ｈｉｎｄｉ'), 'hindi', 'full-width letters');
  });

  test('keeps the letters of other scripts intact', () => {
    assert.equal(foldForSearch('हिन्दी'), 'हिन्दी');
    assert.equal(foldForSearch('தமிழ்'), 'தமிழ்');
    assert.equal(foldForSearch('ଓଡ଼ିଆ'), 'ଓଡ଼ିଆ'.normalize('NFC'));
    assert.equal(foldForSearch('اُردُو'), 'اردو');
    assert.equal(foldForSearch('한국어'), '한국어');
  });
});

describe('generator', () => {
  test('the engine tables of scripts/gen-languages.mjs produce the engine data of the data file', () => {
    // Names and autonyms partly come from the ICU data of the Node that runs the generator, so only the columns
    // that are independent of ICU are compared: code, rtl, engines and group.
    const script = fileURLToPath(new URL('../../scripts/gen-languages.mjs', import.meta.url));
    const printed = execFileSync(process.execPath, [script, '--print'], { encoding: 'utf8' });
    const generated = new Map();
    for (const line of printed.split('\n')) {
      const match = /^\s*\['([^']+)',.*, (true|false), '[^']*', '([^']*)'(?:, '([^']*)')?\],$/.exec(line);
      if (match) generated.set(match[1], [match[2] === 'true', match[3], match[4]]);
    }
    assert.equal(generated.size, LANGUAGE_ROWS.length);
    for (const row of LANGUAGE_ROWS) {
      assert.deepEqual(generated.get(row[0]), [row[4], row[6], row[7]], row[0]);
    }
  });
});
