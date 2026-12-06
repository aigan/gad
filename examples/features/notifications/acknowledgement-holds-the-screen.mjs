// A list another user changes does not move under the reader. The collection keeps the
// membership ann accepted (old_members) beside the current one (members), and combined() merges
// them: a removed row stays in its place and an added row waits at the end, until acknowledge().
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }
class Todos extends Collection { static kind = 'todos'; }
const NAMES = ['Buy milk', 'Call mom', 'Fix the bug', 'Water the plants', 'Book the train'];

export default function demo(stage) {
  stage.innerHTML = `
    <ol id="ann"></ol>
    <p class="muted">rows drawn: <output id="drawn"></output> · members now: <output id="now"></output> ·
      members ann accepted: <output id="accepted"></output></p>
    <div class="row"><button id="drop">Bo removes the second</button><button id="add">Bo adds one</button>
      <button id="rename">Bo renames the first</button><span class="muted" id="bo"></span></div>
    <div class="row"><button id="ack">Ann acknowledges the list</button></div>`;
  const $ = (selector) => stage.querySelector(selector);
  const world = make_world({
    kinds: [Todo, Todos],
    docs: [...NAMES.map((name, i) => ({ kind: 'todo', key: `t${i + 1}`, data: { name } })),
      { kind: 'todos', key: 'main', data: {}, members: NAMES.map((name, i) => ({ kind: 'todo', key: `t${i + 1}` })) }],
    actions: { todos: {
      drop(_, tx) { tx.members(this, this.members.filter((member, i) => i !== 1)); },
      add(_, tx) { tx.members(this, [...this.members, tx.create('todo', { name: 'Pay the rent' })]); },
      rename(_, tx) { tx.set(this.members[0], { name: 'Buy oat milk' }); },
    } },
  });
  const ann = world.tab('ann');
  const bo = world.tab('bo');
  const list = (tab) => tab.store.doc('todos', 'main');

  const host = $('#ann');
  const view = track(host, () => {
    const mine = list(ann);
    const shown = mine.combined();
    if (!shown) return;
    host.replaceChildren(...shown.rows.map((row) => {
      // A single doc is not held back: its data is the latest at once, with the accepted version beside it.
      const was = row.tag === 'changed' ? ` (was ${row.doc.doc_old.name})` : '';
      const li = Object.assign(document.createElement('li'), { textContent: `${row.doc.data.name}${was}` });
      li.dataset.tag = row.tag;
      return li;
    }));
    $('#drawn').textContent = shown.rows.length;
    $('#now').textContent = mine.members.length;
    $('#accepted').textContent = (mine.acknowledged ? mine.members : mine.old_members).length;
  });
  $('#ack').onclick = () => list(ann).acknowledge();

  const bo_view = track($('#bo'), (line) => { line.textContent = `bo sees ${list(bo).combined()?.rows.length ?? '…'} rows`; });
  for (const name of ['drop', 'add', 'rename']) $(`#${name}`).onclick = () => list(bo).action(name, {}, { queue: true });

  return () => { view.disconnect(); bo_view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const see = () => `${[...stage.querySelectorAll('#ann li')].map((li) => `${li.textContent}:${li.dataset.tag}`).join(', ')} | ${text('#drawn')} ${text('#now')} ${text('#accepted')}`;
  const wait = (want) => until(() => see() === want, want);
  await wait(`${NAMES.map((name) => `${name}:current`).join(', ')} | 5 5 5`);
  await until(() => text('#bo') === 'bo sees 5 rows', 'bo reading the list');
  click('#drop');
  await wait('Buy milk:current, Call mom:removed, Fix the bug:current, Water the plants:current, Book the train:current | 5 4 5');
  click('#add');
  await wait('Buy milk:current, Call mom:removed, Fix the bug:current, Water the plants:current, Book the train:current, Pay the rent:added | 6 5 5');
  click('#rename');
  const before = 'Buy oat milk (was Buy milk):changed, Call mom:removed, Fix the bug:current, Water the plants:current, Book the train:current, Pay the rent:added | 6 5 5';
  await wait(before);
  click('#ack');
  const after = 'Buy oat milk (was Buy milk):changed, Fix the bug:current, Water the plants:current, Book the train:current, Pay the rent:current | 5 5 5';
  await wait(after);
  return { ok: true, before, after: see(), bo: text('#bo') };
}
