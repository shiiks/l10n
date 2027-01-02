/**
 * Self-localisation: translate the app's own message catalogue into any language the interpreter can translate to,
 * on the user's device, with whatever translation engine they use — while keeping every ICU construct intact.
 *
 * What goes to the engine is always a complete sentence:
 *  - arguments ({name}, {count, number}) and brand names travel as placeholders the engine carries through untouched
 *    (the ZXQ<n>ZXQ format measured in l10n/glossary.js);
 *  - text around a plural or select is distributed into every branch, so each branch is a whole sentence;
 *  - a plural is expanded to the TARGET language's own categories (Arabic has six, Russian four, Japanese one), and
 *    each branch is translated with a real example number in place of "#", so the engine produces the noun form that
 *    number needs; the number is then turned back into "#".
 * The result is re-serialised as ICU, re-parsed, and compared with the source's arguments. A message that does not
 * survive the round trip stays in English — a broken message is never produced.
 *
 * Pure: no DOM, no network. The caller supplies `translate(texts, target) → Promise<string[]>`.
 */
import { parseMessage, messageArgs } from '../core/i18n.js';
import { restore } from './glossary.js';
import { toDigits } from './numerals.js';

/** @typedef {import('../core/i18n.js').MessageNode} MessageNode */

/** Names that stay as they are in every language. Longest first so "Gemini Live" wins over "Gemini". */
export const KEEP = [
  'Gemini Live', 'Google Translate', 'Raspberry Pi', 'Web Speech', 'WebVTT', 'Bhashini', 'Anthropic', 'MyMemory', 'Whisper',
  'Gemini', 'Claude', 'Google', 'Chrome', 'Safari', 'Firefox', 'Android', 'iPhone', 'iPad', 'GitHub', 'l10n',
  'JSON', 'CSV', 'TMX', 'SRT', 'VTT', 'TXT', 'API', 'QR', 'URL', 'USB', 'Wi-Fi', 'Bluetooth', 'PWA',
];

const SENTINEL = 'ZXQ';
const OPEN = '\uE000';    // private-use marks around a slot number in restored text
const CLOSE = '\uE001';
const MARK = new RegExp(`${OPEN}(\\d+)${CLOSE}`, 'g');
const HAS_LETTER = /\p{L}/u;
const MAX_COMBINATIONS = 24;

// ---------------------------------------------------------------------------------------------
// ICU serialisation
// ---------------------------------------------------------------------------------------------

/** @param {string} text @param {boolean} inPlural */
function escapeLiteral(text, inPlural) {
  let out = text.replace(/'/g, "''").replace(/[{}]/g, (ch) => `'${ch}'`);
  if (inPlural) out = out.replace(/#/g, "'#'");
  return out;
}

/**
 * AST → ICU source.
 * @param {MessageNode[]} nodes
 * @param {boolean} [inPlural]
 * @returns {string}
 */
export function serializeMessage(nodes, inPlural = false) {
  let out = '';
  for (const node of nodes) {
    if (typeof node === 'string') { out += escapeLiteral(node, inPlural); continue; }
    if (node.arg === '#') { out += '#'; continue; }
    if (node.options) {
      const inner = node.type === 'select' ? inPlural : true;
      const offset = node.offset ? ` offset:${node.offset}` : '';
      const options = Object.entries(node.options).map(([key, option]) => `${key} {${serializeMessage(option, inner)}}`).join(' ');
      out += `{${node.arg}, ${node.type},${offset} ${options}}`;
      continue;
    }
    out += node.type ? `{${node.arg}, ${node.type}${node.style ? `, ${node.style}` : ''}}` : `{${node.arg}}`;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Plural categories
// ---------------------------------------------------------------------------------------------

const SAMPLES = [...Array.from({ length: 201 }, (_, n) => n), 1000, 10000, 100000, 1000000, 2000000];

/** Tried, in this order, for a category that no whole number selects (Russian and Polish "other", Czech "many"). */
const FRACTIONS = [1.5, 0.5, 2.5, 10.5];

/**
 * For every plural category of a locale, one example number that selects it: a whole number where one exists,
 * otherwise a fraction ("1.5 files" has a form of its own in the Slavic languages).
 * @param {string} tag
 * @param {'cardinal'|'ordinal'} type
 * @returns {Array<{category: string, sample: number, only: boolean}>} only: no other whole number selects the category
 */
export function pluralSamples(tag, type) {
  let rules;
  try { rules = new Intl.PluralRules(tag, { type }); } catch { rules = new Intl.PluralRules('en', { type }); }
  /** @type {Map<string, number[]>} */
  const byCategory = new Map();
  for (const n of SAMPLES) {
    const category = rules.select(n);
    if (!byCategory.has(category)) byCategory.set(category, []);
    byCategory.get(category).push(n);
  }
  /** @type {Map<string, number>} */
  const fractional = new Map();
  if (type === 'cardinal') {
    for (const n of FRACTIONS) {
      const category = rules.select(n);
      if (!byCategory.has(category) && !fractional.has(category)) fractional.set(category, n);
    }
  }
  const order = ['zero', 'one', 'two', 'few', 'many', 'other'];
  return order.filter((category) => byCategory.has(category) || fractional.has(category)).map((category) => {
    if (!byCategory.has(category)) return { category, sample: /** @type {number} */ (fractional.get(category)), only: false };
    const numbers = byCategory.get(category);
    // "other" reads most naturally with a plain plural number; elsewhere the smallest number above zero.
    const sample = category === 'other'
      ? (numbers.find((n) => n >= 5) ?? numbers[numbers.length - 1])
      : (numbers.find((n) => n > 0) ?? numbers[0]);
    return { category, sample, only: numbers.length === 1 };
  });
}

// ---------------------------------------------------------------------------------------------
// Distribution: a message with choices becomes a set of complete sentences
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {Object} Choice
 * @property {string} arg
 * @property {string} type            'plural' | 'selectordinal' | 'select'
 * @property {string} key             option key in the output ('one', '=0', 'female', 'other')
 * @property {number|null} number     example number standing in for '#' in this branch (plural types)
 * @property {boolean} only           the category holds exactly this one number (so a spelled-out number is acceptable)
 * @property {number} offset
 */

/**
 * @typedef {Object} Sentence
 * @property {Choice[]} path          the choices that lead to this sentence, outermost first
 * @property {MessageNode[]} nodes    strings, simple arguments and '#' marks only
 */

/** `{count}` (or `{count, number}`) inside a plural on `count` without an offset shows the same number as `#`. */
const isCountArg = (node, arg, offset) => !offset && node.arg === arg && !node.options && (node.type === undefined || (node.type === 'number' && !node.style));

const EN_CARDINAL = new Intl.PluralRules('en');
const EN_ORDINAL = new Intl.PluralRules('en', { type: 'ordinal' });

/**
 * The branches a choice node needs in the target language.
 * @param {any} node @param {string} tag
 * @returns {Array<{choice: Choice, nodes: MessageNode[]}>}
 */
function branchesFor(node, tag) {
  if (node.type === 'select') {
    return Object.entries(node.options).map(([key, nodes]) => ({
      choice: { arg: node.arg, type: node.type, key, number: null, only: false, offset: 0 }, nodes,
    }));
  }
  const offset = node.offset || 0;
  const english = node.type === 'plural' ? EN_CARDINAL : EN_ORDINAL;
  const out = [];
  for (const [key, nodes] of Object.entries(node.options)) {
    if (!key.startsWith('=')) continue;
    out.push({ choice: { arg: node.arg, type: node.type, key, number: Number(key.slice(1)) - offset, only: true, offset }, nodes });
  }
  const showsCount = (nodes) => nodes.some((part) => typeof part !== 'string' && (part.arg === '#' || isCountArg(part, node.arg, offset)));
  for (const { category, sample, only } of pluralSamples(tag, node.type === 'plural' ? 'cardinal' : 'ordinal')) {
    let source = node.options[english.select(sample)] || node.options.other;
    // English "one {One file}" names the number in words: right for 1 alone. Where the target category holds more
    // numbers (Russian "one" is 1, 21, 31…; Hindi and French "one" is 0 and 1) take the branch that shows the number.
    if (!only && !showsCount(source) && showsCount(node.options.other)) source = node.options.other;
    out.push({ choice: { arg: node.arg, type: node.type, key: category, number: sample, only, offset }, nodes: source });
  }
  if (!out.some((branch) => branch.choice.key === 'other')) {
    out.push({ choice: { arg: node.arg, type: node.type, key: 'other', number: 5, only: false, offset }, nodes: node.options.other });
  }
  return out;
}

/**
 * Distribute surrounding text into every branch.
 * @param {MessageNode[]} nodes @param {string} tag
 * @returns {Sentence[]|null} null when the message has too many combinations to expand
 */
export function distribute(nodes, tag) {
  /** @type {Sentence[]} */
  let sentences = [{ path: [], nodes: [] }];
  for (const node of nodes) {
    if (typeof node === 'string' || !node.options) {
      for (const sentence of sentences) sentence.nodes.push(node);
      continue;
    }
    /** @type {Sentence[]} */
    const next = [];
    for (const branch of branchesFor(node, tag)) {
      const inner = distribute(branch.nodes, tag);
      if (!inner) return null;
      for (const sentence of sentences) {
        for (const tail of inner) {
          next.push({ path: [...sentence.path, branch.choice, ...tail.path], nodes: [...sentence.nodes, ...tail.nodes] });
          if (next.length > MAX_COMBINATIONS) return null;
        }
      }
    }
    sentences = next;
  }
  return sentences;
}

/**
 * Rebuild one ICU message from translated sentences (the inverse of distribute).
 * @param {Array<{path: Choice[], nodes: MessageNode[]}>} sentences
 * @returns {MessageNode[]}
 */
export function assemble(sentences) {
  if (sentences.length === 1 && !sentences[0].path.length) return sentences[0].nodes;
  const head = sentences[0].path[0];
  /** @type {Map<string, Array<{path: Choice[], nodes: MessageNode[]}>>} */
  const groups = new Map();
  for (const sentence of sentences) {
    const key = sentence.path[0].key;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ path: sentence.path.slice(1), nodes: sentence.nodes });
  }
  const options = {};
  for (const [key, group] of groups) options[key] = assemble(group);
  /** @type {any} */
  const node = { arg: head.arg, type: head.type, options };
  if (head.offset) node.offset = head.offset;
  return [node];
}

// ---------------------------------------------------------------------------------------------
// One sentence ⇄ one line of engine text
// ---------------------------------------------------------------------------------------------

const KEEP_PATTERN = (terms) => {
  const sorted = [...terms].sort((x, y) => y.length - x.length).map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return sorted.length ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${sorted.join('|')})(?![\\p{L}\\p{N}])`, 'gu') : null;
};

/**
 * @typedef {Object} Unit
 * @property {string} text                 what the engine translates (one line)
 * @property {Array<{placeholder: string, term: any, found: string, index: number, count: number, node: MessageNode}>} slots
 * @property {string} lead  @property {string} trail   white space the engine would eat
 * @property {Choice|null} numbered        the plural choice whose example number stands in the text
 */

/**
 * @param {Sentence} sentence
 * @param {RegExp|null} keep
 * @returns {Unit}
 */
export function encodeSentence(sentence, keep) {
  /** @type {Unit['slots']} */
  const slots = [];
  const slotFor = (node, found) => {
    const existing = slots.find((slot) => slot.found === found);
    if (existing) { existing.count += 1; return existing.placeholder; }
    const index = slots.length;
    const placeholder = `${SENTINEL}${index}${SENTINEL}`;
    slots.push({ placeholder, term: { id: String(index), source: found, target: null }, found, index, count: 1, node });
    return placeholder;
  };
  // The innermost plural choice owns '#'.
  const numbered = [...sentence.path].reverse().find((choice) => choice.type !== 'select' && choice.number !== null) || null;
  const isNumber = (node) => node.arg === '#' || Boolean(numbered && isCountArg(node, numbered.arg, numbered.offset));
  const hasHash = sentence.nodes.some((node) => typeof node !== 'string' && isNumber(node));
  let text = '';
  for (const node of sentence.nodes) {
    if (typeof node === 'string') {
      text += keep ? node.replace(keep, (term) => slotFor(term, `keep:${term}`)) : node;
    } else if (isNumber(node)) {
      text += numbered ? String(numbered.number) : slotFor(node, 'arg:#');
    } else {
      text += slotFor(node, `arg:${serializeMessage([node])}`);
    }
  }
  const lead = /^\s*/.exec(text)[0];
  const trail = text.length > lead.length ? /\s*$/.exec(text)[0] : '';
  return { text: text.slice(lead.length, text.length - trail.length).replace(/\s*\n\s*/g, ' '), slots, lead, trail, numbered: hasHash ? numbered : null };
}

const GROUPING = "[\\s\\u00A0\\u202F.,'’٬]?";

/**
 * The example number as an engine may write it (digits already brought to ASCII): from 1000 up with any grouping
 * ("1,000,000", "1 000 000", "10,00,000"), a fraction with either decimal mark. Never part of a longer number.
 * @param {number} number
 */
function numberPattern(number) {
  const [whole, fraction] = String(number).split('.');
  const digits = Array.from(whole);
  const decimals = fraction ? `[.,\u066B]${fraction}` : '';   // "1.5", "1,5", "١٫٥"
  return new RegExp(`(?<![\\p{Nd}.,])${number >= 1000 ? digits.join(GROUPING) : digits.join('')}${decimals}(?![\\p{Nd}])`, 'u');
}

/**
 * Turn the engine's line back into message nodes.
 * @param {Unit} unit @param {string} translated @param {string} tag
 * @returns {MessageNode[]|null} null when a placeholder or the example number was lost
 */
export function decodeSentence(unit, translated, tag) {
  let text = String(translated ?? '').replace(/[\r\n]+/g, ' ').trim();
  if (!text) return null;
  if (unit.slots.length) {
    const marked = unit.slots.map((slot) => ({ ...slot, found: `${OPEN}${slot.index}${CLOSE}`, term: { ...slot.term, source: `${OPEN}${slot.index}${CLOSE}` } }));
    const result = restore(text, marked);
    if (result.lost.length) return null;
    text = result.text;
  }
  /** @type {MessageNode[]} */
  const nodes = [];
  const pushText = (value) => {
    if (!value) return;
    if (!unit.numbered) { nodes.push(value); return; }
    // Engines may answer in the target's own digits ("५ फ़ाइलें", "٥ ملفات"): look at an ASCII-digit copy.
    const ascii = toDigits(value, 'latn');
    const match = numberPattern(unit.numbered.number).exec(ascii.length === value.length ? ascii : value);
    if (!match || state.hashPlaced) { nodes.push(value); return; }
    state.hashPlaced = true;
    if (match.index) nodes.push(value.slice(0, match.index));
    nodes.push({ arg: '#' });
    const rest = value.slice(match.index + match[0].length);
    if (rest) nodes.push(rest);
  };
  const state = { hashPlaced: false };
  let at = 0;
  for (const match of text.matchAll(MARK)) {
    pushText(text.slice(at, match.index));
    const slot = unit.slots[Number(match[1])];
    if (!slot) return null;
    if (slot.found.startsWith('keep:')) nodes.push(slot.found.slice(5));
    else nodes.push(slot.node);
    at = match.index + match[0].length;
  }
  pushText(text.slice(at));
  // A spelled-out number ("one listener", an Arabic dual) is right when the category holds only that number.
  if (unit.numbered && !state.hashPlaced && !unit.numbered.only) return null;
  // Merge neighbouring strings and put the white space back.
  /** @type {MessageNode[]} */
  const merged = [];
  for (const node of [unit.lead, ...nodes, unit.trail]) {
    if (node === '') continue;
    if (typeof node === 'string' && typeof merged[merged.length - 1] === 'string') merged[merged.length - 1] += node;
    else merged.push(node);
  }
  return merged;
}

// ---------------------------------------------------------------------------------------------
// The catalogue
// ---------------------------------------------------------------------------------------------

const sameArgs = (a, b) => {
  const x = [...messageArgs(a)].sort().join('\u0000');
  const y = [...messageArgs(b)].sort().join('\u0000');
  return x === y;
};

/**
 * Plan the translation of one message.
 * @param {string} source @param {string} tag @param {RegExp|null} keep
 * @returns {{units: Unit[], sentences: Sentence[], ast: MessageNode[]}|null} null: nothing to translate (copy as is)
 */
export function planMessage(source, tag, keep) {
  const ast = parseMessage(source);
  const literal = (nodes) => nodes.map((node) => (typeof node === 'string' ? node : node.options ? Object.values(node.options).map(literal).join(' ') : '')).join('');
  if (!HAS_LETTER.test(keep ? literal(ast).replace(keep, '') : literal(ast))) return null;
  const sentences = distribute(ast, tag);
  if (!sentences) return null;
  return { ast, sentences, units: sentences.map((sentence) => encodeSentence(sentence, keep)) };
}

/**
 * @param {{units: Unit[], sentences: Sentence[], ast: MessageNode[]}} plan
 * @param {string[]} translated  one line per unit
 * @param {string} tag
 * @returns {string|null} the ICU message in the target language, or null when it did not survive
 */
export function finishMessage(plan, translated, tag) {
  /** @type {Array<{path: Choice[], nodes: MessageNode[]}>} */
  const done = [];
  /** @type {Map<string, MessageNode[]>} */
  const fallbackByPath = new Map();
  plan.sentences.forEach((sentence, index) => {
    const nodes = decodeSentence(plan.units[index], translated[index], tag);
    if (nodes) {
      done.push({ path: sentence.path, nodes });
      // An "other" branch can stand in for a sibling category whose number the engine lost.
      const last = sentence.path[sentence.path.length - 1];
      if (last && last.key === 'other') fallbackByPath.set(sentence.path.slice(0, -1).map((choice) => `${choice.arg}=${choice.key}`).join('|'), nodes);
    } else {
      done.push({ path: sentence.path, nodes: null });
    }
  });
  for (const sentence of done) {
    if (sentence.nodes) continue;
    const last = sentence.path[sentence.path.length - 1];
    const parent = sentence.path.slice(0, -1).map((choice) => `${choice.arg}=${choice.key}`).join('|');
    const stand = last && last.type !== 'select' ? fallbackByPath.get(parent) : null;
    if (!stand) return null;
    sentence.nodes = stand;
  }
  try {
    const text = serializeMessage(assemble(/** @type {any} */ (done)));
    const reparsed = parseMessage(text);
    return sameArgs(reparsed, plan.ast) ? text : null;
  } catch {
    return null;
  }
}

/**
 * Translate a whole catalogue.
 * @param {Record<string, string>} source   key → English ICU message
 * @param {Object} opts
 * @param {string} opts.tag                 target locale
 * @param {(texts: string[], target: string, info: Array<{key: string}>) => Promise<string[]>} opts.translate
 *   (same length and order out; info names the message each line belongs to)
 * @param {Record<string, string>} [opts.existing]         earlier result for this locale
 * @param {Record<string, string>} [opts.existingSource]   the English that each message of `existing` was made from
 * @param {string[]} [opts.keep]            names never to translate (defaults to KEEP)
 * @param {(key: string) => string[]|boolean|undefined} [opts.keepFor]   for one message: more names to keep as
 *   written, or true when the whole message is a name and is copied as it is
 * @param {(done: number, total: number) => void} [opts.onProgress]
 * @param {AbortSignal} [opts.signal]
 * @param {number} [opts.batch]             units per translate() call (default 40)
 * @returns {Promise<{messages: Record<string, string>, sourceOf: Record<string, string>, translated: number, reused: number, kept: number, failed: string[], aborted: boolean}>}
 *   messages has every key (English where a message failed or was not reached); sourceOf only the ones that are done
 */
export async function localizeCatalogue(source, opts) {
  const keep = KEEP_PATTERN(opts.keep || KEEP);
  const batchSize = opts.batch || 40;
  /** @type {Record<string, string>} */
  const messages = {};
  /** @type {Record<string, string>} */
  const sourceOf = {};
  const failed = [];
  let reused = 0;
  let kept = 0;
  /** @type {Array<{key: string, plan: NonNullable<ReturnType<typeof planMessage>>}>} */
  const jobs = [];

  for (const [key, text] of Object.entries(source)) {
    if (opts.existing?.[key] !== undefined && opts.existingSource?.[key] === text) {
      messages[key] = opts.existing[key];
      sourceOf[key] = text;
      reused += 1;
      continue;
    }
    let plan = null;
    const extra = opts.keepFor?.(key);
    if (extra === true) { messages[key] = text; sourceOf[key] = text; kept += 1; continue; }
    const keepHere = Array.isArray(extra) && extra.length ? KEEP_PATTERN([...(opts.keep || KEEP), ...extra]) : keep;
    try { plan = planMessage(text, opts.tag, keepHere); } catch { plan = null; }
    if (!plan) { messages[key] = text; sourceOf[key] = text; kept += 1; continue; }
    jobs.push({ key, plan });
  }

  const units = jobs.flatMap((job) => job.plan.units.map((unit) => unit.text));
  const unitInfo = jobs.flatMap((job) => job.plan.units.map(() => ({ key: job.key })));
  /** @type {string[]} */
  const lines = new Array(units.length);
  let done = 0;
  opts.onProgress?.(0, units.length);
  let aborted = false;
  for (let at = 0; at < units.length; at += batchSize) {
    // Stopping keeps what is already translated: the messages that were not reached stay in English and are
    // picked up by the next run.
    if (opts.signal?.aborted) { aborted = true; break; }
    const slice = units.slice(at, at + batchSize);
    let out;
    try { out = await opts.translate(slice, opts.tag, unitInfo.slice(at, at + batchSize)); } catch { out = null; }
    for (let i = 0; i < slice.length; i += 1) lines[at + i] = Array.isArray(out) && out.length === slice.length ? out[i] : '';
    done += slice.length;
    opts.onProgress?.(done, units.length);
  }

  let cursor = 0;
  let translated = 0;
  for (const { key, plan } of jobs) {
    const mine = lines.slice(cursor, cursor + plan.units.length);
    cursor += plan.units.length;
    const result = mine.every((line) => typeof line === 'string' && line) ? finishMessage(plan, mine, opts.tag) : null;
    if (result === null) { failed.push(key); messages[key] = source[key]; continue; }   // not recorded in sourceOf: retried next time
    messages[key] = result;
    sourceOf[key] = source[key];
    translated += 1;
  }
  return { messages, sourceOf, translated, reused, kept, failed, aborted };
}

/**
 * Wrap a one-text translator into the batch shape localizeCatalogue() wants: lines are joined so the engine sees
 * fewer, larger requests; when a reply does not have one line per input it is redone line by line.
 * @param {(text: string, target: string) => Promise<string>} translateOne
 * @param {{maxChars?: number}} [opts]
 * @returns {(texts: string[], target: string) => Promise<string[]>}
 */
export function lineBatcher(translateOne, opts = {}) {
  const maxChars = opts.maxChars || 1400;
  return async (texts, target) => {
    /** @type {string[]} */
    const out = new Array(texts.length);
    let group = [];
    let size = 0;
    const flush = async () => {
      if (!group.length) return;
      const indexes = group;
      group = [];
      size = 0;
      let lines = null;
      if (indexes.length > 1) {
        try {
          const reply = await translateOne(indexes.map((index) => texts[index]).join('\n'), target);
          const split = String(reply ?? '').split(/\r?\n/).map((line) => line.trim());
          if (split.length === indexes.length && split.every(Boolean)) lines = split;
        } catch { lines = null; }
      }
      if (lines) { indexes.forEach((index, i) => { out[index] = lines[i]; }); return; }
      for (const index of indexes) {
        try { out[index] = String((await translateOne(texts[index], target)) ?? ''); } catch { out[index] = ''; }
      }
    };
    for (let index = 0; index < texts.length; index += 1) {
      const length = texts[index].length + 1;
      if (size + length > maxChars && group.length) await flush();
      group.push(index);
      size += length;
    }
    await flush();
    return out;
  };
}
