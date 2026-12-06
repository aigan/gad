// A row is tied to its doc, not to its place in the list. Each row carries its doc's key, what
// a row shows comes from that doc alone, and row() keeps one row's failure to that row. When the
// first todo is removed the others move up and keep what they showed.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { configure, track, row } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { h } from '../../lib/h.mjs';

class Todo extends Doc { static kind = 'todo'; }
class Todos extends Collection { static kind = 'todos'; }

export default function demo(stage) {
  // row() reports the failure and draws it in the row's place. configure() is for the whole page:
  // the report becomes an event on the host that failed, so each demo hears only its own.
  configure({ report: (error, handle) => handle.host.dispatchEvent(new CustomEvent('gad-report', { detail: { error, handle } })) });
  stage.innerHTML = `
    <ul id="rows"></ul>
    <div class="row"><button id="rename">Bo renames "Water the beans"</button><button id="break">The source empties the name of "Weed the bed"</button>
      <button id="remove">The source removes "Sow carrots"</button></div>`;
  const ref = (key) => ({ kind: 'todo', key });
  const world = make_world({ kinds: [Todo, Todos], docs: [
    { ...ref('t1'), data: { name: 'Sow carrots' } }, { ...ref('t2'), data: { name: 'Weed the bed' } }, { ...ref('t3'), data: { name: 'Water the beans' } },
    { kind: 'todos', key: 'main', data: {}, members: [ref('t1'), ref('t2'), ref('t3')] },
  ] });
  const { store } = world.tab('ann');

  const host = stage.querySelector('#rows');
  const view = track(host, () => {
    const rows = store.doc('todos', 'main').combined()?.rows;
    if (!rows) return;                                // the membership has not arrived
    host.replaceChildren(...rows.map(({ doc, tag }) => row(() => {
      if (!doc.data) return h('li', { 'data-key': doc.key }, '…');
      if (!doc.data.name) throw new Error('a todo needs a name');
      // `changed`: another actor changed this doc and ann has not acknowledged it; doc_old is what she saw.
      const was = tag === 'changed' ? ` (changed; was "${doc.doc_old.name}")` : '';
      return h('li', { 'data-key': doc.key, 'data-tag': tag }, `${doc.data.name}${was}`);
    }, (error) => h('li', { 'data-key': doc.key, class: 'error' }, `this row failed: ${error.message}`))));
  });

  const commit = (...changes) => world.source.commit(changes);
  stage.querySelector('#rename').onclick = () => commit({ ...ref('t3'), patch: { name: 'Water the peas' }, by: 'user:bo' });
  stage.querySelector('#break').onclick = () => commit({ ...ref('t2'), patch: { name: '' } });
  stage.querySelector('#remove').onclick = () => commit({ kind: 'todos', key: 'main', members: [ref('t2'), ref('t3')] }, { ...ref('t1'), gone: true });
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, texts, until }) {
  const now = () => [...stage.querySelectorAll('#rows li')].map((li) => `${li.dataset.key}: ${li.textContent}`).join(' | ');
  const B = 't2: Weed the bed';
  const C = 't3: Water the peas (changed; was "Water the beans")';
  await until(() => texts('#rows li').length === 3 && !now().includes('…'), 'three rows');
  const saw = { first: now() };
  click('#rename');
  saw.renamed = await until(() => now().includes('changed') && now(), 'the changed row');
  click('#break');
  saw.failed = await until(() => now().includes('failed') && now(), 'the failed row');
  click('#remove');
  saw.removed = await until(() => texts('#rows li').length === 2 && now(), 'two rows');
  const ok = saw.first === `t1: Sow carrots | ${B} | t3: Water the beans` && saw.renamed === `t1: Sow carrots | ${B} | ${C}`
    && saw.failed === `t1: Sow carrots | t2: this row failed: a todo needs a name | ${C}`
    && saw.removed === `t2: this row failed: a todo needs a name | ${C}`;
  return { ok, ...saw };
}
