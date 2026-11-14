// exportAt, the export `npm run check:vendor` builds from: it extracts a commit
// the liquefy checkout holds, and refuses one it lacks with a message naming the
// fix (a fetch), not git's "not a tree object".
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { exportAt } from '../scripts/vendor-cascade.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gux-vendor-test-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const repo = path.join(tmp, 'repo');
fs.mkdirSync(path.join(repo, 'pkg'), { recursive: true });
fs.writeFileSync(path.join(repo, 'pkg/a.js'), 'export const a = 1;\n');
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
git('init', '-q');
git('add', '.');
git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'one');
const head = git('rev-parse', 'HEAD');

describe('exportAt', () => {
  it('extracts the paths at a commit the checkout holds', () => {
    const out = path.join(tmp, 'out');
    exportAt(repo, head, out, ['pkg']);
    assert.equal(fs.readFileSync(path.join(out, 'pkg/a.js'), 'utf8'), 'export const a = 1;\n');
  });

  it('refuses a commit the checkout lacks, naming the checkout, the commit and the fetch', () => {
    const missing = '366ac8d2f7205c85997068ad665d9069d211edfd';
    assert.throws(() => exportAt(repo, missing, path.join(tmp, 'none'), ['pkg']), (e) => {
      assert.match(e.message, new RegExp(`${repo} holds no commit ${missing}`));
      assert.match(e.message, /git -C .* fetch/);
      assert.match(e.message, /\$CASCADE_REPO/);
      return true;
    });
  });
});
