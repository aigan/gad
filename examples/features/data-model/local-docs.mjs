// Local docs. The same view is made twice. Each copy makes a `filter` doc of its own with
// store.local: no source feeds it, the store never subscribes it, and the kind's computed
// value works on it as on any doc. This demo has no hub at all.
import { Doc, can_act } from '../../../gad/doc.mjs';
import { Store } from '../../../gad/store.mjs';
import { track } from '../../../gad/track.mjs';

const TODOS = [{ name: 'Sow beans', done: true }, { name: 'Mend the fence', done: false }, { name: 'Order compost', done: false }];

class Filter extends Doc {
  static kind = 'filter';
  static computed = {
    shown() { return TODOS.filter((todo) => this.data.show === 'all' || todo.done === (this.data.show === 'done')); },
  };
}

export default function demo(stage) {
  stage.innerHTML = '<div class="tabs"></div><p class="muted">local docs in the store: <output id="locals"></output>, docs the store keeps by kind and key: <output id="docs"></output></p>';
  const store = new Store().register(Filter);

  const views = ['left', 'right'].map((name) => {
    const box = Object.assign(document.createElement('section'), { className: 'tab', id: name });
    box.innerHTML = `<h4>${name} copy</h4>
      <p class="row"><button>all</button><button>open</button><button>done</button></p>
      <ul></ul><p class="muted">filter: <output class="show"></output>, subscribed <output class="sub"></output>,
      can_act says "<output class="gate"></output>"</p>`;
    stage.querySelector('.tabs').append(box);
    // Both copies use the key 'view'. A local doc belongs to whoever made it, so they do not meet.
    const filter = store.local('filter', 'view', { show: 'all' });
    for (const button of box.querySelectorAll('button')) button.onclick = () => store.apply(filter, { patch: { show: button.textContent } });
    return track(box, () => {
      box.querySelector('ul').replaceChildren(...filter.shown.map((todo) => Object.assign(document.createElement('li'), { textContent: todo.name })));
      box.querySelector('.show').textContent = filter.data.show;
      box.querySelector('.sub').textContent = filter.subscribed;
      box.querySelector('.gate').textContent = can_act(filter);
    });
  });
  stage.querySelector('#locals').textContent = store.stats().locals;
  stage.querySelector('#docs').textContent = store.stats().docs;
  return () => { for (const view of views) view.disconnect(); };
}

export async function check(stage, { click, text, texts, until }) {
  const first = [texts('#left li').length, texts('#right li').length];
  click('#left button:nth-of-type(3)');
  await until(() => texts('#left li').join() === 'Sow beans', 'the left copy filtered');
  click('#right button:nth-of-type(2)');
  await until(() => texts('#right li').length === 2, 'the right copy filtered');
  const saw = { left: text('#left .show'), right: text('#right .show'), left_rows: texts('#left li'), right_rows: texts('#right li'),
    sub: texts('.sub').join(), gate: texts('.gate').join(), locals: text('#locals'), docs: text('#docs') };
  const ok = first.join() === '3,3' && saw.left === 'done' && saw.right === 'open' && saw.left_rows.join() === 'Sow beans'
    && saw.right_rows.join() === 'Mend the fence,Order compost' && saw.sub === 'false,false' && saw.gate === 'it has no source,it has no source'
    && saw.locals === '2' && saw.docs === '0';
  return { ok, first, ...saw };
}
