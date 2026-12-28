// track(host, draw): the shared draw flush, recovery per host, disconnect and
// reconnect, WAIT, row(), pace, the development write guard, the reason
// buffer, settled() and data-gad-state, on a DOM-free stand-in host. The browser
// half is smoke/track-page.mjs (node tools/smoke.mjs track).
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { format } from 'node:util';
import { world, observed_by } from '../gad/engine.mjs';
import { Doc, UPDATING_AFTER_MS } from '../gad/doc.mjs';
import { Store } from '../gad/store.mjs';
import { track, WAIT, need, row, settled, configure, REASONS_KEPT } from '../gad/track.mjs';
import { stand_in } from './support/host.mjs';

class Item extends Doc { static kind = 'item'; }

function store(options = {}) {
  const log = [];
  const s = new Store({
    max_idle: 0,
    ...options,
    source: { sub(d) { log.push(`sub ${d.id}`); }, unsub(d) { log.push(`unsub ${d.id}`); } },
  }).register(Item);
  s.net.link = 'up';
  return { s, log };
}

function answer(s, doc, data) {
  s.set_facts(doc, { subscribed: true, live: true });
  s.apply(doc, { data });
  return doc;
}

const flush = () => new Promise((resolve) => queueMicrotask(resolve));

let reported;
beforeEach(() => { reported = []; configure({ report: (e, h) => reported.push([e, h?.name]), development: false }); });
afterEach(() => configure({ development: false }));

describe('the shared flush', () => {
  it('draws every sibling of a throwing host and is not wedged by it ([2,2,2])', async () => {
    const o = world.observable({ n: 0 });
    let boom = false;
    const hosts = [0, 1, 2].map((i) => track(stand_in(`h${i}`), (h) => {
      h.out = o.n;
      if (i === 0 && boom) throw new Error('draw exploded');
    }));
    boom = true;
    o.n = 1;
    await flush();
    assert.deepEqual(hosts.map((t) => t.draws), [2, 2, 2]);
    assert.equal(hosts[0].error.message, 'draw exploded');
    assert.deepEqual(reported.map(([e, n]) => [e.message, n]), [['draw exploded', 'h0']], 'reported after, once');
    boom = false;
    o.n = 2;
    await flush();
    assert.deepEqual(hosts.map((t) => t.draws), [3, 3, 3], 'the next change still flushes');
    assert.equal(hosts[0].error, null, 'a good draw clears the error');
    hosts.forEach((t) => t.disconnect());
  });

  it('shows a retry the attempt in progress, not the failure before it', async () => {
    const o = world.observable({ n: 0 });
    let t = null;
    const seen = [];
    t = track(stand_in(), (h) => {
      seen.push([t?.error ?? null, t?.waiting ?? false]);
      h.out = t?.error ? 'failed' : o.n;
      if (o.n === 1) throw new Error('draw exploded');
    });
    o.n = 1;
    await flush();
    assert.equal(t.error.message, 'draw exploded');
    assert.equal(t.state, 'error');
    o.n = 2;
    await flush();
    assert.deepEqual(seen, [[null, false], [null, false], [null, false]], 'no draw sees the failure before it');
    assert.equal(t.host.out, 2, 'the retry draws its own state');
    assert.equal(t.error, null);
    assert.equal(t.state, '');
    t.disconnect();
  });

  it('isolates a throw outside the draw (the state step) per host as well', async () => {
    const o = world.observable({ n: 0 });
    const bad = stand_in('bad');
    let explode = false;
    const read = bad.getAttribute;
    bad.getAttribute = (k) => { if (explode) throw new Error('attribute exploded'); return read(k); };
    const a = track(bad, (h) => { h.out = o.n; });
    const b = track(stand_in('b'), (h) => { h.out = o.n; });
    explode = true;
    o.n = 1;
    await flush();
    assert.deepEqual([a.draws, b.draws], [2, 2]);
    assert.equal(reported[0][0].message, 'attribute exploded');
    a.disconnect(); b.disconnect();
  });

  it('reschedules itself for hosts queued during a round', async () => {
    const o = world.observable({ n: 0 });
    const p = world.observable({ n: 0 });
    const second = track(stand_in('second'), (h) => { h.out = p.n; });
    const first = track(stand_in('first'), (h) => { h.out = o.n; });
    o.n = 1;
    await flush();
    second.request_update('queued by the first');
    p.n = 1;
    await settled();
    assert.equal(second.host.out, 1);
    assert.equal(first.draws, 2);
    first.disconnect(); second.disconnect();
  });

  it('batches changes made in one task into one draw', async () => {
    const o = world.observable({ a: 0, b: 0 });
    const t = track(stand_in(), (h) => { h.out = o.a + o.b; });
    o.a = 1; o.b = 2;
    await flush();
    assert.equal(t.draws, 2);
    assert.equal(t.host.out, 3);
    t.disconnect();
  });
});

describe('disconnect and reconnect', () => {
  it('disposes the recorder, releases the docs, and draws again on reconnect', async () => {
    const { s, log } = store();
    const doc = answer(s, s.doc('item', 'd1'), { title: 'A' });
    const t = track(stand_in(), (h) => { h.out = s.doc('item', 'd1').data.title; });
    await settled();
    assert.deepEqual(log, ['sub item#d1'], 'observed by the draw, so kept');
    t.disconnect();
    s.apply(doc, { data: { title: 'B' } });
    await settled();
    assert.equal(t.draws, 1, 'a disconnected host is not drawn');
    assert.deepEqual(log, ['sub item#d1', 'unsub item#d1'], 'released after the flush');
    assert.equal(world.hasObservers(doc, 'doc_db'), false);
    t.connect();
    assert.equal(t.host.out, 'B');
    assert.deepEqual(t.reasons.slice(-1), ['connect']);
    await settled();
    assert.deepEqual(log, ['sub item#d1', 'unsub item#d1', 'sub item#d1']);
    t.disconnect();
    await settled();
  });

  it('a sole track reader redrawing six times neither releases nor resubscribes', async () => {
    const { s, log } = store();
    const other = world.observable({ n: 0 });
    answer(s, s.doc('item', 'd2'), { title: 'A' });
    const t = track(stand_in(), (h) => { other.n; h.out = s.doc('item', 'd2').data.title; });
    for (let i = 1; i <= 6; i++) { other.n = i; await settled(); }
    assert.equal(t.draws, 7);
    assert.deepEqual(log, ['sub item#d2']);
    t.disconnect();
    await settled();
    assert.deepEqual(log, ['sub item#d2', 'unsub item#d2']);
  });
});

// A list whose cards are hosts of their own, started and stopped from the
// list's draw: each host records what its own draw read, and nothing more.
describe('nested hosts', () => {
  it('a host started and stopped from another host\'s draw records and releases only its own docs', async () => {
    const { s, log } = store();
    answer(s, s.doc('item', 'list'), { cards: ['a', 'b'] });
    for (const key of ['a', 'b', 'a-own', 'shared']) answer(s, s.doc('item', key), { title: key });
    const cards = new Map();
    const card = (key) => track(stand_in(key), (h) => {
      const own = key === 'a' ? s.doc('item', 'a-own').data.title : '-';
      h.out = [s.doc('item', key).data.title, own, s.doc('item', 'shared').data.title].join(' ');
    });
    const list = track(stand_in('list'), (h) => {
      const keys = s.doc('item', 'list').data.cards;
      for (const [key, t] of cards) if (!keys.includes(key)) { t.disconnect(); cards.delete(key); }
      for (const key of keys) if (!cards.has(key)) cards.set(key, card(key));
      h.out = keys.join(',');
    });
    const a = cards.get('a');
    const b = cards.get('b');
    await settled();
    const drawn_after = async (key, data) => {
      s.apply(s.doc('item', key), { data });
      await settled();
      return [list.draws, a.draws, b.draws];
    };
    assert.deepEqual(await drawn_after('list', { cards: ['a', 'b'], n: 1 }), [2, 1, 1], 'starting a card records nothing of the list\'s in the card');
    assert.deepEqual(await drawn_after('a', { title: 'A' }), [2, 2, 1], 'a card\'s change redraws that card alone');
    assert.deepEqual(await drawn_after('a-own', { title: 'A-own' }), [2, 3, 1]);
    assert.deepEqual(await drawn_after('b', { title: 'B' }), [2, 3, 2]);
    assert.deepEqual(await drawn_after('shared', { title: 'Shared' }), [2, 4, 3], 'both cards read the shared doc, the list does not');
    assert.equal(a.host.out, 'A A-own Shared');

    log.length = 0;
    s.apply(s.doc('item', 'list'), { data: { cards: ['b'] } });
    await settled();
    assert.equal(list.host.out, 'b');
    assert.equal(a.connected, false);
    assert.deepEqual(log.sort(), ['unsub item#a', 'unsub item#a-own'], 'the docs only the removed card read are released');
    assert.equal(world.hasObservers(s.doc('item', 'shared'), 'doc_db'), true, 'a doc the remaining card reads stays');

    assert.deepEqual(await drawn_after('shared', { title: 'S' }), [3, 4, 4], 'the remaining card still answers its own docs');
    assert.equal(b.host.out, 'B - S');

    log.length = 0;
    s.apply(s.doc('item', 'list'), { data: { cards: [] } });
    await settled();
    assert.deepEqual(log.sort(), ['unsub item#b', 'unsub item#shared'], 'the last reader gone, the shared doc is released');
    list.disconnect();
    await settled();
  });
});

describe('WAIT', () => {
  it('keeps what was drawn, reports nothing, and asks for every doc before waiting', async () => {
    const { s, log } = store();
    const t = track(stand_in(), (h) => {
      const [a, b] = need(s.doc('item', 'w1').data, s.doc('item', 'w2').data);
      h.out = `${a.v}${b.v}`;
    });
    assert.equal(t.waiting, true);
    assert.equal(t.host.out, undefined, 'nothing drawn');
    assert.deepEqual(log, ['sub item#w1', 'sub item#w2'], 'both asked for in one pass');
    assert.equal(reported.length, 0);
    answer(s, s.doc('item', 'w1'), { v: 1 });
    answer(s, s.doc('item', 'w2'), { v: 2 });
    await flush();
    assert.equal(t.host.out, '12');
    assert.equal(t.waiting, false);
    s.set_facts(s.doc('item', 'w2'), { error: null });
    s.apply(s.doc('item', 'w2'), { gone: true });
    await flush();
    assert.equal(t.host.out, '12', 'a WAIT keeps the previous output');
    t.disconnect();
    await settled();
  });

  it('keeps the failure of what stays drawn when a retry waits', async () => {
    const o = world.observable({ n: 0 });
    const t = track(stand_in(), (h) => {
      if (o.n === 2) throw WAIT;
      h.out = o.n;
      if (o.n === 1) throw new Error('draw exploded');
    });
    o.n = 1;
    await flush();
    o.n = 2;
    await flush();
    assert.equal(t.error.message, 'draw exploded', 'the error of the draw that left the output');
    assert.equal(t.waiting, true);
    assert.equal(t.state, 'error');
    assert.equal(t.host.getAttribute('data-gad-state'), 'error');
    assert.equal(t.host.out, 1, 'what was drawn stays');
    assert.deepEqual(reported.map(([e]) => e.message), ['draw exploded'], 'the WAIT reports nothing');
    t.disconnect();
  });

  it('shows initiating at once and loading only after the one delay, as data-gad-state and aria-busy', async (ctx) => {
    ctx.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const { s } = store();
    const doc = s.doc('item', 'w3');
    s.set_facts(doc, { subscribed: true });
    const t = track(stand_in(), (h) => { h.out = need(s.doc('item', 'w3').data)[0].v; });
    assert.equal(t.waiting, true);
    assert.equal(t.state, 'initiating', 'from the frame the host is created');
    assert.equal(t.host.getAttribute('data-gad-state'), 'initiating');
    assert.equal(t.host.getAttribute('aria-busy'), null, 'no aria-busy before the delay');
    ctx.mock.timers.tick(UPDATING_AFTER_MS);
    await flush();
    assert.equal(t.host.getAttribute('data-gad-state'), 'loading');
    assert.equal(t.host.getAttribute('aria-busy'), 'true');
    assert.equal(t.draws, 1, 'the state changed without a redraw');
    answer(s, doc, { v: 7 });
    await flush();
    assert.equal(t.host.out, 7);
    assert.equal(t.host.getAttribute('data-gad-state'), null);
    assert.equal(t.host.getAttribute('aria-busy'), null);
    t.disconnect();
    ctx.mock.timers.tick(10);
  });
});

describe('data-gad-state', () => {
  it('records both the draw and the state of a host connected by an attribute callback', async () => {
    const { s } = store();
    const doc = answer(s, s.doc('item', 'nested'), { v: 1 });
    const host = stand_in();
    const set = host.setAttribute.bind(host);
    let child;
    host.setAttribute = (name, value) => {
      set(name, value);
      child ??= track(stand_in(), (h) => { h.out = doc.data.v; });
    };
    const parent = track(host, () => { void s.doc('item', 'loading').data; });
    assert.equal(child.host.out, 1);
    s.set_facts(doc, { lock: { why: 'closing' } });
    await flush();
    assert.equal(child.state, 'locked');
    assert.equal(child.draws, 1);
    s.apply(doc, { data: { v: 2 } });
    await flush();
    assert.equal(child.host.out, 2);
    child.disconnect();
    parent.disconnect();
  });

  it("keeps what a child's attribute callback reads out of the parent's draw", async () => {
    const { s } = store();
    const doc = s.doc('item', 'attr');
    const o = world.observable({ n: 0 });
    const host = stand_in('child');
    const set = host.setAttribute.bind(host);
    host.setAttribute = (name, value) => { void o.n; set(name, value); };
    let child = null;
    const parent = track(stand_in('parent'), () => { child ??= track(host, () => { void doc.data; }); });
    assert.equal(host.getAttribute('data-gad-state'), 'initiating');
    o.n = 1;
    await flush();
    assert.equal(parent.draws, 1);
    child.disconnect();
    parent.disconnect();
  });

  it('follows the ladder error > loading > updating > flux > locked over the docs drawn', async () => {
    const { s } = store();
    const a = answer(s, s.doc('item', 's1'), { v: 1 });
    const b = answer(s, s.doc('item', 's2'), { v: 2 });
    const t = track(stand_in(), (h) => { h.out = a.data.v + b.data.v; });
    const shown = () => [t.host.getAttribute('data-gad-state'), t.host.getAttribute('aria-busy')];
    assert.deepEqual(shown(), [null, null]);
    s.set_facts(a, { lock: { why: 'closing' } });
    await flush();
    assert.deepEqual(shown(), ['locked', null]);
    s.set_facts(b, { flux: { f1: { field: 'v' } } });
    await flush();
    assert.deepEqual(shown(), ['flux', null]);
    s.set_facts(b, { deriving: true, flux: {} });
    await flush();
    assert.deepEqual(shown(), ['updating', 'true']);
    s.apply(a, { gone: true });
    s.set_facts(a, { error: { class: 'not_found', why: 'gone' } });
    await flush();
    assert.equal(shown()[0], 'error');
    assert.equal(t.draws > 1, true);
    t.disconnect();
    await settled();
  });

  it('shows initiating above updating, with the aria-busy of the busy doc beneath it, and loading after the delay', async (ctx) => {
    ctx.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const { s } = store();
    const a = answer(s, s.doc('item', 'i1'), { v: 1 });
    s.set_facts(a, { deriving: true });
    const b = s.doc('item', 'i2');
    s.set_facts(b, { subscribed: true });
    const t = track(stand_in(), (h) => { h.out = a.data.v + (b.data?.v ?? 0); });
    const shown = () => [t.host.getAttribute('data-gad-state'), t.host.getAttribute('aria-busy')];
    assert.deepEqual(shown(), ['initiating', 'true'], 'the updating doc keeps the host busy');
    ctx.mock.timers.tick(UPDATING_AFTER_MS);
    await flush();
    assert.deepEqual(shown(), ['loading', 'true']);
    const drawn = t.draws;
    answer(s, b, { v: 2 });
    await flush();
    assert.deepEqual(shown(), ['updating', 'true'], 'falls back to the rung the other doc holds');
    assert.equal(t.host.out, 3);
    s.set_facts(a, { deriving: false });
    await flush();
    assert.deepEqual(shown(), [null, null]);
    assert.equal(drawn, 1, 'the delay passing drew no content');
    t.disconnect();
    ctx.mock.timers.tick(10);
  });

  it('shows stale for held data its source cannot keep live, below updating, and nothing once cleared', async () => {
    const { s } = store();
    const a = answer(s, s.doc('item', 'st1'), { v: 1 });
    const t = track(stand_in(), (h) => { h.out = a.data.v; });
    const shown = () => [t.host.getAttribute('data-gad-state'), t.host.getAttribute('aria-busy')];
    assert.deepEqual(shown(), [null, null]);
    s.set_facts(a, { not_live: { why: 'watch refused' } });
    await flush();
    assert.deepEqual(shown(), ['stale', null]);
    s.set_facts(a, { deriving: true });
    await flush();
    assert.deepEqual(shown(), ['updating', 'true']);
    s.set_facts(a, { deriving: false, flux: { f1: { field: 'v' } } });
    await flush();
    assert.deepEqual(shown(), ['stale', null], 'above flux');
    s.set_facts(a, { not_live: null, flux: {} });
    await flush();
    assert.deepEqual(shown(), [null, null]);
    t.disconnect();
    await settled();
  });

  it('leaves a data-state another writer set, as ui-outlet marks the view it shows', async () => {
    const { s } = store();
    const a = answer(s, s.doc('item', 'vs1'), { v: 1 });
    const host = stand_in();
    host.setAttribute('data-state', 'staging');
    const t = track(host, (h) => { h.out = a.data.v; });
    const shown = () => [host.getAttribute('data-state'), host.getAttribute('data-gad-state')];
    assert.deepEqual(shown(), ['staging', null], 'through the first draw');
    s.set_facts(a, { lock: { why: 'closing' } });
    await flush();
    assert.deepEqual(shown(), ['staging', 'locked'], 'through a state change');
    host.setAttribute('data-state', 'active');
    s.set_facts(a, { lock: null });
    await flush();
    assert.deepEqual(shown(), ['active', null], 'through the return to normal');
    t.disconnect();
    await settled();
  });

  it('costs one state read per doc passing the delay, however many docs the host shows', async (ctx) => {
    ctx.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    let reads = 0;
    class Counted extends Doc {
      static kind = 'counted';
      get shown_state() { reads++; return super.shown_state; }
    }
    const cost = {};
    for (const [observed, waiting] of [[100, 10], [1000, 10], [1000, 100]]) {
      const s = new Store({ source: { sub() {}, unsub() {} } }).register(Counted);
      s.net.link = 'up';
      const docs = Array.from({ length: observed }, (_, i) => s.doc('counted', `${observed}-${waiting}-${i}`));
      const t = track(stand_in(), (h) => { h.out = docs.filter((d) => d.data !== undefined).length; });
      for (const doc of docs.slice(waiting)) answer(s, doc, { v: 1 });
      await flush();
      // Each waiting doc starts a millisecond after the last, so their delays end in separate
      // timer callbacks, with microtasks between, as answers reach a page one by one.
      for (const doc of docs.slice(0, waiting)) {
        s.set_facts(doc, { subscribed: true });
        ctx.mock.timers.tick(1);
        await flush();
      }
      const drawn = t.draws;
      ctx.mock.timers.tick(UPDATING_AFTER_MS - waiting - 2);
      await flush();
      assert.equal(t.host.getAttribute('data-gad-state'), 'initiating', 'not loading before the delay');
      reads = 0;
      for (let i = 0; i < waiting + 2; i++) { ctx.mock.timers.tick(1); await flush(); }
      cost[`${observed}x${waiting}`] = reads;
      assert.equal(t.host.getAttribute('data-gad-state'), 'loading');
      assert.equal(t.draws, drawn, 'the delay passing draws no content');
      t.disconnect();
    }
    // The cost follows the waiting docs alone: before, every one re-read the whole host.
    assert.deepEqual(cost, { '100x10': 10, '1000x10': 10, '1000x100': 100 });
    ctx.mock.timers.tick(10);
  });

  it('forgets a doc the draw stops reading and falls back when the highest rung clears', async () => {
    const { s } = store();
    const a = answer(s, s.doc('item', 'f1'), { v: 1 });
    const b = answer(s, s.doc('item', 'f2'), { v: 2 });
    const o = world.observable({ both: true });
    const t = track(stand_in(), (h) => { h.out = a.data.v + (o.both ? b.data.v : 0); });
    s.set_facts(a, { flux: { f1: { field: 'v' } } });
    s.set_facts(b, { lock: { why: 'closing' } });
    await flush();
    assert.equal(t.state, 'flux');
    s.set_facts(a, { flux: {} });
    await flush();
    assert.equal(t.state, 'locked', 'falls back to the rung another doc holds');
    o.both = false;
    await flush();
    assert.equal(t.state, '', 'a doc no longer drawn adds nothing');
    s.set_facts(b, { lock: null });
    s.set_facts(b, { deriving: true });
    await flush();
    assert.equal(t.state, '', 'nor moves the host when it changes');
    assert.equal(t.draws, 2);
    t.disconnect();
    await settled();
  });

  it('shows error for a draw that threw', () => {
    const t = track(stand_in(), () => { throw new Error('no'); });
    assert.equal(t.host.getAttribute('data-gad-state'), 'error');
    assert.equal(t.state, 'error');
    t.disconnect();
  });
});

describe('row', () => {
  it('draws a failing row\'s own error and keeps the others', () => {
    const rows = [1, 2, 3];
    const t = track(stand_in('list'), (h) => {
      h.out = rows.map((n) => row(() => { if (n === 2) throw new Error(`row ${n}`); return `r${n}`; }, (e) => `ERR ${e.message}`));
    });
    assert.deepEqual(t.host.out, ['r1', 'ERR row 2', 'r3']);
    assert.equal(t.error, null);
    assert.deepEqual(reported.map(([e, n]) => [e.message, n]), [['row 2', 'list']]);
    t.disconnect();
  });

  it('does not make the draw depend on what the reporter reads', async () => {
    const seen = world.observable({ n: 0 });
    configure({ report: () => seen.n });
    const t = track(stand_in(), (h) => { h.out = row(() => { throw new Error('bad row'); }, () => 'ERR'); });
    seen.n = 1;
    await flush();
    assert.equal(t.draws, 1);
    t.disconnect();
  });

  it('lets WAIT through to the host', () => {
    const t = track(stand_in(), (h) => { h.out = row(() => { throw WAIT; }); });
    assert.equal(t.waiting, true);
    t.disconnect();
  });
});

describe('the handle\'s name', () => {
  it('is the name given, else the localName, the constructor name or host', () => {
    class Panel {}
    const names = [
      [stand_in('h'), { name: 'list' }],
      [stand_in('h'), { name: '' }],
      [new Panel(), {}],
      [Object.create(null), {}],
    ].map(([host, settings]) => {
      const t = track(host, () => {}, settings);
      t.disconnect();
      return t.name;
    });
    assert.deepEqual(names, ['list', 'h', 'Panel', 'host']);
  });
});

describe('the default reporter', () => {
  it('logs the name and the thrown error when the name holds a format specifier', async (t) => {
    const log = t.mock.method(console, 'error', () => {});
    // A separate instance: `configure` cannot restore the default this file replaces.
    const fresh = await import('../gad/track.mjs?default-reporter');
    fresh.track(stand_in('h'), () => { throw new TypeError('bad'); }, { name: 'caf%c3%a9' }).disconnect();
    const printed = format(...log.mock.calls[0].arguments);
    assert.ok(printed.includes('caf%c3%a9'), printed);
    assert.ok(printed.includes('TypeError: bad'), printed);
  });
});

describe('a reporter that throws', () => {
  it('stops neither a row, a first draw nor the later reports of a flush', async () => {
    const heard = [];
    configure({ report: (e) => { heard.push(e.message); throw new Error('reporter failed'); } });
    const o = world.observable({ n: 0 });
    const hosts = ['a', 'b'].map((name) => track(stand_in(name), (h) => {
      h.out = row(() => { throw new Error(`row ${name}`); }, (e) => `ERR ${e.message}`);
      throw new Error(`draw ${name} ${o.n}`);
    }));
    assert.deepEqual(hosts.map((t) => [t.host.out, t.error.message]), [['ERR row a', 'draw a 0'], ['ERR row b', 'draw b 0']]);
    heard.length = 0;
    o.n = 1;
    await flush();
    assert.deepEqual(heard, ['row a', 'row b', 'draw a 1', 'draw b 1']);
    hosts.forEach((t) => t.disconnect());
  });
});

describe('an unchanged data-gad-state', () => {
  it('writes no attribute to the host', async () => {
    const { s } = store();
    const a = answer(s, s.doc('item', 'same'), { v: 1 });
    s.set_facts(a, { lock: { why: 'closing' } });
    const host = stand_in();
    const writes = [];
    const { setAttribute, removeAttribute } = host;
    host.setAttribute = (k, v) => { writes.push(k); setAttribute(k, v); };
    host.removeAttribute = (k) => { writes.push(k); removeAttribute(k); };
    const t = track(host, (h) => { h.out = a.data.v; });
    assert.deepEqual(writes, ['data-gad-state']);
    t.request_update();
    await settled();
    assert.equal(t.draws, 2);
    assert.deepEqual(writes, ['data-gad-state']);
    t.disconnect();
    await settled();
  });
});

describe('pace', () => {
  it('throttles a list host to one draw per interval', async (ctx) => {
    ctx.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const o = world.observable({ n: 0 });
    const t = track(stand_in(), (h) => { h.out = o.n; }, { pace: 100 });
    for (let i = 1; i <= 5; i++) { o.n = i; await flush(); }
    assert.equal(t.draws, 1, 'held until the interval passes');
    ctx.mock.timers.tick(100);
    await flush();
    assert.equal(t.draws, 2);
    assert.equal(t.host.out, 5, 'the latest value');
    t.disconnect();
  });

  it('drops the pending draw when a requested draw comes first', async (ctx) => {
    ctx.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const o = world.observable({ n: 0 });
    const t = track(stand_in(), (h) => { h.out = o.n; }, { pace: 100 });
    o.n = 1;
    await flush();
    ctx.mock.timers.tick(60);
    t.request_update();
    await flush();
    assert.deepEqual([t.draws, t.host.out], [2, 1]);
    o.n = 2;
    ctx.mock.timers.tick(40);
    await flush();
    assert.equal(t.draws, 2, 'the interval counts from the requested draw');
    ctx.mock.timers.tick(60);
    await flush();
    assert.deepEqual([t.draws, t.host.out], [3, 2]);
    t.disconnect();
  });

  it('draws once per display refresh with pace frame', async () => {
    const o = world.observable({ n: 0 });
    const t = track(stand_in(), (h) => { h.out = o.n; }, { pace: 'frame' });
    o.n = 1; await flush(); o.n = 2; await flush();
    assert.equal(t.draws, 1);
    await settled();
    assert.equal(t.draws, 2);
    assert.equal(t.host.out, 2);
    t.disconnect();
  });

  it('waits for one animation frame where there is one, and cancels it on disconnect', async () => {
    const globals = ['requestAnimationFrame', 'cancelAnimationFrame'].map((name) =>
      [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
    const frames = [];
    const cancelled = [];
    try {
      globalThis.requestAnimationFrame = (run) => frames.push(run);
      globalThis.cancelAnimationFrame = (id) => cancelled.push(id);
      const o = world.observable({ n: 0 });
      const t = track(stand_in(), (h) => { h.out = o.n; }, { pace: 'frame' });
      o.n = 1; await flush(); o.n = 2; await flush();
      assert.deepEqual([frames.length, t.draws], [1, 1]);
      frames[0]();
      await flush();
      assert.deepEqual([t.draws, t.host.out], [2, 2]);
      o.n = 3;
      t.disconnect();
      assert.deepEqual(cancelled, [2]);
      await settled();
    } finally {
      for (const [name, descriptor] of globals) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete globalThis[name];
      }
    }
  });
});

describe('the development write guard', () => {
  it('refuses a write to a doc from a draw, and lets a prepared value write its own', () => {
    configure({ development: true });
    class Counted extends Doc { static kind = 'counted'; static prepared = { twice() { return (this.data?.n ?? 0) * 2; } }; }
    const s = new Store().register(Counted);
    const doc = s.local('counted', 'c', { n: 2 });
    const t = track(stand_in(), (h) => { h.out = doc.twice; });
    assert.equal(t.host.out, 4, 'the prepared value wrote $twice from its own repeater');
    const bad = track(stand_in('bad'), () => { doc.acknowledge(); });
    assert.match(bad.error.message, /a draw wrote counted#c\.acknowledged/);
    t.disconnect(); bad.disconnect();
  });

  it('refuses every array method that changes an observable array, and names the method', () => {
    configure({ development: true });
    const calls = { push: [4], unshift: [0], pop: [], shift: [], splice: [0, 1], sort: [], reverse: [], fill: [0], copyWithin: [0, 1] };
    const { list } = world.deeplyObservable({ list: [3, 1, 2] });
    for (const [method, args] of Object.entries(calls)) {
      const bad = track(stand_in('bad'), () => { list[method](...args); });
      assert.match(bad.error?.message ?? 'not refused', new RegExp(`a draw wrote \\(observable\\)\\.${method}:`));
      bad.disconnect();
    }
    assert.deepEqual([...list], [3, 1, 2], 'a refused method changes nothing');
    list.push(4);
    assert.deepEqual([...list], [3, 1, 2, 4], 'outside a draw it goes through');
  });

  it('keeps the check an observable array has of its own', () => {
    configure({ development: true });
    const list = world.observable([]);
    const asked = [];
    world.innerMeta(list).checkWrite = (key, value, operation) => { asked.push([key, value, operation]); };
    list.push(1);
    list[0] = 2;
    assert.deepEqual(asked, [[undefined, undefined, 'push'], [undefined, 1, 'add'], ['0', 2, 'set']]);
    const bad = track(stand_in('bad'), () => { list.push(3); });
    assert.match(bad.error?.message ?? 'not refused', /a draw wrote \(observable\)\.push:/);
    assert.deepEqual([...list], [2]);
    bad.disconnect();
  });

  it('lets the write through when not in development', () => {
    const o = world.observable({ n: 0 });
    const t = track(stand_in(), () => { world.withoutRecording(() => { o.n = 1; }); });
    assert.equal(t.error, null);
    assert.equal(o.n, 1);
    t.disconnect();
  });
});

describe('request_update and the reasons', () => {
  it('redraws on request and keeps the newest reasons', async () => {
    const t = track(stand_in(), () => {});
    for (let i = 0; i < REASONS_KEPT + 4; i++) t.request_update(`r${i}`);
    await flush();
    assert.equal(t.draws, 2, 'requests in one task draw once');
    assert.equal(t.reasons.length, REASONS_KEPT);
    assert.equal(t.reasons.at(-1), `r${REASONS_KEPT + 3}`);
    t.disconnect();
  });
});

describe('draw causes', () => {
  afterEach(() => configure({ diagnostics: false }));

  it('name the doc and field that woke a deferred draw, of two docs the host reads', async () => {
    configure({ diagnostics: true });
    const { s } = store();
    const a = answer(s, s.doc('item', 'a'), { title: 'a' });
    const b = answer(s, s.doc('item', 'b'), { title: 'b' });
    const t = track(stand_in(), (h) => { h.out = a.data.title + b.data.title; }, { pace: 1 });
    await settled();
    s.apply(b, { data: { title: 'B' } });
    assert.equal(t.draws, 1, 'the draw waits for its slot');
    await settled();
    assert.deepEqual(t.causes, [
      { reason: 'connect', draw: 1 },
      { reason: 'change', draw: 2, from: 'item#b', field: 'doc_db' },
    ]);
    t.disconnect();
    await settled();
  });

  it('cover requests and other observables, within the reasons bound', async () => {
    configure({ diagnostics: true });
    const o = world.observable({ n: 0 });
    const t = track(stand_in(), (h) => { h.out = o.n; });
    t.request_update('resize');
    await flush();
    o.n = 1;
    await flush();
    assert.deepEqual(t.causes.slice(1), [
      { reason: 'resize', draw: 2 },
      { reason: 'change', draw: 3, from: '(observable)', field: 'n' },
    ]);
    for (let i = 0; i < REASONS_KEPT; i++) t.request_update(`r${i}`);
    assert.deepEqual(t.causes.map((c) => c.reason), t.reasons);
    t.disconnect();
  });

  it('leave draws and dependencies unchanged, the writer\'s too, and are not recorded when off', async () => {
    const run = async (diagnostics) => {
      configure({ diagnostics });
      const { s } = store();
      const doc = answer(s, s.doc('item', 'w'), { title: 'v1' });
      const trigger = world.observable({ title: 'v1' });
      const t = track(stand_in(), (h) => { h.out = doc.data.title; });
      const writer = world.repeat(() => { const { title } = trigger; doc.doc_db = Object.freeze({ title }); });
      trigger.title = 'v2';
      await settled();
      // The dependency set is the contract here: an extra read of something that
      // never changes would show in no draw.
      const seen = {
        draws: t.draws,
        drawn: observed_by(t.recorder),
        written: world.sourcesOf(writer).map((r) => r.key),
        causes: t.causes.length,
      };
      world.retractRepeater(writer);
      t.disconnect();
      await settled();
      return seen;
    };
    const off = await run(false);
    const on = await run(true);
    assert.deepEqual([off.causes, on.causes], [0, 2]);
    assert.deepEqual([on.draws, on.written, on.drawn.length], [off.draws, off.written, off.drawn.length]);
    assert.equal(on.draws, 2);
  });
});

describe('a draw that returns early while its host is inactive', () => {
  // A page whose tabs say which panel is shown; `active` is a plain getter that reads them.
  const page = () => {
    const tabs = world.observable({ current: 'other' });
    return { tabs, panel: { get active() { return tabs.current === 'panel'; } } };
  };

  it('subscribes nothing until active, and then draws', async () => {
    const { s, log } = store({ max_idle: 64 });
    const { tabs, panel } = page();
    const host = stand_in('panel');
    const t = track(host, (h) => { if (!panel.active) return; h.out = s.doc('item', 'a1').data?.title ?? 'empty'; });
    await settled();
    assert.deepEqual([t.draws, host.out, log], [1, undefined, []]);

    answer(s, s.peek('item', 'a1'), { title: 'first' });
    tabs.current = 'panel';
    await settled();
    assert.deepEqual([t.draws, host.out, log], [2, 'first', ['sub item#a1']]);
    t.disconnect();
    await settled();
  });

  it('observes the condition alone, however many docs it drew, and draws current values when active again', async () => {
    const { s, log } = store({ max_idle: Infinity });
    const { tabs, panel } = page();
    tabs.current = 'panel';
    const docs = Array.from({ length: 50 }, (_, i) => answer(s, s.peek('item', `n${i}`), { title: 'v1' }));
    const host = stand_in('panel');
    const t = track(host, (h) => { if (!panel.active) return; h.out = docs.map((d) => s.doc('item', d.key).data.title).join(''); });
    await settled();
    log.length = 0;

    tabs.current = 'other';
    await settled();
    assert.deepEqual([docs[0].live, docs[0].cached, log], [true, false, []], 'its docs stay subscribed');

    for (const doc of docs) s.apply(doc, { data: { title: 'v2' } });
    s.set_facts(docs[0], { deriving: true });
    await settled();
    assert.deepEqual([t.draws, host.out, host.getAttribute('data-gad-state')], [2, 'v1'.repeat(50), null]);

    tabs.current = 'panel';
    await settled();
    assert.deepEqual([t.draws, host.out, host.getAttribute('data-gad-state'), log], [3, 'v2'.repeat(50), 'updating', []]);
    t.disconnect();
    await settled();
  });

  it('leaves a host inside it drawing, unless that host asks its container', async () => {
    const { s } = store({ max_idle: Infinity });
    const { tabs, panel } = page();
    tabs.current = 'panel';
    const doc = answer(s, s.peek('item', 'in'), { title: 'v1' });
    const row = { get active() { return panel.active; } };
    const plain = stand_in('plain');
    const asking = stand_in('asking');
    let inner;
    const outer = track(stand_in('panel'), () => {
      if (!panel.active) return;
      inner ??= [
        track(plain, (h) => { h.out = doc.data.title; }),
        track(asking, (h) => { if (!row.active) return; h.out = doc.data.title; }),
      ];
    });
    tabs.current = 'other';
    await settled();
    s.apply(doc, { data: { title: 'v2' } });
    await settled();
    assert.deepEqual([plain.out, asking.out], ['v2', 'v1']);
    tabs.current = 'panel';
    await settled();
    assert.equal(asking.out, 'v2');
    for (const t of [outer, ...inner]) t.disconnect();
    await settled();
  });

  it('is not what DOM hidden does: a hidden host keeps drawing', async () => {
    const o = world.observable({ n: 0 });
    const host = stand_in('bare');
    host.hidden = true;
    const t = track(host, (h) => { h.out = o.n; });
    o.n = 1;
    await flush();
    assert.equal(host.out, 1);
    t.disconnect();
  });
});

describe('a doc the draw kept in a variable', () => {
  it('is subscribed again when its data is read after the store released it', async () => {
    const { s, log } = store({ max_idle: Infinity });
    const tabs = world.observable({ shown: true });
    const doc = answer(s, s.doc('item', 'kept'), { title: 'v1' });
    const t = track(stand_in('kept'), (h) => { if (!tabs.shown) return; h.out = doc.data.title; });
    await settled();
    tabs.shown = false;
    await settled();
    assert.equal(s.evict_idle(), 1);
    tabs.shown = true;
    await settled();
    assert.deepEqual(log, ['sub item#kept', 'unsub item#kept', 'sub item#kept']);
    t.disconnect();
    await settled();
  });

  it('is subscribed again when only its members or its state are read', async () => {
    const { s, log } = store({ max_idle: Infinity });
    for (const field of ['members', 'state']) {
      const doc = answer(s, s.doc('item', field), { title: 'v1' });
      await settled();
      s.evict_idle();
      const t = track(stand_in(field), () => doc[field]);
      await settled();
      assert.deepEqual([log.at(-1), world.hasObservers(doc, 'doc_db')], [`sub item#${field}`, true]);
      t.disconnect();
      await settled();
    }
  });

  it('is not released to make room while the draw observes it', async () => {
    const { s, log } = store({ max_idle: 1 });
    const doc = answer(s, s.doc('item', 'kept'), { title: 'v1' });
    await settled();
    const t = track(stand_in('kept'), (h) => { h.out = doc.data.title; });
    for (const key of ['x', 'y']) { s.doc('item', key); await settled(); }
    assert.deepEqual([doc.live, log.filter((l) => l.startsWith('unsub'))], [true, ['unsub item#x']]);
    t.disconnect();
    await settled();
  });
});

describe('settled', () => {
  it('resolves after the draw flush and the release checks', async () => {
    const { s, log } = store();
    answer(s, s.doc('item', 'z'), { v: 1 });
    const t = track(stand_in(), (h) => { h.out = s.doc('item', 'z').data.v; });
    t.disconnect();
    assert.equal(s.pending_checks > 0 || log.length === 1, true);
    await settled();
    assert.equal(s.pending_checks, 0);
    assert.deepEqual(log, ['sub item#z', 'unsub item#z']);
  });
});

describe('failures and reconnects inside one host', () => {
  it('watches every drawn doc when one doc\'s state throws, and reports that and the draw\'s error', async () => {
    class Faulty extends Doc { static kind = 'faulty'; get kind_lock() { throw new Error('lock failed'); } }
    const { s } = store();
    s.register(Faulty);
    const a = answer(s, s.doc('faulty', 'a'), { v: 1 });
    const b = answer(s, s.doc('item', 'b'), { v: 2 });
    const t = track(stand_in('h'), (h) => { h.out = a.data.v + b.data.v; throw new Error('draw failed'); });
    assert.deepEqual(reported.map(([e, n]) => [e.message, n]), [['draw failed', 'h'], ['lock failed', 'h']]);
    assert.equal(t.state, 'error');
    const other = track(stand_in('reader'), (h) => { h.out = a.data.v + b.data.v; });
    s.set_facts(b, { lock: { why: 'closing' } });
    await flush();
    assert.equal(other.state, 'locked', 'the doc after the failed one is watched');
    t.disconnect(); other.disconnect();
  });

  it('releases the docs of a draw that disconnects its own host', async () => {
    const { s, log } = store();
    const doc = answer(s, s.doc('item', 'self'), { v: 1 });
    let leave = false;
    let handle;
    handle = track(stand_in(), (h) => {
      h.out = doc.data.v;
      if (leave) handle.disconnect();
    });
    await settled();
    leave = true;
    handle.request_update();
    await settled();
    assert.deepEqual(log, ['sub item#self', 'unsub item#self']);
    s.apply(doc, { data: { v: 2 } });
    await settled();
    assert.equal(handle.draws, 2);
  });

  it('keeps one recorder when a draw disconnects and reconnects its host', async () => {
    const o = world.observable({ n: 0 });
    let move = false;
    let handle;
    handle = track(stand_in(), (h) => {
      if (move) { move = false; handle.disconnect(); handle.connect(); }
      h.out = o.n;
    });
    move = true;
    handle.request_update();
    await flush();
    const drawn = handle.draws;
    const woken = () => handle.reasons.filter((r) => r === 'change').length;
    o.n = 1;
    await flush();
    assert.equal(woken(), 1, 'one change wakes one recorder');
    assert.equal(handle.draws, drawn + 1);
    handle.disconnect();
  });

  it('describes the outer draw, not the one nested in it that failed or waited', async () => {
    for (const thrown of [new Error('inner failed'), WAIT]) {
      let step = '';
      let handle;
      handle = track(stand_in(), () => {
        if (step === 'move') { step = 'throw'; handle.disconnect(); handle.connect(); return; }
        if (step === 'throw') { step = ''; throw thrown; }
      });
      step = 'move';
      handle.request_update();
      await flush();
      assert.deepEqual([handle.error, handle.waiting, handle.state], [null, false, '']);
      handle.disconnect();
    }
  });
});
