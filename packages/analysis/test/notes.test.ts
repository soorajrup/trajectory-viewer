import { describe, expect, it } from 'vitest';
import { NOTES_FORMAT, NOTES_LIMIT, NOTE_TEXT_LIMIT, buildNotesFile, mergeNotes, notesByStep, notesTarget, parseNotesFile, validateNotesFile } from '../src/index';
import type { ReviewNote } from '../src/index';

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
