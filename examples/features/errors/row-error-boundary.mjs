// A failing row. The same five items are drawn twice: the left list draws each row inside
// row(), the right list does not. Then one item loses its price, which the row draw needs.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { configure, row, track } from '../../../gad/track.mjs';

class Item extends Doc { static kind = 'item'; }

function draw_row(item) {
  const { name, price, done } = item.data;
  if (price === undefined) throw new Error(`no price for ${name}`);
  return Object.assign(document.createElement('li'), { textContent: `${done ? '☑' : '☐'} ${name} ${price.toFixed(2)}` });
}

export default function demo(stage) {
  // row() and a failed draw both report. The page has one reporter; this one hands the error to the host's demo.
  configure({ report: (error, handle) => handle.host.dispatchEvent(new CustomEvent('gad-report', { bubbles: true, detail: { error, handle } })) });
  stage.innerHTML = `
    <div class="row">
      <button id="break">Take the price off row 3</button>
      <button id="tick">Tick row 1</button>
      <button id="mend">Put the price back</button>
    </div>
    <div class="tabs">
      <section class="tab"><h4>with row()</h4><ul id="with"></ul></section>
      <section class="tab"><h4>without</h4><ul id="without"></ul></section>
    </div>`;
  const store = new Store().register(Item);
  const items = ['Milk', 'Bread', 'Eggs', 'Rice', 'Tea'].map((name, i) => store.local('item', `i${i + 1}`, { name, price: i + 1.5, done: false }));

  const safe = stage.querySelector('#with');
  const bare = stage.querySelector('#without');
  const views = [
    // on_error draws in the failed row's place. Its markup is the page's own.
    track(safe, () => safe.replaceChildren(...items.map((item) => row(
      () => draw_row(item),
      (error) => Object.assign(document.createElement('li'), { className: 'error', textContent: `failed: ${error.message}` }),
    )))),
    // No boundary: one throw ends the whole draw before replaceChildren, so the list keeps its last picture.
    track(bare, () => bare.replaceChildren(...items.map(draw_row))),
  ];

  // In a merge patch, null removes the field.
  stage.querySelector('#break').onclick = () => store.apply(items[2], { patch: { price: null } });
  stage.querySelector('#tick').onclick = () => store.apply(items[0], { patch: { done: !items[0].data.done } });
  stage.querySelector('#mend').onclick = () => store.apply(items[2], { patch: { price: 3.5 } });

  return () => { for (const view of views) view.disconnect(); };
}

export async function check(stage, { click, texts, until }) {
  const state = (id) => stage.querySelector(id).dataset.gadState ?? '';
  const shown = () => `${texts('#with li').join(', ')} [${state('#with')}] / ${texts('#without li').join(', ')} [${state('#without')}]`;
  const first = shown();
  let bare_reports = 0;   // each failed draw of the list without row() is reported once
  stage.addEventListener('gad-report', (event) => { if (event.target.id === 'without') bare_reports += 1; });
  click('#break');
  await until(() => state('#without') === 'error', 'the bare list in error');
  click('#tick');
  await until(() => texts('#with li')[0].startsWith('☑'), 'the tick in the list with row()');
  await until(() => bare_reports === 2, 'the bare list drawn again for the tick, and failing again');
  const broken = shown();
  click('#mend');
  await until(() => state('#without') === '', 'the bare list drawn again');
  const mended = shown();
  const all = (tick) => `${tick} Milk 1.50, ☐ Bread 2.50, ☐ Eggs 3.50, ☐ Rice 4.50, ☐ Tea 5.50`;
  const ok = first === `${all('☐')} [] / ${all('☐')} []`
    && broken === `☑ Milk 1.50, ☐ Bread 2.50, failed: no price for Eggs, ☐ Rice 4.50, ☐ Tea 5.50 [] / ${all('☐')} [error]`
    && mended === `${all('☑')} [] / ${all('☑')} []` && bare_reports === 2;
  return { ok, first, broken, mended, bare_reports };
}
