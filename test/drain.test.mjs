// The drain and the request accounting through real sockets (gad/hub-ws.mjs
// over gad/hub.mjs): `offline` with requests still in flight, the connection
// closing when its jobs are empty or at the deadline one second inside the
// bridge's own, every method acked on receipt, and every id answered exactly
// once or reported abandoned.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Refusal } from '../gad/hub.mjs';
import { until, within } from './support/link.mjs';
import { client, close_frame, raw, serve_hub } from './support/ws.mjs';

// @tt-exercises gad/memory-source.mjs

const ms = (n) => new Promise((r) => setTimeout(r, n));

function holding() {
  const held = Promise.withResolvers();
  let started = 0;
  const actions = { board: {
    async hold(params, tx) { started++; await held.promise; tx.set(this, { held: true }); return 'done'; },
    refuse() { throw new Refusal('denied', 'no'); },
    crash() { throw new Error('boom'); },
    unprintable() { throw Object.create(null); },
  } };
  return { held, actions, started: () => started };
}

describe('the drain', () => {
  it('say offline, finish a request in flight, refuse a late one, then close; an idle tab closes at once', async (t) => {
    const h = holding();
    const s = await serve_hub(t, { actions: h.actions });
    const a = client(s.url);
    const idle = client(s.url);
    await Promise.all([a.open, idle.open]);
    a.send({ type: 'sub', id: 1, kind: 'board', key: 'b' });
    a.send({ type: 'method', id: 2, name: 'hold', kind: 'board', key: 'b', params: {}, version: null });
    await until(h.started, 'the held action to start');

    const stopped = s.link.stop({ timeout: 5000 });
    await idle.until((g) => g.some((m) => m.type === 'offline'), 'offline during the drain');
    assert.equal((await idle.closed).code, 1001, 'no jobs: closed at once');
    await a.until((g) => g.some((m) => m.type === 'offline'), 'offline during the drain');
    assert.match((await raw(t, s.port)).head, /^HTTP\/1.1 503/, 'no new connection while stopping');

    a.send({ type: 'method', id: 3, name: 'set', kind: 'board', key: 'b', params: { n: 7 }, version: null });
    await a.until((g) => g.some((m) => m.type === 'result' && m.id === 3), 'the late request refusal');
    assert.equal(a.ws.readyState, WebSocket.OPEN, 'open while id 2 runs');
    h.held.resolve();
    const report = await within(stopped, 'the bridge to finish draining', 5500);
    const closed = await a.closed;

    assert.equal(closed.code, 1001);
    assert.deepEqual(report, { forced: [], destroyed: 0 });
    const answers = a.got.filter((m) => 'id' in m && m.type !== 'ack').map((m) => [m.id, m.type, m.error?.class ?? null]);
    assert.deepEqual(answers, [[1, 'ready', null], [3, 'result', 'transient'], [2, 'result', null]],
      'the late request is refused when it arrives, not behind the action still running');
    assert.deepEqual(a.got.filter((m) => m.type === 'ack').map((m) => m.id), [2, 3], 'each method acked on receipt, the late one too');
    const types = a.got.map((m) => m.type);
    assert.ok(types.indexOf('offline') < types.lastIndexOf('tx'), 'the held action committed after offline');
    assert.equal(s.source.docs.get('board/b').data.n, 0, 'the late request never ran');
    assert.equal(s.source.docs.get('board/b').data.held, true);
  });

  it('close at the hub deadline, one second inside the bridge, reporting the ids still open', async (t) => {
    const h = holding();
    const s = await serve_hub(t, { actions: h.actions });
    const a = client(s.url);
    await a.open;
    a.send({ type: 'method', id: 1, name: 'hold', kind: 'board', key: 'b', params: {}, version: null });
    a.send({ type: 'sub', id: 2, kind: 'board', key: 'b' });
    a.send({ type: 'method', id: 3, name: 'hold', kind: 'board', key: 'b', params: {}, version: null });
    await until(h.started, 'the held action to start');
    await a.until((g) => g.some((m) => m.type === 'ack' && m.id === 3) && g.some((m) => m.type === 'ready'), 'the third ack and subscription ready');
    const answered = () => a.got.filter((m) => 'id' in m && m.type !== 'ack').map((m) => [m.id, m.type]);
    assert.deepEqual(answered(), [[2, 'ready']], 'the sub behind the held action is answered: only the actions stay open');
    const t0 = Date.now();
    const report = await within(s.link.stop({ timeout: 1300 }), 'the forced drain report');
    const took = Date.now() - t0;
    assert.equal((await a.closed).code, 1001);
    assert.deepEqual(report.forced, [{ actor: 'anonymous', jobs: [1, 3] }]);
    assert.equal(report.destroyed, 0, 'the close handshake finished inside the bridge level');
    assert.ok(took >= 290 && took < 1300, `the hub level ended at ${took} ms, about 300`);
    h.held.resolve();
    await ms(10);
    assert.deepEqual(answered(), [[2, 'ready']], 'nothing answered after the forced close');
  });

  it('keep the bridge deadline for a hub already stopping with no deadline of its own', async (t) => {
    const h = holding();
    t.after(() => h.held.resolve());
    const s = await serve_hub(t, { actions: h.actions });
    const a = client(s.url);
    await a.open;
    a.send({ type: 'method', id: 1, name: 'hold', kind: 'board', key: 'b', params: {}, version: null });
    await until(h.started, 'the held action to start');
    const first = s.hub.stop();
    const report = await within(s.link.stop({ timeout: 1300 }), 'the forced drain report');
    assert.deepEqual(report, { forced: [{ actor: 'anonymous', jobs: [1] }], destroyed: 0 });
    assert.deepEqual(await within(first, 'the first stop'), { forced: report.forced });
    assert.equal((await a.closed).code, 1001);
  });

  it('resolve at once when no connection is open', async (t) => {
    const s = await serve_hub(t);
    assert.deepEqual(await within(s.link.stop({ timeout: 5000 }), 'the idle bridge to stop'), { forced: [], destroyed: 0 });
  });

  it('removes its listener and destroys a pending upgrade even if the hub stop throws', async (t) => {
    const entered = Promise.withResolvers();
    const s = await serve_hub(t, { ws: { actor_of: (req) => {
      if (req.headers.host === 'pending') { entered.resolve(); return new Promise(() => {}); }
      return 'ann';
    } } });
    const active = client(s.url);
    await active.until((got) => got.some((msg) => msg.type === 'welcome'), 'the active tab to be welcomed');
    const pending = assert.rejects(raw(t, s.port, { headers: { Host: 'pending' } }), /closed before|ECONNRESET/);
    await within(entered.promise, 'the pending upgrade to reach actor_of');
    t.mock.method(s.hub, 'stop', () => { throw new Error('hub stop failed'); });
    await assert.rejects(within(s.link.stop({ timeout: 1000 }), 'bridge shutdown'), /hub stop failed/);
    assert.equal(s.server.listenerCount('upgrade'), 0);
    await pending;
    await active.closed;
  });
});

describe('request accounting', () => {
  it('answer every id exactly once across successes, refusals, failures and unknown docs; presence is no job', async (t) => {
    const h = holding();
    const s = await serve_hub(t, { actions: h.actions });
    const a = client(s.url);
    await a.open;
    const sent = [
      { type: 'sub', id: 1, kind: 'board', key: 'b' },
      { type: 'sub', id: 2, kind: 'board', key: 'nope' },
      { type: 'viewed', kind: 'board', key: 'b' },
      { type: 'method', id: 3, name: 'refuse', kind: 'board', key: 'b', params: {}, version: null },
      { type: 'method', id: 4, name: 'crash', kind: 'board', key: 'b', params: {}, version: null },
      { type: 'method', id: 5, name: 'missing', kind: 'board', key: 'b', params: {}, version: null },
      { type: 'method', id: 6, name: 'set', kind: 'board', key: 'b', params: { n: 1 }, version: { ver_base: 'old', ver_g: 1 } },
      { type: 'flux', id: 7, kind: 'board', key: 'b', field: 'n', value: 2 },
      { type: 'flux', id: 8, kind: 'board', key: 'nope', field: 'n', value: 2 },
      { type: 'unflux', id: 9, kind: 'board', key: 'b', field: 'n' },
      { type: 'leaving', kind: 'board', key: 'b' },
      { type: 'unsub', id: 10, kind: 'board', key: 'b' },
      { type: 'method', id: 11, name: 'unprintable', kind: 'board', key: 'b', params: {}, version: null },
    ];
    for (const m of sent) a.send(m);
    await a.until((g) => g.filter((m) => 'id' in m && m.type !== 'ack').length >= 11, 'all eleven request answers');
    const ids = a.got.filter((m) => 'id' in m && m.type !== 'ack').map((m) => m.id);
    assert.deepEqual([...ids].sort((x, y) => x - y), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], 'each id once');
    const no_method = ids.filter((id) => ![3, 4, 5, 6, 11].includes(id));
    assert.deepEqual(no_method, [1, 2, 7, 8, 9, 10], 'what the hub answers by itself comes in the order sent; an action is answered when its owner is done');
    const err = (id) => a.got.find((m) => m.id === id && m.type !== 'ack').error?.class;
    assert.deepEqual([2, 3, 4, 5, 6, 8, 11].map(err), ['not_found', 'denied', 'internal', 'not_found', 'denied', 'not_found', 'internal']);
    const conn = [...s.hub.conns][0];
    assert.equal(conn.jobs.size, 0);
    a.ws.close();
    await a.closed;
  });

  it('abandon the open ids of a connection the tab closes, and answer none of them later', async (t) => {
    const h = holding();
    const s = await serve_hub(t, { actions: h.actions });
    const a = client(s.url);
    await a.open;
    a.send({ type: 'method', id: 1, name: 'hold', kind: 'board', key: 'b', params: {}, version: null });
    await until(h.started, 'the held action to start');
    const conn = [...s.hub.conns][0];
    a.ws.close();
    await a.closed;
    await until(() => conn.abandoned.length > 0, 'the closed connection to abandon its action');
    assert.deepEqual(conn.abandoned, [1]);
    h.held.resolve();
    await ms(10);
    assert.equal(conn.jobs.size, 0);
  });

  it('abandons jobs when the peer closes text I/O before the TCP socket ends', async (t) => {
    const h = holding();
    const ending = Promise.withResolvers();
    const socket = await serve_hub(t, { actions: h.actions, ws: { close_ms: 5000, end: ending.resolve } });
    const { sock } = await raw(t, socket.port);
    const conn = [...socket.hub.conns][0];
    conn.receive({ type: 'method', id: 1, name: 'hold', kind: 'board', key: 'b', params: {} });
    await until(h.started, 'the held action to start');
    sock.write(close_frame(1000));
    const server_socket = await within(ending.promise, 'the peer close frame to reach the server');
    assert.equal(server_socket.writableEnded, false);
    h.held.resolve();
    await socket.hub.flush();
    assert.deepEqual(conn.abandoned, [1]);
    server_socket.end();
  });
});
