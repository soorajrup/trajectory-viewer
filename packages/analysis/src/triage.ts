/**
 * Triage of a whole job: sort its trials into passed, unsuccessful and no
 * verdict, and group the unsuccessful ones by the most specific recorded cause.
 *
 * A cause is read from recorded data only: the exception in the trial's
 * result, the failed tests in the verifier's CTRF file, or the last command
 * with a failing exit status. Nothing is guessed from words in output.
 */

import type { FailureIndex, TrialResultLike } from './failures';
import type { ActionModel, TrialModel } from './model';
import { mainCommandWord } from './shell';
import { verdictOf } from './strip';
import { isObject } from './util';

export type TriageOutcome = 'passed' | 'unsuccessful' | 'no-verdict';

export interface OutcomeCall {
  outcome: TriageOutcome;
  /** Why, in a few plain words: `reward 0`, `AgentTimeoutError`, `no reward recorded`. */
  reason: string;
}

/**
 * The same rule as the strip at the top of a trial (`verdictOf`), so a trial
 * is never "no pass or fail call" on its own page and "unsuccessful" here.
 *
 * A trial is unsuccessful when it has an exception, or a reward of exactly
 * 0. It passed when its reward is exactly 1 and it has no exception. The
 * reward is a number, or the value named `reward`. Everything else gets no
 * verdict, with the recorded values in the reason: no reward at all, a
 * reward that is neither 0 nor 1 (0.5, say), or named values with none
 * called `reward`. It is not counted as failed.
 */
export function trialOutcome(result?: TrialResultLike): OutcomeCall {
  if (result?.exceptionType) return { outcome: 'unsuccessful', reason: result.exceptionType };
  const verdict = verdictOf(result);
  if (verdict.kind !== 'no-verdict') {
    return verdict.kind === 'passed' ? { outcome: 'passed', reason: 'reward 1' } : { outcome: 'unsuccessful', reason: `reward ${verdict.reward}` };
  }
  if (verdict.values === null) return { outcome: 'no-verdict', reason: 'no reward recorded' };
  const entries = Object.entries(verdict.values);
  const only = entries[0];
  if (entries.length === 0 || !only) return { outcome: 'no-verdict', reason: 'no reward recorded' };
  if (typeof verdict.values.reward === 'number') {
    return { outcome: 'no-verdict', reason: `reward ${verdict.values.reward}, which is neither 0 nor 1` };
  }
  return {
    outcome: 'no-verdict',
    reason: `no single reward to judge (${entries.map(([key, value]) => `${key} ${value}`).join(', ')})`,
  };
}

export type CtrfReading =
  | { status: 'ok'; /** Names of the failed tests, sorted, each once. */ failed: string[]; /** Tests listed in the file. */ total: number }
  | { status: 'missing' }
  | { status: 'malformed'; reason: string };

/** The failed tests in a verifier's CTRF results, given as the file's text or as parsed JSON. */
export function failedTestsFromCtrf(ctrf: unknown): CtrfReading {
  if (ctrf === null || ctrf === undefined) return { status: 'missing' };
  let value: unknown = ctrf;
  if (typeof ctrf === 'string') {
    if (ctrf.trim() === '') return { status: 'missing' };
    try {
      value = JSON.parse(ctrf);
    } catch {
      return { status: 'malformed', reason: 'it is not valid JSON' };
    }
  }
  if (!isObject(value) || !isObject(value.results)) return { status: 'malformed', reason: 'it has no "results" object' };
  const tests = value.results.tests;
  if (!Array.isArray(tests)) return { status: 'malformed', reason: 'it has no list of tests' };
  const failed = new Set<string>();
  for (const test of tests) {
    if (!isObject(test) || test.status !== 'failed') continue;
    failed.add(typeof test.name === 'string' && test.name.trim() !== '' ? test.name : '(unnamed test)');
  }
  return { status: 'ok', failed: [...failed].sort(), total: tests.length };
}

export type SignatureBasis = 'exception' | 'verifier-tests' | 'last-failed-command' | 'none';

/** How each basis is named to a reader. */
export const SIGNATURE_BASIS_LABEL: Record<SignatureBasis, string> = {
  exception: 'exception type',
  'verifier-tests': 'failed verifier tests',
  'last-failed-command': 'last failed command',
  none: 'no recorded cause',
};

export interface FailureSignature {
  /** Trials with the same key belong in one group. */
  key: string;
  basis: SignatureBasis;
  /** The signature in plain words. */
  label: string;
  exceptionType?: string;
  /** Failed verifier tests, sorted. */
  tests?: string[];
  /** The last failed command: its program (first word after any leading `cd`) when readable, and its exit status. */
  command?: { word?: string; exitCode: number };
  /** Why a more specific basis was not used, and any limit on this one. Empty for an exception. */
  notes: string[];
}

export interface SignatureInput {
  exceptionType?: string | null;
  /** Text or parsed JSON of the trial's `verifier/ctrf.json`; null or undefined when there is none. */
  ctrf?: unknown;
  /** The trial's trajectory and its failure index, when the trajectory was read. */
  trial?: TrialModel;
  failures?: FailureIndex;
  /** Why there is no trajectory or failure index, e.g. `This trial has no trajectory file.` */
  trajectoryProblem?: string;
}

function findAction(trial: TrialModel | undefined, actionId: string | undefined): ActionModel | undefined {
  if (!trial || actionId === undefined) return undefined;
  for (const step of trial.steps) {
    for (const action of step.actions) if (action.id === actionId) return action;
  }
  return undefined;
}

/**
 * The cause of an unsuccessful trial, most specific first:
 * 1. the exception type;
 * 2. else the set of failed verifier tests;
 * 3. else the program and exit status of the last failed command (its first
 *    word, after any leading `cd`), when the trial's command statuses are
 *    known at least in part;
 * 4. else no recorded cause.
 */
export function failureSignature(input: SignatureInput): FailureSignature {
  const exceptionType = input.exceptionType?.trim();
  if (exceptionType) {
    return { key: `exception:${exceptionType}`, basis: 'exception', label: exceptionType, exceptionType, notes: [] };
  }

  const notes: string[] = [];
  const ctrf = failedTestsFromCtrf(input.ctrf);
  if (ctrf.status === 'ok' && ctrf.failed.length > 0) {
    const tests = ctrf.failed;
    return {
      key: `tests:${JSON.stringify(tests)}`,
      basis: 'verifier-tests',
      label: tests.length === 1 ? `Failed test: ${tests[0]}` : `${tests.length} failed tests: ${tests.join(', ')}`,
      tests,
      notes,
    };
  }
  if (ctrf.status === 'missing') notes.push('The verifier wrote no test results (verifier/ctrf.json).');
  else if (ctrf.status === 'malformed') notes.push(`The verifier's test results (verifier/ctrf.json) could not be read: ${ctrf.reason}.`);
  else notes.push("The verifier's test results list no failed test.");

  const failures = input.failures;
  if (!failures) {
    notes.push(input.trajectoryProblem ?? 'The trajectory was not read.');
  } else if (failures.availability === 'unavailable') {
    notes.push(`Failed commands are not known: ${failures.source}.`);
  } else {
    const partial = failures.availability === 'partial';
    const last = [...failures.marks].reverse().find((mark) => mark.kind === 'failed-command');
    if (last) {
      const action = findAction(input.trial, last.actionId);
      // The mark's own text is the fallback: "exit <status>: <command>".
      const fromDetail = /^exit (-?\d+): ([\s\S]*)$/.exec(last.detail);
      const exitCode = action?.exitCode ?? (fromDetail ? Number(fromDetail[1]) : undefined);
      const commandText = action?.shell?.command ?? fromDetail?.[2];
      if (exitCode !== undefined) {
        const word = commandText ? mainCommandWord(commandText) : undefined;
        if (partial) {
          notes.push(
            `Exit status is recorded for ${failures.commandsWithStatus} of ${failures.commandCount} commands, so a later command may have failed without a record.`,
          );
        }
        const command: { word?: string; exitCode: number } = { exitCode };
        if (word !== undefined) command.word = word;
        return {
          key: `command:${word ?? ''}:${exitCode}`,
          basis: 'last-failed-command',
          label: word !== undefined ? `Last failed command: ${word}, exit status ${exitCode}` : `Last failed command exited with status ${exitCode} (its name could not be read)`,
          command,
          notes,
        };
      }
    }
    notes.push(
      partial
        ? `No failed command among the ${failures.commandsWithStatus} of ${failures.commandCount} commands with a recorded exit status.`
        : 'No command failed.',
    );
  }
  return { key: 'none', basis: 'none', label: 'No recorded cause', notes };
}

/** What the grouping needs to know about one unsuccessful trial. */
export interface TriageTrial {
  name: string;
  task: string;
  agent?: string | null;
  model?: string | null;
  signature: FailureSignature;
}

export interface Tally {
  name: string;
  count: number;
}

export interface TriageGroup<T extends TriageTrial = TriageTrial> {
  key: string;
  /** The signature shared by the group (label, basis and details; notes are per trial, see `notes`). */
  signature: FailureSignature;
  count: number;
  /** The group's trials. The first ones are of different tasks, so opening a few from the top covers the most ground. */
  trials: T[];
  /** Tasks involved, most trials first. */
  tasks: Tally[];
  /** Agent and model pairs involved, most trials first. */
  agents: Tally[];
  /** The distinct derivation notes of the group's trials, most common first. */
  notes: Tally[];
}

/** `agent · model`, with what is missing left out. */
export function agentModelLabel(agent: string | null | undefined, model: string | null | undefined): string {
  if (agent && model) return `${agent} · ${model}`;
  return agent || model || 'agent not recorded';
}

function tally(names: Iterable<string>): Tally[] {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

const BASIS_ORDER: readonly SignatureBasis[] = ['exception', 'verifier-tests', 'last-failed-command', 'none'];

/** Group unsuccessful trials by signature, largest group first. */
export function groupFailures<T extends TriageTrial>(trials: readonly T[]): TriageGroup<T>[] {
  const byKey = new Map<string, T[]>();
  for (const trial of trials) {
    const list = byKey.get(trial.signature.key);
    if (list) list.push(trial);
    else byKey.set(trial.signature.key, [trial]);
  }
  const groups: TriageGroup<T>[] = [];
  for (const [key, members] of byKey) {
    const first = members[0];
    if (!first) continue;
    const tasks = tally(members.map((trial) => trial.task));
    const byName = [...members].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    // One trial of each task first (tasks with the most trials leading), then the rest.
    const leaders: T[] = [];
    for (const task of tasks) {
      const leader = byName.find((trial) => trial.task === task.name);
      if (leader) leaders.push(leader);
    }
    const leading = new Set(leaders);
    groups.push({
      key,
      signature: first.signature,
      count: members.length,
      trials: [...leaders, ...byName.filter((trial) => !leading.has(trial))],
      tasks,
      agents: tally(members.map((trial) => agentModelLabel(trial.agent, trial.model))),
      notes: tally(members.flatMap((trial) => trial.signature.notes)),
    });
  }
  return groups.sort(
    (a, b) =>
      b.count - a.count ||
      BASIS_ORDER.indexOf(a.signature.basis) - BASIS_ORDER.indexOf(b.signature.basis) ||
      (a.signature.label < b.signature.label ? -1 : a.signature.label > b.signature.label ? 1 : 0),
  );
}

/** Where one trial of a job stands while the job is being read. */
export type TriageState = TriageOutcome | 'unreadable' | 'pending';

export interface TriageTotals {
  trials: number;
  passed: number;
  unsuccessful: number;
  noVerdict: number;
  /** Trials whose files could not be read; their outcome is not known. */
  unreadable: number;
  /** Trials not read yet. While this is above zero every other count is "so far". */
  pending: number;
  /** Trials read, whatever came of it. */
  read: number;
  complete: boolean;
}

export function triageTotals(states: readonly TriageState[]): TriageTotals {
  const count = (state: TriageState): number => states.filter((item) => item === state).length;
  const pending = count('pending');
  return {
    trials: states.length,
    passed: count('passed'),
    unsuccessful: count('unsuccessful'),
    noVerdict: count('no-verdict'),
    unreadable: count('unreadable'),
    pending,
    read: states.length - pending,
    complete: pending === 0,
  };
}
