# Changes from Harbor's viewer (v0.32.0)

Kept short on purpose: every line here is a place a merge from upstream can conflict.

## Files added (ours)

- `app/review/flags.ts`: product name placeholder and the read-only switch.
- `app/review/use-review.ts`: loads a trial into the analysis library.
- `app/review/use-review-view.ts`: marks, flags, jumps, collapsing, search and play back state; step links and the step named in the address (written through `nuqs`, the library the trial page's tabs already use, so it survives a tab switch and a reload).
- `app/review/review-panel.tsx`: the strip, failure controls, the Flags row, search box, play back controls, minimap, step marks, "Copy link".
- `app/review/integrity.tsx`: flags as shown on a trial, on its steps and in lists, and the "What do these mean?" help.
- `app/review/notes-store.ts`, `app/review/notes-session.ts`, `app/review/use-notes.ts`, `app/review/notes.tsx`: notes on steps and the verdict on a trial; saved in the tool's notes folder (`/review-api/`), or in the browser where there is none; export, import, a trial folder's `review-notes.json`. A save names the version it was made from, and what another tab saved is merged in, never written over.
- `app/review/review-bar.tsx`: the bar at the bottom of a trial page: the verdict, whether it is saved, and the place in the review queue.
- `app/review/trial-reader.ts`: the one reader of whole trials in the background (a few at a time, kept for the session, stopped when the page is left), used by every list.
- `app/review/failure-cell.tsx`: the Failures and Flags columns of the trial list.
- `app/review/use-queue.ts`, `app/review/review-queue.tsx`: the review queue (routes `/jobs/:jobName/review` and `/review`): a query over every trial, progress, "Next unreviewed", export of verdicts.
- `app/review/triage.tsx`: a job's unsuccessful trials grouped by cause, and the flags across the job (route `/jobs/:jobName/triage`).
- `app/review/events.ts`: the `review:did` event sent when a review action is carried out.
- `app/review/guide.tsx`, `app/review/guide-lessons.tsx`, `app/review/guide-store.ts`: the Guide: the control in the navbar, the first-use offer, the panel of lessons (each ticked by a `review:did` event), and its progress, kept in the notes folder (`/review-api/prefs`) or in the browser where there is none.
- `app/review/help.tsx`, `app/review/help-link.tsx`: the help page (route `/help`), drawn from the analysis library's own constants, and the "What is this?" links that open it at a section.
- `app/review/chapter-one.tsx`: chapter one of the guide (getting trials out of Harbor Hub), drawn from `launcher/src/trajectory_review/chapter_one.json`, the one source the command line and `docs/guide.md` also use.
- `app/review/empty-states.tsx`: what the app says where there is nothing to show (no jobs, no trials, no trajectory, no match), with the next step.
- `app/review/clipboard.tsx`: copying text, and a command line with a Copy button.
- `app/review/files-tab.tsx`: the "Files changed" tab.
- `app/review/compare-trials.tsx`, `app/review/cohort.tsx`: the comparison screen (route `/compare-trials`), and one trial against the passing trials of its task.
- `NOTICE`, `UPSTREAM`, `LICENSE`, this file.

## Upstream files changed

| File | Change |
|---|---|
| `app/app.css` | Theme variables set to Harbor Hub's tokens; Inter for text; 8px radius; `success` and `warning` colours; a flash animation for jumps; a bar on the step play back is at. |
| `public/favicon.svg`, `public/favicon.ico` | Harbor's wordmark replaced by a neutral mark; the `.ico` removed. |
| `app/root.tsx` | The `.ico` link removed. |
| `app/components/navbar.tsx` | Name placeholder instead of "HARBOR"; sign-in button hidden; an empty `<div id="review-guide-offer-slot" />` under the bar, where the guide's first-use offer is shown; one added element, `<GuideControl />` (the Guide button, the demo badge and the first-use offer). |
| `app/routes/rollouts.tsx`, `app/routes/run.tsx` | Page titles no longer say Harbor. |
| `app/routes/job.tsx`, `app/routes/home.tsx` | Delete button hidden; sign-in status not requested; run status not polled (the route is refused); model analysis off. `job.tsx` also has two links in its header, "Triage failures" and "Review queue", and says what to do when the job has no trials (`<NoTrialsHelp />`). `home.tsx` says how to get trials when the folder has no jobs (`<NoJobsHelp />`, in place of upstream's hint, which is kept and hidden). |
| `app/components/rollout-columns.tsx` | A Failures column and a Flags column after Reward, each with a "?" link to the help page in its header. |
| `app/routes/trial.tsx` | A "Files changed" tab; the review panel above the steps; a mark slot and a `data-review-step` attribute on each step; collapsed runs; the review bar (verdict, place in the queue) after the page's content; model analysis off; one added element in the "No trajectory" message (`<NoTrajectoryHelp />`). |
| `app/routes.ts` | Five added routes: `/compare-trials`, `/jobs/:jobName/triage`, `/jobs/:jobName/review`, `/review` and `/help`. |
| `app/lib/api.ts` | `API_BASE` reads `window.__REVIEW_API_BASE__` first, so a share server can serve the app under `/s/<id>/`. |
| `tsconfig.json` | Path alias `@review/analysis`. |
| `package.json`, `package-lock.json` | Added `@fontsource-variable/inter`. The lock file was regenerated with npm because upstream's is kept for Bun. |

The Guide panel is not an upstream edit: it is drawn by `<GuideControl />` and
makes room for itself with a style rule of its own (on `[data-slot="sidebar-inset"]`
and on our review bar), so no layout file was changed for it.

Upload and launch controls are hidden by the launcher, which reports those
capabilities as off through Harbor's own `/api/config` flags; no screen was
edited for that.
