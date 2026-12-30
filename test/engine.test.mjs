// Gad's engine contracts (gad/engine.mjs): the frozen `equals` cutoff,
// inbound and event writes that persist, prepared work as detached
// repeaters, and `until`. The engine's own behaviour is its own repository's
// suite, and the facts Gad rests on are engine-facts.test.mjs.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { world, detached, until, reads_of, deep_freeze, guard_writes } from '../gad/engine.mjs';

const { observable, repeat, retractRepeater, transaction } = world;

describe('deep_freeze and equals', () => {
  it('freezes plain data all the way down, an already frozen top included', () => {
    const inner = { x: [1, { y: 2 }] };
    const value = deep_freeze(Object.freeze({ inner }));
    assert.ok(Object.isFrozen(inner));
    assert.ok(Object.isFrozen(inner.x[1]));
    assert.equal(value.inner, inner);
  });

  it('leaves observables and class instances unfrozen', () => {
    const o = observable({ a: 1 });
    class K {}
    const k = new K();
    deep_freeze({ o, k });
    assert.ok(!Object.isFrozen(o));
    assert.ok(!Object.isFrozen(k));
  });

  it('cuts off a write of equal deep-frozen content: no reader reruns', () => {
    const doc = observable({ data: deep_freeze({ n: 1, rows: [{ id: 'a' }] }) });
    let runs = 0;
    repeat(() => { runs++; doc.data; });
    doc.data = deep_freeze({ n: 1, rows: [{ id: 'a' }] });
    assert.equal(runs, 1);
    doc.data = deep_freeze({ n: 2, rows: [{ id: 'a' }] });
    assert.equal(runs, 2);
  });

  it('compares shallow-frozen nested data by identity, so equal content still reruns', () => {
    const doc = observable({ data: Object.freeze({ rows: [{ id: 'a' }] }) });
    let runs = 0;
    repeat(() => { runs++; doc.data; });
    doc.data = Object.freeze({ rows: [{ id: 'a' }] });
    assert.equal(runs, 2);
  });
});

describe('inbound writes', () => {
  it('persist when made inside a running repeater: it reruns and is retracted, the write stays', () => {
    const doc = observable({ v: 0 });
    const tick = observable({ n: 0 });
    const running = repeat(() => {
      if (tick.n === 0) transaction(() => { doc.v = 1; });
    });
    assert.equal(doc.v, 1);
    tick.n = 1;
    assert.equal(doc.v, 1, 'the rerun that did not write it again takes nothing back');
    retractRepeater(running);
    assert.equal(doc.v, 1, 'nor does retracting the repeater');
  });

  it('replace one another, the later one staying, whoever made the earlier one', () => {
    const doc = observable({ v: 0 });
    let reads = 0;
    repeat(() => { doc.v = 1; });
    repeat(() => { reads++; doc.v; });
    transaction(() => { doc.v = 2; });
    assert.equal(doc.v, 2);
    assert.equal(reads, 2);
  });
});

describe('guard_writes', () => {
  it('is asked once per array method call, however often the method was looked up', () => {
    const list = world.observable([]);
    const own = [];
    const guarded = [];
    world.innerMeta(list).checkWrite = (key, value, operation) => { own.push(operation); };
    guard_writes((handler, key) => { guarded.push(key); return true; });
    try {
      list.push(1);
      list.push(2);
    } finally {
      guard_writes(null);
    }
    assert.deepEqual(guarded.filter((key) => key === 'push'), ['push', 'push']);
    assert.deepEqual(own.filter((operation) => operation === 'push'), ['push', 'push']);
  });
});

describe('detached', () => {
  it('survives the rerun of the repeater that created it, and stops on dispose()', () => {
    const src = observable({ a: 1 });
    const creator_dep = observable({ n: 0 });
    let handle = null;
    let runs = 0;
    repeat(() => {
      creator_dep.n;
      handle ??= detached('child', () => { runs++; src.a; });
    });
    creator_dep.n = 1;
    src.a = 2;
    assert.equal(runs, 2, 'still reacting after its creator reran');
    handle.dispose();
    handle.dispose();
    src.a = 3;
    assert.equal(runs, 2);
  });

  it('takes options and passes independent through', () => {
    const src = observable({ a: 1 });
    const creator_dep = observable({ n: 0 });
    let handle = null;
    let runs = 0;
    repeat(() => {
      creator_dep.n;
      handle ??= detached(() => { runs++; src.a; }, { priority: 1 });
    });
    creator_dep.n = 1;
    src.a = 2;
    assert.equal(runs, 2, 'independent: still reacting after its creator reran');
    handle.dispose();
  });

  it('takes null or undefined options, unnamed or named', () => {
    const src = observable({ a: 1 });
    let runs = 0;
    const handles = [
      detached(() => { runs++; src.a; }, null),
      detached('named', () => { runs++; src.a; }, undefined),
    ];
    assert.equal(runs, 2);
    src.a = 2;
    assert.equal(runs, 4);
    for (const handle of handles) handle.dispose();
    src.a = 3;
    assert.equal(runs, 4);
  });

  it('records what it reads when created with recording paused', () => {
    const src = observable({ a: 1 });
    let runs = 0;
    let handle;
    world.withoutRecording(() => { handle = detached(() => { runs++; src.a; }); });
    src.a = 2;
    assert.equal(runs, 2);
    handle.dispose();
  });

  it('leaves nothing running when its first run throws', () => {
    const src = observable({ a: 1 });
    let runs = 0;
    assert.throws(() => detached(() => { runs++; if (src.a) throw new Error('boom'); }), /boom/);
    src.a = 2;
    assert.equal(runs, 1);
  });

  it('as a prepared value writes its own $name, cuts off an equal deep-frozen result, and leaves it on dispose', () => {
    const doc = observable({ data: deep_freeze({ first: 'Ada', last: 'L', age: 36 }) });
    const prepared = detached('doc.$label', () => {
      doc.$label = deep_freeze({ text: `${doc.data.first} ${doc.data.last}` });
    });
    let reads = 0;
    repeat(() => { reads++; doc.$label; });
    doc.data = deep_freeze({ first: 'Ada', last: 'L', age: 37 });
    assert.equal(reads, 1, 'the prepared value reran and wrote equal content');
    doc.data = deep_freeze({ first: 'Ada', last: 'Lovelace', age: 37 });
    assert.equal(reads, 2);
    assert.equal(doc.$label.text, 'Ada Lovelace');
    prepared.dispose();
    doc.data = deep_freeze({ first: 'Grace', last: 'Hopper', age: 37 });
    assert.equal(doc.$label.text, 'Ada Lovelace', 'disposed: what it wrote stays and no longer follows');
    delete doc.$label;
    assert.equal(reads, 3, 'deleting it, the teardown stage 3 owns, tells its readers');
  });
});

describe('until', () => {
  it('resolves with the first truthy value once what it read changes', async () => {
    const doc = observable({ title: undefined, qty: undefined });
    const pending = until(() => doc.title !== undefined && doc.qty !== undefined && { t: doc.title, q: doc.qty });
    doc.title = 'T';
    doc.qty = 3;
    assert.deepEqual(await pending, { t: 'T', q: 3 });
  });

  it('resolves at once when the predicate already holds, and stops observing', async () => {
    const doc = observable({ n: 7 });
    let gone = 0;
    doc.onRemovedLastObserver = () => { gone++; };
    let checks = 0;
    assert.equal(await until(() => { checks++; return doc.n; }), 7);
    assert.equal(gone, 1, 'its subscription was dropped without waiting for a write');
    doc.n = 8;
    assert.equal(checks, 1);
  });

  it('leaves nothing observing once it resolves', async () => {
    const doc = observable({ ready: false });
    let gone = 0;
    doc.onRemovedLastObserver = () => { gone++; };
    let checks = 0;
    const pending = until(() => { checks++; return doc.ready; });
    doc.ready = true;
    await pending;
    assert.ok(gone >= 1, 'the last observer left');
    const after = checks;
    doc.ready = false;
    doc.ready = true;
    assert.equal(checks, after);
  });

  it('rejects when the predicate throws, and stops observing', async () => {
    const doc = observable({ n: 0 });
    let checks = 0;
    const pending = until(() => { checks++; if (doc.n === 1) throw new Error('bad'); return false; });
    doc.n = 1;
    await assert.rejects(pending, /bad/);
    assert.equal(world.hasObservers(doc, 'n'), false, 'the check that threw observes nothing either');
    doc.n = 2;
    assert.equal(checks, 2);
  });

  it('is not recorded by a repeater that calls it', async () => {
    const doc = observable({ ready: false });
    let runs = 0;
    let pending = null;
    repeat(() => { runs++; pending ??= until(() => doc.ready); });
    doc.ready = true;
    await pending;
    assert.equal(runs, 1);
  });

  it('keeps observing when it is called, or a write is made, with recording paused', async () => {
    const doc = observable({ a: 0 });
    let settled = null;
    world.withoutRecording(() => { until(() => doc.a === 2 && 'two').then((v) => { settled = v; }); });
    world.withoutRecording(() => { doc.a = 1; });
    doc.a = 2;
    await null;
    assert.equal(settled, 'two');
  });
});

describe('reads_of', () => {
  it('lists what it read with recording paused, and leaves the pause in force', () => {
    const doc = observable({ a: 1, b: 2 });
    let runs = 0;
    let reads;
    repeat(() => {
      runs++;
      world.withoutRecording(() => {
        ({ reads } = reads_of(() => doc.a));
        doc.b;
      });
    });
    assert.deepEqual(reads.map((r) => r.key), ['a']);
    doc.b = 3;
    assert.equal(runs, 1);
  });
});
