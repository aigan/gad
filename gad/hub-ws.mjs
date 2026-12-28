// @tt-about transport
// Binds a Gad hub to a node http server's WebSocket upgrades: each admitted
// socket is one hub connection, each text frame one JSON message. `stop` gives
// the hub a deadline one second shorter than its own, leaves that last second
// to the close handshakes, and ends any remaining sockets at its own deadline.
import { refuse, upgrade } from './ws.mjs';

/**
 * The parts of Node's `http.Server` and its requests used here, spelled out since gad/ names no Node module.
 * @typedef {import('./ws.mjs').IncomingMessage & {url: string}} Request
 * @typedef {object} Server
 * @property {(event: string, listener: (...args: any[]) => void) => unknown} on
 * @property {(event: string, listener: (...args: any[]) => void) => unknown} off
 * @typedef {import('./ws.mjs').WsOptions & {
 *   path?: string,
 *   actor_of?: (req: Request) => import('./hub-common.mjs').Actor | null | Promise<import('./hub-common.mjs').Actor | null>,
 *   device_of?: (req: Request) => string | null | Promise<string | null>,
 *   build_of?: (req: Request) => string | null | Promise<string | null>,
 * }} AttachOptions
 */

/**
 * Serves `hub` on `server`'s upgrades to `path`. `actor_of(req)` names the
 * connection's actor, or null to refuse it (403). `device_of(req)` names the
 * device it comes from, as a cookie's value, for a hub with a `SessionSource`
 * (gad/hub-session.mjs); by default no connection has one. `build_of(req)` names
 * the build this connection is served, which its `welcome` carries; null, or no
 * `build_of`, gives the hub's own. Name what the server serves on this upgrade,
 * never the build the page says it runs: a page of another build must reload.
 * Each of the three may be async; if one throws or rejects, the error is logged
 * and the connection refused (500). The other options are `WsSocket`'s. Returns
 * `{sockets, stop}`.
 * @param {Server} server
 * @param {import('./hub.mjs').Hub} hub
 * @param {AttachOptions} [options]
 */
export function attach(server, hub, { path = '/gad', actor_of = () => /** @type {import('./hub-common.mjs').Actor} */ ('anonymous'), device_of = () => null, build_of = () => null, ...ws_opts } = {}) {
  const sockets = /** @type {Set<import('./ws.mjs').WsSocket>} */ (new Set());
  // Upgrades not (yet) in `sockets`, such as one waiting for `actor_of`: `stop` ends these too.
  const pending = /** @type {Set<import('./ws.mjs').Socket>} */ (new Set());
  const empty = /** @type {Set<() => void>} */ (new Set());
  const check_empty = () => { if (!sockets.size && !pending.size) for (const done of empty) done(); };

  /**
   * @param {Request} req
   * @param {import('./ws.mjs').Socket} socket
   * @param {Uint8Array} head
   */
  const on_upgrade = async (req, socket, head) => {
    // A target such as `//` is no URL: it is not our path, and a throw here would go unhandled.
    if (!URL.canParse(req.url, 'http://x') || new URL(req.url, 'http://x').pathname !== path) return;
    socket.on('error', () => {});
    // Wire rule 13: a hub that has said `offline` welcomes no new connection, here and below.
    if (hub.stopping) return refuse(socket, 503, 'Service Unavailable');
    pending.add(socket);
    socket.once('close', () => { pending.delete(socket); check_empty(); });
    let actor, device, build, ws;
    try {
      actor = await actor_of(req);
      if (actor == null) return refuse(socket, 403, 'Forbidden');
      device = await device_of(req) ?? null;
      build = await build_of(req) ?? null;
      if (socket.destroyed) return;
      ws = await upgrade(req, socket, head, ws_opts);
    } catch (e) {
      // Nothing awaits this listener: answer here, and the socket's close takes it out of `pending`.
      console.error('gad hub:', e);
      return refuse(socket, 500, 'Internal Server Error');
    }
    if (!ws) return;
    if (hub.stopping) { ws.start().close(1001, 'stopping'); return; }
    pending.delete(socket);
    sockets.add(ws);
    const conn = hub.connect({
      actor,
      device,
      build,
      send: (msg) => {
        if (!ws.writable) throw new Error('WebSocket no longer accepts messages');
        ws.send(JSON.stringify(msg));
      },
      on_close: (code, why) => {
        try { ws.close(code, why); }
        catch (e) { ws.socket.destroy(); console.error('gad hub:', e); }
      },
      // The hub waits for this between the parts of a stream (wire rule 20), so a slow tab is not
      // sent a body faster than it reads one.
      drained: () => ws.drained(),
      // This counts both queues when a write hook keeps bytes before handing them to the socket.
      buffered: () => ws.buffered,
    });
    ws.on_message = (text) => {
      let msg;
      try { msg = JSON.parse(text); } catch { msg = null; }
      if (typeof msg?.type !== 'string') {
        hub.close(conn, { code: 1007, why: 'not a JSON message' });
        return;
      }
      conn.receive(msg);
      if (!hub.auto) hub.flush();
    };
    ws.on_closing = () => hub.close(conn);
    ws.on_control_write = () => conn.check_buffered();
    ws.on_close = () => {
      sockets.delete(ws);
      hub.close(conn);
      check_empty();
    };
    ws.start();
  };
  server.on('upgrade', on_upgrade);

  return {
    sockets,
    /**
     * Refuses new upgrades and sets the hub's deadline one second inside the bridge's.
     * `timeout` is a whole number of milliseconds from 1000 to 2147483647.
     * Stops listening for upgrades and ends every remaining socket by that deadline.
     * Resolves to the hub's report plus
     * `destroyed`, the sockets that had to be ended, those of upgrades still
     * pending among them.
     */
    async stop({ timeout = 10_000 } = {}) {
      if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 0x7fffffff) {
        throw new RangeError('bridge stop timeout must be an integer from 1000 to 2147483647 ms');
      }
      const deadline = Date.now() + timeout;
      // Own this deadline independently of the hub's report, including on failure.
      const closed = new Promise((resolve) => {
        const done = () => {
          clearTimeout(t);
          empty.delete(done);
          server.off('upgrade', on_upgrade);
          const open = [...pending, ...[...sockets].map((ws) => ws.socket)].filter((socket) => !socket.destroyed);
          for (const socket of open) socket.destroy();
          resolve(open.length);
        };
        const t = setTimeout(done, deadline - Date.now());
        t.unref();
        empty.add(done);
      });
      try {
        const report = hub.stop({ at: deadline - 1000 });
        check_empty();
        return { ...await report, destroyed: await closed };
      } finally {
        check_empty();
        await closed;
      }
    },
  };
}
