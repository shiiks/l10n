#!/usr/bin/env node
/**
 * i18n build: i18n/source/<namespace>.json  →  web/locales/en.json, i18n/catalog.json, web/locales/index.json,
 *             web/locales/meta/source.json
 *
 *   node scripts/i18n-build.mjs [--source i18n/source] [--out web/locales] [--catalog i18n/catalog.json]
 *
 * Source files are `{ "key": { "message": "ICU message", "description": "context for translators",
 * "maxLength"?: number, "notranslate"?: true } }`; a bare string is shorthand for `{ message }`.
 * The runtime key is "<namespace>.<key>" (keys may contain dots).
 *
 * The build validates everything first and writes nothing when a source is invalid, so a half-edited
 * source file never replaces a working catalogue. Output is deterministic; unchanged files are left untouched.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseMessage, messageArgs } from '../web/js/core/i18n.js';

/** @typedef {import('../web/js/core/i18n.js').MessageNode} MessageNode */
/** @typedef {{message: string, description: string, maxLength?: number, notranslate?: true, args: string[], plural: boolean}} CatalogEntry */
/** @typedef {Record<string, CatalogEntry>} Catalog */
/** @typedef {{file: string, key?: string, message: string}} Problem */
/** @typedef {{tag: string, name: string, english: string, progress: number, dir: 'ltr'|'rtl'}} LocaleInfo */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_LOCALE = 'en';
const INDEX_FILE = 'index.json';
const META_FILE = path.join('meta', 'source.json');
const ENTRY_FIELDS = new Set(['message', 'description', 'maxLength', 'notranslate']);

/** Scripts written right-to-left (ISO 15924). */
const RTL_SCRIPTS = new Set(['Arab', 'Hebr', 'Thaa', 'Syrc', 'Nkoo', 'Adlm', 'Rohg', 'Mand', 'Samr', 'Yezi']);

/** Thrown by {@link build} when the sources are invalid; `problems` lists every finding. */
export class BuildError extends Error {
  /** @param {Problem[]} problems */
  constructor(problems) {
    super(problems.map(formatProblem).join('\n'));
    this.name = 'BuildError';
    this.problems = problems;
  }
}

/** @param {Problem} problem */
export function formatProblem(problem) {
  return problem.key === undefined ? `${problem.file}: ${problem.message}` : `${problem.file}: "${problem.key}": ${problem.message}`;
}

/** Code-unit order: independent of the machine's locale, so output is byte-identical everywhere. */
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** @template T @param {Record<string, T>} record @returns {Record<string, T>} */
function sortKeys(record) {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => byCodeUnit(a, b)));
}

const toJson = (value) => `${JSON.stringify(value, null, 2)}\n`;

// ---------------------------------------------------------------------------------------------
// Message facts shared with the checker
// ---------------------------------------------------------------------------------------------

/** @param {MessageNode[]} ast @returns {boolean} true when the message has a plural or selectordinal block */
export function hasPlural(ast) {
  return ast.some((node) => typeof node !== 'string'
    && (node.type === 'plural' || node.type === 'selectordinal' || Object.values(node.options || {}).some(hasPlural)));
}

/** @param {string} text @param {string} locale @returns {number} user-perceived characters */
export function graphemeCount(text, locale = SOURCE_LOCALE) {
  let count = 0;
  for (const _ of new Intl.Segmenter(locale, { granularity: 'grapheme' }).segment(text)) count += 1;
  return count;
}

/**
 * Length of the longest variant of a message in grapheme clusters. Placeholders count as nothing
 * (their rendered width is unknown), so this is a lower bound on what the user sees.
 * @param {MessageNode[]} ast @param {string} [locale]
 * @returns {number}
 */
export function displayLength(ast, locale = SOURCE_LOCALE) {
  let length = 0;
  for (const node of ast) {
    if (typeof node === 'string') length += graphemeCount(node, locale);
    else if (node.options) length += Math.max(...Object.values(node.options).map((option) => displayLength(option, locale)));
  }
  return length;
}

// ---------------------------------------------------------------------------------------------
// Reading and validating sources
// ---------------------------------------------------------------------------------------------

/**
 * Keys that appear more than once at the top level of a JSON object. JSON.parse keeps the last one
 * silently, which would drop a message when two people add the same key.
 * @param {string} text @returns {string[]}
 */
export function duplicateTopLevelKeys(text) {
  const seen = new Set();
  const duplicates = new Set();
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') depth -= 1;
    else if (ch === '"') {
      const start = i;
      i += 1;
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      if (depth !== 1 || !/^\s*:/.test(text.slice(i + 1, i + 64))) continue;
      let key;
      try { key = JSON.parse(text.slice(start, i + 1)); } catch { continue; }
      if (seen.has(key)) duplicates.add(key);
      seen.add(key);
    }
  }
  return [...duplicates];
}

/**
 * Validate one source entry and describe it for the catalogue.
 * @param {unknown} raw @returns {{entry?: CatalogEntry, errors: string[]}}
 */
function readEntry(raw) {
  const fields = typeof raw === 'string' ? { message: raw } : raw;
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
    return { errors: ['expected a string or an object with a "message"'] };
  }
  const { message, description = '', maxLength, notranslate } = /** @type {Record<string, any>} */ (fields);
  const errors = [];
  for (const field of Object.keys(fields)) {
    if (!ENTRY_FIELDS.has(field)) errors.push(`unknown field "${field}" (allowed: ${[...ENTRY_FIELDS].join(', ')})`);
  }
  if (typeof message !== 'string') errors.push('"message" must be a string');
  if (typeof description !== 'string') errors.push('"description" must be a string');
  if (maxLength !== undefined && !(Number.isInteger(maxLength) && maxLength > 0)) errors.push('"maxLength" must be a positive integer');
  if (notranslate !== undefined && typeof notranslate !== 'boolean') errors.push('"notranslate" must be true or false');
  if (errors.length) return { errors };

  let ast;
  try {
    ast = parseMessage(message);
  } catch (err) {
    return { errors: [/** @type {Error} */ (err).message] };
  }
  if (maxLength !== undefined && displayLength(ast) > maxLength) {
    errors.push(`the English message is ${displayLength(ast)} characters long, over its own maxLength of ${maxLength}`);
  }
  /** @type {CatalogEntry} */
  const entry = { message, description, args: [...messageArgs(ast)].sort(byCodeUnit), plural: hasPlural(ast) };
  if (maxLength !== undefined) entry.maxLength = maxLength;
  if (notranslate) entry.notranslate = true;
  return { entry, errors };
}

/**
 * Read every `<namespace>.json` under `sourceDir` into a catalogue keyed by runtime key.
 * @param {string} sourceDir
 * @returns {Promise<{catalog: Catalog, problems: Problem[]}>}
 */
export async function readSources(sourceDir) {
  /** @type {Catalog} */
  const catalog = {};
  /** @type {Problem[]} */
  const problems = [];
  /** @type {Map<string, string>} runtime key → file that defined it */
  const definedIn = new Map();
  const files = (await fs.readdir(sourceDir)).filter((name) => name.endsWith('.json')).sort(byCodeUnit);

  for (const file of files) {
    const namespace = file.slice(0, -'.json'.length);
    const text = await fs.readFile(path.join(sourceDir, file), 'utf8');
    let source;
    try {
      source = JSON.parse(text);
    } catch (err) {
      problems.push({ file, message: `invalid JSON: ${/** @type {Error} */ (err).message}` });
      continue;
    }
    if (!source || typeof source !== 'object' || Array.isArray(source)) {
      problems.push({ file, message: 'expected a JSON object of { key: { message, description } }' });
      continue;
    }
    for (const key of duplicateTopLevelKeys(text)) problems.push({ file, key, message: 'defined more than once in this file' });

    for (const [key, raw] of Object.entries(source)) {
      const runtimeKey = `${namespace}.${key}`;
      if (!key) { problems.push({ file, key, message: 'empty key' }); continue; }
      const { entry, errors } = readEntry(raw);
      for (const message of errors) problems.push({ file, key, message });
      const earlier = definedIn.get(runtimeKey);
      if (earlier) {
        problems.push({ file, key, message: `duplicate runtime key "${runtimeKey}" (also defined in ${earlier})` });
        continue;
      }
      definedIn.set(runtimeKey, file);
      if (entry) catalog[runtimeKey] = entry;
    }
  }
  return { catalog: sortKeys(catalog), problems };
}

// ---------------------------------------------------------------------------------------------
// Locale index
// ---------------------------------------------------------------------------------------------

/** @param {string} tag @returns {string|null} canonical BCP-47 tag, or null when `tag` is not one */
export function canonicalTag(tag) {
  try { return Intl.getCanonicalLocales(tag)[0] || null; } catch { return null; }
}

/** @param {string} tag @returns {string} ISO 15924 script the locale is normally written in ('' when unknown) */
export function scriptOfLocale(tag) {
  try { return new Intl.Locale(tag).maximize().script || ''; } catch { return ''; }
}

/** @param {string} tag @returns {'ltr'|'rtl'} */
export function directionOf(tag) {
  return RTL_SCRIPTS.has(scriptOfLocale(tag)) ? 'rtl' : 'ltr';
}

/** Upper-case the first letter with the locale's own rules (Turkish i → İ); scripts without case are unchanged. */
function capitalize(text, locale) {
  const [first = ''] = text;
  return first.toLocaleUpperCase(locale) + text.slice(first.length);
}

/** @param {string} tag @param {string} inLocale @returns {string} */
function languageName(tag, inLocale) {
  try {
    return new Intl.DisplayNames([inLocale], { type: 'language' }).of(tag) || tag;
  } catch {
    return tag;
  }
}

/**
 * Share of catalogue keys a locale provides, 0..1 with two decimals. Only a complete locale reports 1
 * (99.6 % shows as 0.99, not as "done").
 * @param {Record<string, unknown>} messages @param {string[]} keys
 */
export function progressOf(messages, keys) {
  if (!keys.length) return 1;
  const present = keys.filter((key) => Object.hasOwn(messages, key)).length;
  if (present === keys.length) return 1;
  return Math.min(0.99, Math.round((present / keys.length) * 100) / 100);
}

/**
 * Describe every `<tag>.json` in `outDir` for the language picker: English first, then by English name.
 * @param {string} outDir @param {Catalog} catalog
 * @returns {Promise<{index: LocaleInfo[], skipped: string[]}>}
 */
export async function buildIndex(outDir, catalog) {
  const keys = Object.keys(catalog);
  /** @type {LocaleInfo[]} */
  const index = [];
  const skipped = [];
  const files = (await fs.readdir(outDir)).filter((name) => name.endsWith('.json') && name !== INDEX_FILE).sort(byCodeUnit);
  for (const file of files) {
    const tag = file.slice(0, -'.json'.length);
    let messages;
    try { messages = JSON.parse(await fs.readFile(path.join(outDir, file), 'utf8')); } catch { messages = null; }
    if (canonicalTag(tag) !== tag || !messages || typeof messages !== 'object' || Array.isArray(messages)) {
      skipped.push(file);
      continue;
    }
    index.push({
      tag,
      name: capitalize(languageName(tag, tag), tag),
      english: languageName(tag, 'en'),
      progress: tag === SOURCE_LOCALE ? 1 : progressOf(messages, keys),
      dir: directionOf(tag),
    });
  }
  const collator = new Intl.Collator('en');
  index.sort((a, b) => (a.tag === SOURCE_LOCALE ? -1 : b.tag === SOURCE_LOCALE ? 1 : collator.compare(a.english, b.english) || byCodeUnit(a.tag, b.tag)));
  return { index, skipped };
}

// ---------------------------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------------------------

/**
 * Write `content` unless the file already holds it. Goes through a temporary file and a rename so
 * a concurrent reader never sees half a file.
 * @param {string} file @param {string} content @returns {Promise<boolean>} true when the file changed
 */
async function writeIfChanged(file, content) {
  try {
    if ((await fs.readFile(file, 'utf8')) === content) return false;
  } catch { /* not there yet */ }
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  await fs.writeFile(temporary, content);
  await fs.rename(temporary, file);
  return true;
}

/**
 * @param {{sourceDir?: string, outDir?: string, catalogFile?: string}} [options]  defaults are the repository's own paths
 * @returns {Promise<{messages: number, locales: LocaleInfo[], written: string[], skipped: string[]}>}
 * @throws {BuildError} when a source file is invalid (nothing is written)
 */
export async function build(options = {}) {
  const sourceDir = options.sourceDir || path.join(REPO_ROOT, 'i18n/source');
  const outDir = options.outDir || path.join(REPO_ROOT, 'web/locales');
  const catalogFile = options.catalogFile || path.join(REPO_ROOT, 'i18n/catalog.json');

  const { catalog, problems } = await readSources(sourceDir);
  if (problems.length) throw new BuildError(problems);

  const english = Object.fromEntries(Object.entries(catalog).map(([key, entry]) => [key, entry.message]));
  const written = [];
  const englishFile = path.join(outDir, `${SOURCE_LOCALE}.json`);
  if (await writeIfChanged(englishFile, toJson(english))) written.push(englishFile);
  if (await writeIfChanged(catalogFile, toJson(catalog))) written.push(catalogFile);

  // What the app needs to translate its own interface on a device (web/js/ui/selflocalize.js): where each message
  // appears, for a language model to read, and which messages are names that stay as they are. It sits in a
  // sub-folder because every *.json directly in the locales folder is taken for a locale.
  const meta = {
    notes: Object.fromEntries(Object.entries(catalog).filter(([, entry]) => entry.description).map(([key, entry]) => [key, entry.description])),
    keep: Object.keys(catalog).filter((key) => catalog[key].notranslate),
  };
  const metaFile = path.join(outDir, META_FILE);
  await fs.mkdir(path.dirname(metaFile), { recursive: true });
  if (await writeIfChanged(metaFile, toJson(meta))) written.push(metaFile);

  const { index, skipped } = await buildIndex(outDir, catalog);
  const indexFile = path.join(outDir, INDEX_FILE);
  if (await writeIfChanged(indexFile, toJson(index))) written.push(indexFile);

  return { messages: Object.keys(catalog).length, locales: index, written, skipped };
}

// ---------------------------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------------------------

/**
 * @param {string[]} argv @param {Record<string, string>} names  flag → option name, e.g. {'--source': 'sourceDir'}
 * @param {string[]} [booleans]  flags without a value
 * @returns {Record<string, any>}
 */
export function parseArgs(argv, names, booleans = []) {
  /** @type {Record<string, any>} */
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const [flag, inline] = argv[i].split(/=(.*)/s);
    if (booleans.includes(flag)) { options[flag.slice(2)] = true; continue; }
    if (!Object.hasOwn(names, flag)) throw new Error(`unknown option ${argv[i]}`);
    const value = inline !== undefined ? inline : argv[i += 1];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    options[names[flag]] = value;
  }
  return options;
}

/** @param {string} moduleUrl @returns {boolean} true when that module is the script Node was started with */
export function isMain(moduleUrl) {
  return Boolean(process.argv[1]) && pathToFileURL(path.resolve(process.argv[1])).href === moduleUrl;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2), { '--source': 'sourceDir', '--out': 'outDir', '--catalog': 'catalogFile' });
  } catch (err) {
    console.error(`i18n-build: ${/** @type {Error} */ (err).message}`);
    console.error('usage: node scripts/i18n-build.mjs [--source i18n/source] [--out web/locales] [--catalog i18n/catalog.json]');
    return 2;
  }
  for (const name of Object.keys(options)) options[name] = path.resolve(options[name]);
  const sourceDir = options.sourceDir || path.join(REPO_ROOT, 'i18n/source');
  try {
    await fs.access(sourceDir);
  } catch {
    console.log(`i18n-build: no sources at ${path.relative(process.cwd(), sourceDir) || '.'} yet, nothing to build`);
    return 0;
  }
  try {
    const result = await build(options);
    for (const file of result.skipped) console.warn(`i18n-build: ignored ${file} (not a locale catalogue)`);
    const changed = result.written.length ? `updated ${result.written.map((file) => path.relative(process.cwd(), file)).join(', ')}` : 'everything up to date';
    console.log(`i18n-build: ${result.messages} messages, ${result.locales.length} locale(s): ${changed}`);
    return 0;
  } catch (err) {
    if (!(err instanceof BuildError)) throw err;
    for (const problem of err.problems) console.error(`i18n-build: ${formatProblem(problem)}`);
    console.error(`i18n-build: ${err.problems.length} problem(s), nothing written`);
    return 1;
  }
}

if (isMain(import.meta.url)) process.exitCode = await main();
