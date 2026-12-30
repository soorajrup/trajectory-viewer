import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { integrityFlags } from '../src/integrity';
import { QUERY_FIELDS, QUERY_HELP, matchRow, parseQuery, runQuery } from '../src/query';
import type { QueryTerm, TrialRow } from '../src/query';
import { readTrajectory } from '../src/read';

function row(overrides: Partial<TrialRow> = {}): TrialRow {
  return {
    job: 'tb21-sample',
    name: 'fasttext-quant__abc',
    task: 'fasttext-quant',
    agent: 'codex',
    model: 'gpt-5.2',
    reward: 1,
    error: null,
    failures: 0,
    costUsd: 0.25,
    tokens: 120000,
    durationSec: 300,
    steps: 40,
    flags: [],
    verdict: null,
    hasNotes: false,
    ...overrides,
  };
}

/** The answer for one row and one query text. The query must parse cleanly. */
function ask(text: string, overrides: Partial<TrialRow> = {}): string {
  const query = parseQuery(text);
  expect(query.errors, text).toEqual([]);
  return matchRow(row(overrides), query);
}

/** A term without its position, for comparing what was parsed. */
function shape(term: QueryTerm): Record<string, unknown> {
  const { start: _start, end: _end, ...rest } = term;
  return rest;
}

describe('parseQuery', () => {
  it('reads the example from the design: text, numbers, pass, flag, a bare word and a sort', () => {
    const query = parseQuery('task:fasttext agent:codex pass:false failures>=2 cost<0.5 flag:wrote-tests timeout sort:cost desc');
    expect(query.errors).toEqual([]);
    expect(query.terms.map(shape)).toEqual([
      { type: 'text', field: 'task', value: 'fasttext', negated: false },
      { type: 'text', field: 'agent', value: 'codex', negated: false },
      { type: 'pass', value: false, negated: false },
      { type: 'number', field: 'failures', op: '>=', value: 2, negated: false },
      { type: 'number', field: 'cost', op: '<', value: 0.5, negated: false },
      { type: 'flag', value: 'wrote-tests', negated: false },
      { type: 'word', value: 'timeout', negated: false },
    ]);
    expect(query.sort).toEqual({ field: 'cost', direction: 'desc', start: 83, end: 97 }); // 'sort:cost desc', to the end of the text
  });

  it('gives each term its place in the text', () => {
    const text = '  task:a   -cost<1 "two words"';
    const query = parseQuery(text);
    expect(query.terms.map((term) => text.slice(term.start, term.end))).toEqual(['task:a', '-cost<1', '"two words"']);
  });

  it('reads every comparison operator, with : and = both meaning equal', () => {
    const ops = parseQuery('reward:1 reward=1 steps<5 steps<=5 tokens>5 tokens>=5').terms.map((term) => (term.type === 'number' ? `${term.field} ${term.op} ${term.value}` : ''));
    expect(ops).toEqual(['reward = 1', 'reward = 1', 'steps < 5', 'steps <= 5', 'tokens > 5', 'tokens >= 5']);
  });

  it('reads durations in seconds or with a unit, a cost with a dollar sign, and tokens in k or m', () => {
    const values = (text: string): number[] => {
      const query = parseQuery(text);
      expect(query.errors, text).toEqual([]);
      return query.terms.map((term) => (term.type === 'number' ? term.value : NaN));
    };
    expect(values('duration>600 duration>10m duration>1h duration<90s duration>=1.5h duration>1h30m')).toEqual([600, 600, 3600, 90, 5400, 5400]);
    expect(values('cost<$0.5 cost>=2 reward>-1 reward:0.75')).toEqual([0.5, 2, -1, 0.75]);
    expect(values('tokens>100k tokens<1.5m tokens:2000')).toEqual([100000, 1500000, 2000]);
  });

  it('reads quoted values and quoted bare phrases, keeping the spaces', () => {
    const query = parseQuery('task:"my task" "exit code 137" -model:"claude opus" "sort:cost"');
    expect(query.errors).toEqual([]);
    expect(query.terms.map(shape)).toEqual([
      { type: 'text', field: 'task', value: 'my task', negated: false },
      { type: 'word', value: 'exit code 137', negated: false },
      { type: 'text', field: 'model', value: 'claude opus', negated: true },
      { type: 'word', value: 'sort:cost', negated: false }, // quoted, so it is text to search for
    ]);
    expect(query.sort).toBeUndefined();
  });

  it('reads negation, the special values and field names in any case', () => {
    const query = parseQuery('-timeout -pass:true Error:any error:none flag:any FLAG:None has:notes has:verdict -has:error PASS:Yes pass:0 flag:Wrote-Tests');
    expect(query.errors).toEqual([]);
    expect(query.terms.map(shape)).toEqual([
      { type: 'word', value: 'timeout', negated: true },
      { type: 'pass', value: true, negated: true },
      { type: 'presence', field: 'error', present: true, negated: false },
      { type: 'presence', field: 'error', present: false, negated: false },
      { type: 'flag-presence', present: true, negated: false },
      { type: 'flag-presence', present: false, negated: false },
      { type: 'has', what: 'notes', negated: false },
      { type: 'has', what: 'verdict', negated: false },
      { type: 'has', what: 'error', negated: true },
      { type: 'pass', value: true, negated: false },
      { type: 'pass', value: false, negated: false },
      { type: 'flag', value: 'wrote-tests', negated: false },
    ]);
  });

  it('reads the sort direction as a following word, as desc:true, or as a leading minus', () => {
    expect(parseQuery('sort:cost').sort).toMatchObject({ field: 'cost', direction: 'asc' });
    expect(parseQuery('sort:cost desc').sort).toMatchObject({ field: 'cost', direction: 'desc' });
    expect(parseQuery('sort:cost ASC').sort).toMatchObject({ field: 'cost', direction: 'asc' });
    expect(parseQuery('sort:duration desc:true').sort).toMatchObject({ field: 'duration', direction: 'desc' });
    expect(parseQuery('desc:true agent:codex sort:reward').sort).toMatchObject({ field: 'reward', direction: 'desc' });
    expect(parseQuery('sort:reward desc:false').sort).toMatchObject({ field: 'reward', direction: 'asc' });
    expect(parseQuery('sort:-tokens').sort).toMatchObject({ field: 'tokens', direction: 'desc' });
    expect(parseQuery('sort:name').sort).toMatchObject({ field: 'name', direction: 'asc' });
    // The direction word is part of the sort, not a search term; elsewhere it is an ordinary word.
    expect(parseQuery('sort:cost desc').terms).toEqual([]);
    expect(parseQuery('desc sort:cost').terms.map(shape)).toEqual([{ type: 'word', value: 'desc', negated: false }]);
    expect(parseQuery('sort:cost desc:true').errors).toEqual([]);
  });

  it('never throws, whatever it is given', () => {
    for (const text of ['', '   ', '"', '-', '--', ':', '<', 'a:', ':b', '-"', 'task:"', 'cost<', 'sort:', 'sort:x desc', '\t\n', '"" ""', 'cost<<1', '=5', 'pass:', '🙂:x', 'a'.repeat(5000)]) {
      expect(() => parseQuery(text), JSON.stringify(text)).not.toThrow();
    }
    expect(parseQuery('').terms).toEqual([]);
    expect(parseQuery('"" -').terms.map(shape)).toEqual([{ type: 'word', value: '-', negated: false }]);
  });

  describe('errors', () => {
    const only = (text: string): { message: string; at: string } => {
      const query = parseQuery(text);
      expect(query.errors.length, text).toBe(1);
      const error = query.errors[0] as { message: string; start: number; end: number };
      return { message: error.message, at: text.slice(error.start, error.end) };
    };

    it('names an unknown field, lists the valid ones, and still returns the other terms', () => {
      const text = 'agent:codex speed>3 pass:true';
      const query = parseQuery(text);
      expect(query.errors).toEqual([
        { message: '"speed" is not a field. Fields: task, agent, model, job, name, error, verdict, reward, cost, tokens, duration, steps, failures, pass, flag, has, sort. To search for this text as it is, put it in quotes.', start: 12, end: 19 },
      ]);
      expect(query.terms.map(shape)).toEqual([
        { type: 'text', field: 'agent', value: 'codex', negated: false },
        { type: 'pass', value: true, negated: false },
      ]);
      expect(QUERY_FIELDS).toContain('failures');
    });

    it('points at a value that is not a number', () => {
      expect(only('agent:codex cost<cheap')).toEqual({ message: 'cost needs a number, for example cost<0.5. "cheap" is not one.', at: 'cheap' });
      expect(only('duration>10x').at).toBe('10x');
      expect(only('-failures>=two').at).toBe('two');
      expect(only('steps>1e3').message).toContain('steps needs a number');
      expect(only('tokens>10m30s').message).toContain('tokens needs a number'); // a duration is not a token count
    });

    it('points at an unterminated quote, from the quote to the end', () => {
      const text = 'agent:codex task:"my task';
      const query = parseQuery(text);
      expect(query.errors).toEqual([{ message: 'This quote is never closed. Add a closing " after the value.', start: 17, end: 25 }]);
      expect(query.terms.map(shape)).toEqual([{ type: 'text', field: 'agent', value: 'codex', negated: false }]);
    });

    it('points at a comparison used on a field that is not a number', () => {
      expect(only('task>fast')).toEqual({ message: 'task is not a number, so > cannot be used with it. Write task:fast.', at: '>' });
      expect(only('-agent<=codex')).toEqual({ message: 'agent is not a number, so <= cannot be used with it. Write agent:codex.', at: '<=' });
      expect(only('pass>true').at).toBe('>');
      expect(only('flag<any').at).toBe('<');
    });

    it('points at a missing value, a bad choice, and a bad sort', () => {
      expect(only('cost<')).toEqual({ message: 'Nothing after cost<. Add a value, for example cost<0.5.', at: 'cost<' });
      expect(only('task:').message).toBe('Nothing after task:. Add a value, for example task:text.');
      expect(only('pass:maybe')).toEqual({ message: 'pass: takes true or false. "maybe" is neither.', at: 'maybe' });
      expect(only('has:money')).toEqual({ message: 'has: takes one of: notes, verdict, error. "money" is not one.', at: 'money' });
      expect(only('sort:speed')).toEqual({ message: 'Cannot sort by "speed". Sort by one of: task, agent, model, job, name, error, verdict, reward, cost, tokens, duration, steps, failures.', at: 'speed' });
      expect(only('sort:cost sort:reward desc')).toEqual({ message: 'Only one sort: is used. This one is ignored.', at: 'sort:reward desc' });
      expect(parseQuery('sort:cost sort:reward desc').sort).toMatchObject({ field: 'cost', direction: 'asc' });
      expect(only('-sort:cost').message).toContain('sort: cannot be excluded');
      expect(only('desc:true').message).toContain('needs a sort: term');
      expect(only('sort:cost desc:maybe').at).toBe('desc:maybe');
    });

    it('reports several errors in the order they appear', () => {
      const text = 'pass:maybe speed:1 cost<x ok';
      const query = parseQuery(text);
      expect(query.errors.map((e) => text.slice(e.start, e.end))).toEqual(['maybe', 'speed:1', 'x']);
      expect(query.terms.map(shape)).toEqual([{ type: 'word', value: 'ok', negated: false }]);
    });
  });
});

describe('matchRow', () => {
  it('matches every row for an empty query', () => {
    expect(ask('')).toBe('match');
  });

  it('matches bare words against name, task, agent, model, job and error, without regard to case', () => {
    expect(ask('FASTTEXT')).toBe('match'); // task and name
    expect(ask('__abc')).toBe('match'); // name
    expect(ask('codex')).toBe('match'); // agent
    expect(ask('gpt-5')).toBe('match'); // model
    expect(ask('tb21')).toBe('match'); // job
    expect(ask('timeout', { error: 'AgentTimeoutError' })).toBe('match'); // error
    expect(ask('timeout')).toBe('no-match');
    expect(ask('"gpt-5.2"')).toBe('match');
    expect(ask('-codex')).toBe('no-match');
    expect(ask('-claude')).toBe('match');
  });

  it('searches only the text that is recorded for a bare word', () => {
    // Nothing to search in a field that is not recorded: the word is simply not found.
    expect(ask('codex', { agent: null, model: null })).toBe('no-match');
  });

  it('matches each text field by substring', () => {
    expect(ask('task:fasttext')).toBe('match');
    expect(ask('task:FastText')).toBe('match');
    expect(ask('task:compress')).toBe('no-match');
    expect(ask('agent:cod')).toBe('match');
    expect(ask('agent:claude')).toBe('no-match');
    expect(ask('model:gpt')).toBe('match');
    expect(ask('job:tb21')).toBe('match');
    expect(ask('name:__abc')).toBe('match');
    expect(ask('name:xyz')).toBe('no-match');
    expect(ask('task:"fasttext quant"', { task: 'fasttext quant' })).toBe('match');
    expect(ask('verdict:legit', { verdict: 'Legitimate solve' })).toBe('match');
    expect(ask('verdict:legit', { verdict: 'suspicious' })).toBe('no-match');
    expect(ask('-agent:codex')).toBe('no-match');
    expect(ask('-agent:claude')).toBe('match');
  });

  it('treats a missing error as a known "no error"', () => {
    expect(ask('error:timeout', { error: 'AgentTimeoutError: timed out' })).toBe('match');
    expect(ask('error:timeout', { error: null })).toBe('no-match');
    expect(ask('error:any', { error: 'Boom' })).toBe('match');
    expect(ask('error:any', { error: null })).toBe('no-match');
    expect(ask('error:none', { error: null })).toBe('match');
    expect(ask('error:none', { error: 'Boom' })).toBe('no-match');
    expect(ask('has:error', { error: 'Boom' })).toBe('match');
    expect(ask('has:error', { error: null })).toBe('no-match');
    expect(ask('-has:error', { error: null })).toBe('match');
  });

  it('compares each numeric field with each operator', () => {
    const r = { reward: 0.5, costUsd: 0.25, tokens: 1000, durationSec: 600, steps: 40, failures: 3 };
    const cases: [string, string][] = [
      ['reward:0.5', 'match'],
      ['reward=0.5', 'match'],
      ['reward:1', 'no-match'],
      ['reward<1', 'match'],
      ['reward<0.5', 'no-match'],
      ['reward<=0.5', 'match'],
      ['reward>0.5', 'no-match'],
      ['reward>=0.5', 'match'],
      ['cost<0.5', 'match'],
      ['cost>0.5', 'no-match'],
      ['cost:0.25', 'match'],
      ['tokens>999', 'match'],
      ['tokens>=1001', 'no-match'],
      ['tokens<=1k', 'match'],
      ['duration>600', 'no-match'],
      ['duration>=10m', 'match'],
      ['duration<1h', 'match'],
      ['duration>9m59s', 'match'],
      ['steps:40', 'match'],
      ['steps<40', 'no-match'],
      ['failures>=2', 'match'],
      ['failures>3', 'no-match'],
      ['failures:3', 'match'],
      ['failures<=2', 'no-match'],
      ['-failures>=2', 'no-match'],
      ['-cost>0.5', 'match'],
    ];
    for (const [text, expected] of cases) expect(ask(text, r), text).toBe(expected);
  });

  it('decides pass by the rule of the trial strip and the triage page', () => {
    expect(ask('pass:true', { reward: 1 })).toBe('match');
    expect(ask('pass:false', { reward: 1 })).toBe('no-match');
    expect(ask('pass:true', { reward: 0 })).toBe('no-match');
    expect(ask('pass:false', { reward: 0 })).toBe('match');
    // A reward that is neither 0 nor 1 is no verdict, as on the trial strip and the triage page.
    expect(ask('pass:false', { reward: 0.99 })).toBe('unknown');
    expect(ask('pass:true', { reward: 0.99 })).toBe('unknown');
    // An error is unsuccessful whatever the reward.
    expect(ask('pass:true', { reward: 0.5, error: 'AgentTimeoutError' })).toBe('no-match');
    expect(ask('pass:false', { reward: 0.5, error: 'AgentTimeoutError' })).toBe('match');
    expect(ask('pass:false', { reward: null, error: 'AgentTimeoutError' })).toBe('match');
    expect(ask('pass:true', { reward: null, error: 'AgentTimeoutError' })).toBe('no-match');
    // A reward of 1 with an error on record did not pass, as on the triage page. The two never both match.
    expect(ask('pass:true', { reward: 1, error: 'AgentTimeoutError' })).toBe('no-match');
    expect(ask('pass:false', { reward: 1, error: 'AgentTimeoutError' })).toBe('match');
    // A call handed over by the caller wins over the single number.
    expect(ask('pass:true', { reward: 1, outcome: 'no-verdict' })).toBe('unknown');
    expect(ask('pass:false', { reward: null, outcome: 'unsuccessful' })).toBe('match');
    expect(ask('pass:true', { reward: null, outcome: 'passed' })).toBe('match');
    expect(ask('-pass:true', { reward: 0 })).toBe('match');
  });

  it('matches flags by kind, any and none', () => {
    const flags = ['wrote-tests', 'network-fetch'];
    expect(ask('flag:wrote-tests', { flags })).toBe('match');
    expect(ask('flag:WROTE-TESTS', { flags })).toBe('match');
    expect(ask('flag:wrote', { flags })).toBe('no-match'); // a whole kind, not a part of one
    expect(ask('flag:read-solution', { flags })).toBe('no-match');
    expect(ask('flag:any', { flags })).toBe('match');
    expect(ask('flag:none', { flags })).toBe('no-match');
    expect(ask('flag:any', { flags: [] })).toBe('no-match');
    expect(ask('flag:none', { flags: [] })).toBe('match');
    expect(ask('-flag:wrote-tests', { flags })).toBe('no-match');
    expect(ask('-flag:read-solution', { flags })).toBe('match');
  });

  it('does not decide a flag kind the trial could not be checked for', () => {
    // Checked for everything but stuck-loop, and nothing was raised.
    const partlyChecked = { flags: [] as string[], flagsNotChecked: ['stuck-loop'] };
    expect(ask('flag:stuck-loop', partlyChecked)).toBe('unknown');
    expect(ask('-flag:stuck-loop', partlyChecked)).toBe('unknown');
    expect(ask('flag:wrote-tests', partlyChecked)).toBe('no-match');
    expect(ask('flag:none', partlyChecked)).toBe('unknown');
    expect(ask('flag:any', partlyChecked)).toBe('unknown');
    // A flag that was raised is a fact whatever else could not be checked.
    const raised = { flags: ['wrote-tests'], flagsNotChecked: ['stuck-loop'] };
    expect(ask('flag:wrote-tests', raised)).toBe('match');
    expect(ask('flag:any', raised)).toBe('match');
    expect(ask('flag:none', raised)).toBe('no-match');
    expect(ask('flag:stuck-loop', raised)).toBe('unknown');
    // An empty or missing list of unchecked kinds changes nothing.
    expect(ask('flag:none', { flags: [], flagsNotChecked: [] })).toBe('match');
    expect(ask('flag:none', { flags: [], flagsNotChecked: null })).toBe('match');
  });

  it('matches has:notes and has:verdict', () => {
    expect(ask('has:notes', { hasNotes: true })).toBe('match');
    expect(ask('has:notes', { hasNotes: false })).toBe('no-match');
    expect(ask('has:note', { hasNotes: true })).toBe('match');
    expect(ask('has:verdict', { verdict: 'legit' })).toBe('match');
    expect(ask('has:verdict', { verdict: null })).toBe('no-match');
    expect(ask('has:verdict', { verdict: '' })).toBe('no-match');
    expect(ask('-has:verdict', { verdict: null })).toBe('match');
  });

  describe('values that are not known', () => {
    it('answers unknown, never match and never no-match, for a field the row does not record', () => {
      const cases: [string, Partial<TrialRow>][] = [
        ['agent:codex', { agent: null }],
        ['model:gpt', { model: null }],
        ['reward:1', { reward: null }],
        ['reward<1', { reward: null }],
        ['cost<0.5', { costUsd: null }],
        ['cost>0.5', { costUsd: null }],
        ['tokens>1', { tokens: null }],
        ['duration>10m', { durationSec: null }],
        ['steps>=1', { steps: null }],
        ['failures>=1', { failures: null }],
        ['failures:0', { failures: null }],
        ['flag:wrote-tests', { flags: null }],
        ['flag:any', { flags: null }],
        ['flag:none', { flags: null }],
        ['has:notes', { hasNotes: null }],
        ['has:notes', { hasNotes: undefined }],
        ['has:verdict', { verdict: undefined }],
        ['verdict:legit', { verdict: undefined }],
        ['pass:true', { reward: null, error: null }],
        ['pass:false', { reward: null, error: null }],
      ];
      for (const [text, overrides] of cases) {
        expect(ask(text, overrides), text).toBe('unknown');
        // Negating a question that cannot be answered does not answer it.
        expect(ask(`-${text}`, overrides), `-${text}`).toBe('unknown');
      }
    });

    it('confirms >= and > from a lower bound on failures, and leaves the rest undecided', () => {
      const failures = { atLeast: 3 };
      expect(ask('failures>=3', { failures })).toBe('match');
      expect(ask('failures>=2', { failures })).toBe('match');
      expect(ask('failures>2', { failures })).toBe('match');
      // The true count may be higher than the bound, so these cannot be confirmed or ruled out.
      expect(ask('failures>=4', { failures })).toBe('unknown');
      expect(ask('failures>3', { failures })).toBe('unknown');
      expect(ask('failures<5', { failures })).toBe('unknown');
      expect(ask('failures<=3', { failures })).toBe('unknown');
      expect(ask('failures<=10', { failures })).toBe('unknown');
      expect(ask('failures:3', { failures })).toBe('unknown');
      expect(ask('failures:7', { failures })).toBe('unknown');
    });

    it('never confirms <, <= or = from a lower bound, but rules them out when the bound is already too high', () => {
      const failures = { atLeast: 3 };
      for (const text of ['failures<1', 'failures<3', 'failures<=2', 'failures:2', 'failures<100', 'failures<=3', 'failures:3']) {
        expect(ask(text, { failures }), text).not.toBe('match');
      }
      expect(ask('failures<3', { failures })).toBe('no-match'); // at least 3 is not fewer than 3
      expect(ask('failures<=2', { failures })).toBe('no-match');
      expect(ask('failures:2', { failures })).toBe('no-match');
      expect(ask('-failures<3', { failures })).toBe('match');
      expect(ask('-failures>=3', { failures })).toBe('no-match');
      expect(ask('-failures>=4', { failures })).toBe('unknown');
    });

    it('lets a term that rules the row out decide, and otherwise lets one unknown term leave the row undecided', () => {
      expect(ask('agent:codex cost<0.5', { costUsd: null })).toBe('unknown');
      expect(ask('cost<0.5 agent:codex', { costUsd: null })).toBe('unknown');
      expect(ask('agent:claude cost<0.5', { costUsd: null })).toBe('no-match'); // no cost could make a Codex trial a Claude one
      expect(ask('cost<0.5 agent:claude', { costUsd: null })).toBe('no-match');
      expect(ask('agent:codex cost<0.5 reward:1', { costUsd: null, reward: null })).toBe('unknown');
    });
  });
});

describe('runQuery', () => {
  const rows: TrialRow[] = [
    row({ name: 'a', agent: 'codex', reward: 1, costUsd: 0.4, tokens: 100, durationSec: 50 }),
    row({ name: 'b', agent: 'codex', reward: 0, costUsd: null, tokens: 200, durationSec: 20 }),
    row({ name: 'c', agent: 'claude-code', reward: null, error: 'AgentTimeoutError', costUsd: 0.1, tokens: null, durationSec: null }),
    row({ name: 'd', agent: null, reward: null, error: null, costUsd: 0.4, tokens: 50, durationSec: 20 }),
    row({ name: 'e', agent: 'codex', reward: 0.5, costUsd: 0.2, tokens: 300, durationSec: 90 }),
  ];
  const names = (list: TrialRow[]): string => list.map((r) => r.name).join('');

  it('returns matches and undecided rows separately', () => {
    const result = runQuery(rows, parseQuery('agent:codex'));
    expect(names(result.rows)).toBe('abe');
    expect(names(result.unknown)).toBe('d');
    expect(result.totals.count).toBe(3);

    const cheap = runQuery(rows, parseQuery('cost<0.3'));
    expect(names(cheap.rows)).toBe('ce');
    expect(names(cheap.unknown)).toBe('b');

    const passed = runQuery(rows, parseQuery('pass:false'));
    // 'e' has a reward of 0.5: neither a pass nor a fail, so it cannot be decided.
    expect(names(passed.rows)).toBe('bc');
    expect(names(passed.unknown)).toBe('de');
  });

  it('returns every row, in the order given, for an empty query', () => {
    const result = runQuery(rows, parseQuery(''));
    expect(names(result.rows)).toBe('abcde');
    expect(result.unknown).toEqual([]);
    expect(result.rows).not.toBe(rows);
  });

  it('totals the matches, saying how many rows had no value', () => {
    expect(runQuery(rows, parseQuery('')).totals).toEqual({
      count: 5,
      passed: 1,
      failedOrErrored: 2,
      outcomeUnknown: 2,
      meanReward: 0.5, // (1 + 0 + 0.5) / 3, over the rows that have a reward
      rewardMissing: 2,
      totalCostUsd: 0.4 + 0.1 + 0.4 + 0.2,
      costMissing: 1,
      totalTokens: 650,
      tokensMissing: 1,
    });
  });

  it('does not show a total of zero when no row has the value, or when nothing matches', () => {
    const bare = [row({ reward: null, costUsd: null, tokens: null }), row({ reward: null, costUsd: null, tokens: null })];
    expect(runQuery(bare, parseQuery('')).totals).toMatchObject({ count: 2, meanReward: null, rewardMissing: 2, totalCostUsd: null, costMissing: 2, totalTokens: null, tokensMissing: 2 });
    expect(runQuery(rows, parseQuery('task:nothing-like-this')).totals).toEqual({
      count: 0,
      passed: 0,
      failedOrErrored: 0,
      outcomeUnknown: 0,
      meanReward: null,
      rewardMissing: 0,
      totalCostUsd: null,
      costMissing: 0,
      totalTokens: null,
      tokensMissing: 0,
    });
  });

  it('sorts by a number in either direction, with rows that have no value last both ways', () => {
    expect(names(runQuery(rows, parseQuery('sort:cost')).rows)).toBe('ceadb');
    expect(names(runQuery(rows, parseQuery('sort:cost desc')).rows)).toBe('adecb');
    expect(names(runQuery(rows, parseQuery('sort:reward desc')).rows)).toBe('aebcd');
    expect(names(runQuery(rows, parseQuery('sort:tokens')).rows)).toBe('dabec');
  });

  it('keeps the given order among rows that compare equal, in both directions', () => {
    // a and d cost the same; b and d last the same.
    expect(names(runQuery(rows, parseQuery('sort:cost')).rows).indexOf('a')).toBeLessThan(names(runQuery(rows, parseQuery('sort:cost')).rows).indexOf('d'));
    expect(names(runQuery(rows, parseQuery('sort:cost desc')).rows)).toBe('adecb'); // a still before d
    expect(names(runQuery(rows, parseQuery('sort:duration')).rows)).toBe('bdaec');
    expect(names(runQuery(rows, parseQuery('sort:duration desc')).rows)).toBe('eabdc'); // b still before d
    const same = [row({ name: 'x', costUsd: 1 }), row({ name: 'y', costUsd: 1 }), row({ name: 'z', costUsd: 1 })];
    expect(names(runQuery(same, parseQuery('sort:cost desc')).rows)).toBe('xyz');
  });

  it('sorts by text without regard to case, sorts a lower bound by its bound, and sorts the undecided rows too', () => {
    const mixed = [row({ name: 'b', agent: 'Codex', failures: { atLeast: 4 } }), row({ name: 'a', agent: null, failures: 9 }), row({ name: 'c', agent: 'claude-code', failures: null }), row({ name: 'd', agent: 'aider', failures: 1 })];
    expect(names(runQuery(mixed, parseQuery('sort:agent')).rows)).toBe('dcba');
    expect(names(runQuery(mixed, parseQuery('sort:name desc')).rows)).toBe('dcba');
    expect(names(runQuery(mixed, parseQuery('sort:failures desc')).rows)).toBe('abdc');
    const undecided = runQuery([row({ name: 'p', reward: null, costUsd: 3 }), row({ name: 'q', reward: null, costUsd: 1 })], parseQuery('reward:1 sort:cost'));
    expect(names(undecided.unknown)).toBe('qp');
    expect(undecided.rows).toEqual([]);
  });

  it('still runs the terms that parsed when the query has errors', () => {
    const query = parseQuery('agent:codex cost<cheap');
    expect(query.errors.length).toBe(1);
    expect(names(runQuery(rows, query).rows)).toBe('abe');
  });
});

describe('QUERY_HELP', () => {
  it('has six to eight examples, each of which parses cleanly', () => {
    expect(QUERY_HELP.examples.length).toBeGreaterThanOrEqual(6);
    expect(QUERY_HELP.examples.length).toBeLessThanOrEqual(8);
    for (const example of QUERY_HELP.examples) {
      const query = parseQuery(example.query);
      expect(query.errors, example.query).toEqual([]);
      expect(query.terms.length + (query.sort ? 1 : 0), example.query).toBeGreaterThan(0);
      expect(example.meaning.length).toBeGreaterThan(10);
    }
    expect(QUERY_HELP.summary.length).toBeGreaterThan(20);
    expect(QUERY_HELP.fields.length).toBeGreaterThan(0);
    expect(QUERY_HELP.notes.join(' ')).toContain('cannot be decided');
  });
});

// ---------------------------------------------------------------------------
// Rows built from the real sample trials (skipped when the folder is absent)
// ---------------------------------------------------------------------------

const JOBS = resolve(__dirname, '../../../samples/jobs');

function sampleRows(): TrialRow[] {
  if (!existsSync(JOBS)) return [];
  const out: TrialRow[] = [];
  for (const job of readdirSync(JOBS)) {
    const jobDir = join(JOBS, job);
    if (!statSync(jobDir).isDirectory()) continue;
    for (const name of readdirSync(jobDir)) {
      const path = join(jobDir, name, 'agent', 'trajectory.json');
      if (!existsSync(path)) continue;
      const raw = JSON.parse(readFileSync(path, 'utf8'));
      const trial = readTrajectory(raw, { agentName: raw.agent?.name });
      const resultPath = join(jobDir, name, 'result.json');
      const result = existsSync(resultPath) ? JSON.parse(readFileSync(resultPath, 'utf8')) : {};
      const reward = result.verifier_result?.rewards?.reward;
      out.push({
        job,
        name,
        task: name.split('__')[0] ?? name,
        agent: trial.agent.name ?? null,
        model: trial.agent.model ?? null,
        reward: typeof reward === 'number' ? reward : null,
        error: result.exception_info?.exception_type ?? null,
        failures: null,
        costUsd: null,
        tokens: null,
        durationSec: null,
        steps: trial.steps.length,
        flags: integrityFlags(trial).flags.map((flag) => flag.kind),
      });
    }
  }
  return out;
}

const real = sampleRows();

describe.skipIf(real.length === 0)('queries over rows from the real sample trials', () => {
  it('runs a range of queries without throwing, and never loses or invents a row', () => {
    const lines: string[] = [];
    for (const text of ['', 'write-compressor', 'agent:codex', 'pass:true', 'pass:false sort:steps desc', 'flag:any', 'flag:network-fetch', 'cost<1', 'failures>=1 -agent:codex', 'has:notes', 'steps>20 sort:steps', 'error:any']) {
      const query = parseQuery(text);
      expect(query.errors, text).toEqual([]);
      const result = runQuery(real, query);
      const decidedOut = real.filter((r) => matchRow(r, query) === 'no-match').length;
      expect(result.rows.length + result.unknown.length + decidedOut).toBe(real.length);
      expect(result.totals.count).toBe(result.rows.length);
      lines.push(`"${text}": ${result.rows.length} match, ${result.unknown.length} cannot be decided`);
    }
    console.log(`query over ${real.length} sample rows: ${lines.join(' | ')}`);
  });
});

describe('the queue, the strip and triage agree on pass or fail', () => {
  it('gives one call for every reward shape and error', async () => {
    const { matchRow, parseQuery, trialOutcome, verdictOf } = await import('../src/index');
    const shapes: { reward: number | Record<string, number> | null; error: string | null }[] = [];
    const rewards: (number | Record<string, number> | null)[] = [1, 0, 0.5, null, { reward: 1 }, { reward: 0 }, { reward: 1, style: 0.2 }, { reward: 0.5, style: 1 }, { style: 1 }];
    for (const reward of rewards) {
      for (const error of [null, 'AgentTimeoutError']) shapes.push({ reward, error });
    }
    for (const shape of shapes) {
      const result = { reward: shape.reward, exceptionType: shape.error, exceptionMessage: null, verifierRan: shape.reward !== null };
      const call = trialOutcome(result).outcome;
      // What Harbor's trial list gives the queue: the value named `reward`, or the number.
      const listed = typeof shape.reward === 'number' ? shape.reward : (shape.reward?.reward ?? null);
      const row = { job: 'j', name: 't', task: 'x', agent: null, model: null, reward: listed, error: shape.error, failures: null, costUsd: null, tokens: null, durationSec: null, steps: null, flags: null };
      const passTrue = matchRow(row, parseQuery('pass:true'));
      const passFalse = matchRow(row, parseQuery('pass:false'));
      const fromQueue = passTrue === 'match' ? 'passed' : passFalse === 'match' ? 'unsuccessful' : 'no-verdict';
      expect(fromQueue, JSON.stringify(shape)).toBe(call);
      if (!shape.error) {
        const strip = verdictOf(result).kind;
        expect(strip === 'failed' ? 'unsuccessful' : strip, JSON.stringify(shape)).toBe(call);
      }
    }
  });
});
