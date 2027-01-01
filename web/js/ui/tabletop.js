/**
 * Table mode: the phone lies between two people. The far half is rotated so the person opposite reads it
 * the right way up; each half shows the whole conversation in that person's language.
 */
import { h, mount } from '../core/dom.js';
import { t, i18n } from '../core/i18n.js';
import { store } from '../core/store.js';
import { icon } from './icons.js';
import { statusText } from './components/controls.js';

/**
 * @param {typeof import('../app.js').app} app
 * @param {{langs: () => {a: string, b: string}, segments: Map<string, import('../types.js').Segment>, turn: () => string,
 *          isDemo: () => boolean, getState: () => import('../types.js').SessionState,
 *          mics: {main: any, a: any, b: any}, onClose: () => void}} opts
 */
export function openTabletop(app, opts) {
  const far = h('div.tablepane-lines');
  const near = h('div.tablepane-lines');
  const farMic = h('div.tablepane-mic');
  const nearMic = h('div.tablepane-mic');
  const status = h('div.tablebar-status', { role: 'status' });
  const centre = h('div.tablebar-mic');

  const el = h('div.tabletop', { role: 'dialog', 'aria-label': t('converse.options.table') }, [
    h('section.tablepane.far.side-b', [far, farMic]),
    h('div.tablebar', [
      h('button.btn.btn-ghost.btn-icon.btn-sm', { type: 'button', 'aria-label': t('converse.table.exit'), onclick: close }, [icon('x')]),
      status,
      centre,
    ]),
    h('section.tablepane.near.side-a', [near, nearMic]),
  ]);

  /** Lines for one reader: everything in their language, newest last. */
  function lines(side) {
    const lang = opts.langs()[side];
    return [...opts.segments.values()].slice(-5).map((seg) => {
      const mine = seg.side === side;
      const text = mine ? seg.source.text : seg.target.text;
      if (!text) return null;
      return h(`p.say.tableline.${mine ? 'mine' : 'theirs'}`, { lang, dir: 'auto', class: { interim: mine ? !seg.source.final : !seg.target.final } }, text);
    });
  }

  function sync() {
    mount(far, lines('b'));
    mount(near, lines('a'));
    const state = opts.getState();
    const manual = opts.turn() === 'manual' && !opts.isDemo();
    const active = state.phase !== 'idle' && state.phase !== 'error';
    status.textContent = statusText(manual && !active ? { phase: 'idle', detail: 'manual' } : state, { ...opts.langs(), kind: 'converse' });
    if (manual) {
      if (opts.mics.b.el.parentElement !== farMic) farMic.appendChild(opts.mics.b.el);
      if (opts.mics.a.el.parentElement !== nearMic) nearMic.appendChild(opts.mics.a.el);
    } else if (opts.mics.main.el.parentElement !== centre) {
      centre.appendChild(opts.mics.main.el);
    }
  }

  function onKey(event) { if (event.key === 'Escape') close(); }

  function close() {
    removeEventListener('keydown', onKey);
    el.remove();
    store.set('converse.table', false);
    opts.onClose();
  }

  addEventListener('keydown', onKey);
  document.body.appendChild(el);
  sync();
  return { sync, close };
}
