# @tt-about link
"""Reference replayer for the Gad wire protocol (protocol/wire.md), in Python.

The twin of protocol/replay.mjs: the same shape checks, conversation rules and
receiver model, with the same outcome shape, so both agree on every fixture in
protocol/fixtures/. Standard library only, so a hub in Python can copy
protocol/ and run it in its own tests.
"""
import json
from pathlib import Path

ERROR_CLASSES = ('not_found', 'denied', 'transient', 'internal')
REQUESTS = {'sub': ('ready', 'nosub'), 'unsub': ('ready',), 'method': ('result',),
            'flux': ('result',), 'unflux': ('result',)}
# Rule 17: requests of one class about one doc are served in the order sent on their connection. A method has none.
ORDER_CLASS = {'sub': 'sub', 'unsub': 'sub', 'flux': 'flux', 'unflux': 'flux'}
CHANGE_FIELDS = ('kind', 'key', 'data', 'patch', 'base', 'gone', 'append', 'by', 'members', 'flux', 'viewers', 'lock', 'not_live',
                 'pushed', 'tentative')
DOC_FIELDS = ('flux', 'viewers', 'lock', 'not_live')
FIXTURES = Path(__file__).parent / 'fixtures'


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
    return isinstance(v, int) and not isinstance(v, bool) and v >= least


def fields(msg, required, optional=()):
    for f in required:
        if f not in msg:
            fail('shape', f"{msg['type']} lacks {f}")
    for f in msg:
        if f != 'type' and f not in required and f not in optional:
            fail('shape', f"{msg['type']} has unknown field {f}")


def check_ref(v, what):
    if not is_obj(v) or not is_str(v.get('kind')) or not is_str(v.get('key')) or len(v) != 2:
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
    """Rule 19: `{stream, at, end, items, more?}`, with `at` at or below `end`."""
    if not is_obj(v):
        fail('shape', 'an append is an object')
    fields({'type': 'append', **v}, ('stream', 'at', 'end', 'items'), ('more',))
    if not is_str(v['stream']):
        fail('shape', 'an append names its stream')
    if not is_int(v['at']) or not is_int(v['end']) or v['end'] < v['at']:
        fail('shape', 'an append runs from at to an end at or above it')
    if not isinstance(v['items'], list):
        fail('shape', 'append items is an array')
    if 'more' in v and v['more'] is not True:
        fail('shape', 'more is true or absent')


def check_reason(v, what):
    if v is not None and (not is_obj(v) or not isinstance(v.get('why'), str) or len(v) != 1):
        fail('shape', f'{what} is not {{why}} or null')


def check_message(sender, msg):
    """Checks one message's shape
    raises a 'shape' violation."""
    if not is_obj(msg) or not isinstance(msg.get('type'), str):
        fail('shape', 'a message is an object with a type')
    t = msg['type']

    def need_id():
        if not is_int(msg.get('id'), 1):
            fail('shape', f'{t} id is not a positive integer')

    def need_doc():
        if not is_str(msg.get('kind')) or not is_str(msg.get('key')):
            fail('shape', f'{t} lacks kind or key')

    if sender == 'client':
        if t == 'sub':
            fields(msg, ('id', 'kind', 'key'), ('version', 'offset'))
            need_id()
            need_doc()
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
            fields(msg, ('id', 'req', 'name', 'kind', 'key', 'params', 'version'))
            need_id()
            need_doc()
            if not is_str(msg['req']):
                fail('shape', 'method lacks a req')
            if not is_str(msg['name']):
                fail('shape', 'method lacks a name')
            if not is_obj(msg['params']):
                fail('shape', 'method params is not an object')
            if msg['version'] is not None:
                check_version(msg['version'], 'method version')
        elif t == 'flux':
            fields(msg, ('id', 'kind', 'key', 'field', 'value'))
            need_id()
            need_doc()
            if not is_str(msg['field']):
                fail('shape', 'flux lacks a field')
        elif t == 'unflux':
            fields(msg, ('id', 'kind', 'key', 'field'))
            need_id()
            need_doc()
            if not is_str(msg['field']):
                fail('shape', 'unflux lacks a field')
        elif t in ('viewed', 'leaving'):
            if 'id' in msg:
                fail('presence_with_id', f'{t} is one-way and carries no id')
            fields(msg, ('kind', 'key'))
            need_doc()
        else:
            fail('shape', f'the client sends no {t}')
    elif sender == 'server':
        if t == 'welcome':
            fields(msg, ('ver_base', 'build', 'actor'))
            if not all(is_str(msg[f]) for f in ('ver_base', 'build', 'actor')):
                fail('shape', 'welcome fields are strings')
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
            fields(msg, ('id', 'error'))
            need_id()
            check_error(msg['error'], 'nosub error')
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
                check_change(c)
        elif t == 'offline':
            fields(msg, ())
        else:
            fail('shape', f'the server sends no {t}')
    else:
        fail('shape', f'unknown sender {sender}')


def check_change(c):
    if not is_obj(c) or not is_str(c.get('kind')) or not is_str(c.get('key')):
        fail('shape', 'a change is an object with kind and key')
    for f in c:
        if f not in CHANGE_FIELDS:
            fail('shape', f'a change has unknown field {f}')
    if sum(f in c for f in ('data', 'patch', 'gone')) > 1:
        fail('shape', 'a change carries at most one of data, patch and gone')
    if 'gone' in c and c['gone'] is not True:
        fail('shape', 'gone is true or absent')
    if 'pushed' in c and c['pushed'] is not True:
        fail('shape', 'pushed is true or absent')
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
            'flux': None, 'viewers': None, 'lock': None, 'not_live': None, 'tentative': False, 'by': None, 'error': None, 'stream': None}


def new_stream(a):
    """What a tab holds of a stream: its id, the offsets its items run between, and whether more was on its way."""
    return {'id': a.get('stream', a.get('id')), 'at': a['at'], 'end': a['end'], 'items': list(a['items']),
            'more': a.get('more') is True}


class Conn:
    def __init__(self):
        self.welcomed = False
        self.offline = False
        self.closed = False
        self.subs = set()
        self.more = set()


def replay(fixture):
    """Replays one fixture
    returns the outcome its `expect` is compared with."""
    start = fixture.get('start', {})
    docs = {}
    for c in start.get('cache', []):
        docs[doc_id(c['kind'], c['key'])] = {**new_doc(), 'owner': c['owner'], 'version': c['version'],
                                             'data': c['data'], 'cached': True,
                                             'stream': new_stream(c['stream']) if c.get('stream') else None}
    owners = {}
    conns = []
    # id → request record, in the order sent. A sub's `sent` is every version at which a tx on its
    # connection carried the doc whole since the sub; `gone` says one carried it gone; `mark` is where
    # the stream stood when a resume carried its offset: `{stream, end, count}` (rule 19).
    open_ = {}
    used = set()
    resync = set()
    resend = []
    state = {'reload': False, 'actor': None}

    def conn_of(step):
        n = step.get('conn', len(conns))
        c = conns[n - 1] if 1 <= n <= len(conns) else None
        if c is None or c.closed:
            fail('no_connection', f'connection {n} is not open')
        return c

    def subscribed(i):
        return any(not c.closed and i in c.subs for c in conns)

    def pending_sub(i):
        return any(o['type'] == 'sub' and o['doc'] == i for o in open_.values())

    def client(c, msg):
        if not c.welcomed:
            fail('before_welcome', f"{msg['type']} sent before welcome")
        if c.offline:
            fail('send_on_offline', f"{msg['type']} sent on a connection that said offline")
        if msg['type'] not in REQUESTS:
            return  # presence: one-way, nothing to account
        if msg['id'] in used:
            fail('duplicate_id', f"id {msg['id']} was used before")
        used.add(msg['id'])
        held = (docs.get(doc_id(msg['kind'], msg['key'])) or {}).get('stream')
        offset = msg.get('offset')
        mark = None
        if offset and held and held['id'] == offset['stream'] and held['end'] == offset['end']:
            mark = {'stream': held['id'], 'end': held['end'], 'count': len(held['items'])}
        open_[msg['id']] = {'type': msg['type'], 'doc': doc_id(msg['kind'], msg['key']), 'conn': c,
                            'version': msg.get('version'), 'acked': False, 'sent': [], 'gone': False, 'mark': mark}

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

    def server(c, msg):
        t = msg['type']
        if t == 'welcome':
            if c.welcomed:
                fail('welcome_not_first', 'a second welcome on one connection')
            c.welcomed = True
            state['actor'] = msg['actor']
            if 'build' in start and msg['build'] != start['build']:
                state['reload'] = True
            return
        if not c.welcomed:
            fail('before_welcome', f'{t} sent before welcome')
        if t == 'offline':
            c.offline = True
            return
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
            docs.setdefault(o['doc'], new_doc())['error'] = msg['error']
            return
        if t == 'result':
            if o['type'] == 'method' and 'versions' not in msg and 'error' not in msg:
                fail('shape', 'a method result lists versions, empty when nothing changed')
            if o['type'] != 'method' and 'versions' in msg:
                fail('shape', f"a {o['type']} result carries no versions")
            return
        if o['type'] == 'unsub':
            if 'version' in msg:
                fail('ready_version', f"ready for the unsub of {o['doc']} carries a version")
            c.subs.discard(o['doc'])
            return
        if msg.get('unchanged'):
            if not o['version'] or not same_version(msg.get('version'), o['version']) or d is None \
                    or not same_version(d['version'], o['version']):
                fail('unchanged_mismatch', f"unchanged answers a resume of exactly the version held, for {o['doc']}")
            # Rule 19: a tab that was told more of the stream follows holds less than its source.
            if (d['stream'] or {}).get('more'):
                fail('unchanged_mismatch', f"unchanged answers a resume of {o['doc']}, whose stream the tab holds only part of")
        else:
            if not o['sent'] and not o['gone']:
                fail('ready_before_data', f"ready for {o['doc']} came before any tx on its connection carrying it")
            # Rule 5: the version of the tx that answered the sub. A live tx may have passed it, so any whole-doc version counts.
            if (not any(same_version(v, msg['version']) for v in o['sent'])) if 'version' in msg else (not o['gone']):
                fail('ready_version', f"ready for {o['doc']} names a version a tx on its connection carried it whole at, "
                                      'and none only after gone')
            # Rule 20: the ready follows the last part of the doc's stream.
            if o['doc'] in c.more:
                fail('ready_before_end', f"ready for {o['doc']} came while more of its stream was to follow")
        if not d['gone']:
            c.subs.add(o['doc'])
        d['cached'] = False
        d['error'] = None
        resync.discard(o['doc'])

    def apply_tx(c, tx):
        owner, vb, g = tx['owner'], tx['ver_base'], tx['ver_g']
        before = owners.get(owner)
        if before is not None and before != vb:
            # The source started again: everything held of it is unconfirmed until re-sent.
            for d in docs.values():
                if d['owner'] == owner and (d['version'] or {}).get('ver_base') != vb:
                    d['cached'] = True
        owners[owner] = vb
        for ch in tx['changes']:
            i = doc_id(ch['kind'], ch['key'])
            for o in open_.values():
                if o['type'] != 'sub' or o['doc'] != i or o['conn'] is not c or not ('data' in ch or ch.get('gone')):
                    continue
                if ch.get('gone'):
                    o['gone'] = True
                else:
                    o['sent'].append({'ver_base': vb, 'ver_g': g})
            d = docs.setdefault(i, new_doc())
            # Rule 20: what this connection last said of the doc's stream, whether or not the change applies.
            a = ch.get('append')
            if a and a.get('more'):
                c.more.add(i)
            elif a or 'data' in ch or ch.get('gone'):
                c.more.discard(i)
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

            def extend(d=d, s=s, a=a):
                d['stream'] = {**s, 'end': a['end'], 'items': s['items'] + a['items'], 'more': a.get('more') is True}

            if ch.get('pushed') and not ch.get('gone'):
                c.subs.add(i)  # the hub subscribed this connection to a pushed doc
            ver = d['version']
            dropped = bool(ver) and ver['ver_base'] == vb and g <= ver['ver_g']
            # The gone the doc went by, once more: from another connection's hub, or repeated by the transport.
            gone_again = dropped and bool(ch.get('gone')) and d['gone'] and g == ver['ver_g']
            # Rule 8, tested before the change is applied: a gone change ends the subscription it is tested against.
            if not subscribed(i) and not pending_sub(i) and not gone_again:
                fail('unsubscribed_change', f'tx changes {i}, which this tab has not subscribed')
            if dropped:
                if gone_again:
                    c.subs.discard(i)
                # Duplicate or older. A pushed doc sent whole at exactly the version held confirms a cached one.
                if ch.get('pushed') and 'data' in ch and g == ver['ver_g']:
                    d['cached'] = False
                    resync.discard(i)
                # The parts of one transfer share a ver_g: an append that continues is added whatever rule 2 says.
                if continues:
                    extend()
                continue
            # An append that neither continues nor repeats, outside a whole doc: one was lost, or the stream started over.
            if a and 'data' not in ch and not continues and not repeats:
                resync.add(i)
                continue
            if 'patch' in ch:
                if not ver or ver['ver_base'] != vb or ver['ver_g'] != ch['base']:
                    resync.add(i)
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
                c.subs.discard(i)  # on this connection only: another's hub sends its own gone
            if continues:
                extend()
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
            d['version'] = {'ver_base': vb, 'ver_g': g}
            d['cached'] = False
            resync.discard(i)

    def close(c):
        c.closed = True
        for i, o in list(open_.items()):
            if o['conn'] is not c:
                continue
            del open_[i]
            resend.append(i)
        for i in c.subs:
            if not subscribed(i) and not pending_sub(i) and i in docs and not docs[i]['gone']:
                docs[i]['cached'] = True
                resync.add(i)
        c.subs.clear()

    step_no = -1
    try:
        for step in fixture['steps']:
            step_no += 1
            if step.get('event') == 'connect':
                conns.append(Conn())
                for i, d in docs.items():
                    if d['cached'] and not d['gone'] and not subscribed(i):
                        resync.add(i)
            elif step.get('event') == 'close':
                close(conn_of(step))
            elif 'from' in step:
                check_message(step['from'], step['msg'])
                c = conn_of(step)
                (client if step['from'] == 'client' else server)(c, step['msg'])
            else:
                fail('fixture', f'step {step_no} is neither a message nor an event')
    except Violation as e:
        return {'violation': {'code': e.code, 'step': step_no, 'why': str(e)}}
    return {'violation': None, 'actor': state['actor'], 'reload': state['reload'], 'docs': docs,
            'open': sorted(open_), 'resync': sorted(resync), 'resend': sorted(resend)}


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
        if k == 'docs':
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
