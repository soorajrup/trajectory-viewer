/**
 * The one normalised model every reader produces and every analysis consumes.
 *
 * Nothing here is renumbered: `stepId` is always the `step_id` written in the
 * trajectory file, so results from this library can be shown next to any other
 * view of the same trial.
 */

export type ActionKind =
  | 'shell'
  | 'script'
  | 'file_read'
  | 'file_write'
  | 'file_delete'
  | 'file_move'
  | 'file_search'
  | 'file_list'
  | 'subagent'
  | 'other';

export interface TrialModel {
  /** e.g. `{ major: 1, version: 'ATIF-v1.8' }`. */
  format: { major: 1 | 2; version: string };
  agent: { name?: string; version?: string; model?: string };
  /** Steps in the order the file gives them. */
  steps: StepModel[];
  /**
   * Other trajectories recorded with this one. For ATIF v1.7+ these are the
   * embedded `subagent_trajectories`; for v2.0 they are every trajectory that
   * names this one as its parent, whatever the reason (`relation`).
   */
  subagents: SubagentModel[];
  /** v2.0 `trajectory_id`, or v1.7+ `trajectory_id` / `session_id`, when the file has one. */
  trajectoryId?: string;
}

export interface SubagentModel {
  trajectoryId?: string;
  /** Step of the parent trial where this trajectory was started, when the file says. */
  parentStepId?: number;
  /** Why it exists: `subagent`, or for v2.0 also `retry`, `rewind`, `fork`, `candidate`, `compaction`, … */
  relation?: string;
  trial: TrialModel;
}

export interface StepModel {
  /** The ORIGINAL step_id from the file. Never renumbered. */
  stepId: number;
  /** 0-based position in `TrialModel.steps`. */
  index: number;
  source: 'system' | 'user' | 'agent';
  timestamp?: string;
  /** Message text ('' if none). */
  text: string;
  /** Reasoning text ('' if none). */
  reasoning: string;
  actions: ActionModel[];
  /**
   * Output recorded on the step that the file does not tie to any one action
   * (an ATIF v1 observation result with no `source_call_id`, for example the
   * shared terminal screen after a batch of Terminus 2 commands). '' if none.
   */
  detachedOutput: string;
  /** References to other trajectories recorded on this step (embedded or external). */
  subagentRefs?: { trajectoryId?: string; path?: string; actionId?: string }[];
}

export type FileOpKind = 'create' | 'edit' | 'append' | 'delete' | 'move';

export interface FileOp {
  op: FileOpKind;
  path: string;
  /** Source path of a move, or of a copy (`op: 'create'` with `from`). */
  from?: string;
  /** Unified diff exactly as recorded (v2.0 `canonical.file_write.diff`, or the hunks of a patch tool). */
  diff?: string;
  /** Full content written, when the arguments or command carry it. */
  content?: string;
  /** For an edit by old and new text. With several edits these are the first pair; see `edits`. */
  oldText?: string;
  newText?: string;
  /** Every old/new pair of the edit, in order. */
  edits?: { oldText: string; newText: string; replaceAll?: boolean }[];
  linesAdded?: number;
  linesDeleted?: number;
  /**
   * Where this was read from: the v2.0 canonical overlay, the arguments of a
   * known edit tool, or the text of a shell command.
   */
  via: 'canonical' | 'arguments' | 'shell';
  /** True when only the path is known (`sed -i`, a redirect from an unknown program, a v2.0 write with no diff). */
  touchedOnly?: boolean;
  /** Short reason attached to a `touchedOnly` op, e.g. `sed -i`. */
  note?: string;
}

export interface ActionModel {
  /** action_id / tool_call_id, or `${stepId}:${ordinal}` if absent. Unique within the trial. */
  id: string;
  stepId: number;
  /** 0-based position within the step. */
  ordinal: number;
  /** What the agent called the tool. */
  name: string;
  kind: ActionKind;
  arguments: unknown;
  /** Concatenated text output ('' if none). */
  outputText: string;
  shell?: { command: string; cwd?: string };
  /** Target path for file reads, writes, deletes and moves (destination for a move). */
  path?: string;
  /** Only when known. */
  exitCode?: number;
  /** Where exitCode / the error flag came from. */
  exitSource: 'recorded' | `rule:${string}` | 'none';
  /** Tool-result error flag, only when known. */
  errored?: boolean;
  errorMessage?: string;
  outcome: 'succeeded' | 'failed' | 'not-recorded';
  /** v2.0 only: some field of this action carries a truncation marker. */
  truncated?: boolean;
  /** The truncated field paths, when `truncated`. */
  truncatedFields?: string[];
  /** First file operation of the action (see `fileOps` for all of them). */
  fileOp?: FileOp;
  /** Every file operation of the action: a patch tool or a shell command can touch several files. */
  fileOps?: FileOp[];
  /** For `kind: 'subagent'`: the trajectory it started, when recorded. */
  subagentTrajectoryId?: string;
}

/** Every action of a trial in order. Steps without actions contribute nothing. */
export function flattenActions(trial: TrialModel): ActionModel[] {
  const out: ActionModel[] = [];
  for (const step of trial.steps) for (const action of step.actions) out.push(action);
  return out;
}
