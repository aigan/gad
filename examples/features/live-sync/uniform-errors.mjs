// One error shape on the wire. Four things go wrong in four ways, and each arrives as
// {class, why}: a doc no source has, an action authorize refuses, an action that says try later,
// and an action that throws. Only `transient` may be tried again.
import { Doc, retryable } from '../../../gad/doc.mjs';
import { Refusal } from '../../../gad/hub.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';
import { tap } from './wire.mjs';

class Item extends Doc { static kind = 'item'; }

const actions = { item: {
  archive() { return 'archived'; },                                        // never reached: authorize says no
  print() { throw new Refusal('transient', 'the printer is busy'); },      // the source's own refusal
  count() { return this.data.parts.length; },                              // a defect: there are no parts
} };
// A handler allows an action only by returning true. A string is the reason of the refusal.
const authorize = { item: ({ name }) => name !== 'archive' || 'only the owner archives' };

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row"><button id="open">Open a doc no source has</button> <button id="archive">Run an action authorize refuses</button>
      <button id="print">Run an action that says try later</button> <button id="count">Run an action that throws</button></div>
    <p id="item"></p><p id="nope" class="muted"></p>
    <table><thead><tr><th>answer on the wire</th><th>class</th><th>why</th><th>try again</th></tr></thead><tbody></tbody></table>`;
  const world = make_world({ kinds: [Item], actions, authorize, docs: [{ kind: 'item', key: 'i1', data: { name: 'Milk' } }] });

  // Every answer that carries an error becomes a row, read from the wire as it arrived.
  const ann = tap(world.tab('ann', { start: false }), (dir, msg) => {
    if (!msg.error) return;
    const row = stage.querySelector('tbody').insertRow();
    for (const cell of [msg.type, msg.error.class, msg.error.why, retryable(msg.error) ? 'yes' : 'no']) row.insertCell().textContent = cell;
  });

  const host = stage.querySelector('#item');
  const views = [track(host, () => {
    const item = ann.store.doc('item', 'i1');
    const [data] = need(item.data);
    // A refused action leaves its error on the doc; the doc itself is as it was.
    host.textContent = `${data.name} · state ${item.state} · doc.error: ${item.error ? `${item.error.class}, ${item.error.why}` : 'none'}`;
  })];

  // A refused sub is answered nosub. The doc shows the error; nothing rejects and nothing throws.
  stage.querySelector('#open').onclick = () => {
    const nope = stage.querySelector('#nope');
    views.push(track(nope, () => {
      const doc = ann.store.doc('item', 'nope');
      nope.textContent = `item nope · state ${doc.state} · doc.error: ${doc.error ? `${doc.error.class}, ${doc.error.why}` : 'none yet'}`;
    }));
  };
  // A refused action is answered result with the error, and doc.action rejects with it.
  for (const name of ['archive', 'print', 'count']) {
    stage.querySelector(`#${name}`).onclick = () => ann.store.doc('item', 'i1').action(name, {}, { queue: true }).catch(() => {});
  }
  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  await until(() => text('#item')?.startsWith('Milk'), 'the item drawn');
  const rows = () => [...stage.querySelectorAll('tbody tr')].map((tr) => [...tr.cells].map((td) => td.textContent).join(' | '));
  for (const [i, button] of ['#open', '#archive', '#print', '#count'].entries()) {
    click(button);
    await until(() => rows().length === i + 1, `the answer to ${button}`);
  }
  await until(() => text('#item').includes('internal') && text('#nope').includes('not_found'), 'the errors on the docs');
  const want = ['nosub | not_found | no item nope | no', 'result | denied | only the owner archives | no', 'result | transient | the printer is busy | yes'];
  const saw = { rows: rows(), item: text('#item'), nope: text('#nope'), heads: texts('th') };
  const ok = want.every((row, i) => saw.rows[i] === row) && saw.rows[3].startsWith('result | internal | ') && saw.rows[3].endsWith(' | no')
    && saw.item.startsWith('Milk · state normal · doc.error: internal, ') && saw.nope === 'item nope · state missing · doc.error: not_found, no item nope';
  return { ok, ...saw };
}
