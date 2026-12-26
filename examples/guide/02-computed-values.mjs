// Step 2: values a kind computes. The item of step 1 gains three values that are worked out
// from its data: two computed ones and a prepared one. The draw reads them like fields.
import { Doc } from '../../gad/doc.mjs';
import { Store } from '../../gad/store.mjs';
import { track } from '../../gad/track.mjs';

const runs = { long: 0, letters: 0 };   // how often each function below has run, for the page

class Item extends Doc {
  static kind = 'item';
  // A computed value is a function of the doc. It is not kept: every read runs it.
  static computed = {
    long() { runs.long += 1; return this.data.name.length > 10; },
    label() { return `${this.data.done ? '☑' : '☐'} ${this.data.name}`; },
  };
  // A prepared value is kept while a draw reads it. It runs again when the doc changes, however
  // often it is read.
  static prepared = {
    letters() { runs.letters += 1; return this.data.name.replaceAll(' ', '').length; },
  };
}

export default function demo(stage) {
  stage.innerHTML = `
    <p><label>Name <input id="name" value="Oat milk"></label></p>
    <p class="value" id="item"></p>
    <p>long: <output id="long"></output> · letters: <output id="letters"></output></p>
    <p class="muted"><code>long</code> ran <output id="long-runs"></output> times,
      <code>letters</code> ran <output id="letters-runs"></output> times</p>
    <div class="row">
      <button id="read">Read both three times</button>
      <button id="toggle">Toggle done</button>
    </div>`;
  runs.long = runs.letters = 0;
  const store = new Store().register(Item);
  const item = store.local('item', 'i1', { name: 'Oat milk', done: false });
  const show = (id, value) => { stage.querySelector(id).textContent = value; };
  const show_runs = () => { show('#long-runs', runs.long); show('#letters-runs', runs.letters); };

  // The draw reads item.label, item.long and item.letters the way step 1 read item.data.
  const host = stage.querySelector('#item');
  const view = track(host, () => {
    host.textContent = item.label;
    show('#long', item.long ? 'yes' : 'no');
    show('#letters', item.letters);
    show_runs();
  });

  stage.querySelector('#name').oninput = (event) => store.apply(item, { patch: { name: event.target.value } });
  stage.querySelector('#toggle').onclick = () => store.apply(item, { patch: { done: !item.data.done } });
  // Reading changes nothing, so no draw follows; the run counts are shown by hand.
  stage.querySelector('#read').onclick = () => {
    for (let i = 0; i < 3; i += 1) { item.long; item.letters; }
    show_runs();
  };

  return () => view.disconnect();
}

export async function check(stage, { click, type, text, until, sleep }) {
  // What the page shows: label | long | letters | runs of long | runs of letters.
  const see = () => ['#item', '#long', '#letters', '#long-runs', '#letters-runs'].map((id) => text(id)).join(' | ');
  const seen = [see()];
  const step = async (act, want) => { act(); await until(() => see() === want, want).finally(() => seen.push(see())); };
  const ok0 = seen[0] === '☐ Oat milk | no | 7 | 1 | 1';
  // One input event for each character, as a reader types them.
  await step(() => type('#name', 'Oat milk '), '☐ Oat milk | no | 7 | 2 | 2');         // a space: letters stays 7
  await step(() => type('#name', 'Oat milk 1'), '☐ Oat milk 1 | no | 8 | 3 | 3');      // ten characters
  await step(() => type('#name', 'Oat milk 1l'), '☐ Oat milk 1l | yes | 9 | 4 | 4');   // the eleventh
  await step(() => click('#read'), '☐ Oat milk 1l | yes | 9 | 7 | 4');                 // three reads
  await step(() => click('#toggle'), '☑ Oat milk 1l | yes | 9 | 8 | 5');               // a change
  await sleep(50);                                                                     // nothing runs late
  return { ok: ok0 && see() === '☑ Oat milk 1l | yes | 9 | 8 | 5', seen };
}
