/**
 * One trial against many trials of the same task.
 *
 * Each comparison is `alignTrials(subject, other)`: the two trials are
 * flattened to their actions and matched as far as their alignment keys agree
 * from the start. Nothing after the first difference is aligned.
 *
 * "Missing here" and "only here" are by equality of alignment key
 * (`actionKey`): a shell command is its text with whitespace collapsed, a file
 * read or write is its path, any other tool is its name and arguments. A
 * command worded differently is a different action: `pytest -q` in the
 * others and `python -m pytest -q` here means `pytest -q` is listed as
 * missing here, although the same tests ran. These lists say what was typed,
 * not what was achieved.
 */

import { alignTrials } from './align';
import type { ActionRef } from './align';
import type { TrialModel } from './model';

export interface CohortOptions {
  /** An action is "common in the others" when at least this fraction of them has it. Default 0.6. */
  share?: number;
  /** Most entries in `commonInOthersMissingHere` and in `onlyHere`. Default 20. */
  limit?: number;
}

export interface CohortMember {
  id: string;
  /** How many actions the subject and this trial share from the start. */
  matchedPrefix: number;
  /** How many actions this trial has. */
  actionCount: number;
  /** True when the two trials have the same actions from start to end (both empty included). */
  identical: boolean;
  /**
   * The subject's step at the first difference. Undefined when the trials are
   * identical, and also when the subject simply ends there while this trial
   * goes on (`identical` tells the two apart).
   */
  subjectDivergenceStepId?: number;
  /** This trial's step at the first difference. Undefined when it is identical, or ends while the subject goes on. */
  otherDivergenceStepId?: number;
}

export interface CohortComparison {
  /** How many actions the subject has. */
  subjectActionCount: number;
  /** One entry per other trial, in the order given. */
  others: CohortMember[];
  /** How many of the others have no actions at all. They are left out of the two lists below and of `share`. */
  othersWithoutActions: number;
  /**
   * Where the subject parts ways with the others: its own step id at the
   * first difference, with how many of the others differ from it there, most
   * common first (earlier step first on a tie). Others that are identical to
   * the subject, or that the subject is a prefix of, have no such step and
   * are not counted here.
   */
  divergenceSteps: { stepId: number; count: number; ids: string[] }[];
  /**
   * Actions at least `share` of the others (those with actions) have and the
   * subject does not, by alignment key. Most widely shared first.
   */
  commonInOthersMissingHere: {
    key: string;
    label: string;
    /** Fraction of the others with actions that have it, 0 to 1. */
    share: number;
    /** How many of the others have it. */
    count: number;
    /** The first of the others that has it, and its step there. */
    example: { id: string; stepId: number };
  }[];
  /** Entries left out of `commonInOthersMissingHere` by `limit`. */
  commonInOthersMissingHereCut: number;
  /**
   * Actions of the subject that none of the others has, by alignment key, at
   * their first occurrence in the subject. Empty when there are no others
   * with actions: with nothing to compare against, nothing is "only here".
   */
  onlyHere: { key: string; label: string; stepId: number; actionId: string; /** Times the subject does it. */ count: number }[];
  /** Entries left out of `onlyHere` by `limit`. */
  onlyHereCut: number;
}

export const DEFAULT_COHORT_SHARE = 0.6;
export const DEFAULT_COHORT_LIMIT = 20;

/**
 * Compare `subject` with each of `others` (trials of the same task).
 *
 * With no others every list is empty. A trial compared with a copy of itself
 * is `identical` and contributes no divergence step.
 */
export function compareAgainst(subject: TrialModel, others: { id: string; trial: TrialModel }[], opts: CohortOptions = {}): CohortComparison {
  const share = Math.min(1, Math.max(0, opts.share ?? DEFAULT_COHORT_SHARE));
  const limit = Math.max(0, Math.floor(opts.limit ?? DEFAULT_COHORT_LIMIT));

  let subjectRefs: ActionRef[] = alignTrials(subject, subject).matched.map((pair) => pair.a);
  const members: CohortMember[] = [];
  const divergence = new Map<number, string[]>();
  /** Per alignment key: which of the others have it, and the first place it was seen. */
  const inOthers = new Map<string, { label: string; count: number; example: { id: string; stepId: number } }>();
  let othersWithActions = 0;

  for (const other of others) {
    const alignment = alignTrials(subject, other.trial);
    subjectRefs = [...alignment.matched.map((pair) => pair.a), ...alignment.tailA];
    const otherRefs = [...alignment.matched.map((pair) => pair.b), ...alignment.tailB];

    const member: CohortMember = {
      id: other.id,
      matchedPrefix: alignment.matched.length,
      actionCount: otherRefs.length,
      identical: alignment.divergence === undefined,
    };
    const here = alignment.divergence?.a;
    const there = alignment.divergence?.b;
    if (here) {
      member.subjectDivergenceStepId = here.stepId;
      const ids = divergence.get(here.stepId);
      if (ids) ids.push(other.id);
      else divergence.set(here.stepId, [other.id]);
    }
    if (there) member.otherDivergenceStepId = there.stepId;
    members.push(member);

    if (otherRefs.length === 0) continue;
    othersWithActions += 1;
    const counted = new Set<string>();
    for (const ref of otherRefs) {
      if (counted.has(ref.key)) continue;
      counted.add(ref.key);
      const entry = inOthers.get(ref.key);
      if (entry) entry.count += 1;
      else inOthers.set(ref.key, { label: ref.label, count: 1, example: { id: other.id, stepId: ref.stepId } });
    }
  }

  // Step ids are ordered by where they sit in the subject, not by their value.
  const position = new Map<number, number>();
  subject.steps.forEach((step, index) => {
    if (!position.has(step.stepId)) position.set(step.stepId, index);
  });
  const divergenceSteps = [...divergence.entries()]
    .map(([stepId, ids]) => ({ stepId, count: ids.length, ids }))
    .sort((a, b) => b.count - a.count || (position.get(a.stepId) ?? 0) - (position.get(b.stepId) ?? 0));

  const subjectKeys = new Set(subjectRefs.map((ref) => ref.key));
  const common: CohortComparison['commonInOthersMissingHere'] = [];
  if (othersWithActions > 0) {
    for (const [key, entry] of inOthers) {
      if (subjectKeys.has(key)) continue;
      const fraction = entry.count / othersWithActions;
      if (fraction >= share) common.push({ key, label: entry.label, share: fraction, count: entry.count, example: entry.example });
    }
  }
  // `sort` is stable, so equally shared actions stay in the order they were first seen.
  common.sort((a, b) => b.count - a.count);

  const onlyHere: CohortComparison['onlyHere'] = [];
  if (othersWithActions > 0) {
    const byKey = new Map<string, CohortComparison['onlyHere'][number]>();
    for (const ref of subjectRefs) {
      if (inOthers.has(ref.key)) continue;
      const entry = byKey.get(ref.key);
      if (entry) {
        entry.count += 1;
        continue;
      }
      const created = { key: ref.key, label: ref.label, stepId: ref.stepId, actionId: ref.actionId, count: 1 };
      byKey.set(ref.key, created);
      onlyHere.push(created);
    }
  }

  return {
    subjectActionCount: subjectRefs.length,
    others: members,
    othersWithoutActions: others.length - othersWithActions,
    divergenceSteps,
    commonInOthersMissingHere: common.slice(0, limit),
    commonInOthersMissingHereCut: Math.max(0, common.length - limit),
    onlyHere: onlyHere.slice(0, limit),
    onlyHereCut: Math.max(0, onlyHere.length - limit),
  };
}
