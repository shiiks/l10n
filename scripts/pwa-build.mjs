#!/usr/bin/env node
/**
 * Build the installable shell (no bundling — it only describes the files that are already there):
 *   web/manifest.webmanifest   app identity, localized per shipped UI language (name_localized, description_localized, shortcuts)
 *   web/sw-manifest.js         the precache list + content version imported by web/sw.js
 *
 *   node scripts/pwa-build.mjs [--root web] [--check]     --check exits 1 when the generated files are stale
 */
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Files never shipped in the offline shell. */
const EXCLUDE = [/^dev\//, /^shots\//, /^sw\.js$/, /^sw-manifest\.js$/, /\.map$/, /(^|\/)\./, /(^|\/)README\.md$/i];
/** Above this size a file is fetched (and then kept) on first use instead of being downloaded at install. */
const PRECACHE_MAX_BYTES = 1_500_000;
const RTL = new Set(['ar', 'fa', 'he', 'ur', 'ps', 'sd', 'ug', 'yi', 'dv', 'ckb', 'ks']);

async function walk(dir, base = dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walk(full, base));
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out.sort();
}

const readJson = async (file, fallback) => {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return fallback; }
};

/** A manifest language-map value: plain string, or { value, dir } for right-to-left languages. */
const localized = (tag, value) => (RTL.has(tag.split('-')[0]) ? { value, dir: 'rtl' } : value);

/**
 * @param {{root?: string}} [opts]
 * @returns {Promise<{manifest: string, swManifest: string, version: string, files: string[]}>}
 */
export async function build(opts = {}) {
  const root = path.resolve(opts.root || path.join(here, '..', 'web'));
  const localesDir = path.join(root, 'locales');
  const en = await readJson(path.join(localesDir, 'en.json'), {});
  const index = await readJson(path.join(localesDir, 'index.json'), [{ tag: 'en' }]);

  const nameByTag = {};
  const descriptionByTag = {};
  const shortcutNames = { converse: {}, listen: {}, text: {}, rooms: {} };
  for (const { tag } of index) {
    if (tag === 'en') continue;
    const messages = await readJson(path.join(localesDir, `${tag}.json`), null);
    if (!messages) continue;
    if (messages['pwa.name']) nameByTag[tag] = localized(tag, messages['pwa.name']);
    if (messages['pwa.description']) descriptionByTag[tag] = localized(tag, messages['pwa.description']);
    for (const id of Object.keys(shortcutNames)) {
      if (messages[`nav.${id}`]) shortcutNames[id][tag] = localized(tag, messages[`nav.${id}`]);
    }
  }
  const shortcut = (id) => ({
    name: en[`nav.${id}`] || id,
    ...(Object.keys(shortcutNames[id]).length ? { name_localized: shortcutNames[id] } : {}),
    url: `./#/${id}`,
    icons: [{ src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' }],
  });

  const manifest = {
    id: './',
    name: en['pwa.name'] || 'l10n — live interpreter',
    short_name: 'l10n',
    ...(Object.keys(nameByTag).length ? { name_localized: nameByTag } : {}),
    description: en['pwa.description'] || '',
    ...(Object.keys(descriptionByTag).length ? { description_localized: descriptionByTag } : {}),
    lang: 'en',
    dir: 'auto',
    start_url: './',
    scope: './',
    display: 'standalone',
    orientation: 'any',
    background_color: '#f4f5fa',
    theme_color: '#4f46e5',
    categories: ['productivity', 'utilities', 'education', 'travel'],
    icons: [
      { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: 'icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      { src: 'favicon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
    ],
    shortcuts: ['converse', 'listen', 'text', 'rooms'].map(shortcut),
    launch_handler: { client_mode: ['focus-existing', 'auto'] },
    // Share text or a recording to l10n from any app; sw.js stores it and core/inbox.js hands it to the right screen.
    share_target: {
      action: './share',
      method: 'POST',
      enctype: 'multipart/form-data',
      params: {
        title: 'title', text: 'text', url: 'url',
        files: [{ name: 'media', accept: ['audio/*', 'video/*', 'text/plain', '.srt', '.vtt', '.txt'] }],
      },
    },
    // Desktop: "Open with l10n" for recordings.
    file_handlers: [{
      action: './',
      accept: { 'audio/*': ['.mp3', '.wav', '.m4a', '.ogg', '.opus', '.flac'], 'video/*': ['.mp4', '.webm', '.mov'] },
    }],
    prefer_related_applications: false,
  };
  const screenshots = [];
  for (const shot of [
    { src: 'shots/converse-narrow.png', sizes: '780x1688', form_factor: 'narrow' },
    { src: 'shots/listen-narrow.png', sizes: '780x1688', form_factor: 'narrow' },
    { src: 'shots/converse-wide.png', sizes: '1280x800', form_factor: 'wide' },
  ]) {
    try { await stat(path.join(root, shot.src)); screenshots.push({ ...shot, type: 'image/png' }); } catch { /* not generated yet */ }
  }
  if (screenshots.length) manifest.screenshots = screenshots;
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;

  // ---- precache list + version ------------------------------------------------------------------
  const hash = createHash('sha256');
  const files = ['./'];
  for (const file of await walk(root)) {
    if (file === 'manifest.webmanifest' || EXCLUDE.some((rule) => rule.test(file))) continue;
    const full = path.join(root, file);
    const { size } = await stat(full);
    if (size > PRECACHE_MAX_BYTES) continue;
    hash.update(file).update('\0').update(await readFile(full)).update('\0');
    files.push(file);
  }
  files.push('manifest.webmanifest');
  hash.update('manifest.webmanifest').update('\0').update(manifestText);
  hash.update(await readFile(path.join(root, 'sw.js')).catch(() => ''));
  const version = hash.digest('hex').slice(0, 16);
  const swManifest = `// Generated by scripts/pwa-build.mjs — do not edit. Imported by sw.js; any change here ships a new offline version.\nself.__L10N_PRECACHE = ${JSON.stringify({ version, files }, null, 1)};\n`;

  return { manifest: manifestText, swManifest, version, files, root };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const rootArg = args.includes('--root') ? args[args.indexOf('--root') + 1] : undefined;
  const result = await build({ root: rootArg });
  const targets = [
    [path.join(result.root, 'manifest.webmanifest'), result.manifest],
    [path.join(result.root, 'sw-manifest.js'), result.swManifest],
  ];
  if (args.includes('--check')) {
    let stale = false;
    for (const [file, text] of targets) {
      const current = await readFile(file, 'utf8').catch(() => null);
      if (current !== text) { stale = true; console.error(`stale: ${path.relative(process.cwd(), file)} — run: npm run build`); }
    }
    process.exit(stale ? 1 : 0);
  }
  for (const [file, text] of targets) await writeFile(file, text);
  console.log(`pwa: ${result.files.length} shell files, version ${result.version}`);
}
