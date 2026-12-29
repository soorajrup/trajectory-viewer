/**
 * Reader correctness on real trials.
 *
 * Runs over every trial under <repo>/samples/jobs/<job>/<trial>/ (downloaded
 * with `harbor hub trial download`; the folder is not kept in git, so this
 * suite is skipped when it is absent). For each trial the step count,
 * tool-call count and step ids read by the library must equal what the
 * trial's own trajectory file holds.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { buildStrip, fileChanges, flattenActions, indexFailures, readTrajectory } from '../src/index';

const JOBS = resolve(__dirname, '../../../samples/jobs');

interface Sample {
  name: string;
  dir: string;
}

function samples(): Sample[] {
  if (!existsSync(JOBS)) return [];
  const out: Sample[] = [];
  for (const job of readdirSync(JOBS)) {
    const jobDir = join(JOBS, job);
    if (!statSync(jobDir).isDirectory()) continue;
    for (const trial of readdirSync(jobDir)) {
      const dir = join(jobDir, trial);
      if (existsSync(join(dir, 'agent', 'trajectory.json'))) out.push({ name: `${job}/${trial}`, dir });
    }
  }
  return out;
}

const found = samples();

describe.skipIf(found.length === 0)('real sample trials', () => {
  const rows: Record<string, unknown>[] = [];

  for (const sample of found) {
    it(`reads ${sample.name} with the counts its own file holds`, () => {
      const raw = JSON.parse(readFileSync(join(sample.dir, 'agent', 'trajectory.json'), 'utf8'));
      const result = JSON.parse(readFileSync(join(sample.dir, 'result.json'), 'utf8'));
      const rawSteps: any[] = raw.steps;
      const rawToolCalls = rawSteps.reduce((sum, step) => sum + (step.tool_calls?.length ?? 0), 0);

      const model = readTrajectory(raw, { agentName: raw.agent?.name });

      expect(model.steps.length).toBe(rawSteps.length);
      expect(model.steps.map((step) => step.stepId)).toEqual(rawSteps.map((step) => step.step_id));
      expect(flattenActions(model).length).toBe(rawToolCalls);
      expect(model.format.version).toBe(raw.schema_version);

      const resultLike = {
        reward: result.verifier_result?.rewards ?? null,
        exceptionType: result.exception_info?.exception_type ?? null,
        exceptionMessage: result.exception_info?.exception_message ?? null,
        verifierRan: result.verifier_result != null,
      };
      const failures = indexFailures(model, resultLike);
      const strip = buildStrip(model, failures, resultLike);
      const files = fileChanges(model);

      // The landing step must be a step of this trial.
      expect(model.steps.some((step) => step.stepId === strip.landingStepId)).toBe(true);
      // Unknown must never read as a clean zero.
      if (failures.availability === 'unavailable') {
        expect(failures.marks.every((mark) => mark.kind === 'exception')).toBe(true);
      }

      rows.push({
        trial: sample.name.split('/')[1],
        format: model.format.version,
        agent: model.agent.name,
        steps: model.steps.length,
        actions: rawToolCalls,
        reward: JSON.stringify(resultLike.reward),
        exception: resultLike.exceptionType ?? '',
        availability: failures.availability,
        status: `${failures.commandsWithStatus}/${failures.commandCount}`,
        failures: failures.failureCount,
        strip: strip.case,
        lands: strip.landingStepId,
        files: files.files.length,
        attempted: files.attempted.length,
        source: failures.source,
      });
    });
  }

  // Where a trial also has an ATIF v2.0 file, the v2.0 reading must agree with
  // the v1 reading of the same trial (the design's check for v2.0 samples).
  for (const sample of found) {
    const v2Path = join(sample.dir, 'agent', 'trajectory.atif.jsonl');
    it.skipIf(!existsSync(v2Path))(`reads the v2.0 file of ${sample.name} the same as its v1 file`, () => {
      const raw = JSON.parse(readFileSync(join(sample.dir, 'agent', 'trajectory.json'), 'utf8'));
      const hints = { agentName: raw.agent?.name };
      const v1 = readTrajectory(raw, hints);
      const v2 = readTrajectory(readFileSync(v2Path, 'utf8'), hints);

      expect(v2.format.major).toBe(2);
      expect(v2.steps.map((step) => step.stepId)).toEqual(v1.steps.map((step) => step.stepId));
      expect(flattenActions(v2).map((action) => action.name)).toEqual(flattenActions(v1).map((action) => action.name));

      const failuresV1 = indexFailures(v1);
      const failuresV2 = indexFailures(v2);
      expect(failuresV2.availability).toBe(failuresV1.availability);
      expect(failuresV2.marks.map((mark) => [mark.stepId, mark.kind])).toEqual(
        failuresV1.marks.map((mark) => [mark.stepId, mark.kind]),
      );
      expect(fileChanges(v2).files.map((file) => [file.path, file.status])).toEqual(
        fileChanges(v1).files.map((file) => [file.path, file.status]),
      );
    });
  }

  it('prints the table', () => {
    console.log(rows.map((row) => JSON.stringify(row)).join("\n"));
    expect(rows.length).toBe(found.length);
  });
});
