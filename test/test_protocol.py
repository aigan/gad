"""Replays every wire-protocol fixture (protocol/fixtures/) through the Python
reference replayer; test/protocol.test.mjs replays the same files in JS."""
import importlib.util
import unittest
from pathlib import Path

_spec = importlib.util.spec_from_file_location('replay', Path(__file__).parent.parent / 'protocol' / 'replay.py')
replay = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(replay)


class Fixtures(unittest.TestCase):
    def test_every_fixture(self):
        fixtures = replay.load_fixtures()
        self.assertGreater(len(fixtures), 20)
        for f in fixtures:
            with self.subTest(f['name']):
                self.assertEqual(replay.compare(f['expect'], replay.replay(f)), [])


class MergePatch(unittest.TestCase):
    def test_rfc7396(self):
        keep = {'deep': [1]}
        base = {'a': 1, 'b': {'c': 2, 'd': 3}, 'keep': keep}
        out = replay.merge_patch(base, {'a': None, 'b': {'c': 5}, 'e': [1, 2]})
        self.assertEqual(out, {'b': {'c': 5, 'd': 3}, 'keep': keep, 'e': [1, 2]})
        self.assertIs(out['keep'], keep)
        self.assertEqual(base, {'a': 1, 'b': {'c': 2, 'd': 3}, 'keep': keep})


if __name__ == '__main__':
    unittest.main()
