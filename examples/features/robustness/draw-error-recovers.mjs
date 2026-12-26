// A draw that throws does not end the host. What it read before the throw stays subscribed, the
// host is marked data-gad-state="error" and its handle keeps the error. The next change draws
// it again, and a draw that succeeds clears both.
import { Doc } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { configure, track, settled } from '../../../gad/track.mjs';

class Todo extends Doc { static kind = 'todo'; }

export default function demo(stage) {
  // configure() is for the whole page: the report becomes an event on the host that failed, so each demo hears only its own.
  configure({ report: (error, handle) => handle.host.dispatchEvent(new CustomEvent('gad-report', { detail: { error, handle } })) });
  stage.innerHTML = `
    <p class="value" id="line"></p>
    <p class="muted">handle.error: <output id="error"></output> · data-gad-state: "<output id="state"></output>" · draws: <output id="draws"></output></p>
    <div class="row"><label>Name <input id="name" value="xylophone" size="12"></label><button id="rename">Rename</button></div>
    <p class="muted">This draw throws for a name with an x in it.</p>`;
  const store = new Store().register(Todo);
  const todo = store.local('todo', 't1', { name: 'Sow carrots' });

  const line = stage.querySelector('#line');
  const view = track(line, () => {
    const { name } = todo.data;                       // read first: this is what brings the next draw
    if (name.includes('x')) throw new Error(`cannot draw "${name}"`);
    line.textContent = name;
  });
  const show = async () => {
    await settled();
    stage.querySelector('#error').textContent = view.error ? view.error.message : 'null';
    stage.querySelector('#state').textContent = line.dataset.gadState ?? '';
    stage.querySelector('#draws').textContent = view.draws;
  };
  show();
  stage.querySelector('#rename').onclick = () => { store.apply(todo, { patch: { name: stage.querySelector('#name').value } }); show(); };
  return () => view.disconnect();
}

export async function check(stage, { click, type, text, until }) {
  const now = () => `${text('#line')} | ${text('#error')} | ${text('#state')} | ${text('#draws')}`;
  await until(() => text('#draws') === '1', 'the first draw');
  const saw = { first: now() };
  click('#rename');
  await until(() => text('#draws') === '2', 'the failed draw');
  saw.broken = now();
  type('#name', 'Sow beans');
  click('#rename');
  await until(() => text('#draws') === '3', 'the next draw');
  saw.mended = now();
  const ok = saw.first === 'Sow carrots | null |  | 1' && saw.broken === 'Sow carrots | cannot draw "xylophone" | error | 2'
    && saw.mended === 'Sow beans | null |  | 3';
  return { ok, ...saw };
}
