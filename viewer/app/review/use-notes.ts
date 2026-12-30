// Review build: a reviewer's notes on the steps of one trial. Ours.
//
// Notes are kept in this browser only (localStorage), one entry per job and
// trial; the server is read-only and nothing is written to disk. A trial
// folder may also carry a `review-notes.json`, which is shown read-only.
// Everything read back (from storage, from an imported file, from the trial
// folder) goes through the library's validation and is shown as plain text.

import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  NOTES_FILE_NAME,
  buildNotesFile,
  mergeNotes,
  notesByStep,
  notesTarget,
  parseNotesFile,
  sameNote,
  type NoteLabel,
  type ReviewNote,
} from "@review/analysis";

import { fetchTrialFile, fetchTrialFiles } from "~/lib/api";

import { did } from "./events";

/** How long a deleted note can be brought back. */
export const UNDO_MS = 7000;
/** An import file larger than this is refused before it is read. */
const IMPORT_LIMIT_BYTES = 5 * 1024 * 1024;
const AUTHOR_KEY = "review-notes:author";

export interface NotesTarget {
  jobName: string;
  trialName: string;
  step: string | null;
}

export interface ShownNote extends ReviewNote {
  /** `mine`: kept in this browser, can be changed. `shared`: from the trial folder, read-only. */
  origin: "mine" | "shared";
}

export interface NotesMessage {
  tone: "ok" | "problem";
  text: string;
}

export interface NotesState {
  /** False when there is no trial to attach notes to. */
  enabled: boolean;
  byStep: ReadonlyMap<number, ShownNote[]>;
  /** Every note shown: the trial folder's first, then this browser's. */
  all: ShownNote[];
  mineCount: number;
  sharedCount: number;
  /** Notes whose step this trial does not have. */
  strays: ShownNote[];
  add: (stepId: number, text: string, label: NoteLabel | undefined) => void;
  update: (id: string, text: string, label: NoteLabel | undefined) => void;
  remove: (id: string) => void;
  /** The note just deleted, while it can still be brought back. */
  undo: ReviewNote | null;
  undoRemove: () => void;
  exportFile: () => void;
  importFile: (file: File) => Promise<void>;
  /** Result of the last import or export, or a storage problem. */
  message: NotesMessage | null;
  clearMessage: () => void;
  /** Why the trial folder's notes file is not shown, or a caveat about it. */
  sharedNote: string | null;
  author: string;
  setAuthor: (author: string) => void;
}

function storageKey(target: NotesTarget): string {
  return `review-notes@1:${JSON.stringify([target.jobName, target.trialName])}`;
}

function readStored(key: string): { notes: ReviewNote[]; problem: string | null } {
  let text: string | null;
  try {
    text = window.localStorage.getItem(key);
  } catch {
    return { notes: [], problem: "This browser does not allow the tool to keep notes. Notes you add are lost when the page is closed unless you export them." };
  }
  if (text === null) return { notes: [], problem: null };
  const parsed = parseNotesFile(text);
  if (!parsed.ok) {
    return { notes: [], problem: `Notes saved earlier in this browser could not be read and are not shown (${parsed.error})` };
  }
  return { notes: parsed.file.notes, problem: null };
}

function writeStored(key: string, target: NotesTarget, notes: ReviewNote[]): string | null {
  try {
    const before = window.localStorage.getItem(key);
    // Saved notes that could not be read are set aside, not written over.
    if (before !== null && !parseNotesFile(before).ok) window.localStorage.setItem(`${key}:unreadable`, before);
    if (notes.length === 0) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(buildNotesFile(target.jobName, target.trialName, notes)));
    return null;
  } catch {
    return "Notes could not be saved in this browser (its storage is off or full). Export them to keep them.";
  }
}

function newId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `n-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function useNotes(target: NotesTarget | null, stepIds: readonly number[]): NotesState {
  const key = target ? storageKey(target) : null;
  const jobName = target?.jobName ?? "";
  const trialName = target?.trialName ?? "";
  const step = target?.step ?? null;

  const [mine, setMine] = useState<ReviewNote[]>([]);
  const [message, setMessage] = useState<NotesMessage | null>(null);
  const [undo, setUndo] = useState<ReviewNote | null>(null);
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Load this trial's notes, and follow changes made in another tab.
  useEffect(() => {
    setUndo(null);
    setMessage(null);
    if (!key) {
      setMine([]);
      return;
    }
    const load = () => {
      const stored = readStored(key);
      setMine(stored.notes);
      if (stored.problem) setMessage({ tone: "problem", text: stored.problem });
    };
    load();
    const onStorage = (event: StorageEvent) => {
      if (event.key === key) load();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [key]);

  useEffect(() => () => {
    if (undoTimer.current) clearTimeout(undoTimer.current);
  }, []);

  /** Apply a change to what is stored now (another tab may have written since this one last read). */
  const change = useCallback(
    (edit: (notes: ReviewNote[]) => ReviewNote[]) => {
      if (!key || !target) return;
      const next = edit(readStored(key).notes);
      const problem = writeStored(key, target, next);
      setMine(next);
      if (problem) setMessage({ tone: "problem", text: problem });
    },
    // `target` may be a new object on every render; the key names the same job and trial.
    [key],
  );

  // --- the trial folder's own notes file -------------------------------------
  const files = useQuery({
    queryKey: ["trial-files", jobName, trialName, step],
    queryFn: () => fetchTrialFiles(jobName, trialName, step),
    enabled: target !== null,
  });
  const hasShared = files.data?.some((file) => file.path === NOTES_FILE_NAME && !file.is_dir) ?? false;
  const sharedText = useQuery({
    queryKey: ["review-notes-shared", jobName, trialName, step],
    queryFn: () => fetchTrialFile(jobName, trialName, NOTES_FILE_NAME, step),
    enabled: target !== null && hasShared,
    staleTime: Infinity,
    retry: false,
  });
  const shared = useMemo<{ notes: ReviewNote[]; note: string | null }>(() => {
    if (!hasShared) return { notes: [], note: null };
    if (sharedText.isError) return { notes: [], note: `${NOTES_FILE_NAME} in the trial folder could not be loaded.` };
    if (sharedText.data === undefined) return { notes: [], note: null };
    const parsed = parseNotesFile(sharedText.data);
    if (!parsed.ok) return { notes: [], note: `${NOTES_FILE_NAME} in the trial folder is not shown. ${parsed.error}` };
    // Ids are made unique so each note can be told apart on screen.
    const notes = mergeNotes([], parsed.file.notes).notes;
    const where = notesTarget(parsed.file, jobName, trialName);
    return {
      notes,
      note:
        where === "other-trial"
          ? `${NOTES_FILE_NAME} in the trial folder says it was written for trial "${parsed.file.trial}" of job "${parsed.file.job}". Its notes are shown, but their steps may not be this trial's.`
          : null,
    };
  }, [hasShared, sharedText.data, sharedText.isError, jobName, trialName]);

  // A note of mine that the trial folder already holds is shown once, as the folder's.
  const all = useMemo<ShownNote[]>(
    () => [
      ...shared.notes.map((note): ShownNote => ({ ...note, origin: "shared" })),
      ...mine
        .filter((note) => !shared.notes.some((other) => sameNote(other, note)))
        .map((note): ShownNote => ({ ...note, origin: "mine" })),
    ],
    [shared.notes, mine],
  );
  const byStep = useMemo(() => notesByStep(all), [all]);
  const strays = useMemo(() => {
    const known = new Set(stepIds);
    return stepIds.length ? all.filter((note) => !known.has(note.stepId)) : [];
  }, [all, stepIds]);

  // --- author ------------------------------------------------------------------
  const [author, setAuthorState] = useState("");
  useEffect(() => {
    try {
      setAuthorState(window.localStorage.getItem(AUTHOR_KEY) ?? "");
    } catch {
      // No storage: the name lasts for this page only.
    }
  }, []);
  const setAuthor = useCallback((value: string) => {
    const name = value.slice(0, 200);
    setAuthorState(name);
    try {
      if (name.trim()) window.localStorage.setItem(AUTHOR_KEY, name);
      else window.localStorage.removeItem(AUTHOR_KEY);
    } catch {
      // Kept for this page only.
    }
  }, []);

  // --- changes -----------------------------------------------------------------
  const add = useCallback(
    (stepId: number, text: string, label: NoteLabel | undefined) => {
      const body = text.trim();
      if (!body && !label) return;
      const note: ReviewNote = { id: newId(), stepId, text: body, createdAt: new Date().toISOString() };
      if (label) note.label = label;
      if (author.trim()) note.author = author.trim();
      change((notes) => [...notes, note]);
      did("note-add", { stepId, label: label ?? null });
    },
    [author, change],
  );

  const update = useCallback(
    (id: string, text: string, label: NoteLabel | undefined) => {
      const body = text.trim();
      if (!body && !label) return;
      change((notes) =>
        notes.map((note) => {
          if (note.id !== id) return note;
          const next: ReviewNote = { ...note, text: body };
          if (label) next.label = label;
          else delete next.label;
          return next;
        }),
      );
    },
    [change],
  );

  const remove = useCallback(
    (id: string) => {
      let removed: ReviewNote | undefined;
      change((notes) => {
        removed = notes.find((note) => note.id === id);
        return notes.filter((note) => note.id !== id);
      });
      if (!removed) return;
      setUndo(removed);
      if (undoTimer.current) clearTimeout(undoTimer.current);
      undoTimer.current = setTimeout(() => setUndo(null), UNDO_MS);
    },
    [change],
  );

  const undoRemove = useCallback(() => {
    if (!undo) return;
    if (undoTimer.current) clearTimeout(undoTimer.current);
    const back = undo;
    setUndo(null);
    change((notes) => (notes.some((note) => note.id === back.id) ? notes : [...notes, back]));
  }, [undo, change]);

  // --- export and import -------------------------------------------------------
  const exportFile = useCallback(() => {
    if (!target) return;
    // The trial folder's notes and this browser's, as one file: replacing the
    // folder's file with the export loses nothing.
    // (Merging gives each note its own id in the file.)
    const notes = mergeNotes([], all.map(({ origin: _origin, ...note }) => note)).notes;
    const file = buildNotesFile(target.jobName, target.trialName, notes);
    const blob = new Blob([JSON.stringify(file, null, 2) + "\n"], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${target.trialName.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 120) || "trial"}.review-notes.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    setMessage({ tone: "ok", text: `Exported ${plural(notes.length, "note", "notes")} as ${link.download}.` });
    did("notes-export", { notes: notes.length });
  }, [target, all]);

  const importFile = useCallback(
    async (file: File) => {
      if (!target || !key) return;
      if (file.size > IMPORT_LIMIT_BYTES) {
        setMessage({ tone: "problem", text: `Nothing was imported: ${file.name} is larger than 5 MB, which no notes file should be.` });
        return;
      }
      let text: string;
      try {
        text = await file.text();
      } catch {
        setMessage({ tone: "problem", text: `Nothing was imported: ${file.name} could not be read.` });
        return;
      }
      const parsed = parseNotesFile(text);
      if (!parsed.ok) {
        setMessage({ tone: "problem", text: `Nothing was imported. ${parsed.error}` });
        return;
      }
      const where = notesTarget(parsed.file, target.jobName, target.trialName);
      if (where === "other-trial") {
        setMessage({
          tone: "problem",
          text: `Nothing was imported: this file holds notes for trial "${parsed.file.trial}" of job "${parsed.file.job}", not for this trial.`,
        });
        return;
      }
      // Merged against everything shown, so a note the trial folder already holds is not added again.
      const stored = readStored(key).notes;
      const merged = mergeNotes([...shared.notes, ...stored], parsed.file.notes);
      const added = merged.notes.slice(shared.notes.length + stored.length);
      if (added.length) change((notes) => [...notes, ...added]);
      const known = new Set(stepIds);
      const stray = stepIds.length ? added.filter((note) => !known.has(note.stepId)).length : 0;
      const parts = [
        added.length ? `Imported ${plural(added.length, "note", "notes")}.` : "No new notes in this file.",
        merged.alreadyThere ? `${plural(merged.alreadyThere, "note was", "notes were")} already here.` : "",
        merged.renamed ? `${plural(merged.renamed, "note", "notes")} shared an id with a different note and ${merged.renamed === 1 ? "was" : "were"} kept alongside it.` : "",
        stray ? `${plural(stray, "note points", "notes point")} at a step this trial does not have; ${stray === 1 ? "it is" : "they are"} listed below.` : "",
        where === "other-job" ? `The file was written for job "${parsed.file.job}".` : "",
      ];
      setMessage({ tone: "ok", text: parts.filter(Boolean).join(" ") });
    },
    [target, key, shared.notes, stepIds, change],
  );

  const clearMessage = useCallback(() => setMessage(null), []);

  return {
    enabled: target !== null,
    byStep,
    all,
    mineCount: all.length - shared.notes.length,
    sharedCount: shared.notes.length,
    strays,
    add,
    update,
    remove,
    undo,
    undoRemove,
    exportFile,
    importFile,
    message,
    clearMessage,
    sharedNote: shared.note,
    author,
    setAuthor,
  };
}
