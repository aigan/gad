# Gad

Gad is reactive client-server state management on cascade.reactive. This directory is the whole
library, and a consumer uses it by copying it. It comes from the gux repository, together with
`protocol/`, the wire protocol between a page and a hub.

## Copying Gad into a consumer

1. Export `gad/` and `protocol/` from one gux commit, for example with
   `git -C <gux> archive <commit> gad protocol | tar -x -C <destination>`. Take the files from the
   commit, never from a working tree. In gux, `npm run check:export <commit>` checks that the
   commit's export is complete.
2. Copy `gad/` whole into the web tree and serve it as `/gad/`. Every import inside it is relative
   and stays inside it, so a partial copy does not load. A hub copies `protocol/` whole the same
   way and replays its fixtures in its own tests.
3. Record in the consumer the gux commit you copied. The engine's version is already recorded in
   the copy: `cascade/provenance.json` names the cascade.reactive version and the liquefy commit
   it was built from, with the sha256 of each upstream file.
4. To update, replace both directories whole from a newer gux commit, so a removed file does not
   stay behind, and record the new commit.

## When the link tries again

`Link` schedules two attempts: a reconnect when no connection is left, and a request the hub
refused `transient` sent again. By default it backs off on timers. A host that allows no timer
to look again supplies the policy and tries on its own events, with no edit to the copy:

```js
import { Link, on_wake, websocket_transport } from '/gad/link.mjs';

const link = new Link({ store, transport: websocket_transport(url), wait: on_wake }).start();
addEventListener('online', () => link.wake());
document.addEventListener('visibilitychange', () => { if (!document.hidden) link.wake(); });
```

- `wait({what, attempt, error})` returns the ms to wait, or `null` to wait for `link.wake()`.
  `what` is `reconnect` or `request`, `attempt` counts from 1, `error` is the refusal. Write
  your own to mix the two, such as one early reconnect and then only events.
- `link.wake()` makes every waiting attempt now. Call it as often as events come: it opens at
  most one connection and sends each refused request once.
- `on_wake` holds everything but a request a stopping hub refused during a drain, which is sent
  on the next connection's `welcome`.
- A request-fed kind retries a `transient` read on its own: `request(kind, load, {wait})` takes
  the same kind of `wait`, asked with `what: 'read'`, and `wake()` from `/gad/request.mjs` makes
  every waiting read now. Its `on_wake` holds every read; call both wakes on the same events.
- Never use `retry_ms` to switch retries off. `silence_ms` and `ack_min_ms` are the protocol's
  deadlines for an open connection, not retries; no policy changes them.

## Changing it

Never edit the copy; the next replacement loses the change.

- A fix to Gad or to the protocol goes to gux, passes its checks there, and is copied again.
- `cascade/` is cascade.reactive unchanged. A fix to it goes upstream to the repository
  `cascade/provenance.json` names; gux then moves its pin and you copy again.

## What travels with the copy

- This file.
- `cascade/LICENSE`. The engine's ISC licence requires its notice in every copy, so keep it.
- `cascade/provenance.json`, the engine's version, source commit and file hashes.
- `protocol/README.md` and `protocol/wire.md`, the messages and rules of the wire protocol.

gux's knowledge base under `docs/` (the concepts and the setup guide) is not in any commit and
does not travel. Read it in a gux working tree.

## Layout

- `engine.mjs` holds the one cascade world every module shares. `doc.mjs`, `track.mjs`,
  `request.mjs`, `collection.mjs` and `link.mjs` run in a page and in Node; `cache.mjs` needs a
  browser's IndexedDB.
- `devtools.mjs` is for a page to import while developing: it registers a Chrome DevTools
  formatter, so `console.log(doc)` shows `kind#key`, the doc's state and a table of what it holds
  once "Custom formatters" is enabled in the DevTools settings. It registers nothing in Node.
- `hub.mjs` is an in-memory hub for tests and demos. `ws.mjs` and `hub-ws.mjs` serve a hub over
  WebSocket in Node.
- A log, a feed or a trace is a doc with a stream: read it as `doc.stream`, `{id, at, end, items,
  more}` or `null`, where `more` says more of it is still arriving. The link adds each append at
  the offset the doc holds and resumes from that offset after a lost connection
  (`protocol/wire.md`, rules 19 and 20). The in-memory hub sends a stream in parts: its
  `part_bytes` (64 KiB of items) and `part_items` options bound one.
- `cascade/` is the vendored engine.
