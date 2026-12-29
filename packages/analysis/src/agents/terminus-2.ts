/**
 * Terminus 2 (agent name `terminus-2`).
 *
 * Terminus 2 types keystrokes into a tmux session and reads the screen back.
 * Harbor's agent (harbor/agents/terminus_2/terminus_2.py) writes each parsed
 * command as a tool call `bash_command` with arguments
 * `{ "keystrokes": "<text>", "duration": <seconds> }` and the screen text as
 * the observation. `_execute_commands` returns only a timeout flag and that
 * screen text: no exit status is captured, and no error flag is written.
 *
 * So this agent has NO status rule. Its commands are recognised as shell
 * commands, their exit status is reported as not recorded, and a trial's
 * failure data is unavailable.
 *
 * A step that sends several commands has one observation with no
 * `source_call_id` (the screen after the whole batch); it cannot be tied to
 * one command and is kept as the step's detached output.
 */

import { otherTool, shellTool } from './tools';
import type { AgentProfile } from './types';

export const terminus2: AgentProfile = {
  id: 'terminus-2',
  agentNames: ['terminus-2'],
  tools: {
    bash_command: shellTool(['keystrokes']),
    mark_task_complete: otherTool(),
  },
  rules: [],
};
