// One handler per kind. The handler of `todo` lets anyone toggle and only ann archive; the
// handler of `budget` lets only bo act. The log shows what each handler was asked and answered.
import { Doc } from '../../../gad/doc.mjs';
import { need, track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }
class Budget extends Doc { static kind = 'budget'; }

export default function demo(stage, { log }) {
  // A handler gets {actor, kind, key, name, params, doc} and answers `true` or the reason.
  const rules = {
    todo: ({ actor, name }) => name !== 'archive' || actor === 'user:ann' || 'only ann may archive a todo',
    budget: ({ actor }) => actor === 'user:bo' || 'only bo keeps the budget',
  };
  // The same rules, with each question and its answer written to the log.
  const logged = (rule) => (ask) => {
    const answer = rule(ask);
    log(`${ask.kind} handler: ${ask.actor} asks ${ask.name} on ${ask.key} → ${JSON.stringify(answer)}`);
    return answer;
  };
  const world = make_world({
    kinds: [Todo, Budget],
    docs: [{ kind: 'todo', key: 't1', data: { name: 'Buy seeds', done: false, archived: false } },
      { kind: 'budget', key: 'b1', data: { sum: 100 } }],
    actions: {
      todo: { archive(params, tx) { tx.set(this, { archived: !this.data.archived }); } },
      budget: { raise(params, tx) { tx.set(this, { sum: this.data.sum + 10 }); } },
    },
    authorize: { todo: logged(rules.todo), budget: logged(rules.budget) },
  });
  stage.innerHTML = '<div class="tabs"></div>';

  const views = ['ann', 'bo'].map((name) => {
    const { store } = world.tab(name);                // connects as user:ann or user:bo
    const tab = Object.assign(document.createElement('section'), { className: 'tab', id: name });
    tab.innerHTML = `<h4>${name}</h4><p class="todo"></p><p class="budget"></p>
      <div class="row"><button data-do="toggle">Toggle done</button><button data-do="archive">Archive</button>
        <button data-do="raise">Raise budget</button></div>
      <p class="error" aria-live="polite"></p>`;
    stage.firstChild.append(tab);
    const todo = () => store.doc('todo', 't1');
    const budget = () => store.doc('budget', 'b1');
    const act = (doc, action, params) => doc.action(action, params, { queue: true }).then(
      () => { tab.querySelector('.error').textContent = ''; },
      (refusal) => { tab.querySelector('.error').textContent = `${refusal.class}: ${refusal.why}`; });
    tab.querySelector('[data-do=toggle]').onclick = () => act(todo(), 'set', { done: !todo().data.done });
    tab.querySelector('[data-do=archive]').onclick = () => act(todo(), 'archive');
    tab.querySelector('[data-do=raise]').onclick = () => act(budget(), 'raise');
    return track(tab, () => {
      const [t, b] = need(todo().data, budget().data);
      tab.querySelector('.todo').textContent = `${t.done ? '☑' : '☐'} ${t.name}${t.archived ? ' (archived)' : ''}`;
      tab.querySelector('.budget').textContent = `budget ${b.sum}`;
    });
  });
  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, lines }) {
  const both = (selector, value) => text(`#ann ${selector}`) === value && text(`#bo ${selector}`) === value;
  await until(() => both('.todo', '☐ Buy seeds') && both('.budget', 'budget 100'), 'both tabs drawn');
  const saw = {};
  click('#bo [data-do=toggle]');
  await until(() => both('.todo', '☑ Buy seeds'), "bo's toggle in both tabs");
  click('#bo [data-do=archive]');
  saw.bo = await until(() => text('#bo .error'), "bo's archive refused");
  click('#ann [data-do=raise]');
  saw.ann = await until(() => text('#ann .error'), "ann's raise refused");
  saw.unchanged = both('.todo', '☑ Buy seeds') && both('.budget', 'budget 100');
  click('#ann [data-do=archive]');
  await until(() => both('.todo', '☑ Buy seeds (archived)') && text('#ann .error') === '', "ann's archive in both tabs");
  click('#bo [data-do=raise]');
  await until(() => both('.budget', 'budget 110') && text('#bo .error') === '', "bo's raise in both tabs");
  saw.lines = lines();
  const ok = saw.bo === 'denied: only ann may archive a todo' && saw.ann === 'denied: only bo keeps the budget' && saw.unchanged
    && saw.lines.join('\n') === [
      'todo handler: user:bo asks set on t1 → true',
      'todo handler: user:bo asks archive on t1 → "only ann may archive a todo"',
      'budget handler: user:ann asks raise on b1 → "only bo keeps the budget"',
      'todo handler: user:ann asks archive on t1 → true',
      'budget handler: user:bo asks raise on b1 → true'].join('\n');
  return { ok, ...saw };
}
