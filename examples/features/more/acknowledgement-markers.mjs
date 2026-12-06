// A list that holds still. Bo changes the list ann is reading. Ann's rows are tagged added,
// changed or removed and keep their places, until she acknowledges what happened.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Collection { static kind = 'list'; }

export default function demo(stage) {
  stage.innerHTML = `<div class="tabs">
    <section class="tab"><h4>ann</h4><ul id="ann"></ul><button id="ack">Acknowledge</button></section>
    <section class="tab"><h4>bo</h4><p id="bo"></p><div class="row">
      <button id="add">bo adds Eggs</button><button id="drop">bo removes Milk</button><button id="rename">bo renames Bread</button>
    </div></section></div>`;
  const $ = (selector) => stage.querySelector(selector);
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk' } },
      { kind: 'item', key: 'i2', data: { name: 'Bread' } },
      { kind: 'list', key: 'main', data: {}, members: [{ kind: 'item', key: 'i1' }, { kind: 'item', key: 'i2' }] },
    ],
    actions: { list: {
      add(_, tx) { tx.members(this, [...this.members, tx.create('item', { name: 'Eggs' }, 'i3')]); },
      drop(_, tx) { tx.members(this, this.members.filter((member) => member.key !== 'i1')); },
    } },
  });
  const ann = world.tab('ann');
  const bo = world.tab('bo');
  const list = (tab) => tab.store.doc('list', 'main');

  // combined() gives the rows to draw: the members now, plus the ones a surprise removed. Each
  // row is {id, doc, tag}; the tag is 'current', 'added', 'changed' or 'removed'.
  const ann_view = track($('#ann'), (ul) => {
    const shown = list(ann).combined();
    if (!shown) return;
    ul.replaceChildren(...shown.rows.map((row) => {
      const li = Object.assign(document.createElement('li'), { textContent: `${row.doc.data.name} · ${row.tag}` });
      li.dataset.tag = row.tag;
      return li;
    }));
  });
  // Accepting the list accepts its membership; a changed row is accepted on its own doc.
  $('#ack').onclick = () => { for (const row of list(ann).combined().rows) row.doc.acknowledge(); list(ann).acknowledge(); };

  // Bo's own changes are no surprise to bo: his rows are all current.
  const bo_view = track($('#bo'), (p) => { p.textContent = list(bo).combined()?.rows.map((row) => `${row.doc.data.name} · ${row.tag}`).join(', ') ?? ''; });
  $('#add').onclick = () => list(bo).action('add', {}, { queue: true });
  $('#drop').onclick = () => list(bo).action('drop', {}, { queue: true });
  $('#rename').onclick = () => bo.store.doc('item', 'i2').action('set', { name: 'Rye bread' }, { queue: true });

  return () => { ann_view.disconnect(); bo_view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  const rows = () => texts('#ann li').join(', ');
  const steps = [];
  const step = async (want, bo) => { await until(() => rows() === want && text('#bo') === bo, `${want} (saw ${rows()}; bo ${text('#bo')})`); steps.push(rows()); };
  await step('Milk · current, Bread · current', 'Milk · current, Bread · current');
  click('#add');
  await step('Milk · current, Bread · current, Eggs · added', 'Milk · current, Bread · current, Eggs · current');
  click('#drop');
  await step('Milk · removed, Bread · current, Eggs · added', 'Bread · current, Eggs · current');
  click('#rename');
  await step('Milk · removed, Rye bread · changed, Eggs · added', 'Rye bread · current, Eggs · current');
  click('#ack');
  await step('Rye bread · current, Eggs · current', 'Rye bread · current, Eggs · current');
  return { ok: true, steps };
}
