// The link's state is a value a draw can read: store.net.link is 'connecting', 'up' or 'down'.
// When the connection is lost the docs it fed stay drawn, marked cached and not live.
import { Doc, can_act } from '../../../gad/doc.mjs';
import { on_wake } from '../../../gad/link.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage) {
  stage.innerHTML = `
    <p>link: <output class="value" id="link"></output></p>
    <p id="todo"></p>
    <p class="muted">cached: <output id="cached"></output> · live: <output id="live"></output></p>
    <p class="muted">may act: <output id="act"></output></p>
    <div class="row"><button id="drop">Drop the connection</button><button id="wake">Wake the link</button></div>`;
  const $ = (id) => stage.querySelector(`#${id}`);
  const world = make_world({ kinds: [Todo], docs: [{ kind: 'todo', key: 't1', data: { name: 'Buy milk' } }] });
  // By default a link reconnects by itself, within a moment here. `wait: on_wake` makes it wait
  // for link.wake() instead, so the state between can be read.
  const ann = world.tab('ann', { wait: on_wake });

  // The state of the link, drawn like any other value.
  const pill = track($('link'), () => { $('link').textContent = ann.store.net.link; });
  // The doc's own facts. track also marks the host: data-gad-state is 'updating' while the doc is cached.
  const view = track($('todo'), () => {
    const todo = ann.store.doc('todo', 't1');
    $('todo').textContent = todo.data?.name ?? '…';
    $('cached').textContent = todo.cached;
    $('live').textContent = todo.live;
    $('act').textContent = can_act(todo) || 'yes';
  });

  $('drop').onclick = () => ann.drop();
  $('wake').onclick = () => ann.link.wake();

  return () => { pill.disconnect(); view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const seen = () => ({ link: text('#link'), todo: text('#todo'), cached: text('#cached'), live: text('#live'), act: text('#act'), mark: stage.querySelector('#todo').dataset.gadState ?? null });
  const start = text('#link'); // read before the hub has answered
  await until(() => text('#link') === 'up' && text('#live') === 'true', 'the link up and the todo live');
  const up = seen();
  click('#drop');
  await until(() => text('#link') === 'down', 'the link down');
  const down = seen();
  click('#wake');
  await until(() => text('#link') === 'up' && text('#live') === 'true', 'the link up again');
  const again = seen();
  const ok = start === 'connecting' && up.cached === 'false' && up.act === 'yes'
    && down.todo === 'Buy milk' && down.cached === 'true' && down.live === 'false'
    && down.act === 'it is drawn from memory and not yet confirmed' && down.mark === 'updating'
    && again.cached === 'false' && again.act === 'yes' && again.mark === null;
  return { ok, start, up, down, again };
}
