// The cache's planning, which needs no IndexedDB: what a restore may apply and
// what eviction drops, and what a written entry restores, over a stand-in
// database. The IndexedDB half runs in the browser
// (smoke/cache-page.mjs, `npm run smoke:cache`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Cache, plan_restore, plan_evict, scope_of, shape_of } from '../gad/cache.mjs';
import { Collection } from '../gad/collection.mjs';
import { Doc, doc_id } from '../gad/doc.mjs';
import { Store } from '../gad/store.mjs';
import { Link } from '../gad/link.mjs';
import { scripted } from './support/link.mjs';

// The IndexedDB calls a flush and a restore make, over Maps. The first
// `failing_puts` put requests fail over quota as IndexedDB fails them: the
// error event reaches the transaction while its `error` is still null, its
// other requests end in AbortError, and only the abort sets `error`.
function memory_db({ failing_puts = 0 } = {}) {
  const tables = { docs: new Map(), meta: new Map(), stream: new Map() };
  let closed = false;
  return {
    tables,
    close() { closed = true; },
    transaction() {
      if (closed) throw new DOMException('closed', 'InvalidStateError');
      const before = Object.entries(tables).map(([name, map]) => [name, [...map]]);
      let failure = null;
      const request = (result) => {
        const req = { result };
        queueMicrotask(() => {
          if (failure === null) { req.onsuccess(); return; }
          req.error = new DOMException('aborted', 'AbortError');
          req.onerror();
        });
        return req;
      };
      const table = (map) => ({
        get: (id) => request(map.get(id)),
        getAll: () => request([...map.values()]),
        getAllKeys: () => request([...map.keys()]),
        put: (value) => {
          if (failing_puts > 0) {
            failing_puts--;
            queueMicrotask(() => {
              failure = new DOMException('full', 'QuotaExceededError');
              tx.onerror?.();
            });
            return;
          }
          map.set(value.id ?? value.part, structuredClone(value));
        },
        delete: (id) => { map.delete(id); },
        index: () => ({ count: (key) => request([...map.values()].filter((m) => m.listed.includes(key)).length) }),
      });
      const tx = { error: null, objectStore: (name) => table(tables[name]) };
      // Not a timeout, so a test that mocks those still sees its transactions end.
      setImmediate(() => {
        if (failure === null) { tx.oncomplete?.(); return; }
        for (const [name, entries] of before) {
          tables[name].clear();
          for (const [id, value] of entries) tables[name].set(id, value);
        }
        tx.error = failure;
        tx.onabort?.();
      });
      return tx;
    },
  };
}

const v = { ver_base: 'A', ver_g: 1 };
const kinds = { board: { kind: 'board' }, card: { kind: 'card', shape: 2 }, list: { kind: 'list' } };
const kind_of = (k) => { if (!kinds[k]) throw new Error(`kind ${k} is not registered`); return kinds[k]; };
const entry = (kind, key, more = {}) => ({ id: `${kind}/${key}`, kind, key, shape: shape_of(kinds[kind] ?? {}), version: v, data: { key }, ...more });

test('shape_of: a kind without `static shape` is shape 1', () => {
  assert.equal(shape_of(kinds.board), 1);
  assert.equal(shape_of(kinds.card), 2);
});

test('scope_of: build and user both separate scopes', () => {
  const scope = (build, user) => scope_of({ build, user });
  assert.notEqual(scope('b1', 'ann'), scope('b2', 'ann'));
  assert.notEqual(scope('b1', 'ann'), scope('b1', 'bob'));
  assert.notEqual(scope('a/b', 'c'), scope('a', 'b/c'));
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

test('plan_restore keeps a collection whose member is absent or of another shape: that row loads by itself', () => {
  const inner = entry('list', 'inner', { members: [{ kind: 'card', key: 'missing' }] });
  const outer = entry('list', 'outer', { members: [{ kind: 'list', key: 'inner' }] });
  const moved = entry('list', 'moved', { members: [{ kind: 'card', key: 'c' }, { kind: 'card', key: 'stale' }] });
  const { keep, drop } = plan_restore([outer, inner, moved, entry('card', 'c'), { ...entry('card', 'stale'), shape: 9 }], kind_of);
  assert.deepEqual(keep.map((e) => e.id), ['card/c', 'list/outer', 'list/inner', 'list/moved']);
  assert.deepEqual(drop, ['card/stale']);
});

test('plan_restore drops a collection that lists a member of a kind the page does not know', () => {
  const bad = entry('list', 'bad', { members: [{ kind: 'card', key: 'c' }, { kind: 'gone', key: 'x' }] });
  const outer = entry('list', 'outer', { members: [{ kind: 'list', key: 'bad' }] });
  const { keep, drop } = plan_restore([outer, bad, entry('card', 'c')], kind_of);
  assert.deepEqual(keep.map((e) => e.id), ['card/c', 'list/outer'], 'the list naming it stays, with a row that loads');
  assert.deepEqual(drop, ['list/bad']);
});

const meta = (id, size, at, member_ids = []) => ({ id, size, at, member_ids });

test('plan_evict drops nothing under the budget', () => {
  assert.deepEqual(plan_evict([meta('a/1', 10, 1), meta('a/2', 10, 2)], 20), []);
});

test('plan_evict drops the highest tier first, oldest first within it, until under the budget', () => {
  // A page's ladder: other boards (tier 2), then the chosen board (1), then the shown tree (0).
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

test('plan_evict passes over a listed member that has no entry of its own', () => {
  assert.deepEqual(plan_evict([meta('list/a', 10, 1, ['card/absent'])], 0), ['list/a']);
});

const doc_of = (kind, key, members) => ({ kind, key, version: v, data: { key }, live: true, cached: false, ...(members ? { members } : {}) });
const cache_over = (db, more = {}) => new Cache({ db, store: { docs: new Map() }, build: 'b1', user: 'u1', max_bytes: 10_000, tier: () => 0, flush_ms: 0, ...more });
// A page's store, link and cache over `db`, with `Kinds` registered.
const tab_over = (db, ...Kinds) => {
  const store = new Store();
  for (const Kind of Kinds) store.register(Kind);
  const link = new Link({ store, transport: () => ({ send() {}, close() {} }) });
  return { store, link, cache: cache_over(db, { store }) };
};
// Stores `entries` with their metas, as earlier pages left them.
const seed = (db, entries) => {
  for (const e of entries) {
    db.tables.docs.set(e.id, e);
    db.tables.meta.set(e.id, { ...meta(e.id, 10, 1), scope: e.scope, listed: [] });
  }
};
const idb_of = (db) => ({
  open() {
    const req = { result: db };
    queueMicrotask(() => req.onsuccess());
    return req;
  },
});
const flush_docs = (cache, docs) => {
  for (const doc of docs) cache.mark(doc);
  return cache.flush();
};

test('a dropped collection leaves storage with the members only it lists', async () => {
  const db = memory_db();
  const cache = cache_over(db);
  const ref = (kind, key) => ({ kind, key });
  await flush_docs(cache, [
    doc_of('card', 'c'), doc_of('card', 'shared'), doc_of('card', 'both'),
    doc_of('list', 'inner', [ref('card', 'c'), ref('card', 'shared'), ref('card', 'both')]),
    doc_of('list', 'outer', [ref('card', 'both'), ref('list', 'inner')]),
    doc_of('list', 'other', [ref('card', 'shared')]),
  ]);
  assert.equal(db.tables.docs.size, 6);
  // `both` is visited while inner still lists it, and again once inner is deleted.
  await flush_docs(cache, [doc_of('list', 'outer', [])]);
  assert.deepEqual([...db.tables.docs.keys()].sort(), ['card/shared', 'list/other', 'list/outer']);
  assert.deepEqual([...db.tables.meta.keys()].sort(), ['card/shared', 'list/other', 'list/outer']);
});

test('a gone doc, or one with no data, leaves storage with the members only it lists', async () => {
  for (const removal of [{ gone: true }, { data: undefined }]) {
    const db = memory_db();
    const cache = cache_over(db);
    const list = doc_of('list', 'l', [{ kind: 'card', key: 'c' }]);
    await flush_docs(cache, [doc_of('card', 'c'), list]);
    await flush_docs(cache, [{ ...list, ...removal }]);
    assert.deepEqual([...db.tables.docs.keys()], [], JSON.stringify(Object.keys(removal)));
    assert.deepEqual([...db.tables.meta.keys()], []);
  }
});

test('a put that fails over quota halves the budget and writes once more', async () => {
  const db = memory_db({ failing_puts: 1 });
  const cache = cache_over(db);
  await flush_docs(cache, [doc_of('card', 'c')]);
  assert.equal(cache.max_bytes, 5_000);
  assert.deepEqual([...db.tables.docs.keys()], ['card/c']);
});

test('a failed write rejects the flush and is written by a later one', async () => {
  const db = memory_db({ failing_puts: 4 }); // both puts, of the write and of its retry
  const cache = cache_over(db);
  await assert.rejects(flush_docs(cache, [doc_of('card', 'c')]), { name: 'QuotaExceededError' });
  assert.equal(db.tables.docs.size, 0);
  await cache.flush();
  assert.deepEqual([...db.tables.docs.keys()], ['card/c']);
});

test('a flush called while a failing one is writing stores its docs before it resolves', async () => {
  const db = memory_db({ failing_puts: 4 }); // the first flush's write and its retry
  const cache = cache_over(db);
  const first = flush_docs(cache, [doc_of('card', 'c')]);
  const second = cache.flush();
  await assert.rejects(first, { name: 'QuotaExceededError' });
  await second;
  assert.deepEqual([...db.tables.docs.keys()], ['card/c']);
});

class Log extends Doc { static kind = 'log'; }
const stream_of = (items, { id = 's', at = 0 } = {}) => ({ id, at, end: at + items.length * 10, items, more: false });
const log_doc = (stream, more = {}) => ({ ...doc_of('log', 'l'), stream, ...more });
const parts_of = (db) => [...db.tables.stream.values()].map((p) => p.items);
// The `sub` a new page sends for the log it restored from `db`.
async function first_sub(db) {
  const store = new Store().register(Log);
  const { transport, conns } = scripted();
  const link = new Link({ store, transport });
  await cache_over(db, { store }).restore(link);
  const doc = store.peek('log', 'l');
  link.sub(doc);
  link.start();
  conns[0].deliver({ type: 'welcome', ver_base: 'A', build: 'b1', actor: 'u1' });
  link.stop();
  return { doc, sub: conns[0].sent.find((m) => m.type === 'sub') };
}

test('a reloaded page holds the stored stream and resumes from its end; an append adds a part', async () => {
  const db = memory_db();
  const cache = cache_over(db);
  await flush_docs(cache, [log_doc(stream_of(['a', 'b', 'c']))]);
  const first = db.tables.stream.get('log/l\n0');
  await flush_docs(cache, [log_doc(stream_of(['a', 'b', 'c', 'd']))]);
  assert.equal(db.tables.stream.get('log/l\n0'), first, 'the stored part is not put again');
  assert.deepEqual(parts_of(db), [['a', 'b', 'c'], ['d']]);
  assert.equal('stream' in db.tables.docs.get('log/l'), false);

  const { doc, sub } = await first_sub(db);
  assert.deepEqual(doc.stream, stream_of(['a', 'b', 'c', 'd']));
  assert.deepEqual(sub.offset, { stream: 's', end: 40 });
});

test('a log without a stored stream resumes without an offset', async () => {
  const db = memory_db();
  await flush_docs(cache_over(db), [log_doc(null)]);
  const { doc, sub } = await first_sub(db);
  assert.equal(doc.stream, null);
  assert.deepEqual(sub.version, v);
  assert.equal('offset' in sub, false);
});

test('a tab behind the stored stream leaves it; another stream or start replaces it, and none removes it', async () => {
  const db = memory_db();
  const cache = cache_over(db);
  await flush_docs(cache, [log_doc(stream_of(['a', 'b']))]);
  await flush_docs(cache, [log_doc(stream_of(['a']))]);
  assert.deepEqual(parts_of(db), [['a', 'b']]);
  await flush_docs(cache, [log_doc(stream_of(['a', 'b', 'c']))]);
  await flush_docs(cache, [log_doc(stream_of(['x'], { id: 't' }))]);
  assert.deepEqual(parts_of(db), [['x']]);
  await flush_docs(cache, [log_doc(stream_of(['y', 'z'], { id: 't', at: 100 }))]);
  assert.deepEqual(parts_of(db), [['y', 'z']]);
  await flush_docs(cache, [log_doc(null)]);
  assert.deepEqual(parts_of(db), []);
  assert.equal(db.tables.meta.get('log/l').stream, undefined);
});

test('a write over another user\'s entry replaces its stream parts', async () => {
  const db = memory_db();
  const before = cache_over(db);
  await flush_docs(before, [log_doc(stream_of(['a']))]);
  await flush_docs(before, [log_doc(stream_of(['a', 'b']))]);
  await flush_docs(cache_over(db, { user: 'u2' }), [log_doc(stream_of(['x', 'y', 'z']))]);
  assert.deepEqual(parts_of(db), [['x', 'y', 'z']]);
  const scope = scope_of({ build: 'b1', user: 'u2' });
  assert.equal(db.tables.meta.get('log/l').scope, scope);
  assert.equal(db.tables.docs.get('log/l').scope, scope);
});

test('stored stream items count toward the budget and leave with their doc', async () => {
  const lines = ['x'.repeat(1_000)];
  for (const removal of ['evicted', 'gone', 'another scope']) {
    const db = memory_db();
    const cache = cache_over(db, { max_bytes: 2_000, tier: ({ kind }) => (kind === 'log' ? 1 : 0) });
    await flush_docs(cache, [log_doc(stream_of(lines))]);
    assert.ok(db.tables.meta.get('log/l').size > 1_000, removal);
    if (removal === 'evicted') await flush_docs(cache, [{ ...doc_of('card', 'c'), data: { text: 'x'.repeat(1_000) } }]);
    if (removal === 'gone') await flush_docs(cache, [log_doc(stream_of(lines), { gone: true })]);
    if (removal === 'another scope') await Cache.open({ store: { docs: new Map() }, build: 'b2', user: 'u1', idb: idb_of(db) });
    assert.equal(db.tables.docs.has('log/l'), false, removal);
    assert.deepEqual(parts_of(db), [], removal);
  }
});

test('a stream larger than the budget is left out, and its doc and the others stay', async () => {
  const db = memory_db();
  const cache = cache_over(db, { max_bytes: 2_000 });
  const long = ['x'.repeat(1_500)];
  await flush_docs(cache, [doc_of('card', 'c'), log_doc(stream_of(long))]);
  await flush_docs(cache, [log_doc(stream_of([...long, ...long]))]);
  await flush_docs(cache, [log_doc(stream_of([...long, ...long, 'y']))]);
  assert.deepEqual([...db.tables.docs.keys()], ['card/c', 'log/l']);
  assert.deepEqual(parts_of(db), []);
  const { doc, sub } = await first_sub(db);
  assert.equal(doc.stream, null);
  assert.equal('offset' in sub, false);
});

test('a written collection and its member restore with members, data and owners, whatever their shape', async () => {
  class Card extends Doc { static kind = 'card'; static shape = 2; }
  class List extends Collection { static kind = 'list'; static shape = 3; }
  const db = memory_db();
  const before = tab_over(db, Card, List);
  const members = [{ kind: 'card', key: 'c' }];
  before.link.restore([
    { kind: 'card', key: 'c', owner: 'o1', version: v, data: { n: 1 } },
    { kind: 'list', key: 'l', owner: 'o2', version: v, data: {}, members },
  ]);
  before.cache.attach(before.link);
  const docs = [before.store.peek('list', 'l'), before.store.peek('card', 'c')];
  for (const doc of docs) before.store.set_facts(doc, { cached: false, live: true });
  await flush_docs(before.cache, docs);

  const after = tab_over(db, Card, List);
  assert.deepEqual(await after.cache.restore(after.link), { restored: ['card/c', 'list/l'], dropped: [] });
  const card = after.store.peek('card', 'c');
  const list = after.store.peek('list', 'l');
  assert.deepEqual(list.members.map(({ kind, key }) => ({ kind, key })), members);
  assert.deepEqual(card.data, { n: 1 });
  assert.equal(card.cached, true);
  assert.equal(after.link.owner_of(card), 'o1');
  assert.equal(after.link.owner_of(list), 'o2');
});

test('restore applies the valid entries of its own scope and deletes the invalid ones', async () => {
  class Board extends Doc { static kind = 'board'; }
  const db = memory_db();
  const scope = scope_of({ build: 'b1', user: 'u1' });
  const { store, link, cache } = tab_over(db, Board);
  seed(db, [
    entry('board', 'mine', { scope }),
    entry('gone', 'x', { scope }),
    entry('board', 'other', { scope: scope_of({ build: 'b1', user: 'u2' }) }),
  ]);
  assert.deepEqual(await cache.restore(link), { restored: ['board/mine'], dropped: ['gone/x'] });
  assert.deepEqual([...store.docs.values()].map((doc) => doc.key), ['mine'], 'another user\'s doc is not read');
  assert.deepEqual(store.peek('board', 'mine').data, { key: 'mine' });
  assert.deepEqual([...db.tables.docs.keys()], ['board/mine', 'board/other']);
  assert.deepEqual([...db.tables.meta.keys()], ['board/mine', 'board/other']);
});

test('open deletes every entry of another user or build, and one without a meta', async () => {
  const db = memory_db();
  seed(db, [
    entry('board', 'mine', { scope: scope_of({ build: 'b1', user: 'u1' }) }),
    entry('board', 'user', { scope: scope_of({ build: 'b1', user: 'u2' }) }),
    entry('board', 'build', { scope: scope_of({ build: 'b0', user: 'u1' }) }),
  ]);
  db.tables.docs.set('board/bare', entry('board', 'bare', { scope: scope_of({ build: 'b1', user: 'u1' }) }));
  await Cache.open({ store: { docs: new Map() }, build: 'b1', user: 'u1', idb: idb_of(db) });
  assert.deepEqual([...db.tables.docs.keys()], ['board/mine']);
  assert.deepEqual([...db.tables.meta.keys()], ['board/mine']);
});

test('marked docs wait flush_ms, are written in one transaction, and a later one is timed anew', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const db = memory_db();
  const transaction = t.mock.method(db, 'transaction');
  const cache = cache_over(db, { flush_ms: 250 });
  cache.mark(doc_of('card', 'a'));
  cache.mark(doc_of('card', 'b'));
  t.mock.timers.tick(249);
  await cache.flushing;
  assert.equal(transaction.mock.callCount(), 0);
  t.mock.timers.tick(1);
  await cache.flushing;
  assert.deepEqual([...db.tables.docs.keys()], ['card/a', 'card/b']);
  assert.equal(transaction.mock.callCount(), 1);
  cache.mark(doc_of('card', 'c'));
  t.mock.timers.tick(250);
  await cache.flushing;
  assert.deepEqual([...db.tables.docs.keys()], ['card/a', 'card/b', 'card/c']);
});

test('a write over the budget evicts the highest tier from both tables', async () => {
  const db = memory_db();
  const cache = cache_over(db, { max_bytes: 2_500, tier: ({ key }) => (key === 'far' ? 1 : 0) });
  const big = (key) => ({ ...doc_of('card', key), data: { text: 'x'.repeat(1_000) } });
  await flush_docs(cache, [big('near'), big('far'), big('here')]);
  assert.deepEqual([...db.tables.docs.keys()], ['card/near', 'card/here']);
  assert.deepEqual([...db.tables.meta.keys()], ['card/near', 'card/here']);
});

test('a cached or not-live doc is never written, and leaves the confirmed entry as it was', async () => {
  const card = doc_of('card', 'c');
  for (const facts of [{ cached: true }, { live: false }]) {
    const db = memory_db();
    const cache = cache_over(db);
    const unconfirmed = { ...card, data: { key: 'unconfirmed' }, ...facts };
    await flush_docs(cache, [unconfirmed]);
    assert.equal(db.tables.docs.size, 0, JSON.stringify(facts));
    await flush_docs(cache, [card]);
    await flush_docs(cache, [unconfirmed]);
    assert.deepEqual(db.tables.docs.get('card/c').data, card.data, JSON.stringify(facts));
  }
});

const link_as = (actor, holds = 0) => ({ actor, owner_of: () => null, holding: () => ({ holds }) });

test('a tentative doc is never written', async () => {
  const db = memory_db();
  await flush_docs(cache_over(db), [{ ...doc_of('card', 'c'), tentative: true }]);
  assert.equal(db.tables.docs.size, 0);
});

test('another actor\'s connection writes nothing under the cache\'s user', async () => {
  const db = memory_db();
  const cache = cache_over(db).attach(link_as('u2'));
  await flush_docs(cache, [doc_of('card', 'c')]);
  assert.equal(db.tables.docs.size, 0);
});

test('a dropped member a reader in this tab holds is written, not removed', async () => {
  const db = memory_db();
  const cache = cache_over(db).attach(link_as('u1', 1));
  const card = doc_of('card', 'c');
  cache.store.docs.set(doc_id({ kind: 'card', key: 'c' }), card);
  await flush_docs(cache, [card, doc_of('list', 'l', [{ kind: 'card', key: 'c' }])]);
  await flush_docs(cache, [doc_of('list', 'l', [])]);
  assert.deepEqual([...db.tables.docs.keys()].sort(), ['card/c', 'list/l']);
});

test('a dropped member is removed when no reader holds it, or it is held only as cached or not yet live', async () => {
  const card = doc_of('card', 'c');
  const cases = [
    { holds: 1, facts: { cached: true } },
    { holds: 1, facts: { live: false, version: null, data: undefined } },
    { holds: 0, facts: {} },
  ];
  for (const { holds, facts } of cases) {
    const db = memory_db();
    const cache = cache_over(db).attach(link_as('u1', holds));
    await flush_docs(cache, [card, doc_of('list', 'l', [{ kind: 'card', key: 'c' }])]);
    assert.deepEqual([...db.tables.docs.keys()].sort(), ['card/c', 'list/l']);
    cache.store.docs.set(doc_id({ kind: 'card', key: 'c' }), { ...card, ...facts });
    await flush_docs(cache, [doc_of('list', 'l', [])]);
    assert.deepEqual([...db.tables.docs.keys()], ['list/l'], JSON.stringify({ holds, facts }));
    assert.deepEqual([...db.tables.meta.keys()], ['list/l'], JSON.stringify({ holds, facts }));
  }
});

test('attach flushes at once when the page is hidden or left', async (t) => {
  const page = new EventTarget();
  const shown = { visibilityState: 'visible' };
  globalThis.addEventListener = page.addEventListener.bind(page);
  globalThis.removeEventListener = page.removeEventListener.bind(page);
  globalThis.document = shown;
  t.after(() => {
    delete globalThis.addEventListener;
    delete globalThis.removeEventListener;
    delete globalThis.document;
  });
  for (const type of ['visibilitychange', 'pagehide']) {
    const db = memory_db();
    const cache = cache_over(db);
    cache.flush_ms = 60_000;
    const link = link_as('u1');
    cache.attach(link);
    link.on_doc(doc_of('card', 'c'));
    shown.visibilityState = 'visible';
    page.dispatchEvent(new Event('visibilitychange'));
    await cache.flushing;
    assert.equal(db.tables.docs.size, 0, 'a visible page waits for the timer');
    shown.visibilityState = 'hidden';
    page.dispatchEvent(new Event(type));
    await cache.flushing;
    assert.deepEqual([...db.tables.docs.keys()], ['card/c'], type);
    cache.close();
  }
});

test('an older page whose database a newer one upgrades closes it and writes nothing more', async () => {
  const db = memory_db();
  const cache = await Cache.open({ store: { docs: new Map() }, build: 'b1', user: 'u1', idb: idb_of(db) });
  db.onversionchange();
  await assert.rejects(flush_docs(cache, [doc_of('card', 'c')]), { name: 'InvalidStateError' });
  assert.equal(db.tables.docs.size, 0);
});
