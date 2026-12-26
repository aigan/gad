// One page's world for a demo: a source that owns the docs, an in-memory hub that serves it
// (gad/hub.mjs), and tabs that each have a store and a link of their own. Everything runs in
// the page; a real page passes websocket_transport(url) to its Link instead of in_memory.
//
//   const world = make_world({
//     kinds: [Item],                                   // the page's kinds, registered in every tab
//     docs: [{ kind: 'item', key: 'i1', data: { name: 'Milk' } }],
//     actions: { item: { rename({ name }, tx) { tx.set(this, { name }); } } },
//   });
//   const ann = world.tab('ann');                      // {name, actor, store, link, conns}
//   …draw with track(host, () => ann.store.doc('item', 'i1') …)…
//   world.stop();                                      // every link stopped
import { relations_of } from '../../gad/doc.mjs';
import { Store } from '../../gad/store.mjs';
import { Hub, Source } from '../../gad/hub.mjs';
import { Link } from '../../gad/link.mjs';
import { in_memory } from './in-memory.mjs';

/**
 * `authorize` names a handler per kind, as a Source takes it; a kind of `docs` or `actions`
 * it leaves out allows every actor, so a demo that is not about refusal need not say so.
 * `sources` are added to the hub beside the world's own (a SessionSource, say), `source` and
 * `hub` are more options for each, `store` options for every tab's Store, and `link` more options
 * for every tab's Link.
 */
export function make_world({ kinds = [], docs = [], actions = {}, authorize = {}, owner = 'demo', sources = [], source: source_opts = {}, hub: hub_opts = {}, store: store_opts = {}, link: link_opts = {} } = {}) {
  const open = Object.fromEntries([...docs.map((doc) => doc.kind), ...Object.keys(actions)].map((kind) => [kind, () => true]));
  const source = new Source({ owner, ver_base: 'A', ver_g: 1, docs, actions, authorize: { ...open, ...authorize }, ...source_opts });
  const relations = Object.fromEntries(kinds.map((Kind) => [Kind.kind, relations_of(Kind)]));
  let generation = 1;
  const new_hub = () => new Hub({ ver_base: `H${generation}`, sources: [source, ...sources], relations, auto: true, ...hub_opts });
  let hub = new_hub();
  let delay_ms = 0;
  const tabs = [];

  return {
    source, tabs,
    /** The hub that takes new connections now. */
    hub: () => hub,
    /** Every message on every connection takes `ms` from now on: a slow hub. */
    slow(ms) { delay_ms = ms; },
    /** A tab: its own store and link, connected as `actor`, on `device` when one is given. */
    tab(name, { actor = `user:${name}`, device = null, kinds: own = kinds, start = true, store: tab_store = {}, ...more } = {}) {
      const store = new Store({ ...store_opts, ...tab_store }).register(...own);
      const { transport, conns } = in_memory(() => hub, { actor, device, delay: () => delay_ms });
      const link = new Link({ store, transport, tab: name, retry_ms: 50, ...link_opts, ...more });
      if (start) link.start();
      const tab = { name, actor, store, link, conns,
        /** Drops this tab's connection the way a lost socket does; its link reconnects by itself. */
        drop() { conns.at(-1)?.close(); } };
      tabs.push(tab);
      return tab;
    },
    /** A new hub takes new connections; the old one says offline and drains. Resolves to its stop report. */
    upgrade({ timeout = 5000 } = {}) {
      const old = hub;
      generation += 1;
      hub = new_hub();
      return old.stop({ timeout });
    },
    /** Stops every tab's link. A demo returns this as its undo. */
    stop() { for (const tab of tabs) tab.link.stop(); },
  };
}
