// The guide's check: every page for people (index.html and guide/**/*.html) links only to
// files that exist, and every demo on it works in a real browser under the nexus CSP.
//
//   node tools/smoke-guide.mjs [page …]   $CHROME names the browser (default: google-chrome)
//
// 1. Links: each href and src of a page that stays in the repository names an existing file,
//    and each fragment an id on its page. Needs no browser.
// 2. Demos: each page is opened with `?check` in headless Chrome, where guide/lib/page.mjs
//    runs the check of every <gad-demo> and posts the outcome here. A page passes when each
//    check does and no draw reported an error. A page that loads guide/lib/page.mjs and
//    posts nothing within the deadline fails.
// 3. Nothing unlisted: every page under guide/ is in the reading order of guide/lib/toc.mjs,
//    so the previous and next links reach it, and every demo module under examples/guide,
//    examples/features, examples/overview and examples/quickstart is named by some page or
//    imported by a demo that is. Checked when no page is named on the command line.
// Exits non-zero unless all pass for every page.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from './serve.mjs';
import { PAGES } from '../guide/lib/toc.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEADLINE_MS = 90_000;
const AT_ONCE = 4;

/** The repository's pages for people, as paths from its root. */
function pages() {
  const under = (dir) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
    (e.isDirectory() ? under(`${dir}/${e.name}`) : e.name.endsWith('.html') ? [`${dir}/${e.name}`] : []));
  return ['index.html', ...under('guide')].sort();
}

/** The links of `page` that name no file, or no id on the page they name. */
function brokenLinks(page) {
  const html = fs.readFileSync(path.join(ROOT, page), 'utf8');
  const ids = (file) => new Set([...fs.readFileSync(file, 'utf8').matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const broken = [];
  for (const [, , target] of html.matchAll(/\b(href|src)="([^"]+)"/g)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue; // another site
    const [rel, fragment] = target.split('#');
    const url = new URL(rel || path.basename(page), `http://x/${page}`);
    let file = path.join(ROOT, decodeURIComponent(url.pathname));
    if (url.pathname.endsWith('/')) file = path.join(file, 'index.html');
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) broken.push(`${target}: no such file`);
    else if (fragment && file.endsWith('.html') && !ids(file).has(fragment)) broken.push(`${target}: no such id`);
  }
  return broken;
}

/** Pages under guide/ the reading order leaves out, and demo modules no page reaches. */
function unlisted() {
  const walked = new Set(PAGES.map((page) => `guide/${page.file}`));
  const out = pages().filter((page) => page.startsWith('guide/') && !walked.has(page)).map((page) => `${page}: not in the reading order of guide/lib/toc.mjs`);
  const text = [...pages(), ...modules('examples')].map((file) => fs.readFileSync(path.join(ROOT, file), 'utf8')).join('\n');
  for (const dir of ['examples/guide', 'examples/features', 'examples/overview', 'examples/quickstart']) {
    if (!fs.existsSync(path.join(ROOT, dir))) continue;
    for (const file of modules(dir)) if (!text.includes(path.basename(file))) out.push(`${file}: no page shows it and no demo imports it`);
  }
  return out;
}

/** The .mjs files under `dir`, as paths from the repository root. */
function modules(dir) {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
    (e.isDirectory() ? modules(`${dir}/${e.name}`) : e.name.endsWith('.mjs') ? [`${dir}/${e.name}`] : []));
}

const chrome = process.env.CHROME || 'google-chrome';
// Chrome puts a Unix socket in $TMPDIR, and a socket path over 107 bytes is fatal.
const tmp = os.tmpdir().length > 60 && fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
const env = { ...process.env, TMPDIR: tmp };
delete env.BASH_ENV;

/** Opens `url` in a headless Chrome of its own and resolves to what `posted` does, or to a failure at the deadline. */
async function inChrome(url, posted) {
  const profile = fs.mkdtempSync(path.join(tmp, 'gad-guide-'));
  const exited = Promise.withResolvers();
  const child = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--password-store=basic', `--user-data-dir=${profile}`, url], { env, stdio: 'ignore' });
  child.once('error', (error) => exited.resolve({ pass: false, error: `${chrome}: ${error.message}` }));
  child.once('exit', (code, signal) => exited.resolve({ pass: false, error: `${chrome} exited before the page reported (${signal ?? code})` }));
  let timer;
  const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve({ pass: false, error: `no result in ${DEADLINE_MS / 1000} s` }), DEADLINE_MS); });
  try {
    return await Promise.race([posted, deadline, exited.promise]);
  } finally {
    clearTimeout(timer);
    child.kill();
    const force = setTimeout(() => child.kill('SIGKILL'), 1000);
    await exited.promise;
    clearTimeout(force);
    await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const wanted = process.argv.slice(2);
const all = pages().filter((page) => !wanted.length || wanted.includes(page));
const waiting = new Map(); // page path as served → its resolver
const server = await serve(0, { handle: async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname !== '/smoke-ctl/result') return false;
  let body = '';
  for await (const chunk of req) body += chunk;
  res.end();
  waiting.get(url.searchParams.get('page'))?.resolve(JSON.parse(body));
  return true;
} });
const origin = `http://127.0.0.1:${server.address().port}`;

let failed = 0;
const fail = (page, what) => { failed += 1; console.log(`FAIL ${page}\n${what.replace(/^/gm, '  ')}`); };
if (!wanted.length) for (const what of unlisted()) fail(what.split(':')[0], what);
try {
  const queue = [...all];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let page = queue.shift(); page; page = queue.shift()) {
      const broken = brokenLinks(page);
      if (broken.length) fail(page, `broken links:\n${broken.join('\n')}`);
      if (!fs.readFileSync(path.join(ROOT, page), 'utf8').includes('lib/page.mjs')) { console.log(`ok   ${page} (links only)`); continue; }
      const posted = Promise.withResolvers();
      waiting.set(`/${page}`, posted);
      const result = await inChrome(`${origin}/${page}?check`, posted.promise);
      const demos = Object.entries(result.results ?? {});
      const unchecked = demos.filter(([, r]) => r.unchecked).map(([src]) => src);
      if (!result.pass) fail(page, JSON.stringify(result, null, 1));
      else console.log(`ok   ${page} (${demos.length - unchecked.length} of ${demos.length} demos checked${unchecked.length ? `; no check: ${unchecked.join(', ')}` : ''})`);
    }
  }));
} finally {
  server.closeAllConnections();
  server.close();
}
console.log(failed ? `${failed} failure(s) in ${all.length} pages` : `guide: ${all.length} pages pass`);
process.exitCode = failed ? 1 : 0;
