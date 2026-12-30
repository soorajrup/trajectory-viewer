// Review build: the Guide: one control in the navbar, a first-use offer, and a panel of lessons. Ours.
//
// The panel teaches by doing. It sits beside the page (never over it, never
// blocking it), names one action at a time, links to the page where that
// action is taken, and ticks a lesson by itself when the page reports the
// action through a `review:did` event. Nothing advances by itself: the person
// moves on when they choose.
//
// Keys: `g` opens the guide (or moves to it), `?` opens the help page.
// Everything here is reachable by keyboard, and a ticked lesson is announced
// to a screen reader.

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { Link, useNavigate } from "react-router";

import { cn } from "~/lib/utils";

import { CommandLine } from "./clipboard";
import { REVIEW_DID_EVENT, type ReviewDidDetail } from "./events";
import { DEMO_COMMAND, ON_SHARE, lessonsFor, useGuideContext, type GuideContext, type Lesson, type LessonPlan } from "./guide-lessons";
import { guideStore, useGuideState, type GuideState } from "./guide-store";
import { helpTo } from "./help-link";
import { useNotesHome } from "./notes-store";

const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring";
const BUTTON = cn("inline-flex h-7 items-center justify-center gap-1 rounded-md border px-2.5 text-sm hover:bg-muted", FOCUS);
const PRIMARY = cn("inline-flex h-7 items-center justify-center gap-1 rounded-md bg-primary px-2.5 text-sm text-primary-foreground hover:bg-primary/90", FOCUS);
const TEXT_LINK = cn("rounded-sm underline underline-offset-2 hover:text-foreground", FOCUS);

/**
 * Where the panel sits, and the room the page gives it. Wide window: a column
 * on the right. Narrow window: a band along the bottom, beside the sidebar
 * (its left edge is measured, see GuidePanel). Either way the page is made
 * smaller by the panel's size, so the panel covers nothing; the bar at the
 * bottom of a trial page moves up with it.
 */
const LAYOUT = `
:root { --review-guide-w: 24rem; --review-guide-h: min(42vh, 21rem); }
[data-review-guide] { position: fixed; z-index: 40; display: grid; }
[data-review-guide-lesson], [data-review-guide-list] { min-width: 0; min-height: 0; overflow-y: auto; }
@media (min-width: 1180px) {
  [data-slot="sidebar-inset"] { padding-right: var(--review-guide-w); }
  [data-review-guide] { top: 0; right: 0; bottom: 0; width: var(--review-guide-w); grid-template-columns: minmax(0, 1fr); grid-template-rows: 2.5rem minmax(0, 1fr) auto; border-left: 1px solid var(--border); }
  [data-review-guide-list] { border-top: 1px solid var(--border); max-height: 30vh; }
}
@media (max-width: 1179.98px) {
  [data-slot="sidebar-inset"] { padding-bottom: var(--review-guide-h); }
  [data-review-bar] { bottom: var(--review-guide-h) !important; }
  [data-review-guide] { left: var(--review-guide-left, 0px); right: 0; bottom: 0; height: var(--review-guide-h); grid-template-columns: minmax(0, 1fr) minmax(0, 17rem); grid-template-rows: 2.5rem minmax(0, 1fr); border-top: 1px solid var(--border); }
  [data-review-guide-head] { grid-column: 1 / -1; }
  [data-review-guide-list] { border-left: 1px solid var(--border); }
}
`;

function isTyping(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element) return false;
  if (element.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName)) return true;
  return typeof element.closest === "function" && element.closest('[role="dialog"], [data-review-note-form]') !== null;
}

function markDone(lesson: string) {
  guideStore.update((prefs) => (prefs.done[lesson] ? prefs : { ...prefs, done: { ...prefs.done, [lesson]: true } }));
}

function setPlace(lesson: string) {
  guideStore.update((prefs) => (prefs.at === lesson ? prefs : { ...prefs, at: lesson }));
}

/** The one thing added to the navbar: the demo badge, the first-use offer, the Guide button, and the panel when open. */
export function GuideControl() {
  const home = useNotesHome();
  useEffect(() => {
    if (home) guideStore.start(home);
  }, [home]);
  const state = useGuideState();
  const context = useGuideContext(state.open);
  const lessons = useMemo(() => lessonsFor(ON_SHARE), []);
  const navigate = useNavigate();
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const [focusPanel, setFocusPanel] = useState(0);
  const [announcement, setAnnouncement] = useState("");
  // The navbar leaves an empty element under the bar for the first-use offer.
  const [offerSlot, setOfferSlot] = useState<HTMLElement | null>(null);
  useEffect(() => setOfferSlot(document.getElementById("review-guide-offer-slot")), []);

  // A lesson is ticked when the page says its action was carried out.
  useEffect(() => {
    const onDid = (event: Event) => {
      const did = (event as CustomEvent<ReviewDidDetail>).detail;
      if (!did || typeof did.name !== "string") return;
      const done = guideStore.getState().prefs.done;
      for (const lesson of lessons) {
        if (done[lesson.id] || !lesson.ticks?.(did)) continue;
        markDone(lesson.id);
        setAnnouncement(`Lesson done: ${lesson.title}.`);
      }
    };
    window.addEventListener(REVIEW_DID_EVENT, onDid);
    return () => window.removeEventListener(REVIEW_DID_EVENT, onDid);
  }, [lessons]);

  // "Get your trials" is done once a job with at least one trial is open.
  const hasTrials = context.status === "ready" && context.trialCount > 0;
  const firstDone = state.prefs.done["get-trials"] === true;
  useEffect(() => {
    if (state.loaded && hasTrials && !firstDone && lessons.some((lesson) => lesson.id === "get-trials")) markDone("get-trials");
  }, [state.loaded, hasTrials, firstDone, lessons]);

  const open = useCallback(() => {
    guideStore.setOpen(true);
    // Opening the guide by any road answers the offer.
    guideStore.update((prefs) => (prefs.offer === null ? { ...prefs, offer: "taken" } : prefs));
    setFocusPanel((n) => n + 1);
  }, []);
  const close = useCallback(() => {
    guideStore.setOpen(false);
    buttonRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || isTyping(event.target)) return;
      if (event.key === "?") {
        event.preventDefault();
        void navigate(helpTo());
      } else if (event.key === "g") {
        event.preventDefault();
        open();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navigate, open]);

  const doneCount = lessons.filter((lesson) => state.prefs.done[lesson.id]).length;
  const offer = state.loaded && state.prefs.offer === null && !state.open && state.save.status !== "blocked";
  const unsaved = state.save.status === "failed" || state.save.status === "blocked";
  const demo = home?.demoJob ? true : ON_SHARE && context.isDemo;

  return (
    <>
      {demo && (
        <span
          className="shrink-0 rounded border border-warning/40 bg-warning/10 px-1.5 py-0.5 text-xs whitespace-nowrap"
          title="This is the demo job. Its trials are made up for learning the tool; none is a real run."
          data-review-demo-badge
        >
          Demo: made-up trials
        </span>
      )}
      {offer &&
        offerSlot &&
        // A band across the page, under the bar: a line inside the navbar was
        // easy to miss, and a newcomer who misses it never learns the tool has
        // a guide. It sits in the page's flow, so it covers nothing: the page
        // moves down to make room and works as usual until it is answered.
        createPortal(
          <div
            className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b bg-primary/10 px-4 py-2.5 text-sm"
            role="group"
            aria-label="Guide offer"
            data-review-guide-offer
          >
            <p className="min-w-0">
              <span className="font-medium">New here? Take the tour.</span>{" "}
              <span className="text-muted-foreground">
                {lessons.length} short lessons, one for each thing the tool does. Each has you do it for real{demo ? " on this demo job" : ""}, and ticks itself when
                you have.
              </span>
            </p>
            <span className="flex shrink-0 items-center gap-3">
              <button type="button" className={cn(PRIMARY, "shrink-0 whitespace-nowrap")} onClick={open} data-review-guide-offer-take>
                Take the tour
              </button>
              <button
                type="button"
                className={cn(TEXT_LINK, "whitespace-nowrap text-muted-foreground")}
                onClick={() => guideStore.update((prefs) => ({ ...prefs, offer: "dismissed" }))}
                data-review-guide-offer-dismiss
              >
                Not now
              </button>
            </span>
          </div>,
          offerSlot,
        )}
      {unsaved && !state.open && (
        <button type="button" className={cn(TEXT_LINK, "text-sm whitespace-nowrap text-destructive")} onClick={open} data-review-guide-unsaved>
          Guide progress not saved
        </button>
      )}
      <button
        ref={buttonRef}
        type="button"
        className={cn(offer ? PRIMARY : BUTTON, "shrink-0", state.open && "bg-muted")}
        aria-expanded={state.open}
        aria-controls="review-guide-panel"
        title="Guide: learn each feature by doing it ( g )"
        onClick={() => (state.open ? close() : open())}
        data-review-guide-button
      >
        Guide
        {state.loaded && doneCount > 0 && (
          <span className="font-mono text-xs text-muted-foreground" aria-label={`${doneCount} of ${lessons.length} lessons done`}>
            {doneCount}/{lessons.length}
          </span>
        )}
      </button>
      {state.open && (
        <GuidePanel
          lessons={lessons}
          context={context}
          state={state}
          focusRequest={focusPanel}
          announcement={announcement}
          onAnnounce={setAnnouncement}
          onClose={close}
        />
      )}
    </>
  );
}

function SaveProblem({ state }: { state: GuideState }) {
  const { save } = state;
  if (save.status !== "failed" && save.status !== "blocked") return null;
  return (
    <div role="alert" className="mx-3 mb-2 rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1.5 text-sm" data-review-guide-save={save.status}>
      <span className="font-medium">Progress not saved:</span> {save.reason.replace(/[.\s]+$/, "")}.{" "}
      {save.status === "failed" ? (
        <>
          What you have done is still ticked on this page.{" "}
          <button type="button" className={TEXT_LINK} onClick={() => guideStore.retry()} data-review-guide-retry>
            Try again
          </button>
        </>
      ) : (
        <>Nothing is saved over it. "Start again" below begins a new record.</>
      )}
    </div>
  );
}

function GuidePanel({
  lessons,
  context,
  state,
  focusRequest,
  announcement,
  onAnnounce,
  onClose,
}: {
  lessons: Lesson[];
  context: GuideContext;
  state: GuideState;
  /** Changes each time the panel is asked to take the keyboard focus. */
  focusRequest: number;
  announcement: string;
  onAnnounce: (text: string) => void;
  onClose: () => void;
}) {
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const lessonRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (focusRequest > 0) headingRef.current?.focus();
  }, [focusRequest]);
  // When another lesson is chosen its text starts at its top, and the keyboard is put on its title.
  // Done once the lesson is drawn, not a moment later: a key pressed straight after must not lose its place.
  // Escape closes the guide and goes no further. Heard on the panel itself, before the key reaches the
  // page: on a trial page the same key otherwise leaves for the job (Harbor's own shortcut listens on the document).
  const panelRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const element = panelRef.current;
    if (!element) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isTyping(event.target)) return;
      event.stopPropagation();
      event.preventDefault();
      onClose();
    };
    element.addEventListener("keydown", onKey);
    return () => element.removeEventListener("keydown", onKey);
  }, [onClose]);
  // Along the bottom of a narrow window the panel starts where the page starts, to the right of the sidebar,
  // whatever width the sidebar has just now (open, folded to icons, or off screen on a phone).
  const [pageLeft, setPageLeft] = useState(0);
  useEffect(() => {
    const inset = document.querySelector<HTMLElement>('[data-slot="sidebar-inset"]');
    if (!inset || typeof ResizeObserver === "undefined") return;
    const measure = () => setPageLeft(Math.max(0, Math.round(inset.getBoundingClientRect().left)));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(inset);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);
  const [chosen, setChosen] = useState(0);
  useEffect(() => {
    if (chosen === 0) return;
    lessonRef.current?.scrollTo({ top: 0 });
    lessonRef.current?.querySelector<HTMLElement>("[data-review-guide-title]")?.focus();
  }, [chosen]);

  const done = state.prefs.done;
  // The guide opens where it was left. The first time, that is the first lesson, done or not:
  // it is the one about getting trials, and it is ticked as soon as any job is open.
  const current = lessons.find((lesson) => lesson.id === state.prefs.at) ?? lessons[0];
  const at = lessons.indexOf(current);
  const previous = lessons[at - 1];
  const next = lessons[at + 1];
  const doneCount = lessons.filter((lesson) => done[lesson.id]).length;
  const plan = useMemo(() => current.plan(context), [current, context]);
  const isDone = done[current.id] === true;

  const select = (lesson: Lesson) => {
    setPlace(lesson.id);
    onAnnounce("");
    setChosen((n) => n + 1);
  };

  return (
    <aside
      ref={panelRef}
      id="review-guide-panel"
      aria-label="Guide"
      className="bg-card text-sm text-card-foreground"
      style={{ "--review-guide-left": `${pageLeft}px` } as CSSProperties}
      data-review-guide
    >
      <style>{LAYOUT}</style>
      <div className="flex min-w-0 items-center gap-2 border-b px-3" data-review-guide-head>
        <h2 ref={headingRef} tabIndex={-1} className={cn("rounded-sm font-medium", FOCUS)}>
          Guide
        </h2>
        <span className="text-xs whitespace-nowrap text-muted-foreground" data-review-guide-progress>
          {doneCount} of {lessons.length} done
        </span>
        {context.isDemo && (
          <span className="min-w-0 truncate text-xs text-muted-foreground" title="The demo job: made-up trials for learning the tool" data-review-guide-demo>
            demo job: made-up trials
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-2">
          <Link to={helpTo()} className={cn(TEXT_LINK, "text-xs text-muted-foreground")}>
            Help
          </Link>
          <button type="button" className={cn(BUTTON, "h-6 px-2 text-xs")} onClick={onClose} aria-label="Close the guide" data-review-guide-close>
            Close
          </button>
        </span>
      </div>

      {/* Said to a screen reader when a lesson is ticked; the tick itself is drawn beside the lesson. */}
      <div aria-live="polite" role="status" className="sr-only" data-review-guide-live>
        {announcement}
      </div>

      <div ref={lessonRef} data-review-guide-lesson={current.id}>
        <div className="space-y-3 px-3 py-3">
          <SaveProblem state={state} />
          <LessonView
            lesson={current}
            plan={plan}
            number={at + 1}
            total={lessons.length}
            done={isDone}
            context={context}
            onToggleDone={() =>
              guideStore.update((prefs) => {
                const after = { ...prefs.done };
                if (after[current.id]) delete after[current.id];
                else after[current.id] = true;
                return { ...prefs, done: after };
              })
            }
          />
          <div className="flex flex-wrap items-center gap-2 border-t pt-3">
            <button type="button" className={BUTTON} disabled={!previous} onClick={() => previous && select(previous)} data-review-guide-previous>
              Back
            </button>
            {next ? (
              <button type="button" className={cn(isDone ? PRIMARY : BUTTON, "min-w-0")} onClick={() => select(next)} data-review-guide-next>
                <span className="truncate">Next: {next.title}</span>
              </button>
            ) : (
              <span className="text-muted-foreground">
                {doneCount === lessons.length ? "That was the last lesson. Every lesson is done." : "That was the last lesson."}
              </span>
            )}
          </div>
        </div>
      </div>

      <nav aria-label="Lessons" className="px-1.5 py-2" data-review-guide-list>
        <ol className="space-y-px">
          {lessons.map((lesson, index) => {
            const ticked = done[lesson.id] === true;
            return (
              <li key={lesson.id}>
                <button
                  type="button"
                  className={cn("flex w-full items-baseline gap-2 rounded px-1.5 py-1 text-left hover:bg-muted", FOCUS, lesson === current && "bg-muted font-medium")}
                  aria-current={lesson === current ? "step" : undefined}
                  onClick={() => select(lesson)}
                  data-review-guide-item={lesson.id}
                  data-review-guide-item-done={ticked ? "" : undefined}
                >
                  <span aria-hidden="true" className={cn("w-4 shrink-0 text-center font-mono text-xs", ticked ? "text-success" : "text-muted-foreground")}>
                    {ticked ? "✓" : index + 1}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{lesson.title}</span>
                  <span className="sr-only">{ticked ? "done" : "not done"}</span>
                </button>
              </li>
            );
          })}
        </ol>
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 border-t px-1.5 pt-2 text-xs text-muted-foreground">
          <button
            type="button"
            className={TEXT_LINK}
            onClick={() => {
              guideStore.restart();
              onAnnounce("The guide was started again. No lesson is ticked.");
            }}
            data-review-guide-restart
          >
            Start again
          </button>
          <span data-review-guide-home>
            {state.home === "store" ? "Progress is saved on this computer." : state.home === "browser" ? "Progress is kept in this browser only." : ""}
          </span>
        </div>
      </nav>
    </aside>
  );
}

function LessonView({
  lesson,
  plan,
  number,
  total,
  done,
  context,
  onToggleDone,
}: {
  lesson: Lesson;
  plan: LessonPlan;
  number: number;
  total: number;
  done: boolean;
  context: GuideContext;
  onToggleDone: () => void;
}) {
  return (
    <div className="space-y-3" data-review-guide-current={lesson.id} data-review-guide-current-done={done ? "" : undefined}>
      <div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span>
            Lesson {number} of {total}
          </span>
          <span
            className={cn("rounded border px-1.5", done ? "border-success/40 bg-success/10 text-success" : "border-border")}
            data-review-guide-status={done ? "done" : "open"}
          >
            {done ? "✓ Done" : lesson.byHand ? "Tick it yourself when done" : "Ticks by itself when you do it"}
          </span>
        </div>
        <h3 tabIndex={-1} className={cn("mt-1 rounded-sm text-base font-medium", FOCUS)} data-review-guide-title>
          {lesson.title}
        </h3>
        <p className="mt-1 text-muted-foreground">{lesson.why}</p>
      </div>

      {context.status === "loading" && <p className="text-muted-foreground">Listing the trials that are open…</p>}
      {context.status === "failed" && (
        <p role="alert" className="rounded-md border border-warning/30 bg-warning/10 px-2 py-1.5">
          The list of trials could not be loaded ({context.problem}), so the guide cannot point at one. Reload the page to try again.
        </p>
      )}

      {plan.missing && context.status === "ready" && (
        <div className="space-y-2 rounded-md border border-warning/30 bg-warning/10 px-2 py-2" data-review-guide-missing>
          <p>
            <span className="font-medium">Not possible on this job.</span> {plan.missing}
          </p>
          {context.shared ? (
            <p className="text-muted-foreground">Go on to the next lesson. The tool's own demo job has a trial for every lesson.</p>
          ) : (
            <>
              <p className="text-muted-foreground">The demo job has a trial for every lesson. Stop the tool (Ctrl+C in its terminal) and run:</p>
              <CommandLine command={DEMO_COMMAND} />
            </>
          )}
        </div>
      )}

      {plan.steps.length > 0 && (
        <ol className="list-decimal space-y-1.5 pl-5" data-review-guide-steps>
          {plan.steps.map((step, index) => (
            <li key={index}>{step}</li>
          ))}
        </ol>
      )}

      {plan.go && (
        <div>
          <Link to={plan.go.to} className={cn(PRIMARY, "max-w-full")} title={plan.go.label} data-review-guide-go>
            Take me there
          </Link>
          <div className="mt-1 truncate text-xs text-muted-foreground" title={plan.go.label}>
            {plan.go.label}
          </div>
        </div>
      )}

      {plan.commands && (
        <div className="space-y-2" data-review-guide-commands>
          {plan.commands.map((item) => (
            <div key={item.command} className="space-y-1">
              <CommandLine command={item.command} />
              <div className="text-xs text-muted-foreground">{item.about}</div>
            </div>
          ))}
        </div>
      )}

      {lesson.byHand && (
        <button type="button" className={done ? BUTTON : PRIMARY} aria-pressed={done} onClick={onToggleDone} data-review-guide-done-button>
          {done ? "✓ Done (activate to untick)" : "Done"}
        </button>
      )}

      {plan.body}

      {plan.notes && plan.notes.length > 0 && (
        <ul className="space-y-1.5 border-l-2 pl-2.5 text-muted-foreground">
          {plan.notes.map((note, index) => (
            <li key={index}>{note}</li>
          ))}
        </ul>
      )}

      {plan.help && (
        <p className="text-xs">
          <Link to={helpTo(plan.help)} className={cn(TEXT_LINK, "text-muted-foreground")} data-review-guide-help>
            More about this in Help
          </Link>
        </p>
      )}
    </div>
  );
}
