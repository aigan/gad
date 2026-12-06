// A light-DOM element takes the page's look. The todo example's element, <example-todo-der>,
// appends its rows to itself and has no shadow root, so a rule of the page reaches every row.
// Here the same element stands twice in one tab, and the page styles the two differently.
import { configure } from '../../../gad/track.mjs';
import { make_world } from '../../todo/world.mjs';
import '../../todo/der.mjs';   // defines <example-todo-der>

// The page's stylesheet. The element ships none and knows neither class.
const RULES = `
.look-list example-todo-der li { border-bottom: 1px solid currentColor; }
.look-card example-todo-der li { border: 2px solid currentColor; border-radius: 8px; margin: .3rem 0; padding: .2rem .5rem; }
.look-card example-todo-der h2 { font-variant: small-caps; }
example-todo-der [done] { text-decoration: line-through; }
example-todo-der .failed { color: crimson; }`;

export default function demo(stage) {
  stage.innerHTML = `
    <style>${RULES}</style>
    <div class="row"><button id="swap">Swap the two looks</button></div>
    <div class="tabs">
      <section class="tab look-list" id="left"><h4></h4></section>
      <section class="tab look-card" id="right"><h4></h4></section>
    </div>
    <p class="muted">shadow roots: <output id="shadow"></output> · row border, left and right: <output id="borders"></output></p>`;
  // The example has one todo whose label fails on purpose. The element draws that failure in the
  // row's place and reports it. The page has one reporter; this one hands the error to the host as
  // an event, which nothing here listens for: the demo styles the failed row instead.
  configure({ report: (error, handle) => handle.host.dispatchEvent(new CustomEvent('gad-report', { bubbles: true, detail: error })) });
  const world = make_world();
  const ann = world.tab('ann');

  // The same element class twice, on one store. Nothing about its look is passed in.
  const els = ['left', 'right'].map((side) => {
    const el = document.createElement('example-todo-der');
    el.id = `styling-${side}`;
    el.store = ann.store;
    stage.querySelector(`#${side}`).append(el);
    return el;
  });

  // What the browser computed for the first row of each, read back for the page to show.
  const sides = [...stage.querySelectorAll('.tab')];
  const read = () => {
    for (const side of sides) side.querySelector('h4').textContent = side.classList.contains('look-card') ? 'page look: card' : 'page look: list';
    stage.querySelector('#shadow').textContent = els.filter((el) => el.shadowRoot).length;
    stage.querySelector('#borders').textContent = els.map((el) => { const li = el.querySelector('li'); return li ? getComputedStyle(li).borderTopWidth : '…'; }).join(' and ');
  };
  stage.querySelector('#swap').onclick = () => { for (const side of sides) { side.classList.toggle('look-list'); side.classList.toggle('look-card'); } read(); };
  const drawn = new MutationObserver(read);   // the rows arrive from the hub after the first draw
  for (const el of els) drawn.observe(el, { childList: true, subtree: true });
  read();

  return () => { drawn.disconnect(); for (const el of els) el.remove(); for (const tab of world.tabs) tab.link.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  await until(() => stage.querySelectorAll('#left li').length === 4 && stage.querySelectorAll('#right li').length === 4, 'four todos in each element');
  const first = { shadow: text('#shadow'), borders: text('#borders'), looks: texts('h4').join(' | ') };
  // A change made in one element shows in the other: they are the same docs, only styled apart.
  stage.querySelector('#left li input').click();
  await until(() => stage.querySelector('#left li .name').hasAttribute('done') && stage.querySelector('#right li .name').hasAttribute('done'), 'both elements showing the todo done');
  const both = (selector, property) => ['#left', '#right'].map((side) => getComputedStyle(stage.querySelector(`${side} ${selector}`))[property]).join(' and ');
  const struck = both('li .name', 'textDecorationLine');
  const failed = both('li:last-child.failed', 'color');   // crimson, from the page
  click('#swap');
  const swapped = { borders: text('#borders'), looks: texts('h4').join(' | ') };
  const ok = first.shadow === '0' && first.borders === '0px and 2px' && swapped.borders === '2px and 0px'
    && first.looks === 'page look: list | page look: card' && swapped.looks === 'page look: card | page look: list' && struck === 'line-through and line-through' && failed === 'rgb(220, 20, 60) and rgb(220, 20, 60)';
  return { ok, first, swapped, struck, failed };
}
