// Step 14: losing the connection. Ann's link is told to wait for wake() before it reconnects,
// so the time away lasts until a button ends it. Meanwhile ann's store keeps its docs, marked
// as not live, and bo goes on changing the list.
import { Doc, can_act } from '../../gad/doc.mjs';
import { Collection } from '../../gad/collection.mjs';
import { on_wake } from '../../gad/link.mjs';
import { track } from '../../gad/track.mjs';
import { make_world } from '../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }
class ShoppingList extends Collection { static kind = 'list'; }

export default function demo(stage) {
  const tab_html = (name) => `
    <section class="tab" id="${name}"><h4>${name}</h4>
      <p class="muted">link: <output class="link"></output></p>
      <ul></ul>
    </section>`;
  stage.innerHTML = `
    <div class="row">
      <button id="drop">ann loses the connection</button>
      <button id="rename">bo renames Milk</button>
      <button id="tick">bo ticks Bread</button>
      <button id="wake">ann reconnects</button>
    </div>
    <div class="tabs">${tab_html('ann')}${tab_html('bo')}</div>`;
  const world = make_world({ kinds: [Item, ShoppingList], docs: [
    { kind: 'item', key: 'i1', data: { name: 'Milk', done: false } },
    { kind: 'item', key: 'i2', data: { name: 'Bread', done: false } },
    { kind: 'list', key: 'main', data: {}, members: [{ kind: 'item', key: 'i1' }, { kind: 'item', key: 'i2' }] },
  ] });

  // `wait` is the link's retry policy: the link asks it when to try again. on_wake answers
  // "when the page calls wake()". Bo's link keeps the default, which reconnects by itself.
  const ann = world.tab('ann', { wait: on_wake });
  const bo = world.tab('bo');

  // The same draws as before. Two things are new: store.net.link is the link's state, and
  // doc.stale says that the data a doc holds is not live. can_act gives the reason it refuses actions.
  const show = (tab) => {
    const box = stage.querySelector(`#${tab.name}`);
    const state = box.querySelector('.link');
    const list = box.querySelector('ul');
    return [
      track(state, () => { state.textContent = tab.store.net.link; }),
      track(list, () => {
        const shown = tab.store.doc('list', 'main').combined();
        if (!shown) return;
        list.replaceChildren(...shown.rows.map((row) => {
          const li = document.createElement('li');
          li.dataset.tag = row.tag;
          li.textContent = `${row.doc.data.done ? '☑' : '☐'} ${row.doc.data.name} · ${row.tag}`;
          if (row.doc.stale) li.append(Object.assign(document.createElement('small'), { textContent: ` not live: ${can_act(row.doc)}` }));
          return li;
        }));
      }),
    ];
  };
  const views = [...show(ann), ...show(bo)];

  // drop() closes ann's connection the way a lost socket does. wake() lets the link try now.
  stage.querySelector('#drop').onclick = () => ann.drop();
  stage.querySelector('#wake').onclick = () => ann.link.wake();
  const set = (key, patch) => bo.store.doc('item', key).action('set', patch(bo.store.doc('item', key).data), { queue: true });
  stage.querySelector('#rename').onclick = () => set('i1', (data) => ({ name: data.name === 'Milk' ? 'Oat milk' : 'Milk' }));
  stage.querySelector('#tick').onclick = () => set('i2', (data) => ({ done: !data.done }));

  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until, sleep }) {
  const see = (name) => `${text(`#${name} .link`)}: ${texts(`#${name} li`).join(', ')}`;
  const steps = [];
  const step = async (label, want) => {
    const is = () => Object.entries(want).every(([name, line]) => see(name) === line);
    await until(is, label).catch(() => {});
    steps.push({ label, ok: is(), ann: see('ann'), bo: see('bo'), rung: stage.querySelector('#ann ul').dataset.gadState ?? '' });
  };
  const fresh = 'up: ☐ Milk · current, ☐ Bread · current';
  const why = 'not live: it is drawn from memory and not yet confirmed';
  const away = `down: ☐ Milk · current ${why}, ☐ Bread · current ${why}`;
  await step('both tabs draw the list', { ann: fresh, bo: fresh });
  click('ann loses the connection');
  await step('ann keeps its docs, not live', { ann: away, bo: fresh });
  const away_rung = steps.at(-1).rung;
  click('bo renames Milk');
  click('bo ticks Bread');
  await step('bo sees its changes', { bo: 'up: ☐ Oat milk · current, ☑ Bread · current' });
  await sleep(150);   // long enough for a change to have reached ann, had anything carried it
  await step('ann saw none of them', { ann: away });
  click('ann reconnects');
  await step('ann holds the docs as they are now, none tagged changed', { ann: 'up: ☐ Oat milk · current, ☑ Bread · current' });
  await sleep(150);   // and no tag arrives late
  await step('still current', { ann: 'up: ☐ Oat milk · current, ☑ Bread · current' });
  const back_rung = steps.at(-1).rung;
  click('bo renames Milk');
  await step('a change ann is connected for is tagged', { ann: 'up: ☐ Milk · changed, ☑ Bread · current' });
  return { ok: steps.every((s) => s.ok) && away_rung === 'updating' && back_rung === '', away_rung, back_rung, steps };
}
