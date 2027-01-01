#!/usr/bin/env node
// Zero-dependency static server for development and tests.
//   node scripts/serve.mjs [--port 8000] [--root web] [--quiet]
// Serves ES modules, JSON, WASM and worklets with correct MIME types, no caching, and 404s for missing files.
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.wasm': 'application/wasm', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.map': 'application/json',
  '.vtt': 'text/vtt; charset=utf-8', '.srt': 'text/plain; charset=utf-8',
};

/**
 * @param {{port?: number, root?: string, quiet?: boolean, host?: string}} [opts]
 * @returns {Promise<{server: import('node:http').Server, port: number, url: string, close: () => Promise<void>}>}
 */
export async function serve(opts = {}) {
  const root = resolve(opts.root || 'web');
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      let path = normalize(decodeURIComponent(url.pathname));
      if (path.endsWith(sep) || path === '/') path = join(path, 'index.html');
      const file = join(root, path);
      if (!file.startsWith(root)) { res.writeHead(403).end('forbidden'); return; }
      let info = await stat(file).catch(() => null);
      let target = file;
      if (info?.isDirectory()) { target = join(file, 'index.html'); info = await stat(target).catch(() => null); }
      if (!info) { res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found'); return; }
      const body = await readFile(target);
      res.writeHead(200, {
        'Content-Type': MIME[extname(target).toLowerCase()] || 'application/octet-stream',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
        'Service-Worker-Allowed': '/',
      });
      res.end(req.method === 'HEAD' ? undefined : body);
      if (!opts.quiet) console.log(`${req.method} ${url.pathname} 200`);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain' }).end(String(err?.message || err));
    }
  });
  await new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(opts.port ?? 8000, opts.host || '127.0.0.1', () => done(undefined));
  });
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  return {
    server,
    port,
    url: `http://localhost:${port}`,
    close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(() => done(undefined)); }),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const arg = (name, fallback) => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 ? args[index + 1] : fallback;
  };
  const { url } = await serve({
    port: Number(arg('port', process.env.PORT || 8000)),
    root: arg('root', 'web'),
    host: arg('host', '127.0.0.1'),
    quiet: args.includes('--quiet'),
  });
  console.log(`l10n dev server: ${url}  (root: ${resolve(arg('root', 'web'))})`);
}
