// The state side of tab panels, with plain buttons as the tab strip. Each panel has an active()
// handle gating both track draws and request reads. Leaving a panel hides its handle; choosing
// one activates its handle while it is still visually hidden, awaits show() until its owed and
// wake-up reads have landed, and only then swaps DOM `hidden`.
import { Doc, Store } from '../../../gad/doc.mjs';
import { track } from '../../../gad/track.mjs';
import { request, active } from '../../../gad/request.mjs';

class Folder extends Doc { static kind = 'panel_folder'; }
class Clock extends Doc { static kind = 'panel_clock'; }
const NAMES = ['Inbox', 'Archive'];
const loads = {};
// Each folder's data takes 400 ms to load.
const folders = request(Folder, async (key) => {
  loads[key] += 1;
  await new Promise((resolve) => setTimeout(resolve, 400));
  return { text: `${key}: 3 letters (load ${loads[key]})` };
});

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row">${NAMES.map((name) => `<button class="strip">${name}</button>`).join('')}
      <span class="muted">showing: <output id="showing">Inbox</output></span></div>
    ${NAMES.map((name, i) => `<section class="tab" id="${name}" ${i ? 'hidden' : ''}></section>`).join('')}
    <p class="muted">${NAMES.map((name) => `${name}: <output id="draws-${name}">0</output> draws, <output id="loads-${name}">0</output> loads`).join(' · ')}</p>
    <div class="row"><button id="clock">Tick the clock</button><button id="mail">New mail: refresh both</button></div>`;
  const $ = (id) => stage.querySelector(`#${id}`);
  const showing = $('showing');
  const store = new Store().register(Folder, Clock);
  const clock = store.local('panel_clock', 'c', { ticks: 0 });
  const panels = NAMES.map((name, i) => {
    loads[name] = 0;
    const host = $(name);
    const hold = active(i === 0);
    let draws = 0;
    // An inactive panel neither draws nor starts reads; show() wakes it while still hidden.
    const view = track(host, () => {
      const folder = store.doc('panel_folder', name);
      folders.read(folder, { active: hold });
      host.textContent = `${folder.data?.text ?? 'not read yet'} · clock ${clock.data.ticks}`;
      $(`draws-${name}`).textContent = ++draws;
      $(`loads-${name}`).textContent = loads[name];
    }, { active: hold });
    return { name, host, hold, view };
  });
  let current = panels[0];

  async function choose(next) {
    if (next === current) return;
    current.hold.hide();
    showing.textContent = `${current.name}, until ${next.name} has its data`;
    await next.hold.show(); // reads what the panel owes; settles when it has landed
    current.host.hidden = true;
    next.host.hidden = false;
    current = next;
    showing.textContent = next.name;
  }
  stage.querySelectorAll('.strip').forEach((button, i) => { button.onclick = () => choose(panels[i]); });
  $('clock').onclick = () => store.apply(clock, { data: { ticks: clock.data.ticks + 1 } });
  $('mail').onclick = () => {
    for (const { name, hold } of panels) folders.read(store.doc('panel_folder', name), { mode: 'again', active: hold });
  };

  // A read still pending is cancelled, so that it cannot count a load in the next run.
  return () => { for (const { name, view } of panels) { folders.cancel(store.doc('panel_folder', name)); view.disconnect(); } };
}

export async function check(stage, { click, text, until, sleep }) {
  const archive = () => ({ draws: Number(text('#draws-Archive')), loads: text('#loads-Archive') });
  const hidden = () => `${stage.querySelector('#Inbox').hidden}/${stage.querySelector('#Archive').hidden}`;
  await until(() => text('#Inbox') === 'Inbox: 3 letters (load 1) · clock 0', 'the inbox read');
  const start = { ...archive(), text: stage.querySelector('#Archive').textContent };
  click('#clock');
  await until(() => text('#Inbox') === 'Inbox: 3 letters (load 1) · clock 1', 'the shown panel drawn');
  const ticked = archive();
  click('Archive');
  const waiting = { showing: text('#showing'), hidden: hidden() };
  await until(() => text('#showing') === 'Archive', 'the swap');
  const swapped = { hidden: hidden(), archive: text('#Archive'), loads: text('#loads-Archive') };
  click('#mail');
  await until(() => text('#Archive') === 'Archive: 3 letters (load 2) · clock 1', 'the shown panel refreshed');
  await sleep(500); // long enough for the hidden inbox to have loaded, had its read not been held
  const held = text('#loads-Inbox');
  click('Inbox');
  await until(() => text('#showing') === 'Inbox', 'the swap back');
  const back = text('#Inbox');
  const ok = start.draws === 0 && start.loads === '0' && ticked.draws === 0 && ticked.loads === '0'
    && waiting.showing === 'Inbox, until Archive has its data' && waiting.hidden === 'false/true'
    && swapped.hidden === 'true/false' && swapped.archive === 'Archive: 3 letters (load 1) · clock 1' && swapped.loads === '1'
    && held === '1' && back === 'Inbox: 3 letters (load 2) · clock 1';
  return { ok, start, ticked, waiting, swapped, held, back };
}
