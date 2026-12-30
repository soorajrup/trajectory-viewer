/**
 * Workflow 1: where did the trial fail.
 *
 * Marks come from recorded data only: an exit status, a tool-result error
 * flag, a truncation marker, and the exception in the trial's result. There
 * is no matching on words such as "error" in output.
 */

import { profileForAgent, statusRuleLabel } from './agents/index';
import { flattenActions } from './model';
import type { ActionModel, TrialModel } from './model';
import { statusCommandWord } from './shell';
import { truncate } from './util';

/** The parts of a trial's `result.json` this library uses. */
export interface TrialResultLike {
  reward?: number | Record<string, number> | null;
  exceptionType?: string | null;
  exceptionMessage?: string | null;
  verifierRan?: boolean;
}

export type MarkKind = 'failed-command' | 'error' | 'warning' | 'benign-nonzero' | 'exception';

export interface Mark {
  stepId: number;
  actionId?: string;
  kind: MarkKind;
  detail: string;
}

export interface FailureIndex {
  /**
   * 'available': the status of every command is known, so the counts are complete.
   * 'partial': some commands have a known status and some do not; the marks are
   *   real but the counts are a lower bound.
   * 'unavailable': nothing is known, either because no command has a status or
   *   because the agent's tools were not recognised at all.
   */
  availability: 'available' | 'partial' | 'unavailable';
  /** Human label, e.g. 'recorded exit codes (ATIF v2.0)' or 'rule: codex status line'. */
  source: string;
  marks: Mark[];
  /** failed-command + error + exception; benign-nonzero excluded unless `opts.countBenign`. */
  failureCount: number;
  /**
   * First and last step with a counted failed-command or error mark. The
   * exception mark is not included: it is pinned to the last step by rule and
   * says nothing about where the trial went wrong.
   */
  firstFailedStepId?: number;
  lastFailedStepId?: number;
  /** How many shell and script actions the trial has, and for how many the status is known. */
  commandCount: number;
  commandsWithStatus: number;
  /**
   * When `availability` is 'unavailable': the marks that recorded data would
   * still support (error flags on other tools, truncation). They are kept out
   * of `marks` and out of every count, because a partial list must not read
   * as the whole picture. Empty when available.
   */
  withheldMarks: Mark[];
}

export interface IndexFailuresOptions {
  /** Count benign non-zero exits (grep, rg, diff, test, [, cmp exiting 1) as failures. */
  countBenign?: boolean;
  /**
   * Take only a known exit code as "status known" for a command. By default a
   * recorded tool-result error flag on the command (true or false) also
   * counts, because for agents such as Claude Code that flag is the only
   * record a successful command leaves.
   */
  exitCodesOnly?: boolean;
}

/** Commands whose exit status 1 means "no match" or "differs", not a failure. */
export const BENIGN_COMMANDS: readonly string[] = ['grep', 'rg', 'diff', 'test', '[', 'cmp'];

/**
 * True for exit status 1 from a command line whose status comes from one of
 * `BENIGN_COMMANDS`: the line's main command (after any `cd`, `export` and
 * the like, `sudo` and `VAR=value`), or the last part of its pipeline. So
 * `cd /app && grep x f` and `cat log | grep x` are benign, and
 * `grep x f | wc -l` is not. See `statusCommandWord` for what the text
 * cannot tell.
 */
export function isBenignNonZero(action: ActionModel): boolean {
  if (action.exitCode !== 1 || !action.shell) return false;
  const word = statusCommandWord(action.shell.command);
  if (word === undefined) return false;
  return BENIGN_COMMANDS.includes(word) || isProbe(word, action.shell.command);
}

/**
 * Commands that only ask whether a program exists: `which x`, `type x`,
 * `command -v x`. Exit status 1 from one of these means "not installed",
 * which is an answer, not a failure. `command` counts only with `-v` or `-V`;
 * without them it runs the program it names.
 */
export const PROBE_COMMANDS: readonly string[] = ['which', 'type', 'command -v'];

function isProbe(word: string, command: string): boolean {
  if (word === 'which' || word === 'type') return true;
  return word === 'command' && /(^|[\s;&|(])command\s+-[vV]\b/.test(command);
}

function isCommand(action: ActionModel): boolean {
  return action.kind === 'shell' || action.kind === 'script';
}

function commandLabel(action: ActionModel): string {
  return truncate((action.shell?.command ?? action.name).replace(/\s+/g, ' ').trim(), 120);
}

function sourceLabel(trial: TrialModel, actions: ActionModel[]): string {
  const sources = new Set<string>();
  for (const action of actions) {
    if (action.exitSource !== 'none') sources.add(action.exitSource);
  }
  const labels: string[] = [];
  if (sources.has('recorded')) {
    labels.push(trial.format.major === 2 ? 'recorded exit codes (ATIF v2.0)' : `recorded (${trial.format.version})`);
  }
  for (const source of [...sources].sort()) {
    if (source.startsWith('rule:')) labels.push(statusRuleLabel(source.slice('rule:'.length)));
  }
  return labels.join('; ');
}

/** The sentence shown wherever failure data is missing. */
export const UNAVAILABLE_NOTE = 'exit status not recorded for this agent and format';

/** Shown when the trial's tools could not be told apart from commands. */
export const TOOLS_NOT_RECOGNISED_NOTE = "this agent's tools are not recognised, so its commands and their exit status are not known";

/**
 * Index the failures of one trial. Only the trial's own steps are read:
 * a subagent's steps are numbered separately and are indexed by passing
 * `trial.subagents[n].trial`.
 */
export function indexFailures(trial: TrialModel, result?: TrialResultLike, opts: IndexFailuresOptions = {}): FailureIndex {
  const actions = flattenActions(trial);
  const commands = actions.filter(isCommand);
  const statusKnown = (action: ActionModel): boolean =>
    action.exitCode !== undefined || (!opts.exitCodesOnly && action.errored !== undefined);
  const commandsWithStatus = commands.filter(statusKnown).length;
  // Unknown must never look like zero.
  // (1) Commands exist, and not one of them has a known status.
  // (2) The trial has actions, none of them was recognised as a command, the
  //     agent is one this library has no status rule for, and nothing in the
  //     file records a status: the agent's shell tool goes by a name we do not
  //     know, so "no failed commands" would be a guess.
  const agentHasRules = profileForAgent(trial.agent.name).rules.length > 0;
  const nothingRecorded = actions.every((action) => action.exitSource === 'none');
  const toolsNotRecognised = commands.length === 0 && actions.length > 0 && !agentHasRules && nothingRecorded;
  const unavailable = (commands.length > 0 && commandsWithStatus === 0) || toolsNotRecognised;
  // Some commands have a status and some do not: what is marked is real, the count is a lower bound.
  const partial = !unavailable && commandsWithStatus < commands.length;

  const found: Mark[] = [];
  for (const action of actions) {
    const base = { stepId: action.stepId, actionId: action.id };
    if (isCommand(action) && action.exitCode !== undefined && action.exitCode !== 0) {
      if (isBenignNonZero(action)) {
        found.push({ ...base, kind: 'benign-nonzero', detail: `exit ${action.exitCode} (non-zero, not counted): ${commandLabel(action)}` });
      } else {
        found.push({ ...base, kind: 'failed-command', detail: `exit ${action.exitCode}: ${commandLabel(action)}` });
      }
    } else if (action.errored === true) {
      found.push({ ...base, kind: 'error', detail: `${action.name}: ${action.errorMessage ?? 'tool reported an error'}` });
    } else if (!isCommand(action) && action.exitCode !== undefined && action.exitCode !== 0) {
      // A tool that is not a command but reports a status (a patch tool, for example).
      found.push({ ...base, kind: 'error', detail: `${action.name}: exit ${action.exitCode}` });
    }
    if (action.truncated) {
      const fields = action.truncatedFields && action.truncatedFields.length > 0 ? action.truncatedFields.join(', ') : 'output';
      found.push({ ...base, kind: 'warning', detail: `truncated: ${fields}` });
    }
  }

  const marks: Mark[] = unavailable ? [] : found;
  const withheldMarks: Mark[] = unavailable ? found : [];

  const exceptionType = result?.exceptionType;
  if (exceptionType) {
    const last = trial.steps[trial.steps.length - 1];
    const message = result?.exceptionMessage ? `: ${truncate(result.exceptionMessage.trim(), 300)}` : '';
    marks.push({ stepId: last ? last.stepId : 0, kind: 'exception', detail: `${exceptionType}${message}` });
  }

  const counted = (mark: Mark): boolean =>
    mark.kind === 'failed-command' || mark.kind === 'error' || mark.kind === 'exception' || (mark.kind === 'benign-nonzero' && opts.countBenign === true);
  const failureCount = marks.filter(counted).length;
  const failedSteps = marks.filter((mark) => counted(mark) && mark.kind !== 'exception').map((mark) => mark.stepId);

  // Step ids are compared by position in the trial, not by value.
  const position = new Map<number, number>();
  trial.steps.forEach((step, index) => {
    if (!position.has(step.stepId)) position.set(step.stepId, index);
  });
  failedSteps.sort((a, b) => (position.get(a) ?? 0) - (position.get(b) ?? 0));

  const index: FailureIndex = {
    availability: unavailable ? 'unavailable' : partial ? 'partial' : 'available',
    source: unavailable
      ? toolsNotRecognised
        ? TOOLS_NOT_RECOGNISED_NOTE
        : UNAVAILABLE_NOTE
      : (sourceLabel(trial, actions) || (commands.length === 0 ? 'no shell or script actions in this trial' : '')) +
        (partial ? `; status recorded for ${commandsWithStatus} of ${commands.length} commands` : ''),
    marks,
    failureCount,
    commandCount: commands.length,
    commandsWithStatus,
    withheldMarks,
  };
  const first = failedSteps[0];
  const last = failedSteps[failedSteps.length - 1];
  if (first !== undefined) index.firstFailedStepId = first;
  if (last !== undefined) index.lastFailedStepId = last;
  return index;
}
