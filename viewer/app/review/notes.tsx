// Review build: notes on steps, as shown on a step and in the review panel. Ours.
//
// Note text comes from the reviewer, from an imported file or from the trial
// folder. It is always rendered as plain text.

import { useRef, useState } from "react";
import { NOTE_LABELS, NOTE_TEXT_LIMIT, NOTES_FILE_NAME, type NoteLabel } from "@review/analysis";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import { Textarea } from "~/components/ui/textarea";
import { cn } from "~/lib/utils";

import { notesHomeText } from "./notes-store";
import type { NotesState, ShownNote } from "./use-notes";
import type { ReviewView } from "./use-review-view";

const LABEL_TONE: Record<NoteLabel, string> = {
  "root cause": "border-destructive/30 bg-destructive/10 text-destructive",
  "agent error": "border-warning/30 bg-warning/10 text-warning",
  "task problem": "border-warning/30 bg-warning/10 text-warning",
  "environment problem": "border-warning/30 bg-warning/10 text-warning",
  interesting: "border-success/30 bg-success/10 text-success",
};

function LabelChip({ label }: { label: NoteLabel }) {
  return (
    <span className={cn("shrink-0 rounded border px-1.5 font-mono text-xs", LABEL_TONE[label])} data-review-note-label={label}>
      {label}
    </span>
  );
}

function when(createdAt: string): string {
  const time = new Date(createdAt);
  if (Number.isNaN(time.getTime())) return "";
  return time.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function NoteForm({
  initialText = "",
  initialLabel,
  onSave,
  onCancel,
}: {
  initialText?: string;
  initialLabel?: NoteLabel;
  onSave: (text: string, label: NoteLabel | undefined) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState(initialText);
  const [label, setLabel] = useState<NoteLabel | undefined>(initialLabel);
  const canSave = text.trim().length > 0 || label !== undefined;
  const save = () => {
    if (canSave) onSave(text, label);
  };
  return (
    <div
      className="space-y-2 rounded-md border bg-background px-3 py-2.5"
      data-review-note-form
      // Escape anywhere in the form closes the form, and goes no further: on a
      // trial page the same key otherwise leaves for the job.
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        event.preventDefault();
        onCancel();
      }}
    >
      <Textarea
        autoFocus
        value={text}
        maxLength={NOTE_TEXT_LIMIT}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            save();
          }
        }}
        placeholder="What happened at this step?"
        aria-label="Note text"
        className="min-h-16 text-sm"
      />
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-xs text-muted-foreground">Label (optional):</span>
        {NOTE_LABELS.map((item) => (
          <button
            key={item}
            type="button"
            aria-pressed={label === item}
            onClick={() => setLabel(label === item ? undefined : item)}
            className={cn(
              "rounded border px-1.5 font-mono text-xs",
              label === item ? LABEL_TONE[item] : "text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
          >
            {item}
          </button>
        ))}
        <span className="ml-auto flex items-center gap-2">
          <Button type="button" variant="ghost" size="sm" className="h-7" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="button" size="sm" className="h-7" disabled={!canSave} onClick={save}>
            Save note
          </Button>
        </span>
      </div>
    </div>
  );
}

function NoteCard({ note, notes }: { note: ShownNote; notes: NotesState }) {
  const [editing, setEditing] = useState(false);
  const mine = note.origin === "mine";
  if (editing) {
    return (
      <NoteForm
        initialText={note.text}
        initialLabel={note.label}
        onCancel={() => setEditing(false)}
        onSave={(text, label) => {
          notes.update(note.id, text, label);
          setEditing(false);
        }}
      />
    );
  }
  const meta = [note.author, when(note.createdAt), mine ? null : "from the trial folder"].filter(Boolean).join(" · ");
  return (
    <div
      className="flex items-start gap-2 rounded-md border border-l-2 border-l-foreground/60 bg-muted/50 px-3 py-2 text-sm"
      data-review-note={note.origin}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          {note.label && <LabelChip label={note.label} />}
          {note.text && <span className="min-w-0 whitespace-pre-wrap break-words">{note.text}</span>}
        </div>
        {meta && <div className="mt-1 text-xs text-muted-foreground">{meta}</div>}
      </div>
      {mine && (
        <span className="flex shrink-0 items-center gap-1">
          <Button type="button" variant="ghost" size="sm" className="h-6 px-2 text-xs text-muted-foreground" onClick={() => setEditing(true)}>
            Edit
          </Button>
          <Button type="button" variant="ghost" size="sm" className="h-6 px-2 text-xs text-muted-foreground" onClick={() => notes.remove(note.id)}>
            Delete
          </Button>
        </span>
      )}
    </div>
  );
}

/**
 * A step's notes: the "Add note" control for the header row, and under the
 * header the notes themselves, the form, and the offer to undo a delete.
 *
 * Rendered inside the step's header row, which wraps; the block of notes
 * takes a full line of its own after everything else in that row.
 */
export function StepNotes({ stepId, view }: { stepId: number; view: ReviewView }) {
  const notes = view.notes;
  const [adding, setAdding] = useState(false);
  if (!notes.enabled) return null;
  const list = notes.byStep.get(stepId) ?? [];
  const undo = notes.undo?.stepId === stepId ? notes.undo : null;
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-6 px-2 text-xs text-muted-foreground"
        onClick={() => setAdding(true)}
        data-review-add-note
      >
        Add note
      </Button>
      {(list.length > 0 || adding || undo) && (
        <div className="order-last basis-full space-y-1.5" data-review-step-notes>
          {list.map((note) => (
            <NoteCard key={`${note.origin}:${note.id}`} note={note} notes={notes} />
          ))}
          {undo && (
            <div className="flex items-center gap-2 rounded-md border border-dashed px-3 py-1.5 text-sm text-muted-foreground" role="status" data-review-note-undo>
              Note deleted.
              <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={notes.undoRemove}>
                Undo
              </button>
            </div>
          )}
          {adding && (
            <NoteForm
              onCancel={() => setAdding(false)}
              onSave={(text, label) => {
                notes.add(stepId, text, label);
                setAdding(false);
              }}
            />
          )}
        </div>
      )}
    </>
  );
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** "Notes (N)" in the review panel: move between noted steps, export, import. */
export function NotesMenu({ view }: { view: ReviewView }) {
  const notes = view.notes;
  const fileRef = useRef<HTMLInputElement | null>(null);
  if (!notes.enabled) return null;
  const total = notes.all.length;
  const onSteps = view.notedStepIds.length;
  const placed = notes.all.filter((note) => !notes.strays.includes(note));
  return (
    <span className="flex items-center gap-1">
      <Popover onOpenChange={(open) => !open && notes.clearMessage()}>
        <PopoverTrigger asChild>
          <Button type="button" variant="secondary" size="sm" className="h-7" data-review-notes-menu={total}>
            Notes ({total})
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          className="w-[26rem] max-w-[calc(100vw-2rem)] space-y-3 text-sm"
          data-review-notes-panel
          // Escape closes this panel only; the trial page's own Escape (back to the job) must not also fire.
          onEscapeKeyDown={(event) => event.stopPropagation()}
        >
          <div>
            <div className="font-medium">Notes on this trial</div>
            <div className="text-muted-foreground">
              {total === 0
                ? 'No notes yet. Use "Add note" on any step.'
                : `${plural(total, "note", "notes")} on ${plural(onSteps, "step", "steps")}`}
              {notes.sharedCount > 0 ? ` · ${notes.sharedCount} from the trial folder` : ""}
            </div>
          </div>

          {placed.length > 0 && (
            <div className="max-h-56 space-y-0.5 overflow-auto">
              {[...placed]
                .sort((a, b) => view.notedStepIds.indexOf(a.stepId) - view.notedStepIds.indexOf(b.stepId))
                .map((note) => (
                  <button
                    key={`${note.origin}:${note.id}`}
                    type="button"
                    onClick={() => view.jump(note.stepId)}
                    className="flex w-full items-baseline gap-2 rounded px-2 py-1 text-left hover:bg-muted"
                    title={`Go to step ${note.stepId}`}
                  >
                    <span className="w-14 shrink-0 font-mono text-xs text-muted-foreground">step {note.stepId}</span>
                    {note.label && <LabelChip label={note.label} />}
                    <span className="min-w-0 flex-1 truncate">{note.text}</span>
                  </button>
                ))}
            </div>
          )}

          {notes.strays.length > 0 && (
            <div className="space-y-1 rounded-md border border-warning/30 bg-warning/10 px-2 py-1.5" data-review-stray-notes>
              <div className="text-xs">
                {plural(notes.strays.length, "note is", "notes are")} on a step this trial does not have:
              </div>
              {notes.strays.map((note) => (
                <div key={`${note.origin}:${note.id}`} className="flex items-baseline gap-2">
                  <span className="w-14 shrink-0 font-mono text-xs text-muted-foreground">step {note.stepId}</span>
                  {note.label && <LabelChip label={note.label} />}
                  <span className="min-w-0 flex-1 truncate">{note.text}</span>
                  {note.origin === "mine" && (
                    <button type="button" className="shrink-0 text-xs underline underline-offset-2" onClick={() => notes.remove(note.id)}>
                      Delete
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}

          <div className="flex items-center gap-2">
            <Button type="button" variant="secondary" size="sm" className="h-7" disabled={total === 0} onClick={notes.exportFile} data-review-notes-export>
              Export
            </Button>
            <Button type="button" variant="secondary" size="sm" className="h-7" onClick={() => fileRef.current?.click()} data-review-notes-import>
              Import
            </Button>
            <input
              ref={fileRef}
              type="file"
              accept="application/json,.json"
              className="hidden"
              aria-label="Notes file to import"
              onChange={(event) => {
                const file = event.target.files?.[0];
                // Cleared so that choosing the same file again is noticed.
                event.target.value = "";
                if (file) void notes.importFile(file);
              }}
            />
          </div>

          {notes.message && (
            <div
              role="status"
              className={cn(
                "rounded-md border px-2 py-1.5",
                notes.message.tone === "ok" ? "border-success/30 bg-success/10" : "border-warning/30 bg-warning/10",
              )}
              data-review-notes-message={notes.message.tone}
            >
              {notes.message.text}
            </div>
          )}
          {notes.undo && (
            <div className="flex items-center gap-2 text-muted-foreground" role="status">
              Note deleted.
              <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={notes.undoRemove}>
                Undo
              </button>
            </div>
          )}
          {notes.sharedNote && <div className="rounded-md border border-warning/30 bg-warning/10 px-2 py-1.5">{notes.sharedNote}</div>}

          <label className="flex items-center gap-2 text-muted-foreground">
            <span className="shrink-0">Your name on new notes and verdicts</span>
            <Input
              value={notes.author}
              onChange={(event) => notes.setAuthor(event.target.value)}
              placeholder="optional"
              className="h-7 text-sm"
              maxLength={200}
            />
          </label>

          <div className="text-xs text-muted-foreground">
            {notes.home?.kind === "store"
              ? "Your notes and verdict are saved on this computer, outside the trial folder, and are there the next time the tool starts. Export them to pass them on."
              : "Your notes and verdict are kept in this browser only, for this address. Export them to keep or pass them on."}{" "}
            A file named <span className="font-mono">{NOTES_FILE_NAME}</span> in the trial folder is shown to everyone who opens the trial;
            Import adds a file's notes to yours and never replaces one.
          </div>
        </PopoverContent>
      </Popover>
      {onSteps > 0 && (
        <>
          <Button type="button" variant="secondary" size="sm" className="h-7 px-2" onClick={() => view.nextNote(-1)} aria-label="Previous step with a note">
            ↑
          </Button>
          <Button type="button" variant="secondary" size="sm" className="h-7 px-2" onClick={() => view.nextNote(1)} aria-label="Next step with a note">
            ↓
          </Button>
        </>
      )}
    </span>
  );
}

/**
 * Whether the notes and the verdict are saved, and where they are kept. A
 * save that did not go through is said in so many words, with a way to try
 * again; what was not saved stays on the page meanwhile.
 */
export function SaveLine({ notes, className }: { notes: NotesState; className?: string }) {
  const { save } = notes;
  const where = notesHomeText(notes.home);
  if (save.status === "failed" || save.status === "blocked") {
    return (
      <div
        role="alert"
        className={cn("flex flex-wrap items-baseline gap-x-2 gap-y-1 rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1 text-sm", className)}
        data-review-notes-save={save.status}
      >
        <span>
          <span className="font-medium">Not saved:</span> {save.reason.replace(/[.\s]+$/, "")}.
          {save.status === "failed" ? " Your changes are still on this page." : " Nothing you add is saved until this is sorted out."}
        </span>
        <button type="button" className="shrink-0 underline underline-offset-2" onClick={notes.retrySave} data-review-notes-retry>
          Retry
        </button>
      </div>
    );
  }
  return (
    <div className={cn("truncate text-xs text-muted-foreground", className)} title={where} data-review-notes-save={save.status} data-review-notes-home={notes.home?.kind}>
      {save.status === "saving" ? "Saving…" : where}
    </div>
  );
}
