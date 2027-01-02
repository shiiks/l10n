/**
 * Text: the typed translator — and the plainest showcase of "localizes, not just translates".
 * A message goes in on one card; the other card answers with the translation as the hero, how to say it, the
 * quantities converted for the reader, the meaning check and the interpreter's notes as they arrive.
 *
 * Every translation runs through a Session (kind 'text'), so translation memory, glossary, localisation,
 * romanisation and the enrichments apply exactly as they do to speech.
 */
import { h, mount, clear } from '../../core/dom.js';
import { t, i18n, fmt } from '../../core/i18n.js';
import { store } from '../../core/store.js';
import { copyText, share, isTouch } from '../../core/util.js';
import { icon } from '../icons.js';
import { toast } from '../toast.js';
import { langBadge } from '../langpicker.js';
import { adaptationChip, verifyChip, openSegmentDetails } from '../components/segment.js';

/** @typedef {import('../../types.js').Segment} Segment */
/** @typedef {{token: number, key: string, from: string, to: string, opts: string, text: string}} Request */
/** @typedef {{id: string, at: number, from: string, to: string, seg: Segment}} RecentEntry */

const SOFT_LIMIT = 5000;          // graphemes; beyond this a gentle notice appears
const INBOX_LIMIT = 20000;        // UTF-16 units taken from a shared file
const PAUSE_MS = 600;             // translate when typing pauses this long
const REMEMBER_MS = 2500;         // a result this old (and still on screen) goes to "Recent"
const RECENT_KEY = 'text.recent';
const RECENT_MAX = 10;

const LATIN_ONLY = /^[\p{Script=Latin}\p{P}\p{N}\p{Z}\p{S}\s]*$/u;
const ARABIC = /\p{Script=Arabic}/u;
const WORDISH = /[\p{L}\p{N}]/u;
/** Failures that a connection would fix. */
const NETWORK_CODES = new Set(['network', 'timeout', 'provider-error', 'bad-response', 'box-unreachable']);
/** Failures that trying again will not fix: the way forward is in Settings › Engines. */
const SETUP_CODES = new Set(['key-missing', 'key-invalid', 'local-only', 'unsupported-language', 'pair-unavailable', 'quota', 'account-restricted', 'model-not-found', 'not-supported']);

const EXAMPLES = [
  { id: 1, icon: 'globe' },
  { id: 2, icon: 'gauge' },
  { id: 3, icon: 'clock' },
  { id: 4, icon: 'sparkles' },
];

/** What survives a re-mount (the shell re-mounts views when the interface language changes) and a visit elsewhere. */
const memory = {
  text: '',
  /** @type {Segment|null} */ result: null,
  /** @type {Request|null} */ request: null,
};

const segmenter = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

/** Characters as a reader counts them (an emoji family or a Devanagari cluster is one). @param {string} text */
function countGraphemes(text) {
  if (!text) return 0;
  let count = 0;
  if (segmenter) { for (const _ of segmenter.segment(text)) count += 1; return count; }
  for (const _ of text) count += 1;
  return count;
}

/** The first `max` characters, never cutting a cluster in half. @param {string} text @param {number} max */
function clip(text, max) {
  let out = '';
  let count = 0;
  const parts = segmenter ? Array.from(segmenter.segment(text), (part) => part.segment) : Array.from(text);
  for (const part of parts) {
    if (count >= max) return `${out}…`;
    out += part;
    count += 1;
  }
  return out;
}

/** At most `max` UTF-16 units, never ending on half a surrogate pair. @param {string} text @param {number} max */
function safeSlice(text, max) {
  if (text.length <= max) return text;
  const code = text.charCodeAt(max - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

/** Comparison form of a text: the way the session normalises it, minus line structure. @param {string} text */
const fold = (text) => String(text ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim();
/** @param {string} tag */
const baseOf = (tag) => String(tag || '').toLowerCase().split(/[-_]/)[0];
/** @param {string} a @param {string} b */
const sameLang = (a, b) => baseOf(a) !== '' && baseOf(a) !== 'auto' && baseOf(a) === baseOf(b);
/** Type size for a passage: short messages are set large. @param {string} text */
const sizeOf = (text) => { const n = countGraphemes(text); return n <= 70 ? 'lg' : n <= 280 ? 'md' : 'sm'; };

/** A copy that later pipeline updates cannot change under the screen. @param {Segment} seg @returns {Segment} */
const snapshot = (seg) => ({
  ...seg,
  source: { ...seg.source },
  target: { ...seg.target },
  adaptations: [...(seg.adaptations || [])],
  notes: [...(seg.notes || [])],
  ms: { ...(seg.ms || {}) },
});

export default {
  /**
   * @param {HTMLElement} root
   * @param {import('../shell.js').ViewContext} ctx
   */
  async mount(root, ctx) {
    const { app, scope } = ctx;
    root.classList.add('textview');
    ctx.setActions([]);

    let alive = true;
    /** @type {any} */ let session = null;
    /** @type {Promise<any>|null} */ let sessionPromise = null;
    let sessionKey = '';
    /** @type {Array<() => void>} */ let offs = [];
    /** Which request each segment id belongs to (-1: none of ours). @type {Map<string, number>} */
    const owners = new Map();
    let seq = memory.request?.token || 0;
    /** What the result card shows or is working on. @type {Request|null} */
    let request = memory.request;
    /** @type {Segment|null} */ let result = memory.result;
    let pending = false;
    let stale = false;
    /** @type {{code: string, data?: any}|null} */ let error = null;
    /** @type {{code: string, data?: any}|null} */ let blocked = null;      // no engine can translate this pair
    let toneOk = false;
    let practiceOk = true;
    let speaking = false;
    /** @type {AbortController|null} */ let voiceAbort = null;
    /** @type {any} */ let voice = null;
    /** @type {RecentEntry[]} */ let recents = [];
    let liveEntryId = '';
    let typeTimer = 0;
    let rememberTimer = 0;
    let demoTimer = 0;
    let syncQueued = false;

    const from = () => store.get('text.from') || 'auto';
    const to = () => store.get('text.to') || store.get('langs.b') || 'en';
    const historyOn = () => store.get('privacy.history') !== false;
    const adaptOn = () => store.get('features.adapt') !== false;
    const romanOn = () => store.get('features.romanize') !== 'off';
    const nameOf = (code) => (code === 'auto' ? t('common.lang.auto') : i18n.langName(code));
    /** @returns {Request} */
    const wanted = () => ({
      token: 0, text: input.value, key: fold(input.value), from: from(), to: to(),
      opts: `${adaptOn()}|${toneOk ? store.get('features.formality') || 'auto' : 'auto'}`,
    });
    /** @param {Request|null} a @param {Request} b */
    const same = (a, b) => Boolean(a) && a.key === b.key && a.from === b.from && a.to === b.to && a.opts === b.opts;

    // ---- structure ------------------------------------------------------------------------------
    const countId = 'textview-count';
    const fromSlot = h('div.textview-lang');
    const toSlot = h('div.textview-lang');
    const toneSlot = h('div.textview-tone');
    const input = /** @type {HTMLTextAreaElement} */ (h('textarea.textarea.textview-input', {
      rows: 3, dir: 'auto', spellcheck: true, autocapitalize: 'sentences',
      placeholder: t('text.input.placeholder'), 'aria-label': t('text.input.label'),
      'aria-describedby': countId, 'aria-keyshortcuts': 'Control+Enter Meta+Enter', enterkeyhint: 'enter',
    }));
    const count = h('span.textview-count.tnum', { id: countId });
    const limitNote = h('p.textview-limit', { hidden: true });
    const pasteBtn = h('button.btn.btn-ghost.textview-footbtn', { type: 'button', hidden: !navigator.clipboard?.readText, onclick: paste }, [icon('download', { class: 'icon-sm' }), t('text.paste')]);
    const clearBtn = h('button.btn.btn-ghost.btn-icon.textview-clear', { type: 'button', hidden: true, 'aria-label': t('text.clear'), title: t('text.clear'), onclick: clearAll }, [icon('x')]);
    const inCard = h('section.card.textcard.textview-card.textview-in', { 'aria-label': t('text.input.label') }, [
      h('div.textview-head', [fromSlot, clearBtn]),
      input,
      limitNote,
      h('div.textcard-foot.textview-foot', [count, h('span.grow'), pasteBtn]),
    ]);

    const swapBtn = h('button.btn.btn-round.btn-icon.textview-swap', { type: 'button', 'aria-label': t('text.swap'), title: t('text.swap'), onclick: swap }, [icon('swap')]);

    const outBody = h('div.textcard-out.textview-out');
    const actions = h('div.textview-actions');
    const outCard = h('section.card.textcard.textview-card.textview-outcard', { 'aria-label': t('text.out.label') }, [
      h('div.textview-progress', { 'aria-hidden': 'true' }),
      h('div.textview-head', [toSlot, toneSlot]),
      outBody,
      actions,
    ]);
    const live = h('div.sr-only', { role: 'status', 'aria-live': 'polite' });
    const stripMark = h('span.textview-locale-mark', { 'aria-hidden': 'true' });
    const stripText = h('p.textview-locale-text');
    const stripCopy = h('span.textview-convslot');
    const adaptSwitch = /** @type {HTMLInputElement} */ (h('input.switch', {
      type: 'checkbox', role: 'switch',
      onchange: (event) => { store.set('features.adapt', event.target.checked); sync(); },
    }));
    const strip = h('div.textview-locale', [stripMark, stripText, stripCopy, h('label.textview-switch', [h('span.sr-only', t('text.locale.switch')), adaptSwitch])]);
    const examples = h('section.section.textview-examples', { hidden: true });
    const recent = h('section.section.textview-recent', { hidden: true });

    const grid = h('div.textview-grid', [inCard, h('div.textview-swapcell', [swapBtn]), outCard]);
    mount(root, [h('div.page', [
      app.demo ? h('div.textview-demo', [h('span.chip.chip-grad', { title: t('text.demo.hint') }, [icon('sparkles'), t('text.demo.badge')])]) : null,
      grid,
      strip,
      examples,
      recent,
      live,
    ])]);

    // ---- languages ------------------------------------------------------------------------------
    /** Store the target: the app's "other language", unless it is my own language (kept apart so the pair never collapses). */
    function setTo(code) {
      if (code === store.get('langs.a')) { store.set('text.to', code); return; }
      store.set('text.to', '');
      store.set('langs.b', code);
    }

    /** A sensible second language that is not `avoid`. @param {string} avoid */
    function another(avoid) {
      for (const code of [store.get('langs.a'), store.get('langs.b'), 'en', 'es']) {
        if (code && code !== 'auto' && !sameLang(code, avoid)) return code;
      }
      return 'en';
    }

    /**
     * @param {'a'|'b'} side @param {string} code @param {string} role @param {string} hint
     * @param {() => void} onclick
     */
    function langButton(side, code, role, hint, onclick) {
      const lang = app.langs?.getLang(code);
      const name = code === 'auto' ? t('common.lang.auto') : lang?.autonym || i18n.langName(code);
      return h(`button.langbtn.side-${side}`, {
        type: 'button', 'aria-haspopup': 'dialog', 'aria-label': `${hint || role}: ${nameOf(code)}`, onclick,
      }, [
        h(`span.langdot${side === 'b' ? '.b' : ''}`, { 'aria-hidden': 'true' }, code === 'auto' ? [icon('sparkles', { class: 'icon-sm' })] : langBadge(code)),
        h('span.langbtn-text', [
          h('span.langbtn-role', hint || role),
          h('span.langbtn-name', code === 'auto' ? {} : { lang: code }, name),
        ]),
        icon('chevron-down', { class: 'icon-sm' }),
      ]);
    }

    /** The language the typed text turned out to be in, once known. */
    function detected() {
      if (from() !== 'auto' || !result || error) return '';
      const code = result.source.detected || (result.source.lang !== 'auto' ? result.source.lang : '');
      return code && code !== 'auto' ? code : '';
    }

    function renderLangs() {
      const found = detected();
      mount(fromSlot, [langButton('a', from(), t('text.from.role'), found ? t('text.from.detected', { language: i18n.langName(found) }) : '', pickFrom)]);
      mount(toSlot, [langButton('b', to(), t('text.to.role'), '', pickTo)]);
      const code = from() !== 'auto' ? from() : found;
      if (code) input.lang = code; else input.removeAttribute('lang');
    }

    async function pickFrom() {
      const before = from();
      const picked = await app.pickLanguage({ value: before, side: 'a', title: t('text.from.pick'), allowAuto: true });
      if (!alive || !picked || picked === before) return;
      if (picked === to()) setTo(before !== 'auto' ? before : another(picked));     // choosing the other side's language exchanges them
      store.set('text.from', picked);
      sync();
      fromSlot.querySelector('button')?.focus();
    }

    async function pickTo() {
      const before = to();
      const picked = await app.pickLanguage({ value: before, side: 'b', title: t('text.to.pick') });
      if (!alive || !picked || picked === before) return;
      if (picked === from()) store.set('text.from', before);
      setTo(picked);
      sync();
      toSlot.querySelector('button')?.focus();
    }

    /** Translate the other way: the translation becomes the text, the languages change places. */
    function swap() {
      const oldTo = to();
      const source = from() !== 'auto' ? from() : detected() || another(oldTo);
      const moved = result && !error && !stale && !pending ? result.target.text : '';
      store.set('text.from', oldTo);
      setTo(sameLang(source, oldTo) ? another(oldTo) : source);
      if (moved) {
        remember();
        input.value = moved;
        memory.text = moved;
        result = null;
      }
      renderInput();
      sync();
      if (!isTouch()) input.focus();
    }

    // ---- the reader's conventions ---------------------------------------------------------------
    /** How the reader of the translation wants quantities: mine when it is my language, else their language's home. */
    function readerPrefs(lang = to()) {
      try {
        const mine = app.prefs();
        if (!app.adapt || sameLang(lang, mine.locale)) return mine;
        return app.adapt.defaultPrefs(app.langs?.localeFor?.(lang) || lang, mine.timeZone);
      } catch {
        return null;
      }
    }

    /** @param {import('../../types.js').LocalePrefs} prefs */
    function conventions(prefs) {
      const locale = i18n.fmtLocale || 'en';
      let region = '';
      let currency = prefs.currency;
      let zone = prefs.timeZone;
      try {
        const code = new Intl.Locale(prefs.locale).maximize().region || '';
        region = (code && new Intl.DisplayNames([locale], { type: 'region' }).of(code)) || code;
      } catch { /* the sentence falls back to the language name */ }
      try {
        const parts = new Intl.NumberFormat(locale, { style: 'currency', currency: prefs.currency, currencyDisplay: 'name' }).formatToParts(2);
        currency = parts.filter((part) => part.type === 'currency').map((part) => part.value).join(' ') || currency;
      } catch { /* keep the code */ }
      try {
        const named = (style) => new Intl.DateTimeFormat(locale, { timeZone: prefs.timeZone, timeZoneName: style }).formatToParts(new Date()).find((part) => part.type === 'timeZoneName')?.value || '';
        const generic = named('longGeneric');
        // "Eastern Time" reads better than an offset; where the generic name is only an offset, use the full name.
        zone = (/\d/.test(generic) ? named('long') : generic) || generic || zone;
      } catch { /* keep the IANA name */ }
      return { region: region || nameOf(to()), measurement: prefs.measurement, currency, zone };
    }

    /** Converted quantities worth showing for a result. @param {Segment|null} seg */
    const conversions = (seg) => (seg && adaptOn() ? (seg.adaptations || []).filter((ad) => ad.out?.text || ad.status === 'ambiguous') : []);

    function renderStrip() {
      const on = adaptOn();
      const prefs = on ? readerPrefs() : null;
      const shown = !error && !pending && !stale ? conversions(result) : [];
      // Only what changed is redrawn, so the switch and the copy button keep the keyboard focus.
      const summary = prefs ? t('text.locale.summary', conventions(prefs)) : t('text.locale.off');
      const state = `${on}|${summary}`;
      if (strip.dataset.state !== state) {
        strip.dataset.state = state;
        strip.classList.toggle('is-off', !on);
        mount(stripMark, [icon(on ? 'globe' : 'ruler')]);
        mount(stripText, [summary, ' ', prefs ? h('a.textview-link', { href: '#/settings/general' }, t('text.locale.change')) : null]);
      }
      adaptSwitch.checked = on;
      if (!shown.length) clear(stripCopy);
      else if (!stripCopy.firstChild) mount(stripCopy, [h('button.btn.btn-outline.textview-convcopy', { type: 'button', onclick: copyWithConversions }, [icon('copy', { class: 'icon-sm' }), t('text.locale.copy')])]);
    }

    /**
     * The translation with the converted values: inside the text when every quantity can be found in it exactly
     * once as written, otherwise as a short list underneath.
     * @param {Segment} seg
     */
    function withConversions(seg) {
      const ads = conversions(seg);
      const text = seg.target.text;
      /** @type {Array<{at: number, ad: any}>} */
      const spots = [];
      let inline = ads.length > 0;
      for (const ad of ads) {
        const at = ad.source && ad.out?.text && ad.status !== 'ambiguous' ? text.indexOf(ad.source) : -1;
        if (at < 0 || text.indexOf(ad.source, at + 1) >= 0) { inline = false; break; }
        const before = Array.from(text.slice(Math.max(0, at - 2), at)).pop() || '';
        const after = Array.from(text.slice(at + ad.source.length, at + ad.source.length + 2))[0] || '';
        if (WORDISH.test(before) || WORDISH.test(after)) { inline = false; break; }     // part of a longer number or word
        spots.push({ at, ad });
      }
      spots.sort((a, b) => a.at - b.at);
      if (inline && spots.some((spot, index) => index > 0 && spot.at < spots[index - 1].at + spots[index - 1].ad.source.length)) inline = false;
      if (inline) {
        let out = text;
        for (const { at, ad } of spots.reverse()) {
          const piece = t(ad.approx ? 'text.conversions.inlineApprox' : 'text.conversions.inline', { source: ad.source, value: ad.out.text });
          out = out.slice(0, at) + piece + out.slice(at + ad.source.length);
        }
        return out;
      }
      const lines = ads.map((ad) => {
        if (ad.status === 'ambiguous' || !ad.out?.text) return t('insight.adapt.dateAmbiguous', { first: ad.out?.text || ad.source, second: ad.alt || '' });
        const line = t(ad.approx ? 'text.conversions.lineApprox' : 'text.conversions.line', { source: ad.source, value: ad.out.text });
        const note = ad.note === 'tz-next-day' ? t('insight.adapt.nextDay') : ad.note === 'tz-prev-day' ? t('insight.adapt.prevDay') : '';
        return note ? t('text.conversions.lineNote', { line, note }) : line;
      });
      return `${text}\n\n${lines.join('\n')}`;
    }

    async function copyWithConversions() {
      if (!result) return;
      remember();
      if (await copyText(withConversions(result))) toast.ok(t('text.locale.copied'));
    }

    // ---- tone and engine readiness ---------------------------------------------------------------
    async function refreshEngine() {
      let tone = false;
      /** @type {typeof blocked} */ let block = null;
      if (!app.demo) {
        try {
          const engines = await app.engines();
          const opts = { lang: from(), tgt: to() };
          const [first] = engines.candidates('mt', store, opts);
          tone = Boolean(first?.llm);
          if (!first) {
            const why = engines.explain('mt', store, opts);
            const code = why.reason === 'key-missing' ? 'key-missing' : store.get('privacy.localOnly') ? 'local-only' : why.reason === 'not-available' ? 'not-supported' : 'unsupported-language';
            block = { code, data: { engine: why.chosen, lang: to() } };
          }
        } catch { /* the registry is not there: the session will say what is wrong */ }
      }
      if (!alive) return;
      const changed = tone !== toneOk || (block?.code || '') !== (blocked?.code || '');
      toneOk = tone;
      blocked = block;
      renderTone();
      if (changed) renderOut();
    }

    function renderTone() {
      if (!toneOk) { clear(toneSlot); return; }
      const current = store.get('features.formality') || 'auto';
      if (!toneSlot.firstChild) {
        mount(toneSlot, [h('div.seg', { role: 'group', 'aria-label': t('text.tone.label') }, ['auto', 'formal', 'casual'].map((value) => h('button', {
          type: 'button', 'data-tone': value, title: t(`text.tone.${value}Hint`),
          onclick: () => { store.set('features.formality', value); sync(); },
        }, t(`text.tone.${value}`))))]);
      }
      for (const button of toneSlot.querySelectorAll('[data-tone]')) button.setAttribute('aria-pressed', String(button.getAttribute('data-tone') === current));
    }

    // ---- input ----------------------------------------------------------------------------------
    /** Grow the box with its text. Measured without the flex stretch, which would otherwise count as content. */
    function autosize() {
      input.style.flex = 'none';
      input.style.height = '0px';
      const needed = input.scrollHeight;
      input.style.flex = '';
      input.style.height = `${needed}px`;
    }

    function renderInput() {
      const value = input.value;
      const total = countGraphemes(value);
      const over = total > SOFT_LIMIT;
      count.textContent = total ? t('text.count', { count: total }) : '';
      count.classList.toggle('is-over', over);
      limitNote.hidden = !over;
      if (over && !limitNote.firstChild) mount(limitNote, [icon('alert', { class: 'icon-sm' }), h('span', t('text.limit.notice', { limit: fmt.number(SOFT_LIMIT) }))]);
      clearBtn.hidden = !value;
      input.dataset.size = total <= 70 ? 'lg' : total <= 280 ? 'md' : 'sm';
      autosize();
    }

    function onInput() {
      memory.text = input.value;
      renderInput();
      clearTimeout(typeTimer);
      if (!input.value.trim()) { reset(); return; }
      if (same(request, wanted())) {
        if (stale) { stale = false; renderOut(); }
        return;
      }
      if (!stale) { stale = true; renderOut(); }
      typeTimer = window.setTimeout(() => translate(), PAUSE_MS);
    }

    /** Forget the request and the result (the input is empty or was cleared). */
    function reset() {
      remember();
      clearTimeout(typeTimer);
      request = null;
      result = null;
      pending = false;
      stale = false;
      error = null;
      memory.request = null;
      memory.result = null;
      renderLangs();
      renderOut();
    }

    function clearAll() {
      input.value = '';
      memory.text = '';
      renderInput();
      reset();
      input.focus();
    }

    async function paste() {
      let text = '';
      try {
        text = await navigator.clipboard.readText();
      } catch {
        toast(t('text.paste.denied'), { tone: 'warn', duration: 7000 });
        input.focus();
        return;
      }
      if (!alive) return;
      if (!text) { toast(t('text.paste.empty')); return; }
      input.setRangeText(text, input.selectionStart ?? input.value.length, input.selectionEnd ?? input.value.length, 'end');
      fill(input.value);
    }

    /** Put a text in the box and translate it at once. @param {string} text */
    function fill(text) {
      input.value = text;
      memory.text = text;
      renderInput();
      if (!text.trim()) { reset(); return; }
      translate();
    }

    // ---- session --------------------------------------------------------------------------------
    function dropSession() {
      for (const off of offs) off();
      offs = [];
      owners.clear();
      const old = session;
      session = null;
      sessionPromise = null;
      sessionKey = '';
      if (speaking && !voice) { speaking = false; }
      try { old?.stop?.({ drain: false })?.catch?.(() => {}); } catch { /* already gone */ }
    }

    async function ensureSession() {
      const key = `${from()}|${to()}|${romanOn()}`;
      if (sessionPromise && sessionKey === key) return sessionPromise;
      dropSession();
      sessionKey = key;
      const promise = (async () => {
        const made = await app.createSession({
          kind: 'text', a: { lang: from() }, b: { lang: to() }, input: { type: 'none' }, mode: 'chunked', turn: 'manual',
          // On this screen the reading in Latin letters is shown whenever the translation is in another script.
          overrides: { features: { romanize: romanOn() ? 'on' : 'off' } },
        });
        if (!alive || sessionPromise !== promise) {
          try { made.stop?.({ drain: false })?.catch?.(() => {}); } catch { /* nothing started */ }
          return made;
        }
        session = made;
        offs = [
          made.on('segment', onSegment),
          made.on('error', onSessionError),
          made.on('state', (state) => {
            if (voice) return;
            const now = state.phase === 'speaking';
            if (now !== speaking) { speaking = now; renderActions(); }
          }),
        ];
        return made;
      })();
      sessionPromise = promise;
      return promise;
    }

    /** Translate what is in the box now. A newer call supersedes an older one. @param {{force?: boolean}} [opts] */
    async function translate(opts = {}) {
      clearTimeout(typeTimer);
      const want = wanted();
      if (!want.key) { reset(); return; }
      if (!opts.force && same(request, want) && (pending || (result && !error))) {
        if (stale) { stale = false; renderOut(); }
        return;
      }
      const req = { ...want, token: ++seq };
      request = req;
      pending = true;
      stale = Boolean(result);
      error = null;
      clearTimeout(rememberTimer);
      renderOut();
      try {
        const active = await ensureSession();
        if (!alive || request !== req) return;
        const seg = await active.pushText(req.text, 'a');
        if (!alive || request !== req) return;
        // Nothing came back and nothing was reported (an empty text after normalisation, for instance).
        if (!seg && pending && !error) { pending = false; stale = false; result = null; renderOut(); }
      } catch (err) {
        if (!alive || request !== req) return;
        console.warn('[text] translation failed', err);
        // Offline, even the session's own modules may be out of reach: that is a connection problem, not a bug.
        fail({ code: err?.code || (navigator.onLine === false ? 'network' : 'generic'), data: err?.data });
      }
    }

    /** @param {{code: string, data?: any}} problem */
    function fail(problem) {
      error = problem;
      pending = false;
      stale = false;
      result = null;
      memory.result = null;
      renderLangs();
      renderOut();
    }

    /** @param {Segment} seg */
    function onSegment(seg) {
      if (!alive || !request) return;
      let owner = owners.get(seg.id);
      if (owner === undefined) {
        owner = fold(seg.source.text) === request.key ? request.token : -1;
        owners.set(seg.id, owner);
      }
      if (owner !== request.token) return;            // a superseded request: never show a stale result
      if (seg.target.error) {
        if (seg.target.error !== 'cancelled' && seg.target.error !== 'aborted') fail({ code: seg.target.error, data: error?.data });
        return;
      }
      if (!seg.target.final || !seg.target.text) return;
      if (app.demo) sample(seg, request);
      const landed = pending;
      const starred = result?.id === seg.id ? result.starred : seg.starred;
      result = snapshot(seg);
      if (starred) result.starred = true;
      pending = false;
      stale = false;
      error = null;
      memory.result = result;
      memory.request = request;
      renderLangs();
      renderOut();
      if (landed) {
        live.lang = result.target.lang;
        live.textContent = result.target.text;
        clearTimeout(rememberTimer);
        rememberTimer = window.setTimeout(remember, REMEMBER_MS);
      } else {
        refreshRemembered();
      }
    }

    /** @param {{code: string, message?: string, fatal?: boolean, data?: any}} problem */
    function onSessionError(problem) {
      if (!alive) return;
      if (problem.fatal) dropSession();
      if (pending || error) {
        fail({ code: problem.code || error?.code || 'generic', data: problem.data });
      } else {
        // Not about the translation on screen (the voice, storage…): say it without taking the result away.
        toast.bad(app.errorText(problem));
      }
    }

    // ---- result card ----------------------------------------------------------------------------
    function renderOut() {
      const showResult = Boolean(result) && !error;
      outCard.classList.toggle('is-busy', pending);
      outCard.classList.toggle('is-stale', showResult && (pending || stale));
      outCard.setAttribute('aria-busy', String(pending));
      if (error) mount(outBody, errorView(error));
      else if (result) mount(outBody, resultView(result));
      else if (pending || stale) mount(outBody, [h('div.textview-skeleton', { 'aria-hidden': 'true' }, [h('span.skeleton'), h('span.skeleton'), h('span.skeleton')]), h('span.sr-only', t('status.thinking'))]);
      else if (blocked) mount(outBody, errorView(blocked, true));
      else mount(outBody, [h('p.textview-placeholder', t('text.out.placeholder'))]);
      if (pending) live.textContent = t('status.thinking');
      renderActions();
      renderStrip();
      renderExamples();
    }

    /** @param {Segment} seg */
    function resultView(seg) {
      const chips = [];
      for (const ad of conversions(seg)) {
        const chip = adaptationChip(ad);
        if (chip) chips.push(chip);
      }
      if (seg.tm) chips.push(h('span.chip.chip-info', [icon('zap'), t(seg.tm.kind === 'exact' ? 'insight.tm.exact' : 'insight.tm.fuzzy')]));
      if (seg.terms?.hits?.length) chips.push(h('span.chip.chip-a', [icon('tag'), t('insight.terms.ok', { count: seg.terms.hits.length })]));
      if (seg.terms?.misses?.length) chips.push(h('span.chip.chip-warn', [icon('tag'), t('insight.terms.missed', { count: seg.terms.misses.length })]));
      const verify = verifyChip(seg);
      if (verify) chips.push(verify);

      const roman = romanOn() && seg.target.roman && !LATIN_ONLY.test(seg.target.text) ? seg.target.roman : '';
      const already = from() === 'auto' && sameLang(seg.source.detected || '', seg.target.lang);
      const mine = another(seg.target.lang);
      return [
        already ? h('div.banner.textview-same', [
          icon('info'),
          h('div.textview-banner-body', [
            h('p', t('text.same.notice', { language: i18n.langName(seg.target.lang) })),
            h('button.btn.btn-outline', { type: 'button', onclick: () => { setTo(mine); sync(); } }, t('text.same.action', { language: i18n.langName(mine) })),
          ]),
        ]) : null,
        h('p.say.textview-say', { lang: seg.target.lang, dir: 'auto', 'data-size': sizeOf(seg.target.text) }, seg.target.text),
        roman ? h('div.textview-roman', [
          h('span.h-label', t(ARABIC.test(seg.target.text) ? 'insight.roman.approx' : 'insight.roman.label')),
          h('p.bubble-roman', { dir: 'ltr', lang: `${baseOf(seg.target.lang)}-Latn` }, roman),
        ]) : null,
        chips.length ? h('div.bubble-chips.textview-chips', chips) : null,
        ...(seg.notes || []).map((note) => h('div.bubble-note', [
          icon(note.type === 'warning' ? 'alert' : 'sparkles'),
          h('div', [h('span.strong', `${t(`insight.notes.type.${note.type}`)} · `), h('span', { dir: 'auto' }, note.text)]),
        ])),
      ];
    }

    /** @param {{code: string, data?: any}} problem @param {boolean} [quiet] shown before anything was tried */
    function errorView(problem, quiet = false) {
      const offline = navigator.onLine === false && NETWORK_CODES.has(problem.code);
      const setup = SETUP_CODES.has(problem.code);
      const tone = quiet || problem.code === 'key-missing' || offline ? 'warn' : 'bad';
      return [h(`div.banner.banner-${tone}.textview-error`, quiet ? {} : { role: 'alert' }, [
        icon(offline ? 'wifi-off' : problem.code.startsWith('key-') ? 'key' : 'alert'),
        h('div.textview-banner-body', [
          h('p', offline ? t('text.error.offline') : app.errorText(problem)),
          h('div.cluster', [
            setup ? h('a.btn.btn-primary', { href: '#/settings/engines' }, [icon('settings', { class: 'icon-sm' }), t('common.openSettings')]) : null,
            quiet ? null : h(`button.btn.${setup ? 'btn-ghost' : 'btn-outline'}`, { type: 'button', onclick: () => translate({ force: true }) }, [icon('refresh', { class: 'icon-sm' }), t('common.retry')]),
          ]),
        ]),
      ])];
    }

    function renderActions() {
      const seg = result;
      const ready = Boolean(seg) && !error;
      const focused = actions.contains(document.activeElement) ? document.activeElement.getAttribute('data-action') : null;
      actions.hidden = !ready;
      if (!ready) { clear(actions); return; }
      const quiet = (label, name, onclick, extra = {}) => h('button.btn.btn-ghost.btn-icon', { type: 'button', 'aria-label': label, title: label, onclick, ...extra }, [icon(name, extra['aria-pressed'] === 'true' && name === 'star' ? { class: 'icon-fill' } : {})]);
      mount(actions, [
        h('button.btn.btn-primary.textview-copy', { type: 'button', 'data-action': 'copy', 'aria-label': t('insight.action.copy'), title: t('insight.action.copy'), onclick: copy }, [icon('copy', { class: 'icon-sm' }), h('span.textview-copy-label', t('common.copy'))]),
        quiet(t(speaking ? 'common.stop' : 'text.action.speak'), speaking ? 'stop' : 'volume', speak, { 'aria-pressed': String(speaking), 'data-action': 'speak' }),
        typeof navigator.share === 'function' ? quiet(t('common.share'), 'share', shareIt, { 'data-action': 'share' }) : null,
        quiet(t(seg.starred ? 'insight.action.unstar' : 'insight.action.star'), 'star', toggleStar, { 'aria-pressed': String(Boolean(seg.starred)), 'data-action': 'star' }),
        practiceOk ? quiet(t('insight.action.practice'), 'speech', practice, { 'data-action': 'practice' }) : null,
        quiet(t('insight.action.details'), 'info', () => openSegmentDetails(app, detailed(seg)), { 'data-action': 'details' }),
      ]);
      if (focused) /** @type {HTMLElement|null} */ (actions.querySelector(`[data-action="${focused}"]`))?.focus();
    }

    /** The segment as the details sheet wants it: the language the text was found to be in, not 'auto'. @param {Segment} seg */
    function detailed(seg) {
      const lang = seg.source.detected || (seg.source.lang !== 'auto' ? seg.source.lang : '') || i18n.locale;
      return { ...seg, source: { ...seg.source, lang } };
    }

    // ---- actions on the result ------------------------------------------------------------------
    async function copy() {
      if (!result) return;
      remember();
      if (await copyText(result.target.text)) toast.ok(t('common.copied'));
    }

    async function shareIt() {
      if (!result) return;
      remember();
      await share({ title: t('text.share.title'), text: result.target.text });
    }

    function stopVoice() {
      voiceAbort?.abort();
      voiceAbort = null;
      try { voice?.cancel?.(); } catch { /* nothing was speaking */ }
      voice = null;
    }

    async function speak() {
      const seg = result;
      if (!seg) return;
      if (app.demo) { toast(t('text.speak.demo')); return; }
      if (speaking) {
        if (voice) stopVoice(); else { try { await session?.stop?.({ drain: false }); } catch { /* already quiet */ } }
        speaking = false;
        renderActions();
        return;
      }
      remember();
      try {
        if (session?.segments?.has?.(seg.id)) { session.replay(seg.id); return; }
        // A restored translation is not in the session: speak it with the voice engine directly.
        const engines = await app.engines();
        const engine = engines.requireEngine('tts', store, { lang: seg.target.lang });
        if (!alive) return;
        stopVoice();
        voice = engine;
        voiceAbort = new AbortController();
        const mine = voiceAbort;
        speaking = true;
        renderActions();
        try {
          await engine.speak(seg.target.text, seg.target.lang, { rate: store.get('audio.rate') || 1, signal: mine.signal });
        } finally {
          if (voiceAbort === mine) { voice = null; voiceAbort = null; speaking = false; if (alive) renderActions(); }
        }
      } catch (err) {
        if (alive && err?.code !== 'aborted' && err?.name !== 'AbortError') toast.bad(app.errorText(err));
      }
    }

    async function toggleStar() {
      const seg = result;
      if (!seg) return;
      seg.starred = !seg.starred;
      renderActions();
      refreshRemembered();
      try {
        const db = await app.db;
        if (seg.starred) {
          const source = detailed(seg).source;
          await db.put('phrases', { id: seg.id, createdAt: Date.now(), source: { lang: source.lang, text: seg.source.text }, target: { lang: seg.target.lang, text: seg.target.text, roman: seg.target.roman || '' } });
        } else {
          await db.delete('phrases', seg.id);
        }
        toast.ok(t(seg.starred ? 'insight.starred' : 'insight.unstarred'));
      } catch (err) {
        console.warn('[text] phrasebook write failed', err);
        seg.starred = !seg.starred;
        if (alive) renderActions();
        toast.bad(app.errorText(err));
      }
    }

    async function practice() {
      const seg = result;
      if (!seg) return;
      try {
        // @ts-ignore — the practice sheet is another unit's module and may not be on disk yet
        const mod = await import('../practice.js');
        mod.openPractice(app, { text: seg.target.text, lang: seg.target.lang, roman: seg.target.roman });
      } catch (err) {
        console.warn('[text] practice unavailable', err);
        practiceOk = false;
        if (alive) renderActions();
        toast(t('text.practice.unavailable'), { tone: 'warn' });
      }
    }

    // ---- examples -------------------------------------------------------------------------------
    function renderExamples() {
      const show = !input.value.trim() && !result && !error;
      examples.hidden = !show;
      grid.classList.toggle('is-empty', show);
      if (!show || examples.firstChild) return;
      mount(examples, [
        h('div.textview-examples-head', [h('h2.h-section', t('text.examples.title')), h('p.muted', t('text.examples.lead'))]),
        h('div.textview-examples-grid', EXAMPLES.map((example) => h('button.textview-example', { type: 'button', 'data-example': String(example.id), onclick: () => useExample(example.id) }, [
          h('span.textview-example-mark', { 'aria-hidden': 'true' }, [icon(example.icon)]),
          h('span.textview-example-body', [
            h('span.h-label', t(`text.example.${example.id}.label`)),
            h('span.textview-example-text', { dir: 'auto' }, t(`text.example.${example.id}.text`)),
          ]),
        ]))),
      ]);
    }

    /** @param {number} id */
    function useExample(id) {
      // Examples are written in the interface language: read them as such, and translate into another language.
      if (from() !== 'auto' && !sameLang(from(), i18n.locale)) store.set('text.from', 'auto');
      if (sameLang(to(), i18n.locale)) setTo(another(i18n.locale));
      renderLangs();
      fill(t(`text.example.${id}.text`));
      inCard.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }

    // ---- recent translations --------------------------------------------------------------------
    async function loadRecent() {
      recents = [];
      if (!historyOn()) return;
      try {
        const db = await app.db;
        const row = await db.get('kv', RECENT_KEY);
        if (Array.isArray(row?.value)) recents = row.value.filter((entry) => entry?.seg?.source?.text && entry?.seg?.target?.text).slice(0, RECENT_MAX);
      } catch (err) {
        console.warn('[text] recent translations unavailable', err);
      }
    }

    async function saveRecent() {
      try {
        const db = await app.db;
        if (recents.length) await db.put('kv', { key: RECENT_KEY, value: recents });
        else await db.delete('kv', RECENT_KEY);
      } catch (err) {
        console.warn('[text] recent translations not saved', err);
      }
    }

    /** Put the translation on screen at the top of "Recent" (nothing is kept when history is off). */
    function remember() {
      clearTimeout(rememberTimer);
      const seg = result;
      if (!seg || !request || error || pending || stale || !historyOn()) return;
      if (recents[0]?.id === seg.id) { refreshRemembered(); return; }
      const key = fold(seg.source.text);
      /** @type {RecentEntry} */
      const entry = { id: seg.id, at: Date.now(), from: request.from, to: request.to, seg };
      recents = [entry, ...recents.filter((old) => {
        if (old.id === seg.id) return false;
        const oldKey = fold(old.seg.source.text);
        if (old.to === entry.to && oldKey === key) return false;                              // the same thing again
        // The message typed a little further (or trimmed back) replaces its earlier self.
        return !(old.id === liveEntryId && old.to === entry.to && (key.startsWith(oldKey) || oldKey.startsWith(key)));
      })].slice(0, RECENT_MAX);
      liveEntryId = seg.id;
      saveRecent();
      if (alive) renderRecent();
    }

    /** A remembered translation gained a meaning check, a note or a star: keep its copy current. */
    function refreshRemembered() {
      const seg = result;
      const index = seg ? recents.findIndex((entry) => entry.id === seg.id) : -1;
      if (index < 0) return;
      recents[index] = { ...recents[index], seg };
      saveRecent();
    }

    function renderRecent() {
      const show = historyOn() && recents.length > 0;
      recent.hidden = !show;
      if (!show) { clear(recent); return; }
      mount(recent, [
        h('div.section-head', [
          h('h2.h-section', t('text.recent.title')),
          h('button.btn.btn-ghost', { type: 'button', onclick: clearRecent }, [icon('trash', { class: 'icon-sm' }), t('text.recent.clear')]),
        ]),
        h('ul.card.textview-recent-list', recents.map((entry) => {
          const source = detailed(entry.seg).source;
          return h('li', [h('button.textview-recent-item', {
            type: 'button', 'aria-label': t('text.recent.open', { text: clip(fold(entry.seg.source.text), 80) }), onclick: () => restore(entry),
          }, [
            h('span.textview-recent-main', [
              h('span.textview-recent-src.truncate', { lang: source.lang, dir: 'auto' }, clip(fold(entry.seg.source.text), 160)),
              h('span.textview-recent-tgt.truncate', { lang: entry.seg.target.lang, dir: 'auto' }, clip(fold(entry.seg.target.text), 160)),
            ]),
            h('span.textview-recent-meta', [
              h('span', t('text.recent.pair', { from: i18n.langName(source.lang), to: i18n.langName(entry.seg.target.lang) })),
              h('span.faint', fmt.relative(entry.at)),
            ]),
          ])]);
        })),
      ]);
    }

    /** @param {RecentEntry} entry */
    function restore(entry) {
      remember();
      clearTimeout(typeTimer);
      store.set('text.from', entry.from || 'auto');
      if (entry.to && entry.to !== (entry.from || 'auto')) setTo(entry.to);
      input.value = entry.seg.source.text;
      memory.text = input.value;
      result = snapshot(entry.seg);
      error = null;
      pending = false;
      stale = false;
      renderInput();
      request = { ...wanted(), token: ++seq };
      memory.result = result;
      memory.request = request;
      liveEntryId = '';
      dropSession();
      renderLangs();
      renderOut();
      refreshEngine();
      inCard.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }

    function clearRecent() {
      const before = recents;
      recents = [];
      liveEntryId = '';
      saveRecent();
      renderRecent();
      toast(t('text.recent.cleared'), {
        action: { label: t('text.recent.undo'), run: () => { recents = before; saveRecent(); if (alive) renderRecent(); } },
      });
    }

    // ---- samples (demo mode) --------------------------------------------------------------------
    /**
     * The scripted session only echoes typed text. For this screen's own examples, put a prepared translation in
     * its place and localise the quantities for real, so the samples show what the product does.
     * @param {Segment} seg @param {Request} req
     */
    function sample(seg, req) {
      if (/** @type {any} */ (seg).sampled) return;
      /** @type {any} */ (seg).sampled = true;
      const example = EXAMPLES.find((item) => fold(t(`text.example.${item.id}.text`)) === req.key);
      const lines = example ? SAMPLES[example.id] : null;
      const line = lines?.[seg.target.lang] || null;
      if (line) {
        seg.target.text = line.text;
        if (line.roman) seg.target.roman = line.roman;
      }
      if (req.from === 'auto') seg.source.detected = 'en';
      if (!romanOn()) delete seg.target.roman;
      const prefs = readerPrefs(seg.target.lang);
      if (app.adapt && prefs && adaptOn()) {
        try {
          seg.adaptations = app.adapt.adapt(lines ? lines.en : seg.source.text, 'en', prefs, { ...(app.rates ? { rates: app.rates } : {}), now: new Date(), srcRegion: 'US' }) || [];
        } catch { seg.adaptations = []; }
      }
      if (!line?.back) return;
      // The meaning check and the interpreter's note arrive a moment later, as they do from a real engine.
      clearTimeout(demoTimer);
      demoTimer = window.setTimeout(() => {
        seg.verify = { back: line.back, score: 0.64, level: 'ok', flags: [] };
        seg.notes = [{ type: 'idiom', text: t('text.demo.note.idiom') }];
        onSegment(seg);
      }, 700);
    }

    // ---- wiring ---------------------------------------------------------------------------------
    /** Settings or languages may have changed: redraw what depends on them and translate again if needed. */
    function sync() {
      if (!alive) return;
      renderLangs();
      renderTone();
      renderStrip();
      refreshEngine();
      if (input.value.trim() && !same(request, wanted())) translate();
      else renderOut();
    }
    const syncSoon = () => {
      if (syncQueued) return;
      syncQueued = true;
      queueMicrotask(() => { syncQueued = false; sync(); });
    };

    input.addEventListener('input', onInput);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
        event.preventDefault();
        translate();
      }
    });
    scope.on(window, 'resize', autosize);
    scope.on(window, 'online', () => { if (error && NETWORK_CODES.has(error.code)) translate({ force: true }); });
    scope.on(window, 'offline', () => { if (error) renderOut(); });
    scope.add(store.subscribe('langs', syncSoon));
    scope.add(store.subscribe('text', syncSoon));
    scope.add(store.subscribe('locale', syncSoon));
    scope.add(store.subscribe('features', syncSoon));
    scope.add(store.subscribe('engines', syncSoon));
    scope.add(store.subscribe('keys', syncSoon));
    scope.add(store.subscribe('privacy', () => { loadRecent().then(() => { if (alive) renderRecent(); }); syncSoon(); }));
    scope.add(() => {
      remember();
      alive = false;
      clearTimeout(typeTimer);
      clearTimeout(rememberTimer);
      clearTimeout(demoTimer);
      stopVoice();
      dropSession();
    });

    // ---- first paint ----------------------------------------------------------------------------
    input.value = memory.text;
    // A result kept from before is only good for the text and languages it was made for.
    if (result && !same(request, { ...wanted(), opts: request?.opts || '' })) { result = null; request = null; }
    renderInput();
    renderLangs();
    renderTone();
    renderOut();
    await Promise.all([loadRecent(), refreshEngine()]);
    if (!alive) return;
    renderRecent();

    // Something handed over by another app (share sheet, "Open with", a ?text= link) goes straight in.
    const item = /** @type {any} */ (app).inbox?.take?.();
    if (item) {
      let text = typeof item.text === 'string' ? item.text : '';
      const file = !text && Array.isArray(item.files) ? item.files.find((candidate) => /^text\//.test(candidate.type) || /\.(txt|md|srt|vtt|csv)$/i.test(candidate.name)) : null;
      if (file) {
        try { text = safeSlice(await file.text(), INBOX_LIMIT); } catch (err) { console.warn('[text] shared file could not be read', err); toast.bad(app.errorText({ code: 'file-unreadable' })); }
      }
      if (!alive) return;
      if (text.trim()) fill(text.trim());
    } else if (input.value.trim() && !result) {
      translate();
    } else if (!isTouch() && !document.querySelector('dialog[open], .onboard') && (!document.activeElement || document.activeElement === document.body || document.activeElement === root)) {
      input.focus({ preventScroll: true });
    }
  },
};

/**
 * Prepared translations of this screen's four examples, for demo mode only (the languages the scripted session
 * speaks). `en` is the message as an English speaker writes it — what the quantities are read from.
 * @type {Record<number, Record<string, any>>}
 */
const SAMPLES = {
  1: {
    en: 'The meeting is at 3 PM EST on 03/04/2027. It is 5 miles from the hotel and the taxi is about $20.',
    hi: { text: 'बैठक 03/04/2027 को दोपहर 3 बजे EST पर है। यह होटल से 5 मील दूर है और टैक्सी का किराया लगभग $20 है।', roman: 'baithak 03/04/2027 ko dopahar 3 baje EST par hai. yah hotel se 5 meel door hai aur taxi ka kiraaya lagbhag $20 hai.' },
    es: { text: 'La reunión es a las 3 PM EST del 03/04/2027. Está a 5 millas del hotel y el taxi cuesta unos $20.' },
    ar: { text: 'الاجتماع في الساعة 3 مساءً بتوقيت EST يوم 03/04/2027. يبعد 5 أميال عن الفندق وأجرة التاكسي حوالي 20 دولاراً.', roman: 'al-ijtimaʿ fi as-saʿa 3 masaʾan bi-tawqit EST yawm 03/04/2027. yabʿud 5 amyal ʿan al-funduq wa-ujrat at-taksi hawali 20 dularan.' },
    ta: { text: 'கூட்டம் 03/04/2027 அன்று பிற்பகல் 3 மணிக்கு EST நேரத்தில் நடைபெறும். அது விடுதியிலிருந்து 5 மைல் தொலைவில் உள்ளது, டாக்ஸி கட்டணம் சுமார் $20.', roman: 'koottam 03/04/2027 andru pirpagal 3 manikku EST neraththil nadaiperum. adhu vidudhiyilirundhu 5 mail tholaivil ulladhu, taxi kattanam sumaar $20.' },
  },
  2: {
    en: 'Bake at 350°F for 45 minutes, then let the 2 lb loaf cool.',
    hi: { text: '350°F पर 45 मिनट तक बेक करें, फिर 2 पाउंड की ब्रेड को ठंडा होने दें।', roman: '350°F par 45 minute tak bake karen, phir 2 pound ki bread ko thanda hone den.' },
    es: { text: 'Hornea a 350°F durante 45 minutos y luego deja enfriar el pan de 2 libras.' },
    ar: { text: 'اخبز على حرارة 350°F لمدة 45 دقيقة، ثم اترك الرغيف الذي يزن رطلين ليبرد.', roman: 'ikhbiz ʿala harara 350°F li-muddat 45 daqiqa, thumma utruk ar-raghif alladhi yazin ratlayn li-yabrud.' },
    ta: { text: '350°F வெப்பத்தில் 45 நிமிடங்கள் பேக் செய்யவும், பிறகு 2 பவுண்டு ரொட்டியை ஆற விடவும்.', roman: '350°F veppaththil 45 nimidangal bake seyyavum, piragu 2 pavundu rottiyai aara vidavum.' },
  },
  3: {
    en: 'Our call starts at 9:30 am Eastern tomorrow — please join five minutes early.',
    hi: { text: 'हमारी कॉल कल सुबह 9:30 बजे ईस्टर्न टाइम पर शुरू होगी — कृपया पाँच मिनट पहले जुड़ें।', roman: 'hamaari call kal subah 9:30 baje Eastern Time par shuru hogi — kripya paanch minute pahle juden.' },
    es: { text: 'Nuestra llamada empieza mañana a las 9:30 am, hora del Este. Por favor, conéctate cinco minutos antes.' },
    ar: { text: 'تبدأ مكالمتنا غداً في الساعة 9:30 صباحاً بالتوقيت الشرقي — يُرجى الانضمام قبل خمس دقائق.', roman: 'tabdaʾ mukalamatuna ghadan fi as-saʿa 9:30 sabahan bit-tawqit ash-sharqi — yurja al-indimam qabla khams daqaʾiq.' },
    ta: { text: 'நமது அழைப்பு நாளை காலை 9:30 மணிக்கு ஈஸ்டர்ன் நேரப்படி தொடங்கும் — தயவுசெய்து ஐந்து நிமிடங்கள் முன்னதாக இணையுங்கள்.', roman: 'namadhu azhaippu naalai kaalai 9:30 manikku Eastern nerappadi thodangum — dhayavuseydhu aindhu nimidangal munnadhaaga inaiyungal.' },
  },
  4: {
    en: 'Break a leg tonight — the whole team is rooting for you!',
    hi: { text: 'आज रात के लिए ढेर सारी शुभकामनाएँ — पूरी टीम आपके साथ है!', roman: 'aaj raat ke liye dher saari shubhkaamnaayen — poori team aapke saath hai!', back: 'Lots of good wishes for tonight — the whole team is with you!' },
    es: { text: '¡Mucha suerte esta noche! Todo el equipo está contigo.', back: 'Good luck tonight! The whole team is with you.' },
    ar: { text: 'بالتوفيق الليلة — الفريق كله يشجعك!', roman: 'bit-tawfiq al-layla — al-fariq kulluhu yushajjiʿuk!', back: 'Good luck tonight — the whole team is cheering for you!' },
    ta: { text: 'இன்றிரவு சிறப்பாக அமைய வாழ்த்துகள் — முழு அணியும் உங்களுடன் இருக்கிறது!', roman: 'indriravu sirappaaga amaiya vaazhththugal — muzhu aniyum ungaludan irukkiradhu!', back: 'Best wishes for tonight — the whole team is with you!' },
  },
};
