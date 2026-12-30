// Review build: where a reviewer's notes and verdicts are kept. Ours.
//
// The local tool has a notes store: one file per trial in a folder on this
// computer, reached through /review-api/. A share server has none, and there
// notes stay in this browser (localStorage). This file asks which it is and
// talks to the store; use-notes.ts decides what to save.

import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { parseNotesFile, validateNotesFile, type ReviewVerdict } from "@review/analysis";

import { API_BASE } from "~/lib/api";

/** The header the store asks for on a save; a plain form on another site cannot send it. */
const REQUESTED_WITH = "trajectory-review";
/** The store names a trial's file with the trial's own id when the id is made of these characters only. */
const TRIAL_ID = /^[A-Za-z0-9-]{1,64}$/;

export type NotesHome =
  /** Saved on this computer, in `dir`. `demoJob` names the demo job when the tool was started with --demo. */
  | { kind: "store"; dir: string | null; demoJob?: string | null }
  /** Kept in this browser. `why` is set when a store was expected and could not be asked. */
  | { kind: "browser"; why?: string; demoJob?: string | null };

async function fetchNotesHome(): Promise<NotesHome> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}/review-api/info`);
  } catch {
    return { kind: "browser", why: "the tool's notes folder could not be reached" };
  }
  // A share server has no such address: it answers "not found", or with the app's own page.
  if (response.status === 404) return { kind: "browser" };
  if (!response.ok) return { kind: "browser", why: `the tool's notes folder could not be reached (HTTP ${response.status})` };
  if (!(response.headers.get("content-type") ?? "").includes("json")) return { kind: "browser" };
  try {
    const info = (await response.json()) as { notesStore?: unknown; notesDir?: unknown; demoJob?: unknown };
    const demoJob = typeof info.demoJob === "string" && info.demoJob ? info.demoJob : null;
    if (info.notesStore === true) return { kind: "store", dir: typeof info.notesDir === "string" ? info.notesDir : null, demoJob };
    return { kind: "browser", demoJob };
  } catch {
    // Not the answer of a notes store.
  }
  return { kind: "browser" };
}

/** Where notes are kept; undefined while that is being asked. Asked once per page load. */
export function useNotesHome(): NotesHome | undefined {
  return useQuery({ queryKey: ["review-notes-home"], queryFn: fetchNotesHome, staleTime: Infinity, gcTime: Infinity, retry: false }).data;
}

/** One line saying where notes are kept. */
export function notesHomeText(home: NotesHome | undefined): string {
  if (!home) return "";
  if (home.kind === "store") return home.dir ? `Saved on this computer in ${home.dir}` : "Saved on this computer";
  return home.why ? `Kept in this browser only (${home.why})` : "Kept in this browser only";
}

function notesUrl(job: string, trial: string, trialId: string | null): string {
  const id = trialId !== null && TRIAL_ID.test(trialId) ? `?id=${encodeURIComponent(trialId)}` : "";
  return `${API_BASE}/review-api/notes/${encodeURIComponent(job)}/${encodeURIComponent(trial)}${id}`;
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

/** The version of a document that was never saved. */
export const NO_VERSION = "none";
/** The header a save names its version(s) in. */
export const VERSION_HEADER = "X-Review-Version";

/**
 * A save was refused because the stored document has changed since this page
 * loaded it (the trial is open in another tab or window). It carries what is
 * stored now, so the page can merge and save again.
 */
export class StoredElsewhere extends Error {
  constructor(
    readonly document: unknown,
    readonly version: string,
  ) {
    super("the notes were changed in another tab or window");
  }
}

/**
 * The version a document will have once saved: a hash of the bytes sent,
 * which the store keeps as they are. Null where the browser cannot hash.
 */
export async function versionOf(body: string): Promise<string | null> {
  try {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    return null;
  }
}

/** The saved document of one trial as it was stored (not yet checked; null when there is none), and its version. */
export async function loadStoredNotes(job: string, trial: string, trialId: string | null): Promise<{ document: unknown; version: string }> {
  let response: Response;
  try {
    response = await fetch(notesUrl(job, trial, trialId));
  } catch {
    throw new Error("the tool is not answering (is it still running?)");
  }
  if (!response.ok) throw new Error(await refusal(response));
  const body = (await response.json()) as { document?: unknown; version?: unknown };
  return { document: body.document ?? null, version: typeof body.version === "string" ? body.version : NO_VERSION };
}

/**
 * Save the whole document of one trial, made from one of `madeFrom` (the
 * versions the stored document may be at). Returns the new version. Throws
 * `StoredElsewhere` when the stored document is at none of them, and an Error
 * with the reason when it was not saved for any other cause.
 */
export async function saveStoredNotes(
  job: string,
  trial: string,
  trialId: string | null,
  body: string,
  madeFrom: readonly string[],
  keepalive = false,
): Promise<string> {
  let response: Response;
  try {
    response = await fetch(notesUrl(job, trial, trialId), {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Requested-With": REQUESTED_WITH, [VERSION_HEADER]: madeFrom.join(", ") },
      body,
      keepalive,
    });
  } catch {
    throw new Error("the tool is not answering (is it still running?)");
  }
  if (response.status === 409) {
    const there = (await response.json().catch(() => null)) as { document?: unknown; version?: unknown } | null;
    if (typeof there?.version === "string") throw new StoredElsewhere(there.document ?? null, there.version);
  }
  if (!response.ok) throw new Error(await refusal(response));
  const answer = (await response.json().catch(() => null)) as { saved?: unknown; version?: unknown; error?: unknown } | null;
  if (answer?.saved !== true || typeof answer.version !== "string") {
    throw new Error(typeof answer?.error === "string" ? answer.error : "the notes folder did not confirm the save");
  }
  return answer.version;
}

// --- the browser's own storage ---------------------------------------------------

export function browserNotesKey(job: string, trial: string): string {
  return `review-notes@1:${JSON.stringify([job, trial])}`;
}

/** Sent in this tab after notes were written to the browser's storage (the `storage` event reaches other tabs only). */
export const BROWSER_NOTES_EVENT = "review:notes-written";

// --- the index: which trials have notes or a verdict ---------------------------------

export interface NotesIndexEntry {
  /** How many notes the reviewer has on the trial. */
  notes: number;
  verdict: ReviewVerdict | null;
}

interface StoredIndexItem {
  job: string;
  trial: string;
  trialId: string | null;
  notes: number;
  verdict: ReviewVerdict | null;
}

async function fetchNotesIndex(): Promise<StoredIndexItem[]> {
  const response = await fetch(`${API_BASE}/review-api/notes`);
  if (!response.ok) throw new Error(await refusal(response));
  const body = (await response.json()) as { items?: unknown };
  const items: StoredIndexItem[] = [];
  for (const item of Array.isArray(body.items) ? body.items : []) {
    if (!item || typeof item !== "object") continue;
    const { job, trial, trialId, notes, verdict } = item as Record<string, unknown>;
    if (typeof job !== "string" || typeof trial !== "string") continue;
    // A verdict is shown only if it passes the same checks as one in a notes file.
    const checked = verdict ? validateNotesFile({ format: "review-notes@1", job, trial, notes: [], verdict }) : null;
    items.push({
      job,
      trial,
      trialId: typeof trialId === "string" && trialId ? trialId : null,
      notes: typeof notes === "number" && Number.isFinite(notes) ? notes : 0,
      verdict: checked?.ok ? (checked.file.verdict ?? null) : null,
    });
  }
  return items;
}

export const NOTES_INDEX_KEY = ["review-notes-index"] as const;

export interface NotesIndex {
  /**
   * `ready`: `lookup` answers for every trial. `loading`: not known yet.
   * `failed`: could not be read; `problem` says why.
   */
  status: "loading" | "ready" | "failed";
  problem?: string;
  home: NotesHome | undefined;
  /** What the reviewer has on a trial: an entry (possibly with nothing in it), or undefined when not known. */
  lookup: (job: string, trial: string, trialId: string | null) => NotesIndexEntry | undefined;
}

const NOTHING: NotesIndexEntry = { notes: 0, verdict: null };

/** Which trials the reviewer has notes or a verdict on, from the notes folder or, without one, from this browser. */
export function useNotesIndex(): NotesIndex {
  const home = useNotesHome();
  const stored = useQuery({
    queryKey: NOTES_INDEX_KEY,
    queryFn: fetchNotesIndex,
    enabled: home?.kind === "store",
    retry: false,
  });

  // Without a store the browser's storage is read as it is asked; this counts its changes.
  const [written, setWritten] = useState(0);
  useEffect(() => {
    if (home?.kind !== "browser") return;
    const bump = () => setWritten((n) => n + 1);
    window.addEventListener("storage", bump);
    window.addEventListener(BROWSER_NOTES_EVENT, bump);
    return () => {
      window.removeEventListener("storage", bump);
      window.removeEventListener(BROWSER_NOTES_EVENT, bump);
    };
  }, [home?.kind]);

  return useMemo<NotesIndex>(() => {
    if (!home) return { status: "loading", home, lookup: () => undefined };
    if (home.kind === "browser") {
      const seen = new Map<string, NotesIndexEntry | undefined>();
      return {
        status: "ready",
        home,
        lookup: (job, trial) => {
          const key = browserNotesKey(job, trial);
          if (seen.has(key)) return seen.get(key);
          let entry: NotesIndexEntry | undefined;
          try {
            const text = window.localStorage.getItem(key);
            if (text === null) entry = NOTHING;
            else {
              const parsed = parseNotesFile(text);
              // Saved notes that cannot be read are "not known", never "none".
              entry = parsed.ok ? { notes: parsed.file.notes.length, verdict: parsed.file.verdict ?? null } : undefined;
            }
          } catch {
            entry = undefined;
          }
          seen.set(key, entry);
          return entry;
        },
      };
    }
    if (stored.isError) {
      return {
        status: "failed",
        problem: stored.error instanceof Error ? stored.error.message : String(stored.error),
        home,
        lookup: () => undefined,
      };
    }
    if (!stored.data) return { status: "loading", home, lookup: () => undefined };
    const byName = new Map<string, StoredIndexItem[]>();
    for (const item of stored.data) {
      const key = JSON.stringify([item.job, item.trial]);
      const list = byName.get(key);
      if (list) list.push(item);
      else byName.set(key, [item]);
    }
    return {
      status: "ready",
      home,
      lookup: (job, trial, trialId) => {
        const list = byName.get(JSON.stringify([job, trial]));
        if (!list) return NOTHING;
        // The store names a file by the first characters of the trial's id, so ids are compared by prefix.
        const mine =
          list.find((item) => trialId !== null && item.trialId !== null && (trialId.startsWith(item.trialId) || item.trialId.startsWith(trialId))) ??
          list.find((item) => item.trialId === null || trialId === null);
        return mine ? { notes: mine.notes, verdict: mine.verdict } : NOTHING;
      },
    };
    // `written` stands for the browser's storage.
  }, [home, stored.data, stored.isError, stored.error, written]);
}
