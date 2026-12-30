// Gad's own WebSocket framing (gad/ws.mjs) and its hub bridge (gad/hub-ws.mjs):
// the frame codec, a client byte stream split at every boundary, the protocol
// errors and their close codes, the handshake, node's own WebSocket client
// against the bridge, the heartbeat and backpressure. The drain is in
// drain.test.mjs.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { describe, it } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { FrameReader, WsSocket, accept_key, close_payload, encode_frame, upgrade } from '../gad/ws.mjs';
import { until, within } from './support/link.mjs';
import { client, client_frame, close_frame, raw, serve_hub } from './support/ws.mjs';

// @tt-exercises gad/memory-source.mjs, gad/hub-stream.mjs

// The events of a reader fed `chunks`, with byte payloads as strings.
function read(chunks, opts) {
  const r = new FrameReader(opts);
  return chunks.flatMap((c) => r.push(c)).map((e) => ('data' in e ? { ...e, data: Buffer.from(e.data).toString() } : e));
}

// The JSON messages in `b`, the bytes a raw client was sent after the handshake. The server's
// frames are unmasked and whole messages: its lengths are read as they come.
function messages(b) {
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
    assert.deepEqual([...encode_frame(0x1, 'hi')], [0x81, 2, 0x68, 0x69]);
    const mid = encode_frame(0x1, 'a'.repeat(300));
    assert.deepEqual([...mid.subarray(0, 4)], [0x81, 126, 1, 44]);
    const big = encode_frame(0x1, 'a'.repeat(70_000));
    assert.equal(big[1], 127);
    assert.equal(Buffer.from(big).readBigUInt64BE(2), 70_000n);
    assert.equal(big.length, 70_010);
    assert.equal(encode_frame(0x1, 'x', { fin: false })[0], 0x01);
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
    ['a close reason that is not UTF-8', [client_frame(0x8, Buffer.from([0x03, 0xe8, 0xc3, 0x28]))], 1007],
    ['a 64-bit length with the high bit set', [Buffer.from([0x81, 0xff, 0x80, 0, 0, 0, 0, 0, 0, 0])], 1002],
    ['a short length encoded in 16 bits', [Buffer.from([0x81, 0xfe, 0, 125])], 1002],
    ['a 16-bit length encoded in 64 bits', [Buffer.from([0x81, 0xff, 0, 0, 0, 0, 0, 0, 0xff, 0xff])], 1002],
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

  it('report 1005 for a close frame with an empty payload', () => {
    assert.deepEqual(read([client_frame(0x8, '')]), [{ type: 'close', code: 1005, reason: '' }]);
  });

  it('requires an end hook when writes use a custom hook', () => {
    assert.throws(() => new WsSocket(null, null, { write: () => true }), /write hook needs an end hook/);
  });

  it('requires both the buffered and the drained hook, or neither', () => {
    for (const hooks of [{ buffered: () => 0 }, { drained: async () => {} }, { buffered: () => 0, drained: true }]) {
      assert.throws(() => new WsSocket(null, null, hooks), /needs both buffered and drained hooks/);
    }
  });

  it('accept the shortest payload of the 16-bit and the 64-bit length', () => {
    for (const text of ['a'.repeat(126), 'a'.repeat(65_536)]) {
      assert.deepEqual(read([client_frame(0x1, text)]), [{ type: 'text', text }], `${text.length} bytes`);
    }
  });

  it('accept UTF-8 split across fragments', () => {
    const e = read([client_frame(0x1, Buffer.from([0xc3]), { fin: false }), client_frame(0x0, Buffer.from([0xa9]))]);
    assert.deepEqual(e, [{ type: 'text', text: 'é' }]);
  });

  it('keep a leading U+FEFF in a text message and a close reason', () => {
    const sent = '\ufeffhi';
    assert.deepEqual(read([client_frame(0x1, sent), close_frame(1000, sent)]), [
      { type: 'text', text: sent },
      { type: 'close', code: 1000, reason: sent },
    ]);
  });

  it('cut a long close reason between characters', () => {
    assert.equal(new TextDecoder('utf-8', { fatal: true }).decode(close_payload(1000, 'é'.repeat(62)).subarray(2)), 'é'.repeat(61));
  });

  it('compute the accept key of RFC 6455 § 1.3', async () => {
    assert.equal(await accept_key('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
  });
});

describe('the bridge with a real client', () => {
  it("serves node's WebSocket client: welcome, sub, tx, ready and a method's result", async (t) => {
    const s = await serve_hub(t);
    const c = client(s.url);
    await c.until((g) => g.length >= 1, 'welcome');
    assert.equal(c.got[0].type, 'welcome');
    c.send({ type: 'sub', id: 1, kind: 'board', key: 'b' });
    c.send({ type: 'method', id: 2, name: 'set', kind: 'board', key: 'b', params: { n: 1 }, version: null });
    await c.until((g) => g.some((m) => m.type === 'result'), 'method result');
    assert.deepEqual(c.got.map((m) => m.type), ['welcome', 'ack', 'tx', 'ready', 'tx', 'result'], 'the method acked on receipt');
    c.ws.close(1000);
    assert.equal((await c.closed).code, 1000);
  });

  it('carry a 64-bit length message both ways', async (t) => {
    const s = await serve_hub(t);
    const c = client(s.url);
    await c.open;
    const big = 'ü'.repeat(50_000);
    c.send({ type: 'method', id: 1, name: 'set', kind: 'board', key: 'b', params: { big }, version: null });
    c.send({ type: 'sub', id: 2, kind: 'board', key: 'b' });
    await c.until((g) => g.some((m) => m.type === 'ready'), 'subscription ready');
    assert.equal(c.got.find((m) => m.type === 'tx' && m.changes[0].data).changes[0].data.big, big);
    c.ws.close();
    await c.closed;
  });

  it('refuse a bad handshake: 426 for another version, 400 without a key, 403 without an actor', async (t) => {
    const s = await serve_hub(t, { ws: { actor_of: (req) => (req.headers['x-actor'] ?? null) } });
    assert.match((await raw(t, s.port, { headers: { 'Sec-WebSocket-Version': '8', 'x-actor': 'a' } })).head, /^HTTP\/1.1 426/);
    assert.match((await raw(t, s.port, { headers: { 'Sec-WebSocket-Key': null, 'x-actor': 'a' } })).head, /^HTTP\/1.1 400/);
    assert.match((await raw(t, s.port)).head, /^HTTP\/1.1 403/);
    const ok = await raw(t, s.port, { headers: { 'x-actor': 'a' } });
    assert.match(ok.head, /^HTTP\/1.1 101[\s\S]*Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/);
    ok.sock.destroy();
  });

  it('refuse with 400 a request that is not a GET asking to upgrade to websocket with a base64 key', async () => {
    const good = { upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' };
    for (const [what, method, headers] of [['a POST', 'POST', good], ['another protocol', 'GET', { ...good, upgrade: 'h2c' }], ['no upgrade token', 'GET', { ...good, connection: 'keep-alive' }], ['a key that is not base64', 'GET', { ...good, 'sec-websocket-key': '!!!' }]]) {
      const written = [];
      const sock = { destroyed: false, end(text) { written.push(text); }, destroy() { this.destroyed = true; } };
      assert.equal(await upgrade({ method, headers }, sock, new Uint8Array(0)), null, what);
      assert.match(written.join(''), /^HTTP\/1.1 400/, what);
      assert.equal(sock.destroyed, true, what);
    }
  });

  it('resolve to null, writing nothing, when the socket is destroyed while the accept key is computed', async () => {
    const headers = { upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' };
    const written = [];
    const sock = { destroyed: false, write(bytes) { written.push(bytes); return true; }, end(text) { written.push(text); }, destroy() { this.destroyed = true; } };
    const upgraded = upgrade({ method: 'GET', headers }, sock, new Uint8Array(0));
    assert.equal(sock.destroyed, false, 'the request was not refused');
    sock.destroy();
    assert.equal(await upgraded, null);
    assert.deepEqual(written, []);
  });

  it('welcome each connection with the build its own upgrade names, when a later upgrade connects first', async (t) => {
    let release;
    const gate = new Promise((r) => { release = r; });
    t.after(release);
    const asked = [];
    // The first upgrade's build is still being looked up while the second is welcomed.
    const build_of = async (req) => {
      const build = new URL(req.url, 'http://x').searchParams.get('build');
      asked.push(build);
      if (build === 'b1') await gate;
      return build;
    };
    const s = await serve_hub(t, { ws: { build_of }, hub: { build: 'b0' } });
    const first = client(`${s.url}?build=b1`);
    await until(() => asked.includes('b1'), 'the first upgrade to request build b1');
    const second = client(`${s.url}?build=b2`);
    await second.until((g) => g.length >= 1, 'the second welcome');
    assert.deepEqual([second.got[0].build, first.got.length], ['b2', 0]);
    release();
    await first.until((g) => g.length >= 1, 'the first welcome');
    assert.deepEqual([first.got[0].build, s.hub.build], ['b1', 'b0']);
  });

  it('take a build_of that answers at once, and welcome with the hub\'s build when it names none or is left out', async (t) => {
    const build_of = (req) => new URL(req.url, 'http://x').searchParams.get('build');
    for (const [ws, query, build] of [[{ build_of }, '?build=b2', 'b2'], [{ build_of }, '', 'b0'], [{}, '?build=b2', 'b0']]) {
      const s = await serve_hub(t, { ws, hub: { build: 'b0' } });
      const c = client(s.url + query);
      await c.until((g) => g.length >= 1, 'welcome');
      assert.deepEqual([c.got[0].type, c.got[0].build, s.hub.build], ['welcome', build, 'b0']);
    }
  });

  it('close 1001 an upgrade still waiting for its actor when stop begins', async (t) => {
    const asked = Promise.withResolvers();
    const actor = Promise.withResolvers();
    t.after(() => actor.resolve('a'));
    const s = await serve_hub(t, { ws: { actor_of: () => { asked.resolve(); return actor.promise; } } });
    const pending = raw(t, s.port);
    await within(asked.promise, 'the upgrade to ask for its actor');
    const stopped = s.link.stop();
    actor.resolve('a');
    const r = await pending;
    assert.match(r.head, /^HTTP\/1.1 101/);
    const close = await until(() => r.rest().length >= 4 && r.rest(), 'the close frame');
    assert.deepEqual([close[0], close.readUInt16BE(2), close.subarray(4, 2 + close[1]).toString()], [0x88, 1001, 'stopping']);
    r.sock.write(close_frame(1001));
    await r.closed;
    assert.equal((await within(stopped, 'stop')).destroyed, 0);
  });

  it('refuse with 503, or close 1001 one waiting for its actor, an upgrade of a hub stopped by hub.stop() itself', async (t) => {
    const asked = Promise.withResolvers();
    const actor = Promise.withResolvers();
    t.after(() => actor.resolve('a'));
    const s = await serve_hub(t, { ws: { actor_of: () => { asked.resolve(); return actor.promise; } } });
    const pending = raw(t, s.port);
    await within(asked.promise, 'the upgrade to ask for its actor');
    await within(s.hub.stop(), 'the hub to stop');
    assert.match((await raw(t, s.port)).head, /^HTTP\/1.1 503/);
    actor.resolve('a');
    const r = await pending;
    assert.match(r.head, /^HTTP\/1.1 101/);
    const close = await until(() => r.rest().length >= 4 && r.rest(), 'the close frame');
    assert.deepEqual([close[0], close.readUInt16BE(2)], [0x88, 1001]);
    r.sock.write(close_frame(1001));
    await r.closed;
  });

  it('serve a request over a hub that does not flush on its own', async (t) => {
    const s = await serve_hub(t, { hub: { auto: false } });
    const c = client(s.url);
    await c.open;
    c.send({ type: 'sub', id: 1, kind: 'board', key: 'b' });
    await c.until((g) => g.some((m) => m.type === 'ready'), 'subscription ready');
    assert.deepEqual(c.got.map((m) => m.type), ['welcome', 'tx', 'ready']);
    c.ws.close();
    await c.closed;
  });

  it('keep serving after a peer resets its connection while its actor is looked up', async (t) => {
    const asked = Promise.withResolvers();
    const actor = Promise.withResolvers();
    t.after(() => actor.resolve('a'));
    const s = await serve_hub(t, { ws: { actor_of: () => { asked.resolve(); return actor.promise; } } });
    const accepted = Promise.withResolvers();
    // Not `once` of node:events, which would listen for the socket's error itself.
    s.server.once('connection', (socket) => socket.once('close', accepted.resolve));
    const sock = net.connect(s.port, '127.0.0.1');
    t.after(() => sock.destroy());
    sock.write('GET /gad HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
    await within(asked.promise, 'the upgrade to ask for its actor');
    sock.resetAndDestroy();
    actor.resolve('a');
    await within(accepted.promise, "the server's end of the reset connection to close");
    const c = client(s.url);
    await c.until((g) => g.length >= 1, 'welcome');
    c.ws.close();
    await c.closed;
  });

  it('close 1002 on an unmasked frame and 1007 on a frame that is not a JSON message', async (t) => {
    const s = await serve_hub(t, { ws: { close_ms: 100 } });
    for (const [frame, code] of [[client_frame(0x1, '{}', { mask: false }), 1002], [client_frame(0x1, '[1]'), 1007], [client_frame(0x1, 'nope'), 1007]]) {
      const r = await raw(t, s.port);
      r.sock.write(frame);
      const close = await until(() => {
        const rest = r.rest();
        const at = rest.lastIndexOf(0x88);
        return at >= 0 && rest.length >= at + 4 && rest.subarray(at);
      }, 'the server close frame and status code');
      assert.equal(close.readUInt16BE(2), code);
      r.sock.write(close_frame(code));
      await r.closed;
    }
  });

  it('drop a connection, logging the failed write, when the hub sends on a socket destroyed but not yet closed', async (t) => {
    const logged = t.mock.method(console, 'error', () => {});
    const s = await serve_hub(t);
    const r = await raw(t, s.port);
    r.sock.write(client_frame(0x1, JSON.stringify({ type: 'sub', id: 1, kind: 'board', key: 'b' })));
    await until(() => r.rest().includes('"type":"ready"'), 'subscription ready');
    const [ws] = s.link.sockets;
    ws.socket.destroy();
    s.source.commit([{ kind: 'board', key: 'b', patch: { n: 1 } }]);
    s.hub.flush();
    await until(() => logged.mock.callCount(), 'the failed write to be logged');
    assert.equal(logged.mock.calls[0].arguments[1].message, 'WebSocket no longer accepts messages');
    assert.equal(s.hub.conns.size, 0);
  });

  it('destroy the socket and log the error when writing the close frame throws', async (t) => {
    const logged = t.mock.method(console, 'error', () => {});
    const failure = new Error('close write failed');
    const s = await serve_hub(t, { ws: {
      write(socket, bytes) {
        if (bytes[0] === 0x88) throw failure;
        return socket.write(bytes);
      },
      end: (socket) => socket.end(),
    } });
    const r = await raw(t, s.port);
    const [ws] = s.link.sockets;
    r.sock.write(client_frame(0x1, 'nope'));
    await r.closed;
    assert.equal(ws.socket.destroyed, true);
    assert.equal(logged.mock.calls.at(-1).arguments[1], failure);
  });

  it('close a connection that sends an id it already has open, answering neither twice', async (t) => {
    const held = Promise.withResolvers();
    const s = await serve_hub(t, { actions: { board: { async hold() { await held.promise; } } } });
    const c = client(s.url);
    await c.open;
    c.send({ type: 'method', id: 1, name: 'hold', kind: 'board', key: 'b', params: {}, version: null });
    c.send({ type: 'method', id: 1, name: 'set', kind: 'board', key: 'b', params: { n: 9 }, version: null });
    assert.equal((await c.closed).code, 1008);
    held.resolve();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(c.got.map((m) => m.type), ['welcome', 'ack'], 'the first acked on receipt, no answer for either');
    assert.equal(s.source.docs.get('board/b').data.n, 0, 'the duplicate never ran');
  });

  it('keep a quiet connection that answers pings, and close one silent past silence_ms', async (t) => {
    const s = await serve_hub(t, { ws: { ping_ms: 20, silence_ms: 120 } });
    const c = client(s.url);
    await c.open;
    const r = await raw(t, s.port);
    await r.closed;
    await new Promise((ok) => setTimeout(ok, 200));
    assert.equal(c.ws.readyState, WebSocket.OPEN, 'pongs keep it');
    assert.ok(r.rest().includes(Buffer.from([0x89, 0])), 'the raw client was pinged');
    c.ws.close();
    await c.closed;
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
  const serve = (t) => serve_hub(t, { docs, ws: { max_message: LIMIT }, hub: { part_bytes: LIMIT / 2 } });

  it('carries a body several times the message limit as messages each within it', async (t) => {
    const s = await serve(t);
    const c = client(s.url);
    const sizes = [];
    c.ws.addEventListener('message', (e) => sizes.push(Buffer.byteLength(e.data)));
    await c.open;
    c.send({ type: 'sub', id: 1, ...LOG });
    await c.until((g) => g.some((m) => m.type === 'ready'), 'subscription ready');
    const parts = c.got.filter((m) => m.type === 'tx').map((m) => m.changes[0].append);
    assert.ok(Buffer.byteLength(JSON.stringify(items)) > 4 * LIMIT, 'the body would not fit one message');
    assert.ok(parts.length > 8 && Math.max(...sizes) <= LIMIT, `${parts.length} parts, the largest message ${Math.max(...sizes)} bytes`);
    assert.deepEqual(parts.flatMap((p) => p.items), items);
    assert.equal(c.got.at(-1).type, 'ready', 'answered after the last part');
    c.ws.close();
    await c.closed;
  });

  it('reads a request that came in WebSocket fragments as one message, and answers it in parts all the same', async (t) => {
    const s = await serve(t);
    const { sock, rest } = await raw(t, s.port);
    const sub = JSON.stringify({ type: 'sub', id: 1, ...LOG });
    sock.write(Buffer.concat([client_frame(0x1, sub.slice(0, 7), { fin: false }), client_frame(0x0, sub.slice(7, 20), { fin: false }), client_frame(0x0, sub.slice(20))]));
    await until(() => messages(rest()).some((m) => m.type === 'ready'), 'the fragmented subscription to become ready');
    const got = messages(rest());
    assert.deepEqual([got[0].type, got.at(-1)], ['welcome', { type: 'ready', id: 1, version: { ver_base: 'A', ver_g: 1 } }]);
    assert.deepEqual(got.filter((m) => m.type === 'tx').flatMap((m) => m.changes[0].append.items), items);
    sock.destroy();
  });
});

describe('backpressure', () => {
  it('counts queued hook bytes and waits for both the hook and the raw socket', async () => {
    const sock = Object.assign(new EventEmitter(), { writableLength: 0, writableNeedDrain: true,
      write(bytes) { this.writableLength += bytes.length; return false; } });
    const forwarded = Promise.withResolvers();
    let queued;
    const ws = new WsSocket(sock, null, {
      write(_socket, bytes) { queued = bytes; return false; },
      end() {},
      buffered: () => queued?.length ?? 0,
      drained: () => forwarded.promise,
    });
    assert.equal(ws.send('x'), false);
    assert.equal(ws.buffered, 3);
    let done = false;
    const wait = ws.drained().then(() => { done = true; });
    await setImmediate();
    assert.equal(done, false);
    sock.write(queued);
    queued = undefined;
    forwarded.resolve();
    await setImmediate();
    assert.deepEqual([done, ws.buffered], [false, 3]);
    sock.writableLength = 0;
    sock.emit('drain');
    await within(wait, 'both buffers to drain');
  });

  it("report a full buffer from send and resolve drained() on the socket's drain", async () => {
    const sock = Object.assign(new EventEmitter(), { writableLength: 0, writableNeedDrain: true, destroyed: false, setNoDelay() {}, write() { this.writableLength = 10; return false; }, end() {}, destroy() {} });
    const ws = new WsSocket(sock, null, { ping_ms: 1e6 }).start();
    assert.equal(ws.send('x'), false);
    assert.equal(ws.buffered, 10);
    let done = false;
    const d = ws.drained().then(() => { done = true; });
    await Promise.resolve();
    assert.equal(done, false);
    sock.writableLength = 0;
    sock.emit('drain');
    await within(d, 'the socket drain');
    assert.equal(done, true);
    sock.emit('close');
  });

  it('resolve drained() when unsent bytes flush under the mark, where no drain follows', async () => {
    let flushed;
    const sock = Object.assign(new EventEmitter(), { writableLength: 1000, writableNeedDrain: false, writableEnded: false, write(_bytes, cb) { flushed = cb; return true; } });
    const d = new WsSocket(sock, null).drained();
    sock.writableLength = 0;
    flushed?.();
    await within(d, 'the pending writes to flush');
  });

  it('write no frame once the socket was ended, by its own end or a given one', () => {
    for (const own of [true, false]) {
      const written = [];
      const sock = Object.assign(new EventEmitter(), { writableEnded: false, destroyed: false, write(bytes) { written.push(bytes); return true; }, end() { this.writableEnded = true; } });
      // A given `end` may end the socket later, so `writableEnded` does not tell yet.
      const ws = new WsSocket(sock, null, own ? { ping_ms: 1e6 } : { ping_ms: 1e6, end: () => {} }).start();
      sock.emit('end');
      assert.equal(ws.send('x'), false);
      ws.close();
      assert.deepEqual(written, [], own ? 'socket.end' : 'a given end');
      sock.emit('close');
    }
  });

  // A socket whose `close` event follows only `destroy()`, as one with a peer that keeps TCP open.
  const lingering = () => {
    const sock = Object.assign(new EventEmitter(), { writableEnded: false, destroyed: false, write() { return true; }, end() { this.writableEnded = true; }, destroy() { this.destroyed = true; this.emit('close'); } });
    return sock;
  };
  const closes = (ws) => {
    const got = [];
    ws.on_close = (code, reason) => got.push([code, reason]);
    return got;
  };

  it('report 1006 when close() comes after the socket was ended with no close frame', () => {
    const sock = lingering();
    const ws = new WsSocket(sock, null, { ping_ms: 1e6 });
    const got = closes(ws);
    ws.start();
    sock.emit('end');
    ws.close();
    sock.emit('close');
    assert.deepEqual(got, [[1006, '']]);
  });

  it('keep the recorded code when close() comes on a destroyed or already ended socket', () => {
    for (const state of ['destroyed', 'writableEnded']) {
      const sock = lingering();
      const ws = new WsSocket(sock, null, { ping_ms: 1e6 });
      const got = closes(ws);
      ws.start();
      sock[state] = true; // the `close` event has not arrived yet
      ws.close();
      sock.emit('close');
      assert.deepEqual(got, [[1006, '']], state);
    }
  });

  // A lingering socket that records what is written to it.
  const recording = () => {
    const written = [];
    const sock = Object.assign(lingering(), { write(bytes) { written.push(bytes); return true; } });
    return { sock, written };
  };

  it('read the frames that came with the upgrade request, before those that follow', () => {
    const sock = lingering();
    const split = client_frame(0x1, 'split');
    const ws = new WsSocket(sock, Buffer.concat([client_frame(0x1, 'early'), split.subarray(0, 4)]), { ping_ms: 1e6 });
    const got = [];
    ws.on_message = (text) => got.push(text);
    ws.start();
    assert.deepEqual(got, ['early']);
    sock.emit('data', split.subarray(4));
    assert.deepEqual(got, ['early', 'split']);
    sock.emit('close');
  });

  it('send nothing after close() while the socket is still open', () => {
    const { sock, written } = recording();
    const ws = new WsSocket(sock, null, { ping_ms: 1e6 }).start();
    ws.close(1000);
    assert.equal(ws.send('x'), false);
    assert.deepEqual(written, [encode_frame(0x8, close_payload(1000))]);
    sock.emit('close');
  });

  it("drop a text frame after close(), and end on the peer's close reply without a second close frame or its code", () => {
    const { sock, written } = recording();
    const ws = new WsSocket(sock, null, { ping_ms: 1e6 });
    const got = closes(ws);
    const texts = [];
    ws.on_message = (text) => texts.push(text);
    ws.start();
    ws.close(1013, 'busy');
    sock.emit('data', client_frame(0x1, 'late'));
    sock.emit('data', client_frame(0x9, 'p')); // no pong follows a close frame
    assert.deepEqual(texts, []);
    assert.equal(sock.writableEnded, false, "the socket waits for the peer's close");
    sock.emit('data', close_frame(1000, 'bye'));
    assert.equal(sock.writableEnded, true);
    assert.deepEqual(written, [encode_frame(0x8, close_payload(1013, 'busy'))]);
    sock.emit('close');
    assert.deepEqual(got, [[1013, 'busy']]);
  });

  it('start closing on a socket error, and report 1006 once the socket closes', () => {
    const { sock, written } = recording();
    const ws = new WsSocket(sock, null, { ping_ms: 1e6 });
    const got = closes(ws);
    let closing = 0;
    ws.on_closing = () => { closing++; };
    ws.start();
    sock.emit('error', new Error('reset'));
    assert.equal(closing, 1);
    assert.equal(ws.send('x'), false);
    assert.deepEqual(written, []);
    sock.emit('close');
    assert.deepEqual(got, [[1006, '']]);
  });

  it('start closing once when the peer ends TCP with no close frame, before the socket closes', () => {
    const sock = lingering();
    const ws = new WsSocket(sock, null, { ping_ms: 1e6 });
    let closing = 0;
    ws.on_closing = () => { closing++; };
    ws.start();
    sock.emit('end');
    assert.equal(closing, 1);
    sock.emit('close');
    assert.equal(closing, 1);
  });

  it('send no ping once close() has sent its close frame', async () => {
    const { sock, written } = recording();
    const ws = new WsSocket(sock, null, { ping_ms: 5 }).start();
    ws.close(1000);
    await new Promise((ok) => setTimeout(ok, 30));
    assert.deepEqual(written, [encode_frame(0x8, close_payload(1000))]);
    sock.emit('close');
  });

  it("end the socket once when its end follows the peer's close frame", () => {
    const sock = lingering();
    let ends = 0;
    new WsSocket(sock, null, { ping_ms: 1e6, end: () => { ends++; } }).start();
    sock.emit('data', close_frame(1000));
    sock.emit('end');
    assert.equal(ends, 1);
    sock.emit('close');
  });

  it('reject drained() and drop its listeners when the drained hook rejects or throws', async () => {
    const hooks = [async () => { throw new Error('gone'); }, () => { throw new Error('gone'); }];
    for (const drained of hooks) {
      const sock = Object.assign(new EventEmitter(), { writableLength: 0, destroyed: false });
      const ws = new WsSocket(sock, null, { buffered: () => 1, drained });
      await within(assert.rejects(ws.drained(), /gone/), 'the hook failure');
      assert.deepEqual([sock.listenerCount('close'), sock.listenerCount('drain')], [0, 0]);
    }
  });

  it('answer a ping with its payload, and a close with no code with an empty close frame', () => {
    const { sock, written } = recording();
    const ws = new WsSocket(sock, null, { ping_ms: 1e6 });
    const got = closes(ws);
    ws.start();
    sock.emit('data', client_frame(0x9, 'p'));
    assert.deepEqual(written, [encode_frame(0xa, 'p')]);
    sock.emit('data', client_frame(0x8, ''));
    assert.deepEqual(written.slice(1), [encode_frame(0x8)]);
    sock.emit('close');
    assert.deepEqual(got, [[1005, '']]);
  });

  it('resolve drained() when the socket closes with bytes unsent, writing nothing once it has ended', async () => {
    for (const ended of [false, true]) {
      const written = [];
      const sock = Object.assign(new EventEmitter(), { writableLength: 10, writableNeedDrain: !ended, writableEnded: ended, write(bytes) { written.push(bytes); return true; } });
      let done = false;
      const d = new WsSocket(sock, null).drained().then(() => { done = true; });
      await Promise.resolve();
      assert.equal(done, false);
      sock.emit('close');
      await within(d, 'the socket close');
      assert.deepEqual(written, []);
    }
  });

  it('report a silent peer as 1006 with the reason, ending text I/O before the socket closes', async () => {
    const sock = lingering();
    const ws = new WsSocket(sock, null, { ping_ms: 5, silence_ms: 10 });
    const got = closes(ws);
    let closing = 0;
    ws.on_closing = () => { closing++; };
    ws.start();
    await until(() => sock.destroyed, 'the silent socket to be destroyed');
    assert.equal(closing, 1);
    assert.deepEqual(got, [[1006, 'silent']]);
  });

  it('resolve drained() at once on a destroyed socket with bytes unsent', async () => {
    // Its `close` event may already have been emitted, so none follows.
    const sock = Object.assign(new EventEmitter(), { writableLength: 10, destroyed: true });
    await within(new WsSocket(sock, null).drained(), 'the destroyed socket');
    assert.deepEqual([sock.listenerCount('close'), sock.listenerCount('drain')], [0, 0]);
  });

  it("report the peer's close code when the peer keeps TCP open and silent", async () => {
    // The close wait ends before the silence limit, then after it.
    for (const [close_ms, silence_ms] of [[10, 1e6], [100, 10]]) {
      const sock = lingering();
      const ws = new WsSocket(sock, null, { ping_ms: 5, silence_ms, close_ms });
      const got = closes(ws);
      ws.start();
      sock.emit('data', close_frame(1000, 'bye'));
      await until(() => sock.destroyed, 'the socket to be destroyed');
      assert.deepEqual(got, [[1000, 'bye']], `close_ms ${close_ms}, silence_ms ${silence_ms}`);
    }
  });
});

describe('a slow reader on a real socket', () => {
  it('closes with 1013 when a pong passes max_buffered', async (t) => {
    const s = await serve_hub(t, { hub: { max_buffered: 100 }, ws: {
      write(socket, bytes) {
        if (bytes[0] === 0x8a) socket.cork();
        const written = socket.write(bytes);
        if (bytes[0] === 0x88) socket.uncork();
        return written;
      },
      end: (socket) => socket.end(),
    } });
    const peer = await raw(t, s.port);
    peer.sock.write(client_frame(0x9, 'p'.repeat(125)));
    const close = encode_frame(0x8, close_payload(1013, 'slow reader'));
    await until(() => peer.rest().includes(close), 'the slow reader close frame');
    assert.equal(s.hub.conns.size, 0);
  });

  it('is sent a stream no faster than it reads it, so one far over max_buffered reaches it whole', async (t) => {
    const MAX = 256 * 1024;
    const LOG = { kind: 'log', key: 'l' };
    // 16 MiB: more than the kernel holds for a client that reads nothing.
    const items = Array.from({ length: 512 }, (_, i) => `line ${i} ${'x'.repeat(32 * 1024)}`);
    const docs = [{ ...LOG, data: { name: 'build' }, stream: { id: 's1', items } }];
    const s = await serve_hub(t, { docs, hub: { max_buffered: MAX, part_bytes: 64 * 1024 } });
    const slow = await raw(t, s.port);
    const [conn] = s.hub.conns;
    const [ws] = s.link.sockets;
    slow.sock.pause(); // it reads nothing from here on
    slow.sock.write(client_frame(0x1, JSON.stringify({ type: 'sub', id: 1, ...LOG })));
    await until(() => conn.closed || ws.buffered > 0, 'the socket to hold unsent bytes');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(conn.closed, false, 'still open while it reads nothing');
    assert.ok(ws.buffered > 0 && ws.buffered <= MAX, `the hub waits with ${ws.buffered} bytes unsent`);

    slow.sock.resume();
    await until(() => slow.rest().subarray(-200).includes('"type":"ready"'), 'the subscription to become ready', 10_000);
    const got = messages(slow.rest());
    assert.deepEqual(got.filter((m) => m.type === 'tx').flatMap((m) => m.changes[0].append.items), items);
    assert.equal(got.at(-1).type, 'ready', 'answered after the last part');
    assert.equal(conn.closed, false);
    slow.sock.destroy();
  });

  it('is closed once its socket holds more than max_buffered unsent, while another client is sent the latest change', async (t) => {
    const MAX = 64 * 1024;
    const s = await serve_hub(t, { hub: { max_buffered: MAX }, ws: { close_ms: 50 } });
    const SUB = { type: 'sub', id: 1, kind: 'board', key: 'b' };
    const slow = await raw(t, s.port);
    slow.sock.write(client_frame(0x1, JSON.stringify(SUB)));
    await until(() => [...s.hub.conns][0]?.subs.has('board/b'), 'the slow client subscribed');
    const conn = [...s.hub.conns][0];
    const ws = [...s.link.sockets][0];
    const [{ connection: slow_number }] = s.hub.demand('board', 'b');
    slow.sock.pause(); // it reads nothing from here on
    const c = client(s.url);
    await c.open;
    c.send(SUB);
    await c.until((g) => g.some((m) => m.type === 'ready'), 'subscription ready');

    const pad = 'x'.repeat(256 * 1024);
    let n = 0;
    let most = 0;
    while (!conn.closed && n < 400) {
      s.source.commit([{ kind: 'board', key: 'b', patch: { n: ++n, pad } }]);
      most = Math.max(most, ws.buffered);
      await setImmediate();
    }
    assert.ok(conn.closed, `still open after ${n} changes of 256 KiB`);
    assert.ok(most > MAX && most <= MAX + 2 * pad.length, `at most the bound and the message that passed it were unsent: ${most} bytes`);
    await c.until((g) => g.some((m) => m.type === 'tx' && m.changes[0].patch?.n === n), 'the latest patch at the reading client');
    const holders = s.hub.demand('board', 'b').map((h) => h.connection);
    assert.deepEqual([holders.length, holders.includes(slow_number)], [1, false], 'the client that reads stays connected, the slow one is gone');
    slow.sock.resume();
    await slow.closed;
    await until(() => s.link.sockets.size === 1, 'the slow socket is ended');
    c.ws.close();
    await c.closed;
  });
});
