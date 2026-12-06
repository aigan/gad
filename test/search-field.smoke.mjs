import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('search field browser smoke', { timeout: 70_000 }, (t) => {
  // @tt-exercises examples/search-field/search-field.mjs:SearchField, smoke/search-field-page.mjs
  const runner = fileURLToPath(new URL('../tools/smoke.mjs', import.meta.url));
  const { status, stdout, stderr, error } = spawnSync(process.execPath, [runner, 'search-field'], {
    encoding: 'utf8',
    timeout: 65_000,
  });
  if (error) throw error;
  assert.equal(status, 0, `${stdout}${stderr}`);
  t.diagnostic(stdout.trim());
});
