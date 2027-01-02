/** Library › Memory: sentences already translated, reused instantly — statistics, list, TMX in and out. */
import { h, mount } from '../../../core/dom.js';
import { t, i18n, fmt } from '../../../core/i18n.js';
import { tmStorage } from '../../../core/db.js';
import { debounce, downloadFile, stamp } from '../../../core/util.js';
import { icon } from '../../icons.js';
import { fold, pairLabel, searchBox, emptyState, pagedList, featureSwitch, fileButton, splitPair, onTab } from './common.js';

/** @typedef {import('../library.js').TabContext} TabContext */
/** @typedef {import('../../../l10n/tm.js').TmEntry} TmEntry */

const MAX_IMPORT_BYTES = 64 * 1024 * 1024;

let query = '';

/** @param {any} value @returns {value is TmEntry} */
const usable = (value) => Boolean(value && typeof value.key === 'string' && typeof value.pair === 'string' && typeof value.source === 'string' && typeof value.target === 'string');

/** How many translation units a TMX document holds (to tell how many were left out). @param {ArrayBuffer} bytes */
function countUnits(bytes) {
  try {
    const head = new Uint8Array(bytes.slice(0, 4));
    const utf16 = (head[0] === 0xff && head[1] === 0xfe) || (head[1] === 0 && head[0] !== 0) ? 'utf-16le' : (head[0] === 0xfe && head[1] === 0xff) || (head[0] === 0 && head[1] !== 0) ? 'utf-16be' : null;
    const text = new TextDecoder(utf16 || 'utf-8').decode(bytes);
    return (text.match(/<tu[\s>]/giu) || []).length;
  } catch {
    return 0;
  }
}

/**
 * @param {HTMLElement} panel
 * @param {TabContext} ctx
 */
export default async function renderMemory(panel, ctx) {
  const { app, scope, db } = ctx;
  const { TranslationMemory } = await import('../../../l10n/tm.js');
  const storage = tmStorage(db);
  const memory = new TranslationMemory(storage, { resolveLang: (tag) => { try { return app.langs?.resolveLang?.(tag) || null; } catch { return null; } } });
  /** @type {TmEntry[]} */
  let entries = [];
  /** @type {{dispose: () => void}|null} */
  let pager = null;
  scope.add(() => pager?.dispose());

  async function read() {
    entries = (await storage.all()).filter(usable).sort((x, y) => (y.updatedAt || 0) - (x.updatedAt || 0));
  }
  await read();

  const hero = h('div.card.card-tint.library-hero', [
    h('div.library-hero-text', [
      h('h2.h-section', t('library.memory.title')),
      h('p.muted', t('library.memory.lead')),
    ]),
    featureSwitch({
      path: 'features.tm', scope,
      title: t('library.memory.switch'), on: t('library.memory.switch.on'), off: t('library.memory.switch.off'),
      onChange: () => drawOff(),
    }),
  ]);

  const stats = h('div.library-stats', { role: 'group', 'aria-label': t('library.memory.stats') });
  const search = searchBox({ label: t('library.memory.search'), value: query, onInput: debounce((value) => { query = value; drawList(); }, 140) });
  const exportBtn = h('button.btn.btn-outline', { type: 'button', onclick: exportTmx }, [icon('download', { class: 'icon-sm' }), t('library.memory.export')]);
  const clearBtn = h('button.btn.btn-ghost.library-danger', { type: 'button', onclick: clearAll }, [icon('trash', { class: 'icon-sm' }), t('library.memory.clear')]);
  const toolbar = h('div.library-toolbar', [search, exportBtn, clearBtn]);
  const count = h('h3.h-label', { role: 'status' });
  const list = h('div.library-entries');
  const importStatus = h('p.small', { role: 'status', 'aria-live': 'polite', hidden: true });
  const drop = h('div.dropzone.library-drop', [
    h('div.library-drop-text', [
      h('div.strong', [icon('upload', { class: 'icon-sm' }), t('library.memory.drop.title')]),
      h('div.small.muted', t('library.memory.drop.body')),
      importStatus,
    ]),
    fileButton({ label: t('library.memory.import'), accept: '.tmx,.xml,application/xml,text/xml', icon: 'upload', onFile: importFile }),
  ]);
  const body = h('div.library-memory-body', [stats, toolbar, count, list, drop]);
  mount(panel, [hero, body]);

  // Drag a file anywhere over the tab; the drop zone shows where it lands.
  let depth = 0;
  const hasFiles = (/** @type {DragEvent} */ ev) => Array.from(ev.dataTransfer?.types || []).includes('Files');
  scope.on(panel, 'dragenter', (ev) => { if (hasFiles(ev)) { depth += 1; drop.classList.add('over'); } });
  scope.on(panel, 'dragleave', (ev) => { if (hasFiles(ev)) { depth = Math.max(0, depth - 1); if (!depth) drop.classList.remove('over'); } });
  scope.on(panel, 'dragover', (ev) => { if (hasFiles(ev)) { ev.preventDefault(); ev.dataTransfer.dropEffect = 'copy'; } });
  scope.on(panel, 'drop', (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    depth = 0;
    drop.classList.remove('over');
    const file = ev.dataTransfer.files?.[0];
    if (file) importFile(file);
  });

  function drawOff() {
    body.classList.toggle('library-off', app.store.get('features.tm') === false);
  }

  function drawStats() {
    const pairs = new Set(entries.map((entry) => entry.pair)).size;
    const uses = entries.reduce((sum, entry) => sum + (Number(entry.uses) || 0), 0);
    const stat = (value, label) => h('div.card.card-flat.stat.library-stat', [h('div.stat-value', fmt.number(value)), h('div.stat-label', label)]);
    mount(stats, [
      stat(entries.length, t('library.memory.stat.entries', { count: entries.length })),
      stat(pairs, t('library.memory.stat.pairs', { count: pairs })),
      stat(uses, t('library.memory.stat.uses', { count: uses })),
    ]);
  }

  /** @param {TmEntry} entry */
  function row(entry) {
    const [from, to] = splitPair(entry.pair);
    return h('div.row.library-entry', { dataset: { key: entry.key } }, [
      h('div.row-main', [
        h('p.library-entry-source.text', { lang: from, dir: 'auto' }, entry.source),
        h('p.library-entry-target.text', { lang: to, dir: 'auto' }, entry.target),
        h('div.library-facts', [
          h('span', [pairLabel(app, from, to)]),
          entry.updatedAt ? h('span', t('library.memory.lastUsed', { when: fmt.relative(entry.updatedAt) })) : null,
          entry.uses > 1 ? h('span', t('library.memory.uses', { count: entry.uses })) : null,
          entry.engine === 'tmx' ? h('span', t('library.memory.imported')) : null,
        ]),
      ]),
      h('button.btn.btn-icon.library-danger', { type: 'button', 'aria-label': t('library.memory.delete.named', { text: entry.source }), title: t('common.delete'), onclick: () => remove(entry) }, [icon('trash')]),
    ]);
  }

  function drawList() {
    pager?.dispose();
    drawOff();
    drawStats();
    const has = entries.length > 0;
    toolbar.hidden = !has;
    stats.hidden = !has;
    count.hidden = !has;
    if (!has) {
      mount(list, [emptyState({
        icon: 'database',
        title: t('library.memory.empty.title'),
        body: t('library.memory.empty.body'),
        actions: [h('a.btn.btn-primary', { href: '#/converse' }, [icon('converse', { class: 'icon-sm' }), t('library.history.empty.action')])],
      })]);
      return;
    }
    const needle = fold(app, query.trim());
    const shown = needle
      ? entries.filter((entry) => {
        const [from, to] = splitPair(entry.pair);
        return fold(app, entry.source).includes(needle) || fold(app, entry.target).includes(needle)
          || fold(app, i18n.langName(from)).includes(needle) || fold(app, i18n.langName(to)).includes(needle);
      })
      : entries;
    count.textContent = needle ? t('library.memory.matches', { count: shown.length }) : t('library.memory.count', { count: entries.length });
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
    const card = h('div.card.list.library-entrylist');
    mount(list, [card]);
    pager = pagedList(card, shown, row, { size: 50 });
  }

  /** @param {TmEntry} entry */
  async function remove(entry) {
    const ok = await app.confirm({
      title: t('library.memory.delete.title'), message: t('library.memory.delete.message'),
      confirm: t('common.delete'), danger: true,
    });
    if (!ok) return;
    try {
      await storage.delete(entry.key);
      entries = entries.filter((other) => other.key !== entry.key);
      drawList();
      app.toast.ok(t('library.memory.deleted'), {
        action: {
          label: t('library.undo'),
          run: async () => {
            try {
              await storage.put(entry.key, entry);
              if (onTab(app, 'memory')) ctx.reload();
            } catch (err) { app.toast.bad(app.errorText(err)); }
          },
        },
      });
    } catch (err) {
      app.toast.bad(app.errorText(err));
    }
  }

  async function clearAll() {
    const ok = await app.confirm({
      title: t('library.memory.clear.title'), message: t('library.memory.clear.message', { count: entries.length }),
      confirm: t('library.memory.clear.confirm'), danger: true,
    });
    if (!ok) return;
    const kept = entries;
    try {
      await memory.clear();
      entries = [];
      query = '';
      drawList();
      app.toast.ok(t('library.memory.cleared'), {
        action: {
          label: t('library.undo'),
          run: async () => {
            try {
              await storage.putMany(kept);
              if (onTab(app, 'memory')) ctx.reload();
            } catch (err) { app.toast.bad(app.errorText(err)); }
          },
        },
      });
    } catch (err) {
      app.toast.bad(app.errorText(err));
    }
  }

  async function exportTmx() {
    try {
      downloadFile(`l10n-memory-${stamp()}.tmx`, 'application/x-tmx+xml', await memory.exportTmx());
      app.toast.ok(t('library.memory.exported', { count: entries.length }));
    } catch (err) {
      app.toast.bad(app.errorText(err));
    }
  }

  /** @param {File} file */
  async function importFile(file) {
    if (file.size > MAX_IMPORT_BYTES) { app.toast.bad(t('library.import.tooBig')); return; }
    importStatus.hidden = false;
    importStatus.className = 'small';
    mount(importStatus, [h('span.spinner.library-inline-spinner'), t('library.memory.importing', { file: file.name })]);
    try {
      const bytes = await file.arrayBuffer();
      const units = countUnits(bytes);
      const before = new Set(entries.map((entry) => entry.key));
      const written = await memory.importTmx(bytes);
      await read();
      const added = entries.filter((entry) => !before.has(entry.key)).length;
      const skipped = Math.max(0, units - written);
      drawList();
      if (!written) {
        importStatus.className = 'small library-problem';
        importStatus.textContent = t('library.memory.import.none');
        app.toast.bad(t('library.memory.import.none'));
        return;
      }
      const message = skipped
        ? t('library.memory.import.some', { count: written, skipped, added })
        : t('library.memory.import.done', { count: written, added });
      importStatus.textContent = message;
      app.toast.ok(message);
    } catch (err) {
      console.warn('[library] TMX import failed', err);
      importStatus.className = 'small library-problem';
      importStatus.textContent = t('library.import.unreadable');
      app.toast.bad(t('library.import.unreadable'));
    }
  }

  drawList();
}
