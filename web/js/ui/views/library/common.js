/** Pieces the four Library tabs share: language labels, search folding, list states, paged lists, file picking. */
import { h, mount } from '../../../core/dom.js';
import { t, i18n } from '../../../core/i18n.js';
import { store } from '../../../core/store.js';
import { icon } from '../../icons.js';

/** @typedef {typeof import('../../../app.js').app} App */

const MARKS = /\p{M}+/gu;
const LATIN_LIKE = /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}]/u;

/**
 * Text as a search compares it: no case, no accents on Latin/Greek/Cyrillic letters, single spaces.
 * Vowel signs of Indic and Arabic scripts are letters' meaning, not decoration, so they stay.
 * @param {App} app @param {unknown} text
 */
export function fold(app, text) {
  const value = String(text ?? '');
  if (!value) return '';
  try {
    if (typeof app.langs?.foldForSearch === 'function' && !/[^\u0000-\u024F]/u.test(value)) return app.langs.foldForSearch(value);
  } catch { /* fall through to the local fold */ }
  let out = '';
  for (const word of value.normalize('NFKC').split(/\s+/u)) {
    if (!word) continue;
    const bare = LATIN_LIKE.test(word) ? word.normalize('NFKD').replace(MARKS, '') : word;
    out += `${out ? ' ' : ''}${bare.toLocaleLowerCase('und')}`;
  }
  return out.normalize('NFC');
}

/** A language's name in its own script. @param {App} app @param {string} code */
export function autonym(app, code) {
  if (!code || code === 'auto') return t('library.lang.any');
  try {
    const lang = app.langs?.getLang(code) || app.langs?.resolveLang?.(code);
    if (lang?.autonym) return lang.autonym;
  } catch { /* registry not there: the UI-language name will do */ }
  return i18n.langName(code);
}

/** @param {App} app @param {string} code */
export function langSpan(app, code) {
  const known = code && code !== 'auto';
  return h('span.library-lang', known ? { lang: code, dir: 'auto' } : {}, autonym(app, code));
}

/**
 * "English → हिन्दी" for the eye, a whole sentence for screen readers.
 * @param {App} app @param {string} from @param {string} to @param {{both?: boolean}} [opts]  both: a two-way conversation
 */
export function pairLabel(app, from, to, opts = {}) {
  const spoken = t(opts.both ? 'library.pair.twoWay' : 'library.pair.oneWay', { from: i18n.langName(from), to: i18n.langName(to) });
  return h('span.library-pair', [
    h('span.sr-only', spoken),
    h('span.library-pair-text', { 'aria-hidden': 'true' }, [
      langSpan(app, from),
      icon(opts.both ? 'swap' : 'arrow-right', { class: 'icon-sm flip-rtl' }),
      langSpan(app, to),
    ]),
  ]);
}

/**
 * @param {{label: string, value?: string, onInput: (value: string) => void, id?: string}} opts
 * @returns {HTMLElement}
 */
export function searchBox(opts) {
  const input = /** @type {HTMLInputElement} */ (h('input.input', {
    type: 'search', value: opts.value || '', placeholder: opts.label, 'aria-label': opts.label,
    autocomplete: 'off', spellcheck: false, enterkeyhint: 'search', dir: 'auto',
    oninput: () => opts.onInput(input.value),
  }));
  if (opts.id) input.id = opts.id;
  return h('div.input-group.library-search', [icon('search'), input]);
}

/** Placeholder rows while the database answers. @param {number} [count] */
export function skeletonRows(count = 4) {
  return h('div.library-skeleton', { 'aria-busy': 'true', 'aria-label': t('common.loading') },
    Array.from({ length: count }, () => h('div.library-skeleton-row', [
      h('span.skeleton.library-skeleton-mark', '…'),
      h('div.grow', [h('span.skeleton.library-skeleton-line', '…'), h('span.skeleton.library-skeleton-line.short', '…')]),
    ])));
}

/**
 * @param {{icon: string, title: string, body?: string, actions?: any, small?: boolean}} opts
 */
export function emptyState(opts) {
  return h('div.empty', { class: opts.small ? 'library-empty-small' : '' }, [
    h('div.empty-art', [icon(opts.icon)]),
    h('div.empty-title', opts.title),
    opts.body ? h('p', opts.body) : null,
    opts.actions ? h('div.cluster.library-empty-actions', opts.actions) : null,
  ]);
}

/**
 * The database could not be read: say so and offer to try again.
 * @param {App} app @param {any} err @param {() => void} retry
 */
export function errorState(app, err, retry) {
  console.warn('[library] storage failed', err);
  const detail = err?.code === 'unavailable' || err?.name === 'DbError' ? t('library.error.storage') : app.errorText(err);
  return h('div.empty', { role: 'alert' }, [
    h('div.empty-art', [icon('alert')]),
    h('div.empty-title', t('library.error.title')),
    h('p', detail || t('library.error.storage')),
    h('button.btn.btn-primary', { type: 'button', onclick: retry }, [icon('refresh', { class: 'icon-sm' }), t('common.retry')]),
  ]);
}

/**
 * Render a long list a screenful at a time. More rows are added when the end scrolls into view, or with
 * the button (keyboard, no IntersectionObserver).
 * @template T
 * @param {HTMLElement} list
 * @param {T[]} items
 * @param {(item: T, index: number) => Node|null} render
 * @param {{size?: number, scope?: import('../../../core/dom.js').Scope}} [opts]
 * @returns {{dispose: () => void, rendered: () => number}}
 */
export function pagedList(list, items, render, opts = {}) {
  const size = opts.size || 40;
  let shown = 0;
  /** @type {IntersectionObserver|null} */
  let observer = null;
  const more = h('button.btn.btn-outline.library-more', { type: 'button', onclick: () => next(true) }, t('library.list.more'));
  const foot = h('div.library-more-wrap', [more]);

  /** @param {boolean} [byHand] */
  function next(byHand) {
    const until = Math.min(items.length, shown + size);
    const nodes = document.createDocumentFragment();
    /** @type {HTMLElement|null} */
    let first = null;
    for (; shown < until; shown += 1) {
      const node = render(items[shown], shown);
      if (!node) continue;
      if (!first && node instanceof HTMLElement) first = node;
      nodes.appendChild(node);
    }
    list.insertBefore(nodes, foot.parentNode === list ? foot : null);
    if (shown >= items.length) {
      observer?.disconnect();
      foot.remove();
    } else if (foot.parentNode !== list) {
      list.appendChild(foot);
      observer?.observe(foot);
    }
    if (byHand && first) {
      const target = first.matches('button, a[href]') ? first : first.querySelector('button, a[href]');
      /** @type {HTMLElement|null} */ (target)?.focus();
    }
  }

  if (typeof IntersectionObserver === 'function') {
    observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) next();
    }, { rootMargin: '600px 0px' });
  }
  next();
  const dispose = () => { observer?.disconnect(); observer = null; };
  opts.scope?.add(dispose);
  return { dispose, rendered: () => shown };
}

/**
 * A feature's master switch, bound to a store path, in a row that explains what it does.
 * @param {{path: string, title: string, on: string, off: string, scope: import('../../../core/dom.js').Scope, onChange?: (value: boolean) => void}} opts
 */
export function featureSwitch(opts) {
  const input = /** @type {HTMLInputElement} */ (h('input.switch', { type: 'checkbox', role: 'switch' }));
  const state = h('span.row-sub');
  const sync = () => {
    const value = store.get(opts.path) !== false;
    input.checked = value;
    state.textContent = value ? opts.on : opts.off;
  };
  input.addEventListener('change', () => {
    store.set(opts.path, input.checked);
    sync();
    opts.onChange?.(input.checked);
  });
  opts.scope.add(store.subscribe(opts.path, sync));
  sync();
  return h('label.library-switch', [h('span.row-main', [h('span.row-title', opts.title), state]), input]);
}

/**
 * A button that opens the file chooser. The input stays in the DOM (visually hidden) so tests and
 * assistive technology can reach it.
 * @param {{label: string, accept: string, icon?: string, class?: string, onFile: (file: File) => void}} opts
 */
export function fileButton(opts) {
  const input = /** @type {HTMLInputElement} */ (h('input.sr-only', {
    type: 'file', accept: opts.accept, tabindex: '-1', 'aria-hidden': 'true',
    onchange: () => {
      const file = input.files?.[0];
      input.value = '';
      if (file) opts.onFile(file);
    },
  }));
  const button = h(`button.btn.${opts.class || 'btn-outline'}`, { type: 'button', onclick: () => input.click() }, [
    icon(opts.icon || 'upload', { class: 'icon-sm' }), opts.label,
  ]);
  return h('span.library-file', [button, input]);
}

/** Tell running sessions that the glossary changed (pipeline/session.js re-reads it on this path). */
export function glossaryChanged() {
  store.set('rt.glossary', Date.now());
}

/** @param {HTMLElement} parent @param {any} children */
export function swap(parent, children) {
  mount(parent, children);
  return parent;
}

/**
 * A line of small facts ("5 lines · 3 min"), each its own element so nothing is glued into a sentence;
 * the separators are drawn by the stylesheet and never start a wrapped line.
 * @param {Array<string|Node|null|undefined|false>} items
 */
export function factLine(items) {
  return h('span.library-facts', [h('span.library-facts-in', items.filter(Boolean).map((item) => h('span', [item])))]);
}

/** `en|hi` → ['en', 'hi'] @param {string} pair @returns {[string, string]} */
export function splitPair(pair) {
  const [from = '', to = ''] = String(pair || '').split('|');
  return [from, to];
}

/**
 * Speak a saved line with the text-to-speech engine in use. `can(lang)` is false when no engine can
 * speak that language here — callers then leave the button out.
 * @param {App} app @param {import('../../../core/dom.js').Scope} scope
 * @returns {Promise<{can: (lang: string) => boolean, speak: (text: string, lang: string, button?: HTMLElement) => Promise<void>}>}
 */
export async function createSpeaker(app, scope) {
  /** @type {any} */
  let engines = null;
  try { engines = await app.engines(); } catch { /* no engines: no Speak buttons */ }
  /** @param {string} lang */
  const find = (lang) => {
    try { return engines?.resolveEngine?.('tts', store, { lang }) || null; } catch { return null; }
  };
  /** @type {any} */
  let active = null;
  /** @type {HTMLElement|null} */
  let busy = null;
  const quiet = () => {
    try { active?.cancel?.(); } catch { /* already silent */ }
    busy?.removeAttribute('aria-busy');
    active = null;
    busy = null;
  };
  scope.add(quiet);
  return {
    can: (lang) => Boolean(find(lang)),
    async speak(text, lang, button) {
      const engine = find(lang);
      if (!engine) { app.toast(t('library.speak.unavailable')); return; }
      quiet();
      active = engine;
      busy = button || null;
      busy?.setAttribute('aria-busy', 'true');
      try {
        await engine.speak(text, lang, { rate: store.get('audio.rate') || 1, voice: store.get('audio.voices')?.[lang] });
      } catch (err) {
        const code = /** @type {any} */ (err)?.code || /** @type {any} */ (err)?.name;
        if (code !== 'aborted' && code !== 'AbortError' && code !== 'cancelled' && code !== 'interrupted') app.toast.bad(app.errorText(err));
      } finally {
        if (active === engine) { busy?.removeAttribute('aria-busy'); active = null; busy = null; }
      }
    },
  };
}

/**
 * Put a line into the phrasebook or take it out (the same record converse.js writes when a line is starred).
 * @param {import('../../../core/db.js').Db} db @param {import('../../../types.js').Segment} seg @param {boolean} on
 */
export async function setStarred(db, seg, on) {
  if (on) {
    await db.put('phrases', {
      id: seg.id, createdAt: Date.now(),
      source: { lang: seg.source.lang, text: seg.source.text },
      target: { lang: seg.target.lang, text: seg.target.text, roman: seg.target.roman || '' },
    });
  } else {
    await db.delete('phrases', seg.id);
  }
}

/** Is the Library still the screen in front of the user (for Undo actions that outlive a view)? @param {App} app @param {string} tab */
export function onTab(app, tab) {
  const route = app.router.route;
  return route?.name === 'library' && (route.params[0] || 'history') === tab;
}
