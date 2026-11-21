// The browser half of track's tests (test/track.test.mjs is the node half,
// on a DOM-free stand-in). Each scenario returns {ok, ...what it saw}.
import { world } from '../gad/engine.mjs';
import { Doc, Store, UPDATING_AFTER_MS } from '../gad/doc.mjs';
import { track, need, settled, configure } from '../gad/track.mjs';

const errors = [];
configure({ development: true, report: (error, handle) => errors.push(`${handle?.name}: ${error.message}`) });

// A view element: track starts on connect, stops on disconnect, and draws
// with whatever its `draw` does; textContent is the renderer here.
class GadView extends HTMLElement {
  connectedCallback() {
    if (this.handle) this.handle.connect();
    else this.handle = track(this, this.draw, { name: this.id });
  }
  disconnectedCallback() { this.handle.disconnect(); }
}
customElements.define('gad-view', GadView);

const stage = document.getElementById('stage');
function view(id, draw) {
  const el = document.createElement('gad-view');
  el.id = id;
  el.draw = draw;
  stage.append(el);
  return el;
}

class Item extends Doc { static kind = 'item'; }
const subs = [];
const store = new Store({ source: { sub(d) { subs.push(`sub ${d.id}`); }, unsub(d) { subs.push(`unsub ${d.id}`); } } }).register(Item);
store.net.link = 'up';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function siblings() {
  const o = world.observable({ n: 0 });
  const els = [0, 1, 2].map((i) => view(`sib${i}`, function () {
    if (i === 0 && o.n === 1) throw new Error('exploded');
    this.textContent = `n=${o.n}`;
  }));
  o.n = 1;
  await settled();
  const after_throw = els.map((el) => el.textContent);
  o.n = 2;
  await settled();
  const recovered = els.map((el) => el.textContent);
  const state = els[0].getAttribute('data-gad-state');
  els.forEach((el) => el.remove());
  return {
    ok: JSON.stringify(after_throw) === '["n=0","n=1","n=1"]' && recovered.every((t) => t === 'n=2') && state === null,
    after_throw, recovered,
  };
}

async function reconnect() {
  const doc = store.doc('item', 'r');
  store.set_facts(doc, { subscribed: true, live: true });
  store.apply(doc, { data: { title: 'A' } });
  const el = view('reconnect', function () { this.textContent = store.doc('item', 'r').data.title; });
  await settled();
  el.remove();
  store.apply(doc, { data: { title: 'B' } });
  await settled();
  const while_out = el.textContent;
  const released = subs.includes('unsub item#r');
  stage.append(el);
  const back = el.textContent;
  await settled();
  el.remove();
  await settled();
  return { ok: while_out === 'A' && released && back === 'B', while_out, released, back };
}

async function wait_and_loading() {
  const doc = store.doc('item', 'w');
  store.set_facts(doc, { subscribed: true });
  const el = view('wait', function () {
    const [d] = need(store.doc('item', 'w').data);
    this.textContent = d.title;
  });
  el.textContent = 'previous';
  const before_delay = el.getAttribute('data-gad-state');
  await sleep(UPDATING_AFTER_MS + 50);
  const after_delay = [el.getAttribute('data-gad-state'), el.getAttribute('aria-busy'), el.textContent];
  store.set_facts(doc, { live: true });
  store.apply(doc, { data: { title: 'arrived' } });
  await settled();
  const drawn = [el.textContent, el.getAttribute('data-gad-state'), el.getAttribute('aria-busy')];
  store.set_facts(doc, { deriving: true });
  await settled();
  const updating = el.getAttribute('data-gad-state');
  el.remove();
  await settled();
  return {
    ok: before_delay === null && JSON.stringify(after_delay) === '["loading","true","previous"]'
      && JSON.stringify(drawn) === '["arrived",null,null]' && updating === 'updating',
    before_delay, after_delay, drawn, updating,
  };
}

const result = {};
for (const [name, run] of Object.entries({ siblings, reconnect, wait_and_loading })) {
  try { result[name] = await run(); } catch (e) { result[name] = { ok: false, error: String(e?.stack ?? e) }; }
}
result.reported = errors;
const passed = Object.values(result).every((r) => !r || r.ok !== false) && JSON.stringify(errors) === '["sib0: exploded"]';
document.getElementById('result').textContent = JSON.stringify(result, null, 2);
document.body.dataset.smoke = passed ? 'pass' : 'fail';
