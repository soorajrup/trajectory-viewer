// Review build: the lessons of the guide, and how each finds its place in the job that is open. Ours.
//
// A lesson says what a feature is for, the exact action to take, where to go
// to take it, and which `review:did` event shows it was taken. The same
// lessons run on the demo job and on a person's own job: the trials they name
// are picked from the job at hand (`useGuideContext`). When that job cannot
// support a lesson (it has no failing trial, say), the lesson says so and
// points to the demo instead of pretending.
//
// Trial names come from trial folders and are shown as text; anything put in
// an address is encoded.

import { useQuery } from "@tanstack/react-query";
import { useMemo, type ReactNode } from "react";
import { matchPath, useLocation, type To } from "react-router";
import { trialOutcome } from "@review/analysis";

import { API_BASE } from "~/lib/api";
import type { TrialSummary } from "~/lib/types";
import { getJobUrl, getTrialUrl } from "~/lib/urls";

import { ChapterOne } from "./chapter-one";
import type { ReviewDidDetail } from "./events";
import { helpTo, type HelpSection } from "./help-link";
import { useNotesHome } from "./notes-store";
import { factsReader, listTrials, notFinished, trialRef, useTrialReads, type TrialFacts } from "./trial-reader";

/** The demo job's name, as the launcher stages it (`trajectory-review --demo`). */
export const DEMO_JOB = "demo-made-up-trials";
export const DEMO_COMMAND = "trajectory-review --demo";

/** The demo's trials that lessons name. A launcher test checks that each one exists in the demo job. */
const DEMO = {
  failing: "fix-csv-totals__Fq3LmWd",
  passing: "fix-csv-totals__Hc7RpZa",
  flagged: "fix-csv-totals__Wm2XsYe",
  atLeast: "rotate-logs__Vg1MhTe",
  notRecorded: "rotate-logs__Rn6BfQa",
  noTrajectory: "rotate-logs__Jx5DcHu",
} as const;

/** True on a share server, where the app is served under /s/<id>/ and nothing is kept on disk. */
export const ON_SHARE = API_BASE.startsWith("/s/");

/** Trials whose trajectories the guide reads to find a flagged one, at most. */
const READ_LIMIT = 60;

export interface GuideContext {
  status: "loading" | "ready" | "failed";
  problem?: string;
  shared: boolean;
  /** The job the lessons use: the demo job when it is there, else the job on screen, else the first one. */
  job: string | null;
  isDemo: boolean;
  /** How many trials the job has (as far as they were listed). */
  trialCount: number;
  /** A trial that did not pass. */
  failing: TrialSummary | null;
  /** A passing trial of the failing trial's task. */
  passing: TrialSummary | null;
  /** A trial with at least one counted failed step, when one is known. */
  withFailures: TrialSummary | null;
  /** A trial with at least one flag, when one is known; `flagSearch` says how far the looking got. */
  flagged: TrialSummary | null;
  flagSearch: "found" | "reading" | "none" | "not-looked";
  /** How many trials were read for flags, and how many the job has. */
  flagsRead: number;
  /** A trial with a trajectory to try search, notes and play back on. */
  readable: TrialSummary | null;
  /** An agent name to filter by in the queue. */
  agent: string | null;
}

// Whether a trial passed is the library's call (the rule of the strip, the triage page and the queue), not one made here.
const outcomeOf = (row: TrialSummary) => trialOutcome({ reward: row.reward, exceptionType: row.error_type, verifierRan: row.reward !== null }).outcome;
const passed = (row: TrialSummary) => outcomeOf(row) === "passed";
const notPassed = (row: TrialSummary) => outcomeOf(row) === "unsuccessful";

function factsOf(state: { status: string; value?: TrialFacts } | undefined): Extract<TrialFacts, { kind: "ready" }> | null {
  return state?.status === "done" && state.value?.kind === "ready" ? state.value : null;
}

/**
 * What the lessons need to know about the job that is open. The list of
 * trials is asked for once; trajectories are read (through the shared reader,
 * a few at a time) only while `reading` is true, which is while the panel is open.
 */
export function useGuideContext(reading: boolean): GuideContext {
  const { pathname } = useLocation();
  const home = useNotesHome();
  const list = useQuery({
    queryKey: ["review-guide-trials"],
    queryFn: ({ signal }) => listTrials(null, signal, undefined, 5),
    staleTime: 60_000,
  });

  const rows = list.data?.rows;
  const onScreen = matchPath("/jobs/:jobName/*", pathname)?.params.jobName ?? null;
  const job = useMemo(() => {
    if (!rows) return null;
    const names = new Set(rows.map((row) => row.job_name).filter((name): name is string => !!name));
    const demo = home?.demoJob ?? DEMO_JOB;
    if (names.has(demo)) return demo;
    if (onScreen && names.has(onScreen)) return onScreen;
    return rows.find((row) => row.job_name)?.job_name ?? null;
  }, [rows, home?.demoJob, onScreen]);
  const isDemo = job !== null && job === (home?.demoJob ?? DEMO_JOB);

  const trials = useMemo(() => (rows && job ? rows.filter((row) => row.job_name === job) : []), [rows, job]);
  const toRead = useMemo(() => (job ? trials.slice(0, READ_LIMIT).map((row) => trialRef(job, row)) : []), [trials, job]);
  const skipAll = useMemo(() => (reading ? notFinished : () => true), [reading]);
  const reads = useTrialReads(factsReader, toRead, skipAll);

  return useMemo<GuideContext>(() => {
    const base = {
      shared: ON_SHARE,
      job,
      isDemo,
      trialCount: trials.length,
      failing: null,
      passing: null,
      withFailures: null,
      flagged: null,
      flagSearch: "not-looked" as const,
      flagsRead: 0,
      readable: null,
      agent: null,
    };
    if (list.isError) return { ...base, status: "failed", problem: list.error instanceof Error ? list.error.message : String(list.error) };
    if (!rows) return { ...base, status: "loading" };

    const named = (name: string) => trials.find((row) => row.name === name) ?? null;
    const facts = trials.slice(0, READ_LIMIT).map((_, at) => factsOf(reads.states[at]));
    const withFailuresAt = facts.findIndex((value, at) => value !== null && value.failures.availability !== "unavailable" && value.failures.count > 0 && notPassed(trials[at]));
    const anyFailuresAt = facts.findIndex((value) => value !== null && value.failures.availability !== "unavailable" && value.failures.count > 0);
    const flaggedAt = facts.findIndex((value) => (value?.flags?.flags.length ?? 0) > 0);
    const readableAt = facts.findIndex((value) => value !== null);

    // A trial that failed with a reward comes first: its strip has the most to read.
    const failing =
      (isDemo ? named(DEMO.failing) : null) ??
      (withFailuresAt >= 0 ? trials[withFailuresAt] : null) ??
      trials.find((row) => row.reward === 0 && !row.error_type) ??
      trials.find(notPassed) ??
      null;
    const passing =
      (isDemo ? named(DEMO.passing) : null) ?? (failing ? (trials.find((row) => row.task_name === failing.task_name && row.name !== failing.name && passed(row)) ?? null) : null);
    const flagged = (isDemo ? named(DEMO.flagged) : null) ?? (flaggedAt >= 0 ? trials[flaggedAt] : null);
    const finishedReads = reads.read;
    return {
      ...base,
      status: "ready",
      failing,
      passing,
      withFailures: (isDemo ? named(DEMO.failing) : null) ?? (withFailuresAt >= 0 ? trials[withFailuresAt] : anyFailuresAt >= 0 ? trials[anyFailuresAt] : null),
      flagged,
      flagSearch: flagged ? "found" : !reading ? "not-looked" : reads.complete ? "none" : "reading",
      flagsRead: finishedReads,
      readable: failing ?? (readableAt >= 0 ? trials[readableAt] : null) ?? trials[0] ?? null,
      agent: trials.find((row) => row.agent_name)?.agent_name ?? null,
    };
  }, [list.isError, list.error, rows, job, isDemo, trials, reads, reading]);
}

// --- what a lesson asks for -------------------------------------------------------

export interface LessonPlan {
  /** The actions to take, in order. */
  steps: ReactNode[];
  /** Where "Take me there" leads. Left out when there is nowhere to go (see `missing`). */
  go?: { to: To; label: string };
  /** Why the job that is open cannot support this lesson. The panel then offers the demo. */
  missing?: string;
  /** Said under the steps: what the labels mean, what to keep in mind. */
  notes?: ReactNode[];
  /** Commands to run in a terminal, each with a Copy button. */
  commands?: { command: string; about: string }[];
  /** Longer material shown under the steps (chapter one, for the first lesson). */
  body?: ReactNode;
  /** The help page's section on this. */
  help?: HelpSection;
}

export interface Lesson {
  id: string;
  title: string;
  /** One sentence on what the feature is for. */
  why: string;
  /** Only where the tool runs on this computer: hidden on a share. */
  localOnly?: boolean;
  /** Ticked by the person ("Done"), because the action happens outside the app. */
  byHand?: boolean;
  /** True for an event that shows the lesson's action was carried out. */
  ticks?: (event: ReviewDidDetail) => boolean;
  plan: (context: GuideContext) => LessonPlan;
}

const C = ({ children }: { children: ReactNode }) => <code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em]">{children}</code>;
const K = ({ children }: { children: ReactNode }) => (
  <kbd className="rounded-sm border bg-muted px-1 font-mono text-[0.85em]">{children}</kbd>
);

function detail(event: ReviewDidDetail): Record<string, unknown> {
  return event.detail && typeof event.detail === "object" ? (event.detail as Record<string, unknown>) : {};
}

function trialTo(job: string, trial: string, params?: Record<string, string>): To {
  const search = params ? `?${new URLSearchParams(params)}` : "";
  return { pathname: getTrialUrl(job, trial), search };
}

const jobTo = (job: string, page?: "review" | "triage"): To => ({ pathname: page ? `${getJobUrl(job)}/${page}` : getJobUrl(job) });

function noJob(): LessonPlan {
  return { steps: [], missing: "No job with trials is open." };
}

/** A trial to work on, or why there is none. */
function needs(trial: TrialSummary | null, context: GuideContext, missing: string): { job: string; trial: TrialSummary } | { plan: LessonPlan } {
  if (!context.job) return { plan: noJob() };
  if (!trial) return { plan: { steps: [], missing } };
  return { job: context.job, trial };
}

export const LESSONS: Lesson[] = [
  {
    id: "get-trials",
    title: "Get your trials",
    why: "A trial on Harbor Hub has to become files on this computer before it can be reviewed here.",
    localOnly: true,
    plan: (context) => ({
      steps: [
        <>Read the four steps below once. Each command has a Copy button.</>,
        context.isDemo ? (
          <>You are on the demo job, so there is nothing to download now. The last lesson comes back to this with a real trial.</>
        ) : (
          <>You already have a job open, so this lesson is done. Come back here when you want the next trial.</>
        ),
      ],
      body: <ChapterOne only={["find", "fetch", "manual", "own-runs"]} headingLevel={4} />,
      notes: [<>What lands on disk, what the app shows from each file, and the common problems are on the help page.</>],
      help: "get-trials",
    }),
  },
  {
    id: "strip",
    title: "Read the strip of a failed trial",
    why: "The strip at the top of a trial says in fixed words what happened: the call, the reward, how many failures, and which tests failed.",
    ticks: (event) =>
      event.name === "strip-link" || (event.name === "open-trial" && detail(event).stripLinks === 0 && detail(event).stripCase !== "passed" && detail(event).stripCase !== undefined),
    plan: (context) => {
      const found = needs(context.failing, context, "This job has no trial that failed or ended with an error, so there is no failed strip to read.");
      if ("plan" in found) return found.plan;
      return {
        steps: [
          <>
            Open the failing trial <C>{found.trial.name}</C>.
          </>,
          <>
            Read the coloured strip at the top of the page, above the steps: the call, the reward, the number of failures, and the failed tests by name. (Opened any other
            way, a failed trial starts at its first failed step. Scroll up to see the strip.)
          </>,
          <>
            Activate a link in the strip, such as <C>first failed step</C>. The page goes to that step.
          </>,
        ],
        // With a hash the page stays at the top, where the strip is; without one a failed trial opens at its first failed step.
        go: { to: { pathname: getTrialUrl(found.job, found.trial.name), hash: "#strip" }, label: `Open ${found.trial.name}` },
        notes: [
          <>Red means the trial did not pass. Green means it passed. Amber means the tool cannot tell where it failed, and says why. Grey means no pass or fail call is made.</>,
          <>A strip with no link has no failed step to go to. Opening such a trial counts for this lesson.</>,
        ],
        help: "strip",
      };
    },
  },
  {
    id: "failures",
    title: "Jump between failures",
    why: "Failure marks take you straight to the steps where a command failed, so you do not read the whole trial to find them.",
    ticks: (event) => event.name === "jump-failure",
    plan: (context) => {
      const found = needs(
        context.withFailures ?? context.failing,
        context,
        "This job has no trial with a failed step to jump to.",
      );
      if ("plan" in found) return found.plan;
      return {
        steps: [
          <>
            With <C>{found.trial.name}</C> open on its Trajectory tab, press <K>e</K>. The page jumps to the first failed step.
          </>,
          <>
            Press <K>e</K> again for the next one, and <K>Shift</K>+<K>e</K> to go back. The arrow buttons beside the count do the same.
          </>,
          <>The red ticks in the bar of steps are the same failures. Activate a tick to go to its step.</>,
        ],
        go: { to: trialTo(found.job, found.trial.name), label: `Open ${found.trial.name}` },
        notes: context.withFailures
          ? undefined
          : [<>If the count says "n/a" or "0 failed steps", this trial has nothing to jump to. Pick another, or try the demo.</>],
        help: "counts",
      };
    },
  },
  {
    id: "labels",
    title: 'What "at least", "n/a" and "likely benign" mean',
    why: "A count is only as good as what was recorded, so the tool says when a number is a lower bound or not known at all.",
    ticks: (event) => event.name === "help-open" && ["counts", "strip", "flags"].includes(String(detail(event).section)),
    plan: (context) => {
      if (!context.job) return noJob();
      return {
        steps: [
          <>
            Open the job's list of trials (its <C>Rollouts</C> tab) and find the <C>Failures</C> column. In a narrow window, scroll the list sideways.
          </>,
          context.isDemo ? (
            <>
              Compare three rows: <C>3</C> on <C>{DEMO.failing}</C> is exact. <C>1+</C> on <C>{DEMO.atLeast}</C> means at least 1: one of its commands has
              no recorded exit status. <C>n/a</C> on <C>{DEMO.notRecorded}</C> means not known: its agent records no exit status. <C>{DEMO.noTrajectory}</C> has no
              trajectory at all.
            </>
          ) : (
            <>
              A plain number is exact. A number with a plus, like <C>1+</C>, means at least that many. <C>n/a</C> means not known. None of these is ever shown as 0.
            </>
          ),
          <>
            Activate the <C>?</C> beside the column's name (or "What is this?" beside the count on a trial). The help page opens at the list of every label.
          </>,
        ],
        go: { to: jobTo(context.job), label: "Open the list of trials" },
        notes: [
          <>
            "Non-zero, likely benign" is a command that ended with status 1 but did not fail: <C>grep</C> that found nothing, for one. It is marked in grey and not counted.
            {context.isDemo ? (
              <>
                {" "}
                Step 5 of <C>{DEMO.failing}</C> is one.
              </>
            ) : null}
          </>,
        ],
        help: "counts",
      };
    },
  },
  {
    id: "search",
    title: "Search inside a trial",
    why: "Search finds a word in everything the trial recorded: messages, reasoning, commands and their output.",
    ticks: (event) => event.name === "search",
    plan: (context) => {
      const found = needs(context.readable, context, "This job has no trial with a trajectory to search.");
      if ("plan" in found) return found.plan;
      return {
        steps: [
          <>
            With <C>{found.trial.name}</C> open, press <K>/</K>. The search box takes the keys.
          </>,
          <>
            Type a word that is in the trial{context.isDemo ? <>, for example <C>pytest</C></> : <>, for example the name of a command</>}. Matches are counted beside the box and
            outlined in the bar of steps.
          </>,
          <>
            Press <K>Enter</K> to go to the next match, <K>Shift</K>+<K>Enter</K> for the one before, <K>Esc</K> to clear.
          </>,
        ],
        go: { to: trialTo(found.job, found.trial.name), label: `Open ${found.trial.name}` },
        notes: [<>Search needs two letters or more. It looks in what was recorded: output the agent's tools cut short is not there to find.</>],
        help: "keys",
      };
    },
  },
  {
    id: "files",
    title: "See the files a trial changed",
    why: "Files changed rebuilds what the agent created, edited and deleted, and says how sure the tool is of each change.",
    ticks: (event) => event.name === "open-files",
    plan: (context) => {
      const found = needs(context.readable, context, "This job has no trial with a trajectory to rebuild file changes from.");
      if ("plan" in found) return found.plan;
      return {
        steps: [
          <>
            Open the <C>Files changed</C> tab of <C>{found.trial.name}</C>.
          </>,
          <>
            Pick a file on the left. <C>A</C> is created, <C>M</C> is edited, <C>D</C> is deleted.
          </>,
          <>
            Read the label on each change. <C>exact</C>: the tool that made it reported success. <C>inferred</C>: read from the text of a shell command, such as{" "}
            <C>rm</C> or a redirect. <C>touched, content unknown</C>: the file was written, but what was written is not recorded.
          </>,
          <>
            Activate <C>step N</C> on a change to see it happen in the trajectory.
          </>,
        ],
        go: { to: trialTo(found.job, found.trial.name, { tab: "files" }), label: "Open Files changed" },
        notes: [<>Only what the trajectory records is listed. Files written by a program the agent ran (an install, a build) are not visible.</>],
        help: "files",
      };
    },
  },
  {
    id: "compare",
    title: "Compare a failing trial with a passing one",
    why: "Two trials of one task often start the same way. The comparison shows the first action where they part ways.",
    ticks: (event) => event.name === "compare-pick",
    plan: (context) => {
      if (!context.job) return noJob();
      if (!context.failing || !context.passing) {
        return { steps: [], missing: "This job has no failing trial and passing trial of the same task, so there is no pair to compare." };
      }
      return {
        steps: [
          <>
            On <C>{context.failing.name}</C>, activate <C>Compare with…</C> (on the right, above the steps).
          </>,
          <>
            Under "Pick a trial", choose the passing trial <C>{context.passing.name}</C>.
          </>,
          <>
            Read "They diverge at": the first action that differs. Above it are the actions both trials took; below it, what each did next.
          </>,
        ],
        go: { to: trialTo(context.job, context.failing.name), label: `Open ${context.failing.name}` },
        notes: [<>Actions are compared by what was typed. A command worded differently counts as a different action.</>],
        help: "compare",
      };
    },
  },
  {
    id: "cohort",
    title: "One trial against all passing trials",
    why: "Set against every passing trial of its task at once, a failing trial shows what the others usually did that it did not.",
    ticks: (event) => event.name === "cohort-open",
    plan: (context) => {
      if (!context.job) return noJob();
      if (!context.failing || !context.passing) {
        return { steps: [], missing: "This job has no failing trial whose task also has a passing trial, so there is nothing to set it against." };
      }
      return {
        steps: [
          <>
            Open the comparison page for <C>{context.failing.name}</C> with no second trial chosen. (It is the page "Compare with…" opens first; "Change" brings you back to
            it.)
          </>,
          <>Read "Where this trial usually parts ways", then "What most passing trials did that this one did not".</>,
          <>Each number says what it was counted over: how many passing trials were found, and how many could be read.</>,
        ],
        go: { to: { pathname: "/compare-trials", search: `?${new URLSearchParams({ a: `${context.job}/${context.failing.name}` })}` }, label: "Open the comparison" },
        notes: [<>These lists say what was typed, not what was achieved. They are places to start reading.</>],
        help: "compare",
      };
    },
  },
  {
    id: "flags",
    title: "Flags: places to look",
    why: "A flag marks a step a reviewer may want to read, such as a changed test file or a command run many times.",
    ticks: (event) => event.name === "flag-open",
    plan: (context) => {
      if (!context.job) return noJob();
      if (!context.flagged) {
        if (context.flagSearch === "reading" || context.flagSearch === "not-looked") {
          return {
            steps: [<>Looking for a trial with a flag: read {context.flagsRead} of this job's trials so far.</>],
            go: { to: { pathname: `${getJobUrl(context.job)}/review`, search: `?${new URLSearchParams({ q: "flag:any" })}` }, label: "List flagged trials in the queue" },
            help: "flags",
          };
        }
        return {
          steps: [],
          missing:
            context.trialCount > READ_LIMIT
              ? `None of the first ${READ_LIMIT} trials of this job has a flag. The query flag:any in the review queue looks at all of them.`
              : "None of this job's trials has a flag.",
          help: "flags",
        };
      }
      return {
        steps: [
          <>
            Open <C>{context.flagged.name}</C> and find the <C>Flags</C> row above the steps.
          </>,
          <>
            Activate a flag there{context.isDemo ? <>, for example <C>Changed a test file</C></> : null}. The page goes to the step it was raised on.
          </>,
          <>Read the step, then decide for yourself. "What do these mean?" says what each flag saw and why it may be nothing.</>,
        ],
        go: { to: trialTo(context.job, context.flagged.name), label: `Open ${context.flagged.name}` },
        notes: [
          <>A flag is a prompt to look, not a finding. Ordinary work raises every one of them too: an agent that writes its own test file, or re-runs the tests after each edit.</>,
          <>A trial that could not be checked says "not checked". It is never shown as having no flags.</>,
        ],
        help: "flags",
      };
    },
  },
  {
    id: "notes",
    title: "Write a note on a step",
    why: "Notes keep what you saw, on the step where you saw it, so a second look or a second reviewer starts from there.",
    ticks: (event) => event.name === "note-add",
    plan: (context) => {
      const found = needs(context.flagged ?? context.readable, context, "This job has no trial with steps to write a note on.");
      if ("plan" in found) return found.plan;
      return {
        steps: [
          <>
            On any step of <C>{found.trial.name}</C>, activate <C>Add note</C>.
          </>,
          <>Type what you see. Pick a label if one fits.</>,
          <>
            Activate <C>Save note</C> (or press <K>Ctrl</K>+<K>Enter</K>). The step gets a cap in the bar of steps, and "Notes (1)" lists it.
          </>,
        ],
        go: { to: trialTo(found.job, found.trial.name), label: `Open ${found.trial.name}` },
        notes: [
          context.shared ? (
            <>On a shared page there is no notes folder. Notes stay in this browser; export them to keep them.</>
          ) : (
            <>Notes are saved on this computer in the notes folder, never in the trial folder. The line at the bottom of the page says where.</>
          ),
        ],
        help: "notes",
      };
    },
  },
  {
    id: "verdict",
    title: "Give a trial your verdict",
    why: "Your verdict is your own call on a trial, kept apart from its reward: a pass can be a wrong pass, and a fail can be the task's fault.",
    ticks: (event) => event.name === "verdict-set",
    plan: (context) => {
      const found = needs(context.flagged ?? context.failing ?? context.readable, context, "This job has no trial to give a verdict.");
      if ("plan" in found) return found.plan;
      return {
        steps: [
          <>
            On <C>{found.trial.name}</C>, press <K>v</K>. The verdict list at the bottom of the page takes the keys.
          </>,
          <>Choose the verdict that fits. Add a reason in one line if you like.</>,
        ],
        go: { to: trialTo(found.job, found.trial.name), label: `Open ${found.trial.name}` },
        notes: [<>The verdict bar is on every tab, and on a trial with no trajectory too. "Saved" beside it means it is on disk.</>],
        help: "notes",
      };
    },
  },
  {
    id: "queue",
    title: "The review queue and a query",
    why: "The queue lists every trial with its failures, flags and your verdict, and a query narrows it to the trials you mean to read.",
    ticks: (event) =>
      event.name === "query-run" && Array.isArray(detail(event).kinds) && (detail(event).kinds as unknown[]).some((kind) => kind === "flag" || kind === "agent"),
    plan: (context) => {
      if (!context.job) return noJob();
      return {
        steps: [
          <>
            Open the review queue. Press <K>/</K> and type <C>pass:false</C>. The list keeps the trials that did not pass.
          </>,
          <>
            Add a second term after a space: <C>flag:any</C>
            {context.agent ? (
              <>
                {" "}
                or <C>agent:{context.agent}</C>
              </>
            ) : null}
            . Terms are joined with "and". This lesson is done when a query with a flag or agent term has run.
          </>,
          <>
            Press <K>Esc</K> to leave the box, then <K>j</K> and <K>k</K> to move and <K>Enter</K> to open a trial. "Next unreviewed" goes to the next trial with no verdict.
          </>,
        ],
        go: { to: jobTo(context.job, "review"), label: "Open the review queue" },
        notes: [<>A trial the query cannot decide (a value is not recorded, or is still being read) is listed apart. It is never counted as a match and never dropped.</>],
        help: "queue",
      };
    },
  },
  {
    id: "triage",
    title: "Triage a job",
    why: "Triage groups a job's unsuccessful trials by cause, so a few trials of each group can stand for the rest.",
    ticks: (event) => event.name === "triage-open",
    plan: (context) => {
      if (!context.job) return noJob();
      return {
        steps: [
          <>
            Open the job and activate <C>Triage failures</C>.
          </>,
          <>Read the groups, largest first. Each is named by its cause: the error type, else the tests that failed, else the last command that failed.</>,
          <>Open a trial from a group. It opens at its failure.</>,
        ],
        go: { to: jobTo(context.job, "triage"), label: "Open Triage" },
        notes: [<>A trial with no reward and no error gets no verdict there and is not counted as failed. A trial that could not be read is listed apart.</>],
        help: "triage",
      };
    },
  },
  {
    id: "playback",
    title: "Play a trial back",
    why: "Play back steps through a trial like a recording, at the pace it ran, so you see the order things happened in.",
    ticks: (event) => event.name === "playback-start",
    plan: (context) => {
      const found = needs(context.readable, context, "This job has no trial with steps to play back.");
      if ("plan" in found) return found.plan;
      return {
        steps: [
          <>
            With <C>{found.trial.name}</C> open on its Trajectory tab, press <K>p</K>. Play back starts at the current step.
          </>,
          <>
            <K>p</K> pauses and plays. <K>[</K> and <K>]</K> go one step back and forward. The speed buttons change the pace.
          </>,
        ],
        go: { to: trialTo(found.job, found.trial.name), label: `Open ${found.trial.name}` },
        help: "playback",
      };
    },
  },
  {
    id: "step-link",
    title: "Copy a link to a step",
    why: "A link to a step lets you point someone, or yourself later, at the exact place in a trial.",
    ticks: (event) => event.name === "step-link-copy",
    plan: (context) => {
      const found = needs(context.readable, context, "This job has no trial with steps to link to.");
      if ("plan" in found) return found.plan;
      return {
        steps: [
          <>
            On any step of <C>{found.trial.name}</C>, activate <C>Copy link</C>.
          </>,
          <>Paste the link in the address bar of a new tab. The trial opens at that step.</>,
        ],
        go: { to: trialTo(found.job, found.trial.name), label: `Open ${found.trial.name}` },
        notes: [
          context.shared ? (
            <>The link works for anyone who can open this share.</>
          ) : (
            <>The link names this computer and this run of the tool, so it works for you while the tool runs. To send a trial to someone else, share it (a later lesson).</>
          ),
        ],
        help: "playback",
      };
    },
  },
  {
    id: "export",
    title: "Export your verdicts",
    why: "The export is the queue as a file: one line per trial with its result, failures, flags and your verdict, for a spreadsheet or a script.",
    ticks: (event) => event.name === "verdicts-export",
    plan: (context) => {
      if (!context.job) return noJob();
      return {
        steps: [
          <>
            Open the review queue and wait until it says every trial is read.
          </>,
          <>
            Under <C>Export verdicts</C>, activate <C>JSONL</C> or <C>CSV</C>. The browser saves the file.
          </>,
        ],
        go: { to: jobTo(context.job, "review"), label: "Open the review queue" },
        notes: [<>The file holds the trials of the query on screen. A count that is only a lower bound is written as "at least"; a value that is not known is left empty, never 0.</>],
        help: "queue",
      };
    },
  },
  {
    id: "share",
    title: "Share a job",
    why: "Sharing uploads one trial or one job to a share server and gives you a link someone else can open.",
    localOnly: true,
    byHand: true,
    plan: () => ({
      steps: [
        <>You need the address of a share server and an API key for it. No public share server is run yet: ask whoever runs yours.</>,
        <>Run the two commands below in a terminal. The second scans the folder for likely secrets, shows what it will send, and asks you to type "share".</>,
        <>When you have shared something (or decided not to), activate Done.</>,
      ],
      commands: [
        { command: "trajectory-review login --server <URL>", about: "Sign in once. The key is kept in a file only you can read." },
        { command: "trajectory-review share <folder> --visibility private", about: "Upload one trial folder or one job folder, and print its link." },
      ],
      notes: [
        <>What leaves this computer: the files of the folder you name, as they are, and nothing else. Your notes are not sent unless you add them with <C>--notes</C>.</>,
        <>
          Who can open the link: <C>private</C>, only you, signed in. <C>unlisted</C>, anyone who has the link. <C>public</C>, anyone, and it is listed on the server.
        </>,
      ],
      help: "sharing",
    }),
  },
  {
    id: "scripting",
    title: "The same results in a terminal",
    why: "Six commands print what the app shows, for a script or a quick look without opening the app.",
    localOnly: true,
    byHand: true,
    plan: () => ({
      steps: [
        <>Run one of the commands below on a folder of trials. They need Node.js 18 or newer; the app does not.</>,
        <>
          Add <C>--json</C> for one JSON document a script can read. A value that is not known is <C>null</C>, never 0.
        </>,
        <>When you have run one, activate Done.</>,
      ],
      commands: [
        { command: "trajectory-review failures <folder> --json", about: "Where each trial failed." },
        { command: "trajectory-review flags <folder>", about: "The flags of each trial." },
        { command: "trajectory-review triage <job folder>", about: "The job's unsuccessful trials by cause." },
      ],
      notes: [<>The commands run the same analysis as the app, so a command and the page for a trial say the same thing. The other three are files, diff and search.</>],
      help: "commands",
    }),
  },
  {
    id: "fetch-next",
    title: "Fetch your next job from Harbor Hub",
    why: "You have seen every feature on one job. The next step is your own trials.",
    localOnly: true,
    byHand: true,
    plan: () => ({
      steps: [
        <>Open a trial or a job on Harbor Hub and copy the address of its page.</>,
        <>Stop this tool with Ctrl+C in its terminal, then run the command below with that address. It downloads the files and opens them here.</>,
        <>Your progress in this guide is kept. When the new job is open, activate Done.</>,
      ],
      commands: [
        { command: "trajectory-review fetch <address>", about: "One trial, from its page's address." },
        { command: "trajectory-review fetch <address> --job", about: "The whole job the address belongs to." },
      ],
      notes: [<>Private trials need a sign-in first: add <C>--login</C> once.</>],
      help: "get-trials",
    }),
  },
];

/** The lessons that apply where the app is running: a share hides those that need the tool on this computer. */
export function lessonsFor(shared: boolean): Lesson[] {
  return shared ? LESSONS.filter((lesson) => !lesson.localOnly) : LESSONS;
}

export { helpTo };
