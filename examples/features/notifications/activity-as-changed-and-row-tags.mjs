// Activity as data: what others did while ann was looking is on the docs. The list's state is
// `changed`, and combined() tags each row added, changed, removed or current.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }
class Todos extends Collection { static kind = 'todos'; }
const todo = (key, name) => ({ kind: 'todo', key, data: { name } });

export default function demo(stage) {
  stage.innerHTML = `<div class="tabs">
    <section class="tab"><h4>ann</h4>
      <ul id="ann"></ul>
      <p class="muted">list.state: <output id="state"></output> · data-gad-state: <output id="attr"></output></p>
      <button id="ack">Ann acknowledges everything</button></section>
    <section class="tab"><h4>bo</h4>
      <p class="muted" id="bo"></p>
      <div class="row"><button id="add">Bo adds a todo</button><button id="rename">Bo renames the first</button>
        <button id="drop">Bo removes the second</button></div></section>
  </div>`;
  const $ = (selector) => stage.querySelector(selector);
  const world = make_world({
    kinds: [Todo, Todos],
    docs: [todo('t1', 'Buy milk'), todo('t2', 'Call mom'), todo('t3', 'Fix the bug'),
      { kind: 'todos', key: 'main', data: {}, members: ['t1', 't2', 't3'].map((key) => ({ kind: 'todo', key })) }],
    actions: { todos: {
      add(_, tx) { tx.members(this, [...this.members, tx.create('todo', { name: 'Water the plants' })]); },
      rename(_, tx) { tx.set(this.members[0], { name: 'Buy oat milk' }); },
      drop(_, tx) { tx.members(this, this.members.filter((member, i) => i !== 1)); },
    } },
  });
  const ann = world.tab('ann');
  const bo = world.tab('bo');
  const list = (tab) => tab.store.doc('todos', 'main');

  const host = $('#ann');
  const view = track(host, () => {
    const shown = list(ann).combined();
    if (!shown) return;   // the members have not arrived
    host.replaceChildren(...shown.rows.map((row) => {
      const li = Object.assign(document.createElement('li'), { textContent: `${row.doc.data.name} ` });
      li.dataset.tag = row.tag;                       // the page decides what a tag looks like
      li.append(Object.assign(document.createElement('small'), { textContent: row.tag }));
      return li;
    }));
    $('#state').textContent = list(ann).state;
    // `changed` is a state of the doc, but track has no rung for it: the host gets no attribute.
    queueMicrotask(() => { $('#attr').textContent = host.getAttribute('data-gad-state') ?? 'none'; });
  });
  // Accepting the list accepts its membership; a changed row is its own doc's to accept.
  $('#ack').onclick = () => {
    for (const row of list(ann).combined().rows) if (row.tag === 'changed') row.doc.acknowledge();
    list(ann).acknowledge();
  };

  // Bo reads the same list, and every button is one action of his.
  const bo_view = track($('#bo'), (line) => { line.textContent = `bo sees ${list(bo).combined()?.rows.length ?? '…'} todos`; });
  for (const name of ['add', 'rename', 'drop']) $(`#${name}`).onclick = () => list(bo).action(name, {}, { queue: true });

  return () => { view.disconnect(); bo_view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  // The attribute is read from the host itself as well as from the line that shows it.
  const attr = () => (stage.querySelector('#ann').hasAttribute('data-gad-state') ? 'set' : text('#attr'));
  const see = () => `${texts('#ann li').join(', ')} | ${text('#state')} | ${attr()}`;
  const wait = (want) => until(() => see() === want, want);
  await wait('Buy milk current, Call mom current, Fix the bug current | normal | none');
  await until(() => text('#bo') === 'bo sees 3 todos', 'bo reading the list');
  click('#add'); click('#rename'); click('#drop');
  await wait('Buy oat milk changed, Call mom removed, Fix the bug current, Water the plants added | changed | none');
  const bo = await until(() => text('#bo') === 'bo sees 3 todos' && text('#bo'), 'bo with his own three');
  click('#ack');
  await wait('Buy oat milk current, Fix the bug current, Water the plants current | normal | none');
  return { ok: true, bo, after: see() };
}
