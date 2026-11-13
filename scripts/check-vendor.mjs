// The vendoring check: gad/cascade/ is exactly cascade.reactive at the commit
// its provenance.json names, and cascade's own suite passes on the vendored
// .mjs. The suite is run here, from the liquefy checkout, never copied into
// gux's tests.
//
//   node scripts/check-vendor.mjs        needs a liquefy checkout ($CASCADE_REPO)
//
// 1. The pinned commit's source hashes to provenance.json.
// 2. A fresh build from that commit is byte-identical to gad/cascade/.
// 3. The commit's src/test/*.js run against the vendored modules through
//    re-export shims, under a mocha-compatible runner (mocha is not a
//    dependency); the files in EXCLUDED do not test the engine.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PACKAGE_DIR, ROOT, VENDOR, build, cascadeRepo, exportAt, sha256 } from './vendor-cascade.mjs';

const EXCLUDED = {
  'eslint.js': 'lints the upstream source with eslint 6; not engine behaviour',
  'bower.js': 'every line is commented out; it holds no tests',
};

function listFiles(dir, rel = '') {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? listFiles(dir, `${rel}${e.name}/`) : [`${rel}${e.name}`]).sort();
}

function checkSource(pkgDir, provenance) {
  const problems = [];
  const srcDir = path.join(pkgDir, 'src');
  for (const [rel, hash] of Object.entries(provenance.files)) {
    const file = path.join(srcDir, rel);
    if (!fs.existsSync(file)) problems.push(`${rel}: missing at ${provenance.commit}`);
    else if (sha256(fs.readFileSync(file, 'utf8')) !== hash) problems.push(`${rel}: hash differs from provenance.json`);
  }
  return problems;
}

function checkRebuild(pkgDir, provenance, outDir) {
  build({ pkgDir, outDir, commit: provenance.commit, repository: provenance.repository });
  const want = listFiles(outDir);
  const have = listFiles(VENDOR);
  const problems = [];
  for (const f of new Set([...want, ...have])) {
    if (!want.includes(f)) problems.push(`gad/cascade/${f}: not produced by the build`);
    else if (!have.includes(f)) problems.push(`gad/cascade/${f}: missing`);
    else if (!fs.readFileSync(path.join(outDir, f)).equals(fs.readFileSync(path.join(VENDOR, f)))) {
      problems.push(`gad/cascade/${f}: differs from a fresh build`);
    }
  }
  return problems;
}

/** Writes `<dir>/src/<file>.js` re-exporting each vendored module, so the upstream tests' `../cascade.js` is ours. */
async function writeShims(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type": "module"}\n');
  for (const rel of listFiles(VENDOR).filter((f) => f.endsWith('.mjs'))) {
    const url = pathToFileURL(path.join(VENDOR, rel)).href;
    const ns = await import(url);
    const lines = [`export * from ${JSON.stringify(url)};`];
    if ('default' in ns) lines.push(`export { default } from ${JSON.stringify(url)};`);
    const shim = path.join(dir, 'src', rel.replace(/\.mjs$/, '.js'));
    fs.mkdirSync(path.dirname(shim), { recursive: true });
    fs.writeFileSync(shim, lines.join('\n') + '\n');
  }
}

/** Runs mocha-style test files (describe, it, hooks, done callbacks) in this process. */
async function runSuite(files) {
  const node = (name, parent) => ({ name, parent, tests: [], children: [], before: [], after: [], beforeEach: [], afterEach: [] });
  let cur;
  const g = globalThis;
  g.describe = (name, fn) => { const s = node(name, cur); cur.children.push(s); const p = cur; cur = s; try { fn.call(ctx); } finally { cur = p; } };
  g.it = (name, fn) => cur.tests.push({ name, fn });
  g.describe.skip = () => {};
  g.it.skip = () => {};
  g.describe.only = g.describe;
  g.it.only = g.it;
  for (const hook of ['before', 'after', 'beforeEach', 'afterEach']) g[hook] = (fn) => cur[hook].push(fn);
  const ctx = { timeout() {}, slow() {}, retries() {} };
  const call = (fn) => (fn.length ? new Promise((res, rej) => fn.call(ctx, (e) => (e ? rej(e) : res()))) : fn.call(ctx));
  const result = { files: 0, pass: 0, fail: 0, failures: [] };
  const fail = (where, e) => { result.fail++; result.failures.push(`${where} :: ${String(e?.message ?? e).split('\n')[0]}`); };

  async function run(suite, where, be, ae) {
    try { for (const f of suite.before) await call(f); } catch (e) { fail(`${where} (before)`, e); return; }
    const allBe = [...be, ...suite.beforeEach];
    const allAe = [...suite.afterEach, ...ae];
    for (const t of suite.tests) {
      try {
        for (const f of allBe) await call(f);
        await call(t.fn);
        for (const f of allAe) await call(f);
        result.pass++;
      } catch (e) { fail(`${where} > ${t.name}`, e); }
    }
    for (const c of suite.children) await run(c, `${where} > ${c.name}`, allBe, allAe);
    try { for (const f of suite.after) await call(f); } catch (e) { fail(`${where} (after)`, e); }
  }

  const quiet = { log: console.log, info: console.info, warn: console.warn };
  for (const file of files) {
    const root = node('', null);
    cur = root;
    result.files++;
    Object.assign(console, { log() {}, info() {}, warn() {} });
    try {
      await import(pathToFileURL(file).href);
      await run(root, path.basename(file), [], []);
    } catch (e) {
      fail(`${path.basename(file)} (load)`, e);
    } finally {
      Object.assign(console, quiet);
    }
  }
  return result;
}

const provenance = JSON.parse(fs.readFileSync(path.join(VENDOR, 'provenance.json'), 'utf8'));
const repo = cascadeRepo();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gux-check-vendor-'));
let failed = false;
try {
  const exported = path.join(tmp, 'upstream');
  exportAt(repo, provenance.commit, exported, [PACKAGE_DIR]);
  const pkgDir = path.join(exported, PACKAGE_DIR);
  console.log(`${provenance.package}@${provenance.version} at ${provenance.commit.slice(0, 7)} from ${repo}`);

  const steps = [
    ['source matches provenance.json', checkSource(pkgDir, provenance)],
    ['gad/cascade/ matches a fresh build', checkRebuild(pkgDir, provenance, path.join(tmp, 'rebuilt'))],
  ];
  for (const [what, problems] of steps) {
    console.log(`${problems.length ? 'FAIL' : 'ok  '} ${what}`);
    for (const p of problems) console.log(`     ${p}`);
    failed ||= problems.length > 0;
  }

  const suiteDir = path.join(tmp, 'suite');
  await writeShims(suiteDir);
  fs.cpSync(path.join(pkgDir, 'src/test'), path.join(suiteDir, 'src/test'), { recursive: true });
  const tests = fs.readdirSync(path.join(suiteDir, 'src/test')).filter((f) => f.endsWith('.js') && !(f in EXCLUDED)).sort();
  const r = await runSuite(tests.map((f) => path.join(suiteDir, 'src/test', f)));
  console.log(`${r.fail || !r.pass ? 'FAIL' : 'ok  '} upstream suite on the vendored modules: ${r.files} files, ${r.pass} passed, ${r.fail} failed`);
  for (const f of r.failures) console.log(`     ${f}`);
  for (const [f, why] of Object.entries(EXCLUDED)) console.log(`     excluded ${f}: ${why}`);
  failed ||= r.fail > 0 || r.pass === 0;
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(path.relative(ROOT, VENDOR) + (failed ? ': vendoring check FAILED' : ': vendoring check passed'));
process.exitCode = failed ? 1 : 0;
