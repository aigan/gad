// The browser smoke: serves the repository with the nexus CSP
// (serve.mjs) and loads smoke/ in headless Chrome, which runs gad/engine.mjs
// in the page and in a module worker. Exits non-zero unless both pass.
//
//   node scripts/smoke.mjs        $CHROME names the browser (default: google-chrome)
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serve } from './serve.mjs';

const chrome = process.env.CHROME || 'google-chrome';
const server = await serve(0);
const url = `http://127.0.0.1:${server.address().port}/smoke/`;
// Chrome puts a Unix socket in $TMPDIR, and a socket path over 107 bytes is
// fatal, so a long $TMPDIR (a sandbox's) is replaced by /tmp for it.
const tmp = os.tmpdir().length > 60 && fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
const profile = fs.mkdtempSync(path.join(tmp, 'gux-smoke-'));
let dom = '';
try {
  // Asynchronous: a blocking call would stall this process's server too.
  dom = await new Promise((resolve, reject) => {
    execFile(chrome, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      `--user-data-dir=${profile}`, '--virtual-time-budget=10000', '--dump-dom', url,
    ], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, TMPDIR: tmp } }, (err, stdout, stderr) => (err ? reject(new Error(`${chrome}: ${err.message}\n${stderr}`)) : resolve(stdout)));
  });
} finally {
  server.close();
  fs.rmSync(profile, { recursive: true, force: true });
}

const state = /<body[^>]*\bdata-smoke="([^"]*)"/.exec(dom)?.[1] ?? 'missing';
const result = /<pre id="result">([\s\S]*?)<\/pre>/.exec(dom)?.[1]?.replaceAll('&quot;', '"') ?? '';
console.log(`smoke ${url}: ${state}`);
if (result) console.log(result);
process.exitCode = state === 'pass' ? 0 : 1;
