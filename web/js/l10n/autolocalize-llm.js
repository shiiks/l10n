/**
 * Interface translation by a language model that is told where each phrase appears.
 *
 * Plain machine translation sees "Live" and has to guess between "alive", "to live" and "real-time". The
 * catalogue has a description for every message, written for human translators; a language model can read it
 * too. This module turns a language model into the `translate(texts, tag, info)` function that
 * `localizeCatalogue()` expects. It is pure: the model call is passed in.
 */

/** @typedef {(request: {system: string, user: string, signal?: AbortSignal}) => Promise<string>} ModelCall */

export const ITEMS_PER_REQUEST = 30;
export const CHARS_PER_REQUEST = 3200;

/**
 * The instructions for the model.
 * @param {{language: string, tag: string}} target   the language's English name and its tag
 * @returns {string}
 */
export function interfacePrompt({ language, tag }) {
  return [
    `You translate the interface of "l10n", an app that interprets live conversations between two people who speak different languages, from English into ${language} (${tag}).`,
    '',
    'You get a JSON array of items: {"id", "text", "note"}. "text" is one piece of interface text. "note" says where it appears and what it means; it is information for you and is never translated.',
    '',
    'Rules:',
    `- Write the way well-made apps in ${language} are written: short, natural and consistent. A button is what pressing it does; a label is a short noun phrase. Prefer the everyday word to the literal one.`,
    '- Tokens such as ZXQ0ZXQ stand for a name or a value that the app fills in. Copy every token exactly, each one exactly once, and put it where the sentence needs it.',
    '- A number in a text is an example of a count. Keep it as a number in ASCII digits and make the sentence grammatically correct for exactly that number.',
    '- Use the same term for the same thing in every item.',
    '- Keep line breaks out of the translations.',
    '',
    'Answer with a JSON array of strings and nothing else: the translations, in the order of the items, one per item.',
  ].join('\n');
}

/**
 * Read the model's reply as `count` strings. Accepts an array, or an object keyed by id.
 * @param {string} reply @param {number} count
 * @returns {string[]|null} null when the reply is not usable
 */
export function readReply(reply, count) {
  const raw = String(reply ?? '').trim();
  if (!raw) return null;
  const candidates = [raw, raw.replace(/^```[a-zA-Z]*\s*/, '').replace(/\s*```$/, '')];
  const open = raw.search(/[{[]/);
  const close = Math.max(raw.lastIndexOf('}'), raw.lastIndexOf(']'));
  if (open >= 0 && close > open) candidates.push(raw.slice(open, close + 1));
  let value;
  for (const candidate of candidates) {
    try { value = JSON.parse(candidate); break; } catch { /* try the next reading */ }
  }
  if (value && !Array.isArray(value) && typeof value === 'object') {
    const inner = Object.values(value).find(Array.isArray);
    value = inner || Array.from({ length: count }, (_, index) => value[index] ?? value[String(index)]);
  }
  if (!Array.isArray(value) || value.length !== count) return null;
  const lines = value.map((entry) => (entry && typeof entry === 'object' ? entry.text ?? entry.translation : entry));
  return lines.every((line) => typeof line === 'string') ? lines.map((line) => line.replace(/\s*\n\s*/g, ' ').trim()) : null;
}

/**
 * @param {Object} opts
 * @param {ModelCall} opts.call                        one model request; resolves to the reply text
 * @param {string} opts.language                       English name of the target language
 * @param {Record<string, string>} [opts.notes]        message key → where the message appears
 * @param {number} [opts.concurrency=3]                requests in flight at once
 * @param {AbortSignal} [opts.signal]
 * @returns {(texts: string[], tag: string, info?: Array<{key: string}>) => Promise<string[]>}
 *   a line that could not be translated comes back as '' (the message then stays in English and is retried later)
 */
export function llmInterfaceTranslator(opts) {
  const notes = opts.notes || {};
  const concurrency = Math.max(1, opts.concurrency || 3);
  return async (texts, tag, info = []) => {
    const system = interfacePrompt({ language: opts.language, tag });
    /** @type {number[][]} */
    const groups = [];
    let group = [];
    let size = 0;
    texts.forEach((text, index) => {
      const note = notes[info[index]?.key] || '';
      const length = text.length + note.length + 24;
      if (group.length && (group.length >= ITEMS_PER_REQUEST || size + length > CHARS_PER_REQUEST)) { groups.push(group); group = []; size = 0; }
      group.push(index);
      size += length;
    });
    if (group.length) groups.push(group);

    /** @type {string[]} */
    const out = new Array(texts.length).fill('');
    let next = 0;
    const worker = async () => {
      while (next < groups.length && !opts.signal?.aborted) {
        const indexes = groups[next];
        next += 1;
        const items = indexes.map((index, id) => ({ id, text: texts[index], note: notes[info[index]?.key] || '' }));
        try {
          const reply = await opts.call({ system, user: JSON.stringify(items), signal: opts.signal });
          const lines = readReply(reply, indexes.length);
          if (lines) indexes.forEach((index, id) => { out[index] = lines[id]; });
        } catch { /* these lines stay untranslated */ }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, groups.length) }, worker));
    return out;
  };
}
