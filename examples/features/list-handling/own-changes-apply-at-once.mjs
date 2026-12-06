// Your own changes apply at once. Ann adds an item and removes one: her tab, and a second tab of
// hers, show the result as current rows. Bo is another agent, so his tab tags the rows added and
// removed until he acknowledges. The gap: a list that already waits tags the reader's own changes too.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { h } from '../../lib/h.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Collection { static kind = 'list'; }
const ref = (key) => ({ kind: 'item', key });

export default function demo(stage) {
  const tab_html = (id, title) => `<section class="tab"><h4>${title}</h4><ul id="${id}"></ul></section>`;
  stage.innerHTML = `
    <div class="tabs">${tab_html('ann', 'ann')}${tab_html('ann2', 'ann, second tab')}${tab_html('bo', 'bo')}</div>
    <div class="row"><button id="add">Ann adds an item</button><button id="remove">Ann removes the first item</button>
      <button id="bo-add">Bo adds an item</button></div>`;
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk' } },
      { kind: 'item', key: 'i2', data: { name: 'Bread' } },
      { kind: 'list', key: 'main', data: {}, members: ['i1', 'i2'].map(ref) },
    ],
    actions: { list: {
      add({ name }, tx) { tx.members(this, [...this.members, tx.create('item', { name })]); },
      remove_first(_, tx) { tx.members(this, this.members.slice(1)); },
    } },
  });
  // A tab's agent is the actor it connected as. Two tabs of one user are one agent.
  const tabs = { ann: world.tab('ann'), ann2: world.tab('ann2', { actor: 'user:ann' }), bo: world.tab('bo') };

  const views = Object.entries(tabs).map(([id, tab]) => track(stage.querySelector(`#${id}`), (host) => {
    const rows = tab.store.doc('list', 'main').combined()?.rows ?? [];
    host.replaceChildren(...rows.map(({ doc, tag }) => h('li', { 'data-tag': tag }, doc.data?.name ?? '…', h('small', { class: 'muted' }, ` ${tag}`))));
  }));

  const act = (tab, name, params) => () => tab.store.doc('list', 'main').action(name, params, { queue: true });
  stage.querySelector('#add').onclick = act(tabs.ann, 'add', { name: 'Tea' });
  stage.querySelector('#remove').onclick = act(tabs.ann, 'remove_first', {});
  stage.querySelector('#bo-add').onclick = act(tabs.bo, 'add', { name: 'Rice' });

  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, texts, until }) {
  const rows = (id) => texts(`#${id} li`).join();
  const see = () => ({ ann: rows('ann'), ann2: rows('ann2'), bo: rows('bo') });
  await until(() => ['ann', 'ann2', 'bo'].every((id) => rows(id) === 'Milk current,Bread current'), 'the seeded rows in three tabs');
  click('#add');
  await until(() => ['ann', 'ann2', 'bo'].every((id) => rows(id).includes('Tea')), 'the added row in three tabs');
  const added = see();
  click('#remove');
  await until(() => rows('bo').includes('Milk removed') && !rows('ann2').includes('Milk'), 'ann\'s removal in three tabs');
  const removed = see();
  click('#bo-add');
  await until(() => ['ann', 'ann2', 'bo'].every((id) => rows(id).includes('Rice')), 'bo\'s row in three tabs');
  const waiting = see();
  click('#remove');
  await until(() => rows('ann2').includes('Bread removed'), 'ann\'s second removal in her second tab');
  const gap = see();
  const ok = added.ann === 'Milk current,Bread current,Tea current' && added.ann2 === added.ann
    && added.bo === 'Milk current,Bread current,Tea added'
    && removed.ann === 'Bread current,Tea current' && removed.ann2 === removed.ann
    && removed.bo === 'Milk removed,Bread current,Tea added'
    && waiting.bo === 'Milk removed,Bread current,Tea added,Rice added' // bo's own row, tagged: his list waits
    && gap.ann === 'Bread removed,Tea current,Rice added' && gap.ann2 === gap.ann;
  return { ok, added, removed, waiting, gap };
}
