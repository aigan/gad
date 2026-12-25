// @tt-about transport
// Binds a Gad hub to a node http server's WebSocket upgrades: each socket is
// one hub connection, each text frame one JSON message. `stop` gives the hub a
// deadline one second shorter than its own, leaves that last second to the
// sockets' close handshakes, and ends what is left at its own deadline.
import { refuse, upgrade } from './ws.mjs';

/**
 * Serves `hub` on `server`'s upgrades to `path`. `actor_of(req)` names the
 * connection's actor, or null to refuse it (403). `device_of(req)` names the
 * device it comes from, as a cookie's value, for a hub with a `SessionSource`
 * (gad/hub-session.mjs); by default no connection has one. `build_of(req)` names
 * the build this connection is served, which its `welcome` carries; null, or no
 * `build_of`, gives the hub's own. Name what the server serves on this upgrade,
 * never the build the page says it runs: a page of another build must reload.
 * Each of the three may be async. The other options are `WsSocket`'s. Returns
 * `{sockets, stop}`.
 */
export function attach(server, hub, { path = '/gad', actor_of = () => 'anonymous', device_of = () => null, build_of = () => null, ...ws_opts } = {}) {
  const sockets = new Set();
  let stopping = false;
  let empty = () => {};

  const on_upgrade = async (req, socket, head) => {
    // A target such as `//` is no URL: it is not our path, and a throw here would go unhandled.
    if (!URL.canParse(req.url, 'http://x') || new URL(req.url, 'http://x').pathname !== path) return;
    socket.on('error', () => {});
    // Wire rule 13: a hub that has said `offline` welcomes no new connection, here and below.
    if (stopping || hub.stopping) return refuse(socket, 503, 'Service Unavailable');
    const actor = await actor_of(req);
    if (actor == null) return refuse(socket, 403, 'Forbidden');
    const device = await device_of(req) ?? null;
    const build = await build_of(req) ?? null;
    const ws = await upgrade(req, socket, head, ws_opts);
    if (!ws) return;
    if (stopping || hub.stopping) { ws.start().close(1001, 'stopping'); return; }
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
      if (!sockets.size) empty();
    };
    ws.start();
  };
  server.on('upgrade', on_upgrade);

  return {
    sockets,
    /**
     * Refuses new upgrades and stops the hub with `timeout - 1000` ms; at
     * `timeout` ends every socket still open. Resolves to the hub's report plus
     * `destroyed`, the sockets that had to be ended.
     */
    async stop({ timeout = 10_000 } = {}) {
      stopping = true;
      const report = await hub.stop({ timeout: Math.max(0, timeout - 1000) });
      // The sockets' close handshakes get what remains of this level.
      if (sockets.size) {
        await new Promise((resolve) => {
          // A timeout under that second left the hub none, so all of it is what remains.
          const t = setTimeout(resolve, Math.min(1000, timeout));
          t.unref();
          empty = () => { clearTimeout(t); resolve(); };
        });
      }
      const destroyed = sockets.size;
      for (const ws of [...sockets]) ws.socket.destroy();
      server.off('upgrade', on_upgrade);
      return { ...report, destroyed };
    },
  };
}
