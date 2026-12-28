# The Gad wire protocol

This directory contains the protocol references and implementations for communication between a Gad page and a hub, and between a hub and its sources. It
comes from the gad repository, beside `gad/`, the page library. Authors of hubs or sources in any language
can copy this directory without `gad/`.

- `wire.md` defines the messages and the rules of the page hop.
- `fixtures/` holds conversations of the page hop as JSON. A fixture's `hub` section lets a hub
  replay it.
- `source.md` defines the hop between a hub and a source, as its differences from `wire.md`.
- `source-fixtures/` holds conversations of the source hop as JSON. A fixture's `source` and `tabs`
  sections let a hub and a source replay it.
- `cases/` holds more conversations, for the replayers and a link client: ones a `hub` section
  cannot produce (`wire.md`, *Fixtures*).
- `replay.mjs` and `replay.py` are reference replayers. They agree on every fixture.
- `source.py` is the source's end of `source.md` as a Python library (*A source in Python*, below).
- `host.py` optionally hosts a `source.py` source over sockets on one event loop (*One event loop
  instead of threads*, below).

## Copying it into a hub

1. Export the directory from one gad commit, for example with
   `git -C <gad> archive <commit> protocol | tar -x -C <destination>`. Take the files from the
   commit, never from a working tree.
2. Copy it whole and record in the consumer the gad commit you copied. When the consumer also
   copies `gad/`, take both from the same commit.
3. Replay the fixtures in the hub's own tests: send the client steps to the hub and compare what
   it sends with the server steps.
4. To update, replace the whole directory from a newer gad commit, so a removed fixture does not
   stay behind, and record the new commit.

Never edit the copy. A change to the protocol goes to gad, where `wire.md`, `source.md`, the
fixtures and both replayers change together, and is copied again.

## What a hub speaks to its sources

gad owns the contract between a hub and its sources, by the owner's agreement of 2026-11-14.
`source.md` defines it and `source-fixtures/` holds its fixtures, so a hub and a source in any
language replay the same conversations. A source replays them as a hub replays `fixtures/`: it
receives the client steps and its answers are compared with the server steps.

From `proto` 2 a source also reads: it subscribes to another owner's doc, and acts on it, through
the hub and on the same connection (`source.md`, *A source that reads*). These requests are not sent to a peer that uses `proto` 1.

The consumer decides how a hub and a source are connected, who may connect, and which source
serves a doc (`source.md`, *Scope*). Store your connection configuration and any
fixtures of your own in a directory beside this copy. Keeping them outside the copied directory
prevents an update from removing them.

## A source in Python

A source written in Python imports `source.py` and writes no protocol code. The library needs
Python 3.11 or later and nothing outside the standard library. gad drives every fixture in
`source-fixtures/` that a source can be driven through, all except `s28`, through the library.

It uses `replay.py`, so copy this directory whole. Put the directory that holds your copy on the
import path and import `protocol.source`:

```python
import socket, threading
from protocol import source

src = source.Source('source:r1', build='2026-11-14', on_wanted=derive, on_unwanted=drop, on_method=run)

def serve(sock):  # one connection to a hub, whoever opened it
    ready = threading.Event()

    def shut():
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass

    def wake(conn):
        ready.set()
        if conn.drained:  # ended, and nothing left to write: this frees a writer stuck on a hub that does not read
            shut()

    conn = src.connect(wake)

    def write():  # the one thread that writes to this hub
        while not conn.drained:
            ready.wait()
            ready.clear()
            try:
                for line in conn.take():
                    sock.sendall(line.encode())
            except OSError:
                conn.end()
        shut()

    writer = threading.Thread(target=write)
    writer.start()
    try:
        with sock.makefile('rb') as lines:
            for line in lines:
                conn.receive(line)
    except OSError:
        pass  # the transport went under the reader
    finally:
        conn.end()
        writer.join()
```

Your application owns the sockets and threads; the library creates neither. You open the connection, decide who may
connect, and open it again after it closed (`source.md`, *Scope*). You may call any library method from any
thread.

- **Reading.** Hand `conn.receive` each line you read, with its line feed.
- **Writing.** The library queues the lines for a hub and never writes them. `conn.take()` gives
  you what is queued, in order, and forgets it; write it from one thread per connection.
  Pass a callback to `connect(wake)` to be notified when output is available: the library calls
  `wake(conn)` outside its lock, on the thread that made the call, each time a call into it
  queued lines for that connection or ended it. Keep this callback brief, for example by setting an event as above. A hub that
  stops reading then blocks its own writer and nothing else, and `conn.pending` says how many
  lines wait.
- **Ending.** The library ends a connection when a hub broke the contract or was silent for
  60 s, and when the source handed over. `conn.drained` then says that it ended and that every
  line it queued was taken: write what you took and close the transport. Test `drained`, never
  `ended` after a `take()`, which can miss the last lines. If a connection ends normally but its last queued
  lines are not taken within 60 s, the library discards them and sets `drained` to true. Call `conn.end()` when
  the transport closed or you want the connection gone; what was not taken is dropped.

What the library does for you:

- **Your docs.** `src.commit([{kind, key, data}])` is one transaction at the source's next
  `ver_g`. A change carries `data`, `patch` (an RFC 7396 merge patch) or `gone: True`, and may
  carry `lock`, `not_live`, `members` and `deriving`. The library keeps its own copy of each doc,
  answers every `sub` and resume from it, and sends a change to the connections that have the doc.
  A value that is not JSON, and a doc or transaction that would not fit a line of 16 MiB, causes
  `ValueError`. The library leaves its state unchanged. Pass `docs=[…]` to `Source` for the docs you hold
  at the start. `act` and `done` raise it too for `params` or a `result` whose line would not fit.
- **A doc you cannot read.** `src.commit([{kind, key, not_live: {'why': …}}])` says so. A doc the
  library holds keeps its data. One it does not hold is made without data: a `sub` of it is answered
  with `not_live` and no `version`, so a page keeps what it shows, and an action on it is refused
  `transient`. When you can read it, commit its `data` with `not_live: None`.
- **Wanted docs.** `on_wanted(kind, key)` is called when a hub first asks for a doc and
  `on_unwanted(kind, key)` when no request for it remains registered, 60 s after a connection that
  held one closed. Derive and watch only wanted docs. For a doc the library does not hold yet, the
  hub's `sub` stays open until you `commit` its `data` or call `src.absent(kind, key)`. The
  library answers from its copy for as long as it holds one: when you stop keeping a doc current
  at `on_unwanted`, call `src.forget(kind, key)`, and derive it again when it is next wanted.
- **How often a doc is sent.** You choose a rate for each doc; the hub and the page choose none.
  A doc is sent in one of three ways:
  - *At once.* `src.commit([…])` sends the change now. Use it for what a person did.
    `action.commit([…])` always goes at once.
  - *Paced.* `src.commit([…], pace=5)` changes a doc at most once in 5 s. A doc committed
    less than 5 s ago keeps its data for now and the library holds the change. A later paced
    change of the same doc takes the held one's place, so the newest value is the one sent.
    `src.tick()` commits it when the 5 s have passed, and `src.deadline()` names that
    moment. `commit` returns `None` when it held every change. A doc that no commit changed
    within the pace goes at once, and so does the first data of a doc a hub waits for. A paced
    change carries the doc whole, `data` or `gone`; a `patch` with `pace` causes `ValueError`.
  - *On demand.* Derive a doc from `on_wanted` and stop at `on_unwanted` (*Wanted docs*, above).

  A commit without `pace` drops the change the library holds for its docs, and so do
  `src.absent` and `src.forget`. A held change is older than the change that dropped it,
  so what a person did is never followed by data from before it. Derive the doc again after the
  action when you need the two combined.

  ```python
  def on_method(action):                  # a person moved a card: every tab sees it now
      action.commit([{'kind': 'board', 'key': action.key, 'patch': action.params}])
      action.done()

  def on_progress(job, data):             # a running job reports many times a second
      src.commit([{'kind': 'job', 'key': job, 'data': data}], pace=2)
      rearm()                             # the wait for src.deadline() may now end sooner

  def on_wanted(kind, key):               # derived only while a hub asks for it
      if kind == 'log':
          start_deriving(key)

  def on_unwanted(kind, key):
      if kind == 'log':
          stop_deriving(key)
          src.forget(kind, key)
  ```

  This paces what the source sends. `track`'s `pace` in `gad/` paces how often a page draws
  data it already received, and saves nothing on the connection.
- **Actions.** `on_method(action)` gets each action a hub hands over, with `actor`, `name`, `kind`,
  `key`, `params`, `version`, `req` and `dry_run`. Change your docs with `action.commit([…])` and
  answer once with `action.done(result)` or `action.refuse('denied', why)`, then or later; raising
  `source.Refusal('denied', why)` refuses too. When `action.dry_run` is set the hub asks what the
  action would do: change nothing. The library answers a repeated `req` of the same actor from
  its record without calling you. After that it compares `action.version` with the doc it holds.
  When the doc has changed since that version, or the version is from an earlier start of your
  source, the library refuses the action as `denied`, `stale version`, and does not call you
  (`wire.md`, rule 11). An action that names no version is not checked, and for a doc the library
  does not hold it checks only that the version is from this start. The record is a dict that ends with your process unless you
  pass `record=`, a mapping from `(actor, req)` to the answer. Back it with the store that holds
  the action's effect, written in the same commit, so a repeat after your restart finds it
  (`wire.md`, rule 16). Keep each answer as long as you keep that effect, and drop none by count
  or by age: a tab sends an unanswered action again however long it was away, and without the
  answer the action runs a second time or is refused as stale though it ran. The library's own
  dict drops none either, so it grows by one answer for each recorded action. When your record cannot be written, `done` raises and your application
  still needs to answer the action: call `done` again when it can. An `on_method` that raises after it
  committed is answered with what it changed, never with an error.
- **Saving an effect with its answer.** `action.commit` publishes at once and `action.done` records
  the answer after it, so a source that stops between the two has published a change that a resend
  runs again. A source whose docs and record outlive it passes both to `done` instead, with the
  `save` that stores them in one transaction:

  ```python
  def increment(action):
      n = db.execute('SELECT n FROM counter').fetchone()[0] + 1

      def save(key, answer):
          with db:  # commits both, or rolls both back
              db.execute('UPDATE counter SET n = ?', (n,))
              db.execute('INSERT INTO answers VALUES (?, ?, ?)', (*key, json.dumps(answer)))

      action.done(n, changes=[{'kind': 'counter', 'key': action.key, 'data': {'n': n}}], save=save)
  ```

  `record.get((actor, req))` returns the row `save` wrote, parsed, or None; the library writes
  nothing to the record itself here. The library checks the changes, calls `save`, and sends the
  change and the answer only after it returns, so `save` must not call into the library. When
  `save` raises, nothing is published or recorded and `ver_g` does not move. An exception
  that `on_method` lets through refuses the action as `internal`, and a
  `source.Refusal('transient', why)` from `save` refuses it as `transient`. A source that stops after the transaction answers the resend from the
  record without calling you, and starts with the saved doc.
- **Reading another owner's doc.** `read = src.read(kind, key, on_change)` holds a doc of
  another owner over the same connection. `read.doc` is `None` until something of
  the doc arrived. Then it is a copy of what you hold: `data`, `version`, `owner`, the doc's
  fields, `cached` while it is unconfirmed after a lost connection, `gone` when its owner removed
  it (with the data it went with), and `error` when the hub refused it. `read.release()` ends the
  hold. `src.act(kind, key, name, params, on_result=…)` sends an action there, run as the
  actor the hub's `hello` named; an action answered with an error was not run. Your requests go
  out on the newest connection that speaks `proto` 2. After a connection closed the library
  resumes what you read and sends an unanswered action again under its `req`. An action waits in
  the library while no connection can carry it, and a hub that speaks only `proto` 1 is sent
  none of this.
- **The clock.** `src.deadline()` is the next moment, on `time.monotonic()`, at which the
  library needs `src.tick()`: for `alive`, for a connection that went silent, for `working` on
  a request still open, for the end of the 60 s a doc stays wanted, and for a change a paced
  commit holds. Each is something the protocol owes at a moment known in advance, so a wait
  armed at the deadline is not polling: nothing is looked at to see whether it changed, and an
  idle source wakes once per 20 s per connection to say `alive`. Only a call into the library
  moves the deadline. Read it again after `tick` and after any call you made since you armed the
  wait. A loop that makes its calls on its own thread reads it once per turn. A call from another
  thread that queues lines wakes that loop through `wake`. A call that queues nothing can still
  bring the deadline forward: a `commit` with `pace` that held its change. After such a call, wake
  the waiting thread yourself. The threaded example above leaves the clock to you: one thread
  that waits until the deadline and is woken after such a call does it. The library never opens a connection and never retries by a clock.
- **Handing over.** `src.stop()` says `offline` and returns. Each connection ends once all
  requests open on it are answered. These include subscriptions to docs you are still deriving,
  so continue committing their data.
  When `src.conns` is empty, start the successor's `Source`, under a new `ver_base`
  (`source.md`, source rule 18). After `stop()` the library sends no new requests on behalf of your application:
  `src.unanswered()` lists your actions that got no answer, for the successor to send again
  with `act(…, req=req)`.
- **A hub that breaks the contract.** The library ends that connection, sets `conn.violation`
  and calls `on_violation(conn, violation)`; `violation.code` is one of the replayers' codes.

The hooks run inside the library's lock, and may call back into it. For long operations, start work on an application
thread and return from the hook. A hook that raises does not stop the library's own work: the exception is
raised from the call into the library that was running, `conn.receive` when a received line
triggered the hook, once that call has finished. An `on_method` that raises before it changed or answered
anything refuses its action as `internal` instead.

### One event loop instead of threads

`host.py` is an optional helper that hosts every connection of one `Source` on one thread with
`selectors`, which is epoll on Linux. Use it instead of the threaded example when you want one
loop. It is not part of the library: `source.py` still creates no socket, thread or timer, and you
still dial or accept, decide who may connect, and decide when to connect again.

```python
import selectors, socket, threading
from protocol import host, source

src = source.Source('source:r1', build='2026-11-14', on_wanted=derive, on_unwanted=drop, on_method=run)
loop = host.Host(src, on_closed=lost)  # lost(conn) runs on the loop's thread after a socket closed

def dial():
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.connect(HUB_SOCKET)
    loop.add(sock)  # from any thread; the host owns and closes the socket from here on

threading.Thread(target=loop.run).start()  # or call loop.run() on a thread you already have
dial()

def on_progress(job, data):  # on another thread
    if src.commit([{'kind': 'job', 'key': job, 'data': data}], pace=2) is None:
        loop.rearm()  # the change was held: the wait may now end sooner
```

Each turn of `loop.run()` waits until a socket is readable, a socket with output waiting is
writable, another thread woke it, or `src.deadline()` came, whichever is first. It never wakes
on a fixed period. Then it hands `receive` each whole line read and keeps a partial one, calls
`tick` when the deadline came, and writes what the library queued without blocking, keeping
what the socket did not take for when it is writable. It takes new lines only once the last ones
are written, so lines a hub does not read stay in the library, which ends that connection after
60 s. It closes a socket once `drained` says the library is done with it and everything taken is
written, and calls `on_closed(conn)`. `loop.close()` ends every connection and returns from `run`.

Call the library from any thread. A call that queues lines wakes the loop through the `wake`
callback the host passes to `connect`. A `commit` with `pace` that held its change queues nothing,
so call `loop.rearm()` after it, as above, unless you made it on the loop's thread, in a hook. A
hook's exception is raised from `run` once that turn is done; to keep the loop going, call
`loop.step()` yourself and handle it.

## Testing against a hub

`testhub.py` starts Gad's own hub, `gad/test-hub.mjs`, in a Node process for a Python test, and
connects a `Source` to it over a Unix socket. It needs `gad/` from the same gad commit beside this
directory, Node 22.3 or later on the path and Python 3.11 or later, and nothing outside the standard
library. The hub holds in-memory docs, and every actor may run the built-in `set` on them.

A tool or a test that reads Gad state needs no tab client: a reader is a `Source` that owns no docs.
Its connection is a source connection, the hub's `RemoteSource`, so the hub admits it at `proto` 2
only when the hub names the actor it serves that source as. The hub runs the reader's `sub` and
`method` as that actor (`source.md`, *A source that reads*). A hub that names no actor speaks
`proto` 1, and a reader reads nothing there.

```python
import queue
from protocol import source, testhub

def test_a_tool_reads_the_board():
    docs = [{'kind': 'board', 'key': 'b1', 'data': {'title': 'one'}}]
    with testhub.Hub(docs=docs, sources=[{'name': 'reader', 'actor': 'tool:reader'}]) as hub:
        reader = source.Source('tool:reader', build='test')  # owns no docs
        link = testhub.connect(reader, hub.socket('reader'))
        try:
            seen = queue.Queue()
            read = reader.read('board', 'b1', lambda r: seen.put(r.doc))

            def until(data):  # on_change runs on the link's reader thread
                while (seen.get(timeout=10) or {}).get('data') != data:
                    pass

            until({'title': 'one'})
            hub.commit([{'kind': 'board', 'key': 'b1', 'patch': {'title': 'two'}}])
            until({'title': 'two'})
            read.release()
        finally:
            link.close()
```

- **`Hub(docs, sources)`** starts the process with its sockets in a new temporary directory, under
  `/tmp` when a socket path under `$TMPDIR` would be too long for a Unix socket, and returns once every
  socket listens; the process says so, so nothing sleeps. Each of `sources`, `{name, actor, kinds}`,
  is one socket, `hub.socket(name)`: `actor` is the reader's actor, or `None` for a hub that speaks
  `proto` 1, and `kinds` are the kinds a source on it owns. Leaving the `with`, also by an
  exception, ends the process, killing it after `timeout`, and removes the directory and its sockets.
- **Driving it.** `hub.commit(changes)` changes the in-memory docs. `hub.tab(name, msg)` sends a
  message as a tab, so a test reads a source's own docs as a page would. `hub.drop(name)` ends that
  socket's connections, for a test of reconnection: connect again with a new `testhub.connect`.
- **What it saw.** `hub.events` lists what the hub reported, in order: `{source, got}` for each line
  a source sent, `{source, sent}` for each line the hub sent it, `{source, state}` for `up` and
  `down` and `offline`, `{tab, got}` for each message a tab got, and `{tab, closed: {code, why}}` when
  the hub closed a tab's connection, after which `hub.tab` on that name raises. `hub.wait(test)` returns the first event
  `test` accepts and raises `TimeoutError` after `timeout`. `hub.got(source=name)` lists the
  messages a source sent.
- **`testhub.connect(source, path)`** hosts one connection as *A source in Python* does, with a
  thread that ticks the source's clock, and returns a `Link`. `link.close()` ends it.

A source linked to several hubs sends its own reads and actions only on a connection that speaks
`proto` 2, the newest one, also when a `proto` 1 connection is newer; while none is up an action
waits, and a reconnect resumes the reads. Both hubs still read the docs the source owns.

`wire.md`, `source.md` and this file are the documentation that travels with a copy of
`protocol/`. The guide pages in gad's repository (`guide/`, served by `npm run serve`) show the
protocol running in a page and do not travel.
