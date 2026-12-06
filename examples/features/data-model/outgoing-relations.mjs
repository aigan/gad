// What a relation read returns. `owner` is to one doc, `watchers` to many. The draw writes down
// each value it got for `owner`, so the line shows undefined (not known yet), a doc, and null
// (the field holds no key) in the order they came.
import { Doc } from '../../../gad/doc.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Person extends Doc { static kind = 'person'; }
class Card extends Doc {
  static kind = 'card';
  static relations = { owner: { kind: 'person' }, watchers: { kind: 'person', many: true } };
}
const show = (value) => (value instanceof Doc ? value.id : String(value));

export default function demo(stage) {
  stage.innerHTML = `
    <p>card.owner was read as: <output id="owner"></output></p>
    <p>card.watchers is now: <output id="watchers"></output></p>
    <p class="row">
      <button id="bo">Give the card to bo</button>
      <button id="none">Clear the owner</button>
      <button id="watch">Bo watches it too</button>
    </p>`;
  const world = make_world({
    kinds: [Person, Card],
    docs: [
      { kind: 'card', key: 'c1', data: { title: 'Sow beans', owner: 'ann', watchers: ['ann'] } },
      { kind: 'person', key: 'ann', data: { name: 'Ann' } },
      { kind: 'person', key: 'bo', data: { name: 'Bo' } },
    ],
  });
  const { store } = world.tab('ann');
  const card = () => store.doc('card', 'c1');

  const seen = [];
  const view = track(stage, () => {
    const owner = show(card().owner);
    if (seen.at(-1) !== owner) seen.push(owner);
    stage.querySelector('#owner').textContent = seen.join(' → ');
    const watchers = card().watchers;
    stage.querySelector('#watchers').textContent = Array.isArray(watchers)
      ? `${Object.isFrozen(watchers) ? 'a frozen' : 'an'} array of ${watchers.length}: ${watchers.map(show).join(', ')}`
      : show(watchers);
    for (const button of stage.querySelectorAll('button')) button.disabled = card().data === undefined;
  });

  // Each button changes keys in the card's data. In a merge patch, null removes the field.
  stage.querySelector('#bo').onclick = () => card().action('set', { owner: 'bo' }, { queue: true });
  stage.querySelector('#none').onclick = () => card().action('set', { owner: null }, { queue: true });
  stage.querySelector('#watch').onclick = () => card().action('set', { watchers: ['ann', 'bo'] }, { queue: true });
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const first = text('#owner');
  await until(() => text('#owner') === 'undefined → person#ann', 'the owner read');
  const watchers = text('#watchers');
  click('#bo');
  await until(() => text('#owner').endsWith('person#bo'), 'the new owner');
  click('#none');
  await until(() => text('#owner').endsWith('null'), 'no owner');
  click('#watch');
  await until(() => text('#watchers') === 'a frozen array of 2: person#ann, person#bo', 'two watchers');
  const owner = text('#owner');
  const ok = first === 'undefined' && watchers === 'a frozen array of 1: person#ann'
    && owner === 'undefined → person#ann → person#bo → null';
  return { ok, first, watchers, owner };
}
