// Review build: a signal each time the reviewer actually does one of the things the tool is for. Ours.
//
// The in-app guide (guide.tsx) listens, to tick a lesson when its action has
// really been carried out. The event stays inside the page: it is not sent
// anywhere. (The guide saves which lessons are done; see guide-store.ts.)

export type ReviewAction =
  /** A trial page's review became ready. Detail: `stripCase` (the strip's case) and `stripLinks` (how many links it has). */
  | "open-trial"
  /** Clicked a link in the strip at the top of a trial. */
  | "strip-link"
  /** Moved to the next or previous failure, by key or by button. */
  | "jump-failure"
  /** A search produced at least one match. */
  | "search"
  /** The Files changed tab was shown. */
  | "open-files"
  /** Clicked a step link in Files changed. */
  | "file-step-link"
  /** The comparison page was opened with one trial, to pick the other. */
  | "compare-open"
  /** A comparison of two trials was shown. */
  | "compare-pick"
  | "note-add"
  | "notes-export"
  | "playback-start"
  | "triage-open"
  /** Opened a trial from a triage group. */
  | "triage-group-open"
  /** Jumped to a flagged step from the Flags row of a trial. */
  | "flag-open"
  /** Gave or changed the verdict on a trial. */
  | "verdict-set"
  /** The review queue was opened. */
  | "queue-open"
  /** A query with at least one term produced a result in the review queue. Detail: `kinds`, the kind of each term (text field names, "pass", "flag", "has", "number", "text"). */
  | "query-run"
  /** The queue's verdicts were exported as JSONL or CSV. */
  | "verdicts-export"
  /** The help page was shown. Detail: `section`, the id of the section it opened at (or null). */
  | "help-open"
  /** A failed read of a trial was tried again. */
  | "read-retry"
  /** Copied the link to a step. */
  | "step-link-copy"
  /** The comparison against the passing trials of the task was shown. */
  | "cohort-open";

export const REVIEW_DID_EVENT = "review:did";

export interface ReviewDidDetail {
  name: ReviewAction;
  detail?: unknown;
}

export function did(name: ReviewAction, detail?: unknown): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<ReviewDidDetail>(REVIEW_DID_EVENT, { detail: { name, detail } }));
}
