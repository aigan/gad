// The cache's planning, which needs no IndexedDB: what a restore may apply and
// what eviction drops. The IndexedDB half runs in the browser
// (smoke/cache-page.mjs, `npm run smoke:cache`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plan_restore, plan_evict, scope_of, shape_of } from '../gad/cache.mjs';

const v = { ver_base: 'A', ver_g: 1 };
const kinds = { board: { kind: 'board' }, card: { kind: 'card', shape: 2 }, list: { kind: 'list' } };
const kind_of = (k) => { if (!kinds[k]) throw new Error(`kind ${k} is not registered`); return kinds[k]; };
const entry = (kind, key, more = {}) => ({ id: `${kind}/${key}`, kind, key, shape: shape_of(kinds[kind] ?? {}), version: v, data: { key }, ...more });

test('shape_of: a kind without `static shape` is shape 1', () => {
  assert.equal(shape_of(kinds.board), 1);
  assert.equal(shape_of(kinds.card), 2);
});

test('scope_of: build and user both separate scopes', () => {
  assert.notEqual(scope_of('b1', 'ann'), scope_of('b2', 'ann'));
  assert.notEqual(scope_of('b1', 'ann'), scope_of('b1', 'bob'));
  assert.notEqual(scope_of('a/b', 'c'), scope_of('a', 'b/c'));
});

test('plan_restore keeps valid entries, members before their collections', () => {
  const list = entry('list', 'l', { members: [{ kind: 'card', key: 'c1' }] });
  const { keep, drop } = plan_restore([list, entry('card', 'c1'), entry('board', 'b')], kind_of);
  assert.deepEqual(keep.map((e) => e.id), ['card/c1', 'board/b', 'list/l']);
  assert.deepEqual(drop, []);
});

test('plan_restore drops an unknown kind, another shape, and an entry without a version', () => {
  const { keep, drop } = plan_restore([
    entry('gone', 'x'),
    { ...entry('card', 'old'), shape: 1 },
    { ...entry('board', 'nov'), version: null },
    entry('board', 'b'),
  ], kind_of);
  assert.deepEqual(keep.map((e) => e.id), ['board/b']);
  assert.deepEqual(drop.sort(), ['board/nov', 'card/old', 'gone/x']);
});

test('plan_restore drops a collection whose member it cannot restore, through nested collections', () => {
  const inner = entry('list', 'inner', { members: [{ kind: 'card', key: 'missing' }] });
  const outer = entry('list', 'outer', { members: [{ kind: 'list', key: 'inner' }] });
  const ok = entry('list', 'ok', { members: [{ kind: 'card', key: 'c' }] });
  const { keep, drop } = plan_restore([outer, inner, ok, entry('card', 'c'), { ...entry('card', 'stale'), shape: 9 }], kind_of);
  assert.deepEqual(keep.map((e) => e.id), ['card/c', 'list/ok']);
  assert.deepEqual(drop.sort(), ['card/stale', 'list/inner', 'list/outer']);
});

const meta = (id, size, at, member_ids = []) => ({ id, size, at, member_ids });

test('plan_evict drops nothing under the budget', () => {
  assert.deepEqual(plan_evict([meta('a/1', 10, 1), meta('a/2', 10, 2)], 20), []);
});

test('plan_evict drops the highest tier first, oldest first within it, until under the budget', () => {
  // The nexus's ladder: other boards (tier 2), then the chosen board (1), then the shown tree (0).
  const tier = ({ kind, key }) => (kind === 'tree' ? 0 : key === 'chosen' ? 1 : 2);
  const metas = [meta('tree/t', 10, 1), meta('board/chosen', 10, 2), meta('board/old', 10, 3), meta('board/older', 10, 0)];
  assert.deepEqual(plan_evict(metas, 30, tier), ['board/older']);
  assert.deepEqual(plan_evict(metas, 20, tier), ['board/older', 'board/old']);
  assert.deepEqual(plan_evict(metas, 10, tier), ['board/older', 'board/old', 'board/chosen']);
  assert.deepEqual(plan_evict(metas, 0, tier), ['board/older', 'board/old', 'board/chosen', 'tree/t']);
});

test('plan_evict takes a collection with the members only it lists, never a member alone', () => {
  const metas = [
    meta('list/a', 5, 1, ['card/1', 'card/2']),
    meta('list/b', 5, 2, ['card/2']),
    meta('card/1', 10, 0),
    meta('card/2', 10, 0),
  ];
  // card/1 and card/2 are older, but listed: list/a goes with card/1; card/2 stays for list/b.
  assert.deepEqual(plan_evict(metas, 20), ['list/a', 'card/1']);
  assert.deepEqual(plan_evict(metas, 0), ['list/a', 'card/1', 'list/b', 'card/2']);
});
