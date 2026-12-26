// An editing-in-progress mark on a list. While ann types a new item, her tab tells the list's
// other readers with link.flux; bo's tab reads the mark from list.flux. The mark is on the list
// doc, so every other reader of the list gets it, and it changes no member.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { h } from '../../lib/h.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Collection { static kind = 'list'; }

export default function demo(stage) {
  stage.innerHTML = `
    <div class="tabs">
      <section class="tab"><h4>ann</h4><ul id="ann"></ul>
        <form class="row"><input id="name" placeholder="New item" size="12" aria-label="New item"><button id="add">Add</button></form></section>
      <section class="tab"><h4>bo</h4><ul id="bo"></ul>
        <p class="flux" id="mark"></p><p class="muted">list state: <output id="state"></output></p></section>
    </div>`;
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk' } },
      { kind: 'list', key: 'main', data: {}, members: [{ kind: 'item', key: 'i1' }] },
    ],
    actions: { list: {
      add({ name }, tx) { tx.members(this, [...this.members, tx.create('item', { name })]); },
    } },
  });
  const ann = world.tab('ann');
  const bo = world.tab('bo');
  const list = () => ann.store.doc('list', 'main');
  const input = stage.querySelector('#name');

  const draw = (tab, host) => track(host, () => {
    host.replaceChildren(...(tab.store.doc('list', 'main').member_docs ?? []).map((doc) => h('li', {}, doc.data?.name ?? '…')));
  });
  const views = [draw(ann, stage.querySelector('#ann')), draw(bo, stage.querySelector('#bo'))];
  // Bo's tab: the mark is {by, value} under the field's name, here `members`.
  views.push(track(stage.querySelector('#mark'), (host) => {
    const mark = bo.store.doc('list', 'main').flux.members;
    host.textContent = mark ? `${mark.by} is adding: ${mark.value}` : '';
    stage.querySelector('#state').textContent = bo.store.doc('list', 'main').state;
  }));

  // The page sends the mark and takes it back; gad has no input that does it.
  input.oninput = () => (input.value ? ann.link.flux(list(), { field: 'members', value: input.value }) : ann.link.unflux(list(), 'members'));
  stage.querySelector('form').onsubmit = async (event) => {
    event.preventDefault();
    if (!input.value) return;
    await list().action('add', { name: input.value }, { queue: true });
    input.value = '';
    ann.link.unflux(list(), 'members'); // after the answer: taking the mark back makes a new version of the list
  };

  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, type, text, texts, until }) {
  await until(() => texts('#bo li').join() === 'Milk' && text('#state') === 'normal', 'bo\'s row');
  type('#name', 'Tea');
  await until(() => text('#mark') !== '', 'the mark in bo\'s tab');
  const typing = { mark: text('#mark'), state: text('#state'), rows: texts('#bo li').join() };
  type('#name', '');
  await until(() => text('#mark') === '' && text('#state') === 'normal', 'the mark taken back');
  type('#name', 'Rice');
  await until(() => text('#mark') === 'user:ann is adding: Rice', 'the second mark');
  click('#add');
  await until(() => texts('#bo li').join() === 'Milk,Rice' && text('#mark') === '', 'the row added and the mark gone');
  const ok = typing.mark === 'user:ann is adding: Tea' && typing.state === 'flux' && typing.rows === 'Milk';
  return { ok, typing, after: { state: text('#state') } };
}
