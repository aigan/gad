// Reading a doc is what loads it. The log shows every message this tab's link sends (→) and
// gets (←). Nothing here subscribes: a draw reads a doc, and the store asks for it; the draw
// stops, and the store lets it go.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { track, need } from '../../../gad/track.mjs';
import { Link } from '../../../gad/link.mjs';
import { make_world } from '../../lib/world.mjs';
import { in_memory } from '../../lib/in-memory.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Doc {
  static kind = 'list';
  static relations = { items: { kind: 'item', many: true } };
}

// What one message says, short: its type and the docs it names.
const brief = (msg) => `${msg.type} ${msg.changes ? msg.changes.map((c) => `${c.kind}/${c.key}`).join(' ') : msg.kind ? `${msg.kind}/${msg.key}` : ''}`.trim();

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <div class="row"><button id="show">Show the list</button><button id="hide">Hide it</button></div>
    <p id="view" class="muted">hidden</p>`;
  const world = make_world({ kinds: [List, Item], docs: [
    { kind: 'list', key: 'main', data: { items: ['i1', 'i2'] } },
    { kind: 'item', key: 'i1', data: { name: 'Milk' } },
    { kind: 'item', key: 'i2', data: { name: 'Bread' } },
  ] });
  // A tab made by hand, so its transport can be wrapped: every message passes through the log.
  // `max_idle: 0` keeps no unused subscription, so hiding shows the three `unsub` messages.
  const store = new Store({ max_idle: 0 }).register(List, Item);
  const { transport } = in_memory(world.hub, { actor: 'user:ann' });
  const logged = ({ on_message, on_close }) => {
    const conn = transport({ on_message: (msg) => { log('←', brief(msg)); on_message(msg); }, on_close });
    return { send: (msg) => { log('→', brief(msg)); conn.send(msg); }, close: conn.close };
  };
  const link = new Link({ store, transport: logged, tab: 'ann' }).start();

  const host = stage.querySelector('#view');
  let view = null;
  stage.querySelector('#show').onclick = () => {
    view ??= track(host, () => {
      const [items] = need(store.doc('list', 'main').items);   // the read that loads it
      host.textContent = items.map((item) => item.data.name).join(', ');
    });
  };
  stage.querySelector('#hide').onclick = () => { view?.disconnect(); view = null; host.textContent = 'hidden'; };

  return () => { view?.disconnect(); link.stop(); };
}

export async function check(stage, { click, text, until, lines }) {
  await until(() => lines().includes('← welcome'), 'the link welcomed');
  const idle = lines().filter((line) => line.startsWith('→')).length;
  click('#show');
  await until(() => text('#view') === 'Milk, Bread', 'the list drawn');
  const shown = lines().slice(1);
  click('#hide');
  await until(() => lines().filter((line) => line.startsWith('→ unsub')).length === 3, 'three unsubs');
  const sent = lines().filter((line) => line.startsWith('→'));
  const ok = idle === 0 && sent[0] === '→ sub list/main' && sent.filter((line) => line.startsWith('→ sub')).length === 1
    && shown.includes('← tx list/main item/i1 item/i2')
    && ['list/main', 'item/i1', 'item/i2'].every((id) => sent.includes(`→ unsub ${id}`));
  return { ok, idle, shown, sent };
}
