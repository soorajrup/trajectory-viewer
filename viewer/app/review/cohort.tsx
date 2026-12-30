// Review build: one trial against the passing trials of its task. Ours.
//
// Shown on the comparison page while the second trial is still to be picked.
// The passing trials are found through the trial list (reward exactly 1, no
// error), read through the shared reader, and compared by the library's
// `compareAgainst`. Every number says what it was counted over: how many
// passing trials were found, how many of those were compared, how many could
// be read. Command text and paths come from trials and are shown as text.

import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { Link } from "react-router";
import { DEFAULT_COHORT_SHARE, compareAgainst, type TrialModel } from "@review/analysis";

import type { TrialSummary } from "~/lib/types";
import { getTrialUrl } from "~/lib/urls";

import { did } from "./events";
import { listTrials, modelReader, trialRef, useTrialReads, type TrialRef } from "./trial-reader";
import { STEP_PARAM } from "./use-review-view";

/** Most passing trials compared with: the most recent ones. */
export const COHORT_CAP = 30;
/** Divergence steps listed. */
const STEPS_SHOWN = 5;

/** Pages of 100 trials read when listing a task's trials: 1,000 trials at most. */
const TASK_PAGES = 10;

/**
 * Other trials of a task, from every job the tool can see. Shared with the
 * partner list below it. `cutShort` is true when the task has more trials
 * than were listed, so whoever shows the list can say it is not all of them.
 */
export function useTaskTrials(taskName: string) {
  return useQuery({
    queryKey: ["review-partners", taskName],
    // The server returns at most 100 rows a page; read every page, up to 1,000 trials.
    queryFn: ({ signal }) => listTrials(null, signal, { tasks: [taskName] }, TASK_PAGES),
  });
}

/** Said wherever a list of a task's trials stopped before the end. */
export function CutShortNote({ listed, total, className }: { listed: number; total: number; className?: string }) {
  return (
    <span className={className ?? "text-warning"} data-review-task-cut-short>
      Only the first {listed.toLocaleString()} of this task's {total > listed ? `${total.toLocaleString()} ` : ""}trials were listed. The rest are not looked at
      here.
    </span>
  );
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function stepHref(job: string, trial: string, stepId: number): string {
  return `${getTrialUrl(job, trial)}?${STEP_PARAM}=${stepId}`;
}

export function AgainstPassing({
  subject,
  taskName,
  model,
  modelProblem,
}: {
  subject: { job: string; trial: string };
  taskName: string;
  /** The subject's trajectory, once read. */
  model: TrialModel | undefined;
  /** Why the subject has no model, when it has none. */
  modelProblem: string | null;
}) {
  const list = useTaskTrials(taskName);

  // The passing trials of the task, other than this one, most recent first.
  const passing = useMemo(() => {
    const rows = (list.data?.rows ?? []).filter(
      (row: TrialSummary) =>
        row.task_name === taskName &&
        row.job_name !== undefined &&
        !(row.job_name === subject.job && row.name === subject.trial) &&
        row.reward === 1 &&
        !row.error_type &&
        row.finished_at !== null,
    );
    return rows.sort((a, b) => Date.parse(b.finished_at ?? "") - Date.parse(a.finished_at ?? ""));
  }, [list.data, taskName, subject.job, subject.trial]);
  const compared = useMemo(() => passing.slice(0, COHORT_CAP), [passing]);
  const refs = useMemo<TrialRef[]>(() => compared.map((row) => trialRef(row.job_name as string, row)), [compared]);
  const reads = useTrialReads(modelReader, refs);

  const others = useMemo(() => {
    const out: { id: string; trial: TrialModel; ref: TrialRef }[] = [];
    refs.forEach((ref, at) => {
      const state = reads.states[at];
      if (state?.status === "done" && state.value) out.push({ id: `${ref.job}/${ref.name}`, trial: state.value, ref });
    });
    return out;
  }, [refs, reads.states]);
  const notRead = reads.read - others.length;
  // Reads that failed outright (the tool did not answer, a file could not be fetched): these can be tried again.
  const failedReads = useMemo(() => {
    const out: { ref: TrialRef; error: string }[] = [];
    refs.forEach((ref, at) => {
      const state = reads.states[at];
      if (state?.status === "failed") out.push({ ref, error: state.error ?? "could not be read" });
    });
    return out;
  }, [refs, reads.states]);
  const comparison = useMemo(() => (model && others.length > 0 ? compareAgainst(model, others) : null), [model, others]);
  const refById = useMemo(() => new Map(others.map((other) => [other.id, other.ref])), [others]);

  const shown = comparison !== null && reads.complete;
  useEffect(() => {
    if (shown) did("cohort-open", { trial: `${subject.job}/${subject.trial}`, others: others.length });
    // Once per comparison that finished, not per render.
  }, [shown, subject.job, subject.trial]);

  const found = passing.length;
  const heading = (
    <div className="font-medium" data-review-cohort-heading>
      Against the {found === 1 ? "1 passing trial" : `${found} passing trials`} of this task
    </div>
  );

  if (list.isLoading) {
    return (
      <section className="mb-6 rounded-md border px-3 py-2.5 text-sm text-muted-foreground" data-review-cohort="listing">
        Looking for passing trials of this task…
      </section>
    );
  }
  if (list.isError) return null; // The partner list below says the list could not be loaded.

  if (found === 0) {
    return (
      <section className="mb-6 rounded-md border px-3 py-2.5 text-sm" data-review-cohort="none">
        {heading}
        <div className="mt-1 text-muted-foreground">
          No other trial of <span className="font-mono">{taskName}</span> with a reward of exactly 1 and no error was found in the folder this
          tool was started on, so there is nothing to compare this trial against.
          {list.data?.cutShort && (
            <>
              {" "}
              <CutShortNote listed={list.data.rows.length} total={list.data.total} />
            </>
          )}
        </div>
      </section>
    );
  }

  const identical = comparison ? comparison.others.filter((other) => other.identical).length : 0;
  const prefixOf = comparison ? comparison.others.filter((other) => !other.identical && other.subjectDivergenceStepId === undefined).length : 0;
  const share = Math.round(DEFAULT_COHORT_SHARE * 100);
  const withActions = comparison ? others.length - comparison.othersWithoutActions : 0;

  return (
    <section className="mb-6 rounded-md border text-sm" data-review-cohort={reads.complete ? "complete" : "reading"}>
      <div className="space-y-1 border-b px-3 py-2.5">
        {heading}
        <div className="text-muted-foreground" data-review-cohort-read>
          {reads.complete ? (
            <>
              Read {others.length} of the {plural(found, "passing trial", "passing trials")} found
              {notRead > 0 ? ` (${notRead} of those compared ${notRead === 1 ? "has" : "have"} no trajectory or could not be read)` : ""}.
            </>
          ) : (
            <>
              Reading passing trials: read {reads.read} of {reads.total}. What is below is not complete yet.
            </>
          )}
          {found > compared.length && (
            <>
              {" "}
              <span className="text-warning" data-review-cohort-capped>
                Only the {COHORT_CAP} most recent of the {found} are compared.
              </span>
            </>
          )}
          {list.data?.cutShort && (
            <>
              {" "}
              <CutShortNote listed={list.data.rows.length} total={list.data.total} />
            </>
          )}
        </div>
        {failedReads.length > 0 && (
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-warning" role="status" data-review-cohort-failed={failedReads.length}>
            <span>
              Could not be read: {failedReads.map(({ ref, error }) => `${ref.name} (${error})`).join("; ")}. What is below leaves{" "}
              {failedReads.length === 1 ? "it" : "them"} out.
            </span>
            <button
              type="button"
              className="rounded-sm underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => {
                did("read-retry");
                for (const { ref } of failedReads) reads.retry(ref);
              }}
              data-review-read-retry
            >
              Retry
            </button>
          </div>
        )}
        <div className="text-xs text-muted-foreground" data-review-cohort-caveat>
          Passing means a reward of exactly 1 and no error. Actions are compared by what was typed: a command worded differently counts
          as a different action, so <span className="font-mono">pytest -q</span> in the others and{" "}
          <span className="font-mono">python -m pytest -q</span> here is listed as missing here although the same tests ran. These lists say
          what was typed, not what was achieved.
        </div>
      </div>

      {!model ? (
        <div className="px-3 py-2.5 text-warning">{modelProblem ?? "This trial's trajectory is being read…"}</div>
      ) : !comparison ? (
        <div className="px-3 py-2.5 text-muted-foreground">
          {reads.complete ? "None of the passing trials could be read, so there is nothing to compare against." : "Nothing to show yet."}
        </div>
      ) : (
        <div className="divide-y">
          <div className="space-y-1.5 px-3 py-2.5" data-review-cohort-diverge>
            <div className="font-medium">Where this trial usually parts ways</div>
            {comparison.divergenceSteps.length === 0 ? (
              <div className="text-muted-foreground">It does not part ways with any of them at a step of its own.</div>
            ) : (
              <div className="space-y-1">
                {comparison.divergenceSteps.slice(0, STEPS_SHOWN).map((entry) => (
                  <Link
                    key={entry.stepId}
                    to={stepHref(subject.job, subject.trial, entry.stepId)}
                    className="flex items-baseline gap-3 rounded-md border px-2 py-1.5 hover:bg-muted"
                    title={`Open this trial at step ${entry.stepId}`}
                    data-review-cohort-step={entry.stepId}
                  >
                    <span className="font-mono">step {entry.stepId}</span>
                    <span className="text-muted-foreground">
                      the first difference from {entry.count} of the {others.length} read
                    </span>
                  </Link>
                ))}
                {comparison.divergenceSteps.length > STEPS_SHOWN && (
                  <div className="text-xs text-muted-foreground">
                    and {plural(comparison.divergenceSteps.length - STEPS_SHOWN, "other step", "other steps")}, each the first difference from
                    fewer of them
                  </div>
                )}
              </div>
            )}
            {(identical > 0 || prefixOf > 0) && (
              <div className="text-xs text-muted-foreground">
                {identical > 0 ? `${plural(identical, "passing trial", "passing trials")} took exactly the same actions as this one. ` : ""}
                {prefixOf > 0 ? `${plural(prefixOf, "passing trial", "passing trials")} took the same actions and then went on after this one stopped.` : ""}
              </div>
            )}
          </div>

          <div className="space-y-1.5 px-3 py-2.5" data-review-cohort-missing>
            <div className="font-medium">What most passing trials did that this one did not</div>
            <div className="text-xs text-muted-foreground">
              Actions in at least {share}% of the {withActions} read that have any actions
              {comparison.othersWithoutActions > 0 ? ` (${comparison.othersWithoutActions} have none and are left out)` : ""}.
            </div>
            {comparison.commonInOthersMissingHere.length === 0 ? (
              <div className="text-muted-foreground">Nothing that widely shared is missing here.</div>
            ) : (
              <div className="space-y-0.5">
                {comparison.commonInOthersMissingHere.map((entry) => {
                  const example = refById.get(entry.example.id);
                  const row = (
                    <>
                      <span className="min-w-0 flex-1 truncate font-mono text-xs">{entry.label}</span>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        in {entry.count} of {withActions}
                      </span>
                    </>
                  );
                  return example ? (
                    <Link
                      key={entry.key}
                      to={stepHref(example.job, example.name, entry.example.stepId)}
                      className="flex items-baseline gap-3 rounded-md px-2 py-1 hover:bg-muted"
                      title={`Open ${example.name} at step ${entry.example.stepId}, where it does this`}
                    >
                      {row}
                    </Link>
                  ) : (
                    <div key={entry.key} className="flex items-baseline gap-3 px-2 py-1">
                      {row}
                    </div>
                  );
                })}
              </div>
            )}
            {comparison.commonInOthersMissingHereCut > 0 && (
              <div className="text-xs text-warning" data-review-cohort-cut>
                {plural(comparison.commonInOthersMissingHereCut, "more action is", "more actions are")} not shown: the list stops at{" "}
                {comparison.commonInOthersMissingHere.length}.
              </div>
            )}
          </div>

          <div className="space-y-1.5 px-3 py-2.5" data-review-cohort-only>
            <div className="font-medium">What only this trial did</div>
            <div className="text-xs text-muted-foreground">Actions none of the {withActions} has, at the step this trial first takes them.</div>
            {comparison.onlyHere.length === 0 ? (
              <div className="text-muted-foreground">Every action of this trial is also taken by at least one of them.</div>
            ) : (
              <div className="space-y-0.5">
                {comparison.onlyHere.map((entry) => (
                  <Link
                    key={entry.key}
                    to={stepHref(subject.job, subject.trial, entry.stepId)}
                    className="flex items-baseline gap-3 rounded-md px-2 py-1 hover:bg-muted"
                    title={`Open this trial at step ${entry.stepId}`}
                  >
                    <span className="w-14 shrink-0 font-mono text-xs text-muted-foreground">step {entry.stepId}</span>
                    <span className="min-w-0 flex-1 truncate font-mono text-xs">{entry.label}</span>
                    {entry.count > 1 && <span className="shrink-0 text-xs text-muted-foreground">{entry.count} times</span>}
                  </Link>
                ))}
              </div>
            )}
            {comparison.onlyHereCut > 0 && (
              <div className="text-xs text-warning" data-review-cohort-cut>
                {plural(comparison.onlyHereCut, "more action is", "more actions are")} not shown: the list stops at {comparison.onlyHere.length}.
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
