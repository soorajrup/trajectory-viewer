# Trajectory review tool (Preview; name is a placeholder)

A tool for reviewing Harbor agent trials on your own computer. Harbor is the
evaluation framework behind Terminal-Bench; Harbor Hub is its hosted site.
The tool opens a job in your browser and helps you read it: where each trial
failed, what the agent changed, where two trials parted ways, which steps are
worth a look, and your own notes and verdicts.

Status: a preview. It is not made by, endorsed by, or affiliated with the
Harbor project. See [Licence](#licence) before using any of the code.

## Install and first run

It is not published as a package yet. Build the wheel once (see
[Development](#development-and-tests)), then run it with `uv`:

```bash
uvx --from launcher/dist/trajectory_review-0.1.0-py3-none-any.whl trajectory-review --demo
```

`--demo` opens a demo job of made-up trials, so you can learn the tool before
you have trials of your own. The command prints a link; open it. In the app,
the **Guide** button teaches each feature by doing it, and `?` opens the help
page. The rest of this page writes the command as `trajectory-review`.

## Get your trials from Harbor Hub

A trial on Harbor Hub has to become files on this computer first. Copy the
address of the trial's (or the job's) page on hub.harborframework.com, then:

```bash
trajectory-review fetch <address>          # downloads it with Harbor's own command, then opens it
trajectory-review fetch <address> --job    # the whole job the address belongs to
```

Or do it by hand with Harbor's commands, then open the folder:

```bash
harbor auth login                                  # only for private trials
harbor hub trial download <trial-id> -o <dir>
harbor hub job download <job-id> -o <dir>
trajectory-review <folder>
```

Trials you ran yourself with `harbor run` are already files: `trajectory-review
jobs/<job>`. With no folder named, the tool opens `./jobs`.

The [user guide](docs/guide.md) has the full chapter: where the files land,
what the app shows from each file, what a missing file looks like, and the
common problems. `trajectory-review guide` prints the same in a terminal.

## What it does

- **The strip** at the top of a trial: the call, the reward, the failures and
  the failed tests, in fixed words.
- **Failure marks**: jump between failed steps (`e`). Counts are honest: exact,
  "at least N", or "n/a" when the agent records no exit status.
- **Search** inside a trial (`/`).
- **Files changed**: what the agent created, edited and deleted, with how sure
  the tool is of each change.
- **Compare**: two trials of a task lined up to where they part ways, and one
  trial against all passing trials of its task.
- **Flags**: steps worth a look (a changed test file, a repeated command).
  Places to look, not findings.
- **Notes and verdicts**: notes on steps and your own verdict per trial.
- **Review queue**: every trial as a list you can query (`pass:false
  flag:any`), work through, and export as JSONL or CSV.
- **Triage**: a job's unsuccessful trials grouped by cause.
- **Play back** a trial step by step (`p`), and **copy a link** to a step.
- **A guide and a help page** in the app, and empty pages that say what to do
  next.

Each feature, its labels and its limits are in the [user guide](docs/guide.md).

## Scripting commands

Six commands print what the app shows, for trials on disk, without starting
the app:

```bash
trajectory-review failures|flags|files|triage|diff|search <path>... [--json]
```

| Command | Prints |
|---|---|
| `failures <path>...` | Where each trial failed: the count, the marks, the strip. |
| `flags <path>...` | The flags of each trial, and what could not be checked. |
| `files <trial>... [--diffs]` | The files a trial changed, and how sure that is. |
| `triage <job>...` | A job's unsuccessful trials grouped by cause. |
| `diff <trial A> <trial B>` | Where two trials of one task part ways. |
| `search <path>... --query TEXT` | Where a text occurs in each trial. |

- A `<path>` is a trial folder, a job folder, or a folder of jobs. The results
  come from the same analysis library the app runs (`packages/analysis`), so a
  command and the page for a trial say the same thing.
- **They need Node.js 18 or newer.** The app itself does not.
- `--json` prints one document: `{ "schema", "generatedBy", "results",
  "errors" }`. A trial that could not be read is in `errors`, never left out.
  A value that is not known is `null`, never `0`.
- Exit status: `0` everything was read; `1` something could not be read; `2`
  the command line was not understood (or `diff` got trials of different
  tasks without `--force`); `3` Node.js is missing or too old.

The fields of each command, with examples, are in the
[user guide](docs/guide.md#scripting).

## Sharing

Sharing gives someone a link to one trial or one job. It is separate from
reviewing and happens only when you run it.

```bash
trajectory-review login --server https://share.example.com
trajectory-review share jobs/my-job --visibility unlisted
```

- **What is sent:** the files of the one folder you name, as they are, after a
  scan for likely secrets and a typed confirmation. Your notes are not sent
  unless you add them with `--notes`.
- **Who can see it:** `private` (the default), only you, signed in;
  `unlisted`, anyone with the link; `public`, anyone, and it is listed on the
  server.
- **No share server is deployed publicly yet.** The server is in
  `launcher/src/trajectory_review/hosted/`, with a container and notes on
  running one in `deploy/`.

## Safety and privacy

- **The app does not contact the network.** It runs on 127.0.0.1, answers only
  requests that name its own address and carry the random token made at
  launch, and its pages load only from itself (no outside fonts, scripts or
  images). Harbor server routes that contact the network (sign-in, upload,
  starting jobs, model summaries) are refused, and Harbor's pricing lookup is
  made to use its bundled price table.
- **Two kinds of command do contact the network, and only when you run them:**
  `fetch` talks to Harbor Hub through Harbor's own client, and the sharing
  commands (`login`, `share`, `shares`) talk to the share server you signed in
  to.
- **The only thing the app writes is your notes, your verdicts and your guide
  progress.** They go to the notes folder
  (`~/.local/share/trajectory-review/notes`; `--notes-dir DIR` to choose
  another, `--no-notes-store` to keep them in the browser only). Nothing is
  written into a trial folder. Everything else is served read-only: GET
  requests only.
- **Only the folder you name is readable.** A folder of jobs is served as it
  is. One job or one trial is never served through its parent folder: the tool
  builds a private folder of links to just that job or trial, leaving out
  symbolic links. Files added to a named job or trial after launch are not
  picked up.
- **Trial content is never run.** A page a trial saved is shown as text.

`launcher/tests/test_safety.py` and `launcher/tests/test_notes_store.py` hold
these to account.

## Requirements

- [`uv`](https://docs.astral.sh/uv/), which also provides Python 3.12 or newer.
- Harbor 0.32, which the wheel installs for itself.
- A current browser.
- Node.js 18 or newer, only for the scripting commands and for building.

## Development and tests

| Folder | What | Whose |
|---|---|---|
| `viewer/` | Web app: a fork of Harbor's viewer at v0.32.0, with the review add-ons in `app/review/`. See `viewer/NOTICE` and `viewer/CHANGES-FROM-UPSTREAM.md`. | Harbor's (Apache-2.0) plus ours |
| `packages/analysis/` | UI-free TypeScript library: reads ATIF v1.x and v2.0 and works out everything the app shows. No Harbor code. | Ours |
| `packages/cli/` | The scripting commands, bundled into one file the launcher runs with Node.js. | Ours |
| `launcher/` | The Python package people run: the `trajectory-review` command, the safety checks, the notes store, the demo job, the share server. | Ours |
| `e2e/` | Browser tests and the generator for their fixture job. | Ours |
| `docs/` | The user guide. | Ours |
| `scripts/` | Build scripts, and the generators for the demo job and the guide's chapter one. | Ours |

```bash
(cd viewer && npm install)             # once
(cd packages/analysis && npm install)  # once
(cd packages/cli && npm install)       # once
(cd launcher && uv sync)               # once

./scripts/build-preview.sh             # web app + commands + wheel in launcher/dist/
(cd packages/analysis && npm run typecheck && npm test)
(cd packages/cli && npm run typecheck && npm test)
(cd viewer && npm run typecheck)
(cd launcher && uv run pytest)
(cd e2e && npm install && PW_CHANNEL=chrome npx playwright test)   # browser tests, after build-web.sh
./scripts/check-harbor-latest.sh       # launcher against Harbor's newest release
```

Without `PW_CHANNEL=chrome` the browser tests use Playwright's own Chromium,
which needs `npx playwright install chromium` once.

Two things are generated and kept in git; a launcher test fails when they are
stale:

```bash
python3 scripts/make_demo_job.py       # the demo job, into launcher/src/trajectory_review/demo_job/
python3 scripts/make_guide_docs.py     # chapter one of docs/guide.md, from launcher/src/trajectory_review/chapter_one.json
```

## Licence

All rights reserved, except the parts listed in `LICENSE`: the `viewer/`
folder is a modified copy of the Harbor Viewer under the Apache License 2.0
(the add-ons in `viewer/app/review/` are not), and the bundled fonts are under
the SIL Open Font License 1.1. The source is published to be read; it is not
open source.
