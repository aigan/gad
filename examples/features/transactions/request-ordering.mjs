// Every request answered once. Each message a tab sends, except presence, carries an id. The
// hub answers each id once (ready or nosub for a sub, result for a method), in any order, and
// the tab pairs the answer with its request by the id alone.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { in_memory } from '../../lib/in-memory.mjs';

class Item extends Doc { static kind = 'item'; }
const KEYS = ['i1', 'i2', 'i3'];
const ANSWERS = ['ready', 'nosub', 'result'];   // ack and working are not answers: the id stays open

export default function demo(stage) {
  stage.innerHTML = `
    <p class="items"></p>
    <div class="row"><button class="tick" disabled>Tick all three at once</button><button class="look">ann looks at Milk</button></div>
    <p class="muted">ids sent: <output class="sent">0</output> · open: <output class="open">0</output> · answered more than once: <output class="twice">0</output> · presence messages, no id: <output class="presence">0</output></p>
    <ul class="ids"></ul>`;
  const world = make_world({ kinds: [Item], docs: ['Milk', 'Bread', 'Eggs'].map((name, i) => ({ kind: 'item', key: KEYS[i], data: { name, done: false } })) });

  // One line per id: what the tab sent, then everything the hub said about that id.
  const ids = new Map();
  let presence = 0;
  const paint = () => {
    const all = [...ids.values()];
    const answers = (entry) => entry.got.filter((type) => ANSWERS.includes(type)).length;
    stage.querySelector('.sent').textContent = all.length;
    stage.querySelector('.open').textContent = all.filter((entry) => answers(entry) === 0).length;
    stage.querySelector('.twice').textContent = all.filter((entry) => answers(entry) > 1).length;
    stage.querySelector('.presence').textContent = presence;
    stage.querySelector('.ids').replaceChildren(...[...ids].map(([id, entry]) => Object.assign(document.createElement('li'), { textContent: `id ${id}: ${entry.sent} → ${entry.got.join(', ') || '…'}` })));
  };
  const { transport } = in_memory(world.hub, { actor: 'user:ann', delay: () => 300 });
  const logged = (handlers) => {
    const wire = transport({ ...handlers, on_message(msg) { if (ids.has(msg.id)) { ids.get(msg.id).got.push(msg.type); paint(); } handlers.on_message(msg); } });
    return { ...wire, send(msg) {
      if (msg.id === undefined) presence += 1; else ids.set(msg.id, { sent: `${msg.type} ${msg.kind}/${msg.key}`, got: [] });
      paint();
      wire.send(msg);
    } };
  };
  // A link takes a method not acknowledged within a second for a dead connection. This hub is
  // slow on purpose, so the tab is told to wait longer.
  const { store, link } = world.tab('ann', { transport: logged, ack_min_ms: 5000 });

  const view = track(stage.querySelector('.items'), (host) => {
    host.textContent = need(...KEYS.map((key) => store.doc('item', key).data)).map((data) => `${data.done ? '☑' : '☐'} ${data.name}`).join('  ');
    stage.querySelector('.tick').disabled = false;
  });
  stage.querySelector('.tick').onclick = () => { for (const key of KEYS) store.doc('item', key).action('set', { done: !store.doc('item', key).data.done }); };
  stage.querySelector('.look').onclick = () => link.viewed(store.doc('item', 'i1'));

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  const see = () => ({ sent: text('.sent'), open: text('.open'), twice: text('.twice'), presence: text('.presence'), ids: texts('.ids li') });
  await until(() => text('.items') === '☐ Milk  ☐ Bread  ☐ Eggs' && see().open === '0', 'the three items read');
  const read = see();
  click('.tick');
  const during = see();
  await until(() => text('.items') === '☑ Milk  ☑ Bread  ☑ Eggs' && see().open === '0', 'the three ticks answered', 8000);
  const ticked = see();
  click('.look');
  const looked = see();
  const methods = ticked.ids.filter((line) => line.includes('method'));
  const ok = read.sent === '3' && during.sent === '6' && during.open === '3' && ticked.sent === '6' && ticked.twice === '0'
    && methods.length === 3 && methods.every((line) => line.endsWith('→ ack, result'))
    && looked.presence === '1' && looked.sent === '6';
  return { ok, read, during, ticked, looked };
}
