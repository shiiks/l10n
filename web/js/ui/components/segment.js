/** One line of interpreted speech: what was said, what it means, and everything l10n knows about it. */
import { h, mount } from '../../core/dom.js';
import { t, i18n, fmt } from '../../core/i18n.js';
import { store } from '../../core/store.js';
import { copyText } from '../../core/util.js';
import { icon } from '../icons.js';
import { toast } from '../toast.js';

const LATIN_FIRST = /^[\p{Script=Latin}\p{P}\p{N}\p{Z}\p{S}]*$/u;

/**
 * A localised quantity: "5 miles → ≈ 8 km".
 * @param {import('../../types.js').Adaptation} ad
 */
export function adaptationChip(ad) {
  if (ad.status === 'ambiguous') {
    return h('span.chip.chip-warn.chip-lg', { style: { whiteSpace: 'normal' } }, [
      icon('alert'),
      t('insight.adapt.dateAmbiguous', { first: ad.out?.text || ad.source, second: ad.alt || '' }),
    ]);
  }
  if (!ad.out) return null;
  const value = ad.approx ? `≈ ${ad.out.text}` : ad.out.text;
  const note = ad.note === 'tz-next-day' ? t('insight.adapt.nextDay') : ad.note === 'tz-prev-day' ? t('insight.adapt.prevDay') : '';
  return h('span.adapt', { title: t(`insight.adapt.kind.${ad.kind}`) }, [
    h('span.adapt-from', { dir: 'auto' }, ad.source),
    icon('arrow-right', { class: 'icon-sm adapt-arrow flip-rtl' }),
    h('span.adapt-to', { 'aria-label': ad.approx ? t('insight.adapt.approx', { value: ad.out.text }) : ad.out.text }, value),
    note ? h('span.adapt-note', `(${note})`) : null,
  ]);
}

/** @param {import('../../types.js').Segment} seg */
export function verifyChip(seg) {
  if (!seg.verify) return null;
  const level = seg.verify.level;
  const tone = level === 'ok' ? 'ok' : level === 'check' ? 'warn' : 'bad';
  return h(`span.chip.chip-${tone}`, [icon(level === 'ok' ? 'shield' : 'alert'), t(`insight.verify.${level}`)]);
}

/**
 * Should the Latin-letter rendering be shown for this line?
 * 'auto': only for lines translated away from the device owner (so they can say it themselves).
 * @param {import('../../types.js').Segment} seg
 */
export function wantsRoman(seg, mode = store.get('features.romanize')) {
  if (!seg.target.roman || mode === 'off') return false;
  if (LATIN_FIRST.test(seg.target.text)) return false;
  return mode === 'on' || seg.side === 'a';
}

/**
 * @typedef {Object} BubbleOptions
 * @property {(seg: import('../../types.js').Segment) => string} [who]     label for the speaker
 * @property {boolean} [showSource]                                       show the original line (default true)
 * @property {(seg: import('../../types.js').Segment) => void} [onReplay]
 * @property {(seg: import('../../types.js').Segment) => void} [onStar]
 * @property {(seg: import('../../types.js').Segment) => void} [onPractice]
 * @property {(seg: import('../../types.js').Segment) => void} [onDetails]
 */

/**
 * @param {import('../../types.js').Segment} segment
 * @param {BubbleOptions} [opts]
 * @returns {{el: HTMLElement, update: (seg: import('../../types.js').Segment) => void, segment: import('../../types.js').Segment}}
 */
export function createBubble(segment, opts = {}) {
  const el = h('article.bubble', { 'data-id': segment.id });
  const api = { el, segment, update };

  /** @param {import('../../types.js').Segment} seg */
  function update(seg) {
    api.segment = seg;
    const interim = !seg.source.final || !seg.target.final;
    el.classList.toggle('b', seg.side === 'b');
    el.classList.toggle('interim', interim);
    const who = opts.who ? opts.who(seg) : t(seg.side === 'a' ? 'common.you' : 'common.them');
    const pending = seg.source.final && !seg.target.text && !seg.target.error;

    const chips = [];
    for (const ad of seg.adaptations || []) {
      const chip = adaptationChip(ad);
      if (chip) chips.push(chip);
    }
    if (seg.tm) chips.push(h('span.chip.chip-info', [icon('zap'), t(seg.tm.kind === 'exact' ? 'insight.tm.exact' : 'insight.tm.fuzzy')]));
    if (seg.terms?.hits?.length) chips.push(h('span.chip.chip-a', [icon('tag'), t('insight.terms.ok', { count: seg.terms.hits.length })]));
    if (seg.terms?.misses?.length) chips.push(h('span.chip.chip-warn', [icon('tag'), t('insight.terms.missed', { count: seg.terms.misses.length })]));
    const verify = verifyChip(seg);
    if (verify) chips.push(verify);

    const actions = [];
    if (!interim && seg.target.text) {
      if (opts.onReplay) actions.push(h('button.btn.btn-icon', { type: 'button', 'aria-label': t('insight.action.replay'), title: t('insight.action.replay'), onclick: () => opts.onReplay(api.segment) }, [icon('volume')]));
      actions.push(h('button.btn.btn-icon', {
        type: 'button', 'aria-label': t('insight.action.copy'), title: t('insight.action.copy'),
        onclick: async () => { if (await copyText(api.segment.target.text)) toast.ok(t('common.copied')); },
      }, [icon('copy')]));
      if (opts.onStar) {
        actions.push(h('button.btn.btn-icon', {
          type: 'button', 'aria-pressed': String(!!seg.starred),
          'aria-label': t(seg.starred ? 'insight.action.unstar' : 'insight.action.star'), title: t(seg.starred ? 'insight.action.unstar' : 'insight.action.star'),
          onclick: () => opts.onStar(api.segment),
        }, [icon('star', seg.starred ? { class: 'icon-fill' } : {})]));
      }
      if (opts.onPractice && seg.side === 'a') actions.push(h('button.btn.btn-icon', { type: 'button', 'aria-label': t('insight.action.practice'), title: t('insight.action.practice'), onclick: () => opts.onPractice(api.segment) }, [icon('speech')]));
      if (opts.onDetails) actions.push(h('button.btn.btn-icon', { type: 'button', 'aria-label': t('insight.action.details'), title: t('insight.action.details'), onclick: () => opts.onDetails(api.segment) }, [icon('info')]));
    }

    mount(el, [
      h('div.bubble-meta', [
        h('span.who', who),
        h('span', { lang: i18n.locale }, `${i18n.langName(seg.source.lang)} → ${i18n.langName(seg.target.lang)}`),
      ]),
      opts.showSource === false ? null : h('p.bubble-src.text', { lang: seg.source.lang, dir: 'auto' }, seg.source.text),
      seg.target.error
        ? h('div.banner.banner-bad', { style: { marginBlockStart: '.4rem' } }, [icon('alert'), h('span', seg.target.error)])
        : pending
          ? h('p.say', [h('span.skeleton', { style: { display: 'inline-block', width: '12ch', height: '1em' } }, '…')])
          : seg.target.text
            ? h('p.say', { lang: seg.target.lang, dir: 'auto' }, seg.target.text)
            : null,
      wantsRoman(seg) ? h('p.bubble-roman', { dir: 'ltr', lang: `${seg.target.lang}-Latn` }, seg.target.roman) : null,
      chips.length ? h('div.bubble-chips', chips) : null,
      ...(seg.notes || []).map((note) => h('div.bubble-note', [
        icon(note.type === 'warning' ? 'alert' : 'sparkles'),
        h('div', [h('span.strong', `${t(`insight.notes.type.${note.type}`)} · `), h('span', { dir: 'auto' }, note.text)]),
      ])),
      actions.length ? h('div.bubble-actions', actions) : null,
    ]);
  }

  update(segment);
  return api;
}

/**
 * Details of one line: meaning check with a word diff, localised quantities, glossary, notes, timings.
 * @param {typeof import('../../app.js').app} app
 * @param {import('../../types.js').Segment} seg
 */
export async function openSegmentDetails(app, seg) {
  const body = h('div.stack');
  const section = (label, children) => h('section.stack.stack-2', [h('div.h-label', label), ...children]);

  body.appendChild(section(i18n.langName(seg.source.lang), [h('p.text', { lang: seg.source.lang, dir: 'auto' }, seg.source.text)]));
  body.appendChild(section(i18n.langName(seg.target.lang), [
    h('p.say', { lang: seg.target.lang, dir: 'auto' }, seg.target.text),
    seg.target.roman ? h('p.bubble-roman', { dir: 'ltr' }, [h('span.strong', `${t('insight.roman.label')}: `), seg.target.roman]) : null,
  ]));

  if (seg.verify) {
    /** @type {Array<string|HTMLElement>} */
    let diffNodes = [h('span', { dir: 'auto' }, seg.verify.back)];
    try {
      const { wordDiff } = await import('../../l10n/verify.js');
      diffNodes = wordDiff(seg.source.text, seg.verify.back, seg.source.lang)
        .map((part) => (part.op === 'eq' ? part.text : h(part.op === 'del' ? 'span.diff-del' : 'span.diff-ins', part.text)));
    } catch { /* plain back-translation */ }
    body.appendChild(section(t('insight.verify.title'), [
      h('div.cluster', [verifyChip(seg), ...seg.verify.flags.map((flag) => h('span.chip.chip-warn', t(`insight.verify.flag.${flag}`)))]),
      h('div.card.card-flat', { style: { padding: 'var(--s-3) var(--s-4)' } }, [
        h('div.tiny.faint.strong', t('insight.verify.back')),
        h('p.text', { lang: seg.source.lang, dir: 'auto' }, diffNodes),
      ]),
      h('p.hint', t('insight.verify.explain')),
    ]));
  }

  if (seg.adaptations?.length) {
    const rates = app.rates;
    body.appendChild(section(t('insight.adapt.title'), [
      h('div.cluster', seg.adaptations.map(adaptationChip)),
      seg.adaptations.some((ad) => ad.kind === 'currency') && rates?.date
        ? h('p.hint', rates.source === 'live' ? t('insight.adapt.fxLive') : t('insight.adapt.fxStatic', { date: fmt.date(new Date(rates.date)) }))
        : null,
    ]));
  }

  const terms = [...(seg.terms?.hits || []).map((hit) => ({ hit, ok: true })), ...(seg.terms?.misses || []).map((hit) => ({ hit, ok: false }))];
  if (terms.length) {
    body.appendChild(section(t('insight.terms.title'), terms.map(({ hit, ok }) => h('div.cluster', [
      h(`span.chip.chip-${ok ? 'ok' : 'warn'}`, [icon(ok ? 'check' : 'alert')]),
      h('span.strong', { dir: 'auto' }, hit.term.source),
      icon('arrow-right', { class: 'icon-sm flip-rtl' }),
      h('span', { dir: 'auto' }, hit.term.target ?? hit.term.source),
    ]))));
  }

  if (seg.notes?.length) {
    body.appendChild(section(t('insight.notes.title'), seg.notes.map((note) => h('div.bubble-note', [
      icon(note.type === 'warning' ? 'alert' : 'sparkles'),
      h('div', [h('span.strong', `${t(`insight.notes.type.${note.type}`)} · `), h('span', { dir: 'auto' }, note.text)]),
    ]))));
  }

  const seconds = (ms) => fmt.unit((ms || 0) / 1000, 'second', { maximumFractionDigits: 1 });
  const foot = [];
  if (seg.target.engine) foot.push(t('insight.detail.engine', { engine: seg.target.engine }));
  if (seg.ms?.total) foot.push(t('insight.detail.latency', { stt: seconds(seg.ms.stt), mt: seconds(seg.ms.mt), total: seconds(seg.ms.total) }));
  if (foot.length) body.appendChild(h('p.small.faint', foot.join(' · ')));

  app.openSheet({ title: t('insight.detail.title'), body });
}
