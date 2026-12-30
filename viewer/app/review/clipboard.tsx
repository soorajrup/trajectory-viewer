// Review build: copying text, and a command line with a Copy button. Ours.

import { useEffect, useRef, useState } from "react";

import { cn } from "~/lib/utils";

/** Copy text; false when the browser did not allow it. */
export async function copyText(text: string): Promise<boolean> {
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

/** A command to run in a terminal, shown as text with a Copy button beside it. */
export function CommandLine({ command, className }: { command: string; className?: string }) {
  const [said, setSaid] = useState<"copied" | "failed" | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  return (
    <div className={cn("flex items-stretch gap-1.5", className)} data-review-command={command}>
      <pre className="min-w-0 flex-1 rounded-md border bg-muted/50 px-2 py-1.5 font-mono text-xs leading-5 break-words whitespace-pre-wrap">
        <code>{command}</code>
      </pre>
      <button
        type="button"
        className="shrink-0 rounded-md border px-2 text-xs text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={`Copy the command: ${command}`}
        onClick={async () => {
          const copied = await copyText(command);
          setSaid(copied ? "copied" : "failed");
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(() => setSaid(null), 2500);
        }}
        data-review-copy-command
      >
        <span aria-live="polite">{said === "copied" ? "Copied" : said === "failed" ? "Not copied: select the text" : "Copy"}</span>
      </button>
    </div>
  );
}
