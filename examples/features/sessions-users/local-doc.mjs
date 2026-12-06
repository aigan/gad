// Local docs for per-element state. The same list is drawn twice from one store. The todos come
// from the hub; each copy keeps its "open only" choice in a doc made with store.local, which no
// source feeds and the store never subscribes.
import { Doc, can_act } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { in_memory } from '../../lib/in-memory.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }
class Filter extends Doc { static kind = 'filter'; }
const KEYS = ['t1', 't2', 't3'];

export default function demo(stage) {
  stage.innerHTML = `<div class="tabs"></div>
    <p class="muted">messages this tab sent to the hub: <output id="sent">0</output></p>`;
  const world = make_world({
    kinds: [Todo, Filter],
    docs: [['t1', 'Sow beans', true], ['t2', 'Mend the fence', false], ['t3', 'Order compost', false]]
      .map(([key, name, done]) => ({ kind: 'todo', key, data: { name, done } })),
    actions: { todo: { toggle(params, tx) { tx.set(this, { done: !this.data.done }); } } },
  });
  // One tab, whose transport counts what it sends: one sub per todo, then one message per action.
  const { transport } = in_memory(world.hub, { actor: 'user:ann' });
  const counting = (handlers) => {
    const t = transport(handlers);
    return { ...t, send(msg) { stage.querySelector('#sent').textContent = Number(stage.querySelector('#sent').textContent) + 1; t.send(msg); } };
  };
  const { store } = world.tab('ann', { transport: counting });

  const views = ['left', 'right'].map((name) => {
    const host = Object.assign(document.createElement('section'), { className: 'tab', id: name });
    host.innerHTML = `<h4>${name} copy</h4><label><input type="checkbox"> open only</label><ul></ul>
      <p class="muted">filter doc: subscribed <output class="sub"></output>, can_act says "<output class="gate"></output>"</p>
      <button>Toggle Mend the fence</button>`;
    stage.querySelector('.tabs').append(host);
    // Both copies use the key 'view'. A local doc belongs to the call that made it, so they do not meet.
    const filter = store.local('filter', 'view', { open_only: false });
    // The choice changes the local doc in the page. The toggle is an action: it goes to the hub.
    host.querySelector('input').onchange = (event) => store.apply(filter, { patch: { open_only: event.target.checked } });
    host.querySelector('button').onclick = () => store.doc('todo', 't2').action('toggle');
    return track(host, () => {
      const todos = KEYS.map((key) => need(store.doc('todo', key).data)[0]);
      // The draw reads the local doc like any other, so it runs again when the choice changes.
      const shown = todos.filter((todo) => !filter.data.open_only || !todo.done);
      host.querySelector('ul').replaceChildren(...shown.map((todo) => Object.assign(document.createElement('li'), { textContent: `${todo.done ? '☑' : '☐'} ${todo.name}` })));
      host.querySelector('.sub').textContent = filter.subscribed;
      host.querySelector('.gate').textContent = can_act(filter);
    });
  });
  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until, sleep }) {
  await until(() => texts('#left li').length === 3 && texts('#right li').length === 3, 'three rows in both copies');
  await sleep(100);
  const before = text('#sent');
  click('#left input');
  await until(() => texts('#left li').length === 2, 'the left copy filtered');
  await sleep(100);
  const filtered = { left: texts('#left li'), right: texts('#right li'), sent: text('#sent'), sub: text('#left .sub'), gate: text('#left .gate') };
  click('#right button');
  await until(() => texts('#left li').join() === '☐ Order compost' && texts('#right li')[1] === '☑ Mend the fence', 'the toggle in both copies');
  const after = { left: texts('#left li'), right: texts('#right li'), sent: text('#sent') };
  const ok = filtered.left.join() === '☐ Mend the fence,☐ Order compost' && filtered.right.length === 3 && filtered.sent === before
    && filtered.sub === 'false' && text('#right .sub') === 'false' && filtered.gate === 'it has no source' && after.right.length === 3 && Number(after.sent) === Number(before) + 1;
  return { ok, before, filtered, after };
}
