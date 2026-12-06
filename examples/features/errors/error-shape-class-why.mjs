// One error shape. A doc's `error` is a frozen {class, why}, and class is one of four names.
// An action's own failure adds from: 'action'. Each button produces one class.
import { Doc, retryable } from '../../../gad/doc.mjs';
import { track } from '../../../gad/track.mjs';
import { Refusal } from '../../../gad/hub.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }
class Pane extends Doc { static kind = 'pane'; }   // page state: whether the missing todo is asked for

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row">
      <button id="not_found">Read a todo that does not exist</button>
      <button id="denied">An action the source refuses</button>
      <button id="transient">An action that says try later</button>
      <button id="internal">An action that breaks</button>
    </div>
    <p class="muted">the error of <output id="doc"></output></p><p><code id="error">null</code></p>
    <p class="muted">frozen: <output id="frozen">-</output>, worth a retry: <output id="retry">-</output>,
      the rejected promise got the same object: <output id="same">-</output></p>`;
  const world = make_world({
    kinds: [Todo, Pane],
    docs: [{ kind: 'todo', key: 't1', data: { name: 'Milk' } }],
    authorize: { todo: ({ name }) => name !== 'archive' || 'only the owner may archive' },
    actions: { todo: {
      print() { throw new Refusal('transient', 'the printer is busy'); },   // a refusal names its class
      price() { throw new Error('the price service is down'); },            // anything else is internal
    } },
  });
  const { store } = world.tab('ann');
  const pane = store.local('pane', 'page', { key: 't1' });

  // The draw shows the error of the doc the pane names. Reading a doc's data is what keeps it
  // read, and only a doc that is read takes an action, so t1 is read whichever doc is shown.
  const out = stage.querySelector('#error');
  const view = track(out, () => {
    void store.doc('todo', 't1').data;
    const doc = store.doc('todo', pane.data.key);
    void doc.data;
    out.textContent = JSON.stringify(doc.error);
    stage.querySelector('#doc').textContent = `${doc.id}, state ${doc.state}`;
    stage.querySelector('#frozen').textContent = doc.error ? Object.isFrozen(doc.error) : '-';
    stage.querySelector('#retry').textContent = doc.error ? retryable(doc.error) : '-';
  });

  // An action rejects with the error the doc then carries: a plain object, not an Error.
  const act = (name) => {
    store.apply(pane, { patch: { key: 't1' } });
    stage.querySelector('#same').textContent = '-';
    const doc = store.doc('todo', 't1');
    doc.action(name).catch((refusal) => { stage.querySelector('#same').textContent = refusal === doc.error; });
  };
  stage.querySelector('#not_found').onclick = () => { store.apply(pane, { patch: { key: 'nope' } }); stage.querySelector('#same').textContent = '-'; };
  stage.querySelector('#denied').onclick = () => act('archive');
  stage.querySelector('#transient').onclick = () => act('print');
  stage.querySelector('#internal').onclick = () => act('price');

  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const saw = {};
  await until(() => text('#doc') === 'todo#t1, state normal', 'the todo read');
  for (const name of ['not_found', 'denied', 'transient', 'internal']) {
    click(`#${name}`);
    await until(() => text('#error').includes(`"${name}"`), `the ${name} error`);
    if (name !== 'not_found') await until(() => text('#same') === 'true', 'the rejection');
    saw[name] = `${text('#doc')}: ${text('#error')} frozen ${text('#frozen')} retry ${text('#retry')} same ${text('#same')}`;
  }
  const ok = saw.denied === 'todo#t1, state normal: {"class":"denied","why":"only the owner may archive","from":"action"} frozen true retry false same true'
    && saw.transient === 'todo#t1, state normal: {"class":"transient","why":"the printer is busy","from":"action"} frozen true retry true same true'
    && saw.internal === 'todo#t1, state normal: {"class":"internal","why":"the price service is down","from":"action"} frozen true retry false same true'
    && saw.not_found === 'todo#nope, state missing: {"class":"not_found","why":"no todo nope"} frozen true retry false same -';
  return { ok, ...saw };
}
