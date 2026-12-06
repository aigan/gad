// Presence cannot arrive out of order. `viewed` and `leaving` travel on the tab's one connection.
// The link counts them and says `viewed` again on every new connection, and the hub drops the
// presence of a connection that closed. That drop goes out with the source's next transaction,
// or one second after the close, so a reconnect within that second changes nothing.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { in_memory } from '../../lib/in-memory.mjs';

class Item extends Doc { static kind = 'item'; }

export default function demo(stage, { log }) {
  stage.innerHTML = `
    <div class="tabs">
      <section class="tab ann"><h4>ann</h4><p class="ann-name"></p>
        <div class="row"><button class="look">ann looks at it</button><button class="away">ann looks away</button></div>
        <div class="row"><button class="cut">Cut ann's connection</button><button class="shut">Close ann's tab</button></div></section>
      <section class="tab"><h4>bo</h4><p>viewers of Milk: <output class="viewers value"></output></p>
        <button class="price">The source changes Milk's price</button></section>
    </div>`;
  const world = make_world({ kinds: [Item], docs: [{ kind: 'item', key: 'i1', data: { name: 'Milk', price: 10 } }] });

  // Ann's transport, with each new connection and each presence message written to the log.
  const { transport, conns } = in_memory(world.hub, { actor: 'user:ann' });
  const logged = (handlers) => {
    log('ann: a new connection');
    const wire = transport(handlers);
    return { ...wire, send(msg) { if (msg.id === undefined) log(`ann sends: ${msg.type}`); wire.send(msg); } };
  };
  const ann = world.tab('ann', { transport: logged });
  const bo = world.tab('bo');

  const ann_view = track(stage.querySelector('.ann-name'), (host) => { host.textContent = need(ann.store.doc('item', 'i1').data)[0].name; });
  // doc.viewers is a sorted array of actors, or an empty object when nobody looks.
  let last = null;
  const bo_view = track(stage.querySelector('.viewers'), (host) => {
    const item = bo.store.doc('item', 'i1');
    need(item.data);
    host.textContent = Array.isArray(item.viewers) ? item.viewers.join(', ') : 'nobody';
    if (host.textContent !== last) log(`bo sees: ${last = host.textContent}`);
  });

  const milk = () => ann.store.doc('item', 'i1');
  stage.querySelector('.look').onclick = () => ann.link.viewed(milk());
  stage.querySelector('.away').onclick = () => ann.link.leaving(milk());
  stage.querySelector('.cut').onclick = () => conns.at(-1).close();   // as a lost socket; the link reconnects
  stage.querySelector('.shut').onclick = () => {
    ann.link.stop();
    for (const button of stage.querySelectorAll('.ann button')) button.disabled = true;
  };

  stage.querySelector('.price').onclick = () => world.source.commit([{ kind: 'item', key: 'i1', patch: { price: world.source.view('item', 'i1').data.price + 1 } }]);

  return () => { ann_view.disconnect(); bo_view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until, sleep, lines }) {
  const logged = (n, what) => until(() => lines().length === n, what);
  await logged(2, 'ann connected and bo drawn');
  click('.away');            // a leaving with no viewed before it: nothing is sent
  click('.look');
  await logged(4, 'the viewed sent and seen');
  click('.cut');
  await logged(6, 'the new connection and its viewed');
  await sleep(150);          // bo's list must not have changed meanwhile
  const cut = { lines: lines().join(' | '), bo: text('.viewers') };
  click('.shut');
  await sleep(150);
  const shut = text('.viewers');   // the drop is not published yet
  click('.price');
  await logged(7, 'bo seeing nobody');
  const ok = shut === 'user:ann' && cut.lines === 'ann: a new connection | bo sees: nobody | ann sends: viewed | bo sees: user:ann | ann: a new connection | ann sends: viewed'
    && cut.bo === 'user:ann' && lines()[6] === 'bo sees: nobody';
  return { ok, cut, shut, lines: lines() };
}
