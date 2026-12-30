// Review build: the guide's progress, and where it is kept. Ours.
//
// Which lessons are done, whether the first-use offer was answered, and the
// lesson the guide is at. On the local tool this is one small document in the
// notes folder (GET and PUT /review-api/prefs): browsers keep their own
// storage per port, and the tool starts on whichever port is free, so
// progress kept only in the browser would be gone at the next start. Where
// there is no notes folder (a share, or --no-notes-store) it is kept in this
// browser's storage instead.
//
// A save that does not go through is never silent: the store says "failed"
// with the reason, keeps the progress in memory, and can be asked again.

import { useSyncExternalStore } from "react";

import { API_BASE } from "~/lib/api";

import { NO_VERSION, VERSION_HEADER, type NotesHome } from "./notes-store";

export const PREFS_FORMAT = "review-prefs@1";
const BROWSER_KEY = "review-prefs@1";
const OPEN_KEY = "review-guide-open";
const REQUESTED_WITH = "trajectory-review";
const SAVE_DELAY_MS = 250;
const LESSON_ID = /^[a-z0-9-]{1,40}$/;

export type OfferAnswer = "taken" | "dismissed" | null;

export interface GuidePrefs {
  /** Ids of the lessons that are done. */
  done: Record<string, true>;
  /** What was answered to "New here? Take the tour"; null while it was not answered. */
  offer: OfferAnswer;
  /** The lesson the guide was last at. */
  at: string | null;
}

export type PrefsSave =
  | { status: "idle" }
  | { status: "saving" }
  | { status: "saved" }
  /** The last save did not go through; the progress is still on this page. */
  | { status: "failed"; reason: string }
  /** What was saved earlier could not be loaded; nothing is saved over it until the guide is started again. */
  | { status: "blocked"; reason: string };

export interface GuideState {
  /** False until what was saved earlier has been loaded (or has failed to load). */
  loaded: boolean;
  prefs: GuidePrefs;
  save: PrefsSave;
  /** Where progress is kept, once known. */
  home: "store" | "browser" | null;
  /** The panel is open. Kept for the tab's session, not saved. */
  open: boolean;
}

const EMPTY: GuidePrefs = { done: {}, offer: null, at: null };

/** A stored document, checked: anything that is not the expected shape is refused, never guessed at. */
export function readPrefs(value: unknown): GuidePrefs | null {
  if (!value || typeof value !== "object") return null;
  const document = value as { format?: unknown; guide?: unknown };
  if (document.format !== PREFS_FORMAT) return null;
  const guide = (document.guide ?? {}) as { done?: unknown; offer?: unknown; at?: unknown };
  if (typeof guide !== "object") return null;
  const done: Record<string, true> = {};
  if (guide.done !== undefined) {
    if (!guide.done || typeof guide.done !== "object" || Array.isArray(guide.done)) return null;
    for (const [lesson, value] of Object.entries(guide.done)) {
      if (!LESSON_ID.test(lesson) || value !== true) return null;
      done[lesson] = true;
    }
  }
  const offer = guide.offer === "taken" || guide.offer === "dismissed" ? guide.offer : guide.offer == null ? null : undefined;
  if (offer === undefined) return null;
  const at = typeof guide.at === "string" && LESSON_ID.test(guide.at) ? guide.at : guide.at == null ? null : undefined;
  if (at === undefined) return null;
  return { done, offer, at };
}

function toDocument(prefs: GuidePrefs) {
  return { format: PREFS_FORMAT, guide: { done: prefs.done, offer: prefs.offer, at: prefs.at } };
}

/** What another tab saved, joined with what this page has: a done lesson stays done, an answer stays answered. */
function join(stored: GuidePrefs, mine: GuidePrefs): GuidePrefs {
  return { done: { ...stored.done, ...mine.done }, offer: mine.offer ?? stored.offer, at: mine.at ?? stored.at };
}

function reasonOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

async function refusal(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body.error === "string" && body.error) return body.error;
  } catch {
    // No reason given.
  }
  return `the notes folder answered HTTP ${response.status}`;
}

interface Stored {
  /** Null when nothing was saved yet. */
  prefs: GuidePrefs | null;
  version: string;
}

function readStored(body: { document?: unknown; version?: unknown } | null): Stored {
  const version = typeof body?.version === "string" ? body.version : NO_VERSION;
  if (body?.document == null) return { prefs: null, version };
  const prefs = readPrefs(body.document);
  if (!prefs) throw new Error("the saved progress is not in a form this version reads");
  return { prefs, version };
}

async function loadStored(): Promise<Stored> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}/review-api/prefs`);
  } catch {
    throw new Error("the tool is not answering (is it still running?)");
  }
  if (!response.ok) {
    // An unreadable file comes with its version, so that "Start again" can write a new record in its place.
    const body = (await response.json().catch(() => null)) as { error?: unknown; version?: unknown } | null;
    const reason = typeof body?.error === "string" && body.error ? body.error : `the notes folder answered HTTP ${response.status}`;
    throw Object.assign(new Error(reason), { version: typeof body?.version === "string" ? body.version : undefined });
  }
  return readStored((await response.json()) as { document?: unknown; version?: unknown });
}

/** A save was refused because another tab saved first. It carries what is stored now. */
class SavedElsewhere extends Error {
  constructor(readonly stored: Stored) {
    super("the guide's progress was changed in another tab or window");
  }
}

/** Save the progress, made from `madeFrom`. Returns the new version; throws `SavedElsewhere` when the stored document has moved on. */
async function saveStored(prefs: GuidePrefs, madeFrom: string, keepalive = false): Promise<string> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}/review-api/prefs`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Requested-With": REQUESTED_WITH, [VERSION_HEADER]: madeFrom },
      body: JSON.stringify(toDocument(prefs)),
      keepalive,
    });
  } catch {
    throw new Error("the tool is not answering (is it still running?)");
  }
  if (response.status === 409) throw new SavedElsewhere(readStored((await response.json().catch(() => null)) as { document?: unknown; version?: unknown } | null));
  if (!response.ok) throw new Error(await refusal(response));
  const body = (await response.json().catch(() => null)) as { saved?: unknown; version?: unknown } | null;
  if (body?.saved !== true || typeof body.version !== "string") throw new Error("the notes folder did not confirm the save");
  return body.version;
}

function readSessionOpen(): boolean {
  try {
    return window.sessionStorage.getItem(OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

class GuideStore {
  private state: GuideState = { loaded: false, prefs: EMPTY, save: { status: "idle" }, home: null, open: false };
  private listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight = false;
  private dirty = false;
  private started = false;
  /** The next save writes this page's progress over what is stored, instead of joining the two. */
  private replace = false;
  /** The version of the stored document this page last saw. */
  private version: string = NO_VERSION;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getState = (): GuideState => this.state;

  private publish(change: Partial<GuideState>) {
    this.state = { ...this.state, ...change };
    for (const listener of [...this.listeners]) listener();
  }

  /** Load what was saved earlier, once it is known where progress is kept. Safe to call more than once. */
  start(home: NotesHome) {
    if (this.started) return;
    this.started = true;
    const kind = home.kind === "store" ? "store" : "browser";
    this.publish({ home: kind, open: readSessionOpen() });
    void this.load();
  }

  private async load() {
    if (this.state.home === "browser") {
      let prefs = EMPTY;
      try {
        const text = window.localStorage.getItem(BROWSER_KEY);
        if (text !== null) {
          const read = readPrefs(JSON.parse(text));
          if (read) prefs = read;
        }
      } catch {
        // No storage, or text that is not ours: start from nothing. A save says so if storage is off.
      }
      this.publish({ loaded: true, prefs: join(prefs, this.state.prefs) });
      return;
    }
    try {
      const stored = await loadStored();
      this.version = stored.version;
      const prefs = stored.prefs ? join(stored.prefs, this.state.prefs) : this.state.prefs;
      this.publish({ loaded: true, prefs });
      // Anything done in the moment before the load finished is saved now.
      if (this.dirty) this.schedule();
    } catch (cause) {
      const version = (cause as { version?: unknown } | null)?.version;
      if (typeof version === "string") this.version = version;
      this.publish({ loaded: true, save: { status: "blocked", reason: `the guide's saved progress could not be loaded: ${reasonOf(cause)}` } });
    }
  }

  /** Change the progress. The change shows at once and is saved soon after. */
  update(change: (prefs: GuidePrefs) => GuidePrefs) {
    const next = change(this.state.prefs);
    if (next === this.state.prefs) return;
    this.dirty = true;
    if (this.state.save.status === "blocked") {
      this.publish({ prefs: next });
      return;
    }
    this.publish({ prefs: next, save: { status: "saving" } });
    if (!this.state.loaded) return; // saved once the load has joined it with what was stored
    // The browser's storage is written at once; the notes folder a moment later, so a run of changes is one request.
    if (this.state.home === "browser") void this.saveNow();
    else this.schedule();
  }

  /** The page is going away: send what is still waiting, without waiting for an answer. */
  flush() {
    if (!this.timer || this.state.home !== "store" || this.state.save.status === "blocked") return;
    clearTimeout(this.timer);
    this.timer = null;
    void saveStored(this.state.prefs, this.version, true).catch(() => {
      // Nobody is left to tell. The next start shows what was saved before.
    });
  }

  private schedule() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.saveNow(), SAVE_DELAY_MS);
  }

  private async saveNow() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.state.save.status === "blocked" || !this.state.loaded) return;
    if (this.state.home === "browser") {
      try {
        window.localStorage.setItem(BROWSER_KEY, JSON.stringify(toDocument(this.state.prefs)));
        this.dirty = false;
        this.publish({ save: { status: "saved" } });
      } catch {
        this.publish({ save: { status: "failed", reason: "this browser's storage is off or full, so the guide's progress lasts only until this tab is closed" } });
      }
      return;
    }
    if (this.inFlight) {
      this.dirty = true;
      return;
    }
    this.inFlight = true;
    this.dirty = false;
    try {
      // A save names the version it was made from. If another tab saved first, the store refuses and
      // says what it holds: that is joined in (unless the guide is being started again) and the save repeated.
      for (let attempt = 0; ; attempt++) {
        try {
          this.version = await saveStored(this.state.prefs, this.version);
          break;
        } catch (cause) {
          if (!(cause instanceof SavedElsewhere) || attempt >= 4) throw cause;
          this.version = cause.stored.version;
          if (!this.replace && cause.stored.prefs) this.publish({ prefs: join(cause.stored.prefs, this.state.prefs) });
        }
      }
      this.replace = false;
      this.inFlight = false;
      if (this.dirty) void this.saveNow();
      else this.publish({ save: { status: "saved" } });
    } catch (cause) {
      this.inFlight = false;
      this.dirty = true;
      this.publish({ save: { status: "failed", reason: reasonOf(cause) } });
    }
  }

  /** Try again after a save that did not go through. */
  retry() {
    if (this.state.save.status === "failed") {
      this.publish({ save: { status: "saving" } });
      void this.saveNow();
    }
  }

  /** Start the guide again: nothing done, the offer answered. Also the way out of progress that could not be loaded. */
  restart() {
    this.dirty = true;
    // Written as it is, without joining what is stored: starting again means the earlier ticks go.
    this.replace = true;
    this.publish({ loaded: true, prefs: { done: {}, offer: "taken", at: null }, save: { status: "saving" } });
    void this.saveNow();
  }

  setOpen(open: boolean) {
    if (open === this.state.open) return;
    try {
      if (open) window.sessionStorage.setItem(OPEN_KEY, "1");
      else window.sessionStorage.removeItem(OPEN_KEY);
    } catch {
      // The panel then starts closed after a reload.
    }
    this.publish({ open });
  }
}

export const guideStore = new GuideStore();

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => guideStore.flush());
}

export function useGuideState(): GuideState {
  return useSyncExternalStore(guideStore.subscribe, guideStore.getState, guideStore.getState);
}
