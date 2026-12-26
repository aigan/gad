// A custom element drawn by track(). The class extends HTMLElement and nothing else: it has no
// base class of Gad's, no properties to declare and no render method. Connecting starts the
// draw, disconnecting ends it.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { track } from '../../../gad/track.mjs';

class Item extends Doc { static kind = 'item'; }
const store = new Store().register(Item);
let item;        // the doc the element draws; each run of the demo makes a new one

class ItemLine extends HTMLElement {
  draws = 0;
  connectedCallback() {
    // The draw reads the doc. track runs it again when the doc changes.
    this.view = track(this, () => { this.textContent = `${item.data.name} · drawn ${++this.draws} times`; });
  }
  disconnectedCallback() { this.view.disconnect(); }
}
if (!customElements.get('robustness-item-line')) customElements.define('robustness-item-line', ItemLine);

export default function demo(stage) {
  item = store.local('item', 'i1', { name: 'Milk' });
  stage.innerHTML = `
    <p class="value" id="slot"><robustness-item-line></robustness-item-line></p>
    <div class="row"><button id="rename">Rename</button><button id="remove">Remove the element</button>
      <button id="back">Put a new one in</button></div>`;
  const slot = stage.querySelector('#slot');
  const names = ['Oat milk', 'Milk'];
  stage.querySelector('#rename').onclick = () => store.apply(item, { patch: { name: names[item.data.name === 'Milk' ? 0 : 1] } });
  stage.querySelector('#remove').onclick = () => slot.replaceChildren();
  stage.querySelector('#back').onclick = () => slot.replaceChildren(document.createElement('robustness-item-line'));
  return () => slot.replaceChildren();   // removing the element disconnects its draw
}

export async function check(stage, { click, text, until }) {
  const saw = { first: text('#slot') };
  click('#rename');
  saw.renamed = await until(() => text('#slot') !== saw.first && text('#slot'), 'the rename drawn');
  const gone = stage.querySelector('robustness-item-line');
  click('#remove');
  click('#rename');
  await new Promise((resolve) => setTimeout(resolve, 30));   // time for a draw, were one owed
  saw.removed = text('#slot');
  saw.gone = gone.textContent;                                // the removed element was not drawn again
  click('#back');
  saw.back = text('#slot');
  const ok = saw.first === 'Milk · drawn 1 times' && saw.renamed === 'Oat milk · drawn 2 times' && saw.removed === '' && saw.gone === saw.renamed && saw.back === 'Milk · drawn 1 times';
  return { ok, ...saw };
}
