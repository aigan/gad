// The hand-driven TODO demo: two tabs on one in-memory hub, controls for the
// kept ideas, and per tab the developer view (stats, draw reasons, explain).
import { configure } from '../../gad/track.mjs';
import { make_world } from './world.mjs';
import { h } from '../lib/h.mjs';
import './der.mjs';

configure({ development: true, report: (error, handle) => console.warn(`${handle?.name}:`, error) });

const world = make_world();
globalThis.world = world; // for the console

function mount(tab) {
  const el = document.createElement('example-todo-der');
  el.id = tab.name;
  el.store = tab.store;
  const dev = h('pre', { class: 'dev' });
  const show = () => {
    const group = tab.store.doc('todo_group', 'main/short');
    dev.textContent = JSON.stringify({
      link: tab.store.net.link, resent: tab.link.resent,
      reasons: el.handle?.reasons, draws: el.handle?.draws,
      explain: group.data && group.explain('percent_done'),
      stats: tab.store.stats(),
    }, null, 1);
  };
  document.getElementById('tabs').append(h('section', { class: 'tab' }, h('h2', {}, `Tab ${tab.name} (${tab.actor})`), el,
    h('details', {}, h('summary', { onclick: show }, 'Developer view: stats, draw reasons, explain'), h('button', { onclick: show }, 'Refresh'), dev)));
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
  ['Bo starts editing (flux)', () => bo.link.flux(t1(bo), 'name', 'Buy m…')],
  ['Bo stops editing', () => bo.link.unflux(t1(bo), 'name')],
  ['Ann: hold "Call mom" (an action in flight)', () => ann.store.doc('todo', 't3').action('hold', {}).catch(console.warn)],
  ['Upgrade the hub', async () => console.log('old hub stopped:', await world.upgrade())],
  ['Release held actions', () => world.release()],
];
document.getElementById('controls').append(...controls.map(([label, fn]) => h('button', { onclick: fn }, label)));
