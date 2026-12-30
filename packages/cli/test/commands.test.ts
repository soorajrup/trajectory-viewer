/**
 * The commands, run through the TypeScript entry point on the analysis
 * library's fixtures arranged as trial and job folders.
 */

import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { alignTrials, fileChanges, indexFailures, integrityFlags, readTrajectory, searchTrial } from '../../analysis/src/index';
import { codexDoc, sh } from '../../analysis/test/helpers';

import { cleanUp, cli, ctrf, exception, fixtureText, makeTrial, result, reward, tempDir } from './helpers';

let root: string;
let jobA: string;
let jobB: string;

const T = {
  codexFail: 'codex-fail',
  codexOther: 'codex-other',
  codexUnavailable: 'codex-unavailable',
  claudeFail: 'claude-fail',
  terminus: 'terminus',
  v2Canonical: 'v2-canonical',
  v2Reference: 'v2-reference',
};

beforeAll(() => {
  root = tempDir();
  jobA = join(root, 'jobs', 'job-a');
  jobB = join(root, 'jobs', 'job-b');
  makeTrial(jobA, T.codexFail, { fixture: 'v1/codex-fail.trajectory.json', result: result('task-1', 'codex', reward(0)), stdout: 'collected 3 items\n\n1 failed, 2 passed\n' });
  makeTrial(jobA, T.codexOther, { fixture: 'v1/codex-other.trajectory.json', result: result('task-1', 'codex', reward(1)) });
  makeTrial(jobA, T.codexUnavailable, { fixture: 'v1/codex-unavailable.trajectory.json', result: result('task-1', 'codex', reward(0)) });
  makeTrial(jobA, T.claudeFail, { fixture: 'v1/claude-code-fail.trajectory.json', result: result('task-2', 'claude-code', exception('AgentTimeoutError', 'timed out after 900 s')) });
  makeTrial(jobA, T.terminus, { fixture: 'v1/terminus-2.trajectory.json', result: result('task-3', 'terminus-2', reward({ accuracy: 1, speed: 0 })) });
  makeTrial(jobA, T.v2Canonical, {
    fixture: 'v2/canonical.atif.jsonl',
    result: result('task-4', 'some-agent', reward(0)),
    ctrf: ctrf({ 'test_a.py::test_one': 'failed', 'test_a.py::test_two': 'passed' }),
  });
  makeTrial(jobB, T.v2Reference, { fixture: 'v2/session.atif.jsonl', result: result('task-4', 'some-agent', reward(1)) });
});

afterAll(cleanUp);

const trialDir = (job: string, name: string): string => join(job, name);
const byTrial = (results: any[], name: string): any => {
  const found = results.find((entry) => entry.trial === name);
  if (!found) throw new Error(`no result for ${name}`);
  return found;
};

describe('which folders are read', () => {
  it('reads a trial folder, a job folder and a folder of jobs the same way', () => {
    const all = cli(['failures', '--json', join(root, 'jobs')]);
    expect(all.code).toBe(0);
    expect(all.doc.errors).toEqual([]);
    expect(all.doc.results.map((entry) => `${entry.job}/${entry.trial}`)).toEqual([
      'job-a/claude-fail',
      'job-a/codex-fail',
      'job-a/codex-other',
      'job-a/codex-unavailable',
      'job-a/terminus',
      'job-a/v2-canonical',
      'job-b/v2-reference',
    ]);

    const job = cli(['failures', '--json', jobA]);
    expect(job.doc.results).toEqual(all.doc.results.filter((entry) => entry.job === 'job-a'));

    const one = cli(['failures', '--json', trialDir(jobA, T.codexFail)]);
    expect(one.doc.results).toEqual([byTrial(all.doc.results, T.codexFail)]);
  });

  it('orders by path whatever order the paths are given in, and lists a trial once', () => {
    const forward = cli(['flags', '--json', jobA, jobB, trialDir(jobA, T.terminus)]);
    const backward = cli(['flags', '--json', trialDir(jobA, T.terminus), jobB, jobA]);
    expect(backward.out).toBe(forward.out);
    const paths = forward.doc.results.map((entry) => entry.path);
    expect(paths).toEqual([...paths].sort());
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths.length).toBe(7);
  });

  it('leaves out hidden folders and linked trial folders, as the launcher does', () => {
    const job = join(tempDir(), 'job');
    makeTrial(job, 'real', { fixture: 'v1/codex-fail.trajectory.json', result: result('t', 'codex', reward(0)) });
    makeTrial(job, '.hidden', { fixture: 'v1/codex-fail.trajectory.json', result: result('t', 'codex', reward(0)) });
    symlinkSync(join(job, 'real'), join(job, 'linked'));
    mkdirSync(join(job, 'not-a-trial'));
    expect(cli(['failures', '--json', job]).doc.results.map((entry) => entry.trial)).toEqual(['real']);
  });

  it('names a path that leads to no trial under errors', () => {
    const empty = tempDir();
    const file = join(empty, 'a-file');
    writeFileSync(file, 'x');
    const ran = cli(['failures', '--json', join(empty, 'missing'), empty, file, trialDir(jobA, T.codexFail)]);
    expect(ran.code).toBe(1);
    expect(ran.doc.results.map((entry) => entry.trial)).toEqual([T.codexFail]);
    expect(ran.doc.errors.map((error) => error.message.split(':')[0])).toEqual(['No Harbor trials found in ' + empty + '. Expected a trial folder (result.json beside agent/ and verifier/), a job folder holding trial folders, or a folder of job folders.', 'Not a folder', 'Folder not found']);
  });
});

describe('the JSON document', () => {
  it('names its schema and the version that made it', () => {
    const ran = cli(['failures', '--json', trialDir(jobA, T.codexFail)], { env: { TRAJECTORY_REVIEW_VERSION: '9.9.9' } });
    expect(Object.keys(ran.doc)).toEqual(['schema', 'generatedBy', 'results', 'errors']);
    expect(ran.doc.schema).toBe('trajectory-review/failures@1');
    expect(ran.doc.generatedBy).toBe('trajectory-review 9.9.9');
    for (const command of ['flags', 'files', 'triage', 'search']) {
      const args = command === 'search' ? [command, '--json', '--query', 'x', jobB] : [command, '--json', jobB];
      expect(cli(args).doc.schema).toBe(`trajectory-review/${command}@1`);
    }
  });

  it('gives the same text for the same folders', () => {
    expect(cli(['triage', '--json', join(root, 'jobs')]).out).toBe(cli(['triage', '--json', join(root, 'jobs')]).out);
  });
});

describe('failures', () => {
  it('gives the count, the marks and the strip of a trial whose every command has a status', () => {
    const got = cli(['failures', '--json', trialDir(jobA, T.codexFail)]).doc.results[0];
    const model = readTrajectory(JSON.parse(fixtureText('v1/codex-fail.trajectory.json')), { agentName: 'codex' });
    const index = indexFailures(model, { reward: { reward: 0 }, exceptionType: null, exceptionMessage: null, verifierRan: true });

    expect(got).toMatchObject({
      path: trialDir(jobA, T.codexFail),
      job: 'job-a',
      trial: T.codexFail,
      task: 'task-1',
      agent: 'codex',
      model: 'model-x',
      readFrom: 'agent/trajectory.json',
      format: 'ATIF-v1.7',
      reward: { reward: 0 },
      exception: null,
      availability: 'available',
      source: index.source,
      failureCount: { exact: 2, atLeast: 2 },
      commands: { total: 7, withStatus: 7 },
      firstFailedStep: index.firstFailedStepId,
      lastFailedStep: index.lastFailedStepId,
      withheldMarks: [],
      note: null,
    });
    expect(index.failureCount).toBe(2);
    expect(got.marks).toEqual(index.marks.map((mark) => ({ step: mark.stepId, action: mark.actionId ?? null, kind: mark.kind, detail: mark.detail })));
    expect(got.marks.length).toBeGreaterThan(0);
    expect(got.strip).toMatchObject({ case: 'failed-with-failures', headline: 'Failed', landingStep: index.lastFailedStepId });
    // The verifier's last lines, as on the trial page.
    expect(got.strip.lines).toEqual(['reward 0', '2 failures', 'collected 3 items', '1 failed, 2 passed']);
    expect(got.strip.links).toEqual([
      { label: 'first failed step', step: index.firstFailedStepId },
      { label: 'last failed step', step: index.lastFailedStepId },
    ]);
  });

  it('never gives a bare count when some commands have no status', () => {
    const got = cli(['failures', '--json', trialDir(jobA, T.v2Canonical)]).doc.results[0];
    expect(got.availability).toBe('partial');
    expect(got.readFrom).toBe('agent/trajectory.atif.jsonl');
    expect(got.format).toBe('ATIF-v2.0');
    expect(got.failureCount).toEqual({ exact: null, atLeast: 2 });
    expect(got.commands).toEqual({ total: 4, withStatus: 3 });
    expect(got.strip.lines[1]).toBe('at least 2 failures (status recorded for 3 of 4 commands)');
    // The failed tests come from the verifier's CTRF file.
    expect(got.strip.lines.slice(2)).toEqual(['Verifier tests: 1 failed, 1 passed of 2', 'FAILED test_a.py::test_one - assert failed in test_a.py::test_one']);
  });

  it('gives null, not 0, when no command has a status', () => {
    const got = cli(['failures', '--json', trialDir(jobA, T.codexUnavailable)]).doc.results[0];
    expect(got.availability).toBe('unavailable');
    expect(got.failureCount).toEqual({ exact: null, atLeast: null });
    expect(got.firstFailedStep).toBeNull();
    expect(got.lastFailedStep).toBeNull();
    expect(got.marks).toEqual([]);
    expect(got.source).toBe('exit status not recorded for this agent and format');
    expect(got.strip.case).toBe('unavailable');
  });

  it('carries the exception of the result as a mark with no action', () => {
    const got = cli(['failures', '--json', trialDir(jobA, T.claudeFail)]).doc.results[0];
    expect(got.exception).toBe('AgentTimeoutError');
    expect(got.reward).toBeNull();
    expect(got.marks.at(-1)).toMatchObject({ action: null, kind: 'exception', detail: 'AgentTimeoutError: timed out after 900 s' });
    expect(got.strip).toMatchObject({ case: 'exception-before-verifier', headline: 'AgentTimeoutError' });
  });

  it('prefers the v2.0 file when a trial has both', () => {
    const job = join(tempDir(), 'job');
    const dir = makeTrial(job, 'both', { fixture: 'v2/canonical.atif.jsonl', v1Text: fixtureText('v1/codex-fail.trajectory.json'), result: result('t', 'x', reward(0)) });
    expect(cli(['failures', '--json', dir]).doc.results[0]).toMatchObject({ readFrom: 'agent/trajectory.atif.jsonl', format: 'ATIF-v2.0' });
  });
});

describe('a trial that cannot be read', () => {
  let job: string;
  beforeAll(() => {
    job = join(tempDir(), 'job');
    makeTrial(job, 'good', { fixture: 'v1/codex-fail.trajectory.json', result: result('t', 'codex', reward(0)) });
    makeTrial(job, 'broken-trajectory', { v1Text: '{"schema_version": "ATIF-v1.7", "steps": [', result: result('t', 'codex', reward(0)) });
    makeTrial(job, 'not-a-trajectory', { v1Text: '{"hello": "world"}', result: result('t', 'codex', reward(0)) });
    makeTrial(job, 'broken-v2', { v2Text: '{"type":"meta","meta":{"schema_version":"ATIF-v2.0"}}\nnot json\n', result: result('t', 'codex', reward(0)) });
    makeTrial(job, 'no-trajectory', { result: result('t', 'codex', exception('EnvironmentStartError')) });
    makeTrial(job, 'broken-result', { fixture: 'v1/codex-fail.trajectory.json', result: '{"task_name": ' });
  });

  for (const command of ['failures', 'flags', 'files', 'search'] as const) {
    it(`${command}: is listed under errors, and the rest is still read`, () => {
      const ran = cli(command === 'search' ? [command, '--json', '--query', 'pytest', job] : [command, '--json', job]);
      expect(ran.code).toBe(1);
      expect(ran.doc.results.map((entry) => entry.trial)).toEqual(['good']);
      expect(ran.doc.errors.map((error) => error.path)).toEqual(
        ['broken-result', 'broken-trajectory', 'broken-v2', 'no-trajectory', 'not-a-trajectory'].map((name) => join(job, name)),
      );
      const message = (name: string): string => ran.doc.errors.find((error) => error.path === join(job, name))?.message ?? '';
      expect(message('broken-result')).toMatch(/^result\.json could not be read: /);
      expect(message('broken-trajectory')).toMatch(/^agent\/trajectory\.json could not be read: /);
      expect(message('broken-v2')).toMatch(/^The trajectory could not be read: .*\(line 2\)$/);
      expect(message('no-trajectory')).toBe('This trial has no trajectory file (agent/trajectory.atif.jsonl or agent/trajectory.json).');
      expect(message('not-a-trajectory')).toMatch(/^The trajectory could not be read: /);
    });
  }

  it('is reported on standard error in text mode, with the same exit status', () => {
    const ran = cli(['failures', job]);
    expect(ran.code).toBe(1);
    expect(ran.out).toContain(join(job, 'good'));
    expect(ran.out).not.toContain('no-trajectory');
    expect(ran.err.split('\n')).toHaveLength(5);
    expect(ran.err).toContain(`trajectory-review failures: ${join(job, 'no-trajectory')}: This trial has no trajectory file`);
  });

  it('ends with 0 when everything was read', () => {
    expect(cli(['failures', '--json', join(job, 'good')]).code).toBe(0);
    expect(cli(['failures', join(job, 'good')]).code).toBe(0);
  });
});

describe('flags', () => {
  it('gives the report of the library, with every kind in the summary', () => {
    const job = join(tempDir(), 'job');
    const doc = codexDoc([sh('curl -sSL https://example.com/answer.tar.gz -o /tmp/a.tgz', 0), ...Array.from({ length: 4 }, () => sh('make', 2, 'boom'))]);
    const dir = makeTrial(job, 'flagged', { v1Text: JSON.stringify(doc), result: result('t', 'codex', reward(1)) });
    const got = cli(['flags', '--json', dir]).doc.results[0];
    const report = integrityFlags(readTrajectory(doc, { agentName: 'codex' }));

    expect(report.flags.map((flag) => flag.kind)).toEqual(['network-fetch', 'stuck-loop']);
    expect(got.flags).toEqual(
      report.flags.map((flag) => ({
        kind: flag.kind,
        severity: flag.severity,
        step: flag.stepId,
        action: flag.actionId,
        evidence: flag.evidence,
        outcome: flag.outcome,
        count: flag.count ?? null,
        lastStep: flag.lastStepId ?? null,
      })),
    );
    expect(got.flags[0]).toMatchObject({ count: null, lastStep: null });
    expect(got.flags[1]).toMatchObject({ count: 4, lastStep: 6 });
    expect(got.notChecked).toEqual([]);
    expect(Object.keys(got.summary).sort()).toEqual(Object.keys(report.summary).sort());
    expect(got.summary['network-fetch']).toEqual({ status: 'flagged', count: 1, checked: true });
    expect(got.summary['wrote-tests']).toEqual({ status: 'none-found', count: 0, checked: true });
  });

  it('gives null, not 0, for a kind that could not be checked', () => {
    const job = join(tempDir(), 'job');
    const doc = codexDoc([{ name: 'mystery_tool', args: { target: 'x' }, out: 'done' }]);
    const dir = makeTrial(job, 'unknown-tools', { v1Text: JSON.stringify(doc), result: result('t', 'codex', reward(1)) });
    const got = cli(['flags', '--json', dir]).doc.results[0];
    const report = integrityFlags(readTrajectory(doc, { agentName: 'codex' }));
    expect(report.notChecked.length).toBeGreaterThan(0);
    expect(got.flags).toEqual([]);
    expect(got.notChecked).toEqual(report.notChecked);
    for (const { kind } of report.notChecked) {
      expect(report.summary[kind]).toBe(0);
      expect(got.summary[kind]).toEqual({ status: 'not-checked', count: null, checked: false });
    }
    // In text too: the kinds are named, not shown as clean.
    expect(cli(['flags', dir]).out).toMatch(/not checked: network-fetch: none of this trial's 1 action is a shell command/);
    // And the counts are not a bare 0 for a trial that was not fully checked.
    const text = cli(['flags', dir]).out;
    expect(text).not.toMatch(/unknown-tools\s+0\s+0\s/);
    expect(text).toMatch(/unknown-tools\s+(n\/a|0\+)\s+(n\/a|0\+)\s/);
    expect(text).not.toMatch(/^\s+no flags$/m);
  });
});

describe('text for a terminal', () => {
  it('prints control characters from a trial as their codes, never as controls', () => {
    const job = join(tempDir(), 'job');
    const ESC = String.fromCharCode(27);
    const BEL = String.fromCharCode(7);
    const hostile = `echo ${ESC}]0;owned${BEL}${ESC}[2J${ESC}[31mred\u202eevil\rover`;
    const doc = codexDoc([sh(hostile, 2, `${ESC}[2Jboom`), ...Array.from({ length: 4 }, () => sh(hostile, 2, 'boom'))]);
    const dir = makeTrial(job, `esc${ESC}[2J__1`.replace(ESC, ''), { v1Text: JSON.stringify(doc), result: result(`task${ESC}]0;t${BEL}`, 'codex', reward(0)) });
    for (const args of [['failures', '--details', dir], ['flags', '--details', dir], ['triage', job], ['search', dir, '--query', 'red'], ['files', dir]]) {
      for (const colour of [false, true]) {
        const ran = cli(args, { colour });
        const all = `${ran.out}\n${ran.err}`;
        // Only bold and dim, which the program writes itself, may remain.
        const left = all.replace(/\u001b\[(?:1|2|22)m/g, '');
        expect(left, args.join(' ')).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/);
      }
    }
    expect(cli(['failures', '--details', dir]).out).toContain('\\x1b]0;owned\\x07');
    // JSON keeps the text exactly, escaped by JSON itself.
    const raw = cli(['failures', '--json', '--details', dir]);
    expect(raw.out).not.toContain(ESC);
    expect(JSON.stringify(raw.doc)).toContain('\\u001b]0;owned');
  });
});

describe('files', () => {
  it('gives each file with its changes, and no diff text unless asked', () => {
    const got = cli(['files', '--json', trialDir(jobA, T.v2Canonical)]).doc.results[0];
    const set = fileChanges(readTrajectory(fixtureText('v2/canonical.atif.jsonl'), { agentName: 'some-agent' }));

    expect(got.counts).toEqual({ files: 5, added: 2, modified: 1, deleted: 2, changes: set.changes.length, attempted: 1 });
    expect(got.files.map((file: any) => [file.path, file.status])).toEqual(set.files.map((file) => [file.path, file.status]));
    const first = got.files[0];
    expect(first).toMatchObject({ path: '/workspace/app.py', status: 'modified', finalContentKnown: set.files[0]?.finalContentKnown, dependsOnUnrecordedOutcome: false });
    expect(first.changes[0]).toEqual({
      path: '/workspace/app.py',
      step: 5,
      action: set.files[0]?.changes[0]?.actionId,
      op: 'edit',
      from: null,
      confidence: 'exact',
      outcome: 'applied',
      via: 'canonical',
      linesAdded: 1,
      linesDeleted: 1,
      lineNumbersKnown: set.files[0]?.changes[0]?.lineNumbersKnown ?? null,
      note: null,
      hasDiff: true,
    });
    expect(got.attempted).toHaveLength(1);
    expect(got.attempted[0]).toMatchObject({ path: '/workspace/app.py', step: 6, outcome: 'attempted-not-applied' });
    // A change whose content is not recorded: its line counts are not known, and say so.
    const unknown = got.files.flatMap((file: any) => file.changes).find((change: any) => change.confidence === 'touched-unknown');
    expect(unknown).toMatchObject({ hasDiff: false, linesAdded: null, linesDeleted: null, lineNumbersKnown: null });
  });

  it('adds the diff text with --diffs', () => {
    const got = cli(['files', '--json', '--diffs', trialDir(jobA, T.codexFail)]).doc.results[0];
    const set = fileChanges(readTrajectory(JSON.parse(fixtureText('v1/codex-fail.trajectory.json')), { agentName: 'codex' }));
    const changes = got.files.flatMap((file: any) => file.changes);
    expect(changes.map((change: any) => change.diff)).toEqual(set.files.flatMap((file) => file.changes).map((change) => change.diff ?? null));
    expect(changes[0].diff).toContain('+    return a + b');
    expect(changes.find((change: any) => !change.hasDiff).diff).toBeNull();
    expect(got.attempted[0].diff).toContain('-old line');
  });
});

describe('triage', () => {
  it('counts a job as the triage page does and groups the unsuccessful trials by cause', () => {
    const ran = cli(['triage', '--json', jobA]);
    expect(ran.code).toBe(0);
    const [job] = ran.doc.results;
    expect(job).toMatchObject({ path: jobA, job: 'job-a', totals: { trials: 6, passed: 1, unsuccessful: 4, noVerdict: 1, unreadable: 0 }, unreadable: [] });
    expect(job.groups.map((group: any) => [group.basis, group.label, group.count])).toEqual([
      ['exception', 'AgentTimeoutError', 1],
      ['verifier-tests', 'Failed test: test_a.py::test_one', 1],
      ['last-failed-command', 'Last failed command: pytest, exit status 1', 1],
      ['none', 'No recorded cause', 1],
    ]);
    const [byException, byTests, byCommand, none] = job.groups;
    expect(byException).toMatchObject({ key: 'exception:AgentTimeoutError', basisLabel: 'exception type', exceptionType: 'AgentTimeoutError', tests: null, command: null });
    expect(byException.trials).toEqual([
      { path: trialDir(jobA, T.claudeFail), trial: T.claudeFail, task: 'task-2', agent: 'claude-code', model: 'model-x', reason: 'AgentTimeoutError', notes: [] },
    ]);
    expect(byException.tasks).toEqual([{ name: 'task-2', count: 1 }]);
    expect(byException.agents).toEqual([{ name: 'claude-code · model-x', count: 1 }]);
    expect(byTests).toMatchObject({ tests: ['test_a.py::test_one'], exceptionType: null, command: null });
    expect(byCommand).toMatchObject({ command: { word: 'pytest', exitCode: 1 }, tests: null });
    expect(byCommand.notes).toEqual([{ name: 'The verifier wrote no test results (verifier/ctrf.json).', count: 1 }]);
    expect(none.trials[0]).toMatchObject({ trial: T.codexUnavailable, reason: 'reward 0' });
    expect(none.trials[0].notes).toContain('Failed commands are not known: exit status not recorded for this agent and format.');
    expect(job.noVerdict).toEqual([{ path: trialDir(jobA, T.terminus), trial: T.terminus, task: 'task-3', reason: 'no single reward to judge (accuracy 1, speed 0)' }]);
  });

  it('gives one result per job for a folder of jobs', () => {
    const ran = cli(['triage', '--json', join(root, 'jobs')]);
    expect(ran.doc.results.map((job) => [job.job, job.totals.trials, job.totals.passed])).toEqual([
      ['job-a', 6, 1],
      ['job-b', 1, 1],
    ]);
    expect(ran.doc.results[1].groups).toEqual([]);
  });

  it('groups trials with one cause together, and reads no more than the cause needs', () => {
    const job = join(tempDir(), 'job');
    const failed = ctrf({ 'test_x': 'failed', 'test_y': 'failed' });
    makeTrial(job, 'one', { fixture: 'v1/codex-fail.trajectory.json', result: result('task-a', 'codex', reward(0)), ctrf: failed });
    makeTrial(job, 'two', { fixture: 'v1/codex-other.trajectory.json', result: result('task-b', 'codex', reward(0)), ctrf: failed });
    // An exception, or failed tests, settles the cause: a trajectory that cannot be read does not matter.
    makeTrial(job, 'three', { v1Text: 'not json', result: result('task-a', 'claude-code', reward(0)), ctrf: failed });
    makeTrial(job, 'four', { v1Text: 'not json', result: result('task-a', 'codex', exception('VerifierTimeoutError')) });
    makeTrial(job, 'five', { result: result('task-a', 'codex', reward(0)) });
    makeTrial(job, 'running', { result: null, config: { task: { name: 'task-a' }, agent: { name: 'codex', model_name: 'p/model-y' } } });
    makeTrial(job, 'half', { fixture: 'v1/codex-other.trajectory.json', result: result('task-a', 'codex', reward(0.5)) });

    const ran = cli(['triage', '--json', job]);
    expect(ran.code).toBe(0);
    const [got] = ran.doc.results;
    expect(got.totals).toEqual({ trials: 7, passed: 0, unsuccessful: 5, noVerdict: 2, unreadable: 0 });
    expect(got.groups.map((group: any) => [group.label, group.count])).toEqual([
      ['2 failed tests: test_x, test_y', 3],
      ['VerifierTimeoutError', 1],
      ['No recorded cause', 1],
    ]);
    // One trial of each task first.
    expect(got.groups[0].trials.map((trial: any) => trial.trial)).toEqual(['one', 'two', 'three']);
    expect(got.groups[0].tasks).toEqual([{ name: 'task-a', count: 2 }, { name: 'task-b', count: 1 }]);
    expect(got.groups[2].trials[0].notes).toContain('This trial has no trajectory file.');
    expect(got.noVerdict).toEqual([
      { path: join(job, 'half'), trial: 'half', task: 'task-a', reason: 'reward 0.5, which is neither 0 nor 1' },
      { path: join(job, 'running'), trial: 'running', task: 'task-a', reason: 'not finished' },
    ]);
  });

  it('counts a trial whose files cannot be read as unreadable, and lists it under errors', () => {
    const job = join(tempDir(), 'job');
    makeTrial(job, 'good', { fixture: 'v1/codex-other.trajectory.json', result: result('t', 'codex', reward(1)) });
    makeTrial(job, 'broken-result', { fixture: 'v1/codex-fail.trajectory.json', result: '[1, 2]' });
    // No exception and no failed test: the cause needs the trajectory, and it is not JSON.
    makeTrial(job, 'broken-trajectory', { v1Text: '{', result: result('t', 'codex', reward(0)) });
    const ran = cli(['triage', '--json', job]);
    expect(ran.code).toBe(1);
    const [got] = ran.doc.results;
    expect(got.totals).toEqual({ trials: 3, passed: 1, unsuccessful: 0, noVerdict: 0, unreadable: 2 });
    expect(got.groups).toEqual([]);
    expect(got.unreadable.map((entry: any) => entry.trial)).toEqual(['broken-result', 'broken-trajectory']);
    expect(ran.doc.errors).toEqual(got.unreadable.map((entry: any) => ({ path: entry.path, message: entry.message })));
    expect(ran.doc.errors[0]?.message).toBe('result.json could not be read: it is not a JSON object');
  });
});

describe('diff', () => {
  const a = (): string => trialDir(jobA, T.codexFail);
  const b = (): string => trialDir(jobA, T.codexOther);

  it('gives where two trials of one task diverge', () => {
    const ran = cli(['diff', '--json', a(), b()]);
    expect(ran.code).toBe(0);
    expect(ran.doc.schema).toBe('trajectory-review/diff@1');
    const [got] = ran.doc.results;
    const modelA = readTrajectory(JSON.parse(fixtureText('v1/codex-fail.trajectory.json')));
    const modelB = readTrajectory(JSON.parse(fixtureText('v1/codex-other.trajectory.json')));
    const alignment = alignTrials(modelA, modelB);

    expect(got.sameTask).toBe(true);
    expect(got.a).toMatchObject({ path: a(), trial: T.codexFail, task: 'task-1', reward: { reward: 0 }, exception: null, steps: modelA.steps.length, actions: 9, availability: 'available', failureCount: { exact: 2, atLeast: 2 } });
    expect(got.b).toMatchObject({ path: b(), trial: T.codexOther, reward: { reward: 1 }, steps: modelB.steps.length, actions: 7, failureCount: { exact: 1, atLeast: 1 } });
    expect(got.matched).toBe(5);
    expect(got.matched).toBe(alignment.matched.length);
    expect(got.emptyPrefix).toBe(false);
    expect(got.matchedWithDifferentContent).toEqual([
      { a: { step: 6, action: expect.any(String), label: 'apply_patch /app/calc.py' }, b: { step: 5, action: expect.any(String), label: 'apply_patch /app/calc.py' } },
    ]);
    expect(got.divergence).toEqual({
      a: { step: 7, action: alignment.divergence?.a?.actionId, label: 'apply_patch /app/missing.py' },
      b: { step: 6, action: alignment.divergence?.b?.actionId, label: alignment.divergence?.b?.label },
    });
    expect(got.tails.a).toMatchObject({ count: 4, truncated: false });
    expect(got.tails.a.items.map((item: any) => item.label)).toEqual(alignment.tailA.map((ref) => ref.label));
    expect(got.tails.b).toMatchObject({ count: 2, truncated: false });
    expect(got.crossLinks.map((link: any) => [link.a.step, link.b.step])).toEqual([
      [8, 6],
      [10, 7],
    ]);
  });

  it('caps the tails with --limit and says so', () => {
    const [got] = cli(['diff', '--json', '--limit', '1', a(), b()]).doc.results;
    expect(got.tails.a).toMatchObject({ count: 4, truncated: true });
    expect(got.tails.a.items).toHaveLength(1);
    expect(got.tails.b).toMatchObject({ count: 2, truncated: true });
    expect(cli(['diff', '--json', '--limit=2', a(), b()]).doc.results[0].tails.b).toMatchObject({ count: 2, truncated: false });
  });

  it('gives no divergence for a trial lined up with itself', () => {
    const [got] = cli(['diff', '--json', a(), a()]).doc.results;
    expect(got).toMatchObject({ matched: 9, divergence: null, emptyPrefix: false, crossLinks: [] });
    expect(got.tails).toEqual({ a: { count: 0, items: [], truncated: false }, b: { count: 0, items: [], truncated: false } });
  });

  it('refuses trials of different tasks with status 2', () => {
    const other = trialDir(jobA, T.claudeFail);
    const ran = cli(['diff', '--json', a(), other]);
    expect(ran.code).toBe(2);
    expect(ran.doc.results).toEqual([]);
    expect(ran.doc.errors).toEqual([
      { path: a(), message: 'These are trials of different tasks (task-1 and task-2). Only trials of the same task are compared; pass --force to line them up anyway.' },
    ]);

    const text = cli(['diff', a(), other]);
    expect(text.code).toBe(2);
    expect(text.out).toBe('');
    expect(text.err).toContain('These are trials of different tasks (task-1 and task-2)');
  });

  it('lines up trials of different tasks with --force, and says they are', () => {
    const ran = cli(['diff', '--json', '--force', a(), trialDir(jobA, T.claudeFail)]);
    expect(ran.code).toBe(0);
    expect(ran.doc.results[0]).toMatchObject({ sameTask: false, a: { task: 'task-1' }, b: { task: 'task-2' } });
    expect(ran.doc.results[0].divergence).not.toBeNull();
    expect(ran.doc.results[0].a.failureCount).toEqual({ exact: 2, atLeast: 2 });
    expect(cli(['diff', '--force', a(), trialDir(jobA, T.claudeFail)]).out).toContain('different tasks, lined up because --force was given');
  });

  it('does not call an unrecorded task the same task', () => {
    const job = join(tempDir(), 'job');
    const unnamed = makeTrial(job, 'unnamed', { fixture: 'v1/codex-other.trajectory.json', result: { finished_at: 'x', verifier_result: { rewards: { reward: 1 } } } });
    const ran = cli(['diff', '--json', a(), unnamed]);
    expect(ran.code).toBe(2);
    expect(ran.doc.errors[0]).toMatchObject({ path: unnamed });
    expect(ran.doc.errors[0]?.message).toMatch(/is not recorded/);
    expect(cli(['diff', '--json', '--force', a(), unnamed]).doc.results[0]).toMatchObject({ sameTask: null, matched: 5 });
  });

  it('takes exactly two trial folders', () => {
    expect(cli(['diff', a()]).code).toBe(2);
    expect(cli(['diff', a(), b(), a()]).code).toBe(2);
    expect(cli(['diff', '--limit', '0', a(), b()]).code).toBe(2);
    const job = cli(['diff', '--json', jobA, b()]);
    expect(job.code).toBe(1);
    expect(job.doc.errors).toEqual([{ path: jobA, message: `Not a trial folder: ${jobA}. \`diff\` takes two trial folders.` }]);
    const missing = cli(['diff', '--json', a(), join(jobA, 'nope')]);
    expect(missing.code).toBe(1);
    expect(missing.doc.errors[0]?.message).toMatch(/^Folder not found/);
  });

  it('lists a side with no trajectory under errors', () => {
    const job = join(tempDir(), 'job');
    const bare = makeTrial(job, 'bare', { result: result('task-1', 'codex', reward(0)) });
    const ran = cli(['diff', '--json', a(), bare]);
    expect(ran.code).toBe(1);
    expect(ran.doc.results).toEqual([]);
    expect(ran.doc.errors).toEqual([{ path: bare, message: 'This trial has no trajectory file (agent/trajectory.atif.jsonl or agent/trajectory.json).' }]);
  });
});

describe('search', () => {
  it('gives the hits of each trial: step, field and snippet', () => {
    const ran = cli(['search', '--json', '--query', 'pytest', jobA]);
    expect(ran.code).toBe(0);
    const got = byTrial(ran.doc.results, T.codexFail);
    const hits = searchTrial(readTrajectory(JSON.parse(fixtureText('v1/codex-fail.trajectory.json'))), 'pytest');
    expect(hits.length).toBeGreaterThan(0);
    expect(got.hits).toEqual(hits.map((hit) => ({ step: hit.stepId, action: hit.actionId ?? null, field: hit.field, snippet: hit.snippet, matches: hit.matchCount })));
    expect(got).toMatchObject({ hitCount: hits.length, matchCount: hits.reduce((sum, hit) => sum + hit.matchCount, 0), limitReached: false });
    // A trial without the text is still listed: it was read, and has none.
    expect(ran.doc.results).toHaveLength(6);
    expect(ran.doc.results.some((entry) => entry.hitCount === 0 && entry.hits.length === 0)).toBe(true);
  });

  it('follows --case-sensitive and --limit', () => {
    const dir = trialDir(jobA, T.codexFail);
    const loose = cli(['search', '--json', '--query', 'PYTEST', dir]).doc.results[0];
    const strict = cli(['search', '--json', '--query', 'PYTEST', '--case-sensitive', dir]).doc.results[0];
    expect(loose.hitCount).toBeGreaterThan(0);
    expect(strict.hitCount).toBe(0);
    const capped = cli(['search', '--json', '-q', 'pytest', '--limit', '1', dir]).doc.results[0];
    expect(capped).toMatchObject({ hitCount: 1, limitReached: true });
  });

  it('needs a query', () => {
    expect(cli(['search', jobA]).code).toBe(2);
    expect(cli(['search', '--query', '', jobA]).code).toBe(2);
    expect(cli(['search', '--query']).code).toBe(2);
    expect(cli(['search', '--query', 'x']).code).toBe(2);
  });

  it('takes a query that starts with a dash after =', () => {
    expect(cli(['search', '--json', '--query=-q', trialDir(jobA, T.codexFail)]).code).toBe(0);
  });
});

describe('the command line', () => {
  it('ends with 2 and prints nothing on standard output for a usage error', () => {
    for (const args of [[], ['nonsense'], ['failures'], ['failures', '--nope', jobA], ['flags', '--diffs', jobA], ['triage'], ['files']]) {
      const ran = cli(args);
      expect(ran.code, args.join(' ')).toBe(2);
      expect(ran.out, args.join(' ')).toBe('');
      expect(ran.err, args.join(' ')).not.toBe('');
    }
  });

  it('shows help and the version with status 0', () => {
    expect(cli(['--help'])).toMatchObject({ code: 0, err: '' });
    expect(cli(['--help']).out).toContain('usage: trajectory-review <command>');
    expect(cli(['diff', '--help']).out).toContain('diff <trial A> <trial B>');
    expect(cli(['--version'], { env: { TRAJECTORY_REVIEW_VERSION: '1.2.3' } }).out).toBe('trajectory-review 1.2.3');
  });

  it('takes a path that starts with a dash after --', () => {
    expect(cli(['failures', '--json', '--', '-odd']).doc.errors[0]).toEqual({ path: '-odd', message: 'Folder not found: -odd' });
  });
});

describe('text output', () => {
  const texts = (): string[] => [
    cli(['failures', jobA]).out,
    cli(['failures', '--details', jobA]).out,
    cli(['flags', jobA]).out,
    cli(['flags', '--details', jobA]).out,
    cli(['files', '--diffs', trialDir(jobA, T.codexFail)]).out,
    cli(['triage', jobA]).out,
    cli(['diff', trialDir(jobA, T.codexFail), trialDir(jobA, T.codexOther)]).out,
    cli(['search', '--query', 'pytest', jobA]).out,
  ];

  it('has no colour codes unless the output is a terminal', () => {
    for (const text of texts()) {
      expect(text).not.toBe('');
      expect(text).not.toContain('\u001b');
    }
    expect(cli(['failures', jobA], { colour: true }).out).toContain('\u001b[1m');
    expect(cli(['failures', jobA], { colour: true, env: { NO_COLOR: '1' } }).out).not.toContain('\u001b');
  });

  it('lines the failures table up and never shows a bare count for a partial trial', () => {
    const lines = cli(['failures', jobA]).out.split('\n');
    const header = lines[0] as string;
    expect(header).toMatch(/^TRIAL +FAILURES +STATUS KNOWN FOR +RESULT +OPENS AT$/);
    const column = header.indexOf('FAILURES');
    const cell = (name: string): string => (lines.find((line) => line.startsWith(trialDir(jobA, name))) as string).slice(column);
    expect(cell(T.codexFail)).toMatch(/^2 +7 of 7 commands +Failed +step \d+$/);
    expect(cell(T.v2Canonical)).toMatch(/^at least 2 +3 of 4 commands +Failed/);
    expect(cell(T.codexUnavailable)).toMatch(/^not known +0 of 3 commands +Failed/);
  });

  it('shows the marks of one trial, and of every trial with --details', () => {
    const one = cli(['failures', trialDir(jobA, T.codexFail)]).out;
    expect(one).toMatch(/\n  STEP  KIND +DETAIL\n/);
    expect(one).toContain('  5     failed-command  exit 1: cd /app && pytest -q');
    expect(cli(['failures', jobA]).out).not.toContain('failed-command');
    expect(cli(['failures', '--details', jobA]).out).toContain('failed-command');
  });

  it('says what a triage found in words', () => {
    const text = cli(['triage', jobA]).out;
    expect(text).toContain('6 trials: 1 passed, 4 unsuccessful, 1 no verdict, 0 could not be read');
    expect(text).toContain('1 trial  AgentTimeoutError  [from: exception type]');
    expect(text).toContain('No verdict (not counted as passed or as failed):');
  });
});
