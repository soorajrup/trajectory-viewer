/**
 * Fallback for agents with no profile of their own.
 *
 * It recognises tools by the names the ATIF v2.0 canonical-actions catalog
 * lists as examples for each kind of action, so the timeline, file changes
 * from edit tools and trial alignment still work. It has NO status rule:
 * exit status and error flags are never read for an agent that is not named
 * in a profile, and such a trial's failure data is unavailable unless the
 * file itself records it (ATIF v2.0).
 *
 * Tool names are matched without regard to case here, because the same tool
 * is spelled `Read`, `read` and `read_file` across agents.
 */

import {
  editTool,
  listTool,
  multiEditTool,
  otherTool,
  patchTool,
  pathOnlyWriteTool,
  readTool,
  scriptTool,
  searchTool,
  shellTool,
  strReplaceEditorTool,
  subagentTool,
  writeTool,
} from './tools';
import type { AgentProfile, ToolReader } from './types';

const PATH = ['file_path', 'path', 'filePath', 'target_file', 'filename'] as const;
const COMMAND = ['command', 'cmd', 'keystrokes'] as const;
const OLD = ['old_string', 'old_str', 'oldText', 'oldString'] as const;
const NEW = ['new_string', 'new_str', 'newText', 'newString'] as const;
const CONTENT = ['content', 'file_text', 'contents'] as const;

const shell = shellTool(COMMAND);
const read = readTool(PATH);
const write = writeTool(PATH, CONTENT);
const edit = editTool(PATH, OLD, NEW);
const search = searchTool(['path', 'directory']);
const list = listTool(['path', 'directory']);
const subagent = subagentTool();

const tools: Record<string, ToolReader> = {
  // shell_command
  bash: shell,
  shell,
  exec_command: shell,
  shell_command: shell,
  local_shell: shell,
  local_shell_call: shell,
  run_command: shell,
  run_terminal_cmd: shell,
  bash_command: shell,
  execute_bash: shell,
  // script_exec
  execute_ipython_cell: scriptTool(),
  // file_read
  read,
  read_file: read,
  readtoolcall: read,
  // file_write
  write,
  write_file: write,
  edit,
  edit_file: edit,
  edittoolcall: edit,
  multiedit: multiEditTool(PATH),
  notebookedit: pathOnlyWriteTool(['notebook_path'], 'notebook cell edit'),
  patch: patchTool(['input', 'raw', 'patch', 'patch_text']),
  apply_patch: patchTool(['input', 'raw', 'patch', 'patch_text']),
  str_replace_editor: strReplaceEditorTool(),
  str_replace_based_edit_tool: strReplaceEditorTool(),
  // file_delete
  delete_file: (args) => {
    const base = read(args);
    return base.path === undefined ? { kind: 'file_delete' } : { kind: 'file_delete', path: base.path, fileOps: [{ op: 'delete', path: base.path, via: 'arguments' }] };
  },
  // file_search, file_list
  grep: search,
  grep_search: search,
  glob: list,
  ls: list,
  list,
  find_by_name: list,
  // subagent
  task: subagent,
  agent: subagent,
  spawn_agent: subagent,
  invoke_subagent: subagent,
  delegate_to_agent: subagent,
};

const fallback = otherTool();

export function genericTool(name: string): ToolReader {
  const key = name.toLowerCase();
  return (Object.prototype.hasOwnProperty.call(tools, key) ? tools[key] : undefined) ?? fallback;
}

export const generic: AgentProfile = {
  id: 'generic',
  agentNames: [],
  tools,
  rules: [],
};
