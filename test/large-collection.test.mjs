// A reader of a large collection keeps responding as its members load: the kept case
// scripts/large-collection.mjs at the reported size, 1691 members of which 591 wait past the one
// delay, with answers in two batches and with one answer per macrotask. Node evidence only.
// Before the per-doc state step, the batched case blocked the event loop for 10–12 s and read a
// member's shown state about a million times.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { run } from '../scripts/large-collection.mjs';

const MEMBERS = 1691;
const shape = { members: MEMBERS, early: 1100, late_ms: 1500 };

function responsive(r) {
  assert.ok(r.all_data_drawn_ms !== null, 'every member is drawn with data');
  assert.ok(r.longest_block_after_first_rows_ms < 500,
    `the event loop runs while members load (${r.longest_block_after_first_rows_ms} ms)`);
  assert.ok(r.all_data_drawn_ms - r.last_answer_sent_ms < 200, 'the last answer is drawn at once');
  assert.ok(r.partial_rows_drawn_ms < r.all_data_drawn_ms, 'rows show before every member has come');
  assert.ok(r.state_reads < 10 * MEMBERS, `state reads follow the members (${r.state_reads})`);
}

describe('a large collection loading', { concurrency: false }, () => {
  it('stays responsive while 591 members pass the one delay before their batch comes', async () => {
    const r = await run({ ...shape, answers: 'batched', draw: 'flat' });
    responsive(r);
  });

  it('draws a paced list a few dozen times for answers that come one per macrotask', async () => {
    const r = await run({ ...shape, answers: 'per-turn', draw: 'paced' });
    responsive(r);
    assert.ok(r.list_draws < 100, `not one whole-list draw per answer (${r.list_draws})`);
  });

  it('draws a list of member hosts only when its membership changes', async () => {
    const r = await run({ ...shape, answers: 'per-turn', draw: 'cards' });
    responsive(r);
    assert.ok(r.list_draws <= 5, `the list draws for its membership alone (${r.list_draws})`);
  });
});
