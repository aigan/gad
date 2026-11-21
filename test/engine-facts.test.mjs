// Facts about the vendored cascade.reactive that Gad's design rests on
// (gux-test finding 2026-11-12 "a simplified Gad", § 7, as revised for
// cascade.reactive 3.0's timeless observable()), ported from the lab probes in
// docs/sources/2026/2026-11-12-new-gad-lab/reactive-core/.
//
// These pin Gad's assumptions to the vendored version: a refresh of
// gad/cascade/ that breaks one changes Gad's design, not just its engine.
// cascade's own behaviour is its suite's (npm run check:vendor), and Gad's own
// contracts (the frozen `equals` cutoff, inbound writes, prepared values) are
// tested where Gad implements them (engine.test.mjs).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getWorld } from '../gad/cascade/cascade.mjs';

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
});

describe('the release hook Gad\'s lifetime rests on', () => {
  it('finds onRemovedLastObserver on the prototype of a class instance, with the key', () => {
    const W = getWorld({ name: 'facts-hook-proto' });
    const calls = [];
    class K {
      constructor() { this.v = 1; this.w = 1; }
      onRemovedLastObserver(desc, key) { calls.push(key); }
    }
    const k = W.observable(new K());
    assert.equal(Object.hasOwn(W.withoutRecording(() => k.causality.target), 'onRemovedLastObserver'), false);
    const inv = W.invalidateOnChange(() => k.v + k.w, () => {});
    const other = W.invalidateOnChange(() => k.w, () => {});
    inv.dispose();
    assert.deepEqual(calls, ['v'], 'w still has an observer');
    other.dispose();
    assert.deepEqual(calls, ['v', 'w']);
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

  it('rerun when they read an observable() property and write it a new value (3.0 README)', () => {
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

// gad/engine.mjs's two seams read cascade's internals (handler.timelines,
// observer sets, an invalidator's sources); these pin them to the vendored version.
describe('the internals Gad reads (has_sinks, reads_of)', () => {
  it('has_sinks follows observers coming and going, across observer-set chunks', async () => {
    const { world: W, has_sinks } = await import('../gad/engine.mjs');
    const o = W.observable({ a: 1, b: 2 });
    assert.equal(has_sinks(o, 'a'), false, 'no timeline yet');
    const rep = W.repeat(() => o.a);
    const inv = W.invalidateOnChange(() => o.a, () => {});
    assert.equal(has_sinks(o, 'a'), true);
    assert.equal(has_sinks(o, 'b'), false);
    inv.dispose();
    assert.equal(has_sinks(o, 'a'), true, 'the repeater still reads it');
    W.retractRepeater(rep);
    assert.equal(has_sinks(o, 'a'), false);
    o.a = 5;
    assert.equal(has_sinks(o, 'a'), false, 'a write adds a writing with no observers');
    const many = Array.from({ length: 2500 }, () => W.invalidateOnChange(() => o.b, () => {}));
    for (const i of many.slice(0, 2499)) i.dispose();
    assert.equal(has_sinks(o, 'b'), true, 'the one left sits in a later chunk');
    many[2499].dispose();
    assert.equal(has_sinks(o, 'b'), false);
  });

  it('has_sinks records nothing in a reader that asks', async () => {
    const { world: W, has_sinks } = await import('../gad/engine.mjs');
    const o = W.observable({ a: 1 });
    let runs = 0;
    W.repeat(() => { runs++; has_sinks(o, 'a'); });
    o.a = 2;
    assert.equal(runs, 1);
  });

  it('reads_of names each key read once, leaves nothing observing and keeps the error', async () => {
    const { world: W, reads_of, has_sinks } = await import('../gad/engine.mjs');
    const o = W.observable({ a: 1, b: 2 });
    const p = W.observable({ c: 3 });
    const out = reads_of(() => o.a + o.b + o.a + p.c);
    assert.equal(out.value, 7);
    assert.deepEqual(out.reads.map((r) => [r.object === o ? 'o' : r.object === p ? 'p' : '?', r.key]),
      [['o', 'a'], ['o', 'b'], ['p', 'c']]);
    assert.equal(has_sinks(o, 'a'), false);
    class K { constructor() { this.x = 1; } get twice() { return this.x * 2; } }
    const k = W.observable(new K());
    assert.deepEqual(reads_of(() => k.twice).reads.map((r) => [r.key, r.stored]), [['twice', false], ['x', true]],
      'a getter is recorded by name beside what it read');
    const failed = reads_of(() => { o.a; throw new Error('boom'); });
    assert.equal(failed.error.message, 'boom');
    assert.deepEqual(failed.reads.map((r) => r.key), ['a']);
  });

  it('observed_by gives each observable an invalidator read, once, in order (track\'s data-gad-state)', async () => {
    const { world: W, observed_by } = await import('../gad/engine.mjs');
    const o = W.observable({ a: 1, b: 2 });
    const p = W.observable({ c: 3 });
    const inv = W.invalidateOnChange(() => o.a + p.c + o.b, () => {});
    assert.deepEqual(observed_by(inv), [o, p]);
    inv.dispose();
  });

  it('calls onRemovedLastObserver with a recorded read, so a disposal inside a recording is one Gad makes without recording', async () => {
    const { world: W, dispose, reads_of, until, detached } = await import('../gad/engine.mjs');
    class K {
      constructor() { this.v = 1; }
      onRemovedLastObserver() {}
    }
    const k = W.observable(new K());
    const keys = (recorder) => recorder.sources.map((set) => String((set.isRoot ? set : set.parent).key));
    const reader = () => W.invalidateOnChange(() => k.v, () => {});

    const raw = W.invalidateOnChange(() => { reader().dispose(); }, () => {});
    assert.deepEqual(keys(raw), ['onRemovedLastObserver'],
      'cascade: the caller now observes the object the disposed recorder read; a refresh that ends this lets dispose() go');
    raw.dispose();

    const clean = W.invalidateOnChange(() => {
      dispose(reader());
      dispose(null);
      reads_of(() => k.v);
      until(() => k.v);
      detached('facts-detached', () => { k.v; }).dispose();
    }, () => {});
    assert.deepEqual(keys(clean), [], 'dispose, reads_of, until and detached().dispose leave the caller\'s reads alone');
    clean.dispose();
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
});
