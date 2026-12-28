# The Gad source hop

This document defines the link between a hub and a *source*: a process that owns docs.
This is the hub-to-source connection described separately from the page connection in `wire.md` (`wire.md`, *Scope*). gad owns it
by the owner's agreement of 2026-11-14.

**On this connection, the source serves requests and the hub sends them.** The messages, their shapes and
the rules are those of `wire.md`, read with *source* for hub and *hub* for tab, except where this
document says otherwise. A rule cited as *rule N* is a rule of `wire.md`; a rule of this document
is cited as *source rule N*. The fixtures in
`source-fixtures/` are conversations of this hop that both reference replayers, `replay.mjs` and
`replay.py`, must accept or refuse. Where this document and a fixture disagree, both are wrong
until they are made to agree.

## Scope

- **One connection joins one hub and one source, and a source is one owner.** `welcome` names the
  owner, and every `tx` on the connection is that owner's (`shape` otherwise).
- **Which source serves a doc is the consumer's configuration.** A key has no grammar
  (`wire.md`, *Names and versions*) and several sources may own one kind, so the consumer tells the
  hub, with each source connection, which docs that source serves. The hub sends a doc's `sub` and
  its actions to that source alone. A tab's `sub` of a doc no source is configured for is answered
  `nosub` (`not_found`) by the hub itself, which keeps the request (rule 8).
- **The consumer configures the connection**: who dials, the socket, a relay through ssh, who
  may connect, and when a closed connection is opened again. The roles do not follow from who
  dialled: the source sends `welcome`.
- **A source may read as well as own.** From `proto` 2 a source subscribes to docs of other owners,
  and acts on them, through the hub and on this same connection (*A source that reads*). Which
  owner serves such a doc is the hub's configuration, as for a tab.
- **What this version leaves out** is listed under *Left out of `proto` 2*.

## Transport

- One JSON object per line. A line is the object as JSON text in UTF-8, with no line feed inside
  it, followed by one line feed (`\n`). A string's own line feed is written `\n` as JSON does. The sender may choose the JSON representation: the order of keys, spaces, whether a character above ASCII is
  written raw or as `\u` escapes, and how a number is written: `1.0` and `1e0` are the integer 1.
  A receiver parses the line and compares values.
- A line is at most 16 MiB. A line that is longer, is not UTF-8, or is not a JSON object with a
  `type` ends the connection: the receiver closes it. There are no close codes.
- **Heartbeat.** A line stream has no ping, so the heartbeat is a message. Either side sends
  `{type: "alive"}` when it has sent nothing for 20 s, and any message counts as sending, a
  `working` too. Either side treats a connection that has delivered nothing for 60 s as dead and
  closes it. `alive` carries no `id`, answers nothing and changes nothing. The hub sends it from
  its `hello` on and the source from its `welcome` on, until the connection closes, also on a
  connection that said `offline`: rule 13 does not count it as sending.
- `working` (rule 18) reports that a particular request is still being served. `alive` reports
  that the connection is active, without referring to any request.

## Messages

Use the messages defined in `wire.md`, with the changes below.

| Message | Change on this hop |
|---|---|
| `welcome` | Adds `proto`, an integer of 1 or more, and `owner`, the owner represented by the source. `ver_base` is that owner's. `actor` names the identity the source assigned to its peer |
| `{type: "hello", proto, build, actor?}` | New, from the hub: its first message on every connection, sent once (`hello_not_first`). `build` is a non-empty string naming the hub's code. `actor` comes from `proto` 2 (source rule 21) |
| `{type: "alive"}` | New, from either side: the heartbeat (*Transport*) |
| `method`, `flux`, `unflux`, `viewed`, `leaving` | Each adds `actor`: the actor of the tab that sent it |
| `nosub` | With the class `not_found` it adds `version`, `{ver_base, ver_g}`; with another class it carries none |
| `sub` | No `offset` (*Left out*) |
| a change | No `append` and no `tentative` (*Left out*) |
| `sub`, `unsub`, `method` from the source | New in `proto` 2: the source's own requests, in the shapes a tab sends them, so a `method` carries no `actor` and a `sub` no `offset` (source rule 19) |
| `tx`, `ready`, `nosub`, `ack`, `working`, `result` from the hub | New in `proto` 2: the hub's answers to the source's requests, with the same shapes as its answers to a tab, so a `nosub` carries no `version` (source rule 19) |

## Rules

### The version of the hop

1. `proto` identifies the supported version of this protocol; this document defines version 2.
   The source sends its version in `welcome`, and the hub sends its version in `hello`.
   Both then use the lower of the two versions. A peer
   speaks every version from 1 to its own, so a newer source and an older hub, or the reverse,
   hold the conversation the older one knows. A peer never sends a message or a field of a
   version above the one spoken (`above_proto`). The hub has read `welcome` before it sends
   `hello`, so it knows the version spoken when it writes its `hello`; the source knows it when
   that `hello` arrives.
2. `welcome.build` and `hello.build` name each side's code, for the other to show. A difference in build does not cause either peer to reload or close the connection.
   Only `proto` determines which protocol version the peers use.

### Identity

3. `welcome.actor` is the identity the source gave the connection, as on the page hop. The consumer decides whether to admit a
   hub (*Scope*); a source acts on the `actor` of a message only because it
   admitted its peer as a hub.
4. A message's `actor` is the actor of the tab the hub received it from, the one that tab's own
   `welcome` named. The source runs the action, sets the flux or counts the presence for that
   actor: `by` on the changes an action makes is that actor.
5. The request record of rule 16 is kept per `actor` and `req`. Requests with the same `req` from two different actors represent
   two separate actions. The source keeps each answer as long as it keeps the action's effect, whether
   the record is the library's own or a store of the host's: no count and no age drops one.

### Subscriptions

6. **One request per doc, whatever the number of tabs.** A doc's request remains registered on a connection
   from the hub's `sub` of it until the hub sends `unsub` for it, the connection closes, or the
   `sub` is answered `nosub` with another class than `not_found`. It remains registered while the `sub` is
   open, after its `ready`, and after `not_found` or `gone` (rule 8). A `sub` without `version`
   for a doc whose request remains registered is an error (`double_sub`). A `sub` with `version` is a resume
   (rules 3 and 7) and never that error. So a hub sends one `sub` at its first tab's `sub` and one
   `unsub` after its last tab's, and answers the tabs between from what it holds; a `sub` sent
   behind the `unsub` of its doc leaves the connection subscribed (rule 17).
7. **The hub subscribes to each member and referent separately.** The source does not push docs
   merely because another doc names them. The hub must send a separate `sub` for each member
   or referent its tabs need. There is one exception: when a request remains registered after
   `not_found` or `gone`, the source sends that doc whole and marked `pushed` when its owner
   creates it (wire rule 8).
8. **A doc the source has not derived yet.** A source that has to read or compute a doc before it
   can send it leaves the `sub` open until it has the doc, and says `working` for it as rule 18
   says. It answers the other requests meanwhile (rule 17). The hub in turn leaves its tabs' `sub`
   of that doc open. Deriving a doc is a transaction of the source: the doc is sent at the
   source's next `ver_g`, so a doc is never sent whole twice at one version with different data.
9. **A doc the source does not have.** A `sub` without `version` for it is answered `nosub` with
   `not_found`, which carries `version`: the source's `ver_base` and its current `ver_g`. That
   `ver_g` is 1 or more and above every version the source sent the doc at; a source that cannot
   know that takes its next `ver_g` for the answer. A `sub` with `version`, a resume, is never
   answered `not_found` (`wrong_answer`): the source answers it with a `gone` `tx` and `ready {id}`
   (rule 7). The hub needs the `version` when it holds nothing of the doc and a tab resumes it
   (source rule 16): the hub must send that tab a `gone` `tx`, using `{owner, ver_base,
   ver_g}` from `welcome.owner` and that `version`, then `ready {id}`. A tab's `sub` without
   `version` is answered `nosub` under the tab's own `id` with the source's `error` and no
   `version`, which the page hop's `nosub` does not have.
10. A doc the source sends whole carries all four of `flux`, `viewers`, `lock` and `not_live`, as
    a hub's does (`wire.md`, *A change*). A source that is reading a doc again says so with
    `deriving: true` on each change of the doc until the one that brings the new version, as
    required by `wire.md`; the hub holds the doc as deriving meanwhile, passes the mark on with each
    change, and sends it with the doc whole (`s29`).

### Presence

11. A `viewed` counts for the connection it came on, per actor and doc, until the `leaving` that
    takes it back. A `viewed` or a `leaving` that changes a doc's `viewers` is a transaction of
    the source, committed when it is served, at its next `ver_g`. When a connection closes, the
    source withdraws every count it carried and commits the changed `viewers` the same way, at
    once. So a resume of such a doc after the close is answered with the doc whole, not
    `unchanged`.
12. The hub forwards each tab's `viewed` and `leaving`, one for one. When a tab's connection
    closes, the hub sends `leaving` for each count that tab still held and withdraws its edits
    after one delay (1 s). For each field the hub forwards the newest standing edit with its
    actor. When that edit ends, the hub sends the previous standing `flux` if any, otherwise
    `unflux`. Ending an older edit leaves the owner's mark alone. A removed doc keeps no `flux`: the
    source drops it with the `gone`, and the hub drops its tabs' edits of the doc, so a doc made again
    at that id starts with none. A tab that reconnects
    within the delay and sends its `viewed` and
    standing `flux` again (wire rule 22) changes no doc. After every `welcome` of a source, the
    hub sends its tabs' standing `viewed` again, after sending its subscriptions.

### When either side starts again

13. **Ids.** A hub's ids are unique for the life of the hub process, across its connections to
    every source or to one: a new hub process starts at 1 again. A source keeps no id beyond the
    connection it came on.
14. **A source that starts again** has a new `ver_base`. On the next connection, whoever opens it
    (*Scope*), the hub sends `hello` and resumes every doc it holds of that source with its
    `version`; each is answered with the doc whole under the new `ver_base`, or with a `gone` `tx`
    under it when the source no longer has the doc, never `unchanged` (rule 7). Every open request
    is sent again with a new id, an action under its `req` and `actor` (rules 14 and 16): the
    source's record of it outlived the start.
15. **A connection that drops while both processes keep running.** Reconnect and resend requests
    as in source rule 14, but keep the existing `ver_base`. The source answers a resume with
    `unchanged` when it names exactly the version the source holds.
16. **A hub that starts again** holds nothing. It sends `sub` without `version` for each doc its
    tabs resume or ask for, and answers each tab from what the source sends: `unchanged` when the
    tab's `version` is the version the doc came at, the doc otherwise, `gone` by source rule 9.
17. **A source keeps a closed connection's docs wanted for 60 s.** A doc is *wanted* while a
    request for it remains registered. A source derives and watches only wanted docs, so it must not drop them
    as soon as the hub disconnects: for 60 s after a connection closes, the docs requested on that connection
    stay wanted. A request on a later connection keeps the doc wanted. Without such a request,
    the doc stops being wanted when the 60 s expires. The presence counts are not kept (source rule 11).
18. **A source that hands over** says `offline`, answers the ids open on that connection and closes
    it (rule 13). The hub sends nothing more there but `alive`. An owner has one writer, so the
    successor sends its `welcome` only after the old source has closed its connection. The hub
    sends `hello` on the next connection only when that connection is welcomed and the old one has
    closed at the hub's end too (`hello_before_close`), so no `tx` under the old `ver_base` reaches
    it after one under the new. It then resumes its docs and sends every new request there. When
    the next connection is opened, and what happens while no successor answers, are decisions for the consumer
    (*Scope*), subject to rule 13.

### A doc a source cannot read

A source that cannot read a doc answers its `sub`, a resume too, as `wire.md` rule 5 says: a `tx`
whose change has no body and sets `not_live`, then `ready {id}` with no `version`. When the hub holds data of
that doc from an earlier start of the source, it drops it: the data is no longer the source's word.
The hub then holds no data, answers its tabs' `sub`s the same way, and asks for the doc without a
`version` on the next connection. A tab that holds the doc keeps what it holds.

The answer commits nothing and takes no `ver_g` of its own: its `tx` names the source's current
one. Once the source reads the doc again it sends it whole at a later `ver_g`. Until it has sent it
whole or `gone`, it never answers a resume of it `unchanged`.

A hub that holds data of the doc from this start of the source keeps it, unconfirmed. It passes the
`not_live` to each tab at the version that tab holds (wire rule 2), answers a later `sub` of the doc
as wire rule 5 says, and sends none of the held data until a `tx` brings the doc whole or `gone`.

### What the hub tells its tabs

27. **A hub says when it cannot reach a source** (`wire.md`, rule 21). This rule adds no message
    to this hop: it specifies what the hub must tell its tabs when the source connection changes.
    - When the connection the hub uses to send requests closes, the hub cannot reach the owner represented by the source. It
      sends `upstream` with `down: {why}` to each tab connection that subscribes a doc it holds
      of that owner, and to any other tab connection before sending its first `tx` or `ready` about such a doc.
    - The hub keeps the docs and answers its tabs from them (*While no connection is up* in the
      `remote-source` concept). It makes no `tx`: `ver_base` and `ver_g` are the owner's alone.
    - On the next connection the hub sends `hello` and resumes every doc it holds (source rules
      14, 15 and 18). It relays each doc that comes whole or `gone`. When the last of those
      resumes is answered, it sends `upstream` with `down: null` to each tab connection it told.
      A doc whose last reader left meanwhile counts as answered.
    - A source that hands over (source rule 18) is away from the close of its connection until
      its successor answered the resumes, so the hub's tabs are told `down` and then `down: null`.
    - The hub does not wait for a doc it has requested but does not hold, whether its `sub` is
      open or was answered `not_found`: no tab holds data for that doc.

### A source that reads

These rules are `proto` 2. On a connection that speaks 1 none of their messages or fields is sent.

19. **The source can send its own requests to the hub on the same connection.** A source reads docs of other
    owners through its hub as a tab does: it sends `sub`, `unsub` and `method`, and the hub
    answers with `tx`, `ready`, `nosub`, `ack`, `working` and `result`. `wire.md` holds for that
    conversation as written, the source being the tab, with the changes of rules 20 to 26. A
    message's direction and type say which conversation it belongs to: a `sub` from the hub asks
    for a doc of the source's, a `sub` from the source for a doc of another owner. The source
    sends none of its requests before the hub's `hello`, which is what tells it the version
    spoken, nor on a connection that speaks 1 (`above_proto`).
20. **Each side has its own request ids.** Answers travel in the opposite direction from their
    requests, so the receiver can distinguish the two sets of ids: `ready {id: 1}` from the source answers the hub's
    request 1, and `ready {id: 1}` from the hub the source's. Equal values are normal (`s30`,
    `s31`), and each side counts as it likes. A source's ids are unique for the life of the source
    process, across its connections, as a hub's are (source rule 13). A hub keeps no id of a
    source beyond the connection it came on.
21. **The hub assigns an actor to the source's own requests.** From `proto` 2 `hello` carries `actor`, a
    non-empty string: the identity the hub gave the source, as `welcome.actor` is the one the
    source gave the hub. It is the same on every connection of that source; the consumer chooses this identity
    when admitting the source (*Scope*). A `hello` without it on a connection
    that speaks 2 or more is an error (`shape`), as is one with it on a connection that speaks 1
    (`above_proto`). A source's `method` carries no `actor`: the hub hands the action to the
    doc's owner with this one, so `by` on its changes is this actor and the request record
    (rule 16) is kept under it and the `req`. A source therefore never reuses a `req`, also
    after it starts again: it sends `<start>.<n>`, with `start` random for each start.
22. **Each doc comes under its own owner's version.** A `tx` the hub sends the source carries the
    `owner`, `ver_base` and `ver_g` of the doc's owner, never the hub's, and rules 1 to 4 hold
    per owner. A source reads only docs of other owners: a `tx` of its own owner sent to it is an
    error (`shape`), and its `sub` or `method` of a doc it serves itself is answered `denied`.
23. **The source subscribes to each doc separately.** Source rules 6 and 7 also apply when
    the source reads docs from the hub. A source sends one `sub` per doc whatever number of its parts read it
    (`double_sub`), and subscribes each member or referent it needs with a `sub` of its own. The
    hub pushes a doc only in this case: a doc whose request remains registered after `not_found` or `gone`, whole
    and marked `pushed`, when its owner makes it (rule 8).
24. **A connection that drops, or a hub that starts again.** On the next connection, after the
    hub's `hello`, the source resumes every doc it reads with the `version` it holds and sends
    every request the close left open again, each with a new id and a `method` under its `req`
    (rules 14 and 16). The hub dropped the source's requests with the connection, as a tab's.
    A hub that kept running answers a resume at the version it holds `unchanged`. A restarted hub holds no docs and has forgotten the source's ids. The source continues
    its existing id sequence, while the hub starts its own at 1. To answer a resume, it reads the doc from its owner first, then answers `unchanged`, the doc whole, or a
    `gone` `tx` (rule 7). The two sides resume in any order: neither waits for the other.
25. **A source that starts again** holds nothing of what it read, unless it kept a cache, and
    counts its ids from 1. It subscribes what it reads without `version`. A cache is resumed as
    a tab's is (rule 15). An action it had open is for the source's application code to send again, under the same
    `req` only if it kept that `req`.
26. **A source that hands over** (source rule 18) sends no request of its own on the connection
    it said `offline` on (`send_on_offline`). The hub still answers the source's ids open there,
    and sends only those answers and `alive` on that connection. The successor reads on its own connection: as a
    source that started (source rule 25), or resuming what the old one handed it.

## Left out of `proto` 2

- **Streams.** A hub that serves each tab from the offset that tab holds needs the offset after
  every item, which `append` does not carry. Until a later version adds it, a `sub` carries no
  `offset` and a change no `append` (`shape`), and a doc with a stream is not served over this hop.
- **Tentative docs.** A tentative doc lives on one tab's connection, which this hop does not name.
  A change marked `tentative` is an error here (`shape`).
- **A cut of one doc per viewer.** A doc has one content for every actor: the hub holds one
  request for all its tabs. What an actor may read is decided per doc.
- **A reading source's flux and presence.** A source sends no `flux`, `unflux`, `viewed` or
  `leaving` of its own, and is not listed among a doc's `viewers`. A hub sends a reading source
  no `upstream` (`wire.md`, rule 21) for another owner it cannot reach: the source holds what it
  read as the hub sent it. What is left out above is left
  out of a source's reading too: no `offset`, `append` or `tentative` either way (`shape`). A
  source's `sub` of a doc with a stream is answered `nosub` `denied`, and a doc it reads that
  gains a stream reaches it as `gone`.

## Fixtures

Each file in `source-fixtures/` is one conversation as the hub sees it, in the format of
`wire.md`, *Fixtures*, with `"hop": "source"`. `client` is the hub and `server` the source.

- A step may carry `line` in place of `msg`: the message as it travels, one line with its line
  feed (*Transport*). A replayer parses it and goes on as with `msg`.
- `{"event": "restart"}` is the hub starting again (source rule 13). It comes only while no
  connection is open. The replayer forgets everything the hub held: its docs, its open and used
  ids, what it had to resume or send again. What the source read, and its ids, stay.
- `{"event": "restart", "of": "source"}` is the source starting again (source rule 25), under the
  same condition. The replayer forgets what the source read and its ids, and keeps the hub's.
  A fixture of protocol 1 has no such step: there a source that started is seen by its
  `ver_base` alone.
- `expect` may list `proto`, the version spoken on the connection whose `hello` came last: the
  lower of that `hello`'s `proto` and its `welcome`'s, `null` when the hub has sent none since it
  started. `docs`, `open`, `resync` and `resend` are the hub's, as a tab's are in `wire.md`;
  `reload` is always false.
- `expect` may list `reads`, the source's side of *A source that reads*: `actor`, the one the
  last `hello` named, `null` when it named none, and `docs`, `open`, `resync` and `resend` as
  above, for the docs the source read and the ids it sent.

Three more sections say what happens at each end, so that a hub and a source in any language replay
the same conversation. Both replayers ignore them.

```json
"source": {
  "owner": "source:r1", "ver_base": "r1-a", "ver_g": 4, "proto": 1, "build": "s1", "actor": "hub",
  "docs": [{"kind": "board", "key": "b1", "data": {"name": "Main"}}],
  "slow": [{"kind": "board", "key": "b2"}],
  "events": {"7": [{"op": "commit", "changes": [{"kind": "board", "key": "b1", "patch": {"x": 1}}]}]}
},
"tabs": {
  "actors": {"1": "user:ann"},
  "events": {"3": [{"op": "sub", "tab": 1, "id": 1, "kind": "board", "key": "b1"}]},
  "sent": {"1": [{"type": "tx", "…": "…"}, {"type": "ready", "id": 1, "…": "…"}]}
}
```

- `source` is the source at the start: its owner, `ver_base`, current `ver_g`, the `proto` and
  `build` its `welcome` gives, the `actor` it takes the hub for, and its docs, each as in a `hub`
  section's `sources` (`wire.md`, *Replaying a fixture against a hub*). `slow` lists docs it has
  not derived: the `sub` of one is answered only after a `derive` event.
- `source.events` maps a step's index to what happens at the source just before it: `commit`
  (`changes`, at `ver_g` when given, else its next; with `lost: true` the source commits and its
  `tx` never reaches the hub, a fault on the link), `derive` (`kind` and `key`: a slow doc is
  ready, in a transaction at the source's next `ver_g`, and its open `sub` is answered at it),
  `restart` (the source starts again under `ver_base` at `ver_g` 1, or at `ver_g` when given, with every doc it has derived
  and none slow, its request record kept, with `docs` in place of the ones it had when given) and
  `stop` (the source says `offline`; a `restart` follows when its connection has closed). A
  `derive` and a slow doc's entry in `slow` may carry the `data` the doc is derived to.
- `tabs` is the hub's other side. `actors` names each tab's actor. `tabs.events` maps a step's
  index to what the tabs do just before it, each with its `tab`: the messages of `wire.md` as a
  tab sends them (`op` is the type: `sub`, `unsub`, `method`, `flux`, `unflux`, `viewed`,
  `leaving`, with the message's own fields) and `close` (the tab's connection closes). A hub
  `restart` step ends every tab's connection; a tab that sends afterwards is on a new one.
- `tabs.sent`, where a fixture is about it, maps a tab to the messages the hub sent it, in order
  and across its connections, without the `welcome` that opens each (rule 12). It holds the
  `upstream` messages of source rule 27 like any other.
- The hub's own `proto` and `build` are in no section: a hub is driven with those of the
  fixture's `hello` step.
- `source.events` also holds what the source's own code asks of it as a reader: `sub`, `unsub`
  and `method`, each with the fields of the message it becomes and the `id` it is sent under. One
  without `id` is asked on a connection that speaks 1 and sends nothing (`s38`).
- `hub` is the hub's own side, in the shape of `wire.md`, *Replaying a fixture against a hub*:
  `sources` are the other owners, with their `kinds` and docs, and `events` what they do, by
  step: `commit` and `restart`, each naming its `owner`, and `hub`, a new hub process. `actor`
  is the one the hub serves this source as, `null` for a hub that knows none.
- **The action a fixture sends is `set`.** It merges its `params` into the doc's data (RFC 7396) in
  one transaction: one `tx` whose change carries that `patch`, its `base` and `by`, the message's
  `actor`, and a `result` with no `result` field and that transaction in `versions`. One source
  fixture compares the `why` of a refusal: `s48`, where the source refuses a stale version.

The hub passes a fixture when, driven by `tabs.events` and fed the server steps, it sends the
client steps, and `tabs.sent` where given. A source passes when, driven by `source.events` and fed
the client steps, it sends the server steps. A message of the reading conversation counts the same
way: the source's `sub` is a server step the source sends, and the hub's answer to it a client
step the hub sends. A `close` drops what either end sent on that
connection and the other had not received: the `result` of the first `method` in `s13` and `s14`.
An `alive` or `working` step is left out of both comparisons: each is sent by a clock, and a replay
does not advance time.

**Driving a source.** A fixture's server steps are in one order the rules allow, and a source may
send them in another: its own requests and its answers to the hub's are two conversations (source
rule 19), and nothing orders one against the other. `s30` lists the source's `sub` ahead of its
answer to a hub `sub` that came first, `s32` sends an action again after the hub's resume is
answered and `s34` before. So a source is compared as a hub is in `wire.md`, *Replaying a fixture
against a hub*. It handles each client step when it is fed. It passes when each connection was
sent the fixture's server messages, whatever their order, and the conversation it produced replays
to the fixture's `expect` with no violation.

- A driven source counts its ids from 1, and each reader op goes out under the `id` it carries.
  The requests a source makes by itself take the ids that follow: after a `hello` it resumes the
  docs it reads, in the order it first read them, and then sends again what the close left open,
  in the order it was sent (`s32`, `s34`).
- A `restart` op makes the source that welcomes the next `connect`. A connection still open then
  is the old source's, and closes at its `close` step (`s07`).
- After `stop` a source closes its connection itself once no id is open there, its own included,
  so the `close` step that follows a `stop` is the source's (`s22`, `s37`).
- A source says `no <kind> <key>` as the `why` of `not_found`, where `expect` holds an error
  (`s10`).
- A source refuses a `method` whose `version` is stale itself, as `wire.md` rule 11 says, with
  `denied` and the `why` `stale version` (`s48`). It does so after it looked in its request
  record: an action that already ran is answered from the record, whatever version it is sent
  again with (`s13`, `s14`).
- A fixture refused at a server step is a conversation no correct source produces. Its `source`
  section provides the inputs that could cause an incorrect implementation to send it: a read requested under protocol 1 (`s40`), a read asked after `stop`
  (`s44`), a second request, which takes the next id (`s45`), a doc removed while the hub was
  disconnected (`s27`), a commit marked `tentative`, which the source refuses (`s24`). Driven so, a source
  sends the server steps before the refused one and never that one, and what it sent in its place
  replays with no violation.
- A fixture refused at a client step is the hub's violation. Fed the client steps up to it, a
  source has sent the server steps before it. The source chooses how to handle the refused message,
  subject to *Transport*; gad's Python source ends the connection and sends nothing for it. In
  `s23` the source has already ended the connection it said `offline` on, with nothing open there.
- `s28` has no `source` section: its violation is the hub's toward a successor, and no one source
  sees both connections.

**Driving a hub.** A hub is compared the same way. It is fed each server step when the fixture
reaches it, and it passes when it has sent each client step by the time the fixture reaches that step,
has sent nothing else, and the conversation it produced, in the order it happened, replays to the
fixture's `expect` with no violation. A hub may send a message sooner than the fixture lists it:
it answers a source's `sub` when it arrives (`s37` lists that answer behind the source's
`offline`), and sends its tabs' `viewed` again immediately after its resumes (`s17`).

- The other owners of the `hub` section answer at once, and their `set` is the action above: a
  `patch` with its `base` and `by`. A doc one of them sends whole is as a tab gets it
  (`wire.md`, *A change*): it carries `by` only in the `tx` of the action that made the change,
  so not when it answers a resume (`s34`), and after that owner started again it carries the
  fields the owner has set and no `null` for the others (`s35`).
- A step `restart` without `of` is the `hub` op of the section: a new hub process, with every
  tab's connection ended.
- A fixture refused at a server step is the source's violation. Fed that step, a hub ends the
  connection: gad's hub closes it with the fixture's code. A hub keeps no list of the ids it has
  answered, so it sees the reused id of `s45` only while the first request is open: the fixture
  is driven with the other owner not answering.
- A fixture refused at a client step is a message no correct hub sends. Driven to that step, a
  hub has sent something else, and what it sent replays with no violation: in `s20` the same
  `sub`, behind its `hello`.
- For a refused fixture without a `tabs` section, the test must create the tab requests needed
  for that scenario:
  one tab that subscribes `board` `b1` at step 3, a second one that does at step 6 (`s04`), the
  action of step 6 (`s15`), and a `sub` of `b2` where the fixture has one (`s23`, `s28`).

Fixtures a replayer accepts:

- `s01` a connection opens with `welcome` and `hello`; a `sub` is answered by the doc and `ready`,
  an `unsub` by `ready`;
- `s02` the same conversation as lines: a string holds a line feed and letters above ASCII, both
  written as escapes, and one line is spelled with spaces and another order of keys;
- `s03` two tabs read one doc: one `sub` upstream at the first, one `unsub` after the last (source
  rule 6);
- `s05` a `sub` sent behind the `unsub` of its doc, before that `unsub` is answered: the connection
  ends subscribed (source rule 6);
- `s06` a patch off its base, then a resume with `version` on the connection that subscribes the
  doc (source rule 6);
- `s07` a source that starts again: the resume is answered with the doc whole under the new
  `ver_base` (source rule 14);
- `s08` a connection that drops: the resume is answered `unchanged` (source rule 15);
- `s09` a hub that starts again: its ids start at 1 and it subscribes without `version` (source
  rules 13 and 16);
- `s10` a hub that starts again and whose tab resumes a doc the source no longer has: `not_found`
  with `version`, from which the hub makes the tab's `gone` (source rule 9);
- `s11` a doc not derived yet: its `sub` stays open, saying `working`, while a later `sub` is
  answered (source rule 8);
- `s12` a doc the source does not have, made later and pushed (source rules 7 and 9);
- `s13` an action with its `actor` and `req`, sent again after its connection closed: it runs once
  and the second is answered from the record (source rules 4, 5 and 15);
- `s14` the same across a source that starts again (source rule 14);
- `s16` two actors: each change is `by` its actor, and one `req` from both is two actions (source
  rule 5);
- `s17` presence across a dropped connection: the hub sends `viewed` again and the actor is listed
  once (source rules 11 and 12);
- `s18` a source of a newer `proto` with an older hub, and `s19` the reverse (source rule 1);
- `s21` `alive` from both sides while a `sub` is open (*Transport*);
- `s22` a source that hands over: `offline`, the hub's `alive` and the open id answered on the old
  connection, then the successor's `welcome` and the hub's resumes (source rule 18);
- `s25` flux and presence for one actor, and a tab that closes: the hub sends `leaving` for the
  count the tab still held, one delay after the close (source rules 4 and 12);
- `s26` a source that starts again without a doc the hub holds: the resume is answered `gone`
  (source rules 9 and 14);
- `s29` a source that reads a doc again: `deriving` on each change until the new version (source
  rule 10);
- `s30` a source reads another owner's doc, takes a later change and releases it, its `sub` and
  the hub's both id 1 (source rules 19, 20 and 22);
- `s31` a tab's action and the source's own cross as `method` id 2, the source's run as the
  actor of `hello` (source rules 20 and 21);
- `s32` a connection that drops: both sides resume and are answered `unchanged`, and the source's
  action is sent again under its `req` (source rule 24);
- `s33` a source that starts again: it subscribes without `version`, as id 1 again (source rule
  25);
- `s34` a hub that starts again: the source's ids go on, its resume is answered with the doc and
  its action from the owner's record (source rule 24);
- `s35` two other owners, one of which starts again (source rule 22);
- `s36` a doc no owner has, `not_found`, then made and pushed (source rule 23);
- `s37` a source that hands over with a read open: answered on the old connection, subscribed
  again by the successor (source rule 26);
- `s38` a source of `proto` 2 that would read, with a hub of `proto` 1: it sends nothing of its
  own, and `s39` a hub of `proto` 2 with a source of `proto` 1: its `hello` names no actor
  (source rules 1, 19 and 21);
- `s47` a connection that drops while a tab reads a doc: the tab is told `down`, the resume is
  answered `unchanged`, and the tab is told `down: null`, with no `tx` for either (source rule
  27). `s09`, `s10` and `s26` hold the same `down` in `tabs.sent`, and `s26` the `down: null`
  behind the `gone` that answers its resume;
- `s48` an action decided on a doc before the source changed it: the source refuses it as
  `denied`, `stale version`, and changes nothing (`wire.md`, rule 11).

Fixtures a replayer must refuse, each for one violation:

- `s04` a second `sub` without `version` while the doc's request stands (`double_sub`);
- `s15` a `method` without `actor` (`shape`);
- `s20` a `sub` before the hub's `hello` (`hello_not_first`);
- `s23` a `sub` on a connection that said `offline` (`send_on_offline`);
- `s24` a change marked `tentative` (`shape`);
- `s27` a resume answered `nosub` with `not_found` (`wrong_answer`);
- `s28` a `hello` to the successor while the connection that said `offline` is still open
  (`hello_before_close`);
- `s40` a source's own `sub` on a connection that speaks 1, and `s41` a `hello` that names an
  actor there (`above_proto`);
- `s42` a `hello` without `actor` on a connection that speaks 2 (`shape`);
- `s43` a `tx` of the source's own owner sent to it (`shape`);
- `s44` a source's own `sub` on the connection it said `offline` on (`send_on_offline`);
- `s45` a source that uses one of its own ids twice (`duplicate_id`);
- `s46` an answer from the hub for an id the source never sent, while the hub's own request of
  that id is open (`unknown_id`).
