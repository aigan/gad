// Nothing in gad starts by being imported. Each press builds one whole world out of four
// constructors, and the worlds share nothing: no registry holds a "current" hub or store.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { Hub, Source } from '../../../gad/hub.mjs';
import { Link } from '../../../gad/link.mjs';
import { track } from '../../../gad/track.mjs';
import { in_memory } from '../../lib/in-memory.mjs';

class Counter extends Doc { static kind = 'counter'; }

export default function demo(stage) {
  stage.innerHTML = `
    <p class="muted">worlds built: <output id="built">0</output></p>
    <div class="row"><button id="build">Build a world</button></div>
    <div class="tabs" id="worlds"></div>`;
  const undo = [];
  let n = 0;

  stage.querySelector('#build').onclick = () => {
    n += 1;
    // Each piece is handed what it uses: the hub its sources, the link its store and transport.
    const source = new Source({ owner: `world-${n}`, ver_base: 'A', ver_g: 1, authorize: { counter: () => true },
      docs: [{ kind: 'counter', key: 'c', data: { n: 0 } }] });
    const hub = new Hub({ ver_base: `H${n}`, sources: [source], auto: true });
    const store = new Store().register(Counter);
    const link = new Link({ store, transport: in_memory(() => hub, { actor: 'user:ann' }).transport, tab: `w${n}` }).start();

    const box = document.createElement('section');
    box.className = 'tab';
    box.innerHTML = `<h4>world ${n}, hub H${n}</h4><p class="value" id="w${n}"></p><button id="add${n}">+1 in world ${n}</button>`;
    stage.querySelector('#worlds').append(box);
    const host = box.querySelector('.value');
    const view = track(host, () => { host.textContent = store.doc('counter', 'c').data?.n ?? '…'; });
    box.querySelector('button').onclick = () => {
      const doc = store.doc('counter', 'c');
      doc.action('set', { n: doc.data.n + 1 }, { queue: true });
    };
    undo.push(() => { view.disconnect(); link.stop(); });
    stage.querySelector('#built').textContent = n;
  };
  return () => undo.forEach((fn) => fn());
}

export async function check(stage, { click, text, until }) {
  const before = { built: text('#built'), worlds: stage.querySelectorAll('.tab').length };
  click('#build');
  click('#build');
  await until(() => text('#w1') === '0' && text('#w2') === '0', 'two worlds at 0');
  click('#add1');
  await until(() => text('#w1') === '1', 'world 1 at 1');
  click('#add1');
  await until(() => text('#w1') === '2', 'world 1 at 2');
  const after = { built: text('#built'), w1: text('#w1'), w2: text('#w2') };
  return { ok: before.built === '0' && before.worlds === 0 && after.built === '2' && after.w2 === '0', before, after };
}
