// Kind 'server': the page's entry doc. data.sandbox holds the sandbox key; this.sandbox is the sandbox doc.
import {Doc} from '../../../gad/doc.mjs'

export class Server extends Doc {
  static kind = 'server'
  static relations = {sandbox: {kind: 'sandbox'}}
}
