// An action that no source has still gets an answer. The source refuses a name it does not
// know as `not_found`, at once, so the promise rejects and the job leaves the doc. Nothing is
// left waiting for a handler that does not exist.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage) {
  stage.innerHTML = `
    <p class="value" id="line"></p>
    <div class="row"><label>Action <input id="name" value="frobnicate" size="12"></label><button id="run">Run it on the todo</button></div>
    <p>answer: <output id="answer">none yet</output></p>
    <p class="muted">jobs on the doc: <output id="jobs"></output> · answered after <output id="ms">–</output> ms</p>`;
  const world = make_world({ kinds: [Todo], docs: [{ kind: 'todo', key: 't1', data: { name: 'Sow carrots', done: false } }] });
  const { store } = world.tab('ann');

  const line = stage.querySelector('#line');
  const view = track(line, () => {
    const todo = store.doc('todo', 't1');
    stage.querySelector('#jobs').textContent = Object.keys(todo.jobs).length;
    const [data] = need(todo.data);
    line.textContent = `${data.done ? '☑' : '☐'} ${data.name}`;
  });

  stage.querySelector('#run').onclick = async () => {
    const t0 = performance.now();
    // `set` is the one action every kind has; any other name must be declared by the source.
    const answer = await store.doc('todo', 't1').action(stage.querySelector('#name').value, { done: true })
      .then(() => 'done', (refusal) => `${refusal.class}: ${refusal.why}`);
    stage.querySelector('#answer').textContent = answer;
    stage.querySelector('#ms').textContent = Math.round(performance.now() - t0);
  };
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, type, text, until }) {
  await until(() => text('#line') === '☐ Sow carrots', 'the todo drawn');
  click('#run');
  await until(() => text('#answer') !== 'none yet' && text('#jobs') === '0', 'the refusal');
  const saw = { unknown: `${text('#answer')} | ${text('#line')} | jobs ${text('#jobs')}`, ms: Number(text('#ms')) };
  type('#name', 'set');
  click('#run');
  await until(() => text('#answer') === 'done' && text('#jobs') === '0', 'the set');
  saw.set = `${text('#answer')} | ${text('#line')} | jobs ${text('#jobs')}`;
  const ok = saw.unknown === 'not_found: no action todo.frobnicate | ☐ Sow carrots | jobs 0' && saw.ms < 1000 && saw.set === 'done | ☑ Sow carrots | jobs 0';
  return { ok, ...saw };
}
