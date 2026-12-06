# A first app from the copy

This app has one Node hub, one Python source in another process, and a page. The source owns
`counter#main`: `counter` is its kind, `main` its key. Keys are strings, unique within a kind.
The hub routes that kind to the source; the page registers its own `Counter extends Doc` and
reads the same pair through its `Store`. A `track` host subscribes while it reads the doc.

You need Node 22+ with npm, Python 3.11+ as `python3`, Git and tar for the export, a POSIX
system for the signal demonstration, and a current browser with modules, WebSocket and custom
elements. The one package is the reactive engine, unpacked once beside `gad/`; there is no
build step.

## Copy and pin

Choose a gad commit containing this guide. In a shell, replace the two values below:

```sh
gad=/path/to/gad
pin=FULL_COMMIT_SHA
mkdir first-gad-app
git -C "$gad" archive "$pin" gad protocol | tar -x -C first-gad-app
git -C "$gad" rev-parse "$pin^{commit}" > first-gad-app/gad-commit.txt
engine=$(git -C "$gad" show "$pin:package.json" | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).dependencies["@liquefy/cascade.reactive"]')
mkdir first-gad-app/cascade
npm pack --silent --pack-destination first-gad-app "@liquefy/cascade.reactive@$engine"
tar -xzf "first-gad-app/liquefy-cascade.reactive-$engine.tgz" -C first-gad-app/cascade --strip-components=1
rm "first-gad-app/liquefy-cascade.reactive-$engine.tgz"
cd first-gad-app
```

`cascade/` is the npm package `@liquefy/cascade.reactive` at the version the pinned commit's
`package.json` names, with its licence; `gad/engine.mjs` imports it as `../cascade/src/cascade.js`.
Create the following four files **beside** `gad/`, `protocol/` and `cascade/`. Keep these
application files and `gad-commit.txt` when replacing the three copied directories for an update. All links in this guide stay in the copy:
[page protocol](../protocol/wire.md), [source protocol](../protocol/source.md),
[Python API](../protocol/README.md#a-source-in-python).

## hub.mjs

The application launches exactly one trusted source script and connects its stdio to a
`RemoteSource`. That is source admission here: no listener accepts arbitrary sources. Gad
handles protocol messages, subscriptions, versions and forwarding; spawning, choosing which
source serves a kind, authentication and process supervision belong to the application.

The printed secret URL grants the fixed demo actor. `actor_of` also checks a browser's Origin
and returns `null` for a refused upgrade (403). This is a local capability demonstration, not
a user login system. The listener binds only to loopback. A real app replaces admission with
its own authenticated identity and chooses its transport, such as an admitted Unix socket.

```js
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Hub } from './gad/hub.mjs';
import { RemoteSource } from './gad/hub-source.mjs';
import { attach } from './gad/hub-ws.mjs';

const token = randomUUID();
const remote = new RemoteSource({ kinds: ['counter'] });
const hub = new Hub({ ver_base: randomUUID(), sources: [remote], auto: true });
const peer = spawn('python3', ['-u', 'source.py'], {
  cwd: fileURLToPath(new URL('.', import.meta.url)), stdio: ['pipe', 'pipe', 'inherit'],
});
const upstream = remote.connect({
  send: (line) => peer.stdin.write(line),
  close: () => peer.stdin.end(),
});
peer.stdout.on('data', (bytes) => upstream.receive_bytes(bytes));
peer.stdout.on('end', () => upstream.closed());
peer.stdin.on('error', () => {}); // child exit below shuts the app down

const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://local').pathname;
  const file = pathname === '/' ? 'index.html' : pathname === '/page.mjs' ? 'page.mjs'
    : /^\/(gad\/[\w/-]+\.mjs|cascade\/src\/[\w/-]+\.js)$/.test(pathname) ? pathname.slice(1) : null;
  if (!file) { res.writeHead(404).end(); return; }
  try {
    const body = await readFile(new URL(file, import.meta.url));
    res.writeHead(200, {
      'Content-Type': file.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/javascript',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; connect-src 'self'",
      'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
    }).end(body);
  } catch { res.writeHead(404).end(); }
});
let origin;
const bridge = attach(server, hub, { actor_of(req) {
  const supplied = new URL(req.url, 'http://local').searchParams.get('token');
  return supplied === token && (!req.headers.origin || req.headers.origin === origin)
    ? 'demo:writer' : null;
} });
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await bridge.stop({ timeout: 2000 });
  remote.close();
  peer.stdin.end();
  peer.kill('SIGTERM');
  server.close();
}
peer.on('error', (error) => { console.error(error); process.exitCode = 1; void stop(); });
peer.on('exit', () => { if (!stopping) { process.exitCode = 1; void stop(); } });
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
server.listen(0, '127.0.0.1', () => {
  origin = `http://127.0.0.1:${server.address().port}`;
  console.log(JSON.stringify({ url: `${origin}/#${token}`, source_pid: peer.pid }));
});
```

## source.py

The Python API delegates actions to `on_method`. This application's table dispatches by kind
and denies every action unless the kind's handler explicitly allows actor, key and action.
In particular, knowing the key does not allow `set`. For an in-process JavaScript `Source`,
the corresponding API is `authorize: {counter: handler}`; a missing handler denies actions.

The app's counter and request record are in memory and reset on restart. A persistent source
must store the request record with the action's effect so replay after a crash cannot repeat it
([request keys](../protocol/wire.md)). This synchronous action checks `dry_run` before changing
anything. stdout is only protocol lines; put diagnostics on stderr.

```python
import signal
import sys
import threading
import time
from protocol import source

count = 0

def increment(action):
    global count
    if (action.actor, action.key, action.name) != ('demo:writer', 'main', 'increment'):
        action.refuse('denied', 'only demo:writer may increment counter#main')
        return
    if not action.dry_run:
        count += 1
        action.commit([{'kind': 'counter', 'key': 'main', 'patch': {'count': count}}])
    action.done(count)

handlers = {'counter': increment}

def run(action):
    handler = handlers.get(action.kind)
    if handler is None:
        action.refuse('denied', 'no handler allows this kind')
    else:
        handler(action)

def wanted(kind, key):
    if (kind, key) != ('counter', 'main'):
        owner.absent(kind, key)

owner = source.Source('demo:source', build='first-app', on_method=run, on_wanted=wanted,
    docs=[{'kind': 'counter', 'key': 'main', 'data': {'count': 0, 'notice': 'initial'}}])
signal.signal(signal.SIGUSR1, lambda *_: owner.commit([
    {'kind': 'counter', 'key': 'main', 'patch': {'notice': 'source update'}}]))

ready = threading.Event()
conn = owner.connect(lambda _: ready.set())

def read():
    try:
        for line in sys.stdin.buffer:
            conn.receive(line)
    finally:
        conn.end()
        ready.set()

threading.Thread(target=read, daemon=True).start()
try:
    while not conn.drained:
        due = owner.deadline()
        ready.wait(None if due is None else max(0, due - time.monotonic()))
        ready.clear()
        owner.tick()
        for line in conn.take():
            sys.stdout.write(line)
        sys.stdout.flush()
finally:
    conn.end()
```

The host waits for input/output events or the protocol's next known deadline; it never probes
for changed app data. `tick()` services heartbeat and silence obligations. Gad creates neither
thread nor socket. This small stdio host has one blocking writer to its parent; a production
host needs bounded output, shutdown deadlines and supervision if its peer stops reading. The
hub exits when its child dies; restarting either process and durable state are the app's work.

## index.html

```html
<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>First Gad app</title>
<h1>First Gad app</h1>
<counter-view>Loading counter…</counter-view>
<script type="module" src="/page.mjs"></script>
</html>
```

## page.mjs

```js
import { Doc, Store, can_act } from './gad/doc.mjs';
import { Link, websocket_transport } from './gad/link.mjs';
import { track, need } from './gad/track.mjs';

class Counter extends Doc { static kind = 'counter'; }
const store = new Store().register(Counter);
const url = new URL('/gad', location.href);
url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
url.searchParams.set('token', location.hash.slice(1));
const link = new Link({ store, transport: websocket_transport(url.href) }).start();
const counter = store.doc('counter', 'main');

class CounterView extends HTMLElement {
  connectedCallback() {
    if (this.view) { this.view.connect(); return; }
    this.innerHTML = '<p><output>Loading…</output></p>'
      + '<button disabled>Increment</button> <button disabled>Try denied set</button>'
      + '<p role="status"></p>';
    const output = this.querySelector('output');
    const buttons = this.querySelectorAll('button');
    const status = this.querySelector('[role=status]');
    const act = async (name) => {
      try {
        await counter.action(name);
        status.textContent = 'Committed';
      } catch (error) { status.textContent = `${error.class ?? 'error'}: ${error.why ?? error.message}`; }
    };
    buttons[0].onclick = () => act('increment');
    buttons[1].onclick = () => act('set');
    this.view = track(this, () => {
      const [data] = need(store.doc('counter', 'main').data);
      output.textContent = `${data.count} — ${data.notice}`;
      for (const button of buttons) button.disabled = Boolean(can_act(counter));
    });
  }
  disconnectedCallback() { this.view?.disconnect(); }
}
customElements.define('counter-view', CounterView);
addEventListener('pagehide', () => link.stop());
addEventListener('pageshow', () => link.start());
```

Call `store.doc` inside each draw to acquire or reacquire the doc; reading its `data` in `track`
keeps that subscription and redraws on a change. `need` returns an array and waits without
treating missing initial data as an error. Gad writes `data-gad-state` and `aria-busy` on
the host; your app may style them. Gad leaves the host's `data-state` alone, so a view outlet
or your own code can mark the element with it. Removing the element disconnects its handle and releases
its reads; inserting it again reconnects. Keep draw functions free of state writes. The Link
uses its default retry policy; a host with event-only retries can use the
[retry policy in the README](README.md#when-the-link-tries-again).

## Run the round trip

Run `node hub.mjs` from this destination. It prints a JSON line containing a secret `url` and
`source_pid`. Open that exact URL; the page shows **0 — initial**. In another terminal, run
`kill -USR1 <source_pid>` with the printed PID: the source commits a patch, the hub relays it,
and the tracked host shows **0 — source update** without a reload. Click **Increment**: a
method goes through the hub with its assigned actor, the source allows and commits it, the
page receives the transaction, and the action settles with **1 — source update** and
**Committed**. A second tab opened at the same URL sees the same count. Click **Try denied
set**: it reports **denied** and neither tab's count changes. Ctrl-C in the hub terminal stops
the hub and its child; the next run starts again at zero and prints a new URL.

**Read authorization today:** the hub has no general per-kind/per-actor read gate. An admitted
page can request any served doc; collection members and pushed relations can deliver docs too.
Action handlers protect writes only. This app therefore serves only a public demo counter to
its admitted actor. Do not put private docs behind this admission expecting action handlers
or a `load` wrapper to protect their reads. The source-reader hop (proto 2) is a separate
capability: give `RemoteSource` an application-assigned `actor` to enable it. This source
needs no reads of its own, so the hub leaves that actor unset and uses proto 1.

## A list that never flashes

A collection's rows arrive in whatever pieces the hub sends: the list before its members, the
members in batches, the list again as it grows, a member twice. A list drawn from them stays
still when each row keeps its slot and its element from the first draw:

```js
import { html, render } from 'lit';
import { repeat } from 'lit/directives/repeat.js';

track(host, () => {
  const shown = store.doc('jobs', 'board').combined();
  if (!shown) return; // the membership has not arrived
  render(html`<ul>${repeat(shown.rows, (row) => row.id, (row) => html`<li>${
    row.doc.data ? row.doc.data.title : row.doc.shown_state}</li>`)}</ul>`, host);
});
```

- Draw the rows of `combined()`: one for every listed member, in the list's own order. A
  member whose data has not come is a row too, and `row.doc.state` says whether it is loading
  or missing; draw it in its slot, and its data fills that slot when it comes.
- Key each row by `row.id` (`kind#key`), with Lit's `repeat` or any keyed list, so a row keeps
  its element while others arrive, change or leave. Drawing the rows with `map` hands a row's
  element to its neighbour.
- Do not sort or filter over member data before all of it has arrived. A list such as "the 20
  newest ended" re-sorts with every batch; derive it once the members it reads are live, or
  order it by the collection's own membership.
- Do not wait for the whole list before the first draw: the reader asks for nothing per row.
  The hub pushes each member, the link sends no `sub` of its own for a listed member until the
  list's answer, and each member's body comes once.

This is how gux-test's `gux-list` drew its rows (`gux-test: public/components/gux/list.mjs`).
`smoke/list-page.mjs` in gad draws 1000 rows this way through four kinds of chunked delivery.
