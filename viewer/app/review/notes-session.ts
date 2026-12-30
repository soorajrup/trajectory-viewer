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
//
// One trial can be open in two tabs. Each tab holds its own copy, and a save
// writes the whole document, so a plain save would write over what the other
// tab saved. The notes folder therefore gives every document a version, and a
// save names the version it was made from. When the stored document has moved
// on, the save is refused and answered with what is stored now; this page
// merges that in (the library's merge: a note is never replaced or lost),
// saves again, and says that a merge happened. The same merge is done when a
// tab is looked at again.
//
// A change is never left waiting when the page goes away: a hidden tab saves
// at once, a closing page sends what is unsaved without waiting for the
// answer, and while something is unsaved the browser asks before leaving.

import {
  buildNotesFile,
  mergeNotesFiles,
  mergeVerdicts,
  parseNotesFile,
  sameNote,
  sameVerdict,
  validateNotesFile,
  type NotesFile,
  type ReviewNote,
  type ReviewVerdict,
} from "@review/analysis";

import { BROWSER_NOTES_EVENT, NO_VERSION, StoredElsewhere, browserNotesKey, loadStoredNotes, saveStoredNotes, versionOf } from "./notes-store";

/** How long after the last change a save to the notes folder starts. */
export const SAVE_DELAY_MS = 400;

/**
 * A request sent while the page is closing has to be marked "keepalive", and
 * browsers refuse such a request when its body is over 64 KiB. A document
 * larger than this (with room to spare) is therefore saved the moment it is
 * changed, without the usual short wait, so that nothing is left to send at
 * the last moment.
 */
export const KEEPALIVE_LIMIT_BYTES = 60 * 1024;

/** How often a save is tried again after being refused because another tab saved first. */
const MERGE_ATTEMPTS = 5;

function bytesOf(text: string): number {
  return new Blob([text]).size;
}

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

const sameVerdictOrNone = (a: ReviewVerdict | null, b: ReviewVerdict | null): boolean => (a === null || b === null ? a === b : sameVerdict(a, b));

export interface TakenIn {
  doc: Doc;
  /** Notes the other side added or changed that are now here too. */
  added: number;
  /** Notes the other side deleted (or changed) that were unchanged here, and are now gone here too. */
  removed: number;
  /** What happened to the verdict: untouched, taken from the other side, or two different ones (the note says which was kept). */
  verdict: "mine" | "theirs" | "conflict";
  verdictNote?: string;
  /** True when `doc` differs from what this side had. */
  changed: boolean;
}

/**
 * What this page has (`mine`), joined with what is stored now (`stored`),
 * given what was stored when this page last looked (`base`).
 *
 * What the other side did since then is the difference between `base` and
 * `stored`: notes it added or changed are added here with the library's
 * merge, which never replaces or drops a note; a note it deleted is deleted
 * here only if this side had left it as it was. A verdict changed on one side
 * only is that side's; changed on both, the library picks the newer one and
 * says so.
 */
export function takeInStored(base: Doc, stored: Doc, mine: Doc): TakenIn {
  const baseById = new Map(base.notes.map((note) => [note.id, note]));
  const storedById = new Map(stored.notes.map((note) => [note.id, note]));
  const unchangedThere = (note: ReviewNote): boolean => {
    const there = storedById.get(note.id);
    return there !== undefined && sameNote(there, note);
  };
  // Added or changed on the other side since this page last looked.
  const incoming = stored.notes.filter((note) => {
    const before = baseById.get(note.id);
    return before === undefined || !sameNote(before, note);
  });
  // Deleted or changed on the other side, and left alone here: this side follows.
  const kept = mine.notes.filter((note) => {
    const before = baseById.get(note.id);
    if (before === undefined || !sameNote(before, note)) return true; // written or changed here
    return unchangedThere(before);
  });
  const removed = mine.notes.length - kept.length;

  let verdict: TakenIn["verdict"] = "mine";
  let verdictNote: string | undefined;
  let mineVerdict = mine.verdict;
  let incomingVerdict: ReviewVerdict | null = null;
  if (!sameVerdictOrNone(stored.verdict, base.verdict)) {
    if (sameVerdictOrNone(mine.verdict, base.verdict)) {
      // Changed there, untouched here.
      mineVerdict = stored.verdict;
      verdict = sameVerdictOrNone(mine.verdict, stored.verdict) ? "mine" : "theirs";
    } else if (stored.verdict !== null && mine.verdict !== null && !sameVerdict(stored.verdict, mine.verdict)) {
      incomingVerdict = stored.verdict;
      const call = mergeVerdicts(mine.verdict, stored.verdict);
      verdict = "conflict";
      verdictNote = call.note;
    }
  }

  const merged = mergeNotesFiles(
    buildNotesFile("", "", kept, { verdict: mineVerdict }),
    buildNotesFile("", "", incoming, { verdict: incomingVerdict }),
  );
  const doc: Doc = { notes: merged.file.notes, verdict: merged.file.verdict ?? null };
  const added = merged.notes.added;
  return { doc, added, removed, verdict, verdictNote, changed: added > 0 || removed > 0 || verdict !== "mine" };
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
  /** What the notes folder held for this trial when this page last read or wrote it, and that document's version. */
  private base: Doc = { notes: [], verdict: null };
  private version: string = NO_VERSION;
  /** While a save is on its way: the version the stored document will have once it lands. */
  private versionOnItsWay: string | null = null;
  /** The size of the document as last sent or loaded. */
  private bodyBytes = 0;
  private snapshot: SessionSnapshot = { loaded: false, notes: [], verdict: null, save: { status: "idle" }, notice: null };
  private listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight = false;
  /** What is stored is being read again, to take in another tab's changes. */
  private pulling = false;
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
      const loaded = await loadStoredNotes(jobName, trialName, trialId);
      stored = loaded.document;
      this.version = loaded.version;
      this.bodyBytes = stored === null ? 0 : bytesOf(JSON.stringify(stored));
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
    this.base = { notes: file.notes, verdict: file.verdict ?? null };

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
    // A document too large to be sent while the page closes is not left waiting at all.
    if (this.bodyBytes > KEEPALIVE_LIMIT_BYTES) {
      this.timer = null;
      this.saveNow();
      return;
    }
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
  private saveNow() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.backend === "browser") {
      this.saveToBrowser();
      return;
    }
    if (this.snapshot.save.status === "blocked" || !this.snapshot.loaded) return;
    // One request at a time: a save that finds one under way is made right after it.
    if (this.inFlight || this.pulling) {
      this.dirty = true;
      return;
    }
    this.inFlight = true;
    this.dirty = false;
    this.publish({ save: { status: "saving" } });
    this.send().then(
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

  /** The document as it is sent and stored: readable in an editor. */
  private body(): string {
    return JSON.stringify(this.file(), null, 1);
  }

  /**
   * Write the document, made from the version this page last saw. If another
   * tab saved in between, the store refuses and says what it holds now: that
   * is merged in, and the write is tried again from there.
   */
  private async send(): Promise<void> {
    const { jobName, trialName, trialId } = this.target;
    for (let attempt = 0; attempt < MERGE_ATTEMPTS; attempt++) {
      const sent = this.doc;
      const body = this.body();
      this.bodyBytes = bytesOf(body);
      this.versionOnItsWay = await versionOf(body);
      try {
        this.version = await saveStoredNotes(jobName, trialName, trialId, body, [this.version]);
        this.base = sent;
        this.versionOnItsWay = null;
        return;
      } catch (cause) {
        this.versionOnItsWay = null;
        if (!(cause instanceof StoredElsewhere)) throw cause;
        this.takeIn(cause.document, cause.version);
      }
    }
    throw new Error("the notes for this trial kept changing in another tab or window; they were merged here but not saved yet");
  }

  /**
   * Take in what another tab or window saved for this trial: `stored` is the
   * document the notes folder holds now. Throws when it cannot be read, so
   * that nothing is written over it.
   */
  private takeIn(stored: unknown, version: string) {
    let there: Doc = { notes: [], verdict: null };
    if (stored !== null) {
      const checked = validateNotesFile(stored);
      if (!checked.ok) {
        throw new Error(`the notes saved for this trial can no longer be read (${checked.error}), and nothing was written over them`);
      }
      there = { notes: checked.file.notes, verdict: checked.file.verdict ?? null };
    }
    const taken = takeInStored(this.base, there, this.doc);
    this.base = there;
    this.version = version;
    if (!taken.changed) return;
    this.doc = taken.doc;
    const parts = [
      taken.added ? `${plural(taken.added, "note", "notes")} added` : "",
      taken.removed ? `${plural(taken.removed, "note", "notes")} removed` : "",
      taken.verdict === "theirs" ? (taken.doc.verdict ? `the verdict is now "${taken.doc.verdict.value}"` : "the verdict was cleared") : "",
    ].filter(Boolean);
    const text = `This trial is also open in another tab or window. What was saved there was merged in${parts.length ? `: ${parts.join(", ")}` : ""}.${
      taken.verdictNote ? ` ${taken.verdictNote}` : ""
    }`;
    this.publish({ notice: { tone: taken.verdict === "conflict" ? "problem" : "ok", text } });
  }

  /** The tab is being looked at again: show what another tab saved meanwhile. A change waiting here is saved after it. */
  refresh() {
    if (this.backend !== "store" || !this.snapshot.loaded || this.inFlight || this.pulling) return;
    if (this.snapshot.save.status === "blocked" || this.snapshot.save.status === "failed") return;
    const { jobName, trialName, trialId } = this.target;
    this.pulling = true;
    loadStoredNotes(jobName, trialName, trialId)
      .then((loaded) => {
        if (loaded.version !== this.version) this.takeIn(loaded.document, loaded.version);
      })
      // Not said here: the next save is answered with what is stored, and says what is wrong if something is.
      .catch(() => undefined)
      .then(() => {
        this.pulling = false;
        if (this.dirty) this.saveNow();
      });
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

  /** True while something the reviewer did is not on disk yet (or could not be put there). */
  hasUnsaved(): boolean {
    if (this.backend !== "store" || !this.snapshot.loaded || this.snapshot.save.status === "blocked") return false;
    return this.timer !== null || this.dirty || this.inFlight || this.snapshot.save.status === "failed";
  }

  /**
   * Do not leave a change waiting. `leaving: false`: the page stays alive (its
   * tab was hidden, or the reviewer moved to another page of the app), so an
   * ordinary save is started now instead of after the usual wait.
   * `leaving: true`: the page is going away and nothing can be waited for, so
   * what is unsaved is sent at once. That includes a change made while an
   * earlier save was still on its way: the request names both versions the
   * stored document can be at (before that save and after it), so it goes
   * through whichever lands first.
   */
  flush(leaving = false) {
    if (!this.hasUnsaved()) return;
    if (!leaving) {
      if (this.timer || (this.dirty && !this.inFlight)) this.saveNow();
      return;
    }
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const { jobName, trialName, trialId } = this.target;
    const body = this.body();
    const madeFrom = this.versionOnItsWay ? [this.version, this.versionOnItsWay] : [this.version];
    // "keepalive" lets the request outlive the page; a body over the limit would be refused with it, and is sent without.
    void saveStoredNotes(jobName, trialName, trialId, body, madeFrom, bytesOf(body) <= KEEPALIVE_LIMIT_BYTES).catch(() => {
      // Nobody is left to tell. The browser asked before leaving while this was unsaved.
    });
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

/**
 * Nothing is left waiting when the page stops being looked at: a hidden tab
 * saves at once, a page that is going away sends what is unsaved, and the
 * browser asks before leaving while something is unsaved. When the tab is
 * looked at again, what another tab saved meanwhile is taken in.
 */
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => {
    for (const session of sessions.values()) session.flush(true);
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") for (const session of sessions.values()) session.flush(false);
  });
  window.addEventListener("beforeunload", (event) => {
    // Asked only while a change is not saved; a page with nothing unsaved closes without a question.
    if (![...sessions.values()].some((session) => session.hasUnsaved())) return;
    event.preventDefault();
    event.returnValue = "";
  });
  const lookedAtAgain = () => {
    if (document.visibilityState !== "visible") return;
    for (const session of sessions.values()) if (session.users > 0) session.refresh();
  };
  window.addEventListener("focus", lookedAtAgain);
  document.addEventListener("visibilitychange", lookedAtAgain);
}
