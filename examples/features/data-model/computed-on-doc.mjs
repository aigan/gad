// One object per doc. The kind is a class, the doc is its one instance for (kind, key), and
// the values the kind computes are read from that same object, beside its data.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc {
  static kind = 'todo';
  static computed = {
    long() { return this.data && this.data.name.length > 10; },
    label() { return this.data && `${this.data.done ? '☑' : '☐'} ${this.data.name}`; },
  };
}

export default function demo(stage) {
  stage.innerHTML = `
    <p class="muted">the same object on a second ask: <output id="same"></output>,
      an instance of Todo: <output id="is"></output></p>
    <table><tbody id="fields"></tbody></table>
    <p class="row"><input id="name" aria-label="Name of the todo"><button id="toggle">Toggle done</button></p>`;
  const world = make_world({ kinds: [Todo], docs: [{ kind: 'todo', key: 't1', data: { name: 'Buy milk', done: false } }] });
  const { store } = world.tab('ann');

  const host = stage.querySelector('#fields');
  const view = track(host, () => {
    const todo = store.doc('todo', 't1');
    const [data] = need(todo.data);
    stage.querySelector('#same').textContent = todo === store.doc('todo', 't1');
    stage.querySelector('#is').textContent = todo instanceof Todo;
    // Data and computed values are read the same way, from the one doc.
    const rows = [['todo.id', todo.id], ['todo.data.name', data.name], ['todo.data.done', data.done],
      ['todo.long', todo.long], ['todo.label', todo.label]];
    host.replaceChildren(...rows.map(([name, value]) => {
      const tr = document.createElement('tr');
      tr.append(Object.assign(document.createElement('th'), { textContent: name }), Object.assign(document.createElement('td'), { textContent: value }));
      tr.lastChild.dataset.row = name;
      return tr;
    }));
    if (document.activeElement !== stage.querySelector('#name')) stage.querySelector('#name').value = data.name;
  });

  stage.querySelector('#name').onchange = (e) => store.doc('todo', 't1').action('set', { name: e.target.value }, { queue: true });
  stage.querySelector('#toggle').onclick = () => { const todo = store.doc('todo', 't1'); todo.action('set', { done: !todo.data.done }, { queue: true }); };
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, type, text, until }) {
  const cell = (name) => text(`[data-row="${name}"]`);
  await until(() => cell('todo.label') === '☐ Buy milk', 'the first draw');
  const first = { same: text('#same'), is: text('#is'), id: cell('todo.id'), long: cell('todo.long') };
  type('#name', 'Buy oat milk for the office');
  await until(() => cell('todo.long') === 'true', 'long following the name');
  click('#toggle');
  await until(() => cell('todo.label') === '☑ Buy oat milk for the office', 'label following done');
  const ok = first.same === 'true' && first.is === 'true' && first.id === 'todo#t1' && first.long === 'false' && text('#same') === 'true';
  return { ok, first, label: cell('todo.label') };
}
