// Review build: what the agent changed on disk, with how sure that is. Ours.

import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import {
  artifactPathFor,
  fileChanges,
  parseArtifactManifest,
  type FileChange,
  type FileSummary,
} from "@review/analysis";

import { Button } from "~/components/ui/button";
import { fetchTrialFile, fetchTrialFiles } from "~/lib/api";
import type { TrialResult } from "~/lib/types";
import { cn } from "~/lib/utils";

import { did } from "./events";
import { HelpLink } from "./help-link";
import { useTrialReview } from "./use-review";
import { JUMP_EVENT } from "./use-review-view";

export const STATUS_LETTER: Record<FileSummary["status"], string> = { added: "A", modified: "M", deleted: "D" };
export const STATUS_TONE: Record<FileSummary["status"], string> = {
  added: "text-success",
  modified: "text-warning",
  deleted: "text-destructive",
};

export const CONFIDENCE_LABEL: Record<FileChange["confidence"], string> = {
  exact: "exact",
  inferred: "inferred",
  "touched-unknown": "touched, content unknown",
};

export const OUTCOME_LABEL: Record<FileChange["outcome"], string | null> = {
  applied: null,
  "attempted-not-applied": "attempted, not applied",
  "outcome-not-recorded": "from tool arguments, outcome not recorded",
};

function DiffBlock({ diff }: { diff: string }) {
  return (
    <pre className="overflow-auto border-t font-mono text-xs leading-relaxed">
      {diff.split("\n").map((line, index) => {
        const added = line.startsWith("+") && !line.startsWith("+++");
        const removed = line.startsWith("-") && !line.startsWith("---");
        const meta = line.startsWith("@@") || line.startsWith("+++") || line.startsWith("---");
        return (
          <span
            key={index}
            className={cn(
              "block px-3",
              added && "bg-success/10",
              removed && "bg-destructive/10",
              meta && "text-muted-foreground",
            )}
          >
            {line || " "}
          </span>
        );
      })}
    </pre>
  );
}

function ChangeCard({ change, onOpenStep }: { change: FileChange; onOpenStep: (stepId: number) => void }) {
  const outcome = OUTCOME_LABEL[change.outcome];
  return (
    <div className="overflow-hidden rounded-md border" data-review-change={change.confidence}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
        <span className="font-mono">{change.op}</span>
        {change.from && <span className="font-mono text-muted-foreground">from {change.from}</span>}
        <button type="button" className="underline underline-offset-2" onClick={() => onOpenStep(change.stepId)}>
          step {change.stepId}
        </button>
        <span
          className={cn(
            "rounded border px-1.5 font-mono text-xs",
            change.confidence === "exact" ? "text-muted-foreground" : "border-warning/30 bg-warning/10 text-warning",
          )}
        >
          {CONFIDENCE_LABEL[change.confidence]}
        </span>
        {outcome && (
          <span className="rounded border border-warning/30 bg-warning/10 px-1.5 font-mono text-xs text-warning">
            {outcome}
          </span>
        )}
        {(change.linesAdded !== undefined || change.linesDeleted !== undefined) && (
          <span className="ml-auto font-mono text-xs text-muted-foreground">
            +{change.linesAdded ?? 0} −{change.linesDeleted ?? 0}
          </span>
        )}
      </div>
      {change.note && <div className="border-t px-3 py-1.5 text-xs text-muted-foreground">{change.note}</div>}
      {change.diff && change.lineNumbersKnown === false && (
        <div className="border-t px-3 py-1.5 text-xs text-muted-foreground">
          Only the changed text was recorded; where it sits in the file is not known.
        </div>
      )}
      {change.diff && <DiffBlock diff={change.diff} />}
    </div>
  );
}

/**
 * Whether the rebuilt final content of a file equals the copy Harbor saved under
 * the trial's artifacts folder. Shown only when the manifest covers the path
 * and the saved file exists; otherwise there is nothing to compare with.
 */
function ArtifactCheck({
  jobName,
  trialName,
  step,
  file,
}: {
  jobName: string;
  trialName: string;
  step: string | null;
  file: FileSummary;
}) {
  const manifest = useQuery({
    queryKey: ["review-artifact-manifest", jobName, trialName, step],
    queryFn: () => fetchTrialFile(jobName, trialName, "artifacts/manifest.json", step).catch(() => null),
    staleTime: Infinity,
  });
  const files = useQuery({
    queryKey: ["trial-files", jobName, trialName, step],
    queryFn: () => fetchTrialFiles(jobName, trialName, step),
  });
  const savedPath = useMemo(() => {
    if (!file.finalContentKnown || file.status === "deleted") return undefined;
    const path = artifactPathFor(parseArtifactManifest(manifest.data), file.path);
    return path && files.data?.some((item) => item.path === path) ? path : undefined;
  }, [file, manifest.data, files.data]);
  const saved = useQuery({
    queryKey: ["review-artifact", jobName, trialName, step, savedPath],
    queryFn: () => fetchTrialFile(jobName, trialName, savedPath!, step),
    enabled: savedPath !== undefined,
    staleTime: Infinity,
    retry: false,
  });
  if (!savedPath || saved.data === undefined) return null;
  const matches = saved.data === file.finalContent;
  return (
    <span
      className={cn(
        "rounded border px-1.5 font-mono text-xs",
        matches ? "border-success/30 bg-success/10 text-success" : "border-warning/30 bg-warning/10 text-warning",
      )}
      title={`Compared with ${savedPath}`}
      data-review-artifact={matches ? "match" : "mismatch"}
    >
      {matches ? "matches the saved artifact" : "does not match the saved artifact"}
    </span>
  );
}

export function FilesTab({
  jobName,
  trialName,
  step,
  trial,
  hasRecording,
  onOpenReplay,
  onOpenTrajectory,
}: {
  jobName: string;
  trialName: string;
  step: string | null;
  trial: TrialResult;
  /** True when Harbor recorded the workspace for this trial (`harbor run --record`). */
  hasRecording: boolean;
  onOpenReplay: () => void;
  onOpenTrajectory: () => void;
}) {
  const review = useTrialReview({ jobName, trialName, step, trial });
  const changes = useMemo(() => (review.model ? fileChanges(review.model) : null), [review.model]);
  const [selected, setSelected] = useState<string | null>(null);

  // The tab's content is mounted only while the tab is shown.
  useEffect(() => did("open-files"), []);

  const openStep = (stepId: number) => {
    did("file-step-link", { stepId });
    onOpenTrajectory();
    // The trajectory tab has to become visible before it can scroll.
    setTimeout(() => window.dispatchEvent(new CustomEvent(JUMP_EVENT, { detail: stepId })), 60);
  };

  const recordingNote = hasRecording && (
    <div className="mb-4 rounded-md border border-success/30 bg-success/10 px-3 py-2.5 text-sm">
      <span className="font-medium">This trial has an exact workspace recording.</span>{" "}
      <span className="text-muted-foreground">
        The Replay tab shows the recorded file history. The list below is rebuilt from the trajectory and is the weaker source.
      </span>{" "}
      <Button type="button" variant="secondary" size="sm" className="ml-1 h-6 px-2" onClick={onOpenReplay}>
        Open Replay
      </Button>
    </div>
  );

  if (review.status === "loading") {
    return <div className="p-4 text-sm text-muted-foreground">Reading the trajectory…</div>;
  }
  if (review.status === "error") {
    return (
      <div className="p-4 text-sm">
        {recordingNote}
        File changes are not available: the trajectory could not be read ({review.error}).
      </div>
    );
  }
  if (!changes) {
    return (
      <div className="p-4 text-sm text-muted-foreground">
        {recordingNote}
        No trajectory was found for this trial, so there are no file changes to rebuild.
      </div>
    );
  }

  const files = changes.files;
  const current = files.find((file) => file.path === selected) ?? files[0] ?? null;

  return (
    <div className="p-4" data-review-files>
      {recordingNote}
      <div className="mb-3 text-sm text-muted-foreground">
        {files.length} {files.length === 1 ? "file" : "files"} changed by the agent's tools and shell writes, rebuilt from the{" "}
        {review.readFrom ?? "trajectory"}. Side effects of programs it ran (installs, build and training outputs) are not shown.{" "}
        <HelpLink section="files" about="Files changed and its labels" />
      </div>
      {files.length === 0 && changes.attempted.length === 0 ? (
        <div className="rounded-md border px-3 py-6 text-center text-sm text-muted-foreground">
          No file changes were recorded in this trajectory.
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-[minmax(220px,300px)_1fr]">
          <div className="space-y-0.5">
            {files.map((file) => (
              <button
                key={file.path}
                type="button"
                onClick={() => setSelected(file.path)}
                className={cn(
                  "flex w-full items-center gap-2 rounded px-2 py-1 text-left font-mono text-xs hover:bg-muted",
                  current?.path === file.path && "bg-muted",
                )}
                data-review-file={file.status}
              >
                <span className={cn("w-3 shrink-0 text-center", STATUS_TONE[file.status])}>{STATUS_LETTER[file.status]}</span>
                <span className="min-w-0 flex-1 truncate" title={file.path}>
                  {file.path}
                </span>
                <span className="shrink-0 text-muted-foreground">{file.changes.length}</span>
              </button>
            ))}
            {changes.attempted.length > 0 && (
              <div className="mt-3 border-t pt-2 text-xs text-muted-foreground">
                {changes.attempted.length} attempted, not applied (listed below)
              </div>
            )}
          </div>
          <div className="min-w-0 space-y-3">
            {current && (
              <>
                <div className="flex flex-wrap items-baseline gap-x-3 font-mono text-sm">
                  <span>{current.path}</span>
                  <span className="text-xs text-muted-foreground">
                    {current.finalContentKnown
                      ? current.dependsOnUnrecordedOutcome
                        ? "final content rebuilt, resting on a change whose outcome was not recorded"
                        : "final content known"
                      : "final content not recorded"}
                  </span>
                  <ArtifactCheck jobName={jobName} trialName={trialName} step={step} file={current} />
                </div>
                {current.changes.map((change, index) => (
                  <ChangeCard key={`${change.actionId}-${index}`} change={change} onOpenStep={openStep} />
                ))}
              </>
            )}
            {changes.attempted.length > 0 && (
              <div className="space-y-3 pt-2">
                <div className="text-sm font-medium">Attempted, not applied</div>
                {changes.attempted.map((change, index) => (
                  <div key={`attempt-${index}`}>
                    <div className="mb-1 font-mono text-xs text-muted-foreground">{change.path}</div>
                    <ChangeCard change={change} onOpenStep={openStep} />
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
