/**
 * Trials on disk: which folders are trials, and what the analysis library is
 * given for each one.
 *
 * Folders are told apart the way the launcher does it (`_is_trial` and
 * `_is_job` in launcher/src/trajectory_review/cli.py). The library's inputs
 * are assembled the way the web app does it (`resultOf`, `verifierDigest` and
 * `analyse` in viewer/app/review/use-review.ts), so a command and the page for
 * the same trial say the same thing. Those three live in the app, not in the
 * library; the copies here must follow them.
 */

import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, normalize, resolve } from 'node:path';

import { buildStrip, indexFailures, readTrajectory, resultFromHarbor, verifierDigest as libraryVerifierDigest } from '../../analysis/src/index';
import type { FailureIndex, Strip, TrialModel, TrialResultLike } from '../../analysis/src/index';

export const V2_FILE = 'agent/trajectory.atif.jsonl';
export const V1_FILE = 'agent/trajectory.json';

/** A problem with one trial's files. The message is shown as it is. */
export class TrialError extends Error {}

export type Json = Record<string, unknown>;

export interface TrialRef {
  /** The folder, as the path given on the command line leads to it. */
  path: string;
  job: string;
  trial: string;
}

export interface JobRef {
  path: string;
  job: string;
  trials: TrialRef[];
}

export interface PathProblem {
  path: string;
  message: string;
}

// ---------------------------------------------------------------------------
// Which folders are trials
// ---------------------------------------------------------------------------

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Names of the visible sub-folders, sorted. A folder that cannot be read has none. */
function subdirs(folder: string): string[] {
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return [];
  }
  return names.filter((name) => !name.startsWith('.') && isDir(join(folder, name))).sort();
}

/** A trial folder holds result.json or config.json beside agent/ or verifier/. */
export function isTrial(folder: string): boolean {
  const hasRecord = isFile(join(folder, 'result.json')) || isFile(join(folder, 'config.json'));
  return hasRecord && (isDir(join(folder, 'agent')) || isDir(join(folder, 'verifier')));
}

export function isJob(folder: string): boolean {
  return subdirs(folder).some((name) => isTrial(join(folder, name)));
}

function trialRef(path: string): TrialRef {
  const full = resolve(path);
  return { path, job: basename(dirname(full)) || 'job', trial: basename(full) };
}

function jobRef(path: string): JobRef {
  const job = basename(resolve(path));
  const trials = subdirs(path)
    .map((name) => join(path, name))
    // A linked trial folder is left out, as the launcher leaves it out.
    .filter((child) => isTrial(child) && !isSymlink(child))
    .map((child) => ({ path: child, job, trial: basename(child) }));
  return { path, job, trials };
}

const byPath = <T extends { path: string }>(a: T, b: T): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/**
 * The jobs the given paths lead to, sorted by path. A trial folder named on
 * its own is a job of one trial, named for the folder above it. A folder
 * named twice is listed once.
 */
export function expandJobs(paths: readonly string[]): { jobs: JobRef[]; problems: PathProblem[] } {
  const jobs: JobRef[] = [];
  const problems: PathProblem[] = [];
  for (const given of paths) {
    const path = normalize(given).replace(/(?<=.)[\\/]+$/, '');
    let stat;
    try {
      stat = statSync(path);
    } catch {
      problems.push({ path: given, message: `Folder not found: ${given}` });
      continue;
    }
    if (!stat.isDirectory()) {
      problems.push({ path: given, message: `Not a folder: ${given}` });
      continue;
    }
    if (isTrial(path)) {
      const trial = trialRef(path);
      jobs.push({ path, job: trial.job, trials: [trial] });
    } else if (isJob(path)) {
      jobs.push(jobRef(path));
    } else {
      const inside = subdirs(path)
        .map((name) => join(path, name))
        .filter((child) => isJob(child) && !isSymlink(child));
      if (inside.length === 0) {
        problems.push({
          path: given,
          message:
            `No Harbor trials found in ${given}. Expected a trial folder (result.json beside agent/ and verifier/), ` +
            'a job folder holding trial folders, or a folder of job folders.',
        });
      }
      for (const child of inside) jobs.push(jobRef(child));
    }
  }

  return { jobs: once(jobs).sort(byPath), problems };
}

/** Each folder once, whichever path reached it first. */
function once<T extends { path: string }>(items: readonly T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    let real: string;
    try {
      real = realpathSync(item.path);
    } catch {
      real = resolve(item.path);
    }
    if (seen.has(real)) return false;
    seen.add(real);
    return true;
  });
}

/** Every trial the given paths lead to, sorted by path. */
export function expandTrials(paths: readonly string[]): { trials: TrialRef[]; problems: PathProblem[] } {
  const { jobs, problems } = expandJobs(paths);
  return { trials: once(jobs.flatMap((job) => job.trials)).sort(byPath), problems };
}

// ---------------------------------------------------------------------------
// Reading one trial's files
// ---------------------------------------------------------------------------

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const object = (value: unknown): Json | undefined => (isObject(value) ? value : undefined);
const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

/**
 * True for an ordinary file. A link is treated as not there: the launcher
 * never shows the app a linked file, because it could lead out of the trial.
 */
function ordinaryFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

function ordinaryDir(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The text of a file inside the trial, or null when it is not there or cannot be read. */
function optionalText(trial: string, folder: string, name: string): string | null {
  if (!ordinaryDir(join(trial, folder)) || !ordinaryFile(join(trial, folder, name))) return null;
  try {
    return readFileSync(join(trial, folder, name), 'utf8');
  } catch {
    return null;
  }
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface TrialInfo {
  ref: TrialRef;
  /** The trial's result.json; null when it has none (a trial that has not finished). */
  result: Json | null;
  task: string | null;
  agent: string | null;
  model: string | null;
  /** The agent's name as the result records it: the hint the reader is given. */
  reportedAgent: string | null;
  finished: boolean;
  /** What the library is told about the result; undefined when there is no result.json. */
  resultLike: TrialResultLike | undefined;
  /** `verifier_result.rewards` as written, or null. */
  rewards: unknown;
  exceptionType: string | null;
}

/** The parts of Harbor's trial result the analysis uses: the library's reading, shared with the app. */
export function resultOf(result: Json | null): TrialResultLike | undefined {
  return resultFromHarbor(result as Parameters<typeof resultFromHarbor>[0]);
}

/**
 * Read a trial's result.json, or its config.json when it has no result yet.
 * Throws `TrialError` when result.json is there and is not a JSON object.
 */
export function readTrialInfo(ref: TrialRef): TrialInfo {
  const resultPath = join(ref.path, 'result.json');
  let result: Json | null = null;
  if (ordinaryFile(resultPath)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(resultPath, 'utf8'));
    } catch (error) {
      throw new TrialError(`result.json could not be read: ${reason(error)}`);
    }
    if (!isObject(parsed)) throw new TrialError('result.json could not be read: it is not a JSON object');
    result = parsed;
  }

  let config: Json | undefined = object(result?.config);
  if (!result && ordinaryFile(join(ref.path, 'config.json'))) {
    try {
      config = object(JSON.parse(readFileSync(join(ref.path, 'config.json'), 'utf8')));
    } catch {
      config = undefined;
    }
  }
  const configAgent = object(config?.agent);
  const configTask = object(config?.task);
  const agentInfo = object(result?.agent_info);
  const modelInfo = object(agentInfo?.model_info);

  // Harbor's trial list names a custom agent (one loaded by import path) from its configuration.
  const reportedAgent = text(agentInfo?.name) ?? text(configAgent?.name);
  const agent = text(configAgent?.import_path) ? (text(configAgent?.name) ?? text(configAgent?.import_path)) : reportedAgent;
  const configModel = text(configAgent?.model_name);
  const model = text(modelInfo?.name) ?? (result ? null : configModel ? configModel.slice(configModel.indexOf('/') + 1) : null);
  const taskPath = text(configTask?.path);
  const task = text(result?.task_name) ?? text(configTask?.name) ?? (taskPath ? basename(taskPath) : null);

  const resultLike = resultOf(result);
  return {
    ref,
    result,
    task,
    agent,
    model,
    reportedAgent,
    finished: text(result?.finished_at) !== null,
    resultLike,
    rewards: object(result?.verifier_result)?.rewards ?? null,
    exceptionType: resultLike?.exceptionType ?? null,
  };
}

/** The text of the verifier's test results, or null when the trial has none. */
export function readCtrf(ref: TrialRef): string | null {
  return optionalText(ref.path, 'verifier', 'ctrf.json');
}

/**
 * The verifier's verdict in a few lines, for the strip (the app's
 * `verifierDigest`): the failed tests from the CTRF file when there is one,
 * otherwise the last lines of the verifier's log.
 */
export function verifierDigest(output: { stdout: string | null; ctrf: string | null }): string | undefined {
  return libraryVerifierDigest(output);
}

export type Review =
  | {
      status: 'ready';
      model: TrialModel;
      failures: FailureIndex;
      strip: Strip;
      /** The file the trajectory was read from, relative to the trial folder. */
      readFrom: string;
      /** Set when the trial has a v2.0 file that could not be used, so the v1 file was read instead. */
      note: string | null;
    }
  | { status: 'none' }
  | { status: 'error'; error: string };

export const NO_TRAJECTORY = `This trial has no trajectory file (${V2_FILE} or ${V1_FILE}).`;

/**
 * Read the trial's trajectory and index its failures (the app's `analyse`).
 * The v2.0 file is used when the trial has one; a v2.0 file that cannot be
 * loaded falls back to the v1 file.
 *
 * `withVerifier` adds the verifier's digest to the strip, as the trial page
 * does. Throws `TrialError` when the v1 file is not a JSON object: Harbor's
 * server refuses such a file, so the app never gets to read it.
 */
export function reviewTrial(info: TrialInfo, withVerifier: boolean): Review {
  const dir = info.ref.path;
  const agentDir = ordinaryDir(join(dir, 'agent'));
  let v2: string | null = null;
  let note: string | null = null;
  if (agentDir && ordinaryFile(join(dir, V2_FILE))) {
    try {
      v2 = readFileSync(join(dir, V2_FILE), 'utf8');
    } catch (error) {
      note = `${V2_FILE} could not be loaded (${reason(error)}); the v1 file was read instead.`;
    }
  }

  let v1: Json | null = null;
  if (!v2 && agentDir && ordinaryFile(join(dir, V1_FILE))) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(join(dir, V1_FILE), 'utf8'));
    } catch (error) {
      throw new TrialError(`${V1_FILE} could not be read: ${reason(error)}`);
    }
    if (!isObject(parsed)) throw new TrialError(`${V1_FILE} could not be read: it is not a JSON object`);
    v1 = parsed;
  }

  const hints = { agentName: info.reportedAgent ?? undefined };
  try {
    let model: TrialModel;
    let readFrom: string;
    if (v2) {
      model = readTrajectory(v2, hints);
      readFrom = V2_FILE;
    } else if (v1) {
      model = readTrajectory(v1, hints);
      readFrom = V1_FILE;
    } else {
      return { status: 'none' };
    }
    const digest = withVerifier
      ? verifierDigest({ stdout: optionalText(dir, 'verifier', 'test-stdout.txt'), ctrf: readCtrf(info.ref) })
      : undefined;
    const failures = indexFailures(model, info.resultLike);
    const strip = buildStrip(model, failures, info.resultLike, digest);
    return { status: 'ready', model, failures, strip, readFrom, note: v1 ? note : null };
  } catch (cause) {
    const line = (cause as { line?: number } | null)?.line;
    const message = reason(cause);
    return { status: 'error', error: line ? `${message} (line ${line})` : message };
  }
}
