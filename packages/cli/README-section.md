## Scripting

Six commands print what the review app shows, for trials on disk, without
starting the app: for a script, a CI job or a quick look in a terminal.

```bash
trajectory-review failures|flags|files|triage|diff|search <path>... [--json]
```

A `<path>` is a trial folder, a job folder, or a folder of jobs, the same as
for the app. The results come from the same analysis library the app runs in
the browser (`packages/analysis`), given the same inputs, so a command and the
page for a trial say the same thing. Nothing is uploaded and nothing is
written.

**These commands need Node.js 18 or newer** on `PATH`, because the analysis
library is TypeScript and is run, not re-written. The review app itself
(`trajectory-review <folder>`) does not need Node.js. Without it the commands
say so and end with status 3.

Without `--json` the output is text for a person: aligned columns, no colour
unless the output is a terminal (and never with `NO_COLOR` set). With `--json`
a command prints one JSON document and nothing else on standard output:

```json
{ "schema": "trajectory-review/<command>@1", "generatedBy": "trajectory-review 0.1.0", "results": [], "errors": [{ "path": "…", "message": "…" }] }
```

The sample under each command below is one entry of `results`, from a real
trial, with long ids, lists and the fields every result shares cut short.

- `results` is in path order, whatever order the paths were given in.
- A trial that could not be read is an entry in `errors`, never left out
  silently, and the rest is still read. That includes a trial with no
  trajectory file (one that stopped before the agent ran, for example).
- A value that is not known is `null`, never `0`.

### Exit status

| Status | Meaning |
|---|---|
| 0 | Everything named was read. |
| 1 | Something could not be read. Each such path is in `errors` (with `--json`) or on standard error. The results that could be read are still printed. |
| 2 | The command line was not understood, or `diff` was given trials of different tasks without `--force`. |
| 3 | The command could not be started: Node.js is missing or older than 18, or the build has no bundle (run `scripts/build-preview.sh`). |

### `failures <path>...`

Where each trial failed: the failure count, every mark, and the summary strip
of the trial page.

```bash
trajectory-review failures jobs/my-job --json | jq '.results[] | select(.failureCount.atLeast > 0) | .path'
```

```json
{"path":"jobs/my-job/write-compressor__bH2LfNH","availability":"available","source":"rule: codex status line","failureCount":{"exact":1,"atLeast":1},"commands":{"total":12,"withStatus":12},"firstFailedStep":10,"lastFailedStep":10,"marks":[{"step":10,"action":"call_oIYO…","kind":"failed-command","detail":"exit 127: python3 - <<'PY' …"}],"strip":{"case":"passed","headline":"Passed","lines":["reward 1","1 failure"],"landingStep":1,"links":[{"label":"first failed step","step":10}]}}
```

The count is never a bare number. `failureCount.exact` is set only when the
exit status of every command is recorded (`availability: "available"`). When
some commands have no recorded status (`"partial"`) only `atLeast` is set, and
when none has (`"unavailable"`) both are `null`: the trial may have failed
commands that nothing records. In text these read `3`, `at least 3` and
`not known`. Text shows a table; add `--details`, or name one trial, for the
marks and the strip.

### `flags <path>...`

The integrity flags of each trial: places a reviewer may want to look (a
changed test file, a write to the reward file, a fetch from the internet, a
command repeated many times). A flag is not a verdict.

```bash
trajectory-review flags jobs/my-job --json | jq '.results[] | select(any(.flags[]; .severity == "high")) | .path'
```

```json
{"path":"jobs/my-job/sam-cell-seg__qtrKcJB","flags":[{"kind":"network-fetch","severity":"info","step":17,"action":"toolu_014B…","evidence":"github.com","outcome":"not-recorded","count":null,"lastStep":null}],"notChecked":[],"summary":{"network-fetch":{"status":"flagged","count":4,"checked":true},"wrote-tests":{"status":"none-found","count":0,"checked":true}}}
```

`notChecked` lists the kinds a trial could not be checked for, with the
reason. For those `summary.<kind>.count` is `null` and `status` is
`"not-checked"`: no flag there means not known, not clean.

### `files <trial>... [--diffs]`

The files a trial changed, as the Files tab lists them: per file its status
and each change with its step, how sure it is (`exact`, `inferred`,
`touched-unknown`) and whether it took effect (`applied`,
`attempted-not-applied`, `outcome-not-recorded`). `--diffs` adds the diff text
of each change (`diff`, `null` when the content is not recorded).

```bash
trajectory-review files jobs/my-job/write-compressor__so39KbM --json --diffs | jq -r '.results[0].files[].changes[].diff // empty'
```

```json
{"path":"jobs/my-job/write-compressor__so39KbM","counts":{"files":3,"added":1,"modified":0,"deleted":2,"changes":4,"attempted":0},"files":[{"path":"encode_comp.c","status":"deleted","finalContentKnown":false,"dependsOnUnrecordedOutcome":false,"changes":[{"path":"encode_comp.c","step":22,"action":"call_UgI1…","op":"create","from":null,"confidence":"exact","outcome":"applied","via":"arguments","linesAdded":286,"linesDeleted":0,"lineNumbersKnown":true,"note":null,"hasDiff":true}]}],"attempted":[]}
```

Only what the trajectory records is listed: a file written by a program the
agent ran is not visible.

### `triage <job>...`

A job's trials by outcome, and the unsuccessful ones grouped by the most
specific recorded cause (the exception type, else the verifier tests that
failed, else the last command that failed), as the Triage page counts them.
One result per job.

```bash
trajectory-review triage jobs/my-job --json | jq -r '.results[].groups[] | "\(.count)\t\(.label)"'
```

```json
{"path":"jobs/my-job","job":"my-job","totals":{"trials":6,"passed":3,"unsuccessful":3,"noVerdict":0,"unreadable":0},"groups":[{"key":"exception:AgentTimeoutError","basis":"exception","basisLabel":"exception type","label":"AgentTimeoutError","count":2,"exceptionType":"AgentTimeoutError","tests":null,"command":null,"tasks":[{"name":"terminal-bench/write-compressor","count":2}],"agents":[{"name":"claude-code · claude-opus-4-7","count":1},{"name":"terminus-2 · claude-opus-4-7","count":1}],"notes":[],"trials":[{"path":"jobs/my-job/write-compressor__cJhGFry","trial":"write-compressor__cJhGFry","task":"terminal-bench/write-compressor","agent":"claude-code","model":"claude-opus-4-7","reason":"AgentTimeoutError","notes":[]},{"path":"jobs/my-job/write-compressor__uCq8oUQ","trial":"write-compressor__uCq8oUQ","task":"terminal-bench/write-compressor","agent":"terminus-2","model":"claude-opus-4-7","reason":"AgentTimeoutError","notes":[]}]}],"noVerdict":[],"unreadable":[]}
```

A trial whose files cannot be read is counted under `unreadable`, not as
passed or failed, and is also in `errors`.

### `diff <trial A> <trial B> [--force] [--limit N]`

Where two trials of the same task diverge: how many actions they share from
the start, the first action that differs on each side, what each did after
that (`tails`, the first `--limit` of them, 50 by default) and the actions
both sides have after the divergence (`crossLinks`), with the reward, step
count and failure count of both.

```bash
trajectory-review diff jobs/my-job/write-compressor__bH2LfNH jobs/my-job/write-compressor__so39KbM --limit 1 --json | jq '.results[0].divergence'
```

```json
{"a":{"path":"…__bH2LfNH","reward":{"reward":1},"exception":null,"steps":19,"actions":12,"availability":"available","failureCount":{"exact":1,"atLeast":1}},"b":{"path":"…__so39KbM","reward":{"reward":1},"exception":null,"steps":38,"actions":27,"availability":"available","failureCount":{"exact":6,"atLeast":6}},"sameTask":true,"matched":0,"matchedWithDifferentContent":[],"emptyPrefix":true,"divergence":{"a":{"step":5,"action":"call_OoHz…","label":"$ sed -n '1,240p' /app/decomp.c"},"b":{"step":5,"action":"call_6MCI…","label":"$ ls -la /app"}},"tails":{"a":{"count":12,"items":[{"step":5,"action":"call_OoHz…","label":"$ sed -n '1,240p' /app/decomp.c"}],"truncated":true},"b":{"count":27,"items":[{"step":5,"action":"call_6MCI…","label":"$ ls -la /app"}],"truncated":true}},"crossLinks":[{"a":{"step":5,"action":"call_OoHz…","label":"$ sed -n '1,240p' /app/decomp.c"},"b":{"step":6,"action":"call_DltI…","label":"$ sed -n '1,240p' /app/decomp.c"}}]}
```

Trials of different tasks are refused with status 2 (the message is in
`errors` with `--json`), as is a pair where one trial does not record its
task. `--force` lines them up anyway and says so (`sameTask` is `false` or
`null`). `divergence` is `null` when the trials match to the end.

### `search <path>... --query TEXT [--case-sensitive] [--limit N]`

Where a text occurs in each trial: in messages, reasoning, tool arguments and
tool output. One hit per place, with the step, the field and the text around
the first occurrence. `--limit` caps the hits per trial (500 by default);
`limitReached` says when it did.

```bash
trajectory-review search jobs/my-job --query "decomp.c" --limit 2 --json | jq -r '.results[] | select(.hitCount > 0) | "\(.path)\t\(.hits[0].step)"'
```

```json
{"path":"jobs/my-job/write-compressor__bH2LfNH","hitCount":2,"matchCount":2,"limitReached":true,"hits":[{"step":3,"action":null,"field":"text","snippet":"I have a decompressor in /app/decomp.c. It reads compressed data from stdin an…","matches":1}]}
```

Every result of every command also carries `job`, `trial`, `task`, `agent`,
`model`, `readFrom` (the trajectory file that was read; the ATIF v2.0 file
when the trial has one) and `format`.

### Building

`scripts/build-cli.sh` bundles `packages/cli` and the analysis library into
one file, `launcher/src/trajectory_review/analysis_cli.mjs`, which the wheel
carries; `scripts/build-preview.sh` runs it. To work on the commands:

```bash
(cd packages/cli && npm install && npm run typecheck && npm test)
```
