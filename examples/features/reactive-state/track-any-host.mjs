// track() on a plain <div>: no base class, no custom element. The draw is synchronous; when data
// is missing, need() throws WAIT, what was drawn stays, and the handle says it is waiting.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }
class Choice extends Doc { static kind = 'choice'; }

export default function demo(stage) {
  stage.innerHTML = `
    <div class="value" id="host">nothing drawn yet</div>
    <p class="muted">handle.draws: <output id="handle-draws"></output> · handle.waiting: <output id="waiting"></output></p>
    <div class="row"><button id="next">Show the other todo (slow hub: 0.6 s)</button></div>`;
  const world = make_world({ kinds: [Todo, Choice], docs: [
    { kind: 'todo', key: 't1', data: { name: 'Buy milk' } },
    { kind: 'todo', key: 't2', data: { name: 'Walk the dog' } },
  ] });
  world.slow(600);
  const { store } = world.tab('ann');
  // Which todo to show is the page's own state: a local doc, so the draw follows it too.
  const choice = store.local('choice', 'shown', { key: 't1' });

  // The renderer is whatever the draw calls. Here it is one line of DOM.
  const host = stage.querySelector('#host');
  const view = track(host, () => {
    const [todo] = need(store.doc('todo', choice.data.key).data);   // throws WAIT while it is undefined
    host.textContent = todo.name;
  });
  stage.querySelector('#next').onclick = () => store.apply(choice, { data: { key: choice.data.key === 't1' ? 't2' : 't1' } });

  // The handle's fields are plain values, so this page reads them on a timer to show them.
  const show = () => {
    stage.querySelector('#handle-draws').textContent = view.draws;
    stage.querySelector('#waiting').textContent = view.waiting;
  };
  show();
  const timer = setInterval(show, 30);

  return () => { clearInterval(timer); view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const first = { host: text('#host'), waiting: text('#waiting') };
  await until(() => text('#host') === 'Buy milk' && text('#waiting') === 'false', 'the first todo drawn');
  click('#next');
  // While the other todo is on its way, the old picture stays and the handle waits.
  const kept = await until(() => text('#waiting') === 'true' && text('#host'), 'the handle waiting');
  await until(() => text('#host') === 'Walk the dog' && text('#waiting') === 'false', 'the other todo drawn');
  return { ok: first.host === 'nothing drawn yet' && first.waiting === 'true' && kept === 'Buy milk', first, kept };
}
