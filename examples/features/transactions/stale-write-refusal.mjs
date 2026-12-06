// Stale writes are refused. An action carries the version of the doc its tab held when it was
// sent. Here the hub is 0.8 s away, so bo can act on a number that ann has already changed.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Counter extends Doc { static kind = 'counter'; }

export default function demo(stage) {
  stage.innerHTML = `
    <div class="tabs">${[['ann', 1], ['bo', 10]].map(([name, by]) => `
      <section class="tab ${name}"><h4>${name}</h4>
        <p class="value n">…</p>
        <button class="add" data-by="${by}" disabled>${name} adds ${by}</button>
        <p class="muted">held version: <output class="version">–</output> · answer: <output class="answer">–</output></p></section>`).join('')}</div>`;
  const world = make_world({
    kinds: [Counter],
    docs: [{ kind: 'counter', key: 'c', data: { n: 0 } }],
  });
  world.slow(800);

  const views = ['ann', 'bo'].map((name) => {
    // A link takes a method not acknowledged within a second for a dead connection. This hub is
    // slower than that on purpose, so the tabs are told to wait longer.
    const { store } = world.tab(name, { ack_min_ms: 5000 });
    const box = stage.querySelector(`.${name}`);
    const counter = () => store.doc('counter', 'c');
    const add = box.querySelector('.add');
    // The tab computes the new number from what it shows, and sends it with the version it holds.
    add.onclick = async () => {
      box.querySelector('.answer').textContent = 'waiting';
      box.querySelector('.answer').textContent = await counter().action('set', { n: counter().data.n + Number(add.dataset.by) })
        .then(() => 'done', (error) => `${error.class}: ${error.why}`);
    };
    return track(box.querySelector('.n'), (host) => {
      const [data] = need(counter().data);
      host.textContent = data.n;
      add.disabled = false;   // there is a number to add to
      box.querySelector('.version').textContent = counter().version.ver_g;
    });
  });

  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const see = () => ({ ann: text('.ann .n'), bo: text('.bo .n'), bo_version: text('.bo .version'), ann_answer: text('.ann .answer'), bo_answer: text('.bo .answer') });
  await until(() => see().ann === '0' && see().bo === '0', 'both tabs drawn', 8000);
  click('.ann .add');
  click('.bo .add');    // sent while bo still shows 0
  await until(() => !['–', 'waiting'].includes(see().bo_answer) && see().ann_answer === 'done', 'both answered', 8000);
  const raced = see();
  click('.bo .add');    // bo decides again, on the 1 it now shows
  await until(() => see().ann === '11' && see().bo === '11', 'bo\'s second try in both tabs', 8000);
  const retried = see();
  const ok = raced.bo_answer === 'denied: stale version' && raced.ann === '1' && raced.bo === '1' && raced.bo_version === '2' && retried.bo_answer === 'done';
  return { ok, raced, retried };
}
