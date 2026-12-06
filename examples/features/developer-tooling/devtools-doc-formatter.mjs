// The console view of a doc. Importing gad/devtools.mjs registers a formatter that Chrome's
// console uses once "Custom formatters" is on in the DevTools settings. Here the page asks
// the same formatter and draws its answer, so the view shows without opening DevTools.
import { Doc } from '../../../gad/doc.mjs';
import { formatter_doc } from '../../../gad/devtools.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Pot extends Doc {
  static kind = 'pot';
  static computed = {
    label() { return this.data && `${this.data.plant} pot`; },
    price() { if (this.data) throw new Error('no price list'); },   // a value that fails
  };
}

// What a console does with the formatter's answer (JsonML: [tag, attributes, …children]).
function as_dom(node) {
  if (!Array.isArray(node)) return String(node);
  const [tag, attributes, ...children] = node;
  if (tag === 'object') return JSON.stringify(attributes.object);   // a console draws the object itself
  const el = document.createElement(tag);
  if (attributes.style) el.style.cssText = attributes.style;
  el.append(...children.map(as_dom));
  return el;
}

export default function demo(stage) {
  stage.innerHTML = '<p class="value" id="pot"></p><div class="row"><button id="log">console.log(pot)</button></div><p id="header" class="muted">not logged</p><div id="body"></div>';
  const world = make_world({ kinds: [Pot], docs: [{ kind: 'pot', key: 'p1', data: { plant: 'Basil' } }] });
  const { store } = world.tab('ann');

  const host = stage.querySelector('#pot');
  const view = track(host, () => { host.textContent = store.doc('pot', 'p1').label ?? '…'; });

  stage.querySelector('#log').onclick = () => {
    const pot = store.doc('pot', 'p1');
    console.log(pot);                                                           // in the console
    stage.querySelector('#header').replaceChildren(as_dom(formatter_doc.header(pot)));   // the one line
    stage.querySelector('#body').replaceChildren(as_dom(formatter_doc.body(pot)));       // opened
  };
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  await until(() => text('#pot') === 'Basil pot', 'the pot drawn');
  click('#log');
  const rows = Object.fromEntries([...stage.querySelectorAll('#body tr')].map((tr) => [tr.cells[0].textContent, tr.cells[1].textContent]));
  const saw = { header: text('#header'), names: Object.keys(rows), rows, registered: globalThis.devtoolsFormatters?.includes(formatter_doc) };
  const ok = saw.header === 'pot#p1 normal' && rows.doc_db === '{"plant":"Basil"}' && rows.live === 'true' && rows.label === 'Basil pot'
    && rows.price === 'error: no price list (pot#p1.price)' && saw.registered === true;
  return { ok, ...saw };
}
