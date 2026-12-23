// Two people edit one todo. Each action carries the version of the doc it was decided against,
// and the source refuses one whose version is older than the doc's: `denied: stale version`.
// The refused save changes nothing and the draft stays staged, so the writer can look, accept the
// other's change and save again.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage) {
  const panel = (name) => `<section class="tab" id="${name}"><h4>${name}</h4>
    <p class="value name"></p>
    <p class="muted">version <output class="version"></output> · <span class="was"></span></p>
    <div class="row"><input aria-label="${name}'s name for the todo"><button class="save">Save</button><button class="accept">Accept</button></div>
    <p class="muted">staged: <output class="staged"></output></p>
    <p>save: <output class="result">–</output></p>
  </section>`;
  stage.innerHTML = `
    <p class="row"><label><input type="checkbox" id="slow"> Slow hub: 1.5 s each way</label></p>
    <div class="tabs">${panel('ann')}${panel('bo')}</div>`;
  const world = make_world({
    kinds: [Todo], docs: [{ kind: 'todo', key: 't1', data: { name: 'Buy milk' } }],
    link: { ack_min_ms: 5000 },   // a link takes a hub that acknowledges no action within a second for dead
  });
  // On a slow hub a change is under way for three seconds: time enough to save against the old version.
  const slow = stage.querySelector('#slow');
  slow.onchange = () => world.slow(slow.checked ? 1500 : 0);

  const views = ['ann', 'bo'].map((name) => {
    const { store } = world.tab(name);
    const $ = (selector) => stage.querySelector(`#${name} ${selector}`);
    const todo = () => store.doc('todo', 't1');
    $('input').oninput = () => todo().stage({ name: $('input').value });   // doc_new: this tab's draft
    const result = $('.result');
    $('.save').onclick = async () => {
      result.textContent = 'sent…';
      // save() sends what is staged with the version this tab has accepted. A refusal is a plain {class, why}.
      result.textContent = await todo().save().then(() => 'saved', (error) => `${error.class}: ${error.why ?? error.message}`);
    };
    $('.accept').onclick = () => todo().acknowledge();
    return track($('.name'), (line) => {
      const doc = todo();
      const [data] = need(doc.data);
      line.textContent = data.name;                                         // what the source has
      $('.version').textContent = doc.version.ver_g;
      $('.was').textContent = doc.acknowledged ? '' : `changed by someone else; was ${doc.doc_old.name}`;
      $('.staged').textContent = doc.doc_new?.name ?? '–';
      $('.save').disabled = !doc.doc_new;
      $('.accept').disabled = doc.acknowledged;
      if (doc.doc_new && $('input').value !== doc.doc_new.name) $('input').value = doc.doc_new.name;
    });
  });
  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, type, text, until }) {
  const see = (name) => ['.name', '.staged', '.result'].map((part) => text(`#${name} ${part}`)).join(' | ');
  const wait = (name, want) => until(() => see(name) === want, `${name}: ${want}`, 10000);
  await wait('ann', 'Buy milk | – | –');
  await wait('bo', 'Buy milk | – | –');
  type('#ann input', 'Buy oat milk');
  type('#bo input', 'Buy soy milk');
  await until(() => !stage.querySelector('#ann .save').disabled && !stage.querySelector('#bo .save').disabled, 'both drafts staged');
  click('#slow');
  click('#bo .save');     // bo first …
  click('#ann .save');    // … and ann before bo's change has reached her
  await wait('bo', 'Buy soy milk | – | saved');
  // Refused: bo's name is on her doc, her draft is still staged and still in her field.
  await wait('ann', 'Buy soy milk | Buy oat milk | denied: stale version');
  const refused = { was: text('#ann .was'), field: stage.querySelector('#ann input').value };
  click('#ann .accept');  // she has seen bo's name …
  click('#ann .save');    // … so the same draft goes against the version she accepted
  await wait('ann', 'Buy oat milk | – | saved');
  await wait('bo', 'Buy oat milk | – | saved');
  const ok = refused.was === 'changed by someone else; was Buy milk' && refused.field === 'Buy oat milk';
  return { ok, refused, ann: see('ann'), bo: see('bo') };
}
