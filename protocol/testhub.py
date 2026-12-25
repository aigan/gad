"""A Gad hub for a Python test, and a Python source connected to it over a Unix socket.

`Hub` starts `gad/test-hub.mjs` in a Node process: Gad's own hub over in-memory docs, with one Unix
socket per source the test connects. `connect` hosts one connection of a `protocol.source.Source`
on such a socket. A reader is a `Source` that owns no docs: it reads and acts through the hub on
its source connection, which the hub admits as the actor the hub's config names for that socket,
at proto 2. protocol/README.md, *Testing against a hub*, shows a test.

It needs `gad/` from the same gad commit beside this directory, Node 22.3 or later on the path and
Python 3.11 or later. It imports nothing outside the standard library and `protocol`.
"""
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time

PROGRAM = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'gad', 'test-hub.mjs')
# The longest Unix socket path in bytes. A longer one is cut short, so two sockets can get one address.
SOCKET_PATH_MAX = 107 if sys.platform.startswith('linux') else 103


class Hub:
    """One hub process. `docs` are its in-memory docs, `{kind, key, data}`, on which every actor may
    run `set`. Each of `sources`, `{name, actor, kinds}`, is a socket a source connects to: `actor`
    is who the hub serves that source as when it reads, a string for proto 2 and None for proto 1
    (a hub that names no actor), and `kinds` are the kinds it owns, none for a reader. `program`
    is the path of `gad/test-hub.mjs`, by default the one beside this directory. `timeout` bounds
    each wait, in seconds.

    The sockets are in a new directory under the temporary directory, or under `/tmp` when a path
    there would be over `SOCKET_PATH_MAX`.

    Use it as a context manager. Leaving it, also by an exception, ends the process (killed when it
    does not end within `timeout`) and removes its socket directory."""

    def __init__(self, *, docs=(), sources=(), program=PROGRAM, node='node', timeout=10.0, ver_base='test-hub'):
        self.config = {'docs': list(docs), 'ver_base': ver_base,
                       'sources': [{'name': s['name'], 'actor': s.get('actor'), 'kinds': list(s.get('kinds', ()))} for s in sources]}
        self.program = program
        self.node = node
        self.timeout = timeout
        self.events = []  # everything the hub reported, in order
        self.sockets = {}  # source name → socket path
        self.dir = None
        self.proc = None
        self._seen = threading.Condition()
        self._ids = 0
        self._stderr = []
        self._threads = []

    def __enter__(self):
        self.start()
        return self

    def __exit__(self, *exc):
        self.close()

    def start(self):
        """Starts the process and returns once every socket listens."""
        self.dir = self._socket_dir()
        try:
            config = json.dumps({**self.config, 'dir': self.dir})
            self.proc = subprocess.Popen([self.node, self.program, config], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                         stderr=subprocess.PIPE, text=True, encoding='utf-8')
            self._threads = [threading.Thread(target=self._read, daemon=True),
                             threading.Thread(target=self._read_stderr, daemon=True)]
            for t in self._threads:
                t.start()
            self.sockets = self.wait(lambda e: 'ready' in e)['ready']
        except BaseException:
            self.close()
            raise

    def _socket_dir(self):
        """returns a new directory in which every source's socket path fits
        raises ValueError when a path is too long also under `/tmp`."""
        longest = max((f'{s["name"]}.sock' for s in self.config['sources']), key=lambda n: len(os.fsencode(n)), default='')
        for parent in (None, '/tmp'):
            folder = tempfile.mkdtemp(prefix='gad-hub-', dir=parent)
            path = os.path.join(folder, longest)
            size = len(os.fsencode(path))
            if size <= SOCKET_PATH_MAX:
                return folder
            os.rmdir(folder)
        raise ValueError(f'the socket path {path} is {size} bytes, over the limit of {SOCKET_PATH_MAX}')

    def close(self):
        """Ends the process and removes its sockets. Calling it again does nothing."""
        proc, self.proc = self.proc, None
        if proc is not None:
            try:
                proc.stdin.close()  # the program ends at the end of its stdin
            except OSError:
                pass
            try:
                proc.wait(self.timeout)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
            for t in self._threads:
                t.join(self.timeout)
            proc.stdout.close()
            proc.stderr.close()
        if self.dir is not None:
            shutil.rmtree(self.dir, ignore_errors=True)
            self.dir = None

    def socket(self, name):
        """returns the path of the socket the source `name` connects to."""
        return self.sockets[name]

    def wait(self, test, *, since=0):
        """returns the first event from index `since` on that `test` accepts, waiting for it
        raises TimeoutError after `timeout`, and RuntimeError when the process ended first."""
        end = time.monotonic() + self.timeout
        with self._seen:
            while True:
                for e in self.events[since:]:
                    if test(e):
                        return e
                if self.proc is None or self.proc.poll() is not None:
                    raise RuntimeError(f'the hub process ended: {"".join(self._stderr).strip()}')
                left = end - time.monotonic()
                if left <= 0:
                    raise TimeoutError(f'the hub reported nothing the test waits for; stderr: {"".join(self._stderr).strip()}')
                self._seen.wait(min(left, 0.5))

    def commit(self, changes):
        """Commits wire-form changes to the in-memory docs; returns the transaction's `ver_g`."""
        return self._call({'commit': changes})['ver_g']

    def tab(self, name, msg, *, actor=None):
        """Sends `msg` as the tab connection `name`, opened as `actor` (`tab:<name>`) by its first message."""
        self._call({'tab': name, 'send': msg, **({} if actor is None else {'actor': actor})})

    def drop(self, name):
        """Ends every connection of the source `name`, as a hub that lost them; returns how many."""
        return self._call({'drop': name})['dropped']

    def got(self, *, source=None, tab=None):
        """returns the messages the source `source` sent the hub, or the tab `tab` got, so far."""
        with self._seen:
            return [e['got'] for e in self.events if 'got' in e and (e.get('source') == source if source else e.get('tab') == tab)]

    def _call(self, cmd):
        with self._seen:
            self._ids += 1
            i = self._ids
        self.proc.stdin.write(json.dumps({'id': i, **cmd}) + '\n')
        self.proc.stdin.flush()
        answer = self.wait(lambda e: e.get('id') == i)
        if 'error' in answer:
            raise RuntimeError(answer['error'])
        return answer

    def _read(self):
        for line in self.proc.stdout:
            with self._seen:
                self.events.append(json.loads(line))
                self._seen.notify_all()
        with self._seen:
            self._seen.notify_all()

    def _read_stderr(self):
        for line in self.proc.stderr:
            self._stderr.append(line)


class Link:
    """One connection of a `Source` to a hub over a Unix socket, hosted as protocol/README.md, *A source
    in Python*, hosts one: a reader thread, a writer thread and a thread that ticks the source's clock.
    `conn` is the library's `Connection`. `close()` ends it and joins its threads."""

    def __init__(self, source, path):
        self.source = source
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.connect(path)
        self._ready = threading.Event()
        self._stop = threading.Event()
        self.conn = source.connect(self._wake)
        self._threads = [threading.Thread(target=f, daemon=True) for f in (self._write, self._read, self._clock)]
        for t in self._threads:
            t.start()

    @property
    def ended(self):
        """Whether the connection ended: closed here, by the hub or by the library."""
        return self.conn.ended

    def close(self, timeout=10.0):
        self.conn.end()
        self._stop.set()
        self._ready.set()
        self._shut()
        for t in self._threads:
            t.join(timeout)
        self.sock.close()

    def _shut(self):
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass

    def _wake(self, conn):
        self._ready.set()
        if conn.drained:
            self._shut()

    def _write(self):
        while not self.conn.drained:
            self._ready.wait()
            self._ready.clear()
            try:
                for line in self.conn.take():
                    self.sock.sendall(line.encode())
            except OSError:
                self.conn.end()
        self._shut()

    def _read(self):
        try:
            with self.sock.makefile('rb') as lines:
                for line in lines:
                    self.conn.receive(line)
        except (OSError, ValueError):
            pass  # the transport went under the reader
        finally:
            self.conn.end()
            self._ready.set()

    def _clock(self):
        while not self.conn.ended:
            due = self.source.deadline()
            wait = 1.0 if due is None else min(max(due - self.source.clock(), 0), 1.0)
            if self._stop.wait(wait):
                return
            self.source.tick()


def connect(source, path):
    """Connects `source` to the hub socket at `path`; returns its `Link`."""
    return Link(source, path)
