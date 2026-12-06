// Deny by default. Three kinds in one source: `note` has a handler that returns true, `memo`
// has no handler, and the handler of `draft` returns 1, which is truthy but is not `true`.
// Every one of them is read; only `note` takes an action.
import { Doc } from '../../../gad/doc.mjs';
import { need, track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Note extends Doc { static kind = 'note'; }
class Memo extends Doc { static kind = 'memo'; }
class Draft extends Doc { static kind = 'draft'; }
const KINDS = ['note', 'memo', 'draft'];

export default function demo(stage) {
  const world = make_world({
    kinds: [Note, Memo, Draft],
    docs: KINDS.map((kind) => ({ kind, key: 'k1', data: { n: 0 } })),
    // make_world opens every kind for its other demos; here the source is given its handlers
    // as an application gives them, and nothing else.
    source: { authorize: { note: () => true, draft: () => 1 } },
  });
  const { store } = world.tab('ann');
  stage.innerHTML = '<ul></ul>';

  const views = KINDS.map((kind) => {
    const row = Object.assign(document.createElement('li'), { id: kind });
    row.innerHTML = `<b>${kind}</b> n = <output></output> <button>Add one</button> <span class="error" aria-live="polite"></span>`;
    stage.firstChild.append(row);
    const doc = () => store.doc(kind, 'k1');
    // `set` is the action every kind has built in. It is refused like any other.
    row.querySelector('button').onclick = () => doc().action('set', { n: doc().data.n + 1 }).catch(() => {});
    return track(row, () => {
      const [data] = need(doc().data);              // the read is answered for all three kinds
      row.querySelector('output').textContent = data.n;
      row.querySelector('.error').textContent = doc().error ? `${doc().error.class}: ${doc().error.why}` : '';
    });
  });
  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  const ns = () => KINDS.map((kind) => text(`#${kind} output`)).join();
  await until(() => ns() === '0,0,0', 'all three kinds read');
  click('#note button');
  await until(() => ns() === '1,0,0', "note's action done");
  click('#memo button');
  const memo = await until(() => text('#memo .error'), "memo's refusal");
  click('#draft button');
  const draft = await until(() => text('#draft .error'), "draft's refusal");
  // The refused docs stay usable: the button is live and a second try is answered the same way.
  click('#memo button');
  click('#note button');
  await until(() => ns() === '2,0,0', "note's second action");
  const enabled = [...stage.querySelectorAll('button')].every((button) => !button.disabled);
  const ok = memo === 'denied: no handler allows memo.set' && draft === 'denied: no handler allows draft.set'
    && text('#note .error') === '' && text('#memo .error') === memo && enabled;
  return { ok, memo, draft, ns: ns(), enabled };
}
