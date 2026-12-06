// First data arrives together. The tab asks for the list; the hub answers with one tx that
// carries the list and every member, then says ready. The log shows the real messages.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { in_memory } from '../../lib/in-memory.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Collection { static kind = 'list'; }

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <button class="open">Open the page (the hub is 0.3 s away)</button>
    <ul class="rows"><li class="muted">nothing drawn yet</li></ul>
    <p class="muted">finished draws: <output class="draws">0</output> · fewest rows in one: <output class="fewest">–</output></p>`;
  const refs = ['i1', 'i2', 'i3'].map((key) => ({ kind: 'item', key }));
  const world = make_world({
    kinds: [Item, List],
    docs: [
      ...['Milk', 'Bread', 'Eggs'].map((name, i) => ({ ...refs[i], data: { name } })),
      { kind: 'list', key: 'main', data: {}, members: refs },
    ],
  });

  // The tab's transport, with every message but the welcome written to the log on its way.
  const say = (msg) => (msg.type === 'tx' ? `tx with ${msg.changes.map((c) => `${c.kind}/${c.key}`).join(', ')}` : `${msg.type} ${msg.kind ?? ''}${msg.key ? `/${msg.key}` : ''}`);
  const { transport } = in_memory(world.hub, { actor: 'user:ann', delay: () => 300 });
  const logged = (handlers) => {
    const wire = transport({ ...handlers, on_message(msg) { if (msg.type !== 'welcome') log(`hub: ${say(msg)}`); handlers.on_message(msg); } });
    return { ...wire, send(msg) { log(`tab: ${say(msg)}`); wire.send(msg); } };
  };

  let view = null;
  stage.querySelector('.open').onclick = (event) => {
    event.target.disabled = true;
    const { store } = world.tab('ann', { transport: logged });
    let draws = 0;
    let fewest = Infinity;
    view = track(stage.querySelector('.rows'), (host) => {
      // need() takes every value before it decides to wait, so each doc is asked for in one pass.
      const [docs] = need(store.doc('list', 'main').member_docs);
      const rows = need(...docs.map((doc) => doc.data));
      host.replaceChildren(...rows.map((data) => Object.assign(document.createElement('li'), { textContent: data.name })));
      fewest = Math.min(fewest, rows.length);
      stage.querySelector('.draws').textContent = ++draws;
      stage.querySelector('.fewest').textContent = fewest;
    });
  };

  return () => { view?.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until, sleep, lines }) {
  const empty = texts('.rows li').join();
  click('.open');
  await until(() => texts('.rows li').join() === 'Milk,Bread,Eggs', 'the three rows');
  await sleep(100);
  const saw = { empty, draws: text('.draws'), fewest: text('.fewest'), lines: lines() };
  const ok = empty === 'nothing drawn yet' && saw.draws === '1' && saw.fewest === '3'
    && saw.lines.join(' | ') === 'tab: sub list/main | hub: tx with list/main, item/i1, item/i2, item/i3 | hub: ready ';
  return { ok, ...saw };
}
