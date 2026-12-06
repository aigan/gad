// A doc that was refused or never found is a count in stats(), under its state. The source
// here holds one letter, has none with the key 'lost', and refuses to load 'sealed'.
import { Doc } from '../../../gad/doc.mjs';
import { Refusal } from '../../../gad/hub.mjs';
import { track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Letter extends Doc { static kind = 'letter'; }

export default function demo(stage) {
  stage.innerHTML = `
    <div class="row"><button data-key="lost">Read a letter the source does not have</button><button data-key="sealed">Read a letter the source refuses</button></div>
    <ul id="list"></ul>
    <p class="muted">stats().kinds.letter.states: <output id="states"></output></p>`;
  const world = make_world({
    kinds: [Letter],
    docs: [{ kind: 'letter', key: 'open', data: { text: 'Dear Ann' } }, { kind: 'letter', key: 'sealed', data: { text: 'Private' } }],
    // A source's load runs before a sub is answered; a rejection refuses the sub.
    source: { load: ({ key }) => (key === 'sealed' ? Promise.reject(new Refusal('denied', 'not yours to read')) : undefined) },
  });
  const { store } = world.tab('ann');
  const keys = store.local('letter', 'asked', { keys: ['open'] });   // page state: which letters the list reads

  // The list draws each letter's state. Nothing throws and nothing is logged for the two that fail.
  const list = stage.querySelector('#list');
  const view = track(list, () => {
    list.replaceChildren(...keys.data.keys.map((key) => {
      const letter = store.doc('letter', key);
      return Object.assign(document.createElement('li'), { id: key, textContent: `letter#${key}: ${letter.state}${letter.error ? ` (${letter.error.class}: ${letter.error.why})` : ''}` });
    }));
    stage.querySelector('#states').textContent = Object.entries(store.stats().kinds.letter?.states ?? {}).map(([state, n]) => `${state} ${n}`).join(', ');
  });

  for (const button of stage.querySelectorAll('button')) {
    button.onclick = () => store.apply(keys, { data: { keys: [...new Set([...keys.data.keys, button.dataset.key])] } });
  }
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  await until(() => text('#states') === 'normal 1', 'the first letter read');
  click('[data-key="lost"]');
  await until(() => text('#lost')?.includes('missing'), 'the missing letter');
  const one = text('#states');
  click('[data-key="sealed"]');
  await until(() => text('#sealed')?.includes('unavailable'), 'the refused letter');
  const saw = { one, two: text('#states'), lost: text('#lost'), sealed: text('#sealed') };
  const ok = one === 'normal 1, missing 1' && saw.two === 'normal 1, missing 1, unavailable 1' && saw.sealed.includes('denied: not yours to read');
  return { ok, ...saw };
}
