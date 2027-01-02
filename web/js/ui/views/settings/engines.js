/**
 * Settings › Engines & keys: where speech, translation and voice run, which engine does each job, the API keys some of
 * them need (with a real test call), the offline box, on-device language packs and the "keep everything on this
 * device" lock.
 */
import { h, mount } from '../../../core/dom.js';
import { t, i18n, fmt } from '../../../core/i18n.js';
import { store } from '../../../core/store.js';
import { debounce } from '../../../core/util.js';
import { icon } from '../../icons.js';
import { group, switchRow, choiceRow, radioCards, statusChip, whereChip, externalLink, nextId } from './rows.js';

/** Display order of the engines we know by name; anything else the registry lists follows in its own order. */
const ORDER = {
  stt: ['auto', 'webspeech', 'whisper', 'gemini', 'bhashini', 'box'],
  mt: ['google', 'gemini', 'claude', 'bhashini', 'device', 'box'],
  tts: ['browser', 'bhashini', 'box'],
};
const SETTING = { stt: 'engines.stt', mt: 'engines.mt', tts: 'engines.tts' };

/** Used only when engines/registry.js cannot be loaded: the engines of docs/ARCHITECTURE.md, where they run, what they need. */
const FALLBACK = {
  stt: { webspeech: ['google'], whisper: ['device'], gemini: ['gemini', 'gemini'], bhashini: ['bhashini', 'bhashini'], box: ['box', 'box'] },
  mt: { google: ['google'], gemini: ['gemini', 'gemini'], claude: ['anthropic', 'anthropic'], bhashini: ['bhashini', 'bhashini'], device: ['device'], box: ['box', 'box'] },
  tts: { browser: ['device'], bhashini: ['bhashini', 'bhashini'], box: ['box', 'box'] },
};
const HAS = {
  gemini: () => Boolean(store.get('keys.gemini')),
  anthropic: () => Boolean(store.get('keys.anthropic')),
  bhashini: () => Boolean(store.get('keys.bhashiniUser') && store.get('keys.bhashiniKey')),
  box: () => Boolean(store.get('engines.boxUrl')),
  'gemini-token': () => Boolean(store.get('keys.gemini') || store.get('engines.tokenEndpoint')),
};
/** Which control fixes a missing credential. */
const FIX = { gemini: 'keys.gemini', 'gemini-token': 'keys.gemini', anthropic: 'keys.anthropic', bhashini: 'keys.bhashiniUser', box: 'engines.boxUrl' };

const KEY_LINKS = {
  gemini: 'https://aistudio.google.com/apikey',
  anthropic: 'https://console.anthropic.com/settings/keys',
  bhashini: 'https://bhashini.gov.in/ulca/user/register',
};
const TEST_TIMEOUT_MS = 12_000;

/**
 * The typed box address in its saved form, or '' when it cannot be an address. Stricter than the engine's own
 * normalising: some browsers accept a host name with spaces and percent-encode it, which then fails as a request.
 * @param {typeof import('../../../engines/local.js')} local @param {string} typed
 */
function boxAddress(local, typed) {
  if (/\s/.test(typed.trim())) return '';
  const url = local.normalizeBoxUrl(typed);
  try { return url && !new URL(url).hostname.includes('%') ? url : ''; } catch { return ''; }
}

/** On-device translation, optional: named indirectly so this screen loads (and type-checks) in builds without it. */
const MT_DEVICE_MODULE = '../../../engines/mt-device.js';

/** Which of the three engine lists is open; remembered while the app runs. @type {'stt'|'mt'|'tts'} */
let activeKind = 'stt';

/** @param {string} key @param {string} fallback */
const label = (key, fallback) => (i18n.has(key) ? t(key) : fallback);
const engineName = (kind, id) => label(`settings.engines.${kind}.${id}.name`, id);

/** Scroll to a control of this section and focus it. @param {string} sid */
function jumpTo(sid) {
  const el = /** @type {HTMLElement|null} */ (document.querySelector(`.settings [data-sid="${CSS.escape(sid)}"]`));
  if (!el) return;
  const details = el.closest('details');
  if (details) details.open = true;
  el.scrollIntoView({ block: 'center', behavior: store.get('ui.motion') === 'reduced' ? 'auto' : 'smooth' });
  el.focus({ preventScroll: true });
}

export default {
  /** @param {HTMLElement} host @param {{app: typeof import('../../../app.js').app, scope: import('../../../core/dom.js').Scope, route: import('../../../core/router.js').Route, rerender: () => void}} sctx */
  async render(host, sctx) {
    const { app, scope } = sctx;
    // A deep link to one engine list (#/settings/engines?focus=engines.mt) opens that list.
    const wanted = /^engines\.(stt|mt|tts)$/.exec(sctx.route?.query?.get('focus') || '');
    if (wanted) activeKind = /** @type {'stt'|'mt'|'tts'} */ (wanted[1]);
    /** @type {typeof import('../../../engines/registry.js')|null} */
    let registry = null;
    try { registry = await app.engines(); } catch (err) { console.warn('[settings] engine registry unavailable', err); }

    const summary = h('div.settings-route');
    const pickers = h('div.settings-sections');

    // ---- where things run now ----------------------------------------------------------------
    async function renderSummary() {
      if (!summary.firstChild) mount(summary, [h('div.skeleton.settings-route-skeleton')]);
      const route = await app.privacyRoute();
      const a = store.get('langs.a');
      const b = store.get('langs.b');
      const pair = b && b !== 'auto'
        ? t('settings.engines.summary.pair', { a: i18n.langName(a), b: i18n.langName(b) })
        : t('settings.engines.summary.single', { a: i18n.langName(a) });
      const stage = (key, entry, kind) => h('button.settings-stage', {
        type: 'button', dataset: { stage: key },
        onclick: () => {
          showKind(key === 'live' ? 'stt' : key);
          const target = document.getElementById(key === 'live' ? 'settings-lock' : 'settings-engine-pick');
          target?.scrollIntoView({ block: 'start', behavior: store.get('ui.motion') === 'reduced' ? 'auto' : 'smooth' });
          /** @type {HTMLElement|null} */ (pickers.querySelector('[role="tab"][aria-selected="true"]'))?.focus({ preventScroll: true });
        },
      }, [
        h('span.settings-stage-label', [icon(key === 'stt' ? 'ear' : key === 'mt' ? 'languages' : key === 'tts' ? 'volume' : 'zap', { class: 'icon-sm' }), h('span', t(`privacy.stage.${key}`))]),
        entry
          ? h('span.settings-stage-engine', label(`settings.engines.${kind}.${entry.id}.name`, label(`settings.engines.live.${entry.id}.name`, entry.id)))
          : h('span.settings-stage-engine.muted', t(key === 'tts' && !store.get('audio.speak') ? 'settings.engines.summary.silent' : 'settings.engines.summary.none')),
        entry ? whereChip(entry.where) : null,
        h('span.settings-stage-change', [h('span', t('settings.engines.summary.change')), icon('chevron-right', { class: 'icon-sm flip-rtl' })]),
      ]);
      let stages;
      if (!route) stages = [h('p.muted', t('settings.engines.summary.unknown'))];
      else if (route.stt && route.mt && route.tts && route.stt.id === route.mt.id && route.mt.id === route.tts.id) stages = [stage('live', route.stt, 'live')];
      else stages = [stage('stt', route.stt, 'stt'), stage('mt', route.mt, 'mt'), stage('tts', route.tts, 'tts')];
      const places = route ? [...new Set([route.stt, route.mt, route.tts].filter(Boolean).map((entry) => entry.where))] : [];
      const local = places.length > 0 && places.every((where) => where === 'device' || where === 'box');
      mount(summary, [h('div.card.card-tint.settings-route-card', [
        h('div.settings-route-head', [
          h('div.settings-route-top', [
            h('div.h-label', t('settings.engines.summary.title')),
            route ? statusChip(local ? 'ok' : 'info', local ? 'shield' : 'cloud', t(local ? 'settings.engines.summary.local' : 'settings.engines.summary.cloud')) : null,
          ]),
          h('div.settings-route-pair', pair),
        ]),
        h('div.settings-stages', stages),
      ])]);
    }

    // ---- pickers -----------------------------------------------------------------------------
    /**
     * One row per engine for the current language pair: the registry's verdict for each direction, worst first.
     * @param {'stt'|'mt'|'tts'} kind
     * @returns {Array<{id: string, where: string, usable: boolean, reason: string|null, missing: string[], lang?: string}>}
     */
    function statuses(kind) {
      const a = store.get('langs.a') || 'en';
      const b = store.get('langs.b') || 'auto';
      const both = b !== 'auto';
      const sets = kind === 'stt' ? [{ lang: a, need: 'listen' }, ...(both ? [{ lang: b, need: 'listen' }] : [])]
        : kind === 'mt' ? [{ lang: b, tgt: a }, ...(both ? [{ lang: a, tgt: b }] : [])]
          : [{ lang: a }, ...(both ? [{ lang: b }] : [])];
      if (!registry) {
        return Object.entries(FALLBACK[kind]).map(([id, [where, need]]) => {
          const missing = need && !HAS[need]() ? [need] : [];
          const blocked = store.get('privacy.localOnly') && where !== 'device' && where !== 'box';
          const reason = blocked ? 'local-only' : missing.length ? 'key-missing' : null;
          return { id, where, usable: !reason, reason, missing };
        });
      }
      const results = sets.map((opts) => ({ opts, rows: registry.engineStatus(kind, store, /** @type {any} */ (opts)) }));
      return results[0].rows.map((row) => {
        for (const { opts, rows } of results) {
          const other = rows.find((candidate) => candidate.id === row.id);
          if (other?.reason) return { ...other, lang: opts.lang === 'auto' ? undefined : opts.lang };
        }
        return row;
      });
    }

    /** Why an engine cannot be used, in plain words, with the way forward when there is one. */
    function reasonNode(kind, row) {
      switch (row.reason) {
        case 'key-missing':
          return statusChip('warn', row.missing[0] === 'box' ? 'box' : 'key', t(row.missing[0] === 'box' ? 'settings.engines.reason.boxMissing' : 'settings.engines.reason.keyMissing'));
        case 'unsupported-language':
          return statusChip('warn', 'alert', kind === 'mt' || !row.lang
            ? t('settings.engines.reason.pair')
            : t('settings.engines.reason.language', { language: i18n.langName(row.lang) }));
        case 'local-only': return statusChip('plain', 'lock', t('settings.engines.reason.localOnly'));
        case 'unsupported-mode': return statusChip('plain', 'info', t('settings.engines.reason.mode'));
        case 'not-available': return statusChip('plain', 'info', t('settings.engines.reason.notAvailable'));
        default: return statusChip('ok', 'check', t('settings.engines.reason.ready'));
      }
    }

    /** @param {'stt'|'mt'|'tts'} kind */
    function picker(kind) {
      const rows = statuses(kind);
      const known = ORDER[kind];
      rows.sort((x, y) => (known.indexOf(x.id) + 1 || 99) - (known.indexOf(y.id) + 1 || 99));
      const chosen = store.get(SETTING[kind]);
      const explained = registry ? (() => { try { return registry.explain(kind, store, /** @type {any} */ (kind === 'mt' ? { lang: store.get('langs.b'), tgt: store.get('langs.a') } : { lang: store.get('langs.a') })); } catch { return null; } })() : null;

      const options = [];
      if (kind === 'stt') {
        options.push({
          value: 'auto',
          content: engineCard(kind, 'auto', [
            statusChip('info', 'sparkles', t('settings.engines.recommended')),
            explained?.resolved ? h('span.settings-engine-using', t('settings.engines.using', { engine: engineName(kind, explained.resolved) })) : null,
          ]),
        });
      }
      for (const row of rows) {
        // Engines this browser cannot run at all, or that the lock forbids, cannot be chosen; a missing key can be fixed.
        const disabled = row.reason === 'not-available' || row.reason === 'local-only';
        const need = row.reason === 'key-missing' ? row.missing[0] : '';
        const fix = need && FIX[need] ? h('button.btn.btn-sm.btn-outline', { type: 'button', dataset: { fix: FIX[need] }, onclick: () => jumpTo(FIX[need]) }, [
          icon(need === 'box' ? 'box' : 'key', { class: 'icon-sm' }),
          h('span', t(need === 'box' ? 'settings.engines.reason.addBox' : 'settings.engines.reason.addKey')),
        ]) : null;
        options.push({
          value: row.id, disabled,
          content: engineCard(kind, row.id, [whereChip(row.where), reasonNode(kind, row)]),
          after: kind === 'stt' && row.id === 'whisper' && chosen === 'whisper' ? whisperModels() : fix,
        });
      }
      if (!options.some((option) => option.value === chosen)) {
        // A saved choice that this build does not know (an engine that did not load): show it, so it can be changed.
        options.push({ value: chosen, disabled: true, content: engineCard(kind, chosen, [statusChip('warn', 'alert', t('settings.engines.reason.notAvailable'))]) });
      }

      const fallbackNote = explained && explained.fallback && explained.resolved
        ? h('div.banner.banner-warn.settings-fallback', { role: 'status' }, [icon('info'), h('div', t('settings.engines.fallback', {
          chosen: engineName(kind, chosen), engine: engineName(kind, explained.resolved),
        }))]) : null;

      return [
        h('p.settings-group-hint', t(`settings.engines.${kind}.hint`)),
        radioCards({
          label: t(`settings.engines.${kind}.title`), value: chosen, sid: SETTING[kind], class: 'settings-engines',
          options,
          onChange: (id) => store.set(SETTING[kind], id),
        }),
        fallbackNote,
      ];
    }

    function engineCard(kind, id, badges) {
      return [
        h('span.settings-engine-name', engineName(kind, id)),
        h('span.settings-engine-hint', label(`settings.engines.${kind}.${id}.hint`, t('settings.engines.unknownHint'))),
        h('span.settings-engine-badges', badges),
      ];
    }

    /** Size/accuracy choice for the on-device speech model, shown under its card once it is chosen. */
    function whisperModels() {
      const current = store.get('engines.whisperModel');
      return h('div.settings-whisper', [
        h('span.small.muted', t('settings.engines.whisper.title')),
        h('div.seg', { role: 'group', 'aria-label': t('settings.engines.whisper.title'), dataset: { sid: 'engines.whisperModel' } },
          ['tiny', 'base', 'small'].map((model) => h('button', {
            type: 'button', 'aria-pressed': String(model === current),
            onclick: () => store.set('engines.whisperModel', model),
          }, t(`settings.engines.whisper.${model}`)))),
      ]);
    }

    /** One step at a time: the three lists are long, and the summary above already shows all three choices. */
    function renderPickers() {
      const active = /** @type {HTMLElement|null} */ (document.activeElement);
      const sid = pickers.contains(active) ? /** @type {HTMLElement|null} */ (active.closest('[data-sid]'))?.dataset.sid : '';
      const kinds = /** @type {const} */ (['stt', 'mt', 'tts']);
      const panelId = 'settings-engine-panel';
      const tabs = h('div.tabs.settings-engine-tabs', { role: 'tablist', 'aria-label': t('settings.engines.pick.title') }, kinds.map((kind) => h('button.tab', {
        type: 'button', role: 'tab', id: `settings-engine-tab-${kind}`, 'aria-selected': String(kind === activeKind), 'aria-controls': panelId,
        tabindex: kind === activeKind ? '0' : '-1', dataset: { kind },
        onclick: () => showKind(kind, true),
      }, [icon(kind === 'stt' ? 'ear' : kind === 'mt' ? 'languages' : 'volume', { class: 'icon-sm' }), h('span', t(`settings.engines.${kind}.title`))])));
      tabs.addEventListener('keydown', (event) => {
        const rtl = getComputedStyle(tabs).direction === 'rtl';
        const step = event.key === (rtl ? 'ArrowLeft' : 'ArrowRight') ? 1 : event.key === (rtl ? 'ArrowRight' : 'ArrowLeft') ? -1 : 0;
        if (!step) return;
        event.preventDefault();
        showKind(kinds[(kinds.indexOf(activeKind) + step + kinds.length) % kinds.length], true);
      });
      mount(pickers, [group({ title: t('settings.engines.pick.title'), hint: t('settings.engines.pick.hint'), id: 'settings-engine-pick' }, [
        tabs,
        h('div.settings-engine-panel', { role: 'tabpanel', id: panelId, 'aria-labelledby': `settings-engine-tab-${activeKind}`, dataset: { kind: activeKind } }, picker(activeKind)),
      ])]);
      if (sid) /** @type {HTMLElement|null} */ (pickers.querySelector(`[data-sid="${CSS.escape(sid)}"] [aria-checked="true"]`))?.focus({ preventScroll: true });
    }

    /** @param {'stt'|'mt'|'tts'} kind @param {boolean} [focus] */
    function showKind(kind, focus) {
      activeKind = kind;
      renderPickers();
      if (focus) /** @type {HTMLElement|null} */ (pickers.querySelector(`[role="tab"][data-kind="${kind}"]`))?.focus({ preventScroll: true });
    }

    // ---- lock + mode -------------------------------------------------------------------------
    const lock = group({ title: t('settings.engines.lock.group'), id: 'settings-lock', class: 'settings-lock' }, [
      h('div.list', [
        switchRow({
          title: t('settings.engines.lock.title'), hint: t('settings.engines.lock.hint'), path: 'privacy.localOnly', icon: 'lock',
        }),
      ]),
      choiceRow({
        title: t('settings.engines.mode.title'), hint: t('settings.engines.mode.hint'), path: 'engines.mode',
        options: [
          { value: 'chunked', label: t('settings.engines.mode.chunked'), icon: 'converse', hint: t('settings.engines.mode.chunkedHint') },
          { value: 'realtime', label: t('settings.engines.mode.realtime'), icon: 'zap', hint: t('settings.engines.mode.realtimeHint') },
        ],
      }),
    ]);

    // ---- keys --------------------------------------------------------------------------------
    const keys = group({ title: t('settings.keys.title'), hint: t('settings.keys.hint'), id: 'settings-keys' }, [
      h('div.banner.banner-ok.settings-keys-promise', [icon('shield'), h('div', t('settings.keys.promise'))]),
      providerCard(app, scope, {
        id: 'gemini', fields: [{ path: 'keys.gemini', label: t('settings.keys.gemini.label'), placeholder: 'AIza…' }],
        test: () => testGemini(store.get('keys.gemini')),
      }),
      providerCard(app, scope, {
        id: 'anthropic', fields: [{ path: 'keys.anthropic', label: t('settings.keys.anthropic.label'), placeholder: 'sk-ant-…' }],
        test: () => testAnthropic(store.get('keys.anthropic')),
      }),
      providerCard(app, scope, {
        id: 'bhashini', fields: [
          { path: 'keys.bhashiniUser', label: t('settings.keys.bhashini.user'), placeholder: '', plain: true },
          { path: 'keys.bhashiniKey', label: t('settings.keys.bhashini.key'), placeholder: '' },
        ],
        test: () => testBhashini(store.get('keys.bhashiniUser'), store.get('keys.bhashiniKey')),
      }),
      h('div.list', [switchRow({
        title: t('settings.keys.remember.title'), hint: t('settings.keys.remember.hint'), path: 'privacy.rememberKeys', icon: 'key',
      })]),
    ]);

    // ---- offline box + packs + advanced ------------------------------------------------------
    const box = boxGroup(app, scope);
    const packs = h('div.settings-packs-host');
    const renderPacks = () => packsGroup(app, scope).then((node) => mount(packs, node ? [node] : []));
    const advanced = advancedGroup();

    const refresh = debounce(() => { renderSummary(); renderPickers(); }, 120);
    scope.add(store.subscribe('engines', refresh));
    scope.add(store.subscribe('keys', refresh));
    scope.add(store.subscribe('privacy', refresh));
    scope.add(store.subscribe('audio.speak', refresh));
    scope.add(store.subscribe('langs', () => { refresh(); renderPacks(); }));
    scope.add(() => /** @type {any} */ (refresh).cancel?.());

    renderPickers();
    mount(host, [summary, lock, pickers, keys, box, packs, advanced]);
    renderSummary();
    renderPacks();
  },
};

// ---------------------------------------------------------------------------------------------
// API keys
// ---------------------------------------------------------------------------------------------

/**
 * One provider: its key field(s), a test that makes the cheapest authenticated request, and where to get a key.
 * @param {typeof import('../../../app.js').app} app
 * @param {import('../../../core/dom.js').Scope} scope
 * @param {{id: 'gemini'|'anthropic'|'bhashini', fields: Array<{path: string, label: string, placeholder: string, plain?: boolean}>,
 *   test: () => Promise<TestResult>}} opts
 */
function providerCard(app, scope, opts) {
  const provider = t(`privacy.where.${opts.id}`);
  const filled = () => opts.fields.every((field) => Boolean(store.get(field.path)));
  const state = h('span.settings-key-state');
  const result = h('div.settings-test-result', { role: 'status', 'aria-live': 'polite' });
  const testBtn = /** @type {HTMLButtonElement} */ (h('button.btn.btn-outline.btn-sm', { type: 'button', dataset: { test: opts.id } }, [icon('zap', { class: 'icon-sm' }), h('span', t('settings.keys.test'))]));

  const paintState = () => {
    mount(state, [filled() ? statusChip('ok', 'check', t('settings.keys.saved')) : statusChip('plain', 'key', t('settings.keys.notSet'))]);
    testBtn.disabled = !filled();
  };
  let running = 0;
  testBtn.addEventListener('click', async () => {
    const mine = ++running;
    testBtn.disabled = true;
    mount(result, [h('span.settings-test-line', [h('span.spinner'), h('span', t('settings.keys.testing', { provider }))])]);
    const outcome = await opts.test();
    if (mine !== running) return;
    testBtn.disabled = !filled();
    mount(result, [testLine(outcome, provider)]);
  });
  // Typing a different key for THIS provider makes its last verdict stale; another provider's key does not.
  const stale = () => { running += 1; paintState(); if (result.firstChild) mount(result, []); };
  for (const field of opts.fields) scope.add(store.subscribe(field.path, stale));
  paintState();

  return h('div.settings-provider', { dataset: { provider: opts.id } }, [
    h('div.settings-provider-head', [
      h('div.grow', [
        h('div.row-title', provider),
        h('div.row-sub', t(`settings.keys.${opts.id}.hint`)),
      ]),
      state,
    ]),
    ...opts.fields.map((field) => secretField(app, field)),
    h('div.settings-provider-foot', [
      testBtn,
      externalLink(KEY_LINKS[opts.id], t('settings.keys.where')),
    ]),
    result,
    h('p.settings-provider-note', t('settings.keys.sentOnly', { provider })),
  ]);
}

/**
 * A key field: hidden by default, with show/hide and paste.
 * @param {typeof import('../../../app.js').app} app
 * @param {{path: string, label: string, placeholder: string, plain?: boolean}} field  plain: an identifier, not a secret
 */
function secretField(app, field) {
  const id = nextId('key');
  const input = /** @type {HTMLInputElement} */ (h('input.input.settings-key-input', {
    id, type: field.plain ? 'text' : 'password', value: store.get(field.path) || '', placeholder: field.placeholder,
    autocomplete: 'off', autocapitalize: 'off', spellcheck: false, dir: 'ltr', inputMode: 'text',
    dataset: { sid: field.path },
    oninput: () => store.set(field.path, input.value.trim()),
  }));
  input.setAttribute('autocorrect', 'off');
  input.setAttribute('data-1p-ignore', '');
  const eye = field.plain ? null : h('button.btn.btn-ghost.btn-icon.btn-sm', {
    type: 'button', 'aria-pressed': 'false', 'aria-label': t('settings.keys.show'), title: t('settings.keys.show'),
    onclick: (event) => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      const button = /** @type {HTMLElement} */ (event.currentTarget);
      button.setAttribute('aria-pressed', String(show));
      button.setAttribute('aria-label', t(show ? 'settings.keys.hide' : 'settings.keys.show'));
      button.title = t(show ? 'settings.keys.hide' : 'settings.keys.show');
    },
  }, [icon('eye')]);
  const paste = navigator.clipboard?.readText ? h('button.btn.btn-ghost.btn-sm', {
    type: 'button',
    onclick: async () => {
      try {
        const text = (await navigator.clipboard.readText()).trim();
        if (!text) { app.toast(t('settings.keys.pasteEmpty')); return; }
        input.value = text;
        store.set(field.path, text);
        input.focus();
      } catch {
        app.toast(t('settings.keys.pasteBlocked'), { tone: 'bad' });
        input.focus();
      }
    },
  }, t('settings.keys.paste')) : null;
  return h('div.field.settings-key', [
    h('label.label', { for: id }, field.label),
    h('div.settings-key-row', [input, eye, paste]),
  ]);
}

/**
 * @typedef {Object} TestResult
 * @property {'ok'|'invalid'|'limited'|'provider'|'offline'|'unreachable'|'timeout'} verdict
 * @property {number} ms          round-trip time
 * @property {number} [status]    HTTP status, when the provider answered
 * @property {string} [detail]    the provider's own words (English, untranslated)
 */

/** @param {TestResult} outcome @param {string} provider */
function testLine(outcome, provider) {
  const time = fmt.unit(Math.max(1, Math.round(outcome.ms)), 'millisecond', { maximumFractionDigits: 0 });
  const ok = outcome.verdict === 'ok';
  const tone = ok ? 'ok' : outcome.verdict === 'limited' ? 'warn' : 'bad';
  return h(`div.banner.banner-${tone}.settings-test-banner`, { dataset: { verdict: outcome.verdict } }, [
    icon(ok ? 'check-circle' : 'alert'),
    h('div', [
      h('div.strong', t(`settings.keys.result.${outcome.verdict}`, { provider, time })),
      outcome.detail ? h('div.small.settings-provider-msg', { lang: 'en', dir: 'auto' }, outcome.detail) : null,
    ]),
  ]);
}

/**
 * Run one authenticated request and turn whatever happens into a verdict.
 * @param {(signal: AbortSignal) => Promise<Response>} request
 * @param {(status: number, body: any) => TestResult['verdict']} [judge]  overrides the default reading of a status
 * @returns {Promise<TestResult>}
 */
async function probe(request, judge) {
  const started = performance.now();
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, TEST_TIMEOUT_MS);
  try {
    const response = await request(controller.signal);
    let body = null;
    try { body = await response.json(); } catch { /* no JSON body */ }
    const ms = performance.now() - started;
    const said = body?.error?.message || body?.message || (typeof body?.error === 'string' ? body.error : '');
    const detail = typeof said === 'string' ? clip(said, 240) : '';
    const status = response.status;
    const verdict = judge?.(status, body)
      || (response.ok ? 'ok' : status === 429 ? 'limited' : status === 400 || status === 401 || status === 403 ? 'invalid' : 'provider');
    return { verdict, ms, status, detail: verdict === 'ok' ? '' : detail };
  } catch {
    const ms = performance.now() - started;
    return { verdict: timedOut ? 'timeout' : navigator.onLine === false ? 'offline' : 'unreachable', ms };
  } finally {
    clearTimeout(timer);
  }
}

/** Shorten a provider's message without cutting a character in half. @param {string} text @param {number} max */
function clip(text, max) {
  const clean = text.replace(/\s+/g, ' ').trim();
  try {
    const graphemes = Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(clean), (part) => part.segment);
    return graphemes.length > max ? `${graphemes.slice(0, max).join('')}…` : clean;
  } catch {
    const points = Array.from(clean);
    return points.length > max ? `${points.slice(0, max).join('')}…` : clean;
  }
}

/** Gemini: list one model. Free, needs a valid key. @param {string} key */
async function testGemini(key) {
  const base = await import('../../../engines/llm.js').then((mod) => mod.GEMINI_BASE_URL, () => 'https://generativelanguage.googleapis.com/v1beta');
  return probe((signal) => fetch(`${base}/models?pageSize=1`, { headers: { 'x-goog-api-key': key }, signal }));
}

/** Anthropic: list one model. Free, needs a valid key. @param {string} key */
async function testAnthropic(key) {
  const llm = await import('../../../engines/llm.js').catch(() => null);
  const url = new URL(llm?.ANTHROPIC_URL || 'https://api.anthropic.com/v1/messages');
  return probe((signal) => fetch(`${url.origin}/v1/models?limit=1`, {
    headers: {
      'x-api-key': key,
      'anthropic-version': llm?.ANTHROPIC_VERSION || '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    signal,
  }));
}

/** Bhashini: ask for the translation pipeline configuration (the authenticated step every call starts with). */
async function testBhashini(user, key) {
  const mod = await import('../../../engines/bhashini.js').catch(() => null);
  const url = mod?.BHASHINI_CONFIG_URL || 'https://meity-auth.ulcacontrib.org/ulca/apis/v0/model/getModelsPipeline';
  const pipelineId = mod?.BHASHINI_PIPELINE_ID || '64392f96daac500b55c543cd';
  return probe((signal) => fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', userID: user, ulcaApiKey: key },
    body: JSON.stringify({
      pipelineTasks: [{ taskType: 'translation', config: { language: { sourceLanguage: 'en', targetLanguage: 'hi' } } }],
      pipelineRequestConfig: { pipelineId },
    }),
    signal,
  }), (status, body) => (status >= 200 && status < 300 && !body?.pipelineInferenceAPIEndPoint ? 'invalid' : undefined));
}

// ---------------------------------------------------------------------------------------------
// Offline box
// ---------------------------------------------------------------------------------------------

/** @param {typeof import('../../../app.js').app} app @param {import('../../../core/dom.js').Scope} scope */
function boxGroup(app, scope) {
  const id = nextId('box');
  const result = h('div.settings-box-result', { role: 'status', 'aria-live': 'polite' });
  const input = /** @type {HTMLInputElement} */ (h('input.input', {
    id, type: 'url', inputMode: 'url', value: store.get('engines.boxUrl') || '', placeholder: 'http://l10n-box.local:8642',
    autocomplete: 'off', autocapitalize: 'off', spellcheck: false, dir: 'ltr', dataset: { sid: 'engines.boxUrl' },
    'aria-describedby': `${id}-hint`,
    // Only a well-formed address (or none) is ever saved: engines would otherwise try to reach whatever was typed.
    onchange: async () => {
      const typed = input.value.trim();
      const local = await import('../../../engines/local.js').catch(() => null);
      const url = typed && local ? boxAddress(local, typed) : '';
      if (!typed || url) store.set('engines.boxUrl', url);
    },
    onkeydown: (event) => { if (event.key === 'Enter') { event.preventDefault(); connect(); } },
  }));
  const connectBtn = /** @type {HTMLButtonElement} */ (h('button.btn.btn-primary', { type: 'button', dataset: { action: 'box-connect' }, onclick: () => connect() }, t('settings.box.connect')));
  const findBtn = /** @type {HTMLButtonElement} */ (h('button.btn.btn-outline', { type: 'button', dataset: { action: 'box-find' }, onclick: () => find() }, [icon('search', { class: 'icon-sm' }), h('span', t('settings.box.find'))]));
  let run = 0;
  scope.add(() => { run += 1; });

  const busy = (on, text) => {
    connectBtn.disabled = on;
    findBtn.disabled = on;
    if (on) mount(result, [h('span.settings-test-line', [h('span.spinner'), h('span', text)])]);
  };
  const fail = (title, hints) => mount(result, [h('div.banner.banner-bad', { dataset: { box: 'failed' } }, [
    icon('alert'),
    h('div', [h('div.strong', title), hints.length ? h('ul.settings-hints', hints.map((hint) => h('li', hint))) : null]),
  ])]);

  async function connect() {
    const mine = ++run;
    const local = await import('../../../engines/local.js').catch(() => null);
    if (mine !== run) return;
    const typed = input.value.trim();
    if (!typed) { fail(t('settings.box.empty'), [t('settings.box.emptyHint')]); input.focus(); return; }
    const url = local ? boxAddress(local, typed) : typed;
    if (!url) { fail(t('settings.box.badAddress'), [t('settings.box.emptyHint')]); input.focus(); return; }
    if (!local) { fail(t('settings.box.noClient'), []); return; }
    input.value = url;
    store.set('engines.boxUrl', url);
    busy(true, t('settings.box.connecting'));
    const access = local.networkAccess(url);
    const boxClient = local.createBox({ baseUrl: url });
    const health = await boxClient.health();
    if (mine !== run) return;
    busy(false, '');
    if (!health.ok) {
      const hints = [];
      if (navigator.onLine === false) hints.push(t('settings.box.hint.offline'));
      if (access.mixedContent) hints.push(t('settings.box.hint.mixed'));
      if (health.reason === 'timeout') hints.push(t('settings.box.hint.timeout'));
      hints.push(t('settings.box.hint.network'), t('settings.box.hint.address'));
      if (!access.sameOrigin && !access.mixedContent) hints.push(t('settings.box.hint.cors'));
      fail(health.code === 'bad-response' ? t('settings.box.notABox') : t('settings.box.unreachable', { url }), hints);
      return;
    }
    /** @type {any} */
    let info = null;
    try { info = await boxClient.info(); } catch { /* health answered: show what we have */ }
    if (mine !== run) return;
    const time = fmt.unit(Math.max(1, health.latencyMs), 'millisecond', { maximumFractionDigits: 0 });
    const langs = (list) => t('common.count.languages', { count: Array.isArray(list) ? list.length : 0 });
    mount(result, [h('div.banner.banner-ok.settings-box-ok', { dataset: { box: 'ok' } }, [
      icon('check-circle'),
      h('div.grow', [
        h('div.strong', t('settings.box.connected', { name: info?.name || url, time })),
        info ? h('dl.settings-box-facts', [
          fact(t('privacy.stage.stt'), info.stt?.engine, langs(info.stt?.languages)),
          fact(t('privacy.stage.mt'), info.mt?.engine, langs(info.mt?.languages)),
          fact(t('privacy.stage.tts'), info.tts?.engine, langs(info.tts?.languages)),
          info.version ? fact(t('settings.box.version'), info.version, '') : null,
        ]) : null,
        health.busy ? h('div.small.muted', t('settings.box.busy')) : null,
      ]),
    ])]);
  }

  async function find() {
    const mine = ++run;
    const local = await import('../../../engines/local.js').catch(() => null);
    if (mine !== run) return;
    if (!local) { fail(t('settings.box.noClient'), []); return; }
    busy(true, t('settings.box.finding'));
    let found = null;
    try { found = await local.discover(local.boxCandidates(input.value.trim())); } catch { found = null; }
    if (mine !== run) return;
    busy(false, '');
    if (!found) { fail(t('settings.box.notFound'), [t('settings.box.hint.network'), t('settings.box.hint.type')]); return; }
    input.value = found;
    connect();
  }

  const fact = (name, engine, detail) => h('div', [h('dt', name), h('dd', [engine ? h('span.mono', { dir: 'ltr' }, String(engine)) : null, detail ? h('span.muted', detail) : null])]);

  return group({ title: t('settings.box.title'), hint: t('settings.box.hint'), id: 'settings-box' }, [
    h('div.field', [
      h('label.label', { for: id }, t('settings.box.address')),
      h('div.settings-box-row', [input, connectBtn, findBtn]),
      h('div.hint', { id: `${id}-hint` }, t('settings.box.addressHint')),
    ]),
    result,
  ]);
}

// ---------------------------------------------------------------------------------------------
// On-device language packs
// ---------------------------------------------------------------------------------------------

/**
 * Speech packs (engines/stt-webspeech.js onDevice / installOnDevice) and translation packs
 * (engines/mt-device.js status / download) for the two current languages.
 * @param {typeof import('../../../app.js').app} app @param {import('../../../core/dom.js').Scope} scope
 */
async function packsGroup(app, scope) {
  const a = store.get('langs.a') || 'en';
  const b = store.get('langs.b') || '';
  const langs = [a, ...(b && b !== 'auto' && b !== a ? [b] : [])];
  const [speech, device] = await Promise.all([
    import('../../../engines/stt-webspeech.js').catch(() => null),
    import(MT_DEVICE_MODULE).catch(() => null),
  ]);
  const list = h('div.list');

  /**
   * @param {{title: string, lang?: string, status: () => Promise<string>, install?: (onProgress: (ratio: number) => void) => Promise<any>}} pack
   */
  const packRow = (pack) => {
    const state = h('div.settings-pack-state');
    const row = h('div.row.settings-row.settings-pack', [
      h('div.avatar-mark', [icon('download')]),
      h('div.row-main', [h('div.row-title', pack.title), h('div.row-sub', t('settings.packs.rowHint'))]),
      state,
    ]);
    /** @param {string} status @param {number} [ratio] */
    const paint = (status, ratio) => {
      if (status === 'available') mount(state, [statusChip('ok', 'check', t('settings.packs.ready'))]);
      else if (status === 'downloading') {
        mount(state, [h('div.settings-pack-progress', [
          h('div.progress', { role: 'progressbar', 'aria-label': pack.title, 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': ratio == null ? null : String(Math.round(ratio * 100)) },
            [h('div.progress-fill', { style: { inlineSize: `${Math.round((ratio ?? 0.05) * 100)}%` } })]),
          h('span.small.muted.tnum', ratio == null ? t('settings.packs.downloading') : fmt.percent(ratio)),
        ])]);
      } else if (status === 'downloadable' && pack.install) {
        mount(state, [h('button.btn.btn-outline.btn-sm', {
          type: 'button',
          onclick: async () => {
            paint('downloading');
            try {
              await pack.install((ratio) => paint('downloading', ratio));
              paint(await pack.status());
            } catch (err) {
              paint('downloadable');
              app.toast(app.errorText(err), { tone: 'bad' });
            }
          },
        }, [icon('download', { class: 'icon-sm' }), h('span', t('common.download'))])]);
      } else mount(state, [statusChip('plain', 'info', t('settings.packs.unavailable'))]);
    };
    mount(state, [h('span.spinner')]);
    pack.status().then((status) => paint(status), () => paint('unavailable'));
    return row;
  };

  const rows = [];
  if (speech?.onDevice) {
    for (const lang of langs) {
      rows.push(packRow({
        title: t('settings.packs.speech', { language: i18n.langName(lang) }),
        status: () => speech.onDevice(lang),
        install: speech.installOnDevice ? () => speech.installOnDevice(lang) : undefined,
      }));
    }
  }
  const mt = /** @type {any} */ (device);
  if (mt && typeof mt.status === 'function' && langs.length === 2) {
    for (const [src, tgt] of [[b, a], [a, b]]) {
      const read = async () => {
        const answer = await mt.status(src, tgt);
        return typeof answer === 'string' ? answer : answer?.state || answer?.status || 'unavailable';
      };
      const download = mt.download || mt.install;
      rows.push(packRow({
        title: t('settings.packs.translation', { from: i18n.langName(src), to: i18n.langName(tgt) }),
        status: read,
        install: typeof download === 'function'
          ? (onProgress) => download(src, tgt, { onProgress: (info) => onProgress(typeof info === 'number' ? info : info?.progress ?? (info?.total ? info.loaded / info.total : undefined)) })
          : undefined,
      }));
    }
  }
  if (!rows.length) {
    rows.push(h('div.row.settings-row', [
      h('div.avatar-mark', [icon('info')]),
      h('div.row-main', [h('div.row-title', t('settings.packs.none')), h('div.row-sub', t('settings.packs.noneHint'))]),
    ]));
  }
  mount(list, rows);
  return group({ title: t('settings.packs.title'), hint: t('settings.packs.hint'), id: 'settings-packs' }, [list]);
}

// ---------------------------------------------------------------------------------------------
// Advanced
// ---------------------------------------------------------------------------------------------

function advancedGroup() {
  const defaults = { liveModel: '', geminiModel: '', claudeModel: '' };
  /** @param {string} path @param {string} name @param {string} hint @param {string} placeholder @param {string} [type] */
  const textField = (path, name, hint, placeholder, type = 'text') => {
    const id = nextId('adv');
    const input = /** @type {HTMLInputElement} */ (h('input.input', {
      id, type, value: store.get(path) || '', placeholder, autocomplete: 'off', autocapitalize: 'off', spellcheck: false, dir: 'ltr',
      dataset: { sid: path }, 'aria-describedby': `${id}-hint`,
      onchange: () => store.set(path, input.value.trim()),
    }));
    return { input, el: h('div.field', [h('label.label', { for: id }, name), input, h('div.hint', { id: `${id}-hint` }, hint)]) };
  };
  const token = textField('engines.tokenEndpoint', t('settings.advanced.token'), t('settings.advanced.tokenHint'), 'https://example.com/token', 'url');
  const live = textField('engines.liveModel', t('settings.advanced.liveModel'), t('settings.advanced.modelHint'), defaults.liveModel);
  const gemini = textField('engines.geminiModel', t('settings.advanced.geminiModel'), t('settings.advanced.modelHint'), defaults.geminiModel);
  const claude = textField('engines.claudeModel', t('settings.advanced.claudeModel'), t('settings.advanced.modelHint'), defaults.claudeModel);
  // The engines know their own defaults: show them as the placeholder once the modules have loaded.
  import('../../../engines/llm.js').then((llm) => {
    if (llm.GEMINI_MODEL) gemini.input.placeholder = llm.GEMINI_MODEL;
    if (llm.CLAUDE_MODEL) claude.input.placeholder = llm.CLAUDE_MODEL;
  }).catch(() => {});
  import('../../../engines/realtime.js').then((rt) => { if (rt.DEFAULT_MODEL) live.input.placeholder = rt.DEFAULT_MODEL; }).catch(() => {});

  return h('details.card.settings-group.settings-advanced', { id: 'settings-advanced' }, [
    h('summary', [
      h('div.grow', [h('div.h-section', t('settings.advanced.title')), h('div.settings-group-hint', t('settings.advanced.hint'))]),
      icon('chevron-down', { class: 'settings-advanced-chevron' }),
    ]),
    h('div.settings-advanced-body', [token.el, live.el, gemini.el, claude.el]),
  ]);
}
