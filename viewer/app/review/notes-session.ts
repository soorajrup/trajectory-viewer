// Review build: one trial's notes and verdict while its page is open, and their saving. Ours.
//
// A session holds what the reviewer has on one trial in memory and saves it:
// to the tool's notes folder when there is one, else to this browser's
// storage. Saving is debounced, and never two saves at once for one trial.
// A save that fails is never silent: the session says "not saved" with the
// reason, keeps what was not saved in memory, and can be asked to try again.
//
// Everything read back (from the notes folder, from the browser's storage)
// goes through the library's validation before it is used.

import {
  buildNotesFile,
  mergeNotesFiles,
  parseNotesFile,
  validateNotesFile,
  type NotesFile,
  type ReviewNote,
  type ReviewVerdict,
} from "@review/analysis";

import { BROWSER_NOTES_EVENT, browserNotesKey, loadStoredNotes, saveStoredNotes } from "./notes-store";

/** How long after the last change a save to the notes folder starts. */
export const SAVE_DELAY_MS = 400;

export interface SessionTarget {
  jobName: string;
  trialName: string;
  trialId: string | null;
}

export type SaveState =
  /** Nothing to save. */
  | { status: "idle" }
  /** A change is waiting to be saved, or is being saved. */
  | { status: "saving" }
  | { status: "saved" }
  /** The last save did not go through; what was not saved is still in memory. */
  | { status: "failed"; reason: string }
  /** Saving is off because what was saved earlier could not be loaded; saving now would write over it. */
  | { status: "blocked"; reason: string };

export interface SessionSnapshot {
  /** False until what was saved earlier has been loaded (or has failed to load). */
  loaded: boolean;
  notes: ReviewNote[];
  verdict: ReviewVerdict | null;
  save: SaveState;
  /** Something the reviewer should know about what was loaded (notes moved from the browser, a verdict conflict). */
  notice: { tone: "ok" | "problem"; text: string } | null;
}

interface Doc {
  notes: ReviewNote[];
  verdict: ReviewVerdict | null;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function reasonOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function readBrowser(key: string): { file: NotesFile | null; problem: string | null; blocked: boolean } {
  let text: string | null;
  try {
    text = window.localStorage.getItem(key);
  } catch {
    return { file: null, problem: "this browser does not allow the tool to keep notes; export them to keep them", blocked: false };
  }
  if (text === null) return { file: null, problem: null, blocked: false };
  const parsed = parseNotesFile(text);
  if (!parsed.ok) return { file: null, problem: parsed.error, blocked: true };
  return { file: parsed.file, problem: null, blocked: false };
}

export class NotesSession {
  private doc: Doc = { notes: [], verdict: null };
  private snapshot: SessionSnapshot = { loaded: false, notes: [], verdict: null, save: { status: "idle" }, notice: null };
  private listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight = false;
  /** A change arrived that the save in flight does not hold. */
  private dirty = false;
  private started = false;
  /** Set once notes found in the browser have been merged in: removed there after the next save that goes through. */
  private browserCopyToRemove: string | null = null;
  /** Called after each save that went through. */
  onSaved: (() => void) | null = null;
  users = 0;

  constructor(
    readonly target: SessionTarget,
    readonly backend: "store" | "browser",
  ) {}

  private get browserKey(): string {
    return browserNotesKey(this.target.jobName, this.target.trialName);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): SessionSnapshot => this.snapshot;

  private publish(change: Partial<SessionSnapshot> = {}) {
    this.snapshot = { ...this.snapshot, ...change, notes: this.doc.notes, verdict: this.doc.verdict };
    for (const listener of [...this.listeners]) listener();
  }

  private file(): NotesFile {
    return buildNotesFile(this.target.jobName, this.target.trialName, this.doc.notes, {
      trialId: this.target.trialId,
      verdict: this.doc.verdict,
    });
  }

  /** Load what was saved earlier. Safe to call more than once. */
  start() {
    if (this.started) return;
    this.started = true;
    void this.load();
  }

  private async load() {
    if (this.backend === "browser") {
      this.loadFromBrowser();
      return;
    }
    const { jobName, trialName, trialId } = this.target;
    let stored: unknown;
    try {
      stored = await loadStoredNotes(jobName, trialName, trialId);
    } catch (cause) {
      this.publish({ loaded: true, save: { status: "blocked", reason: `what was saved earlier could not be loaded: ${reasonOf(cause)}` } });
      return;
    }
    let file = buildNotesFile(jobName, trialName, []);
    if (stored !== null) {
      const checked = validateNotesFile(stored);
      if (!checked.ok) {
        // The file is left as it is: nothing is saved over notes that could not be read.
        this.publish({
          loaded: true,
          save: { status: "blocked", reason: `the notes saved earlier for this trial could not be read and are not shown (${checked.error})` },
        });
        return;
      }
      file = checked.file;
    }

    // Anything added in the moment before the load finished is kept.
    let merged = mergeNotesFiles(file, this.file());
    let notice: SessionSnapshot["notice"] = merged.verdict.conflict ? { tone: "problem", text: merged.verdict.note ?? "" } : null;
    let needsSave = merged.changed;

    // Notes kept in this browser by an earlier version (or while the tool had
    // no notes folder) move into the folder, once.
    const local = readBrowser(this.browserKey);
    if (local.file && (local.file.notes.length > 0 || local.file.verdict)) {
      const moved = mergeNotesFiles(merged.file, local.file);
      this.browserCopyToRemove = this.browserKey;
      if (moved.changed) {
        needsSave = true;
        const parts = [
          moved.notes.added ? `${plural(moved.notes.added, "note", "notes")} kept in this browser ${moved.notes.added === 1 ? "was" : "were"} moved into the notes folder.` : "",
          moved.verdict.kept === "incoming" ? "The verdict kept in this browser was moved into the notes folder." : "",
          moved.verdict.conflict ? (moved.verdict.note ?? "") : "",
        ];
        notice = { tone: moved.verdict.conflict ? "problem" : "ok", text: parts.filter(Boolean).join(" ") };
      }
      merged = { ...moved, changed: needsSave };
    }

    this.doc = { notes: merged.file.notes, verdict: merged.file.verdict ?? null };
    this.publish({ loaded: true, notice, save: needsSave ? { status: "saving" } : { status: "idle" } });
    if (needsSave) this.saveNow();
    else this.removeBrowserCopy();
  }

  private loadFromBrowser() {
    const stored = readBrowser(this.browserKey);
    if (stored.blocked) {
      // Set aside, so that the first save does not destroy it.
      try {
        const text = window.localStorage.getItem(this.browserKey);
        if (text !== null) window.localStorage.setItem(`${this.browserKey}:unreadable`, text);
      } catch {
        // Nothing more can be done for it.
      }
      this.doc = { notes: [], verdict: null };
      this.publish({
        loaded: true,
        notice: { tone: "problem", text: `Notes saved earlier in this browser could not be read and are not shown (${stored.problem})` },
      });
      return;
    }
    if (stored.file) this.doc = { notes: stored.file.notes, verdict: stored.file.verdict ?? null };
    this.publish({ loaded: true, save: stored.problem ? { status: "failed", reason: stored.problem } : this.snapshot.save });
  }

  /** Another tab of this browser wrote this trial's notes (browser storage only). */
  reloadFromBrowser() {
    if (this.backend !== "browser" || !this.snapshot.loaded) return;
    const stored = readBrowser(this.browserKey);
    if (stored.blocked) return;
    this.doc = stored.file ? { notes: stored.file.notes, verdict: stored.file.verdict ?? null } : { notes: [], verdict: null };
    this.publish();
  }

  /** Change the notes or the verdict. The change shows at once and is saved soon after. */
  edit(change: (doc: Doc) => Doc) {
    const next = change(this.doc);
    if (next === this.doc) return;
    this.doc = next;
    if (this.snapshot.save.status === "blocked") {
      this.publish();
      return;
    }
    if (this.backend === "browser") {
      this.saveToBrowser();
      return;
    }
    this.dirty = true;
    this.publish({ save: { status: "saving" } });
    if (!this.snapshot.loaded) return; // saved once the load has merged it in
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.saveNow(), SAVE_DELAY_MS);
  }

  private saveToBrowser() {
    try {
      const empty = this.doc.notes.length === 0 && this.doc.verdict === null;
      if (empty) window.localStorage.removeItem(this.browserKey);
      else window.localStorage.setItem(this.browserKey, JSON.stringify(this.file()));
      this.publish({ save: { status: "saved" } });
      window.dispatchEvent(new Event(BROWSER_NOTES_EVENT));
      this.onSaved?.();
    } catch {
      this.publish({ save: { status: "failed", reason: "this browser's storage is off or full; export your notes to keep them" } });
    }
  }

  /** Save now what is in memory. One save at a time: a change made meanwhile is saved right after. */
  private saveNow(keepalive = false) {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.backend === "browser") {
      this.saveToBrowser();
      return;
    }
    if (this.snapshot.save.status === "blocked" || !this.snapshot.loaded) return;
    if (this.inFlight) {
      this.dirty = true;
      return;
    }
    this.inFlight = true;
    this.dirty = false;
    this.publish({ save: { status: "saving" } });
    const { jobName, trialName, trialId } = this.target;
    saveStoredNotes(jobName, trialName, trialId, this.file(), keepalive).then(
      () => {
        this.inFlight = false;
        this.removeBrowserCopy();
        this.onSaved?.();
        if (this.dirty) this.saveNow();
        else {
          this.publish({ save: { status: "saved" } });
          forgetIfUnused(this);
        }
      },
      (cause) => {
        this.inFlight = false;
        // What was not saved stays in memory; the next change or Retry tries again.
        this.dirty = true;
        this.publish({ save: { status: "failed", reason: reasonOf(cause) } });
      },
    );
  }

  private removeBrowserCopy() {
    if (!this.browserCopyToRemove) return;
    try {
      window.localStorage.removeItem(this.browserCopyToRemove);
    } catch {
      // It stays; it is merged again next time and adds nothing.
    }
    this.browserCopyToRemove = null;
  }

  /** Try again after a failed save, or after a failed load. */
  retry() {
    const { status } = this.snapshot.save;
    if (status === "blocked") {
      this.publish({ loaded: false, save: { status: "idle" }, notice: null });
      void this.load();
    } else if (status === "failed") {
      this.saveNow();
    }
  }

  /** Save at once what is still waiting (the page is being left). */
  flush(keepalive = false) {
    if (this.backend === "store" && (this.timer || (this.dirty && !this.inFlight && this.snapshot.save.status === "saving"))) {
      this.saveNow(keepalive);
    }
  }

  clearNotice() {
    if (this.snapshot.notice) this.publish({ notice: null });
  }
}

// One session per trial, shared by everything on the page that shows its notes.
const sessions = new Map<string, NotesSession>();

export function acquireSession(target: SessionTarget, backend: "store" | "browser"): NotesSession {
  const key = JSON.stringify([backend, target.jobName, target.trialName, target.trialId]);
  let session = sessions.get(key);
  if (!session) {
    session = new NotesSession(target, backend);
    sessions.set(key, session);
  }
  session.users += 1;
  session.start();
  return session;
}

/** Let go of a session nobody shows any more, unless it still holds something unsaved. */
function forgetIfUnused(session: NotesSession) {
  if (session.users > 0) return;
  // A session with unsaved changes stays, so coming back to the trial finds them and can retry.
  const status = session.getSnapshot().save.status;
  if (status === "failed" || status === "saving") return;
  for (const [key, held] of sessions) if (held === session) sessions.delete(key);
}

export function releaseSession(session: NotesSession) {
  session.users -= 1;
  if (session.users > 0) return;
  session.flush();
  // Kept a moment: a page that re-renders lets go and asks again in one breath.
  setTimeout(() => forgetIfUnused(session), 0);
}

/** Before the page goes away, save what is waiting. */
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => {
    for (const session of sessions.values()) session.flush(true);
  });
}
