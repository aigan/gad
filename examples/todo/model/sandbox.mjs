// Kind 'sandbox', shared by the page and the hub (was public/model/dot/Sandbox.mjs).
import {Doc} from '../../../gad/doc.mjs'

export class Sandbox extends Doc {
  static kind = 'sandbox'

  // data.todos holds the todo keys (was the Outgoing EXAMPLE_TODO relation).
  // this.todos is the todo docs, or undefined while any of them is missing.
  static relations = {todos: {kind: 'todo', many: true}}

  static computed = {
    hello(){ return 'world' },

    // Was todo_groupsP with Der.box_by_key: the same two derived docs every time.
    todo_groups(){
      return ['long', 'short'].map(which => this.store.doc('todo_group', `${this.key}/${which}`))
    },
  }
}
