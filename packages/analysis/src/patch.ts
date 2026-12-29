/**
 * Reader for the patch envelope used by the `apply_patch` tool:
 *
 *   *** Begin Patch
 *   *** Add File: path          (followed by `+` lines: the whole file)
 *   *** Delete File: path
 *   *** Update File: path       (optionally `*** Move to: newpath`, then hunks)
 *   @@ optional anchor text
 *    context line
 *   -removed line
 *   +added line
 *   *** End Patch
 *
 * The envelope carries no line numbers. Hunks are returned as old/new text
 * pairs (context plus removed lines, context plus added lines) so they can be
 * applied to known content, and as recorded hunk text for display.
 */

import type { FileOp } from './model';

/** File operations without the `via` field, which the caller fills in. */
export type PatchOp = Omit<FileOp, 'via'>;

interface Hunk {
  anchor: string;
  lines: string[]; // each starts with ' ', '-' or '+'
}

export function parseApplyPatch(text: string): PatchOp[] | undefined {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let i = lines.findIndex((line) => line.trim() === '*** Begin Patch');
  if (i === -1) return undefined;
  i += 1;
  const ops: PatchOp[] = [];

  const isSectionStart = (line: string): boolean =>
    line.startsWith('*** Add File: ') ||
    line.startsWith('*** Delete File: ') ||
    line.startsWith('*** Update File: ') ||
    line.trim() === '*** End Patch';

  while (i < lines.length) {
    const line = lines[i] as string;
    if (line.trim() === '*** End Patch') break;

    if (line.startsWith('*** Add File: ')) {
      const path = line.slice('*** Add File: '.length).trim();
      i += 1;
      const body: string[] = [];
      while (i < lines.length && !isSectionStart(lines[i] as string)) {
        const l = lines[i] as string;
        if (l.startsWith('+')) body.push(l.slice(1));
        i += 1;
      }
      const content = body.length > 0 ? `${body.join('\n')}\n` : '';
      ops.push({ op: 'create', path, content, linesAdded: body.length, linesDeleted: 0 });
      continue;
    }

    if (line.startsWith('*** Delete File: ')) {
      ops.push({ op: 'delete', path: line.slice('*** Delete File: '.length).trim() });
      i += 1;
      continue;
    }

    if (line.startsWith('*** Update File: ')) {
      const from = line.slice('*** Update File: '.length).trim();
      let path = from;
      i += 1;
      if (i < lines.length && (lines[i] as string).startsWith('*** Move to: ')) {
        path = (lines[i] as string).slice('*** Move to: '.length).trim();
        i += 1;
      }
      const hunks: Hunk[] = [];
      let hunk: Hunk | undefined;
      while (i < lines.length && !isSectionStart(lines[i] as string)) {
        const l = lines[i] as string;
        i += 1;
        if (l.startsWith('@@')) {
          hunk = { anchor: l.slice(2).trim(), lines: [] };
          hunks.push(hunk);
          continue;
        }
        if (l.trim() === '*** End of File') continue;
        if (!hunk) {
          hunk = { anchor: '', lines: [] };
          hunks.push(hunk);
        }
        if (l.startsWith(' ') || l.startsWith('-') || l.startsWith('+')) hunk.lines.push(l);
        // A blank context line written without its leading space. The last line
        // of the input is the remainder after a final newline, not a line.
        else if (l === '' && i < lines.length) hunk.lines.push(' ');
      }
      const real = hunks.filter((h) => h.lines.some((l) => l.startsWith('-') || l.startsWith('+')));
      if (path !== from) ops.push({ op: 'move', path, from });
      if (real.length > 0) {
        const edits = real.map((h) => ({
          oldText: h.lines.filter((l) => !l.startsWith('+')).map((l) => l.slice(1)).join('\n'),
          newText: h.lines.filter((l) => !l.startsWith('-')).map((l) => l.slice(1)).join('\n'),
        }));
        let added = 0;
        let deleted = 0;
        const diffLines: string[] = [];
        for (const h of real) {
          const oldCount = h.lines.filter((l) => !l.startsWith('+')).length;
          const newCount = h.lines.filter((l) => !l.startsWith('-')).length;
          added += h.lines.filter((l) => l.startsWith('+')).length;
          deleted += h.lines.filter((l) => l.startsWith('-')).length;
          // Line numbers are not part of the envelope; 1 is a placeholder (see FileChange.lineNumbersKnown).
          diffLines.push(`@@ -1,${oldCount} +1,${newCount} @@${h.anchor ? ` ${h.anchor}` : ''}`, ...h.lines);
        }
        const first = edits[0] as { oldText: string; newText: string };
        ops.push({
          op: 'edit',
          path,
          edits,
          oldText: first.oldText,
          newText: first.newText,
          diff: diffLines.join('\n'),
          linesAdded: added,
          linesDeleted: deleted,
        });
      }
      continue;
    }

    i += 1; // a line outside any section
  }
  return ops.length > 0 ? ops : undefined;
}
