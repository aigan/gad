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
import { Link, RETRIES } from '../gad/link.mjs';
import { scripted, until } from './support/link.mjs';

// The IndexedDB calls a flush and a restore make, over Maps. The first
// `failing_puts` put requests fail as IndexedDB fails them, with a
// `failure_name` error (over quota unless a test names another): the error event
// reaches the transaction while its `error` is still null, its other requests
// end in AbortError, and only the abort sets `error`. A test may set
// `failing_puts` again once it has stored what it starts from.
function memory_db({ failing_puts = 0, failure_name = 'QuotaExceededError', on_meta_get = () => {} } = {}) {
  const tables = { docs: new Map(), meta: new Map(), stream: new Map() };
  let closed = false;
  const db = {
    tables,
    failing_puts,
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
        get: (id) => {
          if (map === tables.meta) on_meta_get();
          return request(map.get(id));
        },
        getAll: () => request([...map.values()]),
        getAllKeys: () => request([...map.keys()]),
        put: (value) => {
          if (db.failing_puts > 0) {
            db.failing_puts--;
            queueMicrotask(() => {
              failure = new DOMException('put failed', failure_name);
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
  return db;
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

test('a cache needs both build and user before it opens IndexedDB', async () => {
  const idb = { open() { assert.fail('opened IndexedDB with an incomplete scope'); } };
  for (const scope of [{ build: 'b1' }, { user: 'ann' }]) {
    await assert.rejects(Cache.open({ store: new Store(), idb, ...scope }), TypeError);
    assert.throws(() => new Cache({ db: memory_db(), store: new Store(), ...scope }), TypeError);
    assert.throws(() => scope_of(scope), TypeError);
  }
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
// A link as the cache reads it, welcomed as `actor`, with `holds` readers of each doc.
const link_as = (actor, holds = 0) => ({ actor, owner_of: () => null, holding: () => ({ holds }) });
// A cache with its user's link, unless a test attaches another.
const cache_over = (db, more = {}) => {
  const cache = new Cache({ db, store: { docs: new Map() }, build: 'b1', user: 'u1', max_bytes: 10_000, tier: () => 0, flush_ms: 0, ...more });
  cache.link = link_as(cache.user);
  return cache;
};
// A page's store, link and cache over `db`, with `Kinds` registered.
const tab_over = (db, ...Kinds) => {
  const store = new Store();
  for (const Kind of Kinds) store.register(Kind);
  const { transport, conns } = scripted();
  const link = new Link({ store, transport, wait: () => 0 });
  return { store, link, conns, cache: cache_over(db, { store }) };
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
  for (const doc of docs) cache.mark(doc, cache.link?.actor ?? null);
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

test('a write that fails for another reason than quota rejects the flush and keeps the budget', async () => {
  const db = memory_db({ failing_puts: 1, failure_name: 'DataError' });
  const cache = cache_over(db);
  await assert.rejects(flush_docs(cache, [doc_of('card', 'c')]), { name: 'DataError' });
  assert.equal(cache.max_bytes, 10_000);
  assert.equal(db.tables.docs.size, 0);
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

test('a removal whose write fails is not replaced by another actor\'s mark made during it', async () => {
  let during;
  const db = memory_db({ on_meta_get: () => { const run = during; during = undefined; run?.(); } });
  const cache = cache_over(db, { flush_ms: 60_000 });
  const card = doc_of('card', 'gone');
  await flush_docs(cache, [card]);
  db.failing_puts = 4; // both puts, of the write and of its retry
  during = () => cache.mark({ ...card, data: { key: 'theirs' } }, 'u2');
  await assert.rejects(flush_docs(cache, [{ ...card, gone: true }, doc_of('card', 'new')]), { name: 'QuotaExceededError' });
  await cache.flush();
  assert.deepEqual([...db.tables.docs.keys()], ['card/new']);
  assert.deepEqual([...db.tables.meta.keys()], ['card/new']);
});

test('a newer mark made during a failing write is what the next flush stores', async () => {
  let during;
  const db = memory_db({ on_meta_get: () => { const run = during; during = undefined; run?.(); } });
  const cache = cache_over(db, { flush_ms: 60_000 });
  const card = doc_of('card', 'c');
  db.failing_puts = 4; // both puts, of the write and of its retry
  during = () => cache.mark({ ...card, data: { key: 'newer' } }, 'u1');
  await assert.rejects(flush_docs(cache, [card]), { name: 'QuotaExceededError' });
  await cache.flush();
  assert.deepEqual(db.tables.docs.get('card/c').data, { key: 'newer' });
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

test('a gone doc leaves another user\'s entry and its stream parts stored', async () => {
  const db = memory_db();
  await flush_docs(cache_over(db, { user: 'u2' }), [log_doc(stream_of(['a']))]);
  const stored = structuredClone(db.tables);
  await flush_docs(cache_over(db), [log_doc(null, { gone: true })]);
  assert.deepEqual(db.tables, stored);
});

test('open keeps the stream parts of its own build and user, also under a key that holds a newline', async () => {
  const db = memory_db();
  const cache = cache_over(db);
  for (const key of ['l', 'a\nb']) {
    await flush_docs(cache, [log_doc(stream_of(['a']), { key })]);
    await flush_docs(cache, [log_doc(stream_of(['a', 'b']), { key })]);
  }
  const stored = structuredClone(db.tables.stream);
  assert.equal(stored.size, 4);
  await Cache.open({ store: { docs: new Map() }, build: 'b1', user: 'u1', idb: idb_of(db) });
  assert.deepEqual(db.tables.stream, stored);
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
  before.link.actor = 'u1'; // as its welcome would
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
  assert.equal(after.link.model(card).owner, 'o1');
  assert.equal(after.link.model(list).owner, 'o2');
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
  cache.mark(doc_of('card', 'a'), 'u1');
  cache.mark(doc_of('card', 'b'), 'u1');
  t.mock.timers.tick(249);
  await cache.flushing;
  assert.equal(transaction.mock.callCount(), 0);
  t.mock.timers.tick(1);
  await cache.flushing;
  assert.deepEqual([...db.tables.docs.keys()], ['card/a', 'card/b']);
  assert.equal(transaction.mock.callCount(), 1);
  cache.mark(doc_of('card', 'c'), 'u1');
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

for (const refusal of ['not_found', 'denied']) {
  test(`a restored doc whose resume is answered ${refusal} leaves storage with its stream`, async () => {
    class Board extends Doc { static kind = 'board'; }
    const db = memory_db();
    const owned = { scope: scope_of({ build: 'b1', user: 'u1' }), owner: 'r1' };
    seed(db, [entry('board', 'b', owned), entry('board', 'kept', owned)]);
    db.tables.meta.get('board/b').stream = { id: 's', at: 0, end: 1, count: 1, parts: 1, size: 1 };
    db.tables.stream.set('board/b\n0', { part: 'board/b\n0', items: ['x'] });
    const { store, link, conns, cache } = tab_over(db, Board);
    cache.attach(link);
    assert.deepEqual((await cache.restore(link)).restored, ['board/b', 'board/kept']);
    link.sub(store.peek('board', 'b'));
    link.start();
    conns[0].deliver({ type: 'welcome', ver_base: 'A', build: 'b1', actor: 'u1' });
    const { id } = conns[0].sent.find((m) => m.type === 'sub');
    conns[0].deliver({ type: 'nosub', id, error: { class: refusal, why: 'no board b for u1' } });
    await cache.flush();
    link.stop();
    assert.equal(db.tables.stream.size, 0);
    const next = tab_over(db, Board);
    assert.deepEqual((await next.cache.restore(next.link)).restored, ['board/kept']);
  });
}

test('a denied or not_found action, a transient refusal and a lost connection keep the stored copy', async () => {
  class Board extends Doc { static kind = 'board'; }
  const db = memory_db();
  const card = doc_of('card', 'c');
  const action_cache = cache_over(db);
  await flush_docs(action_cache, [card]);
  for (const error_class of ['denied', 'not_found']) {
    await flush_docs(action_cache, [{ ...card, error: { class: error_class, why: 'action refused', from: 'action' } }]);
    assert.deepEqual([...db.tables.docs.keys()], ['card/c'], error_class);
  }

  seed(db, [entry('board', 'b', { scope: scope_of({ build: 'b1', user: 'u1' }), owner: 'r1' })]);
  const { store, link, conns, cache } = tab_over(db, Board);
  cache.attach(link);
  await cache.restore(link);
  const board = store.peek('board', 'b');
  link.sub(board);
  link.start();
  conns[0].deliver({ type: 'welcome', ver_base: 'A', build: 'b1', actor: 'u1' });
  const subs = () => conns[0].sent.filter((m) => m.type === 'sub');
  for (let tries = 0; tries <= RETRIES; tries++) {
    await until(() => subs().length > tries, 'the sub sent again');
    conns[0].deliver({ type: 'nosub', id: subs()[tries].id, error: { class: 'transient', why: 'busy' } });
  }
  assert.equal(board.error.class, 'transient');
  conns[0].close();
  cache.mark(board, link.actor);
  await cache.flush();
  link.stop();
  assert.ok(db.tables.docs.has('board/b'));
});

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

function linked_cache(db, t) {
  class Card extends Doc { static kind = 'card'; }
  const store = new Store().register(Card);
  const { transport, conns } = scripted();
  const link = new Link({ store, transport });
  const cache = cache_over(db, { store }).attach(link);
  link.start();
  t.after(() => { link.stop(); cache.close(); });
  const welcome = (conn, actor) => conn.deliver({ type: 'welcome', build: 'b1', ver_base: 'A', actor });
  const publish = (conn, ver_g, fields) => conn.deliver({ type: 'tx', owner: 'o', ver_base: 'A', ver_g,
    changes: [{ kind: 'card', key: 'c', ...fields }] });
  return { cache, conns, welcome, publish };
}

test('a write only takes data confirmed for its user even if a doc changes during the IndexedDB read', async (t) => {
  let handover;
  const db = memory_db({ on_meta_get: () => { const run = handover; handover = undefined; run?.(); } });
  const { cache, conns, welcome, publish } = linked_cache(db, t);
  welcome(conns[0], 'u1');
  publish(conns[0], 1, { data: { n: 1 } });
  handover = () => {
    conns[0].deliver({ type: 'offline' });
    welcome(conns[1], 'u2');
    publish(conns[1], 2, { data: { n: 2 } });
  };
  await cache.flush();
  assert.notEqual(db.tables.docs.get('card/c')?.data.n, 2);
});

test('a draining connection cannot write under the new connection\'s actor', async (t) => {
  const db = memory_db();
  const { cache, conns, welcome, publish } = linked_cache(db, t);
  welcome(conns[0], 'u2');
  conns[0].deliver({ type: 'offline' });
  welcome(conns[1], 'u1');
  publish(conns[0], 1, { data: { private: true } });
  await cache.flush();
  assert.equal(db.tables.docs.size, 0);
  publish(conns[1], 2, { patch: { n: 2 }, base: 1 });
  await cache.flush();
  assert.equal(db.tables.docs.size, 0, 'a patch still holds data from the earlier actor');
  publish(conns[1], 3, { data: { n: 3 } });
  await cache.flush();
  assert.deepEqual(db.tables.docs.get('card/c').data, { n: 3 });
});

test('a confirmed deletion survives a switch of actors before or during its flush', async (t) => {
  for (const when of ['before', 'before, with a newer report', 'during']) {
    let handover;
    const db = memory_db({ on_meta_get: () => { const run = handover; handover = undefined; run?.(); } });
    const { cache, conns, welcome, publish } = linked_cache(db, t);
    welcome(conns[0], 'u1');
    publish(conns[0], 1, { data: { n: 1 } });
    await cache.flush();
    assert.equal(db.tables.docs.size, 1, when);
    publish(conns[0], 2, { gone: true });
    const hand_over = () => {
      conns[0].deliver({ type: 'offline' });
      welcome(conns[1], 'u2');
      if (when === 'before, with a newer report') publish(conns[1], 3, { data: { n: 3 } });
    };
    if (when === 'during') handover = hand_over;
    else hand_over();
    await cache.flush();
    assert.equal(db.tables.docs.size, 0, when);
    assert.equal(db.tables.meta.size, 0, when);
  }
});

test('a cache with no link, or one not yet welcomed, writes nothing', async () => {
  for (const link of [null, link_as(null)]) {
    const db = memory_db();
    const cache = cache_over(db);
    cache.link = link;
    await flush_docs(cache, [doc_of('card', 'c')]);
    assert.equal(db.tables.docs.size, 0, JSON.stringify(link));
  }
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

test('a held dropped member is not rewritten under another actor during a removal', async () => {
  const db = memory_db();
  const cache = cache_over(db);
  cache.link = link_as('u1', 1);
  const card = doc_of('card', 'c');
  const list = doc_of('list', 'l', [{ kind: 'card', key: 'c' }]);
  await flush_docs(cache, [card, list]);
  cache.mark({ ...list, gone: true }, 'u1');
  cache.link.actor = 'u2';
  const theirs = { ...card, data: { key: 'theirs' } };
  cache.store.docs.set(doc_id({ kind: 'card', key: 'c' }), theirs);
  cache.mark(theirs, 'u2');
  await cache.flush();
  assert.deepEqual([...db.tables.docs.keys()], ['card/c']);
  assert.deepEqual(db.tables.docs.get('card/c').data, card.data);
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
    try {
      cache.flush_ms = 60_000;
      const link = link_as('u1');
      cache.attach(link);
      link.on_doc(doc_of('card', 'c'), link.actor);
      shown.visibilityState = 'visible';
      page.dispatchEvent(new Event('visibilitychange'));
      await cache.flushing;
      assert.equal(db.tables.docs.size, 0, 'a visible page waits for the timer');
      shown.visibilityState = 'hidden';
      page.dispatchEvent(new Event(type));
      await cache.flushing;
      assert.deepEqual([...db.tables.docs.keys()], ['card/c'], type);
    } finally {
      cache.close();
    }
  }
});

test('a closed cache drops its timer and listeners, takes no more docs and closes its database', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = new EventTarget();
  globalThis.addEventListener = page.addEventListener.bind(page);
  globalThis.removeEventListener = page.removeEventListener.bind(page);
  globalThis.document = { visibilityState: 'hidden' };
  t.after(() => {
    delete globalThis.addEventListener;
    delete globalThis.removeEventListener;
    delete globalThis.document;
  });
  const db = memory_db();
  const transaction = t.mock.method(db, 'transaction');
  const link = link_as('u1');
  const cache = cache_over(db, { flush_ms: 250 }).attach(link);
  link.on_doc(doc_of('card', 'pending'), link.actor);
  cache.close();
  t.mock.timers.tick(250);
  for (const type of ['visibilitychange', 'pagehide']) page.dispatchEvent(new Event(type));
  await cache.flushing;
  assert.equal(transaction.mock.callCount(), 0);
  await assert.rejects(cache.flush(), { name: 'InvalidStateError' });
  link.on_doc(doc_of('card', 'late'), link.actor);
  t.mock.timers.tick(250);
  await cache.flushing;
  assert.equal(transaction.mock.callCount(), 1, 'only the flush asked for');
  assert.equal(db.tables.docs.size, 0);
});

test('an older page whose database a newer one upgrades closes it and writes nothing more', async () => {
  const db = memory_db();
  const cache = await Cache.open({ store: { docs: new Map() }, build: 'b1', user: 'u1', idb: idb_of(db) });
  cache.attach(link_as('u1'));
  db.onversionchange();
  await assert.rejects(flush_docs(cache, [doc_of('card', 'c')]), { name: 'InvalidStateError' });
  assert.equal(db.tables.docs.size, 0);
});
