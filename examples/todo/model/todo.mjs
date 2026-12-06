// Kind 'todo': one todo, its name and whether it is done.
import {Doc} from '../../../gad/doc.mjs'

export class Todo extends Doc {
  static kind = 'todo'

  static computed = {
    long(){ return this.data && this.data.name.length > 10 },

    // A value that fails for one todo (a name with '!'), so the demos can show a failure that
    // stays with its value. The row shows the error; its siblings draw.
    label(){
      if( !this.data ) return
      if( this.data.name.includes('!') ) throw new Error(`no label for "${this.data.name}"`)
      return this.data.name
    },
  }
}
