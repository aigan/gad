import assert from 'node:assert/strict';
import { it, mock } from 'node:test';
import { Collection, collection_view, ACTION_WINDOW_MS } from '../gad/collection.mjs';
import { Doc, can_act } from '../gad/doc.mjs';
import { Store } from '../gad/store.mjs';
import { world } from '../gad/engine.mjs';
import { track, settled } from '../gad/track.mjs';

class Cards extends Collection { static kind = 'cards'; }
class Card extends Doc { static kind = 'card'; }

function fixture() {
  const calls = [];
  const source = {
    sub(doc, options) { calls.push(['sub', doc.id, options?.push_members ?? true]); },
    unsub(doc, options) { calls.push(['unsub', doc.id, options?.push_members ?? true]); },
  };
  const store = new Store({ agent: 'me', source }).register(Cards, Card);
  const page = (key, keys, has_more, by) => store.apply(store.peek(Cards, key), {
    data: { has_more }, members: keys.map((key) => ({ kind: 'card', key })), by,
  });
  return { store, calls, page };
}

const tags = (view) => view.combined()?.rows.map((r) => `${r.key}:${r.tag}${r.held ? '*' : ''}`);

it('draws the arriving ranges in requested order and reports continuation from the last range', async () => {
  const { store, calls, page } = fixture();
  const view = collection_view(store, Cards, ['0:2', '1:3', '0:2'], { push_members: false });
  const seen = [];
  const host = track({}, () => seen.push([tags(view), view.has_more]));
  assert.deepEqual(seen.at(-1), [undefined, undefined]);
  page('1:3', ['b', 'c'], true);
  await settled();
  assert.deepEqual(seen.at(-1), [['b:current', 'c:current'], true]);
  page('0:2', ['a', 'b'], true);
  await settled();
  assert.deepEqual(seen.at(-1), [['a:current', 'b:current', 'c:current'], true]);
  store.apply(store.peek(Cards, '1:3'), { patch: { has_more: false } });
  await settled();
  assert.deepEqual(seen.at(-1), [['a:current', 'b:current', 'c:current'], false]);
  assert.deepEqual(calls, [['sub', 'cards#0:2', false], ['sub', 'cards#1:3', false]]);
  assert.equal(store.docs.size, 2);
  assert.equal(store.stats().kinds.cards.observed, 0);
  store.set_facts(store.peek(Cards, '0:2'), { lock: { why: 'closing' } });
  await settled();
  assert.equal(host.state, '', 'the draw watches no page doc');
  host.disconnect();
  view.dispose();
  view.dispose();
  await settled();
  assert.deepEqual(calls.slice(2), [['unsub', 'cards#0:2', false], ['unsub', 'cards#1:3', false]]);
});

it('merges accepted and live ranges by member identity and keeps a row that moved actionable', () => {
  const { store, page } = fixture();
  page('first', ['a', 'b'], true);
  page('next', ['c', 'd'], false);
  const view = collection_view(store, Cards, ['first', 'next']);
  const b = store.peek(Card, 'b');
  store.apply(b, { data: { title: 'B' } });
  store.set_facts(b, { live: true });
  assert.equal(view.combined().rows[1].doc, b);
  view.hold();
  world.transaction(() => {
    page('first', ['x', 'a'], true, 'another user');
    page('next', ['b', 'c'], false, 'another user');
  });
  assert.deepEqual(tags(view), ['a:current', 'b:current', 'c:current', 'd:removed*']);
  assert.equal(view.combined().held, 2);
  assert.equal(can_act(b), '');
  view.release();
  assert.deepEqual(tags(view), ['x:added', 'a:current', 'b:current', 'c:current', 'd:removed']);
  view.acknowledge();
  assert.deepEqual(tags(view), ['x:current', 'a:current', 'b:current', 'c:current']);
  assert.equal(store.peek(Cards, 'first').acknowledged, true);
  assert.equal(store.peek(Cards, 'next').acknowledged, true);
  view.dispose();
});

it('keeps a removed member gated until every range that still shows its removal is acknowledged', () => {
  const { store, page } = fixture();
  page('first', ['a'], true);
  page('next', ['a'], false);
  const both = collection_view(store, Cards, ['first', 'next']);
  const first = collection_view(store, Cards, ['first'], { push_members: false });
  const a = both.combined().rows[0].doc;
  store.apply(a, { data: {} });
  store.set_facts(a, { live: true });
  page('first', [], true, 'someone');
  assert.equal(can_act(a), '', 'the other range still shows it');
  page('next', [], false, 'someone');
  assert.match(can_act(a), /removed/);
  first.acknowledge();
  assert.match(can_act(a), /removed from cards#next/);
  both.acknowledge();
  assert.equal(can_act(a), '');
  first.dispose();
  both.dispose();
});

it('gates a removed member once the only other range listing it is gone', () => {
  const { store, page } = fixture();
  page('first', ['a'], true);
  page('next', ['a'], false);
  const view = collection_view(store, Cards, ['first', 'next']);
  const a = view.combined().rows[0].doc;
  store.apply(a, { data: {} });
  store.set_facts(a, { live: true });
  page('first', [], true, 'someone');
  assert.equal(can_act(a), '');
  store.apply(store.peek(Cards, 'next'), { gone: true });
  assert.match(can_act(a), /removed from cards#first/);
  view.dispose();
});

it('gates a removed member no longer once a range of the view first arrives listing it', () => {
  const { store, page } = fixture();
  page('first', ['a'], true);
  const view = collection_view(store, Cards, ['first', 'next']);
  const a = view.combined().rows[0].doc;
  store.apply(a, { data: {} });
  store.set_facts(a, { live: true });
  page('first', [], true, 'someone');
  assert.match(can_act(a), /removed from cards#first/);
  page('next', ['a'], false);
  assert.equal(can_act(a), '');
  view.dispose();
});

it('gates a removed member again once the view whose other range lists it is disposed', () => {
  const { store, page } = fixture();
  page('first', ['a'], true);
  page('next', ['a'], false);
  const view = collection_view(store, Cards, ['first', 'next']);
  const a = view.combined().rows[0].doc;
  store.apply(a, { data: {} });
  store.set_facts(a, { live: true });
  page('first', [], true, 'someone');
  assert.equal(can_act(a), '');
  view.dispose();
  assert.match(can_act(a), /removed from cards#first/);
});

it('lifts the gate of an earlier removal when a view opens with another range that lists the member', () => {
  const { store, page } = fixture();
  page('first', ['a'], true);
  page('next', ['a'], false);
  const first = collection_view(store, Cards, ['first']);
  const a = first.combined().rows[0].doc;
  store.apply(a, { data: {} });
  store.set_facts(a, { live: true });
  page('first', [], true, 'someone');
  assert.match(can_act(a), /removed from cards#first/);
  const both = collection_view(store, Cards, ['first', 'next']);
  assert.equal(can_act(a), '');
  both.dispose();
  first.dispose();
});

it('shows one current row for an addition to one range that another range already lists', async () => {
  const { store, page } = fixture();
  page('first', ['a'], true);
  page('next', ['b'], false);
  const view = collection_view(store, Cards, ['first', 'next'], { push_members: false });
  let refuse;
  const via = { action() { return new Promise((_resolve, reject) => { refuse = reject; }); } };
  const done = store.peek(Cards, 'first').add({ kind: 'card', key: 'b' }, 'add', {}, { via });
  assert.deepEqual(tags(view), ['a:current', 'b:current']);
  refuse(new Error('declined'));
  await assert.rejects(done, /declined/);
  view.dispose();
});

it('lifts the gate of a removal while an addition to another range of the view shows the member', async () => {
  const { store, page } = fixture();
  page('first', ['a'], true);
  page('next', [], false);
  const view = collection_view(store, Cards, ['first', 'next']);
  const a = view.combined().rows[0].doc;
  store.apply(a, { data: {} });
  store.set_facts(a, { live: true });
  page('first', [], true, 'someone');
  assert.match(can_act(a), /removed from cards#first/);
  let refuse;
  const via = { action() { return new Promise((_resolve, reject) => { refuse = reject; }); } };
  const done = store.peek(Cards, 'next').add({ kind: 'card', key: 'a' }, 'add', {}, { via });
  assert.deepEqual(tags(view), ['a:new']);
  assert.equal(can_act(a), '');
  refuse(new Error('declined'));
  await assert.rejects(done, /declined/);
  assert.match(can_act(a), /removed from cards#first/);
  view.dispose();
});

it('draws an addition made through a range that has not loaded', () => {
  const { store, page } = fixture();
  page('first', ['a'], true);
  const view = collection_view(store, Cards, ['first', 'next'], { push_members: false });
  const via = { action() { return new Promise(() => {}); } };
  store.peek(Cards, 'next').add({ kind: 'card', key: 'x' }, 'add', {}, { via });
  assert.deepEqual(tags(view), ['a:current', 'x:new']);
  view.dispose();
});

it('draws an empty list, not loading, for a view over no range keys', () => {
  const { store } = fixture();
  const view = collection_view(store, Cards, []);
  assert.deepEqual(view.combined(), { rows: [], held: 0 });
  view.dispose();
});

it('refuses range keys that are not an array', () => {
  const { store } = fixture();
  assert.throws(() => collection_view(store, Cards, 'first'), { name: 'TypeError', message: /array of range keys/ });
});

it('refuses a kind that is not a collection', () => {
  const { store } = fixture();
  assert.throws(() => collection_view(store, Card, ['x']), { name: 'TypeError', message: /needs a collection kind/ });
});

it('releases the ranges already watched when a later range cannot be watched', () => {
  const calls = [];
  const source = {
    sub(doc) {
      if (doc.id === 'cards#next') throw new Error('no next');
      calls.push(['sub', doc.id]);
    },
    unsub(doc) { calls.push(['unsub', doc.id]); },
  };
  const store = new Store({ agent: 'me', source }).register(Cards, Card);
  assert.throws(() => collection_view(store, Cards, ['first', 'next']), /no next/);
  assert.deepEqual(calls, [['sub', 'cards#first'], ['unsub', 'cards#first']]);
});

it('releases every range when unwatching one of them fails, and keeps the first error', () => {
  const calls = [];
  const source = {
    sub(doc) { if (doc.id === 'cards#c') throw new Error('no c'); },
    unsub(doc) {
      calls.push(doc.id);
      throw new Error(`no unsub ${doc.id}`);
    },
  };
  const store = new Store({ agent: 'me', source }).register(Cards, Card);
  const view = collection_view(store, Cards, ['a', 'b']);
  assert.throws(() => view.dispose(), /no unsub cards#a/);
  assert.deepEqual(calls.splice(0), ['cards#a', 'cards#b']);
  assert.throws(() => collection_view(store, Cards, ['a', 'b', 'c']), /no c/);
  assert.deepEqual(calls, ['cards#a', 'cards#b']);
});

it('holds the members of a full view for a reader of row ids alone, until it and the view are disposed', async () => {
  const log = [];
  const source = { sub: (doc) => log.push(`sub ${doc.id}`), unsub: (doc) => log.push(`unsub ${doc.id}`) };
  const store = new Store({ agent: 'me', source, max_idle: 0 }).register(Cards, Card);
  const view = collection_view(store, Cards, ['first']);
  // Not `track`, which watches each doc a draw reads and so would hold the members itself.
  let ids, reading;
  let disposed = false;
  const draw = () => {
    if (!disposed) reading = world.invalidateOnChange(() => { ids = view.combined()?.rows.map((r) => r.id); }, () => { reading.dispose(); queueMicrotask(draw); });
  };
  draw();
  const list = store.peek(Cards, 'first');
  store.apply(list, { data: {}, members: [{ kind: 'card', key: 'a' }] });
  // Another agent's addition: its row's tag reads nothing of the doc, so only the view holds it.
  store.apply(list, { members: [{ kind: 'card', key: 'a' }, { kind: 'card', key: 'b' }], by: 'someone' });
  await settled();
  assert.deepEqual(ids, ['card#a', 'card#b']);
  assert.deepEqual(view.combined().rows.map((r) => r.tag), ['current', 'added']);
  assert.deepEqual(log, ['sub cards#first', 'sub card#a', 'sub card#b'], 'nothing is released while it reads');
  disposed = true;
  reading.dispose();
  view.dispose();
  await settled();
  assert.deepEqual(log.slice(3).sort(), ['unsub card#a', 'unsub card#b', 'unsub cards#first']);
});

it('keeps independent identity-only pointer holds, including the action window, without asking for members', () => {
  const { store, calls, page } = fixture();
  page('left', ['a', 'b'], true);
  page('right', ['b', 'c'], false);
  const view = collection_view(store, Cards, ['left', 'right'], { push_members: false });
  const other = collection_view(store, Cards, ['right'], { push_members: false });
  try {
    mock.timers.enable({ apis: ['setTimeout'] });
    view.hold();
    page('right', ['c', 'd'], false, 'me');
    assert.deepEqual(tags(view), ['a:current', 'b:current', 'c:current']);
    assert.deepEqual(tags(other), ['c:current', 'd:current']);
    view.mark_action();
    assert.deepEqual(tags(view), ['a:current', 'b:current', 'c:current', 'd:current']);
    mock.timers.tick(ACTION_WINDOW_MS);
    page('right', ['c'], false, 'me');
    assert.deepEqual(tags(view), ['a:current', 'b:current', 'c:current', 'd:removed*']);
    const row = view.combined().rows.at(-1);
    assert.deepEqual(row, { id: 'card#d', kind: 'card', key: 'd', tag: 'removed', held: true });
    assert.equal(store.docs.size, 2);
    const first = view.combined().rows[0];
    assert.equal(store.doc(first.kind, first.key).data, undefined);
    assert.deepEqual(calls.filter(([,id]) => id.startsWith('card#')), [['sub', 'card#a', true]]);
    other.dispose();
    assert.deepEqual(tags(view), ['a:current', 'b:current', 'c:current', 'd:removed*']);
  } finally {
    view.dispose();
    other.dispose();
    mock.timers.reset();
  }
});

it('projects an optimistic addition and its refusal into an identity-only view', async () => {
  const { store, page } = fixture();
  page('first', [], false);
  const view = collection_view(store, Cards, ['first'], { push_members: false });
  let refuse;
  const via = { action() { return new Promise((_resolve, reject) => { refuse = reject; }); } };
  const done = store.peek(Cards, 'first').add({ kind: 'card', key: 'pending' }, 'add', {}, { via });
  assert.deepEqual(tags(view), ['pending:new']);
  refuse(new Error('declined'));
  await assert.rejects(done, /declined/);
  assert.deepEqual(tags(view), []);
  assert.equal(store.docs.size, 1);
  view.dispose();
});

it('keeps the first pointer snapshot on focus and counts a surprise removal once until action or release', () => {
  const { store, page } = fixture();
  page('first', ['a', 'b'], true);
  page('next', ['c', 'd'], false);
  const view = collection_view(store, Cards, ['first', 'next'], { push_members: false });
  try {
    mock.timers.enable({ apis: ['setTimeout'] });
    view.hold();
    page('first', ['b'], true, 'another user');
    view.hold();
    assert.deepEqual(tags(view), ['a:removed*', 'b:current', 'c:current', 'd:current']);
    assert.equal(view.combined().held, 1, 'the remaining rows kept their relative order');
    page('next', ['d', 'c', 'e'], false, 'another user');
    view.hold();
    assert.deepEqual(tags(view), ['a:removed*', 'b:current', 'c:current', 'd:current']);
    assert.equal(view.combined().held, 4, 'one arrival, one removal and two rows reordered');
    view.mark_action();
    assert.deepEqual(tags(view), ['a:removed', 'b:current', 'd:current', 'c:current', 'e:added']);
    assert.equal(view.combined().held, 0);
    mock.timers.tick(ACTION_WINDOW_MS);
    assert.equal(view.combined().held, 0, 'the new snapshot already showed the removal');
    page('next', ['d', 'e'], false, 'another user');
    assert.deepEqual(tags(view), ['a:removed', 'b:current', 'd:current', 'c:removed*', 'e:added']);
    assert.equal(view.combined().held, 1);
    view.release();
    assert.deepEqual(tags(view), ['a:removed', 'b:current', 'c:removed', 'd:current', 'e:added']);
    assert.equal(view.combined().held, 0);
  } finally {
    view.dispose();
    mock.timers.reset();
  }
});

it('draws the members of a range whose first list came as a surprise after the data', () => {
  const { store } = fixture();
  const list = store.peek(Cards, 'first');
  store.apply(list, { data: {} });
  const view = collection_view(store, Cards, ['first'], { push_members: false });
  store.apply(list, { members: ['a', 'b'].map((key) => ({ kind: 'card', key })), by: 'someone' });
  assert.equal(list.acknowledged, false);
  assert.deepEqual(tags(view), ['a:current', 'b:current']);
  view.dispose();
});

it('counts a gone range as answered, with no rows of its own', () => {
  const { store, page } = fixture();
  page('first', ['a'], false);
  const view = collection_view(store, Cards, ['first'], { push_members: false });
  assert.deepEqual(tags(view), ['a:current']);
  store.apply(store.peek(Cards, 'first'), { gone: true });
  assert.deepEqual(tags(view), []);
  view.dispose();
});

it('shows an addition to a gone range, and no longer holds the member it re-adds', () => {
  const { store, page } = fixture();
  const via = { action() { return new Promise(() => {}); } };
  page('first', ['a'], true);
  const view = collection_view(store, Cards, ['first', 'next']);
  const a = view.combined().rows[0].doc;
  store.apply(a, { data: {} });
  store.set_facts(a, { live: true });
  store.apply(store.peek(Cards, 'next'), { gone: true });
  page('first', [], true, 'someone');
  assert.match(can_act(a), /removed from cards#first/);
  store.peek(Cards, 'next').add({ kind: 'card', key: 'a' }, 'add', {}, { via });
  assert.deepEqual(tags(view), ['a:new']);
  assert.equal(can_act(a), '');
  view.dispose();
});

it('shows an addition of a member a gone range had listed', () => {
  const { store, page } = fixture();
  const via = { action() { return new Promise(() => {}); } };
  page('first', ['a'], false);
  const view = collection_view(store, Cards, ['first'], { push_members: false });
  store.apply(store.peek(Cards, 'first'), { gone: true });
  store.peek(Cards, 'first').add({ kind: 'card', key: 'a' }, 'add', {}, { via });
  assert.deepEqual(tags(view), ['a:new']);
  view.dispose();
});

it('can adopt its first readable snapshot when the pointer entered before the range arrived', () => {
  const { store, page } = fixture();
  const view = collection_view(store, Cards, ['first'], { push_members: false });
  view.hold();
  page('first', ['a'], false);
  view.hold();
  page('first', ['a', 'b'], false, 'me');
  view.hold();
  assert.deepEqual(tags(view), ['a:current']);
  assert.equal(view.combined().held, 1);
  view.dispose();
});

it('shows an addition before any range has loaded, and holds nothing until one has', () => {
  const { store, page } = fixture();
  const via = { action() { return new Promise(() => {}); } };
  const view = collection_view(store, Cards, ['first'], { push_members: false });
  view.hold();
  assert.equal(view.combined(), undefined);
  store.peek(Cards, 'first').add({ kind: 'card', key: 'a' }, 'add', {}, { via });
  assert.deepEqual(tags(view), ['a:new']);
  page('first', ['b', 'a'], false);
  assert.deepEqual(tags(view), ['b:current', 'a:current']);
  view.dispose();
});
