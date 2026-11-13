# The Gad wire protocol

This document defines the link between a page (a *tab*) and a *hub*: the messages, their JSON
shapes, the rules each side keeps, and how a tab recovers when something is lost. It is
language-neutral. A hub in Node or Python implements it, and so does the page's link client.
The fixtures in `fixtures/` are conversations that both reference replayers, `replay.mjs` and
`replay.py`, must accept or refuse. Where this document and a fixture disagree, both are wrong
until they are made to agree.

The design comes from gux-test's finding *A simplified Gad good enough for the nexus*
(2026-11-12, §§ 3.1, 3.5–3.7, 3.9) and the nexus signal-grain finding (§§ 3.4, 3.12–3.13).
The reasons behind the rules are in the `link` concept (`docs/concepts/link.md`).

## Transport

- One WebSocket per tab, text frames, one JSON object per frame. The framing is Gad's own
  (RFC 6455: handshake, masked client frames, lengths, ping and pong, close, backpressure).
- **Heartbeat.** The hub sends a WebSocket ping every 20 s. Either side treats a connection that
  has delivered no frame for 60 s as dead and closes it. The heartbeat is framing, not a JSON
  message, and no fixture carries it.
- **Limits and close codes.** Client frames are masked and text; a message is at most 16 MiB
  unless the hub sets otherwise. The hub closes a connection with 1002 for a framing error, 1003
  for a binary frame, 1007 for text that is not UTF-8 or not a JSON object with a `type`, 1008 for
  an id that is already open or a type the hub does not take, 1009 over the size limit, and 1001
  when it is stopping. `gad/ws.mjs` implements the hub side (the `transport` concept, `docs/concepts/transport.md`).
- Every message has a `type`. A field this document does not name is an error (`shape`).

## Names and versions

- A doc is addressed by `kind` and `key`, both non-empty strings. The key is the source's topic
  key, such as `board:<checkout>`; the protocol gives it no grammar.
- An **owner** is a source that numbers its own transactions: a router, the nexus job board.
- **`ver_base`** is a string that is new each time an owner starts (a uuid). **`ver_g`** is the
  owner's transaction number, an integer of 1 or more, rising within one `ver_base`.
- A doc's **version** is `{ver_base, ver_g}`: the owner's transaction that last delivered the
  doc to this tab. Versions of different owners are never compared.
- An **actor** is the identity a change is attributed to: a user, so a second tab of the same
  user is the same actor. `welcome` tells a tab its own.
- An **error** is `{class, why}`. `class` is `not_found`, `denied`, `transient` or `internal`.
  Only `transient` may be retried, with backoff.

## Client to hub

Every message except presence carries an `id`, a positive integer unique for the tab's lifetime
(a counter that never resets, across connections). Each id is answered exactly once, on the
connection it was sent on. A connection's unanswered ids are its **jobs**; the tab and the hub
count them the same way.

| Message | Answered by |
|---|---|
| `{type: "sub", id, kind, key, version?}` | `tx` carrying the doc, then `ready {id, version}`; or `ready {id, version, unchanged: true}`; or `nosub {id, error}` |
| `{type: "unsub", id, kind, key}` | `ready {id}` |
| `{type: "method", id, req, name, kind, key, params, version}` | `ack {id}` at once, then `result {id, result?, versions}` or `result {id, error}` |
| `{type: "flux", id, kind, key, field, value}` | `result {id}` |
| `{type: "unflux", id, kind, key, field}` | `result {id}` |
| `{type: "viewed", kind, key}`, `{type: "leaving", kind, key}` | nothing: presence is one-way and carries no `id` |

- `method.req` is a non-empty string naming the action, unique for the tab and never reused:
  the link sends `<tab>.<n>`, with `tab` random for each page load. A resend of the action
  keeps its `req` and takes a new `id` (rule 16).
- `method.params` is an object; `method.version` is the doc's version the action was decided
  against, or `null` when the tab holds none. A method whose `params.dry_run` is `true` changes
  nothing and may be sent again.
- `flux` says another field change is about to come from this actor and keeps `value`; `unflux`
  takes it back.

## Hub to client

| Message | Means |
|---|---|
| `{type: "welcome", ver_base, build, actor}` | The first message on every connection. `ver_base` is the hub's own; a tab whose `build` differs from its own reloads |
| `{type: "tx", owner, ver_base, ver_g, changes}` | One owner's transaction. The tab applies all its changes at once, in one cascade `transaction` |
| `{type: "ready", id, version?, unchanged?}` | Answers `sub` (with `version`) and `unsub` (without) |
| `{type: "nosub", id, error}` | Answers a `sub` the hub cannot serve |
| `{type: "ack", id}` | The hub has received `method` `id`. It answers nothing: the `result` still follows |
| `{type: "result", id, result?, error?, versions?}` | Answers `method` (`versions` required unless `error`), `flux` and `unflux` (no `versions`) |
| `{type: "offline"}` | The hub is stopping; see *Offline and drain* |

### A change

Each entry of `tx.changes` is `{kind, key, …}` with at most one body:

- `data` — the doc's whole data, replacing what the tab holds;
- `patch` with `base` — an RFC 7396 merge patch (objects merge, `null` deletes a key, anything
  else replaces) that applies only to the doc at `ver_g` = `base` under the same `ver_base`;
- `gone: true` — the source no longer has the doc. The tab keeps what it showed, as deleted,
  and the subscription ends.

A change with no body changes only the doc's fields below. Optional fields, each replaced whole,
`null` clearing it:

- `members: [{kind, key}, …]` — on a collection, its member docs in order;
- `flux: {field: {by, value}}` — fields other actors are about to change;
- `viewers: [actor, …]` — who else is looking at the doc, from presence;
- `lock: {why}` — the source or a gate locked the doc;
- `not_live: {why}` — the source says it cannot keep the doc live;
- `by` — the actor whose action made this change;
- `pushed: true` — the hub sent this doc because a relation of a doc the connection holds names
  it, and the kind declares that relation pushed. The hub has subscribed the connection to it: it
  counts as subscribed until the tab sends `unsub` for it. A relation declared `push: false` is
  never pushed. Releasing a pushed doc nobody read is the tab's choice, after its grace.

## Rules

### Order and application

1. Messages on one connection arrive in the order they were sent. Across owners there is no
   order: one owner's `tx` and another's may come either way round, and the tab accepts both.
2. A tab applies a change only when its `tx`'s `ver_g` is above the doc's held `ver_g` under the
   same `ver_base`. An older or equal one is dropped. A repeated `tx` therefore changes nothing.
3. A patch whose `base` is not the doc's held `ver_g` (or whose `ver_base` differs) is not
   applied: a `tx` that touched the doc was lost. The tab resumes the doc (sends `sub` with its
   held `version`). A tab does not detect loss from gaps in `ver_g`: a connection receives only
   the owner's transactions that touch its subscriptions, so gaps are normal.
4. A `tx` whose `ver_base` is new for its owner means the owner started again. Every doc the tab
   holds from that owner under another `ver_base` is unconfirmed (`cached`) until a change under
   the new `ver_base` arrives for it, and the hub sends every held doc of that owner again.

### Subscribing and resuming

5. A `sub` without `version` is answered by a `tx` carrying the doc (its data at the owner's
   current `ver_g`, taken under the writer's lock) and then `ready {id, version}` naming that
   version. `ready` before any `tx` carrying the doc is an error (`ready_before_data`).
6. A collection's first `tx` carries the data of every member. A member added later has its data
   in the same `tx` as the `members` change; a member removed has its last change in the same
   `tx` as its removal. A `tx` never lists a member whose data the tab cannot have
   (`member_without_data`).
7. A `sub` with the tab's held `version` is a **resume**. The hub answers:
   - `ready {id, version, unchanged: true}` with no `tx`, only when `version` is exactly the one
     the tab sent (`unchanged_mismatch` otherwise, so data from an old `ver_base` is never
     confirmed this way);
   - the doc again in a `tx`, then `ready`;
   - a `tx` with `{kind, key, gone: true}`, then `ready`.
8. A tab receives changes only for docs it subscribed, has a `sub` in flight for, holds as a
   member of such a collection, or was pushed in a change marked `pushed` (`unsubscribed_change`). After `unsub` is answered, nothing more
   comes for that doc.

### Requests and answers

9. Each id is answered exactly once (`double_answer`, `unknown_id`), by the message its request
   type names (`wrong_answer`), on its own connection (`wrong_connection`). A reused id is an
   error (`duplicate_id`). Presence with an `id` is an error (`presence_with_id`). The hub
   sends `ack {id}` for each `method` as soon as it receives it, before the `result`
   (`result_before_ack`), and once (`double_ack`); an `ack` for an id that is not an open
   `method` is an error (`ack_not_method`). A missing `ack` is how a tab notices a
   half-open connection early: a method not acked within `max(1 s, 2 × the measured ack
   time)` closes the connection as dead, and rule 14 applies.
10. A method's `result` lists in `versions` `{owner, ver_base, ver_g}` for every owner the action
    changed; an empty list says it changed nothing. The hub sends that `result` after every
    `tx` of those owners up to those `ver_g` that touches this connection's subscriptions, so
    when the answer arrives the tab already holds the action's effect on what it shows.
11. A refused method answers `result {id, error}` and changes nothing.

### Offline and drain

12. Nothing is sent on a connection before its `welcome` (`before_welcome`), and `welcome` is
    sent once (`welcome_not_first`).
13. `offline` means the hub is stopping. The tab opens a new connection, waits for its
    `welcome`, resumes every held doc there with its `version`, and sends every new message
    there; sending on the old connection after `offline` is an error (`send_on_offline`). The
    old hub still answers every open id on the old connection, and closes it when the
    connection has no jobs left, or at its timeout. A request still in transit when the hub
    closes an idle connection is never run, and rule 14 sends it again. A request that reaches the hub after its
    `offline` is not run: it is answered `{class: "transient", why: "offline"}` (`nosub` for a
    `sub`); an `unsub` still runs.
14. When a connection closes with ids still open, the tab sends every one of them again on the
    next connection, each with a new id; a method keeps its `req`, so it runs at most once
    (rule 16). Nothing is reported lost, and the tab never guesses whether an action ran. Every
    doc subscribed only on that connection becomes `cached` and is resumed on the next
    connection.

### Request keys

16. The source that runs a method records its `req`, scoped to the actor, together with the
    action's answer, in the same commit as the action's effect, and keeps it longer than any
    tab takes to reconnect. A `method` whose `req` the source has recorded is not run again: it
    is answered with the recorded `result` and `versions`. One still running is answered when
    that run ends. A refused method and a dry run record nothing, since they changed nothing.
    The record lives with the source's committed state, not in a hub, so a resend reaching
    another hub process after a restart finds it.

### Cache

15. A doc restored from the local cache is `cached`: shown, never acted on, and confirmed only by
    the answer to its resume (rule 7). A cache written under an old `ver_base` is answered with
    fresh data or `gone`, never `unchanged`.

## Fixtures

Each file in `fixtures/` is one conversation, from the tab's side:

```json
{
  "name": "20-fault-dropped-tx",
  "about": "one sentence",
  "start": {"build": "b1", "cache": [{"kind", "key", "owner", "version", "data"}]},
  "steps": [
    {"event": "connect"},
    {"from": "server", "msg": {"type": "welcome", "…": "…"}},
    {"from": "client", "msg": {"type": "sub", "…": "…"}, "conn": 1},
    {"event": "close", "conn": 1}
  ],
  "expect": {"docs": {"board/b1": {"version": {}, "data": {}, "cached": false}},
             "open": [], "resync": ["board/b1"], "resend": [], "reload": false}
}
```

- `start` is optional: the tab's build, and docs restored from its cache.
- A step is a message `from` the `client` or the `server`, or an `event`: `connect` opens a new
  connection, `close` closes one. `conn` names a connection by its number (1 for the first);
  without it a step uses the newest.
- `expect` lists only what the fixture is about. `docs` maps `kind/key` to fields of the
  replayer's doc model (`owner`, `version`, `data`, `cached`, `gone`, `members`, `flux`,
  `viewers`, `lock`, `not_live`, `by`, `error`); `open` is the ids still unanswered; `resync`
  the docs the tab must resume; `resend` the ids rule 14 sends again; `reload` whether
  `welcome` named another build; `actor` the tab's actor. A fixture of a refused conversation
  expects `{"violation": {"code", "step"}}`, with `step` the zero-based index of the step the
  replayer refuses.

The fault matrix: `20`–`21` a dropped `tx`, `22` reordered `tx` of one owner, `23` `tx` of two
owners in either order, `24` a duplicate `ver_g`, `25` a `ver_base` change, `26`–`27` a hub
restart with requests open (`14` an action in transit when the hub closes), `28`–`29` a cache from an old `ver_base`. Fixtures `40` and up are
conversations a replayer must refuse.

A link client's tests feed it the server steps and compare its state and its outgoing messages
with `expect` and the client steps.

### Replaying a fixture against a hub

A fixture that a correct hub can produce carries a `hub` section, which both replayers ignore. It
says what the hub holds and what happens upstream, so a hub in any language replays the same
conversation:

```json
"hub": {
  "ver_base": "hub-1", "build": "b1", "actor": "user:ann",
  "sources": [{"owner": "router:r1", "ver_base": "r1-a", "ver_g": 4, "kinds": ["board"],
               "docs": [{"kind": "board", "key": "b1", "data": {"name": "Main"}}]}],
  "relations": {"board": {"owner": {"kind": "user"}}},
  "events": {"5": [{"op": "commit", "owner": "router:r1", "changes": [{"kind": "board", "key": "b1", "patch": {"x": 1}}]}]}
}
```

- `sources` are the owners at the start: their `ver_base`, current `ver_g`, the kinds they own,
  and their docs, each with `data` and optionally `members`, `ver_g` (the transaction that last
  changed it, the owner's `ver_g` when absent) and the fields of a change.
- `relations` are the kinds' relation declarations, `{field: {kind, many?, push?}}`.
- `events` maps a step's index to the operations that happen just before it: `commit` (the owner
  commits `changes`, at `ver_g` when given, else its next), `viewed` (another actor's presence),
  `restart` (the owner starts again under `ver_base`), `hub` (a new hub process under `ver_base`
  takes every later `connect`), `stop` (the hub says `offline` and drains), `fault` (`drop`,
  `duplicate` or `reorder` the next `tx` on connection `conn`) and `inject` (a `tx` arrives on
  connection `conn` as it is, a fault upstream of the hub).

The test sends the client steps to the hub in order and processes what the hub has received
whenever a server step finds nothing waiting on its connection. A `close` drops what the hub has
not yet processed on that connection. The hub passes the fixture when the conversation it produced
replays to the fixture's `expect` with no violation, and each connection received the same server
messages as the fixture, in an order the rules allow.
