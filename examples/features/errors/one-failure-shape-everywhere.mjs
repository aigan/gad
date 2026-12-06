// Four places a failure can happen, and where the page's code finds each one afterwards:
// on the doc, on the action's promise, on the value that threw, and on the host's handle.
import { Doc } from '../../../gad/doc.mjs';
import { configure, row, track } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc {
  static kind = 'todo';
  static computed = {
    label() {
      const d = this.data;
      if (!d) return undefined;
      if (d.name.endsWith('!')) throw new Error('a name cannot end in !');
      return d.name;
    },
  };
}
class Pane extends Doc { static kind = 'pane'; }   // page state: what the buttons switched on

export default function demo(stage) {
  // A draw that throws is reported. The page has one reporter; this one hands the error to the host's demo.
  configure({ report: (error, handle) => handle.host.dispatchEvent(new CustomEvent('gad-report', { bubbles: true, detail: { error, handle } })) });
  stage.innerHTML = `
    <p><button id="load">Read a todo that does not exist</button><br>doc.error: <output id="load-saw">not asked</output></p>
    <p><button id="act">Run an action the source refuses</button><br>the promise rejected with: <output id="act-saw">not run</output></p>
    <p><button id="value">Rename Milk to Milk!</button><br>label: <output id="value-saw"></output></p>
    <p><button id="draw">Break this draw</button><br><output id="draw-saw"></output> · handle.error: <output id="handle-saw">null</output></p>`;
  const world = make_world({
    kinds: [Todo, Pane],
    docs: [{ kind: 'todo', key: 't1', data: { name: 'Milk' } }],
    authorize: { todo: ({ name }) => name !== 'archive' || 'only the owner may archive' },
  });
  const { store } = world.tab('ann');
  const pane = store.local('pane', 'page', { ghost: false, broken: false });
  const out = (id) => stage.querySelector(id);

  const views = [
    // 1. A load that fails: the doc has no data, and its error says why.
    track(out('#load-saw'), (el) => {
      if (!pane.data.ghost) return;
      const ghost = store.doc('todo', 'nope');
      void ghost.data;
      el.textContent = ghost.error ? JSON.stringify(ghost.error) : 'asking';
    }),
    // 3. A value that throws: row() catches it here, and the error names the value it came through.
    track(out('#value-saw'), (el) => {
      const todo = store.doc('todo', 't1');
      el.textContent = row(() => todo.label ?? '', (error) => `threw "${error.message}", through ${error.provenance.join(' → ')}`);
    }),
    // 4. A draw that throws: what was drawn stays, and the handle keeps the error.
    track(out('#draw-saw'), (el) => {
      if (pane.data.broken) throw new Error('this draw is broken');
      el.textContent = 'drawn';
    }),
  ];
  // The handle's error is not reactive, so the page reads it when the report of that draw arrives.
  out('#draw-saw').addEventListener('gad-report', () => { out('#handle-saw').textContent = views[2].error.message; });

  out('#load').onclick = () => store.apply(pane, { patch: { ghost: true } });
  // 2. A refused action: the promise rejects with {class, why, from}, and the doc carries the same.
  out('#act').onclick = () => store.doc('todo', 't1').action('archive').catch((refusal) => { out('#act-saw').textContent = JSON.stringify(refusal); });
  out('#value').onclick = () => store.doc('todo', 't1').action('set', { name: 'Milk!' });
  out('#draw').onclick = () => store.apply(pane, { patch: { broken: true } });

  return () => { for (const view of views) view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, until }) {
  await until(() => text('#value-saw') === 'Milk', 'the todo');
  const saw = {};
  click('#load');
  saw.load = await until(() => text('#load-saw').startsWith('{') && text('#load-saw'), 'the missing doc error');
  click('#act');
  saw.act = await until(() => text('#act-saw') !== 'not run' && text('#act-saw'), 'the rejection');
  click('#value');
  saw.value = await until(() => text('#value-saw').startsWith('threw') && text('#value-saw'), 'the failed value');
  click('#draw');
  saw.handle = await until(() => text('#handle-saw') !== 'null' && text('#handle-saw'), 'the draw error');
  saw.draw = `${text('#draw-saw')} [${stage.querySelector('#draw-saw').dataset.gadState}]`;
  saw.others = [stage.querySelector('#load-saw').dataset.gadState, stage.querySelector('#value-saw').dataset.gadState ?? ''];
  const ok = saw.load === '{"class":"not_found","why":"no todo nope"}'
    && saw.act === '{"class":"denied","why":"only the owner may archive","from":"action"}'
    && saw.value === 'threw "a name cannot end in !", through todo#t1.label'
    && saw.handle === 'this draw is broken' && saw.draw === 'drawn [error]'
    && saw.others.join() === 'error,';
  return { ok, ...saw };
}
