import { describe, expect, it } from 'vitest';
import { codexStatusLine } from '../src/agents/codex';
import { classifyTool, profileForAgent } from '../src/agents/index';
import { listStatusRules, readTrajectory, statusRuleLabel } from '../src/index';
import { FIXTURES, actionById, claudeTrial, codexDoc, codexTrial, load } from './helpers';

describe('agent profiles', () => {
  it('finds a profile by agent name, however it is spelled', () => {
    expect(profileForAgent('codex').id).toBe('codex');
    expect(profileForAgent('Claude_Code').id).toBe('claude-code');
    expect(profileForAgent('terminus-2').id).toBe('terminus-2');
    expect(profileForAgent('openhands').id).toBe('generic');
    expect(profileForAgent(undefined, 'codex').id).toBe('codex');
    expect(profileForAgent().id).toBe('generic');
  });

  it('lists the named rules: Codex and Claude Code have some, Terminus 2 has none', () => {
    const byAgent = new Map(listStatusRules().map((entry) => [entry.agent, entry.rules.map((rule) => rule.id)]));
    expect(byAgent.get('codex')).toEqual(['codex.metadata-exit-code', 'codex.status-line']);
    expect(byAgent.get('claude-code')).toEqual(['claude-code.is-error', 'claude-code.tool-use-result', 'claude-code.exit-code-line', 'claude-code.bash-status-line']);
    expect(byAgent.get('terminus-2')).toEqual([]);
    expect(statusRuleLabel('codex.status-line')).toBe('rule: codex status line');
  });

  it('classifies tools the canonical catalog names, for an agent with no profile', () => {
    const generic = profileForAgent('openhands');
    expect(classifyTool(generic, 'execute_bash', { command: 'ls' })).toMatchObject({ kind: 'shell', shell: { command: 'ls' } });
    expect(classifyTool(generic, 'execute_ipython_cell', { code: 'print(1)' }).kind).toBe('script');
    expect(classifyTool(generic, 'read', { path: 'a.txt' })).toEqual({ kind: 'file_read', path: 'a.txt' });
    expect(classifyTool(generic, 'grep', { pattern: 'x' }).kind).toBe('file_search');
    expect(classifyTool(generic, 'glob', { pattern: '*' }).kind).toBe('file_list');
    expect(classifyTool(generic, 'delete_file', { path: 'a.txt' })).toMatchObject({ kind: 'file_delete', fileOps: [{ op: 'delete', path: 'a.txt' }] });
    expect(classifyTool(generic, 'think', { thought: 'hm' }).kind).toBe('other');
    expect(classifyTool(generic, 'toString', {}).kind).toBe('other');
    expect(classifyTool(generic, 'constructor', {}).kind).toBe('other');
  });

  it('reads the str_replace_editor commands', () => {
    const generic = profileForAgent('swe-agent');
    expect(classifyTool(generic, 'str_replace_editor', { command: 'view', path: '/a.py' })).toEqual({ kind: 'file_read', path: '/a.py' });
    expect(classifyTool(generic, 'str_replace_editor', { command: 'create', path: '/a.py', file_text: 'x = 1\n' }).fileOps?.[0]).toMatchObject({ op: 'create', content: 'x = 1\n' });
    expect(classifyTool(generic, 'str_replace_editor', { command: 'str_replace', path: '/a.py', old_str: 'x = 1', new_str: 'x = 2' }).fileOps?.[0]).toMatchObject({
      op: 'edit',
      oldText: 'x = 1',
      newText: 'x = 2',
    });
    expect(classifyTool(generic, 'str_replace_editor', { command: 'undo_edit', path: '/a.py' }).fileOps?.[0]).toMatchObject({ touchedOnly: true });
  });
});

describe('Codex rule', () => {
  it('reads the status line only from the header of the output', () => {
    expect(codexStatusLine('Process exited with code 0\nOutput:\nok')).toBe(0);
    expect(codexStatusLine('Chunk ID: 1f\nWall time: 0.2 seconds\nProcess exited with code 137\nOriginal token count: 4\nOutput:\n')).toBe(137);
    expect(codexStatusLine('Exit code: 2\nWall time: 1 seconds\nOutput:\nboom')).toBe(2);
    // A command that prints the same words is not a status line: it comes after "Output:".
    expect(codexStatusLine('Chunk ID: 1f\nWall time: 0.2 seconds\nOutput:\nProcess exited with code 1\n')).toBeUndefined();
    expect(codexStatusLine('some log\nProcess exited with code 1')).toBeUndefined();
    expect(codexStatusLine('the Process exited with code 1 yesterday')).toBeUndefined();
    expect(codexStatusLine('')).toBeUndefined();
  });

  it('labels each exit status with the rule it came from', () => {
    const trial = load(FIXTURES.codexFail);
    expect(actionById(trial, 'call_ls')).toMatchObject({ exitCode: 0, exitSource: 'rule:codex.status-line', outcome: 'succeeded' });
    expect(actionById(trial, 'call_test1')).toMatchObject({ exitCode: 1, exitSource: 'rule:codex.status-line', outcome: 'failed' });
    expect(actionById(trial, 'call_sed')).toMatchObject({ exitCode: 0, exitSource: 'rule:codex.status-line' });
    expect(actionById(trial, 'call_patch1')).toMatchObject({ exitCode: 0, exitSource: 'rule:codex.metadata-exit-code', outcome: 'succeeded' });
    expect(actionById(trial, 'call_patch2')).toMatchObject({ exitCode: 1, exitSource: 'rule:codex.metadata-exit-code', outcome: 'failed' });
    // Codex's adapter records no error flag.
    expect(actionById(trial, 'call_test1').errored).toBeUndefined();
  });

  it('reads metadata.exit_code from a single-call step too, and prefers it to the output text', () => {
    const doc = codexDoc([{ args: { cmd: 'make' }, out: 'Process exited with code 0\nOutput:\n' }]) as { steps: Record<string, unknown>[] };
    (doc.steps[1] as Record<string, unknown>).extra = { tool_metadata: { exit_code: 2, duration_seconds: 1.5 } };
    const action = readTrajectory(doc).steps[1]?.actions[0];
    expect(action).toMatchObject({ exitCode: 2, exitSource: 'rule:codex.metadata-exit-code' });
  });

  it('does not read a status line out of a tool that is not a shell tool', () => {
    const trial = codexTrial([{ name: 'web_search_call', args: { query: 'x' }, out: 'Process exited with code 1\nOutput:\n' }]);
    expect(trial.steps[1]?.actions[0]).toMatchObject({ kind: 'other', exitSource: 'none', outcome: 'not-recorded' });
    expect(trial.steps[1]?.actions[0]?.exitCode).toBeUndefined();
  });

  it('reads the Codex tool shapes: cmd string, argv array, apply_patch input', () => {
    const trial = codexTrial([
      { name: 'shell', args: { command: ['bash', '-lc', 'cd /app && ls'], workdir: '/app' }, exit: 0 },
      { name: 'shell', args: { command: ['git', 'commit', '-m', 'two words'] }, exit: 0 },
      { name: 'shell', args: { command: ['apply_patch', '*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch'] }, exit: 0 },
    ]);
    expect(trial.steps[1]?.actions[0]?.shell).toEqual({ command: 'cd /app && ls', cwd: '/app' });
    expect(trial.steps[2]?.actions[0]?.shell).toEqual({ command: "git commit -m 'two words'" });
    expect(trial.steps[3]?.actions[0]).toMatchObject({ kind: 'file_write', path: 'a.txt', fileOp: { op: 'create', content: 'hi\n' } });
  });
});

describe('Claude Code rule', () => {
  it('reads the error flag the adapter copies from the tool_result block', () => {
    const trial = load(FIXTURES.claudeFail);
    expect(actionById(trial, 'toolu_ls')).toMatchObject({ errored: false, exitSource: 'rule:claude-code.is-error', outcome: 'succeeded' });
    expect(actionById(trial, 'toolu_edit1')).toMatchObject({ errored: true, exitSource: 'rule:claude-code.is-error', outcome: 'failed' });
    expect(actionById(trial, 'toolu_edit1').errorMessage).toBe('<tool_use_error>String to replace not found in file.');
    // A block with no is_error leaves nothing to read.
    expect(actionById(trial, 'toolu_read')).toMatchObject({ exitSource: 'none', outcome: 'not-recorded' });
    expect(actionById(trial, 'toolu_read').errored).toBeUndefined();
  });

  it('reads the exit status from each place the adapter can leave it', () => {
    const trial = load(FIXTURES.claudeFail);
    expect(actionById(trial, 'toolu_grep')).toMatchObject({ exitCode: 1, exitSource: 'rule:claude-code.tool-use-result' });
    expect(actionById(trial, 'toolu_test1')).toMatchObject({ exitCode: 1, exitSource: 'rule:claude-code.bash-status-line' });
    // A Bash result that is not an error carries no exit status: it is not assumed to be 0.
    expect(actionById(trial, 'toolu_test2').exitCode).toBeUndefined();
    expect(actionById(trial, 'toolu_test2')).toMatchObject({ errored: false, outcome: 'succeeded' });
  });

  it('reads the adapter\'s "[exit_code] N" line when the structured value is gone', () => {
    const trial = readTrajectory({
      schema_version: 'ATIF-v1.7',
      agent: { name: 'claude-code', version: '0' },
      steps: [
        {
          step_id: 1,
          source: 'agent',
          message: '',
          tool_calls: [{ tool_call_id: 't', function_name: 'Bash', arguments: { command: 'make' } }],
          observation: { results: [{ source_call_id: 't', content: '[stdout]\n[exit_code] 9 printed by the program\n[exit_code] 2\n\n[error] tool reported failure', extra: { tool_result_is_error: true } }] },
        },
      ],
    });
    expect(trial.steps[0]?.actions[0]).toMatchObject({ exitCode: 2, exitSource: 'rule:claude-code.exit-code-line', errored: true });
  });

  it('reads "Exit code N" only as the first line of an errored Bash result', () => {
    const trial = claudeTrial([
      { name: 'Bash', args: { command: 'make' }, content: 'Exit code 2\nmake: *** No rule', isError: true },
      { name: 'Bash', args: { command: 'echo "Exit code 3"' }, content: 'Exit code 3', isError: false },
      { name: 'Bash', args: { command: 'cat log' }, content: 'build log\nExit code 4', isError: true },
      { name: 'Read', args: { file_path: '/log' }, content: 'Exit code 5', isError: true },
      { name: 'Bash', args: { command: 'sleep 999' }, content: 'Command timed out after 2m 0s', isError: true },
    ]);
    const actions = trial.steps.slice(1).map((s) => s.actions[0]);
    expect(actions[0]).toMatchObject({ exitCode: 2, exitSource: 'rule:claude-code.bash-status-line', outcome: 'failed' });
    expect(actions[1]?.exitCode).toBeUndefined();
    expect(actions[1]?.outcome).toBe('succeeded');
    expect(actions[2]?.exitCode).toBeUndefined();
    expect(actions[2]).toMatchObject({ errored: true, exitSource: 'rule:claude-code.is-error', outcome: 'failed' });
    expect(actions[3]?.exitCode).toBeUndefined();
    expect(actions[4]?.exitCode).toBeUndefined();
    expect(actions[4]).toMatchObject({ errored: true, errorMessage: 'Command timed out after 2m 0s' });
  });

  it('reads the Claude Code edit tools', () => {
    const trial = claudeTrial([
      { name: 'Write', args: { file_path: '/a.txt', content: 'one\ntwo\n' }, isError: false },
      { name: 'Edit', args: { file_path: '/a.txt', old_string: 'one', new_string: 'ONE', replace_all: true }, isError: false },
      {
        name: 'MultiEdit',
        args: { file_path: '/a.txt', edits: [{ old_string: 'ONE', new_string: '1' }, { old_string: 'two', new_string: '2' }] },
        isError: false,
      },
      { name: 'NotebookEdit', args: { notebook_path: '/n.ipynb', new_source: 'x' }, isError: false },
    ]);
    const ops = trial.steps.slice(1).map((s) => s.actions[0]?.fileOp);
    expect(ops[0]).toMatchObject({ op: 'create', path: '/a.txt', content: 'one\ntwo\n', via: 'arguments' });
    expect(ops[1]).toMatchObject({ op: 'edit', oldText: 'one', newText: 'ONE', edits: [{ oldText: 'one', newText: 'ONE', replaceAll: true }] });
    expect(ops[2]?.edits).toEqual([{ oldText: 'ONE', newText: '1' }, { oldText: 'two', newText: '2' }]);
    expect(ops[3]).toMatchObject({ op: 'edit', path: '/n.ipynb', touchedOnly: true });
  });
});

describe('Terminus 2', () => {
  it('has no rule: commands are recognised, nothing about their status is read', () => {
    const trial = load(FIXTURES.terminus);
    const actions = trial.steps.flatMap((s) => s.actions);
    expect(actions.filter((a) => a.kind === 'shell')).toHaveLength(4);
    expect(actions[0]?.shell).toEqual({ command: 'ls -la\n' });
    for (const action of actions) {
      expect(action.exitCode).toBeUndefined();
      expect(action.errored).toBeUndefined();
      expect(action.exitSource).toBe('none');
      expect(action.outcome).toBe('not-recorded');
    }
    expect(actions[actions.length - 1]).toMatchObject({ name: 'mark_task_complete', kind: 'other' });
  });
});
