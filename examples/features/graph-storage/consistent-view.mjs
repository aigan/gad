// Every tab sees the same state, in order. One source numbers its transactions under a base id
// ("A"), and each tab holds the doc at one of those versions. Two buttons break bo's connection
// on purpose, to show the two rules that keep a tab right.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Counter extends Doc { static kind = 'counter'; }
const NAMES = ['ann', 'bo', 'cy'];

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <div class="tabs">${NAMES.map((name) => `<section class="tab"><h4>${name}</h4>
      <p class="value" id="${name}"></p><p class="muted">version <output id="${name}-v"></output></p></section>`).join('')}</div>
    <div class="row"><button id="commit">The source commits +1</button><button id="burst">The source commits 20 times</button></div>
    <div class="row"><button id="replay">Send bo an old tx again</button><button id="lose">Lose bo's next tx</button></div>`;
  const world = make_world({ kinds: [Counter], docs: [{ kind: 'counter', key: 'c', data: { n: 0 } }] });

  // Three tabs, each with its own store and connection, drawing the same doc and its version.
  const views = NAMES.map((name) => {
    const tab = world.tab(name);
    const host = stage.querySelector(`#${name}`);
    return track(host, () => {
      const doc = tab.store.doc('counter', 'c');
      const [data] = need(doc.data);
      host.textContent = data.n;
      stage.querySelector(`#${name}-v`).textContent = `${doc.version.ver_base}:${doc.version.ver_g}`;
    });
  });

  // One commit is one transaction with the next number. It goes out as a patch on the one before.
  const commit = () => {
    const { n } = world.source.view('counter', 'c').data;
    world.source.commit([{ kind: 'counter', key: 'c', patch: { n: n + 1 } }]);
  };
  stage.querySelector('#commit').onclick = commit;
  stage.querySelector('#burst').onclick = () => { for (let i = 0; i < 20; i++) commit(); };

  // The hub's side of bo's connection can misbehave the way a network does.
  const bo = () => world.tabs[1].conns.at(-1);
  stage.querySelector('#replay').onclick = () => {
    bo().inject({ owner: 'demo', ver_base: 'A', ver_g: 1, changes: [{ kind: 'counter', key: 'c', data: { n: -1 } }] });
    log('bo was sent tx A:1 again, saying n = -1: at or below the version bo holds, so bo drops it');
  };
  stage.querySelector('#lose').onclick = () => {
    bo().fault('drop');
    log('bo will not get the next tx; the patch after it names a version bo does not hold, so bo asks for the doc again');
  };

  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, sleep }) {
  const all = () => NAMES.map((name) => `${text(`#${name}`)} ${text(`#${name}-v`)}`);
  const same = (want) => all().every((got) => got === want);
  await until(() => same('0 A:1'), 'three tabs at A:1');
  click('#commit');
  await until(() => same('1 A:2'), 'three tabs at A:2');
  click('#replay');
  await sleep(100);
  const after_replay = all();
  click('#lose');
  click('#commit');
  await until(() => text('#ann') === '2' && text('#cy') === '2', 'ann and cy at 2');
  await sleep(100);
  const behind = all();
  click('#commit');
  await until(() => same('3 A:4'), 'bo caught up at A:4');
  click('#lose');
  click('#burst');
  await until(() => same('23 A:24'), 'three tabs at A:24');
  return { ok: after_replay.every((got) => got === '1 A:2') && behind[1] === '1 A:2' && behind[0] === '2 A:3' && behind[2] === '2 A:3', after_replay, behind, end: all() };
}
