// Kind 'todo_list': a collection of todos, the example of the tentative way to add (list.mjs,
// guide/13-tentative-rows.html). The sandbox keeps its todos as a key list and adds the normal
// way; this list's members are pointers the hub pushes, so a reader's own addition is a row at once.
import { Collection } from '../../../gad/collection.mjs';

export class TodoList extends Collection {
  static kind = 'todo_list';
}
