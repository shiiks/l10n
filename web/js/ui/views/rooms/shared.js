/** Rooms — pieces shared by the lobby, the host screen and the listener screen. */
import { h } from '../../../core/dom.js';
import { t, i18n } from '../../../core/i18n.js';
import { store } from '../../../core/store.js';
import { loadScript, vendorUrl, AppError } from '../../../core/util.js';
import { icon } from '../../icons.js';

/** @typedef {typeof import('../../../app.js').app} App */
/** @typedef {{protocol: typeof import('../../../rooms/protocol.js'), transports: typeof import('../../../rooms/transports.js')}} RoomsModules */

/** @type {Promise<RoomsModules>|null} */
let modules = null;

/**
 * The rooms protocol and its transports, loaded on first use so the lobby renders even if they cannot be fetched.
 * @returns {Promise<RoomsModules>}
 */
export function loadRooms() {
  if (!modules) {
    modules = Promise.all([import('../../../rooms/protocol.js'), import('../../../rooms/transports.js')])
      .then(([protocol, transports]) => ({ protocol, transports }))
      .catch((err) => {
        modules = null;
        throw new AppError('script-load', String(err?.message || err));
      });
  }
  return modules;
}

/** A room code as people type, paste or scan it → `XXXX-XXXX`, or null. Works before the protocol module has loaded. */
export async function readCode(input) {
  try {
    const { protocol } = await loadRooms();
    return protocol.parseRoomCode(String(input ?? ''));
  } catch {
    return null;
  }
}

/** The page address a share link is built on (no query, no hash): the listener opens straight into the room. */
export const shareBase = () => `${location.origin}${location.pathname}`;

/** A language's own name for itself. @param {App} app @param {string} code */
export function autonym(app, code) {
  const lang = app.langs?.getLang(code) || app.langs?.resolveLang?.(code);
  return lang?.autonym || i18n.langName(code);
}

/** A language name in its own script, marked up so fonts and direction are right. @param {App} app @param {string} code */
export function langName(app, code, selector = 'span') {
  return h(selector, { lang: code, dir: 'auto' }, autonym(app, code));
}

/** Two languages are "the same" for a listener when nothing needs translating. @param {string} a @param {string} b */
export function sameLanguage(a, b) {
  return String(a || '').toLowerCase() === String(b || '').toLowerCase();
}

/**
 * The language a first-time listener most likely wants: the one the app itself is shown in when captions can be
 * made in it, otherwise the device owner's language.
 * @param {App} app @param {string} [wanted] an explicit wish (e.g. ?lang=hi on the invitation link)
 */
export function defaultListenerLang(app, wanted) {
  const known = (tag) => (tag ? app.langs?.getLang(tag)?.code || app.langs?.resolveLang?.(tag)?.code || '' : '');
  return known(wanted) || known(i18n.locale) || known(store.get('langs.a')) || 'en';
}

/** Localised sentence for a rooms error code (protocol and transport codes). @param {any} err */
export function roomErrorText(err) {
  const code = String(err?.code || '');
  const key = {
    'peer-unavailable': 'rooms.error.notFound',
    'bad-code': 'rooms.error.badCode',
    'unavailable-id': 'rooms.error.taken',
    network: 'rooms.error.network',
    timeout: 'rooms.error.timeout',
    'browser-incompatible': 'rooms.error.unsupported',
    version: 'rooms.error.version',
    full: 'rooms.error.full',
    'script-load': 'rooms.error.load',
    box: 'rooms.error.box',
  }[code];
  return t(key || 'rooms.error.generic');
}

/**
 * The transport for a real (non-demo) room.
 * @param {App} app @param {RoomsModules} mods
 * @param {{via: 'peer'|'hub', boxUrl?: string, lang?: string}} opts
 */
export function makeTransport(app, mods, opts) {
  if (opts.via === 'hub') {
    return new mods.transports.HubTransport({ url: opts.boxUrl || store.get('engines.boxUrl') || location.origin, lang: opts.lang });
  }
  // ?peer=host:port points the app at a self-hosted PeerServer (used by tests and by people who run their own).
  const own = app.query.get('peer');
  if (own) {
    const [host, port] = own.split(':');
    return new mods.transports.PeerTransport({ host, port: Number(port) || 9000, path: app.query.get('peerPath') || '/', secure: location.protocol === 'https:' && host !== 'localhost' && host !== '127.0.0.1' });
  }
  return new mods.transports.PeerTransport();
}

/**
 * A QR code as an SVG element: dark modules on a white plate with the 4-module quiet zone, whatever the theme,
 * so that every phone camera reads it.
 * @param {string} text
 * @returns {Promise<SVGElement|null>} null when the generator could not be loaded
 */
export async function qrSvg(text) {
  try {
    await loadScript(vendorUrl('qrcode.js'));
    const make = /** @type {any} */ (globalThis).qrcode;
    const qr = make(0, 'M');
    qr.addData(text);
    qr.make();
    const count = qr.getModuleCount();
    const quiet = 4;
    const size = count + quiet * 2;
    let path = '';
    for (let row = 0; row < count; row += 1) {
      let run = 0;
      for (let col = 0; col <= count; col += 1) {
        const dark = col < count && qr.isDark(row, col);
        if (dark) { run += 1; continue; }
        if (run) path += `M${col - run + quiet} ${row + quiet}h${run}v1h-${run}z`;
        run = 0;
      }
    }
    // A QR code is an image: its two colours are fixed by what cameras can read, not by the theme.
    return /** @type {any} */ (h('svg', { viewBox: `0 0 ${size} ${size}`, role: 'img', 'aria-label': t('rooms.invite.qrLabel'), 'shape-rendering': 'crispEdges' }, [
      h('rect', { width: size, height: size, fill: '#fff' }),
      h('path', { d: path, fill: '#000' }),
    ]));
  } catch (err) {
    console.warn('[rooms] QR code unavailable', err);
    return null;
  }
}

/** The room code in large mono type, always left-to-right. @param {string} code @param {string} [selector] */
export function codeMark(code, selector = 'span.code.rooms-code') {
  return h(selector, { dir: 'ltr', translate: 'no', 'aria-label': t('rooms.code.spoken', { code: Array.from(code.replace(/-/g, '')).join(' ') }) }, code);
}

/** Cut text to at most `max` user-perceived characters. @param {string} text @param {number} max */
export function clip(text, max) {
  const value = String(text ?? '');
  if (value.length <= max) return value;
  const Segmenter = /** @type {any} */ (Intl).Segmenter;
  const parts = Segmenter ? Array.from(new Segmenter(undefined, { granularity: 'grapheme' }).segment(value), (part) => /** @type {any} */ (part).segment) : Array.from(value);
  return parts.length <= max ? value : `${parts.slice(0, max).join('')}…`;
}

/** A banner with a message and optional actions. @param {'bad'|'warn'|'info'|'ok'} tone @param {string} message @param {any} [actions] */
export function banner(tone, message, actions) {
  const iconName = tone === 'bad' || tone === 'warn' ? 'alert' : tone === 'ok' ? 'check-circle' : 'info';
  return h(`div.banner${tone === 'info' ? '' : `.banner-${tone}`}.rooms-banner`, { role: tone === 'bad' ? 'alert' : 'status' }, [
    icon(iconName),
    h('div.rooms-banner-main', [h('div', message), actions ? h('div.cluster.rooms-banner-actions', actions) : null]),
  ]);
}

/**
 * Keep something alive across the shell's re-mount of the same view (the interface language changed) but not
 * across a real departure: `hold()` in the view's cleanup, `claim()` when a view mounts again.
 * @param {() => void} destroy
 */
export function lifeline(destroy) {
  let timer = null;
  return {
    hold() { clearTimeout(timer); timer = setTimeout(() => { timer = null; destroy(); }, 700); },
    claim() { clearTimeout(timer); timer = null; },
  };
}
