// Review build: loads one trial into the analysis library. This file is ours.

import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import {
  buildStrip,
  indexFailures,
  readTrajectory,
  type FailureIndex,
  type Strip,
  type TrialModel,
  type TrialResultLike,
} from "@review/analysis";

import {
  fetchTrajectory,
  fetchTrialFiles,
  fetchVerifierOutput,
  trialRawFileUrl,
} from "~/lib/api";
import type { Trajectory, TrialResult } from "~/lib/types";

export const V2_PATH = "agent/trajectory.atif.jsonl";

/**
 * The trial's ATIF v2.0 file as text.
 *
 * Read through Harbor's raw-file route: its ordinary file route refuses text
 * over a size limit, and a v2.0 trajectory of a long trial is larger than that.
 */
export async function fetchV2Text(
  jobName: string,
  trialName: string,
  step?: string | null,
): Promise<string> {
  const response = await fetch(trialRawFileUrl(jobName, trialName, V2_PATH, step));
  if (!response.ok) throw new Error(`the v2.0 file could not be loaded (HTTP ${response.status})`);
  return response.text();
}

export interface TrialReview {
  status: "loading" | "ready" | "none" | "error";
  /** Why the trajectory could not be read, when status is "error". */
  error?: string;
  model?: TrialModel;
  failures?: FailureIndex;
  strip?: Strip;
  /** Which file the analysis was read from. */
  readFrom?: "ATIF v2.0 file" | "ATIF v1 file";
  /** Set when the trial has a v2.0 file that could not be used, so the v1 file was read instead. */
  v2Problem?: string;
  /** Which trial this is, when it was loaded for a page (notes are kept per job and trial). */
  target?: { jobName: string; trialName: string; step: string | null };
}

/** The parts of Harbor's trial result the analysis uses. */
export function resultOf(
  trial: Pick<TrialResult, "verifier_result" | "exception_info"> | null | undefined,
): TrialResultLike | undefined {
  if (!trial) return undefined;
  const rewards = trial.verifier_result?.rewards ?? null;
  return {
    reward: rewards as TrialResultLike["reward"],
    exceptionType: trial.exception_info?.exception_type ?? null,
    exceptionMessage: trial.exception_info?.exception_message ?? null,
    verifierRan: trial.verifier_result != null,
  };
}

/**
 * The verifier's verdict in a few lines, for the strip.
 *
 * Real verifier logs open with setup noise (package installs), so the first
 * lines say nothing. When the verifier wrote structured test results (CTRF),
 * the failed tests are listed from those; otherwise the last lines of the log
 * are used, which is where test runners print their summary.
 */
export function verifierDigest(
  output: { stdout: string | null; ctrf: string | null } | null | undefined,
): string | undefined {
  if (!output) return undefined;
  if (output.ctrf) {
    try {
      const results = JSON.parse(output.ctrf)?.results;
      const summary = results?.summary;
      const tests: { name?: string; status?: string; message?: string }[] = results?.tests ?? [];
      if (summary && typeof summary.tests === "number") {
        const failed = tests.filter((test) => test.status === "failed");
        const lines = [`Verifier tests: ${summary.failed ?? failed.length} failed, ${summary.passed ?? 0} passed of ${summary.tests}`];
        for (const test of failed.slice(0, 4)) {
          const message = (test.message ?? "").split("\n").find((line) => line.trim()) ?? "";
          lines.push(`FAILED ${test.name ?? "(unnamed test)"}${message ? ` - ${message.trim().slice(0, 160)}` : ""}`);
        }
        return lines.join("\n");
      }
    } catch {
      // Fall through to the log tail.
    }
  }
  const tail = (output.stdout ?? "").split("\n").filter((line) => line.trim());
  return tail.length ? tail.slice(-5).join("\n") : undefined;
}

/** Read a trajectory with the analysis library; a v2.0 file wins when the trial has one. */
export function analyse(
  v1: Trajectory | object | null | undefined,
  v2Text: string | null | undefined,
  agentName: string | null | undefined,
  result: TrialResultLike | undefined,
  verifierOutput: string | undefined,
): TrialReview {
  const hints = { agentName: agentName ?? undefined };
  try {
    let model: TrialModel;
    let readFrom: TrialReview["readFrom"];
    if (v2Text) {
      model = readTrajectory(v2Text, hints);
      readFrom = "ATIF v2.0 file";
    } else if (v1) {
      model = readTrajectory(v1 as object, hints);
      readFrom = "ATIF v1 file";
    } else {
      return { status: "none" };
    }
    const failures = indexFailures(model, result);
    const strip = buildStrip(model, failures, result, verifierOutput);
    return { status: "ready", model, failures, strip, readFrom };
  } catch (cause) {
    const line = (cause as { line?: number } | null)?.line;
    const message = cause instanceof Error ? cause.message : String(cause);
    return {
      status: "error",
      error: line ? `${message} (line ${line})` : message,
    };
  }
}

export function useTrialReview(args: {
  jobName: string;
  trialName: string;
  step: string | null;
  /** The trajectory the page already holds; fetched here when not given. */
  trajectory?: Trajectory | null;
  trial: TrialResult | null | undefined;
  agentName?: string | null;
  enabled?: boolean;
}): TrialReview {
  const { jobName, trialName, step, trial, enabled = true } = args;

  // Same query keys as the trial page, so these are cache hits there.
  const fetched = useQuery({
    queryKey: ["trajectory", jobName, trialName, step],
    queryFn: () => fetchTrajectory(jobName, trialName, step),
    enabled: enabled && args.trajectory === undefined,
  });
  const trajectory = args.trajectory === undefined ? fetched.data : args.trajectory;

  const files = useQuery({
    queryKey: ["trial-files", jobName, trialName, step],
    queryFn: () => fetchTrialFiles(jobName, trialName, step),
    enabled,
  });
  const hasV2 = files.data?.some((file) => file.path === V2_PATH) ?? false;

  const v2 = useQuery({
    queryKey: ["review-v2", jobName, trialName, step, trial?.finished_at ?? null],
    queryFn: () => fetchV2Text(jobName, trialName, step),
    enabled: enabled && hasV2,
    staleTime: Infinity,
    retry: false,
  });

  const verifier = useQuery({
    queryKey: ["verifier-output", jobName, trialName, step],
    queryFn: () => fetchVerifierOutput(jobName, trialName, step),
    enabled,
    retry: false,
  });

  const agentName = args.agentName ?? trial?.agent_info?.name ?? null;
  const verifierText = useMemo(() => verifierDigest(verifier.data), [verifier.data]);
  const waiting =
    (args.trajectory === undefined && fetched.isLoading) ||
    files.isLoading ||
    (hasV2 && v2.isLoading);

  return useMemo<TrialReview>(() => {
    if (!enabled) return { status: "none" };
    if (waiting) return { status: "loading" };
    const target = { jobName, trialName, step };
    const review = { ...analyse(trajectory, hasV2 ? v2.data : null, agentName, resultOf(trial), verifierText), target };
    if (hasV2 && v2.isError && review.status === "ready") {
      return { ...review, v2Problem: v2.error instanceof Error ? v2.error.message : String(v2.error) };
    }
    return review;
  }, [enabled, waiting, trajectory, hasV2, v2.data, v2.isError, v2.error, agentName, trial, verifierText, jobName, trialName, step]);
}
