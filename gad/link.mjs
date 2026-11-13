// The link client: a tab's half of the wire protocol (protocol/wire.md) over
// one connection at a time, a Store's source. It counts the store's holds per
// doc and subscribes each doc once, applies each `tx` in one cascade
// transaction, resumes what it holds on every new connection, sends again
// every request a dead connection left open (an action under its own `req`,
// so it runs once), and settles action jobs on the answer's versions.
// Design: gux-test's finding *A simplified Gad good enough for the nexus*
// §§ 3.6–3.7; concept docs/concepts/link.md.
//
// @tt-about link
import { world } from './engine.mjs';

const { transaction } = world;

/** The first reconnect waits nothing; each failure after it doubles from this (ms). */
export const RETRY_MS = 500;
/** The longest wait between reconnects (ms). */
export const RETRY_MAX_MS = 30_000;
/** A connection with open requests that delivers nothing this long is dead (wire.md § Transport). */
export const SILENCE_MS = 60_000;
/** How long a pushed doc no reader asked for is kept before it is released (ms). */
export const PUSH_GRACE_MS = 1000;
/** The least time a method may wait for its `ack` before the connection counts as dead (ms; wire rule 9). */
export const ACK_MIN_MS = 1000;
/** How often a `transient` refusal of an idempotent request is tried again. */
export const RETRIES = 3;

const EMPTY = Object.freeze({});
const FIELDS = ['flux', 'viewers', 'lock', 'not_live'];
const id_of = (doc) => `${doc.kind}/${doc.key}`;
const same = (a, b) => !!a && !!b && a.ver_base === b.ver_base && a.ver_g === b.ver_g;
const now = () => globalThis.performance?.now() ?? Date.now();

/**
 * A transport over the global `WebSocket` (the browser's, or Node 22's): one
 * JSON object per text frame.
 */
export function websocket_transport(url, { WebSocket: WS = globalThis.WebSocket } = {}) {
  return ({ on_message, on_close }) => {
    const ws = new WS(url);
    let closed = false;
    ws.onmessage = (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch { ws.close(4007, 'not JSON'); return; }
      on_message(msg);
    };
    ws.onclose = (e) => { if (!closed) { closed = true; on_close({ code: e.code, reason: e.reason }); } };
    ws.onerror = () => {};
    return {
      send: (msg) => ws.send(JSON.stringify(msg)),
      close: (code = 1000, reason = '') => ws.close(code, reason),
    };
  };
}

/**
 * The link of one tab. `transport({on_message, on_close})` opens a connection
 * and returns `{send(msg), close(code)}`; `build` is the page's, and a
 * `welcome` naming another calls `on_reload(build)` once. `tab` names this page
 * load in each action's `req` (random by default). `on_doc(doc)` hears each doc a `tx`
 * changed and each whose resume was confirmed (the cache persists them).
 * The link becomes `store.source`.
 */
export class Link {
  constructor({ store, transport, build = null, on_reload = () => {}, on_doc = () => {}, tab = globalThis.crypto.randomUUID(),
    retry_ms = RETRY_MS, retry_max_ms = RETRY_MAX_MS, silence_ms = SILENCE_MS, push_grace_ms = PUSH_GRACE_MS, ack_min_ms = ACK_MIN_MS } = {}) {
    Object.assign(this, { store, transport, build, on_reload, on_doc, tab, retry_ms, retry_max_ms, silence_ms, push_grace_ms, ack_min_ms });
    store.source = this;
    this.ids = 0;
    this.reqs = 0; // actions named so far: each `req` is `<tab>.<n>`
    this.srtt = null; // the smoothed time from a method to its ack (ms)
    this.conns = []; // live connections, oldest first
    this.current = null; // where new work goes: the newest connection
    this.open = new Map(); // id → request entry
    this.backlog = []; // request entries waiting for the current connection's welcome
    this.wants = new Map(); // doc id → the store's holds
    this.viewing = new Map(); // doc id → viewed without leaving
    this.meta = new Map(); // doc id → {doc, owner, by, pushed, resync, sub, grace}
    this.owners = new Map(); // owner → its ver_base last seen
    this.resent = []; // ids sent again after their connection died (rule 14)
    this.reload = false;
    this.actor = null;
    this.skipped = 0; // changes of a kind the store does not know
    this.failures = 0;
    this.timer = null;
    this.stopped = false;
  }

  /** Opens the first connection. */
  start() {
    this.stopped = false;
    if (!this.current) this.#connect();
    return this;
  }

  /** Closes every connection and opens none again. */
  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    for (const conn of [...this.conns]) { conn.t?.close(1000, 'stopped'); this.#closed(conn); }
  }

  // ── the store's source ──────────────────────────────────────────────

  /** A store hold on `doc`: the first sends `sub`, a resume when the doc holds a version. */
  sub(doc) {
    const id = id_of(doc);
    const n = (this.wants.get(id) ?? 0) + 1;
    this.wants.set(id, n);
    if (n > 1) return;
    const m = this.#meta(doc);
    clearTimeout(m.grace);
    m.grace = null;
    if (m.pushed) { m.pushed = false; return; } // the hub already holds it for this connection
    if (!this.#on_wire(id)) this.#subscribe(doc);
  }

  /** A store hold ends; the last sends `unsub`. Also releases a pushed doc no hold asked for. */
  unsub(doc) {
    const id = id_of(doc);
    const n = this.wants.get(id) ?? 0;
    if (n > 1) { this.wants.set(id, n - 1); return; }
    this.wants.delete(id);
    const m = this.#meta(doc);
    m.pushed = false;
    clearTimeout(m.grace);
    m.grace = null;
    if (this.#on_wire(id)) this.#request({ type: 'unsub', kind: doc.kind, key: doc.key }, doc);
  }

  /** The wire's `method`: resolves `{result, versions}`, rejects `{class, why}`. */
  method(doc, name, params, { version = null, signal } = {}) {
    return new Promise((resolve, reject) => {
      const req = `${this.tab}.${++this.reqs}`;
      const entry = this.#request({ type: 'method', req, name, kind: doc.kind, key: doc.key, params, version }, doc, resolve, reject);
      signal?.addEventListener('abort', () => {
        entry.resolve = entry.reject = () => {};
        reject(Object.assign(new Error('aborted'), { class: 'transient', why: 'aborted' }));
      }, { once: true });
    });
  }

  /** Another field change from this actor is coming (`flux`); `unflux` takes it back. */
  flux(doc, field, value) {
    return new Promise((resolve, reject) => this.#request({ type: 'flux', kind: doc.kind, key: doc.key, field, value }, doc, resolve, reject));
  }

  unflux(doc, field) {
    return new Promise((resolve, reject) => this.#request({ type: 'unflux', kind: doc.kind, key: doc.key, field }, doc, resolve, reject));
  }

  /** Presence: `viewed` and `leaving`, counted, re-sent on every new connection. */
  viewed(doc) {
    const id = id_of(doc);
    const n = (this.viewing.get(id) ?? 0) + 1;
    this.viewing.set(id, n);
    if (n === 1) this.#presence({ type: 'viewed', kind: doc.kind, key: doc.key });
  }

  leaving(doc) {
    const id = id_of(doc);
    const n = (this.viewing.get(id) ?? 0) - 1;
    if (n > 0) { this.viewing.set(id, n); return; }
    if (n < 0) return;
    this.viewing.delete(id);
    this.#presence({ type: 'leaving', kind: doc.kind, key: doc.key });
  }

  /**
   * Whether an action's answered `versions` show on `doc` (the store's settling
   * rule): `undefined` for a doc the link does not feed; `true` when the doc's
   * owner is not among them, or no resume of the doc is owed (rule 10: the
   * answer follows every `tx` it caused on this connection), or the doc holds
   * that version or one of a newer `ver_base`; `false` until its resume lands.
   */
  settled(doc, versions) {
    const m = this.meta.get(id_of(doc));
    if (!m || m.owner === null) return undefined;
    const v = versions.find((x) => x.owner === m.owner);
    if (!v || !m.resync) return true;
    const held = doc.version;
    if (held && held.ver_base === v.ver_base && held.ver_g >= v.ver_g) return true;
    return !!held && held.ver_base !== v.ver_base && held.ver_base === this.owners.get(m.owner);
  }

  /**
   * Docs restored from a local cache, `[{kind, key, owner, version, data,
   * members?}]`: shown `cached`, never acted on, until the answer to their
   * resume (rule 15).
   */
  restore(entries) {
    transaction(() => {
      for (const e of entries) {
        let doc;
        try { doc = this.store.peek(e.kind, e.key); } catch { this.skipped++; continue; }
        this.#meta(doc).owner = e.owner;
        const change = { data: e.data, version: e.version, cached: true };
        if (e.members) change.members = e.members;
        this.store.apply(doc, change);
      }
    });
  }

  /** The docs a resume is owed for, as `kind/key`, sorted. */
  get resync() {
    return [...this.meta].filter(([, m]) => m.resync).map(([id]) => id).sort();
  }

  /** What the link holds of `doc`, in the reference replayer's doc shape. */
  model(doc) {
    const m = this.meta.get(id_of(doc));
    const blank = (v) => (v === EMPTY || (v && typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length) ? null : v);
    return {
      owner: m?.owner ?? null, version: doc.version, data: (doc.gone ? doc.doc_old : doc.data) ?? null,
      cached: doc.cached, gone: doc.gone, members: doc.members ?? null, flux: blank(doc.flux), viewers: blank(doc.viewers),
      lock: doc.lock, not_live: doc.not_live, by: m?.by ?? null, error: doc.error,
    };
  }

  // ── connections ──────────────────────────────────────────────────────

  #connect() {
    const conn = { welcomed: false, offline: false, closed: false, jobs: new Set(), subs: new Set(), watch: null, ack: null, t: null };
    this.conns.push(conn);
    this.current = conn;
    if (!this.conns.some((c) => c.welcomed && !c.closed)) this.#net('connecting');
    try {
      conn.t = this.transport({ on_message: (msg) => this.#receive(conn, msg), on_close: (e) => this.#closed(conn, e) });
    } catch {
      this.#closed(conn);
    }
  }

  #reconnect() {
    if (this.stopped || this.timer !== null) return;
    this.failures++;
    const wait = this.failures === 1 ? 0 : Math.min(this.retry_ms * 2 ** (this.failures - 2), this.retry_max_ms);
    this.timer = setTimeout(() => { this.timer = null; if (!this.stopped && !this.current) this.#connect(); }, wait);
  }

  #net(state) {
    if (world.withoutRecording(() => this.store.net.link) !== state) transaction(() => { this.store.net.link = state; });
  }

  #receive(conn, msg) {
    if (conn.closed) return;
    this.#watch(conn);
    if (msg.type === 'welcome') return this.#welcome(conn, msg);
    if (msg.type === 'offline') {
      conn.offline = true;
      if (conn === this.current) this.#connect();
      return;
    }
    if (msg.type === 'tx') return this.#tx(conn, msg);
    if (msg.type === 'ack') return this.#acked(conn, msg.id);
    const entry = this.open.get(msg.id);
    if (!entry || entry.conn !== conn) return; // not ours: a hub defect, never applied
    this.open.delete(msg.id);
    conn.jobs.delete(msg.id);
    if (entry.acked === false) entry.acked = null; // answered: no ack is awaited any more
    this.#watch(conn);
    this.#answer(conn, entry, msg);
  }

  #welcome(conn, msg) {
    conn.welcomed = true;
    this.failures = 0;
    this.actor = msg.actor ?? null;
    if (this.store.agent === null && this.actor !== null) this.store.agent = this.actor;
    if (this.build !== null && msg.build !== this.build && !this.reload) {
      this.reload = true;
      this.on_reload(msg.build);
    }
    this.#net('up');
    if (conn !== this.current) return;
    // Resume every held doc not subscribed on another working connection and with no sub owed.
    for (const [id, n] of this.wants) {
      if (n < 1) continue;
      const m = this.meta.get(id);
      if (m.sub || this.#subscribed_live(id)) continue;
      this.#subscribe(m.doc);
    }
    for (const id of this.viewing.keys()) {
      const [kind, key] = split(id);
      this.#write(conn, { type: 'viewed', kind, key });
    }
    for (const entry of this.backlog.splice(0)) this.#dispatch(entry);
  }

  #closed(conn) {
    if (conn.closed) return;
    conn.closed = true;
    clearTimeout(conn.watch);
    clearTimeout(conn.ack);
    this.conns.splice(this.conns.indexOf(conn), 1);
    if (conn === this.current) this.current = null;
    const resend = [];
    for (const [id, entry] of [...this.open]) {
      if (entry.conn !== conn) continue;
      this.open.delete(id);
      // Rule 14: everything is sent again; an action keeps its req, so it runs once.
      this.resent.push(id);
      resend.push(entry);
    }
    transaction(() => {
      for (const id of conn.subs) {
        const m = this.meta.get(id);
        if (!m || this.#subscribed_live(id) || m.sub) continue;
        if (this.wants.get(id)) m.resync = true;
        else m.pushed = false;
        if (m.doc.data !== undefined) this.store.set_facts(m.doc, { cached: true, live: false });
        else this.store.set_facts(m.doc, { live: false });
        // A collection's members came on this connection with it: unconfirmed with it.
        for (const doc of this.#members(m.doc)) {
          const mid = id_of(doc);
          if (conn.subs.has(mid) || this.#on_wire(mid)) continue;
          this.store.set_facts(doc, doc.data !== undefined ? { cached: true, live: false } : { live: false });
        }
      }
    });
    conn.subs.clear();
    for (const entry of resend) { entry.conn = null; this.#dispatch(entry); }
    if (!this.stopped && !this.current) {
      if (!this.conns.some((c) => c.welcomed)) this.#net('down');
      this.#reconnect();
    }
  }

  // The heartbeat a page can see: while requests are open, a connection that
  // delivers nothing for `silence_ms` is closed as dead, and rule 14 sends its
  // open ids again.
  #watch(conn) {
    clearTimeout(conn.watch);
    conn.watch = null;
    if (conn.closed || !conn.jobs.size) return;
    conn.watch = setTimeout(() => {
      if (conn.closed || !conn.jobs.size) return;
      try { conn.t?.close(4000, 'silent'); } catch { /* already gone */ }
      this.#closed(conn);
    }, this.silence_ms);
  }

  // Rule 9: an ack measures the round trip; a method not acked within
  // max(ack_min_ms, 2 × that) shows a half-open connection, closed as dead so
  // rule 14 sends its open ids again.
  #acked(conn, id) {
    const entry = this.open.get(id);
    if (!entry || entry.conn !== conn || entry.acked !== false) return;
    entry.acked = true;
    const rtt = now() - entry.sent;
    this.srtt = this.srtt === null ? rtt : 0.875 * this.srtt + 0.125 * rtt;
    this.#ack_watch(conn);
  }

  #ack_watch(conn) {
    clearTimeout(conn.ack);
    conn.ack = null;
    if (conn.closed) return;
    let oldest = null;
    for (const entry of this.open.values()) {
      if (entry.conn === conn && entry.acked === false && (!oldest || entry.sent < oldest.sent)) oldest = entry;
    }
    if (!oldest) return;
    const wait = Math.max(this.ack_min_ms, 2 * (this.srtt ?? 0));
    conn.ack = setTimeout(() => {
      if (conn.closed || oldest.acked !== false || oldest.conn !== conn) return this.#ack_watch(conn);
      try { conn.t?.close(4000, 'no ack'); } catch { /* already gone */ }
      this.#closed(conn);
    }, Math.max(0, oldest.sent + wait - now()));
  }

  // ── requests ─────────────────────────────────────────────────────────

  #request(msg, doc, resolve = () => {}, reject = () => {}) {
    const entry = { msg, doc, resolve, reject, conn: null, tries: 0 };
    if (msg.type === 'sub') this.#meta(doc).sub = entry;
    this.#dispatch(entry);
    return entry;
  }

  #dispatch(entry) {
    const conn = this.current;
    if (!conn || !conn.welcomed || conn.offline || conn.closed) { this.backlog.push(entry); return; }
    const id = ++this.ids;
    entry.conn = conn;
    this.open.set(id, entry);
    conn.jobs.add(id);
    if (entry.msg.type === 'sub') {
      // A resume carries the version held now, which may have moved since it was asked.
      const doc = entry.doc;
      const version = doc.data !== undefined && !doc.gone && doc.version ? doc.version : null;
      const { type, kind, key } = entry.msg;
      entry.msg = version ? { type, kind, key, version: { ver_base: version.ver_base, ver_g: version.ver_g } } : { type, kind, key };
    }
    this.#write(conn, { ...entry.msg, id });
    this.#watch(conn);
    if (entry.msg.type === 'sub') {
      // A sub on the wire for a doc with no data makes it `loading` (gad-doc § The state), not
      // `initiating` until its data lands. Written on a microtask: a sub can start in a draw's read path.
      const doc = entry.doc;
      queueMicrotask(() => {
        if (this.open.get(id) === entry && doc.data === undefined && !doc.subscribed && !doc.gone) this.store.set_facts(doc, { subscribed: true });
      });
    }
    if (entry.msg.type === 'method') {
      entry.acked = false;
      entry.sent = now();
      if (!conn.ack) this.#ack_watch(conn);
    }
  }

  #presence(msg) {
    const conn = this.current;
    if (conn && conn.welcomed && !conn.offline && !conn.closed) this.#write(conn, msg);
  }

  #write(conn, msg) {
    const { type, id, ...rest } = msg;
    conn.t.send(id === undefined ? { type, ...rest } : { type, id, ...rest });
  }

  #subscribe(doc) {
    this.#request({ type: 'sub', kind: doc.kind, key: doc.key }, doc);
  }

  #retry(entry) {
    entry.tries++;
    entry.conn = null;
    if (entry.msg.type === 'sub') this.#meta(entry.doc).sub = entry;
    setTimeout(() => this.#dispatch(entry), this.retry_ms * 2 ** (entry.tries - 1));
  }

  #answer(conn, entry, msg) {
    const { doc } = entry;
    const type = entry.msg.type;
    // Rule 13: a request that reached a stopping hub was not run; send it again.
    const refused_offline = msg.error?.class === 'transient' && msg.error?.why === 'offline';
    if (type === 'sub') {
      const m = this.#meta(doc);
      if (m.sub === entry) m.sub = null;
      if (msg.type === 'nosub') {
        if (refused_offline || (msg.error?.class === 'transient' && entry.tries < RETRIES && this.wants.get(id_of(doc)))) {
          this.#retry(entry);
          return;
        }
        m.resync = false;
        this.store.set_facts(doc, { error: { class: msg.error.class, why: msg.error.why }, live: false });
        return;
      }
      if (msg.unchanged && !(same(msg.version, entry.msg.version) && same(doc.version, entry.msg.version))) {
        // An unchanged answer for another version than the one held confirms nothing.
        m.resync = true;
        this.#subscribe(doc);
        return;
      }
      transaction(() => {
        m.resync = false;
        if (!doc.gone) conn.subs.add(id_of(doc));
        const facts = { subscribed: !doc.gone, live: !doc.gone, cached: false };
        if (doc.error && doc.error.from !== 'action') facts.error = null;
        this.store.set_facts(doc, facts);
        // Rule 15: a collection's resume answers for its members too.
        for (const member of this.#members(doc)) {
          if (member.data !== undefined && !member.gone) this.store.set_facts(member, { live: true, cached: false });
        }
      });
      this.store.recheck(doc);
      for (const member of this.#members(doc)) { this.store.recheck(member); this.on_doc(member); }
      this.on_doc(doc);
      return;
    }
    if (type === 'unsub') {
      conn.subs.delete(id_of(doc));
      entry.resolve();
      return;
    }
    if (refused_offline) { this.#retry(entry); return; }
    if (msg.error) { entry.reject(msg.error); return; }
    if (type === 'method') entry.resolve({ result: msg.result, versions: msg.versions ?? [] });
    else entry.resolve();
  }

  // Whether `id` is subscribed on, or has a sub owed to, a connection that still takes work.
  #on_wire(id) {
    return !!this.meta.get(id)?.sub || this.#subscribed_live(id);
  }

  #subscribed_live(id) {
    return this.conns.some((c) => !c.closed && !c.offline && c.subs.has(id));
  }

  // The member docs of a collection this store has made.
  #members(doc) {
    const out = [];
    for (const r of doc.members ?? []) {
      const member = this.store.docs.get(`${r.kind}#${r.key}`);
      if (member) out.push(member);
    }
    return out;
  }

  #meta(doc) {
    const id = id_of(doc);
    let m = this.meta.get(id);
    if (!m) this.meta.set(id, m = { doc, owner: null, by: null, pushed: false, resync: false, sub: null, grace: null });
    return m;
  }

  // ── transactions ─────────────────────────────────────────────────────

  // One `tx` is one cascade transaction: no reader sees part of it. It runs from
  // the transport's message event, never inside a repeater.
  #tx(conn, tx) {
    transaction(() => {
      const before = this.owners.get(tx.owner);
      if (before !== undefined && before !== tx.ver_base) {
        // Rule 4: the owner started again; what it has not sent again is unconfirmed.
        for (const m of this.meta.values()) {
          if (m.owner === tx.owner && m.doc.version?.ver_base !== tx.ver_base && m.doc.data !== undefined) {
            this.store.set_facts(m.doc, { cached: true });
          }
        }
      }
      this.owners.set(tx.owner, tx.ver_base);
      for (const ch of tx.changes) this.#change(conn, tx, ch);
    });
  }

  #change(conn, tx, ch) {
    let doc;
    try { doc = this.store.peek(ch.kind, ch.key); } catch { this.skipped++; return; }
    const id = id_of(doc);
    const m = this.#meta(doc);
    if (ch.pushed && !ch.gone) {
      conn.subs.add(id);
      if (!this.wants.get(id) && !m.sub) { m.pushed = true; this.#grace(doc); }
    }
    const held = doc.version;
    // Rule 2: a change older than, or equal to, what the doc holds is dropped.
    if (held && held.ver_base === tx.ver_base && tx.ver_g <= held.ver_g) return;
    const version = { ver_base: tx.ver_base, ver_g: tx.ver_g };
    const change = { version };
    if ('patch' in ch) {
      // Rule 3: a patch on a base the tab does not hold means a lost tx; resume.
      if (!held || held.ver_base !== tx.ver_base || held.ver_g !== ch.base) { this.#resync(doc); return; }
      change.patch = ch.patch;
    } else if ('data' in ch) {
      change.data = ch.data;
      m.resync = false;
    } else if (ch.gone) {
      change.gone = true;
      m.resync = false;
      m.pushed = false;
      for (const c of this.conns) c.subs.delete(id);
    }
    if ('members' in ch) change.members = ch.members ?? [];
    if ('by' in ch) { change.by = ch.by; m.by = ch.by; }
    m.owner = tx.owner;
    const facts = { cached: false };
    if (!ch.gone) facts.live = !conn.closed;
    for (const f of FIELDS) if (f in ch) facts[f] = ch[f] ?? (f === 'flux' || f === 'viewers' ? EMPTY : null);
    this.store.set_facts(doc, facts);
    this.store.apply(doc, change);
    this.on_doc(doc);
  }

  #resync(doc) {
    const m = this.#meta(doc);
    m.resync = true;
    if (!m.sub) this.#subscribe(doc);
  }

  // A pushed doc no reader asked for is released after its grace.
  #grace(doc) {
    const m = this.#meta(doc);
    if (m.grace !== null) return;
    m.grace = setTimeout(() => {
      m.grace = null;
      if (m.pushed && !this.wants.get(id_of(doc))) this.unsub(doc);
    }, this.push_grace_ms);
    m.grace.unref?.();
  }
}

function split(id) {
  const i = id.indexOf('/');
  return [id.slice(0, i), id.slice(i + 1)];
}
