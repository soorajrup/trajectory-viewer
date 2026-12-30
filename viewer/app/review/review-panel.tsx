// Review build: the strip, the failure controls, search, play back, notes and the minimap above a trajectory. Ours.

import { NextIcon, PauseIcon, PlayIcon, PreviousIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { PLAYBACK_SPEEDS, type Mark } from "@review/analysis";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Kbd } from "~/components/ui/kbd";
import { cn } from "~/lib/utils";

import { did } from "./events";
import { FlagsRow, StepFlagChips, flagTickText, worstSeverity } from "./integrity";
import { NotesMenu, StepNotes } from "./notes";
import type { TrialReview } from "./use-review";
import { nameStepInAddress, stepLink, type Playback, type ReviewView } from "./use-review-view";

const STRIP_TONE: Record<string, string> = {
  "failed-with-failures": "border-destructive/30 bg-destructive/10",
  "failed-no-failures": "border-destructive/30 bg-destructive/10",
  "exception-before-verifier": "border-destructive/30 bg-destructive/10",
  "exception-with-verifier": "border-destructive/30 bg-destructive/10",
  unavailable: "border-warning/30 bg-warning/10",
  passed: "border-success/30 bg-success/10",
  "no-verdict": "border-border bg-muted",
};

function worst(marks: Mark[] | undefined): "failure" | "warning" | "benign" | null {
  if (!marks?.length) return null;
  if (marks.some((mark) => mark.kind === "failed-command" || mark.kind === "error" || mark.kind === "exception")) {
    return "failure";
  }
  if (marks.some((mark) => mark.kind === "warning")) return "warning";
  return "benign";
}

function isTyping(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element) return false;
  if (element.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName)) return true;
  // Inside an open panel or dialog (the notes panel, for one) keys belong to it.
  return typeof element.closest === "function" && element.closest('[role="dialog"], [data-review-note-form]') !== null;
}

export function ReviewPanel({
  review,
  view,
  stepIds,
  onOpenVerifier,
  compareHref,
}: {
  /** Where "Compare with…" leads; hidden when not given. */
  compareHref?: string;
  review: TrialReview;
  view: ReviewView;
  stepIds: readonly number[];
  onOpenVerifier?: () => void;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  // Keys work only while this trajectory is on screen (its tab may be hidden).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey) return;
      // On many keyboards a bracket is typed with Alt or AltGr held, so those are let through for brackets only.
      const bracket = event.key === "[" || event.key === "]";
      if ((event.ctrlKey || event.altKey) && !(bracket && event.altKey)) return;
      if (rootRef.current?.offsetParent === null) return;
      if (isTyping(event.target)) return;
      if (event.key === "/") {
        event.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      } else if (event.key === "e" || event.key === "E") {
        if (!view.failureStepIds.length) return;
        event.preventDefault();
        view.nextFailure(event.shiftKey ? -1 : 1);
        did("jump-failure", { by: "key" });
      } else if (event.key === "p" && !event.shiftKey) {
        if (!view.playback.total) return;
        event.preventDefault();
        view.playback.toggle();
      } else if (bracket) {
        if (!view.playback.total) return;
        event.preventDefault();
        view.playback.stepBy(event.key === "]" ? 1 : -1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [view]);

  if (review.status === "loading") {
    return (
      <div ref={rootRef} className="mb-4 rounded-md border px-3 py-2 text-sm text-muted-foreground">
        Reading the trajectory…
      </div>
    );
  }
  if (review.status === "error") {
    return (
      <div ref={rootRef} className="mb-4 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm">
        <span className="font-medium">Review data not available.</span>{" "}
        <span className="text-muted-foreground">The trajectory could not be read: {review.error}</span>
      </div>
    );
  }
  if (review.status !== "ready" || !review.strip || !review.failures) {
    return <div ref={rootRef} />;
  }

  const { strip, failures } = review;
  const unavailable = failures.availability === "unavailable";
  const partial = failures.availability === "partial";
  const failureTotal = view.failureStepIds.length;
  const benign = failures.marks.filter((mark) => mark.kind === "benign-nonzero").length;
  const warnings = failures.marks.filter((mark) => mark.kind === "warning").length;

  return (
    <div ref={rootRef} className="mb-4 space-y-3" data-review-panel>
      <div className={cn("rounded-md border px-3 py-2.5 text-sm", STRIP_TONE[strip.case])} data-review-strip={strip.case}>
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <span className="font-medium">{strip.headline}</span>
          {strip.links.map((link) => (
            <button
              key={`${link.label}-${link.stepId}`}
              type="button"
              className="underline underline-offset-2 hover:text-foreground"
              onClick={() => {
                view.jump(link.stepId);
                did("strip-link", { stepId: link.stepId });
              }}
            >
              {link.label}
            </button>
          ))}
          {strip.verifierLink && onOpenVerifier && (
            <button type="button" className="underline underline-offset-2" onClick={onOpenVerifier}>
              Open the Verifier tab
            </button>
          )}
        </div>
        {strip.lines.filter((line) => !strip.verifierExcerpt.includes(line)).map((line, index) => (
          <div key={index} className="mt-1 text-muted-foreground">
            {line}
          </div>
        ))}
        {strip.verifierExcerpt.length > 0 && (
          <pre className="mt-2 max-h-28 overflow-auto rounded border bg-background/60 px-2 py-1.5 font-mono text-xs text-muted-foreground">
            {strip.verifierExcerpt.join("\n")}
          </pre>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
        <div className="flex items-center gap-2">
          {unavailable ? (
            <span className="text-warning" title={failures.source}>
              Failure marks: n/a
            </span>
          ) : (
            <>
              <span
                className={failureTotal ? "text-destructive" : "text-muted-foreground"}
                title={partial ? `Exit status is recorded for ${failures.commandsWithStatus} of ${failures.commandCount} commands.` : undefined}
                data-review-count={partial ? "partial" : "complete"}
              >
                {partial ? "at least " : ""}
                {failureTotal} failed {failureTotal === 1 ? "step" : "steps"}
                {partial ? ` (status recorded for ${failures.commandsWithStatus} of ${failures.commandCount} commands)` : ""}
              </span>
              {warnings > 0 && <span className="text-warning">{warnings} truncated</span>}
              {benign > 0 && (
                <span className="text-muted-foreground" title="Exit status 1 from grep, rg, diff, test, [ or cmp. Not counted as a failure.">
                  {benign} non-zero, likely benign
                </span>
              )}
            </>
          )}
          {failureTotal > 0 && (
            <span className="flex items-center gap-1">
              <Button type="button" variant="secondary" size="sm" className="h-6 px-2" onClick={() => { view.nextFailure(-1); did("jump-failure", { by: "button" }); }} aria-label="Previous failure">
                ↑
              </Button>
              <Button type="button" variant="secondary" size="sm" className="h-6 px-2" onClick={() => { view.nextFailure(1); did("jump-failure", { by: "button" }); }} aria-label="Next failure">
                ↓
              </Button>
              <Kbd>e</Kbd>
            </span>
          )}
        </div>

        {view.canCollapse && (
          <label className="flex items-center gap-1.5 text-muted-foreground">
            <input
              type="checkbox"
              checked={view.collapsed}
              onChange={(event) => view.setCollapsed(event.target.checked)}
            />
            Collapse steps without marks
          </label>
        )}

        <div className="ml-auto flex items-center gap-2">
          {compareHref && (
            <Button asChild variant="secondary" size="sm" className="h-7">
              <Link to={compareHref} data-review-compare-link>Compare with…</Link>
            </Button>
          )}
          <Input
            ref={searchRef}
            value={view.query}
            onChange={(event) => view.setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                view.nextHit(event.shiftKey ? -1 : 1);
              } else if (event.key === "Escape") {
                view.setQuery("");
                event.currentTarget.blur();
              }
            }}
            placeholder="Search this trial"
            aria-label="Search this trial"
            className="h-7 w-56 text-sm"
          />
          <Kbd>/</Kbd>
          {view.query.trim().length >= 2 && (
            <span className="whitespace-nowrap text-muted-foreground" data-review-hits>
              {view.hitCount} {view.hitCount === 1 ? "match" : "matches"} in {view.hitStepIds.length}{" "}
              {view.hitStepIds.length === 1 ? "step" : "steps"}
            </span>
          )}
        </div>
      </div>

      <FlagsRow review={review} view={view} />

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
        <PlaybackControls playback={view.playback} currentStepId={view.currentStepId} />
        <div className="ml-auto">
          <NotesMenu view={view} />
        </div>
      </div>

      {/* Room above the ticks for the cap that marks a step with a note, and below for the dot that marks a flagged one. */}
      <div className="flex h-7 w-full items-stretch gap-px py-2" role="list" aria-label="Steps, with failure marks, flags and notes" data-review-minimap>
        {stepIds.map((stepId) => {
          const level = worst(view.marksByStep.get(stepId) as Mark[] | undefined);
          const hit = view.hitsByStep.has(stepId);
          const noteCount = view.notes.byStep.get(stepId)?.length ?? 0;
          const flags = view.flagsByStep.get(stepId);
          const flagged = flags ? worstSeverity(flags) : null;
          const current = view.currentStepId === stepId;
          const playhead = current && view.playback.on;
          return (
            <button
              key={stepId}
              type="button"
              role="listitem"
              title={`Step ${stepId}${level === "failure" ? ": failure" : level === "warning" ? ": output truncated" : level === "benign" ? ": non-zero exit, likely benign" : ""}${flagTickText(flags)}${hit ? " (search match)" : ""}${noteCount ? ` (${noteCount} ${noteCount === 1 ? "note" : "notes"})` : ""}${playhead ? " (play back is here)" : ""}`}
              onClick={() => view.jump(stepId)}
              data-review-tick={stepId}
              data-review-noted={noteCount > 0 ? noteCount : undefined}
              data-review-flagged={flagged ?? undefined}
              data-review-playhead={playhead ? "" : undefined}
              className={cn(
                "relative min-w-[2px] flex-1 rounded-[1px] bg-accent hover:bg-foreground/40",
                level === "failure" && "bg-destructive",
                level === "warning" && "bg-warning",
                level === "benign" && "bg-muted-foreground/50",
                hit && "outline outline-1 outline-foreground",
                current && "ring-1 ring-foreground",
                playhead && "z-10 -my-1 ring-2",
                // A step with a note carries a cap above its tick, as wide as the tick and never thinner than a dot.
                noteCount > 0 &&
                  "before:absolute before:-top-2 before:left-1/2 before:h-1 before:w-full before:min-w-1.5 before:-translate-x-1/2 before:rounded-full before:bg-foreground before:content-['']",
                // A flagged step carries a small diamond under its tick, in the tone of its flag: a different
                // shape and place from a failure (the tick itself) and from a note (the cap above).
                flagged &&
                  "after:absolute after:-bottom-2 after:left-1/2 after:size-1.5 after:-translate-x-1/2 after:rotate-45 after:content-['']",
                flagged === "high" && "after:bg-destructive",
                flagged === "medium" && "after:bg-warning",
                flagged === "info" && "after:bg-muted-foreground",
              )}
            />
          );
        })}
      </div>

      <div className="text-xs text-muted-foreground">
        Marks from: {failures.source}
        {review.readFrom ? ` · read from the ${review.readFrom}` : ""}
        {review.v2Problem ? ` (this trial also has a v2.0 file, but ${review.v2Problem})` : ""}
      </div>
    </div>
  );
}

const MARK_LABEL: Record<Mark["kind"], string> = {
  "failed-command": "failed command",
  error: "tool error",
  warning: "output truncated",
  "benign-nonzero": "non-zero exit",
  exception: "trial ended here",
};

const MARK_TONE: Record<Mark["kind"], string> = {
  "failed-command": "border-destructive/30 bg-destructive/10 text-destructive",
  error: "border-destructive/30 bg-destructive/10 text-destructive",
  exception: "border-destructive/30 bg-destructive/10 text-destructive",
  warning: "border-warning/30 bg-warning/10 text-warning",
  "benign-nonzero": "border-border bg-muted text-muted-foreground",
};

/** What the review adds to a step's header row: mark chips, search snippets, and the step's notes. */
export function StepMarks({ stepId, view }: { stepId: number; view: ReviewView | undefined }) {
  if (!view) return null;
  return (
    <>
      <StepMarkChips stepId={stepId} view={view} />
      <StepFlagChips stepId={stepId} view={view} />
      <StepNotes stepId={stepId} view={view} />
      <CopyStepLink stepId={stepId} />
    </>
  );
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // No clipboard access (a page not served over a secure connection, or permission refused): try the older way.
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const copied = document.execCommand("copy");
    area.remove();
    return copied;
  } catch {
    return false;
  }
}

/** "Copy link": the address that opens this trial at this step. */
function CopyStepLink({ stepId }: { stepId: number }) {
  const [said, setSaid] = useState<"copied" | "failed" | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="h-6 px-2 text-xs text-muted-foreground"
      title={said === "failed" ? "The browser did not allow copying. The address bar now holds the link to this step." : `Copy a link that opens this trial at step ${stepId}`}
      onClick={async () => {
        const copied = await copyText(stepLink(stepId));
        // Either way the address bar names this step, so it can be copied from there.
        nameStepInAddress(stepId);
        setSaid(copied ? "copied" : "failed");
        if (copied) did("step-link-copy", { stepId });
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setSaid(null), 2500);
      }}
      data-review-copy-link={stepId}
    >
      {said === "copied" ? "Link copied" : said === "failed" ? "Not copied: link is in the address bar" : "Copy link"}
    </Button>
  );
}

function StepMarkChips({ stepId, view }: { stepId: number; view: ReviewView }) {
  const marks = view.marksByStep.get(stepId);
  const hits = view.hitsByStep.get(stepId);
  if (!marks?.length && !hits?.length) return null;
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      {marks?.map((mark, index) => (
        <span
          key={index}
          title={mark.detail}
          className={cn("rounded border px-1.5 font-mono text-xs", MARK_TONE[mark.kind])}
          data-review-mark={mark.kind}
        >
          {MARK_LABEL[mark.kind]}
          {mark.detail ? `: ${mark.detail.length > 60 ? mark.detail.slice(0, 60) + "…" : mark.detail}` : ""}
        </span>
      ))}
      {hits?.slice(0, 2).map((hit, index) => (
        <span key={`hit-${index}`} className="rounded border border-foreground/30 px-1.5 font-mono text-xs" data-review-hit>
          {hit.field}: {hit.snippet}
        </span>
      ))}
      {hits && hits.length > 2 && <span className="text-xs text-muted-foreground">+{hits.length - 2} more</span>}
    </span>
  );
}

/** One row standing in for a run of steps that have no marks. */
export function CollapsedRun({ stepIds, view }: { stepIds: number[]; view: ReviewView }) {
  return (
    <button
      type="button"
      onClick={() => view.reveal(stepIds)}
      className="my-1 flex w-full items-center gap-2 rounded-md border border-dashed px-3 py-1.5 text-left text-sm text-muted-foreground hover:bg-muted"
      data-review-collapsed={stepIds.length}
    >
      {stepIds.length} steps without marks (steps {stepIds[0]}–{stepIds[stepIds.length - 1]}). Show
    </button>
  );
}

/** Play, pause and step through the trial; closed until it is first used. */
function PlaybackControls({ playback, currentStepId }: { playback: Playback; currentStepId: number | null }) {
  if (!playback.total) return null;
  if (!playback.on) {
    return (
      <span className="flex items-center gap-1.5">
        <Button type="button" variant="secondary" size="sm" className="h-7" onClick={playback.play} data-review-playback="closed">
          <HugeiconsIcon icon={PlayIcon} strokeWidth={2} className="size-3.5" aria-hidden="true" />
          Play back
        </Button>
        <Kbd>p</Kbd>
      </span>
    );
  }
  const atStep = playback.position >= 0;
  const numbered = currentStepId === playback.position + 1;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2" data-review-playback={playback.playing ? "playing" : "paused"}>
      <span className="flex items-center gap-1">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="h-7 px-2"
          onClick={() => playback.stepBy(-1)}
          disabled={playback.position <= 0}
          aria-label="Previous step"
          title="Previous step ( [ )"
        >
          <HugeiconsIcon icon={PreviousIcon} strokeWidth={2} className="size-3.5" aria-hidden="true" />
        </Button>
        <Button type="button" size="sm" className="h-7 w-[5.25rem]" onClick={playback.toggle} title={playback.playing ? "Pause ( p )" : "Play ( p )"}>
          <HugeiconsIcon icon={playback.playing ? PauseIcon : PlayIcon} strokeWidth={2} className="size-3.5" aria-hidden="true" />
          {playback.playing ? "Pause" : "Play"}
        </Button>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="h-7 px-2"
          onClick={() => playback.stepBy(1)}
          disabled={playback.position >= playback.total - 1}
          aria-label="Next step"
          title="Next step ( ] )"
        >
          <HugeiconsIcon icon={NextIcon} strokeWidth={2} className="size-3.5" aria-hidden="true" />
        </Button>
      </span>
      <span className="whitespace-nowrap font-mono text-xs tabular-nums text-muted-foreground" data-review-playback-position>
        {atStep
          ? numbered
            ? `step ${currentStepId} of ${playback.total}`
            : `step ${currentStepId} (${playback.position + 1} of ${playback.total})`
          : `${playback.total} steps`}
      </span>
      <span className="flex items-center gap-0.5" role="group" aria-label="Speed">
        {PLAYBACK_SPEEDS.map((speed) => (
          <button
            key={speed}
            type="button"
            aria-pressed={playback.speed === speed}
            onClick={() => playback.setSpeed(speed)}
            className={cn(
              "h-6 rounded px-1.5 font-mono text-xs",
              playback.speed === speed ? "bg-foreground text-background" : "text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
          >
            {speed}x
          </button>
        ))}
      </span>
      <span className="flex items-center gap-1 text-xs text-muted-foreground">
        <Kbd>p</Kbd>
        <Kbd>[</Kbd>
        <Kbd>]</Kbd>
      </span>
      <button
        type="button"
        className="text-sm text-muted-foreground underline underline-offset-2 hover:text-foreground disabled:no-underline disabled:opacity-50"
        onClick={playback.restart}
        disabled={playback.position === 0}
      >
        From the first step
      </button>
      <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-muted-foreground" onClick={playback.stop}>
        Stop
      </Button>
    </div>
  );
}
