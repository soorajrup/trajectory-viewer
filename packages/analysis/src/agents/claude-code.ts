/**
 * Claude Code (agent name `claude-code`).
 *
 * What Harbor's adapter writes for a tool result
 * (harbor/agents/installed/claude_code.py, `_format_tool_result` and
 * `_convert_events_to_trajectory`):
 *
 * - Error flag. When the `tool_result` block carries `is_error`, the adapter
 *   copies it to the observation result as `extra.tool_result_is_error`
 *   (true or false). When it is true the adapter also sets
 *   `extra.tool_result_metadata.is_error = true` and appends the line
 *   `[error] tool reported failure` to the observation text. For a result
 *   with no matching call (an "orphan"), the same flag is on the step:
 *   `step.extra.tool_result_is_error`.
 * - Exit status. When Claude Code's `toolUseResult` object has `exitCode` (or
 *   `exit_code`), the whole object is kept under
 *   `extra.tool_result_metadata.tool_use_result`, and for a value other than
 *   0 the adapter appends the line `[exit_code] N` to the observation text.
 * - The observation text starts with the `tool_result` content exactly as
 *   Claude Code wrote it. For a Bash command that exits non-zero, Claude
 *   Code's Bash tool sets `is_error` and starts that content with the line
 *   `Exit code N` (the shape in the ATIF SDK's Claude Code adapter fixtures,
 *   sdks/python/tests/adapters/fixtures/claude_code/compaction_cancel.jsonl).
 *   The adapter does not add or change this line; it is read here only on a
 *   shell tool call whose error flag is set, and only as the first line.
 *
 * A Bash result that is not an error carries no exit status at all: the
 * record is `tool_result_is_error: false` and nothing else. `exitCode` is
 * left unset for those; it is not assumed to be 0.
 *
 * Tool arguments are the `input` of the `tool_use` block, unchanged.
 */

import { asBool, asInt, isObject, splitLines } from '../util';
import { editTool, listTool, multiEditTool, otherTool, pathOnlyWriteTool, readTool, searchTool, shellTool, subagentTool, writeTool } from './tools';
import type { AgentProfile, StatusInput, StatusReading } from './types';

const ADAPTER_EXIT_LINE = /^\[exit_code\] (-?\d+)$/;
const BASH_STATUS_LINE = /^Exit code (\d+)$/;

function errorFlag(input: StatusInput): boolean | undefined {
  for (const extra of input.resultExtras) {
    const flag = asBool(extra.tool_result_is_error);
    if (flag !== undefined) return flag;
  }
  for (const extra of input.resultExtras) {
    const metadata = extra.tool_result_metadata;
    if (isObject(metadata) && metadata.is_error === true) return true;
  }
  if (input.toolCallsInStep === 1 && input.stepExtra) {
    const flag = asBool(input.stepExtra.tool_result_is_error);
    if (flag !== undefined) return flag;
  }
  return undefined;
}

function recordedExitCode(input: StatusInput): number | undefined {
  for (const extra of input.resultExtras) {
    const metadata = extra.tool_result_metadata;
    if (!isObject(metadata) || !isObject(metadata.tool_use_result)) continue;
    const result = metadata.tool_use_result;
    for (const key of ['exitCode', 'exit_code']) {
      const value = result[key];
      if (typeof value === 'number') {
        const code = asInt(value);
        if (code !== undefined) return code;
      }
    }
  }
  return undefined;
}

function readStatus(input: StatusInput): StatusReading {
  const reading: StatusReading = {};
  const fromRule = errorFlag(input);
  if (fromRule !== undefined) {
    reading.errored = fromRule;
    reading.errorRule = 'claude-code.is-error';
  }
  const errored = input.recordedErrored ?? fromRule;
  if (input.kind !== 'shell') return reading;

  const recorded = recordedExitCode(input);
  if (recorded !== undefined) {
    reading.exitCode = recorded;
    reading.exitRule = 'claude-code.tool-use-result';
    return reading;
  }

  const lines = splitLines(input.outputText);
  // The adapter appends its own lines after the tool's text, so its line is the last one that matches.
  for (let k = lines.length - 1; k >= 0; k -= 1) {
    const match = ADAPTER_EXIT_LINE.exec((lines[k] as string).trim());
    if (match) {
      reading.exitCode = Number(match[1]);
      reading.exitRule = 'claude-code.exit-code-line';
      return reading;
    }
  }

  if (errored === true) {
    const first = lines.find((line) => line.trim() !== '');
    const match = first === undefined ? null : BASH_STATUS_LINE.exec(first.trim());
    if (match) {
      reading.exitCode = Number(match[1]);
      reading.exitRule = 'claude-code.bash-status-line';
    }
  }
  return reading;
}

const FILE_PATH = ['file_path'] as const;

export const claudeCode: AgentProfile = {
  id: 'claude-code',
  agentNames: ['claude-code'],
  tools: {
    Bash: shellTool(['command']),
    Read: readTool(FILE_PATH),
    Write: writeTool(FILE_PATH, ['content']),
    Edit: editTool(FILE_PATH, ['old_string'], ['new_string']),
    MultiEdit: multiEditTool(FILE_PATH),
    NotebookEdit: pathOnlyWriteTool(['notebook_path'], 'notebook cell edit'),
    Grep: searchTool(['path']),
    Glob: listTool(['path']),
    LS: listTool(['path']),
    Task: subagentTool(),
    Agent: subagentTool(),
    BashOutput: otherTool(),
    KillShell: otherTool(),
    TodoWrite: otherTool(),
  },
  rules: [
    {
      id: 'claude-code.is-error',
      label: 'rule: claude-code tool_result is_error flag',
      reads: 'observation.results[].extra.tool_result_is_error (or .tool_result_metadata.is_error; step.extra.tool_result_is_error for an orphan result)',
    },
    {
      id: 'claude-code.tool-use-result',
      label: 'rule: claude-code toolUseResult exit code',
      reads: 'observation.results[].extra.tool_result_metadata.tool_use_result.exitCode (or .exit_code), on a shell tool call',
    },
    {
      id: 'claude-code.exit-code-line',
      label: 'rule: claude-code [exit_code] line',
      reads: 'the line "[exit_code] N" the adapter appends to the observation text, on a shell tool call',
    },
    {
      id: 'claude-code.bash-status-line',
      label: 'rule: claude-code Bash status line',
      reads: 'the first line "Exit code N" of a Bash result whose error flag is set',
    },
  ],
  readStatus,
};
