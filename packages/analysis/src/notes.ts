/**
 * Reviewer notes on the steps of a trial, and the reviewer's verdict on the
 * trial as a whole: the file format, its validation, and merging.
 *
 * A notes file is what the tool saves, exports and imports, and what a trial
 * folder may carry as `review-notes.json`. Everything in such a file is
 * untrusted input: it is checked field by field here and is only ever shown
 * as plain text.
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

/** What a reviewer can conclude about a trial. A verdict is the reviewer's call, not something the tool works out. */
export const VERDICT_VALUES = [
  'legitimate pass',
  'legitimate fail',
  'agent mistake',
  'task problem',
  'environment problem',
  'suspected cheating',
  'unsure',
] as const;
export type VerdictValue = (typeof VERDICT_VALUES)[number];

/** Longest reason accepted with a verdict, in characters. It is one line. */
export const VERDICT_TEXT_LIMIT = 500;

export interface ReviewVerdict {
  value: VerdictValue;
  /** The reviewer's reason, one line. */
  text?: string;
  /** ISO 8601 time the verdict was given or last changed. */
  at: string;
  author?: string;
}

export interface NotesFile {
  format: typeof NOTES_FORMAT;
  job: string;
  trial: string;
  notes: ReviewNote[];
  /** The trial's own id (`id` in its result.json), when the writer knew it. */
  trialId?: string;
  /** The reviewer's verdict on the trial. Left out when none was given. */
  verdict?: ReviewVerdict;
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

function isVerdictValue(value: unknown): value is VerdictValue {
  return typeof value === 'string' && (VERDICT_VALUES as readonly string[]).includes(value);
}

function validateVerdict(value: unknown): { verdict: ReviewVerdict } | { error: string } {
  if (!isObject(value)) return { error: 'The verdict is not an object.' };
  const { value: call, text, at, author } = value;
  if (!isVerdictValue(call)) return { error: `The verdict is not one of: ${VERDICT_VALUES.join(', ')}.` };
  if (text !== undefined && typeof text !== 'string') return { error: 'The verdict has a "text" that is not a string.' };
  if (typeof text === 'string' && text.length > VERDICT_TEXT_LIMIT) return { error: `The verdict has text longer than ${VERDICT_TEXT_LIMIT} characters.` };
  if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) {
    return { error: 'The verdict has no "at" (a date and time such as 2026-01-05T10:00:00Z).' };
  }
  if (author !== undefined && typeof author !== 'string') return { error: 'The verdict has an "author" that is not a string.' };
  if (typeof author === 'string' && author.length > 200) return { error: 'The verdict has an "author" longer than 200 characters.' };
  const verdict: ReviewVerdict = { value: call, at };
  if (typeof text === 'string' && text.trim() !== '') verdict.text = text;
  if (typeof author === 'string' && author.trim() !== '') verdict.author = author;
  return { verdict };
}

/**
 * Check a parsed value against the notes file format. Only the fields of the
 * format are kept; anything else in the value is left behind.
 *
 * A file with a verdict and no notes is a notes file: its list of notes may
 * be empty, or left out altogether.
 */
export function validateNotesFile(value: unknown): NotesFileResult {
  if (!isObject(value)) return { ok: false, error: 'This is not a notes file: it does not hold a JSON object.' };
  if (value.format !== NOTES_FORMAT) {
    const found = typeof value.format === 'string' ? `"${value.format.slice(0, 60)}"` : 'none';
    return { ok: false, error: `This is not a notes file this tool can read: its "format" is ${found}, and "${NOTES_FORMAT}" is needed.` };
  }
  if (typeof value.job !== 'string' || value.job === '') return { ok: false, error: 'The notes file does not name its job ("job").' };
  if (typeof value.trial !== 'string' || value.trial === '') return { ok: false, error: 'The notes file does not name its trial ("trial").' };
  const hasVerdict = value.verdict !== undefined && value.verdict !== null;
  const listed = value.notes === undefined && hasVerdict ? [] : value.notes;
  if (!Array.isArray(listed)) return { ok: false, error: 'The notes file has no list of notes ("notes").' };
  if (listed.length > NOTES_LIMIT) return { ok: false, error: `The notes file holds more than ${NOTES_LIMIT} notes.` };
  const notes: ReviewNote[] = [];
  for (let index = 0; index < listed.length; index++) {
    const checked = validateNote(listed[index], `Note ${index + 1}`);
    if ('error' in checked) return { ok: false, error: checked.error };
    notes.push(checked.note);
  }
  const file: NotesFile = { format: NOTES_FORMAT, job: value.job, trial: value.trial, notes };
  if (value.trialId !== undefined && value.trialId !== null) {
    if (typeof value.trialId !== 'string' || value.trialId === '' || value.trialId.length > 200) {
      return { ok: false, error: 'The notes file has a "trialId" that is not a short piece of text.' };
    }
    file.trialId = value.trialId;
  }
  if (hasVerdict) {
    const checked = validateVerdict(value.verdict);
    if ('error' in checked) return { ok: false, error: checked.error };
    file.verdict = checked.verdict;
  }
  return { ok: true, file };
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

/** A notes file. `trialId` and `verdict` are written only when given. */
export function buildNotesFile(
  job: string,
  trial: string,
  notes: readonly ReviewNote[],
  extra: { trialId?: string | null; verdict?: ReviewVerdict | null } = {},
): NotesFile {
  const file: NotesFile = { format: NOTES_FORMAT, job, trial, notes: [...notes] };
  if (extra.trialId) file.trialId = extra.trialId;
  if (extra.verdict) file.verdict = extra.verdict;
  return file;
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

/** True when two verdicts say the same thing, whatever their times. */
export function sameVerdict(a: ReviewVerdict, b: ReviewVerdict): boolean {
  return a.value === b.value && (a.text ?? '') === (b.text ?? '') && (a.author ?? '') === (b.author ?? '');
}

export interface VerdictMerge {
  /** The verdict after merging; undefined when neither side has one. */
  verdict?: ReviewVerdict;
  /** Which side the kept verdict came from. `same`: both sides say the same thing, and the existing one is kept. */
  kept: 'none' | 'existing' | 'incoming' | 'same';
  /** True when the two sides had different verdicts and one had to be dropped. */
  conflict: boolean;
  /** The verdict that was dropped, when `conflict`. */
  dropped?: ReviewVerdict;
  /** When `conflict`: what was found and which one was kept, in plain words. */
  note?: string;
}

/**
 * One verdict out of two. A trial has one verdict, so two different ones
 * cannot both be kept: the one given later (the newer `at`) wins, the
 * existing one on a tie, and the result says so. A missing verdict never
 * replaces one that is there.
 */
export function mergeVerdicts(existing: ReviewVerdict | null | undefined, incoming: ReviewVerdict | null | undefined): VerdictMerge {
  if (!existing && !incoming) return { kept: 'none', conflict: false };
  if (!incoming) return { verdict: existing as ReviewVerdict, kept: 'existing', conflict: false };
  if (!existing) return { verdict: incoming, kept: 'incoming', conflict: false };
  if (sameVerdict(existing, incoming)) return { verdict: existing, kept: 'same', conflict: false };
  const takeIncoming = Date.parse(incoming.at) > Date.parse(existing.at);
  const verdict = takeIncoming ? incoming : existing;
  const dropped = takeIncoming ? existing : incoming;
  return {
    verdict,
    kept: takeIncoming ? 'incoming' : 'existing',
    conflict: true,
    dropped,
    note: `Two different verdicts were found for this trial: "${existing.value}" and "${incoming.value}". The ${
      Date.parse(incoming.at) === Date.parse(existing.at) ? 'one already here' : 'newer one'
    }, "${verdict.value}", was kept.`,
  };
}

export interface NotesFileMerge {
  /** `existing` with the incoming notes added and the verdicts merged. Its job, trial and trial id are the existing file's. */
  file: NotesFile;
  notes: NotesMerge;
  verdict: VerdictMerge;
  /** True when the merged file differs from `existing` (a note was added, or the verdict changed). */
  changed: boolean;
}

/** Merge a whole notes file into another: notes as `mergeNotes`, verdicts as `mergeVerdicts`. */
export function mergeNotesFiles(existing: NotesFile, incoming: NotesFile): NotesFileMerge {
  const notes = mergeNotes(existing.notes, incoming.notes);
  const verdict = mergeVerdicts(existing.verdict, incoming.verdict);
  const file = buildNotesFile(existing.job, existing.trial, notes.notes, {
    trialId: existing.trialId ?? incoming.trialId,
    verdict: verdict.verdict,
  });
  return { file, notes, verdict, changed: notes.added > 0 || verdict.kept === 'incoming' };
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
