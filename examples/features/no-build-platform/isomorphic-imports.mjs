// The same files in the browser and in Node. gad/hub.mjs is the module a Node server imports
// to run a hub. This page imports that very file and runs a Hub and a Source inside the tab;
// a store and a link in the same tab read a doc from it.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { Hub, Source } from '../../../gad/hub.mjs';
import { Link } from '../../../gad/link.mjs';
import { track } from '../../../gad/track.mjs';
import { in_memory } from '../../lib/in-memory.mjs';

class Note extends Doc { static kind = 'note'; }

// Every module of gad/, by name.
export const MODULES = ['actions', 'cache', 'collection', 'devtools', 'doc', 'engine', 'hub', 'hub-common', 'hub-flux', 'hub-session',
  'hub-source', 'hub-stream', 'hub-ws', 'inspect', 'kinds', 'link', 'memory-source', 'session', 'store', 'test-hub', 'trace', 'trace-print', 'track', 'wire', 'ws'];

export default function demo(stage) {
  stage.innerHTML = `
    <p>running in: <output id="where"></output></p>
    <p>hub in this page: <output class="value" id="hub"></output></p>
    <p>note n1, read through it: <output id="note"></output></p>
    <p class="muted">draws: <output id="draws">0</output></p>
    <p>modules of gad/ that load in this tab: <output class="value" id="loads">loading</output></p>
    <p class="muted">not loaded: <output id="refused"></output></p>
    <div class="row"><button id="commit">The source commits</button></div>`;
  const $ = (id) => stage.querySelector(`#${id}`);

  // Node has a global `process`; a browser tab has none. Nothing in gad/ asked which it is.
  $('where').textContent = globalThis.process?.versions?.node ? 'Node' : 'a browser tab';

  // The server side, in the tab: a source that owns the note and a hub that serves it.
  const source = new Source({ owner: 'demo', ver_base: 'A', ver_g: 1, authorize: { note: () => true },
    docs: [{ kind: 'note', key: 'n1', data: { text: 'written by the source' } }] });
  const hub = new Hub({ ver_base: 'H1', sources: [source], auto: true });
  $('hub').textContent = hub.ver_base;

  // The page side: a store, and a link whose transport hands messages to that hub.
  // A served page passes websocket_transport(url) here and changes nothing else.
  const store = new Store().register(Note);
  const link = new Link({ store, transport: in_memory(() => hub, { actor: 'user:ann' }).transport, tab: 'ann' }).start();

  let draws = 0;
  const view = track($('note'), () => {
    $('note').textContent = store.doc('note', 'n1').data?.text ?? '…';
    $('draws').textContent = ++draws;
  });

  let commits = 0;
  $('commit').onclick = () => source.commit([{ kind: 'note', key: 'n1', patch: { text: `commit ${++commits} of the source` } }]);

  // Import each module of gad/ by URL. One is a Node program: it reads `process` as it loads.
  Promise.allSettled(MODULES.map((name) => import(`../../../gad/${name}.mjs`))).then((loaded) => {
    const refused = MODULES.filter((name, i) => loaded[i].status === 'rejected');
    $('loads').textContent = `${MODULES.length - refused.length} of ${MODULES.length}`;
    $('refused').textContent = refused.map((name) => `gad/${name}.mjs`).join(', ') || 'none';
  });

  return () => { view.disconnect(); link.stop(); };
}

export async function check(stage, { click, text, until }) {
  await until(() => text('#note') === 'written by the source', 'the note read through the hub');
  const first = { where: text('#where'), hub: text('#hub'), note: text('#note') };
  click('#commit');
  await until(() => text('#note') === 'commit 1 of the source', 'the commit pushed to the tab');
  await until(() => text('#loads') !== 'loading', 'every module imported');
  const loads = { loads: text('#loads'), refused: text('#refused') };
  const ok = first.where === 'a browser tab' && first.hub === 'H1'
    && loads.loads === `${MODULES.length - 1} of ${MODULES.length}` && loads.refused === 'gad/test-hub.mjs';
  return { ok, first, after: text('#note'), ...loads };
}
