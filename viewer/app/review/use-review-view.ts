// Review build: view state for a trial under review (marks, jumps, collapsing, search, notes, play back). Ours.

import { parseAsInteger, useQueryState } from "nuqs";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { playbackDelayMs, searchTrial, type IntegrityFlag, type Mark, type PlaybackSpeed, type SearchHit } from "@review/analysis";

import { did } from "./events";
import { useNotes, type NotesState } from "./use-notes";
import type { TrialReview } from "./use-review";

export const JUMP_EVENT = "review:jump";
/** Address parameter naming the step a trial page should open at (step links, the comparison screen). */
export const STEP_PARAM = "reviewStep";

/**
 * The address of this page with a step named in it. Built from where the page
 * is now, so under a share's prefix the link opens the same share.
 */
export function stepLink(stepId: number): string {
  const url = new URL(window.location.href);
  url.searchParams.set(STEP_PARAM, String(stepId));
  url.hash = "";
  return url.toString();
}

/**
 * How the current step is written into the address: through the same
 * address-state library the trial page's tabs use, and through the router
 * (`shallow: false`), without adding a history entry and without scrolling.
 *
 * It used to be written with `history.replaceState` behind both their backs.
 * The router then never knew the step was in the address, and the library
 * dropped its own pending change (a tab switch a moment earlier, say) when it
 * saw the address change from outside. Written this way, the step and the
 * tab are one change to one address, and the step survives a tab switch and
 * a reload.
 */
const STEP_IN_ADDRESS = parseAsInteger.withOptions({ history: "replace", scroll: false, shallow: false });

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
  /** Flags raised on each step. A loop flag sits on the step it starts at. */
  flagsByStep: ReadonlyMap<number, IntegrityFlag[]>;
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
  notes: NotesState;
  /** Steps that carry a note, in trial order. */
  notedStepIds: number[];
  nextNote: (direction: 1 | -1) => void;
  playback: Playback;
  /** Make the address name a step, without jumping to it ("Copy link" does, so the link is also in the address bar). */
  nameStep: (stepId: number) => void;
}

/** Stepping through the trial like a recording. */
export interface Playback {
  /** The play back controls are open (playing or paused). */
  on: boolean;
  playing: boolean;
  speed: PlaybackSpeed;
  setSpeed: (speed: PlaybackSpeed) => void;
  /** Play from the current step (the first when there is none, or when the current one is the last). */
  play: () => void;
  pause: () => void;
  toggle: () => void;
  /** Go to the next or previous step; playing carries on from there. */
  stepBy: (direction: 1 | -1) => void;
  /** Go back to the first step. */
  restart: () => void;
  /** Stop playing and close the controls. */
  stop: () => void;
  /** 0-based position of the current step among the steps, or -1. */
  position: number;
  total: number;
}

const PLAYHEAD_CLASS = "review-playhead";

function reducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

function stepElement(root: HTMLElement | null, stepId: number): HTMLElement | null {
  return (root ?? document).querySelector<HTMLElement>(`[data-review-step="${stepId}"]`);
}

function clearPlayhead() {
  for (const other of document.querySelectorAll(`.${PLAYHEAD_CLASS}`)) other.classList.remove(PLAYHEAD_CLASS);
}

function scrollToStep(element: HTMLElement, smooth: boolean, playhead: boolean) {
  const header = document.querySelector("header")?.getBoundingClientRect().height ?? 0;
  // The trial page's tab bar stays stuck under the header once the page is scrolled to a step.
  const tabs = document.querySelector(".detail-tabs")?.getBoundingClientRect().height ?? 0;
  const top = element.getBoundingClientRect().top + window.scrollY - header - tabs - 16;
  // With the system's "reduce motion" setting the page moves at once.
  window.scrollTo({ top: Math.max(0, top), behavior: smooth && !reducedMotion() ? "smooth" : "instant" });
  // While playing back, the current step keeps a marker after the flash has faded.
  clearPlayhead();
  if (playhead) element.classList.add(PLAYHEAD_CLASS);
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

  const flags = review.flags?.flags;
  const flagsByStep = useMemo(() => {
    const map = new Map<number, IntegrityFlag[]>();
    for (const flag of flags ?? []) {
      const list = map.get(flag.stepId);
      if (list) list.push(flag);
      else map.set(flag.stepId, [flag]);
    }
    return map;
  }, [flags]);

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
  useEffect(() => {
    if (hits.length > 0) did("search", { steps: hitStepIds.length });
    // Once per search that found something, not on every render.
  }, [hits]);

  // --- notes ----------------------------------------------------------------
  const notesTarget = useMemo(
    () =>
      options.landOnOpen && review.target
        ? { jobName: review.target.jobName, trialName: review.target.trialName, step: review.target.step, trialId: review.target.trialId }
        : null,
    [options.landOnOpen, review.target?.jobName, review.target?.trialName, review.target?.step, review.target?.trialId],
  );
  const notes = useNotes(notesTarget, ids);
  const notedStepIds = useMemo(() => ids.filter((id) => notes.byStep.has(id)), [ids, notes.byStep]);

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
        marksByStep.has(id) ||
        flagsByStep.has(id) ||
        hitsByStep.has(id) ||
        notes.byStep.has(id) ||
        revealed.has(id) ||
        index < 2 ||
        index >= ids.length - 2;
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
  }, [canCollapse, collapsed, ids, marksByStep, flagsByStep, hitsByStep, notes.byStep, revealed]);

  // --- jumping --------------------------------------------------------------
  const [, setStepInAddress] = useQueryState(STEP_PARAM, STEP_IN_ADDRESS);
  const nameStep = useCallback(
    (stepId: number) => {
      void setStepInAddress(stepId);
    },
    [setStepInAddress],
  );
  const [currentStepId, setCurrentStepId] = useState<number | null>(null);
  // Read when the trajectory's tab is shown again, which is outside any render.
  const currentStep = useRef<number | null>(null);
  currentStep.current = currentStepId;
  const pending = useRef<{ stepId: number; smooth: boolean } | null>(null);
  // Another trial (or another step of a multi-step trial): the last one's current step means nothing here.
  const shownTrial = review.target ? JSON.stringify([review.target.jobName, review.target.trialName, review.target.step]) : null;
  useEffect(() => {
    setCurrentStepId(null);
    pending.current = null;
  }, [shownTrial]);
  // Read when a jump lands, which can be a frame or a render after it was asked for.
  const playbackOn = useRef(false);

  const flush = useCallback(() => {
    const target = pending.current;
    if (!target) return;
    const element = stepElement(rootRef.current, target.stepId);
    if (!element || element.offsetParent === null) return;
    pending.current = null;
    scrollToStep(element, target.smooth, playbackOn.current);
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
  // A jump the reviewer asked for (a key, the minimap, a link, play back) is named in the
  // address, so the address bar can be copied as it is. Where the page opens by itself is not.
  const namesAddress = options.landOnOpen;
  const jump = useCallback(
    (stepId: number) => {
      jumpWith(stepId, true);
      if (namesAddress) nameStep(stepId);
    },
    [jumpWith, namesAddress, nameStep],
  );

  useEffect(() => {
    flush();
  }, [hiddenStepIds, flush]);

  // A jump asked for while the trajectory's tab is hidden (the page opened on
  // another tab, or the Files tab linked to a step) is carried out the moment
  // the trajectory is shown: its box goes from no size to some size. And when
  // the tab is shown again with no jump waiting, the page goes back to the
  // current step: another tab's shorter content had moved the page away from it.
  const wasHidden = useRef(false);
  useEffect(() => {
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (root.offsetParent === null) {
        wasHidden.current = true;
        return;
      }
      const back = wasHidden.current;
      wasHidden.current = false;
      if (pending.current) {
        flush();
        return;
      }
      if (!back || currentStep.current === null) return;
      const element = stepElement(root, currentStep.current);
      if (element && element.offsetParent !== null) scrollToStep(element, false, playbackOn.current);
    });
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
  const nextNote = useCallback((direction: 1 | -1) => step(notedStepIds, direction), [step, notedStepIds]);

  // --- play back ------------------------------------------------------------
  const [playbackOpen, setPlaybackOpen] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<PlaybackSpeed>(1);
  const position = currentStepId === null ? -1 : ids.indexOf(currentStepId);
  // Step times come from the file the review was read from; a step it does not list has no known time.
  const stepTimes = useMemo(() => {
    const map = new Map<number, string | undefined>();
    for (const item of review.model?.steps ?? []) if (!map.has(item.stepId)) map.set(item.stepId, item.timestamp);
    return map;
  }, [review.model]);

  const openPlayback = useCallback(() => {
    playbackOn.current = true;
    setPlaybackOpen(true);
  }, []);

  const play = useCallback(() => {
    if (!ids.length) return;
    openPlayback();
    // Nothing is left to play from the last step, so playing from there starts over.
    const from = position < 0 || position >= ids.length - 1 ? 0 : position;
    jump(ids[from]);
    setPlaying(true);
    did("playback-start", { stepId: ids[from], speed });
  }, [ids, position, jump, openPlayback, speed]);

  const pause = useCallback(() => setPlaying(false), []);

  const stepBy = useCallback(
    (direction: 1 | -1) => {
      if (!ids.length) return;
      openPlayback();
      jump(ids[Math.min(ids.length - 1, Math.max(0, position + direction))]);
    },
    [ids, position, jump, openPlayback],
  );

  const restart = useCallback(() => {
    if (!ids.length) return;
    openPlayback();
    jump(ids[0]);
  }, [ids, jump, openPlayback]);

  const stop = useCallback(() => {
    playbackOn.current = false;
    setPlaying(false);
    setPlaybackOpen(false);
    clearPlayhead();
  }, []);

  // While playing, each step is shown for a time that follows the real gap to the next one.
  useEffect(() => {
    if (!playing) return;
    if (position < 0 || position >= ids.length - 1) {
      setPlaying(false);
      return;
    }
    const next = ids[position + 1];
    const delay = playbackDelayMs(stepTimes.get(ids[position]), stepTimes.get(next), speed);
    const timer = setTimeout(() => {
      // The trajectory's tab was left: wait there instead of moving on unseen.
      if (rootRef.current?.offsetParent === null) setPlaying(false);
      else jump(next);
    }, delay);
    return () => clearTimeout(timer);
  }, [playing, position, ids, stepTimes, speed, jump, rootRef]);

  // Another trial: play back starts closed.
  useEffect(() => stop, [trialKey, stop]);

  const playback = useMemo<Playback>(
    () => ({
      on: playbackOpen,
      playing,
      speed,
      setSpeed,
      play,
      pause,
      toggle: playing ? pause : play,
      stepBy,
      restart,
      stop,
      position,
      total: ids.length,
    }),
    [playbackOpen, playing, speed, play, pause, stepBy, restart, stop, position, ids.length],
  );

  // Jumps asked for by other tabs (the Files tab links each hunk to its step).
  useEffect(() => {
    const onJump = (event: Event) => {
      const stepId = (event as CustomEvent<number>).detail;
      if (typeof stepId === "number") jump(stepId);
    };
    window.addEventListener(JUMP_EVENT, onJump);
    return () => window.removeEventListener(JUMP_EVENT, onJump);
  }, [jump]);

  // The review of a trial page became ready: said once per trial.
  const announced = useRef<string | null>(null);
  const openJob = review.target?.jobName;
  const openTrial = review.target?.trialName;
  useEffect(() => {
    if (!options.landOnOpen || review.status !== "ready" || openJob === undefined || openTrial === undefined) return;
    // Keyed by name: the review object is rebuilt when more of the trial loads.
    const key = JSON.stringify([openJob, openTrial]);
    if (announced.current === key) return;
    announced.current = key;
    did("open-trial", { job: openJob, trial: openTrial, stripCase: review.strip?.case, stripLinks: review.strip?.links.length ?? 0 });
  }, [options.landOnOpen, review.status, openJob, openTrial, review.strip]);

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
    flagsByStep,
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
    notes,
    notedStepIds,
    nextNote,
    playback,
    nameStep,
  };
}
