// Serves this repository's files the way the nexus serves its page: the
// nexus's Content-Security-Policy (tt-skills nexus/tt_nexus/nexus_http.py,
// `_send`), `nosniff`, and its MIME types. Only for the smoke page and local
// checks; it is not part of what a consumer copies.
//
//   node tools/serve.mjs [port] [address]   then open http://<address>:<port>/
//                                             (address 127.0.0.1 by default)
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
};

/** The nexus page's policy, for a server on `port`. */
export function nexusCsp(port) {
  return "default-src 'self'; style-src 'self' 'unsafe-inline'; "
    + `img-src 'self' data:; frame-src http://*.localhost:${port}; `
    + "form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
}

/**
 * Starts the server on `host`:`port` (0 picks a port); resolves to it once
 * listening. `handle(req, res)` sees each request first and returns true when
 * it answered it.
 */
export function serve(port = 0, { handle, host = '127.0.0.1' } = {}) {
  const server = http.createServer(async (req, res) => {
    if (handle && await handle(req, res)) return;
    const { port: own } = server.address();
    let rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (rel.endsWith('/')) rel += 'index.html';
    const file = path.join(ROOT, rel);
    const type = TYPES[path.extname(file)];
    const inside = file.startsWith(ROOT + path.sep);
    if (!inside || !type || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found\n');
      return;
    }
    res.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': nexusCsp(own),
    });
    res.end(fs.readFileSync(file));
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const host = process.argv[3] ?? '127.0.0.1';
  const server = await serve(Number(process.argv[2] ?? process.env.PORT ?? 8765), { host });
  console.log(`serving ${ROOT} at http://${host}:${server.address().port}/`);
}
