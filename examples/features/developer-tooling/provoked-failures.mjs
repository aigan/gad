// Failures on demand. Two tabs show one counter. The in-memory transport can be made slow,
// and a hub connection can be told to lose, repeat or delay the next transaction it sends.
import { Doc } from '../../../gad/doc.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Dial extends Doc { static kind = 'dial'; }

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row"><button id="up">Ann turns the dial up</button><button id="slow">Slow hub: 0.4 s each way</button><button id="fast">Fast hub</button></div>
    <div class="row">To bo, the hub will <button data-fault="drop">drop</button><button data-fault="duplicate">duplicate</button><button data-fault="reorder">reorder</button> the next transaction</div>
    <div class="tabs">
      <section class="tab"><h4>ann</h4><p class="value" id="ann"></p></section>
      <section class="tab"><h4>bo</h4><p class="value" id="bo"></p></section>
    </div>`;
  const world = make_world({ kinds: [Dial], docs: [{ kind: 'dial', key: 'd', data: { n: 0 } }] });
  const tabs = [world.tab('ann'), world.tab('bo')];

  const views = tabs.map((tab) => {
    const host = stage.querySelector(`#${tab.name}`);
    return track(host, () => { host.textContent = tab.store.doc('dial', 'd').data?.n ?? '…'; });
  });

  // An action from ann: one transaction, sent by the hub to both tabs.
  stage.querySelector('#up').onclick = () => {
    const dial = tabs[0].store.doc('dial', 'd');
    dial.action('set', { n: dial.data.n + 1 }, { queue: true });
  };
  // Every message takes this long from now on, so an action's answer takes twice that.
  stage.querySelector('#slow').onclick = () => world.slow(400);
  stage.querySelector('#fast').onclick = () => world.slow(0);
  // conn.fault(kind) spoils the next transaction on bo's connection, and only that one.
  for (const button of stage.querySelectorAll('[data-fault]')) button.onclick = () => tabs[1].conns.at(-1).fault(button.dataset.fault);

  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, sleep }) {
  const both = (n) => until(() => text('#ann') === n && text('#bo') === n, `both tabs at ${n}`, 8000);
  await both('0');
  click('[data-fault="drop"]'); click('#up');
  await until(() => text('#ann') === '1', 'ann at 1');
  await sleep(100);
  const dropped = { ann: text('#ann'), bo: text('#bo') };
  click('#up'); await both('2');                       // bo sees the gap and reads the dial again
  click('[data-fault="duplicate"]'); click('#up'); await both('3');
  click('[data-fault="reorder"]'); click('#up');
  await until(() => text('#ann') === '4', 'ann at 4');
  await sleep(100);
  const held = { ann: text('#ann'), bo: text('#bo') };
  click('#up'); await both('5');
  click('#slow'); click('#up');
  const busy = await until(() => stage.querySelector('#ann').getAttribute('data-gad-state'), 'ann busy');
  const during = { ann: text('#ann'), bo: text('#bo') };
  await both('6');
  click('#fast');
  const ok = dropped.ann === '1' && dropped.bo === '0' && held.ann === '4' && held.bo === '3' && busy === 'updating' && during.ann === '5';
  return { ok, dropped, held, busy, during };
}
