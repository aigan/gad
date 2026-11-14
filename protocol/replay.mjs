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

const ERROR_CLASSES = ['not_found', 'denied', 'transient', 'internal'];
const REQUESTS = { sub: ['ready', 'nosub'], unsub: ['ready'], method: ['result'], flux: ['result'], unflux: ['result'] };
// Rule 17: requests of one class about one doc are served in the order sent on their connection. A method has none.
const ORDER_CLASS = { sub: 'sub', unsub: 'sub', flux: 'flux', unflux: 'flux' };
const CHANGE_FIELDS = ['kind', 'key', 'data', 'patch', 'base', 'gone', 'append', 'by', 'members', 'flux', 'viewers', 'lock', 'not_live', 'pushed', 'tentative', 'deriving'];
const DOC_FIELDS = ['flux', 'viewers', 'lock', 'not_live'];

class Violation extends Error {
  constructor(code, why) { super(`${code}: ${why}`); this.code = code; }
}

const fail = (code, why) => { throw new Violation(code, why); };
const is_obj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const is_str = (v) => typeof v === 'string' && v.length > 0;
const is_int = (v, min = 0) => Number.isInteger(v) && v >= min;

function fields(msg, required, optional = []) {
  for (const f of required) if (!(f in msg)) fail('shape', `${msg.type} lacks ${f}`);
  for (const f of Object.keys(msg)) {
    if (f !== 'type' && !required.includes(f) && !optional.includes(f)) fail('shape', `${msg.type} has unknown field ${f}`);
  }
}

function check_ref(v, what) {
  if (!is_obj(v) || !is_str(v.kind) || !is_str(v.key) || Object.keys(v).length !== 2) fail('shape', `${what} is not {kind, key}`);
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

// Rule 19: `{stream, at, end, items, more?}`, with `at` at or below `end`.
function check_append(v) {
  if (!is_obj(v)) fail('shape', 'an append is an object');
  fields({ type: 'append', ...v }, ['stream', 'at', 'end', 'items'], ['more']);
  if (!is_str(v.stream)) fail('shape', 'an append names its stream');
  if (!is_int(v.at) || !is_int(v.end) || v.end < v.at) fail('shape', 'an append runs from at to an end at or above it');
  if (!Array.isArray(v.items)) fail('shape', 'append items is an array');
  if ('more' in v && v.more !== true) fail('shape', 'more is true or absent');
}

function check_reason(v, what) {
  if (v !== null && (!is_obj(v) || typeof v.why !== 'string' || Object.keys(v).length !== 1)) fail('shape', `${what} is not {why} or null`);
}

/** Checks one message's shape on its hop, `page` or `source`; throws a 'shape' violation. */
export function check_message(from, msg, hop = 'page') {
  if (!is_obj(msg) || typeof msg.type !== 'string') fail('shape', 'a message is an object with a type');
  const t = msg.type;
  const source = hop === 'source';
  // source.md: on the source hop the hub names the tab's actor on what it forwards.
  const by = source ? ['actor'] : [];
  const actor = () => { if (source && !is_str(msg.actor)) fail('shape', `${t} lacks the actor it is sent for`); };
  const id = () => { if (!is_int(msg.id, 1)) fail('shape', `${t} id is not a positive integer`); };
  const doc = () => { if (!is_str(msg.kind) || !is_str(msg.key)) fail('shape', `${t} lacks kind or key`); };
  if (from === 'client') {
    if (t === 'sub') {
      fields(msg, ['id', 'kind', 'key'], source ? ['version'] : ['version', 'offset']); id(); doc();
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
      fields(msg, ['proto', 'build']);
      if (!is_int(msg.proto, 1) || !is_str(msg.build)) fail('shape', 'hello needs a proto of 1 or more and a build');
    }
    else if (source && t === 'alive') fields(msg, []);
    else fail('shape', `the client sends no ${t}`);
  } else if (from === 'server') {
    if (t === 'welcome') {
      fields(msg, ['ver_base', 'build', 'actor', ...(source ? ['proto', 'owner'] : [])]);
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
    else if (source && t === 'alive') fields(msg, []);
    else fail('shape', `the server sends no ${t}`);
  } else fail('shape', `unknown sender ${from}`);
}

function check_change(c, hop = 'page') {
  if (!is_obj(c) || !is_str(c.kind) || !is_str(c.key)) fail('shape', 'a change is an object with kind and key');
  for (const f of Object.keys(c)) if (!CHANGE_FIELDS.includes(f)) fail('shape', `a change has unknown field ${f}`);
  // source.md, Left out of proto 1: no stream and no tentative doc crosses the source hop.
  if (hop === 'source') for (const f of ['append', 'tentative']) if (f in c) fail('shape', `a change on the source hop carries no ${f}`);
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
    flux: null, viewers: null, lock: null, not_live: null, deriving: false, tentative: false, by: null, error: null, stream: null };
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

/** Replays one fixture; returns the outcome its `expect` is compared with. */
export function replay(fixture) {
  const start = fixture.start ?? {};
  const hop = fixture.hop ?? 'page';
  if (hop !== 'page' && hop !== 'source') throw new Error(`${fixture.name}: unknown hop ${hop}`);
  const source = hop === 'source';
  let docs = {};
  for (const c of start.cache ?? []) {
    docs[doc_id(c.kind, c.key)] = { ...new_doc(), owner: c.owner, version: c.version, data: c.data, cached: true,
      stream: c.stream ? new_stream(c.stream) : null };
  }
  let owners = {};
  const conns = [];
  // id → {type, doc, conn, version, acked, sent, gone, mark}, in the order sent. A sub's `sent` is every version
  // at which a tx on its connection carried the doc whole since the sub; `gone` says one carried it gone;
  // `mark` is where the stream stood when a resume carried its offset: `{stream, end, count}` (rule 19).
  const open = new Map();
  const used = new Set();
  const resync = new Set();
  let resend = [];
  let reload = false;
  let actor = null;
  let proto = null; // source hop: the version spoken on the connection whose hello came last
  let step_no = -1;

  const conn_of = (step) => {
    const n = step.conn ?? conns.length;
    const c = conns[n - 1];
    if (!c || c.closed) fail('no_connection', `connection ${n} is not open`);
    return c;
  };
  const subscribed = (id) => conns.some((c) => !c.closed && c.subs.has(id));
  const pending_sub = (id) => [...open.values()].some((o) => o.type === 'sub' && o.doc === id);

  function client(c, msg) {
    if (!c.welcomed) fail('before_welcome', `${msg.type} sent before welcome`);
    if (source) {
      // source.md: the hub's first message is its one hello. An alive is the heartbeat, also on a draining connection.
      if ((msg.type === 'hello') === c.hello) fail('hello_not_first', c.hello ? 'a second hello on one connection' : `${msg.type} sent before hello`);
      if (msg.type === 'alive') return;
    }
    if (c.offline) fail('send_on_offline', `${msg.type} sent on a connection that said offline`);
    if (msg.type === 'hello') {
      // source.md rule 18: no hello to a successor while the connection its owner said offline on is open here.
      if (conns.some((p) => p !== c && !p.closed && p.offline && p.owner === c.owner)) fail('hello_before_close', `hello sent while the connection ${c.owner} said offline on is open`);
      c.hello = true; proto = Math.min(c.proto, msg.proto); return;
    }
    if (!(msg.type in REQUESTS)) return; // presence: one-way, nothing to account
    if (used.has(msg.id)) fail('duplicate_id', `id ${msg.id} was used before`);
    used.add(msg.id);
    if (source) {
      // source.md rule 6: one standing request per doc. A sub with a version is a resume, never a second request.
      const id = doc_id(msg.kind, msg.key);
      if (msg.type === 'sub') {
        if (c.standing.has(id) && !('version' in msg)) fail('double_sub', `sub of ${id}, whose request stands on this connection`);
        c.standing.set(id, msg.id);
      } else if (msg.type === 'unsub') c.standing.delete(id);
    }
    const held = docs[doc_id(msg.kind, msg.key)]?.stream;
    const mark = msg.offset && held && held.id === msg.offset.stream && held.end === msg.offset.end
      ? { stream: held.id, end: held.end, count: held.items.length } : null;
    open.set(msg.id, { type: msg.type, doc: doc_id(msg.kind, msg.key), conn: c, version: msg.version ?? null,
      acked: false, sent: [], gone: false, mark });
  }

  function answer(c, msg) {
    const o = open.get(msg.id);
    if (!o) fail(used.has(msg.id) ? 'double_answer' : 'unknown_id', `${msg.type} for id ${msg.id}, which is not open`);
    if (o.conn !== c) fail('wrong_connection', `id ${msg.id} is answered on another connection than it was sent on`);
    if (!REQUESTS[o.type].includes(msg.type)) fail('wrong_answer', `${o.type} is not answered by ${msg.type}`);
    const order = ORDER_CLASS[o.type];
    for (const [id, p] of open) {
      if (!order || id === msg.id) break; // `open` is in send order: only what was sent before this request
      if (p.conn === c && p.doc === o.doc && ORDER_CLASS[p.type] === order) {
        fail('answer_order', `${o.type} id ${msg.id} is answered while ${p.type} id ${id}, sent before it for ${o.doc}, is open`);
      }
    }
    open.delete(msg.id);
    return o;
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
    if (msg.type === 'tx') {
      if (source && msg.owner !== c.owner) fail('shape', `a tx of ${msg.owner} on the connection of ${c.owner}`);
      return apply_tx(c, msg);
    }
    if (msg.type === 'ack') {
      const o = open.get(msg.id);
      if (!o || o.type !== 'method') fail('ack_not_method', `ack for id ${msg.id}, which is not an open method`);
      if (o.conn !== c) fail('wrong_connection', `id ${msg.id} is acked on another connection than it was sent on`);
      if (o.acked) fail('double_ack', `id ${msg.id} was acked before`);
      o.acked = true;
      return;
    }
    if (msg.type === 'working') {
      // Rule 18: a sign of life for a request still being served. It answers nothing.
      const o = open.get(msg.id);
      if (!o) fail('working_not_open', `working for id ${msg.id}, which is not open`);
      if (o.conn !== c) fail('wrong_connection', `working for id ${msg.id} came on another connection than its request`);
      if (o.type === 'method' && !o.acked) fail('working_before_ack', `working for id ${msg.id} came before its ack`);
      return;
    }
    const pending = open.get(msg.id);
    if (pending?.type === 'method' && pending.conn === c && !pending.acked) fail('result_before_ack', `result for id ${msg.id} came before its ack`);
    const o = answer(c, msg);
    const d = docs[o.doc];
    if (msg.type === 'nosub') {
      // source.md rule 9: a resume of a doc the source does not have is answered gone, never not_found.
      if (source && o.version && msg.error.class === 'not_found') fail('wrong_answer', `the resume of ${o.doc} is answered not_found`);
      // source.md rule 9: a not_found names a version above every one the source sent the doc at.
      if ('version' in msg && d?.version && !d.gone && d.version.ver_base === msg.version.ver_base && msg.version.ver_g <= d.version.ver_g) {
        fail('shape', `not_found for ${o.doc} names a version at or below the one the doc was sent at`);
      }
      (docs[o.doc] ??= new_doc()).error = msg.error;
      // Rule 8: only not_found keeps the request. A later sub of the doc has a request of its own.
      if (msg.error.class !== 'not_found' && c.standing.get(o.doc) === msg.id) c.standing.delete(o.doc);
      return;
    }
    if (msg.type === 'result') {
      if (o.type === 'method' && !('versions' in msg) && !('error' in msg)) fail('shape', 'a method result lists versions, empty when nothing changed');
      if (o.type !== 'method' && 'versions' in msg) fail('shape', `a ${o.type} result carries no versions`);
      return;
    }
    // ready
    if (o.type === 'unsub') {
      if ('version' in msg) fail('ready_version', `ready for the unsub of ${o.doc} carries a version`);
      c.subs.delete(o.doc);
      return;
    }
    if (msg.unchanged) {
      if (!o.version || !same_version(msg.version, o.version) || !d || !same_version(d.version, o.version)) {
        fail('unchanged_mismatch', `unchanged answers a resume of exactly the version held, for ${o.doc}`);
      }
      // Rule 19: a tab that was told more of the stream follows holds less than its source.
      if (d.stream?.more) fail('unchanged_mismatch', `unchanged answers a resume of ${o.doc}, whose stream the tab holds only part of`);
    } else {
      if (!o.sent.length && !o.gone) fail('ready_before_data', `ready for ${o.doc} came before any tx on its connection carrying it`);
      // Rule 5: the version of the tx that answered the sub. A live tx may have passed it, so any whole-doc version counts.
      if ('version' in msg ? !o.sent.some((v) => same_version(v, msg.version)) : !o.gone) {
        fail('ready_version', `ready for ${o.doc} names a version a tx on its connection carried it whole at, and none only after gone`);
      }
      // Rule 20: the ready follows the last part of the doc's stream.
      if (c.more.has(o.doc)) fail('ready_before_end', `ready for ${o.doc} came while more of its stream was to follow`);
    }
    if (!d.gone) c.subs.add(o.doc);
    d.cached = false;
    d.error = null;
    resync.delete(o.doc);
  }

  function apply_tx(c, tx) {
    const vb_before = owners[tx.owner];
    if (vb_before !== undefined && vb_before !== tx.ver_base) {
      // The source started again: everything held of it is unconfirmed until re-sent.
      for (const d of Object.values(docs)) if (d.owner === tx.owner && d.version?.ver_base !== tx.ver_base) d.cached = true;
    }
    owners[tx.owner] = tx.ver_base;
    for (const ch of tx.changes) {
      const id = doc_id(ch.kind, ch.key);
      for (const o of open.values()) {
        if (o.type !== 'sub' || o.doc !== id || o.conn !== c || !('data' in ch || ch.gone)) continue;
        if (ch.gone) o.gone = true; else o.sent.push({ ver_base: tx.ver_base, ver_g: tx.ver_g });
      }
      const d = (docs[id] ??= new_doc());
      // Rule 20: what this connection last said of the doc's stream, whether or not the change applies.
      const a = ch.append;
      if (a?.more) c.more.add(id); else if (a || 'data' in ch || ch.gone) c.more.delete(id);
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
      const extend = () => { d.stream = { ...s, end: a.end, items: [...s.items, ...a.items], more: a.more === true }; };
      // source.md rule 7: a source pushes only a doc whose request stands, or whose unsub it has not answered yet.
      if (source && ch.pushed && !c.standing.has(id) && ![...open.values()].some((o) => o.type === 'unsub' && o.doc === id && o.conn === c)) {
        fail('unsubscribed_change', `tx pushes ${id}, whose request does not stand on this connection`);
      }
      if (ch.pushed && !ch.gone) c.subs.add(id); // the hub subscribed this connection to a pushed doc
      const dropped = !!d.version && d.version.ver_base === tx.ver_base && tx.ver_g <= d.version.ver_g;
      // The gone the doc went by, once more: from another connection's hub, or repeated by the transport.
      const gone_again = dropped && !!ch.gone && d.gone && tx.ver_g === d.version.ver_g;
      // Rule 8, tested before the change is applied: a gone change ends the subscription it is tested against.
      if (!subscribed(id) && !pending_sub(id) && !gone_again) fail('unsubscribed_change', `tx changes ${id}, which this tab has not subscribed`);
      if (dropped) {
        if (gone_again) c.subs.delete(id);
        // Duplicate or older. A pushed doc sent whole at exactly the version held confirms a cached one.
        if (ch.pushed && 'data' in ch && tx.ver_g === d.version.ver_g) { d.cached = false; resync.delete(id); }
        // A whole doc at exactly the version held still says whether its source is reading it again.
        if ('data' in ch && tx.ver_g === d.version.ver_g) d.deriving = ch.deriving === true;
        // The parts of one transfer share a ver_g: an append that continues is added whatever rule 2 says.
        if (continues) extend();
        continue;
      }
      // An append that neither continues nor repeats, outside a whole doc: one was lost, or the stream started over.
      if (a && !('data' in ch) && !continues && !repeats) { resync.add(id); continue; }
      if ('patch' in ch) {
        if (!d.version || d.version.ver_base !== tx.ver_base || d.version.ver_g !== ch.base) { resync.add(id); continue; }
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
        c.subs.delete(id); // on this connection only: another's hub sends its own gone
      }
      if (continues) extend();
      // Deriving while the last change said so.
      d.deriving = ch.deriving === true;
      // A field changes only when the change carries it, and null clears it. A hub sends all four with a whole doc.
      for (const f of DOC_FIELDS) if (f in ch) d[f] = ch[f];
      if ('members' in ch) {
        d.members = ch.members;
        // Members are pointers: each listed doc has an entry, loading while its data is null.
        for (const m of ch.members) docs[doc_id(m.kind, m.key)] ??= new_doc();
      }
      if ('by' in ch) d.by = ch.by;
      d.owner = tx.owner;
      d.version = { ver_base: tx.ver_base, ver_g: tx.ver_g };
      d.cached = false;
      resync.delete(id);
    }
  }

  function close(c) {
    c.closed = true;
    for (const [id, o] of [...open]) {
      if (o.conn !== c) continue;
      open.delete(id);
      resend.push(id);
    }
    for (const id of c.subs) {
      if (!subscribed(id) && !pending_sub(id) && docs[id] && !docs[id].gone) { docs[id].cached = true; docs[id].deriving = false; resync.add(id); }
    }
    c.subs.clear();
  }

  try {
    for (const step of fixture.steps) {
      step_no++;
      if (step.event === 'connect') {
        conns.push({ welcomed: false, offline: false, closed: false, subs: new Set(), more: new Set(),
          hello: false, standing: new Map(), proto: null, owner: null });
        // Held docs not subscribed on a live connection need a resume on this one.
        for (const [id, d] of Object.entries(docs)) if (d.cached && !d.gone && !subscribed(id)) resync.add(id);
      } else if (step.event === 'close') close(conn_of(step));
      else if (step.event === 'restart') {
        // source.md rule 13: the hub starts again, holding nothing, and counts its ids from 1.
        if (!source) fail('fixture', 'only a hub restarts, on the source hop');
        if (conns.some((c) => !c.closed)) fail('fixture', 'a hub restarts with no connection open');
        docs = {}; owners = {}; resend = []; actor = null; proto = null;
        open.clear(); used.clear(); resync.clear();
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
  return {
    violation: null, actor, reload, docs, ...(source ? { proto } : {}),
    open: [...open.keys()].sort((a, b) => a - b),
    resync: [...resync].sort(), resend: resend.sort((a, b) => a - b),
  };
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
    if (k === 'docs') {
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
