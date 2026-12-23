// Reads that stay requests: an async read whose answer lands on a doc through
// the store's apply path, as the link's do. The engine has no async, so computed
// values stay synchronous and whatever must wait is a request. A read asked
// while another read of the same doc is pending goes by one of three modes,
// `join`, `again` or `latest` (`MODES` below). guide/stack.html shows where a
// request sits among Gad's parts.
//
// @tt-about request
import { ERROR_CLASSES, gad_error, fed_by_request, gad_of } from './doc.mjs';

/**
 * How a read asked while one of the same doc is pending goes:
 * - `join` waits on the pending read, and reads nothing once the doc has
 *   answered or failed; a doc whose read was cancelled before either is read;
 * - `again` reads once more after the pending read, however often it is asked
 *   meanwhile, and reads at once when none is pending;
 * - `latest` reads at once and drops the older read: whoever waited on it
 *   waits for the newest.
 */
export const MODES = Object.freeze(['join', 'again', 'latest']);

/** How long one attempt may run before it fails as `transient` (ms). */
export const READ_DEADLINE_MS = 30_000;

/** The first retry's wait; each later one doubles it (ms). */
export const RETRY_MS = 1000;

/** The default `wait` of a reader: a `transient` read again after `retry_ms`, doubling. */
export function backoff({ retry_ms = RETRY_MS } = {}) {
  return ({ attempt }) => retry_ms * 2 ** (attempt - 1);
}

/** A `wait` for a host that reads again on its own events: every retry waits for `wake()`. */
export const on_wake = () => null;

// Each retry that waits, by the function that makes it now.
const waiting = new Set();

/**
 * The host's event: every read retry that waits is made now, whether `wait`
 * held it or gave it a time. Each is made once, however often this is called.
 */
export function wake() {
  for (const go of [...waiting]) go();
}

// Wait `ms`, or for `wake()` when it is `null`. A cancelled or superseded read
// stops waiting through `entry.retry`, so no attempt is left hanging.
function pause(entry, ms) {
  return new Promise((resolve) => {
    const go = () => {
      clearTimeout(timer);
      waiting.delete(go);
      if (entry.retry === go) entry.retry = null;
      resolve();
    };
    const timer = typeof ms === 'number' ? setTimeout(go, ms) : null;
    waiting.add(go);
    entry.retry = go;
  });
}

// One read state per doc, shared by every reader of it, since the doc has one
// `reading` fact: plain bookkeeping that no reader depends on, kept as `read`
// in Gad's untracked record of the doc.

const let_go = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

function entry_of(doc) {
  const record = gad_of(doc);
  let entry = record.read;
  if (entry === undefined) {
    entry = {
      req: 0,            // the current attempt's number: an older one writes nothing
      pending: false,
      again: false,      // a follow-up is owed after the pending read
      settled: false,    // the doc answered or failed: a join reads nothing
      abort: null,       // aborts the current attempt's load
      last: Promise.resolve(),
      dropped: let_go(), // lets every waiter go when the read is cancelled
      reader: null,      // the request whose load the next attempt runs
      retry: null,       // ends the wait of a retry that waits
    };
    record.read = entry;
  }
  return entry;
}

const waits = (entry) => Promise.race([entry.last, entry.dropped.promise]);

/**
 * A reader of the docs of `kind`, a registered class or its name, through
 * `load(key, {signal, doc})`, which returns the doc's data (`undefined` is
 * `null`, none) or throws. A thrown `{class}` of `ERROR_CLASSES` keeps its
 * class, a deadline is `transient`, and anything else is `internal`; only
 * `transient` is retried, `retries` times, when `wait({what: 'read',
 * attempt, error})` says: after the ms it returns, or at `wake()` when it
 * returns `null`. The default `wait` is `backoff()`: `RETRY_MS`, doubling.
 * Marks the kind as fed by requests, never by the link.
 */
export function request(kind, load, { mode = 'join', deadline = READ_DEADLINE_MS, retries = 2, wait = backoff() } = {}) {
  const name = typeof kind === 'string' ? kind : kind?.kind;
  if (typeof name !== 'string') throw new TypeError('request needs a kind or its name');
  if (typeof load !== 'function') throw new TypeError(`request ${name}: load is not a function`);
  check_mode(mode);
  if (typeof wait !== 'function') throw new TypeError(`request ${name}: wait is not a function`);

  const reader = {
    kind: name,
    /**
     * Read `doc` as `mode` says (the request's own by default). Through a
     * hidden `active`, the read is owed until it is shown and this returns at
     * once. Otherwise it returns a promise that settles once the read
     * answering this call has landed, or it was cancelled; it never rejects.
     */
    read(doc, { mode: asked = mode, active: host } = {}) {
      check_doc(doc);
      check_mode(asked);
      if (host !== undefined && !host.shown) return host.owe(reader, doc, asked);
      const landing = start(doc, asked);
      host?.track_read?.(landing);
      return landing;
    },

    /** Settles once the pending read of `doc` and its follow-ups have landed; at once when none is pending. */
    landed(doc) {
      const entry = gad_of(doc).read;
      return entry?.pending ? waits(entry) : Promise.resolve();
    },

    /** Drop the pending read of `doc`, keeping its data, and abort its load; whoever waits on it is let go. */
    cancel(doc) {
      const entry = gad_of(doc).read;
      if (entry === undefined || !entry.pending) return;
      entry.req++;
      entry.abort?.abort();
      entry.retry?.();
      entry.again = false;
      entry.pending = false;
      entry.last = Promise.resolve();
      entry.dropped.resolve();
      entry.dropped = let_go();
      doc.store.set_facts(doc, { reading: false });
    },
  };

  function check_doc(doc) {
    if (doc?.constructor?.kind !== name) throw new TypeError(`request ${name} cannot read ${doc?.id ?? doc}`);
  }

  function start(doc, asked) {
    const entry = entry_of(doc);
    if (asked !== 'latest') {
      if (entry.pending) {
        entry.again ||= asked === 'again';
        return waits(entry);
      }
      if (asked === 'join' && entry.settled) return Promise.resolve();
    }
    entry.reader = reader;
    entry.pending = true;
    entry.again = false;
    const mine = ++entry.req;
    entry.retry?.(); // a `latest` read ends the older one's wait
    entry.last = run(doc, entry, mine, 0);
    return waits(entry);
  }

  // One attempt. It starts in a microtask, so a read asked from a draw or a
  // prepared value writes nothing in the caller's recording.
  async function run(doc, entry, mine, attempt) {
    await null;
    const current = () => mine === entry.req;
    if (!current()) return entry.last;
    entry.abort?.abort();
    const abort = entry.abort = new AbortController();
    const { load: loader, deadline: limit } = entry.reader.config;
    const store = doc.store;
    if (attempt === 0) store.set_facts(doc, { reading: true });
    let timer = null;
    let late = null;
    let data, error;
    try {
      // Ends the attempt when it is aborted, by its deadline or by a newer read
      // or a cancel, whether or not the load heeds its signal.
      const ended = new Promise((_, reject) => {
        abort.signal.addEventListener('abort', () => reject(abort.signal.reason), { once: true });
      });
      timer = setTimeout(() => {
        late = gad_error('transient', `no answer in ${Math.round(limit / 1000)} s`);
        abort.abort(late);
      }, limit);
      data = await Promise.race([loader(doc.key, { signal: abort.signal, doc }), ended]);
    } catch (thrown) {
      error = late ?? classify(thrown);
    } finally {
      clearTimeout(timer);
    }
    // A newer read answers for this one: whoever waits on this one waits for that one.
    if (!current()) return entry.last;
    if (error !== undefined && error.class === 'transient' && attempt < entry.reader.config.retries) {
      await pause(entry, entry.reader.config.wait({ what: 'read', attempt: attempt + 1, error }));
      if (!current()) return entry.last;
      return run(doc, entry, mine, attempt + 1);
    }
    if (error === undefined) {
      store.apply(doc, { data: data === undefined ? null : data });
      store.set_facts(doc, { live: true });
    } else {
      store.set_facts(doc, { error });
    }
    entry.settled = true;
    if (entry.again) {
      entry.again = false;
      entry.last = run(doc, entry, ++entry.req, 0);
      return entry.last;
    }
    entry.pending = false;
    store.set_facts(doc, { reading: false });
  }

  reader.config = Object.freeze({ load, deadline, retries, wait });
  fed_by_request(name, reader);
  return Object.freeze(reader);
}

function check_mode(mode) {
  if (!MODES.includes(mode)) throw new TypeError(`unknown read mode ${mode}`);
}

// A load's failure as a doc error: its own class when it names one, a
// deadline as transient, anything else as internal, which is never retried.
function classify(thrown) {
  if (thrown !== null && typeof thrown === 'object' && ERROR_CLASSES.includes(thrown.class)) {
    return gad_error(thrown.class, thrown.why ?? thrown.message ?? thrown.class);
  }
  return gad_error('internal', thrown instanceof Error ? thrown.message : String(thrown));
}

const STRENGTH = { join: 0, again: 1, latest: 2 };

/**
 * A host's explicit active state, separate from DOM `hidden`, shared by
 * `request` and `track`. Defaults to `false` (inactive until shown) and may
 * chain under a `parent` handle so one container controls its whole subtree.
 * While inactive (`shown` false), reads asked through it are owed and return
 * at once; `show()` activates attached hosts, runs each owed read once with
 * the strongest mode asked (latest, again, join), and resolves once owed and
 * activation-triggered reads have landed. `dispose()` detaches from `parent`.
 */
export function active(shown = false, { parent } = {}) {
  let own = Boolean(shown);
  const owed = new Map();      // doc → {reader, mode}
  const listeners = new Set(); // (shown, collect) => void
  let collecting = null;       // Promise[] while activating, to await draw-triggered reads
  let disposed = false;

  const effective = () => own && (!parent || parent.shown);
  let current = effective();

  const activate = (collect) => {
    const reads = collect ?? [];
    collecting = reads;
    try {
      for (const [doc, { reader, mode }] of owed) reads.push(reader.read(doc, { mode }));
      owed.clear();
      for (const listener of [...listeners]) listener(true, reads);
    } finally {
      collecting = null;
    }
    return reads;
  };

  const sync = (collect) => {
    const next = effective();
    if (next === current) return [];
    current = next;
    if (next) return activate(collect);
    for (const listener of [...listeners]) listener(false, null);
    return [];
  };

  const unsub_parent = parent?.on_change?.((_parent_shown, collect) => {
    if (!disposed) sync(collect);
  }) ?? null;

  const host = {
    get shown() { return effective(); },
    /** How many docs have a read owed. */
    get owed() { return owed.size; },
    hide() {
      own = false;
      sync(null);
    },
    show() {
      own = true;
      const reads = sync(null);
      return reads.length ? Promise.all(reads).then(() => undefined) : Promise.resolve();
    },
    owe(reader, doc, mode) {
      const held = owed.get(doc);
      if (held === undefined || STRENGTH[mode] >= STRENGTH[held.mode]) owed.set(doc, { reader, mode });
      return Promise.resolve();
    },
    /** Registers a listener called with `(shown, collect)` on effective state transitions. */
    on_change(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    /** Records a read started during activation so `show()` awaits its landing. */
    track_read(promise) {
      collecting?.push(promise);
    },
    /** Detaches this handle from its parent and drops its listeners. */
    dispose() {
      if (disposed) return;
      disposed = true;
      unsub_parent?.();
      listeners.clear();
      owed.clear();
    },
  };
  return host;
}
