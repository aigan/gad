// Others' items revealed on acknowledgement. gad says which rows another agent added or removed
// and has one call to accept them. How they look meanwhile is the page's: this draw gives an
// added row the class `marker` and no text, a removed row the class `dull`, and the page's own
// style sheet draws a thin line for the one and fades the other.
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
    <ul id="rows"></ul>
    <div class="row"><button id="reveal" hidden></button></div>
    <div class="row"><button id="add">Bo adds an item second</button><button id="remove">Bo removes the last item</button></div>`;
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk' } },
      { kind: 'item', key: 'i2', data: { name: 'Bread' } },
      { kind: 'item', key: 'i3', data: { name: 'Eggs' } },
      { kind: 'list', key: 'main', data: {}, members: ['i1', 'i2', 'i3'].map(ref) },
    ],
    actions: { list: {
      add_second({ name }, tx) { tx.members(this, [this.members[0], tx.create('item', { name }), ...this.members.slice(1)]); },
      drop_last(_, tx) { tx.members(this, this.members.slice(0, -1)); },
    } },
  });
  const ann = world.tab('ann');
  const list = () => ann.store.doc('list', 'main');

  const host = stage.querySelector('#rows');
  const reveal = stage.querySelector('#reveal');
  const view = track(host, () => {
    const rows = list().combined()?.rows;
    if (!rows) return;
    host.replaceChildren(...rows.map(({ doc, tag }) => (tag === 'added'
      ? h('li', { class: 'marker', 'aria-label': 'A new item waits here' })
      : h('li', { class: tag === 'removed' ? 'dull' : null }, doc.data.name))));
    const count = (tag) => rows.filter((row) => row.tag === tag).length;
    reveal.textContent = `Show ${count('added')} new, clear ${count('removed')} removed`;
    reveal.hidden = list().acknowledged;
  });
  // Accepting the list makes added rows current and drops removed ones; the next draw shows that.
  reveal.onclick = () => list().acknowledge();

  // Bo's actions, run at the source as the hub runs them for a tab of his.
  const names = ['Tea', 'Rice', 'Salt'];
  let n = 0;
  stage.querySelector('#add').onclick = () => world.source.run('add_second', 'list', 'main', { name: names[n++ % 3] }, { actor: 'user:bo' });
  stage.querySelector('#remove').onclick = () => world.source.run('drop_last', 'list', 'main', {}, { actor: 'user:bo' });

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const rows = () => [...stage.querySelectorAll('#rows li')].map((li) => `${li.textContent}${li.className ? `(${li.className})` : ''}`).join();
  await until(() => rows() === 'Milk,Bread,Eggs', 'three rows');
  const quiet = stage.querySelector('#reveal').hidden;
  click('#add');
  click('#add');
  click('#remove');
  await until(() => text('#reveal') === 'Show 2 new, clear 1 removed', 'two additions and a removal waiting');
  const waiting = rows();
  // A marker is a line, thinner than a row of text: the page's style sheet makes it so.
  const [milk, ...markers] = [...stage.querySelectorAll('#rows li')].slice(0, 3);
  const thin = markers.every((li) => li.offsetHeight > 0 && li.offsetHeight < milk.offsetHeight / 2);
  click('#reveal');
  await until(() => stage.querySelector('#reveal').hidden, 'the list accepted');
  const shown = rows();
  return { ok: quiet && thin && waiting === 'Milk,(marker),(marker),Bread,Eggs(dull)' && shown === 'Milk,Rice,Tea,Bread', waiting, thin, shown };
}
