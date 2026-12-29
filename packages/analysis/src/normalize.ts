/**
 * Turns one tool call, as either reader found it, into an `ActionModel`.
 *
 * Order of authority for every fact:
 *   1. what the file records (ATIF v2.0 canonical overlay, `errored`, `error`);
 *   2. the named per-agent rule for that agent;
 *   3. nothing: the fact stays unknown.
 */

import { classifyTool } from './agents/index';
import type { AgentProfile, ToolClass } from './agents/index';
import { contentFromAddedDiff, countDiffLines } from './diff';
import type { ActionKind, ActionModel, FileOp } from './model';
import { inferShellFileOps } from './shell';
import { asInt, asString, isObject, splitLines, truncate } from './util';
import type { Json } from './util';

export interface RawAction {
  id?: string;
  name: string;
  arguments: unknown;
  outputText: string;
  /** v2.0 `Action.canonical`. */
  canonical?: Json;
  /** v2.0 `Action.errored`, or true when `Action.error` is present. */
  recordedErrored?: boolean;
  recordedErrorMessage?: string;
  /** v2.0 approval that stopped the action from running (`rejected`, `timeout`). */
  notRun?: boolean;
  truncatedFields?: string[];
  subagentTrajectoryId?: string;
  stepExtra?: Json;
  callExtra?: Json;
  resultExtras: Json[];
}

export interface ActionContext {
  stepId: number;
  ordinal: number;
  toolCallsInStep: number;
  profile: AgentProfile;
  /** Ids already used in this trial, to keep `ActionModel.id` unique. */
  usedIds: Set<string>;
}

interface CanonicalReading {
  tool: ToolClass;
  exitCode?: number;
  subagentTrajectoryId?: string;
}

const CANONICAL_KIND: Readonly<Record<string, ActionKind>> = {
  shell_command: 'shell',
  script_exec: 'script',
  file_read: 'file_read',
  file_write: 'file_write',
  file_delete: 'file_delete',
  file_move: 'file_move',
  file_search: 'file_search',
  file_list: 'file_list',
  subagent: 'subagent',
};

function canonicalVariant(canonical: Json): string | undefined {
  const declared = asString(canonical.type);
  if (declared && (declared === 'multi' || declared in CANONICAL_KIND) && isObject(canonical[declared])) return declared;
  for (const key of ['multi', ...Object.keys(CANONICAL_KIND)]) {
    if (isObject(canonical[key])) return key;
  }
  return declared;
}

function canonicalFileOps(variant: string, body: Json): FileOp[] {
  if (variant === 'file_write') {
    const path = asString(body.path);
    if (path === undefined) return [];
    const declared = asString(body.operation);
    const op = declared === 'create' || declared === 'append' ? declared : 'edit';
    const diff = asString(body.diff);
    const linesAdded = asInt(body.lines_added);
    const linesDeleted = asInt(body.lines_deleted);
    const fileOp: FileOp = { op, path, via: 'canonical' };
    if (diff === undefined || diff === '') {
      fileOp.touchedOnly = true;
      fileOp.note = 'no diff recorded';
    } else {
      fileOp.diff = diff;
      if (op === 'create') {
        const content = contentFromAddedDiff(diff);
        if (content !== undefined) fileOp.content = content;
      }
    }
    const counted = diff ? countDiffLines(diff) : undefined;
    const added = linesAdded ?? counted?.added;
    const deleted = linesDeleted ?? counted?.deleted;
    if (added !== undefined) fileOp.linesAdded = added;
    if (deleted !== undefined) fileOp.linesDeleted = deleted;
    return [fileOp];
  }
  if (variant === 'file_move') {
    const from = asString(body.source);
    const path = asString(body.destination);
    return from !== undefined && path !== undefined ? [{ op: 'move', path, from, via: 'canonical' }] : [];
  }
  if (variant === 'file_delete') {
    const path = asString(body.path);
    return path !== undefined ? [{ op: 'delete', path, via: 'canonical' }] : [];
  }
  return [];
}

function readCanonical(canonical: Json): CanonicalReading | undefined {
  const variant = canonicalVariant(canonical);
  if (variant === undefined) return undefined;

  if (variant === 'multi') {
    const multi = canonical.multi;
    const subs = isObject(multi) && Array.isArray(multi.actions) ? multi.actions.filter(isObject) : [];
    let kind: ActionKind | undefined;
    let path: string | undefined;
    const fileOps: FileOp[] = [];
    for (const sub of subs) {
      const inner = readCanonical(sub);
      if (!inner) continue;
      if (kind === undefined && inner.tool.kind !== 'other') {
        kind = inner.tool.kind;
        path = inner.tool.path;
      }
      if (inner.tool.fileOps) fileOps.push(...inner.tool.fileOps);
    }
    const tool: ToolClass = { kind: kind ?? 'other' };
    if (path !== undefined) tool.path = path;
    if (fileOps.length > 0) tool.fileOps = fileOps;
    return { tool };
  }

  const kind = CANONICAL_KIND[variant];
  if (kind === undefined) return { tool: { kind: 'other' } }; // a canonical action this library has no kind for
  const body = canonical[variant];
  if (!isObject(body)) return { tool: { kind } };

  const tool: ToolClass = { kind };
  const reading: CanonicalReading = { tool };
  if (variant === 'shell_command') {
    const command = asString(body.command);
    const cwd = asString(body.cwd);
    if (command !== undefined) tool.shell = cwd === undefined ? { command } : { command, cwd };
    const code = asInt(body.exit_code);
    if (code !== undefined) reading.exitCode = code;
  } else if (variant === 'script_exec') {
    const path = asString(body.path);
    if (path !== undefined) tool.path = path;
    const code = asInt(body.exit_code);
    if (code !== undefined) reading.exitCode = code;
  } else if (variant === 'file_read') {
    const path = asString(body.path);
    if (path !== undefined) tool.path = path;
  } else if (variant === 'file_search' || variant === 'file_list') {
    const path = asString(body.directory);
    if (path !== undefined) tool.path = path;
  } else if (variant === 'subagent') {
    const id = asString(body.trajectory_id);
    if (id !== undefined) reading.subagentTrajectoryId = id;
  } else {
    const fileOps = canonicalFileOps(variant, body);
    if (fileOps.length > 0) {
      tool.fileOps = fileOps;
      tool.path = (fileOps[0] as FileOp).path;
    }
  }
  return reading;
}

function firstLine(text: string): string | undefined {
  const line = splitLines(text).find((l) => l.trim() !== '');
  return line === undefined ? undefined : truncate(line.trim(), 300);
}

export function buildAction(raw: RawAction, ctx: ActionContext): ActionModel {
  const fromCanonical = raw.canonical ? readCanonical(raw.canonical) : undefined;
  const tool = fromCanonical?.tool ?? classifyTool(ctx.profile, raw.name, raw.arguments);

  // The id: the file's own, made unique within the trial if the producer reused it.
  let id = raw.id !== undefined && raw.id !== '' ? raw.id : `${ctx.stepId}:${ctx.ordinal}`;
  if (ctx.usedIds.has(id)) {
    id = `${ctx.stepId}:${id}`;
    for (let k = 2; ctx.usedIds.has(id); k += 1) id = `${ctx.stepId}:${ctx.ordinal}:${k}`;
  }
  ctx.usedIds.add(id);

  let exitCode = fromCanonical?.exitCode;
  let errored = raw.recordedErrored;
  let exitRule: string | undefined;
  let errorRule: string | undefined;
  const exitRecorded = exitCode !== undefined;
  const errorRecorded = errored !== undefined;

  if ((exitCode === undefined || errored === undefined) && ctx.profile.readStatus) {
    const reading = ctx.profile.readStatus({
      toolName: raw.name,
      kind: tool.kind,
      callId: raw.id ?? '',
      arguments: raw.arguments,
      outputText: raw.outputText,
      toolCallsInStep: ctx.toolCallsInStep,
      resultExtras: raw.resultExtras,
      ...(raw.recordedErrored !== undefined ? { recordedErrored: raw.recordedErrored } : {}),
      ...(raw.stepExtra ? { stepExtra: raw.stepExtra } : {}),
      ...(raw.callExtra ? { callExtra: raw.callExtra } : {}),
    });
    if (exitCode === undefined && reading.exitCode !== undefined) {
      exitCode = reading.exitCode;
      exitRule = reading.exitRule;
    }
    if (errored === undefined && reading.errored !== undefined) {
      errored = reading.errored;
      errorRule = reading.errorRule;
    }
  }

  let exitSource: ActionModel['exitSource'] = 'none';
  if (exitCode !== undefined) exitSource = exitRecorded ? 'recorded' : `rule:${exitRule ?? ctx.profile.id}`;
  else if (errored !== undefined) exitSource = errorRecorded ? 'recorded' : `rule:${errorRule ?? ctx.profile.id}`;

  let outcome: ActionModel['outcome'] = 'not-recorded';
  if (raw.notRun || errored === true || (exitCode !== undefined && exitCode !== 0)) outcome = 'failed';
  else if (exitCode === 0 || errored === false) outcome = 'succeeded';

  const action: ActionModel = {
    id,
    stepId: ctx.stepId,
    ordinal: ctx.ordinal,
    name: raw.name,
    kind: tool.kind,
    arguments: raw.arguments,
    outputText: raw.outputText,
    exitSource,
    outcome,
  };
  if (tool.shell) action.shell = tool.shell;
  if (tool.path !== undefined) action.path = tool.path;
  if (exitCode !== undefined) action.exitCode = exitCode;
  if (errored !== undefined) action.errored = errored;
  if (errored === true) {
    const message = raw.recordedErrorMessage ?? firstLine(raw.outputText);
    if (message !== undefined) action.errorMessage = message;
  }
  if (raw.truncatedFields && raw.truncatedFields.length > 0) {
    action.truncated = true;
    action.truncatedFields = raw.truncatedFields;
  }

  let fileOps = tool.fileOps;
  // A shell command described only by the canonical overlay: read its writes from the command text.
  if (!fileOps && tool.kind === 'shell' && tool.shell) {
    const inferred = inferShellFileOps(tool.shell.command, tool.shell.cwd);
    if (inferred.length > 0) fileOps = inferred;
  }
  if (fileOps && fileOps.length > 0) {
    action.fileOps = fileOps;
    action.fileOp = fileOps[0] as FileOp;
  }

  const subagentId = fromCanonical?.subagentTrajectoryId ?? raw.subagentTrajectoryId;
  if (subagentId !== undefined) {
    action.subagentTrajectoryId = subagentId;
    if (action.kind === 'other') action.kind = 'subagent';
  }
  return action;
}
