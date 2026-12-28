// <example-todo-der>: a sandbox's todos drawn in their derived groups (long and
// short names). The store is the element's `store` property, one per tab, and
// the element draws plain DOM through h(), with need() and row() from track.
// It also shows a local filter doc, each row's state, the acknowledgement of
// another agent's change, flux, and a failing value drawn in its row's place.
import { track, need, row } from '../../gad/track.mjs';
import { Doc, can_act } from '../../gad/doc.mjs';
import { h } from '../lib/h.mjs';

/** The element's own per-origin state: a local doc, never subscribed. */
export class Filter extends Doc { static kind = 'filter'; }

function has_todo(sandbox, todo) {
  return sandbox?.data?.todos?.includes(todo.key) ?? false;
}

// What the row shows of a change another agent made: doc_old beside doc_db.
function was(todo) {
  const { doc_old: old, data } = todo;
  if (todo.acknowledged || !old || !data) return;
  const server = todo.store.doc('server', 'main');
  const sandbox = server.sandbox;
  const version = todo.version;
  const what = old.name !== data.name ? `was "${old.name}"` : old.done !== data.done ? `was ${old.done ? 'done' : 'open'}` : 'changed';
  function acknowledge() {
    if (server.sandbox !== sandbox || !has_todo(sandbox, todo)) return;
    // A change can replace the data without supplying a version.
    if (todo.data === data && todo.version === version) todo.acknowledge();
  }
  return h('span', { class: 'was' }, what, ' ', h('button', { class: 'ack', onclick: acknowledge }, 'Acknowledge'));
}

function editing(todo) {
  const flux = Object.entries(todo.flux ?? {});
  if (flux.length) return h('span', { class: 'flux' }, flux.map(([field, { by }]) =>
    by === todo.store.agent ? `You’re editing ${field} in another tab.` : `✎ ${field} by ${by}`).join(', '));
}

class El extends HTMLElement {
  connectedCallback() {
    if (this.handle) return this.handle.connect();
    this.filter = this.store.local('filter', this.id || 'todo', { show: 'all' });
    this.input = h('input', { id: 'new_item', placeholder: 'New todo' });
    const open_only = h('input', { type: 'checkbox', class: 'open-only',
      onchange: (e) => this.store.apply(this.filter, { data: { show: e.target.checked ? 'open' : 'all' } }) });
    this.view = h('div', { class: 'view' }, h('p', {}, '…'));
    this.append(
      h('form', { onsubmit: (e) => { e.preventDefault(); this.add(); } }, this.input, h('button', {}, 'Add'),
        h('label', {}, open_only, ' open only')),
      this.view);
    this.handle = track(this, () => {
      open_only.checked = this.filter.data.show === 'open';
      this.view.replaceChildren(...this.draw());
    }, { name: `${this.id || 'todo'}:example-todo-der` });
  }

  disconnectedCallback() { this.handle.disconnect(); }

  draw() {
    const server = this.store.doc('server', 'main');
    const sandbox = server.sandbox;
    if (sandbox === null) return [h('p', {}, 'No sandbox')];
    if (sandbox === undefined) {
      // A deleted or unknown server or sandbox never gets data: say so. Otherwise it is on its way.
      const server_state = server.state;
      if (server_state === 'deleted' || server_state === 'missing') return [h('p', {}, `The server is ${server_state}`)];
      const [{ sandbox: key }] = need(server.data);
      const { state } = this.store.doc('sandbox', key);
      if (state === 'deleted' || state === 'missing') return [h('p', {}, `The sandbox is ${state}`)];
    }
    need(sandbox);
    // A group without data returns nothing, and replaceChildren would print "undefined".
    return sandbox.todo_groups.map((group) => this.group(group)).filter(Boolean);
  }

  group(group) {
    if (!group.data) return;
    const show = this.filter.data.show;
    const todos = group.data.todos.filter((todo) => show === 'all' || !todo.data.done);
    return h('section', { 'data-group': group.key },
      h('h2', {}, group.data.name),
      h('p', { class: 'percent' }, `${group.percent_done}% done`),
      h('ul', {}, todos.map((todo) => this.item(todo))));
  }

  item(todo) {
    return row(() => h('li', { 'data-key': todo.key, 'data-state': todo.shown_state },
      h('input', { type: 'checkbox', checked: todo.data.done, disabled: can_act(todo) !== '',
        onchange: (e) => this.toggle(todo, e.target) }),
      h('span', { class: 'name', done: todo.data.done }, todo.label),
      was(todo), editing(todo),
      h('button', { class: 'remove', disabled: can_act(this.store.doc('server', 'main').sandbox) !== '',
        onclick: () => this.remove_todo(todo) }, 'Remove')),
    (error) => h('li', { 'data-key': todo.key, class: 'failed' }, `${todo.id}: ${error.message}`));
  }

  // A drawn row may outlast its sandbox: while another loads, the old rows stay.
  toggle(todo, input) {
    const data = todo.data;
    // Undo the native toggle. Only a change to the doc should check the box.
    input.checked = data?.done ?? false;
    const sandbox = this.store.doc('server', 'main').sandbox;
    if (!data || !has_todo(sandbox, todo) || can_act(todo) !== '') {
      input.disabled = true;
      return;
    }
    this.act(todo, 'set', { done: !data.done });
  }

  remove_todo(todo) {
    const sandbox = this.store.doc('server', 'main').sandbox;
    if (has_todo(sandbox, todo) && can_act(sandbox) === '') this.act(sandbox, 'todo_remove', { todo: todo.key });
  }

  add() {
    const sandbox = this.store.doc('server', 'main').sandbox;
    if (!sandbox || !this.input.value || can_act(sandbox) !== '') return;
    this.act(sandbox, 'todo_add', { name: this.input.value });
    this.input.value = '';
  }

  // An action's failure is on the doc as its action error; the promise is only waited on here.
  act(doc, name, params) { return doc.action(name, params).catch((error) => console.warn(`${doc.id} ${name}:`, error)); }
}
customElements.define('example-todo-der', El);
