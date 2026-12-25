// Reconnect and resume. While the connection is gone the docs stay drawn, as cached, and refuse
// actions. On the next connection the link resumes each held doc with the version it holds: the
// hub answers `unchanged` for one that did not change and sends the other again.
import { Doc, can_act } from '../../../gad/doc.mjs';
import { backoff } from '../../../gad/link.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { tap, line } from './wire.mjs';

class Item extends Doc { static kind = 'item'; }

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <div class="row"><button id="cut">Cut the connection</button> <button id="rename">The source renames Bread</button>
      <button id="back">The network is back</button></div>
    <ul id="rows"></ul>
    <p class="muted">link: <output id="net"></output></p>`;
  const world = make_world({ kinds: [Item], docs: [
    { kind: 'item', key: 'i1', data: { name: 'Milk', done: false } },
    { kind: 'item', key: 'i2', data: { name: 'Bread', done: false } },
  ] });

  // When to reconnect is the page's policy, `wait`. The default is a backoff. This demo holds the
  // reconnect while the network is "down", so that the gap lasts until a button ends it.
  let down = false;
  const retry = backoff({ retry_ms: 50 });
  const ann = tap(world.tab('ann', { start: false, wait: (ask) => (down ? null : retry(ask)) }), (dir, msg) => log(line(dir, msg)));

  const rows = stage.querySelector('#rows');
  const view = track(rows, () => {
    stage.querySelector('#net').textContent = ann.store.net.link;
    const items = ['i1', 'i2'].map((key) => ann.store.doc('item', key));
    need(...items.map((item) => item.data));
    rows.replaceChildren(...items.map((item) => {
      const why = can_act(item);                         // '' when an action may run now
      const li = Object.assign(document.createElement('li'), { textContent: `${item.data.done ? '☑' : '☐'} ${item.data.name} · ${item.state} ` });
      li.append(Object.assign(document.createElement('button'), { textContent: 'Tick', disabled: why !== '', title: why,
        onclick: () => item.action('set', { done: !item.data.done }, { queue: true }) }), ` ${why}`);
      return li;
    }));
  });

  stage.querySelector('#cut').onclick = () => { down = true; ann.drop(); };
  stage.querySelector('#rename').onclick = () => world.source.commit([{ kind: 'item', key: 'i2', patch: { name: 'Rye bread' } }]);
  stage.querySelector('#back').onclick = () => { down = false; ann.link.wake(); };

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until, sleep, lines }) {
  const seen = () => `${texts('#rows li').join(' / ')} / link ${text('#net')}`;
  const off = () => [...stage.querySelectorAll('#rows button')].map((b) => b.disabled).join(',');
  const steps = [];
  const step = async (want) => { await until(() => seen() === want, want); steps.push(`${seen()} [${off()}]`); return off(); };
  let ok = await step('☐ Milk · normal Tick / ☐ Bread · normal Tick / link up') === 'false,false';
  click('#cut');
  const memory = 'it is drawn from memory and not yet confirmed';
  ok = await step(`☐ Milk · updating Tick ${memory} / ☐ Bread · updating Tick ${memory} / link down`) === 'true,true' && ok;
  click('#rename');
  await sleep(100);
  ok = seen().includes('☐ Bread · updating') && ok;
  const sent = lines().length;
  click('#back');
  ok = await step('☐ Milk · normal Tick / ☐ Rye bread · normal Tick / link up') === 'false,false' && ok;
  // The rows are live before the last "ready" is in: tick once the resume is over, so its lines stay together.
  await until(() => lines().length >= sent + 6, 'the end of the resume');
  click(stage.querySelector('#rows button'));
  ok = await step('☑ Milk · normal Tick / ☐ Rye bread · normal Tick / link up') === 'false,false' && ok;
  const wire = lines().slice(sent, sent + 6);
  const want = ['← welcome', '→ sub item/i1 at version A 1', '→ sub item/i2 at version A 1', '← ready unchanged', '← tx demo 2: item/i2', '← ready'];
  return { ok: ok && wire.join('\n') === want.join('\n'), steps, wire };
}
