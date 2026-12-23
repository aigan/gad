// The state side of tab panels, with plain buttons as the tab strip. A panel is active when the
// tabs say so, and a letter inside it asks its panel. Choosing a tab makes its panel active while
// it is still visually hidden; the page swaps DOM `hidden` once the panel has its data.
import { Doc } from '../../../gad/doc.mjs';
import { world, until } from '../../../gad/engine.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Folder extends Doc { static kind = 'panel_folder'; }
class Clock extends Doc { static kind = 'panel_clock'; }
const NAMES = ['Inbox', 'Archive'];

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row">${NAMES.map((name) => `<button class="strip">${name}</button>`).join('')}
      <span class="muted">showing: <output id="showing">Inbox</output></span></div>
    ${NAMES.map((name, i) => `<section class="tab" id="${name}" ${i ? 'hidden' : ''}><p class="folder"></p><p class="clock"></p></section>`).join('')}
    <p class="muted">draws of the clock in ${NAMES.map((name) => `${name}: <output id="draws-${name}">0</output>`).join(' · ')}</p>
    <div class="row"><button id="tick">Tick the clock</button><button id="mail">New mail in both</button></div>`;
  const $ = (id) => stage.querySelector(`#${id}`);
  const page = make_world({ kinds: [Folder, Clock], docs: [
    { kind: 'panel_clock', key: 'c', data: { ticks: 0 } },
    ...NAMES.map((key) => ({ kind: 'panel_folder', key, data: { letters: 3 } })),
  ] });
  page.slow(150); // so that the wait for a new panel's data shows
  const { store } = page.tab('ann');
  const tabs = world.observable({ current: 'Inbox' });
  const folder = (name) => store.doc('panel_folder', name);

  const views = NAMES.flatMap((name) => {
    const panel = { get active() { return tabs.current === name; } };
    const clock = { get active() { return panel.active; } }; // inside the panel, with a draw of its own
    let draws = 0;
    return [
      track(stage.querySelector(`#${name} .folder`), (host) => {
        if (!panel.active) return;
        host.textContent = `${name}: ${folder(name).data?.letters ?? '…'} letters`;
      }),
      track(stage.querySelector(`#${name} .clock`), (host) => {
        if (!clock.active) return;
        host.textContent = `clock ${store.doc('panel_clock', 'c').data?.ticks ?? '…'}`;
        $(`draws-${name}`).textContent = ++draws;
      }),
    ];
  });

  let shown = 'Inbox';
  async function choose(name) {
    tabs.current = name; // the panel draws from here on, still hidden
    $('showing').textContent = `${shown}, until ${name} has its data`;
    await until(() => tabs.current !== name || folder(name).data !== undefined);
    if (tabs.current !== name) return; // another tab was chosen meanwhile
    $(shown).hidden = true;
    $(name).hidden = false;
    shown = name;
    $('showing').textContent = name;
  }
  stage.querySelectorAll('.strip').forEach((button, i) => { button.onclick = () => choose(NAMES[i]); });
  let ticks = 0;
  let letters = 3;
  $('tick').onclick = () => page.source.commit([{ kind: 'panel_clock', key: 'c', data: { ticks: ++ticks } }]);
  $('mail').onclick = () => {
    letters += 1;
    page.source.commit(NAMES.map((key) => ({ kind: 'panel_folder', key, data: { letters } })));
  };
  return () => { for (const view of views) view.disconnect(); page.stop(); };
}

export async function check(stage, { click, text, until, sleep }) {
  const body = (name) => stage.querySelector(`#${name}`).textContent;
  const hidden = () => `${stage.querySelector('#Inbox').hidden}/${stage.querySelector('#Archive').hidden}`;
  await until(() => body('Inbox') === 'Inbox: 3 lettersclock 0', 'the inbox drawn');
  click('#tick');
  await until(() => body('Inbox') === 'Inbox: 3 lettersclock 1', 'the shown panel drawn again');
  const ticked = { archive: body('Archive'), draws: text('#draws-Archive') };
  click('Archive');
  const waiting = { showing: text('#showing'), hidden: hidden() };
  await until(() => text('#showing') === 'Archive', 'the swap');
  const swapped = { hidden: hidden(), archive: body('Archive') };
  const inbox_draws = text('#draws-Inbox');
  click('#tick');
  click('#mail');
  await until(() => body('Archive') === 'Archive: 4 lettersclock 2', 'the shown panel drawn from the source');
  await sleep(50); // long enough for the hidden inbox to have drawn, had the changes run it
  const kept = { inbox: body('Inbox'), same_draws: text('#draws-Inbox') === inbox_draws };
  click('Inbox');
  await until(() => text('#showing') === 'Inbox', 'the swap back');
  await until(() => body('Inbox') === 'Inbox: 4 lettersclock 2', 'current values, with nothing asked for');
  const ok = ticked.archive === '' && ticked.draws === '0'
    && waiting.showing === 'Inbox, until Archive has its data' && waiting.hidden === 'false/true'
    && swapped.hidden === 'true/false' && swapped.archive.startsWith('Archive: 3 letters')
    && kept.inbox === 'Inbox: 3 lettersclock 1' && kept.same_draws;
  return { ok, ticked, waiting, swapped, kept };
}
