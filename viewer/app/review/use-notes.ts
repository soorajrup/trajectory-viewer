// Review build: a reviewer's notes on the steps of one trial, and their verdict on it. Ours.
//
// Notes and the verdict are saved in the tool's notes folder on this computer
// when the tool has one, and in this browser (localStorage) when it has not
// (a shared page). The saving itself is in notes-session.ts. A trial folder
// may also carry a `review-notes.json`, which is shown read-only.
// Everything read back (from the notes folder, from storage, from an imported
// file, from the trial folder) goes through the library's validation and is
// shown as plain text.

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  NOTES_FILE_NAME,
  VERDICT_TEXT_LIMIT,
  buildNotesFile,
  mergeNotes,
  mergeVerdicts,
  notesByStep,
  notesTarget,
  parseNotesFile,
  sameNote,
  type NoteLabel,
  type ReviewNote,
  type ReviewVerdict,
  type VerdictValue,
} from "@review/analysis";

import { fetchTrialFile, fetchTrialFiles } from "~/lib/api";

import { did } from "./events";
import { acquireSession, releaseSession, type NotesSession, type SaveState, type SessionSnapshot } from "./notes-session";
import { NOTES_INDEX_KEY, browserNotesKey, useNotesHome, type NotesHome } from "./notes-store";

/** How long a deleted note can be brought back. */
export const UNDO_MS = 7000;
/** An import file larger than this is refused before it is read. */
const IMPORT_LIMIT_BYTES = 5 * 1024 * 1024;
const AUTHOR_KEY = "review-notes:author";

export interface NotesTarget {
  jobName: string;
  trialName: string;
  step: string | null;
  /** The trial's own id, when known: the notes folder keeps trials of the same name apart by it. */
  trialId?: string | null;
}

export interface ShownNote extends ReviewNote {
  /** `mine`: the reviewer's own, can be changed. `shared`: from the trial folder, read-only. */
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
  /** Result of the last import or export, or something to know about what was loaded. */
  message: NotesMessage | null;
  clearMessage: () => void;
  /** Why the trial folder's notes file is not shown, or a caveat about it. */
  sharedNote: string | null;
  author: string;
  setAuthor: (author: string) => void;
  /** The reviewer's verdict on the trial, or null when none was given. */
  verdict: ReviewVerdict | null;
  /** Give, change or (with null) take back the verdict. `text` is the one-line reason. */
  setVerdict: (value: VerdictValue | null, text?: string) => void;
  /** A verdict in the trial folder's notes file, shown read-only. */
  sharedVerdict: ReviewVerdict | null;
  /** Whether the notes and the verdict are saved. */
  save: SaveState;
  retrySave: () => void;
  /** Where they are kept; undefined while that is being asked. */
  home: NotesHome | undefined;
}

function newId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `n-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

const NOT_LOADED: SessionSnapshot = { loaded: false, notes: [], verdict: null, save: { status: "idle" }, notice: null };
const noSubscription = () => () => {};
const notLoaded = () => NOT_LOADED;

export function useNotes(target: NotesTarget | null, stepIds: readonly number[]): NotesState {
  const jobName = target?.jobName ?? "";
  const trialName = target?.trialName ?? "";
  const step = target?.step ?? null;
  const trialId = target?.trialId ?? null;
  const home = useNotesHome();
  const backend = home?.kind;
  const queryClient = useQueryClient();

  // The session of this trial: shared with whatever else on the page shows its notes.
  const [session, setSession] = useState<NotesSession | null>(null);
  useEffect(() => {
    if (target === null || !backend) {
      setSession(null);
      return;
    }
    const acquired = acquireSession({ jobName, trialName, trialId }, backend);
    // The review queue counts verdicts from the index of saved notes.
    acquired.onSaved = () => void queryClient.invalidateQueries({ queryKey: NOTES_INDEX_KEY });
    setSession(acquired);
    return () => releaseSession(acquired);
    // `target` may be a new object on every render; the names say which trial it is.
  }, [target === null, jobName, trialName, trialId, backend, queryClient]);

  const state = useSyncExternalStore(session?.subscribe ?? noSubscription, session?.getSnapshot ?? notLoaded, notLoaded);
  const mine = state.notes;

  const [ownMessage, setMessage] = useState<NotesMessage | null>(null);
  const [undo, setUndo] = useState<ReviewNote | null>(null);
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Another trial: nothing of the last one is left on screen.
  useEffect(() => {
    setUndo(null);
    setMessage(null);
  }, [session]);

  // Without a notes folder: follow changes made in another tab.
  useEffect(() => {
    if (!session || session.backend !== "browser") return;
    const key = browserNotesKey(jobName, trialName);
    const onStorage = (event: StorageEvent) => {
      if (event.key === key) session.reloadFromBrowser();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [session, jobName, trialName]);

  useEffect(() => () => {
    if (undoTimer.current) clearTimeout(undoTimer.current);
  }, []);

  const change = useCallback(
    (edit: (notes: ReviewNote[]) => ReviewNote[]) => {
      session?.edit((doc) => {
        const notes = edit(doc.notes);
        return notes === doc.notes ? doc : { ...doc, notes };
      });
    },
    [session],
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
  const shared = useMemo<{ notes: ReviewNote[]; note: string | null; verdict?: ReviewVerdict | null }>(() => {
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
      verdict: where === "other-trial" ? null : (parsed.file.verdict ?? null),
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
    const file = buildNotesFile(target.jobName, target.trialName, notes, { verdict: state.verdict });
    const blob = new Blob([JSON.stringify(file, null, 2) + "\n"], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${target.trialName.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 120) || "trial"}.review-notes.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    setMessage({
      tone: "ok",
      text: `Exported ${plural(notes.length, "note", "notes")}${state.verdict ? " and the verdict" : ""} as ${link.download}.`,
    });
    did("notes-export", { notes: notes.length });
  }, [target, all, state.verdict]);

  const importFile = useCallback(
    async (file: File) => {
      if (!target || !session) return;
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
      const stored = session.getSnapshot().notes;
      const merged = mergeNotes([...shared.notes, ...stored], parsed.file.notes);
      const added = merged.notes.slice(shared.notes.length + stored.length);
      // A trial has one verdict: the file's is taken when there is none here, or when it is the newer one.
      const verdict = mergeVerdicts(session.getSnapshot().verdict, parsed.file.verdict);
      if (added.length || verdict.kept === "incoming") {
        session.edit((doc) => ({
          notes: added.length ? [...doc.notes, ...added] : doc.notes,
          verdict: verdict.kept === "incoming" ? (verdict.verdict ?? null) : doc.verdict,
        }));
      }
      const known = new Set(stepIds);
      const stray = stepIds.length ? added.filter((note) => !known.has(note.stepId)).length : 0;
      const parts = [
        added.length ? `Imported ${plural(added.length, "note", "notes")}.` : "No new notes in this file.",
        merged.alreadyThere ? `${plural(merged.alreadyThere, "note was", "notes were")} already here.` : "",
        merged.renamed ? `${plural(merged.renamed, "note", "notes")} shared an id with a different note and ${merged.renamed === 1 ? "was" : "were"} kept alongside it.` : "",
        stray ? `${plural(stray, "note points", "notes point")} at a step this trial does not have; ${stray === 1 ? "it is" : "they are"} listed below.` : "",
        verdict.conflict ? (verdict.note ?? "") : verdict.kept === "incoming" ? `The file's verdict, "${verdict.verdict?.value}", was taken.` : "",
        where === "other-job" ? `The file was written for job "${parsed.file.job}".` : "",
      ];
      setMessage({ tone: "ok", text: parts.filter(Boolean).join(" ") });
    },
    [target, session, shared.notes, stepIds],
  );

  const clearMessage = useCallback(() => {
    setMessage(null);
    session?.clearNotice();
  }, [session]);

  const setVerdict = useCallback(
    (value: VerdictValue | null, text?: string) => {
      if (!session) return;
      let changed = false;
      session.edit((doc) => {
        changed = true;
        if (value === null) {
          if (doc.verdict === null) changed = false;
          return doc.verdict === null ? doc : { ...doc, verdict: null };
        }
        const verdict: ReviewVerdict = { value, at: new Date().toISOString() };
        const reason = (text ?? "").replace(/\s+/g, " ").trim().slice(0, VERDICT_TEXT_LIMIT);
        if (reason) verdict.text = reason;
        if (author.trim()) verdict.author = author.trim();
        const before = doc.verdict;
        // The same call and reason again is not a new verdict: its time stays.
        if (before && before.value === verdict.value && (before.text ?? "") === (verdict.text ?? "")) {
          changed = false;
          return doc;
        }
        return { ...doc, verdict };
      });
      if (changed) did("verdict-set", { value });
    },
    [session, author],
  );
  const retrySave = useCallback(() => session?.retry(), [session]);

  return {
    enabled: target !== null && session !== null,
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
    message: ownMessage ?? state.notice,
    clearMessage,
    sharedNote: shared.note,
    author,
    setAuthor,
    verdict: state.verdict,
    setVerdict,
    sharedVerdict: shared.verdict ?? null,
    save: state.save,
    retrySave,
    home,
  };
}
