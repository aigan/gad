// An actor for every connection. Two tabs connect as two actors. The hub tells each tab its
// actor in welcome, hands the actor to the source's authorize handler with every action, and
// marks each change with the actor that made it.
import { Doc } from '../../../gad/doc.mjs';
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage) {
  stage.innerHTML = '<div class="tabs"></div>';
  const world = make_world({
    kinds: [Todo],
    docs: [{ kind: 'todo', key: 't1', data: { name: 'Buy milk' } }],
    actions: { todo: { rename({ name }, tx) { tx.set(this, { name }); }, archive() {} } },
    // The source decides by actor: anyone may rename, only ann may archive.
    authorize: { todo: ({ actor, name }) => name === 'rename' || actor === 'user:ann' || `${actor} may not ${name}` },
  });

  const views = [['ann', 'Oat milk'], ['bo', 'Soy milk']].map(([name, new_name]) => {
    const tab = world.tab(name); // connects as the actor user:<name>
    const host = Object.assign(document.createElement('section'), { className: 'tab', id: name });
    host.innerHTML = `<h4>${name}</h4>
      <p class="muted">link.actor: <output class="actor">none yet</output></p>
      <p><span class="name"></span> <em class="was"></em></p>
      <p class="row"><button class="rename">Rename to ${new_name}</button><button class="archive">Archive</button></p>
      <p class="muted">archive: <output class="answer">not tried</output></p>`;
    stage.querySelector('.tabs').append(host);
    const todo = () => tab.store.doc('todo', 't1');
    host.querySelector('.rename').onclick = () => todo().action('rename', { name: new_name });
    // A refused action rejects with a plain {class, why} object.
    host.querySelector('.archive').onclick = () => todo().action('archive')
      .then(() => 'allowed', (refusal) => `${refusal.class}: ${refusal.why}`)
      .then((answer) => { host.querySelector('.answer').textContent = answer; });
    return track(host, () => {
      // link.actor is a plain property; reading store.net.link is what runs this draw at welcome.
      if (tab.store.net.link === 'up') host.querySelector('.actor').textContent = tab.link.actor;
      const [data] = need(todo().data);
      host.querySelector('.name').textContent = data.name;
      // A change by another actor leaves the doc `changed`, with what this tab last accepted in doc_old.
      host.querySelector('.was').textContent = todo().state === 'changed' ? `changed, was ${todo().doc_old.name}` : '';
    });
  });
  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  await until(() => text('#ann .actor') === 'user:ann' && text('#bo .actor') === 'user:bo' && text('#bo .name') === 'Buy milk', 'both tabs welcomed');
  click('#ann .rename');
  await until(() => text('#bo .was') === 'changed, was Buy milk' && text('#ann .name') === 'Oat milk', 'the rename in both tabs');
  const own = text('#ann .was');
  click('#ann .archive');
  click('#bo .archive');
  await until(() => text('#ann .answer') !== 'not tried' && text('#bo .answer') !== 'not tried', 'both answers');
  const saw = { own, bo_name: text('#bo .name'), ann: text('#ann .answer'), bo: text('#bo .answer') };
  return { ok: own === '' && saw.bo_name === 'Oat milk' && saw.ann === 'allowed' && saw.bo === 'denied: user:bo may not archive', ...saw };
}
