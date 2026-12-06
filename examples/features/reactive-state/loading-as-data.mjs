// Loading as data. Each row lists what one doc answered, in order, as it changed: its data, its
// state and a relation. Nothing awaits anything: undefined means "not known yet", null "none".
import { Doc } from '../../../gad/doc.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Item extends Doc { static kind = 'item'; }
class List extends Doc {
  static kind = 'list';
  static relations = { items: { kind: 'item', many: true } };   // data.items holds keys
}

const show = (value) => (value === undefined ? 'undefined' : value === null ? 'null' : `${value.length} docs`);

export default function demo(stage) {
  stage.innerHTML = `
    <p><strong>list#main</strong>, two items</p><ol data-key="main"></ol>
    <p><strong>list#bare</strong>, its items field is null</p><ol data-key="bare"></ol>
    <p><strong>list#nope</strong>, a key the source does not have</p><ol data-key="nope"></ol>`;
  const world = make_world({ kinds: [List, Item], docs: [
    { kind: 'list', key: 'main', data: { items: ['i1', 'i2'] } },
    { kind: 'list', key: 'bare', data: { items: null } },
    { kind: 'item', key: 'i1', data: { name: 'Milk' } },
    { kind: 'item', key: 'i2', data: { name: 'Bread' } },
  ] });
  world.slow(300);   // every message takes 0.3 s, so the steps can be seen
  const { store } = world.tab('ann');

  const views = ['main', 'bare', 'nope'].map((key) => {
    const host = stage.querySelector(`[data-key="${key}"]`);
    let last = '';
    // The draw reads three values and never waits. It runs again when any of them changes.
    return track(host, () => {
      const list = store.doc('list', key);
      const line = `data: ${list.data === undefined ? 'undefined' : 'held'} · state: ${list.state} · items: ${show(list.items)}`;
      if (line !== last) host.append(Object.assign(document.createElement('li'), { textContent: last = line }));
    });
  });

  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { texts, until }) {
  const lines = (key) => texts(`[data-key="${key}"] li`);
  const ends = (key, line) => until(() => lines(key).at(-1) === line, `${key} to end with "${line}" (it has ${lines(key).join(' | ')})`);
  const first = lines('main')[0];
  await ends('main', 'data: held · state: normal · items: 2 docs');
  await ends('bare', 'data: held · state: normal · items: null');
  await ends('nope', 'data: undefined · state: missing · items: undefined');
  const main = lines('main');
  const ok = first === 'data: undefined · state: initiating · items: undefined'
    && main.includes('data: undefined · state: loading · items: undefined');
  return { ok, main, bare: lines('bare'), nope: lines('nope') };
}
