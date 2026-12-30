/**
 * Agreement on real trials: what the commands print for each sample trial
 * equals what the analysis library returns when it is called directly with
 * the same inputs.
 *
 * The samples (<repo>/samples/jobs/<job>/<trial>/, downloaded with
 * `harbor hub trial download`) are not kept in git; without them this suite
 * is skipped. The check runs twice: through the TypeScript entry point, and
 * through the real `trajectory-review` command (Python, then the bundle) when
 * `uv` and a built bundle are there.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { indexFailures, integrityFlags, readTrajectory } from '../../analysis/src/index';
import type { FailureIndex, IntegrityReport } from '../../analysis/src/index';

import { REPO, cli } from './helpers';

const JOBS = join(REPO, 'samples', 'jobs');
const LAUNCHER = join(REPO, 'launcher');
const BUNDLE = join(LAUNCHER, 'src', 'trajectory_review', 'analysis_cli.mjs');

interface Sample {
  path: string;
  /** Null when the trial has no trajectory file. */
  direct: { index: FailureIndex; report: IntegrityReport } | null;
}

/** The library called directly on one trial folder, with the inputs the trial page gives it. */
function direct(dir: string): Sample['direct'] {
  const v2 = join(dir, 'agent', 'trajectory.atif.jsonl');
  const v1 = join(dir, 'agent', 'trajectory.json');
  if (!existsSync(v2) && !existsSync(v1)) return null;
  const result = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8'));
  const hints = { agentName: result.agent_info?.name };
  const model = existsSync(v2) ? readTrajectory(readFileSync(v2, 'utf8'), hints) : readTrajectory(JSON.parse(readFileSync(v1, 'utf8')), hints);
  const index = indexFailures(model, {
    reward: result.verifier_result?.rewards ?? null,
    exceptionType: result.exception_info?.exception_type ?? null,
    exceptionMessage: result.exception_info?.exception_message ?? null,
    verifierRan: result.verifier_result != null,
  });
  return { index, report: integrityFlags(model) };
}

function samples(): Sample[] {
  if (!existsSync(JOBS)) return [];
  const out: Sample[] = [];
  for (const job of readdirSync(JOBS).sort()) {
    if (job.startsWith('.') || !statSync(join(JOBS, job)).isDirectory()) continue;
    for (const trial of readdirSync(join(JOBS, job)).sort()) {
      const path = join(JOBS, job, trial);
      if (existsSync(join(path, 'result.json'))) out.push({ path, direct: direct(path) });
    }
  }
  return out;
}

const found = samples();

interface Doc {
  results: any[];
  errors: { path: string; message: string }[];
}

/** Every sample trial is in the document once, and says what the library says. */
function check(failures: Doc, flags: Doc): void {
  for (const sample of found) {
    const failure = failures.results.find((entry) => entry.path === sample.path);
    const flag = flags.results.find((entry) => entry.path === sample.path);
    if (sample.direct === null) {
      // Not skipped: named under errors in both documents.
      expect(failure, sample.path).toBeUndefined();
      expect(flag, sample.path).toBeUndefined();
      expect(failures.errors.filter((error) => error.path === sample.path), sample.path).toHaveLength(1);
      expect(flags.errors.filter((error) => error.path === sample.path), sample.path).toHaveLength(1);
      continue;
    }
    const { index, report } = sample.direct;
    expect(failure, sample.path).toBeDefined();
    expect(failure.availability, sample.path).toBe(index.availability);
    expect(failure.source, sample.path).toBe(index.source);
    expect(failure.failureCount, sample.path).toEqual(
      index.availability === 'available'
        ? { exact: index.failureCount, atLeast: index.failureCount }
        : index.availability === 'partial'
          ? { exact: null, atLeast: index.failureCount }
          : { exact: null, atLeast: null },
    );
    expect(failure.commands, sample.path).toEqual({ total: index.commandCount, withStatus: index.commandsWithStatus });
    expect(failure.marks, sample.path).toEqual(index.marks.map((mark) => ({ step: mark.stepId, action: mark.actionId ?? null, kind: mark.kind, detail: mark.detail })));
    expect(failure.firstFailedStep, sample.path).toBe(index.firstFailedStepId ?? null);
    expect(failure.lastFailedStep, sample.path).toBe(index.lastFailedStepId ?? null);

    expect(flag, sample.path).toBeDefined();
    expect(flag.flags, sample.path).toEqual(
      report.flags.map((item) => ({
        kind: item.kind,
        severity: item.severity,
        step: item.stepId,
        action: item.actionId,
        evidence: item.evidence,
        outcome: item.outcome,
        count: item.count ?? null,
        lastStep: item.lastStepId ?? null,
      })),
    );
    expect(flag.notChecked, sample.path).toEqual(report.notChecked);
    for (const [kind, count] of Object.entries(report.summary)) {
      const unchecked = report.notChecked.some((entry) => entry.kind === kind);
      expect(flag.summary[kind], `${sample.path} ${kind}`).toEqual(
        count > 0 ? { status: 'flagged', count, checked: !unchecked } : unchecked ? { status: 'not-checked', count: null, checked: false } : { status: 'none-found', count: 0, checked: true },
      );
    }
  }
  expect(failures.results.length + failures.errors.length).toBe(found.length);
  expect(flags.results.length + flags.errors.length).toBe(found.length);
}

describe.skipIf(found.length === 0)('agreement with the library on real sample trials', () => {
  it('has samples that say something', () => {
    const read = found.filter((sample) => sample.direct !== null);
    expect(read.length).toBeGreaterThan(0);
    console.table(
      found.map((sample) => ({
        trial: sample.path.slice(JOBS.length + 1),
        availability: sample.direct?.index.availability ?? 'no trajectory',
        failures: sample.direct?.index.failureCount ?? null,
        flags: sample.direct?.report.flags.length ?? null,
      })),
    );
  });

  it('the TypeScript entry point prints what the library returns', () => {
    check(cli(['failures', '--json', JOBS]).doc, cli(['flags', '--json', JOBS]).doc);
  });

  const uv = spawnSync('uv', ['--version'], { encoding: 'utf8' }).status === 0;
  const why = !uv ? 'uv is not installed' : !existsSync(BUNDLE) ? 'the bundle is not built (scripts/build-cli.sh)' : null;

  it.skipIf(why !== null)(`\`trajectory-review failures --json\` and \`flags --json\` print what the library returns${why ? ` (skipped: ${why})` : ''}`, () => {
    const command = (name: string): Doc => {
      const ran = spawnSync('uv', ['run', '--project', LAUNCHER, 'trajectory-review', name, '--json', JOBS], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
      expect([0, 1], ran.stderr).toContain(ran.status);
      const doc = JSON.parse(ran.stdout);
      expect(doc.schema).toBe(`trajectory-review/${name}@1`);
      return doc;
    };
    check(command('failures'), command('flags'));
  }, 120_000);
});
