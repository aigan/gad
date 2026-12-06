// Reconnect resumes each doc by its version. When ann's tab comes back it asks for every doc it
// holds again, each with the version it has. The hub answers `unchanged` or sends the doc again.
// The log prints each of those requests with its answer.
import { Doc } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { in_memory } from '../../lib/in-memory.mjs';
import { h } from '../../lib/h.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Collection { static kind = 'list'; }
const ref = (key) => ({ kind: 'item', key });

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <ul id="rows"></ul>
    <div class="row"><button id="away">Ann's tab goes offline</button><button id="rename">Bo renames Bread</button>
      <button id="back">Ann's tab comes back</button></div>`;
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk' } },
      { kind: 'item', key: 'i2', data: { name: 'Bread' } },
      { kind: 'list', key: 'main', data: {}, members: ['i1', 'i2'].map(ref) },
    ],
  });

  // Ann's transport, wrapped to print: a `sub` that carries a version is a resume, and the hub's
  // `ready` with the same id is its answer.
  const { transport } = in_memory(world.hub, { actor: 'user:ann' });
  const resumes = new Map();
  const printing = (handlers) => {
    const wire = transport({ ...handlers, on_message(msg) {
      if (msg.type === 'ready' && resumes.has(msg.id)) log(`${resumes.get(msg.id)}: ${msg.unchanged ? 'unchanged' : 'sent again'}`);
      handlers.on_message(msg);
    } });
    return { ...wire, send(msg) {
      if (msg.type === 'sub' && msg.version) resumes.set(msg.id, `${msg.kind}#${msg.key} at version ${msg.version.ver_g}`);
      wire.send(msg);
    } };
  };
  const ann = world.tab('ann', { transport: printing });

  const host = stage.querySelector('#rows');
  const view = track(host, () => {
    const rows = ann.store.doc('list', 'main').combined()?.rows ?? [];
    // A doc is live while a connection keeps it current. Without one it is drawn from what the tab holds.
    host.replaceChildren(...rows.map(({ doc, tag }) => h('li', { 'data-tag': tag }, doc.data?.name ?? '…',
      h('small', { class: 'muted' }, ` ${tag}, ${doc.live ? 'live' : 'held, not live'}`))));
  });

  stage.querySelector('#away').onclick = () => ann.link.stop();
  stage.querySelector('#rename').onclick = () => world.source.run('set', 'item', 'i2', { name: 'Rye bread' }, { actor: 'user:bo' });
  stage.querySelector('#back').onclick = () => ann.link.start();

  return () => { view.disconnect(); world.stop(); };
}

const HELD = 'Milk current, held, not live,Bread current, held, not live';

export async function check(stage, { click, texts, until, lines, sleep }) {
  await until(() => texts('#rows li').join() === 'Milk current, live,Bread current, live', 'two live rows');
  click('#away');
  await until(() => texts('#rows li').join() === HELD, 'the rows held');
  click('#rename');
  await sleep(50);
  const away = texts('#rows li').join();
  click('#back');
  await until(() => texts('#rows li').join() === 'Milk current, live,Rye bread current, live', 'the rows live again, the rename with them');
  await until(() => lines().length === 3, 'three resumes answered');
  const want = ['item#i1 at version 1: unchanged', 'item#i2 at version 1: sent again', 'list#main at version 1: unchanged'];
  return { ok: away === HELD && [...lines()].sort().join('|') === want.join('|'), away, lines: lines() };
}
