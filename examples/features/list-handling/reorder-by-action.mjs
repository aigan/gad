// A reorder is an action that writes the members in their new order. Ann's Up button runs it;
// bo's tab gets the new list and draws it. There is no sorter element: the buttons are the page's.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { h } from '../../lib/h.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Collection { static kind = 'list'; }
const ref = (key) => ({ kind: 'item', key });

export default function demo(stage) {
  stage.innerHTML = `
    <div class="tabs">
      <section class="tab"><h4>ann</h4><ul id="ann"></ul></section>
      <section class="tab"><h4>bo</h4><ul id="bo"></ul></section>
    </div>`;
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk' } },
      { kind: 'item', key: 'i2', data: { name: 'Bread' } },
      { kind: 'item', key: 'i3', data: { name: 'Eggs' } },
      { kind: 'list', key: 'main', data: {}, members: ['i1', 'i2', 'i3'].map(ref) },
    ],
    actions: { list: {
      // Swap the member with the one before it, and write the whole list.
      up({ key }, tx) {
        const next = [...this.members];
        const at = next.findIndex((m) => m.key === key);
        if (at < 1) return;
        [next[at - 1], next[at]] = [next[at], next[at - 1]];
        tx.members(this, next);
      },
    } },
  });
  const ann = world.tab('ann');
  const bo = world.tab('bo');

  const ann_host = stage.querySelector('#ann');
  const ann_view = track(ann_host, () => {
    const list = ann.store.doc('list', 'main');
    ann_host.replaceChildren(...(list.member_docs ?? []).map((doc, at) => h('li', {},
      h('button', { disabled: at === 0, 'aria-label': `Move ${doc.data?.name ?? 'this item'} up`, onclick: () => list.action('up', { key: doc.key }, { queue: true }) }, 'Up'),
      ` ${doc.data?.name ?? '…'}`)));
  });
  const bo_host = stage.querySelector('#bo');
  const bo_view = track(bo_host, () => {
    bo_host.replaceChildren(...(bo.store.doc('list', 'main').member_docs ?? []).map((doc) => h('li', {}, doc.data?.name ?? '…')));
  });

  return () => { ann_view.disconnect(); bo_view.disconnect(); world.stop(); };
}

export async function check(stage, { texts, until }) {
  await until(() => texts('#bo li').join() === 'Milk,Bread,Eggs', 'the seeded order');
  stage.querySelectorAll('#ann button')[2].click(); // Eggs up
  await until(() => texts('#bo li').join() === 'Milk,Eggs,Bread', 'Eggs above Bread in bo');
  stage.querySelectorAll('#ann button')[1].click(); // Eggs up again
  await until(() => texts('#bo li').join() === 'Eggs,Milk,Bread', 'Eggs first in bo');
  const ann = texts('#ann li').map((t) => t.replace(/^Up\s*/, ''));
  return { ok: ann.join() === 'Eggs,Milk,Bread', ann, bo: texts('#bo li') };
}
