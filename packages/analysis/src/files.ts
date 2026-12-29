/**
 * Workflow 2: what files changed.
 *
 * A trajectory does not hold the starting filesystem. This module shows what
 * is recorded and labels what is not:
 *
 * - Outcome first. A change from an action recorded as failed is listed under
 *   `attempted` and never enters the rebuilt files. A change whose action has
 *   no recorded outcome is shown, labelled `outcome-not-recorded`, and is
 *   never called exact.
 * - `exact`: an edit tool or a v2.0 canonical file action, on an action
 *   recorded as succeeded.
 * - `inferred`: read from the text of a shell command (`cat > f <<EOF`,
 *   `echo … > f`, `tee`, `rm`, `mv`, `cp`), or an edit tool whose outcome is
 *   not recorded.
 * - `touched-unknown`: the path is known and the content is not (`sed -i`, a
 *   redirect from another program, a v2.0 write with no diff, `cp`/`mv` from a
 *   file whose content is not known). Listed with its step, no diff.
 *
 * Side effects of programs (installs, build outputs, anything a script writes
 * that is not in its arguments) are not visible and are not listed.
 */

import { addedDiff, appendedDiff, applyRecordedDiff, contentDiff, hunkOnlyDiff, recordedDiff, removedDiff } from './diff';
import type { DiffResult } from './diff';
import type { ActionModel, FileOp, FileOpKind, TrialModel } from './model';
import { ONE_MB, exceedsBytes, resolvePosix } from './util';

export type Confidence = 'exact' | 'inferred' | 'touched-unknown';
export type ChangeOutcome = 'applied' | 'attempted-not-applied' | 'outcome-not-recorded';

export interface FileChange {
  path: string;
  stepId: number;
  actionId: string;
  op: FileOpKind;
  /** Source path of a move or copy. */
  from?: string;
  confidence: Confidence;
  outcome: ChangeOutcome;
  diff?: string;
  linesAdded?: number;
  linesDeleted?: number;
  /** 'binary' or 'large' when no diff is made for that reason; otherwise a short remark on what is not known. */
  note?: string;
  /**
   * False when the diff's hunk headers carry placeholder line numbers: the
   * change is known by its text only, and where it sits in the file is not
   * recorded. Absent when there is no diff.
   */
  lineNumbersKnown?: boolean;
  /** Where the change was read from. */
  via: FileOp['via'];
}

export interface FileSummary {
  path: string;
  status: 'added' | 'modified' | 'deleted';
  changes: FileChange[];
  finalContent?: string;
  finalContentKnown: boolean;
  /** True when the final content rests on at least one change whose outcome is not recorded. */
  dependsOnUnrecordedOutcome: boolean;
}

export interface FileChangeSet {
  /** Changes that entered the rebuilt files, in trial order. */
  changes: FileChange[];
  files: FileSummary[];
  /** Changes from actions recorded as failed: asked for, not applied. */
  attempted: FileChange[];
}

export type FileAtStep =
  | { known: true; content: string; dependsOnUnrecordedOutcome: boolean }
  | { known: false; reason: string };

interface PathState {
  exists: boolean;
  content?: string;
  /** Content rests on a change whose outcome is not recorded. */
  unrecorded: boolean;
}

interface TimelineEntry {
  stepIndex: number;
  stepId: number;
  state: PathState;
}

interface Built {
  set: FileChangeSet;
  timeline: Map<string, TimelineEntry[]>;
}

const cache = new WeakMap<TrialModel, Built>();

function unreadable(text: string): 'binary' | 'large' | undefined {
  if (text.includes('\0')) return 'binary';
  if (exceedsBytes(text, ONE_MB)) return 'large';
  return undefined;
}

function applyEdits(content: string, edits: NonNullable<FileOp['edits']>): string | undefined {
  let out = content;
  for (const edit of edits) {
    if (edit.oldText === '') return undefined; // an insertion whose place in the file is not given as text
    const at = out.indexOf(edit.oldText);
    if (at === -1) return undefined;
    out = edit.replaceAll ? out.split(edit.oldText).join(edit.newText) : out.slice(0, at) + edit.newText + out.slice(at + edit.oldText.length);
  }
  return out;
}

interface Planned {
  change: FileChange;
  /** State of `change.path` after the change. */
  after: PathState;
  /** For a move: the source path stops existing. */
  vacates?: string;
}

function plan(op: FileOp, action: ActionModel, states: Map<string, PathState>, seen: Set<string>): Planned {
  const path = resolvePosix(op.path);
  const from = op.from === undefined ? undefined : resolvePosix(op.from);
  const prior = states.get(path);
  const priorContent = prior?.exists ? prior.content : undefined;
  const succeeded = action.outcome === 'succeeded';
  const outcome: ChangeOutcome = action.outcome === 'failed' ? 'attempted-not-applied' : succeeded ? 'applied' : 'outcome-not-recorded';
  const taint = (prior?.unrecorded ?? false) || !succeeded;

  const change: FileChange = {
    path,
    stepId: action.stepId,
    actionId: action.id,
    op: op.op,
    confidence: op.via === 'shell' ? 'inferred' : succeeded ? 'exact' : 'inferred',
    outcome,
    via: op.via,
  };
  if (from !== undefined) change.from = from;

  const setDiff = (result: DiffResult, lineNumbersKnown: boolean): void => {
    change.diff = result.diff;
    change.linesAdded = result.linesAdded;
    change.linesDeleted = result.linesDeleted;
    change.lineNumbersKnown = lineNumbersKnown;
  };
  /** A diff the file records, shown as recorded; the recorded line counts win over counting. */
  const setRecorded = (diff: string): void => {
    const shaped = recordedDiff(path, diff);
    change.diff = shaped.diff;
    change.linesAdded = op.linesAdded ?? shaped.linesAdded;
    change.linesDeleted = op.linesDeleted ?? shaped.linesDeleted;
    change.lineNumbersKnown = shaped.lineNumbersKnown;
  };
  const touched = (note: string | undefined): Planned => {
    change.confidence = 'touched-unknown';
    if (note !== undefined) change.note = note;
    if (op.linesAdded !== undefined) change.linesAdded = op.linesAdded;
    if (op.linesDeleted !== undefined) change.linesDeleted = op.linesDeleted;
    return { change, after: { exists: true, unrecorded: taint } };
  };
  const existedBefore = prior?.exists === true || (prior === undefined && seen.has(path));

  switch (op.op) {
    case 'delete': {
      if (priorContent !== undefined && unreadable(priorContent) === undefined) setDiff(removedDiff(path, priorContent), true);
      return { change, after: { exists: false, unrecorded: taint } };
    }

    case 'move': {
      const source = from === undefined ? undefined : states.get(from);
      const content = source?.exists ? source.content : undefined;
      if (op.via === 'shell' && content === undefined) {
        change.confidence = 'touched-unknown';
        change.note = `moved from ${from ?? '?'}, content not recorded`;
      }
      const after: PathState = { exists: true, unrecorded: taint || (source?.unrecorded ?? false) };
      if (content !== undefined) after.content = content;
      return from === undefined ? { change, after } : { change, after, vacates: from };
    }

    case 'create': {
      if (op.touchedOnly) return touched(op.note);
      let content = op.content;
      let sourceTaint = false;
      if (from !== undefined) {
        // A copy: the content is the source's, when that is known.
        const source = states.get(from);
        content = source?.exists ? source.content : undefined;
        sourceTaint = source?.unrecorded ?? false;
        if (content === undefined) return touched(`copy of ${from}, content not recorded`);
      }
      if (content === undefined) {
        // A recorded diff that is not a whole file (v2.0 `create` whose diff keeps or removes lines).
        if (op.diff !== undefined) {
          setRecorded(op.diff);
          return { change, after: { exists: true, unrecorded: taint } };
        }
        return touched('content not recorded');
      }
      const after: PathState = { exists: true, content, unrecorded: !succeeded || sourceTaint };
      const reason = unreadable(content);
      if (reason !== undefined) {
        change.note = reason;
        return { change, after };
      }
      if (existedBefore) change.op = 'edit'; // writing a whole file over one that was already there
      if (priorContent !== undefined && unreadable(priorContent) === undefined) {
        setDiff(contentDiff(path, priorContent, content, 3), true);
      } else {
        setDiff(addedDiff(path, content), true);
        if (existedBefore) change.note = 'replaces a file whose earlier content is not recorded';
      }
      return { change, after };
    }

    case 'append': {
      if (op.touchedOnly) return touched(op.note);
      const text = op.content;
      if (text === undefined) {
        if (op.diff === undefined) return touched('content not recorded');
        setRecorded(op.diff);
        const applied = priorContent === undefined ? undefined : applyRecordedDiff(priorContent, op.diff);
        const after: PathState = { exists: true, unrecorded: taint };
        if (applied !== undefined) after.content = applied;
        return { change, after };
      }
      const reason = unreadable(text);
      if (priorContent !== undefined) {
        const next = priorContent + text;
        const after: PathState = { exists: true, content: next, unrecorded: taint };
        if (reason !== undefined || unreadable(next) !== undefined) change.note = reason ?? unreadable(next) ?? 'large';
        else setDiff(contentDiff(path, priorContent, next, 0), true);
        return { change, after };
      }
      if (reason !== undefined) change.note = reason;
      else {
        setDiff(appendedDiff(path, text), false);
        change.note = 'appended to a file whose earlier content is not recorded';
      }
      return { change, after: { exists: true, unrecorded: taint } };
    }

    case 'edit': {
      if (op.touchedOnly) return touched(op.note);
      const after: PathState = { exists: true, unrecorded: taint };
      if (op.edits && op.edits.length > 0) {
        const texts = op.edits.map((e) => e.oldText + e.newText).join('');
        const reason = unreadable(texts);
        if (reason !== undefined) {
          change.note = reason;
          return { change, after };
        }
        const next = priorContent === undefined || unreadable(priorContent) !== undefined ? undefined : applyEdits(priorContent, op.edits);
        if (priorContent !== undefined && next !== undefined) {
          setDiff(contentDiff(path, priorContent, next, 0), true);
          after.content = next;
          return { change, after };
        }
        // The file before the edit is not known: show the recorded text of the hunk and nothing around it.
        if (op.diff !== undefined) {
          setRecorded(op.diff);
          change.lineNumbersKnown = false; // a patch tool's hunks carry no line numbers
        } else {
          setDiff(hunkOnlyDiff(path, op.edits), false);
        }
        if (priorContent !== undefined) change.note = 'old text not found in the rebuilt file; content after this step is not known';
        return { change, after };
      }
      if (op.diff !== undefined) {
        setRecorded(op.diff);
        const applied = priorContent === undefined ? undefined : applyRecordedDiff(priorContent, op.diff);
        if (applied !== undefined) after.content = applied;
        return { change, after };
      }
      return touched('content not recorded');
    }
  }
}

function build(trial: TrialModel): Built {
  const cached = cache.get(trial);
  if (cached) return cached;

  const states = new Map<string, PathState>();
  const timeline = new Map<string, TimelineEntry[]>();
  /** Paths the trial read before changing them: those files were there from the start. */
  const seen = new Set<string>();
  const preexisting = new Set<string>();
  const changes: FileChange[] = [];
  const attempted: FileChange[] = [];
  const byPath = new Map<string, FileChange[]>();

  const record = (path: string, stepIndex: number, stepId: number, state: PathState): void => {
    states.set(path, state);
    const list = timeline.get(path) ?? [];
    list.push({ stepIndex, stepId, state });
    timeline.set(path, list);
  };
  const listFor = (path: string): FileChange[] => {
    let list = byPath.get(path);
    if (!list) {
      list = [];
      byPath.set(path, list);
    }
    return list;
  };

  trial.steps.forEach((step, stepIndex) => {
    for (const action of step.actions) {
      if (action.kind === 'file_read' && action.path !== undefined && action.outcome !== 'failed') seen.add(resolvePosix(action.path));
      for (const op of action.fileOps ?? []) {
        const planned = plan(op, action, states, seen);
        const { change } = planned;
        if (change.outcome === 'attempted-not-applied') {
          attempted.push(change);
          continue;
        }
        const firstForPath = !byPath.has(change.path);
        if (firstForPath && (seen.has(change.path) || op.op === 'edit' || op.op === 'append' || op.op === 'delete')) preexisting.add(change.path);
        changes.push(change);
        listFor(change.path).push(change);
        record(change.path, stepIndex, step.stepId, planned.after);
        if (planned.vacates !== undefined && planned.vacates !== change.path) {
          const source = states.get(planned.vacates);
          if (!byPath.has(planned.vacates)) preexisting.add(planned.vacates);
          listFor(planned.vacates).push(change);
          record(planned.vacates, stepIndex, step.stepId, { exists: false, unrecorded: (source?.unrecorded ?? false) || planned.after.unrecorded });
        }
      }
    }
  });

  const files: FileSummary[] = [];
  for (const [path, list] of byPath) {
    const state = states.get(path) as PathState;
    const summary: FileSummary = {
      path,
      status: !state.exists ? 'deleted' : preexisting.has(path) ? 'modified' : 'added',
      changes: list,
      finalContentKnown: state.exists && state.content !== undefined,
      dependsOnUnrecordedOutcome: state.unrecorded,
    };
    if (state.exists && state.content !== undefined) summary.finalContent = state.content;
    files.push(summary);
  }

  const built: Built = { set: { changes, files, attempted }, timeline };
  cache.set(trial, built);
  return built;
}

/**
 * Every file change the trial records, with how sure each one is and whether
 * it was applied. Only the trial's own steps are read, not its subagents'.
 * The result is kept per `TrialModel` object, so a trial must not be changed
 * after it has been passed here.
 */
export function fileChanges(trial: TrialModel): FileChangeSet {
  return build(trial).set;
}

/**
 * The file's content once the given step has finished, when the full content
 * is known at that point; otherwise why it is not.
 */
export function fileAtStep(trial: TrialModel, path: string, stepId: number): FileAtStep {
  const stepIndex = trial.steps.findIndex((step) => step.stepId === stepId);
  if (stepIndex === -1) return { known: false, reason: `no step ${stepId} in this trial` };
  const entries = build(trial).timeline.get(resolvePosix(path));
  if (!entries || entries.length === 0) return { known: false, reason: 'no recorded change to this file' };
  let latest: TimelineEntry | undefined;
  for (const entry of entries) {
    if (entry.stepIndex <= stepIndex) latest = entry;
  }
  if (!latest) return { known: false, reason: `no recorded change to this file at or before step ${stepId}` };
  if (!latest.state.exists) return { known: false, reason: `file removed at step ${latest.stepId}` };
  if (latest.state.content === undefined) return { known: false, reason: 'content not recorded' };
  return { known: true, content: latest.state.content, dependsOnUnrecordedOutcome: latest.state.unrecorded };
}
