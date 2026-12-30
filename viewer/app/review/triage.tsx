// Review build: a job's unsuccessful trials grouped by cause. Ours.
//
// Address: /jobs/<job>/triage. Every trial of the job is read (a few at a
// time, through the reader the trial list uses) and sorted into passed,
// unsuccessful and no verdict; the unsuccessful ones are grouped by the most
// specific recorded cause. Below the groups, the flags raised across the job.
// While trials are still being read the page says so: a partial result is
// never shown as the whole one.

import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router";
import {
  FLAG_DESCRIPTIONS,
  FLAG_KINDS,
  SIGNATURE_BASIS_LABEL,
  agentModelLabel,
  groupFailures,
  triageTotals,
  type FlagKind,
  type FlagSeverity,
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
import type { TrialSummary } from "~/lib/types";
import { getJobUrl, getTrialUrl } from "~/lib/urls";
import { cn } from "~/lib/utils";

import { did } from "./events";
import { PRODUCT_NAME } from "./flags";
import { FLAG_TEXT_TONE, FLAG_TONE, FlagsHelp, worstSeverity } from "./integrity";
import { factsReader, listTrials, notFinished, triageReader, trialRef, useTrialReads, type ReadState, type TrialFacts } from "./trial-reader";
import { STEP_PARAM } from "./use-review-view";

export function meta() {
  return [{ title: `Triage · ${PRODUCT_NAME}` }];
}

/** Trials of a group shown before "Show all". */
const SHOWN_FIRST = 6;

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

/**
 * "Flags across this job": for each kind of flag, the trials that have it.
 * A trial that could not be checked for a kind is counted apart, never as
 * having none.
 */
function FlagsAcrossJob({
  jobName,
  rows,
  states,
  read,
  total,
}: {
  jobName: string;
  rows: TrialSummary[];
  states: (ReadState<TrialFacts> | undefined)[];
  read: number;
  total: number;
}) {
  const [showAll, setShowAll] = useState<FlagKind | null>(null);
  interface Entry {
    trial: string;
    task: string;
    count: number;
    severity: FlagSeverity;
    stepId: number;
  }
  const byKind = new Map<FlagKind, { trials: Entry[]; notChecked: number }>(FLAG_KINDS.map((kind) => [kind, { trials: [], notChecked: 0 }]));
  // Trials whose trajectory gave no flags report at all: none, unreadable, or the check itself failed.
  let noReport = 0;
  rows.forEach((row, index) => {
    const state = states[index];
    if (!state || state.status === "waiting" || state.status === "reading") return;
    const value = state.status === "done" ? state.value : undefined;
    const report = value?.kind === "ready" ? value.flags : undefined;
    if (!report) {
      noReport += 1;
      return;
    }
    for (const kind of FLAG_KINDS) {
      const entry = byKind.get(kind)!;
      const ofKind = report.flags.filter((flag) => flag.kind === kind);
      if (ofKind.length > 0) {
        entry.trials.push({ trial: row.name, task: row.task_name, count: ofKind.length, severity: worstSeverity(ofKind) ?? "info", stepId: ofKind[0].stepId });
      } else if (report.notChecked.some((item) => item.kind === kind)) {
        entry.notChecked += 1;
      }
    }
  });
  if (total === 0) return null;
  const complete = read === total;
  const raised = FLAG_KINDS.filter((kind) => byKind.get(kind)!.trials.length > 0);
  const anyNotChecked = FLAG_KINDS.some((kind) => byKind.get(kind)!.notChecked > 0) || noReport > 0;

  return (
    <section className="rounded-md border" data-review-triage-flags={complete ? "complete" : "reading"}>
      <div className="space-y-1 border-b px-3 py-2.5 text-sm">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <span className="font-medium">Flags across this job</span>
          <span className="text-muted-foreground" data-review-triage-flags-progress>
            {complete ? `from all ${plural(total, "finished trial", "finished trials")}` : `read ${read} of ${total} trials; the counts below can grow`}
          </span>
          <FlagsHelp className="ml-auto text-xs" />
        </div>
        <div className="text-xs text-muted-foreground">
          Places to look, read from each trial's recorded commands and file actions, passed trials included. A flag is not a finding: each
          kind is also raised by ordinary work.
        </div>
      </div>
      <div className="divide-y">
        {raised.length === 0 && (
          <div className="px-3 py-3 text-sm text-muted-foreground" data-review-triage-flags-none>
            {!complete ? "No flags yet." : anyNotChecked ? "No flags in the trials that could be checked." : "No flags in this job."}
          </div>
        )}
        {raised.map((kind) => {
          const entry = byKind.get(kind)!;
          const severity = (["high", "medium", "info"] as const).find((level) => entry.trials.some((trial) => trial.severity === level)) ?? "info";
          const shown = showAll === kind ? entry.trials : entry.trials.slice(0, SHOWN_FIRST);
          return (
            <div key={kind} className="space-y-1.5 px-3 py-2.5" data-review-triage-flag={kind} data-review-triage-flag-trials={entry.trials.length}>
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
                <span className={cn("rounded border px-1.5 text-xs", FLAG_TONE[severity])}>
                  <span aria-hidden="true" className="mr-1">⚑</span>
                  {FLAG_DESCRIPTIONS[kind].title}
                </span>
                <span className="font-mono" title={complete ? undefined : "Trials are still being read; this count can grow."}>
                  {complete ? "" : "at least "}
                  {plural(entry.trials.length, "trial", "trials")}
                </span>
                {entry.notChecked > 0 && (
                  <span className="text-xs text-warning" data-review-triage-flag-not-checked={entry.notChecked}>
                    {plural(entry.notChecked, "trial", "trials")} could not be checked for this
                  </span>
                )}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {shown.map((trial) => (
                  <Link
                    key={trial.trial}
                    to={`${getTrialUrl(jobName, trial.trial)}?${STEP_PARAM}=${trial.stepId}`}
                    className="rounded-md border px-2 py-1 text-sm hover:bg-muted"
                    title={`${trial.task}: opens at step ${trial.stepId}, the first step with this flag`}
                    data-review-triage-flag-trial={trial.trial}
                  >
                    <span className="font-mono">{trial.trial}</span>
                    <span className={cn("ml-1.5 font-mono text-xs", FLAG_TEXT_TONE[trial.severity])}>×{trial.count}</span>
                  </Link>
                ))}
                {entry.trials.length > SHOWN_FIRST && (
                  <button type="button" className="px-1 text-sm underline underline-offset-2" onClick={() => setShowAll(showAll === kind ? null : kind)}>
                    {showAll === kind ? `Show the first ${SHOWN_FIRST}` : `Show all ${entry.trials.length}`}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {(anyNotChecked || raised.length > 0) && (
        <div className="space-y-0.5 border-t px-3 py-2 text-xs text-muted-foreground" data-review-triage-flags-not-checked>
          {noReport > 0 && (
            <div className="text-warning">
              {plural(noReport, "trial", "trials")} could not be checked at all (no trajectory, or one that could not be read).
            </div>
          )}
          {FLAG_KINDS.filter((kind) => byKind.get(kind)!.trials.length === 0 && byKind.get(kind)!.notChecked > 0).map((kind) => (
            <div key={kind} className="text-warning">
              {FLAG_DESCRIPTIONS[kind].title}: none found, and {plural(byKind.get(kind)!.notChecked, "trial", "trials")} could not be checked for it.
            </div>
          ))}
          {!anyNotChecked && complete && <div>Every finished trial could be checked for every kind.</div>}
        </div>
      )}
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
  const refs = useMemo(() => rows.map((row) => trialRef(jobName, row)), [rows, jobName]);

  // One read per trial through the shared reader, kept for the session; the
  // finish time is part of the key, so a later attempt of the same trial is
  // read again. Leaving the page stops what has not been read yet.
  const reads = useTrialReads(triageReader, refs, notFinished);
  // The flags need every trial's trajectory, passed ones included. Asked for
  // after the causes, so the groups above fill in first.
  const facts = useTrialReads(factsReader, refs, notFinished);

  const states: TriageState[] = rows.map((row, index) => {
    if (row.finished_at === null) return "no-verdict";
    const read = reads.states[index];
    if (read?.status === "done" && read.value) return read.value.state;
    return read?.status === "failed" ? "unreadable" : "pending";
  });
  const totals = triageTotals(states);

  const failed: FailedTrial[] = [];
  const noVerdict: { row: TrialSummary; reason: string }[] = [];
  const unreadable: { row: TrialSummary; reason: string; retry: () => void }[] = [];
  rows.forEach((row, index) => {
    const read = reads.states[index];
    const value = read?.status === "done" ? read.value : undefined;
    if (row.finished_at === null) noVerdict.push({ row, reason: "not finished" });
    else if (value?.state === "unsuccessful") {
      failed.push({
        name: row.name,
        task: row.task_name,
        agent: row.agent_name,
        model: row.model_name,
        signature: value.signature,
        reason: value.reason,
      });
    } else if (value?.state === "no-verdict") noVerdict.push({ row, reason: value.reason });
    else if (read?.status === "failed") {
      unreadable.push({ row, reason: read.error ?? "could not be read", retry: () => reads.retry(refs[index]) });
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
            Passed means a single reward of exactly 1. A trial is unsuccessful when it has an exception or a single reward of exactly
            0. Any other trial (no reward, a reward between 0 and 1, several named rewards) is given no verdict, as on its own page,
            and is not counted as failed. Each unsuccessful trial is grouped by the most specific cause on record: its exception
            type, else the verifier tests that failed, else the last command that failed.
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

        <FlagsAcrossJob jobName={jobName} rows={rows} states={facts.states} read={facts.read} total={facts.total} />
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
