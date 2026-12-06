// Exercise the complete consumer export from a real commit, and isolate each defect in a fresh copy.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { ROOT, checkEngine, checkExport, checkFiles, checkImports, checkPython } from '../tools/check-export.mjs';

const LOCK = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));

describe('checkExport', () => {
  let repo;
  beforeEach((t) => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'gad-export-test-'));
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
    for (const dir of ['gad', 'protocol', 'guide']) {
      fs.cpSync(path.join(ROOT, dir), path.join(repo, dir), {
        recursive: true, filter: (src) => path.basename(src) !== '__pycache__',
      });
    }
    // The engine as `npm install` put it behind the checkout's cascade link, and the lock that pins it.
    fs.cpSync(path.join(ROOT, 'cascade'), path.join(repo, 'cascade'), { recursive: true, dereference: true });
    fs.copyFileSync(path.join(ROOT, 'package-lock.json'), path.join(repo, 'package-lock.json'));
  });

  it('passes the whole gad/ and protocol/ with cascade/ beside them, naming the commit and the engine', () => {
    const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
    git('init', '-q');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'whole');
    const whole = git('rev-parse', 'HEAD');
    const r = checkExport(repo, whole);
    assert.deepEqual(r.problems, []);
    assert.equal(r.commit, whole);
    assert.equal(r.engine.name, '@liquefy/cascade.reactive');
    assert.equal(r.engine.version, LOCK.packages['node_modules/@liquefy/cascade.reactive'].version);
    assert.equal(r.engine.license, 'ISC');
  });

  it('names a missing licence', () => {
    fs.rmSync(path.join(repo, 'cascade/LICENSE'));
    assert.deepEqual(checkFiles(repo).missing, ['cascade/LICENSE: missing']);
  });

  it('names an engine at another version than the lock pins', () => {
    const file = path.join(repo, 'cascade/package.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), version: '9.9.9' }));
    const pinned = LOCK.packages['node_modules/@liquefy/cascade.reactive'].version;
    assert.deepEqual(checkEngine(repo, LOCK).problems, [`cascade/: holds @liquefy/cascade.reactive 9.9.9, package-lock.json pins ${pinned}`]);
  });

  it('names the Python source library when it cannot load from the export', () => {
    fs.rmSync(path.join(repo, 'protocol/replay.py'));
    // Emit a colored traceback summary even on Python versions that leave piped output plain.
    fs.writeFileSync(path.join(repo, 'protocol/__init__.py'), String.raw`import sys
sys.excepthook = lambda kind, error, traceback: print(
    f'\x1b[1;35m{kind.__name__}\x1b[0m: \x1b[35m{error}\x1b[0m', file=sys.stderr)
`);
    assert.deepEqual(checkFiles(repo).missing, ['protocol/replay.py: missing']);
    const problems = checkPython(repo);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /^protocol\/source\.py: \w*Error: .*replay/);
    assert.equal(problems[0].includes('\x1b'), false);
  });

  it('names a Python source library that loads and does not welcome', () => {
    const file = path.join(repo, 'protocol/source.py');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace("{'type': 'welcome',", "{'type': 'alive'} or {"));
    const problems = checkPython(repo);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /^protocol\/source\.py: a new connection has \[\{"type": "alive"\}\] to send, not one welcome$/);
  });

  it('names a test hub that a Python test cannot start from the export', () => {
    fs.rmSync(path.join(repo, 'gad/test-hub.mjs'));
    assert.deepEqual(checkFiles(repo).missing, ['gad/test-hub.mjs: missing']);
    const problems = checkPython(repo);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /^protocol\/testhub\.py: test\/test_testhub\.py failed against the export: FAILED/);
  });

  it('names a file a protocol document points to outside the export, one that left it, and a guide page gad lacks', () => {
    fs.appendFileSync(path.join(repo, 'protocol/wire.md'), '\nMore conversations are in `test/support/more-cases.json`, `protocol/gone.md` '
      + 'and `guide/99-gone.html`, and `kind/key` names a doc.\n');
    fs.rmSync(path.join(repo, 'protocol/cases/stream-cases.json'));
    const guide = fs.readdirSync(path.join(repo, 'guide'), { recursive: true }).map((f) => `guide/${f}`);
    assert.deepEqual(checkFiles(repo, guide).pointers, [
      'protocol/wire.md: names cases/stream-cases.json, which is not in the export',
      'protocol/wire.md: names guide/99-gone.html, which is not in gad\'s repository at this commit',
      'protocol/wire.md: names protocol/gone.md, which is not in the export',
      'protocol/wire.md: names test/support/more-cases.json, which is not in the export',
    ]);
  });

  it('reports every import that cannot resolve when the engine is absent', () => {
    fs.rmSync(path.join(repo, 'cascade'), { recursive: true });
    assert.ok(checkFiles(repo).missing.includes('cascade/package.json: missing'));
    const problems = checkImports(repo);
    assert.ok(problems.some((p) => p.startsWith('gad/engine.mjs: ')), problems.join('\n'));
  });
});
