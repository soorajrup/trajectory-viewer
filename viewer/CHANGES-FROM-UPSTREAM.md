# Changes from Harbor's viewer (v0.32.0)

Kept short on purpose: every line here is a place a merge from upstream can conflict.

## Files added (ours)

- `app/review/flags.ts`: product name placeholder and the read-only switch.
- `app/review/use-review.ts`: loads a trial into the analysis library.
- `app/review/use-review-view.ts`: marks, jumps, collapsing, search and play back state.
- `app/review/review-panel.tsx`: the strip, failure controls, search box, play back controls, minimap, step marks.
- `app/review/use-notes.ts`, `app/review/notes.tsx`: notes on steps (kept in the browser; export, import, a trial folder's `review-notes.json`).
- `app/review/triage.tsx`: a job's unsuccessful trials grouped by cause (route `/jobs/:jobName/triage`).
- `app/review/queue.ts`: the queue that limits how many trials are read at once.
- `app/review/events.ts`: the `review:did` event sent when a review action is carried out.
- `app/review/files-tab.tsx`: the "Files changed" tab.
- `app/review/failure-cell.tsx`: the Failures column of the trial list.
- `app/review/compare-trials.tsx`: the comparison screen (route `/compare-trials`).
- `NOTICE`, `UPSTREAM`, `LICENSE`, this file.

## Upstream files changed

| File | Change |
|---|---|
| `app/app.css` | Theme variables set to Harbor Hub's tokens; Inter for text; 8px radius; `success` and `warning` colours; a flash animation for jumps; a bar on the step play back is at. |
| `public/favicon.svg`, `public/favicon.ico` | Harbor's wordmark replaced by a neutral mark; the `.ico` removed. |
| `app/root.tsx` | The `.ico` link removed. |
| `app/components/navbar.tsx` | Name placeholder instead of "HARBOR"; sign-in button hidden. |
| `app/routes/rollouts.tsx`, `app/routes/run.tsx` | Page titles no longer say Harbor. |
| `app/routes/job.tsx`, `app/routes/home.tsx` | Delete button hidden; sign-in status not requested; model analysis off. `job.tsx` also has a "Triage failures" link in its header. |
| `app/components/rollout-columns.tsx` | A Failures column after Reward. |
| `app/routes/trial.tsx` | A "Files changed" tab; the review panel above the steps; a mark slot and a `data-review-step` attribute on each step; collapsed runs; model analysis off. |
| `app/routes.ts` | Two added routes, `/compare-trials` and `/jobs/:jobName/triage`. |
| `app/lib/api.ts` | `API_BASE` reads `window.__REVIEW_API_BASE__` first, so a share server can serve the app under `/s/<id>/`. |
| `tsconfig.json` | Path alias `@review/analysis`. |
| `package.json`, `package-lock.json` | Added `@fontsource-variable/inter`. The lock file was regenerated with npm because upstream's is kept for Bun. |

Upload and launch controls are hidden by the launcher, which reports those
capabilities as off through Harbor's own `/api/config` flags; no screen was
edited for that.
