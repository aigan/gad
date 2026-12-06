// What console.log(doc) shows with Gad's formatter. Chrome draws the formatter's output in the
// console; this demo draws the same output in the page, since no code can turn the setting on.
import { Doc } from '../../../gad/doc.mjs';
import { formatter_doc } from '../../../gad/devtools.mjs';   // importing it registers the formatter
import { track, need } from '../../../gad/track.mjs';
import { make_world } from '../../lib/world.mjs';

class Todo extends Doc {
  static kind = 'todo';
  static computed = { label() { return this.data && `${this.data.done ? '☑' : '☐'} ${this.data.name}`; } };
}

// The formatter answers in JsonML: [tag, attributes, ...children]. An ['object', {object}] child
// is a value the console formats itself; here it is shown as JSON.
function as_dom(node) {
  if (!Array.isArray(node)) return String(node);
  const [tag, attributes, ...children] = node;
  if (tag === 'object') return JSON.stringify(attributes.object);
  const el = document.createElement(tag);
  if (attributes.style) el.style.cssText = attributes.style;
  el.append(...children.map(as_dom));
  return el;
}

export default function demo(stage) {
  stage.innerHTML = `
    <p>The page draws: <span id="t1"></span></p>
    <div class="row"><button data-key="t1">console.log(todo#t1)</button>
      <button data-key="t2">console.log(todo#t2), which nothing draws</button><button id="bo">Bo renames t1</button></div>
    <p id="header"></p><div id="body"></div>
    <p class="muted">this tab subscribes: <output id="subs"></output></p>`;
  const world = make_world({ kinds: [Todo], docs: [
    { kind: 'todo', key: 't1', data: { name: 'Buy milk', done: false } },
    { kind: 'todo', key: 't2', data: { name: 'Call mom', done: true } },
  ] });
  const ann = world.tab('ann');
  const view = track(stage.querySelector('#t1'), (host) => { [host.textContent] = need(ann.store.doc('todo', 't1').label); });

  for (const button of stage.querySelectorAll('[data-key]')) button.onclick = () => {
    const doc = ann.store.peek('todo', button.dataset.key);   // the doc as it is, without reading it
    console.log(doc);                                         // the real thing, in the DevTools console
    stage.querySelector('#header').replaceChildren(as_dom(formatter_doc.header(doc)));   // the one line
    stage.querySelector('#body').replaceChildren(as_dom(formatter_doc.body(doc)));       // opened
    stage.querySelector('#subs').textContent = [...ann.link.wants.keys()].join(', ');
  };
  stage.querySelector('#bo').onclick = () => world.source.commit([{ kind: 'todo', key: 't1', patch: { name: 'Buy bread' }, by: 'user:bo' }]);
  return () => { view.disconnect(); world.stop(); };
}

export async function check(stage, { click, text, texts, until }) {
  const table = () => Object.fromEntries([...stage.querySelectorAll('#body tr')].map((tr) => [tr.cells[0].textContent, tr.cells[1].textContent]));
  await until(() => text('#t1') === '☐ Buy milk', 'the todo drawn');
  click('[data-key=t1]');
  const drawn = { header: text('#header'), rows: table() };
  click('#bo');
  await until(() => text('#t1') === '☐ Buy bread', "bo's rename drawn");
  click('[data-key=t1]');
  const changed = { header: text('#header'), rows: table() };
  click('[data-key=t2]');
  const unread = { header: text('#header'), rows: table(), subs: text('#subs') };
  const ok = drawn.header === 'todo#t1 normal' && drawn.rows.doc_db === '{"name":"Buy milk","done":false}'
    && drawn.rows.label === '☐ Buy milk' && drawn.rows.live === 'true' && !('doc_old' in drawn.rows)
    && changed.header === 'todo#t1 changed' && changed.rows.doc_old === '{"name":"Buy milk","done":false}'
    && unread.header === 'todo#t2 initiating' && unread.rows.doc_db === '...' && unread.subs === 'todo/t1';
  return { ok, drawn, changed, unread, names: texts('#body td:first-child') };
}
