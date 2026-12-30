import { describe, expect, it } from 'vitest';
import { TOOLS_NOT_RECOGNISED_NOTE, UNAVAILABLE_NOTE, indexFailures, isBenignNonZero, readTrajectory } from '../src/index';
import type { Mark } from '../src/index';
import { FIXTURES, claudeTrial, codexTrial, load, patch, sh, v2Text } from './helpers';

const kinds = (marks: Mark[]): string[] => marks.map((m) => `${m.stepId}:${m.kind}`);

describe('indexFailures: marks', () => {
  it('marks a failed command, a benign non-zero, and a tool error in a Codex trial', () => {
    const trial = load(FIXTURES.codexFail);
    const index = indexFailures(trial);
    expect(index.availability).toBe('available');
    expect(kinds(index.marks)).toEqual(['4:benign-nonzero', '5:failed-command', '7:error']);
    expect(index.marks[1]).toEqual({ stepId: 5, actionId: 'call_test1', kind: 'failed-command', detail: 'exit 1: cd /app && pytest -q' });
    expect(index.marks[2]).toMatchObject({ actionId: 'call_patch2', detail: 'apply_patch: exit 1' });
    expect(index.failureCount).toBe(2);
    expect(index.firstFailedStepId).toBe(5);
    expect(index.lastFailedStepId).toBe(7);
    expect(index.source).toBe('rule: codex output metadata exit_code; rule: codex status line');
    expect(index.commandCount).toBe(7);
    expect(index.commandsWithStatus).toBe(7);
  });

  it('marks the same three kinds in a Claude Code trial, from that agent\'s rules', () => {
    const index = indexFailures(load(FIXTURES.claudeFail));
    expect(kinds(index.marks)).toEqual(['3:benign-nonzero', '4:failed-command', '5:error']);
    expect(index.marks[2]?.detail).toBe('Edit: <tool_use_error>String to replace not found in file.');
    expect(index.failureCount).toBe(2);
    expect(index.source).toContain('rule: claude-code tool_result is_error flag');
  });

  it('marks failures, an error and a truncation warning from recorded v2.0 fields', () => {
    const index = indexFailures(load(FIXTURES.v2Canonical));
    expect(kinds(index.marks)).toEqual(['3:benign-nonzero', '4:failed-command', '4:warning', '6:error']);
    expect(index.marks[2]).toEqual({ stepId: 4, actionId: 'a4', kind: 'warning', detail: 'truncated: output' });
    expect(index.marks[3]?.detail).toBe('Edit: String to replace not found in file.');
    expect(index.failureCount).toBe(2);
    // One command of the four in this fixture has no recorded exit code, so the count is a lower bound.
    expect(index.availability).toBe('partial');
    expect(index.commandsWithStatus).toBe(3);
    expect(index.commandCount).toBe(4);
    expect(index.source).toBe('recorded exit codes (ATIF v2.0); status recorded for 3 of 4 commands');
  });

  it('finds no failures in the v2.0 reference fixture', () => {
    const index = indexFailures(load(FIXTURES.v2Reference));
    expect(index).toMatchObject({ availability: 'available', marks: [], failureCount: 0, source: 'recorded exit codes (ATIF v2.0)' });
    expect(index.firstFailedStepId).toBeUndefined();
    expect(index.lastFailedStepId).toBeUndefined();
  });

  it('marks a truncated output part and an error given only as action.error', () => {
    const text = v2Text('acme-agent', [
      { name: 'Read', arguments: { file_path: '/big' }, output: [{ type: 'text', text: 'head…', modified_fields: { text: { truncation: { original_bytes: 99999 } } } }] },
      { name: 'fetch', arguments: { url: 'x' }, error: { message: 'timeout' } },
      { name: 'Read', arguments: { file_path: '/r' }, output: [{ type: 'text', text: 'x' }], modified_fields: { 'arguments.token': { redactions: [{}] } } },
    ]);
    const index = indexFailures(readTrajectory(text));
    expect(index.marks).toEqual([
      { stepId: 2, actionId: 'a1', kind: 'warning', detail: 'truncated: output[0].text' },
      { stepId: 3, actionId: 'a2', kind: 'error', detail: 'fetch: timeout' },
    ]);
  });

  it('pins an exception from the result to the last step and counts it', () => {
    const trial = load(FIXTURES.codexFail);
    const index = indexFailures(trial, { reward: 0, exceptionType: 'AgentTimeoutError', exceptionMessage: 'Agent execution timed out after 900 seconds' });
    expect(index.marks[index.marks.length - 1]).toEqual({ stepId: 11, kind: 'exception', detail: 'AgentTimeoutError: Agent execution timed out after 900 seconds' });
    expect(index.failureCount).toBe(3);
    // The exception does not move the first and last failed step.
    expect(index.firstFailedStepId).toBe(5);
    expect(index.lastFailedStepId).toBe(7);
    expect(indexFailures(trial, { exceptionType: null }).failureCount).toBe(2);
  });
});

describe('indexFailures: benign non-zero', () => {
  it('applies to exit 1 from grep, rg, diff, test, [ and cmp only', () => {
    const trial = codexTrial([
      sh('grep foo x', 1),
      sh('LC_ALL=C sudo rg foo', 1),
      sh('diff a b', 1),
      sh('test -f x', 1),
      sh('[ -f x ]', 1),
      sh('cmp a b', 1),
      sh('grep foo x', 2), // exit 2 is a real grep error
      sh('cd /app && ls nothing', 1), // cd is setup; the command is ls
      sh('ls nothing', 1),
      sh('grep foo x', 0),
    ]);
    const actions = trial.steps.slice(1).map((s) => s.actions[0]);
    expect(actions.map((a) => (a ? isBenignNonZero(a) : null))).toEqual([true, true, true, true, true, true, false, false, false, false]);
    const index = indexFailures(trial);
    expect(index.marks.map((m) => m.kind)).toEqual([
      'benign-nonzero',
      'benign-nonzero',
      'benign-nonzero',
      'benign-nonzero',
      'benign-nonzero',
      'benign-nonzero',
      'failed-command',
      'failed-command',
      'failed-command',
    ]);
    expect(index.failureCount).toBe(3);
    expect(index.firstFailedStepId).toBe(8);
    expect(index.lastFailedStepId).toBe(10);
  });

  it('reads the command the exit status comes from, not the first word of the line', () => {
    const benign = (command: string, exit = 1): boolean => {
      const action = codexTrial([sh(command, exit)]).steps[1]?.actions[0];
      return action ? isBenignNonZero(action) : false;
    };
    // Shell setup before the command is skipped.
    expect(benign('cd /app && grep -rn "TODO" src')).toBe(true);
    expect(benign('cd /app; export LC_ALL=C; diff a b')).toBe(true);
    expect(benign('sudo grep -q root /etc/passwd')).toBe(true);
    expect(benign('sudo -n /usr/bin/grep -q root /etc/passwd')).toBe(true);
    expect(benign('VAR=1 diff a b')).toBe(true);
    expect(benign("bash -lc 'cd /app && grep foo x'")).toBe(true);
    // A pipeline exits with the status of its last part.
    expect(benign('cat build.log | grep ERROR')).toBe(true);
    expect(benign('cd /app && ps aux | grep -v grep | grep server')).toBe(true);
    expect(benign('grep foo x | wc -l')).toBe(false);
    expect(benign('grep foo x | sort | head -3')).toBe(false);
    // Still a failure: another exit status, another command, or a name that cannot be read.
    expect(benign('cd /app && grep foo x', 2)).toBe(false);
    expect(benign('cd /app && pytest -q')).toBe(false);
    expect(benign('cd /app || grep foo x')).toBe(false);
    expect(benign('$TOOL foo x')).toBe(false);
    const index = indexFailures(codexTrial([sh('cd /app && grep foo x', 1), sh('cat log | grep ERROR', 1), sh('grep foo x | wc -l', 1)]));
    expect(index.marks.map((m) => m.kind)).toEqual(['benign-nonzero', 'benign-nonzero', 'failed-command']);
    expect(index.failureCount).toBe(1);
  });

  it('counts benign non-zero exits when asked to', () => {
    const trial = load(FIXTURES.codexFail);
    const counted = indexFailures(trial, undefined, { countBenign: true });
    expect(counted.failureCount).toBe(3);
    expect(counted.firstFailedStepId).toBe(4);
    // The marks themselves do not change kind.
    expect(counted.marks[0]?.kind).toBe('benign-nonzero');
  });

  it('does not double-mark a benign exit whose tool also set the error flag', () => {
    const trial = claudeTrial([{ name: 'Bash', args: { command: 'grep -q needle hay' }, content: 'Exit code 1', isError: true }]);
    const index = indexFailures(trial);
    expect(index.marks.map((m) => m.kind)).toEqual(['benign-nonzero']);
    expect(index.failureCount).toBe(0);
  });
});

describe('indexFailures: unavailable', () => {
  for (const file of [FIXTURES.codexUnavailable, FIXTURES.claudeUnavailable, FIXTURES.terminus]) {
    it(`reports ${file} as unavailable, never as zero failures`, () => {
      const index = indexFailures(load(file));
      expect(index.availability).toBe('unavailable');
      expect(index.source).toBe(UNAVAILABLE_NOTE);
      expect(index.marks).toEqual([]);
      expect(index.failureCount).toBe(0);
      expect(index.commandCount).toBeGreaterThan(0);
      expect(index.commandsWithStatus).toBe(0);
      expect(index.firstFailedStepId).toBeUndefined();
    });
  }

  it('still shows the exception, and only the exception', () => {
    const index = indexFailures(load(FIXTURES.terminus), { exceptionType: 'AgentTimeoutError' });
    expect(index.availability).toBe('unavailable');
    expect(index.marks).toEqual([{ stepId: 5, kind: 'exception', detail: 'AgentTimeoutError' }]);
    expect(index.failureCount).toBe(1);
    expect(index.lastFailedStepId).toBeUndefined();
  });

  it('withholds marks that rest on partial data instead of showing them as the whole picture', () => {
    // No command has a status; an edit tool did report an error.
    const trial = claudeTrial([
      { name: 'Bash', args: { command: 'make' }, content: 'ok' },
      { name: 'Edit', args: { file_path: '/a', old_string: 'x', new_string: 'y' }, content: 'String to replace not found', isError: true },
    ]);
    const index = indexFailures(trial);
    expect(index.availability).toBe('unavailable');
    expect(index.marks).toEqual([]);
    expect(index.failureCount).toBe(0);
    expect(index.withheldMarks.map((m) => m.kind)).toEqual(['error']);
  });

  it('is available when a known agent ran no commands at all', () => {
    const noCommands = claudeTrial([{ name: 'Read', args: { file_path: '/a' }, content: 'x' }]);
    expect(indexFailures(noCommands)).toMatchObject({ availability: 'available', failureCount: 0, commandCount: 0 });
  });

  it('is partial, a lower bound, when only some commands have a status', () => {
    const one = codexTrial([sh('ls'), sh('false', 1), sh('pwd')]);
    const index = indexFailures(one);
    expect(index).toMatchObject({ availability: 'partial', failureCount: 1, commandCount: 3, commandsWithStatus: 1 });
    expect(index.source).toContain('status recorded for 1 of 3 commands');
    // The mark that is known is still shown.
    expect(index.marks.map((m) => m.kind)).toEqual(['failed-command']);

    // Ten commands, one clean status line, nothing failed among the known: still not "0 failures".
    const mostlyUnknown = codexTrial([sh('true', 0), ...Array.from({ length: 9 }, (_, i) => sh(`step-${i}`))]);
    expect(indexFailures(mostlyUnknown)).toMatchObject({ availability: 'partial', failureCount: 0, commandsWithStatus: 1, commandCount: 10 });
  });

  it('is unavailable when an unknown agent uses tools the library does not recognise', () => {
    // Gemini CLI's shell tool: not in any tool table, so its failed command is invisible.
    const trial = readTrajectory(
      {
        schema_version: 'ATIF-v1.7',
        agent: { name: 'gemini-cli', version: '1.0.0' },
        steps: [
          { step_id: 1, source: 'user', message: 'do it' },
          {
            step_id: 2,
            source: 'agent',
            message: '',
            tool_calls: [{ tool_call_id: 'c1', function_name: 'run_shell_command', arguments: { command: 'make test' } }],
            observation: { results: [{ source_call_id: 'c1', content: 'Exit Code: 1' }] },
          },
        ],
      },
      { agentName: 'gemini-cli' },
    );
    const index = indexFailures(trial);
    expect(index.availability).toBe('unavailable');
    expect(index.failureCount).toBe(0);
    expect(index.marks).toEqual([]);
    expect(index.source).toBe(TOOLS_NOT_RECOGNISED_NOTE);
  });

  it('takes a recorded error flag on a command as its status, unless told to want exit codes', () => {
    // Claude Code: successful Bash results carry the flag `false` and no exit code.
    const trial = claudeTrial([
      { name: 'Bash', args: { command: 'ls' }, content: 'a', isError: false },
      { name: 'Bash', args: { command: 'sleep 999' }, content: 'Command timed out after 2m 0s', isError: true },
    ]);
    const byFlag = indexFailures(trial);
    expect(byFlag.availability).toBe('available');
    expect(byFlag.marks.map((m) => m.kind)).toEqual(['error']);
    expect(byFlag.failureCount).toBe(1);
    expect(byFlag.source).toBe('rule: claude-code tool_result is_error flag');
    const strict = indexFailures(trial, undefined, { exitCodesOnly: true });
    expect(strict.availability).toBe('unavailable');
    expect(strict.marks).toEqual([]);
    expect(strict.withheldMarks.map((m) => m.kind)).toEqual(['error']);
  });

  it('marks a patch tool that reports a non-zero status as an error, not as a failed command', () => {
    const trial = codexTrial([sh('ls', 0), patch('*** Begin Patch\n*** Delete File: gone.txt\n*** End Patch', 1)]);
    expect(indexFailures(trial).marks.map((m) => m.kind)).toEqual(['error']);
  });
});

describe('indexFailures: probes for a program are not failures', () => {
  it('treats which, type and command -v exiting 1 as benign, and counts command without -v', () => {
    const trial = codexTrial([
      sh('which python', 1),
      sh('type ruby', 1),
      sh('command -v node', 1),
      sh('cd /app && command -V perl', 1),
      sh('command make test', 1),
      sh('which python', 2),
    ]);
    const index = indexFailures(trial);
    expect(index.marks.map((m) => m.kind)).toEqual([
      'benign-nonzero',
      'benign-nonzero',
      'benign-nonzero',
      'benign-nonzero',
      'failed-command',
      'failed-command',
    ]);
    expect(index.failureCount).toBe(2);
  });
});
