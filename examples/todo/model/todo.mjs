// Kind 'todo' (was a Dot labelled Example_Todo).
import {Doc} from '../../../gad/doc.mjs'

export class Todo extends Doc {
  static kind = 'todo'

  static computed = {
    long(){ return this.data && this.data.name.length > 10 },

    // Added for the demos, not in the lab's example: a value that fails for one todo (a name with
    // '!'), so failure per value has a subject. The row shows the error; its siblings draw.
    label(){
      if( !this.data ) return
      if( this.data.name.includes('!') ) throw new Error(`no label for "${this.data.name}"`)
      return this.data.name
    },
  }
}
