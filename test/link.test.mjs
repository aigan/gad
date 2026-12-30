// The link client (gad/link.mjs): every wire fixture a correct hub produces is
// replayed through the link over a scripted transport — the server steps are
// delivered to it, the client steps are what it sends, either by itself (a
// resume, a request sent again) or when the test asks through its API — and
// the fixture's `expect` is compared with the link's own state. Unit tests pin
// the contracts the fixtures do not reach.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, describe, it } from 'node:test';
import { compare, load_fixtures } from '../protocol/replay.mjs';
import { Doc, can_act } from '../gad/doc.mjs';
import { Store } from '../gad/store.mjs';
import { Collection } from '../gad/collection.mjs';
import { world } from '../gad/engine.mjs';
import { Link, RETRIES, backoff, on_wake, websocket_transport } from '../gad/link.mjs';
import { track, settled } from '../gad/track.mjs';
import { stand_in } from './support/host.mjs';
import { scripted, until } from './support/link.mjs';

const canon = (v) => JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));

function kind(name, Base = Doc) {
  const K = class extends Base {};
  Object.defineProperty(K, 'kind', { value: name });
  return K;
}

// Every kind a fixture names; a kind whose change carries members is a collection.
function kinds_of(fixture) {
  const names = new Set();
  const collections = new Set();
  for (const c of fixture.start?.cache ?? []) names.add(c.kind);
  for (const step of fixture.steps) {
    const msg = step.msg ?? {};
    if (msg.kind) names.add(msg.kind);
    for (const ch of msg.changes ?? []) {
      names.add(ch.kind);
      if ('members' in ch) collections.add(ch.kind);
      for (const m of ch.members ?? []) names.add(m.kind);
    }
  }
  return [...names].map((n) => kind(n, collections.has(n) ? Collection : Doc));
}

/** Replays a fixture through a Link; returns its outcome in the replayer's shape. */
async function drive(fixture) {
  const { transport, conns } = scripted();
  const store = new Store().register(...kinds_of(fixture));
  const link = new Link({ store, transport, build: fixture.start?.build ?? null, tab: 't1', retry_ms: 0, push_grace_ms: 1e9 });
  if (fixture.start?.cache) link.restore(fixture.start.cache);
  const used = new Map(); // connection → indices of its sent messages matched to a step
  const asked = new Set();
  let opened = 0;
  const find = (conn, msg) => {
    const taken = used.get(conn) ?? used.set(conn, new Set()).get(conn);
    const i = conn.sent.findIndex((m, j) => !taken.has(j) && canon(m) === canon(msg));
    if (i >= 0) taken.add(i);
    return i >= 0;
  };
  const ask = (msg) => {
    const doc = store.peek(msg.kind, msg.key);
    if (msg.id !== undefined) asked.add(msg.id);
    if (msg.type === 'sub') link.sub(doc, { push_members: msg.push_members });
    else if (msg.type === 'unsub') link.unsub(doc);
    else if (msg.type === 'method') link.method(doc, msg.name, msg.params, { version: msg.version }).catch(() => {});
    else if (msg.type === 'flux') link.flux(doc, { field: msg.field, value: msg.value }).catch(() => {});
    else if (msg.type === 'unflux') link.unflux(doc, msg.field).catch(() => {});
    else if (msg.type === 'viewed') link.viewed(doc);
    else if (msg.type === 'leaving') link.leaving(doc);
  };
  for (const [i, step] of fixture.steps.entries()) {
    if (step.event === 'connect') {
      if (opened === 0) link.start();
      else await until(() => conns.length > opened, `the link's connection ${opened + 1} (step ${i})`);
      opened++;
      continue;
    }
    const conn = conns[(step.conn ?? opened) - 1];
    if (step.event === 'close') conn.close({ code: 1006 });
    else if (step.from === 'server') conn.deliver(step.msg);
    else {
      if (step.msg.id !== undefined) asked.add(step.msg.id);
      if (!find(conn, step.msg)) {
        ask(step.msg);
        assert.ok(find(conn, step.msg), `step ${i}: the link sent ${canon(conn.sent.at(-1))}, the fixture ${canon(step.msg)}`);
      }
    }
  }
  const docs = {};
  for (const [id, m] of link.meta) docs[id] = link.model(m.doc);
  // A listed member nothing was sent of is a row without data, as in the replayer's model.
  for (const { doc } of [...link.meta.values()]) {
    for (const r of doc.members ?? []) docs[`${r.kind}/${r.key}`] ??= link.model(store.peek(r.kind, r.key));
  }
  const outcome_link = link;
  queueMicrotask(() => outcome_link.stop());
  return {
    link, store, conns,
    outcome: {
      violation: null, actor: link.actor, reload: link.reload, docs,
      open: [...link.open.keys()].filter((id) => asked.has(id)).sort((a, b) => a - b),
      resync: link.resync, resend: [...link.resent].sort((a, b) => a - b),
    },
  };
}

describe('the link replays the wire fixtures', () => {
  for (const f of load_fixtures().filter((x) => !x.expect.violation)) {
    it(f.name, async () => {
      const { outcome } = await drive(f);
      assert.deepEqual(compare(f.expect, outcome), []);
    });
  }
});

// The conversations about append streams no fixture holds (wire rules 19 and 20), the same data both
// replayers replay: the link ends where they do.
describe('the link takes an append by its offset, as the replayers do', () => {
  const { cases } = JSON.parse(readFileSync(new URL('../protocol/cases/stream-cases.json', import.meta.url), 'utf8'));
  for (const c of cases.filter((x) => !x.expect.violation && x.link !== false)) {
    it(c.name, async () => {
      const { outcome } = await drive({ steps: c.steps });
      assert.deepEqual(compare(c.expect, outcome), []);
    });
  }
});

// The conversations about tentative docs (wire § A change), the same data both replayers replay.
describe('the link holds a tentative doc as the replayers do', () => {
  const { cases } = JSON.parse(readFileSync(new URL('../protocol/cases/tentative-cases.json', import.meta.url), 'utf8'));
  for (const c of cases) {
    it(c.name, async () => {
      const { outcome } = await drive({ steps: c.steps });
      assert.deepEqual(compare(c.expect, outcome), []);
    });
  }
});

// Every link a unit test made is stopped after it, so no timer outlives it.
const links = [];
afterEach(() => { for (const l of links.splice(0)) l.stop(); });

// A link over a scripted transport, welcomed, with board and boards kinds and the `kinds` given.
function setup({ kinds = [], ...options } = {}) {
  const { transport, conns } = scripted();
  const Board = kind('board');
  const Boards = kind('boards', Collection);
  const store = new Store().register(Board, Boards, ...kinds);
  const link = new Link({ store, transport, tab: 't', retry_ms: 0, ...options }).start();
  links.push(link);
  const conn = () => conns.at(-1);
  const welcome = (c = conn()) => c.deliver({ type: 'welcome', ver_base: 'H', build: 'b1', actor: 'ann' });
  welcome();
  const tx = (ver_g, changes, c = conn()) => c.deliver({ type: 'tx', owner: 'r1', ver_base: 'A', ver_g, changes });
  const board = (key) => store.peek('board', key);
  return { link, store, conns, conn, welcome, tx, board };
}

// Board `b` sent whole, as the answer to a resume is: with all four fields.
const whole = (data) => ({ kind: 'board', key: 'b', data, flux: null, viewers: null, lock: null, not_live: null });

// The conversations about a loss before the ready and an owner two hubs cannot reach, as both
// replayers replay them.
describe('the link keeps a loss and an unreachable owner as the replayers do', () => {
  for (const file of ['lost-tx-cases', 'upstream-cases']) {
    const { cases } = JSON.parse(readFileSync(new URL(`../protocol/cases/${file}.json`, import.meta.url), 'utf8'));
    for (const c of cases) {
      it(c.name, async () => {
        const { outcome } = await drive({ steps: c.steps });
        assert.deepEqual(compare(c.expect, outcome), []);
      });
    }
  }
});

describe('the link rejects an unknown error class', () => {
  it('keeps a nosub of one as internal, and the doc can still be read', (ctx) => {
    ctx.mock.method(console, 'error', () => {});
    const { link, conn, board } = setup();
    const b = board('b');
    link.sub(b);
    conn().deliver({ type: 'nosub', id: 1, error: { class: 'weird', why: 'x' } });
    assert.deepEqual(b.error, { class: 'internal', why: 'x' });
    assert.deepEqual([b.lock_reason, b.state, can_act(b)], ['', 'unavailable', 'it is not read yet']);
  });
});

describe('the link takes not_live from a doc sent whole at the version held', () => {
  for (const [name, not_live] of [['a reason', { why: 'slow disk' }], ['null', null]]) {
    it(`replaces the one said at that version with ${name}, and keeps data and version`, () => {
      const { link, board, tx } = setup();
      const b = board('b');
      link.sub(b);
      tx(5, [whole({ n: 1 })]);
      tx(5, [{ kind: 'board', key: 'b', not_live: { why: 'gone dark' } }]);
      assert.deepEqual(b.not_live, { why: 'gone dark' });
      tx(5, [{ ...whole({ n: 2 }), not_live }]);
      assert.deepEqual([b.not_live, b.data.n, b.version.ver_g], [not_live, 1, 5]);
    });
  }
});

describe('the link reads not_live from an unchanged resume', () => {
  const dark = { why: 'gone dark' };
  const told = [{ kind: 'board', key: 'b', not_live: dark }];
  // Board `b` held at version 5 and told `not_live`, then resumed on a new connection.
  const resumed = async () => {
    const { link, conns, conn, welcome, tx, board } = setup();
    const b = board('b');
    link.sub(b);
    tx(5, [whole({ n: 1 })]);
    conn().deliver({ type: 'ready', id: conn().sent.at(-1).id, version: { ver_base: 'A', ver_g: 5 } });
    tx(5, told);
    conn().close({ code: 1006 });
    await until(() => conns.length === 2, 'the next connection');
    welcome();
    const { id, version } = conn().sent.find((m) => m.type === 'sub');
    const unchanged = () => conn().deliver({ type: 'ready', id, version, unchanged: true });
    return { b, tx, unchanged };
  };

  it('clears the previous reason even if an older outage notice arrives during the resume', async () => {
    const { b, tx, unchanged } = await resumed();
    tx(4, told);
    unchanged();
    assert.deepEqual([b.not_live, b.live, b.data.n], [null, true, 1]);
  });

  it('keeps one that arrived while the sub was open', async () => {
    const { b, tx, unchanged } = await resumed();
    tx(5, told);
    unchanged();
    assert.deepEqual(b.not_live, dark);
  });
});

describe('the link subscribes once per doc', () => {
  it('counts holds: one sub for two holds, unsub only when the last ends', () => {
    const { link, conn, board } = setup();
    const b = board('b');
    link.sub(b); link.sub(b);
    assert.deepEqual(conn().sent.map((m) => m.type), ['sub']);
    link.unsub(b);
    assert.equal(conn().sent.length, 1, 'one hold remains');
    link.unsub(b);
    assert.deepEqual(conn().sent.map((m) => m.type), ['sub', 'unsub']);
  });

  it('sends nothing before welcome, then resumes and sends what waited, in order', () => {
    const { transport, conns } = scripted();
    const store = new Store().register(kind('board'));
    const link = new Link({ store, transport }).start();
    links.push(link);
    const b = store.peek('board', 'b');
    link.sub(b);
    link.method(b, 'set', { n: 1 }, { version: null }).catch(() => {});
    assert.deepEqual(conns[0].sent, []);
    assert.equal(store.net.link, 'connecting');
    conns[0].deliver({ type: 'welcome', ver_base: 'H', build: 'x', actor: 'ann' });
    assert.deepEqual(conns[0].sent.map((m) => [m.type, m.id]), [['sub', 1], ['method', 2]]);
    assert.equal(store.net.link, 'up');
    assert.equal(store.agent, 'ann', 'the actor becomes the store\'s agent');
  });

  it('leaves an agent the host set, whatever actor a welcome names', async () => {
    const { transport, conns } = scripted();
    const store = new Store({ agent: 'me' });
    const link = new Link({ store, transport, retry_ms: 0 }).start();
    links.push(link);
    conns[0].deliver({ type: 'welcome', ver_base: 'H', build: 'x', actor: 'me' });
    assert.equal(store.agent, 'me');
    conns[0].close({ code: 1006 });
    await until(() => conns.length === 2, 'the next connection');
    conns[1].deliver({ type: 'welcome', ver_base: 'H', build: 'x', actor: 'bob' });
    assert.equal(store.agent, 'me');
  });

  it('marks a doc subscribed once its sub is on the wire, so it is loading, not initiating, until its data', async () => {
    const { link, conn, tx, board } = setup();
    const b = board('b');
    link.sub(b);
    assert.equal(b.subscribed, false, 'written after the caller, never in its read path');
    await Promise.resolve();
    assert.deepEqual([b.subscribed, b.state], [true, 'loading']);
    tx(1, [{ kind: 'board', key: 'b', data: { n: 1 } }]);
    conn().deliver({ type: 'ready', id: conn().sent[0].id, version: { owner: 'r1', ver_base: 'A', ver_g: 1 } });
    assert.deepEqual([b.subscribed, b.live, b.state], [true, true, 'normal']);
  });

  it('reads loading for a doc left to an open sub that names it', async () => {
    const { link, store, conn, board } = setup();
    const list = store.peek('boards', 'l');
    link.restore([{ kind: 'boards', key: 'l', owner: 'r1', version: { ver_base: 'A', ver_g: 1 }, data: {}, members: [{ kind: 'board', key: 'm' }] }]);
    link.sub(list);
    const m = board('m');
    link.sub(m);
    await Promise.resolve();
    assert.equal(conn().sent.length, 1, 'no sub of its own');
    assert.deepEqual([m.subscribed, m.state], [true, 'loading']);
  });

  it('releases a pushed doc nobody read after its grace, and keeps one a reader took', async () => {
    const { link, conn, tx, board } = setup({ push_grace_ms: 5 });
    link.sub(board('b'));
    tx(1, [{ kind: 'board', key: 'b', data: {} }, { kind: 'board', key: 'u1', data: {}, pushed: true }, { kind: 'board', key: 'u2', data: {}, pushed: true }]);
    link.sub(board('u2'));
    assert.deepEqual([board('u1').live, board('u1').cached], [true, false], 'a pushed doc is live while the hub feeds it');
    await new Promise((r) => setTimeout(r, 20));
    const sent = conn().sent.map((m) => [m.type, m.key]);
    assert.deepEqual(sent, [['sub', 'b'], ['unsub', 'u1']], 'no sub for the pushed doc read, unsub for the other');
    assert.deepEqual([board('u1').live, board('u1').cached, board('u1').state], [false, true, 'updating'],
      'released: its data is unconfirmed from then');
    assert.deepEqual([board('u2').live, board('u2').cached], [true, false]);
  });

  it('subscribes again a doc held while its unsub was in flight, once that unsub is answered', () => {
    const { link, conn, tx, board } = setup();
    const b = board('b');
    link.sub(b);
    tx(1, [{ kind: 'board', key: 'b', data: { n: 1 } }]);
    conn().deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 1 } });
    link.unsub(b);
    link.sub(b);
    assert.deepEqual(conn().sent.map((m) => m.type), ['sub', 'unsub'], 'still subscribed when it was held again, so no sub then');
    conn().deliver({ type: 'ready', id: 2 });
    assert.deepEqual(conn().sent.at(-1), { type: 'sub', id: 3, kind: 'board', key: 'b', version: { ver_base: 'A', ver_g: 1 } });
    link.unsub(b);
    conn().deliver({ type: 'ready', id: 3, version: { ver_base: 'A', ver_g: 1 }, unchanged: true });
    conn().deliver({ type: 'ready', id: 4 });
    assert.equal(conn().sent.length, 4, 'an unsub of a doc nobody holds is the end of it');
  });

  it('leaves a released doc unconfirmed when a change of it lands before its unsub is answered', async () => {
    const { link, conn, tx, board } = setup({ push_grace_ms: 5 });
    link.sub(board('b'));
    tx(1, [{ kind: 'board', key: 'b', data: {} }, { kind: 'board', key: 'u', data: { n: 1 }, pushed: true }]);
    const u = board('u');
    await until(() => conn().sent.at(-1).type === 'unsub', 'the grace release');
    tx(2, [{ kind: 'board', key: 'u', patch: { n: 2 }, base: 1 }]); // the hub has not run the unsub yet
    conn().deliver({ type: 'ready', id: conn().sent.at(-1).id });
    assert.deepEqual([u.data, u.live, u.cached, u.state], [{ n: 2 }, false, true, 'updating'], 'the hub feeds it no longer, and it reads so');
  });

  it('forgets that a released doc was deriving, also when the mark lands before its unsub is answered, so an unchanged resume shows it as normal', async () => {
    const { link, conn, tx, board } = setup({ push_grace_ms: 5 });
    link.sub(board('b'));
    tx(1, [{ kind: 'board', key: 'b', data: {} }, { kind: 'board', key: 'u', data: { n: 1 }, pushed: true, deriving: true }]);
    const u = board('u');
    assert.equal(u.deriving, true);
    await until(() => conn().sent.at(-1).type === 'unsub', 'the grace release');
    assert.equal(u.deriving, false, 'released after its grace');
    tx(2, [{ kind: 'board', key: 'u', data: { n: 2 }, deriving: true }]);
    conn().deliver({ type: 'ready', id: conn().sent.at(-1).id });
    assert.deepEqual([u.data, u.deriving], [{ n: 2 }, false], 'released once more by the answer');
    link.sub(u);
    conn().deliver({ type: 'ready', id: conn().sent.at(-1).id, version: { ver_base: 'A', ver_g: 2 }, unchanged: true });
    assert.deepEqual([u.live, u.cached, u.state], [true, false, 'normal']);
  });

  it('keeps the version it holds through a change of fields alone while it resumes, so the answer at that version applies', () => {
    const { link, conn, tx, board } = setup();
    const b = board('b');
    link.sub(b);
    tx(7, [{ kind: 'board', key: 'b', data: { n: 0 } }]);
    conn().deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 7 } });
    tx(9, [{ kind: 'board', key: 'b', patch: { m: 2 }, base: 8 }]); // tx 8 was lost: the link resumes from 7
    const resume = conn().sent.at(-1);
    assert.deepEqual([resume.type, resume.version], ['sub', { ver_base: 'A', ver_g: 7 }]);
    tx(10, [{ kind: 'board', key: 'b', viewers: ['user:bo'] }]); // sent before the hub read the resume
    assert.deepEqual([b.data, b.version.ver_g, link.resync], [{ n: 0 }, 7, ['board/b']], 'nothing builds on what it lost');
    tx(10, [{ kind: 'board', key: 'b', data: { n: 1 } }]); // the data alone is not the doc whole
    assert.deepEqual([b.data, b.version.ver_g, link.resync], [{ n: 0 }, 7, ['board/b']]);
    tx(10, [{ kind: 'board', key: 'b', data: { n: 1, m: 2 }, flux: null, viewers: ['user:bo'], lock: null, not_live: null }]);
    conn().deliver({ type: 'ready', id: resume.id, version: { ver_base: 'A', ver_g: 10 } });
    assert.deepEqual([b.data, b.version.ver_g, b.cached, link.resync], [{ n: 1, m: 2 }, 10, false, []]);
  });

  it('ends released a doc whose hold ended before its sub was answered', () => {
    const { link, conn, tx, board } = setup();
    const b = board('b');
    link.sub(b);
    link.unsub(b);
    assert.deepEqual(conn().sent.map((m) => m.type), ['sub', 'unsub']);
    tx(1, [{ kind: 'board', key: 'b', data: { n: 1 } }]);
    conn().deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 1 } });
    assert.deepEqual([b.live, b.subscribed], [true, true], 'subscribed until the hub runs the unsub');
    conn().deliver({ type: 'ready', id: 2 });
    assert.deepEqual([b.data, b.live, b.cached, b.subscribed], [{ n: 1 }, false, true, false],
      'its data stays, unconfirmed, as the store leaves a doc it releases');
  });
});

describe('changes of member demand before the page is subscribed', () => {
  it('sets collection-only delivery for a child that a parent sub still owes', () => {
    const { store, link, conn, tx } = setup();
    const parent = store.peek('boards', 'parent');
    const child = store.peek('boards', 'child');
    link.sub(parent);
    tx(1, [{ kind: 'boards', key: 'parent', data: {}, members: [{ kind: 'boards', key: 'child' }] }]);
    link.sub(child);
    assert.equal(conn().sent.length, 1);
    link.sub(child, { push_members: false });
    link.unsub(child);
    assert.deepEqual(conn().sent[1], { type: 'sub', id: 2, kind: 'boards', key: 'child', push_members: false });
  });

  for (const [cls, attempts] of [['denied', 1], ['transient', 1 + RETRIES]]) {
    it(`ends a ${cls} request at its retry limit even when reader demand changed`, () => {
      const { link, conn, store } = setup({ wait: on_wake });
      const page = store.peek('boards', 'page');
      link.sub(page);
      link.sub(page, { push_members: false });
      link.unsub(page);
      for (let id = 1; id <= attempts; id++) {
        conn().deliver({ type: 'nosub', id, error: { class: cls, why: 'unavailable' } });
        link.wake();
      }
      assert.equal(conn().sent.length, attempts);
      assert.equal(page.error.class, cls);
      if (attempts > 1) assert.equal(conn().sent.at(-1).push_members, false);
    });
  }

  it('keeps pushing members to a full hold after a members-less hold beside it ends', () => {
    const { link, store, conn, tx } = setup();
    const list = store.peek('boards', 'l');
    link.sub(list);
    tx(1, [{ kind: 'boards', key: 'l', data: {}, members: [] }]);
    conn().deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 1 } });
    link.sub(list, { push_members: false });
    link.unsub(list, { push_members: false });
    assert.equal(conn().sent.length, 1);
    link.unsub(list);
    assert.deepEqual(conn().sent.slice(1).map((m) => [m.type, m.key]), [['unsub', 'l']], 'the full hold was left');
  });
});

describe('a tx is one transaction', () => {
  it('shows a repeater either none or all of a tx\'s changes, membership and data together', () => {
    const { link, store, tx } = setup();
    const all = store.peek('boards', 'all');
    link.sub(all);
    tx(1, [{ kind: 'boards', key: 'all', data: {}, members: [{ kind: 'board', key: 'b1' }] },
      { kind: 'board', key: 'b1', data: { n: 1 }, pushed: true }]);
    const seen = [];
    const r = world.repeat(() => {
      const keys = (all.members ?? []).map((m) => m.key);
      seen.push(keys.map((k) => store.peek('board', k).data?.n ?? 'none').join());
    });
    tx(2, [{ kind: 'boards', key: 'all', members: [{ kind: 'board', key: 'b1' }, { kind: 'board', key: 'b2' }] },
      { kind: 'board', key: 'b2', data: { n: 2 }, pushed: true }, { kind: 'board', key: 'b1', patch: { n: 3 }, base: 1 }]);
    world.retractRepeater?.(r);
    assert.deepEqual(seen, ['1', '3,2'], 'no run saw b2 listed without its data, or b1 half changed');
  });

  it('leaves the changes after one that throws unapplied, shows those before it, and applies the next tx', () => {
    const { link, tx, board } = setup();
    const keys = ['before', 'bad', 'after'];
    for (const key of keys) link.sub(board(key));
    const seen = [];
    const r = world.repeat(() => seen.push(keys.map((key) => board(key).data?.n ?? 'none').join()));
    const sent = (n) => keys.map((key) => ({ kind: 'board', key, data: { n } }));
    const [before, bad, after] = sent(1);
    assert.throws(() => tx(1, [before, { ...bad, members: [] }, after]), /members apply only to a collection/);
    assert.deepEqual(seen, ['none,none,none', '1,none,none']);
    tx(2, sent(2));
    world.retractRepeater?.(r);
    assert.deepEqual(seen.slice(2), ['2,2,2']);
  });

  it('drops an older or equal change and resumes on a patch whose base it does not hold', () => {
    const { link, conn, tx, board } = setup();
    const b = board('b');
    link.sub(b);
    tx(4, [{ kind: 'board', key: 'b', data: { n: 4 } }]);
    conn().deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 4 } });
    tx(4, [{ kind: 'board', key: 'b', data: { n: 99 } }]);
    tx(3, [{ kind: 'board', key: 'b', data: { n: 3 } }]);
    assert.deepEqual(b.data, { n: 4 });
    tx(7, [{ kind: 'board', key: 'b', patch: { n: 7 }, base: 6 }]);
    assert.deepEqual(b.data, { n: 4 });
    assert.deepEqual(conn().sent.at(-1), { type: 'sub', id: 2, kind: 'board', key: 'b', version: { ver_base: 'A', ver_g: 4 } });
    assert.deepEqual(link.resync, ['board/b']);
  });

  it('resumes a doc that lost a tx between the answer to its sub and the ready', () => {
    const { link, conn, tx, board } = setup();
    const b = board('b');
    link.sub(b);
    tx(4, [{ kind: 'board', key: 'b', data: { n: 4 } }]);
    tx(6, [{ kind: 'board', key: 'b', patch: { n: 6 }, base: 5 }]); // tx 5 was lost
    conn().deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 4 } });
    assert.deepEqual(link.resync, ['board/b']);
    assert.deepEqual(conn().sent.at(-1), { type: 'sub', id: 2, kind: 'board', key: 'b', version: { ver_base: 'A', ver_g: 4 } });
    tx(6, [whole({ n: 6 })]);
    conn().deliver({ type: 'ready', id: 2, version: { ver_base: 'A', ver_g: 6 } });
    assert.deepEqual([b.data, link.resync, conn().sent.length], [{ n: 6 }, [], 2]);
  });

  it('resumes a pushed doc nobody reads that lost a tx within its grace, so a reader who takes it then sees it live', () => {
    const { link, conn, tx, board } = setup();
    const b = board('b');
    tx(1, [{ kind: 'board', key: 'b', data: { n: 1 }, pushed: true }]);
    tx(3, [{ kind: 'board', key: 'b', patch: { n: 3 }, base: 2 }]); // tx 2 was lost
    assert.deepEqual(conn().sent, [{ type: 'sub', id: 1, kind: 'board', key: 'b', version: { ver_base: 'A', ver_g: 1 } }]);
    tx(3, [whole({ n: 3 })]);
    conn().deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 3 } });
    link.sub(b);
    assert.deepEqual([b.data, b.live, b.cached, link.resync, conn().sent.length], [{ n: 3 }, true, false, [], 1]);
  });

  it('asks for nothing more when the answer to the open sub brings what was lost', () => {
    const { link, conn, tx, board } = setup();
    const b = board('b');
    link.sub(b);
    tx(6, [{ kind: 'board', key: 'b', patch: { n: 6 }, base: 5 }]);
    tx(6, [{ kind: 'board', key: 'b', data: { n: 6 } }]);
    conn().deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 6 } });
    assert.deepEqual([b.data, link.resync, conn().sent.length], [{ n: 6 }, [], 1]);
  });
});

describe('an owner the hub cannot reach', () => {
  // A board of r1 held on two connections, the first draining, each of whose hubs lost r1.
  function both_down() {
    const s = setup();
    const b = s.board('b');
    const v = { ver_base: 'A', ver_g: 1 };
    s.link.sub(b);
    s.tx(1, [{ kind: 'board', key: 'b', data: {} }]);
    s.conn().deliver({ type: 'ready', id: 1, version: v });
    s.conns[0].deliver({ type: 'offline' });
    s.welcome(s.conns[1]);
    s.conns[1].deliver({ type: 'ready', id: 2, version: v, unchanged: true });
    s.conns[1].deliver({ type: 'upstream', owner: 'r1', down: { why: 'x' } });
    s.conns[0].deliver({ type: 'upstream', owner: 'r1', down: { why: 'y' } });
    assert.deepEqual(b.unreachable, { why: 'y' }, 'the last one said');
    return { ...s, b };
  }

  it('stays unreachable by what one connection said when the other closes', () => {
    const { conns, b } = both_down();
    conns[0].close();
    assert.deepEqual(b.unreachable, { why: 'x' });
    conns[1].deliver({ type: 'upstream', owner: 'r1', down: null });
    assert.equal(b.unreachable, null);
  });

  it('stays unreachable by what one connection said when the other reaches the owner again', () => {
    const { conns, b } = both_down();
    conns[0].deliver({ type: 'upstream', owner: 'r1', down: null });
    assert.deepEqual(b.unreachable, { why: 'x' });
  });
});

describe('connections come and go', () => {
  it('on offline sends new work on a new connection while the old one answers', async () => {
    const { link, conns, conn, tx, board, welcome } = setup();
    const b = board('b');
    link.sub(b);
    tx(1, [{ kind: 'board', key: 'b', data: {} }]);
    conns[0].deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 1 } });
    const answer = link.method(b, 'set', { n: 1 }, { version: b.version });
    conns[0].deliver({ type: 'offline' });
    assert.equal(conns.length, 2, 'a new connection opened at once');
    const flux = link.flux(b, { field: 'name', value: 'x' });
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent.map((m) => [m.type, m.id]), [['flux', 3], ['sub', 4]]);
    conns[0].deliver({ type: 'result', id: 2, versions: [] });
    assert.deepEqual(await answer, { result: undefined, versions: [] });
    conns[1].deliver({ type: 'result', id: 3 });
    await flux;
    assert.equal(conns[0].sent.length, 2, 'nothing more on the old connection');
    assert.equal(conn(), conns[1]);
  });

  it('sends a standing flux again on a new connection, and not one it took back', async () => {
    const { link, conns, board, welcome } = setup();
    const b = board('b');
    link.flux(b, { field: 'name', value: 'x' }).catch(() => {});
    link.flux(b, { field: 'note', value: 'y' }).catch(() => {});
    conns[0].deliver({ type: 'result', id: 1 });
    conns[0].deliver({ type: 'result', id: 2 });
    link.unflux(b, 'note').catch(() => {});
    conns[0].deliver({ type: 'result', id: 3 });
    conns[0].close();
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent.map((m) => [m.type, m.field, m.value]), [['flux', 'name', 'x']]);
  });

  it('does not send again a refused flux that a later unflux of the field replaced', async () => {
    const { link, conns, board, welcome } = setup({ wait: on_wake });
    const b = board('b');
    const flux = link.flux(b, { field: 'name', value: 'x' });
    conns[0].deliver({ type: 'result', id: 1, error: { class: 'transient', why: 'offline' } });
    link.unflux(b, 'name').catch(() => {});
    link.wake();
    assert.deepEqual(conns[0].sent.map((m) => m.type), ['flux', 'unflux']);
    await flux;
    conns[0].close();
    link.wake();
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent.map((m) => m.type), ['unflux'], 'only the unanswered unflux');
  });

  it('keeps standing a flux a stopping hub refused unrun, and sends it again on each later connection', async () => {
    const { link, conns, board, welcome } = setup({ wait: on_wake });
    const flux = link.flux(board('b'), { field: 'name', value: 'x' });
    conns[0].deliver({ type: 'offline' });
    conns[0].deliver({ type: 'result', id: 1, error: { class: 'transient', why: 'offline' } });
    conns[0].close();
    welcome(conns[1]);
    link.wake();
    for (const { id } of [...conns[1].sent]) conns[1].deliver({ type: 'result', id });
    await flux;
    conns[1].close();
    link.wake();
    welcome(conns[2]);
    assert.deepEqual(conns[2].sent.map((m) => [m.type, m.field, m.value]), [['flux', 'name', 'x']]);
  });

  it('rejects a flux and a method that cannot be sent, and forgets them', async () => {
    const sockets = [];
    class Socket {
      sent = [];
      constructor() { sockets.push(this); }
      send(text) { this.sent.push(JSON.parse(text)); }
      close() {}
      deliver(msg) { this.onmessage({ data: JSON.stringify(msg) }); }
    }
    const store = new Store().register(kind('board'));
    const link = new Link({ store, transport: websocket_transport('ws://x', { WebSocket: Socket }), tab: 't', retry_ms: 0 }).start();
    links.push(link);
    const b = store.peek('board', 'b');
    const welcome = () => sockets.at(-1).deliver({ type: 'welcome', ver_base: 'H', build: 'b1', actor: 'ann' });
    const early = assert.rejects(link.flux(b, { field: 'name', value: 1n }), { class: 'internal' });
    link.sub(b);
    welcome();
    await early;
    await assert.rejects(link.method(b, 'set', { n: 1n }), { class: 'internal' });
    assert.deepEqual(sockets[0].sent.map((m) => m.type), ['sub']);
    sockets[0].onclose({ code: 1006 });
    await until(() => sockets.length === 2, 'the reconnect');
    welcome();
    assert.deepEqual(sockets[1].sent.map((m) => m.type), ['sub']);
  });

  it('keeps the standing flux when a later one cannot be sent', async () => {
    const { link, conns, board, welcome } = setup();
    const b = board('b');
    link.flux(b, { field: 'name', value: 'a' }).catch(() => {});
    conns[0].deliver({ type: 'result', id: 1 });
    for (const value of [1n, () => 1, Symbol('s'), undefined]) {
      await assert.rejects(link.flux(b, { field: 'name', value }), { class: 'internal' });
    }
    conns[0].close();
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent.map((m) => [m.type, m.field, m.value]), [['flux', 'name', 'a']]);
  });

  it('rejects a flux and an unflux with no field, and sends neither', async () => {
    const { link, conns, board } = setup();
    const b = board('b');
    await assert.rejects(link.flux(b, /** @type {any} */ ({ value: 'a' })), { name: 'TypeError', message: 'board#b: flux needs a field' });
    await assert.rejects(link.unflux(b, /** @type {any} */ (undefined)), { name: 'TypeError', message: 'board#b: unflux needs a field' });
    assert.deepEqual(conns[0].sent, []);
    conns[0].close();
    await until(() => conns.length === 2, 'the reconnect');
    conns[1].deliver({ type: 'welcome', ver_base: 'H', build: 'b1', actor: 'ann' });
    assert.deepEqual(conns[1].sent, [], 'no mark is left standing');
  });

  it('settles with its answer a method aborted after it was written', async () => {
    const { link, conns, board } = setup();
    const abort = new AbortController();
    const answer = link.method(board('b'), 'set', {}, { signal: abort.signal });
    assert.equal(conns[0].sent.length, 1);
    abort.abort();
    conns[0].deliver({ type: 'result', id: 1, result: 'done', versions: [] });
    assert.deepEqual(await answer, { result: 'done', versions: [] });
  });

  it('aborts a dry run already written, and does not send it again', async () => {
    const { link, conns, board, welcome } = setup();
    const abort = new AbortController();
    const answer = link.method(board('b'), 'set', { dry_run: true }, { signal: abort.signal });
    assert.equal(conns[0].sent.length, 1);
    abort.abort();
    await assert.rejects(answer, { class: 'transient', why: 'aborted' });
    conns[0].close();
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent, []);
  });

  it('rejects a method whose signal is already aborted, and does not send it', async () => {
    const { link, conns, board } = setup();
    const answer = link.method(board('b'), 'set', {}, { signal: AbortSignal.abort() });
    assert.deepEqual(conns[0].sent, []);
    await assert.rejects(answer, { class: 'transient', why: 'aborted' });
  });

  it('does not send a method aborted while it waited for a connection', async () => {
    const { link, conns, board, welcome } = setup();
    conns[0].close();
    const abort = new AbortController();
    const answer = link.method(board('b'), 'set', {}, { signal: abort.signal });
    abort.abort();
    await assert.rejects(answer, { class: 'transient', why: 'aborted' });
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent, []);
  });

  it('puts the standing flux back when a later one is refused, and sends that one again', async () => {
    const { link, conns, board, welcome } = setup();
    const b = board('b');
    link.flux(b, { field: 'name', value: 'a' }).catch(() => {});
    conns[0].deliver({ type: 'result', id: 1 });
    const refused = link.flux(b, { field: 'name', value: 'b' });
    conns[0].deliver({ type: 'result', id: 2, error: { class: 'denied', why: 'no' } });
    await assert.rejects(refused, { class: 'denied' });
    assert.equal(conns[0].sent.length, 2, 'the hub restores its own mark');
    conns[0].close();
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent.map((m) => [m.type, m.field, m.value]), [['flux', 'name', 'a']]);
  });

  it('puts the standing flux back when its unflux is refused', async () => {
    const { link, conns, board, welcome } = setup();
    const b = board('b');
    link.flux(b, { field: 'name', value: 'a' }).catch(() => {});
    conns[0].deliver({ type: 'result', id: 1 });
    const refused = link.unflux(b, 'name');
    conns[0].deliver({ type: 'result', id: 2, error: { class: 'denied', why: 'no' } });
    await assert.rejects(refused, { class: 'denied' });
    conns[0].close();
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent.map((m) => [m.type, m.field, m.value]), [['flux', 'name', 'a']]);
  });

  it('resends the restored flux on the new connection when an offline connection refuses unflux', async () => {
    const { link, conns, board, welcome } = setup();
    const b = board('b');
    link.flux(b, { field: 'name', value: 'a' }).catch(() => {});
    conns[0].deliver({ type: 'result', id: 1 });
    const refused = link.unflux(b, 'name');
    conns[0].deliver({ type: 'offline' });
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent, []);
    conns[0].deliver({ type: 'result', id: 2, error: { class: 'denied', why: 'no' } });
    await assert.rejects(refused, { class: 'denied' });
    assert.deepEqual(conns[1].sent.map((m) => [m.type, m.field, m.value]), [['flux', 'name', 'a']]);
  });

  it('does not restore the flux before an unflux that was replaced unsent', async () => {
    const { link, conns, board, welcome } = setup();
    const b = board('b');
    link.flux(b, { field: 'name', value: 'a' }).catch(() => {});
    conns[0].deliver({ type: 'result', id: 1 });
    conns[0].close();
    const withdrawn = link.unflux(b, 'name');
    const refused = link.flux(b, { field: 'name', value: 'b' });
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    await withdrawn;
    conns[1].deliver({ type: 'result', id: conns[1].sent[0].id, error: { class: 'denied', why: 'no' } });
    await assert.rejects(refused, { class: 'denied' });
    assert.deepEqual(conns[1].sent.map((m) => [m.type, m.value]), [['flux', 'b']]);
    conns[1].close();
    await until(() => conns.length === 3, 'the second reconnect');
    welcome(conns[2]);
    assert.deepEqual(conns[2].sent, []);
  });

  it('restores the original mark when the new flux is refused before the old unflux', async () => {
    const { link, conns, board, welcome } = setup();
    const b = board('b');
    link.flux(b, { field: 'name', value: 'x' }).catch(() => {});
    conns[0].deliver({ type: 'result', id: 1 });
    const withdrawal = link.unflux(b, 'name');
    conns[0].deliver({ type: 'offline' });
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent, []);
    const replacement = link.flux(b, { field: 'name', value: 'y' });
    const error = { class: 'denied', why: 'no' };
    conns[1].deliver({ type: 'result', id: 3, error });
    await assert.rejects(replacement, error);
    conns[0].deliver({ type: 'result', id: 2, error });
    await assert.rejects(withdrawal, error);
    assert.deepEqual(conns[1].sent.map((m) => [m.type, m.value]), [['flux', 'y'], ['flux', 'x']]);
  });

  it('keeps the later flux when the unflux it replaced is accepted', async () => {
    const { link, conns, board, welcome } = setup();
    const b = board('b');
    link.flux(b, { field: 'name', value: 'a' }).catch(() => {});
    conns[0].deliver({ type: 'result', id: 1 });
    link.unflux(b, 'name').catch(() => {});
    link.flux(b, { field: 'name', value: 'c' }).catch(() => {});
    conns[0].deliver({ type: 'result', id: 2 });
    conns[0].deliver({ type: 'result', id: 3 });
    conns[0].close();
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent.map((m) => [m.type, m.value]), [['flux', 'c']]);
  });

  it('leaves nothing standing when a flux is refused after its field\'s unflux was accepted', async () => {
    const { link, conns, board, welcome } = setup();
    const b = board('b');
    link.flux(b, { field: 'name', value: 'a' }).catch(() => {});
    conns[0].deliver({ type: 'result', id: 1 });
    link.unflux(b, 'name').catch(() => {});
    // The unflux stays on the first connection, so the refusal comes on another than it was written on.
    conns[0].deliver({ type: 'offline' });
    welcome(conns[1]);
    const refused = link.flux(b, { field: 'name', value: 'b' });
    conns[0].deliver({ type: 'result', id: 2 });
    conns[1].deliver({ type: 'result', id: 3, error: { class: 'denied', why: 'no' } });
    await assert.rejects(refused, { class: 'denied' });
    assert.deepEqual(conns[1].sent.map((m) => [m.type, m.value]), [['flux', 'b']]);
    conns[1].close();
    await until(() => conns.length === 3, 'the second reconnect');
    welcome(conns[2]);
    assert.deepEqual(conns[2].sent, []);
  });

  it('sends the earlier flux on the connection that refused the one that replaced it unsent', async () => {
    const { link, conns, board, welcome } = setup();
    const b = board('b');
    link.flux(b, { field: 'name', value: 'a' }).catch(() => {});
    conns[0].deliver({ type: 'result', id: 1 });
    conns[0].close();
    link.flux(b, { field: 'name', value: 'b' }).catch(() => {});
    link.flux(b, { field: 'name', value: 'c' }).catch(() => {});
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    conns[1].deliver({ type: 'result', id: conns[1].sent[0].id, error: { class: 'denied', why: 'no' } });
    assert.deepEqual(conns[1].sent.map((m) => m.value), ['c', 'a']);
  });

  // Flux `b` over an accepted `a` waits to be tried again after a stopping hub refused it unrun; the
  // successor got `b` at its welcome, refused it, and got `a` again.
  const refused_while_waiting = () => {
    const made = setup({ wait: () => null });
    const { link, conns, board, welcome } = made;
    const b = board('b');
    link.flux(b, { field: 'name', value: 'a' }).catch(() => {});
    conns[0].deliver({ type: 'result', id: 1 });
    const refused = link.flux(b, { field: 'name', value: 'b' });
    conns[0].deliver({ type: 'offline' });
    conns[0].deliver({ type: 'result', id: 2, error: { class: 'transient', why: 'offline' } });
    welcome(conns[1]);
    conns[1].deliver({ type: 'result', id: conns[1].sent[0].id, error: { class: 'transient', why: 'busy' } });
    conns[1].deliver({ type: 'result', id: conns[1].sent[1].id });
    return { ...made, refused };
  };

  it('rejects unsent a waiting flux that the next hub refused when it was sent again', async () => {
    const { link, conns, refused } = refused_while_waiting();
    link.wake();
    assert.deepEqual(conns[1].sent.map((m) => m.value), ['b', 'a']);
    await assert.rejects(refused, { class: 'transient', why: 'busy' });
  });

  it('sends the restored flux on a new connection while the refused one that replaced it still waits', async () => {
    const { link, conns, welcome, refused } = refused_while_waiting();
    link.stop();
    link.start();
    welcome(conns[2]);
    assert.deepEqual(conns[2].sent.map((m) => m.value), ['a']);
    await assert.rejects(refused, { class: 'transient', why: 'busy' });
  });

  it('gives a doc pushed again after a reconnect its whole grace', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { link, conns, board, welcome, tx } = setup({ push_grace_ms: 200 });
    link.sub(board('b'));
    const pushed = { kind: 'board', key: 'u', data: {}, pushed: true };
    tx(1, [{ kind: 'board', key: 'b', data: {} }, pushed]);
    conns[0].close();
    t.mock.timers.tick(120);
    welcome(conns[1]);
    tx(2, [pushed], conns[1]);
    t.mock.timers.tick(120);
    assert.equal(conns[1].sent.some((m) => m.type === 'unsub'), false);
    t.mock.timers.tick(80);
    assert.deepEqual(conns[1].sent.filter((m) => m.type === 'unsub').map((m) => m.key), ['u']);
  });

  it('resends every open request when a connection dies, an action under its own req', async () => {
    const { link, conns, board, welcome } = setup();
    const b = board('b');
    link.sub(b);
    const dry = link.method(b, 'plan', { dry_run: true }, { version: null });
    const set = link.method(b, 'set', { n: 1 }, { version: null });
    conns[0].deliver({ type: 'ack', id: 3 });
    conns[0].close();
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent.map((m) => [m.type, m.id, m.name, m.req]),
      [['sub', 4, undefined, undefined], ['method', 5, 'plan', 't.1'], ['method', 6, 'set', 't.2']]);
    conns[1].deliver({ type: 'ack', id: 5 });
    conns[1].deliver({ type: 'result', id: 5, result: 'would', versions: [] });
    conns[1].deliver({ type: 'ack', id: 6 });
    conns[1].deliver({ type: 'result', id: 6, result: 'did', versions: [] });
    assert.equal((await dry).result, 'would');
    assert.equal((await set).result, 'did', 'an acked action is still sent again: the ack says received, not run');
  });

  it('opens no second connection when started while running', () => {
    const { link, store, conns } = setup();
    link.start();
    assert.deepEqual([conns.length, conns[0].closed, store.net.link], [1, false, 'up']);
  });

  it('closes a connection whose method is not acked in time, and sends it again on the next', async () => {
    const { link, conns, board, welcome } = setup({ ack_min_ms: 20 });
    const set = link.method(board('b'), 'set', {}, { version: null });
    await until(() => conns[0].closed, 'the missing ack');
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent.map((m) => [m.type, m.req]), [['method', 't.1']]);
    conns[1].deliver({ type: 'ack', id: 2 });
    conns[1].deliver({ type: 'result', id: 2, versions: [] });
    assert.deepEqual(await set, { result: undefined, versions: [] });
  });

  it('waits twice as long for the ack on each connection after one closed for a missing ack, so a slow healthy link settles', async () => {
    const { link, conns, board, welcome } = setup({ ack_min_ms: 20 });
    const set = link.method(board('b'), 'set', {}, { version: null });
    await until(() => conns[0].closed, 'the missing ack');
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(conns[1].closed, false, 'an ack slower than the first wait still arrives in time on the next connection');
    conns[1].deliver({ type: 'ack', id: 2 });
    conns[1].deliver({ type: 'result', id: 2, versions: [] });
    assert.deepEqual(await set, { result: undefined, versions: [] });
  });

  it('waits ack_min_ms again for an ack once one arrived after a doubled wait', (t) => {
    t.mock.method(performance, 'now', () => 0);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { link, conns, board, welcome } = setup({ ack_min_ms: 20 });
    link.method(board('b'), 'set', {}).catch(() => {});
    t.mock.timers.tick(20);
    t.mock.timers.tick(1);
    welcome(conns[1]);
    conns[1].deliver({ type: 'ack', id: 2 });
    conns[1].deliver({ type: 'result', id: 2, versions: [] });
    link.method(board('b'), 'set', {}).catch(() => {});
    t.mock.timers.tick(20);
    assert.equal(conns[1].closed, true);
  });

  it('keeps a connection whose method is answered with no ack', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { link, conns, board } = setup({ ack_min_ms: 20 });
    const set = link.method(board('b'), 'set', {});
    conns[0].deliver({ type: 'result', id: 1, versions: [] });
    await set;
    t.mock.timers.tick(20);
    t.mock.timers.tick(1);
    assert.deepEqual([conns.length, conns[0].closed], [1, false]);
  });

  it('keeps a connection whose methods are acked, however long the result takes', async () => {
    const { link, conns, board } = setup({ ack_min_ms: 10 });
    link.method(board('b'), 'set', {}, { version: null }).catch(() => {});
    conns[0].deliver({ type: 'ack', id: 1 });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(conns[0].closed, false);
  });

  it('marks docs held only on a dead connection cached and not live, and confirms them on resume', async () => {
    const { link, store, conns, tx, board, welcome } = setup();
    const b = board('b');
    link.sub(b);
    tx(1, [{ kind: 'board', key: 'b', data: { n: 1 } }]);
    conns[0].deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 1 } });
    assert.deepEqual([b.live, b.cached], [true, false]);
    conns[0].close();
    assert.deepEqual([b.live, b.cached, b.stale, store.net.link], [false, true, true, 'down']);
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    assert.equal(b.cached, true, 'a reconnect alone confirms nothing');
    conns[1].deliver({ type: 'ready', id: 2, version: { ver_base: 'A', ver_g: 1 }, unchanged: true });
    assert.deepEqual([b.live, b.cached], [true, false]);
  });

  it('shows why held data is stale when its resume is refused, until a later resume confirms it', async () => {
    // @tt-exercises gad/doc.mjs:stale_reason
    const { link, conns, tx, board, welcome } = setup();
    const b = board('b');
    const version = { ver_base: 'A', ver_g: 1 };
    link.sub(b);
    tx(1, [{ kind: 'board', key: 'b', data: { n: 1 } }]);
    conns[0].deliver({ type: 'ready', id: 1, version });
    assert.equal(b.stale_reason, '');

    conns[0].close();
    assert.equal(b.stale_reason, 'not live');
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    const resume = conns[1].sent.find((msg) => msg.type === 'sub');
    assert.deepEqual(resume.version, version);
    conns[1].deliver({ type: 'nosub', id: resume.id, error: { class: 'internal', why: 'cannot read it: boom' } });

    assert.deepEqual(b.data, { n: 1 });
    assert.equal(b.live, false);
    assert.equal(b.stale, true);
    assert.equal(b.stale_reason, 'cannot read it: boom');

    conns[1].close();
    await until(() => conns.length === 3, 'the second reconnect');
    welcome(conns[2]);
    conns[2].deliver({ type: 'ready', id: conns[2].sent.find((msg) => msg.type === 'sub').id, version, unchanged: true });
    assert.deepEqual([b.error, b.stale_reason], [null, '']);
  });

  it('resumes a held member before its list, and confirms each by its own answer', async () => {
    const seen = [];
    const { link, store, conns, tx, board, welcome } = setup({ on_doc: (doc) => seen.push(doc.id) });
    const list = store.peek('boards', 'l');
    const m = board('m');
    const idle = board('idle');
    link.sub(list);
    const members = [{ kind: 'board', key: 'm' }, { kind: 'board', key: 'idle' }];
    tx(1, [{ kind: 'boards', key: 'l', data: {}, members },
      { kind: 'board', key: 'm', data: { n: 1 }, pushed: true }, { kind: 'board', key: 'idle', data: { n: 1 }, pushed: true }]);
    conns[0].deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 1 } });
    link.sub(m);
    assert.equal(conns[0].sent.length, 1, 'the hub pushed the member: the tab sends no sub of its own');
    assert.deepEqual([m.live, m.cached], [true, false]);
    conns[0].close();
    assert.deepEqual([list.cached, m.cached, m.live, idle.cached, idle.live], [true, true, false, true, false], 'each is unconfirmed by itself');
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    const v = { ver_base: 'A', ver_g: 1 };
    assert.deepEqual(conns[1].sent,
      [{ type: 'sub', id: 2, kind: 'board', key: 'm', version: v }, { type: 'sub', id: 3, kind: 'boards', key: 'l', version: v }],
      'the member first, though the list was held first; the member no reader holds is not resumed');
    seen.length = 0;
    conns[1].deliver({ type: 'ready', id: 3, version: v, unchanged: true });
    assert.deepEqual([list.cached, m.cached, m.live, idle.cached], [false, true, false, true], 'the list\'s unchanged answers for the list alone');
    assert.deepEqual(seen, ['boards#l']);
    conns[1].deliver({ type: 'ready', id: 2, version: v, unchanged: true });
    assert.deepEqual([m.cached, m.live, idle.cached, idle.live], [false, true, true, false]);
    assert.deepEqual(seen, ['boards#l', 'board#m']);
    assert.deepEqual(link.resync, []);
  });

  it('sends again the subs a dead connection left open members before their list, each as the request it was', async () => {
    const { link, store, conns, board, welcome } = setup();
    const v = { ver_base: 'A', ver_g: 1 };
    link.restore([
      { kind: 'boards', key: 'l', owner: 'r1', version: v, data: {}, members: [{ kind: 'board', key: 'm' }] },
      { kind: 'board', key: 'm', owner: 'r1', version: v, data: { n: 1 } },
    ]);
    link.sub(store.peek('boards', 'l'));
    link.method(board('m'), 'plan', { dry_run: true }, { version: null }).catch(() => {});
    link.sub(board('m'));
    assert.deepEqual(conns[0].sent.map((x) => [x.type, x.key]), [['sub', 'l'], ['method', 'm'], ['sub', 'm']]);
    conns[0].close();
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent.map((x) => [x.type, x.key, x.id]), [['sub', 'm', 4], ['sub', 'l', 5], ['method', 'm', 6]],
      'the member\'s sub before its list\'s, one sub a doc, and the rest after them in the order asked');
  });

  it('sends a sub that waited behind the unsub of its doc after that unsub: the doc ends subscribed for two requests', async () => {
    const { link, conns, tx, board, welcome } = setup();
    const b = board('b');
    const v = { ver_base: 'A', ver_g: 1 };
    link.sub(b);
    tx(1, [{ kind: 'board', key: 'b', data: { n: 1 } }]);
    conns[0].deliver({ type: 'ready', id: 1, version: v });
    link.unsub(b);
    conns[0].close(); // with the unsub open
    link.sub(b); // held again before the next welcome
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent.map((m) => [m.type, m.id]), [['unsub', 3], ['sub', 4]], 'in the order asked, not the sub first');
    conns[1].deliver({ type: 'ready', id: 3 });
    conns[1].deliver({ type: 'ready', id: 4, version: v, unchanged: true });
    assert.deepEqual([conns[1].sent.length, b.live, b.cached], [2, true, false], 'no third request to subscribe it again');
  });

  it('sends an unsub that waited ahead of the sub of its doc with that sub, before the list that names the doc', async () => {
    const { link, store, conns, tx, board, welcome } = setup();
    const list = store.peek('boards', 'l');
    const m = board('m');
    const v = { ver_base: 'A', ver_g: 1 };
    link.sub(list);
    link.sub(m);
    tx(1, [{ kind: 'boards', key: 'l', data: {}, members: [{ kind: 'board', key: 'm' }] }, { kind: 'board', key: 'm', data: { n: 1 } }]);
    conns[0].deliver({ type: 'ready', id: 1, version: v });
    conns[0].deliver({ type: 'ready', id: 2, version: v });
    link.unsub(m);
    conns[0].close(); // with the unsub open
    link.sub(m); // held again before the next welcome
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent.map((x) => [x.type, x.key, x.id]), [['unsub', 'm', 4], ['sub', 'm', 5], ['sub', 'l', 6]],
      'the member is subscribed before its list is resumed, and its unsub does not follow its sub');
  });

  it('ends unsent a sub nobody holds any more that waits behind the unsub of its doc: the doc ends released', async () => {
    const { link, conns, board, welcome } = setup();
    const b = board('b');
    link.sub(b); // open on connection 1
    conns[0].deliver({ type: 'offline' });
    await until(() => conns.length === 2, 'the next connection');
    link.unsub(b); // the hold ends while its sub is unanswered: the unsub waits for the welcome
    conns[0].close(); // with the sub open: no hold asks for it, so it is not sent again
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent.map((m) => [m.type, m.id]), [['unsub', 2]], 'the unsub alone');
    conns[1].deliver({ type: 'ready', id: 2 });
    assert.deepEqual([conns[1].sent.length, b.live, b.subscribed], [1, false, false], 'no hold, no subscription');
  });

  it('ends unsent a sub its dead connection left open when the hold ended and the unsub already went out', async () => {
    const { link, conns, board, welcome } = setup();
    const b = board('b');
    link.sub(b); // open on connection 1
    conns[0].deliver({ type: 'offline' });
    await until(() => conns.length === 2, 'the next connection');
    welcome(conns[1]);
    link.unsub(b); // the reader leaves: the unsub goes out at once on the welcomed connection
    assert.deepEqual(conns[1].sent.map((m) => [m.type, m.id]), [['unsub', 2]]);
    conns[1].deliver({ type: 'ready', id: 2 });
    conns[0].close(); // with the sub open: sent again it would follow its unsub, and the hub would subscribe the doc
    assert.deepEqual(conns[1].sent.map((m) => m.type), ['unsub'], 'the sub is not sent again');
    assert.deepEqual([b.live, b.subscribed], [false, false], 'the doc reads released');
    link.sub(b);
    assert.deepEqual(conns[1].sent.at(-1), { type: 'sub', id: 3, kind: 'board', key: 'b' }, 'a reader that comes back asks for itself');
  });

  it('ends unsent a sub a stopping hub refused when the hold ended before it was tried again', async () => {
    const { link, conns, board, welcome } = setup();
    const b = board('b');
    link.sub(b);
    conns[0].deliver({ type: 'offline' });
    await until(() => conns.length === 2, 'the next connection');
    conns[0].deliver({ type: 'nosub', id: 1, error: { class: 'transient', why: 'offline' } }); // not run: tried again on a timer
    welcome(conns[1]);
    link.unsub(b); // the reader leaves before the timer
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(conns[1].sent.map((m) => [m.type, m.id]), [['unsub', 2]], 'the refused sub is not tried again');
    conns[1].deliver({ type: 'ready', id: 2 });
    assert.deepEqual([b.live, b.subscribed], [false, false]);
  });

  it('sends again a sub held again before its connection died, behind the unsub already sent, and an action whoever reads its doc', async () => {
    const { link, conns, board, welcome } = setup();
    const b = board('b');
    link.sub(b); // id 1
    link.method(board('c'), 'set', { n: 1 }).catch(() => {}); // id 2, on a doc no reader holds
    conns[0].deliver({ type: 'offline' });
    await until(() => conns.length === 2, 'the next connection');
    welcome(conns[1]);
    link.unsub(b);
    link.sub(b); // held again: the sub still open is its request
    conns[0].close();
    assert.deepEqual(conns[1].sent.map((m) => [m.type, m.key, m.id, m.req]),
      [['unsub', 'b', 3, undefined], ['sub', 'b', 4, undefined], ['method', 'c', 5, 't.1']], 'the action keeps its req');
    conns[1].deliver({ type: 'ready', id: 3 });
    conns[1].deliver({ type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 1, changes: [{ kind: 'board', key: 'b', data: { n: 1 } }] });
    conns[1].deliver({ type: 'ready', id: 4, version: { ver_base: 'A', ver_g: 1 } });
    assert.deepEqual([b.live, b.cached, conns[1].sent.length], [true, false, 3], 'subscribed, with no further request');
  });

  it('marks as last read a doc filled before its sub was answered, and leaves one without data starting', async () => {
    const { link, conns, tx, board, welcome } = setup();
    const [sent, pushed, empty] = [board('sent'), board('pushed'), board('empty')];
    for (const b of [sent, pushed, empty]) link.sub(b);
    tx(1, [{ kind: 'board', key: 'sent', data: { n: 1 } }, { kind: 'board', key: 'pushed', data: { n: 2 }, pushed: true }]);
    await Promise.resolve();
    conns[0].close();
    for (const b of [sent, pushed]) assert.deepEqual([b.live, b.cached], [false, true], b.key);
    assert.deepEqual([empty.live, empty.cached, empty.subscribed], [false, false, true]);
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    const v = { ver_base: 'A', ver_g: 1 };
    assert.deepEqual(conns[1].sent.map((m) => [m.key, m.version]), [['sent', v], ['pushed', v], ['empty', undefined]]);
    conns[1].deliver({ type: 'ready', id: conns[1].sent[1].id, version: v, unchanged: true });
    assert.deepEqual([pushed.live, pushed.cached, link.resync], [true, false, ['board/sent']]);
  });

  it('resumes on the connection already welcomed a doc whose sub the draining one answered after that welcome', () => {
    const { link, conns, tx, board, welcome } = setup();
    const b = board('b');
    const v = { ver_base: 'A', ver_g: 1 };
    link.sub(b);
    conns[0].deliver({ type: 'offline' });
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent, [], 'its sub is open on the old connection, so the welcome resumes nothing');
    tx(1, [{ kind: 'board', key: 'b', data: { n: 1 } }], conns[0]);
    conns[0].deliver({ type: 'ready', id: 1, version: v });
    assert.deepEqual([b.live, link.resync], [true, []]);
    conns[0].close();
    assert.deepEqual(conns[1].sent, [{ type: 'sub', id: 2, kind: 'board', key: 'b', version: v }], 'the close leaves it owed, and it is resumed at once');
    assert.deepEqual([b.live, b.cached, link.resync], [false, true, ['board/b']]);
    conns[1].deliver({ type: 'ready', id: 2, version: v, unchanged: true });
    assert.deepEqual([b.live, b.cached, link.resync], [true, false, []]);
  });

  it('asks on the connection already welcomed for a missing doc only the closing one kept asked for', () => {
    const { link, conns, board, welcome } = setup();
    const missing = { class: 'not_found', why: 'no board b' };
    link.sub(board('b'));
    link.sub(board('left'));
    conns[0].deliver({ type: 'offline' });
    welcome(conns[1]);
    conns[0].deliver({ type: 'nosub', id: 1, error: missing });
    conns[0].deliver({ type: 'nosub', id: 2, error: missing });
    link.unsub(board('left'));
    assert.deepEqual(conns[1].sent, []);
    conns[0].close();
    assert.deepEqual(conns[1].sent, [{ type: 'sub', id: 3, kind: 'board', key: 'b' }], 'the held one, once');
    conns[1].deliver({ type: 'nosub', id: 3, error: missing });
    assert.equal(conns[1].sent.length, 1, 'the next hub keeps it');
  });

  it('sends what a closing connection leaves onto the one already welcomed in the welcome\'s order: each sub after those of the docs it names', () => {
    const { link, store, conns, board, welcome } = setup();
    const v = { ver_base: 'A', ver_g: 1 };
    link.restore([
      { kind: 'boards', key: 'l', owner: 'r1', version: v, data: {}, members: [{ kind: 'board', key: 'm' }, { kind: 'board', key: 'k' }] },
      { kind: 'board', key: 'm', owner: 'r1', version: v, data: { n: 1 } },
      { kind: 'board', key: 'k', owner: 'r1', version: v, data: { n: 1 } },
    ]);
    link.sub(store.peek('boards', 'l'));
    link.sub(board('k'));
    link.sub(board('m'));
    conns[0].deliver({ type: 'offline' });
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent, [], 'all three subs are open on the old connection');
    conns[0].deliver({ type: 'ready', id: 2, version: v, unchanged: true }); // k is subscribed there, and nowhere else
    conns[0].close();
    assert.deepEqual(conns[1].sent.map((x) => [x.type, x.key, x.id]), [['sub', 'k', 4], ['sub', 'm', 5], ['sub', 'l', 6]],
      'the resume the close leaves owed and the open sub of the other member, then the list asked for before both');
  });

  it('asks for the held docs an unchanged doc names and no connection subscribes: the referents of its relations, but of none declared push: false', () => {
    class Card extends Doc {
      static kind = 'card';
      static relations = { job: { kind: 'board' }, tags: { kind: 'board', many: true }, log: { kind: 'board', push: false } };
    }
    const { link, store, conn, board } = setup({ kinds: [Card] });
    const v = { ver_base: 'A', ver_g: 4 };
    link.restore([{ kind: 'card', key: 'c', owner: 'r1', version: v, data: { job: 'j', tags: ['t', 'u'], log: 'g' } }]);
    for (const key of ['j', 't', 'g']) link.sub(board(key));
    for (const id of [1, 2, 3]) conn().deliver({ type: 'nosub', id, error: { class: 'not_found', why: 'no such doc' } });
    link.sub(store.peek('card', 'c'));
    assert.equal(conn().sent.length, 4);
    conn().deliver({ type: 'ready', id: 4, version: v, unchanged: true });
    assert.deepEqual(conn().sent.slice(4).map((m) => [m.type, m.key]), [['sub', 'j'], ['sub', 't']],
      'each held referent once more; u has no hold, and the hub pushes nothing for log');
    conn().deliver({ type: 'nosub', id: 5, error: { class: 'not_found', why: 'no such doc' } });
    assert.equal(conn().sent.length, 6, 'a refusal asks for nothing again');
  });

  it('resumes every held doc and sends what waited when a many relation field of one holds no list', async () => {
    class Card extends Doc {
      static kind = 'card';
      static relations = { tags: { kind: 'board', many: true } };
    }
    const { link, store, conns, conn, welcome, tx, board } = setup({ kinds: [Card] });
    const v = { ver_base: 'A', ver_g: 1 };
    const c = store.peek('card', 'c');
    const b = board('b');
    link.sub(c); link.sub(b);
    tx(1, [{ kind: 'card', key: 'c', data: { tags: 7 } }, { kind: 'board', key: 'b', data: { n: 1 } }]);
    for (const id of [1, 2]) conn().deliver({ type: 'ready', id, version: v });
    conns[0].close();
    link.method(b, 'set', { n: 2 }).catch(() => {});
    await until(() => conns.length === 2, 'the reconnect');
    welcome();
    assert.deepEqual(conn().sent.map((m) => [m.type, m.key]), [['sub', 'c'], ['sub', 'b'], ['method', 'b']],
      'the field names nothing, so both docs are resumed and the action that waited follows');
    conn().deliver({ type: 'ready', id: 3, version: v, unchanged: true });
    assert.deepEqual([c.live, link.resync], [true, ['board/b']]);
  });

  it('confirms a restored member by a pushed tx at exactly the version held, never by its list\'s answer', () => {
    const seen = [];
    const { link, store, conn, tx } = setup({ on_doc: (doc) => seen.push(doc.id) });
    const v = { ver_base: 'A', ver_g: 4 };
    link.restore([
      { kind: 'board', key: 'm', owner: 'r1', version: v, data: { n: 1 } },
      { kind: 'boards', key: 'l', owner: 'r1', version: v, data: {}, members: [{ kind: 'board', key: 'm' }] },
    ]);
    const list = store.peek('boards', 'l');
    const m = store.peek('board', 'm');
    assert.deepEqual([list.cached, m.cached, list.members.length], [true, true, 1]);
    link.sub(list);
    assert.deepEqual(conn().sent.at(-1).version, v, 'the resume carries the restored version');
    conn().deliver({ type: 'ready', id: 1, version: v, unchanged: true });
    assert.deepEqual([list.cached, m.cached, m.live], [false, true, false], 'the member stays unconfirmed');
    tx(3, [{ kind: 'board', key: 'm', data: { n: 0 }, pushed: true }]);
    tx(4, [{ kind: 'board', key: 'm', data: { n: 1 } }]);
    assert.deepEqual([m.cached, m.data], [true, { n: 1 }], 'an older pushed doc, or an unmarked one at the version held, confirms nothing');
    seen.length = 0;
    tx(4, [{ kind: 'board', key: 'm', data: { n: 1 }, pushed: true }]);
    assert.deepEqual([m.cached, m.live, m.data, m.state], [false, true, { n: 1 }, 'normal']);
    assert.deepEqual(seen, ['board#m'], 'and the cache hears of it');
    link.sub(m);
    assert.equal(conn().sent.length, 1, 'pushed, so a reader that takes it sends no sub');
  });

  it('refuses an unchanged answer for another version than it holds, and asks again', () => {
    const { link, conn, tx, board } = setup();
    const b = board('b');
    link.sub(b);
    tx(1, [{ kind: 'board', key: 'b', data: { n: 1 } }]);
    conn().deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 1 } });
    tx(3, [{ kind: 'board', key: 'b', patch: { n: 3 }, base: 2 }]);
    conn().deliver({ type: 'ready', id: 2, version: { ver_base: 'A', ver_g: 9 }, unchanged: true });
    assert.equal(conn().sent.at(-1).id, 3, 'resumed again');
    assert.deepEqual(link.resync, ['board/b']);
  });

  it('asks again for a doc it holds no data of when a versioned ready answers the sub', () => {
    const { link, conn, board } = setup();
    const b = board('b');
    link.sub(b);
    conn().deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 1 } });
    assert.deepEqual(conn().sent.map((m) => [m.type, m.key, m.id]), [['sub', 'b', 1], ['sub', 'b', 2]]);
    assert.deepEqual([link.resync, b.live], [['board/b'], false]);
  });

  it('sends again a request a stopping hub refused unrun, on the new connection', async () => {
    const { link, conns, board, welcome } = setup();
    const b = board('b');
    const answer = link.method(b, 'set', { n: 1 }, { version: null });
    conns[0].deliver({ type: 'offline' });
    conns[0].deliver({ type: 'result', id: 1, error: { class: 'transient', why: 'offline' } });
    welcome(conns[1]);
    await until(() => conns[1].sent.length === 1, 'the resend');
    assert.deepEqual(conns[1].sent[0], { type: 'method', id: 2, req: 't.1', name: 'set', kind: 'board', key: 'b', params: { n: 1 }, version: null });
    conns[1].deliver({ type: 'result', id: 2, versions: [] });
    assert.deepEqual(await answer, { result: undefined, versions: [] });
  });

  it('calls on_reload once when welcome names another build, and keeps working', async () => {
    const builds = [];
    const { transport, conns } = scripted();
    const store = new Store().register(kind('board'));
    const link = new Link({ store, transport, build: 'b0', on_reload: (b) => builds.push(b) }).start();
    links.push(link);
    conns[0].deliver({ type: 'welcome', ver_base: 'H', build: 'b1', actor: 'ann' });
    link.sub(store.peek('board', 'b'));
    assert.deepEqual([builds, conns[0].sent.length], [['b1'], 1]);
    conns[0].close();
    await until(() => conns.length === 2, 'the reconnect');
    conns[1].deliver({ type: 'welcome', ver_base: 'H', build: 'b2', actor: 'ann' });
    assert.deepEqual(builds, ['b1'], 'not told again');
  });

  it('closes a connection that stays silent with requests open, and sends them again', async () => {
    const { link, conns, board, welcome } = setup({ silence_ms: 10 });
    link.method(board('b'), 'set', {}, { version: null }).catch(() => {});
    conns[0].deliver({ type: 'ack', id: 1 });
    await until(() => conns[0].closed, 'the silence');
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent.map((m) => [m.type, m.req]), [['method', 't.1']]);
  });

  // Wire rule 18, on a mocked clock: `silence_ms` is 60 here, and a hub says `working` every 40.
  it('keeps a connection whose open sub and action keep saying working, sends nothing again, and takes each answer once', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { link, conns, board, tx } = setup({ silence_ms: 60 });
    const b = board('b');
    link.sub(b);
    const acted = link.method(b, 'set', { n: 1 }, { version: null });
    conns[0].deliver({ type: 'ack', id: 2 });
    let answered = false;
    acted.then(() => { answered = true; });
    for (let i = 0; i < 10; i++) {
      t.mock.timers.tick(40);
      conns[0].deliver({ type: 'working', id: 1 + (i % 2) });
    }
    assert.deepEqual([conns.length, conns[0].closed, answered, conns[0].sent.map((m) => m.type), b.data],
      [1, false, false, ['sub', 'method'], undefined], 'open through 400 ms: no working was taken for an answer');
    tx(2, [{ kind: 'board', key: 'b', data: { n: 1 } }]);
    conns[0].deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 2 } });
    conns[0].deliver({ type: 'result', id: 2, versions: [{ owner: 'r1', ver_base: 'A', ver_g: 2 }] });
    assert.deepEqual(await acted, { result: undefined, versions: [{ owner: 'r1', ver_base: 'A', ver_g: 2 }] });
    t.mock.timers.tick(600);
    assert.deepEqual([conns.length, conns[0].closed, b.live, b.data, conns[0].sent.length], [1, false, true, { n: 1 }, 2]);
  });

  it('closes the connection silence_ms after the last working, and sends the sub and the action again', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { link, conns, board, welcome } = setup({ silence_ms: 60 });
    link.sub(board('b'));
    link.method(board('b'), 'set', {}, { version: null }).catch(() => {});
    conns[0].deliver({ type: 'ack', id: 2 });
    for (let i = 0; i < 4; i++) {
      t.mock.timers.tick(40);
      conns[0].deliver({ type: 'working', id: 1 });
    }
    t.mock.timers.tick(59);
    assert.deepEqual([conns[0].closed, conns.length], [false, 1], 'one working is enough for the connection: no request has a clock of its own');
    t.mock.timers.tick(1);
    assert.equal(conns[0].closed, true, 'the hub stopped saying anything');
    t.mock.timers.tick(0);
    assert.equal(conns.length, 2, 'the reconnect');
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent.map((m) => [m.type, m.id, m.req]), [['sub', 3, undefined], ['method', 4, 't.1']]);
  });

  it('does not let a send postpone the silence deadline', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { link, conns, board } = setup({ silence_ms: 60 });
    link.sub(board('a'));
    t.mock.timers.tick(40);
    link.sub(board('b'));
    t.mock.timers.tick(20);
    assert.equal(conns[0].closed, true, 'silent since the first request');
  });

  it('asks for a doc it left to an open sub once that sub\'s doc stops naming it', () => {
    class Card extends Doc {
      static kind = 'card';
      static relations = { job: { kind: 'board' } };
    }
    const { link, store, conn, tx, board } = setup({ kinds: [Card] });
    const v = { ver_base: 'A', ver_g: 1 };
    link.restore([{ kind: 'card', key: 'c', owner: 'r1', version: v, data: { job: 'j' } }]);
    link.sub(store.peek('card', 'c'));
    link.sub(board('j'));
    assert.equal(conn().sent.length, 1, 'owed as a push');
    tx(2, [{ kind: 'card', key: 'c', data: { job: null } }]);
    conn().deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 2 } });
    assert.deepEqual(conn().sent.slice(1).map((m) => [m.type, m.key]), [['sub', 'j']]);
  });

  for (const cls of ['denied', 'transient']) {
    it(`asks for a doc it left to an open sub when that sub is refused ${cls}`, () => {
      const { link, store, conn, board } = setup({ wait: on_wake });
      link.restore([{ kind: 'boards', key: 'l', owner: 'r1', version: { ver_base: 'A', ver_g: 1 }, data: {}, members: [{ kind: 'board', key: 'm' }] }]);
      link.sub(store.peek('boards', 'l'));
      link.sub(board('m'));
      assert.equal(conn().sent.length, 1, 'owed as a push');
      conn().deliver({ type: 'nosub', id: 1, error: { class: cls, why: 'unavailable' } });
      assert.deepEqual(conn().sent.slice(1).map((m) => [m.type, m.key]), [['sub', 'm']]);
    });
  }

  it('asks once for each of two refused docs that name each other', () => {
    class Card extends Doc {
      static kind = 'card';
      static relations = { peer: { kind: 'card' } };
    }
    const { link, store, conn } = setup({ kinds: [Card] });
    const v = { ver_base: 'A', ver_g: 1 };
    link.restore([
      { kind: 'card', key: 'a', owner: 'r1', version: v, data: { peer: 'b' } },
      { kind: 'card', key: 'b', owner: 'r1', version: v, data: { peer: 'a' } },
    ]);
    link.sub(store.peek('card', 'a'));
    link.sub(store.peek('card', 'b'));
    for (const id of [1, 2]) conn().deliver({ type: 'nosub', id, error: { class: 'denied', why: 'not yours' } });
    assert.deepEqual(conn().sent.map((m) => [m.type, m.key]), [['sub', 'a'], ['sub', 'b']], 'denied ends the request');
  });

  it('unconfirms a collection held with members alone until the restarted owner sends it again', () => {
    const { link, store, conn } = setup();
    const version = { ver_base: 'A', ver_g: 4 };
    const list = { kind: 'boards', key: 'l', members: [{ kind: 'board', key: 'm' }] };
    link.restore([{ ...list, owner: 'r1', version }]);
    const doc = store.peek('boards', 'l');
    link.sub(doc);
    conn().deliver({ type: 'ready', id: 1, version, unchanged: true });
    assert.deepEqual([doc.data, doc.cached], [undefined, false]);
    const restart = { type: 'tx', owner: 'r1', ver_base: 'B' };
    conn().deliver({ ...restart, ver_g: 1, changes: [whole({ n: 1 })] });
    assert.equal(doc.cached, true);
    conn().deliver({ ...restart, ver_g: 2, changes: [{ ...whole({}), ...list }] });
    assert.equal(doc.cached, false);
  });

  it('unconfirms what an owner has not sent again when its first tx the link sees is of a new ver_base', () => {
    const { link, conn, board } = setup();
    const v = { ver_base: 'A', ver_g: 4 };
    link.restore(['d1', 'd2'].map((key) => ({ kind: 'board', key, owner: 'r1', version: v, data: { n: 1 } })));
    const [d1, d2] = [board('d1'), board('d2')];
    link.sub(d1); link.sub(d2);
    for (const id of [1, 2]) conn().deliver({ type: 'ready', id, version: v, unchanged: true });
    assert.deepEqual([d1.cached, d2.cached], [false, false]);
    conn().deliver({ type: 'tx', owner: 'r1', ver_base: 'B', ver_g: 1, changes: [{ kind: 'board', key: 'd1', data: { n: 2 } }] });
    assert.deepEqual([d1.cached, d2.cached], [false, true], 'd2 waits for its own change under the new run');
  });

  for (const unchanged of [true, false]) {
    it(`resumes a doc the draining hub answers ${unchanged ? 'unchanged' : 'whole'} under a superseded owner run`, () => {
      const { link, board, conns, welcome, tx } = setup();
      const a = board('a');
      const b = board('b');
      const version = { ver_base: 'A', ver_g: 4 };
      link.restore([{ kind: 'board', key: 'b', owner: 'r1', version, data: { n: 4 } }]);
      link.sub(b);
      const old = conns[0];
      if (!unchanged) tx(4, [{ ...whole({ n: 4 }), key: 'a', pushed: true }], old);
      old.deliver({ type: 'offline' });
      welcome();
      const current = conns[1];
      link.sub(a);
      const restart = { type: 'tx', owner: 'r1', ver_base: 'B' };
      current.deliver({ ...restart, ver_g: 1, changes: [{ ...whole({ n: 1 }), key: 'a' }] });
      current.deliver({ type: 'ready', id: 2, version: a.version });

      if (unchanged) old.deliver({ type: 'ready', id: 1, version, unchanged: true });
      else {
        tx(5, [whole({ n: 5 })], old);
        assert.deepEqual([a.cached, b.cached, b.data.n], [false, true, 4]);
        old.deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 5 } });
      }
      assert.deepEqual([b.cached, b.live, b.version], [true, false, version]);
      assert.deepEqual(current.sent.slice(1), [{ type: 'sub', id: 3, kind: 'board', key: 'b', version }]);
      current.deliver({ ...restart, ver_g: 2, changes: [whole({ n: 2 })] });
      current.deliver({ type: 'ready', id: 3, version: b.version });
      assert.deepEqual([a.cached, b.cached, b.live, b.data.n], [false, false, true, 2]);
    });
  }

  it('is down once stopped, and connecting when started again', () => {
    const { link, store } = setup();
    assert.equal(store.net.link, 'up');
    link.stop();
    assert.equal(store.net.link, 'down');
    link.start();
    assert.equal(store.net.link, 'connecting');
  });

  it('presence is re-sent on every new connection and carries no id', async () => {
    const { link, conns, board, welcome } = setup();
    const b = board('b');
    link.viewed(b); link.viewed(b);
    assert.deepEqual(conns[0].sent, [{ type: 'viewed', kind: 'board', key: 'b' }]);
    conns[0].close();
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent, [{ type: 'viewed', kind: 'board', key: 'b' }]);
    link.leaving(b);
    assert.deepEqual(conns[1].sent, [{ type: 'viewed', kind: 'board', key: 'b' }], 'one viewer is still there');
    link.leaving(b);
    assert.deepEqual(conns[1].sent, [{ type: 'viewed', kind: 'board', key: 'b' }, { type: 'leaving', kind: 'board', key: 'b' }]);
  });

  it('says viewed again for a doc viewed anew after its last leaving', () => {
    const { link, conns, board } = setup();
    const b = board('b');
    link.viewed(b);
    link.leaving(b);
    link.viewed(b);
    assert.deepEqual(conns[0].sent, ['viewed', 'leaving', 'viewed'].map((type) => ({ type, kind: 'board', key: 'b' })));
  });

  it('ignores a leaving of a doc it has no viewed for', () => {
    const { link, conns, board } = setup();
    const b = board('b');
    link.leaving(b);
    assert.deepEqual(conns[0].sent, []);
    link.viewed(b);
    assert.deepEqual(conns[0].sent, [{ type: 'viewed', kind: 'board', key: 'b' }], 'the ignored leaving is not counted');
  });
});

describe('action jobs settle on the answer\'s versions', () => {
  // A board b at A:4, live, and an action on it.
  function acting(options) {
    const s = setup(options);
    const b = s.board('b');
    s.link.sub(b);
    s.tx(4, [{ kind: 'board', key: 'b', data: { n: 4 } }]);
    s.conn().deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 4 } });
    return { ...s, b };
  }
  const jobs = (doc) => Object.keys(doc.jobs).length;
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it('clears at the answer when its tx came first, never showing the new data without the job', async () => {
    const { b, tx, conn } = acting();
    const done = b.action('set', { n: 5 });
    await tick();
    assert.equal(conn().sent.at(-1).version.ver_g, 4, 'sent with the version held');
    tx(5, [{ kind: 'board', key: 'b', data: { n: 5 }, by: 'ann' }]);
    assert.deepEqual([b.data, jobs(b), b.state], [{ n: 5 }, 1, 'updating']);
    conn().deliver({ type: 'result', id: 2, result: 'ok', versions: [{ owner: 'r1', ver_base: 'A', ver_g: 5 }] });
    assert.equal(await done, 'ok');
    assert.equal(jobs(b), 0);
    assert.equal(b.acknowledged, true, 'its own change is no surprise');
  });

  it('clears at once on an answer that changed nothing', async () => {
    const { b, conn } = acting();
    const done = b.action('set', { n: 4 });
    await tick();
    conn().deliver({ type: 'result', id: 2, versions: [] });
    await done;
    assert.equal(jobs(b), 0);
  });

  it('waits for an owed resume, and clears in the transaction that lands it', async () => {
    const { b, tx, conn } = acting();
    const done = b.action('set', { n: 6 });
    await tick();
    tx(6, [{ kind: 'board', key: 'b', patch: { n: 6 }, base: 5 }]);
    conn().deliver({ type: 'result', id: 2, versions: [{ owner: 'r1', ver_base: 'A', ver_g: 6 }] });
    await tick();
    assert.equal(jobs(b), 1, 'the effect is not shown yet');
    const seen = [];
    const r = world.repeat(() => { seen.push([b.data.n, jobs(b)]); });
    tx(6, [whole({ n: 6 })]);
    conn().deliver({ type: 'ready', id: 3, version: { ver_base: 'A', ver_g: 6 } });
    world.retractRepeater?.(r);
    await done;
    assert.deepEqual(seen, [[4, 1], [6, 0]], 'data and the cleared job together');
  });

  it('clears when a tx of a newer ver_base lands for the doc', async () => {
    const { b, tx, conn } = acting();
    const done = b.action('set', { n: 6 });
    await tick();
    tx(6, [{ kind: 'board', key: 'b', patch: { n: 6 }, base: 5 }]);
    conn().deliver({ type: 'result', id: 2, versions: [{ owner: 'r1', ver_base: 'A', ver_g: 6 }] });
    await tick();
    assert.equal(jobs(b), 1);
    conn().deliver({ type: 'tx', owner: 'r1', ver_base: 'B', ver_g: 1, changes: [whole({ n: 6 })] });
    await done;
    assert.equal(jobs(b), 0);
  });

  // `b` resumed on a second connection that is the only one left, and an action answered there before that resume.
  async function answered_before_resume() {
    const s = acting();
    s.conns[0].deliver({ type: 'offline' });
    s.welcome(s.conns[1]);
    s.conns[0].close();
    const done = s.b.action('set', { n: 5 });
    await tick();
    assert.deepEqual(s.conns[1].sent.map((m) => [m.type, m.id]), [['sub', 2], ['method', 3]]);
    s.conns[1].deliver({ type: 'result', id: 3, versions: [{ owner: 'r1', ver_base: 'A', ver_g: 5 }] });
    await tick();
    assert.deepEqual([s.b.data, jobs(s.b), s.link.resync], [{ n: 4 }, 1, []], 'the change is not shown yet');
    return { ...s, done };
  }

  it('waits for the resume a handover sent, and clears in the transaction that lands it', async () => {
    const { b, tx, conns, done } = await answered_before_resume();
    const seen = [];
    const r = world.repeat(() => { seen.push([b.data.n, jobs(b)]); });
    tx(5, [{ kind: 'board', key: 'b', data: { n: 5 } }], conns[1]);
    conns[1].deliver({ type: 'ready', id: 2, version: { ver_base: 'A', ver_g: 5 } });
    world.retractRepeater?.(r);
    await done;
    assert.deepEqual(seen, [[4, 1], [5, 0]], 'data and the cleared job together');
  });

  it('clears when the resume it waited for is answered: unchanged, the action having changed another doc of the owner, or refused', async () => {
    for (const answer of [{ type: 'ready', version: { ver_base: 'A', ver_g: 4 }, unchanged: true }, { type: 'nosub', error: { class: 'denied', why: 'not yours' } }]) {
      const { b, conns, done } = await answered_before_resume();
      conns[1].deliver({ id: 2, ...answer });
      assert.equal(jobs(b), 0, answer.type);
      await done;
    }
  });

  it('clears at its answer when the last hold ended with no connection: a doc nobody holds is owed no resume', async () => {
    const { b, link, conns, welcome } = acting();
    const done = b.action('set', { n: 5 });
    await tick();
    conns[0].close();
    assert.deepEqual(link.resync, ['board/b']);
    link.unsub(b);
    assert.deepEqual(link.resync, []);
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent.map((m) => m.type), ['method']);
    conns[1].deliver({ type: 'result', id: conns[1].sent[0].id, versions: [{ owner: 'r1', ver_base: 'A', ver_g: 5 }] });
    await tick();
    assert.equal(jobs(b), 0);
    await done;
  });

  it('clears an answered job when the resume it waited for is ended unsent, its last hold gone', async () => {
    const { b, link, tx, conns, welcome } = acting();
    const done = b.action('set', { n: 6 });
    await tick();
    tx(6, [{ kind: 'board', key: 'b', patch: { n: 6 }, base: 5 }]); // tx 5 was lost: the link resumes
    conns[0].deliver({ type: 'result', id: 2, versions: [{ owner: 'r1', ver_base: 'A', ver_g: 6 }] });
    await tick();
    assert.equal(jobs(b), 1);
    conns[0].close();
    while (link.holding(b).holds) link.unsub(b);
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    assert.deepEqual([conns[1].sent.some((m) => m.type === 'sub'), link.resync, jobs(b)], [false, [], 0]);
    await done;
  });

  it('says nothing of a doc it has no owner for, never subscribed or its sub unanswered', () => {
    const { link, board } = setup();
    const versions = [{ owner: 'r1', ver_base: 'A', ver_g: 1 }];
    link.sub(board('asked'));
    for (const key of ['unread', 'asked']) {
      assert.equal(link.settled(board(key), versions), undefined, key);
      assert.equal(link.settled(board(key), versions, { outside: true }), undefined, `${key}, by via`);
    }
  });

  it('clears at an answer that names only another owner, also while a resume is owed', async () => {
    const { b, link, tx, conn } = acting();
    const done = b.action('set', { n: 6 });
    await tick();
    tx(6, [{ kind: 'board', key: 'b', patch: { n: 6 }, base: 5 }]); // tx 5 was lost: the link resumes
    conn().deliver({ type: 'result', id: 2, versions: [{ owner: 'r2', ver_base: 'A', ver_g: 1 }] });
    await tick();
    assert.deepEqual([jobs(b), link.resync], [0, ['board/b']]);
    await done;
  });

  // An action still sent as an HTTP POST: its answer may come before its tx.
  function posting() {
    const post = {};
    post.answer = new Promise((resolve, reject) => Object.assign(post, { resolve, reject }));
    post.via = (...args) => { post.args = args; return post.answer; };
    return post;
  }

  it('sent by another path, waits for the version its answer names when the answer comes first', async () => {
    const { b, tx, conn } = acting();
    const post = posting();
    b.stage({ n: 5 });
    const done = b.save('set', { via: post.via });
    await tick();
    assert.deepEqual([post.args[0], post.args[1], post.args[2], post.args[3].version], [b, 'set', { n: 5 }, { ver_base: 'A', ver_g: 4 }]);
    assert.equal(conn().sent.some((m) => m.type === 'method'), false, 'the link sent no method');
    post.resolve({ result: 'ok', versions: [{ owner: 'r1', ver_base: 'A', ver_g: 5 }] });
    await tick();
    assert.deepEqual([b.data, b.doc_new, jobs(b), b.state], [{ n: 4 }, { n: 5 }, 1, 'updating'], 'the answer alone settles nothing');
    const seen = [];
    const r = world.repeat(() => { seen.push([b.data.n, jobs(b)]); });
    tx(5, [{ kind: 'board', key: 'b', data: { n: 5 }, by: 'ann' }]);
    world.retractRepeater?.(r);
    assert.equal(await done, 'ok');
    assert.deepEqual(seen, [[4, 1], [5, 0]], 'data and the cleared job together');
    assert.equal(b.doc_new, undefined, 'the staged value leaves with the job');
    assert.equal(b.acknowledged, true, 'its own change is no surprise');
  });

  it('sent by another path, clears at the answer when its tx came first', async () => {
    const { b, tx } = acting();
    const post = posting();
    const done = b.action('set', { n: 5 }, { via: post.via });
    await tick();
    tx(5, [{ kind: 'board', key: 'b', data: { n: 5 }, by: 'ann' }]);
    assert.equal(jobs(b), 1);
    post.resolve({ versions: [{ owner: 'r1', ver_base: 'A', ver_g: 5 }] });
    await done;
    assert.equal(jobs(b), 0);
  });

  it('sent by another path, clears when a tx of a newer ver_base lands for the doc', async () => {
    const { b, conn } = acting();
    const post = posting();
    const done = b.action('set', { n: 5 }, { via: post.via });
    await tick();
    post.resolve({ versions: [{ owner: 'r1', ver_base: 'A', ver_g: 5 }] });
    await tick();
    assert.equal(jobs(b), 1);
    conn().deliver({ type: 'tx', owner: 'r1', ver_base: 'B', ver_g: 1, changes: [{ kind: 'board', key: 'b', data: { n: 5 } }] });
    await done;
    assert.equal(jobs(b), 0);
  });

  it('sent by another path, waits when the answer names a ver_base no tx has brought yet', async () => {
    const { b, conn } = acting();
    const post = posting();
    const done = b.action('set', { n: 5 }, { via: post.via });
    await tick();
    post.resolve({ versions: [{ owner: 'r1', ver_base: 'B', ver_g: 1 }] });
    await tick();
    assert.deepEqual([b.data, jobs(b)], [{ n: 4 }, 1], 'the doc still shows the owner\'s older run');
    conn().deliver({ type: 'tx', owner: 'r1', ver_base: 'B', ver_g: 1, changes: [{ kind: 'board', key: 'b', data: { n: 5 } }] });
    await done;
    assert.equal(jobs(b), 0);
  });

  it('sent by another path, clears at an answer of an older ver_base than the doc holds, also of one an unchanged confirmed', async () => {
    const { link, conn, board } = setup();
    const b = board('b');
    const v = { ver_base: 'A', ver_g: 4 };
    link.restore([{ kind: 'board', key: 'b', owner: 'r1', version: v, data: { n: 4 } }]);
    link.sub(b);
    conn().deliver({ type: 'ready', id: 1, version: v, unchanged: true });
    const post = posting();
    const done = b.action('set', { n: 5 }, { via: post.via });
    await tick();
    conn().deliver({ type: 'tx', owner: 'r1', ver_base: 'B', ver_g: 1, changes: [{ kind: 'board', key: 'b', data: { n: 5 } }] });
    post.resolve({ versions: [{ owner: 'r1', ver_base: 'A', ver_g: 5 }] });
    await done;
    assert.equal(jobs(b), 0);
  });

  it('sent by another path, clears at an answer that names only another owner', async () => {
    const { b } = acting();
    const post = posting();
    const done = b.action('set', { n: 5 }, { via: post.via });
    await tick();
    post.resolve({ versions: [{ owner: 'r2', ver_base: 'A', ver_g: 1 }] });
    await tick();
    assert.equal(jobs(b), 0);
    await done;
  });

  it('sent by another path, clears on a refusal with the action\'s error', async () => {
    const { b } = acting();
    const post = posting();
    const done = b.action('set', { n: 9 }, { via: post.via });
    await tick();
    post.reject({ class: 'denied', why: 'stale version' });
    await assert.rejects(done, (e) => e.class === 'denied');
    assert.deepEqual([jobs(b), b.error.class, b.error.from], [0, 'denied', 'action']);
  });

  it('clears on a refusal with the action\'s error, which leaves the doc usable', async () => {
    const { b, conn } = acting();
    const done = b.action('set', { n: 9 });
    await tick();
    conn().deliver({ type: 'result', id: 2, error: { class: 'denied', why: 'stale version' } });
    await assert.rejects(done, (e) => e.class === 'denied');
    assert.deepEqual([jobs(b), b.error.from, b.stale, b.state], [0, 'action', false, 'normal']);
  });

  it('keeps a refused action\'s error through the resume on the next connection', async () => {
    const { b, conn, conns, welcome } = acting();
    const done = b.action('set', { n: 9 });
    await tick();
    conn().deliver({ type: 'result', id: 2, error: { class: 'denied', why: 'stale version' } });
    await assert.rejects(done, (e) => e.class === 'denied');
    conns[0].close();
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    conns[1].deliver({ type: 'ready', id: conns[1].sent[0].id, version: { ver_base: 'A', ver_g: 4 }, unchanged: true });
    assert.deepEqual([b.live, b.error.from], [true, 'action']);
  });

  it('keeps an action past its deadline as a late job, and sends it again under its req when the connection dies', async () => {
    const { b, conns, welcome } = acting();
    let outcome = 'pending';
    const done = b.action('set', { n: 9 }, { deadline: 20 });
    done.then(() => { outcome = 'resolved'; }, () => { outcome = 'rejected'; });
    await until(() => Object.values(b.jobs)[0]?.late === true, 'the deadline');
    assert.deepEqual([outcome, jobs(b), b.error, b.state], ['pending', 1, null, 'updating'], 'it may still run: no error to retry');
    conns[0].close();
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    const sent = conns[1].sent;
    assert.deepEqual(sent.map((m) => m.type), ['sub', 'method'], 'the resume, then the action again');
    assert.equal(sent[1].req, conns[0].sent.find((m) => m.type === 'method').req, 'under the same req');
    conns[1].deliver({ type: 'ready', id: sent[0].id, version: { ver_base: 'A', ver_g: 4 }, unchanged: true });
    conns[1].deliver({ type: 'ack', id: sent[1].id });
    conns[1].deliver({ type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 5, changes: [{ kind: 'board', key: 'b', patch: { n: 9 }, base: 4 }] });
    conns[1].deliver({ type: 'result', id: sent[1].id, versions: [{ owner: 'r1', ver_base: 'A', ver_g: 5 }] });
    await done;
    assert.deepEqual([jobs(b), b.data.n, b.error], [0, 9, null]);
  });

  it('sends it again under its req when the connection dies first, and settles on that answer', async () => {
    const { b, conns, welcome } = acting();
    const done = b.action('set', { n: 9 });
    await tick();
    conns[0].close();
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    const sent = conns[1].sent;
    assert.deepEqual(sent.map((m) => m.type), ['sub', 'method'], 'the resume, then the action again');
    assert.equal(sent[1].req, conns[0].sent.find((m) => m.type === 'method').req, 'under the same req');
    conns[1].deliver({ type: 'ready', id: sent[0].id, version: { ver_base: 'A', ver_g: 4 }, unchanged: true });
    conns[1].deliver({ type: 'ack', id: sent[1].id });
    conns[1].deliver({ type: 'tx', owner: 'r1', ver_base: 'A', ver_g: 5, changes: [{ kind: 'board', key: 'b', patch: { n: 9 }, base: 4 }] });
    conns[1].deliver({ type: 'result', id: sent[1].id, versions: [{ owner: 'r1', ver_base: 'A', ver_g: 5 }] });
    await done;
    assert.deepEqual([jobs(b), b.data.n], [0, 9]);
  });

  it('sends a queued action only after the resume of its doc is answered', async () => {
    const { b, conns, welcome } = acting();
    const first = b.action('a', {}, { queue: true });
    const second = b.action('b', {}, { queue: true });
    await tick();
    conns[0].close();
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    const sent = conns[1].sent;
    const methods = () => sent.filter((m) => m.type === 'method').map((m) => m.name);
    conns[1].deliver({ type: 'result', id: sent[1].id, versions: [] });
    await first;
    await tick();
    assert.deepEqual(methods(), ['a'], 'the doc is still cached');
    conns[1].deliver({ type: 'ready', id: sent[0].id, version: { ver_base: 'A', ver_g: 4 }, unchanged: true });
    await tick();
    assert.deepEqual(methods(), ['a', 'b']);
    conns[1].deliver({ type: 'result', id: sent.at(-1).id, versions: [] });
    await second;
    assert.equal(jobs(b), 0);
  });

  it('fails a waiting save unsent once the link gives up the resume of its doc', async () => {
    const { link, b, conns, welcome } = acting({ wait: on_wake });
    const first = b.action('a', {}, { queue: true });
    b.stage({ n: 5 });
    const saved = assert.rejects(b.save(), { class: 'transient', why: 'busy' });
    await tick();
    conns[0].close();
    link.wake();
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    const { sent } = conns[1];
    conns[1].deliver({ type: 'result', id: sent[1].id, versions: [] });
    await first;
    for (let attempt = 0; attempt <= RETRIES; attempt++) {
      assert.equal(jobs(b), 1, `still waiting before refusal ${attempt + 1}`);
      const resume = sent.filter((m) => m.type === 'sub').at(-1);
      conns[1].deliver({ type: 'nosub', id: resume.id, error: { class: 'transient', why: 'busy' } });
      link.wake();
    }
    await saved;
    assert.deepEqual(sent.filter((m) => m.type === 'method').map((m) => m.name), ['a']);
    assert.deepEqual([jobs(b), b.doc_new], [0, { n: 5 }]);
  });
});

describe('a host decides when the link tries again', () => {
  const pause = () => new Promise((r) => setTimeout(r, 15));
  const busy = { class: 'transient', why: 'busy' };

  it('opens no connection after a close until the host wakes it, then resumes and recovers', async () => {
    const { link, store, conns, board, welcome, tx } = setup({ wait: on_wake });
    const b = board('b');
    link.sub(b);
    tx(4, [{ kind: 'board', key: 'b', data: { n: 1 } }]);
    conns[0].deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 4 } });
    conns[0].close();
    await pause();
    assert.deepEqual([conns.length, store.net.link, b.cached], [1, 'down', true], 'nothing is tried while the host waits');
    link.wake();
    assert.equal(conns.length, 2, 'the host\'s event opens the connection');
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent, [{ type: 'sub', id: 2, kind: 'board', key: 'b', version: { ver_base: 'A', ver_g: 4 } }]);
    conns[1].deliver({ type: 'ready', id: 2, version: { ver_base: 'A', ver_g: 4 }, unchanged: true });
    assert.deepEqual([store.net.link, b.cached, b.live], ['up', false, true]);
  });

  it('counts reconnect attempts from one again after a welcome', async () => {
    const attempts = [];
    const { conns, welcome } = setup({ wait: ({ attempt }) => { attempts.push(attempt); return 0; } });
    conns[0].close();
    await until(() => conns.length === 2, 'the first reconnect');
    conns[1].close();
    await until(() => conns.length === 3, 'the second reconnect');
    welcome(conns[2]);
    conns[2].close();
    assert.deepEqual(attempts, [1, 2, 1]);
  });

  for (const [name, wait] of [['is held for wake', on_wake], ['waits its time', () => 40]]) {
    it(`leaves a link whose reconnect ${name} as it is when started again`, () => {
      const { link, conns } = setup({ wait });
      conns[0].close();
      link.start();
      assert.equal(conns.length, 1);
    });
  }

  it('opens one connection however often the host wakes it', async () => {
    const { link, conns, welcome } = setup({ wait: on_wake });
    link.wake();
    assert.equal(conns.length, 1, 'a working connection is left alone');
    conns[0].close();
    link.wake(); link.wake(); link.wake();
    assert.equal(conns.length, 2, 'one connection while it opens');
    welcome(conns[1]);
    link.wake();
    await pause();
    assert.equal(conns.length, 2);
  });

  it('holds a request refused transient until the host wakes it, and sends it once', async () => {
    const asked = [];
    const { link, conns, board } = setup({ wait: (q) => { asked.push(q); return on_wake(q); } });
    link.sub(board('b'));
    conns[0].deliver({ type: 'nosub', id: 1, error: busy });
    await pause();
    assert.equal(conns[0].sent.length, 1, 'not tried again while the host waits');
    assert.deepEqual(asked, [{ what: 'request', attempt: 1, error: busy }]);
    link.wake();
    assert.deepEqual(conns[0].sent.at(-1), { type: 'sub', id: 2, kind: 'board', key: 'b' });
    link.wake();
    await pause();
    assert.equal(conns[0].sent.length, 2, 'a second event sends nothing more');
  });

  function resuming(wait) {
    const { link, conns, board, welcome, tx } = setup({ wait });
    const b = board('b');
    link.sub(b);
    tx(4, [{ kind: 'board', key: 'b', data: { n: 1 } }]);
    conns[0].deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 4 } });
    conns[0].close();
    link.wake();
    welcome(conns[1]);
    return { link, b, conn: conns[1] };
  }

  it('owes no resume to a doc released while its refused sub waits for the host', () => {
    const { link, b, conn } = resuming(on_wake);
    conn.deliver({ type: 'nosub', id: 2, error: busy });
    assert.deepEqual(link.resync, ['board/b']);
    link.unsub(b);
    assert.deepEqual([link.resync, b.subscribed], [[], false]);
    link.wake();
    assert.deepEqual(conn.sent.map((m) => m.type), ['sub', 'unsub'], 'the refused sub is not sent again');
  });

  it('ends a sub refused `offline` after its doc was released, and asks anew for the next hold', () => {
    // A request refused `offline` waits for the host too, where `on_wake` would give it a time.
    const { link, b, conn } = resuming(() => null);
    link.unsub(b);
    conn.deliver({ type: 'nosub', id: 2, error: { class: 'transient', why: 'offline' } });
    assert.deepEqual([link.resync, b.subscribed], [[], false], 'no resume is owed');
    link.sub(b);
    assert.deepEqual(conn.sent.map((m) => m.type), ['sub', 'unsub', 'sub'], 'the next hold is asked for at once');
    link.wake();
    assert.equal(conn.sent.length, 3, 'the refused sub is not sent again');
  });

  it('sends again an action a stopping hub refused unrun, under its req, with no event from the host', async () => {
    const { link, conns, board, welcome } = setup({ wait: on_wake });
    const answer = link.method(board('b'), 'set', { n: 1 }, { version: null });
    conns[0].deliver({ type: 'offline' });
    conns[0].deliver({ type: 'result', id: 1, error: { class: 'transient', why: 'offline' } });
    welcome(conns[1]);
    await until(() => conns[1].sent.length === 1, 'the resend');
    assert.deepEqual([conns[1].sent[0].type, conns[1].sent[0].req], ['method', 't.1']);
    conns[1].deliver({ type: 'result', id: 2, versions: [] });
    assert.deepEqual(await answer, { result: undefined, versions: [] });
  });

  it('tries nothing that waited once it is stopped, and sends the request after the next start', async () => {
    const { link, conns, board, welcome } = setup({ wait: on_wake });
    link.sub(board('b'));
    conns[0].deliver({ type: 'nosub', id: 1, error: busy });
    conns[0].close();
    link.stop();
    link.wake();
    await pause();
    assert.deepEqual([conns.length, conns[0].sent.length], [1, 1]);
    link.start();
    assert.equal(conns.length, 2);
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent, [{ type: 'sub', id: 2, kind: 'board', key: 'b' }], 'sent once, at the welcome');
  });

  it('cancels at stop the attempts a wait gave a time', async () => {
    const { link, conns, board, welcome } = setup({ wait: () => 5 });
    link.sub(board('b'));
    conns[0].deliver({ type: 'nosub', id: 1, error: busy });
    conns[0].close();
    link.stop();
    await pause();
    assert.deepEqual([conns.length, conns[0].sent.length], [1, 1]);
    link.start();
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent, [{ type: 'sub', id: 2, kind: 'board', key: 'b' }], 'the refused request, once, after the next start');
  });

  it('reconnects again after a stop that cancelled a reconnect and a later start', async () => {
    const { link, conns } = setup({ wait: () => 5 });
    conns[0].close();
    link.stop();
    link.start();
    conns[1].close();
    await until(() => conns.length === 3, 'the reconnect of the restarted link');
  });

  it('makes at the host\'s event an attempt that waits its time, once', async () => {
    const { link, conns, board, welcome } = setup({ wait: () => 40 });
    link.sub(board('b'));
    conns[0].deliver({ type: 'nosub', id: 1, error: busy });
    link.wake();
    assert.equal(conns[0].sent.length, 2, 'the request goes at the event');
    conns[0].close();
    link.wake();
    assert.equal(conns.length, 2, 'and so does the reconnect');
    welcome(conns[1]);
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual([conns.length, conns[0].sent.length], [2, 2], 'the timers it replaced make no second attempt');
  });

  it('backs off by default: the first reconnect at once, then doubling to the longest wait', () => {
    const wait = backoff({ retry_ms: 500, retry_max_ms: 30_000 });
    assert.deepEqual([1, 2, 3, 4, 20].map((attempt) => wait({ what: 'reconnect', attempt })), [0, 500, 1000, 2000, 30_000]);
    assert.deepEqual([1, 2, 3].map((attempt) => wait({ what: 'request', attempt, error: busy })), [500, 1000, 2000]);
  });
});

describe('a hub that stops before its successor starts', () => {
  const pause = (ms = 15) => new Promise((r) => setTimeout(r, ms));
  // A policy that records what it was asked and answers `ms`.
  const asking = (ms) => {
    const asked = [];
    return { asked, wait: ({ what, attempt, error }) => { asked.push([what, attempt, error?.why]); return ms; } };
  };

  it('opens the first connection after offline at once, and asks the host before each one after a welcome that turns to offline', async () => {
    const { asked, wait } = asking(20);
    const { conns, welcome, tx } = setup({ wait });
    conns[0].deliver({ type: 'offline' });
    assert.deepEqual([conns.length, asked], [2, []], 'the handover is the link\'s own');
    for (const n of [2, 3, 4]) {
      welcome();
      conns.at(-1).deliver({ type: 'offline' });
      assert.equal(conns.length, n, 'no connection in answer to that offline');
      await until(() => conns.length === n + 1, 'the attempt the host timed');
    }
    assert.deepEqual(asked, [2, 3, 4].map((attempt) => ['reconnect', attempt, 'offline']));
    welcome();
    tx(1, []); // the successor delivers something: the handover is over
    conns.at(-1).deliver({ type: 'offline' });
    assert.deepEqual([conns.length, asked.length], [6, 3], 'a later stop is handed over at once again');
  });

  it('holds that next connection for the host\'s event under on_wake', async () => {
    const { link, conns, welcome } = setup({ wait: on_wake });
    conns[0].deliver({ type: 'offline' });
    welcome();
    conns[1].deliver({ type: 'offline' });
    await pause();
    assert.equal(conns.length, 2, 'nothing is tried while the host waits');
    link.wake(); link.wake();
    assert.equal(conns.length, 3, 'one connection, though the one that said offline is still open');
  });

  it('asks the host before the next attempt when the connection opened on offline is refused', async () => {
    const { asked, wait } = asking(20);
    const { conns } = setup({ wait });
    conns[0].deliver({ type: 'offline' });
    conns[1].close();
    assert.deepEqual([conns.length, asked], [2, [['reconnect', 2, 'offline']]], 'the host hears a hub announced it');
    await until(() => conns.length === 3, 'the attempt the host timed');
    conns[2].close();
    assert.deepEqual(asked.map(([, attempt]) => attempt), [2, 3], 'every refusal counts');
  });

  it('sends again under its req the action a draining hub never ran, once its successor welcomes', async () => {
    const { link, conns, board, welcome, tx } = setup({ wait: () => 5 });
    const b = board('b');
    link.sub(b);
    tx(4, [{ kind: 'board', key: 'b', data: { n: 1 } }]);
    conns[0].deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 4 } });
    const answer = link.method(b, 'set', { n: 2 }, { version: null });
    conns[0].deliver({ type: 'offline' });
    conns[0].close(); // idle to the hub: the action was still in transit
    conns[1].close(); // the successor is not up yet
    assert.equal(b.cached, true);
    await until(() => conns.length === 3, 'the next attempt');
    welcome();
    assert.deepEqual(conns[2].sent.map((m) => [m.type, m.req ?? m.version?.ver_g]), [['sub', 4], ['method', 't.1']]);
    conns[2].deliver({ type: 'ready', id: 3, version: { ver_base: 'A', ver_g: 4 }, unchanged: true });
    conns[2].deliver({ type: 'ack', id: 4 });
    conns[2].deliver({ type: 'result', id: 4, versions: [] });
    assert.deepEqual(await answer, { result: undefined, versions: [] });
    assert.deepEqual([b.cached, b.live], [false, true]);
  });

  it('marks as handed over the docs an announced close leaves unfed, and none that another connection feeds', () => {
    const { link, conns, board, welcome, tx } = setup({ wait: () => 5 });
    const [a, b] = [board('a'), board('b')];
    link.sub(a);
    tx(4, [{ kind: 'board', key: 'a', data: { n: 1 } }]);
    conns[0].deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 4 } });
    conns[0].deliver({ type: 'offline' });
    welcome(conns[1]); // a second hub beside the first
    link.sub(b);
    tx(5, [{ kind: 'board', key: 'b', data: { n: 1 } }], conns[1]);
    conns[1].deliver({ type: 'ready', id: 3, version: { ver_base: 'A', ver_g: 5 } });
    conns[1].deliver({ type: 'ready', id: 2, version: { ver_base: 'A', ver_g: 4 }, unchanged: true });
    conns[0].close();
    assert.deepEqual([a.live, a.cached, b.live], [true, false, true], 'fed by the other connection: nothing changes');
    conns[1].deliver({ type: 'offline' });
    conns[1].close();
    assert.deepEqual([a.cached, a.live, a.handover, a.state, a.shown_state], [true, false, true, 'updating', 'normal']);
    assert.equal(b.handover, true);
  });

  it('marks nothing as handed over when a connection is lost with no offline', () => {
    const { link, conns, board, tx } = setup({ wait: on_wake });
    const a = board('a');
    link.sub(a);
    tx(4, [{ kind: 'board', key: 'a', data: { n: 1 } }]);
    conns[0].deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 4 } });
    conns[0].close();
    assert.deepEqual([a.cached, a.live, a.handover, a.shown_state], [true, false, false, 'updating']);
  });

  it('closes a connection that is not welcomed in time, with no request open, and tries again under the policy', async () => {
    const { asked, wait } = asking(0);
    const { conns, welcome } = setup({ wait, welcome_ms: 20 });
    await pause(50);
    assert.deepEqual([conns.length, conns[0].closed], [1, false], 'a welcomed connection that idles is not expired');
    conns[0].close();
    await until(() => conns.length === 2, 'the reconnect');
    assert.deepEqual(asked, [['reconnect', 1, undefined]]);
    await until(() => conns.length === 3, 'the silent connection given up');
    assert.deepEqual([conns[1].closed, asked.at(-1)], [true, ['reconnect', 2, undefined]]);
    welcome();
    await pause(50);
    assert.deepEqual([conns.length, conns[2].closed], [3, false], 'the welcome ends the deadline');
  });

  it('gives up nothing after stop, and under on_wake waits for the host after the deadline', async () => {
    const { link, conns } = setup({ wait: on_wake, welcome_ms: 20 });
    conns[0].close();
    link.wake();
    assert.equal(conns.length, 2);
    await pause(50);
    assert.deepEqual([conns.length, conns[1].closed], [2, true], 'the deadline closes; it opens nothing');
    link.wake();
    assert.equal(conns.length, 3, 'the host\'s event does');
    link.stop();
    link.wake();
    await pause(50);
    assert.equal(conns.length, 3, 'a stopped link has no deadline left to act on');
  });
});

describe('the link holds a stream by its offset', () => {
  const LOG = { kind: 'log', key: 'l' };
  const part = (at, end, items, extra = {}) => ({ stream: 's1', at, end, items, ...extra });
  // A log doc held through offset 20, in the source's unit: bytes here, so an end is no item count.
  function held() {
    const t = setup({ kinds: [kind('log')] });
    const log = t.store.peek('log', 'l');
    t.link.sub(log);
    t.tx(1, [{ ...LOG, data: { name: 'build' }, append: part(0, 20, ['first line', 'second line']) }]);
    t.conn().deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 1 } });
    return { ...t, log };
  }

  it('adds an append at the offset held, and freezes what it holds', () => {
    const { tx, log } = held();
    tx(2, [{ ...LOG, append: part(20, 31, ['third line']) }]);
    assert.deepEqual([log.stream.end, log.stream.items, log.version.ver_g], [31, ['first line', 'second line', 'third line'], 2]);
    assert.ok(Object.isFrozen(log.stream) && Object.isFrozen(log.stream.items));
  });

  it('takes who appended the items of a part at the version held', () => {
    const { tx, log, store } = held();
    tx(2, [{ ...LOG, append: part(20, 31, ['its own line']), by: 'ann' }]);
    assert.equal(log.acknowledged, true, 'its own items are no surprise');
    tx(2, [{ ...LOG, append: part(31, 45, ['another line']), by: 'bo' }]);
    assert.equal(log.acknowledged, false);
    store.answer_versions([{ ver_base: 'A', ver_g: 2 }]);
    assert.equal(log.acknowledged, true, 'an answer naming the version acknowledges it, as it does the first part');
    tx(2, [{ ...LOG, append: { ...part(45, 58, ['an older line']), earlier: true }, by: 'bo' }]);
    assert.equal(log.acknowledged, false, 'appended before the version, which is answered already');
    store.answer_versions([{ ver_base: 'A', ver_g: 2 }]);
    assert.equal(log.acknowledged, false);
  });

  it('keys the items added to a doc owed a resume by the tx version, though the doc keeps its own', () => {
    const { tx, log, store, link } = held();
    tx(3, [{ ...LOG, patch: { name: 'x' }, base: 2 }]); // a lost tx shows: the doc is owed a resume
    assert.deepEqual(link.resync, ['log/l']);
    store.answer_versions([{ ver_base: 'A', ver_g: 7 }]);
    tx(7, [{ ...LOG, append: part(20, 31, ['an answered line']), by: 'bo' }]);
    assert.deepEqual([log.stream.end, log.version.ver_g, log.acknowledged], [31, 1, true]);
    tx(8, [{ ...LOG, append: part(31, 45, ['another line']), by: 'bo' }]);
    assert.equal(log.acknowledged, false);
    store.answer_versions([{ ver_base: 'A', ver_g: 8 }]);
    assert.equal(log.acknowledged, true);
  });

  it('leaves what it holds untouched by an offset it does not hold, and resumes from its own', () => {
    const { tx, conn, log, link } = held();
    const before = log.stream;
    tx(2, [{ ...LOG, append: part(25, 31, ['past the end']) }]); // a gap
    tx(3, [{ ...LOG, append: part(10, 31, ['overlaps']) }]);
    tx(4, [{ ...LOG, append: { ...part(20, 31, ['another stream']), stream: 's2' } }]);
    tx(5, [{ ...LOG, append: part(0, 20, ['a repeat', 'of both']) }]);
    assert.equal(log.stream, before, 'the very stream it held: no item added, changed or dropped');
    assert.deepEqual(link.resync, ['log/l']);
    const resumes = conn().sent.filter((m) => m.type === 'sub' && m.version);
    assert.deepEqual(resumes.map((m) => [m.version.ver_g, m.offset]), [[1, { stream: 's1', end: 20 }]], 'one resume, from the offset held');
  });

  it('takes the answer to its resume from the offset it sent, though appends arrived meanwhile', () => {
    const { tx, conn, log, link } = held();
    tx(3, [{ ...LOG, patch: { name: 'x' }, base: 2 }]); // a lost tx shows: the link resumes, from offset 20
    const resume = conn().sent.at(-1);
    assert.deepEqual([resume.type, resume.offset], ['sub', { stream: 's1', end: 20 }]);
    tx(4, [{ ...LOG, append: part(20, 31, ['third line']) }]); // sent before the hub read the resume
    assert.equal(log.stream.end, 31);
    tx(5, [{ ...LOG, data: { name: 'x' }, append: part(20, 45, ['third line', 'fourth line']),
      flux: null, viewers: null, lock: null, not_live: null }]);
    conn().deliver({ type: 'ready', id: resume.id, version: { ver_base: 'A', ver_g: 5 } });
    assert.deepEqual(log.stream.items, ['first line', 'second line', 'third line', 'fourth line'], 'each line once');
    assert.deepEqual([log.stream.end, link.resync, log.data], [45, [], { name: 'x' }]);
  });

  it('is not confirmed by an unchanged answer while it holds only part of the stream', async () => {
    const t = setup({ kinds: [kind('log')] });
    const log = t.store.peek('log', 'l');
    t.link.sub(log);
    t.tx(1, [{ ...LOG, data: {}, append: part(0, 20, ['first line'], { more: true }) }]);
    t.conn().close();
    await until(() => t.conns.length === 2, 'the next connection');
    t.welcome();
    const resume = t.conn().sent.at(-1);
    assert.deepEqual([resume.version.ver_g, resume.offset, log.stream.more], [1, { stream: 's1', end: 20 }, true]);
    t.conn().deliver({ type: 'ready', id: resume.id, version: { ver_base: 'A', ver_g: 1 }, unchanged: true });
    assert.deepEqual(t.link.resync, ['log/l'], 'still owed');
    assert.equal(t.conn().sent.at(-1).type, 'sub', 'and asked for again');
  });

  it('resumes from the offset it holds when its sub is answered after a part was lost', () => {
    const { link, store, conn, tx } = setup({ kinds: [kind('log')] });
    const log = store.peek('log', 'l');
    const v = { ver_base: 'A', ver_g: 1 };
    link.sub(log);
    tx(1, [{ ...LOG, data: {}, append: part(0, 20, ['first line'], { more: true }) }]);
    tx(1, [{ ...LOG, append: part(31, 45, ['third line']) }]); // the part from 20 to 31 was lost
    conn().deliver({ type: 'ready', id: 1, version: v });
    assert.deepEqual(conn().sent.at(-1), { type: 'sub', id: 2, ...LOG, version: v, offset: { stream: 's1', end: 20 } });
    tx(1, [{ ...LOG, data: {}, append: part(20, 45, ['second line', 'third line']) }]);
    conn().deliver({ type: 'ready', id: 2, version: v });
    assert.deepEqual([log.stream.items, link.resync, conn().sent.length], [['first line', 'second line', 'third line'], [], 2]);
  });
});

describe('the link names no actor for a doc that keeps an earlier actor\'s contents', () => {
  const LOG = { kind: 'log', key: 'l' };
  const LIST = { kind: 'boards', key: 'k' };
  const part = (at, end, items) => ({ stream: 's1', at, end, items });
  const sent_whole = (ref, extra = {}) => ({ ...ref, data: {}, flux: null, viewers: null, lock: null, not_live: null, ...extra });
  const members = [{ kind: 'board', key: 'm' }];
  const log_whole = sent_whole(LOG, { append: part(0, 20, ['first line']) });

  // The doc `first` fills under ann, then a connection welcomed as bob. `heard` sends a change
  // there and returns the actor `on_doc` then hears.
  async function handed_over(first) {
    const actors = [];
    const t = setup({ kinds: [kind('log')], on_doc: (_doc, actor) => actors.push(actor) });
    t.link.sub(t.store.peek(first.kind, first.key));
    t.tx(1, [first]);
    assert.equal(actors.at(-1), 'ann');
    t.conn().deliver({ type: 'offline' });
    await until(() => t.conns.length === 2, 'the next connection');
    t.conn().deliver({ type: 'welcome', ver_base: 'H', build: 'b1', actor: 'bob' });
    return (ver_g, change) => {
      actors.length = 0;
      t.tx(ver_g, [change]);
      return actors.at(-1);
    };
  }

  it('for a whole collection doc without members, until one brings them', async () => {
    const heard = await handed_over(sent_whole(LIST, { members }));
    assert.equal(heard(2, sent_whole(LIST)), null);
    assert.equal(heard(3, sent_whole(LIST, { members })), 'bob');
  });

  it('for a whole doc whose append continues the stream, until one replaces the stream', async () => {
    const heard = await handed_over(log_whole);
    assert.equal(heard(2, sent_whole(LOG, { append: part(20, 31, ['second line']) })), null);
    assert.equal(heard(3, sent_whole(LOG)), 'bob');
  });

  it('for a bare append that continues the stream at the version held', async () => {
    const heard = await handed_over(log_whole);
    assert.equal(heard(1, { ...LOG, append: part(20, 31, ['second line']) }), null);
  });

  for (const [scope, restored_as, expected] of [['the welcomed actor', ['ann'], 'ann'], ['another actor', ['bob'], null], ['no actor', [], null]]) {
    it(`unless they are its own: a doc restored under ${scope} and confirmed unchanged reports ${expected}`, () => {
      const actors = [];
      const { link, conn, board } = setup({ on_doc: (_doc, actor) => actors.push(actor) });
      const version = { ver_base: 'A', ver_g: 1 };
      link.restore([{ kind: 'board', key: 'b', owner: 'r1', version, data: { n: 1 } }], ...restored_as);
      link.sub(board('b'));
      conn().deliver({ type: 'ready', id: 1, version, unchanged: true });
      assert.deepEqual([actors, board('b').cached], [[expected], false]);
    });
  }
});

describe('a doc let go of and asked for again during a handover', () => {
  const facts = (d) => [d.subscribed, d.cached, d.live, d.handover, d.waited, d.stale, d.shown_stale, d.shown_state];
  const handed_over = [false, true, false, true, false, true, false, 'normal'];
  const ready = (c, id) => c.deliver({ type: 'ready', id, version: { ver_base: 'A', ver_g: 1 } });
  // Board `a`, confirmed and held by a reader, with what lets go of it and takes it again.
  const held = async () => {
    const t = setup({ wait: () => 5 });
    const read = () => track(stand_in('a'), () => t.store.doc('board', 'a').data);
    const reader = read();
    const a = t.board('a');
    t.tx(1, [{ kind: 'board', key: 'a', data: { n: 1 } }]);
    ready(t.conns[0], 1);
    const release = async () => { reader.disconnect(); await settled(); t.store.evict(a); };
    return { ...t, a, release, read };
  };

  for (const when of ['after the close', 'between offline and the close']) {
    it(`keeps a doc released ${when} handed over`, async () => {
      const { conns, a, release, read } = await held();
      conns[0].deliver({ type: 'offline' });
      if (when === 'after the close') conns[0].close();
      await release();
      conns[0].close();
      const reader = read();
      assert.deepEqual(facts(a), handed_over);
      assert.notEqual(can_act(a), '', 'no action on unconfirmed data');
      reader.disconnect();
    });
  }

  it('hands over a pushed doc no reader held at the close', () => {
    const { conns, tx, board, link } = setup({ wait: () => 5 });
    tx(1, [{ kind: 'board', key: 'a', data: { n: 1 }, pushed: true }]);
    conns[0].deliver({ type: 'offline' });
    conns[0].close();
    link.sub(board('a'));
    assert.deepEqual(facts(board('a')), handed_over);
  });

  it('hands over a released doc that the draining hub answered ready afterwards', async () => {
    const { store, conns, tx, board } = setup({ wait: () => 5 });
    const read = () => track(stand_in('a'), () => store.doc('board', 'a').data);
    const reader = read();
    const a = board('a');
    tx(1, [{ kind: 'board', key: 'a', data: { n: 1 } }]);
    conns[0].deliver({ type: 'offline' });
    reader.disconnect();
    await settled();
    store.evict(a);
    ready(conns[0], 1);
    conns[0].close();
    const again = read();
    assert.deepEqual(facts(a), handed_over);
    again.disconnect();
  });

  it('keeps the outstanding doc handed over when another resume is answered first', () => {
    const { link, conns, board, welcome, tx } = setup({ wait: () => 5 });
    const [a, b] = [board('a'), board('b')];
    link.sub(a); link.sub(b);
    tx(1, [{ kind: 'board', key: 'a', data: { n: 1 } }, { kind: 'board', key: 'b', data: { n: 1 } }]);
    ready(conns[0], 1); ready(conns[0], 2);
    conns[0].deliver({ type: 'offline' });
    conns[0].close();
    welcome(conns[1]);
    const [first, second] = conns[1].sent;
    conns[1].deliver({ type: 'ready', id: first.id, version: { ver_base: 'A', ver_g: 1 }, unchanged: true });
    assert.deepEqual([a.handover, b.handover, b.shown_stale], [false, true, false]);
    conns[1].deliver({ type: 'ready', id: second.id, version: { ver_base: 'A', ver_g: 1 }, unchanged: true });
    assert.deepEqual([b.handover, b.stale], [false, false]);
  });

  it('marks nothing asked for after the handover is over', async () => {
    const { conns, a, release, read, welcome, tx } = await held();
    conns[0].deliver({ type: 'offline' });
    conns[0].close();
    await release();
    welcome(conns[1]);
    tx(2, []);
    const reader = read();
    assert.deepEqual([a.cached, a.handover, a.shown_stale], [true, false, true]);
    reader.disconnect();
  });

  it('marks no pushed doc when the old connection closes after the successor delivered', () => {
    const { conns, tx, board, link, welcome } = setup({ wait: () => 5 });
    tx(1, [{ kind: 'board', key: 'a', data: { n: 1 }, pushed: true }]);
    conns[0].deliver({ type: 'offline' });
    welcome(conns[1]);
    tx(2, [], conns[1]);
    conns[0].close();
    link.sub(board('a'));
    assert.deepEqual([board('a').cached, board('a').handover], [true, false]);
  });

  for (const over of [false, true]) {
    it(`${over ? 'marks no' : 'hands over a'} released doc whose sub is unanswered when the old connection closes ${over ? 'after' : 'before'} the successor delivers`, () => {
      const { link, conns, board, welcome, tx } = setup({ wait: () => 5 });
      const a = board('a');
      link.sub(a);
      tx(1, [{ kind: 'board', key: 'a', data: { n: 1 } }]);
      conns[0].deliver({ type: 'offline' });
      link.unsub(a);
      if (over) { welcome(conns[1]); tx(2, [], conns[1]); }
      conns[0].close();
      assert.deepEqual([a.cached, a.handover], [true, !over]);
      link.sub(a);
      assert.deepEqual([a.handover, a.stale], [!over, true]);
    });
  }

  it('keeps the version of a resuming list with members through a change without them', () => {
    const { link, store, conn, tx } = setup();
    const list = store.peek('boards', 'l');
    link.sub(list);
    const full = { kind: 'boards', key: 'l', flux: null, viewers: null, lock: null, not_live: null };
    const members = [{ kind: 'board', key: 'm' }];
    tx(7, [{ ...full, data: { n: 0 }, members }]);
    conn().deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 7 } });
    tx(9, [{ kind: 'boards', key: 'l', patch: { n: 2 }, base: 8 }]); // tx 8 was lost: the link resumes from 7
    tx(10, [{ ...full, data: { n: 1 } }]);
    assert.deepEqual([list.data, list.version.ver_g, link.resync], [{ n: 0 }, 7, ['boards/l']]);
    tx(10, [{ ...full, data: { n: 1 }, members }]);
    assert.deepEqual([list.data, list.version.ver_g, link.resync], [{ n: 1 }, 10, []]);
  });

  it('confirms the resume of a list never given members', async () => {
    const { store, conns, welcome, tx } = setup({ wait: () => 5 });
    const list = store.peek('boards', 'l');
    const reader = track(stand_in('l'), () => store.doc('boards', 'l').data);
    const whole = { kind: 'boards', key: 'l', flux: null, viewers: null, lock: null, not_live: null };
    tx(1, [{ ...whole, data: { n: 1 } }]);
    conns[0].deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 1 } });
    conns[0].close();
    await until(() => conns.length === 2, 'reconnect');
    welcome(conns[1]);
    tx(2, [{ ...whole, data: { n: 2 } }], conns[1]);
    assert.deepEqual([list.data.n, list.cached], [2, false]);
    reader.disconnect();
  });

  it('ends the handover on a working from the successor, which answers nothing', async () => {
    const { conns, a, release, read, welcome, tx, link, board } = await held();
    const b = board('b');
    link.sub(b);
    tx(2, [{ kind: 'board', key: 'b', data: { n: 1 } }]);
    ready(conns[0], 2);
    conns[0].deliver({ type: 'offline' });
    conns[0].close();
    await release();
    welcome(conns[1]);
    const [sent] = conns[1].sent;
    assert.equal(a.handover, true, 'a welcome alone ends nothing');
    conns[1].deliver({ type: 'working', id: sent.id });
    const reader = read();
    assert.deepEqual([a.cached, a.handover, a.shown_stale], [true, false, true]);
    assert.deepEqual([b.cached, b.handover], [true, true], 'the working is no answer: a held doc waits for its own');
    conns[1].deliver({ type: 'ready', id: sent.id, version: { ver_base: 'A', ver_g: 2 }, unchanged: true });
    assert.deepEqual([b.cached, b.handover], [false, false], 'the request it named was still open');
    reader.disconnect();
  });

  it('marks nothing released after a connection lost with no offline', async () => {
    const { conns, a, release, read } = await held();
    conns[0].close();
    await release();
    const reader = read();
    assert.deepEqual([a.cached, a.handover, a.shown_stale], [true, false, true]);
    reader.disconnect();
  });

  it('marks nothing read from a cache, or released before the restart', async () => {
    const { conns, a, release, read, store, board, link } = await held();
    const c = board('c');
    store.apply(c, { data: { n: 1 }, version: { ver_base: 'A', ver_g: 1 } });
    store.set_facts(c, { cached: true, live: false });
    await release();
    conns[0].deliver({ type: 'offline' });
    conns[0].close();
    const reader = read();
    link.sub(c);
    assert.deepEqual([a.handover, c.handover], [false, false]);
    reader.disconnect();
  });
});

describe('idle cached subscriptions on reconnect and handover', () => {
  it('drops idle cached docs when a connection closes so reconnect only resumes actively observed docs', async () => {
    const { link, store, conns, conn, welcome, tx } = setup();
    const ha = track(stand_in('a'), () => store.doc('board', 'a').data);
    const hb = track(stand_in('b'), () => store.doc('board', 'b').data);
    const idle_doc = store.peek('board', 'b');
    tx(1, [
      { kind: 'board', key: 'a', data: { n: 1 } },
      { kind: 'board', key: 'b', data: { n: 2 } },
    ]);
    conn().deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 1 } });
    conn().deliver({ type: 'ready', id: 2, version: { ver_base: 'A', ver_g: 1 } });
    hb.disconnect();
    await settled();
    assert.deepEqual([store.idle.size, idle_doc.live, idle_doc.cached], [1, true, false]);

    conns[0].close({ code: 1006 });
    assert.deepEqual([store.idle.size, idle_doc.subscribed, idle_doc.live, idle_doc.cached, idle_doc.handover], [0, false, false, true, false]);
    assert.deepEqual(link.resync, ['board/a']);
    await until(() => conns.length === 2, 'reconnect');
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent.map((m) => [m.type, m.key]), [['sub', 'a']], 'only observed doc resumed; no sub or unsub for idle doc');
    ha.disconnect();
    await settled();
  });

  it('drops idle cached docs on offline handover before sending resumes on the new connection', async () => {
    const { store, conns, conn, welcome, tx } = setup();
    const ha = track(stand_in('a'), () => store.doc('board', 'a').data);
    const hb = track(stand_in('b'), () => store.doc('board', 'b').data);
    const idle_doc = store.peek('board', 'b');
    tx(1, [
      { kind: 'board', key: 'a', data: { n: 1 } },
      { kind: 'board', key: 'b', data: { n: 2 } },
    ]);
    conn().deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 1 } });
    conn().deliver({ type: 'ready', id: 2, version: { ver_base: 'A', ver_g: 1 } });
    hb.disconnect();
    await settled();
    assert.equal(store.idle.size, 1);

    conns[0].deliver({ type: 'offline' });
    await until(() => conns.length === 2, 'handover connection');
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent.map((m) => [m.type, m.key]), [['sub', 'a']], 'handover resumes only observed docs, sends no unsub for idle docs');
    assert.deepEqual([store.idle.size, idle_doc.subscribed, idle_doc.live, idle_doc.cached, idle_doc.handover], [0, false, false, true, true]);

    // Closing the old offline connection keeps the dropped idle doc handed over and sends nothing on conn 1.
    conns[0].close({ code: 1001 });
    assert.equal(idle_doc.handover, true);
    assert.deepEqual(conns[1].sent.map((m) => [m.type, m.key]), [['sub', 'a']]);
    tx(2, [], conns[1]);
    assert.equal(idle_doc.handover, false, 'the handover is over: asked for now, it is not handed over');
    ha.disconnect();
    await settled();
  });

  it('keeps the refused sub of an idle doc a collection view holds too, when the draining connection closes', async () => {
    const { link, store, conns, welcome } = setup({ wait: on_wake });
    conns[0].deliver({ type: 'offline' });
    welcome(conns[1]);
    const list = store.doc('boards', 'l');
    conns[1].deliver({ type: 'nosub', id: 1, error: { class: 'transient', why: 'busy' } });
    await settled();
    assert.equal(store.idle.size, 1);
    const release = store.watch_collection(list);
    conns[0].close();
    assert.equal(store.idle.size, 0);
    link.wake();
    assert.deepEqual(conns[1].sent.map((m) => [m.type, m.key, m.id]), [['sub', 'l', 1], ['sub', 'l', 2]], 'tried again for the view');
    release();
  });

  it('ignores the draining connection\'s answer to the sub of a dropped idle doc', async () => {
    const { store, conns, welcome } = setup();
    const hb = track(stand_in('b'), () => store.doc('board', 'b').data);
    const idle_doc = store.peek('board', 'b');
    hb.disconnect();
    await settled();
    assert.equal(store.idle.size, 1);

    conns[0].deliver({ type: 'offline' });
    await until(() => conns.length === 2, 'handover connection');
    welcome(conns[1]);
    conns[0].deliver({ type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 1 } });
    assert.deepEqual([idle_doc.subscribed, idle_doc.live], [false, false]);
    conns[0].close({ code: 1001 });
    assert.deepEqual([idle_doc.subscribed, conns[1].sent.length], [false, 0]);
  });

  it('ignores a tx from the draining connection for a dropped idle doc', async () => {
    const { store, conns, welcome, tx } = setup();
    const hb = track(stand_in('b'), () => store.doc('board', 'b').data);
    hb.disconnect();
    await settled();

    conns[0].deliver({ type: 'offline' });
    await until(() => conns.length === 2, 'handover connection');
    welcome(conns[1]);
    tx(1, [{ kind: 'board', key: 'b', data: { n: 1 }, pushed: true }], conns[0]);
    const doc = store.peek('board', 'b');
    assert.deepEqual([doc.data, doc.version, doc.subscribed], [undefined, null, false]);
    assert.deepEqual(conns[1].sent, []);
  });

  it('drops an unsent backlog sub if its doc went idle before welcome', async () => {
    const { transport, conns } = scripted();
    const store = new Store().register(kind('board'));
    const link = new Link({ store, transport, tab: 't', retry_ms: 0 }).start();
    links.push(link);
    const ha = track(stand_in('a'), () => store.doc('board', 'a').data);
    store.doc('board', 'b'); // unobserved: moves to idle after flush
    await settled();
    assert.equal(store.idle.size, 1);
    conns[0].deliver({ type: 'welcome', ver_base: 'H', build: 'b1', actor: 'ann' });
    assert.deepEqual(conns[0].sent.map((m) => [m.type, m.key]), [['sub', 'a']], 'idle backlog sub dropped without sending sub or unsub');
    assert.equal(store.idle.size, 0);
    ha.disconnect();
    await settled();
  });
});

describe('a drain that leaves a doc to another connection', () => {
  const v = (ver_g) => ({ ver_base: 'A', ver_g });
  const keys = (conn) => conn.sent.map((m) => [m.type, m.key]);

  it('stays up when the announced connection closes before its successor is welcomed, and is down once that fails', () => {
    const { store, conns } = setup();
    conns[0].deliver({ type: 'offline' });
    conns[0].close();
    assert.equal(store.net.link, 'up');
    conns[1].close();
    assert.equal(store.net.link, 'down');
  });

  it('unconfirms a doc whose resume is refused after the connection that fed it closed', () => {
    const { link, conns, tx, board, welcome } = setup();
    const b = board('b');
    link.sub(b);
    tx(1, [{ kind: 'board', key: 'b', data: {} }]);
    conns[0].deliver({ type: 'ready', id: 1, version: v(1) });
    conns[0].deliver({ type: 'offline' });
    welcome(conns[1]);
    conns[0].close();
    conns[1].deliver({ type: 'nosub', id: 2, error: { class: 'transient', why: 'source away' } });
    assert.deepEqual([b.live, b.cached, link.resync], [false, true, ['board/b']]);
  });

  it('subscribes a gone doc its source cannot read, so a close unconfirms what the hub sent of it since', () => {
    const { link, conns, tx, board, welcome } = setup();
    const b = board('b');
    link.sub(b);
    tx(1, [{ kind: 'board', key: 'b', data: {} }]);
    conns[0].deliver({ type: 'ready', id: 1, version: v(1) });
    tx(2, [{ kind: 'board', key: 'b', gone: true }]);
    conns[0].deliver({ type: 'offline' });
    welcome(conns[1]);
    conns[0].close();
    tx(3, [{ kind: 'board', key: 'b', not_live: { why: 'unread' } }], conns[1]);
    conns[1].deliver({ type: 'ready', id: conns[1].sent[0].id });
    tx(4, [{ kind: 'board', key: 'b', data: {}, not_live: null }], conns[1]);
    assert.equal(b.live, true);
    conns[1].close();
    assert.deepEqual([b.live, b.cached], [false, true]);
  });

  it('asks for a member left to a resume that is asked again and then ended unsent', () => {
    const { link, store, conn, tx, board } = setup();
    const member = { kind: 'board', key: 'm' };
    link.restore([{ kind: 'boards', key: 'l', owner: 'r1', version: v(5), data: {}, members: [member] }]);
    const list = store.peek('boards', 'l');
    link.sub(list);
    link.sub(board('m'));
    tx(6, [{ kind: 'boards', key: 'l', data: {}, members: [member] }]);
    link.unsub(list);
    conn().deliver({ type: 'ready', id: 1, version: v(5), unchanged: true });
    assert.deepEqual(keys(conn()), [['sub', 'l'], ['unsub', 'l'], ['sub', 'm']]);
  });

  it('releases an unread doc pushed on one connection while its own sub is open on another', async () => {
    const { link, conns, tx, board, welcome } = setup({ push_grace_ms: 5 });
    link.sub(board('m'));
    link.unsub(board('m'));
    conns[0].deliver({ type: 'offline' });
    welcome(conns[1]);
    tx(1, [{ kind: 'board', key: 'm', data: {}, pushed: true }], conns[1]);
    await until(() => conns[1].sent.length > 0, 'the grace release');
    assert.deepEqual(keys(conns[1]), [['unsub', 'm']]);
  });
});

describe('the link meets input and transports it cannot use', () => {
  const v = { ver_base: 'A', ver_g: 1 };

  it('closes a socket that delivers a frame that is not JSON, and passes nothing on', () => {
    let socket;
    class Socket {
      closed = [];
      constructor() { socket = this; }
      close(code, reason) { this.closed.push([code, reason]); }
    }
    const got = [];
    websocket_transport('ws://hub', { WebSocket: Socket })({ on_message: (msg) => got.push(msg), on_close: () => {} });
    socket.onmessage({ data: 'nope' });
    assert.deepEqual([socket.closed, got], [[[4007, 'not JSON']], []]);
  });

  it('counts a transport that throws while opening as a lost connection, and tries again', async () => {
    const { transport, conns } = scripted();
    let attempts = 0;
    const asked = [];
    const store = new Store().register(kind('board'));
    const link = new Link({
      store,
      transport: (handlers) => {
        if (++attempts === 1) throw new Error('blocked');
        return transport(handlers);
      },
      wait: ({ what }) => { asked.push(what); return 0; },
    }).start();
    links.push(link);
    assert.deepEqual([store.net.link, asked], ['down', ['reconnect']]);
    await until(() => conns.length === 1, 'the next attempt');
    conns[0].deliver({ type: 'welcome', ver_base: 'H', build: 'x', actor: 'ann' });
    assert.equal(store.net.link, 'up');
  });

  it('skips a restored doc of a kind the store does not know, and restores the rest', () => {
    const { link, board } = setup();
    link.restore([
      { kind: 'nope', key: 'x', owner: 'r1', version: v, data: {} },
      { kind: 'board', key: 'b', owner: 'r1', version: v, data: { n: 1 } },
    ]);
    assert.deepEqual([link.skipped, board('b').data, board('b').cached], [1, { n: 1 }, true]);
  });

  it('skips a change of a kind the store does not know, and applies the rest of its tx', () => {
    const { link, tx, board } = setup();
    link.sub(board('b'));
    tx(1, [{ kind: 'nope', key: 'x', data: {} }, { kind: 'board', key: 'b', data: { n: 1 } }]);
    assert.deepEqual([link.skipped, board('b').data], [1, { n: 1 }]);
  });

  it('forgets a refused flux that had nothing standing before it', async () => {
    const { link, conns, board, welcome } = setup();
    const flux = link.flux(board('b'), { field: 'name', value: 'x' });
    conns[0].deliver({ type: 'result', id: 1, error: { class: 'denied', why: 'no' } });
    await assert.rejects(flux, { class: 'denied' });
    conns[0].close();
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent, []);
  });

  it('ignores a result for an id that is unknown or open on another connection', async () => {
    const { link, conns, board, welcome } = setup();
    let answered = false;
    const set = link.method(board('b'), 'set', {}).finally(() => { answered = true; });
    conns[0].deliver({ type: 'offline' });
    welcome(conns[1]);
    conns[1].deliver({ type: 'result', id: 99, versions: [] });
    conns[1].deliver({ type: 'result', id: 1, result: 'stray', versions: [] });
    await new Promise((r) => setImmediate(r));
    assert.equal(answered, false);
    conns[0].deliver({ type: 'result', id: 1, result: 'did', versions: [] });
    assert.equal((await set).result, 'did');
  });

  it('ignores an ack for an id that is unknown or open on another connection, so the missing ack still closes its own', async () => {
    const { link, conns, board, welcome } = setup({ ack_min_ms: 20 });
    link.method(board('b'), 'set', {}).catch(() => {});
    conns[0].deliver({ type: 'offline' });
    welcome(conns[1]);
    conns[1].deliver({ type: 'ack', id: 99 });
    conns[1].deliver({ type: 'ack', id: 1 });
    await until(() => conns[0].closed, 'the missing ack');
  });

  it('keeps the later flux when the one it replaced is refused', async () => {
    const { link, conns, board, welcome } = setup();
    const b = board('b');
    const first = link.flux(b, { field: 'name', value: 'a' });
    const second = link.flux(b, { field: 'name', value: 'b' });
    conns[0].deliver({ type: 'result', id: 1, error: { class: 'denied', why: 'no' } });
    conns[0].deliver({ type: 'result', id: 2 });
    await assert.rejects(first, { class: 'denied' });
    await second;
    conns[0].close();
    await until(() => conns.length === 2, 'the reconnect');
    welcome(conns[1]);
    assert.deepEqual(conns[1].sent.map((m) => [m.type, m.value]), [['flux', 'b']]);
  });

  it('gives a method twice the measured round trip for its ack when that is longer than ack_min_ms', (t) => {
    let clock = 0;
    t.mock.method(performance, 'now', () => clock);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { link, conns, board } = setup({ ack_min_ms: 20 });
    link.method(board('b'), 'set', {}).catch(() => {});
    clock = 500; // the clock the round trip is read from moves, and no timer of the first wait has run
    conns[0].deliver({ type: 'ack', id: 1 });
    conns[0].deliver({ type: 'result', id: 1, versions: [] });
    link.method(board('b'), 'set', {}).catch(() => {});
    t.mock.timers.tick(999);
    assert.equal(conns[0].closed, false, 'open past ack_min_ms, under twice the round trip');
    t.mock.timers.tick(1);
    assert.equal(conns[0].closed, true);
  });
});
