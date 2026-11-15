"""One thread hosting a `protocol.source.Source` over sockets with `selectors` (epoll on Linux).

This helper is optional. `source.py` opens no socket, starts no thread and sets no timer, and the
threaded host in protocol/README.md stays a complete alternative. Copy this file with the directory
when one event loop suits the source better than a thread per connection.

The loop waits for a socket to become readable or writable, for a wake from another thread, or for
`Source.deadline()`, whichever comes first. The deadline is the next moment the protocol owes
something (`alive`, the end of a silent connection, `working`, the end of a wanted window, a paced
change); the loop does not wake up periodically to look for changes.

The consumer still owns the transport around it: it dials or accepts, decides who may connect, hands
the connected socket to `add`, and decides from `on_closed` whether and when to connect again.
protocol/README.md, *One event loop instead of threads*, shows it in use.

It needs Python 3.11 or later and imports nothing outside the standard library and `protocol`.
"""
import selectors
import socket
import threading

from . import source as _source

READ_SIZE = 65536


class _Peer:
    """One socket and the library connection it carries."""

    def __init__(self, sock):
        self.sock = sock
        self.conn = None
        self.inbox = b''  # what was read after the last line feed
        self.outbox = b''  # what was taken from the library and not written yet
        self.drained_at = None  # when the library was done with it while `outbox` still held bytes
        self.events = 0


class Host:
    """Hosts the connections of one `Source` on the thread that calls `run` or `step`.

    `selector` defaults to `selectors.DefaultSelector()`. `on_closed(conn)` is called on the loop thread
    after a connection's socket was closed, by the hub, by the library or by `close`.

    Call the library from any thread. A call that queues lines for a connection wakes the loop through
    the `wake` callback this host gives `Source.connect`. A call that queues nothing but moves the next
    deadline earlier, a `commit(..., pace=)` that held its change, needs `rearm()` from a thread other
    than the loop's."""

    def __init__(self, source, *, selector=None, on_closed=None):
        self.source = source
        self.on_closed = on_closed
        self.selector = selector or selectors.DefaultSelector()
        self.peers = {}  # Connection → _Peer, registered with the selector; read and changed on the loop's thread
        self.closed = False
        self._lock = threading.Lock()
        self._added = []  # sockets `add` handed over, not registered yet
        self._woken = set()  # connections with lines to take or that ended
        self._thread = None  # the loop's thread, once it turned
        self._poke_r, self._poke_w = socket.socketpair()
        self._poke_r.setblocking(False)
        self._poke_w.setblocking(False)
        self.selector.register(self._poke_r, selectors.EVENT_READ)

    # From any thread.

    def add(self, sock):
        """Connects the source over `sock`, an already connected stream socket; returns the `Connection`.
        The socket is the host's from here on: it closes it."""
        sock.setblocking(False)
        peer = _Peer(sock)
        peer.conn = self.source.connect(self._wake)
        with self._lock:
            self._added.append(peer)
        self.rearm()
        return peer.conn

    def rearm(self):
        """Makes the loop compute its wait again: call it after a call into the library, on another thread,
        that queued no line but may have moved the deadline earlier."""
        if threading.current_thread() is self._thread:
            return
        try:
            self._poke_w.send(b'.')
        except (BlockingIOError, OSError):
            pass  # a poke is pending already, or the host is closed

    def close(self):
        """Ends the loop: `run` returns, and its thread ends every connection and closes every socket."""
        self.closed = True
        self.rearm()

    # On the loop's thread.

    def run(self):
        """Turns until `close`; then ends every connection and closes its socket."""
        try:
            while not self.closed:
                self.step()
        finally:
            self._shutdown()

    def timeout(self):
        """returns the seconds until the next moment something is due, or None when nothing is: the wait
        the next turn takes when no socket and no wake comes first."""
        due = [d for d in [self.source.deadline()] if d is not None]
        due += [p.drained_at + _source.SILENCE_S for p in self.peers.values() if p.drained_at is not None]
        return max(min(due) - self.source.clock(), 0) if due else None

    def step(self, timeout=...):
        """One turn: waits up to `timeout` seconds (by default `timeout()`), then reads, ticks and writes
        what is due. A hook's exception is raised once the turn is done, the first one when several were."""
        self._thread = threading.current_thread()
        failures = []
        self._register()
        for key, mask in self.selector.select(self.timeout() if timeout is ... else timeout):
            if key.fileobj is self._poke_r:
                self._drain_pokes()
                continue
            peer = key.data
            if mask & selectors.EVENT_READ:
                self._read(peer, failures)
            if mask & selectors.EVENT_WRITE:
                self._woken.add(peer.conn)
        due = self.source.deadline()
        if due is not None and self.source.clock() >= due:
            self._call(self.source.tick, failures)
        self._register()  # a hook may have added a socket
        self._flush()
        if failures:
            raise failures[0]

    def _wake(self, conn):
        with self._lock:
            self._woken.add(conn)
        self.rearm()

    def _register(self):
        with self._lock:
            added, self._added = self._added, []
        for peer in added:  # `peers` changes only on the loop's thread
            peer.events = selectors.EVENT_READ
            self.selector.register(peer.sock, peer.events, peer)
            self.peers[peer.conn] = peer
            with self._lock:
                self._woken.add(peer.conn)  # its wakes came before the loop knew the peer

    def _drain_pokes(self):
        try:
            while self._poke_r.recv(4096):
                pass
        except BlockingIOError:
            pass

    def _call(self, f, failures, *args):
        try:
            f(*args)
        except Exception as e:  # a hook's failure is the host's, raised after the turn
            failures.append(e)

    def _read(self, peer, failures):
        try:
            got = peer.sock.recv(READ_SIZE)
        except BlockingIOError:
            return
        except OSError:
            got = b''
        if not got:  # the hub closed, or the transport went
            self._call(peer.conn.end, failures)
            self._close(peer)
            return
        peer.inbox += got
        while not peer.conn.ended:
            at = peer.inbox.find(b'\n')
            if at < 0:
                break
            line, peer.inbox = peer.inbox[:at + 1], peer.inbox[at + 1:]
            self._call(peer.conn.receive, failures, line)

    def _flush(self):
        while True:
            with self._lock:
                woken, self._woken = self._woken, set()
            if not woken:
                break
            self._write(woken)
        for peer in [p for p in self.peers.values() if p.drained_at is not None]:
            if self.source.clock() >= peer.drained_at + _source.SILENCE_S:
                self._close(peer)  # the hub has not read the last lines for 60 s

    def _write(self, woken):
        for conn in woken:
            peer = self.peers.get(conn)
            if peer is None:  # closed, or added since this turn registered sockets: that turn wakes it
                continue
            while True:
                if not peer.outbox:
                    # Take only when the last lines are written: what stays queued is the library's, whose
                    # 60 s bound on a hub that does not read then applies (`Connection.drained`).
                    peer.outbox = ''.join(conn.take()).encode()
                    if not peer.outbox:
                        break
                try:
                    sent = peer.sock.send(peer.outbox)
                except BlockingIOError:
                    break
                except OSError:
                    conn.end()
                    peer.outbox = b''
                    break
                peer.outbox = peer.outbox[sent:]
                if peer.outbox:
                    break  # the socket's buffer is full: wait until it is writable
            if conn.drained:
                if not peer.outbox:
                    self._close(peer)
                    continue
                if peer.drained_at is None:
                    peer.drained_at = self.source.clock()
            want = selectors.EVENT_READ | (selectors.EVENT_WRITE if peer.outbox or conn.pending else 0)
            if want != peer.events:
                peer.events = want
                self.selector.modify(peer.sock, want, peer)

    def _close(self, peer):
        if self.peers.pop(peer.conn, None) is None:
            return
        try:
            self.selector.unregister(peer.sock)
        except (KeyError, ValueError):
            pass
        peer.sock.close()
        if self.on_closed:
            self.on_closed(peer.conn)

    def _shutdown(self):
        self._register()
        for peer in list(self.peers.values()):
            peer.conn.end()
            self._close(peer)
        self.selector.close()
        self._poke_r.close()
        self._poke_w.close()
