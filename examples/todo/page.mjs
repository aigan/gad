// The hand-driven TODO demo: two tabs on one in-memory hub, controls that slow
// the hub, make another person's edit, show who is typing, hold an action in
// flight and upgrade the hub, and per tab the developer view (stats, draw reasons, explain,
// and a doc as the DevTools console shows it).
import { configure } from '../../gad/track.mjs';
// Registers the console formatter for docs; Chrome uses it once "Custom
// formatters" is enabled in the DevTools settings (Preferences > Console).
import { formatter_doc } from '../../gad/devtools.mjs';
import { make_world } from './world.mjs';
import { h } from '../lib/h.mjs';
import './der.mjs';
import './list.mjs';

configure({ development: true, report: (error, handle) => console.warn(`${handle?.name}:`, error) });

const world = make_world();
globalThis.world = world; // for the console

// What the console draws from a formatter's JsonML, as DOM: an object reference
// becomes that doc's own header, or JSON for plain data.
function console_view(node) {
  if (!Array.isArray(node)) return String(node);
  const [tag, attributes, ...children] = node;
  if (tag === 'object') {
    const header = formatter_doc.header(attributes.object);
    return header ? console_view(header) : JSON.stringify(attributes.object);
  }
  return h(tag, { style: attributes.style }, children.map(console_view));
}
const as_console = (doc) => h('div', { class: 'console' }, console_view(formatter_doc.header(doc)), console_view(formatter_doc.body(doc)));

function mount(tab) {
  const el = document.createElement('example-todo-der');
  el.id = tab.name;
  el.store = tab.store;
  // The same tab's list with a tentative entry row: the other way to add (list.mjs).
  const list = document.createElement('example-todo-list');
  list.id = `${tab.name}-list`;
  list.store = tab.store;
  const dev = h('pre', { class: 'dev' });
  const logged = h('div', {});
  const show = () => {
    const group = tab.store.doc('todo_group', 'main/short');
    const todo = tab.store.doc('todo', 't1');
    console.log(`tab ${tab.name}:`, todo, group);
    logged.replaceChildren(h('p', {}, 'As console.log shows these docs (logged to the console too):'), as_console(todo), as_console(group));
    dev.textContent = JSON.stringify({
      link: tab.store.net.link, resent: tab.link.resent,
      reasons: el.handle?.reasons, draws: el.handle?.draws,
      explain: group.data && group.explain('percent_done'),
      stats: tab.store.stats(),
    }, null, 1);
  };
  document.getElementById('tabs').append(h('section', { class: 'tab' }, h('h2', {}, `Tab ${tab.name} (${tab.actor})`), el, list,
    h('details', {}, h('summary', { onclick: show }, 'Developer view: console view of a doc, stats, draw reasons, explain'), h('button', { onclick: show }, 'Refresh'), logged, dev)));
  return el;
}

const ann = world.tab('ann');
const bo = world.tab('bo');
mount(ann);
mount(bo);

const t1 = (tab) => tab.store.doc('todo', 't1');
const controls = [
  ['Slow hub (2 s)', () => world.slow(2000)],
  ['Fast hub', () => world.slow(0)],
  ['Bo edits "Buy milk"', () => t1(bo).action('set', { name: 'Buy oat milk' })],
  ['Bo starts editing (flux)', () => bo.link.flux(t1(bo), { field: 'name', value: 'Buy m…' })],
  ['Bo stops editing', () => bo.link.unflux(t1(bo), 'name')],
  ['Ann: hold "Call mom" (an action in flight)', () => ann.store.doc('todo', 't3').action('hold', {}).catch(console.warn)],
  ['Upgrade the hub', async () => console.log('old hub stopped:', await world.upgrade())],
  ['Release held actions', () => world.release()],
];
document.getElementById('controls').append(...controls.map(([label, fn]) => h('button', { onclick: fn }, label)));
