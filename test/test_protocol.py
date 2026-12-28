"""Replays every wire-protocol fixture (protocol/fixtures/) through the Python
reference replayer; test/protocol.test.mjs replays the same files in JS."""
import importlib.util
import json
import unittest
from pathlib import Path

_spec = importlib.util.spec_from_file_location('replay', Path(__file__).parent.parent / 'protocol' / 'replay.py')
replay = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(replay)


class Fixtures(unittest.TestCase):
    def test_every_fixture(self):
        # @tt-exercises protocol/replay.py
        fixtures = replay.load_fixtures()
        self.assertGreater(len(fixtures), 20)
        for f in fixtures:
            with self.subTest(f['name']):
                self.assertEqual(replay.compare(f['expect'], replay.replay(f)), [])


# test/link.test.mjs replays every accepted fixture through the link, whose `resync` leaves out a
# doc restored from the cache and a pushed doc no hold wants, so these fixtures' `expect` cannot
# list it. Both replayers do: test/protocol.test.mjs holds the same table.
RESYNC = {
    '30-list-answer-confirms-no-member': ['job/j1'],
    '31-older-push-confirms-nothing': ['job/j1'],
    '32-unmarked-body-confirms-nothing': ['job/j1'],
    '33-push-on-draining-connection': ['board/b2'],
}


class Resync(unittest.TestCase):
    def test_docs_still_to_resume(self):
        fixtures = {f['name']: f for f in replay.load_fixtures()}
        for name, want in RESYNC.items():
            with self.subTest(name):
                self.assertEqual(replay.replay(fixtures[name])['resync'], want)


# A drain during which both connections subscribe one doc, each on its own hub. The one driver of
# test/hub.test.mjs runs what every hub has received together, so the old connection is closed before
# the new one is answered and no fixture's `hub` section produces these: test/protocol.test.mjs holds
# the same two conversations.
B1 = {'kind': 'board', 'key': 'b1'}


def at(ver_g):
    return {'ver_base': 'r1-a', 'ver_g': ver_g}


def server(conn, msg):
    return {'from': 'server', 'conn': conn, 'msg': msg}


def client(conn, msg):
    return {'from': 'client', 'conn': conn, 'msg': msg}


def tx(conn, ver_g, body):
    return server(conn, {'type': 'tx', 'owner': 'source:r1', 'ver_base': 'r1-a', 'ver_g': ver_g, 'changes': [{**B1, **body}]})


def welcome(conn):
    return server(conn, {'type': 'welcome', 'ver_base': f'hub-{conn}', 'build': 'b1', 'actor': 'user:ann'})


# Connection 1 subscribes board/b1 and keeps an action open when its hub says offline; connection 2 sends the resume, id 3.
DRAIN = [
    {'event': 'connect'}, welcome(1), client(1, {'type': 'sub', 'id': 1, **B1}), tx(1, 4, {'data': {'cols': 3}}),
    server(1, {'type': 'ready', 'id': 1, 'version': at(4)}),
    client(1, {'type': 'method', 'id': 2, 'req': 't1.1', 'name': 'set', 'kind': 'board', 'key': 'b2', 'params': {'cols': 1}, 'version': None}),
    server(1, {'type': 'ack', 'id': 2}), server(1, {'type': 'offline'}),
    {'event': 'connect'}, welcome(2), client(2, {'type': 'sub', 'id': 3, **B1, 'version': at(4)}),
]
PATCH = {'patch': {'cols': 5}, 'base': 4}
PATCH_ON_5 = {'patch': {'cols': 5}, 'base': 5}


class GoneOnTwoConnections(unittest.TestCase):
    """A doc patched and then removed while two connections subscribe it."""

    def test_not_resumed_when_the_new_connection_closes_before_its_own_gone(self):
        got = replay.replay({'steps': DRAIN + [
            server(2, {'type': 'ready', 'id': 3, 'version': at(4), 'unchanged': True}),
            tx(1, 5, PATCH), tx(1, 6, {'gone': True}), tx(2, 5, PATCH), {'event': 'close', 'conn': 2}]})
        want = {'resync': [], 'docs': {'board/b1': {'gone': True, 'cached': False, 'version': at(6)}}}
        self.assertEqual(replay.compare(want, got), [])

    def test_resume_answered_by_what_its_own_connection_sent(self):
        got = replay.replay({'steps': DRAIN + [
            tx(1, 5, PATCH), tx(1, 6, {'gone': True}),
            tx(2, 5, {'data': {'cols': 5}}), server(2, {'type': 'ready', 'id': 3, 'version': at(5)}), tx(2, 6, {'gone': True})]})
        want = {'open': [2], 'resync': [], 'docs': {'board/b1': {'gone': True, 'cached': False, 'data': {'cols': 5}, 'version': at(6)}}}
        self.assertEqual(replay.compare(want, got), [])


# Wire rule 17: answers come in any order, except that requests of one order class about one doc are
# served in the order sent on their connection. test/protocol.test.mjs holds the same conversations.
B2 = {'kind': 'board', 'key': 'b2'}
START = [{'event': 'connect'}, welcome(1)]


def method(i):
    return {'type': 'method', 'id': i, 'req': f't1.{i}', 'name': 'set', **B1, 'params': {'cols': 1}, 'version': None}


class AnswerOrder(unittest.TestCase):
    """Requests of one order class about one doc keep their order."""

    def test_unflux_answered_while_the_flux_ahead_of_it_is_open(self):
        got = replay.replay({'steps': START + [
            client(1, {'type': 'flux', 'id': 1, **B1, 'field': 'cols', 'value': 4}),
            client(1, {'type': 'unflux', 'id': 2, **B1, 'field': 'cols'}), server(1, {'type': 'result', 'id': 2})]})
        self.assertEqual(replay.compare({'violation': {'code': 'answer_order', 'step': 4}}, got), [])

    def test_every_other_order_is_accepted(self):
        got = replay.replay({'steps': START + [
            client(1, {'type': 'sub', 'id': 1, **B1}), client(1, method(2)), server(1, {'type': 'ack', 'id': 2}),
            client(1, {'type': 'flux', 'id': 3, **B1, 'field': 'cols', 'value': 4}), client(1, {'type': 'unsub', 'id': 4, **B2}),
            server(1, {'type': 'result', 'id': 3}), server(1, {'type': 'ready', 'id': 4}),
            server(1, {'type': 'result', 'id': 2, 'versions': []}),
            {'event': 'connect'}, welcome(2), client(2, {'type': 'unsub', 'id': 5, **B1}), server(2, {'type': 'ready', 'id': 5}),
            tx(1, 4, {'data': {'cols': 3}}), server(1, {'type': 'ready', 'id': 1, 'version': at(4)})]})
        self.assertEqual(replay.compare({'open': [], 'docs': {'board/b1': {'version': at(4), 'cached': False}}}, got), [])


class FieldsBeforeTheWholeDoc(unittest.TestCase):
    """Wire rule 2: a change with no body builds on no version, so it applies only to a doc held current.
    A correct hub sends none ahead of the answer to a sub it has read, so no fixture's `hub` section produces
    these (fixture 88 is the shape it does): test/protocol.test.mjs holds the same two."""

    VIEWERS = {'viewers': ['user:bo']}

    def test_a_doc_whose_first_sub_is_open_takes_the_answer_at_that_version(self):
        got = replay.replay({'steps': START + [client(1, {'type': 'sub', 'id': 1, **B1}), tx(1, 5, self.VIEWERS),
            tx(1, 5, {'data': {'cols': 3}}), server(1, {'type': 'ready', 'id': 1, 'version': at(5)})]})
        want = {'open': [], 'resync': [], 'docs': {'board/b1': {'version': at(5), 'data': {'cols': 3}, 'cached': False}}}
        self.assertEqual(replay.compare(want, got), [])

    def test_a_cached_doc_takes_the_answer_to_its_resume_at_that_version(self):
        got = replay.replay({'steps': START + [client(1, {'type': 'sub', 'id': 1, **B1}), tx(1, 4, {'data': {'cols': 3}}),
            server(1, {'type': 'ready', 'id': 1, 'version': at(4)}), {'event': 'close'}, {'event': 'connect'}, welcome(2),
            client(2, {'type': 'sub', 'id': 2, **B1, 'version': at(4)}), tx(2, 6, self.VIEWERS),
            tx(2, 6, {'data': {'cols': 5}, **dict.fromkeys(replay.DOC_FIELDS)}), server(2, {'type': 'ready', 'id': 2, 'version': at(6)})]})
        want = {'open': [], 'resync': [], 'docs': {'board/b1': {'version': at(6), 'data': {'cols': 5}, 'cached': False}}}
        self.assertEqual(replay.compare(want, got), [])


class ReadyBesideALiveTx(unittest.TestCase):
    """Wire rule 5: `ready` names the version of the tx that answered the sub, and a live tx may pass it."""

    SUB = START + [client(1, {'type': 'sub', 'id': 1, **B1})]

    def test_live_whole_doc_tx_ahead_of_the_answering_tx(self):
        got = replay.replay({'steps': self.SUB + [
            tx(1, 6, {'data': {'cols': 5}}), tx(1, 5, {'data': {'cols': 3}}), server(1, {'type': 'ready', 'id': 1, 'version': at(5)})]})
        want = {'open': [], 'resync': [], 'docs': {'board/b1': {'version': at(6), 'data': {'cols': 5}, 'cached': False}}}
        self.assertEqual(replay.compare(want, got), [])

    def test_ready_naming_a_version_the_doc_came_at_only_as_a_patch(self):
        got = replay.replay({'steps': self.SUB + [
            tx(1, 5, {'data': {'cols': 3}}), tx(1, 6, PATCH_ON_5), server(1, {'type': 'ready', 'id': 1, 'version': at(6)})]})
        self.assertEqual(replay.compare({'violation': {'code': 'ready_version', 'step': 5}}, got), [])

    def test_ready_without_a_version_after_gone_though_the_doc_was_made_again(self):
        got = replay.replay({'steps': START + [
            client(1, {'type': 'sub', 'id': 1, **B1, 'version': at(4)}), tx(1, 5, {'gone': True}),
            tx(1, 6, {'data': {'cols': 1}, 'pushed': True}), server(1, {'type': 'ready', 'id': 1}),
            tx(1, 7, {'patch': {'cols': 2}, 'base': 6})]})
        want = {'open': [], 'docs': {'board/b1': {'version': at(7), 'data': {'cols': 2}, 'gone': False}}}
        self.assertEqual(replay.compare(want, got), [])


def working(conn, i):
    return server(conn, {'type': 'working', 'id': i})


class Working(unittest.TestCase):
    """Wire rule 18: `working` is a sign of life for a request still open on its connection, a
    method only after its ack. test/protocol.test.mjs holds the same conversations."""

    def test_accepted_for_a_sub_an_acked_method_and_a_held_unsub_also_after_offline(self):
        got = replay.replay({'steps': START + [
            client(1, {'type': 'sub', 'id': 1, **B1}), client(1, {'type': 'unsub', 'id': 2, **B1}), client(1, method(3)),
            server(1, {'type': 'ack', 'id': 3}), working(1, 1), working(1, 2), working(1, 3),
            server(1, {'type': 'offline'}), working(1, 3), working(1, 1)]})
        self.assertEqual(replay.compare({'open': [1, 2, 3], 'resync': [], 'docs': {}}, got), [])

    def test_refused_for_an_id_that_was_never_sent(self):
        got = replay.replay({'steps': START + [client(1, {'type': 'sub', 'id': 1, **B1}), working(1, 2)]})
        self.assertEqual(replay.compare({'violation': {'code': 'working_not_open', 'step': 3}}, got), [])

    def test_refused_on_another_connection_and_with_more_than_an_id(self):
        open_ = START + [client(1, {'type': 'sub', 'id': 1, **B1}), {'event': 'connect'}, welcome(2)]
        got = replay.replay({'steps': open_ + [working(2, 1)]})
        self.assertEqual(replay.compare({'violation': {'code': 'wrong_connection', 'step': 5}}, got), [])
        more = replay.replay({'steps': open_ + [server(1, {'type': 'working', 'id': 1, 'done': 0.5})]})
        self.assertEqual(replay.compare({'violation': {'code': 'shape', 'step': 5}}, more), [])


class Streams(unittest.TestCase):
    """Wire rules 19 and 20: an append is decided by its offset, and a stream comes in parts. The
    conversations are data, so test/protocol.test.mjs replays the very same ones."""

    def test_an_append_is_decided_by_its_offset(self):
        cases = json.loads((Path(__file__).parent.parent / 'protocol' / 'cases' / 'stream-cases.json').read_text())['cases']
        self.assertGreater(len(cases), 10)
        for case in cases:
            with self.subTest(case['name']):
                self.assertEqual(replay.compare(case['expect'], replay.replay({'steps': case['steps']})), [])


class Tentative(unittest.TestCase):
    """A tentative doc (wire § A change): the same data test/protocol.test.mjs and the link replay."""

    def test_a_tentative_doc_is_marked_and_stored_by_a_whole_doc_without_the_mark(self):
        cases = json.loads((Path(__file__).parent.parent / 'protocol' / 'cases' / 'tentative-cases.json').read_text())['cases']
        self.assertGreater(len(cases), 3)
        for case in cases:
            with self.subTest(case['name']):
                self.assertEqual(replay.compare(case['expect'], replay.replay({'steps': case['steps']})), [])


class LossUpstreamAndOrder(unittest.TestCase):
    def test_what_a_tab_lost_cannot_reach_or_is_sent_late(self):
        for file in ('lost-tx-cases', 'upstream-cases', 'result-order-cases'):
            cases = json.loads((Path(__file__).parent.parent / 'protocol' / 'cases' / f'{file}.json').read_text())['cases']
            self.assertGreater(len(cases), 2)
            for case in cases:
                with self.subTest(case['name']):
                    self.assertEqual(replay.compare(case['expect'], replay.replay({'steps': case['steps']})), [])


def message_of(step):
    return replay.from_line(step['line']) if 'line' in step else step['msg']


class SourceHop(unittest.TestCase):
    """The hop behind the hub (protocol/source.md): test/protocol.test.mjs replays the same fixtures."""

    def test_every_source_fixture(self):
        # @tt-exercises protocol/replay.py
        fixtures = replay.load_source_fixtures()
        self.assertGreater(len(fixtures), 20)
        for f in fixtures:
            with self.subTest(f['name']):
                self.assertEqual(f.get('hop'), 'source')
                self.assertEqual(replay.compare(f['expect'], replay.replay(f)), [])

    def test_a_message_survives_its_line(self):
        count = 0
        for f in replay.load_source_fixtures():
            for n, step in enumerate(f['steps']):
                if 'from' not in step:
                    continue
                with self.subTest(f['name'], step=n):
                    msg = message_of(step)
                    line = replay.to_line(msg)
                    self.assertEqual(line.count('\n'), 1)
                    self.assertEqual(replay.from_line(line), msg)
                    count += 1
        self.assertGreater(count, 100)

    def test_a_line_is_one_json_object_ended_by_one_line_feed(self):
        hello = '{"type":"hello","proto":1,"build":"h1"}'
        self.assertEqual(replay.from_line(hello + '\n'), {'type': 'hello', 'proto': 1, 'build': 'h1'})
        refused = {'no line feed': hello, 'two line feeds': hello + '\n\n', 'a line feed inside': '{"type":\n"alive"}\n',
                   'an array': '[{"type":"alive"}]\n', 'invalid JSON': '{"type":"alive"\n', 'NaN': '{"type":"flux","value":NaN}\n',
                   'not a string': {'type': 'alive'}}
        for name, line in refused.items():
            with self.subTest(name):
                with self.assertRaises(replay.Violation) as raised:
                    replay.from_line(line)
                self.assertEqual(raised.exception.code, 'shape')

    def test_only_a_hub_restarts(self):
        page = next(f for f in replay.load_fixtures() if not f['expect'].get('violation'))
        got = replay.replay({**page, 'steps': page['steps'] + [{'event': 'restart'}]})
        self.assertEqual(replay.compare({'violation': {'code': 'fixture', 'step': len(page['steps'])}}, got), [])
        closed = replay.replay({'steps': START + [{'event': 'close'}, {'event': 'restart'}]})
        self.assertEqual(replay.compare({'violation': {'code': 'fixture', 'step': 3}}, closed), [])

    def test_an_id_is_used_again_only_after_a_restart(self):
        one = [{'event': 'connect'},
               server(1, {'type': 'welcome', 'ver_base': 'r1-a', 'build': 's1', 'actor': 'hub', 'proto': 1, 'owner': 'source:r1'}),
               client(1, {'type': 'hello', 'proto': 1, 'build': 'h1'}), client(1, {'type': 'sub', 'id': 1, **B1}),
               {'event': 'close'}]
        two = [{**step, 'conn': 2} if 'from' in step else step for step in one[:4]]
        again = replay.replay({'hop': 'source', 'steps': one + two})
        self.assertEqual(replay.compare({'violation': {'code': 'duplicate_id', 'step': 8}}, again), [])
        restarted = replay.replay({'hop': 'source', 'steps': one + [{'event': 'restart'}] + two})
        self.assertEqual(replay.compare({'proto': 1, 'open': [1], 'resend': [], 'resync': [], 'docs': {}}, restarted), [])
        # A hub restarts with no connection open.
        early = replay.replay({'hop': 'source', 'steps': one[:4] + [{'event': 'restart'}]})
        self.assertEqual(replay.compare({'violation': {'code': 'fixture', 'step': 4}}, early), [])


class SourceReads(unittest.TestCase):
    """source.md, A source that reads: from proto 2 a source sends sub, unsub and method of its own."""

    JOB = {'kind': 'job', 'key': 'j1'}
    READ = {'type': 'sub', 'id': 1, **JOB}
    ACT = {'type': 'method', 'id': 2, 'req': 'r1.1', 'name': 'set', **JOB, 'params': {}, 'version': None}
    SENT = {'type': 'tx', 'owner': 'depot', 'ver_base': 'nx-a', 'ver_g': 7, 'changes': [{**JOB, 'data': {}}]}

    def code_of(self, sender, msg, hop):
        try:
            replay.check_message(sender, msg, hop)
        except replay.Violation as e:
            return e.code
        return None

    def s30(self):
        f = next(f for f in replay.load_source_fixtures() if f['name'].startswith('s30-'))
        again = [{'event': 'connect'}, *f['steps'][1:3], {'from': 'server', 'msg': self.READ}]
        return f['steps'], again

    def test_a_tabs_messages_and_a_hubs_answers_on_the_source_hop_alone(self):
        nosub = {'type': 'nosub', 'id': 1, 'error': {'class': 'not_found', 'why': ''}}
        both = [('server', m) for m in (self.READ, {'type': 'unsub', 'id': 1, **self.JOB}, self.ACT)]
        both += [('client', m) for m in (self.SENT, {'type': 'ready', 'id': 1}, {'type': 'ack', 'id': 2},
                                         {'type': 'working', 'id': 2}, {'type': 'result', 'id': 2, 'versions': []}, nosub)]
        for sender, msg in both:
            with self.subTest(msg['type']):
                self.assertIsNone(self.code_of(sender, msg, 'source'))
                self.assertEqual(self.code_of(sender, msg, 'page'), 'shape')

    def test_none_of_what_the_hop_leaves_out(self):
        at = {'ver_base': 'nx-a', 'ver_g': 7}
        refused = [
            ('server', {**self.READ, 'version': at, 'offset': {'stream': 's', 'end': 1}}),
            ('server', {**self.ACT, 'actor': 'source:r1'}),
            ('server', {'type': 'flux', 'id': 3, **self.JOB, 'field': 'state', 'value': 1}),
            ('server', {'type': 'viewed', **self.JOB}),
            ('client', {'type': 'nosub', 'id': 1, 'error': {'class': 'not_found', 'why': ''}, 'version': at}),
            ('client', {**self.SENT, 'changes': [{**self.JOB, 'data': {}, 'tentative': True}]}),
            ('client', {**self.SENT, 'changes': [{**self.JOB, 'append': {'stream': 's', 'at': 0, 'end': 1, 'items': [1]}}]}),
            ('client', {'type': 'hello', 'proto': 2, 'build': 'h2', 'actor': ''}),
        ]
        for sender, msg in refused:
            with self.subTest(msg=msg):
                self.assertEqual(self.code_of(sender, msg, 'source'), 'shape')

    def test_a_source_that_starts_again_forgets_what_it_read(self):
        steps, again = self.s30()
        got = replay.replay({'hop': 'source', 'steps': steps + [{'event': 'close'}, {'event': 'restart', 'of': 'source'}] + again})
        self.assertIsNone(got['violation'])
        self.assertEqual(got['reads']['docs'], {})
        self.assertEqual(got['reads']['open'], [1])
        self.assertTrue(got['docs']['board/b1']['cached'])

    def test_a_hub_that_starts_again_leaves_the_source_its_ids_and_docs(self):
        steps, again = self.s30()
        got = replay.replay({'hop': 'source', 'steps': steps + [{'event': 'close'}, {'event': 'restart'}] + again})
        self.assertEqual(replay.compare({'violation': {'code': 'duplicate_id', 'step': len(steps) + 5}}, got), [])
        held = replay.replay({'hop': 'source', 'steps': steps + [{'event': 'close'}, {'event': 'restart'}]})
        self.assertEqual(held['docs'], {})
        self.assertEqual(held['reads']['docs']['job/j1']['data']['state'], 'running')

    def test_a_restart_is_the_hubs_or_the_sources(self):
        got = replay.replay({'hop': 'source', 'steps': [{'event': 'restart', 'of': 'tab'}]})
        self.assertEqual(replay.compare({'violation': {'code': 'fixture', 'step': 0}}, got), [])

    def test_nothing_of_its_own_before_the_hubs_hello(self):
        steps, _ = self.s30()
        got = replay.replay({'hop': 'source', 'steps': [{'event': 'connect'}, steps[1], {'from': 'server', 'msg': self.READ}]})
        self.assertEqual(replay.compare({'violation': {'code': 'above_proto', 'step': 2}}, got), [])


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
