// Review build: view state for the failure workflow (marks, jumps, collapsing, search). Ours.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { searchTrial, type Mark, type SearchHit } from "@review/analysis";

import type { TrialReview } from "./use-review";

export const JUMP_EVENT = "review:jump";
/** Address parameter naming the step a trial page should open at (used by the comparison screen). */
export const STEP_PARAM = "reviewStep";

/** Steps kept visible on each side of a marked step when clean stretches are collapsed. */
const CONTEXT_STEPS = 1;
/** Collapsing only helps in long trials. */
const COLLAPSE_MIN_STEPS = 30;

const COUNTED: ReadonlySet<Mark["kind"]> = new Set(["failed-command", "error", "exception"]);

export interface ReviewView {
  marksByStep: ReadonlyMap<number, Mark[]>;
  hitsByStep: ReadonlyMap<number, SearchHit[]>;
  /** Steps hidden because they sit in a stretch with no marks. */
  hiddenStepIds: ReadonlySet<number>;
  failureStepIds: number[];
  collapsed: boolean;
  canCollapse: boolean;
  setCollapsed: (collapsed: boolean) => void;
  query: string;
  setQuery: (query: string) => void;
  hitStepIds: number[];
  hitCount: number;
  /** Scroll to a step, revealing it first if it is collapsed. */
  jump: (stepId: number) => void;
  reveal: (stepIds: number[]) => void;
  nextFailure: (direction: 1 | -1) => void;
  nextHit: (direction: 1 | -1) => void;
  currentStepId: number | null;
}

function stepElement(root: HTMLElement | null, stepId: number): HTMLElement | null {
  return (root ?? document).querySelector<HTMLElement>(`[data-review-step="${stepId}"]`);
}

function scrollToStep(element: HTMLElement, smooth: boolean) {
  const header = document.querySelector("header")?.getBoundingClientRect().height ?? 0;
  const top = element.getBoundingClientRect().top + window.scrollY - header - 16;
  window.scrollTo({ top: Math.max(0, top), behavior: smooth ? "smooth" : "instant" });
  // Only the step just landed on carries the highlight.
  for (const other of document.querySelectorAll(".review-flash")) other.classList.remove("review-flash");
  // Restart the animation when the same step is jumped to twice.
  void element.offsetWidth;
  element.classList.add("review-flash");
}

export function useReviewView(
  review: TrialReview,
  stepIds: readonly number[] | undefined,
  rootRef: React.RefObject<HTMLElement | null>,
  options: { landOnOpen: boolean },
): ReviewView {
  const ids = useMemo(() => stepIds ?? [], [stepIds]);
  const marks = review.failures?.marks;

  const marksByStep = useMemo(() => {
    const map = new Map<number, Mark[]>();
    for (const mark of marks ?? []) {
      const list = map.get(mark.stepId);
      if (list) list.push(mark);
      else map.set(mark.stepId, [mark]);
    }
    return map;
  }, [marks]);

  const failureStepIds = useMemo(
    () => ids.filter((id) => marksByStep.get(id)?.some((mark) => COUNTED.has(mark.kind))),
    [ids, marksByStep],
  );

  // --- search ---------------------------------------------------------------
  const [query, setQuery] = useState("");
  const [settledQuery, setSettledQuery] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setSettledQuery(query.trim()), 150);
    return () => clearTimeout(timer);
  }, [query]);

  const hits = useMemo(
    () => (review.model && settledQuery.length >= 2 ? searchTrial(review.model, settledQuery) : []),
    [review.model, settledQuery],
  );
  const hitsByStep = useMemo(() => {
    const map = new Map<number, SearchHit[]>();
    for (const hit of hits) {
      const list = map.get(hit.stepId);
      if (list) list.push(hit);
      else map.set(hit.stepId, [hit]);
    }
    return map;
  }, [hits]);
  const hitStepIds = useMemo(() => ids.filter((id) => hitsByStep.has(id)), [ids, hitsByStep]);
  const hitCount = useMemo(() => hits.reduce((sum, hit) => sum + hit.matchCount, 0), [hits]);

  // --- collapsing -----------------------------------------------------------
  // Only when failure data is available: an unknown trial must not look clean.
  const canCollapse =
    review.failures?.availability === "available" &&
    ids.length >= COLLAPSE_MIN_STEPS &&
    marksByStep.size > 0;
  const [collapsed, setCollapsed] = useState(true);
  const [revealed, setRevealed] = useState<ReadonlySet<number>>(new Set());
  const trialKey = review.model;
  useEffect(() => setRevealed(new Set()), [trialKey]);

  const hiddenStepIds = useMemo(() => {
    const hidden = new Set<number>();
    if (!canCollapse || !collapsed) return hidden;
    const keep = new Array<boolean>(ids.length).fill(false);
    ids.forEach((id, index) => {
      const anchor =
        marksByStep.has(id) || hitsByStep.has(id) || revealed.has(id) || index < 2 || index >= ids.length - 2;
      if (!anchor) return;
      for (let i = Math.max(0, index - CONTEXT_STEPS); i <= Math.min(ids.length - 1, index + CONTEXT_STEPS); i++) {
        keep[i] = true;
      }
    });
    // A hidden run of one or two steps saves nothing; show it.
    let runStart = -1;
    for (let i = 0; i <= ids.length; i++) {
      const hiddenHere = i < ids.length && !keep[i];
      if (hiddenHere && runStart < 0) runStart = i;
      if (!hiddenHere && runStart >= 0) {
        if (i - runStart >= 3) for (let j = runStart; j < i; j++) hidden.add(ids[j]);
        runStart = -1;
      }
    }
    return hidden;
  }, [canCollapse, collapsed, ids, marksByStep, hitsByStep, revealed]);

  // --- jumping --------------------------------------------------------------
  const [currentStepId, setCurrentStepId] = useState<number | null>(null);
  const pending = useRef<{ stepId: number; smooth: boolean } | null>(null);

  const flush = useCallback(() => {
    const target = pending.current;
    if (!target) return;
    const element = stepElement(rootRef.current, target.stepId);
    if (!element || element.offsetParent === null) return;
    pending.current = null;
    scrollToStep(element, target.smooth);
  }, [rootRef]);

  const reveal = useCallback((stepIdsToShow: number[]) => {
    setRevealed((before) => new Set([...before, ...stepIdsToShow]));
  }, []);

  const jumpWith = useCallback(
    (stepId: number, smooth: boolean) => {
      pending.current = { stepId, smooth };
      setCurrentStepId(stepId);
      setRevealed((before) => (before.has(stepId) ? before : new Set([...before, stepId])));
      // Already on screen: scroll now. Otherwise the effect below runs after the reveal renders.
      requestAnimationFrame(flush);
    },
    [flush],
  );
  const jump = useCallback((stepId: number) => jumpWith(stepId, true), [jumpWith]);

  useEffect(() => {
    flush();
  }, [hiddenStepIds, flush]);

  // A jump asked for while the trajectory's tab is hidden (the page opened on
  // another tab, or the Files tab linked to a step) is carried out the moment
  // the trajectory is shown: its box goes from no size to some size.
  useEffect(() => {
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => flush());
    observer.observe(root);
    return () => observer.disconnect();
  }, [rootRef, flush, review.status]);

  const step = useCallback(
    (list: number[], direction: 1 | -1) => {
      if (!list.length) return;
      const position = currentStepId === null ? -1 : ids.indexOf(currentStepId);
      const order = list.map((id) => ids.indexOf(id));
      let next: number | undefined;
      if (direction === 1) next = order.find((index) => index > position) ?? order[0];
      else next = [...order].reverse().find((index) => index < position) ?? order[order.length - 1];
      if (next !== undefined) jump(ids[next]);
    },
    [currentStepId, ids, jump],
  );
  const nextFailure = useCallback((direction: 1 | -1) => step(failureStepIds, direction), [step, failureStepIds]);
  const nextHit = useCallback((direction: 1 | -1) => step(hitStepIds, direction), [step, hitStepIds]);

  // Jumps asked for by other tabs (the Files tab links each hunk to its step).
  useEffect(() => {
    const onJump = (event: Event) => {
      const stepId = (event as CustomEvent<number>).detail;
      if (typeof stepId === "number") jump(stepId);
    };
    window.addEventListener(JUMP_EVENT, onJump);
    return () => window.removeEventListener(JUMP_EVENT, onJump);
  }, [jump]);

  // Open at the step the strip names, once per trial, unless the address already points somewhere.
  const landed = useRef<unknown>(null);
  const landing = review.strip?.landingStepId;
  useEffect(() => {
    if (!options.landOnOpen || review.status !== "ready" || landing === undefined) return;
    if (landed.current === trialKey) return;
    landed.current = trialKey;
    const asked = Number(new URLSearchParams(window.location.search).get(STEP_PARAM));
    if (Number.isInteger(asked) && ids.includes(asked)) {
      jumpWith(asked, false);
      return;
    }
    if (window.location.hash || landing === ids[0]) return;
    jumpWith(landing, false);
  }, [options.landOnOpen, review.status, landing, trialKey, ids, jumpWith]);

  return {
    marksByStep,
    hitsByStep,
    hiddenStepIds,
    failureStepIds,
    collapsed,
    canCollapse,
    setCollapsed,
    query,
    setQuery,
    hitStepIds,
    hitCount,
    jump,
    reveal,
    nextFailure,
    nextHit,
    currentStepId,
  };
}
