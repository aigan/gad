// Replays every wire-protocol fixture (protocol/fixtures/) through the JS
// reference replayer; test/test_protocol.py replays the same files in Python.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { compare, load_fixtures, merge_patch, replay } from '../protocol/replay.mjs';

const fixtures = load_fixtures();

describe('wire protocol fixtures', () => {
  it('exist for every message, each fault of the matrix and the violations', () => {
    const names = fixtures.map((f) => f.name).join(' ');
    for (const part of ['dropped-tx', 'reordered-same-owner', 'reordered-across-owners', 'duplicate-ver-g',
      'ver-base-change', 'hub-restart', 'old-ver-base-cache', 'violation-']) assert.match(names, new RegExp(part));
    const types = new Set(fixtures.flatMap((f) => f.steps.filter((s) => s.msg).map((s) => s.msg.type)));
    for (const t of ['welcome', 'sub', 'unsub', 'ready', 'nosub', 'method', 'ack', 'working', 'result', 'tx', 'flux', 'unflux',
      'viewed', 'leaving', 'offline']) assert.ok(types.has(t), `no fixture sends ${t}`);
  });

  for (const f of fixtures) {
    it(`${f.name}: ${f.about}`, () => assert.deepEqual(compare(f.expect, replay(f)), []));
  }
});

// test/link.test.mjs replays every accepted fixture through the link, whose `resync` leaves out a
// doc restored from the cache and a pushed doc no hold wants, so these fixtures' `expect` cannot
// list it. Both replayers do: test/test_protocol.py holds the same table.
const RESYNC = {
  '30-list-answer-confirms-no-member': ['job/j1'],
  '31-older-push-confirms-nothing': ['job/j1'],
  '32-unmarked-body-confirms-nothing': ['job/j1'],
  '33-push-on-draining-connection': ['board/b2'],
};

describe('the docs a replayer still has to resume', () => {
  for (const [name, want] of Object.entries(RESYNC)) {
    it(`${name}: ${want}`, () => assert.deepEqual(replay(fixtures.find((f) => f.name === name)).resync, want));
  }
});

// A drain during which both connections subscribe one doc, each on its own hub. The one driver of
// test/hub.test.mjs runs what every hub has received together, so the old connection is closed before
// the new one is answered and no fixture's `hub` section produces these: test/test_protocol.py holds
// the same two conversations.
const B1 = { kind: 'board', key: 'b1' };
const at = (ver_g) => ({ ver_base: 'r1-a', ver_g });
const server = (conn, msg) => ({ from: 'server', conn, msg });
const client = (conn, msg) => ({ from: 'client', conn, msg });
const tx = (conn, ver_g, body) => server(conn, { type: 'tx', owner: 'router:r1', ver_base: 'r1-a', ver_g, changes: [{ ...B1, ...body }] });
const welcome = (conn) => server(conn, { type: 'welcome', ver_base: `hub-${conn}`, build: 'b1', actor: 'user:ann' });
// Connection 1 subscribes board/b1 and keeps an action open when its hub says offline; connection 2 sends the resume, id 3.
const DRAIN = [
  { event: 'connect' }, welcome(1), client(1, { type: 'sub', id: 1, ...B1 }), tx(1, 4, { data: { cols: 3 } }),
  server(1, { type: 'ready', id: 1, version: at(4) }),
  client(1, { type: 'method', id: 2, req: 't1.1', name: 'set', kind: 'board', key: 'b2', params: { cols: 1 }, version: null }),
  server(1, { type: 'ack', id: 2 }), server(1, { type: 'offline' }),
  { event: 'connect' }, welcome(2), client(2, { type: 'sub', id: 3, ...B1, version: at(4) }),
];
const PATCH = { patch: { cols: 5 }, base: 4 };
const PATCH_ON_5 = { patch: { cols: 5 }, base: 5 };

describe('a doc patched and then removed while two connections subscribe it', () => {
  it('is not resumed when the new connection closes before its own gone', () => {
    const got = replay({ steps: [...DRAIN, server(2, { type: 'ready', id: 3, version: at(4), unchanged: true }),
      tx(1, 5, PATCH), tx(1, 6, { gone: true }), tx(2, 5, PATCH), { event: 'close', conn: 2 }] });
    assert.deepEqual(compare({ resync: [], docs: { 'board/b1': { gone: true, cached: false, version: at(6) } } }, got), []);
  });

  it("answers the resume by what its own connection sent, though the old connection's gone came first", () => {
    const got = replay({ steps: [...DRAIN, tx(1, 5, PATCH), tx(1, 6, { gone: true }),
      tx(2, 5, { data: { cols: 5 } }), server(2, { type: 'ready', id: 3, version: at(5) }), tx(2, 6, { gone: true })] });
    const want = { open: [2], resync: [], docs: { 'board/b1': { gone: true, cached: false, data: { cols: 5 }, version: at(6) } } };
    assert.deepEqual(compare(want, got), []);
  });
});

// Wire rule 17: answers come in any order, except that requests of one order class about one doc are
// served in the order sent on their connection. test/test_protocol.py holds the same conversations.
const B2 = { kind: 'board', key: 'b2' };
const START = [{ event: 'connect' }, welcome(1)];
const method = (id) => ({ type: 'method', id, req: `t1.${id}`, name: 'set', ...B1, params: { cols: 1 }, version: null });

describe('requests of one order class about one doc keep their order', () => {
  it('refuses an unflux answered while the flux sent ahead of it is open', () => {
    const got = replay({ steps: [...START, client(1, { type: 'flux', id: 1, ...B1, field: 'cols', value: 4 }),
      client(1, { type: 'unflux', id: 2, ...B1, field: 'cols' }), server(1, { type: 'result', id: 2 })] });
    assert.deepEqual(compare({ violation: { code: 'answer_order', step: 4 } }, got), []);
  });

  it('accepts every other order: a method, another class, another doc and another connection', () => {
    const got = replay({ steps: [...START,
      client(1, { type: 'sub', id: 1, ...B1 }), client(1, method(2)), server(1, { type: 'ack', id: 2 }),
      client(1, { type: 'flux', id: 3, ...B1, field: 'cols', value: 4 }), client(1, { type: 'unsub', id: 4, ...B2 }),
      server(1, { type: 'result', id: 3 }), server(1, { type: 'ready', id: 4 }), server(1, { type: 'result', id: 2, versions: [] }),
      { event: 'connect' }, welcome(2), client(2, { type: 'unsub', id: 5, ...B1 }), server(2, { type: 'ready', id: 5 }),
      tx(1, 4, { data: { cols: 3 } }), server(1, { type: 'ready', id: 1, version: at(4) })] });
    assert.deepEqual(compare({ open: [], docs: { 'board/b1': { version: at(4), cached: false } } }, got), []);
  });
});

// Wire rule 5: `ready` names the version of the tx that answered the sub, and a live tx may pass it.
describe('a ready beside a live tx of its doc', () => {
  const SUB = [...START, client(1, { type: 'sub', id: 1, ...B1 })];

  it('accepts a live whole-doc tx that arrives ahead of the answering tx, which rule 2 then drops', () => {
    const got = replay({ steps: [...SUB, tx(1, 6, { data: { cols: 5 } }), tx(1, 5, { data: { cols: 3 } }),
      server(1, { type: 'ready', id: 1, version: at(5) })] });
    assert.deepEqual(compare({ open: [], resync: [], docs: { 'board/b1': { version: at(6), data: { cols: 5 }, cached: false } } }, got), []);
  });

  it('refuses a ready naming a version the doc came at only as a patch', () => {
    const got = replay({ steps: [...SUB, tx(1, 5, { data: { cols: 3 } }), tx(1, 6, PATCH_ON_5),
      server(1, { type: 'ready', id: 1, version: at(6) })] });
    assert.deepEqual(compare({ violation: { code: 'ready_version', step: 5 } }, got), []);
  });

  it('accepts a ready without a version after gone, though the doc was made again before it', () => {
    const got = replay({ steps: [...START, client(1, { type: 'sub', id: 1, ...B1, version: at(4) }), tx(1, 5, { gone: true }),
      tx(1, 6, { data: { cols: 1 }, pushed: true }), server(1, { type: 'ready', id: 1 }), tx(1, 7, { patch: { cols: 2 }, base: 6 })] });
    assert.deepEqual(compare({ open: [], docs: { 'board/b1': { version: at(7), data: { cols: 2 }, gone: false } } }, got), []);
  });
});

// Wire rule 18: `working` is a sign of life for a request that is still open on its connection, a
// method only after its ack. test/test_protocol.py holds the same conversations.
describe('a working names a request that is still open', () => {
  const working = (conn, id) => server(conn, { type: 'working', id });

  it('accepts one for a sub, an acked method and an unsub held behind the sub, also after offline, and changes nothing', () => {
    const got = replay({ steps: [...START,
      client(1, { type: 'sub', id: 1, ...B1 }), client(1, { type: 'unsub', id: 2, ...B1 }), client(1, method(3)),
      server(1, { type: 'ack', id: 3 }), working(1, 1), working(1, 2), working(1, 3),
      server(1, { type: 'offline' }), working(1, 3), working(1, 1)] });
    assert.deepEqual(compare({ open: [1, 2, 3], resync: [], docs: {} }, got), []);
  });

  it('refuses one for an id that was never sent', () => {
    const got = replay({ steps: [...START, client(1, { type: 'sub', id: 1, ...B1 }), working(1, 2)] });
    assert.deepEqual(compare({ violation: { code: 'working_not_open', step: 3 } }, got), []);
  });

  it('refuses one on another connection than its request, and one that carries more than an id', () => {
    const open = [...START, client(1, { type: 'sub', id: 1, ...B1 }), { event: 'connect' }, welcome(2)];
    assert.deepEqual(compare({ violation: { code: 'wrong_connection', step: 5 } }, replay({ steps: [...open, working(2, 1)] })), []);
    const more = replay({ steps: [...open, server(1, { type: 'working', id: 1, done: 0.5 })] });
    assert.deepEqual(compare({ violation: { code: 'shape', step: 5 } }, more), []);
  });
});

// Wire rules 19 and 20: an append is decided by its offset, and a stream comes in parts. The
// conversations are data, so test/test_protocol.py replays the very same ones.
describe('an append is decided by its offset', () => {
  const { cases } = JSON.parse(readFileSync(new URL('./support/stream-cases.json', import.meta.url), 'utf8'));
  for (const c of cases) it(c.name, () => assert.deepEqual(compare(c.expect, replay({ steps: c.steps })), []));
});

// A tentative doc (wire § A change): the same data test/test_protocol.py and the link replay.
describe('a tentative doc is marked, pushed to one connection and stored by a whole doc without the mark', () => {
  const { cases } = JSON.parse(readFileSync(new URL('./support/tentative-cases.json', import.meta.url), 'utf8'));
  for (const c of cases) it(c.name, () => assert.deepEqual(compare(c.expect, replay({ steps: c.steps })), []));
});

describe('merge_patch', () => {
  it('merges objects, deletes on null, replaces arrays, and shares untouched subtrees', () => {
    const keep = { deep: [1] };
    const base = { a: 1, b: { c: 2, d: 3 }, keep };
    const out = merge_patch(base, { a: null, b: { c: 5 }, e: [1, 2] });
    assert.deepEqual(out, { b: { c: 5, d: 3 }, keep, e: [1, 2] });
    assert.equal(out.keep, keep);
    assert.deepEqual(base, { a: 1, b: { c: 2, d: 3 }, keep }, 'the target is not changed');
  });
});
