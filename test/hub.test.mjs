// The in-memory hub (gad/hub.mjs): every wire fixture a correct hub can
// produce is replayed against it from its `hub` section (protocol/wire.md,
// *Replaying a fixture against a hub*), and its source-side contracts are
// tested directly: actions, collections and pushed relations, presence and
// flux, restarts, transport faults, request accounting and the drain.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { compare, load_fixtures, replay } from '../protocol/replay.mjs';
import { Hub, Refusal, Source } from '../gad/hub.mjs';

const fixtures = load_fixtures();

// Canonical JSON, so messages compare whatever their key order.
const canon = (v) => JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));

/**
 * Replays a fixture's client steps and hub events against a Hub. Returns the
 * conversation the hub actually produced, and per connection the server
 * messages it sent and the fixture's.
 */
async function drive(fixture) {
  const spec = fixture.hub;
  const sources = new Map(spec.sources.map((s) => [s.owner, new Source(s)]));
  const make = (ver_base) => new Hub({ ver_base, build: spec.build, sources: [...sources.values()], relations: spec.relations ?? {} });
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
      else throw new Error(`${fixture.name}: unknown hub op ${op.op}`);
    }
    if (step.event === 'connect') {
      conns.push(hubs.at(-1).connect({ actor: spec.actor }));
      steps.push(step);
    } else if (step.event === 'close') {
      conns[conn_no(step) - 1].close();
      steps.push(step);
    } else if (step.from === 'client') {
      conns[conn_no(step) - 1].receive(step.msg);
      steps.push({ ...step, conn: conn_no(step) });
    } else {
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

// A source and a hub with one connection for user:ann, subscribed to nothing.
function setup({ docs = [], actions, authorize, relations, kinds = [] } = {}) {
  const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds, docs, actions, authorize });
  const hub = new Hub({ ver_base: 'H', sources: [source], relations });
  const conn = hub.connect({ actor: 'ann' });
  conn.take();
  let id = 0;
  // The answers, without a method's ack, which 'ack a method on receipt' pins.
  const ask = async (msg) => { conn.receive({ id: ++id, ...msg }); await hub.flush(); return conn.take().filter((m) => m.type !== 'ack'); };
  return { source, hub, conn, ask };
}

const board = (key, data) => ({ kind: 'board', key, data });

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
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [board('b', { n: 0 })], actions });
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

  it('keep no req for a refusal or a dry run, which changed nothing', async () => {
    let fail = true;
    const actions = { board: { flaky(_, tx) { if (fail) throw new Refusal('transient', 'busy'); tx.set(this, { ok: true }); return 'ok'; } } };
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [board('b', {})], actions });
    await assert.rejects(source.run('flaky', 'board', 'b', {}, { actor: 'ann', req: 't.1' }), /busy/);
    fail = false;
    assert.equal((await source.run('flaky', 'board', 'b', {}, { actor: 'ann', req: 't.1' })).result, 'ok', 'the resend runs');
    await source.run('set', 'board', 'b', { n: 1, dry_run: true }, { actor: 'ann', req: 't.2' });
    assert.equal(source.done.has('ann\nt.2'), false);
  });

  it('answer a resent req on another hub with the stored answer, without running it again', async () => {
    let runs = 0;
    const actions = { board: { inc(_, tx) { runs++; tx.set(this, { n: this.data.n + 1 }); return 'inc'; } } };
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [board('b', { n: 0 })], actions });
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

  it('give every kind a built-in set that merges params, and answer no change with empty versions', async () => {
    const { ask } = setup({ docs: [board('b', { name: 'Main', cols: { n: 3, w: 1 } })] });
    await ask({ type: 'sub', kind: 'board', key: 'b' });
    const [tx, result] = await ask({ type: 'method', name: 'set', kind: 'board', key: 'b', params: { cols: { n: 4 } }, version: null });
    assert.deepEqual(tx.changes[0].data, { name: 'Main', cols: { n: 4, w: 1 } });
    assert.deepEqual(result.versions, [{ owner: 'r1', ver_base: 'A', ver_g: 2 }]);
    assert.deepEqual(await ask({ type: 'method', name: 'set', kind: 'board', key: 'b', params: { cols: { n: 4 } }, version: null }),
      [{ type: 'result', id: 3, versions: [] }]);
  });

  it('refuse a stale version, what authorize refuses, a missing doc or action, and pass a Refusal on', async () => {
    const actions = { board: { close() { throw new Refusal('transient', 'router busy'); }, boom() { throw new Error('bug'); } } };
    const authorize = ({ actor, name }) => (name === 'paid' ? `${actor} may not` : undefined);
    const { source, ask } = setup({ docs: [board('b', { n: 1 })], actions, authorize });
    source.commit([{ kind: 'board', key: 'b', patch: { n: 2 } }]);
    const err = async (msg) => (await ask({ type: 'method', kind: 'board', key: 'b', params: {}, version: null, ...msg }))[0].error;
    assert.deepEqual(await err({ name: 'set', version: { ver_base: 'A', ver_g: 1 } }), { class: 'denied', why: 'stale version' });
    assert.deepEqual(await err({ name: 'set', version: { ver_base: 'Z', ver_g: 9 } }), { class: 'denied', why: 'stale version' });
    assert.deepEqual(await err({ name: 'paid' }), { class: 'denied', why: 'ann may not' });
    assert.deepEqual(await err({ name: 'nope' }), { class: 'not_found', why: 'no action board.nope' });
    assert.deepEqual(await err({ name: 'set', key: 'zz' }), { class: 'not_found', why: 'no board zz' });
    assert.deepEqual(await err({ name: 'close' }), { class: 'transient', why: 'router busy' });
    assert.deepEqual(await err({ name: 'boom' }), { class: 'internal', why: 'bug' });
    assert.equal(source.ver_g, 2, 'no refusal committed anything');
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

  it('send a collection with its members and their pushed referents, never a push: false one', async () => {
    const { ask } = setup({ docs, relations });
    const [tx, ready] = await ask({ type: 'sub', kind: 'boards', key: 'all' });
    assert.deepEqual(tx.changes.map((c) => [c.kind, c.key, c.pushed ?? false]),
      [['boards', 'all', false], ['board', 'b1', false], ['user', 'ann', true]]);
    assert.equal(ready.type, 'ready');
  });

  it('push the referents of a member added later in the same tx', async () => {
    const { source, conn, ask } = setup({ docs, relations });
    await ask({ type: 'sub', kind: 'boards', key: 'all' });
    source.commit([{ kind: 'boards', key: 'all', members: [{ kind: 'board', key: 'b1' }, { kind: 'board', key: 'b2' }] }]);
    const [tx] = conn.take();
    assert.deepEqual(tx.changes.map((c) => [c.kind, c.key, 'data' in c, c.pushed ?? false]),
      [['boards', 'all', false, false], ['board', 'b2', true, false], ['user', 'bo', true, true]]);
  });

  it('push across owners in the referent owner\'s own tx, after the doc\'s', async () => {
    const users = new Source({ owner: 'nexus', ver_base: 'N', ver_g: 7, docs: [{ kind: 'user', key: 'ann', data: { n: 'Ann' } }] });
    const boards = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [board('b1', { owner: 'ann' })] });
    const hub = new Hub({ ver_base: 'H', sources: [boards, users], relations });
    const conn = hub.connect({ actor: 'ann' });
    conn.receive({ type: 'sub', id: 1, kind: 'board', key: 'b1' });
    await hub.flush();
    const out = conn.take().slice(1);
    assert.deepEqual(out.map((m) => [m.type, m.owner]), [['tx', 'r1'], ['tx', 'nexus'], ['ready', undefined]]);
    assert.deepEqual(out[1].changes, [{ kind: 'user', key: 'ann', data: { n: 'Ann' }, pushed: true }]);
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

  it('rewrite a patch base to the version the connection holds', async () => {
    const { source, conn, ask } = setup({ docs: [board('b', { n: 1 }), board('c', {})] });
    source.commit([{ kind: 'board', key: 'c', data: { x: 1 } }]);
    const [tx] = await ask({ type: 'sub', kind: 'board', key: 'b' });
    assert.equal(tx.ver_g, 2, 'sent at the owner\'s current ver_g, above the doc\'s last change');
    source.commit([{ kind: 'board', key: 'b', patch: { n: 2 } }]);
    assert.equal(conn.take()[0].changes[0].base, 2);
  });
});

describe('presence, flux and restarts', () => {
  it('publish viewers and flux as doc fields with the next commit, and drop a closed tab\'s presence', async () => {
    const { source, hub, conn, ask } = setup({ docs: [board('b', {})] });
    await ask({ type: 'sub', kind: 'board', key: 'b' });
    const bo = hub.connect({ actor: 'bo' });
    bo.receive({ type: 'viewed', kind: 'board', key: 'b' });
    await hub.flush();
    assert.deepEqual(conn.take()[0].changes, [{ kind: 'board', key: 'b', viewers: ['bo'] }]);
    const [tx, result] = await ask({ type: 'flux', kind: 'board', key: 'b', field: 'name', value: 'Ma' });
    assert.deepEqual(tx.changes, [{ kind: 'board', key: 'b', flux: { name: { by: 'ann', value: 'Ma' } } }]);
    assert.deepEqual(result, { type: 'result', id: 2 });
    bo.close();
    await hub.flush();
    assert.deepEqual(conn.take()[0].changes, [{ kind: 'board', key: 'b', viewers: null }]);
    assert.equal(source.ver_g, 4);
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

  it('answer a resume unchanged only for the doc and its members unchanged in the same run', async () => {
    const docs = [{ kind: 'boards', key: 'all', data: {}, members: [{ kind: 'board', key: 'b' }] }, board('b', {})];
    const { source, ask } = setup({ docs });
    const v = { ver_base: 'A', ver_g: 1 };
    assert.equal((await ask({ type: 'sub', kind: 'boards', key: 'all', version: v }))[0].unchanged, true);
    source.commit([{ kind: 'board', key: 'b', data: { x: 1 } }]);
    assert.equal((await ask({ type: 'sub', kind: 'boards', key: 'all', version: v }))[0].type, 'tx');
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

  it('process what arrives on its own in auto mode', async () => {
    const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs: [board('b', {})] });
    const hub = new Hub({ ver_base: 'H', sources: [source], auto: true });
    const got = [];
    const conn = hub.connect({ actor: 'ann', send: (m) => got.push(m) });
    conn.receive({ type: 'sub', id: 1, kind: 'board', key: 'b' });
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(got.map((m) => m.type), ['welcome', 'tx', 'ready']);
  });
});
