// Helpers for the WebSocket tests: client frames, a hub served on an
// ephemeral port, node's own WebSocket client and a raw TCP client.
import http from 'node:http';
import net from 'node:net';
import { attach } from '../../gad/hub-ws.mjs';
import { Hub, Source } from '../../gad/hub.mjs';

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

/** A server on an ephemeral port with an auto hub over one source; `hub` are more options of the Hub. */
export async function serve_hub({ actions = {}, ws = {}, docs, hub: hub_opts = {} } = {}) {
  const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, kinds: ['board'], actions, authorize: { board: () => true }, docs: docs ?? [{ kind: 'board', key: 'b', data: { n: 0 } }] });
  const hub = new Hub({ ver_base: 'H', sources: [source], auto: true, ...hub_opts });
  const server = http.createServer((req, res) => res.end('plain'));
  const link = attach(server, hub, ws);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `ws://127.0.0.1:${server.address().port}/gad`;
  return { source, hub, server, link, url, port: server.address().port, end: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

/** Node's own WebSocket client, collecting what it receives. */
export function client(url) {
  const ws = new WebSocket(url);
  const got = [];
  const waiters = [];
  ws.onmessage = (e) => { got.push(JSON.parse(e.data)); for (const w of waiters.splice(0)) w(); };
  const closed = new Promise((r) => { ws.onclose = (e) => r({ code: e.code, reason: e.reason }); });
  const until = async (pred) => { while (!pred(got)) await new Promise((r) => waiters.push(r)); return got; };
  const open = new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  return { ws, got, until, closed, open, send: (m) => ws.send(JSON.stringify(m)) };
}

/** A raw TCP client that has completed the handshake; resolves to `{sock, data}`. */
export function raw(port, { headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let data = Buffer.alloc(0);
    let done = false;
    sock.on('data', (c) => {
      data = Buffer.concat([data, c]);
      const end = data.indexOf('\r\n\r\n');
      if (!done && end >= 0) {
        done = true;
        const head = data.subarray(0, end).toString();
        const out = { sock, head, rest: () => data.subarray(end + 4) };
        resolve(out);
      }
    });
    sock.on('error', reject);
    const h = { Host: 'x', Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13', ...headers };
    sock.write(`GET /gad HTTP/1.1\r\n${Object.entries(h).filter(([, v]) => v != null).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`);
  });
}

