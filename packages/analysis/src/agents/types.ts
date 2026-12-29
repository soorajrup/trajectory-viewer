import type { ActionKind, FileOp } from '../model';
import type { Json } from '../util';

/** What a tool call is, read from its name and arguments. */
export interface ToolClass {
  kind: ActionKind;
  shell?: { command: string; cwd?: string };
  path?: string;
  fileOps?: FileOp[];
}

export type ToolReader = (args: unknown) => ToolClass;

/** Everything a status rule may look at for one tool call. */
export interface StatusInput {
  toolName: string;
  kind: ActionKind;
  callId: string;
  arguments: unknown;
  outputText: string;
  /** The error flag, when the file itself records one (ATIF v2.0 `errored`). */
  recordedErrored?: boolean;
  /** How many tool calls the step holds. */
  toolCallsInStep: number;
  /** The step's `extra` object as the agent's adapter wrote it. */
  stepExtra?: Json;
  /** The tool call's `extra` object. */
  callExtra?: Json;
  /** The `extra` object of each observation result joined to this call. */
  resultExtras: Json[];
}

export interface StatusReading {
  exitCode?: number;
  /** Id of the rule that produced `exitCode`. */
  exitRule?: string;
  errored?: boolean;
  /** Id of the rule that produced `errored`. */
  errorRule?: string;
}

/** One named rule, with the place in the adapter that justifies it. */
export interface StatusRule {
  /** e.g. `codex.status-line`. Appears in `ActionModel.exitSource` as `rule:codex.status-line`. */
  id: string;
  /** Human label shown as the source of failure data. */
  label: string;
  /** What is read, and where the adapter writes it. */
  reads: string;
}

export interface AgentProfile {
  id: string;
  /** Agent names (lower case, hyphenated) this profile applies to. */
  agentNames: readonly string[];
  /** Tool name → reader of that tool's arguments. Names are matched exactly. */
  tools: Readonly<Record<string, ToolReader>>;
  /**
   * The exit-status and error-flag rules for this agent. Empty when the
   * agent's adapter records neither: then no status is read at all and the
   * trial's failure data is reported as unavailable.
   */
  rules: readonly StatusRule[];
  readStatus?: (input: StatusInput) => StatusReading;
}
