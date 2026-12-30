# @tt-about link
"""Reference replayer for the Gad wire protocol (protocol/wire.md), in Python.

The twin of protocol/replay.mjs: the same shape checks, conversation rules and
receiver model, with the same outcome shape, so both agree on every fixture in
protocol/fixtures/. Standard library only, so a hub in Python can copy
protocol/ and run it in its own tests.

A fixture with `hop: "source"` is a conversation of the hop behind the hub
(protocol/source.md), as the hub sees it: the hub is the client and a source
the server. It is replayed by the same rules with that document's changes.
"""
import json
from pathlib import Path
from types import SimpleNamespace

ERROR_CLASSES = ('not_found', 'denied', 'transient', 'internal')
REQUESTS = {'sub': ('ready', 'nosub'), 'unsub': ('ready',), 'method': ('result',),
            'flux': ('result',), 'unflux': ('result',)}
# Rule 17: requests of one class about one doc are served in the order sent on their connection. A method has none.
ORDER_CLASS = {'sub': 'sub', 'unsub': 'sub', 'flux': 'flux', 'unflux': 'flux'}
CHANGE_FIELDS = ('kind', 'key', 'data', 'patch', 'base', 'gone', 'append', 'by', 'members', 'flux', 'viewers', 'lock', 'not_live',
                 'pushed', 'tentative', 'deriving')
# source.md, A source that reads: the requests a source sends its hub, and what a hub sends it for them.
READS = ('sub', 'unsub', 'method')
ANSWERS = ('tx', 'ready', 'nosub', 'ack', 'working', 'result')
DOC_FIELDS = ('flux', 'viewers', 'lock', 'not_live')
FIXTURES = Path(__file__).parent / 'fixtures'
SOURCE_FIXTURES = Path(__file__).parent / 'source-fixtures'


class Violation(Exception):
    def __init__(self, code, why):
        super().__init__(f'{code}: {why}')
        self.code = code


def fail(code, why):
    raise Violation(code, why)


def is_obj(v):
    return isinstance(v, dict)


def is_str(v):
    return isinstance(v, str) and len(v) > 0


def is_int(v, least=0):
    # A number written 1.0 or 1e0 is the integer 1, as it is to a JSON parser that has one number type.
    return (isinstance(v, int) or isinstance(v, float) and v.is_integer()) and not isinstance(v, bool) and v >= least


def is_kind(v):
    """A doc's id is `kind/key`, split at its first slash, so a kind holds none."""
    return is_str(v) and '/' not in v


def fields(msg, required, optional=()):
    for f in required:
        if f not in msg:
            fail('shape', f"{msg['type']} lacks {f}")
    for f in msg:
        if f != 'type' and f not in required and f not in optional:
            fail('shape', f"{msg['type']} has unknown field {f}")


def check_ref(v, what):
    if not is_obj(v) or not is_kind(v.get('kind')) or not is_str(v.get('key')) or len(v) != 2:
        fail('shape', f'{what} is not {{kind, key}}')


def check_version(v, what):
    if not is_obj(v) or not is_str(v.get('ver_base')) or not is_int(v.get('ver_g')) or len(v) != 2:
        fail('shape', f'{what} is not {{ver_base, ver_g}}')


def check_error(v, what):
    if not is_obj(v) or v.get('class') not in ERROR_CLASSES or not isinstance(v.get('why'), str) or len(v) != 2:
        fail('shape', f'{what} is not {{class, why}} with a known class')


def check_offset(v):
    """Rule 19: the offset a tab holds of a stream, `{stream, end}`."""
    if not is_obj(v) or not is_str(v.get('stream')) or not is_int(v.get('end')) or len(v) != 2:
        fail('shape', 'a sub offset is {stream, end}')


def check_append(v):
    """Rule 19: `{stream, at, end, items, more?, earlier?}`, with `at` at or below `end`."""
    if not is_obj(v):
        fail('shape', 'an append is an object')
    fields({'type': 'append', **v}, ('stream', 'at', 'end', 'items'), ('more', 'earlier'))
    if not is_str(v['stream']):
        fail('shape', 'an append names its stream')
    if not is_int(v['at']) or not is_int(v['end']) or v['end'] < v['at']:
        fail('shape', 'an append runs from at to an end at or above it')
    if not isinstance(v['items'], list):
        fail('shape', 'append items is an array')
    if 'more' in v and v['more'] is not True:
        fail('shape', 'more is true or absent')
    if 'earlier' in v and v['earlier'] is not True:
        fail('shape', 'earlier is true or absent')


def check_reason(v, what):
    if v is not None and (not is_obj(v) or not isinstance(v.get('why'), str) or len(v) != 1):
        fail('shape', f'{what} is not {{why}} or null')


def check_message(sender, msg, hop='page'):
    """Checks one message's shape on its hop, `page` or `source`
    raises a 'shape' violation."""
    if not is_obj(msg) or not isinstance(msg.get('type'), str):
        fail('shape', 'a message is an object with a type')
    t = msg['type']
    # source.md, A source that reads: a source's own request has a tab's shape and the hub's answer to it a
    # hub's, both without what that hop leaves out; `reads` is the hop they are checked as.
    if hop == 'source' and sender == 'server' and t in READS:
        return check_message('client', msg, 'reads')
    if hop == 'source' and sender == 'client' and t in ANSWERS:
        return check_message('server', msg, 'reads')
    source = hop == 'source'
    # source.md: on the source hop the hub names the tab's actor on what it forwards.
    by = ('actor',) if source else ()

    def need_actor():
        if source and not is_str(msg.get('actor')):
            fail('shape', f'{t} lacks the actor it is sent for')

    def need_id():
        if not is_int(msg.get('id'), 1):
            fail('shape', f'{t} id is not a positive integer')

    def need_doc():
        if not is_kind(msg.get('kind')) or not is_str(msg.get('key')):
            fail('shape', f'{t} lacks kind or key')

    if sender == 'client':
        if t == 'sub':
            fields(msg, ('id', 'kind', 'key'), ('version', 'offset', 'push_members') if hop == 'page' else ('version',))
            need_id()
            need_doc()
            if 'push_members' in msg and not isinstance(msg['push_members'], bool):
                fail('shape', 'push_members is a boolean')
            if 'version' in msg:
                check_version(msg['version'], 'sub version')
            if 'offset' in msg:
                if 'version' not in msg:
                    fail('shape', 'a sub offset comes with the version held')
                check_offset(msg['offset'])
        elif t == 'unsub':
            fields(msg, ('id', 'kind', 'key'))
            need_id()
            need_doc()
        elif t == 'method':
            fields(msg, ('id', 'req', 'name', 'kind', 'key', 'params', 'version', *by))
            need_id()
            need_doc()
            need_actor()
            if not is_str(msg['req']):
                fail('shape', 'method lacks a req')
            if not is_str(msg['name']):
                fail('shape', 'method lacks a name')
            if not is_obj(msg['params']):
                fail('shape', 'method params is not an object')
            if msg['version'] is not None:
                check_version(msg['version'], 'method version')
        elif t == 'flux':
            fields(msg, ('id', 'kind', 'key', 'field', 'value', *by))
            need_id()
            need_doc()
            need_actor()
            if not is_str(msg['field']):
                fail('shape', 'flux lacks a field')
        elif t == 'unflux':
            fields(msg, ('id', 'kind', 'key', 'field', *by))
            need_id()
            need_doc()
            need_actor()
            if not is_str(msg['field']):
                fail('shape', 'unflux lacks a field')
        elif t in ('viewed', 'leaving'):
            if 'id' in msg:
                fail('presence_with_id', f'{t} is one-way and carries no id')
            fields(msg, ('kind', 'key', *by))
            need_doc()
            need_actor()
        elif source and t == 'hello':
            fields(msg, ('proto', 'build'), ('actor',))
            if not is_int(msg['proto'], 1) or not is_str(msg['build']):
                fail('shape', 'hello needs a proto of 1 or more and a build')
            if 'actor' in msg and not is_str(msg['actor']):
                fail('shape', 'a hello actor is an actor id')
        elif source and t == 'alive':
            fields(msg, ())
        else:
            fail('shape', f'the client sends no {t}')
    elif sender == 'server':
        if t == 'welcome':
            fields(msg, ('ver_base', 'build', 'actor', *(('proto', 'owner') if source else ())),
                   () if source else ('session', 'tab'))
            if ('session' in msg) != ('tab' in msg) or ('session' in msg and not (is_str(msg['session']) and is_str(msg['tab']))):
                fail('shape', 'welcome names a session and a tab together, as strings')
            if not all(is_str(msg[f]) for f in ('ver_base', 'build', 'actor')):
                fail('shape', 'welcome fields are strings')
            if source and (not is_int(msg['proto'], 1) or not is_str(msg['owner'])):
                fail('shape', 'a source welcome needs a proto of 1 or more and its owner')
        elif t == 'ready':
            fields(msg, ('id',), ('version', 'unchanged'))
            need_id()
            if 'version' in msg:
                check_version(msg['version'], 'ready version')
            if 'unchanged' in msg and msg['unchanged'] is not True:
                fail('shape', 'unchanged is true or absent')
        elif t in ('ack', 'working'):
            fields(msg, ('id',))
            need_id()
        elif t == 'nosub':
            fields(msg, ('id', 'error'), ('version',) if source else ())
            need_id()
            check_error(msg['error'], 'nosub error')
            # source.md rule 9: not_found names the version a hub makes a tab's gone at, and no other class does.
            if source and ('version' in msg) != (msg['error']['class'] == 'not_found'):
                fail('shape', 'a source nosub carries a version with not_found, and only then')
            if 'version' in msg:
                check_version(msg['version'], 'nosub version')
                if msg['version']['ver_g'] < 1:
                    fail('shape', 'a nosub version has a ver_g of 1 or more')
        elif t == 'result':
            fields(msg, ('id',), ('result', 'error', 'versions'))
            need_id()
            if 'error' in msg:
                check_error(msg['error'], 'result error')
                if 'result' in msg:
                    fail('shape', 'result has both result and error')
            if 'versions' in msg:
                if not isinstance(msg['versions'], list):
                    fail('shape', 'versions is an array')
                for v in msg['versions']:
                    if not is_obj(v) or not is_str(v.get('owner')) or len(v) != 3:
                        fail('shape', 'a versions entry is {owner, ver_base, ver_g}')
                    check_version({'ver_base': v.get('ver_base'), 'ver_g': v.get('ver_g')}, 'a versions entry')
        elif t == 'tx':
            fields(msg, ('owner', 'ver_base', 'ver_g', 'changes'))
            if not is_str(msg['owner']) or not is_str(msg['ver_base']) or not is_int(msg['ver_g'], 1):
                fail('shape', 'tx needs owner, ver_base and a ver_g of 1 or more')
            if not isinstance(msg['changes'], list) or not msg['changes']:
                fail('shape', 'tx changes is a non-empty array')
            for c in msg['changes']:
                check_change(c, hop)
        elif t == 'offline':
            fields(msg, ())
        elif hop == 'page' and t == 'upstream':
            # Rule 21: the hub cannot reach an owner, or can again.
            fields(msg, ('owner', 'down'))
            if not is_str(msg['owner']):
                fail('shape', 'upstream names an owner')
            check_reason(msg['down'], 'upstream down')
        elif source and t == 'alive':
            fields(msg, ())
        else:
            fail('shape', f'the server sends no {t}')
    else:
        fail('shape', f'unknown sender {sender}')


def check_change(c, hop='page'):
    if not is_obj(c) or not is_kind(c.get('kind')) or not is_str(c.get('key')):
        fail('shape', 'a change is an object with kind and key')
    for f in c:
        if f not in CHANGE_FIELDS:
            fail('shape', f'a change has unknown field {f}')
    # source.md, Left out: no stream and no tentative doc crosses the source hop.
    if hop != 'page':
        for f in ('append', 'tentative'):
            if f in c:
                fail('shape', f'a change on the source hop carries no {f}')
    if sum(f in c for f in ('data', 'patch', 'gone')) > 1:
        fail('shape', 'a change carries at most one of data, patch and gone')
    if 'gone' in c and c['gone'] is not True:
        fail('shape', 'gone is true or absent')
    if 'pushed' in c and c['pushed'] is not True:
        fail('shape', 'pushed is true or absent')
    if 'deriving' in c and (c['deriving'] is not True or 'gone' in c):
        fail('shape', 'deriving is true, on a change that is not gone, or absent')
    if 'tentative' in c and (c['tentative'] is not True or 'data' not in c):
        fail('shape', 'tentative is true, on a change with data, or absent')
    if 'patch' in c:
        if not is_obj(c['patch']):
            fail('shape', 'a patch is an object')
        if not is_int(c.get('base')):
            fail('shape', 'a patch needs its base ver_g')
    elif 'base' in c:
        fail('shape', 'base belongs to a patch')
    if 'append' in c:
        if 'patch' in c or 'gone' in c:
            fail('shape', 'an append comes alone or beside data')
        check_append(c['append'])
    if 'by' in c and not is_str(c['by']):
        fail('shape', 'by is an actor id')
    if 'members' in c:
        if not isinstance(c['members'], list):
            fail('shape', 'members is an array')
        for m in c['members']:
            check_ref(m, 'a member')
    if c.get('flux') is not None:
        if not is_obj(c['flux']):
            fail('shape', 'flux is a map or null')
        for v in c['flux'].values():
            if not is_obj(v) or not is_str(v.get('by')) or 'value' not in v or len(v) != 2:
                fail('shape', 'a flux entry is {by, value}')
    if c.get('viewers') is not None and (not isinstance(c['viewers'], list) or not all(is_str(x) for x in c['viewers'])):
        fail('shape', 'viewers is a list of actor ids or null')
    if 'lock' in c:
        check_reason(c['lock'], 'lock')
    if 'not_live' in c:
        check_reason(c['not_live'], 'not_live')


def merge_patch(target, patch):
    """RFC 7396 JSON merge patch, returning a new value and sharing what it does not change."""
    if not is_obj(patch):
        return patch
    out = dict(target) if is_obj(target) else {}
    for k, v in patch.items():
        if v is None:
            out.pop(k, None)
        else:
            out[k] = merge_patch(out.get(k), v)
    return out


def doc_id(kind, key):
    return f'{kind}/{key}'


def same_version(a, b):
    return bool(a) and bool(b) and a['ver_base'] == b['ver_base'] and a['ver_g'] == b['ver_g']


def new_doc():
    return {'owner': None, 'version': None, 'data': None, 'cached': False, 'gone': False, 'members': None,
            'flux': None, 'viewers': None, 'lock': None, 'not_live': None, 'unreachable': None, 'deriving': False, 'tentative': False, 'by': None, 'error': None, 'stream': None}


def new_stream(a):
    """What a tab holds of a stream: its id, the offsets its items run between, and whether more was on its way."""
    return {'id': a.get('stream', a.get('id')), 'at': a['at'], 'end': a['end'], 'items': list(a['items']),
            'more': a.get('more') is True}


class Conn:
    def __init__(self):
        self.welcomed = False
        self.offline = False
        self.closed = False
        self.hello = False
        self.proto = None
        self.spoken = None  # source hop: the lower of its welcome's proto and its hello's, once both came
        self.owner = None
        self.parts = {'near': Part(), 'reads': Part()}


def to_line(msg):
    """One line of the source hop's transport (source.md, Transport): the message as JSON and a line feed."""
    return json.dumps(msg, separators=(',', ':'), allow_nan=False) + '\n'


def _no_constant(name):
    raise ValueError(f'{name} is not JSON')


def from_line(line):
    """The message of one line
    raises a 'shape' violation for anything but one JSON object ended by one line feed."""
    if not isinstance(line, str) or not line.endswith('\n') or line.index('\n') != len(line) - 1:
        fail('shape', 'a line ends with its one line feed')
    try:
        msg = json.loads(line, parse_constant=_no_constant)  # Python's json would take NaN and Infinity
    except (ValueError, RecursionError):
        fail('shape', 'a line is JSON')
    if not is_obj(msg):
        fail('shape', 'a line is one JSON object')
    return msg


class Part:
    """One receiver's part of a connection: what it subscribes there, the streams with more to follow,
    and the docs whose request stands (doc id → the id of the sub it stands by)."""

    def __init__(self):
        self.subs = set()
        self.more = set()
        self.standing = {}
        # doc id → the version a method's result named for its owner while the connection subscribed it (rule 10).
        self.due = {}


def new_model(key, conns, rules, strict):
    """What one receiver holds: a tab, a hub toward its source, or a source that reads through its hub
    (source.md, A source that reads). `key` names its part of a connection. `rules` turns on the source
    hop's rules for it, and `strict` those only a hub's requests have."""
    docs = {}
    owners = {}
    down = {}  # owner → id(conn) → why: the hub on `conn` said it cannot reach it (rule 21)
    # id → request record, in the order sent. A sub's `sent` is every version at which a tx on its
    # connection carried the doc whole since the sub; `gone` says one carried it gone; `mark` is where
    # the stream stood when a resume carried its offset: `{stream, end, count}` (rule 19); `lost` is the
    # version of the last change left out while the sub was open.
    open_ = {}
    used = set()
    resync = set()
    resend = []

    def subscribed(i):
        return any(not c.closed and i in c.parts[key].subs for c in conns)

    def pending_sub(i):
        return any(o['type'] == 'sub' and o['doc'] == i for o in open_.values())

    def request(c, msg):
        """A request with an id, from the side whose model this is."""
        part = c.parts[key]
        if msg['id'] in used:
            fail('duplicate_id', f"id {msg['id']} was used before")
        used.add(msg['id'])
        # The answer to a sub sends the doc as it is, and an unsub ends what was owed of it.
        if msg['type'] in ('sub', 'unsub'):
            part.due.pop(doc_id(msg['kind'], msg['key']), None)
        if rules:
            # source.md rule 6: one standing request per doc. A sub with a version is a resume, never a second request.
            i = doc_id(msg['kind'], msg['key'])
            if msg['type'] == 'sub':
                if i in part.standing and 'version' not in msg:
                    fail('double_sub', f'sub of {i}, whose request stands on this connection')
                part.standing[i] = msg['id']
            elif msg['type'] == 'unsub':
                part.standing.pop(i, None)
        held = (docs.get(doc_id(msg['kind'], msg['key'])) or {}).get('stream')
        offset = msg.get('offset')
        mark = None
        if offset and held and held['id'] == offset['stream'] and held['end'] == offset['end']:
            mark = {'stream': held['id'], 'end': held['end'], 'count': len(held['items'])}
        open_[msg['id']] = {'type': msg['type'], 'doc': doc_id(msg['kind'], msg['key']), 'conn': c,
                            'version': msg.get('version'), 'acked': False, 'sent': [], 'gone': False, 'unread': False, 'mark': mark, 'lost': None}

    def answer(c, msg):
        o = open_.get(msg['id'])
        if o is None:
            fail('double_answer' if msg['id'] in used else 'unknown_id', f"{msg['type']} for id {msg['id']}, which is not open")
        if o['conn'] is not c:
            fail('wrong_connection', f"id {msg['id']} is answered on another connection than it was sent on")
        if msg['type'] not in REQUESTS[o['type']]:
            fail('wrong_answer', f"{o['type']} is not answered by {msg['type']}")
        order = ORDER_CLASS.get(o['type'])
        for i, p in open_.items():
            if order is None or i == msg['id']:
                break  # `open_` is in send order: only what was sent before this request
            if p['conn'] is c and p['doc'] == o['doc'] and ORDER_CLASS.get(p['type']) == order:
                fail('answer_order', f"{o['type']} id {msg['id']} is answered while {p['type']} id {i}, "
                                     f"sent before it for {o['doc']}, is open")
        del open_[msg['id']]
        return o

    def owe(c, versions):
        """Rule 10: every change up to the listed versions, of the docs `c` subscribes, was sent before this result."""
        part = c.parts[key]
        for v in versions:
            for i in part.subs:
                d = docs.get(i)
                if not d or d['owner'] != v['owner'] or (d['version'] or {}).get('ver_base') != v['ver_base']:
                    continue
                # The answer to an open sub may still bring the doc.
                if any(o['type'] == 'sub' and o['doc'] == i and o['conn'] is c for o in open_.values()):
                    continue
                before = part.due.get(i)
                if not before or before['ver_base'] != v['ver_base'] or before['ver_g'] < v['ver_g']:
                    part.due[i] = v

    def alters(d, ch, continues):
        """Whether applying `ch` changes what the tab holds as the doc: that it exists, its data, members or stream."""
        return bool(ch.get('gone')) or continues \
            or ('patch' in ch and d['version']['ver_g'] == ch['base']) \
            or ('data' in ch and ch['data'] != d['data']) \
            or ('members' in ch and ch['members'] != d['members'])

    def answered(c, msg):
        """A tx, an ack, a working or an answer, to the side whose model this is."""
        part = c.parts[key]
        t = msg['type']
        if t == 'tx':
            apply_tx(c, msg)
            return
        if t == 'ack':
            o = open_.get(msg['id'])
            if o is None or o['type'] != 'method':
                fail('ack_not_method', f"ack for id {msg['id']}, which is not an open method")
            if o['conn'] is not c:
                fail('wrong_connection', f"id {msg['id']} is acked on another connection than it was sent on")
            if o['acked']:
                fail('double_ack', f"id {msg['id']} was acked before")
            o['acked'] = True
            return
        if t == 'working':
            # Rule 18: a sign of life for a request still being served. It answers nothing.
            o = open_.get(msg['id'])
            if o is None:
                fail('working_not_open', f"working for id {msg['id']}, which is not open")
            if o['conn'] is not c:
                fail('wrong_connection', f"working for id {msg['id']} came on another connection than its request")
            if o['type'] == 'method' and not o['acked']:
                fail('working_before_ack', f"working for id {msg['id']} came before its ack")
            return
        pending = open_.get(msg['id'])
        if pending is not None and pending['type'] == 'method' and pending['conn'] is c and not pending['acked']:
            fail('result_before_ack', f"result for id {msg['id']} came before its ack")
        o = answer(c, msg)
        d = docs.get(o['doc'])
        if t == 'nosub':
            # source.md rule 9: a resume of a doc the source does not have is answered gone, never not_found.
            if strict and o['version'] is not None and msg['error']['class'] == 'not_found':
                fail('wrong_answer', f"the resume of {o['doc']} is answered not_found")
            # source.md rule 9: a not_found names a version above every one the source sent the doc at.
            if 'version' in msg and d is not None and d['version'] and not d['gone'] \
                    and d['version']['ver_base'] == msg['version']['ver_base'] \
                    and msg['version']['ver_g'] <= d['version']['ver_g']:
                fail('shape', f"not_found for {o['doc']} names a version at or below the one the doc was sent at")
            docs.setdefault(o['doc'], new_doc())['error'] = msg['error']
            # Rule 8: only not_found keeps the request. A later sub of the doc has a request of its own.
            if msg['error']['class'] != 'not_found' and part.standing.get(o['doc']) == msg['id']:
                del part.standing[o['doc']]
            return
        if t == 'result':
            if o['type'] == 'method' and 'versions' not in msg and 'error' not in msg:
                fail('shape', 'a method result lists versions, empty when nothing changed')
            if o['type'] != 'method' and 'versions' in msg:
                fail('shape', f"a {o['type']} result carries no versions")
            if 'versions' in msg:
                owe(c, msg['versions'])
            return
        if o['type'] == 'unsub':
            if 'version' in msg:
                fail('ready_version', f"ready for the unsub of {o['doc']} carries a version")
            part.subs.discard(o['doc'])
            return
        if msg.get('unchanged'):
            if not o['version'] or not same_version(msg.get('version'), o['version']) or d is None \
                    or not same_version(d['version'], o['version']):
                fail('unchanged_mismatch', f"unchanged answers a resume of exactly the version held, for {o['doc']}")
            # Rule 19: a tab that was told more of the stream follows holds less than its source.
            if (d['stream'] or {}).get('more'):
                fail('unchanged_mismatch', f"unchanged answers a resume of {o['doc']}, whose stream the tab holds only part of")
            # Rule 7: nor a resume that did not carry the end of the stream held.
            if d['stream'] and not o['mark']:
                fail('unchanged_mismatch', f"unchanged answers a resume of {o['doc']} that did not carry the end of its stream")
            # Rule 7: it says the doc has no not_live, unless one arrived while this sub was open.
            if not o['unread']:
                d['not_live'] = None
        else:
            # A change that only says `not_live` answers for a doc its source cannot read (rule 5).
            if not o['sent'] and not o['gone'] and not o['unread']:
                fail('ready_before_data', f"ready for {o['doc']} came before any tx on its connection carrying it")
            # Rule 5: the version of the tx that answered the sub. A live tx may have passed it, so any whole-doc version counts.
            if (not any(same_version(v, msg['version']) for v in o['sent'])) if 'version' in msg else (not o['gone'] and not o['unread']):
                fail('ready_version', f"ready for {o['doc']} names a version a tx on its connection carried it whole at, "
                                      'and none only after gone or not_live alone')
            # Rule 20: the ready follows the last part of the doc's stream.
            if o['doc'] in part.more:
                fail('ready_before_end', f"ready for {o['doc']} came while more of its stream was to follow")
        if not d['gone']:
            part.subs.add(o['doc'])
        # A `ready` with no version confirms no data.
        behind_lost = o['lost'] is not None and not reached(d['version'], o['lost'])
        behind_stream = 'version' in msg and not d['gone'] and (d['stream'] or {}).get('more') is True
        if 'version' in msg and not behind_lost and not behind_stream:
            d['cached'] = False
        d['error'] = None
        # Rules 3 and 19: a `tx` lost after the one that answered this sub is not in the answer, so the doc
        # is still to resume. It shows as a change the doc never reached, or as a stream that still says `more`.
        behind = behind_lost or behind_stream
        if behind:
            resync.add(o['doc'])
        else:
            resync.discard(o['doc'])

    def reached(held, lost):
        """Whether `held` is the lost version or a later one. Of two runs of its owner, the current one is the later."""
        if not held:
            return False
        if held['ver_base'] == lost['ver_base']:
            return held['ver_g'] >= lost['ver_g']
        return held['ver_base'] == owners.get(lost['owner'])

    def miss(i, tx):
        """A change of `tx` to doc `i` is left out, one before it being lost: the doc is to resume, and each
        sub of it that is open may have been answered already."""
        resync.add(i)
        d = docs[i]
        if d['data'] is not None and not d['gone']:
            d['cached'] = True
        for o in open_.values():
            if o['type'] == 'sub' and o['doc'] == i:
                o['lost'] = {'owner': tx['owner'], 'ver_base': tx['ver_base'], 'ver_g': tx['ver_g']}

    def apply_tx(c, tx):
        part = c.parts[key]
        owner, vb, g = tx['owner'], tx['ver_base'], tx['ver_g']
        if owners.get(owner) != vb:
            # The source started again: everything held of it is unconfirmed until re-sent. The first tx seen
            # of it may show that too, after an `unchanged` confirmed docs of its earlier run.
            for d in docs.values():
                if d['owner'] == owner and (d['version'] or {}).get('ver_base') != vb:
                    d['cached'] = True
        owners[owner] = vb
        for ch in tx['changes']:
            i = doc_id(ch['kind'], ch['key'])
            bodyless = 'data' not in ch and 'patch' not in ch and not ch.get('gone')
            d = docs.setdefault(i, new_doc())
            ver = d['version']
            same_run = bool(ver) and ver['ver_base'] == vb
            for o in open_.values():
                if o['type'] != 'sub' or o['doc'] != i or o['conn'] is not c:
                    continue
                if ch.get('gone'):
                    o['gone'] = True
                elif 'data' in ch:
                    o['sent'].append({'ver_base': vb, 'ver_g': g})
                elif bodyless and ch.get('not_live') and not (same_run and g < ver['ver_g']):
                    o['unread'] = True
            # Rule 20: what this connection last said of the doc's stream, whether or not the change applies.
            a = ch.get('append')
            if a and a.get('more'):
                part.more.add(i)
            elif a or 'data' in ch or ch.get('gone'):
                part.more.discard(i)
            # Rule 19: an append is decided by its offset. It continues what the tab holds, repeats it, or neither.
            s = d['stream']
            # The answer to a resume starts at the offset the resume carried. What the tab took of the stream
            # since it sent that offset the answer brings again, so the tab goes back to it and adds from there.
            if a and 'data' in ch and s and s['id'] == a['stream'] and a['at'] < s['end']:
                for o in open_.values():
                    mark = o.get('mark')
                    if o['type'] != 'sub' or o['doc'] != i or o['conn'] is not c or not mark \
                            or mark['stream'] != a['stream'] or mark['end'] != a['at']:
                        continue
                    s = {**s, 'end': mark['end'], 'items': s['items'][:mark['count']]}
                    o['mark'] = None
                    break
            continues = bool(a) and bool(s) and s['id'] == a['stream'] and a['at'] == s['end']
            repeats = bool(a) and bool(s) and s['id'] == a['stream'] and a['end'] <= s['end'] and not continues

            def extend(d=d, s=s, a=a, ch=ch):
                d['stream'] = {**s, 'end': a['end'], 'items': s['items'] + a['items'], 'more': a.get('more') is True}
                if 'by' in ch:
                    d['by'] = ch['by']  # taken with the items, whatever rule 2 makes of the change

            # source.md rule 7: a source pushes only a doc whose request stands, or whose unsub it has not answered yet.
            # The same holds for what a hub pushes a source that reads.
            if rules and ch.get('pushed') and i not in part.standing and not any(
                    o['type'] == 'unsub' and o['doc'] == i and o['conn'] is c for o in open_.values()):
                fail('unsubscribed_change', f'tx pushes {i}, whose request does not stand on this connection')
            if ch.get('pushed') and not ch.get('gone'):
                part.subs.add(i)  # the hub subscribed this connection to a pushed doc
            dropped = same_run and g <= ver['ver_g']
            # The gone the doc went by, once more: from another connection's hub, or repeated by the transport.
            gone_again = dropped and bool(ch.get('gone')) and d['gone'] and g == ver['ver_g']
            # Rule 8, tested before the change is applied: a gone change ends the subscription it is tested against.
            pending = any(o['type'] == 'sub' and o['doc'] == i and o['conn'] is c for o in open_.values())
            if i not in part.subs and not pending and not gone_again:
                fail('unsubscribed_change', f'tx changes {i}, which this tab has not subscribed')
            if dropped:
                if (not rules and not c.offline and not d['cached'] and i not in resync and g == ver['ver_g']
                        and ch.keys() == {'kind', 'key', 'flux'}):
                    d['flux'] = ch['flux']
                # A source that cannot read the doc commits nothing, so it says so at the version held too.
                if bodyless and ch.get('not_live') and g == ver['ver_g']:
                    d['not_live'] = ch['not_live']
                    d['owner'] = owner
                    d['unreachable'] = unreachable(owner)
                if gone_again:
                    part.subs.discard(i)
                # Duplicate or older. A pushed doc sent whole at exactly the version held confirms a cached one.
                if ch.get('pushed') and 'data' in ch and g == ver['ver_g']:
                    d['cached'] = False
                    resync.discard(i)
                # A whole doc at exactly the version held still says whether its source is reading it again, and its not_live.
                if 'data' in ch and g == ver['ver_g']:
                    d['deriving'] = ch.get('deriving') is True
                    if 'not_live' in ch:
                        d['not_live'] = ch['not_live']
                # The parts of one transfer share a ver_g: an append that continues is added whatever rule 2 says.
                if continues:
                    extend()
                continue
            # Rule 2: a change with no body names no version it builds on, so it applies only to a doc held current.
            # One held at no version, cached, or owed a resume keeps the version it holds, which the doc whole moves
            # on; only an append that continues its stream is added (rule 19).
            # So does a change of the data that is not whole, to a doc a tab owes a resume.
            partial = not rules and 'data' in ch and (
                not all(f in ch for f in DOC_FIELDS) or (d['members'] is not None and 'members' not in ch))
            if (bodyless and (not ver or d['cached'] or i in resync)) or (partial and ver and i in resync):
                # A `not_live` that is set says of the source that it cannot read the doc, and names no version either.
                if ch.get('not_live'):
                    d['not_live'] = ch['not_live']
                    d['owner'] = owner
                    d['unreachable'] = unreachable(owner)
                if continues:
                    extend()
                continue
            # An append that neither continues nor repeats, outside a whole doc: one was lost, or the stream started over.
            if a and 'data' not in ch and not continues and not repeats:
                miss(i, tx)
                continue
            due = part.due.get(i)
            if due and due['ver_base'] == vb and g <= due['ver_g'] and not d['cached'] and i not in resync \
                    and alters(d, ch, continues):
                fail('result_before_tx', f"tx changes {i} at {g}, after a result that named {due['ver_g']} of its owner")
            if 'patch' in ch:
                if not ver or ver['ver_base'] != vb or ver['ver_g'] != ch['base']:
                    miss(i, tx)
                    continue
                d['data'] = merge_patch(d['data'], ch['patch'])
            elif 'data' in ch:
                d['data'] = ch['data']
                d['gone'] = False
                d['error'] = None
                # Tentative while the last whole doc said so: one without the mark is stored.
                d['tentative'] = ch.get('tentative') is True
                # A whole doc carries its stream: what does not continue the held one replaces it, and none clears it.
                if not continues:
                    d['stream'] = new_stream(a) if a else None
            elif ch.get('gone'):
                d['gone'] = True
                d['tentative'] = False
                part.subs.discard(i)  # on this connection only: another's hub sends its own gone
            if continues:
                extend()
            # Deriving while the last change said so.
            d['deriving'] = ch.get('deriving') is True
            # A field changes only when the change carries it, and None clears it. A hub sends all four with a whole doc.
            for f in DOC_FIELDS:
                if f in ch:
                    d[f] = ch[f]
            if 'members' in ch:
                d['members'] = ch['members']
                # Members are pointers: each listed doc has an entry, loading while its data is None.
                for m in ch['members']:
                    docs.setdefault(doc_id(m['kind'], m['key']), new_doc())
            if 'by' in ch:
                d['by'] = ch['by']
            d['owner'] = owner
            d['unreachable'] = unreachable(owner)
            d['version'] = {'ver_base': vb, 'ver_g': g}
            d['cached'] = False
            resync.discard(i)

    def unreachable(owner):
        """Rule 21: what the hubs said of an owner, as each doc held of it shows: the reason said last."""
        return {'why': list(down[owner].values())[-1]} if owner in down else None

    def show_reach(owner):
        for d in docs.values():
            if d['owner'] == owner:
                d['unreachable'] = unreachable(owner)

    def reach_again(c, owner):
        """What `c` said of an owner ends: its hub reaches the owner again, or the connection closed."""
        said = down.get(owner, {})
        if said.pop(id(c), None) is None:
            return
        if not said:
            del down[owner]
        show_reach(owner)

    def upstream(c, msg):
        """The hub cannot reach an owner, or can again. `down: null` clears only what its own connection said."""
        owner = msg['owner']
        if not msg['down']:
            reach_again(c, owner)
            return
        down.setdefault(owner, {})[id(c)] = msg['down']['why']
        show_reach(owner)

    def close(c):
        """A connection closed: what was open on it is to send again, what only it subscribed to resume."""
        part = c.parts[key]
        fed = set(part.subs)  # the docs this connection subscribed, or sent data of for a sub still open
        for i, o in list(open_.items()):
            if o['conn'] is not c:
                continue
            del open_[i]
            resend.append(i)
            d = docs.get(o['doc'])
            if o['type'] == 'sub' and d and d['data'] is not None and not d['cached']:
                fed.add(o['doc'])
        for i in fed:
            if not subscribed(i) and not pending_sub(i) and i in docs and not docs[i]['gone']:
                docs[i]['cached'] = True
                docs[i]['deriving'] = False
                resync.add(i)
        part.subs.clear()
        # What this connection's hub said of an owner ends with the connection (rule 21).
        for owner in list(down):
            reach_again(c, owner)

    def connect():
        """A connection opened: held docs not subscribed on a live connection need a resume on this one."""
        for i, d in docs.items():
            if d['cached'] and not d['gone'] and not subscribed(i):
                resync.add(i)

    def clear():
        for kept in (docs, owners, down, resend, open_, used, resync):
            kept.clear()

    def held():
        return {'docs': docs, 'open': sorted(open_), 'resync': sorted(resync), 'resend': sorted(resend)}

    return SimpleNamespace(docs=docs, request=request, answered=answered, upstream=upstream, close=close, connect=connect,
                           clear=clear, held=held)


def replay(fixture):
    """Replays one fixture
    returns the outcome its `expect` is compared with."""
    start = fixture.get('start', {})
    hop = fixture.get('hop')
    if hop is None:
        hop = 'page'
    if hop not in ('page', 'source'):
        raise ValueError(f"{fixture.get('name')}: unknown hop {hop}")
    source = hop == 'source'
    conns = []
    # The receiver the fixture is seen from: the tab, or on the source hop the hub.
    near = new_model('near', conns, source, source)
    # source.md, A source that reads: what the source holds of other owners' docs, and its own requests.
    reads = new_model('reads', conns, True, False)
    for c in start.get('cache', []):
        near.docs[doc_id(c['kind'], c['key'])] = {**new_doc(), 'owner': c['owner'], 'version': c['version'],
                                                  'data': c['data'], 'cached': True,
                                                  'stream': new_stream(c['stream']) if c.get('stream') else None}
    # proto, source hop: the version spoken on the connection whose hello came last.
    # reads_actor, source hop: the actor the last hello said the hub serves the source as.
    state = {'reload': False, 'actor': None, 'proto': None, 'reads_actor': None}

    def conn_of(step):
        n = step.get('conn', len(conns))
        c = conns[n - 1] if 1 <= n <= len(conns) else None
        if c is None or c.closed:
            fail('no_connection', f'connection {n} is not open')
        return c

    def client(c, msg):
        t = msg['type']
        if not c.welcomed:
            fail('before_welcome', f'{t} sent before welcome')
        if source:
            # source.md: the hub's first message is its one hello. An alive is the heartbeat, also on a draining connection.
            if (t == 'hello') == c.hello:
                fail('hello_not_first', 'a second hello on one connection' if c.hello else f'{t} sent before hello')
            if t == 'alive':
                return
            # source.md, A source that reads: the hub answers the source's requests, also on a draining connection.
            if t in ANSWERS:
                if t == 'tx' and msg['owner'] == c.owner:
                    fail('shape', f"a tx of {msg['owner']} sent to its own source")
                reads.answered(c, msg)
                return
        if c.offline:
            fail('send_on_offline', f'{t} sent on a connection that said offline')
        if t == 'hello':
            # source.md rule 18: no hello to a successor while the connection its owner said offline on is open here.
            if any(p is not c and not p.closed and p.offline and p.owner == c.owner for p in conns):
                fail('hello_before_close', f'hello sent while the connection {c.owner} said offline on is open')
            c.hello = True
            c.spoken = state['proto'] = min(c.proto, msg['proto'])
            # source.md rule 21: from proto 2 the hello names the actor the hub serves the source as, and never below it.
            if 'actor' in msg and c.spoken < 2:
                fail('above_proto', f'hello names an actor on a connection that speaks {c.spoken}')
            if 'actor' not in msg and c.spoken >= 2:
                fail('shape', f'hello lacks the actor it serves the source as, on a connection that speaks {c.spoken}')
            state['reads_actor'] = msg.get('actor')
            return
        if t not in REQUESTS:
            return  # presence: one-way, nothing to account
        near.request(c, msg)

    def server(c, msg):
        t = msg['type']
        if t == 'welcome':
            if c.welcomed:
                fail('welcome_not_first', 'a second welcome on one connection')
            c.welcomed = True
            state['actor'] = msg['actor']
            if source:
                c.proto = msg['proto']
                c.owner = msg['owner']
            elif 'build' in start and msg['build'] != start['build']:
                state['reload'] = True
            return
        if not c.welcomed:
            fail('before_welcome', f'{t} sent before welcome')
        if t == 'alive':
            return
        if t == 'offline':
            c.offline = True
            return
        if source and t in READS:
            # source.md, A source that reads: its own requests, from proto 2 and so never before the hub's hello.
            if c.spoken is None:
                fail('above_proto', f"{t} from the source before the hub's hello")
            if c.spoken < 2:
                fail('above_proto', f'{t} from the source on a connection that speaks {c.spoken}')
            if c.offline:
                fail('send_on_offline', f'{t} sent on a connection that said offline')
            reads.request(c, msg)
            return
        if t == 'tx' and source and msg['owner'] != c.owner:
            fail('shape', f"a tx of {msg['owner']} on the connection of {c.owner}")
        if t == 'upstream':
            near.upstream(c, msg)
            return
        near.answered(c, msg)

    step_no = -1
    try:
        for step in fixture['steps']:
            step_no += 1
            if step.get('event') == 'connect':
                conns.append(Conn())
                near.connect()
                reads.connect()
            elif step.get('event') == 'close':
                c = conn_of(step)
                c.closed = True
                near.close(c)
                reads.close(c)
            elif step.get('event') == 'restart':
                # source.md rule 13: the hub starts again, holding nothing, and counts its ids from 1.
                # With `of: "source"` it is the source that does (source rule 25), and what it read goes instead.
                if not source:
                    fail('fixture', 'only a hub or a source restarts, on the source hop')
                if step.get('of') not in (None, 'source'):
                    fail('fixture', f"a restart is the hub's, or of source, not of {step.get('of')}")
                if any(not c.closed for c in conns):
                    fail('fixture', 'a hub or a source restarts with no connection open')
                if step.get('of') == 'source':
                    reads.clear()
                    state['reads_actor'] = None
                else:
                    near.clear()
                    state['actor'] = None
                    state['proto'] = None
            elif 'from' in step:
                msg = from_line(step['line']) if 'line' in step else step['msg']
                check_message(step['from'], msg, hop)
                c = conn_of(step)
                (client if step['from'] == 'client' else server)(c, msg)
            else:
                fail('fixture', f'step {step_no} is neither a message nor an event')
    except Violation as e:
        return {'violation': {'code': e.code, 'step': step_no, 'why': str(e)}}
    return {'violation': None, 'actor': state['actor'], 'reload': state['reload'],
            **({'proto': state['proto'], 'reads': {'actor': state['reads_actor'], **reads.held()}} if source else {}),
            **near.held()}


def compare(expect, got):
    """Compares an outcome with a fixture's expect
    returns a list of mismatches, empty when it holds."""
    out = []
    if expect.get('violation'):
        v = got.get('violation')
        want = expect['violation']
        if not v or v['code'] != want['code'] or v['step'] != want['step']:
            out.append(f'violation: expected {want}, got {v}')
        return out
    if got.get('violation'):
        return [f"unexpected violation {got['violation']['why']} at step {got['violation']['step']}"]
    for k, want in expect.items():
        if k == 'violation':
            continue
        if k == 'reads':
            # source.md, A source that reads: the source's side of the connection, compared as the hub's is.
            out.extend(f'reads.{m}' for m in compare(want, {'violation': None, **got['reads']}))
        elif k == 'docs':
            for i, fields_want in want.items():
                d = got['docs'].get(i)
                if d is None:
                    out.append(f'docs.{i}: missing')
                    continue
                for f, w in fields_want.items():
                    if d.get(f) != w:
                        out.append(f'docs.{i}.{f}: expected {w!r}, got {d.get(f)!r}')
        elif got.get(k) != want:
            out.append(f'{k}: expected {want!r}, got {got.get(k)!r}')
    return out


def load_fixtures(directory=FIXTURES):
    """Every fixture in protocol/fixtures/, sorted by file name."""
    return [{'file': p.name, **json.loads(p.read_text())} for p in sorted(Path(directory).glob('*.json'))]


def load_source_fixtures():
    """Every fixture of the source hop in protocol/source-fixtures/, sorted by file name."""
    return load_fixtures(SOURCE_FIXTURES)
