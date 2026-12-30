// Review build: two trials of one task, lined up action by action. Ours.
//
// Address: /compare-trials?a=<job>/<trial>&b=<job>/<trial>. With only `a`, the
// page sets the trial against the passing trials of its task (cohort.tsx) and
// lists other trials of the same task to pick the partner from.

import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { Link, useSearchParams } from "react-router";
import { alignTrials, type ActionRef, type Alignment } from "@review/analysis";

import { PageHeader, PageTitle } from "~/components/page-header";
import { fetchTrajectory, fetchTrial } from "~/lib/api";
import type { TrialResult, TrialSummary } from "~/lib/types";
import { getTrialUrl } from "~/lib/urls";
import { cn } from "~/lib/utils";

import { AgainstPassing, CutShortNote, useTaskTrials } from "./cohort";
import { did } from "./events";
import { PRODUCT_NAME } from "./flags";
import { useTrialReview, type TrialReview } from "./use-review";
import { STEP_PARAM } from "./use-review-view";

export function meta() {
  return [{ title: `Compare trials · ${PRODUCT_NAME}` }];
}

interface TrialRef {
  job: string;
  trial: string;
}

function parseRef(value: string | null): TrialRef | null {
  if (!value) return null;
  const cut = value.lastIndexOf("/");
  if (cut <= 0 || cut === value.length - 1) return null;
  return { job: value.slice(0, cut), trial: value.slice(cut + 1) };
}

const refText = (ref: TrialRef) => `${ref.job}/${ref.trial}`;

interface Side {
  ref: TrialRef | null;
  trial: TrialResult | undefined;
  review: TrialReview;
  loading: boolean;
  error: string | null;
  tokens: number | null;
  cost: number | null;
}

function useSide(ref: TrialRef | null): Side {
  const enabled = ref !== null;
  const job = ref?.job ?? "";
  const name = ref?.trial ?? "";
  const trial = useQuery({
    queryKey: ["trial", job, name],
    queryFn: () => fetchTrial(job, name),
    enabled,
    retry: false,
  });
  const trajectory = useQuery({
    queryKey: ["trajectory", job, name, null],
    queryFn: () => fetchTrajectory(job, name, null),
    enabled,
  });
  const review = useTrialReview({
    jobName: job,
    trialName: name,
    step: null,
    trajectory: enabled ? trajectory.data : null,
    trial: trial.data,
    enabled: enabled && !trajectory.isLoading && !trial.isLoading,
  });
  const totals = trajectory.data?.final_metrics;
  const tokens =
    totals && (totals.total_prompt_tokens !== null || totals.total_completion_tokens !== null)
      ? (totals.total_prompt_tokens ?? 0) + (totals.total_completion_tokens ?? 0)
      : null;
  return {
    ref,
    trial: trial.data,
    review,
    loading: enabled && (trial.isLoading || trajectory.isLoading || review.status === "loading"),
    error: trial.isError ? `Trial not found: ${ref ? refText(ref) : ""}` : null,
    tokens,
    cost: totals?.total_cost_usd ?? null,
  };
}

function reward(trial: TrialResult | undefined): string {
  const rewards = trial?.verifier_result?.rewards;
  if (!rewards) return trial?.exception_info ? trial.exception_info.exception_type : "none";
  const keys = Object.keys(rewards);
  if (keys.length === 1) return String(rewards[keys[0]]);
  return keys.map((key) => `${key} ${rewards[key]}`).join(", ");
}

/** A failure count as it may honestly be stated: exact, "at least", or not known. */
function failureText(review: TrialReview): string {
  const failures = review.failures;
  if (!failures || failures.availability === "unavailable") return "n/a";
  return failures.availability === "partial" ? `${failures.failureCount}+` : String(failures.failureCount);
}

function duration(trial: TrialResult | undefined): string {
  if (!trial?.started_at || !trial.finished_at) return "n/a";
  const seconds = Math.max(0, Math.round((Date.parse(trial.finished_at) - Date.parse(trial.started_at)) / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

function agentLabel(trial: TrialResult | undefined): string {
  if (!trial) return "";
  const model = trial.agent_info.model_info?.name;
  return model ? `${trial.agent_info.name} · ${model}` : trial.agent_info.name;
}

function Delta({ label, a, b }: { label: string; a: string; b: string }) {
  return (
    <span className="whitespace-nowrap text-muted-foreground">
      {label} <span className="text-foreground">{a}</span> vs <span className="text-foreground">{b}</span>
    </span>
  );
}

function ActionRow({
  item,
  side,
  tone,
  note,
}: {
  item: ActionRef | undefined;
  side: TrialRef;
  tone: "same" | "diverge" | "tail";
  note?: string;
}) {
  if (!item) {
    return <div className="rounded-md border border-dashed px-2 py-1.5 text-sm text-muted-foreground">(no more actions)</div>;
  }
  return (
    <Link
      to={`${getTrialUrl(side.job, side.trial)}?${STEP_PARAM}=${item.stepId}`}
      className={cn(
        "flex items-baseline gap-2 rounded-md border px-2 py-1.5 text-sm hover:bg-muted",
        tone === "same" && "border-transparent text-muted-foreground",
        tone === "diverge" && "border-destructive/30 bg-destructive/10",
        tone === "tail" && "border-transparent",
      )}
      title={`Open step ${item.stepId}`}
    >
      <span className="w-10 shrink-0 font-mono text-xs text-muted-foreground">{item.stepId}</span>
      <span className="min-w-0 flex-1 truncate font-mono text-xs">{item.label}</span>
      {note && <span className="shrink-0 rounded border px-1.5 font-mono text-xs text-muted-foreground">{note}</span>}
    </Link>
  );
}

function AlignmentView({ alignment, a, b }: { alignment: Alignment; a: Side; b: Side }) {
  const crossA = new Map(alignment.crossLinks.map((link) => [link.a.actionId, link.b]));
  const crossB = new Map(alignment.crossLinks.map((link) => [link.b.actionId, link.a]));
  const refA = a.ref!;
  const refB = b.ref!;
  const diverged = alignment.divergence !== undefined;

  return (
    <div className="space-y-4" data-review-compare>
      <div className="rounded-md border px-3 py-2.5 text-sm" data-review-divergence={diverged ? "yes" : "no"}>
        {alignment.emptyPrefix ? (
          <span className="font-medium">These trials differ from the first action.</span>
        ) : diverged ? (
          <span>
            <span className="font-medium">
              Same first {alignment.matched.length} {alignment.matched.length === 1 ? "action" : "actions"}, then they diverge
            </span>{" "}
            at step {alignment.divergence?.a?.stepId ?? "end"} (left) and step {alignment.divergence?.b?.stepId ?? "end"} (right).
          </span>
        ) : (
          <span className="font-medium">These trials took the same {alignment.matched.length} actions from start to end.</span>
        )}
        <div className="mt-1 text-muted-foreground">
          Actions are matched by kind and target: a command's text, a file's path, or for any other tool its name and
          arguments. After the divergence nothing is lined up; a chip marks an action that also appears on the other side.
        </div>
      </div>

      {alignment.matched.length > 0 && (
        <details open={alignment.matched.length <= 12}>
          <summary className="cursor-pointer text-sm text-muted-foreground">
            {alignment.matched.length} matching {alignment.matched.length === 1 ? "action" : "actions"}
          </summary>
          <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-0.5">
            {alignment.matched.map((pair, index) => (
              <div key={index} className="contents">
                <ActionRow item={pair.a} side={refA} tone="same" note={pair.sameFileDifferentContent ? "same file, different content" : undefined} />
                <ActionRow item={pair.b} side={refB} tone="same" note={pair.sameFileDifferentContent ? "same file, different content" : undefined} />
              </div>
            ))}
          </div>
        </details>
      )}

      {diverged && (
        <div className="grid grid-cols-2 gap-x-4">
          <div className="space-y-0.5" data-review-tail="a">
            {alignment.tailA.length === 0 && <ActionRow item={undefined} side={refA} tone="tail" />}
            {alignment.tailA.map((item, index) => {
              const other = crossA.get(item.actionId);
              return (
                <ActionRow
                  key={item.actionId}
                  item={item}
                  side={refA}
                  tone={index === 0 ? "diverge" : "tail"}
                  note={other ? `also at step ${other.stepId} on the right` : undefined}
                />
              );
            })}
          </div>
          <div className="space-y-0.5" data-review-tail="b">
            {alignment.tailB.length === 0 && <ActionRow item={undefined} side={refB} tone="tail" />}
            {alignment.tailB.map((item, index) => {
              const other = crossB.get(item.actionId);
              return (
                <ActionRow
                  key={item.actionId}
                  item={item}
                  side={refB}
                  tone={index === 0 ? "diverge" : "tail"}
                  note={other ? `also at step ${other.stepId} on the left` : undefined}
                />
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function PartnerPicker({ a, taskName }: { a: TrialRef; taskName: string }) {
  const list = useTaskTrials(taskName);
  const rows = (list.data?.rows ?? []).filter(
    (row: TrialSummary) => !(row.job_name === a.job && row.name === a.trial) && row.task_name === taskName,
  );

  if (list.isLoading) return <div className="text-sm text-muted-foreground">Looking for other trials of this task…</div>;
  if (list.isError) {
    return (
      <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-sm">
        The list of trials could not be loaded: {String(list.error)}
      </div>
    );
  }
  if (!rows.length) {
    return (
      <div className="rounded-md border px-3 py-6 text-center text-sm text-muted-foreground">
        No other trial of <span className="font-mono">{taskName}</span> was found in the folder this tool was started on.
        To compare across jobs, start it on the folder that holds both jobs.
      </div>
    );
  }
  return (
    <div className="space-y-1" data-review-partners>
      <div className="mb-2 text-sm text-muted-foreground">
        Pick a trial of <span className="font-mono">{taskName}</span> to compare with.
        {list.data?.cutShort && (
          <>
            {" "}
            <CutShortNote listed={list.data.rows.length} total={list.data.total} />
          </>
        )}
      </div>
      {rows.map((row) => (
        <Link
          key={`${row.job_name}/${row.name}`}
          to={`/compare-trials?a=${encodeURIComponent(refText(a))}&b=${encodeURIComponent(`${row.job_name}/${row.name}`)}`}
          className="flex flex-wrap items-baseline gap-x-4 rounded-md border px-3 py-2 text-sm hover:bg-muted"
        >
          <span className="font-mono">{row.name}</span>
          <span className="text-muted-foreground">{row.job_name}</span>
          <span className="text-muted-foreground">
            {row.agent_name}
            {row.model_name ? ` · ${row.model_name}` : ""}
          </span>
          <span className={cn("ml-auto font-mono", row.error_type && "text-destructive")}>
            {row.error_type ?? (row.reward === null ? "no reward" : `reward ${row.reward}`)}
          </span>
        </Link>
      ))}
    </div>
  );
}

function SideHeader({ side }: { side: Side }) {
  if (!side.ref) return null;
  return (
    <div className="min-w-0">
      <Link to={getTrialUrl(side.ref.job, side.ref.trial)} className="block truncate font-mono text-sm underline-offset-2 hover:underline">
        {side.ref.trial}
      </Link>
      <div className="truncate text-xs text-muted-foreground">
        {side.ref.job}
        {side.trial ? ` · ${agentLabel(side.trial)}` : ""}
      </div>
    </div>
  );
}

export default function CompareTrials() {
  const [params] = useSearchParams();
  const refA = parseRef(params.get("a"));
  const refB = parseRef(params.get("b"));
  const a = useSide(refA);
  const b = useSide(refB);

  const sameTask = a.trial && b.trial ? a.trial.task_name === b.trial.task_name : null;
  const modelA = a.review.model;
  const modelB = b.review.model;
  const alignment = useMemo(
    () => (modelA && modelB && sameTask ? alignTrials(modelA, modelB) : null),
    [modelA, modelB, sameTask],
  );

  // Said once per address: the page opened with one trial, or a comparison of two was shown.
  const keyA = refA ? refText(refA) : null;
  const keyB = refB ? refText(refB) : null;
  useEffect(() => {
    if (keyA && !keyB) did("compare-open", { a: keyA });
  }, [keyA, keyB]);
  const compared = alignment !== null;
  useEffect(() => {
    if (compared && keyA && keyB) did("compare-pick", { a: keyA, b: keyB });
  }, [compared, keyA, keyB]);

  let body: React.ReactNode;
  if (!refA) {
    body = (
      <div className="rounded-md border px-3 py-6 text-center text-sm text-muted-foreground">
        Open a trial and choose "Compare with…" to start a comparison.
      </div>
    );
  } else if (a.error || b.error) {
    body = <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-sm">{a.error ?? b.error}</div>;
  } else if (!refB) {
    body = a.trial ? (
      <>
        <AgainstPassing
          subject={refA}
          taskName={a.trial.task_name}
          model={a.review.model}
          modelProblem={
            a.loading
              ? null
              : a.review.status === "error"
              ? `This trial's trajectory could not be read (${a.review.error}), so it cannot be set against the passing trials.`
              : a.review.status === "none"
                ? "This trial has no trajectory file, so it cannot be set against the passing trials."
                : null
          }
        />
        <PartnerPicker a={refA} taskName={a.trial.task_name} />
      </>
    ) : (
      <div className="text-sm text-muted-foreground">Loading…</div>
    );
  } else if (a.loading || b.loading) {
    body = <div className="text-sm text-muted-foreground">Reading both trajectories…</div>;
  } else if (sameTask === false) {
    body = (
      <div className="rounded-md border border-warning/30 bg-warning/10 px-3 py-2.5 text-sm" data-review-compare-refused>
        These are trials of different tasks (<span className="font-mono">{a.trial?.task_name}</span> and{" "}
        <span className="font-mono">{b.trial?.task_name}</span>). Only trials of the same task are compared.
      </div>
    );
  } else if (!alignment) {
    const missing = [a, b].filter((side) => side.review.status !== "ready");
    body = (
      <div className="rounded-md border border-warning/30 bg-warning/10 px-3 py-2.5 text-sm">
        {missing
          .map((side) =>
            side.review.status === "error"
              ? `${side.ref?.trial}: the trajectory could not be read (${side.review.error}).`
              : `${side.ref?.trial} has no trajectory file.`,
          )
          .join(" ")}{" "}
        Both trials need a readable trajectory to be compared.
      </div>
    );
  } else {
    body = (
      <>
        <div className="mb-4 flex flex-wrap gap-x-6 gap-y-1 rounded-md border px-3 py-2.5 text-sm">
          <Delta label="Reward" a={reward(a.trial)} b={reward(b.trial)} />
          <Delta label="Steps" a={String(modelA!.steps.length)} b={String(modelB!.steps.length)} />
          <Delta label="Failures" a={failureText(a.review)} b={failureText(b.review)} />
          <Delta label="Time" a={duration(a.trial)} b={duration(b.trial)} />
          <Delta label="Tokens" a={a.tokens === null ? "n/a" : a.tokens.toLocaleString()} b={b.tokens === null ? "n/a" : b.tokens.toLocaleString()} />
          <Delta label="Cost" a={a.cost === null ? "n/a" : `$${a.cost.toFixed(2)}`} b={b.cost === null ? "n/a" : `$${b.cost.toFixed(2)}`} />
        </div>
        <AlignmentView alignment={alignment} a={a} b={b} />
      </>
    );
  }

  return (
    <div className="pb-10">
      <PageHeader>
        <PageTitle>Compare trials</PageTitle>
        {a.trial && <div className="mt-1 font-mono text-sm text-muted-foreground">{a.trial.task_name}</div>}
      </PageHeader>
      <div className="px-4">
        {refA && (
          <div className="mb-4 grid grid-cols-2 gap-x-4">
            <SideHeader side={a} />
            {refB ? (
              <div className="flex min-w-0 items-start justify-between gap-3">
                <SideHeader side={b} />
                <Link to={`/compare-trials?a=${encodeURIComponent(refText(refA))}`} className="shrink-0 text-sm underline underline-offset-2">
                  Change
                </Link>
              </div>
            ) : (
              <div className="text-sm text-muted-foreground">Second trial not chosen yet</div>
            )}
          </div>
        )}
        {body}
      </div>
    </div>
  );
}
