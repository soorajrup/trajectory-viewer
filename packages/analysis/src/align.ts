/**
 * Workflow 3: where two trials of the same task diverge.
 *
 * Alignment runs over actions, not steps: each trial is flattened to its
 * actions in order, so a step with several actions contributes several keys
 * and a step with none contributes nothing.
 *
 * A key is the action kind plus a target:
 *   shell command            → the command text with whitespace collapsed
 *   file read/write/delete/move → the path
 *   everything else          → the tool name
 * Written content is not part of the key. Two writes to the same path match,
 * and the pair is flagged when what they wrote differs.
 *
 * The matched part is the longest common prefix of keys. Nothing after the
 * first difference is aligned; the two remainders are only cross-linked where
 * both write the same path or run the identical command.
 */

import { flattenActions } from './model';
import type { ActionModel, TrialModel } from './model';
import { collapseWhitespace, resolvePosix, stableStringify, truncate } from './util';

export interface ActionRef {
  /** The action's own trial's step id. */
  stepId: number;
  actionId: string;
  key: string;
  label: string;
}

export interface Alignment {
  /** The common prefix. */
  matched: { a: ActionRef; b: ActionRef; sameFileDifferentContent: boolean }[];
  /** First non-matching position, each side with its own trial's step id. Absent when the trials match to the end. */
  divergence?: { a?: ActionRef; b?: ActionRef };
  tailA: ActionRef[];
  tailB: ActionRef[];
  /** Tails only: same written path, or identical command (first occurrence each). */
  crossLinks: { a: ActionRef; b: ActionRef }[];
  /** True when the trials differ from the first action. */
  emptyPrefix: boolean;
}

const PATH_KINDS = new Set(['file_read', 'file_write', 'file_delete', 'file_move']);

function writtenPaths(action: ActionModel): string[] {
  const paths: string[] = [];
  for (const op of action.fileOps ?? []) {
    const path = resolvePosix(op.path);
    if (!paths.includes(path)) paths.push(path);
  }
  return paths;
}

/** The alignment key of one action. */
export function actionKey(action: ActionModel): string {
  if (action.kind === 'shell' && action.shell) return `shell:${collapseWhitespace(action.shell.command)}`;
  if (PATH_KINDS.has(action.kind)) {
    const paths = action.kind === 'file_read' ? [] : writtenPaths(action);
    if (paths.length > 0) return `${action.kind}:${paths.join(',')}`;
    if (action.path !== undefined) return `${action.kind}:${resolvePosix(action.path)}`;
  }
  // Every other tool is keyed by its name and its arguments. Name alone would
  // call two searches for different things "the same action".
  return `${action.kind}:${action.name}:${stableStringify(action.arguments)}`;
}

function actionLabel(action: ActionModel): string {
  if (action.kind === 'shell' && action.shell) return truncate(`$ ${collapseWhitespace(action.shell.command)}`, 100);
  const target = action.path ?? action.fileOp?.path;
  if (target !== undefined) return truncate(`${action.name} ${target}`, 100);
  const args = action.arguments === undefined || action.arguments === null ? '' : stableStringify(action.arguments);
  return truncate(args && args !== '{}' ? `${action.name} ${args}` : action.name, 100);
}

function toRef(action: ActionModel): ActionRef {
  return { stepId: action.stepId, actionId: action.id, key: actionKey(action), label: actionLabel(action) };
}

/** What a write action wrote, as comparable text. Path is left out: it is already the key. */
function writtenContent(action: ActionModel): string {
  return stableStringify(
    (action.fileOps ?? []).map((op) => ({
      op: op.op,
      content: op.content,
      edits: op.edits,
      diff: op.edits || op.content !== undefined ? undefined : op.diff,
      from: op.from,
    })),
  );
}

export function alignTrials(a: TrialModel, b: TrialModel): Alignment {
  const actionsA = flattenActions(a);
  const actionsB = flattenActions(b);
  const refsA = actionsA.map(toRef);
  const refsB = actionsB.map(toRef);

  let prefix = 0;
  while (prefix < refsA.length && prefix < refsB.length && (refsA[prefix] as ActionRef).key === (refsB[prefix] as ActionRef).key) prefix += 1;

  const matched: Alignment['matched'] = [];
  for (let k = 0; k < prefix; k += 1) {
    const actionA = actionsA[k] as ActionModel;
    const actionB = actionsB[k] as ActionModel;
    const bothWrite = actionA.kind === 'file_write' && actionB.kind === 'file_write';
    matched.push({
      a: refsA[k] as ActionRef,
      b: refsB[k] as ActionRef,
      sameFileDifferentContent: bothWrite && writtenContent(actionA) !== writtenContent(actionB),
    });
  }

  const tailA = refsA.slice(prefix);
  const tailB = refsB.slice(prefix);

  // Cross-links: the first action in each tail that writes a given path, and
  // the first in each that runs a given command.
  const firstBy = (actions: ActionModel[], refs: ActionRef[], keysOf: (action: ActionModel) => string[]): Map<string, ActionRef> => {
    const map = new Map<string, ActionRef>();
    actions.forEach((action, index) => {
      for (const key of keysOf(action)) {
        if (!map.has(key)) map.set(key, refs[index] as ActionRef);
      }
    });
    return map;
  };
  const tailActionsA = actionsA.slice(prefix);
  const tailActionsB = actionsB.slice(prefix);
  const commandOf = (action: ActionModel): string[] => (action.kind === 'shell' && action.shell ? [collapseWhitespace(action.shell.command)] : []);

  const crossLinks: Alignment['crossLinks'] = [];
  const linked = new Set<string>();
  for (const keysOf of [writtenPaths, commandOf]) {
    const inA = firstBy(tailActionsA, tailA, keysOf);
    const inB = firstBy(tailActionsB, tailB, keysOf);
    for (const [key, refA] of inA) {
      const refB = inB.get(key);
      if (!refB) continue;
      const pair = `${refA.actionId}\u0000${refB.actionId}`;
      if (linked.has(pair)) continue;
      linked.add(pair);
      crossLinks.push({ a: refA, b: refB });
    }
  }

  const alignment: Alignment = {
    matched,
    tailA,
    tailB,
    crossLinks,
    emptyPrefix: prefix === 0 && (refsA.length > 0 || refsB.length > 0),
  };
  const divergeA = refsA[prefix];
  const divergeB = refsB[prefix];
  if (divergeA || divergeB) {
    alignment.divergence = {};
    if (divergeA) alignment.divergence.a = divergeA;
    if (divergeB) alignment.divergence.b = divergeB;
  }
  return alignment;
}
