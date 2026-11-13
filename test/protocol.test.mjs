// Replays every wire-protocol fixture (protocol/fixtures/) through the JS
// reference replayer; test/test_protocol.py replays the same files in Python.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { compare, load_fixtures, merge_patch, replay } from '../protocol/replay.mjs';

const fixtures = load_fixtures();

describe('wire protocol fixtures', () => {
  it('exist for every message, each fault of the matrix and the violations', () => {
    const names = fixtures.map((f) => f.name).join(' ');
    for (const part of ['dropped-tx', 'reordered-same-owner', 'reordered-across-owners', 'duplicate-ver-g',
      'ver-base-change', 'hub-restart', 'old-ver-base-cache', 'violation-']) assert.match(names, new RegExp(part));
    const types = new Set(fixtures.flatMap((f) => f.steps.filter((s) => s.msg).map((s) => s.msg.type)));
    for (const t of ['welcome', 'sub', 'unsub', 'ready', 'nosub', 'method', 'result', 'tx', 'flux', 'unflux',
      'viewed', 'leaving', 'offline']) assert.ok(types.has(t), `no fixture sends ${t}`);
  });

  for (const f of fixtures) {
    it(`${f.name}: ${f.about}`, () => assert.deepEqual(compare(f.expect, replay(f)), []));
  }
});

describe('merge_patch', () => {
  it('merges objects, deletes on null, replaces arrays, and shares untouched subtrees', () => {
    const keep = { deep: [1] };
    const base = { a: 1, b: { c: 2, d: 3 }, keep };
    const out = merge_patch(base, { a: null, b: { c: 5 }, e: [1, 2] });
    assert.deepEqual(out, { b: { c: 5, d: 3 }, keep, e: [1, 2] });
    assert.equal(out.keep, keep);
    assert.deepEqual(base, { a: 1, b: { c: 2, d: 3 }, keep }, 'the target is not changed');
  });
});
