// checkExport, the check `npm run check:export` runs on a gux commit: gad/ and
// protocol/ exported alone load, carry their instructions and the engine's
// licence, and hold the engine provenance.json records. Each case commits this
// working tree's gad/ and protocol/ to a temporary repository, so it tests what
// is here, committed in gux or not.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { checkExport } from '../scripts/check-export.mjs';
import { ROOT, rewrite, unrewrite } from '../scripts/vendor-cascade.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gux-export-test-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const repo = path.join(tmp, 'repo');
fs.mkdirSync(repo);
for (const dir of ['gad', 'protocol']) {
  fs.cpSync(path.join(ROOT, dir), path.join(repo, dir), { recursive: true, filter: (src) => path.basename(src) !== '__pycache__' });
}
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
const commit = (message) => {
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', message);
  return git('rev-parse', 'HEAD');
};
git('init', '-q');
const whole = commit('whole');

describe('checkExport', () => {
  it('passes the whole gad/ and protocol/, naming the commit and the engine pin', () => {
    const r = checkExport(repo, whole);
    assert.deepEqual(r.problems, []);
    assert.equal(r.commit, whole);
    assert.match(r.provenance.commit, /^[0-9a-f]{40}$/);
    assert.equal(r.provenance.license, 'ISC');
  });

  it('names a missing licence', () => {
    fs.rmSync(path.join(repo, 'gad/cascade/LICENSE'));
    const r = checkExport(repo, commit('no licence'));
    assert.deepEqual(r.problems, ['gad/cascade/LICENSE: missing']);
    git('reset', '-q', '--hard', whole);
  });

  it('names an edited engine module', () => {
    fs.appendFileSync(path.join(repo, 'gad/cascade/lib/utility.mjs'), '// local fix\n');
    const r = checkExport(repo, commit('edited'));
    assert.deepEqual(r.problems, ['gad/cascade/lib/utility.mjs: differs from the upstream file provenance.json records']);
    git('reset', '-q', '--hard', whole);
  });

  it('names an engine module provenance.json does not record', () => {
    fs.writeFileSync(path.join(repo, 'gad/cascade/lib/extra.mjs'), 'export const extra = 1;\n');
    const r = checkExport(repo, commit('extra'));
    assert.deepEqual(r.problems, ['gad/cascade/lib/extra.mjs: not recorded in provenance.json']);
    git('reset', '-q', '--hard', whole);
  });

  it('reports every import that cannot resolve when the engine is absent', () => {
    fs.rmSync(path.join(repo, 'gad/cascade'), { recursive: true });
    const r = checkExport(repo, commit('no engine'));
    assert.ok(r.problems.includes('gad/cascade/provenance.json: missing'));
    assert.ok(r.problems.some((p) => p.startsWith('gad/engine.mjs: ')), r.problems.join('\n'));
    git('reset', '-q', '--hard', whole);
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
