import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect } from 'vitest';

import { run } from '../src/main';

export const FIXTURES = fileURLToPath(new URL('../../analysis/fixtures/', import.meta.url));
export const PACKAGE = fileURLToPath(new URL('..', import.meta.url));
export const REPO = fileURLToPath(new URL('../../..', import.meta.url));

export function fixtureText(name: string): string {
  return readFileSync(join(FIXTURES, name), 'utf8');
}

const made: string[] = [];

/** A new empty folder, removed by `cleanUp`. */
export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'review-cli-'));
  made.push(dir);
  return dir;
}

export function cleanUp(): void {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export interface TrialSpec {
  /** A file of packages/analysis/fixtures, e.g. `v1/codex-fail.trajectory.json`. Placed by its format. */
  fixture?: string;
  /** Trajectory text written as it is, in place of a fixture. */
  v1Text?: string;
  v2Text?: string;
  /** result.json: an object, raw text, or null for a trial that has no result yet. */
  result?: Record<string, unknown> | string | null;
  /** config.json, for a trial with no result. */
  config?: Record<string, unknown>;
  ctrf?: string;
  stdout?: string;
}

/** A result.json as Harbor writes it, as far as the commands read it. */
export function result(task: string, agent: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    task_name: task,
    trial_name: 'unused',
    agent_info: { name: agent, version: '0', model_info: { name: 'model-x', provider: 'p' } },
    started_at: '2026-01-01T00:00:00Z',
    finished_at: '2026-01-01T00:05:00Z',
    ...extra,
  };
}

export const reward = (value: number | Record<string, number>): Record<string, unknown> => ({
  verifier_result: { rewards: typeof value === 'number' ? { reward: value } : value },
});

export const exception = (type: string, message = 'it stopped'): Record<string, unknown> => ({
  exception_info: { exception_type: type, exception_message: message },
});

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** Write one trial folder in the shape `harbor run` leaves, and return its path. */
export function makeTrial(job: string, name: string, spec: TrialSpec): string {
  const dir = join(job, name);
  mkdirSync(join(dir, 'agent'), { recursive: true });
  if (spec.fixture) {
    const file = spec.fixture.endsWith('.jsonl') ? 'trajectory.atif.jsonl' : 'trajectory.json';
    write(join(dir, 'agent', file), fixtureText(spec.fixture));
  }
  if (spec.v1Text !== undefined) write(join(dir, 'agent', 'trajectory.json'), spec.v1Text);
  if (spec.v2Text !== undefined) write(join(dir, 'agent', 'trajectory.atif.jsonl'), spec.v2Text);
  if (spec.result === null || spec.config) write(join(dir, 'config.json'), JSON.stringify(spec.config ?? {}));
  if (spec.result !== null && spec.result !== undefined) {
    write(join(dir, 'result.json'), typeof spec.result === 'string' ? spec.result : JSON.stringify(spec.result));
  }
  if (spec.ctrf !== undefined) write(join(dir, 'verifier', 'ctrf.json'), spec.ctrf);
  if (spec.stdout !== undefined) write(join(dir, 'verifier', 'test-stdout.txt'), spec.stdout);
  return dir;
}

/** The verifier's CTRF results for the given tests. */
export function ctrf(tests: Record<string, 'passed' | 'failed'>): string {
  const list = Object.entries(tests).map(([name, status]) => ({ name, status, message: status === 'failed' ? `assert failed in ${name}` : undefined }));
  const failed = list.filter((test) => test.status === 'failed').length;
  return JSON.stringify({ results: { summary: { tests: list.length, passed: list.length - failed, failed }, tests: list } });
}

export interface Ran {
  code: number;
  out: string;
  err: string;
  /** The one JSON document `--json` printed. */
  doc: { schema: string; generatedBy: string; results: any[]; errors: { path: string; message: string }[] };
}

/** Run the TypeScript entry point with these arguments. */
export function cli(args: string[], io: { colour?: boolean; env?: Record<string, string | undefined> } = {}): Ran {
  const out: string[] = [];
  const err: string[] = [];
  const code = run(args, { out: (text) => out.push(text), err: (text) => err.push(text), ...io });
  const ran = { code, out: out.join('\n'), err: err.join('\n') } as Ran;
  Object.defineProperty(ran, 'doc', {
    get: () => {
      // One document and nothing else on standard output.
      expect(out.length).toBe(1);
      return JSON.parse(out[0] as string);
    },
  });
  return ran;
}

