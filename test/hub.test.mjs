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
import { Hub, KEEP_REQS, Refusal, Source, WORKING_MS } from '../gad/hub.mjs';
import { RemoteSource } from '../gad/hub-source.mjs';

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
  it('send a doc seeded without a ver_g at a ver_g of 1', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', docs: [board('b', {})] });
    const hub = new Hub({ ver_base: 'H', sources: [source] });
    const conn = hub.connect({ actor: 'ann' });
    conn.take();
    conn.receive({ type: 'sub', id: 1, kind: 'board', key: 'b', version: null });
    await hub.flush();
    const [tx, ready] = conn.take();
    assert.deepEqual([source.ver_g, source.docs.get('board/b').ver_g, tx.ver_g, ready.version.ver_g], [1, 1, 1, 1]);
  });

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

  it('keep a req still waiting, however many later runs are answered', async () => {
    let runs = 0;
    let release;
    const gate = new Promise((r) => { release = r; });
    const actions = { board: { async wait() { runs++; await gate; }, noop() {} } };
    const source = new Source({ owner: 'r1', ver_base: 'A', authorize: { board: open }, docs: [board('b', {})], actions });
    const first = source.run('wait', 'board', 'b', {}, { actor: 'ann', req: 't.1' });
    await Promise.all(Array.from({ length: KEEP_REQS }, (_, i) => source.run('noop', 'board', 'b', {}, { actor: 'ann', req: `u.${i}` })));
    const again = source.run('wait', 'board', 'b', {}, { actor: 'ann', req: 't.1' });
    release();
    assert.equal(await again, await first);
    assert.equal(runs, 1);
  });

  it('keep no req for a refusal or a dry run, which changed nothing', async () => {
    let fail = true;
    const actions = { board: { flaky(_, tx) { if (fail) throw new Refusal('transient', 'busy'); tx.set(this, { ok: true }); return 'ok'; } } };
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, authorize: { board: open }, docs: [board('b', {})], actions });
    await assert.rejects(source.run('flaky', 'board', 'b', {}, { actor: 'ann', req: 't.1' }), /busy/);
    fail = false;
    assert.equal((await source.run('flaky', 'board', 'b', {}, { actor: 'ann', req: 't.1' })).result, 'ok', 'the resend runs');
    await source.run('set', 'board', 'b', { n: 1, dry_run: true }, { actor: 'ann', req: 't.2' });
    assert.equal(source.done.has('ann\nt.2'), false);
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
    const before = [source.ver_g, source.docs.get('board/b'), source.docs.get('board/c'), source.pending.size];
    assert.throws(() => source.commit([{ kind: 'board', key: 'b', gone: true }, { kind: 'board', key: 'x', gone: true }]), /does not have/);
    assert.throws(() => source.commit([{ kind: 'board', key: 'c', patch: { n: 2 } }, { kind: 'board', key: 'c', patch: { n: 3 }, append: ['x'] }]), /beside a patch/);
    assert.throws(() => source.commit([{ kind: 'board', key: 'c', data: { n: 4 } }], { ver_g: 1 }), RangeError);
    assert.deepEqual([source.ver_g, source.docs.get('board/b'), source.docs.get('board/c'), source.pending.size], before);
    assert.deepEqual(conn.take(), [], 'a rejected batch is relayed to nobody');
    assert.deepEqual(source.commit([{ kind: 'board', key: 'c', patch: { n: 5 } }]), { owner: 'r1', ver_base: 'A', ver_g: 2 });
    const [tx, ...rest] = conn.take();
    assert.deepEqual([tx.ver_g, rest], [2, []]);
    assert.deepEqual(tx.changes.map((c) => [c.key, c.data ?? c.patch, c.viewers]), [['c', { n: 5 }, undefined], ['b', undefined, ['bo']]]);
    assert.deepEqual(source.docs.get('board/b').data, { n: 1 });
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
    assert.equal(source.fluxes.size, 0);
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
      assert.deepEqual([...remote.wants.get('job/new')], [eager], 'only the eager reader wants the member upstream');
      tx(2, [{ ...row, data: { n: 1 } }]);
      say({ type: 'ready', id: asks()[1].id, version: at(2) });
      assert.deepEqual(eager.take().map((m) => m.changes.map((c) => c.key)), [['all', 'new']]);
      assert.deepEqual(thin.take(), []);
      // Another list update is held, but this time its reader switches modes before the row exists.
      tx(3, [{ ...list, members: [row, ref('job', 'later')] }]);
      assert.deepEqual(eager.take(), []);
      eager.receive({ type: 'sub', id: 2, ...list, version: at(2), push_members: false });
      await hub.flush();
      // The held list, then the resume's own answer: the doc whole.
      assert.deepEqual(eager.take().map((m) => m.changes?.map((c) => c.key) ?? m.type), [['all'], ['all'], 'ready']);
      assert.deepEqual([...remote.wants.keys()].sort(), ['job/new', 'list/all']);
      assert.equal(sent.at(-1).type, 'unsub');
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
      assert.deepEqual([...remote.wants.keys()], []);
      assert.deepEqual(sent.slice(before).map((m) => m.type).filter((t) => t !== 'unsub'), []);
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
    assert.deepEqual([...conn.subs].sort(), ['board/b1', 'boards/all', 'user/ann'], 'a member is subscribed as a pushed doc is');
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
    assert.deepEqual([...t.conn.subs], ['boards/all']);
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
    assert.deepEqual([...t.conn.subs], ['boards/all', 'job/j9']);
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
    assert.deepEqual([t.heard(), [...t.conn.subs]], [[], ['boards/all']], 'released: neither pushed nor subscribed');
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
    assert.deepEqual([[...t.conn.subs], [...t.conn.asked]], [['job/j1'], ['job/j9', 'job/j1']], 'a refused sub subscribes nothing and is kept');
    depot.commit([{ kind: 'job', key: 'j9', data: { n: 9 } }]);
    assert.deepEqual(t.heard(), [
      { type: 'tx', owner: 'depot', ver_base: 'N', ver_g: 4, changes: [whole({ kind: 'job', key: 'j9', data: { n: 9 }, pushed: true })] },
    ]);
    depot.commit([{ kind: 'job', key: 'j1', gone: true }]);
    assert.deepEqual([t.heard()[0].changes, [...t.conn.subs]], [[{ kind: 'job', key: 'j1', gone: true }], ['job/j9']], 'gone ends the subscription');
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
    assert.deepEqual([...t.conn.asked], [], 'an unsub ends what the hub kept');
    depot.commit([{ kind: 'job', key: 'j9', data: { n: 9 } }, { kind: 'job', key: 'j1', data: { n: 2 } }]);
    assert.deepEqual([t.heard(), other.heard(), [...t.conn.subs]], [[], [], []]);
    assert.equal(t.replayed().violation, null);
  });

  it('push no created doc once the list dropped it', async () => {
    const { office, depot } = two_owners([ref('job', 'j1'), ref('job', 'j9')], [job('j1', {})]);
    const t = talk([office, depot]);
    await t.ask({ type: 'sub', kind: 'boards', key: 'all' });
    office.commit([{ kind: 'boards', key: 'all', members: [ref('job', 'j1')] }]);
    assert.deepEqual(t.heard().map((m) => m.owner), ['r1']);
    depot.commit([{ kind: 'job', key: 'j9', data: { secret: 1 } }]);
    assert.deepEqual([t.heard(), [...t.conn.subs]], [[], ['boards/all', 'job/j1']], 'neither pushed nor subscribed');
    assert.equal(t.replayed().violation, null);
  });

  it('push no created doc once the tab unsubscribed the list that named it', async () => {
    const { office, depot } = two_owners([ref('job', 'j1'), ref('job', 'j9')], [job('j1', {})]);
    const t = talk([office, depot]);
    await t.ask({ type: 'sub', kind: 'boards', key: 'all' });
    await t.ask({ type: 'unsub', kind: 'boards', key: 'all' });
    depot.commit([{ kind: 'job', key: 'j9', data: { secret: 1 } }]);
    assert.deepEqual([t.heard(), [...t.conn.subs]], [[], ['job/j1']], 'neither pushed nor subscribed');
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
    assert.deepEqual([t.heard(), [...t.conn.subs]], [[], ['board/b1']], 'neither pushed nor subscribed');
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
    assert.deepEqual([...t.conn.subs], ['boards/all'], 'the resume subscribed no member');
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
    assert.deepEqual([...conn.subs], []);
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

  it('send every field with a whole doc that stands in for a patch the connection cannot apply', async () => {
    const { source, conn, ask } = setup({ docs: [board('b', { n: 1 })] });
    await ask({ type: 'sub', kind: 'board', key: 'b' });
    source.commit([{ kind: 'board', key: 'b', lock: { why: 'closing' } }]);
    conn.take();
    conn.held.delete('board/b'); // the connection was not sent the version the patch builds on
    source.commit([{ kind: 'board', key: 'b', patch: { n: 2 } }]);
    assert.deepEqual(conn.take()[0].changes, [{ kind: 'board', key: 'b', data: { n: 2 }, flux: null, viewers: null, lock: { why: 'closing' }, not_live: null }]);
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

  for (const [when, wait] of [['before', 0], ['after', 40]]) {
    it(`take back a closed tab's mark when a flux of its field is refused ${when} its delay ends`, async () => {
      const { source, hub, conn, ask } = setup({ docs: [board('b', {})], leaving_ms: 20 });
      const mark = { type: 'flux', kind: 'board', key: 'b', field: 'name', value: 'Ma' };
      await ask(mark);
      const flux = source.flux.bind(source);
      let refuse;
      source.flux = () => new Promise((_, reject) => { refuse = reject; });
      const bo = hub.connect({ actor: 'bo' });
      bo.receive({ ...mark, id: 1, value: 'Bo' });
      const idle = hub.flush();
      source.flux = flux;
      hub.close(conn);
      await new Promise((r) => setTimeout(r, wait));
      refuse(new Refusal('denied', 'no'));
      await idle;
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(source.docs.get('board/b').fields.flux, null);
      assert.equal(hub.fluxers.size, 0);
    });
  }

  it('publish no mark of a removed doc on one made again', async () => {
    const { source, hub, ask } = setup({ docs: [board('b', {})] });
    const mark = { type: 'flux', kind: 'board', key: 'b', field: 'name', value: 'Ma' };
    await ask(mark);
    source.commit([{ kind: 'board', key: 'b', gone: true }]);
    source.commit([{ kind: 'board', key: 'b', data: {} }]);
    const bo = hub.connect({ actor: 'bo' });
    bo.receive({ ...mark, id: 1, value: 'Bo' });
    bo.receive({ type: 'unflux', id: 2, kind: 'board', key: 'b', field: 'name' });
    await hub.flush();
    assert.equal(source.docs.get('board/b').fields.flux, null);
  });

  it('restore no mark of a removed doc when an unflux of it is refused', async () => {
    const { source, hub, conn, ask } = setup({ docs: [board('b', {})] });
    await ask({ type: 'flux', kind: 'board', key: 'b', field: 'name', value: 'Ma' });
    let refuse;
    source.flux = () => new Promise((_, reject) => { refuse = reject; });
    conn.receive({ type: 'unflux', id: 9, kind: 'board', key: 'b', field: 'name' });
    const idle = hub.flush();
    source.commit([{ kind: 'board', key: 'b', gone: true }]);
    source.commit([{ kind: 'board', key: 'b', data: {} }]);
    refuse(new Refusal('denied', 'no'));
    await idle;
    assert.equal(hub.fluxers.size, 0);
  });

  for (const [when, wait] of [['before', 0], ['after', 40]]) {
    it(`take back a closed tab's mark when its unflux is refused ${when} its delay ends`, async () => {
      const { source, hub, conn, ask } = setup({ docs: [board('b', {})], leaving_ms: 20 });
      await ask({ type: 'flux', kind: 'board', key: 'b', field: 'name', value: 'Ma' });
      const flux = source.flux.bind(source);
      let refuse;
      source.flux = () => new Promise((_, reject) => { refuse = reject; });
      conn.receive({ type: 'unflux', id: 9, kind: 'board', key: 'b', field: 'name' });
      const idle = hub.flush();
      source.flux = flux;
      hub.close(conn);
      await new Promise((r) => setTimeout(r, wait));
      refuse(new Refusal('denied', 'no'));
      await idle;
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(source.docs.get('board/b').fields.flux, null);
      assert.equal(hub.fluxers.size, 0);
    });
  }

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
    assert.deepEqual([[...conn.held.keys()], [...conn.subs]], [['boards/all'], ['boards/all']], 'the answer records no member as sent and subscribes none');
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

  it('answer a resume with the doc, never unchanged, when it pushed the doc at another version on this connection', async () => {
    const { office, depot } = two_owners([ref('job', 'j1')], [{ ...job('j1', { n: 1 }), ver_g: 3 }], { depot_g: 8 });
    const cache = [{ kind: 'job', key: 'j1', owner: 'depot', version: { ver_base: 'N', ver_g: 5 }, data: { n: 1 } }];
    const t = talk([office, depot]);
    await t.ask({ type: 'sub', kind: 'boards', key: 'all' });
    assert.deepEqual(t.conn.held.get('job/j1'), { ver_base: 'N', ver_g: 8 }, 'pushed at the owner\'s current ver_g');
    const out = await t.ask({ type: 'sub', kind: 'job', key: 'j1', version: { ver_base: 'N', ver_g: 5 } });
    assert.deepEqual(out.map((m) => [m.type, m.unchanged ?? false, m.version?.ver_g ?? m.ver_g]), [['tx', false, 8], ['ready', false, 8]]);
    depot.commit([{ kind: 'job', key: 'j1', patch: { n: 2 } }]);
    assert.equal(t.heard()[0].changes[0].base, 8, 'a later patch is based on what the connection holds');
    const seen = t.replayed(cache);
    assert.deepEqual([seen.violation, seen.docs['job/j1'].data, seen.resync], [null, { n: 2 }, []]);
  });

  it('answer a resume with the doc, never unchanged, when the tab unsubscribed it after its push at another version', async () => {
    const { office, depot } = two_owners([ref('job', 'j1')], [{ ...job('j1', { n: 1 }), ver_g: 3 }], { depot_g: 8 });
    const cache = [{ kind: 'job', key: 'j1', owner: 'depot', version: { ver_base: 'N', ver_g: 5 }, data: { n: 1 } }];
    const t = talk([office, depot]);
    await t.ask({ type: 'sub', kind: 'boards', key: 'all' });
    await t.ask({ type: 'unsub', kind: 'job', key: 'j1' });
    assert.deepEqual([t.conn.subs.has('job/j1'), t.conn.held.get('job/j1')], [false, { ver_base: 'N', ver_g: 8 }], 'the unsub keeps what it was sent at');
    const out = await t.ask({ type: 'sub', kind: 'job', key: 'j1', version: { ver_base: 'N', ver_g: 5 } });
    assert.deepEqual(out.map((m) => [m.type, m.unchanged ?? false, m.version?.ver_g ?? m.ver_g]), [['tx', false, 8], ['ready', false, 8]]);
    depot.commit([{ kind: 'job', key: 'j1', patch: { n: 2 } }]);
    assert.equal(t.heard()[0].changes[0].base, 8, 'a later patch is based on what the connection holds');
    const seen = t.replayed(cache);
    assert.deepEqual([seen.violation, seen.docs['job/j1'].data, seen.resync], [null, { n: 2 }, []]);
  });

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
    assert.equal(hub.running, null, 'no run is kept once it ended');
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
    assert.deepEqual([got.at(-1), [...conn.jobs], hub.queue.length], ['ready3', [], 0]);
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
    assert.deepEqual([[...t.conn.jobs], idle, t.hub.running instanceof Promise], [[slow], false, true], 'only the slow action is open, and the hub is not idle');
    held.resolve();
    await t.hub.flush();
    const end = t.heard();
    assert.deepEqual(end.map((m) => m.type), ['tx', 'result'], 'its tx before its result (rule 10)');
    assert.deepEqual([end[0].changes[0].data, end[1].id, idle, t.hub.running], [{ n: 0, slow: true }, slow, true, null]);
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
    assert.deepEqual([[...t.conn.jobs], [...t.conn.subs], source.docs.get('board/b').data], [[sub], ['board/c'], { n: 7 }]);
    loaded.resolve();
    await t.hub.flush();
    assert.deepEqual(t.heard(), [
      { type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 2, changes: [whole({ kind: 'board', key: 'b', data: { n: 7 } })] },
      { type: 'ready', id: sub, version: { ver_base: 'A', ver_g: 2 } },
    ], 'the doc as it is when the load ends');
    assert.equal(t.replayed().violation, null);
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
    assert.deepEqual([answers(t.heard()), [...t.conn.subs]], [['ready 1', 'ready 2'], []], 'in the order sent: the connection ends unsubscribed');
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
    assert.deepEqual([answers(t.heard()), [...t.conn.subs], t.conn.turns.size], [['ready 4', 'ready 5', 'ready 6'], ['board/b'], 0],
      'sub, unsub, sub: the connection ends subscribed');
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
    assert.deepEqual([answers(got), [...conn.jobs], hub.running], [['ready 2', 'result 1'], [], null]);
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
    assert.deepEqual([[...t.conn.subs], [...t.conn.asked], [...t.conn.jobs]], [[], [], []]);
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

  it('keep the push_members of a sub whose load finds no doc, and undo it when the load fails otherwise', async () => {
    let error = new Refusal('not_found', 'no list all');
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['list'], docs: [job('one', {})], load: () => Promise.reject(error) });
    const t = talk([source]);
    const list = ref('list', 'all');
    await t.ask({ type: 'sub', ...list, push_members: false });
    source.commit([{ ...list, data: {}, members: [ref('job', 'one')] }]);
    assert.deepEqual(t.heard().flatMap((m) => m.changes).map((c) => c.key), ['all'], 'the member is left to the tab');
    assert.equal(t.replayed().violation, null);

    const denied = talk([source]);
    error = new Refusal('denied', 'no');
    await denied.ask({ type: 'sub', ...list, push_members: false });
    assert.equal(denied.conn.without_members.size, 0);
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
    assert.deepEqual([[...t.conn.jobs], [...t.conn.working.keys()]], [[sub, act], [sub, act]], 'still open, neither answered by a working');
    loaded.resolve();
    held.resolve();
    await t.hub.flush();
    const answered = hear().length;
    assert.deepEqual([answers(got).slice(-2).sort(), [...t.conn.jobs], t.conn.working.size], [[`ready ${sub}`, `result ${act}`], [], 0]);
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
    assert.deepEqual([t.conn.working.size, t.conn.abandoned], [0, [sub, unsub]]);
    const closed = hear().length;
    await sleep(40);
    assert.equal(got.length + t.conn.out.length, closed, 'a closed connection is sent nothing');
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

  it('cuts a large live append into parts, leaves later appends to them, and answers the action after the last', async () => {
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
    const parts = appends(out.slice(0, -1));
    assert.deepEqual(out.at(-1), { type: 'result', id: 2, result: 'written', versions: [{ owner: 'r1', ver_base: 'A', ver_g: 2 }] });
    assert.ok(parts.length > 5);
    assert.deepEqual(parts.flatMap((p) => p.items), lines(2, 62), 'the action\'s items and the later ones, each once, in order');
    for (const p of parts) assert.ok(bytes(p.items) <= 512);
  });

  for (const [when, soon] of [['as the last part is sent', (f) => f()], ['just after the last part', queueMicrotask]]) {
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
      assert.equal(conn.parts.size, 0);
      assert.equal(replay({ steps }).violation, null);
    });
  }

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

  it('takes back the items a rejected batch appended before its failing change', () => {
    const { source, conn } = logs({ n: 3 });
    const st = source.docs.get('log/l').stream;
    const end = st.items.at(-1).end;
    assert.throws(() => source.commit([{ ...LOG, append: ['a'] }, { kind: 'board', key: 'b', append: ['x'] }]), /has no stream/);
    assert.deepEqual([st.items.length, st.items.at(-1).end, source.docs.get('log/l').stream, source.ver_g, conn.take()], [3, end, st, 1, []]);
    source.commit([{ ...LOG, append: ['a'] }]);
    assert.deepEqual([st.items.length, st.items.at(-1).end], [4, end + 2]);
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
  function lists() {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['todo'], authorize: { todo: open, todos: open }, actions,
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

  it('send a tentative doc again under the new ver_base when its owner starts again', async () => {
    const { source, t } = lists();
    await t.ask(act('todo_new'));
    source.restart('B');
    const again = t.heard().find((m) => m.changes.some((c) => c.kind === 'todo'));
    assert.deepEqual(again, { type: 'tx', owner: 'r1', ver_base: 'B', ver_g: 1, changes: [tentative('todo-1')] });
    assert.equal(t.replayed().violation, null);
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
    assert.deepEqual([hub.conns.has(slow_conn), slow_conn.abandoned], [false, [2]], 'its open id is abandoned, for the tab to send again');

    const sent = slow.got.length;
    source.commit([{ kind: 'board', key: 'b', patch: { n: ++n } }]);
    assert.equal(slow.got.length, sent, 'nothing more is sent on it');
    const seen = fast.filter((m) => m.type === 'tx').flatMap((m) => m.changes).map((c) => c.patch?.n).filter((v) => v !== undefined);
    assert.deepEqual(seen, Array.from({ length: n }, (_, i) => i + 1), 'the other connection was sent every change, in order');
    release();
    await hub.flush();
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
