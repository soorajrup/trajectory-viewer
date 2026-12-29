/**
 * Reader for ATIF v2.0 "trajectories" documents: line-delimited JSON
 * (`agent/trajectory.atif.jsonl`), one record per line.
 *
 * Exit status, error flags, file changes and truncation are recorded fields
 * here. The canonical overlay is optional per action; where an action has
 * none, the agent's v1.x profile in `./agents` is used instead.
 */

import { profileForAgent } from './agents/index';
import { ReadError } from './errors';
import type { ActionModel, StepModel, SubagentModel, TrialModel } from './model';
import { buildAction } from './normalize';
import type { RawAction } from './normalize';
import type { ReadHints } from './read-v1';
import { asBool, asInt, asString, isObject } from './util';
import type { Json } from './util';

export interface NumberedRecord {
  record: unknown;
  /** 1-based line the record came from, when it came from text. */
  line?: number;
}

const SOURCES = new Set(['system', 'user', 'agent']);
const V1_NAMESPACE = 'com.harborframework.v1';

interface PendingTrajectory {
  id: string;
  header?: Json;
  steps: { step: Json; line?: number }[];
}

/** Split NDJSON text into records, failing with the line number of the first bad line. */
export function parseNdjson(text: string): NumberedRecord[] {
  const records: NumberedRecord[] = [];
  const lines = text.split('\n');
  lines.forEach((raw, index) => {
    const line = raw.trim();
    if (line === '') return;
    try {
      records.push({ record: JSON.parse(line) as unknown, line: index + 1 });
    } catch (error) {
      throw new ReadError(`invalid JSON: ${error instanceof Error ? error.message : String(error)}`, index + 1);
    }
  });
  return records;
}

function hasTruncation(modifiedFields: unknown): string[] {
  if (!isObject(modifiedFields)) return [];
  const out: string[] = [];
  for (const [field, modification] of Object.entries(modifiedFields)) {
    if (isObject(modification) && modification.truncation !== undefined && modification.truncation !== null) out.push(field);
  }
  return out;
}

function v1Compat(owner: Json): Json | undefined {
  const extensions = owner.extensions;
  if (!isObject(extensions)) return undefined;
  const compat = extensions[V1_NAMESPACE];
  return isObject(compat) ? compat : undefined;
}

interface ReadAction {
  raw: RawAction;
  /** A v1 observation with no tool call, carried by the migration as a nameless internal action. */
  detachedOnly: boolean;
}

function readAction(actionIn: Json, stepExtra: Json | undefined): ReadAction {
  const outputParts = Array.isArray(actionIn.output) ? actionIn.output.filter(isObject) : [];
  const texts: string[] = [];
  const truncatedFields = hasTruncation(actionIn.modified_fields);
  outputParts.forEach((part, index) => {
    if (typeof part.text === 'string') texts.push(part.text);
    else if (isObject(part.data)) texts.push(JSON.stringify(part.data));
    for (const field of hasTruncation(part.modified_fields)) truncatedFields.push(`output[${index}].${field}`);
  });

  const canonical = isObject(actionIn.canonical) ? actionIn.canonical : undefined;
  const error = isObject(actionIn.error) ? actionIn.error : undefined;
  const compat = v1Compat(actionIn);

  const raw: RawAction = {
    name: asString(actionIn.name) ?? '',
    arguments: actionIn.arguments ?? {},
    outputText: texts.join('\n'),
    resultExtras: [],
  };
  const id = asString(actionIn.action_id);
  if (id !== undefined) raw.id = id;
  if (canonical) raw.canonical = canonical;

  // `error` present implies errored; an explicit `errored` is otherwise taken as written.
  const errored = error ? true : asBool(actionIn.errored);
  if (errored !== undefined) raw.recordedErrored = errored;
  const message = error ? asString(error.message) : undefined;
  if (message !== undefined) raw.recordedErrorMessage = message;

  const approval = isObject(actionIn.approval) ? asString(actionIn.approval.decision) : undefined;
  if (approval === 'rejected' || approval === 'timeout') raw.notRun = true;
  if (truncatedFields.length > 0) raw.truncatedFields = truncatedFields;

  if (stepExtra) raw.stepExtra = stepExtra;
  if (compat) {
    if (isObject(compat.tool_call_extra)) raw.callExtra = compat.tool_call_extra;
    if (isObject(compat.observation_extra)) raw.resultExtras = [compat.observation_extra];
  }

  const detachedOnly = actionIn.type === 'internal' && raw.name === 'observation' && !canonical && actionIn.arguments === undefined;
  return { raw, detachedOnly };
}

function buildTrial(pending: PendingTrajectory, hints: ReadHints, version: string): TrialModel {
  const header = pending.header ?? {};
  const agentIn = isObject(header.agent) ? header.agent : {};
  const fileAgentName = asString(agentIn.name);
  const agent: TrialModel['agent'] = {};
  const name = fileAgentName ?? hints.agentName;
  if (name !== undefined) agent.name = name;
  const agentVersion = asString(agentIn.version);
  if (agentVersion !== undefined) agent.version = agentVersion;
  const model = isObject(agentIn.model) ? asString(agentIn.model.name) : undefined;
  if (model !== undefined) agent.model = model;

  const profile = profileForAgent(fileAgentName, hints.agentName);
  const usedIds = new Set<string>();
  const steps: StepModel[] = [];

  pending.steps.forEach(({ step: stepIn, line }, index) => {
    const stepId = asInt(stepIn.step_id);
    if (stepId === undefined) throw new ReadError('step record has no integer step_id', line);
    const source = asString(stepIn.source);
    if (source === undefined || !SOURCES.has(source)) throw new ReadError(`step ${stepId} has no valid source`, line);

    const texts: string[] = [];
    const reasoning: string[] = [];
    if (Array.isArray(stepIn.content)) {
      for (const part of stepIn.content) {
        if (!isObject(part)) continue;
        if (typeof part.text === 'string') texts.push(part.text);
        else if (isObject(part.reasoning) && typeof part.reasoning.text === 'string') reasoning.push(part.reasoning.text);
      }
    }

    const compat = v1Compat(stepIn);
    const stepExtra = compat && isObject(compat.extra) ? compat.extra : undefined;
    const actionsIn = Array.isArray(stepIn.actions) ? stepIn.actions.filter(isObject) : [];
    const read = actionsIn.map((actionIn) => readAction(actionIn, stepExtra));
    const real = read.filter((r) => !r.detachedOnly);
    const detached = read.filter((r) => r.detachedOnly).map((r) => r.raw.outputText).filter((text) => text !== '');

    const actions: ActionModel[] = real.map((r, ordinal) => buildAction(r.raw, { stepId, ordinal, toolCallsInStep: real.length, profile, usedIds }));

    const step: StepModel = {
      stepId,
      index,
      source: source as StepModel['source'],
      text: texts.join('\n\n'),
      reasoning: reasoning.join('\n\n'),
      actions,
      detachedOutput: detached.join('\n'),
    };
    const timestamp = asString(stepIn.start_time);
    if (timestamp !== undefined) step.timestamp = timestamp;
    const refs = actions.filter((a) => a.subagentTrajectoryId !== undefined).map((a) => ({ trajectoryId: a.subagentTrajectoryId as string, actionId: a.id }));
    if (refs.length > 0) step.subagentRefs = refs;
    steps.push(step);
  });

  return { format: { major: 2, version }, agent, steps, subagents: [], trajectoryId: pending.id };
}

export function readV2(records: NumberedRecord[], hints: ReadHints = {}): TrialModel {
  const first = records[0];
  if (!first || !isObject(first.record) || first.record.type !== 'meta' || !isObject(first.record.meta)) {
    throw new ReadError('an ATIF v2.0 document starts with a "meta" record', first?.line ?? 1);
  }
  const meta = first.record.meta;
  const version = asString(meta.schema_version);
  if (version === undefined || !version.startsWith('ATIF-v2')) {
    throw new ReadError(`unsupported schema_version ${JSON.stringify(meta.schema_version)}`, first.line ?? 1);
  }
  if (meta.document_type !== 'trajectories') {
    throw new ReadError(
      `document_type ${JSON.stringify(meta.document_type)} is not supported: only consolidated "trajectories" documents can be read`,
      first.line ?? 1,
    );
  }

  const order: string[] = [];
  const byId = new Map<string, PendingTrajectory>();
  const get = (id: string): PendingTrajectory => {
    let pending = byId.get(id);
    if (!pending) {
      pending = { id, steps: [] };
      byId.set(id, pending);
      order.push(id);
    }
    return pending;
  };

  for (const { record, line } of records.slice(1)) {
    if (!isObject(record)) throw new ReadError('record is not a JSON object', line);
    // Records of a type this reader does not know are skipped, as the spec asks.
    if (record.type === 'trajectory') {
      const id = asString(record.trajectory_id);
      if (id === undefined) throw new ReadError('trajectory record has no trajectory_id', line);
      if (!isObject(record.trajectory)) throw new ReadError('trajectory record has no "trajectory" object', line);
      get(id).header = record.trajectory;
    } else if (record.type === 'step') {
      const id = asString(record.trajectory_id);
      if (id === undefined) throw new ReadError('step record has no trajectory_id', line);
      if (!isObject(record.step)) throw new ReadError('step record has no "step" object', line);
      get(id).steps.push(line === undefined ? { step: record.step } : { step: record.step, line });
    }
  }
  if (order.length === 0) throw new ReadError('document holds no trajectory or step records');

  const trials = new Map<string, TrialModel>();
  for (const id of order) trials.set(id, buildTrial(byId.get(id) as PendingTrajectory, hints, version));

  // The trial is the first trajectory with no parent in this file. Every other
  // trajectory hangs off its parent (or off the trial, if its parent is absent).
  const parentOf = (id: string): string | undefined => {
    const header = (byId.get(id) as PendingTrajectory).header;
    const parent = header ? asString(header.parent_trajectory_id) : undefined;
    return parent !== undefined && parent !== id && byId.has(parent) ? parent : undefined;
  };
  const rootId = order.find((id) => parentOf(id) === undefined) ?? (order[0] as string);
  const root = trials.get(rootId) as TrialModel;
  for (const id of order) {
    if (id === rootId) continue;
    const header = (byId.get(id) as PendingTrajectory).header ?? {};
    const entry: SubagentModel = { trajectoryId: id, trial: trials.get(id) as TrialModel };
    const parentStepId = asInt(header.parent_step_id);
    if (parentStepId !== undefined) entry.parentStepId = parentStepId;
    const relation = asString(header.parent_reason);
    if (relation !== undefined) entry.relation = relation;
    const parent = trials.get(parentOf(id) ?? rootId) as TrialModel;
    parent.subagents.push(entry);
  }
  return root;
}
