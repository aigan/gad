// The sandbox's actions, run by the hub (was lib/model/dot/Sandbox.mjs).
// One action is one transaction; its changes reach every page as one tx.
// `set` is the built-in action every kind has (it merges params into the doc's data), so no kind lists it here.
// Copied from the lab's todo-der/hub/sandbox.mjs; `tx.remove` takes a ref in gad/hub.mjs.
export const actions = {
  todo_add({name}, tx){
    const todo = tx.create('todo', {name, done: false})
    tx.set(this, {todos: [...this.data.todos, todo.key]})
  },

  todo_remove({todo}, tx){
    tx.set(this, {todos: this.data.todos.filter(key => key !== todo)})
    tx.remove({kind: 'todo', key: todo})
  },
}
