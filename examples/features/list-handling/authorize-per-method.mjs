// Authorization is asked once per action on a doc. The list kind's handler lets ann change the
// list and nobody else; it is asked once for an action that adds three items, not three times.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { h } from '../../lib/h.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Collection { static kind = 'list'; }

export default function demo(stage) {
  const tab_html = (name) => `
    <section class="tab" id="${name}"><h4>${name}</h4><ul></ul>
      <div class="row"><button class="one">Add one</button><button class="three">Add three in one action</button></div>
      <p class="error"></p></section>`;
  stage.innerHTML = `<div class="tabs">${tab_html('ann')}${tab_html('bo')}</div>
    <p class="muted">the handler was asked <output id="asked">0</output> times</p>`;
  let asked = 0;
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk' } },
      { kind: 'list', key: 'main', data: {}, members: [{ kind: 'item', key: 'i1' }] },
    ],
    actions: { list: {
      add({ names }, tx) { tx.members(this, [...this.members, ...names.map((name) => tx.create('item', { name }))]); },
    } },
    // The handler of the list kind. It sees the actor, the action's name and its params, and it
    // answers for the action as a whole: `true` lets it run, a string is the reason it may not.
    authorize: { list({ actor, name }) {
      stage.querySelector('#asked').textContent = ++asked;
      return actor === 'user:ann' || `${actor} may not ${name} to this list`;
    } },
  });

  const show = (name) => {
    const tab = world.tab(name);
    const box = stage.querySelector(`#${name}`);
    const list = () => tab.store.doc('list', 'main');
    const add = (names) => () => list().action('add', { names }, { queue: true }).then(
      () => { box.querySelector('.error').textContent = ''; },
      (error) => { box.querySelector('.error').textContent = `${error.class}: ${error.why}`; }); // a refusal is {class, why}
    box.querySelector('.one').onclick = add(['Tea']);
    box.querySelector('.three').onclick = add(['Rice', 'Salt', 'Oil']);
    return track(box.querySelector('ul'), (host) => {
      host.replaceChildren(...(list().member_docs ?? []).map((doc) => h('li', {}, doc.data?.name ?? '…')));
    });
  };
  const views = [show('ann'), show('bo')];

  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  await until(() => texts('#ann li').length === 1 && texts('#bo li').length === 1, 'the seeded row in both tabs');
  click('#bo .one');
  await until(() => text('#bo .error') !== '', 'bo refused');
  const refused = { error: text('#bo .error'), rows: texts('#ann li').length, asked: text('#asked') };
  click('#ann .three');
  await until(() => texts('#bo li').length === 4, 'ann\'s three items in bo\'s tab');
  const allowed = { rows: texts('#ann li').join(), asked: text('#asked'), error: text('#ann .error') };
  const ok = refused.error === 'denied: user:bo may not add to this list' && refused.rows === 1 && refused.asked === '1'
    && allowed.rows === 'Milk,Rice,Salt,Oil' && allowed.asked === '2' && allowed.error === '';
  return { ok, refused, allowed };
}
