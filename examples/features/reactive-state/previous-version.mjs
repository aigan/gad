// The previous version. When someone else changes a doc, it keeps the version this reader last
// accepted in doc_old until the reader acknowledges the change. Two tabs, two users.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage) {
  const tab = (name) => `<section class="tab" id="${name}"><h4>${name}</h4>
    <p><strong class="name"></strong> <span class="was muted"></span></p>
    <div class="row"><button class="rename">${name} renames it</button><button class="ack">Acknowledge</button></div></section>`;
  stage.innerHTML = `<div class="tabs">${tab('ann')}${tab('bo')}</div>`;
  const world = make_world({ kinds: [Todo], docs: [{ kind: 'todo', key: 't1', data: { name: 'Buy milk' } }] });

  let renames = 0;
  const views = ['ann', 'bo'].map((name) => {
    const { store } = world.tab(name);   // its own store, link and actor: user:ann, user:bo
    const at = (selector) => stage.querySelector(`#${name} ${selector}`);
    const todo = () => store.doc('todo', 't1');
    at('.rename').onclick = () => todo().action('set', { name: `Buy milk (${name}, ${++renames})` }, { queue: true });
    at('.ack').onclick = () => todo().acknowledge();
    return track(at('.name'), () => {
      const [data] = need(todo().data);
      at('.name').textContent = data.name;
      // doc_old is the version this reader last accepted; it differs from data while state is changed.
      const changed = todo().state === 'changed';
      at('.was').textContent = changed ? `was "${todo().doc_old.name}"` : '';
      at('.ack').disabled = !changed;
    });
  });

  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const see = (name) => `${text(`#${name} .name`)} ${text(`#${name} .was`)}`.trim();
  const both = (ann, bo, what) => until(() => see('ann') === ann && see('bo') === bo, `${what} (ann: ${see('ann')}; bo: ${see('bo')})`);
  await both('Buy milk', 'Buy milk', 'the todo in both tabs');
  click('#bo .rename');
  await both('Buy milk (bo, 1) was "Buy milk"', 'Buy milk (bo, 1)', 'the first rename');
  click('#bo .rename');
  // A second change before ann acknowledged: doc_old still is what she last accepted.
  await both('Buy milk (bo, 2) was "Buy milk"', 'Buy milk (bo, 2)', 'the second rename');
  click('#ann .ack');
  await both('Buy milk (bo, 2)', 'Buy milk (bo, 2)', 'the acknowledgement');
  click('#ann .rename');
  await both('Buy milk (ann, 3)', 'Buy milk (ann, 3) was "Buy milk (bo, 2)"', "ann's own rename");
  return { ok: true, ann: see('ann'), bo: see('bo') };
}
