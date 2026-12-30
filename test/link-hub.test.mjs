// The link client against real hubs: gad/hub.mjs in memory, and served over
// gad/ws.mjs to Node's own WebSocket client (the browser's API). Two tab stores
// see the same source changes, the transport faults of the protocol's matrix
// recover, and an upgrade with requests in flight loses nothing. A collection
// is drawn through Store, Link and Hub with its members on two owners, a held
// referent is resumed before the doc that names it, a doc a stopping hub
// answered is resumed on the next one, a doc read, left and read again while
// its source still loads it ends subscribed, a request slower than the silence
// limit keeps its connection while the hub says `working`, and the
// conversation each tab had is replayed through the reference replayer.
import { performance } from 'node:perf_hooks';
import { setImmediate as nextTurn } from 'node:timers/promises';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, it } from 'node:test';
import { Collection } from '../gad/collection.mjs';
import { Doc, can_act, relations_of } from '../gad/doc.mjs';
import { Store } from '../gad/store.mjs';
import { detached, world } from '../gad/engine.mjs';
import { Hub, Source } from '../gad/hub.mjs';
import { RemoteSource, decode, encode } from '../gad/hub-source.mjs';
import { attach } from '../gad/hub-ws.mjs';
import { MAX_TIMER_MS } from '../gad/wire.mjs';
import { Link, websocket_transport } from '../gad/link.mjs';
import { track, settled } from '../gad/track.mjs';
import { replay } from '../protocol/replay.mjs';
import { stand_in } from './support/host.mjs';
import { listen, raw, serve_hub } from './support/ws.mjs';
import { in_memory, subscribed_of, until, within } from './support/link.mjs';

// @tt-exercises gad/memory-source.mjs, gad/hub-stream.mjs

class Board extends Doc { static kind = 'board'; }
class Card extends Doc { static kind = 'card'; static relations = { job: { kind: 'job' } }; }
class Job extends Doc { static kind = 'job'; }
class Cards extends Collection { static kind = 'cards'; }
class Jobs extends Collection { static kind = 'jobs'; }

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

// A kind's handler that lets every actor run every action: each source names its kinds' handlers itself.
const open = () => true;

function world_of({ docs = [{ kind: 'board', key: 'b', data: { n: 0 } }], actions, authorize = { board: open } } = {}) {
  const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['board'], docs, actions, authorize });
  let hub = new Hub({ ver_base: 'H1', sources: [source], auto: true });
  return { source, hub: () => hub, swap: (ver_base) => (hub = new Hub({ ver_base, sources: [source], auto: true })) };
}

const live = (doc) => doc.live && !doc.cached && doc.data !== undefined;
const n_is = (doc, n) => () => doc.data?.n === n && live(doc);

async function simultaneous(hub, commit) {
  const [one, two] = [tab(in_memory(hub).transport), tab(in_memory(hub).transport)];
  await until(() => live(one.b) && live(two.b), 'both subscribed');
  const mark = { name: { by: 'user:ann', value: 'Ma' } };
  const views = () => [one.b.flux, two.b.flux];
  await one.link.flux(one.b, { field: 'name', value: 'Ma' });
  await until(() => two.b.flux.name, 'the mark in the second tab');
  const version = two.b.version;
  assert.deepEqual(views(), [{}, mark]);
  await two.link.flux(two.b, { field: 'name', value: 'Ma' });
  await nextTurn();
  assert.deepEqual(views(), [mark, mark]);
  await one.link.unflux(one.b, 'name');
  await nextTurn();
  assert.deepEqual(views(), [mark, {}]);
  await one.link.flux(one.b, { field: 'name', value: 'Ma' });
  await one.link.unflux(one.b, 'name');
  await nextTurn();
  assert.deepEqual(views(), [mark, {}]);
  assert.deepEqual([one.b.version, two.b.version], [version, version]);
  commit();
  await until(() => n_is(one.b, 1)() && n_is(two.b, 1)(), 'the next commit in both');
  assert.deepEqual(views(), [mark, {}]);
  await two.link.unflux(two.b, 'name');
  await nextTurn();
  assert.deepEqual(views(), [{}, {}]);
}

describe('a staged save beside another tab’s edit', () => {
  it('is refused until the change is acknowledged, and then writes only the staged field', async () => {
    const w = world_of({ docs: [{ kind: 'board', key: 'b', data: { a: 0, b: 0 } }] });
    const ann = tab(in_memory(w.hub).transport);
    const bo = tab(in_memory(w.hub, { actor: 'user:bo' }).transport);
    await until(() => live(ann.b) && live(bo.b), 'both tabs');
    ann.b.stage({ a: 1 });
    await bo.b.action('set', { b: 5 });
    await until(() => ann.b.data.b === 5, 'bo’s change');
    await assert.rejects(ann.b.save(), (e) => e.class === 'denied' && e.why === 'stale version');
    assert.deepEqual([w.source.view('board', 'b').data, ann.b.doc_new], [{ a: 0, b: 5 }, { a: 1 }]);
    ann.b.acknowledge();
    await ann.b.save();
    assert.deepEqual(w.source.view('board', 'b').data, { a: 1, b: 5 });
  });
});

describe('member delivery on a collection request that still stands', () => {
  for (const state of ['missing', 'gone']) for (const eager of [true, false]) {
    it(`switches from ${eager ? 'eager to collection-only' : 'collection-only to eager'} while the page is ${state}`, async () => {
      const gate = Promise.withResolvers();
      const page = { kind: 'cards', key: 'page' };
      const row = { kind: 'card', key: 'a' };
      let loads = 0;
      const source = new Source({ owner: 'r', ver_base: 'A', ver_g: 1, kinds: ['cards', 'card'],
        docs: [{ ...row, data: { n: 1 } }, ...(state === 'gone' ? [{ ...page, data: {}, members: [] }] : [])],
        load: () => { if (++loads === 1 && state === 'missing') return gate.promise; },
      });
      const hub = new Hub({ ver_base: 'H', sources: [source], auto: true });
      const { transport, conns } = in_memory(() => hub);
      const store = new Store().register(Cards, Card);
      const link = new Link({ store, transport }).start();
      links.push(link);
      const doc = store.peek(Cards, page.key);
      const first = store.watch_collection(doc, { push_members: eager });
      if (state === 'gone') {
        await until(() => doc.live && !link.open.size);
        source.commit([{ ...page, gone: true }]);
        await until(() => doc.gone);
      } else await until(() => loads === 1);
      const last = store.watch_collection(doc, { push_members: !eager });
      first();
      gate.resolve();
      await until(() => loads === 2 && !link.open.size, 'the standing request taking the new mode');
      source.commit([{ ...page, data: { current: true }, members: [row] }]);
      await until(() => doc.data?.current);
      assert.deepEqual(doc.members, [row]);
      assert.equal(subscribed_of(conns[0], ['card/a']).length, eager ? 0 : 1);
      assert.equal(store.peek(Card, row.key).data?.n, eager ? undefined : 1);
      last();
      await until(() => !hub.demand('cards', 'page').length, 'the final release');
    });
  }
});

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

  it('keeps both edits of the same field until each tab ends its own', async () => {
    const w = world_of();
    await simultaneous(w.hub, () => w.source.commit([{ kind: 'board', key: 'b', patch: { n: 1 } }]));
  });

  it('refreshes the other edit after an unchanged resume', async () => {
    const w = world_of();
    const at = in_memory(w.hub);
    const one = tab(at.transport);
    const two = tab(in_memory(w.hub).transport);
    await until(() => live(one.b) && live(two.b), 'both tabs');
    await one.link.flux(one.b, { field: 'name', value: 'Ma' });
    await two.link.flux(two.b, { field: 'name', value: 'Ma' });
    await until(() => one.b.flux.name && two.b.flux.name, 'both editing');
    w.hub().close(at.conns[0], { code: 1006 });
    await two.link.unflux(two.b, 'name');
    await until(() => at.conns.length === 2 && live(one.b), 'first tab resumed');
    await nextTurn();
    assert.deepEqual(one.b.flux, {});
    assert.equal(two.b.flux.name.value, 'Ma');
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

  it('shows a refusal by a source with no handler for the kind as the action\'s own error, and the doc stays usable', async () => {
    const w = world_of({ authorize: {} });
    const t = tab(in_memory(w.hub).transport);
    await until(() => live(t.b), 'subscribed');
    await assert.rejects(t.b.action('set', { n: 5 }), (e) => e.class === 'denied' && e.why === 'no handler allows board.set' && e.from === 'action');
    assert.deepEqual([t.b.data.n, t.b.lock_reason, live(t.b), w.source.ver_g], [0, '', true, 1], 'nothing changed, and a refused action locks nothing');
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
    const dry = await t.link.method(t.b, 'set', { n: 3, dry_run: true }, { version: null });
    assert.equal(dry.versions.length, 0, 'a dry run sent behind the slow action is answered while it runs');
    const old = w.hub();
    w.swap('H2');
    for (const c of [...old.conns]) old.close(c, { code: 1006 });
    await until(() => live(t.b), 'resumed on the new hub');
    release();
    assert.equal(await slow, 'slow', 'the resent action waited for the run already going');
    assert.equal(runs, 1, 'its req kept it from running twice');
    await until(n_is(t.b, 9), 'its effect');
  });

  it('keeps what a tab read when the hub starts again and cannot read the doc, until it can', async () => {
    const why = { why: 'its source is away' };
    const make = (ver_base, docs) => {
      const source = new Source({ owner: 'r1', ver_base, ver_g: 1, kinds: ['board'], docs });
      return { source, hub: new Hub({ ver_base: `H-${ver_base}`, sources: [source], auto: true }) };
    };
    let now = make('A', [{ kind: 'board', key: 'b', data: { n: 1 } }]);
    const t = tab(in_memory(() => now.hub).transport);
    await until(() => live(t.b), 'read');
    const old = now.hub;
    now = make('B', [{ kind: 'board', key: 'b', not_live: why }, { kind: 'board', key: 'c', not_live: why }]);
    for (const c of [...old.conns]) old.close(c, { code: 1006 });
    await until(() => t.b.not_live && t.link.resync.length === 0, 'the resume answered');
    const c = t.store.peek('board', 'c');
    t.link.sub(c);
    await until(() => c.not_live && c.live, 'the fresh sub answered');
    assert.deepEqual([t.b.data, t.b.cached, t.b.live, t.b.version.ver_base, t.b.stale_reason, t.b.state], [{ n: 1 }, true, false, 'A', why.why, 'normal']);
    assert.deepEqual([c.data, c.state], [undefined, 'unavailable']);
    now.source.commit([{ kind: 'board', key: 'b', data: {}, not_live: null }, { kind: 'board', key: 'c', data: { n: 2 }, not_live: null }]);
    await until(() => live(t.b) && live(c), 'read again');
    assert.deepEqual([t.b.data, t.b.not_live, t.b.stale, c.data, c.not_live, c.state], [{}, null, false, { n: 2 }, null, 'normal'],
      'a real empty payload replaces what was held');
    now.source.commit([{ kind: 'board', key: 'b', gone: true }]);
    await until(() => t.b.gone, 'gone');
    assert.equal(t.b.state, 'deleted');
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
  });

  it('a tab closed as a slow reader resumes the current doc, and its action in flight runs once', async () => {
    let release;
    let runs = 0;
    const gate = new Promise((r) => { release = r; });
    const w = world_of({ actions: { board: { async slow(_, tx) { runs++; await gate; tx.set(this, { n: 9 }); return 'slow'; } } } });
    let unsent = 0;
    const { transport, conns } = in_memory(w.hub, { buffered: () => unsent });
    const ann = tab(transport);
    const bo = tab(in_memory(w.hub, { actor: 'user:bo' }).transport);
    await until(() => live(ann.b) && live(bo.b), 'both subscribed');
    const slow = ann.b.action('slow', {});
    await new Promise((r) => setTimeout(r, 5));
    unsent = Infinity; // ann's socket stopped handing bytes on
    w.source.commit([{ kind: 'board', key: 'b', patch: { n: 1 } }]);
    assert.deepEqual([conns[0].closed, conns[0].abandoned.length], [true, 1], 'the hub closed it with the action still open');
    unsent = 0;
    w.source.commit([{ kind: 'board', key: 'b', patch: { n: 2 } }]);
    await until(() => n_is(ann.b, 2)() && n_is(bo.b, 2)(), 'the current doc in both tabs');
    assert.equal(conns.length, 2, 'ann on a new connection');
    release();
    assert.equal(await slow, 'slow', 'the action sent again waited for the run already going');
    assert.equal(runs, 1, 'its req kept it from running twice');
    await until(() => n_is(ann.b, 9)() && n_is(bo.b, 9)(), 'its effect in both');
  });

  it('one hub that drains before its successor starts: a bounded number of attempts, and the action in transit runs once', async () => {
    let runs = 0;
    const w = world_of({ actions: { board: { set(params, tx) { runs++; tx.set(this, params); return 'set'; } } } });
    const { transport } = in_memory(w.hub);
    let attempts = 0;
    const t = tab((io) => { attempts++; return transport(io); });
    await until(() => live(t.b), 'subscribed');
    const set = t.link.method(t.b, 'set', { n: 5 }, { version: null }); // on the wire, not yet at the hub
    assert.deepEqual(await w.hub().stop({ timeout: 2000 }), { forced: [] });
    await new Promise((r) => setTimeout(r, 60)); // no hub answers: every connect is refused
    assert.ok(attempts > 2 && attempts < 12, `${attempts} attempts in 60 ms, backing off from 1 ms`);
    assert.deepEqual([t.b.cached, t.store.net.link], [true, 'down']);
    w.swap('H2');
    assert.deepEqual(await set, { result: 'set', versions: [{ owner: 'r1', ver_base: 'A', ver_g: 2 }] });
    await until(n_is(t.b, 5), 'its effect');
    assert.deepEqual([runs, t.store.net.link], [1, 'up']);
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
    const flux = t.link.flux(t.b, { field: 'name', value: 'x' });
    await flux;
    release();
    assert.equal(await held, 'done');
    assert.equal(t.b.data.held, true, 'the effect is shown when the job clears');
    assert.deepEqual(await stopped, { forced: [] });
    assert.equal(t.store.net.link, 'up');
  });
});

// Two tabs on one hub, of which the host moves the first to a new connection, as `as` from then on.
// `seen` is what the first tab draws of board b at every change of it.
async function two_tabs(options) {
  const w = world_of(options);
  let actor = 'user:ann';
  const moving = tab((handlers) => in_memory(w.hub, { actor }).transport(handlers));
  await until(() => live(moving.b), 'the first tab subscribed');
  const [first] = w.hub().conns;
  const other = in_memory(w.hub, { actor: 'user:bo' });
  const beside = tab(other.transport);
  await until(() => live(beside.b), 'the second tab subscribed');
  const sent = [];
  const deliver = other.conns[0].deliver.bind(other.conns[0]);
  other.conns[0].deliver = (msg) => { sent.push(msg); deliver(msg); };
  const seen = [];
  const watching = world.repeat(() => { seen.push({ state: moving.b.shown_state, stale: moving.b.shown_stale, flux: Object.keys(moving.b.flux), link: moving.store.net.link }); });
  const move = (as = actor) => { actor = as; w.hub().offline(first); };
  const moved = () => until(() => first.closed && moving.link.conns.length === 1 && moving.link.current?.welcomed && live(moving.b) && !moving.b.handover
    && w.hub().conns.size === 2, 'the doc confirmed on the new connection');
  return { ...w, moving, beside, first, sent, seen, watching, move, moved };
}

describe('a hub that runs on tells one tab `offline`', () => {
  it('moves it to a new connection and actor, its doc never drawn as not live, and sends the other tab nothing', async () => {
    const t = await two_tabs();
    t.move('user:cleo');
    await until(() => t.moving.link.actor === 'user:cleo', 'the new welcome');
    await t.moved();
    assert.deepEqual(t.seen.filter((s) => s.stale || s.state !== 'normal' || s.link !== 'up'), []);
    assert.deepEqual([t.moving.link.actor, t.moving.store.agent, t.first.closed], ['user:cleo', 'user:cleo', true]);
    assert.deepEqual(t.sent, []);
    t.source.commit([{ kind: 'board', key: 'b', patch: { n: 1 } }]);
    await until(() => n_is(t.moving.b, 1)(), 'a later change on the new connection');
    t.watching.dispose();
  });

  it('answers its action in flight, and never shows it its own mark while both connections are open', async () => {
    const gate = Promise.withResolvers();
    const t = await two_tabs({ actions: { board: { async hold(_, tx) { await gate.promise; tx.set(this, { held: true }); return 'done'; } } } });
    await t.moving.link.flux(t.moving.b, { field: 'name', value: 'x' });
    await until(() => t.beside.b.flux.name, 'the mark in the second tab');
    const held = t.moving.b.action('hold', {});
    await until(() => t.first.jobs.size, 'the action at the hub');
    t.move();
    await until(() => t.moving.link.conns.length === 2 && t.moving.link.current.welcomed && live(t.moving.b), 'resumed beside the old connection');
    assert.equal(t.first.closed, false);
    gate.resolve();
    assert.equal(await held, 'done');
    await t.moved();
    assert.equal(t.moving.b.data.held, true);
    assert.deepEqual(t.seen.filter((s) => s.stale || s.flux.length || s.link !== 'up'), []);
    t.watching.dispose();
  });
});

const card = (key, n = 1) => ({ kind: 'card', key, data: { n } });
const job = (key, n = 1) => ({ kind: 'job', key, data: { n } });
const ref = ({ kind, key }) => ({ kind, key });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// An office owning the list `cards/all` of `members` and the cards, a depot owning the jobs and their lists, one hub
// over both that pushes the job a card names. `swap(ver_base)` puts a new hub in its place for the connections to come.
// `hub` are more options of each hub made.
function lists_world(members, { cards = [], jobs = [], hub: hub_options = {} } = {}) {
  const office = new Source({ owner: 'r1', ver_base: 'A', ver_g: 30, kinds: ['cards', 'card'],
    docs: [{ kind: 'cards', key: 'all', data: {}, members: members.map(ref) }, ...cards] });
  const depot = new Source({ owner: 'depot', ver_base: 'N', ver_g: 7, kinds: ['job', 'jobs'], docs: jobs, authorize: { job: open } });
  const make = (ver_base) => new Hub({ ver_base, sources: [office, depot], relations: { card: relations_of(Card) }, auto: true, ...hub_options });
  let hub = make('H1');
  return { office, depot, hub: () => hub, swap: (ver_base) => (hub = make(ver_base)) };
}

/**
 * A tab on `w` whose conversation is recorded as fixture steps: `sent(type,
 * conn)` are the docs it sent that request for, `bodies(id, conn)` counts the
 * changes that brought `id` whole, and `replayed(start)` is the reference
 * replayer's verdict on all of it, from the fixture `start` the tab had.
 * `conns` are the hub's connections. A message `lost(msg, conn)` accepts is
 * sent and never reaches the hub.
 */
function list_tab(w, { lost = () => false, store: store_opts = { max_idle: 0 }, ...options } = {}) {
  const { transport, conns } = in_memory(w.hub);
  const steps = [];
  let opened = 0;
  const recorded = ({ on_message, on_close }) => {
    const conn = ++opened;
    steps.push({ event: 'connect' });
    const t = transport({
      on_message: (msg) => { steps.push({ from: 'server', msg, conn }); on_message(msg); },
      on_close: (e) => { steps.push({ event: 'close', conn }); on_close(e); },
    });
    return { send: (msg) => { steps.push({ from: 'client', msg, conn }); if (!lost(msg, conn)) t.send(msg); }, close: () => t.close() };
  };
  const store = new Store(store_opts).register(Card, Job, Cards, Jobs);
  const link = new Link({ store, transport: recorded, retry_ms: 1, ...options });
  links.push(link);
  link.start();
  const on = (from, conn) => steps.filter((x) => x.from === from && (conn === undefined || x.conn === conn)).map((x) => x.msg);
  const sent = (type, conn) => on('client', conn).filter((m) => m.type === type).map((m) => `${m.kind}/${m.key}`);
  const bodies = (id, conn) => on('server', conn).flatMap((m) => m.changes ?? []).filter((c) => `${c.kind}/${c.key}` === id && 'data' in c).length;
  return { store, link, steps, conns, sent, bodies, replayed: (start) => replay({ start, steps }) };
}

// A reader that draws the list's rows as a page would: each frame is `key=n`
// per row, a row without data showing its doc's state, `?` marking one drawn
// from memory. With `states`, every row shows its state. `dispose()` ends the
// reader, so the store releases what only it held.
function rows_reader(t, { states = false } = {}) {
  const frames = [];
  const cell = (doc) => {
    if (doc.data === undefined) return `${doc.key}=${doc.state}`;
    return `${doc.key}=${doc.data.n}${states ? `:${doc.state}` : doc.cached ? '?' : ''}`;
  };
  const reader = detached(() => {
    const shown = t.store.doc('cards', 'all').combined();
    const frame = shown ? shown.rows.map((r) => cell(r.doc)).join() : 'no list';
    if (frame !== frames.at(-1)) frames.push(frame);
  });
  return { frames, last: () => frames.at(-1), dispose: () => reader.dispose() };
}

// The connection dies and `away()` runs before the tab is back.
async function reconnect(w, t, away) {
  for (const c of [...w.hub().conns]) w.hub().close(c, { code: 1006 });
  away();
  await until(() => t.conns.length === 2 && t.link.current?.welcomed && t.link.open.size === 0, 'the resumes answered');
}

describe('a collection through Store, Link and Hub', () => {
  it('draws a list over two owners from one sub: the hub pushes each member, and no frame has a row without its data', async () => {
    const w = lists_world([card('a'), job('j')], { cards: [card('a')], jobs: [job('j')] });
    const t = list_tab(w);
    const page = rows_reader(t);
    await until(() => page.last() === 'a=1,j=1', 'both rows');
    assert.deepEqual(page.frames, ['no list', 'a=1,j=1']);
    await sleep(10); // the release checks have run
    assert.deepEqual([t.sent('sub'), t.sent('unsub')], [['cards/all'], []], 'one sub for the list, none per member');
    assert.deepEqual(subscribed_of(t.conns[0], ['card/a', 'card/b', 'cards/all', 'job/j', 'job/k']), ['card/a', 'cards/all', 'job/j'], 'the hub feeds the list and both rows');
    w.depot.commit([{ kind: 'job', key: 'j', patch: { n: 2 } }]);
    w.office.commit([{ kind: 'card', key: 'a', patch: { n: 3 } }]);
    await until(() => page.last() === 'a=3,j=2', 'each row\'s own change');
    assert.deepEqual([t.bodies('card/a'), t.bodies('job/j')], [1, 1], 'each member\'s data crossed once');
    assert.equal(t.replayed().violation, null);
    page.dispose();
  });

  it("shows the reader's own addition as a new row across owners: the job settles on the depot's answer, the row waits for the office's list", async () => {
    const w = lists_world([card('a')], { cards: [card('a')], jobs: [job('j')] });
    w.depot.actions = { job: { join(params, tx) { tx.set(this, { n: 5 }); } } };
    const t = list_tab(w);
    const list = t.store.doc('cards', 'all');
    const j = t.store.doc('job', 'j');
    const frames = [];
    const page = detached(() => {
      const frame = list.combined()?.rows.map((r) => `${r.doc.key}=${r.doc.data?.n ?? r.doc.state}:${r.tag}`).join() ?? 'no list';
      if (frame !== frames.at(-1)) frames.push(frame);
    });
    const holder = detached(() => j.data);
    await until(() => frames.at(-1) === 'a=1:current' && j.data?.n === 1, 'the list and the job');
    await list.add(j, 'join', { list: 'all' }, { via: j });
    assert.deepEqual(j.jobs, {}, 'the job has settled');
    assert.equal(frames.at(-1), 'a=1:current,j=5:new');
    assert.ok(frames.includes('a=1:current,j=1:new'), `the row showed at once: ${frames}`);
    w.office.commit([{ kind: 'cards', key: 'all', members: [card('a'), job('j')].map(ref) }]);
    await until(() => frames.at(-1) === 'a=1:current,j=5:current', 'the stored member');
    assert.deepEqual(list.new_members, []);
    assert.equal(list.acknowledged, true);
    assert.equal(t.replayed().violation, null);
    page.dispose();
    holder.dispose();
  });

  it('keeps the list and its rows subscribed for a reader of combined() alone', async () => {
    const w = lists_world([card('a'), job('j')], { cards: [card('a'), card('b')], jobs: [job('j')] });
    const t = list_tab(w);
    let count;
    const reader = world.repeat(() => { count = t.store.doc('cards', 'all').combined()?.rows.length; });
    await until(() => count === 2, 'the list');
    await sleep(10);
    assert.deepEqual([t.sent('sub'), t.sent('unsub')], [['cards/all'], []], 'nothing was released');
    w.office.commit([{ kind: 'cards', key: 'all', members: [card('a'), job('j'), card('b')].map(ref) }]);
    await until(() => count === 3, 'a later membership change');
    await sleep(10);
    assert.deepEqual(subscribed_of(t.conns[0], ['card/a', 'card/b', 'cards/all', 'job/j', 'job/k']), ['card/a', 'card/b', 'cards/all', 'job/j']);
    assert.equal(t.replayed().violation, null);
    reader.dispose();
  });

  it('draws a member no source has as its own missing row beside the others, and takes it when its owner makes it', async () => {
    const w = lists_world([card('a'), job('j9')], { cards: [card('a')] });
    const t = list_tab(w);
    const page = rows_reader(t);
    await until(() => page.last() === 'a=1,j9=missing', 'the missing row');
    assert.ok(page.frames.slice(1).every((f) => f.startsWith('a=1,')), `the other row is drawn throughout: ${page.frames}`);
    assert.ok(page.frames.some((f) => /j9=(initiating|loading)$/.test(f)), `it was loading first: ${page.frames}`);
    const list = t.store.peek('cards', 'all');
    const j9 = t.store.peek('job', 'j9');
    assert.deepEqual([list.state, j9.error.class], ['normal', 'not_found'], 'the list is loaded once its membership is');
    assert.deepEqual(t.sent('sub'), ['cards/all', 'job/j9'], 'the tab asked for the one row the hub could not push');
    w.depot.commit([{ kind: 'job', key: 'j9', data: { n: 9 } }]);
    await until(() => page.last() === 'a=1,j9=9', 'the row once its owner made it');
    assert.deepEqual([j9.error, j9.live, j9.state], [null, true, 'normal']);
    w.depot.commit([{ kind: 'job', key: 'j9', patch: { n: 10 } }]);
    await until(() => page.last() === 'a=1,j9=10', 'and its later changes');
    assert.equal(t.replayed().violation, null);
    page.dispose();
  });

  it('takes the list before its member, the other order the wire allows: the row loads by itself, with no sub of its own and no repeated body', async () => {
    const w = lists_world([card('a'), job('j')], { cards: [card('a')], jobs: [job('j')] });
    const t = list_tab(w);
    t.conns[0].fault('reorder'); // the depot tx with the pushed job comes after the office's
    const page = rows_reader(t);
    await until(() => page.last() === 'a=1,j=1' && t.link.open.size === 0, 'both rows');
    assert.ok(page.frames.some((f) => /^a=1,j=(initiating|loading)$/.test(f)), `the row was drawn loading beside the other: ${page.frames}`);
    // The member is owed as a push while the list's sub is open, so the tab does not ask for it (wire rule 6).
    assert.deepEqual([t.sent('sub'), t.bodies('job/j')], [['cards/all'], 1]);
    w.depot.commit([{ kind: 'job', key: 'j', patch: { n: 2 } }]);
    await until(() => page.last() === 'a=1,j=2', 'nothing is stuck');
    assert.equal(t.replayed().violation, null);
    page.dispose();
  });

  it('draws a row first read after its grace as unconfirmed, and resumes it by its own sub', async () => {
    const w = lists_world([card('a'), job('j')], { cards: [card('a')], jobs: [job('j')] });
    const t = list_tab(w, { push_grace_ms: 20 });
    const head = world.repeat(() => t.store.doc('cards', 'all').data);
    await until(() => t.sent('unsub').length === 2 && t.link.open.size === 0, 'the grace to release both rows');
    assert.deepEqual(subscribed_of(t.conns[0], ['card/a', 'cards/all', 'job/j']), ['cards/all']);
    w.office.commit([{ kind: 'card', key: 'a', patch: { n: 2 } }]);
    await sleep(5);
    const a = t.store.peek('card', 'a');
    assert.deepEqual([a.data, a.live, a.cached], [{ n: 1 }, false, true], 'released: no longer fed, and marked so');
    const page = rows_reader(t, { states: true });
    assert.equal(page.frames[0], 'a=1:updating,j=1:updating', 'never drawn as live');
    await until(() => page.last() === 'a=2:normal,j=1:normal', 'each row\'s own resume');
    assert.deepEqual(t.sent('sub').sort(), ['card/a', 'cards/all', 'job/j']);
    w.depot.commit([{ kind: 'job', key: 'j', patch: { n: 5 } }]);
    await until(() => page.last() === 'a=2:normal,j=5:normal', 'subscribed again');
    assert.equal(t.replayed().violation, null);
    page.dispose();
    head.dispose();
  });

  it('resumes each member before the list, by its own version: a list\'s unchanged answer never confirms a member that changed', async () => {
    const w = lists_world([card('a'), job('j')], { cards: [card('a')], jobs: [job('j')] });
    const t = list_tab(w);
    const page = rows_reader(t);
    await until(() => page.last() === 'a=1,j=1', 'both rows');
    await reconnect(w, t, () => w.depot.commit([{ kind: 'job', key: 'j', patch: { n: 2 } }]));
    await until(() => page.last() === 'a=1,j=2', 'the member that changed at its own owner');
    const away = page.frames.indexOf('a=1?,j=1?');
    assert.ok(away > 0, `the rows were unconfirmed while the tab was away: ${page.frames}`);
    assert.deepEqual(page.frames.slice(away).filter((f) => /j=1(,|$)/.test(f)), [], 'the stale member is never drawn as confirmed');
    assert.deepEqual(t.sent('sub', 2), ['card/a', 'job/j', 'cards/all'], 'the members first, each once');
    assert.deepEqual([t.bodies('card/a', 2), t.bodies('job/j', 2), t.bodies('cards/all', 2)], [0, 1, 0], 'only what changed crossed again');
    assert.equal(t.replayed().violation, null);
    page.dispose();
  });

  it('resumes a list that changed while away: the hub pushes only the members that are new to the connection', async () => {
    const w = lists_world([card('a'), job('j')], { cards: [card('a'), card('b')], jobs: [job('j'), job('k')] });
    const t = list_tab(w);
    const page = rows_reader(t);
    await until(() => page.last() === 'a=1,j=1', 'both rows');
    await reconnect(w, t, () => {
      w.depot.commit([{ kind: 'job', key: 'j', patch: { n: 2 } }]);
      w.office.commit([{ kind: 'cards', key: 'all', members: [card('a'), job('j'), card('b'), job('k')].map(ref) }]);
    });
    await until(() => page.last() === 'a=1,j=2,b=1,k=1', 'the changed list with its rows');
    assert.deepEqual(t.sent('sub', 2), ['card/a', 'job/j', 'cards/all'], 'one resume per held doc and no sub for a new row');
    assert.deepEqual(['card/a', 'job/j', 'card/b', 'job/k'].map((id) => t.bodies(id, 2)), [0, 1, 1, 1], 'no body crossed twice');
    assert.deepEqual(subscribed_of(t.conns[1], ['card/a', 'card/b', 'cards/all', 'job/j', 'job/k']), ['card/a', 'card/b', 'cards/all', 'job/j', 'job/k']);
    assert.equal(t.replayed().violation, null);
    page.dispose();
  });

  for (const [answer, away, whole_lists, n] of [
    ['unchanged', () => {}, 0, undefined],
    ['with a newer version', (w) => w.office.commit([{ kind: 'cards', key: 'all', patch: { n: 2 } }]), 1, 2],
  ]) {
    it(`keeps another agent's addition waiting for acknowledgement when the list's resume is answered ${answer}`, async () => {
      const w = lists_world([card('a')], { cards: [card('a'), card('b')] });
      const t = list_tab(w);
      const list = t.store.peek('cards', 'all');
      const page = rows_reader(t);
      const shown = () => [list.acknowledged, list.combined().rows.map((r) => `${r.doc.key}:${r.tag}`)];
      const waiting = [false, ['a:current', 'b:added']];
      await until(() => page.last() === 'a=1' && t.link.open.size === 0, 'the list');
      w.office.commit([{ kind: 'cards', key: 'all', members: [card('a'), card('b')].map(ref), by: 'user:bo' }]);
      await until(() => page.last() === 'a=1,b=1', 'the added row');
      assert.deepEqual(shown(), waiting);
      await reconnect(w, t, () => away(w));
      assert.deepEqual([list.live, list.cached, list.data.n, t.bodies('cards/all', 2)], [true, false, n, whole_lists], 'the resume was answered so');
      assert.deepEqual(shown(), waiting);
      page.dispose();
    });
  }

  it('subscribes a row whose unsub, left open by a dead connection, released it again on the next one after the hub pushed it there', async () => {
    const w = lists_world([card('a'), job('j')], { cards: [card('a'), card('b')], jobs: [job('j')] });
    // The first connection dies with both grace unsubs on the wire.
    const t = list_tab(w, { push_grace_ms: 50, lost: (msg, conn) => conn === 1 && msg.type === 'unsub' });
    const head = world.repeat(() => t.store.doc('cards', 'all').data);
    await until(() => t.sent('unsub', 1).length === 2, 'the grace to release both rows');
    await reconnect(w, t, () => w.office.commit([{ kind: 'cards', key: 'all', members: [card('a'), job('j'), card('b')].map(ref) }]));
    assert.deepEqual([t.sent('sub', 2), t.sent('unsub', 2).sort()], [['cards/all'], ['card/a', 'job/j']],
      'the list resumed, then each unsub again (rule 14)');
    assert.deepEqual(subscribed_of(t.conns[1], ['card/a', 'card/b', 'cards/all', 'job/j']), ['card/b', 'cards/all'], 'the hub pushed all three rows with the list, then released two');
    const a = t.store.peek('card', 'a');
    assert.deepEqual([a.data, a.live, a.cached], [{ n: 1 }, false, true], 'released, and it reads so');
    const page = rows_reader(t, { states: true }); // inside the grace of the rows pushed on the new connection
    await until(() => page.last() === 'a=1:normal,j=1:normal,b=1:normal' && t.link.open.size === 0, 'each row confirmed');
    assert.deepEqual(subscribed_of(t.conns[1], ['card/a', 'card/b', 'cards/all', 'job/j', 'job/k']), ['card/a', 'card/b', 'cards/all', 'job/j'], 'the hub feeds every row the reader holds');
    w.office.commit([{ kind: 'card', key: 'a', patch: { n: 7 } }]);
    w.depot.commit([{ kind: 'job', key: 'j', patch: { n: 8 } }]);
    await until(() => page.last() === 'a=7:normal,j=8:normal,b=1:normal', 'the rows\' later changes');
    assert.equal(t.replayed().violation, null);
    page.dispose();
    head.dispose();
  });

  it('resumes a restored cache read before the welcome members first: a list that changed while away repeats no body', async () => {
    const w = lists_world([card('a'), job('j')], { cards: [card('a'), card('b')], jobs: [job('j')] });
    const cache = [
      { kind: 'cards', key: 'all', owner: 'r1', version: { ver_base: 'A', ver_g: 30 }, data: {}, members: [card('a'), job('j')].map(ref) },
      { ...card('a'), owner: 'r1', version: { ver_base: 'A', ver_g: 30 } },
      { ...job('j'), owner: 'depot', version: { ver_base: 'N', ver_g: 7 } },
    ];
    w.office.commit([{ kind: 'cards', key: 'all', members: [card('a'), job('j'), card('b')].map(ref) }]); // since the page's last visit
    const t = list_tab(w);
    t.link.restore(cache);
    const page = rows_reader(t); // a returning page draws from its cache at once
    assert.deepEqual([page.frames, t.sent('sub')], [['a=1?,j=1?'], []], 'drawn, and its subs wait for the welcome');
    await until(() => page.last() === 'a=1,j=1,b=1' && t.link.open.size === 0, 'the changed list with its rows');
    assert.deepEqual(t.sent('sub'), ['card/a', 'job/j', 'cards/all'], 'each member before its list, though the list was read first');
    assert.deepEqual(['card/a', 'job/j', 'card/b', 'cards/all'].map((id) => t.bodies(id)), [0, 0, 1, 1], 'no body crossed for an unchanged member');
    assert.equal(t.replayed({ cache }).violation, null);
    page.dispose();
  });

  it('resumes a list that is a member after its own members and before the list that names it', async () => {
    const queue = { kind: 'jobs', key: 'q', data: {}, members: [job('j')].map(ref) };
    const w = lists_world([card('a'), queue], { cards: [card('a'), card('b')], jobs: [queue, job('j'), job('z')] });
    const t = list_tab(w);
    const cell = (doc) => (doc.kind === 'jobs' ? `q[${drawn(doc) ?? ''}]` : `${doc.key}=${doc.data?.n}`);
    const drawn = (list) => list.combined()?.rows.map((r) => cell(r.doc)).join();
    let frame;
    const reader = world.repeat(() => { frame = drawn(t.store.doc('cards', 'all')); });
    await until(() => frame === 'a=1,q[j=1]', 'the list with its nested list');
    await reconnect(w, t, () => {
      w.office.commit([{ kind: 'cards', key: 'all', members: [card('a'), queue, card('b')].map(ref) }]);
      w.depot.commit([{ kind: 'job', key: 'z', patch: { n: 2 } }]);
    });
    await until(() => frame === 'a=1,q[j=1],b=1', 'the changed list');
    assert.deepEqual(t.sent('sub', 2), ['card/a', 'job/j', 'jobs/q', 'cards/all'], 'depth first: each list after all it names');
    assert.deepEqual(['card/a', 'job/j', 'jobs/q', 'card/b', 'cards/all'].map((id) => t.bodies(id, 2)), [0, 0, 0, 1, 1],
      'no body crossed for an unchanged member, the nested list included');
    assert.equal(t.replayed().violation, null);
    reader.dispose();
  });

  it('takes a member no source had when its owner makes it on a later connection, its list resumed unchanged there', async () => {
    const w = lists_world([card('a'), job('j9')], { cards: [card('a')] });
    const t = list_tab(w);
    const page = rows_reader(t);
    await until(() => page.last() === 'a=1,j9=missing', 'the missing row');
    await reconnect(w, t, () => {});
    await until(() => page.last() === 'a=1,j9=missing', 'the same rows, confirmed');
    assert.deepEqual([t.sent('sub', 2), t.bodies('cards/all', 2)], [['card/a', 'job/j9', 'cards/all', 'job/j9'], 0],
      'the list was resumed unchanged, and the row it names asked for once more: its first sub was refused before the list was subscribed');
    assert.deepEqual(subscribed_of(t.conns[1], ['card/a', 'cards/all', 'job/j9']), ['card/a', 'cards/all'], 'so the hub sent this connection nothing that names the row');
    w.depot.commit([{ kind: 'job', key: 'j9', data: { n: 9 } }]);
    await until(() => page.last() === 'a=1,j9=9', 'the row once its owner made it');
    assert.deepEqual([t.sent('sub', 2).length, t.bodies('cards/all', 2)], [4, 0], 'pushed: the tab asked for nothing more, and no list crossed');
    w.depot.commit([{ kind: 'job', key: 'j9', patch: { n: 10 } }]);
    await until(() => page.last() === 'a=1,j9=10', 'and its later changes');
    assert.equal(t.replayed().violation, null);
    page.dispose();
  });

  it('takes a member no source had when its owner makes it, after the row\'s reader left with its sub unanswered and came back', async () => {
    const w = lists_world([card('a'), job('j9')], { cards: [card('a')] });
    const hub = w.hub();
    hub.auto = false; // the hub answers only when flushed, so the row's sub stays unanswered while the reader leaves
    const answered = async () => { await sleep(5); await hub.flush(); await sleep(5); };
    const t = list_tab(w);
    const head = world.repeat(() => t.store.doc('cards', 'all').data); // keeps the list subscribed throughout
    await answered();
    let page = rows_reader(t);
    await sleep(5);
    assert.deepEqual([t.sent('sub'), hub.demand('job', 'j9')[0].request], [['cards/all', 'job/j9'], 'pending'], 'the row\'s own sub is on its way');
    page.dispose();
    await sleep(5);
    assert.deepEqual(t.sent('unsub').sort(), ['card/a', 'job/j9'], 'the reader left: the row is released while its sub is unanswered');
    await answered();
    assert.deepEqual(subscribed_of(t.conns[0], ['card/a', 'cards/all', 'job/j9']), ['cards/all']);
    page = rows_reader(t);
    await answered();
    assert.equal(page.last(), 'a=1,j9=missing');
    assert.deepEqual(t.sent('sub'), ['cards/all', 'job/j9', 'card/a', 'job/j9'], 'the reader back: it asked for the row again');
    w.depot.commit([{ kind: 'job', key: 'j9', data: { n: 9 } }]);
    await answered();
    assert.equal(page.last(), 'a=1,j9=9', 'the row once its owner made it');
    w.depot.commit([{ kind: 'job', key: 'j9', patch: { n: 10 } }]);
    await answered();
    assert.deepEqual([page.last(), t.sent('sub').length], ['a=1,j9=10', 4], 'and its later changes, for no further sub');
    assert.equal(t.replayed().violation, null);
    page.dispose();
    head.dispose();
  });

  it('draws a member that went gone again when its owner makes it again, the list still naming it and not changing', async () => {
    const w = lists_world([card('a'), job('j')], { cards: [card('a')], jobs: [job('j')] });
    const t = list_tab(w);
    const page = rows_reader(t);
    await until(() => page.last() === 'a=1,j=1', 'both rows');
    w.depot.commit([{ kind: 'job', key: 'j', gone: true }]);
    await until(() => page.last() === 'a=1,j=deleted', 'the removed row, still listed');
    await sleep(10);
    assert.deepEqual(subscribed_of(t.conns[0], ['card/a', 'cards/all', 'job/j']), ['card/a', 'cards/all'], 'gone ended the row\'s subscription');
    w.depot.commit([{ kind: 'job', key: 'j', data: { n: 5 } }]);
    await until(() => page.last() === 'a=1,j=5', 'the row made again');
    const j = t.store.peek('job', 'j');
    assert.deepEqual([j.gone, j.live, j.state], [false, true, 'normal']);
    w.depot.commit([{ kind: 'job', key: 'j', patch: { n: 6 } }]);
    await until(() => page.last() === 'a=1,j=6', 'and its later changes');
    assert.deepEqual([t.sent('sub'), t.bodies('cards/all')], [['cards/all', 'job/j'], 1], 'the tab asked once for the gone row, for the hub to keep, and the list crossed once');
    assert.equal(t.replayed().violation, null);
    page.dispose();
  });

  it('takes a held row that read missing or deleted when its owner makes it while its list is released: the tab asked for each itself', async () => {
    const w = lists_world([card('a'), job('j9'), job('k')], { cards: [card('a')], jobs: [job('k', 2)] });
    const t = list_tab(w);
    const detail = world.repeat(() => [t.store.doc('job', 'j9').data, t.store.doc('job', 'k').data]); // holds both rows past the list's reader
    let page = rows_reader(t);
    await until(() => page.last() === 'a=1,j9=missing,k=2', 'the rows, one missing');
    page.dispose();
    await until(() => t.sent('unsub').includes('cards/all') && t.link.open.size === 0, 'the list released');
    w.depot.commit([{ kind: 'job', key: 'k', gone: true }]);
    await until(() => t.store.peek('job', 'k').gone, 'the other held row gone');
    w.depot.commit([{ kind: 'job', key: 'j9', data: { n: 9 } }, { kind: 'job', key: 'k', data: { n: 3 } }]);
    const [j9, k] = [t.store.peek('job', 'j9'), t.store.peek('job', 'k')];
    await until(() => j9.data?.n === 9 && k.data?.n === 3, 'both rows, made while nothing subscribed named them');
    assert.deepEqual([subscribed_of(t.conns[0], ['card/a', 'cards/all', 'job/j9', 'job/k']), j9.state, k.state, t.bodies('job/j9')], [['job/j9', 'job/k'], 'normal', 'normal', 1],
      'the hub kept the tab\'s own sub of each and pushed it when its owner made it');
    const before = t.sent('sub').length;
    page = rows_reader(t);
    await until(() => page.last() === 'a=1,j9=9,k=3', 'the list again');
    assert.deepEqual([t.bodies('cards/all'), t.sent('sub').slice(before).sort()], [1, ['card/a', 'cards/all']],
      'the list came back unchanged, and no row the hub feeds was asked for again');
    assert.deepEqual(subscribed_of(t.conns[0], ['card/a', 'cards/all', 'job/j9', 'job/k']), ['card/a', 'cards/all', 'job/j9', 'job/k']);
    w.depot.commit([{ kind: 'job', key: 'j9', patch: { n: 10 } }]);
    await until(() => page.last() === 'a=1,j9=10,k=3', 'and a later change');
    assert.equal(t.replayed().violation, null);
    detail.dispose();
    page.dispose();
  });

  it('keeps a held row deleted when it is asked for again and its source still has none: after its list comes back unchanged, and on a new connection', async () => {
    const w = lists_world([card('a'), job('j9')], { cards: [card('a')], jobs: [job('j9', 5)] });
    const t = list_tab(w);
    const j9 = t.store.doc('job', 'j9');
    const detail = world.repeat(() => j9.data); // holds the row past the list's reader
    let page = rows_reader(t);
    await until(() => page.last() === 'a=1,j9=5', 'both rows');
    w.depot.commit([{ kind: 'job', key: 'j9', gone: true }]);
    await until(() => page.last() === 'a=1,j9=deleted', 'the removed row');
    page.dispose();
    await until(() => t.sent('unsub').includes('cards/all') && t.link.open.size === 0, 'the list released');
    const before = t.sent('sub').length;
    page = rows_reader(t);
    await until(() => t.sent('sub').slice(before).includes('job/j9') && t.link.open.size === 0, 'the row asked for again, and answered');
    assert.deepEqual([page.last(), j9.state, j9.error, j9.doc_old], ['a=1,j9=deleted', 'deleted', null, { n: 5 }],
      'its source has none, as gone said: the row stays deleted');
    await reconnect(w, t, () => {});
    assert.deepEqual([t.sent('sub', 2).includes('job/j9'), page.last(), j9.state, j9.error], [true, 'a=1,j9=deleted', 'deleted', null],
      'and on a new connection');
    w.depot.commit([{ kind: 'job', key: 'j9', data: { n: 6 } }]);
    await until(() => page.last() === 'a=1,j9=6', 'the row once its owner makes it again');
    assert.equal(t.replayed().violation, null);
    detail.dispose();
    page.dispose();
  });

  it('is not sent a doc its list stopped naming before its owner made it: the row\'s reader left, and its unsub ended the sub the hub kept', async () => {
    const w = lists_world([card('a'), job('j9')], { cards: [card('a')] });
    const t = list_tab(w);
    const page = rows_reader(t);
    await until(() => page.last() === 'a=1,j9=missing', 'the missing row');
    w.office.commit([{ kind: 'cards', key: 'all', members: [card('a')].map(ref) }]);
    await until(() => page.last() === 'a=1', 'the list without the row');
    await sleep(10); // the row's hold is released
    w.depot.commit([{ kind: 'job', key: 'j9', data: { n: 9 } }]);
    await sleep(30);
    assert.deepEqual([t.bodies('job/j9'), subscribed_of(t.conns[0], ['card/a', 'cards/all', 'job/j9']), t.sent('unsub')], [0, ['card/a', 'cards/all'], ['job/j9']],
      'nothing the tab subscribes names it and the tab took its own sub back: not sent, not subscribed');
    assert.equal(t.store.peek('job', 'j9').data, undefined);
    w.office.commit([{ kind: 'cards', key: 'all', members: [card('a'), job('j9')].map(ref) }]);
    await until(() => page.last() === 'a=1,j9=9', 'the row once the list names it again');
    assert.equal(t.replayed().violation, null);
    page.dispose();
  });
});

// A reader of one job by its key, as the page of a doc whose key is in the URL: each frame is its
// data's `n`, or its state while it has none to show as current.
function job_reader(t, key) {
  const frames = [];
  const doc = t.store.doc('job', key);
  const reader = detached(() => {
    const frame = doc.data === undefined || doc.gone ? doc.state : String(doc.data.n);
    if (frame !== frames.at(-1)) frames.push(frame);
  });
  return { doc, frames, last: () => frames.at(-1), dispose: () => reader.dispose() };
}

describe('a doc held directly through Store, Link and Hub', () => {
  it('draws a doc no source had once its owner creates it, nothing naming it, and takes its later changes', async () => {
    const w = lists_world([]);
    const t = list_tab(w);
    const page = job_reader(t, 'j9');
    await until(() => page.last() === 'missing', 'the missing doc');
    assert.deepEqual([page.doc.error.class, subscribed_of(t.conns[0], ['job/j9'])], ['not_found', []], 'nosub: no subscription');
    w.depot.commit([{ kind: 'job', key: 'j9', data: { n: 9 } }]);
    await until(() => page.last() === '9', 'the doc once its owner made it');
    assert.deepEqual([page.doc.error, page.doc.live, page.doc.state], [null, true, 'normal']);
    w.depot.commit([{ kind: 'job', key: 'j9', patch: { n: 10 } }]);
    await until(() => page.last() === '10', 'and its later changes');
    assert.deepEqual([t.sent('sub'), t.bodies('job/j9')], [['job/j9'], 1], 'the tab asked once and the body crossed once');
    assert.equal(t.replayed().violation, null);
    page.dispose();
  });

  it('draws a doc that went gone again once its owner makes it again', async () => {
    const w = lists_world([], { jobs: [job('j', 1)] });
    const t = list_tab(w);
    const page = job_reader(t, 'j');
    await until(() => page.last() === '1', 'the doc');
    w.depot.commit([{ kind: 'job', key: 'j', gone: true }]);
    await until(() => page.last() === 'deleted', 'the removed doc');
    assert.deepEqual(subscribed_of(t.conns[0], ['job/j']), [], 'gone ended the subscription');
    w.depot.commit([{ kind: 'job', key: 'j', data: { n: 5 } }]);
    await until(() => page.last() === '5', 'the doc made again');
    assert.deepEqual([page.doc.gone, page.doc.live, page.doc.state], [false, true, 'normal']);
    w.depot.commit([{ kind: 'job', key: 'j', patch: { n: 6 } }]);
    await until(() => page.last() === '6', 'and its later changes');
    assert.deepEqual(t.sent('sub'), ['job/j'], 'the tab asked once');
    assert.equal(t.replayed().violation, null);
    page.dispose();
  });

  it('draws a doc that first came with a list again once its owner makes it again, the list no longer naming it', async () => {
    const w = lists_world([job('j')], { jobs: [job('j')] });
    const t = list_tab(w);
    const list = rows_reader(t);
    await until(() => list.last() === 'j=1', 'the row');
    const page = job_reader(t, 'j');
    assert.deepEqual(t.sent('sub'), ['cards/all'], 'the push feeds it: the tab asked for the list alone');
    w.office.commit([{ kind: 'cards', key: 'all', members: [] }]);
    await until(() => list.last() === '', 'the list without the row');
    w.depot.commit([{ kind: 'job', key: 'j', gone: true }]);
    await until(() => page.last() === 'deleted', 'the removed doc');
    await until(() => t.link.open.size === 0, 'the tab\'s own sub answered');
    w.depot.commit([{ kind: 'job', key: 'j', data: { n: 2 } }]);
    await until(() => page.last() === '2', 'the doc made again');
    assert.deepEqual([page.doc.error, page.doc.state, t.sent('sub')], [null, 'normal', ['cards/all', 'job/j']]);
    assert.equal(t.replayed().violation, null);
    list.dispose();
    page.dispose();
  });

  it('draws both on a later connection: the sub the link sends again there is what the new hub keeps', async () => {
    const w = lists_world([], { jobs: [job('j', 1)] });
    const t = list_tab(w);
    const missing = job_reader(t, 'j9');
    const removed = job_reader(t, 'j');
    await until(() => missing.last() === 'missing' && removed.last() === '1', 'one missing, one shown');
    w.depot.commit([{ kind: 'job', key: 'j', gone: true }]);
    await until(() => removed.last() === 'deleted', 'the removed doc');
    await reconnect(w, t, () => {});
    assert.deepEqual([t.sent('sub', 2).sort(), missing.last(), removed.last()], [['job/j', 'job/j9'], 'missing', 'deleted'],
      'each asked for again, and answered as before');
    w.depot.commit([{ kind: 'job', key: 'j9', data: { n: 9 } }, { kind: 'job', key: 'j', data: { n: 5 } }]);
    await until(() => missing.last() === '9' && removed.last() === '5', 'both once their owner made them');
    assert.equal(t.replayed().violation, null);
    missing.dispose();
    removed.dispose();
  });

  it('ends subscribed a doc read, left and read again while its source still loads it: the hub serves the unsub after the sub ahead of it', async () => {
    const w = lists_world([], { jobs: [job('j', 1)] });
    const loaded = Promise.withResolvers();
    w.depot.load = () => loaded.promise;
    const t = list_tab(w);
    let page = job_reader(t, 'j');
    await until(() => t.conns[0]?.jobs.size === 1, 'the sub at the hub');
    page.dispose();
    await until(() => t.conns[0].jobs.size === 2, 'the unsub behind it');
    page = job_reader(t, 'j');
    await sleep(5);
    assert.deepEqual([t.sent('sub'), t.sent('unsub'), page.doc.live], [['job/j'], ['job/j'], false],
      'the reader that came back sends nothing: the first sub is still open');
    loaded.resolve();
    await until(() => page.last() === '1' && t.sent('sub').length === 2 && subscribed_of(t.conns[0], ['job/j']).length === 1 && page.doc.live, 'the doc');
    assert.deepEqual([t.sent('sub'), subscribed_of(t.conns[0], ['job/j']), page.doc.live, page.doc.state], [['job/j', 'job/j'], ['job/j'], true, 'normal'],
      'the unsub released what the first sub subscribed, and its answer sent the sub the reader is owed');
    w.depot.commit([{ kind: 'job', key: 'j', patch: { n: 2 } }]);
    await until(() => page.last() === '2', 'and its later changes');
    assert.equal(t.replayed().violation, null, 'no unsub answered before the sub ahead of it (answer_order)');
    page.dispose();
  });

  it('ends released a doc read and left while its source still loads it: the hub does not subscribe it', async () => {
    const w = lists_world([], { jobs: [job('j', 1)] });
    const loaded = Promise.withResolvers();
    w.depot.load = () => loaded.promise;
    const t = list_tab(w);
    const page = job_reader(t, 'j');
    await until(() => t.conns[0]?.jobs.size === 1, 'the sub at the hub');
    page.dispose();
    await until(() => t.conns[0].jobs.size === 2, 'the unsub behind it');
    loaded.resolve();
    await until(() => t.link.open.size === 0, 'both answered');
    const doc = t.store.peek('job', 'j');
    assert.deepEqual([subscribed_of(t.conns[0], ['job/j']), doc.live, doc.cached, t.link.resync], [[], false, true, []],
      'unsubscribed at the hub, and not read as current in the tab');
    w.depot.commit([{ kind: 'job', key: 'j', patch: { n: 2 } }]);
    await sleep(10);
    assert.deepEqual([t.bodies('job/j'), doc.data], [1, { n: 1 }], 'no later change reaches the tab');
    assert.equal(t.replayed().violation, null);
  });

  it('takes its sub back when the reader of a missing doc leaves: the doc its owner then makes is not sent', async () => {
    const w = lists_world([]);
    const t = list_tab(w);
    const page = job_reader(t, 'j9');
    await until(() => page.last() === 'missing', 'the missing doc');
    page.dispose();
    await until(() => t.sent('unsub').includes('job/j9') && t.link.open.size === 0, 'the unsub of a doc the hub did not subscribe');
    w.depot.commit([{ kind: 'job', key: 'j9', data: { n: 9 } }]);
    await sleep(30);
    assert.deepEqual([t.bodies('job/j9'), subscribed_of(t.conns[0], ['job/j9']), t.store.peek('job', 'j9').data], [0, [], undefined]);
    const again = job_reader(t, 'j9');
    await until(() => again.last() === '9', 'a reader that comes back asks for it');
    assert.equal(t.replayed().violation, null);
    again.dispose();
  });
});

// Wire rule 18, with the times shortened: the wire's 20 s between two `working` and 60 s of silence are 20 ms and
// 200 ms in the first test, and in the second the hub says nothing inside a limit of 40 ms.
describe('a doc whose source is in another process, through Store, Link, Hub and RemoteSource', () => {
  const whole = (ver_g, n, not_live = null) => ({ type: 'tx', owner: 'r1', ver_base: 'A', ver_g,
    changes: [{ kind: 'board', key: 'b', data: { n }, flux: null, viewers: null, lock: null, not_live }] });
  const version = (ver_g) => ({ ver_base: 'A', ver_g });

  // A hub over one source in another process, and the source's end of the hop as the test speaks it.
  function remote_world() {
    const remote = new RemoteSource({ kinds: ['board'] });
    const hub = new Hub({ ver_base: 'H1', sources: [remote], auto: true });
    const sent = [];
    let handle = null;
    const open = () => {
      handle = remote.connect({ send: (line) => sent.push(decode(line)) });
      handle.receive(encode({ type: 'welcome', ver_base: 'A', build: 's', actor: 'hub', proto: 1, owner: 'r1' }));
    };
    const say = (msg) => handle.receive(encode(msg));
    // The id of the hub's next `sub` of board b, once it is sent.
    const asked = async () => {
      let msg;
      await until(() => (msg = sent.find((m) => m.type === 'sub')), 'the hub\'s sub');
      sent.length = 0;
      return msg;
    };
    return { hub: () => hub, open, say, asked, drop: () => handle.closed() };
  }

  // Ann holds board b at version 4, live, through a hub whose source then drops.
  async function held() {
    const w = remote_world();
    w.open();
    const ann = tab(in_memory(w.hub).transport);
    const { id } = await w.asked();
    w.say(whole(4, 0));
    w.say({ type: 'ready', id, version: version(4) });
    await until(() => live(ann.b), 'the doc from the source');
    assert.deepEqual([ann.b.stale, ann.b.unreachable, can_act(ann.b)], [false, null, '']);
    return { w, ann };
  }

  function editing_world() {
    const remote = new RemoteSource({ kinds: ['board'] });
    const hub = new Hub({ ver_base: 'H1', sources: [remote], auto: true });
    const doc = { data: { a: 1, b: 1 }, flux: {} };
    let ver_g = 1;
    let handle = null;
    const say = (msg) => queueMicrotask(() => handle.receive(encode(msg)));
    const publish = () => say({ type: 'tx', owner: 'r1', ver_base: 'A', ver_g,
      changes: [{ kind: 'board', key: 'b', ...doc, viewers: null, lock: null, not_live: null }] });
    const commit = () => { ver_g++; publish(); };
    // The source commits a flux only when it changes a mark (source rule 12).
    handle = remote.connect({ send: (line) => {
      const m = decode(line);
      if (m.type === 'sub') { publish(); say({ type: 'ready', id: m.id, version: version(ver_g) }); }
      if (m.type === 'unflux') {
        delete doc.flux[m.field];
        commit();
        say({ type: 'result', id: m.id });
      }
      if (m.type !== 'flux') return;
      const mark = { by: m.actor, value: m.value };
      if (JSON.stringify(doc.flux[m.field]) !== JSON.stringify(mark)) { doc.flux = { ...doc.flux, [m.field]: mark }; commit(); }
      say({ type: 'result', id: m.id });
    } });
    say({ type: 'welcome', ver_base: 'A', build: 's', actor: 'hub', proto: 1, owner: 'r1' });
    return { hub, doc, commit };
  }

  it('keeps simultaneous edits when the owner commits nothing for the second tab', async () => {
    const { hub, doc, commit } = editing_world();
    await simultaneous(() => hub, () => { doc.data = { n: 1 }; commit(); });
  });

  it('leaves a tab that reconnects no mark of its own, and each tab the other\'s', async () => {
    const { hub, doc, commit } = editing_world();
    const at = in_memory(() => hub);
    const ann = tab(at.transport);
    const bo = tab(in_memory(() => hub, { actor: 'user:bo' }).transport);
    await until(() => live(ann.b) && live(bo.b), 'both tabs');
    await ann.link.flux(ann.b, { field: 'a', value: 2 });
    await bo.link.flux(bo.b, { field: 'b', value: 3 });
    const anns = { a: { by: 'user:ann', value: 2 } };
    const bos = { b: { by: 'user:bo', value: 3 } };
    await until(() => ann.b.flux.b && bo.b.flux.a, 'each tab the other\'s mark');
    const reconnect_ann = async (away) => {
      const n = at.conns.length;
      hub.close(at.conns.at(-1), { code: 1006 });
      away();
      await until(() => at.conns.length > n && ann.link.current?.welcomed && ann.link.open.size === 0, 'ann back');
      await nextTurn();
    };
    await reconnect_ann(() => { doc.data = { a: 1, b: 2 }; commit(); });
    await until(() => ann.b.data.b === 2 && live(ann.b), 'what changed while away');
    assert.deepEqual([ann.b.flux, bo.b.flux], [bos, anns]);
    await reconnect_ann(() => {});
    await until(() => live(ann.b), 'the unchanged doc');
    assert.deepEqual([ann.b.flux, bo.b.flux], [bos, anns]);
  });

  it('shows a held doc as stale with a reason while the hub cannot reach its source, and live again once the hub resumed it', async () => {
    const { w, ann } = await held();
    w.drop();
    await until(() => ann.b.unreachable, 'the hub\'s word that the source is gone');
    assert.deepEqual([ann.b.stale, ann.b.stale_reason, ann.b.shown_stale], [true, 'source unreachable', true]);
    assert.equal(can_act(ann.b), 'its source is unreachable: source unreachable');
    assert.deepEqual([ann.b.data, ann.b.version, ann.b.live, ann.b.cached, ann.store.net.link], [{ n: 0 }, version(4), true, false, 'up'],
      'the tab\'s own link is up, and the doc keeps the data and the version its owner gave it');
    w.open();
    const resume = await w.asked();
    assert.deepEqual(resume.version, version(4));
    assert.equal(ann.b.stale, true, 'not live again before the resume is answered');
    w.say({ type: 'ready', id: resume.id, version: version(4), unchanged: true });
    await until(() => !ann.b.unreachable, 'the hub\'s word that the source is back');
    assert.deepEqual([ann.b.stale, can_act(ann.b), ann.b.data, ann.b.version], [false, '', { n: 0 }, version(4)]);
  });

  it('takes what changed while the source was away before it shows the doc live, and stays stale by the source\'s own word', async () => {
    const { w, ann } = await held();
    w.drop();
    await until(() => ann.b.unreachable, 'the source gone');
    w.open();
    const resume = await w.asked();
    w.say(whole(5, 1, { why: 'watch refused' }));
    w.say({ type: 'ready', id: resume.id, version: version(5) });
    await until(() => !ann.b.unreachable, 'the source back');
    assert.deepEqual([ann.b.data, ann.b.version], [{ n: 1 }, version(5)]);
    assert.deepEqual([ann.b.stale, ann.b.stale_reason], [true, 'watch refused'], 'live again only as far as its source says');
  });

  it('shows a held doc stale when its resume is answered unreadable, until its source reads it again', async () => {
    const { w, ann } = await held();
    w.drop();
    await until(() => ann.b.unreachable, 'the source gone');
    w.open();
    const resume = await w.asked();
    w.say({ type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 4, changes: [{ kind: 'board', key: 'b', not_live: { why: 'watch refused' } }] });
    w.say({ type: 'ready', id: resume.id });
    await until(() => !ann.b.unreachable, 'the source back');
    assert.deepEqual([ann.b.stale, ann.b.stale_reason, ann.b.data, ann.b.version, ann.b.cached], [true, 'watch refused', { n: 0 }, version(4), false]);
    const bo = tab(in_memory(w.hub, { actor: 'user:bo' }).transport);
    await until(() => bo.b.not_live, 'the source\'s word');
    assert.deepEqual([bo.b.data, bo.b.version], [undefined, null], 'the hub sends nobody what the source did not confirm');
    w.say(whole(5, 1));
    await until(() => !ann.b.not_live && bo.b.data !== undefined, 'the doc read again');
    assert.deepEqual([ann.b.stale, ann.b.data, ann.b.version], [false, { n: 1 }, version(5)]);
    assert.deepEqual([bo.b.stale, bo.b.data], [false, { n: 1 }]);
  });

  it('tells a tab that comes while the source is away, and a tab that reconnects', async () => {
    const { w, ann } = await held();
    w.drop();
    await until(() => ann.b.unreachable, 'the source gone');
    const mem = in_memory(w.hub, { actor: 'user:bo' });
    const bo = tab(mem.transport);
    await until(() => bo.b.data !== undefined && bo.b.unreachable, 'the held doc, with the hub\'s word');
    assert.deepEqual([bo.b.data, bo.b.stale_reason], [{ n: 0 }, 'source unreachable']);
    // Bo's connection drops: what that hub connection said ends with it, and the next says it again.
    mem.conns.at(-1).close();
    await until(() => mem.conns.length === 2 && live(bo.b) && bo.b.unreachable, 'the resume on the next connection');
    assert.equal(bo.b.stale_reason, 'source unreachable');
    w.open();
    const resume = await w.asked();
    w.say({ type: 'ready', id: resume.id, version: version(4), unchanged: true });
    await until(() => !ann.b.unreachable && !bo.b.unreachable, 'both told the source is back');
    assert.deepEqual([ann.b.stale, bo.b.stale], [false, false]);
  });
});

describe('a request slower than the silence limit, through Store, Link and Hub', () => {
  // The depot loads job `j` until `loaded`, and its action `slow` waits for `held`; `count` is how often each started.
  function slow_world(hub) {
    const w = lists_world([], { jobs: [job('j', 1), job('k', 1)], hub });
    const loaded = Promise.withResolvers();
    const held = Promise.withResolvers();
    const count = { loads: 0, runs: 0 };
    w.depot.load = ({ key }) => { if (key !== 'j') return undefined; count.loads++; return loaded.promise; };
    w.depot.actions = { job: { async slow(_, tx) { count.runs++; await held.promise; tx.set(this, { n: 5 }); return 'done'; } } };
    return { w, loaded, held, count };
  }

  it('keeps its connection and sends nothing again while the hub says working: a sub its source loads and an action that waits are each answered once', async (ctx) => {
    const { w, loaded, held, count } = slow_world({ working_ms: 20 });
    const t = list_tab(w, { silence_ms: 200 });
    const other = job_reader(t, 'k');
    await until(() => other.last() === '1', 'the doc the action is on');
    ctx.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const page = job_reader(t, 'j');
    const acted = other.doc.action('slow', {});
    let answered = false;
    acted.then(() => { answered = true; });
    for (let elapsed = 0; elapsed < 700; elapsed += 20) {
      await nextTurn();
      ctx.mock.timers.tick(20);
    }
    const working = t.steps.filter((x) => x.from === 'server' && x.msg.type === 'working').map((x) => x.msg.id);
    assert.deepEqual([t.conns.length, t.conns[0].closed, answered, count], [1, false, false, { loads: 1, runs: 1 }],
      'more than three silence limits on: one connection, both requests still open, nothing sent again');
    assert.ok(new Set(working).size === 2 && working.length >= 6, `the hub said working for both, again and again (${working})`);
    assert.deepEqual([page.last(), other.doc.live], ['loading', true], 'no working was taken for an answer');
    loaded.resolve();
    held.resolve();
    await nextTurn();
    ctx.mock.timers.tick(1);
    await nextTurn();
    assert.equal(page.last(), '1', 'the held subscription was answered');
    assert.equal(other.last(), '5', 'the action change was delivered');
    assert.equal(await acted, 'done');
    assert.deepEqual([t.sent('sub'), t.sent('method'), count, t.conns.length, t.store.net.link],
      [['job/k', 'job/j'], ['job/k'], { loads: 1, runs: 1 }, 1, 'up'], 'each sent once, loaded once and run once');
    assert.equal(t.replayed().violation, null);
    page.dispose();
    other.dispose();
    // Drain mocked release checks before mock timers reset so global `checks_pending()` stays balanced.
    ctx.mock.timers.tick(0);
  });

  it('closes the connection and sends the sub again when the hub says nothing inside the silence limit, and still draws the doc', async () => {
    const { w, loaded, count } = slow_world({ working_ms: 10_000 });
    const t = list_tab(w, { silence_ms: 40 });
    const page = job_reader(t, 'j');
    await until(() => t.conns.length >= 2 && count.loads >= 2, 'the close and the sub sent again');
    assert.deepEqual([t.conns[0].closed, t.sent('sub', 1), t.sent('sub', 2)], [true, ['job/j'], ['job/j']],
      'a silent connection is dead, as before: its open sub starts again on the next');
    assert.equal(t.steps.some((x) => x.from === 'server' && x.msg.type === 'working'), false);
    loaded.resolve();
    await until(() => page.last() === '1', 'the doc');
    assert.equal(t.replayed().violation, null);
    page.dispose();
  });
});

describe('resumes through Store, Link and Hub', () => {
  it('resumes the held referent of a pushed relation before the doc that names it: a doc that changed while away repeats no body', async () => {
    const w = lists_world([], { cards: [{ kind: 'card', key: 'b', data: { n: 1, job: 'j' } }], jobs: [job('j'), job('z')] });
    const t = list_tab(w);
    let seen;
    const reader = detached(() => { const b = t.store.doc('card', 'b'); seen = `${b.data?.n},${b.job?.data.n}`; });
    await until(() => seen === '1,1' && t.link.open.size === 0, 'the card and the job it names');
    assert.deepEqual([t.sent('sub'), t.bodies('job/j')], [['card/b'], 1], 'the hub pushed the job with the card');
    await reconnect(w, t, () => {
      w.office.commit([{ kind: 'card', key: 'b', patch: { n: 2 } }]);
      w.depot.commit([{ kind: 'job', key: 'z', patch: { n: 2 } }]); // the job's owner moved on; the job did not change
    });
    await until(() => seen === '2,1', 'the changed card');
    assert.deepEqual(t.sent('sub', 2), ['job/j', 'card/b'], 'the referent first, though the card was held first');
    assert.deepEqual([t.bodies('job/j', 2), t.bodies('card/b', 2)], [0, 1], 'the job was resumed unchanged, so the card\'s answer pushed nothing');
    assert.deepEqual(subscribed_of(t.conns[1], ['card/b', 'job/j', 'job/z']), ['card/b', 'job/j']);
    assert.equal(t.replayed().violation, null);
    reader.dispose();
  });

  it('subscribes a row held again behind its unsent unsub before its list is resumed: a row and a list that changed while away repeat no body', async () => {
    const w = lists_world([job('j')], { jobs: [job('j')] });
    // The first connection dies with the row's unsub on the wire.
    const t = list_tab(w, { lost: (msg, conn) => conn === 1 && msg.type === 'unsub' });
    const head = world.repeat(() => t.store.doc('cards', 'all').data);
    let seen;
    const row = () => detached(() => { seen = t.store.doc('job', 'j').data?.n; });
    let reader = row();
    await until(() => seen === 1 && t.link.open.size === 0, 'the list and its row');
    reader.dispose();
    await until(() => t.sent('unsub', 1).length === 1, 'the row\'s unsub');
    for (const c of [...w.hub().conns]) w.hub().close(c, { code: 1006 });
    await Promise.resolve();
    assert.equal(t.conns.length, 1, 'the next connection waits for its timer');
    w.depot.commit([{ kind: 'job', key: 'j', patch: { n: 2 } }]);
    w.office.commit([{ kind: 'cards', key: 'all', patch: { title: 'x' } }]);
    reader = row(); // held again before the next welcome
    await until(() => seen === 2 && t.link.open.size === 0, 'the changed row');
    assert.deepEqual(t.steps.filter((x) => x.from === 'client' && x.conn === 2).map((x) => `${x.msg.type} ${x.msg.kind}/${x.msg.key}`),
      ['unsub job/j', 'sub job/j', 'sub cards/all'], 'the unsub sent again (rule 14) with the sub that waited behind it, then the list');
    assert.deepEqual([t.bodies('job/j', 2), t.bodies('cards/all', 2)], [1, 1], 'the list\'s answer pushed nothing: the row was subscribed');
    assert.deepEqual(subscribed_of(t.conns[1], ['cards/all', 'job/j']), ['cards/all', 'job/j']);
    assert.equal(t.replayed().violation, null);
    reader.dispose();
    head.dispose();
  });

  it('leaves unsubscribed at the new hub a doc whose reader left after its welcome, its sub unanswered when the old connection died', async () => {
    const w = lists_world([], { cards: [card('a'), card('b')] });
    const t = list_tab(w);
    let a;
    const first = detached(() => { a = t.store.doc('card', 'a').data?.n; });
    await until(() => a === 1 && t.link.open.size === 0, 'the first doc');
    const old = w.hub();
    old.auto = false; // the stopping hub never answers the second sub
    const second = detached(() => { t.store.doc('card', 'b').data?.n; });
    await until(() => old.queue.length === 1, 'the second doc\'s sub at the hub');
    w.swap('H2');
    const stopped = old.stop({ timeout: 2000 });
    try {
      await until(() => t.link.conns.length === 2 && t.link.current.welcomed && t.link.open.size === 1, 'the new connection welcomed, its resume answered');
      second.dispose(); // the reader leaves: its unsub goes out on the new connection
      await until(() => t.sent('unsub', 2).includes('card/b') && t.link.open.size === 1, 'the unsub answered');
    } finally {
      t.conns[0].close(); // the old connection dies with the sub open
      old.detach();
      await stopped;
    }
    await until(() => t.link.conns.length === 1 && t.link.open.size === 0, 'the old connection closed, and nothing left open');
    await sleep(5);
    const b = t.store.peek('card', 'b');
    assert.deepEqual([t.sent('sub', 2), subscribed_of(t.conns[1], ['card/a', 'card/b']), b.live, t.link.resync], [['card/a'], ['card/a'], false, []],
      'the sub is not sent again: the hub does not subscribe the doc, and the tab does not read it live');
    w.office.commit([{ kind: 'card', key: 'a', patch: { n: 2 } }, { kind: 'card', key: 'b', patch: { n: 2 } }]);
    await until(() => a === 2, 'the later change of the doc still read');
    assert.deepEqual([t.steps.filter((x) => x.from === 'server' && x.conn === 2).flatMap((x) => x.msg.changes ?? []).filter((c) => c.key === 'b').length, b.data],
      [0, undefined], 'no change of the released doc reaches the tab');
    assert.equal(t.replayed().violation, null);
    first.dispose();
  });

  it('resumes on the new hub a doc whose sub the stopping hub answered after the new connection was welcomed', async () => {
    const w = lists_world([], { cards: [card('a'), card('b')] });
    const t = list_tab(w);
    let a;
    let b;
    const first = detached(() => { a = t.store.doc('card', 'a').data?.n; });
    await until(() => a === 1 && t.link.open.size === 0, 'the first doc');
    const old = w.hub();
    old.auto = false; // the stopping hub answers when flushed: after the welcome of the new connection
    const second = detached(() => { b = t.store.doc('card', 'b').data?.n; });
    await until(() => old.queue.length === 1, 'the second doc\'s sub at the hub');
    w.swap('H2');
    const stopped = old.stop({ timeout: 2000 });
    await until(() => t.link.conns.length === 2 && t.link.current.welcomed && t.link.open.size === 1, 'the new connection welcomed, its resume answered');
    assert.deepEqual(t.sent('sub', 2), ['card/a'], 'the welcome resumed what was subscribed; the other sub is open on the old connection');
    await old.flush();
    assert.deepEqual(await stopped, { forced: [] });
    old.detach();
    await until(() => t.link.conns.length === 1 && t.link.open.size === 0, 'the old connection closed, and what it left answered');
    assert.deepEqual([b, t.sent('sub', 2), subscribed_of(t.conns[1], ['card/a', 'card/b']), t.link.resync], [1, ['card/a', 'card/b'], ['card/a', 'card/b'], []],
      'answered on the old connection, then resumed on the new one when the old closed');
    w.office.commit([{ kind: 'card', key: 'a', patch: { n: 2 } }, { kind: 'card', key: 'b', patch: { n: 2 } }]);
    await until(() => a === 2 && b === 2, 'the later change of both');
    assert.equal(t.bodies('card/b'), 1, 'its data crossed once');
    assert.equal(t.replayed().violation, null);
    first.dispose();
    second.dispose();
  });
});

describe('a doc sent whole shows its source\'s fields through Store, Link and Hub', () => {
  const fields = (doc) => ({ flux: doc.flux, viewers: doc.viewers, lock: doc.lock, not_live: doc.not_live });

  it('clears the lock of a listed member that went and was made again', async () => {
    const w = lists_world([job('j')], { jobs: [job('j')] });
    const t = list_tab(w);
    const page = rows_reader(t, { states: true });
    const j = t.store.peek('job', 'j');
    await until(() => page.last() === 'j=1:normal', 'the row');
    const blank = fields(j);
    w.depot.commit([{ kind: 'job', key: 'j', lock: { why: 'busy' } }]);
    await until(() => page.last() === 'j=1:locked', 'the locked row');
    w.depot.commit([{ kind: 'job', key: 'j', gone: true }]);
    await until(() => page.last() === 'j=deleted', 'the row that went');
    assert.deepEqual(j.lock, { why: 'busy' }, 'the tab keeps what it showed');
    w.depot.commit([{ kind: 'job', key: 'j', data: { n: 5 } }]);
    await until(() => j.data?.n === 5, 'the member made again');
    assert.deepEqual([page.last(), fields(j)], ['j=5:normal', blank], 'its source set no field');
    assert.equal(t.replayed().violation, null);
    page.dispose();
  });

  it('clears on resume a not_live its source cleared while the tab was away', async () => {
    const w = lists_world([], { cards: [card('a')] });
    const t = list_tab(w);
    const a = t.store.peek('card', 'a');
    t.link.sub(a);
    await until(() => a.data?.n === 1 && a.live, 'the card');
    const blank = fields(a);
    w.office.commit([{ kind: 'card', key: 'a', not_live: { why: 'source down' } }]);
    await until(() => a.not_live, 'not live');
    await reconnect(w, t, () => w.office.commit([{ kind: 'card', key: 'a', not_live: null }]));
    assert.deepEqual([t.bodies('card/a', 2), fields(a)], [1, blank], 'sent whole, with the cleared field');
    assert.equal(t.replayed().violation, null);
  });

  for (const cleared of [null, []]) {
    it(`empties on resume a list cleared with members: ${JSON.stringify(cleared)} while the tab was away, beside a plain doc`, async () => {
      const w = lists_world([card('a')], { cards: [card('a'), card('b')] });
      const t = list_tab(w);
      const list = rows_reader(t);
      const plain = t.store.peek('card', 'b');
      t.link.sub(plain);
      await until(() => list.last() === 'a=1' && plain.data?.n === 1, 'the list and the card');
      await reconnect(w, t, () => w.office.commit([{ kind: 'cards', key: 'all', members: cleared }, { kind: 'card', key: 'b', data: { n: 2 } }]));
      await until(() => list.last() === '' && plain.data.n === 2, 'the emptied list and the changed card');
      assert.equal(t.replayed().violation, null);
      list.dispose();
    });
  }

  it('shows a held doc its source is reading again as updating at once, until the next change of it, and across a reconnect', async () => {
    const w = lists_world([], { cards: [card('a')] });
    const t = list_tab(w);
    const a = t.store.peek('card', 'a');
    t.link.sub(a);
    await until(() => a.data?.n === 1 && a.live, 'the card');
    w.office.commit([{ kind: 'card', key: 'a', deriving: true }]);
    await until(() => a.deriving, 'deriving');
    assert.deepEqual([a.data.n, a.shown_state, can_act(a)], [1, 'updating', ''], 'the value is kept and nothing is stopped');
    await reconnect(w, t, () => {});
    await until(() => a.live && !a.cached, 'resumed');
    assert.equal(a.deriving, true, 'the source still derives: the resume is answered whole and says so');
    w.office.commit([{ kind: 'card', key: 'a', data: { n: 2 } }]);
    await until(() => a.data.n === 2, 'the new value');
    assert.deepEqual([a.deriving, a.shown_state], [false, 'normal']);
    assert.equal(t.replayed().violation, null);
  });

  it('keeps a lock through a data change that does not carry it, until null clears it', async () => {
    const w = lists_world([], { cards: [card('a')] });
    const t = list_tab(w);
    const a = t.store.peek('card', 'a');
    t.link.sub(a);
    await until(() => a.data?.n === 1 && a.live, 'the card');
    w.office.commit([{ kind: 'card', key: 'a', lock: { why: 'closing' } }]);
    w.office.commit([{ kind: 'card', key: 'a', data: { n: 2 } }]);
    await until(() => a.data.n === 2, 'the data change');
    assert.deepEqual(a.lock, { why: 'closing' });
    w.office.commit([{ kind: 'card', key: 'a', lock: null }]);
    await until(() => a.lock === null, 'the lock cleared');
  });
});

describe('links over WebSocket', () => {
  it('leaves an upgrade whose request target is no URL to other listeners', async (t) => {
    const server = http.createServer((req, res) => res.end());
    attach(server, new Hub({ ver_base: 'H1', sources: [], auto: true }));
    await listen(t, server);
    const upgraded = new Promise((resolve) => server.once('upgrade', (req, socket) => resolve([req.url, socket.writableEnded])));
    const sock = net.connect(server.address().port, '127.0.0.1');
    t.after(() => sock.destroy());
    sock.write('GET // HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    assert.deepEqual(await within(upgraded, 'the upgrade'), ['//', false]);
    await nextTurn(); // an unhandled rejection of the listener would fail the test here
  });

  it('rejects a stop timeout outside the supported range and ends a socket at the supported minimum', async (t) => {
    const { hub, link, port } = await serve_hub(t, { ws: { close_ms: 5000 } });
    await raw(t, port);
    for (const timeout of [200, 1000.5, MAX_TIMER_MS + 1]) {
      await assert.rejects(link.stop({ timeout }), RangeError);
      assert.equal(hub.stopping, false);
    }
    const from = performance.now();
    const report = await link.stop({ timeout: 1000 });
    const took = performance.now() - from;
    assert.equal(report.destroyed, 1);
    assert.ok(took >= 990 && took < 4000, `stop took ${took} ms`); // under close_ms, with room for a loaded machine
  });

  it('ends a socket whose upgrade still waits for actor_of at the stop timeout', async (t) => {
    const asked = Promise.withResolvers();
    const { server, link, port } = await serve_hub(t, { ws: { actor_of: () => { asked.resolve(); return new Promise(() => {}); } } });
    const refused = assert.rejects(raw(t, port), /closed before|ECONNRESET/);
    await within(asked.promise, 'actor_of to be asked');
    const report = await link.stop({ timeout: 1000 });
    assert.equal(report.destroyed, 1);
    assert.equal(server.listenerCount('upgrade'), 0);
    await refused;
  });

  it('refuses an upgrade with 500 and logs the error when actor_of, device_of or build_of rejects', async (t) => {
    const logged = t.mock.method(console, 'error', () => {});
    for (const name of ['actor_of', 'device_of', 'build_of']) {
      const failure = new Error(`${name} failed`);
      const { link, port } = await serve_hub(t, { ws: { [name]: async () => { throw failure; } } });
      const { head, closed } = await raw(t, port);
      assert.match(head, /^HTTP\/1\.1 500 /);
      await closed;
      assert.equal(logged.mock.calls.at(-1).arguments[1], failure);
      assert.equal((await link.stop()).destroyed, 0);
    }
  });

  it('refuses an upgrade with 500 and logs the error when the upgrade itself rejects', async (t) => {
    const logged = t.mock.method(console, 'error', () => {});
    // A write hook without an end hook, which `WsSocket` refuses.
    const { link, port } = await serve_hub(t, { ws: { write: (socket, bytes) => socket.write(bytes) } });
    const { head, closed } = await raw(t, port);
    assert.match(head, /^HTTP\/1\.1 500 /);
    await closed;
    assert.equal(logged.mock.calls.at(-1).arguments[1].message, 'a WebSocket write hook needs an end hook');
    assert.equal((await link.stop()).destroyed, 0);
  });

  it('logs a throw from the hub\'s connect and closes the socket, which then leaves `sockets`', async (t) => {
    const logged = t.mock.method(console, 'error', () => {});
    const { link, hub, source, port } = await serve_hub(t, { ws: { close_ms: 20 } });
    const failure = new Error('joined failed');
    source.joined = () => { throw failure; };
    const { closed } = await raw(t, port);
    await closed;
    assert.equal(logged.mock.calls.at(-1).arguments[1], failure);
    assert.equal(hub.conns.size, 0);
    assert.equal((await link.stop({ timeout: 1000 })).destroyed, 0);
    assert.equal(link.sockets.size, 0);
  });

  it('two stores and an upgrade with an action in flight, over Node\'s WebSocket client', async (t) => {
    const started = Promise.withResolvers();
    const gate = Promise.withResolvers();
    t.after(() => gate.resolve());
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['board'], docs: [{ kind: 'board', key: 'b', data: { n: 0 } }], authorize: { board: open },
      actions: { board: { async hold(_, tx) { started.resolve(); await gate.promise; tx.set(this, { held: true }); return 'done'; } } } });
    const server = http.createServer((req, res) => res.end());
    const old_hub = new Hub({ ver_base: 'H1', sources: [source], auto: true });
    const next_hub = new Hub({ ver_base: 'H2', sources: [source], auto: true });
    const old_ws = attach(server, old_hub, { path: '/gad', actor_of: () => 'user:ann' });
    attach(server, next_hub, { path: '/gad-next', actor_of: () => 'user:ann' });
    await listen(t, server);
    let path = '/gad';
    const transport = (h) => websocket_transport(`ws://127.0.0.1:${server.address().port}${path}`)(h);
    try {
      const ann = tab(transport);
      const bo = tab(transport);
      await until(() => live(ann.b) && live(bo.b), 'both subscribed', 5000);
      await ann.b.action('set', { n: 1 });
      await until(n_is(bo.b, 1), 'ann\'s action in bo\'s tab', 5000);
      const held = ann.b.action('hold', {});
      await within(started.promise, 'the held action to start');
      path = '/gad-next';
      const stopped = old_ws.stop({ timeout: 3000 });
      await until(() => ann.link.conns.length === 2 && ann.link.current.welcomed, 'ann on two connections', 5000);
      // bo had no jobs, so the old hub closed its connection at once: its doc is
      // cached until the resume on the new hub confirms it (rule 14).
      await until(() => live(bo.b), 'bo resumed on the new hub', 5000);
      await bo.b.action('set', { n: 2 });
      await until(n_is(ann.b, 2), 'bo\'s action, from the new hub, in ann\'s tab', 5000);
      gate.resolve();
      assert.equal(await held, 'done');
      assert.equal(ann.b.data.held, true);
      assert.deepEqual(await stopped, { forced: [], destroyed: 0 });
    } finally {
      for (const l of links.splice(0)) l.stop();
    }
  });

  it('a page of build b1 served b2 on its upgrade is told to reload once and keeps working; a page of b2 is not', async (t) => {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['board'], docs: [{ kind: 'board', key: 'b', data: { n: 0 } }], authorize: { board: open } });
    const server = http.createServer((req, res) => res.end());
    const hub = new Hub({ ver_base: 'H1', build: 'b0', sources: [source], auto: true });
    // The serving build comes with the upgrade, as a proxy in front of the hub would name it.
    attach(server, hub, { actor_of: () => 'user:ann', build_of: async (req) => new URL(req.url, 'http://x').searchParams.get('served') });
    await listen(t, server);
    const page = (build) => {
      const reloads = [];
      const store = new Store().register(Board);
      const link = new Link({ store, transport: websocket_transport(`ws://127.0.0.1:${server.address().port}/gad?served=b2`), retry_ms: 1, build, on_reload: (b) => reloads.push(b) });
      links.push(link);
      link.start();
      const b = store.peek('board', 'b');
      link.sub(b);
      return { b, reloads };
    };
    try {
      const old = page('b1');
      const fresh = page('b2');
      await until(() => live(old.b) && live(fresh.b), 'both subscribed', 5000);
      await old.b.action('set', { n: 1 });
      await until(n_is(fresh.b, 1), 'the old page\'s action in the fresh page', 5000);
      assert.deepEqual([old.reloads, fresh.reloads, hub.build], [['b2'], [], 'b0']);
    } finally {
      for (const l of links.splice(0)) l.stop();
    }
  });
});

// A log on the link (wire rules 19 and 20): a doc with a stream, read while its source appends.
describe('a log through Store, Link and Hub', () => {
  class Log extends Doc { static kind = 'log'; }
  const LOG = { kind: 'log', key: 'l' };
  const line = (n) => `line ${n} ${'x'.repeat(30)}`;
  const lines = (from, to) => Array.from({ length: to - from }, (_, i) => line(from + i));

  // A source that measures offsets in bytes, a hub with small parts, and a tab holding the log and
  // board b, with every message each way recorded.
  function log_world({ n = 3, part_bytes = 64 * 1024 } = {}) {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, measure: (item) => Buffer.byteLength(item) + 1,
      docs: [{ ...LOG, data: { name: 'build' }, stream: { id: 's1', items: lines(0, n) } }, { kind: 'board', key: 'b', data: { n: 0 } }] });
    const make = (ver_base) => new Hub({ ver_base, sources: [source], auto: true, part_bytes });
    let hub = make('H1');
    const inner = in_memory(() => hub).transport;
    const sent = [];
    const got = [];
    const transport = ({ on_message, on_close }) => {
      const t = inner({ on_message: (m) => { got.push(m); on_message(m); }, on_close });
      return { send: (m) => { sent.push(m); t.send(m); }, close: t.close };
    };
    const store = new Store().register(Log, Board);
    const link = new Link({ store, transport, retry_ms: 1 });
    links.push(link);
    link.start();
    const log = store.peek('log', 'l');
    link.sub(log);
    const held = () => log.stream?.items ?? [];
    const all = () => source.docs.get('log/l').stream.items;
    const caught_up = () => live(log) && !log.stream.more && held().length === all().length;
    return { source, hub: () => hub, swap: (ver_base) => (hub = make(ver_base)), store, link, log, sent, got, held, all, caught_up };
  }

  // The part with bo's line waits for the socket, so it goes at the version of ann's own commit. An action that
  // appends is answered after the parts, and one that appends nothing before them.
  for (const [answered, append] of [['after', ['of ann']], ['before', []]]) {
    it(`keeps another actor's items unacknowledged when the tab's action is answered ${answered} their part`, async () => {
      const actions = { board: { note(params, tx) {
        tx.set(this, { n: 1 });
        if (params.append.length) tx.append(LOG, params.append);
      } } };
      const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, actions, authorize: { board: open },
        docs: [{ ...LOG, data: { name: 'build' }, stream: { id: 's1', items: ['first'] } }, { kind: 'board', key: 'b', data: { n: 0 } }] });
      const hub = new Hub({ ver_base: 'H', sources: [source], auto: true });
      let room = Promise.resolve();
      const inner = in_memory(() => hub, { buffered: () => 0, drained: () => room }).transport;
      const got = [];
      const transport = ({ on_message, on_close }) => inner({ on_message: (m) => { got.push(m); on_message(m); }, on_close });
      const store = new Store().register(Log, Board);
      const link = new Link({ store, transport }).start();
      links.push(link);
      const [log, board] = [store.peek('log', 'l'), store.peek('board', 'b')];
      link.sub(log);
      link.sub(board);
      await until(() => live(log) && live(board), 'the log and the board');
      const socket = Promise.withResolvers();
      room = socket.promise;
      source.commit([{ ...LOG, append: ['of bo'], by: 'user:bo' }]);
      const done = board.action('note', { append });
      await until(() => board.data.n === 1, 'the action\'s own tx');
      socket.resolve();
      await done;
      await until(() => log.stream.items.length === 2 + append.length, 'the parts');
      const of_bo = got.findIndex((m) => m.changes?.[0].append?.items[0] === 'of bo');
      assert.equal(of_bo < got.findIndex((m) => m.type === 'result') ? 'after' : 'before', answered);
      assert.equal(log.acknowledged, false);
    });
  }

  it("keeps another actor's part unacknowledged when one commit changes a doc as them, then as the tab's actor", async () => {
    const w = log_world({ n: 1 });
    await until(w.caught_up, 'the log');
    w.source.commit([{ ...LOG, append: ['of bo'], by: 'user:bo' }, { ...LOG, append: ['of ann'], by: 'user:ann' }]);
    await until(() => w.held().length === 3, 'both appends');
    assert.deepEqual(w.held(), [line(0), 'of bo', 'of ann']);
    assert.equal(w.log.acknowledged, false);
    w.log.acknowledge();
    w.source.commit([{ ...LOG, data: { name: 'of bo' }, by: 'user:bo' }, { ...LOG, append: ['of ann 2'], by: 'user:ann' }]);
    await until(() => w.held().length === 4, 'the data and the append');
    assert.equal(w.log.acknowledged, false);
  });

  it('holds a log through its offset, loses its connection while the source appends, and goes on from that offset', async () => {
    const w = log_world();
    await until(w.caught_up, 'the log');
    let n = 3;
    const write = () => { w.source.commit([{ ...LOG, append: lines(n, n + 2) }]); n += 2; };
    const writer = setInterval(write, 1);
    // Something happens to the link's world; then the log has to arrive at its end again, with `back()` true.
    const cut = async (how, what, back = ((before) => () => w.sent.length > before)(w.sent.length)) => {
      const stopped = how();
      try {
        await until(() => back() && w.caught_up(), what);
      } finally {
        await stopped;
      }
    };
    try {
      await until(() => n > 10, 'some appends');
      await cut(() => { for (const c of [...w.hub().conns]) w.hub().close(c, { code: 1006 }); }, 'a closed connection');
      await cut(() => { const old = w.hub(); w.swap('H2'); for (const c of [...old.conns]) old.close(c, { code: 1006 }); }, 'a hub that died');
      await cut(() => { w.source.restart('B'); }, 'an owner that started again', () => w.log.version.ver_base === 'B');
      await cut(() => { const old = w.hub(); w.swap('H3'); return old.stop({ timeout: 500 }); }, 'a hub that stopped and drained');
      await until(() => n > 60, 'appends after the last cut');
    } finally { clearInterval(writer); }
    await until(w.caught_up, 'the end of the log');
    assert.deepEqual(w.held(), lines(0, n), 'every line once, in order: no gap and no repeat');
    assert.equal(w.log.version.ver_base, 'B');
    const resumes = w.sent.filter((m) => m.type === 'sub' && m.version);
    assert.ok(resumes.length >= 3, `${resumes.length} resumes`);
    assert.equal(w.sent.filter((m) => m.type === 'sub' && m.kind === 'log' && !m.version).length, 1, 'and only the first sub came without one');
    for (const m of resumes) assert.ok(m.offset?.stream === 's1' && m.offset.end > 0, 'each resume carries the offset held');
    const from_start = w.got.filter((m) => m.type === 'tx').flatMap((m) => m.changes).filter((c) => c.kind === 'log' && c.append?.at === 0);
    assert.equal(from_start.length, 1, 'the body was sent from its start once: every answer after it began at the offset held');
  });

  it('takes a body many parts long while a small doc is answered between the parts', async () => {
    const w = log_world({ n: 400, part_bytes: 512 });
    const b = w.store.peek('board', 'b');
    w.link.sub(b);
    await until(() => w.caught_up() && live(b), 'the log and the board');
    assert.deepEqual(w.held(), lines(0, 400));
    const parts = w.got.filter((m) => m.type === 'tx' && m.changes[0].kind === 'log');
    assert.ok(parts.length > 20);
    for (const m of parts) assert.ok(Buffer.byteLength(JSON.stringify(m)) <= 512 + 256, 'each message within a part and its envelope');
    const board_ready = w.got.findIndex((m) => m.type === 'ready' && m.id === w.sent.find((x) => x.kind === 'board').id);
    const log_ready = w.got.findIndex((m) => m.type === 'ready' && m.id === w.sent[0].id);
    assert.ok(board_ready > 0 && board_ready < log_ready - 10, 'the board was answered long before the log\'s last part');
  });

  it('shows the log growing while it arrives: readable from the first part, and `more` until the last', async () => {
    const w = log_world({ n: 400, part_bytes: 512 });
    const seen = [];
    const reader = world.repeat(() => { seen.push([w.log.stream?.items.length ?? 0, w.log.stream?.more ?? null, w.log.live]); });
    await until(w.caught_up, 'the log');
    reader.dispose();
    const partial = seen.filter(([count, more]) => count > 0 && more === true);
    assert.ok(partial.length > 0, 'a reader saw the log with part of its body, marked as having more to come');
    assert.deepEqual(partial.map(([count]) => count), [...partial.map(([count]) => count)].sort((x, y) => x - y), 'and only ever growing');
    assert.deepEqual(seen.at(-1), [400, false, true]);
  });
});

// A tentative doc through Store, Link and Hub (docs/concepts/collection.md § Invariants, "A
// collection has new, db and old"): the page asks, types into the doc it is given, and adds it.
describe('a tentative doc through Store, Link and Hub', () => {
  class Todo extends Doc { static kind = 'todo'; }
  class Todos extends Collection { static kind = 'todos'; }
  const actions = { todos: {
    todo_new(_, tx) { return tx.tentative('todo', { name: '' }); },
    todo_add({ todo, name }, tx) {
      tx.create('todo', { name, done: false }, todo);
      tx.members(this, [...this.members, { kind: 'todo', key: todo }]);
    },
  } };
  function todo_world() {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['todo'], authorize: { todo: open, todos: open }, actions,
      docs: [{ kind: 'todos', key: 'all', data: {}, members: [] }] });
    const hub = new Hub({ ver_base: 'H1', sources: [source], auto: true });
    return { source, hub };
  }
  // A tab as `actor`, its conversation recorded as fixture steps; `frames` are the list's rows as its page drew them.
  function todo_tab(w, actor) {
    const { transport, conns } = in_memory(() => w.hub, { actor });
    const steps = [];
    let opened = 0;
    const recorded = ({ on_message, on_close }) => {
      const conn = ++opened;
      steps.push({ event: 'connect' });
      const t = transport({
        on_message: (msg) => { steps.push({ from: 'server', msg, conn }); on_message(msg); },
        on_close: (e) => { steps.push({ event: 'close', conn }); on_close(e); },
      });
      return { send: (msg) => { steps.push({ from: 'client', msg, conn }); t.send(msg); }, close: () => t.close() };
    };
    const store = new Store().register(Todo, Todos);
    const link = new Link({ store, transport: recorded, retry_ms: 1 });
    links.push(link);
    link.start();
    const list = store.doc('todos', 'all');
    const frames = [];
    const page = detached(() => {
      const frame = list.combined()?.rows.map((r) => `${r.doc.key}=${r.doc.doc_new?.name ?? r.doc.data?.name ?? r.doc.state}:${r.tag}`).join() ?? 'no list';
      if (frame !== frames.at(-1)) frames.push(frame);
    });
    // Asks the source for a tentative doc and holds it, as an entry row does.
    const ask = async () => {
      const got = await list.action('todo_new');
      const entry = store.doc(got.kind, got.key);
      const holder = detached(() => entry.data);
      return { entry, holder };
    };
    return { store, link, list, frames, page, ask, conns, replayed: () => replay({ steps }) };
  }

  it('gives the page a doc with its permanent key that only its tab holds, and the add shows it at once as the same object', async () => {
    const w = todo_world();
    const ann = todo_tab(w, 'user:ann');
    const bo = todo_tab(w, 'user:bo');
    await until(() => ann.frames.at(-1) === '' && bo.frames.at(-1) === '', 'both lists');
    const { entry, holder } = await ann.ask();
    assert.deepEqual([entry.key, entry.tentative, entry.state, entry.data], ['todo-1', true, 'normal', { name: '' }]);
    // Another reader's tab asks for the same key and finds no doc; its list has no row.
    const peeked = bo.store.doc('todo', 'todo-1');
    const peek = detached(() => peeked.data);
    await until(() => peeked.state === 'missing', 'no doc for bo');
    assert.equal(bo.frames.at(-1), '');
    assert.equal(w.source.docs.has('todo/todo-1'), false);

    entry.stage({ name: 'Buy milk' });
    const staged = entry.doc_new;
    const added = ann.list.add(entry, 'todo_add', { todo: entry.key, ...staged });
    assert.equal(ann.frames.at(-1), 'todo-1=Buy milk:new', 'the row shows at once, before any answer');
    assert.equal(ann.list.combined().rows[0].doc, entry, 'and is the entry doc itself');
    await added;
    if (entry.doc_new === staged) entry.unstage();
    await until(() => ann.frames.at(-1) === 'todo-1=Buy milk:current', 'the stored member');
    assert.equal(ann.list.combined().rows[0].doc, entry, 'the row the hub\'s membership lists is the same doc');
    assert.deepEqual([entry.tentative, entry.data, entry.acknowledged], [false, { name: 'Buy milk', done: false }, true]);
    assert.deepEqual(ann.list.new_members, []);
    assert.ok(!ann.frames.some((f) => f.includes('loading') || f.includes('missing')), `the row never lost its text: ${ann.frames}`);
    await until(() => bo.frames.at(-1) === 'todo-1=Buy milk:added', 'the row in bo\'s tab');
    assert.equal(ann.replayed().violation, null);
    assert.equal(bo.replayed().violation, null);
    for (const d of [holder, peek, ann.page, bo.page]) d.dispose();
  });

  it('drops a tentative doc nobody added when its tab closes, and gives a page that asks again a new one', async () => {
    const w = todo_world();
    const ann = todo_tab(w, 'user:ann');
    await until(() => ann.frames.at(-1) === '', 'the list');
    const first = await ann.ask();
    assert.equal(w.source.reserved.size, 1);
    ann.link.stop();
    await until(() => w.source.reserved.size === 0, 'the reservation gone with the tab');
    const again = todo_tab(w, 'user:ann');
    await until(() => again.frames.at(-1) === '', 'the reloaded list');
    const old = again.store.doc('todo', 'todo-1');
    const peek = detached(() => old.data);
    await until(() => old.state === 'missing', 'the old key names no doc');
    const second = await again.ask();
    assert.deepEqual([second.entry.key, second.entry.tentative], ['todo-2', true]);
    for (const d of [first.holder, second.holder, peek, ann.page, again.page]) d.dispose();
  });

  it('shows a tentative doc deleted after its connection was lost, so the page asks again', async () => {
    const w = todo_world();
    const ann = todo_tab(w, 'user:ann');
    await until(() => ann.frames.at(-1) === '', 'the list');
    const { entry, holder } = await ann.ask();
    ann.conns[0].close();
    await until(() => entry.state === 'deleted', 'the resume answered gone');
    assert.equal(entry.tentative, false);
    const next = await ann.ask();
    assert.deepEqual([next.entry.key, next.entry.tentative], ['todo-2', true]);
    assert.equal(ann.replayed().violation, null);
    for (const d of [holder, next.holder, ann.page]) d.dispose();
  });
});

describe('a collection relayed through a RemoteSource, read by combined()', () => {
  const measured = process.env.GAD_MEASURE_LARGE === '1';
  const N = measured ? 1000 : 16;
  const wait_ms = measured ? 20_000 : 450;
  // A job about the size of one on a real board: a title, a state and a few fields.
  const job = (i, n = 1) => ({ title: `job ${i} of the board, with a title of a usual length`, state: 'ended', n,
    started: '2026-11-17T12:00:00Z', ended: '2026-11-17T12:05:00Z', repo: 'example/app', branch: `feature-${i % 37}` });
  const keys = (n, from = 0) => Array.from({ length: n }, (_, i) => ({ kind: 'job', key: `j${i + from}` }));

  // A hub over one owner in another process that answers each `sub` with its `tx` and `ready`,
  // and a tab on Store and Link that draws the board's rows. `missing` lists keys the
  // owner answers `not_found`. Counts what crosses the tab's connection, in each direction.
  function relayed({ missing = [] } = {}) {
    const remote = new RemoteSource({ kinds: ['jobs', 'job'] });
    const hub = new Hub({ ver_base: 'H1', sources: [remote], auto: true });
    const owner = { members: keys(N), ver_g: 1, subs: 0 };
    let handle = null;
    const say = (msg) => handle.receive(encode(msg));
    handle = remote.connect({ send: (line) => {
      const m = decode(line);
      if (m.type !== 'sub') return;
      owner.subs++;
      setTimeout(() => {
        if (missing.includes(m.key)) { say({ type: 'nosub', id: m.id, error: { class: 'not_found', why: 'no such job' } }); return; }
        const ch = m.kind === 'jobs' ? { kind: 'jobs', key: 'board', data: {}, members: owner.members }
          : { kind: 'job', key: m.key, data: job(Number(m.key.slice(1))) };
        say({ type: 'tx', owner: 'r1', ver_base: 'A', ver_g: owner.ver_g, changes: [ch] });
        say({ type: 'ready', id: m.id, version: { ver_base: 'A', ver_g: owner.ver_g } });
      }, 0);
    } });
    say({ type: 'welcome', ver_base: 'A', build: 's', actor: 'hub', proto: 1, owner: 'r1' });
    const seen = { sub: 0, ready: 0, tx: 0, bytes: 0, bodies: new Map(), txs: [] };
    const transport = ({ on_message, on_close }) => {
      const conn = hub.connect({ actor: 'user:ann', on_close, send: (msg) => {
        const text = JSON.stringify(msg);
        seen.bytes += text.length;
        if (msg.type === 'ready') seen.ready++;
        if (msg.type === 'tx') {
          seen.tx++;
          seen.txs.push(msg.changes.map((c) => `${c.kind}/${c.key}`).sort());
          for (const c of msg.changes) if ('data' in c) seen.bodies.set(`${c.kind}/${c.key}`, (seen.bodies.get(`${c.kind}/${c.key}`) ?? 0) + 1);
        }
        queueMicrotask(() => on_message(JSON.parse(text)));
      } });
      return { send: (msg) => { if (msg.type === 'sub') seen.sub++; const m = JSON.parse(JSON.stringify(msg)); queueMicrotask(() => conn.receive(m)); },
        close: () => conn.close() };
    };
    const store = new Store().register(Job, Jobs);
    const link = new Link({ store, transport, retry_ms: 1 });
    links.push(link);
    link.start();
    const board = store.doc('jobs', 'board');
    const drawn = { rows: undefined };
    const draw = detached(() => { drawn.rows = board.combined()?.rows; });
    return { owner, say, seen, board, drawn, draw, store, twice: () => [...seen.bodies.values()].filter((n) => n > 1).length };
  }

  const all_in = (w) => () => w.drawn.rows?.length === w.owner.members.length && w.drawn.rows.every((r) => r.doc.data !== undefined);

  it('sends one sub, receives one ready and each member\'s body once, and measures the list sent whole', async () => {
    const t0 = Date.now();
    const w = relayed();
    await until(all_in(w), 'every row with its data', wait_ms);
    const ms = Date.now() - t0;
    await until(() => w.seen.ready === 1, 'the list\'s ready');
    assert.deepEqual([w.seen.sub, w.seen.ready, w.twice()], [1, 1, 0]);
    assert.equal(w.seen.bodies.size, N + 1, 'the list and each member, once');
    assert.equal(w.owner.subs, N + 1, 'the hub asks its source once for the list and once for each member');
    assert.deepEqual(w.drawn.rows.map((r) => r.id), w.owner.members.map((m) => `job#${m.key}`), 'in the list\'s own order');
    // The measurement the paging task's band is re-derived from (task 20261117-134010).
    console.log(`# ${N} members sent whole: ${w.seen.tx} tx, ${w.seen.bytes} bytes, ${ms} ms to every row`);
    w.draw.dispose();
  });

  it('pushes no member the connection already subscribes when the list later changes', async () => {
    const w = relayed();
    await until(all_in(w), 'every row with its data', wait_ms);
    w.seen.bodies.clear();
    w.seen.txs.length = 0;
    // The owner moves the board: reversed, one member left out and one new one added, in one tx.
    w.owner.ver_g = 2;
    w.owner.members = [...keys(N - 1, 1).reverse(), { kind: 'job', key: `j${N}` }];
    w.say({ type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 2, changes: [{ kind: 'jobs', key: 'board', data: {}, members: w.owner.members }] });
    await until(() => w.drawn.rows?.[0]?.id === `job#j${N - 1}` && w.drawn.rows.at(-1).doc.data !== undefined, 'the moved board with the new member\'s data', wait_ms);
    assert.deepEqual(w.drawn.rows.map((r) => r.id), w.owner.members.map((m) => `job#${m.key}`));
    // The hub held the list's change until its source answered the new member (wire rule 6).
    assert.deepEqual(w.seen.txs, [[`job/j${N}`, 'jobs/board']], 'the list and its new member, in one tx');
    assert.equal(w.twice(), 0);
    w.draw.dispose();
  });

  it('asks for a member its source does not have after the list\'s ready, and shows it missing in its slot', async () => {
    const w = relayed({ missing: ['j7'] });
    await until(() => w.drawn.rows?.[7]?.doc.error, 'the missing member\'s answer', wait_ms);
    assert.equal(w.drawn.rows[7].id, 'job#j7');
    assert.equal(w.drawn.rows[7].doc.state, 'missing');
    assert.equal(w.seen.sub, 2, 'the list, then the member the hub could not push');
    assert.equal(w.twice(), 0);
    w.draw.dispose();
  });
});

describe('a tab\'s own sub of a listed member whose push its hub still waits for', () => {
  it('is answered without the member\'s body again', async () => {
    const remote = new RemoteSource({ kinds: ['jobs', 'job'] });
    const hub = new Hub({ ver_base: 'H1', sources: [remote], auto: true });
    const asked = [];
    const handle = remote.connect({ send: (line) => { const m = decode(line); if (m.type === 'sub') asked.push(m); } });
    const say = (msg) => handle.receive(encode(msg));
    say({ type: 'welcome', ver_base: 'A', build: 's', actor: 'hub', proto: 1, owner: 'r1' });
    const got = [];
    const conn = hub.connect({ actor: 'user:ann', send: (msg) => got.push(msg) });
    conn.receive({ type: 'sub', id: 1, kind: 'jobs', key: 'board' });
    await until(() => asked.length === 1, 'the hub\'s sub of the list');
    say({ type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 1, changes: [{ kind: 'jobs', key: 'board', data: {}, members: [{ kind: 'job', key: 'j1' }] }] });
    say({ type: 'ready', id: asked[0].id, version: { ver_base: 'A', ver_g: 1 } });
    await until(() => asked.length === 2, 'the hub\'s own sub of the member');
    // The tab reads the row before the member's push and asks for it itself.
    conn.receive({ type: 'sub', id: 2, kind: 'job', key: 'j1' });
    await new Promise((resolve) => setTimeout(resolve, 5)); // the hub takes it up and waits on its source
    say({ type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 1, changes: [{ kind: 'job', key: 'j1', data: { n: 1 } }] });
    say({ type: 'ready', id: asked[1].id, version: { ver_base: 'A', ver_g: 1 } });
    await until(() => got.filter((m) => m.type === 'ready').length === 2, 'both answers');
    const bodies = got.filter((m) => m.type === 'tx').flatMap((m) => m.changes).filter((c) => c.key === 'j1');
    assert.equal(bodies.length, 1, 'the push alone');
    assert.equal(bodies[0].pushed, true);
    const order = got.filter((m) => m.type !== 'welcome').map((m) => (m.type === 'tx' ? `tx ${m.changes.map((c) => c.key).join(',')}` : `${m.type} ${m.id}`));
    assert.deepEqual(order.slice(0, 2), ['tx board', 'tx j1'], 'the list goes out at once, and both answers after the member\'s push');
    assert.deepEqual(order.slice(2).sort(), ['ready 1', 'ready 2']);
  });
});

// A list of one owner, in the hub's process, names boards of another in its own: the hub holds a board from
// Ann's read of it, and Bo subscribes the list while the source's answer to the resume of that board is open.
describe('a list naming a member whose resume its relaying hub still waits for', () => {
  const ids = ['b', 'x'];

  async function held({ ver_g = 4 } = {}) {
    const lists = new Source({ owner: 'lists', ver_base: 'L', ver_g: 1, kinds: ['cards'],
      docs: [{ kind: 'cards', key: 'all', data: {}, members: ids.map((key) => ({ kind: 'board', key })) }] });
    const remote = new RemoteSource({ kinds: ['board'] });
    const hub = new Hub({ ver_base: 'H1', sources: [lists, remote], auto: true });
    const sent = [];
    let handle = null;
    let run = null;
    const open = (ver_base = 'r1-a') => {
      run = ver_base;
      handle = remote.connect({ send: (line) => sent.push(decode(line)) });
      handle.receive(encode({ type: 'welcome', ver_base, build: 's', actor: 'hub', proto: 1, owner: 'r1' }));
    };
    const say = (msg) => handle.receive(encode(msg));
    const asked = async (key) => {
      let msg;
      await until(() => (msg = sent.findLast((m) => m.type === 'sub' && m.key === key)), `the hub's sub of ${key}`);
      return msg.id;
    };
    // The source's answer to the hub's `sub` of a board: the doc whole at `at`, or `unchanged` with no `n`.
    const answer = async (key, at, n) => {
      const id = await asked(key);
      if (n !== undefined) {
        say({ type: 'tx', owner: 'r1', ver_base: run, ver_g: at,
          changes: [{ kind: 'board', key, data: { n }, flux: null, viewers: null, lock: null, not_live: null }] });
      }
      say({ type: 'ready', id, version: { ver_base: run, ver_g: at }, ...(n === undefined ? { unchanged: true } : {}) });
    };
    open();
    const ann = tab(in_memory(() => hub).transport, { hold: ids });
    await answer('b', ver_g, 1);
    await answer('x', ver_g, 1);
    await until(() => live(ann.b) && live(ann.x), 'both boards from the source');
    const drop = () => { handle.closed(); sent.length = 0; };

    // Bo's page draws the list's rows. `frames` are what it showed of board b.
    const bo = () => {
      const store = new Store().register(Board, Cards);
      const link = new Link({ store, transport: in_memory(() => hub, { actor: 'user:bo' }).transport, retry_ms: 1 });
      links.push(link);
      link.start();
      const frames = [];
      const reader = detached(() => {
        const n = store.doc('cards', 'all').combined()?.rows.find((r) => r.doc.key === 'b')?.doc.data?.n;
        if (n !== undefined && n !== frames.at(-1)) frames.push(n);
      });
      const list = store.doc('cards', 'all');
      return { frames, list, b: () => store.peek('board', 'b'), dispose: () => reader.dispose() };
    };
    return { open, drop, answer, bo };
  }

  // The list has reached Bo, and the hub has had time to send the member it holds.
  const listed_to = async (page) => {
    await until(() => page.list.data !== undefined, 'the list');
    await nextTurn();
  };

  it('pushes the new run\'s data after its source restarted', async () => {
    const w = await held();
    w.drop();
    w.open('r1-b');
    const bo = w.bo();
    await listed_to(bo);
    assert.deepEqual(bo.frames, [], 'nothing of the old run');
    await w.answer('b', 1, 2);
    await w.answer('x', 1, 1);
    await until(() => bo.frames.length, 'board b');
    await nextTurn();
    assert.deepEqual([bo.frames, bo.b().version], [[2], { ver_base: 'r1-b', ver_g: 1 }]);
    bo.dispose();
  });

  it('pushes the changed data after a reconnect where another resume has raised the owner\'s version', async () => {
    const w = await held();
    w.drop();
    w.open();
    await w.answer('x', 12, 2);
    const bo = w.bo();
    await listed_to(bo);
    assert.deepEqual(bo.frames, [], 'nothing from before the drop');
    await w.answer('b', 11, 2);
    await until(() => bo.frames.length, 'board b');
    await nextTurn();
    assert.deepEqual(bo.frames, [2]);
    bo.dispose();
  });

  it('pushes the held data once the resume is answered unchanged', async () => {
    const w = await held();
    w.drop();
    w.open();
    const bo = w.bo();
    await listed_to(bo);
    assert.deepEqual(bo.frames, []);
    await w.answer('x', 4);
    await w.answer('b', 4);
    await until(() => bo.frames.length, 'board b');
    assert.deepEqual([bo.frames, bo.b().version], [[1], { ver_base: 'r1-a', ver_g: 4 }]);
    bo.dispose();
  });

  it('waits for the next connection when one closed on the resume after the owner had moved on', async () => {
    const w = await held();
    w.drop();
    w.open();
    await w.answer('x', 12, 2);
    w.drop();
    const bo = w.bo();
    await listed_to(bo);
    assert.deepEqual(bo.frames, [], 'the held board may be older than what the hub would stamp it');
    w.open();
    await w.answer('x', 12);
    await w.answer('b', 11, 2);
    await until(() => bo.frames.length, 'board b');
    await nextTurn();
    assert.deepEqual(bo.frames, [2]);
    bo.dispose();
  });
});

describe('a relayed list change that names a member its hub must ask for', () => {
  it('reaches the tab in one tx with the member, and the action that made it is answered after', async () => {
    const remote = new RemoteSource({ kinds: ['jobs', 'job'] });
    const hub = new Hub({ ver_base: 'H1', sources: [remote], auto: true });
    const asked = [];
    const handle = remote.connect({ send: (line) => { const m = decode(line); if (m.type === 'sub' || m.type === 'method') asked.push(m); } });
    const say = (msg) => handle.receive(encode(msg));
    say({ type: 'welcome', ver_base: 'A', build: 's', actor: 'hub', proto: 1, owner: 'r1' });
    const got = [];
    // The action's `ack` says only that the hub took it.
    const conn = hub.connect({ actor: 'user:ann', send: (msg) => { if (msg.type !== 'ack') got.push(msg); } });
    conn.receive({ type: 'sub', id: 1, kind: 'jobs', key: 'board' });
    await until(() => asked.length === 1, 'the hub\'s sub of the list');
    say({ type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 1, changes: [{ kind: 'jobs', key: 'board', data: {}, members: [] }] });
    say({ type: 'ready', id: asked[0].id, version: { ver_base: 'A', ver_g: 1 } });
    await until(() => got.some((m) => m.type === 'ready'), 'the list\'s ready');
    got.length = 0;
    // The tab adds a job; its owner adds it to the board in one tx and answers.
    conn.receive({ type: 'method', id: 2, req: 't.1', name: 'add', kind: 'jobs', key: 'board', params: {}, version: null });
    await until(() => asked.length === 2, 'the action at the owner');
    say({ type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 2, changes: [{ kind: 'jobs', key: 'board', patch: {}, base: 1, members: [{ kind: 'job', key: 'j1' }], by: 'user:ann' }] });
    say({ type: 'result', id: asked[1].id });
    await until(() => asked.length === 3, 'the hub\'s own sub of the new member');
    assert.deepEqual(got, [], 'nothing reaches the tab before the member');
    say({ type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 2, changes: [{ kind: 'job', key: 'j1', data: { n: 1 } }] });
    say({ type: 'ready', id: asked[2].id, version: { ver_base: 'A', ver_g: 2 } });
    await until(() => got.some((m) => m.type === 'result'), 'the action\'s answer');
    assert.deepEqual(got.map((m) => (m.type === 'tx' ? `tx ${m.changes.map((c) => c.key).join(',')}` : m.type)), ['tx board,j1', 'result']);
    const [list, member] = got[0].changes;
    assert.deepEqual([list.members, list.by, member.pushed, member.data], [[{ kind: 'job', key: 'j1' }], 'user:ann', true, { n: 1 }]);
  });
});

describe('inactive hosts and unused subscriptions through Link and Hub', () => {
  it('keeps an inactive host\'s subscription warm through quiet updates and drops it on reconnect', async () => {
    const w = lists_world([], { cards: [card('a', 1)], jobs: [job('j1', 10)] });
    const t = list_tab(w, { store: {} });
    const shown = world.observable({ panel: false });
    const keep = track(stand_in('keep'), (h) => { h.out = t.store.doc('card', 'a').data?.n ?? null; });
    const panel = track(stand_in('panel'), (h) => { if (!shown.panel) return; h.out = t.store.doc('job', 'j1').data?.n ?? null; });
    try {
      await until(() => keep.host.out === 1, 'active card drawn');
      await settled();
      assert.deepEqual([panel.draws, t.sent('sub')], [1, ['card/a']], 'inactive panel draws and subscribes nothing');

      shown.panel = true;
      await until(() => panel.host.out === 10, 'shown panel drawn');
      assert.deepEqual(t.sent('sub'), ['card/a', 'job/j1']);

      // Hide the panel: draws stop, subscription stays warm, hub commits update doc_db quietly.
      shown.panel = false;
      await settled();
      assert.deepEqual(t.sent('unsub'), [], 'default cache keeps idle subscription warm');
      const draws_before = panel.draws;
      w.depot.commit([{ kind: 'job', key: 'j1', data: { n: 20 } }]);
      await until(() => t.store.peek('job', 'j1').data?.n === 20, 'quiet update landed in store');
      await settled();
      assert.deepEqual([panel.draws, panel.host.out], [draws_before, 10], 'no redraw while inactive');

      // Show again: draws updated value with no second sub.
      shown.panel = true;
      await settled();
      assert.deepEqual([panel.host.out, t.sent('sub')], [20, ['card/a', 'job/j1']]);

      // Hide again and reconnect: idle job/j1 is dropped, only active card/a is resumed.
      shown.panel = false;
      await settled();
      assert.equal(t.store.idle.size, 1);
      await reconnect(w, t, () => {});
      assert.deepEqual(t.sent('sub', 2), ['card/a'], 'reconnect resumes only actively observed docs');
      assert.deepEqual(t.sent('unsub', 2), [], 'no spurious unsub on new connection');
      const j1 = t.store.peek('job', 'j1');
      assert.deepEqual([j1.live, j1.cached, t.store.idle.size], [false, true, 0]);
      assert.equal(t.replayed().violation, null);
    } finally {
      keep.disconnect();
      panel.disconnect();
      await settled();
    }
  });
});
