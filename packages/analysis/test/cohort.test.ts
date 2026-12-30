import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { DEFAULT_COHORT_LIMIT, DEFAULT_COHORT_SHARE, compareAgainst } from '../src/cohort';
import type { TrialModel } from '../src/model';
import { readTrajectory } from '../src/read';
import { claudeTrial, codexTrial, sh } from './helpers';

const ls = sh('ls /app', 0);
const cat = sh('cat /app/calc.py', 0);
const test = sh('pytest -q', 1);
const fix = sh("sed -i 's/-/+/' /app/calc.py", 0);

/** A trial with a user step and no agent step at all. */
function emptyTrial(): TrialModel {
  return readTrajectory({ schema_version: 'ATIF-v1.7', agent: { name: 'codex' }, steps: [{ step_id: 1, source: 'user', message: 'task' }] });
}

describe('compareAgainst', () => {
  it('reports, for each other trial, the shared prefix and where each side first differs', () => {
    const subject = codexTrial([ls, cat, test, fix, test]); // steps 2..6
    const result = compareAgainst(subject, [
      { id: 'same-start', trial: codexTrial([ls, cat, sh('git status', 0), test]) },
      { id: 'different', trial: codexTrial([sh('pwd', 0), ls]) },
      { id: 'two-in-a-step', trial: codexTrial([[ls, cat], test, sh('make', 0)]) }, // ls and cat share step 2
    ]);
    expect(result.subjectActionCount).toBe(5);
    expect(result.others).toEqual([
      { id: 'same-start', matchedPrefix: 2, actionCount: 4, identical: false, subjectDivergenceStepId: 4, otherDivergenceStepId: 4 },
      { id: 'different', matchedPrefix: 0, actionCount: 2, identical: false, subjectDivergenceStepId: 2, otherDivergenceStepId: 2 },
      { id: 'two-in-a-step', matchedPrefix: 3, actionCount: 4, identical: false, subjectDivergenceStepId: 5, otherDivergenceStepId: 4 },
    ]);
  });

  it('counts where the subject usually parts ways with the rest, most common first', () => {
    const subject = codexTrial([ls, cat, test, fix, test]);
    const result = compareAgainst(subject, [
      { id: 'o1', trial: codexTrial([ls, cat, sh('git status', 0)]) }, // differs at the subject's step 4
      { id: 'o2', trial: codexTrial([sh('pwd', 0)]) }, // step 2
      { id: 'o3', trial: codexTrial([ls, cat, sh('make', 0)]) }, // step 4
      { id: 'o4', trial: codexTrial([ls, cat, test, fix, sh('make', 0)]) }, // step 6
      { id: 'o5', trial: codexTrial([ls, cat, sh('make test', 0)]) }, // step 4
      { id: 'o6', trial: codexTrial([ls, sh('make', 0)]) }, // step 3
    ]);
    expect(result.divergenceSteps).toEqual([
      { stepId: 4, count: 3, ids: ['o1', 'o3', 'o5'] },
      // One each: in the subject's own step order.
      { stepId: 2, count: 1, ids: ['o2'] },
      { stepId: 3, count: 1, ids: ['o6'] },
      { stepId: 6, count: 1, ids: ['o4'] },
    ]);
  });

  it('lists what most of the others do and the subject does not, with the share and an example', () => {
    const subject = codexTrial([ls, test]);
    const result = compareAgainst(subject, [
      { id: 'o1', trial: codexTrial([ls, cat, sh('make', 0), test]) },
      { id: 'o2', trial: codexTrial([cat, cat, fix, test]) }, // cat twice: counted once for this trial
      { id: 'o3', trial: codexTrial([ls, fix, cat]) },
      { id: 'o4', trial: codexTrial([ls, sh('git status', 0), sh('make', 0)]) },
      { id: 'o5', trial: codexTrial([ls, sh('make', 0), cat]) },
    ]);
    expect(result.commonInOthersMissingHere).toEqual([
      { key: 'shell:cat /app/calc.py', label: '$ cat /app/calc.py', share: 0.8, count: 4, example: { id: 'o1', stepId: 3 } },
      { key: 'shell:make', label: '$ make', share: 0.6, count: 3, example: { id: 'o1', stepId: 4 } },
      // The sed fix is in 2 of 5 (0.4) and git status in 1 of 5: below the default share of 0.6.
    ]);
    expect(result.commonInOthersMissingHereCut).toBe(0);
    expect(DEFAULT_COHORT_SHARE).toBe(0.6);
  });

  it('takes the share from the options', () => {
    const subject = codexTrial([ls]);
    const others = [
      { id: 'o1', trial: codexTrial([cat, fix]) },
      { id: 'o2', trial: codexTrial([cat]) },
      { id: 'o3', trial: codexTrial([test]) },
    ];
    expect(compareAgainst(subject, others).commonInOthersMissingHere.map((e) => e.label)).toEqual(['$ cat /app/calc.py']);
    expect(compareAgainst(subject, others, { share: 1 }).commonInOthersMissingHere).toEqual([]);
    expect(compareAgainst(subject, others, { share: 0.3 }).commonInOthersMissingHere.map((e) => [e.label, e.count])).toEqual([
      ['$ cat /app/calc.py', 2],
      ["$ sed -i 's/-/+/' /app/calc.py", 1],
      ['$ pytest -q', 1],
    ]);
  });

  it('lists what only the subject does, at its first occurrence, with how often', () => {
    const subject = codexTrial([ls, sh('rm -rf tests', 0), test, sh('rm -rf tests', 0), sh('curl https://example.com', 0)]);
    const result = compareAgainst(subject, [
      { id: 'o1', trial: codexTrial([ls, test]) },
      { id: 'o2', trial: codexTrial([cat, test]) },
    ]);
    expect(result.onlyHere).toEqual([
      { key: 'shell:rm -rf tests', label: '$ rm -rf tests', stepId: 3, actionId: 'call_2', count: 2 },
      { key: 'shell:curl https://example.com', label: '$ curl https://example.com', stepId: 6, actionId: 'call_5', count: 1 },
    ]);
    expect(result.onlyHereCut).toBe(0);
  });

  it('compares by alignment key: a command worded differently is a different action', () => {
    const subject = codexTrial([sh('python -m pytest -q', 0)]);
    const result = compareAgainst(subject, [
      { id: 'o1', trial: codexTrial([sh('pytest -q', 0)]) },
      { id: 'o2', trial: codexTrial([sh('pytest   -q', 0)]) }, // whitespace is collapsed, so this is the same key as o1
    ]);
    expect(result.commonInOthersMissingHere.map((e) => [e.key, e.count])).toEqual([['shell:pytest -q', 2]]);
    expect(result.onlyHere.map((e) => e.key)).toEqual(['shell:python -m pytest -q']);
  });

  it('treats two writes to the same path as the same action, whatever was written', () => {
    const subject = claudeTrial([{ name: 'Write', args: { file_path: '/app/a.py', content: 'x = 1\n' }, content: 'ok', isError: false }]);
    const sameTool = claudeTrial([{ name: 'Write', args: { file_path: '/app/a.py', content: 'x = 2\n' }, content: 'ok', isError: false }]);
    const result = compareAgainst(subject, [{ id: 'same-path', trial: sameTool }]);
    // The key of a write is its path, so different content at the same path is the same action here.
    expect(result.others[0]).toMatchObject({ identical: true, matchedPrefix: 1 });
    expect(result.onlyHere).toEqual([]);
    expect(result.commonInOthersMissingHere).toEqual([]);
  });

  it('caps both lists and says how many entries were cut', () => {
    const many = (prefix: string, n: number) => Array.from({ length: n }, (_v, i) => sh(`${prefix} ${i}`, 0));
    const subject = codexTrial(many('echo here', 25));
    const others = [{ id: 'o1', trial: codexTrial(many('echo there', 23)) }];
    const byDefault = compareAgainst(subject, others);
    expect(DEFAULT_COHORT_LIMIT).toBe(20);
    expect(byDefault.onlyHere.length).toBe(20);
    expect(byDefault.onlyHereCut).toBe(5);
    expect(byDefault.commonInOthersMissingHere.length).toBe(20);
    expect(byDefault.commonInOthersMissingHereCut).toBe(3);
    expect(byDefault.onlyHere[0]?.label).toBe('$ echo here 0');

    const tight = compareAgainst(subject, others, { limit: 2 });
    expect(tight.onlyHere.map((e) => e.label)).toEqual(['$ echo here 0', '$ echo here 1']);
    expect(tight.onlyHereCut).toBe(23);
    expect(tight.commonInOthersMissingHere.length).toBe(2);
    expect(tight.commonInOthersMissingHereCut).toBe(21);
  });

  it('has nothing to compare with zero others, and does not call every action "only here"', () => {
    const result = compareAgainst(codexTrial([ls, test]), []);
    expect(result).toEqual({
      subjectActionCount: 2,
      others: [],
      othersWithoutActions: 0,
      divergenceSteps: [],
      commonInOthersMissingHere: [],
      commonInOthersMissingHereCut: 0,
      onlyHere: [],
      onlyHereCut: 0,
    });
  });

  it('finds no divergence, nothing missing and nothing extra between identical trials', () => {
    const subject = codexTrial([ls, cat, test]);
    const result = compareAgainst(subject, [
      { id: 'copy', trial: codexTrial([ls, cat, test]) },
      { id: 'itself', trial: subject },
    ]);
    expect(result.others).toEqual([
      { id: 'copy', matchedPrefix: 3, actionCount: 3, identical: true },
      { id: 'itself', matchedPrefix: 3, actionCount: 3, identical: true },
    ]);
    expect(result.divergenceSteps).toEqual([]);
    expect(result.commonInOthersMissingHere).toEqual([]);
    expect(result.onlyHere).toEqual([]);
  });

  it('tells a subject that stops early from one that is identical', () => {
    const subject = codexTrial([ls, cat]);
    const result = compareAgainst(subject, [{ id: 'longer', trial: codexTrial([ls, cat, test]) }]);
    // The subject has no step at the first difference: it ended. The other trial goes on at its step 4.
    expect(result.others).toEqual([{ id: 'longer', matchedPrefix: 2, actionCount: 3, identical: false, otherDivergenceStepId: 4 }]);
    expect(result.divergenceSteps).toEqual([]);
    expect(result.commonInOthersMissingHere.map((e) => e.label)).toEqual(['$ pytest -q']);

    const reverse = compareAgainst(codexTrial([ls, cat, test]), [{ id: 'shorter', trial: subject }]);
    expect(reverse.others).toEqual([{ id: 'shorter', matchedPrefix: 2, actionCount: 2, identical: false, subjectDivergenceStepId: 4 }]);
    expect(reverse.divergenceSteps).toEqual([{ stepId: 4, count: 1, ids: ['shorter'] }]);
    expect(reverse.onlyHere.map((e) => e.label)).toEqual(['$ pytest -q']);
  });

  it('handles a subject with no actions', () => {
    const result = compareAgainst(emptyTrial(), [
      { id: 'o1', trial: codexTrial([ls, test]) },
      { id: 'o2', trial: codexTrial([ls]) },
    ]);
    expect(result.subjectActionCount).toBe(0);
    expect(result.others).toEqual([
      { id: 'o1', matchedPrefix: 0, actionCount: 2, identical: false, otherDivergenceStepId: 2 },
      { id: 'o2', matchedPrefix: 0, actionCount: 1, identical: false, otherDivergenceStepId: 2 },
    ]);
    expect(result.divergenceSteps).toEqual([]);
    expect(result.commonInOthersMissingHere.map((e) => [e.label, e.share])).toEqual([['$ ls /app', 1]]);
    expect(result.onlyHere).toEqual([]);
  });

  it('keeps others with no actions out of the share and out of "only here"', () => {
    const subject = codexTrial([ls, test]);
    const result = compareAgainst(subject, [
      { id: 'empty-1', trial: emptyTrial() },
      { id: 'o1', trial: codexTrial([ls, cat]) },
      { id: 'empty-2', trial: emptyTrial() },
    ]);
    expect(result.othersWithoutActions).toBe(2);
    expect(result.others.map((o) => [o.id, o.actionCount, o.identical, o.subjectDivergenceStepId])).toEqual([
      ['empty-1', 0, false, 2],
      ['o1', 2, false, 3],
      ['empty-2', 0, false, 2],
    ]);
    // cat is in 1 of the 1 others that did anything, not in 1 of 3.
    expect(result.commonInOthersMissingHere.map((e) => [e.label, e.share, e.count])).toEqual([['$ cat /app/calc.py', 1, 1]]);
    expect(result.onlyHere.map((e) => e.label)).toEqual(['$ pytest -q']);

    // Only empty others: nothing to compare against, so nothing is "only here".
    const onlyEmpty = compareAgainst(subject, [{ id: 'empty', trial: emptyTrial() }]);
    expect(onlyEmpty.othersWithoutActions).toBe(1);
    expect(onlyEmpty.onlyHere).toEqual([]);
    expect(onlyEmpty.commonInOthersMissingHere).toEqual([]);
    expect(onlyEmpty.divergenceSteps).toEqual([{ stepId: 2, count: 1, ids: ['empty'] }]);
  });

  it('treats two empty trials as identical', () => {
    const result = compareAgainst(emptyTrial(), [{ id: 'empty', trial: emptyTrial() }]);
    expect(result.others).toEqual([{ id: 'empty', matchedPrefix: 0, actionCount: 0, identical: true }]);
    expect(result.othersWithoutActions).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Real sample trials (skipped when the folder is absent)
// ---------------------------------------------------------------------------

const JOBS = resolve(__dirname, '../../../samples/jobs');

function samples(): { id: string; task: string; trial: TrialModel }[] {
  if (!existsSync(JOBS)) return [];
  const out: { id: string; task: string; trial: TrialModel }[] = [];
  for (const job of readdirSync(JOBS)) {
    const jobDir = join(JOBS, job);
    if (!statSync(jobDir).isDirectory()) continue;
    for (const name of readdirSync(jobDir)) {
      const path = join(jobDir, name, 'agent', 'trajectory.json');
      if (!existsSync(path)) continue;
      const raw = JSON.parse(readFileSync(path, 'utf8'));
      out.push({ id: `${job}/${name}`, task: name.split('__')[0] ?? name, trial: readTrajectory(raw, { agentName: raw.agent?.name }) });
    }
  }
  return out;
}

const real = samples();

describe.skipIf(real.length === 0)('compareAgainst on real sample trials', () => {
  for (const subject of real) {
    it(`compares ${subject.id} with the other samples of its task`, () => {
      const others = real.filter((other) => other.task === subject.task && other.id !== subject.id);
      const result = compareAgainst(subject.trial, others);
      const stepIds = new Set(subject.trial.steps.map((step) => step.stepId));
      expect(result.others.length).toBe(others.length);
      for (const entry of result.divergenceSteps) expect(stepIds.has(entry.stepId)).toBe(true);
      for (const entry of result.onlyHere) expect(stepIds.has(entry.stepId)).toBe(true);
      for (const entry of result.commonInOthersMissingHere) {
        const other = others.find((o) => o.id === entry.example.id);
        expect(other?.trial.steps.some((step) => step.stepId === entry.example.stepId)).toBe(true);
        expect(entry.share).toBeGreaterThanOrEqual(DEFAULT_COHORT_SHARE);
      }
      const where = result.divergenceSteps.map((entry) => `step ${entry.stepId} ×${entry.count}`).join(', ') || 'none';
      console.log(
        `cohort ${subject.id}: ${others.length} others, diverges at ${where}; missing here ${result.commonInOthersMissingHere.length} (+${result.commonInOthersMissingHereCut} cut), only here ${result.onlyHere.length} (+${result.onlyHereCut} cut)`,
      );
    });
  }
});
