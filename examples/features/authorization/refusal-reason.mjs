// A refusal carries its reason. The handler of `todo` refuses with the sentence in the field,
// and the tab gets it twice: on the action's promise and as the doc's error. The source's
// `load` refuses bo's read of `salary`: that doc has no data, and its lock_reason is the reason.
import { Doc, can_act } from '../../../gad/doc.mjs';
import { Refusal } from '../../../gad/hub.mjs';
import { need, track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }
class Salary extends Doc { static kind = 'salary'; }

export default function demo(stage) {
  stage.innerHTML = `
    <p><label>The handler's reason <input id="reason" size="30" value="the list is closed on Sundays"></label></p>
    <p><span class="value" id="todo"></span> <button id="toggle">Toggle done</button></p>
    <p class="muted">the promise rejected with <output id="promise">nothing yet</output></p>
    <p class="muted">doc.error is <output id="error"></output></p>
    <p id="salary" class="muted">salary s1: state <output id="state"></output>, error <output id="read"></output>,
      lock_reason "<output id="lock"></output>", can_act "<output id="gate"></output>"</p>`;
  const world = make_world({
    kinds: [Todo, Salary],
    docs: [{ kind: 'todo', key: 't1', data: { name: 'Pay the rent', done: false } },
      { kind: 'salary', key: 's1', data: { sum: 4200 } }],
    // A string from the handler is the refusal's `why`; its class is `denied`.
    authorize: { todo: () => stage.querySelector('#reason').value },
    // A read is refused by rejecting the load with a Refusal, which names the class itself.
    source: { load: async ({ kind }) => { if (kind === 'salary') throw new Refusal('denied', 'salaries are for the board'); } },
  });
  const { store } = world.tab('bo');
  const todo = () => store.doc('todo', 't1');
  const show = (error) => (error ? `${error.class}: ${error.why}` : 'null');

  stage.querySelector('#toggle').onclick = () => todo().action('set', { done: !todo().data.done })
    .catch((refusal) => { stage.querySelector('#promise').textContent = show(refusal); });

  const views = [
    track(stage.querySelector('#todo'), () => {
      stage.querySelector('#error').textContent = show(todo().error);
      const [data] = need(todo().data);
      stage.querySelector('#todo').textContent = `${data.done ? '☑' : '☐'} ${data.name}`;
    }),
    // No need() here: a doc whose read was refused has no data, and the draw shows why.
    track(stage.querySelector('#salary'), () => {
      const salary = store.doc('salary', 's1');
      stage.querySelector('#state').textContent = salary.state;
      stage.querySelector('#read').textContent = show(salary.error);
      stage.querySelector('#lock').textContent = salary.lock_reason;
      stage.querySelector('#gate').textContent = can_act(salary);
    }),
  ];
  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, type, text, until }) {
  await until(() => text('#todo') === '☐ Pay the rent' && text('#read') !== 'null', 'the todo drawn and the salary refused');
  const saw = { salary: [text('#state'), text('#read'), text('#lock'), text('#gate')] };
  click('#toggle');
  await until(() => text('#error') !== 'null' && text('#promise') !== 'nothing yet', 'the first refusal');
  saw.first = [text('#promise'), text('#error')];
  type('#reason', 'ask Ann first');
  click('#toggle');
  await until(() => text('#error') === 'denied: ask Ann first' && text('#promise') === text('#error'), 'the second refusal');
  saw.second = [text('#promise'), text('#todo')];
  const ok = saw.first.join('|') === 'denied: the list is closed on Sundays|denied: the list is closed on Sundays'
    && saw.second.join('|') === 'denied: ask Ann first|☐ Pay the rent'
    && saw.salary.join('|') === 'unavailable|denied: salaries are for the board|salaries are for the board|it is not read yet';
  return { ok, ...saw };
}
