// A page's transport to an in-memory hub (gad/hub.mjs) in the same page: what
// websocket_transport is to a served hub. Messages cross as JSON, in order,
// each on a task of its own after `delay()` ms (0 by default), as a socket
// would deliver them. The same shape as test/support/link.mjs's in_memory.

// One direction of a connection: delivers in send order even when the delay changes between sends.
function lane() {
  let last = 0;
  return (fn, ms) => {
    const due = Math.max(Date.now() + ms, last);
    last = due;
    setTimeout(fn, due - Date.now());
  };
}

/**
 * A transport to whichever hub `hub()` returns at connect time, as `actor`, on
 * `device` when one is given (a hub with session docs makes them per device).
 * `conns` are the hub's connections, newest last.
 */
export function in_memory(hub, { actor, device = null, delay = () => 0 } = {}) {
  const conns = [];
  const transport = ({ on_message, on_close }) => {
    const down = lane();
    const up = lane();
    let closed = false;
    let shut = false; // closed from this side: no message is delivered after it, as with a socket
    const conn = hub().connect({
      actor, device,
      send: (msg) => { const m = JSON.stringify(msg); down(() => { if (!closed && !shut) on_message(JSON.parse(m)); }, delay()); },
      on_close: (code) => down(() => { if (!closed) { closed = true; on_close({ code }); } }, delay()),
    });
    conns.push(conn);
    return {
      send: (msg) => { const m = JSON.stringify(msg); up(() => conn.receive(JSON.parse(m)), delay()); },
      close: () => { shut = true; conn.close(); },
    };
  };
  return { transport, conns };
}
