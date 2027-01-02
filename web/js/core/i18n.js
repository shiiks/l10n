/**
 * i18n runtime: ICU MessageFormat subset, locale loading with fallback, direction, and Intl-backed formatters.
 * Pure at import time (usable from Node for tests and tooling); DOM access happens only inside methods.
 */
import { Emitter } from './bus.js';

/** Languages written right-to-left (by language subtag). */
export const RTL_LANGS = new Set(['ar', 'fa', 'he', 'ur', 'ps', 'sd', 'ug', 'yi', 'dv', 'ckb', 'ks']);

/** Native digit numbering systems, for the "use native digits" setting. */
export const NATIVE_DIGITS = {
  hi: 'deva', mr: 'deva', ne: 'deva', sa: 'deva', kok: 'deva', mai: 'deva', doi: 'deva', brx: 'deva',
  bn: 'beng', as: 'beng', mni: 'beng', gu: 'gujr', pa: 'guru', or: 'orya', ta: 'tamldec', te: 'telu',
  kn: 'knda', ml: 'mlym', ur: 'arabext', fa: 'arabext', ps: 'arabext', sd: 'arab', ar: 'arab', ckb: 'arab',
  th: 'thai', my: 'mymr', km: 'khmr', lo: 'laoo', bo: 'tibt',
};

/**
 * @typedef {string | MessageArg} MessageNode
 * @typedef {{arg: string, type?: string, style?: string, offset?: number, options?: Record<string, MessageNode[]>}} MessageArg
 */

/** @type {Map<string, MessageNode[]>} */
const AST_CACHE = new Map();

/**
 * Parse an ICU message (subset: simple args, number/date/time, plural, selectordinal, select, nesting, apostrophe quoting).
 * @param {string} src
 * @returns {MessageNode[]}
 */
export function parseMessage(src) {
  const cached = AST_CACHE.get(src);
  if (cached) return cached;

  let i = 0;
  const fail = (msg) => new SyntaxError(`ICU message: ${msg} at offset ${i} in ${JSON.stringify(src)}`);
  const skipSpace = () => { while (i < src.length && /\s/.test(src[i])) i += 1; };
  const ident = () => {
    skipSpace();
    const start = i;
    while (i < src.length && !/[\s,{}]/.test(src[i])) i += 1;
    if (i === start) throw fail('expected an identifier');
    return src.slice(start, i);
  };

  /** @param {number} depth @param {boolean} inPlural @returns {MessageNode[]} */
  const nodes = (depth, inPlural) => {
    /** @type {MessageNode[]} */
    const out = [];
    let text = '';
    const flush = () => { if (text) { out.push(text); text = ''; } };
    while (i < src.length) {
      const ch = src[i];
      if (ch === "'") {
        const next = src[i + 1];
        if (next === "'") { text += "'"; i += 2; continue; }
        if (next === '{' || next === '}' || (next === '#' && inPlural)) {
          i += 1;
          while (i < src.length) {
            if (src[i] === "'") {
              if (src[i + 1] === "'") { text += "'"; i += 2; continue; }
              i += 1;
              break;
            }
            text += src[i];
            i += 1;
          }
          continue;
        }
        text += "'";
        i += 1;
        continue;
      }
      if (ch === '{') { flush(); i += 1; out.push(argument(inPlural)); continue; }
      if (ch === '}') {
        if (depth === 0) throw fail('unmatched "}"');
        break;
      }
      if (ch === '#' && inPlural) { flush(); out.push({ arg: '#' }); i += 1; continue; }
      text += ch;
      i += 1;
    }
    flush();
    return out;
  };

  /** @param {boolean} inPlural @returns {MessageArg} */
  const argument = (inPlural) => {
    const arg = ident();
    skipSpace();
    if (src[i] === '}') { i += 1; return { arg }; }
    if (src[i] !== ',') throw fail('expected "," or "}"');
    i += 1;
    const type = ident();
    skipSpace();
    if (type === 'plural' || type === 'selectordinal' || type === 'select') {
      if (src[i] !== ',') throw fail(`expected "," after "${type}"`);
      i += 1;
      /** @type {MessageArg} */
      const node = { arg, type, options: {}, offset: 0 };
      for (;;) {
        skipSpace();
        if (i >= src.length) throw fail('unterminated argument');
        if (src[i] === '}') { i += 1; break; }
        const key = ident();
        if (key.startsWith('offset:')) {
          const num = key.slice(7) || ident();
          node.offset = Number(num);
          if (!Number.isFinite(node.offset)) throw fail('bad plural offset');
          continue;
        }
        skipSpace();
        if (src[i] !== '{') throw fail(`expected "{" after option "${key}"`);
        i += 1;
        node.options[key] = nodes(1, type === 'select' ? inPlural : true);
        if (src[i] !== '}') throw fail(`unterminated option "${key}"`);
        i += 1;
      }
      if (!node.options.other) throw fail(`"${type}" needs an "other" option`);
      return node;
    }
    let style;
    if (src[i] === ',') {
      i += 1;
      const start = i;
      while (i < src.length && src[i] !== '}') i += 1;
      style = src.slice(start, i).trim();
    }
    if (src[i] !== '}') throw fail('expected "}"');
    i += 1;
    return style ? { arg, type, style } : { arg, type };
  };

  const ast = nodes(0, false);
  if (i < src.length) throw fail('unexpected "}"');
  AST_CACHE.set(src, ast);
  return ast;
}

/** @type {Map<string, any>} */
const INTL_CACHE = new Map();
/** @template T @param {string} key @param {() => T} make @returns {T} */
function memo(key, make) {
  let value = INTL_CACHE.get(key);
  if (!value) INTL_CACHE.set(key, (value = make()));
  return value;
}
const numberFormat = (locale, opts) => memo(`nf|${locale}|${JSON.stringify(opts || {})}`, () => new Intl.NumberFormat(locale, opts));
const pluralRules = (locale, type) => memo(`pr|${locale}|${type}`, () => new Intl.PluralRules(locale, { type }));
const dateFormat = (locale, opts) => memo(`df|${locale}|${JSON.stringify(opts || {})}`, () => new Intl.DateTimeFormat(locale, opts));

const NUMBER_STYLES = {
  integer: { maximumFractionDigits: 0 },
  percent: { style: 'percent' },
  compact: { notation: 'compact' },
};
const DATE_STYLES = { short: 'short', medium: 'medium', long: 'long', full: 'full' };

/**
 * @param {MessageNode[]|string} message  AST or source
 * @param {Record<string, any>} [params]
 * @param {string} [locale]
 * @returns {string}
 */
export function formatMessage(message, params, locale = 'en') {
  const ast = typeof message === 'string' ? parseMessage(message) : message;
  return render(ast, params || {}, locale, null);
}

/** @param {MessageNode[]} ast @param {Record<string, any>} params @param {string} locale @param {number|null} pluralValue */
function render(ast, params, locale, pluralValue) {
  let out = '';
  for (const node of ast) {
    if (typeof node === 'string') { out += node; continue; }
    if (node.arg === '#') {
      out += pluralValue == null ? '#' : numberFormat(locale).format(pluralValue);
      continue;
    }
    // Own properties only: an argument or select value named "constructor" must not reach Object.prototype.
    const value = Object.hasOwn(params, node.arg) ? params[node.arg] : undefined;
    switch (node.type) {
      case undefined:
        if (value == null) out += `{${node.arg}}`;
        else out += typeof value === 'number' ? numberFormat(locale).format(value) : String(value);
        break;
      case 'number':
        out += numberFormat(locale, NUMBER_STYLES[node.style] || undefined).format(Number(value));
        break;
      case 'date':
        out += dateFormat(locale, { dateStyle: DATE_STYLES[node.style] || 'medium' }).format(value);
        break;
      case 'time':
        out += dateFormat(locale, { timeStyle: DATE_STYLES[node.style] || 'short' }).format(value);
        break;
      case 'select': {
        const option = Object.hasOwn(node.options, String(value)) ? node.options[String(value)] : node.options.other;
        out += render(option, params, locale, pluralValue);
        break;
      }
      case 'plural':
      case 'selectordinal': {
        const n = Number(value);
        const adjusted = n - (node.offset || 0);
        const option = node.options[`=${n}`]
          || node.options[pluralRules(locale, node.type === 'plural' ? 'cardinal' : 'ordinal').select(adjusted)]
          || node.options.other;
        out += render(option, params, locale, adjusted);
        break;
      }
      default:
        out += value == null ? '' : String(value);
    }
  }
  return out;
}

/** Names of all arguments used in a message (for tooling). @param {MessageNode[]} ast @returns {Set<string>} */
export function messageArgs(ast, into = new Set()) {
  for (const node of ast) {
    if (typeof node === 'string' || node.arg === '#') continue;
    into.add(node.arg);
    if (node.options) for (const option of Object.values(node.options)) messageArgs(option, into);
  }
  return into;
}

// ---------------------------------------------------------------------------------------------
// Pseudo-localization: en-XA (accented + ~35 % longer) and ar-XB (forced right-to-left).
// ---------------------------------------------------------------------------------------------
const ACCENTED = {
  a: 'á', b: 'ƀ', c: 'ç', d: 'đ', e: 'é', f: 'ƒ', g: 'ĝ', h: 'ĥ', i: 'í', j: 'ĵ', k: 'ķ', l: 'ļ', m: 'ɱ', n: 'ñ', o: 'ö',
  p: 'þ', q: 'ǫ', r: 'ŕ', s: 'š', t: 'ţ', u: 'ü', v: 'ṽ', w: 'ŵ', x: 'ẋ', y: 'ý', z: 'ž',
  A: 'Å', B: 'Ɓ', C: 'Ç', D: 'Đ', E: 'É', F: 'Ƒ', G: 'Ĝ', H: 'Ĥ', I: 'Î', J: 'Ĵ', K: 'Ķ', L: 'Ļ', M: 'Ṁ', N: 'Ñ', O: 'Ö',
  P: 'Þ', Q: 'Ǫ', R: 'Ŕ', S: 'Š', T: 'Ţ', U: 'Û', V: 'Ṽ', W: 'Ŵ', X: 'Ẋ', Y: 'Ý', Z: 'Ž',
};
const VOWELS = new Set(['a', 'e', 'i', 'o', 'u']);

/** @param {string} text */
function accent(text) {
  let out = '';
  for (const ch of text) {
    const mapped = ACCENTED[ch];
    if (!mapped) { out += ch; continue; }
    out += mapped;
    if (VOWELS.has(ch)) out += mapped; // doubles vowels: roughly one third longer, like German or Finnish
  }
  return out;
}

/**
 * @param {MessageNode[]} ast
 * @param {(text: string) => string} transform
 * @returns {MessageNode[]}
 */
function mapText(ast, transform) {
  return ast.map((node) => {
    if (typeof node === 'string') return transform(node);
    if (!node.options) return node;
    /** @type {Record<string, MessageNode[]>} */
    const options = {};
    for (const [key, option] of Object.entries(node.options)) options[key] = mapText(option, transform);
    return { ...node, options };
  });
}

/** @param {string} source @param {'en-XA'|'ar-XB'} kind @returns {MessageNode[]} */
export function pseudoLocalize(source, kind) {
  const ast = parseMessage(source);
  if (kind === 'ar-XB') return mapText(ast, (text) => (text.trim() ? `\u202E${text}\u202C` : text));
  return ['[', ...mapText(ast, accent), ']'];
}

// ---------------------------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------------------------
class I18n extends Emitter {
  constructor() {
    super();
    /** UI locale tag as selected (may be a pseudo-locale). */
    this.locale = 'en';
    /** Locale passed to Intl (region + numbering system applied). */
    this.fmtLocale = 'en';
    /** @type {'ltr'|'rtl'} */
    this.dir = 'ltr';
    /** @type {Record<string, string>} */
    this.fallback = {};
    /** @type {Record<string, string|MessageNode[]>} */
    this.messages = {};
    /** @type {Array<{tag: string, name: string, english: string, progress?: number, dir?: string, device?: boolean}>} */
    this.available = [{ tag: 'en', name: 'English', english: 'English' }];
    // Resolved against this module, so pages in sub-folders (dev/, tests) find the catalogues too.
    this.baseUrl = new URL('../../locales/', import.meta.url).href;
    this.digits = 'auto';
    this.region = '';
    /** @type {(code: string) => string|undefined} */
    this.langFallback = () => undefined;
    this._warned = new Set();
    /**
     * Messages of an interface language made on this device (see l10n/autolocalize.js), or null.
     * @type {((tag: string) => Promise<Record<string, string>|null>)|null}
     */
    this.deviceLoader = null;
    /**
     * Corrections made on this device to a locale that ships with the app; they win over the shipped text.
     * @type {((tag: string) => Promise<Record<string, string>|null>)|null}
     */
    this.overlayLoader = null;
    /** True while texts carry invisible marks naming their message (correcting in place). */
    this.marking = false;
    /** @type {Map<string, number>|null} */
    this._keyIndex = null;
  }

  /**
   * List a locale that is not shipped with the app (made on this device). Replaces an entry with the same tag.
   * @param {{tag: string, name?: string, english?: string, progress?: number, device?: boolean}} entry
   */
  addLocale(entry) {
    const index = this.available.findIndex((known) => known.tag === entry.tag);
    if (index >= 0 && !this.available[index].device) return;   // a shipped locale wins
    const full = { name: entry.tag, english: entry.tag, ...entry, device: true };
    if (index >= 0) this.available[index] = full; else this.available.push(full);
  }

  /** Stop listing a device-made locale. @param {string} tag */
  removeLocale(tag) {
    this.available = this.available.filter((entry) => !(entry.device && entry.tag === tag));
  }

  /** Messages for a listed locale: shipped ones are fetched, device-made ones come from the loader. @param {string} tag */
  async _messagesFor(tag) {
    const entry = this.available.find((known) => known.tag === tag);
    if (entry?.device) {
      if (!this.deviceLoader) return null;
      try { return await this.deviceLoader(tag); } catch { return null; }
    }
    const shipped = await this._load(tag);
    if (!shipped || !this.overlayLoader) return shipped;
    let corrections = null;
    try { corrections = await this.overlayLoader(tag); } catch { corrections = null; }
    return corrections ? { ...shipped, ...corrections } : shipped;
  }

  /**
   * @param {{baseUrl?: string, fetchImpl?: typeof fetch}} [opts]
   */
  async init(opts = {}) {
    if (opts.baseUrl) this.baseUrl = opts.baseUrl;
    this._fetch = opts.fetchImpl || globalThis.fetch?.bind(globalThis);
    const [en, index] = await Promise.all([this._load('en'), this._loadJson('index.json')]);
    this.fallback = en || {};
    this.messages = this.fallback;
    if (Array.isArray(index) && index.length) this.available = index;
  }

  /** Choose the best available UI locale for a list of preferred tags. @param {readonly string[]} preferred */
  negotiate(preferred) {
    const tags = this.available.map((entry) => entry.tag);
    const lower = new Map(tags.map((tag) => [tag.toLowerCase(), tag]));
    for (const wanted of preferred) {
      if (!wanted) continue;
      const exact = lower.get(wanted.toLowerCase());
      if (exact) return exact;
      const parts = wanted.toLowerCase().split('-');
      // zh-TW / zh-HK → zh-Hant ; zh-CN → zh-Hans
      if (parts[0] === 'zh') {
        const hant = parts.includes('tw') || parts.includes('hk') || parts.includes('mo') || parts.includes('hant');
        const tag = lower.get(hant ? 'zh-hant' : 'zh-hans');
        if (tag) return tag;
      }
      const base = lower.get(parts[0]);
      if (base) return base;
      const sibling = tags.find((tag) => tag.toLowerCase().startsWith(`${parts[0]}-`));
      if (sibling) return sibling;
    }
    return 'en';
  }

  /**
   * @param {string} tag
   * @param {{region?: string, digits?: 'auto'|'latn'|'native'}} [opts]
   */
  async setLocale(tag, opts = {}) {
    if (opts.region !== undefined) this.region = opts.region;
    if (opts.digits !== undefined) this.digits = opts.digits;
    // Loads can finish out of order; only the most recent call may apply its result.
    const request = (this._request = (this._request || 0) + 1);
    let messages;
    if (tag === 'en-XA' || tag === 'ar-XB') {
      messages = {};
      for (const [key, source] of Object.entries(this.fallback)) {
        try { messages[key] = pseudoLocalize(source, tag); } catch { messages[key] = source; }
      }
    } else if (tag === 'en') {
      messages = this.fallback;
    } else {
      messages = await this._messagesFor(tag);
      if (request !== this._request) return;
      if (!messages) { tag = 'en'; messages = this.fallback; }
    }
    this.locale = tag;
    this.messages = messages;
    const lang = tag.split('-')[0];
    this.dir = tag === 'ar-XB' || RTL_LANGS.has(lang) ? 'rtl' : 'ltr';
    this.fmtLocale = this._formatLocale(tag);
    if (typeof document !== 'undefined') {
      document.documentElement.lang = tag === 'ar-XB' ? 'ar' : tag === 'en-XA' ? 'en' : tag;
      document.documentElement.dir = this.dir;
    }
    this.emit('change', { locale: tag, dir: this.dir });
  }

  /**
   * Re-derive the formatting locale after a region/digits change without reloading messages.
   * @param {{region?: string, digits?: string}} change
   */
  setFormatting({ region, digits }) {
    if (region !== undefined) this.region = region;
    if (digits !== undefined) this.digits = digits;
    this.fmtLocale = this._formatLocale(this.locale);
    this.emit('change', { locale: this.locale, dir: this.dir });
  }

  /** @param {string} tag */
  _formatLocale(tag) {
    if (tag === 'en-XA') tag = 'en';
    if (tag === 'ar-XB') tag = 'ar';
    let locale = tag;
    const hasRegion = /-[A-Z]{2}\b|-\d{3}\b/.test(tag);
    if (this.region && !hasRegion) locale = `${tag}-${this.region}`;
    const lang = tag.split('-')[0];
    if (this.digits === 'latn') locale += '-u-nu-latn';
    else if (this.digits === 'native' && NATIVE_DIGITS[lang]) locale += `-u-nu-${NATIVE_DIGITS[lang]}`;
    try { return Intl.getCanonicalLocales(locale)[0]; } catch { return tag; }
  }

  /**
   * Translate a message key.
   * @param {string} key
   * @param {Record<string, any>} [params]
   * @returns {string}
   */
  t(key, params) {
    let message = this.messages[key];
    let locale = this.fmtLocale;
    if (message === undefined) {
      // An untranslated key is shown in English, so it must follow English plural rules
      // ("1 files" in Japanese and "0 file" in French otherwise).
      message = this.fallback[key];
      locale = this._formatLocale('en');
    }
    if (message === undefined) {
      if (!this._warned.has(key)) { this._warned.add(key); console.warn(`[i18n] missing message "${key}"`); }
      return key;
    }
    const mark = this.marking ? this._markOf(key) : '';
    try {
      return formatMessage(message, params, locale) + mark;
    } catch (err) {
      if (!this._warned.has(key)) { this._warned.add(key); console.error(`[i18n] bad message "${key}"`, err); }
      const source = this.fallback[key];
      try { return source ? formatMessage(source, params, 'en') + mark : key; } catch { return key; }
    }
  }

  /** @param {string} key */
  _markOf(key) {
    if (!this._keyIndex) this._keyIndex = new Map(Object.keys(this.fallback).map((name, index) => [name, index]));
    const index = this._keyIndex.get(key);
    return index === undefined ? '' : markFor(index);
  }

  /**
   * Mark (or stop marking) every text with the message it came from, and redraw. See ui/incontext.js.
   * @param {boolean} on
   */
  setMarking(on) {
    if (this.marking === Boolean(on)) return;
    this.marking = Boolean(on);
    this.emit('change', { locale: this.locale, dir: this.dir });
  }

  /** The message keys whose text appears in `text` (only while marking is on). @param {string} text @returns {string[]} */
  keysIn(text) {
    const names = Object.keys(this.fallback);
    return [...new Set(marksIn(text).map((index) => names[index]).filter(Boolean))];
  }

  /**
   * Messages of ANOTHER locale, for text that must be shown in someone else's language
   * (e.g. the introduction card held out to the other person).
   * @param {string} tag
   * @returns {Promise<((key: string, params?: Record<string, any>) => string|null)|null>} null when that locale is not shipped
   */
  async bundle(tag) {
    const match = this.negotiate([tag]);
    if (match === 'en' && tag.split('-')[0].toLowerCase() !== 'en') return null;
    const messages = match === 'en' ? this.fallback : await this._messagesFor(match);
    if (!messages) return null;
    return (key, params) => {
      const message = messages[key];
      if (message === undefined) return null;
      try { return formatMessage(message, params, match); } catch { return null; }
    };
  }

  /** True when a key exists in the active locale or the fallback. @param {string} key */
  has(key) {
    return this.messages[key] !== undefined || this.fallback[key] !== undefined;
  }

  /**
   * Localised display name of a language, falling back to the registry's own names.
   * @param {string} code  BCP-47
   * @param {{style?: 'long'|'short'}} [opts]
   */
  langName(code, opts = {}) {
    if (!code || code === 'auto') return this.t('common.lang.auto');
    try {
      const names = memo(`dn|${this.fmtLocale}|${opts.style || 'long'}`,
        () => new Intl.DisplayNames([this.fmtLocale.split('-u-')[0]], { type: 'language', style: opts.style || 'long', fallback: 'none' }));
      const name = names.of(code);
      if (name) return name;
    } catch { /* unsupported tag */ }
    return this.langFallback(code) || code;
  }

  /**
   * Apply translations to static markup: data-i18n="key" sets textContent,
   * data-i18n-attr="aria-label:key,title:key" sets attributes.
   * @param {ParentNode} [root]
   */
  apply(root = document) {
    for (const el of root.querySelectorAll('[data-i18n]')) {
      el.textContent = this.t(el.getAttribute('data-i18n'));
    }
    for (const el of root.querySelectorAll('[data-i18n-attr]')) {
      for (const pair of el.getAttribute('data-i18n-attr').split(',')) {
        const [attr, key] = pair.split(':').map((part) => part.trim());
        if (attr && key) el.setAttribute(attr, this.t(key));
      }
    }
  }

  /** @param {string} tag @returns {Promise<Record<string, string>|null>} */
  async _load(tag) {
    const data = await this._loadJson(`${tag}.json`);
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  }

  /**
   * Replace one message of the locale in use (a correction made on this device shows at once).
   * @param {string} tag @param {string} key @param {string} message
   */
  patch(tag, key, message) {
    if (tag !== this.locale || this.messages === this.fallback) return;
    this.messages[key] = message;
  }

  /** A JSON file that ships next to the locale files, or null. @param {string} file */
  loadJson(file) {
    return this._loadJson(file);
  }

  /** @param {string} file */
  async _loadJson(file) {
    if (!this._fetch) return null;
    try {
      const res = await this._fetch(this.baseUrl + file);
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Invisible marks: which message a piece of text on screen came from
// ---------------------------------------------------------------------------------------------
// While someone corrects the wording in place (ui/incontext.js), every text that t() returns ends with a few
// invisible characters that spell the number of its message. They are default-ignorable format characters
// (U+2060–U+2064): never drawn, no effect on joining or shaping, unlike the zero-width joiners.
const MARK_EDGE = '\u2063';
const MARK_DIGITS = ['\u2060', '\u2061', '\u2062', '\u2064'];
const MARK_PATTERN = /\u2063([\u2060\u2061\u2062\u2064]+)\u2063/g;

/** @param {number} index @returns {string} */
export function markFor(index) {
  let digits = '';
  let rest = index;
  do { digits = MARK_DIGITS[rest % 4] + digits; rest = Math.floor(rest / 4); } while (rest > 0);
  return MARK_EDGE + digits + MARK_EDGE;
}

/** The message numbers marked in a text, in order of appearance. @param {string} text @returns {number[]} */
export function marksIn(text) {
  const found = [];
  for (const match of String(text ?? '').matchAll(MARK_PATTERN)) {
    let index = 0;
    for (const ch of match[1]) index = index * 4 + MARK_DIGITS.indexOf(ch);
    found.push(index);
  }
  return found;
}

/** The text without its marks. @param {string} text */
export function stripMarks(text) {
  return String(text ?? '').replace(MARK_PATTERN, '');
}

export const i18n = new I18n();

/** @type {(key: string, params?: Record<string, any>) => string} */
export const t = (key, params) => i18n.t(key, params);

/** Locale-aware formatters bound to the active UI locale. */
export const fmt = {
  /** @param {number} n @param {Intl.NumberFormatOptions} [opts] */
  number: (n, opts) => numberFormat(i18n.fmtLocale, opts).format(n),
  /** @param {number} ratio 0..1 */
  percent: (ratio, digits = 0) => numberFormat(i18n.fmtLocale, { style: 'percent', maximumFractionDigits: digits }).format(ratio),
  /** @param {number} n */
  compact: (n) => numberFormat(i18n.fmtLocale, { notation: 'compact', maximumFractionDigits: 1 }).format(n),
  /** @param {number} amount @param {string} currency */
  currency: (amount, currency, opts) => numberFormat(i18n.fmtLocale, { style: 'currency', currency, ...opts }).format(amount),
  /** @param {number} value @param {string} unit  e.g. 'megabyte', 'second' */
  unit: (value, unit, opts) => numberFormat(i18n.fmtLocale, { style: 'unit', unit, unitDisplay: 'short', maximumFractionDigits: 1, ...opts }).format(value),
  /** Clock-style duration: 75 000 → 1:15, with locale digits. @param {number} ms */
  clock(ms) {
    const total = Math.max(0, Math.round(ms / 1000));
    const two = numberFormat(i18n.fmtLocale, { minimumIntegerDigits: 2, useGrouping: false });
    const plain = numberFormat(i18n.fmtLocale, { useGrouping: false });
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    return hours ? `${plain.format(hours)}:${two.format(minutes)}:${two.format(seconds)}` : `${plain.format(minutes)}:${two.format(seconds)}`;
  },
  /** Spoken-style duration: 75 000 → "1 min 15 sec". @param {number} ms */
  duration(ms) {
    const total = Math.max(0, Math.round(ms / 1000));
    const parts = { hours: Math.floor(total / 3600), minutes: Math.floor((total % 3600) / 60), seconds: total % 60 };
    const DurationFormat = /** @type {any} */ (Intl).DurationFormat;
    if (DurationFormat) {
      try {
        const shown = Object.fromEntries(Object.entries(parts).filter(([unit, value]) => value || (unit === 'seconds' && total < 60)));
        return new DurationFormat(i18n.fmtLocale, { style: 'short' }).format(shown);
      } catch { /* fall through */ }
    }
    const out = [];
    if (parts.hours) out.push(fmt.unit(parts.hours, 'hour'));
    if (parts.minutes) out.push(fmt.unit(parts.minutes, 'minute'));
    if (parts.seconds || !out.length) out.push(fmt.unit(parts.seconds, 'second'));
    return out.join(' ');
  },
  /** "3 minutes ago" / "in 2 days". @param {number|Date} when */
  relative(when, now = Date.now()) {
    const diff = (typeof when === 'number' ? when : when.getTime()) - now;
    const abs = Math.abs(diff);
    const rtf = memo(`rtf|${i18n.fmtLocale}`, () => new Intl.RelativeTimeFormat(i18n.fmtLocale, { numeric: 'auto' }));
    /** @type {Array<[Intl.RelativeTimeFormatUnit, number]>} */
    const steps = [['year', 31536e6], ['month', 2592e6], ['week', 6048e5], ['day', 864e5], ['hour', 36e5], ['minute', 6e4]];
    for (const [unit, size] of steps) {
      if (abs >= size) return rtf.format(Math.round(diff / size), unit);
    }
    return rtf.format(Math.round(diff / 1000), 'second');
  },
  /** @param {string[]} items @param {'conjunction'|'disjunction'|'unit'} [type] */
  list: (items, type = 'conjunction') => memo(`lf|${i18n.fmtLocale}|${type}`, () => new Intl.ListFormat(i18n.fmtLocale, { style: 'long', type })).format(items),
  /** @param {number|Date} when @param {Intl.DateTimeFormatOptions} [opts] */
  date: (when, opts = { dateStyle: 'medium' }) => dateFormat(i18n.fmtLocale, opts).format(when),
  /** @param {number|Date} when */
  time: (when) => dateFormat(i18n.fmtLocale, { timeStyle: 'short' }).format(when),
  /** @param {number} bytes */
  bytes(bytes) {
    const units = ['byte', 'kilobyte', 'megabyte', 'gigabyte'];
    let index = 0;
    let value = bytes;
    while (value >= 1000 && index < units.length - 1) { value /= 1000; index += 1; }
    return fmt.unit(value, units[index], { maximumFractionDigits: value < 10 && index > 0 ? 1 : 0 });
  },
};
