import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { STATIC_RATES, adapt, defaultPrefs, detectQuantities, loadRates, regionOf } from '../../web/js/l10n/adapt.js';

/* ------------------------------------------------------------------------------------------------------------------
 * Fixtures. Expected strings are produced with the same Intl calls the module is specified to use, so the tests do
 * not depend on the ICU version of the machine running them.
 * ---------------------------------------------------------------------------------------------------------------- */

const INDIA = { locale: 'en-IN', measurement: 'metric', currency: 'INR', timeZone: 'Asia/Kolkata', numbering: 'indian' };
const HINDI = { ...INDIA, locale: 'hi-IN' };
const USA = { locale: 'en-US', measurement: 'us', currency: 'USD', timeZone: 'America/New_York', numbering: 'western' };
const BRITAIN = { locale: 'en-GB', measurement: 'uk', currency: 'GBP', timeZone: 'Europe/London', numbering: 'western' };
const GERMANY = { locale: 'de-DE', measurement: 'metric', currency: 'EUR', timeZone: 'Europe/Berlin', numbering: 'western' };

/** Round numbers so converted amounts can be checked by hand. */
const RATES = {
  base: 'USD',
  date: '2027-01-02',
  source: 'live',
  rates: { USD: 1, INR: 80, EUR: 0.5, GBP: 0.8, JPY: 160, CNY: 8, AUD: 1.6, CAD: 1.25, MXN: 20, AED: 4, PKR: 250 },
};
const JANUARY = new Date('2027-01-15T12:00:00Z');
const JULY = new Date('2027-07-15T12:00:00Z');
const CTX = { rates: RATES, now: JANUARY, srcRegion: 'US' };

const NBSP = '\u00A0';
const NNBSP = '\u202F';

const unit = (locale, value, unitId, options = {}) => (
  new Intl.NumberFormat(locale, { style: 'unit', unit: unitId, unitDisplay: 'short', ...options }).format(value)
);
const unitRange = (locale, low, high, unitId) => (
  /** @type {any} */ (new Intl.NumberFormat(locale, { style: 'unit', unit: unitId, unitDisplay: 'short' })).formatRange(low, high)
);
const squared = (locale, value, lengthUnit) => (
  new Intl.NumberFormat(locale, { style: 'unit', unit: lengthUnit, unitDisplay: 'short' })
    .formatToParts(value).map((part) => (part.type === 'unit' ? `${part.value}²` : part.value)).join('')
);
const money = (locale, value, currency, options = {}) => (
  new Intl.NumberFormat(locale, { style: 'currency', currency, ...options }).format(value)
);
const wholeMoney = (locale, value, currency) => money(locale, value, currency, { minimumFractionDigits: 0, maximumFractionDigits: 0 });
const clock = (prefs, instant) => new Intl.DateTimeFormat(prefs.locale, {
  hour: 'numeric', minute: '2-digit', timeZone: prefs.timeZone, timeZoneName: 'short',
}).format(new Date(instant));
const day = (locale, year, month, date) => (
  new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(Date.UTC(year, month - 1, date))
);

/** The single adaptation a text must produce. */
function one(text, lang, prefs, ctx = CTX) {
  const found = adapt(text, lang, prefs, ctx);
  assert.equal(found.length, 1, `${JSON.stringify(text)} → ${JSON.stringify(found.map((item) => item.source))}`);
  assert.equal(text.slice(found[0].start, found[0].end), found[0].source, 'offsets slice back to the source');
  return found[0];
}

/** Assert that a text produces nothing for the listener. */
function none(text, lang, prefs, ctx = CTX) {
  assert.deepEqual(adapt(text, lang, prefs, ctx), [], JSON.stringify(text));
}

/* ------------------------------------------------------------------------------------------------------------------ */

describe('defaultPrefs', () => {
  it('derives measurement, currency and numbering from the region', () => {
    assert.deepEqual(defaultPrefs('en-US', 'America/Chicago'), {
      locale: 'en-US', measurement: 'us', currency: 'USD', timeZone: 'America/Chicago', numbering: 'western',
    });
    assert.deepEqual(defaultPrefs('hi-IN', 'Asia/Kolkata'), {
      locale: 'hi-IN', measurement: 'metric', currency: 'INR', timeZone: 'Asia/Kolkata', numbering: 'indian',
    });
    assert.deepEqual(defaultPrefs('en-GB', 'Europe/London'), {
      locale: 'en-GB', measurement: 'uk', currency: 'GBP', timeZone: 'Europe/London', numbering: 'western',
    });
  });

  it('uses US customary units only for US, LR and MM', () => {
    assert.equal(defaultPrefs('en-LR').measurement, 'us');
    assert.equal(defaultPrefs('my-MM').measurement, 'us');
    for (const locale of ['en-CA', 'en-AU', 'fr-FR', 'ja-JP', 'es-MX', 'en-IE']) {
      assert.equal(defaultPrefs(locale).measurement, 'metric', locale);
    }
  });

  it('counts in lakh and crore for IN, PK, BD, NP and LK', () => {
    const expected = { 'en-IN': 'INR', 'ur-PK': 'PKR', 'bn-BD': 'BDT', 'ne-NP': 'NPR', 'si-LK': 'LKR' };
    for (const [locale, currency] of Object.entries(expected)) {
      const prefs = defaultPrefs(locale);
      assert.equal(prefs.numbering, 'indian', locale);
      assert.equal(prefs.currency, currency, locale);
    }
    assert.equal(defaultPrefs('en-SG').numbering, 'western');
  });

  it('knows the currency of regions around the world and falls back to USD', () => {
    const expected = {
      'de-DE': 'EUR', 'fr-FR': 'EUR', 'ja-JP': 'JPY', 'zh-CN': 'CNY', 'ar-AE': 'AED', 'ar-SA': 'SAR', 'pt-BR': 'BRL',
      'es-MX': 'MXN', 'en-AU': 'AUD', 'en-CA': 'CAD', 'en-SG': 'SGD', 'zh-HK': 'HKD', 'en-NZ': 'NZD', 'de-CH': 'CHF',
      'sv-SE': 'SEK', 'nb-NO': 'NOK', 'da-DK': 'DKK', 'ko-KR': 'KRW', 'ru-RU': 'RUB', 'tr-TR': 'TRY', 'en-ZA': 'ZAR',
      'th-TH': 'THB', 'id-ID': 'IDR', 'ms-MY': 'MYR', 'fil-PH': 'PHP', 'vi-VN': 'VND', 'ar-EG': 'EGP', 'en-NG': 'NGN',
      'sw-KE': 'KES', 'he-IL': 'ILS', 'pl-PL': 'PLN', 'cs-CZ': 'CZK', 'hu-HU': 'HUF', 'fr-SN': 'XOF',
    };
    for (const [locale, currency] of Object.entries(expected)) assert.equal(defaultPrefs(locale).currency, currency, locale);
    assert.equal(defaultPrefs('en-AQ').currency, 'USD', 'a region with no currency of its own');
  });

  it('infers the region of a bare language, India first for Bengali', () => {
    assert.equal(defaultPrefs('hi').currency, 'INR');
    assert.equal(defaultPrefs('ta').numbering, 'indian');
    assert.equal(defaultPrefs('ur').currency, 'PKR');
    assert.equal(defaultPrefs('ja').currency, 'JPY');
    assert.equal(defaultPrefs('en').measurement, 'us');
    assert.equal(defaultPrefs('bn').currency, 'INR');
    assert.equal(defaultPrefs('bn-BD').currency, 'BDT');
    assert.equal(regionOf('bn'), 'IN');
    assert.equal(regionOf('pt_BR'), 'BR');
    assert.equal(regionOf(''), '');
  });

  it('defaults the time zone to the device zone and survives junk locales', () => {
    assert.equal(defaultPrefs('en-US').timeZone, new Intl.DateTimeFormat('en-US').resolvedOptions().timeZone);
    const junk = defaultPrefs(/** @type {any} */ (undefined), 'Asia/Tokyo');
    assert.equal(junk.locale, 'en');
    assert.equal(junk.timeZone, 'Asia/Tokyo');
    assert.equal(defaultPrefs('not a locale').locale, 'en');
  });
});

describe('length', () => {
  it('turns miles into kilometres for a metric listener', () => {
    const found = one('The station is 5 miles away.', 'en', INDIA);
    assert.equal(found.kind, 'length');
    assert.equal(found.source, '5 miles');
    assert.equal(found.value, 5);
    assert.equal(found.unit, 'mile');
    assert.deepEqual(found.out, { value: 8, unit: 'kilometer', text: unit('en-IN', 8, 'kilometer') });
    assert.equal(found.approx, true);
    assert.equal(found.status, 'converted');
  });

  it('lets the locale write the unit', () => {
    assert.equal(one('5 miles', 'en', HINDI).out.text, unit('hi-IN', 8, 'kilometer'));
    assert.equal(one('5 miles', 'en', GERMANY).out.text, unit('de-DE', 8, 'kilometer'));
    assert.equal(one('5 miles', 'en', { ...INDIA, locale: 'ar-EG' }).out.text, unit('ar-EG', 8, 'kilometer'));
  });

  it('picks the unit and rounding a person would', () => {
    const cases = [
      ['about 500 feet', 150, 'meter'],
      ['0.3 miles', 480, 'meter'],
      ['6 inches', 15, 'centimeter'],
      ['a 55 inch screen', 140, 'centimeter'],
      ['100 yards', 91, 'meter'],
      ['26.2 miles', 42.2, 'kilometer'],
      ['1 mile', 1.6, 'kilometer'],
      ['30,000 feet', 9.1, 'kilometer'],
      ['half a mile', 800, 'meter'],
      ['a thousand miles', 1600, 'kilometer'],
    ];
    for (const [text, value, unitId] of cases) {
      const { out } = one(text, 'en', INDIA);
      assert.deepEqual([out.value, out.unit], [value, unitId], text);
    }
  });

  it('reads feet and inches as one height', () => {
    for (const text of [`5'10"`, '5′10″', `5'10`, `5' 10"`, '5 ft 10 in', '5ft 10in', '5 feet 10 inches', '5 feet and 10 inches', 'five foot ten']) {
      const found = one(`He is ${text} tall`, 'en', INDIA);
      assert.equal(found.source, text);
      assert.equal(found.unit, 'foot');
      assert.ok(Math.abs(found.value - (5 + 10 / 12)) < 1e-9, text);
      assert.deepEqual(found.out, { value: 178, unit: 'centimeter', text: unit('en-IN', 178, 'centimeter') }, text);
    }
    assert.equal(one('six foot two', 'en', INDIA).out.value, 188);
  });

  it('turns metric lengths into miles, feet and inches for an American listener', () => {
    const cases = [['10 km', 6.2, 'mile'], ['800 m', 0.5, 'mile'], ['30 cm', 12, 'inch'], ['100 metres', 330, 'foot'], ['5 mm', 0.2, 'inch']];
    for (const [text, value, unitId] of cases) {
      const found = one(text, 'en', USA, { ...CTX, srcRegion: 'IN' });
      assert.deepEqual([found.out.value, found.out.unit], [value, unitId], text);
      assert.equal(found.out.text, unit('en-US', value, unitId), text);
    }
  });

  it('gives an American a body height in feet and inches', () => {
    const found = one('She is 178 cm tall', 'en', USA);
    const expected = new Intl.ListFormat('en-US', { type: 'unit', style: 'narrow' })
      .format([unit('en-US', 5, 'foot'), unit('en-US', 10, 'inch')]);
    assert.equal(found.out.text, expected);
    assert.equal(found.out.unit, 'foot');
    assert.ok(Math.abs(found.out.value - 70 / 12) < 1e-9);
    assert.equal(found.approx, true);
  });

  it('keeps miles for a British listener but converts kilometres, feet and inches', () => {
    none('It is 5 miles down the road', 'en', BRITAIN);
    none('an 800 m walk', 'en', BRITAIN);
    assert.deepEqual(one('10 km', 'en', BRITAIN).out, { value: 6.2, unit: 'mile', text: unit('en-GB', 6.2, 'mile') });
    assert.deepEqual(one('6 feet', 'en', BRITAIN).out, { value: 1.8, unit: 'meter', text: unit('en-GB', 1.8, 'meter') });
  });

  it('emits nothing when the listener already thinks in the source unit', () => {
    none('5 km and 800 m and 30 cm', 'en', INDIA);
    none(`5 miles and 500 feet and 5'10" and 6 inches`, 'en', USA);
  });
});

describe('mass', () => {
  it('converts pounds, ounces and stone for a metric listener', () => {
    const cases = [['I weigh 150 lb', 68, 'kilogram'], ['2 oz of butter', 57, 'gram'], ['he is 12 stone', 76, 'kilogram'],
      ['a 5 lbs bag', 2.3, 'kilogram'], ['8 ounces', 230, 'gram']];
    for (const [text, value, unitId] of cases) {
      const found = one(text, 'en', INDIA);
      assert.equal(found.kind, 'mass', text);
      assert.deepEqual(found.out, { value, unit: unitId, text: unit('en-IN', value, unitId) }, text);
    }
  });

  it('converts grams and kilograms for an American listener', () => {
    const cases = [['70 kg', 150, 'pound'], ['500 g', 1.1, 'pound'], ['100 grams', 3.5, 'ounce'], ['2.5 kilos', 5.5, 'pound']];
    for (const [text, value, unitId] of cases) {
      assert.deepEqual(one(text, 'en', USA).out, { value, unit: unitId, text: unit('en-US', value, unitId) }, text);
    }
  });

  it('reads a "ton" as the short ton in the US and as the tonne elsewhere', () => {
    const american = one('two tons of gravel', 'en', INDIA, { ...CTX, srcRegion: 'US' });
    assert.equal(american.unit, 'ton');
    assert.deepEqual([american.out.value, american.out.unit], [1800, 'kilogram']);
    none('two tons of gravel', 'en', INDIA, { ...CTX, srcRegion: 'IN' });
    assert.equal(detectQuantities('two tons', 'en', { srcRegion: 'IN' })[0].unit, 'tonne');
  });

  it('decides "pounds" from the words around it, and leaves it alone when it cannot', () => {
    assert.equal(one('I weigh 150 pounds', 'en', INDIA, { ...CTX, srcRegion: 'GB' }).kind, 'mass');
    assert.equal(one('she lost 20 pounds', 'en', INDIA, { ...CTX, srcRegion: 'GB' }).out.unit, 'kilogram');
    assert.equal(one('5 pounds of flour', 'en', INDIA, { ...CTX, srcRegion: 'GB' }).kind, 'mass');
    const price = one('the ticket cost 20 pounds', 'en', INDIA, { ...CTX, srcRegion: 'GB' });
    assert.deepEqual([price.kind, price.unit, price.out.value], ['currency', 'GBP', 2000]);
    none('that is 20 pounds', 'en', INDIA, { ...CTX, srcRegion: 'GB' });
    none('that is 20 pounds', 'en', INDIA, { ...CTX, srcRegion: 'IN' });
    const both = adapt('we paid 20 pounds and it weighs 3 pounds', 'en', INDIA, { ...CTX, srcRegion: 'GB' });
    assert.deepEqual(both.map((item) => [item.kind, item.unit, item.value]), [['currency', 'GBP', 20], ['mass', 'pound', 3]]);
    none('a tyre at 30 pounds per square inch', 'en', INDIA, { ...CTX, srcRegion: 'US' });
    assert.equal(one('that is 20 pounds', 'en', INDIA, { ...CTX, srcRegion: 'US' }).kind, 'mass', 'in the US pounds are weight');
  });
});

describe('temperature', () => {
  it('converts Fahrenheit to Celsius in whole degrees', () => {
    const fever = one('a fever of 98.6°F', 'en', INDIA);
    assert.deepEqual(fever.out, { value: 37, unit: 'celsius', text: unit('en-IN', 37, 'celsius') });
    assert.equal(fever.approx, false, '98.6 °F is exactly 37 °C');
    assert.equal(fever.unit, 'fahrenheit');

    const cases = [['Bake at 350 degrees Fahrenheit', 177], ['It is 72 °F outside', 22], ['75 ℉', 24], ['50 Fahrenheit', 10],
      ['-40°F', -40], ['minus 4 degrees fahrenheit', -20], ['it was −13 °F', -25]];
    for (const [text, value] of cases) {
      const found = one(text, 'en', INDIA);
      assert.deepEqual([found.kind, found.out.value, found.out.unit], ['temperature', value, 'celsius'], text);
      assert.equal(found.out.text, unit('en-IN', value, 'celsius'), text);
    }
    assert.equal(one('350 degrees Fahrenheit', 'en', INDIA).approx, true);
  });

  it('converts Celsius to Fahrenheit for an American listener', () => {
    const cases = [['25°C', 77], ['37.5 °C', 99.5], ['180 degrees Celsius', 356], ['30 centigrade', 86], ['minus 10 degrees celsius', 14]];
    for (const [text, value] of cases) {
      const found = one(text, 'en', USA);
      assert.deepEqual(found.out, { value, unit: 'fahrenheit', text: unit('en-US', value, 'fahrenheit', { maximumFractionDigits: 1 }) }, text);
    }
  });

  it('does not guess what a bare "degrees" means', () => {
    none('It is 90 degrees out and the angle is 45° exactly', 'en', INDIA);
    none('It is 90 degrees out and the angle is 45° exactly', 'en', USA);
  });

  it('emits nothing when the scale is already the listener’s', () => {
    none('25°C', 'en', INDIA);
    none('25°C', 'en', BRITAIN);
    none('77°F', 'en', USA);
  });
});

describe('volume', () => {
  it('converts US measures for a metric listener', () => {
    const cases = [['2 gallons of milk', 7.6, 'liter'], ['8 fl oz', 240, 'milliliter'], ['12 fluid ounces', 355, 'milliliter'],
      ['2 pints', 950, 'milliliter'], ['a quart', null, null], ['3 quarts', 2.8, 'liter']];
    for (const [text, value, unitId] of cases) {
      if (value === null) {
        none(text, 'en', INDIA);
        continue;
      }
      assert.deepEqual(one(text, 'en', INDIA).out, { value, unit: unitId, text: unit('en-IN', value, unitId) }, text);
    }
  });

  it('uses the imperial gallon and pint where the speaker is British', () => {
    const american = one('2 gallons', 'en', INDIA, { ...CTX, srcRegion: 'US' });
    const british = one('2 gallons', 'en', INDIA, { ...CTX, srcRegion: 'GB' });
    assert.deepEqual([american.unit, american.out.value], ['gallon', 7.6]);
    assert.deepEqual([british.unit, british.out.value], ['gallon-imperial', 9.1]);
    assert.equal(one('a 2 pint jug', 'en', INDIA, { ...CTX, srcRegion: 'GB' }).out.value, 1.1);
  });

  it('converts litres for an American listener', () => {
    assert.deepEqual(one('2 litres', 'en', USA).out, { value: 0.53, unit: 'gallon', text: unit('en-US', 0.53, 'gallon') });
    assert.deepEqual(one('500 ml', 'en', USA).out, { value: 17, unit: 'fluid-ounce', text: unit('en-US', 17, 'fluid-ounce') });
    assert.deepEqual(one('50 L', 'en', USA).out, { value: 13, unit: 'gallon', text: unit('en-US', 13, 'gallon') });
  });

  it('leaves pints alone for a British listener but converts gallons', () => {
    none('2 pints of lager', 'en', BRITAIN, { ...CTX, srcRegion: 'GB' });
    none('2 pints of lager', 'en', BRITAIN, { ...CTX, srcRegion: 'US' });
    assert.deepEqual(one('5 gallons', 'en', BRITAIN).out, { value: 19, unit: 'liter', text: unit('en-GB', 19, 'liter') });
    none('2 litres', 'en', BRITAIN);
  });
});

describe('speed', () => {
  it('converts mph and knots for a metric listener', () => {
    const cases = [['65 mph', 105], ['30 miles per hour', 48], ['70 miles an hour', 110], ['winds of 20 knots', 37]];
    for (const [text, value] of cases) {
      const found = one(text, 'en', INDIA);
      assert.equal(found.kind, 'speed', text);
      assert.deepEqual(found.out, { value, unit: 'kilometer-per-hour', text: unit('en-IN', value, 'kilometer-per-hour') }, text);
    }
  });

  it('converts km/h and m/s for American and British listeners', () => {
    for (const prefs of [USA, BRITAIN]) {
      const cases = [['100 km/h', 62], ['120 kph', 75], ['80 kilometres per hour', 50], ['10 m/s', 22]];
      for (const [text, value] of cases) {
        assert.deepEqual(one(text, 'en', prefs).out, { value, unit: 'mile-per-hour', text: unit(prefs.locale, value, 'mile-per-hour') }, text);
      }
    }
  });

  it('keeps speeds the listener already uses', () => {
    none('70 mph', 'en', BRITAIN);
    none('70 mph', 'en', USA);
    none('100 km/h', 'en', INDIA);
    none('10 m/s', 'en', GERMANY);
  });

  it('needs a reason to read "knots" as a speed', () => {
    none('she tied 3 knots in the rope', 'en', INDIA);
    assert.equal(one('cruising at 12 knots', 'en', USA).out.unit, 'mile-per-hour');
  });
});

describe('area', () => {
  it('converts square feet, acres and square miles for a metric listener', () => {
    const flat = one('a 1200 sq ft flat', 'en', INDIA);
    assert.equal(flat.kind, 'area');
    assert.equal(flat.unit, 'square-foot');
    assert.deepEqual(flat.out, { value: 111, unit: 'square-meter', text: squared('en-IN', 111, 'meter') });
    assert.match(flat.out.text, /111.*²/u);

    for (const text of ['1,500 square feet', '1500 sqft', '1500 ft²', '1500 sq. ft.']) {
      assert.deepEqual([one(text, 'en', INDIA).out.value, one(text, 'en', INDIA).out.unit], [139, 'square-meter'], text);
    }
    assert.deepEqual(one('2 acres', 'en', INDIA).out, { value: 0.81, unit: 'hectare', text: unit('en-IN', 0.81, 'hectare') });
    assert.deepEqual([one('40 square miles', 'en', INDIA).out.value, one('40 square miles', 'en', INDIA).out.unit], [100, 'square-kilometer']);
    assert.equal(one('40 square miles', 'en', HINDI).out.text, squared('hi-IN', 100, 'kilometer'));
  });

  it('converts square metres, hectares and square kilometres for an American listener', () => {
    assert.deepEqual(one('90 sq m', 'en', USA).out, { value: 970, unit: 'square-foot', text: squared('en-US', 970, 'foot') });
    assert.deepEqual(one('12 m²', 'en', USA).out, { value: 129, unit: 'square-foot', text: squared('en-US', 129, 'foot') });
    assert.deepEqual(one('50 hectares', 'en', USA).out, { value: 120, unit: 'acre', text: unit('en-US', 120, 'acre') });
    assert.deepEqual(one('3 km²', 'en', USA).out, { value: 1.2, unit: 'square-mile', text: squared('en-US', 1.2, 'mile') });
  });

  it('emits nothing for areas in the listener’s own system', () => {
    none('90 sq m and 3 hectares', 'en', INDIA);
    none('1200 sq ft and 2 acres', 'en', USA);
  });
});

describe('ranges', () => {
  it('turns every way of saying a range into one adaptation', () => {
    for (const text of ['5-10 miles', '5–10 miles', '5 - 10 miles', '5 to 10 miles', 'between 5 and 10 miles', 'five to ten miles']) {
      const found = one(`It is ${text} from here`, 'en', INDIA);
      assert.equal(found.source, text);
      assert.deepEqual([found.value, found.valueEnd, found.unit], [5, 10, 'mile'], text);
      assert.deepEqual(found.out, { value: 8, valueEnd: 16, unit: 'kilometer', text: unitRange('en-IN', 8, 16, 'kilometer') }, text);
      assert.equal(found.approx, true);
    }
  });

  it('formats the range for the listener’s locale', () => {
    assert.equal(one('5-10 miles', 'en', HINDI).out.text, unitRange('hi-IN', 8, 16, 'kilometer'));
    assert.equal(one('60 to 80 °F', 'en', GERMANY).out.text, unitRange('de-DE', 16, 27, 'celsius'));
  });

  it('handles ranges of money and of large numbers', () => {
    const price = one('tickets are $5-10', 'en', INDIA);
    assert.deepEqual([price.value, price.valueEnd, price.unit], [5, 10, 'USD']);
    assert.deepEqual([price.out.value, price.out.valueEnd], [400, 800]);
    const expected = /** @type {any} */ (new Intl.NumberFormat('en-IN', {
      style: 'currency', currency: 'INR', minimumFractionDigits: 0, maximumFractionDigits: 0,
    })).formatRange(400, 800);
    assert.equal(price.out.text, expected);

    const crowd = one('2-3 million people', 'en', INDIA);
    assert.deepEqual([crowd.kind, crowd.value, crowd.valueEnd], ['magnitude', 2000000, 3000000]);
    const range = /** @type {any} */ (new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 })).formatRange(20, 30);
    assert.equal(crowd.out.text, `${range} lakh`);
  });

  it('does not treat scores, phone numbers or descending figures as ranges', () => {
    none('they won 3-2 miles from home', 'en', INDIA);
    none('call 1-800-555-1234 lb', 'en', INDIA);
    none('sizes 10-12-14 lb', 'en', INDIA);
    const found = one('from 10 to 5 miles', 'en', INDIA);
    assert.equal(found.source, '5 miles');
  });
});

describe('currency', () => {
  it('converts dollars for an Indian listener, without decimals from 100 up', () => {
    const found = one('It costs $20.', 'en', INDIA);
    assert.deepEqual(
      { kind: found.kind, source: found.source, value: found.value, unit: found.unit },
      { kind: 'currency', source: '$20', value: 20, unit: 'USD' },
    );
    assert.deepEqual(found.out, { value: 1600, unit: 'INR', text: wholeMoney('en-IN', 1600, 'INR') });
    assert.equal(found.out.text, wholeMoney('en-IN', 1600, 'INR'));
    assert.equal(found.approx, true, 'exchange rates are never exact');
    assert.equal(found.note, undefined, 'live rates need no warning');
    assert.equal(one('$20', 'en', HINDI).out.text, wholeMoney('hi-IN', 1600, 'INR'));
  });

  it('recognises symbols, codes and words on either side of the amount', () => {
    const cases = [
      ['$20', 'USD', 20], ['$ 20', 'USD', 20], ['US$20', 'USD', 20], ['20 dollars', 'USD', 20], ['twenty dollars', 'USD', 20],
      ['a hundred dollars', 'USD', 100], ['20 bucks', 'USD', 20], ['20 USD', 'USD', 20], ['USD 20', 'USD', 20],
      ['€15', 'EUR', 15], ['15 €', 'EUR', 15], ['15 euros', 'EUR', 15], ['£5', 'GBP', 5], ['¥1000', 'JPY', 1000],
      ['30 AED', 'AED', 30], ['30 dirhams', 'AED', 30], ['C$20', 'CAD', 20], ['A$20', 'AUD', 20], ['1,299.50 euros', 'EUR', 1299.5],
      ['$20 USD', 'USD', 20], ['$20 Canadian dollars', 'CAD', 20], ['20 yen', 'JPY', 20], ['a 20-dollar bill', 'USD', 20],
    ];
    for (const [text, code, value] of cases) {
      const found = one(text, 'en', INDIA);
      assert.deepEqual([found.kind, found.unit, found.value], ['currency', code, value], text);
      assert.equal(found.out.unit, 'INR', text);
    }
  });

  it('converts rupees for an American listener with cents below 100', () => {
    for (const text of ['₹500', 'Rs. 500', 'Rs 500', 'Rs.500', '500 rupees', '500 rupaye', '500 INR', 'INR 500']) {
      const found = one(text, 'en', USA, { ...CTX, srcRegion: 'IN' });
      assert.deepEqual([found.unit, found.value], ['INR', 500], text);
      assert.deepEqual(found.out, { value: 6.25, unit: 'USD', text: money('en-US', 6.25, 'USD') }, text);
    }
    assert.equal(one('₹50,000', 'en', USA).out.text, wholeMoney('en-US', 625, 'USD'));
  });

  it('combines magnitude words and abbreviations with money', () => {
    const cases = [
      ['$1.2 billion', 'USD', 1.2e9], ['5 lakh rupees', 'INR', 5e5], ['₹2 crore', 'INR', 2e7], ['10k dollars', 'USD', 1e4],
      ['3 million euros', 'EUR', 3e6], ['$5M', 'USD', 5e6], ['$3bn', 'USD', 3e9], ['₹5L', 'INR', 5e5], ['₹2Cr', 'INR', 2e7],
      ['Rs 2.5 lakh', 'INR', 2.5e5], ['2 thousand crore rupees', 'INR', 2e10], ['a million dollars', 'USD', 1e6],
      ['two and a half million dollars', 'USD', 2.5e6],
    ];
    for (const [text, code, value] of cases) {
      const [found] = detectQuantities(text, 'en', { srcRegion: 'IN' });
      assert.deepEqual([found.kind, found.unit, found.value, found.source], ['currency', code, value, text], text);
    }
  });

  it('says large sums the way the listener counts', () => {
    const toIndia = one('a $1.2 billion deal', 'en', INDIA);
    assert.equal(toIndia.out.value, 96000000000);
    assert.equal(toIndia.out.text, `${money('en-IN', 9600, 'INR', { minimumFractionDigits: 0, maximumFractionDigits: 2 })} crore`);
    assert.match(one('10k dollars', 'en', INDIA).out.text, /8 lakh$/u);
    assert.match(one('$1.2 billion', 'en', HINDI).out.text, /करोड़$/u);

    const toAmerica = one('3 million euros', 'en', USA);
    assert.equal(toAmerica.out.value, 6000000);
    assert.match(toAmerica.out.text, /^\$6\s?million$/u);
    const modest = one('5 lakh rupees', 'en', USA, { ...CTX, srcRegion: 'IN' });
    assert.deepEqual(modest.out, { value: 6250, unit: 'USD', text: wholeMoney('en-US', 6250, 'USD') });
  });

  it('reads "$" and "¥" by where the speaker is from', () => {
    const dollar = (srcRegion) => detectQuantities('$20', 'en', { srcRegion })[0].unit;
    assert.deepEqual(['US', 'IN', 'AU', 'CA', 'SG', 'HK', 'NZ', 'MX'].map(dollar), ['USD', 'USD', 'AUD', 'CAD', 'SGD', 'HKD', 'NZD', 'MXN']);
    assert.equal(detectQuantities('20 dollars', 'en', { srcRegion: 'AU' })[0].unit, 'AUD');
    assert.equal(detectQuantities('¥500', 'ja')[0].unit, 'JPY');
    assert.equal(detectQuantities('¥500', 'zh')[0].unit, 'CNY');
    assert.equal(detectQuantities('¥500', 'en')[0].unit, 'JPY');
    assert.equal(detectQuantities('500円です', 'ja')[0].unit, 'JPY');
    assert.equal(detectQuantities('500 rupees', 'en', { srcRegion: 'PK' })[0].unit, 'PKR');
    assert.equal(detectQuantities('100 pesos', 'es', { srcRegion: 'MX' })[0].unit, 'MXN');
    assert.equal(one('$20', 'en', INDIA, { ...CTX, srcRegion: 'AU' }).out.value, 1000);
  });

  it('does not convert money it cannot pin down', () => {
    none('100 pesos', 'en', INDIA, { ...CTX, srcRegion: 'US' });
    none('50 francs', 'en', INDIA);
    none('3 won', 'en', INDIA);
    none('100 kroner', 'en', INDIA);
    none('TOP 10 and PHP 8 and 5 ALL', 'en', INDIA);
  });

  it('emits nothing for the listener’s own currency or when a rate is missing', () => {
    none('$20', 'en', USA);
    none('₹500 and 5 lakh rupees', 'en', INDIA, { ...CTX, srcRegion: 'IN' });
    none('500 baht', 'en', INDIA);
    none('$20', 'en', { ...INDIA, currency: 'XTS' });
  });

  it('marks conversions made with the built-in rate table', () => {
    const fromStatic = one('$20', 'en', INDIA, { ...CTX, rates: STATIC_RATES });
    assert.equal(fromStatic.note, 'fx-static');
    assert.equal(fromStatic.out.value, Number((20 * STATIC_RATES.rates.INR).toPrecision(3)));
    assert.equal(one('$20', 'en', INDIA, { now: JANUARY }).note, 'fx-static', 'no rates given: the table is the fallback');
    assert.equal(one('$20', 'en', INDIA, { ...CTX, rates: null }).note, 'fx-static');
    assert.equal(one('$20', 'en', INDIA, { ...CTX, rates: { ...RATES, source: 'cache' } }).note, undefined);
  });

  it('rounds converted money to three significant digits', () => {
    const found = one('$12,345', 'en', INDIA);
    assert.equal(found.out.value, 988000);
    assert.equal(one('€1', 'en', USA).out.text, money('en-US', 2, 'USD'));
  });
});

describe('magnitude', () => {
  it('restates millions and billions in lakh and crore', () => {
    const found = one('2.5 million people live there', 'en', INDIA);
    assert.deepEqual(
      { kind: found.kind, source: found.source, value: found.value, unit: found.unit, status: found.status, approx: found.approx },
      { kind: 'magnitude', source: '2.5 million', value: 2500000, unit: 'million', status: 'converted', approx: false },
    );
    assert.deepEqual(found.out, { value: 2500000, unit: 'lakh', text: '25 lakh' });
    assert.equal(one('7 billion people', 'en', INDIA).out.text, '700 crore');
    assert.equal(one('two and a half million', 'en', INDIA).out.text, '25 lakh');
    assert.equal(one('a million views', 'en', INDIA).out.text, '10 lakh');
    assert.equal(one('100 billion', 'en', INDIA).out.text, '10,000 crore');
    const hindi = new Intl.NumberFormat('hi-IN', { maximumFractionDigits: 2 }).format(25);
    assert.equal(one('2.5 million people', 'en', HINDI).out.text, `${hindi} लाख`);
  });

  it('restates lakh and crore in millions for a Western listener', () => {
    const million = (value) => new Intl.NumberFormat('en-US', { notation: 'compact', compactDisplay: 'long', maximumFractionDigits: 2 }).format(value);
    const found = one('3 crore people', 'en', USA);
    assert.deepEqual([found.value, found.unit], [30000000, 'crore']);
    assert.deepEqual(found.out, { value: 30000000, unit: 'million', text: million(30000000) });
    assert.match(found.out.text, /^30 million$/u);
    assert.deepEqual(one('5 lakh', 'en', USA).out, { value: 500000, unit: 'number', text: '500,000' });
    assert.equal(one('12 lakhs', 'en', USA).out.text, million(1200000));
    assert.equal(one('10,000 crore', 'en', USA).out.text, million(1e11));
    assert.equal(one('5 lakh crore', 'en', USA).out.text, million(5e12));
  });

  it('understands Hindi number words in Devanagari', () => {
    assert.equal(one('3 करोड़ लोग', 'hi', USA).out.value, 30000000);
    assert.equal(one('ढाई लाख', 'hi', USA).out.text, '250,000');
    assert.equal(one('३ करोड़', 'hi', USA).source, '३ करोड़');
  });

  it('emits nothing when the listener counts the same way, or for small words', () => {
    none('2.5 million people', 'en', USA);
    none('5 lakh people and 3 crore', 'en', INDIA);
    none('3 thousand people and 5 hundred', 'en', INDIA);
    none('millions of people', 'en', INDIA);
  });
});

describe('time', () => {
  /** Instant of a UTC wall time on the day of the fixtures. */
  const utc = (iso) => Date.parse(iso);

  it('converts a Pacific time for an Indian listener, in winter and in summer', () => {
    const winter = one('The call is at 3 PM PST.', 'en', INDIA, { ...CTX, now: JANUARY });
    assert.deepEqual(
      { kind: winter.kind, source: winter.source, value: winter.value, unit: winter.unit, approx: winter.approx },
      { kind: 'time', source: '3 PM PST', value: 900, unit: 'America/Los_Angeles', approx: false },
    );
    assert.deepEqual(winter.out, { value: 270, unit: 'Asia/Kolkata', text: clock(INDIA, utc('2027-01-15T23:00:00Z')) });
    assert.equal(winter.note, 'tz-next-day');

    const summer = one('The call is at 3 PM PST.', 'en', INDIA, { ...CTX, now: JULY });
    assert.deepEqual(summer.out, { value: 210, unit: 'Asia/Kolkata', text: clock(INDIA, utc('2027-07-15T22:00:00Z')) });
    assert.equal(summer.note, 'tz-next-day');
    assert.notEqual(winter.out.text, summer.out.text, 'daylight saving moves the answer by an hour');
  });

  it('applies daylight saving on the listener’s side too', () => {
    const winter = one('4:30 PM IST', 'en', USA, { ...CTX, now: JANUARY, srcRegion: 'IN' });
    const summer = one('4:30 PM IST', 'en', USA, { ...CTX, now: JULY, srcRegion: 'IN' });
    assert.deepEqual(winter.out, { value: 360, unit: 'America/New_York', text: clock(USA, utc('2027-01-15T11:00:00Z')) });
    assert.deepEqual(summer.out, { value: 420, unit: 'America/New_York', text: clock(USA, utc('2027-07-15T11:00:00Z')) });
    assert.equal(winter.note, undefined);
  });

  it('understands zone names, abbreviations and UTC offsets', () => {
    const cases = [
      ['15:00 UTC', 'UTC', '2027-01-15T15:00:00Z'],
      ['9:30 am Eastern', 'America/New_York', '2027-01-15T14:30:00Z'],
      ['9:30 a.m. ET', 'America/New_York', '2027-01-15T14:30:00Z'],
      ['3 PM Pacific', 'America/Los_Angeles', '2027-01-15T23:00:00Z'],
      ['3pm Pacific time', 'America/Los_Angeles', '2027-01-15T23:00:00Z'],
      ['noon-ish, 12:15 PM Central', 'America/Chicago', '2027-01-15T18:15:00Z'],
      ['8 AM Mountain Time', 'America/Denver', '2027-01-15T15:00:00Z'],
      ['14:00 EET', 'Europe/Athens', '2027-01-15T12:00:00Z'],
      ['10:00 GMT', 'UTC', '2027-01-15T10:00:00Z'],
      ['9 PM JST', 'Asia/Tokyo', '2027-01-15T12:00:00Z'],
      ['7 am SGT', 'Asia/Singapore', '2027-01-14T23:00:00Z'],
      ['6 PM GST', 'Asia/Dubai', '2027-01-15T14:00:00Z'],
      ['18:00 UTC+5:30', 'UTC+05:30', '2027-01-15T12:30:00Z'],
      ['6 pm GMT-8', 'UTC-08:00', '2027-01-16T02:00:00Z'],
    ];
    for (const [text, zone, instant] of cases) {
      const found = one(text, 'en', GERMANY);
      assert.equal(found.kind, 'time', text);
      assert.equal(found.unit, zone, text);
      assert.equal(found.out.text, clock(GERMANY, utc(instant)), text);
    }
  });

  it('reads IST by where the speaker is from', () => {
    const zone = (srcRegion) => detectQuantities('10 a.m. IST', 'en', { srcRegion })[0].unit;
    assert.deepEqual(['IN', 'US', 'IE', 'IL'].map(zone), ['Asia/Kolkata', 'Asia/Kolkata', 'Europe/Dublin', 'Asia/Jerusalem']);
    const irishSummer = one('10 a.m. IST', 'en', INDIA, { ...CTX, now: JULY, srcRegion: 'IE' });
    assert.equal(irishSummer.out.text, clock(INDIA, utc('2027-07-15T09:00:00Z')));
  });

  it('flags the previous day as well as the next', () => {
    const found = one('1 AM AEDT', 'en', USA);
    assert.equal(found.note, 'tz-prev-day');
    assert.equal(found.out.text, clock(USA, utc('2027-01-14T14:00:00Z')));
    assert.equal(one('11:30 PM PST', 'en', BRITAIN).note, 'tz-next-day');
    assert.equal(one('10 AM PST', 'en', BRITAIN).note, undefined);
  });

  it('emits nothing for a time already in the listener’s zone', () => {
    none('3 PM EST', 'en', USA);
    none('3 PM ET', 'en', { ...USA, timeZone: 'America/Toronto' });
    none('4:30 PM IST', 'en', INDIA, { ...CTX, srcRegion: 'IN' });
    none('14:00 CET', 'en', GERMANY);
    assert.equal(one('14:00 CET', 'en', INDIA).unit, 'Europe/Paris');
    none('15:00 UTC', 'en', { ...BRITAIN, timeZone: 'Europe/London' }, { ...CTX, now: JANUARY });
    assert.equal(adapt('15:00 UTC', 'en', BRITAIN, { ...CTX, now: JULY }).length, 1, 'London is an hour ahead of UTC in summer');
  });

  it('leaves times without a zone, and thin matches, alone', () => {
    none('See you at 3 PM, or 15:00, or half past 3', 'en', INDIA);
    none('take the 5 ET bus; 3 pm est; 9.30 CET', 'en', INDIA);
    none('3 PM PST', 'en', { ...INDIA, timeZone: 'Mars/Olympus_Mons' });
  });
});

describe('dates', () => {
  it('flags a numeric date whose day and month cannot be told apart', () => {
    const american = one('The deadline is 03/04/2027.', 'en', INDIA, { ...CTX, srcRegion: 'US' });
    assert.deepEqual(
      { kind: american.kind, source: american.source, status: american.status, note: american.note, unit: american.unit, approx: american.approx },
      { kind: 'date', source: '03/04/2027', status: 'ambiguous', note: 'date-mdy-dmy', unit: 'mdy', approx: false },
    );
    assert.equal(american.out.text, day('en-IN', 2027, 3, 4));
    assert.equal(american.alt, day('en-IN', 2027, 4, 3));
    assert.equal(american.value, Date.UTC(2027, 2, 4));

    const british = one('The deadline is 03/04/2027.', 'en', INDIA, { ...CTX, srcRegion: 'GB' });
    assert.equal(british.unit, 'dmy');
    assert.equal(british.out.text, day('en-IN', 2027, 4, 3));
    assert.equal(british.alt, day('en-IN', 2027, 3, 4));
  });

  it('takes the source region from the language when none is given', () => {
    const hindi = one('बैठक 03/04/2027 को है', 'hi', HINDI, { rates: RATES, now: JANUARY });
    assert.equal(hindi.out.text, day('hi-IN', 2027, 4, 3));
    assert.equal(hindi.alt, day('hi-IN', 2027, 3, 4));
    assert.equal(one('3-4-2027', 'en-US', USA, { now: JANUARY }).out.text, day('en-US', 2027, 3, 4));
    assert.equal(one('3/4/27', 'en-GB', USA, { now: JANUARY }).out.text, day('en-US', 2027, 4, 3));
  });

  it('shows an unambiguous date only to listeners who order the fields differently', () => {
    const dayFirst = one('on 25/12/2027', 'en', USA, { ...CTX, srcRegion: 'GB' });
    assert.deepEqual([dayFirst.status, dayFirst.note, dayFirst.alt], ['info', undefined, undefined]);
    assert.deepEqual(dayFirst.out, { value: Date.UTC(2027, 11, 25), unit: 'date', text: day('en-US', 2027, 12, 25) });
    none('on 25/12/2027', 'en', BRITAIN, { ...CTX, srcRegion: 'GB' });
    none('on 25/12/2027', 'en', INDIA, { ...CTX, srcRegion: 'GB' });

    const monthFirst = one('on 12/25/2027', 'en', BRITAIN);
    assert.equal(monthFirst.status, 'info');
    assert.equal(monthFirst.out.text, day('en-GB', 2027, 12, 25));
    none('on 12/25/2027', 'en', USA);
    assert.equal(one('on 25/12/2027', 'en', { ...USA, locale: 'ja-JP' }).out.text, day('ja-JP', 2027, 12, 25));
  });

  it('reads dotted dates day-first', () => {
    const found = one('Termin am 03.04.2027', 'de', USA, { now: JANUARY });
    assert.equal(found.status, 'info');
    assert.equal(found.out.text, day('en-US', 2027, 4, 3));
    none('Termin am 03.04.2027', 'de', GERMANY, { now: JANUARY });
  });

  it('ignores impossible dates, ISO dates and identical day and month', () => {
    none('on 31/02/2027 or 13/13/2027 or 00/00/2027', 'en', USA);
    none('on 2027-03-04', 'en', USA);
    none('on 05/05/2027', 'en', USA);
    none('on 05/05/2027', 'en', BRITAIN);
    none('part 10-12-14 and 1/2/3', 'en', USA);
  });
});

describe('Hindi, Devanagari digits and other scripts', () => {
  it('reads Hindi units', () => {
    const found = one('स्टेशन 5 किलोमीटर दूर है', 'hi', USA);
    assert.deepEqual([found.kind, found.source, found.value, found.unit], ['length', '5 किलोमीटर', 5, 'kilometer']);
    assert.deepEqual(found.out, { value: 3.1, unit: 'mile', text: unit('en-US', 3.1, 'mile') });
    none('स्टेशन 5 किलोमीटर दूर है', 'hi', HINDI);
    assert.equal(one('तापमान 40 डिग्री सेल्सियस है', 'hi', USA).out.value, 104);
    assert.equal(one('पाँच किलोमीटर', 'hi', USA).value, 5);
    assert.equal(one('साढ़े तीन किलो चावल', 'hi', USA).value, 3.5);
    assert.equal(one('80 किलोमीटर प्रति घंटा', 'hi', USA).out.value, 50);
    assert.equal(one('वह 5 फीट लंबा है', 'hi', HINDI).out.unit, 'meter');
  });

  it('reads Devanagari digits and Hindi money words', () => {
    const dollars = one('इसकी कीमत २० डॉलर है', 'hi', HINDI, { rates: RATES, now: JANUARY });
    assert.deepEqual([dollars.kind, dollars.source, dollars.value, dollars.unit], ['currency', '२० डॉलर', 20, 'USD']);
    assert.deepEqual(dollars.out, { value: 1600, unit: 'INR', text: wholeMoney('hi-IN', 1600, 'INR') });

    const rupees = one('5 लाख रुपये', 'hi', USA, { rates: RATES, now: JANUARY });
    assert.deepEqual([rupees.kind, rupees.source, rupees.value, rupees.unit], ['currency', '5 लाख रुपये', 500000, 'INR']);
    assert.deepEqual(rupees.out, { value: 6250, unit: 'USD', text: wholeMoney('en-US', 6250, 'USD') });

    assert.equal(one('१२,५०० किलोमीटर', 'hi', USA).value, 12500);
    assert.equal(one('रु. 500', 'hi', USA, { rates: RATES }).unit, 'INR');
    assert.equal(one('150 रुपये लगेंगे', 'hi', USA, { rates: RATES }).out.text, money('en-US', 1.88, 'USD'));
  });

  it('reads romanised Hindi', () => {
    assert.deepEqual([one('iska daam 500 rupaye hai', 'hi', USA, { rates: RATES }).unit, one('5 lakh rupaye', 'hi', USA, { rates: RATES }).value], ['INR', 500000]);
    assert.equal(one('do hazaar 5 crore log', 'hi', USA).out.value, 50000000);
    assert.equal(one('station 5 kilometer door hai', 'hi', USA).out.unit, 'mile');
  });

  it('reads digits of other Indian scripts and of Arabic and Persian', () => {
    const digits = { beng: '৫০', guru: '੫੦', gujr: '૫૦', taml: '௫௦', telu: '౫౦', knda: '೫೦', mlym: '൫൦', orya: '୫୦', arab: '٥٠', arabext: '۵۰' };
    for (const [script, fifty] of Object.entries(digits)) {
      const found = one(`${fifty} km`, 'en', USA);
      assert.deepEqual([found.value, found.source, found.out.value], [50, `${fifty} km`, 31], script);
    }
    assert.equal(one('٣٫٥ km', 'ar', USA).value, 3.5);
    assert.equal(one('١٬٢٥٠ km', 'ar', USA).value, 1250);
  });

  it('works inside right-to-left text', () => {
    const arabic = 'المسافة ٥٠ km والسعر ٢٠ € والحرارة ٣٥ °C';
    const found = adapt(arabic, 'ar', USA, CTX);
    assert.deepEqual(found.map((item) => item.source), ['٥٠ km', '٢٠ €', '٣٥ °C']);
    assert.deepEqual(found.map((item) => item.kind), ['length', 'currency', 'temperature']);
    assert.deepEqual(found.map((item) => item.out.value), [31, 40, 95]);
    for (const item of found) assert.equal(arabic.slice(item.start, item.end), item.source);

    const urdu = one('قیمت ۵۰۰ روپے ہے', 'ur', USA, { rates: RATES });
    assert.deepEqual([urdu.source, urdu.value, urdu.unit], ['۵۰۰ روپے', 500, 'PKR']);
    assert.equal(urdu.out.text, money('en-US', 2, 'USD'));
    assert.equal(one('30 درهم', 'ar', USA, { rates: RATES }).unit, 'AED');
    assert.equal(one('٥ miles', 'en', { ...INDIA, locale: 'ar-EG' }).out.text, unit('ar-EG', 8, 'kilometer'));
  });

  it('reads East Asian money and myriads', () => {
    assert.equal(one('3万人', 'ja', USA).out.text, '30,000');
    assert.equal(one('2億円', 'ja', USA, { rates: RATES }).out.value, 1250000);
  });
});

describe('European number formats (German source)', () => {
  const german = { rates: RATES, now: JANUARY, srcRegion: 'DE' };

  it('reads dots as thousands marks and the comma as the decimal mark', () => {
    assert.equal(one('1.234.567,89 Meilen', 'de', INDIA, german).value, 1234567.89);
    assert.equal(one('5,5 Meilen', 'de', INDIA, german).value, 5.5);
    assert.equal(one('1.500 Fuß', 'de', INDIA, german).value, 1500);
    assert.deepEqual(one('5,5 Meilen', 'de', INDIA, german).out, { value: 8.9, unit: 'kilometer', text: unit('en-IN', 8.9, 'kilometer') });
    assert.equal(one('Es sind 20 °F', 'de', GERMANY, german).out.text, unit('de-DE', -7, 'celsius'));
  });

  it('reads spaces of every kind as thousands marks', () => {
    for (const space of [' ', NBSP, NNBSP]) {
      const text = `1${space}234${space}567,89 km`;
      const found = one(text, 'de', USA, german);
      assert.equal(found.value, 1234567.89, JSON.stringify(space));
      assert.equal(found.source, text);
    }
    assert.equal(one(`5${NBSP}000 km`, 'fr', USA, { ...german, srcRegion: 'FR' }).value, 5000);
    assert.equal(one('5 000 km', 'fr', USA, { ...german, srcRegion: 'FR' }).value, 5000);
    assert.equal(one('in 5 000 km', 'en', USA).value, 0, 'a plain space is no thousands mark in English');
  });

  it('reads prices and the long scale', () => {
    const price = one('Das kostet 1.299,99 €', 'de', USA, german);
    assert.deepEqual([price.value, price.unit, price.source], [1299.99, 'EUR', '1.299,99 €']);
    assert.equal(price.out.text, wholeMoney('en-US', 2600, 'USD'));
    assert.equal(one('3,5 Milliarden Euro', 'de', USA, german).value, 3.5e9);
    assert.equal(one('2 Billionen Euro', 'de', USA, german).value, 2e12, 'a German Billion is a million millions');
    assert.equal(one('2,5 Millionen Menschen', 'de', INDIA, german).out.text, '25 lakh');
    none('2,5 Millionen Menschen', 'de', GERMANY, german);
  });

  it('writes the answer in the German way for a German listener', () => {
    assert.equal(one('26.2 miles', 'en', GERMANY).out.text, unit('de-DE', 42.2, 'kilometer'));
    assert.equal(one('$1,000', 'en', GERMANY).out.text, wholeMoney('de-DE', 500, 'EUR'));
    assert.match(one('$3 billion', 'en', GERMANY).out.text, /^1,5 Milliarden\s€$/u);
  });
});

describe('false positives', () => {
  const PARAGRAPH = 'In 2019 we had 5 people on version 1.2.3 and grew 15% by calling 555-1234 or +1 (415) 555-2671. '
    + 'The score was 3-2 at 3 PM on the iPhone 15, we came 1st, in room 221B at 10 Downing Street. '
    + 'Chapter 12 of ISO 9001 says 24/7 support is 50-50. Back in the 1990s, COVID-19 and 5G were unknown; '
    + 'a 4k video, a 5k run, PHP 8.3, the top 10, 90 degrees, 3 o\'clock, 2 people, 7 days, 100 percent, 9 to 5.';

  it('finds nothing in a paragraph of years, phones, versions, percentages and scores', () => {
    for (const prefs of [INDIA, HINDI, USA, BRITAIN, GERMANY]) none(PARAGRAPH, 'en', prefs);
    assert.deepEqual(detectQuantities(PARAGRAPH, 'en'), []);
    assert.deepEqual(detectQuantities(PARAGRAPH, 'hi'), []);
  });

  it('leaves look-alikes alone one by one', () => {
    const innocent = [
      'the year 2024', '5 people', '15 %', '15 percent', 'call 555-1234', '+91 98765 43210', 'v2.5 is out', 'iPhone 15 Pro',
      'Boeing 747', 'we won 3-2', 'the 5th mile', '1st place', 'at 3 PM', 'at 15:00', 'I need 10" he said', 'she said \'5\'',
      'one foot in the door', 'kill two birds with one stone', '5 in the morning', 'in 5 minutes', '10 ms', '5 GB', '3 MB',
      'a 5G network', '5g coverage', '5m users', '20 C batteries', 'size 10 M', 'I have 3 in total', 'Rs', '$', 'miles away',
      'a dollar', 'a mile', 'twenty', 'nineteen ninety', 'B12 and A4', 'room 101', '2 + 2 = 4', '3.14159', '1,000', '10-12',
      '5 ग्राम पंचायत', 'छह लोग', 'पाँच बजे',
    ];
    for (const text of innocent) {
      none(text, 'en', INDIA);
      none(text, 'en', USA);
    }
  });

  it('does not read German or French words as English', () => {
    none('Das ist 3 pm est gut', 'de', INDIA);
    none('il est 5 mi-temps', 'fr', INDIA);
    none('five miles', 'de', INDIA, { rates: RATES });
  });
});

describe('offsets and detection', () => {
  it('reports UTF-16 offsets into the original string, in order and never overlapping', () => {
    const text = 'नमस्ते 🙏 — दूरी 5 miles है, कीमत $20 (लगभग), तापमान 98.6°F; बैठक 3 PM PST को, 03/04/2027 को।';
    const found = adapt(text, 'hi', HINDI, CTX);
    assert.deepEqual(found.map((item) => item.source), ['5 miles', '$20', '98.6°F', '3 PM PST', '03/04/2027']);
    assert.deepEqual(found.map((item) => item.kind), ['length', 'currency', 'temperature', 'time', 'date']);
    let previousEnd = 0;
    for (const item of found) {
      assert.equal(text.slice(item.start, item.end), item.source);
      assert.ok(item.start >= previousEnd);
      previousEnd = item.end;
    }
    assert.equal(found[0].start, text.indexOf('5 miles'));
  });

  it('keeps offsets right after characters that folding expands or removes', () => {
    const text = 'Ｔｅｍｐ ３０℃, then 5\u00ADmiles… no; but ２０ ｋｍ yes and 12\u200B km';
    const found = adapt(text, 'en', USA, CTX);
    assert.deepEqual(found.map((item) => item.source), ['３０℃', '２０ ｋｍ', '12\u200B km']);
    for (const item of found) assert.equal(text.slice(item.start, item.end), item.source);
  });

  it('detects without converting', () => {
    const found = detectQuantities('Drive 5 miles, pay $20, at 3 PM PST.', 'en');
    assert.deepEqual(found.map(({ kind, source, value, unit: unitId }) => ({ kind, source, value, unit: unitId })), [
      { kind: 'length', source: '5 miles', value: 5, unit: 'mile' },
      { kind: 'currency', source: '$20', value: 20, unit: 'USD' },
      { kind: 'time', source: '3 PM PST', value: 900, unit: 'America/Los_Angeles' },
    ]);
    assert.equal(found[0].start, 6);
    assert.equal(found[0].end, 13);
    assert.ok(found.every((item) => !('out' in item)));
  });

  it('prefers the longest reading of a span', () => {
    const sources = (text) => detectQuantities(text, 'en').map((item) => `${item.kind}:${item.source}`);
    assert.deepEqual(sources('$5 million'), ['currency:$5 million']);
    assert.deepEqual(sources('5 feet 10 inches'), ['length:5 feet 10 inches']);
    assert.deepEqual(sources('at 3:30 PM IST sharp'), ['time:3:30 PM IST']);
    assert.deepEqual(sources('5 million dollars'), ['currency:5 million dollars']);
    assert.deepEqual(sources('10 miles per hour'), ['speed:10 miles per hour']);
    assert.deepEqual(sources('5 square miles'), ['area:5 square miles']);
    assert.deepEqual(sources('twenty-five miles'), ['length:twenty-five miles']);
  });

  it('is deterministic and tolerant of bad input', () => {
    const text = 'It is 5 miles and costs $20 at 3 PM PST on 03/04/2027';
    assert.deepEqual(adapt(text, 'en', INDIA, CTX), adapt(text, 'en', INDIA, CTX));
    assert.deepEqual(adapt('', 'en', INDIA, CTX), []);
    assert.deepEqual(adapt(/** @type {any} */ (null), 'en', INDIA, CTX), []);
    assert.deepEqual(adapt('5 miles', 'en', /** @type {any} */ (null), CTX), []);
    assert.deepEqual(detectQuantities(/** @type {any} */ (42), 'en'), []);
    assert.equal(adapt('5 miles', /** @type {any} */ (undefined), INDIA).length, 1);
    assert.equal(one('5 miles', 'en', { ...INDIA, locale: 'zz-ZZ' }).out.text, unit('en', 8, 'kilometer'));
    assert.equal(one('5 miles', 'en', /** @type {any} */ ({ locale: 'en-IN' })).out.unit, 'kilometer', 'metric is the default');
  });
});

describe('STATIC_RATES', () => {
  it('is a dated USD table covering the currencies the product needs', () => {
    assert.equal(STATIC_RATES.base, 'USD');
    assert.equal(STATIC_RATES.source, 'static');
    assert.match(STATIC_RATES.date, /^\d{4}-\d{2}-\d{2}$/u);
    const required = ('USD EUR GBP INR JPY CNY AUD CAD SGD HKD NZD CHF SEK NOK DKK AED SAR PKR BDT LKR NPR KRW RUB TRY BRL MXN '
      + 'ZAR THB IDR MYR PHP VND EGP NGN KES ILS PLN CZK HUF').split(' ');
    for (const code of required) {
      assert.ok(Number.isFinite(STATIC_RATES.rates[code]) && STATIC_RATES.rates[code] > 0, code);
    }
    assert.equal(STATIC_RATES.rates.USD, 1);
    assert.ok(STATIC_RATES.rates.INR > 50 && STATIC_RATES.rates.INR < 200, 'a plausible rupee rate');
    assert.ok(Object.isFrozen(STATIC_RATES) && Object.isFrozen(STATIC_RATES.rates));
  });

  it('has a rate for the default currency of every region defaultPrefs knows', () => {
    for (const region of ['US', 'IN', 'GB', 'DE', 'JP', 'CN', 'BR', 'NG', 'KE', 'AE', 'SA', 'PK', 'BD', 'LK', 'NP', 'VN', 'EG', 'SN', 'CM']) {
      const { currency } = defaultPrefs(`en-${region}`);
      assert.ok(STATIC_RATES.rates[currency] > 0, `${region} ${currency}`);
    }
  });
});

describe('loadRates', () => {
  const V2 = [
    { date: '2027-01-02', base: 'USD', quote: 'INR', rate: 93.5 },
    { date: '2027-01-02', base: 'USD', quote: 'EUR', rate: 0.94 },
    { date: '2027-01-01', base: 'USD', quote: 'GBP', rate: 0.79 },
    { date: '2027-01-02', base: 'USD', quote: 'JPY', rate: 162 },
    { date: '2027-01-02', base: 'USD', quote: 'AAVE', rate: 0.01 },
    { date: '2027-01-02', base: 'USD', quote: 'XYZ', rate: -1 },
  ];
  const V1 = { amount: 1, base: 'USD', date: '2026-12-31', rates: { INR: 93.4, EUR: 0.95, GBP: 0.78, JPY: 161 } };
  const NOW = new Date('2027-01-02T10:00:00Z');

  /** @param {Record<string, string>} [initial] */
  function memoryStorage(initial = {}) {
    const data = new Map(Object.entries(initial));
    return { getItem: (key) => (data.has(key) ? data.get(key) : null), setItem: (key, value) => { data.set(key, String(value)); }, data };
  }

  /** @param {(url: string) => any} respond returns a body, or throws */
  function fakeFetch(respond) {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(String(url));
      const body = respond(String(url));
      if (body === undefined) return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => body };
    };
    return { fetchImpl: /** @type {any} */ (fetchImpl), calls };
  }

  it('fetches live rates, fills gaps from the static table and caches the result', async () => {
    const storage = memoryStorage();
    const { fetchImpl, calls } = fakeFetch((url) => (url.includes('/v2/') ? V2 : undefined));
    const rates = await loadRates({ fetchImpl, storage, now: NOW });
    assert.equal(rates.source, 'live');
    assert.equal(rates.base, 'USD');
    assert.equal(rates.date, '2027-01-02');
    assert.equal(rates.rates.INR, 93.5);
    assert.equal(rates.rates.USD, 1);
    assert.equal(rates.rates.AED, STATIC_RATES.rates.AED, 'currencies the source lacks come from the table');
    assert.equal(rates.rates.AAVE, undefined, 'only ISO 4217 codes are kept');
    assert.equal(rates.rates.XYZ, undefined, 'nonsense rates are dropped');
    assert.deepEqual(calls, ['https://api.frankfurter.dev/v2/rates?base=USD']);
    const saved = JSON.parse(storage.data.get('l10n.fx'));
    assert.equal(saved.savedAt, NOW.getTime());
    assert.equal(saved.rates.INR, 93.5);
  });

  it('serves the cache for 24 hours without touching the network', async () => {
    const storage = memoryStorage();
    await loadRates({ ...fakeFetch(() => V2), storage, now: NOW });
    const later = fakeFetch(() => { throw new Error('must not be called'); });
    const cached = await loadRates({ fetchImpl: later.fetchImpl, storage, now: new Date(NOW.getTime() + 23 * 3600 * 1000) });
    assert.equal(cached.source, 'cache');
    assert.equal(cached.rates.INR, 93.5);
    assert.equal(later.calls.length, 0);

    const refreshed = fakeFetch(() => V2.map((row) => (row.quote === 'INR' ? { ...row, rate: 95 } : row)));
    const fresh = await loadRates({ fetchImpl: refreshed.fetchImpl, storage, now: new Date(NOW.getTime() + 25 * 3600 * 1000) });
    assert.equal(fresh.source, 'live');
    assert.equal(fresh.rates.INR, 95);
    assert.equal(refreshed.calls.length, 1);
  });

  it('falls back to the older endpoint when the first one fails', async () => {
    const { fetchImpl, calls } = fakeFetch((url) => (url.includes('/v1/') ? V1 : undefined));
    const rates = await loadRates({ fetchImpl, storage: memoryStorage(), now: NOW });
    assert.equal(rates.source, 'live');
    assert.equal(rates.date, '2026-12-31');
    assert.equal(rates.rates.INR, 93.4);
    assert.deepEqual(calls, ['https://api.frankfurter.dev/v2/rates?base=USD', 'https://api.frankfurter.dev/v1/latest?base=USD']);
  });

  it('uses a stale cache rather than the static table when offline', async () => {
    const storage = memoryStorage();
    await loadRates({ ...fakeFetch(() => V2), storage, now: NOW });
    const offline = fakeFetch(() => { throw new TypeError('network down'); });
    const rates = await loadRates({ fetchImpl: offline.fetchImpl, storage, now: new Date(NOW.getTime() + 72 * 3600 * 1000) });
    assert.equal(rates.source, 'cache');
    assert.equal(rates.rates.INR, 93.5);
    assert.equal(offline.calls.length, 2);
  });

  it('returns the static table when there is neither network nor cache, and never throws', async () => {
    const offline = fakeFetch(() => { throw new TypeError('network down'); });
    const rates = await loadRates({ fetchImpl: offline.fetchImpl, storage: memoryStorage(), now: NOW });
    assert.equal(rates.source, 'static');
    assert.equal(rates.date, STATIC_RATES.date);
    assert.deepEqual(rates.rates, { ...STATIC_RATES.rates });
    assert.notEqual(rates.rates, STATIC_RATES.rates, 'callers get their own copy');

    const garbage = fakeFetch(() => ({ hello: 'world' }));
    assert.equal((await loadRates({ fetchImpl: garbage.fetchImpl, storage: memoryStorage({ 'l10n.fx': '{not json' }), now: NOW })).source, 'static');
    const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
    assert.equal((await loadRates({ ...fakeFetch(() => V2), storage: broken, now: NOW })).source, 'live');
    assert.equal((await loadRates({ fetchImpl: /** @type {any} */ (null), storage: null, now: NOW })).base, 'USD');
  });

  it('produces rates that adapt() can use directly', async () => {
    const rates = await loadRates({ ...fakeFetch(() => V2), storage: memoryStorage(), now: NOW });
    const found = one('$100', 'en', INDIA, { rates, now: JANUARY });
    assert.equal(found.out.value, 9350);
    assert.equal(found.note, undefined);
  });
});
