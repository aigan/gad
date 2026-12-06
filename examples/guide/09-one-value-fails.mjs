// Step 9: one value fails, the rest draws. The kind's `label` throws for a name that ends in
// "!". Each tab draws every item inside row(), so the failure costs one row and not the list.
import { Doc } from '../../gad/doc.mjs';
import { configure, track, row, need } from '../../gad/track.mjs';
import { make_world } from '../lib/world.mjs';

class Item extends Doc {
  static kind = 'item';
  static computed = {
    label() {
      const d = this.data;
      if (!d) return undefined;
      if (d.name.endsWith('!')) throw new Error('a name cannot end in !');
      return `${d.done ? '☑' : '☐'} ${d.name}`;
    },
  };
}
const KEYS = ['i1', 'i2', 'i3'];

export default function demo(stage, { log }) {
  // row() reports what it caught to the page's one report hook. This page writes it under the demo.
  configure({ report: (error) => log(`reported: ${error.message}`) });
  stage.innerHTML = `
    <div class="row">
      <button id="break">Ann renames Bread to Bread!</button>
      <button id="mend">Ann renames it back</button>
    </div>
    <div class="tabs"></div>`;
  const world = make_world({ kinds: [Item], docs: [
    { kind: 'item', key: 'i1', data: { name: 'Milk', done: false } },
    { kind: 'item', key: 'i2', data: { name: 'Bread', done: false } },
    { kind: 'item', key: 'i3', data: { name: 'Oat milk', done: true } },
  ] });

  const views = ['ann', 'bo'].map((name) => {
    const { store } = world.tab(name);
    const tab = document.createElement('section');
    tab.className = 'tab';
    tab.id = name;
    tab.innerHTML = `<h4>${name}</h4><ul></ul>
      <p class="muted">rows drawn: <output class="drawn">0</output>, failed: <output class="failed-rows">0</output></p>
      <p class="why muted"></p>`;
    stage.querySelector('.tabs').append(tab);
    const list = tab.querySelector('ul');
    const why = tab.querySelector('.why');

    return track(list, () => {
      const items = KEYS.map((key) => store.doc('item', key));
      need(...items.map((item) => item.data));
      let failed = 0;
      // row(draw, on_error): what draw returns, or, when it throws, what on_error returns.
      list.replaceChildren(...items.map((item) => row(
        () => Object.assign(document.createElement('li'), { textContent: item.label }),
        (error) => {
          failed += 1;
          const li = Object.assign(document.createElement('li'), { className: 'error', textContent: `${item.key} failed: ${error.message} ` });
          const ask = Object.assign(document.createElement('button'), { textContent: 'Why?' });
          // explain(name) runs the computed value again and says what it read and where it failed.
          ask.onclick = () => {
            const told = item.explain('label');
            why.textContent = `${told.name} read ${told.inputs.join(', ')}; the failure came through ${told.provenance.join(' → ')}`;
          };
          li.append(ask);
          return li;
        },
      )));
      why.textContent = '';
      tab.querySelector('.drawn').textContent = KEYS.length - failed;
      tab.querySelector('.failed-rows').textContent = failed;
    });
  });

  const bread = () => world.tabs[0].store.doc('item', 'i2');
  stage.querySelector('#break').onclick = () => bread().action('set', { name: 'Bread!' });
  stage.querySelector('#mend').onclick = () => bread().action('set', { name: 'Bread' });

  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until, lines }) {
  const rows = (tab) => texts(`#${tab} li`);
  await until(() => rows('ann').length === 3 && rows('bo').length === 3, 'both tabs drawn');
  const first = rows('ann');
  click('#break');
  await until(() => text('#ann .failed-rows') === '1' && text('#bo .failed-rows') === '1', 'the failed row in both tabs');
  const state = (tab) => stage.querySelector(`#${tab} ul`).dataset.gadState ?? '';
  const broken = { ann: rows('ann'), bo: rows('bo'), drawn: [text('#ann .drawn'), text('#bo .drawn')], state: [state('ann'), state('bo')] };
  click('#bo li.error button');
  const why = await until(() => text('#bo .why'), 'the explanation');
  const reports = lines();
  click('#mend');
  await until(() => text('#ann .failed-rows') === '0' && text('#bo .failed-rows') === '0', 'the row drawn again');
  const mended = { ann: rows('ann'), bo: rows('bo') };
  const ok = first.join() === '☐ Milk,☐ Bread,☑ Oat milk' && mended.ann.join() === first.join() && mended.bo.join() === first.join()
    && broken.ann[0] === '☐ Milk' && broken.ann[2] === '☑ Oat milk' && broken.bo[0] === '☐ Milk' && broken.bo[2] === '☑ Oat milk'
    && broken.ann[1] === 'i2 failed: a name cannot end in ! Why?' && broken.bo[1] === broken.ann[1] && broken.drawn.join() === '2,2' && broken.state.join() === ','
    && why === 'item#i2.label read item#i2.doc_db, item#i2.key; the failure came through item#i2.label'
    && reports.join() === 'reported: a name cannot end in !,reported: a name cannot end in !' && lines().length === 2;
  return { ok, first, broken, why, reports, mended };
}
