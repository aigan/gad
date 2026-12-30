// The hub's end of the source hop (protocol/source.md): gad/hub.mjs with a
// RemoteSource (gad/hub-source.mjs), driven through every fixture of
// protocol/source-fixtures/ as source.md, *Fixtures*, says a hub is: by the
// fixture's `tabs` and `hub` sections, fed the server steps, and compared on
// what it sent.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { compare, load_source_fixtures, replay } from '../protocol/replay.mjs';
import { Hub, Refusal, Source } from '../gad/hub.mjs';
import { LINE_MAX, RemoteSource, Violation, decode, encode, line_splitter } from '../gad/hub-source.mjs';
import { whole_change } from '../gad/hub-common.mjs';

// @tt-exercises gad/memory-source.mjs

const fixtures = load_source_fixtures();

// Canonical JSON, so messages compare whatever their key order.
const canon = (v) => JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));
// No source fixture compares the `why` of a refusal (source.md, Fixtures).
const plain = (msg) => canon(msg.error ? { ...msg, error: { class: msg.error.class } } : msg);
// Sent by a clock, and a replay passes no time.
const clocked = (msg) => msg.type === 'alive' || msg.type === 'working';
const tick = () => new Promise((r) => setTimeout(r, 0));
const message = (step) => (step.event ? null : step.msg ?? decode(step.line));

// Another owner of a fixture's `hub` section. "The action a fixture sends is `set`" (source.md,
// Fixtures): one transaction whose change carries the params as a `patch`, with its `base` and
// `by`, recorded under the actor and `req`. The in-memory `Source` commits an action's doc whole.
class Owner extends Source {
  run(name, kind, key, params, opts = {}) {
    if (name !== 'set' || opts.req === undefined) return super.run(name, kind, key, params, opts);
    const k = `${opts.actor}\n${opts.req}`;
    if (!this.done.has(k)) {
      const version = this.commit([{ kind, key, patch: params, by: opts.actor }]);
      this.done.set(k, Promise.resolve({ result: undefined, versions: [version] }));
    }
    return this.done.get(k);
  }
}

/**
 * Drives a hub through `fixture.steps` up to `stop`. The hub is made with the
 * `proto` and `build` of the fixture's `hello` step and serves the source as
 * `hub.actor`; the other owners of the `hub` section are in-memory sources.
 * `tabs.events` and `hub.events` happen before their step, a server step is fed
 * to the hub as a line, and a client step must have been sent by then. `hold`
 * keeps the other owners from answering a `sub`.
 *
 * Returns the conversation the hub really produced, in the order it happened,
 * `left` (what the hub sent and no client step took), each tab's messages,
 * `ended` (how the hub ended a connection itself) and `failed` (a client step
 * the hub had not sent).
 */
async function drive(fixture, { stop = fixture.steps.length, hold = false } = {}) {
  const hello = fixture.steps.map(message).find((m) => m?.type === 'hello');
  const proto = hello?.proto ?? 1;
  const actor = fixture.hub?.actor ?? (proto >= 2 ? 'hub:test' : null);
  const gate = new Promise(() => {});
  const owners = new Map((fixture.hub?.sources ?? []).map((s) => [s.owner, new Owner({ ...s, load: hold ? () => gate : undefined })]));
  const local = new Set([...owners.values()].flatMap((s) => [...s.kinds]));
  const tabs = new Map(); // tab → {conn, got}
  const links = []; // every connection of the hop, in order: {handle, wire, pending, closed}
  const conversation = [];
  let hub = null;
  let remote = null;
  let hubs = 0;
  const run = { ended: null, failed: null };

  const start = () => {
    remote = new RemoteSource({ serves: (kind) => !local.has(kind), actor, proto, build: hello?.build ?? 'h1' });
    // `leaving_ms: 0`: a closed tab's leaving and unflux go on the next task, so `settle` takes them.
    hub = new Hub({ ver_base: `hub-${++hubs}`, build: hello?.build ?? 'h1', sources: [...owners.values(), remote], leaving_ms: 0 });
  };
  start();

  // Lets the hub serve what it received, then takes what it sent: to each tab, and on each
  // connection of the hop, where a message joins the conversation at the place it was sent.
  const settle = async () => {
    hub.flush();
    await tick();
    await tick();
    for (const t of tabs.values()) t.got.push(...t.conn.take().filter((m) => m.type !== 'welcome' && !clocked(m)));
    for (const [n, link] of links.entries()) {
      for (const msg of link.wire.splice(0)) {
        if (clocked(msg)) continue;
        const step = { from: 'client', msg, conn: n + 1 };
        conversation.push(step);
        link.pending.push(step);
      }
    }
  };

  const tab_op = ({ op, tab, ...fields }) => {
    let t = tabs.get(tab);
    if (!t || t.conn.closed) {
      t = { conn: hub.connect({ actor: fixture.tabs.actors[tab] }), got: t?.got ?? [] };
      tabs.set(tab, t);
    }
    if (op === 'close') t.conn.close(); else t.conn.receive({ type: op, ...fields });
    hub.flush();
  };

  for (const [i, step] of fixture.steps.slice(0, stop).entries()) {
    for (const op of fixture.hub?.events?.[i] ?? []) {
      if (op.op === 'commit') owners.get(op.owner).commit(op.changes, { ver_g: op.ver_g });
      else if (op.op === 'restart') owners.get(op.owner).restart(op.ver_base);
      else if (op.op !== 'hub') throw new Error(`${fixture.name}: unknown hub op ${op.op}`);
    }
    for (const op of fixture.tabs?.events?.[i] ?? []) tab_op(op);
    await settle();
    const link = links[(step.conn ?? links.length) - 1];
    if (step.event === 'connect') {
      const made = { wire: [], pending: [], closed: false };
      made.handle = remote.connect({ send: (line) => made.wire.push(decode(line)), close: (how) => { made.closed = true; run.ended = how; } });
      links.push(made);
      conversation.push(step);
    } else if (step.event === 'close') {
      // What the hub sent there and the source had not received is lost with the connection.
      for (const lost of link.pending.splice(0)) conversation.splice(conversation.indexOf(lost), 1);
      link.closed = true;
      link.handle.closed();
      conversation.push(step);
    } else if (step.event === 'restart') {
      // A new hub process (`hub` in the section's events): it holds nothing, and its tabs' connections ended.
      if (!step.of) {
        for (const t of tabs.values()) t.conn.close();
        hub.detach();
        remote.close();
        start();
      }
      conversation.push(step);
    } else if (step.from === 'client') {
      const want = message(step);
      if (clocked(want)) continue;
      const at = link.pending.findIndex((p) => plain(p.msg) === plain(want));
      if (at < 0) {
        run.failed = `the hub had not sent step ${i}, ${canon(want)}; sent and not taken: ${canon(link.pending.map((p) => p.msg))}`;
        break;
      }
      link.pending.splice(at, 1);
    } else {
      conversation.push(step.conn ? step : { ...step, conn: links.length });
      link.handle.receive(step.line ?? encode(step.msg));
      await settle();
    }
  }
  await settle();
  return Object.assign(run, { conversation: { ...fixture, steps: conversation }, left: links.flatMap((l) => l.pending.map((p) => p.msg)), tabs, links });
}

// The refused fixtures that carry no `tabs` section: what the hub's tabs do in each, so that the
// hub is in the situation the fixture is about.
const ann = { 1: 'user:ann', 2: 'user:ann' };
const sub = (tab, id, key) => ({ op: 'sub', tab, id, kind: 'board', key });
const TABS = {
  s04: { actors: ann, events: { 3: [sub(1, 1, 'b1')], 6: [sub(2, 1, 'b1')] } },
  s15: { actors: ann, events: { 3: [sub(1, 1, 'b1')], 6: [{ op: 'method', tab: 1, id: 2, req: 't1.1', name: 'set', kind: 'board', key: 'b1',
    params: { cols: 5 }, version: { ver_base: 'r1-a', ver_g: 4 } }] } },
  s20: { actors: ann, events: { 1: [sub(1, 1, 'b1')] } },
  s23: { actors: ann, events: { 3: [sub(1, 1, 'b1')], 8: [sub(1, 2, 'b2')] } },
  s24: { actors: ann, events: { 3: [sub(1, 1, 'b1')] } },
  s27: { actors: ann, events: { 3: [sub(1, 1, 'b1')] } },
  s28: { actors: ann, events: { 3: [sub(1, 1, 'b1')], 6: [sub(1, 2, 'b2')] } },
};
// `s45` reuses an id of a request the hub may have answered already. A hub keeps no list of the
// ids it answered, so it sees the reuse only while the first request is open: the owner is held.
const HELD = new Set(['s45']);

describe('the hub passes the hub side of the source-hop fixtures', () => {
  it('drives every fixture', () => {
    const undriven = fixtures.filter((f) => !f.tabs && !TABS[f.name.slice(0, 3)]).map((f) => f.name);
    assert.deepEqual(undriven, []);
    assert.ok(fixtures.length >= 46);
  });

  for (const f of fixtures.filter((x) => !x.expect.violation)) {
    it(`${f.name}`, async () => {
      const { conversation, left, tabs, failed, ended } = await drive(f);
      assert.equal(failed, null);
      assert.equal(ended, null, 'the hub ended no connection');
      assert.deepEqual(left.map(canon), [], 'messages the hub sent and the fixture does not hold');
      assert.deepEqual(compare(f.expect, replay(conversation)), [], 'the conversation the hub produced');
      for (const [tab, want] of Object.entries(f.tabs.sent ?? {})) {
        assert.deepEqual(tabs.get(Number(tab)).got.map(plain), want.map(plain), `what tab ${tab} was sent`);
      }
    });
  }

  // A refused fixture is driven to the step a replayer refuses. When the source sent that step,
  // the hub ends the connection for the same reason. When the hub would have, a correct hub in
  // that situation sends something else: what it did send replays with no violation.
  for (const f of fixtures.filter((x) => x.expect.violation)) {
    it(`${f.name}`, async () => {
      const short = f.name.slice(0, 3);
      const { code, step } = f.expect.violation;
      const fixture = f.tabs ? f : { ...f, tabs: TABS[short] };
      const run = await drive(fixture, { stop: step, hold: HELD.has(short) });
      assert.equal(run.failed, null);
      const clean = replay({ ...run.conversation, expect: undefined });
      assert.equal(clean.violation, null, 'what the hub sent before the refused step');
      const last = f.steps[step];
      if (last.from === 'server') {
        assert.equal(run.ended, null);
        run.links.at(-1).handle.receive(encode(last.msg));
        assert.equal(run.ended?.code, code);
        assert.equal(run.links.at(-1).handle.open, false);
      } else {
        // What the hub sent on the connection the refused step is on.
        const sent = run.conversation.steps.filter((s) => s.from === 'client' && s.conn === run.links.length).map((s) => plain(s.msg));
        // In `s20` the refused message is one the hub sends: behind its `hello`, where it is allowed.
        if (code !== 'hello_not_first') assert.ok(!sent.includes(plain(last.msg)), 'the hub did not send the refused message');
      }
    });
  }
});

// A source end for the cases no fixture holds: the test answers as the source.
// `first` are the sources the hub has before it, `others` those after it.
function world({ actor = null, first = [], others = [], ...opts } = {}) {
  const remote = new RemoteSource({ kinds: ['board'], actor, build: 'h', ...opts });
  const hub = new Hub({ ver_base: 'hub-1', build: 'h', sources: [...first, remote, ...others] });
  const sent = [];
  const link = { ended: null };
  const open = (welcome = {}) => {
    link.handle = remote.connect({ send: (line) => sent.push(decode(line)), close: (how) => { link.ended = how; } });
    link.handle.receive(encode({ type: 'welcome', ver_base: 'r1-a', build: 's', actor: 'hub', proto: 2, owner: 'source:r1', ...welcome }));
  };
  const feed = (msg) => link.handle.receive(encode(msg));
  const doc = (key, data, ver_g, extra = {}) => ({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g,
    changes: [{ kind: 'board', key, data, flux: null, viewers: null, lock: null, not_live: null, ...extra }] });
  const take = (type) => sent.splice(0).filter((m) => !type || m.type === type);
  return { remote, hub, sent, link, open, feed, doc, take };
}

const tab_sub = (conn, id, key, extra = {}) => { conn.receive({ type: 'sub', id, kind: 'board', key, ...extra }); conn.hub.flush(); };

describe('the hub says which connections want a doc', () => {
  it('names each holder and why, drops the released and the closed, and changes nothing by being asked', async () => {
    const w = world({ actor: 'hub' });
    w.open();
    const a = w.hub.connect({ actor: 'user:ann' });
    const b = w.hub.connect({ actor: 'user:bob' });
    w.take();
    a.take();
    b.take();
    const demand = (key) => {
      const holders = w.hub.demand('board', key);
      assert.deepEqual(w.hub.demand('board', key), holders);
      assert.deepEqual([w.sent, a.out, b.out], [[], [], []]);
      return holders;
    };
    const holder = (conn, fields) => ({ connection: conn.serial, actor: conn.actor, session: null, tab: null, reader: null,
      request: null, subscribed: false, push_pending: false, upstream: true, ...fields });

    tab_sub(a, 1, 'b1');
    w.take();
    assert.deepEqual(demand('b1'), [holder(a, { request: 'pending' })]);

    // b reads a list whose member the owner has not sent yet: the hub holds it for b's push.
    tab_sub(b, 1, 'list');
    w.take();
    w.feed(w.doc('list', { name: 'All' }, 4, { members: [{ kind: 'board', key: 'b1' }] }));
    w.feed({ type: 'ready', id: w.remote.requests.find((e) => e.body.key === 'list').id, version: { ver_base: 'r1-a', ver_g: 4 } });
    await tick();
    w.take();
    b.take();
    const pushed_pending = holder(b, { push_pending: true });
    assert.deepEqual(demand('b1'), [holder(a, { request: 'pending' }), pushed_pending]);

    w.feed(w.doc('b1', { name: 'Main' }, 5));
    w.feed({ type: 'ready', id: w.remote.requests.find((e) => e.body.key === 'b1').id, version: { ver_base: 'r1-a', ver_g: 5 } });
    await tick();
    w.take();
    a.take();
    b.take();
    const asked = holder(a, { request: 'standing', subscribed: true });
    const pushed = holder(b, { subscribed: true });
    assert.deepEqual(demand('b1'), [asked, pushed]);
    w.hub.demand('board', 'b1')[0].actor = 'someone else';
    assert.equal(a.actor, 'user:ann');

    a.receive({ type: 'unsub', id: 2, kind: 'board', key: 'b1' });
    w.hub.flush();
    a.take();
    assert.deepEqual(demand('b1'), [pushed]);
    b.close();
    w.take();
    assert.deepEqual(demand('b1'), []);
  });

  it('keeps the upstream sub of a member pushed with no body, which owes no push', async () => {
    const w = world({ actor: 'hub' });
    w.open();
    const a = w.hub.connect({ actor: 'user:ann' });
    w.take();
    tab_sub(a, 1, 'list');
    const [list] = w.take('sub');
    w.feed(w.doc('list', { name: 'All' }, 4, { members: [{ kind: 'board', key: 'b1' }] }));
    w.feed({ type: 'ready', id: list.id, version: { ver_base: 'r1-a', ver_g: 4 } });
    await tick();
    const [member] = w.take('sub');
    w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 5, changes: [{ kind: 'board', key: 'b1', not_live: { why: 'locked' } }] });
    w.feed({ type: 'ready', id: member.id });
    await tick();
    assert.deepEqual(w.hub.demand('board', 'b1').map((h) => [h.subscribed, h.push_pending]), [[true, false]]);
    tab_sub(a, 2, 'list', { push_members: false });
    await tick();
    assert.deepEqual(w.take('unsub'), []);
  });

  it('labels a reading source by its owner', () => {
    const w = world({ actor: 'hub' });
    w.open();
    w.feed({ type: 'sub', id: 1, kind: 'tree', key: 't1' });
    assert.deepEqual(w.hub.demand('tree', 't1').map((h) => [h.reader, h.actor, h.request]), [['source:r1', 'hub', 'standing']]);
  });
});

describe('a reading source is sent no tentative doc', () => {
  for (const quiet of [false, true]) {
    it(`when its action reserves one${quiet ? ' after it said offline' : ''}`, async () => {
      const gate = Promise.withResolvers();
      const todos = new Source({ owner: 'depot', ver_base: 'N', ver_g: 1, kinds: ['todo'],
        docs: [{ kind: 'todos', key: 'all', data: {} }], authorize: { todo: () => true, todos: () => true },
        actions: { todos: { async todo_new(_, tx) { await gate.promise; return tx.tentative('todo'); } } } });
      const w = world({ actor: 'hub', others: [todos] });
      w.open();
      w.take();
      w.feed({ type: 'method', id: 1, req: 's.1', name: 'todo_new', kind: 'todos', key: 'all', params: {}, version: null });
      w.hub.flush();
      if (quiet) w.feed({ type: 'offline' });
      gate.resolve();
      await w.hub.flush();
      assert.deepEqual(w.take().map((m) => m.type), ['ack', 'result']);
      if (quiet) return;
      w.feed({ type: 'sub', id: 2, kind: 'todo', key: 'todo-1' });
      await w.hub.flush();
      assert.deepEqual(w.take().map((m) => [m.type, m.error?.class]), [['nosub', 'not_found']]);
      assert.equal(w.link.ended, null);
    });
  }
});

describe('a source added while the hub runs, and a reading source', () => {
  for (const quiet of [false, true]) {
    it(quiet ? 'sends nothing to one that said offline' : 'pushes the doc it asked for, and nothing that doc names', () => {
      const w = world({ actor: 'hub' });
      w.open();
      w.take();
      w.feed({ type: 'sub', id: 1, kind: 'tree', key: 't1' });
      assert.deepEqual(w.take().map((m) => [m.type, m.error?.class]), [['nosub', 'not_found']]);
      if (quiet) w.feed({ type: 'offline' });
      w.hub.add(new Source({ owner: 'depot', ver_base: 'N', ver_g: 3, docs: [
        { kind: 'tree', key: 't1', data: {}, members: [{ kind: 'leaf', key: 'l1' }] }, { kind: 'leaf', key: 'l1', data: {} }] }));
      assert.deepEqual(w.take().map((m) => m.changes.map((c) => [c.key, c.pushed])), quiet ? [] : [[['t1', true]]]);
    });
  }
});

describe('one upstream subscription per doc', () => {
  it('sends one sub for two tabs and a reading source, and one unsub after the last of them', async () => {
    // r2 reads a doc of r1 through the hub, beside two tabs.
    const w = world();
    const r2 = new RemoteSource({ kinds: ['tree'], actor: 'source:r2', build: 'h' });
    w.hub.add(r2);
    const r2_sent = [];
    const r2_link = r2.connect({ send: (line) => r2_sent.push(decode(line)) });
    r2_link.receive(encode({ type: 'welcome', ver_base: 'r2-a', build: 's', actor: 'hub', proto: 2, owner: 'source:r2' }));
    w.open();
    w.take();
    const a = w.hub.connect({ actor: 'user:ann' });
    const b = w.hub.connect({ actor: 'user:bob' });
    tab_sub(a, 1, 'b1');
    tab_sub(b, 1, 'b1');
    r2_link.receive(encode({ type: 'sub', id: 1, kind: 'board', key: 'b1' }));
    assert.deepEqual(w.take(), [{ type: 'sub', id: 1, kind: 'board', key: 'b1' }]);
    w.feed(w.doc('b1', { name: 'Main' }, 4));
    w.feed({ type: 'ready', id: 1, version: { ver_base: 'r1-a', ver_g: 4 } });
    await tick();
    for (const got of [a.take(), b.take(), r2_sent.splice(0)]) {
      assert.deepEqual(got.filter((m) => m.type === 'tx').map((m) => [m.owner, m.ver_g, m.changes[0].data]), [['source:r1', 4, { name: 'Main' }]]);
      assert.deepEqual(got.filter((m) => m.type === 'ready').map((m) => m.version), [{ ver_base: 'r1-a', ver_g: 4 }]);
    }
    // A third reader is answered from what the hub holds, and a change reaches all of them.
    const c = w.hub.connect({ actor: 'user:cy' });
    tab_sub(c, 1, 'b1');
    assert.deepEqual(c.take().map((m) => m.type), ['welcome', 'tx', 'ready']);
    w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 5, changes: [{ kind: 'board', key: 'b1', patch: { cols: 2 }, base: 4 }] });
    for (const got of [a.take(), b.take(), c.take(), r2_sent.splice(0)]) assert.deepEqual(got.map((m) => m.changes[0].patch), [{ cols: 2 }]);
    assert.deepEqual(w.take(), []);
    // The readers leave one by one: an unsub, a closed tab, and the reading source's connection.
    a.receive({ type: 'unsub', id: 2, kind: 'board', key: 'b1' });
    w.hub.flush();
    b.close();
    c.close();
    assert.deepEqual(w.take(), []);
    assert.ok(w.remote.docs.has('board/b1'));
    r2_link.closed();
    assert.deepEqual(w.take(), [{ type: 'unsub', id: 2, kind: 'board', key: 'b1' }]);
    assert.equal(w.remote.docs.has('board/b1'), false, 'a doc is held only while its upstream subscription is');
    w.feed({ type: 'ready', id: 2 });
    assert.equal(w.link.ended, null);
  });

  it('subscribes a member another remote owner holds, and pushes it when that owner answers', async () => {
    const lists = new Source({ owner: 'depot', ver_base: 'nx-a', ver_g: 3, kinds: ['list'],
      docs: [{ kind: 'list', key: 'l1', data: {}, members: [{ kind: 'board', key: 'b1' }, { kind: 'board', key: 'b9' }] }] });
    const w = world({ others: [lists] });
    w.open();
    w.take();
    const a = w.hub.connect({ actor: 'user:ann' });
    a.receive({ type: 'sub', id: 1, kind: 'list', key: 'l1' });
    w.hub.flush();
    // Source rule 7: the source pushes nothing a doc names, so the hub asks for each member itself.
    assert.deepEqual(w.take().map((m) => [m.type, m.key]), [['sub', 'b1'], ['sub', 'b9']]);
    assert.deepEqual(a.take().filter((m) => m.type === 'tx').map((m) => m.changes.map((c) => c.key)), [['l1']]);
    w.feed(w.doc('b1', { name: 'Main' }, 4));
    w.feed({ type: 'ready', id: 1, version: { ver_base: 'r1-a', ver_g: 4 } });
    w.feed({ type: 'nosub', id: 2, error: { class: 'not_found', why: 'no board b9' }, version: { ver_base: 'r1-a', ver_g: 4 } });
    assert.deepEqual(a.take().map((m) => [m.owner, m.changes[0].key, m.changes[0].pushed]), [['source:r1', 'b1', true]]);
    // The member no owner had is pushed when its owner makes it (source rule 9, wire rule 6).
    w.feed(w.doc('b9', { name: 'Late' }, 5, { pushed: true }));
    assert.deepEqual(a.take().map((m) => [m.changes[0].key, m.changes[0].pushed, m.ver_g]), [['b9', true, 5]]);
    // The tab's connection closes: both members are released with it.
    a.close();
    assert.deepEqual(w.take().map((m) => [m.type, m.key]).sort(), [['unsub', 'b1'], ['unsub', 'b9']]);
  });

  it('answers a tab from what it holds while the connection is down, and resumes by version on the next', async () => {
    const w = world();
    w.open();
    const a = w.hub.connect({ actor: 'user:ann' });
    tab_sub(a, 1, 'b1');
    w.feed(w.doc('b1', { name: 'Main' }, 4));
    w.feed({ type: 'ready', id: 1, version: { ver_base: 'r1-a', ver_g: 4 } });
    await tick();
    w.take();
    a.take();
    w.link.handle.closed();
    // Wire rule 21: the tab that holds the doc is told at once, and one that comes later before its answer.
    const down = { type: 'upstream', owner: 'source:r1', down: { why: 'source unreachable' } };
    assert.deepEqual(a.take(), [down]);
    const b = w.hub.connect({ actor: 'user:bob' });
    assert.deepEqual(b.take().map((m) => m.type), ['welcome'], 'a connection that reads nothing of the owner is told nothing');
    tab_sub(b, 1, 'b1');
    assert.deepEqual(b.take(), [down, w.doc('b1', { name: 'Main' }, 4), { type: 'ready', id: 1, version: { ver_base: 'r1-a', ver_g: 4 } }]);
    // A doc the hub does not hold waits for the next connection, with an action and a flux made meanwhile.
    tab_sub(b, 2, 'b2');
    b.receive({ type: 'method', id: 3, req: 't.1', name: 'set', kind: 'board', key: 'b1', params: { cols: 1 }, version: null });
    b.receive({ type: 'flux', id: 4, kind: 'board', key: 'b1', field: 'name', value: 'x' });
    w.hub.flush();
    await tick();
    assert.deepEqual(b.take(), [{ type: 'ack', id: 3 }]);
    assert.deepEqual(w.take(), []);
    w.open();
    assert.deepEqual(w.take(), [
      { type: 'hello', proto: 1, build: 'h' },
      { type: 'sub', id: 2, kind: 'board', key: 'b1', version: { ver_base: 'r1-a', ver_g: 4 } },
      { type: 'sub', id: 3, kind: 'board', key: 'b2' },
      { type: 'method', id: 4, req: 't.1', name: 'set', kind: 'board', key: 'b1', params: { cols: 1 }, version: null, actor: 'user:bob' },
      { type: 'flux', id: 5, kind: 'board', key: 'b1', field: 'name', value: 'x', actor: 'user:bob' },
    ]);
    assert.deepEqual(a.take(), [], 'a hello alone says nothing: the doc is not resumed yet');
    w.feed({ type: 'ready', id: 2, version: { ver_base: 'r1-a', ver_g: 4 }, unchanged: true });
    // The one held doc is resumed and answered: both tabs hear the owner is back, with no tx.
    assert.deepEqual(a.take(), [{ type: 'upstream', owner: 'source:r1', down: null }]);
    assert.deepEqual(b.take().filter((m) => m.type === 'upstream'), [{ type: 'upstream', owner: 'source:r1', down: null }]);
    w.feed({ type: 'nosub', id: 3, error: { class: 'denied', why: 'not yours' } });
    w.feed({ type: 'ack', id: 4 });
    w.feed({ type: 'result', id: 4, error: { class: 'denied', why: 'no' } });
    w.feed({ type: 'result', id: 5 });
    await tick();
    // Answers come in any order (wire rule 17).
    assert.deepEqual(b.take().sort((x, y) => x.id - y.id), [
      { type: 'nosub', id: 2, error: { class: 'denied', why: 'not yours' } },
      { type: 'result', id: 3, error: { class: 'denied', why: 'no' } },
      { type: 'result', id: 4 },
    ]);
    // The refused `sub` kept nothing: nobody wants b2, and the next connection does not ask for it.
    assert.deepEqual(w.hub.demand('board', 'b2'), []);
    w.link.handle.closed();
    w.take();
    w.open();
    assert.deepEqual(w.take('sub').map((m) => m.key), ['b1']);
  });

  it('keeps a sub of a doc answered not_found open while its source is away', async () => {
    const w = world();
    w.open();
    const a = w.hub.connect({ actor: 'user:ann' });
    tab_sub(a, 1, 'b9');
    w.feed({ type: 'nosub', id: 1, error: { class: 'not_found', why: 'no board b9' } });
    await tick();
    w.link.handle.closed();
    const b = w.hub.connect({ actor: 'user:bob' });
    b.take();
    tab_sub(b, 1, 'b9');
    await tick();
    assert.deepEqual(b.take(), [], 'the source may have made the doc since');
    w.take();
    w.open();
    const [asked] = w.take('sub');
    w.feed(w.doc('b9', { name: 'Late' }, 4));
    w.feed({ type: 'ready', id: asked.id, version: { ver_base: 'r1-a', ver_g: 4 } });
    await tick();
    assert.deepEqual(b.take().filter((m) => m.type !== 'upstream').map((m) => m.type), ['tx', 'ready']);
  });

  it('refuses an action without a req when its connection closes: it could run twice', async () => {
    const w = world();
    w.open();
    const a = w.hub.connect({ actor: 'user:ann' });
    a.receive({ type: 'method', id: 1, name: 'set', kind: 'board', key: 'b1', params: {} });
    w.hub.flush();
    w.link.handle.closed();
    await tick();
    assert.deepEqual(a.take().at(-1), { type: 'result', id: 1, error: { class: 'transient', why: 'the connection to the source closed' } });
    w.open();
    assert.deepEqual(w.take('method').length, 1, 'sent once, on the connection that closed');
  });

  it('takes the doc whole that answers a resume at the version held, after a change of fields hid a lost tx', async () => {
    const w = world();
    w.open();
    const a = w.hub.connect({ actor: 'user:ann' });
    tab_sub(a, 1, 'b1');
    w.feed(w.doc('b1', { n: 1 }, 4));
    w.feed({ type: 'ready', id: 1, version: { ver_base: 'r1-a', ver_g: 4 } });
    await tick();
    w.take();
    // The tx at 5 is lost. A change of fields at 6 moves the version, and the patch at 7 is off its base.
    w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 6, changes: [{ kind: 'board', key: 'b1', viewers: ['user:bo'] }] });
    w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 8, changes: [{ kind: 'board', key: 'b1', patch: { c: 3 }, base: 7 }] });
    assert.deepEqual(w.take(), [{ type: 'sub', id: 2, kind: 'board', key: 'b1', version: { ver_base: 'r1-a', ver_g: 6 } }]);
    // Nothing but the doc whole is taken until the resume is answered.
    w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 9, changes: [{ kind: 'board', key: 'b1', viewers: null }] });
    assert.equal(w.remote.docs.get('board/b1').ver_g, 6);
    w.feed(w.doc('b1', { n: 2, c: 3 }, 9));
    w.feed({ type: 'ready', id: 2, version: { ver_base: 'r1-a', ver_g: 9 } });
    assert.deepEqual(w.remote.docs.get('board/b1').data, { n: 2, c: 3 });
    assert.equal(w.link.ended, null);
  });
});

describe('the connection to a source', () => {
  it('sends one sub for a tab that subscribes during the hello write', () => {
    const w = world();
    const tab = w.hub.connect({ actor: 'user:ann' });
    const sent = [];
    const handle = w.remote.connect({ send(line) {
      const msg = decode(line);
      sent.push(msg.type);
      if (msg.type === 'hello') tab_sub(tab, 1, 'b1');
    } });
    handle.receive({ type: 'welcome', owner: 'source:r1', ver_base: 'r1-a', proto: 1 });
    assert.deepEqual(sent, ['hello', 'sub']);
    handle.closed();
    tab.close();
  });

  it('ends a connection whose write of a request throws, and sends again only what may be', async (t) => {
    t.mock.method(console, 'error', () => {});
    for (const req of [undefined, 'q1']) {
      const w = world();
      let how = null;
      const handle = w.remote.connect({
        send: (line) => { if (decode(line).type === 'method') throw new Error('broken pipe'); },
        close: (h) => { how = h; },
      });
      handle.receive({ type: 'welcome', owner: 'source:r1', ver_base: 'r1-a', proto: 1 });
      let refused = null;
      w.remote.run('set', 'board', 'b1', {}, { actor: 'user:ann', req }).catch((e) => { refused = e; });
      await tick();
      assert.deepEqual(how, { code: 'closed', why: 'write failed' });
      w.open();
      const again = w.take('method').map((m) => m.req);
      assert.deepEqual([refused?.class, again], req === undefined ? ['transient', []] : [undefined, ['q1']]);
      w.link.handle.closed();
    }
  });

  it('ends a connection whose write of a hello or an unsub throws', async (t) => {
    t.mock.method(console, 'error', () => {});
    for (const type of ['hello', 'unsub']) {
      const w = world();
      const tab = w.hub.connect({ actor: 'user:ann' });
      const sent = [];
      let how = null;
      const handle = w.remote.connect({
        send: (line) => {
          const msg = decode(line);
          sent.push(msg.type);
          if (msg.type === type) throw new Error('broken pipe');
        },
        close: (h) => { how = h; },
      });
      tab_sub(tab, 1, 'b1');
      w.hub.flush();
      handle.receive({ type: 'welcome', owner: 'source:r1', ver_base: 'r1-a', proto: 1 });
      tab.close();
      await tick();
      assert.deepEqual(how, { code: 'closed', why: 'write failed' });
      assert.equal(sent.at(-1), type);
      assert.equal(handle.open, false);
    }
  });

  it('keeps unsent requests and views for the successor when a write brings offline', () => {
    const w = world();
    const tab = w.hub.connect({ actor: 'user:ann' });
    tab_sub(tab, 1, 'b1');
    tab_sub(tab, 2, 'b2');
    tab.receive({ type: 'viewed', kind: 'board', key: 'b2' });
    w.hub.flush();
    const sent = [];
    const handle = w.remote.connect({ send(line) {
      const msg = decode(line);
      sent.push([msg.type, msg.key]);
      if (msg.key === 'b1') handle.receive({ type: 'offline' });
    } });
    handle.receive({ type: 'welcome', owner: 'source:r1', ver_base: 'r1-a', proto: 1 });
    assert.deepEqual(sent, [['hello', undefined], ['sub', 'b1']]);
    handle.closed();
    w.open();
    assert.deepEqual(w.take().map((m) => [m.type, m.key]),
      [['hello', undefined], ['sub', 'b1'], ['sub', 'b2'], ['viewed', 'b2']]);
    w.link.handle.closed();
    tab.close();
  });

  it('sends once what a write of the replay makes a tab say of its presence', () => {
    for (const { during, on, sent } of [
      { during: 'sub', on: true, sent: ['viewed', 'viewed'] },
      { during: 'viewed', on: true, sent: ['viewed', 'viewed'] },
      { during: 'sub', on: false, sent: [] }, // the leaving cancels the viewed not yet replayed
      { during: 'viewed', on: false, sent: ['viewed', 'leaving'] },
    ]) {
      const w = world();
      tab_sub(w.hub.connect({ actor: 'user:ann' }), 1, 'b1');
      w.remote.presence('board', 'b1', 'user:ann', true);
      const got = [];
      let said = false;
      const handle = w.remote.connect({ send(line) {
        const { type } = decode(line);
        got.push(type);
        if (type !== during || said) return;
        said = true;
        w.remote.presence('board', 'b1', 'user:ann', on);
      } });
      handle.receive({ type: 'welcome', owner: 'source:r1', ver_base: 'r1-a', proto: 1 });
      assert.deepEqual(got.filter((t) => t === 'viewed' || t === 'leaving'), sent, `${on} during ${during}`);
      handle.closed();
    }
  });

  it('marks an owner unreachable only if its closed connection got a hello', () => {
    const w = world();
    const early = [];
    const waiting = w.remote.connect({ send: (line) => early.push(line) });
    waiting.closed();
    assert.deepEqual(early, [], 'sent before welcome');
    assert.equal(w.remote.unreachable, null);
    w.open();
    w.link.handle.closed();
    assert.deepEqual(w.remote.unreachable, { why: 'source unreachable' });
  });

  it('says alive when it sent nothing, and ends a connection that delivers nothing', async () => {
    const w = world({ alive_ms: 20, dead_ms: 120 });
    const states = [];
    w.remote.on_state = (s) => states.push(s);
    w.open();
    w.take();
    await new Promise((r) => setTimeout(r, 70));
    assert.ok(w.take().every((m) => m.type === 'alive'));
    w.feed({ type: 'alive' });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(w.link.ended, null, 'an alive counts as the connection living');
    assert.ok(w.take('alive').length >= 1);
    await new Promise((r) => setTimeout(r, 160));
    assert.equal(w.link.ended?.code, 'dead');
    assert.deepEqual(states, ['up', 'down']);
  });

  it('says alive also on a connection that said offline', (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
    const w = world({ alive_ms: 20, dead_ms: 120 });
    w.open();
    w.feed({ type: 'offline' });
    w.take();
    t.mock.timers.tick(25);
    assert.ok(w.take('alive').length >= 1);
    w.link.handle.closed();
  });

  it('holds the hello of a successor until the connection that said offline has closed', () => {
    const w = world();
    const states = [];
    w.remote.on_state = (s) => states.push(s);
    w.open();
    const old = w.link.handle;
    w.feed({ type: 'offline' });
    w.take();
    w.open({ ver_base: 'r1-b' });
    assert.deepEqual(w.take(), [], 'source rule 18');
    old.closed();
    assert.deepEqual(w.take(), [{ type: 'hello', proto: 1, build: 'h' }]);
    assert.equal(w.remote.ver_base, 'r1-b');
    assert.deepEqual(states, ['up', 'offline', 'down', 'up']);
  });

  it('sends nothing to a successor that said offline while it waited, and greets the next one', () => {
    const w = world({ actor: 'source:r1' });
    w.open();
    const a = w.hub.connect({ actor: 'user:ann' });
    a.receive({ type: 'viewed', kind: 'board', key: 'b1' });
    w.hub.flush();
    const old = w.link.handle;
    w.open({ ver_base: 'r1-b' });
    w.feed({ type: 'offline' });
    w.take();
    const states = [];
    w.remote.on_state = (s) => states.push(s);
    old.closed();
    assert.deepEqual(w.take(), [], 'source rule 18');
    assert.deepEqual(states, ['down']);
    w.link.handle.closed();
    w.open({ ver_base: 'r1-c' });
    assert.deepEqual(w.take().map((m) => m.type), ['hello', 'viewed']);
    assert.deepEqual(states, ['down', 'down', 'up']);
  });

  it('sends each waiting action on the next connection when send() closes the one they go out on', async () => {
    const w = world();
    const a = w.hub.connect({ actor: 'user:ann' });
    for (const id of [1, 2, 3]) a.receive({ type: 'method', id, req: `t.${id}`, name: 'set', kind: 'board', key: 'b1', params: {} });
    w.hub.flush();
    a.take();
    const failing = w.remote.connect({ send: (line) => { if (decode(line).type === 'method') failing.closed(); } });
    failing.receive(encode({ type: 'welcome', ver_base: 'r1-a', build: 's', actor: 'hub', proto: 2, owner: 'source:r1' }));
    w.open();
    const sent = w.take('method');
    assert.deepEqual(sent.map((m) => m.req), ['t.1', 't.2', 't.3']);
    for (const m of sent) w.feed({ type: 'result', id: m.id });
    await tick();
    assert.deepEqual(a.take().filter((m) => m.type === 'result').map((m) => m.id), [1, 2, 3]);
  });

  for (const on of ['hello', 'viewed']) {
    it(`keeps no reader and does not tell up when send() closes the connection on ${on}`, () => {
      const w = world({ actor: 'source:r1' });
      w.hub.connect({ actor: 'user:ann' }).receive({ type: 'viewed', kind: 'board', key: 'b1' });
      w.hub.flush();
      const conns = w.hub.conns.size;
      const states = [];
      w.remote.on_state = (s) => states.push(s);
      const failing = w.remote.connect({ send: (line) => { if (decode(line).type === on) failing.closed(); } });
      failing.receive(encode({ type: 'welcome', ver_base: 'r1-a', build: 's', actor: 'hub', proto: 2, owner: 'source:r1' }));
      assert.equal(w.hub.conns.size, conns);
      assert.deepEqual(states, ['down']);
    });
  }

  it('refuses a proto it does not speak, and a connection it cannot use', () => {
    for (const proto of [0, 1.5, 3]) assert.throws(() => new RemoteSource({ actor: 'hub', proto }), TypeError, `proto ${proto}`);
    assert.throws(() => new RemoteSource().connect({ send() {} }), /add the source to a hub/);
    assert.throws(() => world().remote.connect({}), TypeError);
  });

  it('sends every waiting action once when send() answers each before it returns', async () => {
    const w = world();
    const a = w.hub.connect({ actor: 'user:ann' });
    for (const id of [1, 2, 3]) a.receive({ type: 'method', id, req: `t.${id}`, name: 'set', kind: 'board', key: 'b1', params: {} });
    w.hub.flush();
    a.take();
    const sent = [];
    const handle = w.remote.connect({ send: (line) => {
      const msg = decode(line);
      if (msg.type !== 'method') return;
      sent.push(msg.req);
      handle.receive(encode({ type: 'result', id: msg.id }));
    } });
    handle.receive(encode({ type: 'welcome', ver_base: 'r1-a', build: 's', actor: 'hub', proto: 2, owner: 'source:r1' }));
    await tick();
    assert.deepEqual(sent, ['t.1', 't.2', 't.3']);
    assert.deepEqual(a.take().filter((m) => m.type === 'result').map((m) => m.id), [1, 2, 3]);
  });

  it('asks for four pushed members at a time, and at once for one a tab subscribes', async () => {
    const at = (ver_g) => ({ ver_base: 'r1-a', ver_g });
    const w = world();
    w.open();
    const a = w.hub.connect({ actor: 'user:ann' });
    tab_sub(a, 1, 'l');
    const [list] = w.take('sub');
    const members = [1, 2, 3, 4, 5, 6].map((n) => ({ kind: 'board', key: `m${n}` }));
    w.feed(w.doc('l', { name: 'All' }, 4, { members }));
    w.feed({ type: 'ready', id: list.id, version: at(4) });
    await tick();
    const first = w.take('sub');
    assert.deepEqual(first.map((m) => m.key), ['m1', 'm2', 'm3', 'm4']);
    const answer = async (request, ver_g) => {
      w.feed(w.doc(request.key, {}, ver_g));
      w.feed({ type: 'ready', id: request.id, version: at(ver_g) });
      await tick();
    };
    await answer(first[0], 5);
    assert.deepEqual(w.take('sub').map((m) => m.key), ['m5']);
    tab_sub(a, 2, 'm6');
    assert.deepEqual(w.take('sub').map((m) => m.key), ['m6']);
    // The turn of `m6` comes: it is not asked for again.
    await answer(first[1], 6);
    assert.deepEqual(w.take('sub'), []);
  });

  it('holds a queued member\'s turn across a closed connection', async () => {
    const w = world();
    w.open();
    tab_sub(w.hub.connect({ actor: 'user:ann' }), 1, 'l');
    const [list] = w.take('sub');
    const members = [1, 2, 3, 4, 5, 6].map((n) => ({ kind: 'board', key: `m${n}` }));
    w.feed(w.doc('l', { name: 'All' }, 4, { members }));
    w.feed({ type: 'ready', id: list.id, version: { ver_base: 'r1-a', ver_g: 4 } });
    await tick();
    w.link.handle.closed();
    w.take();
    w.open();
    const again = w.take('sub');
    assert.deepEqual(again.map((m) => m.key), ['l', 'm1', 'm2', 'm3', 'm4']);
    for (const [n, key] of [[1, 'm5'], [2, 'm6']]) {
      w.feed(w.doc(again[n].key, {}, 4 + n));
      w.feed({ type: 'ready', id: again[n].id, version: { ver_base: 'r1-a', ver_g: 4 + n } });
      await tick();
      assert.deepEqual(w.take('sub').map((m) => m.key), [key]);
    }
  });

  it('greets no waiting successor while the hub closes every connection', async () => {
    const w = world();
    const states = [];
    w.open();
    const a = w.hub.connect({ actor: 'user:ann' });
    w.feed({ type: 'offline' });
    a.receive({ type: 'method', id: 1, name: 'set', kind: 'board', key: 'b1', params: {} });
    w.hub.flush();
    w.open();
    w.take();
    w.remote.on_state = (s) => states.push(s);
    w.remote.close();
    await tick();
    assert.deepEqual(w.take(), [], 'an action sent to a connection about to close could run unheard');
    assert.deepEqual(states, ['down', 'down']);
  });

  it('reads lines from bytes, whatever the chunks, and refuses what is no line', () => {
    const got = [];
    const push = line_splitter((line) => got.push(line));
    const bytes = new TextEncoder().encode(`${JSON.stringify({ type: 'alive', note: 'å\n' })}\n{"type":"alive"}\n{"type"`);
    for (let i = 0; i < bytes.length; i += 3) push(bytes.subarray(i, i + 3));
    assert.deepEqual(got.map(decode), [{ type: 'alive', note: 'å\n' }, { type: 'alive' }]);
    assert.throws(() => line_splitter(() => {})(Uint8Array.of(0xff, 10)), (e) => e instanceof Violation && e.code === 'shape');
    assert.throws(() => line_splitter(() => {})(new Uint8Array(LINE_MAX + 1)), (e) => e.code === 'shape');
    for (const bad of ['[1]\n', 'x\n', '{"id":1}\n', '{"type":"a"}\n{"type":"b"}\n']) assert.throws(() => decode(bad), (e) => e.code === 'shape', bad);
    const w = world();
    w.open();
    w.link.handle.receive_bytes(new TextEncoder().encode('not json\n'));
    assert.equal(w.link.ended?.code, 'shape');
  });

  it('serves a source its own reads only from proto 2, and never its own docs', async () => {
    const jobs = new Source({ owner: 'depot', ver_base: 'nx-a', ver_g: 7, kinds: ['job'], docs: [{ kind: 'job', key: 'j1', data: { n: 1 } }] });
    const w = world({ actor: 'source:r1', others: [jobs] });
    w.open();
    assert.deepEqual(w.take(), [{ type: 'hello', proto: 2, build: 'h', actor: 'source:r1' }]);
    w.feed({ type: 'sub', id: 1, kind: 'board', key: 'b1' });
    w.feed({ type: 'method', id: 2, req: 'r.1', name: 'set', kind: 'board', key: 'b1', params: {} });
    await tick();
    assert.deepEqual(w.take().map((m) => [m.type, m.id, m.error?.class]), [['nosub', 1, 'denied'], ['ack', 2, undefined], ['result', 2, 'denied']]);
    // A flux is none of a source's own messages.
    w.feed({ type: 'flux', id: 3, kind: 'job', key: 'j1', field: 'n', value: 2 });
    assert.equal(w.link.ended?.code, 'shape');
    assert.throws(() => new RemoteSource({ proto: 2 }), TypeError);
    assert.equal(new RemoteSource({}).proto, 1, 'a hub that names no actor speaks proto 1');
  });

  it('stops with its tabs and leaves the connection to a source open', async () => {
    const w = world({ actor: 'source:r1' });
    w.open();
    const a = w.hub.connect({ actor: 'user:ann' });
    const report = await w.hub.stop({ timeout: 50 });
    assert.deepEqual(report, { forced: [] });
    assert.equal(a.closed, true);
    assert.equal(w.link.handle.open, true);
    assert.ok(!w.take().some((m) => m.type === 'offline'), 'the hop has no offline from the hub');
  });
});

// A tab holds the list `l`, which has no member yet.
async function listed() {
  const w = world();
  w.open();
  const a = w.hub.connect({ actor: 'user:ann' });
  tab_sub(a, 1, 'l');
  w.feed(w.doc('l', { name: 'All' }, 4, { members: [] }));
  w.feed({ type: 'ready', id: 1, version: { ver_base: 'r1-a', ver_g: 4 } });
  await tick();
  w.take();
  a.take();
  const add = (ver_g, extra) => w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g,
    changes: [{ kind: 'board', key: 'l', members: [{ kind: 'board', key: 'm' }], ...extra }] });
  return { ...w, a, add };
}

const changes_of = (conn, key) => conn.take().flatMap((m) => m.changes ?? []).filter((c) => c.key === key);

describe('two sources of one kind', () => {
  const open_to_all = { board: () => true };
  const mem = (docs = []) => new Source({ owner: 'mem', ver_base: 'm-a', kinds: ['board'], authorize: open_to_all, docs });
  const make = (other, data) => other.commit([{ kind: 'board', key: 'x', data }]);
  const remove = (other) => other.commit([{ kind: 'board', key: 'x', gone: true }]);
  const not_found = (w, id) => w.feed({ type: 'nosub', id, error: { class: 'not_found', why: 'no board x' }, version: { ver_base: 'r1-a', ver_g: 1 } });
  const sent = (conn) => conn.take().filter((m) => m.type === 'tx').map((m) => [m.owner, m.changes[0].gone ? 'gone' : m.changes[0].data ?? m.changes[0].patch]);

  it('answers a missing resume at the current owner when the previous remote owner has only welcomed', () => {
    const other = mem();
    make(other, {});
    remove(other);
    const w = world({ first: [other] });
    w.open();
    const a = w.hub.connect({ actor: 'user:ann' });
    tab_sub(a, 1, 'x', { version: { ver_base: 'r1-a', ver_g: 3 } });
    assert.deepEqual(sent(a), [['mem', 'gone']]);
    assert.equal(w.remote.ver_g, 0);
    w.link.handle.closed();
    a.close();
  });

  it('denies a reading source a missing resume in its own version', () => {
    const other = mem();
    const w = world({ actor: 'source:r1', first: [other] });
    w.open();
    w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 4, changes: [] });
    w.take();
    w.feed({ type: 'sub', id: 1, kind: 'board', key: 'x', version: { ver_base: 'r1-a', ver_g: 3 } });
    assert.deepEqual(w.take().map((m) => [m.type, m.error?.class]), [['nosub', 'denied']]);
    w.link.handle.closed();
  });

  async function subscribed(other) {
    const w = world({ others: [other] });
    w.open();
    const a = w.hub.connect({ actor: 'user:ann' });
    a.take();
    tab_sub(a, 1, 'x');
    await tick();
    return { ...w, a };
  }

  it('keeps a doc another source holds when the source asked for it answers not_found', async () => {
    const other = mem();
    const w = await subscribed(other);
    not_found(w, w.take('sub')[0].id);
    await tick();
    w.a.take();
    make(other, { n: 1 });
    w.hub.flush();
    assert.deepEqual(sent(w.a), [['mem', { n: 1 }]]);
    w.link.handle.closed();
    w.open();
    not_found(w, w.take('sub')[0].id);
    await tick();
    assert.deepEqual(sent(w.a), []);
    other.commit([{ kind: 'board', key: 'x', patch: { n: 2 } }]);
    w.hub.flush();
    assert.deepEqual(sent(w.a), [['mem', { n: 2 }]]);
    remove(other);
    w.hub.flush();
    assert.deepEqual(sent(w.a), [['mem', 'gone']]);
    w.feed(w.doc('x', { n: 3 }, 2, { pushed: true }));
    assert.deepEqual(sent(w.a), [['source:r1', { n: 3 }]]);
  });

  it('releases an unsubscribed doc at the source that counted the tab, though another holds it now', async () => {
    const other = mem();
    const w = await subscribed(other);
    const b = w.hub.connect({ actor: 'user:bob' });
    tab_sub(b, 1, 'x');
    not_found(w, w.take('sub')[0].id);
    await tick();
    make(other, { n: 1 });
    w.hub.flush();
    const unsub = (conn) => { conn.receive({ type: 'unsub', id: 2, kind: 'board', key: 'x' }); w.hub.flush(); };
    unsub(w.a);
    assert.deepEqual(w.take('unsub'), []);
    unsub(b);
    assert.deepEqual(w.take('unsub').map((m) => m.key), ['x']);
  });

  it('counts a view at the other source when the one that counted it removes the doc', async () => {
    const x = { kind: 'board', key: 'x', data: {} };
    const first = mem([x]);
    const second = new Source({ owner: 'two', ver_base: 't-a', kinds: ['board'], authorize: open_to_all, docs: [x] });
    const hub = new Hub({ ver_base: 'hub-1', sources: [first, second] });
    const a = hub.connect({ actor: 'user:ann' });
    const viewers = () => [first, second].map((s) => s.docs.get('board/x')?.fields.viewers ?? null);
    a.receive({ type: 'viewed', kind: 'board', key: 'x' });
    await hub.flush();
    assert.deepEqual(viewers(), [['user:ann'], null]);
    remove(first);
    await tick();
    assert.deepEqual(viewers(), [null, ['user:ann']]);
    a.receive({ type: 'leaving', kind: 'board', key: 'x' });
    await hub.flush();
    assert.deepEqual(viewers(), [null, null]);
    make(first, {});
    first.commit();
    assert.deepEqual(viewers(), [null, null], 'the first source counts no view');
  });

  it('sends the doc another source holds when the source that sent it removes it', async () => {
    const other = mem();
    const w = await subscribed(other);
    const [asked] = w.take('sub');
    w.feed(w.doc('x', { from: 'r1' }, 2));
    w.feed({ type: 'ready', id: asked.id, version: { ver_base: 'r1-a', ver_g: 2 } });
    await tick();
    make(other, { from: 'mem' });
    w.hub.flush();
    // The first source's later change is what the tab holds when the doc is removed there.
    w.feed(w.doc('x', { from: 'r1' }, 3));
    w.a.take();
    w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 4, changes: [{ kind: 'board', key: 'x', gone: true }] });
    assert.deepEqual(sent(w.a), [['mem', { from: 'mem' }]]);
  });

  it('counts a tab sent the holder\'s doc among its readers there', async () => {
    const other = mem();
    const remote = new RemoteSource({ serves: (kind, key) => kind === 'board' && key === 'x', build: 'h' });
    const hub = new Hub({ ver_base: 'hub-1', build: 'h', sources: [other, remote] });
    const lines_sent = [];
    const handle = remote.connect({ send: (line) => lines_sent.push(decode(line)) });
    const feed = (msg) => handle.receive(encode(msg));
    const at = { owner: 'source:r1', ver_base: 'r1-a' };
    feed({ type: 'welcome', build: 's', actor: 'hub', proto: 2, ...at });
    const a = hub.connect({ actor: 'user:ann' });
    const b = hub.connect({ actor: 'user:bob' });
    tab_sub(b, 1, 'x');
    const asked = lines_sent.find((m) => m.type === 'sub');
    feed({ type: 'tx', ...at, ver_g: 2, changes: [{ kind: 'board', key: 'x', data: { from: 'r1' } }] });
    feed({ type: 'ready', id: asked.id, version: { ver_base: 'r1-a', ver_g: 2 } });
    await tick();
    make(other, { from: 'mem' });
    hub.flush();
    tab_sub(a, 1, 'x');
    await tick();
    a.take();
    remove(other);
    hub.flush();
    assert.deepEqual(sent(a), [['source:r1', { from: 'r1' }]]);
    b.receive({ type: 'unsub', id: 2, kind: 'board', key: 'x' });
    hub.flush();
    feed({ type: 'tx', ...at, ver_g: 3, changes: [{ kind: 'board', key: 'x', data: { n: 3 } }] });
    await tick();
    assert.deepEqual(sent(a), [['source:r1', { n: 3 }]]);
  });

  it('sends the holder\'s doc once its resume is answered unchanged', async () => {
    const other = mem();
    const remote = new RemoteSource({ serves: (kind, key) => kind === 'board' && key === 'x', build: 'h' });
    const hub = new Hub({ ver_base: 'hub-1', build: 'h', sources: [other, remote] });
    const lines_sent = [];
    const connect = () => remote.connect({ send: (line) => lines_sent.push(decode(line)) });
    const at = { owner: 'source:r1', ver_base: 'r1-a' };
    const welcome = (handle) => handle.receive(encode({ type: 'welcome', build: 's', actor: 'hub', proto: 2, ...at }));
    const first = connect();
    welcome(first);
    const b = hub.connect({ actor: 'user:bob' });
    tab_sub(b, 1, 'x');
    first.receive(encode({ type: 'tx', ...at, ver_g: 2, changes: [{ kind: 'board', key: 'x', data: { from: 'r1' } }] }));
    first.receive(encode({ type: 'ready', id: lines_sent.find((m) => m.type === 'sub').id, version: { ver_base: 'r1-a', ver_g: 2 } }));
    await tick();
    make(other, { from: 'mem' });
    hub.flush();
    const a = hub.connect({ actor: 'user:ann' });
    tab_sub(a, 1, 'x');
    await tick();
    a.take();
    first.closed();
    lines_sent.length = 0;
    const second = connect();
    welcome(second);
    const resume = lines_sent.find((m) => m.type === 'sub');
    remove(other);
    hub.flush();
    assert.deepEqual(sent(a), []);
    second.receive(encode({ type: 'ready', id: resume.id, unchanged: true, version: resume.version }));
    await tick();
    assert.deepEqual(sent(a), [['source:r1', { from: 'r1' }]]);
  });

  it('sends a doc whole when a change with no body comes from another source than the one it was sent from', async () => {
    const x = (from) => ({ kind: 'board', key: 'x', data: { from } });
    const first = mem([x('mem')]);
    const second = new Source({ owner: 'two', ver_base: 't-a', kinds: ['board'], authorize: open_to_all, docs: [x('two')] });
    const hub = new Hub({ ver_base: 'hub-1', sources: [first, second] });
    const a = hub.connect({ actor: 'user:ann' });
    tab_sub(a, 1, 'x');
    await hub.flush();
    assert.deepEqual(sent(a), [['mem', { from: 'mem' }]]);
    second.commit([{ kind: 'board', key: 'x', lock: { why: 'busy' } }]);
    hub.flush();
    const [change] = changes_of(a, 'x');
    assert.deepEqual([change.data, change.lock], [{ from: 'two' }, { why: 'busy' }]);
    remove(first);
    hub.flush();
    assert.deepEqual(sent(a), [], 'the tab has the holder\'s doc already');
  });

  it('clears the lock of a doc sent by an earlier run of another source when a source here makes it', async () => {
    const other = mem();
    const w = await subscribed(other);
    const [asked] = w.take('sub');
    w.feed(w.doc('x', { from: 'r1' }, 5, { lock: { why: 'gate' } }));
    w.feed({ type: 'ready', id: asked.id, version: { ver_base: 'r1-a', ver_g: 5 } });
    await tick();
    assert.deepEqual(changes_of(w.a, 'x').at(-1).lock, { why: 'gate' });
    w.link.handle.closed();
    w.open({ ver_base: 'r1-b' });
    // The resume is not answered yet.
    make(other, { from: 'mem' });
    w.hub.flush();
    const [change] = changes_of(w.a, 'x');
    assert.deepEqual([change.data, change.lock], [{ from: 'mem' }, null]);
  });

  // Tab `a` was sent `x` by the in-memory source, and the source `r1` holds it too.
  it('counts a tab sent the copy another source answers a second reader with', async () => {
    const other = mem();
    const w = world({ others: [other] });
    w.open();
    const a = w.hub.connect({ actor: 'user:ann' });
    const b = w.hub.connect({ actor: 'user:bob' });
    tab_sub(b, 1, 'x');
    const [asked] = w.take('sub');
    make(other, { from: 'mem' });
    w.hub.flush();
    tab_sub(a, 1, 'x');
    w.feed(w.doc('x', { from: 'r1' }, 2));
    w.feed({ type: 'ready', id: asked.id, version: { ver_base: 'r1-a', ver_g: 2 } });
    await tick();
    assert.deepEqual(sent(a).at(-1), ['source:r1', { from: 'r1' }]);
    b.receive({ type: 'unsub', id: 2, kind: 'board', key: 'x' });
    w.hub.flush();
    assert.deepEqual(w.take('unsub'), []);
    w.feed(w.doc('x', { n: 3 }, 3));
    await tick();
    assert.deepEqual(sent(a), [['source:r1', { n: 3 }]]);
    a.receive({ type: 'unsub', id: 2, kind: 'board', key: 'x' });
    w.hub.flush();
    assert.deepEqual(w.take('unsub').map((m) => m.key), ['x']);
  });

  async function sent_by_other() {
    const other = mem();
    const w = await subscribed(other);
    const [asked] = w.take('sub');
    w.feed(w.doc('x', { from: 'r1' }, 2));
    w.feed({ type: 'ready', id: asked.id, version: { ver_base: 'r1-a', ver_g: 2 } });
    await tick();
    make(other, { from: 'mem' });
    w.hub.flush();
    const { ver_base, ver_g } = w.a.take().findLast((m) => m.type === 'tx');
    return { ...w, other, held: { owner: 'mem', ver_base, ver_g } };
  }
  const not_live = { why: 'gone dark' };
  const dark = (ver_g) => ({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g, changes: [{ kind: 'board', key: 'x', not_live }] });

  it('says not_live in the name of the owner whose version the tab holds', async () => {
    const w = await sent_by_other();
    w.link.handle.closed();
    w.open();
    const [resume] = w.take('sub');
    remove(w.other);
    w.hub.flush();
    w.a.take();
    w.feed(dark(2));
    w.feed({ type: 'ready', id: resume.id });
    await tick();
    assert.deepEqual(w.a.take().filter((m) => m.type === 'tx'), [{ type: 'tx', ...w.held, changes: [{ kind: 'board', key: 'x', not_live }] }]);
  });

  it('says nothing of a doc it cannot read to a tab whose data another source still holds', async () => {
    const w = await sent_by_other();
    w.link.handle.closed();
    w.open();
    const [resume] = w.take('sub');
    w.feed(dark(2));
    w.feed({ type: 'ready', id: resume.id });
    await tick();
    w.feed(dark(3));
    assert.deepEqual(w.a.take().filter((m) => m.type === 'tx'), []);
  });

  it('says not_live when the source that still holds a removed doc cannot read it', async () => {
    const other = mem();
    const w = world({ first: [other], serves: (kind, key) => kind === 'board' && key === 'x' });
    w.open();
    const b = w.hub.connect({ actor: 'user:bob' });
    tab_sub(b, 1, 'x');
    const [asked] = w.take('sub');
    w.feed(w.doc('x', { from: 'r1' }, 2));
    w.feed({ type: 'ready', id: asked.id, version: { ver_base: 'r1-a', ver_g: 2 } });
    await tick();
    make(other, { from: 'mem' });
    w.hub.flush();
    const a = w.hub.connect({ actor: 'user:ann' });
    tab_sub(a, 1, 'x');
    await tick();
    const { owner, ver_base, ver_g } = a.take().findLast((m) => m.type === 'tx');
    assert.equal(owner, 'mem');
    w.link.handle.closed();
    w.open();
    const [resume] = w.take('sub');
    w.feed(dark(2));
    w.feed({ type: 'ready', id: resume.id });
    await tick();
    a.take();
    remove(other);
    w.hub.flush();
    await tick();
    assert.deepEqual(a.take().filter((m) => m.type === 'tx'),
      [{ type: 'tx', owner, ver_base, ver_g, changes: [{ kind: 'board', key: 'x', not_live }] }]);
  });
});

// The doc a tab that holds `held` current has after what `conn` was sent, by wire rule 2: a change
// above its version is taken, and one with no body moves the version of the data held.
function held_after(conn, key, held) {
  const doc = { ...held };
  for (const tx of conn.take().filter((m) => m.type === 'tx')) {
    const change = tx.changes.find((c) => c.key === key);
    if (!change) continue;
    if (tx.ver_g > doc.ver_g) Object.assign(doc, change, { ver_g: tx.ver_g });
    else if (tx.ver_g === doc.ver_g && !('data' in change) && !('patch' in change) && !change.gone && change.not_live) {
      doc.not_live = change.not_live;
    }
  }
  return doc;
}

describe('a connection counted at one source for a doc that another comes to serve', () => {
  const not_found = { class: 'not_found', why: 'none yet' };
  const denied = { class: 'denied', why: 'not yours' };

  // Another source in another process, which claims `board/<key>` and is connected.
  function claimer(w, key) {
    const remote = new RemoteSource({ serves: (kind, k) => kind === 'board' && k === key });
    w.hub.add(remote);
    const sent = [];
    const handle = remote.connect({ send: (line) => sent.push(decode(line)) });
    handle.receive(encode({ type: 'welcome', ver_base: 'r2-a', build: 's', actor: 'hub', proto: 1, owner: 'source:r2' }));
    return { remote, take: () => sent.splice(0), feed: (msg) => handle.receive(encode(msg)) };
  }

  it('is released there by the unsub of a doc an in-memory source made meanwhile', async () => {
    const depot = new Source({ owner: 'depot', ver_base: 'N', ver_g: 1, kinds: ['board'] });
    const w = world({ others: [depot] });
    w.open();
    const a = w.hub.connect({ actor: 'user:ann' });
    tab_sub(a, 1, 'x');
    const [asked] = w.take('sub');
    w.feed({ type: 'nosub', id: asked.id, error: not_found });
    await tick();
    a.take();
    depot.commit([{ kind: 'board', key: 'x', data: { n: 1 } }]);
    assert.deepEqual(a.take().map((m) => [m.owner, m.changes[0].pushed]), [['depot', true]]);
    a.receive({ type: 'unsub', id: 2, kind: 'board', key: 'x' });
    w.hub.flush();
    assert.deepEqual(w.hub.demand('board', 'x'), []);
    assert.deepEqual(w.take().map((m) => [m.type, m.key]), [['unsub', 'x']]);
  });

  it('is released there when the source added since refuses the tab\'s next sub', async () => {
    const w = world();
    w.open();
    const a = w.hub.connect({ actor: 'user:ann' });
    tab_sub(a, 1, 'x');
    const [asked] = w.take('sub');
    w.feed({ type: 'nosub', id: asked.id, error: not_found });
    await tick();
    const second = claimer(w, 'x');
    tab_sub(a, 2, 'x');
    second.feed({ type: 'nosub', id: second.take().find((m) => m.type === 'sub').id, error: denied });
    await tick();
    assert.deepEqual(a.take().at(-1), { type: 'nosub', id: 2, error: denied });
    assert.deepEqual(w.hub.demand('board', 'x'), []);
    assert.deepEqual(w.take().map((m) => [m.type, m.key]), [['unsub', 'x']]);
  });

  it('is released there when an in-memory source added since refuses to load the doc', async () => {
    const w = world();
    w.open();
    const a = w.hub.connect({ actor: 'user:ann' });
    tab_sub(a, 1, 'x');
    const [asked] = w.take('sub');
    w.feed({ type: 'nosub', id: asked.id, error: not_found });
    await tick();
    const depot = new Source({ owner: 'depot', ver_base: 'N', ver_g: 1, load: async () => { throw new Refusal('denied', 'not yours'); } });
    depot.serves = (kind, key) => kind === 'board' && key === 'x';
    w.hub.add(depot);
    await tick();
    assert.deepEqual(w.hub.demand('board', 'x'), []);
    assert.deepEqual(w.take().map((m) => [m.type, m.key]), [['unsub', 'x']]);
  });

  it('is released there when a reading source is denied the doc with a stream made meanwhile', async () => {
    const depot = new Source({ owner: 'depot', ver_base: 'N', ver_g: 1, kinds: ['board'] });
    const w = world({ actor: 'hub', others: [depot] });
    w.open();
    const second = claimer(w, 'x');
    w.take();
    w.feed({ type: 'sub', id: 1, kind: 'board', key: 'x' });
    const asked = second.take().find((m) => m.type === 'sub');
    depot.commit([{ kind: 'board', key: 'x', data: { n: 1 }, stream: { id: 's1' } }]);
    second.feed({ type: 'nosub', id: asked.id, error: not_found });
    await tick();
    assert.deepEqual(w.take().map((m) => [m.type, m.error?.class]), [['nosub', 'denied']]);
    assert.deepEqual(w.hub.demand('board', 'x'), []);
    assert.deepEqual(second.take().map((m) => [m.type, m.key]), [['unsub', 'x']]);
  });

  it('is still pushed a listed member once its owner makes it, after a resume of it was refused transient', async () => {
    const lists = new Source({ owner: 'lists', ver_base: 'N', ver_g: 1,
      docs: [{ kind: 'list', key: 'all', data: {}, members: [{ kind: 'board', key: 'm' }] }] });
    const w = world({ first: [lists] });
    w.open();
    const a = w.hub.connect({ actor: 'user:ann' });
    a.receive({ type: 'sub', id: 1, kind: 'list', key: 'all' });
    w.hub.flush();
    w.feed({ type: 'nosub', id: w.take('sub')[0].id, error: not_found });
    await tick();
    a.take();
    tab_sub(a, 2, 'm', { version: { ver_base: 'r1-a', ver_g: 3 } });
    assert.deepEqual(a.take().map((m) => [m.type, m.error?.class]), [['nosub', 'transient']]);
    assert.deepEqual(w.take(), [], 'the request for the member stands');
    w.feed(w.doc('m', { n: 1 }, 1));
    assert.deepEqual(a.take().flatMap((m) => m.changes.map((c) => [c.key, c.data, c.pushed])), [['m', { n: 1 }, true]]);
  });

  it('is released at both once no list names a member that neither sent', async () => {
    const w = await listed();
    w.add(5);
    const [member] = w.take('sub');
    w.feed({ type: 'nosub', id: member.id, error: not_found });
    const second = claimer(w, 'm');
    assert.deepEqual(second.take().filter((m) => m.type === 'sub').map((m) => m.key), ['m']);
    w.a.receive({ type: 'unsub', id: 2, kind: 'board', key: 'l' });
    w.hub.flush();
    assert.deepEqual(w.hub.demand('board', 'm'), []);
    assert.deepEqual(w.take('unsub').map((m) => m.key).sort(), ['l', 'm']);
    assert.deepEqual(second.take().map((m) => [m.type, m.key]), [['unsub', 'm']]);
  });
});

describe('what the hub keeps and drops of a source', () => {
  it('copies the unfinished tail of a Buffer the transport fills again', () => {
    const got = [];
    const push = line_splitter((line) => got.push(line));
    const buffer = Buffer.from('{"type":"al');
    push(buffer);
    buffer.fill('x');
    push(Buffer.from('ive"}\n'));
    assert.deepEqual(got, ['{"type":"alive"}\n']);
  });

  it('keeps who made a change when a later kept tx names nobody', async () => {
    const w = await listed();
    w.add(5, { by: 'user:bo' });
    w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 6, changes: [{ kind: 'board', key: 'l', viewers: ['user:cy'] }] });
    w.feed(w.doc('m', { name: 'M' }, 6));
    w.feed({ type: 'ready', id: w.remote.requests.find((e) => e.body.key === 'm').id, version: { ver_base: 'r1-a', ver_g: 6 } });
    await tick();
    assert.deepEqual(changes_of(w.a, 'l').map((c) => c.by), ['user:bo']);
  });

  it('names another actor when the tab\'s own change is kept after theirs', async () => {
    const w = await listed();
    w.add(5, { by: 'user:bo' });
    w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 6, changes: [{ kind: 'board', key: 'l', by: 'user:ann' }] });
    w.feed(w.doc('m', { name: 'M' }, 6));
    w.feed({ type: 'ready', id: w.remote.requests.find((e) => e.body.key === 'm').id, version: { ver_base: 'r1-a', ver_g: 6 } });
    await tick();
    assert.deepEqual(changes_of(w.a, 'l').map((c) => c.by), ['user:bo']);
  });

  it('names another actor when one deferred tx replaces a doc as them, then as the tab\'s actor', async () => {
    const w = await listed();
    w.feed({
      type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 5,
      changes: [
        { kind: 'board', key: 'l', gone: true, by: 'user:bo' },
        { kind: 'board', key: 'l', data: { name: 'All' }, members: [{ kind: 'board', key: 'm' }], by: 'user:ann' },
      ],
    });
    w.feed(w.doc('m', { name: 'M' }, 5));
    w.feed({ type: 'ready', id: w.remote.requests.find((e) => e.body.key === 'm').id, version: { ver_base: 'r1-a', ver_g: 5 } });
    await tick();
    assert.deepEqual(changes_of(w.a, 'l').map((c) => c.by), ['user:bo']);
  });

  it('says a list has no members when a later kept tx cleared them', async () => {
    const w = await listed();
    w.add(5);
    w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 6, changes: [{ kind: 'board', key: 'l', members: null }] });
    w.feed(w.doc('m', { name: 'M' }, 6));
    w.feed({ type: 'ready', id: w.remote.requests.find((e) => e.body.key === 'm').id, version: { ver_base: 'r1-a', ver_g: 6 } });
    await tick();
    assert.deepEqual(changes_of(w.a, 'l').map((c) => c.members), [[]]);
  });

  it('delivers a list whose new members are refused, and asks for each once', async () => {
    const w = await listed();
    w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 5,
      changes: [{ kind: 'board', key: 'l', members: [{ kind: 'board', key: 'm' }, { kind: 'board', key: 'n' }] }] });
    const asked = w.take('sub');
    assert.deepEqual(asked.map((m) => m.key), ['m', 'n']);
    for (const m of asked) w.feed({ type: 'nosub', id: m.id, error: { class: 'denied', why: 'no' } });
    await tick();
    assert.deepEqual(w.take('sub'), []);
    assert.equal(changes_of(w.a, 'l').length, 1);
  });

  it('asks again on the next connection after an answer to a sub that ended this one', async () => {
    const version = { ver_base: 'r1-a', ver_g: 4 };
    for (const [code, answer] of [['ready_before_data', { type: 'ready', version }],
      ['unchanged_mismatch', { type: 'ready', version, unchanged: true }]]) {
      const w = world();
      w.open();
      tab_sub(w.hub.connect({ actor: 'user:ann' }), 1, 'b1');
      w.feed({ ...answer, id: w.take('sub')[0].id });
      assert.equal(w.link.ended?.code, code);
      w.open();
      assert.deepEqual(w.take('sub').map((m) => m.key), ['b1'], code);
    }

    const w = await listed();
    w.link.handle.closed();
    w.open();
    w.feed({ type: 'nosub', id: w.take('sub')[0].id, error: { class: 'not_found' } });
    assert.equal(w.link.ended?.code, 'wrong_answer');
    w.open();
    assert.deepEqual(w.take('sub').map((m) => [m.key, m.version]), [['l', version]]);
  });

  it('withholds a kept list whose resume is answered unreadable, and relays it once confirmed', async () => {
    for (const refused of [false, true]) {
      const w = await listed();
      w.add(5);
      const [member] = w.take('sub');
      w.link.handle.closed();
      w.open();
      let sent = w.take('sub');
      const id = (key) => sent.find((m) => m.key === key).id;
      if (refused) {
        w.feed({ type: 'nosub', id: id('l'), error: { class: 'denied', why: 'no' } });
        await tick();
        w.link.handle.closed();
        w.open();
        sent = w.take('sub');
      }
      w.a.take();
      w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 6, changes: [{ kind: 'board', key: 'l', not_live: { why: 'gone dark' } }] });
      w.feed({ type: 'ready', id: id('l') });
      w.feed(w.doc('m', { name: 'M' }, 6));
      w.feed({ type: 'ready', id: id('m') ?? member.id, version: { ver_base: 'r1-a', ver_g: 6 } });
      await tick();
      const txs = w.a.take().filter((m) => m.type === 'tx' && m.changes.some((c) => c.key === 'l'));
      assert.deepEqual(txs.map((m) => [m.ver_g, m.changes.find((c) => c.key === 'l')]),
        [[4, { kind: 'board', key: 'l', not_live: { why: 'gone dark' } }]], `refused: ${refused}`);

      w.link.handle.closed();
      w.open();
      sent = w.take('sub');
      w.feed({ type: 'ready', id: id('l'), version: { ver_base: 'r1-a', ver_g: 5 }, unchanged: true });
      w.feed({ type: 'ready', id: id('m'), version: { ver_base: 'r1-a', ver_g: 6 }, unchanged: true });
      await tick();
      assert.deepEqual(changes_of(w.a, 'l').map((c) => [c.data, c.members]),
        [[{ name: 'All' }, [{ kind: 'board', key: 'm' }]]], `refused: ${refused}`);
    }
  });

  it('moves neither a tab nor its own copy past the data held when the fields of an unreadable doc change', async () => {
    const at = (ver_g) => ({ ver_base: 'r1-a', ver_g });
    const members = [{ kind: 'board', key: 'm' }];
    const viewers = ['user:cy'];
    const w = await listed();
    w.add(5);
    const reopen = () => { w.link.handle.closed(); w.open(); return Object.fromEntries(w.take('sub').map((m) => [m.key, m])); };
    const first = reopen();
    w.feed({ type: 'tx', owner: 'source:r1', ...at(6), changes: [{ kind: 'board', key: 'l', not_live: { why: 'gone dark' } }] });
    w.feed({ type: 'ready', id: first.l.id });
    w.feed(w.doc('m', { name: 'M' }, 6));
    w.feed({ type: 'ready', id: first.m.id, version: at(6) });
    await tick();
    w.feed({ type: 'tx', owner: 'source:r1', ...at(7), changes: [{ kind: 'board', key: 'l', viewers }] });
    await tick();
    const before = held_after(w.a, 'l', { ver_g: 4, data: { name: 'All' }, members: [] });
    assert.deepEqual([before.ver_g, before.not_live], [4, { why: 'gone dark' }]);

    const second = reopen();
    assert.deepEqual(second.l.version, at(5), 'the version of the data the hub holds');
    w.feed(w.doc('l', { name: 'New' }, 7, { members, viewers }));
    w.feed({ type: 'ready', id: second.l.id, version: at(7) });
    await tick();
    const tab = held_after(w.a, 'l', before);
    assert.deepEqual([tab.data, tab.members, tab.viewers, tab.not_live], [{ name: 'New' }, members, viewers, null]);
  });

  it('names the version of a patch to an unreadable doc in its next resume', async () => {
    const at = (ver_g) => ({ ver_base: 'r1-a', ver_g });
    const w = await listed();
    const reopen = () => { w.link.handle.closed(); w.open(); return w.take('sub'); };
    const patched = (base, ver_g, name) => w.feed({ type: 'tx', owner: 'source:r1', ...at(ver_g),
      changes: [{ kind: 'board', key: 'l', base, patch: { name } }] });
    const [resume] = reopen();
    w.feed({ type: 'tx', owner: 'source:r1', ...at(6), changes: [{ kind: 'board', key: 'l', not_live: { why: 'gone dark' } }] });
    w.feed({ type: 'ready', id: resume.id });
    await tick();
    patched(4, 7, 'New');
    await tick();
    assert.deepEqual(reopen().map((m) => m.version), [at(7)]);
    patched(7, 8, 'Newer');
    await tick();
    assert.deepEqual(w.take('sub'), [], 'a patch based on that version is taken');
  });

  it('sends only not_live of an unreadable doc that one tx changes twice', async () => {
    const at = (ver_g) => ({ ver_base: 'r1-a', ver_g });
    const w = await listed();
    w.link.handle.closed();
    w.open();
    const [resume] = w.take('sub');
    w.feed({ type: 'tx', owner: 'source:r1', ...at(6), changes: [{ kind: 'board', key: 'l', not_live: { why: 'gone dark' } }] });
    w.feed({ type: 'ready', id: resume.id });
    await tick();
    w.a.take();
    const not_live = { why: 'still dark' };
    w.feed({ type: 'tx', owner: 'source:r1', ...at(9), changes: [{ kind: 'board', key: 'l', not_live },
      { kind: 'board', key: 'l', viewers: ['user:cy'] }] });
    await tick();
    assert.deepEqual(w.a.take().filter((m) => m.type === 'tx').map((m) => [m.ver_g, m.changes]),
      [[4, [{ kind: 'board', key: 'l', not_live }]]]);
  });

  it('sends a doc whole once confirmed to a tab that first subscribed it while its source could not read it', async () => {
    const not_live = { why: 'gone dark' };
    for (const ver_g of [4, 9]) {
      const w = await listed();
      w.link.handle.closed();
      w.open();
      const [resume] = w.take('sub');
      w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g, changes: [{ kind: 'board', key: 'l', not_live }] });
      w.feed({ type: 'ready', id: resume.id });
      await tick();
      const b = w.hub.connect({ actor: 'user:bo' });
      tab_sub(b, 1, 'l');
      await tick();
      assert.deepEqual(changes_of(b, 'l').map((c) => [c.data, c.not_live]), [[undefined, not_live]], `at ${ver_g}`);

      w.link.handle.closed();
      w.open();
      const [again] = w.take('sub');
      w.feed({ type: 'ready', id: again.id, version: { ver_base: 'r1-a', ver_g: 4 }, unchanged: true });
      await tick();
      assert.deepEqual(changes_of(b, 'l').map((c) => [c.data, c.not_live]), [[{ name: 'All' }, null]], `at ${ver_g}`);
    }
  });

  it('confirms a doc with the source\'s latest not_live after its resume was answered unreadable', async () => {
    const at = (ver_g) => ({ ver_base: 'r1-a', ver_g });
    const dark = { why: 'gone dark' };
    const newer = { why: 'still dark' };
    for (const [then, not_live] of [['answered unreadable again', null], ['changed by a later tx', newer]]) {
      const w = await listed();
      const reopen = () => { w.link.handle.closed(); w.open(); return w.take('sub')[0]; };
      const unreadable = async (resume) => {
        w.feed({ type: 'tx', owner: 'source:r1', ...at(6), changes: [{ kind: 'board', key: 'l', not_live: dark }] });
        w.feed({ type: 'ready', id: resume.id });
        await tick();
      };
      await unreadable(reopen());
      if (not_live) {
        w.feed({ type: 'tx', owner: 'source:r1', ...at(7), changes: [{ kind: 'board', key: 'l', not_live }] });
        await tick();
      } else {
        await unreadable(reopen());
      }
      const b = w.hub.connect({ actor: 'user:bo' });
      tab_sub(b, 1, 'l');
      await tick();

      w.feed({ type: 'ready', id: reopen().id, version: at(4), unchanged: true });
      await tick();
      const last = changes_of(b, 'l').at(-1);
      assert.deepEqual([last.data, last.not_live], [{ name: 'All' }, not_live], then);
    }
  });

  it('puts back the not_live a doc had before its resume was answered unreadable, once confirmed', async () => {
    for (const not_live of [{ why: 'slow disk' }, null]) {
      const w = await listed();
      w.add(5, { members: [], not_live });
      await tick();
      const reopen = () => { w.link.handle.closed(); w.open(); return w.take('sub')[0]; };
      const dark = { why: 'gone dark' };
      const unreadable = reopen();
      w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 6, changes: [{ kind: 'board', key: 'l', not_live: dark }] });
      w.feed({ type: 'ready', id: unreadable.id });
      await tick();
      const b = w.hub.connect({ actor: 'user:bo' });
      tab_sub(b, 1, 'l');
      await tick();
      assert.deepEqual(changes_of(b, 'l').map((c) => [c.data, c.not_live]), [[undefined, dark]]);
      w.a.take();

      const confirmed = reopen();
      w.feed({ type: 'ready', id: confirmed.id, version: confirmed.version, unchanged: true });
      await tick();
      for (const tab of [w.a, b]) {
        assert.deepEqual(changes_of(tab, 'l').map((c) => [c.data, c.members, c.not_live]), [[{ name: 'All' }, [], not_live]]);
      }

      // A connection that resumes after the recovery was told nothing of it.
      const next = w.hub.connect({ actor: 'user:cy' });
      tab_sub(next, 1, 'l', { version: { ver_base: 'r1-a', ver_g: 5 } });
      await tick();
      const [ready, ...after] = next.take().filter((m) => m.type !== 'welcome');
      assert.deepEqual([ready.type, ready.unchanged], ['ready', true]);
      assert.deepEqual(after.flatMap((m) => m.changes), not_live ? [{ kind: 'board', key: 'l', not_live }] : []);
    }
  });

  it('keeps what an unreadable answer carries beside not_live, for a doc not held and for one held', async () => {
    const beside = { not_live: { why: 'gone dark' }, viewers: ['user:cy'], flux: { name: { by: 'user:cy', value: 'N' } },
      lock: { why: 'closing' }, members: [{ kind: 'board', key: 'n' }] };
    for (const held of [false, true]) {
      const w = world();
      w.open();
      const a = w.hub.connect({ actor: 'user:ann' });
      tab_sub(a, 1, 'l');
      if (held) {
        w.feed(w.doc('l', { name: 'All' }, 4, { members: [] }));
        w.feed({ type: 'ready', id: 1, version: { ver_base: 'r1-a', ver_g: 4 } });
        await tick();
        w.link.handle.closed();
        w.take();
        w.open();
      }
      const id = w.take('sub')[0].id;
      w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 4, changes: [{ kind: 'board', key: 'l', ...beside }] });
      w.feed({ type: 'ready', id });
      await tick();
      const b = w.hub.connect({ actor: 'user:bo' });
      b.take();
      tab_sub(b, 1, 'l');
      await tick();
      assert.deepEqual(changes_of(b, 'l'), [{ kind: 'board', key: 'l', ...beside }], `held: ${held}`);
    }
  });

  it('relays not_live that answers a resume of a doc held from the same run', async () => {
    const w = await listed();
    w.link.handle.closed();
    w.open();
    const resume = w.take('sub')[0];
    w.a.take();
    w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 4, changes: [{ kind: 'board', key: 'l', not_live: { why: 'gone dark' } }] });
    w.feed({ type: 'ready', id: resume.id });
    await tick();
    assert.deepEqual(changes_of(w.a, 'l').map((c) => c.not_live), [{ why: 'gone dark' }]);
  });

  it('sends a tab that resumes an unreadable doc its not_live without unconfirmed data, before and after its ready', async () => {
    const at = (ver_g) => ({ ver_base: 'r1-a', ver_g });
    const not_live = { why: 'gone dark' };
    for (const when of ['before', 'after']) {
      const w = await listed();
      const b = w.hub.connect({ actor: 'user:bo' });
      tab_sub(b, 1, 'l', { version: at(4) });
      w.hub.close(w.a);
      w.link.handle.closed();
      w.open();
      const [resume] = w.take('sub');
      w.feed({ type: 'tx', owner: 'source:r1', ...at(9), changes: [{ kind: 'board', key: 'l', not_live }] });
      const again = w.hub.connect({ actor: 'user:ann' });
      if (when === 'before') tab_sub(again, 1, 'l', { version: at(4) });
      w.feed({ type: 'ready', id: resume.id });
      await tick();
      if (when === 'after') tab_sub(again, 1, 'l', { version: at(4) });
      await tick();
      const sent = again.take();
      assert.deepEqual(sent.flatMap((m) => m.changes ?? []).map((c) => [c.data, c.not_live]), [[undefined, not_live]], when);
      const ready = sent.find((m) => m.type === 'ready');
      assert.deepEqual([ready.version, ready.unchanged], [undefined, undefined], when);

      // The hub itself resumes at the version of the data.
      w.link.handle.closed();
      w.open();
      const [next] = w.take('sub');
      assert.deepEqual(next.version, at(4), when);
      w.feed(w.doc('l', { name: 'New' }, 9));
      w.feed({ type: 'ready', id: next.id, version: at(9) });
      await tick();
      assert.deepEqual(w.remote.docs.get('board/l').data, { name: 'New' }, when);
    }
  });

  it('sends not_live without unconfirmed data to a tab whose second sub waits for the ready behind a not_live', async () => {
    const at = (ver_g) => ({ ver_base: 'r1-a', ver_g });
    const w = await listed();
    w.link.handle.closed();
    w.open();
    const [resume] = w.take('sub');
    w.a.take();
    tab_sub(w.a, 2, 'l', { version: at(3) });
    w.feed({ type: 'tx', owner: 'source:r1', ...at(9), changes: [{ kind: 'board', key: 'l', not_live: { why: 'gone dark' } }] });
    w.feed({ type: 'ready', id: resume.id });
    await tick();
    const sent = w.a.take();
    assert.deepEqual(sent.flatMap((m) => m.changes ?? []).map((c) => [c.data, c.not_live]),
      [[undefined, { why: 'gone dark' }], [undefined, { why: 'gone dark' }]]);
    assert.equal(sent.find((m) => m.type === 'ready').version, undefined);
  });

  it('takes a change between a not_live and the ready, of a doc not held and on a resume', async () => {
    const w = await listed();
    const a = w.hub.connect({ actor: 'user:bo' });
    tab_sub(a, 1, 'b1');
    const [asked] = w.take('sub');
    const change = (key, ver_g, fields) => w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g,
      changes: [{ kind: 'board', key, ...fields }] });
    change('b1', 5, { not_live: { why: 'locked' } });
    change('b1', 6, { viewers: ['user:cy'] });
    w.feed({ type: 'ready', id: asked.id });
    await tick();
    assert.deepEqual(changes_of(a, 'b1').at(-1)?.viewers, ['user:cy']);
    w.link.handle.closed();
    w.open();
    const resume = w.take('sub').find((m) => m.key === 'l');
    w.a.take();
    change('l', 7, { not_live: { why: 'gone dark' } });
    change('l', 8, { viewers: ['user:cy'] });
    w.feed({ type: 'ready', id: resume.id });
    await tick();
    assert.deepEqual(changes_of(w.a, 'l').at(-1)?.not_live, { why: 'gone dark' });
    assert.deepEqual(w.remote.docs.get('board/l').fields.viewers, ['user:cy']);
  });

  it('says an unreadable doc is deriving only while the last change before the ready says so', async () => {
    for (const last of [true, false]) {
      const w = await listed();
      w.link.handle.closed();
      w.open();
      const [resume] = w.take('sub');
      w.a.take();
      const change = (ver_g, fields) => w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g,
        changes: [{ kind: 'board', key: 'l', ...fields }] });
      const not_live = { why: 'gone dark' };
      change(7, { not_live, deriving: true });
      change(8, { viewers: ['user:cy'], ...(last ? { deriving: true } : {}) });
      w.feed({ type: 'ready', id: resume.id });
      await tick();
      // A tab that held the doc is told its `not_live` alone; a later reader is sent all that is said of it.
      assert.deepEqual(changes_of(w.a, 'l').map((c) => c.not_live), [not_live]);
      const b = w.hub.connect({ actor: 'user:bo' });
      tab_sub(b, 1, 'l');
      await tick();
      assert.deepEqual(changes_of(b, 'l').map((c) => [c.not_live, c.deriving === true]), [[not_live, last]]);
    }
  });

  it('keeps a list waiting for its own member when another kept list stops asking for members', async () => {
    const w = await listed();
    tab_sub(w.a, 2, 'k');
    w.feed(w.doc('k', { name: 'Other' }, 4, { members: [] }));
    w.feed({ type: 'ready', id: w.take('sub')[0].id, version: { ver_base: 'r1-a', ver_g: 4 } });
    // Bo keeps `m` asked for, so only the switch of Ann's list ends her wait for it.
    const b = w.hub.connect({ actor: 'user:bo' });
    tab_sub(b, 1, 'l');
    await tick();
    w.a.take();
    w.add(5);
    w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 6, changes: [{ kind: 'board', key: 'k', members: [{ kind: 'board', key: 'n' }] }] });
    tab_sub(w.a, 3, 'l', { version: { ver_base: 'r1-a', ver_g: 4 }, push_members: false });
    await tick();
    // The switch is answered with its own list, and the other one still waits for `n`.
    assert.deepEqual(w.a.take().flatMap((m) => m.changes ?? []).map((c) => c.key), ['l']);
    const asked = w.take('sub');
    assert.deepEqual(asked.map((m) => m.key), ['m', 'n']);

    w.feed(w.doc('n', { name: 'N' }, 7));
    w.feed({ type: 'ready', id: asked[1].id, version: { ver_base: 'r1-a', ver_g: 7 } });
    await tick();
    const with_list = w.a.take().filter((m) => m.changes?.some((c) => c.key === 'k'));
    assert.deepEqual(with_list.map((m) => m.changes.some((c) => c.key === 'n')), [true]);
  });

  it('takes the doc whole that answers a resume behind a live not_live and a change of fields', async () => {
    const w = await listed();
    const change = (ver_g, fields) => w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g,
      changes: [{ kind: 'board', key: 'l', ...fields }] });
    // The tx at 7 is lost, so the patch at 8 is off its base. The source commits twice before it reads the resume.
    change(8, { patch: { x: 1 }, base: 7 });
    const [resume] = w.take('sub');
    const fields = { not_live: { why: 'gone dark' }, viewers: ['user:cy'] };
    change(9, { not_live: fields.not_live });
    change(10, { viewers: fields.viewers });
    w.feed(w.doc('l', { name: 'All', x: 1 }, 10, fields));
    w.feed({ type: 'ready', id: resume.id, version: { ver_base: 'r1-a', ver_g: 10 } });
    await tick();
    assert.deepEqual(w.remote.docs.get('board/l').data, { name: 'All', x: 1 });
    const tab = held_after(w.a, 'l', { ver_g: 4, data: { name: 'All' } });
    assert.deepEqual([tab.data, tab.not_live, tab.viewers], [{ name: 'All', x: 1 }, fields.not_live, fields.viewers]);
  });

  it('takes the doc whole at the version of a not_live that came first, when it held no data', async () => {
    const w = world();
    w.open();
    const a = w.hub.connect({ actor: 'user:ann' });
    tab_sub(a, 1, 'b1');
    const [asked] = w.take('sub');
    w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 5, changes: [{ kind: 'board', key: 'b1', not_live: { why: 'locked' } }] });
    w.feed(w.doc('b1', { n: 1 }, 5, { not_live: { why: 'locked' } }));
    w.feed({ type: 'ready', id: asked.id, version: { ver_base: 'r1-a', ver_g: 5 } });
    await tick();
    assert.deepEqual(changes_of(a, 'b1').at(-1)?.data, { n: 1 });
  });

  it('says gone of a doc its source could not read and removed while the connection was down', async () => {
    const w = world();
    w.open();
    const a = w.hub.connect({ actor: 'user:ann' });
    tab_sub(a, 1, 'b1');
    const [asked] = w.take('sub');
    w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 4, changes: [{ kind: 'board', key: 'b1', not_live: { why: 'locked' } }] });
    w.feed({ type: 'ready', id: asked.id });
    await tick();
    w.link.handle.closed();
    w.open();
    a.take();
    w.feed({ type: 'nosub', id: w.take('sub')[0].id, error: { class: 'not_found' } });
    await tick();
    assert.deepEqual(changes_of(a, 'b1').map((c) => c.gone), [true]);
  });

  it('answers a held list and its member at once when the connection closed on their resumes', async () => {
    const w = await listed();
    w.add(5);
    const [asked] = w.take('sub');
    w.feed(w.doc('m', { name: 'Main' }, 6));
    w.feed({ type: 'ready', id: asked.id, version: { ver_base: 'r1-a', ver_g: 6 } });
    await tick();
    w.link.handle.closed();
    w.open();
    w.link.handle.closed();
    const b = w.hub.connect({ actor: 'user:bob' });
    b.take();
    tab_sub(b, 1, 'l');
    const got = b.take();
    assert.deepEqual(got.filter((m) => m.type === 'tx').flatMap((m) => m.changes.map((c) => c.key)).sort(), ['l', 'm']);
    assert.equal(got.at(-1).type, 'ready');
  });

  for (const [how, reopened] of /** @type {const} */ ([['', false], [', and after the next closed before its resume was answered', true]])) {
    it(`answers from a doc brought before the connection closed on its first sub${how}`, async () => {
      const w = world();
      w.open();
      tab_sub(w.hub.connect({ actor: 'user:ann' }), 1, 'b1');
      w.feed(w.doc('b1', { name: 'Main' }, 4));
      w.link.handle.closed();
      if (reopened) {
        w.open();
        w.link.handle.closed();
      }
      const b = w.hub.connect({ actor: 'user:bob' });
      b.take();
      tab_sub(b, 1, 'b1');
      await tick();
      assert.deepEqual(b.take().filter((m) => m.type !== 'upstream'),
        [w.doc('b1', { name: 'Main' }, 4), { type: 'ready', id: 1, version: { ver_base: 'r1-a', ver_g: 4 } }]);
    });
  }

  it('counts the chunks of an unfinished line as the connection delivering', async () => {
    const w = world({ dead_ms: 200 });
    w.open();
    const line = encode({ type: 'alive', note: 'slow relay' });
    for (const char of line.slice(0, 16)) {
      w.link.handle.receive_bytes(new TextEncoder().encode(char));
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(w.link.ended, null);
    w.link.handle.receive_bytes(new TextEncoder().encode(line.slice(16)));
    assert.equal(w.link.ended, null);
    w.link.handle.closed();
  });

  it('keeps a list until its own resume is answered, when its member is answered first', async () => {
    const b = { ver_base: 'r1-b' };
    const w = await listed();
    w.add(5);
    w.link.handle.closed();
    w.open(b);
    const id = Object.fromEntries(w.take('sub').map((m) => [m.key, m.id]));
    w.feed({ ...w.doc('m', { name: 'M' }, 1), ...b });
    w.feed({ type: 'ready', id: id.m, version: { ...b, ver_g: 1 } });
    await tick();
    assert.deepEqual(changes_of(w.a, 'l'), []);
    w.feed({ ...w.doc('l', { name: 'New' }, 1, { members: [{ kind: 'board', key: 'm' }] }), ...b });
    w.feed({ type: 'ready', id: id.l, version: { ...b, ver_g: 1 } });
    await tick();
    assert.deepEqual(changes_of(w.a, 'l').map((c) => c.data), [{ name: 'New' }]);
  });

  it('delivers a kept list whose resume is answered unchanged', async () => {
    const w = await listed();
    w.add(5);
    w.link.handle.closed();
    w.open();
    const id = Object.fromEntries(w.take('sub').map((m) => [m.key, m.id]));
    w.feed(w.doc('m', { name: 'M' }, 5));
    w.feed({ type: 'ready', id: id.m, version: { ver_base: 'r1-a', ver_g: 5 } });
    w.feed({ type: 'ready', id: id.l, version: { ver_base: 'r1-a', ver_g: 5 }, unchanged: true });
    await tick();
    assert.deepEqual(changes_of(w.a, 'l').map((c) => c.members), [[{ kind: 'board', key: 'm' }]]);
  });

  it('sends no old data as the new run\'s when the resume of a kept list is refused', async () => {
    const b = { ver_base: 'r1-b' };
    const w = await listed();
    w.add(5);
    w.link.handle.closed();
    w.open(b);
    const id = Object.fromEntries(w.take('sub').map((m) => [m.key, m.id]));
    w.feed({ ...w.doc('m', { name: 'M' }, 1), ...b });
    w.feed({ type: 'ready', id: id.m, version: { ...b, ver_g: 1 } });
    w.feed({ type: 'nosub', id: id.l, error: { class: 'transient', why: 'busy' } });
    await tick();
    assert.deepEqual(changes_of(w.a, 'l'), []);
  });

  it('answers no tab from a doc whose resume was refused, until its source answers for it again', async () => {
    const busy = { class: 'transient', why: 'busy' };
    // The connection drops right after the refusal, or on the resume that follows it.
    for (const drops of [1, 2]) {
      const w = world();
      w.open();
      const a = w.hub.connect({ actor: 'user:ann' });
      for (const [i, key] of ['b1', 'b2'].entries()) {
        tab_sub(a, i + 1, key);
        w.feed(w.doc(key, { n: 1 }, 5));
        w.feed({ type: 'ready', id: w.take('sub')[0].id, version: { ver_base: 'r1-a', ver_g: 5 } });
      }
      await tick();
      w.link.handle.closed();
      w.open();
      const id = Object.fromEntries(w.take('sub').map((m) => [m.key, m.id]));
      w.feed({ type: 'nosub', id: id.b1, error: busy });
      w.feed(w.doc('b2', { n: 2 }, 8));
      w.feed({ type: 'ready', id: id.b2, version: { ver_base: 'r1-a', ver_g: 8 } });
      w.link.handle.closed();
      if (drops === 2) { w.open(); w.link.handle.closed(); }
      const b = w.hub.connect({ actor: 'user:bob' });
      tab_sub(b, 1, 'b1');
      await tick();
      assert.deepEqual(changes_of(b, 'b1'), [], `${drops} drops`);
      w.take();
      w.open();
      const again = w.take('sub').find((m) => m.key === 'b1');
      assert.deepEqual(again.version, { ver_base: 'r1-a', ver_g: 5 });
      w.feed(w.doc('b1', { n: 2 }, 7));
      w.feed({ type: 'ready', id: again.id, version: { ver_base: 'r1-a', ver_g: 7 } });
      await tick();
      assert.deepEqual(changes_of(b, 'b1').map((c) => c.data), [{ n: 2 }]);
    }
  });

  it('answers a tab again from a doc once refused, when a later resume is answered unchanged', async () => {
    const w = await listed();
    const reopen = () => { w.link.handle.closed(); w.open(); return w.take('sub')[0].id; };
    w.feed({ type: 'nosub', id: reopen(), error: { class: 'transient', why: 'busy' } });
    w.feed({ type: 'ready', id: reopen(), version: { ver_base: 'r1-a', ver_g: 4 }, unchanged: true });
    await tick();
    w.link.handle.closed();
    const b = w.hub.connect({ actor: 'user:bob' });
    tab_sub(b, 1, 'l');
    assert.deepEqual(changes_of(b, 'l').map((c) => c.data), [{ name: 'All' }]);
  });

  it('relays a kept list whose resume was refused once a later one is answered unchanged', async () => {
    const w = await listed();
    w.add(5);
    const reopen = () => { w.link.handle.closed(); w.open(); return Object.fromEntries(w.take('sub').map((m) => [m.key, m.id])); };
    const version = { ver_base: 'r1-a', ver_g: 5 };
    const first = reopen();
    w.feed({ type: 'nosub', id: first.l, error: { class: 'transient', why: 'busy' } });
    w.feed(w.doc('m', { name: 'M' }, 8));
    w.feed({ type: 'ready', id: first.m, version: { ver_base: 'r1-a', ver_g: 8 } });
    await tick();
    assert.deepEqual(changes_of(w.a, 'l'), []);
    const second = reopen();
    w.feed({ type: 'ready', id: second.m, version: { ver_base: 'r1-a', ver_g: 8 }, unchanged: true });
    w.feed({ type: 'ready', id: second.l, version, unchanged: true });
    await tick();
    assert.deepEqual(changes_of(w.a, 'l').map((c) => c.members), [[{ kind: 'board', key: 'm' }]]);
    // Nothing is withheld any more: the next confirmation sends nothing.
    w.feed({ type: 'ready', id: reopen().l, version, unchanged: true });
    await tick();
    assert.deepEqual(changes_of(w.a, 'l'), []);
  });

  it('withholds a kept list of the same run whose resume is refused, and relays the answer to the next', async () => {
    const w = await listed();
    w.add(5);
    const [member] = w.take('sub');
    // The tx at 7 is lost, so the patch at 8 is off its base.
    w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 8, changes: [{ kind: 'board', key: 'l', patch: { x: 1 }, base: 7 }] });
    const [resume] = w.take('sub');
    w.feed({ type: 'nosub', id: resume.id, error: { class: 'transient', why: 'busy' } });
    w.feed(w.doc('m', { name: 'M' }, 8));
    w.feed({ type: 'ready', id: member.id, version: { ver_base: 'r1-a', ver_g: 8 } });
    await tick();
    assert.deepEqual(changes_of(w.a, 'l'), [], 'the list of 5 is not sent as version 8');
    // The tab holds the list at 4, so it takes the one its source answers the next resume with, at 8.
    w.link.handle.closed();
    w.open();
    const list = w.take('sub').find((m) => m.key === 'l');
    w.feed(w.doc('l', { name: 'All', x: 1 }, 8, { members: [{ kind: 'board', key: 'm' }] }));
    w.feed({ type: 'ready', id: list.id, version: { ver_base: 'r1-a', ver_g: 8 } });
    await tick();
    assert.deepEqual(changes_of(w.a, 'l').map((c) => c.data), [{ name: 'All', x: 1 }]);
  });

  it('withholds a refused list whole, its not_live too, and relays it once a later resume is answered', async () => {
    for (const answer of ['unchanged', 'not_live']) {
      const w = await listed();
      w.add(5, { not_live: { why: 'slow disk' } });
      const reopen = () => { w.link.handle.closed(); w.open(); return Object.fromEntries(w.take('sub').map((m) => [m.key, m.id])); };
      const first = reopen();
      w.feed({ type: 'nosub', id: first.l, error: { class: 'transient', why: 'busy' } });
      w.feed(w.doc('m', { name: 'M' }, 8));
      w.feed({ type: 'ready', id: first.m, version: { ver_base: 'r1-a', ver_g: 8 } });
      await tick();
      const before = held_after(w.a, 'l', { ver_g: 4, members: [] });
      const second = reopen();
      if (answer === 'unchanged') w.feed({ type: 'ready', id: second.l, version: { ver_base: 'r1-a', ver_g: 5 }, unchanged: true });
      else {
        w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 9, changes: [{ kind: 'board', key: 'l', not_live: { why: 'locked' } }] });
        w.feed({ type: 'ready', id: second.l });
      }
      await tick();
      const tab = held_after(w.a, 'l', before);
      assert.deepEqual([tab.members, tab.not_live],
        [answer === 'unchanged' ? [{ kind: 'board', key: 'm' }] : [], { why: answer === 'unchanged' ? 'slow disk' : 'locked' }], answer);
    }
  });

  it('pushes a doc made while its tab\'s tx was kept, and then refused, once a later resume is answered', async () => {
    const at = (ver_g) => ({ ver_base: 'r1-a', ver_g });
    for (const answer of ['unchanged', 'not_live']) {
      const w = await listed();
      tab_sub(w.a, 2, 'b1');
      w.feed({ type: 'nosub', id: w.take('sub')[0].id, error: { class: 'not_found', why: 'no board b1' } });
      await tick();
      w.add(5);
      w.feed(w.doc('b1', { n: 1 }, 6, { pushed: true }));
      const reopen = () => { w.link.handle.closed(); w.open(); return Object.fromEntries(w.take('sub').map((m) => [m.key, m.id])); };
      const first = reopen();
      w.feed({ type: 'ready', id: first.l, version: at(5), unchanged: true });
      w.feed({ type: 'nosub', id: first.b1, error: { class: 'transient', why: 'busy' } });
      w.feed(w.doc('m', { name: 'M' }, 7));
      w.feed({ type: 'ready', id: first.m, version: at(7) });
      await tick();
      assert.deepEqual(changes_of(w.a, 'b1'), [], 'withheld while refused');
      const second = reopen();
      if (answer === 'unchanged') w.feed({ type: 'ready', id: second.b1, version: at(6), unchanged: true });
      else {
        w.feed({ type: 'tx', owner: 'source:r1', ...at(8), changes: [{ kind: 'board', key: 'b1', not_live: { why: 'locked' } }] });
        w.feed({ type: 'ready', id: second.b1 });
      }
      await tick();
      assert.deepEqual(changes_of(w.a, 'b1').map((c) => [c.data, c.not_live, c.pushed]),
        [[answer === 'unchanged' ? { n: 1 } : undefined, answer === 'unchanged' ? null : { why: 'locked' }, true]], answer);
    }
  });

  it('relays the not_live of a refused doc at its ready, not with a kept tx released before it', async () => {
    const w = await listed();
    tab_sub(w.a, 2, 'b1');
    w.feed(w.doc('b1', { n: 1 }, 4));
    w.feed({ type: 'ready', id: w.take('sub')[0].id, version: { ver_base: 'r1-a', ver_g: 4 } });
    await tick();
    const version = { ver_base: 'r1-a', ver_g: 4 };
    const reopen = () => { w.link.handle.closed(); w.open(); return Object.fromEntries(w.take('sub').map((m) => [m.key, m.id])); };
    const first = reopen();
    w.feed({ type: 'nosub', id: first.b1, error: { class: 'transient', why: 'busy' } });
    w.feed({ type: 'ready', id: first.l, version, unchanged: true });
    await tick();
    const second = reopen();
    w.feed({ type: 'ready', id: second.l, version, unchanged: true });
    w.add(5);
    const [member] = w.take('sub');
    w.a.take();
    w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 6, changes: [{ kind: 'board', key: 'b1', not_live: { why: 'locked' } }] });
    w.feed(w.doc('m', { name: 'M' }, 6));
    w.feed({ type: 'ready', id: member.id, version: { ver_base: 'r1-a', ver_g: 6 } });
    await tick();
    assert.deepEqual(changes_of(w.a, 'b1'), [], 'the resume of b1 is not answered yet');
    w.feed({ type: 'ready', id: second.b1 });
    await tick();
    assert.deepEqual(changes_of(w.a, 'b1').map((c) => [c.not_live, c.data]), [[{ why: 'locked' }, undefined]]);
  });

  it('says a withheld list has no members when a kept tx cleared them, whatever answers the next resume', async () => {
    const at = (ver_g) => ({ ver_base: 'r1-a', ver_g });
    for (const answer of ['unchanged', 'whole']) {
      const w = await listed();
      tab_sub(w.a, 2, 'b1'); // a doc that is no list
      w.feed(w.doc('b1', { n: 1 }, 4));
      w.feed({ type: 'ready', id: w.take('sub')[0].id, version: at(4) });
      await tick();
      w.add(5);
      w.feed({ type: 'tx', owner: 'source:r1', ...at(6), changes: [
        { kind: 'board', key: 'l', members: null }, { kind: 'board', key: 'b1', patch: { n: 2 }, base: 4 }] });
      const reopen = () => { w.link.handle.closed(); w.open(); return Object.fromEntries(w.take('sub').map((m) => [m.key, m.id])); };
      const first = reopen();
      for (const key of ['l', 'b1']) w.feed({ type: 'nosub', id: first[key], error: { class: 'transient', why: 'busy' } });
      w.feed(w.doc('m', { name: 'M' }, 8));
      w.feed({ type: 'ready', id: first.m, version: at(8) });
      await tick();
      const sent = () => w.a.take().flatMap((m) => m.changes ?? []).filter((c) => c.key !== 'm');
      assert.deepEqual(sent().filter((c) => c.key === 'l'), []);
      const second = reopen();
      for (const key of ['l', 'b1']) {
        if (answer === 'whole') w.feed(w.doc(key, { n: 3 }, 9));
        w.feed({ type: 'ready', id: second[key], ...(answer === 'whole' ? { version: at(9) } : { version: at(6), unchanged: true }) });
      }
      await tick();
      const changes = sent();
      assert.deepEqual(changes.filter((c) => c.key === 'l').map((c) => c.members), [[]], answer);
      // A tab takes `members` for a collection only.
      assert.deepEqual(changes.filter((c) => c.key === 'b1').map((c) => 'members' in c), [false], answer);
    }
  });

  it('asks again at each hello for a doc its readers still want and its source refused', async () => {
    const busy = { class: 'transient', why: 'busy' };
    const not_found = { class: 'not_found', why: 'no board b9' };
    for (const first of ['not_found', 'not_live']) {
      const w = world();
      w.open();
      const a = w.hub.connect({ actor: 'user:ann' });
      const reopen = () => { w.link.handle.closed(); w.open(); return w.take('sub').map((m) => [m.key, m.version, m.id]); };
      tab_sub(a, 1, 'b9');
      const [asked] = w.take('sub');
      if (first === 'not_found') w.feed({ type: 'nosub', id: asked.id, error: not_found });
      else {
        w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 4, changes: [{ kind: 'board', key: 'b9', not_live: { why: 'locked' } }] });
        w.feed({ type: 'ready', id: asked.id });
      }
      await tick();
      w.feed({ type: 'nosub', id: reopen()[0][2], error: busy });
      await tick();
      a.take();
      const again = reopen();
      assert.deepEqual(again.map(([key, version]) => [key, version]), [['b9', undefined]], first);
      // The tab that was sent the doc as not live is told that it is gone.
      w.feed({ type: 'nosub', id: again[0][2], error: not_found, version: { ver_base: 'r1-a', ver_g: 5 } });
      await tick();
      assert.deepEqual(changes_of(a, 'b9').map((c) => c.gone), first === 'not_live' ? [true] : [], first);
      w.feed(w.doc('b9', { name: 'Late' }, 6, { pushed: true }));
      assert.deepEqual(changes_of(a, 'b9').map((c) => c.data), [{ name: 'Late' }], first);
    }
  });

  it('says gone when another tab asks, on the same connection, for a refused doc its source then has not', async () => {
    const w = world();
    w.open();
    const a = w.hub.connect({ actor: 'user:ann' });
    const other = w.hub.connect({ actor: 'user:cyd' });
    tab_sub(a, 1, 'b9');
    const [asked] = w.take('sub');
    w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 4, changes: [{ kind: 'board', key: 'b9', not_live: { why: 'locked' } }] });
    w.feed({ type: 'ready', id: asked.id });
    await tick();
    w.link.handle.closed();
    w.open();
    w.feed({ type: 'nosub', id: w.take('sub')[0].id, error: { class: 'transient', why: 'busy' } });
    await tick();
    a.take();
    const b = w.hub.connect({ actor: 'user:bob' });
    tab_sub(b, 1, 'b9');
    const [again] = w.take('sub');
    w.feed({ type: 'nosub', id: again.id, error: { class: 'not_found', why: 'no board b9' }, version: { ver_base: 'r1-a', ver_g: 5 } });
    await tick();
    assert.deepEqual(changes_of(a, 'b9').map((c) => c.gone), [true]);
    assert.deepEqual(changes_of(other, 'b9'), []);
  });

  it('keeps wanting a member a list still owes when the tab\'s own sub of it is refused', async () => {
    const w = await listed();
    w.add(5);
    const [member] = w.take('sub');
    tab_sub(w.a, 2, 'm');
    w.feed({ type: 'nosub', id: member.id, error: { class: 'transient', why: 'busy' } });
    await tick();
    assert.deepEqual(w.hub.demand('board', 'm').map((h) => h.push_pending), [true]);
    w.link.handle.closed();
    w.open();
    assert.ok(w.take('sub').some((m) => m.key === 'm'));
  });

  it('stops wanting a member not sent yet once the tab unsubscribes the list that names it', async () => {
    const w = await listed();
    w.add(5);
    assert.deepEqual(w.take('sub').map((m) => m.key), ['m']);
    w.a.receive({ type: 'unsub', id: 2, kind: 'board', key: 'l' });
    w.hub.flush();
    assert.deepEqual(w.hub.demand('board', 'm'), []);
    assert.deepEqual(w.take('unsub').map((m) => m.key).sort(), ['l', 'm']);
  });

  it('stops wanting a member not sent yet once its list no longer names it or is gone', async () => {
    for (const change of [{ members: [] }, { data: { name: 'None' }, members: [] }, { gone: true }]) {
      // The member is answered not_found, or is still asked for, which keeps the tx of the list.
      for (const answered of [true, false]) {
        const w = await listed();
        w.add(5);
        const [member] = w.take('sub');
        const no_member = () => w.feed({ type: 'nosub', id: member.id, error: { class: 'not_found', why: 'no board m' } });
        if (answered) no_member();
        w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 6, changes: [{ kind: 'board', key: 'l', ...change }] });
        if (!answered) no_member();
        await tick();
        const which = JSON.stringify([change, answered]);
        assert.deepEqual(w.hub.demand('board', 'm'), [], which);
        assert.deepEqual(w.take('unsub').map((m) => m.key), ['m'], which);
      }
    }
  });

  it('stops wanting a member whose own sub is refused after the tab unsubscribed the list', async () => {
    const w = await listed();
    w.add(5);
    const [member] = w.take('sub');
    tab_sub(w.a, 2, 'm');
    w.a.receive({ type: 'unsub', id: 3, kind: 'board', key: 'l' });
    w.hub.flush();
    assert.deepEqual(w.hub.demand('board', 'm').map((h) => h.request), ['pending']);
    w.feed({ type: 'nosub', id: member.id, error: { class: 'transient', why: 'busy' } });
    await tick();
    assert.deepEqual(w.hub.demand('board', 'm'), []);
  });

  it('never says gone of a list its source could not read and is asked for again', async () => {
    const b = { ver_base: 'r1-b' };
    const w = await listed();
    w.add(5);
    w.link.handle.closed();
    w.open(b);
    const list = w.take('sub').find((m) => m.key === 'l');
    w.feed({ type: 'tx', owner: 'source:r1', ...b, ver_g: 1, changes: [{ kind: 'board', key: 'l', not_live: { why: 'locked' } }] });
    w.feed({ type: 'ready', id: list.id });
    w.link.handle.closed();
    w.open(b);
    const member = w.take('sub').find((m) => m.key === 'm');
    w.feed({ ...w.doc('m', { name: 'M' }, 2), ...b });
    w.feed({ type: 'ready', id: member.id, version: { ...b, ver_g: 2 } });
    await tick();
    assert.deepEqual(changes_of(w.a, 'l').filter((c) => c.gone), []);
  });

  it('tells the tabs the owner is back only after a resume queued before the connection is answered', async () => {
    const w = await listed();
    w.feed({ type: 'offline' });
    w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 7, changes: [{ kind: 'board', key: 'l', patch: { x: 1 }, base: 6 }] });
    w.link.handle.closed();
    w.open();
    const subs = w.take('sub');
    assert.deepEqual(subs.map((m) => m.version), [{ ver_base: 'r1-a', ver_g: 4 }]);
    const told = () => w.a.take().filter((m) => m.type === 'upstream').map((m) => m.down);
    assert.deepEqual(told(), [{ why: 'source unreachable' }]);
    w.feed(w.doc('l', { name: 'All', x: 1 }, 7));
    w.feed({ type: 'ready', id: subs[0].id, version: { ver_base: 'r1-a', ver_g: 7 } });
    assert.deepEqual(told(), [null]);
  });

  it('takes a ready that names the data of a doc removed before it', async () => {
    const w = world();
    w.open();
    const a = w.hub.connect({ actor: 'user:ann' });
    tab_sub(a, 1, 'b1');
    w.feed(w.doc('b1', { x: 1 }, 5));
    w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 6, changes: [{ kind: 'board', key: 'b1', gone: true }] });
    w.feed({ type: 'ready', id: 1, version: { ver_base: 'r1-a', ver_g: 5 } });
    await tick();
    assert.equal(w.link.ended, null);
    assert.equal(a.take().at(-1).error?.class, 'not_found');
  });

  // Ann and Bob flux the name of board b1, Bob the newer, and the source removes the doc.
  // Returns what the hub tells the source when Bob then takes his edit back.
  async function unflux_after_removal({ held, changes }) {
    const w = world();
    w.open();
    const a = w.hub.connect({ actor: 'user:ann' });
    const b = w.hub.connect({ actor: 'user:bob' });
    tab_sub(a, 1, 'b1');
    if (held) {
      w.feed(w.doc('b1', { x: 1 }, 5));
      w.feed({ type: 'ready', id: 1, version: { ver_base: 'r1-a', ver_g: 5 } });
    }
    a.receive({ type: 'flux', id: 2, kind: 'board', key: 'b1', field: 'name', value: 'old' });
    b.receive({ type: 'flux', id: 1, kind: 'board', key: 'b1', field: 'name', value: 'new' });
    w.hub.flush();
    const fluxes = w.take().filter((m) => m.type === 'flux');
    w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 6, changes });
    // A connection's `unflux` waits for the answer of its `flux`.
    for (const { id } of fluxes) w.feed({ type: 'result', id });
    await tick();
    const told = () => w.take().map((m) => [m.type, m.value]);
    assert.deepEqual(told(), [['unflux', undefined]], 'the mark accepted after the removal is taken back');
    b.receive({ type: 'unflux', id: 2, kind: 'board', key: 'b1', field: 'name' });
    w.hub.flush();
    return told();
  }

  it('publishes no mark of a removed doc when one tx removes it and makes it anew', async () => {
    const gone = { kind: 'board', key: 'b1', gone: true };
    const anew = { kind: 'board', key: 'b1', data: { x: 2 }, flux: null, viewers: null, lock: null, not_live: null };
    assert.deepEqual(await unflux_after_removal({ held: true, changes: [gone, anew] }), [['unflux', undefined]]);
  });

  it('publishes no mark of a removed doc it did not hold', async () => {
    assert.deepEqual(await unflux_after_removal({ held: false, changes: [{ kind: 'board', key: 'b1', gone: true }] }), [['unflux', undefined]]);
  });

  it('drops a doc that a tx of the subscription before brought when its sub is answered not_found', async () => {
    const w = world();
    w.open();
    const a = w.hub.connect({ actor: 'user:ann' });
    const b = w.hub.connect({ actor: 'user:bob' });
    const c = w.hub.connect({ actor: 'user:cy' });
    tab_sub(c, 1, 'l');
    w.feed(w.doc('l', { name: 'All' }, 4, { members: [] }));
    w.feed({ type: 'ready', id: 1, version: { ver_base: 'r1-a', ver_g: 4 } });
    tab_sub(a, 1, 'b1');
    w.feed(w.doc('b1', { name: 'First' }, 4));
    w.feed({ type: 'ready', id: 2, version: { ver_base: 'r1-a', ver_g: 4 } });
    await tick();
    w.take();
    a.receive({ type: 'unsub', id: 2, kind: 'board', key: 'b1' });
    w.hub.flush();
    tab_sub(b, 1, 'b1');
    const [unsub, again] = w.take();
    assert.deepEqual([unsub, again].map((m) => [m.type, m.key, m.version]), [['unsub', 'b1', undefined], ['sub', 'b1', undefined]]);
    b.take();
    c.take();
    // The tx at 5 crossed the unsub. The list at 6 names the doc, so its reader is pushed it.
    w.feed(w.doc('b1', { name: 'Main' }, 5));
    w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 6, changes: [{ kind: 'board', key: 'l', members: [{ kind: 'board', key: 'b1' }] }] });
    assert.deepEqual(changes_of(c, 'b1').map((ch) => ch.data), [{ name: 'Main' }]);
    w.feed({ type: 'ready', id: unsub.id });
    w.feed({ type: 'nosub', id: again.id, error: { class: 'not_found', why: 'no board b1' }, version: { ver_base: 'r1-a', ver_g: 7 } });
    await tick();
    assert.equal(w.link.ended, null);
    assert.equal(w.remote.docs.has('board/b1'), false);
    assert.deepEqual(b.take().map((m) => [m.type, m.error?.class]), [['nosub', 'not_found']]);
    assert.deepEqual(c.take().map((m) => [m.ver_g, m.changes]), [[7, [{ kind: 'board', key: 'b1', gone: true }]]]);
    // The request stands: the doc is pushed to both when its owner makes it.
    w.feed(w.doc('b1', { name: 'New' }, 8, { pushed: true }));
    for (const conn of [b, c]) assert.deepEqual(changes_of(conn, 'b1').map((ch) => ch.data), [{ name: 'New' }]);
  });

  it('changes no doc by a tx it refuses for a later change', async () => {
    const w = await listed();
    w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 5, changes: [
      { kind: 'board', key: 'l', patch: { x: 1 }, base: 4 }, { kind: 'board', key: 'm', data: {}, tentative: true }] });
    assert.equal(w.link.ended?.code, 'shape');
    w.open();
    assert.deepEqual(w.take('sub').map((m) => m.version), [{ ver_base: 'r1-a', ver_g: 4 }]);
    assert.deepEqual(w.remote.docs.get('board/l').data, { name: 'All' });
  });

  it('refuses a tx with a change that is no object, and changes no doc by it', async () => {
    for (const bad of [null, 1, 'x', []]) {
      const w = await listed();
      w.feed({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g: 5, changes: [{ kind: 'board', key: 'l', patch: { x: 1 }, base: 4 }, bad] });
      assert.equal(w.link.ended?.code, 'shape', JSON.stringify(bad));
      assert.deepEqual(w.remote.docs.get('board/l').data, { name: 'All' });
    }
  });

  it('takes the changes between a doc and the ready of its sub, a first one or a resume', async () => {
    const patch = (ver_g, base, fields) => ({ type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g, changes: [{ kind: 'board', key: 'l', patch: fields, base }] });
    const w = world();
    w.open();
    const a = w.hub.connect({ actor: 'user:ann' });
    tab_sub(a, 1, 'l');
    w.feed(w.doc('l', { x: 1 }, 5));
    w.feed(patch(6, 5, { x: 2 }));
    w.feed({ type: 'ready', id: w.take('sub')[0].id, version: { ver_base: 'r1-a', ver_g: 5 } });
    await tick();
    assert.deepEqual(changes_of(a, 'l').at(-1).data, { x: 2 });

    w.link.handle.closed();
    w.open();
    const resume = w.take('sub')[0];
    w.feed(w.doc('l', { x: 3 }, 8));
    w.feed(patch(9, 8, { x: 4 }));
    // The tx at 10 is lost: the doc is resumed behind the open request, whose answer ends nothing.
    w.feed(patch(11, 10, { z: 1 }));
    const again = w.take('sub');
    assert.deepEqual(again.map((m) => m.version), [{ ver_base: 'r1-a', ver_g: 9 }]);
    a.take();
    w.feed({ type: 'ready', id: resume.id, version: { ver_base: 'r1-a', ver_g: 8 } });
    assert.deepEqual(a.take(), [], 'the owner is not back before the last resume is answered');
    w.feed(w.doc('l', { x: 4, y: 1, z: 1 }, 11));
    w.feed({ type: 'ready', id: again[0].id, version: { ver_base: 'r1-a', ver_g: 11 } });
    assert.deepEqual(w.remote.docs.get('board/l').data, { x: 4, y: 1, z: 1 });
    assert.deepEqual(a.take().filter((m) => m.type === 'upstream').map((m) => m.down), [null]);
  });
});

describe('what the hub refuses and repeats on the source hop', () => {
  const at = (ver_g) => ({ ver_base: 'r1-a', ver_g });
  const shape = (e) => e instanceof Violation && e.code === 'shape';

  // Ann's tab holds board `b1`, as `{ n: 1 }` at version 5.
  async function holding() {
    const w = world();
    w.open();
    const a = w.hub.connect({ actor: 'user:ann' });
    tab_sub(a, 1, 'b1');
    w.feed(w.doc('b1', { n: 1 }, 5));
    w.feed({ type: 'ready', id: w.take('sub')[0].id, version: at(5) });
    await tick();
    a.take();
    return { ...w, a };
  }

  it('decodes a line below 16 MiB of UTF-8 and refuses one from there on', () => {
    const line = (note) => JSON.stringify({ type: 'alive', note });
    const room = LINE_MAX - line('').length;
    assert.equal(decode(line('a'.repeat(room - 1))).type, 'alive');
    assert.throws(() => decode(line('a'.repeat(room))), shape);
    // Two bytes a character: fewer characters than the limit, more bytes.
    assert.equal(decode(line('å'.repeat(Math.floor((room - 1) / 2)))).type, 'alive');
    assert.throws(() => decode(line('å'.repeat(Math.ceil(room / 2)))), shape);
  });

  it('sends a flux and an unflux again when the connection closes before their result', async () => {
    const w = await holding();
    for (const [id, type, extra] of [[2, 'flux', { value: 'x' }], [3, 'unflux', {}]]) {
      w.a.receive({ type, id, kind: 'board', key: 'b1', field: 'name', ...extra });
      w.hub.flush();
      assert.equal(w.take(type).length, 1);
      w.link.handle.closed();
      w.open();
      const [again] = w.take(type);
      assert.ok(again, `${type} is sent again`);
      assert.deepEqual(w.a.take().filter((m) => m.type === 'result'), []);
      w.feed({ type: 'result', id: again.id });
      await tick();
      assert.deepEqual(w.a.take().filter((m) => m.type === 'result'), [{ type: 'result', id }]);
    }
  });

  it('moves no tab past the data it holds when the view of a flux changes while the doc is resumed', async () => {
    const w = await holding();
    const b = w.hub.connect({ actor: 'user:ann' });
    tab_sub(b, 1, 'b1');
    tab_sub(b, 2, 'b2');
    w.feed(w.doc('b2', { n: 1 }, 5));
    w.feed({ type: 'ready', id: w.take('sub')[0].id, version: at(5) });
    const flux = (conn) => {
      conn.receive({ type: 'flux', id: 9, kind: 'board', key: 'b1', field: 'name', value: 'Ma' });
      w.hub.flush();
      return w.take('flux')[0].id;
    };
    const by_a = flux(w.a);
    const mark = { name: { by: 'user:ann', value: 'Ma' } };
    w.feed({ type: 'tx', owner: 'source:r1', ...at(6), changes: [{ kind: 'board', key: 'b1', flux: mark }] });
    w.feed({ type: 'result', id: by_a });
    await tick();
    w.link.handle.closed();
    w.open();
    const id = Object.fromEntries(w.take('sub').map((m) => [m.key, m.id]));
    w.feed(w.doc('b2', { n: 2 }, 8));
    w.feed({ type: 'ready', id: id.b2, version: at(8) });
    w.a.take();
    w.feed({ type: 'result', id: flux(b) });
    await tick();
    const shown = w.a.take().filter((m) => m.type === 'tx');
    assert.deepEqual(shown, [{ type: 'tx', owner: 'source:r1', ...at(6), changes: [{ kind: 'board', key: 'b1', flux: mark }] }]);
    w.feed(w.doc('b1', { n: 2 }, 8));
    w.feed({ type: 'ready', id: id.b1, version: at(8) });
    assert.deepEqual(held_after(w.a, 'b1', { data: { n: 1 }, ver_g: shown[0].ver_g }).data, { n: 2 });
  });

  it('stays with its own hub alone when another that runs is refused it', () => {
    const w = world();
    const other = new Hub({ ver_base: 'hub-2', build: 'h' });
    assert.throws(() => other.add(w.remote), /serves one hub/);
    assert.deepEqual(other.sources, []);
    assert.equal(w.remote.hubs.size, 1);
    assert.ok(w.remote.hubs.has(w.hub));
  });

  it('relays gone for a doc removed while the tx is kept', async () => {
    const w = await listed();
    tab_sub(w.a, 2, 'b1');
    w.feed(w.doc('b1', { n: 1 }, 4));
    w.feed({ type: 'ready', id: w.take('sub')[0].id, version: at(4) });
    await tick();
    w.a.take();
    w.add(5);
    const [member] = w.take('sub');
    w.feed({ type: 'tx', owner: 'source:r1', ...at(6), changes: [{ kind: 'board', key: 'b1', gone: true }] });
    assert.deepEqual(changes_of(w.a, 'b1'), [], 'kept with the list');
    w.feed(w.doc('m', { name: 'M' }, 6));
    w.feed({ type: 'ready', id: member.id, version: at(6) });
    await tick();
    assert.deepEqual(changes_of(w.a, 'b1'), [{ kind: 'board', key: 'b1', gone: true }]);
  });

  it('keeps an edit made after a removal when the removal reaches another tab later', async () => {
    const w = await listed();
    const b = w.hub.connect({ actor: 'user:bob' });
    tab_sub(w.a, 2, 'b1');
    w.feed(w.doc('b1', { n: 1 }, 4));
    w.feed({ type: 'ready', id: w.take('sub')[0].id, version: at(4) });
    await tick();
    w.a.take();
    w.add(5);
    const [member] = w.take('sub');
    w.feed({ type: 'tx', owner: 'source:r1', ...at(6), changes: [{ kind: 'board', key: 'b1', gone: true }] });
    b.receive({ type: 'flux', id: 1, kind: 'board', key: 'b1', field: 'name', value: 'x' });
    w.hub.flush();
    const [flux] = w.take('flux');
    assert.deepEqual(changes_of(w.a, 'b1'), [], 'kept with the list');
    w.feed(w.doc('m', { name: 'M' }, 6));
    w.feed({ type: 'ready', id: member.id, version: at(6) });
    await tick();
    assert.deepEqual(changes_of(w.a, 'b1'), [{ kind: 'board', key: 'b1', gone: true }]);
    // The source has made the doc again, and accepts the flux on it.
    const mark = { name: { by: 'user:bob', value: 'x' } };
    w.feed(w.doc('b1', { n: 2 }, 7, { flux: mark }));
    w.feed({ type: 'result', id: flux.id });
    await tick();
    assert.deepEqual(b.take().filter((m) => m.type === 'result'), [{ type: 'result', id: 1 }]);
    assert.deepEqual(w.take('unflux'), [], 'the edit stands at the source');
    assert.deepEqual(changes_of(w.a, 'b1').map((c) => c.flux), [mark]);
  });

  it('tells the tabs the owner is back when the last doc not resumed is released', async () => {
    const w = await holding();
    tab_sub(w.a, 2, 'b2');
    w.feed(w.doc('b2', { n: 2 }, 6));
    w.feed({ type: 'ready', id: w.take('sub')[0].id, version: at(6) });
    await tick();
    w.link.handle.closed();
    w.open();
    const id = Object.fromEntries(w.take('sub').map((m) => [m.key, m.id]));
    w.a.take();
    w.feed({ type: 'ready', id: id.b1, version: at(5), unchanged: true });
    assert.deepEqual(w.a.take(), []);
    w.a.receive({ type: 'unsub', id: 3, kind: 'board', key: 'b2' });
    w.hub.flush();
    assert.deepEqual(w.a.take().filter((m) => m.type === 'upstream'), [{ type: 'upstream', owner: 'source:r1', down: null }]);
    assert.deepEqual(w.take().map((m) => [m.type, m.key]), [['unsub', 'b2']]);
  });

  it('refuses a welcome out of place or out of shape, and a message before it', () => {
    const welcome = { type: 'welcome', ver_base: 'r1-a', build: 's', actor: 'hub', proto: 2, owner: 'source:r1' };
    const refused = (w, code, note) => {
      assert.equal(w.link.ended?.code, code, note);
      assert.equal(w.link.handle.open, false, note);
    };
    const second = world();
    second.open();
    second.feed(welcome);
    refused(second, 'welcome_not_first');
    for (const bad of [{ ver_base: undefined }, { owner: undefined }, { proto: undefined }, { proto: 0 }]) {
      const w = world();
      w.open(bad);
      refused(w, 'shape', JSON.stringify(Object.keys(bad)));
    }
    const other = world();
    other.open();
    other.link.handle.closed();
    other.open({ owner: 'source:r2' });
    refused(other, 'shape', 'another owner');
    const early = world();
    early.link.handle = early.remote.connect({ send: () => {}, close: (how) => { early.link.ended = how; } });
    early.feed({ type: 'alive' });
    refused(early, 'before_welcome');
  });

  it('refuses a source\'s own request out of shape, and serves nothing of it', async () => {
    const w = world({ actor: 'hub' });
    const request = { type: 'sub', id: 1, kind: 'board', key: 'b1' };
    for (const bad of [{ id: undefined }, { kind: undefined }, { key: undefined }, { actor: 'user:ann' }, { offset: 0 }, { push_members: false }]) {
      const note = Object.keys(bad)[0];
      w.link.ended = null;
      w.open();
      w.take();
      w.feed({ ...request, ...bad });
      await tick();
      assert.equal(w.link.ended?.code, 'shape', note);
      assert.equal(w.link.handle.open, false, note);
      assert.deepEqual(w.take(), [], note);
    }
  });

  it('refuses an answer of the wrong type, and asks again on the next connection', () => {
    const w = world();
    w.open();
    tab_sub(w.hub.connect({ actor: 'user:ann' }), 1, 'b1');
    w.feed({ type: 'result', id: w.take('sub')[0].id });
    assert.equal(w.link.ended?.code, 'wrong_answer');
    w.open();
    assert.deepEqual(w.take('sub').map((m) => m.key), ['b1']);
  });

  it('refuses an answer with the id null, and settles no action still to be sent by it', async () => {
    const w = await holding();
    w.feed({ type: 'offline' });
    w.a.receive({ type: 'method', id: 2, req: 'ann.set', kind: 'board', key: 'b1', name: 'set', params: {}, version: null });
    w.hub.flush();
    assert.deepEqual(w.take('method'), []);
    w.feed({ type: 'result', id: null });
    await tick();
    assert.equal(w.link.ended?.code, 'unknown_id');
    assert.deepEqual(w.a.take().filter((m) => m.type === 'result'), []);
    w.open();
    assert.deepEqual(w.take('method').map((m) => m.req), ['ann.set']);
  });

  it('takes a ready for a doc released before it came', async () => {
    // A tab's `unsub` waits for its open `sub`, so a first `sub` is released by the tab's close.
    const first = world();
    first.open();
    const a = first.hub.connect({ actor: 'user:ann' });
    tab_sub(a, 1, 'b1');
    const [sub] = first.take('sub');
    a.close();
    assert.deepEqual(first.take().map((m) => [m.type, m.key]), [['unsub', 'b1']]);
    first.feed(first.doc('b1', { n: 1 }, 5));
    first.feed({ type: 'ready', id: sub.id, version: at(5) });
    await tick();
    assert.equal(first.link.ended, null);

    const w = await holding();
    w.link.handle.closed();
    w.open();
    const [resume] = w.take('sub');
    assert.deepEqual(resume.version, at(5));
    w.a.receive({ type: 'unsub', id: 2, kind: 'board', key: 'b1' });
    w.hub.flush();
    w.feed({ type: 'ready', id: resume.id, version: at(5), unchanged: true });
    await tick();
    assert.equal(w.link.ended, null);
    assert.deepEqual(changes_of(w.a, 'b1'), []);
  });

  it('refuses a tx out of shape and relays nothing of it', async () => {
    for (const [note, bad] of [['owner', { owner: 'source:r2' }], ['ver_base', { ver_base: 'r1-b' }], ['ver_g', { ver_g: undefined }], ['changes', { changes: undefined }],
      ['append', { changes: [{ kind: 'board', key: 'b1', append: { text: 'x' } }] }]]) {
      const w = await holding();
      w.feed({ ...w.doc('b1', { n: 2 }, 6), ...bad });
      assert.equal(w.link.ended?.code, 'shape', note);
      assert.deepEqual(w.a.take().filter((m) => m.type === 'tx'), [], note);
    }
  });

  it('drops a doc, a patch or a gone at or below the version held', async () => {
    const w = await holding();
    const change = (ver_g, fields) => w.feed({ type: 'tx', owner: 'source:r1', ...at(ver_g), changes: [{ kind: 'board', key: 'b1', ...fields }] });
    w.feed(w.doc('b1', { n: 0 }, 4));
    w.feed(w.doc('b1', { n: 2 }, 5));
    change(5, { gone: true });
    change(5, { patch: { n: 3 }, base: 5 });
    assert.deepEqual(w.a.take(), []);
    assert.deepEqual(w.take(), []);
    const b = w.hub.connect({ actor: 'user:bob' });
    tab_sub(b, 1, 'b1');
    assert.deepEqual(changes_of(b, 'b1').map((c) => c.data), [{ n: 1 }]);
  });

  it('does not send an unanswered unsub again on the next connection', async () => {
    const w = await holding();
    w.a.receive({ type: 'unsub', id: 2, kind: 'board', key: 'b1' });
    w.hub.flush();
    assert.deepEqual(w.take().map((m) => m.type), ['unsub']);
    w.link.handle.closed();
    w.open();
    assert.deepEqual(w.take(), [{ type: 'hello', proto: 1, build: 'h' }]);
  });

  it('keeps one viewed to send again for each tab of an actor that views a doc', () => {
    const w = world();
    w.open();
    const tabs = [w.hub.connect({ actor: 'user:ann' }), w.hub.connect({ actor: 'user:ann' })];
    for (const tab of tabs) tab.receive({ type: 'viewed', kind: 'board', key: 'b1' });
    w.hub.flush();
    assert.equal(w.take('viewed').length, 2);
    const reopen = () => { w.link.handle.closed(); w.open(); return w.take('viewed').length; };
    assert.equal(reopen(), 2);
    tabs[0].receive({ type: 'leaving', kind: 'board', key: 'b1' });
    w.hub.flush();
    assert.equal(w.take('leaving').length, 1);
    assert.equal(reopen(), 1);
  });

  it('answers a flux behind the kept tx of its effect', async () => {
    const w = await listed();
    w.add(5);
    const [member] = w.take('sub');
    w.a.receive({ type: 'flux', id: 2, kind: 'board', key: 'l', field: 'name', value: 'x' });
    w.hub.flush();
    const [flux] = w.take('flux');
    w.feed({ type: 'tx', owner: 'source:r1', ...at(6), changes: [{ kind: 'board', key: 'l', flux: { name: { value: 'x', actor: 'user:ann' } } }] });
    w.feed({ type: 'result', id: flux.id });
    await tick();
    assert.deepEqual(w.a.take().filter((m) => m.type === 'tx' || m.type === 'result'), []);
    w.feed(w.doc('m', { name: 'M' }, 6));
    w.feed({ type: 'ready', id: member.id, version: at(6) });
    await tick();
    const sent = w.a.take().filter((m) => m.type === 'result' || m.changes?.some((c) => c.key === 'l'));
    assert.deepEqual(sent.map((m) => m.type), ['tx', 'result']);
  });

  it('sends a held doc whole with the data it has, and no data key without any', () => {
    const held = { kind: 'board', key: 'b1', members: undefined, fields: {} };
    assert.deepEqual(whole_change({ ...held, data: { n: 1 } }), { kind: 'board', key: 'b1', data: { n: 1 } });
    assert.deepEqual(whole_change({ ...held, data: undefined }), { kind: 'board', key: 'b1' });
  });

  it('relays a kept list still being derived as deriving', async () => {
    const w = await listed();
    w.add(5, { deriving: true });
    const [member] = w.take('sub');
    w.feed(w.doc('m', { name: 'M' }, 6));
    w.feed({ type: 'ready', id: member.id, version: at(6) });
    await tick();
    assert.deepEqual(changes_of(w.a, 'l').map((c) => c.deriving), [true]);
  });

  it('refuses a tab as internal, or with an empty why, for a nosub that gives no error or no reason', async () => {
    for (const [error, refusal] of [[undefined, { class: 'internal', why: '' }], [{ class: 'denied' }, { class: 'denied', why: '' }]]) {
      const w = world();
      w.open();
      const a = w.hub.connect({ actor: 'user:ann' });
      tab_sub(a, 1, 'b1');
      w.feed({ type: 'nosub', id: w.take('sub')[0].id, error });
      await tick();
      assert.deepEqual(a.take().filter((m) => m.type === 'nosub'), [{ type: 'nosub', id: 1, error: refusal }]);
      assert.equal(w.link.ended, null);
    }
  });

  it('refuses a tab as internal, with a string why, for a nosub whose class is unknown or whose why is no string', async (ctx) => {
    ctx.mock.method(console, 'error', () => {});
    for (const [error, why] of [[{ class: 'bogus', why: 'odd' }, 'odd'], [{ class: 'denied', why: 5 }, '5']]) {
      const w = world();
      w.open();
      const a = w.hub.connect({ actor: 'user:ann' });
      tab_sub(a, 1, 'b1');
      w.feed({ type: 'nosub', id: w.take('sub')[0].id, error });
      await tick();
      assert.deepEqual(a.take().filter((m) => m.type === 'nosub'), [{ type: 'nosub', id: 1, error: { class: 'internal', why } }]);
    }
  });

  it('refuses an action and a flux with an empty why for a result that gives no reason', async () => {
    for (const [type, extra] of [['method', { name: 'set', params: {} }], ['flux', { field: 'name', value: 'x' }]]) {
      const w = world();
      w.open();
      const a = w.hub.connect({ actor: 'user:ann' });
      a.receive({ type, id: 1, kind: 'board', key: 'b1', ...extra });
      w.hub.flush();
      w.feed({ type: 'result', id: w.take(type)[0].id, error: { class: 'denied' } });
      await tick();
      assert.deepEqual(a.take().filter((m) => m.type === 'result'), [{ type: 'result', id: 1, error: { class: 'denied', why: '' } }], type);
    }
  });

  it('resumes a doc it holds without data when a patch arrives for it', async () => {
    const w = world();
    w.open();
    const a = w.hub.connect({ actor: 'user:ann' });
    tab_sub(a, 1, 'b1');
    const [asked] = w.take('sub');
    w.feed({ type: 'tx', owner: 'source:r1', ...at(5), changes: [{ kind: 'board', key: 'b1', not_live: { why: 'locked' } }] });
    w.feed({ type: 'ready', id: asked.id });
    await tick();
    a.take();
    w.feed({ type: 'tx', owner: 'source:r1', ...at(6), changes: [{ kind: 'board', key: 'b1', patch: { n: 2 }, base: 5 }] });
    assert.deepEqual(w.take().map((m) => [m.type, m.key, m.version]), [['sub', 'b1', at(5)]]);
    assert.deepEqual(changes_of(a, 'b1'), []);
  });

  it('writes the unsub before a tab told the owner is back can subscribe the dropped doc', async () => {
    const w = await holding();
    tab_sub(w.a, 2, 'b2');
    w.feed(w.doc('b2', { n: 2 }, 6));
    w.feed({ type: 'ready', id: w.take('sub')[0].id, version: at(6) });
    await tick();
    const b = w.hub.connect({ actor: 'user:bob', send: (msg) => {
      if (msg.type === 'upstream' && msg.down === null) tab_sub(b, 2, 'b2');
    } });
    tab_sub(b, 1, 'b1');
    w.link.handle.closed();
    w.open();
    const id = Object.fromEntries(w.take('sub').map((m) => [m.key, m.id]));
    w.feed({ type: 'ready', id: id.b1, version: at(5), unchanged: true });
    w.a.close();
    assert.deepEqual(w.take().map((m) => [m.type, m.key]), [['unsub', 'b2'], ['sub', 'b2']]);
  });

  it('answers a reading source\'s open sub with its doc after offline', async () => {
    const gate = Promise.withResolvers();
    const jobs = new Source({ owner: 'depot', ver_base: 'nx-a', ver_g: 7, kinds: ['job'],
      docs: [{ kind: 'job', key: 'j1', data: { n: 1 } }], load: () => gate.promise });
    const w = world({ actor: 'source:r1', others: [jobs] });
    w.open();
    w.take();
    w.feed({ type: 'sub', id: 1, kind: 'job', key: 'j1' });
    w.feed({ type: 'offline' });
    gate.resolve();
    await tick();
    assert.deepEqual(w.take().map((m) => m.type), ['tx', 'ready']);
  });

  it('keeps no ver_g of the run before when a resume brings a successor that started again', async () => {
    const w = await holding();
    w.link.handle.closed();
    let resumed = false;
    w.link.handle = w.remote.connect({ send: (line) => {
      const msg = decode(line);
      if (msg.type !== 'sub' || !msg.version) return;
      if (resumed) {
        w.link.handle.closed();
        w.open({ ver_base: 'r1-b' });
      }
      resumed = true;
    } });
    w.feed({ type: 'welcome', ver_base: 'r1-a', build: 's', actor: 'hub', proto: 2, owner: 'source:r1' });
    w.a.take();
    // The hello's resume is answered, so the off-base patch sends another.
    w.feed({ type: 'ready', id: w.hub.ids, version: at(5), unchanged: true });
    w.feed({ type: 'tx', owner: 'source:r1', ...at(8), changes: [{ kind: 'board', key: 'b1', patch: { n: 3 }, base: 7 }] });
    assert.equal(w.remote.sendable_version(), null);
    assert.deepEqual(w.a.take().filter((m) => m.type === 'tx'), []);
  });

  it('tells a down before a successor brought on by releasing its reads', async () => {
    const other = new RemoteSource({ kinds: ['tree'], build: 'h' });
    const w = world({ actor: 'source:r1', others: [other] });
    w.open();
    const a = w.hub.connect({ actor: 'user:ann' });
    tab_sub(a, 1, 'b1');
    w.feed(w.doc('b1', { n: 1 }, 5));
    w.feed({ type: 'ready', id: w.take('sub')[0].id, version: at(5) });
    await tick();
    const link = other.connect({ send: (line) => { if (decode(line).type === 'unsub') w.open(); } });
    link.receive(encode({ type: 'welcome', ver_base: 't-a', build: 's', actor: 'hub', proto: 1, owner: 'source:t' }));
    w.feed({ type: 'sub', id: 1, kind: 'tree', key: 't1' });
    w.take();
    a.take();
    w.link.handle.closed();
    w.feed({ type: 'ready', id: w.take('sub')[0].id, version: at(5), unchanged: true });
    assert.deepEqual(a.take().map((m) => m.down), [{ why: 'source unreachable' }, null]);
    assert.equal(w.link.ended, null);
  });

  it('tells every tab both changes when a write of the first brings the owner back', async () => {
    const w = await holding();
    const first = w.hub.connect({ actor: 'user:bob', send: (msg) => {
      if (msg.type !== 'upstream' || !msg.down) return;
      w.open();
      w.feed({ type: 'ready', id: w.take('sub')[0].id, version: at(5), unchanged: true });
    } });
    tab_sub(first, 1, 'b1');
    const last = w.hub.connect({ actor: 'user:cy' });
    tab_sub(last, 1, 'b1');
    last.take();
    w.link.handle.closed();
    assert.deepEqual(last.take().map((m) => m.down), [{ why: 'source unreachable' }, null]);
  });

  it('takes deriving from a doc it drops at the version held', async () => {
    const w = await holding();
    w.feed(w.doc('b1', { n: 1 }, 5, { deriving: true }));
    assert.deepEqual(w.a.take(), []);
    const b = w.hub.connect({ actor: 'user:bob' });
    tab_sub(b, 1, 'b1');
    assert.deepEqual(changes_of(b, 'b1').map((c) => c.deriving), [true]);
  });
});
