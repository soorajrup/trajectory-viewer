# Trajectory review tool (Preview; name is a placeholder)

A local, read-only tool for reviewing Harbor agent trials. It marks where a
trial failed, searches inside it, shows what the agent changed on disk, lines
up two trials of the same task to show where they split, sets one trial
against the passing trials of its task, plays a trial back step by step,
flags steps worth a look (a changed test file, a repeated command), keeps a
reviewer's notes on steps and a verdict on each trial, lists every trial as a
queue to work through with a query, and groups a job's unsuccessful trials by
cause. Nothing leaves the machine.

Status: a preview. It is not made by, endorsed by, or affiliated with the
Harbor project. See [Licence](#licence) before using any of the code.

## Run it

Build the wheel once (see Build and test), then:

```bash
uvx --from launcher/dist/trajectory_review-0.1.0-py3-none-any.whl trajectory-review <folder>
```

`<folder>` is a trial folder, a job folder, or a folder of jobs (what
`harbor run` writes under `./jobs`, or what `harbor hub trial download` writes).
The command prints a link; open it. It needs `uv` and installs its own copy of
Harbor 0.32.

Keys on a trial: `e` / `shift+e` next and previous failure, `/` search,
`Enter` next match, `p` play back or pause, `[` / `]` previous and next step,
`v` the verdict. "Compare with…" on a trial sets it against the passing trials
of its task and lists other trials of the same task; to compare across jobs,
start the tool on the folder that holds both. "Copy link" on a step copies an
address that opens the trial at that step; the address bar names the current
step as you move.

On a job, "Triage failures" groups its unsuccessful trials by cause and lists
the flags raised across the job. "Review queue" lists every trial with its
failures, flags, your verdict and your notes; type a query to filter it
(`pass:false failures>=2`, `flag:any -has:verdict`; "How to query" on the page
has the rest), `j` / `k` to move, `Enter` to open, and "Next unreviewed" to go
to the next trial without a verdict. A trial opened from the queue shows how
many are reviewed and has Previous and Next. "Export verdicts" saves the
queue as JSONL or CSV.

Flags are places to look, not findings: each one is also raised by ordinary
work, and "What do these mean?" says how. A trial that could not be checked
says so; it is never shown as having none.

Your notes and verdicts are saved on this computer, one file per trial, in
`~/.local/share/trajectory-review/notes` (`--notes-dir DIR` to choose another
folder, `--no-notes-store` to keep them in the browser only). Nothing is
written into a trial folder. Notes an earlier version kept in the browser move
into the folder the first time their trial is opened. A `review-notes.json`
(an exported file) placed in a trial folder is shown, read-only, to everyone
who opens that trial. On a shared page there is no notes folder: notes stay in
the browser, and the page says so.

## Layout

| Folder | What | Whose |
|---|---|---|
| `viewer/` | Web app: a fork of Harbor's viewer at v0.32.0, restyled, with the review add-ons in `app/review/`. See `viewer/NOTICE` and `viewer/CHANGES-FROM-UPSTREAM.md`. | Harbor's (Apache-2.0) plus ours |
| `packages/analysis/` | UI-free TypeScript library: reads ATIF v1.x and v2.0, indexes failures, rebuilds file changes, aligns two trials, compares one trial with many, searches, checks and merges notes files and verdicts, times play back, groups failures by cause, raises integrity flags, runs queries over trials. No Harbor code. | Ours |
| `launcher/` | Python package people run. Starts Harbor's own viewer server with our web files behind safety checks. | Ours |
| `e2e/` | Browser test and the generator for its fixture job. | Ours |
| `samples/` | Public trials downloaded for testing. Not kept in git. | n/a |

## Build and test

```bash
(cd viewer && npm install)             # once
(cd packages/analysis && npm install)  # once
(cd launcher && uv sync)               # once

./scripts/build-preview.sh             # web app + wheel in launcher/dist/
(cd packages/analysis && npm run typecheck && npm test)
(cd launcher && uv run pytest)
(cd viewer && npm run typecheck)
(cd e2e && npm install && PW_CHANNEL=chrome npx playwright test)   # browser test, after build-web.sh
./scripts/check-harbor-latest.sh       # launcher against Harbor's newest release
```

Without `PW_CHANNEL=chrome` the browser test uses Playwright's own Chromium,
which needs `npx playwright install chromium` once.

To get sample trials for the real-data test:

```bash
(cd launcher && uv run harbor hub trial download <trial-id> -o ../samples/jobs/tb21-sample)
```

## Safety, in one paragraph

The server binds to 127.0.0.1, answers only requests that name its own address,
requires a random token made at launch, serves GET only (the one exception
is saving your own notes and verdicts, which go to the notes folder and never
into a trial folder), refuses Harbor server
routes that contact the network (sign-in, upload, starting jobs, model
summaries) or run a trial's saved HTML as a page, and sends a content policy
that allows loading from itself only. Harbor's pricing lookup is made to use
its bundled price table instead of downloading one.

Only the folder you name is readable. A folder of jobs is served as it is. One
job or one trial is never served through its parent folder: the tool builds a
private folder of links to just that job or trial and serves that, leaving out
symbolic links. Files added to a named job or trial after launch are not
picked up. Trial path confinement is Harbor's; `launcher/tests/test_safety.py`
proves it holds under this launcher.

## Licence

All rights reserved, except the parts listed in `LICENSE`: the `viewer/`
folder is a modified copy of the Harbor Viewer under the Apache License 2.0
(the add-ons in `viewer/app/review/` are not), and the bundled fonts are under
the SIL Open Font License 1.1. The source is published to be read; it is not
open source.
