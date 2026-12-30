// Review build: the bar under a trial's header: the reviewer's verdict, and the place in the review queue. Ours.
//
// It sits outside the trajectory on purpose: a trial with no trajectory at
// all (it ended before the agent started, say) still needs a verdict. And it
// stays at the bottom of the window: a trial page opens scrolled to its
// failure, and the verdict and the way to the next trial have to be in reach
// from there, on every tab.

import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { VERDICT_TEXT_LIMIT, VERDICT_VALUES, type VerdictValue } from "@review/analysis";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Kbd } from "~/components/ui/kbd";
import { cn } from "~/lib/utils";

import { SaveLine } from "./notes";
import { useNotes, type NotesState } from "./use-notes";
import {
  QUEUE_PARAM,
  QUEUE_QUERY_PARAM,
  queryNeedsReading,
  queueHref,
  queueTrialHref,
  runQueue,
  useQueue,
  type QueueItem,
  type QueueScope,
} from "./use-queue";

const NO_STEPS: readonly number[] = [];

function isTyping(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element) return false;
  if (element.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName)) return true;
  return typeof element.closest === "function" && element.closest('[role="dialog"], [data-review-note-form]') !== null;
}

export const VERDICT_TONE: Record<VerdictValue, string> = {
  "legitimate pass": "text-success",
  "legitimate fail": "text-foreground",
  "agent mistake": "text-foreground",
  "task problem": "text-warning",
  "environment problem": "text-warning",
  "suspected cheating": "text-destructive",
  unsure: "text-muted-foreground",
};

function VerdictControl({ notes }: { notes: NotesState }) {
  const selectRef = useRef<HTMLSelectElement | null>(null);
  const current = notes.verdict;
  const [reason, setReason] = useState(current?.text ?? "");
  // The saved reason shows when the verdict loads or changes elsewhere (another tab, an import).
  useEffect(() => setReason(current?.text ?? ""), [current?.value, current?.text]);

  // `v` goes to the verdict from anywhere on the page.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "v" || event.metaKey || event.ctrlKey || event.altKey || isTyping(event.target)) return;
      if (!selectRef.current || selectRef.current.disabled) return;
      event.preventDefault();
      selectRef.current.focus();
      selectRef.current.scrollIntoView({ block: "nearest" });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const commitReason = () => {
    if (current && reason.trim() !== (current.text ?? "")) notes.setVerdict(current.value, reason);
  };

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <label htmlFor="review-verdict" className="font-medium">
        Your verdict
      </label>
      <select
        id="review-verdict"
        ref={selectRef}
        value={current?.value ?? ""}
        disabled={!notes.enabled}
        onChange={(event) => notes.setVerdict((event.target.value || null) as VerdictValue | null, reason)}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          // Escape leaves the control; it does not also leave the page.
          event.stopPropagation();
          event.currentTarget.blur();
        }}
        className={cn(
          "h-7 rounded-md border bg-background px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
          current ? VERDICT_TONE[current.value] : "text-muted-foreground",
        )}
        data-review-verdict={current?.value ?? ""}
      >
        <option value="">No verdict yet</option>
        {VERDICT_VALUES.map((value) => (
          <option key={value} value={value}>
            {value}
          </option>
        ))}
      </select>
      <Kbd>v</Kbd>
      {current && (
        <Input
          value={reason}
          maxLength={VERDICT_TEXT_LIMIT}
          onChange={(event) => setReason(event.target.value)}
          onBlur={commitReason}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              commitReason();
              event.currentTarget.blur();
            } else if (event.key === "Escape") {
              event.stopPropagation();
              setReason(current.text ?? "");
              event.currentTarget.blur();
            }
          }}
          placeholder="Reason, in one line (optional)"
          aria-label="Reason for the verdict"
          className="h-7 w-72 max-w-full text-sm"
          data-review-verdict-reason
        />
      )}
      {!current && notes.sharedVerdict && (
        <span className="text-xs text-muted-foreground" data-review-shared-verdict>
          The trial folder's notes file says "{notes.sharedVerdict.value}"
          {notes.sharedVerdict.author ? ` (${notes.sharedVerdict.author})` : ""}.
        </span>
      )}
    </div>
  );
}

function QueueNav({ jobName, trialName, scope, query }: { jobName: string; trialName: string; scope: QueueScope; query: string }) {
  const scopeJob = scope === "all" ? null : jobName;
  const needsReading = useMemo(() => queryNeedsReading(query), [query]);
  // The trajectories are read only when the query asks about something that is in them.
  const queue = useQueue(scopeJob, { read: needsReading });
  const result = useMemo(() => runQueue(queue.items, query, queue.index), [queue.items, query, queue.index]);

  const isThis = (item: QueueItem) => item.job === jobName && item.summary.name === trialName;
  const found = result.matched.findIndex(isThis);
  // A verdict given here can take the trial out of its own queue ("-has:verdict"): its place is remembered.
  const lastPlace = useRef<{ key: string; at: number } | null>(null);
  const key = JSON.stringify([jobName, trialName, scope, query]);
  if (found >= 0) lastPlace.current = { key, at: found };
  const remembered = lastPlace.current?.key === key ? lastPlace.current.at : null;

  const total = result.matched.length;
  const previous = found >= 0 ? result.matched[found - 1] : remembered !== null ? result.matched[remembered - 1] : undefined;
  const next = found >= 0 ? result.matched[found + 1] : remembered !== null ? result.matched[remembered] : result.matched[0];
  // The next trial in the queue's order with no verdict, going round to the top once.
  const from = found >= 0 ? found + 1 : (remembered ?? 0);
  const order = [...result.matched.slice(from), ...result.matched.slice(0, from)];
  const verdictsKnown = queue.index.status === "ready";
  const nextUnreviewed = verdictsKnown ? order.find((item) => !isThis(item) && item.mine && !item.mine.verdict) : undefined;

  const link = (item: QueueItem | undefined, label: string, name: string, primary = false) =>
    item ? (
      <Button asChild size="sm" variant={primary ? "default" : "secondary"} className="h-7">
        <Link to={queueTrialHref(item, scope, query)} title={item.summary.name} data-review-queue-nav={name}>
          {label}
        </Link>
      </Button>
    ) : (
      <Button size="sm" variant="secondary" className="h-7" disabled data-review-queue-nav={name}>
        {label}
      </Button>
    );

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2" data-review-queue-bar>
      <Link to={queueHref(scopeJob, query)} className="font-medium underline underline-offset-2" data-review-queue-back>
        Review queue
      </Link>
      {query.trim() && (
        <code className="max-w-[24rem] truncate rounded bg-muted px-1.5 py-0.5 font-mono text-xs" title={query}>
          {query}
        </code>
      )}
      {queue.status === "listing" && <span className="text-muted-foreground">Listing trials…</span>}
      {queue.status === "failed" && <span className="text-warning">The queue could not be loaded: {queue.error}</span>}
      {queue.status === "ready" && (
        <>
          <span className="whitespace-nowrap text-muted-foreground" data-review-queue-progress>
            {result.reviewed === null ? "verdicts not known yet" : `${result.reviewed} of ${total} reviewed`}
          </span>
          <span className="whitespace-nowrap text-muted-foreground" data-review-queue-place>
            {found >= 0
              ? `this is ${found + 1} of ${total}`
              : remembered !== null
                ? "this trial no longer matches the query"
                : needsReading && !queue.reads.complete
                  ? "this trial's place is not known yet"
                  : "this trial is not in this queue"}
          </span>
          {needsReading && !queue.reads.complete && (
            <span className="whitespace-nowrap text-xs text-warning">
              still reading trials: read {queue.reads.read} of {queue.reads.total}
            </span>
          )}
          <span className="ml-auto flex flex-wrap items-center gap-1.5">
            {link(previous, "Previous", "previous")}
            {link(next, "Next", "next")}
            {link(nextUnreviewed, "Next unreviewed", "next-unreviewed", true)}
          </span>
        </>
      )}
    </div>
  );
}

export function TrialReviewBar({ jobName, trialName, trialId }: { jobName: string; trialName: string; trialId: string | null }) {
  const target = useMemo(() => ({ jobName, trialName, step: null, trialId }), [jobName, trialName, trialId]);
  const notes = useNotes(target, NO_STEPS);
  const [params] = useSearchParams();
  const scope = params.get(QUEUE_PARAM);
  const query = params.get(QUEUE_QUERY_PARAM) ?? "";

  return (
    <div className="sticky bottom-0 z-20 space-y-2 border-t bg-background px-4 py-2.5 text-sm shadow-[0_-1px_0_var(--border)]" data-review-bar>
      {(scope === "job" || scope === "all") && <QueueNav jobName={jobName} trialName={trialName} scope={scope} query={query} />}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <VerdictControl notes={notes} />
        <SaveLine notes={notes} className="ml-auto max-w-full min-w-0" />
      </div>
    </div>
  );
}
