/**
 * Reader for ATIF v1.x: one JSON document (`agent/trajectory.json`).
 *
 * A step's `tool_calls[]` are joined to `observation.results[]` by call id.
 * v1.x has no field for exit status, error flag or file change; those come
 * from the agent's profile in `./agents`.
 */

import { profileForAgent } from './agents/index';
import { ReadError } from './errors';
import type { ActionModel, StepModel, SubagentModel, TrialModel } from './model';
import { buildAction } from './normalize';
import type { RawAction } from './normalize';
import { asInt, asString, isObject } from './util';
import type { Json } from './util';

export interface ReadHints {
  agentName?: string;
}

const SOURCES = new Set(['system', 'user', 'agent']);

/** Text of a v1 `message` or observation `content`: a string, or parts of which the text parts are kept. */
function contentText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  const parts: string[] = [];
  for (const part of value) {
    if (isObject(part) && typeof part.text === 'string') parts.push(part.text);
  }
  return parts.join('\n');
}

export function readV1(doc: Json, hints: ReadHints = {}): TrialModel {
  const stepsIn = doc.steps;
  if (!Array.isArray(stepsIn)) throw new ReadError('not an ATIF trajectory: no "steps" array');

  const agentIn = isObject(doc.agent) ? doc.agent : {};
  const fileAgentName = asString(agentIn.name);
  const agent: TrialModel['agent'] = {};
  const name = fileAgentName ?? hints.agentName;
  if (name !== undefined) agent.name = name;
  const version = asString(agentIn.version);
  if (version !== undefined) agent.version = version;
  const model = asString(agentIn.model_name);
  if (model !== undefined) agent.model = model;

  const profile = profileForAgent(fileAgentName, hints.agentName);
  const usedIds = new Set<string>();
  const steps: StepModel[] = [];
  /** trajectory id → step that refers to it */
  const refStep = new Map<string, number>();

  stepsIn.forEach((stepIn: unknown, index: number) => {
    if (!isObject(stepIn)) throw new ReadError(`steps[${index}] is not an object`);
    const stepId = asInt(stepIn.step_id);
    if (stepId === undefined) throw new ReadError(`steps[${index}] has no integer step_id`);
    const source = asString(stepIn.source);
    if (source === undefined || !SOURCES.has(source)) throw new ReadError(`steps[${index}] (step_id ${stepId}) has no valid source`);

    const stepExtra = isObject(stepIn.extra) ? stepIn.extra : undefined;
    const calls = Array.isArray(stepIn.tool_calls) ? stepIn.tool_calls.filter(isObject) : [];
    const results = isObject(stepIn.observation) && Array.isArray(stepIn.observation.results) ? stepIn.observation.results.filter(isObject) : [];

    const callIds = new Set<string>();
    for (const call of calls) {
      const callId = asString(call.tool_call_id);
      if (callId !== undefined) callIds.add(callId);
    }

    const joined = new Map<string, Json[]>();
    const detached: string[] = [];
    const subagentRefs: NonNullable<StepModel['subagentRefs']> = [];
    for (const result of results) {
      const sourceCallId = asString(result.source_call_id);
      const attached = sourceCallId !== undefined && callIds.has(sourceCallId);
      if (attached) {
        const list = joined.get(sourceCallId) ?? [];
        list.push(result);
        joined.set(sourceCallId, list);
      } else {
        const text = contentText(result.content);
        if (text !== '') detached.push(text);
      }
      if (Array.isArray(result.subagent_trajectory_ref)) {
        for (const ref of result.subagent_trajectory_ref) {
          if (!isObject(ref)) continue;
          const entry: NonNullable<StepModel['subagentRefs']>[number] = {};
          const trajectoryId = asString(ref.trajectory_id);
          const path = asString(ref.trajectory_path);
          if (trajectoryId !== undefined) entry.trajectoryId = trajectoryId;
          if (path !== undefined) entry.path = path;
          if (attached) entry.actionId = sourceCallId;
          subagentRefs.push(entry);
          if (trajectoryId !== undefined && !refStep.has(trajectoryId)) refStep.set(trajectoryId, stepId);
        }
      }
    }

    const actions: ActionModel[] = calls.map((call, ordinal) => {
      const callId = asString(call.tool_call_id);
      const mine = callId === undefined ? [] : (joined.get(callId) ?? []);
      // The same call id can only be joined once: a second call reusing it in this step gets no output.
      if (callId !== undefined) joined.delete(callId);
      const raw: RawAction = {
        name: asString(call.function_name) ?? '',
        arguments: call.arguments ?? {},
        outputText: mine.map((result) => contentText(result.content)).filter((text) => text !== '').join('\n'),
        resultExtras: mine.map((result) => result.extra).filter(isObject),
      };
      if (callId !== undefined) raw.id = callId;
      if (stepExtra) raw.stepExtra = stepExtra;
      if (isObject(call.extra)) raw.callExtra = call.extra;
      const ref = callId === undefined ? undefined : subagentRefs.find((r) => r.actionId === callId && r.trajectoryId !== undefined);
      if (ref?.trajectoryId !== undefined) raw.subagentTrajectoryId = ref.trajectoryId;
      const action = buildAction(raw, { stepId, ordinal, toolCallsInStep: calls.length, profile, usedIds });
      // Refs point at the action by its final id, which differs from the call id only on a collision.
      if (callId !== undefined && action.id !== callId) {
        for (const r of subagentRefs) if (r.actionId === callId) r.actionId = action.id;
      }
      return action;
    });

    const step: StepModel = {
      stepId,
      index,
      source: source as StepModel['source'],
      text: contentText(stepIn.message),
      reasoning: asString(stepIn.reasoning_content) ?? '',
      actions,
      detachedOutput: detached.join('\n'),
    };
    const timestamp = asString(stepIn.timestamp);
    if (timestamp !== undefined) step.timestamp = timestamp;
    if (subagentRefs.length > 0) step.subagentRefs = subagentRefs;
    steps.push(step);
  });

  const subagents: SubagentModel[] = [];
  if (Array.isArray(doc.subagent_trajectories)) {
    for (const sub of doc.subagent_trajectories) {
      if (!isObject(sub)) continue;
      const trial = readV1(sub, {});
      const entry: SubagentModel = { relation: 'subagent', trial };
      if (trial.trajectoryId !== undefined) {
        entry.trajectoryId = trial.trajectoryId;
        const parentStepId = refStep.get(trial.trajectoryId);
        if (parentStepId !== undefined) entry.parentStepId = parentStepId;
      }
      subagents.push(entry);
    }
  }

  const trial: TrialModel = {
    format: { major: 1, version: asString(doc.schema_version) ?? 'ATIF-v1' },
    agent,
    steps,
    subagents,
  };
  const trajectoryId = asString(doc.trajectory_id) ?? asString(doc.session_id);
  if (trajectoryId !== undefined) trial.trajectoryId = trajectoryId;
  return trial;
}
