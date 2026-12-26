// A home-made toast on the report hook. gad has no notification store yet; configure({report})
// is where an application connects its own. Here each reported error becomes a banner.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { configure, row, track } from '../../../gad/track.mjs';

class Item extends Doc { static kind = 'item'; }

export default function demo(stage) {
  // The page's one reporter passes each error on as a DOM event from the host that drew it.
  configure({ report: (error, handle) => handle.host.dispatchEvent(new CustomEvent('gad-report', { bubbles: true, detail: { error, handle } })) });
  stage.innerHTML = `
    <div id="app">
      <div id="toasts" aria-live="assertive"></div>
      <ul id="list"></ul>
      <div class="row"><button id="break">Take the price off Bread</button> <button id="mend">Put it back</button></div>
    </div>`;
  const store = new Store().register(Item);
  const items = ['Milk', 'Bread', 'Eggs'].map((name, i) => store.local('item', `i${i + 1}`, { name, price: i + 1.5 }));

  // The toast: the application's own markup and its own rule for when it goes away.
  stage.querySelector('#app').addEventListener('gad-report', ({ detail: { error } }) => {
    const toast = Object.assign(document.createElement('p'), { className: 'toast error', textContent: `Something failed: ${error.message} ` });
    const dismiss = Object.assign(document.createElement('button'), { textContent: 'Dismiss' });
    dismiss.onclick = () => toast.remove();
    toast.append(dismiss);
    stage.querySelector('#toasts').append(toast);
  });

  // row() reports the error to the hook and draws its second argument in the row's place.
  const list = stage.querySelector('#list');
  const view = track(list, () => list.replaceChildren(...items.map((item) => Object.assign(document.createElement('li'), {
    textContent: row(() => `${item.data.name} ${item.data.price.toFixed(2)}`, () => `${item.data.name} (no price)`),
  }))));

  stage.querySelector('#break').onclick = () => store.apply(items[1], { patch: { price: null } });
  stage.querySelector('#mend').onclick = () => store.apply(items[1], { patch: { price: 2.5 } });
  return () => view.disconnect();
}

export async function check(stage, { click, texts, until }) {
  const first = { rows: texts('#list li'), toasts: texts('.toast').length };
  click('#break');
  await until(() => texts('.toast').length === 1, 'the toast');
  const broken = { rows: texts('#list li'), toast: texts('.toast')[0] };
  click('.toast button');
  const dismissed = texts('.toast').length;
  click('#mend');
  await until(() => texts('#list li')[1] === 'Bread 2.50', 'the mended row');
  const mended = { rows: texts('#list li'), toasts: texts('.toast').length };
  const ok = first.rows.join('|') === 'Milk 1.50|Bread 2.50|Eggs 3.50' && first.toasts === 0
    && broken.rows.join('|') === 'Milk 1.50|Bread (no price)|Eggs 3.50' && /^Something failed: .+ Dismiss$/.test(broken.toast)
    && dismissed === 0 && mended.rows.join('|') === first.rows.join('|') && mended.toasts === 0;
  return { ok, first, broken, dismissed, mended };
}
