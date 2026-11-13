// The link client against real hubs: gad/hub.mjs in memory, and served over
// gad/ws.mjs to Node's own WebSocket client (the browser's API). Two tab stores
// see the same source changes, the transport faults of the protocol's matrix
// recover, and an upgrade with requests in flight loses nothing.
import assert from 'node:assert/strict';
import http from 'node:http';
import { afterEach, describe, it } from 'node:test';
import { Doc, Store } from '../gad/doc.mjs';
import { Hub, Source } from '../gad/hub.mjs';
import { attach } from '../gad/hub-ws.mjs';
import { Link, websocket_transport } from '../gad/link.mjs';
import { in_memory, until } from './support/link.mjs';

class Board extends Doc { static kind = 'board'; }

const links = [];
afterEach(() => { for (const l of links.splice(0)) l.stop(); });

// A tab: a store with its link over `transport`, holding board b.
function tab(transport, { hold = ['b'], cache } = {}) {
  const store = new Store().register(Board);
  const link = new Link({ store, transport, retry_ms: 1 });
  links.push(link);
  if (cache) link.restore(cache);
  link.start();
  const docs = Object.fromEntries(hold.map((k) => [k, store.peek('board', k)]));
  for (const d of Object.values(docs)) link.sub(d);
  return { store, link, ...docs, docs };
}

function world_of({ docs = [{ kind: 'board', key: 'b', data: { n: 0 } }], actions } = {}) {
  const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['board'], docs, actions });
  let hub = new Hub({ ver_base: 'H1', sources: [source], auto: true });
  return { source, hub: () => hub, swap: (ver_base) => (hub = new Hub({ ver_base, sources: [source], auto: true })) };
}

const live = (doc) => doc.live && !doc.cached && doc.data !== undefined;
const n_is = (doc, n) => () => doc.data?.n === n && live(doc);

describe('links on the in-memory hub', () => {
  it('two tab stores receive the same source changes, and each other\'s actions', async () => {
    const w = world_of();
    const ann = tab(in_memory(w.hub).transport);
    const bo = tab(in_memory(w.hub, { actor: 'user:bo' }).transport);
    await until(() => live(ann.b) && live(bo.b), 'both subscribed');
    w.source.commit([{ kind: 'board', key: 'b', patch: { n: 1 } }]);
    await until(() => n_is(ann.b, 1)() && n_is(bo.b, 1)(), 'the commit in both');
    await ann.b.action('set', { n: 2 });
    assert.equal(ann.b.data.n, 2, 'the job cleared with the effect shown');
    await until(n_is(bo.b, 2), 'ann\'s action in bo\'s tab');
    assert.deepEqual([ann.b.acknowledged, bo.b.acknowledged], [true, false], 'a surprise only for bo');
  });

  it('recovers a dropped tx by resuming, and ignores a duplicate and a reorder', async () => {
    const w = world_of();
    const { transport, conns } = in_memory(w.hub);
    const t = tab(transport);
    await until(() => live(t.b), 'subscribed');
    const commit = (n) => w.source.commit([{ kind: 'board', key: 'b', patch: { n } }]);
    conns[0].fault('drop'); commit(1); commit(2);
    await until(n_is(t.b, 2), 'the resumed doc');
    conns[0].fault('duplicate'); commit(3);
    conns[0].fault('reorder'); commit(4); commit(5);
    await until(n_is(t.b, 5), 'the last commit');
    commit(6);
    await until(n_is(t.b, 6), 'later commits still apply');
    assert.deepEqual(t.link.resync, []);
    assert.deepEqual(t.link.resent, []);
  });

  it('takes a source restart: docs it re-sends apply under the new ver_base', async () => {
    const w = world_of({ docs: [{ kind: 'board', key: 'b', data: { n: 0 } }, { kind: 'board', key: 'c', data: { n: 0 } }] });
    const t = tab(in_memory(w.hub).transport, { hold: ['b', 'c'] });
    await until(() => live(t.b) && live(t.c), 'subscribed');
    w.source.restart('B');
    await until(() => t.b.version.ver_base === 'B' && t.c.version.ver_base === 'B', 'both re-sent');
    assert.deepEqual([t.b.cached, t.c.cached], [false, false]);
    w.source.commit([{ kind: 'board', key: 'c', patch: { n: 7 } }]);
    await until(n_is(t.c, 7), 'a patch under the new ver_base');
  });

  it('survives a hub restart: resumes what it held and resends every request, running an action once', async () => {
    let release;
    let runs = 0;
    const gate = new Promise((r) => { release = r; });
    const w = world_of({ actions: { board: { async slow(_, tx) { runs++; await gate; tx.set(this, { n: 9 }); return 'slow'; } } } });
    const t = tab(in_memory(w.hub).transport);
    await until(() => live(t.b), 'subscribed');
    const slow = t.b.action('slow', {});
    await new Promise((r) => setTimeout(r, 5));
    const dry = t.link.method(t.b, 'set', { n: 3, dry_run: true }, { version: null }); // queued behind slow at the hub
    await new Promise((r) => setTimeout(r, 5));
    const old = w.hub();
    w.swap('H2');
    for (const c of [...old.conns]) old.close(c, { code: 1006 });
    await until(() => live(t.b), 'resumed on the new hub');
    release();
    assert.equal(await slow, 'slow', 'the resent action waited for the run already going');
    assert.equal((await dry).versions.length, 0, 'the dry run answered on the new hub');
    assert.equal(runs, 1, 'its req kept it from running twice');
    await until(n_is(t.b, 9), 'its effect');
    assert.equal(t.link.resent.length, 2);
  });

  it('resends an action still in transit when the hub stops, and it runs once on the new hub', async () => {
    let runs = 0;
    const w = world_of({ actions: { board: { set(params, tx) { runs++; tx.set(this, params); return 'set'; } } } });
    const t = tab(in_memory(w.hub).transport);
    await until(() => live(t.b), 'subscribed');
    const set = t.link.method(t.b, 'set', { n: 5 }, { version: null }); // on the wire, not yet at the hub
    const old = w.hub();
    w.swap('H2');
    const stopped = old.stop({ timeout: 2000 }); // the idle connection closes at once
    assert.deepEqual(await stopped, { forced: [] });
    assert.deepEqual(await set, { result: 'set', versions: [{ owner: 'r1', ver_base: 'A', ver_g: 2 }] });
    assert.equal(runs, 1);
    await until(n_is(t.b, 5), 'its effect');
    assert.equal(t.link.resent.length, 1, 'sent again, never reported uncertain');
  });

  it('replaces a cache from an old ver_base with fresh data, never confirming it unchanged', async () => {
    const w = world_of({ docs: [{ kind: 'board', key: 'b', data: { name: 'Main' } }] });
    const t = tab(in_memory(w.hub).transport, { cache: [{ kind: 'board', key: 'b', owner: 'r1', version: { ver_base: 'old', ver_g: 90 }, data: { name: 'Old' } }] });
    assert.deepEqual([t.b.data, t.b.cached], [{ name: 'Old' }, true]);
    await until(() => live(t.b), 'confirmed');
    assert.deepEqual([t.b.data, t.b.version], [{ name: 'Main' }, { ver_base: 'A', ver_g: 1 }]);
  });

  it('moves to a new hub on offline while the old one finishes an action in flight', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const w = world_of({ actions: { board: { async hold(_, tx) { await gate; tx.set(this, { held: true }); return 'done'; } } } });
    const t = tab(in_memory(w.hub).transport);
    await until(() => live(t.b), 'subscribed');
    const held = t.b.action('hold', {});
    await new Promise((r) => setTimeout(r, 5));
    const old = w.hub();
    w.swap('H2');
    const stopped = old.stop({ timeout: 2000 });
    await until(() => t.link.conns.length === 2 && t.link.current.welcomed, 'the new connection beside the old');
    const flux = t.link.flux(t.b, 'name', 'x');
    await flux;
    release();
    assert.equal(await held, 'done');
    assert.equal(t.b.data.held, true, 'the effect is shown when the job clears');
    assert.deepEqual(await stopped, { forced: [] });
    assert.deepEqual([t.link.resent, t.store.net.link], [[], 'up']);
  });
});

describe('links over WebSocket', () => {
  it('two stores and an upgrade with an action in flight, over Node\'s WebSocket client', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['board'], docs: [{ kind: 'board', key: 'b', data: { n: 0 } }],
      actions: { board: { async hold(_, tx) { await gate; tx.set(this, { held: true }); return 'done'; } } } });
    const server = http.createServer((req, res) => res.end());
    const old_hub = new Hub({ ver_base: 'H1', sources: [source], auto: true });
    const next_hub = new Hub({ ver_base: 'H2', sources: [source], auto: true });
    const old_ws = attach(server, old_hub, { path: '/gad', actor_of: () => 'user:ann' });
    attach(server, next_hub, { path: '/gad-next', actor_of: () => 'user:ann' });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    let path = '/gad';
    const transport = (h) => websocket_transport(`ws://127.0.0.1:${server.address().port}${path}`)(h);
    try {
      const ann = tab(transport);
      const bo = tab(transport);
      await until(() => live(ann.b) && live(bo.b), 'both subscribed', 5000);
      await ann.b.action('set', { n: 1 });
      await until(n_is(bo.b, 1), 'ann\'s action in bo\'s tab', 5000);
      const held = ann.b.action('hold', {});
      await new Promise((r) => setTimeout(r, 20));
      path = '/gad-next';
      const stopped = old_ws.stop({ timeout: 3000 });
      await until(() => ann.link.conns.length === 2 && ann.link.current.welcomed, 'ann on two connections', 5000);
      // bo had no jobs, so the old hub closed its connection at once: its doc is
      // cached until the resume on the new hub confirms it (rule 14).
      await until(() => live(bo.b), 'bo resumed on the new hub', 5000);
      await bo.b.action('set', { n: 2 });
      await until(n_is(ann.b, 2), 'bo\'s action, from the new hub, in ann\'s tab', 5000);
      release();
      assert.equal(await held, 'done');
      assert.equal(ann.b.data.held, true);
      assert.deepEqual(await stopped, { forced: [], destroyed: 0 });
      assert.deepEqual([ann.link.resent, bo.link.resent], [[], []]);
    } finally {
      for (const l of links.splice(0)) l.stop();
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    }
  });
});
