/**
 * Settings › Smart features: everything l10n adds on top of plain translation. Each feature is one switch, one
 * sentence, and a small example drawn with the same components the conversation uses.
 */
import { h, mount } from '../../../core/dom.js';
import { t, fmt } from '../../../core/i18n.js';
import { store } from '../../../core/store.js';
import { icon } from '../../icons.js';
import { adaptationChip, verifyChip } from '../../components/segment.js';
import { group, switchRow, choiceRow, statusChip } from './rows.js';

/** A labelled example under a feature. @param {any} children */
const example = (children) => h('div.settings-example', [h('span.settings-example-label', t('settings.features.example')), h('div.settings-example-body', children)]);

/** @param {string} href @param {string} text */
const inlineLink = (href, text) => h('a.settings-link', { href }, [h('span', text), icon('chevron-right', { class: 'icon-sm flip-rtl' })]);

export default {
  /** @param {HTMLElement} host @param {{app: typeof import('../../../app.js').app, scope: import('../../../core/dom.js').Scope, rerender: () => void}} sctx */
  async render(host, sctx) {
    const { app, scope } = sctx;
    const prefs = app.prefs();
    const metric = prefs.measurement === 'metric';

    // What the person would see in a conversation, for their own conventions.
    const adaptExample = adaptationChip(/** @type {any} */ ({
      kind: 'length', status: 'converted', approx: true, start: 0, end: 0, value: 5, unit: 'mile',
      source: metric ? '5 miles' : '8 km',
      out: { value: 8, unit: 'kilometer', text: metric ? fmt.unit(8, 'kilometer') : fmt.unit(5, 'mile') },
    }));

    const localize = group({ title: t('settings.features.localize.group'), hint: t('settings.features.localize.groupHint') }, [
      h('div.list', [
        switchRow({
          title: t('settings.features.adapt.title'), hint: t('settings.features.adapt.hint'), path: 'features.adapt', icon: 'ruler',
          extra: [example([h('span', { lang: 'en', dir: 'auto' }, adaptExample)]), inlineLink('#/settings/general', t('settings.features.adapt.link'))],
        }),
      ]),
      choiceRow({
        title: t('settings.features.romanize.title'), hint: t('settings.features.romanize.hint'), path: 'features.romanize',
        options: [
          { value: 'auto', label: t('common.auto'), hint: t('settings.features.romanize.autoHint') },
          { value: 'on', label: t('common.always'), hint: t('settings.features.romanize.onHint') },
          { value: 'off', label: t('common.never'), hint: t('settings.features.romanize.offHint') },
        ],
      }),
      example([
        h('div.settings-roman', [
          h('div.settings-roman-text', { lang: 'hi', dir: 'auto' }, 'नमस्ते, आप कैसे हैं?'),
          h('div.bubble-roman', { lang: 'hi-Latn', dir: 'ltr' }, 'namaste, aap kaise hain?'),
        ]),
      ]),
    ]);

    const terms = group({ title: t('settings.features.terms.group'), hint: t('settings.features.terms.groupHint') }, [
      h('div.list', [
        switchRow({
          title: t('settings.features.glossary.title'), hint: t('settings.features.glossary.hint'), path: 'features.glossary', icon: 'book',
          extra: [example([statusChip('info', 'tag', t('insight.terms.ok', { count: 1 }))]), inlineLink('#/library/glossary', t('settings.features.glossary.link'))],
        }),
        switchRow({
          title: t('settings.features.tm.title'), hint: t('settings.features.tm.hint'), path: 'features.tm', icon: 'database',
          extra: [example([statusChip('info', 'zap', t('insight.tm.exact'))]), inlineLink('#/library/memory', t('settings.features.tm.link'))],
        }),
      ]),
    ]);

    // ---- trust: meaning check, notes, tone -----------------------------------------------------
    const notesExtra = h('div');
    const renderNotes = () => {
      const hasKey = Boolean(store.get('keys.gemini') || store.get('keys.anthropic'));
      const blocked = Boolean(store.get('privacy.localOnly'));
      mount(notesExtra, [
        example([h('div.bubble-note', [icon('sparkles'), h('div', [h('span.strong', t('insight.notes.type.idiom')), ' · ', t('settings.features.notes.sample')])])]),
        blocked
          ? h('div.banner.banner-warn.settings-needs', { dataset: { needs: 'cloud' } }, [icon('lock'), h('div.grow', t('settings.features.notes.locked')), inlineLink('#/settings/engines', t('settings.features.notes.lockLink'))])
          : hasKey ? null
            : h('div.banner.banner-warn.settings-needs', { dataset: { needs: 'key' } }, [icon('key'), h('div.grow', t('settings.features.notes.needsKey')), inlineLink('#/settings/engines?focus=keys.gemini', t('settings.features.notes.addKey'))]),
      ]);
    };
    renderNotes();
    scope.add(store.subscribe('keys', renderNotes));
    scope.add(store.subscribe('privacy.localOnly', renderNotes));

    const trust = group({ title: t('settings.features.trust.group'), hint: t('settings.features.trust.groupHint') }, [
      h('div.list', [
        switchRow({
          title: t('settings.features.verify.title'), hint: t('settings.features.verify.hint'), path: 'features.verify', icon: 'shield',
          extra: [
            example([verifyChip(/** @type {any} */ ({ verify: { level: 'ok' } })), verifyChip(/** @type {any} */ ({ verify: { level: 'check' } }))]),
            h('p.settings-cost', [icon('info', { class: 'icon-sm' }), h('span', t('settings.features.verify.cost'))]),
          ],
        }),
        switchRow({
          title: t('settings.features.notes.title'), hint: t('settings.features.notes.hint'), path: 'features.notes', icon: 'sparkles',
          extra: notesExtra,
        }),
      ]),
      choiceRow({
        title: t('settings.features.formality.title'), hint: t('settings.features.formality.hint'), path: 'features.formality',
        options: [
          { value: 'auto', label: t('common.auto'), hint: t('settings.features.formality.autoHint') },
          { value: 'formal', label: t('settings.features.formality.formal'), hint: t('settings.features.formality.formalHint') },
          { value: 'casual', label: t('settings.features.formality.casual'), hint: t('settings.features.formality.casualHint') },
        ],
      }),
    ]);

    mount(host, [localize, terms, trust]);
  },
};
