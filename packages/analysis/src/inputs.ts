/**
 * Turning a trial's own files into what the analysis functions take.
 *
 * The web app and the command-line tool both read Harbor's `result.json` and
 * the verifier's output. They must read them the same way, or the same trial
 * would be described differently in the two places, so the reading lives here.
 */

import type { TrialResultLike } from './failures';

/** The parts of Harbor's trial result (`result.json`) that the analysis uses. */
export interface HarborResultParts {
  verifier_result?: { rewards?: Record<string, number> | number | null } | null;
  exception_info?: { exception_type?: string | null; exception_message?: string | null } | null;
}

export function resultFromHarbor(result: HarborResultParts | null | undefined): TrialResultLike | undefined {
  if (!result) return undefined;
  const rewards = result.verifier_result?.rewards ?? null;
  return {
    reward: rewards as TrialResultLike['reward'],
    exceptionType: result.exception_info?.exception_type ?? null,
    exceptionMessage: result.exception_info?.exception_message ?? null,
    verifierRan: result.verifier_result != null,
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
  output: { stdout?: string | null; ctrf?: string | null } | null | undefined,
): string | undefined {
  if (!output) return undefined;
  if (output.ctrf) {
    try {
      const results = JSON.parse(output.ctrf)?.results;
      const summary = results?.summary;
      const tests: { name?: string; status?: string; message?: string }[] = results?.tests ?? [];
      if (summary && typeof summary.tests === 'number') {
        const failed = tests.filter((test) => test.status === 'failed');
        const lines = [`Verifier tests: ${summary.failed ?? failed.length} failed, ${summary.passed ?? 0} passed of ${summary.tests}`];
        for (const test of failed.slice(0, 4)) {
          const message = (test.message ?? '').split('\n').find((line) => line.trim()) ?? '';
          lines.push(`FAILED ${test.name ?? '(unnamed test)'}${message ? ` - ${message.trim().slice(0, 160)}` : ''}`);
        }
        return lines.join('\n');
      }
    } catch {
      // Fall through to the log tail.
    }
  }
  const tail = (output.stdout ?? '').split('\n').filter((line) => line.trim());
  return tail.length ? tail.slice(-5).join('\n') : undefined;
}
