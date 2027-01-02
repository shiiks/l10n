/**
 * A message with choices, corrected one plain sentence at a time.
 *
 * "{count, plural, one {# file} other {# files}}" is hard to correct by hand, and a slip breaks the message. Here
 * it becomes one ordinary sentence per case of the TARGET language — "1 फ़ाइल" and "5 फ़ाइलें" in Hindi, six
 * sentences in Arabic — each with an example number where the real one will stand. Writing the sentences back
 * gives a complete message again. Pure: no DOM, no storage.
 */
import { parseMessage, messageArgs } from '../core/i18n.js';
import { distribute, assemble, encodeSentence, decodeSentence, serializeMessage } from './autolocalize.js';

/** @typedef {import('./autolocalize.js').Choice} Choice */
/** @typedef {import('./autolocalize.js').Unit} Unit */
/** @typedef {import('../core/i18n.js').MessageNode} MessageNode */

/**
 * @typedef {Object} Case
 * @property {Choice[]} path       the choices that lead to this sentence, outermost first
 * @property {Unit} unit           how the sentence is written down and read back
 * @property {string} english      the English sentence for this case, example number included
 * @property {string} text         the translation in use for this case ('' when there is none yet)
 */

/** What a person sees for an argument: "{name}", and "#" only where no example number can stand in. */
const shown = (/** @type {{found: string}} */ slot) => slot.found.slice(4);

/** One sentence as a person reads it. @param {Unit} unit */
function show(unit) {
  let text = unit.text;
  for (const slot of unit.slots) text = text.split(slot.placeholder).join(shown(slot));
  return text;
}

/**
 * The part of a translated message that one case leads to.
 * @param {MessageNode[]} nodes @param {Choice[]} path
 * @returns {MessageNode[]|null} null when the translation is not shaped like the English message
 */
function follow(nodes, path) {
  /** @type {MessageNode[]} */
  const out = [];
  let used = 0;
  /** @param {MessageNode[]} list @returns {boolean} */
  const walk = (list) => {
    for (const node of list) {
      if (typeof node === 'string' || !node.options) { out.push(node); continue; }
      const choice = path[used];
      if (!choice || choice.arg !== node.arg || choice.type !== node.type) return false;
      used += 1;
      const branch = node.options[choice.key] ?? node.options.other;
      if (!branch || !walk(branch)) return false;
    }
    return true;
  };
  return walk(nodes) && used === path.length ? out : null;
}

/**
 * The cases of a message in the target language.
 * @param {string} english   the English message
 * @param {string} current   the translation in use ('' when there is none)
 * @param {string} tag       the target language
 * @returns {Case[]|null} null when the message has no choices (or too many to lay out): edit it as one text
 */
export function casesOf(english, current, tag) {
  let sentences = null;
  try { sentences = distribute(parseMessage(english), tag); } catch { return null; }
  if (!sentences || !sentences[0].path.length) return null;   // no choice in the message
  /** @type {MessageNode[]|null} */
  let mine = null;
  try { mine = current ? parseMessage(current) : null; } catch { mine = null; }
  return sentences.map((sentence) => {
    const unit = encodeSentence(sentence, null);
    const own = mine ? follow(mine, sentence.path) : null;
    return {
      path: sentence.path,
      unit,
      english: show(unit),
      text: own ? show(encodeSentence({ path: sentence.path, nodes: own }, null)).trim() : '',
    };
  });
}

const squeeze = (/** @type {string} */ text) => text.replace(/\s+/g, '');

/**
 * Read one sentence back.
 * @param {Case} item @param {string} text @param {string} tag
 * @returns {{nodes: MessageNode[]}|{problem: 'empty'|'syntax'|'arguments'|'number'}}
 */
export function readCase(item, text, tag) {
  const line = String(text ?? '').replace(/[\r\n]+/g, ' ').trim();
  if (!line) return { problem: 'empty' };
  // "{name}" as the person typed it (spaces inside forgiven) becomes the mark the sentence was written with.
  const braces = new Map(item.unit.slots.filter((slot) => shown(slot).startsWith('{')).map((slot) => [squeeze(shown(slot)), slot.placeholder]));
  let unknown = false;
  let marked = line.replace(/\{[^{}]*\}/g, (part) => {
    const placeholder = braces.get(squeeze(part));
    if (!placeholder) unknown = true;
    return placeholder || part;
  });
  if (unknown) return { problem: 'arguments' };
  if (/[{}]/.test(marked)) return { problem: 'syntax' };
  for (const slot of item.unit.slots) {
    if (!shown(slot).startsWith('{')) marked = marked.split(shown(slot)).join(slot.placeholder);
    if (!marked.includes(slot.placeholder)) return { problem: 'arguments' };
  }
  const nodes = decodeSentence(item.unit, marked, tag);
  // Every argument is present, so what went missing is the example number.
  return nodes ? { nodes } : { problem: 'number' };
}

/**
 * Put the sentences together into one message.
 * @param {string} english
 * @param {Case[]} cases
 * @param {string[]} texts   one per case, in the same order
 * @param {string} tag
 * @returns {{message: string}|{problem: 'empty'|'syntax'|'arguments'|'number', index: number}}
 */
export function messageFromCases(english, cases, texts, tag) {
  /** @type {Array<{path: Choice[], nodes: MessageNode[]}>} */
  const done = [];
  for (let index = 0; index < cases.length; index += 1) {
    const read = readCase(cases[index], texts[index], tag);
    if ('problem' in read) return { problem: read.problem, index };
    done.push({ path: cases[index].path, nodes: read.nodes });
  }
  try {
    const message = serializeMessage(assemble(done));
    const mine = [...messageArgs(parseMessage(message))].sort().join('\u0000');
    const theirs = [...messageArgs(parseMessage(english))].sort().join('\u0000');
    return mine === theirs ? { message } : { problem: 'arguments', index: 0 };
  } catch {
    return { problem: 'syntax', index: 0 };
  }
}

/**
 * What distinguishes a case, for its label: the example number of a plural case (and whether the case is that
 * number alone), or the word of a named choice.
 * @param {Case} item
 * @returns {Array<{kind: 'exact'|'like', number: number}|{kind: 'named', name: string}>}
 */
export function caseLabels(item) {
  return item.path.map((choice) => (choice.type === 'select' || choice.number === null
    ? { kind: /** @type {const} */ ('named'), name: choice.key }
    : { kind: choice.only ? /** @type {const} */ ('exact') : /** @type {const} */ ('like'), number: choice.number + (choice.offset || 0) }));
}
