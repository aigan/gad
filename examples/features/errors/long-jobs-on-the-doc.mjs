// A long job shows on its doc. The export is an action the source holds until a button ends
// it; meanwhile the doc carries a job. A failure stays as the doc's error until an action succeeds.
import { Doc } from '../../../gad/doc.mjs';
import { world as reactive } from '../../../gad/engine.mjs';
import { need, track } from '../../../gad/track.mjs';
import { Refusal } from '../../../gad/hub.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage) {
  stage.innerHTML = `
    <p class="value" id="todo"></p>
    <p class="muted">state: <output id="state"></output> · jobs: <output id="jobs"></output> · error: <output id="error"></output></p>
    <div class="row">
      <button id="start">Start the export</button>
      <button id="finish">The source finishes it</button>
      <button id="fail">The source fails it</button>
      <button id="rename">Rename</button>
    </div>`;
  // The export the source is working on: how the two source buttons end it. It is there only once
  // the call has reached the source, which is after the job is on the doc.
  const source = reactive.observable({ pending: null });
  const world = make_world({
    kinds: [Todo],
    docs: [{ kind: 'todo', key: 't1', data: { name: 'Milk' } }],
    actions: { todo: { export: () => new Promise((resolve, reject) => { source.pending = { resolve, reject }; })
      .finally(() => { source.pending = null; }) } },
  });
  const { store } = world.tab('ann');
  const todo = () => store.doc('todo', 't1');

  const host = stage.querySelector('#todo');
  const view = track(host, () => {
    const doc = todo();
    const [data] = need(doc.data);
    const jobs = Object.values(doc.jobs);
    host.textContent = data.name;
    stage.querySelector('#state').textContent = doc.shown_state;
    stage.querySelector('#jobs').textContent = jobs.map((job) => `${job.kind} "${job.label}"`).join(', ') || 'none';
    stage.querySelector('#error').textContent = doc.error ? `${doc.error.class}: ${doc.error.why} (from ${doc.error.from})` : 'none';
    // One action at a time on this doc, to keep the demo plain.
    stage.querySelector('#start').disabled = stage.querySelector('#rename').disabled = jobs.length > 0;
    stage.querySelector('#finish').disabled = stage.querySelector('#fail').disabled = !source.pending;
  });

  // The job is on the doc as soon as action() is called. The catch only keeps the console quiet:
  // the failure is already on the doc.
  stage.querySelector('#start').onclick = () => todo().action('export', {}, { label: 'exporting to PDF' }).catch(() => {});
  stage.querySelector('#finish').onclick = () => source.pending?.resolve('done');
  stage.querySelector('#fail').onclick = () => source.pending?.reject(new Refusal('transient', 'the printer is out of paper'));
  stage.querySelector('#rename').onclick = () => todo().action('set', { name: todo().data.name === 'Milk' ? 'Oat milk' : 'Milk' }).catch(() => {});

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const held = () => until(() => !stage.querySelector('#finish').disabled, 'the export at the source');
  const shown = () => `${text('#todo')} | ${text('#state')} | ${text('#jobs')} | ${text('#error')} | ${stage.querySelector('#todo').dataset.gadState ?? ''}`;
  await until(() => text('#todo') === 'Milk', 'the todo');
  click('#start');
  await until(() => text('#jobs') !== 'none', 'the job on the doc');
  const running = shown();
  await held();
  click('#fail');
  await until(() => text('#jobs') === 'none', 'the failed job gone');
  const failed = shown();
  click('#rename');
  await until(() => text('#todo') === 'Oat milk' && text('#jobs') === 'none', 'the rename');
  const renamed = shown();
  click('#start');
  await until(() => text('#jobs') !== 'none', 'the second export');
  await held();
  click('#finish');
  await until(() => text('#jobs') === 'none', 'the finished job gone');
  const finished = shown();
  const ok = running === 'Milk | updating | update "exporting to PDF" | none | updating'
    && failed === 'Milk | normal | none | transient: the printer is out of paper (from action) | '
    && renamed === 'Oat milk | normal | none | none | '
    && finished === 'Oat milk | normal | none | none | ';
  return { ok, running, failed, renamed, finished };
}
