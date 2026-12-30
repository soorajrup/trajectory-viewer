/**
 * A small query language over a list of trials.
 *
 *   task:fasttext agent:codex pass:false failures>=2 cost<0.5 flag:wrote-tests timeout sort:cost desc
 *
 * Terms are joined with AND. The one rule that matters: a value that is not
 * known never decides a term. Each term answers `match`, `no-match` or
 * `unknown` for a row, and the answers combine the way they must:
 *
 *   - one term that is `no-match` makes the row `no-match` (nothing the
 *     missing values could be would change that);
 *   - otherwise one `unknown` term makes the row `unknown`;
 *   - otherwise the row is a `match`.
 *
 * `-term` turns `match` into `no-match` and back, and leaves `unknown` alone.
 * `runQuery` returns the undecided rows apart from the matches, so a list can
 * say "12 match, 3 cannot be decided" instead of dropping or including them.
 */

export interface TrialRow {
  job: string;
  name: string;
  task: string;
  /** null: not recorded. */
  agent: string | null;
  /** null: not recorded. */
  model: string | null;
  /** null: no reward was recorded (the verifier did not run, or its result is missing). */
  reward: number | null;
  /** The trial's exception, or null when it has none. null is a known "no error", not an unknown. */
  error: string | null;
  /** An exact count, a lower bound (`{ atLeast }`, when only some commands record a status), or null when not known. */
  failures: number | { atLeast: number } | null;
  costUsd: number | null;
  tokens: number | null;
  durationSec: number | null;
  steps: number | null;
  /** Integrity flag kinds raised for the trial. null: not checked. An empty list: checked, none raised. */
  flags: string[] | null;
  /**
   * Flag kinds the trial could not be checked for although others were. For
   * these the lack of a flag is not known: `flag:<kind>` cannot be ruled out,
   * and a trial with no flag raised cannot be called `flag:none`.
   */
  flagsNotChecked?: string[] | null;
  /**
   * The trial's pass or fail call, from `trialOutcome` (the rule the trial
   * strip and the triage page use: an error is unsuccessful whatever the
   * reward; several named rewards give no call). When left out, the call is
   * worked out from `reward` and `error` by the same rule, as far as one
   * number allows.
   */
  outcome?: 'passed' | 'unsuccessful' | 'no-verdict';
  /** The reviewer's verdict. Left out (undefined): not known. null or '': known to have none. */
  verdict?: string | null;
  /** Whether the reviewer has notes on the trial. Left out or null: not known. */
  hasNotes?: boolean | null;
}

export type TextField = 'task' | 'agent' | 'model' | 'job' | 'name' | 'error' | 'verdict';
export type NumberField = 'reward' | 'cost' | 'tokens' | 'duration' | 'steps' | 'failures';
export type SortField = TextField | NumberField;
export type NumberOp = '=' | '<' | '<=' | '>' | '>=';
export type HasWhat = 'notes' | 'verdict' | 'error';

interface TermBase {
  negated: boolean;
  /** Offsets of the term in the query text, `end` exclusive. */
  start: number;
  end: number;
}

export type QueryTerm =
  | (TermBase & { type: 'word'; value: string })
  | (TermBase & { type: 'text'; field: TextField; value: string })
  | (TermBase & { type: 'presence'; field: 'error'; present: boolean })
  | (TermBase & { type: 'number'; field: NumberField; op: NumberOp; value: number })
  | (TermBase & { type: 'pass'; value: boolean })
  | (TermBase & { type: 'flag'; value: string })
  | (TermBase & { type: 'flag-presence'; present: boolean })
  | (TermBase & { type: 'has'; what: HasWhat });

export interface QuerySort {
  field: SortField;
  direction: 'asc' | 'desc';
  start: number;
  end: number;
}

export interface QueryError {
  message: string;
  /** Offsets in the query text, `end` exclusive. */
  start: number;
  end: number;
}

export interface ParsedQuery {
  /** The terms that parsed. A term with an error is left out and listed in `errors`. */
  terms: QueryTerm[];
  sort?: QuerySort;
  errors: QueryError[];
}

export type MatchResult = 'match' | 'no-match' | 'unknown';

export interface Totals {
  /** Matching rows. */
  count: number;
  /** Reward exactly 1. */
  passed: number;
  /** Not passed, and either a reward that is not 1 or an error. */
  failedOrErrored: number;
  /** Neither a reward nor an error: the outcome is not known. */
  outcomeUnknown: number;
  /** Mean over the rows that have a reward; null when none has. */
  meanReward: number | null;
  /** Rows with no reward, which the mean leaves out. */
  rewardMissing: number;
  /** Sum over the rows that have a cost; null when none has. A lower bound when `costMissing` is not 0. */
  totalCostUsd: number | null;
  costMissing: number;
  /** Sum over the rows that have a token count; null when none has. A lower bound when `tokensMissing` is not 0. */
  totalTokens: number | null;
  tokensMissing: number;
}

const TEXT_FIELDS: readonly TextField[] = ['task', 'agent', 'model', 'job', 'name', 'error', 'verdict'];
const NUMBER_FIELDS: readonly NumberField[] = ['reward', 'cost', 'tokens', 'duration', 'steps', 'failures'];
const OTHER_FIELDS = ['pass', 'flag', 'has', 'sort'] as const;
const HAS_VALUES: readonly HasWhat[] = ['notes', 'verdict', 'error'];

/** Every field name the language accepts before `:` or a comparison. */
export const QUERY_FIELDS: readonly string[] = [...TEXT_FIELDS, ...NUMBER_FIELDS, ...OTHER_FIELDS];

/** The syntax in a form a UI can show. */
export const QUERY_HELP: {
  summary: string;
  fields: { name: string; kind: 'text' | 'number' | 'choice'; description: string }[];
  examples: { query: string; meaning: string }[];
  notes: string[];
} = {
  summary: 'Type words to search, or field:value to filter. Terms are combined with AND. Put - in front of a term to exclude it.',
  fields: [
    { name: 'task', kind: 'text', description: 'Task name contains the text. Also agent:, model:, job:, name:, verdict:.' },
    { name: 'error', kind: 'text', description: 'Error contains the text. error:any for any error, error:none for none.' },
    { name: 'pass', kind: 'choice', description: 'pass:true for a reward of exactly 1 and no error. pass:false for a reward of exactly 0, or any error. Any other reward (0.5, or several named rewards) has no pass or fail call and matches neither.' },
    { name: 'reward', kind: 'number', description: 'Compare with : = < <= > >=. Also cost (US dollars), tokens, steps, failures.' },
    { name: 'duration', kind: 'number', description: 'Seconds, or with a unit: duration>90s, duration>10m, duration>1h.' },
    { name: 'flag', kind: 'choice', description: 'flag:wrote-tests for one integrity flag, flag:any, flag:none.' },
    { name: 'has', kind: 'choice', description: 'has:notes, has:verdict, has:error.' },
    { name: 'sort', kind: 'choice', description: 'sort:cost, then asc or desc. Rows with no value come last.' },
  ],
  examples: [
    { query: 'fasttext', meaning: 'Trials with "fasttext" in their name, task, agent, model, job or error.' },
    { query: 'task:fasttext agent:codex', meaning: 'Codex trials of tasks whose name contains "fasttext".' },
    { query: 'pass:false failures>=2', meaning: 'Trials that did not pass and have at least two failed commands.' },
    { query: 'cost<0.5 duration>10m', meaning: 'Trials that cost under $0.50 and ran for more than ten minutes.' },
    { query: 'flag:wrote-tests -has:verdict', meaning: 'Trials flagged for changing a test file that nobody has given a verdict yet.' },
    { query: 'error:timeout sort:duration desc', meaning: 'Trials whose error mentions a timeout, longest first.' },
    { query: 'model:"claude opus" reward:1', meaning: 'Use quotes for a value with a space in it.' },
    { query: '-agent:codex error:none', meaning: 'Trials by any agent but Codex that finished without an error.' },
  ],
  notes: [
    'When a trial does not record the value a term asks about, the trial is neither matched nor ruled out by that term: it is listed separately as "cannot be decided".',
    'A failure count that is only a lower bound ("at least 3") matches failures>=3 and failures>2. It can rule out failures<3, but it cannot confirm it.',
    'A bare word searches the text that is recorded. Use agent: or model: to see the trials where that is not recorded.',
    'Put quotes around a word that contains : < > or =, for example "http://example.com".',
  ],
};

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

interface Token {
  /** The token with its quotes removed. */
  text: string;
  /** For each character of `text`, whether it was inside quotes. */
  quoted: boolean[];
  start: number;
  end: number;
}

function quoteList(names: readonly string[]): string {
  return names.join(', ');
}

/** Split on spaces outside double quotes. An unterminated quote is an error and its token is dropped. */
function tokenize(text: string, errors: QueryError[]): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < text.length) {
    if (/\s/.test(text[i] as string)) {
      i += 1;
      continue;
    }
    const start = i;
    let value = '';
    const quoted: boolean[] = [];
    let unterminatedAt = -1;
    while (i < text.length && !/\s/.test(text[i] as string)) {
      if (text[i] === '"') {
        const close = text.indexOf('"', i + 1);
        if (close === -1) {
          unterminatedAt = i;
          i = text.length;
          break;
        }
        for (const c of text.slice(i + 1, close)) {
          value += c;
          quoted.push(true);
        }
        i = close + 1;
        continue;
      }
      value += text[i];
      quoted.push(false);
      i += 1;
    }
    if (unterminatedAt !== -1) {
      errors.push({ message: 'This quote is never closed. Add a closing " after the value.', start: unterminatedAt, end: text.length });
      continue;
    }
    tokens.push({ text: value, quoted, start, end: i });
  }
  return tokens;
}

/** A duration in seconds: `600`, `90s`, `10m`, `1.5h`, `1h30m`. */
function parseDuration(text: string): number | undefined {
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text);
  if (!/^(\d+(\.\d+)?[hms])+$/i.test(text)) return undefined;
  let seconds = 0;
  for (const match of text.matchAll(/(\d+(?:\.\d+)?)([hms])/gi)) {
    const unit = (match[2] as string).toLowerCase();
    seconds += Number(match[1]) * (unit === 'h' ? 3600 : unit === 'm' ? 60 : 1);
  }
  return seconds;
}

function parseNumber(field: NumberField, raw: string): number | undefined {
  const text = raw.trim();
  if (field === 'duration') return parseDuration(text);
  if (field === 'cost' && /^\$\d/.test(text)) return parseNumber(field, text.slice(1));
  if (field === 'tokens') {
    const scaled = /^(\d+(?:\.\d+)?)([km])$/i.exec(text);
    if (scaled) return Number(scaled[1]) * ((scaled[2] as string).toLowerCase() === 'k' ? 1e3 : 1e6);
  }
  return /^-?\d+(\.\d+)?$/.test(text) ? Number(text) : undefined;
}

const NUMBER_EXAMPLE: Record<NumberField, string> = {
  reward: 'reward:1',
  cost: 'cost<0.5',
  tokens: 'tokens>100000',
  duration: 'duration>600 or duration>10m',
  steps: 'steps>=50',
  failures: 'failures>=2',
};

/**
 * Parse a query. Never throws: what cannot be read is described in `errors`
 * with its place in the text, and every term that can be read is returned.
 */
export function parseQuery(text: string): ParsedQuery {
  const errors: QueryError[] = [];
  const terms: QueryTerm[] = [];
  let sort: QuerySort | undefined;
  const directions: { named: 'asc' | 'desc'; on: boolean; start: number; end: number }[] = [];
  const tokens = tokenize(text, errors);

  for (let t = 0; t < tokens.length; t += 1) {
    const token = tokens[t] as Token;
    const { start, end } = token;
    const error = (message: string, from = start, to = end): void => {
      errors.push({ message, start: from, end: to });
    };

    let body = token.text;
    let quoted = token.quoted;
    let negated = false;
    if (body.length > 1 && body[0] === '-' && quoted[0] === false) {
      negated = true;
      body = body.slice(1);
      quoted = quoted.slice(1);
    }
    const base = { negated, start, end };

    // field, operator, value: all of the field and the operator outside quotes.
    const head = /^([A-Za-z_]+)(<=|>=|:|=|<|>)/.exec(body);
    const headUnquoted = head !== null && quoted.slice(0, head[0].length).every((q) => !q);
    if (!head || !headUnquoted) {
      if (body === '') continue; // an empty pair of quotes
      terms.push({ type: 'word', value: body, ...base });
      continue;
    }

    const field = (head[1] as string).toLowerCase();
    const op = head[2] as string;
    const value = body.slice(head[0].length);
    // Where the value starts in the query text: the token's end, less the value and its quotes.
    const valueStart = Math.min(end, start + (negated ? 1 : 0) + head[0].length);

    if (field === 'asc' || field === 'desc') {
      const lower = value.toLowerCase();
      const on = ['true', 'yes', '1'].includes(lower);
      if (negated || (op !== ':' && op !== '=') || (!on && !['false', 'no', '0'].includes(lower))) {
        error(`Write ${field}:true after a sort: term, or just the word ${field}.`);
        continue;
      }
      directions.push({ named: field, on, start, end });
      continue;
    }
    if (!QUERY_FIELDS.includes(field)) {
      error(`"${field}" is not a field. Fields: ${quoteList(QUERY_FIELDS)}. To search for this text as it is, put it in quotes.`);
      continue;
    }
    if (value === '') {
      error(`Nothing after ${field}${op}. Add a value, for example ${field === 'sort' ? 'sort:cost' : (NUMBER_FIELDS as readonly string[]).includes(field) ? NUMBER_EXAMPLE[field as NumberField] : `${field}:${field === 'pass' ? 'true' : field === 'has' ? 'notes' : field === 'flag' ? 'any' : 'text'}`}.`);
      continue;
    }

    if ((NUMBER_FIELDS as readonly string[]).includes(field)) {
      const numberField = field as NumberField;
      const number = parseNumber(numberField, value);
      if (number === undefined) {
        error(`${field} needs a number, for example ${NUMBER_EXAMPLE[numberField]}. "${value}" is not one.`, valueStart, end);
        continue;
      }
      terms.push({ type: 'number', field: numberField, op: op === ':' ? '=' : (op as NumberOp), value: number, ...base });
      continue;
    }

    // Every other field takes only `:` (or `=`).
    if (op !== ':' && op !== '=') {
      const opStart = start + (negated ? 1 : 0) + field.length;
      error(`${field} is not a number, so ${op} cannot be used with it. Write ${field}:${value}.`, opStart, opStart + op.length);
      continue;
    }

    if (field === 'sort') {
      let name = value.toLowerCase();
      let direction: 'asc' | 'desc' = 'asc';
      if (name.startsWith('-')) {
        direction = 'desc';
        name = name.slice(1);
      }
      const sortFields: readonly string[] = [...TEXT_FIELDS, ...NUMBER_FIELDS];
      if (negated) {
        error('sort: cannot be excluded with -. For the reverse order write sort:' + name + ' desc.');
        continue;
      }
      if (!sortFields.includes(name)) {
        error(`Cannot sort by "${name}". Sort by one of: ${quoteList(sortFields)}.`, valueStart, end);
        continue;
      }
      // An `asc` or `desc` word straight after the sort term belongs to it.
      const next = tokens[t + 1];
      let sortEnd = end;
      if (next && next.quoted.every((q) => !q) && /^(asc|desc)$/i.test(next.text)) {
        direction = next.text.toLowerCase() as 'asc' | 'desc';
        sortEnd = next.end;
        t += 1;
      }
      if (sort) {
        error('Only one sort: is used. This one is ignored.', start, sortEnd);
        continue;
      }
      sort = { field: name as SortField, direction, start, end: sortEnd };
      continue;
    }

    if (field === 'pass') {
      const lower = value.toLowerCase();
      if (['true', 'yes', '1'].includes(lower)) terms.push({ type: 'pass', value: true, ...base });
      else if (['false', 'no', '0'].includes(lower)) terms.push({ type: 'pass', value: false, ...base });
      else error(`pass: takes true or false. "${value}" is neither.`, valueStart, end);
      continue;
    }

    if (field === 'has') {
      const lower = value.toLowerCase();
      const what = lower === 'note' ? 'notes' : lower;
      if ((HAS_VALUES as readonly string[]).includes(what)) terms.push({ type: 'has', what: what as HasWhat, ...base });
      else error(`has: takes one of: ${quoteList(HAS_VALUES)}. "${value}" is not one.`, valueStart, end);
      continue;
    }

    if (field === 'flag') {
      const lower = value.toLowerCase();
      if (lower === 'any' || lower === 'none') terms.push({ type: 'flag-presence', present: lower === 'any', ...base });
      else terms.push({ type: 'flag', value: lower, ...base });
      continue;
    }

    const textField = field as TextField;
    const lower = value.toLowerCase();
    if (textField === 'error' && (lower === 'any' || lower === 'none')) {
      terms.push({ type: 'presence', field: 'error', present: lower === 'any', ...base });
      continue;
    }
    terms.push({ type: 'text', field: textField, value, ...base });
  }

  // `desc:true`, `asc:false`: applied once the whole query is read, so it can stand before or after sort:.
  for (const given of directions) {
    if (!sort) {
      errors.push({ message: `${given.named}: needs a sort: term to apply to, for example sort:cost ${given.named}:true.`, start: given.start, end: given.end });
      continue;
    }
    sort.direction = given.on ? given.named : given.named === 'asc' ? 'desc' : 'asc';
  }

  errors.sort((a, b) => a.start - b.start || a.end - b.end);
  return sort ? { terms, sort, errors } : { terms, errors };
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

function contains(haystack: string, needle: string): boolean {
  return haystack.toLowerCase().includes(needle.toLowerCase());
}

function decided(value: boolean): MatchResult {
  return value ? 'match' : 'no-match';
}

function compare(actual: number, op: NumberOp, wanted: number): boolean {
  switch (op) {
    case '=':
      return actual === wanted;
    case '<':
      return actual < wanted;
    case '<=':
      return actual <= wanted;
    case '>':
      return actual > wanted;
    case '>=':
      return actual >= wanted;
  }
}

function numberOf(row: TrialRow, field: NumberField): number | { atLeast: number } | null {
  switch (field) {
    case 'reward':
      return row.reward;
    case 'cost':
      return row.costUsd;
    case 'tokens':
      return row.tokens;
    case 'duration':
      return row.durationSec;
    case 'steps':
      return row.steps;
    case 'failures':
      return row.failures;
  }
}

/**
 * A comparison against a lower bound. The true value is `atLeast` or more, so
 * `>` and `>=` can be confirmed but never ruled out, and `<`, `<=` and `=` can
 * be ruled out but never confirmed.
 */
function compareLowerBound(atLeast: number, op: NumberOp, wanted: number): MatchResult {
  if (op === '>=') return atLeast >= wanted ? 'match' : 'unknown';
  if (op === '>') return atLeast > wanted ? 'match' : 'unknown';
  if (op === '<') return atLeast >= wanted ? 'no-match' : 'unknown';
  // '<=' and '=': ruled out once the bound is already past the wanted value.
  return atLeast > wanted ? 'no-match' : 'unknown';
}

/**
 * Whether the row passed, by the same rule as the trial strip and the triage
 * page: a reward of exactly 1 passed and a reward of exactly 0 did not. Any
 * other reward (0.5 on a fractional scale, say) is no verdict: neither
 * `pass:true` nor `pass:false` claims it. With no reward, an error means it
 * did not pass; with neither, it is not known.
 */
function passOf(row: TrialRow): boolean | undefined {
  if (row.outcome !== undefined) {
    if (row.outcome === 'passed') return true;
    return row.outcome === 'unsuccessful' ? false : undefined;
  }
  // An error is unsuccessful whatever the reward, as on the triage page.
  if (hasError(row)) return false;
  if (row.reward === 1) return true;
  if (row.reward === 0) return false;
  return undefined;
}

function hasError(row: TrialRow): boolean {
  return row.error !== null && row.error !== '';
}

function matchTerm(row: TrialRow, term: QueryTerm): MatchResult {
  switch (term.type) {
    case 'word': {
      // A search over the text that is there. A field that is not recorded has no text to search.
      const texts = [row.name, row.task, row.agent, row.model, row.job, row.error];
      return decided(texts.some((text) => typeof text === 'string' && contains(text, term.value)));
    }
    case 'text': {
      if (term.field === 'error') return decided(row.error !== null && contains(row.error, term.value));
      if (term.field === 'verdict') {
        if (row.verdict === undefined) return 'unknown';
        return decided(row.verdict !== null && contains(row.verdict, term.value));
      }
      const text = row[term.field];
      if (text === null || text === undefined) return 'unknown';
      return decided(contains(text, term.value));
    }
    case 'presence':
      return decided(hasError(row) === term.present);
    case 'number': {
      const actual = numberOf(row, term.field);
      if (actual === null || actual === undefined) return 'unknown';
      if (typeof actual === 'number') return decided(compare(actual, term.op, term.value));
      return compareLowerBound(actual.atLeast, term.op, term.value);
    }
    case 'pass': {
      const passed = passOf(row);
      return passed === undefined ? 'unknown' : decided(passed === term.value);
    }
    case 'flag':
      if (row.flags === null || row.flags === undefined) return 'unknown';
      if (row.flags.some((flag) => flag.toLowerCase() === term.value)) return 'match';
      // Not raised, but was it looked for?
      return row.flagsNotChecked?.some((kind) => kind.toLowerCase() === term.value) ? 'unknown' : 'no-match';
    case 'flag-presence':
      if (row.flags === null || row.flags === undefined) return 'unknown';
      if (row.flags.length > 0) return decided(term.present);
      // None raised: only "none" for certain when every kind was checked.
      return row.flagsNotChecked && row.flagsNotChecked.length > 0 ? 'unknown' : decided(!term.present);
    case 'has':
      if (term.what === 'error') return decided(hasError(row));
      if (term.what === 'notes') return row.hasNotes === null || row.hasNotes === undefined ? 'unknown' : decided(row.hasNotes);
      return row.verdict === undefined ? 'unknown' : decided(row.verdict !== null && row.verdict !== '');
  }
}

/**
 * Whether a row satisfies every term. `unknown` when no term rules the row
 * out and at least one asks about a value the row does not record. A query
 * with no terms matches every row.
 */
export function matchRow(row: TrialRow, query: ParsedQuery): MatchResult {
  let undecided = false;
  for (const term of query.terms) {
    let result = matchTerm(row, term);
    if (term.negated && result !== 'unknown') result = result === 'match' ? 'no-match' : 'match';
    if (result === 'no-match') return 'no-match';
    if (result === 'unknown') undecided = true;
  }
  return undecided ? 'unknown' : 'match';
}

// ---------------------------------------------------------------------------
// Sorting and totals
// ---------------------------------------------------------------------------

function sortValue(row: TrialRow, field: SortField): string | number | null {
  if ((NUMBER_FIELDS as readonly string[]).includes(field)) {
    const value = numberOf(row, field as NumberField);
    if (value === null || value === undefined) return null;
    return typeof value === 'number' ? value : value.atLeast; // a lower bound sorts by its bound
  }
  const text = row[field as TextField];
  return text === null || text === undefined || text === '' ? null : text.toLowerCase();
}

/**
 * A sorted copy. Rows with no value for the field come last in either
 * direction (a missing cost is not a cost of zero), and rows that compare
 * equal keep the order they came in.
 */
function sortRows(rows: TrialRow[], sort: QuerySort | undefined): TrialRow[] {
  if (!sort) return [...rows];
  const sign = sort.direction === 'desc' ? -1 : 1;
  const keyed = rows.map((row, index) => ({ row, index, key: sortValue(row, sort.field) }));
  keyed.sort((a, b) => {
    if (a.key === null || b.key === null) {
      if (a.key === null && b.key === null) return a.index - b.index;
      return a.key === null ? 1 : -1;
    }
    const order = typeof a.key === 'number' && typeof b.key === 'number' ? a.key - b.key : String(a.key) < String(b.key) ? -1 : String(a.key) > String(b.key) ? 1 : 0;
    return order !== 0 ? sign * order : a.index - b.index;
  });
  return keyed.map((entry) => entry.row);
}

function totalsOf(rows: TrialRow[]): Totals {
  let passed = 0;
  let failedOrErrored = 0;
  let outcomeUnknown = 0;
  let rewardSum = 0;
  let rewardCount = 0;
  let cost = 0;
  let costCount = 0;
  let tokens = 0;
  let tokensCount = 0;
  for (const row of rows) {
    const pass = passOf(row);
    if (pass === true) passed += 1;
    else if (pass === false) failedOrErrored += 1;
    else outcomeUnknown += 1;
    if (row.reward !== null) {
      rewardSum += row.reward;
      rewardCount += 1;
    }
    if (row.costUsd !== null) {
      cost += row.costUsd;
      costCount += 1;
    }
    if (row.tokens !== null) {
      tokens += row.tokens;
      tokensCount += 1;
    }
  }
  return {
    count: rows.length,
    passed,
    failedOrErrored,
    outcomeUnknown,
    meanReward: rewardCount > 0 ? rewardSum / rewardCount : null,
    rewardMissing: rows.length - rewardCount,
    totalCostUsd: costCount > 0 ? cost : null,
    costMissing: rows.length - costCount,
    totalTokens: tokensCount > 0 ? tokens : null,
    tokensMissing: rows.length - tokensCount,
  };
}

/**
 * Run a parsed query over rows. `rows` are the matches and `unknown` the rows
 * that cannot be decided, both in the query's sort order (input order when it
 * has none). `totals` covers the matches only.
 */
export function runQuery(rows: TrialRow[], query: ParsedQuery): { rows: TrialRow[]; unknown: TrialRow[]; totals: Totals } {
  const matched: TrialRow[] = [];
  const unknown: TrialRow[] = [];
  for (const row of rows) {
    const result = matchRow(row, query);
    if (result === 'match') matched.push(row);
    else if (result === 'unknown') unknown.push(row);
  }
  const sorted = sortRows(matched, query.sort);
  return { rows: sorted, unknown: sortRows(unknown, query.sort), totals: totalsOf(sorted) };
}
