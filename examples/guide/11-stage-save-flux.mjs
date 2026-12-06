// Step 11: editing. Typing stages the edit in the typing tab only and tells the other tab who is
// typing. Save sends what is staged; Cancel drops it.
import { Doc } from '../../gad/doc.mjs';
import { track, need } from '../../gad/track.mjs';
import { make_world } from '../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }

// One tab: the item's row, and a name field with Save and Cancel.
function editor(tab, panel) {
  const $ = (selector) => panel.querySelector(selector);
  const item = () => tab.store.doc('item', 'i1');

  const view = track($('.view'), () => {
    const [data] = need(item().data);
    const staged = item().doc_new;         // this tab's edit, not sent yet; undefined when none
    const typing = item().flux.name;       // {by, value} while someone edits the name
    $('.name').textContent = data.name;    // data is what the source has: staging never changes it
    $('.staged').textContent = staged ? `staged here: ${staged.name}` : '';
    $('.typing').textContent = typing && typing.by !== tab.actor ? `being edited by ${typing.by}: ${typing.value}` : '';
    $('.was').textContent = item().acknowledged ? '' : `was ${item().doc_old.name}`;
    $('.ack').hidden = item().acknowledged;
    $('.save').disabled = $('.cancel').disabled = !staged;
    // The field shows the staged name while there is one, and the doc's name otherwise.
    const shown = (staged ?? data).name;
    if ($('input').value !== shown) $('input').value = shown;
  });

  // Each keystroke: keep the edit in doc_new, and tell the doc's other readers about it.
  let told;                                // the answer to the last flux
  $('input').oninput = () => {
    item().stage({ name: $('input').value });
    told = tab.link.flux(item(), 'name', $('input').value);
  };
  // Save sends doc_new as the action `set`. Setting a typing mark and taking one back each give
  // the doc a new version, and the source refuses an action sent with an older version as stale.
  // So Save waits for the last flux's answer, and takes the mark back after the action's answer.
  $('.save').onclick = async () => { await told; await item().save(); tab.link.unflux(item(), 'name'); };
  $('.cancel').onclick = () => { tab.link.unflux(item(), 'name'); item().unstage(); };
  $('.ack').onclick = () => item().acknowledge();
  return view;
}

export default function demo(stage) {
  const world = make_world({ kinds: [Item], docs: [{ kind: 'item', key: 'i1', data: { name: 'Milk', done: false } }] });
  const panel = (name) => `<section class="tab" id="${name}"><h4>${name}</h4>
    <div class="view">
      <p class="value name"></p>
      <p class="muted staged"></p>
      <p class="flux typing"></p>
      <p class="row"><span class="was"></span> <button class="ack">Acknowledge</button></p>
    </div>
    <div class="row"><input aria-label="Name of the item, in tab ${name}">
      <button class="save">Save</button> <button class="cancel">Cancel</button></div>
  </section>`;
  stage.innerHTML = `<div class="tabs">${panel('ann')}${panel('bo')}</div>`;
  const views = ['ann', 'bo'].map((name) => editor(world.tab(name), stage.querySelector(`#${name}`)));
  return () => { views.forEach((view) => view.disconnect()); world.stop(); };
}

export async function check(stage, { click, type, text, until }) {
  const field = (tab) => stage.querySelector(`#${tab} input`).value;
  const state = (tab) => stage.querySelector(`#${tab} .view`).dataset.gadState ?? '';
  await until(() => text('#ann .name') === 'Milk' && text('#bo .name') === 'Milk', 'both tabs drawn');

  type('#bo input', 'Oat milk');
  await until(() => text('#ann .typing') === 'being edited by user:bo: Oat milk', "bo's typing shown to ann");
  const typing = { bo_name: text('#bo .name'), bo_staged: text('#bo .staged'), bo_typing: text('#bo .typing'),
    ann_name: text('#ann .name'), ann_staged: text('#ann .staged'), ann_was: text('#ann .was'), ann_field: field('ann'),
    ann_state: state('ann'), bo_state: state('bo') };

  click('#bo .save');
  await until(() => text('#ann .name') === 'Oat milk' && state('ann') === '' && state('bo') === '', 'the save in both tabs');
  const saved = { bo_name: text('#bo .name'), bo_staged: text('#bo .staged'), bo_was: text('#bo .was'),
    ann_typing: text('#ann .typing'), ann_was: text('#ann .was'), ann_field: field('ann') };
  click('#ann .ack');
  await until(() => text('#ann .was') === '', 'ann acknowledged');

  type('#bo input', 'Soy milk');
  await until(() => text('#ann .typing') === 'being edited by user:bo: Soy milk', "bo's second edit shown to ann");
  click('#bo .cancel');
  await until(() => state('ann') === '' && state('bo') === '', 'the typing mark gone');
  const cancelled = { bo_name: text('#bo .name'), bo_staged: text('#bo .staged'), bo_field: field('bo'),
    ann_name: text('#ann .name'), ann_typing: text('#ann .typing'), ann_was: text('#ann .was'), save_off: stage.querySelector('#bo .save').disabled };

  // Save before the keystroke's flux is answered: it must still be accepted. The draw that enables
  // Save runs in a microtask; the flux and its answer each take a task.
  type('#bo input', 'Rice milk');
  await Promise.resolve();
  const unanswered = state('bo') === '' && !stage.querySelector('#bo .save').disabled;
  click('#bo .save');
  await until(() => text('#ann .name') === 'Rice milk' && state('ann') === '' && state('bo') === '', 'a save straight after a keystroke');
  const fast = { unanswered, bo_name: text('#bo .name'), bo_staged: text('#bo .staged'), ann_typing: text('#ann .typing') };

  const ok = typing.bo_name === 'Milk' && typing.bo_staged === 'staged here: Oat milk' && typing.bo_typing === ''
    && typing.ann_name === 'Milk' && typing.ann_staged === '' && typing.ann_was === '' && typing.ann_field === 'Milk'
    && typing.ann_state === 'flux' && typing.bo_state === 'flux'
    && saved.bo_name === 'Oat milk' && saved.bo_staged === '' && saved.bo_was === '' && saved.ann_typing === ''
    && saved.ann_was === 'was Milk' && saved.ann_field === 'Oat milk'
    && cancelled.bo_name === 'Oat milk' && cancelled.bo_staged === '' && cancelled.bo_field === 'Oat milk'
    && cancelled.ann_name === 'Oat milk' && cancelled.ann_typing === '' && cancelled.ann_was === '' && cancelled.save_off === true
    && fast.unanswered && fast.bo_name === 'Rice milk' && fast.bo_staged === '' && fast.ann_typing === '';
  return { ok, typing, saved, cancelled, fast };
}
