// A view fetches nothing. Its draw names a doc by kind and key and reads it from the store; the
// store subscribes the doc for as long as a draw reads it.
import { Doc } from '../../../gad/doc.mjs';
import { track, need, settled } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage) {
  stage.innerHTML = `
    <div class="tabs">
      <section class="tab"><h4>ann</h4><p class="value" id="ann"></p></section>
      <section class="tab"><h4>bo</h4><p class="value" id="bo"></p></section>
    </div>
    <p class="muted">ann's draws: <output id="draws">0</output> · ann's tab subscribes: <output id="subs"></output></p>
    <div class="row"><button id="rename">Bo renames it</button><button id="toggle">Remove ann's view</button></div>`;
  // `max_idle: 0` disables the default idle subscription cache so removing ann's view releases immediately.
  const world = make_world({ kinds: [Todo], store: { max_idle: 0 }, docs: [{ kind: 'todo', key: 't1', data: { name: 'Buy milk' } }] });
  const ann = world.tab('ann');
  const bo = world.tab('bo');
  const subs = () => { stage.querySelector('#subs').textContent = [...ann.link.wants.keys()].join(', ') || 'nothing'; };

  // The whole view: name the doc, read it, write it. need() waits while the data is not here yet.
  const view = (tab, host, after = () => {}) => track(host, () => {
    const [data] = need(tab.store.doc('todo', 't1').data);
    host.textContent = data.name;
    after();
  });
  let draws = 0;
  const ann_view = view(ann, stage.querySelector('#ann'), () => { stage.querySelector('#draws').textContent = ++draws; });
  const bo_view = view(bo, stage.querySelector('#bo'));
  subs();

  stage.querySelector('#rename').onclick = () => {
    const todo = bo.store.doc('todo', 't1');
    todo.action('set', { name: todo.data.name === 'Buy milk' ? 'Buy oat milk' : 'Buy milk' }, { queue: true });
  };
  // Without a draw that reads it, the doc has no reader, and the store lets the subscription go.
  stage.querySelector('#toggle').onclick = async (event) => {
    if (ann_view.connected) ann_view.disconnect(); else ann_view.connect();
    event.target.textContent = ann_view.connected ? "Remove ann's view" : "Put ann's view back";
    await settled();
    subs();
  };
  return () => { ann_view.disconnect(); bo_view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  await until(() => text('#ann') === 'Buy milk' && text('#bo') === 'Buy milk', 'both tabs drawn');
  const first = { draws: text('#draws'), subs: text('#subs') };
  click('#rename');
  await until(() => text('#ann') === 'Buy oat milk', "bo's rename in ann's tab");
  const renamed = text('#draws');
  click('#toggle');
  await until(() => text('#subs') === 'nothing', 'the subscription let go');
  click('#rename');
  await until(() => text('#bo') === 'Buy milk', "bo's second rename in bo's tab");
  const away = { ann: text('#ann'), draws: text('#draws') };
  click('#toggle');
  await until(() => text('#ann') === 'Buy milk' && text('#subs') === 'todo/t1', "ann's view back and current");
  const ok = first.subs === 'todo/t1' && Number(renamed) === Number(first.draws) + 1
    && away.ann === 'Buy oat milk' && away.draws === renamed;
  return { ok, first, renamed, away, back: text('#draws') };
}
