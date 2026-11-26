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
function view(id, draw, parent = stage) {
  const el = document.createElement('gad-view');
  el.id = id;
  el.draw = draw;
  parent.append(el);
  return el;
}

class Item extends Doc { static kind = 'item'; }

// On cascade 3.x a read of `causality` or `timelines` on a doc returned cascade's
// own object, and cascade never asked the kind's getter of that name for the
// value. Cascade 4.0 keeps those objects under other names, so a kind may define both.
class Note extends Doc {
  static kind = 'note';
  static computed = { causality() { const d = this.data; return d && `because ${d.why}`; } };
  static relations = { timelines: { kind: 'item' } };
}

const subs = [];
const store = new Store({ source: { sub(d) { subs.push(`sub ${d.id}`); }, unsub(d) { subs.push(`unsub ${d.id}`); } } }).register(Item, Note);
store.net.link = 'up';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Returns the doc in the state it has once its source has answered: subscribed,
// live and holding `data`.
function answer(kind, key, data) {
  const doc = store.doc(kind, key);
  store.set_facts(doc, { subscribed: true, live: true });
  store.apply(doc, { data });
  return doc;
}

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

// A list whose cards are views of their own. The list's draw appends the card
// of a key that arrived and removes the card of a key that left, so a card
// starts and stops while cascade records the list's draw.
async function nested_hosts() {
  const from = subs.length;
  const list_doc = answer('item', 'list', { cards: ['a', 'b'] });
  const docs = Object.fromEntries(['a', 'b'].map((key) => [key, answer('item', key, { title: key })]));
  const cards = new Map();
  const list = view('list', function () {
    const keys = store.doc('item', 'list').data.cards;
    for (const [key, el] of cards) if (!keys.includes(key)) { el.remove(); cards.delete(key); }
    for (const key of keys) {
      if (!cards.has(key)) cards.set(key, view(`card-${key}`, function () { this.textContent = store.doc('item', key).data.title; }, this));
    }
  });
  try {
    const a = cards.get('a');
    const b = cards.get('b');
    const draws = () => [list, a, b].map((el) => el.handle.draws);
    const shown = () => [...list.children].map((el) => el.textContent);
    await settled();
    const started = shown();

    store.apply(list_doc, { data: { cards: ['b'] } });
    await settled();
    const unsubs = subs.slice(from).filter((line) => line.startsWith('unsub'));

    // Card a has left the list. Both cards' docs now get new data and are marked as
    // deriving. Card b draws its new title and shows `updating`, both for its own
    // doc. The list and the removed card draw nothing, and the list shows no state
    // for card a's doc.
    for (const [key, doc] of Object.entries(docs)) {
      store.apply(doc, { data: { title: key.toUpperCase() } });
      store.set_facts(doc, { deriving: true });
    }
    await settled();
    const after_removed = { draws: draws(), texts: [a, b].map((el) => el.textContent), states: [list, b].map((el) => el.getAttribute('data-gad-state')) };

    answer('item', 'c', { title: 'c' });
    store.apply(list_doc, { data: { cards: ['b', 'c'] } });
    await settled();
    const after_list = { draws: draws(), shown: shown() };
    return {
      ok: JSON.stringify(started) === '["a","b"]' && JSON.stringify(unsubs) === '["unsub item#a"]'
        && JSON.stringify(after_removed) === '{"draws":[2,1,2],"texts":["a","B"],"states":[null,"updating"]}'
        && JSON.stringify(after_list) === '{"draws":[3,1,2],"shown":["B","c"]}',
      started, unsubs, after_removed, after_list,
    };
  } finally {
    list.remove();
    await settled();
  }
}

// The view draws the computed value named `causality` and the title of the doc
// that the relation named `timelines` gives. It draws both again when the note
// changes and when the related doc changes.
async function kept_names() {
  answer('item', 'one', { title: 'one' });
  const two = answer('item', 'two', { title: 'two' });
  const note = answer('note', 'n', { why: 'rain', timelines: 'one' });
  const el = view('names', function () {
    const n = store.doc('note', 'n');
    this.textContent = `${n.causality}; ${n.timelines.data.title}`;
  });
  try {
    await settled();
    const drawn = el.textContent;
    store.apply(note, { data: { why: 'wind', timelines: 'two' } });
    await settled();
    const redrawn = el.textContent;
    store.apply(two, { data: { title: 'TWO' } });
    await settled();
    const related = el.textContent;
    const draws = el.handle.draws;
    return {
      ok: drawn === 'because rain; one' && redrawn === 'because wind; two' && related === 'because wind; TWO' && draws === 3,
      drawn, redrawn, related, draws,
    };
  } finally {
    el.remove();
    await settled();
  }
}

const result = {};
for (const [name, run] of Object.entries({ siblings, reconnect, wait_and_loading, nested_hosts, kept_names })) {
  try { result[name] = await run(); } catch (e) { result[name] = { ok: false, error: String(e?.stack ?? e) }; }
}
result.reported = errors;
const passed = Object.values(result).every((r) => !r || r.ok !== false) && JSON.stringify(errors) === '["sib0: exploded"]';
document.getElementById('result').textContent = JSON.stringify(result, null, 2);
document.body.dataset.smoke = passed ? 'pass' : 'fail';
