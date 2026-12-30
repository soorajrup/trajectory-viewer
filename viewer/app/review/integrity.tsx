// Review build: flags on a trial, as shown in the review panel, on steps and in lists. Ours.
//
// A flag is a place for a reviewer to look, raised from a recorded action by
// the library's integrity rules. It is never worded as a finding: every label
// says what was asked for, and the help says why each one may be nothing.
// Evidence text comes from the trial and is shown as plain text.

import {
  FLAG_DESCRIPTIONS,
  FLAG_KINDS,
  type FlagKind,
  type FlagSeverity,
  type IntegrityFlag,
  type IntegrityReport,
} from "@review/analysis";

import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import { cn } from "~/lib/utils";

import { did } from "./events";
import { HelpLink } from "./help-link";
import type { TrialReview } from "./use-review";
import type { ReviewView } from "./use-review-view";

export const SEVERITY_ORDER: readonly FlagSeverity[] = ["high", "medium", "info"];

/** Dashed, so a flag is never mistaken for a failure mark (which is solid). */
export const FLAG_TONE: Record<FlagSeverity, string> = {
  high: "border-dashed border-destructive/50 text-destructive",
  medium: "border-dashed border-warning/60 text-warning",
  info: "border-dashed border-border text-muted-foreground",
};

export const FLAG_TEXT_TONE: Record<FlagSeverity, string> = {
  high: "text-destructive",
  medium: "text-warning",
  info: "text-muted-foreground",
};

export const SEVERITY_WORDS: Record<FlagSeverity, string> = {
  high: "worth a look first",
  medium: "worth a look",
  info: "for information",
};

export function worstSeverity(flags: readonly IntegrityFlag[]): FlagSeverity | null {
  for (const severity of SEVERITY_ORDER) if (flags.some((flag) => flag.severity === severity)) return severity;
  return null;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The kinds a trial could not be checked for, grouped by the reason. */
export function notCheckedGroups(report: IntegrityReport): { kinds: FlagKind[]; reason: string }[] {
  const groups: { kinds: FlagKind[]; reason: string }[] = [];
  for (const entry of report.notChecked) {
    const group = groups.find((item) => item.reason === entry.reason);
    if (group) group.kinds.push(entry.kind);
    else groups.push({ kinds: [entry.kind], reason: entry.reason });
  }
  return groups;
}

export function notCheckedText(report: IntegrityReport): string {
  return notCheckedGroups(report)
    .map((group) => `${group.kinds.map((kind) => FLAG_DESCRIPTIONS[kind].title.toLowerCase()).join(", ")} (${group.reason})`)
    .join("; ");
}

/** What a flag says when pointed at: what was asked for, how it went, and why it may be nothing. */
function flagTitle(flag: IntegrityFlag): string {
  const about = FLAG_DESCRIPTIONS[flag.kind];
  const outcome =
    flag.outcome === "failed" ? " The action is recorded as failed." : flag.outcome === "not-recorded" ? " Whether it worked is not recorded." : "";
  const times = flag.count ? ` ${flag.count} times, up to step ${flag.lastStepId ?? flag.stepId}.` : "";
  return `${about.title} (${SEVERITY_WORDS[flag.severity]}): ${flag.evidence}.${times}${outcome}\n\n${about.meaning}\n\nWhy it may be nothing: ${about.caveat}`;
}

/** "What do these mean?": every kind, what it means and why it may be nothing. */
export function FlagsHelp({ className }: { className?: string }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" className={cn("text-muted-foreground underline underline-offset-2 hover:text-foreground", className)} data-review-flags-help>
          What do these mean?
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="max-h-[70vh] w-[34rem] max-w-[calc(100vw-2rem)] space-y-3 overflow-auto text-sm"
        data-review-flags-help-panel
        onEscapeKeyDown={(event) => event.stopPropagation()}
      >
        <div>
          <div className="font-medium">Flags are places to look, not findings</div>
          <div className="text-muted-foreground">
            Each flag comes from a recorded command or file action. Ordinary work raises every one of them too, so read the step before
            drawing a conclusion. What a program does once it runs leaves no trace here and is not flagged.
          </div>
        </div>
        {FLAG_KINDS.map((kind) => {
          const about = FLAG_DESCRIPTIONS[kind];
          return (
            <div key={kind} data-review-flag-help={kind}>
              <div className="flex items-baseline gap-2">
                <span className="font-medium">{about.title}</span>
                <span className="font-mono text-xs text-muted-foreground">flag:{kind}</span>
              </div>
              <div>{about.meaning}</div>
              <div className="text-muted-foreground">Why it may be nothing: {about.caveat}</div>
            </div>
          );
        })}
        <div className="text-xs text-muted-foreground">
          Tone: red is worth a look first, amber is worth a look, grey is for information. The tone says where to start, not what was
          found.
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** The "Flags" row of the review panel: each kind found, with its count; a click goes to its step. */
export function FlagsRow({ review, view }: { review: TrialReview; view: ReviewView }) {
  const report = review.flags;
  if (!report) {
    return (
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm" data-review-flags="unknown">
        <span className="font-medium">Flags</span>
        <span className="text-warning">
          not checked{review.flagsProblem ? `: the check stopped with an error (${review.flagsProblem})` : ""}
        </span>
      </div>
    );
  }
  const kinds = FLAG_KINDS.filter((kind) => report.summary[kind] > 0);
  const unchecked = notCheckedGroups(report);

  const open = (kind: FlagKind) => {
    const steps = report.flags.filter((flag) => flag.kind === kind).map((flag) => flag.stepId);
    if (!steps.length) return;
    // The next step of this kind after the current one; round to the first.
    const after = view.currentStepId === null ? -1 : steps.indexOf(view.currentStepId);
    const stepId = steps[(after + 1) % steps.length];
    view.jump(stepId);
    did("flag-open", { kind, stepId });
  };

  return (
    <div
      className="flex flex-wrap items-baseline gap-x-3 gap-y-1.5 text-sm"
      data-review-flags={kinds.length ? "flagged" : unchecked.length ? "partly-checked" : "none"}
    >
      <span className="font-medium">Flags</span>
      {kinds.map((kind) => {
        const ofKind = report.flags.filter((flag) => flag.kind === kind);
        const severity = worstSeverity(ofKind) ?? "info";
        const about = FLAG_DESCRIPTIONS[kind];
        return (
          <button
            key={kind}
            type="button"
            onClick={() => open(kind)}
            title={`${about.meaning}\n\nWhy it may be nothing: ${about.caveat}\n\nGo to ${ofKind.length === 1 ? `step ${ofKind[0].stepId}` : "the next step with this flag"}.`}
            className={cn("rounded border px-1.5 text-xs hover:bg-muted", FLAG_TONE[severity])}
            data-review-flag-kind={kind}
            data-review-flag-count={ofKind.length}
            data-review-flag-severity={severity}
          >
            <span aria-hidden="true" className="mr-1">⚑</span>
            {about.title}
            <span className="font-mono"> ×{ofKind.length}</span>
          </button>
        );
      })}
      {kinds.length === 0 && unchecked.length === 0 && (
        <span className="text-muted-foreground" data-review-no-flags>
          No flags
        </span>
      )}
      {kinds.length === 0 && unchecked.length > 0 && <span className="text-muted-foreground">None found in what could be checked</span>}
      {kinds.length > 0 && <span className="text-xs text-muted-foreground">Places to look; each may be ordinary work.</span>}
      <FlagsHelp className="text-xs" />
      <HelpLink section="flags" about="flags" />
      {unchecked.map((group) => (
        <span key={group.reason} className="basis-full text-xs text-warning" data-review-flags-not-checked>
          This trial could not be checked for: {group.kinds.map((kind) => FLAG_DESCRIPTIONS[kind].title.toLowerCase()).join(", ")} (
          {group.reason}).
        </span>
      ))}
    </div>
  );
}

/** Flag chips on a step's header row. */
export function StepFlagChips({ stepId, view }: { stepId: number; view: ReviewView }) {
  const flags = view.flagsByStep.get(stepId);
  if (!flags?.length) return null;
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      {flags.map((flag, index) => (
        <span
          key={index}
          title={flagTitle(flag)}
          className={cn("max-w-full truncate rounded border px-1.5 text-xs", FLAG_TONE[flag.severity])}
          data-review-flag={flag.kind}
          data-review-flag-severity={flag.severity}
        >
          <span aria-hidden="true" className="mr-1">⚑</span>
          {FLAG_DESCRIPTIONS[flag.kind].title.toLowerCase()}
          {flag.count ? ` (${flag.count} times)` : ""}
          <span className="font-mono">: {flag.evidence.length > 60 ? `${flag.evidence.slice(0, 60)}…` : flag.evidence}</span>
        </span>
      ))}
    </span>
  );
}

/** Words for a minimap tick's tooltip. */
export function flagTickText(flags: readonly IntegrityFlag[] | undefined): string {
  if (!flags?.length) return "";
  const titles = [...new Set(flags.map((flag) => FLAG_DESCRIPTIONS[flag.kind].title.toLowerCase()))];
  return ` (${plural(flags.length, "flag", "flags")}: ${titles.join(", ")})`;
}

/** A flag count as a list may honestly state it. */
export type FlagCount =
  /** Every kind was checked. */
  | { kind: "count"; flags: number; severity: FlagSeverity | null; kinds: FlagKind[] }
  /** Some kinds could not be checked: the count is of what could be. */
  | { kind: "partial"; flags: number; severity: FlagSeverity | null; kinds: FlagKind[]; notChecked: string }
  /** Nothing was found and most kinds could not be checked: no count is honest. */
  | { kind: "not-checked"; why: string };

export function flagCount(report: IntegrityReport | undefined, problem?: string): FlagCount {
  if (!report) return { kind: "not-checked", why: problem ? `The check stopped with an error (${problem}).` : "The trial's actions could not be read." };
  const kinds = FLAG_KINDS.filter((kind) => report.summary[kind] > 0);
  const severity = worstSeverity(report.flags);
  if (report.notChecked.length === 0) return { kind: "count", flags: report.flags.length, severity, kinds };
  const notChecked = notCheckedText(report);
  if (report.flags.length === 0 && report.notChecked.length * 2 > FLAG_KINDS.length) {
    return { kind: "not-checked", why: `Could not be checked for: ${notChecked}.` };
  }
  return { kind: "partial", flags: report.flags.length, severity, kinds, notChecked };
}

export function flagCountTitle(count: FlagCount): string {
  if (count.kind === "not-checked") return count.why;
  const found = count.kinds.length ? count.kinds.map((kind) => FLAG_DESCRIPTIONS[kind].title).join(", ") : "No flags found";
  const lead = count.kinds.length ? `Places to look, each may be ordinary work: ${found}.` : `${found}.`;
  return count.kind === "partial" ? `${lead} At least ${count.flags}: this trial could not be checked for ${count.notChecked}.` : lead;
}
