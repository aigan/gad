// Run the same reader scenarios on a small controlled clock in the ordinary suite and at
// the original size on the real event loop with npm run measure:large -- --verify.
import { performance } from 'node:perf_hooks';
import { setImmediate as nextTurn } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { run } from '../scripts/large-collection.mjs';

const measured = process.env.GUX_MEASURE_LARGE === '1';
const members = measured ? 1691 : 64;
const shape = { members, early: measured ? 1100 : 40, late_ms: 1500 };

async function exercise(t, answers, draw) {
  if (measured) {
    const result = await run({ ...shape, answers, draw });
    t.diagnostic(JSON.stringify(result));
    return result;
  }
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] });
  t.mock.method(performance, 'now', () => Date.now());
  // A timer turn delivers at most one per-turn answer. Yield between ticks so the
  // real promise continuations and draw flushes run before advancing again.
  let done = false;
  const result = run({ ...shape, answers, draw }).finally(() => { done = true; });
  for (let elapsed = 0; !done && elapsed < 5000; elapsed += 20) {
    t.mock.timers.tick(20);
    await nextTurn();
  }
  assert.ok(done, 'the reader drew every answer and released its hosts within five simulated seconds');
  return result;
}

function responsive(r) {
  assert.notEqual(r.all_data_drawn_ms, null, 'every member is drawn with data');
  assert.notEqual(r.last_answer_sent_ms, null, 'every member was answered');
  assert.notEqual(r.partial_rows_drawn_ms, null, 'some rows were drawn while other members were loading');
  assert.ok(r.partial_rows_drawn_ms < r.all_data_drawn_ms);
  assert.ok(r.all_data_drawn_ms - r.last_answer_sent_ms < 200, 'the last answer is drawn promptly');
  assert.ok(r.state_reads < 10 * members, `state reads follow the members (${r.state_reads})`);
  if (measured) assert.ok(r.longest_block_after_first_rows_ms < 500,
    `the event loop runs while members load (${r.longest_block_after_first_rows_ms} ms)`);
}

describe('a large collection loading', () => {
  it('shows partial rows while late members wait past the display delay', async (t) => {
    const r = await exercise(t, 'batched', 'flat');
    responsive(r);
    assert.equal(r.members_shown_loading, members - shape.early);
  });

  it('paces list draws across successive answers', async (t) => {
    const r = await exercise(t, 'per-turn', 'paced');
    responsive(r);
    assert.ok(r.list_draws < Math.min(100, members / 2), `list draws: ${r.list_draws}`);
  });

  it('draws a list of member hosts only when its membership changes', async (t) => {
    const r = await exercise(t, 'per-turn', 'cards');
    responsive(r);
    assert.ok(r.list_draws <= 5, `the list draws for its membership alone (${r.list_draws})`);
  });
});
