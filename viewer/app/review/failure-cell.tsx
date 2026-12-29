// Review build: the Failures column of the trial list. Ours.
//
// Each cell reads its trial's trajectory and counts failures. Reads are queued
// a few at a time so a job with hundreds of trials does not fetch them all at
// once, and results are kept for the session.

import { useQuery } from "@tanstack/react-query";
import { useParams } from "react-router";

import { fetchTrajectory, fetchTrialFiles } from "~/lib/api";
import type { TrialSummary } from "~/lib/types";

import { analyse, fetchV2Text, V2_PATH } from "./use-review";

const MAX_AT_ONCE = 4;
let running = 0;
const waiting: (() => void)[] = [];

async function queued<T>(task: () => Promise<T>): Promise<T> {
  if (running >= MAX_AT_ONCE) await new Promise<void>((resolve) => waiting.push(resolve));
  running += 1;
  try {
    return await task();
  } finally {
    running -= 1;
    waiting.shift()?.();
  }
}

type Count =
  | { kind: "count"; failures: number; source: string; lowerBound: boolean }
  | { kind: "unavailable"; source: string }
  | { kind: "none" }
  | { kind: "unreadable"; reason: string };

async function countFailures(jobName: string, row: TrialSummary): Promise<Count> {
  const files = await fetchTrialFiles(jobName, row.name).catch(() => []);
  const hasV2 = files.some((file) => file.path === V2_PATH);
  // A v2.0 file that cannot be loaded falls back to the v1 file.
  const v2 = hasV2 ? await fetchV2Text(jobName, row.name).catch(() => null) : null;
  const v1 = v2 ? null : await fetchTrajectory(jobName, row.name);
  const review = analyse(
    v1,
    v2,
    row.agent_name,
    {
      reward: row.reward,
      exceptionType: row.error_type,
      // The list row does not say whether the verifier ran; a reward means it did.
      verifierRan: row.reward !== null,
    },
    undefined,
  );
  if (review.status === "none") return { kind: "none" };
  if (review.status === "error") return { kind: "unreadable", reason: review.error ?? "could not be read" };
  const failures = review.failures!;
  if (failures.availability === "unavailable") return { kind: "unavailable", source: failures.source };
  return {
    kind: "count",
    failures: failures.failureCount,
    source: failures.source,
    // Some commands have no recorded status: the count is "at least".
    lowerBound: failures.availability === "partial",
  };
}

export function FailureCell({ row }: { row: TrialSummary }) {
  // Rows on a job's own page carry no job name; the address does.
  const params = useParams();
  const jobName = row.job_name ?? params.jobName;
  // A trial is counted once it has finished. The finish time is part of the
  // key, so a count taken for an earlier attempt is not shown for a later one.
  const finished = row.finished_at !== null;
  const query = useQuery({
    queryKey: ["review-failure-count", jobName, row.name, row.finished_at],
    queryFn: () => queued(() => countFailures(jobName!, row)),
    enabled: !!jobName && finished,
    staleTime: Infinity,
    retry: false,
  });

  if (!jobName) return <div className="text-right text-muted-foreground">-</div>;
  if (!finished) {
    return (
      <div className="text-right text-muted-foreground" title="Counted once the trial has finished.">
        running
      </div>
    );
  }
  if (query.isLoading) return <div className="text-right text-muted-foreground">…</div>;
  if (query.isError) {
    return (
      <div className="text-right text-warning" title={String(query.error)}>
        unreadable
      </div>
    );
  }
  const count = query.data;
  if (!count) return <div className="text-right text-muted-foreground">-</div>;
  switch (count.kind) {
    case "none":
      return (
        <div className="text-right text-muted-foreground" title="This trial has no trajectory file.">
          no trajectory
        </div>
      );
    case "unreadable":
      return (
        <div className="text-right text-warning" title={count.reason}>
          unreadable
        </div>
      );
    case "unavailable":
      return (
        <div className="text-right text-muted-foreground" title={count.source} data-review-failures="n/a">
          n/a
        </div>
      );
    case "count":
      return (
        <div
          className={count.failures > 0 ? "text-right text-destructive" : "text-right text-muted-foreground"}
          title={
            count.lowerBound
              ? `At least ${count.failures}: some commands have no recorded exit status. Marks from: ${count.source}`
              : `Marks from: ${count.source}`
          }
          data-review-failures={count.lowerBound ? `${count.failures}+` : count.failures}
        >
          {count.failures}
          {count.lowerBound ? "+" : ""}
        </div>
      );
  }
}
