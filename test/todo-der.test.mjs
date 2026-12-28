// @tt-exercises examples/todo/der.mjs
// A row can stay on screen while the next sandbox loads. Exercise its real
// change handler with the native checkbox already toggled.
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Store } from '../gad/store.mjs';
import { settled } from '../gad/track.mjs';
import { Server } from '../examples/todo/model/server.mjs';
import { Sandbox } from '../examples/todo/model/sandbox.mjs';
import { Todo } from '../examples/todo/model/todo.mjs';
import { TodoGroup } from '../examples/todo/model/todo_group.mjs';

class Element {
  checked = false;
  disabled = false;
  append(...children) { this.children = children; }
  replaceChildren(...children) { this.children = children; }
  setAttribute() {}
  removeAttribute() {}
  addEventListener(name, fn) { this[name] = fn; }
}

let View;
globalThis.HTMLElement = Element;
globalThis.customElements = { define(name, type) { View = type; } };
globalThis.document = { createElement: () => new Element() };
const { Filter } = await import('../examples/todo/der.mjs');

function row() {
  const view = new View();
  const store = new Store().register(Server, Sandbox, Todo, TodoGroup, Filter);
  view.store = store;
  const actions = [];
  view.act = (...args) => actions.push(args);
  const server = store.doc('server', 'main');
  const todo = store.doc('todo', 't1');
  store.apply(server, { data: { sandbox: 'first' } });
  store.apply(store.doc('sandbox', 'first'), { data: { todos: ['t1'] } });
  store.apply(todo, { data: { name: 'Buy milk', done: false } });
  store.set_facts(todo, { live: true, subscribed: true });
  const draw = () => view.item(todo).children[0];
  const input = draw();
  function toggle() {
    input.checked = true;
    input.change({ target: input });
  }
  return { view, store, server, todo, actions, draw, input, toggle };
}

it('keeps the original open-only checkbox in sync with the filter across reconnects', async (t) => {
  const { view, store } = row();
  view.connectedCallback();
  t.after(() => view.disconnectedCallback());
  const form = view.children[0];
  const checkbox = form.children[2].children[0];
  store.apply(view.filter, { data: { show: 'open' } });
  await settled();
  assert.equal(checkbox.checked, true);
  view.disconnectedCallback();
  store.apply(view.filter, { data: { show: 'all' } });
  view.connectedCallback();
  assert.equal(view.children[0], form);
  assert.equal(checkbox.checked, false);
});

function changed_row() {
  const { view, store, server, todo } = row();
  store.apply(todo, { patch: { done: true }, by: 'other' });
  const button = () => view.item(todo).children[2].children.at(-1);
  return { store, server, todo, button, shown: button() };
}

it('ignores Acknowledge while a replacement sandbox loads', () => {
  const { store, server, todo, shown } = changed_row();
  store.apply(server, { data: { sandbox: 'second' } });
  shown.click();
  assert.equal(todo.acknowledged, false);
});

it('ignores Acknowledge when the todo has left the current sandbox', () => {
  const { store, server, todo, shown } = changed_row();
  store.apply(server.sandbox, { data: { todos: [] } });
  shown.click();
  assert.equal(todo.acknowledged, false);
});

it('acknowledges only the change shown, even without a version number', () => {
  const { store, todo, button, shown } = changed_row();
  store.apply(todo, { patch: { name: 'Buy bread' }, by: 'other' });
  shown.click();
  assert.equal(todo.acknowledged, false);
  button().click();
  assert.equal(todo.acknowledged, true);
});

it('ignores Acknowledge when only the version has changed', () => {
  const { store, todo, shown } = changed_row();
  store.apply(todo, { version: { ver_base: 'a', ver_g: 2 }, by: 'other' });
  shown.click();
  assert.equal(todo.acknowledged, false);
});

it('ignores Remove when the sandbox no longer has a todo list', () => {
  const { view, store, server, todo, actions } = row();
  store.set_facts(server.sandbox, { live: true, subscribed: true });
  const remove = view.item(todo).children.at(-1);
  assert.equal(remove.disabled, false);
  for (const data of [{}, { todos: null }]) {
    store.apply(server.sandbox, { data });
    remove.click();
  }
  assert.deepEqual(actions, []);
});

it('disables a locked todo and restores a click that raced the lock', () => {
  const { store, todo, actions, draw, input, toggle } = row();
  assert.equal(input.disabled, false);
  store.set_facts(todo, { lock: { why: 'closing' } });
  assert.equal(draw().disabled, true);
  toggle();
  assert.equal(input.checked, false);
  assert.equal(input.disabled, true);
  assert.deepEqual(actions, []);
});

it('leaves the checkbox at the stored value until the change arrives', () => {
  const { todo, input, actions, toggle } = row();
  toggle();
  assert.deepEqual(actions, [[todo, 'set', { done: true }]]);
  assert.equal(input.checked, false);
});

it('ignores a retained row while a new sandbox loads', () => {
  const { store, server, actions, input, toggle } = row();
  store.apply(server, { data: { sandbox: 'second' } });
  toggle();
  assert.deepEqual(actions, []);
  assert.equal(input.checked, false);
});

it('ignores a retained row whose todo went away', () => {
  const { store, server, todo, actions, input, toggle } = row();
  store.apply(server, { data: { sandbox: 'second' } });
  store.apply(todo, { gone: true });
  toggle();
  assert.deepEqual(actions, []);
  assert.equal(input.checked, false);
});
