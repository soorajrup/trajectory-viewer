/**
 * The six commands. Each returns plain data: `results` in path order and
 * `errors` for whatever could not be read. Every result comes from the
 * analysis library; nothing is worked out here beyond reading files and
 * naming fields.
 *
 * Two rules hold for every field: a value that is not known is `null`, never
 * 0, and optional fields of the library are always present (as `null`).
 */

import {
  FLAG_KINDS,
  SIGNATURE_BASIS_LABEL,
  alignTrials,
  failedTestsFromCtrf,
  failureSignature,
  fileChanges,
  flagStatus,
  flattenActions,
  groupFailures,
  integrityFlags,
  searchTrial,
  triageTotals,
  trialOutcome,
} from '../../analysis/src/index';
import type {
  ActionRef,
  FailureIndex,
  FailureSignature,
  FileChange,
  FlagKind,
  Mark,
  SignatureBasis,
  Tally,
  TriageState,
  TriageTrial,
} from '../../analysis/src/index';

import { NO_TRAJECTORY, expandJobs, expandTrials, isTrial, readCtrf, readTrialInfo, reviewTrial } from './trials';
import type { JobRef, PathProblem, Review, TrialInfo, TrialRef } from './trials';

export interface Outcome<T> {
  results: T[];
  errors: PathProblem[];
  /** Set when the command declined to run; it then ends with a usage status. */
  refusal?: string;
}

type Ready = Extract<Review, { status: 'ready' }>;

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const byPath = (a: PathProblem, b: PathProblem): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

export interface Header {
  path: string;
  job: string;
  trial: string;
  task: string | null;
  agent: string | null;
  model: string | null;
  /** The trajectory file read, relative to the trial folder. */
  readFrom: string;
  /** e.g. `ATIF-v1.7`. */
  format: string;
}

function header(info: TrialInfo, review: Ready): Header {
  return {
    path: info.ref.path,
    job: info.ref.job,
    trial: info.ref.trial,
    task: info.task,
    agent: info.agent,
    model: info.model,
    readFrom: review.readFrom,
    format: review.model.format.version,
  };
}

/** Read one trial as far as its trajectory; say why when that is not possible. */
function load(ref: TrialRef, withVerifier: boolean): { info: TrialInfo; review: Ready } | { problem: string } {
  try {
    const info = readTrialInfo(ref);
    const review = reviewTrial(info, withVerifier);
    if (review.status === 'none') return { problem: NO_TRAJECTORY };
    if (review.status === 'error') return { problem: `The trajectory could not be read: ${review.error}` };
    return { info, review };
  } catch (error) {
    return { problem: reason(error) };
  }
}

function eachTrial<T>(paths: readonly string[], withVerifier: boolean, make: (info: TrialInfo, review: Ready) => T): Outcome<T> {
  const { trials, problems } = expandTrials(paths);
  const results: T[] = [];
  const errors = [...problems];
  for (const ref of trials) {
    const loaded = load(ref, withVerifier);
    if ('problem' in loaded) {
      errors.push({ path: ref.path, message: loaded.problem });
      continue;
    }
    try {
      results.push(make(loaded.info, loaded.review));
    } catch (error) {
      errors.push({ path: ref.path, message: `The analysis failed: ${reason(error)}` });
    }
  }
  return { results, errors: errors.sort(byPath) };
}

// ---------------------------------------------------------------------------
// failures
// ---------------------------------------------------------------------------

/**
 * A failure count as it may honestly be stated. `exact` is set only when the
 * status of every command is known. When some commands have no recorded
 * status only `atLeast` is set, and when nothing is known both are null.
 */
export interface FailureCount {
  exact: number | null;
  atLeast: number | null;
}

export function failureCount(index: FailureIndex): FailureCount {
  if (index.availability === 'unavailable') return { exact: null, atLeast: null };
  if (index.availability === 'partial') return { exact: null, atLeast: index.failureCount };
  return { exact: index.failureCount, atLeast: index.failureCount };
}

export interface MarkOut {
  step: number;
  action: string | null;
  kind: Mark['kind'];
  detail: string;
}

const markOut = (mark: Mark): MarkOut => ({ step: mark.stepId, action: mark.actionId ?? null, kind: mark.kind, detail: mark.detail });

export interface FailuresResult extends Header {
  /** `verifier_result.rewards` as result.json holds it. */
  reward: unknown;
  exception: string | null;
  availability: FailureIndex['availability'];
  /** Where the marks come from, or why there are none. */
  source: string;
  failureCount: FailureCount;
  commands: { total: number; withStatus: number };
  firstFailedStep: number | null;
  lastFailedStep: number | null;
  marks: MarkOut[];
  /** When availability is `unavailable`: marks the record would support, kept out of every count. */
  withheldMarks: MarkOut[];
  strip: {
    case: string;
    headline: string;
    lines: string[];
    landingStep: number;
    links: { label: string; step: number }[];
  };
  note: string | null;
}

export function failures(paths: readonly string[]): Outcome<FailuresResult> {
  return eachTrial(paths, true, (info, review) => {
    const index = review.failures;
    return {
      ...header(info, review),
      reward: info.rewards,
      exception: info.exceptionType,
      availability: index.availability,
      source: index.source,
      failureCount: failureCount(index),
      commands: { total: index.commandCount, withStatus: index.commandsWithStatus },
      firstFailedStep: index.firstFailedStepId ?? null,
      lastFailedStep: index.lastFailedStepId ?? null,
      marks: index.marks.map(markOut),
      withheldMarks: index.withheldMarks.map(markOut),
      strip: {
        case: review.strip.case,
        headline: review.strip.headline,
        lines: review.strip.lines,
        landingStep: review.strip.landingStepId,
        links: review.strip.links.map((link) => ({ label: link.label, step: link.stepId })),
      },
      note: review.note,
    };
  });
}

// ---------------------------------------------------------------------------
// flags
// ---------------------------------------------------------------------------

export interface FlagOut {
  kind: FlagKind;
  severity: string;
  step: number;
  action: string;
  evidence: string;
  outcome: string;
  /** Repeated commands and loops: how many times, and the step of the last one. */
  count: number | null;
  lastStep: number | null;
}

export interface FlagsResult extends Header {
  flags: FlagOut[];
  /** Kinds this trial could not be checked for. For these, no flag means not known. */
  notChecked: { kind: FlagKind; reason: string }[];
  /**
   * Per kind. `count` is null when the kind could not be checked and nothing
   * was found; `checked` is false whenever the kind is in `notChecked`, so a
   * count beside it is a lower bound.
   */
  summary: Record<string, { status: 'flagged' | 'none-found' | 'not-checked'; count: number | null; checked: boolean }>;
}

export function flags(paths: readonly string[]): Outcome<FlagsResult> {
  return eachTrial(paths, false, (info, review) => {
    const report = integrityFlags(review.model);
    const summary: FlagsResult['summary'] = {};
    for (const kind of FLAG_KINDS) {
      const status = flagStatus(report, kind);
      summary[kind] = {
        status,
        count: status === 'not-checked' ? null : report.summary[kind],
        checked: !report.notChecked.some((entry) => entry.kind === kind),
      };
    }
    return {
      ...header(info, review),
      flags: report.flags.map((flag) => ({
        kind: flag.kind,
        severity: flag.severity,
        step: flag.stepId,
        action: flag.actionId,
        evidence: flag.evidence,
        outcome: flag.outcome,
        count: flag.count ?? null,
        lastStep: flag.lastStepId ?? null,
      })),
      notChecked: report.notChecked.map((entry) => ({ kind: entry.kind, reason: entry.reason })),
      summary,
    };
  });
}

// ---------------------------------------------------------------------------
// files
// ---------------------------------------------------------------------------

export interface ChangeOut {
  path: string;
  step: number;
  action: string;
  op: string;
  /** Source path of a move or copy. */
  from: string | null;
  confidence: string;
  outcome: string;
  via: string;
  linesAdded: number | null;
  linesDeleted: number | null;
  /** False when the diff's line numbers are placeholders; null when there is no diff. */
  lineNumbersKnown: boolean | null;
  note: string | null;
  hasDiff: boolean;
  /** Only with `--diffs`. */
  diff?: string | null;
}

export interface FilesResult extends Header {
  counts: { files: number; added: number; modified: number; deleted: number; changes: number; attempted: number };
  files: {
    path: string;
    status: string;
    finalContentKnown: boolean;
    dependsOnUnrecordedOutcome: boolean;
    changes: ChangeOut[];
  }[];
  /** Changes from actions recorded as failed: asked for, not applied. */
  attempted: ChangeOut[];
}

export function files(paths: readonly string[], opts: { diffs: boolean }): Outcome<FilesResult> {
  const changeOut = (change: FileChange): ChangeOut => {
    const out: ChangeOut = {
      path: change.path,
      step: change.stepId,
      action: change.actionId,
      op: change.op,
      from: change.from ?? null,
      confidence: change.confidence,
      outcome: change.outcome,
      via: change.via,
      linesAdded: change.linesAdded ?? null,
      linesDeleted: change.linesDeleted ?? null,
      lineNumbersKnown: change.lineNumbersKnown ?? null,
      note: change.note ?? null,
      hasDiff: change.diff !== undefined,
    };
    if (opts.diffs) out.diff = change.diff ?? null;
    return out;
  };
  return eachTrial(paths, false, (info, review) => {
    const set = fileChanges(review.model);
    const withStatus = (status: string): number => set.files.filter((file) => file.status === status).length;
    return {
      ...header(info, review),
      counts: {
        files: set.files.length,
        added: withStatus('added'),
        modified: withStatus('modified'),
        deleted: withStatus('deleted'),
        changes: set.changes.length,
        attempted: set.attempted.length,
      },
      files: set.files.map((file) => ({
        path: file.path,
        status: file.status,
        finalContentKnown: file.finalContentKnown,
        dependsOnUnrecordedOutcome: file.dependsOnUnrecordedOutcome,
        changes: file.changes.map(changeOut),
      })),
      attempted: set.attempted.map(changeOut),
    };
  });
}

// ---------------------------------------------------------------------------
// triage
// ---------------------------------------------------------------------------

export interface TriageGroupOut {
  key: string;
  basis: SignatureBasis;
  /** The basis in plain words. */
  basisLabel: string;
  label: string;
  count: number;
  exceptionType: string | null;
  tests: string[] | null;
  command: { word: string | null; exitCode: number } | null;
  tasks: Tally[];
  agents: Tally[];
  notes: Tally[];
  /** The first ones are of different tasks, so opening a few from the top covers the most ground. */
  trials: { path: string; trial: string; task: string | null; agent: string | null; model: string | null; reason: string; notes: string[] }[];
}

export interface TriageResult {
  path: string;
  job: string;
  totals: { trials: number; passed: number; unsuccessful: number; noVerdict: number; unreadable: number };
  /** Unsuccessful trials by the most specific recorded cause, largest group first. */
  groups: TriageGroupOut[];
  noVerdict: { path: string; trial: string; task: string | null; reason: string }[];
  /** Trials whose files could not be read: whether they passed is not known. Also listed in `errors`. */
  unreadable: { path: string; trial: string; message: string }[];
}

interface FailedTrial extends TriageTrial {
  path: string;
  recordedTask: string | null;
  reason: string;
}

const TASK_NOT_RECORDED = 'task not recorded';

/**
 * The cause of one unsuccessful trial, read as far as the cause needs (the
 * app's `readTrial` in viewer/app/review/triage.tsx): the exception first; the
 * verifier's test results only when there is no exception; the trajectory
 * only when the tests name no failure either.
 */
function signatureOf(info: TrialInfo): FailureSignature {
  const exceptionType = info.exceptionType;
  if (exceptionType) return failureSignature({ exceptionType });
  const ctrf = readCtrf(info.ref);
  const tests = failedTestsFromCtrf(ctrf);
  if (tests.status === 'ok' && tests.failed.length > 0) return failureSignature({ ctrf });
  const review = reviewTrial(info, false);
  if (review.status === 'ready') return failureSignature({ ctrf, trial: review.model, failures: review.failures });
  return failureSignature({
    ctrf,
    trajectoryProblem: review.status === 'error' ? `The trajectory could not be read: ${review.error}.` : 'This trial has no trajectory file.',
  });
}

function triageJob(job: JobRef, errors: PathProblem[]): TriageResult {
  const states: TriageState[] = [];
  const failed: FailedTrial[] = [];
  const noVerdict: TriageResult['noVerdict'] = [];
  const unreadable: TriageResult['unreadable'] = [];
  for (const ref of job.trials) {
    try {
      const info = readTrialInfo(ref);
      if (!info.finished) {
        states.push('no-verdict');
        noVerdict.push({ path: ref.path, trial: ref.trial, task: info.task, reason: 'not finished' });
        continue;
      }
      const call = trialOutcome(info.resultLike);
      if (call.outcome === 'unsuccessful') {
        failed.push({
          name: ref.trial,
          path: ref.path,
          task: info.task ?? TASK_NOT_RECORDED,
          recordedTask: info.task,
          agent: info.agent,
          model: info.model,
          signature: signatureOf(info),
          reason: call.reason,
        });
      } else if (call.outcome === 'no-verdict') {
        noVerdict.push({ path: ref.path, trial: ref.trial, task: info.task, reason: call.reason });
      }
      states.push(call.outcome);
    } catch (error) {
      states.push('unreadable');
      unreadable.push({ path: ref.path, trial: ref.trial, message: reason(error) });
      errors.push({ path: ref.path, message: reason(error) });
    }
  }
  const totals = triageTotals(states);
  return {
    path: job.path,
    job: job.job,
    totals: { trials: totals.trials, passed: totals.passed, unsuccessful: totals.unsuccessful, noVerdict: totals.noVerdict, unreadable: totals.unreadable },
    groups: groupFailures(failed).map((group) => ({
      key: group.key,
      basis: group.signature.basis,
      basisLabel: SIGNATURE_BASIS_LABEL[group.signature.basis],
      label: group.signature.label,
      count: group.count,
      exceptionType: group.signature.exceptionType ?? null,
      tests: group.signature.tests ?? null,
      command: group.signature.command ? { word: group.signature.command.word ?? null, exitCode: group.signature.command.exitCode } : null,
      tasks: group.tasks,
      agents: group.agents,
      notes: group.notes,
      trials: group.trials.map((trial) => ({
        path: trial.path,
        trial: trial.name,
        task: trial.recordedTask,
        agent: trial.agent ?? null,
        model: trial.model ?? null,
        reason: trial.reason,
        notes: trial.signature.notes,
      })),
    })),
    noVerdict,
    unreadable,
  };
}

export function triage(paths: readonly string[]): Outcome<TriageResult> {
  const { jobs, problems } = expandJobs(paths);
  const errors = [...problems];
  const results = jobs.map((job) => triageJob(job, errors));
  return { results, errors: errors.sort(byPath) };
}

// ---------------------------------------------------------------------------
// diff
// ---------------------------------------------------------------------------

export interface RefOut {
  step: number;
  action: string;
  label: string;
}

const refOut = (ref: ActionRef): RefOut => ({ step: ref.stepId, action: ref.actionId, label: ref.label });

export interface DiffSide extends Header {
  reward: unknown;
  exception: string | null;
  steps: number;
  actions: number;
  availability: FailureIndex['availability'];
  failureCount: FailureCount;
}

export interface TailOut {
  /** Actions after the divergence, all of them. */
  count: number;
  /** The first ones, up to `--limit`. */
  items: RefOut[];
  truncated: boolean;
}

export interface DiffResult {
  a: DiffSide;
  b: DiffSide;
  /** Null when a trial does not record its task. */
  sameTask: boolean | null;
  /** Actions the two trials share from the start. */
  matched: number;
  /** Matched pairs that write the same file with different content. */
  matchedWithDifferentContent: { a: RefOut; b: RefOut }[];
  /** True when the trials differ from the first action. */
  emptyPrefix: boolean;
  /** The first action that differs, on each side. Null when the trials match to the end. */
  divergence: { a: RefOut | null; b: RefOut | null } | null;
  tails: { a: TailOut; b: TailOut };
  /** After the divergence: the same written path, or the identical command, on both sides. */
  crossLinks: { a: RefOut; b: RefOut }[];
}

export const DEFAULT_TAIL_LIMIT = 50;

export function diff(pathA: string, pathB: string, opts: { force: boolean; limit: number }): Outcome<DiffResult> {
  const errors: PathProblem[] = [];
  const infos: TrialInfo[] = [];
  for (const path of [pathA, pathB]) {
    const { trials, problems } = expandTrials([path]);
    if (problems.length > 0) {
      errors.push(...problems);
    } else if (!isTrial(path) || trials.length !== 1) {
      errors.push({ path, message: `Not a trial folder: ${path}. \`diff\` takes two trial folders.` });
    } else {
      try {
        infos.push(readTrialInfo(trials[0] as TrialRef));
      } catch (error) {
        errors.push({ path, message: reason(error) });
      }
    }
  }
  const [a, b] = infos;
  if (errors.length > 0 || !a || !b) return { results: [], errors };

  const sameTask = a.task !== null && b.task !== null ? a.task === b.task : null;
  if (sameTask !== true && !opts.force) {
    const refusal =
      sameTask === false
        ? `These are trials of different tasks (${a.task} and ${b.task}). Only trials of the same task are compared; pass --force to line them up anyway.`
        : `The task of ${a.task === null ? a.ref.path : b.ref.path} is not recorded, so these are not known to be trials of the same task. Pass --force to line them up anyway.`;
    return { results: [], errors: [{ path: a.task !== null && b.task === null ? b.ref.path : a.ref.path, message: refusal }], refusal };
  }

  const sides: { info: TrialInfo; review: Ready }[] = [];
  for (const info of [a, b]) {
    const loaded = load(info.ref, false);
    if ('problem' in loaded) errors.push({ path: info.ref.path, message: loaded.problem });
    else sides.push(loaded);
  }
  const [left, right] = sides;
  if (!left || !right) return { results: [], errors };

  const side = ({ info, review }: { info: TrialInfo; review: Ready }): DiffSide => ({
    ...header(info, review),
    reward: info.rewards,
    exception: info.exceptionType,
    steps: review.model.steps.length,
    actions: flattenActions(review.model).length,
    availability: review.failures.availability,
    failureCount: failureCount(review.failures),
  });
  const tail = (refs: ActionRef[]): TailOut => ({ count: refs.length, items: refs.slice(0, opts.limit).map(refOut), truncated: refs.length > opts.limit });

  try {
    const alignment = alignTrials(left.review.model, right.review.model);
    const result: DiffResult = {
      a: side(left),
      b: side(right),
      sameTask,
      matched: alignment.matched.length,
      matchedWithDifferentContent: alignment.matched.filter((pair) => pair.sameFileDifferentContent).map((pair) => ({ a: refOut(pair.a), b: refOut(pair.b) })),
      emptyPrefix: alignment.emptyPrefix,
      divergence: alignment.divergence
        ? { a: alignment.divergence.a ? refOut(alignment.divergence.a) : null, b: alignment.divergence.b ? refOut(alignment.divergence.b) : null }
        : null,
      tails: { a: tail(alignment.tailA), b: tail(alignment.tailB) },
      crossLinks: alignment.crossLinks.map((link) => ({ a: refOut(link.a), b: refOut(link.b) })),
    };
    return { results: [result], errors };
  } catch (error) {
    return { results: [], errors: [{ path: pathA, message: `The analysis failed: ${reason(error)}` }] };
  }
}

// ---------------------------------------------------------------------------
// search
// ---------------------------------------------------------------------------

export interface SearchResult extends Header {
  /** Places the text occurs in (a step's message, one action's output, …). */
  hitCount: number;
  /** Occurrences, over the hits listed. */
  matchCount: number;
  /** True when the listing stopped at `--limit`: there may be more. */
  limitReached: boolean;
  hits: { step: number; action: string | null; field: string; snippet: string; matches: number }[];
}

export const DEFAULT_SEARCH_LIMIT = 500;

export function search(paths: readonly string[], opts: { query: string; caseSensitive: boolean; limit: number }): Outcome<SearchResult> {
  return eachTrial(paths, false, (info, review) => {
    const hits = searchTrial(review.model, opts.query, { caseSensitive: opts.caseSensitive, limit: opts.limit });
    return {
      ...header(info, review),
      hitCount: hits.length,
      matchCount: hits.reduce((sum, hit) => sum + hit.matchCount, 0),
      limitReached: hits.length >= opts.limit,
      hits: hits.map((hit) => ({ step: hit.stepId, action: hit.actionId ?? null, field: hit.field, snippet: hit.snippet, matches: hit.matchCount })),
    };
  });
}
