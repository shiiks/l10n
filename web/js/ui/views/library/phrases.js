/** Library › Phrasebook: starred lines as cards — say them, practise them, copy them; add new ones by typing. */
import { h, mount } from '../../../core/dom.js';
import { t, i18n } from '../../../core/i18n.js';
import { store } from '../../../core/store.js';
import { debounce, copyText, uid, AppError } from '../../../core/util.js';
import { icon } from '../../icons.js';
import { fold, autonym, pairLabel, searchBox, emptyState, pagedList, createSpeaker, onTab } from './common.js';
import { DEMO_PHRASES, DEMO_PHRASE_SOURCE } from './seed.js';

/** @typedef {import('../library.js').TabContext} TabContext */
/** @typedef {{id: string, createdAt: number, source: {lang: string, text: string}, target: {lang: string, text: string, roman?: string}}} Phrase */

const LATIN_ONLY = /^[\p{Script=Latin}\p{P}\p{N}\p{Z}\p{S}]*$/u;

let query = '';
let pairFilter = '';
/** The practice screen: undefined = not tried yet, null = not in this build. */
/** @type {any} */
let practice;

/** Load the practice screen once; a build without it simply has no "Say it yourself" buttons. */
async function loadPractice() {
  if (practice !== undefined) return;
  try {
    const mod = await import('../../practice.js');
    practice = typeof mod?.openPractice === 'function' ? mod : null;
  } catch {
    practice = null;
  }
}

/** @param {Phrase} phrase */
const pairOf = (phrase) => `${phrase.source.lang}|${phrase.target.lang}`;

/** @param {any} value @returns {value is Phrase} */
const usable = (value) => Boolean(value?.id && value.source?.text && value.target?.text);

/**
 * @param {HTMLElement} panel
 * @param {TabContext} ctx
 */
export default async function renderPhrases(panel, ctx) {
  const { app, scope, db } = ctx;
  const [all, speaker] = await Promise.all([
    db.all('phrases', { index: 'createdAt', reverse: true }),
    createSpeaker(app, scope),
    loadPractice(),
  ]);
  /** @type {Phrase[]} */
  let phrases = all.filter(usable);
  /** @type {{dispose: () => void}|null} */
  let pager = null;
  scope.add(() => pager?.dispose());

  const search = searchBox({ label: t('library.phrases.search'), value: query, onInput: debounce((value) => { query = value; draw(); }, 140) });
  const addBtn = h('button.btn.btn-primary', { type: 'button', onclick: () => openAdd() }, [icon('plus', { class: 'icon-sm' }), t('library.phrases.add')]);
  const toolbar = h('div.library-toolbar', [search, addBtn]);
  const chips = h('div.library-filters', { role: 'group', 'aria-label': t('library.phrases.filter') });
  const status = h('p.small.muted.library-status', { role: 'status', 'aria-live': 'polite' });
  const grid = h('div.library-phrases');
  mount(panel, [toolbar, chips, status, grid]);

  function drawChips() {
    /** @type {Map<string, number>} */
    const pairs = new Map();
    for (const phrase of phrases) pairs.set(pairOf(phrase), (pairs.get(pairOf(phrase)) || 0) + 1);
    if (pairFilter && !pairs.has(pairFilter)) pairFilter = '';
    chips.hidden = pairs.size < 2;
    const chip = (value, label) => h('button.chip.chip-lg.library-filter', {
      type: 'button', 'aria-pressed': String(pairFilter === value),
      onclick: () => { pairFilter = value; draw(); },
    }, label);
    mount(chips, [
      chip('', t('library.phrases.filter.all')),
      ...[...pairs.keys()].map((pair) => { const [from, to] = pair.split('|'); return chip(pair, [pairLabel(app, from, to)]); }),
    ]);
  }

  /** @param {Phrase} phrase */
  function card(phrase) {
    const showRoman = phrase.target.roman && !LATIN_ONLY.test(phrase.target.text) && store.get('features.romanize') !== 'off';
    const speakBtn = speaker.can(phrase.target.lang)
      ? h('button.btn.btn-ghost.btn-icon', { type: 'button', 'aria-label': t('library.phrases.speak'), title: t('library.phrases.speak'), onclick: () => speaker.speak(phrase.target.text, phrase.target.lang, speakBtn) }, [icon('volume')])
      : null;
    const practiceBtn = !practice ? null : h('button.btn.btn-ghost.btn-icon.library-practice', {
      type: 'button', 'aria-label': t('library.phrases.practice'), title: t('library.phrases.practice'), onclick: () => openPractice(phrase),
    }, [icon('speech')]);
    return h('article.card.library-phrase', { dataset: { id: phrase.id } }, [
      h('div.library-phrase-pair.small.muted', [pairLabel(app, phrase.source.lang, phrase.target.lang)]),
      h('p.say', { lang: phrase.target.lang, dir: 'auto' }, phrase.target.text),
      showRoman ? h('p.bubble-roman', { dir: 'ltr', lang: `${phrase.target.lang}-Latn` }, phrase.target.roman) : null,
      h('p.library-phrase-src.text', { lang: phrase.source.lang, dir: 'auto' }, phrase.source.text),
      h('div.library-phrase-actions', [
        speakBtn,
        practiceBtn,
        h('button.btn.btn-ghost.btn-icon', {
          type: 'button', 'aria-label': t('common.copy'), title: t('common.copy'),
          onclick: async () => { if (await copyText(phrase.target.text)) app.toast.ok(t('common.copied')); },
        }, [icon('copy')]),
        h('span.grow'),
        h('button.btn.btn-ghost.btn-icon.library-quiet', { type: 'button', 'aria-label': t('common.remove'), title: t('common.remove'), onclick: () => remove(phrase) }, [icon('trash')]),
      ]),
    ]);
  }

  function draw() {
    pager?.dispose();
    drawChips();
    toolbar.classList.toggle('library-toolbar-solo', !phrases.length);
    search.hidden = !phrases.length;
    if (!phrases.length) {
      status.textContent = '';
      mount(grid, [emptyState({
        icon: 'star',
        title: t('library.phrases.empty.title'),
        body: t('library.phrases.empty.body'),
        actions: [
          h('button.btn.btn-primary', { type: 'button', onclick: () => openAdd() }, [icon('plus', { class: 'icon-sm' }), t('library.phrases.add')]),
          h('a.btn.btn-outline', { href: '#/converse' }, [icon('converse', { class: 'icon-sm' }), t('library.history.empty.action')]),
        ],
      })]);
      grid.classList.add('library-phrases-empty');
      return;
    }
    grid.classList.remove('library-phrases-empty');
    const needle = fold(app, query.trim());
    const shown = phrases.filter((phrase) => (!pairFilter || pairOf(phrase) === pairFilter)
      && (!needle || fold(app, phrase.source.text).includes(needle) || fold(app, phrase.target.text).includes(needle) || fold(app, phrase.target.roman || '').includes(needle)));
    status.textContent = needle || pairFilter ? t('library.phrases.matches', { count: shown.length }) : t('library.phrases.count', { count: phrases.length });
    if (!shown.length) {
      grid.classList.add('library-phrases-empty');
      mount(grid, [emptyState({
        icon: 'search', small: true,
        title: t('library.search.none.title'),
        body: query.trim() ? t('library.search.none.body', { query: query.trim() }) : t('library.phrases.none.pair'),
        actions: [h('button.btn.btn-outline', { type: 'button', onclick: () => {
          query = ''; pairFilter = '';
          const input = /** @type {HTMLInputElement|null} */ (search.querySelector('input'));
          if (input) input.value = '';
          draw();
        } }, t('library.search.clear'))],
      })]);
      return;
    }
    mount(grid, []);
    pager = pagedList(grid, shown, card, { size: 30 });
  }

  /** @param {Phrase} phrase */
  async function remove(phrase) {
    const ok = await app.confirm({
      title: t('library.phrases.remove.title'), message: t('library.phrases.remove.message'),
      confirm: t('common.remove'), danger: true,
    });
    if (!ok) return;
    try {
      await db.delete('phrases', phrase.id);
      phrases = phrases.filter((other) => other.id !== phrase.id);
      draw();
      app.toast.ok(t('library.phrases.removed'), {
        action: {
          label: t('library.undo'),
          run: async () => {
            try {
              await db.put('phrases', phrase);
              if (onTab(app, 'phrases')) ctx.reload();
            } catch (err) { app.toast.bad(app.errorText(err)); }
          },
        },
      });
    } catch (err) {
      app.toast.bad(app.errorText(err));
    }
  }

  /** @param {Phrase} phrase */
  async function openPractice(phrase) {
    await loadPractice();
    if (!practice) {
      for (const button of panel.querySelectorAll('.library-practice')) button.remove();
      app.toast(t('library.phrases.practice.unavailable'));
      return;
    }
    practice.openPractice(app, { text: phrase.target.text, lang: phrase.target.lang, roman: phrase.target.roman });
  }

  // ---- add a phrase: type it, it is translated like on the Text screen, and kept ---------------------
  function openAdd() {
    let from = store.get('langs.a') || 'en';
    let to = store.get('langs.b') || 'hi';
    let busy = false;
    /** @type {any} */
    let session = null;

    const input = /** @type {HTMLTextAreaElement} */ (h('textarea.textarea.library-add-input', {
      id: 'library-add-text', rows: 3, dir: 'auto', maxLength: 600, placeholder: t('library.phrases.add.placeholder'),
      value: app.demo ? DEMO_PHRASE_SOURCE : '',
      oninput: () => { problem.hidden = true; sync(); },
      onkeydown: (/** @type {KeyboardEvent} */ ev) => { if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) { ev.preventDefault(); submit(); } },
    }));
    const langRow = h('div.library-add-langs');
    const problem = h('div.banner.banner-bad', { role: 'alert', hidden: true });
    const saveBtn = /** @type {HTMLButtonElement} */ (h('button.btn.btn-primary', { type: 'button', onclick: submit }));
    const body = h('div.stack', [
      langRow,
      h('div.field', [h('label.label', { for: 'library-add-text' }, t('library.phrases.add.label')), input]),
      h('p.hint', t(app.demo ? 'library.phrases.add.demo' : 'library.phrases.add.hint')),
      problem,
    ]);
    const sheet = app.openSheet({
      title: t('library.phrases.add'), body,
      foot: [h('button.btn.btn-ghost', { type: 'button', onclick: () => sheet.close() }, t('common.cancel')), saveBtn],
      onClose: () => { busy = false; try { session?.stop?.(); } catch { /* already stopped */ } },
    });

    /** @param {'from'|'to'} which */
    const langButton = (which) => h('button.btn.btn-outline.library-add-lang', {
      type: 'button', disabled: busy,
      'aria-label': t(which === 'from' ? 'library.phrases.add.from' : 'library.phrases.add.to', { lang: i18n.langName(which === 'from' ? from : to) }),
      onclick: async () => {
        const picked = await app.pickLanguage(/** @type {any} */ ({ value: which === 'from' ? from : to, side: which === 'from' ? 'a' : 'b', exclude: [which === 'from' ? to : from] }));
        if (!picked) return;
        if (which === 'from') from = picked; else to = picked;
        sync();
      },
    }, [h('span', { lang: which === 'from' ? from : to }, autonym(app, which === 'from' ? from : to)), icon('chevron-down', { class: 'icon-sm' })]);

    function sync() {
      input.lang = from;
      input.disabled = busy;
      mount(langRow, [langButton('from'), icon('arrow-right', { class: 'icon-sm flip-rtl' }), langButton('to')]);
      saveBtn.disabled = busy || !input.value.trim();
      mount(saveBtn, busy ? [h('span.spinner'), t('library.phrases.add.working')] : [icon('languages', { class: 'icon-sm' }), t('library.phrases.add.save')]);
    }

    /** @param {any} err */
    function fail(err) {
      const needsKey = err?.code === 'key-missing';
      mount(problem, [
        icon('alert'),
        h('div.grow', [
          h('div', app.errorText(err) || t('library.phrases.add.failed')),
          navigator.onLine === false ? h('div.small', t('library.phrases.add.offline')) : null,
        ]),
        needsKey ? h('a.btn.btn-sm.btn-outline', { href: '#/settings/engines', onclick: () => sheet.close() }, t('common.openSettings')) : null,
      ]);
      problem.hidden = false;
    }

    async function submit() {
      const text = input.value.normalize('NFC').trim();
      if (!text || busy) return;
      busy = true;
      problem.hidden = true;
      sync();
      try {
        const target = await translate(text);
        if (!busy) return;   // the sheet was closed meanwhile
        /** @type {Phrase} */
        const phrase = { id: uid('p'), createdAt: Date.now(), source: { lang: from, text }, target };
        await db.put('phrases', phrase);
        phrases = [phrase, ...phrases];
        query = '';
        pairFilter = '';
        const box = /** @type {HTMLInputElement|null} */ (search.querySelector('input'));
        if (box) box.value = '';
        busy = false;
        sheet.close();
        draw();
        app.toast.ok(t('library.phrases.added'));
      } catch (err) {
        if (!busy) return;
        busy = false;
        sync();
        fail(err);
        saveBtn.focus();
      }
    }

    /** @param {string} text @returns {Promise<Phrase['target']>} */
    async function translate(text) {
      /** @type {any} */
      let failure = null;
      session = await app.createSession(/** @type {any} */ ({
        kind: 'text', a: { lang: from }, b: { lang: to }, input: { type: 'none' }, mode: 'chunked', turn: 'manual',
      }));
      const off = session.on('error', (/** @type {any} */ problemEvent) => { failure = problemEvent; });
      try {
        const seg = await session.pushText(text, 'a');
        if (app.demo && fold(app, text) === fold(app, DEMO_PHRASE_SOURCE) && DEMO_PHRASES[to]) {
          return { lang: to, text: DEMO_PHRASES[to].text, roman: DEMO_PHRASES[to].roman };
        }
        const out = seg?.target;
        if (!out?.text || out.error) {
          throw failure?.code ? new AppError(failure.code, failure.message || '', failure.data) : new AppError('generic', 'no translation');
        }
        return { lang: app.demo ? to : (out.lang || to), text: out.text, roman: out.roman || '' };
      } finally {
        off?.();
        try { await session.stop?.(); } catch { /* nothing left to stop */ }
        session = null;
      }
    }

    sync();
    requestAnimationFrame(() => { input.focus(); input.select(); });
  }

  draw();
}
