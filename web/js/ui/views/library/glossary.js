/** Library › Glossary: the terminology every translation obeys — list, editor, CSV in and out, and a box to try it. */
import { h, mount } from '../../../core/dom.js';
import { t, i18n } from '../../../core/i18n.js';
import { store } from '../../../core/store.js';
import { debounce, uid, downloadFile, stamp, escapeRegExp } from '../../../core/util.js';
import { icon } from '../../icons.js';
import { fold, langSpan, pairLabel, searchBox, emptyState, pagedList, featureSwitch, fileButton, glossaryChanged, onTab } from './common.js';
import { DEMO_TRY_SENTENCE } from './seed.js';

/** @typedef {import('../library.js').TabContext} TabContext */
/** @typedef {import('../../../l10n/glossary.js').Term} Term */

const MAX_IMPORT_BYTES = 5 * 1024 * 1024;

let query = '';
/** What was last typed into "Try it" (kept while the app runs). */
/** @type {string|null} */
let trySentence = null;

/** @param {any} value @returns {value is Term} */
const usable = (value) => Boolean(value?.id && typeof value.source === 'string' && value.source.trim());

/**
 * @param {HTMLElement} panel
 * @param {TabContext} ctx
 */
export default async function renderGlossary(panel, ctx) {
  const { app, scope, db } = ctx;
  const glossary = await import('../../../l10n/glossary.js');
  /** @type {Term[]} */
  let terms = (await db.all('terms')).filter(usable);
  /** @type {{dispose: () => void}|null} */
  let pager = null;
  scope.add(() => pager?.dispose());
  const collator = new Intl.Collator(i18n.locale.startsWith('en-X') || i18n.locale.startsWith('ar-X') ? 'en' : i18n.locale, { sensitivity: 'base', numeric: true });
  const sortTerms = () => terms.sort((x, y) => collator.compare(x.source, y.source));
  sortTerms();

  /** The same term for the same languages? @param {Term} x @param {{source: string, srcLang?: string, tgtLang?: string}} y */
  const same = (x, y) => fold(app, x.source) === fold(app, y.source) && (x.srcLang || '') === (y.srcLang || '') && (x.tgtLang || '') === (y.tgtLang || '');

  // ---- what it is, and its switch ----------------------------------------------------------------
  const hero = h('div.card.card-tint.library-hero', [
    h('div.library-hero-text', [
      h('h2.h-section', t('library.glossary.title')),
      h('p.muted', t('library.glossary.lead')),
    ]),
    featureSwitch({
      path: 'features.glossary', scope,
      title: t('library.glossary.switch'), on: t('library.glossary.switch.on'), off: t('library.glossary.switch.off'),
      onChange: () => { glossaryChanged(); drawOff(); },
    }),
  ]);

  // ---- try it ------------------------------------------------------------------------------------
  const tryInput = /** @type {HTMLInputElement} */ (h('input.input', {
    id: 'library-try', type: 'text', dir: 'auto', autocomplete: 'off', placeholder: t('library.glossary.try.placeholder'),
    value: trySentence ?? (app.demo ? DEMO_TRY_SENTENCE : ''),
    oninput: () => { trySentence = tryInput.value; drawTry(); },
  }));
  const tryOut = h('div.library-try-out', { 'aria-live': 'polite' });
  const tryCard = h('section.card.library-try', [
    h('div.field', [
      h('label.label', { for: 'library-try' }, [icon('flask', { class: 'icon-sm' }), t('library.glossary.try.label')]),
      tryInput,
    ]),
    tryOut,
  ]);

  function drawTry() {
    const sentence = tryInput.value;
    if (!sentence.trim()) {
      mount(tryOut, [h('p.hint', t('library.glossary.try.hint'))]);
      return;
    }
    let result = { text: sentence, slots: /** @type {import('../../../l10n/glossary.js').Slot[]} */ ([]) };
    try { result = glossary.protect(sentence, terms); } catch (err) { console.warn('[library] glossary check failed', err); }
    const { text, slots } = result;
    if (!slots.length) {
      mount(tryOut, [h('p.hint', t('library.glossary.try.none'))]);
      return;
    }
    const bySlot = new Map(slots.map((slot) => [slot.placeholder, slot]));
    const finder = new RegExp(slots.map((slot) => escapeRegExp(slot.placeholder)).sort((x, y) => y.length - x.length).join('|'), 'g');
    /** @type {Array<string|HTMLElement>} */
    const parts = [];
    let last = 0;
    let found = 0;
    for (const match of text.matchAll(finder)) {
      const slot = bySlot.get(match[0]);
      if (!slot) continue;
      if (match.index > last) parts.push(text.slice(last, match.index));
      parts.push(h('mark.term', slot.found));
      found += 1;
      last = match.index + match[0].length;
    }
    if (last < text.length) parts.push(text.slice(last));
    mount(tryOut, [
      h('p.library-try-sentence.text', { dir: 'auto' }, parts),
      h('p.small.strong.library-try-count', t('library.glossary.try.count', { count: found })),
      h('ul.library-try-hits', slots.map((slot) => h('li', [
        h('span.strong', { dir: 'auto' }, slot.found),
        icon('arrow-right', { class: 'icon-sm flip-rtl' }),
        slot.term.target == null
          ? h('span.chip.chip-a', [icon('lock'), t('library.glossary.keep')])
          : h('span.library-term-target', { dir: 'auto', lang: slot.term.tgtLang || null }, slot.term.target),
      ]))),
    ]);
  }

  // ---- the list ----------------------------------------------------------------------------------
  const search = searchBox({ label: t('library.glossary.search'), value: query, onInput: debounce((value) => { query = value; drawList(); }, 120) });
  const addBtn = h('button.btn.btn-primary', { type: 'button', onclick: () => openEditor(null) }, [icon('plus', { class: 'icon-sm' }), t('library.glossary.add')]);
  const importBtn = fileButton({ label: t('library.glossary.import'), accept: '.csv,.tsv,.txt,text/csv,text/tab-separated-values,text/plain', icon: 'upload', class: 'btn-ghost', onFile: importFile });
  const exportBtn = h('button.btn.btn-ghost', { type: 'button', onclick: exportCsv }, [icon('download', { class: 'icon-sm' }), t('library.glossary.export')]);
  const toolbar = h('div.library-toolbar', [search, addBtn]);
  const count = h('h3.h-label', { role: 'status' });
  const listHead = h('div.section-head.library-list-head', [count, h('div.cluster.library-io', [importBtn, exportBtn])]);
  const list = h('div.library-terms');
  const body = h('div.library-glossary-body', [tryCard, toolbar, listHead, list]);
  mount(panel, [hero, body]);

  function drawOff() {
    body.classList.toggle('library-off', store.get('features.glossary') === false);
  }

  /** @param {Term} term */
  function scopeLabel(term) {
    if (term.srcLang && term.tgtLang) return pairLabel(app, term.srcLang, term.tgtLang);
    if (term.srcLang) return h('span', t('library.glossary.scope.from', { lang: i18n.langName(term.srcLang) }));
    if (term.tgtLang) return h('span', t('library.glossary.scope.into', { lang: i18n.langName(term.tgtLang) }));
    return h('span', t('library.glossary.scope.any'));
  }

  /** @param {Term} term */
  function row(term) {
    const keep = term.target == null || term.target === '';
    return h('div.row.library-term', { dataset: { id: term.id } }, [
      h('button.library-term-main', { type: 'button', 'aria-label': t('library.glossary.edit.named', { term: term.source }), onclick: () => openEditor(term) }, [
        h('span.library-term-pair', [
          h('span.library-term-source', { dir: 'auto', lang: term.srcLang || null }, term.source),
          icon('arrow-right', { class: 'icon-sm flip-rtl library-term-arrow' }),
          keep
            ? h('span.chip.chip-a', [icon('lock'), t('library.glossary.keep')])
            : h('span.library-term-target', { dir: 'auto', lang: term.tgtLang || null }, term.target),
        ]),
        h('span.library-facts', [
          h('span', [scopeLabel(term)]),
          term.caseSensitive ? h('span', t('library.glossary.case.on')) : null,
          term.note ? h('span.library-term-note', { dir: 'auto' }, term.note) : null,
        ]),
      ]),
      h('button.btn.btn-icon.library-danger', { type: 'button', 'aria-label': t('library.glossary.delete.named', { term: term.source }), title: t('common.delete'), onclick: () => remove(term) }, [icon('trash')]),
    ]);
  }

  function drawList() {
    pager?.dispose();
    drawOff();
    const has = terms.length > 0;
    toolbar.hidden = !has;
    listHead.hidden = !has;
    tryCard.hidden = !has;
    exportBtn.hidden = !has;
    if (!has) {
      const starter = (key) => {
        const source = t(`library.glossary.starter.${key}`);
        return h('button.chip.chip-lg.library-starter', { type: 'button', onclick: () => addStarter(source) }, [icon('plus'), h('span', { dir: 'auto' }, source)]);
      };
      mount(list, [
        emptyState({
          icon: 'tag',
          title: t('library.glossary.empty.title'),
          body: t('library.glossary.empty.body'),
          actions: [
            h('button.btn.btn-primary', { type: 'button', onclick: () => openEditor(null) }, [icon('plus', { class: 'icon-sm' }), t('library.glossary.add')]),
            fileButton({ label: t('library.glossary.import'), accept: '.csv,.tsv,.txt,text/csv,text/plain', icon: 'upload', onFile: importFile }),
          ],
        }),
        h('div.library-starters', [
          h('p.small.muted', t('library.glossary.starter.lead')),
          h('div.cluster', [starter('brand'), starter('product'), starter('place')]),
        ]),
      ]);
      return;
    }
    const needle = fold(app, query.trim());
    const shown = needle
      ? terms.filter((term) => fold(app, term.source).includes(needle) || fold(app, term.target || '').includes(needle) || fold(app, term.note || '').includes(needle))
      : terms;
    count.textContent = needle ? t('library.glossary.matches', { count: shown.length }) : t('common.count.terms', { count: terms.length });
    if (!shown.length) {
      mount(list, [emptyState({
        icon: 'search', small: true,
        title: t('library.search.none.title'), body: t('library.search.none.body', { query: query.trim() }),
        actions: [h('button.btn.btn-outline', { type: 'button', onclick: () => {
          query = '';
          const input = /** @type {HTMLInputElement|null} */ (search.querySelector('input'));
          if (input) { input.value = ''; input.focus(); }
          drawList();
        } }, t('library.search.clear'))],
      })]);
      return;
    }
    const card = h('div.card.list.library-termlist');
    mount(list, [card]);
    pager = pagedList(card, shown, row, { size: 50 });
  }

  function changed() {
    sortTerms();
    glossaryChanged();
    drawList();
    drawTry();
  }

  /** Put terms back as they were before a change. @param {Term[]} before */
  async function restore(before) {
    try {
      await db.clear('terms');
      await db.putMany('terms', before);
      glossaryChanged();
      if (onTab(app, 'glossary')) ctx.reload();
    } catch (err) { app.toast.bad(app.errorText(err)); }
  }

  /** @param {string} source */
  async function addStarter(source) {
    const before = [...terms];
    const clean = source.normalize('NFC').trim();
    if (!clean || terms.some((term) => same(term, { source: clean }))) return;
    /** @type {Term} */
    const term = { id: uid('t'), source: clean, target: null, caseSensitive: true };
    try {
      await db.put('terms', term);
      terms.push(term);
      changed();
      app.toast.ok(t('library.glossary.saved'), { action: { label: t('library.undo'), run: () => restore(before) } });
    } catch (err) { app.toast.bad(app.errorText(err)); }
  }

  /** @param {Term} term */
  async function remove(term) {
    const ok = await app.confirm({
      title: t('library.glossary.delete.title'), message: t('library.glossary.delete.message', { term: term.source }),
      confirm: t('common.delete'), danger: true,
    });
    if (!ok) return false;
    const before = [...terms];
    try {
      await db.delete('terms', term.id);
      terms = terms.filter((other) => other.id !== term.id);
      changed();
      app.toast.ok(t('library.glossary.deleted'), { action: { label: t('library.undo'), run: () => restore(before) } });
      return true;
    } catch (err) {
      app.toast.bad(app.errorText(err));
      return false;
    }
  }

  // ---- add / edit --------------------------------------------------------------------------------
  /** @param {Term|null} term */
  function openEditor(term) {
    let keep = term ? term.target == null || term.target === '' : false;
    const field = (id, label, control, hint) => h('div.field', [h('label.label', { for: id }, label), control, hint ? h('p.hint', hint) : null]);
    const source = /** @type {HTMLInputElement} */ (h('input.input', { id: 'library-term-source', type: 'text', dir: 'auto', autocomplete: 'off', maxLength: 200, value: term?.source || '', oninput: () => validate(false) }));
    const target = /** @type {HTMLInputElement} */ (h('input.input', { id: 'library-term-target', type: 'text', dir: 'auto', autocomplete: 'off', maxLength: 200, value: term?.target || '', oninput: () => validate(false) }));
    const note = /** @type {HTMLInputElement} */ (h('input.input', { id: 'library-term-note', type: 'text', dir: 'auto', autocomplete: 'off', maxLength: 200, value: term?.note || '' }));
    const caseBox = /** @type {HTMLInputElement} */ (h('input.switch', { type: 'checkbox', role: 'switch', checked: Boolean(term?.caseSensitive) }));

    const names = [...(app.langs?.LANGUAGES || [])].map((lang) => ({ code: lang.code, name: i18n.langName(lang.code) }))
      .sort((x, y) => collator.compare(x.name, y.name));
    /** @param {string} id @param {string|undefined} value */
    const langSelect = (id, value) => {
      const known = !value || names.some((lang) => lang.code === value);
      return /** @type {HTMLSelectElement} */ (h('select.select', { id, onchange: () => validate(false) }, [
        h('option', { value: '', selected: !value }, t('library.lang.any')),
        known ? null : h('option', { value, selected: true }, i18n.langName(/** @type {string} */ (value))),
        ...names.map((lang) => h('option', { value: lang.code, selected: lang.code === value }, lang.name)),
      ]));
    };
    const srcLang = langSelect('library-term-src', term?.srcLang);
    const tgtLang = langSelect('library-term-tgt', term?.tgtLang);

    const modeButton = (value, label, iconName) => h('button', { type: 'button', 'aria-pressed': 'false', dataset: { keep: String(value) }, onclick: () => { keep = value; syncMode(); validate(false); if (!keep) target.focus(); } }, [icon(iconName, { class: 'icon-sm' }), label]);
    const mode = h('div.seg.seg-block', { role: 'group', 'aria-label': t('library.glossary.field.mode') }, [
      modeButton(false, t('library.glossary.mode.translate'), 'languages'),
      modeButton(true, t('library.glossary.mode.keep'), 'lock'),
    ]);
    const targetField = field('library-term-target', t('library.glossary.field.target'), target, null);
    const keepHint = h('p.hint', t('library.glossary.mode.keepHint'));
    const problem = h('p.library-problem', { role: 'alert', hidden: true });
    const saveBtn = /** @type {HTMLButtonElement} */ (h('button.btn.btn-primary', { type: 'submit' }, [icon('check', { class: 'icon-sm' }), t('common.save')]));

    const form = h('form.stack.library-term-form', { novalidate: true, onsubmit: (/** @type {Event} */ ev) => { ev.preventDefault(); save(); } }, [
      field('library-term-source', t('library.glossary.field.source'), source, t('library.glossary.field.source.hint')),
      h('div.field', [h('span.label', t('library.glossary.field.mode')), mode]),
      targetField,
      keepHint,
      h('div.grid-2.library-term-langs', [
        field('library-term-src', t('library.glossary.field.from'), srcLang, null),
        field('library-term-tgt', t('library.glossary.field.into'), tgtLang, null),
      ]),
      h('label.library-switch', [h('span.row-main', [h('span.row-title', t('library.glossary.field.case')), h('span.row-sub', t('library.glossary.field.case.hint'))]), caseBox]),
      field('library-term-note', t('library.glossary.field.note'), note, null),
      problem,
      h('button.sr-only', { type: 'submit', tabindex: '-1', 'aria-hidden': 'true' }, t('common.save')),
    ]);

    const sheet = app.openSheet({
      title: t(term ? 'library.glossary.edit' : 'library.glossary.add'), body: form,
      foot: [
        term ? h('button.btn.btn-ghost.library-danger', { type: 'button', onclick: async () => { if (await remove(term)) sheet.close(); } }, [icon('trash', { class: 'icon-sm' }), t('common.delete')]) : null,
        h('span.grow'),
        h('button.btn.btn-ghost', { type: 'button', onclick: () => sheet.close() }, t('common.cancel')),
        h('button.btn.btn-primary', { type: 'button', onclick: () => save() }, [icon('check', { class: 'icon-sm' }), t('common.save')]),
      ],
    });
    saveBtn.hidden = true;

    function syncMode() {
      for (const button of mode.querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.dataset.keep === String(keep)));
      targetField.hidden = keep;
      keepHint.hidden = !keep;
    }

    /** @param {boolean} strict  complain about what is still empty, too */
    function validate(strict) {
      const value = source.value.normalize('NFC').trim();
      /** @type {{key: string, el: HTMLElement}|null} */
      let issue = null;
      if (!value) issue = strict ? { key: 'library.glossary.error.source', el: source } : null;
      else if (terms.some((other) => other.id !== term?.id && same(other, { source: value, srcLang: srcLang.value, tgtLang: tgtLang.value }))) issue = { key: 'library.glossary.error.duplicate', el: source };
      else if (!keep && !target.value.trim()) issue = strict ? { key: 'library.glossary.error.target', el: target } : null;
      else if (srcLang.value && srcLang.value === tgtLang.value) issue = { key: 'library.glossary.error.sameLang', el: tgtLang };
      for (const el of [source, target, tgtLang]) el.removeAttribute('aria-invalid');
      problem.hidden = !issue;
      if (issue) {
        problem.textContent = t(issue.key);
        issue.el.setAttribute('aria-invalid', 'true');
      }
      return issue;
    }

    async function save() {
      const issue = validate(true);
      if (issue) { issue.el.focus(); return; }
      /** @type {Term} */
      const next = { id: term?.id || uid('t'), source: source.value.normalize('NFC').trim(), target: keep ? null : target.value.normalize('NFC').trim() };
      if (srcLang.value) next.srcLang = srcLang.value;
      if (tgtLang.value) next.tgtLang = tgtLang.value;
      if (caseBox.checked) next.caseSensitive = true;
      if (note.value.trim()) next.note = note.value.normalize('NFC').trim();
      try {
        await db.put('terms', next);
        terms = [...terms.filter((other) => other.id !== next.id), next];
        sheet.close();
        changed();
        app.toast.ok(t('library.glossary.saved'));
      } catch (err) {
        problem.textContent = app.errorText(err);
        problem.hidden = false;
      }
    }

    syncMode();
    requestAnimationFrame(() => source.focus());
  }

  // ---- CSV ---------------------------------------------------------------------------------------
  /** @param {File} file */
  async function importFile(file) {
    if (file.size > MAX_IMPORT_BYTES) { app.toast.bad(t('library.import.tooBig')); return; }
    /** @type {Term[]} */
    let incoming = [];
    let rows = 0;
    try {
      const text = await file.text();
      const lines = text.replace(/^\uFEFF/u, '').split(/\r\n|\n|\r/u).filter((rowText) => rowText.trim());
      const header = lines.length && /(^|[,;\t"])\s*source\s*($|[,;\t"])/iu.test(lines[0]) ? 1 : 0;
      rows = Math.max(0, lines.length - header);
      incoming = glossary.parseCsv(text).filter(usable);
    } catch (err) {
      console.warn('[library] glossary file could not be read', err);
      app.toast.bad(t('library.import.unreadable'));
      return;
    }

    // Languages as the app knows them; a language it does not know cannot scope a term.
    let unknownLangs = 0;
    const resolve = (/** @type {string|undefined} */ tag) => {
      if (!tag) return undefined;
      try {
        const lang = app.langs?.getLang(tag) || app.langs?.resolveLang?.(tag);
        if (lang?.code) return lang.code;
      } catch { /* unknown */ }
      return null;
    };
    const ready = incoming.map((term) => {
      const next = { ...term };
      for (const key of /** @type {const} */ (['srcLang', 'tgtLang'])) {
        const code = resolve(next[key]);
        if (code) next[key] = code;
        else { if (code === null) unknownLangs += 1; delete next[key]; }
      }
      const existing = terms.find((other) => other.id === next.id) || terms.find((other) => same(other, next));
      if (existing) next.id = existing.id;
      return { term: next, replaces: Boolean(existing) };
    });
    const fresh = ready.filter((entry) => !entry.replaces).length;
    const replaced = ready.length - fresh;
    const skipped = Math.max(0, rows - ready.length);

    const stat = (value, label) => h('div.stat', [h('div.stat-value', String(value)), h('div.stat-label', label)]);
    const sample = ready.slice(0, 5);
    const body = h('div.stack', ready.length ? [
      h('p.muted', { dir: 'auto' }, t('library.glossary.import.lead', { file: file.name })),
      h('div.library-stats', [
        stat(i18n.formatNumber ? i18n.formatNumber(fresh) : fresh, t('library.glossary.import.new', { count: fresh })),
        stat(replaced, t('library.glossary.import.replace', { count: replaced })),
        stat(skipped, t('library.glossary.import.skipped', { count: skipped })),
      ]),
      unknownLangs ? h('div.banner.banner-warn', [icon('alert'), h('span', t('library.glossary.import.unknownLang', { count: unknownLangs }))]) : null,
      h('div.card.card-flat.list.library-termlist', sample.map(({ term }) => h('div.row.library-term', [
        h('span.library-term-main', [h('span.library-term-pair', [
          h('span.library-term-source', { dir: 'auto' }, term.source),
          icon('arrow-right', { class: 'icon-sm flip-rtl library-term-arrow' }),
          term.target == null || term.target === '' ? h('span.chip.chip-a', [icon('lock'), t('library.glossary.keep')]) : h('span.library-term-target', { dir: 'auto' }, term.target),
        ])]),
      ]))),
      ready.length > sample.length ? h('p.small.muted', t('library.glossary.import.more', { count: ready.length - sample.length })) : null,
    ] : [
      h('div.banner.banner-bad', { role: 'alert' }, [icon('alert'), h('div', [
        h('div.strong', t('library.glossary.import.none.title')),
        h('div', t('library.glossary.import.none.body')),
      ])]),
      h('p.hint.mono', { dir: 'ltr' }, 'source,target,srcLang,tgtLang,note'),
    ]);
    const sheet = app.openSheet({
      title: t('library.glossary.import.title'), body,
      foot: ready.length ? [
        h('button.btn.btn-ghost', { type: 'button', onclick: () => sheet.close() }, t('common.cancel')),
        h('button.btn.btn-primary.library-import-go', { type: 'button', onclick: apply }, [icon('check', { class: 'icon-sm' }), t('library.glossary.import.go', { count: ready.length })]),
      ] : [h('button.btn.btn-primary', { type: 'button', onclick: () => sheet.close() }, t('common.close'))],
    });

    async function apply() {
      const before = [...terms];
      try {
        const next = ready.map((entry) => ({ ...entry.term, target: entry.term.target === '' ? null : entry.term.target ?? null }));
        await db.putMany('terms', next);
        const ids = new Set(next.map((term) => term.id));
        terms = [...terms.filter((term) => !ids.has(term.id)), ...next];
        sheet.close();
        changed();
        app.toast.ok(t('library.glossary.import.done', { count: next.length }), { action: { label: t('library.undo'), run: () => restore(before) } });
      } catch (err) {
        app.toast.bad(app.errorText(err));
      }
    }
  }

  function exportCsv() {
    try {
      downloadFile(`l10n-glossary-${stamp()}.csv`, 'text/csv', glossary.toCsv(terms, { bom: true }));
      app.toast.ok(t('library.glossary.exported', { count: terms.length }));
    } catch (err) {
      app.toast.bad(app.errorText(err));
    }
  }

  void langSpan;
  drawList();
  drawTry();
}
