"""The Python source library (protocol/source.py): every fixture of the source hop that has a `source`
section is driven through it from that section (protocol/source.md, Fixtures), and its hand-over of
lines, its clock, its wanted hooks, its request record and what it reads are tested directly."""
import bisect
import json
import socket
import sqlite3
import subprocess
import sys
import threading
import time
import unittest
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

# The path a consumer imports the copy by: the directory that holds protocol/ is on the path.
ROOT = Path(__file__).parent.parent
sys.path.insert(0, str(ROOT))
from protocol import replay, source  # noqa: E402

# A refused fixture no one source can be driven through: its violation is the hub's, toward a successor
# that cannot see the connection its predecessor left open (source rule 18).
NO_SOURCE = {'s28-violation-hello-before-close'}
# Refused at a client step, and not by a violation at the source: the source ended the connection it
# said offline on when nothing was open there, so the hub's late sub reaches nothing.
ENDED_BEFORE = {'s23-violation-send-on-offline'}
# What a fixture's close drops of what the source had sent: the result of the first method (source.md, Fixtures).
DROPPED_AT_CLOSE = {'s13-action-with-its-request-record': ['result'], 's14-action-resent-across-a-source-restart': ['result']}


def whole(v):
    """A JSON value with 1.0 as 1, as a parser with one number type reads it."""
    if isinstance(v, float) and v.is_integer():
        return int(v)
    if isinstance(v, dict):
        return {k: whole(x) for k, x in v.items()}
    if isinstance(v, list):
        return [whole(x) for x in v]
    return v


def canon(msg):
    """A message as text that compares whatever its key order, without the `why` of an error: no source
    fixture compares one among its steps (source.md, Fixtures)."""
    if 'error' in msg:
        msg = {**msg, 'error': {**msg['error'], 'why': ''}}
    return json.dumps(whole(msg), sort_keys=True)


def message_of(step):
    return replay.from_line(step['line']) if 'line' in step else step['msg']


class FixtureHost:
    """The host behind one fixture's source: its docs, the docs it has not derived, and the action `set`."""

    def __init__(self, spec):
        self.spec = spec
        self.slow = {source.doc_id(d['kind'], d['key']): d.get('data') for d in spec.get('slow', [])}
        self.record = {}
        self.reads = {}
        self.source = None
        self.start(spec['ver_base'], spec['ver_g'], spec.get('docs', []))

    def start(self, ver_base, ver_g, docs):
        self.reads = {}
        self.source = source.Source(self.spec['owner'], build=self.spec['build'], ver_base=ver_base, ver_g=ver_g,
                                    actor=self.spec['actor'], proto=self.spec['proto'], docs=docs, record=self.record, start='r1',
                                    on_wanted=self.wanted, on_method=self.method)

    def restart(self, op):
        """source.md, Fixtures: under a new ver_base at ver_g 1, with every doc it has derived and none slow."""
        docs = op.get('docs')
        if docs is None:
            docs = [{'kind': d['kind'], 'key': d['key'], 'data': d['data']} for d in self.source.docs.values()]
        self.slow = {}
        self.start(op['ver_base'], op.get('ver_g', 1), docs)

    def wanted(self, kind, key):
        i = source.doc_id(kind, key)
        if i not in self.source.docs and i not in self.slow:
            self.source.absent(kind, key)

    def method(self, action):
        if action.name != 'set':
            raise source.Refusal('not_found', f'no action {action.name}')
        action.commit([{'kind': action.kind, 'key': action.key, 'patch': action.params}])
        action.done()


def drive(fixture, last=None, strict=True):
    """Drives a fixture's source: applies `source.events` and feeds the client steps as they come.

    Returns the host, the connections, the conversation the source produced, per connection the messages
    it sent and the fixture's, and what each close dropped. The conversation holds the source's messages
    where the source sent them, not where the fixture lists them, so a replay judges the order it really
    kept. A server step takes the fixture's message out of what the source has sent; what is still there
    at a `close` the hub never received. `last` is the last step driven. Without `strict` an op the
    source refuses is let pass, for a fixture that tempts a violation. An `alive` or `working` step is
    left out: each is sent by a clock, and no time passes."""
    spec = fixture['source']
    host = FixtureHost(spec)
    conns, steps, sent, wanted, dropped = [], [], {}, {}, []

    def forget(entries):
        for entry in entries:
            steps[:] = [s for s in steps if s is not entry]

    def asked(op, before):
        if strict:
            assert host.source.next_id - before == (1 if 'id' in op else 0), f"{fixture['name']}: {op} sent {host.source.next_id - before}"
            assert 'id' not in op or op['id'] == before, f"{fixture['name']}: {op} went out as id {before}"

    def apply(op):
        src = host.source
        i = source.doc_id(op['kind'], op['key']) if 'kind' in op else None
        before = src.next_id
        if op['op'] == 'commit':
            marks = [len(e['out']) for e in conns]
            try:
                src.commit(op['changes'])
            except ValueError:
                if strict:
                    raise
            if op.get('lost'):  # the source commits and its tx never reaches the hub
                for e, n in zip(conns, marks):
                    lost = [m for m in e['out'][n:] if m['msg']['type'] == 'tx']
                    e['out'][n:] = [m for m in e['out'][n:] if m['msg']['type'] != 'tx']
                    forget(lost)
        elif op['op'] == 'derive':
            data = op['data'] if 'data' in op else host.slow[i]
            host.slow.pop(i, None)
            src.commit([{'kind': op['kind'], 'key': op['key'], 'data': data}])
        elif op['op'] == 'restart':
            host.restart(op)
        elif op['op'] == 'stop':
            src.stop()
        elif op['op'] == 'sub':
            host.reads[i] = src.read(op['kind'], op['key'])
            asked(op, before)
        elif op['op'] == 'unsub':
            host.reads.pop(i).release()
            asked(op, before)
        elif op['op'] == 'method':
            req = src.act(op['kind'], op['key'], op['name'], op['params'], version=op['version'])
            assert req == op['req'], f"{fixture['name']}: the action went out as {req}"
            asked(op, before)
        else:
            raise ValueError(f"{fixture['name']}: unknown source op {op['op']}")

    def connect():
        entry = {'out': []}
        n = len(conns) + 1

        def wake(conn):
            for line in conn.take():
                said = {'from': 'server', 'msg': replay.from_line(line), 'conn': n}
                entry['out'].append(said)
                steps.append(said)

        conns.append(entry)
        entry['conn'] = host.source.connect(wake)

    for i, step in enumerate(fixture['steps']):
        if last is not None and i > last:
            break
        for op in spec.get('events', {}).get(str(i), []):
            apply(op)
        n = step.get('conn', len(conns))
        if step.get('event') == 'connect':
            steps.append(step)
            connect()
        elif step.get('event') == 'close':
            conns[n - 1]['conn'].end()
            dropped += [m['msg']['type'] for m in conns[n - 1]['out']]
            forget(conns[n - 1]['out'])
            conns[n - 1]['out'].clear()
            steps.append(step)
        elif 'event' in step:
            steps.append(step)  # the hub starts again, or the source does: the `restart` op did that
        elif step['from'] == 'client':
            steps.append({'from': 'client', 'msg': message_of(step), 'conn': n})
            conns[n - 1]['conn'].receive(step['line'] if 'line' in step else replay.to_line(step['msg']))
        else:
            want = message_of(step)
            if want['type'] in ('alive', 'working'):
                continue
            wanted.setdefault(n, []).append(canon(want))
            out = conns[n - 1]['out']
            at = next((k for k, m in enumerate(out) if canon(m['msg']) == canon(want)), None)
            if at is not None:
                sent.setdefault(n, []).append(canon(out.pop(at)['msg']))
    for n, e in enumerate(conns, 1):
        sent.setdefault(n, []).extend(canon(m['msg']) for m in e['out'])
        wanted.setdefault(n, [])
    return host, conns, {**fixture, 'steps': steps}, sent, wanted, dropped


FIXTURES = replay.load_source_fixtures()


def fixture(prefix):
    return next(f for f in FIXTURES if f['name'].startswith(prefix))


def before(f, at):
    """The server messages a fixture lists ahead of step `at`, over every connection."""
    return Counter(canon(message_of(s)) for s in f['steps'][:at] if s.get('from') == 'server'
                   and message_of(s)['type'] not in ('alive', 'working'))


def everything(sent):
    return [m for n in sent for m in sent[n]]


class SourceFixtures(unittest.TestCase):
    """protocol/source.md, Fixtures: a source passes when, driven by `source.events` and fed the client
    steps, it sends each connection the fixture's server messages, in an order the rules allow."""

    def test_every_fixture_has_a_source_section_but_those_no_source_can_be_driven_through(self):
        self.assertGreater(len(FIXTURES), 40)
        self.assertEqual({f['name'] for f in FIXTURES if not f.get('source')}, NO_SOURCE)

    def test_every_accepted_fixture(self):
        # @tt-exercises protocol/source.py
        accepted = [f for f in FIXTURES if f.get('source') and not f['expect'].get('violation')]
        self.assertGreater(len(accepted), 25)
        for f in accepted:
            with self.subTest(f['name']):
                host, conns, conversation, sent, wanted, dropped = drive(f)
                got = replay.replay(conversation)
                self.assertEqual(replay.compare(f['expect'], got), [], 'the conversation the source produced, in the order it sent it')
                for n in wanted:
                    self.assertEqual(sorted(sent[n]), sorted(wanted[n]), f"connection {n}'s server messages")
                self.assertEqual(dropped, DROPPED_AT_CLOSE.get(f['name'], []), 'what the closes dropped')
                # What the library holds of the docs it still reads is what the replayer holds from the same messages.
                for i, hold in host.reads.items():
                    want = got['reads']['docs'].get(replay.doc_id(*i))
                    have = hold.doc
                    fields = ('owner', 'version', 'data', 'cached', 'gone', 'by', 'deriving', 'members', 'flux', 'viewers', 'lock',
                              'not_live', 'error')
                    self.assertEqual(have and {k: have[k] for k in fields}, want and {k: want[k] for k in fields}, f'reads {i}')

    def test_a_source_that_hands_over_ends_its_connection_itself_and_only_when_nothing_is_open(self):
        # s22: the hub's sub of a slow doc is open until the derive event at step 10. s37: the source's own sub
        # is open until the hub's ready at step 7.
        for name, open_at, done_at in (('s22-', 9, 10), ('s37-', 6, 7)):
            f = fixture(name)
            with self.subTest(f['name']):
                self.assertEqual(f['steps'][done_at + 2 if name == 's22-' else done_at + 1].get('event'), 'close')
                _, conns, _, _, _, _ = drive(f, last=open_at)
                self.assertEqual((conns[0]['conn'].ended, conns[0]['conn'].offline), (False, True))
                _, conns, _, _, _, _ = drive(f, last=done_at)
                self.assertTrue(conns[0]['conn'].ended)

    def test_never_sends_what_a_fixture_refuses_from_a_source(self):
        refused = [f for f in FIXTURES if f.get('source') and f['expect'].get('violation')
                   and f['steps'][f['expect']['violation']['step']].get('from') == 'server']
        self.assertEqual(sorted(f['name'][:3] for f in refused), ['s24', 's27', 's40', 's44', 's45'])
        for f in refused:
            with self.subTest(f['name']):
                at = f['expect']['violation']['step']
                _, _, conversation, sent, _, _ = drive(f, strict=False)
                self.assertNotIn(canon(f['steps'][at]['msg']), everything(sent))
                self.assertEqual(before(f, at) - Counter(everything(sent)), Counter(), 'the server steps before the refused one')
                self.assertIsNone(replay.replay(conversation)['violation'], 'what the source sent in its place')

    def test_refuses_what_a_fixture_refuses_from_a_hub(self):
        refused = [f for f in FIXTURES if f.get('source') and f['expect'].get('violation')
                   and f['steps'][f['expect']['violation']['step']].get('from') == 'client']
        self.assertEqual(sorted(f['name'][:3] for f in refused), ['s04', 's15', 's20', 's23', 's41', 's42', 's43', 's46'])
        for f in refused:
            with self.subTest(f['name']):
                want = f['expect']['violation']
                _, conns, _, sent, _, _ = drive(f, last=want['step'] - 1)
                ahead = everything(sent)
                _, conns, _, sent, _, _ = drive(f, last=want['step'])
                entry = conns[-1]
                self.assertTrue(entry['conn'].ended)
                if f['name'] in ENDED_BEFORE:
                    self.assertIsNone(entry['conn'].violation)
                else:
                    self.assertEqual(entry['conn'].violation.code, want['code'])
                self.assertEqual(before(f, want['step']) - Counter(ahead), Counter(), 'the server steps before the refused one')
                self.assertEqual(Counter(everything(sent)) - Counter(ahead), Counter(), 'nothing is sent for a refused message')


class TheDriver(unittest.TestCase):
    """The driver must not hide what the source did: these feed it a source that misbehaves."""

    def test_a_ready_sent_before_its_tx_is_replayed_in_that_order(self):
        def held_back(self, c, ver_g, changes):
            self.late = (c, ver_g, changes)

        def then_the_tx(self, c, msg):
            reply(self, c, msg)
            late, self.late = getattr(self, 'late', None), None
            if late:
                c._send({'type': 'tx', 'owner': self.owner, 'ver_base': self.ver_base, 'ver_g': late[1], 'changes': late[2]})

        tx, reply = source.Source._tx, source.Source._reply
        source.Source._tx, source.Source._reply = held_back, then_the_tx
        try:
            _, _, conversation, sent, wanted, _ = drive(fixture('s01-'))
        finally:
            source.Source._tx, source.Source._reply = tx, reply
        self.assertEqual(sorted(sent[1]), sorted(wanted[1]), 'the same messages')
        self.assertEqual(replay.replay(conversation)['violation']['code'], 'ready_before_data')

    def test_a_message_too_many_before_a_close_is_reported(self):
        def twice(self):
            stop(self)
            for c in self.conns:
                c._send({'type': 'offline'})

        stop = source.Source.stop
        source.Source.stop = twice
        try:
            _, _, _, sent, wanted, dropped = drive(fixture('s22-'))
        finally:
            source.Source.stop = stop
        self.assertNotEqual((sorted(sent[1]), dropped), (sorted(wanted[1]), []))


class Clock:
    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now


B1 = {'kind': 'board', 'key': 'b1'}
B2 = {'kind': 'board', 'key': 'b2'}
J1 = {'kind': 'job', 'key': 'j1'}
J2 = {'kind': 'job', 'key': 'j2'}
OFFLINE = {'class': 'transient', 'why': 'offline'}
ANN = {'actor': 'user:ann'}
WELCOME = {'type': 'welcome', 'ver_base': 'r1-a', 'build': 's', 'actor': 'hub', 'proto': 2, 'owner': 'source:r1'}
HELLO = {'type': 'hello', 'proto': 2, 'build': 'h', 'actor': 'source:r1'}


class Hub:
    """One connection as the test's hub holds it: what the source sent, in order, and whether it ended it.
    `steps` is the whole conversation as the hub saw it, for the replayer."""

    def __init__(self, src, proto=2, hello=True):
        self.out = []
        self.steps = [{'event': 'connect'}]
        self.ended = False
        self.conn = src.connect(self.wake)
        self.take()  # the welcome
        if hello:
            self.say({'type': 'hello', 'proto': proto, 'build': 'h', **({'actor': 'source:r1'} if proto >= 2 else {})})

    def wake(self, conn):
        for line in conn.take():
            self.out.append(replay.from_line(line))
            self.steps.append({'from': 'server', 'msg': self.out[-1]})
        self.ended = conn.ended

    def say(self, msg, crossed=False):
        """`crossed`: the hub sent it before it read the source's `offline`, which is where the steps hold it."""
        step = {'from': 'client', 'msg': msg}
        offline = [n for n, s in enumerate(self.steps) if s.get('from') == 'server' and s['msg']['type'] == 'offline']
        self.steps.insert(offline[-1] if crossed else len(self.steps), step)
        self.conn.receive(replay.to_line(msg))

    def take(self):
        out, self.out[:] = list(self.out), []
        return out

    def types(self):
        return [m['type'] for m in self.take()]

    def code(self):
        return self.conn.violation and self.conn.violation.code

    def replayed(self):
        return replay.replay({'hop': 'source', 'steps': self.steps})


def make(**options):
    clock = Clock()
    seen = []
    options.setdefault('docs', [{**B1, 'data': {'cols': 3}}])
    src = source.Source('source:r1', build='s', ver_base='r1-a', ver_g=4, clock=clock, start='r1',
                        on_wanted=lambda kind, key: seen.append(('wanted', kind, key)),
                        on_unwanted=lambda kind, key: seen.append(('unwanted', kind, key)), **options)
    return src, clock, seen


def method(i, req='t1.1', actor='user:ann', **more):
    return {'type': 'method', 'id': i, 'req': req, 'name': 'set', **B1, 'params': {'cols': 5}, 'version': None, 'actor': actor, **more}


def r1(ver_g):
    return {'ver_base': 'r1-a', 'ver_g': ver_g}


def store(n):
    """A host's own database: the counter it serves and its request record."""
    db = sqlite3.connect(':memory:')
    db.executescript('CREATE TABLE counter (n INTEGER); CREATE TABLE answers (actor TEXT, req TEXT, answer TEXT, PRIMARY KEY (actor, req))')
    db.execute('INSERT INTO counter VALUES (?)', (n,))
    db.commit()
    return db


def counter(db):
    return db.execute('SELECT n FROM counter').fetchone()[0]


class Answers:
    """The record as the library reads it, over the host's database."""

    def __init__(self, db):
        self.db = db

    def get(self, key):
        row = self.db.execute('SELECT answer FROM answers WHERE actor = ? AND req = ?', key).fetchone()
        return row and json.loads(row[0])


def stored_source(db, ran):
    """A start of a source over `db` whose action adds one to the counter and saves that with its answer."""

    def run(action):
        ran.append(action.req)
        n = counter(db) + 1

        def save(key, answer):
            with db:
                db.execute('UPDATE counter SET n = ?', (n,))
                db.execute('INSERT INTO answers VALUES (?, ?, ?)', (*key, json.dumps(answer)))

        action.done(n, changes=[{**B1, 'data': {'n': n}}], save=save)

    return source.Source('source:r1', build='s', ver_g=4, docs=[{**B1, 'data': {'n': counter(db)}}],
                         record=Answers(db), on_method=run)


def sub(i, doc=B1, **more):
    return {'type': 'sub', 'id': i, **doc, **more}


def unsub(i, doc=B1):
    return {'type': 'unsub', 'id': i, **doc}


class Heartbeat(unittest.TestCase):
    """source.md, Transport, and wire rule 18: the library says when it needs the clock, and the host ticks."""

    def test_says_alive_after_20_s_without_sending_and_ends_a_connection_silent_for_60_s(self):
        src, clock, _ = make()
        hub = Hub(src)
        self.assertEqual(src.deadline(), 20)
        clock.now = 19
        src.tick()
        self.assertEqual(hub.types(), [])
        clock.now = 20
        src.tick()
        self.assertEqual(hub.types(), ['alive'])
        self.assertEqual(src.deadline(), 40)
        clock.now = 59
        hub.say({'type': 'alive'})  # any message proves the connection alive
        clock.now = 60
        src.tick()
        self.assertEqual((hub.types(), hub.ended), (['alive'], False))
        clock.now = 118
        src.tick()
        self.assertEqual((hub.types(), hub.ended), (['alive'], False))
        self.assertEqual(src.deadline(), 119)
        clock.now = 119
        src.tick()
        self.assertTrue(hub.ended and hub.conn.ended)
        self.assertIsNone(hub.conn.violation)
        self.assertEqual((src.conns, hub.take()), ([], []))

    def test_a_tick_at_the_deadline_always_finds_it_due(self):
        # 0.1 + 20 and the like do not come back out of a subtraction: each test in tick is the sum deadline gives.
        for start in (0.1, 0.7, 3.3, 15.9, 1e6 + 0.1, 1e9 + 0.3):
            with self.subTest(start=start, term='working'):
                src, clock, _ = make()
                clock.now = start
                hub = Hub(src)
                hub.say(sub(1, B2))
                hub.take()
                for _ in range(6):
                    clock.now = src.deadline()
                    hub.say({'type': 'alive'})
                    src.tick()
                    self.assertGreater(src.deadline(), clock.now, 'nothing is left due')
                self.assertEqual(hub.types(), ['working'] * 6, 'each time it was due, and it counts as sending')
            with self.subTest(start=start, term='alive'):
                src, clock, _ = make()
                clock.now = start
                hub = Hub(src)
                for _ in range(2):
                    clock.now = src.deadline()
                    src.tick()
                    self.assertGreater(src.deadline(), clock.now)
                self.assertEqual(hub.types(), ['alive'] * 2)
            with self.subTest(start=start, term='silence'):
                src, clock, _ = make()
                clock.now = start
                hub = Hub(src)
                while not hub.ended:
                    at = src.deadline()
                    self.assertGreater(at, clock.now)
                    self.assertLessEqual(at, start + 60, 'the silent hub remained open past its deadline')
                    clock.now = at
                    src.tick()
                self.assertEqual((clock.now, src.deadline()), (start + 60, None))

    def test_the_deadline_names_an_open_request_before_alive_is_due(self):
        src, clock, _ = make()
        hub = Hub(src)
        hub.say(sub(1, B2))
        clock.now = 10
        src.commit([{**B1, 'patch': {}}])  # nobody subscribes it: nothing is sent
        hub.say(sub(2))  # answered at 10, so alive is due at 30 and the open sub's working at 20
        self.assertEqual(src.deadline(), 20)
        clock.now = 20
        src.tick()
        self.assertEqual(hub.take()[-1], {'type': 'working', 'id': 1})

    def test_says_working_every_20_s_for_a_sub_whose_doc_is_not_derived_yet_and_for_an_action_still_running(self):
        src, clock, _ = make(on_method=lambda action: None)
        hub = Hub(src)
        hub.say(sub(1, B2))
        hub.say(method(2))
        self.assertEqual(hub.types(), ['ack'])
        for now in (20, 40):
            clock.now = now
            hub.say({'type': 'alive'})
            src.tick()
            self.assertEqual(hub.take(), [{'type': 'working', 'id': 1}, {'type': 'working', 'id': 2}])
        src.commit([{**B2, 'data': {}}])
        self.assertEqual(hub.types(), ['tx', 'ready'])
        clock.now = 60
        hub.say({'type': 'alive'})
        src.tick()
        self.assertEqual(hub.take(), [{'type': 'working', 'id': 2}])

    def test_a_connection_that_has_not_said_hello_is_under_the_same_clock(self):
        src, clock, _ = make()
        clock.now = 500
        hub = Hub(src, hello=False)
        clock.now = 520
        src.tick()
        self.assertEqual((hub.types(), hub.ended), (['alive'], False))
        clock.now = 560
        src.tick()
        self.assertTrue(hub.ended)

    def test_a_line_that_is_no_message_ends_the_connection_and_nothing_is_sent_for_it(self):
        deep = '{"type":"tx","owner":"depot","ver_base":"a","ver_g":2,"changes":[{"kind":"job","key":"j1","base":1,"patch":' \
            + '{"a":' * 2000 + '1' + '}' * 2000 + '}]}\n'
        big = 16 * 1024 * 1024
        lines = {'UTF-8': b'{"type":"sub","id":1,"kind":"board","key":"\xff"}\n',
                 'line feed': '{"type":"alive"}',
                 'type': '{}\n',
                 'unknown field': '{"type":"alive","x":1}\n',
                 'JSON': '{"type":"flux","id":1,"kind":"a","key":"b","field":"f","value":NaN,"actor":"u"}\n',
                 '16 MiB': '{"type":"sub","id":1,"kind":"board","key":"' + 'x' * big + '"}\n',
                 '16 MiB ': b'{"type":"sub","id":1,"kind":"board","key":"' + b'x' * big + b'"}\n',
                 'nested deeper': deep}
        for name, line in lines.items():
            with self.subTest(name):
                src, _, _ = make()
                told = []
                src.on_violation = lambda conn, violation: told.append(violation.code)
                hub = Hub(src)
                if name == 'nested deeper':
                    src.read('job', 'j1')
                    hub.say({'type': 'tx', 'owner': 'depot', 'ver_base': 'a', 'ver_g': 1, 'changes': [{**J1, 'data': {}}]})
                    hub.take()
                hub.conn.receive(line)
                self.assertEqual((hub.ended, hub.code(), told, hub.take()), (True, 'shape', ['shape'], []))
                self.assertIn(name.strip(), str(hub.conn.violation))
                self.assertEqual(src.conns, [])

    def test_takes_a_line_as_bytes_and_a_number_however_it_is_written(self):
        src, _, _ = make()
        hub = Hub(src)
        hub.conn.receive(b'{"type":"sub","id":1.0,"kind":"board","key":"b1"}\n')
        self.assertEqual([(m['type'], m.get('id')) for m in hub.take()], [('tx', None), ('ready', 1)])
        hub.conn.receive(b'{"type":"sub","id":7e0,"kind":"board","key":"b2"}\n')
        hub.conn.receive(b'{"type":"sub","id":7,"kind":"board","key":"b3"}\n')
        self.assertEqual(hub.code(), 'duplicate_id', '7e0 and 7 are one id')


class HandingOver(unittest.TestCase):
    """The library writes to no hub: it queues lines, wakes the host outside its lock, and the host takes them."""

    def test_wake_is_called_outside_the_lock_once_the_call_is_done(self):
        src, _, _ = make()
        free = []

        def wake(conn):
            other = threading.Thread(target=src.deadline)
            other.start()
            other.join(5)
            free.append(not other.is_alive())

        conn = src.connect(wake)
        conn.receive(replay.to_line(HELLO))
        conn.receive(replay.to_line(sub(1)))
        src.commit([{**B1, 'patch': {'n': 1}}])
        self.assertEqual(free, [True, True, True], 'for the welcome, the answer and the change, and not for the hello')
        self.assertEqual([json.loads(line)['type'] for line in conn.take()], ['welcome', 'tx', 'ready', 'tx'])
        self.assertEqual((conn.take(), conn.pending), ([], 0))

    def test_take_and_pending_wait_for_the_lock(self):
        src, _, _ = make()
        conn = src.connect()
        for call in (conn.take, lambda: conn.pending):
            other = threading.Thread(target=call)
            with src.lock:
                other.start()
                other.join(0.1)
                self.assertTrue(other.is_alive())
            other.join(5)
            self.assertFalse(other.is_alive())

    def test_a_hub_nobody_writes_to_holds_up_nothing_and_its_lines_wait_in_order(self):
        src, _, _ = make()
        stalled = src.connect()
        fine = Hub(src)
        stalled.receive(replay.to_line(HELLO))
        stalled.receive(replay.to_line(sub(1)))
        fine.say(sub(1))
        fine.take()
        for n in range(50):
            src.commit([{**B1, 'patch': {'n': n}}])
        src.tick()
        self.assertEqual((len(fine.take()), stalled.pending), (50, 53))
        self.assertEqual([json.loads(line).get('ver_g') for line in stalled.take()], [None, 4, None, *range(5, 55)])

    def test_lines_are_queued_in_the_order_the_library_made_them_whatever_thread_made_them(self):
        old = sys.getswitchinterval()
        sys.setswitchinterval(1e-6)
        try:
            src, _, _ = make()
            hub = Hub(src)
            hub.say(sub(1))
            lines, ready, done = [], threading.Event(), threading.Event()

            def write():  # the one thread that writes for this connection
                while not done.is_set() or hub.conn.pending:
                    ready.wait(0.05)
                    ready.clear()
                    lines.extend(hub.conn.take())

            hub.conn._wake = lambda conn: ready.set()
            writer = threading.Thread(target=write)
            writer.start()

            def work(k):
                for n in range(200):
                    src.commit([{**B1, 'patch': {str(k): n}}])

            threads = [threading.Thread(target=work, args=(k,)) for k in range(4)]
            for t in threads:
                t.start()
            for t in threads:
                t.join(30)
            done.set()
            writer.join(30)
        finally:
            sys.setswitchinterval(old)
        txs = [json.loads(line) for line in lines]
        self.assertEqual([tx['ver_g'] for tx in txs], list(range(5, 805)))
        self.assertEqual([tx['changes'][0]['base'] for tx in txs], list(range(4, 804)))
        hub.steps += [{'from': 'server', 'msg': tx} for tx in txs]
        got = hub.replayed()
        self.assertEqual((got['violation'], got['resync'], got['docs']['board/b1']['version']), (None, [], r1(804)))

    def test_a_wake_that_raises_keeps_no_other_connection_from_its_wake(self):
        src, _, _ = make()
        woken = []

        def broken(conn):
            raise OSError('the writer is gone')

        one = src.connect()
        two = src.connect()
        for conn in (one, two):
            conn.receive(replay.to_line(HELLO))
            conn.receive(replay.to_line(sub(1)))
        one._wake = broken
        two._wake = lambda conn: woken.append(conn)
        with self.assertRaises(OSError):
            src.commit([{**B1, 'patch': {'n': 1}}])
        self.assertEqual((woken, src.ver_g, one.pending, two.pending), ([two], 5, 4, 4))

    def test_the_last_answer_is_there_to_take_when_the_library_ends_a_connection_in_order(self):
        src, _, _ = make()
        seen = []

        def wake(conn):
            seen.append(([json.loads(line)['type'] for line in conn.take()], conn.ended))

        conn = src.connect(wake)
        conn.receive(replay.to_line(HELLO))
        conn.receive(replay.to_line(sub(1, B2)))
        src.stop()
        src.commit([{**B2, 'data': {}}])
        self.assertEqual(seen, [(['welcome'], False), (['offline'], False), (['tx', 'ready'], True)])

    def test_ending_a_connection_drops_what_was_not_taken_and_what_comes_after_does_nothing(self):
        src, _, seen = make()
        conn = src.connect()
        conn.receive(replay.to_line(HELLO))
        conn.receive(replay.to_line(sub(1)))
        self.assertEqual(conn.pending, 3)
        conn.end()
        conn.end()
        self.assertEqual((conn.ended, conn.pending, conn.take(), src.conns), (True, 0, [], []))
        conn.receive(replay.to_line(sub(2, B2)))
        conn.receive('not a line')
        src.commit([{**B1, 'patch': {'n': 1}}])
        self.assertEqual((conn.pending, conn.violation, seen), (0, None, [('wanted', 'board', 'b1')]))


class Hooks(unittest.TestCase):
    """A hook that raises does not leave the library's own work half done."""

    def test_a_raising_on_wanted_still_gets_the_sub_answered_and_is_raised_from_receive(self):
        def fail(kind, key):
            raise KeyError(key)

        src, _, _ = make()
        src.on_wanted = fail
        hub = Hub(src)
        with self.assertRaises(KeyError):
            hub.say(sub(1))
        self.assertEqual((hub.types(), hub.conn.open), (['tx', 'ready'], {}))
        hub.say(unsub(2))
        self.assertEqual(hub.types(), ['ready'], 'the failure is raised once')

    def test_a_raising_on_change_does_not_keep_the_other_hold_from_hearing(self):
        src, _, _ = make()
        hub = Hub(src)
        heard = []
        src.read('job', 'j1', lambda read: 1 / 0)
        src.read('job', 'j1', lambda read: heard.append(read.doc['data']))
        with self.assertRaises(ZeroDivisionError):
            hub.say(depot(7, {'data': {'n': 1}}))
        self.assertEqual(heard, [{'n': 1}])

    def test_the_first_of_two_failures_is_the_one_raised_and_both_hooks_ran(self):
        ran = []

        def fail(kind, key):
            ran.append(key)
            raise KeyError(key)

        src, _, _ = make()
        hub = Hub(src)
        for n, doc in ((1, B2), (3, {'kind': 'board', 'key': 'b3'})):
            hub.say(sub(n, doc))
            hub.say(unsub(n + 1, doc))
        src.on_unwanted = fail
        with self.assertRaises(KeyError) as raised:
            hub.conn.end()
        self.assertEqual((raised.exception.args, ran, src.wanted), (('b2',), ['b2', 'b3'], set()))

    def test_a_hook_may_call_back_into_the_library(self):
        src, _, _ = make()
        src.on_wanted = lambda kind, key: src.commit([{'kind': kind, 'key': key, 'data': {'made': True}}])
        hub = Hub(src)
        hub.say(sub(1, B2))
        self.assertEqual([(m['type'], m.get('ver_g')) for m in hub.take()], [('tx', 5), ('ready', None)])
        released = []

        def once(read):
            released.append(read.doc['data'])
            read.release()

        src.read('job', 'j1', once)
        hub.say(depot(7, {'data': {'n': 1}}))
        self.assertEqual((released, hub.types()), ([{'n': 1}], ['sub', 'unsub']))


class Wanted(unittest.TestCase):
    """Source rule 17: a doc is wanted while a request for it stands, and for 60 s after its connection closed."""

    def test_tells_the_host_at_the_first_request_and_after_the_last(self):
        src, _, seen = make()
        one, two = Hub(src), Hub(src)
        one.say(sub(1, B2))
        two.say(sub(1, B2))
        self.assertEqual(seen, [('wanted', 'board', 'b2')])
        src.commit([{**B2, 'data': {'cols': 1}}])
        self.assertEqual((one.types(), two.types()), (['tx', 'ready'], ['tx', 'ready']))
        one.say(unsub(2, B2))
        self.assertEqual(len(seen), 1)
        two.say(unsub(2, B2))
        self.assertEqual(seen[1:], [('unwanted', 'board', 'b2')])

    def test_an_unsub_of_a_doc_nobody_asked_for_tells_the_host_nothing(self):
        src, _, seen = make()
        hub = Hub(src)
        hub.say(unsub(1, B2))
        self.assertEqual((hub.take(), seen), ([{'type': 'ready', 'id': 1}], []))

    def test_an_unsub_behind_an_open_sub_keeps_the_doc_wanted_until_the_sub_is_answered(self):
        src, _, seen = make()
        hub = Hub(src)
        hub.say(sub(1, B2))
        hub.say(unsub(2, B2))
        self.assertEqual((hub.types(), seen), ([], [('wanted', 'board', 'b2')]))
        src.commit([{**B2, 'data': {}}])
        self.assertEqual([(m['type'], m.get('id')) for m in hub.take()], [('tx', None), ('ready', 1), ('ready', 2)])
        self.assertEqual(seen[1:], [('unwanted', 'board', 'b2')])
        src.commit([{**B2, 'patch': {'x': 1}}])
        self.assertEqual(hub.types(), [], 'the unsub ended the subscription')

    def test_a_close_with_an_unsub_behind_an_open_sub_wants_the_doc_no_longer(self):
        src, _, seen = make()
        hub = Hub(src)
        hub.say(sub(1, B2))
        hub.say(unsub(2, B2))
        hub.conn.end()
        self.assertEqual((seen, src.linger, src.deadline()), ([('wanted', 'board', 'b2'), ('unwanted', 'board', 'b2')], {}, None))

    def test_a_closed_connections_doc_is_taken_over_within_60_s(self):
        src, clock, seen = make()
        clock.now = 7
        hub = Hub(src)
        hub.say(sub(1))
        clock.now = 12
        hub.conn.end()
        self.assertEqual(src.deadline(), 72, '60 s from the close')
        clock.now = 30
        again = Hub(src)
        again.say(sub(1, version=r1(4)))
        self.assertEqual(again.take(), [{'type': 'ready', 'id': 1, 'version': r1(4), 'unchanged': True}])
        clock.now = 75
        again.say({'type': 'alive'})
        src.tick()
        self.assertEqual(seen, [('wanted', 'board', 'b1')])
        again.say(unsub(2))
        self.assertEqual(seen[1:], [('unwanted', 'board', 'b1')], 'at once: the window went with the takeover')

    def test_a_closed_connections_doc_is_not_wanted_after_60_s(self):
        src, clock, seen = make()
        hub = Hub(src)
        hub.say(sub(1))
        hub.say(sub(2, B2))  # still open at the close: it stood, so it lingers too
        hub.conn.end()
        clock.now = 59
        src.tick()
        self.assertEqual(len(seen), 2)
        clock.now = 60
        src.tick()
        self.assertEqual(sorted(seen[2:]), [('unwanted', 'board', 'b1'), ('unwanted', 'board', 'b2')])
        self.assertIsNone(src.deadline())

    def test_a_doc_whose_last_request_is_unsubscribed_on_a_draining_connection_does_not_linger(self):
        src, _, seen = make()
        hub = Hub(src)
        hub.say(sub(1))
        hub.say(sub(2, B2))  # open, so the connection stays after offline
        src.stop()
        hub.say(unsub(3))
        hub.say(unsub(4, B2))
        self.assertEqual((seen[2:], hub.ended), ([('unwanted', 'board', 'b1')], False))
        src.commit([{**B2, 'data': {}}])
        self.assertEqual((seen[3:], src.linger, hub.ended), ([('unwanted', 'board', 'b2')], {}, True),
                         'the unsub that emptied the connection left nothing to linger')

    def test_a_forgotten_doc_is_derived_again_and_its_not_found_names_a_version_above_the_one_it_was_sent_at(self):
        src, _, seen = make()
        hub = Hub(src)
        hub.say(sub(1))
        with self.assertRaises(ValueError):
            src.forget('board', 'b1')
        hub.say(unsub(2))
        src.forget('board', 'b1')
        hub.take()
        hub.say(sub(3))
        self.assertEqual((hub.types(), seen[-1]), ([], ('wanted', 'board', 'b1')))
        src.absent('board', 'b1')
        nosub = hub.take()[0]
        self.assertEqual((nosub['type'], nosub['error'], nosub['version']), ('nosub', {'class': 'not_found', 'why': 'no board b1'}, r1(5)))
        src.commit([{**B1, 'data': {'cols': 9}}])
        tx = hub.take()[0]
        self.assertEqual((tx['ver_g'], tx['changes'][0]['pushed'], tx['changes'][0]['data']), (6, True, {'cols': 9}))
        self.assertIsNone(hub.replayed()['violation'])

    def test_a_doc_pushed_after_not_found_keeps_its_request_and_is_pushed_again_when_it_is_made_again(self):
        src, _, seen = make(on_method=lambda action: (action.commit([{**B2, 'data': {'by': 'action'}}]), action.done()))
        src.on_wanted = lambda kind, key: (seen.append(('wanted', kind, key)), src.absent(kind, key))
        hub = Hub(src)
        hub.say(sub(1, B2))
        src.commit([{**B2, 'data': {}}])
        src.commit([{**B2, 'gone': True}])
        hub.say({**method(2), **B1})
        self.assertEqual([(m['type'], [(c.get('pushed'), c.get('gone'), c.get('by')) for c in m.get('changes', [])]) for m in hub.take()],
                         [('nosub', []), ('tx', [(True, None, None)]), ('tx', [(None, True, None)]), ('ack', []),
                          ('tx', [(True, None, 'user:ann')]), ('result', [])])
        self.assertEqual((seen, hub.replayed()['violation']), ([('wanted', 'board', 'b2')], None))

    def test_absent_for_a_doc_the_source_holds_commits_gone_and_for_a_doc_nobody_wants_does_nothing(self):
        src, _, _ = make()
        hub = Hub(src)
        hub.say(sub(1))
        hub.take()
        src.absent('board', 'b1')
        self.assertEqual(hub.take(), [{'type': 'tx', 'owner': 'source:r1', **r1(5), 'changes': [{**B1, 'gone': True}]}])
        hub.say(sub(2, version=r1(4)))
        self.assertEqual([(m['type'], m.get('ver_g'), m.get('version')) for m in hub.take()], [('tx', 5, None), ('ready', None, None)],
                         'a resume of a doc that went is answered gone, never not_found')
        src.absent('board', 'b9')
        self.assertEqual((src.missing, src.ver_g), ({('board', 'b1')}, 5))

    def test_a_doc_called_absent_is_asked_for_again_the_next_time_it_is_wanted(self):
        src, _, seen = make()
        src.on_wanted = lambda kind, key: (seen.append(('wanted', kind, key)), src.absent(kind, key))
        hub = Hub(src)
        hub.say(sub(1, B2))
        hub.say(unsub(2, B2))
        src.on_wanted = lambda kind, key: seen.append(('wanted', kind, key))
        hub.take()
        hub.say(sub(3, B2))
        self.assertEqual((hub.take(), seen), ([], [('wanted', 'board', 'b2'), ('unwanted', 'board', 'b2'), ('wanted', 'board', 'b2')]))

    def test_a_kind_and_key_of_one_doc_never_spell_anothers(self):
        src, _, _ = make(docs=[{'kind': 'board', 'key': 'b1/x', 'data': {'which': 'board'}}])
        hub = Hub(src)
        hub.say({'type': 'sub', 'id': 1, 'kind': 'board/b1', 'key': 'x'})
        self.assertEqual(hub.types(), [], 'another doc, not derived yet')


def nearly_too_deep():
    """Leave room for the caller's frames and a bare value near this runner's JSON limit."""
    def nested(depth):
        data = []
        for _ in range(depth):
            data = [data]
        return data

    def refused(depth):
        try:
            json.dumps(nested(depth))
        except RecursionError:
            return True
        return False

    # Bisected: trying each depth in turn takes seconds.
    return nested(bisect.bisect_left(range(100_000), True, key=refused) - 12)


class Commit(unittest.TestCase):
    def test_refuses_a_transaction_whose_whole_docs_one_line_cannot_hold(self):
        src, _, _ = make(docs=[{**d, 'data': {}, 'lock': {'why': 'x' * (9 * 1024 * 1024)}} for d in (B1, B2)])
        hub = Hub(src)
        hub.say(sub(1))
        hub.say(sub(2, B2))
        hub.take()
        with self.assertRaises(ValueError):
            src.commit([{**B1, 'data': {'n': 1}}, {**B2, 'data': {'n': 1}}])
        self.assertEqual((src.ver_g, hub.take(), hub.ended), (4, [], False))

    def test_refuses_a_transaction_that_flux_takes_over_a_line(self):
        src, _, _ = make(docs=[])
        docs = [{'kind': 'board', 'key': f'b{n}'} for n in range(3)]
        for doc in docs:
            src.commit([{**doc, 'data': 'x' * 5_526_000}])
        hub = Hub(src)
        for n, doc in enumerate(docs):
            hub.say(sub(2 * n + 1, doc))
            hub.say({'type': 'flux', 'id': 2 * n + 2, **doc, 'field': 'cols', 'value': 'y' * 65000, **ANN})
        hub.take()
        ver_g = src.ver_g
        with self.assertRaises(ValueError):
            src.commit([{**doc, 'data': 'z' * 5_526_000} for doc in docs])
        self.assertEqual((src.ver_g, hub.take(), hub.ended), (ver_g, [], False))

    def test_refuses_what_the_hop_does_not_carry_and_what_is_the_librarys_to_write(self):
        src, _, _ = make()
        refused = [{**B1, 'data': {}, 'tentative': True}, {**B1, 'append': {'stream': 's', 'at': 0, 'end': 1, 'items': [1]}},
                   {**B1, 'patch': {}, 'base': 4}, {**B1, 'data': {}, 'by': 'user:ann'}, {**B1, 'viewers': ['user:ann']},
                   {**B1, 'data': {}, 'pushed': True}, {**B1, 'flux': {}},
                   {**B2, 'patch': {'x': 1}}, {**B2, 'gone': True}, {**B1, 'data': {'when': object()}}, {**B1, 'data': {'n': float('nan')}},
                   {**B1, 'data': 'x' * (16 * 1024 * 1024)}, 'board/b1']
        for change in refused:
            with self.subTest(change=str(change)[:60]):
                with self.assertRaises(ValueError):
                    src.commit([change])
        with self.assertRaises(ValueError):
            src.commit([{**B1, 'patch': {'a': 1}}, {**B1, 'patch': {'b': 1}}])
        deep = {}
        for _ in range(400):
            deep = {'a': deep}
        with self.assertRaises(ValueError):
            src.commit([{**B2, 'data': {}}, {**B1, 'patch': deep}, {**B1, 'patch': {}}])
        self.assertEqual((src.ver_g, list(src.docs), src.docs[('board', 'b1')]['data']), (4, [('board', 'b1')], {'cols': 3}),
                         'a refused transaction changes nothing')

    def test_refuses_an_actor_that_is_no_actor_id_with_nothing_changed(self):
        src, _, _ = make()
        hub = Hub(src)
        hub.say(sub(1))
        src.commit([{**B1, 'data': {'cols': 4}}])
        src.commit([{**B1, 'data': {'cols': 5}}], pace=10)
        hub.take()
        held = dict(src.paced)
        for by in (float('nan'), '', 5, object(), ['user:ann']):
            for pace in (None, 10):
                with self.subTest(by=str(by)[:20], pace=pace):
                    with self.assertRaises(ValueError):
                        src.commit([{**B1, 'data': {'cols': 6}}], by=by, pace=pace)
                    self.assertEqual((src.ver_g, src.docs[('board', 'b1')]['data'], src.paced, hub.take(), hub.ended),
                                     (5, {'cols': 4}, held, [], False))
        src.commit([{**B1, 'data': {'cols': 6}}], by='user:ann')
        self.assertEqual(hub.take()[0]['changes'][0]['by'], 'user:ann')

    def test_sends_a_change_only_to_the_connections_that_have_the_doc(self):
        src, _, _ = make()
        one, two = Hub(src), Hub(src)
        one.say(sub(1))
        one.take()
        self.assertEqual(src.commit([{**B1, 'patch': {'cols': 4}}, {**B2, 'data': {}}]), {'owner': 'source:r1', **r1(5)})
        self.assertEqual(one.take(), [{'type': 'tx', 'owner': 'source:r1', **r1(5), 'changes': [{**B1, 'patch': {'cols': 4}, 'base': 4}]}])
        self.assertEqual(two.take(), [])
        self.assertIsNone(src.commit([]))

    def test_a_doc_is_sent_at_the_version_of_its_own_last_change_whatever_the_sources_is(self):
        src, _, _ = make()
        src.commit([{**B2, 'data': {}}])
        src.commit([{**B2, 'patch': {'n': 1}}])
        hub = Hub(src)
        hub.say(sub(1))
        self.assertEqual([(m.get('ver_g'), m.get('version')) for m in hub.take()], [(4, None), (None, r1(4))])
        hub.say(sub(2, version=r1(4)))
        self.assertEqual(hub.take(), [{'type': 'ready', 'id': 2, 'version': r1(4), 'unchanged': True}])
        hub.say(sub(3, version=r1(6)))  # the source's ver_g, which is not the doc's
        self.assertEqual(hub.types(), ['tx', 'ready'])

    def test_a_change_of_fields_reaches_a_subscriber_and_a_doc_sent_whole_carries_all_it_was_given(self):
        members = [{'kind': 'card', 'key': 'c1'}]
        src, _, _ = make(docs=[{**B1, 'data': {'cols': 3}, 'lock': {'why': 'start'}, 'ver_g': 2}])
        hub = Hub(src)
        hub.say(sub(1))
        first = hub.take()
        self.assertEqual((first[0]['ver_g'], first[0]['changes'][0]['lock']), (2, {'why': 'start'}))
        src.commit([{**B1, 'lock': None, 'not_live': {'why': 'watch failed'}, 'members': members}])
        self.assertEqual(hub.take()[0]['changes'], [{**B1, 'lock': None, 'not_live': {'why': 'watch failed'}, 'members': members}])
        hub.say({'type': 'flux', 'id': 2, **B1, 'field': 'cols', 'value': 9, **ANN})
        hub.take()
        other = Hub(src)
        other.say(sub(1))
        self.assertEqual(other.take()[0]['changes'], [{**B1, 'data': {'cols': 3}, 'flux': {'cols': {'by': 'user:ann', 'value': 9}},
                                                       'viewers': None, 'lock': None, 'not_live': {'why': 'watch failed'}, 'members': members}])

    def test_sends_a_list_cleared_with_none_as_empty_and_gives_a_plain_doc_no_members(self):
        src, _, _ = make(docs=[{**B1, 'data': {}, 'members': [{'kind': 'card', 'key': 'c1'}]}, {**B2, 'data': {}}])
        hub = Hub(src)
        hub.say(sub(1))
        hub.say(sub(2, B2))
        hub.take()
        src.commit([{**B1, 'members': None}, {**B2, 'members': None}])
        self.assertEqual(hub.take()[0]['changes'], [{**B1, 'members': []}, B2])
        again = Hub(src)
        again.say(sub(1))
        self.assertEqual(again.take()[0]['changes'][0]['members'], [])

    def test_keeps_its_own_copy_of_what_the_host_commits(self):
        data = {'cols': 3, 'deep': {'n': 1}}
        lock = {'why': 'start'}
        src, _, _ = make(docs=[{**B1, 'data': data, 'lock': lock}])
        data['deep']['n'] = 99
        lock['why'] = 'edited'
        more = {'rows': [1]}
        src.commit([{**B1, 'patch': {'more': more}}])
        more['rows'].append(2)
        hub = Hub(src)
        hub.say(sub(1))
        change = hub.take()[0]['changes'][0]
        self.assertEqual((change['data'], change['lock']), ({'cols': 3, 'deep': {'n': 1}, 'more': {'rows': [1]}}, {'why': 'start'}))

    def test_what_a_source_is_started_with(self):
        src = source.Source('source:r1', build='s', docs=[{**B1, 'data': {}}])
        other = source.Source('source:r1', build='s')
        self.assertNotEqual(src.ver_base, other.ver_base, 'new at each start')
        self.assertNotEqual(src.start, other.start, 'new at each start')
        self.assertEqual(other.ver_g, 0)
        hub = Hub(src)
        hub.say(sub(1))
        tx, ready = hub.take()
        self.assertEqual((tx['ver_g'], ready['version']['ver_g']), (1, 1), 'a ver_g a tx may carry')
        self.assertEqual(hub.steps[1]['msg'], {'type': 'welcome', 'ver_base': src.ver_base, 'build': 's', 'actor': 'hub', 'proto': 2,
                                               'owner': 'source:r1'})
        for bad in ({'ver_g': 3, 'docs': [{**B1, 'data': {}, 'ver_g': 4}]}, {'ver_g': 3, 'docs': [{**B1, 'data': {}, 'ver_g': 0}]},
                    {'docs': [{**B1, 'data': object()}]}):
            with self.subTest(bad=str(bad)[:50]):
                with self.assertRaises(ValueError):
                    source.Source('source:r1', build='s', **bad)
        for owner, build in (('', 's'), ('source:r1', ''), (None, 's')):
            with self.assertRaises(ValueError):
                source.Source(owner, build=build)

    def test_the_version_a_commit_returns_is_its_own_transactions(self):
        src, _, _ = make()
        hub = Hub(src)
        hub.say(sub(1))
        hub.say({'type': 'viewed', **B1, **ANN})
        hub.say(sub(2, B2))
        src.stop()
        hub.say(unsub(3))
        hub.take()
        self.assertEqual(src.commit([{**B2, 'data': {}}]), {'owner': 'source:r1', **r1(6)},
                         'the end of the connection it caused withdrew the presence in a later transaction')
        self.assertEqual((hub.ended, src.ver_g), (True, 7))

    def test_a_doc_that_patches_would_grow_past_a_line_is_refused(self):
        limit = source.DOC_LIMIT
        source.DOC_LIMIT = 1000
        try:
            src, _, _ = make()
            for n in range(8):
                src.commit([{**B1, 'patch': {f'k{n}': 'x' * 100}}])
            with self.assertRaises(ValueError):
                src.commit([{**B1, 'patch': {'k8': 'x' * 100}}])
            self.assertEqual(src.ver_g, 12, 'refused: no ver_g taken')
            src.commit([{**B1, 'patch': {'k0': None, 'k8': 'x' * 100}}])  # measured, and it fits
            self.assertEqual((src.ver_g, sorted(src.docs[('board', 'b1')]['data'])[:3]), (13, ['cols', 'k1', 'k2']))
            with self.assertRaises(ValueError):
                src.commit([{**B2, 'data': 'x' * 1000}])
            src.commit([{**B2, 'data': 'x' * 100, 'members': [{'kind': 'card', 'key': 'c' * 700}]}])
            with self.assertRaises(ValueError):
                src.commit([{**B2, 'data': 'y' * 400}])  # the members it keeps count too
            with self.assertRaises(ValueError):  # each fits, the transaction's one tx would not
                src.commit([{**B2, 'data': 'y'}, {'kind': 'board', 'key': 'b3', 'data': 'x' * 450}, {'kind': 'board', 'key': 'b4', 'data': 'x' * 450}])
            Hub(src)
            before = src.ver_g
            for doc in (B1, B2):
                src.commit([{**doc, 'patch': {'n': 1}}])
            src.commit([{**B1, 'patch': {'n': 2}}, {**B2, 'patch': {'n': 2}}, {'kind': 'board', 'key': 'b3', 'lock': None, 'data': {}}])
            self.assertEqual(src.ver_g, before + 3, 'small changes of docs near the limit are no large transaction')
            with self.assertRaises(ValueError):
                source.Source('source:r1', build='s', docs=[{**B1, 'data': 'x' * 1000}])
        finally:
            source.DOC_LIMIT = limit


class Unreadable(unittest.TestCase):
    """source.md, A doc a source cannot read: a doc made with `not_live` alone has no data until a change gives it some."""

    AWAY = {'not_live': {'why': 'away'}}

    def unread(self, **options):
        src, _, _ = make(docs=[], **options)
        src.commit([{**B1, **self.AWAY}])
        return src, Hub(src)

    def test_a_sub_with_or_without_a_version_gets_not_live_and_a_ready_with_no_version(self):
        for more in ({}, {'version': r1(5)}):
            with self.subTest(more=more):
                src, hub = self.unread()
                hub.say(sub(1, **more))
                self.assertEqual(hub.take(), [{'type': 'tx', 'owner': 'source:r1', **r1(5), 'changes': [{**B1, **self.AWAY}]},
                                              {'type': 'ready', 'id': 1}])
                self.assertIsNone(hub.replayed()['violation'])

    def test_a_sub_gets_the_viewers_of_a_doc_it_cannot_read(self):
        src, hub = self.unread()
        hub.say({'type': 'viewed', **B1, **ANN})
        hub.take()
        hub.say(sub(1))
        self.assertEqual(hub.take()[0]['changes'], [{**B1, **self.AWAY, 'viewers': ['user:ann']}])
        self.assertIsNone(hub.replayed()['violation'])

    def test_refuses_a_change_that_cannot_make_or_keep_a_doc_without_data(self):
        src, _, _ = make(docs=[])
        for change in ({}, {'not_live': None}, {'lock': None}, {'gone': True}, {'patch': {'a': 1}, **self.AWAY}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                src.commit([{**B1, **change}])
        self.assertEqual((src.docs, src.ver_g), ({}, 4))
        src.commit([{**B1, **self.AWAY}])
        for change in ({'patch': {'a': 1}}, {'not_live': None}):
            with self.subTest(held=change), self.assertRaises(ValueError):
                src.commit([{**B1, **change}])
        self.assertEqual(src.ver_g, 5)

    def test_the_first_data_goes_whole_and_can_be_patched_after(self):
        src, hub = self.unread()
        hub.say(sub(1))
        hub.take()
        src.commit([{**B1, 'data': {'cols': 3}, 'not_live': None}])
        self.assertEqual(hub.take()[0]['changes'], [{**B1, 'data': {'cols': 3}, 'flux': None, 'viewers': None,
                                                     'lock': None, 'not_live': None}])
        src.commit([{**B1, 'patch': {'cols': 4}}])
        self.assertIsNone(hub.replayed()['violation'])

    def test_a_method_on_it_is_refused_transient_and_recorded_nowhere(self):
        ran, record = [], {}
        src, hub = self.unread(on_method=ran.append, record=record)
        for i, more in enumerate(({}, {'version': r1(1)}), 1):
            hub.say(method(i, req=f't1.{i}', **more))
            self.assertEqual(hub.take()[-1], {'type': 'result', 'id': i, 'error': {'class': 'transient', 'why': 'away'}})
        self.assertEqual((ran, record), ([], {}))

    def test_a_sub_answered_not_found_gets_it_pushed_when_it_is_made(self):
        src, _, _ = make(docs=[])
        hub = Hub(src)
        hub.say(sub(1))
        src.absent(**B1)
        hub.take()
        src.commit([{**B1, **self.AWAY}])
        self.assertEqual(hub.take()[0]['changes'], [{**B1, **self.AWAY, 'pushed': True}])
        self.assertIsNone(hub.replayed()['violation'])


class Paced(unittest.TestCase):
    """`commit(..., pace=)`: a doc changes at most once per interval, with the newest value, and a
    change committed without a pace is never followed by an older one."""

    def paced(self, **options):
        src, clock, seen = make(**options)
        hub = Hub(src)
        hub.say(sub(1))
        hub.take()
        self.assertEqual(src.commit([{**B1, 'data': {'cols': 4}}], pace=5), {'owner': 'source:r1', **r1(5)},
                         'a doc no commit changed yet goes at once')
        hub.take()
        return src, clock, hub

    def data(self, hub):
        return [(m['ver_g'], [c.get('data', c.get('gone')) for c in m['changes']]) for m in hub.take()]

    def test_a_change_too_deep_to_publish_is_neither_committed_nor_held(self):
        src, _, hub = self.paced()
        change = {**B1, 'data': nearly_too_deep()}
        for pace in (0, 5):
            with self.subTest(pace=pace), self.assertRaises(ValueError):
                src.commit([change], pace=pace)
        self.assertEqual((src.ver_g, len(src.paced), len(hub.take())), (5, 0, 0))

    def test_the_encoded_transaction_envelope_counts_at_commit_and_tick(self):
        clock = Clock()
        src = source.Source('雪' * 100_000, build='s', ver_base='雪' * 20_000, clock=clock,
                            docs=[{**doc, 'data': {}} for doc in (B1, B2)])
        hub = Hub(src)
        hub.say(sub(1))
        hub.say(sub(2, B2))
        hub.take()
        changes = [{**doc, 'data': 'x' * 8_100_000} for doc in (B1, B2)]

        with self.assertRaisesRegex(ValueError, 'transaction would not fit'):
            src.commit(changes)
        self.assertEqual((src.ver_g, hub.take(), hub.ended), (1, [], False))

        src.commit([{**doc, 'data': {'n': 1}} for doc in (B1, B2)], pace=5)
        hub.take()
        clock.now = 1
        self.assertIsNone(src.commit(changes, pace=5))
        clock.now = 5
        src.tick()
        self.assertEqual([(m['ver_g'], [c['key'] for c in m['changes']]) for m in hub.take()], [(3, ['b1']), (4, ['b2'])])
        self.assertFalse(hub.ended)

    def test_held_changes_are_split_by_the_size_of_the_docs_as_they_are_sent(self):
        src, clock, _ = make(docs=[{**d, 'data': {}, 'lock': {'why': 'x' * (9 * 1024 * 1024)}} for d in (B1, B2)])
        hub = Hub(src)
        hub.say(sub(1))
        hub.say(sub(2, B2))
        for doc in (B1, B2):
            src.commit([{**doc, 'data': {'n': 1}}], pace=5)
        clock.now = 1
        for doc in (B1, B2):
            src.commit([{**doc, 'data': {'n': 2}}], pace=5)
        hub.take()
        clock.now = 5
        src.tick()
        self.assertEqual(([m['ver_g'] for m in hub.take()], hub.ended), ([7, 8], False))

    def test_tick_commits_no_held_change_dropped_while_it_publishes_an_earlier_one(self):
        limit = source.DOC_LIMIT
        for drop in ('commit', 'forget'):
            with self.subTest(drop):
                src, clock, _ = make(docs=[{**B1, 'data': {}}, {**B2, 'data': {}}])
                source.DOC_LIMIT = 80
                try:
                    for now, n in ((0, 1), (1, 2)):
                        clock.now = now
                        for doc in (B1, B2):
                            src.commit([{**doc, 'data': {'n': n}}], pace=5)
                    publish = src._publish

                    def first(items):
                        publish(items)
                        src._publish = publish
                        if drop == 'commit':
                            src.commit([{**B2, 'data': {'n': 3}}])
                        else:
                            src.forget(**B2)

                    src._publish = first
                    clock.now = 5
                    src.tick()
                    held = src.docs.get(('board', 'b2'))
                    self.assertEqual(held and held['data'], {'n': 3} if drop == 'commit' else None)
                finally:
                    source.DOC_LIMIT = limit

    def test_a_burst_is_published_once_per_interval_with_the_newest_value(self):
        src, clock, hub = self.paced()
        for now, cols in ((1, 5), (2, 6), (4.5, 7)):
            clock.now = now
            self.assertIsNone(src.commit([{**B1, 'data': {'cols': cols}}], pace=5), 'held: nothing was committed now')
        self.assertEqual((hub.take(), src.ver_g, src.deadline()), ([], 5, 5))
        clock.now = 4.9
        src.tick()
        self.assertEqual(hub.take(), [], 'not due yet')
        clock.now = 5
        src.tick()
        self.assertEqual((self.data(hub), src.paced, src.deadline()), ([(6, [{'cols': 7}])], {}, 25))
        clock.now = 6
        self.assertIsNone(src.commit([{**B1, 'data': {'cols': 8}}], pace=5))
        self.assertEqual(src.deadline(), 10, 'an interval after the doc was last committed')
        clock.now = 10
        src.tick()
        self.assertEqual((self.data(hub), hub.replayed()['violation']), ([(7, [{'cols': 8}])], None))

    def test_a_change_after_a_quiet_interval_and_one_a_sub_waits_for_go_at_once(self):
        src, clock, hub = self.paced()
        clock.now = 5
        self.assertEqual(src.commit([{**B1, 'data': {'cols': 5}}], pace=5), {'owner': 'source:r1', **r1(6)})
        self.assertEqual(src.commit([{**B1, 'data': {'cols': 6}}], pace=0), {'owner': 'source:r1', **r1(7)}, 'no pace at all')
        hub.take()
        hub.say(sub(2, B2))
        self.assertEqual(src.commit([{**B2, 'data': {}}], pace=30), {'owner': 'source:r1', **r1(8)})
        self.assertEqual((hub.types(), src.paced), (['tx', 'ready'], {}))

    def test_an_actions_own_change_goes_at_once_and_no_older_held_change_follows_it(self):
        src, clock, hub = self.paced(on_method=lambda action: (action.commit([{**B1, 'patch': action.params}]), action.done()))
        clock.now = 1
        src.commit([{**B1, 'data': {'cols': 9}}], pace=5)
        hub.say(method(2, version=r1(5)))
        self.assertEqual([m['type'] for m in hub.out], ['ack', 'tx', 'result'])
        self.assertEqual((hub.take()[1]['changes'][0]['patch'], src.paced), ({'cols': 5}, {}))
        clock.now = 5
        src.tick()
        self.assertEqual((hub.take(), src.docs[('board', 'b1')]['data']), ([], {'cols': 5}))
        self.assertIsNone(src.commit([{**B1, 'data': {'cols': 6}}], pace=5), 'the action is the doc\'s last commit')
        self.assertEqual(src.deadline(), 6)

    def test_a_commit_without_a_pace_a_gone_and_a_forget_drop_what_is_held(self):
        for drop in ('commit', 'absent', 'forget'):
            with self.subTest(drop=drop):
                src, clock, seen = make()
                Hub(src)
                src.commit([{**B1, 'data': {'cols': 4}}], pace=5)
                clock.now = 1
                src.commit([{**B1, 'data': {'cols': 9}}], pace=5)
                self.assertEqual(src.deadline(), 5)
                if drop == 'commit':
                    src.commit([{**B1, 'data': {'cols': 5}}])
                else:
                    getattr(src, drop)('board', 'b1')
                self.assertEqual((src.paced, src.deadline()), ({}, 20))
                clock.now = 5
                src.tick()
                self.assertEqual((src.ver_g, (src.docs.get(('board', 'b1')) or {}).get('data')),
                                 {'commit': (6, {'cols': 5}), 'absent': (6, None), 'forget': (5, None)}[drop])

    def test_a_held_gone_removes_the_doc_when_it_is_due(self):
        src, clock, hub = self.paced()
        clock.now = 2
        self.assertIsNone(src.commit([{**B1, 'gone': True}], pace=5))
        self.assertIn(('board', 'b1'), src.docs)
        clock.now = 5
        src.tick()
        self.assertEqual((self.data(hub), list(src.docs), hub.replayed()['violation']), ([(6, [True])], [], None))

    def test_one_call_commits_what_is_due_and_holds_the_rest_and_a_tick_commits_all_that_is_due_as_one_transaction(self):
        src, clock, hub = self.paced()
        clock.now = 1
        self.assertEqual(src.commit([{**B1, 'data': {'cols': 5}}, {**B2, 'data': {'n': 1}}], pace=5), {'owner': 'source:r1', **r1(6)})
        self.assertEqual((hub.take(), list(src.paced), src.docs[('board', 'b2')]['data']), ([], [('board', 'b1')], {'n': 1}))
        hub.say(sub(2, B2))
        hub.take()
        clock.now = 3
        src.commit([{**B2, 'data': {'n': 2}}], pace=5)
        self.assertEqual(src.deadline(), 5)
        clock.now = 5
        src.tick()
        self.assertEqual((self.data(hub), src.deadline()), ([(7, [{'cols': 5}])], 6), 'b2 is due a second later')
        clock.now = 5.5
        src.commit([{**B1, 'data': {'cols': 6}}, {**B2, 'data': {'n': 3}}], pace=5)
        clock.now = 10
        src.tick()
        self.assertEqual((self.data(hub), src.paced), ([(8, [{'n': 3}, {'cols': 6}])], {}), 'the one due first leads')

    def test_a_tick_commits_only_what_is_due_whatever_order_it_was_held_in(self):
        src, clock, hub = self.paced()
        clock.now = 2
        src.commit([{**B2, 'data': {'n': 1}}])
        clock.now = 3
        src.commit([{**B2, 'data': {'n': 2}}], pace=5)
        src.commit([{**B1, 'data': {'cols': 5}}], pace=5)
        clock.now = 5
        src.tick()
        self.assertEqual((self.data(hub), list(src.paced), src.deadline()), ([(7, [{'cols': 5}])], [('board', 'b2')], 7))

    def test_refuses_a_patch_and_a_pace_that_is_no_time_and_a_refused_call_holds_nothing(self):
        src, clock, hub = self.paced()
        clock.now = 1
        for changes, pace in (([{**B1, 'patch': {'cols': 5}}], 5), ([{**B1, 'data': {}}], -1), ([{**B1, 'data': {}}], '5'),
                              ([{**B1, 'data': {}}], True), ([{**B1, 'data': {}}], float('nan')),
                              ([{**B1, 'data': {'cols': 5}}, {**B2, 'gone': True}], 5),
                              ([{**B1, 'data': {'cols': 5}}, {**B1, 'data': {'cols': 6}}], 5)):
            with self.subTest(changes=changes, pace=pace):
                with self.assertRaises(ValueError):
                    src.commit(changes, pace=pace)
        self.assertEqual((src.paced, src.ver_g, src.docs[('board', 'b1')]['data'], hub.take()), ({}, 5, {'cols': 4}, []))

    def test_held_changes_too_large_for_one_line_are_committed_as_two_transactions(self):
        src, clock, hub = self.paced()
        src.commit([{**B2, 'data': {}}])
        clock.now = 1
        big = 'x' * (9 * 1024 * 1024)
        src.commit([{**B1, 'data': {'s': big}}, {**B2, 'data': {'s': big}}], pace=5)
        clock.now = 5
        src.tick()
        self.assertEqual((src.ver_g, src.paced, [m['ver_g'] for m in hub.take()]), (8, {}, [7]))


class Presence(unittest.TestCase):
    """Source rules 11 and 12: a viewed counts for its connection until its leaving, whatever the doc's state."""

    def test_a_viewed_for_a_doc_not_derived_yet_comes_with_the_doc(self):
        src, _, _ = make()
        hub = Hub(src)
        hub.say(sub(1, B2))
        hub.say({'type': 'viewed', **B2, **ANN})
        src.commit([{**B2, 'data': {}}])
        self.assertEqual(hub.take()[0]['changes'][0]['viewers'], ['user:ann'])
        hub.say({'type': 'leaving', **B2, **ANN})
        self.assertEqual(hub.take()[0]['changes'], [{**B2, 'viewers': None}])

    def test_a_viewed_for_a_doc_not_derived_yet_goes_with_its_connection(self):
        src, _, _ = make()
        hub = Hub(src)
        hub.say(sub(1, B2))
        hub.say({'type': 'viewed', **B2, **ANN})
        hub.conn.end()
        self.assertEqual((src.viewing, src.ver_g), ({}, 4), 'withdrawn, and no transaction for a doc the source does not hold')
        other = Hub(src)
        other.say(sub(1, B2))
        src.commit([{**B2, 'data': {}}])
        self.assertIsNone(other.take()[0]['changes'][0]['viewers'])

    def test_a_doc_made_again_still_has_its_viewers(self):
        src, _, _ = make()
        hub = Hub(src)
        hub.say(sub(1))
        hub.say({'type': 'viewed', **B1, **ANN})
        src.commit([{**B1, 'gone': True}])
        hub.take()
        src.commit([{**B1, 'data': {}}])
        change = hub.take()[0]['changes'][0]
        self.assertEqual((change['pushed'], change['viewers']), (True, ['user:ann']))

    def test_a_leaving_with_no_viewed_counts_nothing(self):
        src, _, _ = make()
        hub, other = Hub(src), Hub(src)
        for h in (hub, other):
            h.say(sub(1))
        hub.say({'type': 'leaving', **B1, **ANN})
        other.say({'type': 'viewed', **B1, **ANN})
        self.assertEqual(other.take()[-1]['changes'], [{**B1, 'viewers': ['user:ann']}])
        hub.conn.end()
        self.assertEqual(other.take(), [], 'the connection that never viewed withdraws nothing')
        self.assertEqual(src.viewing, {('board', 'b1'): {'user:ann': 1}})

    def test_two_tabs_of_one_actor_on_one_connection_are_listed_once_until_both_left(self):
        src, _, _ = make()
        hub = Hub(src)
        hub.say(sub(1))
        hub.say({'type': 'viewed', **B1, **ANN})
        hub.say({'type': 'viewed', **B1, **ANN})
        hub.say({'type': 'viewed', **B1, 'actor': 'user:bo'})
        self.assertEqual([m['changes'][0].get('viewers') for m in hub.take()[2:]], [['user:ann'], ['user:ann', 'user:bo']])
        hub.say({'type': 'leaving', **B1, **ANN})
        self.assertEqual(hub.take(), [], 'one of the two is still there')
        hub.say({'type': 'leaving', **B1, **ANN})
        self.assertEqual(hub.take()[0]['changes'], [{**B1, 'viewers': ['user:bo']}])
        watcher = Hub(src)
        watcher.say(sub(1))
        watcher.take()
        hub.say({'type': 'viewed', **B1, **ANN})
        hub.say({'type': 'viewed', **B1, **ANN})
        watcher.take()
        hub.conn.end()
        self.assertEqual([m['changes'] for m in watcher.take()], [[{**B1, 'viewers': None}]], 'the close withdraws every count at once')

    def test_one_actor_on_two_connections_is_listed_until_both_left(self):
        src, _, _ = make()
        one, two = Hub(src), Hub(src)
        for h in (one, two):
            h.say(sub(1))
            h.say({'type': 'viewed', **B1, **ANN})
        two.take()
        one.conn.end()
        self.assertEqual(two.take(), [])
        two.say({'type': 'leaving', **B1, **ANN})
        self.assertEqual(two.take()[0]['changes'], [{**B1, 'viewers': None}])

    def test_a_doc_stays_deriving_until_a_change_of_its_host_says_otherwise(self):
        src, _, _ = make()
        hub = Hub(src)
        hub.say(sub(1))
        src.commit([{**B1, 'deriving': True}])
        hub.say({'type': 'viewed', **B1, **ANN})
        self.assertEqual(hub.take()[2:], [{'type': 'tx', 'owner': 'source:r1', **r1(5), 'changes': [{**B1, 'deriving': True}]},
                                          {'type': 'tx', 'owner': 'source:r1', **r1(6), 'changes': [{**B1, 'viewers': ['user:ann'], 'deriving': True}]}])
        hub.say(sub(2, version=r1(6)))
        answer = hub.take()
        self.assertEqual((answer[0]['changes'][0]['deriving'], answer[1]), (True, {'type': 'ready', 'id': 2, 'version': r1(6)}),
                         'never unchanged for a doc being read again (rule 7)')
        src.commit([{**B1, 'patch': {'cols': 4}}])
        self.assertEqual(hub.take()[0]['changes'], [{**B1, 'patch': {'cols': 4}, 'base': 6}])
        hub.say(sub(3, version=r1(7)))
        self.assertEqual((hub.take(), hub.replayed()['violation']), ([{'type': 'ready', 'id': 3, 'version': r1(7), 'unchanged': True}], None))


class Flux(unittest.TestCase):
    def test_a_flux_stands_until_its_unflux_also_when_the_source_forgets_the_doc(self):
        src, _, _ = make()
        hub = Hub(src)
        hub.say(sub(1))
        hub.say({'type': 'flux', 'id': 2, **B1, 'field': 'cols', 'value': 9, **ANN})
        hub.say({'type': 'flux', 'id': 3, **B1, 'field': 'cols', 'value': 9, **ANN})
        self.assertEqual([m['type'] for m in hub.take()[2:]], ['tx', 'result', 'result'], 'the second changes nothing and sends no tx')
        hub.say(unsub(4))
        src.forget('board', 'b1')
        hub.say(sub(5))
        src.commit([{**B1, 'data': {}}])
        hub.say({'type': 'unflux', 'id': 6, **B1, 'field': 'cols', **ANN})
        got = hub.take()
        self.assertEqual((got[1]['changes'][0]['flux'], got[-2]['changes'], got[-1]),
                         ({'cols': {'by': 'user:ann', 'value': 9}}, [{**B1, 'flux': None}], {'type': 'result', 'id': 6}))
        self.assertEqual(src.fluxes, {})

    def test_a_flux_or_presence_leaves_an_actions_version_current(self):
        ran = []
        src, _, _ = make(on_method=lambda action: (ran.append(action.req), action.done()))
        hub = Hub(src)
        hub.say({'type': 'flux', 'id': 1, **B1, 'field': 'cols', 'value': 9, **ANN})
        hub.say({'type': 'unflux', 'id': 2, **B1, 'field': 'cols', **ANN})
        hub.say({'type': 'viewed', **B1, 'actor': 'user:bo'})
        hub.take()
        self.assertEqual(src.ver_g, 7, 'three commits of flux and presence')
        hub.say(method(3, version=r1(4)))
        self.assertEqual((hub.take()[-1], ran), ({'type': 'result', 'id': 3, 'versions': []}, ['t1.1']))

    def test_a_flux_for_a_doc_the_source_lacks_is_refused_and_an_unflux_still_runs(self):
        src, _, _ = make()
        hub = Hub(src)
        hub.say(sub(1))
        hub.say({'type': 'flux', 'id': 2, **B1, 'field': 'cols', 'value': 9, **ANN})
        src.commit([{**B1, 'gone': True}])
        hub.take()
        hub.say({'type': 'flux', 'id': 3, **B1, 'field': 'name', 'value': 1, **ANN})
        hub.say({'type': 'unflux', 'id': 4, **B1, 'field': 'cols', **ANN})
        self.assertEqual(hub.take(), [{'type': 'result', 'id': 3, 'error': {'class': 'not_found', 'why': 'no board b1'}},
                                      {'type': 'result', 'id': 4}])
        self.assertEqual((src.fluxes, src.ver_g), ({}, 6))

    def test_a_flux_that_would_not_fit_its_docs_line_is_refused(self):
        src, _, _ = make()
        hub = Hub(src)
        hub.say({'type': 'flux', 'id': 1, **B1, 'field': 'cols', 'value': 'x' * source.FLUX_LIMIT, **ANN})
        self.assertEqual((hub.take()[0]['error']['class'], src.fluxes), ('denied', {}))


class Actions(unittest.TestCase):
    """Wire rules 10, 11 and 16 on this hop: the record is kept per actor and req, with the host's own store behind it."""

    def test_answering_an_action_reads_its_commit_under_the_lock(self):
        for refuse in (False, True):
            with self.subTest(refuse=refuse):
                actions = []
                src, _, _ = make(on_method=actions.append)
                hub = Hub(src)
                hub.say(method(1))
                hub.take()
                action = actions[0]
                entry, entered = src._entry, threading.Event()

                class ObservedEntry:
                    def __enter__(self):
                        entered.set()
                        return entry.__enter__()

                    def __exit__(self, *exc):
                        return entry.__exit__(*exc)

                src._entry = ObservedEntry()
                with ThreadPoolExecutor() as worker:
                    with src.lock:
                        answering = worker.submit(action.refuse, 'denied') if refuse else worker.submit(action.done)
                        self.assertTrue(entered.wait(5))
                        version = action.commit([{**B1, 'patch': {'cols': 5}}])
                    if refuse:
                        with self.assertRaisesRegex(RuntimeError, 'committed and cannot be refused'):
                            answering.result(5)
                        action.done()
                    else:
                        answering.result(5)
                self.assertEqual(hub.take(), [{'type': 'result', 'id': 1, 'versions': [version]}])

    def test_the_tx_of_an_action_reaches_a_subscriber_before_its_result(self):
        def run(action):
            self.assertEqual((action.actor, action.req, action.name, action.kind, action.key, action.params, action.version,
                              action.dry_run), ('user:ann', 't1.1', 'set', 'board', 'b1', {'cols': 5}, r1(4), False))
            first = action.commit([{**B1, 'patch': action.params}])
            self.assertIsNone(action.commit([]), 'no changes: no transaction, and the version stands')
            first['ver_g'] = 99  # the host's copy
            action.done(0)

        src, _, _ = make(on_method=run)
        hub = Hub(src)
        hub.say(sub(1))
        hub.take()
        hub.say(method(2, version=r1(4)))
        self.assertEqual(hub.take(), [{'type': 'ack', 'id': 2},
                                      {'type': 'tx', 'owner': 'source:r1', **r1(5), 'changes': [{**B1, 'patch': {'cols': 5}, 'base': 4, 'by': 'user:ann'}]},
                                      {'type': 'result', 'id': 2, 'result': 0, 'versions': [{'owner': 'source:r1', **r1(5)}]}])

    def test_an_action_answered_later_answers_every_method_sent_for_it_while_it_runs(self):
        running = []
        src, _, _ = make(on_method=running.append)
        hub = Hub(src)
        hub.say(method(1))
        self.assertEqual(hub.types(), ['ack'])
        hub.conn.end()
        again, third = Hub(src), Hub(src)
        again.say(method(2))
        third.say(method(7))
        self.assertEqual((again.types(), third.types(), len(running)), (['ack'], ['ack'], 1))
        running[0].commit([{**B1, 'patch': running[0].params}])
        running[0].done({'ok': True})
        answer = {'type': 'result', 'result': {'ok': True}, 'versions': [{'owner': 'source:r1', **r1(5)}]}
        self.assertEqual((again.take(), third.take()), ([{**answer, 'id': 2}], [{**answer, 'id': 7}]))
        self.assertEqual(hub.take(), [], 'nothing for the connection that closed')
        with self.assertRaises(RuntimeError):
            running[0].done()

    def test_the_record_outlives_the_source_when_the_host_keeps_it(self):
        record, ran = {}, []

        def run(action):
            ran.append(action.req)
            action.commit([{**B1, 'patch': action.params}])
            action.done()

        src, _, _ = make(record=record, on_method=run)
        hub = Hub(src)
        hub.say(method(1))
        first = hub.take()[-1]
        later, _, _ = make(record=record, on_method=run)
        hub = Hub(later)
        hub.say(method(1))
        self.assertEqual((hub.take()[-1], ran), (first, ['t1.1']))
        hub.say(method(2, actor='user:bo'))  # the same req from another actor is another action (source rule 5)
        self.assertEqual(ran, ['t1.1', 't1.1'])

    def test_a_refused_action_and_a_dry_run_record_nothing_so_each_runs_again(self):
        ran = []

        def run(action):
            ran.append(action.dry_run)
            if action.dry_run:
                return action.done()
            raise source.Refusal('denied', 'not yours')

        record = {}
        src, _, _ = make(record=record, on_method=run)
        hub = Hub(src)
        hub.say(method(1))
        hub.say(method(2))
        self.assertEqual([m.get('error') for m in hub.take()], [None, {'class': 'denied', 'why': 'not yours'}] * 2)
        hub.say(method(3, req='t1.2', params={'dry_run': True}))
        self.assertEqual((hub.take()[-1], record, ran), ({'type': 'result', 'id': 3, 'versions': []}, {}, [False, False, True]))
        hub.say(method(4, req='t1.3', params={'dry_run': 'yes'}))  # only true is a dry run
        self.assertEqual(ran[-1], False)
        for cls, why in (('forbidden', ''), ('denied', None)):
            with self.assertRaises(ValueError):
                source.Refusal(cls, why)

    def test_a_version_the_doc_no_longer_has_is_refused_and_the_host_is_not_called(self):
        ran = []
        src, _, _ = make(on_method=lambda action: (ran.append(action.req), action.done()))
        hub = Hub(src)
        src.commit([{**B1, 'patch': {'name': 'Renamed'}}])  # another actor's change: the doc is at ver_g 5
        hub.say(method(1, version=r1(4)))
        hub.say(method(2, req='t1.2', version={'ver_base': 'r1-0', 'ver_g': 9}))  # decided before this start
        hub.say(method(3, req='t1.3', version=r1(4), params={'dry_run': True}))
        hub.say(method(4, req='t1.4', **B2, version={'ver_base': 'r1-0', 'ver_g': 1}))  # a doc the library does not hold
        stale = {'class': 'denied', 'why': 'stale version'}
        self.assertEqual(hub.take(), [m for i in (1, 2, 3, 4) for m in ({'type': 'ack', 'id': i}, {'type': 'result', 'id': i, 'error': stale})])
        self.assertEqual((ran, src.ver_g), ([], 5))
        hub.say(method(5, version=r1(5)))  # the refusal recorded nothing: the same req runs once its version is the doc's
        self.assertEqual((hub.take()[-1], ran), ({'type': 'result', 'id': 5, 'versions': []}, ['t1.1']))
        self.assertEqual((hub.code(), hub.replayed()['violation']), (None, None))

    def test_a_version_the_doc_has_no_version_and_a_doc_the_library_does_not_hold_reach_the_host(self):
        ran = []
        src, _, _ = make(on_method=lambda action: (ran.append((action.key, action.version)), action.done()))
        hub = Hub(src)
        hub.say(method(1, version=r1(4)))
        hub.say(method(2, req='t1.2'))
        hub.say(method(3, req='t1.3', **B2, version=r1(1)))  # nothing to compare its ver_g with: the host decides
        self.assertEqual([m.get('error') for m in hub.take()], [None] * 6)
        self.assertEqual(ran, [('b1', r1(4)), ('b1', None), ('b2', r1(1))])

    def test_an_action_that_ran_is_answered_from_the_record_also_when_its_version_is_stale_by_then(self):
        ran = []

        def run(action):
            ran.append(action.req)
            action.commit([{**B1, 'patch': action.params}])
            action.done()

        src, _, _ = make(on_method=run)
        hub = Hub(src)
        hub.say(method(1, version=r1(4)))
        first = hub.take()[-1]
        self.assertEqual(first, {'type': 'result', 'id': 1, 'versions': [{'owner': 'source:r1', **r1(5)}]})
        hub.say(method(2, version=r1(4)))  # sent again after a lost answer: the doc is at 5 because this action ran
        self.assertEqual((hub.take()[-1], ran), ({**first, 'id': 2}, ['t1.1']))
        hub.say(method(3, req='t1.2', version=r1(4)))  # another action decided on the old doc
        self.assertEqual((hub.take()[-1]['error'], ran), ({'class': 'denied', 'why': 'stale version'}, ['t1.1']))

    def test_a_doc_an_action_makes_names_its_actor_where_a_sub_waited_for_it_and_not_on_a_later_sub(self):
        def run(action):
            action.commit([{**B2, 'data': action.params}])
            action.done()

        src, _, _ = make(on_method=run)
        hub = Hub(src)
        hub.say(sub(1, B2))  # stays open: the source has not made the doc
        hub.say(method(2, **B2))
        out = hub.take()
        self.assertEqual([m['type'] for m in out], ['ack', 'tx', 'ready', 'result'])
        self.assertEqual((out[1]['changes'][0]['by'], out[1]['changes'][0]['data']), ('user:ann', {'cols': 5}))
        hub.say(unsub(3, B2))
        hub.say(sub(4, B2))
        self.assertNotIn('by', hub.take()[1]['changes'][0], 'a doc sent whole later names no actor')
        self.assertIsNone(hub.replayed()['violation'])

    def test_an_action_nobody_runs_or_whose_host_code_fails_is_answered_with_an_error(self):
        src, _, _ = make()
        hub = Hub(src)
        hub.say(method(1))
        self.assertEqual(hub.take()[-1]['error']['class'], 'not_found')
        src.on_method = lambda action: 1 / 0
        hub.say(method(2, req='t1.2'))
        self.assertEqual(hub.take()[-1]['error']['class'], 'internal')

        def answers_then_fails(action):
            action.done()
            raise KeyError('after the answer')

        src.on_method = answers_then_fails
        with self.assertRaises(KeyError):
            hub.say(method(3, req='t1.3'))
        self.assertEqual(hub.take()[-1], {'type': 'result', 'id': 3, 'versions': []})
        with self.assertRaises(ValueError):
            source.Action(src, None, method(4)).refuse('forbidden')

    def test_a_result_too_deep_to_send_leaves_the_action_open(self):
        kept = []
        src, _, _ = make(on_method=kept.append)
        hub = Hub(src)
        hub.say(method(1))
        with self.assertRaises(ValueError):
            kept[0].done(nearly_too_deep())
        self.assertFalse(src.record)
        kept[0].done(1)
        self.assertEqual(hub.take()[-1]['result'], 1)

    def test_a_result_that_fits_alone_but_not_in_its_line_leaves_the_action_open(self):
        kept, saved = [], []
        src, _, _ = make(record={}, on_method=kept.append)
        hub = Hub(src)
        hub.say(method(1))
        for result in ('x' * (source.MAX_LINE - 30), 'é' * ((source.MAX_LINE - 30) // 6)):
            for save in (None, lambda key, answer: saved.append(key)):
                with self.subTest(result=result[0], save=bool(save)), self.assertRaises(ValueError):
                    kept[0].done(result, save=save)
        self.assertEqual((src.record, saved, kept[0].answered, hub.types()), ({}, [], False, ['ack']))
        kept[0].done(1)
        self.assertEqual(hub.take()[-1]['result'], 1)

    def test_a_result_that_is_not_json_or_a_record_that_cannot_be_written_leaves_the_action_to_answer_again(self):
        class Store(dict):
            broken = True

            def __setitem__(self, key, value):
                if self.broken:
                    raise OSError('disk full')
                super().__setitem__(key, value)

        kept = []
        record = Store()
        src, _, _ = make(record=record, on_method=kept.append)
        hub = Hub(src)
        hub.say(method(1))
        with self.assertRaises(ValueError):
            kept[0].done({'at': object()})
        with self.assertRaises(OSError):
            kept[0].done({'at': 1})
        self.assertEqual((dict(record), kept[0].answered, hub.types()), ({}, False, ['ack']))
        record.broken = False
        kept[0].done({'at': 1})
        self.assertEqual((hub.take()[-1]['result'], list(record)), ({'at': 1}, [('user:ann', 't1.1')]))

    def test_an_action_sent_again_after_ten_thousand_other_answers_gets_its_first_answer(self):
        """A tab sends an unanswered action again however long it was away, so no number of later answers drops one."""
        for version in (None, r1(4)):
            with self.subTest(version=version):
                ran = []

                def run(action):
                    ran.append(action.name)
                    if action.name != 'inc':
                        return action.done()
                    n = src.docs[source.doc_id('board', 'b1')]['data']['n'] + 1
                    action.commit([{**B1, 'patch': {'n': n}}])
                    action.done(n)

                src, _, _ = make(docs=[{**B1, 'data': {'n': 4}}], on_method=run)
                hub = Hub(src)
                hub.say(method(1, name='inc', version=version))
                first = hub.take()[-1]
                self.assertEqual(first, {'type': 'result', 'id': 1, 'result': 5, 'versions': [{'owner': 'source:r1', **r1(5)}]})
                for n in range(10_000):  # past `Hub.say`, which reads every earlier step
                    hub.conn.receive(replay.to_line(method(2 + n, req=f't2.{n}', actor='user:bob', name='note')))
                hub.take()
                hub.say(method(20_000, name='inc', version=version))
                n = src.docs[source.doc_id('board', 'b1')]['data']['n']
                self.assertEqual((hub.take()[-1], ran.count('inc'), n), ({**first, 'id': 20_000}, 1, 5))
        self.assertEqual(list(make(on_method=lambda a: a.done())[0].record), [])


class Stopping(unittest.TestCase):
    """Source rules 18 and 26 and wire rule 13."""

    def test_answers_what_is_open_refuses_what_comes_after_and_welcomes_no_one(self):
        src, _, _ = make()
        hub = Hub(src)
        hub.say(sub(1, B2))
        hub.say(sub(2))
        hub.say({'type': 'viewed', **B1, **ANN})
        hub.take()
        src.stop()
        src.stop()
        self.assertEqual((hub.types(), hub.ended), (['offline'], False))
        for late in ({'type': 'sub', 'id': 3, 'kind': 'board', 'key': 'b3'}, method(4),
                     {'type': 'flux', 'id': 5, **B1, 'field': 'cols', 'value': 1, **ANN}, {'type': 'leaving', **B1, **ANN},
                     {'type': 'viewed', **B1, 'actor': 'user:bo'}):
            hub.say(late, crossed=True)
        # The leaving still runs: it takes back the count of the viewed before it. The late viewed is not counted.
        left = {'type': 'tx', 'owner': 'source:r1', **r1(6), 'changes': [{**B1, 'viewers': None}]}
        self.assertEqual(hub.take(), [{'type': 'nosub', 'id': 3, 'error': OFFLINE}, {'type': 'ack', 'id': 4},
                                      {'type': 'result', 'id': 4, 'error': OFFLINE}, {'type': 'result', 'id': 5, 'error': OFFLINE}, left])
        self.assertEqual(src.viewing, {})
        hub.say(unsub(6), crossed=True)
        self.assertEqual(hub.take(), [{'type': 'ready', 'id': 6}], 'an unsub still runs')
        src.commit([{**B2, 'data': {}}])
        self.assertEqual((hub.types(), hub.ended, src.conns), (['tx', 'ready'], True, []))
        with self.assertRaises(RuntimeError):
            src.connect()
        self.assertIsNone(hub.replayed()['violation'])

    def test_a_source_with_no_connection_stops_at_once(self):
        src, _, _ = make()
        src.stop()
        self.assertEqual((src.stopped, src.conns, src.deadline()), (True, [], None))

    def test_a_sub_that_arrives_after_offline_is_refused_behind_the_open_sub_of_its_doc(self):
        src, _, _ = make()
        hub = Hub(src)
        hub.say(sub(1, B2))
        src.stop()
        hub.say(sub(2, B2, version=r1(3)), crossed=True)
        self.assertEqual(hub.types(), ['offline'], 'not refused ahead of the sub before it')
        src.commit([{**B2, 'data': {}}])
        self.assertEqual(hub.take()[-1], {'type': 'nosub', 'id': 2, 'error': OFFLINE})
        # The hub sent its second sub before it read offline: that is the order the steps hold, and the replayer's.
        self.assertEqual([s['msg']['type'] for s in hub.steps[3:6]], ['sub', 'sub', 'offline'])
        self.assertEqual((hub.replayed()['violation'], hub.ended), (None, True))

    def test_a_resume_refused_after_offline_ends_its_docs_request(self):
        src, _, seen = make()
        hub = Hub(src)
        hub.say(sub(1))
        hub.say(sub(2, B2))  # open, so the connection stays
        src.stop()
        hub.say(sub(3, version=r1(4)), crossed=True)
        self.assertEqual((hub.conn.subs, seen[-1]), (set(), ('unwanted', 'board', 'b1')), 'the subscription ends with the request')
        src.commit([{**B1, 'gone': True}])
        src.commit([{**B1, 'data': {}}])
        self.assertEqual([m['type'] for m in hub.take()[2:]], ['offline', 'nosub'], 'no change of a doc the host was told is unwanted')
        self.assertEqual((hub.replayed()['violation'], hub.ended), (None, False))

    def test_sends_no_request_of_its_own_on_the_connection_it_said_offline_on_and_takes_what_the_hub_still_answers(self):
        src, hub, read = reading()
        other = src.read('job', 'j2')  # id 2, open when the source stops
        hub.say(sub(1, B2))  # keeps the connection open after offline
        hub.take()
        src.stop()
        hub.say(depot(9, {'patch': {'tries': 2}, 'base': 8}))  # off its base: no resume goes out here
        later = src.read('job', 'j3')
        src.act('job', 'j1', 'set', {})
        read.release()
        other.release()
        later.release()
        hub.say(depot(7, {'data': {}}, J2))
        hub.say({'type': 'ready', 'id': 2, 'version': at(7)})
        hub.say(depot(10, {'data': {'tries': 3}}))
        self.assertEqual((hub.types(), hub.code(), hub.ended), (['offline'], None, False))
        self.assertEqual([a['name'] for a in src.unanswered()], ['set'])
        src.commit([{**B2, 'data': {}}])
        self.assertEqual((hub.types(), hub.ended, hub.replayed()['violation']), (['tx', 'ready'], True, None))

    def test_stays_until_its_own_action_is_answered(self):
        src, hub, read = reading()
        results = []
        src.act('job', 'j1', 'set', {}, on_result=results.append)
        hub.say({'type': 'ack', 'id': 2})
        src.stop()
        self.assertEqual((hub.types(), hub.ended), (['method', 'offline'], False))
        hub.say({'type': 'result', 'id': 2, 'versions': []})
        self.assertEqual((results, hub.ended, src.unanswered()), ([{'versions': []}], True, []))

    def test_params_that_fit_alone_but_not_in_their_line_are_not_sent(self):
        src, hub, read = reading()
        for text in ('x' * (source.MAX_LINE - 30), 'é' * ((source.MAX_LINE - 30) // 6)):
            with self.subTest(text=text[0]), self.assertRaises(ValueError):
                src.act('job', 'j1', 'set', {'a': text})
        self.assertEqual((src.unanswered(), hub.types(), hub.ended), ([], [], False))
        self.assertEqual(src.act('job', 'j1', 'set', {}), 'r1.1')

    def test_with_two_connections_resumes_nothing_on_the_one_that_ends_later(self):
        src, hub, read = reading()
        other = Hub(src)
        other.say(sub(1, B2))
        other.take()
        src.stop()
        self.assertEqual((hub.types(), hub.ended, other.types(), other.ended), (['offline'], True, ['offline'], False))

    def test_an_action_left_unanswered_goes_to_the_successor_under_its_req(self):
        src, hub, read = reading()
        src.act('job', 'j1', 'set', {'state': 'claimed'})
        src.stop()
        hub.conn.end()
        left = src.unanswered()
        self.assertEqual(left, [{'req': 'r1.1', 'kind': 'job', 'key': 'j1', 'name': 'set', 'params': {'state': 'claimed'}, 'version': at(7)}])
        successor = source.Source('source:r1', build='s', start='r2')
        again = Hub(successor)
        for a in left:
            successor.act(a['kind'], a['key'], a['name'], a['params'], version=a['version'], req=a['req'])
        successor.act('job', 'j1', 'set', {})
        self.assertEqual([(m['id'], m['req']) for m in again.take()], [(1, 'r1.1'), (2, 'r2.1')])


def depot(ver_g, change, doc=J1, owner='depot', ver_base='nx-a'):
    return {'type': 'tx', 'owner': owner, 'ver_base': ver_base, 'ver_g': ver_g, 'changes': [{**doc, **change}]}


def at(ver_g):
    return {'ver_base': 'nx-a', 'ver_g': ver_g}


def reading(**options):
    """A source that reads job/j1 at version 7 over one hub, answered."""
    src, clock, _ = make(**options)
    hub = Hub(src)
    read = src.read('job', 'j1')
    hub.say(depot(7, {'data': {'tries': 0}}))
    hub.say({'type': 'ready', 'id': 1, 'version': at(7)})
    hub.take()
    return src, hub, read


class Reading(unittest.TestCase):
    """source.md, A source that reads."""

    def test_one_sub_for_any_number_of_holds_and_one_unsub_after_the_last(self):
        src, _, _ = make()
        hub = Hub(src)
        heard = []
        one = src.read('job', 'j1', lambda read: heard.append(read.doc['data']))
        two = src.read('job', 'j1')
        self.assertEqual((hub.take(), one.doc), ([{'type': 'sub', 'id': 1, **J1}], None))
        hub.say(depot(7, {'data': {'state': 'queued'}}))
        hub.say({'type': 'ready', 'id': 1, 'version': at(7)})
        hub.say(depot(8, {'patch': {'state': 'running'}, 'base': 7, 'lock': {'why': 'gate'}}))
        self.assertEqual(heard, [{'state': 'queued'}, {'state': 'queued'}, {'state': 'running'}], 'at the tx, at its ready, at the change')
        self.assertEqual((two.doc['version'], two.doc['owner'], two.doc['cached'], two.doc['lock']), (at(8), 'depot', False, {'why': 'gate'}))
        two.doc['data']['state'] = 'mine'
        self.assertEqual(two.doc['data'], {'state': 'running'}, 'what a hold hands out is a copy')
        one.release()
        self.assertEqual((hub.take(), one.doc), ([], None))
        two.release()
        two.release()
        self.assertEqual(hub.take(), [{'type': 'unsub', 'id': 2, **J1}])
        self.assertIsNone(two.doc)
        hub.say(depot(9, {'patch': {'state': 'done'}, 'base': 8}))  # sent before the hub read the unsub
        hub.say({'type': 'ready', 'id': 2})
        self.assertEqual((hub.code(), src.read_docs, src.asked), (None, {}, {}))
        hub.say(depot(10, {'patch': {'state': 'gone'}, 'base': 9}))
        self.assertEqual(hub.code(), 'unsubscribed_change')

    def test_what_a_hold_shows_of_a_doc_that_goes_and_is_made_again(self):
        src, hub, read = reading()
        hub.say(depot(8, {'gone': True}))
        self.assertEqual((read.doc['gone'], read.doc['data'], read.doc['version'], hub.conn.read_subs), (True, {'tries': 0}, at(8), set()))
        hub.say(depot(9, {'data': {'tries': 5}, 'pushed': True, 'deriving': True, 'by': 'user:bo', 'viewers': ['user:bo'],
                          'flux': None, 'lock': None, 'not_live': {'why': 'x'}, 'members': []}))
        d = read.doc
        self.assertEqual((d['gone'], d['data'], d['deriving'], d['by'], d['viewers'], d['not_live'], d['members'], hub.code()),
                         (False, {'tries': 5}, True, 'user:bo', ['user:bo'], {'why': 'x'}, [], None))
        hub.say(depot(10, {'patch': {}, 'base': 9}))
        self.assertEqual((read.doc['deriving'], hub.replayed()['violation']), (False, None))

    def test_resumes_a_doc_whose_patch_is_off_its_base_and_takes_nothing_but_the_doc_whole_until_then(self):
        src, hub, read = reading()
        hub.say(depot(9, {'patch': {'tries': 2}, 'base': 8}))
        self.assertEqual(hub.take(), [{'type': 'sub', 'id': 2, **J1, 'version': at(7)}])
        hub.say(depot(10, {'lock': {'why': 'gate'}}))  # would move the version past the answer to the resume
        hub.say(depot(11, {'patch': {'tries': 3}, 'base': 10}))
        self.assertEqual((hub.take(), read.doc['data'], read.doc['version'], read.doc['lock']), ([], {'tries': 0}, at(7), None))
        hub.say(depot(10, {'data': {'tries': 2}, 'lock': {'why': 'gate'}}))
        hub.say({'type': 'ready', 'id': 2, 'version': at(10)})
        hub.say(depot(11, {'patch': {'tries': 3}, 'base': 10}))
        self.assertEqual((read.doc['data'], read.doc['lock'], hub.code(), hub.take()), ({'tries': 3}, {'why': 'gate'}, None, []))

    def test_an_owner_that_cannot_read_a_doc_it_reads_leaves_what_it_holds_unconfirmed(self):
        src, hub, read = reading()
        hub.conn.end()
        again = Hub(src)
        sub = again.take()[0]
        again.say({'type': 'tx', 'owner': 'depot', 'ver_base': 'd2', 'ver_g': 1,
                   'changes': [{**J1, 'not_live': {'why': 'away'}}]})
        again.say({'type': 'ready', 'id': sub['id']})
        self.assertEqual((again.code(), read.doc['data'], read.doc['version'], read.doc['cached'], read.doc['not_live']),
                         (None, {'tries': 0}, at(7), True, {'why': 'away'}))

    def test_a_resume_answered_unchanged_lets_later_patches_apply_again(self):
        src, hub, read = reading()
        hub.say(depot(9, {'patch': {'tries': 2}, 'base': 8}))
        hub.say({'type': 'ready', 'id': 2, 'version': at(7), 'unchanged': True})
        hub.say(depot(10, {'patch': {'tries': 1}, 'base': 7}))
        self.assertEqual((read.doc['data'], read.doc['version'], hub.code()), ({'tries': 1}, at(10), None))

    def test_a_tx_found_lost_while_the_docs_sub_is_still_open_is_resumed_when_that_sub_is_answered(self):
        src, _, _ = make()
        hub = Hub(src)
        read = src.read('job', 'j1')
        hub.say(depot(7, {'data': {'tries': 0}}))
        hub.say(depot(9, {'patch': {'tries': 2}, 'base': 8}))  # between the answering tx and its ready
        self.assertEqual(hub.types(), ['sub'], 'one sub of the doc is open: no second one yet')
        hub.say({'type': 'ready', 'id': 1, 'version': at(7)})
        self.assertEqual(hub.take(), [{'type': 'sub', 'id': 2, **J1, 'version': at(7)}])
        hub.say(depot(9, {'data': {'tries': 2}}))
        hub.say({'type': 'ready', 'id': 2, 'version': at(9)})
        self.assertEqual((read.doc['data'], src.behind, hub.replayed()['violation']), ({'tries': 2}, set(), None))

    def test_a_tx_at_or_below_the_version_held_changes_no_data(self):
        src, hub, read = reading()
        hub.say(depot(6, {'data': {'tries': 9}}))
        hub.say(depot(7, {'patch': {'tries': 9}, 'base': 6}))
        hub.say(depot(7, {'data': {'tries': 9}, 'deriving': True}))  # whole at exactly the version held: only the mark
        self.assertEqual((read.doc['data'], read.doc['version'], read.doc['deriving']), ({'tries': 0}, at(7), True))

    def test_a_doc_sent_whole_at_the_version_held_tells_its_holds_when_it_changes_the_deriving_mark(self):
        src, hub, read = reading()
        heard = []
        src.read('job', 'j1', lambda read: heard.append(read.doc['deriving']))
        hub.say(depot(7, {'data': {'tries': 0}, 'deriving': True}))
        self.assertEqual(heard, [True], 'told at the tx that set the mark, not at a later ready')
        hub.say(depot(7, {'data': {'tries': 0}, 'deriving': True}))
        self.assertEqual(heard, [True], 'the same mark again changes nothing')
        hub.say(depot(7, {'data': {'tries': 0}}))
        self.assertEqual((heard, hub.code(), hub.take()), ([True, False], None, []))

    def test_a_sub_answered_not_found_leaves_nothing_of_an_earlier_subscription_of_its_connection(self):
        src, hub, read = reading()
        read.release()  # id 2
        again = src.read('job', 'j1')  # id 3
        hub.take()
        hub.say(depot(8, {'data': {'tries': 1}}))  # of the first subscription: the hub had not read the unsub yet
        self.assertEqual(again.doc['version'], at(8))
        hub.say({'type': 'ready', 'id': 2})
        hub.say({'type': 'nosub', 'id': 3, 'error': {'class': 'not_found', 'why': 'no job j1'}})
        d = again.doc
        self.assertEqual((d['data'], d['version'], d['owner'], d['error']['class'], hub.conn.read_subs, hub.code()),
                         (None, None, None, 'not_found', set(), None))
        hub.say(depot(9, {'data': {'tries': 2}, 'pushed': True}))  # the request stands: the doc is pushed when it is made
        self.assertEqual((again.doc['data'], again.doc['error'], hub.conn.read_subs, hub.code()), ({'tries': 2}, None, {('job', 'j1')}, None))

    def test_a_resume_answered_not_found_ends_the_subscription_it_resumed(self):
        src, hub, read = reading()
        hub.say(depot(9, {'patch': {}, 'base': 8}))  # off its base: the doc is resumed, id 2, on the connection that subscribes it
        hub.say({'type': 'nosub', 'id': 2, 'error': {'class': 'not_found', 'why': 'no job j1'}})
        self.assertEqual((read.doc['version'], read.doc['error']['class'], hub.conn.read_subs, hub.code()), (None, 'not_found', set(), None))

    def test_an_action_a_hook_asks_for_while_a_connection_closes_goes_out_behind_the_actions_sent_again(self):
        src, _, _ = make()
        old = Hub(src)
        new = Hub(src)
        new.say(sub(1, B2))
        new.say(unsub(2, B2))  # behind an open sub: the close of this connection leaves the doc unwanted at once
        src.act('job', 'j1', 'set', {'n': 1})
        src.on_unwanted = lambda kind, key: src.act('job', 'j1', 'set', {'n': 2})
        self.assertEqual((new.types(), old.take()), (['method'], []))
        new.conn.end()
        self.assertEqual([(m['req'], m['params']) for m in old.take()], [('r1.1', {'n': 1}), ('r1.2', {'n': 2})])
        self.assertEqual((src.resend, [a['req'] for a in src.unanswered()]), ([], ['r1.1', 'r1.2']))

    def test_a_new_hold_asks_again_for_a_doc_refused_for_now_and_not_for_one_refused_for_good(self):
        for cls, asked in (('transient', [{'type': 'sub', 'id': 2, **J1}]), ('denied', [])):
            with self.subTest(cls):
                src, _, _ = make()
                hub = Hub(src)
                heard = []
                first = src.read('job', 'j1', lambda read: heard.append(read.doc['error']))
                hub.say({'type': 'nosub', 'id': 1, 'error': {'class': cls, 'why': 'later'}})
                hub.take()
                second = src.read('job', 'j1')
                self.assertEqual((hub.take(), first.held, hub.code()), (asked, True, None))
                self.assertEqual(src.read('job', 'j1') and hub.take(), [], 'one sub of the doc is open: a third hold asks nothing')
                if asked:
                    hub.say(depot(7, {'data': {'tries': 0}}))
                    hub.say({'type': 'ready', 'id': 2, 'version': at(7)})
                    self.assertEqual((first.doc['data'], second.doc['error'], heard[-1], hub.replayed()['violation']),
                                     ({'tries': 0}, None, None, None))

    def test_an_owner_that_starts_again_leaves_its_docs_unconfirmed_until_each_is_sent_again(self):
        src, hub, read = reading()
        heard = []
        other = src.read('job', 'j2', lambda r: heard.append(r.doc['cached']))
        tree = src.read('tree', 't1')
        hub.say(depot(7, {'data': {}}, J2))
        hub.say({'type': 'ready', 'id': 2, 'version': at(7)})
        hub.say(depot(3, {'data': {}}, {'kind': 'tree', 'key': 't1'}, owner='source:r2', ver_base='r2-a'))
        hub.say({'type': 'ready', 'id': 3, 'version': {'ver_base': 'r2-a', 'ver_g': 3}})
        hub.take()
        del heard[:]
        hub.say(depot(1, {'data': {'tries': 0}}, ver_base='nx-b'))
        self.assertEqual((read.doc['cached'], read.doc['version'], other.doc['cached'], tree.doc['cached'], heard),
                         (False, {'ver_base': 'nx-b', 'ver_g': 1}, True, False, [True]))
        hub.say(depot(2, {'patch': {'n': 1}, 'base': 7}, J2, ver_base='nx-b'))  # its whole resend was lost: rule 3
        self.assertEqual(hub.take(), [{'type': 'sub', 'id': 4, **J2, 'version': at(7)}])
        hub.say(depot(2, {'lock': {'why': 'x'}}, J2, ver_base='nx-b'))
        self.assertEqual((other.doc['version'], other.doc['lock'], hub.replayed()['violation']), (at(7), None, None))

    def test_an_owner_restart_does_not_cache_gone_or_never_sent_docs(self):
        src, hub, _ = reading()
        gone = src.read('job', 'j2')
        unread = src.read('job', 'j3')
        j3 = {'kind': 'job', 'key': 'j3'}
        hub.say(depot(7, {'data': {}}, J2))
        hub.say({'type': 'ready', 'id': 2, 'version': at(7)})
        hub.say(depot(8, {'gone': True}, J2))
        hub.say(depot(9, {'not_live': {'why': 'away'}}, j3))
        hub.say({'type': 'ready', 'id': 3})

        hub.say(depot(1, {'data': {'tries': 0}}, ver_base='nx-b'))

        self.assertEqual((gone.doc['gone'], unread.doc['version'], hub.code()), (True, None, None))
        self.assertEqual((gone.doc['cached'], unread.doc['cached']), (False, False))

    def test_a_late_tx_under_an_owners_old_start_on_another_connection_unconfirms_nothing(self):
        src, hub, read = reading()
        new = Hub(src)
        hub.conn.end()
        new.say(depot(1, {'data': {'tries': 1}}, ver_base='nx-b'))
        new.say({'type': 'ready', 'id': 2, 'version': {'ver_base': 'nx-b', 'ver_g': 1}})
        old = Hub(src)  # a second hub connection, which never fed this doc
        other = src.read('job', 'j2')
        self.assertEqual(old.types(), ['sub'])
        old.say(depot(8, {'data': {}}, J2))
        old.say({'type': 'ready', 'id': 3, 'version': at(8)})
        self.assertEqual((read.doc['cached'], read.doc['version']['ver_base'], other.doc['cached']), (False, 'nx-b', False))

    def test_a_read_asked_of_a_proto_1_hub_goes_out_on_the_next_connection_that_speaks_2(self):
        src, _, _ = make()
        old = Hub(src, proto=1)
        read = src.read('job', 'j1')
        results = []
        params = {'state': 'claimed'}
        self.assertEqual(src.act('job', 'j1', 'set', params, on_result=results.append), 'r1.1')
        self.assertEqual(src.act('job', 'j1', 'set'), 'r1.2')
        params['state'] = 'changed by the host afterwards'
        self.assertEqual((old.take(), read.doc, src.reads_actor), ([], None, None))
        old.conn.end()
        new = Hub(src)
        self.assertEqual(new.take(), [
            {'type': 'sub', 'id': 1, **J1},
            {'type': 'method', 'id': 2, 'req': 'r1.1', 'name': 'set', **J1, 'params': {'state': 'claimed'}, 'version': None},
            {'type': 'method', 'id': 3, 'req': 'r1.2', 'name': 'set', **J1, 'params': {}, 'version': None}])
        new.say({'type': 'ack', 'id': 2})
        new.say({'type': 'result', 'id': 2, 'versions': []})
        self.assertEqual((results, src.reads_actor), ([{'versions': []}], 'source:r1'))
        with self.assertRaises(ValueError):
            src.act('job', 'j1', 'set', ['not an object'])
        self.assertEqual(src.act('job', 'j1', 'set', version=at(3)), 'r1.3', 'a refused act took no req')
        self.assertEqual(new.take()[-1]['version'], at(3))

    def test_its_requests_go_out_on_the_newest_connection_that_speaks_2(self):
        src, _, _ = make()
        first, second, old = Hub(src), Hub(src), Hub(src, proto=1)
        src.read('job', 'j1')
        src.act('job', 'j1', 'set')
        self.assertEqual((first.types(), second.types(), old.types()), ([], ['sub', 'method'], []))

    def test_a_doc_is_cached_before_an_unwanted_hook_connects_the_next_hub(self):
        src, hub, read = reading()
        hub.say(sub(1, B2))
        hub.say(unsub(2, B2))
        seen = []

        def reconnect(kind, key):
            seen.append((read.doc['cached'], Hub(src)))

        src.on_unwanted = reconnect
        hub.conn.end()
        [(cached, again)] = seen
        welcome, resume = again.take()
        self.assertEqual(welcome['type'], 'welcome')
        self.assertEqual(resume, {'type': 'sub', 'id': 2, **J1, 'version': at(7)})
        self.assertTrue(cached)
        self.assertTrue(read.doc['cached'])
        again.say({'type': 'ready', 'id': 2, 'version': at(7), 'unchanged': True})
        self.assertFalse(read.doc['cached'])

    def test_a_doc_it_reads_is_unconfirmed_from_the_close_until_its_resume_is_answered(self):
        src, hub, read = reading()
        heard = []
        read.on_change = lambda r: heard.append(r.doc['cached'])
        gone = src.read('job', 'j2')
        hub.say(depot(7, {'data': {}}, J2))
        hub.say({'type': 'ready', 'id': 2, 'version': at(7)})
        hub.say(depot(8, {'gone': True}, J2))
        pending = src.read('job', 'j3')
        hub.say(depot(7, {'data': {'n': 1}}, {'kind': 'job', 'key': 'j3'}))  # its tx, and no ready before the close
        missing = src.read('job', 'j4')
        hub.say({'type': 'nosub', 'id': 4, 'error': {'class': 'not_found', 'why': ''}})
        hub.conn.end()
        self.assertEqual((read.doc['cached'], heard, gone.doc['cached'], pending.doc['cached'], missing.doc['cached'], src.asked),
                         (True, [True], False, True, False, {}), 'also the doc whose sub was open: no connection is there to send it again')
        again = Hub(src)
        self.assertEqual(again.take(), [{'type': 'sub', 'id': 5, **J1, 'version': at(7)}, {'type': 'sub', 'id': 6, **J2},
                                        {'type': 'sub', 'id': 7, 'kind': 'job', 'key': 'j3', 'version': at(7)},
                                        {'type': 'sub', 'id': 8, 'kind': 'job', 'key': 'j4'}],
                         'in the order first read; a doc that is gone, or never came, without a version')
        again.say({'type': 'ready', 'id': 5, 'version': at(7), 'unchanged': True})
        again.say({'type': 'nosub', 'id': 8, 'error': {'class': 'not_found', 'why': ''}})
        self.assertEqual((read.doc['cached'], missing.doc['cached'], heard), (False, False, [True, False]))

    def test_a_resume_of_a_doc_its_owner_no_longer_has_is_answered_gone(self):
        src, hub, read = reading()
        hub.conn.end()
        again = Hub(src)
        again.say(depot(9, {'gone': True}))
        again.say({'type': 'ready', 'id': 2})
        self.assertEqual((read.doc['gone'], read.doc['cached'], again.conn.read_subs, again.code()), (True, False, set(), None))

    def test_a_connection_that_closes_after_its_successor_said_hello_is_resumed_there_at_once(self):
        src, hub, read = reading()
        results = []
        req = src.act('job', 'j1', 'set', {}, on_result=results.append)
        later = src.act('job', 'j1', 'other', {})
        hub.say({'type': 'ack', 'id': 2})
        new = Hub(src)
        self.assertEqual(new.take(), [], 'the doc is still read on the first connection')
        hub.conn.end()
        self.assertEqual(new.take(), [{'type': 'sub', 'id': 4, **J1, 'version': at(7)},
                                      {'type': 'method', 'id': 5, 'req': req, 'name': 'set', **J1, 'params': {}, 'version': at(7)},
                                      {'type': 'method', 'id': 6, 'req': later, 'name': 'other', **J1, 'params': {}, 'version': at(7)}])
        new.say({'type': 'ack', 'id': 5})
        new.say({'type': 'result', 'id': 5, 'error': OFFLINE})
        self.assertEqual((results, src.resend), ([{'error': OFFLINE}], []), 'an action answered with an error was not run: the host asks again')

    def test_a_hold_released_and_taken_again_takes_nothing_of_the_old_subscription_for_its_doc(self):
        src, hub, read = reading()
        read.release()
        heard = []
        again = src.read('job', 'j1', lambda read: heard.append(read.doc))
        self.assertEqual(hub.types(), ['unsub', 'sub'])
        hub.say(depot(8, {'viewers': ['user:bo']}))  # the hub had not read the unsub yet
        self.assertEqual((again.doc, heard), (None, []), 'a change of fields builds on nothing: no doc is held and no hold is told')
        hub.say({'type': 'ready', 'id': 2})
        hub.say(depot(8, {'data': {'tries': 1}}))
        hub.say({'type': 'ready', 'id': 3, 'version': at(8)})
        self.assertEqual((again.doc['data'], again.doc['version'], hub.code()), ({'tries': 1}, at(8), None))

    def test_the_answer_to_a_sub_whose_hold_was_released_is_for_nobody(self):
        src, hub, read = reading()
        hub.say(depot(9, {'patch': {}, 'base': 8}))  # a resume, id 2, at version 7
        read.release()  # id 3
        again = src.read('job', 'j1')  # id 4, with no version: nothing is held
        hub.say({'type': 'ready', 'id': 2, 'version': at(7), 'unchanged': True})
        self.assertEqual((hub.code(), again.doc), (None, None), 'a conforming unchanged, though the doc is read anew')
        hub.say({'type': 'ready', 'id': 3})
        hub.say(depot(9, {'data': {'tries': 4}}))
        hub.say({'type': 'ready', 'id': 4, 'version': at(9)})
        self.assertEqual((again.doc['data'], hub.code(), hub.replayed()['violation']), ({'tries': 4}, None, None))

    def test_a_doc_released_on_one_connection_and_read_again_on_a_newer_takes_nothing_from_the_older(self):
        src, hub, read = reading()
        read.release()
        new = Hub(src)
        again = src.read('job', 'j1')
        self.assertEqual((hub.types(), new.types()), (['unsub'], ['sub']))
        new.say(depot(9, {'data': {'tries': 9}}))
        new.say({'type': 'ready', 'id': 3, 'version': at(9)})
        hub.say(depot(8, {'patch': {'tries': 8}, 'base': 7}))  # the older connection, before its hub read the unsub
        hub.say({'type': 'ready', 'id': 2})
        self.assertEqual((again.doc['data'], again.doc['version'], src.behind, hub.code(), new.take()), ({'tries': 9}, at(9), set(), None, []))

    def test_two_releases_before_any_answer_take_every_tx_the_hub_may_still_send(self):
        src, _, _ = make()
        hub = Hub(src)
        src.read('job', 'j1').release()
        src.read('job', 'j1').release()
        self.assertEqual([(m['type'], m['id']) for m in hub.take()], [('sub', 1), ('unsub', 2), ('sub', 3), ('unsub', 4)])
        for msg in (depot(7, {'data': {}}), {'type': 'ready', 'id': 1, 'version': at(7)}, {'type': 'ready', 'id': 2},
                    depot(7, {'data': {}}), {'type': 'ready', 'id': 3, 'version': at(7)}, {'type': 'ready', 'id': 4}):
            hub.say(msg)
        self.assertEqual((hub.code(), src.read_docs, hub.conn.read_released, hub.conn.read_subs), (None, {}, {}, set()))

    def test_a_sub_refused_for_good_keeps_no_request_and_is_not_asked_again_on_that_connection(self):
        src, _, _ = make()
        hub = Hub(src)
        read = src.read('job', 'j1')
        hub.say({'type': 'nosub', 'id': 1, 'error': {'class': 'denied', 'why': 'not yours'}})
        self.assertEqual((read.doc['error']['class'], hub.conn.read_standing, hub.types()), ('denied', set(), ['sub']))
        other = Hub(src, proto=1)
        other.conn.end()
        self.assertEqual(hub.take(), [], 'another connection closing asks nothing again here')
        hub.conn.end()
        self.assertEqual(Hub(src).take(), [{'type': 'sub', 'id': 2, **J1}], 'a new connection is asked')
        src2, _, _ = make()
        hub = Hub(src2)
        src2.read('job', 'j1')
        hub.say({'type': 'nosub', 'id': 1, 'error': {'class': 'denied', 'why': 'not yours'}})
        hub.say(depot(7, {'data': {}, 'pushed': True}))
        self.assertEqual(hub.code(), 'unsubscribed_change')

    def test_refuses_an_answer_that_breaks_the_contract(self):
        ack = {'type': 'ack', 'id': 2}
        cases = {
            'result_before_ack': [{'type': 'result', 'id': 2, 'versions': []}],
            'double_ack': [ack, ack],
            'ack_not_method': [{'type': 'ack', 'id': 3}],
            'ack_not_method ': [{'type': 'ack', 'id': 9}],
            'wrong_answer': [ack, {'type': 'ready', 'id': 2}],
            'wrong_answer ': [{'type': 'nosub', 'id': 5, 'error': {'class': 'denied', 'why': ''}}],
            'wrong_answer  ': [{'type': 'result', 'id': 3}],
            'shape ': [ack, {'type': 'result', 'id': 2}],
            'working_not_open': [{'type': 'working', 'id': 9}],
            'working_before_ack': [{'type': 'working', 'id': 2}],
            'unknown_id': [{'type': 'ready', 'id': 9}],
            'double_answer': [ack, {'type': 'result', 'id': 2, 'versions': []}, {'type': 'result', 'id': 2, 'versions': []}],
            'ready_before_data': [{'type': 'ready', 'id': 3, 'version': at(8)}],
            'ready_version': [{'type': 'ready', 'id': 5, 'version': at(8)}],
            'unchanged_mismatch': [{'type': 'ready', 'id': 6, 'version': at(8), 'unchanged': True}],
            'unchanged_mismatch ': [depot(8, {'data': {'tries': 1}}), {'type': 'ready', 'id': 6, 'version': at(7), 'unchanged': True}],
            'shape': [{'type': 'tx', 'owner': 'source:r1', 'ver_base': 'r1-a', 'ver_g': 9, 'changes': [{**J1, 'data': {}}]}],
        }
        for code, said in cases.items():
            with self.subTest(code):
                src, hub, read = reading()  # id 1, answered
                src.act('job', 'j1', 'set', {})  # id 2, an action not acked yet
                src.read('job', 'j2')  # id 3, a sub with no tx yet
                src.read('job', 'j3').release()  # ids 4 and 5, a sub and its unsub
                hub.say(depot(9, {'patch': {'tries': 2}, 'base': 8}))  # off its base: id 6, a resume at version 7
                self.assertEqual([(m['type'], m['id']) for m in hub.take()],
                                 [('method', 2), ('sub', 3), ('sub', 4), ('unsub', 5), ('sub', 6)])
                for msg in said:
                    hub.say(msg)
                self.assertEqual((hub.code(), hub.ended, hub.take()), (code.strip(), True, []))

    def test_an_answer_on_another_connection_than_its_request_is_refused(self):
        for said in ({'type': 'ack', 'id': 2}, {'type': 'working', 'id': 1}, {'type': 'ready', 'id': 1, 'version': at(7)}):
            with self.subTest(said['type']):
                src, _, _ = make()
                first = Hub(src)
                src.read('job', 'j1')
                src.act('job', 'j1', 'set')
                second = Hub(src)
                second.say(said)
                self.assertEqual((second.code(), first.code()), ('wrong_connection', None))

    def test_answers_that_keep_the_contract_are_no_violation(self):
        src, hub, read = reading()
        src.act('job', 'j1', 'set', {})
        for msg in ({'type': 'ack', 'id': 2}, {'type': 'working', 'id': 2}, depot(8, {'patch': {'tries': 1}, 'base': 7}),
                    {'type': 'result', 'id': 2, 'versions': [{'owner': 'depot', **at(8)}]}):
            hub.say(msg)
        self.assertEqual((hub.code(), read.doc['data'], hub.replayed()['violation']), (None, {'tries': 1}, None))

    def test_a_hub_that_breaks_its_own_conversation_is_refused(self):
        cases = {
            'duplicate_id': [sub(1, B2), {'type': 'sub', 'id': 1, 'kind': 'board', 'key': 'b3'}],
            'hello_not_first': [HELLO],
            'double_sub': [sub(1), sub(2)],
            'presence_with_id': [{'type': 'viewed', 'id': 1, **B1, **ANN}],
        }
        for code, said in cases.items():
            with self.subTest(code):
                src, _, _ = make()
                hub = Hub(src)
                for msg in said:
                    hub.say(msg)
                hub.take()
                self.assertEqual((hub.code(), hub.ended), (code, True))
        src, _, _ = make()
        hub = Hub(src, hello=False)
        hub.say({'type': 'alive'})
        self.assertEqual(hub.code(), 'hello_not_first')


class MoreOwning(unittest.TestCase):
    """What the review rounds found untested on the owning side, one conversation each."""

    def test_one_transaction_of_several_changes_is_one_tx_with_what_each_connection_is_owed(self):
        b3 = {'kind': 'board', 'key': 'b3'}
        src, _, _ = make(docs=[{**B1, 'data': {'n': 0}}, {**B2, 'data': {'n': 0}}])
        hub, other = Hub(src), Hub(src)
        for n, doc in enumerate((B1, B2, b3), 1):
            hub.say(sub(n, doc))
        other.say(sub(1, B2))
        other.say({'type': 'viewed', **B2, **ANN})
        hub.say({'type': 'viewed', **B1, **ANN})
        hub.say({'type': 'viewed', **B2, **ANN})
        hub.take(), other.take()
        src.commit([{**B1, 'patch': {'n': 1}}, {**B2, 'patch': {'n': 2}}, {**b3, 'data': {'n': 3}}])
        self.assertEqual(hub.take(), [
            {'type': 'tx', 'owner': 'source:r1', **r1(7), 'changes': [{**B1, 'patch': {'n': 1}, 'base': 6}, {**B2, 'patch': {'n': 2}, 'base': 5}]},
            {'type': 'tx', 'owner': 'source:r1', **r1(7), 'changes': [{**b3, 'data': {'n': 3}, 'flux': None, 'viewers': None, 'lock': None, 'not_live': None}]},
            {'type': 'ready', 'id': 3, 'version': r1(7)}])
        self.assertEqual([c['patch'] for c in other.take()[0]['changes']], [{'n': 2}])
        self.assertEqual([src.docs[i]['data'] for i in (('board', 'b1'), ('board', 'b2'), ('board', 'b3'))], [{'n': 1}, {'n': 2}, {'n': 3}])
        hub.conn.end()
        self.assertEqual(src.ver_g, 8, 'the presence it carried on two docs is withdrawn in one transaction')
        self.assertEqual(other.take(), [], 'ann still views b2 from the other connection')
        src.commit([{**B1, 'patch': {'n': 9}}])
        self.assertEqual(src.docs[('board', 'b1')]['ver_g'], 9)

    def test_a_patch_names_the_version_of_its_own_doc_as_base(self):
        src, _, _ = make()
        hub = Hub(src)
        hub.say(sub(1))
        src.commit([{**B2, 'data': {}}])
        src.commit([{**B2, 'patch': {'n': 1}}])
        src.commit([{**B1, 'patch': {'cols': 4}}])
        self.assertEqual(hub.take()[-1], {'type': 'tx', 'owner': 'source:r1', **r1(7), 'changes': [{**B1, 'patch': {'cols': 4}, 'base': 4}]})

    def test_a_not_found_names_a_version_above_every_doc_forgotten(self):
        src, _, _ = make()
        src.commit([{**B2, 'data': {}}])
        src.commit([{**B1, 'patch': {}}])
        src.forget('board', 'b2')
        src.forget('board', 'b1')  # the later version, forgotten last: the source's ver_g is its version
        src.on_wanted = src.absent
        hub = Hub(src)
        hub.say(sub(1, B2))
        self.assertEqual((hub.take()[0]['version'], src.ver_g), (r1(7), 7))
        hub.say(sub(2, {'kind': 'board', 'key': 'b3'}))
        self.assertEqual(hub.take()[0]['version'], r1(7), 'and no ver_g is taken where none is needed')

    def test_a_doc_made_after_its_resume_was_answered_gone_is_pushed(self):
        src, _, _ = make()
        src.on_wanted = src.absent
        hub = Hub(src)
        hub.say(sub(1, B2, version=r1(3)))
        src.commit([{**B2, 'data': {}}])
        got = hub.take()
        self.assertEqual(([m['type'] for m in got], got[0]['changes'], got[2]['changes'][0]['pushed']),
                         (['tx', 'ready', 'tx'], [{**B2, 'gone': True}], True))
        self.assertIsNone(hub.replayed()['violation'])

    def test_absent_answers_every_connection_that_waits_and_the_clock_minds_each_connection(self):
        src, clock, _ = make()
        one = Hub(src)
        clock.now = 5
        two = Hub(src)
        for h in (one, two):
            h.say(sub(1, B2))
        self.assertEqual(src.deadline(), 20)
        clock.now = 20
        one.say({'type': 'alive'})
        two.say({'type': 'alive'})
        src.tick()
        self.assertEqual((one.types(), two.types(), src.deadline()), (['alive'], [], 25), 'the second was opened 5 s later')
        clock.now = 25
        src.tick()
        self.assertEqual((one.types(), two.types()), (['working'], ['working']))
        src.absent('board', 'b2')
        self.assertEqual((one.types(), two.types()), (['nosub'], ['nosub']))
        src.stop()
        self.assertEqual((one.types(), two.types(), one.ended, two.ended, src.conns), (['offline'], ['offline'], True, True, []))

    def test_flux_is_per_field_by_its_last_actor_and_is_dropped_with_a_removed_doc(self):
        src, _, _ = make()
        hub = Hub(src)
        hub.say(sub(1))
        hub.say({'type': 'flux', 'id': 2, **B1, 'field': 'cols', 'value': 1, **ANN})
        hub.say({'type': 'flux', 'id': 3, **B1, 'field': 'name', 'value': 'x', 'actor': 'user:bo'})
        hub.say({'type': 'flux', 'id': 4, **B1, 'field': 'cols', 'value': 2, 'actor': 'user:bo'})
        want = {'cols': {'by': 'user:bo', 'value': 2}, 'name': {'by': 'user:bo', 'value': 'x'}}
        self.assertEqual(hub.take()[-2]['changes'], [{**B1, 'flux': want}])
        hub.say({'type': 'unflux', 'id': 5, **B1, 'field': 'cols', **ANN})
        self.assertEqual(hub.take()[0]['changes'], [{**B1, 'flux': {'name': want['name']}}])
        src.commit([{**B1, 'gone': True}])
        src.commit([{**B1, 'data': {}}])
        self.assertEqual((hub.take()[-1]['changes'][0]['flux'], src.fluxes), (None, {}))

    def test_an_action_that_commits_twice_names_its_last_transaction(self):
        record = {}

        def run(action):
            action.commit([{**B1, 'patch': {'a': 1}}])
            action.commit([{**B2, 'data': {}}])
            action.done()

        src, _, _ = make(record=record, on_method=run)
        hub = Hub(src)
        hub.say(method(1))
        versions = [{'owner': 'source:r1', **r1(6)}]
        self.assertEqual((hub.take()[-1], record), ({'type': 'result', 'id': 1, 'versions': versions}, {('user:ann', 't1.1'): {'versions': versions}}))

    def test_a_method_answered_from_the_record_is_closed(self):
        ran = []
        src, _, _ = make(on_method=lambda action: (ran.append(action.req), action.done()))
        hub = Hub(src)
        hub.say(method(1))
        hub.say(method(2))
        self.assertEqual((ran, hub.conn.open, hub.take()[-1]), (['t1.1'], {}, {'type': 'result', 'id': 2, 'versions': []}))
        src.stop()
        self.assertTrue(hub.ended, 'nothing was left open')

    def test_a_record_that_cannot_be_read_refuses_the_method_for_now(self):
        class Store(dict):
            def get(self, key, default=None):
                raise OSError('the store is away')

        ran = []
        src, _, _ = make(record=Store(), on_method=ran.append)
        hub = Hub(src)
        with self.assertRaises(OSError):
            hub.say(method(1))
        self.assertEqual((hub.take(), hub.conn.open, ran), ([{'type': 'ack', 'id': 1}, {'type': 'result', 'id': 1, 'error': {
            'class': 'transient', 'why': 'the request record cannot be read'}}], {}, []))

    def test_an_action_whose_code_fails_after_it_committed_is_answered_with_what_it_changed(self):
        def run(action):
            action.commit([{**B1, 'patch': action.params}])
            raise KeyError('after the commit')

        record = {}
        src, _, _ = make(record=record, on_method=run)
        hub = Hub(src)
        with self.assertRaises(KeyError):
            hub.say(method(1))
        versions = [{'owner': 'source:r1', **r1(5)}]
        self.assertEqual((hub.take()[-1], record), ({'type': 'result', 'id': 1, 'versions': versions}, {('user:ann', 't1.1'): {'versions': versions}}))

        def answers_then_refuses(action):
            action.done()
            raise source.Refusal('denied', 'too late')

        src.on_method = answers_then_refuses
        with self.assertRaises(source.Refusal):
            hub.say(method(2, req='t1.2'))
        self.assertEqual(hub.take()[-1], {'type': 'result', 'id': 2, 'versions': []})

    def test_an_action_that_committed_and_whose_record_cannot_be_written_stays_open_and_runs_once(self):
        class Store(dict):
            broken = True

            def __setitem__(self, key, value):
                if self.broken:
                    raise OSError('disk full')
                super().__setitem__(key, value)

        kept = []

        def run(action):
            kept.append(action)
            action.commit([{**B1, 'patch': action.params}])
            action.done()

        record = Store()
        src, _, _ = make(record=record, on_method=run)
        hub = Hub(src)
        with self.assertRaises(OSError):
            hub.say(method(1))
        hub.say(method(2))  # sent again while the action is still to be answered
        self.assertEqual((hub.types(), len(kept), sorted(hub.conn.open)), (['ack', 'ack'], 1, [1, 2]), 'no error for an action that changed a doc')
        record.broken = False
        kept[0].done()
        versions = [{'owner': 'source:r1', **r1(5)}]
        self.assertEqual(hub.take(), [{'type': 'result', 'id': 1, 'versions': versions}, {'type': 'result', 'id': 2, 'versions': versions}])

    def test_an_increment_saved_with_its_answer_is_not_run_again_after_a_restart(self):
        db, ran = store(4), []
        self.addCleanup(db.close)
        first = Hub(stored_source(db, ran))
        first.say(method(1))
        answer = first.take()[-1]
        later = stored_source(db, ran)
        hub = Hub(later)
        hub.say(method(1))
        self.assertEqual((hub.take()[-1], ran, counter(db), later.docs[('board', 'b1')]['data']),
                         (answer, ['t1.1'], 5, {'n': 5}))
        self.assertEqual((answer['result'], [v['ver_g'] for v in answer['versions']]), (5, [5]))

    def test_a_save_that_fails_publishes_and_records_nothing(self):
        db, ran = store(4), []
        self.addCleanup(db.close)
        db.execute("CREATE TRIGGER full BEFORE INSERT ON answers BEGIN SELECT RAISE(ABORT, 'disk full'); END")
        src = stored_source(db, ran)
        hub = Hub(src)
        hub.say(sub(1))
        hub.take()
        hub.say(method(2))
        self.assertEqual((hub.types(), counter(db), src.ver_g, src.docs[('board', 'b1')]['data']),
                         (['ack', 'result'], 4, 4, {'n': 4}))
        db.execute('DROP TRIGGER full')
        hub.say(method(3))  # a refusal records nothing, so the same req runs
        self.assertEqual((hub.types(), ran, counter(db)), (['ack', 'tx', 'result'], ['t1.1', 't1.1'], 5))

    def test_a_save_that_cannot_be_used_changes_nothing(self):
        actions, saved = [], []

        def save(key, answer):
            saved.append(key)

        change = [{**B1, 'patch': {'n': 9}}]
        src, _, _ = make(record={}, on_method=actions.append)
        hub = Hub(src)
        hub.say(method(1))
        hub.say(method(2, req='t1.2', params={'dry_run': True}))
        hub.say(method(3, req='t1.3'))
        real, dry, committed = actions
        committed.commit(change)
        before = src.ver_g
        for action, args, error in ((real, {'changes': change}, ValueError),
                                    (real, {'changes': [{'kind': 'board', 'key': 'none', 'patch': {}}], 'save': save}, ValueError),
                                    (dry, {'save': save}, RuntimeError),
                                    (committed, {'save': save}, RuntimeError)):
            with self.assertRaises(error):
                action.done(**args)
        self.assertEqual((saved, src.ver_g, real.answered), ([], before, False))
        real.done(changes=change, save=save)
        with self.assertRaises(RuntimeError):
            real.done(save=save)
        self.assertEqual((saved, src.record), ([('user:ann', 't1.1')], {}))  # the library writes no record of its own
        own, _, _ = make(on_method=actions.append)
        Hub(own).say(method(1))
        with self.assertRaises(ValueError):
            actions[-1].done(save=save)

    def test_a_connection_ended_for_silence_or_for_a_violation_has_nothing_left_to_take(self):
        src, clock, _ = make()
        told = []
        src.on_violation = lambda conn, violation: told.append((conn.ended, conn.pending))
        silent, wrong = src.connect(), src.connect()
        for conn in (silent, wrong):
            conn.receive(replay.to_line(HELLO))
            conn.receive(replay.to_line(sub(1)))
        self.assertEqual((silent.pending, wrong.pending, silent.drained), (3, 3, False))
        wrong.receive('{}\n')
        self.assertEqual((wrong.pending, wrong.take(), wrong.ended, wrong.drained, told), (0, [], True, True, [(True, 0)]))
        clock.now = 60
        src.tick()
        self.assertEqual((silent.pending, silent.take(), silent.ended, silent.drained), (0, [], True, True))

    def test_a_connection_ended_in_order_is_given_up_on_when_its_last_lines_are_not_taken(self):
        src, clock, _ = make()
        woken = []
        conn = src.connect(lambda c: woken.append((c.pending, c.drained)))
        conn.receive(replay.to_line(HELLO))
        clock.now = 10
        src.stop()
        self.assertEqual((conn.ended, conn.drained, conn.pending, src.deadline()), (True, False, 2, 70))
        clock.now = 69
        src.tick()
        self.assertEqual(conn.pending, 2)
        clock.now = 70
        src.tick()
        self.assertEqual((conn.pending, conn.drained, woken[-1], src.deadline()), (0, True, (0, True), None))
        other, _, _ = make()
        taken = other.connect()
        other.stop()
        taken.take()
        self.assertEqual((taken.drained, other.deadline()), (True, None), 'taken: nothing to wait for')

    def test_offline_is_there_to_take_no_later_than_the_end_of_each_connection(self):
        src, _, _ = make()
        seen = {}

        def wake(conn):
            seen.setdefault(conn, []).append(([json.loads(line)['type'] for line in conn.take()], conn.ended))

        one, two = src.connect(wake), src.connect(wake)
        for conn in (one, two):
            conn.receive(replay.to_line(HELLO))
            conn.receive(replay.to_line(sub(1)))
            conn.receive(replay.to_line({'type': 'viewed', **B1, **ANN}))
        src.stop()
        for conn in (one, two):
            lines = [t for types, _ in seen[conn] for t in types]
            first_ended = next(n for n, (_, ended) in enumerate(seen[conn]) if ended)
            self.assertIn('offline', [t for types, _ in seen[conn][:first_ended + 1] for t in types])
            self.assertEqual(lines.count('offline'), 1)

    def test_a_wanted_window_opened_by_a_hook_during_a_tick_is_not_ended_by_that_tick(self):
        b3 = {'kind': 'board', 'key': 'b3'}
        src, clock, seen = make(docs=[{**B1, 'data': {}}, {**b3, 'data': {}}])
        first, second = Hub(src), Hub(src)
        first.say(sub(1))
        first.say(sub(2, b3))
        second.say(sub(1, b3))
        first.conn.end()  # both docs linger until 60, b3 though the second connection still asks for it
        src.on_unwanted = lambda kind, key: (seen.append(('unwanted', kind, key)), key == 'b1' and second.conn.end())
        clock.now = 60
        second.say({'type': 'alive'})
        src.tick()
        self.assertEqual(seen[2:], [('unwanted', 'board', 'b1')], 'b3 is wanted for 60 s from the close the hook made')
        clock.now = 120
        src.tick()
        self.assertEqual(seen[3:], [('unwanted', 'board', 'b3')])

    def test_a_doc_taken_over_inside_its_window_is_unwanted_at_its_unsub(self):
        src, clock, seen = make()
        hub = Hub(src)
        hub.say(sub(1))
        hub.conn.end()
        clock.now = 30
        again = Hub(src)
        again.say(sub(1))
        clock.now = 40
        again.say(unsub(2))
        self.assertEqual((seen, src.linger), ([('wanted', 'board', 'b1'), ('unwanted', 'board', 'b1')], {}))

    def test_docs_pushed_together_that_one_line_cannot_hold_end_the_connection_and_come_one_by_one_on_the_next(self):
        line, limit = source.MAX_LINE, source.DOC_LIMIT
        source.MAX_LINE, source.DOC_LIMIT = 2000, 1950
        try:
            b3 = {'kind': 'board', 'key': 'b3'}
            src, _, _ = make()
            src.on_wanted = src.absent
            hub = Hub(src)
            hub.say(sub(1, B2))
            hub.say(sub(2, b3))
            hub.take()
            src.commit([{**B2, 'data': 'x' * 100}, {**b3, 'data': 'y' * 100}])
            src.commit([{**B2, 'gone': True}, {**b3, 'gone': True}])
            src.commit([{**B2, 'data': 'x' * 900}])
            src.commit([{**B2, 'gone': True}])
            src.commit([{**B2, 'data': 'x' * 900}, {**b3, 'data': 'y' * 900}])  # each fits, and so do the changes as committed
            self.assertEqual((hub.ended, hub.conn.drained, src.ver_g), (True, True, 9))
            self.assertTrue(all(len(replay.to_line(m)) <= 2000 for m in hub.take()))
            again = Hub(src)
            again.say(sub(1, B2, version=r1(8)))
            again.say(sub(2, b3, version=r1(6)))
            self.assertEqual([(m['type'], m.get('ver_g')) for m in again.take()], [('tx', 9), ('ready', None), ('tx', 9), ('ready', None)])
        finally:
            source.MAX_LINE, source.DOC_LIMIT = line, limit

    def test_a_first_wake_that_raises_leaves_no_connection_behind(self):
        src, _, _ = make()

        def broken(conn):
            raise OSError('no writer')

        with self.assertRaises(OSError):
            src.connect(broken)
        self.assertEqual((src.conns, src.deadline()), ([], None))
        src.tick()

    def test_a_hooks_failure_is_raised_before_a_wakes_and_a_hook_that_ends_the_connection_gets_no_answer_queued(self):
        src, _, _ = make()

        def wake(conn):
            raise OSError('wake')

        def hook(kind, key):
            raise KeyError('hook')

        hub = Hub(src)
        hub.conn._wake = wake
        src.on_wanted = hook
        with self.assertRaises(KeyError):
            hub.say(sub(1))
        src2, _, _ = make()
        conn = src2.connect()
        conn.receive(replay.to_line(HELLO))
        conn.take()
        src2.on_wanted = lambda kind, key: conn.end()
        conn.receive(replay.to_line(sub(1)))
        self.assertEqual((conn.pending, conn.take(), conn.ended), (0, [], True))


class MoreReading(unittest.TestCase):
    """What the review rounds found untested on the reading side, one conversation each."""

    def test_sends_nothing_of_its_own_before_the_hubs_hello(self):
        src, _, _ = make()
        hub = Hub(src, hello=False)
        read = src.read('job', 'j1')
        src.act('job', 'j1', 'set')
        self.assertEqual((hub.take(), read.doc), ([], None))
        hub.say(HELLO)
        self.assertEqual(hub.types(), ['sub', 'method'])

    def test_a_released_doc_is_not_asked_for_on_the_next_connection(self):
        src, hub, read = reading()
        read.release()
        hub.conn.end()
        self.assertEqual(Hub(src).take(), [])

    def test_a_tx_of_several_changes_applies_each_by_itself(self):
        src, hub, read = reading()
        other = src.read('job', 'j2')
        gone = src.read('job', 'j3')
        hub.say(depot(7, {'data': {'n': 0}}, J2))
        hub.say({'type': 'ready', 'id': 2, 'version': at(7)})
        gone.release()
        heard = []
        other.on_change = lambda r: heard.append(r.doc['data'])
        hub.say({'type': 'tx', 'owner': 'depot', **at(8), 'changes': [
            {**J1, 'data': {'tries': 9}, 'flux': None}, {'kind': 'job', 'key': 'j3', 'data': {}}, {**J2, 'patch': {'n': 1}, 'base': 7}]})
        hub.say({'type': 'tx', 'owner': 'depot', **at(8), 'changes': [{**J1, 'data': {'tries': 0}}, {**J2, 'patch': {'n': 2}, 'base': 8}]})
        hub.say({'type': 'tx', 'owner': 'depot', **at(9), 'changes': [{**J1, 'patch': {'tries': 5}, 'base': 3}, {**J2, 'patch': {'n': 2}, 'base': 8}]})
        self.assertEqual((read.doc['data'], other.doc['data'], other.doc['version'], heard, hub.code()),
                         ({'tries': 9}, {'n': 2}, at(9), [{'n': 1}, {'n': 2}], None))
        self.assertEqual(hub.types()[-1], 'sub', 'and the first doc, whose patch was off its base, is resumed')

    def test_what_a_hold_hears_of_a_refusal_and_of_a_doc_pushed_after_not_found(self):
        src, _, _ = make()
        hub = Hub(src)
        heard = []
        read = src.read('job', 'j1', lambda r: heard.append((r.doc['error'] and r.doc['error']['class'], r.doc['data'])))
        hub.say({'type': 'nosub', 'id': 1, 'error': {'class': 'not_found', 'why': 'no job j1'}})
        self.assertEqual((heard, hub.conn.read_standing, hub.conn.read_subs), ([('not_found', None)], {('job', 'j1')}, set()))
        flux = {'state': {'by': 'user:bo', 'value': 1}}
        hub.say(depot(8, {'data': {'n': 1}, 'pushed': True, 'flux': flux, 'viewers': None, 'lock': None, 'not_live': None}))
        self.assertEqual((heard[1:], read.doc['flux'], hub.conn.read_subs), ([(None, {'n': 1})], flux, {('job', 'j1')}))
        hub.say(depot(9, {'patch': {'n': 2}, 'base': 8}))
        self.assertEqual((read.doc['data'], hub.code(), hub.replayed()['violation']), ({'n': 2}, None, None))

    def test_a_close_unconfirms_every_doc_the_connection_fed(self):
        src, hub, read = reading()
        other = src.read('job', 'j2')
        hub.say(depot(7, {'data': {}}, J2))
        hub.say({'type': 'ready', 'id': 2, 'version': at(7)})
        heard = []
        read.on_change = other.on_change = lambda r: heard.append((r.key, r.doc['cached']))
        hub.conn.end()
        self.assertEqual(heard, [('j1', True), ('j2', True)])

    def test_a_doc_whose_open_sub_is_sent_again_at_once_keeps_what_it_holds_and_one_that_is_not_is_unconfirmed(self):
        src, _, _ = make()
        old = Hub(src)
        refused = src.read('job', 'j2')
        old.say({'type': 'nosub', 'id': 1, 'error': {'class': 'denied', 'why': ''}})
        refused.release()
        new = Hub(src)
        read, again = src.read('job', 'j1'), src.read('job', 'j2')
        new.say(depot(7, {'data': {'n': 1}}))  # each tx, and no ready before the close
        new.say(depot(7, {'data': {'n': 2}}, J2))
        old.conn.read_refused.add(('job', 'j2'))  # as if the older connection had refused this hold too
        old.take()
        new.conn.end()
        self.assertEqual(old.take(), [{'type': 'sub', 'id': 4, **J1, 'version': at(7)}])
        self.assertEqual((read.doc['cached'], again.doc['cached']), (False, True))

    def test_a_refusal_goes_with_the_hold_it_was_for(self):
        src, _, _ = make()
        old = Hub(src)
        first = src.read('job', 'j1')
        old.say({'type': 'nosub', 'id': 1, 'error': {'class': 'denied', 'why': ''}})
        first.release()
        new = Hub(src)
        again = src.read('job', 'j1')
        self.assertEqual(new.types(), ['sub'])
        old.take()
        new.conn.end()
        self.assertEqual((old.types(), again.doc), (['sub'], None), 'the later hold is asked for where the earlier one was refused')

    def test_an_owner_restart_seen_through_a_released_subscription_unconfirms_nothing_read_anew(self):
        src, hub, read = reading()
        read.release()
        new = Hub(src)
        again = src.read('job', 'j1')
        new.say(depot(9, {'data': {'tries': 9}}))
        new.say({'type': 'ready', 'id': 3, 'version': at(9)})
        hub.say(depot(1, {'data': {}}, ver_base='nx-b'))  # the older connection, before its hub read the unsub
        self.assertEqual((again.doc['cached'], again.doc['version'], hub.code()), (False, at(9), None))

    def test_an_owner_restart_after_a_reconnect_answered_unchanged_unconfirms_its_other_docs(self):
        src, hub, read = reading()
        other = src.read('job', 'j2')
        hub.say(depot(7, {'data': {}}, J2))
        hub.say({'type': 'ready', 'id': 2, 'version': at(7)})
        hub.conn.end()
        new = Hub(src)
        for i in (3, 4):
            new.say({'type': 'ready', 'id': i, 'version': at(7), 'unchanged': True})
        self.assertEqual((read.doc['cached'], other.doc['cached']), (False, False))
        new.say(depot(1, {'data': {'tries': 0}}, ver_base='nx-b'))
        self.assertEqual((read.doc['cached'], other.doc['cached']), (False, True))

    def test_an_owner_restart_unconfirms_a_doc_held_whose_sub_is_not_yet_answered(self):
        src, _, _ = make()
        hub = Hub(src)
        one = src.read('job', 'j1')
        src.read('job', 'j2')
        hub.say(depot(7, {'data': {}}))  # j1 whole; its sub, id 1, is not answered
        hub.say(depot(7, {'data': {}}, J2))
        hub.say({'type': 'ready', 'id': 2, 'version': at(7)})
        hub.say(depot(1, {'data': {}}, J2, ver_base='nx-b'))  # the owner started again
        self.assertEqual((one.doc['cached'], hub.replayed()['reads']['docs']['job/j1']['cached']), (True, True))

    def test_its_actions_are_listed_and_sent_again_in_the_order_they_were_asked(self):
        src, hub, read = reading()
        src.act('job', 'j1', 'first')
        self.assertEqual([a['name'] for a in src.unanswered()], ['first'], 'one still open on a connection is unanswered too')
        src.stop()
        src.act('job', 'j1', 'second')  # nothing can carry it
        self.assertEqual([a['name'] for a in src.unanswered()], ['first', 'second'])
        hub.conn.end()
        self.assertEqual([(a['name'], a['req']) for a in src.unanswered()], [('first', 'r1.1'), ('second', 'r1.2')])

    def test_an_action_sent_again_for_a_predecessor_keeps_the_version_it_was_decided_against(self):
        src, hub, read = reading()
        self.assertEqual(src.act('job', 'j1', 'set', {}, req='r0.4'), 'r0.4')
        self.assertEqual(src.act('job', 'j1', 'set', {}), 'r1.1', 'and takes none of the source\'s own reqs')
        self.assertEqual([m['version'] for m in hub.take()], [None, at(7)])


J3 = {'kind': 'job', 'key': 'j3'}
BUSY = {'class': 'transient', 'why': 'busy'}


def lost(hub):
    """The hub sends job/j1 a patch off the base held, and the source resumes the doc
    returns the id of that resume."""
    hub.say(depot(9, {'patch': {'tries': 2}, 'base': 8}))
    return hub.take()[-1]['id']


class OwningEdges(unittest.TestCase):
    """What a rerun of the review's mutations found untested on the owning side
    (docs/findings/2026-11-15-which-mutations-the-python-source-tests-catch.md)."""

    def test_the_host_hears_a_doc_is_wanted_before_its_sub_is_answered(self):
        src, _, _ = make()
        src.on_wanted = lambda kind, key: src.commit([{**B1, 'data': {'cols': 9}}])
        hub = Hub(src)
        hub.say(sub(1))
        out = hub.take()
        self.assertEqual([(m['type'], m.get('ver_g')) for m in out], [('tx', 5), ('ready', None)], 'what the hook committed is what answers')
        self.assertEqual(out[0]['changes'][0]['data'], {'cols': 9})

    def test_a_flux_fits_at_exactly_64_kib_of_all_its_fields_and_not_one_character_over(self):
        src, _, _ = make()
        hub = Hub(src)

        def flux(i, field, n):
            hub.say({'type': 'flux', 'id': i, **B1, 'field': field, 'value': 'x' * n, **ANN})
            return [m for m in hub.take() if m['type'] == 'result'][0].get('error', {}).get('class')

        fits = source.FLUX_LIMIT - len(json.dumps({'a': {'by': 'user:ann', 'value': ''}}))
        self.assertEqual((flux(1, 'a', fits + 1), flux(2, 'a', fits)), ('denied', None))
        self.assertEqual(flux(3, 'b', fits), 'denied', 'the limit is for the fields together')
        self.assertEqual(list(src.fluxes[('board', 'b1')]), ['a'])

    def test_a_doc_fits_at_exactly_the_limit_and_not_one_character_over(self):
        limit = source.DOC_LIMIT
        source.DOC_LIMIT = 1000
        try:
            src, _, _ = make()
            room = 1000 - len(json.dumps(['board', 'b1', '', {f: None for f in source.DOC_FIELDS}]))
            with self.assertRaises(ValueError):
                src.commit([{**B1, 'data': 'x' * (room + 1)}])
            self.assertEqual(src.commit([{**B1, 'data': 'x' * room}])['ver_g'], 5)
        finally:
            source.DOC_LIMIT = limit

    def test_a_change_that_is_no_object_or_nests_too_deep_is_refused_as_a_value_error(self):
        src, _, _ = make()
        deep = []
        for _ in range(100000):
            deep = [deep]
        patch = at_bottom = {}
        for _ in range(3000):
            at_bottom['a'] = {}
            at_bottom = at_bottom['a']
        for bad in ([5], ['x'], [None], [[B1]], [{**B1, 'data': deep}], [{**B1, 'patch': patch}]):
            with self.assertRaises(ValueError):
                src.commit(bad)
        self.assertEqual((src.ver_g, src.docs[('board', 'b1')]['data']), (4, {'cols': 3}))

    def test_a_result_that_would_not_fit_a_line_is_refused(self):
        actions = []
        src, _, _ = make(on_method=actions.append)
        hub = Hub(src)
        hub.say(method(1))
        line = source.MAX_LINE
        source.MAX_LINE = 2000
        try:
            with self.assertRaises(ValueError):
                actions[0].done('x' * 3000)
        finally:
            source.MAX_LINE = line
        self.assertEqual((actions[0].answered, src.record), (False, {}))

    def test_one_tick_ends_every_silent_connection(self):
        src, clock, _ = make()
        one, two = Hub(src), Hub(src)
        clock.now = 60
        src.tick()
        self.assertEqual((one.ended, two.ended, src.conns), (True, True, []))

    def test_a_connection_silent_for_60_s_is_ended_whatever_the_clock_read_when_it_was_heard(self):
        src, clock, _ = make()
        clock.now = 495.43508709194094  # a float h for which (h + 60) - h is below 60
        hub = Hub(src)
        clock.now = clock.now + 60
        src.tick()
        self.assertTrue(hub.ended)

    def test_the_deadline_is_the_earliest_of_every_connection(self):
        src, clock, _ = make()
        one, _ = Hub(src), Hub(src)
        clock.now = 5
        one.say(sub(1))
        self.assertEqual((src.conns[0], src.deadline()), (one.conn, 20), 'the second connection is due first')

    def test_a_doc_an_action_takes_away_names_its_actor(self):
        def run(action):
            action.commit([{**B1, 'gone': True}])
            action.done()

        src, _, _ = make(on_method=run)
        hub = Hub(src)
        hub.say(sub(1))
        hub.take()
        hub.say(method(2))
        tx = [m for m in hub.take() if m['type'] == 'tx'][0]
        self.assertEqual(tx['changes'], [{**B1, 'gone': True, 'by': 'user:ann'}])

    def test_the_welcome_names_the_actor_given_and_the_connection_keeps_the_hubs_build(self):
        src, _, _ = make(actor='svc')
        conn = src.connect()
        self.assertEqual(replay.from_line(conn.take()[0])['actor'], 'svc')
        conn.receive(bytearray(replay.to_line(HELLO).encode()))
        self.assertEqual((conn.violation, conn.hello, conn.build), (None, True, 'h'))
        conn.receive(bytearray(b'\xff\n'))
        self.assertEqual(conn.violation.code, 'shape')

    def test_the_counts_a_closed_connection_carried_are_withdrawn_in_one_transaction(self):
        src, _, _ = make(docs=[{**B1, 'data': {}}, {**B2, 'data': {}}])
        viewer, watcher = Hub(src), Hub(src)
        watcher.say(sub(1))
        watcher.say(sub(2, B2))
        viewer.say({'type': 'viewed', **B1, **ANN})
        viewer.say({'type': 'viewed', **B2, **ANN})
        watcher.take()
        viewer.conn.end()
        out = watcher.take()
        self.assertEqual([(m['type'], [(c['key'], c['viewers']) for c in m['changes']]) for m in out], [('tx', [('b1', None), ('b2', None)])])

    def test_not_found_is_above_every_version_a_forgotten_doc_was_sent_at_whatever_the_order_forgotten(self):
        src, _, _ = make(docs=[{**B1, 'data': {}, 'ver_g': 4}, {**B2, 'data': {}, 'ver_g': 2}])
        src.forget('board', 'b1')
        src.forget('board', 'b2')
        src.on_wanted = src.absent
        hub = Hub(src)
        hub.say(sub(1))
        self.assertEqual(hub.take()[0]['version'], r1(5))

    def test_an_action_keeps_the_version_it_was_asked_with_whatever_the_host_does_to_its_own(self):
        src, _, _ = make()
        version = at(7)
        src.act('job', 'j1', 'set', {}, version=version)
        version['ver_g'] = 9
        self.assertEqual(src.unanswered()[0]['version'], at(7))

    def test_an_action_that_names_a_version_above_its_docs_is_run(self):
        ran = []

        def run(action):
            ran.append(action.version)
            action.done()

        src, _, _ = make(on_method=run)
        hub = Hub(src)
        hub.say(method(1, version=r1(9)))
        self.assertEqual((ran, 'error' in hub.take()[-1]), ([r1(9)], False))

    def test_a_line_too_long_to_send_ends_the_connection_and_nothing_is_queued_behind_it(self):
        line, limit = source.MAX_LINE, source.DOC_LIMIT
        source.MAX_LINE, source.DOC_LIMIT = 2000, 1950
        try:
            src, _, _ = make()
            src.commit([{**B1, 'data': 'x' * 1800}])
            hub = Hub(src)
            hub.say({'type': 'flux', 'id': 1, **B1, 'field': 'cols', 'value': 'y' * 300, **ANN})
            hub.take()
            hub.say(sub(2))  # the doc whole, with its flux, is longer than a line
            self.assertEqual((hub.ended, hub.conn.pending, hub.take(), hub.conn.drained), (True, 0, [], True))
        finally:
            source.MAX_LINE, source.DOC_LIMIT = line, limit

    def test_a_transaction_keeps_its_version_on_a_connection_served_after_one_it_ended(self):
        line, limit = source.MAX_LINE, source.DOC_LIMIT
        source.MAX_LINE, source.DOC_LIMIT = 2000, 1950
        try:
            b3 = {'kind': 'board', 'key': 'b3'}
            src, _, _ = make()
            src.on_wanted = lambda kind, key: (kind, key) in src.docs or src.absent(kind, key)
            big, small = Hub(src), Hub(src)
            big.say(sub(1, B2))
            big.say(sub(2, b3))
            big.say({'type': 'viewed', **B1, **ANN})
            small.say(sub(1, B2))
            small.say(sub(2))
            small.take()
            version = src.commit([{**B2, 'data': 'x' * 900}, {**b3, 'data': 'y' * 900}])
            self.assertTrue(big.ended)
            sent = {m['changes'][0]['key']: m['ver_g'] for m in small.take() if m['type'] == 'tx'}
            self.assertEqual(sent, {'b1': version['ver_g'] + 1, 'b2': version['ver_g']})
        finally:
            source.MAX_LINE, source.DOC_LIMIT = line, limit

    def test_a_connection_ended_while_publishing_is_withdrawn_after_that_transaction(self):
        line, limit = source.MAX_LINE, source.DOC_LIMIT
        source.MAX_LINE, source.DOC_LIMIT = 2000, 1950
        try:
            b3 = {'kind': 'board', 'key': 'b3'}
            src, _, _ = make()
            src.on_wanted = lambda kind, key: (kind, key) in src.docs or src.absent(kind, key)
            big, small = Hub(src), Hub(src)
            big.say(sub(1, B2))
            big.say(sub(2, b3))
            big.say({'type': 'viewed', **B2, **ANN})
            small.say(sub(1, B2))
            small.take()
            version = src.commit([{**B2, 'data': 'x' * 900}, {**b3, 'data': 'y' * 900}])
            self.assertTrue(big.ended)
            self.assertEqual([m['ver_g'] for m in small.take()], [version['ver_g'], version['ver_g'] + 1])
        finally:
            source.MAX_LINE, source.DOC_LIMIT = line, limit

    def test_a_hook_called_while_a_violation_closes_the_connection_sees_the_violation(self):
        src, _, _ = make()
        hub = Hub(src)
        seen = []
        src.read('job', 'j1', lambda read: seen.append(hub.conn.violation and hub.conn.violation.code))
        hub.say(depot(7, {'data': {}}))
        hub.say({'type': 'ready', 'id': 1, 'version': at(7)})
        del seen[:]
        hub.say({'type': 'ready', 'id': 99})
        self.assertEqual(seen, ['unknown_id'])


class ReadingEdges(unittest.TestCase):
    """What the same rerun found untested on the reading side."""

    def test_a_doc_is_not_deriving_once_the_connection_that_fed_it_closed(self):
        src, hub, read = reading()
        hub.say(depot(8, {'data': {}, 'deriving': True}))
        self.assertTrue(read.doc['deriving'])
        hub.conn.end()
        self.assertEqual((read.doc['cached'], read.doc['deriving']), (True, False))

    def test_a_resume_answered_after_one_refused_for_now_clears_the_error(self):
        src, hub, read = reading()
        hub.say({'type': 'nosub', 'id': lost(hub), 'error': BUSY})
        self.assertEqual(read.doc['error'], BUSY)
        src.read('job', 'j1')
        again = hub.take()[-1]
        self.assertEqual((again['type'], again['version']), ('sub', at(7)))
        hub.say({'type': 'ready', 'id': again['id'], 'version': at(7), 'unchanged': True})
        self.assertEqual((read.doc['error'], hub.code()), (None, None))

    def test_a_subscription_whose_resume_was_refused_for_now_is_still_fed_and_asked_on_the_next_connection(self):
        src, hub, read = reading()
        hub.say({'type': 'nosub', 'id': lost(hub), 'error': BUSY})
        hub.say(depot(10, {'data': {'tries': 9}}))
        self.assertEqual((hub.code(), read.doc['data'], read.doc['version']), (None, {'tries': 9}, at(10)))
        later = Hub(src)
        self.assertEqual([(m['type'], m['version']) for m in later.take()], [('sub', at(10))])

    def test_what_a_subscription_feeds_after_every_hold_went_is_kept_for_nobody(self):
        src, hub, read = reading()
        hub.say({'type': 'nosub', 'id': lost(hub), 'error': BUSY})
        read.release()
        hub.say(depot(10, {'data': {'tries': 9}}))
        self.assertEqual((hub.code(), src.read_docs), (None, {}))

    def test_an_owner_that_started_again_is_told_once_to_the_holds_of_a_doc_it_has_not_sent_again(self):
        src, _, _ = make()
        hub = Hub(src)
        heard = []
        one = src.read('job', 'j1', lambda read: heard.append(read.doc['cached']))
        src.read('job', 'j2')
        for i, doc in ((1, J1), (2, J2)):
            hub.say(depot(7, {'data': {}}, doc))
            hub.say({'type': 'ready', 'id': i, 'version': at(7)})
        del heard[:]
        hub.say(depot(1, {'data': {}}, J2, ver_base='nx-b'))
        hub.say(depot(1, {'data': {}}, J2, ver_base='nx-c'))
        self.assertEqual((heard, one.doc['cached'], hub.code()), ([True], True, None))

    def test_an_owners_start_is_known_from_a_doc_pushed_with_no_answer_before_it(self):
        src, _, _ = make()
        hub = Hub(src)
        one = src.read('job', 'j1')
        src.read('job', 'j2')
        for i, doc in ((1, J1), (2, J2)):
            hub.say({'type': 'nosub', 'id': i, 'error': {'class': 'not_found', 'why': f"no job {doc['key']}"}})
        hub.say(depot(4, {'data': {}, 'pushed': True}))
        hub.say(depot(1, {'data': {}, 'pushed': True}, J2, ver_base='nx-b'))
        self.assertEqual((one.doc['cached'], hub.code()), (True, None))

    def test_an_owners_new_start_on_one_connection_is_seen_there_though_another_connection_carried_it_before(self):
        src, _, _ = make()
        old = Hub(src)
        one = src.read('job', 'j1')
        src.read('job', 'j3')
        for i, doc in ((1, J1), (2, J3)):
            old.say(depot(7, {'data': {}}, doc))
            old.say({'type': 'ready', 'id': i, 'version': at(7)})
        new = Hub(src)
        two = src.read('job', 'j2')
        new.say(depot(8, {'data': {}}, J2))
        new.say(depot(1, {'data': {}}, J2, ver_base='nx-b'))
        new.say({'type': 'ready', 'id': 3, 'version': {'ver_base': 'nx-b', 'ver_g': 1}})
        self.assertEqual((one.doc['cached'], two.doc['cached']), (False, False), 'what the old connection fed is not unconfirmed by the new one')
        old.say(depot(1, {'data': {}}, J3, ver_base='nx-b'))
        self.assertEqual((one.doc['cached'], old.code(), new.code()), (True, None, None))

    def test_an_owners_new_start_leaves_a_doc_already_held_under_it_confirmed(self):
        src, _, _ = make()
        old = Hub(src)
        one = src.read('job', 'j1')
        new_start = {'ver_base': 'nx-b', 'ver_g': 7}
        old.say(depot(7, {'data': {}}, ver_base='nx-b'))
        old.say({'type': 'ready', 'id': 1, 'version': new_start})
        new = Hub(src)
        old.conn.end()
        src.read('job', 'j2')
        self.assertEqual([m['id'] for m in new.take()], [2, 3])
        new.say(depot(3, {'data': {}}, J2))  # a late one of the owner's start before
        new.say({'type': 'ready', 'id': 2, 'version': new_start, 'unchanged': True})
        new.say({'type': 'ready', 'id': 3, 'version': at(3)})
        self.assertFalse(one.doc['cached'])
        new.say(depot(1, {'data': {}}, J2, ver_base='nx-b'))
        self.assertEqual((one.doc['cached'], new.code()), (False, None))

    def test_releasing_one_doc_leaves_the_open_sub_of_another_its_answer(self):
        src, _, _ = make()
        hub = Hub(src)
        one = src.read('job', 'j1')
        heard = []
        src.read('job', 'j2', lambda read: heard.append(read.doc['version']))
        one.release()
        hub.say(depot(7, {'data': {}}, J2))
        hub.say({'type': 'ready', 'id': 2, 'version': at(7)})
        self.assertEqual((heard, ('job', 'j2') in hub.conn.read_subs), ([at(7), at(7)], True))

    def test_answers_the_hub_may_not_give_end_the_connection(self):
        src, _, _ = make()
        hub = Hub(src)
        src.read('job', 'j1').release()
        hub.say({'type': 'ready', 'id': 1, 'version': at(7), 'unchanged': True})
        self.assertEqual(hub.code(), 'unchanged_mismatch', 'unchanged for a sub that named no version, though its hold is gone')

        src, hub, read = reading()
        hub.say({'type': 'ready', 'id': lost(hub), 'version': at(9)})
        self.assertEqual(hub.code(), 'ready_before_data', 'a resume answered with no doc and not unchanged')

        src, hub, read = reading()
        read.release()
        src.read('job', 'j1')
        hub.say({'type': 'ready', 'id': 2, 'version': at(7)})
        self.assertEqual(hub.code(), 'ready_version', 'the unsub of a doc that is read again')

        src, _, _ = make()
        hub = Hub(src)
        src.read('job', 'j1')
        src.read('job', 'j2')
        hub.say(depot(7, {'data': {}}, J2))
        hub.say({'type': 'ready', 'id': 1, 'version': at(7)})
        self.assertEqual(hub.code(), 'ready_before_data', 'the doc that came was another')

        src, _, _ = make()
        hub = Hub(src)
        src.read('job', 'j1')
        hub.say(depot(7, {'lock': None}))
        hub.say({'type': 'ready', 'id': 1, 'version': at(7)})
        self.assertEqual(hub.code(), 'ready_before_data', 'a change of fields is not the doc')

    def test_a_doc_that_came_on_one_connection_does_not_answer_for_a_sub_on_another(self):
        src, _, _ = make()
        old = Hub(src)
        first = src.read('job', 'j1')
        new = Hub(src)
        first.release()
        src.read('job', 'j1')
        self.assertEqual(([m['type'] for m in old.take()], [m['type'] for m in new.take()]), (['sub', 'unsub'], ['sub']))
        old.say(depot(7, {'data': {}}))
        new.say({'type': 'ready', 'id': 3, 'version': at(7)})
        self.assertEqual((old.code(), new.code()), (None, 'ready_before_data'))

    def test_fields_under_another_start_than_the_one_held_are_not_applied(self):
        src, hub, read = reading()
        hub.say(depot(1, {'lock': {'why': 'gate'}}, ver_base='nx-b'))
        d = read.doc
        self.assertEqual((d['version'], d['lock'], d['cached'], hub.code()), (at(7), None, True, None))

    def test_a_change_behind_an_older_one_in_the_same_transaction_is_applied(self):
        src, hub, read = reading()
        two = src.read('job', 'j2')
        hub.say(depot(7, {'data': {}}, J2))
        hub.say({'type': 'ready', 'id': 2, 'version': at(7)})
        hub.say(depot(9, {'data': {'tries': 1}}))
        hub.say({'type': 'tx', 'owner': 'depot', 'ver_base': 'nx-a', 'ver_g': 8,
                 'changes': [{**J1, 'patch': {'tries': 5}, 'base': 7}, {**J2, 'data': {'n': 2}}]})
        self.assertEqual((read.doc['data'], two.doc['data'], two.doc['version'], hub.code()), ({'tries': 1}, {'n': 2}, at(8), None))

    def test_a_hold_hears_once_of_a_transaction_that_changes_its_doc_twice_over(self):
        src, _, _ = make()
        hub = Hub(src)
        heard = []
        src.read('job', 'j1', lambda read: heard.append(read.doc['version']['ver_base']))
        hub.say(depot(7, {'data': {}}))
        hub.say({'type': 'ready', 'id': 1, 'version': at(7)})
        del heard[:]
        hub.say(depot(1, {'data': {}}, ver_base='nx-b'))  # the owner started again, and sends the doc in the same tx
        self.assertEqual(heard, ['nx-b'])

    def test_an_older_doc_sent_whole_changes_nothing(self):
        src, hub, read = reading()
        hub.say(depot(6, {'data': {'old': True}, 'deriving': True}))
        self.assertEqual((read.doc['data'], read.doc['deriving'], read.doc['version']), ({'tries': 0}, False, at(7)))

    def test_a_hold_released_by_another_holds_hook_leaves_the_rest_to_hear(self):
        src, _, _ = make()
        hub = Hub(src)
        heard = []
        src.read('job', 'j1', lambda read: read.release())
        src.read('job', 'j1', lambda read: heard.append(read.doc['version']))
        src.read('job', 'j1', lambda read: heard.append(read.doc['version']))
        hub.say(depot(7, {'data': {}}))
        self.assertEqual(heard, [at(7), at(7)])

    def test_params_too_deep_to_send_take_no_request_or_action_number(self):
        src, _, _ = make()
        hub = Hub(src)
        before = src.next_req, src.next_act, src.next_id
        with self.assertRaises(ValueError):
            src.act('job', 'j1', 'set', {'items': nearly_too_deep()})
        self.assertEqual((src.next_req, src.next_act, src.next_id), before)
        self.assertFalse(src.asked or hub.conn.mine or hub.take())

    def test_a_newer_doc_arriving_before_ready_is_still_cached_when_its_reader_hears(self):
        src, hub, read = reading()
        heard = []
        watch = src.read('job', 'j1', lambda hold: heard.append((hold.doc['version'], hold.doc['cached'])))
        new = Hub(src)
        hub.conn.end()
        resume = new.take()[-1]
        heard.clear()
        new.say(depot(8, {'data': {'tries': 1}}))
        new.say({'type': 'ready', 'id': resume['id'], 'version': at(8)})
        self.assertEqual(heard, [(at(8), True), (at(8), False)])
        watch.release()

    def test_a_cached_doc_stays_cached_until_its_resume_is_answered_though_the_doc_came_whole(self):
        src, hub, read = reading()
        new = Hub(src)
        hub.conn.end()
        resume = new.take()[-1]
        new.say(depot(7, {'data': {'tries': 0}}))
        self.assertTrue(read.doc['cached'])
        new.say({'type': 'ready', 'id': resume['id'], 'version': at(7)})
        self.assertEqual((read.doc['cached'], new.code()), (False, None))

    def test_a_released_sub_subscribes_until_its_unsub_is_answered_without_notifying_the_new_hold(self):
        src, _, _ = make()
        hub = Hub(src)
        src.read('job', 'j1').release()
        heard = []
        again = src.read('job', 'j1', lambda read: heard.append(read.doc['cached']))
        self.assertEqual(hub.take(), [sub(1, J1), unsub(2, J1), sub(3, J1)])
        hub.say(depot(8, {'data': {'tries': 1}}))
        hub.say({'type': 'ready', 'id': 1, 'version': at(8)})
        self.assertEqual(heard, [False])
        new = Hub(src)
        hub.conn.end()
        self.assertEqual(new.take(), [sub(4, J1, version=at(8))])
        self.assertEqual((again.doc['cached'], heard), (True, [False, True]))
        new.say({'type': 'ready', 'id': 4, 'version': at(8), 'unchanged': True})
        self.assertEqual((again.doc['cached'], heard), (False, [False, True, False]))

    def pushed_after_its_release(self):
        """A doc answered not_found, released, then pushed before the hub read the unsub, id 2."""
        src, _, _ = make()
        hub = Hub(src)
        read = src.read('job', 'j1')
        hub.say({'type': 'nosub', 'id': 1, 'error': {'class': 'not_found', 'why': 'no job j1'}})
        read.release()
        hub.say(depot(8, {'data': {'tries': 1}, 'pushed': True}))
        self.assertEqual((src.read_docs, hub.conn.read_subs, hub.code()), ({}, {('job', 'j1')}, None))
        return src, hub

    def test_a_push_for_a_released_hold_subscribes_until_the_unsub_is_answered(self):
        src, hub = self.pushed_after_its_release()
        heard = []
        again = src.read('job', 'j1', lambda read: heard.append(read.doc['cached']))
        self.assertEqual(hub.take(), [sub(1, J1), unsub(2, J1), sub(3, J1)])
        hub.say(depot(9, {'data': {'tries': 2}}))
        new = Hub(src)
        hub.conn.end()
        self.assertEqual(new.take(), [sub(4, J1, version=at(9))])
        self.assertEqual((again.doc['cached'], heard), (True, [False, True]))
        new.say({'type': 'ready', 'id': 4, 'version': at(9), 'unchanged': True})
        self.assertEqual((again.doc['cached'], new.code()), (False, None))

        src, hub = self.pushed_after_its_release()
        hub.say({'type': 'ready', 'id': 2})
        self.assertEqual((hub.conn.read_subs, hub.code()), (set(), None))

    def fed_by_two(self):
        """job/j1 at version 10, subscribed on `hub`, whose resume was refused for now, and on `later`."""
        src, hub, read = reading()
        hub.say({'type': 'nosub', 'id': lost(hub), 'error': BUSY})
        hub.say(depot(10, {'data': {'tries': 9}}))
        later = Hub(src)
        resume = later.take()[-1]
        later.say({'type': 'ready', 'id': resume['id'], 'version': at(10), 'unchanged': True})
        return src, hub, later, read

    def test_a_doc_another_connection_still_subscribes_stays_confirmed_at_a_close(self):
        src, hub, later, read = self.fed_by_two()
        later.conn.end()
        self.assertEqual((read.doc['cached'], hub.take()), (False, []))
        hub.say(depot(11, {'patch': {'tries': 10}, 'base': 10}))
        self.assertEqual((read.doc['data'], read.doc['cached'], hub.code()), ({'tries': 10}, False, None))
        hub.conn.end()
        self.assertTrue(read.doc['cached'], 'the last subscription closed')

    def test_a_doc_is_cached_when_its_only_subscription_closes_though_a_resume_is_open_elsewhere(self):
        src, hub, read = reading()
        hub.say({'type': 'nosub', 'id': lost(hub), 'error': BUSY})
        hub.say(depot(10, {'data': {'tries': 9}}))
        later = Hub(src)
        resume = later.take()[-1]
        hub.conn.end()
        self.assertTrue(read.doc['cached'])
        later.say({'type': 'ready', 'id': resume['id'], 'version': at(10), 'unchanged': True})
        self.assertFalse(read.doc['cached'])

    def test_a_doc_known_to_have_lost_a_transaction_is_cached_when_the_connection_resuming_it_closes(self):
        src, hub, later, read = self.fed_by_two()
        later.say(depot(12, {'patch': {'tries': 11}, 'base': 11}))
        later.conn.end()
        self.assertTrue(read.doc['cached'], 'the other connection applies no patch to it and was refused a resume')

    def test_a_subscription_released_elsewhere_keeps_no_doc_confirmed(self):
        src, hub, read = reading()
        later = Hub(src)
        read.release()
        again = src.read('job', 'j1')
        later.say(depot(8, {'data': {}}))
        later.say({'type': 'ready', 'id': later.take()[-1]['id'], 'version': at(8)})
        later.conn.end()
        self.assertEqual((hub.conn.read_subs, again.doc['cached']), ({('job', 'j1')}, True))

    def test_a_gone_with_no_hold_and_no_request_ends_the_subscription(self):
        src, hub, read = reading()
        hub.say({'type': 'nosub', 'id': lost(hub), 'error': BUSY})
        read.release()
        hub.say(depot(10, {'gone': True}))
        self.assertEqual((hub.conn.read_subs, hub.code()), (set(), None))

    def test_an_older_gone_ends_a_subscription_whose_request_does_not_stand(self):
        src, hub, later, read = self.fed_by_two()
        later.say(depot(12, {'data': {'tries': 1}}))
        hub.say(depot(11, {'gone': True}))
        self.assertEqual((hub.conn.read_subs, read.doc['gone'], hub.code()), (set(), False, None))
        later.conn.end()
        self.assertTrue(read.doc['cached'])

    def released_held_again_and_fed(self):
        """A doc released and held again, sent whole before the unsub is answered: its new sub, id 3, is open."""
        src, hub, read = reading()
        read.release()
        heard = []
        again = src.read('job', 'j1', lambda read: heard.append(read.doc['cached']))
        hub.say(depot(8, {'data': {'tries': 1}}))
        hub.say({'type': 'ready', 'id': 2})
        self.assertEqual((again.doc['version'], hub.conn.read_subs, hub.code()), (at(8), set(), None),
                         'the answered unsub ended the subscription, and the sub behind it is not answered yet')
        return src, hub, again, heard

    def test_a_doc_whose_new_sub_is_open_at_the_close_stays_confirmed_while_another_connection_takes_the_sub(self):
        src, hub, again, heard = self.released_held_again_and_fed()
        new = Hub(src)
        self.assertEqual(new.take(), [], 'the sub is still open on the first connection')
        hub.conn.end()
        self.assertEqual(new.take(), [{'type': 'sub', 'id': 4, **J1, 'version': at(8)}])
        self.assertEqual((again.doc['cached'], heard), (False, [False]), 'wire rule 14: the connection did not subscribe the doc')
        new.say({'type': 'ready', 'id': 4, 'version': at(8), 'unchanged': True})
        self.assertEqual((again.doc['cached'], new.conn.read_subs, new.code()), (False, {('job', 'j1')}, None))

    def test_a_doc_whose_new_sub_is_open_at_the_close_is_unconfirmed_when_no_connection_takes_the_sub(self):
        src, hub, again, heard = self.released_held_again_and_fed()
        hub.conn.end()
        self.assertEqual((again.doc['cached'], heard), (True, [False, True]))
        new = Hub(src)
        self.assertEqual(new.take(), [{'type': 'sub', 'id': 4, **J1, 'version': at(8)}])

    def test_a_cached_doc_pushed_whole_at_the_version_held_is_confirmed_and_its_holds_hear(self):
        src, _, _ = make()
        hub = Hub(src)
        heard = []
        read = src.read('job', 'j1', lambda read: heard.append(read.doc['cached']))
        hub.say(depot(7, {'data': {'tries': 0}}))
        hub.say({'type': 'ready', 'id': 1, 'version': at(7)})
        new = Hub(src)
        hub.conn.end()
        del heard[:]
        new.say(depot(7, {'data': {'tries': 0}, 'pushed': True}))
        self.assertEqual((heard, read.doc['cached'], new.code()), ([False], False, None))

    def test_a_resume_answered_by_the_doc_whole_at_the_version_held_is_not_asked_again(self):
        src, hub, read = reading()
        resume = lost(hub)
        hub.say(depot(7, {'data': {'tries': 0}}))
        hub.say({'type': 'ready', 'id': resume, 'version': at(7)})
        self.assertEqual((hub.take(), hub.code(), src.behind), ([], None, set()))

    def test_no_resume_goes_out_at_a_ready_on_a_connection_the_source_said_offline_on(self):
        src, _, _ = make()
        hub = Hub(src)
        src.read('job', 'j1')
        hub.say(depot(7, {'data': {'tries': 0}}))
        hub.say(depot(9, {'patch': {'tries': 2}, 'base': 8}))  # a tx was lost while the sub is open
        src.stop()
        hub.take()
        hub.say({'type': 'ready', 'id': 1, 'version': at(7)})
        self.assertEqual((hub.take(), hub.ended, hub.code()), ([], True, None))


class SocketReplies:
    """Read each expected wire message (or EOF) by one deadline, including across partial reads."""

    def __init__(self, sock):
        self.sock = sock
        self.buffer = b''

    def receive(self, expected, timeout=2):
        end = time.monotonic() + timeout
        while b'\n' not in self.buffer:
            remaining = end - time.monotonic()
            if remaining <= 0:
                raise AssertionError(f'timed out waiting for {expected}')
            self.sock.settimeout(remaining)
            try:
                chunk = self.sock.recv(65536)
            except TimeoutError as error:
                raise AssertionError(f'timed out waiting for {expected}') from error
            if not chunk:
                if expected == 'EOF' and not self.buffer:
                    return None
                raise AssertionError(f'EOF while waiting for {expected}; remaining bytes: {self.buffer!r}')
            self.buffer += chunk
        line, self.buffer = self.buffer.split(b'\n', 1)
        message = json.loads(line)
        if expected == 'EOF' or message.get('type') != expected:
            raise AssertionError(f'expected {expected}, received {message!r}')
        return message


class SocketThread(threading.Thread):
    """Surface a socket thread's error or missed shutdown in the thread running the test."""

    error = None

    def run(self):
        try:
            super().run()
        except Exception as error:
            self.error = error

    def finish(self, timeout=2):
        self.join(timeout)
        if self.is_alive():
            raise AssertionError(f'timed out waiting for {self.name} to exit')
        if self.error is not None:
            raise self.error


def close_pair(host, ours, theirs):
    theirs.close()  # unblock the host reader and any blocked send
    try:
        host.finish()
    finally:
        ours.close()


def serve(src, sock, sendall=None):
    """What a host does with one connection: protocol/README.md, A source in Python, has the same two loops.
    `sendall` stands in for the socket's, for a test that holds a write up."""
    ready = threading.Event()
    reader_done = threading.Event()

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
        while not reader_done.is_set() and not conn.drained:
            ready.wait()
            ready.clear()
            try:
                for line in conn.take():
                    (sendall or sock.sendall)(line.encode())
            except OSError:
                conn.end()
        shut()

    writer = SocketThread(target=write, name='source socket writer')
    writer.start()
    try:
        with sock.makefile('rb') as lines:
            for line in lines:
                conn.receive(line)
    except OSError:
        pass  # the transport went under the reader
    finally:
        reader_done.set()
        ready.set()
        shut()
        conn.end()
        writer.finish()


class OverASocket(unittest.TestCase):
    def test_the_reader_names_a_missing_ready_or_eof_and_the_socket_threads_end(self):
        for expected in ('ready', 'EOF'):
            with self.subTest(expected=expected):
                src = source.Source('source:r1', build='s')
                ours, theirs = socket.socketpair()
                host = SocketThread(target=serve, args=(src, ours))
                host.start()
                try:
                    replies = SocketReplies(theirs)
                    replies.receive('welcome')
                    with self.assertRaisesRegex(AssertionError, f'timed out waiting for {expected}'):
                        replies.receive(expected, timeout=0.01)
                finally:
                    close_pair(host, ours, theirs)
                self.assertEqual(src.conns, [])

    def test_the_reader_names_the_missing_line_when_the_peer_closes_early(self):
        ours, theirs = socket.socketpair()
        with ours, theirs:
            ours.shutdown(socket.SHUT_WR)
            with self.assertRaisesRegex(AssertionError, 'EOF while waiting for ready'):
                SocketReplies(theirs).receive('ready')

    def test_serves_a_doc_and_a_change_made_on_another_thread_as_lines_and_closes_when_it_has_handed_over(self):
        src = source.Source('source:r1', build='s', ver_base='r1-a', ver_g=4, docs=[{**B1, 'data': {'name': 'Måndag\nöppet'}}])
        ours, theirs = socket.socketpair()
        host = SocketThread(target=serve, args=(src, ours))
        host.start()
        try:
            replies = SocketReplies(theirs)
            replies.receive('welcome')
            for msg in (HELLO, sub(1)):
                theirs.sendall(replay.to_line(msg).encode())
            self.assertEqual(replies.receive('tx')['changes'][0]['data'], {'name': 'Måndag\nöppet'})
            self.assertEqual(replies.receive('ready'), {'type': 'ready', 'id': 1, 'version': r1(4)})
            src.commit([{**B1, 'patch': {'cols': 2}}])
            self.assertEqual(replies.receive('tx')['changes'], [{**B1, 'patch': {'cols': 2}, 'base': 4}])
            src.stop()
            self.assertEqual(replies.receive('offline'), {'type': 'offline'})
            replies.receive('EOF')
        finally:
            close_pair(host, ours, theirs)
        self.assertEqual(src.conns, [])

    def test_a_host_whose_hub_went_away_ends_the_connection(self):
        src = source.Source('source:r1', build='s', docs=[{**B1, 'data': {}}])
        ours, theirs = socket.socketpair()
        host = SocketThread(target=serve, args=(src, ours))
        host.start()
        close_pair(host, ours, theirs)
        self.assertEqual(src.conns, [])

    def test_the_last_lines_are_written_before_the_host_closes_however_the_writer_is_timed(self):
        # The writer is held inside one write while the library queues its last lines and ends the connection.
        for _ in range(20):
            src = source.Source('source:r1', build='s', ver_base='r1-a', ver_g=4, docs=[{**B1, 'data': {}}])
            ours, theirs = socket.socketpair()
            held, go = threading.Event(), threading.Event()

            def slow(data, ours=ours, held=held, go=go):
                if b'"ready"' in data:
                    held.set()
                    go.wait(5)
                ours.sendall(data)

            host = SocketThread(target=serve, args=(src, ours, slow))
            host.start()
            try:
                for msg in (HELLO, sub(1)):
                    theirs.sendall(replay.to_line(msg).encode())
                self.assertTrue(held.wait(2), 'timed out waiting for the writer to hold ready')
                src.stop()  # nothing is open: `offline` is queued and the connection ended while the writer is busy
                go.set()
                replies = SocketReplies(theirs)
                for expected in ('welcome', 'tx', 'ready', 'offline', 'EOF'):
                    replies.receive(expected)
            finally:
                go.set()
                close_pair(host, ours, theirs)

    def test_a_hub_that_stops_reading_is_given_up_on_and_its_threads_end(self):
        clock = Clock()
        src = source.Source('source:r1', build='s', ver_base='r1-a', ver_g=4, clock=clock, docs=[{**B1, 'data': {'pad': 'x' * 4096}}])
        ours, theirs = socket.socketpair()
        ours.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 4096)
        host = SocketThread(target=serve, args=(src, ours))
        host.start()
        try:
            for msg in (HELLO, sub(1)):
                theirs.sendall(replay.to_line(msg).encode())
            conn = None
            for _ in range(500):
                if src.conns and src.conns[0].subs:
                    conn = src.conns[0]
                    break
                threading.Event().wait(0.01)
            self.assertIsNotNone(conn)
            for n in range(400):  # far more than the socket holds: the writer blocks in sendall
                src.commit([{**B1, 'patch': {'pad': 'y' * 4096, 'n': n}}])
            self.assertEqual(src.commit([{**B1, 'patch': {'n': -1}}])['ver_g'], 405, 'and no commit waits for it')
            clock.now = 60
            src.tick()
            host.finish()
            self.assertEqual((conn.drained, src.conns), (True, []))
        finally:
            close_pair(host, ours, theirs)


class Importing(unittest.TestCase):
    """The two ways a copy is put on the path, each in a python3 that reads no environment."""

    def run_python(self, script, path):
        return subprocess.run([sys.executable, '-I', '-B', '-c', script, str(path)], capture_output=True, text=True, timeout=30)

    def test_as_protocol_source_with_the_copys_parent_on_the_path(self):
        got = self.run_python('import sys; sys.path.insert(0, sys.argv[1]); from protocol import source, replay; '
                              'print(source.replay is replay, source.__name__)', ROOT)
        self.assertEqual((got.stdout.strip(), got.returncode), ('True protocol.source', 0), got.stderr)

    def test_as_source_with_protocol_itself_on_the_path(self):
        got = self.run_python('import sys; sys.path.insert(0, sys.argv[1]); import source, replay; '
                              'print(source.replay is replay, len(source.Source("r", build="b").connect().take()))', ROOT / 'protocol')
        self.assertEqual((got.stdout.strip(), got.returncode), ('True 1', 0), got.stderr)


if __name__ == '__main__':
    unittest.main()
