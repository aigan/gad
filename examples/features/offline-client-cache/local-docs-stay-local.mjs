// What stays in the tab: a local doc, and a staged change until the page saves it. The counter
// is every message this tab's link sends to the hub.
import { Doc } from '../../../gad/doc.mjs';
import { track } from '../../../gad/track.mjs';
import { in_memory } from '../../lib/in-memory.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }
class View extends Doc { static kind = 'view'; }

export default function demo(stage) {
  stage.innerHTML = `
    <p class="muted">messages sent to the hub: <output class="value" id="sent">0</output> <span id="last"></span></p>
    <p><label>Filter (a local doc) <input id="filter"></label> <output id="filtered"></output></p>
    <p><label>New name (staged) <input id="draft"></label> <button id="save">Save</button></p>
    <p class="muted">todo t1 as the hub confirmed it: <output id="name"></output> · staged: <output id="staged"></output></p>`;
  const $ = (id) => stage.querySelector(`#${id}`);
  const world = make_world({ kinds: [Todo, View], docs: [{ kind: 'todo', key: 't1', data: { name: 'Buy milk' } }] });

  // The tab's transport, wrapped so that each message it sends is counted.
  const { transport } = in_memory(world.hub, { actor: 'user:ann' });
  const counted = (handlers) => {
    const conn = transport(handlers);
    return { ...conn, send(msg) { $('sent').textContent = Number($('sent').textContent) + 1; $('last').textContent = `(last: ${msg.type})`; conn.send(msg); } };
  };
  const ann = world.tab('ann', { transport: counted });

  // A local doc: the store holds it for this page alone. No source feeds it, no link sends it.
  const filter = ann.store.local('view', 'filter', { text: '' });
  const view = track($('name'), () => {
    const todo = ann.store.doc('todo', 't1');
    $('name').textContent = todo.data?.name ?? '…';
    // A staged change is in doc_new, beside the data, and is not shown as data.
    $('staged').textContent = todo.doc_new?.name ?? 'nothing';
    $('filtered').textContent = (todo.data?.name ?? '').toLowerCase().includes(filter.data.text.toLowerCase()) ? '1 of 1 shown' : '0 of 1 shown';
  });

  $('filter').oninput = (e) => ann.store.apply(filter, { data: { text: e.target.value } });
  $('draft').oninput = (e) => ann.store.doc('todo', 't1').stage({ name: e.target.value });
  $('save').onclick = () => ann.store.doc('todo', 't1').save();

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, type, text, until, sleep }) {
  await until(() => text('#name') === 'Buy milk', 'the todo read');
  const before = text('#sent');
  type('#filter', 'bread');
  await until(() => text('#filtered') === '0 of 1 shown', 'the filter applied');
  type('#draft', 'Buy oat milk');
  await until(() => text('#staged') === 'Buy oat milk', 'the change staged');
  await sleep(100); // long enough for a message to have been counted, had one been sent
  const typed = { sent: text('#sent'), name: text('#name') };
  click('#save');
  await until(() => text('#name') === 'Buy oat milk' && text('#staged') === 'nothing', 'the save answered');
  const saved = { sent: text('#sent'), last: text('#last') };
  const ok = typed.sent === before && typed.name === 'Buy milk' && Number(saved.sent) === Number(before) + 1;
  return { ok, before, typed, saved };
}
