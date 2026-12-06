// Step 10: another person's change. Two tabs with different actors read item#i1. A change made
// by the other actor arrives as usual, and the doc also keeps what this tab last accepted in
// doc_old until the reader calls acknowledge().
import { Doc } from '../../gad/doc.mjs';
import { track, need } from '../../gad/track.mjs';
import { make_world } from '../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }
const NAMES = ['Milk', 'Oat milk', 'Soy milk'];

export default function demo(stage) {
  const tab_html = (name) => `
    <section class="tab" id="${name}"><h4>${name}</h4>
      <p class="value name"></p>
      <p class="muted">state: <output class="state"></output> · was: <output class="was"></output></p>
      <div class="row">
        <button class="rename">${name} renames it</button>
        <button class="ack">Acknowledge</button>
      </div>
    </section>`;
  stage.innerHTML = `<div class="tabs">${tab_html('ann')}${tab_html('bo')}</div>`;

  const world = make_world({ kinds: [Item], docs: [{ kind: 'item', key: 'i1', data: { name: 'Milk', done: false } }] });

  // One tab: its own store and link, connected as user:ann or user:bo.
  const show = (name) => {
    const tab = world.tab(name);
    const box = stage.querySelector(`#${name}`);
    const line = box.querySelector('.name');
    const item = () => tab.store.doc('item', 'i1');

    const view = track(line, () => {
      const doc = item();
      const [data] = need(doc.data);
      line.textContent = data.name;
      // A change by another actor: `acknowledged` is false and doc_old is what this tab last accepted.
      const surprise = !doc.acknowledged;
      line.dataset.state = surprise ? 'changed' : '';
      box.querySelector('.state').textContent = doc.shown_state;
      box.querySelector('.was').textContent = surprise ? doc.doc_old.name : '–';
      box.querySelector('.ack').disabled = !surprise;
    });

    // The built-in action `set` from step 6. The change carries this tab's actor.
    box.querySelector('.rename').onclick = () => {
      const next = NAMES[(NAMES.indexOf(item().data.name) + 1) % NAMES.length];
      item().action('set', { name: next }, { queue: true });   // queued: a second press waits for the first
    };
    // acknowledge() writes to the doc, so it is called from a handler, never from a draw.
    box.querySelector('.ack').onclick = () => item().acknowledge();
    return view;
  };
  const views = [show('ann'), show('bo')];

  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  // `rung` is the host's data-gad-state: `changed` sets none, so the draw shows the state itself.
  const see = (name) => ({ name: text(`#${name} .name`), state: text(`#${name} .state`), was: text(`#${name} .was`),
    ack_off: stage.querySelector(`#${name} .ack`).disabled,
    rung: stage.querySelector(`#${name} .name`).getAttribute('data-gad-state') ?? 'none' });
  const is = (name, want) => () => JSON.stringify(see(name)) === JSON.stringify(want);
  const none = { rung: 'none' };
  const plain = (name) => ({ name, state: 'normal', was: '–', ack_off: true, ...none });
  await until(() => is('ann', plain('Milk'))() && is('bo', plain('Milk'))(), 'both tabs showing Milk');

  click('bo renames it');
  await until(is('ann', { name: 'Oat milk', state: 'changed', was: 'Milk', ack_off: false, ...none }), 'ann surprised by the rename');
  const bo_after_own = await until(() => is('bo', plain('Oat milk'))() && see('bo'), 'bo normal after its own rename');

  click('bo renames it');   // a second change before ann has accepted the first
  const ann_twice = await until(() => is('ann', { name: 'Soy milk', state: 'changed', was: 'Milk', ack_off: false, ...none })() && see('ann'), 'was still Milk after two changes');

  const bo_twice = await until(() => is('bo', plain('Soy milk'))() && see('bo'), 'bo normal after its second rename');

  click('#ann .ack');
  const ann_acked = await until(() => is('ann', plain('Soy milk'))() && see('ann'), 'ann normal after Acknowledge');

  click('ann renames it');  // the other way round
  const bo_surprised = await until(() => is('bo', { name: 'Milk', state: 'changed', was: 'Soy milk', ack_off: false, ...none })() && see('bo'), 'bo surprised by ann');
  const ann_own = await until(() => is('ann', plain('Milk'))() && see('ann'), 'ann normal after its own rename');
  return { ok: true, bo_after_own, ann_twice, bo_twice, ann_acked, bo_surprised, ann_own };
}
