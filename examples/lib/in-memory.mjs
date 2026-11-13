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
 * A transport to whichever hub `hub()` returns at connect time, as `actor`.
 * `conns` are the hub's connections, newest last.
 */
export function in_memory(hub, { actor, delay = () => 0 } = {}) {
  const conns = [];
  const transport = ({ on_message, on_close }) => {
    const down = lane();
    const up = lane();
    let closed = false;
    const conn = hub().connect({
      actor,
      send: (msg) => { const m = JSON.stringify(msg); down(() => { if (!closed) on_message(JSON.parse(m)); }, delay()); },
      on_close: (code) => down(() => { if (!closed) { closed = true; on_close({ code }); } }, delay()),
    });
    conns.push(conn);
    return {
      send: (msg) => { const m = JSON.stringify(msg); up(() => conn.receive(JSON.parse(m)), delay()); },
      close: () => conn.close(),
    };
  };
  return { transport, conns };
}
