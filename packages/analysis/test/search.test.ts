import { describe, expect, it } from 'vitest';
import { searchTrial } from '../src/index';
import { FIXTURES, load } from './helpers';

describe('searchTrial', () => {
  const trial = load(FIXTURES.codexFail);

  it('finds text in messages, reasoning, arguments and output, with the original step id', () => {
    const hits = searchTrial(trial, 'calc.py');
    expect(hits.map((h) => [h.stepId, h.actionId, h.field])).toEqual([
      [2, undefined, 'text'],
      [3, 'call_ls', 'output'],
      [3, 'call_cat', 'arguments'],
      [4, 'call_grep', 'arguments'],
      [6, 'call_patch1', 'arguments'],
      [6, 'call_patch1', 'output'],
    ]);
    // 40 characters either side of the first occurrence (the one inside "test_calc.py").
    expect(hits[0]?.snippet).toBe('The test in /app/test_calc.py fails. Fix /app/calc.py so that it pass…');
    expect(hits[0]?.matchCount).toBe(2);
    expect(searchTrial(trial, 'before changing')).toEqual([{ stepId: 3, field: 'reasoning', snippet: 'Inspect the files before changing anything.', matchCount: 1 }]);
  });

  it('ignores case unless asked not to', () => {
    expect(searchTrial(trial, 'FAILED IN').map((h) => h.stepId)).toEqual([5]);
    expect(searchTrial(trial, 'FAILED IN', { caseSensitive: true })).toEqual([]);
    expect(searchTrial(trial, 'FAILURES', { caseSensitive: true }).map((h) => [h.stepId, h.field])).toEqual([[5, 'output']]);
  });

  it('searches argument values across lines, and puts the snippet on one line', () => {
    const hits = searchTrial(trial, 'fixed add');
    expect(hits).toEqual([{ stepId: 8, actionId: 'call_notes', field: 'arguments', snippet: "cmd: cat > /app/notes.txt <<'EOF' fixed add EOF workdir: /app", matchCount: 1 }]);
  });

  it('stops at the limit, and returns nothing for an empty query or no match', () => {
    expect(searchTrial(trial, 'a', { limit: 3 })).toHaveLength(3);
    expect(searchTrial(trial, '')).toEqual([]);
    expect(searchTrial(trial, 'no such text anywhere')).toEqual([]);
  });

  it('searches output that belongs to a step and not to one action', () => {
    const hits = searchTrial(load(FIXTURES.terminus), 'cat /app/hello.txt');
    expect(hits.map((h) => [h.stepId, h.actionId, h.field])).toEqual([
      [3, 'call_1_2', 'arguments'],
      [3, undefined, 'output'],
    ]);
  });

  it('searches v2.0 steps and actions', () => {
    const v2 = load(FIXTURES.v2Canonical);
    expect(searchTrial(v2, 'helo').map((h) => [h.stepId, h.actionId, h.field])).toEqual([
      [2, 'a2', 'output'],
      [5, 'a5', 'arguments'],
    ]);
    expect(searchTrial(v2, 'look around').map((h) => [h.stepId, h.field])).toEqual([[2, 'reasoning']]);
  });
});
