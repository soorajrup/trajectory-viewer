/**
 * The commands' results as text for a person: compact, in aligned columns.
 * Built from the same data `--json` prints.
 */

import type { DiffResult, FailureCount, FailuresResult, FilesResult, FlagsResult, RefOut, SearchResult, TriageResult } from './commands';

export interface Style {
  bold(text: string): string;
  dim(text: string): string;
}

export const PLAIN: Style = { bold: (text) => text, dim: (text) => text };
export const COLOUR: Style = { bold: (text) => `\u001b[1m${text}\u001b[22m`, dim: (text) => `\u001b[2m${text}\u001b[22m` };

// The three sequences `COLOUR` writes. Nothing else may reach a terminal as a control.
const OUR_STYLE = /\u001b\[(?:1|2|22)m/g;
// Control characters (all but newline and tab), and the characters that reorder text on screen.
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

const shown = (char: string): string => {
  const code = char.charCodeAt(0);
  return code <= 0xff ? `\\x${code.toString(16).padStart(2, '0')}` : `\\u${code.toString(16).padStart(4, '0')}`;
};

/**
 * Text that is safe to print to a terminal. Commands, task names and test
 * names come from the trial, and a trial can hold escape sequences that
 * retitle the window, clear the screen, move the cursor or hide text. Each
 * control character is printed as its code (`\x1b`) instead, so it does
 * nothing and a reader can see it was there. Bold and dim, which this
 * program writes itself, are kept.
 */
export function forTerminal(text: string): string {
  let out = '';
  let last = 0;
  for (const match of text.matchAll(OUR_STYLE)) {
    out += text.slice(last, match.index).replace(CONTROLS, shown) + match[0];
    last = match.index + match[0].length;
  }
  return out + text.slice(last).replace(CONTROLS, shown);
}

/** Rows as aligned columns. The last column is not padded. With `head`, the first row is a heading. */
export function table(rows: readonly (readonly string[])[], indent = '', head?: Style): string[] {
  const widths: number[] = [];
  for (const row of rows) row.forEach((cell, column) => (widths[column] = Math.max(widths[column] ?? 0, cell.length)));
  return rows.map((row, index) => {
    const line = row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column] ?? 0))).join('  ').trimEnd();
    return indent + (head && index === 0 ? head.bold(line) : line);
  });
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** `3`, `at least 3` or `not known`. */
export function countText(count: FailureCount): string {
  if (count.exact !== null) return String(count.exact);
  return count.atLeast !== null ? `at least ${count.atLeast}` : 'not known';
}

function rewardText(reward: unknown, exception: string | null): string {
  if (reward === null || reward === undefined) return exception ?? 'none';
  if (typeof reward !== 'object') return String(reward);
  const entries = Object.entries(reward as Record<string, unknown>);
  const only = entries[0];
  if (entries.length === 1 && only) return String(only[1]);
  return entries.map(([key, value]) => `${key} ${String(value)}`).join(', ');
}

function who(result: { task: string | null; agent: string | null; model: string | null; readFrom: string; format: string }): string {
  return [result.task ?? 'task not recorded', result.agent ?? 'agent not recorded', result.model, `${result.format} (${result.readFrom})`].filter(Boolean).join(' · ');
}

export function failuresText(results: FailuresResult[], opts: { details: boolean }, style: Style): string[] {
  if (results.length === 0) return [];
  const lines = table(
    [
      ['TRIAL', 'FAILURES', 'STATUS KNOWN FOR', 'RESULT', 'OPENS AT'],
      ...results.map((result) => [
        result.path,
        countText(result.failureCount),
        `${result.commands.withStatus} of ${plural(result.commands.total, 'command', 'commands')}`,
        result.strip.headline,
        `step ${result.strip.landingStep}`,
      ]),
    ],
    '',
    style,
  );
  if (!opts.details && results.length > 1) return [...lines, '', style.dim('Marks and the strip of each trial: add --details, or name one trial.')];
  for (const result of results) {
    lines.push('', style.bold(result.path), `  ${who(result)}`);
    lines.push(`  ${result.strip.headline} [${result.strip.case}], opens at step ${result.strip.landingStep}`);
    for (const line of result.strip.lines) lines.push(`    ${line}`);
    lines.push(`  failures: ${countText(result.failureCount)} (${result.availability}; ${result.source})`);
    if (result.note) lines.push(`  note: ${result.note}`);
    if (result.marks.length > 0) lines.push(...table([['STEP', 'KIND', 'DETAIL'], ...result.marks.map((mark) => [String(mark.step), mark.kind, oneLine(mark.detail)])], '  '));
    if (result.withheldMarks.length > 0) {
      lines.push(`  ${plural(result.withheldMarks.length, 'mark', 'marks')} not counted, because the status of no command is known:`);
      lines.push(...table(result.withheldMarks.map((mark) => [String(mark.step), mark.kind, oneLine(mark.detail)]), '    '));
    }
  }
  return lines;
}

export function flagsText(results: FlagsResult[], opts: { details: boolean }, style: Style): string[] {
  if (results.length === 0) return [];
  const kinds = (result: FlagsResult): string =>
    Object.entries(result.summary)
      .filter(([, entry]) => entry.count !== null && entry.count > 0)
      .map(([kind, entry]) => `${kind} ${entry.count}`)
      .join(', ') || (result.notChecked.length > 0 ? 'none found in what was checked' : 'none found');
  // As in the app: a number only when every kind was checked, `N+` when some
  // were not, `n/a` when none could be. A lack of flags is never shown as 0
  // for a trial that was not checked.
  const unchecked = (result: FlagsResult): 'none' | 'some' | 'all' => {
    const entries = Object.values(result.summary);
    const missing = entries.filter((entry) => !entry.checked).length;
    if (missing === 0 && result.notChecked.length === 0) return 'none';
    return entries.length > 0 && missing === entries.length ? 'all' : 'some';
  };
  const counted = (result: FlagsResult, n: number): string => {
    const state = unchecked(result);
    return state === 'all' ? 'n/a' : state === 'some' ? `${n}+` : String(n);
  };
  const lines = table(
    [
      ['TRIAL', 'FLAGS', 'HIGH', 'KINDS', 'NOT CHECKED'],
      ...results.map((result) => [
        result.path,
        counted(result, result.flags.length),
        counted(result, result.flags.filter((flag) => flag.severity === 'high').length),
        kinds(result),
        result.notChecked.map((entry) => entry.kind).join(', ') || '-',
      ]),
    ],
    '',
    style,
  );
  if (!opts.details && results.length > 1) return [...lines, '', style.dim('Each flag with its step and evidence: add --details, or name one trial.')];
  for (const result of results) {
    lines.push('', style.bold(result.path), `  ${who(result)}`);
    if (result.flags.length === 0) {
      const state = unchecked(result);
      lines.push(state === 'all' ? '  could not be checked for flags' : state === 'some' ? '  no flags in what was checked' : '  no flags');
    }
    else {
      lines.push(
        ...table(
          [
            ['STEP', 'SEVERITY', 'KIND', 'OUTCOME', 'EVIDENCE'],
            ...result.flags.map((flag) => [
              String(flag.step),
              flag.severity,
              flag.kind,
              flag.outcome,
              oneLine(flag.evidence) + (flag.count !== null ? ` (${flag.count} times, last at step ${flag.lastStep ?? '?'})` : ''),
            ]),
          ],
          '  ',
        ),
      );
    }
    for (const entry of result.notChecked) lines.push(`  not checked: ${entry.kind}: ${entry.reason}`);
  }
  return lines;
}

export function filesText(results: FilesResult[], opts: { diffs: boolean }, style: Style): string[] {
  const lines: string[] = [];
  const lineCounts = (added: number | null, deleted: number | null): string => (added === null && deleted === null ? '' : `+${added ?? '?'} -${deleted ?? '?'}`);
  for (const result of results) {
    if (lines.length > 0) lines.push('');
    const { counts } = result;
    lines.push(style.bold(result.path), `  ${who(result)}`);
    lines.push(`  ${plural(counts.files, 'file', 'files')}: ${counts.added} added, ${counts.modified} modified, ${counts.deleted} deleted; ${plural(counts.attempted, 'change', 'changes')} asked for and not applied`);
    if (result.files.length > 0) {
      lines.push(
        ...table(
          [
            ['STATUS', 'CHANGES', 'LINES', 'CONFIDENCE', 'STEPS', 'PATH'],
            ...result.files.map((file) => {
              const added = file.changes.every((change) => change.linesAdded === null) ? null : file.changes.reduce((sum, change) => sum + (change.linesAdded ?? 0), 0);
              const deleted = file.changes.every((change) => change.linesDeleted === null) ? null : file.changes.reduce((sum, change) => sum + (change.linesDeleted ?? 0), 0);
              const steps = [...new Set(file.changes.map((change) => change.step))];
              return [
                file.status,
                String(file.changes.length),
                lineCounts(added, deleted) || '-',
                [...new Set(file.changes.map((change) => change.confidence))].join(', '),
                steps.length > 6 ? `${steps.slice(0, 6).join(', ')}, …` : steps.join(', '),
                file.path,
              ];
            }),
          ],
          '  ',
        ),
      );
    }
    if (result.attempted.length > 0) {
      lines.push('  asked for, not applied:');
      lines.push(...table(result.attempted.map((change) => [`step ${change.step}`, change.op, change.path]), '    '));
    }
    if (opts.diffs) {
      for (const change of [...result.files.flatMap((file) => file.changes), ...result.attempted]) {
        lines.push('', `  ${change.path}, step ${change.step}: ${change.op}, ${change.confidence}, ${change.outcome}${change.note ? ` (${change.note})` : ''}`);
        if (change.diff) lines.push(...change.diff.replace(/\n$/, '').split('\n').map((line) => `    ${line}`));
        else lines.push('    (no diff: the content is not recorded)');
      }
    }
  }
  return lines;
}

export function triageText(results: TriageResult[], style: Style): string[] {
  const lines: string[] = [];
  for (const result of results) {
    if (lines.length > 0) lines.push('');
    const { totals } = result;
    lines.push(style.bold(`${result.job}  (${result.path})`));
    lines.push(`  ${plural(totals.trials, 'trial', 'trials')}: ${totals.passed} passed, ${totals.unsuccessful} unsuccessful, ${totals.noVerdict} no verdict, ${totals.unreadable} could not be read`);
    for (const group of result.groups) {
      lines.push('', `  ${plural(group.count, 'trial', 'trials')}  ${group.label}  ${style.dim(`[from: ${group.basisLabel}]`)}`);
      lines.push(...table(group.trials.map((trial) => [trial.path, trial.task ?? 'task not recorded', [trial.agent, trial.model].filter(Boolean).join(' · ') || 'agent not recorded', trial.reason]), '    '));
      for (const note of group.notes) lines.push(style.dim(`    ${note.name}${group.count > 1 ? ` (${plural(note.count, 'trial', 'trials')})` : ''}`));
    }
    if (result.noVerdict.length > 0) {
      lines.push('', '  No verdict (not counted as passed or as failed):');
      lines.push(...table(result.noVerdict.map((trial) => [trial.path, trial.reason]), '    '));
    }
    if (result.unreadable.length > 0) {
      lines.push('', '  Could not be read (whether they passed is not known):');
      lines.push(...table(result.unreadable.map((trial) => [trial.path, trial.message]), '    '));
    }
  }
  return lines;
}

export function diffText(results: DiffResult[], style: Style): string[] {
  const lines: string[] = [];
  const at = (ref: RefOut | null): string => (ref ? `step ${ref.step}  ${ref.label}` : '(no more actions)');
  for (const result of results) {
    const { a, b } = result;
    lines.push(
      ...table(
        [
        ['', 'A', 'B'],
        ['trial', a.path, b.path],
        ['task', a.task ?? 'not recorded', b.task ?? 'not recorded'],
        ['agent', [a.agent, a.model].filter(Boolean).join(' · ') || 'not recorded', [b.agent, b.model].filter(Boolean).join(' · ') || 'not recorded'],
        ['reward', rewardText(a.reward, a.exception), rewardText(b.reward, b.exception)],
        ['steps', String(a.steps), String(b.steps)],
        ['actions', String(a.actions), String(b.actions)],
        ['failures', countText(a.failureCount), countText(b.failureCount)],
        ],
        '',
        style,
      ),
    );
    if (result.sameTask !== true) lines.push('', result.sameTask === false ? 'These are trials of different tasks, lined up because --force was given.' : 'The task of one trial is not recorded; lined up because --force was given.');
    lines.push('', result.emptyPrefix ? 'The trials differ from the first action.' : `The first ${plural(result.matched, 'action is', 'actions are')} the same.`);
    for (const pair of result.matchedWithDifferentContent) lines.push(`  same file, different content: A step ${pair.a.step}, B step ${pair.b.step}  ${pair.a.label}`);
    if (!result.divergence) lines.push('The trials match to the end.');
    else {
      lines.push('They diverge at:', ...table([['A', at(result.divergence.a)], ['B', at(result.divergence.b)]], '  '));
      for (const [name, tail] of [['A', result.tails.a], ['B', result.tails.b]] as const) {
        lines.push('', `${name} after that: ${plural(tail.count, 'action', 'actions')}${tail.truncated ? `, the first ${tail.items.length} shown` : ''}`);
        lines.push(...table(tail.items.map((ref) => [`step ${ref.step}`, ref.label]), '  '));
      }
      if (result.crossLinks.length > 0) {
        lines.push('', `Both sides, after the divergence (${plural(result.crossLinks.length, 'link', 'links')}):`);
        lines.push(...table(result.crossLinks.map((link) => [`A step ${link.a.step}`, `B step ${link.b.step}`, link.a.label]), '  '));
      }
    }
  }
  return lines;
}

export function searchText(results: SearchResult[], style: Style): string[] {
  const lines: string[] = [];
  const withHits = results.filter((result) => result.hitCount > 0);
  for (const result of withHits) {
    lines.push(style.bold(result.path) + `  ${plural(result.hitCount, 'hit', 'hits')}${result.limitReached ? ' (stopped at the limit; there may be more)' : ''}`);
    lines.push(...table(result.hits.map((hit) => [`step ${hit.step}`, hit.field, hit.matches > 1 ? `×${hit.matches}` : '', hit.snippet]), '  '), '');
  }
  if (results.length > 0) {
    const hits = results.reduce((sum, result) => sum + result.hitCount, 0);
    lines.push(hits === 0 ? `No hits in ${plural(results.length, 'trial', 'trials')}.` : `${plural(hits, 'hit', 'hits')} in ${withHits.length} of ${plural(results.length, 'trial', 'trials')}.`);
  }
  return lines;
}
