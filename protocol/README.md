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
- `cases/` holds more conversations, for the replayers and a link client: ones a `hub` section
  cannot produce (`wire.md`, *Fixtures*).
- `replay.mjs` and `replay.py` are reference replayers. They agree on every fixture.
- `source.py` is the source's end of `source.md` as a Python library (*A source in Python*, below).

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

## A source in Python

A router written in Python imports `source.py` and writes no protocol code. The library needs
Python 3.11 or later and nothing outside the standard library. gux drives every fixture in
`source-fixtures/` that a source can be driven through, all but `s28`, through it.

It uses `replay.py`, so copy this directory whole. Put the directory that holds your copy on the
import path and import `protocol.source`:

```python
import socket, threading
from protocol import source

router = source.Source('router:r1', build='2026-11-14', on_wanted=derive, on_unwanted=drop, on_method=run)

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

    conn = router.connect(wake)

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

The library touches no socket and starts no thread. You open the connection, decide who may
connect, and open it again after it closed (`source.md`, *Scope*). Every call may come from any
thread.

- **Reading.** Hand `conn.receive` each line you read, with its line feed.
- **Writing.** The library queues the lines for a hub and never writes them. `conn.take()` gives
  you what is queued, in order, and forgets it; write it from one thread per connection.
  `connect(wake)` names what tells you there is something to take: the library calls
  `wake(conn)` outside its lock, on the thread that made the call, each time a call into it
  queued lines for that connection or ended it. Make it cheap, as the event above. A hub that
  stops reading then blocks its own writer and nothing else, and `conn.pending` says how many
  lines wait.
- **Ending.** The library ends a connection when a hub broke the contract or was silent for
  60 s, and when the source handed over. `conn.drained` then says that it ended and that every
  line it queued was taken: write what you took and close the transport. Test `drained`, never
  `ended` after a `take()`, which can miss the last lines. A connection ended in order whose last
  lines nobody takes for 60 s is given up on, and `drained` turns true. Call `conn.end()` when
  the transport closed or you want the connection gone; what was not taken is dropped.

What the library does for you:

- **Your docs.** `router.commit([{kind, key, data}])` is one transaction at the source's next
  `ver_g`. A change carries `data`, `patch` (an RFC 7396 merge patch) or `gone: True`, and may
  carry `lock`, `not_live`, `members` and `deriving`. The library keeps its own copy of each doc,
  answers every `sub` and resume from it, and sends a change to the connections that have the doc.
  A value that is not JSON, and a doc or a transaction that would not fit a line of 16 MiB, is
  refused with `ValueError` and changes nothing. Pass `docs=[…]` to `Source` for the docs you hold
  at the start.
- **Wanted docs.** `on_wanted(kind, key)` is called when a hub first asks for a doc and
  `on_unwanted(kind, key)` when no request for it stands any more, 60 s after a connection that
  held one closed. Derive and watch only wanted docs. For a doc the library does not hold yet, the
  hub's `sub` stays open until you `commit` its `data` or call `router.absent(kind, key)`. The
  library answers from its copy for as long as it holds one: when you stop keeping a doc current
  at `on_unwanted`, call `router.forget(kind, key)`, and derive it again when it is next wanted.
- **Actions.** `on_method(action)` gets each action a hub hands over, with `actor`, `name`, `kind`,
  `key`, `params`, `version`, `req` and `dry_run`. Change your docs with `action.commit([…])` and
  answer once with `action.done(result)` or `action.refuse('denied', why)`, then or later; raising
  `source.Refusal('denied', why)` refuses too. When `action.dry_run` is set the hub asks what the
  action would do: change nothing. The library answers a repeated `req` of the same actor from
  its record without calling you. After that it compares `action.version` with the doc it holds.
  When the doc has changed since that version, or the version is from an earlier start of your
  source, the library refuses the action as `denied`, `stale version`, and does not call you
  (`wire.md`, rule 11). An action that names no version is not checked, and for a doc the library
  does not hold it checks only that the version is from this start. The record is a dict of the last 10 000 answers unless you
  pass `record=`, a mapping from `(actor, req)` to the answer. Back it with the store that holds
  the action's effect, written in the same commit, so a repeat after your restart finds it
  (`wire.md`, rule 16). When your record cannot be written, `done` raises and the action is
  still yours to answer: call `done` again when it can. An `on_method` that raises after it
  committed is answered with what it changed, never with an error.
- **Reading another owner's doc.** `read = router.read(kind, key, on_change)` holds a doc of the
  nexus or of another router over the same connection. `read.doc` is `None` until something of
  the doc arrived. Then it is a copy of what you hold: `data`, `version`, `owner`, the doc's
  fields, `cached` while it is unconfirmed after a lost connection, `gone` when its owner removed
  it (with the data it went with), and `error` when the hub refused it. `read.release()` ends the
  hold. `router.act(kind, key, name, params, on_result=…)` sends an action there, run as the
  actor the hub's `hello` named; an action answered with an error was not run. Your requests go
  out on the newest connection that speaks `proto` 2. After a connection closed the library
  resumes what you read and sends an unanswered action again under its `req`. An action waits in
  the library while no connection can carry it, and a hub that speaks only `proto` 1 is sent
  none of this.
- **The clock.** `router.deadline()` is the next moment, on `time.monotonic()`, at which the
  library needs `router.tick()`: for `alive`, for a connection that went silent, for `working` on
  a request still open, and for the end of the 60 s a doc stays wanted. Read it again after each
  tick and at least every 20 s; nothing comes due sooner than 20 s after it began. The library
  never opens a connection and never retries by a clock.
- **Handing over.** `router.stop()` says `offline` and returns. Each connection ends once what is
  open on it is answered, a `sub` of a doc you are still deriving included, so keep committing.
  When `router.conns` is empty, start the successor's `Source`, under a new `ver_base`
  (`source.md`, source rule 18). After `stop()` the library sends nothing of your own:
  `router.unanswered()` lists your actions that got no answer, for the successor to send again
  with `act(…, req=req)`.
- **A hub that breaks the contract.** The library ends that connection, sets `conn.violation`
  and calls `on_violation(conn, violation)`; `violation.code` is one of the replayers' codes.

The hooks run inside the library's lock, and may call back into it. Hand long work to a thread of
your own and return. A hook that raises does not stop the library's own work: the exception is
raised from the call into the library that was running, `conn.receive` for a hook a hub's line
caused, once that call has finished. An `on_method` that raises before it changed or answered
anything refuses its action as `internal` instead.

`wire.md`, `source.md` and this file are the documentation that travels. gux's knowledge base
is not in any commit you copy, so no file here points into it.
