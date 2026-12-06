// Acknowledgement: a change made by someone else clears doc.acknowledged and leaves the version
// this tab last accepted in doc.doc_old, until the reader calls doc.acknowledge().
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }
const NAMES = ['Buy milk', 'Buy oat milk', 'Buy soy milk'];

export default function demo(stage) {
  const panel = (name) => `<section class="tab" id="${name}"><h4>${name}</h4>
    <p class="value name"></p>
    <p class="muted">acknowledged: <output class="acked"></output> · doc_old.name: <output class="was"></output></p>
    <div class="row"><button class="rename">${name} renames it</button><button class="ack">Acknowledge</button></div>
  </section>`;
  stage.innerHTML = `<div class="tabs">${panel('ann')}${panel('bo')}</div>`;
  const world = make_world({ kinds: [Todo], docs: [{ kind: 'todo', key: 't1', data: { name: NAMES[0] } }] });

  const views = ['ann', 'bo'].map((name) => {
    const { store } = world.tab(name);            // connected as user:ann or user:bo
    const box = stage.querySelector(`#${name}`);
    const todo = () => store.doc('todo', 't1');
    box.querySelector('.rename').onclick = () => {
      const next = NAMES[(NAMES.indexOf(todo().data.name) + 1) % NAMES.length];
      todo().action('set', { name: next }, { queue: true });
    };
    // acknowledge() writes to the doc, so a handler calls it, never a draw.
    box.querySelector('.ack').onclick = () => todo().acknowledge();
    return track(box.querySelector('.name'), (line) => {
      const doc = todo();
      const [data] = need(doc.data);
      line.textContent = data.name;                // the latest version, always
      line.dataset.state = doc.acknowledged ? '' : 'changed';
      box.querySelector('.acked').textContent = doc.acknowledged;
      // The accepted version stays where it was through any number of changes by others.
      box.querySelector('.was').textContent = doc.acknowledged ? '–' : doc.doc_old.name;
      box.querySelector('.ack').disabled = doc.acknowledged;
    });
  });
  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const see = (name) => ['.name', '.acked', '.was'].map((part) => text(`#${name} ${part}`)).join(' | ');
  const wait = (name, want) => until(() => see(name) === want, `${name}: ${want}`);
  await wait('ann', 'Buy milk | true | –');
  await wait('bo', 'Buy milk | true | –');
  click('bo renames it');
  await wait('ann', 'Buy oat milk | false | Buy milk');
  await wait('bo', 'Buy oat milk | true | –');           // his own change is no surprise to him
  click('bo renames it');
  await wait('ann', 'Buy soy milk | false | Buy milk');   // two changes, still the version she accepted
  await wait('bo', 'Buy soy milk | true | –');
  click('#ann .ack');
  await wait('ann', 'Buy soy milk | true | –');
  click('ann renames it');
  await wait('ann', 'Buy milk | true | –');               // her own change never raises it
  await wait('bo', 'Buy milk | false | Buy soy milk');
  return { ok: true, ann: see('ann'), bo: see('bo') };
}
