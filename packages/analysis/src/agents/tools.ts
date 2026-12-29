/**
 * Readers for tool-call arguments, shared by the agent profiles.
 *
 * Each builder returns a function from a tool's arguments to what the call
 * is: its kind, its shell command or target path, and any file operations
 * the arguments spell out.
 */

import type { FileOp } from '../model';
import { parseApplyPatch } from '../patch';
import { inferShellFileOps, joinArgv } from '../shell';
import { countLines, isObject, pickString } from '../util';
import type { ToolClass, ToolReader } from './types';

const CWD_KEYS = ['workdir', 'cwd'] as const;

/** A shell tool. `commandKeys` are tried in order; the value may be a string or an argv array. */
export function shellTool(commandKeys: readonly string[]): ToolReader {
  return (args) => {
    let command: string | undefined;
    if (isObject(args)) {
      for (const key of commandKeys) {
        const value = args[key];
        if (typeof value === 'string') {
          command = value;
          break;
        }
        if (Array.isArray(value) && value.every((v) => typeof v === 'string')) {
          // `apply_patch` run through a shell tool as argv: the patch is the second element.
          if (value[0] === 'apply_patch' && typeof value[1] === 'string') {
            const viaPatch = patchClass(value[1]);
            if (viaPatch) return viaPatch;
          }
          command = joinArgv(value as string[]);
          break;
        }
      }
    }
    if (command === undefined) return { kind: 'shell' };
    const cwd = pickString(args, CWD_KEYS);
    const fileOps = inferShellFileOps(command, cwd);
    return { kind: 'shell', shell: cwd === undefined ? { command } : { command, cwd }, ...(fileOps.length > 0 ? { fileOps } : {}) };
  };
}

export function scriptTool(): ToolReader {
  return () => ({ kind: 'script' });
}

export function readTool(pathKeys: readonly string[]): ToolReader {
  return (args) => withPath({ kind: 'file_read' }, pickString(args, pathKeys));
}

export function searchTool(pathKeys: readonly string[] = ['path']): ToolReader {
  return (args) => withPath({ kind: 'file_search' }, pickString(args, pathKeys));
}

export function listTool(pathKeys: readonly string[] = ['path']): ToolReader {
  return (args) => withPath({ kind: 'file_list' }, pickString(args, pathKeys));
}

export function subagentTool(): ToolReader {
  return () => ({ kind: 'subagent' });
}

export function otherTool(): ToolReader {
  return () => ({ kind: 'other' });
}

/** A tool that writes a whole file: `{ <path>, <content> }`. */
export function writeTool(pathKeys: readonly string[], contentKeys: readonly string[]): ToolReader {
  return (args) => {
    const path = pickString(args, pathKeys);
    if (path === undefined) return { kind: 'file_write' };
    const content = pickString(args, contentKeys);
    const op: FileOp =
      content === undefined
        ? { op: 'create', path, via: 'arguments', touchedOnly: true, note: 'content not in arguments' }
        : { op: 'create', path, via: 'arguments', content, linesAdded: countLines(content), linesDeleted: 0 };
    return { kind: 'file_write', path, fileOps: [op] };
  };
}

/** A tool that replaces old text with new text: `{ <path>, <old>, <new>, replace_all? }`. */
export function editTool(pathKeys: readonly string[], oldKeys: readonly string[], newKeys: readonly string[]): ToolReader {
  return (args) => {
    const path = pickString(args, pathKeys);
    if (path === undefined) return { kind: 'file_write' };
    const oldText = pickString(args, oldKeys);
    const newText = pickString(args, newKeys);
    if (oldText === undefined || newText === undefined) {
      return { kind: 'file_write', path, fileOps: [{ op: 'edit', path, via: 'arguments', touchedOnly: true, note: 'old and new text not in arguments' }] };
    }
    const replaceAll = isObject(args) && args.replace_all === true;
    return { kind: 'file_write', path, fileOps: [editOp(path, [{ oldText, newText, ...(replaceAll ? { replaceAll } : {}) }])] };
  };
}

/** A tool that applies several old/new replacements to one file: `{ <path>, edits: [{ old_string, new_string }] }`. */
export function multiEditTool(pathKeys: readonly string[]): ToolReader {
  return (args) => {
    const path = pickString(args, pathKeys);
    if (path === undefined) return { kind: 'file_write' };
    const edits: { oldText: string; newText: string; replaceAll?: boolean }[] = [];
    const list = isObject(args) && Array.isArray(args.edits) ? args.edits : [];
    for (const item of list) {
      const oldText = pickString(item, ['old_string', 'old_str', 'oldText']);
      const newText = pickString(item, ['new_string', 'new_str', 'newText']);
      if (oldText === undefined || newText === undefined) continue;
      edits.push({ oldText, newText, ...(isObject(item) && item.replace_all === true ? { replaceAll: true } : {}) });
    }
    if (edits.length === 0) {
      return { kind: 'file_write', path, fileOps: [{ op: 'edit', path, via: 'arguments', touchedOnly: true, note: 'edits not in arguments' }] };
    }
    return { kind: 'file_write', path, fileOps: [editOp(path, edits)] };
  };
}

/** A tool that names a file it changes without saying how (a notebook cell edit, for example). */
export function pathOnlyWriteTool(pathKeys: readonly string[], note: string): ToolReader {
  return (args) => {
    const path = pickString(args, pathKeys);
    if (path === undefined) return { kind: 'file_write' };
    return { kind: 'file_write', path, fileOps: [{ op: 'edit', path, via: 'arguments', touchedOnly: true, note }] };
  };
}

/** The `apply_patch` tool: the patch envelope is one string under one of `textKeys`. */
export function patchTool(textKeys: readonly string[]): ToolReader {
  return (args) => {
    const text = typeof args === 'string' ? args : pickString(args, textKeys);
    return (text === undefined ? undefined : patchClass(text)) ?? { kind: 'file_write' };
  };
}

function patchClass(text: string): ToolClass | undefined {
  const parsed = parseApplyPatch(text);
  if (!parsed) return undefined;
  const fileOps: FileOp[] = parsed.map((op) => ({ ...op, via: 'arguments' }));
  const first = fileOps[0] as FileOp;
  return { kind: 'file_write', path: first.path, fileOps };
}

/**
 * The `str_replace_editor` family: one tool with a `command` argument
 * (`view`, `create`, `str_replace`, `insert`, `undo_edit`).
 */
export function strReplaceEditorTool(): ToolReader {
  return (args) => {
    const path = pickString(args, ['path', 'file_path']);
    const command = pickString(args, ['command']);
    if (command === 'view') return withPath({ kind: 'file_read' }, path);
    if (path === undefined) return { kind: 'file_write' };
    if (command === 'create') {
      const content = pickString(args, ['file_text', 'content']);
      if (content !== undefined) {
        return { kind: 'file_write', path, fileOps: [{ op: 'create', path, via: 'arguments', content, linesAdded: countLines(content), linesDeleted: 0 }] };
      }
    }
    if (command === 'str_replace') {
      const oldText = pickString(args, ['old_str', 'old_string']);
      const newText = pickString(args, ['new_str', 'new_string']) ?? '';
      if (oldText !== undefined) return { kind: 'file_write', path, fileOps: [editOp(path, [{ oldText, newText }])] };
    }
    if (command === 'insert') {
      const newText = pickString(args, ['new_str', 'insert_text']);
      if (newText !== undefined) {
        // An insertion at a line number: the added lines are known, the rest of the file is not.
        return {
          kind: 'file_write',
          path,
          fileOps: [{ op: 'edit', path, via: 'arguments', edits: [{ oldText: '', newText }], oldText: '', newText, linesAdded: countLines(newText), linesDeleted: 0 }],
        };
      }
    }
    return { kind: 'file_write', path, fileOps: [{ op: 'edit', path, via: 'arguments', touchedOnly: true, note: command ?? 'edit' }] };
  };
}

function editOp(path: string, edits: { oldText: string; newText: string; replaceAll?: boolean }[]): FileOp {
  const first = edits[0] as { oldText: string; newText: string };
  let added = 0;
  let deleted = 0;
  for (const edit of edits) {
    added += countLines(edit.newText);
    deleted += countLines(edit.oldText);
  }
  return { op: 'edit', path, via: 'arguments', edits, oldText: first.oldText, newText: first.newText, linesAdded: added, linesDeleted: deleted };
}

function withPath(base: ToolClass, path: string | undefined): ToolClass {
  return path === undefined ? base : { ...base, path };
}
