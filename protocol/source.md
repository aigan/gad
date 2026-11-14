# The Gad source hop

This document defines the link between a hub and a *source*: a process that owns docs, such as a
router. It is the hop behind the hub that `wire.md` leaves out (`wire.md`, *Scope*). gux owns it
by the owner's agreement of 2026-11-14.

**The source plays the hub's part, and the hub plays the tab's.** The messages, their shapes and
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
- **How the two are connected is the consumer's**: who dials, the socket, a relay through ssh, who
  may connect, and when a closed connection is opened again. The roles do not follow from who
  dialled: the source sends `welcome`.
- **What this version leaves out** is listed under *Left out of `proto` 1*.

## Transport

- One JSON object per line. A line is the object as JSON text in UTF-8, with no line feed inside
  it, followed by one line feed (`\n`). A string's own line feed is written `\n` as JSON does. How
  the object is spelled is free: the order of keys, spaces, whether a character above ASCII is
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
- `working` (rule 18) stays what it is: the sign that one request is still served. `alive` says
  only that the connection lives.

## Messages

The messages of `wire.md` with these changes.

| Message | Change on this hop |
|---|---|
| `welcome` | Adds `proto`, an integer of 1 or more, and `owner`, the source's owner. `ver_base` is that owner's. `actor` names who the source takes its peer for |
| `{type: "hello", proto, build}` | New, from the hub: its first message on every connection, sent once (`hello_not_first`). `build` is a non-empty string naming the hub's code |
| `{type: "alive"}` | New, from either side: the heartbeat (*Transport*) |
| `method`, `flux`, `unflux`, `viewed`, `leaving` | Each adds `actor`: the actor of the tab that sent it |
| `nosub` | With the class `not_found` it adds `version`, `{ver_base, ver_g}`; with another class it carries none |
| `sub` | No `offset` (*Left out*) |
| a change | No `append` and no `tentative` (*Left out*) |

## Rules

### The version of the hop

1. `proto` is the version of this document a peer speaks: this is version 1. The source says its
   own in `welcome`, the hub its own in `hello`, and both then speak the lower of the two. A peer
   speaks every version from 1 to its own, so a newer source and an older hub, or the reverse,
   hold the conversation the older one knows. A peer never sends a message or a field of a
   version above the one spoken.
2. `welcome.build` and `hello.build` name each side's code, for the other to show. Neither makes a
   peer reload or close: on this hop only `proto` decides what is spoken.

### Identity

3. `welcome.actor` is the identity the source gave the connection, as on the page hop. Admitting a
   hub is the consumer's (*Scope*); a source acts on the `actor` of a message only because it
   admitted its peer as a hub.
4. A message's `actor` is the actor of the tab the hub received it from, the one that tab's own
   `welcome` named. The source runs the action, sets the flux or counts the presence for that
   actor: `by` on the changes an action makes is that actor.
5. The request record of rule 16 is kept per `actor` and `req`. The same `req` from two actors is
   two actions.

### Subscriptions

6. **One request per doc, whatever the number of tabs.** A doc's request *stands* on a connection
   from the hub's `sub` of it until the hub sends `unsub` for it, the connection closes, or the
   `sub` is answered `nosub` with another class than `not_found`. It stands while the `sub` is
   open, after its `ready`, and after `not_found` or `gone` (rule 8). A `sub` without `version`
   for a doc whose request stands is an error (`double_sub`). A `sub` with `version` is a resume
   (rules 3 and 7) and never that error. So a hub sends one `sub` at its first tab's `sub` and one
   `unsub` after its last tab's, and answers the tabs between from what it holds; a `sub` sent
   behind the `unsub` of its doc leaves the connection subscribed (rule 17).
7. **A source pushes nothing a doc names.** A hub subscribes each member and referent its tabs are
   owed with a `sub` of its own. One push remains, rule 8's: a doc whose request stands after
   `not_found` or `gone` comes whole and marked `pushed` when its owner makes it.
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
   (source rule 16): that tab is owed a `gone` `tx`, which the hub makes as `{owner, ver_base,
   ver_g}` from `welcome.owner` and that `version`, then `ready {id}`. A tab's `sub` without
   `version` is answered `nosub` under the tab's own `id` with the source's `error` and no
   `version`, which the page hop's `nosub` does not have.
10. A doc the source sends whole carries all four of `flux`, `viewers`, `lock` and `not_live`, as
    a hub's does (`wire.md`, *A change*). A source that is reading a doc again says so with
    `deriving: true` on each change of the doc until the one that brings the new version, as
    `wire.md` has it; the hub holds the doc as deriving meanwhile, passes the mark on with each
    change, and sends it with the doc whole (`s29`).

### Presence

11. A `viewed` counts for the connection it came on, per actor and doc, until the `leaving` that
    takes it back. A `viewed` or a `leaving` that changes a doc's `viewers` is a transaction of
    the source, committed when it is served, at its next `ver_g`. When a connection closes, the
    source withdraws every count it carried and commits the changed `viewers` the same way, at
    once. So a resume of such a doc after the close is answered with the doc whole, not
    `unchanged`.
12. The hub forwards each tab's `viewed` and `leaving`, one for one. When a tab's connection
    closes, the hub sends `leaving` for each count that tab still held. After every `welcome` of a
    source, the hub sends its tabs' standing `viewed` again, behind its subs.

    A `flux` has no such lifetime: it stands until its `unflux`, as on the page hop.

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
15. **A connection that drops** while both sides live is the same without the new `ver_base`: a
    resume at exactly the version the source holds is answered `unchanged`.
16. **A hub that starts again** holds nothing. It sends `sub` without `version` for each doc its
    tabs resume or ask for, and answers each tab from what the source sends: `unchanged` when the
    tab's `version` is the version the doc came at, the doc otherwise, `gone` by source rule 9.
17. **A source keeps a closed connection's docs wanted for 60 s.** A doc is *wanted* while a
    request for it stands. A source derives and watches only wanted docs, so it must not drop them
    the moment a hub goes: for 60 s after a connection closes, the docs whose requests stood on it
    stay wanted, and a request on a later connection takes them over. After that they are not
    wanted. The presence counts are not kept (source rule 11).
18. **A source that hands over** says `offline`, answers the ids open on that connection and closes
    it (rule 13). The hub sends nothing more there but `alive`. An owner has one writer, so the
    successor sends its `welcome` only after the old source has closed its connection. The hub
    sends `hello` on the next connection only when that connection is welcomed and the old one has
    closed at the hub's end too (`hello_before_close`), so no `tx` under the old `ver_base` reaches
    it after one under the new. It then resumes its docs and sends every new request there. When
    the next connection is opened, and what happens while no successor answers, are the consumer's
    (*Scope*), within rule 13.

## Left out of `proto` 1

- **Streams.** A hub that serves each tab from the offset that tab holds needs the offset after
  every item, which `append` does not carry. Until a later version adds it, a `sub` carries no
  `offset` and a change no `append` (`shape`), and a doc with a stream is not served over this hop.
- **Tentative docs.** A tentative doc lives on one tab's connection, which this hop does not name.
  A change marked `tentative` is an error here (`shape`).
- **A cut of one doc per viewer.** A doc has one content for every actor: the hub holds one
  request for all its tabs. What an actor may read is decided per doc.
- **A source that subscribes.** A source's own `sub`, `unsub` and `method` toward the hub are not
  in this version. When they are added they travel on this same connection, under a higher
  `proto`.

## Fixtures

Each file in `source-fixtures/` is one conversation as the hub sees it, in the format of
`wire.md`, *Fixtures*, with `"hop": "source"`. `client` is the hub and `server` the source.

- A step may carry `line` in place of `msg`: the message as it travels, one line with its line
  feed (*Transport*). A replayer parses it and goes on as with `msg`.
- `{"event": "restart"}` is the hub starting again (source rule 13). It comes only while no
  connection is open. The replayer forgets everything the hub held: its docs, its open and used
  ids, what it had to resume or send again.
- `expect` may list `proto`, the version spoken on the connection whose `hello` came last: the
  lower of that `hello`'s `proto` and its `welcome`'s, `null` when the hub has sent none since it
  started. `docs`, `open`, `resync` and `resend` are the hub's, as a tab's are in `wire.md`;
  `reload` is always false.

Two more sections say what happens at each end, so that a hub and a source in any language replay
the same conversation. Both replayers ignore them.

```json
"source": {
  "owner": "router:r1", "ver_base": "r1-a", "ver_g": 4, "proto": 1, "build": "s1", "actor": "hub",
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
  `restart` (the source starts again under `ver_base` at `ver_g` 1, with every doc it has derived
  and none slow, its request record kept, with `docs` in place of the ones it had when given) and
  `stop` (the source says `offline`; a `restart` follows when its connection has closed). A
  `derive` and a slow doc's entry in `slow` may carry the `data` the doc is derived to.
- `tabs` is the hub's other side. `actors` names each tab's actor. `tabs.events` maps a step's
  index to what the tabs do just before it, each with its `tab`: the messages of `wire.md` as a
  tab sends them (`op` is the type: `sub`, `unsub`, `method`, `flux`, `unflux`, `viewed`,
  `leaving`, with the message's own fields) and `close` (the tab's connection closes). A hub
  `restart` step ends every tab's connection; a tab that sends afterwards is on a new one.
- `tabs.sent`, where a fixture is about it, maps a tab to the messages the hub sent it, in order
  and across its connections, without the `welcome` that opens each (rule 12).
- The hub's own `proto` and `build` are in no section: a hub is driven with those of the
  fixture's `hello` step.
- **The action a fixture sends is `set`.** It merges its `params` into the doc's data (RFC 7396) in
  one transaction: one `tx` whose change carries that `patch`, its `base` and `by`, the message's
  `actor`, and a `result` with no `result` field and that transaction in `versions`. No source
  fixture compares the `why` of a refusal.

The hub passes a fixture when, driven by `tabs.events` and fed the server steps, it sends the
client steps, and `tabs.sent` where given. A source passes when, driven by `source.events` and fed
the client steps, it sends the server steps. A `close` drops what either end sent on that
connection and the other had not received: the `result` of the first `method` in `s13` and `s14`.
An `alive` or `working` step is left out of both comparisons: each is sent by a clock, and a replay
passes no time.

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
  count the tab still held (source rules 4 and 12);
- `s26` a source that starts again without a doc the hub holds: the resume is answered `gone`
  (source rules 9 and 14).

Fixtures a replayer must refuse, each for one violation:

- `s04` a second `sub` without `version` while the doc's request stands (`double_sub`);
- `s15` a `method` without `actor` (`shape`);
- `s20` a `sub` before the hub's `hello` (`hello_not_first`);
- `s23` a `sub` on a connection that said `offline` (`send_on_offline`);
- `s24` a change marked `tentative` (`shape`);
- `s27` a resume answered `nosub` with `not_found` (`wrong_answer`);
- `s28` a `hello` to the successor while the connection that said `offline` is still open
  (`hello_before_close`).
