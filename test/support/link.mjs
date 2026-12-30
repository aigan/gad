// Transports for the link tests: a scripted one the test speaks the hub's half
// of, and an in-memory one to a gad/hub.mjs Hub, delivering asynchronously as a
// socket would.
import { parse_wire_id } from '../../gad/wire.mjs';

/** A transport whose connections the test drives: `conns[i].sent`, `.deliver(msg)`, `.close()`. */
export function scripted() {
  const conns = [];
  const transport = ({ on_message, on_close }) => {
    const conn = {
      sent: [], closed: false,
      deliver: (msg) => on_message(JSON.parse(JSON.stringify(msg))),
      close: (e = { code: 1006 }) => { if (!conn.closed) { conn.closed = true; on_close(e); } },
    };
    conns.push(conn);
    return { send: (msg) => conn.sent.push(JSON.parse(JSON.stringify(msg))), close: () => { conn.closed = true; } };
  };
  return { transport, conns };
}

/**
 * A transport to whichever hub `hub()` returns at connect time, as `actor`, on `device` when given;
 * `buffered()` stands for the bytes a socket would hold unsent, and `drained()` resolves when it has room.
 * Messages cross as JSON in a microtask each way. `conns` are the hub's
 * connections, newest last.
 */
export function in_memory(hub, { actor = 'user:ann', device, buffered, drained } = {}) {
  const conns = [];
  const transport = ({ on_message, on_close }) => {
    let closed = false;
    const close_once = (code) => queueMicrotask(() => { if (!closed) { closed = true; on_close({ code }); } });
    const conn = hub().connect({
      actor,
      device,
      buffered,
      drained,
      send: (msg) => queueMicrotask(() => { if (!closed) on_message(JSON.parse(JSON.stringify(msg))); }),
      on_close: (code) => close_once(code),
    });
    conns.push(conn);
    return {
      send: (msg) => { const m = JSON.parse(JSON.stringify(msg)); queueMicrotask(() => conn.receive(m)); },
      close: () => conn.close(),
    };
  };
  return { transport, conns };
}

/** Waits for `pred()` on macrotasks, or fails after `ms`. */
export async function until(pred, what = 'a condition', ms = 2000) {
  const t0 = Date.now();
  for (;;) {
    const value = pred();
    if (value) return value;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 1));
  }
}

/** Bounds an event or operation that already has a promise. */
export async function within(promise, what, ms = 2000) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms);
  });
  try { return await Promise.race([promise, deadline]); }
  finally { clearTimeout(timer); }
}

/** What `hub.demand` says of `conn` for the doc `id` (`kind/key`), or `undefined` when it holds it in no way. */
export const demand_of = (conn, id) => conn.hub.demand(...parse_wire_id(id)).find((h) => h.connection === conn.serial);

/** Those of the docs `ids` that `hub.demand` says the hub subscribes for `conn`, in the order given. */
export const subscribed_of = (conn, ids) => ids.filter((id) => demand_of(conn, id)?.subscribed);
