// Checks before an action runs. The source asks the kind's authorize handler first; only the
// answer `true` lets the action run. Here the handler allows ann and refuses everyone else.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }

export default function demo(stage) {
  stage.innerHTML = `
    <div class="tabs">${['ann', 'bo'].map((name) => `
      <section class="tab ${name}"><h4>${name}</h4>
        <p class="value name"></p>
        <button class="rename">${name} renames it</button>
        <p class="muted">answer: <output class="answer">–</output></p></section>`).join('')}</div>
    <p class="muted">times the action ran at the source: <output class="runs">0</output></p>`;
  let runs = 0;
  const world = make_world({
    kinds: [Item],
    docs: [{ kind: 'item', key: 'i1', data: { name: 'Milk' } }],
    actions: { item: { rename({ name }, tx) {
      stage.querySelector('.runs').textContent = ++runs;
      tx.set(this, { name });
    } } },
    // A string is the reason of the refusal; anything but `true` refuses.
    authorize: { item: ({ actor }) => actor === 'user:ann' || 'only ann may rename items' },
  });

  const views = ['ann', 'bo'].map((name) => {
    const { store } = world.tab(name);
    const box = stage.querySelector(`.${name}`);
    const item = () => store.doc('item', 'i1');
    box.querySelector('.rename').onclick = async () => {
      const next = item().data.name === 'Milk' ? 'Oat milk' : 'Milk';
      box.querySelector('.answer').textContent = await item().action('rename', { name: next }, { queue: true })
        .then(() => 'done', (error) => `${error.class}: ${error.why}`);
    };
    return track(box.querySelector('.name'), (host) => { host.textContent = need(item().data)[0].name; });
  });

  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, sleep }) {
  const see = () => ({ ann: text('.ann .name'), bo: text('.bo .name'), ann_answer: text('.ann .answer'), bo_answer: text('.bo .answer'), runs: text('.runs') });
  await until(() => see().ann === 'Milk' && see().bo === 'Milk', 'both tabs drawn');
  click('bo renames it');
  await until(() => see().bo_answer !== '–', 'bo answered');
  await sleep(100);
  const refused = see();
  click('ann renames it');
  await until(() => see().ann === 'Oat milk' && see().bo === 'Oat milk' && see().ann_answer === 'done', 'ann\'s rename in both tabs');
  const allowed = see();
  const ok = refused.bo_answer === 'denied: only ann may rename items' && refused.runs === '0' && refused.ann === 'Milk' && refused.bo === 'Milk'
    && allowed.runs === '1';
  return { ok, refused, allowed };
}
