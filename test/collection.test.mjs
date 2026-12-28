// Gad's collections (gad/collection.mjs) and the apply contracts they rest on
// (gad/doc.mjs): the RFC 7396 patch, membership, acknowledgement of the list,
// combined rows, the held fact, expected versus surprise by agent and by
// answered versions, and a viewer's pointer hold.
import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { world } from '../gad/engine.mjs';
import { Doc, can_act } from '../gad/doc.mjs';
import { Store, ANSWERED_KEPT } from '../gad/store.mjs';
import { merge_patch } from '../gad/wire.mjs';
import { Collection, ACTION_WINDOW_MS, collection_view } from '../gad/collection.mjs';

const { repeat, transaction } = world;

class Card extends Doc { static kind = 'card'; }
class Cards extends Collection { static kind = 'cards'; }

const v = (ver_g, ver_base = 'r1') => ({ ver_base, ver_g });
const ref = (key) => ({ kind: 'card', key });

function store(options = { agent: 'me' }) { return new Store(options).register(Card, Cards); }

// A collection `cards#all` with members `keys`, each with data, applied as one first transaction.
function board(s, keys, ver_g = 1) {
  const list = s.doc('cards', 'all');
  transaction(() => {
    for (const key of keys) s.apply(s.doc('card', key), { data: { title: key.toUpperCase() }, version: v(ver_g) });
    s.apply(list, { data: {}, members: keys.map(ref), version: v(ver_g) });
  });
  return list;
}

// Apply a membership change with the members it adds, in one transaction, as one owner's tx carries them.
function change(s, list, keys, { by, ver_g, added = [], removed = [] }) {
  transaction(() => {
    for (const key of added) s.apply(s.doc('card', key), { data: { title: key.toUpperCase() }, version: v(ver_g), by });
    for (const key of removed) s.apply(s.doc('card', key), { patch: { done: true }, version: v(ver_g), by });
    s.apply(list, { members: keys.map(ref), version: v(ver_g), by });
  });
}

const tags = (shown) => shown.rows.map((r) => `${r.doc.key}:${r.tag}${r.held ? '*' : ''}`);

// A reader that redraws as a draw flush does, and lets go of what it read once disposed.
function drawing(fn) {
  const r = { inv: null, disposed: false };
  const draw = () => { if (!r.disposed) r.inv = world.invalidateOnChange(fn, () => { r.inv.dispose(); queueMicrotask(draw); }); };
  draw();
  r.dispose = () => { r.disposed = true; r.inv.dispose(); };
  return r;
}
const live = (s, ...docs) => { for (const doc of docs) s.set_facts(doc, { subscribed: true, live: true }); };

describe('merge patch (RFC 7396)', () => {
  it('merges objects, deletes on null, replaces anything else, and shares untouched subtrees', () => {
    const base = Object.freeze({ a: 1, b: Object.freeze({ c: 2, d: 3 }), e: Object.freeze([1]), f: Object.freeze({ g: 1 }) });
    const out = merge_patch({ target: base, patch: { a: null, b: { c: 5 }, e: [2], h: { i: null } } });
    assert.deepEqual(out, { b: { c: 5, d: 3 }, e: [2], f: { g: 1 }, h: {} });
    assert.equal(out.f, base.f);
    assert.ok(Object.isFrozen(out) && Object.isFrozen(out.b) && Object.isFrozen(out.e) && Object.isFrozen(out.h));
  });

  it('applies a keyed patch: changed keys merge, removed keys are null, the rest is shared', () => {
    const s = store();
    const doc = s.doc('card', 'k');
    s.apply(doc, { data: { cards: { a: { t: 1 }, b: { t: 2 }, c: { t: 3 } } }, version: v(1) });
    const { b } = doc.data.cards;
    s.apply(doc, { patch: { cards: { a: { t: 9 }, c: null } }, version: v(2) });
    assert.deepEqual(doc.data, { cards: { a: { t: 9 }, b: { t: 2 } } });
    assert.equal(doc.data.cards.b, b);
    assert.equal(doc.doc_old.cards.c.t, 3);
  });
});

describe('membership', () => {
  it('arrives acknowledged and lists its members in order', () => {
    const s = store();
    const list = board(s, ['a', 'b']);
    assert.equal(list.acknowledged, true);
    assert.deepEqual(list.members, [ref('a'), ref('b')]);
    assert.ok(Object.isFrozen(list.members) && Object.isFrozen(list.members[0]));
    assert.equal(list.old_members, undefined);
    assert.deepEqual(tags(list.combined()), ['a:current', 'b:current']);
    assert.deepEqual(list.member_docs.map((d) => d.key), ['a', 'b']);
  });

  it('gives member_docs as undefined before the membership arrives, and empty for a list without members', () => {
    const s = store();
    const list = s.doc('cards', 'all');
    assert.equal(list.member_docs, undefined);
    s.apply(list, { data: {}, members: [], version: v(1) });
    assert.deepEqual(list.member_docs, []);
  });

  it('holds no member a gone list drops when it comes back acknowledged', () => {
    const s = store();
    const list = board(s, ['a', 'b']);
    s.apply(list, { gone: true, version: v(2), by: 'other' });
    s.apply(list, { data: {}, members: [ref('a')], version: v(3), by: 'me' });
    assert.equal(list.acknowledged, true);
    assert.equal(s.doc('card', 'b').held, null);
  });

  it('shows an addition of a member a gone list had listed as new', () => {
    const s = store();
    const list = board(s, ['a']);
    s.apply(list, { gone: true, version: v(2), by: 'other' });
    list.action = () => new Promise(() => {});
    list.add(ref('a'), 'add');
    assert.deepEqual(list.membership().rows.map((r) => `${r.key}:${r.tag}`), ['a:new']);
    assert.deepEqual(tags(list.combined()), ['a:new']);
  });

  it('confirms an addition of a member that a gone list lists again after a data change', () => {
    const s = store();
    const list = board(s, ['a']);
    s.apply(list, { gone: true, version: v(2), by: 'other' });
    list.action = () => new Promise(() => {});
    list.add(ref('a'), 'add');
    s.apply(list, { data: {}, version: v(3), by: 'me' });
    assert.deepEqual(list.new_members, []);
    s.apply(list, { members: [], version: v(4), by: 'me' });
    assert.deepEqual(list.membership().rows, []);
  });

  it("lets go of a removed member when the list's first data arrives acknowledged without members", () => {
    for (const [by, acknowledged] of [['me', true], ['other', false]]) {
      const s = store();
      const list = s.doc('cards', 'all');
      s.apply(list, { members: [ref('a'), ref('b')], version: v(1) });
      s.apply(list, { members: [ref('a')], version: v(2), by: 'other' });
      assert.equal(s.doc('card', 'b').held?.of, list.id);
      s.apply(list, { data: { title: 'L' }, version: v(3), by });
      assert.equal(list.acknowledged, acknowledged);
      assert.deepEqual(tags(list.combined()), acknowledged ? ['a:current'] : ['a:current', 'b:removed']);
      assert.equal(s.doc('card', 'b').held?.of, acknowledged ? undefined : list.id);
    }
  });

  it('takes a membership change with no body and keeps its data', () => {
    const s = store();
    const list = board(s, ['a']);
    const data = list.data;
    change(s, list, ['a', 'b'], { by: 'me', ver_g: 2, added: ['b'] });
    assert.equal(list.data, data);
    assert.deepEqual(list.members.map((m) => m.key), ['a', 'b']);
  });

  it('refuses members on a kind that is not a collection', () => {
    const s = store();
    assert.throws(() => s.apply(s.doc('card', 'a'), { data: {}, members: [] }), /members apply only to a collection/);
  });

  it("refuses a kind that shadows Collection's own names", () => {
    class Bad extends Collection { static kind = 'bad'; static computed = { combined() { return 1; } }; }
    assert.throws(() => new Store().register(Bad), /shadows Collection's own combined/);
  });

  it("refuses a kind that names a value as a field Collection stores", () => {
    class Bad extends Collection { static kind = 'bad_members'; static computed = { members() { return []; } }; }
    assert.throws(() => new Store().register(Bad), /shadows Collection's own members/);
  });

  it('gives a row for every member: one without data is a row whose own state says it is loading or missing', () => {
    const s = store();
    transaction(() => { s.net.link = 'up'; });
    const list = s.doc('cards', 'all');
    assert.equal(list.combined(), undefined, 'before the membership arrives');
    s.apply(list, { members: [ref('a'), ref('b')], version: v(1) });
    s.apply(s.doc('card', 'a'), { data: { title: 'A' }, version: v(1) });
    const b = s.doc('card', 'b');
    const rows = () => list.combined().rows.map((r) => [r.doc.key, r.tag, r.doc.data?.title, r.doc.state]);
    assert.deepEqual(rows(), [['a', 'current', 'A', 'normal'], ['b', 'current', undefined, 'initiating']], 'one row without data hides no other');
    s.set_facts(b, { subscribed: true });
    assert.deepEqual(rows()[1], ['b', 'current', undefined, 'loading']);
    assert.equal(list.state, 'normal', 'the list is loaded once its membership is');
    s.set_facts(b, { error: { class: 'not_found', why: 'no card b' } });
    assert.deepEqual(rows()[1], ['b', 'current', undefined, 'missing'], 'a member no source has ends as missing');
    s.apply(b, { data: { title: 'B' }, version: v(2) });
    assert.deepEqual(rows(), [['a', 'current', 'A', 'normal'], ['b', 'current', 'B', 'normal']], 'and arrives when its owner makes it');
  });

  it('draws a loading row in place: its data arrives in the same row, and a hold adopts it', () => {
    const s = store();
    const list = s.doc('cards', 'all');
    s.apply(list, { data: {}, members: [ref('a'), ref('b')], version: v(1) });
    s.apply(s.doc('card', 'a'), { data: { title: 'A' }, version: v(1) });
    const viewer = list.viewer();
    const seen = [];
    const reader = repeat(() => { seen.push(list.combined(viewer).rows.map((r) => r.doc.data?.title ?? '…').join()); });
    viewer.hold();
    const adopted = list.combined(viewer);
    assert.deepEqual([adopted.rows.map((r) => r.doc.key), adopted.held], [['a', 'b'], 0], 'the loading row is adopted with the others');
    s.apply(s.doc('card', 'b'), { data: { title: 'B' }, version: v(1) });
    reader.dispose();
    viewer.dispose();
    assert.deepEqual(seen.filter((f, i) => f !== seen[i - 1]), ['A,…', 'A,B']);
  });

  it('holds the list and every member for a reader of row ids or of member_docs alone', async () => {
    const log = [];
    const source = { sub: (doc) => log.push(`sub ${doc.id}`), unsub: (doc) => log.push(`unsub ${doc.id}`) };
    const s = new Store({ agent: 'me', source, max_idle: 0 }).register(Card, Cards);
    const flushed = () => new Promise((r) => setTimeout(r, 5)); // the release checks run after the flush
    let ids;
    const reader = drawing(() => { ids = s.doc('cards', 'all').combined()?.rows.map((r) => r.id); });
    transaction(() => {
      s.apply(s.peek('cards', 'all'), { data: {}, members: [ref('a'), ref('b')], version: v(1) });
      s.apply(s.peek('card', 'a'), { data: { title: 'A' }, version: v(1) });
    });
    await flushed();
    assert.deepEqual(ids, ['card#a', 'card#b']);
    assert.deepEqual(log, ['sub cards#all', 'sub card#a', 'sub card#b'], 'nothing is released while it reads, the row without data included');
    reader.dispose();
    await flushed();
    assert.deepEqual(log.slice(3).sort(), ['unsub card#a', 'unsub card#b', 'unsub cards#all']);
    let keys;
    const other = drawing(() => { keys = s.doc('cards', 'all').member_docs?.map((d) => d.key); });
    await flushed();
    assert.deepEqual([keys, log.slice(6).filter((l) => l.endsWith('cards#all'))], [['a', 'b'], ['sub cards#all']], 'member_docs holds the list');
    other.dispose();
  });

  it('shows an added member and its data in one transaction to a reader', () => {
    const s = store();
    const list = board(s, ['a']);
    const seen = [];
    const reader = repeat(() => { const shown = list.combined(); seen.push(shown && shown.rows.map((r) => r.doc.data.title)); });
    change(s, list, ['a', 'b'], { by: 'me', ver_g: 2, added: ['b'] });
    change(s, list, ['b'], { by: 'me', ver_g: 3, removed: ['a'] });
    reader.dispose();
    assert.deepEqual(seen, [['A'], ['A', 'B'], ['B']]);
  });
});

describe('acknowledgement of the list', () => {
  it("applies the reader's own additions and removals at once", () => {
    const s = store();
    const list = board(s, ['a', 'b']);
    change(s, list, ['a', 'c'], { by: 'me', ver_g: 2, added: ['c'], removed: ['b'] });
    assert.equal(list.acknowledged, true);
    assert.deepEqual(tags(list.combined()), ['a:current', 'c:current']);
  });

  it("tags another agent's additions, removals and changes, keeping removed rows in place", () => {
    const s = store();
    const list = board(s, ['a', 'b', 'c']);
    change(s, list, ['a', 'c', 'd'], { by: 'ann', ver_g: 2, added: ['d'], removed: ['b'] });
    s.apply(s.doc('card', 'c'), { patch: { title: 'C2' }, version: v(3), by: 'ann' });
    assert.equal(list.acknowledged, false);
    assert.equal(list.state, 'changed');
    assert.deepEqual(tags(list.combined()), ['a:current', 'b:removed', 'c:changed', 'd:added']);
    list.acknowledge();
    assert.deepEqual(tags(list.combined()), ['a:current', 'c:changed', 'd:current']);
    s.doc('card', 'c').acknowledge();
    assert.deepEqual(tags(list.combined()), ['a:current', 'c:current', 'd:current']);
  });

  it('keeps the accepted list across several surprises until acknowledged', () => {
    const s = store();
    const list = board(s, ['a', 'b']);
    change(s, list, ['a', 'b', 'c'], { by: 'ann', ver_g: 2, added: ['c'] });
    change(s, list, ['a', 'c'], { by: 'bob', ver_g: 3, removed: ['b'] });
    assert.deepEqual(list.old_members.map((m) => m.key), ['a', 'b']);
    assert.deepEqual(tags(list.combined()), ['a:current', 'b:removed', 'c:added']);
    list.acknowledge();
    change(s, list, ['c'], { by: 'ann', ver_g: 4, removed: ['a'] });
    assert.deepEqual(list.old_members.map((m) => m.key), ['a', 'c']);
    assert.deepEqual(tags(list.combined()), ['a:removed', 'c:current']);
  });

  it('is not changed once another agent restores the accepted list, though still unacknowledged', () => {
    const s = store();
    const list = board(s, ['a', 'b']);
    change(s, list, ['a'], { by: 'ann', ver_g: 2 });
    assert.equal(list.state, 'changed');
    change(s, list, ['a', 'b'], { by: 'ann', ver_g: 3 });
    assert.equal(list.acknowledged, false);
    assert.equal(list.state, 'normal');
    assert.deepEqual(tags(list.combined()), ['a:current', 'b:current']);
  });

  it('keeps a removed row when the first list came as a surprise after the data', () => {
    const s = store();
    const list = s.doc('cards', 'all');
    s.apply(list, { data: {}, version: v(1) });
    change(s, list, ['a', 'b'], { by: 'ann', ver_g: 2, added: ['a', 'b'] });
    assert.equal(list.acknowledged, false);
    assert.deepEqual(tags(list.combined()), ['a:current', 'b:current']);
    change(s, list, ['b'], { by: 'ann', ver_g: 3, removed: ['a'] });
    assert.equal(list.old_members, undefined);
    assert.equal(list.state, 'changed');
    assert.deepEqual(tags(list.combined()), ['a:removed', 'b:current']);
  });

  it("moves the accepted list past the reader's own removal when a surprise brings no members", () => {
    for (const surprise of [{}, { patch: { title: 'X' } }]) {
      const s = store();
      const list = board(s, ['a', 'b', 'c']);
      change(s, list, ['a', 'c'], { by: 'me', ver_g: 2, removed: ['b'] });
      s.apply(list, { ...surprise, version: v(3), by: 'ann' });
      assert.equal(list.acknowledged, false);
      assert.deepEqual(tags(list.combined()), ['a:current', 'c:current']);
      assert.equal(s.doc('card', 'b').held, null);
      const viewer = list.viewer();
      viewer.hold();
      assert.equal(list.combined(viewer).held, 0);
      viewer.dispose();
      // A surprise that does remove a member still shows and holds it.
      change(s, list, ['c'], { by: 'ann', ver_g: 4 });
      assert.deepEqual(tags(list.combined()), ['a:removed', 'c:current']);
      assert.equal(s.doc('card', 'a').held?.of, 'cards#all');
    }
  });

  it('counts another tab of the same user as the same agent', () => {
    const s = store({ agent: 'user:ann' });
    const list = board(s, ['a']);
    change(s, list, ['a', 'b'], { by: 'user:ann', ver_g: 2, added: ['b'] });
    assert.equal(list.acknowledged, true);
    assert.deepEqual(tags(list.combined()), ['a:current', 'b:current']);
  });
});

describe('the held fact', () => {
  it('stops actions on a member a surprise removed while the row still shows, until acknowledged', () => {
    const s = store();
    const list = board(s, ['a', 'b']);
    const b = s.doc('card', 'b');
    live(s, b);
    assert.equal(can_act(b), '');
    change(s, list, ['a'], { by: 'ann', ver_g: 2, removed: ['b'] });
    assert.deepEqual(b.held, { why: 'it was removed from cards#all', of: 'cards#all' });
    assert.equal(can_act(b), 'it was removed from cards#all');
    list.acknowledge();
    assert.equal(b.held, null);
    assert.equal(can_act(b), '');
  });

  it('clears the fact when the member rejoins, and writes none for an own removal', () => {
    const s = store();
    const list = board(s, ['a', 'b']);
    const b = s.doc('card', 'b');
    change(s, list, ['a'], { by: 'ann', ver_g: 2, removed: ['b'] });
    change(s, list, ['a', 'b'], { by: 'ann', ver_g: 3 });
    assert.equal(b.held, null);
    list.acknowledge();
    change(s, list, ['a'], { by: 'me', ver_g: 4, removed: ['b'] });
    assert.equal(b.held, null);
  });

  it('passes over a removed member of a kind the store has not registered', () => {
    const s = store();
    const list = s.doc('cards', 'all');
    s.apply(list, { data: {}, members: [ref('a'), { kind: 'ghost', key: 'g' }], version: v(1) });
    s.apply(list, { members: [], version: v(2), by: 'ann' });
    assert.equal(s.doc('card', 'a').held?.of, 'cards#all');
    assert.equal(s.docs.has('ghost#g'), false);
    list.acknowledge();
    assert.equal(list.acknowledged, true);
    assert.equal(s.doc('card', 'a').held, null);
    assert.deepEqual(list.membership().rows, []);
  });

  it('gives no rows with docs while a row is of a kind the store has not registered', () => {
    const s = store();
    const list = s.doc('cards', 'all');
    s.apply(list, { data: {}, members: [ref('a'), { kind: 'ghost', key: 'g' }], version: v(1) });
    assert.throws(() => list.combined(), /kind ghost is not registered/);
    assert.deepEqual(list.membership().rows.map((r) => r.id), ['card#a', 'ghost#g']);
    s.apply(list, { members: [ref('a')], version: v(2), by: 'ann' });
    assert.throws(() => list.combined(), /kind ghost is not registered/, 'the removed row still shows');
    list.acknowledge();
    assert.deepEqual(tags(list.combined()), ['a:current']);
  });

  it('hands the fact to another list that still shows the removal when its writer is acknowledged', () => {
    const s = store();
    const first = s.doc('cards', 'first');
    const next = s.doc('cards', 'next');
    for (const list of [first, next]) s.apply(list, { data: {}, members: [ref('a')], version: v(1) });
    const a = s.doc('card', 'a');
    s.apply(a, { data: {}, version: v(1) });
    live(s, a);
    s.apply(first, { members: [], version: v(2), by: 'ann' });
    s.apply(next, { members: [], version: v(3), by: 'ann' });
    next.acknowledge();
    assert.equal(can_act(a), 'it was removed from cards#first');
    first.acknowledge();
    assert.equal(can_act(a), '');
  });

  it('leaves a fact another collection wrote', () => {
    const s = store();
    const list = board(s, ['a', 'b']);
    const b = s.doc('card', 'b');
    change(s, list, ['a'], { by: 'ann', ver_g: 2, removed: ['b'] });
    s.set_facts(b, { held: { why: 'other', of: 'cards#other' } });
    list.acknowledge();
    assert.equal(b.held.of, 'cards#other');
  });
});

describe('expected or surprise by answered versions', () => {
  function acting_store() {
    const answers = [];
    const source = {
      sub() {}, unsub() {}, read() {},
      method: () => new Promise((resolve) => answers.push(resolve)),
    };
    const s = store({ agent: 'me', source });
    return { s, answers };
  }

  it('takes a change at a version an action was answered with as expected', async () => {
    const { s, answers } = acting_store();
    const list = board(s, ['a']);
    live(s, list);
    const done = list.action('add', { title: 'B' });
    await Promise.resolve();
    answers[0]({ result: 'ok', versions: [{ owner: 'source:r1', ...v(2) }] });
    await Promise.resolve(); await Promise.resolve();
    change(s, list, ['a', 'b'], { by: 'source:r1', ver_g: 2, added: ['b'] });
    assert.equal(list.acknowledged, true);
    assert.deepEqual(tags(list.combined()), ['a:current', 'b:current']);
    await done;
  });

  it('acknowledges again when the answer arrives after the change it caused', async () => {
    const { s, answers } = acting_store();
    const list = board(s, ['a', 'b']);
    live(s, list, s.doc('card', 'b'));
    const done = list.action('remove', { key: 'b' });
    await Promise.resolve();
    change(s, list, ['a'], { by: 'source:r1', ver_g: 2, removed: ['b'] });
    assert.equal(list.acknowledged, false);
    assert.equal(s.doc('card', 'b').held?.of, 'cards#all');
    answers[0]({ result: 'ok', versions: [{ owner: 'source:r1', ...v(2) }] });
    await Promise.resolve(); await Promise.resolve();
    assert.equal(list.acknowledged, true);
    assert.equal(s.doc('card', 'b').held, null);
    assert.deepEqual(tags(list.combined()), ['a:current']);
    s.apply(list, { data: {}, version: v(3) });
    await done;
  });

  it('stays unacknowledged when another surprise came besides the answered one', async () => {
    const { s, answers } = acting_store();
    const list = board(s, ['a']);
    live(s, list);
    const done = list.action('add', {});
    await Promise.resolve();
    change(s, list, ['a', 'b'], { by: 'source:r1', ver_g: 2, added: ['b'] });
    change(s, list, ['a', 'b', 'c'], { by: 'ann', ver_g: 3, added: ['c'] });
    answers[0]({ result: 'ok', versions: [v(2)] });
    await Promise.resolve(); await Promise.resolve();
    assert.equal(list.acknowledged, false);
    s.apply(list, { data: {}, version: v(4) });
    await done;
  });

  it(`remembers the last ${ANSWERED_KEPT} answered versions`, () => {
    const s = store();
    s.answer_versions(Array.from({ length: ANSWERED_KEPT + 1 }, (_, i) => v(i)));
    assert.equal(s.answered.size, ANSWERED_KEPT);
    assert.equal(s.answered.has('r1:0'), false);
    assert.equal(s.answered.has(`r1:${ANSWERED_KEPT}`), true);
  });
});

describe("a viewer's pointer hold", () => {
  afterEach(() => mock.timers.reset());

  it('adopts the first rows shown during a hold that began before membership arrived', () => {
    const s = store();
    const list = s.doc('cards', 'all');
    const viewer = list.viewer();
    viewer.hold();
    assert.equal(list.combined(viewer), undefined);
    change(s, list, ['a', 'b'], { by: 'me', ver_g: 1, added: ['a', 'b'] });
    assert.deepEqual(tags(list.combined(viewer)), ['a:current', 'b:current']);
    change(s, list, ['b', 'a', 'c'], { by: 'me', ver_g: 2, added: ['c'] });
    assert.deepEqual(tags(list.combined(viewer)), ['a:current', 'b:current']);
    viewer.release();
    assert.deepEqual(tags(list.combined(viewer)), ['b:current', 'a:current', 'c:current']);
    viewer.dispose();
  });

  it('keeps the adopted rows and order while holding and counts what waits', () => {
    const s = store();
    const list = board(s, ['a', 'b', 'c']);
    const viewer = list.viewer();
    viewer.hold();
    change(s, list, ['c', 'a', 'd'], { by: 'me', ver_g: 2, added: ['d'], removed: ['b'] });
    s.apply(s.doc('card', 'a'), { patch: { title: 'A2' }, version: v(3), by: 'me' });
    const held = list.combined(viewer);
    assert.deepEqual(tags(held), ['a:current', 'b:removed*', 'c:current']);
    assert.equal(held.rows[0].doc.data.title, 'A2');
    assert.equal(held.held, 4); // d arrived, b left, a and c moved
    viewer.release();
    assert.deepEqual(tags(list.combined(viewer)), ['c:current', 'a:current', 'd:current']);
    assert.equal(list.combined(viewer).held, 0);
  });

  it('holds a surprise on top of acknowledgement: the added row waits, the removed one stays', () => {
    const s = store();
    const list = board(s, ['a', 'b']);
    const viewer = list.viewer();
    viewer.hold();
    change(s, list, ['b', 'c'], { by: 'ann', ver_g: 2, added: ['c'], removed: ['a'] });
    assert.deepEqual(tags(list.combined(viewer)), ['a:removed*', 'b:current']);
    assert.equal(list.combined(viewer).held, 2);
    viewer.release();
    assert.deepEqual(tags(list.combined(viewer)), ['a:removed', 'b:current', 'c:added']);
  });

  it('redraws a reader of combined(viewer) when the hold changes', () => {
    const s = store();
    const list = board(s, ['a']);
    const viewer = list.viewer();
    const seen = [];
    const reader = repeat(() => { seen.push(list.combined(viewer).held); });
    viewer.hold();
    change(s, list, ['a', 'b'], { by: 'me', ver_g: 2, added: ['b'] });
    viewer.release();
    reader.dispose();
    assert.deepEqual(seen.filter((n, i) => i === 0 || n !== seen[i - 1]), [0, 1, 0]);
  });

  it('shows changes during the action window, then holds again what shows', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const s = store();
    const list = board(s, ['a']);
    const viewer = list.viewer();
    viewer.hold();
    viewer.mark_action();
    change(s, list, ['a', 'b'], { by: 'me', ver_g: 2, added: ['b'] });
    assert.deepEqual(tags(list.combined(viewer)), ['a:current', 'b:current']);
    mock.timers.tick(ACTION_WINDOW_MS);
    change(s, list, ['a', 'b', 'c'], { by: 'me', ver_g: 3, added: ['c'] });
    assert.deepEqual(tags(list.combined(viewer)), ['a:current', 'b:current']);
    assert.equal(list.combined(viewer).held, 1);
    viewer.dispose();
  });

  it('keeps showing changes when the pointer or focus enters again during the action window', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const s = store();
    const list = board(s, ['a']);
    const viewer = list.viewer();
    viewer.hold();
    viewer.mark_action();
    viewer.hold();
    change(s, list, ['a', 'b'], { by: 'me', ver_g: 2, added: ['b'] });
    assert.deepEqual(tags(list.combined(viewer)), ['a:current', 'b:current']);
    assert.equal(list.combined(viewer).held, 0);
    mock.timers.tick(ACTION_WINDOW_MS);
    change(s, list, ['a', 'b', 'c'], { by: 'me', ver_g: 3, added: ['c'] });
    assert.equal(list.combined(viewer).held, 1);
    viewer.dispose();
  });

  it('does not hold again after the action window when the reader left during it', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const s = store();
    const list = board(s, ['a']);
    const viewer = list.viewer();
    viewer.hold();
    viewer.mark_action();
    viewer.release();
    mock.timers.tick(ACTION_WINDOW_MS);
    change(s, list, ['a', 'b'], { by: 'me', ver_g: 2, added: ['b'] });
    assert.deepEqual(tags(list.combined(viewer)), ['a:current', 'b:current']);
    assert.equal(list.combined(viewer).held, 0);
    viewer.dispose();
  });

  it('counts the action window from the last action', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const s = store();
    const list = board(s, ['a']);
    const viewer = list.viewer();
    viewer.hold();
    viewer.mark_action();
    mock.timers.tick(ACTION_WINDOW_MS / 2);
    viewer.mark_action();
    mock.timers.tick(ACTION_WINDOW_MS * 3 / 4);
    change(s, list, ['a', 'b'], { by: 'me', ver_g: 2, added: ['b'] });
    assert.deepEqual(tags(list.combined(viewer)), ['a:current', 'b:current']);
    viewer.dispose();
  });

  it('adopts nothing before the list is readable', () => {
    const s = store();
    const list = s.doc('cards', 'all');
    const viewer = list.viewer();
    viewer.hold();
    s.apply(list, { data: {}, members: [ref('a'), ref('b')], version: v(1) });
    const shown = list.combined(viewer);
    assert.deepEqual([tags(shown), shown.held], [['a:current', 'b:current'], 0]);
  });
});

describe("the reader's own addition", () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const turn = async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); };
  function acting_store() {
    const calls = [];
    const source = {
      sub() {}, unsub() {}, read() {},
      method: (doc, name, params) => new Promise((resolve, reject) => calls.push({ doc, name, params, resolve, reject })),
    };
    return { s: store({ agent: 'me', source }), calls };
  }
  const card = (s, key) => { const doc = s.doc('card', key); s.apply(doc, { data: { title: key.toUpperCase() }, version: v(1) }); return doc; };

  function removed_card() {
    const { s, calls } = acting_store();
    const list = board(s, ['b']);
    const b = s.doc('card', 'b');
    live(s, list, b);
    change(s, list, [], { by: 'ann', ver_g: 2 });
    assert.equal(can_act(b), 'it was removed from cards#all');
    return { s, calls, list, b };
  }

  it('keeps a re-added card actionable through another membership update and confirmation', async () => {
    const { s, calls, list, b } = removed_card();
    const done = list.add(b, 'add');
    assert.equal(can_act(b), '');
    change(s, list, [], { by: 'ann', ver_g: 3 });
    assert.equal(can_act(b), '');
    change(s, list, ['b'], { by: 'me', ver_g: 4 });
    await turn();
    calls[0].resolve({ result: 'ok', versions: [] });
    await done;
    assert.deepEqual(tags(list.combined()), ['b:current']);
    assert.equal(can_act(b), '');
  });

  it('holds a removed card again only when the last pending re-add expires', async () => {
    const { calls, list, b } = removed_card();
    const first = list.add(b, 'add', {}, { deadline: 20 });
    const second = assert.rejects(list.add(b, 'add'), { class: 'denied' });
    await turn();
    calls[1].reject({ class: 'denied', why: 'duplicate' });
    await second;
    assert.equal(can_act(b), '');
    calls[0].resolve({ result: 'ok', versions: [] });
    await first;
    assert.equal(can_act(b), '');
    await sleep(30);
    assert.deepEqual(tags(list.combined()), ['b:removed']);
    assert.equal(can_act(b), 'it was removed from cards#all');
  });

  it('respects another list’s hold and an acknowledgement during a refused re-add', async () => {
    const { s, calls, list, b } = removed_card();
    const other = s.doc('cards', 'other');
    s.apply(other, { data: {}, members: [ref('b')], version: v(1) });
    change(s, other, [], { by: 'ann', ver_g: 2 });
    const done = assert.rejects(list.add(b, 'add'), { class: 'denied' });
    assert.equal(can_act(b), 'it was removed from cards#other');
    other.acknowledge();
    assert.equal(can_act(b), '');
    list.acknowledge();
    await turn();
    calls[0].reject({ class: 'denied', why: 'test' });
    await done;
    assert.equal(can_act(b), '');
  });

  it('shows an addition while the list loads, on a ready via doc, and as one row once the list arrives', async () => {
    const { s, calls } = acting_store();
    const via = s.doc('card', 'form');
    s.apply(via, { data: {}, version: v(1) });
    live(s, via);
    const list = s.doc('cards', 'all');
    const viewer = list.viewer();
    viewer.hold();
    list.add(ref('a'), 'create', {}, { via });
    assert.deepEqual(tags(list.combined(viewer)), ['a:new']);
    assert.deepEqual(list.membership().rows.map((r) => r.tag), ['new']);
    assert.equal(list.members, undefined);
    assert.notEqual(list.state, 'normal', 'the list still reads as loading');
    await turn();
    assert.equal(calls[0].doc, via);
    s.apply(list, { data: {}, members: [ref('b'), ref('a')], version: v(1) });
    assert.deepEqual(tags(list.combined(viewer)), ['b:current', 'a:current'], 'the hold taken while loading dropped no member');
    calls[0].resolve({ result: 'ok', versions: [] });
    await turn();
    viewer.dispose();
  });

  it('shows the row at once tagged new, and as the stored member once the membership lists it', async () => {
    const { s, calls } = acting_store();
    const list = board(s, ['a']);
    live(s, list);
    const b = card(s, 'b');
    const done = list.add(b, 'add', { key: 'b' });
    assert.deepEqual(list.new_members, [ref('b')]);
    assert.deepEqual(tags(list.combined()), ['a:current', 'b:new']);
    await turn();
    assert.deepEqual([calls[0].doc, calls[0].name, calls[0].params], [list, 'add', { key: 'b' }]);
    s.apply(list, { members: [ref('b'), ref('a')], version: v(2), by: 'me' });
    assert.deepEqual(list.new_members, []);
    assert.deepEqual(tags(list.combined()), ['b:current', 'a:current'], 'one row, where the source put it');
    calls[0].resolve({ result: 'ok', versions: [{ owner: 'source:r1', ...v(2) }] });
    await turn();
    s.apply(list, { data: {}, version: v(3) });
    await done;
    assert.equal(list.error, null);
  });

  it('adds nothing to the new list for a member the list already holds', async () => {
    const { s, calls } = acting_store();
    const list = board(s, ['a']);
    live(s, list);
    const done = list.add(ref('a'), 'add', { key: 'a' });
    assert.deepEqual(tags(list.combined()), ['a:current']);
    await turn();
    calls[0].resolve({ result: 'ok', versions: [] });
    await done;
  });

  it("keeps the row when the action ran on another owner's doc and its answer has no version of the list", async () => {
    const { s, calls } = acting_store();
    const list = board(s, ['a']);
    const x = card(s, 'x');
    live(s, list, x);
    const done = list.add(x, 'join', { list: 'all' }, { via: x });
    await turn();
    assert.equal(calls[0].doc, x);
    calls[0].resolve({ result: 'ok', versions: [{ owner: 'depot:n1', ver_base: 'n1', ver_g: 7 }] });
    await turn();
    s.apply(x, { patch: { listed: true }, version: v(2), by: 'me' });
    await done;
    assert.deepEqual(x.jobs, {}, 'the job has settled');
    assert.deepEqual(tags(list.combined()), ['a:current', 'x:new'], 'and the row waits for the list');
    s.apply(list, { members: [ref('a'), ref('x')], version: v(5), by: 'me' });
    assert.deepEqual(tags(list.combined()), ['a:current', 'x:current']);
    assert.equal(list.error, null);
  });

  it('takes the row away when the source refuses the add, the error on the acted doc', async () => {
    const { s, calls } = acting_store();
    const list = board(s, ['a']);
    live(s, list);
    const done = list.add(card(s, 'b'), 'add', { key: 'b' });
    await turn();
    calls[0].reject({ class: 'denied', why: 'not yours' });
    await assert.rejects(done, { class: 'denied' });
    assert.deepEqual(list.new_members, []);
    assert.deepEqual(tags(list.combined()), ['a:current']);
    assert.equal(list.error.why, 'not yours');
  });

  it('takes the row away with an error on the list when an answered add never shows in it', async () => {
    const { s, calls } = acting_store();
    const list = board(s, ['a']);
    live(s, list);
    const done = list.add(card(s, 'b'), 'add', { key: 'b' }, { deadline: 20 });
    await turn();
    calls[0].resolve({ result: 'ok', versions: [] });
    await done;
    assert.deepEqual(tags(list.combined()), ['a:current', 'b:new']);
    await sleep(30);
    assert.deepEqual(tags(list.combined()), ['a:current']);
    assert.deepEqual({ ...list.error }, { class: 'transient', why: 'addition not seen in 0 s', from: 'action' });
  });

  it('clears the unseen-add error on the success of a job sent after it, not of an older one', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { s, calls } = acting_store();
    const list = board(s, ['a']);
    live(s, list);
    const older = list.action('rename');
    await turn();
    calls[0].resolve({ result: 'ok', versions: [{ owner: 'source:r1', ...v(2) }] });
    const done = list.add(card(s, 'b'), 'add', { key: 'b' }, { deadline: 20 });
    await turn();
    calls[1].resolve({ result: 'ok', versions: [] });
    await done;
    t.mock.timers.tick(20);
    assert.equal(list.error.why, 'addition not seen in 0 s');
    s.apply(list, { patch: { name: 'x' }, version: v(2), by: 'me' });
    await older;
    assert.equal(list.error.why, 'addition not seen in 0 s');
    const newer = list.action('touch');
    await turn();
    calls[2].resolve({ result: 'ok', versions: [] });
    await newer;
    assert.equal(list.error, null);
  });

  it('keeps the read error on the list when an answered add never shows in it', async () => {
    const { s, calls } = acting_store();
    const list = board(s, ['a']);
    live(s, list);
    const done = list.add(card(s, 'b'), 'add', { key: 'b' }, { deadline: 20 });
    await turn();
    calls[0].resolve({ result: 'ok', versions: [] });
    await done;
    const error = { class: 'denied', why: 'not yours', from: 'read' };
    s.set_facts(list, { error });
    await sleep(30);
    assert.deepEqual(list.new_members, []);
    assert.deepEqual({ ...list.error }, error);
  });

  it('takes no error and keeps the row of an answered add the list shows before its deadline', async () => {
    const { s, calls } = acting_store();
    const list = board(s, ['a']);
    live(s, list);
    const done = list.add(card(s, 'b'), 'add', { key: 'b' }, { deadline: 20 });
    await turn();
    calls[0].resolve({ result: 'ok', versions: [] });
    await done;
    s.apply(list, { members: [ref('a'), ref('b')], version: v(2), by: 'me' });
    await sleep(30);
    assert.deepEqual(tags(list.combined()), ['a:current', 'b:current']);
    assert.equal(list.error, null);
  });

  it('keeps the other additions new, with their refusal and deadline, when the list shows one of them', async () => {
    const { s, calls } = acting_store();
    const list = board(s, ['a']);
    live(s, list);
    const listed = list.add(card(s, 'b'), 'add', { key: 'b' });
    const answered = list.add(card(s, 'c'), 'add', { key: 'c' }, { deadline: 20 });
    const refused = assert.rejects(list.add(card(s, 'd'), 'add', { key: 'd' }), { class: 'denied' });
    await turn();
    calls[1].resolve({ result: 'ok', versions: [] });
    await answered;
    s.apply(list, { members: [ref('a'), ref('b')], version: v(2), by: 'me' });
    assert.deepEqual(tags(list.combined()), ['a:current', 'b:current', 'c:new', 'd:new']);
    calls[0].resolve({ result: 'ok', versions: [] });
    await listed;
    calls[2].reject({ class: 'denied', why: 'not yours' });
    await refused;
    assert.deepEqual(tags(list.combined()), ['a:current', 'b:current', 'c:new']);
    await sleep(30);
    assert.deepEqual(tags(list.combined()), ['a:current', 'b:current']);
    assert.equal(list.error.class, 'transient');
  });

  it('stops the deadline of an answered add while the member is added again', async () => {
    const { s, calls } = acting_store();
    const list = board(s, ['a']);
    live(s, list);
    const b = card(s, 'b');
    const first = list.add(b, 'add', { key: 'b' }, { deadline: 20 });
    await turn();
    calls[0].resolve({ result: 'ok', versions: [] });
    await first;
    const second = list.add(b, 'add', { key: 'b' }, { deadline: 20 });
    const refused = assert.rejects(second, { class: 'denied' });
    await sleep(30);
    assert.deepEqual(tags(list.combined()), ['a:current', 'b:new']);
    assert.equal(list.error, null);
    calls[1].reject({ class: 'denied', why: 'duplicate' });
    await refused;
    await turn();
    assert.deepEqual(tags(list.combined()), ['a:current', 'b:new']);
    await sleep(30);
    assert.deepEqual(tags(list.combined()), ['a:current']);
    assert.equal(list.error.class, 'transient');
  });

  it("holds the doc of the reader's own new row for a reader of combined()", async () => {
    const log = [];
    let refuse;
    const method = () => new Promise((resolve, reject) => { refuse = reject; });
    const source = { sub: (doc) => log.push(`sub ${doc.id}`), unsub: (doc) => log.push(`unsub ${doc.id}`), method };
    const s = new Store({ agent: 'me', source, max_idle: 0 }).register(Card, Cards);
    const list = s.doc('cards', 'all');
    let ids;
    const reader = drawing(() => { ids = s.doc('cards', 'all').combined()?.rows.map((r) => r.id); });
    s.apply(s.peek('cards', 'all'), { data: {}, members: [], version: v(1) });
    live(s, list);
    await sleep(5);
    const refused = assert.rejects(list.add(ref('c'), 'add', { key: 'c' }), { class: 'denied' });
    await sleep(5);
    assert.deepEqual(ids, ['card#c']);
    assert.deepEqual(log.filter((l) => l.endsWith('card#c')), ['sub card#c']);
    reader.dispose();
    refuse({ class: 'denied', why: 'test' });
    await refused;
  });

  it('keeps the row of an answered add whose deadline is over the timer maximum', async () => {
    const { s, calls } = acting_store();
    const list = board(s, ['a']);
    live(s, list);
    const done = list.add(card(s, 'b'), 'add', { key: 'b' }, { deadline: Infinity });
    await turn();
    calls[0].resolve({ result: 'ok', versions: [] });
    await done;
    await sleep(30);
    assert.deepEqual(tags(list.combined()), ['a:current', 'b:new']);
    assert.equal(list.error, null);
    // Listing the member clears the wait, so no timer outlives the test.
    s.apply(list, { members: [ref('a'), ref('b')], version: v(2), by: 'me' });
  });

  for (const order of [[0, 1], [1, 0]]) {
    it(`keeps an accepted addition when a second add of it is refused, answers in order ${order}`, async () => {
      const { s, calls } = acting_store();
      const list = board(s, ['a']);
      live(s, list);
      const b = card(s, 'b');
      const first = list.add(b, 'add', { key: 'b' }, { deadline: 20 });
      const second = list.add(b, 'add', { key: 'b' }, { deadline: 20 });
      const refused = assert.rejects(second, { class: 'denied' });
      await turn();
      const answer = [() => calls[0].resolve({ result: 'ok', versions: [] }), () => calls[1].reject({ class: 'denied', why: 'duplicate' })];
      for (const i of order) {
        answer[i]();
        await turn();
      }
      await first;
      await refused;
      assert.deepEqual(tags(list.combined()), ['a:current', 'b:new']);
      await sleep(30);
      assert.deepEqual(tags(list.combined()), ['a:current']);
      assert.equal(list.error.class, 'transient');
    });
  }

  it('shows the row in the action window of a holding viewer and keeps its place when confirmed', async () => {
    const { s, calls } = acting_store();
    const list = board(s, ['a', 'c']);
    live(s, list);
    const viewer = list.viewer();
    viewer.hold();
    viewer.mark_action();
    const done = list.add(card(s, 'b'), 'add', { key: 'b' });
    assert.deepEqual(tags(list.combined(viewer)), ['a:current', 'c:current', 'b:new']);
    await turn();
    s.apply(list, { members: [ref('a'), ref('c'), ref('b')], version: v(2), by: 'me' });
    assert.deepEqual(tags(list.combined(viewer)), ['a:current', 'c:current', 'b:current']);
    calls[0].resolve({ result: 'ok', versions: [] });
    await done;
    viewer.dispose();
  });
});

describe('membership rows', () => {
  const keys = (shown) => shown.rows.map((r) => `${r.key}:${r.tag}${r.held ? '*' : ''}`);

  it('gives one row, tagged new, for a removed member the reader adds again', async () => {
    let refuse;
    const source = { sub() {}, unsub() {}, read() {}, method: () => new Promise((resolve, reject) => { refuse = reject; }) };
    const s = store({ agent: 'me', source });
    const list = board(s, ['a', 'b']);
    live(s, list);
    change(s, list, ['a'], { by: 'ann', ver_g: 2, removed: ['b'] });
    const view = collection_view(s, 'cards', ['all']);
    const b = s.doc('card', 'b');
    live(s, b);
    const done = list.add(ref('b'), 'add', { key: 'b' });
    assert.equal(can_act(b), '');
    assert.deepEqual(keys(list.membership()), ['a:current', 'b:new']);
    assert.deepEqual(keys(view.combined()), ['a:current', 'b:new']);
    view.dispose();
    assert.equal(can_act(b), '');
    await Promise.resolve();
    refuse({ class: 'denied', why: 'test' });
    await assert.rejects(done, { class: 'denied' });
    assert.deepEqual(keys(list.membership()), ['a:current', 'b:removed']);
    assert.equal(can_act(b), 'it was removed from cards#all');
  });

  it('holds a removed member whose doc the store did not have yet', () => {
    const s = store();
    const list = s.doc('cards', 'all');
    s.apply(list, { data: {}, members: [ref('b')], version: v(1) });
    list.membership();
    s.apply(list, { members: [], version: v(2), by: 'ann' });
    assert.equal(s.doc('card', 'b').held?.of, 'cards#all');
    list.acknowledge();
    assert.equal(s.doc('card', 'b').held, null);
  });

  it("gives combined's rows without docs: added, removed, the reader's own new and held rows", async () => {
    let refuse;
    const source = { sub() {}, unsub() {}, read() {}, method: () => new Promise((resolve, reject) => { refuse = reject; }) };
    const s = store({ agent: 'me', source });
    const list = board(s, ['a', 'b', 'c']);
    live(s, list);
    assert.equal(s.doc('cards', 'none').membership(), undefined, 'undefined before the membership arrives');
    change(s, list, ['a', 'c', 'd'], { by: 'ann', ver_g: 2, added: ['d'], removed: ['b'] });
    s.apply(s.doc('card', 'c'), { patch: { title: 'C2' }, version: v(3), by: 'ann' });
    const done = list.add(ref('e'), 'add', { key: 'e' });
    assert.deepEqual(tags(list.combined()), ['a:current', 'b:removed', 'c:changed', 'd:added', 'e:new']);
    assert.deepEqual(keys(list.membership()), ['a:current', 'b:removed', 'c:current', 'd:added', 'e:new'], 'a member\'s own change is not membership');
    assert.deepEqual(list.membership().rows[0], { id: 'card#a', kind: 'card', key: 'a', tag: 'current', held: false });
    list.acknowledge();
    const viewer = list.viewer();
    viewer.hold();
    change(s, list, ['c', 'd'], { by: 'ann', ver_g: 4, removed: ['a'] });
    assert.deepEqual(keys(list.membership(viewer)), ['a:removed*', 'c:current', 'd:current', 'e:new']);
    assert.equal(list.membership(viewer).held, list.combined(viewer).held);
    viewer.release();
    assert.deepEqual(keys(list.membership(viewer)), ['a:removed', 'c:current', 'd:current', 'e:new']);
    await Promise.resolve();
    refuse({ class: 'denied', why: 'test' });
    await done.catch(() => {});
  });

  it("runs a reader again for the membership and the viewer's hold, never for a member's change", () => {
    const s = store();
    const list = board(s, ['a', 'b']);
    const viewer = list.viewer();
    let runs = 0, docs = 0;
    const reader = repeat(() => { runs++; list.membership(viewer); });
    const doc_reader = repeat(() => { docs++; list.combined(viewer); });
    s.apply(s.doc('card', 'a'), { patch: { title: 'A2' }, version: v(2), by: 'ann' });
    s.apply(s.doc('card', 'b'), { patch: { title: 'B2' }, version: v(2), by: 'me' });
    assert.deepEqual([runs, docs], [1, 3], 'combined runs for each member change, membership for none');
    change(s, list, ['a', 'b', 'c'], { by: 'me', ver_g: 3, added: ['c'] });
    assert.equal(runs, 2, 'a membership change');
    viewer.hold();
    assert.equal(runs, 3, 'the hold');
    viewer.release();
    assert.equal(runs, 4, 'the release');
    reader.dispose();
    doc_reader.dispose();
  });

  it('holds the list alone: no member is subscribed for its reader', async () => {
    const log = [];
    const source = { sub: (doc) => log.push(`sub ${doc.id}`), unsub: (doc) => log.push(`unsub ${doc.id}`) };
    const s = new Store({ agent: 'me', source, max_idle: 0 }).register(Card, Cards);
    const flushed = () => new Promise((r) => setTimeout(r, 5));
    let ids;
    const reader = drawing(() => { ids = s.doc('cards', 'all').membership()?.rows.map((r) => r.id); });
    s.apply(s.peek('cards', 'all'), { data: {}, members: [ref('a'), ref('b')], version: v(1) });
    await flushed();
    assert.deepEqual(ids, ['card#a', 'card#b']);
    assert.deepEqual(log, ['sub cards#all']);
    reader.dispose();
    await flushed();
    assert.deepEqual(log, ['sub cards#all', 'unsub cards#all']);
  });
});
