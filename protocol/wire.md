# The Gad wire protocol

This document defines the link between a page (a *tab*) and a *hub*: the messages, their JSON
shapes, the rules each side must follow, and how a tab recovers when something is lost. It is
language-neutral. A hub in Node or Python implements it, and so does the page's link client.
The fixtures in `fixtures/` are conversations that both reference replayers, `replay.mjs` and
`replay.py`, must accept or refuse. Where this document and a fixture disagree, both are wrong
until they are made to agree.

In gad's repository, `gad/link.mjs` is the tab's side of these rules and `gad/hub.mjs` is a hub
that follows them. The guide pages under `guide/` show both running in a page, among them
`guide/03-source-hub-link.html` and `guide/14-reconnect-and-upgrade.html`.

## Scope

This document and the fixtures in `fixtures/` are the contract of one hop: a page and its hub.
The hop behind the hub, between a hub and the sources it serves docs from, has a contract of its
own.

- **The hub-to-source contract is gad's too.** `source.md` defines it, and its fixtures are in
  `source-fixtures/`. Both travel in this directory, and both reference replayers run them.
- **The source-hop reference is `source.md`.** It specifies how many upstream subscriptions a doc needs
  regardless of the number of tabs, how a hub resumes after a source or the hub itself starts again,
  what a hub answers for a doc whose source has not made it yet, how a source and a hub of
  different versions talk, how a source reads another owner's doc on its one connection, and the
  upstream transport, one JSON object per line.
- **The two contracts stay apart.** No fixture in `fixtures/` is a conversation of the source hop,
  and `source.md` changes a rule below only where `source.md` says so. *Transport* below is the
  framing of the page's WebSocket and says nothing about that hop.
- **Consumer configuration.** The consumer decides how a hub and a source are connected, who may
  connect, and which source serves a doc (`source.md`, *Scope*).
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
  an id that is already open or a type the hub does not take, 1009 over the size limit, 1001
  when it is stopping, and 1013 when the tab reads slower than its docs change and more is unsent
  to it than the hub allows. A tab treats that close as any other: it resumes its docs and sends
  its open requests again (rule 14). gad's own hub implements this side in `gad/`, beside this directory in its repository.
  The hub must keep outgoing messages within the same limit. A doc's stream may exceed that
  limit and is sent in parts (rule 20). Every other doc must fit in one message; the source
  must split larger content into separate docs. A request over the limit is not sent in
  parts: the connection is closed with 1009.
- **Fragments are not parts.** A WebSocket message may arrive in fragments, which the framing
  joins before anything reads it: the protocol sees one message, whole, however it was framed,
  and the limit is the joined message's. A part (rule 20) is a message of its own.
- Every message has a `type`. A field this document does not name is an error (`shape`).

## Names and versions

- A doc is addressed by `kind` and `key`, both non-empty strings. The key is the source's topic
  key, such as `board:<checkout>`; the protocol gives it no grammar.
- An **owner** is a source that numbers its own transactions, such as a server process that owns
  a set of boards, or a job queue.
- **`ver_base`** is a string that is new each time an owner starts (a uuid). **`ver_g`** is the
  owner's transaction number, an integer of 1 or more, rising within one `ver_base`.
- A doc's **version** is `{ver_base, ver_g}`: the owner's transaction that last delivered the
  doc to this tab. Versions of different owners are never compared.
- An **actor** is the identity a change is attributed to: a user, so a second tab of the same
  user is the same actor. `welcome` tells the tab which actor it represents.
- An **error** is `{class, why}`. `class` is `not_found`, `denied`, `transient` or `internal`.
  Only `transient` may be retried. When a tab retries is its host's policy, backoff being the
  link client's default: the protocol sets no retry time. That is apart from the protocol's
  deadlines, which no retry policy changes: the 60 s silence (*Transport*, rule 18), the wait
  for an `ack` (rule 9), the wait for a `welcome` and a draining hub's timeout (rule 13) each
  end a connection or a wait, and none of them sends anything again, or opens a connection, by
  a clock. What a closed connection left open is sent
  again on the next connection (rule 14), whenever the tab opens it.

### Live collection ranges

A source can name each positional range of a query in a collection doc's key.
The key is opaque to the hub. Subscribing to that key requests one small list
of ordered member references. Its ordinary `data.has_more` is a boolean:
true when another matching row follows this range at the same revision. The
source publishes changes to membership and continuation together. A removal
or move changes which documents occupy the subscribed positions.

Serving a range visits at most the requested number of individual result rows,
including the work to determine continuation. A source can seek through a
maintained index and use its counts. For example, positions 1,001 through 1,008
can be served with eight entry reads even when there is a ninth match.

## Client to hub

Every message except presence carries an `id`, a positive integer unique for the tab's lifetime
(a counter that never resets, across connections). Each id is answered exactly once, on the
connection it was sent on, when its answer is ready: answers come in any order (rule 17). A
connection's unanswered ids are its **jobs**; the tab and the hub count them the same way.

| Message | Answered by |
|---|---|
| `{type: "sub", id, kind, key, version?, offset?, push_members?}` | `tx` carrying the doc, then `ready {id, version}`; or `ready {id, version, unchanged: true}`; or, for a resume of a doc its source no longer has, a `gone` `tx`, then `ready {id}`; or, for a doc its source cannot read, a `tx` that only says `not_live`, then `ready {id}`; or `nosub {id, error}` |
| `{type: "unsub", id, kind, key}` | `ready {id}` |
| `{type: "method", id, req, name, kind, key, params, version}` | `ack {id}` at once, then `result {id, result?, versions}` or `result {id, error}` |
| `{type: "flux", id, kind, key, field, value}` | `result {id}` |
| `{type: "unflux", id, kind, key, field}` | `result {id}` |
| `{type: "viewed", kind, key}`, `{type: "leaving", kind, key}` | nothing: presence is one-way and carries no `id` |

- `method.req` is a non-empty string naming the action, unique for the tab and never reused:
  the link sends `<tab>.<n>`, with `tab` random for each page load. A resend of the action
  keeps its `req` and takes a new `id` (rule 16).
- `method.params` is an object; `method.version` is the doc's version the action was decided
  against, or `null` when the tab holds none. When the doc has changed since that version,
  its owner refuses the method (rule 11). A method whose `params.dry_run` is `true` changes
  nothing and may be sent again.
- `flux` says another field change is about to come from this connection's tab and keeps `value`;
  `unflux` takes it back. The hub tells every other connection that holds the doc, the same
  actor's other tabs among them, and never the one that sent it. A flux stands until its `unflux` or until one delay (1 s) after its connection
  closes, unless the tab sends it again first (rule 22).
- `sub.offset` is `{stream, end}`: the stream the tab holds of the doc and the offset after its
  last item (rule 19). It comes only with `version`, in a resume of a doc the tab holds a stream
  of.

## Hub to client

| Message | Means |
|---|---|
| `{type: "welcome", ver_base, build, actor, session?, tab?}` | The first message on every connection. `ver_base` is the hub's own; the tab reloads if the received `build` differs from its own. A hub that keeps session docs names the connection's two, both or neither: `session` is the key of the `session` doc of the tab's device, and `tab` the key of the `tab` doc of this connection |
| `{type: "tx", owner, ver_base, ver_g, changes}` | One owner's transaction. The tab applies all its changes at once, in one engine `transaction` |
| `{type: "ready", id, version?, unchanged?}` | Answers `sub` (with `version`, except after `gone` (rule 7) or for a doc the source cannot read (rule 5)) and `unsub` (without) |
| `{type: "nosub", id, error}` | Answers a `sub` the hub cannot serve. After `not_found` the hub keeps the request (rule 8) |
| `{type: "ack", id}` | The hub has received `method` `id`. The request stays open until its `result` arrives |
| `{type: "working", id}` | The hub is still serving request `id`, sent every 20 s while it is open (rule 18). The request stays open until its answer arrives |
| `{type: "result", id, result?, error?, versions?}` | Answers `method` (`versions` required unless `error`), `flux` and `unflux` (no `versions`) |
| `{type: "offline"}` | The hub is ending this connection: it is stopping, or has the tab connect anew; see *Offline and drain* |
| `{type: "upstream", owner, down}` | The hub cannot reach `owner`, `down` being `{why}`, or reaches it again, `down` being `null` (rule 21). It answers nothing and carries no version |

### A change

Each entry of `tx.changes` is `{kind, key, …}` with at most one body of `data`, `patch` and `gone`:

- `data` — the doc's whole data, replacing what the tab holds;
- `patch` with `base` — an RFC 7396 merge patch (objects merge, `null` deletes a key, anything
  else replaces) that applies only to the doc at `ver_g` = `base` under the same `ver_base`.
  The hub may always send the whole doc as `data` instead. Patches are an optional optimisation; remove them if they complicate the implementation;
- `gone: true` — the source no longer has the doc. The tab keeps what it showed, as deleted,
  and the subscription ends on the connection the `tx` came on. Each connection that subscribes
  the doc gets its own `gone`, as two do while a hub drains (rule 13), and a doc that is `gone`
  is not resumed (rule 14).

Alongside `data`, or without a body, a change may carry items for the doc's stream:

- `append: {stream, at, end, items, more?, earlier?}` — `items`, a list of JSON values in order,
  are the doc's stream from offset `at` to offset `end`. `stream` is a non-empty string naming the
  stream; `at` and `end` are integers of 0 or more, `end` at or above `at`; `more: true` says more
  of the stream follows on this connection (rule 20), and `earlier: true` that some of the items
  were appended before the version of this `tx` (rule 20). Rule 19 says when a tab adds the items.
  A doc sent whole carries its stream, and a whole doc with no `append` has none: the tab drops any
  it held. An `append` never comes with `patch` or `gone`.

A change without a body changes only the doc's stream and the fields below. Each optional field
replaces its previous value in full:

- `members: [{kind, key}, …]` — on a collection, pointers to its member docs, in order. It is
  always a list, `[]` for an empty collection, never `null`; a collection sent whole carries it, so
  a tab that was away drops the members it held. It carries nothing of a member: a member's data
  and version come in the member's own change (rule 6);
- `flux: {field: {by, value}}` — fields other connections are about to change, `by` naming each
  one's actor. For each field show the most recent standing edit from another connection.
  Each tab keeps its edit independently, even when two tabs of one actor send the same value.
  Ending one reveals any remaining edit. `null` clears the map;
- `viewers: [actor, …]` — who else is looking at the doc, from presence; `null` clears it;
- `lock: {why}` — the source or a gate locked the doc; `null` clears it;
- `not_live: {why}` — the source says it cannot keep the doc live; `null` clears it. A change with
  no body that sets it is also how a source says it cannot read the doc at all (rule 5);

  A tab updates `flux`, `viewers`, `lock` or `not_live` only when a change includes that field, so a `data` change that carries
  no `lock` leaves a locked doc locked, and `lock: null` unlocks it. A doc the hub sends whole
  therefore carries all four, `null` for each one its source has not set: the answer to a `sub`,
  a resume that is not `unchanged` (rule 7), a `pushed` doc, and a whole doc sent in place of a
  patch (rule 3). The tab may hold one of them from before it lost the doc or the connection: a
  member that was locked when it went `gone` and is made again, a `not_live` its source cleared
  while the tab was away. Without the `null` the tab would keep showing it;
- `deriving: true` — the source is reading the doc again: the tab keeps its current data and a
  newer version is on its way. It is not one of the four fields above. A doc is deriving while its most recent change carries
  `deriving: true`. While deriving the doc, the source must include the mark on every change,
  including any whole doc it sends. The tab clears the mark on the first change without it,
  or when it releases the doc or loses its connection. It never comes with `gone`,
  and is `true` or absent (`shape` otherwise). A tab shows the doc as updating and continues to allow
  actions on it;
- `tentative: true` — the doc is **tentative**: a doc of its kind with its permanent key, which
  its source reserved for this connection because an action the connection sent asked for one,
  and which the source does not hold as stored. It comes only with `data` (`shape` otherwise),
  and no other connection is sent the doc or answered for it: another tab's `sub` of it is
  answered `nosub` (`not_found`). It is not one of the four fields above. A doc is tentative
  exactly while the last change that brought it whole carried the mark, so the `tx` of the
  action that creates the doc under its key, which carries `data` without the mark, makes it
  stored on the tab: one doc from the row it was typed into to its place in a list. A page
  may show a tentative doc and stage changes on it; the source refuses an action on it as
  `not_found` until it is created. It lives on the connection it was reserved for. When that
  connection closes without the doc created, the source drops it, and a resume of it on a new
  connection is answered `gone` (rule 7), in a `tx` above the version the doc was sent at so
  rule 2 applies it; the page then asks for another. On its own connection a `sub` of it is
  answered with the doc again, marked;
- `by` — the actor whose action made this change. A change can carry what several actors did to the
  doc, as when one commit of the owner changed it twice. It then names one that is not the
  connection's actor, if there is one, so the tab takes none of it for its own;
- `pushed: true` — the hub sent this doc unasked, whole, because a doc the connection
  subscribes, or one being sent to it, names it: as a member of a collection (rule 6), or
  through a relation that is pushed. Membership is pushed by default (rule 6). For a relation pushing is the
  default: a declared relation with no `push` setting is pushed, as is one declaring
  `push: true`; only `push: false` opts out, and such a relation is never pushed. A relation
  field, or an entry of a `many` one, that holds anything but a key (a non-empty string) names no
  doc. A tentative
  doc is pushed too, named by nothing: the hub sends it, marked `tentative` and `pushed`, before
  the `result` of the action that reserved it, whose `result` gives its `{kind, key}`. The hub has
  subscribed the connection to a pushed doc: it counts as subscribed until the tab sends `unsub`
  for it. A doc the tab sent `sub` for and the connection does not subscribe, its `sub` answered
  `not_found` or the doc `gone` since, is pushed the same way when its owner makes it (rule 8).
  The hub pushes a named doc when it sends the doc that names it. After that a tab can
  rely on this: while a doc the connection subscribes names it through a pushed relation or
  through membership with member push enabled, and the connection neither
  subscribes the named doc nor has unsubscribed it, a change that leaves the named doc in its
  source is sent whole and marked `pushed`. That is how a named doc no source had arrives when
  its owner creates it, how one that went `gone` comes back when its owner makes it again, and
  how one the tab did not resume arrives when it changes after its naming doc was resumed
  `unchanged` (rule 7). A hub must not push a doc the connection already subscribes, one the
  tab unsubscribed on that connection until the tab sends `sub` for it, or one that the tab did
  not send `sub` for, no doc the connection subscribes names and no action on it reserved: once the naming doc stops
  naming it, or the tab unsubscribes the naming doc, nothing more is pushed for it. The tab decides whether to release a pushed doc that nobody reads
  after its grace period.

## Rules

### Order and application

1. Messages on one connection arrive in the order they were sent. This guarantees delivery order
   in each direction. Rule 17 defines the order in which the hub serves and answers requests.
   Transactions from different owners have no required order: one owner's `tx` and another's may come either way round, and the tab accepts both.
   That holds for a pushed doc and the doc that names it: either one's `tx` may come first. A
   hub sends the pushed doc's first where it can (rule 6).
2. Under the same `ver_base`, a tab applies changes above the doc's held `ver_g` and drops
   older changes. At equality it drops the change except as specified below.
   At exactly the held version, a tab accepts a change containing just `kind`, `key`
   and `flux` on a connection that has not said `offline`, for a current doc as defined below.
   Only the map of other tabs' edits is replaced. A second tab starting or ending an identical
   edit can change that map without changing the owner's document or taking a version.
   This exception does not apply on the source hop.
   A change with no body that sets `not_live` to other than `null` also applies at exactly the held
   version, and only its `not_live` is taken: a source that cannot read a doc commits nothing
   (rule 5). One below the held version is dropped.
   A doc sent whole at exactly the held `ver_g` still says whether it is `deriving`, and its
   `not_live`: no data changes, and the tab takes the mark or its absence, and the `not_live`,
   `null` included. That is how the reason said at this version while the source could not read
   the doc (rule 5) gives way to the one before it.
   A change with no body — no `data`, `patch` or `gone` — names no version it builds on, so it
   applies only to a doc the tab holds current: one it holds a version of, that is not `cached`
   (rules 4, 14, 15), and for which it has no resume pending (rules 3, 19). For any other doc it is dropped,
   apart from an `append` that continues the held stream (rule 19) and a `not_live` that is not
   `null`, which says of the source that it cannot read the doc and confirms no data. The doc keeps the version
   it holds until the doc whole or `gone` arrives. Otherwise a tab that lost a `tx` would take a
   later change of fields, hold its version, and drop as equal the whole doc answering its
   resume at that version: stale data confirmed as current. For the same reason a doc the tab
   owes a resume and holds a version of drops a change with `data` that lacks one of `flux`,
   `viewers`, `lock` and `not_live`, or a collection's `members`: it is not the doc whole.
   The tab decides whether to apply `append` from its offset, as specified in rule 19.
3. A patch whose `base` is not the doc's held `ver_g` (or whose `ver_base` differs) is not
   applied: a `tx` that touched the doc was lost. The tab resumes the doc (sends `sub` with its
   held `version`). A tab does not detect loss from gaps in `ver_g`: a connection receives only
   the owner's transactions that touch its subscriptions, so gaps are normal. A hub may send the
   whole doc wherever it could send a patch, and must do so when the connection has not been sent the
   version the patch builds on. Patches are an optional optimisation; remove them if they complicate the implementation.
4. A `tx` whose `ver_base` is new for its owner means the owner started again. Every doc the tab
   holds from that owner under another `ver_base` is unconfirmed (`cached`) until a change under
   the new `ver_base` arrives for it, and the hub sends every held doc of that owner again.

### Subscribing and resuming

5. A `sub` without `version` is answered by a `tx` carrying the doc (its data at the owner's
   current `ver_g`, taken under the writer's lock) and then `ready {id, version}` naming the
   version of that `tx`. The doc may change while the `sub` is served, so a live `tx` of it may
   reach the tab on either side of the answering `tx`, also between it and the `ready`: rule 2
   keeps the newer, and a hub sends such a change whole until the connection was sent the
   version a patch builds on (rule 3), a change with no body too (rule 2). The `ready` therefore need not name the version the tab
   holds when it arrives. It is right when it names a version at which a `tx` on its connection
   carried the doc whole since the `sub`, and, with no `version`, only when one carried the doc
   `gone` (rule 7); anything else is `ready_version`. `ready` names what its own
   connection sent, whatever another connection delivered first (rule 13). `ready` before any
   `tx` on its connection carrying the doc, as `data` or `gone`, is an error
   (`ready_before_data`). A collection's `ready` confirms that the tab has received the
   membership list. It does not confirm receipt of any member doc.

   **A doc its source cannot read** is answered without data, also after the source or the hub
   started again: a `tx` with the change `{kind, key, not_live: {why}}`, no body, then
   `ready {id}` with no `version`. It answers a `sub` with or without `version`. The change may
   carry the doc's other fields, `members` and `deriving` beside `not_live`. The tab sets
   `not_live` and nothing else: held data stays shown, `cached` if it was, at the version held;
   a doc the tab holds no data of has none. The answer commits nothing, so its `tx` may name the
   held version (rule 2). It is not `gone`, and not an empty `data`, which
   replaces what the tab holds. The connection subscribes the doc, and once the source reads it,
   sends it whole, with `not_live: null`. A hub that has the data confirmed `unchanged` instead
   sends it whole to each connection it told that `not_live`, with the `not_live` the doc had
   before, `null` for none; the tab takes it also at the version it holds (rule 2).
6. A collection's `members` is a list of pointers. The answer for the list
   does not confirm any member's data, version or resume. Each member has its own change and
   its own resume answer.
   A page can send `push_members: false` on the collection's `sub` to subscribe to its data and
   ordered member pointers. The hub then makes no request for a member on that collection's
   account. Its first answer, later membership changes and its resume reach the connection
   independently of members that other connections await. The page can subscribe to any member
   by its own kind and key. Existing member subscriptions keep receiving changes, and other
   collections and pushed relations on this connection retain their own behavior.

   The setting belongs to this doc on this connection, until its `unsub` or another `sub`.
   A page repeats it on reconnect and can change it on the same connection with a fresh request
   id. A `sub` with the field omitted or `true` requests eager member delivery. Switching from
   `false` to eager delivers the current members eligible for push, even if the membership itself
   is answered `unchanged`. A member the tab explicitly unsubscribed remains released. The
   source hop uses one ordinary `sub` for each doc a reader needs (source rules 7 and 23).

   With member push enabled the hub delivers each listed member as a pushed doc (`pushed` above): whole, marked `pushed`,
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
     accepts either order (rule 1). A hub that must first ask another process for a member
     sends the list at once, pushes each member as its answer comes, and answers the list's
     `sub` with `ready` once every member it asked for is answered, pushed or not. The list is
     not held back until its members arrive: its rows load by themselves. A later `members`
     change is: for that connection the hub holds it, and every later change from that process, until the member it
     names is answered, and sends them in one `tx` with the member, whole. An answer to an
     action whose change is held follows that `tx`.
   - A tab that holds no data of a listed member waits for the `ready` of the list's open eager `sub`
     before it sends its own `sub` for that member, and then asks only for a member the hub
     did not push, which is answered `not_found` or refused. So a list of any length costs one
     `sub`, one `ready` and each member's body once. A tab that reads a row before its member's
     `tx` arrives and sends its own `sub` at once may receive the member's data twice; a hub
     whose answer to that `sub` waited while it pushed the member answers `ready` without the
     data again (rule 5).
   - When a tab sends several `sub`s at once, at the `welcome` or again after a connection
     closed, it sends what a doc names before the doc, so a list sent again pushes only the
     members the connection does not subscribe. A list first read later than its rows' docs were
     held is asked for when it is read, which costs one repeated body for each member that
     list's answer pushes.
7. A `sub` with the tab's held `version` is a **resume**. The hub answers:
   - `ready {id, version, unchanged: true}` with no preceding `tx` for the doc, only when `version` is exactly the one
     the tab sent and still holds (`unchanged_mismatch` otherwise, so data from an old
     `ver_base` is never confirmed this way), and, for a doc with a stream, only when the
     `offset` the tab sent is the stream's end (rule 19);
   - the doc again in a `tx`, then `ready`. A doc with a stream comes with its items from the
     `offset` the resume carried, and no others, when that offset is a place in the stream its
     source has (rule 19);
   - a `tx` with `{kind, key, gone: true}`, then `ready {id}` with no `version`
     (`ready_version` when it carries one);
   - for a doc its source cannot read, the answer rule 5 gives.

   `unchanged` also says that the doc has no `not_live`: a tab clears the one it holds, unless a
   change that sets it arrived while that `sub` was open. A hub whose doc stands with a `not_live`
   beside its data sends it after the `ready`, in a `tx` whose change has no body, at the version
   confirmed (rule 2).

   `unchanged` answers for the doc alone. A collection's `unchanged` confirms that its membership list has not changed.
   It does not confirm any member: each member has its own resume, since versions of different owners
   are never compared. Apart from switching member push to eager on the same connection (rule 6),
   an `unchanged` answer brings nothing of what the doc names, member or
   pushed referent: a tab sends its own `sub` for a named doc it holds and does not subscribe.
   The hub never answers `unchanged` for a doc it sent on this connection at another version; it
   sends the doc again. Nor for a doc its source is reading again: the tab dropped `deriving`
   with its connection, so the doc is sent whole with the mark (rule 2).
8. A tab receives changes only for docs it subscribed, has a `sub` in flight for, or is pushed
   in that change, marked `pushed` (`unsubscribed_change`): a named doc, or a tentative doc an
   action on this connection reserved. Being listed in `members` subscribes
   nothing: a member the tab has not subscribed needs the mark like any pushed doc, in its
   list's own `tx` too. After `unsub` is answered, by `ready {id}` with no `version`
   (`ready_version` when it carries one), nothing more comes for that doc on that connection
   until the tab sends `sub` for it. The `gone` that removed a doc may arrive again, from another
   connection's hub or repeated by the transport: rule 2 drops it, it ends the subscription on
   the connection it came on, and the tab does not report `unsubscribed_change` for this repeat.

   The hub retains a `sub` request until the tab sends `unsub`, including after `not_found` or
   `gone`, as described below. After `nosub` with
   `not_found` the connection subscribes nothing, and after `gone` the subscription has ended,
   but the hub keeps the tab's request on that connection. A tab can rely on this: until it
   sends `unsub` for the doc or the connection closes, a change that makes the doc in its source
   is sent whole and marked `pushed`, and the connection subscribes the doc from then on, as for
   any pushed doc. So a page opened on a doc no source has yet draws it when its owner creates
   it, and one whose doc was removed draws it when it is made again, with no doc naming it. A
   tab that stops wanting such a doc sends `unsub` for it. The request is the connection's: on
   a new connection the tab sends its `sub` again (rule 14 for an open one; a tab does the same
   for a doc it holds and no connection subscribes). For a `nosub` of another class, the hub drops the request.
   The tab may retry `transient`; `denied` and `internal` end the request.

### Requests and answers

9. Each id is answered exactly once (`double_answer`, `unknown_id`), by the message its request
   type names (`wrong_answer`), on its own connection (`wrong_connection`). A reused id is an
   error (`duplicate_id`). Presence with an `id` is an error (`presence_with_id`). The hub
   sends `ack {id}` for each `method` as soon as it receives it, before the `result`
   (`result_before_ack`), and once (`double_ack`); an `ack` for an id that is not an open
   `method` is an error (`ack_not_method`). A missing `ack` is how a tab notices a
   half-open connection early: a method not acked within `max(1 s, 2 × the measured ack
   time)` closes the connection as dead, and rule 14 applies. A link slower than that never
   measures an ack, so each connection closed for a missing ack doubles the 1 s for the next
   one, up to the 60 s silence, until an ack arrives.
10. A method's `result` lists in `versions` `{owner, ver_base, ver_g}` for every owner the action
    changed; an empty list says it changed nothing. Before sending the `result`, the hub sends every `tx` that meets all three conditions:
    it belongs to one of those owners, its version is at or below that owner's listed `ver_g`,
    and it touches a doc this connection subscribes to. When the result arrives, the tab has
    therefore already received the action's changes to the docs it displays.

    A replayer refuses a later change that is certain to break this (`result_before_tx`). The
    connection subscribed the doc when the `result` arrived, no `sub` of it was open there, and
    no `sub` or `unsub` of it has been sent since. The tab holds the doc current, at a version
    under the listed `ver_base`. The change comes under that `ver_base`, above the held version and at or
    below the listed `ver_g`, and removes the doc, patches it, or changes its data, `members` or
    stream. A replayer accepts a change at or below the held version (rule 2), a change above the
    listed one, a doc whole with the content held, and the answer to a `sub`. Accepting a
    delivery does not release the hub from this rule.
11. The answer to a refused method is `result {id, error}`. The method changes nothing.

    An owner refuses a method when the doc has changed since the version the method names. A
    `version` is **stale** in two cases:

    - Its `ver_base` is not the `ver_base` the owner runs under now. The owner has started again
      since the tab was sent the doc.
    - Its `ver_g` is lower than the `ver_g` of the transaction that last changed the doc in
      more than its `flux` and `viewers`. Those two say what other tabs are doing, not what the
      doc is, so a change that carries only them leaves every version of the doc current.

    The owner does not check a method whose `version` is `null`. It checks the version before it
    checks whether the actor may run the action. It answers a stale version with the error
    `{class: "denied", why: "stale version"}` and nothing else. A tab does not send a `denied`
    method again by itself (*Names and versions*), so the user has to decide again.

    Before the hub sends this `result` on a connection, it sends that connection every `tx` of
    the owner that changes a doc the connection subscribes, up to the transaction that last
    changed the doc. A tab that subscribes the doc therefore holds the doc's current version
    when the refusal arrives, and the user sees what changed (fixture `91`).
17. Answers come in any order. An answer is paired with its request by `id` alone, and the order
    answers arrive in says nothing about the order the requests were sent in. The hub starts serving each request
    when it arrives. Requests take different amounts of time. The hub delays a request only
    when the ordering requirements below require it to wait. On one connection, the requests of one
    **order class** about one doc are served in the order they were sent. The classes are `sub`
    with `unsub`, `flux` with `unflux`, and `viewed` with `leaving`. So an `unsub` sent behind
    the `sub` of its doc ends that subscription however long the `sub` took, a `sub` sent behind
    an `unsub` leaves the connection subscribed, and the last `flux` or `unflux` for a field
    determines that field's flux state. An answer to a request while an earlier request of its class, doc and connection is
    still open is an error (`answer_order`).

    Everything else is independent. No request waits for one about another doc, for one of
    another class, or for one on another connection. A `method` neither waits for another request nor delays one: the hub hands it to its owner when it arrives. The owner chooses the order
    in which to run actions, subject to rules 10 and 16. Authorization carries
    no order either: a hub decides what an actor may read or do from the source's state and the
    actor, never from which request it served first. A tab sends a named doc's `sub` before its
    list's (rule 6), so authorization for a later `sub` must not depend on an earlier `sub`.
18. The hub reports that it is still serving a request while the request remains open. A page cannot see a WebSocket ping
    (*Transport*), so a tab that waits for an answer can tell a slow request from a dead
    connection only by a message. For every request still open 20 s after the hub received it,
    the hub sends `working {id}`, and again every 20 s until it answers that id: a `sub` its
    source is still reading, a `method` still running after its `ack`, and a request that waits
    behind one of its order class (rule 17). A request answered sooner gets none. `working`
    leaves the request open until its answer arrives (rule 9). It gives no estimate of the
    remaining time. The tab counts it as activity on the connection, as it does every message. A connection with open ids that delivers no message for 60 s is dead: the tab closes
    it, and rule 14 applies. So a request may take any time while its hub keeps saying
    `working`, and a connection that says nothing is closed as before. The tab tracks silence for the connection,
    rather than timing out individual requests. A `working` for an id that is not open is an error
    (`working_not_open`), as is one on another connection than its request's
    (`wrong_connection`) and one for a `method` before its `ack` (`working_before_ack`).

### Offline and drain

12. Nothing is sent on a connection before its `welcome` (`before_welcome`), and `welcome` is
    sent once (`welcome_not_first`).
13. `offline` means the hub is ending this connection. A stopping hub says it on every
    connection. A hub that runs on may say it on one alone, to have that tab connect again, as
    when the connection's actor is to be named anew; it sends the other connections nothing, and
    welcomes the tab's next one. The tab does the same in both cases: it opens a new connection,
    waits for its `welcome`, resumes every held doc there with its `version`, and sends every new
    message there; sending on the old connection after `offline` is an error
    (`send_on_offline`). The hub still answers every open id on the old connection, and closes it
    when the connection has no jobs left, or, when stopping, at its timeout. The hub does not run
    a request still in transit when it closes an idle connection. The tab sends that request
    again under rule 14. A request that reaches the hub after its `offline` is not run: it is
    answered `{class: "transient", why: "offline"}` (`nosub` for a `sub`); an `unsub` still
    runs. The tab sends a request refused so again on the new connection, except a `sub` rule 14
    ends.

    A stopping hub welcomes no new connection: it refuses the upgrade (503), or
    closes the connection without a `welcome`. It never answers `welcome` and then `offline`
    to a connection opened after it began to stop: a tab takes that for the next hub, and has
    nothing to tell the two apart by.

    The consumer decides whether another hub can answer during the drain. With the new hub started beside
    the old, the tab's new connection is welcomed while the old one drains. A hub that cannot
    run beside its successor, such as one process that replaces its own image and keeps its
    listening socket, must provide the same guarantees to its tabs: `offline`, every open id answered or
    its connection closed, no `welcome` from the old hub after that, and a successor that
    welcomes, answers each resume and takes what rule 14 sends again, an action under its
    `req` (rule 16). Between the two no hub welcomes, and the tab's new connection is refused,
    closed, or left waiting unanswered (fixture `87-offline-before-successor`).

    So a tab opens the first connection after an `offline` at once, and that is the only one
    it opens unasked. When it is refused or closed unwelcomed, or welcomed and told `offline`
    with nothing between, the tab waits as its retry policy says before the next, and so on
    until a connection delivers something after its `welcome`. A connection that is not
    welcomed within 10 s of being opened is closed by the tab and counts as refused: a hub
    that accepts and says nothing must not hold a tab for good.
14. When a connection closes with ids still open, the tab sends every one of them again on the
    next connection, each with a new id; a method keeps its `req`, so it runs at most once
    (rule 16). The tab keeps each action pending until it receives an answer, without guessing whether it ran.
    The exception is a `sub` for a doc the tab no longer holds and the hub did not push:
    the tab ends that request instead of sending it again. The tab's `unsub` of that doc may already be on the new connection, and
    the `sub` sent behind it would subscribe a doc nobody reads; a reader that comes back sends
    a `sub` of its own (fixture `66-released-sub-not-sent-again`). A method is never ended
    this way, whoever reads its doc. Every
    doc subscribed only on that connection, and every doc whose data that connection sent for a
    `sub` it had not answered, becomes `cached` and is resumed on the next connection, unless a
    `sub` for it is already open on another connection: that `sub` is its resume, and the doc
    stays as it is until the answer. A doc that is `gone` is not resumed.

### Request keys

16. The source that runs a method records its `req`, scoped to the actor, together with the
    action's answer, in the same commit as the action's effect, and keeps it as long as it
    keeps that effect. Neither a count nor an age drops a recorded answer: a tab sends an
    unanswered action again however long it was disconnected (rule 14), and a source that
    dropped the answer runs the action a second time, or refuses as stale an action that ran
    (rule 11). A `method` whose `req` the source has recorded is not run again: it
    is answered with the recorded `result` and `versions`. One still running is answered when
    that run ends. A refused method and a dry run record nothing, since they changed nothing.
    The record lives with the source's committed state, not in a hub, so a resend reaching
    another hub process after a restart finds it.

### Cache

15. A doc restored from the local cache is `cached`: shown, never acted on, and confirmed only by
    the answer to its own resume (rule 7), by a whole doc or a patch that applies to it (rule 2), or by a
    pushed change carrying its `data` at exactly the version held, whose body rule 2 drops. An
    answer about a list confirms none of its members. A cache written under an old `ver_base` is
    answered with fresh data or `gone`, never `unchanged`.

### Streams

19. A doc may have a **stream**: a list of items its source only ever adds to at the end, such as
    the lines of a log, the entries of a feed or the events of a trace. An item, once sent, never
    changes. The stream is the one part of a doc that may be large, and it is never sent again
    for a change elsewhere in the doc, nor for a connection that was lost.
    - **Offsets.** An offset is a place in a stream between two items, an integer of 0 or more in
      the source's own unit: bytes of the file it reads, the number of a row. The protocol gives
      it no unit. A tab holds the offsets it was sent and sends one back; it compares them and
      never computes one, so `end` is not `at` plus the number of items. Offsets rise along a
      stream. `at` need not be 0: a source may send a stream from where it chooses, as the last
      lines of a long log, and the tab then holds the stream from there.
    - **The stream's identity.** `stream` names one run of the stream, and an offset means
      something only within it. The source chooses a new one whenever it starts the stream over:
      a file truncated, rotated or made again. It is the source's and not the owner's: the same
      stream goes on under a new `ver_base` when its owner starts again, so a tab's offset holds
      across that start.
    - **What a tab holds.** For each doc, the tab stores the received `stream` identifier, its
      items, and their start and end offsets. `end` is the offset after the last item.
    - **The tab uses offsets to decide whether to apply an append.** Rule 2 does not decide this: the parts of one transfer share a
      `ver_g` (rule 20), and an offset says exactly what the items are. For an `append` of the
      doc's stream:
      1. `at` is the tab's `end` of the same `stream`: the items are added, and its `end` becomes
         the append's. This holds whatever the `tx`'s `ver_g`, and the tab takes the change's
         `by`, when it has one, with the items.
      2. If the `stream` is the same, its `end` is at or below the tab's `end`, and the change
         has no `data`, the append is a repeat. The tab drops its items and applies rule 2
         to the rest of the change.
      3. For any other append in a change that carries `data` and that rule 2 applies: the doc is replaced
         whole, its stream too. The tab holds `items` from `at`, whatever it held.
      4. For any other append in a change without `data` that rule 2 would apply: an append was lost, or
         the stream started over. Nothing of the change is applied, and the tab resumes the doc
         (rule 3's way), with its `version` and its `offset`.
      5. The tab drops any other append in a change that rule 2 drops.

      So no item a tab holds is ever rewritten: an append adds at the tab's own `end` or changes
      nothing.
    - **Resume.** A resume of a doc the tab holds a stream of carries `offset: {stream, end}`.
      When the source has that stream and `end` is a place in it, the answer is the doc whole
      with the items after `end` and no others (`at` is that `end`; `items` is empty when
      nothing was added), or `unchanged` when the version is the one held and `end` is the
      stream's end. When the source has no such stream, or no such place in it, the answer is
      the doc whole with its stream from where the source chooses to start it, or with no
      `append` when the doc has no stream. A resume without `offset` is answered that way too,
      and never `unchanged` for a doc with a stream.
    - **The answer starts at the offset the resume carried.** Appends sent before the hub read
      the resume may reach the tab ahead of its answer, and the answer brings their items again.
      So when a whole doc on a connection with a resume of that doc open has `at` equal to the
      offset that resume carried, the tab goes back to that offset, dropping what it added since,
      and adds the answer's items there. Each item is held once.
    - **What the hub tracks.** For each connection and doc, the hub stores the offset through
      which it has sent the stream. Each subsequent append starts at that offset. A change of the doc's data goes out as any change
      does; a doc sent whole, also by an owner that started again (rule 4), carries
      `append` at that offset, so nothing the connection was sent is sent again.
    - `unchanged` for a doc whose stream the tab holds only part of, a part marked `more` being
      the last it was sent, is an error (`unchanged_mismatch`).
20. A stream is sent in **parts**. A part is an `append` in a `tx` of its own, or the `append` of
    the `tx` that carries the doc whole, and it is applied when it arrives: a reader sees the
    stream grow. A hub chooses its part size, far enough below the message limit (*Transport*)
    that every `tx` stays within it; gad's own hub sends 64 KiB of items. An item is never cut: a
    source keeps each item well within the limit, and a part holds at least one.
    - `more: true` marks a part that is not the last the hub has to send of the stream on that
      connection now. A tab that was last sent `more` holds less than its source has.
    - Parts of one stream go out in the order of their offsets, each starting where the one
      before ended, and other messages go between them: a hub sends a part when the connection
      has room, so a small answer is not held behind a large stream.
    - A `sub` is answered `ready` after the last part (`ready_before_end` for one while the
      connection's last part of that doc said `more`). The request stays a job until then: a
      stopping hub waits for it, `working` covers a long one (rule 18), and when the connection
      closes first the tab sends the `sub` again with the offset it holds (rule 14), so the
      transfer goes on from there. The `ready` names the version of the `tx` that carried the
      doc whole, as rule 5 says; the parts after it may carry a later `ver_g`.
    - Rule 10 holds for parts: a method's `result` follows the last part of what the action
      appended.
    - Items appended while parts are going out come in those parts, in their place.
    - A part in a `tx` of its own names in `by` who appended its items, when the source named an
      actor, so a hub ends such a part where the actor changes. Items appended before the
      connection was sent the doc have no `by` there.
    - Such a `tx` can have a later version than the commit that appended the items. A part with
      `by` whose items were not all appended at the `tx`'s version says `earlier: true`, and an
      answer that names that version does not cover them: by another actor than the tab's, they
      stay a change the tab has not accepted, also when the answer came first.

### An owner the hub cannot reach

21. A hub that holds an owner's docs and loses that owner says so with `upstream`, and a tab
    shows every doc it holds of that owner as not kept current, with the hub's `why`. The page must
    not present the retained value as current data.
    - **The hub preserves the owner's versions.** An `upstream` message is separate from a `tx`: it names the owner, changes no doc and
      carries no `ver_base` or `ver_g`. Each doc keeps its data, its version and its fields,
      `not_live` too, as its owner sent them, so the owner's next `tx` applies by rule 2 as if
      nothing was said. A hub never sends a change of its own making for this.
    - **When the hub sends `down`.** When the hub loses the owner, it sends `down` on each
      connection subscribed to a doc of that owner. While the owner is unreachable, the hub
      sends `down` on any other connection before sending its first `tx` carrying that owner's
      doc or its first `ready` answering a `sub` for such a doc. A hub says it once per connection and owner. The hub still answers a `sub`
      of a doc it holds from what it holds (rule 5), and a resume at the version it holds
      `unchanged` (rule 7).
    - **When the hub sends `down: null`.** Once the hub reaches the owner again and has brought
      every doc it holds from that owner up to date, it sends `down: null` on each connection
      it previously told was down. A doc that changed meanwhile comes in
      its owner's `tx` before that; a doc that did not change is sent nothing else.
    - **What a tab does.** From `down` until `down: null` on the same connection, each doc the
      tab holds of that owner is unreachable, one whose owner it learns meanwhile included. Its
      data stays shown and no action is offered on it. When the connection that said `down`
      closes, the tab drops what that connection said: the docs are `cached` then (rule 14), and
      the next hub says it again where it holds. `down: null` for an owner its connection never
      said `down` for changes nothing.
    - **What it does not say.** `upstream` says nothing about a doc the tab holds no data of. A
      `sub` of a doc the hub does not hold stays open while its owner is away, and the hub says
      `working` for it (rule 18).
22. A tab's presence and flux outlive its connection. On each new connection, after its
    `welcome`, the tab sends `viewed` for each doc it views and `flux` for each field it fluxed
    and has not unfluxed. It sends each `flux` before any `sub` on that connection. The hub
    takes a mark as that connection's when the `flux` arrives (rule 17), so the answer to a
    resume does not send the tab its own mark. After an unchanged `ready` for a doc with
    standing edits, the hub sends the tab its current view of `flux` (rule 2). Another edit
    may have ended while the tab was away without changing the version.
    One delay (1 s) after close the hub ends the connection's presence and outstanding edits.
    A matching edit resent by the same actor within that delay replaces one closed connection's
    edit in place and leaves live connections' edits intact. A tab that reconnects within the
    delay changes no doc's `viewers` or `flux`, and one that does not reconnect leaves neither behind.

**Peers of another build.** `welcome.build` is the protocol's version: a tab of another build
reloads, and a tab's cache is kept per build. A tab therefore holds a stream only from a hub of
its own build, and sends `offset` only to such a hub. Until it has reloaded, nothing it holds is
made wrong: a hub that knows no streams sends no `append`, and its whole doc clears the tab's
stream (rule 19, outcome 3); a tab that knows none sends no `offset`, and is sent each stream
from its start.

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

- `start` is optional: the tab's build, and docs restored from its cache. A cache entry may
  carry `stream: {id, at, end, items, more?}`, the stream the tab held of the doc.
- A step is a message `from` the `client` or the `server`, or an `event`: `connect` opens a new
  connection, `close` closes one. `conn` names a connection by its number (1 for the first);
  without it a step uses the newest.
- `expect` lists only what the fixture is about. `docs` maps `kind/key` to fields of the
  replayer's doc model (`owner`, `version`, `data`, `cached`, `gone`, `members`, `flux`,
  `viewers`, `lock`, `not_live`, `unreachable` (`null`, or the `{why}` of rule 21), `deriving`, `tentative`, `by`, `error`, and `stream`: `null`, or `{id, at, end, items,
  more}` for the stream held, `at` and `end` the offsets its items run between); `open` is the ids still unanswered; `resync`
  the docs the tab must resume (below); `resend` the ids a close left open, each sent again unless rule 14 ends it; `reload` whether
  `welcome` named another build; `actor` the tab's actor. A listed member has an entry from the
  `members` change that names it: `data: null` and `version: null` say it is loading. A fixture
  of a refused conversation expects `{"violation": {"code", "step"}}`, with `step` the
  zero-based index of the step the replayer refuses.
- `resync` is what the replayers compute. A doc joins it when a patch does not apply to it
  (rule 3), when an append is left out (rule 19, outcome 4), when the only connection that subscribes it closes (rule 14), and at each `connect`
  when it is `cached` and no open connection subscribes it, as a doc of the start cache is. It
  leaves when a whole doc, `gone` or a patch applies to it (a change with no body does not,
  rule 2), when a pushed body confirms it (rule 15), and when its `sub` is answered `ready`. That
  `ready` leaves it there when a `tx` after the one that answered the `sub` was lost: the doc has
  not reached the version of a change left out, or its stream still says `more` (rules 3 and 19).
  A doc that is `gone` never joins at a `connect` or a close. In a link client a doc joins at a
  close only when a reader holds it then, and never at a `connect`: it leaves out a doc
  restored from the cache, or pushed, that nothing reads.
  So a fixture that ends with such a doc to resume does not list `resync`, and the replayers'
  tests in gad pin it.

Fixtures `01`–`19` are conversations a correct hub produces and a replayer accepts.
The following fixtures cover members and pushed docs:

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
- `19` a pushed change at exactly the version held, confirming a cached member;
- `94` a collection-only subscription with live member pointers and an explicit subscription
  for one row; `95` rejects a non-boolean member-push setting;
- `100-cleared-list-on-resume` sends a list cleared while the tab was away with `members: []`.

The fault matrix, `20`–`29`: `20`–`21` a dropped `tx`, `22` reordered `tx` of one owner, `23`
`tx` of two owners in either order, `24` a duplicate `ver_g`, `25` a `ver_base` change,
`26`–`27` a hub restart with requests open (`14` an action in transit when the hub closes),
`28`–`29` a cache from an old `ver_base`, `88` a change of fields alone between a lost `tx` and
the answer to the resume it caused, at the version of that answer (rule 2), and `87` one hub that drains before its successor
starts, so that a connection between the two is refused (rule 13). A replayer accepts these, except `29`, an `unchanged`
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
  the second, which does not cause `unsubscribed_change` (rule 8);
- `35` a `gone` `tx` that arrives after the `tx` pushing the doc made again: rule 2 drops it, and
  it is not the `gone` that removed the doc, so the subscription created by the push remains and the change
  that follows is accepted (rule 8);
- `36` a `sub` answered `nosub` (`not_found`) for a doc nothing names: its owner creates it, and
  the hub pushes it and subscribes the connection (rule 8);
- `37` a subscribed doc that goes `gone` and is made again: the hub pushes it, even when no other doc names it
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
for which the hub sends no `working` (rule 18).

Fixtures `73`–`82` are conversations about streams that a replayer accepts (rules 19 and 20):

- `73` a log: the doc whole with the items so far, then appends at the offset held;
- `74` a connection that closes while the source appends: the resume carries the offset, and its
  answer brings the items after it, none missing and none twice;
- `75` a resume at the stream's end, answered `unchanged`;
- `76` a stream in parts, `more` on each but the last, the `ready` after the last;
- `77` a connection that closes between two parts: the `sub` is sent again with the offset held
  and the transfer goes on from there;
- `78` a stream that starts over under a new `stream`, and a resume whose offset names a stream
  the source no longer has;
- `79` an owner that starts again: the doc comes whole under the new `ver_base` with an empty
  `append` at the offset held;
- `80` a lost append: the next one starts past the offset held, is left out, and the resume
  brings both;
- `81` an append that arrives twice, and two that arrive the wrong way round, with the answer
  to the resume going back to the offset it carried;
- `82` a resume whose offset names a stream its source does not have at all: the doc comes whole
  without an `append`, and the tab holds no stream.

`cases/stream-cases.json` holds more such conversations, each ending where one outcome of
rule 19 decides; the tests for both replayers and the link client replay them.

The accepted conversations about a tentative doc are in `cases/tentative-cases.json`, replayed
the same way: one pushed before the `result` that names it, the add that creates it under its key,
its own connection's `sub` answered with it again, and its resume on a new connection answered
`gone`. They are not fixtures because a fixture a correct hub produces carries a `hub` section
(below), and that section cannot express the action needed to reserve a tentative doc.

`cases/lost-tx-cases.json` holds conversations in which a `tx` is lost between the answer to a
`sub` and its `ready`, and `cases/upstream-cases.json` ones about an owner that the hubs of two
connections cannot reach (rule 21). The same tests replay them, and
`cases/result-order-cases.json`: what a replayer accepts and refuses after a `result` (rule 10).

Fixtures `89` and `90` are conversations about an owner the hub cannot reach, which a replayer
accepts (rule 21):

- `89` the hub loses the owner of a held doc and says `down`: the doc keeps its data and version
  and is unreachable, as is a doc of that owner subscribed meanwhile, which the hub answers from
  what it holds;
- `90` the hub says `down` and then `down: null` with no `tx` between: the doc is not
  unreachable any more, at the version its owner gave it.

Three more accepted fixtures show what a source does (*Replaying a fixture against a hub*,
below):

- `91` a tab sends a `method` with the version it holds of a doc, and the doc changes just
  before the hub receives the method. The tab is sent the `tx` of that change first, and then
  the `result` that refuses the method (rule 11);
- `92` two owners have docs of the same kind, and one connection subscribes a doc of each. One
  owner starts again, and its doc is sent again under the new `ver_base`. The other owner's doc
  is not sent again, and the tab still holds it as confirmed (rule 4);
- `93` a tab sends a `method` for a doc whose kind the source has no handler for. The source
  refuses it as `denied` and sends no `tx`, and the doc is as it was.

Fixture `100-simultaneous-flux` accepts a flux-only change at the current version and drops both an older
one and an equal-version change that also carries viewers.

Fixture `101` applies a `not_live` alone at the version held and drops an older one. Fixture
`102` clears it with a doc sent whole at that version, whose data is not taken. `103` resumes
two docs `unchanged` on a new connection: one reason is over and is cleared, and one stands and is
sent again.

Fixtures `40`–`65`, `69`, `71`–`72`, `83`–`86` and `104` are conversations a replayer must refuse, each for one violation. `45` is a
member's data in its list's `tx` without the `pushed` mark (`unsubscribed_change`). `56` is
fixture `18`'s conversation followed by a change of the gone member without the mark: `gone`
ended the subscription the hub made (`unsubscribed_change`). `57` is a drain during which both
connections subscribe a doc that is patched and then removed: each connection gets both transactions.
Rule 2 drops the repeats from the new connection. Each `gone` ends the subscription on its own
connection, and the change that follows on the new connection is refused (`unsubscribed_change`). `58`–`60` are
a `ready` whose `version` its request does not allow (`ready_version`): none after a `tx`
carrying the doc, one after `gone`, and one answering an `unsub`. `61`–`62` are a `ready` its
own connection sent no `tx` of the doc for (`ready_before_data`): the doc came on the draining
connection only, and only a patch came. `63`–`65` are a dropped change after the subscription
ended that is not a repeat of the `gone` that removed the doc (`unsubscribed_change`): an older `gone`, a `gone`
at the version a doc that is not gone holds, and data at the version of the `gone`. `69` is an
`unsub` answered while the `sub` of its doc, sent ahead of it, is still open (`answer_order`).
`71` is a `working` for a `sub` already answered (`working_not_open`), and `72` one for a
`method` the hub has not acked (`working_before_ack`). `83` is a `ready` while the last part of
the doc's stream said `more` (`ready_before_end`), `84` an `unchanged` for a doc whose stream the
tab holds only part of (`unchanged_mismatch`), `85` an `append` whose `end` is below its `at`
(`shape`), and `86` a change marked `tentative` that carries no `data` (`shape`). `104` is a
`result` naming a version of a subscribed doc ahead of the change at that version
(`result_before_tx`).
A listed member without data is no violation, and no fixture refuses one.

A drain during which both connections subscribe one doc takes two hubs that answer at the same
time, which the replay against a hub (below) does not produce, so no accepted fixture holds one.
The replayers' tests cover two such cases: the doc goes `gone` on the old connection and the new one closes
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
  "sources": [{"owner": "source:r1", "ver_base": "r1-a", "ver_g": 4, "kinds": ["board"],
               "docs": [{"kind": "board", "key": "b1", "data": {"name": "Main"}}]}],
  "relations": {"board": {"owner": {"kind": "user"}}},
  "events": {"5": [{"op": "commit", "owner": "source:r1", "changes": [{"kind": "board", "key": "b1", "patch": {"x": 1}}]}]}
}
```

- `sources` are the owners at the start: their `ver_base`, current `ver_g`, the kinds they own,
  and their docs, each with `data` and optionally `members`, `ver_g` (the transaction that last
  changed it, the owner's `ver_g` when absent), the fields of a change, and `stream: {id, at?,
  items}`, a stream whose offsets are row numbers: each item is one, from `at`, 0 when absent.
  `allow` lists the kinds whose actions the source lets every actor run. The source refuses
  every action on a doc of a kind that `allow` does not list, and every action when `allow` is
  absent (*The refusals*, below).
- `part_items` is the maximum number of items the hub sends in one part (rule 20). If omitted,
  the hub sends the stream in one part.
- `relations` are the kinds' relation declarations, `{field: {kind, many?, push?}}`; `push`
  absent means pushed, and only `push: false` opts out, as for `pushed: true` above.
- `events` maps a step's index to the operations that happen just before it: `commit` (the owner
  commits `changes`, at `ver_g` when given, else its next; a change's `append: [item, …]` adds
  items to the doc's stream, and `stream: {id, at?, items}` starts it over), `viewed` (another actor's presence),
  `restart` (the owner starts again under `ver_base`), `hub` (a new hub process under `ver_base`
  takes every later `connect`), `stop` (the hub says `offline` and drains; a `connect` before the next `hub` is refused, and
  the fixture closes that connection with nothing sent on it), `fault` (`drop`,
  `duplicate` or `reorder` the next `tx` on connection `conn`), `inject` (a `tx` arrives on
  connection `conn` as it is, a fault upstream of the hub) and `upstream` (the hub loses `owner`,
  with `down: {why}`, or reaches it again, with `down: null`: rule 21).

**What a source does.** A hub that replays a fixture needs sources that behave as the fixtures
expect. In the hub's test, give every source of the `hub` section this behaviour:

- **Which source a doc belongs to.** A doc belongs to the source that lists it under `docs`.
  Several sources may own the same kind (fixture `92`). When a request names a doc that no
  source lists, the request goes to the first source in `sources` that owns the doc's kind. When
  no source owns the kind, the hub itself answers `not_found` with the `why` `no <kind> <key>`.
- **The action `set`.** Every kind has it, and the fixtures send no other action. `set` merges
  the method's `params` into the doc's data as an RFC 7396 merge patch, so a `null` value
  deletes a key. The source commits the result as one transaction at its next `ver_g`. The `tx`
  has one change. That change carries the `params` as `patch`, the `ver_g` the doc had before
  as `base`, and the actor of the connection as `by`. The `result` has no `result` field and
  lists the transaction in `versions`. When the merge leaves the data as it was, the source
  commits nothing and answers `versions: []`.
- **The refusals.** A source makes the checks below in this order and refuses at the first one
  that fails. A fixture compares the `why` letter for letter, so use these texts:
  1. The source does not have the doc. It answers `not_found` with the `why` `no <kind> <key>`.
     This holds for a `sub`, which is answered `nosub`, and for a `method`.
  2. The method's `version` is stale (rule 11). The source answers `denied` with the `why`
     `stale version`.
  3. The source's `allow` does not list the doc's kind. The source answers `denied` with the
     `why` `no handler allows <kind>.<name>` (fixture `93`). A source refuses unless a rule for
     the kind allows the action, so a kind nobody wrote a rule for is closed.
  4. The doc's kind has no action of that name. The source answers `not_found` with the `why`
     `no action <kind>.<name>`.
- **Every other `why`.** A fixture's `hub` section gives it: as the value of a `lock` or
  `not_live` field, on a doc or in a `commit` op, or as the `down` of an `upstream` op. The hub
  sends each of these on unchanged. The `why` `offline` is the hub's own, in the answer to a
  request that arrives after the hub said `offline` (rule 13).

The test sends the client steps to the hub in order and processes what the hub has received
whenever a server step finds nothing waiting on its connection. A `close` drops what the hub has
not yet processed on that connection, and what it sent there that the fixture's tab had not
received: the rest of a stream's parts, in fixture `77`. The hub passes the fixture when the conversation it produced
replays to the fixture's `expect` with no violation, and each connection received the same server
messages as the fixture, in an order the rules allow. Exclude `working` steps from that
comparison: the hub sends them on a timer (rule 18), and a replay does not advance time.
