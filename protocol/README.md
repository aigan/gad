# The Gad wire protocol

This directory is the protocol between a Gad page and a hub, and between a hub and its sources. It
comes from the gux repository, beside `gad/`, the page library. A hub or a source in any language
takes this directory without `gad/`.

- `wire.md` defines the messages and the rules of the page hop.
- `fixtures/` holds conversations of the page hop as JSON. A fixture's `hub` section lets a hub
  replay it.
- `source.md` defines the hop between a hub and a source, as its differences from `wire.md`.
- `source-fixtures/` holds conversations of the source hop as JSON. A fixture's `source` and `tabs`
  sections let a hub and a source replay it.
- `replay.mjs` and `replay.py` are reference replayers. They agree on every fixture.

## Copying it into a hub

1. Export the directory from one gux commit, for example with
   `git -C <gux> archive <commit> protocol | tar -x -C <destination>`. Take the files from the
   commit, never from a working tree.
2. Copy it whole and record in the consumer the gux commit you copied. When the consumer also
   copies `gad/`, take both from the same commit.
3. Replay the fixtures in the hub's own tests: send the client steps to the hub and compare what
   it sends with the server steps.
4. To update, replace the whole directory from a newer gux commit, so a removed fixture does not
   stay behind, and record the new commit.

Never edit the copy. A change to the protocol goes to gux, where `wire.md`, `source.md`, the
fixtures and both replayers change together, and is copied again.

## What a hub speaks to its sources

gux owns the contract between a hub and its sources, by the owner's agreement of 2026-11-14.
`source.md` defines it and `source-fixtures/` holds its fixtures, so a hub and a source in any
language replay the same conversations. A source replays them as a hub replays `fixtures/`: it
receives the client steps and its answers are compared with the server steps.

From `proto` 2 a source also reads: it subscribes to another owner's doc, and acts on it, through
the hub and on the same connection (`source.md`, *A source that reads*). A peer of `proto` 1 is
sent none of it.

The consumer decides how a hub and a source are connected, who may connect, and which source
serves a doc (`source.md`, *Scope*). Keep what you add for that, and any fixtures of your own, in
a directory beside this copy, never inside it, so replacing the copy removes nothing of yours.

`wire.md`, `source.md` and this file are the documentation that travels. gux's knowledge base
under `docs/` is not in any commit.
