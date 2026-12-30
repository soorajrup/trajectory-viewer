/**
 * The strip at the top of a trial: what happened, in fixed words.
 *
 * Every line is built from the trial's result, the failure index and the
 * verifier's output by the templates below. No model writes any of it.
 */

import { UNAVAILABLE_NOTE } from './failures';
import type { FailureIndex, TrialResultLike } from './failures';
import type { TrialModel } from './model';

export type StripCase =
  | 'failed-with-failures'
  | 'failed-no-failures'
  | 'exception-before-verifier'
  | 'exception-with-verifier'
  | 'unavailable'
  | 'passed'
  | 'no-verdict';

export interface Strip {
  case: StripCase;
  headline: string;
  /** Fact lines, then the verifier excerpt (the same lines as `verifierExcerpt`). */
  lines: string[];
  links: { label: string; stepId: number }[];
  /** The step the view opens at. */
  landingStepId: number;
  /** First 5 non-empty lines of the verifier's output; empty when there is none or the case does not show it. */
  verifierExcerpt: string[];
  /** True when the strip should offer a link to the Verifier tab. */
  verifierLink: boolean;
}

export type Verdict =
  | { kind: 'passed' | 'failed'; reward: number; /** Other named values the verifier recorded beside `reward`. */ others?: Record<string, number> }
  | { kind: 'no-verdict'; values: Record<string, number> | null };

/**
 * Pass means the reward equals 1, given as a number or under the key
 * `reward`. A reward of 0 in either of those shapes is a fail. This is
 * Harbor's own reading: its trial list and its averages take the value named
 * `reward`, so a trial is never a pass in the list and "no call" on its page.
 * Other named values recorded beside it do not change the call and are shown
 * with it. Anything else (named values with none called `reward`, a reward
 * that is neither 0 nor 1, or no reward) gets no pass or fail call.
 */
export function verdictOf(result?: TrialResultLike): Verdict {
  const reward = result?.reward;
  let single: number | undefined;
  if (typeof reward === 'number') single = reward;
  else if (reward && typeof reward === 'object') {
    if (typeof reward.reward !== 'number') return { kind: 'no-verdict', values: reward };
    single = reward.reward;
    const others = Object.entries(reward).filter(([key]) => key !== 'reward');
    if (others.length > 0 && (single === 1 || single === 0)) {
      return { kind: single === 1 ? 'passed' : 'failed', reward: single, others: Object.fromEntries(others) };
    }
    if (others.length > 0) return { kind: 'no-verdict', values: reward };
  } else return { kind: 'no-verdict', values: null };
  if (single === 1) return { kind: 'passed', reward: 1 };
  if (single === 0) return { kind: 'failed', reward: 0 };
  return { kind: 'no-verdict', values: { reward: single } };
}

export function verifierExcerpt(output: string | undefined): string[] {
  if (!output) return [];
  const lines: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    lines.push(line.trimEnd());
    if (lines.length === 5) break;
  }
  return lines;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function rewardLines(verdict: Verdict): string[] {
  if (verdict.kind !== 'no-verdict') {
    const others = Object.entries(verdict.others ?? {}).map(([key, value]) => `${key}: ${value}`);
    return [`reward ${verdict.reward}`, ...(others.length > 0 ? [`also recorded: ${others.join(', ')}`] : [])];
  }
  if (verdict.values === null) return ['no reward recorded'];
  return Object.entries(verdict.values).map(([key, value]) => `${key}: ${value}`);
}

export function buildStrip(trial: TrialModel, index: FailureIndex, result?: TrialResultLike, verifierOutput?: string): Strip {
  const steps = trial.steps;
  const firstStepId = steps[0]?.stepId ?? 0;
  const lastStepId = steps[steps.length - 1]?.stepId ?? 0;
  let lastAgentStepId = lastStepId;
  for (let k = steps.length - 1; k >= 0; k -= 1) {
    const step = steps[k];
    if (step && step.source === 'agent') {
      lastAgentStepId = step.stepId;
      break;
    }
  }

  const verdict = verdictOf(result);
  const excerpt = verifierExcerpt(verifierOutput);
  const unavailable = index.availability === 'unavailable';
  // Failed commands and tool errors; the exception has its own line.
  const failures = index.failureCount - index.marks.filter((mark) => mark.kind === 'exception').length;
  const failureLinks: Strip['links'] = [];
  if (index.firstFailedStepId !== undefined) failureLinks.push({ label: 'first failed step', stepId: index.firstFailedStepId });
  if (index.lastFailedStepId !== undefined && index.lastFailedStepId !== index.firstFailedStepId) {
    failureLinks.push({ label: 'last failed step', stepId: index.lastFailedStepId });
  }
  const partial = index.availability === 'partial';
  const coverage = `status recorded for ${index.commandsWithStatus} of ${index.commandCount} commands`;
  const failureLine = unavailable
    ? index.source
    : partial
      ? failures > 0
        ? `at least ${plural(failures, 'failure', 'failures')} (${coverage})`
        : `no failed commands among those with a recorded status (${coverage})`
      : failures > 0
        ? plural(failures, 'failure', 'failures')
        : 'no failed commands';

  const make = (kase: StripCase, headline: string, facts: string[], links: Strip['links'], landingStepId: number, showExcerpt: boolean, verifierLink = false): Strip => ({
    case: kase,
    headline,
    lines: showExcerpt ? [...facts, ...excerpt] : facts,
    links,
    landingStepId,
    verifierExcerpt: showExcerpt ? excerpt : [],
    verifierLink,
  });

  // 1. An exception recorded in the result.
  const exceptionType = result?.exceptionType;
  if (exceptionType) {
    const message = result?.exceptionMessage?.trim();
    const verifierRan = result?.verifierRan ?? (result?.reward !== undefined && result?.reward !== null);
    if (!verifierRan) {
      const facts = ['verifier did not run'];
      if (message) facts.unshift(message.split(/\r?\n/)[0] as string);
      return make('exception-before-verifier', exceptionType, facts, [{ label: 'last step', stepId: lastStepId }], lastStepId, false);
    }
    const facts = [...rewardLines(verdict)];
    if (unavailable) facts.push(UNAVAILABLE_NOTE);
    else if (failures > 0) facts.push(failureLine);
    return make('exception-with-verifier', exceptionType, facts, failureLinks, index.lastFailedStepId ?? lastStepId, true);
  }

  // 2. Failure data not available: say so, whatever the reward.
  if (unavailable) {
    const headline = verdict.kind === 'passed' ? 'Passed' : verdict.kind === 'failed' ? 'Failed' : 'No pass or fail call';
    return make('unavailable', headline, [UNAVAILABLE_NOTE, ...rewardLines(verdict)], [], lastAgentStepId, true);
  }

  // 3. Passed.
  if (verdict.kind === 'passed') {
    const facts = ['reward 1'];
    if (failures > 0) facts.push(failureLine);
    return make('passed', 'Passed', facts, failureLinks, firstStepId, false);
  }

  // 4. Reward below pass.
  if (verdict.kind === 'failed') {
    if (failures > 0) {
      return make('failed-with-failures', 'Failed', ['reward 0', failureLine], failureLinks, index.lastFailedStepId ?? lastAgentStepId, true);
    }
    return make('failed-no-failures', 'Failed', ['reward 0', 'no failed commands'], [], lastAgentStepId, true, true);
  }

  // 5. Any other reward shape: show the values, make no call.
  return make('no-verdict', 'No pass or fail call', [...rewardLines(verdict), failureLine], failureLinks, index.lastFailedStepId ?? lastAgentStepId, true);
}
