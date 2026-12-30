// Scenarios a page meets that gad/README.md § Patterns for a page names no
// pattern for. Each one is written as a consumer writes a page: kinds, a
// Source behind a Hub, a Store with its Link, and `track` hosts. A change to
// Gad, or to the engine it runs on, that breaks one fails here.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { world, detached } from '../gad/engine.mjs';
import { Doc } from '../gad/doc.mjs';
import { Store } from '../gad/store.mjs';
import { Hub, Source } from '../gad/hub.mjs';
import { Link } from '../gad/link.mjs';
import { track, settled, configure } from '../gad/track.mjs';
import { in_memory, subscribed_of, until } from './support/link.mjs';
import { stand_in } from './support/host.mjs';

// @tt-exercises gad/memory-source.mjs

/**
 * A page on a hub of its own: a source that holds `docs`, and a store of
 * `kinds` with its link, started. `sent(type)` lists the docs the link sent
 * that request for, as `kind/key` in the order sent. `hub_subs()` lists the
 * docs the hub subscribes for the page's newest connection, sorted.
 */
function page(kinds, docs, { store: store_opts = { max_idle: 0 } } = {}) {
  const source = new Source({ owner: 'r1', ver_base: 'A', ver_g: 1, docs });
  const hub = new Hub({ ver_base: 'H1', sources: [source], auto: true });
  const store = new Store(store_opts).register(...kinds);
  const { transport, conns } = in_memory(() => hub);
  const messages = [];
  const recorded = (handlers) => {
    const t = transport(handlers);
    return { ...t, send: (msg) => { messages.push(msg); t.send(msg); } };
  };
  const link = new Link({ store, transport: recorded, retry_ms: 1 });
  link.start();
  return {
    source, hub, store, link, conns,
    sent: (type) => messages.filter((m) => m.type === type).map((m) => `${m.kind}/${m.key}`),
    hub_subs: () => subscribed_of(conns.at(-1), docs.map((d) => `${d.kind}/${d.key}`)).sort(),
  };
}

// What a host shows of the docs it drew: its `data-gad-state` and `aria-busy`.
const shown = (t) => [t.host.getAttribute('data-gad-state'), t.host.getAttribute('aria-busy')];

// Every error a draw reported, as `host: message`. Each scenario ends with none.
const failures = [];
beforeEach(() => {
  failures.length = 0;
  configure({ development: false, report: (error, handle) => failures.push(`${handle?.name}: ${error?.message ?? error}`) });
});
afterEach(async () => {
  await settled();
  assert.deepEqual(failures, [], 'no draw failed');
});

describe('values named causality and timelines', () => {
  // Before @liquefy/reactive 4.0 an observable answered these two names with its own bookkeeping,
  // so a getter of either name never ran.
  class Note extends Doc {
    static kind = 'note';
    static relations = { timelines: { kind: 'plan' } };
    static computed = { causality() { return this.data && `because ${this.data.causality}`; } };
  }
  class Plan extends Doc {
    static kind = 'plan';
    static prepared = { timelines() { return this.data?.steps.length; } };
  }

  it('a host draws a computed value, a relation, a prepared value and data fields of those names, and draws each again when a source commit changes it', async () => {
    const p = page([Note, Plan], [
      { kind: 'note', key: 'n1', data: { causality: 'rain', timelines: 'p1' } },
      { kind: 'plan', key: 'p1', data: { causality: 'budget', steps: ['a', 'b'] } },
      { kind: 'plan', key: 'p2', data: { causality: 'scope', steps: ['a'] } },
    ]);
    const t = track(stand_in('note'), (h) => {
      const note = p.store.doc('note', 'n1');
      h.fields = note.data && `${note.data.causality} ${note.data.timelines}`;
      h.computed = String(note.causality);
      const plan = note.timelines;
      h.plan = plan && `${plan.key}: ${plan.data.causality}, ${plan.timelines} steps`;
    });
    try {
      await until(() => t.host.fields === 'rain p1', 'the note drawn with its data fields');
      assert.equal(t.host.computed, 'because rain', 'the getter named causality is the kind\'s computed value');
      await until(() => t.host.plan === 'p1: budget, 2 steps', 'the plan that the relation named timelines gives');
      await settled();
      assert.deepEqual(p.hub_subs(), ['note/n1', 'plan/p1']);

      p.source.commit([{ kind: 'note', key: 'n1', patch: { causality: 'snow' } }]);
      await until(() => t.host.computed === 'because snow', 'the computed value drawn again for the note\'s commit');
      assert.equal(t.host.fields, 'snow p1');

      p.source.commit([{ kind: 'plan', key: 'p1', patch: { causality: 'time', steps: ['a', 'b', 'c'] } }]);
      await until(() => t.host.plan === 'p1: time, 3 steps', 'the related doc\'s field and prepared value drawn again for its commit');

      p.source.commit([{ kind: 'note', key: 'n1', patch: { timelines: 'p2' } }]);
      await until(() => t.host.plan === 'p2: scope, 1 steps', 'the relation following the data field of its name to another plan');
      assert.equal(t.host.fields, 'snow p2');
      await settled();
      await until(() => p.link.open.size === 0, 'the requests answered');
      assert.deepEqual([p.hub_subs(), p.sent('unsub')], [['note/n1', 'plan/p2'], ['plan/p1']], 'the plan the note no longer names is released');

      t.disconnect();
      await settled();
      await until(() => p.hub_subs().length === 0, 'the host gone, the hub to end every subscription');
    } finally {
      t.disconnect();
      await settled();
      p.link.stop();
    }
  });
});

describe('a sole reader and its subscription', () => {
  class Card extends Doc {
    static kind = 'card';
    static computed = { label() { return this.data?.title.toUpperCase(); } };
  }
  const cards = () => [
    { kind: 'card', key: 'a', data: { title: 'a' } },
    { kind: 'card', key: 'b', data: { title: 'b' } },
  ];

  // A page reads a doc from a `track` host, or from a detached repeater when the code draws
  // nothing. The two leave the doc differently observed while they run again for another input.
  // A host keeps a second recorder on each doc it drew, to set `data-gad-state`, so the doc keeps
  // an observer through the redraw. A repeater drops what it read before it runs again, so its
  // doc has no observer until that run reads it, and the store's release check has to wait for it.
  const readers = {
    'track host': (fn) => {
      const t = track(stand_in('card'), (h) => { h.out = fn(); });
      return { out: () => t.host.out, runs: () => t.draws, stop: () => t.disconnect() };
    },
    'detached repeater': (fn) => {
      const seen = { out: undefined, runs: 0 };
      const r = detached(() => { seen.runs++; seen.out = fn(); });
      return { out: () => seen.out, runs: () => seen.runs, stop: () => r.dispose() };
    },
  };

  for (const [via, read] of Object.entries(readers)) {
    it(`a sole ${via} that reads only a computed value keeps its one sub through six more runs, and its doc is unsubscribed when it leaves`, async () => {
      const p = page([Card], cards());
      const local = world.observable({ n: 0 });
      const reader = read(() => `${local.n}: ${p.store.doc('card', 'a').label}`);
      const on_the_wire = () => [p.sent('sub'), p.sent('unsub'), p.hub_subs()];
      try {
        await until(() => reader.out() === '0: A', 'the card read with its data');
        await settled();
        assert.deepEqual(on_the_wire(), [['card/a'], [], ['card/a']],
          'the link sent one sub for the card and no unsub while its data arrived');

        const before = reader.runs();
        for (let n = 1; n <= 6; n++) { local.n = n; await settled(); }
        assert.deepEqual([reader.runs(), reader.out()], [before + 6, '6: A'], 'one run for each write to the local observable');
        assert.deepEqual(on_the_wire(), [['card/a'], [], ['card/a']],
          'the link sent nothing more: each run left the doc subscribed, with no unsub and no second sub');

        p.source.commit([{ kind: 'card', key: 'a', patch: { title: 'a2' } }]);
        await until(() => reader.out() === '6: A2', 'the hub still sending the doc\'s changes');
        await settled();
        assert.deepEqual(on_the_wire(), [['card/a'], [], ['card/a']], 'the run for the doc\'s own change sent nothing either');

        reader.stop();
        await settled();
        assert.deepEqual([p.sent('sub'), p.sent('unsub')], [['card/a'], ['card/a']],
          'the reader gone, the link sent the one unsub');
        await until(() => p.hub_subs().length === 0, 'the hub to end the subscription');
      } finally {
        reader.stop();
        await settled();
        p.link.stop();
      }
    });
  }

  // The reader of doc.id is a detached repeater. A `track` host that drew only doc.id would keep
  // the doc subscribed: to set `data-gad-state` it reads the state of every doc its draw touched,
  // and that read observes the doc's data.
  it('a detached repeater that reads only doc.id does not keep the doc subscribed, beside a host whose computed value does', async () => {
    const p = page([Card], cards());
    const s = p.store;
    const named = [];
    const reader = track(stand_in('reader'), (h) => { h.out = s.doc('card', 'a').label; });
    const namer = detached(() => { named.push(s.doc('card', 'b').id); });
    try {
      assert.deepEqual(named, ['card#b']);
      await until(() => reader.host.out === 'A', 'the computed value drawn');
      await settled();
      assert.deepEqual(p.sent('unsub'), ['card/b'],
        'reading doc.id observes none of the doc\'s data: the store released card b and kept card a');
      await until(() => p.link.open.size === 0, 'the unsub answered');
      assert.deepEqual(p.hub_subs(), ['card/a']);

      // One commit changes both cards: the hub sends the page the card it subscribes and not the other.
      p.source.commit([{ kind: 'card', key: 'a', patch: { title: 'a2' } }, { kind: 'card', key: 'b', patch: { title: 'b2' } }]);
      await until(() => reader.host.out === 'A2', 'the subscribed card drawn again');
      assert.deepEqual([named, s.peek('card', 'b').data], [['card#b'], { title: 'b' }],
        'the reader of doc.id did not run again, and the released card keeps the data it had');

      reader.disconnect();
      namer.dispose();
      await settled();
      await until(() => p.hub_subs().length === 0, 'both readers gone, the hub to end every subscription');
    } finally {
      reader.disconnect();
      namer.dispose();
      await settled();
      p.link.stop();
    }
  });
});

describe('explain and data-gad-state through the link', () => {
  // `heading` reads another computed value of its own doc and, through the relation `tree`, a
  // computed value of a second doc. Every getter it passes is on a prototype: the only stored
  // fields it reads are the two docs' data.
  class Session extends Doc {
    static kind = 'session';
    static relations = { tree: { kind: 'tree' } };
    static computed = {
      title() { return this.data?.title; },
      heading() { const tree = this.tree; return tree && `${this.title} on ${tree.label}`; },
    };
  }
  class Tree extends Doc {
    static kind = 'tree';
    static computed = { label() { return this.data?.name.toUpperCase(); } };
  }
  const docs = () => [
    { kind: 'session', key: 's1', data: { title: 'Fix', tree: 't1' } },
    { kind: 'tree', key: 't1', data: { name: 'main' } },
  ];
  const INPUTS = ['session#s1.doc_db', 'tree#t1.doc_db'];

  it('explain() names the two docs\' data as the inputs of a computed value that reads another computed value and a relation, and leaves nothing subscribed', async () => {
    const p = page([Session, Tree], docs());
    const s = p.store;
    const t = track(stand_in('heading'), (h) => { h.out = s.doc('session', 's1').heading; });
    try {
      await until(() => t.host.out === 'Fix on MAIN', 'the heading drawn');
      await settled();
      const session = s.peek('session', 's1');
      const drawn = t.draws;
      assert.deepEqual(session.explain('heading'), { name: 'session#s1.heading', inputs: INPUTS, value: 'Fix on MAIN' },
        'the stored fields the value read, and none of the getters it passed');
      await settled();
      assert.deepEqual([p.sent('sub').sort(), p.sent('unsub'), t.draws], [['session/s1', 'tree/t1'], [], drawn],
        'explaining a value the host holds sends nothing and draws nothing');

      p.source.commit([{ kind: 'tree', key: 't1', patch: { name: 'trunk' } }]);
      await until(() => t.host.out === 'Fix on TRUNK', 'the heading drawn again for the related doc\'s commit');
      assert.deepEqual(session.explain('heading'), { name: 'session#s1.heading', inputs: INPUTS, value: 'Fix on TRUNK' });

      t.disconnect();
      await settled();
      await until(() => p.link.open.size === 0, 'the requests answered');
      assert.deepEqual([p.sent('unsub').sort(), p.hub_subs()], [['session/s1', 'tree/t1'], []], 'both docs released with their only reader');
      // With no reader left, explain() itself reaches the tree through the relation, which subscribes it.
      assert.deepEqual(session.explain('heading').inputs, INPUTS);
      await settled();
      await until(() => p.link.open.size === 0, 'the requests answered');
      assert.deepEqual([p.sent('sub').filter((id) => id === 'tree/t1').length, p.sent('unsub').filter((id) => id === 'tree/t1').length, p.hub_subs()], [2, 2, []],
        'explain() observed nothing, so the store released the tree again');
    } finally {
      t.disconnect();
      await settled();
      p.link.stop();
    }
  });

  it('a host that reads only a computed value shows updating while the doc its relation names is not yet live, and no state once it is', async () => {
    const p = page([Session, Tree], docs());
    const s = p.store;
    const loaded = Promise.withResolvers();
    // The sidebar keeps the session live throughout and never reads the tree.
    const sidebar = track(stand_in('sidebar'), (h) => { h.out = s.doc('session', 's1').title; });
    const first = track(stand_in('first'), (h) => { h.out = s.doc('session', 's1').heading; });
    let t = null;
    try {
      await until(() => first.host.out === 'Fix on MAIN', 'the heading drawn once');
      first.disconnect();
      await settled();
      await until(() => p.link.open.size === 0, 'the requests answered');
      assert.deepEqual([p.sent('unsub'), p.hub_subs()], [['tree/t1'], ['session/s1']], 'the tree is released with its only reader, and keeps its data');

      // The source's `load` for the tree stays pending until `loaded` resolves. The hub answers the
      // page's request for the tree only then, so until then the tree stays unconfirmed.
      p.source.load = ({ kind }) => (kind === 'tree' ? loaded.promise : undefined);
      const tree = s.peek('tree', 't1');
      t = track(stand_in('heading'), (h) => { h.out = s.doc('session', 's1').heading; });
      await until(() => p.link.open.size === 1, 'the tree asked for again');
      await settled();
      assert.deepEqual([t.host.out, tree.live, shown(t)], ['Fix on MAIN', false, ['updating', 'true']],
        'drawn from the data the tree kept, and marked for the doc the computed value reached');
      assert.deepEqual(shown(sidebar), [null, null], 'the host that reads only the session shows no state');

      loaded.resolve();
      await until(() => shown(t)[0] === null, 'the state cleared');
      assert.deepEqual([tree.live, shown(t), t.draws], [true, [null, null], 1],
        'the tree confirmed unchanged: the mark goes and nothing is drawn again');

      p.source.commit([{ kind: 'tree', key: 't1', patch: { name: 'trunk' } }]);
      await until(() => t.host.out === 'Fix on TRUNK', 'the heading drawn again for the related doc\'s commit');

      for (const host of [sidebar, first, t]) host.disconnect();
      await settled();
      await until(() => p.hub_subs().length === 0, 'every host gone, the hub to end every subscription');
    } finally {
      loaded.resolve();
      for (const host of [sidebar, first, t]) host?.disconnect();
      await settled();
      p.link.stop();
    }
  });
});

describe('inactive hosts and unused subscriptions', () => {
  class Repo extends Doc { static kind = 'repo'; }

  it('starts inactive without subscribing, keeps hidden panels warm through commits, and drops idle subs on reconnect', async () => {
    const p = page([Repo], [
      { kind: 'repo', key: 'alpha', data: { rev: 1 } },
      { kind: 'repo', key: 'beta', data: { rev: 10 } },
    ], { store: {} });
    const shown = world.observable({ beta: false });
    const ha = track(stand_in('alpha'), (h) => { h.out = p.store.doc('repo', 'alpha').data?.rev ?? null; });
    const hb = track(stand_in('beta'), (h) => { if (!shown.beta) return; h.out = p.store.doc('repo', 'beta').data?.rev ?? null; });
    try {
      await until(() => ha.host.out === 1, 'active repo drawn');
      await settled();
      assert.deepEqual([hb.draws, p.sent('sub'), p.hub_subs()], [1, ['repo/alpha'], ['repo/alpha']], 'inactive repo panel never subscribes');

      shown.beta = true;
      await until(() => hb.host.out === 10, 'beta drawn on show');
      assert.deepEqual(p.hub_subs(), ['repo/alpha', 'repo/beta']);

      shown.beta = false;
      await settled();
      assert.deepEqual([p.sent('unsub'), p.hub_subs()], [[], ['repo/alpha', 'repo/beta']], 'beta stays warm in default cache');
      const beta_draws = hb.draws;
      p.source.commit([{ kind: 'repo', key: 'beta', data: { rev: 11 } }]);
      await until(() => p.store.peek('repo', 'beta').data?.rev === 11, 'beta updated quietly');
      await settled();
      assert.deepEqual([hb.draws, hb.host.out], [beta_draws, 10], 'beta stayed paused');

      shown.beta = true;
      await settled();
      assert.deepEqual([hb.host.out, p.sent('sub')], [11, ['repo/alpha', 'repo/beta']], 're-showing beta draws 11 without re-subscribing');

      shown.beta = false;
      await settled();
      for (const c of [...p.hub.conns]) p.hub.close(c, { code: 1006 });
      await until(() => p.conns.length === 2 && p.link.current?.welcomed && p.link.open.size === 0, 'reconnected');
      assert.deepEqual(p.hub_subs(), ['repo/alpha'], 'reconnect drops idle beta');
      assert.deepEqual([p.store.peek('repo', 'beta').live, p.store.peek('repo', 'beta').cached], [false, true]);
    } finally {
      ha.disconnect();
      hb.disconnect();
      await settled();
      p.link.stop();
    }
  });
});
