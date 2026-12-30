/**
 * A small reader for shell command text.
 *
 * It does not run or fully parse shell. It splits a command line into simple
 * commands with their words, redirects and here-documents, which is enough to
 * answer two questions: what is the first word of the command (for the benign
 * non-zero rule), and which files does the command write, remove, move or copy
 * with content that is visible in the command text itself.
 *
 * Anything the shell would compute at run time (`$VAR`, `$(…)`, backticks,
 * globs) is flagged `dynamic` and never used as a path or as file content.
 */

import type { FileOp } from './model';
import { parseApplyPatch } from './patch';
import { basename, resolvePosix } from './util';

export interface ShellWord {
  text: string;
  /** Contains an expansion the shell would evaluate (`$…`, backticks) or an unquoted glob. */
  dynamic: boolean;
  /** Any part of the word was quoted. */
  quoted: boolean;
}

export interface ShellRedirect {
  fd?: string;
  op: '>' | '>>' | '<';
  /** `&>` and `&>>`: both stdout and stderr. */
  both?: boolean;
  target: ShellWord;
}

export interface ShellHeredoc {
  delimiter: string;
  /** A quoted delimiter (`<<'EOF'`) switches expansion off inside the body. */
  quoted: boolean;
  body: string;
  /** False when the command text ended before the closing delimiter. */
  terminated: boolean;
}

export type ShellSeparator = '' | '&&' | '||' | ';' | '|' | '&' | '\n';

export interface SimpleCommand {
  words: ShellWord[];
  redirects: ShellRedirect[];
  heredoc?: ShellHeredoc;
  hereString?: ShellWord;
  /** What stood between the previous simple command and this one. */
  separatorBefore: ShellSeparator;
}

interface PendingHeredoc {
  command: SimpleCommand;
  delimiter: string;
  quoted: boolean;
  stripTabs: boolean;
}

const WORD_BREAK = new Set([' ', '\t', '\n', ';', '|', '&', '<', '>', '(', ')']);

export function parseShell(source: string): SimpleCommand[] {
  const commands: SimpleCommand[] = [];
  const pending: PendingHeredoc[] = [];
  let current: SimpleCommand = { words: [], redirects: [], separatorBefore: '' };
  let i = 0;
  const n = source.length;

  const finish = (separator: ShellSeparator): void => {
    if (current.words.length > 0 || current.redirects.length > 0 || current.heredoc || current.hereString) {
      commands.push(current);
      current = { words: [], redirects: [], separatorBefore: separator };
    } else if (separator !== '\n' || current.separatorBefore === '') {
      // An empty command: keep the strongest separator seen so far.
      current.separatorBefore = separator;
    }
  };

  const readWord = (): ShellWord => {
    let text = '';
    let dynamic = false;
    let quoted = false;
    while (i < n) {
      const c = source[i] as string;
      if (WORD_BREAK.has(c)) break;
      if (c === '\\') {
        if (source[i + 1] === '\n') {
          i += 2; // line continuation
          continue;
        }
        if (i + 1 < n) text += source[i + 1];
        quoted = true;
        i += 2;
        continue;
      }
      if (c === "'") {
        const end = source.indexOf("'", i + 1);
        const stop = end === -1 ? n : end;
        text += source.slice(i + 1, stop);
        quoted = true;
        i = stop + 1;
        continue;
      }
      if (c === '"') {
        quoted = true;
        i += 1;
        while (i < n && source[i] !== '"') {
          const d = source[i] as string;
          if (d === '\\' && i + 1 < n) {
            const e = source[i + 1] as string;
            if (e === '\n') {
              i += 2;
              continue;
            }
            if (e === '"' || e === '\\' || e === '$' || e === '`') {
              text += e;
              i += 2;
              continue;
            }
            text += d;
            i += 1;
            continue;
          }
          if (d === '$' || d === '`') dynamic = true;
          text += d;
          i += 1;
        }
        i += 1; // closing quote
        continue;
      }
      if (c === '$' && source[i + 1] === "'") {
        // ANSI-C quoting: $'a\nb'
        quoted = true;
        i += 2;
        while (i < n && source[i] !== "'") {
          const d = source[i] as string;
          if (d === '\\' && i + 1 < n) {
            text += decodeEscape(source[i + 1] as string);
            i += 2;
            continue;
          }
          text += d;
          i += 1;
        }
        i += 1;
        continue;
      }
      if (c === '$' && source[i + 1] === '(') {
        dynamic = true;
        const end = skipBalanced(source, i + 1);
        text += source.slice(i, end);
        i = end;
        continue;
      }
      if (c === '`') {
        dynamic = true;
        const end = source.indexOf('`', i + 1);
        const stop = end === -1 ? n : end + 1;
        text += source.slice(i, stop);
        i = stop;
        continue;
      }
      if (c === '$') dynamic = true;
      if (c === '*' || c === '?' || c === '[') dynamic = true;
      text += c;
      i += 1;
    }
    // `[` and `[[` are the test commands, not globs.
    if (text === '[' || text === '[[') dynamic = false;
    return { text, dynamic, quoted };
  };

  const skipBlanks = (): void => {
    while (i < n && (source[i] === ' ' || source[i] === '\t')) i += 1;
    if (source[i] === '\\' && source[i + 1] === '\n') {
      i += 2;
      skipBlanks();
    }
  };

  const readHeredocBodies = (): void => {
    // `i` is just past a newline. Bodies follow in the order they were declared.
    for (const doc of pending.splice(0)) {
      const lines: string[] = [];
      let terminated = false;
      while (i < n) {
        let end = source.indexOf('\n', i);
        if (end === -1) end = n;
        let line = source.slice(i, end);
        i = Math.min(n, end + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        const compare = doc.stripTabs ? line.replace(/^\t+/, '') : line;
        if (compare === doc.delimiter) {
          terminated = true;
          break;
        }
        lines.push(doc.stripTabs ? compare : line);
      }
      doc.command.heredoc = {
        delimiter: doc.delimiter,
        quoted: doc.quoted,
        body: lines.length > 0 ? `${lines.join('\n')}\n` : '',
        terminated,
      };
    }
  };

  while (i < n) {
    skipBlanks();
    if (i >= n) break;
    const c = source[i] as string;

    if (c === '\n') {
      i += 1;
      if (pending.length > 0) readHeredocBodies();
      finish('\n');
      continue;
    }
    if (c === '#' && (i === 0 || WORD_BREAK.has(source[i - 1] as string))) {
      const end = source.indexOf('\n', i);
      i = end === -1 ? n : end;
      continue;
    }
    if (c === '&' && source[i + 1] === '&') {
      i += 2;
      finish('&&');
      continue;
    }
    if (c === '|' && source[i + 1] === '|') {
      i += 2;
      finish('||');
      continue;
    }
    if (c === '|') {
      i += source[i + 1] === '&' ? 2 : 1;
      finish('|');
      continue;
    }
    if (c === ';') {
      while (source[i] === ';') i += 1;
      finish(';');
      continue;
    }
    if (c === '(' || c === ')') {
      i += 1;
      finish(';');
      continue;
    }
    if (c === '&' && source[i + 1] === '>') {
      const append = source[i + 2] === '>';
      i += append ? 3 : 2;
      skipBlanks();
      current.redirects.push({ op: append ? '>>' : '>', both: true, target: readWord() });
      continue;
    }
    if (c === '&') {
      i += 1;
      finish('&');
      continue;
    }
    if (c === '>' || c === '<') {
      readRedirect(undefined);
      continue;
    }

    const start = i;
    const word = readWord();
    if (i === start) {
      i += 1; // a character this reader has no rule for; skip it
      continue;
    }
    // `2>file`: digits directly before a redirect operator are a descriptor.
    if (!word.quoted && /^\d+$/.test(word.text) && (source[i] === '>' || source[i] === '<')) {
      readRedirect(word.text);
      continue;
    }
    current.words.push(word);
  }
  if (pending.length > 0) readHeredocBodies();
  finish('');
  return commands;

  function readRedirect(fd: string | undefined): void {
    const c = source[i] as string;
    if (c === '<') {
      if (source.startsWith('<<<', i)) {
        i += 3;
        skipBlanks();
        current.hereString = readWord();
        return;
      }
      if (source.startsWith('<<', i)) {
        i += 2;
        let stripTabs = false;
        if (source[i] === '-') {
          stripTabs = true;
          i += 1;
        }
        skipBlanks();
        const delimiter = readWord();
        pending.push({ command: current, delimiter: delimiter.text, quoted: delimiter.quoted, stripTabs });
        return;
      }
      i += 1;
      if (source[i] === '&') {
        i += 1;
        readWord();
        return;
      }
      skipBlanks();
      current.redirects.push({ fd, op: '<', target: readWord() });
      return;
    }
    // '>'
    i += 1;
    let op: '>' | '>>' = '>';
    if (source[i] === '>') {
      op = '>>';
      i += 1;
    } else if (source[i] === '|') {
      i += 1;
    } else if (source[i] === '&') {
      // descriptor duplication such as 2>&1: no file is named
      i += 1;
      readWord();
      return;
    }
    skipBlanks();
    current.redirects.push({ fd, op, target: readWord() });
  }
}

function decodeEscape(c: string): string {
  switch (c) {
    case 'n':
      return '\n';
    case 't':
      return '\t';
    case 'r':
      return '\r';
    case '0':
      return '\0';
    case 'a':
      return '\x07';
    case 'b':
      return '\b';
    case 'f':
      return '\f';
    case 'v':
      return '\v';
    case 'e':
      return '\x1b';
    default:
      return c;
  }
}

/** Index just past the `)` that closes the `(` at `open`. */
function skipBalanced(source: string, open: number): number {
  let depth = 0;
  for (let j = open; j < source.length; j += 1) {
    const c = source[j];
    if (c === '\\') {
      j += 1;
      continue;
    }
    if (c === "'") {
      const end = source.indexOf("'", j + 1);
      if (end === -1) return source.length;
      j = end;
      continue;
    }
    if (c === '(') depth += 1;
    else if (c === ')') {
      depth -= 1;
      if (depth === 0) return j + 1;
    }
  }
  return source.length;
}

const SHELL_NAMES = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Words of a simple command with leading `VAR=value` assignments and `sudo` removed. */
function commandWords(command: SimpleCommand): ShellWord[] {
  let k = 0;
  const words = command.words;
  for (;;) {
    while (k < words.length && ASSIGNMENT.test((words[k] as ShellWord).text)) k += 1;
    if (k < words.length && (words[k] as ShellWord).text === 'sudo') {
      k += 1;
      while (k < words.length && (words[k] as ShellWord).text.startsWith('-')) k += 1;
      continue;
    }
    break;
  }
  return words.slice(k);
}

/**
 * `bash -lc '<script>'` and friends: the script is the command worth reading.
 * Returns the input unchanged when it is not such a wrapper.
 */
export function unwrapShell(command: string, depth = 0): string {
  if (depth > 3) return command;
  const parsed = parseShell(command);
  if (parsed.length !== 1) return command;
  const only = parsed[0] as SimpleCommand;
  if (only.redirects.length > 0 || only.heredoc || only.hereString) return command;
  const words = commandWords(only);
  const first = words[0];
  if (!first || !SHELL_NAMES.has(basename(first.text))) return command;
  let k = 1;
  let sawC = false;
  while (k < words.length) {
    const text = (words[k] as ShellWord).text;
    if (!/^-[A-Za-z]+$/.test(text)) break;
    if (text.endsWith('c')) sawC = true;
    k += 1;
  }
  if (!sawC || k !== words.length - 1) return command;
  return unwrapShell((words[k] as ShellWord).text, depth + 1);
}

/**
 * First word of a command after leading environment assignments and `sudo`,
 * as a bare program name (`/usr/bin/grep` gives `grep`).
 */
export function firstCommandWord(command: string): string | undefined {
  const parsed = parseShell(unwrapShell(command));
  const first = parsed[0];
  if (!first) return undefined;
  const word = commandWords(first)[0];
  if (!word || word.dynamic) return undefined;
  return basename(word.text) || word.text;
}

/** Commands that only prepare the shell for the one that follows. */
const SETUP_WORDS = new Set(['cd', 'pushd', 'set', 'export', 'source', '.']);

/**
 * The program a command line is mainly about: the first word of its first
 * simple command that is not shell setup, so `cd /app && pytest -q` gives
 * `pytest` where `firstCommandWord` gives `cd`. Setup is skipped only when the
 * next command follows it unconditionally or on success (`&&`, `;`, a new
 * line). A line that is nothing but setup gives its own first word.
 */
export function mainCommandWord(command: string): string | undefined {
  const parsed = parseShell(unwrapShell(command));
  let fallback: ShellWord | undefined;
  for (let k = 0; k < parsed.length; k++) {
    const simple = parsed[k] as SimpleCommand;
    if (k > 0 && !['&&', ';', '\n'].includes(simple.separatorBefore)) break;
    const word = commandWords(simple)[0];
    if (!word) continue;
    fallback ??= word;
    if (word.dynamic) return undefined;
    if (!SETUP_WORDS.has(word.text)) return basename(word.text) || word.text;
  }
  if (!fallback || fallback.dynamic) return undefined;
  return basename(fallback.text) || fallback.text;
}

/**
 * The program whose exit status a command line most likely reports: the main
 * command (see `mainCommandWord`), or, when that command is the start of a
 * pipeline, the last command of the pipeline, because a pipeline exits with
 * the status of its last part. `cd /app && cat log | grep -c ERROR` gives
 * `grep`.
 *
 * Limits, on purpose: commands after the pipeline (`grep x f && make`) are not
 * looked at, a shell running with `pipefail` reports an earlier part, and a
 * setup command that itself fails (`cd /missing && grep x f`) reports its own
 * status. The text alone cannot tell these apart.
 */
export function statusCommandWord(command: string): string | undefined {
  const parsed = parseShell(unwrapShell(command));
  let main = -1;
  let fallback = -1;
  for (let k = 0; k < parsed.length; k++) {
    const simple = parsed[k] as SimpleCommand;
    if (k > 0 && !['&&', ';', '\n'].includes(simple.separatorBefore)) break;
    const word = commandWords(simple)[0];
    if (!word) continue;
    if (fallback < 0) fallback = k;
    if (word.dynamic) return undefined;
    if (!SETUP_WORDS.has(word.text)) {
      main = k;
      break;
    }
  }
  let at = main >= 0 ? main : fallback;
  if (at < 0) return undefined;
  while (at + 1 < parsed.length && (parsed[at + 1] as SimpleCommand).separatorBefore === '|') at += 1;
  const word = commandWords(parsed[at] as SimpleCommand)[0];
  if (!word || word.dynamic) return undefined;
  return basename(word.text) || word.text;
}

/** A shell command given as an argv array, as one command string. */
export function joinArgv(argv: readonly string[]): string {
  const first = argv[0];
  if (first !== undefined && SHELL_NAMES.has(basename(first)) && argv.length === 3 && /^-[A-Za-z]*c$/.test(argv[1] as string)) {
    return argv[2] as string;
  }
  return argv.map((arg) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`)).join(' ');
}

// ---------------------------------------------------------------------------
// File operations visible in a command
// ---------------------------------------------------------------------------

function heredocLiteral(doc: ShellHeredoc): string | undefined {
  // With an unquoted delimiter the shell expands $… and backticks in the body.
  if (!doc.quoted && /(^|[^\\])(\$[A-Za-z_{(0-9?$!#@*-]|`)/.test(doc.body)) return undefined;
  return doc.body;
}

function echoOutput(args: ShellWord[]): string | undefined {
  let k = 0;
  let newline = true;
  let escapes = false;
  while (k < args.length && /^-[neE]+$/.test((args[k] as ShellWord).text) && !(args[k] as ShellWord).quoted) {
    const flags = (args[k] as ShellWord).text;
    if (flags.includes('n')) newline = false;
    if (flags.includes('e')) escapes = true;
    if (flags.includes('E')) escapes = false;
    k += 1;
  }
  const rest = args.slice(k);
  if (rest.some((w) => w.dynamic)) return undefined;
  let text = rest.map((w) => w.text).join(' ');
  if (escapes) {
    text = text.replace(/\\(.)/g, (_m, c: string) => decodeEscape(c));
  } else if (/\\[abcefnrtv0\\]/.test(text)) {
    // Without -e, `echo` in sh expands these and in bash does not: not knowable from the text.
    return undefined;
  }
  return newline ? `${text}\n` : text;
}

function printfOutput(args: ShellWord[]): string | undefined {
  const words = args[0]?.text === '--' ? args.slice(1) : args;
  const format = words[0];
  if (!format || words.some((w) => w.dynamic)) return undefined;
  const values = words.slice(1).map((w) => w.text);
  const pieces = format.text.split(/(%%|%[sd]|%.)/);
  let directives = 0;
  for (const piece of pieces) {
    if (piece === '%s' || piece === '%d') directives += 1;
    else if (piece.length === 2 && piece.startsWith('%') && piece !== '%%') return undefined; // a directive this reader does not handle
  }
  if (/%$/.test(format.text.replace(/%%/g, ''))) return undefined;
  const render = (queue: string[]): string => {
    let out = '';
    for (const piece of pieces) {
      if (piece === '%%') out += '%';
      else if (piece === '%s') out += queue.shift() ?? '';
      else if (piece === '%d') out += queue.shift() ?? '0';
      else out += piece.replace(/\\(.)/g, (_m, c: string) => decodeEscape(c));
    }
    return out;
  };
  if (directives === 0) return values.length === 0 ? render([]) : undefined;
  const queue = [...values];
  let out = render(queue);
  while (queue.length > 0) out += render(queue); // printf reuses the format for leftover arguments
  return out;
}

function flagFree(args: ShellWord[]): ShellWord[] {
  const out: ShellWord[] = [];
  let endOfFlags = false;
  for (const word of args) {
    if (!endOfFlags && !word.quoted && word.text === '--') {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && !word.quoted && word.text.startsWith('-') && word.text.length > 1) continue;
    out.push(word);
  }
  return out;
}

function hasFlag(args: ShellWord[], short: string, long?: string): boolean {
  return args.some((w) => {
    if (w.quoted) return false;
    if (long && w.text === long) return true;
    return /^-[A-Za-z]+$/.test(w.text) && w.text.includes(short);
  });
}

/**
 * File operations that can be read off a shell command.
 *
 * Covered with content: `cat > f <<EOF`, `cat >> f <<'EOF'`, `echo … > f`,
 * `printf … > f`, `tee f` fed by one of those, `apply_patch <<EOF`. Covered
 * without content: `rm`, `mv`, `cp`. Path only (`touchedOnly`): `sed -i`,
 * `touch`, and a redirect whose content comes from some other program.
 * Everything else a command might do to the filesystem is not visible here.
 */
export function inferShellFileOps(command: string, cwd?: string): FileOp[] {
  const script = unwrapShell(command);
  const commands = parseShell(script);
  const ops: FileOp[] = [];
  let dir = cwd;
  let dirKnown = true;

  const pathOf = (word: ShellWord): string | undefined => {
    if (word.dynamic || word.text === '') return undefined;
    if (word.text.startsWith('/dev/')) return undefined;
    return dirKnown ? resolvePosix(word.text, dir) : resolvePosix(word.text);
  };

  /** Text a command is known to print, read from the command alone. */
  const stdoutOf = (index: number): string | undefined => {
    const cmd = commands[index];
    if (!cmd) return undefined;
    const words = commandWords(cmd);
    const head = words[0];
    if (!head || head.dynamic) return undefined;
    const name = basename(head.text);
    const args = words.slice(1);
    if (name === 'cat' && flagFree(args).length === 0) {
      if (cmd.heredoc) return cmd.heredoc.terminated ? heredocLiteral(cmd.heredoc) : undefined;
      if (cmd.hereString) return cmd.hereString.dynamic ? undefined : `${cmd.hereString.text}\n`;
      if (cmd.separatorBefore === '|') return stdoutToPipe(index - 1);
      return undefined;
    }
    if (name === 'echo') return echoOutput(args);
    if (name === 'printf') return printfOutput(args);
    return undefined;
  };

  /** What the command at `index` sends down a pipe: nothing known if it redirects stdout itself. */
  const stdoutToPipe = (index: number): string | undefined => {
    const cmd = commands[index];
    if (!cmd) return undefined;
    if (cmd.redirects.some((r) => r.op !== '<' && r.fd !== '2')) return undefined;
    return stdoutOf(index);
  };

  commands.forEach((cmd, index) => {
    const words = commandWords(cmd);
    const head = words[0];
    const name = head && !head.dynamic ? basename(head.text) : undefined;
    const args = words.slice(1);

    if (name === 'cd' && cmd.separatorBefore !== '|') {
      const target = args[0];
      if (target && !target.dynamic && target.text !== '-') dir = resolvePosix(target.text, dirKnown ? dir : undefined);
      else dirKnown = false;
      return;
    }

    for (const redirect of cmd.redirects) {
      if (redirect.op === '<') continue;
      const path = pathOf(redirect.target);
      if (path === undefined) continue;
      const stderrOnly = redirect.fd === '2';
      const known = stderrOnly || redirect.both ? undefined : stdoutOf(index);
      const op = redirect.op === '>>' ? 'append' : 'create';
      if (known === undefined) {
        ops.push({ op, path, via: 'shell', touchedOnly: true, note: name ? `output of ${name}` : 'output redirect' });
      } else {
        ops.push({ op, path, via: 'shell', content: known });
      }
    }

    if (name === undefined) return;

    if (name === 'tee') {
      const append = hasFlag(args, 'a', '--append');
      let known: string | undefined;
      if (cmd.heredoc) known = cmd.heredoc.terminated ? heredocLiteral(cmd.heredoc) : undefined;
      else if (cmd.hereString) known = cmd.hereString.dynamic ? undefined : `${cmd.hereString.text}\n`;
      else if (cmd.separatorBefore === '|') known = stdoutToPipe(index - 1);
      for (const word of flagFree(args)) {
        const path = pathOf(word);
        if (path === undefined) continue;
        const op = append ? 'append' : 'create';
        if (known === undefined) ops.push({ op, path, via: 'shell', touchedOnly: true, note: 'tee' });
        else ops.push({ op, path, via: 'shell', content: known });
      }
      return;
    }

    if (name === 'rm') {
      for (const word of flagFree(args)) {
        const path = pathOf(word);
        if (path !== undefined) ops.push({ op: 'delete', path, via: 'shell' });
      }
      return;
    }

    if (name === 'mv' || name === 'cp') {
      const files = flagFree(args);
      if (files.length < 2) return;
      const destWord = files[files.length - 1] as ShellWord;
      const sources = files.slice(0, -1);
      const dest = pathOf(destWord);
      if (dest === undefined) return;
      const intoDirectory = sources.length > 1 || destWord.text.endsWith('/');
      const recursive = name === 'cp' && (hasFlag(args, 'r', '--recursive') || hasFlag(args, 'R') || hasFlag(args, 'a', '--archive'));
      for (const word of sources) {
        const from = pathOf(word);
        if (from === undefined) continue;
        const path = intoDirectory ? `${dest}/${basename(from)}` : dest;
        if (name === 'mv') ops.push({ op: 'move', path, from, via: 'shell' });
        else if (recursive) ops.push({ op: 'create', path, from, via: 'shell', touchedOnly: true, note: 'cp -r' });
        else ops.push({ op: 'create', path, from, via: 'shell' });
      }
      return;
    }

    if (name === 'sed') {
      const inPlace = args.some((w) => !w.quoted && (/^-[A-Za-hj-z]*i/.test(w.text) || w.text.startsWith('--in-place')));
      if (!inPlace) return;
      const positional: ShellWord[] = [];
      let scriptGiven = false;
      for (let k = 0; k < args.length; k += 1) {
        const word = args[k] as ShellWord;
        if (!word.quoted && (word.text === '-e' || word.text === '-f' || word.text === '--expression' || word.text === '--file')) {
          scriptGiven = true;
          k += 1;
          continue;
        }
        if (!word.quoted && word.text.startsWith('-') && word.text.length > 1) {
          if (/^-[A-Za-z]*e$/.test(word.text)) {
            scriptGiven = true;
            k += 1;
          }
          continue;
        }
        if (word.text === '' && positional.length === 0) continue; // BSD `sed -i '' …`: the empty backup suffix
        positional.push(word);
      }
      const files = scriptGiven ? positional : positional.slice(1);
      for (const word of files) {
        const path = pathOf(word);
        if (path !== undefined) ops.push({ op: 'edit', path, via: 'shell', touchedOnly: true, note: 'sed -i' });
      }
      return;
    }

    if (name === 'touch') {
      for (const word of flagFree(args)) {
        const path = pathOf(word);
        if (path !== undefined) ops.push({ op: 'edit', path, via: 'shell', touchedOnly: true, note: 'touch' });
      }
      return;
    }

    if (name === 'apply_patch') {
      let patch: string | undefined;
      if (cmd.heredoc) patch = cmd.heredoc.terminated ? heredocLiteral(cmd.heredoc) : undefined;
      else if (cmd.hereString && !cmd.hereString.dynamic) patch = cmd.hereString.text;
      else if (args[0] && !args[0].dynamic) patch = args[0].text;
      const parsed = patch === undefined ? undefined : parseApplyPatch(patch);
      if (parsed) {
        for (const op of parsed) {
          ops.push({
            ...op,
            via: 'shell',
            path: dirKnown ? resolvePosix(op.path, dir) : op.path,
            ...(op.from !== undefined ? { from: dirKnown ? resolvePosix(op.from, dir) : op.from } : {}),
          });
        }
      }
    }
  });

  return ops;
}
