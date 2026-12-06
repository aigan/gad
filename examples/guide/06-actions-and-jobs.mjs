// Step 6: actions and their jobs. A tab does not change a doc of the source itself: it asks, with
// an action. While the answer is on its way the doc carries a job, and a host that drew the doc
// says `updating`.
import { Doc, can_act } from '../../gad/doc.mjs';
import { track, need } from '../../gad/track.mjs';
import { make_world } from '../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }
const KEYS = ['i1', 'i2', 'i3'];

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <div class="row"><label><input type="checkbox" id="slow"> Slow hub: 1 s each way</label></div>
    <div class="tabs">${['ann', 'bo'].map((name) => `
      <section class="tab" id="${name}"><h4>${name}</h4>
        <ul>${KEYS.map((key) => `<li data-key="${key}"><button></button></li>`).join('')}</ul>
        <p class="muted">left to buy: <output class="left">…</output>, drawn <output class="draws">0</output> times</p>
        <button class="all">All bought</button>
      </section>`).join('')}</div>`;

  const world = make_world({
    kinds: [Item],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk', done: false } },
      { kind: 'item', key: 'i2', data: { name: 'Bread', done: false } },
      { kind: 'item', key: 'i3', data: { name: 'Oat milk', done: false } },
    ],
    // A custom action runs at the source. `tx` is one transaction: all of its changes are
    // committed together, or none is. What it returns is the action's answer.
    actions: { item: { all_bought(params, tx) {
      const open = KEYS.filter((key) => !tx.get({ kind: 'item', key }).data.done);
      for (const key of open) tx.set({ kind: 'item', key }, { done: true });
      return open.length;
    } } },
    // A link takes a hub that does not acknowledge an action within a second for dead, and
    // connects again. This hub is slow on purpose, so its tabs give it three.
    link: { ack_min_ms: 3000 },
  });
  stage.querySelector('#slow').onchange = (event) => world.slow(event.target.checked ? 1000 : 0);

  const views = [];
  for (const name of ['ann', 'bo']) {
    const { store } = world.tab(name);
    const tab = stage.querySelector(`#${name}`);

    // One host per row. can_act(doc) is '' when an action may run now, and the reason when not.
    for (const li of tab.querySelectorAll('li')) {
      const box = li.querySelector('button');
      const item = () => store.doc('item', li.dataset.key);
      views.push(track(li, () => {
        box.disabled = Boolean(can_act(item()));
        const [data] = need(item().data);
        box.textContent = `${data.done ? '☑' : '☐'} ${data.name}`;
      }));
      // The built-in action `set` merges its params into the data. `queue` sends it after this
      // doc's earlier actions are answered, so two quick clicks do not collide.
      box.onclick = () => item().action('set', { done: !item().data.done }, { queue: true });
    }

    // A second host reads all three items, to count what one transaction costs it in draws.
    const all = tab.querySelector('.all');
    let draws = 0;
    views.push(track(tab.querySelector('p'), () => {
      all.disabled = Boolean(can_act(store.doc('item', 'i1')));
      const items = need(...KEYS.map((key) => store.doc('item', key).data));
      tab.querySelector('.left').textContent = items.filter((data) => !data.done).length;
      tab.querySelector('.draws').textContent = ++draws;
    }));
    // An action is called on one doc; its promise resolves with what the action returned.
    all.onclick = async () => {
      const count = await store.doc('item', 'i1').action('all_bought', {}, { queue: true });
      log(`${name}: all_bought answered ${count}`);
    };
  }

  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, sleep, lines }) {
  const row = (tab, key) => stage.querySelector(`#${tab} [data-key=${key}]`);
  const line = () => stage.querySelector('#ann p').dataset.gadState ?? '';
  const shown = (key) => ({
    ann: row('ann', key).textContent.trim(), bo: row('bo', key).textContent.trim(),
    state: row('ann', key).dataset.gadState ?? '', busy: row('ann', key).getAttribute('aria-busy'),
  });
  // The label in both tabs, and no state word left on ann's row or her count line.
  const both = (key, label) => until(() => shown(key).ann === label && shown(key).bo === label && !shown(key).state && !line(), `${label} in both tabs`, 8000);

  // Before anything is read, can_act refuses and the controls are disabled.
  const first = { box: row('ann', 'i1').firstChild.disabled, all: stage.querySelector('#ann .all').disabled };
  await both('i3', '☐ Oat milk');
  const ready = { box: row('ann', 'i1').firstChild.disabled, all: stage.querySelector('#ann .all').disabled };

  click(row('ann', 'i1').firstChild);
  await both('i1', '☑ Milk');

  // On the slow hub the job shows at once, and the data changes only when the answer is back,
  // a second out and a second home later.
  click('#slow');
  const pressed = performance.now();
  click(row('ann', 'i1').firstChild);
  await until(() => shown('i1').state === 'updating' && line() === 'updating', 'the job shown on ann\'s row and count line');
  const during = { ...shown('i1'), line: line(), bo_state: row('bo', 'i1').dataset.gadState ?? '' };
  await both('i1', '☐ Milk');
  const took = Math.round(performance.now() - pressed);

  // One action, three docs changed: the job is on the doc it was called on, and the host that
  // read all three draws once.
  const before = Number(text('#bo .draws'));
  click('#ann .all');
  await until(() => shown('i1').state === 'updating' && line() === 'updating', 'the job on the doc the action was called on');
  const during_all = { i1: shown('i1'), i2: shown('i2'), i3: shown('i3') };
  await Promise.all(['☑ Milk', '☑ Bread', '☑ Oat milk'].map((label, i) => both(KEYS[i], label)));
  await until(() => lines().length === 1, 'the action\'s answer');
  await sleep(100);
  const after = Number(text('#bo .draws'));
  const left = [text('#ann .left'), text('#bo .left')];

  const ok = first.box && first.all && !ready.box && !ready.all
    && during.ann === '☑ Milk' && during.bo === '☑ Milk' && during.busy === 'true' && during.bo_state === ''
    && took >= 1900 && took < 6000
    && during_all.i1.ann === '☐ Milk' && during_all.i1.bo === '☐ Milk'
    && during_all.i2.ann === '☐ Bread' && during_all.i2.state === ''
    && during_all.i3.ann === '☐ Oat milk' && during_all.i3.state === ''
    && after === before + 1 && left.join() === '0,0'
    && lines().length === 1 && lines()[0] === 'ann: all_bought answered 3';
  return { ok, first, ready, during, took, during_all, before, after, left, lines: lines() };
}
