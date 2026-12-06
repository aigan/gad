// A job clears when its change is visible. The hub sends an action's tx before its result, and
// the result names the version the action produced. The job stays on the doc until the doc shows
// that version, so "saving" never ends on the old value.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { in_memory } from '../../lib/in-memory.mjs';

class Item extends Doc { static kind = 'item'; }

export default function demo(stage, { log }) {
  stage.innerHTML = '<button class="box" disabled>…</button>';
  const world = make_world({ kinds: [Item], docs: [{ kind: 'item', key: 'i1', data: { name: 'Milk', done: false } }] });

  // The tab's transport, 0.4 s each way. From the first click on, the log shows what arrives.
  let clicked = false;
  const say = (msg) => (msg.type === 'tx' ? `tx ${msg.ver_g}` : msg.type === 'result' ? `result, versions [${msg.versions.map((v) => v.ver_g)}]` : msg.type);
  const { transport } = in_memory(world.hub, { actor: 'user:ann', delay: () => 400 });
  const logged = (handlers) => transport({ ...handlers, on_message(msg) { if (clicked) log(`  hub: ${say(msg)}`); handlers.on_message(msg); } });
  // A link takes a method not acknowledged within a second for a dead connection. This hub is
  // slow on purpose, so the tab is told to wait longer.
  const { store } = world.tab('ann', { transport: logged, ack_min_ms: 5000 });
  const item = () => store.doc('item', 'i1');

  // doc.jobs holds the pending actions of the doc. The draw reads it, so it runs when a job
  // comes and when it goes.
  const box = stage.querySelector('.box');
  const view = track(box, () => {
    const [data] = need(item().data);
    const saving = Object.keys(item().jobs).length > 0;
    const text = `${data.done ? '☑' : '☐'} ${data.name}${saving ? ' · saving' : ''}`;
    if (clicked && text !== box.textContent) log(`drawn: ${text}`);   // each new picture, once
    box.textContent = text;
    box.disabled = false;
  });
  box.onclick = () => {
    clicked = true;
    item().action('set', { done: !item().data.done }, { queue: true });
  };

  return () => { clicked = false; view.disconnect(); world.stop(); };   // and no more lines from this run
}

export async function check(stage, { click, text, until, lines }) {
  await until(() => text('.box') === '☐ Milk', 'the item drawn');
  click('.box');
  await until(() => text('.box') === '☑ Milk', 'the tick drawn and the job gone', 8000);
  const saw = lines().join(' | ');
  const want = 'drawn: ☐ Milk · saving |   hub: ack |   hub: tx 2 | drawn: ☑ Milk · saving |   hub: result, versions [2] | drawn: ☑ Milk';
  return { ok: saw === want, saw };
}
