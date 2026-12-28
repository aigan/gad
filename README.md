# Gad

Reactive client–server state for web pages that share live data with a server and with each other.
Plain ES modules, no build step, one dependency ([`@liquefy/reactive`](https://github.com/erobwen/liquefy)),
and no renderer lock-in.

![A source commit pushed through a hub to two browser tabs: Ann's tab redraws once and settles to normal; Bo's tab marks Milk changed with its previous value while unread Bread has zero redraws](guide/assets/live-sync.svg)

## Read docs, draw them

All state lives in **docs** (a kind, a key, and `data`). Wrap a draw in `track(host, draw)` and Gad
subscribes what it reads, sets `data-gad-state` and `aria-busy` on the host, and reruns only when
those docs change:

```js
import { Doc } from '/gad/doc.mjs';
import { Store } from '/gad/store.mjs';
import { Link, websocket_transport } from '/gad/link.mjs';
import { need, track } from '/gad/track.mjs';

class Item extends Doc { static kind = 'item'; }

const store = new Store().register(Item);
new Link({ store, transport: websocket_transport('ws://localhost:8080/gad') }).start();

track(element, () => {
  const [item] = need(store.doc('item', 'milk').data);
  element.textContent = `${item.done ? '☑' : '☐'} ${item.name}`;
});

button.onclick = () => store.doc('item', 'milk').action('toggle').catch(showError);
```

![Six tracked host states: loading, normal, updating, changed with doc_old, flux while another user edits, and isolated error](guide/assets/doc-states.svg)

`Collection` brings the same model to live lists: rows carry `added`, `removed`, `changed`,
`current`, or `new` tags and can be held in place on hover so updates never shift items under the
pointer.

<details>
<summary>What Gad handles behind those lines</summary>

- **Automatic subscriptions:** a draw declares nothing; a doc no draw reads any more stays subscribed for ten minutes, then unsubscribes.
- **No loading branches:** `need()` pauses while data is on the wire without treating it as an error.
- **Jobs and settling:** `doc.action()` marks the doc `updating` at once and clears in the same transaction as the owner's update.
- **Reconnect and cache:** `Link` reconnects and resumes each doc by version; optional `Cache` paints returning visits from IndexedDB.
- **What is not here:** no UI components (bring plain DOM, custom elements, Lit, or anything else) and no database (your sources own their storage).

</details>

## Run these pages

The repository includes an interactive overview, a five-minute quickstart, a 16-step guide, 21
feature pages, and standalone demos. Every demo runs in the browser against an in-page hub, so no
backend process is needed (requires Node 22+):

```sh
npm install
npm run serve
```

Open `http://127.0.0.1:8765/` ([start page](index.html), [overview](guide/overview.html), [quickstart](guide/quickstart.html), [guide](guide/index.html), [features](guide/features/index.html), [examples](examples/index.html)).

## Use Gad in a project

Install the package, from GitHub until it is on npm:

```sh
npm install github:aigan/gad
```

The package holds `gad/` with the engine beside it as `reactive/`, and every import inside it is
relative, so the same files load in each setup:

- **A bundler or Node** (Vite, webpack, esbuild, Rollup): `import { Doc } from '@aigan/gad/doc.mjs';` and
  `import { Store } from '@aigan/gad/store.mjs';`
- **A page with no build step:** serve `node_modules/` and map the name once, or import
  `/node_modules/@aigan/gad/gad/doc.mjs` by path where the page's policy forbids inline script.
  Once the package is on npm, a CDN serves the same files, for example
  `https://cdn.jsdelivr.net/npm/@aigan/gad@0.0.3/gad/doc.mjs`.

  ```html
  <script type="importmap">{ "imports": { "@aigan/gad/": "/node_modules/@aigan/gad/gad/" } }</script>
  ```

Or copy instead of installing: export `gad/` from a pinned commit, place `@liquefy/reactive`
beside it as `reactive/`, and serve both as `/gad/` and `/reactive/`:

```sh
git -C <gad> archive <commit> gad | tar -x -C <destination>
cp -RL <gad>/reactive <destination>/   # after npm install in <gad>
```

- Read [`gad/README.md`](gad/README.md#copying-gad-into-a-consumer) for full copy and update steps,
  retry policies, slow-reader bounds, and page patterns.
- Follow [`gad/app-guide.md`](gad/app-guide.md) to build a complete first app: a Node WebSocket
  hub, a Python source in another process, and a tracked page.

<details>
<summary>Writing a hub or a source in Python (or another language)</summary>

Export `protocol/` from the same commit alongside `gad/`. It holds the page-to-hub spec
([`protocol/wire.md`](protocol/wire.md)), the hub-to-source spec
([`protocol/source.md`](protocol/source.md)), JSON replay fixtures that any hub or source can test
against, and a standard-library Python source library (`protocol/source.py`). See
[`protocol/README.md`](protocol/README.md).

</details>

## How the parts fit

![Gad architecture: browser tab stack on @liquefy/reactive over WebSocket wire.md to a Server Hub and over JSON lines source.md to your sources](guide/assets/architecture.svg)

The browser and server meet only at the protocol — any hub or source that replays the fixtures in
`protocol/` works with Gad, and `gad/hub.mjs` also runs in memory for tests and demos.

## Work on it

Requires Node 22+ (Node 22.3+ for `check:export` and the Python test hub), Python 3.11+ for
`npm test` and `test:py`, and Chrome (`$CHROME`) for browser smokes. Without Python 3.11+,
`npm test` fails and says so.

| Command | Purpose |
| --- | --- |
| `npm run serve` | Serve the interactive guide and demos at `http://127.0.0.1:8765/` |
| `npm test` | Run Node unit tests (`node --test test/<file>.test.mjs` for one file) |
| `npm run test:py` | Run Python protocol tests (`python3 -m unittest discover -s test -p test_<name>.py`) |
| `npm run smoke:guide` | Check all HTML links and run every guide demo in headless Chrome |
| `npm run smoke` | Run browser smokes (`smoke:track`, `smoke:ws`, `smoke:cache`, `smoke:devtools`, `smoke:demos`) |
| `npm run check:export` | Verify that committed `gad/` and `protocol/` export and run with `reactive/` |
| `npm run check:pack` | Verify that the `npm pack` tarball carries `reactive/` and loads by package name |

## License

ISC, see [`LICENSE`](LICENSE). The engine, `@liquefy/reactive`, is ISC too, and the package carries its licence in `reactive/LICENSE`.
