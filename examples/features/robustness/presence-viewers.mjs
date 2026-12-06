// Presence. A tab tells the hub which doc it is viewing and when it leaves; the source
// publishes the actors as the doc's `viewers` field. Ann's draw reads that field. A tab that
// closes is counted out by the hub, and the field says so with the source's next commit.
import { Doc } from '../../../gad/doc.mjs';
import { until } from '../../../gad/engine.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage) {
  stage.innerHTML = `
    <section class="tab" id="ann"><h4>ann</h4><p class="value" id="name"></p><p>viewers: <output id="viewers"></output></p></section>
    <div class="row"><label><input type="checkbox" id="bo" disabled> Bo is viewing the todo</label>
      <label><input type="checkbox" id="cy" disabled> Cy is viewing the todo</label><button id="close">Bo closes his tab</button>
      <button id="rename">The source renames the todo</button></div>`;
  const world = make_world({ kinds: [Todo], docs: [{ kind: 'todo', key: 't1', data: { name: 'Sow carrots' } }] });
  const ann = world.tab('ann');

  const host = stage.querySelector('#ann');
  const view = track(host, () => {
    const todo = ann.store.doc('todo', 't1');
    const [data] = need(todo.data);
    stage.querySelector('#name').textContent = data.name;
    // `viewers` is a sorted array of actors, and an empty object while nobody views.
    stage.querySelector('#viewers').textContent = Array.isArray(todo.viewers) ? todo.viewers.join(', ') : 'nobody';
  });

  const tabs = {};
  for (const name of ['bo', 'cy']) {
    const tab = tabs[name] = world.tab(name);
    const todo = tab.store.peek('todo', 't1');
    tab.link.sub(todo);                               // held without a draw
    const box = stage.querySelector(`#${name}`);
    until(() => todo.data).then(() => { box.disabled = false; });   // usable once this tab holds the todo
    box.onchange = () => (box.checked ? tab.link.viewed(todo) : tab.link.leaving(todo));
  }
  stage.querySelector('#close').onclick = () => { tabs.bo.link.stop(); stage.querySelector('#bo').disabled = true; };
  stage.querySelector('#rename').onclick = () => world.source.commit([{ kind: 'todo', key: 't1', patch: { name: 'Sow beans' } }]);
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, sleep }) {
  const saw = [];
  const step = async (button, want) => { if (button) click(button); await until(() => text('#viewers') === want, `viewers ${want}`); saw.push(text('#viewers')); };
  await until(() => text('#name') === 'Sow carrots' && !stage.querySelector('#bo').disabled && !stage.querySelector('#cy').disabled, 'three tabs holding the todo');
  await step(null, 'nobody');
  await step('#cy', 'user:cy');
  await step('#bo', 'user:bo, user:cy');
  await step('#cy', 'user:bo');
  await step('#cy', 'user:bo, user:cy');
  click('#close');
  await sleep(200);
  saw.push(text('#viewers'));                         // bo is counted out; nothing has published it yet
  await step('#rename', 'user:cy');
  const ok = saw.join(' / ') === 'nobody / user:cy / user:bo, user:cy / user:bo / user:bo, user:cy / user:bo, user:cy / user:cy' && text('#name') === 'Sow beans';
  return { ok, saw };
}
