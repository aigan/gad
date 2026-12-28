# @tt-about source-library
# @tt-about link
"""The source's end of the Gad source hop (protocol/source.md), in Python.

A process that owns docs imports this module instead of writing the hop. A
`Source` holds the owner's docs and versions, answers a hub's requests, tells its host which docs are
wanted, and reads other owners' docs through the same hub (source.md, A source that reads).

It touches no socket. The host opens the connection, hands each line it read to
`Connection.receive`, and writes the lines `Connection.take` gives it. The host also drives the
clock: `Source.deadline` says when the library next needs `Source.tick`. Who dials, who may
connect and when a closed connection is opened again are the host's (source.md, Scope).

Every call may come from any thread. The library's state is under one lock, and it calls nothing
of the host's that writes to a hub, so a hub that stops reading holds up nothing here.

Standard library only. It stands beside replay.py and uses its shape checks and its line format,
so a consumer copies protocol/ whole.
"""
import collections
import copy
import json
import secrets
import threading
import time
import uuid

if __package__:
    from . import replay
else:  # protocol/ itself is on the path, not its parent
    import replay

PROTO = 2
ALIVE_S = 20  # source.md, Transport: a side that sent nothing for this long says alive
SILENCE_S = 60  # … and a connection that delivered nothing for this long is dead
WORKING_S = 20  # wire rule 18: a request still open says working this often
WANTED_S = 60  # source rule 17: a closed connection's docs stay wanted this long
NEVER = float('-inf')  # when a doc that no commit changed yet was last committed
MAX_LINE = 16 * 1024 * 1024
MAX_ID = 2 ** 53 - 1  # room in a line checked before it has its id, which may differ each time it is sent
JSON_HEADROOM = 32  # nesting for the wire envelope and the extra call frames at publish, tick or resend
FLUX_LIMIT = 65536  # a doc's flux as JSON
VIEWERS_LIMIT = 65536  # the viewers a doc lists, as JSON
# What one doc, and the changes of one transaction, may come to as JSON, names, data and fields: the rest of a line
# of 16 MiB is the tx around them and a doc's flux and viewers. A large tx envelope lowers this limit.
DOC_LIMIT = MAX_LINE - FLUX_LIMIT - VIEWERS_LIMIT - 65536
DOC_FIELDS = ('lock', 'not_live', 'members')  # what a host sets on a doc beside its data
OWN_FIELDS = ('base', 'pushed', 'by', 'flux', 'viewers')  # what the library writes on a change itself
ANSWERED_BY = {'sub': ('ready', 'nosub'), 'unsub': ('ready',), 'method': ('result',)}
OFFLINE = {'class': 'transient', 'why': 'offline'}  # wire rule 13: how a request that arrives after offline is refused

Violation = replay.Violation


def doc_id(kind, key):
    """What the library keys a doc by. A pair, so no kind and key of one doc spell another's."""
    return (kind, key)


def _copy(value, what):
    """A copy of a JSON value the host handed over, so a later change of the host's own is not the library's
    returns the copy and its length as JSON
    raises ValueError for a value that is not JSON."""
    # Exercise the encoder with room to spare before the source takes a version or records a request.
    for _ in range(JSON_HEADROOM):
        value = [value]
    try:
        text = json.dumps(value, allow_nan=False)
    except (TypeError, ValueError, RecursionError) as e:
        raise ValueError(f'{what} is not JSON: {e}') from None
    text = text[JSON_HEADROOM:-JSON_HEADROOM]
    if len(text) > MAX_LINE:
        raise ValueError(f'{what} does not fit a line of 16 MiB')
    try:
        return json.loads(text), len(text)
    except RecursionError:
        raise ValueError(f'{what} is nested deeper than this source reads') from None


def _check_line(msg, what):
    """Refuses a message the host's value makes too long to send
    raises ValueError for one whose line is over 16 MiB. `to_line` gives ASCII, so its characters are bytes."""
    if len(replay.to_line(msg)) > MAX_LINE:
        raise ValueError(f'{what} does not fit a line of 16 MiB')


class Refusal(Exception):
    """Raised by an `on_method` to refuse the action: `cls` is an error class of wire.md."""

    def __init__(self, cls, why=''):
        if cls not in replay.ERROR_CLASSES or not isinstance(why, str):
            raise ValueError(f'a refusal is one of {replay.ERROR_CLASSES} and a reason, not {cls!r}')
        super().__init__(f'{cls}: {why}')
        self.cls = cls
        self.why = why


class Action:
    """One action a hub handed over for an actor (source rule 4). The host's `on_method` gets it,
    commits through it, and answers it once with `done` or `refuse`, then or later. `dry_run` says the
    hub asked what the action would do: it must change nothing, and its answer is not recorded."""

    def __init__(self, source, record_key, msg):
        self.source = source
        self.record_key = record_key  # (actor, req), or None for a dry run
        self.actor = msg['actor']
        self.req = msg['req']
        self.name = msg['name']
        self.kind = msg['kind']
        self.key = msg['key']
        self.params = msg['params']
        self.version = msg['version']
        self.dry_run = record_key is None
        self.committed = None
        self.answered = False
        self.waiters = []  # (connection, id) of each method that asks for this action's answer

    def commit(self, changes):
        """Commits `changes` as this action's actor
        returns the transaction's `{owner, ver_base, ver_g}`, or None for no changes."""
        with self.source._entry:
            version = self.source.commit(changes, by=self.actor)
            if version is None:
                return None
            self.committed = version
            return dict(version)

    def done(self, result=None, *, changes=None, save=None):
        """Answers the action. The answer is recorded under its actor and req (wire rule 16).

        With `save` the host stores the action's effect and answer in one transaction of its own. The
        library checks `changes`, then calls `save(key, answer)`, and publishes and answers only after
        it returns. `save` must store the effect and `record[key] = answer` together, raise only when
        neither was stored, and not call into the library, since `answer` already names the version the
        changes take. When it raises, nothing changes, the action stays unanswered and the exception
        comes out of this call; raised on out of `on_method`, it refuses the action.

        raises ValueError for a result that is not JSON or does not fit a line of 16 MiB, for changes `commit` would refuse, for
        `changes` without `save` and for `save` on a source that was given no `record`, RuntimeError
        for a second answer, and for `save` on a dry run or on an action that already committed."""
        self.source._answer_action(self, result=result, changes=changes, save=save)

    def refuse(self, cls, why=''):
        """Answers the action with an error. A refused action records nothing
        raises ValueError for an error class wire.md does not have, RuntimeError for an action that
        committed: it ran, so `done` answers it."""
        self.source._answer_action(self, refusal=(cls, why))


class Read:
    """One hold on another owner's doc, from `Source.read`, until `release`."""

    def __init__(self, source, i, on_change):
        self.source = source
        self.id = i
        self.kind, self.key = i
        self.on_change = on_change
        self.held = True

    @property
    def doc(self):
        """What the source holds of the doc, as a copy: `owner`, `version`, `data`, `cached`, `gone`, `error`,
        `by`, `deriving` and the doc's fields. None until something of it arrived, and after `release`.
        A doc that is `gone` keeps the data it went with; one answered `not_found` has only its `error`."""
        with self.source._entry:
            d = self.source.read_docs.get(self.id) if self.held else None
            return copy.deepcopy(d) if d else None

    def release(self):
        """Ends this hold. The last hold on a doc sends its `unsub`."""
        self.source._release(self)


class Connection:
    """One connection to a hub, from `Source.connect`. The host feeds it what it reads and writes what it takes."""

    def __init__(self, source, wake):
        self.source = source
        self.ended = False  # the library is done with it: it queues nothing more
        self.violation = None  # what the hub sent that ended the connection
        self.hello = False
        self.spoken = None  # the lower of this source's proto and the hub's, once its hello came
        self.build = None  # the hub's, from its hello
        self.offline = False
        self.sent_at = self.heard_at = source.clock()
        # The hub's conversation: this source owns the docs.
        self.open = {}  # the hub's id → {type, said}, until it is answered
        self.seen = set()  # every id the hub sent a request under: none is used twice (wire rule 9)
        self.standing = {}  # doc id → the id of the sub its request stands by (source rule 6)
        self.queue = {}  # doc id → the hub's subs and unsubs of it not served yet, in the order sent
        self.subs = set()  # doc ids whose changes go to this connection
        self.viewing = {}  # (doc id, actor) → count (source rule 11)
        # The source's own conversation: it reads other owners' docs (source rule 19).
        self.mine = set()  # ids of its own requests open here
        self.read_standing = set()  # doc ids it sent a sub of here and no unsub since
        self.read_subs = set()  # doc ids the hub sends it changes of here
        self.read_released = {}  # doc id → how many subscriptions of it the source gave up here that the hub may still feed
        self.read_refused = set()  # doc ids whose sub the hub refused here for good
        self.read_owners = {}  # another owner → the ver_base its last tx here came under (wire rule 4)
        self._wake = wake
        self._outbox = collections.deque()  # lines made under the lock, in order, until the host takes them
        self._aborted = False

    def receive(self, line):
        """Takes one line the hub sent, with its line feed, as `str` or UTF-8 `bytes`. A line that breaks
        the contract ends the connection and sets `violation`."""
        self.source._receive(self, line)

    def take(self):
        """returns the lines to write to the hub, in order, and forgets them. One thread writes for one
        connection, and closes the transport once `drained` says so."""
        with self.source._entry:
            return self._popped()

    def _popped(self):
        out = []
        while True:
            try:
                out.append(self._outbox.popleft())
            except IndexError:
                return out

    def end(self):
        """Tells the library that the transport closed, or that the host ends the connection. What was
        not taken yet is dropped."""
        with self.source._entry:
            self.source._drop(self, True)

    @property
    def pending(self):
        """How many lines wait to be taken: a number that keeps growing says the hub does not read."""
        with self.source._entry:
            return len(self._outbox)

    @property
    def drained(self):
        """Whether the library ended the connection and every line it queued was taken: once the host
        has written what it took, it closes the transport. Read under the lock, so it is never true
        while a last line is still to take."""
        with self.source._entry:
            return self.ended and not self._outbox

    def _send(self, msg):
        if self._aborted:
            return
        line = replay.to_line(msg)
        if len(line) > MAX_LINE // 4 and len(line.encode('utf-8')) > MAX_LINE:
            # Docs that each fit a line, pushed whole in one transaction, may not fit one together. The receiver
            # would close on such a line (source.md, Transport), so the connection ends: the hub then
            # asks for each doc again and gets each in a tx of its own. It ends when the call into the library
            # does, so that the withdrawal of its presence cannot reach another connection before this tx.
            self._aborted = True
            self._outbox.clear()
            self.source._unfit.append(self)
            return
        self.sent_at = self.source.clock()
        self._outbox.append(line)
        self.source._dirty.add(self)


class _Entry:
    """Holds the source's lock for one call into the library. When the outermost one ends, each connection
    with something for the host is woken and a hook's failure is raised, both outside the lock."""

    def __init__(self, source):
        self.source = source
        self.depth = 0

    def __enter__(self):
        self.source.lock.acquire()
        self.depth += 1

    def __exit__(self, kind, value, traceback):
        s = self.source
        while self.depth == 1 and s._unfit:
            s._drop(s._unfit.pop(0), True)
        self.depth -= 1
        dirty, failed = (), None
        if not self.depth:
            dirty, s._dirty = s._dirty, set()
            if s._failed:
                failed, s._failed = s._failed[0], []
        s.lock.release()
        for c in dirty:
            if c._wake:
                try:
                    c._wake(c)
                except Exception as e:  # one host's wake must not keep the others from theirs
                    failed = failed or e
        if failed is not None and value is None:
            raise failed
        return False


def _read_doc():
    return {'owner': None, 'version': None, 'data': None, 'cached': False, 'gone': False, 'members': None, 'flux': None,
            'viewers': None, 'lock': None, 'not_live': None, 'deriving': False, 'by': None, 'error': None}


_KEEP = object()  # a change that leaves the doc's data as it is


def _fits(body, sent, doc_limit):
    """Whether changes fit one tx, which is one line: `body` is their docs, names, data and fields, `sent`
    adds what goes with them, flux, viewers and marks. Both leave room for the tx around them."""
    return body <= doc_limit and sent <= doc_limit + FLUX_LIMIT + VIEWERS_LIMIT + 32768


class Source:
    """One owner's docs and its link to its hubs.

    `owner` names it and `build` its code. `ver_base` is new at each start when not given. `docs` are the
    docs it starts with, `{kind, key, data, ver_g?, lock?, not_live?, members?}`. `proto` is the highest
    version of source.md it speaks. `record` maps `(actor, req)` to an action's answer and outlives a
    restart when the host backs it with its own store (wire rule 16); the library's own is a dict that
    ends with the process. Neither drops an answer while the source keeps the action's effect: a tab sends
    an unanswered action again however long it was away. `start` names this start in the `req` of the
    source's own actions. `clock` gives seconds.

    The hooks are called inside the library's lock and must return at once:
    `on_wanted(kind, key)` and `on_unwanted(kind, key)` when a doc starts and stops being wanted,
    `on_method(action)` for each action to run, `on_violation(connection, violation)`. A hook may call
    back into the library. One that raises does not stop the library's own work: its exception is
    raised from the call into the library that was running, once that call has finished.

    The library refuses an action whose version is stale (wire rule 11) and does not call `on_method`
    for it.
    """

    def __init__(self, owner, *, build, ver_base=None, ver_g=0, actor='hub', proto=PROTO, docs=(), record=None, start=None,
                 clock=time.monotonic, on_wanted=None, on_unwanted=None, on_method=None, on_violation=None):
        if not replay.is_str(owner) or not replay.is_str(build):
            raise ValueError('a source needs an owner and a build')
        self.lock = threading.RLock()
        self._entry = _Entry(self)
        self._dirty = set()  # connections to wake when the call into the library ends
        self._failed = []  # what the host's hooks raised during it
        self._unfit = []  # connections a line did not fit, ended when the call into the library does
        self.owner = owner
        self.build = build
        self.ver_base = ver_base or uuid.uuid4().hex
        # A tx carries a ver_g of 1 or more, so a source that starts with docs starts there.
        self.ver_g = ver_g = max(ver_g, 1) if docs else ver_g
        self.actor = actor
        self.proto = proto
        self.clock = clock
        self.on_wanted = on_wanted
        self.on_unwanted = on_unwanted
        self.on_method = on_method
        self.on_violation = on_violation
        self.own_record = record is None
        self.record = {} if record is None else record
        self.conns = []
        self.stopped = False
        self.docs = {}
        doc_limit = self._tx_doc_limit() if docs else DOC_LIMIT
        for d in docs:
            if not 1 <= d.get('ver_g', ver_g) <= ver_g:
                raise ValueError(f"{d['kind']} {d['key']} starts at a ver_g that is not between 1 and the source's")
            doc, length = _copy({'kind': d['kind'], 'key': d['key'], 'data': d['data'], **{f: d.get(f) for f in DOC_FIELDS}}, 'a doc')
            if length > doc_limit:
                raise ValueError(f"{d['kind']} {d['key']} would not fit a line of 16 MiB")
            self.docs[doc_id(d['kind'], d['key'])] = {'ver_g': d.get('ver_g', ver_g), 'data_g': d.get('ver_g', ver_g),
                                                      'deriving': False, 'size': length,
                                                      'at': NEVER, **doc}
        self.paced = {}  # doc id → the change `commit(..., pace=)` holds for it: its plan, its length and when it is due
        self.missing = set()  # wanted doc ids the source has none of: the host said so, or the doc went gone
        self.wanted = set()  # doc ids the host was told are wanted
        self.linger = {}  # doc id → when a closed connection's request stops keeping it wanted
        self.draining = []  # connections ended in order whose last lines the host has not taken yet
        self.forgot_g = 0  # the highest version of a doc dropped with `forget`
        # Presence and flux are the hub's to end (source rules 11 and 12), so both are kept whether or not
        # the source holds the doc just now.
        self.viewing = {}  # doc id → {actor: count}, over every connection
        self.fluxes = {}  # doc id → {field: {by, value}}
        self.running = {}  # (actor, req) → the Action still to be answered
        # What the source reads of other owners' docs (source rules 19 to 26).
        self.start = start or secrets.token_hex(4)
        self.next_id = 1
        self.next_req = 1
        self.next_act = 1  # the order its own actions were asked in, which a resend keeps
        self.reads_actor = None  # who the hub serves this source as, from the last hello that named one
        self.reading = {}  # doc id → the holds on it
        self.read_docs = {}  # doc id → what it holds of the doc
        self.asked = {}  # its own id → the open request, in the order sent
        self.resend = []  # its own actions no connection carries now, in the order asked
        self.behind = set()  # doc ids it reads and knows it lost a tx of: only the doc whole brings them on

    # The host's side.

    def connect(self, wake=None):
        """Opens a connection to a hub and queues `welcome`. `wake(connection)` is called, outside the
        library's lock, whenever the connection has lines for `Connection.take` or has ended, the first
        time before this returns
        returns the `Connection`
        raises RuntimeError on a source that said offline, which welcomes no one (source rule 18)."""
        c = None
        try:
            with self._entry:
                if self.stopped:
                    raise RuntimeError('a source that said offline welcomes no connection')
                c = Connection(self, wake)
                self.conns.append(c)
                c._send({'type': 'welcome', 'ver_base': self.ver_base, 'build': self.build, 'actor': self.actor,
                         'proto': self.proto, 'owner': self.owner})
                return c
        except Exception:
            if c is not None:  # its first wake raised: the host gets no connection, so none is kept
                c._wake = None
                c.end()
            raise

    def commit(self, changes, *, by=None, pace=None):
        """Commits one transaction: a list of `{kind, key}` with `data`, `patch` or `gone`, and optionally
        `lock`, `not_live`, `members` and `deriving`. It is sent to each connection that has the doc.
        With `pace`, a number of seconds, a doc committed less than that long ago is not changed now: its
        change is held, in place of one held before, and `tick` commits it when that time has passed
        (`deadline` names the moment). A commit without `pace` drops what is held for its docs, so a held
        change never follows a newer one. A paced change carries the doc whole, `data` or `gone`
        A change that sets `not_live` and carries no `data` makes a doc the source cannot read, when the
        source holds none: it has no data until a change gives it some (source.md, A doc a source cannot read)
        returns its `{owner, ver_base, ver_g}`, or None when nothing was committed now
        raises ValueError, with nothing changed, for a change the source hop does not carry, the docs do
        not allow, or that makes a doc or the transaction too large for a line, for a `patch` with `pace`,
        and for a `by` that is no actor id."""
        with self._entry:
            if by is not None and not replay.is_str(by):
                raise ValueError('by is an actor id')
            if pace is not None and (isinstance(pace, bool) or not isinstance(pace, (int, float)) or not pace >= 0):
                raise ValueError('pace is a number of seconds')
            plans, held = self._checked(changes, by, pace)
            self.paced.update(held)
            return self._transact(plans, by)

    def _checked(self, changes, by, pace=None):
        """Checks the changes of one transaction and changes nothing
        returns `(plans, held)`: what `_transact` takes, and what a paced commit holds for later
        raises ValueError as `commit` does."""
        now = self.clock()
        doc_limit = self._tx_doc_limit()
        plans, held, seen, total, sent = [], {}, set(), 0, 0
        for raw in list(changes):
            c, i, data, size, length = self._plan(raw, doc_limit)
            if i in seen:
                raise ValueError(f"{c['kind']} {c['key']} changes twice in one transaction")
            seen.add(i)
            d = self.docs.get(i)
            plan = (c, i, data, size)
            if pace is not None:
                if 'patch' in c:
                    raise ValueError(f"{c['kind']} {c['key']}: a paced change carries the doc whole, data or gone")
                if d is not None and now < d['at'] + pace:
                    if 'data' not in c and length > doc_limit:
                        raise ValueError(f"{c['kind']} {c['key']} would not fit a line of 16 MiB")
                    held[i] = {'plan': plan, 'length': length, 'due': d['at'] + pace}
                    continue
            body, whole = self._weigh(plan, length, by)
            total, sent = total + body, sent + whole
            plans.append(plan)
        if plans and not _fits(total, sent, doc_limit):
            raise ValueError('the changes of this transaction would not fit a line of 16 MiB')
        return plans, held

    def _plan(self, raw, doc_limit):
        """Checks one change the host handed over against the docs as they are
        returns `(the change copied, doc id, the doc's data after it or _KEEP, the doc's size, the change's length)`
        raises ValueError for a change that cannot be committed."""
        c, length = _copy(raw, 'a change')
        if not replay.is_obj(c):
            raise ValueError('a change is an object')
        for f in OWN_FIELDS:
            if f in c:
                raise ValueError(f'{f} on a change is the library\'s to write')
        cleared = 'members' in c and c['members'] is None
        checked = {**c, 'members': []} if cleared else c
        try:
            replay.check_change({**checked, 'base': 0} if 'patch' in c else checked, 'source')
        except Violation as e:
            raise ValueError(str(e)) from None
        i = doc_id(c['kind'], c['key'])
        d = self.docs.get(i)
        # A list cleared with None is [] (wire.md, `members`); a doc with no list takes none.
        if cleared:
            if d is None or d['members'] is None:
                del c['members']
            else:
                c['members'] = []
        if 'data' not in c:
            if d is None and (c.get('gone') or not c.get('not_live')):
                raise ValueError(f"{c['kind']} {c['key']} is not a doc of this source: a doc is made with data or not_live")
            if 'patch' in c and (d is None or 'data' not in d):
                raise ValueError(f"{c['kind']} {c['key']} has no data to patch")
            if d and 'data' not in d and 'not_live' in c and not c['not_live']:
                raise ValueError(f"{c['kind']} {c['key']} has no data: its not_live stays set until it has")
        data = _KEEP
        if 'patch' in c:
            try:
                data = replay.merge_patch(d['data'], c['patch'])
            except RecursionError:
                raise ValueError(f"{c['kind']} {c['key']}: a patch nested deeper than this source reads") from None
        elif 'data' in c:
            data = c['data']
        # `size` is an upper bound of the doc whole, names and fields too, cheap to keep: only a doc
        # near the limit is measured.
        if c.get('gone'):
            size = 0
        elif d is None:
            size = length
        elif 'data' in c:  # sent whole, with the fields the doc keeps
            size = length + len(json.dumps({f: d[f] for f in DOC_FIELDS if f not in c}))
        else:
            size = d['size'] + length
        if size > doc_limit:
            fields = {f: c[f] if f in c else d and d[f] for f in DOC_FIELDS}
            size = len(json.dumps([c['kind'], c['key'], d and d.get('data') if data is _KEEP else data, fields]))
            if size > doc_limit:
                raise ValueError(f"{c['kind']} {c['key']} would not fit a line of 16 MiB")
        return c, i, data, size, length

    def _weigh(self, plan, length, by=None):
        """What one change comes to in a tx. A change with `data` is sent as the whole doc (`_apply`)
        returns `(its doc or change, that with what goes with it)`, as `_fits` takes them."""
        c, i, _, size = plan
        whole = 'data' in c
        body = size if whole else length
        extra = [by, self.fluxes.get(i), self._viewers(i)] if whole else [by]
        if 'patch' in c:
            extra.append(self.docs[i]['ver_g'])  # the base is added by _apply
        return body, body + len(json.dumps(extra)) + (128 if whole else 32)

    def _transact(self, plans, by=None):
        """Commits checked changes as one transaction at the next `ver_g`. A change held for one of
        its docs is older than this one and is dropped
        returns its `{owner, ver_base, ver_g}`, or None for no changes."""
        if not plans:
            return None
        for _, i, _, _ in plans:
            self.paced.pop(i, None)
        self.ver_g += 1
        version = {'owner': self.owner, 'ver_base': self.ver_base, 'ver_g': self.ver_g}
        self._publish([self._apply(c, i, data, size, by) for c, i, data, size in plans])
        return version  # publishing may close a connection, whose presence is withdrawn in a later transaction

    def absent(self, kind, key):
        """Says the source has no such doc. A `sub` waiting for it is answered `not_found`, a resume
        `gone` (source rule 9). For a doc the source holds it commits `gone`."""
        with self._entry:
            i = doc_id(kind, key)
            if i in self.docs:
                self.commit([{'kind': kind, 'key': key, 'gone': True}])
            elif i in self.wanted:
                self.missing.add(i)
                for c in list(self.conns):
                    self._serve(c, i)

    def forget(self, kind, key):
        """Drops what the library holds of a doc nobody wants, without a `gone`: the host derives it
        again when it is next wanted. A host that stops keeping a doc current when it is unwanted forgets
        it, since the library answers the next `sub` from what it holds
        raises ValueError for a wanted doc."""
        with self._entry:
            i = doc_id(kind, key)
            if i in self.wanted:
                raise ValueError(f'{kind} {key} is wanted')
            self.paced.pop(i, None)
            d = self.docs.pop(i, None)
            if d:
                self.forgot_g = max(self.forgot_g, d['ver_g'])

    def stop(self):
        """Hands over: says `offline` on every connection and returns. Each connection ends once the ids
        open on it are answered, the hub's and the source's own (source rules 18 and 26); when `conns` is
        empty the successor may start. After it the library sends no request of the source's own."""
        with self._entry:
            self.stopped = True
            conns = [c for c in self.conns if not c.offline]
            for c in conns:  # every `offline` is queued before any connection ends: ending one may answer on another
                c.offline = True
                c._send({'type': 'offline'})
            for c in conns:
                self._maybe_close(c)

    def read(self, kind, key, on_change=None):
        """Holds another owner's doc. The first hold on a doc sends its `sub`, on the newest connection
        that speaks `proto` 2, when there is one. `on_change(read)` is called when the doc changed
        returns a `Read`."""
        with self._entry:
            i = doc_id(kind, key)
            hold = Read(self, i, on_change)
            holds = self.reading.get(i)
            if holds:
                holds.append(hold)
                # A sub the hub refused for now is asked again for a new hold: the caller cannot release the
                # holds of others to get that. A sub refused for good is asked again only after every hold
                # was released, and the library asks by no clock.
                c = self._reader()
                error = (self.read_docs.get(i) or {}).get('error')
                if c and i in c.read_refused and error and error['class'] == 'transient' and not self._read_elsewhere(i):
                    c.read_refused.discard(i)
                    self._ask_sub(c, i)
                return hold
            self.reading[i] = [hold]
            c = self._reader()
            if c:
                c.read_refused.discard(i)  # a new hold asks again
                self._ask_sub(c, i)
            return hold

    def act(self, kind, key, name, params=None, *, version=None, on_result=None, req=None):
        """Sends an action on another owner's doc, run there as the actor the hub's `hello` named. It is
        sent again under the same `req` when its connection closes (source rule 24), and waits here while
        no connection can carry it. `on_result({result?, error?, versions?})` gets its one answer; an
        action answered with an error was not run. `version` is the one the action was decided against,
        the one held of the doc when not given. `req` is given only to send again an action a predecessor
        left unanswered (`unanswered`)
        returns the action's `req`
        raises ValueError for params that are not a JSON object, or too large for a line of 16 MiB."""
        with self._entry:
            held = self.read_docs.get(doc_id(kind, key))
            if version is None and req is None and held and not held['gone']:
                version = held['version']
            msg = {'type': 'method', 'req': 'r' if req is None else req, 'name': name, 'kind': kind, 'key': key,
                   'params': _copy({} if params is None else params, 'params')[0], 'version': _copy(version, 'a version')[0]}
            try:
                replay.check_message('client', {**msg, 'id': 1}, 'reads')
            except Violation as e:
                raise ValueError(str(e)) from None
            if req is None:
                msg['req'] = f'{self.start}.{self.next_req}'
            _check_line({**msg, 'id': MAX_ID}, 'an action')
            if req is None:
                self.next_req += 1
            entry = {'msg': msg, 'on_result': on_result, 'n': self.next_act}
            self.next_act += 1
            c = self._reader()
            if c and not self.resend:
                self._ask(c, entry)
            else:
                # No connection carries it now, or older actions wait to be sent again: a close is being
                # handled, and this action goes out behind them, in the order asked.
                self.resend.append(entry)
            return msg['req']

    def unanswered(self):
        """returns the source's own actions that have no answer yet, oldest first, each
        `{req, kind, key, name, params, version}`. After `stop` nothing sends them: a host hands them to
        the successor, which sends each again with `act(..., req=req)` (source rule 25)."""
        with self._entry:
            entries = [o for o in self.asked.values() if o['msg']['type'] == 'method'] + self.resend
            return [copy.deepcopy({k: e['msg'][k] for k in ('req', 'kind', 'key', 'name', 'params', 'version')})
                    for e in sorted(entries, key=lambda e: e['n'])]

    def deadline(self):
        """returns the next moment, on `clock`, at which `tick` has something to do, or None."""
        with self._entry:
            times = list(self.linger.values()) + [c.ended_at + SILENCE_S for c in self.draining if c._outbox]
            for c in self.conns:
                times += [c.sent_at + ALIVE_S, c.heard_at + SILENCE_S]
                times += [o['said'] + WORKING_S for o in c.open.values()]
            times += [h['due'] for h in self.paced.values()]
            return min(times) if times else None

    def tick(self):
        """Does what the clock asks: `alive` on a connection it sent nothing on for 20 s, a connection
        silent for 60 s ended, `working` for each request open 20 s, the wanted window's end, and each
        change `commit(..., pace=)` held until now."""
        with self._entry:
            now = self.clock()
            for c in list(self.conns):
                # Each test is the sum `deadline` gives, so a host that ticks at the deadline finds it due.
                if now >= c.heard_at + SILENCE_S:
                    self._drop(c, True)
                    continue
                for i, o in c.open.items():
                    if now >= o['said'] + WORKING_S:
                        o['said'] = now
                        c._send({'type': 'working', 'id': i})
                if now >= c.sent_at + ALIVE_S:
                    c._send({'type': 'alive'})
            for c in list(self.draining):
                # A hub that does not read what a connection ended with is given up on as a silent one is.
                if c._outbox and now >= c.ended_at + SILENCE_S:
                    self._drop(c, True)
                if not c._outbox:
                    self.draining.remove(c)
            for i, until in list(self.linger.items()):
                if now >= until and self.linger.get(i) == until:  # a hook this tick called may have opened a new window
                    del self.linger[i]
                    self._edge(i)
            while True:  # a hook run while one tx publishes may commit or forget a held doc, so each reads anew
                plans, total, sent = [], 0, 0
                doc_limit = self._tx_doc_limit()
                for i, h in sorted(self.paced.items(), key=lambda item: item[1]['due']):
                    if now < h['due']:
                        break
                    body, whole = self._weigh(h['plan'], h['length'])
                    if plans and not _fits(total + body, sent + whole, doc_limit):
                        break
                    plans.append(h['plan'])
                    total, sent = total + body, sent + whole
                if not plans:
                    break
                self._transact(plans)

    def _hook(self, hook, *args):
        """Calls a hook of the host's. What it raises waits for the end of the call into the library."""
        if hook is None:
            return
        try:
            hook(*args)
        except Exception as e:
            self._failed.append(e)

    # Wanted docs.

    def _is_wanted(self, i):
        """A request stands, a sub is still to be served, or a closed connection's request keeps it for a while."""
        return i in self.linger or any(i in c.standing or any(r['type'] == 'sub' for r in c.queue.get(i, ())) for c in self.conns)

    def _edge(self, i):
        """Tells the host when a doc starts or stops being wanted."""
        now = self._is_wanted(i)
        if now and i not in self.wanted:
            self.wanted.add(i)
            self._hook(self.on_wanted, *i)
        elif not now and i in self.wanted:
            self.wanted.discard(i)
            self.missing.discard(i)
            self._hook(self.on_unwanted, *i)

    # The docs the source owns.

    def _viewers(self, i):
        names = sorted(self.viewing.get(i, {}))
        while len(json.dumps(names)) > VIEWERS_LIMIT:
            names = names[:len(names) // 2]  # more viewers than a line has room for: the first of them
        return names or None

    def _whole(self, i, **marks):
        """A doc as it is sent whole: its data and all four fields (source rule 10). A doc without data
        goes with `not_live` and the fields that are set, and no body (wire rule 5)."""
        d = self.docs[i]
        fields = {'flux': dict(self.fluxes.get(i, {})) or None, 'viewers': self._viewers(i), 'lock': d['lock'],
                  'not_live': d['not_live']}
        if 'data' in d:
            c = {'kind': d['kind'], 'key': d['key'], 'data': d['data'], **fields}
        else:
            c = {'kind': d['kind'], 'key': d['key'], **{f: v for f, v in fields.items() if v is not None}}
        if d['members'] is not None:
            c['members'] = d['members']
        if d['deriving']:
            c['deriving'] = True
        return {**c, **marks}

    def _apply(self, c, i, data, size, by):
        """Applies one change of the transaction at `self.ver_g`
        returns `(doc id, the change as it is sent)`."""
        if c.get('gone'):
            self.docs.pop(i)
            self.fluxes.pop(i, None)  # a removed doc keeps no flux (source.md, rule 12)
            if i in self.wanted:
                self.missing.add(i)
            return i, {'kind': c['kind'], 'key': c['key'], 'gone': True, **({'by': by} if by else {})}
        d = self.docs.get(i)
        if d is None:
            d = self.docs[i] = {'kind': c['kind'], 'key': c['key'], 'ver_g': 0, 'deriving': False, 'size': 0,
                                **{f: None for f in DOC_FIELDS}}
            self.missing.discard(i)
        out = {'kind': c['kind'], 'key': c['key']}
        if 'patch' in c:
            out.update(patch=c['patch'], base=d['ver_g'])
        if data is not _KEEP:
            d['data'] = data
        for f in DOC_FIELDS:
            if f in c:
                d[f] = out[f] = c[f]
        d['deriving'] = c.get('deriving') is True
        d['ver_g'] = d['data_g'] = self.ver_g
        d['size'] = size
        d['at'] = self.clock()
        if 'data' in c:
            out = self._whole(i)
        elif d['deriving']:
            out['deriving'] = True
        if by:
            out['by'] = by
        return i, out

    def _own(self, items):
        """Commits changes the library makes itself, presence and flux: `(doc id, field, value)`."""
        self.ver_g += 1
        out = []
        for i, field, value in items:
            d = self.docs[i]
            # Presence and flux move the doc's ver_g and leave `data_g`, so no action's version goes stale.
            d['ver_g'] = self.ver_g
            # A doc is deriving while its last change said so (wire.md, A change), so this one repeats it.
            out.append((i, {'kind': d['kind'], 'key': d['key'], field: value, **({'deriving': True} if d['deriving'] else {})}))
        self._publish(out)

    def _tx_message(self, ver_g, changes):
        return {'type': 'tx', 'owner': self.owner, 'ver_base': self.ver_base, 'ver_g': ver_g, 'changes': changes}

    def _tx_doc_limit(self):
        # Half the 64 KiB reserve is for the envelope, the other half for marks across the changes.
        # Charge a larger envelope to the docs so each still has room for its flux and viewers.
        envelope = len(replay.to_line(self._tx_message(self.ver_g + 1, [])))
        return DOC_LIMIT - max(0, envelope - 32768)

    def _tx(self, c, ver_g, changes):
        c._send(self._tx_message(ver_g, changes))

    def _publish(self, items):
        """Sends the transaction at `self.ver_g` to each connection, with what that connection is owed."""
        ver_g = self.ver_g
        for c in list(self.conns):
            changes = []
            for i, change in items:
                if i in c.subs:
                    changes.append(change)
                    if change.get('gone'):
                        c.subs.discard(i)
                elif i in self.docs and i in c.standing and i not in c.queue:
                    # Rule 8: a doc whose request stands after not_found or gone comes whole and pushed when it is made.
                    marks = {'pushed': True, **({'by': change['by']} if 'by' in change else {})}
                    changes.append(self._whole(i, **marks))
                    c.subs.add(i)
            if changes:
                self._tx(c, ver_g, changes)
        for c in list(self.conns):
            for i, change in items:
                self._serve(c, i, change.get('by'))

    def _none_version(self):
        """The version a `not_found` or a `gone` for a doc the source does not hold is given at: its
        current `ver_g`, 1 or more and above every version the doc was sent at (source rule 9)."""
        if self.ver_g < 1 or self.ver_g == self.forgot_g:
            self.ver_g += 1
        return {'ver_base': self.ver_base, 'ver_g': self.ver_g}

    def _reply(self, c, msg):
        c.open.pop(msg['id'], None)
        c._send(msg)
        self._maybe_close(c)

    def _refuse_sub(self, c, i, msg_id):
        """Wire rule 13: a sub that arrived after offline is not run. Source rule 6: its request, which a
        resume took over from the sub before it, stands no longer. The subscription ends with the request,
        so the connection gets no more changes of a doc the host is told is unwanted."""
        c.standing.pop(i, None)
        c.subs.discard(i)
        self._reply(c, {'type': 'nosub', 'id': msg_id, 'error': OFFLINE})

    def _serve(self, c, i, by=None):
        """Serves the hub's subs and unsubs of one doc in the order they were sent (wire rule 17), as far
        as the source can: a sub of a doc it has neither derived nor called absent stays open, and what
        was sent behind it waits. `by` is the actor of the action whose transaction is being published:
        a doc that answers a waiting sub in that transaction names it (source rule 4)."""
        q = c.queue.get(i)
        while q and not c.ended:
            r = q[0]
            if r['type'] == 'sub' and i not in self.docs and i not in self.missing:
                break
            q.pop(0)
            if not q:
                del c.queue[i]
            if r['type'] == 'unsub':
                c.subs.discard(i)
                self._reply(c, {'type': 'ready', 'id': r['id']})
            elif r['type'] == 'refused':
                self._refuse_sub(c, i, r['id'])
            elif i in self.docs:
                d = self.docs[i]
                at = {'ver_base': self.ver_base, 'ver_g': d['ver_g']}
                c.subs.add(i)
                # Rule 7: unchanged only for exactly the version held, and never for a doc being read again.
                if 'data' in d and replay.same_version(r['version'], at) and not d['deriving']:
                    self._reply(c, {'type': 'ready', 'id': r['id'], 'version': at, 'unchanged': True})
                else:
                    self._tx(c, d['ver_g'], [self._whole(i, **({'by': by} if by else {}))])
                    # Wire rule 5: the ready of a doc the source cannot read names no version.
                    self._reply(c, {'type': 'ready', 'id': r['id'], **({'version': at} if 'data' in d else {})})
            else:
                at = self._none_version()
                if r['version'] is None:
                    error = {'class': 'not_found', 'why': f'no {i[0]} {i[1]}'}
                    self._reply(c, {'type': 'nosub', 'id': r['id'], 'error': error, 'version': at})
                else:
                    # Source rule 9: a resume is never answered not_found.
                    self._tx(c, at['ver_g'], [{'kind': i[0], 'key': i[1], 'gone': True}])
                    self._reply(c, {'type': 'ready', 'id': r['id']})
        self._edge(i)

    # What a hub sends.

    def _receive(self, c, line):
        with self._entry:
            if c.ended:
                return
            try:
                if isinstance(line, (bytes, bytearray)):
                    if len(line) > MAX_LINE:
                        replay.fail('shape', 'a line is at most 16 MiB')
                    try:
                        line = bytes(line).decode('utf-8')
                    except UnicodeDecodeError:
                        replay.fail('shape', 'a line is UTF-8')
                elif isinstance(line, str) and len(line) > MAX_LINE // 4 and len(line.encode('utf-8')) > MAX_LINE:
                    replay.fail('shape', 'a line is at most 16 MiB')
                msg = replay.from_line(line)
                replay.check_message('client', msg, 'source')
                c.heard_at = self.clock()
                try:
                    self._take(c, msg)
                except RecursionError:
                    replay.fail('shape', 'a message is nested deeper than this source reads')
            except Violation as e:
                c.violation = e
                self._drop(c, True)
                self._hook(self.on_violation, c, e)

    def _take(self, c, msg):
        t = msg['type']
        if (t == 'hello') == c.hello:
            replay.fail('hello_not_first', 'a second hello on one connection' if c.hello else f'{t} sent before hello')
        if t == 'hello':
            return self._hello(c, msg)
        if t == 'alive':
            return None
        if t in replay.ANSWERS:
            return self._answered(c, msg)
        if 'id' in msg:
            if msg['id'] in c.seen:
                replay.fail('duplicate_id', f"id {msg['id']} was used before")
            c.seen.add(msg['id'])
        if c.offline and t not in ('unsub', 'leaving'):
            # Wire rule 13: a request that arrives after offline is not run. An unsub still runs, and so does a
            # leaving: it takes back a count this connection carries, as the unsub takes back a subscription.
            if t == 'sub':
                i = doc_id(msg['kind'], msg['key'])
                if i in c.queue:
                    # Wire rule 17: behind the requests of its doc that are still open, so it is refused in its turn.
                    c.open[msg['id']] = {'type': 'sub', 'said': self.clock()}
                    c.queue[i].append({'type': 'refused', 'id': msg['id']})
                else:
                    self._refuse_sub(c, i, msg['id'])
                    self._edge(i)
            elif 'id' in msg:
                if t == 'method':
                    c._send({'type': 'ack', 'id': msg['id']})
                c._send({'type': 'result', 'id': msg['id'], 'error': OFFLINE})
            return None
        if t in ('sub', 'unsub'):
            return self._sub(c, msg)
        if t == 'method':
            return self._method(c, msg)
        if t in ('flux', 'unflux'):
            return self._flux(c, msg)
        return self._presence(c, msg)

    def _hello(self, c, msg):
        c.hello = True
        c.build = msg['build']
        c.spoken = min(self.proto, msg['proto'])
        # Source rule 21: from proto 2 the hello names the actor the hub serves the source as, and never below it.
        if 'actor' in msg and c.spoken < 2:
            replay.fail('above_proto', f'hello names an actor on a connection that speaks {c.spoken}')
        if 'actor' not in msg and c.spoken >= 2:
            replay.fail('shape', f'hello lacks the actor it serves the source as, on a connection that speaks {c.spoken}')
        if c.spoken >= 2:
            self.reads_actor = msg['actor']
            if not c.offline:
                self._resume(c)

    def _sub(self, c, msg):
        i = doc_id(msg['kind'], msg['key'])
        c.open[msg['id']] = {'type': msg['type'], 'said': self.clock()}
        if msg['type'] == 'sub':
            if i in c.standing and 'version' not in msg:
                replay.fail('double_sub', f"sub of {msg['kind']} {msg['key']}, whose request stands on this connection")
            c.standing[i] = msg['id']
            self.linger.pop(i, None)  # source rule 17: a request on a later connection takes the doc over
        else:
            c.standing.pop(i, None)
        c.queue.setdefault(i, []).append({'type': msg['type'], 'id': msg['id'], 'version': msg.get('version')})
        self._edge(i)  # the host may commit the doc or call it absent right here
        self._serve(c, i)

    def _method(self, c, msg):
        c.open[msg['id']] = {'type': 'method', 'said': self.clock()}
        c._send({'type': 'ack', 'id': msg['id']})
        key = None if msg['params'].get('dry_run') is True else (msg['actor'], msg['req'])
        if key is not None:
            try:
                kept = self.record.get(key)
            except Exception as e:  # the host's record cannot say whether the action ran: it is not run, and may be sent again
                self._failed.append(e)
                error = {'class': 'transient', 'why': 'the request record cannot be read'}
                return self._reply(c, {'type': 'result', 'id': msg['id'], 'error': error})
            if kept is not None:
                return self._reply(c, {'type': 'result', 'id': msg['id'], **kept})
            a = self.running.get(key)
            if a:
                a.waiters.append((c, msg['id']))  # wire rule 16: one still running is answered when that run ends
                return None
        d = self.docs.get(doc_id(msg['kind'], msg['key']))
        if d and 'data' not in d:  # as gad/hub.mjs: nothing is decided on a doc the source cannot read
            error = {'class': 'transient', 'why': d['not_live']['why']}
            return self._reply(c, {'type': 'result', 'id': msg['id'], 'error': error})
        if self._stale(msg):
            return self._reply(c, {'type': 'result', 'id': msg['id'], 'error': {'class': 'denied', 'why': 'stale version'}})
        a = Action(self, key, msg)
        a.waiters.append((c, msg['id']))
        if key is not None:
            self.running[key] = a
        if self.on_method is None:
            return a.refuse('not_found', f"no action {msg['name']}")
        try:
            self.on_method(a)
        except Exception as e:
            self._fail_action(a, e)
        return None

    def _stale(self, msg):
        """Whether a method names a version that its doc no longer has (wire rule 11). The library
        refuses such a method itself, so the host's `on_method` never runs an action the user decided
        on older data. `_method` asks this after it looked in the request record: an action that already
        ran is answered from the record, whatever version it is sent again with. A version from an
        earlier start of this source is stale for any doc. A `ver_g` is compared only for a doc the
        library holds; for a doc it does not hold, the host decides.
        returns False for a method that names no version."""
        version = msg['version']
        if version is None:
            return False
        if version['ver_base'] != self.ver_base:
            return True
        d = self.docs.get(doc_id(msg['kind'], msg['key']))
        return d is not None and version['ver_g'] < d['data_g']

    def _fail_action(self, a, e):
        """The host's code raised while it ran an action. The hub is owed one answer, and a true one: an
        action that changed nothing is refused; one that committed is answered with what it changed
        (wire rule 11 lets no error say otherwise), unless its record cannot be written, when it stays the
        host's to answer."""
        if not a.answered and not a.committed:
            if isinstance(e, Refusal):
                return a.refuse(e.cls, e.why)
            return a.refuse('internal', repr(e))
        self._failed.append(e)
        if not a.answered:
            try:
                a.done()
            except Exception:
                pass  # the record again: the action stays open, and a method sent again waits for its answer
        return None

    def _answer_action(self, a, *, result=None, refusal=None, changes=None, save=None):
        with self._entry:
            keep = refusal is None
            plans = []
            if save is None:
                if changes is not None:
                    raise ValueError('changes are answered with the save that stores them')
            elif self.own_record:
                raise ValueError('save stores into the record the source was given, and it was given none')
            elif a.dry_run or a.committed or a.answered:
                raise RuntimeError(f'action {a.req} is a dry run, has committed or was answered: there is nothing to save')
            else:
                plans, _ = self._checked(changes or (), a.actor)
            if keep:
                committed = a.committed
                if plans:  # the version `_transact` gives them below
                    committed = {'owner': self.owner, 'ver_base': self.ver_base, 'ver_g': self.ver_g + 1}
                answer = {'versions': [dict(committed)] if committed else []}
                if result is not None:
                    answer['result'] = _copy(result, 'a result')[0]
                _check_line({'type': 'result', 'id': MAX_ID, **answer}, 'a result')
            else:
                if a.committed:
                    raise RuntimeError(f'action {a.req} committed and cannot be refused')
                cls, why = refusal
                answer = {'error': {'class': Refusal(cls, why).cls, 'why': why}}
            if a.answered:
                raise RuntimeError(f'action {a.req} was answered before')
            if save is not None:
                save(a.record_key, copy.deepcopy(answer))  # first: when it raises, nothing has changed
                a.committed = self._transact(plans, a.actor)
            elif keep and a.record_key is not None:
                # Before anything else: a record that cannot be written leaves the action unanswered, for the
                # host to answer again, and never answered without its record (wire rule 16).
                self.record[a.record_key] = answer
            a.answered = True
            if a.record_key is not None:
                self.running.pop(a.record_key, None)
            for c, i in a.waiters:
                if not c.ended and i in c.open:
                    self._reply(c, {'type': 'result', 'id': i, **answer})

    def _flux(self, c, msg):
        i = doc_id(msg['kind'], msg['key'])
        held = self.fluxes.get(i, {})
        if msg['type'] == 'unflux':
            after = {f: v for f, v in held.items() if f != msg['field']}
        elif i not in self.docs:
            error = {'class': 'not_found', 'why': f"no {msg['kind']} {msg['key']}"}
            return c._send({'type': 'result', 'id': msg['id'], 'error': error})
        else:
            after = {**held, msg['field']: {'by': msg['actor'], 'value': msg['value']}}
            if len(json.dumps(after)) > FLUX_LIMIT:
                error = {'class': 'denied', 'why': 'the flux of a doc is at most 64 KiB'}
                return c._send({'type': 'result', 'id': msg['id'], 'error': error})
        if after != held:
            if after:
                self.fluxes[i] = after
            else:
                self.fluxes.pop(i, None)
            if i in self.docs:
                self._own([(i, 'flux', dict(after) or None)])
        return c._send({'type': 'result', 'id': msg['id']})

    def _presence(self, c, msg):
        """Source rule 11: a viewed counts for its connection, per actor and doc, until its leaving."""
        i = doc_id(msg['kind'], msg['key'])
        at = (i, msg['actor'])
        mine = c.viewing.get(at, 0)
        if msg['type'] == 'leaving' and not mine:
            return
        step = 1 if msg['type'] == 'viewed' else -1
        c.viewing[at] = mine + step
        if not c.viewing[at]:
            del c.viewing[at]
        # The hub sends a viewed once (source rule 12), so it counts also for a doc not derived yet, or gone: the
        # doc carries its viewers when it is made.
        if self._count(i, msg['actor'], step) and i in self.docs:
            self._own([(i, 'viewers', self._viewers(i))])

    def _count(self, i, actor, step):
        """returns whether the actor started or stopped viewing the doc."""
        counts = self.viewing.setdefault(i, {})
        before = counts.get(actor, 0)
        counts[actor] = before + step
        if counts[actor] <= 0:
            del counts[actor]
        if not counts:
            del self.viewing[i]
        return (before > 0) != (before + step > 0)

    # Closing.

    def _maybe_close(self, c):
        if c.offline and not c.ended and not c.open and not c.mine:
            self._drop(c, False)

    def _drop(self, c, abort):
        """Ends a connection. With `abort` what the host has not taken is dropped; without, it is left for it."""
        if abort:
            c._aborted = True
            c._outbox.clear()
        elif not c.ended:
            c.ended_at = self.clock()
            self.draining.append(c)
        self._dirty.add(c)
        self._closed(c)

    def _closed(self, c):
        if c.ended:
            return
        c.ended = True
        self.conns.remove(c)
        # Source rule 17: the docs whose requests stood here stay wanted for 60 s.
        until = self.clock() + WANTED_S
        asked = list(dict.fromkeys([*c.standing, *c.queue]))
        for i in c.standing:
            self.linger[i] = until
        c.standing.clear()
        c.queue.clear()
        c.subs.clear()
        c.open.clear()
        # Source rule 24: its own requests went with the connection. An action is sent again under its req.
        # They are set aside before any hook runs, so an action a hook asks for waits behind them (`act`).
        for i, o in list(self.asked.items()):
            if o['conn'] is c:
                del self.asked[i]
                if o['msg']['type'] == 'method':
                    self.resend.append({'msg': o['msg'], 'on_result': o['on_result'], 'n': o['n']})
        self.resend.sort(key=lambda e: e['n'])  # sent again in the order they were asked
        c.mine.clear()
        # Wire rule 14: a close hook can connect the next hub. Its unanswered resume cannot
        # confirm a doc that was subscribed only here.
        subscribed = [i for i in self.reading if i in c.read_subs and not self._fed_elsewhere(i)]
        self._unconfirm(subscribed)
        for i in asked:
            self._edge(i)
        # Source rule 11: the counts the connection carried are withdrawn, in one transaction, at once.
        left = [i for (i, actor), n in c.viewing.items() if self._count(i, actor, -n)]
        c.viewing.clear()
        left = [i for i in dict.fromkeys(left) if i in self.docs]
        if left:
            self._own([(i, 'viewers', self._viewers(i)) for i in left])
        asked = [i for i in self.reading if i in c.read_standing and i not in c.read_subs]
        c.read_subs.clear()
        c.read_standing.clear()
        c.read_released.clear()
        # Source rule 24 says the next connection. One that already said hello is it: no hello will come there.
        other = None if self.stopped else self._reader()
        if other:
            self._resume(other)
        # A doc whose sub was still open here keeps what it holds while that sub is sent again. When it is
        # not, nothing feeds what the source holds of it.
        self._unconfirm([i for i in asked if not self._read_elsewhere(i)])

    def _unconfirm(self, ids):
        changed = []
        for i in ids:
            d = self.read_docs.get(i)
            if d and d['version'] and not d['gone'] and not d['cached']:
                d['cached'] = True
                d['deriving'] = False
                changed.append(i)
        for i in changed:
            self._changed(i)

    # What the source reads.

    def _reader(self):
        """The connection its own requests go out on: the newest that speaks proto 2 and has not said offline."""
        for c in reversed(self.conns):
            if c.hello and c.spoken >= 2 and not c.offline:
                return c
        return None

    def _read_elsewhere(self, i):
        """Whether a sub of the doc stands on a connection. One whose unsub is on its way does not count."""
        return any(i in c.read_standing for c in self.conns)

    def _fed_elsewhere(self, i):
        """Whether a connection still subscribes the doc for the current holds. Its request need not stand: a
        resume refused for now ends the request and leaves the subscription. A request with no subscription yet
        feeds nothing, and a subscription the source released feeds nobody (`_read_tx`). Nor does one count
        while a tx of the doc is known lost and no resume is open there to bring it on."""
        return any(i in c.read_subs and not c.read_released.get(i) and (i not in self.behind or self._open_sub(c, i))
                   for c in self.conns)

    def _open_sub(self, c, i):
        """Whether a sub of the doc that the current holds asked for is open on `c`."""
        return any(p['doc'] == i and p['conn'] is c and p['msg']['type'] == 'sub' and not p['stale'] for p in self.asked.values())

    def _ask(self, c, entry, doc=None):
        """Sends one request of its own under its next id (source rule 20)."""
        i = self.next_id
        self.next_id += 1
        self.asked[i] = {'msg': entry['msg'], 'conn': c, 'doc': doc, 'acked': False, 'seen': False, 'unread': False, 'stale': False,
                         'on_result': entry.get('on_result'), 'n': entry.get('n', 0)}
        c.mine.add(i)
        c._send({**entry['msg'], 'id': i})

    def _ask_sub(self, c, i):
        """Subscribes a doc it reads on `c`: a resume when it holds a version of it, and a doc that is gone
        is not resumed (wire rule 14)."""
        d = self.read_docs.get(i)
        msg = {'type': 'sub', 'kind': i[0], 'key': i[1]}
        if d and d['version'] and not d['gone']:
            msg['version'] = d['version']
        elif i in c.read_standing:
            return  # the request stands here: a second sub without a version is double_sub
        c.read_standing.add(i)
        self._ask(c, {'msg': msg}, i)

    def _resume(self, c):
        """Source rule 24: on the connection that carries its requests now, it resumes what it reads and
        no connection subscribes, in the order first read, then sends again what a close left open."""
        for i in list(self.reading):
            if not self._read_elsewhere(i) and i not in c.read_refused:
                self._ask_sub(c, i)
        again, self.resend = self.resend, []
        for entry in again:
            self._ask(c, entry)

    def _release(self, hold):
        with self._entry:
            if not hold.held:
                return
            hold.held = False
            i = hold.id
            holds = self.reading[i]
            holds.remove(hold)
            if holds:
                return
            del self.reading[i]
            self.read_docs.pop(i, None)
            self.behind.discard(i)
            for c in self.conns:
                c.read_refused.discard(i)  # a refusal is for the hold that asked
            for p in self.asked.values():
                if p['doc'] == i and p['msg']['type'] == 'sub':
                    p['stale'] = True  # its answer is for a hold that is gone, whoever reads the doc by then
            for c in self.conns:
                if i in c.read_standing:
                    c.read_standing.discard(i)
                    # The hub may feed the subscription until it has read the unsub, or, on a connection the
                    # source said offline on, where it sends no request of its own (source rule 26), to its end.
                    c.read_released[i] = c.read_released.get(i, 0) + 1
                    if not c.offline:
                        self._ask(c, {'msg': {'type': 'unsub', 'kind': i[0], 'key': i[1]}}, i)

    def _changed(self, i):
        for hold in list(self.reading.get(i, ())):
            self._hook(hold.on_change, hold)

    def _answered(self, c, msg):
        """A tx, an ack, a working or an answer from the hub, for the source's own requests."""
        t = msg['type']
        if t == 'tx':
            return self._read_tx(c, msg)
        o = self.asked.get(msg['id'])
        if t == 'ack':
            if o is None or o['msg']['type'] != 'method':
                replay.fail('ack_not_method', f"ack for id {msg['id']}, which is not an open method")
            if o['conn'] is not c:
                replay.fail('wrong_connection', f"id {msg['id']} is acked on another connection than it was sent on")
            if o['acked']:
                replay.fail('double_ack', f"id {msg['id']} was acked before")
            o['acked'] = True
            return None
        if t == 'working':
            if o is None:
                replay.fail('working_not_open', f"working for id {msg['id']}, which is not open")
            if o['conn'] is not c:
                replay.fail('wrong_connection', f"working for id {msg['id']} came on another connection than its request")
            if o['msg']['type'] == 'method' and not o['acked']:
                replay.fail('working_before_ack', f"working for id {msg['id']} came before its ack")
            return None
        if o is None:
            replay.fail('double_answer' if msg['id'] < self.next_id else 'unknown_id', f"{t} for id {msg['id']}, which is not open")
        if o['conn'] is not c:
            replay.fail('wrong_connection', f"id {msg['id']} is answered on another connection than it was sent on")
        kind = o['msg']['type']
        i = o['doc']
        # A sub whose hold was released is answered for nobody: its answer is checked and changes no doc.
        current = kind == 'sub' and not o['stale'] and i in self.reading
        if t not in ANSWERED_BY[kind]:
            replay.fail('wrong_answer', f'{kind} is not answered by {t}')
        if kind == 'method' and not o['acked']:
            replay.fail('result_before_ack', f"result for id {msg['id']} came before its ack")
        if kind == 'unsub' and 'version' in msg:
            replay.fail('ready_version', f'ready for the unsub of {i[0]} {i[1]} carries a version')
        if kind == 'sub' and t == 'ready':
            if msg.get('unchanged'):
                # Rule 7: only for exactly the version it sent and, while that hold reads the doc, still holds.
                sent = o['msg'].get('version')
                held = self.read_docs.get(i)
                if not replay.same_version(msg.get('version'), sent) or (current and not replay.same_version(
                        held and held['version'], sent)):
                    replay.fail('unchanged_mismatch', f'unchanged answers a resume of exactly the version held, for {i[0]} {i[1]}')
            elif not o['seen'] and not o['unread']:
                replay.fail('ready_before_data', f'ready for {i[0]} {i[1]} came before any tx on its connection carrying it')
        if kind == 'method' and 'versions' not in msg and 'error' not in msg:
            replay.fail('shape', 'a method result lists versions, empty when nothing changed')  # wire rule 10
        del self.asked[msg['id']]
        c.mine.discard(msg['id'])
        if kind == 'method':
            # An action answered with an error was not run (wire rule 11): whether to ask again is the host's.
            self._hook(o['on_result'], {k: msg[k] for k in ('result', 'error', 'versions') if k in msg})
        elif kind == 'unsub':
            left = c.read_released.get(i, 0) - 1
            if left > 0:
                c.read_released[i] = left
            else:
                c.read_released.pop(i, None)
            # The subscription ended here, as a tab's does. A sub sent behind the unsub subscribes the
            # connection again at its own ready, and until then is a request open on it (wire rule 14).
            c.read_subs.discard(i)
        elif current:
            d = self.read_docs.setdefault(i, _read_doc())
            if t == 'nosub':
                if msg['error']['class'] == 'not_found':
                    # The doc does not exist: what an earlier subscription of this connection left of it is
                    # dropped, and nothing feeds it here until it is made and pushed (rule 8).
                    d = self.read_docs[i] = _read_doc()
                    c.read_subs.discard(i)
                    self.behind.discard(i)
                d['error'] = msg['error']
                if msg['error']['class'] != 'not_found':
                    c.read_refused.add(i)
                    if not self._open_sub(c, i):
                        c.read_standing.discard(i)  # rule 8: only not_found keeps the request
            else:
                if not d['gone'] and i in c.read_standing:
                    c.read_subs.add(i)
                if d['owner'] and d['version']:
                    # Rule 4 on this connection starts from what its answers confirm, an unchanged one too.
                    c.read_owners.setdefault(d['owner'], d['version']['ver_base'])
                if 'version' in msg:
                    d['cached'] = False  # a ready with no version confirms no data
                d['error'] = None
                if msg.get('unchanged'):
                    self.behind.discard(i)
                elif i in self.behind and not c.offline and not self._open_sub(c, i):
                    self._ask_sub(c, i)  # a tx was found lost while this sub was open: the resume it then could not send
            self._changed(i)
        elif t == 'ready' and ('version' in msg or o['unread']):
            # The hold is gone, but the connection subscribes until the unsub's ready.
            # A resume answered with gone leaves no subscription.
            c.read_subs.add(i)
        self._maybe_close(c)
        return None

    def _read_tx(self, c, tx):
        """Applies another owner's transaction to what the source reads, as a tab applies one (wire rules 2
        to 4), under that owner's version (source rule 22)."""
        owner, vb, g = tx['owner'], tx['ver_base'], tx['ver_g']
        if owner == self.owner:
            replay.fail('shape', f'a tx of {owner} sent to its own source')
        changed = []
        # Rule 4, per connection: two connections may still carry an owner's old and new start side by side.
        before = c.read_owners.get(owner)
        c.read_owners[owner] = vb
        if before is not None and before != vb:
            # The owner started again. What this connection fed of it is unconfirmed until it is sent again,
            # a doc fed before its sub was answered too.
            for i in c.read_subs | c.read_standing:
                d = self.read_docs.get(i)
                if c.read_released.get(i) and i not in c.read_standing:
                    continue  # a subscription the source gave up here: the doc, if read again, is fed elsewhere
                if (d and d['version'] and not d['gone'] and d['owner'] == owner
                        and d['version']['ver_base'] != vb and not d['cached']):
                    d['cached'] = True
                    changed.append(i)
        for ch in tx['changes']:
            i = doc_id(ch['kind'], ch['key'])
            released = c.read_released.get(i)
            # Rule 8: only a doc this connection subscribes, has a sub of, or may still be fed after its unsub.
            if i not in c.read_subs and i not in c.read_standing and not released:
                replay.fail('unsubscribed_change', f"tx changes {ch['kind']} {ch['key']}, which this source has not subscribed here")
            whole = 'data' in ch or ch.get('gone') is True
            # A change that only says `not_live` is its source saying it cannot read the doc (wire rule 5).
            unread = not whole and 'patch' not in ch and bool(ch.get('not_live'))
            if whole or unread:
                for p in self.asked.values():
                    if p['doc'] == i and p['conn'] is c and p['msg']['type'] == 'sub':
                        p['seen' if whole else 'unread'] = True
            # A push subscribes the connection, also while the unsub of a released hold is on its way: until that
            # unsub's ready the doc is subscribed here, though the change itself is for nobody.
            if ch.get('pushed') and not ch.get('gone'):
                c.read_subs.add(i)
            # With no hold and no request of it here, the hub pushes nothing after this gone.
            if ch.get('gone') and i not in self.reading and not released:
                c.read_subs.discard(i)
            # Applied only for a subscription the current holds have on this connection: what a released one
            # still feeds is for nobody, also when the doc is read again elsewhere.
            if i not in self.reading or not (i in c.read_standing or (i in c.read_subs and not released)):
                continue
            d = self.read_docs.get(i)
            ver = d and d['version']
            if ver and ver['ver_base'] == vb and g <= ver['ver_g']:
                # Rule 2: older or equal. A doc sent whole at exactly the version held still confirms it and says
                # whether its source is reading it again; the gone it went by ends the subscription once more.
                if 'data' in ch and g == ver['ver_g']:
                    deriving = ch.get('deriving') is True
                    if (ch.get('pushed') and d['cached']) or deriving != d['deriving']:
                        changed.append(i)
                    if ch.get('pushed'):
                        d['cached'] = False
                    d['deriving'] = deriving
                    self.behind.discard(i)
                if ch.get('gone') and d['gone'] and g == ver['ver_g']:
                    c.read_subs.discard(i)
                # With no request standing here the hub cannot have pushed the doc again, so an older gone ends it too.
                if ch.get('gone') and i not in c.read_standing:
                    c.read_subs.discard(i)
                # Its source cannot read the doc and committed nothing: it says so at the version held.
                if unread and g == ver['ver_g']:
                    d['not_live'] = ch['not_live']
                    changed.append(i)
                continue
            if not whole:
                # A patch or a change of fields builds on what is held. With nothing held, or a tx known lost,
                # only the doc whole brings it on.
                if unread and (not ver or i in self.behind or ver['ver_base'] != vb):
                    # It applies to a doc not held current too, and names no version.
                    if d is None:
                        d = self.read_docs[i] = _read_doc()
                    d['not_live'] = ch['not_live']
                    d['owner'] = owner
                    changed.append(i)
                    continue
                if not ver or i in self.behind:
                    continue
                if 'patch' in ch:
                    if ver['ver_base'] != vb or ver['ver_g'] != ch['base']:
                        # Rule 3: a tx that touched the doc was lost. Resume it.
                        self.behind.add(i)
                        if not c.offline and not self._open_sub(c, i):
                            self._ask_sub(c, i)
                        continue
                elif ver['ver_base'] != vb:
                    continue  # fields under another start than the one held: the doc whole is on its way (rule 4)
            if d is None:
                d = self.read_docs[i] = _read_doc()
            if 'patch' in ch:
                d['data'] = replay.merge_patch(d['data'], ch['patch'])
            elif 'data' in ch:
                d['data'] = ch['data']
                d['gone'] = False
                d['error'] = None
                self.behind.discard(i)
            elif ch.get('gone'):
                d['gone'] = True
                c.read_subs.discard(i)
                self.behind.discard(i)
            d['deriving'] = ch.get('deriving') is True
            for f in ('flux', 'viewers', 'lock', 'not_live', 'members', 'by'):
                if f in ch:
                    d[f] = ch[f]
            d['owner'] = owner
            d['version'] = {'ver_base': vb, 'ver_g': g}
            # An ordinary update can advance the version before ready confirms the resume.
            if d['cached'] and (d['gone'] or ch.get('pushed') or not self._open_sub(c, i)):
                d['cached'] = False
            changed.append(i)
        for i in dict.fromkeys(changed):
            self._changed(i)
