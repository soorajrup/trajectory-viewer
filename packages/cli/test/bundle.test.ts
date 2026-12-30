/**
 * The bundle the launcher ships: built here into a folder of its own, with
 * nothing beside it, and run with node the way the launcher runs it.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PACKAGE, cleanUp, cli, makeTrial, result, reward, tempDir } from './helpers';

let bundle: string;
let job: string;

function node(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const ran = spawnSync(process.execPath, [bundle, ...args], { encoding: 'utf8', cwd: tempDir() });
  return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr };
}

beforeAll(() => {
  const folder = tempDir();
  bundle = join(folder, 'analysis_cli.mjs');
  const built = spawnSync(process.execPath, [join(PACKAGE, 'build.mjs'), bundle], { encoding: 'utf8', cwd: PACKAGE });
  expect(built.status, built.stderr).toBe(0);
  expect(readdirSync(folder)).toEqual(['analysis_cli.mjs']);

  job = join(tempDir(), 'job');
  makeTrial(job, 'fails', { fixture: 'v1/codex-fail.trajectory.json', result: result('task-1', 'codex', reward(0)) });
  makeTrial(job, 'partial', { fixture: 'v2/canonical.atif.jsonl', result: result('task-1', 'x', reward(0)) });
  makeTrial(job, 'bare', { result: result('task-1', 'codex', reward(0)) });
}, 60_000);

afterAll(cleanUp);

describe('the bundle', () => {
  it('is one file that needs only Node.js itself', () => {
    const imports = [...readFileSync(bundle, 'utf8').matchAll(/^import .* from "([^"]+)";$/gm)].map((match) => match[1] as string);
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.filter((name) => !name.startsWith('node:'))).toEqual([]);
    expect(readFileSync(bundle, 'utf8')).not.toMatch(/\brequire\(/);
  });

  it('gives the results the TypeScript entry point gives', () => {
    for (const args of [
      ['failures', '--json', job],
      ['flags', '--json', job],
      ['files', '--json', '--diffs', join(job, 'fails')],
      ['triage', '--json', job],
      ['diff', '--json', join(job, 'fails'), join(job, 'partial')],
      ['search', '--json', '--query', 'pytest', job],
    ]) {
      const fromBundle = node(args);
      const fromSource = cli(args);
      const doc = JSON.parse(fromBundle.stdout);
      expect(doc.generatedBy, args.join(' ')).toMatch(/^trajectory-review \d+\.\d+\.\d+$/);
      expect(doc.results, args.join(' ')).toEqual(fromSource.doc.results);
      expect(doc.errors, args.join(' ')).toEqual(fromSource.doc.errors);
      expect(fromBundle.status, args.join(' ')).toBe(fromSource.code);
    }
  });

  it('ends with 0, 1 and 2 as the results call for', () => {
    expect(node(['failures', '--json', join(job, 'fails')]).status).toBe(0);
    const unread = node(['failures', '--json', job]);
    expect(unread.status).toBe(1);
    expect(JSON.parse(unread.stdout).errors).toEqual([{ path: join(job, 'bare'), message: 'This trial has no trajectory file (agent/trajectory.atif.jsonl or agent/trajectory.json).' }]);
    const usage = node(['failures']);
    expect(usage).toMatchObject({ status: 2, stdout: '' });
    expect(usage.stderr).toContain('failures needs at least one');
  });

  it('prints plain text when its output is not a terminal', () => {
    const ran = node(['failures', job]);
    expect(ran.stdout).toMatch(/^TRIAL +FAILURES/);
    expect(ran.stdout).toContain('at least 2');
    expect(ran.stdout).not.toContain('\u001b');
    expect(ran.stderr).toContain('This trial has no trajectory file');
  });

  it('takes the version the launcher hands it', () => {
    const ran = spawnSync(process.execPath, [bundle, '--version'], { encoding: 'utf8', env: { ...process.env, TRAJECTORY_REVIEW_VERSION: '7.8.9' } });
    expect(ran.stdout.trim()).toBe('trajectory-review 7.8.9');
  });
});
