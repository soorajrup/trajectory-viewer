/**
 * Reviewer notes on the steps of a trial: the file format, its validation, and merging.
 *
 * A notes file is what the tool exports and imports, and what a trial folder
 * may carry as `review-notes.json`. Everything in such a file is untrusted
 * input: it is checked field by field here and is only ever shown as plain text.
 */

import { isObject } from './util';

export const NOTES_FORMAT = 'review-notes@1';

/** Name of the shared notes file at the root of a trial folder. */
export const NOTES_FILE_NAME = 'review-notes.json';

export const NOTE_LABELS = ['root cause', 'agent error', 'task problem', 'environment problem', 'interesting'] as const;
export type NoteLabel = (typeof NOTE_LABELS)[number];

/** Longest note text accepted, in characters. */
export const NOTE_TEXT_LIMIT = 10_000;
/** Most notes accepted in one file. */
export const NOTES_LIMIT = 5_000;

export interface ReviewNote {
  id: string;
  /** The step_id written in the trajectory file. */
  stepId: number;
  label?: NoteLabel;
  text: string;
  /** ISO 8601 time the note was written. */
  createdAt: string;
  author?: string;
}

export interface NotesFile {
  format: typeof NOTES_FORMAT;
  job: string;
  trial: string;
  notes: ReviewNote[];
}

export type NotesFileResult = { ok: true; file: NotesFile } | { ok: false; error: string };

function isLabel(value: unknown): value is NoteLabel {
  return typeof value === 'string' && (NOTE_LABELS as readonly string[]).includes(value);
}

function validateNote(value: unknown, where: string): { note: ReviewNote } | { error: string } {
  if (!isObject(value)) return { error: `${where} is not an object.` };
  const { id, stepId, label, text, createdAt, author } = value;
  if (typeof id !== 'string' || id.trim() === '') return { error: `${where} has no "id" (a non-empty string).` };
  if (id.length > 200) return { error: `${where} has an "id" longer than 200 characters.` };
  if (typeof stepId !== 'number' || !Number.isInteger(stepId)) return { error: `${where} has no "stepId" (a whole number).` };
  if (label !== undefined && !isLabel(label)) {
    return { error: `${where} has a label that is not one of: ${NOTE_LABELS.join(', ')}.` };
  }
  if (typeof text !== 'string') return { error: `${where} has no "text" (a string).` };
  if (text.length > NOTE_TEXT_LIMIT) return { error: `${where} has text longer than ${NOTE_TEXT_LIMIT} characters.` };
  if (text.trim() === '' && label === undefined) return { error: `${where} has neither text nor a label.` };
  if (typeof createdAt !== 'string' || Number.isNaN(Date.parse(createdAt))) {
    return { error: `${where} has no "createdAt" (a date and time such as 2026-01-05T10:00:00Z).` };
  }
  if (author !== undefined && typeof author !== 'string') return { error: `${where} has an "author" that is not a string.` };
  if (typeof author === 'string' && author.length > 200) return { error: `${where} has an "author" longer than 200 characters.` };
  const note: ReviewNote = { id, stepId, text, createdAt };
  if (label !== undefined) note.label = label;
  if (author !== undefined && author.trim() !== '') note.author = author;
  return { note };
}

/**
 * Check a parsed value against the notes file format. Only the fields of the
 * format are kept; anything else in the value is left behind.
 */
export function validateNotesFile(value: unknown): NotesFileResult {
  if (!isObject(value)) return { ok: false, error: 'This is not a notes file: it does not hold a JSON object.' };
  if (value.format !== NOTES_FORMAT) {
    const found = typeof value.format === 'string' ? `"${value.format.slice(0, 60)}"` : 'none';
    return { ok: false, error: `This is not a notes file this tool can read: its "format" is ${found}, and "${NOTES_FORMAT}" is needed.` };
  }
  if (typeof value.job !== 'string' || value.job === '') return { ok: false, error: 'The notes file does not name its job ("job").' };
  if (typeof value.trial !== 'string' || value.trial === '') return { ok: false, error: 'The notes file does not name its trial ("trial").' };
  if (!Array.isArray(value.notes)) return { ok: false, error: 'The notes file has no list of notes ("notes").' };
  if (value.notes.length > NOTES_LIMIT) return { ok: false, error: `The notes file holds more than ${NOTES_LIMIT} notes.` };
  const notes: ReviewNote[] = [];
  for (let index = 0; index < value.notes.length; index++) {
    const checked = validateNote(value.notes[index], `Note ${index + 1}`);
    if ('error' in checked) return { ok: false, error: checked.error };
    notes.push(checked.note);
  }
  return { ok: true, file: { format: NOTES_FORMAT, job: value.job, trial: value.trial, notes } };
}

/** Read the text of a notes file. */
export function parseNotesFile(text: string): NotesFileResult {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: 'This is not a notes file: it is not valid JSON.' };
  }
  return validateNotesFile(value);
}

export function buildNotesFile(job: string, trial: string, notes: readonly ReviewNote[]): NotesFile {
  return { format: NOTES_FORMAT, job, trial, notes: [...notes] };
}

/** Whether a notes file was written for this trial, for another job's trial of the same name, or for another trial. */
export function notesTarget(file: NotesFile, job: string, trial: string): 'this-trial' | 'other-job' | 'other-trial' {
  if (file.trial !== trial) return 'other-trial';
  return file.job === job ? 'this-trial' : 'other-job';
}

/** True when two notes say the same thing on the same step, whatever their ids and times. */
export function sameNote(a: ReviewNote, b: ReviewNote): boolean {
  return a.stepId === b.stepId && a.label === b.label && a.text === b.text && (a.author ?? '') === (b.author ?? '');
}

export interface NotesMerge {
  /** The notes after merging: every existing note, unchanged and first, then the added ones. */
  notes: ReviewNote[];
  /** Incoming notes that were added. */
  added: number;
  /** Incoming notes left out because the same note is already there. */
  alreadyThere: number;
  /** Of `added`: notes whose id was already used by a different note, added under a new id. */
  renamed: number;
}

/**
 * Add incoming notes to existing ones without losing any.
 *
 * An existing note is never changed or replaced. An incoming note is left out
 * only when a note with the same step, label, text and author is already
 * there. An incoming note whose id is already used by a different note is
 * kept as well, under a new id.
 */
export function mergeNotes(existing: readonly ReviewNote[], incoming: readonly ReviewNote[]): NotesMerge {
  const notes = [...existing];
  const ids = new Set(notes.map((note) => note.id));
  let added = 0;
  let alreadyThere = 0;
  let renamed = 0;
  for (const note of incoming) {
    if (notes.some((other) => sameNote(other, note))) {
      alreadyThere += 1;
      continue;
    }
    let id = note.id;
    if (ids.has(id)) {
      let n = 2;
      while (ids.has(`${note.id}-${n}`)) n += 1;
      id = `${note.id}-${n}`;
      renamed += 1;
    }
    ids.add(id);
    notes.push({ ...note, id });
    added += 1;
  }
  return { notes, added, alreadyThere, renamed };
}

/** Notes grouped by step, each group in the order written (oldest first). */
export function notesByStep<T extends ReviewNote>(notes: readonly T[]): Map<number, T[]> {
  const map = new Map<number, T[]>();
  const ordered = [...notes].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  for (const note of ordered) {
    const list = map.get(note.stepId);
    if (list) list.push(note);
    else map.set(note.stepId, [note]);
  }
  return map;
}
