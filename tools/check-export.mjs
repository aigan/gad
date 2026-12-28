// The export check: one gad commit, exported with nothing from a working tree,
// holds a complete gad/ and protocol/ a consumer can copy, and with the engine
// beside them as reactive/, the package `npm install` put behind the checkout's
// reactive link, it loads and runs.
//
//   node tools/check-export.mjs [commit]      default HEAD; needs `npm install`
//
// 1. Every gad/*.mjs and protocol/replay.mjs loads in a fresh node by file URL,
//    and a reactive round trip on engine.mjs gives the expected values.
// 2. The copy instructions, both protocol documents and the engine's licence
//    and package.json travel with it.
// 3. reactive/ holds @liquefy/reactive at the version the commit's
//    package-lock.json pins.
// 4. The Python source library loads from the export as `protocol.source`, the
//    path a consumer imports it by, and a connection it opens has `welcome` to send.
// 5. Every file or directory a protocol document names is in the export: under
//    protocol/, or from the export's root when it starts with gad/ or protocol/.
//    A path under guide/, which stays in gad's repository, is in the commit.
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

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENGINE = '@liquefy/reactive';

const PATHS = ['gad', 'protocol'];
// Directories of gad's repository that the protocol documents name although they do not travel.
const REPOSITORY = ['guide'];
const TRAVELS = ['gad/README.md', 'protocol/README.md', 'protocol/wire.md', 'protocol/source.md', 'protocol/replay.py', 'protocol/source.py',
  'protocol/testhub.py', 'protocol/host.py', 'gad/test-hub.mjs', 'reactive/LICENSE', 'reactive/package.json'];

function git(repo, ...args) {
  return execFileSync('git', ['-c', `safe.directory=${repo}`, '-C', repo, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).trim();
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
conn = source.Source('source:check', build='export', ver_base='check-a').connect()
print(json.dumps([json.loads(line) for line in conn.take()]))
`;
  const res = spawnSync('python3', ['-I', '-B', '-c', script, dir], { encoding: 'utf8', timeout: 30_000, cwd: dir });
  if (res.error) return [`protocol/source.py: python3 did not run: ${res.error.message}`];
  if (res.status !== 0) return [`protocol/source.py: ${stripVTControlCharacters(res.stderr).trim().split('\n').at(-1)}`];
  const sent = JSON.parse(res.stdout);
  const welcome = sent.length === 1 && sent[0].type === 'welcome' && sent[0].owner === 'source:check' && sent[0].ver_base === 'check-a';
  return welcome ? checkTestHub(dir) : [`protocol/source.py: a new connection has ${res.stdout.trim()} to send, not one welcome`];
}

/** Problems running test/test_testhub.py against the export: the test hub as a Python test uses it. */
function checkTestHub(dir) {
  // -f: one failure is the problem to report, and the tests after it only add time.
  const res = spawnSync('python3', ['-I', '-B', '-m', 'unittest', 'discover', '-f', '-s', path.join(ROOT, 'test'), '-p', 'test_testhub.py'],
    { encoding: 'utf8', timeout: 120_000, cwd: dir, env: { ...process.env, GAD_EXPORT: dir } });
  if (res.error) return [`protocol/testhub.py: python3 did not run: ${res.error.message}`];
  const last = stripVTControlCharacters(res.stderr).trim().split('\n').at(-1);
  if (res.status !== 0) return [`protocol/testhub.py: test/test_testhub.py failed against the export: ${last}`];
  if (/skipped/.test(last)) return [`protocol/testhub.py: test/test_testhub.py skipped against the export: ${last}`];
  return [];
}

/** The files of `commit` under the REPOSITORY directories, as paths from the repository's root. */
export function repositoryFiles(repo, commit) {
  return git(repo, 'ls-tree', '-r', '--name-only', commit, '--', ...REPOSITORY).split('\n').filter(Boolean);
}

/**
 * Problems with what the protocol documents name: in each protocol/*.md, a
 * backticked word that ends in `/` or in a file extension is a path, read from
 * protocol/, or from the export's root when it starts with `gad/` or `protocol/`.
 * A consumer holds the export alone, so a path that is not in it leads nowhere.
 * A path under a REPOSITORY directory is in gad's repository, and must be among
 * `repository`, that commit's files there. `known` are the missing files
 * already reported, which are not reported per document.
 */
function checkPointers(dir, known = [], repository = []) {
  const protocol = path.join(dir, 'protocol');
  const problems = [];
  for (const doc of fs.readdirSync(protocol).filter((f) => f.endsWith('.md')).sort()) {
    const text = fs.readFileSync(path.join(protocol, doc), 'utf8');
    const named = new Set([...text.matchAll(/`([^`\s]+)`/g)].map((m) => m[1]).filter((w) => /^[\w.\/-]+(\/|\.(md|json|mjs|js|py|html))$/.test(w)));
    for (const word of [...named].sort()) {
      if (REPOSITORY.includes(word.split('/')[0])) {
        const held = word.endsWith('/') ? repository.some((f) => f.startsWith(word)) : repository.includes(word);
        if (!held) problems.push(`protocol/${doc}: names ${word}, which is not in gad's repository at this commit`);
        continue;
      }
      const rel = /^(gad|protocol)\//.test(word) ? word : `protocol/${word}`;
      if (!known.includes(rel) && !fs.existsSync(path.join(dir, rel))) problems.push(`protocol/${doc}: names ${word}, which is not in the export`);
    }
  }
  return problems;
}

/** Problems with the reactive/ beside the export's gad/, against `lock`, a parsed package-lock.json. */
export function checkEngine(dir, lock) {
  const file = path.join(dir, 'reactive/package.json');
  if (!fs.existsSync(file)) return { problems: [], engine: null };
  const engine = JSON.parse(fs.readFileSync(file, 'utf8'));
  const pinned = lock.packages?.[`node_modules/${ENGINE}`]?.version;
  const problems = [];
  if (engine.name !== ENGINE) problems.push(`reactive/package.json: names ${engine.name}, not ${ENGINE}`);
  else if (engine.version !== pinned) problems.push(`reactive/: holds ${ENGINE} ${engine.version}, package-lock.json pins ${pinned ?? 'none'}`);
  return { problems, engine };
}

/**
 * Required files and references a consumer must find in the copied directories;
 * `repository` are the commit's files under REPOSITORY, as repositoryFiles lists them.
 */
export function checkFiles(dir, repository = []) {
  const missing = TRAVELS.filter((rel) => !fs.existsSync(path.join(dir, rel)));
  return { missing: missing.map((rel) => `${rel}: missing`), pointers: checkPointers(dir, missing, repository) };
}

/**
 * Exports `gad/` and `protocol/` of the checkout `repo` as they are at `commit`,
 * puts the checkout's installed `reactive/` beside them, and checks the export
 * alone; returns `{commit, engine, problems}`.
 */
export function checkExport(repo, commit = 'HEAD') {
  const full = git(repo, 'rev-parse', '--verify', `${commit}^{commit}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gad-check-export-'));
  try {
    const tar = execFileSync('git', ['-c', `safe.directory=${repo}`, '-C', repo, 'archive', '--format=tar', full, ...PATHS], { maxBuffer: 256 * 1024 * 1024 });
    execFileSync('tar', ['-x', '-C', dir], { input: tar });
    const installed = path.join(repo, 'reactive');
    if (fs.existsSync(installed)) fs.cpSync(installed, path.join(dir, 'reactive'), { recursive: true, dereference: true });
    const lock = JSON.parse(git(repo, 'show', `${full}:package-lock.json`));
    const { missing, pointers } = checkFiles(dir, repositoryFiles(repo, full));
    const { problems: pinned, engine } = checkEngine(dir, lock);
    const problems = [...missing, ...pinned, ...checkImports(dir), ...checkPython(dir), ...pointers];
    return { commit: full, engine, problems };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { commit, engine, problems } = checkExport(ROOT, process.argv[2]);
  console.log(`gad ${commit.slice(0, 7)}: ${PATHS.map((p) => `${p}/`).join(' and ')} exported alone, reactive/ beside them`);
  if (engine) console.log(`engine ${engine.name}@${engine.version} (${engine.license})`);
  for (const p of problems) console.log(`     ${p}`);
  console.log(problems.length ? 'export check FAILED' : 'export check passed');
  process.exitCode = problems.length ? 1 : 0;
}
