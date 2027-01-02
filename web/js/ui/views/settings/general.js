/**
 * Settings › Language & region: the interface language, and how quantities are expressed for the device owner
 * (region, measurement system, currency, time zone, large-number style, digits) with a live preview that shows the
 * localisation engine at work.
 */
import { h, mount } from '../../../core/dom.js';
import { t, i18n, fmt } from '../../../core/i18n.js';
import { store } from '../../../core/store.js';
import { deviceTimeZone, regionOf } from '../../../core/util.js';
import { icon } from '../../icons.js';
import { adaptationChip } from '../../components/segment.js';
import { group, choiceRow, pickerField, radioCards, openPicker, statusChip } from './rows.js';

const PSEUDO = ['en-XA', 'ar-XB'];
/** Region codes Intl can name that are not places a person lives in (unions, pseudo-regions, retired codes). */
const NOT_REGIONS = new Set(['EU', 'EZ', 'UN', 'ZZ', 'XA', 'XB', 'QO', 'AC', 'CP', 'CQ', 'DG', 'EA', 'IC', 'TA',
  'AN', 'BU', 'CS', 'DD', 'FX', 'NT', 'SU', 'TP', 'YD', 'YU', 'ZR', 'UK']);

/**
 * What a visitor from the United States might say. These are samples of *content* (English, as spoken), not
 * interface text: they are what the localisation engine reads, so they stay in English and carry lang="en".
 */
const SAMPLES = ['5 miles', '$20', '98°F', '3 PM EST', '1.5 million'];

/** The locale Intl display names should use (interface language + region, without the digits extension). */
const nameLocale = () => i18n.fmtLocale.split('-u-')[0];

/** @type {Map<string, any>} */
const cache = new Map();
/** @template T @param {string} key @param {() => T} make @returns {T} */
function memo(key, make) {
  if (!cache.has(key)) cache.set(key, make());
  return cache.get(key);
}

/** @param {'region'|'currency'|'language'} type @returns {(code: string) => string} */
function namesOf(type) {
  const names = memo(`dn|${type}|${nameLocale()}`, () => {
    try { return new Intl.DisplayNames([nameLocale()], { type, fallback: 'none' }); } catch { return null; }
  });
  return (code) => {
    try { return names?.of(code) || ''; } catch { return ''; }
  };
}

/** Every region Intl can name, sorted by its localised name. @returns {import('./rows.js').PickerItem[]} */
function regionItems() {
  return memo(`regions|${nameLocale()}`, () => {
    const name = namesOf('region');
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const items = [];
    for (const first of letters) {
      for (const second of letters) {
        const code = first + second;
        if (NOT_REGIONS.has(code)) continue;
        const label = name(code);
        if (label && label !== code) items.push({ value: code, label, code });
      }
    }
    const collator = new Intl.Collator(nameLocale());
    return items.sort((x, y) => collator.compare(x.label, y.label));
  });
}

/** @returns {import('./rows.js').PickerItem[]} */
function currencyItems() {
  return memo(`currencies|${nameLocale()}`, () => {
    const name = namesOf('currency');
    /** @type {string[]} */
    let codes = [];
    try { codes = /** @type {any} */ (Intl).supportedValuesOf('currency'); } catch { codes = ['USD', 'EUR', 'GBP', 'INR', 'JPY', 'CNY', 'AUD', 'CAD']; }
    const collator = new Intl.Collator(nameLocale());
    return codes.map((code) => ({ value: code, label: name(code) || code, code }))
      .sort((x, y) => collator.compare(x.label, y.label));
  });
}

/** Minutes east of UTC right now. @param {string} zone @param {Date} now */
function offsetMinutes(zone, now) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' }).formatToParts(now);
    const match = /([+-])(\d{1,2}):?(\d{2})?/.exec(parts.find((part) => part.type === 'timeZoneName')?.value || '');
    return match ? (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3] || 0)) : 0;
  } catch { return 0; }
}

/** "UTC+5:30" with the interface's digits. @param {number} minutes */
function offsetLabel(minutes) {
  if (!minutes) return 'UTC';
  const abs = Math.abs(minutes);
  const two = fmt.number(abs % 60, { minimumIntegerDigits: 2, useGrouping: false });
  return `UTC${minutes < 0 ? '−' : '+'}${fmt.number(Math.floor(abs / 60), { useGrouping: false })}:${two}`;
}

/** Browsers still list some cities under the names the time-zone database first gave them; people search for today's. */
const CITY_TODAY = {
  Calcutta: 'Kolkata', Saigon: 'Ho Chi Minh City', Katmandu: 'Kathmandu', Rangoon: 'Yangon', Kiev: 'Kyiv', Godthab: 'Nuuk',
  Faeroe: 'Faroe', Thimbu: 'Thimphu', Dacca: 'Dhaka', Macao: 'Macau', Ujung_Pandang: 'Makassar', Truk: 'Chuuk', Ponape: 'Pohnpei',
  Asmera: 'Asmara', Ulan_Bator: 'Ulaanbaatar', Chungking: 'Chongqing', Ashkhabad: 'Ashgabat',
};

/** The place part of an IANA zone id, readable: "America/Argentina/Buenos_Aires" → "Buenos Aires". @param {string} zone */
const zoneCity = (zone) => {
  const place = zone.split('/').pop();
  return (CITY_TODAY[place] || place).replace(/_/g, ' ');
};

/** Localised name of the zone's time ("India Standard Time"). @param {string} zone @param {Date} now */
function zoneName(zone, now) {
  try {
    const parts = new Intl.DateTimeFormat(nameLocale(), { timeZone: zone, timeZoneName: 'longGeneric' }).formatToParts(now);
    return parts.find((part) => part.type === 'timeZoneName')?.value || '';
  } catch { return ''; }
}

/** @returns {import('./rows.js').PickerItem[]} */
function zoneItems() {
  // The offset changes with daylight saving time: the list is remembered for the current hour only.
  return memo(`zones|${i18n.fmtLocale}|${Math.floor(Date.now() / 36e5)}`, () => {
    const now = new Date();
    /** @type {string[]} */
    let zones = [];
    try { zones = /** @type {any} */ (Intl).supportedValuesOf('timeZone'); } catch { zones = []; }
    if (!zones.includes('UTC')) zones = ['UTC', ...zones];
    const device = deviceTimeZone();
    if (device && !zones.includes(device)) zones.push(device);
    return zones.map((zone) => {
      const minutes = offsetMinutes(zone, now);
      return { value: zone, label: zoneCity(zone), sub: zoneName(zone, now), code: offsetLabel(minutes), search: zone, minutes };
    }).sort((x, y) => x.minutes - y.minutes || x.label.localeCompare(y.label));
  });
}

/** What "Automatic" means right now, exactly as app.prefs() works it out. @param {typeof import('../../../app.js').app} app */
function automaticPrefs(app) {
  const lang = store.get('langs.a') || 'en';
  const timeZone = deviceTimeZone();
  const locale = app.langs ? app.langs.localeFor(lang, app.region()) : `${lang}-${app.region()}`;
  try {
    if (app.adapt) return app.adapt.defaultPrefs(locale, timeZone);
  } catch { /* fall through */ }
  return { locale, measurement: 'metric', currency: 'USD', timeZone, numbering: 'western' };
}

export default {
  /** @param {HTMLElement} host @param {{app: typeof import('../../../app.js').app, scope: import('../../../core/dom.js').Scope, rerender: () => void}} sctx */
  async render(host, sctx) {
    const { app, scope, rerender } = sctx;
    await numeralsReady;
    const auto = automaticPrefs(app);
    const regionName = namesOf('region');
    const currencyName = namesOf('currency');

    // ---- interface language ------------------------------------------------------------------
    const stored = store.get('ui.locale');
    const pseudoActive = PSEUDO.includes(i18n.locale);
    // With ?locale= in the address (testing) the language in use can differ from the saved choice: show what is in use.
    const active = pseudoActive && stored !== i18n.locale ? i18n.locale : stored;
    const negotiated = i18n.negotiate(navigator.languages || [navigator.language]);

    const entries = i18n.available.filter((entry) => !PSEUDO.includes(entry.tag));
    const options = [
      {
        value: 'auto',
        content: [
          h('span.settings-lang-name', t('settings.general.language.auto')),
          h('span.settings-lang-sub', t('settings.general.language.autoHint', { language: i18n.langName(negotiated) })),
        ],
      },
      ...entries.map((entry) => ({
        value: entry.tag,
        content: [
          h('span.settings-lang-name', { lang: entry.tag, dir: 'auto' }, entry.name),
          h('span.settings-lang-sub', [
            h('span', entry.english && entry.english !== entry.name ? entry.english : i18n.langName(entry.tag)),
            entry.device ? statusChip('info', 'cpu', t('settings.general.language.device')) : null,
            typeof entry.progress === 'number' && entry.progress < 1
              ? statusChip('warn', 'languages', t('settings.general.language.progress', { percent: fmt.percent(entry.progress) })) : null,
          ]),
        ],
      })),
    ];
    if (app.query.has('dev') || pseudoActive) {
      for (const tag of PSEUDO) {
        options.push({
          value: tag,
          content: [
            h('span.settings-lang-name', tag === 'en-XA' ? t('settings.general.language.pseudoLong') : t('settings.general.language.pseudoRtl')),
            h('span.settings-lang-sub', [h('span.mono', { dir: 'ltr' }, tag), statusChip('plain', 'flask', t('settings.general.language.testing'))]),
          ],
        });
      }
    }

    /** @param {string} tag */
    function chooseLocale(tag) {
      const before = store.get('ui.locale');
      store.set('ui.locale', tag);   // app.js follows this setting and switches the language
      const target = tag === 'auto' ? i18n.negotiate(navigator.languages || [navigator.language]) : tag;
      if (target === i18n.locale) { rerender(); return; }
      // Nothing changed in the store (the language in use came from the address bar): switch it here.
      if (before === tag) i18n.setLocale(target, { region: app.region(), digits: store.get('ui.digits') });
    }

    const selfLocalize = h('div.settings-selfloc', { hidden: true });
    import('../../selflocalize.js').then((mod) => {
      if (typeof mod.openSelfLocalize !== 'function') return;
      mount(selfLocalize, [h('button.row.settings-row.settings-selfloc-row', {
        type: 'button', dataset: { sid: 'ui.deviceLocales' }, onclick: () => mod.openSelfLocalize(app),
      }, [
        h('div.avatar-mark.settings-mark-grad', [icon('sparkles')]),
        h('div.row-main', [
          h('div.row-title', [t('settings.general.selfloc.title'), ' ', h('span.chip.chip-grad', t('common.new'))]),
          h('div.row-sub', t('settings.general.selfloc.hint')),
        ]),
        icon('chevron-right', { class: 'icon-sm flip-rtl settings-chevron' }),
      ])]);
      selfLocalize.hidden = false;
    }).catch(() => { /* the sheet is not part of this build: no row */ });

    const language = group({ title: t('settings.general.language.title'), hint: t('settings.general.language.hint'), id: 'settings-language' }, [
      radioCards({
        label: t('settings.general.language.title'), value: active, sid: 'ui.locale', class: 'settings-cards-grid settings-langs',
        options, onChange: chooseLocale,
      }),
      selfLocalize,
    ]);

    // ---- region & formats --------------------------------------------------------------------
    const preview = h('div.settings-preview');
    const renderPreview = () => mount(preview, [previewCard(app)]);

    const region = store.get('locale.region');
    const deviceRegion = regionOf(navigator.language) || app.region();
    const currency = store.get('locale.currency');
    const zone = store.get('locale.timeZone');
    const automatic = (value) => t('settings.general.automaticValue', { value });

    const controls = h('div.settings-controls', [
      pickerField({
        title: t('settings.general.region.title'), hint: t('settings.general.region.hint'), sid: 'locale.region',
        value: region ? regionName(region) || region : automatic(regionName(deviceRegion) || deviceRegion),
        onClick: async () => {
          const picked = await openPicker(app, {
            title: t('settings.general.region.title'), placeholder: t('settings.general.region.search'), value: region || 'auto',
            items: [{ value: 'auto', label: t('settings.general.region.auto'), sub: regionName(deviceRegion) || deviceRegion, pinned: true }, ...regionItems()],
          });
          if (picked === undefined) return;
          store.set('locale.region', picked === 'auto' ? '' : picked);   // the shell re-renders: formats follow the region
          rerender();
        },
      }),
      choiceRow({
        title: t('settings.general.measurement.title'), hint: t('settings.general.measurement.hint'), path: 'locale.measurement',
        options: [
          { value: 'auto', label: t('common.auto'), hint: t('settings.general.measurement.autoHint', { system: t(`settings.general.measurement.${auto.measurement}`) }) },
          { value: 'metric', label: t('settings.general.measurement.metric'), hint: t('settings.general.measurement.metricHint') },
          { value: 'us', label: t('settings.general.measurement.us'), hint: t('settings.general.measurement.usHint') },
          { value: 'uk', label: t('settings.general.measurement.uk'), hint: t('settings.general.measurement.ukHint') },
        ],
        onChange: renderPreview,
      }),
      pickerField({
        title: t('settings.general.currency.title'), hint: t('settings.general.currency.hint'), sid: 'locale.currency',
        value: currency === 'auto' ? automatic(currencyName(auto.currency) || auto.currency) : currencyName(currency) || currency,
        onClick: async () => {
          const picked = await openPicker(app, {
            title: t('settings.general.currency.title'), placeholder: t('settings.general.currency.search'), value: currency,
            items: [{ value: 'auto', label: t('settings.general.currency.auto'), sub: currencyName(auto.currency) || auto.currency, code: auto.currency, pinned: true }, ...currencyItems()],
          });
          if (picked === undefined) return;
          store.set('locale.currency', picked);
          rerender();
        },
      }),
      pickerField({
        title: t('settings.general.timeZone.title'), hint: t('settings.general.timeZone.hint'), sid: 'locale.timeZone',
        value: zone === 'auto'
          ? automatic(`${zoneCity(auto.timeZone)} · ${offsetLabel(offsetMinutes(auto.timeZone, new Date()))}`)
          : `${zoneCity(zone)} · ${offsetLabel(offsetMinutes(zone, new Date()))}`,
        onClick: async () => {
          const device = auto.timeZone;
          const picked = await openPicker(app, {
            title: t('settings.general.timeZone.title'), placeholder: t('settings.general.timeZone.search'), value: zone,
            items: [{
              value: 'auto', label: t('settings.general.timeZone.auto'), sub: zoneCity(device),
              code: offsetLabel(offsetMinutes(device, new Date())), pinned: true,
            }, ...zoneItems()],
          });
          if (picked === undefined) return;
          store.set('locale.timeZone', picked);
          rerender();
        },
      }),
      choiceRow({
        title: t('settings.general.numbering.title'), hint: t('settings.general.numbering.hint'), path: 'locale.numbering',
        options: [
          { value: 'auto', label: t('common.auto'), hint: t('settings.general.numbering.autoHint', { style: t(`settings.general.numbering.${auto.numbering}`) }) },
          { value: 'western', label: t('settings.general.numbering.western'), hint: t('settings.general.numbering.westernHint') },
          { value: 'indian', label: t('settings.general.numbering.indian'), hint: t('settings.general.numbering.indianHint') },
        ],
        onChange: renderPreview,
      }),
      choiceRow({
        title: t('settings.general.digits.title'), hint: t('settings.general.digits.hint'), path: 'ui.digits',
        options: [
          { value: 'auto', label: t('common.auto'), hint: t('settings.general.digits.autoHint') },
          { value: 'latn', label: t('settings.general.digits.latn'), hint: t('settings.general.digits.latnHint') },
          { value: 'native', label: t('settings.general.digits.native'), hint: t('settings.general.digits.nativeHint') },
        ],
        // app.js applies the digits and the shell re-renders the screen.
      }),
    ]);

    const formats = group({ title: t('settings.general.formats.title'), hint: t('settings.general.formats.hint'), id: 'settings-formats', class: 'settings-formats' }, [
      h('div.settings-formats-grid', [controls, preview]),
    ]);

    renderPreview();
    // Rates arrive in the background, and the clock moves: keep the preview honest while it is on screen.
    const timer = setInterval(renderPreview, 30_000);
    scope.add(() => clearInterval(timer));
    scope.add(store.subscribe('locale', renderPreview));

    mount(host, [language, formats]);
  },
};

/**
 * The live preview: the same moment, number, price, distance and temperature in the chosen conventions, and what the
 * localisation engine does with a visitor's words.
 * @param {typeof import('../../../app.js').app} app
 */
function previewCard(app) {
  const prefs = app.prefs();
  const now = new Date();
  const zoneOpt = { timeZone: prefs.timeZone };
  const safe = (fn, fallback = '—') => { try { return fn(); } catch { return fallback; } };

  const big = 2_500_000;
  const metric = prefs.measurement === 'metric';
  const tiles = [
    { key: 'date', icon: 'history', value: safe(() => fmt.date(now, { dateStyle: 'full', ...zoneOpt })) },
    { key: 'time', icon: 'clock', value: safe(() => fmt.date(now, { timeStyle: 'short', ...zoneOpt })), sub: zoneCity(prefs.timeZone) },
    { key: 'price', icon: 'tag', value: safe(() => fmt.currency(1499.5, prefs.currency)) },
    { key: 'distance', icon: 'ruler', value: safe(() => (metric ? fmt.unit(42, 'kilometer') : fmt.unit(26, 'mile'))) },
    { key: 'temperature', icon: 'gauge', value: safe(() => (prefs.measurement === 'us' ? fmt.unit(98.6, 'fahrenheit') : fmt.unit(37, 'celsius'))) },
    { key: 'number', icon: 'database', value: safe(() => fmt.number(big, { maximumFractionDigits: 0 })), sub: magnitudeText(app, big, prefs) },
  ];


  const chips = SAMPLES.map((sample) => {
    const found = sampleAdaptations(app, sample, prefs, now);
    const nodes = found.map((ad) => adaptationChip(ad)).filter(Boolean);
    if (nodes.length) return h('li', nodes);
    // Already the way this person writes it: say so rather than show nothing.
    return h('li', [h('span.adapt.settings-adapt-same', [
      h('span.adapt-from', { lang: 'en', dir: 'auto' }, sample),
      icon('check', { class: 'icon-sm' }),
      h('span.settings-adapt-note', t('settings.general.preview.same')),
    ])]);
  });

  return h('div.card.card-tint.settings-preview-card', { 'aria-live': 'polite' }, [
    h('div.settings-preview-head', [
      h('div.h-label', t('settings.general.preview.title')),
      h('div.small.muted', t('settings.general.preview.hint')),
    ]),
    h('dl.settings-preview-tiles', tiles.map((tile) => h('div.settings-tile', { dataset: { tile: tile.key } }, [
      h('dt', [icon(tile.icon, { class: 'icon-sm' }), h('span', t(`settings.general.preview.${tile.key}`))]),
      h('dd', [h('span.settings-tile-value.tnum', tile.value), tile.sub ? h('span.settings-tile-sub', tile.sub) : null]),
    ]))),
    h('div.settings-preview-adapt', [
      h('div.h-label', t('settings.general.preview.adaptTitle')),
      h('div.small.muted', t('settings.general.preview.adaptHint')),
      h('ul.settings-adapt-list', chips),
    ]),
  ]);
}

/** @type {typeof import('../../../l10n/numerals.js')|null} */
let numerals = null;
const numeralsReady = import('../../../l10n/numerals.js').then((mod) => { numerals = mod; }).catch(() => {});

/** "25 lakh" / "2.5 million" for the chosen large-number style. */
function magnitudeText(app, value, prefs) {
  try {
    if (numerals?.describeMagnitude) return numerals.describeMagnitude(value, prefs.numbering, i18n.fmtLocale) || '';
  } catch { /* fall through */ }
  return fmt.compact(value);
}

/**
 * What the localisation engine makes of one sample for this person. Uses l10n/adapt.js; when that module is not part
 * of the build, a few plain conversions keep the preview meaningful.
 * @returns {import('../../../types.js').Adaptation[]}
 */
function sampleAdaptations(app, sample, prefs, now) {
  if (app.adapt?.adapt) {
    try { return app.adapt.adapt(sample, 'en', prefs, { rates: app.rates, now, srcRegion: 'US' }) || []; } catch { return []; }
  }
  const make = (kind, text, approx = true) => [/** @type {any} */ ({
    kind, start: 0, end: sample.length, source: sample, value: 0, unit: '', out: { value: 0, unit: '', text }, approx, status: 'converted',
  })];
  try {
    if (sample === '5 miles' && prefs.measurement === 'metric') return make('length', fmt.unit(8, 'kilometer'));
    if (sample === '98°F' && prefs.measurement !== 'us') return make('temperature', fmt.unit(37, 'celsius'));
    if (sample === '3 PM EST') {
      const day = new Date(now);
      const at = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 20, 0));   // 15:00 at UTC−5
      const eastern = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' }).format(at);
      const mine = new Intl.DateTimeFormat('en-US', { timeZone: prefs.timeZone, hour: 'numeric', minute: '2-digit' }).format(at);
      if (eastern !== mine) return make('time', fmt.date(at, { timeStyle: 'short', timeZone: prefs.timeZone }), false);
    }
    if (sample === '1.5 million' && prefs.numbering === 'indian') {
      const text = magnitudeText(app, 1_500_000, prefs);
      if (text) return make('magnitude', text, false);
    }
  } catch { /* nothing to show for this sample */ }
  return [];
}
