// Step 7: a refused action. The source decides who may act. A refusal comes back as a class
// and a reason, on the action's promise and on the doc, and changes nothing.
import { Doc, can_act } from '../../gad/doc.mjs';
import { need, track } from '../../gad/track.mjs';
import { make_world } from '../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }

export default function demo(stage, { log }) {
  const world = make_world({
    kinds: [Item],
    docs: [{ kind: 'item', key: 'i1', data: { name: 'Milk', done: false } }],
    // The handler of a kind is asked before every action on a doc of that kind. Only `true`
    // lets the action run; a string is the reason of the refusal.
    authorize: { item: ({ actor }) => actor === 'user:ann' || 'only ann may change the list' },
    // An action that breaks: whatever it throws reaches the tab as class `internal`.
    actions: { item: { broken() { throw new Error('the price service is down'); } } },
  });
  stage.innerHTML = '<div class="tabs"></div>';
  const views = ['ann', 'bo'].map((name) => {
    const tab = world.tab(name);                      // connects as actor user:ann or user:bo
    const box = stage.firstChild.appendChild(document.createElement('section'));
    box.className = 'tab';
    box.id = name;
    box.innerHTML = `<h4>${name}</h4>
      <p class="value"></p>
      <p class="error" aria-live="polite"></p>
      <p class="muted">jobs: <output>0</output></p>
      <div class="row">
        <button data-do="rename">Rename</button>
        <button data-do="archive">An action that does not exist</button>
        <button data-do="broken">An action that breaks</button>
      </div>`;
    const item = () => tab.store.doc('item', 'i1');

    // The refusal is a fact of the doc, so the draw shows it like any other state.
    const view = track(box, () => {
      const doc = item();
      const [data] = need(doc.data);
      box.querySelector('.value').textContent = data.name;
      box.querySelector('.error').textContent = doc.error ? `${doc.error.class}: ${doc.error.why}` : '';
      box.querySelector('output').textContent = Object.keys(doc.jobs).length;
      for (const button of box.querySelectorAll('button')) button.disabled = Boolean(can_act(doc));
    });

    // The same refusal rejects the action's promise: a plain object with class and why, not an Error.
    const act = (action, params) => item().action(action, params).then(
      () => log(`${tab.actor} ${action}: done`),
      (refusal) => log(`${tab.actor} ${action}: rejected, ${refusal.class}: ${refusal.why}`));
    const other = () => (item().data.name === 'Milk' ? 'Oat milk' : 'Milk');
    box.querySelector('[data-do=rename]').onclick = () => act('set', { name: other() });
    box.querySelector('[data-do=archive]').onclick = () => act('archive');
    box.querySelector('[data-do=broken]').onclick = () => act('broken');
    return view;
  });

  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, lines }) {
  const same = (name) => text('#ann .value') === name && text('#bo .value') === name;
  const settled = (error) => text('#ann output') === '0' && text('#bo output') === '0' && error;
  await until(() => same('Milk'), 'both tabs showing Milk');
  const saw = {};
  click('#bo [data-do=rename]');
  saw.denied = await until(() => settled(text('#bo .error')), "bo's refusal shown");
  saw.after_denied = [text('#ann .value'), text('#bo .value'), text('#ann .error')];
  saw.bo_enabled = [...stage.querySelectorAll('#bo button')].every((button) => !button.disabled);
  click('#ann [data-do=archive]');
  saw.not_found = await until(() => settled(text('#ann .error')), "ann's unknown action refused");
  click('#ann [data-do=broken]');
  saw.internal = await until(() => settled(text('#ann .error').startsWith('internal') && text('#ann .error')), 'the broken action refused');
  saw.unchanged = same('Milk');
  saw.enabled = [...stage.querySelectorAll('button')].every((button) => !button.disabled);
  click('#ann [data-do=rename]');
  await until(() => same('Oat milk') && text('#ann .error') === '' && text('#ann output') === '0', "ann's rename in both tabs, her error cleared");
  saw.bo_keeps = text('#bo .error');
  saw.lines = lines();
  const ok = saw.denied === 'denied: only ann may change the list'
    && saw.after_denied.join('|') === 'Milk|Milk|'
    && saw.not_found === 'not_found: no action item.archive'
    && saw.internal === 'internal: the price service is down'
    && saw.unchanged && saw.bo_enabled && saw.enabled && saw.bo_keeps === saw.denied
    && saw.lines.join('\n') === [
      'user:bo set: rejected, denied: only ann may change the list',
      'user:ann archive: rejected, not_found: no action item.archive',
      'user:ann broken: rejected, internal: the price service is down',
      'user:ann set: done'].join('\n');
  return { ok, ...saw };
}
