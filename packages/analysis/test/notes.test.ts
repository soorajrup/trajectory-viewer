import { describe, expect, it } from 'vitest';
import {
  NOTES_FORMAT,
  NOTES_LIMIT,
  NOTE_TEXT_LIMIT,
  VERDICT_TEXT_LIMIT,
  VERDICT_VALUES,
  buildNotesFile,
  mergeNotes,
  mergeNotesFiles,
  mergeVerdicts,
  notesByStep,
  notesTarget,
  parseNotesFile,
  sameVerdict,
  validateNotesFile,
} from '../src/index';
import type { ReviewNote, ReviewVerdict } from '../src/index';

const note = (over: Partial<ReviewNote> = {}): ReviewNote => ({ id: 'n1', stepId: 5, text: 'pytest fails here', createdAt: '2026-01-05T10:00:00.000Z', ...over });
const file = (notes: unknown[], over: Record<string, unknown> = {}) => ({ format: NOTES_FORMAT, job: 'demo-job', trial: 'sort__fail', notes, ...over });

describe('validateNotesFile', () => {
  it('accepts a file in the format and keeps every field of a note', () => {
    const full = note({ label: 'root cause', author: 'Ada' });
    const result = validateNotesFile(file([full, note({ id: 'n2', stepId: 7 })]));
    expect(result).toEqual({ ok: true, file: { format: 'review-notes@1', job: 'demo-job', trial: 'sort__fail', notes: [full, note({ id: 'n2', stepId: 7 })] } });
  });

  it('accepts a file with no notes, and a note that is a label alone', () => {
    expect(validateNotesFile(file([]))).toMatchObject({ ok: true });
    expect(validateNotesFile(file([note({ text: '', label: 'interesting' })]))).toMatchObject({ ok: true });
  });

  it('keeps only the fields of the format', () => {
    const result = validateNotesFile(file([{ ...note(), html: '<img src=x onerror=alert(1)>', __proto__: { polluted: true } }], { extra: 1 }));
    expect(result.ok && Object.keys(result.file)).toEqual(['format', 'job', 'trial', 'notes']);
    expect(result.ok && Object.keys(result.file.notes[0]!)).toEqual(['id', 'stepId', 'text', 'createdAt']);
  });

  it.each([
    ['not an object', [1, 2], /does not hold a JSON object/],
    ['null', null, /does not hold a JSON object/],
    ['another format', file([], { format: 'review-notes@2' }), /"format" is "review-notes@2", and "review-notes@1" is needed/],
    ['no format', { job: 'j', trial: 't', notes: [] }, /"format" is none/],
    ['no job', file([], { job: '' }), /does not name its job/],
    ['no trial', file([], { trial: 7 }), /does not name its trial/],
    ['notes not a list', file([], { notes: {} }), /no list of notes/],
    ['a note that is a string', file(['hello']), /Note 1 is not an object/],
    ['a note with no id', file([note(), note({ id: '' })]), /Note 2 has no "id"/],
    ['a step id that is text', file([{ ...note(), stepId: '5' }]), /Note 1 has no "stepId"/],
    ['a step id that is a fraction', file([note({ stepId: 1.5 })]), /Note 1 has no "stepId"/],
    ['an unknown label', file([{ ...note(), label: 'blame' }]), /label that is not one of: root cause, agent error/],
    ['text that is not a string', file([{ ...note(), text: { html: 'x' } }]), /Note 1 has no "text"/],
    ['neither text nor label', file([note({ text: '   ' })]), /neither text nor a label/],
    ['a date that is not a date', file([note({ createdAt: 'yesterday' })]), /Note 1 has no "createdAt"/],
    ['an author that is a number', file([{ ...note(), author: 3 }]), /"author" that is not a string/],
    ['text over the limit', file([note({ text: 'x'.repeat(NOTE_TEXT_LIMIT + 1) })]), /text longer than/],
  ])('rejects %s with a message that says what is wrong', (_name, value, message) => {
    const result = validateNotesFile(value);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toMatch(message);
  });

  it('rejects a file with more notes than the limit', () => {
    const many = Array.from({ length: NOTES_LIMIT + 1 }, (_, index) => note({ id: `n${index}` }));
    expect(validateNotesFile(file(many))).toMatchObject({ ok: false, error: expect.stringMatching(/more than 5000 notes/) });
  });
});

describe('parseNotesFile', () => {
  it('reads what buildNotesFile writes', () => {
    const written = JSON.stringify(buildNotesFile('demo-job', 'sort__fail', [note({ label: 'agent error' })]));
    expect(parseNotesFile(written)).toEqual({ ok: true, file: buildNotesFile('demo-job', 'sort__fail', [note({ label: 'agent error' })]) });
  });

  it('says so when the text is not JSON, is cut short, or is another kind of file', () => {
    expect(parseNotesFile('')).toEqual({ ok: false, error: 'This is not a notes file: it is not valid JSON.' });
    expect(parseNotesFile('{"format":"review-notes@1","job":"j"')).toMatchObject({ ok: false, error: expect.stringMatching(/not valid JSON/) });
    expect(parseNotesFile('{"schema_version":"ATIF-v1.7","steps":[]}')).toMatchObject({ ok: false, error: expect.stringMatching(/"format" is none/) });
  });
});

describe('notesTarget', () => {
  it('tells this trial from the same trial name in another job and from another trial', () => {
    const notes = buildNotesFile('demo-job', 'sort__fail', []);
    expect(notesTarget(notes, 'demo-job', 'sort__fail')).toBe('this-trial');
    expect(notesTarget(notes, 'renamed-job', 'sort__fail')).toBe('other-job');
    expect(notesTarget(notes, 'demo-job', 'sort__pass')).toBe('other-trial');
  });
});

describe('mergeNotes', () => {
  it('adds notes that are new and leaves existing ones as they are', () => {
    const mine = [note()];
    const merged = mergeNotes(mine, [note({ id: 'n2', stepId: 7, text: 'other' })]);
    expect(merged).toMatchObject({ added: 1, alreadyThere: 0, renamed: 0 });
    expect(merged.notes.map((item) => item.id)).toEqual(['n1', 'n2']);
    expect(merged.notes[0]).toBe(mine[0]);
    expect(mine).toHaveLength(1);
  });

  it('importing the same file twice adds nothing the second time', () => {
    const incoming = [note(), note({ id: 'n2', stepId: 7 })];
    const once = mergeNotes([], incoming);
    const twice = mergeNotes(once.notes, incoming);
    expect(once.added).toBe(2);
    expect(twice).toMatchObject({ added: 0, alreadyThere: 2, renamed: 0 });
    expect(twice.notes).toEqual(once.notes);
  });

  it('keeps both when an incoming note has the id of a different note on the same step', () => {
    const merged = mergeNotes([note({ text: 'mine' })], [note({ text: 'theirs' })]);
    expect(merged).toMatchObject({ added: 1, renamed: 1 });
    expect(merged.notes).toEqual([note({ text: 'mine' }), note({ id: 'n1-2', text: 'theirs' })]);
  });

  it('keeps both when two notes on one step differ only in label or author', () => {
    const merged = mergeNotes([note()], [note({ id: 'a', label: 'root cause' }), note({ id: 'b', author: 'Ada' })]);
    expect(merged.added).toBe(2);
    expect(merged.notes).toHaveLength(3);
  });

  it('gives every note its own id when the incoming file repeats an id', () => {
    const merged = mergeNotes([], [note({ text: 'one' }), note({ text: 'two' }), note({ text: 'three' })]);
    expect(merged.notes.map((item) => item.id)).toEqual(['n1', 'n1-2', 'n1-3']);
    expect(merged.notes.map((item) => item.text)).toEqual(['one', 'two', 'three']);
    expect(merged.renamed).toBe(2);
  });

  it('leaves out an exact repeat inside the incoming file', () => {
    expect(mergeNotes([], [note(), note()])).toMatchObject({ added: 1, alreadyThere: 1 });
  });

  it('treats the same words under another id as the same note', () => {
    expect(mergeNotes([note()], [note({ id: 'other', createdAt: '2026-02-01T00:00:00Z' })])).toMatchObject({ added: 0, alreadyThere: 1 });
  });
});

describe('notesByStep', () => {
  it('groups by step, oldest first within a step', () => {
    const map = notesByStep([
      note({ id: 'late', createdAt: '2026-01-05T12:00:00Z' }),
      note({ id: 'other', stepId: 2 }),
      note({ id: 'early', createdAt: '2026-01-05T09:00:00Z' }),
    ]);
    expect([...map.keys()].sort()).toEqual([2, 5]);
    expect(map.get(5)?.map((item) => item.id)).toEqual(['early', 'late']);
  });
});

const verdict = (over: Partial<ReviewVerdict> = {}): ReviewVerdict => ({ value: 'agent mistake', at: '2026-01-05T10:00:00.000Z', ...over });

describe('a verdict in a notes file', () => {
  it('accepts every verdict value, with or without a reason and an author', () => {
    for (const value of VERDICT_VALUES) {
      const result = validateNotesFile(file([], { verdict: verdict({ value }) }));
      expect(result.ok && result.file.verdict, value).toEqual(verdict({ value }));
    }
    const full = verdict({ value: 'task problem', text: 'the tests check the wrong file', author: 'Ada' });
    const result = validateNotesFile(file([note()], { verdict: full }));
    expect(result.ok && result.file.verdict).toEqual(full);
  });

  it('accepts a file with a verdict and no notes: an empty list, or no list at all', () => {
    expect(validateNotesFile(file([], { verdict: verdict() }))).toMatchObject({ ok: true, file: { notes: [], verdict: verdict() } });
    const { notes: _left, ...bare } = file([], { verdict: verdict() });
    expect(validateNotesFile(bare)).toMatchObject({ ok: true, file: { notes: [], verdict: verdict() } });
    // Without a verdict the list of notes is still required.
    const { notes: _gone, ...nothing } = file([]);
    expect(validateNotesFile(nothing)).toMatchObject({ ok: false, error: expect.stringMatching(/no list of notes/) });
  });

  it('keeps only the fields of a verdict, drops an empty reason, and keeps the trial id', () => {
    const result = validateNotesFile(file([], { trialId: 'abc-123', verdict: { ...verdict(), text: '  ', author: '', html: '<b>x</b>' } }));
    expect(result.ok && Object.keys(result.file)).toEqual(['format', 'job', 'trial', 'notes', 'trialId', 'verdict']);
    expect(result.ok && result.file.verdict).toEqual({ value: 'agent mistake', at: '2026-01-05T10:00:00.000Z' });
    expect(result.ok && result.file.trialId).toBe('abc-123');
  });

  it('reads a file with no verdict as before, and a null verdict as none', () => {
    const plain = validateNotesFile(file([note()]));
    expect(plain.ok && 'verdict' in plain.file).toBe(false);
    const cleared = validateNotesFile(file([note()], { verdict: null, trialId: null }));
    expect(cleared.ok && Object.keys(cleared.file)).toEqual(['format', 'job', 'trial', 'notes']);
  });

  it.each([
    ['a verdict that is a string', 'agent mistake', /verdict is not an object/],
    ['a value outside the list', verdict({ value: 'cheater' as never }), /verdict is not one of: legitimate pass, legitimate fail, agent mistake, task problem, environment problem, suspected cheating, unsure/],
    ['no value', { at: '2026-01-05T10:00:00Z' }, /verdict is not one of/],
    ['a reason that is not text', { ...verdict(), text: 5 }, /"text" that is not a string/],
    ['a reason that is too long', verdict({ text: 'x'.repeat(VERDICT_TEXT_LIMIT + 1) }), /text longer than 500 characters/],
    ['no time', { value: 'unsure' }, /verdict has no "at"/],
    ['a time that is not a date', verdict({ at: 'yesterday' }), /verdict has no "at"/],
    ['an author that is not text', { ...verdict(), author: 7 }, /"author" that is not a string/],
    ['an author that is too long', verdict({ author: 'a'.repeat(201) }), /"author" longer than 200/],
  ])('refuses %s', (_name, value, message) => {
    const result = validateNotesFile(file([], { verdict: value }));
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toMatch(message);
  });

  it('refuses a trial id that is not a short piece of text', () => {
    expect(validateNotesFile(file([], { trialId: 7 }))).toMatchObject({ ok: false });
    expect(validateNotesFile(file([], { trialId: 'x'.repeat(201) }))).toMatchObject({ ok: false });
  });

  it('writes the verdict and the trial id only when there is one', () => {
    expect(Object.keys(buildNotesFile('j', 't', []))).toEqual(['format', 'job', 'trial', 'notes']);
    expect(Object.keys(buildNotesFile('j', 't', [], { verdict: null, trialId: null }))).toEqual(['format', 'job', 'trial', 'notes']);
    const built = buildNotesFile('j', 't', [note()], { verdict: verdict(), trialId: 'id-1' });
    expect(built).toMatchObject({ trialId: 'id-1', verdict: verdict() });
    expect(parseNotesFile(JSON.stringify(built))).toEqual({ ok: true, file: built });
  });
});

describe('mergeVerdicts', () => {
  it('keeps the one that is there when only one side has a verdict', () => {
    expect(mergeVerdicts(undefined, undefined)).toEqual({ kept: 'none', conflict: false });
    expect(mergeVerdicts(verdict(), null)).toEqual({ verdict: verdict(), kept: 'existing', conflict: false });
    expect(mergeVerdicts(null, verdict())).toEqual({ verdict: verdict(), kept: 'incoming', conflict: false });
  });

  it('is no conflict when both say the same thing, whatever their times', () => {
    const later = verdict({ at: '2026-02-01T00:00:00Z' });
    expect(sameVerdict(verdict(), later)).toBe(true);
    expect(mergeVerdicts(verdict(), later)).toEqual({ verdict: verdict(), kept: 'same', conflict: false });
  });

  it('on a conflict keeps the newer one and says so', () => {
    const older = verdict({ value: 'agent mistake', at: '2026-01-05T10:00:00Z' });
    const newer = verdict({ value: 'task problem', at: '2026-01-06T10:00:00Z', text: 'tests are wrong' });
    const incomingWins = mergeVerdicts(older, newer);
    expect(incomingWins).toMatchObject({ verdict: newer, kept: 'incoming', conflict: true, dropped: older });
    expect(incomingWins.note).toBe('Two different verdicts were found for this trial: "agent mistake" and "task problem". The newer one, "task problem", was kept.');
    const existingWins = mergeVerdicts(newer, older);
    expect(existingWins).toMatchObject({ verdict: newer, kept: 'existing', conflict: true, dropped: older });
    expect(existingWins.note).toContain('The newer one, "task problem", was kept.');
  });

  it('keeps the existing one when the times are the same', () => {
    const a = verdict({ value: 'unsure' });
    const b = verdict({ value: 'legitimate fail' });
    const merged = mergeVerdicts(a, b);
    expect(merged).toMatchObject({ verdict: a, kept: 'existing', conflict: true, dropped: b });
    expect(merged.note).toContain('The one already here, "unsure", was kept.');
  });

  it('treats a different reason or author as a different verdict', () => {
    expect(mergeVerdicts(verdict({ text: 'a' }), verdict({ text: 'b', at: '2026-03-01T00:00:00Z' }))).toMatchObject({ kept: 'incoming', conflict: true });
    expect(sameVerdict(verdict({ author: 'Ada' }), verdict())).toBe(false);
  });
});

describe('mergeNotesFiles', () => {
  it('adds the incoming notes and merges the verdicts, keeping the existing file\'s names', () => {
    const existing = buildNotesFile('demo-job', 'sort__fail', [note()], { trialId: 'id-1', verdict: verdict() });
    const incoming = buildNotesFile('other-job', 'sort__fail', [note(), note({ id: 'n2', stepId: 9, text: 'another' })], {
      verdict: verdict({ value: 'environment problem', at: '2026-04-01T00:00:00Z' }),
    });
    const merged = mergeNotesFiles(existing, incoming);
    expect(merged.file).toMatchObject({ job: 'demo-job', trial: 'sort__fail', trialId: 'id-1' });
    expect(merged.file.notes.map((n) => n.id)).toEqual(['n1', 'n2']);
    expect(merged.notes).toMatchObject({ added: 1, alreadyThere: 1 });
    expect(merged.file.verdict?.value).toBe('environment problem');
    expect(merged.verdict.conflict).toBe(true);
    expect(merged.changed).toBe(true);
  });

  it('says nothing changed when the incoming file adds nothing', () => {
    const existing = buildNotesFile('j', 't', [note()], { verdict: verdict() });
    expect(mergeNotesFiles(existing, buildNotesFile('j', 't', [note()])).changed).toBe(false);
    expect(mergeNotesFiles(existing, buildNotesFile('j', 't', [], { verdict: verdict({ value: 'unsure', at: '2020-01-01T00:00:00Z' }) }))).toMatchObject({
      changed: false,
      verdict: { kept: 'existing', conflict: true },
    });
    expect(mergeNotesFiles(existing, existing).file).toEqual(existing);
  });

  it('takes a verdict and a trial id the existing file does not have', () => {
    const merged = mergeNotesFiles(buildNotesFile('j', 't', []), buildNotesFile('j', 't', [], { trialId: 'id-9', verdict: verdict() }));
    expect(merged.file).toMatchObject({ trialId: 'id-9', verdict: verdict() });
    expect(merged.changed).toBe(true);
  });
});
