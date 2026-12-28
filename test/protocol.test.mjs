// Replays every wire-protocol fixture (protocol/fixtures/) and every fixture of the source hop
// (protocol/source-fixtures/) through the JS reference replayer; test/test_protocol.py replays
// the same files in Python.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { check_message, compare, from_line, load_fixtures, load_source_fixtures, merge_patch, replay, to_line } from '../protocol/replay.mjs';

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
const tx = (conn, ver_g, body) => server(conn, { type: 'tx', owner: 'source:r1', ver_base: 'r1-a', ver_g, changes: [{ ...B1, ...body }] });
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

// Wire rule 2: a change with no body builds on no version, so it applies only to a doc held current.
// A correct hub sends none ahead of the answer to a sub it has read, so no fixture's `hub` section
// produces these (fixture 88 is the shape it does): test/test_protocol.py holds the same two.
describe('a change of fields alone before the doc whole', () => {
  const VIEWERS = { viewers: ['user:bo'] };

  it('leaves a doc whose first sub is open without a version, so the answer at that version applies', () => {
    const got = replay({ steps: [...START, client(1, { type: 'sub', id: 1, ...B1 }), tx(1, 5, VIEWERS),
      tx(1, 5, { data: { cols: 3 } }), server(1, { type: 'ready', id: 1, version: at(5) })] });
    assert.deepEqual(compare({ open: [], resync: [], docs: { 'board/b1': { version: at(5), data: { cols: 3 }, cached: false } } }, got), []);
  });

  it('confirms nothing of a cached doc, so the answer to its resume at that version applies', () => {
    const got = replay({ steps: [...START, client(1, { type: 'sub', id: 1, ...B1 }), tx(1, 4, { data: { cols: 3 } }),
      server(1, { type: 'ready', id: 1, version: at(4) }), { event: 'close' }, { event: 'connect' }, welcome(2),
      client(2, { type: 'sub', id: 2, ...B1, version: at(4) }), tx(2, 6, VIEWERS),
      tx(2, 6, { data: { cols: 5 }, flux: null, viewers: null, lock: null, not_live: null }), server(2, { type: 'ready', id: 2, version: at(6) })] });
    assert.deepEqual(compare({ open: [], resync: [], docs: { 'board/b1': { version: at(6), data: { cols: 5 }, cached: false } } }, got), []);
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
  const { cases } = JSON.parse(readFileSync(new URL('../protocol/cases/stream-cases.json', import.meta.url), 'utf8'));
  for (const c of cases) it(c.name, () => assert.deepEqual(compare(c.expect, replay({ steps: c.steps })), []));
});

// A tentative doc (wire § A change): the same data test/test_protocol.py and the link replay.
describe('a tentative doc is marked, pushed to one connection and stored by a whole doc without the mark', () => {
  const { cases } = JSON.parse(readFileSync(new URL('../protocol/cases/tentative-cases.json', import.meta.url), 'utf8'));
  for (const c of cases) it(c.name, () => assert.deepEqual(compare(c.expect, replay({ steps: c.steps })), []));
});

// Wire rules 3, 10, 19 and 21: a loss before the ready, an owner two hubs cannot reach, and a late change.
describe('what a tab lost, cannot reach or is sent late', () => {
  for (const file of ['lost-tx-cases', 'upstream-cases', 'result-order-cases']) {
    const { cases } = JSON.parse(readFileSync(new URL(`../protocol/cases/${file}.json`, import.meta.url), 'utf8'));
    for (const c of cases) it(c.name, () => assert.deepEqual(compare(c.expect, replay({ steps: c.steps })), []));
  }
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

// The hop behind the hub (protocol/source.md): the source plays the hub's part and the hub the tab's.
const source_fixtures = load_source_fixtures();
const code_of = (fn) => { try { fn(); } catch (e) { return e.code; } return null; };

describe('source hop fixtures', () => {
  it('exist for the rules of the hop, each with hop source', () => {
    assert.ok(source_fixtures.length >= 20, `only ${source_fixtures.length} source fixtures`);
    for (const f of source_fixtures) assert.equal(f.hop, 'source', `${f.file} is not of the source hop`);
    const names = source_fixtures.map((f) => f.name).join(' ');
    for (const part of ['double-sub', 'hello-not-first', 'hub-restart', 'source-restart', 'lines', 'alive', 'two-actors',
      'request-record', 'not-derived', 'newer-source', 'older-source', 'source-reads', 'source-acts', 'reads-across-a-dropped-link',
      'reads-after-source-restart', 'reads-after-hub-restart', 'two-other-owners', 'reading-source-older-hub',
      'names-no-actor', 'read-on-proto-1', 'hello-actor-on-proto-1', 'source-reuses-its-id']) assert.match(names, new RegExp(part));
  });

  for (const f of source_fixtures) {
    it(`${f.name}: ${f.about}`, () => assert.deepEqual(compare(f.expect, replay(f)), []));
  }
});

// source.md, Transport: one JSON object per line, ended by its one line feed.
describe('the line codec of the source hop', () => {
  it('gives back every message of every source fixture', () => {
    let count = 0;
    for (const f of source_fixtures) {
      for (const step of f.steps.filter((s) => s.from)) {
        const msg = 'line' in step ? from_line(step.line) : step.msg;
        const line = to_line(msg);
        assert.equal(line.indexOf('\n'), line.length - 1, `${f.name}: a line holds one line feed, its last character`);
        assert.deepEqual(from_line(line), msg, `${f.name}: ${msg.type}`);
        count++;
      }
    }
    assert.ok(count > 100, `only ${count} messages went through the codec`);
  });

  const REFUSED = {
    'a line without its line feed': '{"type":"alive"}',
    'a line with two line feeds': '{"type":"alive"}\n\n',
    'a line feed inside the line': '{"type":\n"alive"}\n',
    'a JSON array': '[{"type":"alive"}]\n',
    'invalid JSON': '{"type":"alive"\n',
  };
  for (const [what, line] of Object.entries(REFUSED)) {
    it(`refuses ${what}`, () => assert.equal(code_of(() => from_line(line)), 'shape'));
  }
});

const SRC = { ver_base: 'r1-a', build: 's1', actor: 'hub', proto: 1, owner: 'source:r1' };
const src_welcome = (conn) => server(conn, { type: 'welcome', ...SRC });
const hello = (conn) => client(conn, { type: 'hello', proto: 1, build: 'h1' });

describe('a hub that starts again', () => {
  it('is no event of the page hop', () => {
    const f = load_fixtures().find((x) => x.file.startsWith('01-'));
    assert.equal(replay(f).violation, null);
    const steps = [...f.steps, { event: 'close' }, { event: 'restart' }];
    assert.deepEqual(compare({ violation: { code: 'fixture', step: steps.length - 1 } }, replay({ ...f, steps })), []);
  });

  // source.md rule 13: a hub's ids are unique for the life of the hub process, across its connections.
  const first = [{ event: 'connect' }, src_welcome(1), hello(1), client(1, { type: 'sub', id: 1, ...B1 }),
    tx(1, 4, { data: { cols: 3 } }), server(1, { type: 'ready', id: 1, version: at(4) }), { event: 'close' }];
  const second = [{ event: 'connect' }, src_welcome(2), hello(2), client(2, { type: 'sub', id: 1, ...B1 }),
    tx(2, 4, { data: { cols: 3 } }), server(2, { type: 'ready', id: 1, version: at(4) })];

  it('alone lets an id be used again on a later connection', () => {
    const kept = replay({ hop: 'source', steps: [...first, ...second] });
    assert.deepEqual(compare({ violation: { code: 'duplicate_id', step: first.length + 3 } }, kept), []);
    const again = replay({ hop: 'source', steps: [...first, { event: 'restart' }, ...second] });
    const want = { proto: 1, open: [], resend: [], resync: [], docs: { 'board/b1': { version: at(4), data: { cols: 3 }, cached: false } } };
    assert.deepEqual(compare(want, again), []);
  });

  it('comes only while no connection is open', () => {
    const got = replay({ hop: 'source', steps: [...first.slice(0, -1), { event: 'restart' }] });
    assert.deepEqual(compare({ violation: { code: 'fixture', step: first.length - 1 } }, got), []);
  });
});

describe('the messages and fields of the source hop', () => {
  const ONLY_SOURCE = [
    ['client', { type: 'hello', proto: 1, build: 'h1' }],
    ['client', { type: 'alive' }],
    ['server', { type: 'alive' }],
    ['server', { type: 'welcome', ...SRC }],
    ['server', { type: 'welcome', ver_base: 'r1-a', build: 's1', actor: 'hub', proto: 1 }, 'page only'],
    ['client', { ...method(1), actor: 'user:ann' }],
  ];
  for (const [from, msg, page_only] of ONLY_SOURCE) {
    const fields = Object.keys(msg).filter((k) => k === 'proto' || k === 'owner').join(', ');
    it(`${msg.type} from the ${from}${page_only ? ` with ${fields}` : ''} is refused on the page hop${page_only ? '' : ' and accepted on the source hop'}`, () => {
      assert.equal(code_of(() => check_message(from, msg)), 'shape');
      assert.equal(code_of(() => check_message(from, msg, 'page')), 'shape');
      if (!page_only) assert.equal(code_of(() => check_message(from, msg, 'source')), null);
    });
  }

  it('are required on the source hop, where the page hop\'s own welcome and method are refused', () => {
    assert.equal(code_of(() => check_message('server', { type: 'welcome', ver_base: 'hub-1', build: 'b1', actor: 'user:ann' }, 'source')), 'shape');
    assert.equal(code_of(() => check_message('client', method(1), 'source')), 'shape');
    assert.equal(code_of(() => check_message('client', method(1))), null);
  });
});

// source.md, A source that reads: from proto 2 a source sends sub, unsub and method of its own, and the hub answers them.
describe('a source that reads', () => {
  const JOB = { kind: 'job', key: 'j1' };
  const read = { type: 'sub', id: 1, ...JOB };
  const act = { type: 'method', id: 2, req: 'r1.1', name: 'set', ...JOB, params: {}, version: null };
  const sent = { type: 'tx', owner: 'depot', ver_base: 'nx-a', ver_g: 7, changes: [{ ...JOB, data: {} }] };
  const s30 = source_fixtures.find((f) => f.name.startsWith('s30-'));
  const again = [{ event: 'connect' }, ...s30.steps.slice(1, 3), { from: 'server', msg: read }];

  it('sends a tab\'s messages and is answered a hub\'s, on the source hop alone', () => {
    for (const msg of [read, { type: 'unsub', id: 1, ...JOB }, act]) {
      assert.equal(code_of(() => check_message('server', msg, 'source')), null, msg.type);
      assert.equal(code_of(() => check_message('server', msg)), 'shape', `${msg.type} on the page hop`);
    }
    for (const msg of [sent, { type: 'ready', id: 1 }, { type: 'ack', id: 2 }, { type: 'working', id: 2 }, { type: 'result', id: 2, versions: [] },
      { type: 'nosub', id: 1, error: { class: 'not_found', why: '' } }]) {
      assert.equal(code_of(() => check_message('client', msg, 'source')), null, msg.type);
      assert.equal(code_of(() => check_message('client', msg)), 'shape', `${msg.type} on the page hop`);
    }
  });

  it('carries none of what the hop leaves out, nor what only a hub\'s own messages have', () => {
    const refused = [
      ['server', { ...read, version: { ver_base: 'nx-a', ver_g: 7 }, offset: { stream: 's', end: 1 } }],
      ['server', { ...act, actor: 'source:r1' }],
      ['server', { type: 'flux', id: 3, ...JOB, field: 'state', value: 1 }],
      ['server', { type: 'viewed', ...JOB }],
      ['client', { type: 'nosub', id: 1, error: { class: 'not_found', why: '' }, version: { ver_base: 'nx-a', ver_g: 7 } }],
      ['client', { ...sent, changes: [{ ...JOB, data: {}, tentative: true }] }],
      ['client', { ...sent, changes: [{ ...JOB, append: { stream: 's', at: 0, end: 1, items: [1] } }] }],
      ['client', { type: 'hello', proto: 2, build: 'h2', actor: '' }],
    ];
    for (const [from, msg] of refused) assert.equal(code_of(() => check_message(from, msg, 'source')), 'shape', JSON.stringify(msg));
  });

  it('forgets what it read when it starts again, and the hub keeps what it holds', () => {
    const got = replay({ hop: 'source', steps: [...s30.steps, { event: 'close' }, { event: 'restart', of: 'source' }, ...again] });
    assert.equal(got.violation, null);
    assert.deepEqual(got.reads.docs, {});
    assert.deepEqual(got.reads.open, [1]);
    assert.equal(got.docs['board/b1'].cached, true);
  });

  it('keeps its ids and its docs when the hub starts again', () => {
    const got = replay({ hop: 'source', steps: [...s30.steps, { event: 'close' }, { event: 'restart' }, ...again] });
    assert.deepEqual(compare({ violation: { code: 'duplicate_id', step: s30.steps.length + 5 } }, got), []);
    const held = replay({ hop: 'source', steps: [...s30.steps, { event: 'close' }, { event: 'restart' }] });
    assert.deepEqual(held.docs, {});
    assert.equal(held.reads.docs['job/j1'].data.state, 'running');
  });

  it('restarts as the hub or as the source, and as nothing else', () => {
    const got = replay({ hop: 'source', steps: [{ event: 'restart', of: 'tab' }] });
    assert.deepEqual(compare({ violation: { code: 'fixture', step: 0 } }, got), []);
  });

  it('sends nothing of its own before the hub\'s hello', () => {
    const got = replay({ hop: 'source', steps: [{ event: 'connect' }, s30.steps[1], { from: 'server', msg: read }] });
    assert.deepEqual(compare({ violation: { code: 'above_proto', step: 2 } }, got), []);
  });
});
