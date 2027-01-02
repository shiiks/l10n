#!/usr/bin/env node
/**
 * End-to-end runner: every test/e2e/*.spec.mjs is a plain Node script (Playwright + local mocks, no internet)
 * that exits 0 on success. This runs them one after another and prints a summary.
 *
 *   node test/e2e/run.mjs [filter …]        e.g. node test/e2e/run.mjs view- rooms
 *   E2E_TIMEOUT_MS=180000 node test/e2e/run.mjs
 */
import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const filters = process.argv.slice(2);
const timeoutMs = Number(process.env.E2E_TIMEOUT_MS || 180_000);

const specs = (await readdir(here))
  .filter((name) => name.endsWith('.spec.mjs'))
  .filter((name) => !filters.length || filters.some((filter) => name.includes(filter)))
  .sort();

if (!specs.length) {
  console.log('no end-to-end specs matched');
  process.exit(filters.length ? 1 : 0);
}

/** @param {string} name */
function run(name) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [path.join(here, name)], { cwd: path.join(here, '..', '..'), stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    const timer = setTimeout(() => { output += `\n[runner] timed out after ${timeoutMs} ms\n`; child.kill('SIGKILL'); }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ name, ok: code === 0, code, ms: Date.now() - started, output });
    });
  });
}

const results = [];
for (const name of specs) {
  process.stdout.write(`▶ ${name} … `);
  const result = await run(name);
  results.push(result);
  console.log(`${result.ok ? 'ok' : 'FAILED'} (${(result.ms / 1000).toFixed(1)} s)`);
  if (!result.ok || process.env.E2E_VERBOSE) console.log(result.output.split('\n').map((line) => `    ${line}`).join('\n'));
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} end-to-end specs passed${failed.length ? ` — failed: ${failed.map((result) => result.name).join(', ')}` : ''}`);
process.exit(failed.length ? 1 : 0);
