// Two people edit one name. The first save wins; the second was sent against the version before
// it and is refused as stale. The loser keeps the staged text, sees what changed, and may retry.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }

// One tab: the name as the source has it, the version this tab last accepted, and an edit field.
function editor(tab, panel) {
  const $ = (selector) => panel.querySelector(selector);
  const todo = () => tab.store.doc('todo', 't1');
  const view = track($('.view'), () => {
    const [data] = need(todo().data);
    $('.name').textContent = data.name;
    // After another actor's change, doc_old is still the version this tab accepted.
    $('.was').textContent = todo().acknowledged ? '' : `was ${todo().doc_old.name}`;
    $('.ack').hidden = todo().acknowledged;
    $('.staged').textContent = todo().doc_new ? `staged here: ${todo().doc_new.name}` : '';
  });
  $('input').oninput = () => todo().stage({ name: $('input').value });
  $('.save').onclick = () => todo().save().then(
    () => { $('.result').textContent = 'saved'; },
    (error) => { $('.result').textContent = `refused: ${error.why ?? error.message}`; },
  );
  $('.ack').onclick = () => todo().acknowledge();
  return view;
}

export default function demo(stage) {
  const world = make_world({ kinds: [Todo], docs: [{ kind: 'todo', key: 't1', data: { name: 'Milk' } }] });
  const panel = (name) => `<section class="tab" id="${name}"><h4>${name}</h4>
    <div class="view">
      <p class="value name"></p>
      <p class="row"><span class="was"></span> <button class="ack">Acknowledge</button></p>
      <p class="muted staged"></p>
    </div>
    <p class="row"><input aria-label="New name, in tab ${name}" placeholder="New name"> <button class="save">Save</button></p>
    <p class="muted">last save: <output class="result">none</output></p>
  </section>`;
  stage.innerHTML = `<div class="tabs">${panel('ann')}${panel('bo')}</div>
    <p class="row"><button id="both">Ann and Bo press Save at the same moment</button></p>`;
  const views = ['ann', 'bo'].map((name) => editor(world.tab(name), stage.querySelector(`#${name}`)));
  // Both actions leave with the version each tab has now; ann's reaches the source first.
  stage.querySelector('#both').onclick = () => { for (const name of ['ann', 'bo']) stage.querySelector(`#${name} .save`).click(); };
  return () => { views.forEach((view) => view.disconnect()); world.stop(); };
}

export async function check(stage, { click, type, text, until }) {
  const see = (tab) => ({ name: text(`#${tab} .name`), was: text(`#${tab} .was`), staged: text(`#${tab} .staged`), result: text(`#${tab} .result`), field: stage.querySelector(`#${tab} input`).value });
  await until(() => text('#ann .name') === 'Milk' && text('#bo .name') === 'Milk', 'both tabs drawn');
  type('#ann input', 'Oat milk');
  type('#bo input', 'Soy milk');
  click('#both');
  await until(() => text('#ann .result') === 'saved' && text('#bo .result').startsWith('refused') && text('#bo .name') === 'Oat milk', 'one saved, one refused');
  const collided = { ann: see('ann'), bo: see('bo') };
  click('#bo .ack');
  await until(() => text('#bo .was') === '', 'bo acknowledged');
  const acknowledged = see('bo');
  click('#bo .save');                                    // the retry goes out with the current version
  await until(() => text('#bo .result') === 'saved' && text('#ann .name') === 'Soy milk', "bo's retry in both tabs");
  const retried = { ann: see('ann'), bo: see('bo') };
  const ok = collided.ann.name === 'Oat milk' && collided.ann.was === '' && collided.ann.staged === ''
    && collided.bo.result === 'refused: stale version' && collided.bo.was === 'was Milk'
    && collided.bo.staged === 'staged here: Soy milk' && collided.bo.field === 'Soy milk'
    && acknowledged.staged === 'staged here: Soy milk'
    && retried.bo.name === 'Soy milk' && retried.bo.staged === '' && retried.ann.was === 'was Oat milk';
  return { ok, collided, acknowledged, retried };
}
