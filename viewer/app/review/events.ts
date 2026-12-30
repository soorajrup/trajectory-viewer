// Review build: a signal each time the reviewer actually does one of the things the tool is for. Ours.
//
// Nothing listens yet; an onboarding guide can, to tick off what has been
// tried. The event stays inside the page: it is not sent or stored anywhere.

export type ReviewAction =
  /** A trial page's review became ready. */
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
  /** A query with at least one term produced a result in the review queue. */
  | "query-run"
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
