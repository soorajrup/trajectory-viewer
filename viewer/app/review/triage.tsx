// Review build: a job's unsuccessful trials grouped by cause. Ours.
//
// Address: /jobs/<job>/triage. Every trial of the job is read (a few at a
// time, through the queue the trial list uses) and sorted into passed,
// unsuccessful and no verdict; the unsuccessful ones are grouped by the most
// specific recorded cause. While trials are still being read the page says
// so: a partial result is never shown as the whole one.

import { useQueries, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router";
import {
  SIGNATURE_BASIS_LABEL,
  agentModelLabel,
  failedTestsFromCtrf,
  failureSignature,
  groupFailures,
  triageTotals,
  trialOutcome,
  type FailureSignature,
  type Tally,
  type TriageGroup,
  type TriageState,
  type TriageTrial,
} from "@review/analysis";

import {
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbSeparator,
  PageBreadcrumb,
  PageHeader,
  PageTitle,
} from "~/components/page-header";
import { TruncatedBreadcrumbLink, TruncatedBreadcrumbPage } from "~/components/truncated-breadcrumb";
import { Button } from "~/components/ui/button";
import { fetchTrajectory, fetchTrial, fetchTrialFiles, fetchTrials, fetchVerifierOutput } from "~/lib/api";
import type { TrialSummary } from "~/lib/types";
import { getJobUrl, getTrialUrl } from "~/lib/urls";
import { cn } from "~/lib/utils";

import { did } from "./events";
import { PRODUCT_NAME } from "./flags";
import { queued } from "./queue";
import { analyse, fetchV2Text, resultOf, V2_PATH } from "./use-review";

export function meta() {
  return [{ title: `Triage · ${PRODUCT_NAME}` }];
}

/** The server gives at most 100 trials a page. */
const PAGE_SIZE = 100;
/** A stop for a list that never ends; far above any real job. */
const MAX_PAGES = 500;
/** Trials of a group shown before "Show all". */
const SHOWN_FIRST = 6;

type Read =
  | { state: "passed" }
  | { state: "no-verdict"; reason: string }
  | { state: "unsuccessful"; reason: string; signature: FailureSignature };

function stopIfLeft(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException("The page was left.", "AbortError");
}

/**
 * Read one trial as far as its cause needs: the result always; the verifier's
 * test results only when there is no exception; the trajectory only when the
 * tests name no failure either.
 */
async function readTrial(jobName: string, row: TrialSummary, signal: AbortSignal): Promise<Read> {
  stopIfLeft(signal);
  const trial = await fetchTrial(jobName, row.name);
  const result = resultOf(trial);
  const call = trialOutcome(result);
  if (call.outcome === "passed") return { state: "passed" };
  if (call.outcome === "no-verdict") return { state: "no-verdict", reason: call.reason };

  const exceptionType = result?.exceptionType ?? null;
  if (exceptionType) return { state: "unsuccessful", reason: call.reason, signature: failureSignature({ exceptionType }) };

  stopIfLeft(signal);
  const ctrf = (await fetchVerifierOutput(jobName, row.name)).ctrf;
  const tests = failedTestsFromCtrf(ctrf);
  if (tests.status === "ok" && tests.failed.length > 0) {
    return { state: "unsuccessful", reason: call.reason, signature: failureSignature({ ctrf }) };
  }

  stopIfLeft(signal);
  const files = await fetchTrialFiles(jobName, row.name).catch(() => []);
  const hasV2 = files.some((file) => file.path === V2_PATH);
  // A v2.0 file that cannot be loaded falls back to the v1 file, as on the trial page.
  const v2 = hasV2 ? await fetchV2Text(jobName, row.name).catch(() => null) : null;
  stopIfLeft(signal);
  const v1 = v2 ? null : await fetchTrajectory(jobName, row.name);
  const review = analyse(v1, v2, trial.agent_info?.name ?? row.agent_name, result, undefined);
  const signature =
    review.status === "ready"
      ? failureSignature({ ctrf, trial: review.model, failures: review.failures })
      : failureSignature({
          ctrf,
          trajectoryProblem:
            review.status === "error" ? `The trajectory could not be read: ${review.error}.` : "This trial has no trajectory file.",
        });
  return { state: "unsuccessful", reason: call.reason, signature };
}

/** Every trial of the job, page by page. */
async function listTrials(jobName: string, signal: AbortSignal): Promise<{ rows: TrialSummary[]; total: number; cutShort: boolean }> {
  const rows: TrialSummary[] = [];
  let total = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const result = await fetchTrials(jobName, page, PAGE_SIZE, undefined, signal);
    rows.push(...result.items);
    total = result.total;
    if (page >= result.total_pages || result.items.length === 0) return { rows, total: Math.max(total, rows.length), cutShort: false };
  }
  return { rows, total: Math.max(total, rows.length), cutShort: true };
}

interface FailedTrial extends TriageTrial {
  reason: string;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function Total({ label, value, tone, soFar, name }: { label: string; value: number; tone?: string; soFar: boolean; name: string }) {
  return (
    <span className="whitespace-nowrap text-muted-foreground" data-review-total={name} data-review-total-value={value}>
      {label}{" "}
      <span className={cn("font-mono text-foreground", tone)}>
        {value}
        {soFar ? " so far" : ""}
      </span>
    </span>
  );
}

function Tallies({ label, items }: { label: string; items: Tally[] }) {
  const shown = items.slice(0, 8);
  return (
    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm">
      <span className="text-muted-foreground">
        {label} ({items.length}):
      </span>
      {shown.map((item) => (
        <span key={item.name} className="rounded border px-1.5 font-mono text-xs" title={`${item.name}: ${plural(item.count, "trial", "trials")}`}>
          {item.name}
          {items.length > 1 ? <span className="text-muted-foreground"> ×{item.count}</span> : null}
        </span>
      ))}
      {items.length > shown.length && <span className="text-xs text-muted-foreground">and {items.length - shown.length} more</span>}
    </div>
  );
}

function TrialLink({ jobName, trial, onOpen }: { jobName: string; trial: FailedTrial; onOpen?: () => void }) {
  return (
    <Link
      to={getTrialUrl(jobName, trial.name)}
      onClick={onOpen}
      className="flex flex-wrap items-baseline gap-x-3 rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
      title={trial.signature.notes.join(" ") || undefined}
      data-review-triage-trial={trial.name}
    >
      <span className="font-mono">{trial.name}</span>
      <span className="text-muted-foreground">{trial.task}</span>
      <span className="text-muted-foreground">{agentModelLabel(trial.agent, trial.model)}</span>
      <span className="ml-auto font-mono text-xs text-muted-foreground">{trial.reason}</span>
    </Link>
  );
}

function GroupCard({ jobName, group, complete }: { jobName: string; group: TriageGroup<FailedTrial>; complete: boolean }) {
  const [showAll, setShowAll] = useState(false);
  const { signature } = group;
  const trials = showAll ? group.trials : group.trials.slice(0, SHOWN_FIRST);
  const opened = (trial: FailedTrial) => () =>
    did("triage-group-open", { basis: signature.basis, signature: signature.label, trial: trial.name });
  return (
    <section className="rounded-md border" data-review-triage-group={signature.basis} data-review-triage-count={group.count}>
      <div className="space-y-2 border-b px-3 py-2.5">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          {signature.basis === "verifier-tests" && signature.tests ? (
            <span className="font-medium">{plural(signature.tests.length, "failed test", "failed tests")}</span>
          ) : (
            <span className={cn("font-medium", signature.basis === "exception" && "font-mono")}>{signature.label}</span>
          )}
          <span className="rounded border px-1.5 font-mono text-xs text-muted-foreground" title="How this group was derived">
            from: {SIGNATURE_BASIS_LABEL[signature.basis]}
          </span>
          <span className="ml-auto whitespace-nowrap font-mono text-sm" title={complete ? undefined : "Trials are still being read; this count can grow."}>
            {complete ? "" : "at least "}
            {plural(group.count, "trial", "trials")}
          </span>
        </div>
        {signature.basis === "verifier-tests" && signature.tests && (
          <ul className="space-y-0.5">
            {signature.tests.slice(0, 12).map((test) => (
              <li key={test} className="break-all font-mono text-xs text-destructive">
                {test}
              </li>
            ))}
            {signature.tests.length > 12 && <li className="text-xs text-muted-foreground">and {signature.tests.length - 12} more</li>}
          </ul>
        )}
        <Tallies label="Tasks" items={group.tasks} />
        <Tallies label="Agents" items={group.agents} />
        {group.notes.length > 0 && (
          <div className="text-xs text-muted-foreground">
            {signature.basis === "none" ? "Why no cause: " : "Why not a more specific cause: "}
            {group.notes
              .map((note) => (group.count > 1 ? `${note.name} (${plural(note.count, "trial", "trials")})` : note.name))
              .join(" ")}
          </div>
        )}
      </div>
      <div className="space-y-1 px-3 py-2.5">
        {trials.map((trial) => (
          <TrialLink key={trial.name} jobName={jobName} trial={trial} onOpen={opened(trial)} />
        ))}
        {group.trials.length > SHOWN_FIRST && (
          <button type="button" className="pt-1 text-sm underline underline-offset-2" onClick={() => setShowAll(!showAll)}>
            {showAll ? `Show the first ${SHOWN_FIRST}` : `Show all ${group.trials.length} (the first ones are of different tasks where there are several)`}
          </button>
        )}
      </div>
    </section>
  );
}

export default function Triage() {
  const { jobName = "" } = useParams();

  useEffect(() => {
    if (jobName) did("triage-open", { job: jobName });
  }, [jobName]);

  const list = useQuery({
    queryKey: ["review-triage-list", jobName],
    queryFn: ({ signal }) => listTrials(jobName, signal),
    enabled: !!jobName,
  });
  const rows = useMemo(() => list.data?.rows ?? [], [list.data]);

  // One read per trial, kept for the session; the finish time is part of the
  // key, so a later attempt of the same trial is read again.
  const reads = useQueries({
    queries: rows.map((row) => ({
      queryKey: ["review-triage-trial", jobName, row.name, row.finished_at],
      queryFn: ({ signal }: { signal: AbortSignal }) => queued(() => readTrial(jobName, row, signal)),
      enabled: row.finished_at !== null,
      staleTime: Infinity,
      gcTime: Infinity,
      retry: false,
    })),
  });

  const states: TriageState[] = rows.map((row, index) => {
    if (row.finished_at === null) return "no-verdict";
    const read = reads[index];
    if (read?.data) return read.data.state;
    return read?.isError ? "unreadable" : "pending";
  });
  const totals = triageTotals(states);

  const failed: FailedTrial[] = [];
  const noVerdict: { row: TrialSummary; reason: string }[] = [];
  const unreadable: { row: TrialSummary; reason: string; retry: () => void }[] = [];
  rows.forEach((row, index) => {
    const read = reads[index];
    if (row.finished_at === null) noVerdict.push({ row, reason: "not finished" });
    else if (read?.data?.state === "unsuccessful") {
      failed.push({
        name: row.name,
        task: row.task_name,
        agent: row.agent_name,
        model: row.model_name,
        signature: read.data.signature,
        reason: read.data.reason,
      });
    } else if (read?.data?.state === "no-verdict") noVerdict.push({ row, reason: read.data.reason });
    else if (read?.isError) {
      unreadable.push({
        row,
        reason: read.error instanceof Error ? read.error.message : String(read.error),
        retry: () => void read.refetch(),
      });
    }
  });
  const groups = groupFailures(failed);
  const soFar = !totals.complete;
  const listed = list.data?.total ?? 0;

  let body: React.ReactNode;
  if (list.isLoading) {
    body = <div className="text-sm text-muted-foreground">Listing this job's trials…</div>;
  } else if (list.isError) {
    body = (
      <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-sm">
        The list of trials could not be loaded: {list.error instanceof Error ? list.error.message : String(list.error)}
      </div>
    );
  } else if (rows.length === 0) {
    body = (
      <div className="rounded-md border px-3 py-6 text-center text-sm text-muted-foreground" data-review-triage-empty>
        This job has no trials.
      </div>
    );
  } else {
    body = (
      <div className="space-y-4" data-review-triage={totals.complete ? "complete" : "reading"}>
        <div className={cn("rounded-md border px-3 py-2.5 text-sm", soFar && "border-warning/30 bg-warning/10")} role="status">
          {soFar ? (
            <>
              <span className="font-medium" data-review-triage-progress>
                Reading trials: read {totals.read} of {totals.trials}.
              </span>{" "}
              <span className="text-muted-foreground">The counts and groups below are not complete yet.</span>
              <div className="mt-2 h-1 overflow-hidden rounded bg-muted" aria-hidden="true">
                <div className="h-full bg-foreground/60" style={{ width: `${(totals.read / Math.max(1, totals.trials)) * 100}%` }} />
              </div>
            </>
          ) : (
            <span className="font-medium" data-review-triage-progress>
              All {plural(totals.trials, "trial", "trials")} read.
            </span>
          )}
          <div className="mt-2 flex flex-wrap gap-x-6 gap-y-1">
            <Total name="trials" label="Trials" value={totals.trials} soFar={false} />
            <Total name="passed" label="Passed" value={totals.passed} tone={totals.passed ? "text-success" : undefined} soFar={soFar} />
            <Total name="unsuccessful" label="Unsuccessful" value={totals.unsuccessful} tone={totals.unsuccessful ? "text-destructive" : undefined} soFar={soFar} />
            <Total name="no-verdict" label="No verdict" value={totals.noVerdict} soFar={soFar} />
            <Total name="unreadable" label="Could not be read" value={totals.unreadable} tone={totals.unreadable ? "text-warning" : undefined} soFar={soFar} />
          </div>
          {(list.data?.cutShort || listed > rows.length) && (
            <div className="mt-2 text-warning">
              The server lists {listed} trials for this job, and {rows.length} of them could be listed here. The rest are not in these counts.
            </div>
          )}
          <div className="mt-2 text-xs text-muted-foreground">
            Passed means a reward of exactly 1. A trial is unsuccessful when it has an exception or a reward that is not 1; one with
            neither is given no verdict and is not counted as failed. Each unsuccessful trial is grouped by the most specific cause on
            record: its exception type, else the verifier tests that failed, else the last command that failed.
          </div>
        </div>

        {groups.length === 0 && totals.complete && (
          <div className="rounded-md border px-3 py-6 text-center text-sm text-muted-foreground" data-review-triage-none>
            No unsuccessful trials in this job.
          </div>
        )}
        {groups.length > 0 && (
          <div className="space-y-3">
            <div className="text-sm text-muted-foreground">
              {plural(totals.unsuccessful, "unsuccessful trial", "unsuccessful trials")} in {plural(groups.length, "group", "groups")}
              {soFar ? " so far" : ""}, largest first. A trial opens at its failure.
            </div>
            {groups.map((group) => (
              <GroupCard key={group.key} jobName={jobName} group={group} complete={totals.complete} />
            ))}
          </div>
        )}

        {noVerdict.length > 0 && (
          <section className="rounded-md border" data-review-triage-noverdict={noVerdict.length}>
            <div className="border-b px-3 py-2.5 text-sm">
              <span className="font-medium">No verdict</span>{" "}
              <span className="text-muted-foreground">
                {plural(noVerdict.length, "trial", "trials")}
                {soFar ? " so far" : ""}. Not counted as passed or as failed.
              </span>
            </div>
            <div className="space-y-1 px-3 py-2.5">
              {noVerdict.map(({ row, reason }) => (
                <Link key={row.name} to={getTrialUrl(jobName, row.name)} className="flex flex-wrap items-baseline gap-x-3 rounded-md border px-3 py-1.5 text-sm hover:bg-muted">
                  <span className="font-mono">{row.name}</span>
                  <span className="text-muted-foreground">{row.task_name}</span>
                  <span className="ml-auto font-mono text-xs text-muted-foreground">{reason}</span>
                </Link>
              ))}
            </div>
          </section>
        )}

        {unreadable.length > 0 && (
          <section className="rounded-md border border-warning/30" data-review-triage-unreadable={unreadable.length}>
            <div className="border-b border-warning/30 bg-warning/10 px-3 py-2.5 text-sm">
              <span className="font-medium">Could not be read</span>{" "}
              <span className="text-muted-foreground">
                {plural(unreadable.length, "trial", "trials")}. Whether they passed is not known, so they are in no other count.
              </span>
            </div>
            <div className="space-y-1 px-3 py-2.5">
              {unreadable.map(({ row, reason, retry }) => (
                <div key={row.name} className="flex flex-wrap items-baseline gap-x-3 rounded-md border px-3 py-1.5 text-sm">
                  <Link to={getTrialUrl(jobName, row.name)} className="font-mono underline-offset-2 hover:underline">
                    {row.name}
                  </Link>
                  <span className="min-w-0 flex-1 truncate text-muted-foreground" title={reason}>
                    {reason}
                  </span>
                  <Button type="button" variant="secondary" size="sm" className="h-6 px-2" onClick={retry}>
                    Try again
                  </Button>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    );
  }

  return (
    <div className="pb-10">
      <PageBreadcrumb>
        <BreadcrumbList>
          <BreadcrumbItem>
            <TruncatedBreadcrumbLink asChild title="Jobs">
              <Link to="/">Jobs</Link>
            </TruncatedBreadcrumbLink>
          </BreadcrumbItem>
          <BreadcrumbSeparator />
          <BreadcrumbItem>
            <TruncatedBreadcrumbLink asChild title={jobName}>
              <Link to={getJobUrl(jobName)}>{jobName}</Link>
            </TruncatedBreadcrumbLink>
          </BreadcrumbItem>
          <BreadcrumbSeparator />
          <BreadcrumbItem>
            <TruncatedBreadcrumbPage title="Triage">Triage</TruncatedBreadcrumbPage>
          </BreadcrumbItem>
        </BreadcrumbList>
      </PageBreadcrumb>
      <PageHeader>
        <PageTitle>Triage</PageTitle>
        <div className="mt-1 text-sm text-muted-foreground">
          The unsuccessful trials of <span className="font-mono">{jobName}</span>, grouped by cause, so a few trials of each group can stand
          for the rest.
        </div>
      </PageHeader>
      <div className="px-4">{body}</div>
    </div>
  );
}
