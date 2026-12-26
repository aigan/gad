// Step 1: a doc and a tracked draw. One kind, one store, one doc that lives in the page, and a
// draw that follows it. No hub yet.
import { Doc } from '../../gad/doc.mjs';
import { Store } from '../../gad/store.mjs';
import { track } from '../../gad/track.mjs';

class Item extends Doc { static kind = 'item'; }

export default function demo(stage) {
  stage.innerHTML = `
    <p class="value" id="item"></p>
    <p class="muted">draws: <output id="draws">0</output></p>
    <div class="row">
      <button id="rename">Rename</button>
      <button id="toggle">Toggle done</button>
      <button id="other">Rename another item (the draw does not read it)</button>
    </div>`;
  const store = new Store().register(Item);
  const item = store.local('item', 'i1', { name: 'Milk', done: false });
  const other = store.local('item', 'i2', { name: 'Bread', done: false });

  // The draw reads this item's data. Gad records that, and runs the draw again when it changes.
  const host = stage.querySelector('#item');
  let draws = 0;
  const view = track(host, () => {
    host.textContent = `${item.data.done ? '☑' : '☐'} ${item.data.name}`;
    stage.querySelector('#draws').textContent = ++draws;
  });

  // A change is applied to the doc. Nothing here touches the element.
  const names = ['Oat milk', 'Milk'];
  stage.querySelector('#rename').onclick = () => store.apply(item, { patch: { name: names[item.data.name === 'Milk' ? 0 : 1] } });
  stage.querySelector('#toggle').onclick = () => store.apply(item, { patch: { done: !item.data.done } });
  stage.querySelector('#other').onclick = () => store.apply(other, { patch: { name: `${other.data.name}!` } });

  return () => view.disconnect();
}

export async function check(stage, { click, text, until, sleep }) {
  const first = { item: text('#item'), draws: text('#draws') };
  click('#rename');
  await until(() => text('#item') === '☐ Oat milk', 'the rename drawn');
  click('#toggle');
  await until(() => text('#item') === '☑ Oat milk', 'the toggle drawn');
  const before = text('#draws');
  click('#other');
  await sleep(50);
  const after = text('#draws');
  return { ok: first.item === '☐ Milk' && first.draws === '1' && before === '3' && after === '3', first, before, after };
}
