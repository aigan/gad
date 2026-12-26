// The value being typed is held by the source, not by the tab that typed it. link.flux sends
// {field, value}; every other tab reading the doc gets doc.flux, also one that opens later.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }

// What a tab shows: the name the source has, and the flux mark on the name field, if any.
function reader(tab, panel) {
  return track(panel.querySelector('.view'), () => {
    const todo = tab.store.doc('todo', 't1');
    const [data] = need(todo.data);
    const mark = todo.flux.name;                          // {by, value}, or undefined
    panel.querySelector('.name').textContent = data.name;
    panel.querySelector('.typing').textContent = mark ? `${mark.by} is typing: ${mark.value}` : '';
  });
}

export default function demo(stage) {
  const world = make_world({ kinds: [Todo], docs: [{ kind: 'todo', key: 't1', data: { name: 'Milk' } }] });
  const panel = (name) => `<section class="tab" id="${name}"><h4>${name}</h4>
    <div class="view"><p class="value name"></p><p class="flux typing"></p></div></section>`;
  stage.innerHTML = `<div class="tabs">${panel('ann')}${panel('bo')}</div>
    <p class="row"><input id="field" aria-label="Ann's new name" placeholder="Ann types here">
      <button id="stop">Ann stops editing</button></p>
    <p class="row"><button id="close">Ann's tab closes</button> <button id="open">Cy opens the page</button></p>`;
  const $ = (selector) => stage.querySelector(selector);
  const ann = world.tab('ann');
  const views = [reader(ann, $('#ann')), reader(world.tab('bo'), $('#bo'))];
  const todo = () => ann.store.doc('todo', 't1');

  // Each keystroke replaces the mark. Nothing is staged or saved in this demo: data stays "Milk".
  $('#field').oninput = () => ann.link.flux(todo(), { field: 'name', value: $('#field').value });
  $('#stop').onclick = () => ann.link.unflux(todo(), 'name');
  // A closing tab stops its link. The hub ends its mark one delay (a second) later.
  $('#close').onclick = () => {
    views[0].disconnect(); ann.link.stop();
    $('#ann .view').textContent = '(closed)';
    $('#field').disabled = $('#stop').disabled = $('#close').disabled = true;
  };
  // A tab that never saw ann type: what it shows comes from the source with its first read.
  $('#open').onclick = () => {
    $('#open').disabled = true;
    $('.tabs').insertAdjacentHTML('beforeend', panel('cy'));
    views.push(reader(world.tab('cy'), $('#cy')));
  };
  return () => { views.forEach((view) => view.disconnect()); world.stop(); };
}

export async function check(stage, { click, type, text, until }) {
  const state = (tab) => stage.querySelector(`#${tab} .view`).dataset.gadState ?? '';
  await until(() => text('#ann .name') === 'Milk' && text('#bo .name') === 'Milk', 'both tabs drawn');
  type('#field', 'Oat mi');
  await until(() => text('#bo .typing') === 'user:ann is typing: Oat mi', "ann's value in bo's tab");
  const typing = { bo_name: text('#bo .name'), bo_state: state('bo'), ann_name: text('#ann .name'), ann_state: state('ann'), ann_typing: text('#ann .typing') };
  click('#stop');
  await until(() => text('#bo .typing') === '' && state('bo') === '' && text('#ann .typing') === '' && state('ann') === '', 'the mark taken back in both tabs');
  type('#field', 'Oat milk');
  await until(() => text('#bo .typing') === 'user:ann is typing: Oat milk', 'the second mark');
  click('#close');
  await until(() => text('#bo .typing') === '' && state('bo') === '', 'the closed tab\'s mark ended');
  click('#open');
  await until(() => text('#cy .name') === 'Milk', "cy's first read");
  const later = { cy_typing: text('#cy .typing'), cy_state: state('cy'), bo_typing: text('#bo .typing'), bo_state: state('bo'), ann: text('#ann .view') };
  const ok = typing.bo_name === 'Milk' && typing.bo_state === 'flux' && typing.ann_name === 'Milk' && typing.ann_state === '' && typing.ann_typing === ''
    && later.cy_typing === '' && later.cy_state === ''
    && later.bo_typing === '' && later.bo_state === '' && later.ann === '(closed)';
  return { ok, typing, later };
}
