// @tt-about link
// Reference replayer for the Gad wire protocol (protocol/wire.md).
//
// replay(fixture) walks one conversation as the tab sees it: it checks every
// message's shape and the conversation rules, and keeps the receiver model the
// protocol requires (docs with versions, open request ids, docs to resume,
// requests to resend). It is a pure reducer with no reactivity; the
// link client (gad/link.mjs) is the reactive implementation of the same rules.
// protocol/replay.py is its twin; both must agree on every fixture.
//
// A fixture with `hop: "source"` is a conversation of the hop behind the hub
// (protocol/source.md), as the hub sees it: the hub is the client and a source
// the server. It is replayed by the same rules with that document's changes.
import { readdirSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

const ERROR_CLASSES = ['not_found', 'denied', 'transient', 'internal'];
const REQUESTS = { sub: ['ready', 'nosub'], unsub: ['ready'], method: ['result'], flux: ['result'], unflux: ['result'] };
// Rule 17: requests of one class about one doc are served in the order sent on their connection. A method has none.
const ORDER_CLASS = { sub: 'sub', unsub: 'sub', flux: 'flux', unflux: 'flux' };
const CHANGE_FIELDS = ['kind', 'key', 'data', 'patch', 'base', 'gone', 'append', 'by', 'members', 'flux', 'viewers', 'lock', 'not_live', 'pushed', 'tentative', 'deriving'];
const DOC_FIELDS = ['flux', 'viewers', 'lock', 'not_live'];
// source.md, A source that reads: the requests a source sends its hub, and what a hub sends it for them.
const READS = ['sub', 'unsub', 'method'];
const ANSWERS = ['tx', 'ready', 'nosub', 'ack', 'working', 'result'];

class Violation extends Error {
  constructor(code, why) { super(`${code}: ${why}`); this.code = code; }
}

const fail = (code, why) => { throw new Violation(code, why); };
const is_obj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const is_str = (v) => typeof v === 'string' && v.length > 0;
const is_int = (v, min = 0) => Number.isInteger(v) && v >= min;
// A doc's id is `kind/key`, split at its first slash, so a kind holds none.
const is_kind = (v) => is_str(v) && !v.includes('/');

function fields(msg, required, optional = []) {
  for (const f of required) if (!(f in msg)) fail('shape', `${msg.type} lacks ${f}`);
  for (const f of Object.keys(msg)) {
    if (f !== 'type' && !required.includes(f) && !optional.includes(f)) fail('shape', `${msg.type} has unknown field ${f}`);
  }
}

function check_ref(v, what) {
  if (!is_obj(v) || !is_kind(v.kind) || !is_str(v.key) || Object.keys(v).length !== 2) fail('shape', `${what} is not {kind, key}`);
}

function check_version(v, what) {
  if (!is_obj(v) || !is_str(v.ver_base) || !is_int(v.ver_g) || Object.keys(v).length !== 2) {
    fail('shape', `${what} is not {ver_base, ver_g}`);
  }
}

function check_error(v, what) {
  if (!is_obj(v) || !ERROR_CLASSES.includes(v.class) || typeof v.why !== 'string' || Object.keys(v).length !== 2) {
    fail('shape', `${what} is not {class, why} with a known class`);
  }
}

// Rule 19: the offset a tab holds of a stream, `{stream, end}`.
function check_offset(v) {
  if (!is_obj(v) || !is_str(v.stream) || !is_int(v.end) || Object.keys(v).length !== 2) fail('shape', 'a sub offset is {stream, end}');
}

// Rule 19: `{stream, at, end, items, more?, earlier?}`, with `at` at or below `end`.
function check_append(v) {
  if (!is_obj(v)) fail('shape', 'an append is an object');
  fields({ type: 'append', ...v }, ['stream', 'at', 'end', 'items'], ['more', 'earlier']);
  if (!is_str(v.stream)) fail('shape', 'an append names its stream');
  if (!is_int(v.at) || !is_int(v.end) || v.end < v.at) fail('shape', 'an append runs from at to an end at or above it');
  if (!Array.isArray(v.items)) fail('shape', 'append items is an array');
  if ('more' in v && v.more !== true) fail('shape', 'more is true or absent');
  if ('earlier' in v && v.earlier !== true) fail('shape', 'earlier is true or absent');
}

function check_reason(v, what) {
  if (v !== null && (!is_obj(v) || typeof v.why !== 'string' || Object.keys(v).length !== 1)) fail('shape', `${what} is not {why} or null`);
}

/**
 * Checks one message's shape on its hop, `page` or `source`; throws a 'shape' violation.
 * On the source hop a source's own request has a tab's shape and the hub's answer to it a hub's,
 * both without what that hop leaves out; `reads` is the hop they are checked as.
 */
export function check_message(from, msg, hop = 'page') {
  if (!is_obj(msg) || typeof msg.type !== 'string') fail('shape', 'a message is an object with a type');
  const t = msg.type;
  if (hop === 'source' && from === 'server' && READS.includes(t)) return check_message('client', msg, 'reads');
  if (hop === 'source' && from === 'client' && ANSWERS.includes(t)) return check_message('server', msg, 'reads');
  const source = hop === 'source';
  // source.md: on the source hop the hub names the tab's actor on what it forwards.
  const by = source ? ['actor'] : [];
  const actor = () => { if (source && !is_str(msg.actor)) fail('shape', `${t} lacks the actor it is sent for`); };
  const id = () => { if (!is_int(msg.id, 1)) fail('shape', `${t} id is not a positive integer`); };
  const doc = () => { if (!is_kind(msg.kind) || !is_str(msg.key)) fail('shape', `${t} lacks kind or key`); };
  if (from === 'client') {
    if (t === 'sub') {
      fields(msg, ['id', 'kind', 'key'], hop === 'page' ? ['version', 'offset', 'push_members'] : ['version']); id(); doc();
      if ('push_members' in msg && typeof msg.push_members !== 'boolean') fail('shape', 'push_members is a boolean');
      if ('version' in msg) check_version(msg.version, 'sub version');
      if ('offset' in msg) { if (!('version' in msg)) fail('shape', 'a sub offset comes with the version held'); check_offset(msg.offset); }
    }
    else if (t === 'unsub') { fields(msg, ['id', 'kind', 'key']); id(); doc(); }
    else if (t === 'method') {
      fields(msg, ['id', 'req', 'name', 'kind', 'key', 'params', 'version', ...by]); id(); doc(); actor();
      if (!is_str(msg.req)) fail('shape', 'method lacks a req');
      if (!is_str(msg.name)) fail('shape', 'method lacks a name');
      if (!is_obj(msg.params)) fail('shape', 'method params is not an object');
      if (msg.version !== null) check_version(msg.version, 'method version');
    }
    else if (t === 'flux') { fields(msg, ['id', 'kind', 'key', 'field', 'value', ...by]); id(); doc(); actor(); if (!is_str(msg.field)) fail('shape', 'flux lacks a field'); }
    else if (t === 'unflux') { fields(msg, ['id', 'kind', 'key', 'field', ...by]); id(); doc(); actor(); if (!is_str(msg.field)) fail('shape', 'unflux lacks a field'); }
    else if (t === 'viewed' || t === 'leaving') {
      if ('id' in msg) fail('presence_with_id', `${t} is one-way and carries no id`);
      fields(msg, ['kind', 'key', ...by]); doc(); actor();
    }
    else if (source && t === 'hello') {
      fields(msg, ['proto', 'build'], ['actor']);
      if (!is_int(msg.proto, 1) || !is_str(msg.build)) fail('shape', 'hello needs a proto of 1 or more and a build');
      if ('actor' in msg && !is_str(msg.actor)) fail('shape', 'a hello actor is an actor id');
    }
    else if (source && t === 'alive') fields(msg, []);
    else fail('shape', `the client sends no ${t}`);
  } else if (from === 'server') {
    if (t === 'welcome') {
      fields(msg, ['ver_base', 'build', 'actor', ...(source ? ['proto', 'owner'] : [])], source ? [] : ['session', 'tab']);
      if (('session' in msg) !== ('tab' in msg) || ('session' in msg && (!is_str(msg.session) || !is_str(msg.tab)))) fail('shape', 'welcome names a session and a tab together, as strings');
      if (!is_str(msg.ver_base) || !is_str(msg.build) || !is_str(msg.actor)) fail('shape', 'welcome fields are strings');
      if (source && (!is_int(msg.proto, 1) || !is_str(msg.owner))) fail('shape', 'a source welcome needs a proto of 1 or more and its owner');
    }
    else if (t === 'ready') {
      fields(msg, ['id'], ['version', 'unchanged']); id();
      if ('version' in msg) check_version(msg.version, 'ready version');
      if ('unchanged' in msg && msg.unchanged !== true) fail('shape', 'unchanged is true or absent');
    }
    else if (t === 'ack' || t === 'working') { fields(msg, ['id']); id(); }
    else if (t === 'nosub') {
      fields(msg, ['id', 'error'], source ? ['version'] : []); id(); check_error(msg.error, 'nosub error');
      // source.md rule 9: not_found names the version a hub makes a tab's gone at, and no other class does.
      if (source && ('version' in msg) !== (msg.error.class === 'not_found')) fail('shape', 'a source nosub carries a version with not_found, and only then');
      if ('version' in msg) { check_version(msg.version, 'nosub version'); if (msg.version.ver_g < 1) fail('shape', 'a nosub version has a ver_g of 1 or more'); }
    }
    else if (t === 'result') {
      fields(msg, ['id'], ['result', 'error', 'versions']); id();
      if ('error' in msg) { check_error(msg.error, 'result error'); if ('result' in msg) fail('shape', 'result has both result and error'); }
      if ('versions' in msg) {
        if (!Array.isArray(msg.versions)) fail('shape', 'versions is an array');
        for (const v of msg.versions) {
          if (!is_obj(v) || !is_str(v.owner) || Object.keys(v).length !== 3) fail('shape', 'a versions entry is {owner, ver_base, ver_g}');
          check_version({ ver_base: v.ver_base, ver_g: v.ver_g }, 'a versions entry');
        }
      }
    }
    else if (t === 'tx') {
      fields(msg, ['owner', 'ver_base', 'ver_g', 'changes']);
      if (!is_str(msg.owner) || !is_str(msg.ver_base) || !is_int(msg.ver_g, 1)) fail('shape', 'tx needs owner, ver_base and a ver_g of 1 or more');
      if (!Array.isArray(msg.changes) || !msg.changes.length) fail('shape', 'tx changes is a non-empty array');
      msg.changes.forEach((c) => check_change(c, hop));
    }
    else if (t === 'offline') fields(msg, []);
    else if (hop === 'page' && t === 'upstream') {
      // Rule 21: the hub cannot reach an owner, or can again.
      fields(msg, ['owner', 'down']);
      if (!is_str(msg.owner)) fail('shape', 'upstream names an owner');
      check_reason(msg.down, 'upstream down');
    }
    else if (source && t === 'alive') fields(msg, []);
    else fail('shape', `the server sends no ${t}`);
  } else fail('shape', `unknown sender ${from}`);
}

function check_change(c, hop = 'page') {
  if (!is_obj(c) || !is_kind(c.kind) || !is_str(c.key)) fail('shape', 'a change is an object with kind and key');
  for (const f of Object.keys(c)) if (!CHANGE_FIELDS.includes(f)) fail('shape', `a change has unknown field ${f}`);
  // source.md, Left out: no stream and no tentative doc crosses the source hop.
  if (hop !== 'page') for (const f of ['append', 'tentative']) if (f in c) fail('shape', `a change on the source hop carries no ${f}`);
  const bodies = ['data', 'patch', 'gone'].filter((f) => f in c);
  if (bodies.length > 1) fail('shape', 'a change carries at most one of data, patch and gone');
  if ('gone' in c && c.gone !== true) fail('shape', 'gone is true or absent');
  if ('pushed' in c && c.pushed !== true) fail('shape', 'pushed is true or absent');
  if ('deriving' in c && (c.deriving !== true || 'gone' in c)) fail('shape', 'deriving is true, on a change that is not gone, or absent');
  if ('tentative' in c && (c.tentative !== true || !('data' in c))) fail('shape', 'tentative is true, on a change with data, or absent');
  if ('patch' in c) { if (!is_obj(c.patch)) fail('shape', 'a patch is an object'); if (!is_int(c.base)) fail('shape', 'a patch needs its base ver_g'); }
  else if ('base' in c) fail('shape', 'base belongs to a patch');
  if ('append' in c) {
    if ('patch' in c || 'gone' in c) fail('shape', 'an append comes alone or beside data');
    check_append(c.append);
  }
  if ('by' in c && !is_str(c.by)) fail('shape', 'by is an actor id');
  if ('members' in c) { if (!Array.isArray(c.members)) fail('shape', 'members is an array'); c.members.forEach((m) => check_ref(m, 'a member')); }
  if ('flux' in c && c.flux !== null) {
    if (!is_obj(c.flux)) fail('shape', 'flux is a map or null');
    for (const v of Object.values(c.flux)) if (!is_obj(v) || !is_str(v.by) || !('value' in v) || Object.keys(v).length !== 2) fail('shape', 'a flux entry is {by, value}');
  }
  if ('viewers' in c && c.viewers !== null && (!Array.isArray(c.viewers) || !c.viewers.every(is_str))) fail('shape', 'viewers is a list of actor ids or null');
  if ('lock' in c) check_reason(c.lock, 'lock');
  if ('not_live' in c) check_reason(c.not_live, 'not_live');
}

/** RFC 7396 JSON merge patch, returning a new value and sharing what it does not change. */
export function merge_patch(target, patch) {
  if (!is_obj(patch)) return patch;
  const out = is_obj(target) ? { ...target } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else out[k] = merge_patch(out[k], v);
  }
  return out;
}

const doc_id = (kind, key) => `${kind}/${key}`;
const same_version = (a, b) => !!a && !!b && a.ver_base === b.ver_base && a.ver_g === b.ver_g;

function new_doc() {
  return { owner: null, version: null, data: null, cached: false, gone: false, members: null,
    flux: null, viewers: null, lock: null, not_live: null, unreachable: null, deriving: false, tentative: false, by: null, error: null, stream: null };
}

// What a tab holds of a stream: its id, the offsets its items run between, and whether more was on its way.
const new_stream = (a) => ({ id: a.stream ?? a.id, at: a.at, end: a.end, items: [...a.items], more: a.more === true });

/** One line of the source hop's transport (source.md, Transport): the message as JSON and a line feed. */
export function to_line(msg) { return `${JSON.stringify(msg)}\n`; }

/** The message of one line; throws a 'shape' violation for anything but one JSON object ended by one line feed. */
export function from_line(line) {
  if (typeof line !== 'string' || !line.endsWith('\n') || line.indexOf('\n') !== line.length - 1) fail('shape', 'a line ends with its one line feed');
  let msg;
  try { msg = JSON.parse(line); } catch { fail('shape', 'a line is JSON'); }
  if (!is_obj(msg)) fail('shape', 'a line is one JSON object');
  return msg;
}

// What one receiver holds: a tab, a hub toward its source, or a source that reads through its hub
// (source.md, A source that reads). `key` names its part of a connection, `{subs, more, standing}`.
// `source` turns on the source hop's rules for it, and `strict` those only a hub's requests have.
// `open` is id → {type, doc, conn, version, acked, sent, gone, mark}, in the order sent. A sub's `sent` is every
// version at which a tx on its connection carried the doc whole since the sub; `gone` says one carried it gone;
// `mark` is where the stream stood when a resume carried its offset: `{stream, end, count}` (rule 19);
// `lost` is the version of the last change left out while it was open. `down` is owner → conn → why (rule 21).
function new_model(key, conns, source, strict) {
  return { key, conns, source, strict, docs: {}, owners: {}, down: new Map(), open: new Map(), used: new Set(), resync: new Set(), resend: [] };
}

function clear_model(m) {
  m.docs = {}; m.owners = {}; m.resend = [];
  m.down.clear();
  m.open.clear(); m.used.clear(); m.resync.clear();
}

// `due` is doc id → the version a method's `result` named for its owner while the connection subscribed it (rule 10).
const new_part = () => ({ subs: new Set(), more: new Set(), standing: new Map(), due: new Map() });
const subscribed = (m, id) => m.conns.some((c) => !c.closed && c[m.key].subs.has(id));

const pending_sub = (m, id) => [...m.open.values()].some((o) => o.type === 'sub' && o.doc === id);

// A request with an id, from the side whose model `m` is.
function request(m, c, msg) {
  const s = c[m.key];
  if (m.used.has(msg.id)) fail('duplicate_id', `id ${msg.id} was used before`);
  m.used.add(msg.id);
  const id = doc_id(msg.kind, msg.key);
  // The answer to a `sub` sends the doc as it is, and an `unsub` ends what was owed of it.
  if (msg.type === 'sub' || msg.type === 'unsub') s.due.delete(id);
  if (m.source) {
    // source.md rule 6: one standing request per doc. A sub with a version is a resume, never a second request.
    if (msg.type === 'sub') {
      if (s.standing.has(id) && !('version' in msg)) fail('double_sub', `sub of ${id}, whose request stands on this connection`);
      s.standing.set(id, msg.id);
    } else if (msg.type === 'unsub') s.standing.delete(id);
  }
  const held = m.docs[id]?.stream;
  const mark = msg.offset && held && held.id === msg.offset.stream && held.end === msg.offset.end
    ? { stream: held.id, end: held.end, count: held.items.length } : null;
  m.open.set(msg.id, { type: msg.type, doc: id, conn: c, version: msg.version ?? null, acked: false, sent: [], gone: false, unread: false, mark, lost: null });
}

function answer(m, c, msg) {
  const o = m.open.get(msg.id);
  if (!o) fail(m.used.has(msg.id) ? 'double_answer' : 'unknown_id', `${msg.type} for id ${msg.id}, which is not open`);
  if (o.conn !== c) fail('wrong_connection', `id ${msg.id} is answered on another connection than it was sent on`);
  if (!REQUESTS[o.type].includes(msg.type)) fail('wrong_answer', `${o.type} is not answered by ${msg.type}`);
  const order = ORDER_CLASS[o.type];
  for (const [id, p] of m.open) {
    if (!order || id === msg.id) break; // `open` is in send order: only what was sent before this request
    if (p.conn === c && p.doc === o.doc && ORDER_CLASS[p.type] === order) {
      fail('answer_order', `${o.type} id ${msg.id} is answered while ${p.type} id ${id}, sent before it for ${o.doc}, is open`);
    }
  }
  m.open.delete(msg.id);
  return o;
}

// Rule 10: every change up to the listed versions, of the docs `c` subscribes, was sent before this `result`.
function owe(m, c, versions) {
  const { subs, due } = c[m.key];
  for (const v of versions) {
    for (const id of subs) {
      const d = m.docs[id];
      if (d?.owner !== v.owner || d.version?.ver_base !== v.ver_base) continue;
      // The answer to an open `sub` may still bring the doc.
      if ([...m.open.values()].some((o) => o.type === 'sub' && o.doc === id && o.conn === c)) continue;
      const before = due.get(id);
      if (before?.ver_base !== v.ver_base || before.ver_g < v.ver_g) due.set(id, v);
    }
  }
}

// Whether applying `ch` changes what the tab holds as the doc: that it exists, its data, members or stream.
const alters = (d, ch, continues) => !!ch.gone || continues
  || ('patch' in ch && d.version.ver_g === ch.base)
  || ('data' in ch && !isDeepStrictEqual(ch.data, d.data))
  || ('members' in ch && !isDeepStrictEqual(ch.members, d.members));

// A tx, an ack, a working or an answer, to the side whose model `m` is.
function answered(m, c, msg) {
  const s = c[m.key];
  if (msg.type === 'tx') return apply_tx(m, c, msg);
  if (msg.type === 'ack') {
    const o = m.open.get(msg.id);
    if (!o || o.type !== 'method') fail('ack_not_method', `ack for id ${msg.id}, which is not an open method`);
    if (o.conn !== c) fail('wrong_connection', `id ${msg.id} is acked on another connection than it was sent on`);
    if (o.acked) fail('double_ack', `id ${msg.id} was acked before`);
    o.acked = true;
    return;
  }
  if (msg.type === 'working') {
    // Rule 18: a sign of life for a request still being served. It answers nothing.
    const o = m.open.get(msg.id);
    if (!o) fail('working_not_open', `working for id ${msg.id}, which is not open`);
    if (o.conn !== c) fail('wrong_connection', `working for id ${msg.id} came on another connection than its request`);
    if (o.type === 'method' && !o.acked) fail('working_before_ack', `working for id ${msg.id} came before its ack`);
    return;
  }
  const pending = m.open.get(msg.id);
  if (pending?.type === 'method' && pending.conn === c && !pending.acked) fail('result_before_ack', `result for id ${msg.id} came before its ack`);
  const o = answer(m, c, msg);
  const d = m.docs[o.doc];
  if (msg.type === 'nosub') {
    // source.md rule 9: a resume of a doc the source does not have is answered gone, never not_found.
    if (m.strict && o.version && msg.error.class === 'not_found') fail('wrong_answer', `the resume of ${o.doc} is answered not_found`);
    // source.md rule 9: a not_found names a version above every one the source sent the doc at.
    if ('version' in msg && d?.version && !d.gone && d.version.ver_base === msg.version.ver_base && msg.version.ver_g <= d.version.ver_g) {
      fail('shape', `not_found for ${o.doc} names a version at or below the one the doc was sent at`);
    }
    (m.docs[o.doc] ??= new_doc()).error = msg.error;
    // Rule 8: only not_found keeps the request. A later sub of the doc has a request of its own.
    if (msg.error.class !== 'not_found' && s.standing.get(o.doc) === msg.id) s.standing.delete(o.doc);
    return;
  }
  if (msg.type === 'result') {
    if (o.type === 'method' && !('versions' in msg) && !('error' in msg)) fail('shape', 'a method result lists versions, empty when nothing changed');
    if (o.type !== 'method' && 'versions' in msg) fail('shape', `a ${o.type} result carries no versions`);
    if (msg.versions) owe(m, c, msg.versions);
    return;
  }
  // ready
  if (o.type === 'unsub') {
    if ('version' in msg) fail('ready_version', `ready for the unsub of ${o.doc} carries a version`);
    s.subs.delete(o.doc);
    return;
  }
  if (msg.unchanged) {
    if (!o.version || !same_version(msg.version, o.version) || !d || !same_version(d.version, o.version)) {
      fail('unchanged_mismatch', `unchanged answers a resume of exactly the version held, for ${o.doc}`);
    }
    // Rule 19: a tab that was told more of the stream follows holds less than its source.
    if (d.stream?.more) fail('unchanged_mismatch', `unchanged answers a resume of ${o.doc}, whose stream the tab holds only part of`);
    // Rule 7: nor a resume that did not carry the end of the stream held.
    if (d.stream && !o.mark) fail('unchanged_mismatch', `unchanged answers a resume of ${o.doc} that did not carry the end of its stream`);
    // Rule 7: it says the doc has no `not_live`, unless one arrived while this sub was open.
    if (!o.unread) d.not_live = null;
  } else {
    // A change that only says `not_live` answers for a doc its source cannot read (rule 5).
    if (!o.sent.length && !o.gone && !o.unread) fail('ready_before_data', `ready for ${o.doc} came before any tx on its connection carrying it`);
    // Rule 5: the version of the tx that answered the sub. A live tx may have passed it, so any whole-doc version counts.
    if ('version' in msg ? !o.sent.some((v) => same_version(v, msg.version)) : !o.gone && !o.unread) {
      fail('ready_version', `ready for ${o.doc} names a version a tx on its connection carried it whole at, and none only after gone or not_live alone`);
    }
    // Rule 20: the ready follows the last part of the doc's stream.
    if (s.more.has(o.doc)) fail('ready_before_end', `ready for ${o.doc} came while more of its stream was to follow`);
  }
  if (!d.gone) s.subs.add(o.doc);
  // A `ready` with no version confirms no data.
  const behind_lost = !!o.lost && !reached(m, d.version, o.lost);
  const behind_stream = !!msg.version && !d.gone && d.stream?.more === true;
  if (msg.version && !behind_lost && !behind_stream) d.cached = false;
  d.error = null;
  // Rules 3 and 19: a `tx` lost after the one that answered this sub is not in the answer, so the doc
  // is still to resume. It shows as a change the doc never reached, or as a stream that still says `more`.
  const behind = behind_lost || behind_stream;
  if (behind) m.resync.add(o.doc);
  else m.resync.delete(o.doc);
}

// Whether `held` is the lost version or a later one. Of two runs of its owner, the current one is the later.
const reached = (m, held, lost) => !!held
  && (held.ver_base === lost.ver_base ? held.ver_g >= lost.ver_g : held.ver_base === m.owners[lost.owner]);

// A change of `tx` to doc `id` is left out, one before it being lost: the doc is to resume, and each
// sub of it that is open may have been answered already.
function miss(m, id, tx) {
  m.resync.add(id);
  const d = m.docs[id];
  if (d.data !== null && !d.gone) d.cached = true;
  for (const o of m.open.values()) {
    if (o.type === 'sub' && o.doc === id) o.lost = { owner: tx.owner, ver_base: tx.ver_base, ver_g: tx.ver_g };
  }
}

// Rule 21: what the hubs said of an owner, as each doc held of it shows: the reason said last.
const unreachable = (m, owner) => (m.down.has(owner) ? { why: [...m.down.get(owner).values()].at(-1) } : null);

function show_reach(m, owner) {
  for (const d of Object.values(m.docs)) if (d.owner === owner) d.unreachable = unreachable(m, owner);
}

// What `c` said of an owner ends: its hub reaches the owner again, or the connection closed.
function reach_again(m, c, owner) {
  const said = m.down.get(owner);
  if (!said?.delete(c)) return;
  if (!said.size) m.down.delete(owner);
  show_reach(m, owner);
}

// `upstream`: the hub cannot reach an owner, or can again. `down: null` clears only what its own connection said.
function apply_upstream(m, c, msg) {
  if (!msg.down) return reach_again(m, c, msg.owner);
  m.down.set(msg.owner, (m.down.get(msg.owner) ?? new Map()).set(c, msg.down.why));
  show_reach(m, msg.owner);
}

function apply_tx(m, c, tx) {
  const { docs, open, resync } = m;
  const part = c[m.key];
  if (m.owners[tx.owner] !== tx.ver_base) {
    // The source started again: everything held of it is unconfirmed until re-sent. The first tx seen
    // of it may show that too, after an `unchanged` confirmed docs of its earlier run.
    for (const d of Object.values(docs)) if (d.owner === tx.owner && d.version?.ver_base !== tx.ver_base) d.cached = true;
  }
  m.owners[tx.owner] = tx.ver_base;
  for (const ch of tx.changes) {
    const id = doc_id(ch.kind, ch.key);
    const bodyless = !('data' in ch) && !('patch' in ch) && !ch.gone;
    const d = (docs[id] ??= new_doc());
    const same_run = !!d.version && d.version.ver_base === tx.ver_base;
    for (const o of open.values()) {
      if (o.type !== 'sub' || o.doc !== id || o.conn !== c) continue;
      if (ch.gone) o.gone = true;
      else if ('data' in ch) o.sent.push({ ver_base: tx.ver_base, ver_g: tx.ver_g });
      else if (bodyless && ch.not_live && !(same_run && tx.ver_g < d.version.ver_g)) o.unread = true;
    }
    // Rule 20: what this connection last said of the doc's stream, whether or not the change applies.
    const a = ch.append;
    if (a?.more) part.more.add(id); else if (a || 'data' in ch || ch.gone) part.more.delete(id);
    // Rule 19: an append is decided by its offset. It continues what the tab holds, repeats it, or neither.
    let s = d.stream;
    // The answer to a resume starts at the offset the resume carried. What the tab took of the stream
    // since it sent that offset the answer brings again, so the tab goes back to it and adds from there.
    if (a && 'data' in ch && s && s.id === a.stream && a.at < s.end) {
      for (const o of open.values()) {
        if (o.type !== 'sub' || o.doc !== id || o.conn !== c || o.mark?.stream !== a.stream || o.mark.end !== a.at) continue;
        s = { ...s, end: o.mark.end, items: s.items.slice(0, o.mark.count) };
        o.mark = null;
        break;
      }
    }
    const continues = !!a && !!s && s.id === a.stream && a.at === s.end;
    const repeats = !!a && !!s && s.id === a.stream && a.end <= s.end && !continues;
    const extend = () => {
      d.stream = { ...s, end: a.end, items: [...s.items, ...a.items], more: a.more === true };
      if ('by' in ch) d.by = ch.by; // taken with the items, whatever rule 2 makes of the change
    };
    // source.md rule 7: a source pushes only a doc whose request stands, or whose unsub it has not answered yet.
    // The same holds for what a hub pushes a source that reads.
    if (m.source && ch.pushed && !part.standing.has(id) && ![...open.values()].some((o) => o.type === 'unsub' && o.doc === id && o.conn === c)) {
      fail('unsubscribed_change', `tx pushes ${id}, whose request does not stand on this connection`);
    }
    if (ch.pushed && !ch.gone) part.subs.add(id); // the hub subscribed this connection to a pushed doc
    const dropped = same_run && tx.ver_g <= d.version.ver_g;
    // The gone the doc went by, once more: from another connection's hub, or repeated by the transport.
    const gone_again = dropped && !!ch.gone && d.gone && tx.ver_g === d.version.ver_g;
    // Rule 8, tested before the change is applied: a gone change ends the subscription it is tested against.
    const pending = [...open.values()].some((o) => o.type === 'sub' && o.doc === id && o.conn === c);
    if (!part.subs.has(id) && !pending && !gone_again) fail('unsubscribed_change', `tx changes ${id}, which this tab has not subscribed`);
    if (dropped) {
      if (!m.source && !c.offline && !d.cached && !resync.has(id) && tx.ver_g === d.version.ver_g &&
          'flux' in ch && Object.keys(ch).length === 3) d.flux = ch.flux;
      // A source that cannot read the doc commits nothing, so it says so at the version held too.
      if (bodyless && ch.not_live && tx.ver_g === d.version.ver_g) {
        d.not_live = ch.not_live;
        d.owner = tx.owner;
        d.unreachable = unreachable(m, tx.owner);
      }
      if (gone_again) part.subs.delete(id);
      // Duplicate or older. A pushed doc sent whole at exactly the version held confirms a cached one.
      if (ch.pushed && 'data' in ch && tx.ver_g === d.version.ver_g) { d.cached = false; resync.delete(id); }
      // A whole doc at exactly the version held still says whether its source is reading it again, and its `not_live`.
      if ('data' in ch && tx.ver_g === d.version.ver_g) {
        d.deriving = ch.deriving === true;
        if ('not_live' in ch) d.not_live = ch.not_live;
      }
      // The parts of one transfer share a ver_g: an append that continues is added whatever rule 2 says.
      if (continues) extend();
      continue;
    }
    // Rule 2: a change with no body names no version it builds on, so it applies only to a doc held current.
    // One held at no version, cached, or owed a resume keeps the version it holds, which the doc whole moves
    // on; only an append that continues its stream is added (rule 19).
    // So does a change of the data that is not whole, to a doc a tab owes a resume.
    const partial = !m.source && 'data' in ch &&
      (!DOC_FIELDS.every((f) => f in ch) || (d.members !== null && !('members' in ch)));
    if ((bodyless && (!d.version || d.cached || resync.has(id))) || (partial && d.version && resync.has(id))) {
      // A `not_live` that is set says of the source that it cannot read the doc, and names no version either.
      if (ch.not_live) {
        d.not_live = ch.not_live;
        d.owner = tx.owner;
        d.unreachable = unreachable(m, tx.owner);
      }
      if (continues) extend();
      continue;
    }
    // An append that neither continues nor repeats, outside a whole doc: one was lost, or the stream started over.
    if (a && !('data' in ch) && !continues && !repeats) { miss(m, id, tx); continue; }
    const due = part.due.get(id);
    if (due?.ver_base === tx.ver_base && tx.ver_g <= due.ver_g && !d.cached && !resync.has(id) && alters(d, ch, continues)) {
      fail('result_before_tx', `tx changes ${id} at ${tx.ver_g}, after a result that named ${due.ver_g} of its owner`);
    }
    if ('patch' in ch) {
      if (!d.version || d.version.ver_base !== tx.ver_base || d.version.ver_g !== ch.base) { miss(m, id, tx); continue; }
      d.data = merge_patch(d.data, ch.patch);
    } else if ('data' in ch) {
      d.data = ch.data; d.gone = false; d.error = null;
      // Tentative while the last whole doc said so: one without the mark is stored.
      d.tentative = ch.tentative === true;
      // A whole doc carries its stream: what does not continue the held one replaces it, and none clears it.
      if (!continues) d.stream = a ? new_stream(a) : null;
    } else if (ch.gone) {
      d.gone = true;
      d.tentative = false;
      part.subs.delete(id); // on this connection only: another's hub sends its own gone
    }
    if (continues) extend();
    // Deriving while the last change said so.
    d.deriving = ch.deriving === true;
    // A field changes only when the change carries it, and null clears it. A hub sends all four with a whole doc.
    for (const f of DOC_FIELDS) if (f in ch) d[f] = ch[f];
    if ('members' in ch) {
      d.members = ch.members;
      // Members are pointers: each listed doc has an entry, loading while its data is null.
      for (const mem of ch.members) docs[doc_id(mem.kind, mem.key)] ??= new_doc();
    }
    if ('by' in ch) d.by = ch.by;
    d.owner = tx.owner;
    d.unreachable = unreachable(m, tx.owner);
    d.version = { ver_base: tx.ver_base, ver_g: tx.ver_g };
    d.cached = false;
    resync.delete(id);
  }
}

// A connection closed: what `m`'s side had open on it is to send again, what only it subscribed to resume.
function close_model(m, c) {
  const s = c[m.key];
  const fed = new Set(s.subs); // the docs this connection subscribed, or sent data of for a sub still open
  for (const [id, o] of [...m.open]) {
    if (o.conn !== c) continue;
    m.open.delete(id);
    m.resend.push(id);
    const d = m.docs[o.doc];
    if (o.type === 'sub' && d && d.data !== null && !d.cached) fed.add(o.doc);
  }
  for (const id of fed) {
    if (!subscribed(m, id) && !pending_sub(m, id) && m.docs[id] && !m.docs[id].gone) { m.docs[id].cached = true; m.docs[id].deriving = false; m.resync.add(id); }
  }
  s.subs.clear();
  // What this connection's hub said of an owner ends with the connection (rule 21).
  for (const owner of [...m.down.keys()]) reach_again(m, c, owner);
}

// A connection opened: held docs not subscribed on a live connection need a resume on this one.
function connect_model(m) {
  for (const [id, d] of Object.entries(m.docs)) if (d.cached && !d.gone && !subscribed(m, id)) m.resync.add(id);
}

const held = (m) => ({ docs: m.docs, open: [...m.open.keys()].sort((a, b) => a - b), resync: [...m.resync].sort(), resend: m.resend.sort((a, b) => a - b) });

/** Replays one fixture; returns the outcome its `expect` is compared with. */
export function replay(fixture) {
  const start = fixture.start ?? {};
  const hop = fixture.hop ?? 'page';
  if (hop !== 'page' && hop !== 'source') throw new Error(`${fixture.name}: unknown hop ${hop}`);
  const source = hop === 'source';
  const conns = [];
  // The receiver the fixture is seen from: the tab, or on the source hop the hub.
  const near = new_model('near', conns, source, source);
  // source.md, A source that reads: what the source holds of other owners' docs, and its own requests.
  const reads = new_model('reads', conns, true, false);
  for (const c of start.cache ?? []) {
    near.docs[doc_id(c.kind, c.key)] = { ...new_doc(), owner: c.owner, version: c.version, data: c.data, cached: true,
      stream: c.stream ? new_stream(c.stream) : null };
  }
  let reload = false;
  let actor = null;
  let proto = null; // source hop: the version spoken on the connection whose hello came last
  let reads_actor = null; // source hop: the actor the last hello said the hub serves the source as
  let step_no = -1;

  const conn_of = (step) => {
    const n = step.conn ?? conns.length;
    const c = conns[n - 1];
    if (!c || c.closed) fail('no_connection', `connection ${n} is not open`);
    return c;
  };

  function client(c, msg) {
    if (!c.welcomed) fail('before_welcome', `${msg.type} sent before welcome`);
    if (source) {
      // source.md: the hub's first message is its one hello. An alive is the heartbeat, also on a draining connection.
      if ((msg.type === 'hello') === c.hello) fail('hello_not_first', c.hello ? 'a second hello on one connection' : `${msg.type} sent before hello`);
      if (msg.type === 'alive') return;
      // source.md, A source that reads: the hub answers the source's requests, also on a draining connection.
      if (ANSWERS.includes(msg.type)) {
        if (msg.type === 'tx' && msg.owner === c.owner) fail('shape', `a tx of ${msg.owner} sent to its own source`);
        return answered(reads, c, msg);
      }
    }
    if (c.offline) fail('send_on_offline', `${msg.type} sent on a connection that said offline`);
    if (msg.type === 'hello') {
      // source.md rule 18: no hello to a successor while the connection its owner said offline on is open here.
      if (conns.some((p) => p !== c && !p.closed && p.offline && p.owner === c.owner)) fail('hello_before_close', `hello sent while the connection ${c.owner} said offline on is open`);
      c.hello = true; c.spoken = proto = Math.min(c.proto, msg.proto);
      // source.md rule 21: from proto 2 the hello names the actor the hub serves the source as, and never below it.
      if ('actor' in msg && c.spoken < 2) fail('above_proto', `hello names an actor on a connection that speaks ${c.spoken}`);
      if (!('actor' in msg) && c.spoken >= 2) fail('shape', `hello lacks the actor it serves the source as, on a connection that speaks ${c.spoken}`);
      reads_actor = msg.actor ?? null;
      return;
    }
    if (!(msg.type in REQUESTS)) return; // presence: one-way, nothing to account
    request(near, c, msg);
  }

  function server(c, msg) {
    if (msg.type === 'welcome') {
      if (c.welcomed) fail('welcome_not_first', 'a second welcome on one connection');
      c.welcomed = true;
      actor = msg.actor;
      if (source) { c.proto = msg.proto; c.owner = msg.owner; }
      else if (start.build !== undefined && msg.build !== start.build) reload = true;
      return;
    }
    if (!c.welcomed) fail('before_welcome', `${msg.type} sent before welcome`);
    if (msg.type === 'alive') return;
    if (msg.type === 'offline') { c.offline = true; return; }
    if (source && READS.includes(msg.type)) {
      // source.md, A source that reads: its own requests, from proto 2 and so never before the hub's hello.
      if (c.spoken === null || c.spoken < 2) fail('above_proto', c.spoken === null ? `${msg.type} from the source before the hub's hello` : `${msg.type} from the source on a connection that speaks ${c.spoken}`);
      if (c.offline) fail('send_on_offline', `${msg.type} sent on a connection that said offline`);
      return request(reads, c, msg);
    }
    if (msg.type === 'tx' && source && msg.owner !== c.owner) fail('shape', `a tx of ${msg.owner} on the connection of ${c.owner}`);
    if (msg.type === 'upstream') return apply_upstream(near, c, msg);
    answered(near, c, msg);
  }

  try {
    for (const step of fixture.steps) {
      step_no++;
      if (step.event === 'connect') {
        conns.push({ welcomed: false, offline: false, closed: false, hello: false, proto: null, spoken: null, owner: null,
          near: new_part(), reads: new_part() });
        connect_model(near); connect_model(reads);
      } else if (step.event === 'close') {
        const c = conn_of(step);
        c.closed = true;
        close_model(near, c); close_model(reads, c);
      } else if (step.event === 'restart') {
        // source.md rule 13: the hub starts again, holding nothing, and counts its ids from 1.
        // With `of: "source"` it is the source that does (source rule 25), and what it read goes instead.
        if (!source) fail('fixture', 'only a hub or a source restarts, on the source hop');
        if (step.of !== undefined && step.of !== 'source') fail('fixture', `a restart is the hub's, or of source, not of ${step.of}`);
        if (conns.some((c) => !c.closed)) fail('fixture', 'a hub or a source restarts with no connection open');
        if (step.of === 'source') { clear_model(reads); reads_actor = null; }
        else { clear_model(near); actor = null; proto = null; }
      } else if (step.from) {
        const msg = 'line' in step ? from_line(step.line) : step.msg;
        check_message(step.from, msg, hop);
        const c = conn_of(step);
        (step.from === 'client' ? client : server)(c, msg);
      } else fail('fixture', `step ${step_no} is neither a message nor an event`);
    }
  } catch (e) {
    if (!(e instanceof Violation)) throw e;
    return { violation: { code: e.code, step: step_no, why: e.message } };
  }
  return { violation: null, actor, reload, ...(source ? { proto, reads: { actor: reads_actor, ...held(reads) } } : {}), ...held(near) };
}

const deep_equal = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
function canon(v) {
  if (Array.isArray(v)) return v.map(canon);
  if (is_obj(v)) return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])]));
  return v;
}

/** Compares an outcome with a fixture's expect; returns a list of mismatches, empty when it holds. */
export function compare(expect, got) {
  const out = [];
  if (expect.violation ?? null) {
    const v = got.violation;
    if (!v || v.code !== expect.violation.code || v.step !== expect.violation.step) {
      out.push(`violation: expected ${JSON.stringify(expect.violation)}, got ${JSON.stringify(v ?? null)}`);
    }
    return out;
  }
  if (got.violation) return [`unexpected violation ${got.violation.why} at step ${got.violation.step}`];
  for (const [k, want] of Object.entries(expect)) {
    if (k === 'violation') continue;
    if (k === 'reads') {
      // source.md, A source that reads: the source's side of the connection, compared as the hub's is.
      out.push(...compare(want, { violation: null, ...got.reads }).map((s) => `reads.${s}`));
    } else if (k === 'docs') {
      for (const [id, fields_want] of Object.entries(want)) {
        const d = got.docs[id];
        if (!d) { out.push(`docs.${id}: missing`); continue; }
        for (const [f, w] of Object.entries(fields_want)) if (!deep_equal(d[f], w)) out.push(`docs.${id}.${f}: expected ${JSON.stringify(w)}, got ${JSON.stringify(d[f])}`);
      }
    } else if (!deep_equal(got[k], want)) out.push(`${k}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got[k])}`);
  }
  return out;
}

/** Every fixture in protocol/fixtures/, sorted by file name. */
export function load_fixtures(dir = new URL('./fixtures/', import.meta.url)) {
  return readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
    .map((f) => ({ file: f, ...JSON.parse(readFileSync(new URL(f, dir), 'utf8')) }));
}

/** Every fixture of the source hop in protocol/source-fixtures/, sorted by file name. */
export function load_source_fixtures() { return load_fixtures(new URL('./source-fixtures/', import.meta.url)); }
