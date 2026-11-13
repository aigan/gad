// The browser half of the WebSocket tests (test/ws.test.mjs and
// test/drain.test.mjs are node's): the page's native WebSocket talks to the
// smoke server's two hubs, `/gad` (the old version) and `/gad-next` (the new
// one), over one shared source. `/smoke-ctl/stop` stops the old and
// `/smoke-ctl/release` lets its held action finish (scripts/smoke.mjs).

function open(path) {
  const ws = new WebSocket(`ws://${location.host}${path}`);
  const got = [];
  let wake = () => {};
  ws.onmessage = (e) => { got.push(JSON.parse(e.data)); wake(); };
  const closed = new Promise((resolve) => { ws.onclose = (e) => { resolve({ code: e.code }); wake(); }; });
  const until = async (pred, what) => {
    const t0 = Date.now();
    while (!pred(got)) {
      if (Date.now() - t0 > 5000) throw new Error(`timed out waiting for ${what} on ${path}: ${JSON.stringify(got.map((m) => m.type))}`);
      await new Promise((resolve) => { wake = resolve; setTimeout(resolve, 50); });
    }
    return got;
  };
  return { ws, got, until, closed, send: (m) => ws.send(JSON.stringify(m)) };
}

// The one answer to request `id`; a method's `ack` comes before it and is no answer (wire rule 9).
const answer = (got, id) => got.find((m) => m.id === id && m.type !== 'ack');

async function round_trip() {
  const c = open('/gad');
  await c.until((g) => g[0]?.type === 'welcome', 'welcome');
  c.send({ type: 'sub', id: 1, kind: 'board', key: 'b' });
  await c.until((g) => answer(g, 1), 'ready');
  const big = 'å'.repeat(40_000); // 80 kB of UTF-8: a 64-bit length frame
  c.send({ type: 'method', id: 2, req: 'smoke.2', name: 'set', kind: 'board', key: 'b', params: { big }, version: null });
  await c.until((g) => answer(g, 2), 'result');
  const tx = c.got.filter((m) => m.type === 'tx').at(-1);
  c.ws.close(1000);
  const closed = await c.closed;
  const ok = c.got.map((m) => m.type).join() === 'welcome,tx,ready,ack,tx,result'
    && (tx.changes[0].patch ?? tx.changes[0].data)?.big === big && closed.code === 1000;
  return { ok, types: c.got.map((m) => m.type), big_back: (tx.changes[0].patch ?? tx.changes[0].data)?.big === big, close: closed.code };
}

async function upgrade() {
  const old = open('/gad');
  await old.until((g) => g[0]?.type === 'welcome', 'welcome');
  old.send({ type: 'sub', id: 10, kind: 'board', key: 'b' });
  await old.until((g) => answer(g, 10), 'ready');
  const version = answer(old.got, 10).version;
  old.send({ type: 'method', id: 11, req: 'smoke.11', name: 'hold', kind: 'board', key: 'b', params: {}, version: null });
  await fetch('/smoke-ctl/held');
  await fetch('/smoke-ctl/stop');
  await old.until((g) => g.some((m) => m.type === 'offline'), 'offline');

  const next = open('/gad-next');
  await next.until((g) => g[0]?.type === 'welcome', 'welcome');
  next.send({ type: 'sub', id: 12, kind: 'board', key: 'b', version });
  await next.until((g) => answer(g, 12), 'resume');
  old.send({ type: 'method', id: 13, req: 'smoke.13', name: 'set', kind: 'board', key: 'b', params: { n: 99 }, version: null });
  await fetch('/smoke-ctl/release');
  await old.until((g) => answer(g, 11) && answer(g, 13), 'the open and the late answers');
  const closed = await old.closed;
  await next.until((g) => g.some((m) => m.type === 'tx' && m.changes.some((c) => (c.patch ?? c.data)?.held)), 'the held action on the new connection');
  const report = await (await fetch('/smoke-ctl/report')).json();
  next.ws.close();
  const seen = {
    old_close: closed.code,
    held_result: answer(old.got, 11).result,
    late_error: answer(old.got, 13).error?.class,
    report,
  };
  return { ok: seen.old_close === 1001 && seen.held_result === 'done' && seen.late_error === 'transient' && report.forced.length === 0, ...seen };
}

const results = {};
let pass = true;
for (const [name, run] of Object.entries({ round_trip, upgrade })) {
  try { results[name] = await run(); } catch (e) { results[name] = { ok: false, error: String(e) }; }
  pass &&= results[name].ok;
}
document.getElementById('result').textContent = JSON.stringify(results, null, 1);
document.body.dataset.smoke = pass ? 'pass' : 'fail';
// The runner reads this posted copy: virtual time would not wait for the sockets.
await fetch('/smoke-ctl/result', { method: 'POST', body: document.body.outerHTML });
