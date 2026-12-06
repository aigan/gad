// A developer view, made from three questions Gad answers: doc.explain(name) for one computed
// value, store.stats() for what the store holds, and a track handle's draws and reasons.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Task extends Doc { static kind = 'ui-task'; }
class Plan extends Doc {
  static kind = 'ui-plan';
  static relations = { tasks: { kind: 'ui-task', many: true } };
  static computed = { percent_done() {
    const tasks = this.tasks;
    return tasks && Math.round(100 * tasks.filter((task) => task.data.done).length / tasks.length);
  } };
}

export default function demo(stage) {
  stage.innerHTML = `
    <p class="value" id="percent"></p>
    <div class="row"><button id="tick">Tick Sow beans</button><button id="refresh">Refresh the developer view</button></div>
    <pre id="dev"></pre>`;
  const world = make_world({ kinds: [Task, Plan], docs: [
    { kind: 'ui-plan', key: 'main', data: { tasks: ['t1', 't2'] } },
    { kind: 'ui-task', key: 't1', data: { name: 'Sow beans', done: false } },
    { kind: 'ui-task', key: 't2', data: { name: 'Mend the fence', done: true } },
  ] });
  const { store } = world.tab('ann');
  const plan = () => store.doc('ui-plan', 'main');

  const view = track(stage.querySelector('#percent'), (host) => {
    const [percent] = need(plan().percent_done);
    host.textContent = `${percent}% done`;
  });

  // Nothing here is kept up to date: each is asked when the button is pressed.
  stage.querySelector('#refresh').onclick = () => {
    const stats = store.stats();
    stage.querySelector('#dev').textContent = JSON.stringify({
      explain: plan().explain('percent_done'),      // the value, and each stored field it read
      draws: view.draws,                            // how often the host was drawn
      reasons: view.reasons,                        // why, newest last
      stats: { docs: stats.docs, observed: stats.observed, kinds: stats.kinds, hits: stats.hits, computed: stats.computed },
    }, null, 1);
  };
  stage.querySelector('#tick').onclick = () => {
    const task = store.doc('ui-task', 't1');
    task.action('set', { done: !task.data.done }, { queue: true });
  };
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const dev = () => { click('#refresh'); return JSON.parse(text('#dev')); };
  await until(() => text('#percent') === '50% done', 'the first draw');
  const before = dev();
  click('#tick');
  await until(() => text('#percent') === '100% done', 'the tick drawn');
  const after = dev();
  const reads = (told) => told.stats.computed['ui-plan.percent_done'].reads;
  const ok = before.explain.name === 'ui-plan#main.percent_done' && before.explain.value === 50
    && before.explain.inputs.join(' ') === 'ui-plan#main.doc_db ui-task#t1.doc_db ui-task#t2.doc_db'
    && before.reasons[0] === 'connect' && after.draws === before.draws + 1
    && after.reasons.join(' ') === `${before.reasons.join(' ')} change`
    && after.explain.value === 100 && before.stats.docs === 3 && before.stats.observed === 3
    && before.stats.kinds['ui-task'].states.normal === 2 && reads(after) > reads(before)
    && after.stats.hits['ui-plan#main'] > before.stats.hits['ui-plan#main'];
  return { ok, before, after };
}
