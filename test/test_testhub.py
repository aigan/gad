"""The test hub a Python test starts (protocol/testhub.py, gad/test-hub.mjs): a reader that owns no docs
reads and acts through it, and one Python source linked to a proto-1 hub and a proto-2 hub at once keeps
its own reads and acts on proto 2, also across reconnection.

It imports the copy from `GAD_EXPORT` when that is set, the directory an export of gad/ and protocol/ was
unpacked into (tools/check-export.mjs), and from this checkout otherwise. Run with unittest or pytest."""
import contextlib
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

COPY = Path(os.environ.get('GAD_EXPORT') or Path(__file__).parent.parent)
sys.path.insert(0, str(COPY))
from protocol import source, testhub  # noqa: E402

# @tt-exercises gad/memory-source.mjs


def node_runs():
    node = shutil.which('node')
    if not node:
        return False
    out = subprocess.run([node, '-e', 'process.stdout.write(String(typeof process.getBuiltinModule))'],
                         capture_output=True, text=True, check=False)
    return out.stdout == 'function'


def until(test, what, timeout=10.0):
    """returns `test()` once it is truthy; the library calls back on its own threads, so a test polls."""
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        got = test()
        if got:
            return got
        time.sleep(0.01)
    raise AssertionError(f'timed out waiting for {what}')


def data(read):
    doc = read.doc
    return doc and not doc['cached'] and doc['data']


@unittest.skipUnless(node_runs(), 'needs node 22.3 or later on the path')
class TestHub(unittest.TestCase):
    def test_the_hub_starts_from_the_copy_and_leaves_nothing_behind(self):
        self.assertTrue(testhub.PROGRAM.startswith(str(COPY)), testhub.PROGRAM)
        hub = testhub.Hub(sources=[{'name': 'reader', 'actor': 'tool:reader'}])
        with hub:
            path = hub.socket('reader')
            self.assertTrue(os.path.exists(path))
            proc = hub.proc
        self.assertIsNotNone(proc.returncode)
        self.assertFalse(os.path.exists(os.path.dirname(path)))

    def test_a_failed_test_also_ends_the_process(self):
        with self.assertRaises(ZeroDivisionError):
            with testhub.Hub(sources=[{'name': 'reader', 'actor': 'tool:reader'}]) as hub:
                proc, folder = hub.proc, hub.dir
                1 / 0
        self.assertIsNotNone(proc.returncode)
        self.assertFalse(os.path.exists(folder))

    def test_a_hub_that_cannot_start_says_why(self):
        hub = testhub.Hub(program=str(COPY / 'gad' / 'no-such-program.mjs'))
        with self.assertRaises(RuntimeError):
            hub.start()
        self.assertIsNone(hub.dir)

    def test_a_long_temporary_directory_still_starts(self):
        with tempfile.TemporaryDirectory() as base:
            long = os.path.join(base, 'x' * 100)
            os.mkdir(long)
            with mock.patch.object(tempfile, 'tempdir', long):
                with testhub.Hub(sources=[{'name': 'svc', 'actor': 'tool:svc'},
                                          {'name': 'reader', 'actor': 'tool:reader'}]) as hub:
                    paths = [hub.socket('svc'), hub.socket('reader')]
                    self.assertTrue(all(os.path.exists(p) for p in paths))
                    self.assertEqual({os.path.dirname(os.path.dirname(p)) for p in paths}, {'/tmp'})
                    self.assertNotEqual(*paths)
            self.assertEqual(os.listdir(long), [])

    def test_a_socket_path_too_long_anywhere_is_named(self):
        hub = testhub.Hub(sources=[{'name': 'n' * 120, 'actor': 'tool:reader'}])
        with self.assertRaisesRegex(ValueError, f'n{{120}}\\.sock.*{testhub.SOCKET_PATH_MAX}'):
            hub.start()
        self.assertIsNone(hub.dir)

    def test_the_example_in_the_readme_runs(self):
        text = (COPY / 'protocol' / 'README.md').read_text()
        section = text[text.index('## Testing against a hub'):]
        start = section.index('```python\n') + 10
        code = section[start:section.index('\n```', start)]
        scope = {}
        exec(compile(code, 'protocol/README.md', 'exec'), scope)  # noqa: S102 - the copy's own example
        scope['test_a_tool_reads_the_board']()

    def test_a_reader_that_owns_no_docs_reads_acts_and_releases(self):
        with contextlib.ExitStack() as stack:
            hub = stack.enter_context(testhub.Hub(docs=[{'kind': 'board', 'key': 'b1', 'data': {'title': 'one'}}],
                                                  sources=[{'name': 'reader', 'actor': 'tool:reader'}]))
            reader = source.Source('tool:reader', build='test')
            link = testhub.connect(reader, hub.socket('reader'))
            stack.callback(link.close)
            until(lambda: link.conn.hello, 'the hub\'s hello')
            self.assertEqual(link.conn.spoken, 2)

            read = reader.read('board', 'b1')
            self.assertEqual(until(lambda: data(read), 'the doc'), {'title': 'one'})
            self.assertEqual(read.doc['owner'], 'hub:test')

            hub.commit([{'kind': 'board', 'key': 'b1', 'patch': {'title': 'two'}}])
            until(lambda: (data(read) or {}).get('title') == 'two', 'the update')

            results = []
            reader.act('board', 'b1', 'set', {'n': 1}, on_result=results.append)
            result = until(lambda: results and results[0], 'the answer of the action')
            self.assertNotIn('error', result)
            until(lambda: (data(read) or {}).get('n') == 1, 'the change of the action')

            read.release()
            hub.wait(lambda e: e.get('source') == 'reader' and e.get('got', {}).get('type') == 'unsub')
            link.close()
            hub.wait(lambda e: e.get('source') == 'reader' and e.get('state') == 'down')
            sent = [m['type'] for m in hub.got(source='reader')]
            self.assertEqual(sent[0], 'welcome')
            self.assertEqual([t for t in sent if t in ('sub', 'unsub', 'method')], ['sub', 'method', 'unsub'])

    def test_a_source_linked_at_proto_1_and_proto_2_reads_and_acts_on_proto_2_alone(self):
        with contextlib.ExitStack() as stack:
            old = stack.enter_context(testhub.Hub(docs=[{'kind': 'board', 'key': 'b1', 'data': {'at': 'old'}}],
                                                  sources=[{'name': 'src', 'actor': None, 'kinds': ['job']}]))
            new = stack.enter_context(testhub.Hub(docs=[{'kind': 'board', 'key': 'b1', 'data': {'at': 'new'}},
                                                        {'kind': 'board', 'key': 'b2', 'data': {'at': 'new'}}],
                                                  sources=[{'name': 'src', 'actor': 'source:r1', 'kinds': ['job']}]))
            src = source.Source('source:r1', build='test', docs=[{'kind': 'job', 'key': 'j1', 'data': {'state': 'queued'}}])
            links = []

            def link(hub):
                one = testhub.connect(src, hub.socket('src'))
                stack.callback(one.close)
                until(lambda: one.conn.hello, 'the hub\'s hello')
                links.append(one)
                return one

            # The proto-1 connection is the newest, so a source that took the newest would read there.
            to_new = link(new)
            to_old = link(old)
            self.assertEqual((to_new.conn.spoken, to_old.conn.spoken), (2, 1))

            read = src.read('board', 'b1')
            self.assertEqual(until(lambda: data(read), 'the doc'), {'at': 'new'})
            results = []
            src.act('board', 'b1', 'set', {'n': 1}, on_result=results.append)
            until(lambda: results, 'the answer of the first action')

            # Both hubs read the source's own doc.
            for hub in (old, new):
                hub.tab('t', {'type': 'sub', 'id': 1, 'kind': 'job', 'key': 'j1'})
                hub.wait(lambda e: e.get('tab') == 't' and e.get('got', {}).get('type') == 'tx'
                         and any(ch.get('data') == {'state': 'queued'} for ch in e['got']['changes']))

            # The proto-2 hub drops the source: its read is unconfirmed and an action waits; none goes to proto 1.
            new.drop('src')
            until(lambda: to_new.ended, 'the dropped connection to end')
            until(lambda: read.doc['cached'], 'the read doc to be unconfirmed')
            src.act('board', 'b1', 'set', {'n': 2}, on_result=results.append)
            self.assertFalse(to_old.ended)

            link(new)
            until(lambda: len(results) == 2, 'the waiting action to run on the reconnected hub')
            self.assertEqual([r.get('error') for r in results], [None, None])
            until(lambda: (data(read) or {}).get('n') == 2, 'the read doc to resume with the action\'s change')

            # The proto-1 connection is again the newest, and a new read still goes to proto 2.
            to_old.close()
            link(old)
            second = src.read('board', 'b2')
            self.assertEqual(until(lambda: data(second), 'the second doc'), {'at': 'new'})
            # The doc can arrive on the socket before the hub's report of this `sub` is read from its stdout.
            new.wait(lambda e: e.get('source') == 'src' and e.get('got', {}).get('type') == 'sub' and e['got'].get('key') == 'b2')

            asked = [m['type'] for m in old.got(source='src') if m['type'] in ('sub', 'unsub', 'method')]
            self.assertEqual(asked, [])
            self.assertEqual([m['type'] for m in new.got(source='src') if m['type'] in ('sub', 'method')],
                             ['sub', 'method', 'sub', 'method', 'sub'])


if __name__ == '__main__':
    unittest.main()
