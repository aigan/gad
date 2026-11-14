// Replays every wire-protocol fixture (protocol/fixtures/) through the JS
// reference replayer; test/test_protocol.py replays the same files in Python.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { compare, load_fixtures, merge_patch, replay } from '../protocol/replay.mjs';

const fixtures = load_fixtures();

describe('wire protocol fixtures', () => {
  it('exist for every message, each fault of the matrix and the violations', () => {
    const names = fixtures.map((f) => f.name).join(' ');
    for (const part of ['dropped-tx', 'reordered-same-owner', 'reordered-across-owners', 'duplicate-ver-g',
      'ver-base-change', 'hub-restart', 'old-ver-base-cache', 'violation-']) assert.match(names, new RegExp(part));
    const types = new Set(fixtures.flatMap((f) => f.steps.filter((s) => s.msg).map((s) => s.msg.type)));
    for (const t of ['welcome', 'sub', 'unsub', 'ready', 'nosub', 'method', 'result', 'tx', 'flux', 'unflux',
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
