# Gad

Gad is reactive client-server state management on @liquefy/reactive. This directory is the whole
library, and a consumer installs the package `@aigan/gad` or copies the directory. The package is
this directory with `reactive/` beside it, and its exports name each module as
`@aigan/gad/<module>.mjs`. It comes from the gad repository, together with
`protocol/`, the wire protocol between a page and a hub, and between a hub and its sources. The
engine is the npm package `@liquefy/reactive`, which sits beside this directory as
`reactive/`.

## Copying Gad into a consumer

1. Export `gad/` and `protocol/` from one gad commit, for example with
   `git -C <gad> archive <commit> gad protocol | tar -x -C <destination>`. Take the files from the
   commit, never from a working tree. In gad, `npm run check:export <commit>` checks that the
   commit's export is complete.
2. Put the engine beside it as `reactive/`: the package `@liquefy/reactive` whole, at the
   version the commit's `package.json` names. `npm pack @liquefy/reactive@<version>` gives
   it as a tarball whose `package/` directory is `reactive/`; in a gad working tree after
   `npm install`, `cp -RL <gad>/reactive <destination>/` copies the installed one. Keep its
   `package.json`, which makes Node load its `.js` files as modules, and its `LICENSE`.
3. Copy `gad/` whole into the web tree and serve it as `/gad/`, with `reactive/` beside it served
   as `/reactive/`. Every import inside `gad/` is relative and stays inside it, but for
   `engine.mjs`'s one import of `../reactive/src/cascade.js`, so a partial copy does not load. A hub
   copies `protocol/` whole the same way and replays its fixtures in its own tests. A source
   written in Python copies `protocol/` whole too and imports `protocol/source.py`
   (`protocol/README.md`, *A source in Python*).
4. Record in the consumer the gad commit you copied. The engine's version is in
   `reactive/package.json`.
5. To update, replace the three directories whole from a newer gad commit and the engine version
   it names, so a removed file does not stay behind, and record the new commit.

For a complete first app, follow [the copied app guide](app-guide.md): a Node hub, a Python
source in another process, and a tracked page with an action round trip.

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
- Never use `retry_ms` to switch retries off. `welcome_ms`, `silence_ms` and `ack_min_ms` are
  the protocol's deadlines for an open connection, not retries; no policy changes them.

### A hub that restarts in place

A hub that replaces its own process says `offline`, drains, and only then starts again
(`protocol/wire.md` rule 13). For a moment no hub answers. The link opens one connection at
once when it hears `offline`, without asking `wait`. If the next hub is already up, that is
the whole handover. If it is not, that connection is refused, or welcomed and told `offline`
again, or left unanswered, and from there `wait` decides, asked with `attempt` 2 and up and
`error.why` `'offline'` until a connection works again.

A deadline and a retry are different things. `welcome_ms` (10 s) closes a connection the hub
never welcomed, as `silence_ms` closes one that went quiet with requests open. Each only finds
a dead connection. Neither opens the next one: that still waits for `wait`, or for `wake()`.

So with `wait: on_wake` a page whose first connection after the `offline` fails stays down
until the host calls `wake()`, and a hub restart fires neither `online` nor
`visibilitychange`: the network did not change and the tab stayed visible. Give such a host
one of these:

- Wake on what the person does: `pointerdown`, `keydown` and `focus`, beside the two events
  above. The page recovers when it is next used, and shows `unavailable` or `updating` until
  then.
- Allow a bounded handshake after an announced stop, and hold everything else:

  ```js
  const announced = (q) => q.what === 'reconnect' && q.error?.why === 'offline' && q.attempt <= 4;
  const wait = (q) => (announced(q) ? 500 * (q.attempt - 1) : on_wake(q));
  ```

  Attempts 2 to 4 are the tries after a failed handover, 0.5 s, 1 s and 1.5 s apart. After
  those, and after a connection lost with no `offline`, the link waits for `wake()`. It is a few timed tries for a hub that said it was stopping, not a
  loop that looks again for ever; whether your host's rules allow it is yours to decide.

## Moving one tab to a new connection

A hub that runs on can have one tab connect again, when something fixed at the upgrade has to be
named anew, such as the actor `actor_of` gave it:

```js
hub.offline(conn); // conn: what `hub.connect` returned, or one of `hub.conns`
```

The tab hears `offline` (`protocol/wire.md` rule 13), its requests already at the hub are answered
on the old connection, which then closes 1001, and the link's next connection is welcomed by the
same hub. The other tabs are sent nothing for it; a new actor shows in the `viewers` and `flux`
they are sent, and the old one's standing edit ends one second after the old connection closes.

The docs the tab holds are kept as through a restart: they act on nothing until confirmed, and
show no change for one second. So call it when the next upgrade can be welcomed at once, with
what `actor_of` needs already known. There is no deadline; `hub.close(conn)` ends a connection that
has to go now, and an action still running on it is sent again, under the new actor, which its
source may then run a second time.

## A tab that reads slower than its docs change

The hub sends a change to every tab that subscribes the doc at once, and waits for no tab. What a
tab has not read yet waits in its socket's buffer in the hub's process. The hub bounds that buffer
for each connection:

- **The unit** is bytes: what the connection's socket holds unsent, `WsSocket.buffered`.
- **The bound** is the hub's `max_buffered` option, 16 MiB unless you set another:
  `new Hub({max_buffered: 4 * 1024 * 1024})`. The default is the message limit, so the largest
  message sent to an idle tab stays within it. Set it above the largest burst a healthy tab is
  sent at once, which is the answer to its first subs.
- **At the limit** the hub closes the connection with close code 1013 (`slow reader`). It asks
  after each message it sends, so a connection holds at most the bound and the one message that
  passed it, and its socket is ended within `close_ms` (1 s).

No other tab waits for the slow one or loses a change. The closed tab does what it does after any
lost connection: it reconnects when `wait` says, resumes each doc by its version, and sends again
every request still open, an action under its `req`, so it runs once (`protocol/wire.md`, rules
14 and 16). The hub answers a resume with the doc as it is now, whole, so the changes the tab
missed arrive as one doc and none of them as a patch. A tab that stays too slow is closed again
each time it falls behind, and holds the current data after each resume.

A doc's stream never reaches the bound by itself: the hub sends the next part only when the socket
has drained. Give a transport of your own the same two hooks in `hub.connect`: `drained()`, and
`buffered()` returning the bytes it holds unsent. A connection given no `buffered` is never closed
for it.

## Which connections want a doc

`hub.demand(kind, key)` answers who accounts for a doc now, for an operator who sees more
subscriptions than expected. It returns one plain object per connection that wants the doc, oldest
first, and reading it sends nothing and asks no source:

- `connection` tells two connections of one actor apart. `actor`, `session` and `tab` name a tab,
  and `reader` the owner of a source that reads through the hub, else `null`.
- `request` is `'pending'` while a `sub` is unanswered, `'standing'` once the connection asked and
  has not sent `unsub`, else `null`. `subscribed` with no request is a doc the hub pushed.
- `push_pending` is a doc another doc names that its source has yet to send.
- `upstream` says that a `RemoteSource` counts the connection among the doc's readers.

A version the hub remembers after an `unsub` is no demand, and neither are a flux mark or presence.

## A doc its source has to get first

A page only ever reads docs. Data that has to be fetched, from another service or by running
something, is fetched by the source that owns the doc, when a tab subscribes it: `load` returns a
promise, and the hub answers the `sub` once it settles.

```js
const getting = new Map();                       // one fetch per key, however many tabs ask at once
const get = (key) => {
  if (!getting.has(key)) getting.set(key, fetch_quote(key)
    .then((data) => { source.commit([{ kind: 'quote', key, data }]); })
    .finally(() => getting.delete(key)));
  return getting.get(key);
};
const source = new Source({
  owner: 'quotes', ver_base: build, kinds: ['quote'],
  load: ({ kind, key }) => (source.docs.has(`${kind}/${key}`) ? undefined : get(key)),
});
```

- `load` runs for every `sub`, so it returns nothing for a doc the source already holds.
- While it runs the doc is `initiating`, and `loading` after a second. A `Refusal` it throws gives
  the doc's error its class: `not_found` shows as `missing` and the others as `unavailable`. The
  link tries a `transient` one again. Any other error is `internal`.
- After `not_found` the request stands: commit the doc later and every tab that asked gets it. After
  the other classes it does not, and the page asks again when it next subscribes the doc.
- A doc is the same for everyone who reads it. If the answer depends on who asks, put the actor in
  the key, and refuse the others in `load`, which is given the `actor`.
- The hub sets no deadline on a load. Give the fetch one, and throw `new Refusal('transient', why)`
  when it passes.
- To fetch again, commit the new value: every tab that has the doc gets it. A *Refresh* button is an
  action on the doc.
- A source that keeps sampling asks `hub.demand(kind, key)` first and stops when it is empty: nobody
  has the doc, or waits for it, any longer.

## What a page subscribes, and why

Make the store with `new Store({trace: true})` before the page draws. `store.subscriptions()` then
gives one plain object for each subscription that lives or lived, oldest first, so a page test can
assert what a view started:

```js
const started = store.subscriptions().filter((e) => e.sent !== null && e.host === 'app-repo-page');
```

- `host` is the name of the host that first read the doc, also through a prepared value or a
  relation, and `null` when no host did.
- `path` names the first reader, the prepared values and relations it followed, and the doc.
  `after` is the doc whose arrival led to it, and `round` counts the dependent rounds.
- `origin` is `'pushed'` for a doc the hub sent before this tab asked. `path` and `read` stay `null`
  while nothing has read it.
- `readers` lists who holds the doc now, and `holds` what else keeps it: a collection view, the time an
  unused doc is kept or the grace of a pushed doc.

`print_subscriptions(store.subscriptions())` from `trace-print.mjs` prints the entries in the console:
a collapsed group for each host, in it each doc under the one whose arrival led to it, then the docs
no host read.

A traced store keeps every entry, so turn it on for a test or a diagnosis.

## An action sent by another path

`doc.action(name, params)` sends the action as a method over the link. A page whose hub still
takes one action as an HTTP POST sends that one action by its own function, with no edit to the
copy and no subclass of `Link`:

```js
async function post(doc, name, params, { version, signal }) {
  const res = await fetch(`/api/${doc.kind}/${doc.key}/${name}`, {
    method: 'POST', signal, body: JSON.stringify({ params, version }),
  });
  const body = await res.json();
  if (!res.ok) throw { class: body.class, why: body.why };
  return { result: body.result, versions: body.versions };
}

await doc.action('rename', { title }, { via: post });
await doc.save('set', { via: post });
```

- `via` gets what the link's `method` gets and answers the same way: it resolves `{result,
  versions}` and throws `{class, why}` with a class of the protocol (`denied`, `not_found`,
  `transient`, `internal`). Anything else it throws shows as `internal`.
- `versions` lists `{owner, ver_base, ver_g}` for every owner the action changed, as a method's
  `result` does (`protocol/wire.md` rule 10), and `[]` when it changed nothing. The POST must
  answer them: they are how the job knows what to wait for.
- The answer may arrive before the change does on the WebSocket. The job, the `updating` state
  and a staged `doc_new` stay until the doc holds the answered version, or one of a newer
  `ver_base`, and clear in the same transaction as the data. An answer without `versions`
  names nothing to wait for, and its job clears at once.
- Everything else is the same job: `{queue: true}` and `save()`'s queue, `can_act`, the deadline, `job.late`.
- Pass `via` where the action is called. Which actions are still POSTs is the page's own table.

## Writing a document without recording reads

For a synchronous write whose reads should stay untracked, put `world.transaction` around
`world.withoutRecording`. The pause ends before the engine reruns existing readers, so they can
record their dependencies again.

```js
import { world } from '/gad/engine.mjs';

world.transaction(() => {
  world.withoutRecording(() => store.apply(doc, { data }));
});
```

Wrapping `Store.apply` in `world.withoutRecording` alone can leave a prepared value stale.
Its repeater can run during the pause and lose the dependencies it needs for the next update.

## Patterns for a page

Each of these is a plain use of what Gad exports, and `test/page-patterns.test.mjs` in gad keeps
it working.

- **A count over a collection's members.** Put it in `static prepared` on the collection kind,
  reading `this.member_docs` and any other doc. It runs once per change of what it read, and
  every host that reads it draws in the same flush. `static computed` is not cached: it runs
  again on every read, so a count read by the tab link, a column and the board runs three times.
- **A value read from the far end of a tie.** A ticket that shows its tasks reads the tie's
  collection in a prepared value: `this.store.doc('tasks', this.key).member_docs?.map(…)`. It
  changes in the transaction the membership and the members' data change in, so no host draws
  the tie without its far end.
- **`combined()`, `membership()` or `member_docs`.** `combined(viewer)` reads every member's
  data to tag its rows, so its host redraws on any member's change. A host that draws only
  which members there are, such as a list whose rows are elements of their own, reads
  `membership(viewer)`: the same rows as `{id, kind, key, tag, held}`, tagged `added`,
  `removed`, `current` or `new` and kept by the viewer's hold, never `changed`. It holds only
  the list, and redraws when the membership, its acknowledgement or the hold changes. A row
  that draws a member's data reads `store.doc(row.kind, row.key)` in its own host.
  `member_docs` gives the current members' docs alone, with no tags or hold. Use either for a
  list under a steady writer.
- **A host that draws hosts.** A column whose cards are hosts of their own keeps each card's
  handle by key. Its draw calls `track()` for a card that arrived and `disconnect()` on the
  handle of one that left; a card that is an element does both from `connectedCallback` and
  `disconnectedCallback`. Each host records what its own draw read: a card's doc redraws that
  card alone, and when the last card reading a doc leaves, the doc is released once it has been
  unused for ten minutes, while the docs the other hosts read stay subscribed. Never wrap the
  `track()` call in `world.withoutRecording`: the engine pauses every recording inside it, so the
  card's draw records nothing and never runs again.
- **A large collection.** A list of a thousand members whose data arrives one answer at a time
  draws either way without holding the page:
  - *Member hosts.* The list host reads `member_docs` and draws a host per member, kept by key,
    as in *A host that draws hosts*. A member's answer draws its own host; the list draws again
    only when its membership changes.
  - *One paced host.* A flat list that reads every member's data takes `track(host, draw, {pace:
    100})` or `{pace: 'frame'}`: answers arriving meanwhile join one draw per interval, and each
    draw shows the rows that have data next to those still loading.

  `pace` throttles content draws only. The host's `data-gad-state` and `aria-busy` follow each doc
  on their own: a doc whose state changes, a member passing the one delay included, costs that
  one doc, however many docs the host draws, and is written in the same flush. Neither needs a
  change to the copy or answers grouped into socket chunks. `tools/large-collection.mjs` in
  gad measures both at 1691 members.
- **Time.** A draw or computed value that reads `Date.now()` records no input and never runs
  again. Keep the time in a doc, `store.local('clock', 'page', {now})`, and `apply` a new `now`
  at the next moment the page knows something changes; what reads it redraws then.
- **No cache.** `Cache.open` rejects when IndexedDB is absent or blocked. Catch it and run the
  page without a cache: the link needs none, the page only paints later on a return.

Three facts that are easy to get wrong:

- `track` has no `cached` rung. Its ladder is `locked`, `flux`, `stale`, `updating`, `initiating`,
  `loading`, `error`; a doc read from the cache and not yet confirmed shows `updating`. `stale` is held
  data whose source cannot keep it live.
- A `lock` on a doc stops every action on it (`can_act`), not just the one the lock is about: a
  card drawn as locked by a claim refuses its other writes too.
- A kind chooses the names of its computed values, prepared values and relations, and
  `Store.register` throws a `TypeError` for a name it refuses. It refuses a name the kind gives
  to two of them, the name of a getter, method or stored field (`live`, `version`, `doc_db`,
  `key`, `jobs`, ...) that `Doc` has — except a computed `data`, which makes a derived doc —
  or that a library base such as `Collection` has (for a kind extending it), and
  `cascadeMetadataObject` and `cascadeTimelinesObject`, the two property names under which
  cascade keeps its own records on every observable.

### Read a live range

The source defines the range keys for its collection kind. For example, a source
might take a query, a zero-based start, and a length encoded in a JSON array.
Create a view once for the requested ranges, read it inside the existing draw,
and dispose it when the reader leaves:

```js
import { collection_view } from './collection.mjs';

const key = JSON.stringify([query, 0, 8]);
const matches = collection_view(store, 'file-matches', [key], { push_members: false });
// Inside the draw:
const rows = matches.combined()?.rows; // undefined until membership arrives
const more = matches.has_more;        // supplied by the last requested range
// A row has kind, key, id, tag and held. In the selected file's detail draw:
// const diff = store.doc(selected.kind, selected.key).data;
// On pointer entry or keyboard selection call matches.hold(), then
// matches.release() when leaving. On teardown call matches.dispose().
```

By default the hub also pushes member documents. With `push_members: false`,
reading references requests only the range itself. Multiple ordered keys give
one view of the loaded chunks and a single pointer or keyboard hold. Applications
may use a small initial range for type-ahead, or replace the view with the ranges
around the current scroll position. The wire defines `data.has_more` and the
source's row-visit bound under *Live collection ranges*.

## Changing it

Never edit the copy; the next replacement loses the change.

- A fix to Gad or to the protocol goes to gad, passes its checks there, and is copied again.
- `reactive/` is the npm package @liquefy/reactive unchanged. A fix to it goes upstream to the
  repository its `package.json` names; once a release has it, gad moves its version and you copy
  again.

## What travels with the copy

- This file.
- [app-guide.md](app-guide.md), the complete first app using only the copy.
- `reactive/LICENSE`, beside `gad/`. The engine's ISC licence requires its notice in every copy,
  so keep it.
- `reactive/package.json`, the engine's name and version.
- `protocol/README.md` and `protocol/wire.md`, the messages and rules of the wire protocol.
- `protocol/source.md`, the messages and rules of the hop between a hub and its sources.
- `protocol/source.py`, the source's end of that hop as a Python library, with `protocol/replay.py`,
  which it uses.
- `test-hub.mjs` and `protocol/testhub.py`, a hub a Python test starts and connects a source or a
  reader to (`protocol/README.md`, *Testing against a hub*).

The pages for people in gad's repository, the overview and the step-by-step guide under `guide/`
with their demos under `examples/`, do not travel with the copy. Run `npm run serve` in a gad
checkout to read them beside their running demos.

## Layout

- `engine.mjs` holds the one engine world every module shares. `doc.mjs`, `track.mjs`,
  `store.mjs`, `actions.mjs`, `collection.mjs` and `link.mjs` run in a page and in Node; `cache.mjs` needs a browser's
  IndexedDB.
- `wire.mjs` holds the rules of the wire both ends follow: ids, `merge_patch`, the fields a
  source sets and what a doc's relations name.
- `trace.mjs` keeps the subscription trace of a store made with `trace: true`, and
  `trace-print.mjs` prints it as a tree by host with `print_subscriptions`.
- `devtools.mjs` is for a page to import while developing: it registers a Chrome DevTools
  formatter, so `console.log(doc)` shows `kind#key`, the doc's state and a table of what it holds
  once "Custom formatters" is enabled in the DevTools settings. It registers no formatter in Node.
- `hub.mjs` is the hub, and exports the in-memory source of `memory-source.mjs` for tests and
  demos; `hub-common.mjs` is what the two share and declares the types of the wire, a doc and a
  source, and `hub-flux.mjs` keeps the hub's flux edits and `hub-stream.mjs` sends a doc's
  stream in parts. `ws.mjs` and `hub-ws.mjs` serve
  a hub over WebSocket in Node. A hub welcomes every connection with its one `build`. When
  your server names the build per upgrade, give `attach` a `build_of(req)`, sync or async: its
  value is that connection's `welcome.build`, and null gives the hub's own. Name the build your
  server serves on that upgrade, never the one the page says it runs, so that a page of another
  build still reloads.
- `hub-session.mjs` gives a hub session docs: add a `SessionSource` to the hub's sources and give
  `attach` a `device_of(req)` that names each connection's device, as the value of a cookie you
  set. The hub then publishes a `session` doc per device, whose members are a `tab` doc per
  connection, and names a tab's two in `welcome`. A page registers `Session` and `Tab` of
  `session.mjs`, reads `store.doc('session', link.session_key)`, and calls its `logout()`, which
  every tab of the device sees as `logged_out`. The cookie, who the actor is, and what a logout
  ends, in `on_logout({device, actor})`, are yours. Nothing sets `logged_out` back, so at a login
  after a logout, give the device a new value in your login's response, such as a new cookie. A
  tab still connected keeps the old session doc until it connects again, as after a reload. A hub
  given no device has no session docs.
- `hub-source.mjs` is the hub's end of the hop to a source in another process
  (`protocol/source.md`): add a `RemoteSource` to the hub for each owner, call its
  `connect({send, close})` for each connection to that owner, and hand it the lines you read.
  It keeps one subscription per doc whatever the number of tabs, answers a second reader from
  what it holds, and resumes by version on every new connection. The socket, who may connect and
  which source serves a doc are yours.
- `test-hub.mjs` is a program a test starts with `node`: a hub over in-memory docs with a
  `RemoteSource` on a Unix socket per source, driven by JSON lines on stdin, for a test in another
  language. `protocol/testhub.py` starts it from Python.
- A log, a feed or a trace is a doc with a stream: read it as `doc.stream`, `{id, at, end, items,
  more}` or `null`, where `more` says more of it is still arriving. The link adds each append at
  the offset the doc holds and resumes from that offset after a lost connection
  (`protocol/wire.md`, rules 19 and 20). The in-memory hub sends a stream in parts: its
  `part_bytes` (64 KiB of items) and `part_items` options bound one.
- `../reactive/` is the engine, beside this directory.
