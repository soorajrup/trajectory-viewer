// Review build: the small "What is this?" links that open the help page at the right section. Ours.

import { Link } from "react-router";

import { cn } from "~/lib/utils";

/** The sections of the help page, by id. A link names one of these, so a renamed section is a type error. */
export const HELP_SECTIONS = {
  "get-trials": "Get your trials",
  strip: "The strip at the top of a trial",
  counts: "Failure marks and counts",
  flags: "Flags",
  files: "Files changed",
  compare: "Comparing trials",
  notes: "Notes and verdicts",
  queue: "The review queue and queries",
  triage: "Triage",
  playback: "Play back and step links",
  keys: "Keys",
  data: "Where your data is",
  sharing: "Sharing",
  commands: "Commands",
  limits: "Limits",
} as const;

export type HelpSection = keyof typeof HELP_SECTIONS;

export function helpTo(section?: HelpSection): { pathname: string; hash?: string } {
  return section ? { pathname: "/help", hash: `#${section}` } : { pathname: "/help" };
}

/**
 * "What is this?" beside something the app shows. `compact` draws only a
 * question mark (for a column header); its name for a screen reader is still
 * the whole question.
 */
export function HelpLink({ section, about, compact = false, className }: { section: HelpSection; about: string; compact?: boolean; className?: string }) {
  return (
    <Link
      to={helpTo(section)}
      aria-label={`What is this? Help on ${about}`}
      title={`What is this? Help on ${about}`}
      // A click on the link is the link's own: a table header or row around it must not also act on it.
      onClick={(event) => event.stopPropagation()}
      className={cn(
        "rounded-sm text-xs font-normal text-muted-foreground underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
        compact && "inline-flex size-4 items-center justify-center rounded-full border no-underline",
        className,
      )}
      data-review-help-link={section}
    >
      {compact ? "?" : "What is this?"}
    </Link>
  );
}
