import { describe, expect, it } from 'vitest';
import { ReadError, flattenActions, readTrajectory } from '../src/index';
import { FIXTURES, actionById, claudeDoc, codexDoc, fixtureText, load, v2Text } from './helpers';

/** What each fixture must read as: format, agent, the original step ids, and the action count of every step. */
const EXPECTED = [
  { file: FIXTURES.codexFail, major: 1, version: 'ATIF-v1.7', agent: 'codex', stepIds: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], actionsPerStep: [0, 0, 2, 1, 1, 1, 1, 1, 1, 1, 0] },
  { file: FIXTURES.codexOther, major: 1, version: 'ATIF-v1.7', agent: 'codex', stepIds: [1, 2, 3, 4, 5, 6, 7, 8], actionsPerStep: [0, 2, 1, 1, 1, 1, 1, 0] },
  { file: FIXTURES.codexUnavailable, major: 1, version: 'ATIF-v1.7', agent: 'codex', stepIds: [1, 2, 3, 4, 5], actionsPerStep: [0, 1, 1, 1, 0] },
  { file: FIXTURES.claudeFail, major: 1, version: 'ATIF-v1.7', agent: 'claude-code', stepIds: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], actionsPerStep: [0, 2, 1, 1, 1, 1, 1, 1, 1, 0] },
  { file: FIXTURES.claudeUnavailable, major: 1, version: 'ATIF-v1.7', agent: 'claude-code', stepIds: [1, 2, 3, 4, 5], actionsPerStep: [0, 1, 1, 1, 0] },
  { file: FIXTURES.terminus, major: 1, version: 'ATIF-v1.8', agent: 'terminus-2', stepIds: [1, 2, 3, 4, 5], actionsPerStep: [0, 1, 2, 1, 1] },
  { file: FIXTURES.v2Reference, major: 2, version: 'ATIF-v2.0', agent: 'claude-code', stepIds: [1, 2, 3], actionsPerStep: [0, 1, 0] },
  { file: FIXTURES.v2Canonical, major: 2, version: 'ATIF-v2.0', agent: 'acme-agent', stepIds: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], actionsPerStep: [0, 2, 1, 1, 2, 1, 2, 1, 1, 1, 0] },
] as const;

describe('readTrajectory on every fixture', () => {
  for (const expected of EXPECTED) {
    it(`reads ${expected.file}`, () => {
      const trial = load(expected.file);
      expect(trial.format).toEqual({ major: expected.major, version: expected.version });
      expect(trial.agent.name).toBe(expected.agent);
      expect(trial.steps.map((s) => s.stepId)).toEqual([...expected.stepIds]);
      expect(trial.steps.map((s) => s.index)).toEqual(expected.stepIds.map((_id, i) => i));
      expect(trial.steps.map((s) => s.actions.length)).toEqual([...expected.actionsPerStep]);
      // Every action knows its own step and position, and ids are unique within the trial.
      const actions = flattenActions(trial);
      expect(actions.length).toBe(expected.actionsPerStep.reduce((sum: number, n) => sum + n, 0));
      for (const step of trial.steps) {
        step.actions.forEach((action, ordinal) => {
          expect(action.stepId).toBe(step.stepId);
          expect(action.ordinal).toBe(ordinal);
        });
      }
      expect(new Set(actions.map((a) => a.id)).size).toBe(actions.length);
    });
  }
});

describe('ATIF v1 reader', () => {
  it('joins tool calls to observation results by call id', () => {
    const trial = load(FIXTURES.codexFail);
    const step3 = trial.steps[2];
    expect(step3?.text).toBe("I'll look at the repository first.");
    expect(step3?.reasoning).toBe('Inspect the files before changing anything.');
    expect(step3?.actions.map((a) => a.id)).toEqual(['call_ls', 'call_cat']);
    expect(actionById(trial, 'call_ls').outputText).toContain('calc.py\ntest_calc.py');
    expect(actionById(trial, 'call_cat').outputText).toContain('return a - b');
    expect(actionById(trial, 'call_ls').shell).toEqual({ command: 'ls /app', cwd: '/app' });
    expect(trial.agent).toEqual({ name: 'codex', version: '0.63.0', model: 'gpt-5.2-codex' });
    expect(trial.steps[0]?.source).toBe('system');
    expect(trial.steps[1]?.source).toBe('user');
    expect(trial.steps[2]?.timestamp).toBe('2026-12-20T10:00:03.000Z');
  });

  it('keeps an observation with no call id as detached output, not as an action', () => {
    const trial = load(FIXTURES.terminus);
    const batch = trial.steps[2];
    expect(batch?.actions.map((a) => a.name)).toEqual(['bash_command', 'bash_command']);
    expect(batch?.actions.every((a) => a.outputText === '')).toBe(true);
    expect(batch?.detachedOutput).toContain('root@box:/app# cat /app/hello.txt\nhello');
    // A single command is tied to its screen output by call id.
    expect(trial.steps[1]?.actions[0]?.outputText).toContain('total 8');
    expect(trial.steps[1]?.detachedOutput).toBe('');
  });

  it('reads a one-line (minified) v1 document and a parsed object the same way', () => {
    const text = fixtureText(FIXTURES.claudeFail);
    const fromPretty = readTrajectory(text);
    const fromMinified = readTrajectory(JSON.stringify(JSON.parse(text)));
    const fromObject = readTrajectory(JSON.parse(text) as object);
    expect(fromMinified).toEqual(fromPretty);
    expect(fromObject).toEqual(fromPretty);
  });

  it('never renumbers steps, even when the file numbers them unusually', () => {
    const doc = codexDoc([{ args: { cmd: 'ls' }, exit: 0 }]) as { steps: { step_id: number }[] };
    (doc.steps[0] as { step_id: number }).step_id = 40;
    (doc.steps[1] as { step_id: number }).step_id = 57;
    const trial = readTrajectory(doc);
    expect(trial.steps.map((s) => s.stepId)).toEqual([40, 57]);
    expect(trial.steps[1]?.actions[0]?.stepId).toBe(57);
  });

  it('gives an action a step-and-ordinal id when the call has none, and keeps reused ids unique', () => {
    const trial = readTrajectory({
      schema_version: 'ATIF-v1.4',
      agent: { name: 'some-agent', version: '1' },
      steps: [
        { step_id: 1, source: 'agent', message: '', tool_calls: [{ function_name: 'bash', arguments: { command: 'ls' } }] },
        { step_id: 2, source: 'agent', message: '', tool_calls: [{ tool_call_id: 'c', function_name: 'bash', arguments: { command: 'pwd' } }] },
        { step_id: 3, source: 'agent', message: '', tool_calls: [{ tool_call_id: 'c', function_name: 'bash', arguments: { command: 'id' } }] },
      ],
    });
    expect(flattenActions(trial).map((a) => a.id)).toEqual(['1:0', 'c', '3:c']);
    expect(trial.format.version).toBe('ATIF-v1.4');
  });

  it('reads message and observation content given as parts', () => {
    const trial = readTrajectory({
      schema_version: 'ATIF-v1.8',
      agent: { name: 'some-agent', version: '1' },
      steps: [
        {
          step_id: 1,
          source: 'agent',
          message: [{ type: 'text', text: 'see image' }, { type: 'image', source: { media_type: 'image/png', path: 'a.png' } }],
          tool_calls: [{ tool_call_id: 'c1', function_name: 'screenshot', arguments: {} }],
          observation: { results: [{ source_call_id: 'c1', content: [{ type: 'text', text: 'saved' }, { type: 'image', source: { media_type: 'image/png', path: 'b.png' } }] }] },
        },
      ],
    });
    expect(trial.steps[0]?.text).toBe('see image');
    expect(trial.steps[0]?.actions[0]?.outputText).toBe('saved');
    expect(trial.steps[0]?.actions[0]?.kind).toBe('other');
  });

  it('reads embedded subagent trajectories and the step that started each', () => {
    const trial = readTrajectory({
      schema_version: 'ATIF-v1.7',
      trajectory_id: 'root',
      agent: { name: 'codex', version: '1' },
      steps: [
        { step_id: 1, source: 'user', message: 'go' },
        {
          step_id: 2,
          source: 'agent',
          message: '',
          tool_calls: [{ tool_call_id: 'spawn1', function_name: 'spawn_agent', arguments: { task_name: 'child' } }],
          observation: { results: [{ source_call_id: 'spawn1', content: '{"task_name":"child"}', subagent_trajectory_ref: [{ trajectory_id: 'child-1', session_id: 'root' }] }] },
        },
      ],
      subagent_trajectories: [
        { schema_version: 'ATIF-v1.7', trajectory_id: 'child-1', agent: { name: 'codex', version: '1' }, steps: [{ step_id: 1, source: 'user', message: 'child task' }] },
      ],
    });
    const spawn = actionById(trial, 'spawn1');
    expect(spawn.kind).toBe('subagent');
    expect(spawn.subagentTrajectoryId).toBe('child-1');
    expect(trial.steps[1]?.subagentRefs).toEqual([{ trajectoryId: 'child-1', actionId: 'spawn1' }]);
    expect(trial.subagents).toHaveLength(1);
    expect(trial.subagents[0]?.trajectoryId).toBe('child-1');
    expect(trial.subagents[0]?.parentStepId).toBe(2);
    expect(trial.subagents[0]?.trial.steps[0]?.text).toBe('child task');
  });

  it('uses the agent-name hint only when the file does not settle it', () => {
    const doc = claudeDoc([{ name: 'Bash', args: { command: 'false' }, content: 'Exit code 1', isError: true }]) as { agent: { name?: string } };
    expect(readTrajectory(doc, { agentName: 'codex' }).steps[1]?.actions[0]?.exitSource).toBe('rule:claude-code.bash-status-line');
    delete doc.agent.name;
    const hinted = readTrajectory(doc, { agentName: 'claude-code' });
    expect(hinted.agent.name).toBe('claude-code');
    expect(hinted.steps[1]?.actions[0]?.exitCode).toBe(1);
    expect(readTrajectory(doc).steps[1]?.actions[0]?.exitSource).toBe('none');
  });
});

describe('ATIF v2 reader', () => {
  it('reads the reference fixture: root trajectory, its one action, and the retry branch beside it', () => {
    const trial = load(FIXTURES.v2Reference);
    expect(trial.trajectoryId).toBe('traj-1');
    expect(trial.agent).toEqual({ name: 'claude-code', version: '2.0.15', model: 'claude-sonnet-4-5' });
    expect(trial.steps[0]?.text).toBe('Run pytest on auth.');
    expect(trial.steps[1]?.reasoning).toBe("I'll run pytest on test_auth.py.");
    expect(trial.steps[1]?.text).toBe('Running pytest now.');
    expect(trial.steps[1]?.timestamp).toBe('2026-10-30T18:00:02Z');
    const action = actionById(trial, 'toolu_01');
    expect(action).toMatchObject({
      name: 'Bash',
      kind: 'shell',
      shell: { command: 'pytest test_auth.py', cwd: '/workspace' },
      exitCode: 0,
      exitSource: 'recorded',
      outcome: 'succeeded',
      outputText: '1 passed in 0.12s',
    });
    expect(trial.subagents).toHaveLength(1);
    expect(trial.subagents[0]).toMatchObject({ trajectoryId: 'traj-1#retry-1', parentStepId: 2, relation: 'retry' });
    // The retry branch keeps its own step id (3), which is also a step id of the root.
    expect(trial.subagents[0]?.trial.steps.map((s) => s.stepId)).toEqual([3]);
  });

  it('uses canonical overlays, action.error and truncation markers', () => {
    const trial = load(FIXTURES.v2Canonical);
    expect(actionById(trial, 'a1')).toMatchObject({ kind: 'shell', exitCode: 0, exitSource: 'recorded', errored: false, outcome: 'succeeded' });
    expect(actionById(trial, 'a2')).toMatchObject({ kind: 'file_read', path: '/workspace/app.py' });
    expect(actionById(trial, 'a4')).toMatchObject({ exitCode: 2, errored: true, errorMessage: 'Exit code 2', outcome: 'failed', truncated: true, truncatedFields: ['output'] });
    expect(actionById(trial, 'a5').fileOp).toMatchObject({ op: 'edit', path: '/workspace/app.py', via: 'canonical', linesAdded: 1, linesDeleted: 1 });
    expect(actionById(trial, 'a6').fileOp).toMatchObject({ op: 'create', path: '/workspace/README.md', content: '# App\nSays hello.\n' });
    expect(actionById(trial, 'a7')).toMatchObject({ kind: 'file_write', errored: true, errorMessage: 'String to replace not found in file.', outcome: 'failed' });
    expect(actionById(trial, 'a8')).toMatchObject({ kind: 'file_move', path: '/workspace/legacy.py', fileOp: { op: 'move', from: '/workspace/old.py', path: '/workspace/legacy.py' } });
    expect(actionById(trial, 'a9')).toMatchObject({ kind: 'file_delete', fileOp: { op: 'delete', path: '/workspace/tmp.log' } });
    expect(actionById(trial, 'a10').fileOp).toMatchObject({ op: 'edit', touchedOnly: true });
    expect(actionById(trial, 'a11')).toMatchObject({ kind: 'subagent', subagentTrajectoryId: 'traj-root#sub-1' });
    expect(actionById(trial, 'a1').truncated).toBeUndefined();
  });

  it('gives exitSource "none" to an action with no canonical overlay when the agent has no rule', () => {
    const trial = load(FIXTURES.v2Canonical);
    const bare = actionById(trial, 'a12');
    expect(bare.kind).toBe('shell');
    expect(bare.shell?.command).toBe('cd /workspace && pytest -q');
    expect(bare.exitCode).toBeUndefined();
    expect(bare.errored).toBeUndefined();
    expect(bare.exitSource).toBe('none');
    expect(bare.outcome).toBe('not-recorded');
  });

  it('falls back to the agent rule when an action has no canonical overlay', () => {
    const text = v2Text('codex', [
      { name: 'exec_command', arguments: { cmd: 'make test' }, output: [{ type: 'text', text: 'Process exited with code 3\nOutput:\nboom' }] },
      { name: 'exec_command', arguments: { cmd: 'make' }, output: [{ type: 'text', text: 'no status here' }] },
    ]);
    const trial = readTrajectory(text);
    expect(trial.steps[1]?.actions[0]).toMatchObject({ kind: 'shell', exitCode: 3, exitSource: 'rule:codex.status-line', outcome: 'failed' });
    expect(trial.steps[2]?.actions[0]).toMatchObject({ kind: 'shell', exitSource: 'none', outcome: 'not-recorded' });
  });

  it('attaches the subagent trajectory to the step that started it', () => {
    const trial = load(FIXTURES.v2Canonical);
    expect(trial.subagents).toHaveLength(1);
    const sub = trial.subagents[0];
    expect(sub).toMatchObject({ trajectoryId: 'traj-root#sub-1', parentStepId: 9, relation: 'subagent' });
    expect(sub?.trial.steps.map((s) => s.stepId)).toEqual([1, 2]);
    expect(sub?.trial.agent.model).toBe('acme-small');
    expect(trial.steps[8]?.subagentRefs).toEqual([{ trajectoryId: 'traj-root#sub-1', actionId: 'a11' }]);
  });

  it('accepts step ids written as decimal strings and skips record types it does not know', () => {
    const text = [
      '{"type":"meta","meta":{"schema_version":"ATIF-v2.0","document_type":"trajectories"}}',
      '{"type":"trajectory","trajectory_id":"t","trajectory":{"agent":{"name":"x"}}}',
      '{"type":"future_record","trajectory_id":"t","anything":1}',
      '',
      '{"type":"step","trajectory_id":"t","step":{"step_id":"7","source":"agent","content":[{"type":"text","text":"hi"}]}}',
    ].join('\n');
    const trial = readTrajectory(text);
    expect(trial.steps.map((s) => s.stepId)).toEqual([7]);
    expect(trial.steps[0]?.text).toBe('hi');
  });

  it('reads an array of parsed records', () => {
    const records = fixtureText(FIXTURES.v2Reference).trim().split('\n').map((line) => JSON.parse(line) as unknown);
    expect(readTrajectory(records)).toEqual(load(FIXTURES.v2Reference));
  });

  it('treats a migrated v1 observation with no tool call as detached output', () => {
    const text = [
      '{"type":"meta","meta":{"schema_version":"ATIF-v2.0","document_type":"trajectories"}}',
      '{"type":"trajectory","trajectory_id":"t","trajectory":{"agent":{"name":"terminus-2"}}}',
      JSON.stringify({
        type: 'step',
        trajectory_id: 't',
        step: {
          step_id: 1,
          source: 'agent',
          actions: [
            { action_id: 'call_0_1', type: 'tool', name: 'bash_command', arguments: { keystrokes: 'ls\n', duration: 0.1 } },
            { action_id: 'call_0_2', type: 'tool', name: 'bash_command', arguments: { keystrokes: 'pwd\n', duration: 0.1 } },
            { action_id: '1-obs-0', type: 'internal', name: 'observation', output: [{ type: 'text', text: 'screen text' }] },
          ],
        },
      }),
    ].join('\n');
    const trial = readTrajectory(text);
    expect(trial.steps[0]?.actions.map((a) => a.id)).toEqual(['call_0_1', 'call_0_2']);
    expect(trial.steps[0]?.detachedOutput).toBe('screen text');
  });
});

describe('malformed input', () => {
  const error = (input: string | object): ReadError => {
    try {
      readTrajectory(input);
    } catch (e) {
      if (e instanceof ReadError) return e;
      throw e;
    }
    throw new Error('expected a ReadError');
  };

  it('reports the line of a bad NDJSON record', () => {
    const lines = fixtureText(FIXTURES.v2Reference).trim().split('\n');
    lines[4] = '{"type":"step","trajectory_id":"traj-1","step":{"step_id":2,';
    const e = error(lines.join('\n'));
    expect(e.line).toBe(5);
    expect(e.name).toBe('ReadError');
    expect(e.message).toContain('line 5');
  });

  it('reports the line of a step record with no step_id', () => {
    const lines = fixtureText(FIXTURES.v2Reference).trim().split('\n');
    lines[3] = '{"type":"step","trajectory_id":"traj-1","step":{"source":"user"}}';
    expect(error(lines.join('\n')).line).toBe(4);
  });

  it('reports the line where pretty-printed v1 JSON breaks', () => {
    const text = '{\n  "schema_version": "ATIF-v1.8",\n  "agent": {"name": "codex", "version": "1"},\n  "steps": [\n    {"step_id": 1, "source": "user" "message": "x"}\n  ]\n}';
    expect(error(text).line).toBe(5);
  });

  it('reports truncated JSON at its last line', () => {
    expect(error('{\n  "schema_version": "ATIF-v1.8",\n  "steps": [').line).toBe(3);
  });

  it('rejects an events document, an unknown v2 document type, and non-trajectories', () => {
    expect(error('{"type":"meta","meta":{"schema_version":"ATIF-v2.0","document_type":"events"}}').line).toBe(1);
    expect(error('{"type":"event","trajectory_id":"t","event":{"event_id":"e"}}').line).toBe(1);
    expect(error('{"type":"meta","meta":{"schema_version":"ATIF-v3.0","document_type":"trajectories"}}').line).toBe(1);
    expect(error('').line).toBe(1);
    expect(error('[1, 2]').message).toContain('not an ATIF trajectory');
    expect(error({ hello: 'world' }).message).toContain('steps');
    expect(error({ schema_version: 'ATIF-v1.8', agent: {}, steps: [{ source: 'user', message: 'x' }] }).message).toContain('step_id');
    expect(error({ schema_version: 'ATIF-v1.8', agent: {}, steps: [{ step_id: 1, source: 'robot', message: 'x' }] }).message).toContain('source');
    expect(error('{"type":"meta","meta":{"schema_version":"ATIF-v2.0","document_type":"trajectories"}}').message).toContain('no trajectory');
  });
});
