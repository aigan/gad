// One measured tab (tools/tabs.mjs): mode `ws` holds board b through its
// own link over a WebSocket, mode `sse` holds an EventSource instead,
// the control. It says when it is ready; then for
// each commit that reaches it, it records how long the commit took and times
// one `fetch`, and after the last commit posts what it saw. Nothing waits on a
// timer, which the browser throttles in a background tab.
import { Doc } from '../gad/doc.mjs';
import { Store } from '../gad/store.mjs';
import { Link, websocket_transport } from '../gad/link.mjs';

class Board extends Doc { static kind = 'board'; }

// `?tab=<mode>.<i>.<commits>`: one parameter, since the DevTools endpoint that opens the tab cuts at `&`.
const [mode, i, n] = (new URLSearchParams(location.search).get('tab') ?? 'ws.0.20').split('.');
const tab = Number(i);
const commits = Number(n);
const updates = [];
const fetches = [];
const t_load = performance.now();
const ready = Promise.withResolvers();
const all = Promise.withResolvers();
let pinging = Promise.resolve();

// A commit arrived `t` (the server's clock, the same machine's): time it, and one fetch after it.
function arrived(t) {
  updates.push(Date.now() - t);
  pinging = pinging.then(async () => {
    const t0 = performance.now();
    await fetch(`/tabs-ctl/ping?tab=${tab}`);
    fetches.push(Math.round(performance.now() - t0));
  });
  if (updates.length === commits) all.resolve();
}

if (mode === 'ws') {
  const store = new Store().register(Board);
  const link = new Link({ store, transport: websocket_transport(`ws://${location.host}/gad`),
    on_doc: (doc) => { if (doc.live) ready.resolve(); if (doc.data?.t) arrived(doc.data.t); } });
  link.sub(store.peek('board', 'b'));
  link.start();
} else {
  const es = new EventSource('/tabs-ctl/sse');
  es.onopen = () => ready.resolve();
  es.onmessage = (e) => arrived(JSON.parse(e.data).t);
}
await ready.promise;
const ready_ms = Math.round(performance.now() - t_load);
await fetch('/tabs-ctl/ready', { method: 'POST', body: String(tab) });
await all.promise;
await pinging;
await fetch('/tabs-ctl/report', { method: 'POST',
  body: JSON.stringify({ tab, mode, ready_ms, fetches, updates, visibility: document.visibilityState }) });
