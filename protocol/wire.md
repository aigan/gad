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

## Scope

This document and the fixtures in `fixtures/` are the contract of one hop: a page and its hub.
They define nothing about the hop behind the hub, between a hub and the sources it serves docs
from.

- **The hub-to-source contract is the consumer's.** Whoever builds a hub writes that contract and
  its fixtures, and owns them, unless a later recorded agreement with gux moves them here. No
  fixture in `fixtures/` is a conversation of that hop, and no rule below is a rule of it.
- **It lives beside the copy of this directory, never inside it.** The copy is replaced whole and
  never edited (`README.md`), so a consumer's own contract and fixtures go in a directory of
  their own next to it.
- **What it settles is its own.** How many upstream subscriptions a doc takes whatever the number
  of tabs, how a hub resumes after a source or the hub itself starts again, what a hub answers
  for a doc it subscribes upstream and whose source has not made it yet, how a source and a hub
  of different versions talk, and the upstream transport: one JSON object per line, for example.
  *Transport* below is the framing of the page's WebSocket and says nothing about that hop.
- **This document names sources only as a tab sees them.** A *source*, an *owner*, what happens
  *upstream* and a fixture's `hub` section say what a hub holds and what a tab can observe through
  it. They do not say how a hub learns it from a source.

## Transport

- One WebSocket per tab, text frames, one JSON object per frame. The framing is Gad's own
  (RFC 6455: handshake, masked client frames, lengths, ping and pong, close, backpressure).
- **Heartbeat.** The hub sends a WebSocket ping every 20 s. Either side treats a connection that
  has delivered no frame for 60 s as dead and closes it. The heartbeat is framing, not a JSON
  message, and no fixture carries it. A page cannot see a ping, so a tab that waits for an
  answer counts messages instead, and a hub says `working` for a request that takes time
  (rule 18).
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
  Only `transient` may be retried. When a tab retries is its host's policy, backoff being the
  link client's default: the protocol sets no retry time. That is apart from the protocol's
  deadlines, which no retry policy changes: the 60 s silence (*Transport*, rule 18), the wait
  for an `ack` (rule 9) and a draining hub's timeout (rule 13) each end a connection or a wait, and
  none of them sends anything again by a clock. What a closed connection left open is sent
  again on the next connection (rule 14), whenever the tab opens it.

## Client to hub

Every message except presence carries an `id`, a positive integer unique for the tab's lifetime
(a counter that never resets, across connections). Each id is answered exactly once, on the
connection it was sent on, when its answer is ready: answers come in any order (rule 17). A
connection's unanswered ids are its **jobs**; the tab and the hub count them the same way.

| Message | Answered by |
|---|---|
| `{type: "sub", id, kind, key, version?}` | `tx` carrying the doc, then `ready {id, version}`; or `ready {id, version, unchanged: true}`; or, for a resume of a doc its source no longer has, a `gone` `tx`, then `ready {id}`; or `nosub {id, error}` |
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
| `{type: "ready", id, version?, unchanged?}` | Answers `sub` (with `version`, except after `gone`: rule 7) and `unsub` (without) |
| `{type: "nosub", id, error}` | Answers a `sub` the hub cannot serve. After `not_found` the hub keeps the request (rule 8) |
| `{type: "ack", id}` | The hub has received `method` `id`. It answers nothing: the `result` still follows |
| `{type: "working", id}` | The hub is still serving request `id`, sent every 20 s while it is open (rule 18). It answers nothing: the answer still follows |
| `{type: "result", id, result?, error?, versions?}` | Answers `method` (`versions` required unless `error`), `flux` and `unflux` (no `versions`) |
| `{type: "offline"}` | The hub is stopping; see *Offline and drain* |

### A change

Each entry of `tx.changes` is `{kind, key, …}` with at most one body:

- `data` — the doc's whole data, replacing what the tab holds;
- `patch` with `base` — an RFC 7396 merge patch (objects merge, `null` deletes a key, anything
  else replaces) that applies only to the doc at `ver_g` = `base` under the same `ver_base`.
  The whole doc as `data` is always enough in its place: `patch` is an optimisation, to remove
  if it ever complicates things;
- `gone: true` — the source no longer has the doc. The tab keeps what it showed, as deleted,
  and the subscription ends on the connection the `tx` came on. Each connection that subscribes
  the doc gets its own `gone`, as two do while a hub drains (rule 13), and a doc that is `gone`
  is not resumed (rule 14).

A change with no body changes only the doc's fields below. Optional fields, each replaced whole:

- `members: [{kind, key}, …]` — on a collection, pointers to its member docs, in order. It is
  always a list, `[]` for an empty collection, and carries nothing of a member: a member's data
  and version come in the member's own change (rule 6);
- `flux: {field: {by, value}}` — fields other actors are about to change; `null` clears it;
- `viewers: [actor, …]` — who else is looking at the doc, from presence; `null` clears it;
- `lock: {why}` — the source or a gate locked the doc; `null` clears it;
- `not_live: {why}` — the source says it cannot keep the doc live; `null` clears it;

  A tab changes one of these four only when a change carries it, so a `data` change that carries
  no `lock` leaves a locked doc locked, and `lock: null` unlocks it. A doc the hub sends whole
  therefore carries all four, `null` for each one its source has not set: the answer to a `sub`,
  a resume that is not `unchanged` (rule 7), a `pushed` doc, and a whole doc sent in place of a
  patch (rule 3). The tab may hold one of them from before it lost the doc or the connection: a
  member that was locked when it went `gone` and is made again, a `not_live` its source cleared
  while the tab was away. Without the `null` the tab would keep showing it;
- `by` — the actor whose action made this change;
- `pushed: true` — the hub sent this doc unasked, whole, because a doc the connection
  subscribes, or one being sent to it, names it: as a member of a collection (rule 6), or
  through a relation that is pushed. Membership is always pushed. For a relation pushing is the
  default: a declared relation with no `push` setting is pushed, as is one declaring
  `push: true`; only `push: false` opts out, and such a relation is never pushed. The hub has
  subscribed the connection to a pushed doc: it counts as subscribed until the tab sends `unsub`
  for it. A doc the tab sent `sub` for and the connection does not subscribe, its `sub` answered
  `not_found` or the doc `gone` since, is pushed the same way when its owner makes it (rule 8).
  The hub pushes a named doc when it sends the doc that names it. After that a tab can
  rely on this: while a doc the connection subscribes names it, and the connection neither
  subscribes the named doc nor has unsubscribed it, a change that leaves the named doc in its
  source is sent whole and marked `pushed`. That is how a named doc no source had arrives when
  its owner creates it, how one that went `gone` comes back when its owner makes it again, and
  how one the tab did not resume arrives when it changes after its naming doc was resumed
  `unchanged` (rule 7). A hub must not push a doc the connection already subscribes, one the
  tab unsubscribed on that connection until the tab sends `sub` for it, or one that the tab did
  not send `sub` for and no doc the connection subscribes names: once the naming doc stops
  naming it, or the tab unsubscribes the naming doc, nothing more is pushed for it. Releasing a pushed doc nobody read is the tab's
  choice, after its grace.

## Rules

### Order and application

1. Messages on one connection arrive in the order they were sent. That is the order of delivery,
   in each direction, and nothing more: it does not say in what order a hub serves the requests
   it received, or answers them (rule 17). Across owners there is no
   order: one owner's `tx` and another's may come either way round, and the tab accepts both.
   That holds for a pushed doc and the doc that names it: either one's `tx` may come first. A
   hub sends the pushed doc's first where it can (rule 6).
2. A tab applies a change only when its `tx`'s `ver_g` is above the doc's held `ver_g` under the
   same `ver_base`. An older or equal one is dropped. A repeated `tx` therefore changes nothing.
3. A patch whose `base` is not the doc's held `ver_g` (or whose `ver_base` differs) is not
   applied: a `tx` that touched the doc was lost. The tab resumes the doc (sends `sub` with its
   held `version`). A tab does not detect loss from gaps in `ver_g`: a connection receives only
   the owner's transactions that touch its subscriptions, so gaps are normal. A hub may send the
   whole doc wherever it could send a patch, and does when the connection was not sent the
   version the patch builds on: `patch` is an optimisation, to remove if it ever complicates
   things.
4. A `tx` whose `ver_base` is new for its owner means the owner started again. Every doc the tab
   holds from that owner under another `ver_base` is unconfirmed (`cached`) until a change under
   the new `ver_base` arrives for it, and the hub sends every held doc of that owner again.

### Subscribing and resuming

5. A `sub` without `version` is answered by a `tx` carrying the doc (its data at the owner's
   current `ver_g`, taken under the writer's lock) and then `ready {id, version}` naming the
   version of that `tx`. The doc may change while the `sub` is served, so a live `tx` of it may
   reach the tab on either side of the answering `tx`, also between it and the `ready`: rule 2
   keeps the newer, and a hub sends such a change whole until the connection was sent the
   version a patch builds on (rule 3). The `ready` therefore need not name the version the tab
   holds when it arrives. It is right when it names a version at which a `tx` on its connection
   carried the doc whole since the `sub`, and, with no `version`, only when one carried the doc
   `gone` (rule 7); anything else is `ready_version`. `ready` names what its own
   connection sent, whatever another connection delivered first (rule 13). `ready` before any
   `tx` on its connection carrying the doc, as `data` or `gone`, is an error
   (`ready_before_data`). A collection's `ready` speaks for the list alone: the tab holds its
   membership, and nothing is said about any member.
6. A collection's `members` is a list of pointers, and the list is its own delivery. Nothing
   about a member rides on its list's answer: not its data, not its version, not its resume.
   The hub delivers each listed member as a pushed doc (`pushed` above): whole, marked `pushed`,
   in its owner's own `tx`, and subscribed for the connection until the tab's `unsub`. The
   member's `tx` is the list's when the list's owner owns the member too; which owner holds a
   member makes no other difference.
   - The hub pushes a member when it sends the list and when a `members` change names it. After
     that a tab can rely on this: while the connection subscribes the list and the list names
     the member, and the connection neither subscribes the member nor has unsubscribed it, a
     change that leaves the member in its source is sent whole and marked `pushed`. So a listed
     member no source had arrives when its owner creates it, one that went `gone` when its owner
     makes it again, and one the tab did not resume when it changes after its list was resumed
     `unchanged`. A hub must not push a member the connection already subscribes, one the tab
     unsubscribed on that connection, or one whose list no longer names it or is no longer
     subscribed.
   - A listed member whose data the tab does not hold is loading, never a violation. The tab may
     send its own `sub` for it; for a member no source has, that `sub` is answered `nosub`
     (`not_found`).
   - A member a list no longer names stays subscribed until the tab's `unsub`. A member its
     source removes arrives `gone`; the list names it until the list changes. `gone` ends the
     member's subscription, so unless the tab sends `sub` for it, a later change of that member
     comes marked `pushed` or not at all (rule 8).
   - A hub sends a pushed member's `tx` before the `tx` that names it where it can, and a tab
     accepts either order (rule 1). The list first costs a tab that reads the row before the
     member's `tx` arrives one `sub` and one repeated body.
   - When a tab sends several `sub`s at once, at the `welcome` or again after a connection
     closed, it sends what a doc names before the doc, so a list sent again pushes only the
     members the connection does not subscribe. A list first read later than its rows' docs were
     held is asked for when it is read, which costs one repeated body for each member that
     list's answer pushes.
7. A `sub` with the tab's held `version` is a **resume**. The hub answers:
   - `ready {id, version, unchanged: true}` with no `tx`, only when `version` is exactly the one
     the tab sent and still holds (`unchanged_mismatch` otherwise, so data from an old
     `ver_base` is never confirmed this way);
   - the doc again in a `tx`, then `ready`;
   - a `tx` with `{kind, key, gone: true}`, then `ready {id}` with no `version`
     (`ready_version` when it carries one).

   `unchanged` answers for the doc alone. A collection's `unchanged` says its list stands and
   nothing about any member: each member has its own resume, since versions of different owners
   are never compared. An `unchanged` answer brings nothing of what the doc names, member or
   pushed referent: a tab sends its own `sub` for a named doc it holds and does not subscribe.
   The hub never answers `unchanged` for a doc it sent on this connection at another version; it
   sends the doc again.
8. A tab receives changes only for docs it subscribed, has a `sub` in flight for, or is pushed
   in that change, marked `pushed` (`unsubscribed_change`). Being listed in `members` subscribes
   nothing: a member the tab has not subscribed needs the mark like any pushed doc, in its
   list's own `tx` too. After `unsub` is answered, by `ready {id}` with no `version`
   (`ready_version` when it carries one), nothing more comes for that doc on that connection
   until the tab sends `sub` for it. The `gone` a doc went by may arrive again, from another
   connection's hub or repeated by the transport: rule 2 drops it, it ends the subscription on
   the connection it came on, and it is no change the tab did not subscribe.

   A `sub` stands until the tab's `unsub`, whatever its answer did. After `nosub` with
   `not_found` the connection subscribes nothing, and after `gone` the subscription has ended,
   but the hub keeps the tab's request on that connection. A tab can rely on this: until it
   sends `unsub` for the doc or the connection closes, a change that makes the doc in its source
   is sent whole and marked `pushed`, and the connection subscribes the doc from then on, as for
   any pushed doc. So a page opened on a doc no source has yet draws it when its owner creates
   it, and one whose doc was removed draws it when it is made again, with no doc naming it. A
   tab that stops wanting such a doc sends `unsub` for it. The request is the connection's: on
   a new connection the tab sends its `sub` again (rule 14 for an open one; a tab does the same
   for a doc it holds and no connection subscribes). A `nosub` of another class keeps nothing:
   `transient` is the tab's to retry, and `denied` and `internal` end the request.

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
17. Answers come in any order. An answer is paired with its request by `id` alone, and the order
    answers arrive in says nothing about the order the requests were sent in. A hub serves a
    request when it arrives and makes none wait for another: requests take different times, and
    a slow one holds back only what this rule names. On one connection, the requests of one
    **order class** about one doc are served in the order they were sent. The classes are `sub`
    with `unsub`, `flux` with `unflux`, and `viewed` with `leaving`. So an `unsub` sent behind
    the `sub` of its doc ends that subscription however long the `sub` took, a `sub` sent behind
    an `unsub` leaves the connection subscribed, and the last `flux` or `unflux` of a field
    stands. An answer to a request while an earlier request of its class, doc and connection is
    still open is an error (`answer_order`).

    Everything else is independent. No request waits for one about another doc, for one of
    another class, or for one on another connection. A `method` waits for nothing and holds
    nothing back: a hub hands it to its owner when it arrives, and in what order an owner runs
    the actions it is handed is the owner's own, within rules 10 and 16. Authorization carries
    no order either: a hub decides what an actor may read or do from the source's state and the
    actor, never from which request it served first. A tab sends a named doc's `sub` before its
    list's (rule 6), so no `sub` can be what allows a later one.
18. A request that takes time shows a sign of life. A page cannot see a WebSocket ping
    (*Transport*), so a tab that waits for an answer can tell a slow request from a dead
    connection only by a message. For every request still open 20 s after the hub received it,
    the hub sends `working {id}`, and again every 20 s until it answers that id: a `sub` its
    source is still reading, a `method` still running after its `ack`, and a request that waits
    behind one of its order class (rule 17). A request answered sooner gets none. `working`
    answers nothing and says nothing about how long the request will take: the one answer still
    follows (rule 9). A tab counts it, as it counts every message, as its connection being
    alive. A connection with open ids that delivers no message for 60 s is dead: the tab closes
    it, and rule 14 applies. So a request may take any time while its hub keeps saying
    `working`, and a connection that says nothing is closed as before. The tab keeps no clock
    for a single request. A `working` for an id that is not open is an error
    (`working_not_open`), as is one on another connection than its request's
    (`wrong_connection`) and one for a `method` before its `ack` (`working_before_ack`).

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
    `sub`); an `unsub` still runs. The tab sends a request refused so again on the new
    connection, except a `sub` rule 14 ends.
14. When a connection closes with ids still open, the tab sends every one of them again on the
    next connection, each with a new id; a method keeps its `req`, so it runs at most once
    (rule 16). Nothing is reported lost, and the tab never guesses whether an action ran. One
    request is ended instead of sent again: a `sub` of a doc the tab no longer holds and the
    hub did not push. The tab's `unsub` of that doc may already be on the new connection, and
    the `sub` sent behind it would subscribe a doc nobody reads; a reader that comes back sends
    a `sub` of its own (fixture `66-released-sub-not-sent-again`). A method is never ended
    this way, whoever reads its doc. Every
    doc subscribed only on that connection becomes `cached` and is resumed on the next
    connection, unless a `sub` for it is already open on another connection: that `sub` is its
    resume, and the doc stays as it is until the answer. A doc that is `gone` is not resumed.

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
    the answer to its own resume (rule 7), by a change that applies to it (rule 2), or by a
    pushed change carrying its `data` at exactly the version held, whose body rule 2 drops. An
    answer about a list confirms none of its members. A cache written under an old `ver_base` is
    answered with fresh data or `gone`, never `unchanged`.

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
  the docs the tab must resume (below); `resend` the ids a close left open, each sent again unless rule 14 ends it; `reload` whether
  `welcome` named another build; `actor` the tab's actor. A listed member has an entry from the
  `members` change that names it: `data: null` and `version: null` say it is loading. A fixture
  of a refused conversation expects `{"violation": {"code", "step"}}`, with `step` the
  zero-based index of the step the replayer refuses.
- `resync` is what the replayers compute. A doc joins it when a patch does not apply to it
  (rule 3), when the only connection that subscribes it closes (rule 14), and at each `connect`
  when it is `cached` and no open connection subscribes it, as a doc of the start cache is. It
  leaves when its `sub` is answered `ready`, when a change applies to it, and when a pushed body
  confirms it (rule 15). A doc that is `gone` never joins. In a link client a doc joins at a
  close only when a reader holds it then, and never at a `connect`: it leaves out a doc
  restored from the cache, or pushed, that nothing reads.
  So a fixture that ends with such a doc to resume does not list `resync`, and the replayers'
  tests pin it (`test/protocol.test.mjs`, `test/test_protocol.py`).

Fixtures `01`–`19` are conversations a correct hub produces and a replayer accepts. Those about
members and pushed docs:

- `03` members of the list's own owner, pushed in the list's `tx` at first subscription and
  when added later, and a member the list drops, which stays subscribed;
- `13` the referent of a pushed relation, and a `push: false` relation that is not pushed;
- `15` a member another owner holds, its `tx` before the list's, beside a member no source has,
  which is a loading row;
- `16` a member another owner holds, added later, with the list's `tx` first: the order a hub
  avoids and a tab accepts;
- `17` a listed member no source has: the tab's own `sub` is answered `nosub`, then its owner
  creates it and the hub pushes it;
- `18` a pushed member that goes `gone` while its list still names it;
- `19` a pushed change at exactly the version held, confirming a cached member.

The fault matrix, `20`–`29`: `20`–`21` a dropped `tx`, `22` reordered `tx` of one owner, `23`
`tx` of two owners in either order, `24` a duplicate `ver_g`, `25` a `ver_base` change,
`26`–`27` a hub restart with requests open (`14` an action in transit when the hub closes),
`28`–`29` a cache from an old `ver_base`. A replayer accepts these, except `29`, an `unchanged`
for another version than the one held (`unchanged_mismatch`).

Fixtures `30`–`37` are conversations a replayer accepts, each ending where one rule decides the
outcome:

- `30` a cached member whose pushed `tx` is lost: its list is sent again and answered, and the
  member stays `cached` with its own resume open (rule 15: an answer about a list confirms none
  of its members);
- `31` a pushed body older than the version held, which confirms nothing (rule 15);
- `32` a body at exactly the version held without the `pushed` mark, while the doc's own resume
  is open, which confirms nothing (rule 15);
- `33` a draining connection whose `tx` removes one member and pushes another while the new
  connection is open: the pushed doc is subscribed on the connection its `tx` came on, so it is
  `cached` when that connection closes (rule 14). The list is not: the `sub` open for it on the
  new connection is its resume;
- `34` a `gone` `tx` the transport repeats: the first ended the subscription, and rule 2 drops
  the second, which is no change the tab did not subscribe (rule 8);
- `35` a `gone` `tx` that arrives after the `tx` pushing the doc made again: rule 2 drops it, and
  it is not the `gone` the doc went by, so the subscription the push made stays and the change
  that follows is accepted (rule 8);
- `36` a `sub` answered `nosub` (`not_found`) for a doc nothing names: its owner creates it, and
  the hub pushes it and subscribes the connection (rule 8);
- `37` a subscribed doc that goes `gone` and is made again: the hub pushes it, nothing naming it
  (rule 8).

Fixtures `66`–`68` are conversations a replayer accepts:

- `66` a `sub` its connection left open, for a doc the tab no longer holds, which is ended and
  not sent again (rule 14);
- `67` an action answered after a `sub` sent behind it, its `tx` still before its `result`
  (rules 17 and 10). A hub may send the same messages in another order: the in-memory hub runs
  an action that does not wait at once, so its `tx` comes before the later `sub`'s answer;
- `68` a live `tx` that carries the doc whole between the `tx` that answered a `sub` and its
  `ready`, which names the answering `tx`'s version (rule 5). The in-memory hub sends that
  `ready` before the live `tx`, the other order.

Fixture `70` is a conversation a replayer accepts: a `sub` and an acked `method` that each take
long enough to say `working`, twice, before their answers, beside a `sub` answered at once,
which says nothing (rule 18).

Fixtures `40`–`65`, `69` and `71`–`72` are conversations a replayer must refuse, each for one violation. `45` is a
member's data in its list's `tx` without the `pushed` mark (`unsubscribed_change`). `56` is
fixture `18`'s conversation followed by a change of the gone member without the mark: `gone`
ended the subscription the hub made (`unsubscribed_change`). `57` is a drain during which both
connections subscribe a doc that is patched and then removed: each connection gets both `tx`,
the new connection's dropped by rule 2, each `gone` ends its own connection's subscription, and
the change that follows on the new connection is refused (`unsubscribed_change`). `58`–`60` are
a `ready` whose `version` its request does not allow (`ready_version`): none after a `tx`
carrying the doc, one after `gone`, and one answering an `unsub`. `61`–`62` are a `ready` its
own connection sent no `tx` of the doc for (`ready_before_data`): the doc came on the draining
connection only, and only a patch came. `63`–`65` are a dropped change after the subscription
ended that is not the `gone` the doc went by (`unsubscribed_change`): an older `gone`, a `gone`
at the version a doc that is not gone holds, and data at the version of the `gone`. `69` is an
`unsub` answered while the `sub` of its doc, sent ahead of it, is still open (`answer_order`).
`71` is a `working` for a `sub` already answered (`working_not_open`), and `72` one for a
`method` the hub has not acked (`working_before_ack`).
A listed member without data is no violation, and no fixture refuses one.

A drain during which both connections subscribe one doc takes two hubs that answer at the same
time, which the replay against a hub (below) does not produce, so no accepted fixture holds one.
The replayers' tests hold two: the doc goes `gone` on the old connection and the new one closes
before its own `gone`, and the answer to a resume arrives after the old connection's `gone`.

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
- `relations` are the kinds' relation declarations, `{field: {kind, many?, push?}}`; `push`
  absent means pushed, and only `push: false` opts out, as for `pushed: true` above.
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
messages as the fixture, in an order the rules allow. A `working` step is left out of that
comparison: a hub sends it by its clock (rule 18), and a replay passes no time.
