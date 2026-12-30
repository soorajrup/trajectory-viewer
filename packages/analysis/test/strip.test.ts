import { describe, expect, it } from 'vitest';
import { UNAVAILABLE_NOTE, buildStrip, indexFailures, verdictOf, verifierExcerpt } from '../src/index';
import type { Strip, TrialResultLike, TrialModel } from '../src/index';
import { FIXTURES, codexTrial, load, sh } from './helpers';

const VERIFIER = '\n============ test session starts ============\ncollected 3 items\n\ntests/test_calc.py F..\n\nFAILED tests/test_calc.py::test_add\n1 failed, 2 passed in 0.04s\nextra line six\n';
const EXCERPT = ['============ test session starts ============', 'collected 3 items', 'tests/test_calc.py F..', 'FAILED tests/test_calc.py::test_add', '1 failed, 2 passed in 0.04s'];

function strip(trial: TrialModel, result?: TrialResultLike, verifier: string | undefined = VERIFIER): Strip {
  return buildStrip(trial, indexFailures(trial, result), result, verifier);
}

describe('buildStrip: one test per case', () => {
  it('failed-with-failures: reward, count, links to first and last failed step, verifier lines; opens at the last failed step', () => {
    const s = strip(load(FIXTURES.codexFail), { reward: 0 });
    expect(s.case).toBe('failed-with-failures');
    expect(s.headline).toBe('Failed');
    expect(s.lines).toEqual(['reward 0', '2 failures', ...EXCERPT]);
    expect(s.verifierExcerpt).toEqual(EXCERPT);
    expect(s.links).toEqual([
      { label: 'first failed step', stepId: 5 },
      { label: 'last failed step', stepId: 7 },
    ]);
    expect(s.landingStepId).toBe(7);
    expect(s.verifierLink).toBe(false);
  });

  it('failed-no-failures: says so, offers the Verifier tab, opens at the last agent step', () => {
    const trial = codexTrial([sh('ls', 0), sh('pytest -q', 0)]);
    const s = strip(trial, { reward: { reward: 0 } });
    expect(s.case).toBe('failed-no-failures');
    expect(s.lines).toEqual(['reward 0', 'no failed commands', ...EXCERPT]);
    expect(s.links).toEqual([]);
    expect(s.verifierLink).toBe(true);
    expect(s.landingStepId).toBe(3);
  });

  it('exception-before-verifier: error type, "verifier did not run", opens at the last step', () => {
    const trial = load(FIXTURES.codexFail);
    const s = strip(trial, { reward: null, exceptionType: 'AgentTimeoutError', exceptionMessage: 'Agent execution timed out after 900 seconds\nTraceback…', verifierRan: false }, undefined);
    expect(s.case).toBe('exception-before-verifier');
    expect(s.headline).toBe('AgentTimeoutError');
    expect(s.lines).toEqual(['Agent execution timed out after 900 seconds', 'verifier did not run']);
    expect(s.verifierExcerpt).toEqual([]);
    expect(s.landingStepId).toBe(11);
    // With no verifierRan flag, an absent reward means the verifier did not run.
    expect(strip(trial, { exceptionType: 'EnvironmentStartTimeoutError' }, undefined).case).toBe('exception-before-verifier');
  });

  it('exception-with-verifier: error type, reward, verifier lines; opens at the last failed step, else the last step', () => {
    const withFailures = strip(load(FIXTURES.codexFail), { reward: 0, exceptionType: 'AgentTimeoutError', verifierRan: true });
    expect(withFailures.case).toBe('exception-with-verifier');
    expect(withFailures.headline).toBe('AgentTimeoutError');
    expect(withFailures.lines).toEqual(['reward 0', '2 failures', ...EXCERPT]);
    expect(withFailures.landingStepId).toBe(7);

    const clean = codexTrial([sh('ls', 0)]);
    const noFailures = strip(clean, { reward: 1, exceptionType: 'AgentTimeoutError' });
    expect(noFailures.case).toBe('exception-with-verifier');
    expect(noFailures.lines).toEqual(['reward 1', ...EXCERPT]);
    expect(noFailures.landingStepId).toBe(2);
  });

  it('unavailable: says exit status is not recorded, shows reward and verifier lines, opens at the last agent step', () => {
    const s = strip(load(FIXTURES.terminus), { reward: 0 });
    expect(s.case).toBe('unavailable');
    expect(s.headline).toBe('Failed');
    expect(s.lines).toEqual([UNAVAILABLE_NOTE, 'reward 0', ...EXCERPT]);
    expect(s.lines.join('\n')).not.toMatch(/no failed commands|0 failures/);
    expect(s.links).toEqual([]);
    expect(s.landingStepId).toBe(5);
    // A pass with no failure data is still reported as unavailable: it cannot say "no failures".
    const passed = strip(load(FIXTURES.codexUnavailable), { reward: 1 });
    expect(passed.case).toBe('unavailable');
    expect(passed.headline).toBe('Passed');
    // An exception is still shown when failure data is missing.
    const exception = strip(load(FIXTURES.terminus), { reward: 0, exceptionType: 'AgentTimeoutError' });
    expect(exception.case).toBe('exception-with-verifier');
    expect(exception.lines.slice(0, 2)).toEqual(['reward 0', UNAVAILABLE_NOTE]);
  });

  it('passed: reward, the failure count if any; opens at the first step', () => {
    const withFailures = strip(load(FIXTURES.codexFail), { reward: 1 });
    expect(withFailures.case).toBe('passed');
    expect(withFailures.headline).toBe('Passed');
    expect(withFailures.lines).toEqual(['reward 1', '2 failures']);
    expect(withFailures.landingStepId).toBe(1);
    const clean = strip(load(FIXTURES.v2Reference), { reward: { reward: 1 } });
    expect(clean.case).toBe('passed');
    expect(clean.lines).toEqual(['reward 1']);
    expect(clean.links).toEqual([]);
  });

  it('no-verdict: shows the values and makes no pass or fail call', () => {
    const trial = load(FIXTURES.codexFail);
    const several = strip(trial, { reward: { correctness: 1, style: 0.5 } });
    expect(several.case).toBe('no-verdict');
    expect(several.headline).toBe('No pass or fail call');
    expect(several.lines.slice(0, 3)).toEqual(['correctness: 1', 'style: 0.5', '2 failures']);
    expect(strip(trial, { reward: 0.5 }).case).toBe('no-verdict');
    expect(strip(trial, { reward: 0.5 }).lines[0]).toBe('reward: 0.5');
    expect(strip(trial, { reward: { score: 1 } }).case).toBe('no-verdict');
    expect(strip(trial, {}).lines[0]).toBe('no reward recorded');
    expect(strip(trial).case).toBe('no-verdict');
  });
});

describe('verdict and verifier excerpt', () => {
  it('calls a pass only for reward 1, as a number or under the key "reward"', () => {
    expect(verdictOf({ reward: 1 })).toEqual({ kind: 'passed', reward: 1 });
    expect(verdictOf({ reward: { reward: 1 } })).toEqual({ kind: 'passed', reward: 1 });
    expect(verdictOf({ reward: 0 })).toEqual({ kind: 'failed', reward: 0 });
    expect(verdictOf({ reward: { reward: 0 } })).toEqual({ kind: 'failed', reward: 0 });
    // Harbor's own list reads the value named `reward`; other named values ride along and do not change the call.
    expect(verdictOf({ reward: { reward: 1, style: 0.2 } })).toEqual({ kind: 'passed', reward: 1, others: { style: 0.2 } });
    expect(verdictOf({ reward: { style: 1, reward: 0 } })).toEqual({ kind: 'failed', reward: 0, others: { style: 1 } });
    expect(verdictOf({ reward: { reward: 0.5, style: 1 } })).toEqual({ kind: 'no-verdict', values: { reward: 0.5, style: 1 } });
    expect(verdictOf({ reward: { accuracy: 1 } }).kind).toBe('no-verdict');
    expect(verdictOf({ reward: 0.99 }).kind).toBe('no-verdict');
    expect(verdictOf({ reward: null })).toEqual({ kind: 'no-verdict', values: null });
    expect(verdictOf(undefined)).toEqual({ kind: 'no-verdict', values: null });
  });

  it('takes the first 5 non-empty lines of the verifier output', () => {
    expect(verifierExcerpt(VERIFIER)).toEqual(EXCERPT);
    expect(verifierExcerpt('one\r\n\r\ntwo  \n')).toEqual(['one', 'two']);
    expect(verifierExcerpt('')).toEqual([]);
    expect(verifierExcerpt(undefined)).toEqual([]);
  });
});
