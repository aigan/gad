// The todo's actions, run by the hub. The demo supplies the set of held keys
// and the current release promise, which it replaces after each release.
// The example is open to every actor.
export const authorize = () => true;

export function make_actions({ held, wait_for_release }) {
  return {
    // The built-in set, named here only so its runs are counted.
    set(params, tx) { tx.set(this, params); },

    // Mark the todo done once the demo releases the action.
    async hold(_, tx) {
      held.add(this.key);
      await wait_for_release();
      held.delete(this.key);
      tx.set(this, { done: true });
      return 'held and done';
    },
  };
}
