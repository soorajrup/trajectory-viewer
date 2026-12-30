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
  | "triage-group-open";

export const REVIEW_DID_EVENT = "review:did";

export interface ReviewDidDetail {
  name: ReviewAction;
  detail?: unknown;
}

export function did(name: ReviewAction, detail?: unknown): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<ReviewDidDetail>(REVIEW_DID_EVENT, { detail: { name, detail } }));
}
