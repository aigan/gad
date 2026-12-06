// One message, one visible change. A tab applies everything in a tx inside one reactive
// transaction, so a draw sees none of its changes or all of them: membership and data together.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Collection { static kind = 'list'; }
const MILK = { kind: 'item', key: 'i1' };

export default function demo(stage) {
  stage.innerHTML = `
    <p class="where"></p>
    <p class="muted">draws: <output class="draws">0</output> · draws that saw half a move: <output class="torn">0</output></p>
    <button class="move">The source moves Milk to the other list</button>`;
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { ...MILK, data: { name: 'Milk', list: 'a' } },
      { kind: 'list', key: 'a', data: {}, members: [MILK] },
      { kind: 'list', key: 'b', data: {}, members: [] },
    ],
    // Three writes to three docs: out of one list, into the other, and the item says where it is.
    actions: { list: { move_out({ to }, tx) {
      tx.members(this, []);
      tx.members({ kind: 'list', key: to }, [MILK]);
      tx.set(MILK, { list: to });
    } } },
  });
  const { store } = world.tab('ann');

  // The draw reads all three docs and checks that they agree, every time it runs.
  let draws = 0;
  let torn = 0;
  const view = track(stage.querySelector('.where'), (host) => {
    const lists = ['a', 'b'].map((key) => store.doc('list', key));
    const milk = store.doc('item', 'i1');
    if (!milk.data || lists.some((list) => !list.member_docs)) return;
    const holding = lists.filter((list) => list.member_docs.includes(milk)).map((list) => list.key);
    if (holding.length !== 1 || holding[0] !== milk.data.list) torn += 1;
    host.textContent = `Milk is in list ${holding.join(' and ') || 'none'}, and says it is in list ${milk.data.list}`;
    stage.querySelector('.draws').textContent = ++draws;
    stage.querySelector('.torn').textContent = torn;
  });

  // Run at the source, as another person would cause it: one action, one tx to the tab.
  stage.querySelector('.move').onclick = () => {
    const from = world.source.view('item', 'i1').data.list;
    world.source.run('move_out', 'list', from, { to: from === 'a' ? 'b' : 'a' }, { actor: 'user:bo' });
  };

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, sleep }) {
  const line = (key) => `Milk is in list ${key}, and says it is in list ${key}`;
  await until(() => text('.where') === line('a'), 'Milk drawn in list a');
  await sleep(50);
  const before = Number(text('.draws'));
  click('.move');
  await until(() => text('.where') === line('b'), 'Milk drawn in list b');
  await sleep(100);
  const after = Number(text('.draws'));
  click('.move');
  await until(() => text('.where') === line('a'), 'Milk back in list a');
  await sleep(100);
  const back = Number(text('.draws'));
  return { ok: after === before + 1 && back === after + 1 && text('.torn') === '0', before, after, back, torn: text('.torn') };
}
