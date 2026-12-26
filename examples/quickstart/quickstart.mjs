// Quickstart: a source owns one counter, a hub serves it, and two tabs follow it and change it.
import { Doc } from '../../gad/doc.mjs';
import { Store } from '../../gad/store.mjs';
import { Hub, Source } from '../../gad/hub.mjs';
import { Link } from '../../gad/link.mjs';
import { need, track } from '../../gad/track.mjs';
import { in_memory } from '../lib/in-memory.mjs';

class Counter extends Doc { static kind = 'counter'; }

export default function app(stage) {
  // The source owns the doc and the one action that changes it. `authorize` allows every actor
  // to act on a counter; a source refuses every action on a kind it has no handler for.
  const source = new Source({
    owner: 'quickstart', ver_base: 'A', ver_g: 1,
    docs: [{ kind: 'counter', key: 'main', data: { count: 0 } }],
    actions: { counter: { add(params, tx) { tx.set(this, { count: this.data.count + 1 }); } } },
    authorize: { counter: () => true },
  });
  // The hub serves the source's docs to every connection. Here it runs in the page.
  const hub = new Hub({ ver_base: 'H1', sources: [source], auto: true });

  // A tab has a store, which holds its copies of docs, and a link, which connects the store to the hub.
  function tab(name) {
    const store = new Store().register(Counter);
    const { transport } = in_memory(() => hub, { actor: `user:${name}` });
    const link = new Link({ store, transport, tab: name }).start();

    const box = document.createElement('section');
    box.className = 'tab';
    box.innerHTML = `<h4>${name}</h4> <p class="value">…</p> <button disabled>Add one</button>`;
    stage.querySelector('.tabs').append(box);
    const [value, button] = [box.querySelector('.value'), box.querySelector('button')];

    // The draw reads the doc. `need` waits until its data has arrived; after that the draw
    // runs again each time the doc changes, whichever tab changed it.
    const view = track(value, () => {
      const [data] = need(store.doc('counter', 'main').data);
      value.textContent = data.count;
      button.disabled = false;
    });
    // The action goes through the link and the hub to the source, which runs `add` and commits.
    // `queue` sends a press only once the one before it has settled, so quick presses each count.
    button.onclick = () => store.doc('counter', 'main').action('add', {}, { queue: true });
    return () => { view.disconnect(); link.stop(); };
  }

  stage.innerHTML = '<div class="tabs"></div>';
  const stops = [tab('ann'), tab('bo')];
  return () => stops.forEach((stop) => stop());
}

// The guide's pages run this to check what the quickstart claims.
export async function check(stage, { click, texts, until }) {
  const values = () => texts('.value').join(' ');
  await until(() => values() === '0 0', 'both tabs showing 0');
  click('.tab:nth-child(1) button');
  await until(() => values() === '1 1', 'both tabs showing 1 after ann adds one');
  click('.tab:nth-child(2) button');
  await until(() => values() === '2 2', 'both tabs showing 2 after bo adds one');
  click('.tab:nth-child(1) button');
  click('.tab:nth-child(1) button');
  await until(() => values() === '4 4', 'both tabs showing 4 after ann presses twice at once');
  return { ok: values() === '4 4', values: values() };
}
