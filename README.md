# Gad

**Reactive client–server state management for web pages that share live data with a server and with each other.**

**Plain ES modules** · **No build step** · **Node 22+** · **Renderer-agnostic** · **1 dependency:** [`@liquefy/cascade.reactive`](https://github.com/erobwen/liquefy)

A page reads **docs** and draws them. When a doc changes — on this page, in another tab, or at its owner on the server — every draw that read it runs again, and no other draw does.

```js
import { Doc, Store } from '/gad/doc.mjs';
import { Link, websocket_transport } from '/gad/link.mjs';
import { need, track } from '/gad/track.mjs';

class Item extends Doc { static kind = 'item'; }

const store = new Store().register(Item);
new Link({ store, transport: websocket_transport('ws://localhost:8080/gad') }).start();

// Gad subscribes the docs a draw reads, sets data-gad-state and aria-busy while
// loading or updating, and reruns this draw whenever item#milk changes.
track(element, () => {
  const [item] = need(store.doc('item', 'milk').data);
  element.textContent = `${item.done ? '☑' : '☐'} ${item.name}`;
});

// Send changes to the doc's owner; every subscribed tab updates in one transaction.
button.onclick = () => store.doc('item', 'milk').action('toggle').catch(showError);
```

No manual subscriptions, no loading flags inside draws, and no bundler or template library required.

## Run these pages

The repository ships with interactive HTML documentation — an overview, a quickstart, a 16-step guide, 21 feature pages, and complete demo apps. Serve the repository and open the address it prints:

```sh
npm install
npm run serve
```

Then open `http://127.0.0.1:8765/`. Node 22 or later is required; `npm install` fetches the one dependency (`@liquefy/cascade.reactive`), which the repository's `cascade` symlink points to. Every demo runs directly in the browser against an in-page hub, so no separate server process is needed.

| Page | Path | What is on it |
|---|---|---|
| **Start page** | [`index.html`](index.html) | Entry point to the overview, guide, features, and examples |
| **Overview** | [`guide/overview.html`](guide/overview.html) | What Gad is, [how the parts fit](guide/stack.html), and [what is in the repository](guide/layout.html) |
| **Quickstart** | [`guide/quickstart.html`](guide/quickstart.html) | Two tabs following one counter in about 30 lines and 5 minutes |
| **Step-by-step guide** | [`guide/index.html`](guide/index.html) | A shared shopping list grown across 16 steps, each with a live demo beside its source |
| **Features** | [`guide/features/index.html`](guide/features/index.html) | 21 feature areas marked *built*, *built in part*, or *planned*, with a checked demo per built feature |
| **Examples** | [`examples/index.html`](examples/index.html) | Standalone demo apps (Quickstart, TODO with derived groups) and the live search field cookbook example |

## At a glance

| Idea | What Gad does |
|---|---|
| **Tracked draws** | `track(host, draw)` records which docs `draw` read — like spreadsheet formulas — and reruns only the draws whose docs changed. Docs that no draw reads are unsubscribed automatically. |
| **One owner, every tab live** | Every doc has one authoritative owner (a **source**). A **hub** pushes each committed transaction as a whole over WebSocket to every subscribed tab, and links reconnect and resume by version. |
| **Named states and action jobs** | Every doc has a named state (`initiating`, `loading`, `normal`, `updating`, `changed`, `flux`, `locked`, `deleting`, `deleted`, `missing`, `unavailable`). Calling `doc.action()` records a job at once and `track` sets `data-gad-state` and `aria-busy` on the host element for CSS to style. |
| **Other people's changes** | An edit by another actor puts the doc in `changed` and keeps the previously accepted version in `doc_old` until `doc.acknowledge()`. `flux` broadcasts in-progress edits to other tabs before anything is saved. |
| **Lists that hold still** | `Collection` rows carry `added`, `removed`, `changed`, `current`, or `new` tags. A page can hold a list — for example while the pointer is over it — so incoming and removed rows do not shift items under the cursor. |
| **Contained failures** | A throw in a draw or a computed value stays on that host or value (`row()` isolates one list item), while the rest of the page still draws. Missing initial data waits through `need()` instead of failing. |
| **Optional client cache** | `Cache` keeps confirmed docs in IndexedDB so returning visits paint immediately (marked `updating` until the hub confirms by version). |

## How the parts fit

```text
Browser tabs (plain DOM, custom elements, Lit, or any renderer)
┌────────────────────────────────────────────────────────────────┐
│  your draws ──> track() ──> Doc & Store ──> Link  (+ Cache)    │
│  ────────────────────────────────────────────────────────────  │
│  cascade.reactive (recorded reads & atomic transactions)       │
└──────────────────────────────────────────────┬─────────────────┘
                                               │ WebSocket · JSON
                                               │ protocol/wire.md
                                               ↓
Server                                 ┌───────────────┐
                                       │      Hub      │  relays transactions,
                                       └───────┬───────┘  owns no docs
                                               │ in-process, or JSON lines
                                               │ protocol/source.md
                                               ↓
Your code (Node, Python, or any lang)  ┌───────────────┐
                                       │    Sources    │  own docs, authorize
                                       └───────────────┘  & run actions
```

The page and the server meet only in the protocol: any hub or source that replays the JSON fixtures in `protocol/` works with Gad. The hub in `gad/hub.mjs` also runs in memory inside a browser page, which is how the interactive guide runs multi-tab demos without a backend.

## Use Gad in a project

Gad is not published as an npm package. You use it by copying `gad/` into your web tree (served as `/gad/`) with `@liquefy/cascade.reactive` beside it as `cascade/` (served as `/cascade/`), and `protocol/` if you write a hub or a source in another language.

- **[`gad/README.md`](gad/README.md#copying-gad-into-a-consumer)** — authoritative copy and update steps, reconnect and retry policies, slow-reader bounds, and page patterns.
- **[`gad/app-guide.md`](gad/app-guide.md)** — a complete first app built from the copy: a Node WebSocket hub, a Python source in another process, and a tracked page.
- **[`protocol/README.md`](protocol/README.md)** — the page-to-hub contract ([`wire.md`](protocol/wire.md)), the hub-to-source contract ([`source.md`](protocol/source.md)), replay fixtures, and the standard-library Python source library (`protocol/source.py`).

## What is not here

- **No renderer or UI components.** Bring plain DOM, custom elements, Lit, or any other renderer. State-aware components are planned separately; [`examples/search-field/search-field.mjs`](examples/search-field/search-field.mjs) is a standalone cookbook example to copy from.
- **No database.** Your sources own their storage. `gad/hub.mjs` provides an in-memory `Source` for tests, demos, and prototypes.
- **No published package.** Consumers copy `gad/`, `cascade/`, and (when needed) `protocol/` from a pinned commit.

## Repository layout

| Path | Role | What it contains |
|---|---|---|
| [`gad/`](gad/) | Copied | The library (browser and Node): reactive store, tracked draws, collections, requests, WebSocket link, optional IndexedDB cache, and hub/WebSocket server modules. |
| `cascade` | Copied | Symlink to `node_modules/@liquefy/cascade.reactive`; consumers place the package beside `gad/` as `cascade/`. |
| [`protocol/`](protocol/) | Copied | Wire and source-hop specifications, JSON fixtures, JS and Python reference replayers, and `source.py` / `host.py` / `testhub.py`. |
| [`guide/`](guide/) | Repo only | Interactive overview, quickstart, 16-step guide, and 21 feature pages. |
| [`examples/`](examples/) | Repo only | Complete demo apps (`quickstart/`, `todo/`), the live search field cookbook example, and every demo module embedded in `guide/`. |
| [`test/`](test/) | Repo only | Unit tests run with `node --test` and Python tests for `protocol/`. |
| [`smoke/`](smoke/) | Repo only | Browser smoke pages run in headless Chrome under a strict Content-Security-Policy. |
| [`tools/`](tools/) | Repo only | Static server, smoke runners, export check, and measurement scripts. |

## Checks

Run `npm install` once after cloning. `npm run test:py` requires Python 3.11+, `npm run check:export` and the Python test hub require Node 22.3+, and the smoke scripts require Chrome (`$CHROME` when not `google-chrome`).

| Command | What it runs |
|---|---|
| `npm run serve` | Serves the repository at `http://127.0.0.1:8765/` for the interactive pages and demos |
| `npm test` | Node unit tests in `test/` |
| `npm run test:py` | Python tests for `protocol/` |
| `npm run smoke:guide` | Link check across all HTML pages and headless Chrome checks for every embedded demo |
| `npm run smoke` | Headless Chrome smoke checks (`smoke:track`, `smoke:ws`, `smoke:cache`, `smoke:devtools`, `smoke:demos`) |
| `npm run check:export` | Verifies that committed `gad/` and `protocol/`, paired with `cascade/`, export and run cleanly |
