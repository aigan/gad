// The rows of combined(viewer) as the plain data they are: {id, doc, tag, held}. Nothing here
// decides how a surprise looks; the page reads the tag and draws what it likes.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }
class Todos extends Collection { static kind = 'todos'; }

export default function demo(stage) {
  stage.innerHTML = `
    <p class="muted">ann reads <code>list.combined(viewer)</code>: rows as data, waiting behind the hold: <output id="held"></output></p>
    <pre id="rows"></pre>
    <div class="row">
      <label><input type="checkbox" id="hold"> Ann holds the list still</label>
      <button id="ack">Ann acknowledges the list</button>
    </div>
    <div class="row"><button id="add">Bo adds a todo</button><button id="drop">Bo removes the first</button>
      <span class="muted" id="bo"></span></div>`;
  const $ = (selector) => stage.querySelector(selector);
  const world = make_world({
    kinds: [Todo, Todos],
    docs: [
      { kind: 'todo', key: 't1', data: { name: 'Buy milk' } },
      { kind: 'todo', key: 't2', data: { name: 'Call mom' } },
      { kind: 'todos', key: 'main', data: {}, members: [{ kind: 'todo', key: 't1' }, { kind: 'todo', key: 't2' }] },
    ],
    actions: { todos: {
      add(_, tx) { tx.members(this, [...this.members, tx.create('todo', { name: 'Fix the bug' }, 't3')]); },
      drop(_, tx) { tx.members(this, this.members.slice(1)); },
    } },
  });
  const ann = world.tab('ann');
  const bo = world.tab('bo');
  const list = (tab) => tab.store.doc('todos', 'main');

  // A viewer is one reader's hold on the list. While it holds, no row arrives and none leaves.
  const viewer = list(ann).viewer();
  $('#hold').onchange = () => { if ($('#hold').checked) viewer.hold(); else viewer.release(); };
  const view = track($('#rows'), (pre) => {
    const shown = list(ann).combined(viewer);
    if (!shown) return;
    // One line per row. `row.doc` is the member doc itself; its name stands for it here.
    pre.textContent = shown.rows.map((row) => JSON.stringify({ id: row.id, tag: row.tag, held: row.held, name: row.doc.data.name })).join('\n');
    $('#held').textContent = shown.held;
  });
  $('#ack').onclick = () => list(ann).acknowledge();

  const bo_view = track($('#bo'), (line) => { line.textContent = `bo sees ${list(bo).combined()?.rows.length ?? '…'} rows`; });
  $('#add').onclick = () => list(bo).action('add', {}, { queue: true });
  $('#drop').onclick = () => list(bo).action('drop', {}, { queue: true });

  return () => { view.disconnect(); bo_view.disconnect(); viewer.dispose(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const rows = () => text('#rows').split('\n').map((line) => { const row = JSON.parse(line); return `${row.name}:${row.tag}:${row.held}`; }).join(' ');
  const wait = (want, held) => until(() => text('#rows') && rows() === want && text('#held') === held, `${want} (${held} held)`);
  await wait('Buy milk:current:false Call mom:current:false', '0');
  await until(() => text('#bo') === 'bo sees 2 rows', 'bo reading the list');
  click('#hold');
  click('#add'); click('#drop');
  await until(() => text('#bo') === 'bo sees 2 rows' && text('#held') === '2', 'both of bo\'s changes waiting');
  await wait('Buy milk:removed:true Call mom:current:false', '2');             // held: the added row is left out
  click('#hold');
  await wait('Buy milk:removed:false Call mom:current:false Fix the bug:added:false', '0');
  click('#ack');
  await wait('Call mom:current:false Fix the bug:current:false', '0');
  return { ok: true, rows: rows() };
}
