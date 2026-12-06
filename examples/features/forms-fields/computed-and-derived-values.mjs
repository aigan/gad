// Calculated values a field can read. `label` is a computed value of a task. `summary` is a
// derived doc: its data is computed from the three tasks. `percent` is a prepared value of the
// summary: two hosts read it, and it runs once per change.
import { Doc, can_act } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

const KEYS = ['t1', 't2', 't3'];
class Task extends Doc {
  static kind = 'task';
  static computed = { label() { const d = this.data; return d && `${d.done ? '☑' : '☐'} ${d.name}`; } };
}
class Summary extends Doc {
  static kind = 'summary';
  static computed = {
    // A kind whose computed has `data` is a derived doc: no source sends it, it reads other docs.
    data() {
      const tasks = this.store.gather('task', KEYS);       // undefined until all three have data
      return tasks && Object.freeze({ total: tasks.length, done: tasks.filter((t) => t.data.done).length });
    },
  };
  static prepared = { percent() { const d = this.data; return d && Math.round((100 * d.done) / d.total); } };
}

export default function demo(stage) {
  stage.innerHTML = `
    <ul id="tasks"></ul>
    <p><output class="value" id="text"></output> <progress id="bar" max="100" aria-label="Share done"></progress></p>
    <p class="muted">draws of the text: <output id="text-draws">0</output>, of the bar: <output id="bar-draws">0</output>,
      runs of percent: <output id="runs">0</output></p>
    <p class="muted">can_act(summary): <output id="why"></output></p>`;
  const $ = (selector) => stage.querySelector(selector);
  const world = make_world({ kinds: [Task, Summary],
    docs: KEYS.map((key, i) => ({ kind: 'task', key, data: { name: ['Milk', 'Bread', 'Eggs'][i], done: i === 0 } })) });
  const { store } = world.tab('ann');
  const summary = () => store.doc('summary', 'all');
  const runs = () => store.stats().prepared['summary.percent']?.runs ?? 0;
  const base = runs();          // the counter is the page's, per kind name: count from this run of the demo

  // Three hosts. The first draws the tasks by their computed label, with a button to tick each.
  const list = track($('#tasks'), (host) => {
    const [tasks] = need(store.gather('task', KEYS));
    host.replaceChildren(...tasks.map((task) => {
      const button = Object.assign(document.createElement('button'), { textContent: task.label });
      button.onclick = () => task.action('set', { done: !task.data.done }, { queue: true });
      return Object.assign(document.createElement('li'), { id: task.key }).appendChild(button).parentNode;
    }));
  });
  // The other two read the same prepared value of the derived doc.
  let text_draws = 0, bar_draws = 0;
  const text = track($('#text'), (host) => {
    const [percent] = need(summary().percent);
    host.textContent = `${summary().data.done} of ${summary().data.total} done, ${percent} %`;
    $('#text-draws').textContent = ++text_draws;
    $('#runs').textContent = runs() - base;
    $('#why').textContent = can_act(summary());            // a derived doc takes no action
  });
  const bar = track($('#bar'), (host) => { [host.value] = need(summary().percent); $('#bar-draws').textContent = ++bar_draws; });
  return () => { list.disconnect(); text.disconnect(); bar.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const see = () => ({ text: text('#text'), bar: stage.querySelector('#bar').value, text_draws: Number(text('#text-draws')), bar_draws: Number(text('#bar-draws')), runs: Number(text('#runs')), label: text('#t2 button') });
  await until(() => text('#text') === '1 of 3 done, 33 %', 'the summary drawn');
  const before = see();
  click('#t2 button');
  await until(() => text('#text') === '2 of 3 done, 67 %' && stage.querySelector('#bar').value === 67, 'the tick in both hosts');
  const after = see();
  const ok = before.label === '☐ Bread' && after.label === '☑ Bread' && before.bar === 33
    && after.runs === before.runs + 1 && after.text_draws === before.text_draws + 1 && after.bar_draws === before.bar_draws + 1
    && text('#why') === 'it has no source';
  return { ok, before, after, why: text('#why') };
}
