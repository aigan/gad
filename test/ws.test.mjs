// Gad's own WebSocket framing (gad/ws.mjs) and its hub bridge (gad/hub-ws.mjs):
// the frame codec, a client byte stream split at every boundary, the protocol
// errors and their close codes, the handshake, node's own WebSocket client
// against the bridge, the heartbeat and backpressure. The drain is in
// drain.test.mjs.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { FrameReader, WsSocket, accept_key, encode } from '../gad/ws.mjs';
import { client, client_frame, close_frame, raw, serve_hub } from './support/ws.mjs';

// The events of a reader fed `chunks`, with byte payloads as strings.
function read(chunks, opts) {
  const r = new FrameReader(opts);
  return chunks.flatMap((c) => r.push(c)).map((e) => ('data' in e ? { ...e, data: Buffer.from(e.data).toString() } : e));
}

const STREAM = Buffer.concat([
  client_frame(0x1, 'hel', { fin: false }),
  client_frame(0x9, 'p1'),
  client_frame(0x0, 'lo ', { fin: false }),
  client_frame(0x0, 'wörld'),
  client_frame(0x1, 'x'.repeat(300)),
  client_frame(0xa, ''),
  close_frame(1000, 'bye'),
]);
const STREAM_EVENTS = [
  { type: 'ping', data: 'p1' },
  { type: 'text', text: 'hello wörld' },
  { type: 'text', text: 'x'.repeat(300) },
  { type: 'pong', data: '' },
  { type: 'close', code: 1000, reason: 'bye' },
];

describe('frames', () => {
  it('encode the three payload lengths unmasked', () => {
    assert.deepEqual([...encode(0x1, 'hi')], [0x81, 2, 0x68, 0x69]);
    const mid = encode(0x1, 'a'.repeat(300));
    assert.deepEqual([...mid.subarray(0, 4)], [0x81, 126, 1, 44]);
    const big = encode(0x1, 'a'.repeat(70_000));
    assert.equal(big[1], 127);
    assert.equal(Buffer.from(big).readBigUInt64BE(2), 70_000n);
    assert.equal(big.length, 70_010);
    assert.equal(encode(0x1, 'x', { fin: false })[0], 0x01);
  });

  it('read coalesced frames, fragments and an interleaved ping alike when split at every byte boundary', () => {
    assert.deepEqual(read([STREAM]), STREAM_EVENTS, 'all frames in one chunk');
    for (let i = 1; i < STREAM.length; i++) {
      assert.deepEqual(read([STREAM.subarray(0, i), STREAM.subarray(i)]), STREAM_EVENTS, `split at ${i}`);
    }
    assert.deepEqual(read([...STREAM].map((b) => Buffer.from([b]))), STREAM_EVENTS, 'one byte per chunk');
  });

  it('read a 64-bit length frame split anywhere in its header and body', () => {
    const text = 'é'.repeat(40_000);
    const f = client_frame(0x1, text);
    const cuts = [...Array(16).keys()].slice(1).concat([997, 30_011, f.length - 1]);
    for (const i of cuts) assert.deepEqual(read([f.subarray(0, i), f.subarray(i)]), [{ type: 'text', text }], `split at ${i}`);
  });

  const errors = [
    ['an unmasked frame', [client_frame(0x1, 'a', { mask: false })], 1002],
    ['reserved bits', [client_frame(0x1, 'a', { rsv: 0x40 })], 1002],
    ['an unknown opcode', [client_frame(0x3, 'a')], 1002],
    ['a fragmented ping', [client_frame(0x9, 'a', { fin: false })], 1002],
    ['a control frame over 125 bytes', [client_frame(0x9, 'a'.repeat(126))], 1002],
    ['a continuation with no message', [client_frame(0x0, 'a')], 1002],
    ['a new message inside a fragmented one', [client_frame(0x1, 'a', { fin: false }), client_frame(0x1, 'b')], 1002],
    ['a binary frame', [client_frame(0x2, 'a')], 1003],
    ['invalid UTF-8 text', [client_frame(0x1, Buffer.from([0xc3, 0x28]))], 1007],
    ['UTF-8 cut between fragments and never finished', [client_frame(0x1, Buffer.from([0xc3]), { fin: false }), client_frame(0x0, '')], 1007],
    ['a close payload of one byte', [client_frame(0x8, Buffer.from([3]))], 1002],
    ['a reserved close code', [close_frame(1005)], 1002],
    ['a message over max_message', [client_frame(0x1, 'a'.repeat(6), { fin: false }), client_frame(0x0, 'a'.repeat(6))], 1009],
  ];
  for (const [what, chunks, code] of errors) {
    it(`close ${code} on ${what}, and read nothing after`, () => {
      const r = new FrameReader({ max_message: 10 });
      const events = chunks.flatMap((c) => r.push(c));
      assert.deepEqual(events.map((e) => [e.type, e.code]), [['error', code]]);
      assert.deepEqual(r.push(client_frame(0x1, 'a')), []);
    });
  }

  it('accept UTF-8 split across fragments', () => {
    const e = read([client_frame(0x1, Buffer.from([0xc3]), { fin: false }), client_frame(0x0, Buffer.from([0xa9]))]);
    assert.deepEqual(e, [{ type: 'text', text: 'é' }]);
  });

  it('compute the accept key of RFC 6455 § 1.3', async () => {
    assert.equal(await accept_key('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
  });
});

const wait_close = (sock) => new Promise((r) => sock.on('close', r));

describe('the bridge with a real client', () => {
  it("serves node's WebSocket client: welcome, sub, tx, ready and a method's result", async () => {
    const s = await serve_hub();
    const c = client(s.url);
    await c.until((g) => g.length >= 1);
    assert.equal(c.got[0].type, 'welcome');
    c.send({ type: 'sub', id: 1, kind: 'board', key: 'b' });
    c.send({ type: 'method', id: 2, name: 'set', kind: 'board', key: 'b', params: { n: 1 }, version: null });
    await c.until((g) => g.some((m) => m.type === 'result'));
    assert.deepEqual(c.got.map((m) => m.type), ['welcome', 'ack', 'tx', 'ready', 'tx', 'result'], 'the method acked on receipt');
    c.ws.close(1000);
    assert.equal((await c.closed).code, 1000);
    await s.end();
  });

  it('carry a 64-bit length message both ways', async () => {
    const s = await serve_hub();
    const c = client(s.url);
    await c.open;
    const big = 'ü'.repeat(50_000);
    c.send({ type: 'method', id: 1, name: 'set', kind: 'board', key: 'b', params: { big }, version: null });
    c.send({ type: 'sub', id: 2, kind: 'board', key: 'b' });
    await c.until((g) => g.some((m) => m.type === 'ready'));
    assert.equal(c.got.find((m) => m.type === 'tx' && m.changes[0].data).changes[0].data.big, big);
    c.ws.close();
    await c.closed;
    await s.end();
  });

  it('refuse a bad handshake: 426 for another version, 400 without a key, 403 without an actor', async () => {
    const s = await serve_hub({ ws: { actor_of: (req) => (req.headers['x-actor'] ?? null) } });
    assert.match((await raw(s.port, { headers: { 'Sec-WebSocket-Version': '8', 'x-actor': 'a' } })).head, /^HTTP\/1.1 426/);
    assert.match((await raw(s.port, { headers: { 'Sec-WebSocket-Key': null, 'x-actor': 'a' } })).head, /^HTTP\/1.1 400/);
    assert.match((await raw(s.port)).head, /^HTTP\/1.1 403/);
    const ok = await raw(s.port, { headers: { 'x-actor': 'a' } });
    assert.match(ok.head, /^HTTP\/1.1 101[\s\S]*Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/);
    ok.sock.destroy();
    await s.end();
  });

  it('welcome each connection with the build its own upgrade names, when a later upgrade connects first', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const asked = [];
    // The first upgrade's build is still being looked up while the second is welcomed.
    const build_of = async (req) => {
      const build = new URL(req.url, 'http://x').searchParams.get('build');
      asked.push(build);
      if (build === 'b1') await gate;
      return build;
    };
    const s = await serve_hub({ ws: { build_of }, hub: { build: 'b0' } });
    const clients = [];
    try {
      const first = client(`${s.url}?build=b1`);
      clients.push(first);
      while (!asked.includes('b1')) await new Promise((r) => setTimeout(r, 1));
      const second = client(`${s.url}?build=b2`);
      clients.push(second);
      await second.until((g) => g.length >= 1);
      assert.deepEqual([second.got[0].build, first.got.length], ['b2', 0]);
      release();
      await first.until((g) => g.length >= 1);
      assert.deepEqual([first.got[0].build, s.hub.build], ['b1', 'b0']);
    } finally {
      release();
      await Promise.all(clients.map((c) => c.open.then(() => { c.ws.close(); return c.closed; })));
      await s.end();
    }
  });

  it('take a build_of that answers at once, and welcome with the hub\'s build when it names none or is left out', async () => {
    const build_of = (req) => new URL(req.url, 'http://x').searchParams.get('build');
    for (const [ws, query, build] of [[{ build_of }, '?build=b2', 'b2'], [{ build_of }, '', 'b0'], [{}, '?build=b2', 'b0']]) {
      const s = await serve_hub({ ws, hub: { build: 'b0' } });
      const c = client(s.url + query);
      try {
        await c.until((g) => g.length >= 1);
        assert.deepEqual([c.got[0].type, c.got[0].build, s.hub.build], ['welcome', build, 'b0']);
      } finally {
        c.ws.close();
        await c.closed;
        await s.end();
      }
    }
  });

  it('close 1002 on an unmasked frame and 1007 on a frame that is not a JSON message', async () => {
    const s = await serve_hub();
    for (const [frame, code] of [[client_frame(0x1, '{}', { mask: false }), 1002], [client_frame(0x1, '[1]'), 1007], [client_frame(0x1, 'nope'), 1007]]) {
      const r = await raw(s.port);
      const gone = wait_close(r.sock);
      r.sock.write(frame);
      await new Promise((ok) => setTimeout(ok, 30));
      const rest = r.rest();
      const close = rest.subarray(rest.lastIndexOf(0x88));
      assert.equal(close.readUInt16BE(2), code);
      r.sock.write(close_frame(code));
      await gone;
    }
    await s.end();
  });

  it('close a connection that sends an id it already has open, answering neither twice', async () => {
    const held = Promise.withResolvers();
    const s = await serve_hub({ actions: { board: { async hold() { await held.promise; } } } });
    const c = client(s.url);
    await c.open;
    c.send({ type: 'method', id: 1, name: 'hold', kind: 'board', key: 'b', params: {}, version: null });
    c.send({ type: 'method', id: 1, name: 'set', kind: 'board', key: 'b', params: { n: 9 }, version: null });
    const still_open = new Promise((r) => setTimeout(() => r({ code: 'still open after 1 s' }), 1000));
    assert.equal((await Promise.race([c.closed, still_open])).code, 1008);
    held.resolve();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(c.got.map((m) => m.type), ['welcome', 'ack'], 'the first acked on receipt, no answer for either');
    assert.equal(s.source.docs.get('board/b').data.n, 0, 'the duplicate never ran');
    await s.end();
  });

  it('keep a quiet connection that answers pings, and close one silent past silence_ms', async () => {
    const s = await serve_hub({ ws: { ping_ms: 20, silence_ms: 120 } });
    const c = client(s.url);
    await c.open;
    const r = await raw(s.port);
    const gone = wait_close(r.sock);
    await gone;
    await new Promise((ok) => setTimeout(ok, 200));
    assert.equal(c.ws.readyState, WebSocket.OPEN, 'pongs keep it');
    assert.ok(r.rest().includes(Buffer.from([0x89, 0])), 'the raw client was pinged');
    c.ws.close();
    await c.closed;
    await s.end();
  });
});

// Two things that both cut a body up, on two layers. A WebSocket message may arrive in fragments,
// which the framing joins: the protocol sees one message. A stream larger than a part is sent as
// several protocol messages (wire rule 20), each a whole WebSocket message within the limit.
describe('a stream over a real socket', () => {
  const LOG = { kind: 'log', key: 'l' };
  const items = Array.from({ length: 300 }, (_, i) => `line ${i} ${'x'.repeat(60)}`);
  const docs = [{ ...LOG, data: { name: 'build' }, stream: { id: 's1', items } }];
  const LIMIT = 4096;
  const serve = () => serve_hub({ docs, ws: { max_message: LIMIT }, hub: { part_bytes: LIMIT / 2 } });

  it('carries a body several times the message limit as messages each within it', async () => {
    const s = await serve();
    const c = client(s.url);
    const sizes = [];
    c.ws.addEventListener('message', (e) => sizes.push(Buffer.byteLength(e.data)));
    await c.open;
    c.send({ type: 'sub', id: 1, ...LOG });
    await c.until((g) => g.some((m) => m.type === 'ready'));
    const parts = c.got.filter((m) => m.type === 'tx').map((m) => m.changes[0].append);
    assert.ok(Buffer.byteLength(JSON.stringify(items)) > 4 * LIMIT, 'the body would not fit one message');
    assert.ok(parts.length > 8 && Math.max(...sizes) <= LIMIT, `${parts.length} parts, the largest message ${Math.max(...sizes)} bytes`);
    assert.deepEqual(parts.flatMap((p) => p.items), items);
    assert.equal(c.got.at(-1).type, 'ready', 'answered after the last part');
    c.ws.close();
    await c.closed;
    await s.end();
  });

  it('reads a request that came in WebSocket fragments as one message, and answers it in parts all the same', async () => {
    const s = await serve();
    const { sock, rest } = await raw(s.port);
    const sub = JSON.stringify({ type: 'sub', id: 1, ...LOG });
    sock.write(Buffer.concat([client_frame(0x1, sub.slice(0, 7), { fin: false }), client_frame(0x0, sub.slice(7, 20), { fin: false }), client_frame(0x0, sub.slice(20))]));
    // The server's frames are unmasked and whole messages: its lengths are read as they come.
    const messages = () => {
      const b = rest();
      const out = [];
      for (let at = 0; at + 2 <= b.length;) {
        const short = b[at + 1] & 0x7f;
        const head = short < 126 ? 2 : short === 126 ? 4 : 10;
        if (at + head > b.length) break;
        const len = short < 126 ? short : short === 126 ? b.readUInt16BE(at + 2) : Number(b.readBigUInt64BE(at + 2));
        if (at + head + len > b.length) break;
        if ((b[at] & 0x0f) === 0x1) { assert.ok(b[at] & 0x80, 'the hub sends no fragment'); out.push(JSON.parse(b.subarray(at + head, at + head + len).toString())); }
        at += head + len;
      }
      return out;
    };
    while (!messages().some((m) => m.type === 'ready')) await new Promise((r) => setTimeout(r, 2));
    const got = messages();
    assert.deepEqual([got[0].type, got.at(-1)], ['welcome', { type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 1 } }]);
    assert.deepEqual(got.filter((m) => m.type === 'tx').flatMap((m) => m.changes[0].append.items), items);
    sock.destroy();
    await s.end();
  });
});

describe('backpressure', () => {
  it("report a full buffer from send and resolve drained() on the socket's drain", async () => {
    const sock = Object.assign(new EventEmitter(), { writableLength: 0, destroyed: false, setNoDelay() {}, write() { this.writableLength = 10; return false; }, end() {}, destroy() {} });
    const ws = new WsSocket(sock, null, { ping_ms: 1e6 }).start();
    assert.equal(ws.send('x'), false);
    assert.equal(ws.buffered, 10);
    let done = false;
    const d = ws.drained().then(() => { done = true; });
    await Promise.resolve();
    assert.equal(done, false);
    sock.writableLength = 0;
    sock.emit('drain');
    await d;
    assert.equal(done, true);
    sock.emit('close');
  });
});

describe('a slow reader on a real socket', () => {
  it('is closed once its socket holds more than max_buffered unsent, while another client is sent the latest change', async () => {
    const MAX = 64 * 1024;
    const s = await serve_hub({ hub: { max_buffered: MAX }, ws: { close_ms: 50 } });
    const SUB = { type: 'sub', id: 1, kind: 'board', key: 'b' };
    const slow = await raw(s.port);
    slow.sock.write(client_frame(0x1, JSON.stringify(SUB)));
    const wait = async (pred, what) => { for (let i = 0; !pred(); i++) { assert.ok(i < 2000, what); await new Promise((r) => setTimeout(r, 1)); } };
    await wait(() => [...s.hub.conns][0]?.subs.has('board/b'), 'the slow client subscribed');
    const conn = [...s.hub.conns][0];
    const ws = [...s.link.sockets][0];
    slow.sock.pause(); // it reads nothing from here on
    const c = client(s.url);
    await c.open;
    c.send(SUB);
    await c.until((g) => g.some((m) => m.type === 'ready'));

    const pad = 'x'.repeat(256 * 1024);
    let n = 0;
    let most = 0;
    while (!conn.closed && n < 400) {
      s.source.commit([{ kind: 'board', key: 'b', patch: { n: ++n, pad } }]);
      most = Math.max(most, ws.buffered);
      await new Promise((r) => setImmediate(r));
    }
    assert.ok(conn.closed, `still open after ${n} changes of 256 KiB`);
    assert.equal(s.hub.conns.has(conn), false);
    assert.ok(most > MAX && most <= MAX + 2 * pad.length, `at most the bound and the message that passed it were unsent: ${most} bytes`);
    await c.until((g) => g.some((m) => m.type === 'tx' && m.changes[0].patch?.n === n));
    assert.equal(s.hub.conns.size, 1, 'the client that reads stays connected');
    slow.sock.resume();
    await new Promise((r) => { slow.sock.once('close', r); });
    await wait(() => s.link.sockets.size === 1, 'the slow socket is ended');
    c.ws.close();
    await c.closed;
    await s.end();
  });
});
