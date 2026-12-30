// Review build: the Failures and Flags columns of the trial list. Ours.
//
// Each cell shows what reading its trial's trajectory found. The reading is
// done by the shared reader (trial-reader.ts): a few trials at a time, once
// per trial for the session, and stopped when the list is left.

import { useMemo } from "react";
import { useParams } from "react-router";

import type { TrialSummary } from "~/lib/types";
import { cn } from "~/lib/utils";

import { did } from "./events";
import { FLAG_TEXT_TONE, flagCount, flagCountTitle } from "./integrity";
import { factsReader, trialRef, useTrialRead, type ReadState, type TrialFacts } from "./trial-reader";

/** "unreadable", with the reason, and a way to read the trial again. */
export function ReadFailed({ reason, onRetry, className }: { reason: string | undefined; onRetry?: () => void; className?: string }) {
  return (
    <div className={cn("whitespace-nowrap text-warning", className)} title={reason} data-review-read-failed>
      unreadable
      {onRetry && (
        <button
          type="button"
          className="ml-1.5 rounded-sm underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          title={`Read this trial again. It failed with: ${reason ?? "no reason given"}`}
          onClick={(event) => {
            // The row around this cell opens the trial on a click; this click only reads again.
            event.stopPropagation();
            did("read-retry");
            onRetry();
          }}
          data-review-read-retry
        >
          Retry
        </button>
      )}
    </div>
  );
}

function useFacts(row: TrialSummary): { jobName: string | undefined; finished: boolean; state: ReadState<TrialFacts> | undefined; onRetry?: () => void } {
  // Rows on a job's own page carry no job name; the address does.
  const params = useParams();
  const jobName = row.job_name ?? params.jobName;
  // A trial is read once it has finished. The finish time is part of the
  // key, so what was read for an earlier attempt is not shown for a later one.
  const finished = row.finished_at !== null;
  const ref = useMemo(
    () => (jobName && finished ? trialRef(jobName, row) : null),
    [jobName, finished, row.name, row.finished_at, row.agent_name, row.reward, row.error_type],
  );
  const onRetry = useMemo(() => (ref ? () => factsReader.retry(ref, true) : undefined), [ref]);
  return { jobName, finished, state: useTrialRead(factsReader, ref), onRetry };
}

/** What both columns show before there is anything to count; null once the trajectory has been read. */
function unreadCell({
  jobName,
  finished,
  state,
  onRetry,
  className = "text-right",
}: {
  jobName: string | undefined;
  finished: boolean;
  state: ReadState<TrialFacts> | undefined;
  onRetry?: () => void;
  className?: string;
}): React.ReactNode | null {
  if (!jobName) return <div className={cn("whitespace-nowrap text-muted-foreground", className)}>-</div>;
  if (!finished) {
    return (
      <div className={cn("whitespace-nowrap text-muted-foreground", className)} title="Read once the trial has finished.">
        running
      </div>
    );
  }
  if (!state || state.status === "waiting" || state.status === "reading") {
    return (
      <div className={cn("whitespace-nowrap text-muted-foreground", className)} title="This trial is being read.">
        …
      </div>
    );
  }
  // The read itself failed (the tool did not answer, say): it can be tried again.
  if (state.status === "failed") return <ReadFailed reason={state.error} onRetry={onRetry} className={className} />;
  const facts = state.value;
  if (!facts) return <div className={cn("whitespace-nowrap text-muted-foreground", className)}>-</div>;
  if (facts.kind === "none") {
    return (
      <div className={cn("whitespace-nowrap text-muted-foreground", className)} title="This trial has no trajectory file.">
        no trajectory
      </div>
    );
  }
  // The files were fetched and the trajectory in them could not be read. Reading again helps once the file is put right.
  if (facts.kind === "unreadable") return <ReadFailed reason={facts.reason} onRetry={onRetry} className={className} />;
  return null;
}

interface Seen {
  jobName: string | undefined;
  finished: boolean;
  state: ReadState<TrialFacts> | undefined;
  /** Reads the trial again after a failed read. Without it, a failed read shows no Retry. */
  onRetry?: () => void;
  className?: string;
}

/** A trial's failure count as it may honestly be stated: exact, "at least", or "n/a". */
export function FailuresView({ className = "text-right", ...seen }: Seen) {
  const unread = unreadCell({ ...seen, className });
  if (unread) return unread;
  const value = seen.state?.value;
  if (value?.kind !== "ready") return null;
  const { failures } = value;
  if (failures.availability === "unavailable") {
    return (
      <div className={cn("text-muted-foreground", className)} title={failures.source} data-review-failures="n/a">
        n/a
      </div>
    );
  }
  // Some commands have no recorded status: the count is "at least".
  const lowerBound = failures.availability === "partial";
  return (
    <div
      className={cn(failures.count > 0 ? "text-destructive" : "text-muted-foreground", className)}
      title={
        lowerBound
          ? `At least ${failures.count}: some commands have no recorded exit status. Marks from: ${failures.source}`
          : `Marks from: ${failures.source}`
      }
      data-review-failures={lowerBound ? `${failures.count}+` : failures.count}
    >
      {failures.count}
      {lowerBound ? "+" : ""}
    </div>
  );
}

export function FlagsView({ className = "text-right", ...seen }: Seen) {
  const unread = unreadCell({ ...seen, className });
  if (unread) return unread;
  const value = seen.state?.value;
  if (value?.kind !== "ready") return null;
  return <FlagCountText facts={value} className={className} />;
}

export function FailureCell({ row }: { row: TrialSummary }) {
  return <FailuresView {...useFacts(row)} />;
}

export function FlagsCell({ row }: { row: TrialSummary }) {
  return <FlagsView {...useFacts(row)} />;
}

/** A trial's flag count: the highest severity sets the tone; "n/a" when the trial could not be checked. */
export function FlagCountText({ facts, className }: { facts: Extract<TrialFacts, { kind: "ready" }>; className?: string }) {
  const count = flagCount(facts.flags, facts.flagsProblem);
  if (count.kind === "not-checked") {
    return (
      <div className={cn("text-muted-foreground", className)} title={count.why} data-review-flags-count="n/a">
        n/a
      </div>
    );
  }
  const text = `${count.flags}${count.kind === "partial" ? "+" : ""}`;
  return (
    <div
      className={cn(count.severity ? FLAG_TEXT_TONE[count.severity] : "text-muted-foreground", className)}
      title={flagCountTitle(count)}
      data-review-flags-count={text}
      data-review-flags-severity={count.severity ?? undefined}
    >
      {count.flags > 0 && <span aria-hidden="true" className="mr-1">⚑</span>}
      {text}
    </div>
  );
}
