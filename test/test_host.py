"""The optional event-loop host, protocol/host.py: one thread hosts a Source over sockets, waits until
the library's deadline rather than for a fixed period, handles partial reads and writes, and closes a
transport once the library is done with it. Run with unittest or pytest."""
import json
import shutil
import subprocess
import socket
import sys
import threading
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
from protocol import host, source, testhub  # noqa: E402

HELLO = {'type': 'hello', 'proto': 2, 'build': 'h', 'actor': 'router:r1'}


class Clock:
    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now


class HubEnd:
    """The hub's end of a socketpair, read without blocking."""

    def __init__(self, sock):
        self.sock = sock
        self.sock.setblocking(False)
        self.buf = b''
        self.eof = False

    def send(self, msg):
        self.sock.sendall((json.dumps(msg) + '\n').encode())

    def lines(self):
        """returns the messages that arrived since the last call."""
        while True:
            try:
                got = self.sock.recv(65536)
            except BlockingIOError:
                break
            if not got:
                self.eof = True
                break
            self.buf += got
        *whole, self.buf = self.buf.split(b'\n')
        return [json.loads(line) for line in whole]


def hosted(test, src, **options):
    """returns a Host of `src` with one connection, and the hub's end of it; both close after `test`."""
    h = host.Host(src, **options)
    mine, theirs = socket.socketpair()
    conn = h.add(mine)
    hub = HubEnd(theirs)
    test.addCleanup(theirs.close)
    test.addCleanup(lambda: h.closed or h._shutdown())
    return h, conn, hub


def pair(test):
    clock = Clock()
    src = source.Source('router:r1', build='s', ver_base='r1-a', clock=clock)
    h, conn, hub = hosted(test, src)
    h.step(0)
    return src, h, conn, hub, clock


def types(msgs):
    return [m['type'] for m in msgs]


class TheWait(unittest.TestCase):
    def test_the_wait_ends_at_the_library_deadline(self):
        src, h, conn, hub, clock = pair(self)
        self.assertEqual(types(hub.lines()), ['welcome'])
        self.assertEqual(h.timeout(), src.deadline() - clock.now)
        self.assertEqual(h.timeout(), 20)  # alive is the first thing due; nothing wakes it sooner
        clock.now = 7
        self.assertEqual(h.timeout(), 13)

    def test_with_nothing_connected_it_waits_without_end(self):
        h = host.Host(source.Source('router:r1', build='s', clock=Clock()))
        self.addCleanup(h._shutdown)
        self.assertIsNone(h.timeout())


class Heartbeat(unittest.TestCase):
    def test_an_idle_connection_says_alive_at_its_deadline(self):
        src, h, conn, hub, clock = pair(self)
        hub.lines()
        hub.send(HELLO)
        clock.now = 5
        h.step(0.5)
        clock.now = 19.9
        h.step(0)
        self.assertEqual(hub.lines(), [])
        clock.now = 20
        h.step(0)
        self.assertEqual(types(hub.lines()), ['alive'])
        self.assertEqual(h.timeout(), 20)

    def test_a_silent_hub_is_ended_and_its_socket_closed(self):
        closed = []
        clock = Clock()
        src = source.Source('router:r1', build='s', clock=clock)
        h, conn, hub = hosted(self, src, on_closed=closed.append)
        h.step(0)
        for clock.now in (20, 40):
            h.step(0)
        clock.now = 60
        h.step(0)
        self.assertTrue(conn.ended)
        self.assertEqual(closed, [conn])
        hub.lines()
        self.assertTrue(hub.eof)


class Shutdown(unittest.TestCase):
    def test_stop_says_offline_and_closes_once_drained(self):
        src, h, conn, hub, clock = pair(self)
        hub.send(HELLO)
        h.step(0.5)
        src.stop()
        h.step(0)
        self.assertEqual(types(hub.lines()), ['welcome', 'offline'])
        self.assertTrue(conn.drained)
        self.assertTrue(hub.eof)
        self.assertEqual(h.peers, {})

    def test_a_hub_that_closes_ends_the_connection(self):
        src, h, conn, hub, clock = pair(self)
        hub.sock.close()
        h.step(0.5)
        self.assertTrue(conn.ended)
        self.assertEqual(h.peers, {})


class PartialIO(unittest.TestCase):
    def test_a_line_split_across_reads_is_received_whole(self):
        src, h, conn, hub, clock = pair(self)
        hub.lines()
        line = (json.dumps(HELLO) + '\n').encode()
        hub.sock.sendall(line[:7])
        h.step(0.5)
        self.assertFalse(conn.hello)
        hub.sock.sendall(line[7:])
        h.step(0.5)
        self.assertTrue(conn.hello)
        self.assertIsNone(conn.violation)

    def test_output_larger_than_the_socket_buffer_arrives_whole(self):
        src, h, conn, hub, clock = pair(self)
        hub.send(HELLO)
        hub.send({'type': 'sub', 'id': 1, 'kind': 'board', 'key': 'b1'})
        h.step(0.5)
        big = 'x' * 4_000_000
        src.commit([{'kind': 'board', 'key': 'b1', 'data': {'big': big}}])
        h.step(0)
        peer = h.peers[conn]
        self.assertTrue(peer.outbox, 'the socket took part of the line')
        self.assertTrue(peer.events & host.selectors.EVENT_WRITE)
        got = []
        end = time.monotonic() + 10
        while not any(m['type'] == 'ready' for m in got) and time.monotonic() < end:
            got += hub.lines()
            h.step(0.05)
        tx = [m for m in got if m['type'] == 'tx']
        self.assertEqual(tx[0]['changes'][0]['data'], {'big': big})
        self.assertEqual(peer.events, host.selectors.EVENT_READ)


class OtherThreads(unittest.TestCase):
    def run_loop(self, h):
        t = threading.Thread(target=h.run, daemon=True)
        t.start()
        self.addCleanup(t.join, 5)
        self.addCleanup(h.close)

    def wait_for(self, hub, kind):
        got, end = [], time.monotonic() + 5
        while time.monotonic() < end:
            got += hub.lines()
            if any(m['type'] == kind for m in got):
                return got
            time.sleep(0.01)
        self.fail(f'no {kind} within 5 s: {got}')

    def test_a_commit_from_another_thread_wakes_the_wait(self):
        src = source.Source('router:r1', build='s')
        h, conn, hub = hosted(self, src)
        self.run_loop(h)
        hub.send(HELLO)
        hub.send({'type': 'sub', 'id': 1, 'kind': 'board', 'key': 'b1'})
        self.wait_for(hub, 'welcome')
        start = time.monotonic()
        src.commit([{'kind': 'board', 'key': 'b1', 'data': {'n': 1}}])
        self.wait_for(hub, 'tx')
        self.assertLess(time.monotonic() - start, 5, 'the loop did not sleep until the 20 s deadline')

    def test_a_paced_commit_goes_at_its_due_moment_after_rearm(self):
        src = source.Source('router:r1', build='s')
        h, conn, hub = hosted(self, src)
        self.run_loop(h)
        hub.send(HELLO)
        hub.send({'type': 'sub', 'id': 1, 'kind': 'board', 'key': 'b1'})
        src.commit([{'kind': 'board', 'key': 'b1', 'data': {'n': 1}}])
        self.wait_for(hub, 'tx')
        start = time.monotonic()
        self.assertIsNone(src.commit([{'kind': 'board', 'key': 'b1', 'data': {'n': 2}}], pace=0.3))
        h.rearm()
        got = self.wait_for(hub, 'tx')
        self.assertGreaterEqual(time.monotonic() - start, 0.25)
        self.assertEqual([m['changes'][0]['data'] for m in got if m['type'] == 'tx'], [{'n': 2}])

    def test_close_ends_every_connection(self):
        src = source.Source('router:r1', build='s')
        h, conn, hub = hosted(self, src)
        t = threading.Thread(target=h.run, daemon=True)
        t.start()
        self.wait_for(hub, 'welcome')
        h.close()
        t.join(5)
        self.assertFalse(t.is_alive())
        self.assertTrue(conn.ended)
        hub.lines()
        self.assertTrue(hub.eof)


def node_runs():
    node = shutil.which('node')
    if not node:
        return False
    out = subprocess.run([node, '-e', 'process.stdout.write(String(typeof process.getBuiltinModule))'],
                         capture_output=True, text=True, check=False)
    return out.stdout == 'function'


@unittest.skipUnless(node_runs(), 'needs Node 22.3 or later')
class TheReadme(unittest.TestCase):
    def test_the_event_loop_example_runs_against_a_hub(self):
        text = (Path(__file__).parent.parent / 'protocol' / 'README.md').read_text()
        section = text[text.index('### One event loop instead of threads'):]
        start = section.index('```python\n') + 10
        code = section[start:section.index('\n```', start)]
        with testhub.Hub(sources=[{'name': 'r1', 'actor': 'router:r1', 'kinds': ['job']}]) as hub:
            closed = []
            scope = {'derive': None, 'drop': None, 'run': None, 'lost': closed.append, 'HUB_SOCKET': hub.socket('r1')}
            exec(compile(code, 'protocol/README.md', 'exec'), scope)  # noqa: S102 - the copy's own example
            try:
                hub.tab('t1', {'type': 'sub', 'id': 1, 'kind': 'job', 'key': 'j1'})
                hub.wait(lambda e: e.get('source') == 'r1' and (e.get('sent') or {}).get('type') == 'sub')
                scope['on_progress']('j1', {'done': 1})
                tx = hub.wait(lambda e: e.get('source') == 'r1' and (e.get('got') or {}).get('type') == 'tx')
                self.assertEqual(tx['got']['changes'][0]['data'], {'done': 1})
            finally:
                scope['loop'].close()
                end = time.monotonic() + 5
                while not closed and time.monotonic() < end:
                    time.sleep(0.01)
        self.assertEqual(len(closed), 1)


class Optional(unittest.TestCase):
    def test_the_library_itself_still_creates_no_socket_thread_or_timer(self):
        before = threading.active_count()
        src = source.Source('router:r1', build='s')
        conn = src.connect()
        src.tick()
        self.assertEqual(threading.active_count(), before)
        self.assertNotIn('host', vars(source))
        self.assertEqual(len(conn.take()), 1)


if __name__ == '__main__':
    unittest.main()
