// Rows that arrive together are drawn once. A transaction from the hub is applied whole before
// any draw runs, so twenty new rows in one transaction cost the list one draw. Five actions are
// five transactions, and five draws.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Collection { static kind = 'list'; }

export default function demo(stage) {
  stage.innerHTML = `
    <p>rows: <output id="rows">0</output> · draws: <output id="draws">0</output>
      · draws that saw a row without its data: <output id="partial">0</output></p>
    <div class="row"><button id="one">Bo adds 20 items in one action</button><button id="five">Bo adds 5 items in 5 actions</button></div>`;
  const world = make_world({
    kinds: [Item, List],
    docs: [{ kind: 'list', key: 'main', data: {}, members: [] }],
    actions: { list: {
      add({ count }, tx) {
        const made = Array.from({ length: count }, (_, i) => tx.create('item', { name: `item ${this.members.length + i + 1}` }));
        tx.members(this, [...this.members, ...made]);
      },
    } },
  });
  const ann = world.tab('ann');

  const host = stage.querySelector('#rows');
  let draws = 0;
  let partial = 0;
  const view = track(host, () => {
    const rows = ann.store.doc('list', 'main').combined()?.rows;
    if (!rows) return;
    host.textContent = rows.length;
    stage.querySelector('#draws').textContent = ++draws;
    if (rows.some((row) => !row.doc.data)) stage.querySelector('#partial').textContent = ++partial;
  });

  // Bo's actions, run at the source as the hub runs them for a tab of his.
  const bo = (count) => world.source.run('add', 'list', 'main', { count }, { actor: 'user:bo' });
  stage.querySelector('#one').onclick = () => bo(20);
  stage.querySelector('#five').onclick = () => { for (let i = 0; i < 5; i++) bo(1); };

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, sleep }) {
  const draws = () => Number(text('#draws'));
  await until(() => draws() >= 1, 'the empty list drawn');
  await sleep(50);
  const start = draws();
  click('#one');
  await until(() => text('#rows') === '20', 'twenty rows');
  await sleep(50);
  const one = draws() - start;
  click('#five');
  await until(() => text('#rows') === '25', 'twenty-five rows');
  await sleep(50);
  const five = draws() - start - one;
  return { ok: one === 1 && five === 5 && text('#partial') === '0', one, five, partial: text('#partial') };
}
