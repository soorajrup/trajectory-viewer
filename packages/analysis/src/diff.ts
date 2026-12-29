/**
 * Unified-diff helpers. `diff` (npm) does the line comparison when both sides
 * of a change are known; everything else here is formatting and reading.
 */

import { applyPatch, structuredPatch } from 'diff';
import { countLines } from './util';

export interface DiffResult {
  diff: string;
  linesAdded: number;
  linesDeleted: number;
}

function headerPath(prefix: 'a' | 'b', path: string): string {
  return path.startsWith('/') ? `${prefix}${path}` : `${prefix}/${path}`;
}

function bodyLines(text: string, sign: '+' | '-'): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  const endsWithNewline = text.endsWith('\n');
  if (endsWithNewline) lines.pop();
  const out = lines.map((line) => `${sign}${line}`);
  if (!endsWithNewline) out.push('\\ No newline at end of file');
  return out;
}

/** A created file: every line added. */
export function addedDiff(path: string, content: string): DiffResult {
  const n = countLines(content);
  const lines = [`--- /dev/null`, `+++ ${headerPath('b', path)}`];
  if (n > 0) lines.push(`@@ -0,0 +1,${n} @@`, ...bodyLines(content, '+'));
  return { diff: lines.join('\n'), linesAdded: n, linesDeleted: 0 };
}

/** A deleted file whose content was known: every line removed. */
export function removedDiff(path: string, content: string): DiffResult {
  const n = countLines(content);
  const lines = [`--- ${headerPath('a', path)}`, `+++ /dev/null`];
  if (n > 0) lines.push(`@@ -1,${n} +0,0 @@`, ...bodyLines(content, '-'));
  return { diff: lines.join('\n'), linesAdded: 0, linesDeleted: n };
}

/** Diff between two known contents. Line numbers are real. */
export function contentDiff(path: string, before: string, after: string, context: number): DiffResult {
  const patch = structuredPatch(headerPath('a', path), headerPath('b', path), before, after, undefined, undefined, { context });
  const lines = [`--- ${headerPath('a', path)}`, `+++ ${headerPath('b', path)}`];
  let added = 0;
  let deleted = 0;
  for (const hunk of patch.hunks) {
    // Unified format: a side with no lines is numbered by the line before it.
    const oldStart = hunk.oldLines === 0 ? hunk.oldStart - 1 : hunk.oldStart;
    const newStart = hunk.newLines === 0 ? hunk.newStart - 1 : hunk.newStart;
    lines.push(`@@ -${oldStart},${hunk.oldLines} +${newStart},${hunk.newLines} @@`);
    for (const line of hunk.lines) {
      if (line.startsWith('+')) added += 1;
      else if (line.startsWith('-')) deleted += 1;
      lines.push(line);
    }
  }
  return { diff: lines.join('\n'), linesAdded: added, linesDeleted: deleted };
}

/**
 * An edit known only by its old and new text: that hunk and nothing around it.
 * Where the text sits in the file is not recorded, so the hunk header carries
 * line 1 as a placeholder; callers mark the result `lineNumbersKnown: false`.
 */
export function hunkOnlyDiff(path: string, edits: readonly { oldText: string; newText: string }[]): DiffResult {
  const lines = [`--- ${headerPath('a', path)}`, `+++ ${headerPath('b', path)}`];
  let added = 0;
  let deleted = 0;
  for (const edit of edits) {
    const oldLines = edit.oldText === '' ? [] : edit.oldText.replace(/\n$/, '').split('\n');
    const newLines = edit.newText === '' ? [] : edit.newText.replace(/\n$/, '').split('\n');
    lines.push(`@@ -1,${oldLines.length} +1,${newLines.length} @@`);
    for (const l of oldLines) lines.push(`-${l}`);
    for (const l of newLines) lines.push(`+${l}`);
    added += newLines.length;
    deleted += oldLines.length;
  }
  return { diff: lines.join('\n'), linesAdded: added, linesDeleted: deleted };
}

/** Appended text when the file before it is not known: added lines, position unknown. */
export function appendedDiff(path: string, text: string): DiffResult {
  const n = countLines(text);
  const lines = [`--- ${headerPath('a', path)}`, `+++ ${headerPath('b', path)}`];
  if (n > 0) lines.push(`@@ -1,0 +1,${n} @@`, ...bodyLines(text, '+'));
  return { diff: lines.join('\n'), linesAdded: n, linesDeleted: 0 };
}

export function countDiffLines(diff: string): { added: number; deleted: number } {
  let added = 0;
  let deleted = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) added += 1;
    else if (line.startsWith('-')) deleted += 1;
  }
  return { added, deleted };
}

/**
 * Full content of a newly created file, read back from a recorded diff that
 * only adds lines. Undefined when the diff removes or keeps any line, because
 * then it does not describe a whole file.
 */
export function contentFromAddedDiff(diff: string): string | undefined {
  const out: string[] = [];
  let noFinalNewline = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) continue;
    if (line.startsWith('diff ') || line.startsWith('index ') || line.startsWith('new file mode')) continue;
    if (line.startsWith('\\')) {
      noFinalNewline = true;
      continue;
    }
    if (line.startsWith('+')) {
      out.push(line.slice(1));
      continue;
    }
    if (line === '') continue; // trailing newline of the diff text itself
    return undefined; // a context or removed line
  }
  if (out.length === 0) return '';
  return noFinalNewline ? out.join('\n') : `${out.join('\n')}\n`;
}

/** Apply a recorded unified diff to known content. Undefined when it does not apply cleanly. */
export function applyRecordedDiff(content: string, diff: string): string | undefined {
  if (!/^@@ -\d+(,\d+)? \+\d+(,\d+)? @@/m.test(diff)) return undefined;
  try {
    const result = applyPatch(content, diff);
    return result === false ? undefined : result;
  } catch {
    return undefined;
  }
}

const HUNK_HEADER = /^@@ -\d+(,\d+)? \+\d+(,\d+)? @@/;

/**
 * A recorded diff, given the file header and hunk header it may lack.
 *
 * Recorded diffs come as written by whoever produced the trajectory: some are
 * full unified diffs, some are a bare hunk (`@@ … @@` and its lines), some
 * only the changed lines (`+hello`). The changed lines are never altered.
 * `lineNumbersKnown` is false when a hunk header had to be supplied, because
 * the line numbers in it are then placeholders.
 */
export function recordedDiff(path: string, diff: string): DiffResult & { lineNumbersKnown: boolean } {
  const lines = diff.replace(/\n$/, '').split('\n');
  let k = 0;
  while (k < lines.length && /^(diff |index |--- |\+\+\+ |new file mode|deleted file mode)/.test(lines[k] as string)) k += 1;
  const header = lines.slice(0, k);
  const body = lines.slice(k);
  const hasFileHeader = header.some((l) => l.startsWith('--- ')) && header.some((l) => l.startsWith('+++ '));
  const hasHunkHeader = body.some((l) => HUNK_HEADER.test(l));
  let added = 0;
  let deleted = 0;
  let kept = 0;
  for (const line of body) {
    if (line.startsWith('+')) added += 1;
    else if (line.startsWith('-')) deleted += 1;
    else if (line.startsWith(' ')) kept += 1;
  }
  const out = hasFileHeader ? [...header] : [`--- ${headerPath('a', path)}`, `+++ ${headerPath('b', path)}`];
  if (!hasHunkHeader && body.length > 0) out.push(`@@ -1,${deleted + kept} +1,${added + kept} @@`);
  out.push(...body);
  return { diff: out.join('\n'), linesAdded: added, linesDeleted: deleted, lineNumbersKnown: hasHunkHeader };
}
