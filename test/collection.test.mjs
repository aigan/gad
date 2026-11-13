// Gad's collections (gad/collection.mjs) and the apply contracts they rest on
// (gad/doc.mjs): the RFC 7396 patch, membership, acknowledgement of the list,
// combined rows, the held fact, expected versus surprise by agent and by
// answered versions, and a viewer's pointer hold.
import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { world } from '../gad/engine.mjs';
import { Doc, Store, can_act, merge_patch, ANSWERED_KEPT } from '../gad/doc.mjs';
import { Collection, ACTION_WINDOW_MS } from '../gad/collection.mjs';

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

// Apply a membership change with the members it adds, in one transaction, as the wire sends it.
function change(s, list, keys, { by, ver_g, added = [], removed = [] }) {
  transaction(() => {
    for (const key of added) s.apply(s.doc('card', key), { data: { title: key.toUpperCase() }, version: v(ver_g), by });
    for (const key of removed) s.apply(s.doc('card', key), { patch: { done: true }, version: v(ver_g), by });
    s.apply(list, { members: keys.map(ref), version: v(ver_g), by });
  });
}

const tags = (shown) => shown.rows.map((r) => `${r.doc.key}:${r.tag}${r.held ? '*' : ''}`);
const live = (s, ...docs) => { for (const doc of docs) s.set_facts(doc, { subscribed: true, live: true }); };

describe('merge patch (RFC 7396)', () => {
  it('merges objects, deletes on null, replaces anything else, and shares untouched subtrees', () => {
    const base = Object.freeze({ a: 1, b: Object.freeze({ c: 2, d: 3 }), e: Object.freeze([1]), f: Object.freeze({ g: 1 }) });
    const out = merge_patch(base, { a: null, b: { c: 5 }, e: [2], h: { i: null } });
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
  it('arrives with its members, acknowledged, and lists them in order', () => {
    const s = store();
    const list = board(s, ['a', 'b']);
    assert.equal(list.acknowledged, true);
    assert.deepEqual(list.members, [ref('a'), ref('b')]);
    assert.ok(Object.isFrozen(list.members) && Object.isFrozen(list.members[0]));
    assert.equal(list.old_members, undefined);
    assert.deepEqual(tags(list.combined()), ['a:current', 'b:current']);
    assert.deepEqual(list.member_docs.map((d) => d.key), ['a', 'b']);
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

  it('is undefined while a member has no data, so no unreadable row appears', () => {
    const s = store();
    const list = s.doc('cards', 'all');
    s.apply(list, { data: {}, members: [ref('a'), ref('b')], version: v(1) });
    s.apply(s.doc('card', 'a'), { data: { title: 'A' }, version: v(1) });
    assert.equal(list.combined(), undefined);
    s.apply(s.doc('card', 'b'), { data: { title: 'B' }, version: v(1) });
    assert.deepEqual(tags(list.combined()), ['a:current', 'b:current']);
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
    answers[0]({ result: 'ok', versions: [{ owner: 'router:r1', ...v(2) }] });
    await Promise.resolve(); await Promise.resolve();
    change(s, list, ['a', 'b'], { by: 'router:r1', ver_g: 2, added: ['b'] });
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
    change(s, list, ['a'], { by: 'router:r1', ver_g: 2, removed: ['b'] });
    assert.equal(list.acknowledged, false);
    assert.equal(s.doc('card', 'b').held?.of, 'cards#all');
    answers[0]({ result: 'ok', versions: [{ owner: 'router:r1', ...v(2) }] });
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
    change(s, list, ['a', 'b'], { by: 'router:r1', ver_g: 2, added: ['b'] });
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
    assert.deepEqual(tags(list.combined(viewer)), ['a:removed', 'b:current']);
    assert.equal(list.combined(viewer).held, 1);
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
    assert.equal(viewer.acting, false);
    change(s, list, ['a', 'b', 'c'], { by: 'me', ver_g: 3, added: ['c'] });
    assert.deepEqual(tags(list.combined(viewer)), ['a:current', 'b:current']);
    assert.equal(list.combined(viewer).held, 1);
    viewer.dispose();
  });

  it('adopts nothing before the list is readable', () => {
    const s = store();
    const list = s.doc('cards', 'all');
    const viewer = list.viewer();
    viewer.hold();
    assert.equal(viewer.adopted, null);
  });
});
