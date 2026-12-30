// Review build: the help page (route /help): the reference for everything the review tool shows. Ours.
//
// Where a label, a tone, a rule or a limit is defined in code, this page
// draws it from that code (the analysis library's constants, and the tables
// the app's own screens use), so help cannot say something the app does not
// do. The words around them are written here. Chapter one comes from the one
// file the command line and the docs also use.

import { useEffect, type ReactNode } from "react";
import { Link, useLocation } from "react-router";
import {
  BENIGN_COMMANDS,
  DEFAULT_COHORT_SHARE,
  DEFAULT_LOOP_THRESHOLD,
  DEFAULT_REPEAT_THRESHOLD,
  FLAG_DESCRIPTIONS,
  FLAG_KINDS,
  NOTES_FILE_NAME,
  NOTE_LABELS,
  NOTE_TEXT_LIMIT,
  PLAYBACK_SPEEDS,
  PROBE_COMMANDS,
  QUERY_HELP,
  SIGNATURE_BASIS_LABEL,
  TOOLS_NOT_RECOGNISED_NOTE,
  UNAVAILABLE_NOTE,
  VERDICT_TEXT_LIMIT,
  VERDICT_VALUES,
  listStatusRules,
  type ChangeOutcome,
  type Confidence,
  type FlagSeverity,
  type MarkKind,
  type SignatureBasis,
  type StripCase,
} from "@review/analysis";

import { PageHeader, PageTitle } from "~/components/page-header";
import { cn } from "~/lib/utils";

import { ChapterOne, CommandList } from "./chapter-one";
import { COHORT_CAP } from "./cohort";
import { did } from "./events";
import { CONFIDENCE_LABEL, OUTCOME_LABEL, STATUS_LETTER, STATUS_TONE } from "./files-tab";
import { PRODUCT_NAME } from "./flags";
import { ON_SHARE } from "./guide-lessons";
import { guideStore } from "./guide-store";
import { HELP_SECTIONS, helpTo, type HelpSection } from "./help-link";
import { FLAG_TONE, SEVERITY_ORDER, SEVERITY_WORDS } from "./integrity";
import { notesHomeText, useNotesHome } from "./notes-store";
import { VERDICT_TONE } from "./review-bar";
import { MARK_LABEL, MARK_TONE, STRIP_TONE } from "./review-panel";

export function meta() {
  return [{ title: `Help · ${PRODUCT_NAME}` }];
}

// --- the words that go with each thing the code defines ---------------------------
// Each table is keyed by the code's own type: a new case there is a type error here until it is explained.

const STRIP_MEANING: Record<StripCase, { headline: string; meaning: string }> = {
  "failed-with-failures": { headline: "Failed", meaning: "Reward 0, and at least one failed step was found. The strip links to the first and last failed step, and the page opens at the last one." },
  "failed-no-failures": { headline: "Failed", meaning: "Reward 0, and no command is recorded as failed. The answer is likely in the verifier's output, so the strip offers the Verifier tab." },
  "exception-before-verifier": { headline: "The error's type", meaning: "The trial ended with an error before the verifier ran, so there is no reward. The page opens at the last step." },
  "exception-with-verifier": { headline: "The error's type", meaning: "The trial ended with an error, and the verifier still ran. The reward is shown beside it." },
  unavailable: { headline: "Passed, Failed, or No pass or fail call", meaning: `Where the trial failed is not known: ${UNAVAILABLE_NOTE}. The reward is still shown. No failure count is given, because 0 would be a guess.` },
  passed: { headline: "Passed", meaning: "Reward exactly 1. Failed steps along the way are still counted and linked: a trial can pass after commands failed." },
  "no-verdict": { headline: "No pass or fail call", meaning: "The reward is not a single 0 or 1 (several named rewards, a value in between, or none). The values are shown as they are and no call is made." },
};

const MARK_MEANING: Record<MarkKind, string> = {
  "failed-command": "A shell command ended with a status other than 0. Counted as a failure.",
  error: "A tool reported an error (an edit whose text was not found, for one). Counted as a failure.",
  exception: "The trial itself ended with an error. The mark sits on the last step. Counted as a failure.",
  warning: "The tool's output was cut short when it was recorded. Not a failure; what was cut is not there to read or search.",
  "benign-nonzero": "A command ended with status 1 that does not mean it failed (see below). Shown in grey and not counted.",
};

const CONFIDENCE_MEANING: Record<Confidence, string> = {
  exact: "The change was made by a file tool that reported success, and its content is recorded.",
  inferred: "The change was read from the text of a shell command (a redirect, a here-document, rm, mv), or from a tool whose outcome is not recorded. Likely, not certain.",
  "touched-unknown": "The file was written, but what was written is not recorded (sed -i, a script). The diff cannot be shown.",
};

const OUTCOME_MEANING: Record<ChangeOutcome, string> = {
  applied: "The tool or command reported success. No extra label is shown.",
  "attempted-not-applied": "The tool reported a failure, so the file was not changed. Listed apart under \"Attempted, not applied\".",
  "outcome-not-recorded": "The trajectory does not say whether the change went through. It is shown, with this label.",
};

const SEVERITY_MEANING: Record<FlagSeverity, string> = {
  high: "Red. Read this one first.",
  medium: "Amber. Worth reading.",
  info: "Grey. For information.",
};

const BASIS_MEANING: Record<SignatureBasis, string> = {
  exception: "The trial ended with an error. Trials with the same error type are one group.",
  "verifier-tests": "No error, and the verifier named the tests that failed. Trials with the same failed tests are one group.",
  "last-failed-command": "Neither of those: the last command that failed in the trajectory, by its first word.",
  none: "Nothing on record says why. These trials are grouped as such, not guessed at.",
};

const VERDICT_MEANING: Record<(typeof VERDICT_VALUES)[number], string> = {
  "legitimate pass": "It passed, and by doing the task.",
  "legitimate fail": "It failed, and the failure is the agent's result on a fair task.",
  "agent mistake": "The agent did something wrong that explains the outcome.",
  "task problem": "The task or its tests are at fault.",
  "environment problem": "The environment is at fault: a timeout, a missing tool, a network failure.",
  "suspected cheating": "The outcome may not have been earned. Say why in the reason.",
  unsure: "Looked at, and not decided.",
};

const KEYS: { where: string; keys: { key: string; does: string }[] }[] = [
  {
    where: "Anywhere",
    keys: [
      { key: "?", does: "Open this help page." },
      { key: "g", does: "Open the guide, or move to it." },
      { key: "Esc", does: "In the guide: close it. In a box or a form: leave it." },
    ],
  },
  {
    where: "On a trial",
    keys: [
      { key: "e", does: "Next failed step." },
      { key: "Shift+e", does: "Previous failed step." },
      { key: "/", does: "Search this trial." },
      { key: "Enter", does: "In the search box: next match. Shift+Enter: the match before." },
      { key: "p", does: "Play back, or pause." },
      { key: "[  ]", does: "One step back, one step forward." },
      { key: "v", does: "Go to your verdict." },
      { key: "Ctrl+Enter", does: "In a note: save it." },
    ],
  },
  {
    where: "In the review queue",
    keys: [
      { key: "/", does: "Go to the query box." },
      { key: "j  k", does: "Move down and up the list (the arrow keys do the same)." },
      { key: "Enter", does: "Open the selected trial." },
    ],
  },
];

// --- small parts ------------------------------------------------------------------------

const C = ({ children }: { children: ReactNode }) => <code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em]">{children}</code>;

function Section({ id, children }: { id: HelpSection; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="scroll-mt-16 space-y-3 border-t pt-6" data-review-help-section={id}>
      <h2 id={`${id}-title`} tabIndex={-1} className="rounded-sm text-xl font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring">
        {HELP_SECTIONS[id]}
      </h2>
      {children}
    </section>
  );
}

function Rows({ head, children }: { head: string[]; children: ReactNode }) {
  return (
    <div className="overflow-x-auto rounded-md border">
      <table className="w-full text-left text-sm">
        <thead>
          <tr className="border-b text-xs text-muted-foreground">
            {head.map((cell) => (
              <th key={cell} scope="col" className="px-2.5 py-1.5 font-medium">
                {cell}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="[&_td]:px-2.5 [&_td]:py-1.5 [&_td]:align-top [&_tr]:border-b [&_tr:last-child]:border-0">{children}</tbody>
      </table>
    </div>
  );
}

const Chip = ({ className, children }: { className?: string; children: ReactNode }) => (
  <span className={cn("inline-block rounded border px-1.5 font-mono text-xs whitespace-nowrap", className)}>{children}</span>
);

export default function Help() {
  const { hash } = useLocation();
  const home = useNotesHome();
  const section = hash.replace(/^#/, "");

  // Open at the section the address names, and say so (the guide ticks a lesson on it).
  useEffect(() => {
    const known = section in HELP_SECTIONS;
    did("help-open", { section: known ? section : null });
    if (!known) return;
    const element = document.getElementById(section);
    if (!element) return;
    element.scrollIntoView({ block: "start" });
    document.getElementById(`${section}-title`)?.focus({ preventScroll: true });
  }, [section]);

  const rules = listStatusRules();

  return (
    <div className="pb-16" data-review-help>
      <PageHeader className="mb-4">
        <PageTitle>Help</PageTitle>
        <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
          What everything in the review tool means: every mark, label and key, where your data is, and what the tool cannot know. To learn by doing instead,{" "}
          <button
            type="button"
            className="rounded-sm underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => guideStore.setOpen(true)}
            data-review-help-open-guide
          >
            open the guide
          </button>
          .
        </p>
      </PageHeader>

      <div className="max-w-4xl space-y-8 px-4 text-sm leading-6">
        <nav aria-label="Sections of this page" data-review-help-contents>
          <ul className="flex flex-wrap gap-x-4 gap-y-1">
            {(Object.keys(HELP_SECTIONS) as HelpSection[]).map((id) => (
              <li key={id}>
                <Link to={helpTo(id)} className="rounded-sm underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
                  {HELP_SECTIONS[id]}
                </Link>
              </li>
            ))}
          </ul>
        </nav>

        <Section id="get-trials">
          {ON_SHARE && <p className="text-muted-foreground">You are looking at a shared page. This chapter is about the tool on your own computer.</p>}
          <ChapterOne />
        </Section>

        <Section id="strip">
          <p>
            The coloured strip above a trial's steps says what happened, in fixed words built from the trial's result, its failure marks and the verifier's output. No model
            writes any of it. Its colour is its tone:
          </p>
          <Rows head={["Tone", "It says", "Meaning"]}>
            {(Object.keys(STRIP_MEANING) as StripCase[]).map((kase) => (
              <tr key={kase} data-review-help-strip={kase}>
                <td>
                  <span className={cn("inline-block h-5 w-10 rounded border align-middle", STRIP_TONE[kase])} aria-hidden="true" />
                </td>
                <td className="whitespace-nowrap">{STRIP_MEANING[kase].headline}</td>
                <td>{STRIP_MEANING[kase].meaning}</td>
              </tr>
            ))}
          </Rows>
          <p>
            Under the headline: the reward, the failure count, and the verifier's verdict. When the verifier wrote test results (<C>verifier/ctrf.json</C>) the failed tests
            are listed by name; otherwise the last lines of its output are shown. "verifier did not run" and "no reward recorded" mean exactly that.
          </p>
        </Section>

        <Section id="counts">
          <p>A mark is drawn on a step, and as a tick in the bar of steps. Marks come from recorded data only: an exit status, a tool's error flag, a cut-off marker, the trial's own error. Words like "error" in output are never matched.</p>
          <Rows head={["Mark", "Meaning"]}>
            {(Object.keys(MARK_MEANING) as MarkKind[]).map((kind) => (
              <tr key={kind} data-review-help-mark={kind}>
                <td>
                  <Chip className={MARK_TONE[kind]}>{MARK_LABEL[kind]}</Chip>
                </td>
                <td>{MARK_MEANING[kind]}</td>
              </tr>
            ))}
          </Rows>
          <p data-review-help-benign>
            <span className="font-medium">Non-zero, likely benign.</span> Status 1 from{" "}
            {BENIGN_COMMANDS.map((name, index) => (
              <span key={name}>
                {index > 0 ? ", " : ""}
                <C>{name}</C>
              </span>
            ))}{" "}
            means "no match" or "differs", not a failure. The same goes for commands that only ask whether a program exists:{" "}
            {PROBE_COMMANDS.map((name, index) => (
              <span key={name}>
                {index > 0 ? ", " : ""}
                <C>{name}</C>
              </span>
            ))}
            . The command that counts is the last one of a pipeline. Any other status from these commands is still a failure.
          </p>
          <p className="font-medium">A count is never a bare guess</p>
          <Rows head={["You see", "Meaning"]}>
            <tr data-review-help-count="exact">
              <td className="whitespace-nowrap">
                <C>3</C>, "3 failed steps"
              </td>
              <td>Exact. The exit status of every command is recorded.</td>
            </tr>
            <tr data-review-help-count="at-least">
              <td className="whitespace-nowrap">
                <C>3+</C>, "at least 3"
              </td>
              <td>A lower bound. Some commands have no recorded status (one that was still running, say), so there may be more. The trial page says for how many commands the status is recorded.</td>
            </tr>
            <tr data-review-help-count="not-known">
              <td className="whitespace-nowrap">
                <C>n/a</C>, "not known"
              </td>
              <td>
                Not known, and never shown as 0. Either "{UNAVAILABLE_NOTE}", or "{TOOLS_NOT_RECOGNISED_NOTE}".
              </td>
            </tr>
            <tr data-review-help-count="no-trajectory">
              <td className="whitespace-nowrap">no trajectory</td>
              <td>The trial has no trajectory file (it stopped before the agent ran, for one). There is nothing to count or to check.</td>
            </tr>
            <tr data-review-help-count="unreadable">
              <td className="whitespace-nowrap">unreadable</td>
              <td>The trial's files could not be read. Point at the word for the reason. "Retry" reads it again.</td>
            </tr>
            <tr data-review-help-count="pending">
              <td className="whitespace-nowrap">
                <C>…</C>, running
              </td>
              <td>The trial is still being read, or has not finished. Lists fill in as trials are read, a few at a time.</td>
            </tr>
          </Rows>
          <p className="font-medium">Where exit status comes from</p>
          <p>
            An ATIF v2.0 file records each command's exit status itself. For an ATIF v1 file the status is read by a named rule for the agent that wrote it. An agent with no
            rule here gives "n/a". The line "Marks from:" under a trial's bar of steps names the rule that was used.
          </p>
          <Rows head={["Agent", "Rule", "What is read"]}>
            {rules.flatMap((profile) =>
              profile.rules.length === 0
                ? [
                    <tr key={profile.agent} data-review-help-rule={profile.agent}>
                      <td className="whitespace-nowrap font-mono text-xs">{profile.agentNames.join(", ")}</td>
                      <td colSpan={2} className="text-muted-foreground">
                        No rule: this agent records no exit status, so its trials show "n/a".
                      </td>
                    </tr>,
                  ]
                : profile.rules.map((rule, index) => (
                    <tr key={rule.id} data-review-help-rule={rule.id}>
                      <td className="whitespace-nowrap font-mono text-xs">{index === 0 ? profile.agentNames.join(", ") : ""}</td>
                      <td>{rule.label.replace(/^rule: /, "")}</td>
                      <td className="text-muted-foreground">{rule.reads}</td>
                    </tr>
                  )),
            )}
          </Rows>
        </Section>

        <Section id="flags">
          <p>
            A flag is a place for a reviewer to look. It is raised from a recorded command or file action, and it is not a finding: ordinary work raises every one of them
            too. Read the step before drawing a conclusion. What a program does once it runs leaves no trace in a trajectory and is not flagged.
          </p>
          <div className="space-y-3">
            {FLAG_KINDS.map((kind) => {
              const about = FLAG_DESCRIPTIONS[kind];
              return (
                <div key={kind} className="rounded-md border px-2.5 py-2" data-review-help-flag={kind}>
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span className="font-medium">{about.title}</span>
                    <span className="font-mono text-xs text-muted-foreground">flag:{kind}</span>
                  </div>
                  <div>{about.meaning}</div>
                  <div className="text-muted-foreground">Why it may be nothing: {about.caveat}</div>
                </div>
              );
            })}
          </div>
          <p>
            "Same command many times" is raised at {DEFAULT_REPEAT_THRESHOLD} runs of one command. "Repeated the same action" is raised when the same action gives the same
            output {DEFAULT_LOOP_THRESHOLD} times in a row.
          </p>
          <Rows head={["Tone", "Meaning"]}>
            {SEVERITY_ORDER.map((severity) => (
              <tr key={severity} data-review-help-severity={severity}>
                <td>
                  <Chip className={FLAG_TONE[severity]}>⚑ {SEVERITY_WORDS[severity]}</Chip>
                </td>
                <td>{SEVERITY_MEANING[severity]} The tone says where to start, not what was found.</td>
              </tr>
            ))}
          </Rows>
          <p>
            A flag chip has a dashed outline, so it is not taken for a failure mark (solid). "Not checked" and "n/a" mean the trial could not be checked for some or all
            kinds, with the reason. That is never shown as "No flags". A count with a plus, like <C>2+</C>, is of what could be checked.
          </p>
        </Section>

        <Section id="files">
          <p>
            The Files changed tab rebuilds what the agent created, edited and deleted from the trajectory: from its file tools, and from the text of its shell commands.
            Every change links to the step it happened at.
          </p>
          <Rows head={["Letter", "Meaning"]}>
            {(Object.keys(STATUS_LETTER) as (keyof typeof STATUS_LETTER)[]).map((status) => (
              <tr key={status} data-review-help-file-status={status}>
                <td className={cn("font-mono", STATUS_TONE[status])}>{STATUS_LETTER[status]}</td>
                <td>The file was {status === "added" ? "created" : status === "modified" ? "edited" : "deleted"} during the trial.</td>
              </tr>
            ))}
          </Rows>
          <p className="font-medium">How sure the tool is of each change</p>
          <Rows head={["Label", "Meaning"]}>
            {(Object.keys(CONFIDENCE_MEANING) as Confidence[]).map((confidence) => (
              <tr key={confidence} data-review-help-confidence={confidence}>
                <td>
                  <Chip className={confidence === "exact" ? "text-muted-foreground" : "border-warning/30 bg-warning/10 text-warning"}>{CONFIDENCE_LABEL[confidence]}</Chip>
                </td>
                <td>{CONFIDENCE_MEANING[confidence]}</td>
              </tr>
            ))}
            {(Object.keys(OUTCOME_MEANING) as ChangeOutcome[]).map((outcome) => (
              <tr key={outcome} data-review-help-outcome={outcome}>
                <td>{OUTCOME_LABEL[outcome] ? <Chip className="border-warning/30 bg-warning/10 text-warning">{OUTCOME_LABEL[outcome]}</Chip> : <span className="text-muted-foreground">(no label)</span>}</td>
                <td>{OUTCOME_MEANING[outcome]}</td>
              </tr>
            ))}
          </Rows>
          <p>
            "Final content known" means the whole file could be rebuilt. Then, if the trial saved a copy of the file under <C>artifacts/</C>, the two are compared: "matches
            the saved artifact" or "does not match the saved artifact". Without a saved copy there is nothing to compare with, and nothing is said.
          </p>
          <p>Limit: only what the trajectory records is listed. Files written by a program the agent ran (an install, a build, a training run) are not visible.</p>
        </Section>

        <Section id="compare">
          <p>
            "Compare with…" on a trial opens the comparison page. First it sets the trial against the passing trials of its task; pick a second trial there to line the two
            up action by action. Only trials of the same task are compared. To compare across jobs, start the tool on the folder that holds both.
          </p>
          <ul className="list-disc space-y-1 pl-5">
            <li>"The first N actions are the same" and "They diverge at": the first action that differs, on each side.</li>
            <li>
              Against passing trials: "passing" means a reward of exactly 1 and no error. At most the {COHORT_CAP} most recent are compared, and the page says how many were
              found, compared and read.
            </li>
            <li>
              "What most passing trials did that this one did not" lists actions in at least {Math.round(DEFAULT_COHORT_SHARE * 100)}% of the passing trials that have any
              actions.
            </li>
            <li>Limit: actions are compared by what was typed. The same work worded differently counts as different. The lists say what was typed, not what was achieved.</li>
          </ul>
        </Section>

        <Section id="notes">
          <p>
            A note sits on a step. "Add note" on a step writes one; "Notes (N)" above the steps lists, exports and imports them. A note holds up to{" "}
            {NOTE_TEXT_LIMIT.toLocaleString()} characters and may carry one label:
          </p>
          <p className="flex flex-wrap gap-1.5" data-review-help-note-labels>
            {NOTE_LABELS.map((label) => (
              <Chip key={label}>{label}</Chip>
            ))}
          </p>
          <p>Your verdict is your own call on the trial, kept apart from its reward. It is set in the bar at the bottom of every trial page, with a reason of up to {VERDICT_TEXT_LIMIT} characters.</p>
          <Rows head={["Verdict", "Meaning"]}>
            {VERDICT_VALUES.map((value) => (
              <tr key={value} data-review-help-verdict={value}>
                <td className={cn("whitespace-nowrap", VERDICT_TONE[value])}>{value}</td>
                <td>{VERDICT_MEANING[value]}</td>
              </tr>
            ))}
          </Rows>
          <ul className="list-disc space-y-1 pl-5">
            <li>The line beside the verdict says where notes are kept, "Saving…" while a save is on its way, and "Not saved" with the reason and a Retry when one failed.</li>
            <li>With one trial open in two tabs, a save never writes over what the other tab saved: it is merged in first, so neither tab's notes are lost, and the page says when that happened.</li>
            <li>A change is saved a moment after you make it, and at once when you leave the page. While a change is not saved yet, the browser asks before the page is closed.</li>
            <li>
              Export writes a notes file. A file named <C>{NOTES_FILE_NAME}</C> placed in a trial folder is shown, read-only, to everyone who opens that trial. Import adds a
              file's notes to yours and never replaces one.
            </li>
          </ul>
        </Section>

        <Section id="queue">
          <p>
            The review queue lists every trial of a job (or of all jobs) with its result, failures, flags, your verdict and your notes. A query narrows it; "Next unreviewed"
            goes to the next trial without a verdict; "Export verdicts" saves the list as JSONL or CSV.
          </p>
          <p data-review-help-query-summary>{QUERY_HELP.summary}</p>
          <Rows head={["Field", "What it matches"]}>
            {QUERY_HELP.fields.map((field) => (
              <tr key={field.name} data-review-help-query-field={field.name}>
                <td className="font-mono text-xs whitespace-nowrap">{field.name}:</td>
                <td>{field.description}</td>
              </tr>
            ))}
          </Rows>
          <Rows head={["Example", "Meaning"]}>
            {QUERY_HELP.examples.map((example) => (
              <tr key={example.query} data-review-help-query-example>
                <td className="font-mono text-xs">{example.query}</td>
                <td>{example.meaning}</td>
              </tr>
            ))}
          </Rows>
          <ul className="list-disc space-y-1 pl-5">
            {QUERY_HELP.notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
            <li>Flag names for <C>flag:</C> are listed under Flags above. Verdicts for <C>verdict:</C> are listed under Notes and verdicts.</li>
            <li>In the export, a count that is only a lower bound is written as "at least", and a value that is not known is left empty. It is never written as 0.</li>
          </ul>
        </Section>

        <Section id="triage">
          <p>
            "Triage failures" on a job groups its unsuccessful trials by the most specific cause on record, largest group first, and lists the flags raised across the job.
          </p>
          <Rows head={["Grouped by", "Meaning"]}>
            {(Object.keys(BASIS_MEANING) as SignatureBasis[]).map((basis) => (
              <tr key={basis} data-review-help-basis={basis}>
                <td className="whitespace-nowrap">{SIGNATURE_BASIS_LABEL[basis]}</td>
                <td>{BASIS_MEANING[basis]}</td>
              </tr>
            ))}
          </Rows>
          <ul className="list-disc space-y-1 pl-5">
            <li>Passed means a single reward of exactly 1. Unsuccessful means an error, or a single reward of exactly 0.</li>
            <li>"No verdict": any other trial (no reward, a reward between 0 and 1, several named rewards). It is not counted as passed or as failed.</li>
            <li>"Could not be read": whether the trial passed is not known, so it is in no other count. "Try again" reads it again.</li>
            <li>While trials are still being read, the counts say "so far".</li>
          </ul>
        </Section>

        <Section id="playback">
          <p>
            Play back steps through a trial like a recording. Each step is shown for a time that follows the real gap to the next one, shortened so a long trial plays in a
            sensible time. Speeds:{" "}
            {PLAYBACK_SPEEDS.map((speed, index) => (
              <span key={speed}>
                {index > 0 ? ", " : ""}
                <C>{speed}x</C>
              </span>
            ))}
            . Play back pauses when you leave the Trajectory tab.
          </p>
          <p>
            "Copy link" on a step copies an address that opens the trial at that step. The address bar also names the current step as you move, and keeps it when you switch
            tabs or reload. On your own computer the link works for you while the tool runs; on a share it works for anyone who can open the share.
          </p>
        </Section>

        <Section id="keys">
          <div className="grid gap-4 sm:grid-cols-2">
            {KEYS.map((group) => (
              <div key={group.where}>
                <div className="mb-1 font-medium">{group.where}</div>
                <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1" data-review-help-keys={group.where}>
                  {group.keys.map((item) => (
                    <div key={item.key} className="contents">
                      <dt>
                        <kbd className="rounded-sm border bg-muted px-1 font-mono text-xs whitespace-nowrap">{item.key}</kbd>
                      </dt>
                      <dd>{item.does}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            ))}
          </div>
          <p className="text-muted-foreground">Keys do nothing while you type in a box. Harbor's own viewer keys (the arrow keys between trials, Esc to go up a level) still work.</p>
        </Section>

        <Section id="data">
          {ON_SHARE ? (
            <ul className="list-disc space-y-1 pl-5" data-review-help-data="share">
              <li>This is a shared page. The trial files were uploaded by the person who shared them and are read from the share server.</li>
              <li>Nothing you do here is saved on the server. Your notes, verdicts and guide progress are kept in this browser only. Export notes to keep them.</li>
              <li>The page loads only from this server: no outside fonts, scripts or images.</li>
            </ul>
          ) : (
            <ul className="list-disc space-y-1 pl-5" data-review-help-data="local">
              <li>The app runs on this computer, on 127.0.0.1. It reads the folder you named and does not contact the network. The page loads only from itself: no outside fonts, scripts or images.</li>
              <li>
                The only thing the app writes is your notes, your verdicts and your progress in the guide. They go to the notes folder, never into a trial folder.{" "}
                <span data-review-help-notes-home>{notesHomeText(home) || "Where they are kept is being asked."}</span>
                {home?.kind === "store" ? (
                  <>
                    {" "}
                    One file per trial, and <C>@prefs.json</C> for the guide.
                  </>
                ) : null}
              </li>
              <li>Your name for notes (optional) and whether the guide is open are kept in this browser.</li>
              <li>
                Two kinds of command do contact the network, and only when you run them: <C>fetch</C> talks to Harbor Hub to download a trial or a job, and the sharing
                commands (<C>login</C>, <C>share</C>, <C>shares</C>) talk to the share server you signed in to.
              </li>
              <li>Trial content is never run. A page a trial saved is shown as text, and everything from a trial is shown as plain text.</li>
            </ul>
          )}
        </Section>

        <Section id="sharing">
          <p>
            Sharing is separate from reviewing and happens only when you run <C>trajectory-review share</C>. No public share server is run yet: you need the address of one
            someone runs for you, and an API key for it.
          </p>
          <ul className="list-disc space-y-1 pl-5">
            <li>What is sent: the files of the one trial folder or job folder you name, as they are. Symbolic links are left out. Nothing else on this computer is sent.</li>
            <li>Your notes are not sent, unless you add one trial's exported notes file with <C>--notes</C>.</li>
            <li>Before anything is sent, the files are scanned for likely secrets (keys, tokens), the result is shown, and you type "share" to go on.</li>
            <li>
              Who can open the link: <C>private</C> (the default), only you, signed in. <C>unlisted</C>, anyone who has the link. <C>public</C>, anyone, and it is listed on
              the server.
            </li>
            <li>
              <C>trajectory-review shares</C> lists what you shared, changes who can open one, or deletes one. A deleted share's link stops working and its files are removed
              from the server.
            </li>
          </ul>
        </Section>

        <Section id="commands">
          {ON_SHARE && <p className="text-muted-foreground">These are commands of the tool on your own computer.</p>}
          <CommandList />
        </Section>

        <Section id="limits">
          <p>What the tool cannot know, and how it says so:</p>
          <ul className="list-disc space-y-1 pl-5">
            <li>It reads what the trajectory recorded. A command's exit status that was not recorded is "n/a" or "at least", never 0.</li>
            <li>A failed test is known by name only when the verifier wrote <C>ctrf.json</C>. Otherwise the strip shows the verifier's last lines as they are.</li>
            <li>File changes are those of the agent's file tools and of the text of its shell commands. What a program did once it ran is not visible.</li>
            <li>Flags come from the text of commands and from file paths. A flag does not show intent, and no flag does not show its absence when a trial is "not checked".</li>
            <li>Comparison is by what was typed, not by what it achieved.</li>
            <li>Reward and error are the trial's own record. The tool makes a pass or fail call only for a single reward of exactly 1 or 0.</li>
            <li>No model reads the trial or writes any of these words. Every line comes from a fixed rule, and "Marks from:" names the rule.</li>
            <li>A long list is read a few trials at a time. Until it is done, counts say "so far" or "read N of M", and export waits.</li>
          </ul>
        </Section>
      </div>
    </div>
  );
}
