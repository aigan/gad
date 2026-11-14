// The page patterns gad/README.md § Patterns for a page names, each kept by a
// test written as a consumer writes a page: kinds, a store, `track` hosts. A
// change to Gad that breaks one fails here, so the README's lines stay true.
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { world } from '../gad/engine.mjs';
import { Doc, Store, can_act } from '../gad/doc.mjs';
import { Collection } from '../gad/collection.mjs';
import { Cache } from '../gad/cache.mjs';
import { track, settled, configure } from '../gad/track.mjs';

const { transaction } = world;

// A host as track sees an element: attributes and nothing else.
function stand_in(name = 'h') {
  const attributes = new Map();
  return {
    localName: name,
    attributes,
    setAttribute(k, v) { attributes.set(k, String(v)); },
    removeAttribute(k) { attributes.delete(k); },
    getAttribute(k) { return attributes.get(k) ?? null; },
  };
}

const runs = { open: 0, titles: 0 };

class Card extends Doc { static kind = 'card'; }
class Claims extends Doc { static kind = 'claims'; }

// Pattern 1: a count over the members and a second doc, prepared once per input change.
class Cards extends Collection {
  static kind = 'cards';
  static prepared = {
    open() {
      runs.open++;
      const docs = this.member_docs;
      const claims = this.store.doc('claims', 'all').data;
      if (docs === undefined || claims === undefined) return undefined;
      return docs.filter((d) => d.data && !d.data.done && !claims[d.key]).length;
    },
  };
}

// Pattern 2: a value read from the far end of a tie, over the list's member_docs.
class Ticket extends Doc {
  static kind = 'ticket';
  static prepared = {
    titles() {
      runs.titles++;
      return this.store.doc('cards', this.key).member_docs?.map((d) => d.data?.title);
    },
  };
}

class Clock extends Doc { static kind = 'clock'; }

const v = (ver_g) => ({ ver_base: 'r1', ver_g });
const ref = (key) => ({ kind: 'card', key });

function store() {
  const s = new Store({ source: { sub() {}, unsub() {} } }).register(Card, Claims, Cards, Ticket, Clock);
  s.net.link = 'up';
  return s;
}

// A list `cards#<key>` with members `keys`, each with data, and the claims doc, in one transaction.
function board(s, keys, key = 'all') {
  const list = s.doc('cards', key);
  transaction(() => {
    for (const k of keys) {
      const card = s.doc('card', k);
      s.set_facts(card, { subscribed: true, live: true });
      s.apply(card, { data: { title: k.toUpperCase() }, version: v(1) });
    }
    const claims = s.doc('claims', 'all');
    s.set_facts(claims, { subscribed: true, live: true });
    s.apply(claims, { data: {}, version: v(1) });
    s.set_facts(list, { subscribed: true, live: true });
    s.apply(list, { data: {}, members: keys.map(ref), version: v(1) });
  });
  return list;
}

afterEach(async () => { configure({ development: false }); await settled(); });

describe('a count over a collection\'s members', () => {
  it('is computed once per input change and read by two hosts drawn in one flush', async () => {
    const s = store();
    const list = board(s, ['a', 'b', 'c']);
    const tab = track(stand_in('tab'), (h) => { h.out = list.open; });
    const column = track(stand_in('column'), (h) => { h.out = list.open; });
    assert.equal(tab.host.out, 3);
    assert.equal(column.host.out, 3);
    const before = runs.open;
    const draws = () => [tab.draws, column.draws];
    const drawn = draws();

    s.apply(s.doc('card', 'a'), { patch: { done: true }, version: v(2) });
    await settled();
    assert.equal(runs.open - before, 1, 'one computation for a member\'s change');
    assert.deepEqual(draws(), drawn.map((n) => n + 1), 'both hosts drawn once, in the one flush');
    assert.equal(tab.host.out, 2);

    s.apply(s.doc('claims', 'all'), { data: { b: 'session-1' }, version: v(2) });
    await settled();
    assert.equal(runs.open - before, 2, 'one computation for the second doc\'s change');
    assert.deepEqual(draws(), drawn.map((n) => n + 2));
    assert.equal(column.host.out, 1);
    tab.disconnect(); column.disconnect();
  });
});

describe('a value read from the far end of a tie', () => {
  it('changes in the transaction the tie changes in', async () => {
    const s = store();
    const list = board(s, ['a'], 't1');
    const ticket = s.doc('ticket', 't1');
    const seen = [];
    const host = track(stand_in('ticket'), (h) => { h.out = ticket.titles; seen.push(h.out); });
    assert.deepEqual(host.host.out, ['A']);

    transaction(() => {
      const b = s.doc('card', 'b');
      s.set_facts(b, { subscribed: true, live: true });
      s.apply(b, { data: { title: 'B' }, version: v(2) });
      s.apply(list, { members: [ref('a'), ref('b')], version: v(2) });
    });
    assert.deepEqual(ticket.titles, ['A', 'B'], 'read right after the transaction');
    await settled();
    assert.deepEqual(seen, [['A'], ['A', 'B']], 'no host saw the tie without its far end');
    host.disconnect();
  });
});

describe('combined() against member_docs', () => {
  it('a host reading combined() redraws on a member\'s data change; one reading member_docs does not', async () => {
    const s = store();
    const list = board(s, ['a', 'b'], 'files');
    const rows = track(stand_in('rows'), (h) => { h.out = list.combined().rows.map((r) => r.id); });
    const ids = track(stand_in('ids'), (h) => { h.out = list.member_docs.map((d) => d.id); });
    assert.deepEqual([rows.draws, ids.draws], [1, 1]);

    s.apply(s.doc('card', 'a'), { patch: { size: 10 }, version: v(2) });
    await settled();
    assert.deepEqual([rows.draws, ids.draws], [2, 1]);

    s.apply(list, { members: [ref('b')], version: v(3) });
    await settled();
    assert.deepEqual(ids.host.out, ['card#b'], 'membership still redraws both');
    assert.equal(ids.draws, 2);
    rows.disconnect(); ids.disconnect();
  });
});

describe('time', () => {
  it('a draw that reads Date.now() never redraws; one that reads a clock doc redraws when the page writes it', async () => {
    const s = store();
    const clock = s.local('clock', 'page', { now: 1000 });
    const by_date = track(stand_in('date'), (h) => { h.out = Date.now(); });
    const by_clock = track(stand_in('clock'), (h) => { h.out = clock.data.now; });
    await new Promise((resolve) => setTimeout(resolve, 5));
    s.apply(clock, { data: { now: 2000 } });
    await settled();
    assert.equal(by_date.draws, 1, 'Date.now() is no input');
    assert.equal(by_clock.draws, 2);
    assert.equal(by_clock.host.out, 2000);
    by_date.disconnect(); by_clock.disconnect();
  });
});

describe('no cache', () => {
  it('Cache.open rejects without IndexedDB or when it is blocked, and the page runs on without one', async () => {
    const s = store();
    await assert.rejects(Cache.open({ store: s, build: 'b1', user: 'u1', idb: undefined }));
    const blocked = {
      open() {
        const req = { error: new DOMException('blocked', 'InvalidStateError') };
        queueMicrotask(() => req.onerror?.());
        return req;
      },
    };
    await assert.rejects(Cache.open({ store: s, build: 'b1', user: 'u1', idb: blocked }), /blocked/);
    const list = board(s, ['a']);
    assert.deepEqual(list.member_docs.map((d) => d.data.title), ['A']);
  });
});

describe('two facts', () => {
  it('a cached doc shows updating: track has no cached rung', async () => {
    const s = store();
    const card = board(s, ['a']).member_docs[0];
    const host = track(stand_in(), (h) => { h.out = card.data.title; });
    s.set_facts(card, { cached: true });
    await settled();
    assert.equal(host.host.getAttribute('data-state'), 'updating');
    host.disconnect();
  });

  it('a lock on a doc stops every action on it', async () => {
    const s = store();
    const card = board(s, ['a']).member_docs[0];
    assert.equal(can_act(card), '');
    s.set_facts(card, { lock: { why: 'claimed by session-1' } });
    assert.equal(can_act(card), 'claimed by session-1');
    await assert.rejects(card.action('select'), /claimed by session-1/);
    await assert.rejects(card.action('priority', { to: 1 }), /claimed by session-1/);
  });
});
