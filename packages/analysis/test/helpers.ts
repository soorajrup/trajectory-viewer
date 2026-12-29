import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readTrajectory } from '../src/index';
import type { ActionModel, TrialModel } from '../src/index';

export function fixtureText(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url)), 'utf8');
}

export function load(name: string): TrialModel {
  return readTrajectory(fixtureText(name));
}

export const FIXTURES = {
  codexFail: 'v1/codex-fail.trajectory.json',
  codexOther: 'v1/codex-other.trajectory.json',
  codexUnavailable: 'v1/codex-unavailable.trajectory.json',
  claudeFail: 'v1/claude-code-fail.trajectory.json',
  claudeUnavailable: 'v1/claude-code-unavailable.trajectory.json',
  terminus: 'v1/terminus-2.trajectory.json',
  v2Reference: 'v2/session.atif.jsonl',
  v2Canonical: 'v2/canonical.atif.jsonl',
} as const;

export function actionById(trial: TrialModel, id: string): ActionModel {
  for (const step of trial.steps) {
    for (const action of step.actions) if (action.id === id) return action;
  }
  throw new Error(`no action ${id}`);
}

export interface CodexCall {
  name?: string;
  args: Record<string, unknown>;
  /** Exit status to print in the Codex status line. Leave out for an output with no status. */
  exit?: number;
  out?: string;
  /** The `metadata` object of a Codex JSON output envelope. */
  metadata?: Record<string, unknown>;
}

/**
 * A Codex ATIF v1 trial in the shape Harbor's adapter writes: step 1 is the
 * user's task, then one agent step per entry (an array entry is one step with
 * several tool calls).
 */
export function codexDoc(entries: (CodexCall | CodexCall[])[]): Record<string, unknown> {
  let n = 0;
  const steps: Record<string, unknown>[] = [{ step_id: 1, source: 'user', message: 'do the task' }];
  for (const entry of entries) {
    const calls = Array.isArray(entry) ? entry : [entry];
    const details: Record<string, unknown> = {};
    const toolCalls: unknown[] = [];
    const results: unknown[] = [];
    for (const call of calls) {
      n += 1;
      const id = `call_${n}`;
      toolCalls.push({ tool_call_id: id, function_name: call.name ?? 'exec_command', arguments: call.args });
      const body = call.out ?? '';
      results.push({ source_call_id: id, content: call.exit === undefined ? body : `Process exited with code ${call.exit}\nOutput:\n${body}` });
      if (call.metadata) details[id] = { metadata: call.metadata };
    }
    steps.push({
      step_id: steps.length + 1,
      source: 'agent',
      message: '',
      tool_calls: toolCalls,
      observation: { results },
      extra: Object.keys(details).length > 0 ? { tool_call_details: details } : {},
    });
  }
  return { schema_version: 'ATIF-v1.7', session_id: 's', agent: { name: 'codex', version: '0' }, steps };
}

export function codexTrial(entries: (CodexCall | CodexCall[])[]): TrialModel {
  return readTrajectory(codexDoc(entries));
}

/** Shorthand for a Codex shell call. */
export function sh(cmd: string, exit?: number, out = ''): CodexCall {
  return exit === undefined ? { args: { cmd }, out } : { args: { cmd }, exit, out };
}

/** Shorthand for a Codex apply_patch call that reports the given exit status in its output metadata. */
export function patch(text: string, exit = 0): CodexCall {
  return { name: 'apply_patch', args: { input: text }, out: exit === 0 ? 'Success.' : 'apply_patch verification failed', metadata: { exit_code: exit } };
}

export interface ClaudeCall {
  name: string;
  args: Record<string, unknown>;
  content?: string;
  /** `is_error` of the tool_result block. Leave out for a block without the field. */
  isError?: boolean;
  toolUseResult?: Record<string, unknown>;
  /** Leave the call without any result. */
  noResult?: boolean;
}

/** A Claude Code ATIF v1 trial in the shape Harbor's adapter writes. */
export function claudeDoc(entries: (ClaudeCall | ClaudeCall[])[]): Record<string, unknown> {
  let n = 0;
  const steps: Record<string, unknown>[] = [{ step_id: 1, source: 'user', message: 'do the task' }];
  for (const entry of entries) {
    const calls = Array.isArray(entry) ? entry : [entry];
    const toolCalls: unknown[] = [];
    const results: unknown[] = [];
    for (const call of calls) {
      n += 1;
      const id = `toolu_${n}`;
      toolCalls.push({ tool_call_id: id, function_name: call.name, arguments: call.args });
      if (call.noResult) continue;
      const parts: string[] = [];
      if (call.content) parts.push(call.content);
      const extra: Record<string, unknown> = {};
      const metadata: Record<string, unknown> = {};
      if (call.toolUseResult) {
        metadata.tool_use_result = call.toolUseResult;
        const code = call.toolUseResult.exitCode;
        if (typeof code === 'number' && code !== 0) parts.push(`[exit_code] ${code}`);
      }
      if (call.isError === true) {
        parts.push('[error] tool reported failure');
        metadata.is_error = true;
      }
      if (Object.keys(metadata).length > 0) extra.tool_result_metadata = metadata;
      if (call.isError !== undefined) extra.tool_result_is_error = call.isError;
      results.push({ source_call_id: id, content: parts.join('\n\n'), ...(Object.keys(extra).length > 0 ? { extra } : {}) });
    }
    steps.push({ step_id: steps.length + 1, source: 'agent', message: '', tool_calls: toolCalls, ...(results.length > 0 ? { observation: { results } } : {}) });
  }
  return { schema_version: 'ATIF-v1.7', session_id: 's', agent: { name: 'claude-code', version: '0' }, steps };
}

export function claudeTrial(entries: (ClaudeCall | ClaudeCall[])[]): TrialModel {
  return readTrajectory(claudeDoc(entries));
}

/** An ATIF v2.0 document from a list of actions, one agent step each, after a user step. */
export function v2Text(agentName: string, actions: Record<string, unknown>[]): string {
  const records: unknown[] = [
    { type: 'meta', meta: { schema_version: 'ATIF-v2.0', document_type: 'trajectories' } },
    { type: 'trajectory', trajectory_id: 't', trajectory: { agent: { name: agentName } } },
    { type: 'step', trajectory_id: 't', step: { step_id: 1, source: 'user', content: [{ type: 'text', text: 'do the task' }] } },
  ];
  actions.forEach((action, index) => {
    records.push({ type: 'step', trajectory_id: 't', step: { step_id: index + 2, source: 'agent', actions: [{ action_id: `a${index + 1}`, ...action }] } });
  });
  return records.map((record) => JSON.stringify(record)).join('\n');
}
