// The subscription trace of a store made with `trace: true`: one entry for each
// life of a source subscription, from the first hold, `sub` or push until the
// release, with who read it first, the run that led there, and who holds it
// now. A page test reads it through `store.subscriptions()`. Entries are kept as
// long as the store, so tracing is for diagnosis and tests.
//
// @tt-about gad-doc
import { world } from './engine.mjs';

/** True once any trace exists: until then no reader is followed. */
export let traced = false;

// The reader that runs now: `{path, cause, handle?}`, or null outside any.
let current = null;

/** Internal to Gad's modules. The reader that runs now. */
export const frame = () => current;

/** Internal to Gad's modules. Run `fn` as the reader `next`: `{path, cause, handle?}`. */
export function within(next, fn) {
  const outer = current;
  current = next;
  try { return fn(); } finally { current = outer; }
}

const now = () => globalThis.performance?.now() ?? Date.now();
const id_of = (doc) => world.withoutRecording(() => doc.id);
// The docs a recorder holds: those whose `doc_db` it read, which is what keeps a subscription.
const held_by = (recorder) => world.sourcesOf(recorder).filter(({ key }) => key === 'doc_db').map(({ object }) => object);

/** Internal to Gad's modules. What one store records; `gad/doc.mjs`, `link.mjs` and `track.mjs` report to it. */
export class Trace {
  constructor() {
    traced = true;
    this.start = now();
    this.entries = [];
    this.open = new Map(); // doc id → the entry of the subscription that lives now
    this.hosts = new Set(); // the track handles that read a doc of this store
    this.changes = new WeakMap(); // doc → the number of its last change
    this.count = 0;
  }

  /** A hold, a `sub` or a push of `doc`: its entry, made now when none lives. */
  hold(doc) {
    const id = id_of(doc);
    let entry = this.open.get(id);
    if (entry === undefined) {
      entry = { doc, id, origin: 'request', path: null, cause: null, after: null, round: null, read: null, sent: null, pushed: null, data: null, released: null };
      this.open.set(id, entry);
      this.entries.push(entry);
    }
    return entry;
  }

  sent(doc) { this.hold(doc).sent ??= this.#time(); }

  pushed(doc) {
    const entry = this.hold(doc);
    entry.pushed ??= this.#time();
    if (entry.sent === null) entry.origin = 'pushed';
  }

  data(doc) {
    const entry = this.open.get(id_of(doc));
    if (entry) entry.data ??= this.#time();
  }

  released(doc) {
    const id = id_of(doc);
    const entry = this.open.get(id);
    if (entry === undefined) return;
    entry.released = this.#time();
    this.open.delete(id);
  }

  /** A read of `doc` by `reader` (the one running by default); the first one is kept. */
  read(doc, reader = current) {
    if (reader?.handle) this.hosts.add(reader.handle);
    const entry = this.open.get(id_of(doc));
    if (entry === undefined || entry.path !== null) return;
    entry.path = Object.freeze([...(reader?.path ?? []), entry.id]);
    entry.cause = reader?.cause ?? null;
    const before = this.open.get(entry.cause?.from);
    const follows = before !== undefined && before !== entry;
    entry.after = follows ? before.id : null;
    entry.round = follows ? (before.round ?? 0) + 1 : 1;
    entry.read = this.#time();
  }

  /** `doc` changed: what a prepared value's rerun is put down to. */
  changed(doc) { this.changes.set(doc, ++this.count); }

  /**
   * Follow one prepared or latched value named `label`: `run(fn)` around each of
   * its runs, `saw(repeater)` after one. Its first run has the cause of the reader
   * that started it, a rerun the last changed doc among those it read.
   */
  follow(label) {
    const path = Object.freeze([...(current?.path ?? []), label]);
    let cause = current?.cause ?? null;
    let reads = null;
    let seen = 0;
    return {
      path,
      get cause() { return cause; },
      run: (fn) => {
        if (reads !== null) cause = this.#woken(reads, seen);
        seen = this.count;
        return within({ path, cause }, fn);
      },
      saw: (repeater) => { reads = world.sourcesOf(repeater).map(({ object }) => object); },
    };
  }

  #woken(reads, seen) {
    let last = null;
    for (const object of reads) {
      if ((this.changes.get(object) ?? 0) > (last === null ? seen : this.changes.get(last))) last = object;
    }
    return Object.freeze(last === null ? { reason: 'change' } : { reason: 'change', from: id_of(last) });
  }

  #time() { return now() - this.start; }

  /** The entries as plain data, read without recording: no hold is taken and nothing is subscribed. */
  snapshot(store) {
    return world.withoutRecording(() => {
      const readers = this.#readers(store);
      return this.entries.map(({ doc, pushed, ...entry }) => {
        const live = entry.released === null;
        const found = (live && readers.get(doc)) || [];
        return {
          ...entry,
          path: entry.path && [...entry.path],
          cause: entry.cause && { ...entry.cause },
          readers: found.map((path) => ({ path: [...path] })),
          holds: live ? holds_of(store, doc, found.length > 0) : [],
        };
      });
    });
  }

  // doc → the paths of the readers that hold it now.
  #readers(store) {
    const readers = new Map();
    const add = (docs, path) => {
      for (const doc of new Set(docs)) {
        if (!readers.has(doc)) readers.set(doc, []);
        readers.get(doc).push(path);
      }
    };
    for (const handle of this.hosts) {
      if (!handle.connected) continue;
      // The state watches read `doc_db` of every doc the draw read, so they hold what the draw alone would not.
      add([...(handle.recorder ? held_by(handle.recorder) : []), ...handle.watches.keys()], [handle.name]);
    }
    for (const { repeater, path } of store.prepared_readers()) add(held_by(repeater), path);
    return readers;
  }
}

// Why `doc` is subscribed besides the readers the trace names.
function holds_of(store, doc, has_reader) {
  const { views, held, checking } = store.holds(doc);
  const link = store.source?.holding?.(doc);
  const holds = [];
  if (views) holds.push({ what: 'view', count: views });
  if (store.idle.has(doc)) holds.push({ what: 'idle' });
  if (link?.grace) holds.push({ what: 'grace' });
  if (link && link.holds > views + (held ? 1 : 0)) holds.push({ what: 'link', count: link.holds - views - (held ? 1 : 0) });
  if (checking) holds.push({ what: 'release-pending' });
  if (!has_reader && world.hasObservers(doc, 'doc_db')) holds.push({ what: 'observer' });
  return holds;
}
