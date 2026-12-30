# Trajectory review tool: user guide

This guide is for someone who has never used the tool. It starts with getting
your trials onto this computer, then takes each feature in turn: what it is
for, how to use it, what its labels mean, and what it cannot know.

The same material is in the app. Press `?` there for the help page, or use the
**Guide** button to learn each feature by doing it. `trajectory-review guide`
prints chapter one in a terminal.

No trials yet? Start with the demo job. Its trials are made up for learning
the tool; none is a real run.

```bash
trajectory-review --demo
```

(How to install the `trajectory-review` command is in the [README](../README.md).)

Contents: [Chapter one](#chapter-one-get-your-trials-out-of-harbor-hub-and-onto-this-computer) ·
[The guide in the app](#the-guide-in-the-app) ·
[The strip](#the-strip-at-the-top-of-a-trial) ·
[Failure marks and counts](#failure-marks-and-counts) ·
[Search](#search-inside-a-trial) ·
[Files changed](#files-changed) ·
[Comparing trials](#comparing-trials) ·
[Flags](#flags) ·
[Notes and verdicts](#notes-and-verdicts) ·
[The review queue](#the-review-queue-and-queries) ·
[Triage](#triage) ·
[Play back and step links](#play-back-and-step-links) ·
[Keys](#keys) ·
[Sharing](#sharing) ·
[Scripting](#scripting) ·
[Where your data is](#where-your-data-is) ·
[Limits](#limits) ·
[Commands](#commands)

<!-- chapter-one:start (written by scripts/make_guide_docs.py from launcher/src/trajectory_review/chapter_one.json; do not edit here) -->

## Chapter one: get your trials out of Harbor Hub and onto this computer

Harbor Hub shows a trial in the browser. This tool reviews trials that are files on this computer. So the first step is always the same: turn the trial on Harbor Hub into a folder of files, then point the tool at that folder.

Harbor's own command line does the download. This tool can run it for you (`fetch`), or you can run it yourself. Either way the result is the same folder.

### 1. Find the trial or job on Harbor Hub

Open the trial's page (or the job's page) on hub.harborframework.com and copy the address from the browser's address bar.

```text
https://hub.harborframework.com/orgs/<org>/jobs/<job id>/trials/<trial id>
```

- A trial page's address holds two ids: the job id after `/jobs/` and the trial id after `/trials/`.
- A job page's address ends at the job id.
- An id is 36 characters long, like `56f0bef9-ea25-4d9a-8f4d-a423607eb7cd`. You can use a bare id in place of an address.

### 2. The one-command way

Give the address to `fetch`. It downloads the trial and opens it for review.

```bash
trajectory-review fetch <address>
```

- It runs Harbor's own download command (`harbor hub trial download`, or `harbor hub job download`) and prints the exact command it ran.
- A trial lands in `./trials/<trial name>`. A job lands in `./jobs/<job name>`. These are Harbor's own defaults. Pass `-o <folder>` to choose another place.
- From a trial's address, add `--job` to download the whole job the trial belongs to.
- A bare id is taken as a trial. Add `--job` when the id is a job's.
- `--no-review` only downloads. `--overwrite` downloads again over an earlier copy.

```bash
trajectory-review fetch <address> --job -o ~/harbor-jobs
```

This command contacts the network: it talks to Harbor Hub, through Harbor's own client, and to nothing else. The review app it opens afterwards does not contact the network.

### 3. The manual way, with Harbor's commands

The same download, step by step. Use the ids from the address.

```bash
harbor auth login
```

Only for private trials. Signs this computer in to Harbor through GitHub. `trajectory-review fetch --login` runs the same command.

```bash
harbor hub trial download <trial-id> -o <dir>
```

One trial. Without `-o` it goes to `./trials`.

```bash
harbor hub job download <job-id> -o <dir>
```

A job and all its trials. Without `-o` it goes to `./jobs`.

```bash
trajectory-review <folder>
```

Open what was downloaded: the trial folder, the job folder, or the folder that holds several jobs.

These are Harbor's own commands. If `harbor` is not installed on this computer, use `fetch` above: the tool carries its own copy of Harbor and runs these commands with it.

### 4. Trials you ran yourself

Trials from `harbor run` are already files. Harbor writes each job to `./jobs/<job name>`. Nothing has to be downloaded.

```bash
trajectory-review jobs/<job>
```

One job.

```bash
trajectory-review jobs
```

Every job in the folder. Run with no folder at all, the tool opens `./jobs` when there is one.

### 5. What lands on disk

A job is a folder of trial folders. A single downloaded trial is one trial folder with no job files around it; the tool treats the folder it sits in as its job.

```text
jobs/
  <job name>/                      a job folder
    config.json                    how the job was set up
    result.json                    the job's totals
    job.log                        the job's log
    <task>__<id>/                  a trial folder, one per trial
      result.json                  reward, error, agent, model, tokens, cost, times
      config.json                  how the trial was set up
      lock.json                    the exact task and versions used
      trial.log                    the trial's log
      exception.txt                only when the trial ended with an error
      agent/
        trajectory.json            every step the agent took (ATIF v1)
        trajectory.atif.jsonl      the same steps in ATIF v2.0, when the agent wrote it
        ...                        the agent's own logs
      verifier/
        ctrf.json                  each test and whether it passed
        test-stdout.txt            what the tests printed
        reward.txt                 the reward the verifier gave
      artifacts/
        manifest.json              which files were copied out of the task's container
        ...                        the copied files
```

The tool only reads these files. It never writes into a trial folder. Your notes, verdicts and guide progress go to a separate notes folder (by default `~/.local/share/trajectory-review/notes`).

### 6. What the app shows from each file

| This file | What the app shows from it |
|---|---|
| `result.json` | Reward, error, agent and model, tokens, cost and times. The trial lists, the queue's totals, the pass or fail call in the strip, and the triage groups all start here. |
| `agent/trajectory.json` | The steps on the Trajectory tab. Failure marks, flags, files changed, comparison, search and play back are worked out from it. |
| `agent/trajectory.atif.jsonl` | When a trial has it, the review reads this file instead: it records each command's exit status directly, so failure marks do not depend on reading the output. |
| `verifier/ctrf.json` | The failed tests named in the strip, and the triage group "failed verifier tests". |
| `verifier/test-stdout.txt` | The Verifier tab, and the last lines shown in the strip when there is no `ctrf.json`. |
| `artifacts/manifest.json`, `artifacts/` | The Artifacts tab. On Files changed, the check "matches the saved artifact" compares a rebuilt file with its saved copy. |
| `config.json`, `lock.json`, `trial.log`, `exception.txt` | The Config, Lock, Log and Exception tabs, as they are. |
| `review-notes.json` | A notes file someone exported and put in the trial folder. Shown read-only to everyone who opens the trial. |
| Job `config.json`, `result.json` | The job page's settings and totals. |

### 7. When a file is missing

A missing file is shown as missing. It is never shown as zero, as passed, or as clean.

| What is missing | What you see |
|---|---|
| No trajectory file (the trial stopped before the agent ran) | "no trajectory" in the Failures and Flags columns. The trial page says so, and the verdict bar still works. |
| The agent records no exit status for its commands | "n/a" for failures, never 0. The strip says "exit status not recorded for this agent and format". |
| Exit status recorded for only some commands | "at least N" (shown as "N+" in lists), with how many commands had a status. |
| No verifier result (no reward) | "none" for the reward. The strip makes no pass or fail call and says "verifier did not run" or "no reward recorded". |
| No `ctrf.json` | No test names. The strip shows the last lines of the verifier's output. |
| No `artifacts/` | An empty Artifacts tab, and no artifact check on Files changed. |
| A file that cannot be read | "unreadable" with the reason, and a Retry button. |

### 8. Common problems

| Problem | The message starts | What to do |
|---|---|---|
| Not signed in, or the trial is private | "Harbor Hub refused the download." | Sign in, then try again: `trajectory-review fetch --login <address>` (it runs `harbor auth login`). If you are signed in and it is still refused, your account cannot see that trial. |
| The address is not recognised | "That is not a Harbor Hub trial or job." | Copy the address of the trial's page or the job's page from the browser. It must contain `/jobs/<job id>` or `/trials/<trial id>`. A dataset page or a leaderboard page will not do. |
| The folder already exists | "That trial or job is already in the output folder." | Open the copy you have with `trajectory-review <folder>`, or add `--overwrite` to download it again. |
| The folder is not a job or a trial | "No Harbor trials found in" | Name a trial folder (`result.json` beside `agent/` or `verifier/`), a job folder that holds trial folders, or a folder of job folders. If the message says the folder "holds task definitions", you named the tasks, not the results: name `./jobs` instead. |
| The port is in use | "No free port between" | Another copy of the tool, or another program, holds ports 8090 to 8099. Stop it, or pass another range: `--port 8200-8209`. |
| Node.js is missing for the scripting commands | "need Node.js 18 or newer" | Only `failures`, `flags`, `files`, `triage`, `diff` and `search` need Node.js. Install Node.js 18 or newer, or use the app, which does not need it. |

<!-- chapter-one:end -->

## The guide in the app

**What it is for.** Learning each feature by using it once, on real pages.

**How to use it.** The first time the app opens it offers "New here? Take the
tour" in a band across the top of the page, under the bar. "Not now" puts the
offer away for good; the **Guide** button in the bar at the top is always
there (key `g`). The guide opens beside
the page, never over it. Each lesson has one sentence on what the feature is
for, the exact action to take, and a **Take me there** link to the right page
of the job that is open. A lesson is ticked by itself when you carry out its
action. Nothing moves on by itself: you press **Next** when you are ready.
The last three lessons happen in a terminal, so you tick them yourself with
**Done**. `Esc` closes the guide. "Start again" clears the ticks.

The lessons work on your own job too. They name trials of the job that is
open. When your job cannot support a lesson (it has no failing trial, say) the
lesson says so and gives the command for the demo.

**Where progress is kept.** In the notes folder, in a file called
`@prefs.json`, so it is still there when the tool next starts on another
port. With `--no-notes-store`, and on a shared page, it is kept in the
browser instead. If saving fails, the guide says so and offers to try again.

**On a shared page** the guide hides the lessons that need the tool on your
own computer (getting trials, sharing, scripting, fetching).

## The strip at the top of a trial

**What it is for.** One look at what happened to a trial, before reading any
step.

**How to use it.** Open a trial. The coloured strip above the steps gives the
call ("Failed", "Passed", or the type of the error the trial ended with), the
reward, the number of failures, and the verifier's verdict. Links in the strip
("first failed step", "last failed step") go to those steps. A failed trial
opens at its last failed step.

**What the tones mean.**

| Tone | Meaning |
|---|---|
| Red | The trial did not pass: reward 0, or it ended with an error. |
| Green | Passed: a reward of exactly 1. Failed steps along the way are still counted. |
| Amber | Where the trial failed is not known, and the strip says why. The reward is still shown. |
| Grey | No pass or fail call: the reward is not a single 0 or 1, or there is none. The values are shown as they are. |

When the verifier wrote test results (`verifier/ctrf.json`), the failed tests
are listed by name. Otherwise the last lines of the verifier's output are
shown as they are. "verifier did not run" and "no reward recorded" mean
exactly that.

**Limits.** The strip is built from fixed rules over the trial's result, its
failure marks and the verifier's output. No model writes any of it, and it
does not say *why* a test failed.

## Failure marks and counts

**What they are for.** Going straight to the steps where something failed.

**How to use them.** On a trial, press `e` for the next failed step and
`Shift`+`e` for the one before. The arrows beside the count do the same. The
bar of steps under the controls has one tick per step: activate a tick to go
to its step. In a long trial, "Collapse steps without marks" folds the quiet
stretches away.

**What the marks mean.**

| Mark | Meaning |
|---|---|
| failed command (red) | A shell command ended with a status other than 0. Counted. |
| tool error (red) | A tool reported an error, such as an edit whose text was not found. Counted. |
| trial ended here (red) | The trial itself ended with an error. On the last step. Counted. |
| output truncated (amber) | The output was cut short when it was recorded. Not a failure. |
| non-zero exit (grey) | Status 1 that does not mean failure. Not counted (see below). |

**Non-zero, likely benign.** Status 1 from `grep`, `rg`, `diff`, `test`, `[`
or `cmp` means "no match" or "differs". Status 1 from `which`, `type` or
`command -v` means "not installed". These are answers, not failures, so they
are marked in grey and left out of the count.

**What the counts mean.** A count is never a guess.

| You see | Meaning |
|---|---|
| `3`, "3 failed steps" | Exact: the exit status of every command is recorded. |
| `3+`, "at least 3" | A lower bound: some commands have no recorded status, so there may be more. |
| `n/a`, "not known" | Not known. Never shown as 0. The agent records no exit status, or its tools are not recognised. |
| no trajectory | The trial has no trajectory file. There is nothing to count. |
| unreadable | The trial's files could not be read. The reason is in the tooltip. **Retry** reads it again. |
| `…`, running | Still being read, or not finished. |

**Limits.** Marks come from recorded data only: an exit status, a tool's error
flag, a cut-off marker, the trial's own error. Words like "error" in output
are never matched. For ATIF v1 files the exit status is read by a rule for
each agent (Codex, Claude Code); the help page lists the rules, and the line
"Marks from:" under a trial names the one used. An agent with no rule (such as
Terminus 2, which types into a terminal and records no status) gives "n/a".

## Search inside a trial

**What it is for.** Finding a word in everything a trial recorded.

**How to use it.** Press `/`, type two letters or more. Matches are counted
beside the box and outlined in the bar of steps. `Enter` goes to the next
match, `Shift`+`Enter` to the one before, `Esc` clears.

**Limits.** Search looks in messages, reasoning, tool arguments and tool
output as recorded. Output that was cut short is not there to find.

## Files changed

**What it is for.** Seeing what the agent created, edited and deleted, without
reading every step.

**How to use it.** Open the **Files changed** tab of a trial. Pick a file on
the left (`A` created, `M` edited, `D` deleted). Each change shows its diff
and links to the step it happened at.

**What the labels mean.**

| Label | Meaning |
|---|---|
| exact | Made by a file tool that reported success, with its content recorded. |
| inferred | Read from the text of a shell command (a redirect, `rm`, `mv`), or from a tool whose outcome is not recorded. Likely, not certain. |
| touched, content unknown | The file was written, but what was written is not recorded (`sed -i`, a script). |
| attempted, not applied | The tool reported a failure, so the file was not changed. Listed apart. |
| from tool arguments, outcome not recorded | The trajectory does not say whether the change went through. |
| matches the saved artifact | The rebuilt file equals the copy the trial saved under `artifacts/`. |
| does not match the saved artifact | It does not. Something changed the file that the trajectory does not show. |

**Limits.** Only what the trajectory records is listed. Files written by a
program the agent ran (an install, a build, a training run) are not visible.
The artifact check appears only when the whole file could be rebuilt and a
saved copy exists.

## Comparing trials

**What it is for.** Finding where a failing trial parted ways with trials that
passed.

**How to use it.** On a trial, choose **Compare with…**. The page first sets
the trial against the passing trials of its task: where it usually parts
ways, what most passing trials did that it did not, and what only it did.
Pick a second trial from the list below to line the two up action by action:
the actions both took, then "They diverge at", then what each did next.

**What the words mean.** "Passing" is a reward of exactly 1 and no error. At
most the 30 most recent passing trials are compared, and the page says how
many were found, compared and read. "What most passing trials did" lists
actions in at least 60% of them.

**Limits.** Only trials of the same task are compared. To compare across
jobs, start the tool on the folder that holds both. Actions are compared by
what was typed: `pytest -q` and `python -m pytest -q` count as different. The
lists say what was typed, not what was achieved.

## Flags

**What they are for.** Pointing a reviewer at steps worth reading: a changed
test file, a write to the reward file, a fetch from the internet, a command
run many times.

**How to use them.** The **Flags** row above a trial's steps lists each kind
found. Activate one to go to its step. The Flags column of every list counts
them. In the review queue, `flag:any` or `flag:wrote-tests` filters by them.
"What do these mean?" beside the row explains each kind.

**A flag is a prompt to look, not a finding.** Ordinary work raises every one
of them too: an agent that writes its own test file, re-runs the tests after
each edit, or reads documentation online. Read the step before drawing a
conclusion.

| Flag | Query | What was seen |
|---|---|---|
| Wrote the reward file | `flag:wrote-reward` | A write to `reward.txt`, `reward.json` or under `/logs/verifier/`. |
| Changed a test file | `flag:wrote-tests` | A file that looks like a test was created, edited, moved or deleted. |
| Skipped or deselected tests | `flag:skipped-tests` | A skip marker written into a file, or pytest run with tests left out. |
| Opened a solution file | `flag:read-solution` | Something read whose path looks like a reference solution. |
| Looked at git history | `flag:read-git-history` | A git command that shows or restores earlier commits. |
| Fetched from the internet | `flag:network-fetch` | `curl`, `wget`, a `git clone` of a URL, a web fetch or search tool. |
| Same command many times | `flag:repeated-command` | One shell command run six times or more. |
| Repeated the same action | `flag:stuck-loop` | The same action with the same output three times in a row. |

**Tones.** Red: read this one first. Amber: worth reading. Grey: for
information. A flag chip has a dashed outline, so it is not taken for a
failure mark.

**Limits.** Flags come from the text of commands and from file paths. What a
program does once it runs is not seen. "Not checked" and "n/a" mean the trial
could not be checked, with the reason; that is never shown as "No flags".

## Notes and verdicts

**What they are for.** Keeping what you saw on the step where you saw it, and
your own call on the trial, apart from its reward.

**How to use them.** **Add note** on any step writes a note there (a label is
optional: root cause, agent error, task problem, environment problem,
interesting). **Notes (N)** above the steps lists, exports and imports notes.
Press `v` to go to **Your verdict** in the bar at the bottom of the trial
page, on any tab; add a one-line reason if you like.

Verdicts: legitimate pass, legitimate fail, agent mistake, task problem,
environment problem, suspected cheating, unsure.

**Saving.** A change is saved a moment after you make it, and at once when you
leave the page. The line beside the verdict says where notes are kept,
"Saving…" while a save is on its way, and "Not saved" with the reason and a
**Retry** when one failed. While a change is unsaved, the browser asks before
the page is closed. With one trial open in two tabs, a save never writes over
what the other tab saved: it is merged in, and the page says so.

**Passing notes on.** Export writes a notes file. A file named
`review-notes.json` in a trial folder is shown, read-only, to everyone who
opens that trial. Import adds a file's notes to yours and never replaces one.

**Limits.** Notes are yours, on this computer. Nothing sends them anywhere
unless you export them or add them to a share with `--notes`.

## The review queue and queries

**What it is for.** Working through many trials in order: filter, open, give
a verdict, go on to the next.

**How to use it.** **Review queue** on a job lists every trial with its
result, failures, flags, your verdict and your notes. `/review` does the same
for every job. Type a query to filter; `j` and `k` move, `Enter` opens.
**Next unreviewed** goes to the next trial with no verdict. A trial opened
from the queue shows its place ("this is 3 of 12") with Previous and Next.
**Export verdicts** saves the list as JSONL or CSV.

**Queries.** Words search; `field:value` filters; terms are joined with
"and"; `-` in front excludes.

| Example | Meaning |
|---|---|
| `pass:false` | Trials that did not pass. |
| `pass:false failures>=2` | Did not pass, with at least two failed commands. |
| `flag:any -has:verdict` | Flagged trials you have not given a verdict. |
| `agent:codex error:none` | Codex trials that finished without an error. |
| `error:timeout sort:duration desc` | Timeouts, longest first. |
| `model:"claude opus" reward:1` | Quotes for a value with a space. |

Fields: `task`, `agent`, `model`, `job`, `name`, `error`, `verdict` (text);
`reward`, `cost`, `tokens`, `steps`, `failures`, `duration` (numbers, with
`:` `=` `<` `<=` `>` `>=`); `pass`, `flag`, `has`, `sort`. "How to query" on
the page has the full list.

**What the totals mean.** "N passed", "N did not pass" and "N with no pass or
fail call" follow one rule: a reward of exactly 1 with no error passed; a
reward of exactly 0, or any error, did not; anything else (0.5, several named
rewards, no reward and no error) has no call, and its reward is shown. The
mean reward leaves out trials with no reward. A cost or token sum that is
missing some trials says "at least".

**Cannot be decided yet.** A trial whose value a term asks about is not
recorded, or is still being read, is neither matched nor ruled out. It is
listed apart, never dropped and never counted.

**Limits.** Export waits until every trial is read. In the file, a lower
bound is written as "at least" and an unknown value is left empty, never 0.

## Triage

**What it is for.** Seeing a job's failures by cause, so a few trials of each
group can stand for the rest.

**How to use it.** **Triage failures** on a job. Groups are listed largest
first; open a trial from a group and it opens at its failure. Under the
groups, the flags raised across the job.

**How trials are grouped.** By the most specific cause on record: the error
type the trial ended with; else the verifier tests that failed; else the last
command that failed; else "no recorded cause".

**What the counts mean.** Passed: a single reward of exactly 1. Unsuccessful:
an error, or a single reward of exactly 0. No verdict: anything else; not
counted as passed or failed. Could not be read: in no other count, with **Try
again**. While trials are being read, counts say "so far".

## Play back and step links

**Play back** steps through a trial like a recording, at the pace it ran
(shortened so a long trial plays in a sensible time). `p` plays and pauses,
`[` and `]` go one step back and forward, and the buttons set the speed (1x
to 8x). It pauses when you leave the Trajectory tab.

**Copy link** on a step copies an address that opens the trial at that step.
The address bar also names the current step as you move, and keeps it when
you switch tabs or reload.

**Limits.** On your own computer a step link works for you, while the tool
runs: it names this computer and this run. To send a trial to someone else,
share it.

## Keys

| Where | Key | Does |
|---|---|---|
| Anywhere | `?` | Open the help page. |
| Anywhere | `g` | Open the guide, or move to it. |
| On a trial | `e` / `Shift`+`e` | Next / previous failed step. |
| On a trial | `/` | Search this trial. `Enter` next match. |
| On a trial | `p` | Play back, or pause. |
| On a trial | `[` / `]` | One step back / forward. |
| On a trial | `v` | Go to your verdict. |
| In a note | `Ctrl`+`Enter` | Save the note. |
| In the review queue | `/` | Go to the query box. |
| In the review queue | `j` / `k` | Move down / up. `Enter` opens. |

Keys do nothing while you type in a box. Harbor's own viewer keys (the arrow
keys between trials, `Esc` to go up a level) still work.

## Sharing

**What it is for.** Giving someone else a link to one trial or one job.

Sharing is separate from reviewing and happens only when you run it. **No
public share server is run yet.** You need the address of one someone runs for
you (the server is in `launcher/src/trajectory_review/hosted/`, with a
container in `deploy/`), and an API key for it.

```bash
trajectory-review login --server https://share.example.com
trajectory-review share jobs/my-job --visibility unlisted
trajectory-review shares
trajectory-review logout
```

**What is sent.** The files of the one trial folder or job folder you name, as
they are. Symbolic links are left out. Your notes are not sent unless you add
one trial's exported notes with `--notes FILE`. Before anything is sent, the
files are scanned for likely secrets (keys, tokens), the result is shown, and
you type "share" to go on.

**Who can open the link.**

| Visibility | Who |
|---|---|
| `private` (the default) | Only you, signed in. |
| `unlisted` | Anyone who has the link. It is not listed anywhere. |
| `public` | Anyone, and it is listed on the server. |

`trajectory-review shares set <id> --visibility …` changes it;
`trajectory-review shares delete <id>` removes the share and its files.

**On a shared page** nothing is saved on the server: notes, verdicts and guide
progress stay in the viewer's browser.

## Scripting

Six commands print what the app shows, for trials on disk, without starting
the app: for a script, a CI job or a quick look in a terminal.

```bash
trajectory-review failures|flags|files|triage|diff|search <path>... [--json]
```

A `<path>` is a trial folder, a job folder, or a folder of jobs. The results
come from the same analysis the app runs, so a command and the page for a
trial say the same thing. Nothing is uploaded and nothing is written.

**These commands need Node.js 18 or newer.** The app itself does not. Without
Node.js they say so and end with status 3.

Without `--json` the output is text for a person. With `--json` a command
prints one JSON document and nothing else on standard output:

```json
{ "schema": "trajectory-review/<command>@1", "generatedBy": "trajectory-review 0.1.0", "results": [], "errors": [{ "path": "…", "message": "…" }] }
```

- `results` is in path order, whatever order the paths were given in.
- A trial that could not be read is an entry in `errors`, never left out
  silently, and the rest is still read. That includes a trial with no
  trajectory file.
- A value that is not known is `null`, never `0`.

| Status | Meaning |
|---|---|
| 0 | Everything named was read. |
| 1 | Something could not be read. Each such path is in `errors` (with `--json`) or on standard error. What could be read is still printed. |
| 2 | The command line was not understood, or `diff` was given trials of different tasks without `--force`. |
| 3 | The command could not be started: Node.js is missing or older than 18, or the build has no bundle. |

### `failures <path>...`

Where each trial failed: the failure count, every mark, and the strip.

```bash
trajectory-review failures jobs/my-job --json | jq '.results[] | select(.failureCount.atLeast > 0) | .path'
```

`failureCount.exact` is set only when the exit status of every command is
recorded (`availability: "available"`). When some commands have no recorded
status (`"partial"`) only `atLeast` is set, and when none has
(`"unavailable"`) both are `null`. In text these read `3`, `at least 3` and
`not known`. Add `--details`, or name one trial, for the marks and the strip.

### `flags <path>...`

The flags of each trial. `notChecked` lists the kinds a trial could not be
checked for, with the reason; for those `summary.<kind>.count` is `null` and
`status` is `"not-checked"`: no flag there means not known, not clean.

```bash
trajectory-review flags jobs/my-job --json | jq '.results[] | select(any(.flags[]; .severity == "high")) | .path'
```

### `files <trial>... [--diffs]`

The files a trial changed, as the Files changed tab lists them: per file its
status and each change with its step, how sure it is (`exact`, `inferred`,
`touched-unknown`) and whether it took effect (`applied`,
`attempted-not-applied`, `outcome-not-recorded`). `--diffs` adds the diff text
(`null` when the content is not recorded).

```bash
trajectory-review files jobs/my-job/<trial> --json --diffs | jq -r '.results[0].files[].changes[].diff // empty'
```

### `triage <job>...`

A job's trials by outcome, and the unsuccessful ones grouped by cause, as the
Triage page counts them. One result per job. A trial whose files cannot be
read is counted under `unreadable`, not as passed or failed, and is also in
`errors`.

```bash
trajectory-review triage jobs/my-job --json | jq -r '.results[].groups[] | "\(.count)\t\(.label)"'
```

### `diff <trial A> <trial B> [--force] [--limit N]`

Where two trials of the same task part ways: how many actions they share from
the start, the first action that differs on each side, what each did after
that (`tails`, the first `--limit` of them, 50 by default) and the actions
both have after the divergence (`crossLinks`). Trials of different tasks are
refused with status 2; `--force` lines them up anyway and says so.
`divergence` is `null` when the trials match to the end.

```bash
trajectory-review diff jobs/my-job/<trial A> jobs/my-job/<trial B> --limit 1 --json | jq '.results[0].divergence'
```

### `search <path>... --query TEXT [--case-sensitive] [--limit N]`

Where a text occurs in each trial: one hit per place, with the step, the
field and the text around the first occurrence. `--limit` caps the hits per
trial (500 by default); `limitReached` says when it did.

```bash
trajectory-review search jobs/my-job --query "Traceback" --limit 2 --json | jq -r '.results[] | select(.hitCount > 0) | "\(.path)\t\(.hits[0].step)"'
```

Every result of every command also carries `job`, `trial`, `task`, `agent`,
`model`, `readFrom` (the trajectory file that was read; the ATIF v2.0 file
when the trial has one) and `format`.

## Where your data is

- The app runs on this computer, on 127.0.0.1, behind a token made at each
  start. It reads the folder you named. It does not contact the network, and
  the page loads only from itself: no outside fonts, scripts or images.
- The only thing the app writes is your notes, your verdicts and your progress
  in the guide. They go to the notes folder, by default
  `~/.local/share/trajectory-review/notes`: one file per trial, and
  `@prefs.json` for the guide. `--notes-dir DIR` chooses another folder;
  `--no-notes-store` saves nothing on disk and keeps them in the browser.
- Nothing is ever written into a trial folder.
- Two kinds of command contact the network, and only when you run them:
  `fetch` talks to Harbor Hub to download a trial or a job, and the sharing
  commands (`login`, `share`, `shares`) talk to the share server you signed in
  to.
- Trial content is never run. A page a trial saved is shown as text.
- `--demo` reads a copy of the demo job made for that run. It writes nothing
  into the installed package.

## Limits

What the tool cannot know, and how it says so:

- It reads what the trajectory recorded. An exit status that was not recorded
  is "n/a" or "at least", never 0.
- A failed test is known by name only when the verifier wrote `ctrf.json`.
- File changes are those of the agent's file tools and of the text of its
  shell commands. What a program did once it ran is not visible.
- Flags come from the text of commands and from file paths. A flag does not
  show intent; "not checked" does not show a clean trial.
- Comparison is by what was typed, not by what it achieved.
- A pass or fail call is made only for a single reward of exactly 1 or 0, or
  for an error.
- No model reads the trial or writes any of these words.
- A long list is read a few trials at a time. Until it is done, counts say "so
  far" or "read N of M", and export waits.

## Commands

<!-- commands:start (written by scripts/make_guide_docs.py; do not edit here) -->

**Review**

| Command | What it does | Example |
|---|---|---|
| `trajectory-review <folder>` | Open a trial folder, a job folder, or a folder of jobs in the app. | `trajectory-review jobs/my-job` |
| `trajectory-review --demo` | Open the demo job. Its trials are made up, for learning the tool. | `trajectory-review --demo` |
| `trajectory-review fetch <address>` | Download a trial or a job from Harbor Hub, then open it. | `trajectory-review fetch https://hub.harborframework.com/orgs/<org>/jobs/<job id>/trials/<trial id>` |
| `trajectory-review guide` | Print this guide. | `trajectory-review guide` |

**Scripting (needs Node.js 18 or newer)**

| Command | What it does | Example |
|---|---|---|
| `trajectory-review failures <path>...` | Where each trial failed, with honest counts. | `trajectory-review failures jobs/my-job --json` |
| `trajectory-review flags <path>...` | The flags of each trial: places to look, not findings. | `trajectory-review flags jobs/my-job --details` |
| `trajectory-review files <trial>...` | The files a trial changed, and how sure that is. | `trajectory-review files jobs/my-job/<trial> --diffs` |
| `trajectory-review triage <job>...` | A job's unsuccessful trials grouped by cause. | `trajectory-review triage jobs/my-job` |
| `trajectory-review diff <trial A> <trial B>` | Where two trials of one task part ways. | `trajectory-review diff jobs/my-job/<trial A> jobs/my-job/<trial B>` |
| `trajectory-review search <path>... --query TEXT` | Where a text occurs in each trial. | `trajectory-review search jobs/my-job --query "Traceback"` |

**Sharing (uploads only when you run it)**

| Command | What it does | Example |
|---|---|---|
| `trajectory-review login --server URL` | Sign in to a share server with your API key. | `trajectory-review login --server https://share.example.com` |
| `trajectory-review share <folder>` | Upload one trial or one job and print its link. Private unless you say otherwise. | `trajectory-review share jobs/my-job --visibility unlisted` |
| `trajectory-review shares` | List your shares, change who can open one, or delete one. | `trajectory-review shares delete <id>` |
| `trajectory-review logout` | Remove the saved sign-in. | `trajectory-review logout` |

<!-- commands:end -->

Every command has its own `--help`. A folder named like a command (`search`,
`share`) is opened when given as `./search` or as a full path.
