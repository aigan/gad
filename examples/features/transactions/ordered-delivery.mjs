// Ordered delivery and recovery. The source numbers its transactions; a patch names the number
// it builds on. A tab that is sent a tx twice ignores the copy, and one that misses a tx sees the
// gap in the next patch and asks for the doc again from the version it holds.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { in_memory } from '../../lib/in-memory.mjs';

class Counter extends Doc { static kind = 'counter'; }

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <p>source: <output class="source value"></output> · tab: <output class="tab-n value">…</output></p>
    <p class="muted">the tab holds version <output class="version">–</output> · draws: <output class="draws">0</output></p>
    <div class="row"><button class="commit">The source adds 1</button><button class="restart">The source restarts</button></div>
    <div class="row">For the next tx to the tab:
      <button data-fault="drop">lose it</button><button data-fault="duplicate">send it twice</button><button data-fault="reorder">send it after the one behind it</button></div>`;
  const world = make_world({ kinds: [Counter], docs: [{ kind: 'counter', key: 'c', data: { n: 0 } }] });

  // The tab's transport, with each tx that arrives and each resume the tab sends written to the log.
  const { transport, conns } = in_memory(world.hub, { actor: 'user:ann' });
  const logged = (handlers) => {
    const wire = transport({ ...handlers, on_message(msg) {
      if (msg.type === 'tx') log(`arrives: tx ${msg.ver_base}·${msg.ver_g}, ${'patch' in msg.changes[0] ? `a patch on ${msg.changes[0].base}` : 'the whole doc'}`);
      handlers.on_message(msg);
    } });
    return { ...wire, send(msg) { if (msg.type === 'sub' && msg.version) log(`the tab asks again, holding ${msg.version.ver_base}·${msg.version.ver_g}`); wire.send(msg); } };
  };
  const { store } = world.tab('ann', { transport: logged });

  let draws = 0;
  const view = track(stage.querySelector('.tab-n'), (host) => {
    const counter = store.doc('counter', 'c');
    host.textContent = need(counter.data)[0].n;
    stage.querySelector('.version').textContent = `${counter.version.ver_base}·${counter.version.ver_g}`;
    stage.querySelector('.draws').textContent = ++draws;
  });

  const source_n = () => world.source.view('counter', 'c').data.n;
  const show = () => { stage.querySelector('.source').textContent = source_n(); };
  show();
  stage.querySelector('.commit').onclick = () => { world.source.commit([{ kind: 'counter', key: 'c', patch: { n: source_n() + 1 } }]); show(); };
  let run = 'A';
  stage.querySelector('.restart').onclick = () => { run = String.fromCharCode(run.charCodeAt(0) + 1); world.source.restart(run); };
  // A hook of the hub's connection for tests: it damages the next tx on its way to this tab.
  for (const button of stage.querySelectorAll('[data-fault]')) button.onclick = () => conns.at(-1).fault(button.dataset.fault);

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, sleep, lines }) {
  const see = () => ({ source: text('.source'), tab: text('.tab-n'), version: text('.version'), draws: Number(text('.draws')) });
  const level = (n) => until(() => see().tab === String(n) && see().source === String(n) && see(), `source and tab at ${n}`);
  await level(0);
  click('[data-fault=drop]'); click('.commit');
  await sleep(150);
  const lost = see();                       // the tab never got tx 2
  click('.commit');
  const caught_up = await level(2);
  const resumed = lines().some((line) => line === 'the tab asks again, holding A·1');
  click('[data-fault=duplicate]'); click('.commit');
  await level(3); await sleep(100);
  const twice = see();
  click('[data-fault=reorder]'); click('.commit'); click('.commit');
  await level(5); await sleep(100);
  const reordered = see();
  click('.restart');
  const restarted = await until(() => see().version === 'B·1' && see(), 'the new base');
  click('.commit');
  const after = await level(6);
  const ok = lost.tab === '0' && lost.source === '1' && resumed && twice.draws === caught_up.draws + 1
    && reordered.tab === '5' && restarted.tab === '5' && after.version === 'B·2';
  return { ok, lost, caught_up, twice, reordered, restarted, after, lines: lines() };
}
