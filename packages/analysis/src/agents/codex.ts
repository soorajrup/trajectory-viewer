/**
 * Codex (agent name `codex`).
 *
 * What Harbor's adapter writes for a tool call (harbor/agents/installed/codex.py):
 *
 * - The tool output. `_parse_output_blob` takes Codex's own output value. When
 *   it is JSON of the form `{"output": …, "metadata": {…}}` the adapter keeps
 *   `output` as the observation text and returns `metadata` beside it. Any
 *   other string is kept verbatim as the observation text.
 * - That `metadata` object is stored on the step: under
 *   `extra.tool_call_details[<call_id>].metadata` for the usual bundled step
 *   (`_convert_event_to_step`, kind "bundled"), or under `extra.tool_metadata`
 *   for a single tool-call step (kind "tool_call"). Codex puts `exit_code`
 *   there.
 * - When the output is a plain string, the exit status is in the status line
 *   Codex's command tool prints at the top of its own output, which the
 *   adapter passes through untouched: `Process exited with code N` (the
 *   `exec_command` tool) or `Exit code: N` (the `shell_command` tool), before
 *   the `Output:` line. Both shapes are the ones in the ATIF v2.0 spec's
 *   harness examples (references/harness-examples.md) and the ATIF SDK's
 *   Codex adapter fixtures; the strings do not appear in Harbor's adapter.
 *
 * The adapter records no tool-result error flag for Codex, so `errored` is
 * never set here.
 *
 * Tool arguments are Codex's own, parsed from JSON by the adapter. A free-form
 * ("custom") tool call such as `apply_patch` has no JSON arguments; the
 * adapter stores its raw input string as `{"input": "<text>"}`.
 */

import { asInt, isObject, splitLines } from '../util';
import { otherTool, patchTool, shellTool, subagentTool } from './tools';
import type { AgentProfile, StatusInput, StatusReading } from './types';

const STATUS_LINES = [/^Process exited with code (-?\d+)$/, /^Exit code: (-?\d+)$/];

/** Lines Codex prints above `Output:` besides the status line. */
const HEADER_LINE = /^(Chunk ID|Wall time|Original token count|Total output lines): /;

/**
 * Exit status from the header of a Codex command output. Only the header is
 * read: scanning stops at the first line that is neither the status line nor
 * another known header line, so text printed by the command itself can never
 * be taken for the status.
 */
export function codexStatusLine(output: string): number | undefined {
  for (const raw of splitLines(output)) {
    const line = raw.trim();
    if (line === '') continue;
    for (const pattern of STATUS_LINES) {
      const match = pattern.exec(line);
      if (match) return Number(match[1]);
    }
    if (!HEADER_LINE.test(line)) return undefined;
  }
  return undefined;
}

function metadataFor(input: StatusInput): unknown {
  const extra = input.stepExtra;
  if (!extra) return undefined;
  const details = extra.tool_call_details;
  if (isObject(details)) {
    const entry = details[input.callId];
    if (isObject(entry) && isObject(entry.metadata)) return entry.metadata;
  }
  if (input.toolCallsInStep === 1 && isObject(extra.tool_metadata)) return extra.tool_metadata;
  return undefined;
}

function readStatus(input: StatusInput): StatusReading {
  const metadata = metadataFor(input);
  if (isObject(metadata)) {
    const code = asInt(metadata.exit_code);
    if (code !== undefined) return { exitCode: code, exitRule: 'codex.metadata-exit-code' };
  }
  if (input.kind === 'shell') {
    const code = codexStatusLine(input.outputText);
    if (code !== undefined) return { exitCode: code, exitRule: 'codex.status-line' };
  }
  return {};
}

export const codex: AgentProfile = {
  id: 'codex',
  agentNames: ['codex', 'codex-cli'],
  tools: {
    exec_command: shellTool(['cmd', 'command']),
    shell_command: shellTool(['command', 'cmd']),
    shell: shellTool(['command', 'cmd']),
    local_shell: shellTool(['command', 'cmd']),
    local_shell_call: shellTool(['command', 'cmd']),
    'container.exec': shellTool(['cmd', 'command']),
    apply_patch: patchTool(['input', 'raw', 'patch']),
    spawn_agent: subagentTool(),
    write_stdin: otherTool(),
    web_search_call: otherTool(),
    update_plan: otherTool(),
  },
  rules: [
    {
      id: 'codex.metadata-exit-code',
      label: 'rule: codex output metadata exit_code',
      reads: 'step.extra.tool_call_details[<call id>].metadata.exit_code, or step.extra.tool_metadata.exit_code on a single-call step',
    },
    {
      id: 'codex.status-line',
      label: 'rule: codex status line',
      reads: 'the line "Process exited with code N" or "Exit code: N" in the header of a shell tool\'s output, above "Output:"',
    },
  ],
  readStatus,
};
