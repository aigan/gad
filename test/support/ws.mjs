// Helpers for the WebSocket tests: client frames, a hub served on an
// ephemeral port, node's own WebSocket client and a raw TCP client.
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { attach } from '../../gad/hub-ws.mjs';
import { Hub, Source } from '../../gad/hub.mjs';
import { within } from './link.mjs';

/** A client frame, masked unless `mask: false`. */
export function client_frame(op, payload = '', { fin = true, mask = true, rsv = 0 } = {}) {
  const body = typeof payload === 'string' ? Buffer.from(payload) : Buffer.from(payload);
  const n = body.length;
  const head = n < 126 ? 2 : n < 0x10000 ? 4 : 10;
  const key = mask ? Buffer.from([0x37, 0xfa, 0x21, 0x3d]) : Buffer.alloc(0);
  const out = Buffer.alloc(head + key.length + n);
  out[0] = (fin ? 0x80 : 0) | rsv | op;
  out[1] = (mask ? 0x80 : 0) | (n < 126 ? n : n < 0x10000 ? 126 : 127);
  if (head === 4) out.writeUInt16BE(n, 2);
  if (head === 10) out.writeBigUInt64BE(BigInt(n), 2);
  key.copy(out, head);
  for (let i = 0; i < n; i++) out[head + key.length + i] = mask ? body[i] ^ key[i & 3] : body[i];
  return out;
}

export const close_frame = (code, reason = '') => {
  const r = Buffer.from(reason);
  const p = Buffer.alloc(2 + r.length);
  p.writeUInt16BE(code); r.copy(p, 2);
  return client_frame(0x8, p);
};

/** Owns the ephemeral listener and all its TCP connections, including upgrades, for this test. */
export async function listen(t, server) {
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  t.after(async () => {
    const closed = server.listening ? new Promise((resolve) => server.close(resolve)) : Promise.resolve();
    for (const socket of sockets) socket.destroy();
    await within(closed, 'the test HTTP server to close');
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await within(listening, 'the test HTTP server to listen');
}

/** A server on an ephemeral port with an auto hub over one source; `hub` are more options of the Hub. */
export async function serve_hub(t, { actions = {}, ws = {}, docs, hub: hub_opts = {} } = {}) {
  const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['board'], actions, authorize: { board: () => true }, docs: docs ?? [{ kind: 'board', key: 'b', data: { n: 0 } }] });
  const hub = new Hub({ ver_base: 'H', sources: [source], auto: true, ...hub_opts });
  const server = http.createServer((req, res) => res.end('plain'));
  const link = attach(server, hub, ws);
  await listen(t, server);
  const url = `ws://127.0.0.1:${server.address().port}/gad`;
  return { source, hub, server, link, url, port: server.address().port };
}

/** Node's own WebSocket client, collecting what it receives. */
export function client(url) {
  const ws = new WebSocket(url);
  const got = [];
  let opened = false;
  let failure;
  const waiters = new Set();
  const wake = () => { for (const check of waiters) check(); };
  ws.onopen = () => { opened = true; wake(); };
  ws.onmessage = (e) => {
    try { got.push(JSON.parse(e.data)); } catch (error) { failure = error; }
    wake();
  };
  ws.onerror = (e) => { failure = e.error ?? new Error('WebSocket error'); wake(); };
  const closed = new Promise((resolve) => {
    ws.onclose = ({ code, reason }) => {
      failure ??= new Error(`WebSocket closed (${code} ${reason})`);
      resolve({ code, reason });
      wake();
    };
  });
  async function wait(pred, what, ms) {
    const ready = Promise.withResolvers();
    const check = () => {
      try {
        const value = pred();
        if (value) ready.resolve(value);
        else if (failure) ready.reject(new Error(`waiting for ${what}: ${failure.message}`, { cause: failure }));
      } catch (error) { ready.reject(error); }
    };
    waiters.add(check);
    check();
    try { return await within(ready.promise, what, ms); }
    finally { waiters.delete(check); }
  }
  return {
    ws, got,
    until: (pred, what, ms) => wait(() => pred(got) && got, what, ms),
    get open() { return wait(() => opened, 'the WebSocket to open'); },
    get closed() { return within(closed, 'the WebSocket close frame'); },
    send: (m) => ws.send(JSON.stringify(m)),
  };
}

/** A raw TCP client that has completed the handshake; resolves to `{sock, data}`. */
export async function raw(t, port, { headers = {} } = {}) {
  const sock = net.connect(port, '127.0.0.1');
  t.after(() => sock.destroy());
  const closed = new Promise((resolve) => sock.once('close', resolve));
  const handshake = new Promise((resolve, reject) => {
    let data = Buffer.alloc(0);
    let done = false;
    sock.on('data', (c) => {
      data = Buffer.concat([data, c]);
      const end = data.indexOf('\r\n\r\n');
      if (!done && end >= 0) {
        done = true;
        const head = data.subarray(0, end).toString();
        resolve({
          sock, head, rest: () => data.subarray(end + 4),
          get closed() { return within(closed, 'the raw socket to close'); },
        });
      }
    });
    sock.on('error', reject);
    sock.once('close', () => { if (!done) reject(new Error('raw socket closed before the HTTP response headers')); });
    const h = { Host: 'x', Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13', ...headers };
    sock.write(`GET /gad HTTP/1.1\r\n${Object.entries(h).filter(([, v]) => v != null).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`);
  });
  try { return await within(handshake, 'the raw WebSocket handshake'); }
  catch (error) { sock.destroy(); throw error; }
}

