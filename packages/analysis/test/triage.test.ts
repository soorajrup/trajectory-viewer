import { describe, expect, it } from 'vitest';
import {
  agentModelLabel,
  failedTestsFromCtrf,
  failureSignature,
  groupFailures,
  indexFailures,
  mainCommandWord,
  triageTotals,
  trialOutcome,
  verdictOf,
} from '../src/index';
import type { FailureSignature, TriageTrial } from '../src/index';
import { FIXTURES, claudeTrial, codexTrial, load, sh } from './helpers';

const ctrf = (tests: unknown[], extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ results: { tool: { name: 'pytest' }, summary: { tests: tests.length }, tests, ...extra } });
const failed = (name: string) => ({ name, status: 'failed', message: 'AssertionError' });
const passed = (name: string) => ({ name, status: 'passed' });

describe('trialOutcome', () => {
  it('calls a reward of exactly 1 a pass, as a number or as the only key', () => {
    expect(trialOutcome({ reward: 1 }).outcome).toBe('passed');
    expect(trialOutcome({ reward: { reward: 1 } }).outcome).toBe('passed');
  });

  it('calls a single reward of exactly 0 unsuccessful, as a number or as the only key', () => {
    expect(trialOutcome({ reward: 0 })).toEqual({ outcome: 'unsuccessful', reason: 'reward 0' });
    expect(trialOutcome({ reward: { reward: 0 } })).toEqual({ outcome: 'unsuccessful', reason: 'reward 0' });
  });

  it('gives no verdict to a reward that is neither 0 nor 1, and shows the value', () => {
    expect(trialOutcome({ reward: { reward: 0.5 } })).toEqual({ outcome: 'no-verdict', reason: 'reward 0.5, which is neither 0 nor 1' });
    expect(trialOutcome({ reward: 0.999 })).toEqual({ outcome: 'no-verdict', reason: 'reward 0.999, which is neither 0 nor 1' });
    expect(trialOutcome({ reward: 2 }).outcome).toBe('no-verdict');
  });

  it('makes the same call as the strip at the top of a trial', () => {
    const shapes: unknown[] = [1, 0, 0.5, { reward: 1 }, { reward: 0 }, { reward: 0.25 }, { style: 1, tests: 0 }, { score: 1 }, {}, null, undefined];
    for (const reward of shapes) {
      const result = { reward } as Parameters<typeof trialOutcome>[0];
      const strip = verdictOf(result).kind;
      const expected = strip === 'passed' ? 'passed' : strip === 'failed' ? 'unsuccessful' : 'no-verdict';
      expect(trialOutcome(result).outcome, JSON.stringify(reward)).toBe(expected);
    }
  });

  it('calls a trial with an exception unsuccessful whatever its reward', () => {
    expect(trialOutcome({ exceptionType: 'AgentTimeoutError' })).toEqual({ outcome: 'unsuccessful', reason: 'AgentTimeoutError' });
    expect(trialOutcome({ exceptionType: 'AgentTimeoutError', reward: 1 }).outcome).toBe('unsuccessful');
  });

  it('gives no verdict, not a fail, when there is no single reward to judge', () => {
    expect(trialOutcome(undefined)).toEqual({ outcome: 'no-verdict', reason: 'no reward recorded' });
    expect(trialOutcome({ reward: null, verifierRan: false }).outcome).toBe('no-verdict');
    expect(trialOutcome({ reward: {} }).outcome).toBe('no-verdict');
    expect(trialOutcome({ reward: { style: 1, tests: 0 } })).toEqual({
      outcome: 'no-verdict',
      reason: 'no single reward to judge (style 1, tests 0)',
    });
  });
});

describe('failedTestsFromCtrf', () => {
  it('lists failed tests sorted, each once, from text or from parsed JSON', () => {
    const text = ctrf([failed('b::two'), passed('a::ok'), failed('a::one'), failed('b::two'), { name: 'c::skip', status: 'skipped' }]);
    expect(failedTestsFromCtrf(text)).toEqual({ status: 'ok', failed: ['a::one', 'b::two'], total: 5 });
    expect(failedTestsFromCtrf(JSON.parse(text))).toEqual({ status: 'ok', failed: ['a::one', 'b::two'], total: 5 });
  });

  it('names a failed test that has no name', () => {
    expect(failedTestsFromCtrf(ctrf([{ status: 'failed' }, { name: '  ', status: 'failed' }]))).toMatchObject({ failed: ['(unnamed test)'] });
  });

  it('tells a missing file from one that cannot be read', () => {
    expect(failedTestsFromCtrf(null)).toEqual({ status: 'missing' });
    expect(failedTestsFromCtrf(undefined)).toEqual({ status: 'missing' });
    expect(failedTestsFromCtrf('  ')).toEqual({ status: 'missing' });
    expect(failedTestsFromCtrf('{"results": {"tests": [')).toEqual({ status: 'malformed', reason: 'it is not valid JSON' });
    expect(failedTestsFromCtrf('[]')).toEqual({ status: 'malformed', reason: 'it has no "results" object' });
    expect(failedTestsFromCtrf('{"results": {"summary": {"failed": 2}}}')).toEqual({ status: 'malformed', reason: 'it has no list of tests' });
    expect(failedTestsFromCtrf('{"results": {"tests": "none"}}')).toMatchObject({ status: 'malformed' });
  });

  it('skips entries that are not test objects', () => {
    expect(failedTestsFromCtrf(ctrf([null, 'x', 3, failed('a')]))).toEqual({ status: 'ok', failed: ['a'], total: 4 });
  });
});

describe('mainCommandWord', () => {
  it('skips a leading cd and other shell setup', () => {
    expect(mainCommandWord('cd /app && pytest -q')).toBe('pytest');
    expect(mainCommandWord('cd /app; set -e\nexport A=1 && /usr/bin/make test')).toBe('make');
    expect(mainCommandWord("bash -lc 'source .venv/bin/activate && python run.py'")).toBe('python');
  });

  it('keeps the first word when nothing follows the setup, or it follows only on failure', () => {
    expect(mainCommandWord('cd /missing')).toBe('cd');
    expect(mainCommandWord('cd /app || exit 1')).toBe('cd');
    expect(mainCommandWord('pytest -q | tail -5')).toBe('pytest');
    expect(mainCommandWord('FOO=1 sudo -n npm test')).toBe('npm');
  });

  it('gives nothing for an empty or computed command name', () => {
    expect(mainCommandWord('')).toBeUndefined();
    expect(mainCommandWord('cd /app && $RUNNER test')).toBeUndefined();
  });
});

describe('failureSignature', () => {
  const failing = () => {
    const trial = codexTrial([sh('ls /app', 0), sh('cd /app && npm test', 2), sh('grep -n x file', 1), sh('cd /app && pytest -q', 1), sh('cat notes.txt', 0)]);
    return { trial, failures: indexFailures(trial) };
  };

  it('1. uses the exception type when there is one', () => {
    expect(failureSignature({ exceptionType: 'AgentTimeoutError' })).toEqual({
      key: 'exception:AgentTimeoutError',
      basis: 'exception',
      label: 'AgentTimeoutError',
      exceptionType: 'AgentTimeoutError',
      notes: [],
    });
  });

  it('1. the exception wins over failed tests and failed commands', () => {
    const signature = failureSignature({ exceptionType: 'AgentTimeoutError', ctrf: ctrf([failed('t::a')]), ...failing() });
    expect(signature.basis).toBe('exception');
    expect(signature.tests).toBeUndefined();
    expect(signature.command).toBeUndefined();
  });

  it('2. else uses the sorted set of failed verifier tests', () => {
    const signature = failureSignature({ exceptionType: null, ctrf: ctrf([failed('t::b'), passed('t::ok'), failed('t::a')]), ...failing() });
    expect(signature).toMatchObject({ basis: 'verifier-tests', tests: ['t::a', 't::b'], label: '2 failed tests: t::a, t::b', notes: [] });
    // The same set in another order is the same signature; a different set is not.
    expect(failureSignature({ ctrf: ctrf([failed('t::a'), failed('t::b')]) }).key).toBe(signature.key);
    expect(failureSignature({ ctrf: ctrf([failed('t::a')]) }).key).not.toBe(signature.key);
    expect(failureSignature({ ctrf: ctrf([failed('t::a')]) }).label).toBe('Failed test: t::a');
  });

  it('3. else uses the last failed command, not a benign non-zero after it', () => {
    const signature = failureSignature({ ctrf: null, ...failing() });
    expect(signature).toMatchObject({
      key: 'command:pytest:1',
      basis: 'last-failed-command',
      label: 'Last failed command: pytest, exit status 1',
      command: { word: 'pytest', exitCode: 1 },
      notes: ['The verifier wrote no test results (verifier/ctrf.json).'],
    });
  });

  it('3. is used when the test results list no failure or cannot be read, and says which', () => {
    expect(failureSignature({ ctrf: ctrf([passed('t::ok')]), ...failing() })).toMatchObject({
      basis: 'last-failed-command',
      notes: ["The verifier's test results list no failed test."],
    });
    expect(failureSignature({ ctrf: '{"results": ', ...failing() })).toMatchObject({
      basis: 'last-failed-command',
      notes: ["The verifier's test results (verifier/ctrf.json) could not be read: it is not valid JSON."],
    });
  });

  it('3. reads the real fixture: the failed pytest run, not the patch tool error after it', () => {
    const trial = load(FIXTURES.codexFail);
    expect(failureSignature({ trial, failures: indexFailures(trial) })).toMatchObject({ key: 'command:pytest:1' });
  });

  it('3. works from the mark alone when the trial is not passed in', () => {
    expect(failureSignature({ failures: failing().failures })).toMatchObject({ key: 'command:pytest:1' });
  });

  it('3. says so when command statuses are only partly recorded', () => {
    const trial = codexTrial([sh('make', 2), sh('ls')]);
    const failures = indexFailures(trial);
    expect(failures.availability).toBe('partial');
    const signature = failureSignature({ trial, failures });
    expect(signature.key).toBe('command:make:2');
    expect(signature.notes).toContain('Exit status is recorded for 1 of 2 commands, so a later command may have failed without a record.');
  });

  it('3. keeps a command whose name is computed apart, without inventing a name', () => {
    const trial = codexTrial([sh('$RUNNER test', 3)]);
    const signature = failureSignature({ trial, failures: indexFailures(trial) });
    expect(signature).toMatchObject({ key: 'command::3', label: 'Last failed command exited with status 3 (its name could not be read)', command: { exitCode: 3 } });
    expect(signature.command).not.toHaveProperty('word');
  });

  it('4. else there is no recorded cause, with the reasons', () => {
    const clean = codexTrial([sh('ls', 0)]);
    expect(failureSignature({ ctrf: ctrf([passed('t::ok')]), trial: clean, failures: indexFailures(clean) })).toEqual({
      key: 'none',
      basis: 'none',
      label: 'No recorded cause',
      notes: ["The verifier's test results list no failed test.", 'No command failed.'],
    });
  });

  it('4. unknown command statuses are not read as "no command failed"', () => {
    const unknown = load(FIXTURES.codexUnavailable);
    const failures = indexFailures(unknown);
    expect(failures.availability).toBe('unavailable');
    const signature = failureSignature({ trial: unknown, failures });
    expect(signature.basis).toBe('none');
    expect(signature.notes.join(' ')).toMatch(/Failed commands are not known: exit status not recorded/);
    expect(signature.notes.join(' ')).not.toMatch(/No command failed/);
  });

  it('4. a tool error alone is not a failed command', () => {
    const trial = claudeTrial([{ name: 'Edit', args: { file_path: '/a', old_string: 'x', new_string: 'y' }, content: 'not found', isError: true }]);
    expect(failureSignature({ trial, failures: indexFailures(trial) }).basis).toBe('none');
  });

  it('4. says why when there is no trajectory', () => {
    expect(failureSignature({}).notes).toEqual(['The verifier wrote no test results (verifier/ctrf.json).', 'The trajectory was not read.']);
    expect(failureSignature({ trajectoryProblem: 'This trial has no trajectory file.' }).notes).toContain('This trial has no trajectory file.');
  });

  it('4. partial statuses with no failure among them say how many were looked at', () => {
    const trial = codexTrial([sh('ls', 0), sh('make')]);
    expect(failureSignature({ trial, failures: indexFailures(trial) }).notes).toContain(
      'No failed command among the 1 of 2 commands with a recorded exit status.',
    );
  });
});

describe('groupFailures', () => {
  const signature = (exceptionType: string): FailureSignature => failureSignature({ exceptionType });
  const trial = (name: string, task: string, sig: FailureSignature, agent = 'codex', model: string | null = 'gpt'): TriageTrial => ({
    name,
    task,
    agent,
    model,
    signature: sig,
  });

  it('gives no groups for no trials', () => {
    expect(groupFailures([])).toEqual([]);
  });

  it('sorts groups by size, largest first, and counts tasks and agent-model pairs', () => {
    const timeout = signature('AgentTimeoutError');
    const tests = failureSignature({ ctrf: ctrf([failed('t::a')]) });
    const groups = groupFailures([
      trial('t1', 'task-a', tests),
      trial('t2', 'task-a', timeout),
      trial('t3', 'task-b', timeout, 'claude-code', 'opus'),
      trial('t4', 'task-a', timeout),
    ]);
    expect(groups.map((group) => [group.signature.label, group.count])).toEqual([
      ['AgentTimeoutError', 3],
      ['Failed test: t::a', 1],
    ]);
    expect(groups[0]?.tasks).toEqual([
      { name: 'task-a', count: 2 },
      { name: 'task-b', count: 1 },
    ]);
    expect(groups[0]?.agents).toEqual([
      { name: 'codex · gpt', count: 2 },
      { name: 'claude-code · opus', count: 1 },
    ]);
  });

  it('puts one trial of each task first in a group', () => {
    const sig = signature('E');
    const group = groupFailures([trial('a3', 'A', sig), trial('a1', 'A', sig), trial('b1', 'B', sig), trial('a2', 'A', sig), trial('c1', 'C', sig)])[0];
    expect(group?.trials.map((item) => item.name)).toEqual(['a1', 'b1', 'c1', 'a2', 'a3']);
  });

  it('breaks ties by how specific the cause is, then by name', () => {
    const none = failureSignature({});
    const groups = groupFailures([trial('n', 'T', none), trial('z', 'T', signature('ZError')), trial('a', 'T', signature('AError'))]);
    expect(groups.map((group) => group.signature.label)).toEqual(['AError', 'ZError', 'No recorded cause']);
  });

  it('collects the distinct reasons of a group with their counts', () => {
    const noTrajectory = failureSignature({ trajectoryProblem: 'This trial has no trajectory file.' });
    const clean = codexTrial([sh('ls', 0)]);
    const noFailure = failureSignature({ trial: clean, failures: indexFailures(clean) });
    const group = groupFailures([trial('1', 'T', noTrajectory), trial('2', 'T', noTrajectory), trial('3', 'T', noFailure)])[0];
    expect(group?.signature.basis).toBe('none');
    expect(group?.notes).toEqual([
      { name: 'The verifier wrote no test results (verifier/ctrf.json).', count: 3 },
      { name: 'This trial has no trajectory file.', count: 2 },
      { name: 'No command failed.', count: 1 },
    ]);
  });

  it('names an agent without a model, and a trial with neither', () => {
    expect(agentModelLabel('codex', null)).toBe('codex');
    expect(agentModelLabel(null, undefined)).toBe('agent not recorded');
  });
});

describe('triageTotals', () => {
  it('is all zero and complete for a job with no trials', () => {
    expect(triageTotals([])).toEqual({ trials: 0, passed: 0, unsuccessful: 0, noVerdict: 0, unreadable: 0, pending: 0, read: 0, complete: true });
  });

  it('counts each state and is not complete while any trial is unread', () => {
    const totals = triageTotals(['passed', 'passed', 'unsuccessful', 'no-verdict', 'unreadable', 'pending', 'pending']);
    expect(totals).toEqual({ trials: 7, passed: 2, unsuccessful: 1, noVerdict: 1, unreadable: 1, pending: 2, read: 5, complete: false });
  });
});
