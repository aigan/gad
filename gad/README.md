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
- `hub.mjs` is an in-memory hub for tests and demos. `ws.mjs` and `hub-ws.mjs` serve a hub over
  WebSocket in Node.
- `cascade/` is the vendored engine.
