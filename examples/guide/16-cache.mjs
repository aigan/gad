// Step 16: coming back. A Cache keeps the docs a tab's link confirmed in the browser's IndexedDB.
// The next visit draws from it before the link is up, and the hub then confirms or replaces
// each doc. The hub of this page lives in the page, so two buttons play closing the page and
// opening it again: each visit gets a store, a link and a cache of its own, as a reload gives.
import { Doc } from '../../gad/doc.mjs';
import { Collection } from '../../gad/collection.mjs';
import { track } from '../../gad/track.mjs';
import { Cache } from '../../gad/cache.mjs';
import { make_world } from '../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }
class ShoppingList extends Collection { static kind = 'list'; }
const DB = 'gad-guide-16'; // the IndexedDB database; a real page can leave the name out

export default async function demo(stage) {
  stage.innerHTML = `
    <div class="row"><label><input type="checkbox" id="slow"> Slow hub: 1 s a message</label></div>
    <div class="row"><button id="close">Ann closes the page</button><button id="open">Ann opens the page again</button></div>
    <div class="row"><button id="commit">The source renames the first item</button></div>
    <div class="tabs"><section class="tab"><h4>ann</h4>
      <ul id="list"></ul>
      <p class="muted">visit <output id="visit">0</output>, <output id="page">closed</output>;
        docs drawn from the cache: <output id="restored">0</output></p></section></div>`;
  const $ = (id) => stage.querySelector(`#${id}`);
  const world = make_world({
    kinds: [Item, ShoppingList],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk', done: false } },
      { kind: 'item', key: 'i2', data: { name: 'Bread', done: false } },
      { kind: 'list', key: 'main', data: {}, members: [{ kind: 'item', key: 'i1' }, { kind: 'item', key: 'i2' }] },
    ],
  });
  $('slow').onchange = (event) => world.slow(event.target.checked ? 1000 : 0);
  $('commit').onclick = () => world.source.commit([{ kind: 'item', key: 'i1',
    patch: { name: world.source.view('item', 'i1').data.name === 'Milk' ? 'Oat milk' : 'Milk' } }]);

  // The demo starts as a first visit: nothing stored.
  await new Promise((resolve) => { indexedDB.deleteDatabase(DB).onsuccess = resolve; });
  const host = $('list');
  let page = null;
  let visit = 0;
  let reset = false; // set by the undo, for a visit that is still opening when Reset is pressed

  // One visit. The same lines run the first time and every time after.
  async function open() {
    $('open').disabled = true;
    const tab = world.tab('ann', { start: false }); // a new store and link, not started yet
    // Entries are kept per build and user: another build's or another user's are deleted, never drawn.
    const cache = await Cache.open({ store: tab.store, build: 'b1', user: tab.actor, name: DB });
    const { restored } = await cache.restore(tab.link); // before the link starts
    if (reset) return cache.close();
    cache.attach(tab.link); // from now on, store what the link confirms
    // The draw is the one from step 12. It does not know where the docs came from.
    const view = track(host, () => {
      const rows = tab.store.doc('list', 'main').combined()?.rows ?? [];
      host.replaceChildren(...rows.map((row) => Object.assign(document.createElement('li'), { textContent: row.doc.data?.name ?? '' })));
    });
    tab.link.start(); // only now does anything go to the hub
    page = { tab, cache, view };
    $('visit').textContent = ++visit;
    $('restored').textContent = restored.length;
    $('page').textContent = 'open';
    $('close').disabled = false;
  }
  async function close() {
    $('close').disabled = true;
    const { tab, cache, view } = page;
    page = null;
    await cache.flush(); // a real page needs no call: the cache flushes when the page is hidden or left
    view.disconnect();
    tab.link.stop();
    cache.close();
    host.replaceChildren();
    $('page').textContent = 'closed';
    $('open').disabled = false;
  }
  $('open').onclick = open;
  $('close').onclick = close;
  await open();

  return () => { reset = true; page?.view.disconnect(); page?.cache.close(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  const host = stage.querySelector('#list');
  const names = () => texts('#list li').join(', ');
  const state = () => host.dataset.gadState ?? '';
  const opened = (n) => until(() => text('#visit') === String(n) && text('#page') === 'open', `visit ${n} open`);
  await until(() => names() === 'Milk, Bread' && state() === '', 'the first visit drawn from the hub');
  const first = { restored: text('#restored') };

  click('#close');
  await until(() => text('#page') === 'closed', 'the page closed');
  click('#commit'); // while Ann is away
  click('#slow');
  click('#open');
  await opened(2);
  // The hub has not answered: its first message is still a second away.
  const back = { names: names(), state: state(), restored: text('#restored') };
  const t0 = performance.now();
  await until(() => names() === 'Oat milk, Bread' && state() === '', 'the hub\'s answer replacing the renamed item', 10000);
  const waited_ms = Math.round(performance.now() - t0); // three messages at a second each

  // A visit with nothing changed while away: the same docs, confirmed.
  click('#close');
  await until(() => text('#page') === 'closed', 'the page closed again');
  click('#open');
  await opened(3);
  const again = { names: names(), state: state(), restored: text('#restored') };
  await until(() => state() === '', 'the hub confirming the cached docs', 10000);
  const confirmed = names();

  const ok = first.restored === '0'
    && back.names === 'Milk, Bread' && back.state === 'updating' && back.restored === '3' && waited_ms >= 2500
    && again.names === 'Oat milk, Bread' && again.state === 'updating' && again.restored === '3' && confirmed === 'Oat milk, Bread';
  return { ok, first, back, waited_ms, again, confirmed };
}
