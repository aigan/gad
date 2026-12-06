// Several hubs on one source. A new hub takes the new connections while the old one finishes
// the action it has open, so a hub can be replaced with nothing lost.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <p class="value" id="todo"></p>
    <p class="muted">hubs on the source: <output id="hubs"></output></p>
    <p class="muted">runs of the action: <output id="runs">0</output> · its answer: <output id="answer">none</output></p>
    <div class="row"><button id="hold">Start a slow action</button><button id="upgrade">Upgrade the hub</button>
      <button id="rename">The source renames it</button><button id="finish">Let the action finish</button></div>`;
  // `hold` is an action that waits until the reader lets it finish.
  let runs = 0;
  let finish = () => {};
  const world = make_world({
    kinds: [Todo],
    docs: [{ kind: 'todo', key: 't1', data: { name: 'Buy milk', done: false } }],
    actions: { todo: { async hold(params, tx) {
      stage.querySelector('#runs').textContent = ++runs;
      await new Promise((resolve) => { finish = resolve; });
      tx.set(this, { done: true });
      return 'held and done';
    } } },
  });
  const ann = world.tab('ann');
  const host = stage.querySelector('#todo');
  const view = track(host, () => {
    const [data] = need(ann.store.doc('todo', 't1').data);
    host.textContent = `${data.done ? '☑' : '☐'} ${data.name}`;
  });

  // A hub is a plain object, not a doc, so this line is drawn again on a timer.
  const show = () => {
    stage.querySelector('#hubs').textContent = [...world.source.hubs]
      .map((hub) => `${hub.ver_base}${hub.stopping ? ' (stopping)' : ''}: ${hub.conns.size} connection${hub.conns.size === 1 ? '' : 's'}`).join(' · ');
  };
  show();
  const timer = setInterval(show, 50);

  let stopped = false; // set by Reset: a run that is over writes nothing into the next one
  stage.querySelector('#hold').onclick = async () => {
    const answer = await ann.store.doc('todo', 't1').action('hold').catch((error) => `refused: ${error.why ?? error.message}`);
    if (!stopped) stage.querySelector('#answer').textContent = answer;
  };
  stage.querySelector('#upgrade').onclick = async () => {
    const old = world.hub();
    const report = await world.upgrade(); // a new hub from now on; resolves when the old one is empty
    if (stopped) return;
    old.detach(); // the old hub's process ends
    log(`${old.ver_base} stopped; connections it had to close with work open: ${report.forced.length}`);
  };
  stage.querySelector('#rename').onclick = () => world.source.commit([{ kind: 'todo', key: 't1', patch: { name: 'Buy oat milk' } }]);
  stage.querySelector('#finish').onclick = () => finish();

  return () => { stopped = true; clearInterval(timer); finish(); view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, lines }) {
  await until(() => text('#todo') === '☐ Buy milk', 'the todo');
  const start = text('#hubs');
  click('#hold');
  await until(() => text('#runs') === '1' && stage.querySelector('#todo').dataset.gadState === 'updating', 'the action running');
  click('#upgrade');
  await until(() => text('#hubs') === 'H1 (stopping): 1 connection · H2: 1 connection', 'both hubs holding a connection');
  click('#rename');
  await until(() => text('#todo') === '☐ Buy oat milk', 'the rename through the new hub');
  const during = { answer: text('#answer'), state: stage.querySelector('#todo').dataset.gadState };
  click('#finish');
  await until(() => text('#todo') === '☑ Buy oat milk' && text('#answer') === 'held and done', 'the action answered');
  await until(() => text('#hubs') === 'H2: 1 connection', 'the old hub gone');
  return { ok: start === 'H1: 1 connection' && during.answer === 'none' && during.state === 'updating' && text('#runs') === '1'
    && lines().join() === 'H1 stopped; connections it had to close with work open: 0', start, during, runs: text('#runs'), lines: lines() };
}
