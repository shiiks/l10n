/**
 * Settings › Privacy & data: what is kept, where it lives (always this browser), how much room it takes, and the
 * three things a person may want to do with it: take it away (export), bring it back (import), erase it (delete).
 */
import { h, mount } from '../../../core/dom.js';
import { t, fmt } from '../../../core/i18n.js';
import { store } from '../../../core/store.js';
import { defaultState } from '../../../core/store.js';
import { downloadFile, stamp } from '../../../core/util.js';
import { VERSION } from '../../../version.js';
import { icon } from '../../icons.js';
import { group, switchRow, pickerRow, statusChip } from './rows.js';

/** Database stores and the field that identifies a row in each. */
const STORES = { sessions: 'id', segments: 'id', phrases: 'id', terms: 'id', tm: 'key', kv: 'key' };
const BACKUP_KIND = 'l10n-backup';
const MAX_IMPORT_BYTES = 200 * 1024 * 1024;

/** Settings as they are saved, without secrets and without runtime state. */
function exportableSettings() {
  const { rt, keys, ...rest } = JSON.parse(JSON.stringify(store.state));
  return rest;
}

/** Leaves of a settings object as [path, value]; arrays and the free-form maps are leaves. */
function leaves(node, shape, prefix = '') {
  /** @type {Array<[string, any]>} */
  const out = [];
  for (const [key, value] of Object.entries(node || {})) {
    const path = prefix ? `${prefix}.${key}` : key;
    const known = shape && typeof shape === 'object' ? shape[key] : undefined;
    const branch = value && typeof value === 'object' && !Array.isArray(value)
      && known && typeof known === 'object' && !Array.isArray(known) && Object.keys(known).length > 0;
    if (branch) out.push(...leaves(value, known, path));
    else out.push([path, value]);
  }
  return out;
}

export default {
  /** @param {HTMLElement} host @param {{app: typeof import('../../../app.js').app, scope: import('../../../core/dom.js').Scope, rerender: () => void}} sctx */
  async render(host, sctx) {
    const { app, rerender } = sctx;
    let db = null;
    try { db = await app.db; } catch { db = null; }

    // ---- what is kept ------------------------------------------------------------------------
    const kept = group({ title: t('settings.privacy.keep.group'), hint: t('settings.privacy.keep.groupHint') }, [
      h('div.list', [
        switchRow({ title: t('settings.privacy.history.title'), hint: t('settings.privacy.history.hint'), path: 'privacy.history', icon: 'history' }),
        switchRow({ title: t('settings.keys.remember.title'), hint: t('settings.keys.remember.hint'), path: 'privacy.rememberKeys', icon: 'key' }),
        pickerRow({ title: t('settings.privacy.lock.title'), hint: t('settings.privacy.lock.hint'), icon: 'lock', href: '#/settings/engines?focus=privacy.localOnly',
          value: store.get('privacy.localOnly') ? t('common.on') : t('common.off') }),
      ]),
    ]);

    // ---- where things live -------------------------------------------------------------------
    const counts = {};
    if (db) {
      await Promise.all(Object.keys(STORES).map(async (name) => {
        try { counts[name] = await db.count(name); } catch { counts[name] = 0; }
      }));
    }
    const count = (name) => (db ? fmt.number(counts[name] || 0) : '—');
    const place = (tone, iconName, text) => statusChip(tone, iconName, text);
    const where = [
      { what: t('settings.privacy.where.settings'), place: place('ok', 'cpu', t('settings.privacy.where.browser')), note: t('settings.privacy.where.settingsNote') },
      { what: t('settings.privacy.where.keys'), place: place('ok', 'cpu', t('settings.privacy.where.browser')), note: t(store.get('privacy.rememberKeys') ? 'settings.privacy.where.keysNote' : 'settings.privacy.where.keysSession') },
      { what: t('settings.privacy.where.history'), place: place('ok', 'database', t('settings.privacy.where.database')), note: t('settings.privacy.where.historyNote', { sessions: count('sessions'), lines: count('segments') }) },
      { what: t('settings.privacy.where.phrases'), place: place('ok', 'database', t('settings.privacy.where.database')), note: t('settings.privacy.where.phrasesNote', { phrases: count('phrases'), terms: count('terms'), memory: count('tm') }) },
      { what: t('settings.privacy.where.audio'), place: place('plain', 'mic-off', t('settings.privacy.where.never')), note: t('settings.privacy.where.audioNote') },
    ];
    const table = group({ title: t('settings.privacy.where.title'), hint: t('settings.privacy.where.hint') }, [
      h('div.settings-where', { role: 'table', 'aria-label': t('settings.privacy.where.title') }, [
        h('div.settings-where-row.settings-where-head', { role: 'row' }, [
          h('div', { role: 'columnheader' }, t('settings.privacy.where.colWhat')),
          h('div', { role: 'columnheader' }, t('settings.privacy.where.colWhere')),
        ]),
        ...where.map((row) => h('div.settings-where-row', { role: 'row' }, [
          h('div', { role: 'cell' }, [h('div.row-title', row.what), h('div.row-sub', row.note)]),
          h('div', { role: 'cell' }, [row.place]),
        ])),
      ]),
      app.demo ? h('div.banner.settings-demo-note', [icon('flask'), h('div', t('settings.privacy.demoNote'))]) : null,
    ]);

    // ---- storage -----------------------------------------------------------------------------
    const usage = h('div.settings-usage', [h('div.skeleton.settings-line-skeleton')]);
    const protect = h('div.settings-protect');
    const storageApi = navigator.storage;
    async function renderUsage() {
      let estimate = null;
      try { estimate = await storageApi?.estimate?.(); } catch { estimate = null; }
      if (!estimate || !estimate.quota) {
        mount(usage, [h('p.muted.small', t('settings.privacy.storage.unknown'))]);
        return;
      }
      const ratio = Math.min(1, (estimate.usage || 0) / estimate.quota);
      mount(usage, [
        h('div.settings-usage-line', [
          h('span.settings-usage-value.tnum', fmt.bytes(estimate.usage || 0)),
          h('span.muted', t('settings.privacy.storage.of', { total: fmt.bytes(estimate.quota) })),
        ]),
        h('div.progress', { role: 'progressbar', 'aria-label': t('settings.privacy.storage.title'), 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(Math.round(ratio * 100)) },
          [h('div.progress-fill', { style: { inlineSize: `${Math.max(1, Math.round(ratio * 100))}%` } })]),
      ]);
    }
    async function renderProtect() {
      if (!storageApi?.persist) {
        mount(protect, [h('div.row.settings-row', [
          h('div.avatar-mark', [icon('shield')]),
          h('div.row-main', [h('div.row-title', t('settings.privacy.persist.title')), h('div.row-sub', t('settings.privacy.persist.unsupported'))]),
        ])]);
        return;
      }
      let persisted = false;
      try { persisted = await storageApi.persisted(); } catch { persisted = false; }
      mount(protect, [h('div.row.settings-row', [
        h('div.avatar-mark', [icon('shield')]),
        h('div.row-main', [
          h('div.row-title', t('settings.privacy.persist.title')),
          h('div.row-sub', t(persisted ? 'settings.privacy.persist.onHint' : 'settings.privacy.persist.hint')),
        ]),
        persisted
          ? statusChip('ok', 'check', t('settings.privacy.persist.on'))
          : h('button.btn.btn-outline.btn-sm', {
            type: 'button', dataset: { action: 'persist' },
            onclick: async () => {
              let granted = false;
              try { granted = await storageApi.persist(); } catch { granted = false; }
              if (granted) app.toast(t('settings.privacy.persist.granted'), { tone: 'ok' });
              else app.toast(t('settings.privacy.persist.denied'));
              renderProtect();
            },
          }, t('settings.privacy.persist.action')),
      ])]);
    }
    const storage = group({ title: t('settings.privacy.storage.title'), hint: t('settings.privacy.storage.hint') }, [usage, h('div.list', [protect])]);
    renderUsage();
    renderProtect();

    // ---- export / import / delete ------------------------------------------------------------
    async function exportAll() {
      /** @type {Record<string, any[]>} */
      const data = {};
      for (const name of Object.keys(STORES)) {
        try { data[name] = db ? await db.all(name) : []; } catch { data[name] = []; }
      }
      const backup = { kind: BACKUP_KIND, version: 1, app: VERSION, exportedAt: new Date().toISOString(), settings: exportableSettings(), data };
      downloadFile(`l10n-backup-${stamp()}.json`, 'application/json', JSON.stringify(backup, null, 2));
      app.toast(t('settings.privacy.export.done'), { tone: 'ok' });
    }

    const fileInput = /** @type {HTMLInputElement} */ (h('input.sr-only', {
      type: 'file', accept: 'application/json,.json', tabindex: '-1', 'aria-hidden': 'true', dataset: { action: 'import-file' },
      onchange: async () => {
        const file = fileInput.files?.[0];
        fileInput.value = '';
        if (file) await importFile(file);
      },
    }));

    /** @param {File} file */
    async function importFile(file) {
      const refuse = (key) => app.toast(t(key), { tone: 'bad' });
      if (file.size > MAX_IMPORT_BYTES) { refuse('settings.privacy.import.tooBig'); return; }
      let backup;
      try { backup = JSON.parse(await file.text()); } catch { refuse('settings.privacy.import.notJson'); return; }
      if (!backup || backup.kind !== BACKUP_KIND || typeof backup.data !== 'object' || !backup.data) { refuse('settings.privacy.import.notBackup'); return; }

      /** @type {Record<string, any[]>} */
      const rows = {};
      let total = 0;
      let skipped = 0;
      for (const [name, key] of Object.entries(STORES)) {
        const list = Array.isArray(backup.data[name]) ? backup.data[name] : [];
        rows[name] = list.filter((row) => row && typeof row === 'object' && (typeof row[key] === 'string' || typeof row[key] === 'number'));
        skipped += list.length - rows[name].length;
        total += rows[name].length;
      }
      const settings = backup.settings && typeof backup.settings === 'object' ? backup.settings : null;
      const line = (label, n) => h('div.row', [h('div.row-main', [h('div.row-title', label)]), h('span.tnum.strong', fmt.number(n))]);
      /** @type {HTMLInputElement|null} */
      let withSettings = null;
      const sheet = app.openSheet({
        title: t('settings.privacy.import.title'),
        body: h('div.stack', [
          h('p.muted', t('settings.privacy.import.lead', { date: backup.exportedAt && !Number.isNaN(Date.parse(backup.exportedAt)) ? fmt.date(new Date(backup.exportedAt)) : t('settings.privacy.import.unknownDate') })),
          h('div.list', [
            line(t('settings.privacy.import.sessions'), rows.sessions.length),
            line(t('settings.privacy.import.lines'), rows.segments.length),
            line(t('settings.privacy.import.phrases'), rows.phrases.length),
            line(t('settings.privacy.import.terms'), rows.terms.length),
            line(t('settings.privacy.import.memory'), rows.tm.length),
          ]),
          settings ? h('div.list', [(() => {
            const row = switchRow({ title: t('settings.privacy.import.settings'), hint: t('settings.privacy.import.settingsHint'), value: true });
            withSettings = row.querySelector('input');
            return row;
          })()]) : null,
          skipped ? h('div.banner.banner-warn', [icon('alert'), h('div', t('settings.privacy.import.skipped', { count: skipped }))]) : null,
          h('p.small.faint', t('settings.privacy.import.merge')),
        ]),
        foot: [
          h('button.btn.btn-ghost', { type: 'button', onclick: () => sheet.close(false) }, t('common.cancel')),
          h('button.btn.btn-primary', { type: 'button', dataset: { action: 'import-confirm' }, disabled: !total && !settings, onclick: () => sheet.close(true) }, t('common.import')),
        ],
      });
      if (!(await sheet.closed)) return;
      let written = 0;
      let failed = 0;
      if (db) {
        for (const [name, list] of Object.entries(rows)) {
          for (const row of list) {
            try { await db.put(name, row); written += 1; } catch { failed += 1; }
          }
        }
      } else failed = total;
      if (settings && withSettings?.checked) {
        const shape = defaultState();
        for (const [path, value] of leaves(settings, shape)) {
          const root = path.split('.')[0];
          if (root === 'keys' || root === 'rt' || root === 'v' || !(root in shape)) continue;   // never secrets, never unknown branches
          store.set(path, value);
        }
      }
      if (failed) app.toast(t('settings.privacy.import.partial', { count: written, failed }), { tone: 'bad' });
      else app.toast(t('settings.privacy.import.done', { count: written }), { tone: 'ok' });
      rerender();
    }

    async function deleteAll() {
      const sure = await app.confirm({
        title: t('settings.privacy.delete.title'),
        message: t('settings.privacy.delete.message'),
        confirm: t('settings.privacy.delete.confirm'),
        danger: true,
      });
      if (!sure) return;
      if (db) {
        for (const name of Object.keys(STORES)) {
          try { await db.clear(name); } catch { /* keep going: the rest must still be erased */ }
        }
      }
      store.reset();
      for (const area of [globalThis.localStorage, globalThis.sessionStorage]) {
        try {
          for (const key of Object.keys(area)) if (key.startsWith('l10n')) area.removeItem(key);
        } catch { /* storage blocked: nothing was saved there */ }
      }
      try {
        // The app's own caches and the speech models it downloaded.
        for (const name of await caches.keys()) if (/l10n|transformers/i.test(name)) await caches.delete(name);
      } catch { /* no Cache Storage here */ }
      try {
        const scope = new URL('./', location.href).href;
        for (const registration of await navigator.serviceWorker.getRegistrations()) {
          if (registration.scope.startsWith(scope) || scope.startsWith(registration.scope)) await registration.unregister();
        }
      } catch { /* no service worker here */ }
      // Nothing may write the old settings back on the way out.
      store.flush = () => {};
      location.hash = '#/converse';
      location.reload();
    }

    const data = group({ title: t('settings.privacy.data.title'), hint: t('settings.privacy.data.hint'), id: 'settings-data' }, [
      h('div.list', [
        h('div.row.settings-row', [
          h('div.avatar-mark', [icon('download')]),
          h('div.row-main', [h('div.row-title', t('settings.privacy.export.title')), h('div.row-sub', t('settings.privacy.export.hint'))]),
          h('button.btn.btn-outline.btn-sm', { type: 'button', dataset: { action: 'export' }, onclick: exportAll }, t('common.export')),
        ]),
        h('div.row.settings-row', [
          h('div.avatar-mark', [icon('upload')]),
          h('div.row-main', [h('div.row-title', t('settings.privacy.import.title')), h('div.row-sub', t('settings.privacy.import.hint'))]),
          h('button.btn.btn-outline.btn-sm', { type: 'button', dataset: { action: 'import' }, onclick: () => fileInput.click() }, t('common.import')),
          fileInput,
        ]),
        h('div.row.settings-row.settings-danger', [
          h('div.avatar-mark', [icon('trash')]),
          h('div.row-main', [h('div.row-title', t('settings.privacy.delete.title')), h('div.row-sub', t('settings.privacy.delete.hint'))]),
          h('button.btn.btn-danger.btn-sm', { type: 'button', dataset: { action: 'delete-all' }, onclick: deleteAll }, t('common.delete')),
        ]),
      ]),
    ]);

    mount(host, [kept, table, storage, data]);
  },
};
