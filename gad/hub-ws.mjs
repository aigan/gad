// @tt-about transport
// Binds a Gad hub to a node http server's WebSocket upgrades: each socket is
// one hub connection, each text frame one JSON message.
import { MAX_TIMER_MS } from './wire.mjs';
import { refuse_upgrade, upgrade } from './ws.mjs';

// The part of `stop`'s timeout kept for the sockets' close handshakes.
const CLOSE_HANDSHAKE_MS = 1000;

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
 * @typedef {import('./hub.mjs').Hub} Hub
 * @typedef {import('./ws.mjs').WsSocket} WsSocket
 * @typedef {{actor: import('./hub-common.mjs').Actor, device: string | null, build: string | null}} Identity
 */

/**
 * Who an upgrade's connection is, or null when `actor_of` refuses it.
 * @param {Request} req
 * @param {Required<Pick<AttachOptions, 'actor_of' | 'device_of' | 'build_of'>>} options
 * @returns {Promise<Identity | null>}
 */
async function identify(req, { actor_of, device_of, build_of }) {
  const actor = await actor_of(req);
  if (actor == null) return null;
  const device = await device_of(req) ?? null;
  const build = await build_of(req) ?? null;
  return { actor, device, build };
}

/**
 * Makes `ws` one connection of `hub` and starts reading it. If `hub.connect`
 * throws, logs the error and closes the socket (1011).
 * @param {Hub} hub
 * @param {WsSocket} ws
 * @param {Identity} identity
 * @param {() => void} on_closed Called when the socket closes.
 */
function connect_socket(hub, ws, identity, on_closed) {
  let conn;
  try {
    conn = hub.connect({
      ...identity,
      send: (msg) => {
        if (!ws.writable) throw new Error('WebSocket no longer accepts messages');
        ws.send(JSON.stringify(msg));
      },
      on_close: (code, why) => {
        try { ws.close(code, why); }
        catch (e) { ws.socket.destroy(); console.error('gad hub:', e); }
      },
      drained: () => ws.drained(),
      buffered: () => ws.buffered,
    });
  } catch (e) {
    console.error('gad hub:', e);
    ws.on_close = on_closed;
    ws.start().close(1011, 'internal error');
    return;
  }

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
  ws.on_control_write = () => conn.close_if_slow();
  ws.on_close = () => {
    try { hub.close(conn); }
    finally { on_closed(); }
  };
  ws.start();
}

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
 * @param {Hub} hub
 * @param {AttachOptions} [options]
 */
export function attach(server, hub, { path = '/gad', actor_of = () => /** @type {import('./hub-common.mjs').Actor} */ ('anonymous'), device_of = () => null, build_of = () => null, ...ws_opts } = {}) {
  const sockets = /** @type {Set<WsSocket>} */ (new Set());
  // Upgrades not (yet) in `sockets`, such as one waiting for `actor_of`: `stop` ends these too.
  const pending = /** @type {Set<import('./ws.mjs').Socket>} */ (new Set());
  const on_no_sockets_left = /** @type {Set<() => void>} */ (new Set());
  const notify_if_no_sockets_left = () => { if (!sockets.size && !pending.size) for (const done of on_no_sockets_left) done(); };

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
    if (hub.stopping) return refuse_upgrade(socket, 503, 'Service Unavailable');

    pending.add(socket);
    socket.once('close', () => { pending.delete(socket); notify_if_no_sockets_left(); });

    let identity, ws;
    try {
      identity = await identify(req, { actor_of, device_of, build_of });
      if (identity === null) return refuse_upgrade(socket, 403, 'Forbidden');
      if (socket.destroyed) return;
      ws = await upgrade(req, socket, head, ws_opts);
    } catch (e) {
      // Nothing awaits this listener: answer here, and the socket's close takes it out of `pending`.
      console.error('gad hub:', e);
      return refuse_upgrade(socket, 500, 'Internal Server Error');
    }
    if (!ws) return;
    if (hub.stopping) { ws.start().close(1001, 'stopping'); return; }
    pending.delete(socket);
    sockets.add(ws);

    connect_socket(hub, ws, identity, () => {
      sockets.delete(ws);
      notify_if_no_sockets_left();
    });
  };
  server.on('upgrade', on_upgrade);

  return {
    sockets,
    /**
     * Refuses new upgrades and sets the hub's deadline one second inside the bridge's.
     * `timeout` is a whole number of milliseconds from `CLOSE_HANDSHAKE_MS` to `MAX_TIMER_MS`.
     * Stops listening for upgrades and ends every remaining socket by that deadline.
     * Resolves to the hub's report plus
     * `destroyed`, the sockets that had to be ended, those of upgrades still
     * pending among them.
     */
    async stop({ timeout = 10_000 } = {}) {
      if (!Number.isInteger(timeout) || timeout < CLOSE_HANDSHAKE_MS || timeout > MAX_TIMER_MS) {
        throw new RangeError(`bridge stop timeout must be an integer from ${CLOSE_HANDSHAKE_MS} to ${MAX_TIMER_MS} ms`);
      }
      const deadline = Date.now() + timeout;
      // Own this deadline independently of the hub's report, including on failure.
      const closed = /** @type {Promise<number>} */ (new Promise((resolve) => {
        const done = () => {
          clearTimeout(t);
          on_no_sockets_left.delete(done);
          server.off('upgrade', on_upgrade);
          const open = [...pending, ...[...sockets].map((ws) => ws.socket)].filter((socket) => !socket.destroyed);
          for (const socket of open) socket.destroy();
          resolve(open.length);
        };
        const t = setTimeout(done, deadline - Date.now());
        t.unref();
        on_no_sockets_left.add(done);
      }));
      try {
        const report = hub.stop({ deadline: deadline - CLOSE_HANDSHAKE_MS });
        notify_if_no_sockets_left();
        return { ...await report, destroyed: await closed };
      } finally {
        notify_if_no_sockets_left();
        await closed;
      }
    },
  };
}
