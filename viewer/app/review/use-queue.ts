// Review build: the trials of a job (or of every job) as rows a query can be run over. Ours.
//
// Used by the review queue page and by a trial page opened from it, so both
// work out the same ordered set from the same query.
//
// A row is built from three places, and says nothing it does not know:
// - the list row (task, agent, model, reward, error, cost, times);
// - the trial's trajectory, read through the shared reader (failures, flags, steps);
// - the reviewer's saved notes (verdict, whether there are notes).
// What has not arrived yet, or is not recorded, is left unknown; the query
// then lists the trial as "cannot be decided" instead of guessing.

import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { parseQuery, runQuery, type ParsedQuery, type Totals, type TrialRow } from "@review/analysis";

import type { TrialSummary } from "~/lib/types";
import { getTrialUrl } from "~/lib/urls";

import { useNotesIndex, type NotesIndex, type NotesIndexEntry } from "./notes-store";
import { factsReader, listTrials, notFinished, trialRef, useTrialReads, type ReadState, type TrialFacts, type TrialRef } from "./trial-reader";

/** Address parameters a trial page carries when it was opened from the queue. */
export const QUEUE_PARAM = "reviewQueue";
export const QUEUE_QUERY_PARAM = "reviewQuery";
export type QueueScope = "job" | "all";

export interface QueueItem {
  key: string;
  job: string;
  summary: TrialSummary;
  ref: TrialRef;
  /** The reading of the trial's trajectory; undefined for a trial that has not finished (it is not read). */
  read: ReadState<TrialFacts> | undefined;
  /** What the reviewer has saved on the trial; undefined while that is not known. */
  mine: NotesIndexEntry | undefined;
  row: TrialRow;
  /** Something about this trial has not arrived yet. */
  stillReading: boolean;
}

export interface Queue {
  status: "listing" | "failed" | "ready";
  error?: string;
  items: QueueItem[];
  /** How many trials the server says there are; more than `items` when the list was cut short. */
  listed: number;
  reads: { read: number; total: number; complete: boolean };
  index: NotesIndex;
  retry: (item: QueueItem) => void;
}

function seconds(row: TrialSummary): number | null {
  if (!row.started_at || !row.finished_at) return null;
  const span = (Date.parse(row.finished_at) - Date.parse(row.started_at)) / 1000;
  return Number.isFinite(span) && span >= 0 ? span : null;
}

function toRow(job: string, summary: TrialSummary, read: ReadState<TrialFacts> | undefined, mine: NotesIndexEntry | undefined): TrialRow {
  const facts = read?.status === "done" && read.value?.kind === "ready" ? read.value : null;
  const tokens = summary.input_tokens === null && summary.output_tokens === null ? null : (summary.input_tokens ?? 0) + (summary.output_tokens ?? 0);
  const row: TrialRow = {
    job,
    name: summary.name,
    task: summary.task_name,
    agent: summary.agent_name,
    model: summary.model_name,
    reward: summary.reward,
    error: summary.error_type,
    failures: !facts || facts.failures.availability === "unavailable" ? null : facts.failures.availability === "partial" ? { atLeast: facts.failures.count } : facts.failures.count,
    costUsd: summary.cost_usd,
    tokens,
    durationSec: seconds(summary),
    steps: facts ? facts.steps : null,
    flags: facts?.flags ? [...new Set(facts.flags.flags.map((flag) => flag.kind))] : null,
    flagsNotChecked: facts?.flags ? facts.flags.notChecked.map((entry) => entry.kind) : null,
    hasNotes: mine ? mine.notes > 0 : null,
  };
  // Left out when not known; null when known to have none.
  if (mine) row.verdict = mine.verdict?.value ?? null;
  return row;
}

const readNone = (): boolean => true;

/**
 * True when a query asks about something only a trial's trajectory holds
 * (failures, steps, flags), in a term or in its sort.
 */
export function queryNeedsReading(text: string): boolean {
  const parsed = parseQuery(text);
  const inTrajectory = (field: string) => field === "failures" || field === "steps";
  return (
    parsed.terms.some((term) => term.type === "flag" || term.type === "flag-presence" || (term.type === "number" && inTrajectory(term.field))) ||
    (parsed.sort !== undefined && inTrajectory(parsed.sort.field))
  );
}

/**
 * The trials of one job (or of every job, with null), with what is known
 * about each so far. With `read: false` no trajectory is read: failures,
 * flags and steps stay unknown, which is enough for a query that does not
 * ask about them.
 */
export function useQueue(jobName: string | null, options: { read?: boolean } = {}): Queue {
  const read = options.read ?? true;
  const list = useQuery({
    queryKey: ["review-queue-list", jobName],
    queryFn: ({ signal }) => listTrials(jobName, signal),
    staleTime: 60_000,
  });
  const index = useNotesIndex();

  const placed = useMemo(() => {
    const out: { job: string; summary: TrialSummary; ref: TrialRef }[] = [];
    for (const summary of list.data?.rows ?? []) {
      const job = summary.job_name ?? jobName;
      // A row that does not say which job it belongs to cannot be opened or read.
      if (!job) continue;
      out.push({ job, summary, ref: trialRef(job, summary) });
    }
    return out;
  }, [list.data, jobName]);
  const refs = useMemo(() => placed.map((item) => item.ref), [placed]);
  const reads = useTrialReads(factsReader, refs, read ? notFinished : readNone);

  const items = useMemo<QueueItem[]>(
    () =>
      placed.map(({ job, summary, ref }, at) => {
        const read = reads.states[at];
        const mine = index.lookup(job, summary.name, summary.id);
        return {
          key: JSON.stringify([job, summary.name]),
          job,
          summary,
          ref,
          read,
          mine,
          row: toRow(job, summary, read, mine),
          stillReading: (read !== undefined && (read.status === "waiting" || read.status === "reading")) || index.status === "loading",
        };
      }),
    [placed, reads.states, index],
  );

  return {
    status: list.isError ? "failed" : list.data ? "ready" : "listing",
    error: list.isError ? (list.error instanceof Error ? list.error.message : String(list.error)) : undefined,
    items,
    listed: Math.max(list.data?.total ?? 0, list.data?.rows.length ?? 0),
    reads: { read: reads.read, total: reads.total, complete: reads.complete },
    index,
    retry: (item) => reads.retry(item.ref),
  };
}

export interface QueueResult {
  parsed: ParsedQuery;
  /** The trials that match, in the query's order. This is the queue. */
  matched: QueueItem[];
  /** The trials the query cannot decide, in the same order. Never dropped: shown apart. */
  undecided: QueueItem[];
  /** Of `undecided`: still being read, so they may be decided in a moment. */
  undecidedReading: number;
  totals: Totals;
  /** Of `matched`: how many have a verdict; null while the saved verdicts are not known. */
  reviewed: number | null;
}

export function runQueue(items: readonly QueueItem[], text: string, index: NotesIndex): QueueResult {
  const parsed = parseQuery(text);
  const byRow = new Map<TrialRow, QueueItem>(items.map((item) => [item.row, item]));
  const result = runQuery(
    items.map((item) => item.row),
    parsed,
  );
  const back = (rows: TrialRow[]) => rows.map((row) => byRow.get(row) as QueueItem);
  const matched = back(result.rows);
  const undecided = back(result.unknown);
  return {
    parsed,
    matched,
    undecided,
    undecidedReading: undecided.filter((item) => item.stillReading).length,
    totals: result.totals,
    reviewed: index.status === "ready" ? matched.filter((item) => item.mine?.verdict).length : null,
  };
}

/** Where a trial of the queue opens: its page, carrying the queue so that page can show the place in it. */
export function queueTrialHref(item: QueueItem, scope: QueueScope, query: string): string {
  const params = new URLSearchParams({ [QUEUE_PARAM]: scope });
  if (query.trim()) params.set(QUEUE_QUERY_PARAM, query);
  return `${getTrialUrl(item.job, item.summary.name)}?${params}`;
}

/** The queue page itself, for a job or for all jobs, with a query. */
export function queueHref(jobName: string | null, query: string): string {
  const base = jobName === null ? "/review" : `/jobs/${encodeURIComponent(jobName)}/review`;
  return query.trim() ? `${base}?${new URLSearchParams({ q: query })}` : base;
}
