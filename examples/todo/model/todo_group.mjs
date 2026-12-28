// Kind 'todo_group': a doc derived from another, with no source of its own. Its key is
// '<sandbox>/<long|short>'.
import {Doc} from '../../../gad/doc.mjs'

export class TodoGroup extends Doc {
  static kind = 'todo_group'

  static computed = {
    // A derived doc computes its data instead of receiving it.
    data(){
      const [sandbox, which] = this.key.split('/')
      const todos = this.store.doc('sandbox', sandbox).todos
      if( todos === undefined ) return           // loading
      if( !todos?.length ) return null           // the sandbox has none
      return {
        name: which === 'long' ? 'Long todos' : 'Short todos',
        todos: todos.filter(todo => todo.long === (which === 'long')),
      }
    },

    percent_done(){
      if( this.data === null ) return null
      const todos = this.data?.todos
      if( !todos ) return
      if( !todos.length ) return 100
      return Math.round(100 * todos.filter(todo => todo.data.done).length / todos.length)
    },
  }
}
