// The todo list's actions, run by the hub: the tentative way to add.
// `todo_new` reserves a todo for the page that asks: a doc of the real kind with its permanent
// key, which only that page is sent. It changes nothing, so it is safe to send again.
// `todo_add` creates the todo under the key the page was given and lists it, in one transaction.
// The list is open to every actor: a source runs an action only when the handler of the
// doc's kind answers true (gad/hub.mjs).
export const authorize = () => true;

export const actions = {
  todo_new(_, tx) {
    return tx.tentative('todo', { name: '', done: false });
  },

  todo_add({ todo, name }, tx) {
    tx.create('todo', { name, done: false }, todo);
    tx.members(this, [...this.members, { kind: 'todo', key: todo }]);
  },
};
