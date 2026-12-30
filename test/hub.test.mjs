// The in-memory hub (gad/hub.mjs): every wire fixture a correct hub can
// produce is replayed against it from its `hub` section (protocol/wire.md,
// *Replaying a fixture against a hub*), and its source-side contracts are
// tested directly: actions, collections and pushed relations, presence and
// flux, restarts, transport faults, request accounting, the drain, serving
// requests as they arrive, and the sign of life of a request that takes time.
// The member tests, the serving tests and the sign-of-life tests replay what
// the hub itself said through the reference replayer.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { compare, load_fixtures, replay } from '../protocol/replay.mjs';
import { Hub, Refusal, Source, WORKING_MS } from '../gad/hub.mjs';
import { RemoteSource } from '../gad/hub-source.mjs';
import { demand_of, subscribed_of } from './support/link.mjs';

// @tt-exercises gad/hub.mjs, gad/hub-flux.mjs, gad/hub-stream.mjs, gad/memory-source.mjs

const fixtures = load_fixtures();

// A kind's handler that lets every actor run every action: each source names its kinds' handlers itself.
const open = () => true;

// Canonical JSON, so messages compare whatever their key order.
const canon = (v) => JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));

/**
 * Replays a fixture's client steps and hub events against a Hub. Returns the
 * conversation the hub actually produced, and per connection the server
 * messages it sent and the fixture's. A fixture's `working` steps are left out:
 * a hub says `working` by its clock (wire rule 18), and no time passes here.
 */
async function drive(fixture) {
  const spec = fixture.hub;
  const sources = new Map(spec.sources.map((s) => [s.owner, new Source({ ...s, authorize: Object.fromEntries((s.allow ?? []).map((kind) => [kind, open])) })]));
  const make = (ver_base) => new Hub({ ver_base, build: spec.build, sources: [...sources.values()], relations: spec.relations ?? {},
    part_items: spec.part_items ?? Infinity });
  const hubs = [make(spec.ver_base)];
  const conns = [];
  const steps = [];
  const sent = new Map();
  const wanted = new Map();
  const flush = async () => { for (const h of hubs) await h.flush(); };
  const conn_no = (step) => step.conn ?? conns.length;

  for (const [i, step] of fixture.steps.entries()) {
    for (const op of spec.events?.[i] ?? []) {
      if (op.op === 'commit') sources.get(op.owner).commit(op.changes, { ver_g: op.ver_g });
      else if (op.op === 'viewed') [...sources.values()].find((s) => s.kinds.has(op.kind)).presence(op.kind, op.key, op.actor, true);
      else if (op.op === 'restart') sources.get(op.owner).restart(op.ver_base);
      else if (op.op === 'hub') hubs.push(make(op.ver_base));
      else if (op.op === 'stop') hubs.at(-1).stop();
      else if (op.op === 'fault') conns[op.conn - 1].fault(op.fault);
      else if (op.op === 'inject') conns[op.conn - 1].inject(op.tx);
      else if (op.op === 'upstream') hubs.at(-1).reach(sources.get(op.owner), op.down);
      else throw new Error(`${fixture.name}: unknown hub op ${op.op}`);
    }
    if (step.event === 'connect') {
      // A hub that has said `offline` welcomes no new connection (wire rule 13): the fixture's tab
      // sees that one close with nothing sent on it.
      const hub = hubs.at(-1);
      conns.push(hub.stopping ? { out: [], close() {}, receive() {} } : hub.connect({ actor: spec.actor }));
      steps.push(step);
    } else if (step.event === 'close') {
      const conn = conns[conn_no(step) - 1];
      conn.close();
      conn.out.length = 0; // what the hub sent and the tab did not receive before the close is lost with it
      steps.push(step);
    } else if (step.from === 'client') {
      conns[conn_no(step) - 1].receive(step.msg);
      steps.push({ ...step, conn: conn_no(step) });
    } else if (step.msg.type !== 'working') {
      const n = conn_no(step);
      const conn = conns[n - 1];
      if (!conn.out.length) await flush();
      const msg = conn.out.shift();
      if (!wanted.has(n)) { wanted.set(n, []); sent.set(n, []); }
      wanted.get(n).push(canon(step.msg));
      if (msg) { sent.get(n).push(canon(msg)); steps.push({ from: 'server', msg, conn: n }); }
    }
  }
  for (const [i, c] of conns.entries()) {
    if (!sent.has(i + 1)) { sent.set(i + 1, []); wanted.set(i + 1, []); }
    sent.get(i + 1).push(...c.out.map(canon));
  }
  return { conversation: { ...fixture, steps }, sent, wanted };
}

describe('the in-memory hub replays the wire fixtures', () => {
  it('has a hub section on every fixture a correct hub produces', () => {
    const missing = fixtures.filter((f) => !f.expect.violation && !f.hub).map((f) => f.name);
    assert.deepEqual(missing, []);
  });

  for (const f of fixtures.filter((x) => x.hub)) {
    it(`${f.name}`, async () => {
      const { conversation, sent, wanted } = await drive(f);
      assert.deepEqual(compare(f.expect, replay(conversation)), [], 'the conversation the hub produced');
      for (const [n, want] of wanted) assert.deepEqual([...sent.get(n)].sort(), [...want].sort(), `connection ${n}'s server messages`);
    });
  }
});

// A source and a hub with one connection for user:ann, subscribed to nothing. Unless a test
// gives its own handlers, every kind of the source is open.
function setup({ docs = [], actions, relations, kinds = [], leaving_ms,
  authorize = Object.fromEntries([...kinds, ...docs.map((d) => d.kind)].map((kind) => [kind, open])) } = {}) {
  const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds, docs, actions, authorize });
  const hub = new Hub({ ver_base: 'H', sources: [source], relations, leaving_ms });
  const conn = hub.connect({ actor: 'ann' });
  conn.take();
  let id = 0;
  // The answers, without a method's ack, which 'ack a method on receipt' pins.
  const ask = async (msg) => { conn.receive({ id: ++id, ...msg }); await hub.flush(); return conn.take().filter((m) => m.type !== 'ack'); };
  return { source, hub, conn, ask };
}

const board = (key, data) => ({ kind: 'board', key, data });
const job = (key, data) => ({ kind: 'job', key, data });
const ref = (kind, key) => ({ kind, key });
// A change as the hub sends a doc whole: all four fields, null for each one its source has not set.
const whole = (c) => ({ flux: null, viewers: null, lock: null, not_live: null, ...c });

/**
 * A hub over `sources` with one connection for user:ann whose conversation is
 * recorded as fixture steps. `send` sends a request and returns its id; `ask`
 * sends one, waits until the hub is idle and returns what it sent since;
 * `heard` returns what it sent by itself; `replayed(cache)` is the reference
 * replayer's outcome for the conversation so far.
 */
function talk(sources, { relations, working_ms } = {}) {
  const hub = new Hub({ ver_base: 'H', sources, relations, working_ms });
  const conn = hub.connect({ actor: 'ann' });
  const steps = [{ event: 'connect' }];
  let id = 0;
  const heard = () => { const out = conn.take(); for (const msg of out) steps.push({ from: 'server', msg }); return out; };
  const send = (msg) => {
    steps.push({ from: 'client', msg: { id: ++id, ...msg } });
    conn.receive({ id, ...msg });
    return id;
  };
  const ask = async (msg) => {
    send(msg);
    await hub.flush();
    return heard().filter((m) => m.type !== 'ack');
  };
  heard();
  return { hub, conn, send, ask, heard, replayed: (cache = []) => replay({ start: { cache }, steps }) };
}

// An office owning the list `boards/all` with `members`, and a depot owning `jobs`.
function two_owners(members, jobs, { office_g = 7, depot_g = 3 } = {}) {
  const list = { kind: 'boards', key: 'all', data: {}, members };
  const office = new Source({ owner: 'r1', ver_base: 'A', ver_g: office_g, kinds: ['boards'], docs: [list] });
  const depot = new Source({ owner: 'depot', ver_base: 'N', ver_g: depot_g, kinds: ['job'], docs: jobs });
  return { office, depot };
}

describe('actions run in the source', () => {
  it('ack a method on receipt, before it runs', async () => {
    const { hub, conn } = setup({ docs: [board('b', {})] });
    conn.receive({ type: 'method', id: 1, req: 't.1', name: 'set', kind: 'board', key: 'b', params: { n: 1 }, version: null });
    assert.deepEqual(conn.take(), [{ type: 'ack', id: 1 }], 'acked before the hub processed anything');
    await hub.flush();
    assert.deepEqual(conn.take().map((m) => m.type), ['result']);
  });

  it('run a req once per actor: a resend gets the first answer, or waits for the run in progress', async () => {
    let runs = 0;
    let release;
    const gate = new Promise((r) => { release = r; });
    const actions = { board: { async inc(_, tx) { runs++; await gate; tx.set(this, { n: this.data.n + 1 }); return this.data.n + 1; } } };
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, authorize: { board: open }, docs: [board('b', { n: 0 })], actions });
    const first = source.run('inc', 'board', 'b', {}, { actor: 'ann', req: 't.1' });
    const again = source.run('inc', 'board', 'b', {}, { actor: 'ann', req: 't.1' });
    release();
    const answer = { result: 1, versions: [{ owner: 'r1', ver_base: 'A', ver_g: 2 }] };
    assert.deepEqual([await first, await again], [answer, answer]);
    assert.deepEqual(await source.run('inc', 'board', 'b', {}, { actor: 'ann', req: 't.1' }), answer, 'after it ended');
    assert.equal(runs, 1);
    await source.run('inc', 'board', 'b', {}, { actor: 'bo', req: 't.1' });
    assert.equal(runs, 2, 'another actor\'s req is its own');
  });

  // A tab sends an unanswered action again however long it was away, so no number of later answers drops one.
  for (const version of [null, { ver_base: 'A', ver_g: 1 }]) {
    it(`answer an action sent again with its first answer after 10 000 others, ${version ? 'at the version it was decided on' : 'naming no version'}`, async () => {
      let runs = 0;
      const actions = { board: { inc(_, tx) { runs++; tx.set(this, { n: this.data.n + 1 }); return this.data.n + 1; }, note() {} } };
      const docs = [board('b', { n: 4 }), board('other', {})];
      const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, authorize: { board: open }, docs, actions });
      const first = await source.run('inc', 'board', 'b', {}, { actor: 'ann', req: 't.1', version });
      for (let i = 0; i < 10_000; i++) await source.run('note', 'board', 'other', {}, { actor: 'bo', req: `q.${i}` });
      const again = await source.run('inc', 'board', 'b', {}, { actor: 'ann', req: 't.1', version });
      assert.deepEqual([again, runs, source.view('board', 'b').data.n], [first, 1, 5]);
      assert.equal(first.result, 5);
    });
  }

  it('answer a Refusal with an unknown class as internal', async (ctx) => {
    ctx.mock.method(console, 'error', () => {});
    const actions = { board: { odd() { throw new Refusal('weird', 'x'); } } };
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, authorize: { board: open }, docs: [board('b', {})], actions });
    const hub = new Hub({ ver_base: 'H1', sources: [source] });
    const conn = hub.connect({ actor: 'ann' });
    conn.take();
    conn.receive({ type: 'method', id: 1, req: 't.1', name: 'odd', kind: 'board', key: 'b', params: {}, version: null });
    await hub.flush();
    assert.deepEqual(conn.take().at(-1), { type: 'result', id: 1, error: { class: 'internal', why: 'x' } });
  });

  it('keep no req for a refusal or a dry run, which changed nothing', async () => {
    let fail = true;
    const actions = { board: { flaky(_, tx) { if (fail) throw new Refusal('transient', 'busy'); tx.set(this, { ok: true }); return 'ok'; } } };
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, authorize: { board: open }, docs: [board('b', {})], actions });
    await assert.rejects(source.run('flaky', 'board', 'b', {}, { actor: 'ann', req: 't.1' }), /busy/);
    fail = false;
    assert.equal((await source.run('flaky', 'board', 'b', {}, { actor: 'ann', req: 't.1' })).result, 'ok', 'the resend runs');
    await source.run('set', 'board', 'b', { n: 1, dry_run: true }, { actor: 'ann', req: 't.2' });
    const sent_again = await source.run('set', 'board', 'b', { n: 1 }, { actor: 'ann', req: 't.2' });
    assert.equal(sent_again.versions.length, 1, 'the resend runs and commits');
  });

  it('answer a resent req on another hub with the stored answer, without running it again', async () => {
    let runs = 0;
    const actions = { board: { inc(_, tx) { runs++; tx.set(this, { n: this.data.n + 1 }); return 'inc'; } } };
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, authorize: { board: open }, docs: [board('b', { n: 0 })], actions });
    const msg = { type: 'method', req: 't.1', name: 'inc', kind: 'board', key: 'b', params: {}, version: null };
    const h1 = new Hub({ ver_base: 'H1', sources: [source] });
    const c1 = h1.connect({ actor: 'ann' });
    c1.receive({ ...msg, id: 1 });
    await h1.flush();
    const h2 = new Hub({ ver_base: 'H2', sources: [source] });
    const c2 = h2.connect({ actor: 'ann' });
    c2.take();
    c2.receive({ ...msg, id: 7 });
    await h2.flush();
    assert.deepEqual(c2.take(), [{ type: 'ack', id: 7 }, { type: 'result', id: 7, result: 'inc', versions: [{ owner: 'r1', ver_base: 'A', ver_g: 2 }] }]);
    assert.equal(runs, 1);
  });

  it('call the action with the doc as this and a tx that creates, sets and removes', async () => {
    let seen;
    const actions = { list: {
      add({ name }, tx) {
        seen = this;
        const todo = tx.create('todo', { name, done: false });
        tx.set(this, { todos: [...this.data.todos, todo.key] });
        tx.remove({ kind: 'todo', key: 'old' });
        return todo.key;
      },
    } };
    const { source, ask } = setup({ docs: [{ kind: 'list', key: 'l', data: { todos: ['old'] } }, { kind: 'todo', key: 'old', data: { name: 'x' } }], actions });
    await ask({ type: 'sub', kind: 'list', key: 'l' });
    await ask({ type: 'sub', kind: 'todo', key: 'old' });
    const out = await ask({ type: 'method', name: 'add', kind: 'list', key: 'l', params: { name: 'milk' }, version: null });
    assert.equal(seen.kind, 'list');
    assert.deepEqual(seen.data, { todos: ['old'] });
    assert.ok(Object.isFrozen(seen.data));
    assert.equal(out.length, 2, 'one tx, then the result');
    const [tx, result] = out;
    assert.equal(tx.type, 'tx');
    assert.equal(tx.ver_g, 2);
    assert.deepEqual(tx.changes, [
      { kind: 'list', key: 'l', data: { todos: ['old', 'todo-1'] }, by: 'ann' },
      { kind: 'todo', key: 'old', gone: true, by: 'ann' },
    ], 'the created todo is not sent to a tab that holds nothing naming it');
    assert.deepEqual(result, { type: 'result', id: 3, result: 'todo-1', versions: [{ owner: 'r1', ver_base: 'A', ver_g: 2 }] });
    assert.deepEqual(source.docs.get('todo/todo-1').data, { name: 'milk', done: false });
  });

  it('reject a whole batch whose later change cannot apply, and send the next valid batch as one tx', async () => {
    const { source, conn, ask } = setup({ docs: [board('b', { n: 1 }), board('c', { n: 1 })] });
    await ask({ type: 'sub', kind: 'board', key: 'b' });
    await ask({ type: 'sub', kind: 'board', key: 'c' });
    source.presence('board', 'b', 'bo', true);
    const before = [source.ver_g, source.docs.get('board/b'), source.docs.get('board/c')];
    assert.throws(() => source.commit([{ kind: 'board', key: 'b', gone: true }, { kind: 'board', key: 'x', gone: true }]), /does not have/);
    assert.throws(() => source.commit([{ kind: 'board', key: 'c', patch: { n: 2 } }, { kind: 'board', key: 'c', patch: { n: 3 }, append: ['x'] }]), /beside a patch/);
    assert.throws(() => source.commit([{ kind: 'board', key: 'c', data: { n: 4 } }], { ver_g: 1 }), RangeError);
    assert.deepEqual([source.ver_g, source.docs.get('board/b'), source.docs.get('board/c')], before);
    assert.deepEqual(conn.take(), [], 'a rejected batch is relayed to nobody');
    assert.deepEqual(source.commit([{ kind: 'board', key: 'c', patch: { n: 5 } }]), { owner: 'r1', ver_base: 'A', ver_g: 2 });
    const [tx, ...rest] = conn.take();
    assert.deepEqual([tx.ver_g, rest], [2, []]);
    assert.deepEqual(tx.changes.map((c) => [c.key, c.data ?? c.patch, c.viewers]), [['c', { n: 5 }, undefined], ['b', undefined, ['bo']]]);
    assert.deepEqual(source.docs.get('board/b').data, { n: 1 });
  });

  it('reject a change without a key before storing or publishing it', () => {
    const { source } = setup({ kinds: ['board'] });
    assert.throws(() => source.commit([{ kind: 'board', data: {} }]), TypeError);
    assert.equal(source.view('board', 'undefined'), undefined);
    assert.equal(source.ver_g, 1);
  });

  it('keep no doc that a rejected batch made before its failing change', () => {
    const { source } = setup({ kinds: ['board'] });
    assert.throws(() => source.commit([{ kind: 'board', key: 'new', data: {} }, { kind: 'board', key: 'x', gone: true }]), /does not have/);
    assert.deepEqual([source.ver_g, source.view('board', 'new')], [1, undefined]);
  });

  it('give every kind a built-in set that merges params, and answer no change with empty versions', async () => {
    const { ask } = setup({ docs: [board('b', { name: 'Main', cols: { n: 3, w: 1 } })] });
    await ask({ type: 'sub', kind: 'board', key: 'b' });
    const [tx, result] = await ask({ type: 'method', name: 'set', kind: 'board', key: 'b', params: { cols: { n: 4 } }, version: null });
    assert.deepEqual(tx.changes[0].data, { name: 'Main', cols: { n: 4, w: 1 } });
    assert.deepEqual(result.versions, [{ owner: 'r1', ver_base: 'A', ver_g: 2 }]);
    assert.deepEqual(await ask({ type: 'method', name: 'set', kind: 'board', key: 'b', params: { cols: { n: 4 } }, version: null }),
      [{ type: 'result', id: 3, versions: [] }]);
  });

  it('keep a version current across changes that carry only flux or viewers', async () => {
    const { source, hub, ask } = setup({ docs: [board('b', { n: 1 })] });
    const v = { ver_base: 'A', ver_g: 1 };
    await ask({ type: 'flux', kind: 'board', key: 'b', field: 'n', value: 2 });
    await ask({ type: 'unflux', kind: 'board', key: 'b', field: 'n' });
    hub.connect({ actor: 'bo' }).receive({ type: 'viewed', kind: 'board', key: 'b' });
    await hub.flush();
    assert.equal(source.ver_g, 4, 'three commits of flux and presence');
    const [result] = await ask({ type: 'method', name: 'set', kind: 'board', key: 'b', params: { data: { n: 2 } }, version: v });
    assert.equal(result.error, undefined, 'a save sent right after its unflux is not stale');
    const [late] = await ask({ type: 'method', name: 'set', kind: 'board', key: 'b', params: { data: { n: 3 } }, version: v });
    assert.deepEqual(late.error, { class: 'denied', why: 'stale version' }, 'a data change makes it stale');
  });

  it('refuse a create whose key another run took while the action waited', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const actions = { board: {
      async slow(_, tx) { tx.create('note', { v: 'a' }, 'x'); await gate; },
      fast(_, tx) { tx.create('note', { v: 'b' }, 'x'); },
    } };
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, authorize: { board: open }, docs: [board('b', {})], actions });
    const slow = source.run('slow', 'board', 'b', {}, { actor: 'ann' });
    await source.run('fast', 'board', 'b', {}, { actor: 'bo' });
    release();
    await assert.rejects(slow, { class: 'denied' });
    assert.deepEqual(source.docs.get('note/x').data, { v: 'b' });
  });

  it('take back a flux of a doc removed since', async () => {
    const { source, ask } = setup({ docs: [board('b', {})] });
    await ask({ type: 'flux', kind: 'board', key: 'b', field: 'n', value: 2 });
    source.commit([{ kind: 'board', key: 'b', gone: true }]);
    const [result] = await ask({ type: 'unflux', kind: 'board', key: 'b', field: 'n' });
    assert.equal(result.error, undefined);
    source.commit([{ kind: 'board', key: 'b', data: {} }]);
    source.flux('board', 'b', 'note', { value: 'x', actor: 'bo' });
    source.commit_pending();
    assert.deepEqual(source.docs.get('board/b').fields.flux, { note: { by: 'bo', value: 'x' } });
  });

  it('refuse a flux of a doc the source does not hold, and publish nothing of it', async () => {
    const { source, ask } = setup({ kinds: ['board'] });
    const [result] = await ask({ type: 'flux', kind: 'board', key: 'zz', field: 'n', value: 1 });
    assert.deepEqual(result.error, { class: 'not_found', why: 'no board zz' });
    assert.equal(source.commit_pending(), null);
    assert.equal(source.ver_g, 1);
  });

  // A source whose one `board` doc is `b`, with every board action open.
  const boards = (actions, docs = []) => new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['board'],
    authorize: { board: open }, docs: [board('b', { n: 0 }), ...docs], actions: { board: actions } });
  const by_ann = (source, name) => source.run(name, 'board', 'b', {}, { actor: 'ann' });

  it('refuse a create under a key that is held, or that the same action created', async () => {
    const source = boards({ held(_, tx) { tx.create('board', {}, 'b'); }, twice(_, tx) { tx.create('note', {}, 'x'); tx.create('note', {}, 'x'); } });
    await assert.rejects(by_ann(source, 'held'), { class: 'denied', message: 'board b exists' });
    await assert.rejects(by_ann(source, 'twice'), { class: 'denied', message: 'note x exists' });
    assert.deepEqual([source.ver_g, source.view('board', 'b').data, source.docs.has('note/x')], [1, { n: 0 }, false]);
  });

  it('commit nothing for a doc one action makes and removes, and one gone for a held doc it removes, makes and removes', async () => {
    const x = ref('log', 'x');
    const source = boards({
      brief(_, tx) { tx.remove(tx.create('log', {}, 'n')); },
      again(_, tx) { tx.remove(x); tx.create('log', {}, 'x'); tx.remove(x); },
    }, [{ ...x, data: {} }]);
    const t = talk([source]);
    await t.ask({ type: 'sub', ...x });
    assert.deepEqual((await by_ann(source, 'brief')).versions, []);
    assert.equal(source.docs.has('log/n'), false);
    await by_ann(source, 'again');
    assert.deepEqual(t.heard().flatMap((m) => m.changes), [{ ...x, gone: true, by: 'ann' }]);
    assert.equal(source.docs.has('log/x'), false);
  });

  it('refuse a change of a doc that does not exist, or that the action removed', async () => {
    const zz = ref('board', 'zz');
    const source = boards({
      set(_, tx) { tx.set(zz, {}); },
      members(_, tx) { tx.members(zz, []); },
      append(_, tx) { tx.append(zz, ['a']); },
      remove(_, tx) { tx.remove(zz); },
      removed(_, tx) { tx.remove(this); tx.set(this, { n: 1 }); },
    });
    for (const name of ['set', 'members', 'append', 'remove']) await assert.rejects(by_ann(source, name), { class: 'not_found', message: 'no board zz' });
    await assert.rejects(by_ann(source, 'removed'), { class: 'not_found', message: 'no board b' });
    assert.deepEqual([source.ver_g, source.view('board', 'b').data], [1, { n: 0 }]);
  });

  it('refuse to change, and remove only once, a doc removed while the action waited', async () => {
    for (const change of ['set', 'remove']) {
      const gate = Promise.withResolvers();
      const source = boards({ async slow(_, tx) { if (change === 'set') tx.set(this, { n: 1 }); else tx.remove(this); await gate.promise; } });
      const slow = by_ann(source, 'slow');
      source.commit([{ kind: 'board', key: 'b', gone: true }]);
      gate.resolve();
      if (change === 'set') await assert.rejects(slow, { class: 'not_found', message: 'no board b' });
      else assert.deepEqual((await slow).versions, []);
      assert.deepEqual([source.ver_g, source.docs.has('board/b')], [2, false]);
    }
  });

  it('merge what an action set before it waited into what the doc holds when it ends', async () => {
    const gate = Promise.withResolvers();
    const source = boards({ async slow(_, tx) { tx.set(this, { a: 1 }); await gate.promise; } });
    const slow = by_ann(source, 'slow');
    source.commit([{ kind: 'board', key: 'b', patch: { n: 5 } }]);
    gate.resolve();
    await slow;
    assert.deepEqual(source.view('board', 'b').data, { n: 5, a: 1 });
  });

  it('close with 1008 a connection whose sub has a push_members that is no boolean, and answer nothing', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', docs: [board('b', {})] });
    const hub = new Hub({ ver_base: 'H', sources: [source] });
    const closes = [];
    const conn = hub.connect({ actor: 'ann', on_close: (code, why) => closes.push([code, why]) });
    conn.take();
    conn.receive({ type: 'sub', id: 1, kind: 'board', key: 'b', push_members: 0 });
    await hub.flush();
    assert.deepEqual([closes, conn.take()], [[[1008, 'push_members is a boolean']], []]);
  });

  it('close with 1008 a connection whose flux or unflux has no field, and a source throws on one', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', docs: [board('b', {})] });
    const hub = new Hub({ ver_base: 'H', sources: [source] });
    for (const type of ['flux', 'unflux']) {
      const closes = [];
      const conn = hub.connect({ actor: 'ann', on_close: (code, why) => closes.push([code, why]) });
      conn.take();
      conn.receive({ type, id: 1, kind: 'board', key: 'b', value: 'x' });
      await hub.flush();
      assert.deepEqual([closes, conn.take()], [[[1008, `${type} needs a field`]], []]);
    }
    assert.throws(() => source.flux('board', 'b', /** @type {any} */ (undefined), { value: 'x', actor: 'ann' }),
      { name: 'TypeError', message: 'board/b: flux needs a field' });
    assert.equal(source.commit_pending(), null, 'the refused mark left nothing to commit');
    source.flux('board', 'b', 'name', { value: 'x', actor: 'ann' });
    source.commit_pending();
    assert.deepEqual(source.docs.get('board/b').fields.flux, { name: { by: 'ann', value: 'x' } });
  });

  it('refuse a flux, an unflux and a method of a kind no source has', async () => {
    const { ask } = setup({ docs: [board('b', {})] });
    const no = { class: 'not_found', why: 'no nokind k' };
    const at = { kind: 'nokind', key: 'k' };
    assert.deepEqual(await ask({ type: 'flux', ...at, field: 'name', value: 'x' }), [{ type: 'result', id: 1, error: no }]);
    assert.deepEqual(await ask({ type: 'unflux', ...at, field: 'name' }), [{ type: 'result', id: 2, error: no }]);
    assert.deepEqual(await ask({ type: 'method', name: 'set', ...at, params: {}, version: null }), [{ type: 'result', id: 3, error: no }]);
  });

  it('generate no key that a doc holds', async () => {
    const source = boards({ make(_, tx) { return tx.create('todo', {}).key; } }, [{ kind: 'todo', key: 'todo-1', data: { n: 1 } }]);
    assert.equal((await by_ann(source, 'make')).result, 'todo-2');
    assert.deepEqual(source.view('todo', 'todo-1').data, { n: 1 });
  });

  it('send a gone in the name of a source that committed nothing at ver_g 1', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', kinds: ['board'] });
    const t = talk([source]);
    const [tx] = await t.ask({ type: 'sub', kind: 'board', key: 'b', version: { ver_base: 'A', ver_g: 4 } });
    assert.deepEqual([tx.ver_g, tx.changes], [1, [{ kind: 'board', key: 'b', gone: true }]]);
    assert.equal(source.ver_g, 1);
  });

  it('refuse a patch of a doc with no data, and a change of an unknown doc that brings neither data nor not_live', () => {
    const source = boards({});
    source.commit([{ kind: 'card', key: 'c', not_live: { why: 'down' } }]);
    assert.throws(() => source.commit([{ kind: 'card', key: 'c', patch: { n: 1 } }]), /has no data/);
    assert.throws(() => source.commit([{ kind: 'board', key: 'zz', lock: { why: 'x' } }]), /without data or not_live/);
    assert.deepEqual([source.ver_g, source.view('card', 'c').data, source.docs.has('board/zz')], [2, undefined, false]);
  });

  it('send a doc one tx changes twice as one change with both', async () => {
    const { source, conn, ask } = setup({ docs: [board('c', {})] });
    await ask({ type: 'sub', kind: 'board', key: 'c' });
    source.commit([{ kind: 'board', key: 'c', patch: { a: 1 } }, { kind: 'board', key: 'c', patch: { b: 1 } }]);
    assert.deepEqual(conn.take().flatMap((m) => m.changes), [whole({ kind: 'board', key: 'c', data: { a: 1, b: 1 } })]);
    source.commit([{ kind: 'board', key: 'c', gone: true }, { kind: 'board', key: 'c', data: { c: 1 } }]);
    assert.deepEqual(conn.take().flatMap((m) => m.changes), [whole({ kind: 'board', key: 'c', data: { c: 1 } })]);
  });

  it('make a doc anew that one action removes and creates, with nothing left of the removed one', async () => {
    const x = ref('log', 'x');
    const actions = { board: { again(_, tx) { tx.remove(x); tx.create('log', { n: 2 }, 'x'); } } };
    const { source, ask } = setup({ actions, docs: [board('b', {}),
      { ...x, data: { n: 1 }, members: [ref('board', 'b')], lock: { why: 'old' }, stream: { id: 's1', items: ['a'] } }] });
    await ask({ type: 'sub', ...x });
    const [tx] = await ask({ type: 'method', name: 'again', kind: 'board', key: 'b', params: {}, version: null });
    assert.deepEqual(tx.changes, [whole({ ...x, data: { n: 2 }, members: [], by: 'ann' })]);
    const d = source.docs.get('log/x');
    assert.deepEqual([d.data, d.members, d.fields, d.stream], [{ n: 2 }, [], {}, null]);
  });

  it('share no part of a committed patch with its caller', () => {
    const { source } = setup({ docs: [board('b', {})] });
    const tags = ['a'];
    source.commit([{ kind: 'board', key: 'b', patch: { tags } }]);
    tags.push('b');
    assert.deepEqual(source.docs.get('board/b').data, { tags: ['a'] });
  });

  it('refuse to make a source without an owner or a ver_base', () => {
    const no = { name: 'TypeError', message: 'a source needs an owner and a ver_base' };
    for (const options of [{ ver_base: 'A' }, { owner: 'r1' }]) assert.throws(() => new Source(/** @type {any} */ (options)), no);
  });

  it('refuse an inherited object name as an action, of a kind with actions and of one without', async () => {
    for (const actions of [{ board: {} }, {}]) {
      const { source, ask } = setup({ docs: [board('b', {})], actions });
      for (const name of ['constructor', 'toString']) {
        const [answer] = await ask({ type: 'method', name, kind: 'board', key: 'b', params: {}, version: null });
        assert.deepEqual(answer.error, { class: 'not_found', why: `no action board.${name}` });
      }
      assert.equal(source.ver_g, 1, 'nothing was committed');
    }
  });

  it('refuse a stale version, what authorize refuses, a missing doc or action, and pass a Refusal on', async () => {
    const actions = { board: { close() { throw new Refusal('transient', 'source busy'); }, boom() { throw new Error('bug'); } } };
    const authorize = { board: ({ actor, name }) => (name === 'paid' ? `${actor} may not` : true) };
    const { source, ask } = setup({ docs: [board('b', { n: 1 })], actions, authorize });
    source.commit([{ kind: 'board', key: 'b', patch: { n: 2 } }]);
    const err = async (msg) => (await ask({ type: 'method', kind: 'board', key: 'b', params: {}, version: null, ...msg }))[0].error;
    assert.deepEqual(await err({ name: 'set', version: { ver_base: 'A', ver_g: 1 } }), { class: 'denied', why: 'stale version' });
    assert.deepEqual(await err({ name: 'set', version: { ver_base: 'Z', ver_g: 9 } }), { class: 'denied', why: 'stale version' });
    assert.deepEqual(await err({ name: 'paid' }), { class: 'denied', why: 'ann may not' });
    assert.deepEqual(await err({ name: 'nope' }), { class: 'not_found', why: 'no action board.nope' });
    assert.deepEqual(await err({ name: 'set', key: 'zz' }), { class: 'not_found', why: 'no board zz' });
    assert.deepEqual(await err({ name: 'close' }), { class: 'transient', why: 'source busy' });
    assert.deepEqual(await err({ name: 'boom' }), { class: 'internal', why: 'bug' });
    assert.equal(source.ver_g, 2, 'no refusal committed anything');
  });

  it('answer internal, once, an action whose result JSON cannot write', async () => {
    const loop = {};
    loop.self = loop;
    const actions = { board: { big: () => ({ n: 1n }), cycle: () => loop } };
    const { conn, ask } = setup({ docs: [board('b', {})], actions });
    for (const name of ['big', 'cycle']) {
      const answers = await ask({ type: 'method', name, kind: 'board', key: 'b', params: {}, version: null });
      assert.deepEqual(answers.map((m) => [m.type, m.error?.class]), [['result', 'internal']], name);
      assert.equal(conn.jobs.size, 0, `${name} is no longer open`);
    }
  });

  it('commit nothing of an action whose result or changes the wire cannot carry', async () => {
    const log = { kind: 'log', key: 'l' };
    const actions = { log: {
      result(_, tx) { tx.set(this, { n: 1 }); tx.tentative('log'); return { n: 1n }; },
      item(_, tx) { tx.append(this, [1n]); },
      data(_, tx) { tx.set(this, { n: 1n }); },
      member(_, tx) { tx.members(this, [{ kind: 'job' }]); },
    } };
    const { source, conn, ask } = setup({ docs: [{ ...log, data: {}, stream: { id: 's', items: [] } }], actions });
    await ask({ type: 'sub', ...log });
    for (const name of Object.keys(actions.log)) {
      const answers = await ask({ type: 'method', name, ...log, params: {}, version: null });
      assert.deepEqual(answers.map((m) => [m.type, m.error?.class]), [['result', 'internal']], name);
    }
    const d = source.docs.get('log/l');
    assert.deepEqual([d.data, d.stream.items, source.ver_g, source.reserved.size, conn.take()], [{}, [], 1, 0, []]);
    assert.throws(() => source.flux('log', 'l', 'n', { value: 1n, actor: 'ann' }), TypeError);
    assert.deepEqual([source.commit_pending(), conn.take()], [null, []], 'a mark no commit could carry is not kept for the next one');
    source.flux('log', 'l', 'name', { value: 'x', actor: 'ann' });
    source.commit_pending();
    assert.deepEqual(conn.take().flatMap((m) => m.changes.map((c) => c.flux)), [{ name: { by: 'ann', value: 'x' } }]);
  });

  it('refuse every action of a source given no handlers, the built-in set too', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [board('b', { n: 1 })], actions: { board: { inc(_, tx) { tx.set(this, { n: 2 }); } } } });
    const conn = new Hub({ ver_base: 'H', sources: [source] }).connect({ actor: 'ann' });
    conn.take();
    for (const [id, name] of [[1, 'set'], [2, 'inc'], [3, 'nope']]) conn.receive({ type: 'method', id, name, kind: 'board', key: 'b', params: { n: 9 }, version: null });
    await conn.hub.flush();
    assert.deepEqual(conn.take().filter((m) => m.type === 'result').map((m) => m.error),
      ['set', 'inc', 'nope'].map((name) => ({ class: 'denied', why: `no handler allows board.${name}` })), 'refused before the action is looked up');
    assert.deepEqual([source.ver_g, source.view('board', 'b').data], [1, { n: 1 }], 'nothing ran');
  });

  it('ask the handler of the doc\'s kind, so one actor is allowed on one kind and refused on another', async () => {
    const seen = [];
    const authorize = {
      board: (asked) => { seen.push(asked); return asked.actor === 'ann'; },
      job: ({ actor }) => actor === 'bo',
    };
    const { source, ask } = setup({ docs: [board('b', { n: 1 }), job('j', { n: 1 }), { kind: 'card', key: 'c', data: {} }], authorize });
    const method = (kind, key) => ask({ type: 'method', name: 'set', kind, key, params: { n: 2 }, version: null });
    assert.deepEqual((await method('board', 'b'))[0].versions, [{ owner: 'r1', ver_base: 'A', ver_g: 2 }], 'ann may change a board');
    assert.deepEqual((await method('job', 'j'))[0].error, { class: 'denied', why: 'no handler allows job.set' }, 'and not a job');
    assert.deepEqual((await method('card', 'c'))[0].error, { class: 'denied', why: 'no handler allows card.set' }, 'a kind with no handler is closed');
    assert.equal(source.view('job', 'j').data.n, 1);
    assert.deepEqual(seen.map((a) => ({ ...a, doc: { ...a.doc } })), [{ actor: 'ann', kind: 'board', key: 'b', name: 'set', params: { n: 2 },
      doc: { kind: 'board', key: 'b', data: { n: 1 }, members: null, version: { ver_base: 'A', ver_g: 1 } } }], 'the handler is given the actor, the action and the doc as it was');
  });

  it('allow only on true: a promise, a truthy value and an inherited name refuse, and a function is no handlers', async () => {
    const authorize = { board: ({ name }) => ({ later: Promise.resolve(true), yes: 1, empty: '' })[name] };
    const { source, ask } = setup({ docs: [board('b', {}), { kind: 'toString', key: 't', data: {} }], authorize });
    const err = async (name, kind = 'board', key = 'b') => (await ask({ type: 'method', name, kind, key, params: {}, version: null }))[0].error;
    for (const name of ['later', 'yes', 'empty']) assert.deepEqual(await err(name), { class: 'denied', why: `no handler allows board.${name}` });
    assert.deepEqual(await err('set', 'toString', 't'), { class: 'denied', why: 'no handler allows toString.set' });
    assert.equal(source.ver_g, 1);
    assert.throws(() => new Source({ owner: 'r1', ver_base: 'A', authorize: () => true }), TypeError);
  });

  it('publish nothing from an action that throws after writing, or from a dry run', async () => {
    const actions = { board: {
      half(_, tx) { tx.set(this, { n: 99 }); throw new Refusal('denied', 'no'); },
      plan(_, tx) { tx.set(this, { n: 5 }); return 'would set 5'; },
    } };
    const { source, conn, ask } = setup({ docs: [board('b', { n: 1 })], actions });
    await ask({ type: 'sub', kind: 'board', key: 'b' });
    await ask({ type: 'method', name: 'half', kind: 'board', key: 'b', params: {}, version: null });
    const out = await ask({ type: 'method', name: 'plan', kind: 'board', key: 'b', params: { dry_run: true }, version: null });
    assert.deepEqual(out, [{ type: 'result', id: 3, result: 'would set 5', versions: [] }]);
    assert.deepEqual(source.docs.get('board/b').data, { n: 1 });
    assert.equal(source.ver_g, 1);
    assert.equal(conn.jobs.size, 0);
  });

  it('refuse to set a doc with no data, rather than commit the patch as its whole data', () => {
    const actions = { board: { other(_, tx) { tx.set({ kind: 'card', key: 'c' }, { done: true }); } } };
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [board('b', {})], actions, authorize: { board: () => true } });
    source.commit([{ kind: 'card', key: 'c', not_live: { why: 'down' } }]);
    return assert.rejects(source.run('other', 'board', 'b', {}, { actor: 'ann' }), { class: 'transient', why: 'down' })
      .then(() => assert.deepEqual([source.ver_g, source.view('card', 'c').data], [2, undefined]));
  });

  it('refuse an action on a doc with no data, saying why its not_live says or that it is not read', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, authorize: { board: open } });
    source.commit([{ kind: 'board', key: 'x', not_live: { why: 'down' } }, { kind: 'board', key: 'y', not_live: {} }]);
    await assert.rejects(source.run('set', 'board', 'x', { n: 1 }, { actor: 'ann' }), { class: 'transient', why: 'down' });
    await assert.rejects(source.run('set', 'board', 'y', { n: 1 }, { actor: 'ann' }), { class: 'transient', why: 'not read' });
    assert.deepEqual([source.ver_g, source.view('board', 'x').data], [2, undefined]);
  });

  it('refuse an append to another doc with no data as they refuse a set of it', async () => {
    const card = { kind: 'card', key: 'c' };
    const actions = { board: { log(_, tx) { tx.append(card, ['a']); } } };
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [board('b', {})], actions, authorize: { board: () => true } });
    source.commit([{ ...card, not_live: { why: 'down' } }]);
    await assert.rejects(source.run('log', 'board', 'b', {}, { actor: 'ann' }), { class: 'transient', why: 'down' });
    assert.equal(source.ver_g, 2);
  });

  it('append each item as it was when it was appended', async () => {
    const actions = { board: { log(_, tx) { const row = { n: 1 }; tx.append(this, [row]); row.n = 2; tx.append(this, [row]); } } };
    const source = new Source({ owner: 'r1', ver_base: 'A', docs: [{ ...board('b', {}), stream: { id: 's' } }], actions, authorize: { board: () => true } });
    await source.run('log', 'board', 'b', {}, { actor: 'ann' });
    assert.deepEqual(source.docs.get('board/b').stream.items.map((x) => x.item), [{ n: 1 }, { n: 2 }]);
  });

  it('send one action as one tx to every connection holding what it changed, before the answer', async () => {
    const actions = { board: { two(_, tx) { tx.set(this, { n: 2 }); tx.set({ kind: 'board', key: 'c' }, { n: 2 }); } } };
    const { hub, ask } = setup({ docs: [board('b', { n: 1 }), board('c', { n: 1 })], actions });
    const bo = hub.connect({ actor: 'bo' });
    bo.receive({ type: 'sub', id: 1, kind: 'board', key: 'c' });
    await hub.flush();
    bo.take();
    await ask({ type: 'sub', kind: 'board', key: 'b' });
    const out = await ask({ type: 'method', name: 'two', kind: 'board', key: 'b', params: {}, version: null });
    assert.deepEqual(out.map((m) => m.type), ['tx', 'result']);
    assert.deepEqual(out[0].changes.map((c) => c.key), ['b']);
    const theirs = bo.take();
    assert.equal(theirs.length, 1);
    assert.deepEqual(theirs[0].changes, [{ kind: 'board', key: 'c', data: { n: 2 }, by: 'ann' }]);
    assert.equal(theirs[0].ver_g, out[0].ver_g, 'the same transaction');
  });
});

describe('collections and pushed relations', () => {
  const relations = { board: { owner: { kind: 'user' }, tags: { kind: 'tag', many: true, push: false } }, list: { items: { kind: 'board', many: true } } };
  const docs = [
    { kind: 'boards', key: 'all', data: {}, members: [{ kind: 'board', key: 'b1' }] },
    board('b1', { owner: 'ann', tags: ['t'] }), board('b2', { owner: 'bo' }),
    { kind: 'user', key: 'ann', data: { n: 'Ann' } }, { kind: 'user', key: 'bo', data: { n: 'Bo' } },
    { kind: 'tag', key: 't', data: {} },
  ];

  it('changes member delivery on a versioned sub and keeps the members subscribed or explicitly released', async () => {
    const { office, depot } = two_owners([ref('job', 'one'), ref('job', 'two'), ref('job', 'later')], [
      job('one', {}), job('two', {}),
    ]);
    const t = talk([office, depot]);
    const list = { type: 'sub', kind: 'boards', key: 'all' };
    const version = { ver_base: 'A', ver_g: 7 };
    await t.ask({ type: 'sub', kind: 'job', key: 'one' });
    const only = await t.ask({ ...list, push_members: false });
    assert.deepEqual(only.flatMap((m) => m.changes ?? []).map((c) => c.key), ['all']);
    depot.commit([job('later', {})]);
    assert.deepEqual(t.heard(), [], 'a newly available member is still only a pointer');
    await t.ask({ type: 'unsub', kind: 'job', key: 'two' });
    assert.deepEqual((await t.ask({ ...list, version })).map((m) => m.changes?.map((c) => [c.key, c.pushed]) ?? m.unchanged),
      [[['later', true]], true], 'upgrade pushes just the missing eligible member before ready');
    await t.ask({ ...list, push_members: false, version });
    depot.commit([{ kind: 'job', key: 'later', patch: { n: 2 } }, { kind: 'job', key: 'one', patch: { n: 1 } }]);
    assert.deepEqual(t.heard()[0].changes.map((c) => c.key), ['later', 'one']);
    assert.equal(t.replayed().violation, null);
  });

  // A source in the hub's process can commit in `want`, and that relay runs while the walk that called it has not
  // yet sent the row that names the owed member.
  it('asks once for an owed member of a pushed row when a later want commits before the row is sent', async () => {
    const came = Promise.withResolvers();
    const asked = [];
    const office = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['boards', 'board'], docs: [
      { kind: 'boards', key: 'all', data: {}, members: [ref('board', 'row')] },
      { kind: 'board', key: 'row', data: {}, members: [ref('job', 'far'), ref('tag', 'made')] },
    ] });
    const depot = new class extends Source {
      want(kind, key) { asked.push(`want ${key}`); return came.promise; }
      unwant(kind, key) { asked.push(`unwant ${key}`); }
    }({ owner: 'depot', ver_base: 'N', ver_g: 3, kinds: ['job'] });
    const maker = new class extends Source {
      want(kind, key) { if (!this.docs.has(`${kind}/${key}`)) this.commit([{ kind, key, data: {} }]); }
    }({ owner: 'maker', ver_base: 'M', ver_g: 1, kinds: ['tag'] });
    const t = talk([office, depot, maker]);
    t.send({ type: 'sub', kind: 'boards', key: 'all' });
    const served = t.hub.flush();
    await tick();
    assert.deepEqual(asked, ['want far']);
    depot.commit([job('far', {})]);
    came.resolve();
    await served;
    const sent = t.heard();
    assert.equal(asked.includes('unwant far'), false, 'nor was it let go once the row was sent');
    assert.deepEqual(sent.flatMap((m) => m.changes ?? []).map((c) => c.key).filter((key) => key === 'far'), ['far']);
    assert.equal(sent.at(-1).type, 'ready');
  });

  for (const [what, change, end] of [
    ['serves the list again when the connection was sent a newer one meanwhile', { patch: { n: 1 } }, { version: { ver_base: 'A', ver_g: 8 } }],
    ['confirms no version of a list that went gone meanwhile', { gone: true }, {}],
  ]) {
    it(`${what}, for an upgrade that waited for a member of another process`, async () => {
      const row = Promise.withResolvers();
      const { office, depot } = two_owners([ref('job', 'one')], []);
      depot.want = () => row.promise;
      const t = talk([office, depot]);
      const list = { type: 'sub', kind: 'boards', key: 'all' };
      await t.ask({ ...list, push_members: false });
      t.send({ ...list, version: { ver_base: 'A', ver_g: 7 } });
      const idle = t.hub.flush();
      assert.deepEqual(t.heard(), [], 'the answer waits for the member');
      office.commit([{ kind: 'boards', key: 'all', ...change }]);
      assert.deepEqual(t.heard().map((m) => m.ver_g), [8]);
      depot.commit([job('one', {})]);
      row.resolve();
      await idle;
      assert.deepEqual(t.heard().at(-1), { type: 'ready', id: 2, ...end });
      assert.equal(t.replayed().violation, null);
    });
  }

  it('answers an action that left an empty slot in a pushed relation with the change and its referents', async () => {
    const source = new Source({ owner: 'r', ver_base: 'A', ver_g: 1, authorize: { board: open },
      docs: [board('b', {}), { ...ref('user', 'ann'), data: {} }],
      actions: { board: { own(_, tx) { tx.set(this, { owners: [undefined, 'ann'] }); } } } });
    const t = talk([source], { relations: { board: { owners: { kind: 'user', many: true } } } });
    await t.ask({ type: 'sub', ...ref('board', 'b') });
    const out = await t.ask({ type: 'method', req: 't.1', name: 'own', ...ref('board', 'b'), params: {}, version: null });
    assert.deepEqual(out.map((m) => m.type), ['tx', 'result']);
    assert.deepEqual(out[0].changes.map((c) => c.key), ['b', 'ann']);
  });

  it('honors a collection-only sub while another collection pushes it during its load, including its pushed relation', async () => {
    const loading = Promise.withResolvers();
    const source = new Source({ owner: 'r', ver_base: 'A', ver_g: 1, load: ({ key }) => key === 'child' ? loading.promise : undefined,
      docs: [
        { ...ref('list', 'parent'), data: {}, members: [ref('list', 'child')] },
        { ...ref('list', 'child'), data: { owner: 'ann' }, members: [ref('job', 'row')] },
        job('row', {}), { ...ref('user', 'ann'), data: {} },
      ] });
    const t = talk([source], { relations: { list: { owner: { kind: 'user' } } } });
    t.send({ type: 'sub', ...ref('list', 'child'), push_members: false });
    t.send({ type: 'sub', ...ref('list', 'parent') });
    const idle = t.hub.flush();
    assert.deepEqual(t.heard().flatMap((m) => m.changes ?? []).map((c) => c.key), ['parent', 'child', 'ann']);
    loading.resolve();
    await idle;
    assert.deepEqual(t.heard().map((m) => m.type), ['ready']);
    assert.equal(t.replayed().violation, null);
  });

  for (const loads of [true, false]) {
    it(`brings a resuming tab the members and lock it missed, past a data-only change ${loads ? 'during the load' : 'sent before the resume is read'}`, async () => {
      let loading;
      const list = ref('list', 'l');
      const source = new Source({ owner: 'r', ver_base: 'A', ver_g: 5, load: () => loading?.promise,
        docs: [{ ...list, data: { n: 0 }, members: [ref('job', 'm1')] }, job('m1', {}), job('m2', {})] });
      const t = talk([source]);
      await t.ask({ type: 'sub', ...list });
      const version = { ver_base: 'A', ver_g: 5 };
      // Version 6 is lost on the way: the tab is never given it.
      source.commit([{ ...list, members: [ref('job', 'm1'), ref('job', 'm2')], lock: { why: 'held' } }]);
      t.conn.take();
      source.commit([{ ...list, patch: { n: 1 } }]);
      t.heard();
      const resume = { type: 'sub', ...list, version };
      if (loads) {
        loading = Promise.withResolvers();
        t.send(resume);
        source.commit([{ ...list, data: { n: 2 } }]);
        loading.resolve();
        await t.hub.flush();
      } else {
        source.commit([{ ...list, data: { n: 2 } }]);
        t.send(resume);
        await t.hub.flush();
      }
      t.heard();
      const { violation, docs } = t.replayed();
      assert.equal(violation, null);
      const doc = docs['list/l'];
      assert.deepEqual([doc.data, doc.members.map((m) => m.key), doc.lock], [{ n: 2 }, ['m1', 'm2'], { why: 'held' }]);
    });
  }

  it('answers overlapping eager subs after their shared missing row arrives once', async () => {
    const child = Promise.withResolvers();
    const row = Promise.withResolvers();
    const source = new Source({ owner: 'r', ver_base: 'A', ver_g: 1, kinds: ['job'],
      load: ({ key }) => key === 'child' ? child.promise : undefined,
      docs: [{ ...ref('list', 'parent'), data: {}, members: [ref('list', 'child')] },
        { ...ref('list', 'child'), data: {}, members: [ref('job', 'row')] }] });
    source.want = (kind) => kind === 'job' ? row.promise : undefined;
    const t = talk([source]);
    t.send({ type: 'sub', ...ref('list', 'child') });
    t.send({ type: 'sub', ...ref('list', 'parent') });
    const idle = t.hub.flush();
    assert.deepEqual(t.heard().flatMap((m) => m.changes ?? []).map((c) => c.key), ['parent', 'child']);
    child.resolve();
    await tick();
    assert.deepEqual(t.heard(), [], 'an already-pushed list still awaits its share of the pending push');
    source.commit([job('row', {})]);
    row.resolve();
    await idle;
    const delivered = t.heard();
    assert.deepEqual(delivered.flatMap((m) => m.changes ?? []).map((c) => c.key), ['row']);
    assert.deepEqual(answers(delivered).sort(), ['ready 1', 'ready 2']);
    assert.equal(t.replayed().violation, null);
  });

  it('bounds remote member requests and waits for their answers before ready', async () => {
    const remote = new RemoteSource({ kinds: ['job'] });
    const rows = ['one', 'two', 'three', 'four', 'five'].map((key) => ref('job', key));
    const list = ref('list', 'all');
    const source = new Source({ owner: 'local', ver_base: 'L', docs: [{ ...list, data: {}, members: rows }] });
    const t = talk([source, remote]);
    const sent = [];
    const upstream = remote.connect({ send: (line) => sent.push(JSON.parse(line)) });
    const asks = () => sent.filter((msg) => msg.type === 'sub');
    const version = { ver_base: 'R', ver_g: 1 };
    try {
      upstream.receive({ type: 'welcome', owner: 'remote', ver_base: 'R', proto: 1, build: 's' });
      t.send({ type: 'sub', ...list });
      const idle = t.hub.flush();
      assert.deepEqual(t.heard().flatMap((msg) => msg.changes ?? []).map((c) => c.key), ['all']);
      assert.deepEqual(asks().map((msg) => msg.key), ['one', 'two', 'three', 'four']);

      upstream.receive({ type: 'nosub', id: asks()[0].id, error: { class: 'denied', why: 'not yours' } });
      await tick();
      assert.deepEqual(asks().map((msg) => msg.key), rows.map((row) => row.key));
      for (const row of rows.slice(1).reverse()) {
        const { id } = asks().find((msg) => msg.key === row.key);
        upstream.receive({ type: 'tx', owner: 'remote', ...version, changes: [{ ...row, data: {} }] });
        assert.deepEqual(t.heard().map((msg) => msg.changes?.map((c) => [c.key, c.pushed]) ?? msg.type), [[[row.key, true]]]);
        upstream.receive({ type: 'ready', id, version });
        await tick();
        if (row.key !== 'two') assert.deepEqual(t.heard(), []);
      }
      await idle;
      assert.deepEqual(answers(t.heard()), ['ready 1']);
      assert.equal(t.replayed().violation, null);
    } finally {
      t.conn.close();
      remote.close();
    }
  });

  it('delivers remote membership and the collection-only reader’s action result while an eager reader awaits the new member', async () => {
    const remote = new RemoteSource({ kinds: ['list', 'job'] });
    const hub = new Hub({ ver_base: 'H', sources: [remote] });
    const sent = [];
    const upstream = remote.connect({ send: (line) => sent.push(JSON.parse(line)) });
    const say = (msg) => upstream.receive(JSON.stringify(msg));
    const at = (ver_g) => ({ ver_base: 'A', ver_g });
    const tx = (ver_g, changes) => say({ type: 'tx', owner: 'r', ...at(ver_g), changes });
    say({ type: 'welcome', owner: 'r', ver_base: 'A', actor: 'hub', proto: 1, build: 's' });
    const eager = hub.connect({ actor: 'ann' });
    const thin = hub.connect({ actor: 'bo' });
    const list = ref('list', 'all');
    const row = ref('job', 'new');
    try {
      eager.receive({ type: 'sub', id: 1, ...list });
      thin.receive({ type: 'sub', id: 1, ...list, push_members: false });
      const initial = hub.flush();
      const asks = () => sent.filter((m) => m.type === 'sub');
      assert.equal(asks().length, 1);
      assert.equal('push_members' in asks()[0], false);
      tx(1, [{ ...list, data: {}, members: [] }]);
      say({ type: 'ready', id: asks()[0].id, version: at(1) });
      await initial;
      eager.take();
      thin.take();
      thin.receive({ type: 'method', id: 2, req: 'bo.add', ...list, name: 'add', params: {}, version: null });
      const action = hub.flush();
      tx(2, [{ ...list, members: [row] }]);
      say({ type: 'result', id: sent.findLast((m) => m.type === 'method').id });
      await action;
      assert.deepEqual(thin.take().map((m) => m.changes?.map((c) => c.key) ?? m.type), ['ack', ['all'], 'result']);
      assert.deepEqual(eager.take(), []);
      assert.deepEqual(hub.demand('job', 'new').map((h) => [h.actor, h.upstream]), [['ann', true]], 'only the eager reader wants the member upstream');
      tx(2, [{ ...row, data: { n: 1 } }]);
      say({ type: 'ready', id: asks()[1].id, version: at(2) });
      assert.deepEqual(eager.take().map((m) => m.changes.map((c) => c.key)), [['all', 'new']]);
      assert.deepEqual(thin.take(), []);
      // Another list update is held, but this time its reader switches modes before the row exists.
      tx(3, [{ ...list, members: [row, ref('job', 'later')] }]);
      assert.deepEqual(eager.take(), []);
      eager.receive({ type: 'sub', id: 2, ...list, version: at(2), push_members: false });
      await hub.flush();
      assert.deepEqual(eager.take().map((m) => m.changes?.map((c) => c.key) ?? m.type), [['all'], 'ready']);
      const upstream_readers = (kind, key) => hub.demand(kind, key).filter((h) => h.upstream).map((h) => h.actor);
      assert.deepEqual([upstream_readers('list', 'all'), upstream_readers('job', 'new')], [['ann', 'bo'], ['ann']]);
      assert.deepEqual(hub.demand('job', 'later'), []);
      assert.deepEqual([sent.at(-1).type, sent.at(-1).key], ['unsub', 'later']);
    } finally {
      eager.close();
      thin.close();
      remote.close();
    }
  });

  it('asks a source for nothing on behalf of a connection that a send inside the sub closed', async () => {
    const remote = new RemoteSource({ kinds: ['list', 'job'] });
    const hub = new Hub({ ver_base: 'H', sources: [remote], relations: { list: { head: { kind: 'job', push: true } } }, max_buffered: 1000 });
    const sent = [];
    const upstream = remote.connect({ send: (line) => sent.push(JSON.parse(line)) });
    const say = (msg) => upstream.receive(JSON.stringify(msg));
    const at = (ver_g) => ({ ver_base: 'A', ver_g });
    const tx = (ver_g, changes) => say({ type: 'tx', owner: 'r', ...at(ver_g), changes });
    say({ type: 'welcome', owner: 'r', ver_base: 'A', actor: 'hub', proto: 1, build: 's' });
    let unsent = 0;
    const conn = hub.connect({ actor: 'ann', buffered: () => unsent });
    const list = ref('list', 'all');
    try {
      conn.receive({ type: 'sub', id: 1, ...list });
      const initial = hub.flush();
      tx(1, [{ ...list, data: { head: 'gone' }, members: [] }]);
      say({ type: 'ready', id: sent.find((m) => m.key === 'all').id, version: at(1) });
      await tick();
      // The list names a doc its source does not have, so the connection never subscribes it.
      say({ type: 'nosub', id: sent.find((m) => m.key === 'gone').id, error: { class: 'not_found', why: 'no job gone' }, version: at(1) });
      await initial;
      // Held until the member it adds is answered, so the downgrade is what sends it.
      tx(2, [{ ...list, members: [ref('job', 'new')] }]);
      const before = sent.length;
      unsent = 1001;
      conn.receive({ type: 'sub', id: 2, ...list, version: at(1), push_members: false });
      // Not awaited: a sub asked for the closed connection would be waited for without end.
      hub.flush();
      await tick();
      assert.equal(conn.closed, true);
      assert.deepEqual(sent.slice(before).map((m) => m.type).filter((t) => t !== 'unsub'), []);
      // A doc the source still counted a reader of would be asked for again on its next connection.
      upstream.closed();
      const reconnected = sent.length;
      remote.connect({ send: (line) => sent.push(JSON.parse(line)) })
        .receive(JSON.stringify({ type: 'welcome', owner: 'r', ver_base: 'A', actor: 'hub', proto: 1, build: 's' }));
      assert.deepEqual(sent.slice(reconnected).map((m) => m.type), ['hello']);
    } finally {
      conn.close();
      remote.close();
    }
  });

  it('send a list with the members of its own owner in the same tx, each marked pushed, and their pushed referents', async () => {
    const { conn, ask } = setup({ docs, relations });
    const out = await ask({ type: 'sub', kind: 'boards', key: 'all' });
    assert.deepEqual(out.map((m) => m.type), ['tx', 'ready'], 'one tx for one owner');
    assert.deepEqual(out[0].changes.map((c) => [c.kind, c.key, c.pushed ?? false]),
      [['boards', 'all', false], ['board', 'b1', true], ['user', 'ann', true]], 'never the push: false tag');
    assert.deepEqual(subscribed_of(conn, ['board/b1', 'board/b2', 'boards/all', 'user/ann', 'user/bo']), ['board/b1', 'boards/all', 'user/ann'], 'a member is subscribed as a pushed doc is');
  });

  it('push a member added later, with its pushed referents, in the tx that lists it', async () => {
    const { source, conn, ask } = setup({ docs, relations });
    await ask({ type: 'sub', kind: 'boards', key: 'all' });
    source.commit([{ kind: 'boards', key: 'all', members: [{ kind: 'board', key: 'b1' }, { kind: 'board', key: 'b2' }] }]);
    const out = conn.take();
    assert.equal(out.length, 1);
    assert.deepEqual(out[0].changes.map((c) => [c.kind, c.key, 'data' in c, c.pushed ?? false]),
      [['boards', 'all', false, false], ['board', 'b2', true, true], ['user', 'bo', true, true]]);
  });

  it('push across owners in the referent owner\'s own tx, before the tx of the doc that names it', async () => {
    const users = new Source({ owner: 'depot', ver_base: 'N', ver_g: 7, docs: [{ kind: 'user', key: 'ann', data: { n: 'Ann' } }] });
    const boards = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [board('b1', { owner: 'ann' })] });
    const t = talk([boards, users], { relations });
    const out = await t.ask({ type: 'sub', kind: 'board', key: 'b1' });
    assert.deepEqual(out.map((m) => [m.type, m.owner]), [['tx', 'depot'], ['tx', 'r1'], ['ready', undefined]]);
    assert.deepEqual(out[0].changes, [whole({ kind: 'user', key: 'ann', data: { n: 'Ann' }, pushed: true })]);
    boards.commit([{ kind: 'board', key: 'b1', patch: { owner: 'bo' } }]);
    users.commit([{ kind: 'user', key: 'bo', data: { n: 'Bo' } }]);
    assert.deepEqual(t.heard().map((m) => [m.owner, m.changes[0].key, m.changes[0].pushed ?? false]), [['r1', 'b1', false], ['depot', 'bo', true]],
      'a referent its owner makes after the doc named it is pushed then');
    assert.equal(t.replayed().violation, null);
  });

  it('keep a pushed doc for the connection until the tab unsubscribes it', async () => {
    const { source, conn, ask } = setup({ docs, relations });
    await ask({ type: 'sub', kind: 'board', key: 'b1' });
    source.commit([{ kind: 'user', key: 'ann', patch: { n: 'Ann B' } }]);
    assert.deepEqual(conn.take()[0].changes, [{ kind: 'user', key: 'ann', patch: { n: 'Ann B' }, base: 1 }]);
    await ask({ type: 'unsub', kind: 'board', key: 'b1' });
    source.commit([{ kind: 'user', key: 'ann', patch: { n: 'Ann C' } }]);
    assert.equal(conn.take().length, 1, 'still held after its referrer went');
    await ask({ type: 'unsub', kind: 'user', key: 'ann' });
    source.commit([{ kind: 'user', key: 'ann', patch: { n: 'Ann D' } }]);
    assert.deepEqual(conn.take(), []);
  });

  it('push a member of another owner in that owner\'s own tx, before the list\'s, at first subscription', async () => {
    const { office, depot } = two_owners([ref('job', 'j1')], [job('j1', { state: 'queued' })]);
    const t = talk([office, depot]);
    const out = await t.ask({ type: 'sub', kind: 'boards', key: 'all' });
    assert.deepEqual(out, [
      { type: 'tx', owner: 'depot', ver_base: 'N', ver_g: 3, changes: [whole({ kind: 'job', key: 'j1', data: { state: 'queued' }, pushed: true })] },
      { type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 7, changes: [whole({ kind: 'boards', key: 'all', data: {}, members: [ref('job', 'j1')] })] },
      { type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 7 } },
    ]);
    depot.commit([{ kind: 'job', key: 'j1', patch: { state: 'running' } }]);
    assert.deepEqual(t.heard()[0].changes, [{ kind: 'job', key: 'j1', patch: { state: 'running' }, base: 3 }],
      'subscribed: its own changes follow');
    const seen = t.replayed();
    assert.equal(seen.violation, null, 'the hub\'s own conversation replays clean');
    assert.deepEqual([seen.docs['job/j1'].owner, seen.docs['job/j1'].version, seen.docs['job/j1'].data],
      ['depot', { ver_base: 'N', ver_g: 4 }, { state: 'running' }], 'the member holds its own owner\'s version');
    assert.deepEqual(seen.docs['boards/all'].version, { ver_base: 'A', ver_g: 7 });
  });

  it('push a member of another owner added later, before the tx that lists it', async () => {
    const { office, depot } = two_owners([ref('job', 'j1')], [job('j1', { state: 'queued' }), job('j2', { state: 'new' })]);
    const t = talk([office, depot]);
    await t.ask({ type: 'sub', kind: 'boards', key: 'all' });
    const members = [ref('job', 'j1'), ref('job', 'j2')];
    office.commit([{ kind: 'boards', key: 'all', members }]);
    assert.deepEqual(t.heard(), [
      { type: 'tx', owner: 'depot', ver_base: 'N', ver_g: 3, changes: [whole({ kind: 'job', key: 'j2', data: { state: 'new' }, pushed: true })] },
      { type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 8, changes: [{ kind: 'boards', key: 'all', members }] },
    ], 'only the member the connection does not subscribe yet');
    depot.commit([{ kind: 'job', key: 'j2', patch: { state: 'queued' } }]);
    assert.equal(t.heard()[0].changes[0].base, 3);
    const seen = t.replayed();
    assert.equal(seen.violation, null, 'the hub\'s own conversation replays clean');
    assert.deepEqual(seen.docs['job/j2'].data, { state: 'queued' });
    assert.deepEqual(seen.resync, []);
  });

  it('push a listed member no source had once its owner makes it', async () => {
    const { office, depot } = two_owners([ref('job', 'j1'), ref('job', 'j9')], [job('j1', {})]);
    const t = talk([office, depot]);
    const first = await t.ask({ type: 'sub', kind: 'boards', key: 'all' });
    assert.deepEqual(first.flatMap((m) => m.changes ?? []).map((c) => c.key), ['j1', 'all'], 'nothing is sent for the missing member');
    assert.equal(t.replayed().docs['job/j9'].data, null, 'which is a loading row, not a violation');
    const not_found = { class: 'not_found', why: 'no job j9' };
    assert.deepEqual(await t.ask({ type: 'sub', kind: 'job', key: 'j9' }), [{ type: 'nosub', id: 2, error: not_found }]);
    depot.commit([{ kind: 'job', key: 'j9', data: { state: 'late' } }]);
    assert.deepEqual(t.heard(), [
      { type: 'tx', owner: 'depot', ver_base: 'N', ver_g: 4, changes: [whole({ kind: 'job', key: 'j9', data: { state: 'late' }, pushed: true })] },
    ]);
    depot.commit([{ kind: 'job', key: 'j9', patch: { state: 'run' } }]);
    assert.deepEqual(t.heard()[0].changes, [{ kind: 'job', key: 'j9', patch: { state: 'run' }, base: 4 }], 'and it stays subscribed');
    const seen = t.replayed();
    assert.equal(seen.violation, null);
    assert.deepEqual([seen.docs['job/j9'].data, seen.docs['job/j9'].error], [{ state: 'run' }, null]);
  });

  it('send a pushed member its source removes as gone, and push it again if its owner makes it again', async () => {
    const { office, depot } = two_owners([ref('job', 'j1')], [job('j1', { n: 1 })]);
    const t = talk([office, depot]);
    await t.ask({ type: 'sub', kind: 'boards', key: 'all' });
    depot.commit([{ kind: 'job', key: 'j1', gone: true, by: 'bo' }]);
    assert.deepEqual(t.heard(), [
      { type: 'tx', owner: 'depot', ver_base: 'N', ver_g: 4, changes: [{ kind: 'job', key: 'j1', gone: true, by: 'bo' }] },
    ]);
    assert.deepEqual(subscribed_of(t.conn, ['boards/all', 'job/j1']), ['boards/all']);
    const gone = t.replayed();
    assert.deepEqual([gone.violation, gone.docs['job/j1'].gone, gone.docs['job/j1'].data], [null, true, { n: 1 }]);
    office.commit([{ kind: 'boards', key: 'all', patch: { title: 'All' } }]);
    assert.deepEqual(t.heard().map((m) => m.owner), ['r1'], 'a list change pushes nothing for the missing member');
    depot.commit([{ kind: 'job', key: 'j1', data: { n: 2 } }]);
    assert.deepEqual(t.heard(), [
      { type: 'tx', owner: 'depot', ver_base: 'N', ver_g: 5, changes: [whole({ kind: 'job', key: 'j1', data: { n: 2 }, pushed: true })] },
    ], 'the list names it still, so it is pushed again without the list changing');
    depot.commit([{ kind: 'job', key: 'j1', patch: { n: 3 } }]);
    assert.deepEqual(t.heard()[0].changes, [{ kind: 'job', key: 'j1', patch: { n: 3 }, base: 5 }], 'and it is subscribed again');
    const seen = t.replayed();
    assert.deepEqual([seen.violation, seen.docs['job/j1'].gone, seen.docs['job/j1'].data], [null, false, { n: 3 }]);
  });

  it('push a missing member its owner makes on a connection that resumed the list unchanged and had its own sub of it refused', async () => {
    const { office, depot } = two_owners([ref('job', 'j9')], []);
    const cache = [{ kind: 'boards', key: 'all', owner: 'r1', version: { ver_base: 'A', ver_g: 7 }, data: {} }];
    const t = talk([office, depot]);
    assert.deepEqual(await t.ask({ type: 'sub', kind: 'job', key: 'j9' }), [{ type: 'nosub', id: 1, error: { class: 'not_found', why: 'no job j9' } }]);
    const v = { ver_base: 'A', ver_g: 7 };
    assert.deepEqual(await t.ask({ type: 'sub', kind: 'boards', key: 'all', version: v }), [{ type: 'ready', id: 2, version: v, unchanged: true }]);
    depot.commit([{ kind: 'job', key: 'j9', data: { state: 'late' } }]);
    assert.deepEqual(t.heard(), [
      { type: 'tx', owner: 'depot', ver_base: 'N', ver_g: 4, changes: [whole({ kind: 'job', key: 'j9', data: { state: 'late' }, pushed: true })] },
    ]);
    assert.deepEqual(subscribed_of(t.conn, ['boards/all', 'job/j9']), ['boards/all', 'job/j9']);
    const seen = t.replayed(cache);
    assert.deepEqual([seen.violation, seen.docs['job/j9'].data], [null, { state: 'late' }]);
  });

  it('push no missing member the tab released when its owner makes it, and push it once the tab asked for it again', async () => {
    const { office, depot } = two_owners([ref('job', 'j9')], []);
    const t = talk([office, depot]);
    await t.ask({ type: 'sub', kind: 'boards', key: 'all' });
    assert.equal((await t.ask({ type: 'sub', kind: 'job', key: 'j9' }))[0].type, 'nosub');
    assert.deepEqual(await t.ask({ type: 'unsub', kind: 'job', key: 'j9' }), [{ type: 'ready', id: 3 }]);
    depot.commit([{ kind: 'job', key: 'j9', data: { n: 1 } }]);
    assert.deepEqual([t.heard(), subscribed_of(t.conn, ['boards/all', 'job/j9'])], [[], ['boards/all']], 'released: neither pushed nor subscribed');
    depot.commit([{ kind: 'job', key: 'j9', gone: true }]);
    assert.equal((await t.ask({ type: 'sub', kind: 'job', key: 'j9' }))[0].type, 'nosub', 'the tab asks again while no source has it');
    depot.commit([{ kind: 'job', key: 'j9', data: { n: 2 } }]);
    assert.deepEqual(t.heard(), [
      { type: 'tx', owner: 'depot', ver_base: 'N', ver_g: 6, changes: [whole({ kind: 'job', key: 'j9', data: { n: 2 }, pushed: true })] },
    ]);
    assert.equal(t.replayed().violation, null);
  });

  it('push a doc the tab asked for itself once its owner makes it, nothing naming it: one refused not_found, and one that went gone', async () => {
    const { office, depot } = two_owners([], [job('j1', { n: 1 })]);
    const t = talk([office, depot]);
    assert.equal((await t.ask({ type: 'sub', kind: 'job', key: 'j9' }))[0].type, 'nosub');
    await t.ask({ type: 'sub', kind: 'job', key: 'j1' });
    assert.deepEqual(['job/j9', 'job/j1'].map((id) => demand_of(t.conn, id)).map((h) => [h?.request, h?.subscribed]), [['standing', false], ['standing', true]], 'a refused sub subscribes nothing and is kept');
    depot.commit([{ kind: 'job', key: 'j9', data: { n: 9 } }]);
    assert.deepEqual(t.heard(), [
      { type: 'tx', owner: 'depot', ver_base: 'N', ver_g: 4, changes: [whole({ kind: 'job', key: 'j9', data: { n: 9 }, pushed: true })] },
    ]);
    depot.commit([{ kind: 'job', key: 'j1', gone: true }]);
    assert.deepEqual([t.heard()[0].changes, subscribed_of(t.conn, ['job/j1', 'job/j9'])], [[{ kind: 'job', key: 'j1', gone: true }], ['job/j9']], 'gone ends the subscription');
    depot.commit([{ kind: 'job', key: 'j1', data: { n: 2 }, by: 'bo' }]);
    assert.deepEqual(t.heard(), [
      { type: 'tx', owner: 'depot', ver_base: 'N', ver_g: 6, changes: [whole({ kind: 'job', key: 'j1', data: { n: 2 }, pushed: true, by: 'bo' })] },
    ], 'made again: pushed whole, with the actor');
    depot.commit([{ kind: 'job', key: 'j1', patch: { n: 3 } }, { kind: 'job', key: 'j9', patch: { n: 10 } }]);
    assert.deepEqual(t.heard()[0].changes, [{ kind: 'job', key: 'j1', patch: { n: 3 }, base: 6 }, { kind: 'job', key: 'j9', patch: { n: 10 }, base: 4 }],
      'and both are subscribed from then on');
    const seen = t.replayed();
    assert.deepEqual([seen.violation, seen.docs['job/j9'].data, seen.docs['job/j9'].error, seen.docs['job/j1'].gone, seen.docs['job/j1'].data],
      [null, { n: 10 }, null, false, { n: 3 }]);
  });

  it('push no doc the tab asked for and unsubscribed, refused or gone, and none another connection asked for', async () => {
    const { office, depot } = two_owners([], [job('j1', { n: 1 })]);
    const t = talk([office, depot]);
    const other = talk([office, depot]);
    assert.equal((await t.ask({ type: 'sub', kind: 'job', key: 'j9' }))[0].type, 'nosub');
    await t.ask({ type: 'sub', kind: 'job', key: 'j1' });
    depot.commit([{ kind: 'job', key: 'j1', gone: true }]);
    t.heard();
    await t.ask({ type: 'unsub', kind: 'job', key: 'j9' });
    await t.ask({ type: 'unsub', kind: 'job', key: 'j1' });
    assert.deepEqual([t.hub.demand('job', 'j9'), t.hub.demand('job', 'j1')], [[], []], 'an unsub ends what the hub kept');
    depot.commit([{ kind: 'job', key: 'j9', data: { n: 9 } }, { kind: 'job', key: 'j1', data: { n: 2 } }]);
    assert.deepEqual([t.heard(), other.heard(), subscribed_of(t.conn, ['job/j1', 'job/j9'])], [[], [], []]);
    assert.equal(t.replayed().violation, null);
  });

  it('push no created doc once the list dropped it', async () => {
    const { office, depot } = two_owners([ref('job', 'j1'), ref('job', 'j9')], [job('j1', {})]);
    const t = talk([office, depot]);
    await t.ask({ type: 'sub', kind: 'boards', key: 'all' });
    office.commit([{ kind: 'boards', key: 'all', members: [ref('job', 'j1')] }]);
    assert.deepEqual(t.heard().map((m) => m.owner), ['r1']);
    depot.commit([{ kind: 'job', key: 'j9', data: { secret: 1 } }]);
    assert.deepEqual([t.heard(), subscribed_of(t.conn, ['boards/all', 'job/j1', 'job/j9'])], [[], ['boards/all', 'job/j1']], 'neither pushed nor subscribed');
    assert.equal(t.replayed().violation, null);
  });

  it('push no created doc once the tab unsubscribed the list that named it', async () => {
    const { office, depot } = two_owners([ref('job', 'j1'), ref('job', 'j9')], [job('j1', {})]);
    const t = talk([office, depot]);
    await t.ask({ type: 'sub', kind: 'boards', key: 'all' });
    await t.ask({ type: 'unsub', kind: 'boards', key: 'all' });
    depot.commit([{ kind: 'job', key: 'j9', data: { secret: 1 } }]);
    assert.deepEqual([t.heard(), subscribed_of(t.conn, ['boards/all', 'job/j1', 'job/j9'])], [[], ['job/j1']], 'neither pushed nor subscribed');
    assert.equal(t.replayed().violation, null);
  });

  it('push no created doc once the relation field stopped naming it, and push the one it names now', async () => {
    const users = new Source({ owner: 'depot', ver_base: 'N', ver_g: 7, kinds: ['user'] });
    const boards = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [board('b1', { owner: 'cy' })] });
    const t = talk([boards, users], { relations });
    assert.deepEqual((await t.ask({ type: 'sub', kind: 'board', key: 'b1' })).map((m) => m.owner ?? m.type), ['r1', 'ready']);
    boards.commit([{ kind: 'board', key: 'b1', patch: { owner: 'di' } }]);
    assert.deepEqual(t.heard().map((m) => m.owner), ['r1']);
    users.commit([{ kind: 'user', key: 'cy', data: { n: 'Cy' } }]);
    assert.deepEqual([t.heard(), subscribed_of(t.conn, ['board/b1', 'user/cy', 'user/di'])], [[], ['board/b1']], 'neither pushed nor subscribed');
    users.commit([{ kind: 'user', key: 'di', data: { n: 'Di' } }]);
    assert.deepEqual(t.heard(), [
      { type: 'tx', owner: 'depot', ver_base: 'N', ver_g: 9, changes: [whole({ kind: 'user', key: 'di', data: { n: 'Di' }, pushed: true })] },
    ]);
    assert.equal(t.replayed().violation, null);
  });

  it('push whole a named doc the connection was never sent when it changes: its list resumed unchanged and the tab did not ask for it', async () => {
    const { office, depot } = two_owners([ref('job', 'j1')], [job('j1', { n: 1 })]);
    const cache = [
      { kind: 'boards', key: 'all', owner: 'r1', version: { ver_base: 'A', ver_g: 7 }, data: {} },
      { kind: 'job', key: 'j1', owner: 'depot', version: { ver_base: 'N', ver_g: 3 }, data: { n: 1 } },
    ];
    const t = talk([office, depot]);
    assert.equal((await t.ask({ type: 'sub', kind: 'boards', key: 'all', version: { ver_base: 'A', ver_g: 7 } }))[0].unchanged, true);
    assert.deepEqual(subscribed_of(t.conn, ['boards/all', 'job/j1']), ['boards/all'], 'the resume subscribed no member');
    depot.commit([{ kind: 'job', key: 'j1', patch: { n: 2 } }]);
    assert.deepEqual(t.heard(), [
      { type: 'tx', owner: 'depot', ver_base: 'N', ver_g: 4, changes: [whole({ kind: 'job', key: 'j1', data: { n: 2 }, pushed: true })] },
    ], 'the doc, not the patch the connection has no base for');
    depot.commit([{ kind: 'job', key: 'j1', patch: { n: 3 } }]);
    assert.deepEqual(t.heard()[0].changes, [{ kind: 'job', key: 'j1', patch: { n: 3 }, base: 4 }], 'subscribed from then on');
    await t.ask({ type: 'unsub', kind: 'job', key: 'j1' });
    depot.commit([{ kind: 'job', key: 'j1', patch: { n: 4 } }]);
    assert.deepEqual(t.heard(), [], 'and not pushed back once the tab released it');
    const seen = t.replayed(cache);
    assert.deepEqual([seen.violation, seen.docs['job/j1'].data, seen.docs['job/j1'].cached], [null, { n: 3 }, false]);
  });

  it('push through three owners with each pushed doc before the doc that names it', async () => {
    const list = { kind: 'cards', key: 'all', data: {}, members: [ref('card', 'c1')] };
    const lists = new Source({ owner: 'a', ver_base: 'A', ver_g: 3, docs: [list] });
    const cards = new Source({ owner: 'b', ver_base: 'B', ver_g: 40, docs: [{ kind: 'card', key: 'c1', data: { owner: 'u' } }] });
    const users = new Source({ owner: 'c', ver_base: 'C', ver_g: 7, docs: [{ kind: 'user', key: 'u', data: { n: 'U' } }] });
    const t = talk([lists, cards, users], { relations: { card: { owner: { kind: 'user' } } } });
    const out = await t.ask({ type: 'sub', kind: 'cards', key: 'all' });
    assert.deepEqual(out.map((m) => [m.owner, m.changes?.map((c) => `${c.key}${c.pushed ? '+' : ''}`)]),
      [['c', ['u+']], ['b', ['c1+']], ['a', ['all']], [undefined, undefined]]);
    assert.equal(t.replayed().violation, null);
  });

  it('keep the actor on a member an action makes and lists in one tx', async () => {
    const actions = { boards: { add({ name }, tx) {
      const made = tx.create('board', { name });
      tx.members(this, [...this.members, made]);
      return made.key;
    } } };
    const { ask } = setup({ docs: [{ kind: 'boards', key: 'all', data: {}, members: [] }], actions });
    await ask({ type: 'sub', kind: 'boards', key: 'all' });
    const [tx, result] = await ask({ type: 'method', name: 'add', kind: 'boards', key: 'all', params: { name: 'New' }, version: null });
    assert.deepEqual(tx.changes, [
      { kind: 'boards', key: 'all', members: [ref('board', 'board-1')], by: 'ann' },
      whole({ kind: 'board', key: 'board-1', data: { name: 'New' }, pushed: true, by: 'ann' }),
    ]);
    assert.equal(result.result, 'board-1');
  });

  it('keep a member the list drops until the tab unsubscribes it, and never push a doc the tab released', async () => {
    const list = (...keys) => ({ kind: 'boards', key: 'all', members: keys.map((k) => ref('board', k)) });
    const { source, conn, ask } = setup({ docs: [{ ...list('b1', 'b2'), data: {} }, board('b1', { n: 1 }), board('b2', { n: 1 })] });
    const keys = () => conn.take().map((m) => m.changes.map((c) => `${c.key}${c.pushed ? '+' : ''}`));
    await ask({ type: 'sub', kind: 'boards', key: 'all' });
    source.commit([list('b2')]);
    source.commit([{ kind: 'board', key: 'b1', patch: { n: 2 } }]);
    assert.deepEqual(keys(), [['all'], ['b1']], 'dropped from the list, still subscribed');
    await ask({ type: 'unsub', kind: 'board', key: 'b1' });
    source.commit([{ kind: 'board', key: 'b1', patch: { n: 3 } }]);
    assert.deepEqual(keys(), [], 'nothing after its unsub');
    source.commit([list('b1', 'b2')]);
    source.commit([list('b2', 'b1')]);
    assert.deepEqual(keys(), [['all'], ['all']], 'a list that names it again, or reorders, does not push it back');
    source.restart('B');
    assert.deepEqual(keys(), [['all', 'b2']], 'nor does its owner starting again');
    const [tx] = await ask({ type: 'sub', kind: 'board', key: 'b1' });
    assert.deepEqual(tx.changes, [whole({ kind: 'board', key: 'b1', data: { n: 3 } })], 'the tab asks for it again itself');
    await ask({ type: 'unsub', kind: 'boards', key: 'all' });
    await ask({ type: 'unsub', kind: 'board', key: 'b1' });
    await ask({ type: 'unsub', kind: 'board', key: 'b2' });
    assert.deepEqual(subscribed_of(conn, ['board/b1', 'board/b2', 'boards/all']), []);
    const [again] = await ask({ type: 'sub', kind: 'boards', key: 'all' });
    assert.deepEqual(again.changes.map((c) => c.key), ['all'], 'a list subscribed again pushes no released member');
  });

  it('rewrite a patch base to the version the connection holds', async () => {
    const { source, conn, ask } = setup({ docs: [board('b', { n: 1 }), board('c', {})] });
    source.commit([{ kind: 'board', key: 'c', data: { x: 1 } }]);
    const [tx] = await ask({ type: 'sub', kind: 'board', key: 'b' });
    assert.equal(tx.ver_g, 2, 'sent at the owner\'s current ver_g, above the doc\'s last change');
    source.commit([{ kind: 'board', key: 'b', patch: { n: 2 } }]);
    assert.equal(conn.take()[0].changes[0].base, 2);
  });
});

describe('a doc sent whole carries its source\'s fields', () => {
  it('push a locked member made again with every field, so the lock the tab held is cleared', async () => {
    const { office, depot } = two_owners([ref('job', 'j')], [job('j', { n: 1 })]);
    const t = talk([office, depot]);
    await t.ask({ type: 'sub', kind: 'boards', key: 'all' });
    depot.commit([{ kind: 'job', key: 'j', lock: { why: 'busy' } }]);
    depot.commit([{ kind: 'job', key: 'j', gone: true }]);
    t.heard();
    assert.deepEqual(t.replayed().docs['job/j'].lock, { why: 'busy' }, 'the tab holds the lock of the doc that went');
    depot.commit([{ kind: 'job', key: 'j', data: { n: 5 } }]);
    assert.deepEqual(t.heard().at(-1), {
      type: 'tx', owner: 'depot', ver_base: 'N', ver_g: 6,
      changes: [{ kind: 'job', key: 'j', data: { n: 5 }, flux: null, viewers: null, lock: null, not_live: null, pushed: true }],
    });
    const seen = t.replayed();
    assert.deepEqual([seen.violation, seen.docs['job/j'].data, seen.docs['job/j'].lock], [null, { n: 5 }, null]);
  });

  it('answer a resume with every field, so a not_live cleared while the tab was away is cleared', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 30, kinds: ['card'], docs: [{ kind: 'card', key: 'a', data: { n: 1 } }] });
    const hub = new Hub({ ver_base: 'H', sources: [source] });
    const first = hub.connect({ actor: 'ann' });
    first.receive({ type: 'sub', id: 1, kind: 'card', key: 'a' });
    await hub.flush();
    source.commit([{ kind: 'card', key: 'a', not_live: { why: 'source down' } }]);
    first.close();
    source.commit([{ kind: 'card', key: 'a', not_live: null }]);
    const second = hub.connect({ actor: 'ann' });
    second.take();
    second.receive({ type: 'sub', id: 2, kind: 'card', key: 'a', version: { ver_base: 'A', ver_g: 31 } });
    await hub.flush();
    assert.deepEqual(second.take(), [
      { type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 32, changes: [{ kind: 'card', key: 'a', data: { n: 1 }, flux: null, viewers: null, lock: null, not_live: null }] },
      { type: 'ready', id: 2, version: { ver_base: 'A', ver_g: 32 } },
    ]);
  });

  it('relay deriving with the change that says it, repeat it with a whole doc, and answer no resume unchanged meanwhile', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 30, kinds: ['card'], docs: [{ kind: 'card', key: 'a', data: { n: 1 } }] });
    const hub = new Hub({ ver_base: 'H', sources: [source] });
    const first = hub.connect({ actor: 'ann' });
    first.receive({ type: 'sub', id: 1, kind: 'card', key: 'a' });
    await hub.flush();
    first.take();
    source.commit([{ kind: 'card', key: 'a', deriving: true }]);
    assert.deepEqual(first.take(), [{ type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 31, changes: [{ kind: 'card', key: 'a', deriving: true }] }]);
    first.close();
    const second = hub.connect({ actor: 'ann' });
    second.take();
    second.receive({ type: 'sub', id: 2, kind: 'card', key: 'a', version: { ver_base: 'A', ver_g: 31 } });
    await hub.flush();
    assert.deepEqual(second.take(), [
      { type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 31, changes: [{ kind: 'card', key: 'a', data: { n: 1 }, flux: null, viewers: null, lock: null, not_live: null, deriving: true }] },
      { type: 'ready', id: 2, version: { ver_base: 'A', ver_g: 31 } },
    ]);
    source.commit([{ kind: 'card', key: 'a', data: { n: 2 } }]);
    assert.equal('deriving' in second.take()[0].changes[0], false, 'the next change ends it');
  });

  it('send the fields that are set with a whole doc, and the others as null', async () => {
    const { source, ask } = setup({ docs: [board('b', { n: 1 })] });
    source.commit([{ kind: 'board', key: 'b', lock: { why: 'closing' } }]);
    const [tx] = await ask({ type: 'sub', kind: 'board', key: 'b' });
    assert.deepEqual(tx.changes, [{ kind: 'board', key: 'b', data: { n: 1 }, flux: null, viewers: null, lock: { why: 'closing' }, not_live: null }]);
  });

  it('relay a source\'s data change as it was committed: a field it does not carry is not sent, and null clears one', async () => {
    const { source, conn, ask } = setup({ docs: [board('b', { n: 1 })] });
    await ask({ type: 'sub', kind: 'board', key: 'b' });
    source.commit([{ kind: 'board', key: 'b', lock: { why: 'closing' } }]);
    source.commit([{ kind: 'board', key: 'b', data: { n: 2 } }]);
    source.commit([{ kind: 'board', key: 'b', lock: null }]);
    assert.deepEqual(conn.take().map((m) => m.changes[0]), [
      { kind: 'board', key: 'b', lock: { why: 'closing' } },
      { kind: 'board', key: 'b', data: { n: 2 } },
      { kind: 'board', key: 'b', lock: null },
    ]);
  });

  it('make no list of a doc without one when a change clears its members', async () => {
    const { source, conn, ask } = setup({ docs: [board('b', { n: 1 })] });
    await ask({ type: 'sub', kind: 'board', key: 'b' });
    source.commit([{ ...board('b', { n: 2 }), members: null }]);
    assert.deepEqual(conn.take().map((m) => m.changes), [[{ kind: 'board', key: 'b', data: { n: 2 } }]]);
    assert.equal(source.view('board', 'b').members, null);
  });

  it('send every field and the cleared list when a patch replaces a different source\'s copy', async () => {
    const first = new Source({ owner: 'r1', ver_base: 'A', docs: [{ ...board('b', {}), members: [ref('job', 'a')] }] });
    const list = { ...board('b', { n: 1 }), members: [], lock: { why: 'closing' } };
    const source = new Source({ owner: 'r2', ver_base: 'B', docs: [list] });
    const t = talk([first, source]);
    await t.ask({ type: 'sub', kind: 'board', key: 'b' });
    source.commit([{ kind: 'board', key: 'b', patch: { n: 2 } }]);
    assert.deepEqual(t.heard()[0].changes, [whole({ ...list, data: { n: 2 } })]);
  });

  it('send the first data of a list made without any with the members its source already holds', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['boards'] });
    const t = talk([source]);
    source.commit([{ kind: 'boards', key: 'all', not_live: { why: 'down' }, members: [ref('job', 'a')] }]);
    await t.ask({ type: 'sub', kind: 'boards', key: 'all' });
    source.commit([{ kind: 'boards', key: 'all', data: {}, not_live: null }]);
    assert.deepEqual(t.heard().map((m) => m.changes), [[whole({ kind: 'boards', key: 'all', data: {}, members: [ref('job', 'a')] })]]);
    const seen = t.replayed();
    assert.deepEqual([seen.violation, seen.docs['boards/all'].members], [null, [ref('job', 'a')]]);
  });

  it('publish the first data of a list made without any with what its source holds beside it', () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['boards'] });
    const hub = new Hub({ ver_base: 'H', sources: [source] });
    const published = [];
    hub.relay = (_, tx) => { published.push(tx.changes); };
    const [list, kept] = [{ kind: 'boards', key: 'all' }, { not_live: { why: 'down' }, members: [ref('job', 'a')] }];
    source.commit([{ ...list, ...kept }]);
    source.commit([{ ...list, data: {}, deriving: true }]);
    assert.deepEqual(published, [[{ ...list, ...kept }], [whole({ ...list, data: {}, ...kept, deriving: true })]]);
  });

  for (const [field, value] of Object.entries({ lock: { why: 'moving' }, flux: { name: { by: 'cy', value: 'x' } }, viewers: ['cy'], not_live: { why: 'down' } })) {
    it(`clear ${field} in a tab when its source commits it as undefined, and keep it when a commit does not name it`, async () => {
      const { source, hub, conn, ask } = setup({ docs: [{ ...board('b', { n: 1 }), [field]: value }] });
      // As the wire carries them: JSON leaves out a property that is undefined.
      const changes = (tab) => JSON.parse(JSON.stringify(tab.take())).flatMap((m) => m.changes ?? []);
      const sub = { type: 'sub', kind: 'board', key: 'b' };
      await ask(sub);
      source.commit([board('b', { n: 2 })]);
      assert.deepEqual(changes(conn), [board('b', { n: 2 })]);
      assert.deepEqual(source.docs.get('board/b').fields[field], value);

      const other = hub.connect({ actor: 'bo' });
      other.receive({ ...sub, id: 1 });
      await hub.flush();
      other.take();
      other.receive({ ...sub, id: 2 }); // still open at the commit, so the hub sends this tab the doc whole
      source.commit([{ ...board('b', { n: 3 }), [field]: undefined }]);
      assert.deepEqual(changes(conn), [{ ...board('b', { n: 3 }), [field]: null }]);
      assert.deepEqual(changes(other), [whole(board('b', { n: 3 }))]);

      source.commit([{ kind: 'board', key: 'b', [field]: value }]);
      changes(conn);
      source.commit([{ kind: 'board', key: 'b', [field]: undefined }]);
      assert.deepEqual(changes(conn), [{ kind: 'board', key: 'b', [field]: null }]);
    });
  }

  it('push a member that a change of a list without data comes to name', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['boards'], docs: [job('a', { n: 1 })] });
    const t = talk([source]);
    source.commit([{ kind: 'boards', key: 'all', not_live: { why: 'down' } }]);
    await t.ask({ type: 'sub', kind: 'boards', key: 'all' });
    source.commit([{ kind: 'boards', key: 'all', members: [ref('job', 'a')] }]);
    assert.deepEqual(t.heard().flatMap((m) => m.changes), [{ ...whole(job('a', { n: 1 })), pushed: true }]);
    assert.equal(t.replayed().violation, null);
  });

  it('name in ready the version a sub\'s doc was sent at, though another doc is committed as it is sent', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [board('b', { n: 1 }), board('c', { n: 1 })] });
    const hub = new Hub({ ver_base: 'H', sources: [source] });
    const got = [];
    const conn = hub.connect({ actor: 'ann', send: (msg) => {
      got.push(msg);
      if (msg.type === 'tx') source.commit([board('c', { n: 2 })]);
    } });
    conn.receive({ type: 'sub', id: 1, kind: 'board', key: 'b' });
    await hub.flush();
    assert.deepEqual(got.at(-1), { type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 1 } });
  });

  it('send a doc of a source made without a ver_g at 1, the lowest the wire has', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', docs: [board('b', { n: 1 })] });
    assert.deepEqual([source.ver_g, source.docs.get('board/b').ver_g], [1, 1]);
    const t = talk([source]);
    assert.deepEqual(await t.ask({ type: 'sub', kind: 'board', key: 'b' }), [
      { type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 1, changes: [whole({ kind: 'board', key: 'b', data: { n: 1 } })] },
      { type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 1 } },
    ]);
    assert.equal(t.replayed().violation, null);
  });

  it('clear the not_live of an unreadable doc when another source creates it', async () => {
    const dark = new Source({ owner: 'r1', ver_base: 'A', kinds: ['board'] });
    const other = new Source({ owner: 'r2', ver_base: 'B', kinds: ['board'] });
    const t = talk([dark, other]);
    await t.ask({ type: 'sub', kind: 'board', key: 'b' });
    dark.commit([{ kind: 'board', key: 'b', not_live: { why: 'dark' } }]);
    t.heard();
    other.commit([board('b', { n: 1 })]);
    assert.deepEqual(t.heard().map((m) => m.changes), [[whole(board('b', { n: 1 }))]]);
    const seen = t.replayed();
    assert.deepEqual([seen.violation, seen.docs['board/b'].not_live], [null, null]);
  });

  it('clear the not_live another source set when the source of the data held makes the doc again', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', docs: [board('b', { n: 0 })] });
    const dark = new Source({ owner: 'r2', ver_base: 'B', kinds: ['board'] });
    const t = talk([source, dark]);
    await t.ask({ type: 'sub', kind: 'board', key: 'b' });
    dark.commit([{ kind: 'board', key: 'b', not_live: { why: 'dark' } }]);
    source.commit([{ kind: 'board', key: 'b', gone: true }]);
    t.heard();
    source.commit([board('b', { n: 1 })]);
    assert.deepEqual(t.heard().map((m) => m.changes), [[whole(board('b', { n: 1 }))]]);
    source.commit([board('b', { n: 2 })]);
    assert.deepEqual(t.heard().map((m) => m.changes), [[board('b', { n: 2 })]]);
    const seen = t.replayed();
    assert.deepEqual([seen.violation, seen.docs['board/b'].not_live], [null, null]);
  });
});

describe('presence, flux and restarts', () => {
  it('publish viewers and flux as doc fields with the next commit, and drop a closed tab\'s presence', async () => {
    const { source, hub, conn, ask } = setup({ docs: [board('b', {})], leaving_ms: 20 });
    await ask({ type: 'sub', kind: 'board', key: 'b' });
    const bo = hub.connect({ actor: 'bo' });
    bo.receive({ type: 'viewed', kind: 'board', key: 'b' });
    await hub.flush();
    assert.deepEqual(conn.take()[0].changes, [{ kind: 'board', key: 'b', viewers: ['bo'] }]);
    const [tx, result] = await ask({ type: 'flux', kind: 'board', key: 'b', field: 'name', value: 'Ma' });
    assert.deepEqual(tx.changes, [{ kind: 'board', key: 'b', flux: null }]);
    assert.deepEqual(result, { type: 'result', id: 2 });
    // A transport's close comes outside any hub pass: the other tab is told after `leaving_ms`.
    bo.close();
    assert.deepEqual(conn.take(), [], 'nothing at the close itself');
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(conn.take()[0].changes, [{ kind: 'board', key: 'b', viewers: null }]);
    assert.equal(source.ver_g, 4);
  });

  it('keep a connection\'s own flux from it and give it to the same user\'s other tab and to others', async () => {
    const { hub, conn, ask } = setup({ docs: [board('b', {})] });
    const sub = { id: 1, type: 'sub', kind: 'board', key: 'b' };
    const mark = { type: 'flux', kind: 'board', key: 'b', field: 'name', value: 'Ma' };
    const marks = (c) => c.take().flatMap((m) => (m.type === 'tx' ? m.changes.map((ch) => ch.flux) : []));
    const [second, bo] = ['ann', 'bo'].map((actor) => hub.connect({ actor }));
    await ask(sub);
    second.receive(sub);
    bo.receive(sub);
    await hub.flush();
    second.take();
    bo.take();
    const seen = { name: { by: 'ann', value: 'Ma' } };
    assert.deepEqual((await ask(mark))[0].changes[0].flux, null);
    assert.deepEqual(marks(second), [seen]);
    assert.deepEqual(marks(bo), [seen]);

    // The same user's same mark from the other tab changes nothing in the doc, only who sees it.
    second.receive({ ...mark, id: 2 });
    await hub.flush();
    assert.deepEqual(marks(conn), [seen]);
    assert.deepEqual(marks(second), [], "the first tab’s edit stays visible");
    assert.deepEqual(marks(bo), []);

    // A reconnecting tab subscribes before it sends its mark again.
    second.close();
    const again = hub.connect({ actor: 'ann' });
    again.receive(sub);
    await hub.flush();
    assert.deepEqual(marks(again), [seen]);
    again.receive({ ...mark, id: 2 });
    await hub.flush();
    assert.deepEqual(marks(again), [], "only the closed tab’s edit was reclaimed");
    again.receive({ ...mark, id: 3, value: 'Max' });
    await hub.flush();
    const newer = { name: { by: 'ann', value: 'Max' } };
    assert.deepEqual(marks(conn), [newer]);
    assert.deepEqual(marks(bo), [newer]);
    assert.deepEqual(marks(again), [seen]);
    again.receive({ type: 'unflux', id: 4, kind: 'board', key: 'b', field: 'name' });
    await hub.flush();
    assert.deepEqual(marks(conn), [null]);
    assert.deepEqual(marks(bo), [seen]);
    assert.deepEqual(marks(again), [seen]);
  });

  it('keep a mark another hub on the source holds, until that hub takes it back', async () => {
    const { source, hub, conn, ask } = setup({ docs: [board('b', {})], leaving_ms: 20 });
    const mark = { type: 'flux', kind: 'board', key: 'b', field: 'name', value: 'Ma' };
    await ask(mark);
    const upgraded = new Hub({ ver_base: 'H2', sources: [source] });
    const again = upgraded.connect({ actor: 'ann' });
    again.receive({ ...mark, id: 1 });
    await upgraded.flush();
    hub.close(conn);
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(source.docs.get('board/b').fields.flux, { name: { by: 'ann', value: 'Ma' } });
    again.receive({ type: 'unflux', id: 2, kind: 'board', key: 'b', field: 'name' });
    await upgraded.flush();
    assert.equal(source.docs.get('board/b').fields.flux, null);
  });

  // Two hubs on one source, each with a subscribed tab: `ann` on the first and `bo` on the second.
  // `send` serves a message of a tab, and `marks` takes the `flux` of each change a tab was sent.
  async function two_hubs() {
    const { source, hub, conn: ann } = setup({ docs: [board('b', {})], leaving_ms: 20 });
    const other = new Hub({ ver_base: 'H2', sources: [source], leaving_ms: 20 });
    const bo = other.connect({ actor: 'bo' });
    let id = 0;
    const send = async (conn, msg) => { conn.receive({ id: ++id, kind: 'board', key: 'b', ...msg }); await conn.hub.flush(); };
    const marks = (conn) => conn.take().flatMap((m) => m.changes ?? []).map((c) => c.flux);
    for (const conn of [ann, bo]) { await send(conn, { type: 'sub' }); conn.take(); }
    return { source, hub, other, ann, bo, send, marks };
  }

  it('show each of two writers of one field on two hubs the other\'s mark, until it ends', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { hub, ann, bo, send, marks } = await two_hubs();
    const flux = (value) => ({ type: 'flux', field: 'name', value });
    const [by_ann, by_bo] = [['ann', 'Ma'], ['bo', 'Bo']].map(([by, value]) => ({ name: { by, value } }));
    await send(bo, flux('Bo'));
    assert.deepEqual([marks(ann), marks(bo)], [[by_bo], [null]]);
    await send(ann, flux('Ma'));
    assert.deepEqual([marks(ann), marks(bo)], [[by_bo], [by_ann]], 'the owner holds the mark of ann, the newest');
    await send(bo, { type: 'unflux', field: 'name' });
    assert.deepEqual([marks(ann), marks(bo)], [[null], []], 'the owner commits nothing, and ann is told');
    await send(bo, flux('Bo'));
    assert.deepEqual([marks(ann), marks(bo)], [[by_bo], [by_ann]]);
    hub.close(ann);
    t.mock.timers.tick(20);
    assert.deepEqual(marks(bo), [null], 'the older mark ended with its tab');
  });

  it('close only the tab whose write of a changed mark fails, and answer the flux that changed it', async (t) => {
    t.mock.method(console, 'error', () => {});
    const { other, ann, send } = await two_hubs();
    let broken = false;
    const closes = [];
    const cat = other.connect({ actor: 'cat', send: () => { if (broken) throw new Error('write failed'); }, on_close: (code) => closes.push(code) });
    await send(cat, { type: 'sub' });
    await send(ann, { type: 'flux', field: 'name', value: 'Ma' });
    await send(cat, { type: 'flux', field: 'name', value: 'Ca' });
    ann.take();
    broken = true;
    await send(ann, { type: 'unflux', field: 'name' });
    const results = ann.take().filter((m) => m.type === 'result');
    assert.deepEqual([results.map((m) => m.error), cat.closed, closes], [[undefined], true, [1011]]);
  });

  // Sources `first` before `second`, both holding board/b, and tabs that resume `second`'s copy.
  async function two_copies() {
    const [first, second] = ['A', 'B'].map((ver_base) => new Source({ owner: 'r1', ver_base, ver_g: 1, kinds: ['board'], docs: [board('b', {})] }));
    const hub = new Hub({ ver_base: 'H', sources: [first, second], leaving_ms: 20 });
    let id = 0;
    const send = async (conn, msg) => { conn.receive({ id: ++id, kind: 'board', key: 'b', ...msg }); await conn.hub.flush(); };
    const marks = (conn) => conn.take().flatMap((m) => m.changes ?? []).map((c) => c.flux);
    const tab =async (actor, ver_base = 'B') => {
      const conn = hub.connect({ actor });
      await send(conn, { type: 'sub', version: { ver_base, ver_g: 1 } });
      conn.take();
      return conn;
    };
    const held = () => [first, second].map((s) => s.docs.get('board/b').fields.flux ?? null);
    return { first, second, hub, send, marks, tab, held };
  }
  const name_flux = (value) => ({ type: 'flux', field: 'name', value });
  const name_unflux = { type: 'unflux', field: 'name' };

  it('mark the copy a tab was served, and take the mark back from it at unflux and at close', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { hub, send, marks, tab, held } = await two_copies();
    const [ann, bo] = [await tab('ann'), await tab('bo')];
    const by_ann = { name: { by: 'ann', value: 'Ma' } };
    await send(ann, name_flux('Ma'));
    assert.deepEqual([held(), marks(bo)], [[null, by_ann], [by_ann]]);
    await send(ann, name_unflux);
    assert.deepEqual([held(), marks(bo)], [[null, null], [null]]);
    await send(ann, name_flux('Ma'));
    hub.close(ann);
    t.mock.timers.tick(20);
    assert.deepEqual(held(), [null, null]);
  });

  // A tab reads the copy it was sent last: a commit of the other one brings it that copy whole.
  it('take each mark back from the copy it is on, and move it with a tab sent the other copy', async () => {
    const { send, tab, held } = await two_copies();
    const ann = await tab('ann');
    await send(ann, name_flux('Ma'));
    const bo = await tab('bo', 'A');
    const by = (actor, value) => ({ name: { by: actor, value } });
    await send(bo, name_flux('Bo'));
    assert.deepEqual(held(), [by('bo', 'Bo'), by('ann', 'Ma')]);
    await send(ann, name_flux('May'));
    assert.deepEqual(held(), [by('ann', 'May'), null], 'ann was sent the copy of bo');
    await send(ann, name_unflux);
    await send(bo, name_unflux);
    assert.deepEqual(held(), [null, null]);
  });

  it('keep the mark on one copy when the other source removes the doc, and take it back at close', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { first, second, hub, send, tab } = await two_copies();
    const ann = await tab('ann');
    await send(ann, name_flux('Ma'));
    first.commit([{ kind: 'board', key: 'b', gone: true }]);
    await hub.flush();
    hub.close(ann);
    t.mock.timers.tick(20);
    assert.equal(second.docs.get('board/b').fields.flux ?? null, null);
  });

  it('restore a refused unflux on one copy when the other source removed the doc meanwhile', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { first, second, hub, send, tab } = await two_copies();
    const ann = await tab('ann');
    await send(ann, name_flux('Ma'));
    const flux = second.flux;
    const requests = answer_later(second);
    send(ann, name_unflux);
    await turn();
    first.commit([{ kind: 'board', key: 'b', gone: true }]);
    await turn();
    requests[0].refuse();
    await turn();
    second.flux = flux;
    assert.deepEqual(second.docs.get('board/b').fields.flux, { name: { by: 'ann', value: 'Ma' } });
    hub.close(ann);
    t.mock.timers.tick(20);
    assert.equal(second.docs.get('board/b').fields.flux ?? null, null);
  });

  it('mark the served copy again when a tab resends its flux before its sub', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { hub, send, tab, held } = await two_copies();
    const ann = await tab('ann');
    await send(ann, name_flux('Ma'));
    hub.close(ann);
    const again = hub.connect({ actor: 'ann' });
    await send(again, name_flux('Ma'));
    t.mock.timers.tick(20);
    assert.deepEqual(held(), [null, { name: { by: 'ann', value: 'Ma' } }]);
  });

  it('mark the served copy again when a tab resends its flux on another hub of the sources', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { first, second, hub, send, tab, held } = await two_copies();
    const other = new Hub({ ver_base: 'H2', sources: [first, second], leaving_ms: 20 });
    const ann = await tab('ann');
    await send(ann, name_flux('Ma'));
    hub.close(ann);
    const again = other.connect({ actor: 'ann' });
    await send(again, name_flux('Ma'));
    t.mock.timers.tick(20);
    assert.deepEqual(held(), [null, { name: { by: 'ann', value: 'Ma' } }]);
  });

  it('show a tab that moves to another hub of the source no mark of its own', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { source, hub, other, ann, send, marks } = await two_hubs();
    const mark = { type: 'flux', field: 'name', value: 'Ma' };
    await send(ann, mark);
    hub.close(ann);
    const again = other.connect({ actor: 'ann' });
    await send(again, mark);
    await send(again, { type: 'sub' });
    t.mock.timers.tick(20);
    assert.deepEqual(marks(again).filter((flux) => flux !== null), []);
    assert.deepEqual(source.docs.get('board/b').fields.flux, { name: { by: 'ann', value: 'Ma' } });
  });

  it('leave the owner the newest mark when tabs with older ones move to another hub of the source', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { source, hub, other, ann, bo, send, marks } = await two_hubs();
    const mark = { type: 'flux', field: 'name', value: 'Ma' };
    const second = hub.connect({ actor: 'ann' });
    await send(ann, mark);
    await send(second, mark);
    await send(bo, { ...mark, value: 'Bo' });
    marks(bo);
    const [g, by_bo] = [source.ver_g, { name: { by: 'bo', value: 'Bo' } }];
    for (const conn of [ann, second]) hub.close(conn);
    const again = [other.connect({ actor: 'ann' }), other.connect({ actor: 'ann' })];
    for (const conn of again) await send(conn, mark);
    assert.deepEqual([source.docs.get('board/b').fields.flux, source.ver_g], [by_bo, g], 'each resend takes over one edit');
    t.mock.timers.tick(20);
    assert.deepEqual([source.docs.get('board/b').fields.flux, source.ver_g, marks(bo)], [by_bo, g, []]);
    await send(bo, { type: 'unflux', field: 'name' });
    assert.deepEqual(source.docs.get('board/b').fields.flux, { name: { by: 'ann', value: 'Ma' } });
    for (const conn of again) await send(conn, { type: 'unflux', field: 'name' });
    assert.equal(source.docs.get('board/b').fields.flux, null);
  });

  for (const where of ['the same hub', 'another hub']) {
    it(`give a tab that types on a newer mark, and leave the matching one of a tab closed on ${where} to its reconnect`, async () => {
      for (const typed of [['Ma'], ['Ma', 'Max']]) {
        const { source, hub, other, ann, bo, send } = await two_hubs();
        const flux = (value) => ({ type: 'flux', field: 'name', value });
        const typing = (where === 'the same hub' ? hub : other).connect({ actor: 'ann' });
        const last = typed.at(-1);
        await send(typing, flux('M'));
        await send(ann, flux('Ma'));
        for (const value of typed.slice(0, -1)) await send(typing, flux(value));
        await send(bo, flux('Bo'));
        hub.close(ann);
        await send(typing, flux(last));
        assert.deepEqual(source.docs.get('board/b').fields.flux, { name: { by: 'ann', value: last } }, 'newer than the mark of bo');
        const g = source.ver_g;
        await send(hub.connect({ actor: 'ann' }), flux('Ma'));
        assert.deepEqual([source.docs.get('board/b').fields.flux, source.ver_g], [{ name: { by: 'ann', value: last } }, g], 'the reconnect changes nothing');
      }
    });
  }

  for (const [how, end] of [
    ['takes it back', (send, cat) => send(cat, { type: 'unflux', field: 'name' })],
    ['closes', (send, cat, t) => { cat.close(); t.mock.timers.tick(20); }],
  ]) {
    it(`leave the owner the newest mark, made on another hub, when a tab with an older one ${how}`, async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const { source, hub, ann, bo, send, marks } = await two_hubs();
      const flux = (value) => ({ type: 'flux', field: 'name', value });
      const [by_ann, by_bo, by_cat] = [['ann', 'Ma'], ['bo', 'Bo'], ['cat', 'Ca']].map(([by, value]) => ({ name: { by, value } }));
      const cat = hub.connect({ actor: 'cat' });
      await send(ann, flux('Ma'));
      await send(cat, flux('Ca'));
      await send(bo, flux('Bo'));
      assert.deepEqual([marks(ann).at(-1), marks(bo).at(-1)], [by_bo, by_cat]);
      const g = source.ver_g;
      await end(send, cat, t);
      assert.deepEqual(source.docs.get('board/b').fields.flux, by_bo);
      assert.equal(source.ver_g, g, 'the owner commits nothing');
      assert.deepEqual([marks(ann), marks(bo)], [[], [by_ann]], 'bo is shown the newest mark but its own');
      await send(bo, { type: 'unflux', field: 'name' });
      assert.deepEqual(source.docs.get('board/b').fields.flux, by_ann);
    });
  }

  it('give the owner the newest mark left on any hub when the newest one ends', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { source, hub, other, ann, bo, send, marks } = await two_hubs();
    const flux = (value) => ({ type: 'flux', field: 'name', value });
    const by_bo = { name: { by: 'bo', value: 'Bo' } };
    const cat = hub.connect({ actor: 'cat' });
    await send(ann, flux('Ma'));
    await send(bo, flux('Bo'));
    await send(cat, { type: 'sub' });
    await send(cat, flux('Ca'));
    assert.deepEqual(marks(cat).at(-1), by_bo, 'cat is shown the mark of bo, newer than that of ann on its own hub');
    await send(cat, { type: 'unflux', field: 'name' });
    assert.deepEqual(source.docs.get('board/b').fields.flux, by_bo);

    // The mark of a closed tab stands until its delay ends: a tab that reconnects within it changes nothing.
    await send(cat, flux('Ca'));
    await send(bo, flux('Bo'));
    other.close(bo);
    const g = source.ver_g;
    await send(cat, { type: 'unflux', field: 'name' });
    await send(other.connect({ actor: 'bo' }), flux('Bo'));
    t.mock.timers.tick(20);
    assert.deepEqual([source.docs.get('board/b').fields.flux, source.ver_g], [by_bo, g]);
  });

  it('take back the mark of a tab that moved to another hub, whose edit on the first still waits for its delay', async () => {
    for (const closed_first of [true, false]) {
      const { source, hub, other, ann, send } = await two_hubs();
      const mark = { type: 'flux', field: 'name', value: 'Ma' };
      await send(ann, mark);
      const again = other.connect({ actor: 'ann' });
      if (closed_first) hub.close(ann);
      await send(again, mark);
      if (!closed_first) hub.close(ann);
      await send(again, { ...mark, value: 'Max' });
      await send(again, { type: 'unflux', field: 'name' });
      assert.equal(source.docs.get('board/b').fields.flux, null);
    }
  });

  it('let a tab that reconnects and views again within leaving_ms change no doc\'s viewers', async () => {
    const { source, hub, conn, ask } = setup({ docs: [board('b', {})], leaving_ms: 20 });
    await ask({ type: 'sub', kind: 'board', key: 'b' });
    const bo = hub.connect({ actor: 'bo' });
    bo.receive({ type: 'viewed', kind: 'board', key: 'b' });
    await hub.flush();
    conn.take();
    const g = source.ver_g;
    bo.close();
    hub.connect({ actor: 'bo' }).receive({ type: 'viewed', kind: 'board', key: 'b' });
    await hub.flush();
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(conn.take(), []);
    assert.equal(source.ver_g, g, 'no transaction');
  });

  it('ignore the leaving of a tab that never viewed the doc, and keep the view of its actor\'s other tab', async () => {
    const { hub, conn, ask } = setup({ docs: [board('b', {})] });
    await ask({ type: 'sub', kind: 'board', key: 'b' });
    const [viewer, other] = [hub.connect({ actor: 'bo' }), hub.connect({ actor: 'bo' })];
    viewer.receive({ type: 'viewed', kind: 'board', key: 'b' });
    await hub.flush();
    assert.deepEqual(conn.take()[0].changes, [{ kind: 'board', key: 'b', viewers: ['bo'] }]);
    other.receive({ type: 'leaving', kind: 'board', key: 'b' });
    await hub.flush();
    assert.deepEqual(conn.take(), []);
    viewer.receive({ type: 'leaving', kind: 'board', key: 'b' });
    await hub.flush();
    assert.deepEqual(conn.take()[0].changes, [{ kind: 'board', key: 'b', viewers: null }]);
  });

  it('end a closed connection\'s flux after leaving_ms, unless a connection fluxed that field again', async () => {
    const { hub, conn, ask } = setup({ docs: [board('b', {})], leaving_ms: 20 });
    await ask({ type: 'sub', kind: 'board', key: 'b' });
    const bo = hub.connect({ actor: 'bo' });
    bo.receive({ id: 1, type: 'flux', kind: 'board', key: 'b', field: 'name', value: 'Ma' });
    bo.receive({ id: 2, type: 'flux', kind: 'board', key: 'b', field: 'note', value: 'x' });
    await hub.flush();
    conn.take();
    bo.close();
    const again = hub.connect({ actor: 'bo' });
    again.receive({ id: 1, type: 'flux', kind: 'board', key: 'b', field: 'name', value: 'Ma' });
    await hub.flush();
    assert.deepEqual(conn.take(), [], 'the same flux again changes nothing');
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(conn.take()[0].changes, [{ kind: 'board', key: 'b', flux: { name: { by: 'bo', value: 'Ma' } } }]);
  });

  it('keep the viewers of a doc one batch removes and makes again', async () => {
    const { source, conn, ask } = setup({ docs: [board('b', { n: 1 })] });
    await ask({ type: 'sub', kind: 'board', key: 'b' });
    source.presence('board', 'b', 'bo', true);
    source.commit();
    conn.take();
    source.commit([{ kind: 'board', key: 'b', gone: true }, { kind: 'board', key: 'b', data: { n: 2 } }]);
    assert.deepEqual(conn.take()[0].changes, [whole({ kind: 'board', key: 'b', data: { n: 2 }, viewers: ['bo'] })]);
  });

  it('give a doc its source makes the viewers who came before it, also after a commit in between', () => {
    const { source } = setup({ kinds: ['board'] });
    source.presence('board', 'b', 'bo', true);
    assert.equal(source.commit(), null, 'no doc to publish the view on');
    source.commit([{ kind: 'board', key: 'b', data: {} }]);
    assert.deepEqual(source.docs.get('board/b').fields.viewers, ['bo']);
  });

  it('keep the flux a doc was given with when presence or another flux changes it', () => {
    const flux = { name: { by: 'bo', value: 'Ma' } };
    const { source } = setup({ docs: [{ ...board('b', {}), flux }] });
    source.presence('board', 'b', 'ann', true);
    source.commit();
    assert.deepEqual(source.docs.get('board/b').fields, { viewers: ['ann'], flux });
    source.flux('board', 'b', 'note', { value: 'x', actor: 'ann' });
    source.commit();
    assert.deepEqual(source.docs.get('board/b').fields.flux, { ...flux, note: { by: 'ann', value: 'x' } });
  });

  it('publish an update of a doc and the presence and flux pending on it as one change', (t) => {
    const { source, hub } = setup({ docs: [board('b', { n: 1 })] });
    const relay = t.mock.method(hub, 'relay');
    source.presence('board', 'b', 'bo', true);
    source.flux('board', 'b', 'name', { value: 'Ma', actor: 'bo' });
    source.commit([{ kind: 'board', key: 'b', data: { n: 2 } }]);
    assert.deepEqual(relay.mock.calls[0].arguments[1].changes,
      [{ kind: 'board', key: 'b', data: { n: 2 }, viewers: ['bo'], flux: { name: { by: 'bo', value: 'Ma' } } }]);
    assert.equal(source.commit_pending(), null);
  });

  it('remove a doc with a viewer pending on it as one deletion', (t) => {
    const { source, hub } = setup({ docs: [board('b', { n: 1 })] });
    const relay = t.mock.method(hub, 'relay');
    source.presence('board', 'b', 'bo', true);
    source.commit([{ kind: 'board', key: 'b', gone: true }]);
    assert.deepEqual(relay.mock.calls[0].arguments[1].changes, [{ kind: 'board', key: 'b', gone: true }]);
    assert.equal(source.docs.has('board/b'), false);
    assert.equal(source.commit_pending(), null);
  });

  it('publish with a restart the presence and flux still pending', () => {
    const { source } = setup({ docs: [board('b', {})] });
    source.presence('board', 'b', 'ann', true);
    source.flux('board', 'b', 'name', { value: 'Ma', actor: 'bo' });
    source.commit();
    source.presence('board', 'b', 'bo', true);
    source.flux('board', 'b', 'name', { value: undefined, actor: 'bo' });
    source.restart('B');
    assert.deepEqual(source.docs.get('board/b').fields, { viewers: ['ann', 'bo'], flux: null });
  });

  it('keep no mark of a removed doc in one made again', () => {
    const { source } = setup({ docs: [board('b', {})] });
    source.flux('board', 'b', 'name', { value: 'Ma', actor: 'bo' });
    source.commit_pending();
    source.commit([{ kind: 'board', key: 'b', gone: true }]);
    source.commit([{ kind: 'board', key: 'b', data: {} }]);
    source.flux('board', 'b', 'note', { value: 'x', actor: 'ann' });
    source.commit_pending();
    assert.deepEqual(source.docs.get('board/b').fields.flux, { note: { by: 'ann', value: 'x' } });
  });

  it('keep a committed flux when another field is fluxed, and none of a rejected batch', () => {
    const { source } = setup({ docs: [board('b', {})] });
    const flux = { name: { by: 'bo', value: 'Ma' } };
    source.commit([{ kind: 'board', key: 'b', flux }]);
    assert.throws(() => source.commit([{ kind: 'board', key: 'b', flux: null }, { kind: 'board', key: 'none', gone: true }]));
    source.flux('board', 'b', 'note', { value: 'x', actor: 'ann' });
    source.commit_pending();
    assert.deepEqual(source.docs.get('board/b').fields.flux, { ...flux, note: { by: 'ann', value: 'x' } });
  });

  it('keep a doc deriving across a restart', () => {
    const { source } = setup({ docs: [board('b', {})] });
    source.commit([{ kind: 'board', key: 'b', data: { n: 1 }, deriving: true }]);
    source.restart('B');
    assert.equal(source.docs.get('board/b').deriving, true);
  });

  it('keep a doc deriving through an action on it', async () => {
    const { source, conn, ask } = setup({ docs: [board('b', { n: 1 })] });
    await ask({ type: 'sub', kind: 'board', key: 'b' });
    source.commit([{ kind: 'board', key: 'b', deriving: true }]);
    conn.take();
    await source.run('set', 'board', 'b', { n: 2 }, { actor: 'ann' });
    assert.deepEqual(conn.take()[0].changes, [{ kind: 'board', key: 'b', data: { n: 2 }, deriving: true, by: 'ann' }]);
    assert.equal(source.docs.get('board/b').deriving, true);
    const { versions } = await source.run('set', 'board', 'b', { n: 2 }, { actor: 'ann' });
    assert.deepEqual(versions, [], 'the mark alone is no change of the action');
    source.commit([{ kind: 'board', key: 'b', data: { n: 3 } }]);
    assert.equal(source.docs.get('board/b').deriving, false);
  });

  it('keep a doc deriving when presence alone is published on it', async () => {
    const { source, conn, ask } = setup({ docs: [board('b', { n: 1 })] });
    await ask({ type: 'sub', kind: 'board', key: 'b' });
    source.commit([{ kind: 'board', key: 'b', deriving: true }]);
    conn.take();
    source.presence('board', 'b', 'bo', true);
    source.commit_pending();
    assert.deepEqual(conn.take()[0].changes, [{ kind: 'board', key: 'b', viewers: ['bo'], deriving: true }]);
    assert.equal(source.docs.get('board/b').deriving, true);
  });

  it('leave a doc deriving on a tab when only its view of a flux changes', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [board('b', { n: 1 }), board('c', {})] });
    const { hub, ask, heard, replayed } = talk([source]);
    const flux = { type: 'flux', kind: 'board', key: 'b', field: 'name', value: 'Ma' };
    await ask({ type: 'sub', kind: 'board', key: 'b' });
    await ask(flux);
    source.commit([{ kind: 'board', key: 'b', deriving: true }]);
    source.commit([{ kind: 'board', key: 'c', data: { n: 1 } }]);
    heard();
    hub.connect({ actor: 'ann' }).receive({ ...flux, id: 1 });
    await hub.flush();
    const mark = { name: { by: 'ann', value: 'Ma' } };
    assert.deepEqual(heard(), [{ type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 3, changes: [{ kind: 'board', key: 'b', flux: mark }] }]);
    const { violation, docs } = replayed();
    assert.deepEqual([violation, docs['board/b'].deriving, docs['board/b'].flux], [null, true, mark]);
  });

  // Sources A, first in the hub, and B both hold board/x; a job list of B's names it.
  const two_holders = ({ load } = {}) => {
    const rename = { board: { rename(_, tx) { tx.set(this, { n: this.data.n + 1 }); } } };
    const [a, b] = ['A', 'B'].map((ver_base) => new Source({ owner: ver_base, ver_base, ver_g: 1,
      docs: [board('x', { n: ver_base === 'A' ? 10 : 20 })], actions: rename, authorize: { board: open, job: open },
      load: ver_base === 'B' ? load : undefined }));
    b.commit([{ kind: 'job', key: 'l', data: {}, members: [ref('board', 'x')] }]);
    return { a, b };
  };
  const act = (version) => ({ type: 'method', name: 'rename', kind: 'board', key: 'x', version });
  const answer_of = (messages) => messages.find((m) => m.type === 'result');

  for (const how of ['pushes as a list member', 'relays an update of']) {
    it(`run an action at the source that ${how} the doc`, async () => {
      const { a, b } = two_holders();
      const { ask, heard } = talk([a, b]);
      let sent = await ask({ type: 'sub', kind: 'job', key: 'l' });
      if (how === 'relays an update of') {
        b.commit([{ kind: 'board', key: 'x', data: { n: 30 } }]);
        sent = heard();
      }
      const { ver_base, ver_g } = sent.find((m) => m.type === 'tx' && m.owner === 'B');
      const n = b.docs.get('board/x').data.n;
      assert.equal(answer_of(await ask(act({ ver_base, ver_g }))).error, undefined);
      assert.deepEqual([a.docs.get('board/x').data.n, b.docs.get('board/x').data.n], [10, n + 1]);
      assert.deepEqual(answer_of(await ask(act({ ver_base, ver_g }))).error, { class: 'denied', why: 'stale version' });
    });
  }

  for (const [when, load] of [['holding', undefined], ['loading', async () => {}]]) {
    it(`resume a doc at the source whose version the tab holds, ${when}`, async () => {
      const { a, b } = two_holders({ load });
      const { ask } = talk([a, b]);
      const version = { ver_base: 'B', ver_g: b.docs.get('board/x').ver_g };
      const sent = await ask({ type: 'sub', kind: 'board', key: 'x', version });
      assert.deepEqual(sent.map((m) => [m.type, m.version, m.unchanged]), [['ready', version, true]]);
    });
  }

  for (const [what, version] of [['no version', undefined], ['a version of an ended run', { ver_base: 'old', ver_g: 1 }]]) {
    it(`answer a sub with ${what} from the first holder`, async () => {
      const { a, b } = two_holders();
      const { ask } = talk([a, b]);
      const sent = await ask({ type: 'sub', kind: 'board', key: 'x', version });
      assert.deepEqual(sent.filter((m) => m.type === 'tx').map((m) => [m.owner, m.changes[0].data]), [['A', { n: 10 }]]);
    });
  }

  it('move a view to the source that comes to hold the doc, and end it there', async () => {
    const make = (owner) => new Source({ owner, ver_base: owner, kinds: ['board'] });
    const [first, second] = [make('r1'), make('r2')];
    const hub = new Hub({ ver_base: 'H', sources: [first, second], leaving_ms: 20 });
    const bo = hub.connect({ actor: 'bo' });
    bo.receive({ type: 'viewed', kind: 'board', key: 'b' });
    await hub.flush();
    second.commit([{ kind: 'board', key: 'b', data: {} }]);
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(second.docs.get('board/b').fields.viewers, ['bo']);
    bo.close();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(second.docs.get('board/b').fields.viewers, null);
    first.commit([{ kind: 'board', key: 'b', data: {} }]);
    assert.equal(first.docs.get('board/b').fields.viewers, undefined);
  });

  it('keep a closed tab\'s view through its delay when the doc moves to another source', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const [first, second] = ['A', 'B'].map((ver_base) => new Source({ owner: ver_base, ver_base, ver_g: 1,
      docs: [board('b', {})], authorize: { board: open } }));
    const hub = new Hub({ ver_base: 'H', sources: [first, second], leaving_ms: 20 });
    const bo = hub.connect({ actor: 'bo' });
    bo.receive({ type: 'viewed', kind: 'board', key: 'b' });
    await hub.flush();
    bo.close();
    first.commit([{ kind: 'board', key: 'b', gone: true }]);
    await Promise.resolve(); // the moved view commits on a microtask
    assert.deepEqual(second.docs.get('board/b').fields.viewers, ['bo']);
    t.mock.timers.tick(20);
    assert.equal(second.docs.get('board/b').fields.viewers, null);
  });

  for (const type of ['flux', 'unflux']) {
    for (const [when, wait] of [['before', 0], ['after', 40]]) {
      it(`take back a closed tab's mark when ${type} is refused ${when} its delay ends`, async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const { source, hub, conn, ask } = setup({ docs: [board('b', {})], leaving_ms: 20 });
        const field = { kind: 'board', key: 'b', field: 'name' };
        await ask({ type: 'flux', ...field, value: 'Ma' });
        const flux = source.flux;
        const requests = answer_later(source);
        if (type === 'flux') hub.connect({ actor: 'bo' }).receive({ type, ...field, id: 1, value: 'Bo' });
        else conn.receive({ type, ...field, id: 9 });
        const idle = hub.flush();
        source.flux = flux;
        hub.close(conn);
        t.mock.timers.tick(wait);
        requests[0].refuse();
        await idle;
        t.mock.timers.tick(40);
        assert.equal(source.docs.get('board/b').fields.flux, null);
      });
    }
  }

  it('end a closed tab\'s views and its other marks when the source throws at one take-back', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { source, conn, ask } = setup({ docs: [board('b', {})], leaving_ms: 20 });
    const mark = { type: 'flux', kind: 'board', key: 'b', field: 'name', value: 'Ma' };
    await ask({ type: 'viewed', kind: 'board', key: 'b' });
    await ask(mark);
    await ask({ ...mark, field: 'note' });
    const flux = source.flux.bind(source);
    source.flux = (kind, key, field, edit) => {
      if (field === 'name') throw new Refusal('denied', 'no');
      return flux(kind, key, field, edit);
    };
    conn.close();
    t.mock.timers.tick(20);
    const { fields } = source.docs.get('board/b');
    assert.deepEqual([fields.flux, fields.viewers], [{ name: { by: 'ann', value: 'Ma' } }, null]);
  });

  it('send a writer its view again when a refusal leaves its own mark the newest', async () => {
    const { source, hub, conn, ask } = setup({ docs: [board('b', {})] });
    await ask({ type: 'flux', kind: 'board', key: 'b', field: 'name', value: 'Ma' });
    let refuse;
    source.flux = () => new Promise((_, reject) => { refuse = reject; });
    const bo = hub.connect({ actor: 'bo' });
    bo.receive({ type: 'flux', id: 1, kind: 'board', key: 'b', field: 'name', value: 'Bo' });
    const idle = hub.flush();
    conn.receive({ type: 'sub', id: 9, kind: 'board', key: 'b' });
    hub.flush();
    const shown = conn.take().flatMap((m) => m.changes ?? []);
    assert.deepEqual(shown.map((c) => c.flux), [{ name: { by: 'bo', value: 'Bo' } }], 'while the newer mark is pending');
    refuse(new Refusal('denied', 'no'));
    await idle;
    assert.deepEqual(conn.take().flatMap((m) => m.changes ?? []), [{ kind: 'board', key: 'b', flux: null }]);
  });

  it('send no writer its own mark when the source commits it below newer ones still unanswered', async () => {
    const { source, hub, conn, ask } = setup({ docs: [board('b', {})] });
    await ask({ type: 'sub', kind: 'board', key: 'b' });
    const requests = answer_later(source);
    for (const [c, value] of [[conn, 'Ma'], [hub.connect({ actor: 'bo' }), 'Bo'], [hub.connect({ actor: 'cy' }), 'Cy']]) {
      c.receive({ type: 'flux', id: 9, kind: 'board', key: 'b', field: 'name', value });
      hub.flush();
    }
    const idle = hub.flush();
    const shown = async () => {
      await new Promise((r) => setTimeout(r, 0));
      return conn.take().flatMap((m) => m.changes ?? []).map((c) => c.flux);
    };
    requests[0].accept();
    assert.deepEqual(await shown(), [{ name: { by: 'cy', value: 'Cy' } }]);
    requests[2].refuse();
    assert.deepEqual(await shown(), [{ name: { by: 'bo', value: 'Bo' } }], 'the refused mark is replaced');
    requests[1].refuse();
    assert.deepEqual(await shown(), [null]);
    await idle;
  });

  // Has a source answer each later flux request when the test says so, by its place in the list returned.
  const answer_later = (source) => {
    const flux = source.flux.bind(source);
    const requests = [];
    source.flux = (...args) => new Promise((resolve, reject) => requests.push({
      accept: () => { flux(...args); source.commit_pending(); resolve(); },
      refuse: () => reject(new Refusal('denied', 'no')),
    }));
    return requests;
  };
  const turn = () => new Promise((r) => setImmediate(r));

  for (const withdrawn of [false, true]) {
    it(`send a writer its view again when a mark from another hub is refused above its own${withdrawn ? ', withdrawn since' : ''}`, async () => {
      const { source, hub, ann, bo, send, marks } = await two_hubs();
      const flux = (field, value) => ({ type: 'flux', field, value });
      const note = { note: { by: 'cat', value: 'x' } };
      await send(ann, flux('name', 'Ma'));
      const requests = answer_later(source);
      send(hub.connect({ actor: 'cat' }), flux('note', 'x'));
      send(bo, flux('name', 'Bo'));
      if (withdrawn) send(ann, { type: 'unflux', field: 'name' });
      await turn();
      assert.equal(requests.length, 2);
      marks(ann);
      requests[0].accept();
      await turn();
      assert.deepEqual(marks(ann), [{ ...note, name: { by: 'bo', value: 'Bo' } }], 'while the newer mark is pending');
      requests[1].refuse();
      await turn();
      assert.deepEqual(marks(ann), [note]);
    });
  }

  it('send a writer its view again when a newer mark it was shown is refused after its tab closed', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { source, hub, ann, send, marks } = await two_hubs();
    const requests = answer_later(source);
    const bo = hub.connect({ actor: 'bo' });
    send(ann, { type: 'flux', field: 'name', value: 'Ma' });
    send(bo, { type: 'flux', field: 'name', value: 'Bo' });
    await turn();
    requests[0].accept();
    await turn();
    assert.deepEqual(marks(ann), [{ name: { by: 'bo', value: 'Bo' } }], 'while the newer mark is pending');
    hub.close(bo);
    t.mock.timers.tick(20);
    assert.equal(requests.length, 3, 'the owner is given the older mark again');
    requests[1].refuse();
    await turn();
    assert.deepEqual(marks(ann), [null]);
  });

  it('clear a refused mark from the other writer\'s view when its tab closed and the mark left is accepted with no tx', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { source, hub, ann, send, marks } = await two_hubs();
    const requests = answer_later(source);
    const bo = hub.connect({ actor: 'bo' });
    send(ann, { type: 'flux', field: 'name', value: 'Ma' });
    send(bo, { type: 'flux', field: 'name', value: 'Bo' });
    await turn();
    requests[0].accept();
    await turn();
    assert.deepEqual(marks(ann), [{ name: { by: 'bo', value: 'Bo' } }]);
    hub.close(bo);
    t.mock.timers.tick(20);
    assert.equal(requests.length, 3, 'the owner is given the mark of ann again');
    requests[1].refuse();
    await turn();
    const g = source.ver_g;
    requests[2].accept();
    await turn();
    assert.equal(source.ver_g, g, 'the owner holds that mark already');
    assert.deepEqual(marks(ann), [null]);
  });

  it('show a writer no mark it took back as another\'s, once the owner refused both a newer flux and the take-back', async () => {
    const { source, hub, ann, send, marks } = await two_hubs();
    await send(ann, { type: 'flux', field: 'name', value: 'Ma' });
    const requests = answer_later(source);
    send(hub.connect({ actor: 'bo' }), { type: 'flux', field: 'name', value: 'Bo' });
    send(ann, { type: 'unflux', field: 'name' });
    await turn();
    requests[0].refuse();
    await turn();
    requests[1].refuse(); // the take-back, so the owner keeps the mark of ann
    await turn();
    send(hub.connect({ actor: 'cy' }), { type: 'flux', field: 'name', value: 'Cy' });
    await turn();
    requests[2].refuse();
    await turn();
    assert.equal(requests.length, 4, 'the hub takes back the mark the owner holds');
    requests[3].refuse();
    await turn();
    marks(ann);
    source.commit([{ kind: 'board', key: 'b', data: { n: 1 } }]);
    source.flux('board', 'b', 'note', { value: 'x', actor: 'cat' });
    requests[4].accept();
    await turn();
    assert.deepEqual(marks(ann).at(-1), { note: { by: 'cat', value: 'x' } });
  });

  it('show a writer below the newest that newest mark, not the one the owner holds, while both are unanswered', async () => {
    const { source, hub, ann, bo, send, marks } = await two_hubs();
    await send(ann, { type: 'flux', field: 'name', value: 'Ma' });
    const requests = answer_later(source);
    send(bo, { type: 'flux', field: 'name', value: 'Bo' });
    await turn();
    send(hub.connect({ actor: 'cy' }), { type: 'flux', field: 'name', value: 'Cy' });
    await turn();
    assert.equal(requests.length, 2);
    marks(bo);
    send(bo, { type: 'sub' });
    await turn();
    assert.deepEqual(source.docs.get('board/b').fields.flux, { name: { by: 'ann', value: 'Ma' } });
    assert.deepEqual(marks(bo), [{ name: { by: 'cy', value: 'Cy' } }]);
  });

  for (const [what, wait, resends] of [
    ['before its delay ends', 0, 1],
    ['after its delay ends', 20, 1],
    ['twice, as the tab reconnected again', 0, 2],
  ]) {
    it(`leave the mark of a closed tab to its delay when its resend on another hub is refused ${what}`, async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const { source, hub, other, ann, bo, send, marks } = await two_hubs();
      const mark = { type: 'flux', field: 'name', value: 'Ma' };
      await send(ann, mark);
      marks(bo);
      hub.close(ann);
      const flux = source.flux.bind(source);
      const requests = answer_later(source);
      for (let i = 0; i < resends; i++) {
        const again = other.connect({ actor: 'ann' });
        send(again, mark);
        await turn();
        if (i + 1 < resends) other.close(again);
      }
      assert.equal(requests.length, resends);
      if (wait) t.mock.timers.tick(wait);
      source.flux = flux;
      for (const request of requests) { request.refuse(); await turn(); }
      assert.deepEqual([source.docs.get('board/b').fields.flux, marks(bo)], [{ name: { by: 'ann', value: 'Ma' } }, []]);
      t.mock.timers.tick(20);
      assert.deepEqual([source.docs.get('board/b').fields.flux, marks(bo)], [null, [null]]);
    });
  }

  it('leave the mark of a closed tab to its delay when its source throws at the resend on another hub', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { source, hub, other, ann, send } = await two_hubs();
    const mark = { type: 'flux', field: 'name', value: 'Ma' };
    await send(ann, mark);
    hub.close(ann);
    const flux = source.flux.bind(source);
    source.flux = () => { throw new Refusal('denied', 'no'); };
    await send(other.connect({ actor: 'ann' }), mark);
    source.flux = flux;
    await send(other.connect({ actor: 'cat' }), { ...mark, value: 'Ca' });
    await send([...other.conns].at(-1), { type: 'unflux', field: 'name' });
    assert.deepEqual(source.docs.get('board/b').fields.flux, { name: { by: 'ann', value: 'Ma' } });
    t.mock.timers.tick(20);
    assert.equal(source.docs.get('board/b').fields.flux, null);
  });

  for (const [what, msg, newer, shown] of [
    ['its unflux', { type: 'unflux' }, false, {}],
    ['the value that replaces it, below a newer mark,', { type: 'flux', value: 'Max' }, true, { name: { by: 'bo', value: 'Bo' } }],
  ]) {
    it(`send no writer its own mark while ${what} is unanswered`, async () => {
      const { source, hub, ann, send, marks } = await two_hubs();
      await send(ann, { type: 'flux', field: 'name', value: 'Ma' });
      const requests = answer_later(source);
      send(hub.connect({ actor: 'cat' }), { type: 'flux', field: 'note', value: 'x' });
      send(ann, { field: 'name', ...msg });
      if (newer) send(hub.connect({ actor: 'bo' }), { type: 'flux', field: 'name', value: 'Bo' });
      await turn();
      marks(ann);
      requests[0].accept();
      await turn();
      assert.deepEqual(marks(ann), [{ note: { by: 'cat', value: 'x' }, ...shown }]);
    });
  }

  it('restore the accepted mark when an open flux and its resend on another hub are both refused', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { source, hub, other, ann, send } = await two_hubs();
    const mark = { type: 'flux', field: 'name', value: 'Max' };
    await send(ann, { ...mark, value: 'Ma' });
    const flux = source.flux.bind(source);
    const requests = answer_later(source);
    send(ann, mark);
    await turn();
    hub.close(ann);
    send(other.connect({ actor: 'ann' }), mark);
    await turn();
    assert.equal(requests.length, 2);
    source.flux = flux;
    for (const request of requests) { request.refuse(); await turn(); }
    // Another tab's mark, taken back again, gives the owner the newest mark left standing.
    const cat = hub.connect({ actor: 'cat' });
    await send(cat, { ...mark, value: 'Cat' });
    await send(cat, { type: 'unflux', field: 'name' });
    assert.deepEqual(source.docs.get('board/b').fields.flux, { name: { by: 'ann', value: 'Ma' } });
    t.mock.timers.tick(20);
    assert.equal(source.docs.get('board/b').fields.flux, null);
  });

  for (const hops of [false, true]) {
    it(`keep no copy of a refused mark that a resend${hops ? ' on another hub' : ''} left below a newer one`, async () => {
      const { source, hub, other, ann, bo, send } = await two_hubs();
      const flux = source.flux.bind(source);
      const requests = answer_later(source);
      send(ann, { type: 'flux', field: 'name', value: 'Ma' });
      send(bo, { type: 'flux', field: 'name', value: 'Bo' });
      await turn();
      hub.close(ann);
      send((hops ? other : hub).connect({ actor: 'ann' }), { type: 'flux', field: 'name', value: 'Ma' });
      await turn();
      assert.equal(requests.length, 2, 'the resend is below the newer mark, so the source is not told');
      requests[0].refuse();
      await turn();
      requests[1].accept();
      await turn();
      source.flux = flux;
      await send(bo, { type: 'unflux', field: 'name' });
      assert.equal(source.docs.get('board/b').fields.flux, null);
    });
  }

  it('restore the accepted mark when a refused flux was resent on another hub below a newer one', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { source, hub, other, ann, bo, send } = await two_hubs();
    await send(ann, { type: 'flux', field: 'name', value: 'Ma' });
    const flux = source.flux.bind(source);
    const requests = answer_later(source);
    send(ann, { type: 'flux', field: 'name', value: 'Max' });
    send(bo, { type: 'flux', field: 'name', value: 'Bo' });
    await turn();
    hub.close(ann);
    send(other.connect({ actor: 'ann' }), { type: 'flux', field: 'name', value: 'Max' });
    await turn();
    assert.equal(requests.length, 2, 'the resend is below the newer mark, so the source is not told');
    requests[0].refuse();
    await turn();
    requests[1].accept();
    await turn();
    source.flux = flux;
    await send(bo, { type: 'unflux', field: 'name' });
    assert.deepEqual(source.docs.get('board/b').fields.flux, { name: { by: 'ann', value: 'Ma' } });
  });

  it('keep no copy of a refused mark in a later request on another hub', async () => {
    const { source, hub, other, ann, bo, send } = await two_hubs();
    const flux = source.flux.bind(source);
    const requests = answer_later(source);
    send(ann, { type: 'flux', field: 'name', value: 'Ma' });
    send(bo, { type: 'flux', field: 'name', value: 'Bo' });
    await turn();
    hub.close(ann);
    const again = other.connect({ actor: 'ann' });
    send(again, { type: 'flux', field: 'name', value: 'Ma' });
    send(again, { type: 'flux', field: 'name', value: 'Max' });
    await turn();
    assert.equal(requests.length, 3, 'the resend sends nothing, the value after it does');
    requests[0].refuse();
    await turn();
    requests[1].accept();
    await turn();
    requests[2].refuse();
    await turn();
    source.flux = flux;
    await send(bo, { type: 'unflux', field: 'name' });
    assert.equal(source.docs.get('board/b').fields.flux, null);
  });

  it('send no flux when a detached hub\'s request is answered while another hub\'s is open', async () => {
    const { source, hub, ann, bo, send } = await two_hubs();
    const requests = answer_later(source);
    send(ann, { type: 'flux', field: 'name', value: 'Ma' });
    send(bo, { type: 'flux', field: 'name', value: 'Bo' });
    await turn();
    hub.detach();
    requests[0].accept();
    await turn();
    assert.equal(requests.length, 2);
    assert.deepEqual(source.docs.get('board/b').fields.flux, { name: { by: 'ann', value: 'Ma' } });
  });

  it('wait for another hub\'s open flux request and hand it the held mark', async () => {
    const { source, hub, other, ann, bo, send } = await two_hubs();
    await send(ann, { type: 'flux', field: 'name', value: 'Ma' });
    const requests = answer_later(source);
    send(ann, { type: 'unflux', field: 'name' });
    send(bo, { type: 'flux', field: 'name', value: 'Bo' });
    await turn();
    assert.equal(requests.length, 2);
    requests[0].refuse();
    await turn();
    assert.equal(requests.length, 2, 'the other hub\'s request is still open, so no duplicate flux is sent');
    send(ann, { type: 'unflux', field: 'name' });
    await turn();
    requests[1].refuse();
    await turn();
    assert.equal(requests.length, 3, 'the other hub received the held mark and now clears it');
    requests[2].accept();
    await Promise.all([hub.flush(), other.flush()]);
    assert.equal(source.docs.get('board/b').fields.flux, null);
  });

  for (const [what, accepted] of [['no mark', []], ['the accepted mark', ['Ann']]]) {
    for (const order of [[0, 1], [1, 0]]) {
      // One connection's flux requests on a doc take turns, so two are open only across a reconnect.
      it(`leave ${what} when a flux and its resend are both refused, the ${order[0] ? 'later' : 'earlier'} first`, async () => {
        const { source, hub, conn, ask } = setup({ docs: [board('b', {})] });
        const mark = { type: 'flux', kind: 'board', key: 'b', field: 'name' };
        for (const value of accepted) await ask({ ...mark, value });
        const refusals = [];
        const flux = source.flux.bind(source);
        source.flux = () => new Promise((_, reject) => refusals.push(() => reject(new Refusal('denied', 'no'))));
        conn.receive({ ...mark, id: 8, value: 'v1' });
        hub.flush();
        hub.close(conn);
        hub.connect({ actor: 'ann' }).receive({ ...mark, id: 9, value: 'v1' });
        const idle = hub.flush();
        for (const i of order) { refusals[i](); await new Promise((r) => setTimeout(r, 0)); }
        await idle;
        // Another tab's mark, taken back again, leaves the doc what the refusals left standing.
        source.flux = flux;
        const cat = hub.connect({ actor: 'cat' });
        for (const [id, type] of [[1, 'flux'], [2, 'unflux']]) {
          cat.receive({ ...mark, type, id, value: 'Cat' });
          await hub.flush();
        }
        assert.deepEqual(source.docs.get('board/b').fields.flux, accepted.length ? { name: { by: 'ann', value: 'Ann' } } : null);
      });
    }
  }

  it('restore a mark above an older one that a reconnect took over while the request was open', async () => {
    const { source, hub, conn, ask } = setup({ docs: [board('b', {})] });
    const mark = { type: 'flux', kind: 'board', key: 'b', field: 'name', value: 'Ma' };
    await ask(mark);
    const bo = hub.connect({ actor: 'bo' });
    bo.receive({ ...mark, id: 1, value: 'Bo' });
    await hub.flush();
    hub.close(conn);
    const flux = source.flux.bind(source);
    let refuse;
    source.flux = () => new Promise((_, reject) => { refuse = reject; });
    bo.receive({ ...mark, id: 2, value: 'Bob' });
    const idle = hub.flush();
    source.flux = flux;
    hub.connect({ actor: 'ann' }).receive({ ...mark, id: 1 });
    hub.flush();
    refuse(new Refusal('denied', 'no'));
    await idle;
    assert.deepEqual(source.docs.get('board/b').fields.flux, { name: { by: 'bo', value: 'Bo' } });
    bo.receive({ type: 'unflux', id: 3, kind: 'board', key: 'b', field: 'name' });
    await hub.flush();
    assert.deepEqual(source.docs.get('board/b').fields.flux, { name: { by: 'ann', value: 'Ma' } });
  });

  it('take back a mark whose unflux was refused, once the newer flux above it is refused too', async () => {
    const { source, hub, conn, ask } = setup({ docs: [board('b', {})] });
    const mark = { type: 'flux', kind: 'board', key: 'b', field: 'name', value: 'Ma' };
    const unflux = { type: 'unflux', kind: 'board', key: 'b', field: 'name' };
    await ask(mark);
    const flux = source.flux.bind(source);
    const refusals = [];
    source.flux = () => new Promise((_, reject) => refusals.push(() => reject(new Refusal('denied', 'no'))));
    conn.receive({ ...unflux, id: 8 });
    hub.flush();
    hub.connect({ actor: 'bo' }).receive({ ...mark, id: 1, value: 'Bo' });
    const idle = hub.flush();
    refusals[0]();
    await new Promise((r) => setTimeout(r, 0));
    conn.receive({ ...unflux, id: 9 });
    hub.flush();
    assert.equal(refusals.length, 2, 'the second unflux leaves the newer mark, so the source is not told');
    source.flux = flux;
    refusals[1]();
    await idle;
    assert.equal(source.docs.get('board/b').fields.flux, null);
  });

  it('put a mark whose unflux was refused back on its own doc alone', async () => {
    const { source, hub, conn, ask } = setup({ docs: [board('b', {}), board('c', {})] });
    const mark = { type: 'flux', kind: 'board', key: 'b', field: 'name', value: 'Ma' };
    await ask(mark);
    const refusals = [];
    source.flux = () => new Promise((_, reject) => refusals.push(() => reject(new Refusal('denied', 'no'))));
    conn.receive({ ...mark, type: 'unflux', id: 8 });
    conn.receive({ ...mark, id: 9, key: 'c', value: 'Cy' });
    const idle = hub.flush();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(refusals.length, 2, 'both requests are open');
    for (const refuse of [...refusals]) { refuse(); await new Promise((r) => setTimeout(r, 0)); }
    assert.equal(refusals.length, 2, 'neither refusal has the hub send the source another mark');
    await idle;
    assert.deepEqual(source.docs.get('board/b').fields.flux, { name: { by: 'ann', value: 'Ma' } });
  });

  it('take back a mark withdrawn under two open fluxes, once both are refused', async () => {
    const { source, hub, conn, ask } = setup({ docs: [board('b', {})] });
    const mark = { type: 'flux', kind: 'board', key: 'b', field: 'name', value: 'Ma' };
    await ask(mark);
    const flux = source.flux.bind(source);
    const refusals = [];
    source.flux = () => new Promise((_, reject) => refusals.push(() => reject(new Refusal('denied', 'no'))));
    hub.connect({ actor: 'bo' }).receive({ ...mark, id: 1, value: 'Bo' });
    hub.flush();
    conn.receive({ type: 'unflux', id: 9, kind: 'board', key: 'b', field: 'name' });
    hub.flush();
    assert.equal(refusals.length, 1, 'the unflux leaves the newer mark, so the source is not told');
    hub.connect({ actor: 'cy' }).receive({ ...mark, id: 1, value: 'Cy' });
    const idle = hub.flush();
    refusals[0]();
    await new Promise((r) => setTimeout(r, 0));
    source.flux = flux;
    refusals[1]();
    await idle;
    assert.equal(source.docs.get('board/b').fields.flux, null);
  });

  for (const [when, order, newer] of [
    ['after', [0, 1], false],
    ['before', [1, 0], false],
    ['after', [0, 1, 2], true],
  ]) {
    const above = newer ? ', and a newer flux refused last' : '';
    it(`give the owner the mark whose unflux was refused, an older mark's unflux accepted ${when} that${above}`, async () => {
      const { source, hub, conn, ask } = setup({ docs: [board('b', {})] });
      const mark = { type: 'flux', kind: 'board', key: 'b', field: 'name', value: 'Ma' };
      const unflux = { type: 'unflux', id: 8, kind: 'board', key: 'b', field: 'name' };
      await ask(mark);
      const bo = hub.connect({ actor: 'bo' });
      bo.receive({ ...mark, id: 1, value: 'Bo' });
      await hub.flush();
      const flux = source.flux;
      const requests = answer_later(source);
      bo.receive(unflux);
      hub.flush();
      conn.receive(unflux);
      hub.flush();
      if (newer) hub.connect({ actor: 'cy' }).receive({ ...mark, id: 1, value: 'Cy' });
      const idle = hub.flush();
      source.flux = flux;
      assert.equal(requests.length, order.length);
      for (const i of order) {
        if (i === 1) requests[i].accept(); else requests[i].refuse();
        await new Promise((r) => setTimeout(r, 0));
      }
      await idle;
      assert.deepEqual(source.docs.get('board/b').fields.flux, { name: { by: 'bo', value: 'Bo' } });
    });
  }

  it('publish no mark of a removed doc on one made again, even with a newline in its key', async () => {
    const doc = ref('board', 'a\nb');
    const { source, hub, ask } = setup({ docs: [{ ...doc, data: {} }] });
    const mark = { type: 'flux', ...doc, field: 'name', value: 'Ma' };
    await ask(mark);
    source.commit([{ ...doc, gone: true }]);
    source.commit([{ ...doc, data: {} }]);
    const bo = hub.connect({ actor: 'bo' });
    bo.receive({ ...mark, id: 1, value: 'Bo' });
    bo.receive({ type: 'unflux', id: 2, ...doc, field: 'name' });
    await hub.flush();
    assert.equal(source.docs.get('board/a\nb').fields.flux, null);
  });

  it('restore no mark of a removed doc when an unflux of it is refused', async () => {
    const { source, hub, conn, ask } = setup({ docs: [board('b', {})] });
    await ask({ type: 'flux', kind: 'board', key: 'b', field: 'name', value: 'Ma' });
    let refuse;
    const flux = source.flux.bind(source);
    source.flux = () => new Promise((_, reject) => { refuse = reject; });
    conn.receive({ type: 'unflux', id: 9, kind: 'board', key: 'b', field: 'name' });
    const idle = hub.flush();
    source.commit([{ kind: 'board', key: 'b', gone: true }]);
    source.commit([{ kind: 'board', key: 'b', data: {} }]);
    refuse(new Refusal('denied', 'no'));
    await idle;
    // A mark restored here would come back once a newer one is taken back.
    source.flux = flux;
    const bo = hub.connect({ actor: 'bo' });
    bo.receive({ type: 'flux', id: 1, kind: 'board', key: 'b', field: 'name', value: 'Bo' });
    bo.receive({ type: 'unflux', id: 2, kind: 'board', key: 'b', field: 'name' });
    await hub.flush();
    assert.equal(source.docs.get('board/b').fields.flux, null);
  });

  it('take back the mark of a flux sent before its doc was removed and accepted once it was made again', async () => {
    const { source, hub, conn } = setup({ docs: [board('b', {})] });
    const flux = source.flux.bind(source);
    let accept;
    source.flux = (...args) => new Promise((resolve) => { accept = () => { flux(...args); source.commit_pending(); resolve(); }; });
    conn.receive({ type: 'flux', id: 9, kind: 'board', key: 'b', field: 'name', value: 'Ma' });
    const idle = hub.flush();
    source.flux = flux;
    source.commit([{ kind: 'board', key: 'b', gone: true }]);
    source.commit([{ kind: 'board', key: 'b', data: {} }]);
    accept();
    assert.deepEqual(source.docs.get('board/b').fields.flux, { name: { by: 'ann', value: 'Ma' } });
    await idle;
    assert.equal(source.docs.get('board/b').fields.flux, null);
  });

  it('take back another hub\'s mark, sent before its doc was removed and accepted once it was made again', async () => {
    const { source, hub, conn, ask } = setup({ docs: [board('b', {})] });
    const mark = { type: 'flux', kind: 'board', key: 'b', field: 'name', value: 'Ma' };
    const other = new Hub({ ver_base: 'H2', sources: [source] });
    other.connect({ actor: 'bo' }).receive({ ...mark, id: 1, value: 'Bo' });
    await other.flush();
    await ask(mark);
    const flux = source.flux.bind(source);
    let accept;
    source.flux = (...args) => new Promise((resolve) => { accept = () => { flux(...args); source.commit_pending(); resolve(); }; });
    conn.receive({ type: 'unflux', id: 9, kind: 'board', key: 'b', field: 'name' });
    const idle = hub.flush();
    source.flux = flux;
    source.commit([{ kind: 'board', key: 'b', gone: true }]);
    source.commit([{ kind: 'board', key: 'b', data: {} }]);
    accept();
    assert.deepEqual(source.docs.get('board/b').fields.flux, { name: { by: 'bo', value: 'Bo' } });
    await idle;
    assert.equal(source.docs.get('board/b').fields.flux, null);
  });

  for (const [what, refused] of [['a flux over another hub\'s mark is refused', true], ['such a flux and its unflux are accepted', false]]) {
    it(`send the source nothing more when ${what}`, async () => {
      const { source, ask } = setup({ docs: [board('b', {})] });
      const mark = { type: 'flux', kind: 'board', key: 'b', field: 'name', value: 'Ma' };
      const other = new Hub({ ver_base: 'H2', sources: [source] });
      other.connect({ actor: 'bo' }).receive({ ...mark, id: 1, value: 'Bo' });
      await other.flush();
      const sent = [];
      source.flux = async (kind, key, field, { value }) => {
        sent.push(value);
        if (refused) throw new Refusal('denied', 'no');
      };
      await ask(mark);
      assert.deepEqual(sent, ['Ma']);
      if (refused) return; // no edit is left to take back
      await ask({ type: 'unflux', kind: 'board', key: 'b', field: 'name' });
      assert.deepEqual(sent, ['Ma', 'Bo']);
    });
  }

  for (const removed of [true, false]) {
    const what = removed ? 'take back the mark the hub sent again of itself, accepted on a doc made again'
      : 'send a mark again only once when the source refuses it';
    it(what, async () => {
      const { source, hub, conn, ask } = setup({ docs: [board('b', {})] });
      const mark = { type: 'flux', kind: 'board', key: 'b', field: 'name', value: 'Ma' };
      const unflux = { type: 'unflux', id: 8, kind: 'board', key: 'b', field: 'name' };
      await ask(mark);
      const bo = hub.connect({ actor: 'bo' });
      bo.receive({ ...mark, id: 1, value: 'Bo' });
      await hub.flush();
      const flux = source.flux;
      const requests = answer_later(source);
      bo.receive(unflux);
      hub.flush();
      conn.receive(unflux);
      const idle = hub.flush();
      requests[0].refuse();
      await new Promise((r) => setTimeout(r, 0));
      requests[1].accept();
      await idle;
      assert.equal(requests.length, 3, 'the hub sends the mark whose unflux was refused');
      if (removed) {
        source.commit([{ kind: 'board', key: 'b', gone: true }]);
        source.commit([{ kind: 'board', key: 'b', data: {} }]);
        source.flux = flux;
        requests[2].accept();
        assert.deepEqual(source.docs.get('board/b').fields.flux, { name: { by: 'bo', value: 'Bo' } });
      } else requests[2].refuse();
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(source.docs.get('board/b').fields.flux, null);
      assert.equal(requests.length, 3);
    });
  }

  it('log a source that throws at the mark the hub sends again, and answer each request as its own', async (ctx) => {
    const logged = ctx.mock.method(console, 'error', () => {});
    const { source, hub, conn, ask } = setup({ docs: [board('b', {})] });
    const mark = { type: 'flux', kind: 'board', key: 'b', field: 'name', value: 'Ma' };
    const unflux = { type: 'unflux', id: 8, kind: 'board', key: 'b', field: 'name' };
    await ask(mark);
    const bo = hub.connect({ actor: 'bo' });
    bo.receive({ ...mark, id: 1, value: 'Bo' });
    await hub.flush();
    const requests = [];
    source.flux = () => {
      if (requests.length === 2) throw new Refusal('denied', 'not again');
      return new Promise((resolve, reject) => requests.push({ accept: resolve, refuse: () => reject(new Refusal('denied', 'no')) }));
    };
    bo.take();
    bo.receive(unflux);
    hub.flush();
    conn.receive(unflux);
    const idle = hub.flush();
    requests[0].refuse();
    await new Promise((r) => setTimeout(r, 0));
    requests[1].accept();
    await idle;
    assert.deepEqual(logged.mock.calls.map((c) => c.arguments[1].message), ['not again']);
    const results = (c) => c.take().filter((m) => m.type === 'result').map((m) => m.error ?? null);
    assert.deepEqual([results(bo), results(conn)], [[{ class: 'denied', why: 'no' }], [null]]);
  });

  it('re-send every held doc under the new ver_base when the source restarts', async () => {
    const { source, conn, ask } = setup({ docs: [board('b', { n: 1 }), board('c', { n: 2 }), board('d', {})] });
    await ask({ type: 'sub', kind: 'board', key: 'b' });
    await ask({ type: 'sub', kind: 'board', key: 'c' });
    source.restart('B');
    const [tx] = conn.take();
    assert.deepEqual([tx.ver_base, tx.ver_g], ['B', 1]);
    assert.deepEqual(tx.changes, [{ kind: 'board', key: 'b', data: { n: 1 } }, { kind: 'board', key: 'c', data: { n: 2 } }]);
  });

  it('answer a resume for the doc alone: a list is unchanged whatever its members did', async () => {
    const docs = [{ kind: 'boards', key: 'all', data: {}, members: [{ kind: 'board', key: 'b' }] }, board('b', {})];
    const { source, conn, ask } = setup({ docs });
    const v = { ver_base: 'A', ver_g: 1 };
    assert.equal((await ask({ type: 'sub', kind: 'boards', key: 'all', version: v }))[0].unchanged, true);
    assert.deepEqual(subscribed_of(conn, ['board/b', 'boards/all']), ['boards/all'], 'the answer subscribes no member');
    source.commit([{ kind: 'board', key: 'b', data: { x: 1 } }]);
    assert.deepEqual(conn.take().map((m) => m.changes), [[whole({ kind: 'board', key: 'b', data: { x: 1 }, pushed: true })]],
      'the member it was never sent is pushed when it changes');
    assert.deepEqual(await ask({ type: 'sub', kind: 'boards', key: 'all', version: v }), [{ type: 'ready', id: 2, version: v, unchanged: true }]);
    source.commit([{ kind: 'boards', key: 'all', patch: { title: 'All' } }]);
    conn.take();
    assert.equal((await ask({ type: 'sub', kind: 'boards', key: 'all', version: v }))[0].type, 'tx', 'the list\'s own change is what ends it');
  });

  it('never compare a member\'s version with its list\'s: a member changed at its own owner comes by its own resume', async () => {
    const { office, depot } = two_owners([ref('job', 'j1')], [job('j1', { n: 1 })], { office_g: 1, depot_g: 7 });
    const cache = [
      { kind: 'boards', key: 'all', owner: 'r1', version: { ver_base: 'A', ver_g: 1 }, data: {} },
      { kind: 'job', key: 'j1', owner: 'depot', version: { ver_base: 'N', ver_g: 7 }, data: { n: 1 } },
    ];
    depot.commit([{ kind: 'job', key: 'j1', patch: { n: 2 } }]); // while the tab was away
    const t = talk([office, depot]);
    assert.deepEqual(await t.ask({ type: 'sub', kind: 'boards', key: 'all', version: { ver_base: 'A', ver_g: 1 } }),
      [{ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 1 }, unchanged: true }], 'the list did not change');
    assert.equal(t.replayed(cache).docs['job/j1'].cached, true, 'which confirms nothing about its member');
    assert.deepEqual(await t.ask({ type: 'sub', kind: 'job', key: 'j1', version: { ver_base: 'N', ver_g: 7 } }), [
      { type: 'tx', owner: 'depot', ver_base: 'N', ver_g: 8, changes: [whole({ kind: 'job', key: 'j1', data: { n: 2 } })] },
      { type: 'ready', id: 2, version: { ver_base: 'N', ver_g: 8 } },
    ]);
    const seen = t.replayed(cache);
    assert.deepEqual([seen.violation, seen.docs['job/j1'].data, seen.docs['job/j1'].cached, seen.resync], [null, { n: 2 }, false, []]);
  });

  for (const released of [false, true]) {
    it(`send the doc on resume after pushing another version${released ? ' and unsubscribing' : ''}`, async () => {
      const { office, depot } = two_owners([ref('job', 'j1')], [{ ...job('j1', { n: 1 }), ver_g: 3 }], { depot_g: 8 });
      const cache = [{ kind: 'job', key: 'j1', owner: 'depot', version: { ver_base: 'N', ver_g: 5 }, data: { n: 1 } }];
      const t = talk([office, depot]);
      const first = await t.ask({ type: 'sub', kind: 'boards', key: 'all' });
      assert.deepEqual(first.find((m) => m.owner === 'depot').ver_g, 8, 'pushed at the owner\'s current ver_g');
      if (released) {
        await t.ask({ type: 'unsub', kind: 'job', key: 'j1' });
        assert.deepEqual(subscribed_of(t.conn, ['job/j1']), []);
      }
      const out = await t.ask({ type: 'sub', kind: 'job', key: 'j1', version: { ver_base: 'N', ver_g: 5 } });
      assert.deepEqual(out.map((m) => [m.type, m.unchanged ?? false, m.version?.ver_g ?? m.ver_g]), [['tx', false, 8], ['ready', false, 8]]);
      depot.commit([{ kind: 'job', key: 'j1', patch: { n: 2 } }]);
      assert.equal(t.heard()[0].changes[0].base, 8, 'a later patch is based on what the connection holds');
      const seen = t.replayed(cache);
      assert.deepEqual([seen.violation, seen.docs['job/j1'].data, seen.resync], [null, { n: 2 }, []]);
    });
  }

  it('answer a resume of a removed doc as gone from the owner whose ver_base it names', async () => {
    const office = new Source({ owner: 'r1', ver_base: 'A', ver_g: 3, kinds: ['job'] });
    const depot = new Source({ owner: 'depot', ver_base: 'N', ver_g: 7, kinds: ['job'] });
    const t = talk([office, depot]);
    const cache = [{ kind: 'job', key: 'j1', owner: 'depot', version: { ver_base: 'N', ver_g: 5 }, data: { n: 1 } }];
    const out = await t.ask({ type: 'sub', kind: 'job', key: 'j1', version: { ver_base: 'N', ver_g: 5 } });
    assert.deepEqual(out, [
      { type: 'tx', owner: 'depot', ver_base: 'N', ver_g: 7, changes: [{ kind: 'job', key: 'j1', gone: true }] },
      { type: 'ready', id: 1 },
    ]);
    const seen = t.replayed(cache);
    assert.deepEqual([seen.violation, seen.docs['job/j1'].owner, seen.docs['job/j1'].gone], [null, 'depot', true]);
  });
});

describe('request accounting, faults and the drain', () => {
  it('count each request as a job until its one answer', async () => {
    const { hub, conn } = setup({ docs: [board('b', {})] });
    conn.receive({ type: 'sub', id: 1, kind: 'board', key: 'b' });
    conn.receive({ type: 'viewed', kind: 'board', key: 'b' });
    conn.receive({ type: 'method', id: 2, name: 'set', kind: 'board', key: 'b', params: { dry_run: true }, version: null });
    assert.deepEqual([...conn.jobs], [1, 2], 'presence is no job');
    await hub.flush();
    assert.equal(conn.jobs.size, 0);
    const ids = conn.take().filter((m) => 'id' in m && m.type !== 'ack').map((m) => m.id);
    assert.deepEqual(ids, [1, 2], 'each id answered once');
  });

  it('drop, duplicate and reorder the next tx below the accounting', async () => {
    const { source, conn, ask } = setup({ docs: [board('b', { n: 0 })] });
    await ask({ type: 'sub', kind: 'board', key: 'b' });
    const n = (k) => source.commit([{ kind: 'board', key: 'b', patch: { n: k } }]);
    conn.fault('drop'); n(1); n(2);
    conn.fault('duplicate'); n(3);
    conn.fault('reorder'); n(4); n(5);
    assert.deepEqual(conn.take().map((m) => [m.ver_g, m.changes[0].base]), [[3, 2], [4, 3], [4, 3], [6, 5], [5, 4]]);
  });

  it('say offline, answer open ids, then close each connection when it has none', async () => {
    const { hub, conn } = setup({ docs: [board('b', {})] });
    let closed = 0;
    const idle = hub.connect({ actor: 'bo', on_close: () => closed++ });
    conn.receive({ type: 'method', id: 1, name: 'set', kind: 'board', key: 'b', params: { n: 1 }, version: null });
    hub.stop();
    assert.equal(closed, 1, 'a connection with no jobs closes at once: what is still in transit to it is resent under its req (rule 14)');
    assert.ok(idle.closed);
    assert.equal(conn.closed, false);
    assert.throws(() => hub.connect({ actor: 'cy' }), /stopping/);
    await hub.flush();
    assert.deepEqual(conn.take().map((m) => m.type), ['ack', 'offline', 'result']);
    assert.ok(conn.closed);
  });

  it('keep no connection, and have each joined source release it, when `joined` or the welcome throws', () => {
    for (const failing of ['joined', 'welcome']) {
      const failure = new Error(`${failing} failed`);
      const joined = [];
      const released = [];
      const sources = ['r1', 'r2'].map((owner) => {
        const source = new Source({ owner, ver_base: owner, ver_g: 1, kinds: [`${owner}_board`] });
        const release = source.release.bind(source);
        source.joined = (conn) => {
          if (failing === 'joined' && owner === 'r2') throw failure;
          joined.push([owner, conn]);
        };
        source.release = (conn) => {
          released.push([owner, conn]);
          release(conn);
        };
        return source;
      });
      const hub = new Hub({ ver_base: 'H1', sources });
      const send = () => { if (failing === 'welcome') throw failure; };
      let closed = 0;
      assert.throws(() => hub.connect({ actor: 'ann', send, on_close: () => closed++ }), (e) => e === failure);
      assert.equal(hub.conns.size, 0);
      assert.equal(joined.length, failing === 'joined' ? 1 : 2);
      for (const [owner, conn] of joined) assert.ok(released.some(([o, c]) => o === owner && c === conn), `${owner} released`);
      assert.equal(closed, 0, 'the caller keeps its transport');
    }
  });

  it('tell one connection offline while running on: answer its ids, refuse later ones, close it 1001', async () => {
    const { hub } = setup({ docs: [board('b', {})] });
    let code;
    const conn = hub.connect({ actor: 'bo', on_close: (c) => { code = c; } });
    const other = hub.connect({ actor: 'cy' });
    conn.take();
    other.take();
    conn.receive({ type: 'method', id: 1, name: 'set', kind: 'board', key: 'b', params: { n: 1 }, version: null });
    hub.offline(conn);
    hub.offline(conn);
    conn.receive({ type: 'sub', id: 2, kind: 'board', key: 'b' });
    await hub.flush();
    const heard = conn.take();
    assert.deepEqual(heard.map((m) => m.type), ['ack', 'offline', 'nosub', 'result']);
    assert.deepEqual(heard[2].error, { class: 'transient', why: 'offline' });
    assert.deepEqual([conn.closed, code, other.closed, other.take()], [true, 1001, false, []]);
    assert.equal(hub.stopping, false);
    hub.connect({ actor: 'bo' });
  });

  it('lets the stop notice wait for room instead of closing with an open job', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', docs: [board('b', {})], authorize: { board: open } });
    const hub = new Hub({ ver_base: 'H', sources: [source], max_buffered: 1024 });
    const room = Promise.withResolvers();
    let unsent = 0;
    const got = [];
    const conn = hub.connect({ actor: 'ann', buffered: () => unsent, drained: () => room.promise,
      send: (msg) => { got.push(msg.type); unsent += Buffer.byteLength(JSON.stringify(msg)); } });
    conn.receive({ ...method('set', 'b', { n: 1 }), id: 1 });
    unsent = 1015;
    const stopped = hub.stop({ timeout: 1000 });
    hub.offline(conn); // the stop says it, when there is room
    assert.deepEqual([got, [...conn.jobs], conn.closed], [['welcome', 'ack'], [1], false]);
    unsent = 0;
    room.resolve();
    await tick();
    await hub.flush();
    assert.deepEqual(got, ['welcome', 'ack', 'offline', 'result']);
    assert.deepEqual(await stopped, { forced: [] });
  });

  it('lets timers run while drained() leaves too much held for the stop notice', async (t) => {
    t.mock.method(console, 'error', () => {});
    const source = new Source({ owner: 'r1', ver_base: 'A', docs: [board('b', {})], authorize: { board: open } });
    const hub = new Hub({ ver_base: 'H', sources: [source], max_buffered: 1024 });
    let unsent = 0;
    let waits = 0;
    const got = [];
    // Rejects after many looks, so that a hub that never lets a timer run fails instead of hanging.
    const conn = hub.connect({ actor: 'ann', buffered: () => unsent,
      drained: () => ++waits > 100 ? Promise.reject(new Error('spinning')) : Promise.resolve(),
      send: (msg) => got.push(msg.type) });
    conn.receive({ ...method('set', 'b', { n: 1 }), id: 1 });
    unsent = 1015;
    const stopped = hub.stop({ timeout: 1000 });
    const emptying = setInterval(() => { unsent = 0; }, 1);
    t.after(() => clearInterval(emptying));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(got, ['welcome', 'ack', 'offline']);
    await hub.flush();
    assert.deepEqual(await stopped, { forced: [] });
  });

  it('keeps a busy tab after its stop notice fails to drain, then closes after its last answer', async (t) => {
    t.mock.method(console, 'error', () => {});
    const { hub } = setup({ docs: [board('b', {})] });
    const room = Promise.withResolvers();
    const got = [];
    let unsent = 0;
    const conn = hub.connect({ actor: 'bo', buffered: () => unsent, drained: () => room.promise,
      send: (msg) => got.push(msg.type) });
    conn.receive({ ...method('set', 'b', { n: 1 }), id: 1 });
    unsent = hub.max_buffered - 1;
    const stopped = hub.stop();
    room.reject(new Error('drain failed'));
    await tick();
    assert.deepEqual([got, [...conn.jobs], conn.closed], [['welcome', 'ack'], [1], false]);
    await hub.flush();
    assert.deepEqual([got, conn.abandoned], [['welcome', 'ack', 'result', 'offline'], []]);
    assert.deepEqual(await stopped, { forced: [] });
  });

  for (const deferred of [false, true]) {
    it(`continues stopping tabs after a ${deferred ? 'deferred' : 'first'} offline write fails`, async (t) => {
      t.mock.method(console, 'error', () => {});
      const { hub } = setup({ docs: [board('b', {})] });
      const room = Promise.withResolvers();
      t.after(room.resolve);
      const closes = [];
      const conn = hub.connect({ actor: 'bo',
        buffered: () => deferred ? hub.max_buffered - 1 : 0,
        drained: () => room.promise,
        send: (msg) => { if (msg.type === 'offline') throw new Error('offline write failed'); },
        on_close: (code) => { closes.push(code); throw new Error('close failed'); } });
      const other = hub.connect({ actor: 'cy' });
      conn.receive({ ...method('set', 'b', { n: 1 }), id: 1 });
      const stopped = hub.stop();
      assert.equal(other.closed, true);
      assert.equal(conn.closed, !deferred);
      await hub.flush();
      assert.deepEqual([conn.closed, conn.abandoned, closes], [true, deferred ? [] : [1], [1011]]);
      assert.deepEqual(await stopped, { forced: [] });
    });
  }

  it('tell every tab down before a send that takes it back tells them up again', async () => {
    const { hub, source } = setup({ docs: [board('b', {})] });
    const told = [];
    const conns = ['bo', 'cy'].map((actor, i) => hub.connect({ actor, send: (msg) => {
      if (msg.type !== 'upstream') return;
      (told[i] ??= []).push(msg.down);
      if (i === 0 && msg.down) hub.reach(source, null);
    } }));
    for (const conn of conns) conn.receive({ type: 'sub', id: 1, kind: 'board', key: 'b' });
    await hub.flush();
    hub.reach(source, { why: 'away' });
    assert.deepEqual(told, [[{ why: 'away' }, null], [{ why: 'away' }, null]]);
  });

  it('close with 1008 a connection that sends an id already open', () => {
    const { hub } = setup({ docs: [board('b', {})] });
    const closes = [];
    const conn = hub.connect({ actor: 'bo', on_close: (code, why) => closes.push([code, why]) });
    for (let i = 0; i < 2; i++) conn.receive({ type: 'sub', id: 1, kind: 'board', key: 'b' });
    assert.deepEqual([closes, conn.closed], [[[1008, 'id 1 is already open']], true]);
  });

  it('closes a tab that `unread` cannot write to, and tells the next one', async (t) => {
    t.mock.method(console, 'error', () => {});
    const { hub, source } = setup({ docs: [board('b', {})] });
    let broken = false;
    const closes = [];
    const bad = hub.connect({ actor: 'bo', send: () => { if (broken) throw new Error('write failed'); },
      on_close: (code) => closes.push(code) });
    const other = hub.connect({ actor: 'cy' });
    for (const conn of [bad, other]) conn.receive({ type: 'sub', id: 1, kind: 'board', key: 'b' });
    await hub.flush();
    other.take();
    broken = true;
    for (const conn of [bad, other]) hub.unread(source, { kind: 'board', key: 'b', not_live: { why: 'busy' } }, conn);
    assert.deepEqual([bad.closed, closes], [true, [1011]]);
    assert.deepEqual(other.take().map((m) => m.changes[0].not_live), [{ why: 'busy' }]);
  });

  it('closes a resuming tab that cannot be written the not_live that follows ready', async (t) => {
    t.mock.method(console, 'error', () => {});
    const { hub, source } = setup({ docs: [board('b', {})] });
    source.commit([{ kind: 'board', key: 'b', not_live: { why: 'down' } }]);
    const closes = [];
    const conn = hub.connect({ actor: 'bo', send: (msg) => { if (msg.type === 'tx') throw new Error('write failed'); },
      on_close: (code) => closes.push(code) });
    const { ver_base, ver_g } = source;
    conn.receive({ type: 'sub', id: 1, kind: 'board', key: 'b', version: { ver_base, ver_g } });
    await hub.flush();
    assert.deepEqual([conn.closed, closes], [true, [1011]]);
  });

  for (const [name, type, version] of [
    ['an unchanged resume', 'upstream', ({ ver_base, ver_g }) => ({ ver_base, ver_g })],
    ['a resume of a removed doc', 'tx', ({ ver_base }) => ({ ver_base, ver_g: 1 })],
  ]) {
    it(`closes a tab that cannot be written the ${type} of ${name}`, async (t) => {
      t.mock.method(console, 'error', () => {});
      const { hub, source } = setup({ docs: [board('b', {})] });
      const resumed = version(source);
      if (type === 'tx') source.commit([{ kind: 'board', key: 'b', gone: true }]);
      else hub.reach(source, { why: 'away' });
      const closes = [];
      const conn = hub.connect({ actor: 'bo', send: (msg) => { if (msg.type === type) throw new Error('write failed'); },
        on_close: (code) => closes.push(code) });
      conn.receive({ type: 'sub', id: 1, kind: 'board', key: 'b', version: resumed });
      await hub.flush();
      assert.deepEqual([conn.closed, closes], [true, [1011]]);
    });
  }

  it('closes every tab at the stop deadline, though a close hook throws',async (t) => {
    t.mock.method(console, 'error', () => {});
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const { hub } = setup({ docs: [board('b', {})], actions: { board: { hold: () => new Promise(() => {}) } } });
    const conns = ['bo', 'cy'].map((actor) => hub.connect({ actor, on_close: () => { throw new Error('close failed'); } }));
    for (const conn of conns) conn.receive({ type: 'method', id: 1, name: 'hold', kind: 'board', key: 'b', params: {}, version: null });
    hub.flush();
    const stopped = hub.stop({ timeout: 10 });
    t.mock.timers.tick(10);
    assert.deepEqual(conns.map((conn) => conn.closed), [true, true]);
    assert.deepEqual((await stopped).forced.map((f) => f.actor), ['bo', 'cy']);
  });

  it('answers a request with an invalid ordering key and serves the next request', async () => {
    const { hub, conn } = setup({ docs: [board('b', {})] });
    conn.receive({ type: 'unsub', id: 1, kind: 'board' });
    conn.receive({ type: 'unsub', id: 2, kind: 'board', key: 'b' });
    await hub.flush();
    assert.deepEqual(conn.take(), [
      { type: 'result', id: 1, error: { class: 'internal', why: 'a board doc needs a key' } },
      { type: 'ready', id: 2 },
    ]);
    assert.equal(conn.jobs.size, 0);
  });

  it('refuses a sub with no key and serves the next request', async (t) => {
    t.mock.method(console, 'error', () => {});
    const { hub, conn } = setup({ docs: [board('b', {})] });
    conn.receive({ type: 'sub', id: 1, kind: 'board' });
    conn.receive({ type: 'unsub', id: 2, kind: 'board', key: 'b' });
    await hub.flush();
    assert.deepEqual(conn.take(), [
      { type: 'nosub', id: 1, error: { class: 'internal', why: 'a board doc needs a key' } },
      { type: 'ready', id: 2 },
    ]);
    assert.deepEqual([conn.closed, conn.jobs.size], [false, 0]);
  });

  it('logs and drops a viewed with no key, and serves the next request', async (t) => {
    const logged = t.mock.method(console, 'error', () => {});
    const { hub, conn } = setup({ docs: [board('b', {})] });
    conn.receive({ type: 'viewed', kind: 'board' });
    conn.receive({ type: 'unsub', id: 1, kind: 'board', key: 'b' });
    await hub.flush();
    assert.deepEqual(conn.take(), [{ type: 'ready', id: 1 }]);
    assert.deepEqual([conn.closed, logged.mock.callCount()], [false, 1]);
  });

  it('does not abandon a method whose result the transport closes on', async () => {
    const { hub } = setup({ docs: [board('b', { n: 0 })] });
    const got = [];
    const conn = hub.connect({ actor: 'bo', send: (msg) => {
      got.push(msg.type);
      if (msg.type === 'result') hub.close(conn);
    } });
    conn.receive({ ...method('set', 'b', { n: 1 }), id: 1 });
    await hub.flush();
    assert.deepEqual([conn.closed, conn.abandoned, conn.jobs.size, got.at(-1)], [true, [], 0, 'result']);
  });

  for (const type of ['ack', 'result']) {
    it(`abandons a method whose ${type} the transport cannot write`, async (t) => {
      t.mock.method(console, 'error', () => {});
      const { hub, source } = setup({ docs: [board('b', { n: 0 })] });
      const conn = hub.connect({ actor: 'bo', send: (msg) => {
        if (msg.type === type) throw new Error('write failed');
      } });
      conn.receive({ ...method('set', 'b', { n: 1 }), id: 1 });
      await hub.flush();
      assert.deepEqual([conn.closed, conn.abandoned, conn.jobs.size], [true, [1], 0]);
      assert.equal(source.docs.get('board/b').data.n, type === 'ack' ? 0 : 1);
    });
  }

  it('keeps an outstanding standing load when a late sub is refused', async () => {
    const action = Promise.withResolvers();
    const load = Promise.withResolvers();
    const { hub, conn, ask } = setup({ docs: [board('b', {})], actions: { board: { hold: () => action.promise } } });
    await ask({ type: 'sub', kind: 'item', key: '1' });
    hub.add(new Source({ owner: 'items', ver_base: 'I', kinds: ['item'], load: () => load.promise }));
    conn.receive({ ...method('hold', 'b'), id: 2 });
    const idle = hub.flush();
    hub.offline(conn);
    conn.receive({ type: 'sub', id: 3, kind: 'item', key: '1' });
    hub.flush();
    assert.equal(conn.take().at(-1).error.class, 'transient');
    load.reject(new Refusal('denied', 'not yours'));
    await tick();
    assert.deepEqual(hub.demand('item', '1'), []);
    assert.equal(conn.closed, false, 'the held action keeps the connection open');
    action.resolve();
    await idle;
  });

  it('leave a reading source open and answering when told to take it offline', async () => {
    const { hub } = setup({ docs: [board('b', {})] });
    let closes = 0;
    const reader = hub.connect({ actor: 'hub', reader: new Source({ owner: 'r2', ver_base: 'B' }), on_close: () => { closes += 1; } });
    hub.offline(reader);
    await hub.flush();
    assert.deepEqual([reader.take(), reader.closed, closes], [[], false, 0]);
    reader.receive({ type: 'sub', id: 1, kind: 'board', key: 'b' });
    await hub.flush();
    assert.deepEqual(reader.take().map((m) => m.type), ['tx', 'ready']);
  });

  // `second` is given 10 ms after `first`, and the hub closes `at` ms after `first`.
  for (const { title, first, second, at } of [
    { title: 'keep the deadline of a first stop that ends before a later one', first: 20, second: 15, at: 20 },
    { title: 'bring the deadline forward to a later stop that ends sooner', first: 5000, second: 20, at: 30 },
  ]) {
    it(title, async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
      const { hub } = setup({ docs: [board('b', {})], actions: { board: { hold: () => new Promise(() => {}) } } });
      const closes = [];
      const conn = hub.connect({ actor: 'bo', on_close: (code, why) => closes.push([code, why]) });
      conn.receive({ type: 'method', id: 1, name: 'hold', kind: 'board', key: 'b', params: {}, version: null });
      hub.flush();
      const stopped = hub.stop({ timeout: first });
      t.mock.timers.tick(10);
      assert.equal(hub.stop({ timeout: second }), stopped, 'the same promise');
      t.mock.timers.tick(at - 10 - 1);
      assert.deepEqual(closes, [], 'open until the deadline');
      t.mock.timers.tick(1);
      assert.deepEqual(closes, [[1001, 'stop deadline']]);
      assert.deepEqual(await stopped, { forced: [{ actor: 'bo', jobs: [1] }] });
      t.mock.timers.tick(5000);
      assert.equal(closes.length, 1, 'closed once');
    });
  }

  it('drop what a closed connection sent and the hub had not processed', async () => {
    const { source, hub, conn } = setup({ docs: [board('b', {})] });
    conn.receive({ type: 'method', id: 1, name: 'set', kind: 'board', key: 'b', params: { n: 1 }, version: null });
    conn.close();
    await hub.flush();
    assert.equal(source.ver_g, 1);
  });

  it('welcome a connection with the build it is given, and with the hub\'s own when given none', () => {
    const hub = new Hub({ ver_base: 'H', build: 'b1', sources: [] });
    const welcomed = (opts) => { const got = []; hub.connect({ actor: 'ann', send: (m) => got.push(m), ...opts }); return got[0].build; };
    assert.deepEqual([welcomed({ build: 'b2' }), welcomed({}), welcomed({ build: null }), hub.build], ['b2', 'b1', 'b1', 'b1']);
  });

  it('process what arrives on its own in auto mode', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [board('b', {})] });
    const hub = new Hub({ ver_base: 'H', sources: [source], auto: true });
    const got = [];
    const conn = hub.connect({ actor: 'ann', send: (m) => got.push(m) });
    conn.receive({ type: 'sub', id: 1, kind: 'board', key: 'b' });
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(got.map((m) => m.type), ['welcome', 'tx', 'ready']);
  });

  it('process what arrives after a flush that had nothing to do', async () => {
    const { hub, ask } = setup({ docs: [board('b', {})] });
    await hub.flush();
    assert.deepEqual((await ask({ type: 'sub', kind: 'board', key: 'b' })).map((m) => m.type), ['tx', 'ready']);
  });

  it('answer in auto mode a request sent in reaction to an answer, and the ones after it', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [board('b', {}), board('c', {})] });
    const hub = new Hub({ ver_base: 'H', sources: [source], auto: true });
    const got = [];
    // The tab asks for a second doc as soon as the first is ready, while the hub is still in the flush that answered it.
    const conn = hub.connect({ actor: 'ann', send: (m) => {
      got.push(`${m.type}${m.id ?? ''}`);
      if (m.type === 'ready' && m.id === 1) conn.receive({ type: 'sub', id: 2, kind: 'board', key: 'c' });
    } });
    conn.receive({ type: 'sub', id: 1, kind: 'board', key: 'b' });
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(got, ['welcome', 'tx', 'ready1', 'tx', 'ready2']);
    conn.receive({ type: 'unsub', id: 3, kind: 'board', key: 'b' });
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual([got.at(-1), [...conn.jobs]], ['ready3', []]);
  });
});

// Wire rule 17. `answers` are a conversation's answers as `type id`, without acks and tx.
const answers = (msgs) => msgs.filter((m) => 'id' in m && m.type !== 'ack').map((m) => `${m.type} ${m.id}`);
const tick = () => new Promise((r) => setTimeout(r, 0));
const method = (name, key, params = {}, req = `t.${name}.${key}`) => ({ type: 'method', req, name, kind: 'board', key, params, version: null });

describe('requests are served as they arrive', () => {
  // `slow` waits for `held`; a `sub` of board `b` waits for what `loading.wait` holds, when it holds a promise.
  function slow_world() {
    const held = Promise.withResolvers();
    const loading = { wait: null };
    const actions = { board: {
      async slow(_, tx) { await held.promise; tx.set(this, { slow: true }); return 'slow'; },
      inc(_, tx) { tx.set(this, { n: this.data.n + 1 }); return this.data.n + 1; },
    } };
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, authorize: { board: open }, docs: [board('b', { n: 0 }), board('c', { n: 0 })], actions,
      load: ({ key }) => (key === 'b' ? loading.wait : undefined) });
    return { held, loading, source, t: talk([source]) };
  }

  it('answer the requests sent behind a slow action while it runs, and the action when it ends', async () => {
    const { held, t } = slow_world();
    await t.ask({ type: 'sub', kind: 'board', key: 'b' });
    const slow = t.send(method('slow', 'b'));
    t.send({ type: 'sub', kind: 'board', key: 'c' });
    t.send({ type: 'flux', kind: 'board', key: 'b', field: 'n', value: 5 });
    t.send(method('set', 'c', { n: 1 }));
    let idle = false;
    t.hub.flush().then(() => { idle = true; });
    await tick();
    assert.deepEqual(answers(t.heard()), ['ready 3', 'result 4', 'result 5'], 'a sub, a flux and another action, all sent behind it');
    assert.deepEqual([[...t.conn.jobs], idle], [[slow], false], 'only the slow action is open, and the hub is not idle');
    held.resolve();
    await t.hub.flush();
    const end = t.heard();
    assert.deepEqual(end.map((m) => m.type), ['tx', 'result'], 'its tx before its result (rule 10)');
    assert.deepEqual([end[0].changes[0].data, end[1].id, idle], [{ n: 0, slow: true }, slow, true]);
    assert.equal(t.replayed().violation, null);
  });

  it('answer a sub of another doc, and run an action on the same doc, while a sub its source loads is open', async () => {
    const { loading, source, t } = slow_world();
    const loaded = Promise.withResolvers();
    loading.wait = loaded.promise;
    const sub = t.send({ type: 'sub', kind: 'board', key: 'b' });
    t.send({ type: 'sub', kind: 'board', key: 'c' });
    t.send(method('set', 'b', { n: 7 }));
    t.hub.flush();
    await tick();
    const first = t.heard();
    assert.deepEqual(answers(first), ['ready 2', 'result 3']);
    assert.deepEqual(first.filter((m) => m.type === 'tx').map((m) => m.changes[0].key), ['c'], 'nothing of the doc still loading, though the action changed it');
    assert.deepEqual([[...t.conn.jobs], subscribed_of(t.conn, ['board/b', 'board/c']), source.docs.get('board/b').data], [[sub], ['board/c'], { n: 7 }]);
    loaded.resolve();
    await t.hub.flush();
    assert.deepEqual(t.heard(), [
      { type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 2, changes: [whole({ kind: 'board', key: 'b', data: { n: 7 } })] },
      { type: 'ready', id: sub, version: { ver_base: 'A', ver_g: 2 } },
    ], 'the doc as it is when the load ends');
    assert.equal(t.replayed().violation, null);
  });

  it('send the doc whole to a resume its source loads after a lost patch, though a later patch went out', async () => {
    const { loading, source, t } = slow_world();
    await t.ask({ type: 'sub', kind: 'board', key: 'b' });
    t.conn.fault('drop');
    source.commit([{ kind: 'board', key: 'b', patch: { n: 1 } }]);
    source.commit([{ kind: 'board', key: 'b', patch: { m: 2 } }]);
    assert.deepEqual(t.heard().map((m) => m.changes[0].base), [2], 'the patch before it is lost');
    const loaded = Promise.withResolvers();
    loading.wait = loaded.promise;
    t.send({ type: 'sub', kind: 'board', key: 'b', version: { ver_base: 'A', ver_g: 1 } });
    const idle = t.hub.flush();
    loaded.resolve();
    await idle;
    assert.deepEqual(t.heard().map((m) => m.changes?.[0].data ?? m.version), [{ n: 1, m: 2 }, { ver_base: 'A', ver_g: 3 }]);
    assert.equal(t.replayed().violation, null);
  });

  it('send a list and its fields with new data while a resume of it loads, as the tab may have lost them', async () => {
    const list = ref('list', 'all');
    const [one, two] = [ref('job', 'one'), ref('job', 'two')];
    const loading = { wait: undefined };
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [{ ...list, data: {}, members: [one] }, job('one', {}), job('two', {})],
      load: ({ kind }) => (kind === 'list' ? loading.wait : undefined) });
    const t = talk([source]);
    await t.ask({ type: 'sub', ...list });
    t.conn.fault('drop');
    source.commit([{ ...list, members: [one, two], lock: { why: 'busy' } }]);
    source.commit([{ ...list, patch: { n: 1 } }]);
    const loaded = Promise.withResolvers();
    loading.wait = loaded.promise;
    t.send({ type: 'sub', ...list, version: { ver_base: 'A', ver_g: 1 } });
    const idle = t.hub.flush();
    t.heard();
    source.commit([{ ...list, data: { n: 2 } }]);
    loaded.resolve();
    await idle;
    const [tx, ready, ...rest] = t.heard();
    assert.deepEqual([tx.changes, ready.version, rest],
      [[whole({ ...list, data: { n: 2 }, members: [one, two], lock: { why: 'busy' } })], { ver_base: 'A', ver_g: 4 }, []]);
    const { violation, docs } = t.replayed();
    assert.deepEqual([violation, docs['list/all'].members, docs['list/all'].lock], [null, [one, two], { why: 'busy' }]);
    source.commit([{ ...list, data: { n: 3 } }]);
    assert.deepEqual(t.heard().flatMap((m) => m.changes), [{ ...list, data: { n: 3 } }], 'the data alone once no sub is open');
  });

  it('answer a second sub its source loads by a tx of the doc whole since that sub, and by no other', async () => {
    const { loading, source, t } = slow_world();
    const sub = { type: 'sub', kind: 'board', key: 'b' };
    // The answers to a second sub, with `changes` committed one by one while it loads.
    const again = async (...changes) => {
      const loaded = Promise.withResolvers();
      loading.wait = loaded.promise;
      t.send(sub);
      const idle = t.hub.flush();
      for (const c of changes) source.commit([{ kind: 'board', key: 'b', ...c }]);
      loaded.resolve();
      await idle;
      return t.heard().map((m) => (m.type === 'tx' ? `${'data' in m.changes[0] ? 'data' : 'patch'} ${m.ver_g}` : `ready ${m.version.ver_g}`));
    };
    await t.ask(sub);
    assert.deepEqual(await again(), ['data 1', 'ready 1'], 'the doc sent before the sub does not answer it');
    assert.deepEqual(await again({ patch: { n: 1 } }), ['patch 2', 'data 2', 'ready 2'], 'nor does a patch');
    assert.deepEqual(await again({ data: { n: 2 } }), ['data 3', 'ready 3'], 'the doc whole does');
    assert.deepEqual(await again({ data: { n: 3 } }, { patch: { n: 4 } }), ['data 4', 'patch 5', 'data 5', 'ready 5'], 'at its present version');
    assert.equal(t.replayed().violation, null);
    // The id of that last sub, answered, used again while nothing is committed.
    t.conn.receive({ id: 5, ...sub });
    await t.hub.flush();
    assert.deepEqual(t.conn.take().map((m) => m.type), ['tx', 'ready'], 'nothing is kept of an answered sub');
  });

  it('serve an unsub behind a slow sub of its doc after it, and a sub behind that unsub last', async () => {
    const { loading, source, t } = slow_world();
    let loaded = Promise.withResolvers();
    loading.wait = loaded.promise;
    t.send({ type: 'sub', kind: 'board', key: 'b' });
    t.send({ type: 'unsub', kind: 'board', key: 'b' });
    t.send({ type: 'unsub', kind: 'board', key: 'c' });
    t.hub.flush();
    await tick();
    assert.deepEqual([answers(t.heard()), [...t.conn.jobs]], [['ready 3'], [1, 2]], 'the unsub of another doc is answered; the one behind the sub waits');
    loaded.resolve();
    await t.hub.flush();
    assert.deepEqual([answers(t.heard()), subscribed_of(t.conn, ['board/b'])], [['ready 1', 'ready 2'], []], 'in the order sent: the connection ends unsubscribed');
    source.commit([{ kind: 'board', key: 'b', patch: { n: 1 } }]);
    assert.deepEqual(t.heard(), [], 'and is sent nothing more of the doc');

    loaded = Promise.withResolvers();
    loading.wait = loaded.promise;
    t.send({ type: 'sub', kind: 'board', key: 'b' });
    t.send({ type: 'unsub', kind: 'board', key: 'b' });
    t.send({ type: 'sub', kind: 'board', key: 'b' });
    t.hub.flush();
    await tick();
    assert.deepEqual(t.heard(), []);
    loaded.resolve();
    await t.hub.flush();
    assert.deepEqual([answers(t.heard()), subscribed_of(t.conn, ['board/b'])], [['ready 4', 'ready 5', 'ready 6'], ['board/b']],
      'sub, unsub, sub: the connection ends subscribed');
    loading.wait = null;
    t.send({ type: 'sub', kind: 'board', key: 'b' });
    t.hub.flush();
    assert.deepEqual(answers(t.heard()), ['ready 7'], 'no turn is left over: a next sub is served within the flush call');
    const seen = t.replayed();
    assert.deepEqual([seen.violation, seen.open, seen.docs['board/b'].data], [null, [], { n: 1 }]);
  });

  it('start in auto mode a request that arrives while a slow one is being served', async () => {
    const held = Promise.withResolvers();
    const actions = { board: { async slow() { await held.promise; return 'slow'; } } };
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, authorize: { board: open }, docs: [board('b', {}), board('c', {})], actions });
    const hub = new Hub({ ver_base: 'H', sources: [source], auto: true });
    const got = [];
    const conn = hub.connect({ actor: 'ann', send: (m) => got.push(m) });
    conn.receive({ id: 1, ...method('slow', 'b') });
    await tick();
    conn.receive({ type: 'sub', id: 2, kind: 'board', key: 'c' });
    await tick();
    await tick();
    assert.deepEqual([answers(got), [...conn.jobs]], [['ready 2'], [1]], 'answered while the action runs');
    held.resolve();
    await hub.flush();
    assert.deepEqual([answers(got), [...conn.jobs]], [['ready 2', 'result 1'], []]);
  });

  it('run the actions that do not wait in the order they came, each on what the one before committed', async () => {
    const { source, t } = slow_world();
    t.send(method('inc', 'b', {}, 't.1'));
    t.send(method('inc', 'b', {}, 't.2'));
    await t.hub.flush();
    assert.deepEqual(t.heard().filter((m) => m.type === 'result').map((m) => [m.id, m.result, m.versions[0].ver_g]), [[1, 1, 2], [2, 2, 3]]);
    assert.equal(source.docs.get('board/b').data.n, 2, 'two increments started in one pass make two');
  });

  it('refuse a sub whose load fails with the refusal\'s class, and keep nothing of it', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [board('b', {}), board('c', {})],
      load: ({ key }) => (key === 'b' ? Promise.reject(new Refusal('denied', 'not yours')) : Promise.reject(new Error('disk'))) });
    const t = talk([source]);
    assert.deepEqual(await t.ask({ type: 'sub', kind: 'board', key: 'b' }), [{ type: 'nosub', id: 1, error: { class: 'denied', why: 'not yours' } }]);
    assert.deepEqual(await t.ask({ type: 'sub', kind: 'board', key: 'c' }), [{ type: 'nosub', id: 2, error: { class: 'internal', why: 'disk' } }]);
    assert.deepEqual([t.hub.demand('board', 'b'), t.hub.demand('board', 'c'), [...t.conn.jobs]], [[], [], []]);
    source.commit([{ kind: 'board', key: 'b', data: { n: 1 } }]);
    assert.deepEqual(t.heard(), [], 'a refused sub is not kept: nothing is pushed for it');
    assert.equal(t.replayed().violation, null);
  });

  it('keep a sub whose load finds no doc, and push the doc when its source makes it', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['board'],
      load: ({ key }) => (source.docs.has(`board/${key}`) ? undefined : Promise.reject(new Refusal('not_found', `no board ${key}`))) });
    const t = talk([source]);
    assert.deepEqual(await t.ask({ type: 'sub', kind: 'board', key: 'b' }), [{ type: 'nosub', id: 1, error: { class: 'not_found', why: 'no board b' } }]);
    assert.equal(t.hub.demand('board', 'b').length, 1, 'the request stands');
    source.commit([{ kind: 'board', key: 'b', data: { n: 1 } }]);
    assert.deepEqual(t.heard().map((m) => [m.type, m.changes[0].key, m.changes[0].data]), [['tx', 'b', { n: 1 }]]);
    await t.ask({ type: 'unsub', kind: 'board', key: 'b' });
    assert.equal(t.hub.demand('board', 'b').length, 0, 'until its unsub');
    source.commit([{ kind: 'board', key: 'b', data: { n: 2 } }]);
    assert.deepEqual(t.heard(), []);
    assert.equal(t.replayed().violation, null);
  });

  it('push a doc its source makes to a tab that unsubscribed it and asked again, though each load found none', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['board'],
      load: ({ key }) => Promise.reject(new Refusal('not_found', `no board ${key}`)) });
    const t = talk([source]);
    await t.ask({ type: 'sub', kind: 'board', key: 'b' });
    await t.ask({ type: 'unsub', kind: 'board', key: 'b' });
    assert.deepEqual(await t.ask({ type: 'sub', kind: 'board', key: 'b' }), [{ type: 'nosub', id: 3, error: { class: 'not_found', why: 'no board b' } }]);
    source.commit([{ kind: 'board', key: 'b', data: { n: 1 } }]);
    assert.deepEqual(t.heard().flatMap((m) => m.changes).map((c) => [c.key, c.data]), [['b', { n: 1 }]]);
    assert.equal(t.replayed().violation, null);
  });

  it('keep the push_members of a sub whose load finds no doc, and undo it when the load fails otherwise', async () => {
    let error = new Refusal('not_found', 'no list all');
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['list'], docs: [job('one', {})], load: () => (error ? Promise.reject(error) : undefined) });
    const t = talk([source]);
    const list = ref('list', 'all');
    await t.ask({ type: 'sub', ...list, push_members: false });
    source.commit([{ ...list, data: {}, members: [ref('job', 'one')] }]);
    assert.deepEqual(t.heard().flatMap((m) => m.changes).map((c) => c.key), ['all'], 'the member is left to the tab');
    assert.equal(t.replayed().violation, null);

    const denied = talk([source]);
    error = new Refusal('denied', 'no');
    await denied.ask({ type: 'sub', ...list, push_members: false });
    error = null;
    const top = ref('list', 'top');
    source.commit([{ ...top, data: {}, members: [list] }]);
    const pushed = (await denied.ask({ type: 'sub', ...top })).flatMap((m) => m.changes ?? []).map((c) => c.key);
    assert.deepEqual(pushed.sort(), ['all', 'one', 'top'], 'the list it was denied comes with its members when another list names it');
  });

  it('drop the request a not_found left standing, and its push_members, when a later sub of the doc is refused otherwise', async () => {
    let error = new Refusal('not_found', 'no list all');
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['list'], docs: [job('one', {})],
      load: ({ key }) => (key === 'all' ? Promise.reject(error) : undefined) });
    const t = talk([source]);
    const list = ref('list', 'all');
    await t.ask({ type: 'sub', ...list, push_members: false });
    assert.equal(t.hub.demand('list', 'all').length, 1);
    error = new Refusal('denied', 'not yours');
    assert.deepEqual(await t.ask({ type: 'sub', ...list, push_members: false }), [{ type: 'nosub', id: 2, error: { class: 'denied', why: 'not yours' } }]);
    assert.deepEqual(t.hub.demand('list', 'all'), []);
    source.commit([{ ...list, data: {}, members: [ref('job', 'one')] }]);
    assert.deepEqual(t.heard(), [], 'nothing is pushed to the connection it was denied');
    const top = ref('list', 'top');
    source.commit([{ ...top, data: {}, members: [list] }]);
    const pushed = (await t.ask({ type: 'sub', ...top })).flatMap((m) => m.changes ?? []).map((c) => c.key);
    assert.deepEqual(pushed.sort(), ['all', 'one', 'top'], 'the dropped request\'s push_members went with it');
    assert.equal(t.replayed().violation, null);
  });

  it('keep a sub whose load throws not_found, and drop it when a later load throws denied', async () => {
    let error = new Refusal('not_found', 'no board b');
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['board'], load: () => { throw error; } });
    const t = talk([source]);
    assert.deepEqual(await t.ask({ type: 'sub', kind: 'board', key: 'b' }), [{ type: 'nosub', id: 1, error: { class: 'not_found', why: 'no board b' } }]);
    assert.equal(t.hub.demand('board', 'b').length, 1);
    source.commit([{ kind: 'board', key: 'b', data: { n: 1 } }]);
    assert.deepEqual(t.heard().map((m) => [m.type, m.changes[0].key, m.changes[0].data]), [['tx', 'b', { n: 1 }]]);
    await t.ask({ type: 'unsub', kind: 'board', key: 'b' });
    source.commit([{ kind: 'board', key: 'b', gone: true }]);
    await t.ask({ type: 'sub', kind: 'board', key: 'b' });
    error = new Refusal('denied', 'not yours');
    assert.deepEqual(await t.ask({ type: 'sub', kind: 'board', key: 'b' }), [{ type: 'nosub', id: 4, error: { class: 'denied', why: 'not yours' } }]);
    assert.deepEqual(t.hub.demand('board', 'b'), []);
    source.commit([{ kind: 'board', key: 'b', data: { n: 2 } }]);
    assert.deepEqual(t.heard(), [], 'nothing is pushed to the connection it was denied');
    assert.equal(t.replayed().violation, null);
  });

  it('keep a released doc released when a later sub of it is denied', async () => {
    let error = null;
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['board', 'list'], docs: [board('b', {})],
      load: ({ key }) => (key === 'b' && error ? Promise.reject(error) : undefined) });
    const t = talk([source]);
    await t.ask({ type: 'sub', kind: 'board', key: 'b' });
    await t.ask({ type: 'unsub', kind: 'board', key: 'b' });
    error = new Refusal('denied', 'not yours');
    assert.equal((await t.ask({ type: 'sub', kind: 'board', key: 'b' }))[0].error.class, 'denied');
    const top = ref('list', 'top');
    source.commit([{ ...top, data: {}, members: [ref('board', 'b')] }]);
    const pushed = (await t.ask({ type: 'sub', ...top })).flatMap((m) => m.changes ?? []).map((c) => c.key);
    assert.deepEqual(pushed, ['top']);
    assert.equal(t.replayed().violation, null);
  });

  it('ask for the members again when a later sub of a list without a doc leaves push_members out', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['list'], docs: [job('one', {})],
      load: () => Promise.reject(new Refusal('not_found', 'no list all')) });
    const t = talk([source]);
    const list = ref('list', 'all');
    await t.ask({ type: 'sub', ...list, push_members: false });
    await t.ask({ type: 'sub', ...list });
    source.commit([{ ...list, data: {}, members: [ref('job', 'one')] }]);
    assert.deepEqual(t.heard().flatMap((m) => m.changes).map((c) => c.key).sort(), ['all', 'one']);
    assert.equal(t.replayed().violation, null);
  });

  it('answer a sub with the doc its source made while the load was open, though that load finds none', async () => {
    const gate = Promise.withResolvers();
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['board'], load: () => gate.promise });
    const t = talk([source]);
    const id = t.send({ type: 'sub', kind: 'board', key: 'b' });
    const idle = t.hub.flush();
    source.commit([board('b', { n: 1 })]);
    assert.deepEqual(t.heard(), [], 'nothing of the doc while the sub loads');
    gate.reject(new Refusal('not_found', 'no board b'));
    await idle;
    assert.deepEqual(t.heard(), [
      { type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 2, changes: [whole(board('b', { n: 1 }))] },
      { type: 'ready', id, version: { ver_base: 'A', ver_g: 2 } },
    ]);
    assert.equal(t.replayed().violation, null);
  });

  it('answer a resume whose load finds no doc gone, then ready, and push the doc when its source makes it again', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 3, docs: [board('b', { n: 1 })], kinds: ['board'],
      load: ({ key }) => (source.docs.has(`board/${key}`) ? undefined : Promise.reject(new Refusal('not_found', `no board ${key}`))) });
    source.commit([{ kind: 'board', key: 'b', gone: true }]);
    const t = talk([source]);
    assert.deepEqual(await t.ask({ type: 'sub', kind: 'board', key: 'b', version: { ver_base: 'A', ver_g: 3 } }), [
      { type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 4, changes: [{ kind: 'board', key: 'b', gone: true }] },
      { type: 'ready', id: 1 },
    ]);
    source.commit([board('b', { n: 2 })]);
    assert.deepEqual(t.heard().flatMap((m) => m.changes).map((c) => [c.key, c.data]), [['b', { n: 2 }]], 'the request stands');
    assert.equal(t.replayed().violation, null);
  });

  it('push no member of a list pushed while its first sub with push_members false loads, until that is refused', async () => {
    const [top, list] = [ref('list', 'top'), ref('list', 'all')];
    const gate = Promise.withResolvers();
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['list'],
      docs: [{ ...top, data: {}, members: [] }, { ...list, data: {}, members: [ref('job', 'one')] }, job('one', {})],
      load: ({ key }) => (key === 'all' ? gate.promise : undefined) });
    const t = talk([source]);
    await t.ask({ type: 'sub', ...top });
    t.send({ type: 'sub', ...list, push_members: false });
    const idle = t.hub.flush();
    source.commit([{ ...top, members: [list] }]);
    assert.deepEqual(t.heard().flatMap((m) => m.changes).map((c) => c.key), ['top', 'all']);
    gate.reject(new Refusal('denied', 'no'));
    await idle;
    assert.deepEqual(t.heard().flatMap((m) => m.changes ?? []).map((c) => c.key), ['one']);
    assert.equal(t.replayed().violation, null);
  });

  for (const refused of ['denied', 'transient']) {
    it(`push the members a list came to name while its switch to push_members false loaded, when that is refused ${refused}`, async () => {
      const list = ref('list', 'all');
      const [one, two, three] = ['one', 'two', 'three'].map((key) => ref('job', key));
      const loading = { wait: undefined };
      const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [{ ...list, data: {}, members: [one, two] }, job('one', {}), job('two', {})],
        load: ({ kind }) => (kind === 'list' ? loading.wait : undefined) });
      const t = talk([source]);
      await t.ask({ type: 'sub', ...list });
      await t.ask({ type: 'unsub', ...two });
      const gate = Promise.withResolvers();
      loading.wait = gate.promise;
      const id = t.send({ type: 'sub', ...list, push_members: false });
      const idle = t.hub.flush();
      source.commit([job('three', { n: 3 }), { ...list, members: [one, two, three] }]);
      assert.deepEqual(t.heard().flatMap((m) => m.changes).map((c) => c.key), ['all'], 'the member is left out while the switch is open');
      gate.reject(new Refusal(refused, 'no'));
      await idle;
      assert.deepEqual(t.heard(), [
        { type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 2, changes: [whole({ ...job('three', { n: 3 }), pushed: true })] },
        { type: 'nosub', id, error: { class: refused, why: 'no' } },
      ], 'the new member alone: one is subscribed, and two was unsubscribed');
      assert.equal(t.replayed().violation, null);
    });
  }

  it('say the owner is unreachable before the gone tx that answers a resume', async () => {
    const { source, hub, ask } = setup({ kinds: ['board'] });
    hub.reach(source, { why: 'source unreachable' });
    const out = await ask({ type: 'sub', kind: 'board', key: 'b', version: { ver_base: 'A', ver_g: 1 } });
    assert.deepEqual(out.map((m) => m.type), ['upstream', 'tx', 'ready']);
  });

  it('keep a draining connection open until a sub its source loads is answered, and refuse in its turn a late request behind it', async () => {
    const { loading, t } = slow_world();
    const loaded = Promise.withResolvers();
    loading.wait = loaded.promise;
    t.send({ type: 'sub', kind: 'board', key: 'b' });
    t.hub.flush();
    t.hub.stop();
    // In transit when the hub said offline: recorded ahead of `offline`, as the tab sent it.
    t.send({ type: 'sub', kind: 'board', key: 'b' });
    t.send({ type: 'sub', kind: 'board', key: 'c' });
    t.hub.flush();
    await tick();
    assert.deepEqual([answers(t.heard()), t.conn.closed, [...t.conn.jobs]], [['nosub 3'], false, [1, 2]],
      'the late sub of another doc is refused at once; the one behind the loading sub waits its turn');
    loaded.resolve();
    await t.hub.flush();
    assert.deepEqual([answers(t.heard()), t.conn.closed], [['ready 1', 'nosub 2'], true]);
    assert.equal(t.replayed().violation, null);
  });

  it('serve an unsub that arrives after offline on a draining connection', async () => {
    const { loading, source, t } = slow_world();
    await t.ask({ type: 'sub', kind: 'board', key: 'c' });
    const loaded = Promise.withResolvers();
    loading.wait = loaded.promise;
    t.send({ type: 'sub', kind: 'board', key: 'b' });
    t.hub.flush();
    t.hub.stop();
    t.send({ type: 'unsub', kind: 'board', key: 'c' });
    t.hub.flush();
    assert.deepEqual(t.heard(), [{ type: 'offline' }, { type: 'ready', id: 3 }]);
    assert.deepEqual(t.hub.demand('board', 'c'), []);
    source.commit([{ kind: 'board', key: 'c', patch: { n: 1 } }]);
    assert.deepEqual(t.heard(), [], 'the doc is no longer subscribed');
    loaded.resolve();
    await t.hub.flush();
    assert.deepEqual([answers(t.heard()), t.conn.closed], [['ready 2'], true]);
    assert.equal(t.replayed().violation, null);
  });
});

// Wire rule 18. Times are shortened: `working_ms` is 10 here and 20 s in a hub that is not told.
describe('a request that takes time says it is working', () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // An action `slow` that waits for `held`, and a `sub` of board `b` that waits for `loaded`.
  function world() {
    const held = Promise.withResolvers();
    const loaded = Promise.withResolvers();
    const actions = { board: { async slow(_, tx) { await held.promise; tx.set(this, { slow: true }); return 'slow'; } } };
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, authorize: { board: open }, docs: [board('b', { n: 0 }), board('c', { n: 0 })], actions,
      load: ({ key }) => (key === 'b' ? loaded.promise : undefined) });
    const t = talk([source], { working_ms: 10 });
    const got = [];
    const hear = () => { got.push(...t.heard()); return got; };
    const said = (id) => hear().filter((m) => m.type === 'working' && m.id === id).length;
    const until = async (pred, what) => {
      for (let i = 0; !pred(); i++) { if (i > 400) throw new Error(`timed out waiting for ${what}`); await sleep(5); }
    };
    return { held, loaded, t, got, hear, said, until };
  }

  it('say working for a sub its source loads and for a running action after its ack, again and again until each is answered, and never for a request answered sooner', async () => {
    const { held, loaded, t, got, hear, said, until } = world();
    const sub = t.send({ type: 'sub', kind: 'board', key: 'b' });
    const quick = t.send({ type: 'sub', kind: 'board', key: 'c' });
    const act = t.send(method('slow', 'c'));
    t.hub.flush();
    await until(() => said(sub) >= 3 && said(act) >= 3, 'three signs of life for each');
    assert.deepEqual([...new Set(got.filter((m) => m.type === 'working').map((m) => m.id))].sort(), [sub, act], 'only the two still open');
    assert.deepEqual(got.filter((m) => m.id === quick).map((m) => m.type), ['ready'], 'the sub answered at once said nothing');
    assert.ok(got.findIndex((m) => m.type === 'ack' && m.id === act) < got.findIndex((m) => m.type === 'working' && m.id === act), 'the ack first');
    assert.deepEqual([...t.conn.jobs], [sub, act], 'still open, neither answered by a working');
    loaded.resolve();
    held.resolve();
    await t.hub.flush();
    const answered = hear().length;
    assert.deepEqual([answers(got).slice(-2).sort(), [...t.conn.jobs]], [[`ready ${sub}`, `result ${act}`], []]);
    await sleep(40);
    assert.equal(hear().length, answered, 'nothing more once each is answered');
    const seen = t.replayed();
    assert.deepEqual([seen.violation, seen.open], [null, []], 'the replayer accepts every working the hub said');
  });

  it('say working for an unsub that waits behind a slow sub of its doc, and stop when the connection closes', async () => {
    const { t, got, hear, said, until } = world();
    const sub = t.send({ type: 'sub', kind: 'board', key: 'b' });
    const unsub = t.send({ type: 'unsub', kind: 'board', key: 'b' });
    t.hub.flush();
    await until(() => said(sub) >= 1 && said(unsub) >= 1, 'a sign of life for each');
    assert.equal(t.replayed().violation, null);
    t.conn.close();
    assert.deepEqual([[...t.conn.jobs], t.conn.abandoned], [[], [sub, unsub]]);
    const closed = hear().length;
    await sleep(40);
    assert.equal(got.length + t.conn.out.length, closed, 'a closed connection is sent nothing');
  });

  it('say no working to a reader whose source said offline', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const { held, loaded, t: tab, got, hear } = world();
    tab.send({ type: 'sub', kind: 'board', key: 'b' });
    tab.hub.flush();
    tab.conn.quiet = true;
    hear();
    const before = got.length;
    t.mock.timers.tick(40);
    assert.equal(hear().length, before);
    loaded.resolve();
    held.resolve();
    await tab.hub.flush();
  });

  it('abandons open requests and clears their timers when a working write fails', (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    t.mock.method(console, 'error', () => {});
    const hub = new Hub({ ver_base: 'H', working_ms: 10 });
    const closes = [];
    let writes = 0;
    const conn = hub.connect({ actor: 'bo', send: (msg) => {
      if (msg.type !== 'working') return;
      writes++;
      throw new Error('working write failed');
    }, on_close: (code) => closes.push(code) });
    conn.receive({ type: 'unsub', id: 1, kind: 'board', key: 'b' });
    conn.receive({ type: 'unsub', id: 2, kind: 'board', key: 'b' });
    t.mock.timers.tick(40);
    assert.deepEqual([conn.closed, conn.abandoned, conn.jobs.size, closes, writes], [true, [1, 2], 0, [1011], 1]);
  });

  it('wait 20 s before the first, unless told otherwise', () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', docs: [board('b', {})] });
    assert.deepEqual([WORKING_MS, new Hub({ ver_base: 'H', sources: [source] }).working_ms], [20_000, 20_000]);
  });
});

describe('the hub sends a stream by offset and in parts', () => {
  const LOG = { kind: 'log', key: 'l' };
  const line = (n) => `line ${String(n).padStart(4, '0')} ${'x'.repeat(40)}`;
  const lines = (from, to) => Array.from({ length: to - from }, (_, i) => line(from + i));
  const bytes = (msg) => Buffer.byteLength(JSON.stringify(msg));
  const appends = (msgs) => msgs.filter((m) => m.type === 'tx').map((m) => m.changes[0].append);
  // A source that measures offsets in bytes, as one that tails a file does: each item and its newline.
  function logs({ n = 100, part_bytes = 512, actions } = {}) {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, measure: (item) => Buffer.byteLength(item) + 1, authorize: { board: open, log: open }, actions,
      docs: [{ ...LOG, data: { name: 'build' }, stream: { id: 's1', items: lines(0, n) } }, board('b', { n: 0 })] });
    const hub = new Hub({ ver_base: 'H', sources: [source], part_bytes });
    const conn = hub.connect({ actor: 'ann' });
    conn.take();
    return { source, hub, conn };
  }

  const ask_log = async (hub, conn, msg) => {
    conn.receive({ type: 'sub', ...LOG, ...msg });
    await hub.flush();
    return conn.take();
  };

  it('never sends a reading source its own changes to a doc it asked of another owner', async () => {
    const { hub, source } = setup({ docs: [board('b', {})] });
    const other = hub.add(new Source({ owner: 'r2', ver_base: 'B' }));
    const reader = hub.connect({ actor: 'hub', reader: other });
    reader.receive({ type: 'sub', id: 1, kind: 'board', key: 'b' });
    reader.receive({ type: 'sub', id: 2, kind: 'board', key: 'missing' });
    await hub.flush();
    assert.deepEqual(reader.take().map((m) => m.type), ['tx', 'ready', 'nosub']);
    other.commit([board('b', {}), board('missing', {})]);
    hub.unread(other, { kind: 'board', key: 'b', not_live: { why: 'busy' } }, reader);
    source.commit([board('b', { n: 2 })]);
    await hub.flush();
    assert.deepEqual(reader.take().map((m) => m.owner), ['r1']);
  });

  it('refuses a reading source a doc with a stream, and sends it nothing of it later', async () => {
    const { source, hub } = logs();
    const reader = hub.connect({ actor: 'hub', reader: new Source({ owner: 'r2', ver_base: 'B' }) });
    for (const [id, version] of [[1, undefined], [2, { ver_base: 'A', ver_g: 1 }]]) {
      const out = await ask_log(hub, reader, { id, version });
      assert.deepEqual(out.map((m) => [m.type, m.error?.class]), [['nosub', 'denied']]);
    }
    source.commit([{ ...LOG, append: ['more'] }]);
    await hub.flush();
    assert.deepEqual(reader.take(), []);
  });

  it('sends a reading source `gone` for a doc that gains a stream, then no append, while a tab gets the stream', async () => {
    const { source, hub, conn } = logs();
    const reader = hub.connect({ actor: 'hub', reader: new Source({ owner: 'r2', ver_base: 'B' }) });
    const b = { kind: 'board', key: 'b' };
    await ask_log(hub, reader, { id: 1, ...b });
    await ask_log(hub, conn, { id: 1, ...b });
    source.commit([{ ...b, stream: { id: 's2', items: ['one'] } }]);
    await hub.flush();
    assert.deepEqual(reader.take().flatMap((m) => m.changes), [{ ...b, gone: true }]);
    assert.deepEqual(appends(conn.take())[0].items, ['one']);
    source.commit([{ ...b, append: ['two'] }]);
    await hub.flush();
    assert.deepEqual(reader.take(), []);
    assert.deepEqual(appends(conn.take())[0].items, ['two']);
  });

  it('sends a body larger than a part in parts no larger than one, each a tx, and answers ready after the last', async () => {
    const { hub, conn } = logs();
    conn.receive({ type: 'sub', id: 1, ...LOG });
    await hub.flush();
    const out = conn.take();
    const parts = appends(out.slice(0, -1));
    const body = lines(0, 100);
    assert.ok(bytes(body) > 10 * 512, 'the body is many times the part size');
    assert.ok(parts.length > 10);
    assert.deepEqual(out.at(-1), { type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 1 } });
    assert.deepEqual(out.slice(0, -1).map((m) => m.type), parts.map(() => 'tx'));
    assert.deepEqual(parts.flatMap((p) => p.items), body, 'every item once, in order');
    for (const m of out) assert.ok(bytes(m) <= 512 + 256, `a message of ${bytes(m)} bytes`);
    for (const p of parts) assert.ok(bytes(p.items) <= 512);
    assert.deepEqual(parts.map((p) => p.more === true), parts.map((_, i) => i < parts.length - 1), 'more on every part but the last');
    assert.deepEqual(parts.slice(1).map((p) => p.at), parts.slice(0, -1).map((p) => p.end), 'each part starts where the one before ended');
    assert.equal(parts.at(-1).end, body.length * (line(0).length + 1), 'offsets are bytes of the source, not items');
    assert.ok('data' in out[0].changes[0] && !('data' in out[1].changes[0]), 'the doc comes whole once, with the first part');
    assert.equal(replay({ steps: [{ event: 'connect' }, { from: 'server', msg: { type: 'welcome', ver_base: 'H', build: 'dev', actor: 'ann' } },
      { from: 'client', msg: { type: 'sub', id: 1, ...LOG } }, ...out.map((msg) => ({ from: 'server', msg }))] }).violation, null);
  });

  it('sends an item larger than a part alone in its part, and goes on to the next', async () => {
    const { hub, conn } = logs({ n: 3, part_bytes: 16 });
    conn.receive({ type: 'sub', id: 1, ...LOG });
    await hub.flush();
    const out = conn.take();
    assert.deepEqual(appends(out.slice(0, -1)).map((p) => p.items), lines(0, 3).map((item) => [item]));
    assert.deepEqual(out.at(-1), { type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 1 } });
  });

  it('answers a small request between the parts of a large stream', async () => {
    const { hub, conn } = logs();
    conn.receive({ type: 'sub', id: 1, ...LOG });
    conn.receive({ type: 'sub', id: 2, kind: 'board', key: 'b' });
    await hub.flush();
    const out = conn.take();
    const board_ready = out.findIndex((m) => m.type === 'ready' && m.id === 2);
    const parts_after = out.slice(board_ready).filter((m) => m.type === 'tx').length;
    assert.ok(board_ready > 0 && parts_after > 5, `the board was answered with ${parts_after} parts of the log still to come`);
    assert.equal(out.at(-1).id, 1, 'the log is answered last');
  });

  it('waits for separate drains for two live appends and answers an unrelated method first', async () => {
    const { source, hub } = logs({ n: 0 });
    const second = { ...LOG, key: 'other' };
    source.commit([{ ...second, data: {}, stream: { id: 's2', items: [] } }]);
    let buffered = 0;
    let room = Promise.withResolvers();
    const got = [];
    const conn = hub.connect({ actor: 'ann', buffered: () => buffered,
      drained: () => buffered ? room.promise : Promise.resolve(), send: (msg) => {
        got.push(msg);
        if (msg.changes?.some((c) => c.append?.items.length)) {
          assert.equal(buffered, 0, 'each continuation starts with an empty socket');
          buffered = 1;
        }
      } });
    conn.receive({ type: 'sub', id: 1, ...LOG });
    conn.receive({ type: 'sub', id: 2, ...second });
    await hub.flush();
    got.length = 0;

    buffered = 1;
    source.commit([{ ...LOG, append: ['first'] }, { ...second, append: ['second'] }]);
    conn.receive({ ...method('set', 'b', { n: 1 }), id: 3 });
    const idle = hub.flush();
    await tick();
    assert.deepEqual(got.map((m) => m.type), ['ack', 'result']);

    const drain = () => {
      const before = room;
      room = Promise.withResolvers();
      buffered = 0;
      before.resolve();
    };
    drain();
    await tick();
    assert.deepEqual(appends(got).flatMap((a) => a.items), ['first']);
    drain();
    await idle;
    assert.deepEqual(appends(got).flatMap((a) => a.items), ['first', 'second']);
  });

  it('sends a whole-data update during a transfer without advancing its stream until drain', async () => {
    const { source, hub } = logs({ n: 20 });
    const room = Promise.withResolvers();
    let buffered = 0;
    const got = [];
    const conn = hub.connect({ actor: 'bo', buffered: () => buffered, drained: () => room.promise,
      send: (msg) => {
        got.push(msg);
        if (msg.changes?.some((c) => c.append?.items.length) && got.length === 2) buffered = 1;
      } });
    conn.receive({ type: 'sub', id: 1, ...LOG });
    const idle = hub.flush();
    const [{ end }] = appends(got);
    source.commit([{ ...LOG, data: { name: 'renamed' } }]);
    const update = got.at(-1).changes[0];
    assert.deepEqual(update.data, { name: 'renamed' });
    assert.deepEqual(update.append, { stream: 's1', at: end, end, items: [], more: true });
    buffered = 0;
    room.resolve();
    await idle;
    assert.deepEqual(appends(got).flatMap((p) => p.items), lines(0, 20));
    assert.equal(got.at(-1).type, 'ready');
  });

  it('keeps the sub a job for the whole transfer, and ends the transfer at an unsub or a close', async () => {
    const { hub, conn } = logs();
    conn.receive({ type: 'sub', id: 1, ...LOG });
    hub.flush();
    assert.deepEqual([...conn.jobs], [1], 'open after the first part');
    assert.equal(conn.out.length, 1);
    conn.close();
    await hub.flush();
    assert.equal(conn.out.length, 1, 'nothing more goes to a closed connection');
    const two = hub.connect({ actor: 'ann' });
    two.take();
    two.receive({ type: 'sub', id: 2, ...LOG });
    two.receive({ type: 'unsub', id: 3, ...LOG });
    await hub.flush();
    const out = two.take();
    assert.deepEqual(out.slice(-2).map((m) => [m.type, m.id]), [['ready', 2], ['ready', 3]], 'the unsub is served behind its sub (rule 17)');
    assert.equal(appends(out).flatMap((p) => p.items).length, 100, 'and that sub was served whole');
  });

  it('sends no further part of an append after it answers an unsub that came between parts', async () => {
    const { source, hub } = logs({ n: 0 });
    let room = Promise.resolve();
    const conn = hub.connect({ actor: 'bo', drained: () => room });
    await ask_log(hub, conn, { id: 1 });
    const gate = Promise.withResolvers();
    room = gate.promise;
    source.commit([{ ...LOG, append: lines(0, 100) }]);
    assert.equal(appends(conn.take())[0].more, true, 'the first part went, with more to come');
    conn.receive({ type: 'unsub', id: 2, ...LOG });
    const idle = hub.flush();
    assert.deepEqual(conn.take().map((m) => [m.type, m.id]), [['ready', 2]]);
    gate.resolve();
    await idle;
    assert.deepEqual(conn.take(), []);
  });

  it('goes on from the offset a resume carries, and from the start for one it does not have', async () => {
    const { hub, conn, source } = logs({ n: 4, part_bytes: 1e6 });
    const end = 4 * (line(0).length + 1);
    const ask = async (msg) => { conn.receive(msg); await hub.flush(); return conn.take(); };
    const version = { ver_base: 'A', ver_g: 1 };
    assert.deepEqual(await ask({ type: 'sub', id: 1, ...LOG, version, offset: { stream: 's1', end } }),
      [{ type: 'ready', id: 1, version, unchanged: true }]);
    source.commit([{ ...LOG, append: lines(4, 6) }]);
    conn.take();
    const half = 2 * (line(0).length + 1);
    const [tx] = await ask({ type: 'sub', id: 2, ...LOG, version, offset: { stream: 's1', end: half } });
    assert.deepEqual([tx.changes[0].append.at, tx.changes[0].append.items, 'data' in tx.changes[0]], [half, lines(2, 6), true]);
    for (const offset of [undefined, { stream: 's0', end: half }, { stream: 's1', end: half + 1 }]) {
      const [whole] = await ask({ type: 'sub', id: 10 + (offset?.end ?? 0), ...LOG, version: { ver_base: 'A', ver_g: 2 }, ...(offset ? { offset } : {}) });
      assert.deepEqual([whole.type, whole.changes?.[0].append.at, whole.changes?.[0].append.items.length], ['tx', 0, 6],
        `whole from the start for ${JSON.stringify(offset)}: never unchanged, never from a place between two items`);
    }
  });

  it('cuts a large live append into parts, leaves later appends to them, and answers the action after its last', async () => {
    const actions = { log: { write(params, tx) { tx.append(this, lines(params.from, params.to)); return 'written'; } } };
    const { hub, conn, source } = logs({ n: 2, part_bytes: 512, actions });
    conn.receive({ type: 'sub', id: 1, ...LOG });
    await hub.flush();
    conn.take();
    conn.receive({ type: 'method', id: 2, req: 't.1', name: 'write', ...LOG, params: { from: 2, to: 60 }, version: null });
    hub.flush();
    await Promise.resolve();
    source.commit([{ ...LOG, append: lines(60, 62) }]); // while the parts of the action's append go out
    await hub.flush();
    const out = conn.take().filter((m) => m.type !== 'ack');
    const result = out.findIndex((m) => m.type === 'result');
    const parts = appends(out);
    assert.deepEqual(out[result], { type: 'result', id: 2, result: 'written', versions: [{ owner: 'r1', ver_base: 'A', ver_g: 2 }] });
    assert.ok(parts.length > 5);
    assert.deepEqual(parts.flatMap((p) => p.items), lines(2, 62), 'the action\'s items and the later ones, each once, in order');
    assert.deepEqual(appends(out.slice(0, result)).flatMap((p) => p.items).slice(0, 58), lines(2, 60),
      'the result follows the last part of what the action appended');
    for (const p of parts) assert.ok(bytes(p.items) <= 512);
  });

  it('answers an action sent again on a new connection after the last part of what it appended, and an unrelated one before', async () => {
    const actions = { log: { write(_, tx) { tx.append(this, lines(0, 60)); return 'written'; } } };
    const { hub, conn: before } = logs({ n: 0, actions });
    const write = { ...method('write', 'l'), ...LOG };
    before.receive({ ...write, id: 1 });
    await hub.flush();
    before.close();

    const conn = hub.connect({ actor: 'ann' });
    conn.take();
    conn.receive({ type: 'sub', id: 1, ...LOG, version: { ver_base: 'A', ver_g: 1 }, offset: { stream: 's1', end: 0 } });
    conn.receive({ ...write, id: 2 });
    conn.receive({ ...method('set', 'b', { n: 1 }), id: 3 });
    await hub.flush();
    const out = conn.take();
    const last_part = out.findLastIndex((m) => m.changes?.some((c) => c.append));
    const result_of = (id) => out.findIndex((m) => m.type === 'result' && m.id === id);
    assert.deepEqual(appends(out).flatMap((p) => p?.items ?? []), lines(0, 60));
    assert.deepEqual(out[result_of(2)], { type: 'result', id: 2, result: 'written', versions: [{ owner: 'r1', ver_base: 'A', ver_g: 2 }] });
    assert.ok(result_of(2) > last_part, 'the result follows the last part');
    assert.ok(result_of(3) >= 0 && result_of(3) < last_part, 'the other action does not wait for the stream');
  });

  it('answers an action after the last part of what it appended, when its doc is sent whole during an earlier transfer', async () => {
    const actions = { log: { write(_, tx) { tx.append(this, lines(40, 80)); return 'written'; } } };
    const { source, hub } = logs({ n: 0, actions });
    let room = Promise.resolve();
    const conn = hub.connect({ actor: 'ann', drained: () => room });
    await ask_log(hub, conn, { id: 1 });
    const gate = Promise.withResolvers();
    room = gate.promise;
    source.commit([{ ...LOG, append: lines(0, 40) }]);
    assert.equal(appends(conn.take())[0].more, true, 'a transfer is under way');

    conn.receive({ type: 'unsub', id: 2, ...LOG });
    conn.receive({ ...method('write', 'l'), ...LOG, id: 3 });
    conn.receive({ type: 'sub', id: 4, ...LOG });
    const idle = hub.flush();
    await tick();
    gate.resolve();
    await idle;

    const out = conn.take();
    const whole = out.findIndex((m) => m.changes?.some((c) => 'data' in c));
    const last_part = out.findLastIndex((m) => m.changes?.some((c) => c.append));
    const result = out.findIndex((m) => m.type === 'result' && m.id === 3);
    assert.deepEqual(appends(out.slice(whole)).flatMap((p) => p?.items ?? []), lines(0, 80));
    assert.deepEqual(out[result], { type: 'result', id: 3, result: 'written', versions: [{ owner: 'r1', ver_base: 'A', ver_g: 3 }] });
    assert.ok(result > last_part, 'the result follows the last part');
  });

  for (const [when, move_on] of [
    ['after a later commit', (source) => source.commit([{ ...LOG, append: lines(60, 62) }])],
    ['after its owner started again', (source) => source.restart('B')],
  ]) {
    it(`answers an action sent again ${when}, after the last part of what it appended`, async () => {
      const actions = { log: { write(_, tx) { tx.append(this, lines(0, 60)); return 'written'; } } };
      const { source, hub, conn: before } = logs({ n: 0, actions });
      const write = { ...method('write', 'l'), ...LOG };
      before.receive({ ...write, id: 1 });
      await hub.flush();
      before.close();
      move_on(source);

      const conn = hub.connect({ actor: 'ann' });
      conn.take();
      conn.receive({ type: 'sub', id: 1, ...LOG, version: { ver_base: 'A', ver_g: 1 }, offset: { stream: 's1', end: 0 } });
      conn.receive({ ...write, id: 2 });
      await hub.flush();
      const out = conn.take();
      const last_part = out.findLastIndex((m) => m.changes?.some((c) => c.append?.items.length));
      const result = out.findIndex((m) => m.type === 'result' && m.id === 2);
      assert.deepEqual(appends(out).flatMap((p) => p?.items ?? []).slice(0, 60), lines(0, 60));
      assert.deepEqual(out[result].versions, [{ owner: 'r1', ver_base: 'A', ver_g: 2 }]);
      assert.ok(result > last_part, 'the result follows the last part');
    });
  }

  // A connection with a transfer held at its socket, and a `write` that waits for it.
  async function waiting_write() {
    const actions = { log: { write(_, tx) { tx.append(this, lines(0, 60)); return 'written'; } } };
    const { source, hub } = logs({ n: 0, actions });
    let room = Promise.resolve();
    const conn = hub.connect({ actor: 'ann', drained: () => room });
    await ask_log(hub, conn, { id: 1 });
    const gate = Promise.withResolvers();
    room = gate.promise;
    conn.receive({ ...method('write', 'l'), ...LOG, id: 2 });
    const idle = hub.flush();
    await tick();
    const first = conn.take();
    assert.deepEqual(first.filter((m) => m.type === 'result'), [], 'the action waits for its append');
    const finish = async () => { gate.resolve(); await idle; return conn.take(); };
    return { source, hub, conn, finish };
  }
  const written = { type: 'result', id: 2, result: 'written', versions: [{ owner: 'r1', ver_base: 'A', ver_g: 2 }] };

  it('answers a waiting action with its result when the tab unsubscribes the doc, and sends no further part', async () => {
    const { hub, conn, finish } = await waiting_write();
    conn.receive({ type: 'unsub', id: 3, ...LOG });
    const idle = hub.flush();
    assert.deepEqual(conn.take().map((m) => [m.type, m.id]), [['ready', 3]]);
    const out = await finish();
    await idle;
    assert.deepEqual(out, [written]);
  });

  for (const [what, change] of [
    ['its stream starts over', { ...LOG, stream: { id: 's2', items: ['fresh'] } }],
    ['the doc is removed', { ...LOG, gone: true }],
  ]) {
    it(`answers a waiting action with its result when ${what}`, async () => {
      const { source, finish } = await waiting_write();
      source.commit([change]);
      const out = await finish();
      assert.deepEqual(out.filter((m) => m.type === 'result'), [written]);
    });
  }

  for (const [when, soon] of[['as the last part is sent', (f) => f()], ['just after the last part', queueMicrotask]]) {
    it(`sends the items appended ${when}, and answers ready after them`, async () => {
      const { hub, source } = logs({ n: 20 });
      const steps = [{ event: 'connect' }];
      let appended = false;
      const conn = hub.connect({ actor: 'ann', send: (msg) => {
        steps.push({ from: 'server', msg });
        const append = msg.changes?.[0].append;
        if (!append || append.more || appended) return;
        appended = true;
        soon(() => source.commit([{ ...LOG, append: lines(20, 60) }]));
      } });
      const sub = { type: 'sub', id: 1, ...LOG };
      steps.push({ from: 'client', msg: sub });
      conn.receive(sub);
      await hub.flush();
      const got = steps.filter((s) => s.from === 'server').map((s) => s.msg);
      assert.deepEqual(appends(got).flatMap((p) => p.items), lines(0, 60), 'every item once, in order');
      assert.equal(got.at(-1).type, 'ready');
      assert.equal(replay({ steps }).violation, null);
    });
  }

  it('logs a transfer whose transport fails to drain, and closes its connection with the sub unanswered', async (ctx) => {
    const logged = ctx.mock.method(console, 'error', () => {});
    const { hub } = logs();
    const conn = hub.connect({ actor: 'ann', drained: () => Promise.reject(new Error('gone')) });
    conn.take();
    conn.receive({ type: 'sub', id: 1, ...LOG });
    await hub.flush();
    assert.deepEqual(logged.mock.calls.map((c) => c.arguments[1].message), ['gone']);
    assert.deepEqual([conn.take().at(-1).type, [...conn.jobs], conn.closed, conn.abandoned], ['tx', [], true, [1]]);
  });

  it('abandons a method when drain fails before its committed append is sent', async (t) => {
    t.mock.method(console, 'error', () => {});
    const actions = { log: { write(_, tx) { tx.append(this, lines(0, 3)); return 'written'; } } };
    const { hub, source } = logs({ n: 0, actions });
    const drain = Promise.withResolvers();
    const conn = hub.connect({ actor: 'bo', drained: () => drain.promise, buffered: () => 1 });
    await ask_log(hub, conn, { id: 1 });
    conn.receive({ ...method('write', 'l', {}), ...LOG, id: 2 });
    const idle = hub.flush();
    await tick();
    assert.equal(source.docs.get('log/l').stream.items.length, 3);
    assert.deepEqual(conn.take().map((m) => m.type), ['ack']);
    drain.reject(new Error('drain failed'));
    await idle;
    assert.deepEqual([conn.take(), conn.abandoned], [[], [2]]);
  });

  it('lets timers run while drained() leaves bytes held between a stream\'s parts', async (t) => {
    t.mock.method(console, 'error', () => {});
    const { hub } = logs();
    let unsent = 1;
    let waits = 0;
    // Rejects after many looks, so that a hub that never lets a timer run fails instead of hanging.
    const conn = hub.connect({ actor: 'bo', buffered: () => unsent,
      drained: () => ++waits > 100 ? Promise.reject(new Error('spinning')) : Promise.resolve() });
    conn.take();
    conn.receive({ type: 'sub', id: 1, ...LOG });
    const emptying = setInterval(() => { unsent = 0; }, 1);
    t.after(() => clearInterval(emptying));
    await hub.flush();
    const out = conn.take();
    assert.deepEqual([conn.closed, out.at(-1).type, appends(out).flatMap((p) => p.items).length], [false, 'ready', 100]);
  });

  it('counts the array of a part\'s items, brackets and commas, in its size', async () => {
    const { hub, conn, source } = logs({ n: 0, part_bytes: 6 }); // `["",""]` is 7 bytes
    source.commit([{ ...LOG, append: ['', ''] }]);
    conn.take();
    conn.receive({ type: 'sub', id: 1, ...LOG });
    await hub.flush();
    assert.deepEqual(appends(conn.take().slice(0, -1)).map((p) => p.items), [[''], ['']]);
  });

  for (const { what, change, deriving } of [
    { what: 'keeps a doc deriving on a tab through the parts sent after a commit of another doc', change: board('b', { n: 1 }), deriving: true },
    { what: 'ends deriving with the parts that bring an append without the mark', change: { ...LOG, append: lines(100, 102) }, deriving: false },
  ]) {
    it(what, async () => {
      const { hub, conn, source } = logs();
      source.commit([{ ...LOG, deriving: true }]);
      const sub = { type: 'sub', id: 1, ...LOG };
      conn.receive(sub);
      hub.flush();
      assert.equal(conn.out.length, 1, 'the commit below comes between the first part and the next');
      source.commit([change]);
      await hub.flush();
      const out = conn.take();
      const parts = out.slice(1, -1);
      assert.ok(parts.length > 5);
      for (const { ver_g, changes: [c] } of parts) assert.deepEqual([ver_g, c.deriving === true], [3, deriving]);
      const { violation, docs } = replay({ steps: [{ event: 'connect' }, { from: 'server', msg: { type: 'welcome', ver_base: 'H', build: 'dev', actor: 'ann' } },
        { from: 'client', msg: sub }, ...out.map((msg) => ({ from: 'server', msg }))] });
      assert.deepEqual([violation, docs['log/l'].deriving, source.docs.get('log/l').deriving], [null, deriving, deriving]);
    });
  }

  it('sends an empty append that ends deriving when the tab holds the whole stream and its socket reports drains', async () => {
    const { hub, source } = logs({ n: 3, part_bytes: 1e6 });
    source.commit([{ ...LOG, deriving: true }]);
    const conn = hub.connect({ actor: 'bo', drained: () => Promise.resolve(), buffered: () => 0 });
    await ask_log(hub, conn, { id: 1 });
    source.commit([{ ...LOG, append: [] }]);
    await hub.flush();
    const end = 3 * (line(0).length + 1);
    assert.deepEqual(conn.take().map((m) => [m.ver_g, m.changes]), [[3, [{ ...LOG, append: { stream: 's1', at: end, end, items: [] } }]]]);
  });

  it('sends an empty append that ends deriving as the last part of a transfer is sent', async () => {
    const { hub, source } = logs({ n: 20 });
    source.commit([{ ...LOG, deriving: true }]);
    const got = [];
    let ended = false;
    const conn = hub.connect({ actor: 'bo', send: (msg) => {
      got.push(msg);
      const append = msg.changes?.[0].append;
      if (!append || append.more || ended) return;
      ended = true;
      source.commit([{ ...LOG, append: [] }]);
    } });
    conn.receive({ type: 'sub', id: 1, ...LOG });
    await hub.flush();
    const last = got.findLast((m) => m.type === 'tx');
    assert.deepEqual([last.ver_g, last.changes[0].append.items, 'deriving' in last.changes[0]], [3, [], false]);
  });

  it('sends a stream that starts over whole under its new id, and a doc sent again by a restarted owner with no item', async () => {
    const { hub, conn, source } = logs({ n: 3, part_bytes: 1e6 });
    conn.receive({ type: 'sub', id: 1, ...LOG });
    await hub.flush();
    conn.take();
    source.restart('B');
    const [again] = conn.take().filter((m) => m.changes.some((c) => c.kind === 'log'));
    const end = 3 * (line(0).length + 1);
    assert.deepEqual(again.changes.find((c) => c.kind === 'log').append, { stream: 's1', at: end, end, items: [] });
    source.commit([{ ...LOG, stream: { id: 's2', items: ['fresh'] } }]);
    const [over] = conn.take();
    assert.deepEqual([over.changes[0].append, over.changes[0].data], [{ stream: 's2', at: 0, end: 6, items: ['fresh'] }, { name: 'build' }]);
    assert.throws(() => source.commit([{ kind: 'board', key: 'b', append: ['x'] }]), /has no stream/);
    assert.throws(() => source.commit([{ ...LOG, patch: { name: 'x' }, append: ['x'] }]), /beside a patch/);
  });

  it('names who appended the items of an append it held back for a socket that reports drains', async () => {
    const { hub, source } = logs({ n: 2 });
    const conn = hub.connect({ actor: 'ann', drained: () => Promise.resolve(), buffered: () => 0 });
    await ask_log(hub, conn, { id: 1 });
    source.commit([{ ...LOG, append: ['new'], by: 'bo' }]);
    await hub.flush();
    const at = 2 * (line(0).length + 1);
    assert.deepEqual(conn.take().map((m) => m.changes), [[{ ...LOG, append: { stream: 's1', at, end: at + 4, items: ['new'] }, by: 'bo' }]]);
  });

  it('cuts what it held back where the actor changes, and names none for history or an append without one', async () => {
    const { hub, source } = logs({ n: 2, part_bytes: 1e6 });
    const room = Promise.withResolvers();
    const conn = hub.connect({ actor: 'ann', drained: () => room.promise, buffered: () => 0 });
    conn.receive({ type: 'sub', id: 1, ...LOG, version: { ver_base: 'A', ver_g: 1 }, offset: { stream: 's1', end: 0 } });
    const idle = hub.flush();
    const add = (item, by) => ({ ...LOG, append: [item], ...(by ? { by } : {}) });
    for (const batch of [[add('b1', 'bo')], [add('b2', 'bo')], [add('c1', 'cy')], [add('n1')], [add('c2', 'cy'), add('b3', 'bo')]]) source.commit(batch);
    room.resolve();
    await idle;
    const parts = conn.take().flatMap((m) => m.changes ?? []).filter((c) => c.append.items.length);
    assert.deepEqual(parts.map((c) => [c.append.items, c.by, c.append.earlier]),
      [[lines(0, 2), undefined, undefined], [['b1', 'b2'], 'bo', true], [['c1'], 'cy', true], [['n1'], undefined, undefined],
        [['c2'], 'cy', undefined], [['b3'], 'bo', undefined]],
      'every part goes at the last commit, so a named one of an earlier commit says so');
  });

  it('names the actor on each part of an append larger than one', async () => {
    const { hub, source } = logs({ n: 0 });
    const conn = hub.connect({ actor: 'ann' });
    await ask_log(hub, conn, { id: 1 });
    source.commit([{ ...LOG, append: lines(0, 30), by: 'bo' }]);
    await hub.flush();
    const parts = conn.take().flatMap((m) => m.changes);
    assert.ok(parts.length > 1);
    assert.deepEqual(parts.map((c) => c.by), parts.map(() => 'bo'));
  });

  it('refuses a stream without an id, and sends one that starts at an offset from there', async () => {
    const { source, conn } = setup({ docs: [{ ...LOG, data: {}, stream: { id: 's1', items: ['z'] } }] });
    const no_id = { name: 'TypeError', message: 'a stream needs an id' };
    const st = source.docs.get('log/l').stream;
    assert.throws(() => new Source({ owner: 'r1', ver_base: 'A', docs: [{ ...LOG, data: {}, stream: { items: [] } }] }), no_id);
    assert.throws(() => source.commit([{ ...LOG, stream: { items: ['a'] } }]), no_id);
    assert.deepEqual([source.docs.get('log/l').stream, source.ver_g, conn.take()], [st, 1, []]);
    conn.receive({ type: 'sub', id: 1, ...LOG });
    await conn.hub.flush();
    conn.take();
    source.commit([{ ...LOG, stream: { id: 's2', at: 100, items: ['a'] } }]);
    assert.deepEqual(conn.take()[0].changes[0].append, { stream: 's2', at: 100, end: 101, items: ['a'] });
  });

  it('takes back the items a rejected batch appended before its failing change', () => {
    const { source, conn } = logs({ n: 3 });
    const st = source.docs.get('log/l').stream;
    const end = st.items.at(-1).end;
    assert.throws(() => source.commit([{ ...LOG, append: ['a'] }, { kind: 'board', key: 'b', append: ['x'] }]), /has no stream/);
    assert.deepEqual([st.items.length, st.items.at(-1).end, source.docs.get('log/l').stream, source.ver_g, conn.take()], [3, end, st, 1, []]);
    source.commit([{ ...LOG, append: ['a'] }]);
    assert.deepEqual([st.items.length, st.items.at(-1).end], [4, end + 2]);
  });

  it('refuses a change that starts the stream over and appends to it, and keeps the stream', () => {
    const { source, conn } = logs({ n: 3 });
    const st = source.docs.get('log/l').stream;
    assert.throws(() => source.commit([{ ...LOG, stream: { id: 's2', items: ['b'] }, append: ['c'] }]), /beside a new stream/);
    assert.deepEqual([source.docs.get('log/l').stream, st.items.length, source.ver_g, conn.take()], [st, 3, 1, []]);
  });
});

// A tentative doc (wire § A change, `tentative`; docs/concepts/memory-hub.md): an action reserves
// it, one connection is sent it, and an add creates it under the same key.
describe('a tentative doc is reserved for one connection', () => {
  let release;
  const actions = { todos: {
    todo_new(_, tx) { return tx.tentative('todo', { name: '' }); },
    todo_add({ todo, name }, tx) {
      tx.create('todo', { name, done: false }, todo);
      tx.members(this, [...this.members, ref('todo', todo)]);
    },
    refused(_, tx) { tx.tentative('todo'); throw new Refusal('denied', 'no'); },
    async slow(_, tx) { await new Promise((r) => { release = r; }); return tx.tentative('todo'); },
    touch_and_reserve(_, tx) { tx.set(this, { n: 1 }); return tx.tentative('todo'); },
  } };
  const act = (name, params = {}, req = `t.${name}`) => ({ type: 'method', req, name, kind: 'todos', key: 'all', params, version: null });
  const tentative = (key, data = { name: '' }) => whole({ kind: 'todo', key, data, tentative: true });
  function lists({ kinds = ['todo'], load } = {}) {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds, load, authorize: { todo: open, todos: open }, actions,
      docs: [{ kind: 'todos', key: 'all', data: {}, members: [] }] });
    const t = talk([source]);
    // Another connection of `actor` on the same hub, with `ask` as the first has.
    const other = (actor) => {
      const conn = t.hub.connect({ actor });
      conn.take();
      let id = 100;
      const ask = async (msg) => { conn.receive({ id: ++id, ...msg }); await t.hub.flush(); return conn.take().filter((m) => m.type !== 'ack'); };
      return { conn, ask };
    };
    return { source, t, other };
  }

  it('generate no key, for a new or a tentative doc, that the same action is already creating', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', kinds: ['todo'], authorize: { todos: open }, docs: [{ kind: 'todos', key: 'all', data: {} }],
      actions: { todos: { both(_, tx) {
        tx.create('todo', {}, 'todo-1');
        const made = tx.create('todo', {});
        tx.create('todo', {}, 'todo-3');
        return [made.key, tx.tentative('todo').key];
      } } } });
    const { result } = await source.run('both', 'todos', 'all', {}, { actor: 'ann' });
    assert.deepEqual(result, ['todo-2', 'todo-4']);
    assert.deepEqual([...source.reserved.keys()], ['todo/todo-4']);
  });

  it('send the doc an action reserved to its connection alone, marked tentative and pushed, before the result that names it', async () => {
    const { source, t, other } = lists();
    const bo = other('bo');
    await bo.ask({ type: 'sub', kind: 'todos', key: 'all' });
    assert.deepEqual(await t.ask(act('todo_new')), [
      { type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 2, changes: [{ ...tentative('todo-1'), pushed: true }] },
      { type: 'result', id: 1, result: ref('todo', 'todo-1'), versions: [] },
    ]);
    assert.equal(source.docs.has('todo/todo-1'), false, 'the source does not hold it as stored');
    assert.deepEqual(bo.conn.take(), [], 'another connection is sent nothing');
    assert.deepEqual(await bo.ask({ type: 'sub', kind: 'todo', key: 'todo-1' }),
      [{ type: 'nosub', id: 102, error: { class: 'not_found', why: 'no todo todo-1' } }], 'and its own sub finds no doc');
    assert.deepEqual((await bo.ask({ type: 'method', req: 'b.1', name: 'set', kind: 'todo', key: 'todo-1', params: { name: 'x' }, version: null }))[0].error.class, 'not_found');
    const seen = t.replayed();
    assert.equal(seen.violation, null);
    assert.equal(seen.docs['todo/todo-1'].tentative, true);
  });

  it('look for a tentative doc in the source that reserved it, not the first that owns its kind', async () => {
    const first = new Source({ owner: 'r0', ver_base: 'Z', kinds: ['todo'], authorize: { todo: open } });
    const { source } = lists();
    const t = talk([first, source]);
    await t.ask(act('todo_new'));
    await t.ask({ type: 'unsub', kind: 'todo', key: 'todo-1' });
    const [tx] = await t.ask({ type: 'sub', kind: 'todo', key: 'todo-1' });
    assert.deepEqual([tx.owner, tx.changes], ['r1', [tentative('todo-1')]]);
    const next = t.hub.connect({ actor: 'ann' });
    next.take();
    next.receive({ type: 'sub', id: 1, kind: 'todo', key: 'todo-1', version: { ver_base: 'A', ver_g: tx.ver_g } });
    await t.hub.flush();
    const [gone] = next.take().filter((m) => m.type === 'tx');
    assert.deepEqual([gone.owner, gone.changes], ['r1', [{ kind: 'todo', key: 'todo-1', gone: true }]]);
    assert.equal(source.reserved.size, 0);
  });

  it('create the doc under the same key when the add names it: every reader of the list is sent it, and it is stored', async () => {
    const { source, t, other } = lists();
    const bo = other('bo');
    await bo.ask({ type: 'sub', kind: 'todos', key: 'all' });
    await t.ask({ type: 'sub', kind: 'todos', key: 'all' });
    await t.ask(act('todo_new'));
    const members = [ref('todo', 'todo-1')];
    assert.deepEqual(await t.ask(act('todo_add', { todo: 'todo-1', name: 'Buy milk' })), [
      { type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 3, changes: [
        { kind: 'todo', key: 'todo-1', data: { name: 'Buy milk', done: false }, by: 'ann' },
        { kind: 'todos', key: 'all', members, by: 'ann' }] },
      { type: 'result', id: 3, versions: [{ owner: 'r1', ver_base: 'A', ver_g: 3 }] },
    ]);
    assert.deepEqual(bo.conn.take(), [{ type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 3, changes: [
      { kind: 'todos', key: 'all', members, by: 'ann' },
      whole({ kind: 'todo', key: 'todo-1', data: { name: 'Buy milk', done: false }, pushed: true, by: 'ann' })] }]);
    assert.equal(source.reserved.size, 0, 'the reservation ended');
    const seen = t.replayed();
    assert.equal(seen.violation, null);
    assert.deepEqual([seen.docs['todo/todo-1'].tentative, seen.docs['todo/todo-1'].data.name], [false, 'Buy milk']);
  });

  it('refuse another actor that creates under a reserved key, and let the reserving actor on any connection', async () => {
    const { source, t, other } = lists();
    await t.ask(act('todo_new'));
    const [refused] = await other('bo').ask(act('todo_add', { todo: 'todo-1', name: 'mine' }, 'b.1'));
    assert.deepEqual(refused.error, { class: 'denied', why: 'todo todo-1 is reserved' });
    assert.equal(source.reserved.size, 1);
    const [added] = await other('ann').ask(act('todo_add', { todo: 'todo-1', name: 'Buy milk' }, 'a2.1')).then((m) => m.filter((x) => x.type === 'result'));
    assert.equal(added.error, undefined);
    assert.equal(source.docs.get('todo/todo-1').data.name, 'Buy milk');
  });

  it('refuse a commit that is no action\'s and makes a doc under a reserved key', async () => {
    const { source, t } = lists();
    await t.ask(act('todo_new'));
    const { ver_g } = source;
    assert.throws(() => source.commit([{ kind: 'todo', key: 'todo-1', data: { name: 'x' } }]), /reserved for a tentative doc/);
    assert.deepEqual([source.docs.has('todo/todo-1'), source.reserved.size, source.ver_g], [false, 1, ver_g]);
  });

  // A source whose `todos` actions are `runs`, and `run`, which runs one of them for an actor.
  function racing(runs) {
    const source = new Source({ owner: 'r1', ver_base: 'A', kinds: ['todo'], authorize: { todo: open, todos: open },
      docs: [{ kind: 'todos', key: 'all', data: {} }], actions: { todos: runs } });
    return { source, run: (name, actor) => source.run(name, 'todos', 'all', {}, { actor }) };
  }

  it('refuse a doc created under a key that another actor reserved while the action waited', async () => {
    let resume;
    const { source, run } = racing({
      async make(_, tx) { tx.create('todo', { name: 'mine' }, 'todo-1'); await new Promise((r) => { resume = r; }); },
      reserve(_, tx) { return tx.tentative('todo'); },
    });
    const made = run('make', 'ann');
    assert.equal((await run('reserve', 'bob')).result.key, 'todo-1');
    resume();
    await assert.rejects(made, { class: 'denied', message: 'todo todo-1 is reserved' });
    assert.equal(source.docs.has('todo/todo-1'), false);
    assert.equal(source.reserved.get('todo/todo-1').actor, 'bob');
  });

  it('store a doc that one action both reserves and creates, and keep no reservation of it', async () => {
    const { source, run } = racing({
      both(_, tx) { tx.create('todo', { name: 'x' }, tx.tentative('todo', { name: '' }).key); },
    });
    const answer = await run('both', 'ann');
    assert.equal('tentative' in answer, false);
    assert.deepEqual(source.docs.get('todo/todo-1').data, { name: 'x' });
    assert.equal(source.reserved.size, 0);
  });

  it('refuse a reservation whose key another action stored a doc under while this one waited', async () => {
    let resume;
    const { source, run } = racing({
      async reserve(_, tx) { tx.set(this, { n: 1 }); tx.tentative('todo'); await new Promise((r) => { resume = r; }); },
      make(_, tx) { tx.create('todo', { name: 'x' }, 'todo-1'); },
    });
    const reserved = run('reserve', 'ann');
    await run('make', 'bob');
    resume();
    await assert.rejects(reserved, { class: 'denied', message: 'todo todo-1 exists' });
    assert.equal(source.reserved.size, 0);
    assert.deepEqual(source.docs.get('todos/all').data, {}, 'nothing of the refused action is committed');
  });

  it('refuse a reservation whose key a source beside stored a doc under while the action waited', async () => {
    let resume;
    const { source, run } = racing({
      async reserve(_, tx) { tx.tentative('todo'); await new Promise((r) => { resume = r; }); },
    });
    const beside = new Source({ owner: 'r2', ver_base: 'B', kinds: ['todo'] });
    new Hub({ ver_base: 'H', sources: [source, beside] });
    const reserved = run('reserve', 'ann');
    beside.commit([{ kind: 'todo', key: 'todo-1', data: {} }]);
    resume();
    await assert.rejects(reserved, { class: 'denied', message: 'todo todo-1 exists' });
    assert.equal(source.reserved.size, 0);
  });

  it('drop a tentative doc nobody added when its connection closes, and answer its resume on a new one gone above the version it was sent at', async () => {
    const { source, t, other } = lists();
    await t.ask(act('todo_new'));
    t.conn.close();
    assert.equal(source.reserved.size, 0);
    const next = other('ann');
    assert.deepEqual(await next.ask({ type: 'sub', kind: 'todo', key: 'todo-1', version: { ver_base: 'A', ver_g: 2 } }), [
      { type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 3, changes: [{ kind: 'todo', key: 'todo-1', gone: true }] },
      { type: 'ready', id: 101 },
    ]);
    const [, again] = await next.ask(act('todo_new', {}, 'a2.1'));
    assert.deepEqual(again.result, ref('todo', 'todo-2'), 'a new ask gets a new key');
  });

  it('keep the reservations of other connections when one closes', async () => {
    const { source, t, other } = lists();
    const bo = other('bo');
    await t.ask(act('todo_new'));
    await bo.ask(act('todo_new', {}, 'b.1'));
    t.conn.close();
    assert.deepEqual([...source.reserved.keys()], ['todo/todo-2']);
    const [, added] = await bo.ask(act('todo_add', { todo: 'todo-2', name: 'Buy milk' }, 'b.2'));
    assert.equal(added.error, undefined);
    assert.equal(source.docs.get('todo/todo-2').data.name, 'Buy milk');
  });

  it('end the reservation when its actor resumes the doc on another connection: a tentative doc lives on one', async () => {
    const { source, t, other } = lists();
    await t.ask(act('todo_new'));
    const [gone] = await other('ann').ask({ type: 'sub', kind: 'todo', key: 'todo-1', version: { ver_base: 'A', ver_g: 2 } });
    assert.deepEqual([gone.ver_g, gone.changes], [3, [{ kind: 'todo', key: 'todo-1', gone: true }]]);
    assert.equal(source.reserved.size, 0);
  });

  it('answer the reserving connection\'s own sub with the doc again, unpushed, also after its unsub', async () => {
    const { source, t } = lists();
    await t.ask(act('todo_new'));
    await t.ask({ type: 'unsub', kind: 'todo', key: 'todo-1' });
    assert.equal(source.reserved.size, 1, 'an unsub keeps the reservation');
    assert.deepEqual(await t.ask({ type: 'sub', kind: 'todo', key: 'todo-1', version: { ver_base: 'A', ver_g: 2 } }), [
      { type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 2, changes: [tentative('todo-1')] },
      { type: 'ready', id: 3, version: { ver_base: 'A', ver_g: 2 } },
    ]);
    assert.equal(t.replayed().violation, null);
  });

  it('answer the reserving connection\'s own sub with the doc again when the load of its source finds none', async () => {
    const load = ({ kind, key }) => (kind === 'todo' ? Promise.reject(new Refusal('not_found', `no todo ${key}`)) : undefined);
    const { t, other } = lists({ load });
    await t.ask(act('todo_new'));
    await t.ask({ type: 'unsub', kind: 'todo', key: 'todo-1' });
    assert.deepEqual(await t.ask({ type: 'sub', kind: 'todo', key: 'todo-1' }), [
      { type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 2, changes: [tentative('todo-1')] },
      { type: 'ready', id: 3, version: { ver_base: 'A', ver_g: 2 } },
    ]);
    assert.deepEqual(await other('bo').ask({ type: 'sub', kind: 'todo', key: 'todo-1' }),
      [{ type: 'nosub', id: 101, error: { class: 'not_found', why: 'no todo todo-1' } }], 'another connection finds no doc');
    assert.equal(t.replayed().violation, null);
  });

  it('answer the sub and the resume of a tentative doc whose kind its source neither declared nor holds a doc of', async () => {
    const { source, t, other } = lists({ kinds: [] });
    await t.ask(act('todo_new'));
    await t.ask({ type: 'unsub', kind: 'todo', key: 'todo-1' });
    assert.deepEqual(await t.ask({ type: 'sub', kind: 'todo', key: 'todo-1' }), [
      { type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 2, changes: [tentative('todo-1')] },
      { type: 'ready', id: 3, version: { ver_base: 'A', ver_g: 2 } },
    ]);
    assert.deepEqual(await other('ann').ask({ type: 'sub', kind: 'todo', key: 'todo-1', version: { ver_base: 'A', ver_g: 2 } }), [
      { type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 3, changes: [{ kind: 'todo', key: 'todo-1', gone: true }] },
      { type: 'ready', id: 101 },
    ]);
    assert.equal(source.reserved.size, 0, 'the resume on another connection ended the reservation');
  });

  it('reserve nothing in a dry run, a refused action, or for a connection that closed while the action ran', async () => {
    const { source, t, other } = lists();
    const [dry] = await t.ask(act('todo_new', { dry_run: true }));
    assert.deepEqual(dry, { type: 'result', id: 1, result: ref('todo', 'todo-1'), versions: [] });
    const [refused] = await t.ask(act('refused'));
    assert.equal(refused.error.class, 'denied');
    assert.equal(source.reserved.size, 0);
    const bo = other('bo');
    bo.conn.receive({ id: 1, ...act('slow', {}, 'b.1') });
    const idle = t.hub.flush();
    bo.conn.close();
    release();
    await idle;
    assert.equal(source.reserved.size, 0);
  });

  it('run an action that only reserved again when it is sent again, and keep the answer of one that also changed a doc', async () => {
    const { source, t } = lists();
    const [, first] = await t.ask(act('todo_new', {}, 't.same'));
    const [, second] = await t.ask(act('todo_new', {}, 't.same'));
    assert.deepEqual([first.result.key, second.result.key], ['todo-1', 'todo-2']);
    const a = (await t.ask(act('touch_and_reserve', {}, 't.both'))).find((m) => m.type === 'result');
    const b = (await t.ask(act('touch_and_reserve', {}, 't.both'))).find((m) => m.type === 'result');
    assert.deepEqual(b.result, a.result, 'the recorded answer');
    assert.equal(source.reserved.size, 3);
  });

  it('reserve anew for another connection that sends again an action still running that only reserves', async () => {
    const { source, t, other } = lists();
    t.conn.receive({ id: 1, ...act('slow', {}, 't.slow') });
    t.conn.close();
    const next = other('ann');
    const answered = next.ask(act('slow', {}, 't.slow'));
    release();
    await new Promise(setImmediate);
    release();
    const [tx, result] = await answered;
    const [key] = [...source.reserved.keys()];
    assert.equal(source.reserved.size, 1);
    assert.deepEqual([tx.changes[0].key, result.result.key], [key.slice('todo/'.length), tx.changes[0].key]);
  });

  it('send no tentative doc its connection unsubscribed when its owner starts again', async () => {
    const { source, t } = lists();
    await t.ask(act('todo_new'));
    await t.ask({ type: 'unsub', kind: 'todo', key: 'todo-1' });
    source.restart('B');
    assert.deepEqual(t.heard().flatMap((m) => m.changes).filter((c) => c.kind === 'todo'), []);
  });

  it('send a tentative doc again under the new ver_base when its owner starts again', async () => {
    const { source, t } = lists();
    await t.ask(act('todo_new'));
    source.restart('B');
    const again = t.heard().find((m) => m.changes.some((c) => c.kind === 'todo'));
    assert.deepEqual(again, { type: 'tx', owner: 'r1', ver_base: 'B', ver_g: 1, changes: [tentative('todo-1')] });
    assert.equal(t.replayed().violation, null);
  });

  it('send a tentative doc again once when its owner, a source of two hubs, starts again', async () => {
    const { source, t } = lists();
    const second = new Hub({ ver_base: 'H2', sources: [source] });
    const bo = second.connect({ actor: 'bo' });
    bo.take();
    await t.ask(act('todo_new'));
    source.restart('B');
    assert.deepEqual(t.heard().flatMap((m) => m.changes).filter((c) => c.kind === 'todo'), [tentative('todo-1')]);
    assert.deepEqual(bo.take(), []);
  });
});

describe('a tentative doc beside other docs and sources', () => {
  const all = { kind: 'todos', key: 'all' };
  const reserve = { type: 'method', req: 't.new', name: 'todo_new', ...all, params: {}, version: null };
  const source_of = (owner, ver_base, docs = []) => new Source({ owner, ver_base, ver_g: 1, kinds: ['todo'], authorize: { todos: open },
    docs: [{ ...all, key: owner, data: {} }, ...docs],
    actions: { todos: {
      todo_new(_, tx) { return tx.tentative('todo', { name: '', owner: 'bo' }); },
      todo_add({ todo }, tx) { tx.create('todo', { name: 'x' }, todo); },
    } } });

  it('push the referents of a tentative doc with it, and one made later when its owner makes it', async () => {
    for (const made of [true, false]) {
      const source = source_of('all', 'A', made ? [{ kind: 'user', key: 'bo', data: { n: 1 } }] : []);
      const t = talk([source], { relations: { todo: { owner: { kind: 'user' } } } });
      const [tx] = await t.ask(reserve);
      assert.deepEqual(tx.changes.map((c) => [c.kind, c.pushed]), [['todo', true], ...(made ? [['user', true]] : [])]);
      source.commit([{ kind: 'user', key: 'bo', data: { n: 2 } }]);
      assert.deepEqual(t.heard().flatMap((m) => m.changes).map((c) => [c.kind, c.data, c.pushed === true]), [['user', { n: 2 }, !made]]);
      assert.equal(t.replayed().violation, null);
    }
  });

  it('answer the sub of a tentative doc only after the referent another process owes for it', async () => {
    const row = Promise.withResolvers();
    const depot = new Source({ owner: 'depot', ver_base: 'N', ver_g: 1, kinds: ['user'] });
    depot.want = () => row.promise;
    const t = talk([source_of('all', 'A'), depot], { relations: { todo: { owner: { kind: 'user' } } } });
    const [{ ver_g }] = await t.ask(reserve);
    const id = t.send({ type: 'sub', kind: 'todo', key: 'todo-1' });
    const idle = t.hub.flush();
    await tick();
    assert.deepEqual(t.heard().map((m) => [m.type, m.changes?.[0].kind]), [['tx', 'todo']], 'no ready while the referent is owed');
    depot.commit([{ kind: 'user', key: 'bo', data: { n: 1 } }]);
    row.resolve();
    await idle;
    const [pushed, ...answers] = t.heard();
    assert.deepEqual(pushed.changes.map((c) => [c.kind, c.pushed]), [['user', true]]);
    assert.deepEqual(answers, [{ type: 'ready', id, version: { ver_base: 'A', ver_g } }]);
    assert.equal(t.replayed().violation, null);
  });

  it('name in ready the version a tentative doc was sent at, though its send brings on a commit of another doc', async () => {
    const source = source_of('all', 'A');
    const hub = new Hub({ ver_base: 'H', sources: [source] });
    const got = [];
    let armed = false;
    const conn = hub.connect({ actor: 'ann', send: (m) => {
      got.push(m);
      if (armed && m.type === 'tx') { armed = false; source.commit([{ ...all, data: { n: 1 } }]); }
    } });
    conn.receive({ id: 1, ...reserve });
    await hub.flush();
    got.length = 0;
    armed = true;
    conn.receive({ type: 'sub', id: 2, kind: 'todo', key: 'todo-1' });
    await hub.flush();
    const [tx, ready] = got;
    assert.deepEqual(ready, { type: 'ready', id: 2, version: { ver_base: 'A', ver_g: tx.ver_g } });
    assert.equal(source.ver_g, tx.ver_g + 1);
  });

  it('keep a reserved key from every other source on the hub, and generate none that another holds', async () => {
    const [a, b] = [source_of('all', 'A'), source_of('b', 'B', [{ kind: 'todo', key: 'todo-1', data: {} }])];
    const t = talk([a, b]);
    const [, { result }] = await t.ask(reserve);
    assert.equal(result.key, 'todo-2', 'the other source holds todo-1');
    assert.throws(() => b.commit([{ kind: 'todo', key: 'todo-2', data: {} }]), /reserved for a tentative doc/);
    await assert.rejects(b.run('todo_add', 'todos', 'b', { todo: 'todo-2' }, { actor: 'ann' }), { class: 'denied', message: 'todo todo-2 is reserved' });
    assert.equal((await b.run('todo_new', 'todos', 'b', {}, { actor: 'bo' })).result.key, 'todo-3');
    assert.equal(b.docs.has('todo/todo-2'), false);
    await a.run('todo_add', 'todos', 'all', { todo: 'todo-2' }, { actor: 'ann' });
    assert.equal(a.docs.has('todo/todo-2'), true);
  });

  it('refuse a source that holds or reserved a doc another on the hub reserved, and register it on neither side', async () => {
    const a = source_of('all', 'A');
    const t = talk([a]);
    await t.ask(reserve);
    const holder = source_of('b', 'B', [{ kind: 'todo', key: 'todo-1', data: {} }]);
    const reserver = source_of('c', 'C');
    await reserver.run('todo_new', 'todos', 'c', {}, { actor: 'bo' });
    for (const s of [holder, reserver]) {
      assert.throws(() => t.hub.add(s), /todo\/todo-1 is reserved for a tentative doc/);
      assert.deepEqual([t.hub.sources, s.hubs.size], [[a], 0]);
    }
    assert.throws(() => new Hub({ ver_base: 'H2', sources: [holder, a] }), /todo\/todo-1 is reserved/);
  });

  it('hold a reservation before a send of the same action\'s change, and end it before a close that send brings on', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, authorize: { todos: open }, docs: [{ ...all, data: {} }],
      actions: { todos: { both(_, tx) { tx.set(this, { n: 1 }); return tx.tentative('todo'); } } } });
    const hub = new Hub({ ver_base: 'H', sources: [source] });
    const make = () => source.commit([{ kind: 'todo', key: 'todo-1', data: {} }]);
    const seen = [];
    const conn = hub.connect({ actor: 'ann', send: (m) => {
      if (!m.changes?.some((c) => c.data?.n === 1)) return;
      seen.push(source.reserved.has('todo/todo-1'));
      assert.throws(make, /reserved for a tentative doc/);
      conn.close();
    }, on_close: () => { seen.push(source.reserved.has('todo/todo-1')); make(); } });
    conn.receive({ type: 'sub', id: 1, ...all });
    conn.receive({ ...reserve, id: 2, name: 'both' });
    await hub.flush();
    assert.deepEqual([seen, source.reserved.size, source.docs.has('todo/todo-1')], [[true, false], 0, true]);
  });
});

// A transport hands each message on inside `send`, so a tab or its host can act, and commit, before `send` returns.
describe('a write that brings on another commit, or fails', () => {
  const sub = (id, kind, key, more) => ({ type: 'sub', id, kind, key, ...more });

  it('send each stream item once and in order to a tab behind one whose send commits again', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [{ kind: 'log', key: 'l', data: {}, stream: { id: 's', items: [] } }] });
    const hub = new Hub({ ver_base: 'H', sources: [source] });
    const got = { ann: [], bo: [] };
    const conns = ['ann', 'bo'].map((actor) => hub.connect({ actor, send: (m) => {
      got[actor].push(m);
      if (actor === 'ann' && m.changes?.[0].append?.items[0] === 'A') source.commit([{ kind: 'log', key: 'l', append: ['B'] }]);
    } }));
    for (const conn of conns) conn.receive(sub(1, 'log', 'l'));
    await hub.flush();
    source.commit([{ kind: 'log', key: 'l', append: ['A'] }]);
    for (const out of Object.values(got)) {
      const appends = out.slice(3).map((m) => [m.ver_g, m.changes[0].append.at, m.changes[0].append.items]);
      assert.deepEqual(appends, [[2, 0, ['A']], [3, 1, ['B']]]);
    }
  });

  it('send the txs in commit order to each hub of a source when a send on the first commits again', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [board('b', { n: 0 })] });
    const got = { ann: [], bo: [] };
    const hubs = ['ann', 'bo'].map((actor) => {
      const hub = new Hub({ ver_base: `H-${actor}`, sources: [source] });
      hub.connect({ actor, send: (m) => {
        got[actor].push(m);
        if (actor === 'ann' && m.changes?.[0].data?.n === 1) source.commit([{ kind: 'board', key: 'b', data: { n: 2 } }]);
      } }).receive(sub(1, 'board', 'b'));
      return hub;
    });
    for (const hub of hubs) await hub.flush();
    for (const out of Object.values(got)) out.length = 0;
    source.commit([{ kind: 'board', key: 'b', data: { n: 1 } }]);
    for (const out of Object.values(got)) assert.deepEqual(out.map((m) => [m.ver_g, m.changes[0].data.n]), [[2, 1], [3, 2]]);
  });

  it('close a connection whose write of a tx fails, send the tx to the others, and answer the action done', async (ctx) => {
    ctx.mock.method(console, 'error', () => {});
    const { hub, source, conn, ask } = setup({ docs: [board('b', { n: 0 })] });
    let broken = false;
    const closes = [];
    // Connected before `last`, so its write fails first.
    const bad = hub.connect({ actor: 'bo', send: () => { if (broken) throw new Error('write failed'); }, on_close: (code) => { closes.push(code); throw new Error('close failed'); } });
    const last = hub.connect({ actor: 'cy' });
    for (const c of [bad, last]) c.receive(sub(1, 'board', 'b'));
    await ask({ type: 'sub', kind: 'board', key: 'b' });
    last.take();
    broken = true;
    const out = await ask(method('set', 'b', { n: 1 }));
    assert.deepEqual(out.map((m) => [m.type, m.error]), [['tx', undefined], ['result', undefined]]);
    assert.deepEqual(last.take().map((m) => m.type), ['tx']);
    assert.deepEqual([bad.closed, closes, conn.closed, source.docs.get('board/b').data.n], [true, [1011], false, 1]);
  });

  it('serve a resume again when sending a member of its unchanged list brings on a change of the list', async () => {
    const list = { kind: 'list', key: 'all' };
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [{ ...list, data: { n: 0 }, members: [ref('job', 'one')] }, job('one', {})] });
    const hub = new Hub({ ver_base: 'H', sources: [source] });
    const steps = [{ event: 'connect' }];
    const conn = hub.connect({ actor: 'ann', send: (msg) => {
      steps.push({ from: 'server', msg });
      if (msg.changes?.some((c) => c.kind === 'job')) source.commit([{ ...list, patch: { n: 1 } }]);
    } });
    const ask = async (msg) => { steps.push({ from: 'client', msg }); conn.receive(msg); await hub.flush(); };
    await ask(sub(1, 'list', 'all', { push_members: false }));
    await ask(sub(2, 'list', 'all', { version: { ver_base: 'A', ver_g: 1 } }));
    assert.deepEqual(steps.at(-1).msg, { type: 'ready', id: 2, version: { ver_base: 'A', ver_g: 2 } });
    const seen = replay({ steps });
    assert.deepEqual([seen.violation, seen.docs['list/all'].data], [null, { n: 1 }]);
  });
});

describe('what a relayed change brings beside itself', () => {
  it('push a member with the list a change sends whole while a sub of the list loads', async () => {
    const list = ref('list', 'all');
    const loading = { wait: undefined };
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [{ ...list, data: {}, members: [ref('job', 'one')] }, job('one', {})],
      load: () => loading.wait });
    const t = talk([source]);
    const version = { ver_base: 'A', ver_g: 1 };
    const cache = [{ ...list, owner: 'r1', version, data: {}, members: [ref('job', 'one')] }];
    assert.deepEqual((await t.ask({ type: 'sub', ...list, version })).map((m) => m.unchanged), [true]);
    const gate = Promise.withResolvers();
    loading.wait = gate.promise;
    t.send({ type: 'sub', ...list, version });
    const idle = t.hub.flush();
    source.commit([{ ...list, data: { n: 1 } }]);
    assert.deepEqual(t.heard().map((m) => m.changes.map((c) => [c.key, c.members?.length, c.pushed])), [[['all', 1, undefined], ['one', undefined, true]]]);
    gate.resolve();
    await idle;
    assert.deepEqual(t.heard().map((m) => m.type), ['ready'], 'the member is sent once');
    assert.equal(t.replayed(cache).violation, null);
  });

  it('push the referent of a doc whose change is only an append left to its parts', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [{ kind: 'log', key: 'l', data: { owner: 'bo' }, stream: { id: 's', items: ['a'] } },
      { kind: 'user', key: 'bo', data: {} }] });
    const hub = new Hub({ ver_base: 'H', sources: [source], relations: { log: { owner: { kind: 'user' } } } });
    const conn = hub.connect({ actor: 'ann', drained: () => Promise.resolve(), buffered: () => 0 });
    conn.receive({ type: 'sub', id: 1, kind: 'log', key: 'l', version: { ver_base: 'A', ver_g: 1 }, offset: { stream: 's', end: 1 } });
    await hub.flush();
    assert.equal(conn.take().at(-1).unchanged, true);
    source.commit([{ kind: 'log', key: 'l', append: ['b'] }]);
    await hub.flush();
    assert.deepEqual(conn.take().flatMap((m) => m.changes).map((c) => [c.kind, c.pushed, c.append?.items]), [['user', true, undefined], ['log', undefined, ['b']]]);
  });

  it('say an owner is unreachable before a not_live sent in its name, though it no longer holds the doc', async () => {
    const [a, b] = [new Source({ owner: 'r1', ver_base: 'A', docs: [board('b', {})] }),
      new Source({ owner: 'r2', ver_base: 'B', docs: [{ ...board('b', undefined), not_live: { why: 'busy' } }] })];
    const t = talk([a, b]);
    await t.ask({ type: 'sub', kind: 'board', key: 'b' });
    a.commit([{ kind: 'board', key: 'b', gone: true }]);
    t.hub.reach(a, { why: 'away' });
    t.heard();
    b.commit([{ kind: 'board', key: 'b', not_live: { why: 'still busy' } }]);
    assert.deepEqual(t.heard().map((m) => [m.type, m.owner]), [['upstream', 'r1'], ['tx', 'r1']]);
  });
});

describe('two sources that hold one doc, and an answer that waited', () => {
  it('push a member in its list\'s own tx when that owner holds it, though another source comes first', async () => {
    const one = (n) => job('one', { n });
    const first = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [one(1)] });
    const second = new Source({ owner: 'r2', ver_base: 'B', ver_g: 1, docs: [one(2), { ...ref('list', 'all'), data: {}, members: [ref('job', 'one')] }] });
    const t = talk([first, second]);
    const pushed = (m) => m.changes?.map((c) => [m.owner, c.kind, c.data?.n]);
    assert.deepEqual((await t.ask({ type: 'sub', ...ref('list', 'all') })).map(pushed), [[['r2', 'list', undefined], ['r2', 'job', 2]], undefined]);
    assert.equal(t.replayed().violation, null);
    const later = talk([first, second]);
    await later.ask({ type: 'sub', ...ref('list', 'all'), version: { ver_base: 'B', ver_g: 1 } });
    second.commit([one(3)]);
    assert.deepEqual(later.heard().map(pushed), [[['r2', 'job', 3]]], 'also when it changes');
  });

  // The tab has not been sent the job: the first source's record of it is stale, and the holding list's source makes it later.
  for (const [order, keys] of [['the holding list first', ['held', 'named']], ['the holding list last', ['named', 'held']]]) {
    it(`push a job two lists name from the list source that holds it, ${order}`, async () => {
      const one = (n) => job('one', { n });
      const list = (key) => ({ ...ref('list', key), data: {}, members: [ref('job', 'one')] });
      const [old, holder, namer] = [['old', [one(1)]], ['holder', [list('held')]], ['namer', [list('named')]]]
        .map(([owner, docs]) => new Source({ owner, ver_base: owner, ver_g: 1, kinds: ['job'], docs }));
      old.stale = (id) => id === 'job/one';
      const t = talk([old, holder, namer]);
      for (const key of keys) await t.ask({ type: 'sub', ...ref('list', key) });
      holder.commit([one(2)]);
      assert.deepEqual(t.heard().flatMap((m) => m.changes.map((c) => [m.owner, c.key, c.data.n])), [['holder', 'one', 2]]);
      assert.equal(t.replayed().violation, null);
    });
  }

  it('push a doc made later that only the copy the tab was sent names, though another source with the list comes first', async () => {
    const list = (members) => ({ ...ref('list', 'all'), data: {}, members });
    const first = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [list([])] });
    const second = new Source({ owner: 'r2', ver_base: 'B', ver_g: 1, docs: [list([ref('job', 'one')])] });
    const t = talk([first, second]);
    await t.ask({ type: 'sub', ...ref('list', 'all'), version: { ver_base: 'B', ver_g: 1 } });
    second.commit([job('one', { n: 1 })]);
    assert.deepEqual(t.heard().flatMap((m) => m.changes.map((c) => [m.owner, c.key, c.pushed])), [['r2', 'one', true]]);
  });

  it('send every part of a stream from the source that sent its first, though another that holds the doc comes first', async () => {
    const log = { kind: 'log', key: 'l' };
    const [plain, streaming] = ['r1', 'r2'].map((owner) => new Source({ owner, ver_base: owner, ver_g: 1, docs: owner === 'r1' ? [{ ...log, data: {} }] : [] }));
    const hub = new Hub({ ver_base: 'H', sources: [plain, streaming], part_items: 1 });
    const conn = hub.connect({ actor: 'ann' });
    conn.receive({ type: 'sub', id: 1, ...log });
    await hub.flush();
    conn.take();
    streaming.commit([{ ...log, data: { n: 1 } }]);
    streaming.commit([{ ...log, stream: { id: 's', items: ['a', 'b', 'c'] } }]);
    await hub.flush();
    assert.deepEqual(conn.take().flatMap((m) => m.changes).flatMap((c) => c.append?.items ?? []), ['a', 'b', 'c']);
  });

  // A resume of `boards/all` at its version that turns the members on, and waits for `job/one` of another process.
  async function waiting() {
    const row = Promise.withResolvers();
    const { office, depot } = two_owners([ref('job', 'one')], []);
    depot.want = () => row.promise;
    const t = talk([office, depot]);
    const list = { type: 'sub', kind: 'boards', key: 'all' };
    await t.ask({ ...list, push_members: false });
    t.send({ ...list, version: { ver_base: 'A', ver_g: 7 } });
    return { office, t, row, idle: t.hub.flush() };
  }

  it('serve a resume again when its source kept a newer list from the connection while it waited', async () => {
    const { office, t, row, idle } = await waiting();
    office.defer = () => true;
    office.commit([{ kind: 'boards', key: 'all', patch: { n: 1 } }]);
    assert.deepEqual(t.heard(), []);
    row.resolve();
    await idle;
    assert.deepEqual(t.heard().map((m) => [m.type, m.ver_g ?? m.version.ver_g, m.unchanged]), [['tx', 8, undefined], ['ready', 8, undefined]]);
    assert.equal(t.replayed().violation, null);
  });

  it('say an owner is unreachable before a ready that waited, though it no longer holds the doc', async () => {
    const row = Promise.withResolvers();
    const { office, depot } = two_owners([ref('job', 'one')], []);
    depot.want = () => row.promise;
    const t = talk([office, depot]);
    t.send({ type: 'sub', kind: 'boards', key: 'all' });
    const idle = t.hub.flush();
    office.commit([{ kind: 'boards', key: 'all', gone: true }]);
    t.hub.reach(office, { why: 'away' });
    assert.deepEqual(t.heard().map((m) => m.type), ['tx', 'tx']);
    row.resolve();
    await idle;
    assert.deepEqual(t.heard().map((m) => m.type), ['upstream', 'ready']);
  });
});

describe('a tab that reads slower than its docs change', () => {
  const bytes = (msg) => Buffer.byteLength(JSON.stringify(msg));
  const SUB = { type: 'sub', kind: 'board', key: 'b' };

  it('close with 1013 the connection whose transport holds more than max_buffered unsent, and send every change to the others', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [board('b', { n: 0 })], authorize: { board: open },
      actions: { board: { async held(_, tx) { await gate; tx.set(this, { held: true }); } } } });
    const hub = new Hub({ ver_base: 'H', sources: [source], max_buffered: 1000 });
    // A transport that hands nothing on: every message it is given stays in its buffer.
    const slow = { got: [], unsent: 0, before: [], closed: null };
    const slow_conn = hub.connect({ actor: 'ann', buffered: () => slow.unsent, on_close: (code, why) => { slow.closed = { code, why }; },
      send: (m) => { slow.before.push(slow.unsent); slow.unsent += bytes(m); slow.got.push(m); } });
    const fast = [];
    const fast_conn = hub.connect({ actor: 'bo', buffered: () => 0, send: (m) => fast.push(m) });
    slow_conn.receive({ id: 1, ...SUB });
    fast_conn.receive({ id: 1, ...SUB });
    slow_conn.receive({ type: 'method', id: 2, req: 'r.held', name: 'held', kind: 'board', key: 'b', params: {}, version: null });
    hub.flush();
    await tick();
    assert.deepEqual([slow.closed, [...slow_conn.jobs]], [null, [2]], 'open below the bound, with an action still running');

    const pad = 'x'.repeat(300);
    let n = 0;
    while (!slow.closed && n < 20) source.commit([{ kind: 'board', key: 'b', patch: { n: ++n, pad } }]);
    assert.deepEqual(slow.closed, { code: 1013, why: 'slow reader' });
    assert.ok(slow.before.at(-1) <= 1000 && slow.unsent > 1000, `closed by the message that passed the bound: ${slow.before.at(-1)} then ${slow.unsent} bytes`);
    assert.ok(slow.before.every((b) => b <= 1000), 'and by no message before it');
    assert.deepEqual(slow_conn.abandoned, [2], 'its open id is abandoned, for the tab to send again');

    const sent = slow.got.length;
    source.commit([{ kind: 'board', key: 'b', patch: { n: ++n } }]);
    assert.equal(slow.got.length, sent, 'nothing more is sent on it');
    const seen = fast.filter((m) => m.type === 'tx').flatMap((m) => m.changes).map((c) => c.patch?.n).filter((v) => v !== undefined);
    assert.deepEqual(seen, Array.from({ length: n }, (_, i) => i + 1), 'the other connection was sent every change, in order');
    release();
    await hub.flush();
  });

  it('close with 1013 on the ack of a method: its id is abandoned, no job is left and the action never runs', async () => {
    let ran = 0;
    const source = new Source({ owner: 'r1', ver_base: 'A', docs: [board('b', {})], authorize: { board: open },
      actions: { board: { count() { ran += 1; } } } });
    const hub = new Hub({ ver_base: 'H', sources: [source], max_buffered: 100 });
    let unsent = 0;
    const conn = hub.connect({ actor: 'ann', buffered: () => unsent });
    unsent = 101;
    conn.receive({ id: 1, ...method('count', 'b') });
    assert.deepEqual([conn.take().at(-1).type, conn.closed, [...conn.jobs], conn.abandoned], ['ack', true, [], [1]]);
    await hub.flush();
    assert.equal(ran, 0);
  });

  it('close with 1013 when the answer itself passes the bound, abandoning no id', async () => {
    const { hub } = setup({ docs: [board('b', {})] });
    let unsent = 0;
    const closes = [];
    const conn = hub.connect({ actor: 'ann', buffered: () => unsent, on_close: (code, why) => closes.push([code, why]),
      send: (m) => { if (m.type === 'result') unsent = hub.max_buffered + 1; } });
    conn.receive({ id: 1, ...method('set', 'b', { n: 1 }) });
    await hub.flush();
    assert.deepEqual([closes, conn.abandoned], [[[1013, 'slow reader']], []]);
  });

  it('answer the resume of a tab closed as a slow reader with the current doc, on no patch base', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [board('b', { n: 0 })] });
    const hub = new Hub({ ver_base: 'H', sources: [source], max_buffered: 100 });
    let unsent = 0;
    const slow = hub.connect({ actor: 'ann', buffered: () => unsent, send: (m) => { if (m.type === 'tx') unsent += bytes(m); } });
    slow.receive({ id: 1, ...SUB });
    await hub.flush();
    // The tab read the sub's answer and nothing since: it holds the doc at A/1.
    unsent = 0;
    for (let n = 1; n <= 5; n++) source.commit([{ kind: 'board', key: 'b', patch: { n, pad: 'x'.repeat(60) } }]);
    assert.equal(slow.closed, true);

    const v = { ver_base: 'A', ver_g: 1 };
    const next = hub.connect({ actor: 'ann' });
    const steps = [{ event: 'connect' }, ...next.take().map((msg) => ({ from: 'server', msg }))];
    const sub = { id: 1, ...SUB, version: v };
    steps.push({ from: 'client', msg: sub });
    next.receive(sub);
    await hub.flush();
    const answer = next.take();
    assert.deepEqual(answer, [
      { type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 6, changes: [whole({ kind: 'board', key: 'b', data: { n: 5, pad: 'x'.repeat(60) } })] },
      { type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 6 } },
    ]);
    const seen = replay({ start: { cache: [{ kind: 'board', key: 'b', owner: 'r1', version: v, data: { n: 0 } }] }, steps: [...steps, ...answer.map((msg) => ({ from: 'server', msg }))] });
    assert.deepEqual([seen.violation, seen.docs['board/b'].data.n, seen.docs['board/b'].cached, seen.open], [null, 5, false, []]);
  });

  it('never close a connection whose transport reports no buffer, nor one at exactly the bound', () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [board('b', { n: 0 })] });
    const hub = new Hub({ ver_base: 'H', sources: [source], max_buffered: 10 });
    const plain = hub.connect({ actor: 'ann', send() {} });
    const at = hub.connect({ actor: 'bo', send() {}, buffered: () => 10 });
    const over = hub.connect({ actor: 'cy', send() {}, buffered: () => 11 });
    assert.deepEqual([plain.closed, at.closed, over.closed], [false, false, true]);
  });
});

describe('a source added while the hub runs serves what its connections already want', () => {
  const item = (key, data) => ({ kind: 'item', key, data });
  const office = () => two_owners([ref('job', 'j1'), ref('job', 'j9')], []).office;

  it('push what it holds of them once, and leave a doc an earlier source serves with that one', async () => {
    const t = talk([office()]);
    await t.ask({ type: 'sub', kind: 'boards', key: 'all' });
    assert.equal((await t.ask({ type: 'sub', kind: 'item', key: '1' }))[0].type, 'nosub');
    await t.ask({ type: 'sub', kind: 'item', key: '2' });
    await t.ask({ type: 'unsub', kind: 'item', key: '2' });
    const depot = new Source({ owner: 'depot', ver_base: 'N', ver_g: 3, docs: [job('j1', { n: 1 }), item('1', { n: 1 }), item('2', {}), item('3', {})] });
    t.hub.add(depot);
    assert.deepEqual(t.heard(), [
      { type: 'tx', owner: 'depot', ver_base: 'N', ver_g: 3,
        changes: [whole({ ...item('1', { n: 1 }), pushed: true }), whole({ ...job('j1', { n: 1 }), pushed: true })] },
    ], 'neither the doc the tab released nor one nobody asked for');
    depot.commit([{ kind: 'item', key: '1', patch: { n: 2 } }]);
    assert.deepEqual(t.heard()[0].changes, [{ kind: 'item', key: '1', patch: { n: 2 }, base: 3 }], 'subscribed from then on');
    t.hub.add(depot);
    assert.deepEqual(t.heard(), [], 'added again, it sends nothing again');
    const second = new RemoteSource({ kinds: ['job', 'item'] });
    t.hub.add(second);
    assert.deepEqual(t.hub.demand('job', 'j9'), [], 'job/j9 is the depot\'s to make: the second source counts no reader of it');
    assert.equal(t.replayed().violation, null);
  });

  it('ask a source in another process for them once it connects, and push one when its owner makes it', async () => {
    const t = talk([office()]);
    await t.ask({ type: 'sub', kind: 'boards', key: 'all' });
    await t.ask({ type: 'sub', kind: 'item', key: '1' });
    const remote = new RemoteSource({ kinds: ['item', 'job'] });
    t.hub.add(remote);
    assert.deepEqual(t.heard(), []);
    assert.deepEqual(t.hub.demand('item', '1').map((h) => [h.request, h.upstream]), [['standing', true]]);
    const sent = [];
    const upstream = remote.connect({ send: (line) => sent.push(JSON.parse(line)) });
    const say = (msg) => upstream.receive(JSON.stringify(msg));
    try {
      say({ type: 'welcome', owner: 'r', ver_base: 'R', actor: 'hub', proto: 1, build: 's' });
      const subs = sent.filter((m) => m.type === 'sub');
      assert.deepEqual(subs.map((m) => `${m.kind}/${m.key}`), ['item/1', 'job/j1', 'job/j9']);
      for (const { id } of subs) say({ type: 'nosub', id, error: { class: 'not_found', why: '' }, version: { ver_base: 'R', ver_g: 1 } });
      assert.deepEqual(t.heard(), []);
      const tx = { type: 'tx', owner: 'r', ver_base: 'R', ver_g: 2, changes: [whole({ ...item('1', { n: 1 }), pushed: true })] };
      say(tx);
      assert.deepEqual(t.heard(), [tx]);
      assert.equal(t.replayed().violation, null);
    } finally { t.conn.close(); remote.close(); }
  });

  it('push a doc its source loads after the load, and none whose load is refused or that the tab released meanwhile', async () => {
    const t = talk([]);
    for (const key of ['1', '2', '3']) await t.ask({ type: 'sub', kind: 'item', key });
    const gate = Promise.withResolvers();
    const depot = new Source({ owner: 'depot', ver_base: 'N', ver_g: 3, docs: [item('1', { n: 1 }), item('2', {}), item('3', {})],
      load: async ({ key }) => { await gate.promise; if (key === '2') throw new Refusal('denied', 'not yours'); } });
    t.hub.add(depot);
    assert.deepEqual(t.heard(), [], 'not before it is loaded');
    t.send({ type: 'unsub', kind: 'item', key: '3' });
    t.hub.flush();
    gate.resolve();
    await t.hub.flush();
    const heard = t.heard();
    assert.deepEqual(heard.map((m) => m.type), ['ready', 'tx']);
    assert.deepEqual(heard[1].changes, [whole({ ...item('1', { n: 1 }), pushed: true })]);
    depot.commit([{ kind: 'item', key: '2', data: { n: 2 } }]);
    assert.deepEqual([t.heard(), t.hub.demand('item', '2')], [[], []], 'nothing is pushed later to the connection it was denied');
    assert.equal(t.replayed().violation, null);
  });

  it('log a load that fails, and keep its request: the doc is pushed when it changes', async (ctx) => {
    const logged = ctx.mock.method(console, 'error', () => {});
    const t = talk([]);
    await t.ask({ type: 'sub', kind: 'item', key: '1' });
    const depot = new Source({ owner: 'depot', ver_base: 'N', ver_g: 3, docs: [item('1', { n: 1 })], load: () => Promise.reject(new Error('disk')) });
    t.hub.add(depot);
    await t.hub.flush();
    assert.deepEqual(logged.mock.calls.map((c) => c.arguments[1].message), ['disk']);
    assert.deepEqual(t.heard(), []);
    assert.deepEqual(t.hub.demand('item', '1').map((h) => h.request), ['standing']);
    depot.commit([{ kind: 'item', key: '1', data: { n: 2 } }]);
    assert.deepEqual(t.heard().flatMap((m) => m.changes).map((c) => c.data), [{ n: 2 }]);
    assert.equal(t.replayed().violation, null);
  });

  it('continues standing loads after a refused load throws during reader cleanup', async (ctx) => {
    const logged = ctx.mock.method(console, 'error', () => {});
    const t = talk([]);
    for (const key of ['1', '2']) await t.ask({ type: 'sub', kind: 'item', key });
    const source = new Source({ owner: 'depot', ver_base: 'N', docs: [item('2', {})],
      load: ({ key }) => { if (key === '1') throw new Refusal('denied', 'not yours'); } });
    source.unwant = () => { throw new Error('release failed'); };
    t.hub.add(source);
    await t.hub.flush();
    assert.deepEqual(logged.mock.calls.map((c) => c.arguments[1].message), ['release failed']);
    assert.deepEqual(t.heard().flatMap((msg) => msg.changes).map((c) => c.key), ['2']);
  });

  it('keep a request renewed by a sub answered during the load, when that load is then denied', async () => {
    const t = talk([]);
    await t.ask({ type: 'sub', kind: 'item', key: '1' });
    const gate = Promise.withResolvers();
    let loads = 0;
    const depot = new Source({ owner: 'depot', ver_base: 'N', ver_g: 3, docs: [item('1', { n: 1 })],
      load: () => (++loads === 1 ? gate.promise : undefined) });
    t.hub.add(depot);
    t.send({ type: 'sub', kind: 'item', key: '1' });
    const flushed = t.hub.flush(); // ends only with the gated load
    await tick();
    assert.equal(t.heard().at(-1).type, 'ready');
    gate.reject(new Refusal('denied', 'not yours'));
    await flushed;
    assert.deepEqual(t.hub.demand('item', '1').map((h) => h.request), ['standing']);
  });

  it('keep a request whose sub is open as its load starts, when that load is denied', async () => {
    const t = talk([]);
    await t.ask({ type: 'sub', kind: 'item', key: '1' });
    t.send({ type: 'sub', kind: 'item', key: '1' });
    const gate = Promise.withResolvers();
    let loads = 0;
    const depot = new Source({ owner: 'depot', ver_base: 'N', ver_g: 3, kinds: ['item'],
      load: () => (++loads === 1 ? gate.promise : undefined) });
    t.hub.add(depot);
    const flushed = t.hub.flush(); // ends only with the gated load
    await tick();
    assert.equal(t.heard().at(-1).error.class, 'not_found', 'the open sub is answered first');
    gate.reject(new Refusal('denied', 'not yours'));
    await flushed;
    assert.deepEqual(t.hub.demand('item', '1').map((h) => h.request), ['standing']);
    depot.commit([{ kind: 'item', key: '1', data: { n: 1 } }]);
    assert.deepEqual(t.heard().flatMap((m) => m.changes).map((c) => c.data), [{ n: 1 }]);
    assert.equal(t.replayed().violation, null);
  });

  it('push no doc at the end of an earlier source\'s load, while the load of the source that holds it is open', async () => {
    const t = talk([]);
    await t.ask({ type: 'sub', kind: 'item', key: '1' });
    const [first, second] = [Promise.withResolvers(), Promise.withResolvers()];
    t.hub.add(new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['item'], load: () => first.promise }));
    t.hub.add(new Source({ owner: 'depot', ver_base: 'N', ver_g: 3, docs: [item('1', { n: 1 })], load: () => second.promise }));
    const flushed = t.hub.flush(); // ends only with both gated loads
    first.resolve();
    await tick();
    assert.deepEqual(t.heard(), [], 'the source that holds it can still refuse it');
    second.reject(new Refusal('denied', 'not yours'));
    await flushed;
    assert.deepEqual([t.heard(), t.hub.demand('item', '1')], [[], []], 'and its refusal ends the request');
  });

  it('keep a request at the source that serves its doc now, when the load of an earlier source is denied', async () => {
    const t = talk([]);
    await t.ask({ type: 'sub', kind: 'item', key: '1' });
    const gate = Promise.withResolvers();
    t.hub.add(new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['item'], load: () => gate.promise }));
    const remote = new RemoteSource({ serves: (kind) => kind === 'item' });
    t.hub.add(remote);
    gate.reject(new Refusal('denied', 'not yours'));
    await t.hub.flush();
    assert.deepEqual(t.hub.demand('item', '1').map((h) => [h.request, h.upstream]), [['standing', true]]);
    const upstream = remote.connect({ send() {} });
    const say = (msg) => upstream.receive(JSON.stringify(msg));
    try {
      say({ type: 'welcome', owner: 'r', ver_base: 'R', actor: 'hub', proto: 1, build: 's' });
      const tx = { type: 'tx', owner: 'r', ver_base: 'R', ver_g: 2, changes: [whole({ ...item('1', { n: 1 }), pushed: true })] };
      say(tx);
      assert.deepEqual(t.heard(), [tx]);
      assert.equal(t.replayed().violation, null);
    } finally { t.conn.close(); remote.close(); }
  });

  for (const [how, end, logs = []] of [
    ['finds no doc', (gate) => gate.reject(new Refusal('not_found', 'no item 1'))],
    ['ends without one', (gate) => gate.resolve()],
    ['is denied', (gate) => gate.reject(new Refusal('denied', 'not yours'))],
    ['fails', (gate) => gate.reject(new Error('disk')), ['disk']],
  ]) {
    it(`answer a sub with its doc when the load of an earlier source, open as it is added, ${how}`, async (ctx) => {
      const logged = ctx.mock.method(console, 'error', () => {});
      const gate = Promise.withResolvers();
      const t = talk([new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['item'], load: () => gate.promise })]);
      t.send({ type: 'sub', kind: 'item', key: '1' });
      const flushed = t.hub.flush(); // ends only with the gated load
      await tick();
      const loaded = [];
      const depot = new Source({ owner: 'depot', ver_base: 'N', ver_g: 3, docs: [item('1', { n: 1 })], load: ({ key }) => { loaded.push(key); } });
      t.hub.add(depot);
      assert.deepEqual(t.heard(), []);
      end(gate);
      await flushed;
      assert.deepEqual(t.heard(), [
        { type: 'tx', owner: 'depot', ver_base: 'N', ver_g: 3, changes: [whole(item('1', { n: 1 }))] },
        { type: 'ready', id: 1, version: { ver_base: 'N', ver_g: 3 } },
      ]);
      assert.deepEqual(loaded, ['1'], 'the source that serves it is asked');
      assert.deepEqual(logged.mock.calls.map((c) => c.arguments[1].message), logs, 'a failure no answer tells the tab of is logged');
      assert.equal(t.replayed().violation, null);
    });
  }

  it('count a connection no longer at an earlier source in another process that denied it the doc', async () => {
    const remote = new RemoteSource({ kinds: ['item'] });
    const t = talk([remote]);
    const sent = [];
    const upstream = remote.connect({ send: (line) => sent.push(JSON.parse(line)) });
    const say = (msg) => upstream.receive(JSON.stringify(msg));
    try {
      say({ type: 'welcome', owner: 'r', ver_base: 'R', actor: 'hub', proto: 1, build: 's' });
      t.send({ type: 'sub', kind: 'item', key: '1' });
      const flushed = t.hub.flush(); // ends only with the answer of `remote`
      t.hub.add(new Source({ owner: 'depot', ver_base: 'N', ver_g: 3, docs: [item('1', { n: 1 })] }));
      say({ type: 'nosub', id: sent.find((m) => m.type === 'sub').id, error: { class: 'denied', why: 'not yours' } });
      await flushed;
      assert.deepEqual(t.heard().map((m) => m.type), ['tx', 'ready']);
      assert.deepEqual(t.hub.demand('item', '1').map((h) => [h.subscribed, h.upstream]), [[true, false]]);
    } finally { t.conn.close(); remote.close(); }
  });

  for (const [how, end, expected] of [
    ['both load, one after the other', () => {}, ['1', '2']],
    ['the waiting doc is released', (t) => t.send({ type: 'unsub', kind: 'item', key: '2' }), ['1']],
    ['the connection closes', (t) => t.hub.close(t.conn), ['1']],
  ]) {
    it(`load standing docs one at a time: ${how}`, async () => {
      const t = talk([]);
      for (const key of ['1', '2']) await t.ask({ type: 'sub', kind: 'item', key });
      const gate = Promise.withResolvers();
      const loaded = [];
      t.hub.add(new Source({ owner: 'depot', ver_base: 'N', docs: [item('1', {}), item('2', {})],
        load: ({ key }) => { loaded.push(key); return gate.promise; } }));
      assert.deepEqual(loaded, ['1'], 'the second waits for the first');
      end(t);
      const flushed = t.hub.flush(); // ends only with the gated loads
      gate.resolve();
      await flushed;
      assert.deepEqual(loaded, expected);
    });
  }

  it('count the views of a doc it holds', async () => {
    const t = talk([]);
    t.conn.receive({ type: 'viewed', kind: 'item', key: '1' });
    await t.hub.flush();
    const depot = new Source({ owner: 'depot', ver_base: 'N', docs: [item('1', {})] });
    t.hub.add(depot);
    await tick();
    assert.deepEqual(depot.docs.get('item/1').fields.viewers, ['ann']);
  });
});
