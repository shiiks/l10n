#!/usr/bin/env node
/**
 * i18n check: validates every web/locales/<tag>.json against the catalogue written by i18n-build.
 *
 *   node scripts/i18n-check.mjs [--locale <tag>] [--json] [--verbose]
 *                               [--locales web/locales] [--catalog i18n/catalog.json] [--source i18n/source]
 *
 * Exit status: 0 when there are no errors (warnings allowed), 1 when there are errors, 2 for bad usage.
 *
 * Errors   invalid-locale · invalid-file · invalid-value · unknown-key · stale-source · icu-syntax ·
 *          args-mismatch · format-mismatch · plural-missing-category · plural-invalid-selector ·
 *          select-mismatch · too-long · html · bidi-unbalanced · replacement-char
 * Warnings missing-key · whitespace · untranslated · long · script
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseMessage } from '../web/js/core/i18n.js';
import { canonicalTag, displayLength, isMain, parseArgs, readSources, scriptOfLocale, formatProblem } from './i18n-build.mjs';

/** @typedef {import('../web/js/core/i18n.js').MessageNode} MessageNode */
/** @typedef {import('./i18n-build.mjs').Catalog} Catalog */
/** @typedef {import('./i18n-build.mjs').CatalogEntry} CatalogEntry */
/** @typedef {{locale: string, key: string, code: string, message: string}} Issue */
/** @typedef {{locale: string, total: number, translated: number, missing: number, errors: number, warnings: number}} LocaleSummary */
/**
 * @typedef {Object} MessageFacts
 * @property {Set<string>} args                               argument names ('#' is not an argument)
 * @property {Set<string>} formats                            "name, type[, style]" of number/date/time arguments
 * @property {Map<string, string[][]>} selects                argument → option keys of each select block on it
 * @property {Array<{arg: string, type: string, keys: string[]}>} plurals   plural and selectordinal blocks
 * @property {string} text                                    all literal text, every branch
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_LOCALE = 'en';
const INDEX_FILE = 'index.json';

/** A translation may be this many times longer than a (non-trivial) English message before we warn. */
const LONG_FACTOR = 2.5;
/** English messages up to this length are exempt from the expansion warning: short words expand wildly. */
const LONG_MIN_SOURCE = 12;
/** Identical-to-English is only suspicious when more than this many letters are left to translate. */
const UNTRANSLATED_MIN_LETTERS = 3;

const PLURAL_KEYWORDS = new Set(['zero', 'one', 'two', 'few', 'many', 'other']);
const EXACT_SELECTOR = /^=-?\d+(\.\d+)?$/;

/** Names that stay in Latin script in every language; catalogue entries flagged "notranslate" are added to these. */
export const DEFAULT_BRANDS = [
  'l10n', 'Google', 'Gemini', 'Anthropic', 'Claude', 'Bhashini', 'Whisper', 'Chrome', 'Android', 'iPhone', 'Safari', 'Firefox',
  'PeerJS', 'WebRTC', 'Raspberry Pi', 'Wi-Fi', 'Bluetooth', 'GitHub', 'YouTube',
];
/** Latin acronyms and format names (API, PWA, SRT, MP3, …) are not expected to be translated or transliterated. */
const ACRONYM = /\b[A-Z][A-Z0-9]+\b/g;

/** Locale "scripts" that are really a mix of Unicode scripts. */
const SCRIPT_MEMBERS = { Jpan: ['Hani', 'Hira', 'Kana'], Kore: ['Hang', 'Hani'], Hans: ['Hani'], Hant: ['Hani'], Hanb: ['Hani', 'Bopo'] };

const HTML_TAG = new RegExp(
  '<!--|</?(?:a|abbr|b|big|br|button|code|div|em|font|h[1-6]|hr|i|iframe|img|input|kbd|li|link|mark|ol|p|pre|s|script|small|span'
  + '|strong|style|sub|sup|svg|table|td|th|tr|u|ul)(?:\\s[^<>]*)?/?>', 'i');

const BIDI_OPENERS = new Map([
  ['\u202A', 'embedding'], ['\u202B', 'embedding'], ['\u202D', 'embedding'], ['\u202E', 'embedding'],
  ['\u2066', 'isolate'], ['\u2067', 'isolate'], ['\u2068', 'isolate'],
]);
const BIDI_CLOSERS = new Map([['\u202C', 'embedding'], ['\u2069', 'isolate']]);

const codePoint = (ch) => `U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sameSet = (a, b) => a.size === b.size && [...a].every((item) => b.has(item));
const braces = (names) => names.map((name) => `{${name}}`).join(', ');

// ---------------------------------------------------------------------------------------------
// Message inspection
// ---------------------------------------------------------------------------------------------

/**
 * @param {MessageNode[]} ast
 * @param {MessageFacts} [facts]
 * @returns {MessageFacts}
 */
export function inspectMessage(ast, facts = { args: new Set(), formats: new Set(), selects: new Map(), plurals: [], text: '' }) {
  for (const node of ast) {
    if (typeof node === 'string') { facts.text += `${node} `; continue; }
    if (node.arg === '#') continue;
    facts.args.add(node.arg);
    if (node.type === 'number' || node.type === 'date' || node.type === 'time') {
      facts.formats.add([node.arg, node.type, node.style].filter(Boolean).join(', '));
    }
    if (!node.options) continue;
    const keys = Object.keys(node.options).sort(byCodeUnit);
    if (node.type === 'select') facts.selects.set(node.arg, [...(facts.selects.get(node.arg) || []), keys]);
    else facts.plurals.push({ arg: node.arg, type: node.type, keys });
    for (const option of Object.values(node.options)) inspectMessage(option, facts);
  }
  return facts;
}

/** @param {string} text @returns {number} */
const letterCount = (text) => (text.match(/\p{L}/gu) || []).length;

/** @param {string} text @param {string[]} brands  longest first @returns {string} text without brand names and acronyms */
function withoutBrands(text, brands) {
  let rest = text;
  for (const brand of brands) rest = rest.split(brand).join(' ');
  return rest.replace(ACRONYM, ' ');
}

/** @param {string} script  ISO 15924 @returns {RegExp|null} matches any character of that script; null when unknown */
function scriptPattern(script) {
  if (!script) return null;
  try {
    return new RegExp((SCRIPT_MEMBERS[script] || [script]).map((member) => `\\p{Script=${member}}`).join('|'), 'u');
  } catch {
    return null;
  }
}

/** @param {string} locale @param {'cardinal'|'ordinal'} type @returns {string[]} categories a translation must provide */
export function requiredCategories(locale, type) {
  return new Intl.PluralRules(locale, { type }).resolvedOptions().pluralCategories;
}

// ---------------------------------------------------------------------------------------------
// Checks on one translation. Each returns [code, message] pairs.
// ---------------------------------------------------------------------------------------------

/** @typedef {[code: string, message: string]} Finding */

/** Characters that must never reach the UI, whatever the message means. @param {string} raw @returns {Finding[]} */
function forbiddenCharacters(raw) {
  /** @type {Finding[]} */
  const found = [];
  const tag = HTML_TAG.exec(raw);
  if (tag) found.push(['html', `contains markup ${JSON.stringify(tag[0])}; messages are plain text`]);
  if (raw.includes('\uFFFD')) found.push(['replacement-char', 'contains U+FFFD, the text was damaged by an encoding error']);
  const bidi = unbalancedBidi(raw);
  if (bidi) found.push(['bidi-unbalanced', bidi]);
  return found;
}

/** @param {string} raw @returns {string|null} what is wrong with the bidi controls, or null when they pair up */
function unbalancedBidi(raw) {
  /** @type {Array<{kind: string, ch: string}>} */
  const open = [];
  for (const ch of raw) {
    const opens = BIDI_OPENERS.get(ch);
    if (opens) { open.push({ kind: opens, ch }); continue; }
    const closes = BIDI_CLOSERS.get(ch);
    if (!closes) continue;
    const top = open.pop();
    if (!top) return `${codePoint(ch)} closes a bidi ${closes} that was never opened`;
    if (top.kind !== closes) return `${codePoint(ch)} closes a bidi ${closes} but ${codePoint(top.ch)} is still open`;
  }
  return open.length ? `bidi control ${open.map((item) => codePoint(item.ch)).join(', ')} is never closed` : null;
}

/** @param {MessageFacts} source @param {MessageFacts} target @returns {Finding[]} */
function argumentFindings(source, target) {
  /** @type {Finding[]} */
  const found = [];
  const missing = [...source.args].filter((name) => !target.args.has(name)).sort(byCodeUnit);
  const extra = [...target.args].filter((name) => !source.args.has(name)).sort(byCodeUnit);
  if (missing.length || extra.length) {
    const parts = [];
    if (missing.length) parts.push(`missing ${braces(missing)}`);
    if (extra.length) parts.push(`unexpected ${braces(extra)}`);
    const hint = missing.length && extra.length ? ' (placeholder names must stay exactly as in English)' : '';
    found.push(['args-mismatch', `placeholders differ from English: ${parts.join('; ')}${hint}`]);
  }
  if (!sameSet(source.formats, target.formats)) {
    const list = (set) => (set.size ? [...set].sort(byCodeUnit).map((item) => `{${item}}`).join(' ') : 'none');
    found.push(['format-mismatch', `formatted placeholders differ from English: expected ${list(source.formats)}, found ${list(target.formats)}`]);
  }
  return found;
}

/** @param {MessageFacts} source @param {MessageFacts} target @returns {Finding[]} */
function selectFindings(source, target) {
  /** @type {Finding[]} */
  const found = [];
  for (const [arg, blocks] of source.selects) {
    const expected = new Set(blocks.flat());
    const translated = target.selects.get(arg);
    if (!translated) {
      if (target.args.has(arg)) found.push(['select-mismatch', `{${arg}} is a select in English and must stay one (options: ${[...expected].join(', ')})`]);
      continue;
    }
    for (const keys of translated) {
      if (sameSet(expected, new Set(keys))) continue;
      found.push(['select-mismatch', `select on {${arg}} must keep exactly the English options ${[...expected].join(', ')}; found ${keys.join(', ')}`]);
    }
  }
  for (const arg of target.selects.keys()) {
    if (!source.selects.has(arg) && source.args.has(arg)) found.push(['select-mismatch', `select on {${arg}}, which English does not select on`]);
  }
  return found;
}

/** @param {MessageFacts} target @param {string} locale @returns {Finding[]} */
function pluralFindings(target, locale) {
  /** @type {Finding[]} */
  const found = [];
  for (const { arg, type, keys } of target.plurals) {
    const invalid = keys.filter((key) => !PLURAL_KEYWORDS.has(key) && !EXACT_SELECTOR.test(key));
    if (invalid.length) found.push(['plural-invalid-selector', `${type} on {${arg}} has invalid selector ${invalid.join(', ')} (use zero, one, two, few, many, other or =N)`]);
    const needed = requiredCategories(locale, type === 'plural' ? 'cardinal' : 'ordinal');
    const missing = needed.filter((category) => !keys.includes(category));
    if (missing.length) found.push(['plural-missing-category', `${type} on {${arg}} lacks ${missing.join(', ')}; ${locale} needs ${needed.join(', ')}`]);
  }
  return found;
}

/**
 * @param {CatalogEntry} entry @param {MessageNode[]} sourceAst @param {MessageNode[]} targetAst @param {string} locale
 * @returns {{errors: Finding[], warnings: Finding[]}}
 */
function lengthFindings(entry, sourceAst, targetAst, locale) {
  const length = displayLength(targetAst, locale);
  if (entry.maxLength !== undefined && length > entry.maxLength) {
    return { errors: [['too-long', `${length} characters, the limit is ${entry.maxLength}`]], warnings: [] };
  }
  const sourceLength = displayLength(sourceAst, SOURCE_LOCALE);
  if (sourceLength > LONG_MIN_SOURCE && length > sourceLength * LONG_FACTOR) {
    return { errors: [], warnings: [['long', `${length} characters, more than ${LONG_FACTOR}× the English (${sourceLength}); it may not fit`]] };
  }
  return { errors: [], warnings: [] };
}

/**
 * @param {{entry: CatalogEntry, source: MessageFacts, target: MessageFacts, raw: string, locale: string, brands: string[], script: RegExp|null}} ctx
 * @returns {Finding[]}
 */
function translationWarnings({ entry, source, target, raw, locale, brands, script }) {
  /** @type {Finding[]} */
  const found = [];
  const edges = (text) => [/^\s*/.exec(text)[0], /\s*$/.exec(text)[0]];
  if (JSON.stringify(edges(raw)) !== JSON.stringify(edges(entry.message))) {
    found.push(['whitespace', 'leading or trailing whitespace differs from English']);
  }
  if (entry.notranslate) return found;
  const isEnglish = new Intl.Locale(locale).language === SOURCE_LOCALE;
  if (!isEnglish && raw.normalize('NFC') === entry.message.normalize('NFC')
    && letterCount(withoutBrands(source.text, brands)) > UNTRANSLATED_MIN_LETTERS) {
    found.push(['untranslated', 'identical to English; translate it or flag the source "notranslate"']);
  }
  if (script && letterCount(source.text) && !script.test(target.text) && letterCount(withoutBrands(target.text, brands))) {
    found.push(['script', `no ${scriptOfLocale(locale)} characters; is this the right language?`]);
  }
  return found;
}

/**
 * Check one translated message against its catalogue entry.
 * @param {{locale: string, entry: CatalogEntry, value: unknown, brands?: string[]}} input
 * @returns {{errors: Finding[], warnings: Finding[]}}
 */
export function checkMessage({ locale, entry, value, brands = DEFAULT_BRANDS }) {
  if (typeof value !== 'string') return { errors: [['invalid-value', 'the translation must be a string']], warnings: [] };
  if (locale === SOURCE_LOCALE && value !== entry.message) {
    return { errors: [['stale-source', 'differs from i18n/source; run "npm run i18n:build"']], warnings: [] };
  }
  const errors = forbiddenCharacters(value);
  let sourceAst;
  let targetAst;
  try {
    sourceAst = parseMessage(entry.message);
    targetAst = parseMessage(value);
  } catch (err) {
    errors.push(['icu-syntax', /** @type {Error} */ (err).message]);
    return { errors, warnings: [] };
  }
  const source = inspectMessage(sourceAst);
  const target = inspectMessage(targetAst);
  const lengths = lengthFindings(entry, sourceAst, targetAst, locale);
  errors.push(...argumentFindings(source, target), ...selectFindings(source, target), ...pluralFindings(target, locale), ...lengths.errors);
  const script = scriptOfLocale(locale) === 'Latn' ? null : scriptPattern(scriptOfLocale(locale));
  const warnings = [...translationWarnings({ entry, source, target, raw: value, locale, brands, script }), ...lengths.warnings];
  return { errors, warnings };
}

// ---------------------------------------------------------------------------------------------
// Whole-directory check
// ---------------------------------------------------------------------------------------------

/**
 * The catalogue file, or (when it has not been built yet) the same data read straight from the sources.
 * @param {string} catalogFile @param {string} [sourceDir]
 * @returns {Promise<Catalog>}
 */
async function loadCatalog(catalogFile, sourceDir) {
  try {
    return JSON.parse(await fs.readFile(catalogFile, 'utf8'));
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT' || !sourceDir) {
      throw new Error(`cannot read the catalogue ${catalogFile}: ${/** @type {Error} */ (err).message}`, { cause: err });
    }
  }
  const { catalog, problems } = await readSources(sourceDir);
  if (problems.length) throw new Error(`invalid sources:\n${problems.map(formatProblem).join('\n')}`);
  return catalog;
}

/**
 * Brand names never to be flagged, longest first: the built-in list, the caller's additions and every
 * placeholder-free "notranslate" message of the catalogue.
 * @param {Catalog} catalog @param {string[]} extra @returns {string[]}
 */
function brandList(catalog, extra) {
  const fromCatalog = Object.values(catalog).filter((entry) => entry.notranslate && !entry.args.length).map((entry) => entry.message.trim());
  return [...new Set([...DEFAULT_BRANDS, ...extra, ...fromCatalog])].filter(Boolean).sort((a, b) => b.length - a.length);
}

/**
 * @param {{localesDir?: string, catalogFile?: string, sourceDir?: string, locale?: string, brands?: string[]}} [options]
 *   `locale` limits the check to one tag; `sourceDir` is only read when the catalogue file does not exist;
 *   `brands` adds names that may stay untranslated and in Latin script (on top of DEFAULT_BRANDS).
 * @returns {Promise<{errors: Issue[], warnings: Issue[], locales: LocaleSummary[]}>}
 */
export async function check(options = {}) {
  const localesDir = options.localesDir || path.join(REPO_ROOT, 'web/locales');
  const catalogFile = options.catalogFile || path.join(REPO_ROOT, 'i18n/catalog.json');
  const catalog = await loadCatalog(catalogFile, options.sourceDir);
  const catalogKeys = Object.keys(catalog);
  const brands = brandList(catalog, options.brands || []);

  /** @type {Issue[]} */
  const errors = [];
  /** @type {Issue[]} */
  const warnings = [];
  /** @type {LocaleSummary[]} */
  const locales = [];

  const files = (await fs.readdir(localesDir)).filter((name) => name.endsWith('.json') && name !== INDEX_FILE).sort(byCodeUnit);
  const tags = files.map((file) => file.slice(0, -'.json'.length)).filter((tag) => !options.locale || tag === options.locale);
  if (options.locale && !tags.length) throw new Error(`no catalogue for locale "${options.locale}" in ${localesDir}`);

  for (const locale of tags) {
    const before = { errors: errors.length, warnings: warnings.length };
    const error = (key, code, message) => errors.push({ locale, key, code, message });
    const warning = (key, code, message) => warnings.push({ locale, key, code, message });
    const summary = { locale, total: catalogKeys.length, translated: 0, missing: 0, errors: 0, warnings: 0 };
    locales.push(summary);

    const messages = await readLocaleFile(path.join(localesDir, `${locale}.json`), locale, error);
    if (messages) {
      for (const key of Object.keys(messages).sort(byCodeUnit)) {
        if (!Object.hasOwn(catalog, key)) { error(key, 'unknown-key', 'not in the catalogue (removed or misspelt)'); continue; }
        summary.translated += 1;
        const result = checkMessage({ locale, entry: catalog[key], value: messages[key], brands });
        for (const [code, message] of result.errors) error(key, code, message);
        for (const [code, message] of result.warnings) warning(key, code, message);
      }
      for (const key of catalogKeys) {
        if (Object.hasOwn(messages, key)) continue;
        summary.missing += 1;
        warning(key, 'missing-key', 'not translated yet; English is shown');
      }
    }
    summary.errors = errors.length - before.errors;
    summary.warnings = warnings.length - before.warnings;
  }
  return { errors, warnings, locales };
}

/**
 * @param {string} file @param {string} locale @param {(key: string, code: string, message: string) => void} error
 * @returns {Promise<Record<string, unknown>|null>} null when the file cannot be checked at all
 */
async function readLocaleFile(file, locale, error) {
  if (canonicalTag(locale) !== locale) {
    error('', 'invalid-locale', `"${locale}" is not a canonical BCP 47 tag${canonicalTag(locale) ? ` (did you mean ${canonicalTag(locale)}?)` : ''}`);
    return null;
  }
  let messages;
  try {
    messages = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (err) {
    error('', 'invalid-file', `invalid JSON: ${/** @type {Error} */ (err).message}`);
    return null;
  }
  if (!messages || typeof messages !== 'object' || Array.isArray(messages)) {
    error('', 'invalid-file', 'expected a flat JSON object of { "ns.key": "message" }');
    return null;
  }
  return messages;
}

// ---------------------------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------------------------

/** @param {LocaleSummary[]} locales @returns {string} */
export function summaryTable(locales) {
  const percent = new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 0, roundingMode: 'floor' });
  const rows = [
    ['Locale', 'Keys', 'Done', 'Missing', 'Errors', 'Warnings'],
    ...locales.map((row) => [row.locale, `${row.translated}/${row.total}`, percent.format(row.total ? row.translated / row.total : 1),
      String(row.missing), String(row.errors), String(row.warnings)]),
  ];
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  const line = (row) => row.map((cell, column) => (column === 0 ? cell.padEnd(widths[column]) : cell.padStart(widths[column]))).join('  ').trimEnd();
  return [line(rows[0]), widths.map((width) => '-'.repeat(width)).join('  '), ...rows.slice(1).map(line)].join('\n');
}

const issueLine = (label, issue) => `${label} ${issue.locale}${issue.key ? ` ${issue.key}` : ''} [${issue.code}] ${issue.message}`;

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2),
      { '--locales': 'localesDir', '--catalog': 'catalogFile', '--source': 'sourceDir', '--locale': 'locale' }, ['--json', '--verbose']);
  } catch (err) {
    console.error(`i18n-check: ${/** @type {Error} */ (err).message}`);
    console.error('usage: node scripts/i18n-check.mjs [--locale <tag>] [--json] [--verbose] [--locales web/locales] [--catalog i18n/catalog.json] [--source i18n/source]');
    return 2;
  }
  for (const name of ['localesDir', 'catalogFile', 'sourceDir']) if (options[name]) options[name] = path.resolve(options[name]);
  if (!options.sourceDir) options.sourceDir = path.join(REPO_ROOT, 'i18n/source');

  let result;
  try {
    result = await check(options);
  } catch (err) {
    console.error(`i18n-check: ${/** @type {Error} */ (err).message}`);
    return 1;
  }
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return result.errors.length ? 1 : 0;
  }
  for (const issue of result.errors) console.log(issueLine('error  ', issue));
  for (const issue of result.warnings) {
    if (issue.code !== 'missing-key' || options.verbose) console.log(issueLine('warning', issue));
  }
  if (result.errors.length || result.warnings.length) console.log('');
  console.log(summaryTable(result.locales));
  console.log(`\ni18n-check: ${result.errors.length} error(s), ${result.warnings.length} warning(s) in ${result.locales.length} locale(s)`);
  return result.errors.length ? 1 : 0;
}

if (isMain(import.meta.url)) process.exitCode = await main();
