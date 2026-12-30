// Review build: the one reader for whole trials in the background. Ours.
//
// The trial list's Failures and Flags columns, the review queue, the triage
// page and the comparison against passing trials all need facts that are only
// known once a trial's trajectory has been read. They all read through here:
//
// - at most MAX_AT_ONCE trials are being read at any moment, whichever page asked;
// - a result is kept for the session, keyed by job, trial and finish time, so
//   a later attempt of the same trial is read again and nothing else is;
// - a read nobody is waiting for any more is stopped: one still in the queue
//   is taken out, one in flight has its requests cancelled and gives its place
//   up at once, so the next page is not stuck behind the last one;
// - every list of reads can say how far it is ("read 37 of 212").

import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import {
  failedTestsFromCtrf,
  failureSignature,
  trialOutcome,
  type FailureSignature,
  type IntegrityReport,
  type TrialModel,
} from "@review/analysis";

import { API_BASE, fetchTrials, trialRawFileUrl } from "~/lib/api";
import type { FileInfo, Trajectory, TrialResult, TrialSummary, VerifierOutput } from "~/lib/types";

import { analyse, resultOf, V2_PATH, type TrialReview } from "./use-review";

export const MAX_AT_ONCE = 4;

// --- the queue ---------------------------------------------------------------

interface Job {
  /** Starts the work; `release` gives the place back and may be called more than once. */
  start: (release: () => void) => void;
}

let running = 0;
const waiting: Job[] = [];

function pump() {
  while (running < MAX_AT_ONCE && waiting.length > 0) {
    const job = waiting.shift() as Job;
    running += 1;
    let released = false;
    job.start(() => {
      if (released) return;
      released = true;
      running -= 1;
      pump();
    });
  }
}

export type ReadStatus = "waiting" | "reading" | "done" | "failed";

export interface ReadState<T> {
  status: ReadStatus;
  value?: T;
  /** Why the read failed, when status is "failed". */
  error?: string;
}

interface Entry<I, T> {
  item: I;
  state: ReadState<T>;
  subscribers: number;
  job?: Job;
  controller?: AbortController;
}

function aborted(): DOMException {
  return new DOMException("The page was left.", "AbortError");
}

export function stopIfLeft(signal: AbortSignal) {
  if (signal.aborted) throw aborted();
}

/**
 * Reads of one kind, cached by key. `retain: false` drops a finished result
 * once nobody is using it (for results too large to keep for the session).
 */
export class TrialReader<I, T> {
  private entries = new Map<string, Entry<I, T>>();
  private listeners = new Set<() => void>();
  private version = 0;

  constructor(
    private readonly keyOf: (item: I) => string,
    private readonly read: (item: I, signal: AbortSignal) => Promise<T>,
    private readonly options: { retain: boolean } = { retain: true },
  ) {}

  getVersion = (): number => this.version;

  onChange = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private changed() {
    this.version += 1;
    for (const listener of [...this.listeners]) listener();
  }

  key(item: I): string {
    return this.keyOf(item);
  }

  peek(item: I): ReadState<T> | undefined {
    return this.entries.get(this.keyOf(item))?.state;
  }

  /** Put a result in the cache that was learnt on the way to something else. Never replaces one that is there. */
  prime(item: I, value: T) {
    if (!this.options.retain) return;
    const key = this.keyOf(item);
    const entry = this.entries.get(key);
    if (entry && (entry.state.status === "done" || entry.state.status === "reading")) return;
    if (entry) {
      // Waiting in the queue, or failed earlier: the answer is here now.
      if (entry.job) {
        const at = waiting.indexOf(entry.job);
        if (at >= 0) waiting.splice(at, 1);
        entry.job = undefined;
      }
      entry.state = { status: "done", value };
    } else {
      this.entries.set(key, { item, state: { status: "done", value }, subscribers: 0 });
    }
    this.changed();
  }

  private enqueue(key: string, entry: Entry<I, T>) {
    entry.state = { status: "waiting" };
    const job: Job = {
      start: (release) => {
        // Taken out of the cache while it waited: nothing to do.
        if (this.entries.get(key) !== entry || entry.job !== job) return release();
        const controller = new AbortController();
        entry.controller = controller;
        entry.job = undefined;
        entry.state = { status: "reading" };
        this.changed();
        controller.signal.addEventListener("abort", release, { once: true });
        const settle = (state: ReadState<T>) => {
          release();
          if (controller.signal.aborted || this.entries.get(key) !== entry) return;
          entry.controller = undefined;
          entry.state = state;
          this.changed();
        };
        let promise: Promise<T>;
        try {
          promise = this.read(entry.item, controller.signal);
        } catch (cause) {
          promise = Promise.reject(cause);
        }
        promise.then(
          (value) => settle({ status: "done", value }),
          (cause) => settle({ status: "failed", error: cause instanceof Error ? cause.message : String(cause) }),
        );
      },
    };
    entry.job = job;
    waiting.push(job);
    pump();
  }

  /** Ask for an item's read and be told when anything of this reader changes. Returns how to stop asking. */
  subscribe(item: I): () => void {
    const key = this.keyOf(item);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { item, state: { status: "waiting" }, subscribers: 0 };
      this.entries.set(key, entry);
      this.enqueue(key, entry);
      this.changed();
    }
    entry.subscribers += 1;
    const held = entry;
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      held.subscribers -= 1;
      // Checked a moment later: a page that re-renders lets go and asks again in one breath.
      if (held.subscribers === 0) setTimeout(() => this.dropIfUnused(key, held), 0);
    };
  }

  private dropIfUnused(key: string, entry: Entry<I, T>) {
    if (entry.subscribers > 0 || this.entries.get(key) !== entry) return;
    const { status } = entry.state;
    if (status === "done" || status === "failed") {
      if (!this.options.retain) {
        this.entries.delete(key);
        this.changed();
      }
      return;
    }
    // Not finished and nobody is waiting for it: stop it.
    this.entries.delete(key);
    if (entry.job) {
      const at = waiting.indexOf(entry.job);
      if (at >= 0) waiting.splice(at, 1);
      entry.job = undefined;
    }
    entry.controller?.abort();
    this.changed();
  }

  /**
   * Read again an item whose read failed. With `evenIfRead`, also one that
   * was read (for a trial that was read and found unreadable: its files may
   * have been put right since).
   */
  retry(item: I, evenIfRead = false) {
    const key = this.keyOf(item);
    const entry = this.entries.get(key);
    if (!entry) return;
    if (entry.state.status !== "failed" && !(evenIfRead && entry.state.status === "done")) return;
    this.enqueue(key, entry);
    this.changed();
  }
}

export interface Reads<I, T> {
  /** One state per item, in the items' order. Undefined for an item that is not being read (see `skip`). */
  states: (ReadState<T> | undefined)[];
  /** Items being read or already read. */
  total: number;
  /** Of those, how many are finished, whatever came of it. */
  read: number;
  complete: boolean;
  retry: (item: I) => void;
}

/**
 * Read these items for as long as the calling component is on screen.
 * `skip` leaves an item out (a trial that has not finished, for one); pass a
 * function that stays the same between renders.
 */
export function useTrialReads<I, T>(reader: TrialReader<I, T>, items: readonly I[], skip?: (item: I) => boolean): Reads<I, T> {
  const version = useSyncExternalStore(reader.onChange, reader.getVersion, reader.getVersion);

  useEffect(() => {
    const stops = items.filter((item) => !skip?.(item)).map((item) => reader.subscribe(item));
    return () => {
      for (const stop of stops) stop();
    };
  }, [reader, items, skip]);

  const retry = useCallback((item: I) => reader.retry(item, true), [reader]);

  return useMemo(() => {
    let total = 0;
    let read = 0;
    const states = items.map((item) => {
      if (skip?.(item)) return undefined;
      total += 1;
      // Before the effect above has run there is no entry yet: that is "waiting".
      const state = reader.peek(item) ?? { status: "waiting" as const };
      if (state.status === "done" || state.status === "failed") read += 1;
      return state;
    });
    return { states, total, read, complete: read === total, retry };
    // `version` stands for everything the reader holds.
  }, [reader, items, skip, version, retry]);
}

/** Read one item for as long as the calling component is on screen. Null: nothing to read. */
export function useTrialRead<I, T>(reader: TrialReader<I, T>, item: I | null): ReadState<T> | undefined {
  const key = item === null ? null : reader.key(item);
  useEffect(() => {
    if (item === null) return;
    return reader.subscribe(item);
    // The key stands for the item.
  }, [reader, key]);
  const state = useSyncExternalStore(
    reader.onChange,
    () => (item === null ? undefined : reader.peek(item)),
    () => undefined,
  );
  return item === null ? undefined : (state ?? { status: "waiting" });
}

// --- requests that can be cancelled --------------------------------------------

function trialPath(job: string, trial: string): string {
  return `${API_BASE}/api/jobs/${encodeURIComponent(job)}/trials/${encodeURIComponent(trial)}`;
}

async function getJson<T>(url: string, what: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`${what} could not be loaded (HTTP ${response.status})`);
  return response.json() as Promise<T>;
}

/** Every trial of a job (or of every job, with null), page by page. */
export async function listTrials(
  jobName: string | null,
  signal: AbortSignal,
  filters?: Parameters<typeof fetchTrials>[3],
  maxPages = 500,
): Promise<{ rows: TrialSummary[]; total: number; cutShort: boolean }> {
  const rows: TrialSummary[] = [];
  let total = 0;
  for (let page = 1; page <= maxPages; page++) {
    // The server gives at most 100 trials a page.
    const result = await fetchTrials(jobName, page, 100, filters, signal);
    rows.push(...result.items);
    total = result.total;
    if (page >= result.total_pages || result.items.length === 0) return { rows, total: Math.max(total, rows.length), cutShort: false };
  }
  return { rows, total: Math.max(total, rows.length), cutShort: true };
}

// --- one trial, as far as a list needs it ------------------------------------------

/** Which trial, and the parts of its list row that reading it needs. */
export interface TrialRef {
  job: string;
  name: string;
  /** Part of the cache key: a trial that ran again is read again. Null: not finished, not read. */
  finishedAt: string | null;
  agentName: string | null;
  reward: number | null;
  errorType: string | null;
}

export function trialRef(job: string, row: TrialSummary): TrialRef {
  return {
    job,
    name: row.name,
    finishedAt: row.finished_at,
    agentName: row.agent_name,
    reward: row.reward,
    errorType: row.error_type,
  };
}

export function refKey(ref: Pick<TrialRef, "job" | "name" | "finishedAt">): string {
  return JSON.stringify([ref.job, ref.name, ref.finishedAt]);
}

/** A trial that has not finished is not read: its trajectory is still being written. */
export const notFinished = (ref: TrialRef): boolean => ref.finishedAt === null;

/** What a list shows about a trial beyond its row. Small on purpose: it is kept for every trial of the session. */
export type TrialFacts =
  | { kind: "none" }
  | { kind: "unreadable"; reason: string }
  | {
      kind: "ready";
      steps: number;
      failures: {
        availability: "available" | "partial" | "unavailable";
        count: number;
        source: string;
        commandCount: number;
        commandsWithStatus: number;
      };
      /** Undefined when the flags could not be worked out; `flagsProblem` says why. */
      flags?: IntegrityReport;
      flagsProblem?: string;
    };

export function factsOf(review: TrialReview): TrialFacts {
  if (review.status === "none") return { kind: "none" };
  if (review.status !== "ready" || !review.model || !review.failures) {
    return { kind: "unreadable", reason: review.error ?? "could not be read" };
  }
  const facts: TrialFacts = {
    kind: "ready",
    steps: review.model.steps.length,
    failures: {
      availability: review.failures.availability,
      count: review.failures.failureCount,
      source: review.failures.source,
      commandCount: review.failures.commandCount,
      commandsWithStatus: review.failures.commandsWithStatus,
    },
  };
  if (review.flags) facts.flags = review.flags;
  else if (review.flagsProblem) facts.flagsProblem = review.flagsProblem;
  return facts;
}

/** Load a trial's trajectory (the v2.0 file when it has one, else the v1 file) and analyse it. */
async function loadReview(ref: TrialRef, signal: AbortSignal, result?: ReturnType<typeof resultOf>): Promise<TrialReview> {
  const base = trialPath(ref.job, ref.name);
  const files = await getJson<FileInfo[]>(`${base}/files`, "The trial's file list", signal).catch((cause) => {
    if (signal.aborted) throw cause;
    return [] as FileInfo[];
  });
  const hasV2 = files.some((file) => file.path === V2_PATH);
  // A v2.0 file that cannot be loaded falls back to the v1 file, as on the trial page.
  let v2: string | null = null;
  if (hasV2) {
    try {
      const response = await fetch(trialRawFileUrl(ref.job, ref.name, V2_PATH), { signal });
      v2 = response.ok ? await response.text() : null;
    } catch (cause) {
      if (signal.aborted) throw cause;
    }
  }
  stopIfLeft(signal);
  const v1 = v2 ? null : await getJson<Trajectory | null>(`${base}/trajectory`, "The trajectory", signal);
  return analyse(
    v1,
    v2,
    ref.agentName,
    result ?? {
      reward: ref.reward,
      exceptionType: ref.errorType,
      // The list row does not say whether the verifier ran; a reward means it did.
      verifierRan: ref.reward !== null,
    },
    undefined,
  );
}

/** The facts of each trial, kept for the session. */
export const factsReader = new TrialReader<TrialRef, TrialFacts>(refKey, async (ref, signal) => factsOf(await loadReview(ref, signal)));

/**
 * A trial's whole model, for comparing trials. Too large to keep for the
 * session: it is dropped when the page that asked for it is left. Reading it
 * also fills in the trial's facts.
 */
export const modelReader = new TrialReader<TrialRef, TrialModel | null>(
  refKey,
  async (ref, signal) => {
    const review = await loadReview(ref, signal);
    factsReader.prime(ref, factsOf(review));
    if (review.status === "error") throw new Error(`the trajectory could not be read: ${review.error}`);
    return review.model ?? null;
  },
  { retain: false },
);

// --- one trial, as far as triage needs it --------------------------------------

export type TriageRead =
  | { state: "passed" }
  | { state: "no-verdict"; reason: string }
  | { state: "unsuccessful"; reason: string; signature: FailureSignature };

/**
 * Read one trial as far as its cause needs: the result always; the verifier's
 * test results only when there is no exception; the trajectory only when the
 * tests name no failure either.
 */
export const triageReader = new TrialReader<TrialRef, TriageRead>(refKey, async (ref, signal) => {
  const base = trialPath(ref.job, ref.name);
  const trial = await getJson<TrialResult>(base, "The trial's result", signal);
  const result = resultOf(trial);
  const call = trialOutcome(result);
  if (call.outcome === "passed") return { state: "passed" };
  if (call.outcome === "no-verdict") return { state: "no-verdict", reason: call.reason };

  const exceptionType = result?.exceptionType ?? null;
  if (exceptionType) return { state: "unsuccessful", reason: call.reason, signature: failureSignature({ exceptionType }) };

  const ctrf = (await getJson<VerifierOutput>(`${base}/verifier-output`, "The verifier's output", signal)).ctrf;
  const tests = failedTestsFromCtrf(ctrf);
  if (tests.status === "ok" && tests.failed.length > 0) {
    return { state: "unsuccessful", reason: call.reason, signature: failureSignature({ ctrf }) };
  }

  const review = await loadReview({ ...ref, agentName: trial.agent_info?.name ?? ref.agentName }, signal, result);
  factsReader.prime(ref, factsOf(review));
  const signature =
    review.status === "ready"
      ? failureSignature({ ctrf, trial: review.model, failures: review.failures })
      : failureSignature({
          ctrf,
          trajectoryProblem:
            review.status === "error" ? `The trajectory could not be read: ${review.error}.` : "This trial has no trajectory file.",
        });
  return { state: "unsuccessful", reason: call.reason, signature };
});
