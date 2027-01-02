/**
 * Interface languages made on this device (see l10n/autolocalize.js).
 *
 * The messages live in the database (`kv` store, key `locale:<tag>`); a short list is mirrored in settings
 * (`ui.deviceLocales`) so the app can offer them before the database is open. Nothing here touches the network.
 */
import { parseMessage, messageArgs } from './i18n.js';

/**
 * @typedef {Object} DeviceLocale
 * @property {string} tag                          BCP-47 tag of the interface language
 * @property {Record<string, string>} messages     key → ICU message in that language
 * @property {Record<string, string>} sourceOf     key → the English message each one was made from
 * @property {string[]} edited                     keys the user corrected by hand (never overwritten while their English is unchanged)
 * @property {string} engine                       translation engine id that made it
 * @property {string} where                        where that engine runs ('device', 'google', …)
 * @property {number} createdAt  @property {number} updatedAt   ms since the epoch
 * @property {boolean} [overlay]                    true when this holds only corrections to a locale that ships
 *                                                  with the app (`messages` then has just the corrected keys)
 */

/** @typedef {{get: (store: string, key: string) => Promise<any>, put: (store: string, value: any) => Promise<any>, delete: (store: string, key: string) => Promise<any>}} DbLike */
/** @typedef {{get: (path: string) => any, set: (path: string, value: any) => void}} StoreLike */

const keyOf = (tag) => `locale:${tag}`;

/** @param {DbLike} db @param {string} tag @returns {Promise<DeviceLocale|null>} */
export async function readDeviceLocale(db, tag) {
  const row = await db.get('kv', keyOf(tag));
  const value = row?.value;
  if (!value || typeof value !== 'object' || typeof value.messages !== 'object') return null;
  return { edited: [], sourceOf: {}, engine: '', where: '', createdAt: 0, updatedAt: 0, ...value, tag };
}

/**
 * The messages that are still right for the current English catalogue.
 * A message made from an English text that has since changed is left out (the app shows the new English instead)
 * and counted as stale; keys the catalogue no longer has are dropped.
 * @param {DeviceLocale} locale
 * @param {Record<string, string>} source   the current English catalogue
 * @returns {{messages: Record<string, string>, translated: number, stale: number, missing: number, total: number}}
 */
export function freshMessages(locale, source) {
  /** @type {Record<string, string>} */
  const messages = {};
  let translated = 0;
  let stale = 0;
  let missing = 0;
  const total = Object.keys(source).length;
  for (const [key, english] of Object.entries(source)) {
    const made = locale.messages[key];
    if (made === undefined || locale.sourceOf[key] === undefined) { missing += 1; continue; }
    if (locale.sourceOf[key] !== english) { stale += 1; continue; }
    messages[key] = made;
    translated += 1;
  }
  return { messages, translated, stale, missing, total };
}

/**
 * Save a locale and list it in settings.
 * @param {DbLike} db @param {StoreLike} store @param {DeviceLocale} locale
 * @param {Record<string, string>} source   the current English catalogue (for the counts shown in lists)
 */
export async function writeDeviceLocale(db, store, locale, source) {
  await db.put('kv', { key: keyOf(locale.tag), value: locale });
  const { translated, total } = freshMessages(locale, source);
  const entry = { tag: locale.tag, updatedAt: locale.updatedAt, translated, total, ...(locale.overlay ? { overlay: true } : {}) };
  const list = listDeviceLocales(store).filter((known) => known.tag !== locale.tag);
  store.set('ui.deviceLocales', [...list, entry]);
  return entry;
}

/** @param {DbLike} db @param {StoreLike} store @param {string} tag */
export async function deleteDeviceLocale(db, store, tag) {
  await db.delete('kv', keyOf(tag));
  store.set('ui.deviceLocales', listDeviceLocales(store).filter((known) => known.tag !== tag));
}

/** @param {StoreLike} store @returns {Array<{tag: string, updatedAt: number, translated: number, total: number, overlay?: boolean}>} */
export function listDeviceLocales(store) {
  const list = store.get('ui.deviceLocales');
  return Array.isArray(list) ? list.filter((entry) => entry && typeof entry.tag === 'string') : [];
}

/**
 * Check a hand-written correction against the English message it replaces: it must parse and use exactly the same
 * arguments, so the app can never be broken by an edit.
 * @param {string} english @param {string} edited
 * @returns {'empty'|'syntax'|'arguments'|null} the problem, or null when the edit is sound
 */
export function checkEdit(english, edited) {
  if (!String(edited ?? '').trim()) return 'empty';
  let mine;
  try { mine = parseMessage(edited); } catch { return 'syntax'; }
  const wanted = [...messageArgs(parseMessage(english))].sort().join('\u0000');
  return [...messageArgs(mine)].sort().join('\u0000') === wanted ? null : 'arguments';
}
