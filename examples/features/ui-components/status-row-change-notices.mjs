// The facts a change notice is made from. Gad has no status row component; this demo writes one
// by hand, from each row's tag, the version a change replaced (doc_old) and who is editing (flux).
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }
class Todos extends Collection { static kind = 'todos'; }

// One tab: the list, and under it the status row.
function panel(tab, el) {
  const list = () => tab.store.doc('todos', 'main');
  // The list's acknowledge() accepts its membership; each changed todo is accepted on its own.
  el.querySelector('.ack').onclick = () => {
    for (const { doc } of list().combined().rows) doc.acknowledge();
    list().acknowledge();
  };
  return track(el.querySelector('ul'), (host) => {
    const shown = list().combined();          // rows of {id, doc, tag}; undefined before the list arrives
    if (!shown) return;
    const notices = [];
    host.replaceChildren(...shown.rows.map(({ doc, tag }) => {
      const li = Object.assign(document.createElement('li'), { textContent: doc.data?.name ?? '' });
      li.dataset.tag = tag;
      const editing = Object.entries(doc.flux).filter(([, flux]) => flux.by !== tab.actor);
      if (tag === 'changed') notices.push(`${doc.data.name} changed, was "${doc.doc_old.name}"`);
      if (tag === 'added') notices.push(`${doc.data.name} was added`);
      for (const [field, flux] of editing) notices.push(`${flux.by} is editing the ${field} of ${doc.data.name}`);
      return li;
    }));
    el.querySelector('.notice').textContent = notices.join(' · ') || 'nothing new';
    el.querySelector('.ack').disabled = shown.rows.every((row) => row.tag === 'current');
  });
}

export default function demo(stage) {
  const tab = (name) => `<section class="tab" id="${name}"><h4>${name}</h4><ul></ul>
    <p class="notice muted" role="status"></p><button class="ack">Acknowledge</button></section>`;
  stage.innerHTML = `<div class="tabs">${tab('ann')}${tab('bo')}</div>
    <div class="row"><button id="rename">Bo renames Buy milk</button><button id="add">Bo adds a todo</button>
      <button id="edit">Bo starts editing Call mom</button><button id="stop">Bo stops editing</button></div>`;
  const world = make_world({ kinds: [Todo, Todos],
    docs: [
      { kind: 'todo', key: 't1', data: { name: 'Buy milk' } },
      { kind: 'todo', key: 't2', data: { name: 'Call mom' } },
      { kind: 'todos', key: 'main', data: {}, members: [{ kind: 'todo', key: 't1' }, { kind: 'todo', key: 't2' }] },
    ],
    actions: { todos: { add({ name }, tx) { tx.members(this, [...this.members, tx.create('todo', { name })]); } } } });
  const [ann, bo] = [world.tab('ann'), world.tab('bo')];
  const views = [panel(ann, stage.querySelector('#ann')), panel(bo, stage.querySelector('#bo'))];

  // Bo acts through his own tab, as another actor. Ann's tab is told nothing but the docs.
  const todo = (key) => bo.store.doc('todo', key);
  stage.querySelector('#rename').onclick = () => todo('t1').action('set', { name: 'Buy oat milk' }, { queue: true });
  stage.querySelector('#add').onclick = () => bo.store.doc('todos', 'main').action('add', { name: 'Sow beans' }, { queue: true });
  stage.querySelector('#edit').onclick = () => bo.link.flux(todo('t2'), { field: 'name', value: 'Call m' });
  stage.querySelector('#stop').onclick = () => bo.link.unflux(todo('t2'), 'name');
  return () => { views.forEach((view) => view.disconnect()); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  const tags = (tab) => [...stage.querySelectorAll(`#${tab} li`)].map((li) => `${li.textContent}:${li.dataset.tag}`).join(' ');
  const [CHANGED, ADDED, EDITING] = ['Buy oat milk changed, was "Buy milk"', 'Sow beans was added', 'user:bo is editing the name of Call mom'];
  const says = (line, what) => until(() => text('#ann .notice') === line, what);
  await until(() => texts('#ann li').length === 2 && texts('#bo li').length === 2, 'both lists drawn');
  const first = text('#ann .notice');
  click('#rename');
  await says(CHANGED, "the rename's notice");
  const renamed = { ann: tags('ann'), bo: tags('bo'), bo_notice: text('#bo .notice') };
  click('#add');
  await says(`${CHANGED} · ${ADDED}`, "the added row's notice");
  await until(() => texts('#bo li').length === 3, "the added row in bo's tab");
  const added = { ann: tags('ann'), bo: tags('bo'), bo_notice: text('#bo .notice') };
  click('#edit');
  await says(`${CHANGED} · ${EDITING} · ${ADDED}`, 'the editing notice');
  const editing = { state: stage.querySelector('#ann ul').dataset.gadState, bo_notice: text('#bo .notice') };
  click('#stop');
  await says(`${CHANGED} · ${ADDED}`, 'the editing notice gone');
  click('#ann .ack');
  await says('nothing new', 'the acknowledgement');
  const end = { ann: tags('ann'), bo_notice: text('#bo .notice') };
  const ok = first === 'nothing new'
    && renamed.ann === 'Buy oat milk:changed Call mom:current' && renamed.bo === 'Buy oat milk:current Call mom:current' && renamed.bo_notice === 'nothing new'
    && added.ann === 'Buy oat milk:changed Call mom:current Sow beans:added'
    && added.bo === 'Buy oat milk:current Call mom:current Sow beans:current' && added.bo_notice === 'nothing new'
    && editing.state === 'flux' && editing.bo_notice === 'nothing new'
    && end.ann === 'Buy oat milk:current Call mom:current Sow beans:current' && end.bo_notice === 'nothing new';
  return { ok, first, renamed, added, editing, end };
}
