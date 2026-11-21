// The export check: one gux commit, exported with nothing from a working tree,
// holds a complete gad/ and protocol/ a consumer can copy.
//
//   node scripts/check-export.mjs [commit]      default HEAD; needs no liquefy checkout
//
// 1. Every gad/*.mjs and protocol/replay.mjs loads in a fresh node by file URL,
//    and a reactive round trip on engine.mjs gives the expected values.
// 2. The copy instructions, both protocol documents and the engine's licence
//    travel with it.
// 3. gad/cascade/ is what its provenance.json records: each module, with the
//    vendor script's specifier rewrite undone, has the upstream file's sha256,
//    and no module is unrecorded.
// 4. The Python source library loads from the export as `protocol.source`, the
//    path a consumer imports it by, and a connection it opens has `welcome` to send.
// 5. Every file or directory a protocol document names is in the export: under
//    protocol/, or under gad/ when the document says so.
// 6. test/test_testhub.py passes against the export: a Python test starts the
//    exported gad/test-hub.mjs through the exported protocol/testhub.py, and a
//    reader and a source linked at two protos run through it. Needs Node 22.3
//    and Python 3.11.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { ROOT, git, sha256, unrewrite } from './vendor-cascade.mjs';

const PATHS = ['gad', 'protocol'];
const TRAVELS = ['gad/README.md', 'protocol/README.md', 'protocol/wire.md', 'protocol/source.md', 'protocol/replay.py', 'protocol/source.py',
  'protocol/testhub.py', 'protocol/host.py', 'gad/test-hub.mjs', 'gad/cascade/LICENSE', 'gad/cascade/provenance.json'];

function listFiles(dir, rel = '') {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? listFiles(dir, `${rel}${e.name}/`) : [`${rel}${e.name}`]).sort();
}

/** Problems loading the exported modules in a fresh node, as a consumer's gate does. */
export function checkImports(dir) {
  const modules = [
    ...fs.readdirSync(path.join(dir, 'gad')).filter((f) => f.endsWith('.mjs')).sort().map((f) => `gad/${f}`),
    'protocol/replay.mjs',
  ];
  const url = (rel) => JSON.stringify(pathToFileURL(path.join(dir, rel)).href);
  const script = `const problems = [];
for (const [rel, url] of [${modules.map((m) => `[${JSON.stringify(m)}, ${url(m)}]`).join(', ')}]) {
  try { await import(url); } catch (e) { problems.push(rel + ': ' + String(e.message).split('\\n')[0]); }
}
try {
  const { world } = await import(${url('gad/engine.mjs')});
  const o = world.observable({ n: 1 });
  const seen = [];
  world.repeat(() => seen.push(o.n));
  world.transaction(() => { o.n = 2; o.n = 3; });
  if (JSON.stringify(seen) !== '[1,3]') problems.push('gad/engine.mjs: a round trip gave ' + JSON.stringify(seen) + ', not [1,3]');
} catch (e) { problems.push('gad/engine.mjs: round trip: ' + String(e.message).split('\\n')[0]); }
process.stdout.write(JSON.stringify(problems));
`;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30_000, cwd: dir });
  if (res.error) return [`node did not load the export: ${res.error.message}`];
  if (res.status !== 0) return [`node exited ${res.status} loading the export: ${res.stderr.trim().split('\n')[0]}`];
  return JSON.parse(res.stdout);
}

/**
 * Problems loading protocol/source.py from the export alone, in a python3 that
 * reads no environment and no user site. Once the library welcomes, exercise its exported test hub.
 */
export function checkPython(dir) {
  const script = `import json, sys
sys.path.insert(0, sys.argv[1])
from protocol import source
conn = source.Source('router:check', build='export', ver_base='check-a').connect()
print(json.dumps([json.loads(line) for line in conn.take()]))
`;
  const res = spawnSync('python3', ['-I', '-B', '-c', script, dir], { encoding: 'utf8', timeout: 30_000, cwd: dir });
  if (res.error) return [`protocol/source.py: python3 did not run: ${res.error.message}`];
  if (res.status !== 0) return [`protocol/source.py: ${stripVTControlCharacters(res.stderr).trim().split('\n').at(-1)}`];
  const sent = JSON.parse(res.stdout);
  const welcome = sent.length === 1 && sent[0].type === 'welcome' && sent[0].owner === 'router:check' && sent[0].ver_base === 'check-a';
  return welcome ? checkTestHub(dir) : [`protocol/source.py: a new connection has ${res.stdout.trim()} to send, not one welcome`];
}

/** Problems running test/test_testhub.py against the export: the test hub as a Python test uses it. */
function checkTestHub(dir) {
  const res = spawnSync('python3', ['-I', '-B', '-m', 'unittest', 'discover', '-s', path.join(ROOT, 'test'), '-p', 'test_testhub.py'],
    { encoding: 'utf8', timeout: 120_000, cwd: dir, env: { ...process.env, GUX_EXPORT: dir } });
  if (res.error) return [`protocol/testhub.py: python3 did not run: ${res.error.message}`];
  const last = stripVTControlCharacters(res.stderr).trim().split('\n').at(-1);
  if (res.status !== 0) return [`protocol/testhub.py: test/test_testhub.py failed against the export: ${last}`];
  if (/skipped/.test(last)) return [`protocol/testhub.py: test/test_testhub.py skipped against the export: ${last}`];
  return [];
}

/**
 * Problems with what the protocol documents name: in each protocol/*.md, a
 * backticked word that ends in `/` or in a file extension is a path, read from
 * protocol/, or from the export's root when it starts with `gad/`. A consumer
 * holds the export alone, so a path that is not in it leads nowhere. `known`
 * are the missing files already reported, which are not reported per document.
 */
function checkPointers(dir, known = []) {
  const protocol = path.join(dir, 'protocol');
  const problems = [];
  for (const doc of fs.readdirSync(protocol).filter((f) => f.endsWith('.md')).sort()) {
    const text = fs.readFileSync(path.join(protocol, doc), 'utf8');
    const named = new Set([...text.matchAll(/`([^`\s]+)`/g)].map((m) => m[1]).filter((w) => /^[\w.\/-]+(\/|\.(md|json|mjs|js|py))$/.test(w)));
    for (const word of [...named].sort()) {
      const rel = word.startsWith('gad/') ? word : `protocol/${word}`;
      if (!known.includes(rel) && !fs.existsSync(path.join(dir, rel))) problems.push(`protocol/${doc}: names ${word}, which is not in the export`);
    }
  }
  return problems;
}

/** Problems with gad/cascade/ against the provenance.json exported beside it. */
export function checkProvenance(dir) {
  const cascade = path.join(dir, 'gad/cascade');
  const file = path.join(cascade, 'provenance.json');
  if (!fs.existsSync(file)) return { problems: [], provenance: null };
  const provenance = JSON.parse(fs.readFileSync(file, 'utf8'));
  const problems = [];
  for (const key of ['package', 'version', 'license', 'repository', 'commit']) {
    if (!provenance[key]) problems.push(`gad/cascade/provenance.json: records no ${key}`);
  }
  const recorded = new Set();
  for (const [rel, hash] of Object.entries(provenance.files ?? {})) {
    const vendored = rel.replace(/\.js$/, '.mjs');
    recorded.add(vendored);
    const at = path.join(cascade, vendored);
    if (!fs.existsSync(at)) { problems.push(`gad/cascade/${vendored}: missing`); continue; }
    const { text, count } = unrewrite(fs.readFileSync(at, 'utf8'));
    const want = provenance.rewrites?.[rel] ?? 0;
    if (count !== want) problems.push(`gad/cascade/${vendored}: ${count} rewritten specifier(s), provenance.json records ${want}`);
    if (sha256(text) !== hash) problems.push(`gad/cascade/${vendored}: differs from the upstream file provenance.json records`);
  }
  for (const rel of listFiles(cascade).filter((f) => f.endsWith('.mjs'))) {
    if (!recorded.has(rel)) problems.push(`gad/cascade/${rel}: not recorded in provenance.json`);
  }
  return { problems, provenance };
}

/** Required files and references a consumer must find in the copied directories. */
export function checkFiles(dir) {
  const missing = TRAVELS.filter((rel) => !fs.existsSync(path.join(dir, rel)));
  return { missing: missing.map((rel) => `${rel}: missing`), pointers: checkPointers(dir, missing) };
}

/**
 * Exports `gad/` and `protocol/` of the checkout `repo` as they are at `commit`
 * and checks the export alone; returns `{commit, provenance, problems}`.
 */
export function checkExport(repo, commit = 'HEAD') {
  const full = git(repo, 'rev-parse', '--verify', `${commit}^{commit}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gux-check-export-'));
  try {
    const tar = execFileSync('git', ['-c', `safe.directory=${repo}`, '-C', repo, 'archive', '--format=tar', full, ...PATHS], { maxBuffer: 256 * 1024 * 1024 });
    execFileSync('tar', ['-x', '-C', dir], { input: tar });
    const { missing, pointers } = checkFiles(dir);
    const { problems: vendored, provenance } = checkProvenance(dir);
    const problems = [...missing, ...vendored, ...checkImports(dir), ...checkPython(dir), ...pointers];
    return { commit: full, provenance, problems };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { commit, provenance, problems } = checkExport(ROOT, process.argv[2]);
  console.log(`gux ${commit.slice(0, 7)}: ${PATHS.map((p) => `${p}/`).join(' and ')} exported alone`);
  if (provenance) console.log(`engine ${provenance.package}@${provenance.version} at ${String(provenance.commit).slice(0, 7)} (${provenance.license})`);
  for (const p of problems) console.log(`     ${p}`);
  console.log(problems.length ? 'export check FAILED' : 'export check passed');
  process.exitCode = problems.length ? 1 : 0;
}
