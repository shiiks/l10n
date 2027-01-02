/** Session controls shared by the views: microphone button, language pair bar, status text. */
import { h, mount } from '../../core/dom.js';
import { t, i18n } from '../../core/i18n.js';
import { store } from '../../core/store.js';
import { icon } from '../icons.js';
import { langBadge } from '../langpicker.js';

/**
 * The hero microphone. Phase drives the animation; level (0..1) drives the halo.
 * @param {{label: string, side?: 'a'|'b', size?: 'sm'|'lg', onClick: () => void}} opts
 */
export function micButton(opts) {
  const el = h('button.mic', {
    type: 'button', 'aria-label': opts.label, 'aria-pressed': 'false', 'data-phase': 'idle',
    class: [opts.side && `side-${opts.side}`, opts.size && `mic-${opts.size}`],
    onclick: opts.onClick,
  }, [icon('mic')]);
  let smoothed = 0;
  let shownIcon = 'mic';
  return {
    el,
    /** @param {import('../../types.js').Phase} phase @param {boolean} active  whether this button's side is the live one */
    setPhase(phase, active = true) {
      const shown = active ? phase : 'idle';
      el.dataset.phase = shown;
      el.setAttribute('aria-pressed', String(shown !== 'idle' && shown !== 'error'));
      const wanted = shown === 'idle' || shown === 'error' ? 'mic' : 'stop';
      if (wanted !== shownIcon) { shownIcon = wanted; mount(el, [icon(wanted)]); }
      if (shown !== 'listening') { smoothed = 0; el.style.setProperty('--level', '0'); }
    },
    /** @param {number} rms  raw RMS from the capture meter (0..~0.3) */
    setLevel(rms) {
      const target = Math.min(1, Math.sqrt(Math.max(0, rms)) * 2.2);
      smoothed += (target - smoothed) * (target > smoothed ? 0.6 : 0.25);
      el.style.setProperty('--level', smoothed.toFixed(3));
    },
    /** @param {string} label */
    setLabel(label) { el.setAttribute('aria-label', label); },
  };
}

/**
 * Two language buttons with a swap between them, bound to the store.
 * @param {typeof import('../../app.js').app} app
 * @param {{pathA?: string, pathB?: string, roleA: string, roleB: string, allowAutoB?: boolean, swap?: boolean, reverse?: boolean, onChange?: () => void}} opts
 *   reverse: show side B first with an arrow between (one-way screens: "They speak → I want"); use with swap: false
 */
export function pairBar(app, opts) {
  const pathA = opts.pathA || 'langs.a';
  const pathB = opts.pathB || 'langs.b';
  const el = h('div.pairbar');

  const button = (side, path, role, allowAuto) => {
    const code = store.get(path);
    const lang = app.langs?.getLang(code);
    const autonym = code === 'auto' ? t('common.lang.auto') : lang?.autonym || i18n.langName(code);
    return h(`button.langbtn.side-${side}`, {
      type: 'button', 'aria-label': `${role}: ${i18n.langName(code)}`,
      onclick: async () => {
        const picked = await app.pickLanguage({ value: code, side, title: role, allowAuto });
        if (!picked || picked === code) return;
        // Choosing the other side's language swaps the pair instead of duplicating it.
        const otherPath = path === pathA ? pathB : pathA;
        if (picked === store.get(otherPath)) store.set(otherPath, code === 'auto' ? store.get(pathA) : code);
        store.set(path, picked);
        render();
        opts.onChange?.();
      },
    }, [
      h(`span.langdot${side === 'b' ? '.b' : ''}`, { 'aria-hidden': 'true' }, code === 'auto' ? [icon('sparkles', { class: 'icon-sm' })] : langBadge(code)),
      h('span.langbtn-text', [
        h('span.langbtn-role', role),
        h('span.langbtn-name', code === 'auto' ? {} : { lang: code }, autonym),
      ]),
      icon('chevron-down', { class: 'icon-sm' }),
    ]);
  };

  function render() {
    const first = opts.reverse ? button('b', pathB, opts.roleB, !!opts.allowAutoB) : button('a', pathA, opts.roleA, false);
    const last = opts.reverse ? button('a', pathA, opts.roleA, false) : button('b', pathB, opts.roleB, !!opts.allowAutoB);
    mount(el, [
      first,
      opts.swap === false ? (opts.reverse ? h('span.swapbtn.faint', { 'aria-hidden': 'true' }, [icon('arrow-right', { class: 'flip-rtl' })]) : null) : h('button.btn.btn-ghost.btn-icon.btn-round.swapbtn', {
        type: 'button', 'aria-label': t('lang.pick.swap'), title: t('lang.pick.swap'),
        disabled: store.get(pathB) === 'auto',
        onclick: () => {
          const a = store.get(pathA);
          store.set(pathA, store.get(pathB));
          store.set(pathB, a);
          render();
          opts.onChange?.();
        },
      }, [icon('swap')]),
      last,
    ]);
  }
  render();
  return { el, render };
}

/**
 * Localised status line for a session state.
 * @param {import('../../types.js').SessionState} state
 * @param {{a: string, b: string, kind: string}} ctx
 */
export function statusText(state, ctx) {
  switch (state.phase) {
    case 'idle': return t(state.detail === 'manual' ? 'status.tapSide' : 'status.idle');
    case 'connecting': return state.detail?.startsWith('model:') ? t('status.loadingModel', { percent: state.detail.slice(6) }) : t('status.connecting');
    case 'listening':
      if (state.detail === 'reconnecting') return t('status.reconnecting');
      if (ctx.kind === 'converse' && !state.side && ctx.b !== 'auto') return t('status.listeningPair', { a: i18n.langName(ctx.a), b: i18n.langName(ctx.b) });
      {
        const lang = state.side === 'a' ? ctx.a : state.side === 'b' ? ctx.b : '';
        if (lang && lang !== 'auto') return t('status.listeningIn', { language: i18n.langName(lang) });
      }
      return t('status.listening');
    case 'thinking': return t('status.thinking');
    case 'speaking': return t('status.speaking');
    case 'draining': return t('status.draining');
    case 'error': return state.detail || t('error.generic');
    default: return '';
  }
}
