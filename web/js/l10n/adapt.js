/**
 * adapt.js — "localize, don't just translate".
 *
 * Finds quantities in a sentence (lengths, weights, temperatures, volumes, speeds, areas, money, large-number words,
 * clock times with a zone, numeric dates) and restates them in the listener's conventions: 5 miles → 8 km,
 * $20 → ₹1,870, 2.5 million → 25 lakh, 3 PM PST → 4:30 am IST (next day).
 *
 * Pure module: no DOM, no ambient locale, no network except loadRates() through an injectable fetch.
 * Every string shown to the user is produced by Intl for prefs.locale; this file only returns data and codes.
 *
 * Design rule: a wrong chip is worse than a missing chip. Anything undecidable is left alone.
 *
 * How to extend: add words to the unit tables (UNIT_SYMBOLS, UNIT_WORDS), the currency tables (CURRENCY_*), the
 * number-word tables in numerals.js, or the zone table (ZONES). No other code needs to change.
 */

import {
  compactLocale, describeMagnitude, foldKey, foldText, indianScale, indianScaleLabel, languageOf, magnitudeInfo,
  magnitudeWordsFor, matchNumberWords, numberSeparators, parseNumberDetail, precisionOf, resolveLocale, toDigits,
  usesEnglishWords,
} from './numerals.js';

/**
 * @typedef {'length'|'mass'|'temperature'|'volume'|'speed'|'area'|'currency'|'magnitude'|'time'|'date'} AdaptationKind
 * @typedef {'metric'|'us'|'uk'} Measurement
 * @typedef {import('../types.js').LocalePrefs} LocalePrefs
 *
 * @typedef {Object} Adaptation
 * @property {AdaptationKind} kind
 * @property {number} start      UTF-16 offset of the matched span in the SOURCE text
 * @property {number} end        UTF-16 offset just after the span
 * @property {string} source     matched source text, e.g. '5 miles'
 * @property {number} value      parsed value (lower bound of a range; minutes after midnight for 'time'; UTC epoch
 *                               milliseconds of the day for 'date')
 * @property {number} [valueEnd] upper bound when the source is a range ("5-10 miles")
 * @property {string} unit       canonical unit: 'mile', 'USD', 'fahrenheit', 'million', an IANA zone, 'dmy' | 'mdy'
 * @property {{value:number, valueEnd?:number, unit:string, text:string}|null} out  converted and formatted for prefs.locale
 * @property {boolean} approx    true when rounded or when FX rates are involved
 * @property {'converted'|'ambiguous'|'info'} status
 * @property {string} [note]     machine code for the UI: 'fx-static' | 'date-mdy-dmy' | 'tz-next-day' | 'tz-prev-day'
 * @property {string} [alt]      second reading for ambiguous items, formatted
 *
 * @typedef {Object} Quantity    what detectQuantities() reports (detection only, nothing converted)
 * @property {AdaptationKind} kind
 * @property {number} start
 * @property {number} end
 * @property {string} source
 * @property {number} value
 * @property {number} [valueEnd]
 * @property {string} unit
 * @property {number} [significant]  significant digits as written or spoken
 * @property {number} [decimals]     digits after the decimal mark as written
 * @property {boolean} [compound]    feet-and-inches
 * @property {'indian'|'western'|'myriad'|'neutral'} [scale]  counting system of the large-number words used
 * @property {string|number} [zone]  time: IANA zone, or minutes east of UTC for a fixed offset
 * @property {DateReading} [reading] date: the reading implied by the source region
 * @property {DateReading} [altReading] date: the other reading when day and month cannot be told apart
 *
 * @typedef {{year:number, month:number, day:number, order:'dmy'|'mdy'}} DateReading
 *
 * @typedef {Object} FxRates
 * @property {string} base                     always 'USD'
 * @property {string} date                     ISO date of the quotes
 * @property {Record<string, number>} rates    units of each currency per one unit of `base`
 * @property {'live'|'cache'|'static'} source
 */

/* ------------------------------------------------------------------------------------------------------------------
 * Regions, currencies and default preferences
 * ---------------------------------------------------------------------------------------------------------------- */

/** Currencies shared by several regions: ISO 4217 code → ISO 3166 regions. */
const SHARED_CURRENCIES = {
  EUR: 'AD AT AX BE BG BL CY DE EE ES FI FR GF GP GR HR IE IT LT LU LV MC ME MF MQ MT NL PM PT RE SI SK SM TF VA XK YT',
  USD: 'US AS BQ EC FM GU IO MH MP PA PR PW SV TC TL UM VG VI ZW',
  GBP: 'GB GG GS IM JE',
  AUD: 'AU CC CX HM KI NF NR TV',
  NZD: 'NZ CK NU PN TK',
  CHF: 'CH LI',
  DKK: 'DK FO GL',
  NOK: 'NO BV SJ',
  XOF: 'BJ BF CI GW ML NE SN TG',
  XAF: 'CM CF CG GA GQ TD',
  XCD: 'AG AI DM GD KN LC MS VC',
  XPF: 'NC PF WF',
  XCG: 'CW SX',
  ILS: 'IL PS',
  MAD: 'MA EH',
};

/** Every other region with its own currency, 'REGION:CODE'. */
const OWN_CURRENCIES = 'AE:AED AF:AFN AL:ALL AM:AMD AO:AOA AR:ARS AW:AWG AZ:AZN BA:BAM BB:BBD BD:BDT BH:BHD BI:BIF '
  + 'BM:BMD BN:BND BO:BOB BR:BRL BS:BSD BT:BTN BW:BWP BY:BYN BZ:BZD CA:CAD CD:CDF CL:CLP CN:CNY CO:COP CR:CRC CU:CUP '
  + 'CV:CVE CZ:CZK DJ:DJF DO:DOP DZ:DZD EG:EGP ER:ERN ET:ETB FJ:FJD FK:FKP GE:GEL GH:GHS GI:GIP GM:GMD GN:GNF GT:GTQ '
  + 'GY:GYD HK:HKD HN:HNL HT:HTG HU:HUF ID:IDR IN:INR IQ:IQD IR:IRR IS:ISK JM:JMD JO:JOD JP:JPY KE:KES KG:KGS KH:KHR '
  + 'KM:KMF KP:KPW KR:KRW KW:KWD KY:KYD KZ:KZT LA:LAK LB:LBP LK:LKR LR:LRD LS:LSL LY:LYD MD:MDL MG:MGA MK:MKD MM:MMK '
  + 'MN:MNT MO:MOP MR:MRU MU:MUR MV:MVR MW:MWK MX:MXN MY:MYR MZ:MZN NA:NAD NG:NGN NI:NIO NP:NPR OM:OMR PE:PEN PG:PGK '
  + 'PH:PHP PK:PKR PL:PLN PY:PYG QA:QAR RO:RON RS:RSD RU:RUB RW:RWF SA:SAR SB:SBD SC:SCR SD:SDG SE:SEK SG:SGD SH:SHP '
  + 'SL:SLE SO:SOS SR:SRD SS:SSP ST:STN SY:SYP SZ:SZL TH:THB TJ:TJS TM:TMT TN:TND TO:TOP TR:TRY TT:TTD TW:TWD TZ:TZS '
  + 'UA:UAH UG:UGX UY:UYU UZ:UZS VE:VES VN:VND VU:VUV WS:WST YE:YER ZA:ZAR ZM:ZMW';

/** @type {Map<string, string>} ISO 3166 region → ISO 4217 currency */
const REGION_CURRENCY = new Map();
for (const [currency, regions] of Object.entries(SHARED_CURRENCIES)) {
  for (const region of regions.split(' ')) REGION_CURRENCY.set(region, currency);
}
for (const pair of OWN_CURRENCIES.split(' ')) {
  const [region, currency] = pair.split(':');
  REGION_CURRENCY.set(region, currency);
}

/** Regions whose people think in US customary units, in miles-and-metric (UK), and in lakh/crore. */
const US_MEASUREMENT_REGIONS = new Set(['US', 'LR', 'MM']);
const UK_MEASUREMENT_REGIONS = new Set(['GB']);
const INDIAN_NUMBERING_REGIONS = new Set(['IN', 'PK', 'BD', 'NP', 'LK']);

/** Where a bare language tag should not follow CLDR's "most likely region": the product is India-first. */
const LANGUAGE_REGION_OVERRIDES = { bn: 'IN' };

/**
 * Region of a BCP-47 tag: the explicit one, else the most likely one for the language ('hi' → 'IN', 'en' → 'US').
 * @param {string} tag
 * @returns {string} ISO 3166 code, or '' when nothing can be inferred
 */
export function regionOf(tag) {
  if (typeof tag !== 'string' || !tag) return '';
  try {
    const locale = new Intl.Locale(tag.replace(/_/gu, '-'));
    if (locale.region) return locale.region;
    return LANGUAGE_REGION_OVERRIDES[locale.language] ?? locale.maximize().region ?? '';
  } catch {
    const match = /[-_]([A-Za-z]{2})(?:[-_]|$)/u.exec(tag);
    return match ? match[1].toUpperCase() : '';
  }
}

/**
 * Sensible preferences for a listener, from their locale alone.
 * @param {string} locale BCP-47, e.g. 'hi-IN' (a bare 'hi' works: the region is inferred)
 * @param {string} [timeZone] IANA zone; defaults to the device's zone
 * @returns {LocalePrefs}
 */
export function defaultPrefs(locale, timeZone) {
  const tag = typeof locale === 'string' && locale && resolveLocale(locale) === locale ? locale : resolveLocale(locale);
  const region = regionOf(tag);
  /** @type {Measurement} */
  const measurement = US_MEASUREMENT_REGIONS.has(region) ? 'us' : UK_MEASUREMENT_REGIONS.has(region) ? 'uk' : 'metric';
  return {
    locale: tag,
    measurement,
    currency: REGION_CURRENCY.get(region) ?? 'USD',
    timeZone: timeZone || new Intl.DateTimeFormat('en-US').resolvedOptions().timeZone || 'UTC',
    numbering: INDIAN_NUMBERING_REGIONS.has(region) ? 'indian' : 'western',
  };
}

/* ------------------------------------------------------------------------------------------------------------------
 * Exchange rates
 * ---------------------------------------------------------------------------------------------------------------- */

/**
 * Fallback exchange rates: units of each currency per one US dollar.
 * Real quotes fetched on 2027-01-02 from https://api.frankfurter.dev/v2/rates?base=USD (a blend of central-bank
 * reference rates; most quotes are dated 2027-01-02, the rest between 2026-12-30 and 2027-01-01). Nothing here is
 * estimated, but the table ages: adaptations made from it carry the note 'fx-static'.
 * @type {Readonly<FxRates>}
 */
export const STATIC_RATES = Object.freeze({
  base: 'USD',
  date: '2027-01-02',
  source: 'static',
  rates: Object.freeze({
    USD: 1, AED: 3.6725, AFN: 66.821, ALL: 83.99, AMD: 357.1, ANG: 1.79, AOA: 918.42, ARS: 1628.48, AUD: 1.5424,
    AWG: 1.7916, AZN: 1.7003, BAM: 1.845, BBD: 2, BDT: 125.39, BHD: 0.376, BIF: 3019.4, BMD: 1, BND: 1.3021,
    BOB: 11.7896, BRL: 5.701, BSD: 1, BTN: 93.54, BWP: 14.3046, BYN: 3.0323, BZD: 2, CAD: 1.4419, CDF: 2289.49,
    CHF: 0.86963, CLP: 1022.79, CNY: 6.6648, COP: 3455.34, CRC: 447.7, CUP: 24, CVE: 103.99, CZK: 23.121,
    DJF: 177.72, DKK: 7.0563, DOP: 61.83, DZD: 140.5, EGP: 53.473, ERN: 15.1851, ETB: 162.26, EUR: 0.94335,
    FJD: 2.3255, FKP: 0.78587, GBP: 0.78608, GEL: 2.5841, GHS: 11.7591, GIP: 0.79529, GMD: 73.701, GNF: 8990,
    GTQ: 7.6677, GYD: 211.21, HKD: 7.8481, HNL: 26.854, HTG: 131.13, HUF: 343.52, IDR: 18472, ILS: 3.3516,
    INR: 93.55, IQD: 1514.55, IRR: 2028713, ISK: 127.49, JMD: 157.75, JOD: 0.709, JPY: 162.63, KES: 129.95,
    KGS: 87.5, KHR: 4085.97, KMF: 463.74, KPW: 130.01, KRW: 1331.45, KWD: 0.31166, KYD: 0.83721, KZT: 454.39,
    LAK: 22516, LBP: 89760, LKR: 333.74, LRD: 161.22, LSL: 17.9484, LYD: 6.5542, MAD: 10.307, MDL: 18.7722,
    MGA: 4624.16, MKD: 57.944, MMK: 2099.7, MNT: 3628.84, MOP: 8.0832, MRU: 40.937, MUR: 46.666, MVR: 15.4127,
    MWK: 1734.39, MXN: 20.005, MYR: 4.1747, MZN: 63.854, NAD: 17.9484, NGN: 1391.94, NIO: 36.624, NOK: 10.0052,
    NPR: 149.86, NZD: 1.8698, OMR: 0.3845, PAB: 1.0008, PEN: 3.5, PGK: 4.5281, PHP: 64.255, PKR: 276.25,
    PLN: 4.1928, PYG: 6245, QAR: 3.64, RON: 5.0501, RSD: 110.87, RUB: 83.63, RWF: 1480, SAR: 3.75, SBD: 8.1429,
    SCR: 14.2926, SDG: 600.47, SEK: 10.5948, SGD: 1.3021, SHP: 0.78587, SLE: 23.67, SOS: 571.19, SRD: 37.39,
    SSP: 6057, STN: 23.094, SVC: 8.7537, SYP: 122.14, SZL: 17.9484, THB: 34.037, TJS: 9.233, TMT: 3.5, TND: 3.1366,
    TOP: 2.4632, TRY: 51.791, TTD: 6.7754, TWD: 33.093, TZS: 2806.77, UAH: 45.335, UGX: 4338.63, UYU: 41.397,
    UZS: 12289, VES: 949.86, VND: 26008, VUV: 122.52, WST: 2.8489, XAF: 618.79, XCD: 2.7, XCG: 1.8029, XOF: 618.79,
    XPF: 112.61, YER: 236.53, ZAR: 17.9702, ZMW: 22.583, ZWG: 26.391,
  }),
});

const FX_CACHE_KEY = 'l10n.fx';
const FX_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const ISO_CURRENCY = /^[A-Z]{3}$/u;

/** @param {unknown} rate */
const isRate = (rate) => typeof rate === 'number' && Number.isFinite(rate) && rate > 0;

/**
 * Free, key-less, CORS-enabled sources, tried in order (both verified 2027-01-02).
 * v2 covers ~160 fiat currencies; v1 still answers but is deprecated and only has the ~30 ECB currencies.
 * @type {Array<{url: string, parse: (data: any) => {date: string, rates: Record<string, number>} | null}>}
 */
const FX_SOURCES = [
  {
    url: 'https://api.frankfurter.dev/v2/rates?base=USD',
    parse(data) {
      if (!Array.isArray(data)) return null;
      /** @type {Record<string, number>} */
      const rates = {};
      let date = '';
      for (const row of data) {
        if (!row || row.base !== 'USD' || typeof row.quote !== 'string') continue;
        if (!ISO_CURRENCY.test(row.quote) || !isRate(row.rate)) continue;
        rates[row.quote] = row.rate;
        if (typeof row.date === 'string' && row.date > date) date = row.date;
      }
      return { date, rates };
    },
  },
  {
    url: 'https://api.frankfurter.dev/v1/latest?base=USD',
    parse(data) {
      if (!data || data.base !== 'USD' || typeof data.rates !== 'object' || data.rates === null) return null;
      /** @type {Record<string, number>} */
      const rates = {};
      for (const [code, rate] of Object.entries(data.rates)) {
        if (ISO_CURRENCY.test(code) && isRate(rate)) rates[code] = /** @type {number} */ (rate);
      }
      return { date: typeof data.date === 'string' ? data.date : '', rates };
    },
  },
];

/** A response is only trusted when it quotes the currencies everything else is measured against. */
const FX_ANCHORS = ['EUR', 'GBP', 'INR', 'JPY'];

/**
 * @param {{getItem(key: string): string|null}|null|undefined} storage
 * @returns {{savedAt: number, date: string, rates: Record<string, number>} | null}
 */
function readFxCache(storage) {
  try {
    const raw = storage?.getItem(FX_CACHE_KEY);
    const saved = raw ? JSON.parse(raw) : null;
    if (!saved || typeof saved.savedAt !== 'number' || typeof saved.rates !== 'object' || saved.rates === null) return null;
    if (!FX_ANCHORS.every((code) => isRate(saved.rates[code]))) return null;
    return { savedAt: saved.savedAt, date: typeof saved.date === 'string' ? saved.date : '', rates: saved.rates };
  } catch {
    return null; // unreadable storage or a corrupt entry: behave as if there were no cache
  }
}

/**
 * Exchange rates for currency localisation: a fresh cache entry if there is one (24 h), else the network, else the
 * last cached table however old, else STATIC_RATES. Never throws.
 * @param {{fetchImpl?: typeof fetch, storage?: {getItem(key: string): string|null, setItem(key: string, value: string): void}|null,
 *          now?: Date|number}} [opts]
 * @returns {Promise<FxRates>}
 */
export async function loadRates(opts = {}) {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const storage = opts.storage ?? null;
  const nowMs = opts.now === undefined ? Date.now() : Number(opts.now);

  const cached = readFxCache(storage);
  const age = cached ? nowMs - cached.savedAt : Infinity;
  if (cached && age >= 0 && age < FX_MAX_AGE_MS) {
    return { base: 'USD', date: cached.date, rates: cached.rates, source: 'cache' };
  }

  if (typeof fetchImpl === 'function') {
    for (const source of FX_SOURCES) {
      try {
        const response = await fetchImpl(source.url, { headers: { accept: 'application/json' } });
        if (!response || !response.ok) continue;
        const parsed = source.parse(await response.json());
        if (!parsed || !FX_ANCHORS.every((code) => isRate(parsed.rates[code]))) continue;
        // Live quotes win; the static table fills in currencies the source does not carry.
        const rates = { ...STATIC_RATES.rates, ...parsed.rates, USD: 1 };
        const date = parsed.date || new Date(nowMs).toISOString().slice(0, 10);
        try {
          storage?.setItem(FX_CACHE_KEY, JSON.stringify({ savedAt: nowMs, base: 'USD', date, rates }));
        } catch { /* storage full or unavailable: the rates are still good for this session */ }
        return { base: 'USD', date, rates, source: 'live' };
      } catch { /* offline, blocked or malformed: try the next source */ }
    }
  }

  if (cached) return { base: 'USD', date: cached.date, rates: cached.rates, source: 'cache' };
  return { base: 'USD', date: STATIC_RATES.date, rates: { ...STATIC_RATES.rates }, source: 'static' };
}

/* ------------------------------------------------------------------------------------------------------------------
 * Units of measurement
 * ---------------------------------------------------------------------------------------------------------------- */

/**
 * @typedef {Object} UnitDef
 * @property {AdaptationKind} kind
 * @property {number} factor          one of this unit in the kind's base unit (m, kg, L, m/s, m²); unused for temperature
 * @property {string} [intl]          Intl.NumberFormat unit identifier, when the unit can be an output
 * @property {string} [squareOf]      for areas Intl cannot format: the Intl length unit to print with a '²'
 * @property {Measurement[]} home     listeners who already think in this unit (nothing is emitted for them)
 */

/** @type {Record<string, UnitDef>} */
const UNITS = {
  millimeter: { kind: 'length', factor: 0.001, intl: 'millimeter', home: ['metric', 'uk'] },
  centimeter: { kind: 'length', factor: 0.01, intl: 'centimeter', home: ['metric', 'uk'] },
  meter: { kind: 'length', factor: 1, intl: 'meter', home: ['metric', 'uk'] },
  kilometer: { kind: 'length', factor: 1000, intl: 'kilometer', home: ['metric'] },
  inch: { kind: 'length', factor: 0.0254, intl: 'inch', home: ['us'] },
  foot: { kind: 'length', factor: 0.3048, intl: 'foot', home: ['us'] },
  yard: { kind: 'length', factor: 0.9144, intl: 'yard', home: ['us'] },
  mile: { kind: 'length', factor: 1609.344, intl: 'mile', home: ['us', 'uk'] },

  gram: { kind: 'mass', factor: 0.001, intl: 'gram', home: ['metric', 'uk'] },
  kilogram: { kind: 'mass', factor: 1, intl: 'kilogram', home: ['metric', 'uk'] },
  tonne: { kind: 'mass', factor: 1000, home: ['metric', 'uk'] },
  ounce: { kind: 'mass', factor: 0.028349523125, intl: 'ounce', home: ['us'] },
  pound: { kind: 'mass', factor: 0.45359237, intl: 'pound', home: ['us'] },
  stone: { kind: 'mass', factor: 6.35029318, intl: 'stone', home: [] },
  ton: { kind: 'mass', factor: 907.18474, home: ['us'] }, // US short ton

  celsius: { kind: 'temperature', factor: 1, intl: 'celsius', home: ['metric', 'uk'] },
  fahrenheit: { kind: 'temperature', factor: 1, intl: 'fahrenheit', home: ['us'] },

  milliliter: { kind: 'volume', factor: 0.001, intl: 'milliliter', home: ['metric', 'uk'] },
  liter: { kind: 'volume', factor: 1, intl: 'liter', home: ['metric', 'uk'] },
  'fluid-ounce': { kind: 'volume', factor: 0.0295735295625, intl: 'fluid-ounce', home: ['us'] },
  pint: { kind: 'volume', factor: 0.473176473, home: ['us', 'uk'] },
  quart: { kind: 'volume', factor: 0.946352946, home: ['us'] },
  gallon: { kind: 'volume', factor: 3.785411784, intl: 'gallon', home: ['us'] },
  // Imperial measures share the names but not the sizes. Nobody is "at home" in imperial gallons any more; the pint
  // survives in British pubs. (An imperial fluid ounce is within 4 % of the US one: not worth a chip for Americans.)
  'fluid-ounce-imperial': { kind: 'volume', factor: 0.0284130625, home: ['us'] },
  'pint-imperial': { kind: 'volume', factor: 0.56826125, home: ['uk'] },
  'quart-imperial': { kind: 'volume', factor: 1.1365225, home: [] },
  'gallon-imperial': { kind: 'volume', factor: 4.54609, home: [] },

  'kilometer-per-hour': { kind: 'speed', factor: 1 / 3.6, intl: 'kilometer-per-hour', home: ['metric'] },
  'meter-per-second': { kind: 'speed', factor: 1, intl: 'meter-per-second', home: ['metric'] },
  'mile-per-hour': { kind: 'speed', factor: 0.44704, intl: 'mile-per-hour', home: ['us', 'uk'] },
  knot: { kind: 'speed', factor: 1852 / 3600, home: [] },

  'square-meter': { kind: 'area', factor: 1, squareOf: 'meter', home: ['metric', 'uk'] },
  'square-kilometer': { kind: 'area', factor: 1e6, squareOf: 'kilometer', home: ['metric', 'uk'] },
  hectare: { kind: 'area', factor: 1e4, intl: 'hectare', home: ['metric', 'uk'] },
  'square-foot': { kind: 'area', factor: 0.09290304, squareOf: 'foot', home: ['us'] },
  'square-yard': { kind: 'area', factor: 0.83612736, home: ['us'] },
  acre: { kind: 'area', factor: 4046.8564224, intl: 'acre', home: ['us'] },
  'square-mile': { kind: 'area', factor: 2589988.110336, squareOf: 'mile', home: ['us'] },
};

/** Where "gallon", "pint", "quart" and "fluid ounce" traditionally mean the imperial measures. */
const IMPERIAL_REGIONS = new Set(['GB', 'IE', 'IM', 'JE', 'GG', 'AU', 'NZ', 'IN', 'PK', 'BD', 'LK', 'ZA']);
const IMPERIAL_VARIANTS = {
  'fluid-ounce': 'fluid-ounce-imperial', pint: 'pint-imperial', quart: 'quart-imperial', gallon: 'gallon-imperial',
};
/** Where a "ton" is the 2,000 lb short ton; everywhere else people mean the metric tonne. */
const SHORT_TON_REGIONS = new Set(['US', 'CA', 'PR', 'GU', 'VI', 'AS', 'MP', 'UM', 'LR']);
/** Where "pounds" with no other clue is a weight, not money. */
const POUNDS_ARE_WEIGHT_REGIONS = new Set(['US', 'CA', 'PR', 'GU', 'VI', 'AS', 'MP', 'UM', 'LR']);

/**
 * The unit a word means in the speaker's region ('gallon' in GB → 'gallon-imperial', 'ton' in IN → 'tonne').
 * @param {string} unit @param {string} region
 */
function regionalUnit(unit, region) {
  if (unit === 'ton') return SHORT_TON_REGIONS.has(region) ? 'ton' : 'tonne';
  if (Object.hasOwn(IMPERIAL_VARIANTS, unit) && IMPERIAL_REGIONS.has(region)) return IMPERIAL_VARIANTS[unit];
  return unit;
}

/** @param {number} value @param {string} unit @returns {number} value in the kind's base unit (°C for temperature) */
function toBase(value, unit) {
  if (unit === 'fahrenheit') return (value - 32) * 5 / 9;
  return value * UNITS[unit].factor;
}

/** @param {number} base @param {string} unit */
function fromBase(base, unit) {
  if (unit === 'fahrenheit') return base * 9 / 5 + 32;
  return base / UNITS[unit].factor;
}

/**
 * The unit a person would use for a converted value: kind → (value in base units, source quantity) → unit.
 * @type {Record<'metric'|'us', Record<string, (base: number, q: Quantity) => string>>}
 */
const TARGET_RULES = {
  metric: {
    length(base, q) {
      if (base < 0.01) return 'millimeter';
      // Body heights and screen sizes are said in centimetres; everything else under a metre too.
      if (base < 1 || ((q.compound || q.unit === 'inch') && base < 3)) return 'centimeter';
      return base < 1000 ? 'meter' : 'kilometer';
    },
    mass: (base) => (base < 1 ? 'gram' : 'kilogram'),
    temperature: () => 'celsius',
    volume: (base) => (base < 1 ? 'milliliter' : 'liter'),
    speed: () => 'kilometer-per-hour',
    area(base, q) {
      if (q.unit === 'acre') return 'hectare';
      return base < 1e6 ? 'square-meter' : 'square-kilometer';
    },
  },
  us: {
    length(base, q) {
      if (q.unit === 'kilometer') return 'mile';
      if (base < 0.9144) return 'inch';
      return base < 402.336 ? 'foot' : 'mile'; // a quarter mile
    },
    mass: (base) => (base < 0.45359237 ? 'ounce' : 'pound'),
    temperature: () => 'fahrenheit',
    volume: (base) => (base < 0.946352946 ? 'fluid-ounce' : 'gallon'),
    speed: () => 'mile-per-hour',
    area(base, q) {
      if (q.unit === 'hectare') return 'acre';
      if (q.unit === 'square-kilometer') return 'square-mile';
      return base < 4046.8564224 ? 'square-foot' : 'acre';
    },
  },
};

/** The United Kingdom is metric except on the road. */
const UK_TARGETS = {
  kilometer: 'mile', 'kilometer-per-hour': 'mile-per-hour', 'meter-per-second': 'mile-per-hour', knot: 'mile-per-hour',
};

/**
 * @param {Quantity} q @param {Measurement} measurement
 * @returns {string | null} target unit, or null when the listener already thinks in the source unit
 */
function targetUnit(q, measurement) {
  const def = UNITS[q.unit];
  if (def.home.includes(measurement)) return null;
  if (measurement === 'uk' && Object.hasOwn(UK_TARGETS, q.unit)) return UK_TARGETS[q.unit];
  const base = Math.abs(toBase(q.valueEnd ?? q.value, q.unit));
  const target = TARGET_RULES[measurement === 'us' ? 'us' : 'metric'][def.kind](base, q);
  return target === q.unit ? null : target;
}

/* ------------------------------------------------------------------------------------------------------------------
 * Vocabulary: unit names
 * An alias starting with '=' is case-sensitive ("m" is metres, "M" is not).
 * ---------------------------------------------------------------------------------------------------------------- */

/** Symbols and abbreviations used whatever the language. @type {Record<string, string[]>} */
const UNIT_SYMBOLS = {
  millimeter: ['=mm'],
  centimeter: ['=cm'],
  meter: ['=m'],
  kilometer: ['=km', '=Km', '=KM', 'kms'],
  foot: ['ft'],
  yard: ['yd', 'yds'],
  gram: ['=g'],
  kilogram: ['=kg', '=Kg', '=KG', 'kgs'],
  ounce: ['oz'],
  pound: ['lb', 'lbs'],
  celsius: ['°c', '° c'],
  fahrenheit: ['°f', '° f'],
  milliliter: ['=ml', '=mL'],
  liter: ['=l', '=L'],
  'fluid-ounce': ['fl oz', 'fl. oz', 'floz'],
  gallon: ['gal'],
  'mile-per-hour': ['mph'],
  'kilometer-per-hour': ['km/h', 'km/hr', 'kmh', 'kph', 'kmph'],
  'meter-per-second': ['m/s'],
  'square-meter': ['m²', 'm2', 'sqm'],
  'square-kilometer': ['km²', 'km2'],
  'square-foot': ['ft²', 'ft2', 'sqft'],
  'square-mile': ['mi²'],
  hectare: ['=ha'],
};

/** Hindi in Devanagari. Non-Latin words are matched whatever language the text was labelled as. */
const UNIT_WORDS_DEVANAGARI = {
  kilometer: ['किलोमीटर', 'किलोमीटरों', 'किमी', 'कि.मी.', 'कि.मी', 'कि॰मी॰'],
  meter: ['मीटर', 'मीटरों'],
  centimeter: ['सेंटीमीटर', 'सेमी', 'से.मी.', 'से॰मी॰'],
  millimeter: ['मिलीमीटर', 'मिमी'],
  mile: ['मील', 'मीलों'],
  foot: ['फुट', 'फीट'],
  inch: ['इंच', 'इंचों'],
  yard: ['गज'],
  kilogram: ['किलोग्राम', 'किलो', 'किग्रा', 'कि.ग्रा.', 'कि॰ग्रा॰'],
  gram: ['ग्राम'],
  tonne: ['टन'],
  ounce: ['औंस'],
  liter: ['लीटर', 'लिटर'],
  milliliter: ['मिलीलीटर'],
  gallon: ['गैलन'],
  celsius: ['डिग्री सेल्सियस', 'सेल्सियस', 'डिग्री सेंटीग्रेड', 'सेंटीग्रेड'],
  fahrenheit: ['डिग्री फ़ारेनहाइट', 'फ़ारेनहाइट', 'डिग्री फैरेनहाइट', 'फैरेनहाइट', 'डिग्री फारेनहाईट', 'फारेनहाईट'],
  'kilometer-per-hour': [
    'किलोमीटर प्रति घंटा', 'किलोमीटर प्रति घंटे', 'किलोमीटर प्रति घण्टा', 'किमी प्रति घंटा', 'किमी प्रति घंटे',
  ],
  'mile-per-hour': ['मील प्रति घंटा', 'मील प्रति घंटे'],
  acre: ['एकड़'],
  hectare: ['हेक्टेयर'],
  'square-foot': ['वर्ग फुट', 'वर्ग फीट'],
  'square-meter': ['वर्ग मीटर'],
  'square-kilometer': ['वर्ग किलोमीटर', 'वर्ग किमी'],
  'square-mile': ['वर्ग मील'],
};

/** Words per language (Latin script). 'en' also serves South Asian languages, whose speakers mix English in. */
const UNIT_WORDS = {
  en: {
    millimeter: ['millimeter', 'millimeters', 'millimetre', 'millimetres'],
    centimeter: ['centimeter', 'centimeters', 'centimetre', 'centimetres'],
    meter: ['meter', 'meters', 'metre', 'metres'],
    kilometer: ['kilometer', 'kilometers', 'kilometre', 'kilometres'],
    inch: ['inch', 'inches'],
    foot: ['foot', 'feet'],
    yard: ['yard', 'yards'],
    mile: ['mile', 'miles', '=mi', 'meel'],
    gram: ['gram', 'grams', 'gramme', 'grammes'],
    kilogram: ['kilogram', 'kilograms', 'kilogramme', 'kilogrammes', 'kilo', 'kilos'],
    tonne: ['tonne', 'tonnes', 'metric ton', 'metric tons'],
    ton: ['ton', 'tons'],
    ounce: ['ounce', 'ounces'],
    pound: ['pound', 'pounds'],
    stone: ['stone'],
    fahrenheit: ['fahrenheit', 'degrees fahrenheit', 'degree fahrenheit', 'deg fahrenheit', '=degrees F', '=deg F'],
    celsius: [
      'celsius', 'centigrade', 'degrees celsius', 'degree celsius', 'degrees centigrade', 'deg celsius', '=degrees C',
      '=deg C',
    ],
    'fluid-ounce': ['fluid ounce', 'fluid ounces'],
    pint: ['pint', 'pints'],
    quart: ['quart', 'quarts', 'qt', 'qts'],
    gallon: ['gallon', 'gallons'],
    milliliter: ['milliliter', 'milliliters', 'millilitre', 'millilitres'],
    liter: ['liter', 'liters', 'litre', 'litres'],
    'mile-per-hour': ['miles per hour', 'miles an hour', 'mile per hour', 'mile an hour'],
    'kilometer-per-hour': [
      'kilometers per hour', 'kilometres per hour', 'kilometers an hour', 'kilometres an hour', 'kilometer per hour',
      'kilometre per hour', 'km per hour', 'km an hour',
    ],
    'meter-per-second': ['meters per second', 'metres per second', 'meter per second', 'metre per second'],
    knot: ['knot', 'knots'],
    'square-foot': ['square feet', 'square foot', 'sq ft', 'sq. ft.', 'sq. ft', 'sq.ft.', 'sq.ft', 'sq feet'],
    'square-meter': [
      'square meter', 'square meters', 'square metre', 'square metres', 'sq m', 'sq. m.', 'sq. m', 'sq.m.', 'sq meters',
      'sq metres',
    ],
    'square-yard': ['square yard', 'square yards', 'sq yd', 'sq yds', 'sq. yd.'],
    'square-mile': ['square mile', 'square miles', 'sq mi', 'sq. mi.'],
    'square-kilometer': ['square kilometer', 'square kilometers', 'square kilometre', 'square kilometres', 'sq km', 'sq. km.'],
    acre: ['acre', 'acres'],
    hectare: ['hectare', 'hectares'],
  },
  de: {
    mile: ['meile', 'meilen'],
    foot: ['fuß'],
    inch: ['zoll'],
    kilometer: ['kilometer', 'kilometern'],
    meter: ['meter', 'metern'],
    centimeter: ['zentimeter', 'zentimetern'],
    millimeter: ['millimeter', 'millimetern'],
    kilogram: ['kilogramm', 'kilo'],
    gram: ['gramm'],
    tonne: ['tonne', 'tonnen'],
    ounce: ['unze', 'unzen'],
    liter: ['liter', 'litern'],
    milliliter: ['milliliter', 'millilitern'],
    gallon: ['gallone', 'gallonen'],
    celsius: ['grad celsius'],
    fahrenheit: ['grad fahrenheit'],
    'kilometer-per-hour': ['stundenkilometer', 'kilometer pro stunde'],
    'mile-per-hour': ['meilen pro stunde'],
    'square-meter': ['quadratmeter', 'quadratmetern'],
    'square-kilometer': ['quadratkilometer', 'quadratkilometern'],
    hectare: ['hektar'],
  },
  es: {
    mile: ['milla', 'millas'],
    foot: ['pie', 'pies'],
    inch: ['pulgada', 'pulgadas'],
    kilometer: ['kilómetro', 'kilómetros'],
    meter: ['metro', 'metros'],
    centimeter: ['centímetro', 'centímetros'],
    kilogram: ['kilogramo', 'kilogramos', 'kilo', 'kilos'],
    gram: ['gramo', 'gramos'],
    ounce: ['onza', 'onzas'],
    liter: ['litro', 'litros'],
    gallon: ['galón', 'galones'],
    celsius: ['grados celsius', 'grados centígrados'],
    fahrenheit: ['grados fahrenheit'],
    'kilometer-per-hour': ['kilómetros por hora'],
    'mile-per-hour': ['millas por hora'],
    'square-meter': ['metros cuadrados', 'metro cuadrado'],
    hectare: ['hectárea', 'hectáreas'],
    acre: ['acre', 'acres'],
  },
  fr: {
    mile: ['mile', 'miles'],
    foot: ['pied', 'pieds'],
    inch: ['pouce', 'pouces'],
    kilometer: ['kilomètre', 'kilomètres'],
    meter: ['mètre', 'mètres'],
    centimeter: ['centimètre', 'centimètres'],
    kilogram: ['kilogramme', 'kilogrammes', 'kilo', 'kilos'],
    gram: ['gramme', 'grammes'],
    ounce: ['once', 'onces'],
    liter: ['litre', 'litres'],
    gallon: ['gallon', 'gallons'],
    celsius: ['degrés celsius'],
    fahrenheit: ['degrés fahrenheit'],
    'kilometer-per-hour': ['kilomètres par heure', 'kilomètres-heure'],
    'square-meter': ['mètres carrés', 'mètre carré'],
    hectare: ['hectare', 'hectares'],
  },
};

/* ------------------------------------------------------------------------------------------------------------------
 * Vocabulary: money
 * A value is an ISO 4217 code, or '@family' for words and symbols several currencies share.
 * ---------------------------------------------------------------------------------------------------------------- */

/**
 * Shared names: the speaker's region decides, `fallback` applies elsewhere (null = undecidable, do not convert).
 * @type {Record<string, {fallback: string|null, members: string[]}>}
 */
const CURRENCY_FAMILIES = {
  dollarSign: {
    fallback: 'USD',
    members: 'AUD CAD SGD HKD NZD TWD BSD BBD BZD BMD BND KYD FJD GYD JMD LRD NAD SBD SRD TTD XCD MXN ARS CLP COP UYU DOP CUP'.split(' '),
  },
  dollar: {
    fallback: 'USD',
    members: 'AUD CAD SGD HKD NZD TWD BSD BBD BZD BMD BND KYD FJD GYD JMD LRD NAD SBD SRD TTD XCD'.split(' '),
  },
  rupee: { fallback: 'INR', members: ['INR', 'PKR', 'LKR', 'NPR', 'MUR', 'SCR'] },
  pound: { fallback: 'GBP', members: ['GBP', 'EGP', 'LBP', 'SYP', 'SDG', 'SSP', 'GIP', 'FKP', 'SHP'] },
  yuan: { fallback: 'CNY', members: ['CNY', 'TWD', 'HKD', 'MOP'] },
  dirham: { fallback: 'AED', members: ['AED', 'MAD'] },
  riyal: { fallback: 'SAR', members: ['SAR', 'QAR', 'YER', 'OMR', 'IRR'] },
  lira: { fallback: 'TRY', members: ['TRY', 'LBP'] },
  taka: { fallback: 'INR', members: ['BDT', 'INR'] }, // Bengali "টাকা" is the rupee in India and the taka in Bangladesh
  peso: { fallback: null, members: ['MXN', 'PHP', 'ARS', 'CLP', 'COP', 'UYU', 'DOP', 'CUP'] },
  franc: { fallback: null, members: ['CHF', 'XOF', 'XAF', 'CDF', 'RWF', 'BIF', 'DJF', 'GNF', 'KMF', 'XPF'] },
  krone: { fallback: null, members: ['SEK', 'NOK', 'DKK', 'ISK'] },
  dinar: { fallback: null, members: ['KWD', 'BHD', 'JOD', 'IQD', 'RSD', 'DZD', 'TND', 'LYD', 'MKD'] },
  shilling: { fallback: null, members: ['KES', 'TZS', 'UGX', 'SOS'] },
  guinea: { fallback: null, members: ['EGP', 'SDG', 'SSP'] }, // Arabic "جنيه"
  won: { fallback: null, members: ['KRW', 'KPW'] }, // "won" is also an English verb: only trusted for Korean speakers
};

/** ISO codes recognised as written ("20 USD", "AED 30"). An allow-list: "TOP 10", "PHP 8" and "5 ALL" are not money. */
const CODE_CURRENCIES = ('USD EUR GBP INR JPY CNY AUD CAD SGD HKD NZD CHF SEK NOK DKK AED SAR PKR BDT LKR NPR KRW RUB TRY '
  + 'BRL MXN ZAR THB IDR MYR VND EGP NGN KES ILS PLN CZK HUF QAR KWD BHD OMR TWD').split(' ');
/** …and the ones also accepted in lower case ("20 usd"). */
const LOWERCASE_CODE_CURRENCIES = 'USD EUR GBP INR JPY CNY AUD NZD SGD HKD CHF AED SAR PKR BDT LKR NPR KRW RUB BRL MXN ZAR'.split(' ');

/** Symbols and abbreviations written before the amount. @type {Array<[string, string[]]>} */
const CURRENCY_PREFIXES = [
  ['@dollarSign', ['$']],
  ['USD', ['us$']],
  ['AUD', ['=A$', 'au$']],
  ['CAD', ['=C$', 'ca$']],
  ['SGD', ['=S$', 'sg$']],
  ['HKD', ['hk$']],
  ['NZD', ['nz$']],
  ['BRL', ['=R$']],
  ['MXN', ['mx$']],
  ['TWD', ['nt$']],
  ['INR', ['₹']],
  ['@rupee', ['rs.', 'rs', 'रु.', 'रु', 'रू.', 'रू']],
  ['EUR', ['€']],
  ['@pound', ['£']],
  ['@yenSign', ['¥']],
  ['KRW', ['₩']],
  ['RUB', ['₽']],
  ['TRY', ['₺']],
  ['VND', ['₫']],
  ['THB', ['฿']],
  ['PHP', ['₱']],
  ['NGN', ['₦']],
  ['BDT', ['৳']],
  ['AED', ['د.إ']],
  ['ILS', ['₪']],
  ['UAH', ['₴']],
  ['KZT', ['₸']],
  ['GHS', ['₵']],
  ['IDR', ['=Rp']],
  ['MYR', ['=RM']],
  ['KES', ['=KSh', '=Ksh']],
];

/** Symbols and non-Latin words written after the amount, whatever the language. @type {Array<[string, string[]]>} */
const CURRENCY_SUFFIXES = [
  ['@dollarSign', ['$']],
  ['EUR', ['€', 'यूरो', 'ইউরো', 'يورو']],
  ['@pound', ['£']],
  ['@yenSign', ['¥']],
  ['INR', ['₹']],
  ['KRW', ['₩', '원']],
  ['RUB', ['₽']],
  ['TRY', ['₺']],
  ['VND', ['₫']],
  ['THB', ['฿']],
  ['PHP', ['₱']],
  ['NGN', ['₦']],
  ['BDT', ['৳', 'टका']],
  ['ILS', ['₪']],
  ['AED', ['د.إ']],
  ['PLN', ['zł']],
  ['CZK', ['kč']],
  ['JPY', ['येन', '円']],
  ['@rupee', [
    'रुपये', 'रुपया', 'रुपए', 'रुपयों', 'रुपय', 'रुपै', 'रु.', 'रु', 'रू', 'রুপি', 'ரூபாய்', 'రూపాయలు', 'రూపాయి', 'ರೂಪಾಯಿ', 'രൂപ',
    'રૂપિયા', 'ਰੁਪਏ', 'روپے', 'روپیہ',
  ]],
  ['@dollar', ['डॉलर', 'डालर', 'ডলার', 'டாலர்', 'డాలర్లు', 'ڈالر', 'دولار', 'دولارات', 'دولارا']],
  ['@yuan', ['युआन', '元', '人民币']],
  ['@dirham', ['दिरहम', 'درهم', 'دراهم', 'درهما']],
  ['@riyal', ['रियाल', 'ريال', 'ريالات', 'ريالا']],
  ['@taka', ['টাকা']],
  ['@guinea', ['جنيه', 'جنيها']],
];

/** Currency words per language (Latin script). @type {Record<string, Array<[string, string[]]>>} */
const CURRENCY_WORDS = {
  en: [
    ['@dollar', ['dollar', 'dollars', 'bucks']],
    ['USD', ['us dollar', 'us dollars', 'u.s. dollar', 'u.s. dollars', 'american dollar', 'american dollars']],
    ['AUD', ['australian dollar', 'australian dollars']],
    ['CAD', ['canadian dollar', 'canadian dollars']],
    ['SGD', ['singapore dollar', 'singapore dollars']],
    ['HKD', ['hong kong dollar', 'hong kong dollars']],
    ['NZD', ['new zealand dollar', 'new zealand dollars']],
    ['@rupee', ['rupee', 'rupees', 'rupaye', 'rupay', 'rupaiye', 'rupiya', 'rupaya', 'rupye', 'rs']],
    ['INR', ['indian rupee', 'indian rupees']],
    ['PKR', ['pakistani rupee', 'pakistani rupees']],
    ['LKR', ['sri lankan rupee', 'sri lankan rupees']],
    ['NPR', ['nepalese rupee', 'nepalese rupees', 'nepali rupee', 'nepali rupees']],
    ['EUR', ['euro', 'euros']],
    ['@poundWord', ['pound', 'pounds']],
    ['GBP', ['pound sterling', 'pounds sterling', 'british pound', 'british pounds', 'quid']],
    ['EGP', ['egyptian pound', 'egyptian pounds']],
    ['JPY', ['yen', 'japanese yen']],
    ['CNY', ['yuan', 'chinese yuan', 'renminbi', 'rmb']],
    ['@dirham', ['dirham', 'dirhams']],
    ['AED', ['uae dirham', 'uae dirhams', 'emirati dirham', 'emirati dirhams']],
    ['@riyal', ['riyal', 'riyals']],
    ['SAR', ['saudi riyal', 'saudi riyals']],
    ['BDT', ['taka', 'bangladeshi taka']],
    ['@peso', ['peso', 'pesos']],
    ['MXN', ['mexican peso', 'mexican pesos']],
    ['PHP', ['philippine peso', 'philippine pesos']],
    ['@franc', ['franc', 'francs']],
    ['CHF', ['swiss franc', 'swiss francs']],
    ['@won', ['won']],
    ['KRW', ['korean won', 'south korean won']],
    ['RUB', ['ruble', 'rubles', 'rouble', 'roubles', 'russian ruble', 'russian rubles']],
    ['@lira', ['lira', 'liras']],
    ['TRY', ['turkish lira', 'turkish liras']],
    ['THB', ['baht', 'thai baht']],
    ['IDR', ['rupiah', 'indonesian rupiah']],
    ['MYR', ['ringgit', 'malaysian ringgit']],
    ['VND', ['vietnamese dong']],
    ['NGN', ['naira', 'nigerian naira']],
    ['@shilling', ['shilling', 'shillings']],
    ['KES', ['kenyan shilling', 'kenyan shillings']],
    ['ZAR', ['rand', 'south african rand']],
    ['BRL', ['reais', 'brazilian real', 'brazilian reais']],
    ['ILS', ['shekel', 'shekels']],
    ['PLN', ['zloty', 'zlotys']],
    ['CZK', ['koruna', 'korunas', 'czech koruna']],
    ['HUF', ['forint', 'forints']],
    ['SEK', ['swedish krona', 'swedish kronor', 'kronor']],
    ['NOK', ['norwegian krone', 'norwegian kroner']],
    ['DKK', ['danish krone', 'danish kroner']],
    ['@krone', ['krone', 'kroner', 'krona']],
    ['@dinar', ['dinar', 'dinars']],
  ],
  de: [
    ['EUR', ['euro', 'euros']], ['@dollar', ['dollar', 'dollars', 'us-dollar']], ['JPY', ['yen']],
    ['@rupee', ['rupie', 'rupien']], ['@franc', ['franken']], ['GBP', ['pfund sterling']],
  ],
  es: [
    ['EUR', ['euro', 'euros']], ['@dollar', ['dólar', 'dólares']], ['@peso', ['peso', 'pesos']],
    ['@rupee', ['rupia', 'rupias']], ['JPY', ['yen', 'yenes']], ['GBP', ['libras esterlinas']],
  ],
  fr: [
    ['EUR', ['euro', 'euros']], ['@dollar', ['dollar', 'dollars']], ['@rupee', ['roupie', 'roupies']],
    ['JPY', ['yen', 'yens']], ['GBP', ['livres sterling']],
  ],
  pt: [['EUR', ['euro', 'euros']], ['@dollar', ['dólar', 'dólares']], ['BRL', ['real', 'reais']]],
};

/* ------------------------------------------------------------------------------------------------------------------
 * Matching machinery
 * ---------------------------------------------------------------------------------------------------------------- */

/** @typedef {import('./numerals.js').FoldedText} FoldedText */
/** @typedef {import('./numerals.js').MagnitudeInfo} MagnitudeInfo */

const WORD_CHAR = /[\p{L}\p{M}\p{N}_]/u;
const SPACE_CHAR = /[ \u00A0\u202F]/u;
/** What may not follow a unit: more of a word, a digit, a slash ("km/l") or an apostrophe ("5 l'…"). */
const UNIT_END = "(?![\\p{L}\\p{M}\\p{N}/'])";
const WORD_END = '(?![\\p{L}\\p{M}\\p{N}])';
/** Scripts written without spaces: a word boundary means nothing there. */
const UNSPACED_SCRIPT = /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]$/u;

/** @param {string} text */
const escapeRegExp = (text) => text.replace(/[\\^$.*+?()[\]{}|/]/gu, '\\$&');
/** @param {string} text */
const singleSpaces = (text) => text.replace(/[ \u00A0]+/gu, ' ');

/**
 * @typedef {Object} AliasMatch
 * @property {string} payload   what the alias stands for (a unit id, a currency code or '@family')
 * @property {string} key       the folded alias that matched
 * @property {number} start     index in the folded text
 * @property {number} end
 */

/** Longest-match lookup of table words at a position of folded text. */
class AliasMatcher {
  /**
   * @param {Array<[string, string[]]>} groups [payload, aliases]; the first definition of an alias wins
   * @param {string} boundary regex source asserted after the alias ('' for none)
   */
  constructor(groups, boundary) {
    /** @type {Map<string, {payload: string, exact: Set<string>|null}>} */
    this.index = new Map();
    for (const [payload, aliases] of groups) {
      for (const alias of aliases) {
        const caseSensitive = alias.startsWith('=');
        const folded = foldText(caseSensitive ? alias.slice(1) : alias);
        const key = singleSpaces(folded.lower);
        let entry = this.index.get(key);
        if (!entry) {
          entry = { payload, exact: caseSensitive ? new Set() : null };
          this.index.set(key, entry);
        } else if (entry.payload !== payload) continue;
        if (caseSensitive && entry.exact) entry.exact.add(singleSpaces(folded.cased));
        else entry.exact = null;
      }
    }
    const keys = [...this.index.keys()].sort((a, b) => b.length - a.length);
    const alternatives = keys.map((key) => (
      escapeRegExp(key).replace(/ /gu, '[ \\u00A0]+') + (UNSPACED_SCRIPT.test(key) ? '' : boundary)
    ));
    this.regex = new RegExp(alternatives.length ? `(?:${alternatives.join('|')})` : '(?!)', 'yu');
  }

  /**
   * @param {FoldedText} f @param {number} pos
   * @returns {AliasMatch | null}
   */
  match(f, pos) {
    this.regex.lastIndex = pos;
    const found = this.regex.exec(f.lower);
    if (!found) return null;
    const end = pos + found[0].length;
    const key = singleSpaces(found[0]);
    const entry = this.index.get(key);
    if (!entry) return null;
    if (entry.exact && !entry.exact.has(singleSpaces(f.cased.slice(pos, end)))) return null;
    return { payload: entry.payload, key, start: pos, end };
  }
}

/** @param {Record<string, string[]>} table unit → aliases @returns {Array<[string, string[]]>} */
const unitGroups = (table) => Object.entries(table);

/**
 * @typedef {Object} Vocabulary    everything language-dependent the scanner needs
 * @property {AliasMatcher} units
 * @property {AliasMatcher} prefixes
 * @property {AliasMatcher} suffixes
 * @property {Map<string, MagnitudeInfo>} magnitudeWords
 * @property {RegExp} magnitude   sticky; groups: 1 Latin word, 2 other spaced script, 3 unspaced script
 * @property {RegExp} digits      sticky; a run of digits with the separators the language allows
 * @property {RegExp} rangeWord   sticky; " to " and its equivalents
 * @property {boolean} english    English words apply to this text
 */

/** @type {Map<string, Vocabulary>} */
const VOCABULARIES = new Map();

/** @param {Map<string, MagnitudeInfo>} words */
function buildMagnitudeRegex(words) {
  /** @type {string[]} */
  const latin = [];
  /** @type {string[]} */
  const unspaced = [];
  /** @type {string[]} */
  const other = [];
  for (const word of words.keys()) {
    if (/^[a-z]/u.test(word)) latin.push(word);
    else if (UNSPACED_SCRIPT.test(word)) unspaced.push(word);
    else other.push(word);
  }
  /** @param {string[]} list */
  const alternation = (list) => (list.length
    ? list.sort((a, b) => b.length - a.length).map(escapeRegExp).join('|')
    : '(?!)');
  return new RegExp(
    `(?:[ \\u00A0\\u202F]|-)(${alternation(latin)})${WORD_END}`
    + `|[ \\u00A0\\u202F]?(${alternation(other)})${WORD_END}`
    + `|(${alternation(unspaced)})`,
    'yu',
  );
}

/**
 * Digits with the grouping the language writes: '.' and ',' always; no-break spaces always (nobody types one between
 * two numbers by accident); a plain space where the language groups with spaces or writes a decimal comma (the
 * ISO style "1 234 567,89" is common across continental Europe); an apostrophe only where it is the thousands mark.
 * @param {string} lang
 */
function buildDigitsRegex(lang) {
  const separators = numberSeparators(lang);
  const group = foldKey(separators.group);
  const spaces = `\\u00A0\\u202F\\u2009${/^\s$/u.test(group) || separators.decimal === ',' ? ' ' : ''}`;
  const apostrophe = group === "'" ? "|'\\d{3}(?!\\d)" : '';
  return new RegExp(`\\d+(?:[.,\\u066B\\u066C]\\d+|[${spaces}]\\d{3}(?!\\d)${apostrophe})*`, 'yu');
}

/**
 * @param {string} lang BCP-47 tag of the source text
 * @returns {Vocabulary}
 */
function vocabularyFor(lang) {
  const key = typeof lang === 'string' ? lang : '';
  let vocabulary = VOCABULARIES.get(key);
  if (vocabulary) return vocabulary;

  const language = languageOf(key);
  const english = usesEnglishWords(key);
  const own = language === 'en' ? null : language;

  const units = [...unitGroups(UNIT_SYMBOLS), ...unitGroups(UNIT_WORDS_DEVANAGARI)];
  if (english) units.push(...unitGroups(UNIT_WORDS.en));
  if (own && Object.hasOwn(UNIT_WORDS, own)) units.push(...unitGroups(UNIT_WORDS[own]));

  /** @type {Array<[string, string[]]>} */
  const codes = [
    ...CODE_CURRENCIES.map((code) => /** @type {[string, string[]]} */ ([code, [`=${code}`]])),
    ...LOWERCASE_CODE_CURRENCIES.map((code) => /** @type {[string, string[]]} */ ([code, [code]])),
  ];
  const suffixes = [...CURRENCY_SUFFIXES, ...codes];
  if (english) suffixes.push(...CURRENCY_WORDS.en);
  if (own && Object.hasOwn(CURRENCY_WORDS, own)) suffixes.push(...CURRENCY_WORDS[own]);

  const magnitudeWords = magnitudeWordsFor(key);
  const rangeWords = ['से', ...(english ? ['to'] : []), ...(language === 'de' ? ['bis'] : [])];

  vocabulary = {
    units: new AliasMatcher(units, UNIT_END),
    prefixes: new AliasMatcher([...CURRENCY_PREFIXES, ...codes], ''),
    suffixes: new AliasMatcher(suffixes, WORD_END),
    magnitudeWords,
    magnitude: buildMagnitudeRegex(magnitudeWords),
    digits: buildDigitsRegex(key),
    rangeWord: new RegExp(`[ \\u00A0]+(?:${rangeWords.join('|')})[ \\u00A0]+`, 'yu'),
    english,
  };
  VOCABULARIES.set(key, vocabulary);
  return vocabulary;
}

/**
 * @typedef {Object} Scan   one detection pass
 * @property {FoldedText} f
 * @property {string} lang
 * @property {string} language
 * @property {string} region    where the speaker is from (decides '$', 'gallon', 'IST', day/month order)
 * @property {Vocabulary} words
 */

/* ------------------------------------------------------------------------------------------------------------------
 * Reading numbers and amounts
 * ---------------------------------------------------------------------------------------------------------------- */

/**
 * @typedef {Object} NumberToken
 * @property {number|null} value   null: number words that do not form one number ("nineteen ninety")
 * @property {number} end
 * @property {number} [significant]
 * @property {number} [decimals]
 * @property {boolean} [spelled]
 * @property {boolean} [article]   only "a"/"an": a number solely in front of a magnitude word
 */

/**
 * A number starting exactly at `pos`: digits in any grouping the language allows, or number words.
 * @param {Scan} scan @param {number} pos @param {boolean} allowWords
 * @returns {NumberToken | null}
 */
function readNumber(scan, pos, allowWords) {
  const { lower } = scan.f;
  const code = lower.charCodeAt(pos);
  if (code >= 0x30 && code <= 0x39) {
    scan.words.digits.lastIndex = pos;
    const found = scan.words.digits.exec(lower);
    let raw = found ? found[0] : '';
    while (raw) {
      const detail = parseNumberDetail(raw, scan.lang);
      if (detail) {
        return { value: detail.value, significant: detail.significant, decimals: detail.decimals, end: pos + raw.length };
      }
      const cut = raw.search(/\D\d*$/u); // back off to before the last separator
      if (cut <= 0) break;
      raw = raw.slice(0, cut);
    }
    return null;
  }
  if (!allowWords) return null;
  const words = matchNumberWords(lower, pos, scan.lang);
  if (!words) return null;
  if (words.value === null) return { value: null, end: words.end };
  return { value: words.value, ...precisionOf(words.value), end: words.end, spelled: true, article: Boolean(words.article) };
}

/**
 * May a number start here? Not inside a word or a code ("B12", "v2"), and not inside a date, time, version, decimal
 * or hyphenated figure ("1.2.3", "3:30", "555-1234", "3-2").
 * @param {string} lower @param {number} pos
 */
function numberMayStart(lower, pos) {
  if (pos === 0) return true;
  const previous = lower[pos - 1];
  if (WORD_CHAR.test(previous) || previous === '#') return false;
  return !(pos >= 2 && /[.,:/\-'\u066B\u066C]/u.test(previous) && /\d/u.test(lower[pos - 2]));
}

/** Is the number ending at `end` glued to more figures ("1.2.3", "12:30", "3/4")? @param {string} lower @param {number} end */
function figuresFollow(lower, end) {
  return /[.,:/\u066B\u066C]/u.test(lower[end] ?? '') && /\d/u.test(lower[end + 1] ?? '');
}

/** @param {string} lower @param {number} at @param {number} max @returns {number} index after up to `max` spaces */
function skipSpaces(lower, at, max) {
  let pos = at;
  while (pos - at < max && SPACE_CHAR.test(lower[pos] ?? '')) pos += 1;
  return pos;
}

/** @param {number} value */
const tidy = (value) => Number(value.toPrecision(12));

/**
 * @typedef {Object} Amount   a number, optionally a range, optionally scaled by large-number words
 * @property {number} value
 * @property {number} [valueEnd]
 * @property {number} significant
 * @property {number} decimals
 * @property {number} end           index after the amount (including magnitude words)
 * @property {number} firstEnd      index after the first number
 * @property {boolean} spelled
 * @property {boolean} article
 * @property {boolean} magnitude    scaled by a large-number word or abbreviation
 * @property {boolean} abbreviated  …by a glued abbreviation ("10k", "5m", "2cr"): only meaningful for money
 * @property {number} factor
 * @property {MagnitudeInfo['scale']} scale
 */

const RANGE_DASH = /[ \u00A0]?-[ \u00A0]?/yu;
const BETWEEN_AND = /[ \u00A0]+and[ \u00A0]+/yu;
const MAGNITUDE_ABBREVIATION = /(?:(k|l|mn|mm|m|cr|bn|b|tn|t)|[ \u00A0](cr|bn|mn|tn))(?![\p{L}\p{M}\p{N}])/yu;
const NOT_A_RANGE = Symbol('not-a-range');

/**
 * The upper bound of a range after the first number: "5-10", "5 to 10", "between 5 and 10", "$5-$10".
 * @param {Scan} scan @param {NumberToken} first
 * @param {{words?: boolean, between?: boolean, prefix?: AliasMatch}} opts
 * @returns {NumberToken | null | typeof NOT_A_RANGE} NOT_A_RANGE: hyphenated figures that are no quantity at all
 */
function readRangeEnd(scan, first, opts) {
  const { lower } = scan.f;
  let at = -1;
  let dash = false;
  if (opts.between) {
    BETWEEN_AND.lastIndex = first.end;
    if (BETWEEN_AND.test(lower)) at = BETWEEN_AND.lastIndex;
  } else {
    RANGE_DASH.lastIndex = first.end;
    if (RANGE_DASH.test(lower)) {
      at = RANGE_DASH.lastIndex;
      dash = true;
    } else {
      scan.words.rangeWord.lastIndex = first.end;
      if (scan.words.rangeWord.test(lower)) at = scan.words.rangeWord.lastIndex;
    }
  }
  if (at < 0) return null;
  if (opts.prefix) {
    const again = scan.words.prefixes.match(scan.f, at);
    if (again) {
      if (again.payload !== opts.prefix.payload) return null;
      at = skipSpaces(lower, again.end, 1);
    }
  }
  const second = readNumber(scan, at, Boolean(opts.words) && !dash);
  if (!second || second.value === null || second.article) return null;
  // "3-2", "1-800-555-…", "2020-21": figures joined by hyphens that do not ascend, or that go on, are scores,
  // phone numbers and seasons.
  const goesOn = figuresFollow(lower, second.end) || (lower[second.end] === '-' && /\d/u.test(lower[second.end + 1] ?? ''));
  if (goesOn || second.value <= first.value) return dash ? NOT_A_RANGE : null;
  return second;
}

/**
 * Large-number words after the amount ("2.5 million", "5 lakh crore", "3万") or, for money, a glued abbreviation.
 * @param {Scan} scan @param {Amount} amount @param {{prefix?: AliasMatch}} opts
 */
function readMagnitude(scan, amount, opts) {
  const { lower } = scan.f;
  const { magnitude, magnitudeWords, suffixes } = scan.words;
  let at = amount.end;
  for (let count = 0; count < 3; count += 1) {
    magnitude.lastIndex = at;
    const found = magnitude.exec(lower);
    const info = found ? magnitudeWords.get(found[1] ?? found[2] ?? found[3]) : null;
    if (!info) break;
    amount.factor *= info.value;
    if (info.scale !== 'neutral') amount.scale = info.scale;
    amount.magnitude = true;
    at = magnitude.lastIndex;
  }
  if (!amount.magnitude && !amount.spelled) {
    MAGNITUDE_ABBREVIATION.lastIndex = at;
    const found = MAGNITUDE_ABBREVIATION.exec(lower);
    const info = found ? magnitudeInfo(found[1] ?? found[2], 'en') : null;
    // "10k" is a number only where money makes it one: "$10k", "10k dollars" — never "a 5k run" or "5m tall".
    if (info && (opts.prefix || suffixes.match(scan.f, skipSpaces(lower, MAGNITUDE_ABBREVIATION.lastIndex, 1)))) {
      amount.factor = info.value;
      amount.scale = info.scale;
      amount.magnitude = true;
      amount.abbreviated = true;
      at = MAGNITUDE_ABBREVIATION.lastIndex;
    }
  }
  if (amount.magnitude) {
    amount.value = tidy(amount.value * amount.factor);
    if (amount.valueEnd !== undefined) amount.valueEnd = tidy(amount.valueEnd * amount.factor);
    amount.end = at;
  }
}

/**
 * @param {Scan} scan @param {number} pos
 * @param {{words?: boolean, between?: boolean, prefix?: AliasMatch}} opts
 * @returns {Amount | {invalid: true, end: number} | null} null: no number here; invalid: a number that is no amount
 */
function readAmount(scan, pos, opts) {
  const first = readNumber(scan, pos, Boolean(opts.words));
  if (!first) return null;
  if (first.value === null || figuresFollow(scan.f.lower, first.end)) return { invalid: true, end: first.end };
  /** @type {Amount} */
  const amount = {
    value: first.value,
    valueEnd: undefined,
    significant: first.significant,
    decimals: first.decimals,
    end: first.end,
    firstEnd: first.end,
    spelled: Boolean(first.spelled),
    article: Boolean(first.article),
    magnitude: false,
    abbreviated: false,
    factor: 1,
    scale: 'neutral',
  };
  if (!amount.article) {
    const second = readRangeEnd(scan, first, opts);
    if (second === NOT_A_RANGE) return { invalid: true, end: first.end };
    if (second) {
      amount.valueEnd = second.value;
      amount.end = second.end;
      amount.significant = Math.max(amount.significant, second.significant);
      amount.decimals = Math.max(amount.decimals, second.decimals);
    }
  }
  readMagnitude(scan, amount, opts);
  if (amount.article && !amount.magnitude) return { invalid: true, end: first.end };
  return amount;
}

/* ------------------------------------------------------------------------------------------------------------------
 * Candidates: measurements, money, large numbers
 * ---------------------------------------------------------------------------------------------------------------- */

/**
 * @typedef {Object} Candidate   a Quantity still expressed in folded-text indexes
 * @property {AdaptationKind} kind
 * @property {number} from
 * @property {number} to
 * @property {number} value
 * @property {number} [valueEnd]
 * @property {string} unit
 * @property {number} [significant]
 * @property {number} [decimals]
 * @property {boolean} [compound]
 * @property {MagnitudeInfo['scale']} [scale]
 * @property {string|number} [zone]
 * @property {DateReading} [reading]
 * @property {DateReading} [altReading]
 */

/** @param {string} def 'USD' or '@family' @param {Scan} scan @returns {string | null} ISO 4217 code */
function resolveCurrency(def, scan) {
  if (!def.startsWith('@')) return def;
  const family = def === '@poundWord' ? 'pound' : def.slice(1);
  if (family === 'yenSign') return scan.language === 'zh' || scan.region === 'CN' ? 'CNY' : 'JPY';
  const { fallback, members } = CURRENCY_FAMILIES[family];
  const local = REGION_CURRENCY.get(scan.region);
  return local && members.includes(local) ? local : fallback;
}

/** @param {RegExp} pattern a global pattern @param {string} text @returns {number} index of the last match, or -1 */
function lastMatchIndex(pattern, text) {
  let last = -1;
  for (const match of text.matchAll(pattern)) last = match.index;
  return last;
}

const MONEY_BEFORE = /\b(?:cost|costs|costing|price|priced|prices|pay|pays|paid|paying|spend|spends|spent|worth|charge|charges|charged|fee|fees|salary|wage|wages|earn|earns|earned|buy|buys|bought|sell|sells|sold|owe|owes|owed|fined|budget|rent|refund|cheap|expensive|bill|invoice|money|cash|sterling)\b/gu;
const MONEY_AFTER = /^[ \u00A0]+(?:each|per (?:month|week|year|hour|night|person|head)|a (?:month|week|year|night)|notes?|in cash|fee|fine)\b/u;
const WEIGHT_BEFORE = /\b(?:weigh|weighs|weighed|weighing|weight|heavy|heavier|lighter|lose|lost|losing|gain|gained|gaining|lift|lifts|lifted|carry|carried|overweight|underweight)\b/gu;
const WEIGHT_AFTER = /^[ \u00A0]+(?:of\b|heavy|heavier|lighter|overweight|underweight|in weight)/u;

/**
 * "pounds": money or weight? Decided by nearby words, then by where the speaker is from; undecidable → null.
 * @param {Scan} scan @param {number} from @param {number} to
 * @returns {'currency' | 'mass' | null}
 */
function poundSense(scan, from, to) {
  const { lower } = scan.f;
  const before = lower.slice(Math.max(0, from - 60), from);
  const after = lower.slice(to, to + 40);
  if (/^[ \u00A0]+per[ \u00A0]+square/u.test(after)) return null; // pressure
  // What directly follows is the strongest clue ("pounds of flour", "pounds each") …
  const moneyAfter = MONEY_AFTER.test(after);
  const weightAfter = WEIGHT_AFTER.test(after);
  if (moneyAfter !== weightAfter) return moneyAfter ? 'currency' : 'mass';
  if (moneyAfter && weightAfter) return null;
  // … then the nearest clue before it ("we paid 20 pounds and it weighs 3 pounds").
  const money = lastMatchIndex(MONEY_BEFORE, before);
  const weight = lastMatchIndex(WEIGHT_BEFORE, before);
  if (money !== weight) return money > weight ? 'currency' : 'mass';
  return POUNDS_ARE_WEIGHT_REGIONS.has(scan.region) ? 'mass' : null;
}

const SPEED_CONTEXT = /\b(?:wind|winds|gust|gusts|speed|speeds|sail|sailing|cruise|cruising|boat|ship|vessel|current|airspeed|nautical)\b/u;
const COUNT_NOUN_AFTER = /^[ \u00A0](?:people|users|views|followers|subscribers|customers|downloads|copies|units|shares|jobs|votes|voters|fans|members|households|viewers|visitors|passengers|barrels)\b/u;
const VILLAGE_AFTER = /^[ \u00A0](?:पंचायत|सभा|प्रधान|विकास)/u;
const MOBILE_GENERATIONS = new Set([2, 3, 4, 5, 6]);

/**
 * Words that are units only sometimes: rope knots, stones, "one foot in the door", 5G, "5m users".
 * @param {Scan} scan @param {Amount} amount @param {AliasMatch} match @param {string} unit
 */
function unitIsPlausible(scan, amount, match, unit) {
  const { lower } = scan.f;
  const glued = match.start === amount.end;
  const after = lower.slice(match.end, match.end + 24);
  switch (unit) {
    case 'stone':
      return amount.value !== 1 || amount.valueEnd !== undefined;
    case 'knot':
      return SPEED_CONTEXT.test(lower.slice(Math.max(0, match.start - 80), match.end + 60));
    case 'meter':
      return !(match.key === 'm' && glued && COUNT_NOUN_AFTER.test(after));
    case 'gram':
      if (match.key === 'g' && glued && MOBILE_GENERATIONS.has(amount.value)) return false;
      return !VILLAGE_AFTER.test(after);
    case 'foot':
      return !(amount.spelled && amount.value === 1 && amount.valueEnd === undefined && match.key === 'foot');
    default:
      return true;
  }
}

const INCHES_JOINER = /(?:,?[ \u00A0]and[ \u00A0]|,[ \u00A0]|[ \u00A0])?/yu;
const INCHES_WORD = /[ \u00A0]?(?:inches|inch|in|इंच|"|'')(?![\p{L}\p{M}\p{N}])/yu;
const FEET_INCHES = /([1-9])'[ \u00A0]?(1[01]|\d)(?:"|'')(?![\p{L}\p{N}])/yu;
const FEET_INCHES_OPEN = /([1-9])'(1[01]|\d)(?![\p{L}\p{N}'"/:-])(?![.,]\d)/yu;

/**
 * The inches after whole feet: "5 ft 10 in", "5 feet and 10 inches", "six foot two".
 * @param {Scan} scan @param {AliasMatch} feetUnit @param {number} feet
 * @returns {{value: number, end: number} | null}
 */
function readInches(scan, feetUnit, feet) {
  const { lower } = scan.f;
  INCHES_JOINER.lastIndex = feetUnit.end;
  INCHES_JOINER.exec(lower);
  const at = INCHES_JOINER.lastIndex;
  if (at === feetUnit.end && !/\d/u.test(lower[at] ?? '')) return null;
  const inches = readNumber(scan, at, true);
  if (!inches || inches.value === null || inches.article || !Number.isInteger(inches.value) || inches.value >= 12) return null;
  if (figuresFollow(lower, inches.end)) return null;
  INCHES_WORD.lastIndex = inches.end;
  if (INCHES_WORD.test(lower)) return { value: inches.value, end: INCHES_WORD.lastIndex };
  // "five foot ten": the singular "foot" after a number is the height idiom; "5 feet 10 …" could be anything.
  const idiom = feetUnit.key === 'foot' && feet >= 2 && feet <= 8;
  return idiom && !WORD_CHAR.test(lower[inches.end] ?? '') && lower[inches.end] !== '%'
    ? { value: inches.value, end: inches.end }
    : null;
}

/** @param {string} lower @param {number} pos @returns {Candidate | null} 5'10" */
function matchFeetInches(lower, pos) {
  for (const pattern of [FEET_INCHES, FEET_INCHES_OPEN]) {
    pattern.lastIndex = pos;
    const found = pattern.exec(lower);
    if (found) {
      return {
        kind: 'length', from: pos, to: pattern.lastIndex, value: Number(found[1]) + Number(found[2]) / 12, unit: 'foot',
        significant: 3, decimals: 0, compound: true,
      };
    }
  }
  return null;
}

/** Index of a minus sign or "minus " in front of the number at `from`, or -1. @param {string} lower @param {number} from */
function negativeLead(lower, from) {
  if (lower[from - 1] === '-' && !WORD_CHAR.test(lower[from - 2] ?? '')) return from - 1;
  const word = /(?:^|[^\p{L}\p{M}\p{N}])(minus|negative)[ \u00A0]$/u.exec(lower.slice(Math.max(0, from - 10), from));
  return word ? from - word[1].length - 1 : -1;
}

/**
 * @param {Scan} scan @param {number} from @param {Amount} amount @param {AliasMatch} match
 * @returns {Candidate | null}
 */
function measureCandidate(scan, from, amount, match) {
  const unit = regionalUnit(match.payload, scan.region);
  if (!unitIsPlausible(scan, amount, match, unit)) return null;
  const { kind } = UNITS[unit];
  /** @type {Candidate} */
  const candidate = {
    kind, from, to: match.end, value: amount.value, valueEnd: amount.valueEnd, unit,
    significant: amount.significant, decimals: amount.decimals,
  };
  const single = amount.valueEnd === undefined;
  if (unit === 'foot' && single && !amount.magnitude && Number.isInteger(amount.value)) {
    const inches = readInches(scan, match, amount.value);
    if (inches) {
      candidate.value = amount.value + inches.value / 12;
      candidate.to = inches.end;
      candidate.compound = true;
      candidate.significant = 3;
    }
  }
  if (kind === 'temperature' && single) {
    const lead = negativeLead(scan.f.lower, from);
    if (lead >= 0) {
      candidate.value = -amount.value;
      candidate.from = lead;
    }
  }
  return candidate;
}

/** Names for the large-number word a value was said with. */
const MAGNITUDE_NAMES = {
  indian: new Map([[1e5, 'lakh'], [1e7, 'crore'], [1e9, 'arab'], [1e11, 'kharab'], [1e12, 'lakh-crore']]),
  western: new Map([[1e6, 'million'], [1e9, 'billion'], [1e12, 'trillion']]),
  myriad: new Map([[1e4, 'myriad'], [1e8, 'hundred-million'], [1e12, 'trillion']]),
};

/**
 * What follows the amount decides what it is: a unit, a currency, or nothing (a bare large number).
 * @param {Scan} scan @param {number} from @param {Amount} amount
 * @returns {Candidate | null}
 */
function quantityFromAmount(scan, from, amount) {
  const { lower } = scan.f;
  let at = skipSpaces(lower, amount.end, 2);
  // "5-mile", "20-dollar": a hyphen may join the number to a word
  if (at === amount.end && lower[at] === '-' && /\p{L}/u.test(lower[at + 1] ?? '')) at += 1;

  let unit = amount.abbreviated ? null : scan.words.units.match(scan.f, at);
  let money = scan.words.suffixes.match(scan.f, at);
  if (unit && money) {
    if (unit.end > money.end) money = null;
    else if (money.end > unit.end) unit = null;
    else if (unit.payload === 'pound' && money.payload === '@poundWord') {
      const sense = poundSense(scan, from, unit.end);
      if (!sense) return null;
      if (sense === 'mass') money = null;
      else unit = null;
    } else money = null;
  }
  if (unit) return measureCandidate(scan, from, amount, unit);
  if (money) {
    const code = resolveCurrency(money.payload, scan);
    return code ? moneyCandidate(from, money.end, amount, code) : null;
  }
  if (!amount.magnitude || amount.abbreviated || amount.scale === 'neutral') return null;
  return {
    kind: 'magnitude', from, to: amount.end, value: amount.value, valueEnd: amount.valueEnd,
    unit: MAGNITUDE_NAMES[amount.scale]?.get(amount.factor) ?? amount.scale,
    significant: amount.significant, decimals: amount.decimals, scale: amount.scale,
  };
}

/** @param {number} from @param {number} to @param {Amount} amount @param {string} code @returns {Candidate} */
function moneyCandidate(from, to, amount, code) {
  return {
    kind: 'currency', from, to, value: amount.value, valueEnd: amount.valueEnd, unit: code,
    significant: amount.significant, decimals: amount.decimals,
  };
}

/**
 * "$20", "Rs. 500", "USD 1.2 billion", "$20 Canadian dollars".
 * @param {Scan} scan @param {number} from @param {AliasMatch} prefix @param {Amount} amount
 * @returns {Candidate | null}
 */
function prefixedMoney(scan, from, prefix, amount) {
  let code = resolveCurrency(prefix.payload, scan);
  let to = amount.end;
  const suffix = scan.words.suffixes.match(scan.f, skipSpaces(scan.f.lower, amount.end, 1));
  if (suffix) {
    // A word after the amount may repeat the currency or pin a shared symbol down: "$20 USD", "$20 Canadian dollars".
    const named = resolveCurrency(suffix.payload, scan);
    const family = prefix.payload.startsWith('@') ? CURRENCY_FAMILIES[prefix.payload.slice(1)] : null;
    if (named && (named === code || (family && (family.members.includes(named) || family.fallback === named)))) {
      code = named;
      to = suffix.end;
    }
  }
  return code ? moneyCandidate(from, to, amount, code) : null;
}

/**
 * Try to read a quantity that starts exactly at `pos`.
 * @param {Scan} scan @param {number} pos
 * @returns {{candidate: Candidate | null, next: number}} next: where scanning resumes
 */
function matchAt(scan, pos) {
  const { lower } = scan.f;
  const prefix = scan.words.prefixes.match(scan.f, pos);
  if (prefix) {
    const amount = readAmount(scan, skipSpaces(lower, prefix.end, 1), { prefix });
    const candidate = amount && !('invalid' in amount) ? prefixedMoney(scan, pos, prefix, amount) : null;
    return { candidate, next: candidate ? candidate.to : prefix.end };
  }
  if (!numberMayStart(lower, pos)) return { candidate: null, next: pos + 1 };

  const height = matchFeetInches(lower, pos);
  if (height) return { candidate: height, next: height.to };

  const between = scan.words.english && lower.startsWith('between', pos) && SPACE_CHAR.test(lower[pos + 7] ?? '');
  const start = between ? skipSpaces(lower, pos + 7, 2) : pos;
  const amount = readAmount(scan, start, { words: true, between });
  if (!amount) return { candidate: null, next: pos + 1 };
  if ('invalid' in amount) return { candidate: null, next: between ? start : amount.end };
  if (between && amount.valueEnd === undefined) return { candidate: null, next: start };
  const candidate = quantityFromAmount(scan, pos, amount);
  return { candidate, next: candidate ? candidate.to : between ? start : amount.firstEnd };
}

/** @param {Scan} scan @returns {Candidate[]} */
function findAmounts(scan) {
  const { lower } = scan.f;
  /** @type {Candidate[]} */
  const found = [];
  let pos = 0;
  while (pos < lower.length) {
    if (pos > 0 && WORD_CHAR.test(lower[pos - 1])) {
      pos += 1;
      continue;
    }
    const { candidate, next } = matchAt(scan, pos);
    if (candidate) found.push(candidate);
    pos = Math.max(pos + 1, next);
  }
  return found;
}

/* ------------------------------------------------------------------------------------------------------------------
 * Candidates: clock times with a zone
 * ---------------------------------------------------------------------------------------------------------------- */

/**
 * Zone abbreviations → IANA zone (so daylight saving is applied for the day in question), or a fixed offset in
 * minutes. Abbreviations are only recognised in capitals ("EST", never the French word "est").
 * @type {Record<string, string | number>}
 */
const ZONES = {
  UTC: 0, GMT: 0,
  PST: 'America/Los_Angeles', PDT: 'America/Los_Angeles', PT: 'America/Los_Angeles',
  MST: 'America/Denver', MDT: 'America/Denver', MT: 'America/Denver',
  CST: 'America/Chicago', CDT: 'America/Chicago', CT: 'America/Chicago',
  EST: 'America/New_York', EDT: 'America/New_York', ET: 'America/New_York',
  AKST: 'America/Anchorage', AKDT: 'America/Anchorage', HST: 'Pacific/Honolulu',
  BST: 'Europe/London', WET: 'Europe/Lisbon', WEST: 'Europe/Lisbon', CET: 'Europe/Paris', CEST: 'Europe/Paris',
  EET: 'Europe/Athens', EEST: 'Europe/Athens', MSK: 'Europe/Moscow',
  IST: 'Asia/Kolkata', PKT: 'Asia/Karachi', NPT: 'Asia/Kathmandu', GST: 'Asia/Dubai', JST: 'Asia/Tokyo',
  KST: 'Asia/Seoul', SGT: 'Asia/Singapore', HKT: 'Asia/Hong_Kong', ICT: 'Asia/Bangkok', WIB: 'Asia/Jakarta',
  AEST: 'Australia/Sydney', AEDT: 'Australia/Sydney', AET: 'Australia/Sydney', ACST: 'Australia/Adelaide',
  ACDT: 'Australia/Adelaide', AWST: 'Australia/Perth', NZST: 'Pacific/Auckland', NZDT: 'Pacific/Auckland',
  SAST: 'Africa/Johannesburg', EAT: 'Africa/Nairobi', WAT: 'Africa/Lagos', BRT: 'America/Sao_Paulo',
};

/** Abbreviations that mean something else where the speaker is from. */
const ZONES_BY_REGION = {
  IST: { IE: 'Europe/Dublin', IL: 'Asia/Jerusalem' },
  CST: { CN: 'Asia/Shanghai', TW: 'Asia/Taipei', CU: 'America/Havana' },
  BST: { BD: 'Asia/Dhaka' },
};

const ZONE_WORDS = {
  pacific: 'America/Los_Angeles', mountain: 'America/Denver', central: 'America/Chicago', eastern: 'America/New_York',
};

const TIME_PATTERN = new RegExp(
  '(?<![\\p{L}\\p{N}:.,/-])(\\d{1,2})(?:([:.])(\\d{2}))?(?::\\d{2})?[ \\u00A0\\u202F]?(a\\.?m\\.?|p\\.?m\\.?)?[ \\u00A0\\u202F]?'
  + '(?:((?:utc|gmt)[ \\u00A0]?[+-][ \\u00A0]?\\d{1,2}(?::?\\d{2})?)'
  + `|(${Object.keys(ZONE_WORDS).join('|')})(?:[ \\u00A0](?:standard[ \\u00A0]|daylight[ \\u00A0])?time)?`
  + `|(${Object.keys(ZONES).map((zone) => zone.toLowerCase()).sort((a, b) => b.length - a.length).join('|')}))`
  + '(?![\\p{L}\\p{N}])',
  'gu',
);

/** @param {string} text 'utc+5:30' | 'gmt-8' | 'utc+0530' @returns {number | null} minutes east of UTC */
function parseUtcOffset(text) {
  const found = /([+-])[ \u00A0]?(\d{1,2})(?::?(\d{2}))?$/u.exec(text);
  if (!found) return null;
  const hours = Number(found[2]);
  const minutes = Number(found[3] ?? 0);
  if (hours > 14 || minutes > 59) return null;
  return (found[1] === '-' ? -1 : 1) * (hours * 60 + minutes);
}

/** @param {number} offset minutes east of UTC @returns {string} 'UTC', 'UTC+05:30' */
function offsetLabel(offset) {
  if (offset === 0) return 'UTC';
  const size = Math.abs(offset);
  const two = (/** @type {number} */ n) => String(n).padStart(2, '0');
  return `UTC${offset < 0 ? '-' : '+'}${two(Math.floor(size / 60))}:${two(size % 60)}`;
}

/** @param {Scan} scan @returns {Candidate[]} */
function findTimes(scan) {
  const { lower, cased } = scan.f;
  /** @type {Candidate[]} */
  const found = [];
  TIME_PATTERN.lastIndex = 0;
  for (let match = TIME_PATTERN.exec(lower); match; match = TIME_PATTERN.exec(lower)) {
    const [whole, hourText, separator, minuteText, meridiem, offsetText, zoneWord, abbreviation] = match;
    const to = match.index + whole.length;
    // A bare "5 ET" or "9.30 CET" is too thin to be sure it is a time.
    if (!minuteText && !meridiem) continue;
    if (separator === '.' && !meridiem) continue;
    let hour = Number(hourText);
    const minute = Number(minuteText ?? 0);
    if (minute > 59) continue;
    if (meridiem) {
      if (hour < 1 || hour > 12) continue;
      hour = (hour % 12) + (meridiem.startsWith('p') ? 12 : 0);
    } else if (hour > 23) continue;

    /** @type {string | number | null} */
    let zone = null;
    if (offsetText) zone = parseUtcOffset(offsetText);
    else if (zoneWord) zone = ZONE_WORDS[zoneWord];
    else {
      const code = abbreviation.toUpperCase();
      if (cased.slice(to - code.length, to) !== code) continue;
      zone = ZONES_BY_REGION[code]?.[scan.region] ?? ZONES[code];
    }
    if (zone === null || zone === undefined) continue;
    found.push({
      kind: 'time', from: match.index, to, value: hour * 60 + minute,
      unit: typeof zone === 'number' ? offsetLabel(zone) : zone, zone,
    });
  }
  return found;
}

/* ------------------------------------------------------------------------------------------------------------------
 * Candidates: numeric dates
 * ---------------------------------------------------------------------------------------------------------------- */

const DATE_PATTERN = /(?<![\p{L}\p{N}.,/-])(\d{1,2})([/.-])(\d{1,2})\2(\d{4}|\d{2})(?![\p{L}\p{N}])(?![/.:-]\d)/gu;
/** Regions that write the month first. Everyone else writes the day first (or the year, which is unambiguous). */
const MONTH_FIRST_REGIONS = new Set(['US', 'PR', 'GU', 'VI', 'AS', 'MP', 'UM', 'PH', 'FM', 'MH', 'PW']);

/** @param {number} year @param {number} month @param {number} day */
function isRealDate(year, month, day) {
  if (month < 1 || month > 12 || day < 1) return false;
  return day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** @param {Scan} scan @returns {Candidate[]} */
function findDates(scan) {
  const { lower } = scan.f;
  /** @type {Candidate[]} */
  const found = [];
  DATE_PATTERN.lastIndex = 0;
  for (let match = DATE_PATTERN.exec(lower); match; match = DATE_PATTERN.exec(lower)) {
    const [whole, firstText, separator, secondText, yearText] = match;
    // Two-digit years are only believable in the slash form ("3/4/27"); "10-12-14" could be anything.
    if (yearText.length === 2 && separator !== '/') continue;
    const year = yearText.length === 2 ? 2000 + Number(yearText) : Number(yearText);
    if (year < 1900 || year > 2100) continue;
    const first = Number(firstText);
    const second = Number(secondText);
    /** @type {DateReading | null} */
    const dayFirst = isRealDate(year, second, first) ? { year, month: second, day: first, order: 'dmy' } : null;
    /** @type {DateReading | null} */
    const monthFirst = isRealDate(year, first, second) ? { year, month: first, day: second, order: 'mdy' } : null;
    if (!dayFirst && !monthFirst) continue;

    let reading = dayFirst ?? monthFirst;
    /** @type {DateReading | undefined} */
    let altReading;
    // Dotted dates ("03.04.2027") are a day-first convention; slashes and hyphens are used both ways.
    if (dayFirst && monthFirst && first !== second && separator !== '.') {
      const usual = MONTH_FIRST_REGIONS.has(scan.region) ? monthFirst : dayFirst;
      reading = usual;
      altReading = usual === dayFirst ? monthFirst : dayFirst;
    } else if (dayFirst && monthFirst && first === second && MONTH_FIRST_REGIONS.has(scan.region)) {
      reading = monthFirst;
    }
    found.push({
      kind: 'date', from: match.index, to: match.index + whole.length,
      value: Date.UTC(reading.year, reading.month - 1, reading.day), unit: reading.order, reading, altReading,
    });
  }
  return found;
}

/* ------------------------------------------------------------------------------------------------------------------
 * Detection
 * ---------------------------------------------------------------------------------------------------------------- */

/**
 * Longest match wins where candidates overlap.
 * @param {Candidate[]} candidates
 * @returns {Candidate[]} in text order
 */
function resolveOverlaps(candidates) {
  const byLength = [...candidates].sort((a, b) => (b.to - b.from) - (a.to - a.from) || a.from - b.from);
  /** @type {Candidate[]} */
  const kept = [];
  for (const candidate of byLength) {
    if (kept.every((other) => candidate.to <= other.from || candidate.from >= other.to)) kept.push(candidate);
  }
  return kept.sort((a, b) => a.from - b.from);
}

/**
 * Find the quantities in a text. Detection only: nothing is converted and nothing depends on a listener.
 * @param {string} text
 * @param {string} [lang] BCP-47 tag of the text ('en', 'hi', 'de-CH' …); decides number formats and vocabulary
 * @param {{srcRegion?: string}} [opts] where the speaker is from, when it is not part of `lang`
 * @returns {Quantity[]} in text order, never overlapping; start/end are UTF-16 offsets into `text`
 */
export function detectQuantities(text, lang, opts) {
  if (typeof text !== 'string' || !text) return [];
  const tag = typeof lang === 'string' ? lang : '';
  const given = typeof opts?.srcRegion === 'string' ? opts.srcRegion.trim().toUpperCase() : '';
  /** @type {Scan} */
  const scan = {
    f: foldText(text),
    lang: tag,
    language: languageOf(tag),
    region: given || regionOf(tag),
    words: vocabularyFor(tag),
  };
  const candidates = resolveOverlaps([...findDates(scan), ...findTimes(scan), ...findAmounts(scan)]);
  return candidates.map(({ from, to, ...rest }) => {
    const start = scan.f.starts[from];
    // Marks that folding dropped (a nukta, a combining accent) still belong to the last matched letter.
    const end = scan.f.ends[to - 1] + /^\p{M}*/u.exec(text.slice(scan.f.ends[to - 1]))[0].length;
    /** @type {Quantity} */
    const quantity = { kind: rest.kind, start, end, source: text.slice(start, end), value: rest.value, unit: rest.unit };
    for (const [key, value] of Object.entries(rest)) if (value !== undefined) quantity[key] = value;
    return quantity;
  });
}

/* ------------------------------------------------------------------------------------------------------------------
 * Formatting (Intl only)
 * ---------------------------------------------------------------------------------------------------------------- */

/**
 * @typedef {Object} Listener   validated preferences plus the context of one adapt() call
 * @property {string} locale
 * @property {Measurement} measurement
 * @property {'indian'|'western'} numbering
 * @property {string} currency
 * @property {string} timeZone
 * @property {FxRates | null} rates
 * @property {number} now      epoch milliseconds
 */

/**
 * Format one number or a range as parts. Equal bounds collapse to a single number.
 * @param {Intl.NumberFormat} format @param {number} low @param {number} [high]
 * @returns {Array<{type: string, value: string, source?: string}>}
 */
function numberParts(format, low, high) {
  if (high === undefined || high === low) return format.formatToParts(low);
  const ranged = /** @type {any} */ (format);
  if (typeof ranged.formatRangeToParts === 'function') return ranged.formatRangeToParts(low, high);
  return [
    ...format.formatToParts(low).map((part) => ({ ...part, source: 'startRange' })),
    { type: 'literal', value: '\u2013', source: 'shared' },
    ...format.formatToParts(high).map((part) => ({ ...part, source: 'endRange' })),
  ];
}

/** @param {Array<{value: string}>} parts */
const joinParts = (parts) => parts.map((part) => part.value).join('');

/**
 * How the listener scales a large value in words: the divisor and what follows the scaled number
 * (25 lakh → 1e5 and ' lakh'; 1.2 billion → 1e9 and ' billion'; 12億 → 1e8 and '億').
 * @param {number} value @param {Listener} listener
 * @returns {{divisor: number, suffix: string} | null} null when the value is said as a plain number
 */
function scaleWords(value, listener) {
  if (listener.numbering === 'indian') {
    const scale = indianScale(value);
    return scale ? { divisor: scale.divisor, suffix: ` ${indianScaleLabel(scale.words, listener.locale)}` } : null;
  }
  if (Math.abs(value) < 1e6) return null;
  const locale = compactLocale(listener.locale, 'western');
  if (!locale) return null;
  const parts = new Intl.NumberFormat(locale, { notation: 'compact', compactDisplay: 'long', maximumFractionDigits: 6 })
    .formatToParts(Math.abs(value));
  let digits = '';
  let lastNumeric = -1;
  let firstWord = -1;
  parts.forEach((part, index) => {
    if (part.type === 'integer' || part.type === 'fraction') {
      digits += toDigits(part.value, 'latn');
      lastNumeric = index;
    } else if (part.type === 'decimal') digits += '.';
    else if (part.type === 'compact' && firstWord < 0) firstWord = index;
  });
  const scaled = Number(digits);
  if (!(scaled > 0) || firstWord < lastNumeric) return null; // no scale word, or a locale that puts it first
  return { divisor: 10 ** Math.round(Math.log10(Math.abs(value) / scaled)), suffix: joinParts(parts.slice(lastNumeric + 1)) };
}

/**
 * @param {number} low @param {number | undefined} high @param {string} unit @param {Intl.NumberFormatOptions} digits
 * @param {Listener} listener
 * @returns {string} e.g. '8 km', '8–16 km', '111 m²'
 */
function formatMeasure(low, high, unit, digits, listener) {
  const def = UNITS[unit];
  const compact = Math.abs(high ?? low) >= 1e6 ? compactLocale(listener.locale, listener.numbering) : null;
  const format = new Intl.NumberFormat(compact ?? listener.locale, {
    style: 'unit', unit: def.intl ?? def.squareOf, unitDisplay: 'short', ...digits,
    ...(compact ? { notation: 'compact', compactDisplay: 'long' } : {}),
  });
  const parts = numberParts(format, low, high);
  // ECMA-402 has no square units: print the length unit the locale's way and square it.
  return def.intl ? joinParts(parts) : parts.map((part) => (part.type === 'unit' ? `${part.value}²` : part.value)).join('');
}

/**
 * Money the way the listener writes it: '₹1,870', '$5.35', '₹11,200 crore', '$3.18 million', '1,2 Milliarden €'.
 * @param {number} low @param {number | undefined} high @param {string} currency @param {Listener} listener
 */
function formatMoney(low, high, currency, listener) {
  const top = Math.abs(high ?? low);
  const scale = scaleWords(top, listener);
  if (scale) {
    const format = new Intl.NumberFormat(listener.locale, {
      style: 'currency', currency, minimumFractionDigits: 0, maximumFractionDigits: 2,
    });
    const parts = numberParts(format, low / scale.divisor, high === undefined ? undefined : high / scale.divisor);
    // The scale word belongs right after each number, wherever the locale puts the currency sign.
    /** @type {Map<string, number>} */
    const lastNumeric = new Map();
    parts.forEach((part, index) => {
      if (part.type === 'integer' || part.type === 'fraction') lastNumeric.set(part.source ?? 'single', index);
    });
    const after = new Set(lastNumeric.values());
    return parts.map((part, index) => (after.has(index) ? part.value + scale.suffix : part.value)).join('');
  }
  /** @type {Intl.NumberFormatOptions} */
  const options = { style: 'currency', currency };
  if (top >= 100) Object.assign(options, { minimumFractionDigits: 0, maximumFractionDigits: 0 });
  else if (Math.abs(low) < 0.005) Object.assign(options, { maximumSignificantDigits: 2 });
  return joinParts(numberParts(new Intl.NumberFormat(listener.locale, options), low, high));
}

/**
 * A large number or range in the listener's counting system: '25 lakh', '20–30 million', '500,000'.
 * @param {number} low @param {number | undefined} high @param {Listener} listener
 */
function formatMagnitude(low, high, listener) {
  if (high === undefined) return describeMagnitude(low, listener.numbering, listener.locale);
  const plain = new Intl.NumberFormat(listener.locale, { maximumFractionDigits: 2 });
  const scale = scaleWords(high, listener);
  if (!scale) return joinParts(numberParts(plain, low, high));
  return joinParts(numberParts(plain, low / scale.divisor, high / scale.divisor)) + scale.suffix;
}

/**
 * A body height for a listener who thinks in feet and inches: '5 ft 10 in'.
 * @param {number} meters @param {Listener} listener
 * @returns {{value: number, text: string} | null}
 */
function feetAndInches(meters, listener) {
  if (typeof Intl.ListFormat !== 'function') return null;
  const totalInches = Math.round(meters / UNITS.inch.factor);
  const feet = Math.floor(totalInches / 12);
  const inches = totalInches % 12;
  /** @param {number} value @param {string} unit */
  const one = (value, unit) => new Intl.NumberFormat(listener.locale, { style: 'unit', unit, unitDisplay: 'short' }).format(value);
  const pieces = inches === 0 ? [one(feet, 'foot')] : [one(feet, 'foot'), one(inches, 'inch')];
  return { value: totalInches / 12, text: new Intl.ListFormat(listener.locale, { type: 'unit', style: 'narrow' }).format(pieces) };
}

/* ------------------------------------------------------------------------------------------------------------------
 * Time zones
 * ---------------------------------------------------------------------------------------------------------------- */

/** @type {Map<string, Intl.DateTimeFormat>} */
const ZONE_CLOCKS = new Map();

/**
 * @param {string | number} zone IANA zone, or a fixed offset in minutes
 * @param {number} instant epoch milliseconds
 * @returns {number} minutes east of UTC in that zone at that instant (daylight saving included)
 */
function zoneOffset(zone, instant) {
  if (typeof zone === 'number') return zone;
  let clock = ZONE_CLOCKS.get(zone);
  if (!clock) {
    clock = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric',
      minute: 'numeric', second: 'numeric',
    });
    ZONE_CLOCKS.set(zone, clock);
  }
  /** @type {Record<string, number>} */
  const wall = {};
  for (const part of clock.formatToParts(instant)) if (part.type !== 'literal') wall[part.type] = Number(part.value);
  const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
  return Math.round((asUtc - Math.floor(instant / 1000) * 1000) / 60000);
}

/** @param {string | number} zone @param {number} instant @returns {{day: number, minutes: number}} local day (as UTC midnight ms) and minutes after midnight */
function wallClock(zone, instant) {
  const local = new Date(instant + zoneOffset(zone, instant) * 60000);
  return {
    day: Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()),
    minutes: local.getUTCHours() * 60 + local.getUTCMinutes(),
  };
}

/** @param {string | number} zone @param {number} day local day as UTC midnight ms @param {number} minutes @returns {number} the instant of that wall-clock time */
function instantAt(zone, day, minutes) {
  const wall = day + minutes * 60000;
  const guess = wall - zoneOffset(zone, wall) * 60000;
  return wall - zoneOffset(zone, guess) * 60000; // second pass settles the hours around a daylight-saving change
}

/* ------------------------------------------------------------------------------------------------------------------
 * Localising each kind
 * ---------------------------------------------------------------------------------------------------------------- */

/** @param {number} exact @param {number} rounded */
const wasRounded = (exact, rounded) => Math.abs(exact - rounded) > 1e-9 * Math.max(1, Math.abs(exact));

/**
 * @param {Quantity} q
 * @param {Adaptation['out']} out @param {boolean} approx @param {Adaptation['status']} status
 * @param {{note?: string, alt?: string}} [extra]
 * @returns {Adaptation}
 */
function adaptation(q, out, approx, status, extra = {}) {
  /** @type {Adaptation} */
  const result = { kind: q.kind, start: q.start, end: q.end, source: q.source, value: q.value, unit: q.unit, out, approx, status };
  if (q.valueEnd !== undefined) result.valueEnd = q.valueEnd;
  if (extra.note) result.note = extra.note;
  if (extra.alt) result.alt = extra.alt;
  return result;
}

/**
 * Round like a person would: two or three significant digits, never claiming much more precision than was said.
 * One digit more than the source where the result is a whole number anyway ("1200 sq ft" → 111 m², "65 mph" →
 * 105 km/h), no extra digit where it would become a decimal ("12 stone" → 76 kg, not 76.2; "26.2 miles" → 42.2 km).
 * Temperatures go to whole degrees unless a decimal was given.
 * @param {Quantity} q
 * @param {number} largest the converted value (the upper bound of a range)
 * @returns {{round: (value: number) => number, digits: Intl.NumberFormatOptions}}
 */
function roundingFor(q, largest) {
  if (q.kind === 'temperature') {
    const places = q.decimals > 0 ? 1 : 0;
    return { round: (value) => Number(value.toFixed(places)) + 0, digits: { maximumFractionDigits: places } };
  }
  const said = q.significant ?? 1;
  let significant = Math.min(3, Math.max(2, said + 1));
  if (q.compound) significant = 3;
  else if (Math.abs(largest) < 100) significant = Math.min(significant, Math.max(2, said));
  return { round: (value) => Number(value.toPrecision(significant)), digits: { maximumSignificantDigits: significant } };
}

/** @param {Quantity} q @param {Listener} listener @returns {Adaptation | null} */
function localizeMeasure(q, listener) {
  const target = targetUnit(q, listener.measurement);
  if (!target) return null;
  /** @param {number} value */
  const convert = (value) => fromBase(toBase(value, q.unit), target);
  const exact = convert(q.value);

  if (listener.measurement === 'us' && q.unit === 'centimeter' && q.valueEnd === undefined) {
    const meters = toBase(q.value, q.unit);
    const height = meters >= 1.2 && meters <= 2.3 ? feetAndInches(meters, listener) : null;
    if (height) return adaptation(q, { value: height.value, unit: 'foot', text: height.text }, true, 'converted');
  }

  const exactHigh = q.valueEnd === undefined ? exact : convert(q.valueEnd);
  const { round, digits } = roundingFor(q, exactHigh);
  const low = round(exact);
  if (q.valueEnd === undefined) {
    return adaptation(q, { value: low, unit: target, text: formatMeasure(low, undefined, target, digits, listener) },
      wasRounded(exact, low), 'converted');
  }
  const high = round(exactHigh);
  return adaptation(q, { value: low, valueEnd: high, unit: target, text: formatMeasure(low, high, target, digits, listener) },
    wasRounded(exact, low) || wasRounded(exactHigh, high), 'converted');
}

/** @param {Quantity} q @param {Listener} listener @returns {Adaptation | null} */
function localizeMoney(q, listener) {
  if (!listener.currency || q.unit === listener.currency) return null;
  const rates = listener.rates ?? STATIC_RATES;
  /** @param {string} code */
  const perBase = (code) => (code === rates.base ? 1 : rates.rates[code]);
  const from = perBase(q.unit);
  const to = perBase(listener.currency);
  if (!isRate(from) || !isRate(to)) return null;
  /** @param {number} value */
  const convert = (value) => Number((value / from * to).toPrecision(3));
  const low = convert(q.value);
  const high = q.valueEnd === undefined ? undefined : convert(q.valueEnd);
  /** @type {Adaptation['out']} */
  const out = { value: low, unit: listener.currency, text: formatMoney(low, high, listener.currency, listener) };
  if (high !== undefined) out.valueEnd = high;
  return adaptation(q, out, true, 'converted', { note: rates.source === 'static' ? 'fx-static' : undefined });
}

/** @param {number} value @param {'indian'|'western'} numbering @returns {{divisor: number, unit: string}} */
function magnitudeScale(value, numbering) {
  const size = Math.abs(value);
  if (numbering === 'indian') {
    const scale = indianScale(size);
    return scale ? { divisor: scale.divisor, unit: scale.words.join('-') } : { divisor: 1, unit: 'number' };
  }
  if (size >= 1e12) return { divisor: 1e12, unit: 'trillion' };
  if (size >= 1e9) return { divisor: 1e9, unit: 'billion' };
  return size >= 1e6 ? { divisor: 1e6, unit: 'million' } : { divisor: 1, unit: 'number' };
}

/** @param {Quantity} q @param {Listener} listener @returns {Adaptation | null} */
function localizeMagnitude(q, listener) {
  if (!q.scale || q.scale === 'neutral' || q.scale === listener.numbering) return null;
  const top = q.valueEnd ?? q.value;
  const { divisor, unit } = magnitudeScale(top, listener.numbering);
  /** @param {number} value */
  const shown = (value) => Number((value / divisor).toFixed(2));
  const approx = [q.value, top].some((value) => wasRounded(value / divisor, shown(value)));
  /** @type {Adaptation['out']} */
  const out = { value: q.value, unit, text: formatMagnitude(q.value, q.valueEnd, listener) };
  if (q.valueEnd !== undefined) out.valueEnd = q.valueEnd;
  return adaptation(q, out, approx, 'converted');
}

/** @param {Quantity} q @param {Listener} listener @returns {Adaptation | null} */
function localizeTime(q, listener) {
  if (q.zone === undefined || !listener.timeZone) return null;
  // The speaker means today on their own calendar.
  const spoken = wallClock(q.zone, listener.now);
  const instant = instantAt(q.zone, spoken.day, q.value);
  if (zoneOffset(q.zone, instant) === zoneOffset(listener.timeZone, instant)) return null;
  const heard = wallClock(listener.timeZone, instant);
  const text = new Intl.DateTimeFormat(listener.locale, {
    hour: 'numeric', minute: '2-digit', timeZone: listener.timeZone, timeZoneName: 'short',
  }).format(instant);
  const note = heard.day > spoken.day ? 'tz-next-day' : heard.day < spoken.day ? 'tz-prev-day' : undefined;
  return adaptation(q, { value: heard.minutes, unit: listener.timeZone, text }, false, 'converted', { note });
}

/** @type {Map<string, string>} */
const DATE_ORDERS = new Map();

/** @param {string} locale @returns {string} the order a locale writes numeric dates in: 'dmy' | 'mdy' | 'ymd' | … */
function dateOrder(locale) {
  let order = DATE_ORDERS.get(locale);
  if (order === undefined) {
    order = new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'numeric', day: 'numeric', timeZone: 'UTC' })
      .formatToParts(Date.UTC(2001, 1, 3))
      .filter((part) => part.type === 'day' || part.type === 'month' || part.type === 'year')
      .map((part) => part.type[0])
      .join('');
    DATE_ORDERS.set(locale, order);
  }
  return order;
}

/** @param {Quantity} q @param {Listener} listener @returns {Adaptation | null} */
function localizeDate(q, listener) {
  if (!q.reading) return null;
  const format = new Intl.DateTimeFormat(listener.locale, { dateStyle: 'medium', timeZone: 'UTC' });
  /** @param {DateReading} reading */
  const show = (reading) => format.format(Date.UTC(reading.year, reading.month - 1, reading.day));
  const out = { value: q.value, unit: 'date', text: show(q.reading) };
  if (q.altReading) {
    return adaptation(q, out, false, 'ambiguous', { note: 'date-mdy-dmy', alt: show(q.altReading) });
  }
  // Unambiguous: worth a chip only when the listener would write the fields in another order.
  const listenerOrder = dateOrder(listener.locale);
  const sameEitherWay = q.reading.day === q.reading.month && (listenerOrder === 'dmy' || listenerOrder === 'mdy');
  if (sameEitherWay || listenerOrder === q.reading.order) return null;
  return adaptation(q, out, false, 'info');
}

/** @type {Record<AdaptationKind, (q: Quantity, listener: Listener) => Adaptation | null>} */
const LOCALIZERS = {
  length: localizeMeasure, mass: localizeMeasure, temperature: localizeMeasure, volume: localizeMeasure,
  speed: localizeMeasure, area: localizeMeasure, currency: localizeMoney, magnitude: localizeMagnitude,
  time: localizeTime, date: localizeDate,
};

/** @param {string} timeZone @returns {string} the zone if Intl knows it, else '' */
function validTimeZone(timeZone) {
  if (typeof timeZone !== 'string' || !timeZone) return '';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(0);
    return timeZone;
  } catch {
    return '';
  }
}

/**
 * Restate the quantities of `text` in the listener's conventions.
 * Returns only items whose source form differs from what the listener is used to; an empty array is the common case.
 * Deterministic for a given (text, srcLang, prefs, ctx): nothing is fetched and no ambient locale or clock is read
 * when ctx.now is given.
 * @param {string} text        source-language text
 * @param {string} srcLang     BCP-47 tag of the text
 * @param {LocalePrefs} prefs  the listener's conventions (see defaultPrefs)
 * @param {{rates?: FxRates|null, now?: Date|number, srcRegion?: string}} [ctx]
 *        rates: from loadRates() (STATIC_RATES when absent); now: the moment of speaking (for time zones);
 *        srcRegion: where the speaker is from ('$' in AU, 'IST' in IE, day/month order)
 * @returns {Adaptation[]} in text order
 */
export function adapt(text, srcLang, prefs, ctx = {}) {
  if (typeof text !== 'string' || !text || !prefs) return [];
  const quantities = detectQuantities(text, srcLang, { srcRegion: ctx?.srcRegion });
  if (quantities.length === 0) return [];
  const rates = ctx?.rates && typeof ctx.rates.rates === 'object' && ctx.rates.rates !== null ? ctx.rates : null;
  const now = ctx?.now === undefined || ctx?.now === null ? Date.now() : Number(ctx.now);
  /** @type {Listener} */
  const listener = {
    locale: resolveLocale(prefs.locale),
    measurement: prefs.measurement === 'us' || prefs.measurement === 'uk' ? prefs.measurement : 'metric',
    numbering: prefs.numbering === 'indian' ? 'indian' : 'western',
    currency: typeof prefs.currency === 'string' && ISO_CURRENCY.test(prefs.currency.toUpperCase()) ? prefs.currency.toUpperCase() : '',
    timeZone: validTimeZone(prefs.timeZone),
    rates,
    now: Number.isFinite(now) ? now : Date.now(),
  };
  /** @type {Adaptation[]} */
  const adaptations = [];
  for (const quantity of quantities) {
    try {
      const result = LOCALIZERS[quantity.kind](quantity, listener);
      if (result) adaptations.push(result);
    } catch (error) {
      // Intl rejects what it does not know (a currency code or unit missing from an old runtime): skip that chip.
      if (!(error instanceof RangeError)) throw error;
    }
  }
  return adaptations;
}
