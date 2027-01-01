#!/usr/bin/env node
/**
 * Rasterise the app icons from the vector mark (run when the logo changes; the PNGs are committed).
 *   node scripts/make-icons.mjs
 * Needs the dev dependency "playwright" (Chromium) — it is the only rasteriser in the toolchain.
 */
import { chromium } from 'playwright';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'web', 'icons');

/** The mark: two speech bubbles — indigo ("me") and saffron ("them") — and the violet where they overlap. */
const MARK = `
<defs><clipPath id="c"><path d="M12 5h15a8 8 0 0 1 8 8v8a8 8 0 0 1-8 8H15l-7 6v-8.2A8 8 0 0 1 4 21v-8a8 8 0 0 1 8-8Z"/></clipPath></defs>
<path d="M12 5h15a8 8 0 0 1 8 8v8a8 8 0 0 1-8 8H15l-7 6v-8.2A8 8 0 0 1 4 21v-8a8 8 0 0 1 8-8Z" fill="#4f46e5"/>
<path d="M36 17H21a8 8 0 0 0-8 8v8a8 8 0 0 0 8 8h12l7 6v-8.2a8 8 0 0 0 4-6.8v-8a8 8 0 0 0-8-8Z" fill="#f97316"/>
<path d="M36 17H21a8 8 0 0 0-8 8v8a8 8 0 0 0 8 8h12l7 6v-8.2a8 8 0 0 0 4-6.8v-8a8 8 0 0 0-8-8Z" fill="#9333ea" clip-path="url(#c)"/>`;

/**
 * @param {{size: number, scale: number, radius: number}} o  scale: share of the canvas the mark occupies; radius: corner radius share (0 = full bleed)
 */
const tile = ({ size, scale, radius }) => {
  const mark = size * scale;
  const offset = (size - mark) / 2;
  // The mark's artwork sits in x 4..44, y 5..47 of its 48-unit box: nudge it so it is optically centred.
  const nudgeY = -mark * (1 / 48);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#ece9ff"/></linearGradient>
  </defs>
  <rect width="${size}" height="${size}" rx="${size * radius}" fill="url(#bg)"/>
  <svg x="${offset}" y="${offset + nudgeY}" width="${mark}" height="${mark}" viewBox="0 0 48 48">${MARK}</svg>
</svg>`;
};

const FILES = [
  { name: 'icon-192.png', size: 192, scale: 0.68, radius: 0.22 },
  { name: 'icon-512.png', size: 512, scale: 0.68, radius: 0.22 },
  { name: 'maskable-512.png', size: 512, scale: 0.52, radius: 0 },   // safe zone: the central 80 % circle
  { name: 'icon-180.png', size: 180, scale: 0.64, radius: 0 },       // apple-touch-icon (iOS rounds it)
];

await mkdir(out, { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage();
for (const file of FILES) {
  await page.setViewportSize({ width: file.size, height: file.size });
  await page.setContent(`<!doctype html><style>html,body{margin:0;background:transparent}svg{display:block}</style>${tile(file)}`);
  await page.screenshot({ path: path.join(out, file.name), omitBackground: true, clip: { x: 0, y: 0, width: file.size, height: file.size } });
  console.log('wrote', path.join('web/icons', file.name));
}
await browser.close();

await writeFile(path.join(root, 'web', 'favicon.svg'), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">${MARK}\n</svg>\n`);
console.log('wrote web/favicon.svg');
