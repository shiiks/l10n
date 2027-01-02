/**
 * Enrichments: what a segment gains after it has been translated and is already being spoken.
 *
 *   meaning check        the translation is translated back to the source language by the MT engine and compared with
 *                        what was said (l10n/verify.js compare) → segment.verify        (store features.verify)
 *   interpreter's notes  an LLM points out idioms, register, ambiguity… (engines/notes.js) → segment.notes
 *                                                                                       (store features.notes)
 *
 * Both are optional extras, so they follow three rules: they never delay speech (the session queues the voice first
 * and does not wait for anything here), they can be cancelled at once (stop()), and they fail silently — a missing
 * module, key or network only means the segment is not enriched. Very short segments are skipped: there is nothing
 * to check in "Yes, thanks".
 *
 * Each completed enrichment calls `onUpdate(segment)`; the session re-emits the segment (same id).
 */

/** @typedef {import('../types.js').Segment} Segment */

/** Fewer words than this and a segment is not worth a round trip. */
export const MIN_WORDS = 3;
/** Notes need a little more to say anything useful. */
export const MIN_WORDS_NOTES = 4;
/** Segments waiting for enrichment; beyond this the oldest is dropped. */
export const MAX_PENDING = 6;

/**
 * Words in a text, counted with Intl.Segmenter so that languages written without spaces count too.
 * @param {string} text @param {string} [lang]
 */
export function wordCount(text, lang) {
  const value = String(text ?? '');
  const count = (locale) => {
    let words = 0;
    for (const part of new Intl.Segmenter(locale, { granularity: 'word' }).segment(value)) if (part.isWordLike) words += 1;
    return words;
  };
  try {
    return count(lang && lang !== 'auto' && lang !== 'und' ? lang : undefined);
  } catch {
    try { return count(undefined); } catch { return value.trim().split(/\s+/).filter(Boolean).length; }
  }
}

/**
 * @typedef {Object} EnricherOptions
 * @property {{get: (path: string) => any}} store     settings (with the session's overrides)
 * @property {any} engines                            the engine registry
 * @property {any} [verify]                           l10n/verify.js, or null when it is not available
 * @property {() => Promise<any>} [loadNotes]         loads engines/notes.js (resolves null when it is not available)
 * @property {() => string} [uiLang]                  language the notes are written in
 * @property {(seg: Segment) => void} onUpdate        a segment gained something
 * @property {typeof fetch} [fetchImpl]
 */

/**
 * @param {EnricherOptions} options
 * @returns {{add: (seg: Segment, extra?: {context?: Array<{source: string, target: string}>}) => void, cancel: () => void, idle: () => Promise<void>, readonly pending: number}}
 */
export function createEnricher(options) {
  const { store, engines, onUpdate } = options;
  /** @type {Array<{seg: Segment, context: any[]}>} */
  let queue = [];
  let abort = new AbortController();
  /** @type {Promise<void>|null} */
  let running = null;
  /** @type {any} */
  let notesEngine = null;
  let notesTried = false;

  const wants = () => ({
    verify: store.get('features.verify') === true && Boolean(options.verify),
    notes: store.get('features.notes') === true && Boolean(options.loadNotes),
  });

  /** @param {Segment} seg */
  const eligible = (seg) => Boolean(seg?.source?.text && seg.target?.text)
    && seg.target.final && !seg.target.error && seg.target.engine !== 'none'
    && seg.source.lang && seg.source.lang !== 'auto' && seg.source.lang !== 'und'
    && seg.source.lang !== seg.target.lang;

  /** Translate the translation back and compare it with what was said. @param {Segment} seg @param {AbortSignal} signal */
  async function meaningCheck(seg, signal) {
    if (wordCount(seg.source.text, seg.source.lang) < MIN_WORDS) return;
    const engine = engines.resolveEngine('mt', store, { lang: seg.target.lang, tgt: seg.source.lang });
    if (!engine) return;
    const back = await engine.translate(seg.target.text, seg.target.lang, seg.source.lang, { signal });
    if (signal.aborted) return;
    const text = String(back?.text ?? '').trim();
    const result = options.verify.compare(seg.source.text, text, seg.source.lang);
    seg.verify = { back: text, score: result.score, level: result.level, flags: result.flags || [] };
    onUpdate(seg);
  }

  /** Which LLM writes the notes, or null when none may be used. */
  function notesProvider() {
    if (store.get('privacy.localOnly')) return null;
    const keys = store.get('keys') || {};
    if (keys.anthropic) return { provider: 'claude', apiKey: keys.anthropic, model: store.get('engines.claudeModel') || undefined };
    if (keys.gemini) return { provider: 'gemini', apiKey: keys.gemini, model: store.get('engines.geminiModel') || undefined };
    return null;
  }

  async function notesApi() {
    if (notesTried) return notesEngine;
    notesTried = true;
    let mod = null;
    try { mod = await options.loadNotes(); } catch { mod = null; }
    if (typeof mod?.createNotesEngine === 'function') notesEngine = mod.createNotesEngine();
    else if (typeof mod?.annotate === 'function') notesEngine = { annotate: mod.annotate, cancelAll() {} };
    if (!notesEngine) notesTried = false;      // the module may be there next time
    return notesEngine;
  }

  /** @param {Segment} seg @param {any[]} context @param {AbortSignal} signal */
  async function interpreterNotes(seg, context, signal) {
    if (wordCount(seg.source.text, seg.source.lang) < MIN_WORDS_NOTES) return;
    const who = notesProvider();
    if (!who) return;
    const api = await notesApi();
    if (!api || signal.aborted) return;
    const notes = await api.annotate({
      source: seg.source.text, target: seg.target.text, srcLang: seg.source.lang, tgtLang: seg.target.lang,
      uiLang: options.uiLang ? options.uiLang() : 'en', context,
    }, { ...who, fetchImpl: options.fetchImpl, signal });
    if (signal.aborted || !Array.isArray(notes) || !notes.length) return;
    seg.notes = notes;
    onUpdate(seg);
  }

  async function run() {
    while (queue.length) {
      const { seg, context } = queue.shift();
      const signal = abort.signal;
      const want = wants();
      // The two are independent: one failing (or being slow) must not cost the other.
      await Promise.all([
        want.verify ? meaningCheck(seg, signal).catch(() => {}) : null,
        want.notes ? interpreterNotes(seg, context, signal).catch(() => {}) : null,
      ]);
    }
  }

  return {
    /** Queue a finished segment. Returns at once. */
    add(seg, extra = {}) {
      const want = wants();
      if ((!want.verify && !want.notes) || !eligible(seg)) return;
      if (wordCount(seg.source.text, seg.source.lang) < MIN_WORDS) return;
      if (queue.length >= MAX_PENDING) queue.shift();
      queue.push({ seg, context: extra.context || [] });
      if (!running) {
        // A macrotask later, so the voice that was queued with this segment starts first.
        running = new Promise((resolve) => setTimeout(resolve, 0)).then(run).finally(() => { running = null; });
      }
    },
    /** Drop everything queued and abort what is in flight. Nothing is emitted afterwards. */
    cancel() {
      queue = [];
      abort.abort();
      abort = new AbortController();
      try { notesEngine?.cancelAll?.(); } catch { /* nothing in flight */ }
    },
    /** Resolves when nothing is queued or in flight (tests). */
    async idle() {
      while (running) await running;
    },
    get pending() { return queue.length + (running ? 1 : 0); },
  };
}
