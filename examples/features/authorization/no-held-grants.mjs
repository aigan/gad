// No grant is kept. The handler reads a switch on the page each time it is asked, and it is
// asked for every action, so a rule that changes holds from the next action on.
import { Doc } from '../../../gad/doc.mjs';
import { need, track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage) {
  stage.innerHTML = `
    <p><label><input type="checkbox" id="may" checked> The rule at the source: bo may edit</label></p>
    <p class="muted">the handler was asked <output id="asked">0</output> times</p>
    <section class="tab"><h4>bo</h4>
      <p class="value" id="todo"></p>
      <p><button id="toggle">Toggle done</button></p>
      <p class="error" id="error" aria-live="polite"></p>
    </section>`;
  let asked = 0;
  const world = make_world({
    kinds: [Todo],
    docs: [{ kind: 'todo', key: 't1', data: { name: 'Water the plants', done: false } }],
    authorize: {
      todo: () => {
        stage.querySelector('#asked').textContent = ++asked;
        return stage.querySelector('#may').checked || 'bo may not edit now';   // the rule as it is at this moment
      },
    },
  });
  const { store } = world.tab('bo');                  // one tab, connected once, never reconnected
  const todo = () => store.doc('todo', 't1');

  stage.querySelector('#toggle').onclick = () => todo().action('set', { done: !todo().data.done }).then(
    () => { stage.querySelector('#error').textContent = ''; },
    (refusal) => { stage.querySelector('#error').textContent = `${refusal.class}: ${refusal.why}`; });

  const view = track(stage.querySelector('#todo'), () => {
    const [data] = need(todo().data);
    stage.querySelector('#todo').textContent = `${data.done ? '☑' : '☐'} ${data.name}`;
  });
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  await until(() => text('#todo') === '☐ Water the plants', 'the todo drawn');
  const saw = { before: text('#asked') };
  click('#toggle');
  await until(() => text('#todo') === '☑ Water the plants', 'the first toggle done');
  click('#may');                                      // the rule changes; the tab is told nothing
  click('#toggle');
  saw.refused = await until(() => text('#error'), 'the refusal');
  saw.after_refusal = [text('#todo'), text('#asked')];
  click('#may');
  click('#toggle');
  await until(() => text('#todo') === '☐ Water the plants' && text('#error') === '', 'the third toggle done');
  saw.asked = text('#asked');
  const ok = saw.before === '0' && saw.refused === 'denied: bo may not edit now'
    && saw.after_refusal.join() === '☑ Water the plants,2' && saw.asked === '3';
  return { ok, ...saw };
}
