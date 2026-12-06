// Step 8: relations and derived docs. list#main holds the keys of its items; a relation turns
// them into item docs. Two group docs compute their data from that list. No source owns a group.
import { Doc, can_act } from '../../gad/doc.mjs';
import { track, need } from '../../gad/track.mjs';
import { make_world } from '../lib/world.mjs';
import { h } from '../lib/h.mjs';

class Item extends Doc {
  static kind = 'item';
  static computed = { long() { return this.data && this.data.name.length > 10; } };
}

class List extends Doc {
  static kind = 'list';
  // data.items is a list of keys. list.items is the item docs, or undefined while one is missing.
  static relations = { items: { kind: 'item', many: true } };
}

// A derived doc: `data` is computed, here from the list named in the key ('main/short').
class Group extends Doc {
  static kind = 'group';
  static computed = {
    data() {
      const [list, which] = this.key.split('/');
      const items = this.store.doc('list', list).items;
      return items && { items: items.filter((item) => item.long === (which === 'long')) };
    },
    percent_done() {
      const items = this.data?.items;
      if (!items) return undefined;
      return items.length ? Math.round(100 * items.filter((item) => item.data.done).length / items.length) : 100;
    },
  };
}

export default function demo(stage) {
  stage.innerHTML = `<div class="tabs">
    <section class="tab" id="ann"><h4>ann</h4><div class="view"></div></section>
    <section class="tab" id="bo"><h4>bo</h4><div class="view"></div></section></div>`;
  const world = make_world({
    kinds: [Item, List, Group],
    docs: [
      { kind: 'list', key: 'main', data: { items: ['i1', 'i2', 'i3'] } },
      { kind: 'item', key: 'i1', data: { name: 'Milk', done: true } },
      { kind: 'item', key: 'i2', data: { name: 'Bread', done: false } },
      { kind: 'item', key: 'i3', data: { name: 'Oat milk, barista', done: false } },
    ],
    // The only custom action: a new item and its key on the list, in one transaction.
    actions: { list: { add({ name }, tx) {
      const item = tx.create('item', { name, done: false }, `i${this.data.items.length + 1}`);
      tx.set(this, { items: [...this.data.items, item.key] });
    } } },
  });

  const views = ['ann', 'bo'].map((name) => {
    const { store } = world.tab(name);
    const host = stage.querySelector(`#${name} .view`);
    // The draw asks the store for the two groups only. Nothing in it sorts items or counts what is done.
    return track(host, () => {
      const groups = ['short', 'long'].map((which) => store.doc('group', `main/${which}`));
      need(...groups.map((group) => group.data));
      host.replaceChildren(
        ...groups.map((group) => h('section', { 'data-group': group.key.split('/')[1] },
          h('p', {}, h('strong', {}, group.key), ' ', h('output', {}, `${group.percent_done}% done`),
            h('span', { class: 'muted' }, ` (${can_act(group)})`)),
          h('ul', {}, group.data.items.map((item) => h('li', { 'data-key': item.key },
            h('input', { type: 'checkbox', checked: item.data.done, 'aria-label': `${item.data.name} done`,
              onchange: () => item.action('set', { done: !item.data.done }) }),
            h('input', { class: 'name', value: item.data.name, 'aria-label': `Name of ${item.key}`,
              onchange: (e) => item.action('set', { name: e.target.value }) })))))),
        h('form', { class: 'row', onsubmit: (e) => {
          e.preventDefault();
          store.doc('list', 'main').action('add', { name: new FormData(e.target).get('name') });
        } }, h('input', { name: 'name', 'aria-label': 'New item', placeholder: 'New item' }), h('button', {}, 'Add')));
    });
  });

  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, type, text, texts, until }) {
  // What one tab shows: each group's percent and the names in it.
  const tab = (name) => ['short', 'long'].map((which) => {
    const at = `#${name} [data-group="${which}"]`;
    return `${which} ${text(`${at} output`)}: ${[...stage.querySelectorAll(`${at} .name`)].map((input) => input.value).join('|')}`;
  }).join(' / ');
  const both = async (want, what) => {
    await until(() => tab('ann') === want && tab('bo') === want, `${what} in both tabs (ann: ${tab('ann')}; bo: ${tab('bo')})`);
    return want;
  };
  const first = await both('short 50% done: Milk|Bread / long 0% done: Oat milk, barista', 'the first groups');
  // Two groups in each of two tabs, and can_act gives the same reason for all four.
  const notes = () => texts('.muted');
  const says = (list) => list.length === 4 && list.every((note) => note === '(it has no source)');
  let no_source = says(notes());

  type('#ann input[name="name"]', 'Eggs');
  click('#ann form button');
  const added = await both('short 33% done: Milk|Bread|Eggs / long 0% done: Oat milk, barista', 'the new item');
  click('#ann li[data-key="i4"] input[type="checkbox"]');
  const checked = await both('short 67% done: Milk|Bread|Eggs / long 0% done: Oat milk, barista', 'the item checked');
  type('#ann li[data-key="i4"] .name', 'Eggs, free range');
  const moved = await both('short 50% done: Milk|Bread / long 50% done: Oat milk, barista|Eggs, free range', 'the item moved');
  no_source &&= says(notes());
  const where = stage.querySelector('#bo li[data-key="i4"]').closest('[data-group]').dataset.group;
  return { ok: no_source && where === 'long', first, no_source, added, checked, moved, where };
}
