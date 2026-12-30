// Review build: the review queue: every trial of a job (or of all jobs), filtered by a query. Ours.
//
// Addresses: /jobs/<job>/review and /review, with the query in ?q=.
//
// The table is our own. Each row comes from the trial list, from reading the
// trial's trajectory (failures, flags; a few trials at a time through the
// shared reader) and from the reviewer's saved notes (verdict, notes). The
// query is the library's: a trial whose value is not known is never matched
// and never dropped; it is listed apart as "cannot be decided yet".
//
// Everything shown from a trial (names, errors, verdict reasons) is plain text.

import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import {
  FLAG_DESCRIPTIONS,
  FLAG_KINDS,
  QUERY_HELP,
  VERDICT_VALUES,
  matchRow,
  parseQuery,
  type ParsedQuery,
  type QueryError,
  type SortField,
  type Totals,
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
import { Input } from "~/components/ui/input";
import { Kbd } from "~/components/ui/kbd";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import { getJobUrl } from "~/lib/urls";
import { cn } from "~/lib/utils";

import { NoMatchHelp, NoTrialsHelp } from "./empty-states";
import { did } from "./events";
import { FailuresView, FlagsView } from "./failure-cell";
import { HelpLink, type HelpSection } from "./help-link";
import { PRODUCT_NAME } from "./flags";
import { FlagsHelp } from "./integrity";
import { notesHomeText } from "./notes-store";
import { VERDICT_TONE } from "./review-bar";
import { queueTrialHref, runQueue, useQueue, type QueueItem, type QueueResult, type QueueScope } from "./use-queue";

export function meta() {
  return [{ title: `Review queue · ${PRODUCT_NAME}` }];
}

/** Rows drawn at first; more on request, so a job of thousands does not freeze the page. */
const ROWS_SHOWN_FIRST = 200;

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function isTyping(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element) return false;
  if (element.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName)) return true;
  return typeof element.closest === "function" && element.closest('[role="dialog"]') !== null;
}

// --- the query bar ---------------------------------------------------------------

/** The query with the parts that could not be read marked, and what is wrong with each. */
function QueryErrors({ text, errors }: { text: string; errors: QueryError[] }) {
  if (errors.length === 0) return null;
  const pieces: { text: string; bad: boolean }[] = [];
  let at = 0;
  for (const error of errors) {
    const start = Math.max(at, Math.min(text.length, error.start));
    const end = Math.max(start, Math.min(text.length, error.end));
    if (start > at) pieces.push({ text: text.slice(at, start), bad: false });
    if (end > start) pieces.push({ text: text.slice(start, end), bad: true });
    at = end;
  }
  if (at < text.length) pieces.push({ text: text.slice(at), bad: false });
  return (
    <div role="alert" className="space-y-1 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm" data-review-query-errors={errors.length}>
      <div className="whitespace-pre-wrap break-all font-mono text-xs">
        {pieces.map((piece, index) =>
          piece.bad ? (
            <mark key={index} className="rounded-sm bg-destructive/20 text-destructive underline decoration-wavy underline-offset-4" data-review-query-bad>
              {piece.text}
            </mark>
          ) : (
            <span key={index} className="text-muted-foreground">
              {piece.text}
            </span>
          ),
        )}
      </div>
      {errors.map((error, index) => (
        <div key={index} data-review-query-error>
          <code className="rounded bg-background/60 px-1 font-mono text-xs">{text.slice(error.start, error.end)}</code> {error.message}
        </div>
      ))}
      <div className="text-xs text-muted-foreground">The rest of the query is applied; the marked part is left out.</div>
    </div>
  );
}

function QueryHelp({ onUse }: { onUse: (query: string) => void }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button type="button" variant="secondary" size="sm" className="h-8" data-review-query-help>
          How to query
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="max-h-[75vh] w-[38rem] max-w-[calc(100vw-2rem)] space-y-3 overflow-auto text-sm" data-review-query-help-panel>
        <div>{QUERY_HELP.summary}</div>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
          {QUERY_HELP.fields.map((field) => (
            <div key={field.name} className="contents">
              <dt className="font-mono text-xs leading-5">{field.name}:</dt>
              <dd>{field.description}</dd>
            </div>
          ))}
        </dl>
        <div>
          <div className="mb-1 font-medium">Examples (click one to use it)</div>
          <div className="space-y-1">
            {QUERY_HELP.examples.map((example) => (
              <button
                key={example.query}
                type="button"
                onClick={() => onUse(example.query)}
                className="flex w-full flex-wrap items-baseline gap-x-3 rounded px-1.5 py-1 text-left hover:bg-muted"
              >
                <code className="font-mono text-xs">{example.query}</code>
                <span className="text-muted-foreground">{example.meaning}</span>
              </button>
            ))}
          </div>
        </div>
        <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
          {QUERY_HELP.notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
        <div className="space-y-1 text-xs text-muted-foreground">
          <div>
            Flags: {FLAG_KINDS.map((kind) => `${kind} (${FLAG_DESCRIPTIONS[kind].title.toLowerCase()})`).join(", ")}.
          </div>
          <div>Verdicts: {VERDICT_VALUES.join(", ")}. Use quotes for one with a space: verdict:"task problem".</div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** The query with its sort set to `field`; a second click on the same header turns the order round. */
function withSort(text: string, parsed: ParsedQuery, field: SortField): string {
  const current = parsed.sort;
  const numeric = ["reward", "cost", "tokens", "duration", "steps", "failures"].includes(field);
  const direction = current?.field === field ? (current.direction === "asc" ? "desc" : "asc") : numeric ? "desc" : "asc";
  const rest = (current ? text.slice(0, current.start) + text.slice(current.end) : text).replace(/\s+/g, " ").trim();
  return `${rest} sort:${field} ${direction}`.trim();
}

// --- totals --------------------------------------------------------------------------

// The library's own pass and fail terms decide which trials have no call; the page does not work that out itself.
const PASS_TRUE = parseQuery("pass:true");
const PASS_FALSE = parseQuery("pass:false");
const PASS_RULE = QUERY_HELP.fields.find((field) => field.name === "pass")?.description ?? "";

/** The rewards of the trials neither `pass:true` nor `pass:false` claims, as "reward 0.5 (2), no reward (1)". */
function noCallRewards(items: readonly QueueItem[]): string {
  const counts = new Map<string, number>();
  for (const item of items) {
    if (matchRow(item.row, PASS_TRUE) === "match" || matchRow(item.row, PASS_FALSE) === "match") continue;
    const label = item.summary.reward === null ? "no reward" : `reward ${item.summary.reward}`;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts].map(([label, count]) => `${label} (${count})`).join(", ");
}

function TotalsLine({ totals, filtered, all, items }: { totals: Totals; filtered: boolean; all: number; items: readonly QueueItem[] }) {
  const parts: React.ReactNode[] = [];
  const add = (key: string, node: React.ReactNode, title: string) =>
    parts.push(
      <span key={key} className="whitespace-nowrap" title={title} data-review-queue-total={key}>
        {node}
      </span>,
    );
  add(
    "count",
    <span className="font-medium text-foreground">{filtered ? `${plural(totals.count, "trial matches", "trials match")} of ${all}` : plural(totals.count, "trial", "trials")}</span>,
    "Counted from the trial list.",
  );
  // The three counts are the library's, by the rule its `pass:` term states; the rule is the tooltip.
  add("passed", `${totals.passed} passed`, PASS_RULE);
  add("failed", `${totals.failedOrErrored} did not pass`, PASS_RULE);
  if (totals.outcomeUnknown > 0) {
    const rewards = noCallRewards(items);
    add("unknown", `${totals.outcomeUnknown} with no pass or fail call${rewards ? `: ${rewards}` : ""}`, `Not counted as passed or as failed. ${PASS_RULE}`);
  }
  if (totals.meanReward !== null) {
    add(
      "mean",
      `mean reward ${totals.meanReward.toFixed(2)}${totals.rewardMissing > 0 ? ` over the ${totals.count - totals.rewardMissing} with a reward` : ""}`,
      "The mean of the recorded rewards. Trials with no reward are left out of it, not counted as 0.",
    );
  }
  if (totals.totalCostUsd !== null) {
    add(
      "cost",
      `cost ${totals.costMissing > 0 ? "at least " : ""}$${totals.totalCostUsd.toFixed(2)}${totals.costMissing > 0 ? ` (${totals.costMissing} without a recorded cost)` : ""}`,
      "The sum of the recorded costs, from each trial's result.",
    );
  }
  if (totals.totalTokens !== null) {
    add(
      "tokens",
      `${totals.tokensMissing > 0 ? "at least " : ""}${totals.totalTokens.toLocaleString()} tokens${totals.tokensMissing > 0 ? ` (${totals.tokensMissing} without a count)` : ""}`,
      "Input and output tokens, from each trial's result.",
    );
  }
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted-foreground" data-review-queue-totals>
      {parts}
    </div>
  );
}

// --- export ------------------------------------------------------------------------------

function exportRecord(item: QueueItem) {
  const { row, summary } = item;
  return {
    job: item.job,
    trial: summary.name,
    trialId: summary.id,
    task: summary.task_name,
    agent: summary.agent_name,
    model: summary.model_name,
    reward: summary.reward,
    error: summary.error_type,
    // A number, { atLeast: n } when only some commands record a status, or null when not known.
    failures: row.failures,
    // The kinds raised; null when the trial could not be checked.
    flags: row.flags,
    // Kinds the trial could not be checked for; for these, no flag does not mean none.
    flagsNotChecked: row.flagsNotChecked ?? null,
    verdict: item.mine?.verdict ?? null,
    notes: item.mine ? item.mine.notes : null,
  };
}

/** A CSV cell. Text that a spreadsheet would run as a formula is made plain text. */
function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return String(value);
  const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const CSV_COLUMNS = [
  "job",
  "trial",
  "trial_id",
  "task",
  "agent",
  "model",
  "reward",
  "error",
  "failures",
  "failures_at_least",
  "flags",
  "flags_checked",
  "verdict",
  "verdict_reason",
  "verdict_at",
  "verdict_author",
  "notes",
] as const;

function csvLine(item: QueueItem): string {
  const record = exportRecord(item);
  const failures = record.failures;
  const cells: (string | number | null | undefined)[] = [
    record.job,
    record.trial,
    record.trialId,
    record.task,
    record.agent,
    record.model,
    record.reward,
    record.error,
    typeof failures === "number" ? failures : null,
    failures !== null && typeof failures === "object" ? failures.atLeast : null,
    record.flags ? record.flags.join(";") : null,
    record.flags === null ? "no" : record.flagsNotChecked && record.flagsNotChecked.length > 0 ? "partly" : "yes",
    record.verdict?.value,
    record.verdict?.text,
    record.verdict?.at,
    record.verdict?.author,
    record.notes,
  ];
  return cells.map(csvCell).join(",");
}

function download(name: string, type: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// --- the table ---------------------------------------------------------------------------

/** Widths add up to 100%: the table keeps to the page, and long names are cut with their full text in a tooltip. */
const COLUMNS: { label: string; width: string; sort?: SortField; className?: string; title?: string; help?: HelpSection }[] = [
  { label: "Trial", width: "20%", sort: "name" },
  { label: "Task", width: "15%", sort: "task" },
  { label: "Agent", width: "9%", sort: "agent" },
  { label: "Model", width: "11%", sort: "model" },
  { label: "Reward or error", width: "12%", sort: "reward", className: "text-right", title: "From the trial's result. Sorting is by reward; trials with no reward come last." },
  { label: "Failures", width: "9%", sort: "failures", className: "text-right", title: "Failed steps found by reading the trajectory.", help: "counts" },
  { label: "Flags", width: "9%", className: "text-right", title: "Places to look, found by reading the trajectory. Each may be ordinary work.", help: "flags" },
  { label: "Verdict", width: "10%", sort: "verdict", title: "Your verdict, from your saved notes." },
  { label: "Notes", width: "5%", className: "text-right", title: "How many notes you have on the trial, from your saved notes." },
];

function RewardOrError({ item }: { item: QueueItem }) {
  const { summary } = item;
  if (summary.error_type) {
    return (
      <div className="truncate text-right text-destructive" title={summary.reward === null ? "The trial ended with this error; no reward is recorded." : `The trial ended with this error. Reward: ${summary.reward}`}>
        {summary.error_type}
      </div>
    );
  }
  if (summary.reward === null) {
    return (
      <div className="text-right text-muted-foreground" title="No reward is recorded for this trial.">
        none
      </div>
    );
  }
  return <div className={cn("text-right font-mono tabular-nums", summary.reward === 1 && "text-success")}>{summary.reward}</div>;
}

function VerdictCell({ item }: { item: QueueItem }) {
  if (!item.mine) {
    return (
      <span className="text-muted-foreground" title="Your saved notes have not been read yet.">
        …
      </span>
    );
  }
  const verdict = item.mine.verdict;
  if (!verdict) return <span className="whitespace-nowrap text-muted-foreground">none yet</span>;
  return (
    <span className={cn("block truncate", VERDICT_TONE[verdict.value])} title={verdict.text ? `${verdict.value}: ${verdict.text}` : verdict.value}>
      {verdict.value}
      {verdict.text ? <span className="text-muted-foreground">: {verdict.text}</span> : null}
    </span>
  );
}

function QueueRowView({
  item,
  scope,
  query,
  selected,
  undecided,
  onSelect,
  onRetry,
  rowRef,
}: {
  item: QueueItem;
  scope: QueueScope;
  query: string;
  selected: boolean;
  undecided: boolean;
  onSelect: () => void;
  /** Reads the trial again after a failed read. */
  onRetry: () => void;
  rowRef?: (element: HTMLTableRowElement | null) => void;
}) {
  const navigate = useNavigate();
  const href = queueTrialHref(item, scope, query);
  const finished = item.summary.finished_at !== null;
  return (
    <tr
      ref={rowRef}
      aria-selected={selected}
      onClick={(event) => {
        onSelect();
        // A click on the link itself is the link's; anywhere else in the row opens the trial too.
        if ((event.target as HTMLElement).closest("a, button")) return;
        void navigate(href);
      }}
      className={cn(
        "cursor-pointer border-b last:border-0 hover:bg-muted/60",
        selected && "bg-muted shadow-[inset_2px_0_0_var(--foreground)]",
        undecided && "text-muted-foreground",
      )}
      data-review-queue-row={item.summary.name}
      data-review-queue-undecided={undecided ? "" : undefined}
    >
      <td className="px-2.5 py-1.5">
        <Link to={href} className="block truncate font-mono underline-offset-2 hover:underline" title={item.summary.name}>
          {item.summary.name}
        </Link>
        {scope === "all" && (
          <div className="truncate text-xs text-muted-foreground" title={item.job}>
            {item.job}
          </div>
        )}
      </td>
      <td className="px-2.5 py-1.5" title={item.summary.task_name}>
        {/* Cut at the front when too long: the end of a task's name is what tells it from the others. */}
        <span className="block truncate text-left [direction:rtl]">
          <bdi>{item.summary.task_name}</bdi>
        </span>
      </td>
      <td className="truncate px-2.5 py-1.5" title={item.summary.agent_name ?? "not recorded"}>
        {item.summary.agent_name ?? <span className="text-muted-foreground">not recorded</span>}
      </td>
      <td className="truncate px-2.5 py-1.5" title={item.summary.model_name ?? "not recorded"}>
        {item.summary.model_name ?? <span className="text-muted-foreground">not recorded</span>}
      </td>
      <td className="px-2.5 py-1.5">
        <RewardOrError item={item} />
      </td>
      <td className="truncate px-2.5 py-1.5 tabular-nums">
        <FailuresView jobName={item.job} finished={finished} state={item.read} onRetry={onRetry} />
      </td>
      <td className="truncate px-2.5 py-1.5 tabular-nums">
        <FlagsView jobName={item.job} finished={finished} state={item.read} onRetry={onRetry} />
      </td>
      <td className="truncate px-2.5 py-1.5" data-review-queue-verdict={item.mine?.verdict?.value ?? ""}>
        <VerdictCell item={item} />
      </td>
      <td className="px-2.5 py-1.5 text-right font-mono tabular-nums" data-review-queue-notes={item.mine ? item.mine.notes : ""}>
        {item.mine ? item.mine.notes > 0 ? item.mine.notes : <span className="text-muted-foreground">0</span> : <span className="text-muted-foreground">…</span>}
      </td>
    </tr>
  );
}

function UndecidedLine({ result }: { result: QueueResult }) {
  const total = result.undecided.length;
  if (total === 0) return null;
  const reading = result.undecidedReading;
  const missing = total - reading;
  const reasons = [
    reading > 0 ? `${reading} ${reading === 1 ? "is" : "are"} still being read` : "",
    missing > 0 ? `${missing} ${missing === 1 ? "does" : "do"} not record a value this query asks about` : "",
  ].filter(Boolean);
  return (
    <div className="rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm" role="status" data-review-queue-undecided-line={total} data-review-queue-undecided-reading={reading}>
      <span className="font-medium">{plural(total, "trial", "trials")} cannot be decided yet:</span> {reasons.join("; ")}.{" "}
      <span className="text-muted-foreground">
        {total === 1 ? "It is" : "They are"} not counted as matching and not ruled out; {total === 1 ? "it is" : "they are"} listed under the matching
        trials.
      </span>
    </div>
  );
}

export default function ReviewQueue() {
  const { jobName } = useParams();
  const scope: QueueScope = jobName ? "job" : "all";
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const urlQuery = params.get("q") ?? "";

  // The box is what the reviewer types; the address follows it, and the box follows the address
  // when that changes by itself (back, forward, a link).
  const [text, setText] = useState(urlQuery);
  const written = useRef(urlQuery);
  useEffect(() => {
    if (urlQuery !== written.current) {
      written.current = urlQuery;
      setText(urlQuery);
    }
  }, [urlQuery]);
  const setQuery = (next: string) => {
    setText(next);
    written.current = next;
    setParams(
      (before) => {
        const after = new URLSearchParams(before);
        if (next) after.set("q", next);
        else after.delete("q");
        return after;
      },
      { replace: true },
    );
  };

  const queue = useQueue(jobName ?? null);
  const result = useMemo(() => runQueue(queue.items, text, queue.index), [queue.items, text, queue.index]);
  const { parsed, matched, undecided } = result;

  useEffect(() => {
    did("queue-open", { job: jobName ?? null });
  }, [jobName]);

  // A query with at least one term produced a result: said once it has stood for a moment, not per key.
  const listed = queue.status === "ready";
  const termCount = parsed.terms.length;
  useEffect(() => {
    if (!listed || termCount === 0) return;
    // What kind each term is (a text field's name, or the term's type), for whoever listens: not the values typed.
    const kinds = parsed.terms.map((term) => (term.type === "text" ? term.field : term.type === "flag-presence" ? "flag" : term.type));
    const timer = setTimeout(() => did("query-run", { terms: termCount, kinds }), 400);
    return () => clearTimeout(timer);
  }, [listed, termCount, text]);

  // --- the row the keys act on ------------------------------------------------------
  const [cursor, setCursor] = useState(0);
  const [shown, setShown] = useState(ROWS_SHOWN_FIRST);
  useEffect(() => {
    setCursor(0);
    setShown(ROWS_SHOWN_FIRST);
  }, [text]);
  const at = Math.min(cursor, Math.max(0, matched.length - 1));
  const rows = useRef(new Map<number, HTMLTableRowElement>());
  const inputRef = useRef<HTMLInputElement | null>(null);

  const verdictsKnown = queue.index.status === "ready";
  const nextUnreviewed = useMemo(() => {
    if (!verdictsKnown) return undefined;
    // From the selected row on, in the query's order; then from the top.
    const order = [...matched.slice(at), ...matched.slice(0, at)];
    return order.find((item) => item.mine && !item.mine.verdict);
  }, [verdictsKnown, matched, at]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || isTyping(event.target)) return;
      if (event.key === "/") {
        event.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
        return;
      }
      if (matched.length === 0) return;
      const move = (to: number) => {
        const next = Math.min(matched.length - 1, Math.max(0, to));
        if (next >= shown) setShown(next + ROWS_SHOWN_FIRST);
        setCursor(next);
        requestAnimationFrame(() => rows.current.get(next)?.scrollIntoView({ block: "nearest" }));
      };
      if (event.key === "j" || event.key === "ArrowDown") {
        event.preventDefault();
        move(at + 1);
      } else if (event.key === "k" || event.key === "ArrowUp") {
        event.preventDefault();
        move(at - 1);
      } else if (event.key === "Enter") {
        // Enter on a link or a button is that control's own.
        if ((event.target as HTMLElement | null)?.closest?.("a, button, summary")) return;
        const item = matched[at];
        if (!item) return;
        event.preventDefault();
        void navigate(queueTrialHref(item, scope, text));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [matched, at, shown, navigate, scope, text]);

  // --- export -------------------------------------------------------------------------
  const [exported, setExported] = useState<string | null>(null);
  const exportBlocked = !queue.reads.complete
    ? `Available once every trial has been read (read ${queue.reads.read} of ${queue.reads.total}).`
    : queue.index.status === "loading"
      ? "Available once your saved verdicts have been read."
      : queue.index.status === "failed"
        ? `Your saved verdicts could not be read (${queue.index.problem}), so they cannot be exported.`
        : matched.length === 0
          ? "No trial matches the query."
          : null;
  const exportAs = (format: "jsonl" | "csv") => {
    const base = `verdicts-${(jobName ?? "all-jobs").replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80)}`;
    if (format === "jsonl") {
      download(`${base}.jsonl`, "application/x-ndjson", matched.map((item) => JSON.stringify(exportRecord(item))).join("\n") + "\n");
    } else {
      download(`${base}.csv`, "text/csv", [CSV_COLUMNS.join(","), ...matched.map(csvLine)].join("\r\n") + "\r\n");
    }
    did("verdicts-export", { format, trials: matched.length });
    setExported(
      `Exported ${plural(matched.length, "trial", "trials")} as ${base}.${format}.${undecided.length > 0 ? ` ${plural(undecided.length, "trial", "trials")} the query cannot decide ${undecided.length === 1 ? "was" : "were"} left out.` : ""}`,
    );
  };
  useEffect(() => setExported(null), [text]);

  const filtered = parsed.terms.length > 0;
  let body: React.ReactNode;
  if (queue.status === "listing") {
    body = <div className="text-sm text-muted-foreground">Listing trials…</div>;
  } else if (queue.status === "failed") {
    body = <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-sm">The list of trials could not be loaded: {queue.error}</div>;
  } else if (queue.items.length === 0) {
    body = jobName ? (
      <div data-review-queue-empty>
        <NoTrialsHelp jobName={jobName} />
      </div>
    ) : (
      <div className="rounded-md border px-3 py-6 text-center text-sm text-muted-foreground" data-review-queue-empty>
        No trials were found in the folder this tool was started on. The Jobs page says how to get some.
      </div>
    );
  } else {
    const drawn = matched.slice(0, shown);
    body = (
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <TotalsLine totals={result.totals} filtered={filtered} all={queue.items.length} items={matched} />
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
          <span className="whitespace-nowrap" title="Trials of this query that have your verdict, from your saved notes." data-review-queue-progress>
            {result.reviewed === null ? (
              <span className="text-muted-foreground">
                {queue.index.status === "failed" ? `Your saved verdicts could not be read (${queue.index.problem}).` : "Reading your saved verdicts…"}
              </span>
            ) : (
              <>
                <span className="font-medium">
                  {result.reviewed} of {matched.length} reviewed
                </span>
              </>
            )}
          </span>
          {nextUnreviewed ? (
            <Button asChild size="sm" className="h-7">
              <Link to={queueTrialHref(nextUnreviewed, scope, text)} title={nextUnreviewed.summary.name} data-review-queue-next-unreviewed>
                Next unreviewed
              </Link>
            </Button>
          ) : (
            <Button size="sm" className="h-7" disabled title={verdictsKnown ? "Every trial of this query has a verdict." : "Your saved verdicts are not known yet."} data-review-queue-next-unreviewed>
              Next unreviewed
            </Button>
          )}
          <span className="flex items-center gap-1 text-xs text-muted-foreground">
            <Kbd>j</Kbd>
            <Kbd>k</Kbd> move <Kbd>Enter</Kbd> open <Kbd>/</Kbd> query
          </span>
          <span className="ml-auto flex items-center gap-1.5">
            <span className="text-muted-foreground">Export verdicts</span>
            <Button type="button" variant="secondary" size="sm" className="h-7" disabled={exportBlocked !== null} title={exportBlocked ?? "One line of JSON per trial of this query."} onClick={() => exportAs("jsonl")} data-review-queue-export="jsonl">
              JSONL
            </Button>
            <Button type="button" variant="secondary" size="sm" className="h-7" disabled={exportBlocked !== null} title={exportBlocked ?? "A spreadsheet row per trial of this query."} onClick={() => exportAs("csv")} data-review-queue-export="csv">
              CSV
            </Button>
          </span>
        </div>
        {exported && (
          <div className="rounded-md border border-success/30 bg-success/10 px-3 py-1.5 text-sm" role="status" data-review-queue-exported>
            {exported}
          </div>
        )}

        {!queue.reads.complete && (
          <div className="rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm" role="status" data-review-queue-reading>
            <span className="font-medium">
              Reading trials: read {queue.reads.read} of {queue.reads.total}.
            </span>{" "}
            <span className="text-muted-foreground">Failures and flags fill in as each trial is read.</span>
            <div className="mt-2 h-1 overflow-hidden rounded bg-muted" aria-hidden="true">
              <div className="h-full bg-foreground/60" style={{ width: `${(queue.reads.read / Math.max(1, queue.reads.total)) * 100}%` }} />
            </div>
          </div>
        )}
        {queue.listed > queue.items.length && (
          <div className="rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm">
            The server lists {queue.listed} trials, and {queue.items.length} of them could be listed here. The rest are not in this table or its counts.
          </div>
        )}
        <UndecidedLine result={result} />

        <div className="overflow-x-auto rounded-md border" data-review-queue={queue.reads.complete ? "complete" : "reading"}>
          <table className="w-full min-w-[64rem] table-fixed text-sm">
            <colgroup>
              {COLUMNS.map((column) => (
                <col key={column.label} style={{ width: column.width }} />
              ))}
            </colgroup>
            <thead>
              <tr className="border-b text-left text-xs text-muted-foreground">
                {COLUMNS.map((column) => {
                  const active = column.sort !== undefined && parsed.sort?.field === column.sort;
                  return (
                    <th key={column.label} scope="col" className={cn("px-2.5 py-2 font-medium", column.help ? "whitespace-nowrap" : "truncate", column.className)} title={column.title} aria-sort={active ? (parsed.sort?.direction === "asc" ? "ascending" : "descending") : undefined}>
                      {column.sort ? (
                        <button
                          type="button"
                          className={cn("inline-flex items-center gap-1 hover:text-foreground", active && "text-foreground")}
                          onClick={() => setQuery(withSort(text, parsed, column.sort as SortField))}
                          data-review-queue-sort={column.sort}
                        >
                          {column.label}
                          <span aria-hidden="true" className="w-2 text-[10px]">
                            {active ? (parsed.sort?.direction === "asc" ? "▲" : "▼") : ""}
                          </span>
                        </button>
                      ) : (
                        column.label
                      )}
                      {column.help && <HelpLink section={column.help} about={`the ${column.label} column`} compact className="ml-1" />}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {drawn.map((item, index) => (
                <QueueRowView
                  key={item.key}
                  item={item}
                  scope={scope}
                  query={text}
                  selected={index === at}
                  undecided={false}
                  onSelect={() => setCursor(index)}
                  onRetry={() => queue.retry(item)}
                  rowRef={(element) => {
                    if (element) rows.current.set(index, element);
                    else rows.current.delete(index);
                  }}
                />
              ))}
              {matched.length === 0 && (
                <tr>
                  <td colSpan={COLUMNS.length} className="px-3 py-6 text-muted-foreground" data-review-queue-nomatch>
                    <NoMatchHelp undecided={undecided.length} onClear={() => setQuery("")} onUse={setQuery} />
                  </td>
                </tr>
              )}
              {matched.length > drawn.length && (
                <tr>
                  <td colSpan={COLUMNS.length} className="px-3 py-2 text-center">
                    <button type="button" className="underline underline-offset-2" onClick={() => setShown(shown + ROWS_SHOWN_FIRST)}>
                      Showing {drawn.length} of {matched.length} matching trials. Show more
                    </button>
                  </td>
                </tr>
              )}
              {undecided.length > 0 && (
                <tr className="border-y bg-muted/50">
                  <td colSpan={COLUMNS.length} className="px-3 py-1.5 text-xs font-medium text-muted-foreground">
                    Cannot be decided yet ({undecided.length}): not counted above, not ruled out
                  </td>
                </tr>
              )}
              {undecided.slice(0, ROWS_SHOWN_FIRST).map((item) => (
                <QueueRowView key={`u:${item.key}`} item={item} scope={scope} query={text} selected={false} undecided onSelect={() => {}} onRetry={() => queue.retry(item)} />
              ))}
              {undecided.length > ROWS_SHOWN_FIRST && (
                <tr>
                  <td colSpan={COLUMNS.length} className="px-3 py-2 text-center text-muted-foreground">
                    and {undecided.length - ROWS_SHOWN_FIRST} more that cannot be decided yet
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <span>
            Reward, error, cost and tokens are from each trial's result. Failures and flags are from reading its trajectory. Verdict and notes are
            yours: {notesHomeText(queue.index.home).replace(/^./, (first) => first.toLowerCase()) || "where they are kept is being asked"}.
          </span>
          <FlagsHelp />
        </div>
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
          {jobName && (
            <>
              <BreadcrumbItem>
                <TruncatedBreadcrumbLink asChild title={jobName}>
                  <Link to={getJobUrl(jobName)}>{jobName}</Link>
                </TruncatedBreadcrumbLink>
              </BreadcrumbItem>
              <BreadcrumbSeparator />
            </>
          )}
          <BreadcrumbItem>
            <TruncatedBreadcrumbPage title="Review queue">Review queue</TruncatedBreadcrumbPage>
          </BreadcrumbItem>
        </BreadcrumbList>
      </PageBreadcrumb>
      <PageHeader className="mb-4">
        <PageTitle>Review queue</PageTitle>
        <div className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm text-muted-foreground">
          {jobName ? (
            <>
              <span>
                Every trial of <span className="font-mono">{jobName}</span>. Filter them, open one, give it a verdict, go on to the next.
              </span>
              <Link to={text ? `/review?${new URLSearchParams({ q: text })}` : "/review"} className="underline underline-offset-2" data-review-queue-all-jobs>
                Queue for all jobs
              </Link>
            </>
          ) : (
            <span>Every trial of every job in the folder this tool was started on.</span>
          )}
        </div>
      </PageHeader>
      <div className="space-y-3 px-4">
        <div className="flex items-center gap-2">
          <Input
            ref={inputRef}
            value={text}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" || event.key === "Enter") event.currentTarget.blur();
            }}
            placeholder='Filter trials, for example: pass:false failures>=2   or   flag:any -has:verdict'
            aria-label="Query"
            aria-invalid={parsed.errors.length > 0}
            spellCheck={false}
            autoComplete="off"
            className="h-8 font-mono text-sm"
            data-review-queue-query
          />
          <Kbd>/</Kbd>
          {text && (
            <Button type="button" variant="ghost" size="sm" className="h-8" onClick={() => setQuery("")}>
              Clear
            </Button>
          )}
          <QueryHelp onUse={setQuery} />
          <HelpLink section="queue" about="queries and the review queue" className="shrink-0 whitespace-nowrap" />
        </div>
        <QueryErrors text={text} errors={parsed.errors} />
        {body}
      </div>
    </div>
  );
}
