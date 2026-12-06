// Acknowledging another person's change. A doc keeps the version this reader accepted (doc_old)
// beside the latest from the source (doc_db). A change by another actor leaves the doc
// unacknowledged, with who made it, until the reader calls acknowledge().
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }
const NAMES = ['Milk', 'Oat milk', 'Soy milk'];

export default function demo(stage) {
  stage.innerHTML = `<div class="tabs">${['ann', 'bo'].map((name) => `
    <section class="tab ${name}"><h4>${name}</h4>
      <p class="value name"></p>
      <p class="muted">state: <output class="state"></output><br><output class="note"></output></p>
      <div class="row"><button class="rename">${name} renames it</button><button class="ack">Got it</button></div>
    </section>`).join('')}</div>`;
  const world = make_world({ kinds: [Item], docs: [{ kind: 'item', key: 'i1', data: { name: 'Milk' } }] });

  const views = ['ann', 'bo'].map((name) => {
    const { store, link } = world.tab(name);   // connected as user:ann and user:bo
    const box = stage.querySelector(`.${name}`);
    const item = () => store.doc('item', 'i1');
    box.querySelector('.rename').onclick = () => {
      const next = NAMES[(NAMES.indexOf(item().data.name) + 1) % NAMES.length];
      item().action('set', { name: next }, { queue: true });
    };
    box.querySelector('.ack').onclick = () => item().acknowledge();   // a write: from a handler, never a draw
    return track(box.querySelector('.name'), (host) => {
      const doc = item();
      const [data] = need(doc.data);
      const surprise = !doc.acknowledged;
      host.textContent = data.name;
      host.dataset.state = surprise ? 'changed' : '';
      box.querySelector('.state').textContent = doc.shown_state;
      // An action's change names its actor on the wire; the link keeps the last one of each doc.
      box.querySelector('.note').textContent = surprise ? `changed by ${link.model(doc).by}, was "${doc.doc_old.name}"` : 'nothing to accept';
      box.querySelector('.ack').disabled = !surprise;
    });
  });

  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const see = (name) => `${text(`.${name} .name`)} / ${text(`.${name} .state`)} / ${text(`.${name} .note`)}`;
  const shows = (name, want) => until(() => see(name) === want, `${name}: ${want}`);
  await shows('ann', 'Milk / normal / nothing to accept');
  await shows('bo', 'Milk / normal / nothing to accept');
  click('bo renames it');
  await shows('ann', 'Oat milk / changed / changed by user:bo, was "Milk"');
  await shows('bo', 'Oat milk / normal / nothing to accept');           // bo's own change is expected
  click('bo renames it');
  await shows('ann', 'Soy milk / changed / changed by user:bo, was "Milk"');   // still the version ann accepted
  click('.ann .ack');
  await shows('ann', 'Soy milk / normal / nothing to accept');
  click('ann renames it');
  await shows('bo', 'Milk / changed / changed by user:ann, was "Soy milk"');
  await shows('ann', 'Milk / normal / nothing to accept');
  return { ok: true, ann: see('ann'), bo: see('bo') };
}
