// A host that is disconnected is not drawn, and loses nothing by it. The doc changes twice
// while the line is out of the page; connect() draws it once, from the doc as it is then.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { track } from '../../../gad/track.mjs';

class Item extends Doc { static kind = 'item'; }

export default function demo(stage) {
  stage.innerHTML = `
    <div id="place"><p class="value" id="line"></p></div>
    <p class="muted">draws: <output id="draws"></output> · the doc's name now: <output id="name"></output></p>
    <div class="row"><button id="detach">Detach the line</button><button id="edit">Bo edits the name</button>
      <button id="attach">Attach the line</button></div>`;
  const store = new Store().register(Item);
  const item = store.local('item', 'i1', { name: 'Milk 1' });
  const line = stage.querySelector('#line');
  let draws = 0;
  const view = track(line, () => {
    line.textContent = item.data.name;
    stage.querySelector('#draws').textContent = ++draws;
  });
  const show = () => { stage.querySelector('#name').textContent = item.data.name; };
  show();

  let n = 1;
  stage.querySelector('#edit').onclick = () => { store.apply(item, { patch: { name: `Milk ${++n}` } }); show(); };
  // What a custom element does in disconnectedCallback and connectedCallback.
  stage.querySelector('#detach').onclick = () => { line.remove(); view.disconnect(); };
  stage.querySelector('#attach').onclick = () => { stage.querySelector('#place').append(line); view.connect(); };
  return () => view.disconnect();
}

export async function check(stage, { click, text, until }) {
  const saw = { first: `${text('#line')}, draws ${text('#draws')}` };
  click('#detach');
  click('#edit'); click('#edit');
  await new Promise((resolve) => setTimeout(resolve, 30));
  saw.detached = `in the page: ${Boolean(stage.querySelector('#line'))}, draws ${text('#draws')}, name ${text('#name')}`;
  click('#attach');
  saw.attached = `${text('#line')}, draws ${text('#draws')}`;   // read at once: connect() draws synchronously
  click('#edit');
  await until(() => text('#line') === 'Milk 4', 'the next edit drawn');
  saw.after = `${text('#line')}, draws ${text('#draws')}`;
  const ok = saw.first === 'Milk 1, draws 1' && saw.detached === 'in the page: false, draws 1, name Milk 3'
    && saw.attached === 'Milk 3, draws 2' && saw.after === 'Milk 4, draws 3';
  return { ok, ...saw };
}
