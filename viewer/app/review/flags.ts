// Switches for the review build. This file is ours; it is not part of Harbor's viewer.

/** Placeholder until the product is named. Shown in the sidebar and page titles. */
export const PRODUCT_NAME = "TRAJECTORY REVIEW";

/**
 * The review tool only reads. Controls that upload, delete, start jobs, sign in
 * or ask a model for an analysis are hidden, and the launcher refuses the
 * matching server routes as well, so hiding is not the only guard.
 */
export const REVIEW_ONLY = true;
