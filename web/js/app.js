/**
 * App services shared by every view: settings, i18n, language registry, database, locale preferences,
 * session factory, audio router, wake lock. Views receive this object as `ctx.app`.
 */
import { store } from './core/store.js';
import { i18n, t } from './core/i18n.js';
import { router } from './core/router.js';
import { regionOf, deviceTimeZone } from './core/util.js';
import { toast } from './ui/toast.js';
import { openSheet, confirmSheet } from './ui/sheet.js';
import { listDeviceLocales, readDeviceLocale, freshMessages } from './core/devicelocales.js';

/** Query flags (e.g. ?demo for scripted sessions, ?rtEndpoint= for tests). */
const query = new URLSearchParams(typeof location !== 'undefined' ? location.search : '');

export const app = {
  store, i18n, router, toast, openSheet,
  confirm: confirmSheet,
  query,
  /** @type {typeof import('./core/languages.js')|null} */
  langs: null,
  /** @type {typeof import('./l10n/adapt.js')|null} */
  adapt: null,
  /** @type {Promise<any>} resolves to a db handle (IndexedDB or in-memory fallback) */
  db: null,
  /** FX rates for currency localisation; refreshed in the background. */
  rates: null,
  /** True when sessions should be scripted demos (no microphone or keys). */
  demo: query.has('demo'),

  /** Region used for formatting and unit conventions: the explicit setting, else the browser's. */
  region() {
    return store.get('locale.region') || regionOf(navigator.language) || regionOf(store.get('langs.a') || 'en') || 'US';
  },

  /**
   * How the device owner wants quantities expressed.
   * @returns {import('./types.js').LocalePrefs}
   */
  prefs() {
    const lang = store.get('langs.a') || 'en';
    const timeZone = store.get('locale.timeZone') === 'auto' ? deviceTimeZone() : store.get('locale.timeZone');
    const locale = this.langs ? this.langs.localeFor(lang, this.region()) : `${lang}-${this.region()}`;
    /** @type {import('./types.js').LocalePrefs} */
    const prefs = this.adapt
      ? this.adapt.defaultPrefs(locale, timeZone)
      : { locale, measurement: 'metric', currency: 'USD', timeZone, numbering: 'western' };
    const saved = store.get('locale');
    if (saved.measurement !== 'auto') prefs.measurement = saved.measurement;
    if (saved.currency !== 'auto') prefs.currency = saved.currency;
    if (saved.numbering !== 'auto') prefs.numbering = saved.numbering;
    prefs.timeZone = timeZone;
    return prefs;
  },

  /** Remember a language as recently used. @param {string} code */
  touchLanguage(code) {
    if (!code || code === 'auto') return;
    const recent = [code, ...store.get('langs.recent').filter((c) => c !== code)].slice(0, 6);
    store.set('langs.recent', recent);
  },

  /**
   * Open the language picker.
   * @param {{title?: string, value?: string, side?: 'a'|'b', allowAuto?: boolean, engine?: string}} [opts]
   * @returns {Promise<string|null>} the chosen code, or null when dismissed
   */
  async pickLanguage(opts = {}) {
    const { pickLanguage } = await import('./ui/langpicker.js');
    const code = await pickLanguage(this, opts);
    if (code) this.touchLanguage(code);
    return code;
  },

  /**
   * Create a session for a view. Scripted when demo mode is on.
   * @param {import('./types.js').SessionConfig} config
   */
  async createSession(config) {
    if (this.demo) {
      const { DemoSession } = await import('./pipeline/demo.js');
      return new DemoSession(config, { prefs: () => this.prefs(), store });
    }
    const [{ Session }, engines, audio] = await Promise.all([
      import('./pipeline/session.js'),
      this.engines(),
      this.audioRouter(),
    ]);
    return new Session(config, {
      store,
      engines,
      db: await this.db.catch(() => null),
      router: audio,
      prefs: () => this.prefs(),
      rates: () => this.rates,
    });
  },

  _engines: null,
  /**
   * The engine registry, set up once: it learns how to reach the audio context, reports model downloads on the
   * bus, and follows the offline box chosen in settings.
   * @returns {Promise<typeof import('./engines/registry.js')>}
   */
  engines() {
    if (!this._engines) {
      this._engines = (async () => {
        const [registry, capture, local, { bus }] = await Promise.all([
          import('./engines/registry.js'),
          import('./audio/capture.js').catch(() => null),
          import('./engines/local.js').catch(() => null),
          import('./core/bus.js'),
        ]);
        registry.configure({
          audioContext: capture ? () => capture.getAudioContext() : undefined,
          onProgress: (info) => bus.emit('engine:progress', info),
        });
        try { local?.followStore?.(store); } catch (err) { console.warn('[app] offline box settings not followed', err); }
        return registry;
      })();
      this._engines.catch(() => { this._engines = null; });
    }
    return this._engines;
  },

  _router: null,
  /** The shared output router (split-ear / per-device routing). */
  async audioRouter() {
    if (this._router) return this._router;
    try {
      const [{ OutputRouter }, { getAudioContext }] = await Promise.all([import('./audio/router.js'), import('./audio/capture.js')]);
      this._router = new OutputRouter(getAudioContext());
      const audio = store.get('audio');
      await this._router.setMode(audio.routing, { sinkA: audio.sinkA, sinkB: audio.sinkB });
    } catch (err) {
      console.warn('[app] output router unavailable', err);
      this._router = null;
    }
    return this._router;
  },

  /**
   * Where each stage of the current configuration sends data.
   * @returns {Promise<import('./types.js').PrivacyRoute|null>}
   */
  async privacyRoute() {
    try {
      const engines = await this.engines();
      return engines.privacyRoute(store, { a: store.get('langs.a'), b: store.get('langs.b'), mode: store.get('engines.mode') });
    } catch {
      return null;
    }
  },

  // ---- screen wake lock: keep the phone awake during a live session ---------------------------
  _wake: null,
  _wakeGen: 0,
  async keepAwake() {
    if (this._wake || !('wakeLock' in navigator)) return;
    const gen = ++this._wakeGen;
    try {
      const lock = await navigator.wakeLock.request('screen');
      if (gen !== this._wakeGen) { lock.release().catch(() => {}); return; }
      this._wake = lock;
      lock.addEventListener('release', () => { if (this._wake === lock) this._wake = null; });
    } catch { /* denied or unsupported: not essential */ }
  },
  allowSleep() {
    this._wakeGen += 1;
    this._wake?.release().catch(() => {});
    this._wake = null;
  },

  /** The name people know an engine by. @param {string} [id] registry id, e.g. 'webspeech' */
  engineName(id) {
    if (!id) return '';
    return i18n.has(`engine.name.${id}`) ? t(`engine.name.${id}`) : id;
  },

  /**
   * Localised message for an error (AppError code, or anything thrown). Empty for something the person did
   * themselves (stopped, cancelled): there is nothing to tell them, and a toast with no text is not shown.
   * @param {any} err
   */
  errorText(err) {
    let code = err?.code;
    if (code === 'aborted' || code === 'cancelled' || err?.name === 'AbortError') return '';
    const data = err?.data || {};
    // The browser refused to play sound before a tap: say what to do, not what failed.
    if (code === 'tts-failed' && (data.reason === 'not-allowed' || data.reason === 'suspended')) code = 'needs-gesture';
    if (code && i18n.has(`error.${code}`)) {
      return t(`error.${code}`, {
        ...data,
        language: data.lang ? i18n.langName(data.lang) : data.language || '',
        engine: this.engineName(data.engine),
        model: data.model || '',
        url: data.url || '',
      });
    }
    return t('error.generic');
  },
};

/** Reflect appearance settings on <html>. */
export function applyAppearance() {
  const ui = store.get('ui');
  const root = document.documentElement;
  const dark = ui.theme === 'dark' || (ui.theme === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  root.dataset.theme = dark ? 'dark' : 'light';
  if (ui.contrast === 'high') root.dataset.contrast = 'high'; else delete root.dataset.contrast;
  if (ui.motion === 'reduced') root.dataset.motion = 'reduced'; else delete root.dataset.motion;
  root.style.setProperty('--scale', String(ui.textScale || 1));
  const meta = document.querySelector('meta[name="theme-color"]:not([media])') || document.head.appendChild(Object.assign(document.createElement('meta'), { name: 'theme-color' }));
  meta.setAttribute('content', dark ? '#090a11' : '#f4f5fa');
}

/** First-run language defaults from the browser. */
function seedLanguages() {
  const langs = app.langs;
  let a = store.get('langs.a');
  let b = store.get('langs.b');
  if (!a || (langs && !langs.getLang(a))) {
    a = 'en';
    for (const tag of navigator.languages || [navigator.language]) {
      const found = langs?.resolveLang(tag);
      if (found) { a = found.code; break; }
    }
    store.set('langs.a', a);
  }
  if (!b || (langs && !langs.getLang(b)) || b === a) {
    if (a !== 'en') b = 'en';
    else b = app.region() === 'IN' ? 'hi' : 'es';
    store.set('langs.b', b);
  }
}

/** Boot sequence shared by the app and the dev pages. */
export async function initApp() {
  applyAppearance();
  store.subscribe('ui', applyAppearance);
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyAppearance);
  addEventListener('pagehide', () => store.flush());

  try { app.langs = await import('./core/languages.js'); } catch (err) { console.error('[app] language registry failed to load', err); }
  i18n.langFallback = (code) => {
    const lang = app.langs?.getLang(code) || app.langs?.resolveLang(code);
    return lang ? lang.autonym || lang.name : undefined;
  };

  // The database opens first: an interface language made on this device lives there.
  app.db = (async () => {
    const dbm = await import('./core/db.js');
    if (app.demo) return new dbm.MemoryDb();   // samples never touch the real database
    try {
      return await dbm.openDb();
    } catch (err) {
      console.warn('[app] IndexedDB unavailable, using memory', err);
      return new dbm.MemoryDb();
    }
  })();
  app.db.catch(() => {});

  await i18n.init();
  for (const entry of listDeviceLocales(store)) {
    if (entry.overlay) continue;   // corrections to a locale that ships with the app
    const lang = app.langs?.getLang(entry.tag);
    i18n.addLocale({ tag: entry.tag, name: lang?.autonym || entry.tag, english: lang?.name || entry.tag });
  }
  const madeHere = async (tag) => {
    const made = await readDeviceLocale(await app.db, tag);
    return made ? freshMessages(made, i18n.fallback).messages : null;
  };
  i18n.deviceLoader = madeHere;
  i18n.overlayLoader = async (tag) => (listDeviceLocales(store).some((entry) => entry.overlay && entry.tag === tag) ? madeHere(tag) : null);
  const localeFor = (wanted) => (wanted === 'auto' ? i18n.negotiate(navigator.languages || [navigator.language]) : wanted);
  await i18n.setLocale(query.get('locale') || localeFor(store.get('ui.locale')), { region: app.region(), digits: store.get('ui.digits') });
  store.subscribe('ui.locale', (wanted) => {
    const tag = localeFor(wanted);
    if (tag !== i18n.locale) i18n.setLocale(tag, { region: app.region(), digits: store.get('ui.digits') });
  });
  store.subscribe('ui.digits', (digits) => i18n.setFormatting({ digits }));
  store.subscribe('locale.region', () => i18n.setFormatting({ region: app.region() }));

  seedLanguages();

  try { app.adapt = await import('./l10n/adapt.js'); } catch (err) { console.warn('[app] locale adaptation unavailable', err); }
  if (app.adapt) {
    app.rates = app.adapt.STATIC_RATES ? { ...app.adapt.STATIC_RATES, source: 'static' } : null;
    app.adapt.loadRates({ storage: safeLocalStorage() }).then((rates) => { app.rates = rates; }).catch(() => {});
  }

  return app;
}

function safeLocalStorage() {
  try { localStorage.getItem('x'); return localStorage; } catch { return undefined; }
}
