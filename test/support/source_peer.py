"""A router as small as one can be, for test/source-hop-live.test.mjs: the Python source library
(protocol/source.py) hosted over stdin and stdout, as protocol/README.md, *A source in Python*, hosts
it over a socket. It owns the kind `job`: a doc is made when a hub first wants it, changes once on
another thread a moment later, and takes the action `set` as a patch. Each hook is one JSON line on
stderr, so the test reads what the host was told.

Run as `python3 -I -B source_peer.py <directory that holds protocol/>`.
"""
import json
import sys
import threading

sys.path.insert(0, sys.argv[1])
from protocol import source  # noqa: E402


def told(what, **more):
    sys.stderr.write(json.dumps({'hook': what, **more}) + '\n')
    sys.stderr.flush()


def wanted(kind, key):
    told('wanted', kind=kind, key=key)
    router.commit([{'kind': kind, 'key': key, 'data': {'state': 'queued', 'n': 1}}])
    threading.Timer(0.05, router.commit, [[{'kind': kind, 'key': key, 'patch': {'state': 'running'}}]]).start()


def unwanted(kind, key):
    told('unwanted', kind=kind, key=key)


def method(action):
    told('method', name=action.name, actor=action.actor, req=action.req)
    if action.name != 'set':
        raise source.Refusal('denied', 'this router takes set alone')
    action.commit([{'kind': action.kind, 'key': action.key, 'patch': action.params}])
    action.done({'took': sorted(action.params)})


router = source.Source('router:live', build='peer-1', on_wanted=wanted, on_unwanted=unwanted, on_method=method)
ready = threading.Event()
conn = router.connect(lambda c: ready.set())


def write():
    while not conn.drained:
        ready.wait()
        ready.clear()
        for line in conn.take():
            sys.stdout.buffer.write(line.encode())
        sys.stdout.buffer.flush()


writer = threading.Thread(target=write)
writer.start()
try:
    for line in sys.stdin.buffer:
        conn.receive(line)
finally:
    conn.end()
    ready.set()
    writer.join()
