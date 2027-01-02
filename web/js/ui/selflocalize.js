/**
 * "Translate the app": the interface translates itself into a language it does not ship in.
 *
 * The app's own catalogue (never anything the user said) goes through the translation engine the user already
 * chose, sentence by sentence with plurals expanded for the target language (l10n/autolocalize.js). The result
 * is saved on this device (core/devicelocales.js), works offline from then on, can be corrected string by
 * string and exported as a locale file to contribute back.
 */
import { h, mount } from '../core/dom.js';
import { i18n, t, fmt, parseMessage, messageArgs } from '../core/i18n.js';
import { store } from '../core/store.js';
import { downloadFile } from '../core/util.js';
import { icon } from './icons.js';
import { langBadge, pickLanguage } from './langpicker.js';
import {
  listDeviceLocales, readDeviceLocale, writeDeviceLocale, deleteDeviceLocale, freshMessages, checkEdit,
} from '../core/devicelocales.js';

/** @typedef {typeof import('../app.js').app} App */
/** @typedef {import('../core/devicelocales.js').DeviceLocale} DeviceLocale */
/**
 * @typedef {Object} Translator
 * @property {string} id      engine id
 * @property {string} where   where that engine runs
 * @property {boolean} [informed]   a language model that is told where each phrase appears
 * @property {number} [batch]       lines handed over at once
 * @property {(lineBatcher: Function) => Promise<(texts: string[], tag: string, info: Array<{key: string}>) => Promise<string[]>>} make
 */

const PAGE = 40;

/** Shown in sample mode instead of a translation: readable, visibly changed, and made without any engine. */
const ACCENTS = { a: 'á', e: 'é', i: 'í', o: 'ó', u: 'ú', A: 'Á', E: 'É', I: 'Í', O: 'Ó', U: 'Ú', c: 'ç', n: 'ñ', y: 'ý' };
const sampleTranslate = async (text) => {
  await new Promise((resolve) => setTimeout(resolve, 70));
  return text.split(/(ZXQ\d+ZXQ)/).map((part, index) => (index % 2 ? part : part.replace(/[aeiouAEIOUcny]/g, (ch) => ACCENTS[ch]))).join('');
};

/** The language's own name, and its name in the interface language when that differs. */
function namesOf(app, tag) {
  const own = app.langs?.getLang(tag)?.autonym || i18n.langName(tag) || tag;
  const here = i18n.langName(tag) || tag;
  return { own, here: here !== own ? here : '' };
}

/** A shipped interface language that covers `code`, if any. @param {string} code */
function shippedFor(code) {
  if (code === 'en') return 'en';
  const shipped = i18n.available.filter((entry) => !entry.device && !/-X[AB]$/.test(entry.tag)).map((entry) => entry.tag);
  if (shipped.includes(code)) return code;
  if (!code.includes('-')) return shipped.find((tag) => tag.split('-')[0] === code) || null;
  return null;
}

/**
 * The engine that will translate the catalogue into `tag`.
 *
 * A language model is preferred when the person has given a key for one: it is told where each phrase appears
 * (the descriptions written for human translators), which plain machine translation cannot use. Otherwise the
 * translation engine chosen in Settings does the work. "On this device only" is honoured either way: the
 * registry does not offer engines that the setting rules out.
 * @param {App} app @param {string} tag @param {AbortSignal} signal
 * @returns {Promise<Translator|null>}
 */
async function translatorFor(app, tag, signal) {
  if (app.demo) return { id: 'sample', where: 'device', make: async (lineBatcher) => lineBatcher(sampleTranslate) };
  try {
    const registry = await app.engines();
    const request = { lang: 'en', tgt: tag };
    const usable = registry.candidates('mt', store, request);
    const model = usable.find((descriptor) => descriptor.llm && (descriptor.id === 'gemini' || descriptor.id === 'claude'));
    if (model) {
      return {
        id: model.id,
        where: registry.whereOf(model, store, request),
        informed: true,
        batch: 90,
        make: async () => {
          const [llm, { llmInterfaceTranslator }, { notes }] = await Promise.all([
            import('../engines/llm.js'), import('../l10n/autolocalize-llm.js'), loadSourceMeta(),
          ]);
          const call = model.id === 'claude'
            ? async ({ system, user }) => (await llm.callClaude({
              apiKey: String(store.get('keys.anthropic') || '').trim(), model: llm.claudeModelFor(store), system,
              messages: [{ role: 'user', content: user }], maxTokens: 8000, timeoutMs: 90000, signal,
            })).text
            : async ({ system, user }) => (await llm.callGemini({
              apiKey: String(store.get('keys.gemini') || '').trim(), model: llm.geminiModelFor(store), system,
              parts: [{ text: user }], json: true, maxTokens: 8000, timeoutMs: 90000, signal,
            })).text;
          return llmInterfaceTranslator({
            call, signal,
            language: app.langs?.getLang(tag)?.name || tag,
            notes,
          });
        },
      };
    }
    const engine = registry.resolveEngine('mt', store, request);
    if (!engine) return null;
    return {
      id: engine.id,
      where: registry.whereOf(engine.descriptor || engine, store, request),
      make: async (lineBatcher) => lineBatcher(async (text, target) => (await engine.translate(text, 'en', target, { signal })).text),
    };
  } catch (err) {
    console.warn('[selfloc] no translation engine', err);
    return null;
  }
}

/** What the person should know about where the app's text goes. @param {App} app @param {Translator} translator */
function engineNote(app, translator) {
  if (app.demo) return t('selfloc.demo');
  if (translator.where === 'device') return t('selfloc.engine.device');
  if (translator.where === 'box') return t('privacy.note.box');
  const key = `privacy.where.${translator.where}`;
  const provider = i18n.has(key) ? t(key) : translator.where;
  return t(translator.informed ? 'selfloc.engine.informed' : 'selfloc.engine.cloud', { provider });
}

/**
 * What ships with the catalogue for this purpose (scripts/i18n-build.mjs): `notes` says where each message
 * appears, `keep` lists the messages that are names and stay as they are.
 * @returns {Promise<{notes: Record<string, string>, keep: Set<string>}>}
 */
let sourceMeta = null;
async function loadSourceMeta() {
  if (!sourceMeta) {
    const data = await i18n.loadJson('meta/source.json');
    sourceMeta = {
      notes: data && typeof data.notes === 'object' && data.notes ? data.notes : {},
      keep: new Set(Array.isArray(data?.keep) ? data.keep : []),
    };
  }
  return sourceMeta;
}

/** List a device-made locale with the runtime so the rest of the app can offer it. */
function announce(app, tag) {
  const { own } = namesOf(app, tag);
  i18n.addLocale({ tag, name: own, english: app.langs?.getLang(tag)?.name || own });
}

/**
 * Show the app in `tag` from now on.
 * @param {App} app @param {string} tag
 */
async function useLocale(app, tag) {
  store.set('ui.locale', tag);
  await i18n.setLocale(tag, { region: app.region(), digits: store.get('ui.digits') });
}

/**
 * Open "Translate the app".
 * @param {App} app
 */
export async function openSelfLocalize(app) {
  const body = h('div.stack.selfloc');
  /** @type {AbortController|null} */
  let controller = null;
  const sheet = app.openSheet({ title: t('selfloc.title'), body, wide: true, onClose: () => controller?.abort() });
  const db = await app.db;

  const statusOf = (/** @type {DeviceLocale} */ locale) => freshMessages(locale, i18n.fallback);

  async function home() {
    /** @type {Array<{locale: DeviceLocale, counts: ReturnType<typeof statusOf>}>} */
    const entries = [];
    for (const entry of listDeviceLocales(store)) {
      const locale = await readDeviceLocale(db, entry.tag).catch(() => null);
      if (locale) entries.push({ locale, counts: statusOf(locale) });
    }
    // Settings can outlive the database (cleared storage, sample mode): keep the list truthful.
    if (entries.length !== listDeviceLocales(store).length) {
      store.set('ui.deviceLocales', listDeviceLocales(store).filter((entry) => entries.some((known) => known.locale.tag === entry.tag)));
    }
    mount(body, [
      h('p.muted.selfloc-lead', t('selfloc.intro')),
      app.demo ? h('div.banner', [icon('flask'), h('div', t('selfloc.demo'))]) : null,
      h('section.stack.stack-2', [
        h('div.h-label', t('selfloc.list.title')),
        entries.length
          ? h('div.selfloc-list', entries.map(({ locale, counts }) => item(locale, counts)))
          : h('p.faint.selfloc-none', t('selfloc.list.empty')),
      ]),
    ]);
    sheet.setFoot([
      h('button.btn.btn-primary', { type: 'button', onclick: add }, [icon('plus', { class: 'icon-sm' }), t('selfloc.add')]),
    ]);
  }

  /** @param {DeviceLocale} locale @param {ReturnType<typeof statusOf>} counts */
  function item(locale, counts) {
    const { own, here } = namesOf(app, locale.tag);
    const active = i18n.locale === locale.tag;
    const behind = counts.stale + counts.missing;
    return h('article.selfloc-item', { class: active && 'is-active' }, [
      h('div.selfloc-item-head', [
        h('div.avatar-mark.selfloc-badge', { 'aria-hidden': 'true' }, langBadge(locale.tag)),
        h('div.row-main', [
          h('div.row-title', { lang: locale.tag, dir: 'auto' }, [own, here ? h('span.faint.selfloc-here', { lang: i18n.locale }, ` · ${here}`) : null]),
          h('div.row-sub', t('selfloc.row.status', { translated: counts.translated, total: counts.total, when: fmt.relative(locale.updatedAt) })),
          behind ? h('div.row-sub.selfloc-behind', t('selfloc.row.stale', { count: behind })) : null,
        ]),
        active ? h('span.chip.chip-ok', t('selfloc.row.active')) : null,
      ]),
      h('div.cluster.selfloc-actions', [
        active ? null : h('button.btn.btn-primary.btn-sm', {
          type: 'button',
          onclick: async () => {
            await useLocale(app, locale.tag);
            sheet.close();
            app.toast(t('selfloc.applied', { language: own }), { tone: 'ok' });
          },
        }, t('selfloc.use')),
        behind ? h('button.btn.btn-outline.btn-sm', { type: 'button', onclick: () => translate(locale.tag) }, [icon('refresh', { class: 'icon-sm' }), t('selfloc.update')]) : null,
        h('button.btn.btn-outline.btn-sm', { type: 'button', onclick: () => { sheet.close(); openLocaleReview(app, locale.tag); } }, [icon('edit', { class: 'icon-sm' }), t('selfloc.review')]),
        h('button.btn.btn-ghost.btn-icon.btn-sm.selfloc-remove', {
          type: 'button', 'aria-label': t('common.remove'), title: t('common.remove'),
          onclick: () => remove(locale.tag),
        }, [icon('trash')]),
      ]),
    ]);
  }

  async function remove(tag) {
    const { own } = namesOf(app, tag);
    const sure = await app.confirm({ title: t('selfloc.remove.title', { language: own }), message: t('selfloc.remove.message'), confirm: t('common.remove'), danger: true });
    if (!sure) return;
    await deleteDeviceLocale(db, store, tag);
    i18n.removeLocale(tag);
    if (i18n.locale === tag) {
      store.set('ui.locale', 'auto');
      await i18n.setLocale(i18n.negotiate(navigator.languages || [navigator.language]), { region: app.region(), digits: store.get('ui.digits') });
      sheet.close();
      openSelfLocalize(app);   // every label here just changed language
      return;
    }
    await home();
  }

  async function add() {
    const taken = listDeviceLocales(store).map((entry) => entry.tag);
    const code = await pickLanguage(app, { title: t('selfloc.pick'), exclude: ['en', ...taken] });
    if (!code) return;
    const shipped = shippedFor(code);
    if (shipped) {
      const { own } = namesOf(app, code);
      await useLocale(app, shipped);
      sheet.close();
      app.toast(t('selfloc.already', { language: own }), { tone: 'ok' });
      return;
    }
    await translate(code);
  }

  /** Translate (or bring up to date) the catalogue for `tag`. */
  async function translate(tag) {
    const { own } = namesOf(app, tag);
    controller = new AbortController();
    const { signal } = controller;
    const translator = await translatorFor(app, tag, signal);
    if (!translator) {
      mount(body, [
        h('div.empty', [
          h('div.empty-art', [icon('alert')]),
          h('div.empty-title', t('selfloc.engine.none', { language: own })),
          h('p', t('selfloc.engine.none.hint')),
        ]),
      ]);
      sheet.setFoot([
        h('button.btn.btn-ghost', { type: 'button', onclick: home }, t('common.back')),
        h('button.btn.btn-primary', { type: 'button', onclick: () => { sheet.close(); app.router.go('/settings/engines'); } }, t('common.openSettings')),
      ]);
      return;
    }

    const fill = h('div.progress-fill');
    const bar = h('div.progress', { role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0', 'aria-label': t('selfloc.working', { language: own }) }, [fill]);
    const count = h('div.faint.selfloc-count', { 'aria-hidden': 'true' }, ' ');
    mount(body, [
      h('div.selfloc-working', [
        h('div.empty-art.selfloc-pulse', [icon('languages')]),
        h('div.empty-title', { 'aria-live': 'polite' }, t('selfloc.working', { language: own })),
        bar,
        count,
        h('p.muted.selfloc-note', engineNote(app, translator)),
      ]),
    ]);
    sheet.setFoot([h('button.btn.btn-outline', { type: 'button', onclick: () => controller?.abort() }, t('selfloc.working.stop'))]);

    const source = i18n.fallback;
    const existing = await readDeviceLocale(db, tag).catch(() => null);
    let result = null;
    try {
      const [{ localizeCatalogue, lineBatcher }, { keep }] = await Promise.all([import('../l10n/autolocalize.js'), loadSourceMeta()]);
      result = await localizeCatalogue(source, {
        tag,
        translate: await translator.make(lineBatcher),
        batch: translator.batch,
        existing: existing?.messages,
        existingSource: existing?.sourceOf,
        keepFor: (key) => keep.has(key),
        signal,
        onProgress: (done, total) => {
          const share = total ? Math.round((done / total) * 100) : 100;
          fill.style.inlineSize = `${share}%`;
          bar.setAttribute('aria-valuenow', String(share));
          count.textContent = t('selfloc.working.count', { done, total });
        },
      });
    } catch (err) {
      console.warn('[selfloc] translation failed', err);
    }
    controller = null;
    if (!sheet.el.isConnected) return;   // closed meanwhile: nothing half-made is kept

    const done = result ? Object.keys(result.sourceOf).length : 0;
    if (!result || (result.translated === 0 && result.reused === 0)) {
      mount(body, [
        h('div.empty', [
          h('div.empty-art', [icon('alert')]),
          h('div.empty-title', t('selfloc.failed')),
        ]),
      ]);
      sheet.setFoot([
        h('button.btn.btn-ghost', { type: 'button', onclick: home }, t('common.back')),
        h('button.btn.btn-primary', { type: 'button', onclick: () => translate(tag) }, t('common.retry')),
      ]);
      return;
    }

    // Keep only what is really in the target language; a correction survives while its English is unchanged.
    /** @type {Record<string, string>} */
    const messages = {};
    for (const key of Object.keys(result.sourceOf)) messages[key] = result.messages[key];
    const edited = (existing?.edited || []).filter((key) => existing?.sourceOf[key] === source[key] && messages[key] === existing?.messages[key]);
    const now = Date.now();
    /** @type {DeviceLocale} */
    const locale = { tag, messages, sourceOf: result.sourceOf, edited, engine: translator.id, where: translator.where, createdAt: existing?.createdAt || now, updatedAt: now };
    await writeDeviceLocale(db, store, locale, source);
    announce(app, tag);

    const total = Object.keys(source).length;
    const active = i18n.locale === tag;
    if (active) await i18n.setLocale(tag, { region: app.region(), digits: store.get('ui.digits') });   // show the new strings
    const summary = result.aborted
      ? t('selfloc.done.stopped', { translated: done, total })
      : done >= total ? t('selfloc.done.all', { total }) : t('selfloc.done.some', { translated: done, total });
    mount(body, [
      h('div.empty.selfloc-done', [
        h('div.empty-art.selfloc-ok', [icon('check-circle')]),
        h('div.empty-title', { lang: tag, dir: 'auto' }, t('selfloc.done.title', { language: own })),
        h('p', summary),
        h('p.faint', t('selfloc.done.hint', { language: own })),
      ]),
    ]);
    sheet.setFoot([
      h('button.btn.btn-ghost', { type: 'button', onclick: () => { sheet.close(); openLocaleReview(app, tag); } }, t('selfloc.review')),
      active
        ? h('button.btn.btn-primary', { type: 'button', onclick: () => sheet.close() }, t('common.done'))
        : h('button.btn.btn-primary', {
          type: 'button',
          onclick: async () => {
            await useLocale(app, tag);
            sheet.close();
            app.toast(t('selfloc.applied', { language: own }), { tone: 'ok' });
          },
        }, t('selfloc.use.language', { language: own })),
    ]);
  }

  await home();
  return sheet;
}

/**
 * Read and correct a device-made interface language, string by string; export it to contribute.
 * @param {App} app @param {string} tag
 */
export async function openLocaleReview(app, tag) {
  const db = await app.db;
  const locale = await readDeviceLocale(db, tag).catch(() => null);
  if (!locale) return null;
  const { own } = namesOf(app, tag);
  const source = i18n.fallback;
  const keys = Object.keys(source);
  const isDone = (key) => locale.sourceOf[key] === source[key] && locale.messages[key] !== undefined;

  let filter = 'all';
  let query = '';
  let limit = PAGE;

  const list = h('div.selfloc-rows');
  const count = h('div.faint.selfloc-rows-count', { 'aria-live': 'polite' });
  const filters = h('div.cluster', { role: 'group', 'aria-label': t('selfloc.review.title', { language: own }) });
  const search = /** @type {HTMLInputElement} */ (h('input.input', {
    type: 'search', placeholder: t('selfloc.review.search'), 'aria-label': t('selfloc.review.search'), autocomplete: 'off',
    oninput: () => { query = search.value.trim().toLocaleLowerCase(); limit = PAGE; render(); },
  }));

  // Writes are serialised so a quick second correction cannot overtake the first.
  let saving = Promise.resolve();
  const persist = () => {
    locale.updatedAt = Date.now();
    saving = saving.then(async () => { await writeDeviceLocale(db, store, locale, source); }).catch((err) => console.warn('[selfloc] save failed', err));
    return saving;
  };

  /** @param {string} key */
  function row(key) {
    const english = source[key];
    const status = h('div.selfloc-row-status', { role: 'status' });
    const field = /** @type {HTMLTextAreaElement} */ (h('textarea.textarea.selfloc-edit', {
      rows: Math.min(6, Math.max(1, Math.ceil(english.length / 48))),
      lang: tag, dir: 'auto', spellcheck: true,
      'aria-label': t('selfloc.review.translation', { english }),
      placeholder: english,
    }));
    field.value = isDone(key) ? locale.messages[key] : '';
    const mark = h('span.chip.chip-info.selfloc-mine', { hidden: !locale.edited.includes(key) }, t('selfloc.review.filter.edited'));
    field.addEventListener('change', async () => {
      const value = field.value.trim();
      const before = isDone(key) ? locale.messages[key] : '';
      if (value === before) { field.removeAttribute('aria-invalid'); status.textContent = ''; return; }
      const problem = checkEdit(english, value);
      if (problem) {
        field.setAttribute('aria-invalid', 'true');
        const example = [...messageArgs(parseMessage(english))][0];
        status.className = 'selfloc-row-status is-bad';
        status.textContent = t(`selfloc.review.error.${problem}`, { example: example ? `{${example}}` : '{…}' });
        return;
      }
      field.removeAttribute('aria-invalid');
      locale.messages[key] = value;
      locale.sourceOf[key] = english;
      if (!locale.edited.includes(key)) locale.edited.push(key);
      mark.hidden = false;
      i18n.patch(tag, key, value);
      await persist();
      status.className = 'selfloc-row-status is-ok';
      status.textContent = t('selfloc.review.saved');
    });
    return h('div.selfloc-row', [
      h('div.selfloc-row-en', { lang: 'en', dir: 'ltr' }, english),
      field,
      h('div.selfloc-row-foot', [h('code.selfloc-key', { dir: 'ltr' }, key), mark, status]),
    ]);
  }

  function matches(key) {
    if (filter === 'missing' && isDone(key)) return false;
    if (filter === 'edited' && !locale.edited.includes(key)) return false;
    if (!query) return true;
    return key.toLocaleLowerCase().includes(query)
      || source[key].toLocaleLowerCase().includes(query)
      || String(locale.messages[key] ?? '').toLocaleLowerCase().includes(query);
  }

  function render() {
    const shown = keys.filter(matches);
    mount(filters, ['all', 'missing', 'edited'].map((value) => h('button.chip.chip-lg', {
      type: 'button', class: filter === value && 'chip-a', 'aria-pressed': String(filter === value),
      onclick: () => { filter = value; limit = PAGE; render(); },
    }, t(`selfloc.review.filter.${value}`))));
    count.textContent = t('selfloc.review.count', { count: shown.length });
    mount(list, [
      ...shown.slice(0, limit).map(row),
      shown.length > limit
        ? h('button.btn.btn-outline.selfloc-more', { type: 'button', onclick: () => { limit += PAGE; render(); } }, t('selfloc.review.more'))
        : null,
    ]);
  }

  const exportFile = async () => {
    await saving;
    /** @type {Record<string, string>} */
    const out = {};
    for (const key of keys) if (isDone(key)) out[key] = locale.messages[key];
    downloadFile(`${tag}.json`, 'application/json', `${JSON.stringify(out, null, 2)}\n`);
    app.toast(t('common.export.saved', { format: `${tag}.json` }), { tone: 'ok' });
  };

  const sheet = app.openSheet({
    title: t('selfloc.review.title', { language: own }),
    wide: true,
    class: 'sheet-tall',
    body: h('div.stack.selfloc-review', [
      h('div.input-group', [icon('search'), search]),
      filters,
      count,
      list,
    ]),
    foot: [
      h('div.selfloc-export', [
        h('button.btn.btn-outline', { type: 'button', onclick: exportFile }, [icon('download', { class: 'icon-sm' }), t('selfloc.export')]),
        h('div.faint.selfloc-export-hint', t('selfloc.export.hint', { language: own })),
      ]),
      h('button.btn.btn-primary', { type: 'button', onclick: () => sheet.close() }, t('common.done')),
    ],
  });
  render();
  return sheet;
}
