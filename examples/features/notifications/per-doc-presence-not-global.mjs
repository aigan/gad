// Presence belongs to a doc. Each todo knows who has that todo open; there is no list of who is
// connected. Bo and cy are connected the whole time, and a todo names them only while they view it.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }
const TODOS = { t1: 'Buy milk', t2: 'Call mom' };

export default function demo(stage) {
  stage.innerHTML = `
    <ul id="ann"></ul>
    <p class="muted">links up: <output id="up"></output></p>
    <div class="row">${['bo', 'cy'].flatMap((who) => Object.keys(TODOS).map((key) =>
    `<label><input type="checkbox" data-who="${who}" data-key="${key}"> ${who} has ${TODOS[key]} open</label>`)).join('')}</div>`;
  const world = make_world({ kinds: [Todo], docs: Object.entries(TODOS).map(([key, name]) => ({ kind: 'todo', key, data: { name } })) });
  const tabs = { ann: world.tab('ann'), bo: world.tab('bo'), cy: world.tab('cy') };

  // Ann reads both todos. Each row shows that todo's own viewers.
  const host = stage.querySelector('#ann');
  const view = track(host, () => {
    const docs = Object.keys(TODOS).map((key) => tabs.ann.store.doc('todo', key));
    need(...docs.map((doc) => doc.data));
    host.replaceChildren(...docs.map((doc) => {
      const viewers = Array.isArray(doc.viewers) ? doc.viewers.join(', ') : 'nobody';
      return Object.assign(document.createElement('li'), { id: doc.key, textContent: `${doc.data.name}: viewed by ${viewers}` });
    }));
    // All three links are up from the start; that alone puts nobody on a doc.
    stage.querySelector('#up').textContent = Object.values(tabs).filter((tab) => tab.store.net.link === 'up').length;
  });

  // viewed and leaving name one doc each. A tab that only says them need not read the doc.
  for (const box of stage.querySelectorAll('input')) {
    box.onchange = () => {
      const { link, store } = tabs[box.dataset.who];
      const doc = store.peek('todo', box.dataset.key);
      if (box.checked) link.viewed(doc); else link.leaving(doc);
    };
  }
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const see = () => `${text('#t1')} | ${text('#t2')} | ${text('#up')}`;
  const wait = (want) => until(() => see() === want, want);
  const box = (who, key) => `input[data-who="${who}"][data-key="${key}"]`;
  await wait('Buy milk: viewed by nobody | Call mom: viewed by nobody | 3');
  click(box('bo', 't1'));
  await wait('Buy milk: viewed by user:bo | Call mom: viewed by nobody | 3');
  click(box('cy', 't2')); click(box('bo', 't2'));
  await wait('Buy milk: viewed by user:bo | Call mom: viewed by user:bo, user:cy | 3');
  click(box('bo', 't1'));
  await wait('Buy milk: viewed by nobody | Call mom: viewed by user:bo, user:cy | 3');
  return { ok: true, saw: see() };
}
