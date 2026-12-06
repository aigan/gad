// One action, one transaction. Everything an action changes travels to a tab as one `tx` message
// and is applied to the store in one step, so no draw ever sees half of it.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { in_memory } from '../../lib/in-memory.mjs';

class Todo extends Doc { static kind = 'todo'; }
class Todos extends Collection { static kind = 'todos'; }
const KEYS = ['t1', 't2', 't3', 't4', 't5'];

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <p class="value" id="list"></p>
    <p class="muted">tx messages received: <output id="txs">0</output> · draws: <output id="draws">0</output></p>
    <div class="row"><button id="all">Complete all: one action</button><button id="each">Complete each: five actions</button>
      <button id="clear">Clear all: one action</button></div>`;
  const $ = (selector) => stage.querySelector(selector);
  const world = make_world({
    kinds: [Todo, Todos],
    docs: [...KEYS.map((key) => ({ kind: 'todo', key, data: { done: false } })),
      { kind: 'todos', key: 'main', data: {}, members: KEYS.map((key) => ({ kind: 'todo', key })) }],
    // One action that changes five docs.
    actions: { todos: { set_all({ done }, tx) { for (const member of this.members) tx.set(member, { done }); } } },
  });

  // The tab's transport, wrapped to count the tx messages the hub sends it.
  let txs = 0;
  const { transport } = in_memory(world.hub, { actor: 'user:ann' });
  const counted = (handlers) => transport({ ...handlers, on_message(msg) {
    if (msg.type === 'tx') { $('#txs').textContent = ++txs; log(`tx ${txs}: ${msg.changes.length} changes`); }
    handlers.on_message(msg);
  } });
  const { store } = world.tab('ann', { transport: counted });

  // One draw reads all five todos, and says how many it saw done.
  let draws = 0;
  const view = track($('#list'), (line) => {
    const rows = store.doc('todos', 'main').combined()?.rows;
    if (!rows || rows.some((row) => !row.doc.data)) return;
    line.textContent = rows.map((row) => (row.doc.data.done ? '☑' : '☐')).join(' ');
    $('#draws').textContent = ++draws;
    log(`draw ${draws}: ${rows.filter((row) => row.doc.data.done).length} of 5 done`);
  });

  $('#all').onclick = () => store.doc('todos', 'main').action('set_all', { done: true }, { queue: true });
  $('#clear').onclick = () => store.doc('todos', 'main').action('set_all', { done: false }, { queue: true });
  $('#each').onclick = () => { for (const key of KEYS) store.doc('todo', key).action('set', { done: true }, { queue: true }); };

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, sleep, lines }) {
  const counts = () => ({ txs: Number(text('#txs')), draws: Number(text('#draws')), at: lines().length });
  await until(() => text('#list') === '☐ ☐ ☐ ☐ ☐', 'five open todos');
  const run = async (button, want) => {
    const before = counts();
    click(button);
    await until(() => text('#list') === want, want);
    await sleep(100);   // a tx or a draw that came late would be counted here
    const after = counts();
    const log = lines().slice(before.at).map((line) => line.replace(/^(tx|draw) \d+: /, '$1: '));
    return { txs: after.txs - before.txs, draws: after.draws - before.draws, log };
  };
  const all = await run('#all', '☑ ☑ ☑ ☑ ☑');
  const clear = await run('#clear', '☐ ☐ ☐ ☐ ☐');
  const each = await run('#each', '☑ ☑ ☑ ☑ ☑');
  const ok = all.txs === 1 && all.draws === 1 && all.log.join('; ') === 'tx: 5 changes; draw: 5 of 5 done'
    && clear.txs === 1 && clear.draws === 1 && clear.log.join('; ') === 'tx: 5 changes; draw: 0 of 5 done'
    && each.txs === 5 && each.draws === 5 && each.log.filter((line) => line.startsWith('draw')).map((line) => line.split(': ')[1]).join(', ')
      === '1 of 5 done, 2 of 5 done, 3 of 5 done, 4 of 5 done, 5 of 5 done';
  return { ok, all, clear, each };
}
