// Atomic writes. One action is one transaction: what it writes is committed when it returns and
// reaches every tab as one tx. An action that throws after writing commits and publishes nothing.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }
const KEYS = ['i1', 'i2', 'i3'];

export default function demo(stage) {
  stage.innerHTML = `
    <div class="tabs">${['ann', 'bo'].map((name) => `
      <section class="tab ${name}"><h4>${name}</h4>
        <p class="names"></p><p class="muted">draws: <output class="draws">0</output></p></section>`).join('')}</div>
    <div class="row"><button class="fail">ann: mark all three, then fail</button><button class="ok">ann: mark all three</button></div>
    <p class="muted">the source's transaction number: <output class="ver"></output> · answer: <output class="answer">–</output></p>`;
  const world = make_world({
    kinds: [Item],
    docs: ['Milk', 'Bread', 'Eggs'].map((name, i) => ({ kind: 'item', key: KEYS[i], data: { name } })),
    actions: { item: { mark_all({ fail }, tx) {
      for (const key of KEYS) tx.set({ kind: 'item', key }, { name: `${tx.get({ kind: 'item', key }).data.name}!` });
      // Three writes are in the transaction by now. A throw drops them all.
      if (fail) throw new Error('the last step went wrong');
      return KEYS.length;
    } } },
  });
  const show_ver = () => { stage.querySelector('.ver').textContent = world.source.ver_g; };
  show_ver();

  // Each tab draws the three names in one host, to count the draws a transaction costs.
  const views = ['ann', 'bo'].map((name) => {
    const { store } = world.tab(name);
    const box = stage.querySelector(`.${name}`);
    let draws = 0;
    return track(box.querySelector('.names'), (host) => {
      host.textContent = need(...KEYS.map((key) => store.doc('item', key).data)).map((data) => data.name).join(', ');
      box.querySelector('.draws').textContent = ++draws;
    });
  });

  const ann = world.tabs[0].store;
  const run = async (fail) => {
    const said = await ann.doc('item', 'i1').action('mark_all', { fail }, { queue: true })
      .then((count) => `${count} items changed`, (error) => `${error.class}: ${error.why}`);
    stage.querySelector('.answer').textContent = said;
    show_ver();
  };
  stage.querySelector('.fail').onclick = () => run(true);
  stage.querySelector('.ok').onclick = () => run(false);

  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, sleep }) {
  const see = () => ({ ann: text('.ann .names'), bo: text('.bo .names'), bo_draws: text('.bo .draws'), ver: text('.ver'), answer: text('.answer') });
  await until(() => see().ann === 'Milk, Bread, Eggs' && see().bo === 'Milk, Bread, Eggs', 'both tabs drawn');
  const before = see();
  click('.fail');
  await until(() => see().answer !== '–', 'the failed action answered');
  await sleep(100);
  const failed = see();
  click('.ok');
  await until(() => see().bo === 'Milk!, Bread!, Eggs!' && see().ann === see().bo && see().answer === '3 items changed', 'all three changed in both tabs');
  await sleep(100);
  const done = see();
  const ok = failed.answer === 'internal: the last step went wrong' && failed.ann === before.ann && failed.bo === before.bo
    && failed.ver === before.ver && failed.bo_draws === before.bo_draws
    && Number(done.ver) === Number(before.ver) + 1 && Number(done.bo_draws) === Number(before.bo_draws) + 1;
  return { ok, before, failed, done };
}
