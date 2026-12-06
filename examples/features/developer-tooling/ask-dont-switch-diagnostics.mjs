// Three calls in place of log switches. A host draws two chores from a hub. "Ask" then asks
// the host why it drew, one chore why its value is what it is, and the store what it holds.
import { Doc } from '../../../gad/doc.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Chore extends Doc {
  static kind = 'chore';
  static computed = { mark() { return this.data && (this.data.done ? 'done' : 'open'); } };
}

export default function demo(stage) {
  stage.innerHTML = `
    <ul id="list"></ul>
    <div class="row"><button id="tick">The source ticks "Sweep"</button><button id="ask">Ask</button></div>
    <p class="muted">handle.reasons: <output id="reasons">not asked</output></p>
    <p class="muted">explain('mark'): <output id="explain">not asked</output></p>
    <p class="muted">stats(): <output id="stats">not asked</output></p>`;
  const world = make_world({ kinds: [Chore], docs: [
    { kind: 'chore', key: 'c1', data: { name: 'Sweep', done: false } },
    { kind: 'chore', key: 'c2', data: { name: 'Water', done: false } },
  ] });
  const { store } = world.tab('ann');

  const list = stage.querySelector('#list');
  const view = track(list, () => {
    list.replaceChildren(...['c1', 'c2'].map((key) => {
      const chore = store.doc('chore', key);
      return Object.assign(document.createElement('li'), { id: key, textContent: chore.data ? `${chore.data.name}: ${chore.mark}` : '…' });
    }));
  });

  stage.querySelector('#tick').onclick = () => world.source.commit([{ kind: 'chore', key: 'c1', patch: { done: true } }]);
  stage.querySelector('#ask').onclick = () => {
    // 1. Why did this host draw? Its newest reasons, oldest first.
    stage.querySelector('#reasons').textContent = view.reasons.join(', ');
    // 2. Why is this value what it is? The value and every stored field it read.
    const why = store.doc('chore', 'c1').explain('mark');
    stage.querySelector('#explain').textContent = `${why.value}, read from ${why.inputs.join(', ')}`;
    // 3. What does the store hold? Docs, how many something draws, and their states by kind.
    const stats = store.stats();
    stage.querySelector('#stats').textContent = `${stats.docs} docs, ${stats.observed} observed, chore ${JSON.stringify(stats.kinds.chore.states)}`;
  };
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  await until(() => text('#c1') === 'Sweep: open', 'the chores drawn');
  click('#tick');
  await until(() => text('#c1') === 'Sweep: done', 'the tick drawn');
  click('#ask');
  const saw = { reasons: text('#reasons'), explain: text('#explain'), stats: text('#stats') };
  const ok = saw.reasons.startsWith('connect, change') && saw.reasons.endsWith('change')
    && saw.explain === 'done, read from chore#c1.doc_db' && saw.stats === '2 docs, 2 observed, chore {"normal":2}';
  return { ok, ...saw };
}
