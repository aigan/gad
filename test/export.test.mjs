// Exercise the complete consumer export from a real commit, and isolate each defect in a fresh copy.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { checkExport, checkFiles, checkImports, checkProvenance, checkPython } from '../scripts/check-export.mjs';
import { ROOT, rewrite, unrewrite } from '../scripts/vendor-cascade.mjs';

describe('checkExport', () => {
  let repo;
  beforeEach((t) => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'gux-export-test-'));
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
    for (const dir of ['gad', 'protocol']) {
      fs.cpSync(path.join(ROOT, dir), path.join(repo, dir), {
        recursive: true, filter: (src) => path.basename(src) !== '__pycache__',
      });
    }
  });

  it('passes the whole gad/ and protocol/, naming the commit and the engine pin', () => {
    const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
    git('init', '-q');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'whole');
    const whole = git('rev-parse', 'HEAD');
    const r = checkExport(repo, whole);
    assert.deepEqual(r.problems, []);
    assert.equal(r.commit, whole);
    assert.match(r.provenance.commit, /^[0-9a-f]{40}$/);
    assert.equal(r.provenance.license, 'ISC');
  });

  it('names a missing licence', () => {
    fs.rmSync(path.join(repo, 'gad/cascade/LICENSE'));
    assert.deepEqual(checkFiles(repo).missing, ['gad/cascade/LICENSE: missing']);
  });

  it('names an edited engine module', () => {
    fs.appendFileSync(path.join(repo, 'gad/cascade/lib/utility.mjs'), '// local fix\n');
    assert.deepEqual(checkProvenance(repo).problems, ['gad/cascade/lib/utility.mjs: differs from the upstream file provenance.json records']);
  });

  it('names an engine module provenance.json does not record', () => {
    fs.writeFileSync(path.join(repo, 'gad/cascade/lib/extra.mjs'), 'export const extra = 1;\n');
    assert.deepEqual(checkProvenance(repo).problems, ['gad/cascade/lib/extra.mjs: not recorded in provenance.json']);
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

  it('names a file a protocol document points to outside the export, and one that left it', () => {
    fs.appendFileSync(path.join(repo, 'protocol/wire.md'), '\nMore conversations are in `test/support/more-cases.json`, and `kind/key` names a doc.\n');
    fs.rmSync(path.join(repo, 'protocol/cases/stream-cases.json'));
    assert.deepEqual(checkFiles(repo).pointers, [
      'protocol/wire.md: names cases/stream-cases.json, which is not in the export',
      'protocol/wire.md: names test/support/more-cases.json, which is not in the export',
    ]);
  });

  it('reports every import that cannot resolve when the engine is absent', () => {
    fs.rmSync(path.join(repo, 'gad/cascade'), { recursive: true });
    assert.ok(checkFiles(repo).missing.includes('gad/cascade/provenance.json: missing'));
    const problems = checkImports(repo);
    assert.ok(problems.some((p) => p.startsWith('gad/engine.mjs: ')), problems.join('\n'));
  });
});

describe('unrewrite', () => {
  it('undoes rewrite on relative specifiers and leaves the rest', () => {
    const source = "import a from './a.js';\nexport * from \"../lib/b.js\";\nconst c = await import('./c.js');\nimport d from 'd.js';\n";
    const vendored = rewrite(source);
    assert.equal(vendored.count, 3);
    assert.deepEqual(unrewrite(vendored.text), { text: source, count: 3 });
  });
});
