/**
 * `trajectory-review failures|flags|files|triage|diff|search`: the analysis
 * library's results for trials on disk, as text or as one JSON document.
 *
 * Exit status: 0 when everything was read, 1 when something could not be
 * read (each such path is listed), 2 for a usage error.
 */

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { DEFAULT_SEARCH_LIMIT, DEFAULT_TAIL_LIMIT, diff, failures, files, flags, search, triage } from './commands';
import type { Outcome } from './commands';
import { COLOUR, PLAIN, diffText, failuresText, filesText, flagsText, forTerminal, searchText, triageText } from './text';
import type { Style } from './text';

declare const __TRAJECTORY_REVIEW_VERSION__: string | undefined;

export const COMMANDS = ['failures', 'flags', 'files', 'triage', 'diff', 'search'] as const;
export type Command = (typeof COMMANDS)[number];

export const EXIT_OK = 0;
export const EXIT_UNREAD = 1;
export const EXIT_USAGE = 2;

export interface Io {
  out(text: string): void;
  err(text: string): void;
  /** True when the output is a terminal that may be sent colour. */
  colour?: boolean;
  env?: Record<string, string | undefined>;
}

const USAGE = `usage: trajectory-review <command> [options] <path>...

Results of the review analysis for trials on disk. A path is a trial folder,
a job folder, or a folder of jobs.

  failures <path>...           where each trial failed: the count, the marks, the summary strip
  flags <path>...              integrity flags of each trial (changed tests, fetched from the internet, ...)
  files <trial>... [--diffs]   the files each trial changed; --diffs adds the diff text
  triage <job>...              a job's trials by outcome, the unsuccessful ones grouped by cause
  diff <trial A> <trial B>     where two trials of one task diverge  [--force] [--limit N]
  search <path>... --query TEXT   where a text occurs  [--case-sensitive] [--limit N]

options:
  --json       print one JSON document: { schema, generatedBy, results, errors }
  --details    failures, flags: the marks or flags of every trial, not only the table
  -h, --help   show this message
  --version    show the version

exit status: 0 everything was read; 1 something could not be read (listed
under "errors", or on standard error); 2 the command was not understood, or
diff was given trials of different tasks.`;

class UsageError extends Error {}

interface Parsed {
  paths: string[];
  flags: Set<string>;
  values: Map<string, string>;
}

/** Options are checked against what the command takes; anything else is a usage error. */
function parse(args: readonly string[], booleans: readonly string[], valued: readonly string[]): Parsed {
  const parsed: Parsed = { paths: [], flags: new Set(), values: new Map() };
  for (let k = 0; k < args.length; k += 1) {
    const arg = args[k] as string;
    if (arg === '--') {
      parsed.paths.push(...args.slice(k + 1));
      break;
    }
    if (!arg.startsWith('-') || arg === '-') {
      parsed.paths.push(arg);
      continue;
    }
    const equals = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const name = arg === '-q' ? '--query' : equals === -1 ? arg : arg.slice(0, equals);
    if (booleans.includes(name) && equals === -1) {
      parsed.flags.add(name);
    } else if (valued.includes(name)) {
      const value = equals === -1 ? args[++k] : arg.slice(equals + 1);
      if (value === undefined) throw new UsageError(`${name} needs a value`);
      parsed.values.set(name, value);
    } else {
      throw new UsageError(`unknown option: ${arg}`);
    }
  }
  return parsed;
}

function limitOf(parsed: Parsed, fallback: number): number {
  const given = parsed.values.get('--limit');
  if (given === undefined) return fallback;
  if (!/^\d+$/.test(given) || Number(given) < 1) throw new UsageError(`--limit must be a whole number of 1 or more, got: ${given}`);
  return Number(given);
}

function needPaths(parsed: Parsed, command: Command, what: string): void {
  if (parsed.paths.length === 0) throw new UsageError(`${command} needs ${what}`);
}

export function version(env: Record<string, string | undefined> = {}): string {
  return env.TRAJECTORY_REVIEW_VERSION || (typeof __TRAJECTORY_REVIEW_VERSION__ === 'string' ? __TRAJECTORY_REVIEW_VERSION__ : '0.0.0-dev');
}

/** Run one command line. Returns the exit status; everything printed goes through `io`. */
export function run(argv: readonly string[], io: Io): number {
  const env = io.env ?? {};
  const generatedBy = `trajectory-review ${version(env)}`;
  const [first, ...rest] = argv;
  if (first === undefined || first === '-h' || first === '--help' || first === 'help') {
    (first === undefined ? io.err : io.out)(USAGE);
    return first === undefined ? EXIT_USAGE : EXIT_OK;
  }
  if (first === '--version') {
    io.out(generatedBy);
    return EXIT_OK;
  }
  if (!(COMMANDS as readonly string[]).includes(first)) {
    io.err(`trajectory-review: unknown command: ${first}\n\n${USAGE}`);
    return EXIT_USAGE;
  }
  const command = first as Command;
  if (rest.includes('-h') || rest.includes('--help')) {
    io.out(USAGE);
    return EXIT_OK;
  }

  const style: Style = io.colour && !env.NO_COLOR ? COLOUR : PLAIN;
  let outcome: Outcome<unknown>;
  let lines: string[];
  let json: boolean;
  try {
    switch (command) {
      case 'failures': {
        const parsed = parse(rest, ['--json', '--details'], []);
        needPaths(parsed, command, 'at least one trial folder, job folder or folder of jobs');
        const result = failures(parsed.paths);
        [outcome, json, lines] = [result, parsed.flags.has('--json'), failuresText(result.results, { details: parsed.flags.has('--details') }, style)];
        break;
      }
      case 'flags': {
        const parsed = parse(rest, ['--json', '--details'], []);
        needPaths(parsed, command, 'at least one trial folder, job folder or folder of jobs');
        const result = flags(parsed.paths);
        [outcome, json, lines] = [result, parsed.flags.has('--json'), flagsText(result.results, { details: parsed.flags.has('--details') }, style)];
        break;
      }
      case 'files': {
        const parsed = parse(rest, ['--json', '--diffs'], []);
        needPaths(parsed, command, 'a trial folder');
        const diffs = parsed.flags.has('--diffs');
        const result = files(parsed.paths, { diffs });
        [outcome, json, lines] = [result, parsed.flags.has('--json'), filesText(result.results, { diffs }, style)];
        break;
      }
      case 'triage': {
        const parsed = parse(rest, ['--json'], []);
        needPaths(parsed, command, 'at least one job folder');
        const result = triage(parsed.paths);
        [outcome, json, lines] = [result, parsed.flags.has('--json'), triageText(result.results, style)];
        break;
      }
      case 'diff': {
        const parsed = parse(rest, ['--json', '--force'], ['--limit']);
        if (parsed.paths.length !== 2) throw new UsageError(`diff takes two trial folders, got ${parsed.paths.length}`);
        const result = diff(parsed.paths[0] as string, parsed.paths[1] as string, { force: parsed.flags.has('--force'), limit: limitOf(parsed, DEFAULT_TAIL_LIMIT) });
        [outcome, json, lines] = [result, parsed.flags.has('--json'), diffText(result.results, style)];
        break;
      }
      case 'search': {
        const parsed = parse(rest, ['--json', '--case-sensitive'], ['--query', '--limit']);
        const query = parsed.values.get('--query');
        if (query === undefined || query === '') throw new UsageError('search needs --query TEXT');
        needPaths(parsed, command, 'at least one trial folder, job folder or folder of jobs');
        const result = search(parsed.paths, { query, caseSensitive: parsed.flags.has('--case-sensitive'), limit: limitOf(parsed, DEFAULT_SEARCH_LIMIT) });
        [outcome, json, lines] = [result, parsed.flags.has('--json'), searchText(result.results, style)];
        break;
      }
    }
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    io.err(forTerminal(`trajectory-review ${command}: ${error.message}\nSee \`trajectory-review ${command} --help\`.`));
    return EXIT_USAGE;
  }

  if (json) {
    io.out(JSON.stringify({ schema: `trajectory-review/${command}@1`, generatedBy, results: outcome.results, errors: outcome.errors }, null, 2));
  } else {
    // Text for a terminal: nothing from a trial may act as a control sequence there.
    if (lines.length > 0) io.out(forTerminal(lines.join('\n')));
    for (const error of outcome.errors) io.err(forTerminal(`trajectory-review ${command}: ${error.path}: ${error.message}`));
  }
  if (outcome.refusal !== undefined) return EXIT_USAGE;
  return outcome.errors.length > 0 ? EXIT_UNREAD : EXIT_OK;
}

function isEntryPoint(): boolean {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return realpathSync(script) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  // A reader that stops early (`| head`) is not an error.
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EPIPE') process.exit(0);
    throw error;
  });
  // The status is set, not forced: a long document is still being written when `run` returns.
  process.exitCode = run(process.argv.slice(2), {
    out: (text) => void process.stdout.write(`${text}\n`),
    err: (text) => void process.stderr.write(`${text}\n`),
    colour: process.stdout.isTTY === true,
    env: process.env,
  });
}
