// Facts about @liquefy/reactive, 4.1.2 as package.json pins it, that Gad's design rests on.
// The oldest come from § 7 of the gux-test finding of 2026-11-12, "a simplified
// Gad", as revised for the timeless observable() of @liquefy/reactive 3.0. A
// test whose title names a probe, as "(probe P2)", was ported from that lab
// probe of the finding. A title names a release, as "(3.0)", "(3.0.7)" or
// "(4.0)", when that release introduced the fact.
//
// A version bump of the engine that breaks one of these tests changes what Gad's
// design can assume, so review the design before you change the test.
// The engine's own behaviour is its own repository's suite, and Gad's own
// contracts (the frozen `equals` cutoff, inbound writes, prepared values) are
// tested where Gad implements them (engine.test.mjs).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getWorld } from '../reactive/src/cascade.js';

describe('worlds', () => {
  it('are keyed by name alone, and a read in one world is not tracked by another (probe10)', () => {
    const a = getWorld({ name: 'facts-w' });
    assert.equal(getWorld({ name: 'facts-w' }), a);
    assert.equal(getWorld({ name: 'facts-w', timeLevels: 8 }), a, 'a second configuration is ignored');
    const other = getWorld({ name: 'facts-w2' });
    assert.notEqual(other, a);
    const x = a.observable({ v: 1 });
    let runs = 0;
    other.repeat(() => { runs++; x.v; });
    x.v = 2;
    assert.equal(runs, 1);
  });
});

describe('transactions', () => {
  it('show a reader one state, and a throw still flushes what was written before it (probe P6)', () => {
    const W = getWorld({ name: 'facts-tx' });
    const w = W.observable({ a: 1, b: 1 });
    const seen = [];
    W.repeat(() => seen.push([w.a, w.b]));
    W.transaction(() => { w.a = 2; w.b = 2; });
    assert.throws(() => W.transaction(() => { w.a = 3; throw new Error('inside'); }), /inside/);
    w.b = 4;
    assert.deepEqual(seen, [[1, 1], [2, 2], [3, 2], [3, 4]], 'later writes still react');
  });
});

describe('notification', () => {
  it('reaches the readers of a deleted property (probe P2)', () => {
    const W = getWorld({ name: 'facts-delete' });
    const w = W.observable({ x: 1 });
    let runs = 0;
    W.repeat(() => { runs++; w.x; });
    delete w.x;
    assert.equal(runs, 2);
  });

  it('reaches every observer of a key, beyond 1000 (probe P1)', () => {
    const W = getWorld({ name: 'facts-many' });
    const o = W.observable({ a: 1 });
    let fired = 0;
    for (let i = 0; i < 5000; i++) W.invalidateOnChange(() => o.a, () => fired++);
    o.a = 2;
    assert.equal(fired, 5000);
  });

  it('fires onRemovedLastObserver transiently when the sole reader reruns (probe9)', () => {
    const W = getWorld({ name: 'facts-last' });
    const topic = W.observable({ v: 1 });
    const dep = W.observable({ n: 0 });
    let gone = 0;
    topic.onRemovedLastObserver = () => { gone++; };
    W.repeat('sole-reader', () => { dep.n; topic.v; }, { independent: true });
    assert.equal(gone, 0);
    dep.n = 1;
    assert.equal(gone, 1, 'a rerun for another dependency still drops the key and reads it again');
    dep.n = 2;
    topic.v = 2;
    assert.equal(gone, 3, 'once per rerun, whatever caused it: no first-observer hook can pair with it');

    const t2 = W.observable({ v: 1 });
    let gone2 = 0;
    t2.onRemovedLastObserver = () => { gone2++; };
    const arm = () => { W.invalidateOnChange(() => t2.v, arm); };
    arm();
    t2.v = 2;
    t2.v = 3;
    assert.equal(gone2, 2, 'each re-armed invalidator passes through no observer');
  });

  it('reaches the readers of an object\'s inherited getters when a write shadows an inherited method, and none of them when it adds a new key (3.0.7)', () => {
    const W = getWorld({ name: 'facts-shadow' });
    class K {
      constructor() { this.x = 1; }
      get twice() { return this.x * 2; }
      method() { return 1; }
    }
    const k = W.observable(new K());
    let runs = 0;
    const rep = W.repeat(() => { runs++; k.twice; });
    k.fresh = 1;
    assert.equal(runs, 1, 'neither the object nor its prototype had a member named fresh');
    k.method = () => 2;
    assert.equal(runs, 2, 'the reader of twice reran, though it never read method');
    k.method = () => 3;
    assert.equal(runs, 2, 'method is now an own property, which that reader does not observe');
    W.retractRepeater(rep);
  });

  it('reaches the readers of an object\'s inherited getters when a write first gives an inherited method its own value and a later write a different one (4.1)', () => {
    const W = getWorld({ name: 'facts-quiet-shadow' });
    class K {
      constructor() { this.x = 1; }
      get twice() { return this.x * 2; }
      method() { return 1; }
    }
    const k = W.observable(new K());
    let runs = 0;
    const rep = W.repeat(() => { runs++; k.twice; });
    k.method = K.prototype.method;
    assert.equal(runs, 1, 'the own value is the inherited one, so nothing a reader sees changed');
    k.method = () => 2;
    assert.equal(runs, 2, 'the reader of twice reran, though the key was already an own property');
    W.retractRepeater(rep);
  });
});

describe('the release hook Gad\'s lifetime rests on', () => {
  it('finds onRemovedLastObserver on the prototype of a class instance, with the key, and with null for the object\'s inherited getters (null since 3.0.7)', () => {
    const W = getWorld({ name: 'facts-hook-proto' });
    const calls = [];
    class K {
      constructor() { this.v = 1; this.w = 1; }
      get twice() { return this.w * 2; }
      onRemovedLastObserver(desc, key) { calls.push(key); }
    }
    const k = W.observable(new K());
    assert.equal(Object.hasOwn(W.innerMeta(k).target, 'onRemovedLastObserver'), false);
    const inv = W.invalidateOnChange(() => k.v + k.twice, () => {});
    const other = W.invalidateOnChange(() => k.w, () => {});
    inv.dispose();
    assert.deepEqual(calls, ['v', null], 'the hook is given no name for the getter, and w still has an observer');
    other.dispose();
    assert.deepEqual(calls, ['v', null, 'w']);
  });
});

describe('repeaters', () => {
  it('keep an observable() write when they rerun without it or are retracted: observables are timeless (3.0)', () => {
    const W = getWorld({ name: 'facts-timeless-write' });
    const w = W.observable({ out: 0, cond: true });
    const rep = W.repeat(() => { if (w.cond) w.out = 1; });
    assert.equal(w.out, 1);
    w.cond = false;
    assert.equal(w.out, 1);
    W.retractRepeater(rep);
    assert.equal(w.out, 1);
  });

  it('retract a temporal() write when they stop making it (probe P9; Gad uses no temporal objects)', () => {
    const W = getWorld({ name: 'facts-temporal-write' });
    const w = W.temporal({ out: 0, cond: true });
    W.repeat(() => { if (w.cond) w.out = 1; });
    assert.equal(w.out, 1);
    w.cond = false;
    assert.equal(w.out, 0);
  });

  it('may both write one observable() property; the later write stands (3.0; was refused, probe P10)', () => {
    const W = getWorld({ name: 'facts-two-writers' });
    const w = W.observable({ v: 0 });
    W.repeat(() => { w.v = 1; });
    W.repeat(() => { w.v = 2; });
    assert.equal(w.v, 2);
  });

  it('rerun when they read an observable() property and write it a new value (3.0; the engine\'s README says so)', () => {
    const W = getWorld({ name: 'facts-read-write' });
    const w = W.observable({ c: 0 });
    let runs = 0;
    W.repeat(() => { runs++; if (w.c < 5) w.c = w.c + 1; });
    assert.equal(w.c, 5);
    assert.equal(runs, 6, 'once per new value, until it writes an equal one');
  });

  it('keep running after dispose(); retractRepeater stops them (finding § 7)', () => {
    const W = getWorld({ name: 'facts-dispose' });
    const o = W.observable({ a: 1 });
    let runs = 0;
    const rep = W.repeat(() => { runs++; o.a; });
    rep.dispose();
    o.a = 2;
    assert.equal(runs, 2, 'dispose() did not stop it');
    W.retractRepeater(rep);
    o.a = 3;
    assert.equal(runs, 2);
  });
});

describe('caching', () => {
  it('has no value cutoff: a reader reruns when the input changed but the cached value did not (probe14)', () => {
    const W = getWorld({ name: 'facts-caching' });
    const u = W.observable({ a: Object.freeze({ n: 1, s: 'x' }) });
    const label = W.caching(() => u.a.s);
    let runs = 0;
    W.repeat(() => { runs++; label('k'); });
    u.a = Object.freeze({ n: 2, s: 'x' });
    assert.equal(runs, 2);
  });
});

describe('the names the engine keeps', () => {
  it('do not include causality and timelines: a property or a getter of either name reads as its object defines it, and a write reruns its reader (4.0)', () => {
    const W = getWorld({ name: 'facts-free-names' });
    const o = W.observable({ causality: 1, timelines: 2 });
    const seen = [];
    const rep = W.repeat(() => { seen.push([o.causality, o.timelines]); });
    o.causality = 3;
    o.timelines = 4;
    assert.deepEqual(seen, [[1, 2], [3, 2], [3, 4]]);
    assert.deepEqual(Object.keys(o), ['causality', 'timelines']);
    W.retractRepeater(rep);
    class K {
      get causality() { return 'the class\'s causality'; }
      get timelines() { return 'the class\'s timelines'; }
    }
    const { causality, timelines } = W.observable(new K());
    assert.deepEqual([causality, timelines], ['the class\'s causality', 'the class\'s timelines']);
  });

  it('are cascadeMetadataObject and cascadeTimelinesObject: a read of either gives the engine\'s own object, whatever the object holds or its class defines, and a write throws (4.0)', () => {
    const W = getWorld({ name: 'facts-kept-names' });
    let getter_runs = 0;
    class K {
      get cascadeMetadataObject() { getter_runs++; return 'the class\'s value'; }
      get cascadeTimelinesObject() { getter_runs++; return 'the class\'s value'; }
    }
    const k = W.observable(new K());
    // observable() reads the first name on the plain instance, to ask whether it
    // is an observable already, and that read runs the class's getter.
    const runs_at_creation = getter_runs;
    assert.equal(k.cascadeMetadataObject, W.innerMeta(k), 'the first name reads what innerMeta() gives');
    assert.equal(W.innerMeta(k).proxy, k);
    assert.equal(typeof k.cascadeTimelinesObject, 'object');
    assert.equal(getter_runs, runs_at_creation, 'the observable answers both names itself, so neither getter runs for a reader');
    const held = W.observable({ cascadeMetadataObject: 1, cascadeTimelinesObject: 2 });
    assert.equal(held.cascadeMetadataObject, W.innerMeta(held), 'a stored value of the first name is hidden');
    assert.equal(typeof held.cascadeTimelinesObject, 'object', 'a stored value of the second name is hidden');
    assert.throws(() => { held.cascadeMetadataObject = 1; }, /Cannot set the dedicated meta property 'cascadeMetadataObject'/);
    assert.throws(() => { held.cascadeTimelinesObject = 2; }, /Cannot set the dedicated timelines property 'cascadeTimelinesObject'/);
  });
});

// Gad asks the engine which keys are observed (Store.release, the teardown of a
// prepared value, stats()) and what a recorder read (reads_of, observed_by).
describe('what the engine tells Gad about observers (hasObservers, sourcesOf)', () => {
  // What `observer` read, as [label, key, kind], with each observable named by `labels`.
  const listed = (W, observer, labels) => W.sourcesOf(observer).map(({ object, key, kind }) => [labels.get(object), key, kind]);
  class K {
    constructor() { this.x = 1; this.y = 2; }
    get twice() { return this.x * 2; }
    method() { return this.y; }
  }

  it('hasObservers follows the observers of an own key coming and going, across observer-set chunks (4.0)', () => {
    const W = getWorld({ name: 'facts-has-observers' });
    const o = W.observable({ a: 1, b: 2 });
    assert.equal(W.hasObservers(o, 'a'), false, 'nothing has read the key yet');
    assert.equal(W.hasObservers(o), false, 'nor anything else of the object');
    const rep = W.repeat(() => o.a);
    const inv = W.invalidateOnChange(() => o.a, () => {});
    assert.equal(W.hasObservers(o, 'a'), true);
    assert.equal(W.hasObservers(o, 'b'), false);
    inv.dispose();
    assert.equal(W.hasObservers(o, 'a'), true, 'the repeater still reads it');
    W.retractRepeater(rep);
    assert.equal(W.hasObservers(o, 'a'), false);
    o.a = 5;
    assert.equal(W.hasObservers(o, 'a'), false, 'a write adds a writing with no observers');
    const many = Array.from({ length: 2500 }, () => W.invalidateOnChange(() => o.b, () => {}));
    for (const i of many.slice(0, 2499)) i.dispose();
    assert.equal(W.hasObservers(o, 'b'), true, 'the one left sits in a later chunk');
    many[2499].dispose();
    assert.equal(W.hasObservers(o, 'b'), false);
  });

  it('hasObservers is true for a key the object lacks once a reader asked for it, and false for each key of an object that was only enumerated (4.0)', () => {
    const W = getWorld({ name: 'facts-has-observers-keys' });
    const o = W.observable({ a: 1 });
    const missing = W.invalidateOnChange(() => o.later, () => {});
    assert.equal(W.hasObservers(o, 'later'), true);
    missing.dispose();
    assert.equal(W.hasObservers(o, 'later'), false);
    const enumerated = W.invalidateOnChange(() => Object.keys(o), () => {});
    assert.equal(W.hasObservers(o, 'a'), false);
    assert.equal(W.hasObservers(o), true, 'asked without a key, it answers for the enumeration too');
    enumerated.dispose();
    assert.equal(W.hasObservers(o), false);
  });

  it('hasObservers answers for all of an object\'s inherited getters and methods together, and for an own key alone (4.0)', () => {
    const W = getWorld({ name: 'facts-has-observers-inherited' });
    const k = W.observable(new K());
    const method_reader = W.invalidateOnChange(() => k.method(), () => {});
    for (const name of ['method', 'twice', 'toString']) assert.equal(W.hasObservers(k, name), true, name);
    assert.equal(W.hasObservers(k, 'y'), true, 'the method read y');
    assert.equal(W.hasObservers(k, 'x'), false, 'the getter that reads x did not run');
    assert.equal(W.hasObservers(k, 'absent'), false);
    method_reader.dispose();
    for (const name of ['method', 'twice', 'y']) assert.equal(W.hasObservers(k, name), false, name);
  });

  it('hasObservers is false inside onRemovedLastObserver while a sole reader reruns, and true once it has rerun (4.0)', () => {
    const W = getWorld({ name: 'facts-has-observers-rerun' });
    const topic = W.observable({ v: 1 });
    const dep = W.observable({ n: 0 });
    const inside_hook = [];
    topic.onRemovedLastObserver = () => { inside_hook.push(W.hasObservers(topic, 'v')); };
    const rep = W.repeat('sole-reader', () => { dep.n; topic.v; }, { independent: true });
    dep.n = 1;
    assert.deepEqual(inside_hook, [false], 'the engine calls the hook before the reader has read the key again, so Gad asks after the flush');
    assert.equal(W.hasObservers(topic, 'v'), true);
    W.retractRepeater(rep);
    assert.deepEqual(inside_hook, [false, false]);
    assert.equal(W.hasObservers(topic, 'v'), false);
  });

  it('hasObservers, sourcesOf and innerMeta record nothing in a repeater that calls them (4.0)', () => {
    const W = getWorld({ name: 'facts-introspection-unrecorded' });
    const o = W.observable({ a: 1 });
    const reader = W.repeat(() => o.a);
    let runs = 0;
    const asker = W.repeat(() => {
      runs++;
      W.hasObservers(o, 'a');
      W.hasObservers(o);
      W.sourcesOf(reader);
      W.innerMeta(o);
    });
    assert.deepEqual(W.sourcesOf(asker), []);
    o.a = 2;
    assert.equal(runs, 1);
    W.retractRepeater(asker);
    W.retractRepeater(reader);
  });

  it('sourcesOf lists what an invalidator read as {object, key, kind}, each once in the order first read, and nothing once it is disposed or has fired (4.0)', () => {
    const W = getWorld({ name: 'facts-sources-of' });
    const o = W.observable({ a: 1, b: 2 });
    const p = W.observable({ c: 3 });
    const labels = new Map([[o, 'o'], [p, 'p']]);
    const inv = W.invalidateOnChange(() => o.a + o.b + o.a + p.c + o.b, () => {});
    assert.deepEqual(listed(W, inv, labels), [['o', 'a', 'property'], ['o', 'b', 'property'], ['p', 'c', 'property']]);
    inv.dispose();
    assert.deepEqual(W.sourcesOf(inv), []);
    const fired = W.invalidateOnChange(() => o.a, () => {});
    o.a = 2;
    assert.deepEqual(W.sourcesOf(fired), [], 'an invalidator that fired observes nothing');
  });

  it('sourcesOf gives an object\'s inherited members one entry with a null key, and an enumeration and an array one entry each (4.0; the prototype entry since 3.0.7)', () => {
    const W = getWorld({ name: 'facts-sources-of-kinds' });
    const o = W.observable({ a: 1 });
    const k = W.observable(new K());
    const list = W.observable([1, 2, 3]);
    const labels = new Map([[o, 'o'], [k, 'k'], [list, 'list']]);
    const inv = W.invalidateOnChange(() => {
      k.twice; k.method();
      Object.keys(o);
      list[0]; list.length; list[2];
      o.later;
    }, () => {});
    assert.deepEqual(listed(W, inv, labels), [
      ['k', null, 'prototype'], ['k', 'x', 'property'], ['k', 'y', 'property'],
      ['o', null, 'keys'],
      ['list', null, 'elements'],
      ['o', 'later', 'property'],
    ]);
    inv.dispose();
    const own_first = W.invalidateOnChange(() => { k.x; k.twice; }, () => {});
    assert.deepEqual(listed(W, own_first, labels), [['k', 'x', 'property'], ['k', null, 'prototype']],
      'the prototype entry stands where the first inherited member was read');
    own_first.dispose();
  });

  it('sourcesOf lists what a repeater read in its last run, without what its child repeater read (4.0)', () => {
    const W = getWorld({ name: 'facts-sources-of-repeater' });
    const o = W.observable({ a: 1, b: 2 });
    const p = W.observable({ c: 3 });
    const labels = new Map([[o, 'o'], [p, 'p']]);
    let child = null;
    const parent = W.repeat('facts-parent', () => {
      o.a;
      child = W.repeat('facts-child', () => { p.c; });
      if (o.a === 1) o.b;
    });
    assert.deepEqual(listed(W, parent, labels), [['o', 'a', 'property'], ['o', 'b', 'property']]);
    assert.deepEqual(listed(W, child, labels), [['p', 'c', 'property']]);
    o.a = 2;
    assert.deepEqual(listed(W, parent, labels), [['o', 'a', 'property']], 'the rerun did not read b');
    W.retractRepeater(parent);
    assert.deepEqual(W.sourcesOf(parent), []);
    assert.equal(W.hasObservers(p, 'c'), false, 'retracting the parent retracted its child');
  });

  it('reads_of names each key read once, marks as stored only a property the object holds, leaves nothing observing and keeps the error', async () => {
    const { world: W, reads_of } = await import('../gad/engine.mjs');
    const o = W.observable({ a: 1, b: 2 });
    const p = W.observable({ c: 3 });
    const labels = new Map([[o, 'o'], [p, 'p']]);
    const out = reads_of(() => o.a + o.b + o.a + p.c);
    assert.equal(out.value, 7);
    assert.deepEqual(out.reads.map((r) => [labels.get(r.object), r.key, r.kind, r.stored]),
      [['o', 'a', 'property', true], ['o', 'b', 'property', true], ['p', 'c', 'property', true]]);
    assert.equal(W.hasObservers(o, 'a'), false);
    const key_kind_stored = (fn) => reads_of(fn).reads.map((r) => [r.key, r.kind, r.stored]);
    const k = W.observable(new K());
    assert.deepEqual(key_kind_stored(() => k.twice), [[null, 'prototype', false], ['x', 'property', true]],
      'the engine gives the inherited getter an entry without its name, beside the stored key the getter read');
    const named_null = W.observable(Object.assign(new K(), { null: 0 }));
    assert.deepEqual(key_kind_stored(() => [named_null.method(), Object.keys(named_null)]),
      [[null, 'prototype', false], ['y', 'property', true], [null, 'keys', false]],
      'an entry without a key is not stored, also on an object that holds a property named "null"');
    assert.deepEqual(key_kind_stored(() => o.later), [['later', 'property', false]],
      'a key the object lacks is a property that is not stored');
    assert.equal(W.hasObservers(o, 'later'), false);
    const failed = reads_of(() => { o.a; throw new Error('boom'); });
    assert.equal(failed.error.message, 'boom');
    assert.deepEqual(failed.reads.map((r) => r.key), ['a']);
  });

  it('reads_of marks as stored what the object holds now: a key written after its first read is, a deleted one is not', async () => {
    const { world: W, reads_of } = await import('../gad/engine.mjs');
    const value_and_stored = (fn) => {
      const { value, reads } = reads_of(fn);
      return [value, reads.map((r) => r.stored)];
    };
    const o = W.observable({ a: 1 });
    assert.deepEqual(value_and_stored(() => o.later), [undefined, [false]]);
    o.later = 1;
    assert.deepEqual(value_and_stored(() => o.later), [1, [true]]);
    assert.deepEqual(value_and_stored(() => o.a), [1, [true]]);
    delete o.a;
    assert.deepEqual(value_and_stored(() => o.a), [undefined, [false]]);
    const sealed = W.observable(Object.seal({ a: 1 }));
    assert.deepEqual(value_and_stored(() => sealed.a), [1, [true]], 'a sealed object answers too');
    const caller = W.invalidateOnChange(() => { reads_of(() => o.later); }, () => {});
    assert.deepEqual(W.sourcesOf(caller), [], 'asking records nothing in the caller');
    caller.dispose();
  });

  it('invalidation_of names the observable and key that invalidated a recorder (track\'s causes)', async () => {
    const { world: W, invalidation_of } = await import('../gad/engine.mjs');
    const o = W.observable({ a: 1 });
    const cause = (read, write) => {
      let own, seen;
      W.invalidateOnChange((recorder) => { own = recorder; read(); }, () => { seen = invalidation_of(own); });
      write();
      return [seen.object === o, seen.key];
    };
    assert.deepEqual(cause(() => o.a, () => { o.a = 2; }), [true, 'a']);
    assert.deepEqual(cause(() => Object.keys(o), () => { o.b = 1; }), [true, 'b']);
    assert.deepEqual(cause(() => o.a, () => W.transaction(() => { o.a = 3; })), [true, 'a'], 'postponed');
  });

  it('observed_by gives each observable an invalidator or a repeater read, once, in order (track\'s data-gad-state)', async () => {
    const { world: W, observed_by } = await import('../gad/engine.mjs');
    const o = W.observable({ a: 1, b: 2 });
    const p = W.observable({ c: 3 });
    const labels = new Map([[o, 'o'], [p, 'p']]);
    const label = (object) => labels.get(object);
    const inv = W.invalidateOnChange(() => o.a + p.c + o.b, () => {});
    assert.deepEqual(observed_by(inv).map(label), ['o', 'p']);
    inv.dispose();
    const rep = W.repeat('facts-observed-by', () => { p.c; o.a; o.b; }, { independent: true });
    assert.deepEqual(observed_by(rep).map(label), ['p', 'o']);
    W.retractRepeater(rep);
  });
});

describe('the engine', () => {
  // track, until, reads_of and detached() dispose recorders and retract
  // repeaters while a draw is recording, with no withoutRecording around it.
  it('calls onRemovedLastObserver without recording, so a disposal inside a recording leaves the caller\'s reads alone (4.0)', async () => {
    const { world: W, reads_of, until, detached } = await import('../gad/engine.mjs');
    const aside = W.observable({ n: 0 });
    let hook_calls = 0;
    class Plain {
      constructor() { this.v = 1; }
      onRemovedLastObserver() { hook_calls++; }
    }
    class Reading {
      constructor() { this.v = 1; }
      onRemovedLastObserver() { hook_calls++; aside.n; this.v; }
    }
    const k = W.observable(new Plain());
    const r = W.observable(new Reading());
    // How often the engine called a hook while `teardown` ran inside an
    // invalidator, what that invalidator observes afterwards, and how often a
    // later write to each object told it.
    const inside = (teardown) => {
      let told = 0;
      hook_calls = 0;
      const outer = W.invalidateOnChange(teardown, () => { told++; });
      const hooks = hook_calls;
      const sources = W.sourcesOf(outer).map(({ key, kind }) => [key, kind]);
      k.v++; r.v++; aside.n++;
      outer.dispose();
      return { hooks, sources, told };
    };
    const one_unrecorded_call = { hooks: 1, sources: [], told: 0 };

    assert.deepEqual(inside(() => { W.invalidateOnChange(() => k.v, () => {}).dispose(); }), one_unrecorded_call,
      'the engine: an invalidator disposed inside a recording');
    assert.deepEqual(inside(() => { W.retractRepeater(W.repeat('facts-inner', () => { k.v; }, { independent: true })); }), one_unrecorded_call,
      'the engine: an independent repeater retracted inside a recording');
    assert.deepEqual(inside(() => { W.invalidateOnChange(() => r.v, () => {}).dispose(); }), one_unrecorded_call,
      'the engine: a hook that reads its own object and another observable');

    let found = null;
    assert.deepEqual(inside(() => {
      reads_of(() => k.v);
      found = until(() => k.v);
      detached('facts-detached', () => { k.v; }).dispose();
    }), { hooks: 3, sources: [], told: 0 },
    'Gad: reads_of, until and detached().dispose() each take their observer off k.v inside the recording');
    assert.ok(await found);
  });

  it('says in state.inActiveRecording whether a read is recorded now (what subscribes a doc on read)', () => {
    const W = getWorld({ name: 'facts-recording' });
    const seen = [W.state.inActiveRecording];
    const invalidator = W.invalidateOnChange(() => {
      seen.push(W.state.inActiveRecording);
      W.withoutRecording(() => seen.push(W.state.inActiveRecording));
      seen.push(W.state.inActiveRecording);
    }, () => {});
    seen.push(W.state.inActiveRecording);
    assert.deepEqual(seen, [false, true, false, true, false]);
    invalidator.dispose();
  });

  it('asks onWriteGlobal before each write, with the writer\'s context in state.context (the draw-write guard)', () => {
    const contexts = [];
    let refuse = false;
    const W = getWorld({ name: 'facts-guard', onWriteGlobal: (handler, target, key) => {
      contexts.push([key, W.state.context?.description ?? null]);
      if (refuse) throw new Error('refused');
      return true;
    } });
    const o = W.observable({ a: 0, b: 0 });
    o.a = 1;
    W.invalidateOnChange('draw', () => {
      W.repeat('nested', () => { o.b = 1; }, { independent: true });
      refuse = true;
      assert.throws(() => { o.a = 2; }, /refused/);
      refuse = false;
    }, () => {});
    assert.deepEqual(contexts, [['a', null], ['b', 'nested'], ['a', 'draw']]);
    assert.equal(o.a, 1, 'a refused write is not made');
  });

  it('asks an array method\'s write of the array\'s checkWrite, not onWriteGlobal, and onReadGlobal of the method first (the draw-write guard)', () => {
    const asked = [];
    const W = getWorld({ name: 'facts-guard-array',
      onWriteGlobal: (handler, target, key) => { asked.push(['write', key]); return true; },
      onReadGlobal: (handler, target, key) => {
        if (key !== 'push') return true;
        asked.push(['read', key]);
        W.innerMeta(handler.proxy).checkWrite = (at, value, operation) => { asked.push(['check', operation]); throw new Error('refused'); };
        return true;
      } });
    const list = W.observable([]);
    assert.throws(() => list.push(1), /refused/);
    assert.deepEqual(asked, [['read', 'push'], ['check', 'push']]);
    assert.equal(list.length, 0, 'a refused method changes nothing');
  });
});
