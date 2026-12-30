// Gad's doc core (gad/doc.mjs): one observable per (kind, key), the three
// versions and acknowledgement, lazy computed values, derived and local docs,
// the state table of the finding's § 4 with its one delay, errors, explain and
// stats; prepared values, the subscription lifetime, relations, gather and
// latch (stage 3). Actions are test/actions.test.mjs's.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { detached, reads_of, world } from '../gad/engine.mjs';
import {
  Doc, STATES, ERROR_CLASSES, UPDATING_AFTER_MS, gad_error, retryable, fresh, relations_of, can_act, gad_of,
  prepared_cause, doc_id,
} from '../gad/doc.mjs';
import { Collection } from '../gad/collection.mjs';
import { Store, DOC_CEILING, IDLE_MS } from '../gad/store.mjs';
import { merge_patch, parse_wire_id, relation_keys, wire_id } from '../gad/wire.mjs';
import { track, settled } from '../gad/track.mjs';

const { repeat, isObservable } = world;

class Session extends Doc {
  static kind = 'session';
  static computed = {
    label() { const d = this.data; return d && (d.title ?? d.name ?? null); },
    tree() { const d = this.data; return d && this.store.doc('tree', d.tree); },
    tree_name() { const t = this.tree; return t && t.data?.name; },
    boom() { throw new Error('boom'); },
    via_boom() { return this.boom; },
  };
}
class Tree extends Doc { static kind = 'tree'; }
class Group extends Doc {
  static kind = 'group';
  static computed = {
    data() {
      const s = this.store.doc('session', this.key).data;
      return s && Object.freeze({ count: s.todos.length });
    },
  };
}
class Pane extends Doc { static kind = 'pane'; static computed = { tab() { return this.data?.tab ?? null; } }; }
class Paid extends Doc { static kind = 'paid'; get kind_lock() { return this.data?.paid ? 'already paid' : ''; } }

function store(options) { return new Store(options).register(Session, Tree, Group, Pane, Paid); }
function live(s, doc) { s.net.link = 'up'; s.set_facts(doc, { subscribed: true, live: true }); return doc; }
const v = (ver_g, ver_base = 1) => ({ ver_base, ver_g });

describe('required arguments to doc helpers', () => {
  it('distinguishes a missing key from a prepared key without a recorded cause', () => {
    const doc = store().doc('session', 'k');
    assert.equal(prepared_cause(doc, '$title'), undefined);
    assert.throws(() => prepared_cause(doc, undefined), TypeError);
  });
});

describe('identity: one observable per (kind, key)', () => {
  it('memoises observable(new Kind(key)), which keeps instanceof and is the doc itself', () => {
    const s = store();
    const a = s.doc('session', 'r:1');
    assert.equal(s.doc(Session, 'r:1'), a);
    assert.notEqual(s.doc('session', 'r:2'), a);
    assert.ok(isObservable(a));
    assert.ok(a instanceof Session && a instanceof Doc);
    assert.equal(a.kind, 'session');
    assert.equal(a.key, 'r:1');
    assert.equal(a.id, 'session#r:1');
    assert.equal(a.store, s);
  });

  it('keeps the stored fields as own snake_case properties and the bookkeeping off the object', () => {
    const doc = store().doc('session', 'k');
    const fields = Object.keys(world.innerMeta(doc).target);
    assert.deepEqual(fields.filter((f) => /[A-Z]/.test(f)), []);
    for (const f of ['doc_db', 'doc_old', 'old_version', 'doc_new', 'acknowledged', 'version', 'live', 'cached', 'error', 'jobs', 'flux', 'viewers', 'lock', 'gone']) {
      assert.ok(fields.includes(f), f);
    }
    assert.ok(!fields.includes('store'));
    assert.equal(Object.getOwnPropertySymbols(world.innerMeta(doc).target).length, 0);
  });

  it("keeps the bookkeeping in the engine's untracked record, whose writes rerun no reader", () => {
    const s = store();
    const doc = s.doc('session', 'k');
    assert.equal(gad_of(doc), world.untrackedMeta(doc).gad);
    assert.equal(gad_of(doc).store, s);
    let runs = 0;
    repeat(() => { runs++; doc.data; doc.store; Object.keys(doc); });
    gad_of(doc).probe = 1;
    gad_of(doc).checking = !gad_of(doc).checking;
    assert.equal(runs, 1);
    assert.throws(() => gad_of({}), /expects an observable object/);
  });

  it('refuses an unregistered kind, a kind without static kind and a second class for one kind', () => {
    const s = store();
    assert.throws(() => s.doc('nope', 'k'), /not registered/);
    class Nameless extends Doc {}
    assert.throws(() => s.register(Nameless), /no static kind/);
    class Other extends Doc { static kind = 'tree'; }
    assert.throws(() => s.register(Other), /already registered/);
    class Plain { static kind = 'plain'; }
    assert.throws(() => s.register(/** @type {any} */ (Plain)), { name: 'TypeError', message: 'Plain does not extend Doc' });
    assert.equal(s.kinds.has('plain'), false);
  });

  it('refuses a computed value, a prepared value and a relation named cascadeMetadataObject or cascadeTimelinesObject, and does not register the kind', () => {
    for (const name of ['cascadeMetadataObject', 'cascadeTimelinesObject']) {
      for (const [group, value] of [['computed', () => 1], ['prepared', () => 1], ['relations', { kind: 'tree' }]]) {
        class Kept extends Doc { static kind = 'kept'; static [group] = { [name]: value }; }
        const refusing = new Store();
        assert.throws(() => refusing.register(Kept),
          { name: 'TypeError', message: `kept.${name} is a name the engine keeps for its own bookkeeping` }, `${group} ${name}`);
        assert.equal(refusing.kinds.has('kept'), false, 'a kind refused for a name is not registered');
      }
    }
    class Broken extends Doc { static kind = 'broken'; static computed = { n: 1 }; }
    const s = new Store();
    assert.throws(() => s.register(Broken), { name: 'TypeError', message: 'broken.n is not a function' });
    assert.equal(s.kinds.has('broken'), false, 'nor is a kind refused for a value that is no function');
  });

  it('names the registered kind when an entry of a base class without its own kind is refused', () => {
    for (const [group, value, fault] of [['computed', 1, 'is not a function'], ['prepared', 1, 'is not a function'], ['relations', {}, 'names no kind']]) {
      class Base extends Doc { static [group] = { n: value }; }
      class Child extends Base { static kind = 'child'; }
      assert.throws(() => new Store().register(Child), { name: 'TypeError', message: `child.n ${fault}` }, group);
    }
  });
});

describe('three versions and acknowledgement', () => {
  it('shows doc_db, deep-frozen, as data; the first version arrives acknowledged with no doc_old', () => {
    const s = store();
    const doc = s.doc('session', 'k');
    s.apply(doc, { data: { title: 'T', rows: [{ id: 'a' }] }, version: v(1) });
    assert.equal(doc.data, doc.doc_db);
    assert.ok(Object.isFrozen(doc.data.rows[0]));
    assert.equal(doc.acknowledged, true);
    assert.equal(doc.doc_old, undefined);
    assert.deepEqual(doc.version, { ver_base: 1, ver_g: 1 });
  });

  it("acknowledges a first version another agent made, and shows that agent's next change against it", () => {
    const s = store({ agent: 'me' });
    const doc = live(s, s.doc('session', 'k'));
    s.apply(doc, { data: { title: 'A' }, version: v(1), by: 'other' });
    assert.equal(doc.acknowledged, true);
    assert.equal(doc.doc_old, undefined);
    assert.equal(doc.state, 'normal');
    s.apply(doc, { data: { title: 'B' }, version: v(2), by: 'other' });
    assert.equal(doc.state, 'changed');
    assert.equal(doc.doc_old.title, 'A');
    assert.deepEqual(doc.old_version, v(1));
  });

  it('moves doc_old to the replaced version while acknowledged, and an own change keeps it acknowledged', () => {
    const s = store({ agent: 'me' });
    const doc = s.doc('session', 'k');
    s.apply(doc, { data: { title: 'A' }, version: v(1) });
    s.apply(doc, { data: { title: 'B' }, version: v(2), by: 'me' });
    assert.equal(doc.doc_old.title, 'A');
    assert.deepEqual(doc.old_version, { ver_base: 1, ver_g: 1 });
    assert.equal(doc.acknowledged, true);
    assert.equal(doc.state, 'normal');
  });

  it("holds doc_old at what the tab accepted across another agent's changes, until acknowledged", () => {
    const s = store({ agent: 'me' });
    const doc = s.doc('session', 'k');
    live(s, doc);
    s.apply(doc, { data: { title: 'A' }, version: v(1) });
    s.apply(doc, { data: { title: 'B' }, version: v(2), by: 'other' });
    s.apply(doc, { data: { title: 'C' }, version: v(3), by: 'other' });
    assert.equal(doc.data.title, 'C', 'the screen shows the source version');
    assert.equal(doc.doc_old.title, 'A');
    assert.equal(doc.acknowledged, false);
    assert.equal(doc.state, 'changed');
    doc.acknowledge();
    assert.equal(doc.state, 'normal');
    s.apply(doc, { data: { title: 'D' }, version: v(4), by: 'me' });
    assert.equal(doc.doc_old.title, 'C');
  });

  it("moves doc_old past the reader's own save when a surprise brings the version alone", () => {
    const s = store({ agent: 'me' });
    const doc = s.doc('session', 'k');
    live(s, doc);
    s.apply(doc, { data: { title: 'A' }, version: v(1) });
    s.apply(doc, { data: { title: 'B' }, version: v(2), by: 'me' });
    s.apply(doc, { version: v(3), by: 'other' });
    assert.equal(doc.acknowledged, false);
    assert.equal(doc.doc_old.title, 'B');
    assert.equal(doc.state, 'normal');
  });

  function restored() {
    const s = store({ agent: 'me' });
    const doc = s.doc('session', 'k');
    live(s, doc);
    s.apply(doc, { data: { title: 'A' }, version: v(1) });
    s.apply(doc, { gone: true, version: v(2), by: 'ann' });
    s.apply(doc, { data: { title: 'C' }, version: v(3), by: 'bo' });
    return { s, doc };
  }

  it('shows a surprise restore against the version seen before deletion until acknowledged', () => {
    const { s, doc } = restored();
    assert.equal(doc.state, 'changed');
    assert.equal(doc.acknowledged, false);
    assert.equal(doc.data.title, 'C');
    assert.equal(doc.doc_old.title, 'A');
    assert.deepEqual(doc.old_version, v(1));
    doc.acknowledge();
    assert.equal(doc.state, 'normal');
    s.apply(doc, { data: { title: 'D' }, version: v(4), by: 'ann' });
    assert.equal(doc.doc_old.title, 'C');
    s.answer_versions([v(4)]);
    assert.equal(doc.state, 'normal');
  });

  it('keeps the restore pending across a later answer but forgets the deletion', () => {
    const { s, doc } = restored();
    s.apply(doc, { data: { title: 'D' }, version: v(4), by: 'ann' });
    s.answer_versions([v(4)]);
    assert.equal(doc.state, 'changed');
    assert.equal(doc.doc_old.title, 'A');
    s.answer_versions([v(3)]);
    assert.equal(doc.acknowledged, true);
    assert.equal(doc.state, 'normal');
  });

  it("acknowledges another agent's restore after a deletion the reader acknowledged or made", () => {
    for (const by of ['ann', 'me']) {
      const s = store({ agent: 'me' });
      const doc = live(s, s.doc('session', 'k'));
      s.apply(doc, { data: { title: 'A' }, version: v(1) });
      s.apply(doc, { gone: true, version: v(2), by });
      if (by !== 'me') doc.acknowledge();
      s.apply(doc, { data: { title: 'C' }, version: v(3), by: 'bo' });
      live(s, doc);
      assert.equal(doc.data.title, 'C', by);
      assert.equal(doc.acknowledged, true, by);
      assert.equal(doc.state, 'normal', by);
    }
  });

  it("does not show a readable doc as missing after an action's not_found refusal", () => {
    const s = store();
    const doc = live(s, s.doc('session', 'k'));
    s.apply(doc, { data: { title: 'A' }, version: v(1) });
    s.set_facts(doc, { error: gad_error('not_found', 'no action', 'action') });
    assert.equal(doc.state, 'normal');
  });

  it('builds a patch as new frozen data sharing unchanged subtrees', () => {
    const s = store();
    const doc = s.doc('session', 'k');
    s.apply(doc, { data: { title: 'A', rows: [{ id: 'a' }] }, version: v(1) });
    const rows = doc.data.rows;
    s.apply(doc, { patch: { title: 'B' }, version: v(2) });
    assert.equal(doc.data.title, 'B');
    assert.equal(doc.data.rows, rows);
    assert.ok(Object.isFrozen(doc.data));
  });

  it('refuses a change that carries nothing, and leaves the doc as it was', () => {
    const s = store({ agent: 'me' });
    const doc = s.doc('session', 'k');
    s.apply(doc, { data: { title: 'A' }, version: v(1) });
    const data = doc.data;
    for (const change of [{}, { by: 'other' }]) {
      assert.throws(() => s.apply(doc, change), { name: 'TypeError', message: /a change needs/ });
    }
    assert.equal(doc.data, data);
    assert.equal(doc.acknowledged, true);
  });

  it('keeps staged doc_new apart from the shown data', () => {
    const s = store();
    const doc = s.doc('session', 'k');
    s.apply(doc, { data: { title: 'A', n: 1 }, version: v(1) });
    doc.stage({ title: 'draft' });
    doc.stage({ n: 2 });
    assert.deepEqual(doc.doc_new, { title: 'draft', n: 2 });
    assert.equal(doc.data.title, 'A');
    assert.ok(Object.isFrozen(doc.doc_new));
    doc.unstage();
    assert.equal(doc.doc_new, undefined);
  });

  it('keeps a gone doc\'s content in doc_old and shows it deleted', () => {
    const s = store();
    const doc = live(s, s.doc('session', 'k'));
    s.apply(doc, { data: { title: 'A' }, version: v(1) });
    s.apply(doc, { gone: true, version: v(2) });
    assert.equal(doc.state, 'deleted');
    assert.equal(doc.data, undefined);
    assert.equal(doc.doc_old.title, 'A');
    assert.equal(doc.live, false);
  });

  it('keeps the content last shown, not the one accepted, when a doc is deleted while unacknowledged', () => {
    const s = store({ agent: 'me' });
    const doc = live(s, s.doc('session', 'k'));
    s.apply(doc, { data: { title: 'A' }, version: v(1) });
    s.apply(doc, { data: { title: 'B' }, version: v(2), by: 'other' });
    s.apply(doc, { data: { title: 'D' }, version: v(3), by: 'other' });
    assert.equal(doc.doc_old.title, 'A');
    s.apply(doc, { gone: true, version: v(4), by: 'other' });
    assert.equal(doc.state, 'deleted');
    assert.equal(doc.doc_old.title, 'D');
    assert.deepEqual(doc.old_version, v(3));
  });

  it('writes equal content without telling readers (deep-frozen equals)', () => {
    const s = store();
    const doc = s.doc('session', 'k');
    s.apply(doc, { data: { title: 'A', rows: [1] }, version: v(1) });
    let runs = 0;
    repeat(() => { runs++; doc.data; });
    s.apply(doc, { data: { title: 'A', rows: [1] } });
    assert.equal(runs, 1);
  });
});

describe('a doc holds an append stream', () => {
  const part = (at, end, items, extra = {}) => ({ stream: 's1', at, end, items, ...extra });

  it('adds an append that continues what it holds, takes any other as the stream, and wakes its readers', () => {
    const store = new Store().register(Session);
    const doc = store.peek('session', 'k');
    assert.equal(doc.stream, null);
    const seen = [];
    const reader = repeat(() => { seen.push(doc.stream?.items.length ?? null); });
    store.apply(doc, { data: {}, version: { ver_base: 'A', ver_g: 1 }, append: part(100, 120, ['a', { n: 1 }], { more: true }) });
    const first = doc.stream;
    assert.deepEqual(first, { id: 's1', at: 100, end: 120, items: ['a', { n: 1 }], more: true });
    store.apply(doc, { append: part(120, 130, ['c']) });
    assert.deepEqual(doc.stream, { id: 's1', at: 100, end: 130, items: ['a', { n: 1 }, 'c'], more: false });
    assert.deepEqual(first.items, ['a', { n: 1 }], 'what a reader took before is not changed under it');
    assert.equal(doc.stream.items[1], first.items[1], 'held items are kept, not copied');
    assert.ok(Object.isFrozen(doc.stream) && Object.isFrozen(doc.stream.items) && Object.isFrozen(doc.stream.items[1]));
    store.apply(doc, { append: { ...part(0, 5, ['x']), stream: 's2' } });
    assert.deepEqual(doc.stream, { id: 's2', at: 0, end: 5, items: ['x'], more: false }, 'another stream is held from its own at');
    assert.deepEqual(seen, [null, 2, 3, 1]);
    assert.deepEqual([doc.data, doc.acknowledged, doc.state], [{}, true, doc.state], 'an append is no change of the data');
    reader.dispose();
  });

  it('holds the same stream from its at when that is not the held end, adding nothing to what it held', () => {
    const store = new Store().register(Session);
    const doc = store.peek('session', 'k');
    store.apply(doc, { data: {}, version: { ver_base: 'A', ver_g: 1 }, append: part(0, 20, ['a', 'b']) });
    store.apply(doc, { data: {}, version: { ver_base: 'A', ver_g: 2 }, append: part(0, 30, ['a', 'b', 'c']) });
    assert.deepEqual(doc.stream, { id: 's1', at: 0, end: 30, items: ['a', 'b', 'c'], more: false }, 'resent from the start');
    store.apply(doc, { data: {}, version: { ver_base: 'A', ver_g: 3 }, append: part(50, 60, ['f']) });
    assert.deepEqual(doc.stream, { id: 's1', at: 50, end: 60, items: ['f'], more: false }, 'after a gap');
  });

  it('goes back to the items it had when it sent its offset, for the answer to a resume', () => {
    const store = new Store().register(Session);
    const doc = store.peek('session', 'k');
    store.apply(doc, { data: {}, version: { ver_base: 'A', ver_g: 1 }, append: part(0, 20, ['a', 'b']) });
    store.apply(doc, { append: part(20, 30, ['c']) });
    store.apply(doc, { data: {}, version: { ver_base: 'A', ver_g: 3 }, append: part(20, 40, ['c', 'd']), rewind: 2 });
    assert.deepEqual(doc.stream, { id: 's1', at: 0, end: 40, items: ['a', 'b', 'c', 'd'], more: false });
    store.apply(doc, { data: {}, version: { ver_base: 'A', ver_g: 4 }, stream: null });
    assert.equal(doc.stream, null, 'a whole doc without a stream clears it');
  });
});

describe('computed values', () => {
  it('are lazy getters: nothing runs until read, and a reader follows the inputs', () => {
    const s = store();
    const doc = s.doc('session', 'k');
    const reads = () => s.stats().computed['session.label'].reads;
    const before = reads();
    s.apply(doc, { data: { title: 'A' } });
    assert.equal(reads(), before, 'not computed ahead of a read');
    const seen = [];
    repeat(() => seen.push(doc.label));
    s.apply(doc, { data: { title: 'B' } });
    assert.deepEqual(seen, ['A', 'B']);
  });

  it('are undefined while data they need is missing and null for none', () => {
    const s = store();
    const doc = s.doc('session', 'k');
    assert.equal(doc.label, undefined);
    assert.equal(doc.tree_name, undefined);
    s.apply(doc, { data: { tree: 't1' } });
    assert.equal(doc.label, null);
    assert.equal(doc.tree_name, undefined, 'the tree has not arrived');
    s.apply(s.doc('tree', 't1'), { data: { name: 'main' } });
    assert.equal(doc.tree_name, 'main');
  });

  it('rethrow a DOMException with a name and message that can be read', () => {
    class Coded extends Doc { static kind = 'coded'; static computed = { body() { return atob('%'); } }; }
    const doc = new Store().register(Coded).doc('coded', 'k');
    assert.throws(() => doc.body, (e) => {
      assert.ok(e instanceof DOMException);
      assert.equal(e.name, 'InvalidCharacterError');
      assert.equal(typeof e.message, 'string');
      assert.match(String(e), /^InvalidCharacterError: /);
      assert.equal(typeof e.code, 'number');
      assert.deepEqual(e.provenance, ['coded#k.body']);
      return true;
    });
  });

  it('rethrow with kind#key.name appended to the provenance path', () => {
    const doc = store().doc('session', 'k');
    assert.throws(() => doc.via_boom, (e) => {
      assert.deepEqual(e.provenance, ['session#k.boom', 'session#k.via_boom']);
      return true;
    });
    assert.equal(doc.label, undefined, 'the other values keep working');
  });
});

describe('derived and local docs', () => {
  it('a derived doc computes its data, is never subscribed and refuses actions', async () => {
    const s = store();
    assert.equal(Group.derived, true);
    assert.equal(Session.derived, false);
    const group = s.doc('group', 'k');
    assert.equal(group.data, undefined);
    assert.equal(group.subscribed, false);
    assert.equal(group.state, 'loading');
    s.apply(s.doc('session', 'k'), { data: { todos: ['a', 'b'] } });
    assert.deepEqual(group.data, { count: 2 });
    assert.equal(group.state, 'normal');
    assert.equal(group.stale, false);
    await assert.rejects(group.action('set', {}), /derived doc has no source/);
  });

  it('a derived doc is fresh, and latches, once the docs its data reads are live and uncached', async () => {
    const s = store();
    const session = s.doc('session', 'k');
    const group = s.doc('group', 'k');
    let count, seen;
    const own = detached(() => { count = group.latch('count', function () { return this.data.count; }); });
    const other = detached(() => { seen = s.local('pane', 'p').latch('seen', () => (fresh(group) ? true : undefined)); });
    s.apply(session, { data: { todos: ['a', 'b'] } });
    s.set_facts(session, { live: true, cached: true });
    await flush();
    assert.equal(fresh(group), false, 'its input is drawn from a cache');
    assert.deepEqual([count, seen], [undefined, undefined]);
    s.set_facts(session, { cached: false });
    await flush();
    assert.equal(fresh(group), true);
    assert.deepEqual([count, seen], [2, true]);
    own.dispose();
    other.dispose();
    await tick();
  });

  it('a latch holds the inputs of a derived doc while it waits for them', async () => {
    const log = [];
    const source = { sub(doc) { log.push(`sub ${doc.id}`); }, unsub(doc) { log.push(`unsub ${doc.id}`); } };
    const s = store({ idle_ms: 0, source });
    s.net.link = 'up';
    const session = s.doc('session', 'k');
    let count;
    const own = detached(() => { count = s.doc('group', 'k').latch('count', function () { return this.data?.count; }); });
    await flush();
    await tick();
    assert.deepEqual(log, ['sub session#k'], 'kept while the latch waits');
    answer(s, session, { todos: ['a'] });
    await flush();
    assert.equal(count, 1);
    own.dispose();
    await tick();
    assert.deepEqual(log, ['sub session#k', 'unsub session#k'], 'released once the latch is done');
  });

  it('a latch on a derived doc waits while its data is undefined over live inputs', async () => {
    class Current extends Doc { static kind = 'current'; static computed = { data() { return this.store.doc('session', 'k').data?.current; } }; }
    const s = store();
    s.register(Current);
    const session = s.doc('session', 'k');
    answer(s, session, {});
    const current = s.doc('current', 'k');
    let tab;
    const own = detached(() => { tab = current.latch('tab', function () { return this.data?.tab ?? 'overview'; }); });
    await flush();
    assert.equal(fresh(current), false);
    assert.equal(tab, undefined);
    answer(s, session, { current: { tab: 'files' } });
    await flush();
    assert.equal(tab, 'files');
    own.dispose();
    await tick();
  });

  it('a derived doc whose data throws waits while an input is not current, and fails over current ones', async () => {
    class Strict extends Doc { static kind = 'strict'; static computed = { data() { return this.store.doc('session', 'k').data.current.tab; } }; }
    const s = store();
    s.register(Strict);
    const session = s.doc('session', 'k');
    const strict = s.doc('strict', 'k');
    const read = () => strict.latch('tab', function () { return this.data; });
    let tab, error;
    const own = detached(() => { try { tab = read(); error = undefined; } catch (thrown) { error = thrown; } });
    for (const cached of [false, true]) {
      if (cached) answer(s, session, {}, { cached });
      await flush();
      assert.equal(fresh(strict), false);
      assert.deepEqual([tab, error], [undefined, undefined]);
    }
    s.set_facts(session, { cached: false });
    await flush();
    assert.ok(error instanceof TypeError);
    assert.throws(read, TypeError);
    assert.throws(() => fresh(strict), TypeError);
    answer(s, session, { current: { tab: 'files' } });
    await flush();
    assert.deepEqual([tab, error], ['files', undefined]);
    own.dispose();
    await tick();
  });

  it('a latch on a derived doc with a default waits while an input is live without data', async () => {
    class Defaulted extends Doc { static kind = 'defaulted'; static computed = { data() { return { count: this.store.doc('session', 'k').data?.todos.length ?? 0 }; } }; }
    const s = store();
    s.register(Defaulted);
    const session = live(s, s.doc('session', 'k'));
    const derived = s.doc('defaulted', 'k');
    let count;
    const own = detached(() => { count = derived.latch('count', function () { return this.data.count; }); });
    await flush();
    assert.deepEqual(derived.data, { count: 0 });
    assert.deepEqual([fresh(session), fresh(derived)], [false, false]);
    assert.equal(count, undefined);
    answer(s, session, { todos: ['a', 'b', 'c'] });
    await flush();
    assert.equal(fresh(derived), true);
    assert.equal(count, 3);
    own.dispose();
    await tick();
  });

  it('a derived doc over a collection is fresh once the membership is there, with or without other data', () => {
    class Sessions extends Collection { static kind = 'sessions'; }
    class Total extends Doc { static kind = 'total'; static computed = { data() { return { count: this.store.doc('sessions', 'k').membership()?.rows.length ?? 0 }; } }; }
    const s = store();
    s.register(Sessions, Total);
    const sessions = live(s, s.doc('sessions', 'k'));
    const total = s.doc('total', 'k');
    assert.equal(fresh(total), false);
    s.apply(sessions, { members: [{ kind: 'session', key: 'a' }] });
    assert.equal(sessions.data, undefined);
    assert.deepEqual(total.data, { count: 1 });
    assert.equal(fresh(total), true);
  });

  it('a latch on a derived doc waits for an input read through a prepared value, and takes its new result', async () => {
    for (const nested of [false, true]) {
      class Tally extends Doc {
        static kind = 'tally';
        static prepared = {
          inner() { return this.store.doc('session', 'a').data?.todos.length ?? 0; },
          count() { return nested ? this.inner : this.store.doc('session', 'a').data?.todos.length ?? 0; },
        };
        static computed = { data() { return { count: this.count }; } };
      }
      const s = store();
      s.register(Tally);
      const a = s.doc('session', 'a');
      answer(s, a, { todos: ['x'] });
      s.set_facts(a, { cached: true });
      const tally = s.doc('tally', 'k');
      let first;
      const own = detached(() => { first = tally.latch('first', function () { return this.data.count; }); });
      await flush();
      s.apply(a, { data: { todos: ['x', 'y'] }, cached: true });
      await flush();
      assert.equal(first, undefined, `nested ${nested}: the input is still cached`);
      world.transaction(() => {
        s.set_facts(a, { cached: false, live: true });
        s.apply(a, { data: { todos: ['x', 'y', 'z'] } });
      });
      await flush();
      assert.equal(first, 3, `nested ${nested}`);
      own.dispose();
      await tick();
    }
  });

  it('a derived doc over a prepared value that awaits its rerun is not fresh, and latches the rerun result', async () => {
    for (const { todos, expected } of [{ todos: ['x', 'y', 'z'], expected: 3 }, { todos: ['y'], expected: 1 }]) {
      class Tally extends Doc {
        static kind = 'tally';
        static prepared = { count() { return this.store.doc('session', 'a').data?.todos.length ?? 0; } };
        static computed = { data() { return { count: this.count }; } };
      }
      const s = store();
      s.register(Tally);
      const a = s.doc('session', 'a');
      answer(s, a, { todos: ['x'] });
      s.set_facts(a, { cached: true });
      const tally = s.doc('tally', 'k');
      let seen;
      const reader = detached(() => { seen = fresh(tally); void tally.data; });
      await flush();
      assert.equal(seen, false);
      let inside, first, own;
      world.transaction(() => {
        s.set_facts(a, { cached: false, live: true });
        s.apply(a, { data: { todos } });
        inside = fresh(tally);
        own = detached(() => { first = tally.latch('first', function () { return this.data.count; }); });
        assert.equal(first, undefined);
      });
      await flush();
      assert.equal(inside, false, `${expected}`);
      assert.equal(seen, true, `${expected}: a reader of fresh is told`);
      assert.equal(first, expected);
      own.dispose();
      reader.dispose();
      await tick();
    }
  });

  it('a latch that waits on a derived doc reruns when its data reads other inputs', async () => {
    const settings = world.observable({ id: 'a' });
    class Picked extends Doc { static kind = 'picked'; static computed = { data() { return this.store.doc('session', settings.id).data; } }; }
    const s = store();
    s.register(Picked);
    answer(s, s.doc('session', 'b'), { todos: ['x'] });
    let count;
    const own = detached(() => { count = s.doc('picked', 'k').latch('count', function () { return this.data.todos.length; }); });
    await flush();
    assert.equal(count, undefined);
    settings.id = 'b';
    await flush();
    assert.equal(count, 1);
    own.dispose();
    await tick();
  });

  it('a latch on a derived doc reruns when a prepared or latched value in its data reads other inputs for an equal result', async () => {
    for (const via of ['prepared', 'latch']) {
      const settings = world.observable({ id: 'a', tick: 0 });
      class Counted extends Doc {
        static kind = 'counted';
        static computed = {
          data() {
            // `tick` reruns the value with the same inputs and an equal result.
            const count = () => { void settings.tick; return this.store.doc('session', settings.id).data.todos.length; };
            // The latched one waits for more todos than either session has, so both values stay equal.
            return via === 'prepared' ? this.prepared('p', count) : this.latch('l', () => (count() > 1 ? count() : undefined)) ?? 0;
          },
        };
      }
      const s = store();
      s.register(Counted);
      const a = s.doc('session', 'a');
      answer(s, a, { todos: ['x'] });
      s.set_facts(a, { cached: true });
      const b = s.doc('session', 'b');
      answer(s, b, { todos: ['y'] });
      let count, states = 0;
      const own = detached(() => { count = s.doc('counted', 'k').latch('count', function () { return this.data; }); });
      const reader = detached(() => { fresh(s.doc('counted', 'k')); states++; });
      await flush();
      assert.equal(count, undefined, via);
      const before = states;
      settings.id = 'b';
      await flush();
      assert.equal(count, via === 'prepared' ? 1 : 0, via);
      assert.ok(states > before, `${via}: a reader of fresh is told`);
      const told = states;
      settings.tick = 1;
      await flush();
      assert.equal(states, told, `${via}: a rerun that reads the same inputs tells no reader of fresh`);
      own.dispose();
      reader.dispose();
      await tick();
    }
  });

  it('a local doc is per origin, live at once, never subscribed, and takes its data through apply', async () => {
    const s = store();
    const a = s.local('pane', 'overview', { tab: 'files' });
    const b = s.local('pane', 'overview', { tab: 'plan' });
    assert.notEqual(a, b);
    assert.equal(a.tab, 'files');
    assert.equal(a.state, 'normal');
    assert.equal(a.subscribed, false);
    s.apply(a, { patch: { tab: 'steps' } });
    assert.equal(a.tab, 'steps');
    assert.equal(b.tab, 'plan');
    await assert.rejects(a.action('set', {}), /local doc has no source/);
  });

  it('a doc stores plain data alone, and refuses a class instance at any depth', () => {
    class Rows extends Array {}
    const s = store();
    assert.throws(() => s.local('pane', 'p', { rows: new Rows() }), /only plain objects/);
    assert.throws(() => s.local('pane', 'p', { at: [new Date()] }), /only plain objects/);
    const pane = s.local('pane', 'p', { tab: 'x' });
    assert.throws(() => s.apply(pane, { data: { seen: new Set() } }), /only plain objects/);
    assert.throws(() => s.apply(pane, { patch: { rows: [new Map()] } }), /only plain objects/);
    for (const value of [() => {}, world.observable({})]) {
      assert.throws(() => s.local('pane', 'q', { at: [{ value }] }), /only plain objects/);
      assert.throws(() => s.apply(pane, { data: { at: [value] } }), /only plain objects/);
    }
    assert.deepEqual(pane.data, { tab: 'x' });
    const hidden = Object.defineProperty({}, 'rows', { value: [] });
    for (const data of [hidden, { [Symbol('rows')]: [] }, { get rows() { return []; } }]) {
      assert.throws(() => s.apply(pane, { data }), /only enumerable, string-keyed values/);
    }
  });

  it('refuses a kind name that holds a #, which would let two docs share an id', () => {
    class Hashed extends Doc { static kind = 'a#b'; }
    assert.throws(() => new Store().register(Hashed), { name: 'TypeError', message: 'Hashed.kind holds a #' });
  });

  it('a source doc sends actions to the store, which refuses one it cannot gate yet', async () => {
    const s = store();
    await assert.rejects(s.doc('session', 'k').action('set', {}), /not read yet/);
  });
});

describe('state: the first row of § 4 that holds wins', () => {
  // Each step adds the fact of a higher row to a doc in the row below and
  // expects the higher state: that is every row and its precedence.
  it('walks the table from normal to missing', () => {
    const s = store({ agent: 'me' });
    s.net.link = 'up';
    const doc = s.doc('session', 'k');
    s.set_facts(doc, { subscribed: true, live: true });
    s.apply(doc, { data: { title: 'A' }, version: v(1) });
    const seen = [doc.state];
    s.apply(doc, { data: { title: 'B' }, version: v(2), by: 'other' }); seen.push(doc.state);
    s.set_facts(doc, { deriving: true }); seen.push(doc.state);
    s.set_facts(doc, { flux: { title: { by: 'other', value: 'C' } } }); seen.push(doc.state);
    s.set_facts(doc, { lock: { why: 'closing' } }); seen.push(doc.state);
    s.set_facts(doc, { jobs: { a1: { kind: 'delete', label: 'close' } } }); seen.push(doc.state);
    s.apply(doc, { gone: true }); seen.push(doc.state);
    s.set_facts(doc, { error: gad_error('not_found', 'no such session') }); seen.push(doc.state);
    assert.deepEqual(seen, ['normal', 'changed', 'updating', 'flux', 'locked', 'deleting', 'deleted', 'missing']);
  });

  it('without data: initiating, then loading once subscribed with the link up, unavailable on error or link down', () => {
    const s = store();
    const doc = s.doc('session', 'k');
    assert.equal(doc.state, 'initiating');
    s.set_facts(doc, { subscribed: true });
    assert.equal(doc.state, 'initiating', 'the link is not up');
    s.net.link = 'up';
    assert.equal(doc.state, 'loading');
    s.set_facts(doc, { not_live: { why: 'source down' } });
    assert.equal(doc.state, 'unavailable');
    s.set_facts(doc, { not_live: null });
    s.net.link = 'down';
    assert.equal(doc.state, 'unavailable');
    s.net.link = 'up';
    s.set_facts(doc, { error: gad_error('transient', 'timeout') });
    assert.equal(doc.state, 'unavailable');
    s.set_facts(doc, { jobs: { a: { kind: 'update' } } });
    assert.equal(doc.state, 'unavailable', 'an update job ranks below unavailable');
  });

  it('updating holds for an update job, cached data and a source deriving', () => {
    for (const facts of [{ jobs: { a: { kind: 'update' } } }, { deriving: true }]) {
      const s = store();
      const doc = live(s, s.doc('session', 'k'));
      s.apply(doc, { data: { title: 'A' } });
      s.set_facts(doc, facts);
      assert.equal(doc.state, 'updating', JSON.stringify(facts));
    }
    const s = store();
    const doc = s.doc('session', 'k');
    s.apply(doc, { data: { title: 'A' }, cached: true });
    assert.equal(doc.cached, true);
    assert.equal(doc.state, 'updating');
  });

  it('locks on its own lock, its kind and a denied error, not on an action error', () => {
    const s = store();
    const doc = live(s, s.doc('paid', 'b'));
    s.apply(doc, { data: { paid: true } });
    assert.equal(doc.state, 'locked');
    assert.equal(doc.lock_reason, 'already paid');
    const other = live(s, s.doc('session', 'x'));
    s.apply(other, { data: {} });
    s.set_facts(other, { error: gad_error('denied', 'not yours') });
    assert.equal(other.lock_reason, 'not yours');
    s.set_facts(other, { error: gad_error('denied', 'refused', 'action') });
    assert.equal(other.lock_reason, '');
  });

  it('keeps stale a separate flag: held data not live or in error, never an action error', () => {
    const s = store();
    const doc = s.doc('session', 'k');
    assert.equal(doc.stale, false, 'nothing held');
    s.apply(doc, { data: { title: 'A' } });
    assert.equal(doc.stale, true, 'held, not live');
    assert.equal(doc.state, 'normal', 'stale is not a state');
    live(s, doc);
    assert.equal(doc.stale, false);
    s.set_facts(doc, { error: gad_error('internal', 'bug') });
    assert.equal(doc.stale, true);
    s.set_facts(doc, { error: gad_error('transient', 'retry', 'action') });
    assert.equal(doc.stale, false);
    s.set_facts(doc, { live: false });
    assert.equal(doc.stale_reason, 'not live');
  });

  it('held data its source cannot keep live is stale with the source\'s why, and no state of its own', () => {
    const s = store();
    const doc = live(s, s.doc('session', 'k'));
    s.apply(doc, { data: { title: 'A' } });
    assert.deepEqual([doc.stale, doc.stale_reason, doc.shown_stale], [false, '', false]);
    s.set_facts(doc, { not_live: { why: 'watch refused' } });
    assert.deepEqual([doc.live, doc.stale, doc.stale_reason, doc.shown_stale], [true, true, 'watch refused', true]);
    assert.deepEqual([doc.state, doc.shown_state], ['normal', 'normal'], 'stale is not a state');
    s.set_facts(doc, { not_live: null });
    assert.deepEqual([doc.stale, doc.stale_reason, doc.shown_stale], [false, '', false]);
    s.set_facts(doc, { live: false });
    assert.equal(doc.stale_reason, 'not live');
    s.set_facts(doc, { live: true, error: gad_error('internal', 'bug') });
    assert.equal(doc.stale_reason, 'bug');
    s.set_facts(doc, { live: false, error: gad_error('internal', '') });
    assert.equal(doc.stale_reason, 'internal');
  });

  it('cached data its source cannot keep live is stale and not updating', () => {
    const s = store();
    const doc = s.doc('session', 'k');
    s.apply(doc, { data: { title: 'A' }, cached: true });
    s.set_facts(doc, { not_live: { why: 'its source is away' } });
    assert.deepEqual([doc.state, doc.stale_reason, doc.data], ['normal', 'its source is away', { title: 'A' }]);
    s.set_facts(doc, { not_live: null });
    assert.equal(doc.state, 'updating');
  });

  it('held data whose owner the hub cannot reach is stale with the hub\'s why, ahead of the source\'s own word', () => {
    const s = store();
    const doc = live(s, s.doc('session', 'k'));
    s.apply(doc, { data: { title: 'A' } });
    s.set_facts(doc, { unreachable: { why: 'source unreachable' } });
    assert.deepEqual([doc.live, doc.stale, doc.stale_reason, doc.shown_stale], [true, true, 'source unreachable', true]);
    assert.deepEqual([doc.state, doc.data], ['normal', { title: 'A' }], 'the data stays, and stale is not a state');
    s.set_facts(doc, { not_live: { why: 'watch refused' }, error: gad_error('internal', 'bug') });
    assert.equal(doc.stale_reason, 'source unreachable');
    s.set_facts(doc, { unreachable: null });
    assert.equal(doc.stale_reason, 'watch refused');
    s.set_facts(doc, { not_live: null });
    assert.equal(doc.stale_reason, 'bug');
    s.set_facts(doc, { error: null });
    assert.deepEqual([doc.stale, doc.stale_reason], [false, '']);
  });

  it('shows no stale inside the delay of an announced handover, and shows it after', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = store();
    const doc = live(s, s.doc('session', 'k'));
    s.apply(doc, { data: { title: 'A' } });
    const reader = repeat(() => doc.data);
    s.set_facts(doc, { cached: true, live: false, handover: true });
    assert.deepEqual([doc.stale, doc.shown_stale], [true, false]);
    t.mock.timers.tick(UPDATING_AFTER_MS);
    assert.deepEqual([doc.stale, doc.shown_stale], [true, true]);
    reader.dispose();
  });

  it('lists the states in precedence order', () => {
    assert.deepEqual(STATES, ['missing', 'deleted', 'deleting', 'unavailable', 'initiating', 'loading', 'locked', 'flux', 'updating', 'changed', 'normal']);
  });
});

describe('the one delay: display apart from the facts', () => {
  it('shows a load only after UPDATING_AFTER_MS, while the facts change at once', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = store();
    s.net.link = 'up';
    const doc = s.doc('session', 'k');
    const reader = repeat(() => doc.data); // observed, so the release check keeps it subscribed
    s.set_facts(doc, { subscribed: true });
    assert.equal(doc.state, 'loading');
    assert.equal(doc.shown_state, 'initiating');
    t.mock.timers.tick(UPDATING_AFTER_MS - 1);
    assert.equal(doc.shown_state, 'initiating');
    t.mock.timers.tick(1);
    assert.equal(doc.shown_state, 'loading');
    s.apply(doc, { data: { title: 'A' } });
    s.set_facts(doc, { live: true });
    assert.equal(doc.waited, false, 'the load ended');
    assert.equal(doc.shown_state, 'normal');
    world.retractRepeater(reader);
    t.mock.timers.runAll(); // the release check, which a reset would drop: settled() counts it
  });

  it('shows jobs, cached data and deriving at once', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = store();
    const doc = live(s, s.doc('session', 'k'));
    s.apply(doc, { data: { title: 'A' }, cached: true });
    assert.equal(doc.shown_state, 'updating');
    s.apply(doc, { data: { title: 'A' } });
    s.set_facts(doc, { deriving: true });
    assert.equal(doc.shown_state, 'updating');
    s.set_facts(doc, { deriving: false, jobs: { a: { kind: 'update' } } });
    assert.equal(doc.shown_state, 'updating');
    s.set_facts(doc, { jobs: { a: { kind: 'delete' } } });
    assert.equal(doc.shown_state, 'deleting');
    t.mock.timers.runAll();
  });

  // What the link writes when a hub that said `offline` closes the last connection feeding a doc.
  const handed_over = { cached: true, live: false, handover: true };

  it('holds the busy mark of an announced handover for the delay, while the facts and the gate change at once', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = store();
    const doc = live(s, s.doc('session', 'k'));
    s.apply(doc, { data: { title: 'A' } });
    const reader = repeat(() => doc.data); // observed: a doc nobody reads is released, which ends a handover
    assert.equal(can_act(doc), '');
    s.set_facts(doc, handed_over);
    assert.deepEqual([doc.cached, doc.live, doc.stale], [true, false, true], 'the facts at once');
    assert.notEqual(can_act(doc), '', 'no action on unconfirmed data');
    assert.deepEqual([doc.state, doc.shown_state], ['updating', 'normal']);
    t.mock.timers.tick(UPDATING_AFTER_MS / 2);
    s.set_facts(doc, handed_over); // a failed attempt later writes nothing new, and restarts nothing
    s.set_facts(doc, { subscribed: false });
    t.mock.timers.tick(UPDATING_AFTER_MS / 2 - 1);
    assert.equal(doc.shown_state, 'normal');
    t.mock.timers.tick(1);
    assert.equal(doc.shown_state, 'updating', 'an outage longer than the delay shows');
    assert.notEqual(can_act(doc), '');
    s.set_facts(doc, { cached: false, live: true, subscribed: true });
    assert.deepEqual([doc.shown_state, doc.handover, doc.waited, can_act(doc)], ['normal', false, false, '']);
    world.retractRepeater(reader);
    t.mock.timers.runAll();
  });

  it('shows nothing of a handover confirmed before the delay ends', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = store();
    const doc = live(s, s.doc('session', 'k'));
    s.apply(doc, { data: { title: 'A' } });
    const shown = [];
    const reader = repeat(() => shown.push(doc.shown_state));
    s.set_facts(doc, handed_over);
    t.mock.timers.tick(UPDATING_AFTER_MS / 2);
    s.set_facts(doc, { cached: false, live: true });
    t.mock.timers.tick(UPDATING_AFTER_MS);
    assert.deepEqual([...new Set(shown)], ['normal']);
    world.retractRepeater(reader);
    t.mock.timers.runAll();
  });

  it('delays only the handover: a restored cache, an unannounced loss, a job, deriving and a lock show as before', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = store();
    const restored = s.doc('session', 'restored');
    s.apply(restored, { data: { title: 'A' }, cached: true });
    assert.deepEqual([restored.handover, restored.shown_state], [false, 'updating'], 'a cache read at startup is visibly unconfirmed');
    const lost = live(s, s.doc('session', 'lost'));
    s.apply(lost, { data: { title: 'A' } });
    s.set_facts(lost, { cached: true, live: false, handover: false });
    assert.equal(lost.shown_state, 'updating', 'a connection lost with no offline');
    const doc = live(s, s.doc('session', 'k'));
    s.apply(doc, { data: { title: 'A' } });
    s.set_facts(doc, handed_over);
    assert.equal(doc.shown_state, 'normal');
    s.set_facts(doc, { deriving: true });
    assert.equal(doc.shown_state, 'updating', 'deriving at once');
    s.set_facts(doc, { deriving: false, jobs: { a: { kind: 'update' } } });
    assert.equal(doc.shown_state, 'updating', 'a job at once');
    s.set_facts(doc, { jobs: { a: { kind: 'delete' } } });
    assert.equal(doc.shown_state, 'deleting');
    s.set_facts(doc, { jobs: {}, lock: { why: 'moving' } });
    assert.equal(doc.shown_state, 'locked', 'the precedence above updating holds');
    s.set_facts(doc, { lock: null });
    assert.equal(doc.shown_state, 'normal');
    s.apply(doc, { data: { title: 'B' }, cached: true });
    assert.equal(doc.shown_state, 'normal', 'still the same handover');
    s.apply(doc, { data: { title: 'C' } });
    s.apply(doc, { data: { title: 'C' }, cached: true });
    assert.deepEqual([doc.handover, doc.shown_state], [false, 'updating'], 'confirmed once, a later cached is its own');
    t.mock.timers.runAll();
  });

  it('a load that ends before the delay never shows, and a reader is told only when the shown state changes', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = store();
    s.net.link = 'up';
    const doc = s.doc('session', 'k');
    const shown = [];
    const reader = repeat(() => { doc.data; shown.push(doc.shown_state); });
    s.set_facts(doc, { subscribed: true });
    t.mock.timers.tick(UPDATING_AFTER_MS / 2);
    s.apply(doc, { data: { title: 'A' } });
    s.set_facts(doc, { live: true });
    t.mock.timers.tick(UPDATING_AFTER_MS);
    assert.deepEqual([...new Set(shown)], ['initiating', 'normal']);
    world.retractRepeater(reader);
    t.mock.timers.runAll();
  });

  it('refuses a field set_facts does not own', () => {
    const s = store();
    assert.throws(() => s.set_facts(s.doc('session', 'k'), { doc_db: {} }), /not a fact/);
  });
});

describe('errors', () => {
  it('has four classes and only transient is retryable', () => {
    assert.deepEqual(ERROR_CLASSES, ['not_found', 'denied', 'transient', 'internal']);
    assert.deepEqual(ERROR_CLASSES.map((c) => retryable(gad_error(c, 'x'))), [false, false, true, false]);
    assert.equal(retryable(null), false);
    assert.throws(() => gad_error('weird', 'x'), /unknown error class/);
    assert.ok(Object.isFrozen(gad_error('internal', 'x')));
  });

  it('a new version clears a source error but keeps an action error', () => {
    const s = store();
    const doc = s.doc('session', 'k');
    s.set_facts(doc, { error: gad_error('transient', 'timeout') });
    s.apply(doc, { data: {} });
    assert.equal(doc.error, null);
    s.set_facts(doc, { error: gad_error('denied', 'stale write', 'action') });
    s.apply(doc, { data: { n: 1 } });
    assert.equal(doc.error.from, 'action');
  });
});

describe('explain and stats', () => {
  it('explain names the value, its inputs and, for a failure, its provenance', () => {
    const s = store();
    const doc = s.doc('session', 'k');
    s.apply(doc, { data: { tree: 't1' } });
    s.apply(s.doc('tree', 't1'), { data: { name: 'main' } });
    const out = doc.explain('tree_name');
    assert.equal(out.name, 'session#k.tree_name');
    assert.equal(out.value, 'main');
    assert.deepEqual(out.inputs, ['session#k.doc_db', 'tree#t1.doc_db']);
    const failed = doc.explain('via_boom');
    assert.equal(failed.error.message, 'boom');
    assert.deepEqual(failed.provenance, ['session#k.boom', 'session#k.via_boom']);
    assert.deepEqual(failed.inputs, [], 'naming the failure on its provenance reads no input');
    assert.throws(() => doc.explain('nothing'), /no computed value nothing/);
  });

  it('stats counts docs by kind and state, observed and stale docs, hits per doc and computed reads', () => {
    const s = store();
    const a = s.doc('session', 'a');
    s.doc('session', 'a');
    s.doc('session', 'b');
    s.local('pane', 'p', { tab: 'x' });
    s.apply(a, { data: { title: 'A' } });
    const reader = world.invalidateOnChange(() => a.label, () => {});
    a.label;
    const out = s.stats();
    assert.equal(out.docs, 2);
    assert.equal(out.locals, 1);
    assert.equal(out.observed, 1);
    assert.equal(out.idle, 0);
    assert.equal(out.max_idle, Infinity);
    assert.deepEqual(out.kinds.session, { docs: 2, observed: 1, idle: 0, stale: 1, states: { normal: 1, initiating: 1 } });
    assert.deepEqual(out.hits, { 'session#a': 2, 'session#b': 1 });
    assert.ok(out.computed['session.label'].reads >= 2);
    assert.equal(out.computed['pane.tab'].errors, 0);
    reader.dispose();
    assert.equal(s.stats().observed, 0);
  });

  it('stats counts the failures of computed and prepared values', () => {
    class Faulty extends Doc {
      static kind = 'faulty';
      static computed = { sum() { throw new Error('sum'); } };
      static prepared = { label() { throw new Error('label'); } };
    }
    const s = new Store().register(Faulty);
    const doc = s.local('faulty', 'a', {});
    const errors = () => {
      const { computed, prepared } = s.stats();
      return [computed['faulty.sum']?.errors ?? 0, prepared['faulty.label']?.errors ?? 0];
    };
    const [sum, label] = errors();
    assert.throws(() => doc.sum, /sum/);
    assert.throws(() => doc.label, /label/);
    assert.deepEqual(errors(), [sum + 1, label + 1]);
  });

  it('stats warns once a store holds more docs than its ceiling, and the console hears it once', (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    assert.equal(store().ceiling, DOC_CEILING);
    const s = store({ ceiling: 3 });
    s.doc('session', 'a');
    s.doc('session', 'b');
    s.doc('tree', 't');
    assert.equal(s.stats().ceiling, 3);
    assert.equal('warning' in s.stats(), false, 'at the ceiling, no warning');
    assert.equal(warn.mock.callCount(), 0);
    s.doc('session', 'c');
    s.doc('tree', 'u');
    assert.equal(s.stats().warning, '5 docs, past the ceiling of 3: session 3, tree 2');
    assert.equal(warn.mock.callCount(), 1, 'one warning per crossing');
    assert.match(warn.mock.calls[0].arguments[0], /4 docs, past the ceiling of 3: session 3, tree 1/);
    // A raised ceiling ends the warning and arms the next crossing.
    s.ceiling = 5;
    assert.equal('warning' in s.stats(), false);
    s.doc('tree', 'v');
    assert.equal(warn.mock.callCount(), 2);
  });
});

// ---------------------------------------------------------------- stage 3
// Prepared values, the subscription lifetime, relations, gather and latch,
// tested with a minimal invalidateOnChange reader that redraws the way a draw
// flush does: its recorder is disposed first and the redraw runs in a
// microtask. Stage 4 runs the lifetime tests again with track readers.

const runs = { status: 0 };
let latch_runs = [];

class Job extends Doc {
  static kind = 'job';
  static relations = {
    tree: { kind: 'branch' },
    steps: { kind: 'step', many: true },
    owner: { kind: 'branch', push: false },
  };

  static prepared = {
    status() { runs.status++; const d = this.data; return d && (d.running ? 'running' : 'idle'); },
    ids() { const d = this.data; return d && d.items.map((item) => item.id); },
    tree_label() { const t = this.tree; return t && t.data.label; },
    broken() { if (this.data?.bad) throw new Error('bad'); return 'fine'; },
    on_broken() { return `${this.broken}!`; },
  };

  row(i) { return this.prepared(`row:${i}`, () => this.data?.rows?.[i] ?? null); }

  get tab() {
    return this.latch('tab', () => {
      latch_runs.push(world.state.inRepeater?.description);
      return this.data?.tab;
    });
  }
}
class Branch extends Doc { static kind = 'branch'; }
class Step extends Doc { static kind = 'step'; }
class Count extends Doc {
  static kind = 'count';
  static computed = { data() { const j = this.store.doc('job', this.key).data; return j && Object.freeze({ n: 1 }); } };
}

function lifetime_store(options = {}) {
  const log = [];
  const source = {
    sub(doc) { log.push(`sub ${doc.id}`); },
    unsub(doc) { log.push(`unsub ${doc.id}`); },
  };
  const s = new Store({ max_idle: 0, ...options, source }).register(Job, Branch, Step, Count, Pane);
  s.net.link = 'up';
  return { s, log };
}

// The source's answer: live, subscribed, and the data.
function answer(s, doc, data, extra = {}) {
  s.set_facts(doc, { subscribed: true, live: true });
  s.apply(doc, { data, ...extra });
  return doc;
}

// A reader that redraws as a draw flush does: recorder disposed, redraw queued.
function minimal_reader(fn) {
  const r = { draws: 0, value: undefined, error: undefined, inv: null, disposed: false };
  const draw = () => {
    if (r.disposed) return;
    r.draws++;
    r.inv = world.invalidateOnChange(() => {
      try { r.value = fn(); r.error = undefined; } catch (e) { r.error = e; }
    }, () => { r.inv.dispose(); queueMicrotask(draw); });
  };
  draw();
  r.dispose = () => { r.disposed = true; r.inv.dispose(); };
  return r;
}

// The same reader drawn by track, stage 4's real reader: its shared flush, its recorder.
function track_reader(fn) {
  const r = { draws: 0, value: undefined, error: undefined };
  const handle = track({}, () => {
    r.draws++;
    try { r.value = fn(); r.error = undefined; } catch (e) { r.error = e; }
  });
  r.dispose = () => handle.disconnect();
  return r;
}

const flush = () => new Promise((resolve) => queueMicrotask(resolve));
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
// Past the draw flush and the checks a teardown queues in turn (prepared value, then its doc).
const three_ticks = async () => { await tick(); await tick(); await tick(); };

it('keeps a prepared reader subscribed across an unrecorded document write', (t) => {
  const s = new Store().register(Job);
  const job = s.local(Job, 'prepared-write', { items: [{ id: 'initial' }] });
  const seen = [];
  const reader = detached(() => { seen.push(job.ids[0]); });
  t.after(() => reader.dispose());
  const replace = (id) => s.apply(job, { data: { items: [{ id }] } });

  replace('first');
  const { error, reads } = reads_of(() =>
    world.transaction(() => world.withoutRecording(() => replace('paused'))));
  assert.ifError(error);
  assert.deepEqual(reads, []);
  replace('after');

  assert.deepEqual(seen, ['initial', 'first', 'paused', 'after']);
});

it('keeps a prepared value following its inputs when an unrecorded read reruns it', (t) => {
  const s = new Store().register(Job);
  const job = s.local(Job, 'unrecorded-rerun', { items: [{ id: 'initial' }] });
  const woken = [], held = [];
  // Reads the data before the value's repeater does, so a write wakes this reader first.
  const first = detached(() => { void job.data; woken.push(world.withoutRecording(() => job.ids[0])); });
  const second = detached(() => { held.push(job.ids[0]); });
  t.after(() => { first.dispose(); second.dispose(); });

  for (const id of ['one', 'two']) s.apply(job, { data: { items: [{ id }] } });

  assert.deepEqual(woken, ['initial', 'one', 'two']);
  assert.deepEqual(held, ['initial', 'one', 'two']);
});

// The lifetime tests run with both readers: the minimal one of stage 3 and
// track's, whose settled() waits for the flush and the release checks.
for (const [via, reader, settle] of [
  ['an invalidateOnChange reader', minimal_reader, three_ticks],
  ['a track reader', track_reader, settled],
]) {
  describe(`with ${via}`, () => {
    describe('prepared values', () => {
      it('start only when read, as a detached repeater named kind#key.name', async () => {
        const { s } = lifetime_store();
        const job = s.doc('job', 'p1');
        answer(s, job, { running: true });
        const starts = () => s.stats().prepared['job.status']?.starts ?? 0;
        const before = starts();
        const torn_down = () => s.stats().prepared['job.status']?.teardowns ?? 0;
        const teardowns = torn_down();
        latch_runs = [];
        assert.equal(starts(), before, 'nothing until read');
        const r = reader(() => job.status);
        assert.equal(r.value, 'running');
        assert.equal(starts(), before + 1);
        await settle();
        assert.equal(torn_down(), teardowns, 'no teardown while the reader holds the value');
        assert.equal(r.value, 'running');
        r.dispose();
        await settle();
      });

      it('cut off an equal deep-frozen result: 10 replaces, 0 redraws', async () => {
        const { s } = lifetime_store();
        const job = answer(s, s.doc('job', 'p2'), { running: true, note: 0, items: [{ id: 'a' }, { id: 'b' }] });
        const r1 = reader(() => job.status);
        const r2 = reader(() => job.ids);
        const before = runs.status;
        for (let i = 1; i <= 10; i++) { s.apply(job, { data: { running: true, note: i, items: [{ id: 'a' }, { id: 'b' }] } }); await flush(); }
        assert.equal(runs.status - before, 10, 'the value reran on each replace');
        assert.equal(r1.draws, 1, 'an equal string notifies no reader');
        assert.equal(r2.draws, 1, 'an equal array, deep-frozen, notifies no reader');
        assert.ok(Object.isFrozen(job.ids));
        s.apply(job, { data: { running: false, items: [] } });
        await flush();
        assert.equal(r1.value, 'idle');
        assert.equal(r1.draws, 2);
        r1.dispose(); r2.dispose();
        await settle();
      });

      it('leave a reader idle at an equal update though its first read subscribed the doc', async () => {
        // A source that reads, while it subscribes, what the link's resume reads (`#dispatch`).
        const source = { sub(doc) { if (doc.data !== undefined && !doc.gone) doc.version; }, unsub() {} };
        const s = new Store({ source }).register(Job);
        s.net.link = 'up';
        // The doc holds data, and no reader has subscribed it yet.
        answer(s, s.peek('job', 'p6'), { running: true });
        const r = reader(() => s.doc('job', 'p6').status);
        assert.equal(r.value, 'running');
        for (let i = 1; i <= 2; i++) {
          s.apply(s.doc('job', 'p6'), { patch: { note: i }, version: { ver_base: 'b', ver_g: i } });
          await flush();
          assert.equal(r.draws, 1, `equal update ${i} reruns no reader, the first one included`);
        }
        s.apply(s.doc('job', 'p6'), { patch: { running: false } });
        await flush();
        assert.equal(r.value, 'idle', 'a changed value still reaches the reader');
        assert.equal(r.draws, 2);
        r.dispose();
        await settle();
      });

      it('keep a failure to the value, with provenance, and rethrow it unchanged on each read', async () => {
        const { s } = lifetime_store();
        const job = answer(s, s.doc('job', 'p3'), { running: true, bad: true });
        const r = reader(() => [job.status, job.on_broken]);
        assert.equal(r.error.message, 'bad');
        assert.deepEqual(r.error.provenance, ['job#p3.broken', 'job#p3.on_broken'], 'a chain reads as a path');
        assert.equal(job.status, 'running', 'the doc\'s other values keep working');
        for (let i = 0; i < 3; i++) assert.throws(() => job.broken, (e) => e.message === 'bad' && e.provenance.length === 1);
        assert.ok(job.status);
        s.apply(job, { data: { running: true, bad: false } });
        await flush();
        assert.equal(r.error, undefined);
        assert.deepEqual(r.value, ['running', 'fine!']);
        r.dispose();
        await settle();
      });

      it('are torn down after the flush once nothing reads them', async () => {
        const { s } = lifetime_store();
        const job = answer(s, s.doc('job', 'p4'), { running: true });
        const count = () => s.stats().prepared['job.status']?.teardowns ?? 0;
        const teardowns = count();
        const r = reader(() => job.status);
        r.dispose();
        assert.equal(count(), teardowns, 'not at once: the hook also fires between redraws');
        await settle();
        assert.equal(count(), teardowns + 1);
        assert.equal(job.status, 'running', 'a read outside any reader still answers');
        await settle();
        assert.equal(count(), teardowns + 2, 'and is torn down, since nothing observed it');
      });

      it('with an argument are values of their own, each torn down when unread', async () => {
        const { s } = lifetime_store();
        const job = answer(s, s.doc('job', 'p5'), { rows: ['a', 'b'] });
        const count = (name) => s.stats().prepared['job.row']?.[name] ?? 0;
        const [starts, teardowns] = [count('starts'), count('teardowns')];
        const r0 = reader(() => job.row(0));
        const r1 = reader(() => job.row(1));
        s.apply(job, { patch: { rows: ['a', 'B'] } });
        await flush();
        assert.equal(r0.draws, 1, 'row 0 is cut off when row 1 changes');
        assert.equal(r1.value, 'B');
        r1.dispose();
        await settle();
        assert.equal(count('teardowns'), teardowns + 1, 'row 0 is still read');
        r0.dispose();
        await settle();
        assert.deepEqual([count('starts'), count('teardowns')], [starts + 2, teardowns + 2], 'the arguments share one count');
        assert.equal('job.row:0' in s.stats().prepared, false);
      });

      it('count no teardown for a waiting latch that shares their count name', async () => {
        const { s } = lifetime_store();
        const a = answer(s, s.doc('job', 'p7'), { running: true });
        const b = answer(s, s.doc('job', 'p8'), { running: true });
        const count = () => s.stats().prepared['job.label']?.teardowns ?? 0;
        const teardowns = count();
        const value = reader(() => a.prepared('label:x', () => 'x'));
        const waiting = reader(() => b.latch('label:y', () => undefined));
        waiting.dispose();
        await settle();
        assert.equal(count(), teardowns, 'the latch is no prepared value');
        value.dispose();
        await settle();
        assert.equal(count(), teardowns + 1);
      });

      it('refuse a name a kind gives twice or that shadows Doc', () => {
        class Twice extends Doc { static kind = 'twice'; static computed = { a() {} }; static prepared = { a() {} }; }
        class Shadow extends Doc { static kind = 'shadow'; static relations = { state: { kind: 'x' } }; }
        assert.throws(() => new Store().register(Twice), /both computed and prepared/);
        assert.throws(() => new Store().register(Shadow), /shadows Doc's own state/);
      });
    });

    describe('the lifetime: watched on first access, released after the flush', () => {
      it('subscribes on first access, once, and releases a doc nothing observes', async () => {
        const { s, log } = lifetime_store();
        s.doc('job', 'l1');
        s.doc('job', 'l1');
        assert.deepEqual(log, ['sub job#l1']);
        await settle();
        assert.deepEqual(log, ['sub job#l1', 'unsub job#l1'], 'a read outside any reader is released');
      });

      it('has no teardown or restart while a sole reader redraws, and releases after real disposal', async () => {
        const { s, log } = lifetime_store();
        const other = world.observable({ n: 0 });
        const job = answer(s, s.doc('job', 'l2'), { running: true });
        const starts = s.stats().prepared['job.status']?.starts ?? 0;
        const teardowns = s.stats().prepared['job.status']?.teardowns ?? 0;
        const r = reader(() => { other.n; return s.doc('job', 'l2').status; });
        for (let i = 1; i <= 6; i++) { other.n = i; await flush(); await tick(); }
        assert.equal(r.draws, 7, 'the sole reader redrew six times');
        assert.deepEqual(log, ['sub job#l2'], 'no release and no resubscribe');
        assert.equal(s.stats().prepared['job.status'].starts, starts + 1, 'one start');
        assert.equal(s.stats().prepared['job.status'].teardowns, teardowns, 'no teardown');
        r.dispose();
        await settle();
        assert.deepEqual(log, ['sub job#l2', 'unsub job#l2']);
        assert.equal(s.stats().prepared['job.status'].teardowns, teardowns + 1);
        assert.deepEqual(job.data, { running: true }, 'released data is kept');
        assert.equal(job.cached, true);
        assert.equal(job.live, false);
        assert.equal(job.subscribed, false);
        assert.equal(job.state, 'updating', 'a returning reader paints at once and shows updating');
      });

      it('subscribes a released doc again when a reader returns', async () => {
        const { s, log } = lifetime_store();
        const job = answer(s, s.doc('job', 'l3'), { running: true });
        await settle();
        assert.deepEqual(log, ['sub job#l3', 'unsub job#l3']);
        const r = reader(() => s.doc('job', 'l3').data);
        assert.deepEqual(log, ['sub job#l3', 'unsub job#l3', 'sub job#l3']);
        assert.equal(job.cached, true, 'until the source confirms it');
        await settle();
        assert.equal(log.length, 3, 'observed, so kept');
        r.dispose();
        await settle();
        assert.deepEqual(log.at(-1), 'unsub job#l3');
      });

      it('never subscribes a local or a derived doc', async () => {
        const { s, log } = lifetime_store();
        const pane = s.local('pane', 'p', { tab: 'x' });
        const r = reader(() => [pane.tab, s.doc('count', 'c1').data]);
        assert.deepEqual(log, ['sub job#c1'], 'the derived doc subscribes what it reads, never itself');
        r.dispose();
        await settle();
        assert.deepEqual(log, ['sub job#c1', 'unsub job#c1']);
        assert.equal(pane.live, true);
        assert.equal(pane.cached, false);
      });
    });

    describe('a prepared value following a relation', () => {
      it('subscribes the new referent and releases the old one', async () => {
        const { s, log } = lifetime_store();
        const job = answer(s, s.doc('job', 'f1'), { tree: 'a' });
        const r = reader(() => job.tree_label);
        assert.equal(r.value, undefined, 'the referent has not arrived');
        assert.deepEqual(log, ['sub job#f1', 'sub branch#a']);
        answer(s, s.doc('branch', 'a'), { label: 'A' });
        await flush();
        assert.equal(r.value, 'A');
        s.apply(job, { patch: { tree: 'b' } });
        answer(s, s.doc('branch', 'b'), { label: 'B' });
        await flush();
        assert.equal(r.value, 'B');
        await settle();
        assert.deepEqual(log, ['sub job#f1', 'sub branch#a', 'sub branch#b', 'unsub branch#a']);
        r.dispose();
        await settle();
        assert.deepEqual(log.slice(4).sort(), ['unsub branch#b', 'unsub job#f1']);
      });
    });

    describe('relations and gather', () => {
      it('read every referent before answering undefined for a missing one', async () => {
        const { s, log } = lifetime_store();
        const job = answer(s, s.doc('job', 'g1'), { steps: ['s1', 's2', 's3'] });
        answer(s, s.doc('step', 's2'), { n: 2 });
        log.length = 0;
        const r = reader(() => job.steps);
        assert.equal(r.value, undefined);
        assert.deepEqual(log, ['sub step#s1', 'sub step#s3'], 'every missing referent asked for in one pass');
        answer(s, s.doc('step', 's1'), { n: 1 });
        answer(s, s.doc('step', 's3'), { n: 3 });
        await flush();
        assert.deepEqual(r.value.map((d) => d.data.n), [1, 2, 3]);
        assert.ok(Object.isFrozen(r.value));
        r.dispose();
        await settle();
      });

      it('give the referent doc, undefined while data is missing and null for no key', async () => {
        const { s } = lifetime_store();
        const job = s.doc('job', 'g2');
        assert.equal(job.tree, undefined, 'no data yet');
        assert.equal(job.steps, undefined, 'no data yet');
        answer(s, job, null);
        assert.equal(job.steps, null, 'loaded data holds no list');
        answer(s, job, { tree: null, steps: [] });
        assert.equal(job.tree, null);
        assert.deepEqual(job.steps, []);
        s.apply(job, { patch: { tree: 't' } });
        assert.equal(job.tree, undefined, 'the referent has no data');
        answer(s, s.doc('branch', 't'), { label: 'T' });
        assert.equal(job.tree, s.doc('branch', 't'));
        assert.equal(s.gather('branch', ['t']).length, 1);
        assert.equal(s.gather('branch', ['t', 'none']), undefined);
        await settle();
      });

      it('describe kind, many and push, which defaults to true', () => {
        assert.deepEqual(relations_of(Job), {
          tree: { kind: 'branch', many: false, push: true, ancestor: false },
          steps: { kind: 'step', many: true, push: true, ancestor: false },
          owner: { kind: 'branch', many: false, push: false, ancestor: false },
        });
        assert.ok(Object.isFrozen(relations_of(Job).tree));
      });
    });

    describe('latch', () => {
      it('takes no value from cached or not-live data, then the first live one, and holds it', async () => {
        const { s } = lifetime_store();
        const job = s.doc('job', 'h1');
        answer(s, job, { tab: 'from-cache' }, { cached: true });
        latch_runs = [];
        const r = reader(() => job.tab);
        assert.equal(r.value, undefined);
        s.set_facts(job, { live: false });
        s.apply(job, { data: { tab: 'not-live' } });
        await flush();
        assert.equal(r.value, undefined);
        s.set_facts(job, { live: true });
        await flush();
        assert.equal(r.value, 'not-live', 'the first data that is live and uncached');
        assert.ok(fresh(job));
        s.apply(job, { data: { tab: 'later' } });
        await flush();
        assert.equal(r.value, 'not-live', 'held through later changes');
        assert.equal(r.draws, 2);
        assert.deepEqual([...new Set(latch_runs)], ['job#h1.tab'], 'fn runs in the latch\'s own repeater, not the reader');
        r.dispose();
        await settle();
        assert.equal(job.tab, 'not-live', 'kept after its readers leave');
      });

      it('is replaced only by latch_set, the reader\'s choice', async () => {
        const { s } = lifetime_store();
        const job = answer(s, s.doc('job', 'h2'), { tab: 'a' });
        const r = reader(() => job.tab);
        assert.equal(r.value, 'a');
        job.latch_set('tab', 'chosen');
        await flush();
        assert.equal(r.value, 'chosen');
        s.apply(job, { data: { tab: 'b' } });
        await flush();
        assert.equal(r.value, 'chosen');
        r.dispose();
        await settle();
      });

      it('holds what latch_set gave before the latch first ran', async () => {
        const { s } = lifetime_store();
        const job = answer(s, s.doc('job', 'h5'), { tab: 'a' });
        job.latch_set('tab', 'chosen');
        const r = reader(() => job.tab);
        await flush();
        assert.equal(r.value, 'chosen');
        r.dispose();
        await settle();
      });

      it('keeps the reader\'s choice made before any live value arrived', async () => {
        const { s } = lifetime_store();
        const waiting = answer(s, s.doc('job', 'h6'), { tab: 'from-cache' }, { cached: true });
        const unread = answer(s, s.doc('job', 'h7'), { tab: 'from-cache' }, { cached: true });
        const r = reader(() => waiting.tab);
        assert.equal(r.value, undefined);
        waiting.latch_set('tab', 'chosen');
        unread.latch_set('tab', 'chosen');
        for (const job of [waiting, unread]) s.apply(job, { data: { tab: 'live' } });
        await flush();
        assert.equal(r.value, 'chosen');
        assert.equal(unread.tab, 'chosen');
        r.dispose();
        await settle();
      });

      it('stores a value it cannot freeze as a failure', async () => {
        const { s } = lifetime_store();
        const job = s.doc('job', 'h4');
        answer(s, job, { tab: 'a' }, { cached: true });
        const loop = () => { const value = {}; value.self = value; return value; };
        const read = () => job.latch('loop', loop);
        const r = reader(() => { try { return read(); } catch (error) { return error; } });
        assert.equal(r.value, undefined);
        // The value arrives on a later run of the latch, not on the read that started it.
        s.apply(job, { data: { tab: 'b' } });
        await flush();
        assert.ok(r.value instanceof TypeError);
        assert.throws(read, TypeError, 'and the next read fails the same way');
        r.dispose();
        await settle();
      });

      it('has nothing to set on a doc no store made', () => {
        const job = world.observable(new Job('h5'));
        assert.doesNotThrow(() => job.latch_set('tab', 'chosen'));
        assert.equal(job.latch('tab', () => 'a'), undefined);
      });

      it('writes nothing in the reader\'s read path', async () => {
        const { s } = lifetime_store();
        const job = answer(s, s.doc('job', 'h3'), { tab: 'a' });
        let fired = 0;
        const inv = world.invalidateOnChange(() => job.tab, () => { fired++; });
        assert.equal(job.tab, 'a');
        assert.equal(fired, 0, 'the reader is not invalidated by its own first read');
        inv.dispose();
        await settle();
      });
    });
  });
}

describe('subscription cache', () => {
  const cache_store = (options = {}) => {
    const log = [];
    const source = {
      sub(doc) { log.push(`sub ${doc.id}`); },
      unsub(doc) { log.push(`unsub ${doc.id}`); },
    };
    const s = new Store({ ...options, source }).register(Job, Branch);
    s.net.link = 'up';
    return { s, log };
  };

  it('keeps unobserved docs live and warm, and reclaims without re-subscribing', async () => {
    const { s, log } = cache_store();
    assert.deepEqual([s.max_idle, s.idle_ms], [Infinity, IDLE_MS]);
    const job = answer(s, s.doc('job', 'c1'), { v: 1 });
    const inv = world.invalidateOnChange(() => job.data.v, () => {});
    await settled();
    assert.deepEqual([log, s.stats().idle, s.stats().kinds.job.idle], [['sub job#c1'], 0, 0]);

    inv.dispose();
    await settled();
    assert.deepEqual(log, ['sub job#c1'], 'no unsub when parked in default cache');
    assert.deepEqual([job.subscribed, job.live, job.cached], [true, true, false]);
    assert.deepEqual([s.stats().idle, s.stats().kinds.job.idle], [1, 1]);

    // Incoming updates apply quietly to the cached live doc.
    s.apply(job, { data: { v: 2 } });
    assert.equal(job.data.v, 2);

    // Re-reading reclaims the idle doc without a second sub.
    let seen;
    const inv2 = world.invalidateOnChange(() => { seen = s.doc('job', 'c1').data.v; }, () => {});
    await settled();
    assert.deepEqual([seen, log, s.stats().idle], [2, ['sub job#c1'], 0]);
    inv2.dispose();
    await settled();
  });

  it('evicts oldest idle docs first (LRU) and refreshes recency on re-read', async () => {
    const { s, log } = cache_store({ max_idle: 2 });
    const a = answer(s, s.doc('job', 'a'), { v: 1 });
    await settled();
    const b = answer(s, s.doc('job', 'b'), { v: 1 });
    await settled();
    assert.deepEqual(log, ['sub job#a', 'sub job#b']);
    assert.equal(s.stats().idle, 2);

    // Re-read a so b becomes oldest.
    s.doc('job', 'a');
    await settled();
    assert.deepEqual(log, ['sub job#a', 'sub job#b'], 're-read reclaims and re-parks without unsub/sub');

    const c = answer(s, s.doc('job', 'c'), { v: 1 });
    await settled();
    assert.deepEqual(log, ['sub job#a', 'sub job#b', 'sub job#c', 'unsub job#b'], 'oldest (b) evicted');
    assert.deepEqual([b.subscribed, b.live, b.cached], [false, false, true]);
    assert.deepEqual([a.live, c.live, s.stats().idle], [true, true, 2]);
  });

  it('evicts on idle_ms timeout, cancels the timer on re-read, and does not hold settled()', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const { s, log } = cache_store({ idle_ms: 500 });
    const a = answer(s, s.doc('job', 't1'), { v: 1 });
    const b = answer(s, s.doc('job', 't2'), { v: 1 });
    // Release check macrotask runs at tick(0).
    t.mock.timers.tick(0);
    assert.deepEqual([log, s.pending_checks, s.stats().idle], [['sub job#t1', 'sub job#t2'], 0, 2]);

    // Re-observing a cancels its idle timer.
    t.mock.timers.tick(300);
    const inv = world.invalidateOnChange(() => s.doc('job', 't1').data.v, () => {});
    t.mock.timers.tick(0);
    t.mock.timers.tick(250);
    assert.deepEqual(log, ['sub job#t1', 'sub job#t2', 'unsub job#t2'], 't2 timed out; observed t1 did not');
    assert.deepEqual([a.live, b.live, b.cached, s.stats().idle], [true, false, true, 0]);
    inv.dispose();
    t.mock.timers.tick(0);
    t.mock.timers.tick(500);
    assert.deepEqual(log.at(-1), 'unsub job#t1');
  });

  it('keeps every doc of a panel left and shown again within the time, and releases each once after it', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const { s, log } = cache_store();
    const keys = Array.from({ length: 1000 }, (_, i) => `p${i}`);
    const show = () => world.invalidateOnChange(() => { for (const key of keys) s.doc('job', key).data; }, () => {});
    const leave = (panel) => { panel.dispose(); t.mock.timers.tick(0); };
    leave(show());
    t.mock.timers.tick(IDLE_MS - 1);
    const again = show();
    t.mock.timers.tick(IDLE_MS);
    assert.equal(log.length, 1000, 'one sub each and nothing more');
    leave(again);
    t.mock.timers.tick(IDLE_MS - 1);
    assert.equal(log.length, 1000, 'the time starts over when the panel is left again');
    t.mock.timers.tick(1);
    assert.deepEqual([log.length, new Set(log.slice(1000)).size, s.stats().idle], [2000, 1000, 0]);
  });

  it('releases docs left at different times each after its own idle_ms', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const { s, log } = cache_store({ idle_ms: 500 });
    s.doc('job', 'a');
    t.mock.timers.tick(0);
    t.mock.timers.tick(300);
    s.doc('job', 'b');
    t.mock.timers.tick(0);
    t.mock.timers.tick(200);
    assert.deepEqual([log.slice(2), s.stats().idle], [['unsub job#a'], 1], 'b has waited 200 ms only');
    t.mock.timers.tick(299);
    assert.equal(s.stats().idle, 1);
    t.mock.timers.tick(1);
    assert.deepEqual([log.slice(2), s.stats().idle], [['unsub job#a', 'unsub job#b'], 0]);
  });

  it('waits out the idle_ms of the next doc when the one its timer was set for is used again', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const { s, log } = cache_store({ idle_ms: 500 });
    s.doc('job', 'a');
    t.mock.timers.tick(0);
    t.mock.timers.tick(300);
    s.doc('job', 'b');
    t.mock.timers.tick(0);
    const inv = world.invalidateOnChange(() => s.doc('job', 'a').data, () => {});
    t.mock.timers.tick(0);
    t.mock.timers.tick(200);
    assert.deepEqual([log.slice(2), s.stats().idle], [[], 1], 'the time of a releases nothing');
    t.mock.timers.tick(300);
    assert.deepEqual([log.slice(2), s.stats().idle], [['unsub job#b'], 0]);
    inv.dispose();
    t.mock.timers.tick(0);
    s.evict_idle();
  });

  // A store whose source fails to unsubscribe `job#bad`.
  const failing_store = (options = {}) => {
    const log = [];
    const source = {
      sub() {},
      unsub(doc) {
        log.push(`unsub ${doc.id}`);
        if (doc.key === 'bad') throw new Error('unsub failed');
      },
    };
    const s = new Store({ ...options, source }).register(Job, Branch);
    s.net.link = 'up';
    return { s, log };
  };

  it('ends the hold of a collection view when unsub throws', async () => {
    const { s } = failing_store();
    const doc = s.peek('job', 'bad');
    const dispose = s.watch_collection(doc);
    answer(s, doc, {});
    assert.throws(dispose, /unsub failed/);
    assert.deepEqual([doc.subscribed, doc.live, doc.cached], [false, false, true]);
    await settled();
  });

  it('releases an evicted doc when unsub throws', async () => {
    const { s } = failing_store();
    const doc = answer(s, s.doc('job', 'bad'), {});
    await settled();
    assert.throws(() => s.evict(doc), /unsub failed/);
    assert.deepEqual([doc.subscribed, doc.live, doc.cached], [false, false, true]);
    assert.equal(s.evict(doc), false);
  });

  it('keeps timing the other unused docs after unsub throws at an idle timeout', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    // The mocked clock runs a timer that threw once more, which would set the next timer by itself.
    const mocked = globalThis.setTimeout;
    const thrown = [];
    globalThis.setTimeout = (run, ms) => mocked(() => {
      try { run(); } catch (error) { thrown.push(error.message); }
    }, ms);
    t.after(() => { globalThis.setTimeout = mocked; });
    const { s, log } = failing_store({ idle_ms: 500 });
    s.doc('job', 'bad');
    t.mock.timers.tick(0);
    t.mock.timers.tick(300);
    s.doc('job', 'good');
    t.mock.timers.tick(0);
    t.mock.timers.tick(200);
    assert.deepEqual([log, thrown], [['unsub job#bad'], ['unsub failed']]);
    t.mock.timers.tick(300);
    assert.deepEqual([log, s.stats().idle], [['unsub job#bad', 'unsub job#good'], 0]);
  });

  it('never releases an unused doc by time with idle_ms: null', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const { s, log } = cache_store({ idle_ms: null });
    const job = answer(s, s.doc('job', 'n1'), { v: 1 });
    t.mock.timers.tick(0);
    t.mock.timers.tick(10 * IDLE_MS);
    assert.deepEqual([log, job.live, s.stats().idle], [['sub job#n1'], true, 1]);
    s.evict_idle();
  });

  it('settled() resolves without waiting for idle_ms', async () => {
    const { s, log } = cache_store({ idle_ms: 60_000 });
    answer(s, s.doc('job', 'long'), { v: 1 });
    await settled();
    assert.deepEqual([log, s.stats().idle], [['sub job#long'], 1]);
    assert.equal(s.evict_idle(), 1);
    assert.deepEqual(log, ['sub job#long', 'unsub job#long']);
  });

  it('forgets on eviction that the source was deriving, so an unchanged resume shows the doc as normal', async () => {
    const { s, log } = cache_store();
    const job = answer(s, s.doc('job', 'd'), { v: 1 }, { version: v(1) });
    s.set_facts(job, { deriving: true });
    await settled();
    assert.equal(s.evict(job), true);
    assert.deepEqual([job.deriving, job.state], [false, 'updating'], 'updating as cached data');

    const inv = world.invalidateOnChange(() => s.doc('job', 'd').data.v, () => {});
    assert.deepEqual(log, ['sub job#d', 'unsub job#d', 'sub job#d']);
    s.set_facts(job, { subscribed: true, live: true, cached: false }); // what the link writes for an `unchanged` answer
    assert.equal(job.state, 'normal');
    inv.dispose();
    await settled();
  });

  it('evicts immediately with max_idle: 0 or idle_ms: 0, supports evict()/evict_idle(), and validates options', async () => {
    const { s: s0, log: l0 } = cache_store({ max_idle: 0 });
    answer(s0, s0.doc('job', 'z0'), { v: 1 });
    await settled();
    assert.deepEqual(l0, ['sub job#z0', 'unsub job#z0']);

    const { s: s_ms0, log: l_ms0 } = cache_store({ idle_ms: 0 });
    answer(s_ms0, s_ms0.doc('job', 'z1'), { v: 1 });
    await settled();
    assert.deepEqual(l_ms0, ['sub job#z1', 'unsub job#z1']);

    const { s, log } = cache_store();
    const kept = answer(s, s.doc('job', 'k'), { v: 1 });
    const idle1 = answer(s, s.doc('job', 'i1'), { v: 1 });
    const idle2 = answer(s, s.doc('job', 'i2'), { v: 1 });
    const inv = world.invalidateOnChange(() => kept.data.v, () => {});
    await settled();
    assert.equal(s.evict(kept), false, 'observed doc is not evicted');
    assert.equal(s.evict(idle1), true);
    assert.equal(s.evict(idle1), false, 'already evicted');
    assert.equal(s.evict_idle(), 1);
    assert.deepEqual([kept.live, idle1.cached, idle2.cached, s.stats().idle], [true, true, true, 0]);
    assert.deepEqual(log.slice(3), ['unsub job#i1', 'unsub job#i2']);
    inv.dispose();
    await settled();

    assert.throws(() => new Store({ max_idle: -1 }), RangeError);
    assert.throws(() => new Store({ max_idle: Number.NaN }), RangeError);
    assert.throws(() => new Store({ idle_ms: -5 }), RangeError);
    assert.throws(() => new Store({ idle_ms: Number.NaN }), RangeError);
  });
});

describe('permitted input at the edges', () => {
  for (const method of ['prepared', 'latch']) {
    it(`refuses an undefined ${method} name`, () => {
      const doc = store().doc('session', 'k');
      const name = /** @type {any} */ (undefined);
      assert.throws(() => doc[method](name, () => 1), {
        name: 'TypeError', message: `session#k: ${method} needs a name`,
      });
    });
  }

  it('refuses a missing why, kind, key, patch, action name, callback and latch name', async () => {
    const missing = /** @type {any} */ (undefined);
    const doc = store().doc('session', 'k');
    const refused = (message) => ({ name: 'TypeError', message });
    assert.throws(() => gad_error('internal', missing), refused('a internal error needs a why'));
    assert.throws(() => doc_id({ kind: missing, key: 'k' }), refused('a doc needs a kind'));
    assert.throws(() => doc_id({ kind: 'card', key: missing }), refused('a card doc needs a key'));
    assert.throws(() => new Doc(missing), refused('a doc needs a key'));
    assert.throws(() => doc.stage(missing), refused('session#k: stage needs a patch'));
    assert.equal(doc.doc_new, undefined);
    await assert.rejects(doc.action(missing), refused('session#k: action needs a name'));
    assert.throws(() => doc.latch('x', missing), refused('session#k: latch needs a callback'));
    assert.throws(() => doc.latch_set(missing, 'x'), refused('session#k: latch_set needs a name'));
    assert.throws(() => relations_of(missing), refused('relations_of needs a kind'));
  });

  it('installs the statics a registered kind inherits', () => {
    class Base extends Doc { static kind = 'base_of_sum'; static computed = { total() { return 1; } }; }
    class Sum extends Base { static kind = 'sum'; }
    const s = new Store().register(Sum);
    assert.equal(s.doc('sum', 'a').total, 1);
    assert.equal(s.doc('sum', 'a').explain('total').value, 1);
  });

  it('keeps a __proto__ key of a patch as an own key', () => {
    const merged = merge_patch({ target: {}, patch: JSON.parse('{"__proto__":{"x":1},"a":{"__proto__":1}}') });
    assert.equal(Object.getPrototypeOf(merged), Object.prototype);
    assert.equal(JSON.stringify(merged), '{"__proto__":{"x":1},"a":{"__proto__":1}}');
  });

  it('refuses a wire id without a key', () => {
    assert.throws(() => wire_id({ kind: 'board' }), TypeError);
  });

  it('refuses a wire id whose kind holds a slash', () => {
    assert.throws(() => wire_id({ kind: 'a/b', key: 'c' }), { name: 'TypeError', message: /a kind holds no slash/ });
  });

  it('splits a wire id at its first slash only', () => {
    assert.deepEqual(parse_wire_id(wire_id({ kind: 'board', key: 'a/b' })), ['board', 'a/b']);
  });

  it('names the keys of a many relation holding a Set', () => {
    assert.deepEqual([...relation_keys({ many: true }, new Set(['a', 'b'])) ?? []], ['a', 'b']);
  });

  it('names no doc for a relation entry that is no key', () => {
    assert.deepEqual([...relation_keys({ many: true }, [undefined, 'a', null, '', 1]) ?? []], ['a']);
    assert.equal(relation_keys({}, ''), null);
  });

  it('refuses data as a relation or a prepared name', () => {
    class Related extends Doc { static kind = 'data_rel'; static relations = { data: { kind: 'data_rel' } }; }
    class Ready extends Doc { static kind = 'data_prep'; static prepared = { data() { return 1; } }; }
    assert.throws(() => new Store().register(Related), /shadows Doc's own data/);
    assert.throws(() => new Store().register(Ready), /shadows Doc's own data/);
  });

  it('refuses a name a doc stores', () => {
    class Stored extends Doc { static kind = 'stored'; static computed = { version() { return 1; } }; }
    assert.throws(() => new Store().register(Stored), /shadows Doc's own version/);
  });

  it('waits out an idle_ms longer than one timer takes', async (t) => {
    const delays = [];
    const real = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', (fn, ms) => { delays.push(ms); return real(fn, ms); });
    class Kept extends Doc { static kind = 'kept_long'; }
    const s = new Store({ idle_ms: 30 * 24 * 3600_000 }).register(Kept);
    s.doc('kept_long', 'a');
    await new Promise((resolve) => real(resolve, 10));
    assert.ok(delays.length > 0 && delays.every((ms) => ms <= 2 ** 31 - 1));
    s.evict_idle();
  });

  it('settles an action sent by via in a store with no source', async () => {
    class Act extends Doc { static kind = 'act_alone'; }
    const s = new Store().register(Act);
    const doc = s.doc('act_alone', 'a');
    s.apply(doc, { data: {}, version: { ver_base: 'b', ver_g: 1 } });
    s.set_facts(doc, { live: true });
    const done = doc.action('set', {}, { via: async () => ({ result: 1, versions: [] }) });
    assert.equal(await done, 1);
    const unseen = doc.action('set', {}, { via: async () => ({ result: 2 }) });
    await new Promise((resolve) => setTimeout(resolve, 0));
    s.apply(doc, { data: { n: 1 }, version: { ver_base: 'b', ver_g: 2 } });
    assert.equal(await unseen, 2);
  });

  it('shows the load of a derived doc once the docs it waits for show theirs', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    class Label extends Doc { static kind = 'label'; static computed = { data() { return this.store.doc('job', this.key).tree_label; } }; }
    const { s } = lifetime_store();
    s.register(Label);
    const count = s.doc('count', 'd1');
    const label = s.doc('label', 'd1');
    const shown = [];
    const reader = repeat(() => { shown.push(`${count.shown_state} ${label.shown_state}`); });
    const job = s.doc('job', 'd1');
    s.set_facts(job, { subscribed: true });
    t.mock.timers.tick(UPDATING_AFTER_MS - 1);
    assert.deepEqual([count.state, count.shown_state, label.shown_state], ['loading', 'initiating', 'initiating']);
    t.mock.timers.tick(1);
    assert.equal(job.shown_state, 'loading');
    assert.equal(shown.at(-1), 'loading loading', 'the reader is told');
    answer(s, job, { tree: 'd1' });
    assert.deepEqual([count.shown_state, label.shown_state], ['normal', 'initiating'], 'the branch behind the prepared value starts its own load');
    s.set_facts(s.doc('branch', 'd1'), { subscribed: true });
    t.mock.timers.tick(UPDATING_AFTER_MS);
    assert.equal(shown.at(-1), 'normal loading');
    world.retractRepeater(reader);
    t.mock.timers.runAll();
  });

  it('shows the load of a local doc after the delay', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = store();
    const pane = s.local('pane', 'empty');
    assert.deepEqual([pane.state, pane.shown_state], ['loading', 'initiating']);
    t.mock.timers.tick(UPDATING_AFTER_MS);
    assert.equal(pane.shown_state, 'loading');
    s.apply(pane, { data: { tab: 'x' } });
    assert.deepEqual([pane.shown_state, pane.waited], ['normal', false]);
  });

  it('keeps a load shown when an action error reaches the doc', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = store();
    s.net.link = 'up';
    const doc = s.doc('session', 'add');
    const reader = repeat(() => doc.data);
    s.set_facts(doc, { subscribed: true });
    t.mock.timers.tick(UPDATING_AFTER_MS);
    s.set_facts(doc, { error: gad_error('transient', 'addition not seen in 5 s', 'action') });
    assert.deepEqual([doc.state, doc.shown_state], ['loading', 'loading']);
    world.retractRepeater(reader);
    t.mock.timers.runAll();
  });

  it('ends a latch failure once its function no longer throws', async () => {
    class Tabs extends Doc {
      static kind = 'tabs';
      get tab() { return this.latch('tab', () => { if (this.data.bad) throw new Error('bad'); return this.data.tab; }); }
    }
    const s = new Store().register(Tabs);
    const doc = answer(s, s.doc('tabs', 'a'), { bad: true });
    const r = minimal_reader(() => doc.tab);
    assert.equal(r.error.message, 'bad');
    s.apply(doc, { data: { bad: false } });
    await flush();
    assert.deepEqual([r.error, r.value], [undefined, undefined]);
    s.apply(doc, { data: { bad: true } });
    await flush();
    assert.equal(r.error.message, 'bad');
    s.set_facts(doc, { live: false });
    await flush();
    assert.equal(r.error, undefined, 'nor does a failure outlast the live data it came from');
    s.apply(doc, { data: { tab: 'x' } });
    s.set_facts(doc, { live: true });
    await flush();
    assert.equal(r.value, 'x');
    r.dispose();
    await three_ticks();
  });

  it('keeps a doc subscribed for a latch that waits for it', async () => {
    const { s, log } = lifetime_store();
    const r = minimal_reader(() => s.doc('job', 'waiting').tab);
    await three_ticks();
    assert.deepEqual(log, ['sub job#waiting']);
    answer(s, s.doc('job', 'waiting'), { tab: 'first' });
    await flush();
    assert.equal(r.value, 'first');
    r.dispose();
    await three_ticks();
    assert.equal(log.at(-1), 'unsub job#waiting');
  });

  it('subscribes a released doc again for a latch that waits for it', async () => {
    const { s, log } = lifetime_store();
    const job = s.doc('job', 'kept');
    await three_ticks();
    assert.deepEqual(log, ['sub job#kept', 'unsub job#kept']);
    const r = minimal_reader(() => job.tab);
    assert.equal(log.at(-1), 'sub job#kept');
    await three_ticks();
    assert.equal(log.length, 3, 'and holds it while it waits');
    answer(s, job, { tab: 'first' });
    await flush();
    assert.equal(r.value, 'first');
    r.dispose();
    await three_ticks();
  });

  it('keeps a doc subscribed for a latch that waits for it to be fresh', async () => {
    const { s, log } = lifetime_store();
    const a = answer(s, s.doc('job', 'a'), {});
    const r = minimal_reader(() => a.latch('other', () => {
      const other = s.doc('job', 'other');
      return fresh(other) ? other.data.tab : undefined;
    }));
    await three_ticks();
    assert.ok(!log.includes('unsub job#other'), 'held while the latch waits');
    answer(s, s.peek('job', 'other'), { tab: 'first' });
    await flush();
    assert.equal(r.value, 'first');
    r.dispose();
    await three_ticks();
  });

  it('keeps a deleted doc subscribed for a reader of can_act alone', async () => {
    const { s, log } = lifetime_store();
    const job = answer(s, s.doc('job', 'act'), { running: true });
    const r = minimal_reader(() => can_act(job));
    s.apply(job, { gone: true });
    await three_ticks();
    assert.equal(r.value, 'it is gone');
    assert.ok(!log.includes('unsub job#act'), 'held, so it can come back');
    answer(s, job, { running: true });
    await flush();
    assert.equal(r.value, '');
    r.dispose();
    await three_ticks();
  });

  it('keeps a missing, deleted or deleting doc subscribed for a reader of its state alone', async () => {
    const { s, log } = lifetime_store();
    const r = minimal_reader(() => s.doc('job', 'state').state);
    const job = s.peek('job', 'state');
    s.set_facts(job, { subscribed: true, error: gad_error('not_found', 'no such job') });
    await three_ticks();
    assert.deepEqual([r.value, log], ['missing', ['sub job#state']]);
    answer(s, job, { running: true });
    await flush();
    assert.equal(r.value, 'normal', 'the reader learns that it came');
    s.set_facts(job, { jobs: { 1: { kind: 'delete', label: 'delete', deadline: null } } });
    await three_ticks();
    assert.deepEqual([r.value, log], ['deleting', ['sub job#state']]);
    s.set_facts(job, { jobs: {} });
    s.apply(job, { gone: true });
    await three_ticks();
    assert.deepEqual([r.value, log], ['deleted', ['sub job#state']]);
    r.dispose();
    await three_ticks();
    assert.equal(log.at(-1), 'unsub job#state');
  });

  it('gives each throw of one shared error a path of its own', () => {
    const UNSET = new Error('unset');
    class Sized extends Doc {
      static kind = 'sized';
      static computed = { size() { throw UNSET; }, area() { return this.size * 2; } };
      static prepared = { depth() { throw UNSET; } };
    }
    const s = new Store().register(Sized);
    const [a, b] = [s.local('sized', 'a', {}), s.local('sized', 'b', {})];
    const path = (read) => { try { read(); } catch (e) { assert.ok(e instanceof Error && e.message === 'unset'); return e.provenance; } };
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(path(() => a.area), ['sized#a.size', 'sized#a.area']);
      assert.deepEqual(path(() => b.size), ['sized#b.size']);
      assert.deepEqual(path(() => a.depth), ['sized#a.depth']);
      assert.deepEqual(path(() => b.depth), ['sized#b.depth']);
    }
    assert.deepEqual(b.explain('size').provenance, ['sized#b.size']);
    assert.equal('provenance' in UNSET, false, 'the thrown error is not written');
  });

  it('rethrows a thrown value that is no Error as an Error with that value as its message', () => {
    class Texted extends Doc {
      static kind = 'texted';
      static computed = { size() { throw 'unset'; } };
      static prepared = { depth() { throw 'unset'; } };
    }
    const doc = new Store().register(Texted).local('texted', 'a', {});
    for (const name of ['size', 'depth']) {
      assert.throws(() => doc[name], (e) => {
        assert.ok(e instanceof Error);
        assert.equal(e.message, 'unset');
        assert.deepEqual(e.provenance, [`texted#a.${name}`]);
        return true;
      });
    }
  });

  it('compares the data with the accepted version however deep it is', () => {
    const s = store({ agent: 'me' });
    const doc = live(s, s.doc('session', 'deep'));
    const tree = (depth, leaf) => (depth === 0 ? { leaf } : { children: [tree(depth - 1, leaf)] });
    s.apply(doc, { data: tree(20, 'a') });
    s.apply(doc, { data: tree(20, 'b'), by: 'other' });
    assert.equal(doc.state, 'changed');
    s.apply(doc, { data: tree(20, 'a'), by: 'other' });
    assert.deepEqual([doc.acknowledged, doc.state], [false, 'normal']);
  });

  it('keeps a surprise without a version past an answer that names a later one', () => {
    const s = store({ agent: 'me' });
    const doc = s.doc('session', 'unversioned');
    s.apply(doc, { data: { n: 1 } });
    s.apply(doc, { data: { n: 2 }, by: 'other' });
    s.apply(doc, { data: { n: 3 }, by: 'other', version: v(5) });
    s.answer_versions([v(5)]);
    assert.equal(doc.acknowledged, false);
    doc.acknowledge();
    s.apply(doc, { data: { n: 4 }, by: 'other', version: v(6) });
    s.answer_versions([v(6)]);
    assert.equal(doc.acknowledged, true, 'accepting the doc forgets it');
  });

  it('counts in stats a doc whose state throws, and reads nothing on for a derived one', async () => {
    class Total extends Doc { static kind = 'total'; static computed = { data() { return this.store.doc('job', this.key).data.n; } }; }
    const { s, log } = lifetime_store();
    s.register(Total);
    s.doc('total', 'a');
    s.doc('count', 'a');
    s.doc('job', 'a');
    await three_ticks();
    const before = s.stats();
    const after = s.stats();
    assert.deepEqual(after.kinds.total.states, { failed: 1 });
    assert.deepEqual(after.kinds.count.states, { loading: 1 });
    assert.deepEqual([after.hits, after.computed], [before.hits, before.computed]);
    assert.equal(after.hits['job#a'], 1);
    assert.deepEqual(log, ['sub job#a', 'unsub job#a'], 'nothing is subscribed again');
  });

  it('stores no doc that stats() looks up while reading a state', async () => {
    class Total extends Doc { static kind = 'total'; static computed = { data() { return this.store.doc('job', this.key).data?.n; } }; }
    const { s, log } = lifetime_store();
    s.register(Total);
    s.peek('total', 'absent');
    s.stats();
    const out = s.stats();
    assert.deepEqual([out.docs, Object.keys(out.kinds)], [1, ['total']]);
    await three_ticks();
    assert.deepEqual(log, []);
  });
});

describe('failures and odd data between methods', () => {
  it('asks the source again after a sub that threw', () => {
    let subs = 0;
    const s = store({ source: { sub() { if (++subs === 1) throw new Error('sub failed'); }, unsub() {} } });
    const doc = s.peek('tree', 'thrown');
    assert.throws(() => s.watched(doc), /sub failed/);
    s.watched(doc);
    assert.equal(subs, 2, 'the sub that threw holds nothing');
    s.watched(doc);
    assert.equal(subs, 2, 'the one that did not is held');
  });

  it('starts a latch again after a sub that threw under it', async () => {
    let subs = 0;
    const s = store({ source: { sub() { if (++subs === 1) throw new Error('sub failed'); }, unsub() {} } });
    const doc = s.peek('tree', 'latched');
    const read = () => doc.latch('name', function () { return this.data?.name; });
    assert.throws(read, /sub failed/);
    s.apply(doc, { data: { name: 'x' } });
    s.set_facts(doc, { live: true });
    assert.equal(read(), 'x');
    assert.equal(subs, 2);
    await three_ticks();
  });

  it('names the relation on the provenance of a failure to resolve it', () => {
    class Linked extends Doc { static kind = 'linked'; static relations = { ghost: { kind: 'absent' } }; }
    const s = store().register(Linked);
    const doc = s.local('linked', 'a', { ghost: 'k' });
    assert.throws(() => doc.ghost, (e) => {
      assert.match(e.message, /not registered/);
      assert.deepEqual(e.provenance, ['linked#a.ghost']);
      return true;
    });
  });

  it('names nothing by a many relation field that holds no list', () => {
    class Tagged extends Doc { static kind = 'tagged'; static relations = { tags: { kind: 'tree', many: true, ancestor: true } }; }
    const s = store().register(Tagged);
    for (const [key, tags] of [['number', 7], ['text', 'ab']]) {
      const doc = live(s, s.doc('tagged', key));
      s.apply(doc, { data: { tags } });
      assert.equal(doc.tags, null);
      assert.equal(can_act(doc), '');
    }
    assert.equal(s.docs.has('tree#a'), false);
  });

  it('keeps the counts of a computed value when its kind is registered again', () => {
    class Recounted extends Doc { static kind = 'recounted'; static computed = { one() { return 1; } }; }
    const s = new Store().register(Recounted);
    const doc = s.doc('recounted', 'a');
    doc.one;
    doc.one;
    new Store().register(Recounted);
    assert.equal(s.stats().computed['recounted.one'].reads, 2);
  });

  it('counts an inherited computed value under the kind of the doc it is read on', () => {
    class Totalled extends Doc { static computed = { total() { return 1; } }; }
    class First extends Totalled { static kind = 'first_totalled'; }
    class Second extends Totalled { static kind = 'second_totalled'; }
    const s = new Store().register(First, Second);
    const first = s.doc('first_totalled', 'a');
    const second = s.doc('second_totalled', 'a');
    first.total;
    second.total;
    second.total;
    const { computed } = s.stats();
    assert.deepEqual([computed['first_totalled.total'].reads, computed['second_totalled.total'].reads], [1, 2]);
  });

  it('counts the values of a kind whose name holds a dot', async () => {
    class Dotted extends Doc {
      static kind = 'app.repo';
      static computed = { title() { return 1; } };
      static prepared = { size() { return 2; } };
    }
    const s = new Store().register(Dotted);
    const doc = s.doc('app.repo', 'a');
    doc.title;
    doc.size;
    const { computed, prepared } = s.stats();
    assert.equal(computed['app.repo.title']?.reads, 1);
    assert.equal(prepared['app.repo.size']?.starts, 1);
    await three_ticks();
    assert.equal(s.stats().prepared['app.repo.size'].teardowns, 1);
  });
});

describe('what a kind inherits, and facts that give no why', () => {
  it('derives a kind that inherits its computed data, never subscribing it', async () => {
    class Subgroup extends Group { static kind = 'subgroup'; }
    const subs = [];
    const s = store({ source: { sub(doc) { subs.push(doc.id); }, unsub() {} } }).register(Subgroup);
    const group = s.doc('subgroup', 'k');
    s.apply(s.doc('session', 'k'), { data: { todos: ['a', 'b'] } });
    assert.deepEqual(group.data, { count: 2 });
    assert.deepEqual(subs, ['session#k']);
    await assert.rejects(group.action('set', {}), /derived doc has no source/);
    await three_ticks();
  });

  it('uses its own reason for a lock, denied error, not_live or unreachable without a why', () => {
    const s = store();
    const doc = live(s, s.doc('session', 'k'));
    s.apply(doc, { data: {} });
    s.set_facts(doc, { lock: {} });
    assert.deepEqual([doc.lock_reason, doc.state, can_act(doc)], ['locked', 'locked', 'locked']);
    s.set_facts(doc, { lock: null, error: gad_error('denied', '') });
    assert.deepEqual([doc.lock_reason, doc.state, can_act(doc)], ['denied', 'locked', 'denied']);
    s.set_facts(doc, { error: null, not_live: {} });
    assert.deepEqual([doc.stale, doc.stale_reason], [true, 'not live']);
    s.set_facts(doc, { unreachable: {} });
    assert.deepEqual([doc.stale, doc.stale_reason], [true, 'source unreachable']);
  });

  it('leaves a waiting latch as it was when latch_set cannot freeze the value', async () => {
    const { s } = lifetime_store();
    const job = answer(s, s.doc('job', 'h8'), { tab: 'from-cache' }, { cached: true });
    const r = minimal_reader(() => job.tab);
    const loop = {};
    loop.self = loop;
    assert.throws(() => job.latch_set('tab', loop), TypeError);
    s.apply(job, { data: { tab: 'live' } });
    await flush();
    assert.equal(r.value, 'live');
    r.dispose();
    await three_ticks();
  });

  it('reruns a fresh reader when latch_set gives a waiting latch the value it holds', async () => {
    class Waits extends Doc {
      static kind = 'waits';
      static computed = {
        data() {
          const source = this.store.doc('session', 'src');
          const tab = source.latch('tab', () => {
            if (source.data.bad) throw new Error('bad');
            return this.store.doc('tree', 't').data;
          });
          return { tab: tab ?? 'none' };
        },
      };
    }
    const s = store().register(Waits);
    s.apply(live(s, s.doc('session', 'src')), { data: { bad: true } });
    const derived = s.doc('waits', 'k');
    assert.throws(() => derived.data, /bad/);
    // The failure is cleared: the latch now holds `undefined`, and waits.
    s.apply(s.doc('session', 'src'), { data: { bad: false } });
    let seen;
    const reader = repeat(() => { seen = fresh(derived); });
    assert.equal(seen, false, 'the latch reads a doc that is not live');
    s.doc('session', 'src').latch_set('tab', undefined);
    await flush();
    assert.equal(seen, true);
    world.retractRepeater(reader);
    await three_ticks();
  });

  it('shows the load of a derived doc over prepared values that read each other', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    class Mutual extends Doc { static kind = 'mutual'; static prepared = { a() { return this.b; }, b() { return this.a; } }; }
    class Over extends Doc { static kind = 'over'; static computed = { data() { return this.store.doc('mutual', this.key).a; } }; }
    const s = new Store().register(Mutual, Over);
    const over = s.doc('over', 'k');
    const reader = repeat(() => over.data);
    assert.equal(over.shown_state, 'loading');
    world.retractRepeater(reader);
    t.mock.timers.runAll();
  });

  it('releases a collection view hold once, however often its release is called', async () => {
    const { s, log } = lifetime_store();
    const doc = s.peek('branch', 'w');
    const first = s.watch_collection(doc);
    const second = s.watch_collection(doc);
    answer(s, doc, {});
    first();
    first();
    assert.deepEqual(log, ['sub branch#w', 'sub branch#w', 'unsub branch#w']);
    assert.deepEqual([doc.subscribed, doc.cached], [true, false], 'the other view still holds it');
    second();
    assert.deepEqual([doc.subscribed, doc.cached], [false, true]);
    await three_ticks();
  });

  it('refuses a class that is not the one registered under its kind name', () => {
    const s = store();
    class Stray extends Doc { static kind = 'tree'; }
    assert.throws(() => s.doc(Stray, 'k'), /kind tree is not registered/);
    assert.throws(() => s.local(Stray, 'k'), /kind tree is not registered/);
  });

  it('refuses a name its base class declares in another group, and does not register the kind', () => {
    class Base extends Doc { static computed = { n() { return 1; } }; }
    class Child extends Base { static kind = 'child'; static prepared = { n() { return 2; } }; }
    const s = new Store();
    assert.throws(() => s.register(Child), { name: 'TypeError', message: 'child.n is both prepared and computed' });
    assert.equal(s.kinds.has('child'), false);
  });

  it('inherits the relations of a base class, the own entry winning', () => {
    class Based extends Doc { static relations = { tree: { kind: 'tree' }, owner: { kind: 'tree' } }; }
    class Heir extends Based { static kind = 'heir'; static relations = { owner: { kind: 'session', push: false } }; }
    assert.deepEqual(relations_of(Heir), {
      tree: { kind: 'tree', many: false, push: true, ancestor: false },
      owner: { kind: 'session', many: false, push: false, ancestor: false },
    });
    const s = store().register(Heir);
    const doc = s.local('heir', 'a', { tree: 't' });
    s.apply(s.doc('tree', 't'), { data: {} });
    assert.equal(doc.tree, s.doc('tree', 't'));
  });
});
