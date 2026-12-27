// @tt-about transport
// Binds a Gad hub to a node http server's WebSocket upgrades: each socket is
// one hub connection, each text frame one JSON message. `stop` gives the hub a
// deadline one second shorter than its own, leaves that last second to the
// sockets' close handshakes, and ends what is left at its own deadline.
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
  let empty = () => {};
  const check_empty = () => { if (!sockets.size && !pending.size) empty(); };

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
    let actor, device, build;
    try {
      actor = await actor_of(req);
      if (actor == null) return refuse(socket, 403, 'Forbidden');
      device = await device_of(req) ?? null;
      build = await build_of(req) ?? null;
    } catch (e) {
      // Nothing awaits this listener: answer here, and the socket's close takes it out of `pending`.
      console.error('gad hub:', e);
      return refuse(socket, 500, 'Internal Server Error');
    }
    const ws = await upgrade(req, socket, head, ws_opts);
    if (!ws) return;
    if (hub.stopping) { ws.start().close(1001, 'stopping'); return; }
    pending.delete(socket);
    sockets.add(ws);
    const conn = hub.connect({
      actor,
      device,
      build,
      send: (msg) => ws.send(JSON.stringify(msg)),
      on_close: (code, why) => ws.close(code, why),
      // The hub waits for this between the parts of a stream (wire rule 20), so a slow tab is not
      // sent a body faster than it reads one.
      drained: () => ws.drained(),
      // The hub closes a connection that holds more than its `max_buffered` unsent (1013), so a
      // tab that reads slower than its docs change cannot grow this socket's buffer without end.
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
     * Refuses new upgrades and stops the hub with `timeout - 1000` ms; at
     * `timeout` ends every socket still open. Resolves to the hub's report plus
     * `destroyed`, the sockets that had to be ended, those of upgrades still
     * pending among them.
     */
    async stop({ timeout = 10_000 } = {}) {
      const report = await hub.stop({ timeout: Math.max(0, timeout - 1000) });
      // The sockets' close handshakes get what remains of this level.
      if (sockets.size || pending.size) {
        await new Promise((resolve) => {
          // A timeout under that second left the hub none, so all of it is what remains.
          const t = setTimeout(resolve, Math.min(1000, timeout));
          t.unref();
          empty = () => { clearTimeout(t); resolve(); };
        });
      }
      const open = [...pending, ...[...sockets].map((ws) => ws.socket)];
      for (const socket of open) socket.destroy();
      server.off('upgrade', on_upgrade);
      return { ...report, destroyed: open.length };
    },
  };
}
