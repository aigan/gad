// A stale write is refused. An action carries the version of the doc its tab holds. Two adds
// sent together carry the same version: the source runs the first, which makes a newer version,
// and refuses the second as stale. Queued, the second waits and carries the newer version.
import { Doc, retryable } from '../../../gad/doc.mjs';
import { Collection } from '../../../gad/collection.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Collection { static kind = 'list'; }

export default function demo(stage) {
  stage.innerHTML = `
    <p id="rows"></p>
    <div class="row"><button id="together">Send two adds together</button><button id="queued">Send two adds queued</button></div>
    <p class="muted">first: <output id="first">–</output></p>
    <p class="muted">second: <output id="second">–</output></p>`;
  const world = make_world({
    kinds: [Item, List],
    docs: [
      { kind: 'item', key: 'i1', data: { name: 'Milk' } },
      { kind: 'list', key: 'main', data: {}, members: [{ kind: 'item', key: 'i1' }] },
    ],
    actions: { list: {
      add({ name }, tx) { tx.members(this, [...this.members, tx.create('item', { name })]); },
    } },
  });
  const ann = world.tab('ann');
  const list = () => ann.store.doc('list', 'main');

  const host = stage.querySelector('#rows');
  const view = track(host, () => {
    host.textContent = (list().member_docs ?? []).map((doc) => doc.data?.name ?? '…').join(' · ');
  });

  // An error is {class, why}. Only class `transient` is one gad sends again by itself.
  const say = (where) => [
    () => { stage.querySelector(where).textContent = 'added'; },
    (error) => { stage.querySelector(where).textContent = `${error.class}: ${error.why} (retryable: ${retryable(error)})`; },
  ];
  const send_two = (options) => () => {
    list().action('add', { name: 'Tea' }, options).then(...say('#first'));
    list().action('add', { name: 'Rice' }, options).then(...say('#second'));
  };
  stage.querySelector('#together').onclick = send_two({});
  stage.querySelector('#queued').onclick = send_two({ queue: true });

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  await until(() => text('#rows') === 'Milk', 'the seeded row');
  click('#together');
  await until(() => text('#first') !== '–' && text('#second') !== '–', 'both answers');
  const together = { rows: text('#rows'), first: text('#first'), second: text('#second') };
  click('#queued');
  await until(() => text('#rows') === 'Milk · Tea · Tea · Rice' && text('#second') === 'added', 'both queued adds');
  const queued = { rows: text('#rows'), first: text('#first'), second: text('#second') };
  const ok = together.rows === 'Milk · Tea' && together.first === 'added'
    && together.second === 'denied: stale version (retryable: false)' && queued.first === 'added';
  return { ok, together, queued };
}
