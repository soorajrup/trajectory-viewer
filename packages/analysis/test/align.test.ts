import { describe, expect, it } from 'vitest';
import { actionKey, alignTrials, flattenActions, readTrajectory } from '../src/index';
import { FIXTURES, claudeTrial, codexTrial, load, patch, sh } from './helpers';

describe('alignTrials', () => {
  it('matches the common prefix over actions, including both actions of a multi-action step', () => {
    const a = load(FIXTURES.codexFail);
    const b = load(FIXTURES.codexOther);
    const alignment = alignTrials(a, b);
    // Trial A has a system step that B does not, so the same actions sit at different step ids.
    expect(alignment.matched.map((m) => [m.a.actionId, m.a.stepId, m.b.stepId])).toEqual([
      ['call_ls', 3, 2],
      ['call_cat', 3, 2],
      ['call_grep', 4, 3],
      ['call_test1', 5, 4],
      ['call_patch1', 6, 5],
    ]);
    expect(alignment.matched[0]?.a.key).toBe('shell:ls /app');
    expect(alignment.matched[0]?.a.label).toBe('$ ls /app');
    expect(alignment.emptyPrefix).toBe(false);
  });

  it('flags two writes to the same path whose content differs, and still matches them', () => {
    const alignment = alignTrials(load(FIXTURES.codexFail), load(FIXTURES.codexOther));
    expect(alignment.matched.map((m) => m.sameFileDifferentContent)).toEqual([false, false, false, false, true]);
    expect(alignment.matched[4]?.a.key).toBe('file_write:/app/calc.py');
    expect(alignment.matched[4]?.b.key).toBe('file_write:/app/calc.py');
    // The same trial against itself: same content, nothing flagged.
    const self = alignTrials(load(FIXTURES.codexFail), load(FIXTURES.codexFail));
    expect(self.matched.every((m) => !m.sameFileDifferentContent)).toBe(true);
  });

  it('reports the divergence with each trial\'s own step id and does not align after it', () => {
    const alignment = alignTrials(load(FIXTURES.codexFail), load(FIXTURES.codexOther));
    expect(alignment.divergence?.a).toMatchObject({ stepId: 7, actionId: 'call_patch2', key: 'file_write:/app/missing.py' });
    expect(alignment.divergence?.b).toMatchObject({ stepId: 6, actionId: 'call_notes' });
    expect(alignment.tailA.map((r) => [r.stepId, r.actionId])).toEqual([
      [7, 'call_patch2'],
      [8, 'call_notes'],
      [9, 'call_sed'],
      [10, 'call_test2'],
    ]);
    expect(alignment.tailB.map((r) => [r.stepId, r.actionId])).toEqual([
      [6, 'call_notes'],
      [7, 'call_test2'],
    ]);
  });

  it('cross-links the tails only where both write the same path or run the identical command', () => {
    const alignment = alignTrials(load(FIXTURES.codexFail), load(FIXTURES.codexOther));
    expect(alignment.crossLinks.map((link) => [link.a.stepId, link.a.actionId, link.b.stepId, link.b.actionId])).toEqual([
      [8, 'call_notes', 6, 'call_notes'], // both write /app/notes.txt, with different text
      [10, 'call_test2', 7, 'call_test2'], // the same command, whitespace aside
    ]);
  });

  it('says so when the trials differ from the first action, and still cross-links', () => {
    const a = codexTrial([sh('ls', 0), sh('pytest -q', 1), sh("cat > /app/x.txt <<'EOF'\n1\nEOF", 0), sh('pytest -q', 0)]);
    const b = claudeTrial([
      { name: 'Read', args: { file_path: '/app/x.txt' }, content: 'x' },
      { name: 'Write', args: { file_path: '/app/x.txt', content: '2\n' }, isError: false },
      { name: 'Bash', args: { command: 'pytest   -q' }, content: 'ok', isError: false },
    ]);
    const alignment = alignTrials(a, b);
    expect(alignment.emptyPrefix).toBe(true);
    expect(alignment.matched).toEqual([]);
    expect(alignment.divergence?.a?.stepId).toBe(2);
    expect(alignment.divergence?.b?.stepId).toBe(2);
    expect(alignment.tailA).toHaveLength(4);
    expect(alignment.tailB).toHaveLength(3);
    // First occurrence each: A's first `pytest -q` (step 3), not its second (step 5).
    expect(alignment.crossLinks.map((link) => [link.a.stepId, link.b.stepId])).toEqual([
      [4, 3],
      [3, 4],
    ]);
  });

  it('has no divergence when the action sequences are the same, and one side only when a trial just stops', () => {
    const full = codexTrial([sh('ls', 0), sh('make', 0), sh('make test', 0)]);
    const same = codexTrial([[sh('ls', 0), sh('make', 0)], sh('make  test', 1)]);
    const whole = alignTrials(full, same);
    expect(whole.matched).toHaveLength(3);
    expect(whole.divergence).toBeUndefined();
    expect(whole.tailA).toEqual([]);
    expect(whole.tailB).toEqual([]);
    expect(whole.crossLinks).toEqual([]);
    // Steps group actions differently in the two trials; step ids are each trial's own.
    expect(whole.matched.map((m) => [m.a.stepId, m.b.stepId])).toEqual([
      [2, 2],
      [3, 2],
      [4, 3],
    ]);

    const short = codexTrial([sh('ls', 0)]);
    const stopped = alignTrials(full, short);
    expect(stopped.matched).toHaveLength(1);
    expect(stopped.divergence?.a?.stepId).toBe(3);
    expect(stopped.divergence?.b).toBeUndefined();
    expect(stopped.tailB).toEqual([]);
    expect(stopped.emptyPrefix).toBe(false);
  });

  it('handles trials with no actions', () => {
    const empty = readTrajectory({ schema_version: 'ATIF-v1.8', agent: { name: 'x', version: '1' }, steps: [{ step_id: 1, source: 'user', message: 'hi' }] });
    const both = alignTrials(empty, empty);
    expect(both).toEqual({ matched: [], tailA: [], tailB: [], crossLinks: [], emptyPrefix: false });
    const one = alignTrials(empty, codexTrial([sh('ls', 0)]));
    expect(one.emptyPrefix).toBe(true);
    expect(one.divergence?.a).toBeUndefined();
    expect(one.divergence?.b?.stepId).toBe(2);
  });
});

describe('actionKey', () => {
  it('is the kind plus a target: command, path, or tool name with its arguments', () => {
    const trial = claudeTrial([
      { name: 'Bash', args: { command: '  cd /app   &&\n  make ' }, content: '' },
      { name: 'Read', args: { file_path: '/app/./a.py' }, content: '' },
      { name: 'Write', args: { file_path: '/app/a.py', content: 'one' }, content: '' },
      { name: 'Edit', args: { file_path: '/app/a.py', old_string: 'one', new_string: 'two' }, content: '' },
      { name: 'Grep', args: { pattern: 'TODO', path: '/app' }, content: '' },
      { name: 'Task', args: { prompt: 'check it' }, content: '' },
      { name: 'WebFetch', args: { url: 'https://example.com' }, content: '' },
    ]);
    expect(flattenActions(trial).map(actionKey)).toEqual([
      'shell:cd /app && make',
      'file_read:/app/a.py',
      'file_write:/app/a.py',
      'file_write:/app/a.py',
      'file_search:Grep:{"path":"/app","pattern":"TODO"}',
      'subagent:Task:{"prompt":"check it"}',
      'other:WebFetch:{"url":"https://example.com"}',
    ]);
  });

  it('does not call two uses of one tool the same action when their arguments differ', () => {
    const a = claudeTrial([
      { name: 'WebSearch', args: { query: 'python sort stability' }, content: '' },
      { name: 'Task', args: { prompt: 'check the tests' }, content: '' },
    ]);
    const b = claudeTrial([
      { name: 'WebSearch', args: { query: 'rust borrow checker' }, content: '' },
      { name: 'Task', args: { prompt: 'check the tests' }, content: '' },
    ]);
    const result = alignTrials(a, b);
    expect(result.emptyPrefix).toBe(true);
    expect(result.matched).toEqual([]);
    expect(result.divergence?.a?.label).toContain('python sort stability');
    expect(result.divergence?.b?.label).toContain('rust borrow checker');
    // The same tool with the same arguments does match.
    expect(alignTrials(a, a).divergence).toBeUndefined();
    expect(alignTrials(a, a).matched).toHaveLength(2);
  });

  it('keys a patch by every path it writes, and v2.0 canonical file actions by their path', () => {
    const codex = codexTrial([patch('*** Begin Patch\n*** Add File: b.txt\n+b\n*** Add File: a.txt\n+a\n*** End Patch')]);
    expect(flattenActions(codex).map(actionKey)).toEqual(['file_write:b.txt,a.txt']);
    const v2 = load(FIXTURES.v2Canonical);
    expect(flattenActions(v2).map(actionKey)).toEqual([
      'shell:ls /workspace',
      'file_read:/workspace/app.py',
      'shell:grep -n TODO /workspace/app.py',
      'shell:cd /workspace && pytest -q',
      'file_write:/workspace/app.py',
      'file_write:/workspace/README.md',
      'file_write:/workspace/app.py',
      'file_move:/workspace/legacy.py',
      'file_delete:/workspace/tmp.log',
      'file_write:/workspace/legacy.py',
      'subagent:Task:{"prompt":"Review the greet() fix.","subagent_type":"reviewer"}',
      'shell:cd /workspace && pytest -q',
    ]);
  });
});
