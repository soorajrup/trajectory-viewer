// End-to-end pass over the onboarding: the demo job, the guide, the help
// page, the empty states, and the three fixes that came with them.
//
// The tool is started the way a new person would start it
// (`trajectory-review --demo`), with its notes folder in a temporary place.
// The first test walks the whole guide, doing each action for real and seeing
// each lesson tick, the first five lessons by keyboard alone, then starts the
// tool again on another port and finds the progress kept.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

import { BENIGN_COMMANDS, FLAG_DESCRIPTIONS, FLAG_KINDS, NOTE_LABELS, QUERY_HELP, SIGNATURE_BASIS_LABEL, VERDICT_VALUES } from "../packages/analysis/src/index";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LAUNCHER = join(ROOT, "launcher");
const DEMO_JOB = "demo-made-up-trials";
const FAILING = "fix-csv-totals__Fq3LmWd";
const PASSING = "fix-csv-totals__Hc7RpZa";
const FLAGGED = "fix-csv-totals__Wm2XsYe";
const NO_TRAJECTORY = "rotate-logs__Jx5DcHu";

interface Tool {
  process: ChildProcess;
  openUrl: string;
  origin: string;
}

const started: Tool[] = [];
let workDir = "";

/** Start the review tool as a person would, and wait for the link it prints. */
async function startTool(args: string[]): Promise<Tool> {
  const child = spawn("uv", ["run", "--project", LAUNCHER, "trajectory-review", ...args, "--no-open"], {
    env: { ...process.env, PYTHONUNBUFFERED: "1" },
  });
  const url = await new Promise<string>((resolveUrl, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error(`The review tool did not start:\n${output}`)), 45_000);
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      const found = /Open: (http:\/\/127\.0\.0\.1:\d+\S*)/.exec(output);
      if (found) {
        clearTimeout(timer);
        resolveUrl(found[1]);
      }
    };
    child.stdout!.on("data", onData);
    child.stderr!.on("data", onData);
    child.on("exit", (code) => reject(new Error(`The review tool exited with ${code}:\n${output}`)));
  });
  const tool = { process: child, openUrl: url, origin: new URL(url).origin };
  started.push(tool);
  return tool;
}

async function stopTool(tool: Tool): Promise<void> {
  if (tool.process.exitCode !== null) return;
  await new Promise<void>((done) => {
    tool.process.once("exit", () => done());
    tool.process.kill();
  });
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolvePort(port));
    });
  });
}

function uv(args: string[], env: Record<string, string> = {}) {
  return spawnSync("uv", ["run", "--project", LAUNCHER, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
}

/** The demo job written into a folder of the test's own, under the name the launcher gives it. */
function writeDemo(parent: string, name = DEMO_JOB): string {
  const folder = join(parent, name);
  const made = spawnSync("python3", [join(ROOT, "scripts", "make_demo_job.py"), folder], { encoding: "utf8" });
  if (made.status !== 0) throw new Error(`Could not write the demo job:\n${made.stdout}\n${made.stderr}`);
  return folder;
}

test.beforeAll(() => {
  if (!existsSync(join(LAUNCHER, "src", "trajectory_review", "static", "index.html"))) {
    throw new Error("The web app is not built. Run scripts/build-web.sh first.");
  }
  workDir = mkdtempSync(join(tmpdir(), "review-guide-e2e-"));
});

test.afterAll(async () => {
  for (const tool of started) await stopTool(tool);
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

/** Requests that leave the given server; the list must stay empty. */
function watchOffOrigin(page: Page, origin: string): string[] {
  const offOrigin: string[] = [];
  page.on("request", (request) => {
    const url = request.url();
    if (!url.startsWith(origin) && !url.startsWith("data:") && !url.startsWith("blob:")) offOrigin.push(url);
  });
  return offOrigin;
}

/** Press Tab until the keyboard focus is on an element matching the selector. No mouse, no script focus. */
async function tabTo(page: Page, selector: string, limit = 260): Promise<void> {
  for (let presses = 0; presses < limit; presses++) {
    await page.keyboard.press("Tab");
    if (await page.evaluate((wanted) => document.activeElement?.matches(wanted) ?? false, selector)) return;
  }
  throw new Error(`Tab did not reach ${selector} within ${limit} presses`);
}

const panel = (page: Page) => page.locator("[data-review-guide]");
const item = (page: Page, lesson: string) => page.locator(`[data-review-guide-item="${lesson}"]`);
const current = (page: Page) => page.locator("[data-review-guide-current]");

async function expectCurrent(page: Page, lesson: string, done: boolean) {
  await expect(current(page)).toHaveAttribute("data-review-guide-current", lesson);
  await expect(current(page).locator("[data-review-guide-status]")).toHaveAttribute("data-review-guide-status", done ? "done" : "open");
}

/** The lesson is ticked: in the list, on the lesson itself when it is the one shown, and said to a screen reader. */
async function expectTicked(page: Page, lesson: string, title: string) {
  await expect(item(page, lesson)).toHaveAttribute("data-review-guide-item-done", "");
  await expect(item(page, lesson)).toContainText("done");
  await expect(page.locator("[data-review-guide-live]")).toHaveText(`Lesson done: ${title}.`);
}

async function expectNotTicked(page: Page, lesson: string) {
  await expect(item(page, lesson)).not.toHaveAttribute("data-review-guide-item-done", "");
}

test("a new user walks the whole guide on the demo, and finds the progress kept after a restart on another port", async ({ page, context }) => {
  test.setTimeout(240_000);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const notesDir = join(workDir, "notes-walk");
  const tool = await startTool(["--demo", "--port", "8160-8169", "--notes-dir", notesDir]);
  const offOrigin = watchOffOrigin(page, tool.origin);

  await page.goto(tool.openUrl);
  // Everywhere the demo is shown, it says it is a demo of made-up trials.
  await expect(page).toHaveURL(`${tool.origin}/jobs/${DEMO_JOB}`);
  await expect(page.locator("[data-review-demo-badge]")).toHaveText("Demo: made-up trials");
  await expect(page.getByRole("heading", { name: DEMO_JOB })).toBeVisible();

  // --- the offer, taken by keyboard ---------------------------------------------------
  const offer = page.locator("[data-review-guide-offer]");
  await expect(offer).toContainText("New here?");
  await expect(panel(page)).toHaveCount(0);
  await tabTo(page, "[data-review-guide-offer-take]");
  await page.keyboard.press("Enter");
  await expect(panel(page)).toBeVisible();
  await expect(offer).toHaveCount(0);
  // The panel is not a dialog and takes the keyboard to its heading without trapping it.
  await expect(panel(page)).toHaveAttribute("aria-label", "Guide");
  await expect(panel(page)).not.toHaveAttribute("role", "dialog");
  await expect(panel(page).getByRole("heading", { name: "Guide", exact: true })).toBeFocused();
  await expect(panel(page).locator("[data-review-guide-demo]")).toHaveText("demo job: made-up trials");

  // --- lesson 1: get your trials (chapter one), ticked because a job with trials is open ---
  await expectCurrent(page, "get-trials", true);
  await expect(panel(page).locator("[data-review-guide-progress]")).toHaveText("1 of 19 done");
  const lesson = panel(page).locator("[data-review-guide-lesson]");
  for (const command of [
    "trajectory-review fetch <address>",
    "harbor auth login",
    "harbor hub trial download <trial-id> -o <dir>",
    "harbor hub job download <job-id> -o <dir>",
    "trajectory-review <folder>",
    "trajectory-review jobs/<job>",
  ]) {
    await expect(lesson.locator(`[data-review-command="${command}"]`)).toBeVisible();
  }
  // A command is copied with its button, by keyboard.
  await tabTo(page, '[data-review-command="trajectory-review fetch <address>"] [data-review-copy-command]');
  await page.keyboard.press("Enter");
  await expect(lesson.locator('[data-review-command="trajectory-review fetch <address>"] [data-review-copy-command]')).toHaveText("Copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("trajectory-review fetch <address>");
  // Nothing moves on by itself: the guide is still on lesson 1 until Next is pressed.
  await expectCurrent(page, "get-trials", true);

  // --- lesson 2: the strip of a failed trial, by keyboard ----------------------------------
  await tabTo(page, "[data-review-guide-next]");
  await page.keyboard.press("Enter");
  await expectCurrent(page, "strip", false);
  await expect(current(page).locator("[data-review-guide-title]")).toBeFocused();
  await expect(current(page)).toContainText(FAILING);
  await tabTo(page, "[data-review-guide-go]");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/jobs/${DEMO_JOB}/trials/${FAILING}`));
  const strip = page.locator("[data-review-strip]");
  await expect(strip).toHaveAttribute("data-review-strip", "failed-with-failures");
  await expect(strip).toContainText("tests/test_report.py::test_totals_by_month");
  await expectNotTicked(page, "strip");
  await tabTo(page, "[data-review-strip] button");
  await page.keyboard.press("Enter");
  await expectTicked(page, "strip", "Read the strip of a failed trial");
  await expectCurrent(page, "strip", true);

  // --- lesson 3: jump between failures: `g` goes to the guide, `e` jumps ----------------------
  await page.keyboard.press("g");
  await expect(panel(page).getByRole("heading", { name: "Guide", exact: true })).toBeFocused();
  await tabTo(page, "[data-review-guide-next]");
  await page.keyboard.press("Enter");
  await expectCurrent(page, "failures", false);
  await page.keyboard.press("e");
  await expectTicked(page, "failures", "Jump between failures");
  await expect(page.locator(".review-flash")).toHaveAttribute("data-review-step", /\d+/);

  // --- lesson 4: what the labels mean: the "?" beside the Failures column ---------------------
  await page.keyboard.press("g");
  await tabTo(page, "[data-review-guide-next]");
  await page.keyboard.press("Enter");
  await expectCurrent(page, "labels", false);
  await tabTo(page, "[data-review-guide-go]");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`${tool.origin}/jobs/${DEMO_JOB}`);
  // The three kinds of count are all in this list: exact, at least, not known; and a trial with no trajectory.
  const row = (trial: string) => page.locator("tr", { hasText: trial });
  await expect(row(FAILING).locator("[data-review-failures]")).toHaveAttribute("data-review-failures", "3");
  await expect(row("rotate-logs__Vg1MhTe").locator("[data-review-failures]")).toHaveAttribute("data-review-failures", "1+");
  await expect(row("rotate-logs__Rn6BfQa").locator("[data-review-failures]")).toHaveAttribute("data-review-failures", "n/a");
  await expect(row(NO_TRAJECTORY).getByText("no trajectory", { exact: true }).first()).toBeVisible();
  await tabTo(page, '[data-review-help-link="counts"]');
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`${tool.origin}/help#counts`);
  await expect(page.locator("#counts-title")).toBeFocused();
  await expectTicked(page, "labels", 'What "at least", "n/a" and "likely benign" mean');

  // --- lesson 5: search inside a trial ------------------------------------------------------
  await page.keyboard.press("g");
  await tabTo(page, "[data-review-guide-next]");
  await page.keyboard.press("Enter");
  await expectCurrent(page, "search", false);
  await tabTo(page, "[data-review-guide-go]");
  await page.keyboard.press("Enter");
  await expect(page.locator("[data-review-strip]")).toBeVisible();
  await page.keyboard.press("/");
  await expect(page.getByLabel("Search this trial")).toBeFocused();
  await page.keyboard.type("pytest");
  await expect(page.locator("[data-review-hits]")).toContainText(/\d+ match/);
  await expectTicked(page, "search", "Search inside a trial");
  await page.keyboard.press("Escape");

  // From here on the mouse is used as well. Each lesson: Next, see it is open, do the thing, see the tick.
  const next = async (lessonId: string, done = false) => {
    await panel(page).locator("[data-review-guide-next]").click();
    await expectCurrent(page, lessonId, done);
  };
  const go = () => panel(page).locator("[data-review-guide-go]").click();

  // --- lesson 6: files changed ---------------------------------------------------------------
  await next("files");
  await go();
  await expect(page).toHaveURL(new RegExp(`/trials/${FAILING}\\?.*tab=files`));
  await expect(page.locator("[data-review-files]")).toContainText("/app/notes.txt");
  await expectTicked(page, "files", "See the files a trial changed");
  // How sure the tool is of each change is on the change, and the saved artifact is checked.
  await expect(page.locator('[data-review-change="exact"]').first()).toBeVisible();
  await page.locator("[data-review-files] button", { hasText: "/app/old_report.py" }).click();
  await expect(page.locator('[data-review-change="inferred"]')).toBeVisible();
  await page.locator("[data-review-files] button", { hasText: "/app/notes.txt" }).click();
  await expect(page.locator('[data-review-artifact="match"]')).toBeVisible();

  // --- lessons 7 and 8: compare with a passing trial; against all passing trials -----------------
  await next("compare");
  await expectNotTicked(page, "cohort");
  await go();
  await page.locator("[data-review-compare-link]").click();
  // The page "Compare with…" opens first is the one against all passing trials: lesson 8 ticks here.
  await expect(page.locator("[data-review-cohort]")).toHaveAttribute("data-review-cohort", "complete");
  await expect(page.locator("[data-review-cohort-heading]")).toContainText("4 passing trials");
  await expect(page.locator("[data-review-cohort-missing]")).toContainText("cat /app/tests/test_report.py");
  await expect(item(page, "cohort")).toHaveAttribute("data-review-guide-item-done", "");
  await expectNotTicked(page, "compare");
  await page.locator("[data-review-partners] a", { hasText: PASSING }).click();
  await expect(page.getByText("They diverge at")).toBeVisible();
  await expectTicked(page, "compare", "Compare a failing trial with a passing one");
  await next("cohort", true);
  await go();
  await expect(page.locator("[data-review-cohort]")).toHaveAttribute("data-review-cohort", "complete");

  // --- lesson 9: flags ------------------------------------------------------------------------
  await next("flags");
  await expect(current(page)).toContainText(FLAGGED);
  await expect(current(page)).toContainText("A flag is a prompt to look, not a finding");
  await go();
  await expect(page).toHaveURL(new RegExp(`/trials/${FLAGGED}`));
  await page.locator('[data-review-flag-kind="wrote-tests"]').click();
  await expectTicked(page, "flags", "Flags: places to look");

  // --- lesson 10: a note on a step ----------------------------------------------------------------
  await next("notes");
  await page.locator('[data-review-step="10"] [data-review-add-note]').click();
  await page.getByLabel("Note text").fill("The assertion now compares numbers, not text.");
  await page.getByRole("button", { name: "Save note" }).click();
  await expectTicked(page, "notes", "Write a note on a step");

  // --- lesson 11: a verdict ------------------------------------------------------------------------
  await next("verdict");
  await page.keyboard.press("v");
  await expect(page.locator("#review-verdict")).toBeFocused();
  await page.locator("#review-verdict").selectOption("unsure");
  await expectTicked(page, "verdict", "Give a trial your verdict");
  await expect(page.locator("[data-review-notes-save]")).toHaveAttribute("data-review-notes-save", "saved");

  // --- lesson 12: the queue, and a query -------------------------------------------------------------
  await next("queue");
  await go();
  await expect(page).toHaveURL(`${tool.origin}/jobs/${DEMO_JOB}/review`);
  const query = page.locator("[data-review-queue-query]");
  await query.fill("pass:false");
  await expect(page.locator("[data-review-queue-row]")).toHaveCount(4);
  // pass:false alone is the first half of the lesson: it is not ticked yet.
  await page.waitForTimeout(700);
  await expectNotTicked(page, "queue");
  await query.fill("pass:false agent:claude-code");
  await expect(page.locator("[data-review-queue-row]")).toHaveCount(1);
  await expectTicked(page, "queue", "The review queue and a query");

  // --- lesson 13: triage ---------------------------------------------------------------------------------
  await next("triage");
  await go();
  await expect(page.locator("[data-review-triage]")).toHaveAttribute("data-review-triage", "complete");
  await expectTicked(page, "triage", "Triage a job");

  // --- lesson 14: play back ---------------------------------------------------------------------------------
  await next("playback");
  await go();
  await expect(page.locator("[data-review-strip]")).toBeVisible();
  await page.locator("body").press("p");
  await expect(page.locator("[data-review-playback]")).toHaveAttribute("data-review-playback", "playing");
  await expectTicked(page, "playback", "Play a trial back");
  await page.locator("body").press("p");

  // --- lesson 15: a link to a step -------------------------------------------------------------------------------
  await next("step-link");
  await page.locator('[data-review-copy-link="5"]').click();
  await expectTicked(page, "step-link", "Copy a link to a step");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${tool.origin}/jobs/${DEMO_JOB}/trials/${FAILING}?reviewStep=5`);

  // --- lesson 16: export verdicts -----------------------------------------------------------------------------------
  await next("export");
  await go();
  await expect(page.locator("[data-review-queue]")).toHaveAttribute("data-review-queue", "complete");
  const download = page.waitForEvent("download");
  await page.locator('[data-review-queue-export="jsonl"]').click();
  const exported = readFileSync((await (await download).path())!, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  expect(exported).toHaveLength(9);
  expect(exported.find((row) => row.trial === FLAGGED).verdict.value).toBe("unsure");
  // Not known is never written as zero: the trial with no trajectory has no failure count at all.
  expect(exported.find((row) => row.trial === NO_TRAJECTORY).failures).toBeNull();
  expect(exported.find((row) => row.trial === "rotate-logs__Vg1MhTe").failures).toEqual({ atLeast: 1 });
  await expectTicked(page, "export", "Export your verdicts");

  // --- lessons 17 to 19: outside the app: commands with Copy, and a Done the person ticks -----------------------------
  for (const [lessonId, title, command] of [
    ["share", "Share a job", "trajectory-review share <folder> --visibility private"],
    ["scripting", "The same results in a terminal", "trajectory-review failures <folder> --json"],
    ["fetch-next", "Fetch your next job from Harbor Hub", "trajectory-review fetch <address>"],
  ]) {
    await next(lessonId);
    await expect(current(page).locator("[data-review-guide-status]")).toContainText("Tick it yourself");
    await current(page).locator(`[data-review-command="${command}"] [data-review-copy-command]`).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(command);
    await expectNotTicked(page, lessonId);
    await current(page).locator("[data-review-guide-done-button]").click();
    await expect(item(page, lessonId)).toHaveAttribute("data-review-guide-item-done", "");
    await expect(current(page).locator("[data-review-guide-done-button]")).toHaveAttribute("aria-pressed", "true");
    await expect(current(page)).toContainText(title);
  }
  // The share lesson says what leaves the machine and who can see it.
  await item(page, "share").click();
  await expect(current(page)).toContainText("What leaves this computer");
  await expect(current(page)).toContainText("anyone who has the link");
  await item(page, "fetch-next").click();
  await expect(panel(page).locator("[data-review-guide-progress]")).toHaveText("19 of 19 done");
  await expect(panel(page).locator("[data-review-guide-home]")).toHaveText("Progress is saved on this computer.");
  await expect(page.locator("[data-review-guide-save]")).toHaveCount(0);

  expect(offOrigin).toEqual([]);

  // The progress is one small file in the notes folder, beside the notes, and nowhere else.
  await expect.poll(() => existsSync(join(notesDir, "@prefs.json")) && Object.keys(JSON.parse(readFileSync(join(notesDir, "@prefs.json"), "utf8")).guide.done).length).toBe(19);
  expect(readdirSync(notesDir).sort()).toEqual(["@prefs.json", DEMO_JOB]);

  // --- the tool is stopped and started again on a different port: the progress is still there -----------------
  await stopTool(tool);
  const again = await startTool(["--demo", "--port", "8170-8179", "--notes-dir", notesDir]);
  expect(again.origin).not.toBe(tool.origin);
  await page.goto(again.openUrl);
  // A different port is a different site to the browser: nothing of the first run is in its storage.
  expect(await page.evaluate(() => window.localStorage.length + window.sessionStorage.length)).toBe(0);
  await expect(page.locator("[data-review-guide-offer]")).toHaveCount(0);
  await expect(page.locator("[data-review-guide-button]")).toContainText("19/19");
  await page.locator("[data-review-guide-button]").click();
  await expect(panel(page).locator("[data-review-guide-progress]")).toHaveText("19 of 19 done");
  await expectCurrent(page, "fetch-next", true);
  for (const lessonId of ["get-trials", "strip", "labels", "queue", "export", "share"]) {
    await expect(item(page, lessonId)).toHaveAttribute("data-review-guide-item-done", "");
  }
  // The note and the verdict written during the walk are there too.
  await page.goto(`${again.origin}/jobs/${DEMO_JOB}/trials/${FLAGGED}`);
  await expect(page.locator("#review-verdict")).toHaveValue("unsure");
  await expect(page.locator('[data-review-step="10"] [data-review-note]')).toContainText("compares numbers");

  // "Start again" clears the ticks, on disk as well.
  await page.locator("[data-review-guide-restart]").click();
  await expect(panel(page).locator("[data-review-guide-progress]")).toHaveText(/^[01] of 19 done$/);
  await expect.poll(() => Object.keys(JSON.parse(readFileSync(join(notesDir, "@prefs.json"), "utf8")).guide.done).length).toBeLessThanOrEqual(1);
  // Closing with Escape gives the keyboard back to the Guide button, and does not leave the page.
  await panel(page).getByRole("heading", { name: "Guide", exact: true }).focus();
  await page.keyboard.press("Escape");
  await expect(panel(page)).toHaveCount(0);
  await expect(page.locator("[data-review-guide-button]")).toBeFocused();
  await expect(page).toHaveURL(new RegExp(`/trials/${FLAGGED}`));
});

test("the first-use offer is made once, does not block the app, and Not now is remembered", async ({ page }) => {
  const notesDir = join(workDir, "notes-offer");
  const tool = await startTool(["--demo", "--port", "8180-8189", "--notes-dir", notesDir]);
  await page.goto(tool.openUrl);

  const offer = page.locator("[data-review-guide-offer]");
  await expect(offer).toContainText("New here?");
  await expect(offer.getByRole("button", { name: "Take the tour" })).toBeVisible();
  // The offer is a band across the page under the bar, where a newcomer cannot miss it. It is not
  // a dialog and it covers nothing: the page moves down to make room.
  await expect(offer).toBeInViewport();
  await expect(page.locator("header [data-review-guide-offer]")).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.locator("tr", { hasText: FAILING }).click();
  await expect(page.locator("[data-review-strip]")).toBeVisible();
  await expect(offer).toBeVisible();

  await offer.getByRole("button", { name: "Not now" }).click();
  await expect(offer).toHaveCount(0);
  await expect(panel(page)).toHaveCount(0);
  await expect.poll(() => existsSync(join(notesDir, "@prefs.json")) && JSON.parse(readFileSync(join(notesDir, "@prefs.json"), "utf8")).guide.offer).toBe("dismissed");

  // It is not made again, on this run or the next; the guide is still one button away.
  await page.reload();
  await expect(page.locator("[data-review-strip]")).toBeVisible();
  await expect(page.locator("[data-review-guide-offer]")).toHaveCount(0);
  await stopTool(tool);
  const again = await startTool(["--demo", "--port", "8190-8199", "--notes-dir", notesDir]);
  await page.goto(again.openUrl);
  await expect(page.locator("[data-review-guide-button]")).toBeVisible();
  await expect(page.locator("[data-review-guide-offer]")).toHaveCount(0);
  await page.locator("[data-review-guide-button]").click();
  await expect(panel(page)).toBeVisible();
  // The guide starts at chapter one.
  await expectCurrent(page, "get-trials", true);

  // A progress save that fails is said, with the reason and a way to try again; the tick stays on the page.
  await page.route("**/review-api/prefs", (route) => (route.request().method() === "PUT" ? route.fulfill({ status: 507, contentType: "application/json", body: '{"error":"The notes folder could not be written (disk full)."}' }) : route.continue()));
  await item(page, "share").click();
  await current(page).locator("[data-review-guide-done-button]").click();
  const problem = page.locator("[data-review-guide-save]");
  await expect(problem).toHaveAttribute("data-review-guide-save", "failed");
  await expect(problem).toContainText("Progress not saved: The notes folder could not be written (disk full)");
  await expect(item(page, "share")).toHaveAttribute("data-review-guide-item-done", "");
  // With the panel closed the navbar still says so.
  await page.locator("[data-review-guide-close]").click();
  await expect(page.locator("[data-review-guide-unsaved]")).toHaveText("Guide progress not saved");
  await page.unroute("**/review-api/prefs");
  await page.locator("[data-review-guide-unsaved]").click();
  await page.locator("[data-review-guide-retry]").click();
  await expect(page.locator("[data-review-guide-save]")).toHaveCount(0);
  await expect.poll(() => JSON.parse(readFileSync(join(notesDir, "@prefs.json"), "utf8")).guide.done.share).toBe(true);
});

test("the help page is drawn from the library, opens with ?, and the What is this? links lead to its sections", async ({ page }) => {
  const tool = await startTool(["--demo", "--port", "8200-8209", "--notes-dir", join(workDir, "notes-help")]);
  const offOrigin = watchOffOrigin(page, tool.origin);
  await page.goto(tool.openUrl);
  await expect(page.locator("tr", { hasText: FAILING })).toBeVisible();

  await page.locator("body").press("?");
  await expect(page).toHaveURL(`${tool.origin}/help`);
  const help = page.locator("[data-review-help]");
  await expect(help.getByRole("heading", { name: "Help", exact: true })).toBeVisible();

  // Chapter one, whole: the steps, the tree, the file table, what a missing file looks like, the problems.
  const chapter = help.locator("#get-trials");
  for (const section of ["find", "fetch", "manual", "own-runs", "on-disk", "files", "missing", "problems"]) {
    await expect(chapter.locator(`[data-review-chapter-section="${section}"]`)).toBeVisible();
  }
  await expect(chapter.locator("[data-review-chapter-tree]")).toContainText("trajectory.atif.jsonl");
  await expect(chapter.locator('[data-review-chapter-section="files"]')).toContainText("verifier/ctrf.json");
  await expect(chapter.locator('[data-review-chapter-section="missing"]')).toContainText("no trajectory");
  await expect(chapter.locator("[data-review-chapter-problem]")).toHaveCount(6);

  // Every flag, with the library's own words.
  await expect(help.locator("[data-review-help-flag]")).toHaveCount(FLAG_KINDS.length);
  for (const kind of FLAG_KINDS) {
    const entry = help.locator(`[data-review-help-flag="${kind}"]`);
    await expect(entry).toContainText(FLAG_DESCRIPTIONS[kind].title);
    await expect(entry).toContainText(FLAG_DESCRIPTIONS[kind].meaning);
    await expect(entry).toContainText(FLAG_DESCRIPTIONS[kind].caveat);
    await expect(entry).toContainText(`flag:${kind}`);
  }
  // The query language.
  await expect(help.locator("[data-review-help-query-summary]")).toHaveText(QUERY_HELP.summary);
  await expect(help.locator("[data-review-help-query-field]")).toHaveCount(QUERY_HELP.fields.length);
  for (const field of QUERY_HELP.fields) await expect(help.locator(`[data-review-help-query-field="${field.name}"]`)).toContainText(field.description);
  await expect(help.locator("[data-review-help-query-example]")).toHaveCount(QUERY_HELP.examples.length);
  // The commands whose status 1 is not a failure.
  for (const command of BENIGN_COMMANDS) await expect(help.locator("[data-review-help-benign] code", { hasText: new RegExp(`^${command.replace(/[[\]]/g, "\\$&")}$`) })).toHaveCount(1);
  // Every mark, count label, strip tone, file label, verdict, note label and triage basis.
  await expect(help.locator("[data-review-help-mark]")).toHaveCount(5);
  await expect(help.locator('[data-review-help-mark="benign-nonzero"]')).toContainText("non-zero exit");
  for (const count of ["exact", "at-least", "not-known", "no-trajectory", "unreadable", "pending"]) await expect(help.locator(`[data-review-help-count="${count}"]`)).toBeVisible();
  await expect(help.locator("[data-review-help-strip]")).toHaveCount(7);
  await expect(help.locator("[data-review-help-confidence]")).toHaveCount(3);
  await expect(help.locator('[data-review-help-confidence="touched-unknown"]')).toContainText("touched, content unknown");
  await expect(help.locator("[data-review-help-rule]").first()).toBeVisible();
  for (const verdict of VERDICT_VALUES) await expect(help.locator(`[data-review-help-verdict="${verdict}"]`)).toBeVisible();
  for (const label of NOTE_LABELS) await expect(help.locator("[data-review-help-note-labels]")).toContainText(label);
  for (const [basis, label] of Object.entries(SIGNATURE_BASIS_LABEL)) await expect(help.locator(`[data-review-help-basis="${basis}"]`)).toContainText(label);
  // Keys, where the data is (the real notes folder), sharing, commands, limits.
  await expect(help.locator('[data-review-help-keys="On a trial"]')).toContainText("Next failed step");
  await expect(help.locator("[data-review-help-notes-home]")).toContainText(join(workDir, "notes-help"));
  await expect(help.locator('[data-review-help-data="local"]')).toContainText("does not contact the network");
  await expect(help.locator("#sharing")).toContainText("No public share server is run yet");
  await expect(help.locator("#commands [data-review-command-list]")).toContainText("trajectory-review triage <job>...");
  await expect(help.locator("#limits")).toContainText("never 0");

  // The contents list goes to a section and puts the keyboard on its heading.
  await help.locator("[data-review-help-contents]").getByRole("link", { name: "Keys" }).click();
  await expect(page).toHaveURL(`${tool.origin}/help#keys`);
  await expect(page.locator("#keys-title")).toBeFocused();

  // "What is this?" beside the strip, the failure count, the flags, the files tab, the queue's query bar and its columns.
  const trial = `${tool.origin}/jobs/${DEMO_JOB}/trials/${FAILING}`;
  for (const [from, within, section] of [
    [trial, "[data-review-strip]", "strip"],
    [trial, "[data-review-panel]", "counts"],
    [trial, "[data-review-flags]", "flags"],
    [`${trial}?tab=files`, "[data-review-files]", "files"],
    [`${tool.origin}/jobs/${DEMO_JOB}/review`, "[data-review-queue-query] ~ *", "queue"],
    [`${tool.origin}/jobs/${DEMO_JOB}/review`, "thead", "counts"],
    [`${tool.origin}/jobs/${DEMO_JOB}/review`, "thead", "flags"],
    [`${tool.origin}/jobs/${DEMO_JOB}`, "thead", "flags"],
  ] as const) {
    await page.goto(from);
    const link = page.locator(`${within}[data-review-help-link="${section}"], ${within} [data-review-help-link="${section}"]`).first();
    await expect(link).toHaveAccessibleName(/^What is this\?/);
    await link.click();
    await expect(page).toHaveURL(`${tool.origin}/help#${section}`);
    await expect(page.locator(`#${section}-title`)).toBeFocused();
  }
  // In a box, ? is a character, not the help key.
  await page.goto(`${tool.origin}/jobs/${DEMO_JOB}/review`);
  await page.locator("[data-review-queue-query]").fill("");
  await page.locator("[data-review-queue-query]").press("?");
  await expect(page).toHaveURL(new RegExp("/review"));
  expect(offOrigin).toEqual([]);
});

test("empty places say what to do next, and a trial that could not be read can be tried again", async ({ page }) => {
  // A folder of jobs: the demo's trials as a job of the person's own, and a job folder with nothing in it.
  const JOB = "my-job";
  const jobsDir = join(workDir, "jobs-empty");
  mkdirSync(jobsDir, { recursive: true });
  writeDemo(jobsDir, JOB);
  mkdirSync(join(jobsDir, "empty-job"));
  const tool = await startTool([jobsDir, "--port", "8210-8219", "--notes-dir", join(workDir, "notes-empty")]);
  await page.goto(tool.openUrl);

  // A job with no trials.
  await page.goto(`${tool.origin}/jobs/empty-job`);
  const noTrials = page.locator('[data-review-empty="no-trials"]');
  await expect(noTrials).toContainText("This job has no trials.");
  await expect(noTrials.locator('[data-review-command="trajectory-review fetch <address> --job"]')).toBeVisible();
  await expect(noTrials.getByRole("link", { name: "What a job folder holds" })).toHaveAttribute("href", "/help#get-trials");
  for (const pageOfJob of ["review", "triage"]) {
    await page.goto(`${tool.origin}/jobs/empty-job/${pageOfJob}`);
    await expect(page.locator('[data-review-empty="no-trials"]')).toContainText("This job has no trials.");
  }

  // A trial with no trajectory: says what is missing and why, and the verdict still works.
  await page.goto(`${tool.origin}/jobs/${JOB}/trials/${NO_TRAJECTORY}`);
  const noTrajectory = page.locator('[data-review-empty="no-trajectory"]');
  await expect(noTrajectory).toContainText("stopped before the agent ran");
  await expect(noTrajectory.locator('[data-review-command="harbor hub trial download <trial-id> -o <dir> --overwrite"]')).toBeVisible();
  await page.locator("#review-verdict").selectOption("environment problem");
  await expect(page.locator("[data-review-notes-save]")).toHaveAttribute("data-review-notes-save", "saved");

  // A queue with no matches.
  await page.goto(`${tool.origin}/jobs/${JOB}/review?q=${encodeURIComponent("task:no-such-task")}`);
  const noMatch = page.locator('[data-review-empty="no-match"]');
  await expect(noMatch).toContainText("No trial matches this query.");
  await expect(noMatch).toContainText('Terms are joined with "and"');
  await noMatch.locator("[data-review-empty-clear]").click();
  await expect(page.locator("[data-review-queue-row]")).toHaveCount(9);
  await expect(page.locator('[data-review-empty="no-match"]')).toHaveCount(0);

  // A trial whose read failed says so, with the reason, and Retry reads it again: in the queue and in the job's list.
  let failing = true;
  await page.route(`**/api/jobs/${JOB}/trials/${PASSING}/trajectory*`, (route) => (failing ? route.fulfill({ status: 500, body: "boom" }) : route.continue()));
  for (const list of [`${tool.origin}/jobs/${JOB}/review`, `${tool.origin}/jobs/${JOB}`]) {
    failing = true;
    await page.goto(list);
    const failed = page.locator("[data-review-read-failed]");
    await expect(failed).toHaveCount(2); // the Failures cell and the Flags cell of that one trial
    await expect(failed.first()).toContainText("unreadable");
    await expect(failed.first()).toHaveAttribute("title", /could not be loaded \(HTTP 500\)/);
    failing = false;
    await failed.first().locator("[data-review-read-retry]").click();
    await expect(page.locator("[data-review-read-failed]")).toHaveCount(0);
    await expect(page.locator('[data-review-failures="1"]').first()).toBeVisible();
    // Retry did not open the trial: the list is still on screen.
    await expect(page).toHaveURL(list);
    // What was read is kept for the session, so the second list starts from a fresh page.
    await page.goto("about:blank");
  }
  // The same in the comparison against passing trials.
  failing = true;
  await page.goto(`${tool.origin}/compare-trials?a=${encodeURIComponent(`${JOB}/${FAILING}`)}`);
  const cohortFailed = page.locator("[data-review-cohort-failed]");
  await expect(cohortFailed).toContainText(PASSING);
  await expect(page.locator("[data-review-cohort-read]")).toContainText("Read 3 of the 4 passing trials found");
  failing = false;
  await cohortFailed.locator("[data-review-read-retry]").click();
  await expect(page.locator("[data-review-cohort-read]")).toContainText("Read 4 of the 4 passing trials found");
  await expect(page.locator("[data-review-cohort-failed]")).toHaveCount(0);
  await page.unroute(`**/api/jobs/${JOB}/trials/${PASSING}/trajectory*`);

  // The guide works on a person's own job too. A job that cannot support a lesson says so and offers the demo.
  await page.goto(`${tool.origin}/jobs/empty-job`);
  await expect(page.locator("[data-review-demo-badge]")).toHaveCount(0);
  await page.locator("[data-review-guide-button]").click();
  await expect(panel(page).locator("[data-review-guide-demo]")).toHaveCount(0);

  // No jobs at all: the folder was emptied after the tool started.
  renameSync(join(jobsDir, JOB), join(workDir, "moved-demo"));
  renameSync(join(jobsDir, "empty-job"), join(workDir, "moved-empty"));
  await page.goto(`${tool.origin}/`);
  const noJobs = page.locator('[data-review-empty="no-jobs"]');
  await expect(noJobs).toContainText("There are none here now");
  for (const command of ["trajectory-review fetch <address>", "harbor hub job download <job-id> -o <dir>", "trajectory-review --demo"]) {
    await expect(noJobs.locator(`[data-review-command="${command}"]`)).toBeVisible();
  }
  await expect(noJobs.getByRole("link", { name: "How to get trials, step by step" })).toHaveAttribute("href", "/help#get-trials");
});

test("a job that cannot support a lesson says so and offers the demo", async ({ page }) => {
  // A job of one passing trial: no failing trial, no pair to compare, no flag.
  const jobsDir = join(workDir, "jobs-small");
  const source = writeDemo(join(workDir, "small-source"));
  mkdirSync(join(jobsDir, "my-job"), { recursive: true });
  renameSync(join(source, PASSING), join(jobsDir, "my-job", PASSING));
  // Started on the trial folder itself, as after `harbor hub trial download`: the tool opens at the trial.
  const tool = await startTool([join(jobsDir, "my-job", PASSING), "--port", "8220-8229", "--notes-dir", join(workDir, "notes-small")]);
  await page.goto(tool.openUrl);
  await expect(page.locator("[data-review-strip]")).toBeVisible();
  await expect(page.locator("[data-review-demo-badge]")).toHaveCount(0);

  await page.locator("[data-review-guide-offer-take]").click();
  await expectCurrent(page, "get-trials", true);
  await expect(current(page)).toContainText("You already have a job open");

  await item(page, "strip").click();
  const missing = current(page).locator("[data-review-guide-missing]");
  await expect(missing).toContainText("Not possible on this job.");
  await expect(missing).toContainText("no trial that failed or ended with an error");
  await expect(missing.locator('[data-review-command="trajectory-review --demo"]')).toBeVisible();
  await expect(current(page).locator("[data-review-guide-go]")).toHaveCount(0);

  await item(page, "compare").click();
  await expect(current(page).locator("[data-review-guide-missing]")).toContainText("no failing trial and passing trial of the same task");
  await item(page, "flags").click();
  await expect(current(page).locator("[data-review-guide-missing]")).toContainText("None of this job's trials has a flag.");

  // Lessons the job can support work on it: search names the person's own trial and ticks.
  await item(page, "search").click();
  await expect(current(page)).toContainText(PASSING);
  await current(page).locator("[data-review-guide-go]").click();
  await page.locator("body").press("/");
  await page.getByLabel("Search this trial").fill("report");
  await expect(item(page, "search")).toHaveAttribute("data-review-guide-item-done", "");
});

test("on a share the guide works, hides what cannot apply, and keeps progress in the browser", async ({ page }) => {
  const data = join(workDir, "share-data");
  const folder = writeDemo(join(workDir, "share-source"));
  const added = uv(["trajectory-review-server", "user", "add", "alice", "--data", data]);
  const key = /(trv_[A-Za-z0-9_-]+)/.exec(added.stdout);
  if (!key) throw new Error(`No API key printed:\n${added.stdout}\n${added.stderr}`);
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const server = spawn("uv", ["run", "--project", LAUNCHER, "trajectory-review-server", "serve", "--data", data, "--port", String(port), "--public-url", origin], {
    env: { ...process.env, PYTHONUNBUFFERED: "1" },
  });
  started.push({ process: server, openUrl: origin, origin });
  await expect
    .poll(async () => {
      try {
        return (await fetch(`${origin}/healthz`)).ok;
      } catch {
        return false;
      }
    }, { timeout: 45_000 })
    .toBe(true);
  const shared = uv(["trajectory-review", "share", folder, "--visibility", "unlisted", "--yes"], { TRAJECTORY_REVIEW_SERVER: origin, TRAJECTORY_REVIEW_KEY: key[1] });
  const link = /(http:\/\/127\.0\.0\.1:\d+\/s\/[A-Za-z0-9_-]+)\/?/.exec(shared.stdout)?.[1];
  if (!link) throw new Error(`share printed no link:\n${shared.stdout}\n${shared.stderr}`);
  const prefix = new URL(link).pathname;

  const offOrigin = watchOffOrigin(page, origin);
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") writes.push(`${request.method()} ${request.url()}`);
  });
  await page.goto(`${link}/jobs/${DEMO_JOB}`);
  await expect(page.locator("tr", { hasText: FAILING })).toBeVisible();
  // A shared demo still says it is a demo.
  await expect(page.locator("[data-review-demo-badge]")).toHaveText("Demo: made-up trials");

  await page.locator("[data-review-guide-offer-take]").click();
  // The lessons about the tool on one's own computer are not offered: getting trials, sharing, scripting, fetching.
  await expect(panel(page).locator("[data-review-guide-item]")).toHaveCount(15);
  for (const hidden of ["get-trials", "share", "scripting", "fetch-next"]) await expect(item(page, hidden)).toHaveCount(0);
  await expectCurrent(page, "strip", false);
  await expect(panel(page).locator("[data-review-guide-home]")).toHaveText("Progress is kept in this browser only.");

  // "Take me there" stays inside the share, and the lesson ticks.
  // The strip lesson opens the trial at the top (the hash), where the strip is.
  await expect(current(page).locator("[data-review-guide-go]")).toHaveAttribute("href", `${prefix}/jobs/${DEMO_JOB}/trials/${FAILING}#strip`);
  await current(page).locator("[data-review-guide-go]").click();
  await expect(page).toHaveURL(`${link}/jobs/${DEMO_JOB}/trials/${FAILING}#strip`);
  await expect(page.locator("[data-review-strip]")).toBeInViewport();
  await page.locator("[data-review-strip] button").first().click();
  await expect(item(page, "strip")).toHaveAttribute("data-review-guide-item-done", "");
  // The notes lesson says where notes are kept on a share.
  await item(page, "notes").click();
  await expect(current(page)).toContainText("Notes stay in this browser");

  // Progress survives a reload, from the browser's own storage; nothing was written to the server.
  await page.reload();
  await expect(panel(page)).toBeVisible();
  await expect(item(page, "strip")).toHaveAttribute("data-review-guide-item-done", "");
  await expect(panel(page).locator("[data-review-guide-progress]")).toHaveText("1 of 15 done");
  expect(await page.evaluate(() => window.localStorage.getItem("review-prefs@1"))).toContain('"strip":true');
  expect(writes).toEqual([]);

  // Help on a share: the link stays inside it, and the page says where data is kept there.
  await page.locator("body").press("?");
  await expect(page).toHaveURL(`${link}/help`);
  await expect(page.locator('[data-review-help-data="share"]')).toContainText("kept in this browser only");
  await page.goto(`${link}/jobs/${DEMO_JOB}/trials/${FAILING}`);
  await page.locator('[data-review-strip] [data-review-help-link="strip"]').click();
  await expect(page).toHaveURL(`${link}/help#strip`);
  expect(offOrigin).toEqual([]);
});

test("one trial open in two tabs: each save merges what the other tab saved, and says so", async ({ context }) => {
  const notesDir = join(workDir, "notes-tabs");
  const tool = await startTool(["--demo", "--port", "8230-8239", "--notes-dir", notesDir]);
  const first = await context.newPage();
  await first.goto(tool.openUrl);
  const trial = `${tool.origin}/jobs/${DEMO_JOB}/trials/${PASSING}`;
  await first.goto(trial);
  const second = await context.newPage();
  await second.goto(trial);
  for (const page of [first, second]) await expect(page.locator("[data-review-strip]")).toBeVisible();

  const addNote = async (page: Page, step: number, text: string) => {
    await page.locator(`[data-review-step="${step}"] [data-review-add-note]`).click();
    await page.getByLabel("Note text").fill(text);
    await page.getByRole("button", { name: "Save note" }).click();
    await expect(page.locator("[data-review-notes-save]")).toHaveAttribute("data-review-notes-save", "saved");
  };
  const stored = () => JSON.parse(readFileSync(join(notesDir, DEMO_JOB, readdirSync(join(notesDir, DEMO_JOB))[0]), "utf8"));

  // Saves the notes folder refused because the other tab had saved first.
  const refused: string[] = [];
  for (const page of [first, second]) {
    page.on("response", (response) => {
      if (response.request().method() === "PUT" && response.status() === 409 && response.url().includes("/review-api/notes/")) refused.push(response.url());
    });
  }

  // Both tabs were opened before either wrote anything.
  await addNote(first, 2, "from the first tab");
  await first.locator("#review-verdict").selectOption("legitimate pass");
  await expect.poll(() => stored().verdict?.value).toBe("legitimate pass");

  // The second tab never saw that note. Its own save reads it first and keeps both.
  await addNote(second, 5, "from the second tab");
  await expect.poll(() => stored().notes.map((note: { text: string }) => note.text).sort()).toEqual(["from the first tab", "from the second tab"]);
  // The verdict set in the first tab and the note added in the second are both on disk.
  expect(stored().verdict.value).toBe("legitimate pass");
  // It went the safe way round: the second tab's first save was refused, not written over the first tab's.
  expect(refused).toHaveLength(1);
  // The second tab now shows the first tab's note and verdict, and says a merge happened.
  await expect(second.locator('[data-review-step="2"] [data-review-note]')).toContainText("from the first tab");
  await expect(second.locator("#review-verdict")).toHaveValue("legitimate pass");
  await second.locator("[data-review-notes-menu]").click();
  await expect(second.locator("[data-review-notes-message]")).toContainText("also open in another tab or window");
  await expect(second.locator("[data-review-notes-message]")).toContainText("1 note added");
  await second.keyboard.press("Escape");

  // And the other way round: the first tab's next save keeps the second tab's note.
  await addNote(first, 7, "a second one from the first tab");
  await expect.poll(() => stored().notes.length).toBe(3);
  await expect(first.locator('[data-review-step="5"] [data-review-note]')).toContainText("from the second tab");

  // A note deleted in one tab is not brought back by the other tab's next save.
  await first.locator('[data-review-step="2"] [data-review-note]').getByRole("button", { name: /delete/i }).click();
  await expect.poll(() => stored().notes.length).toBe(2);
  await addNote(second, 9, "one more from the second tab");
  await expect.poll(() => stored().notes.map((note: { text: string }) => note.text).sort()).toEqual(["a second one from the first tab", "from the second tab", "one more from the second tab"]);
  await expect(second.locator('[data-review-step="2"] [data-review-note]')).toHaveCount(0);
});

test("the step in the address survives a tab switch and a reload", async ({ page }) => {
  const tool = await startTool(["--demo", "--port", "8240-8249", "--notes-dir", join(workDir, "notes-step")]);
  await page.goto(tool.openUrl);
  // Opened from the review queue, so the address already carries the queue's own parameters.
  await page.goto(`${tool.origin}/jobs/${DEMO_JOB}/review?q=pass%3Afalse`);
  await page.locator(`[data-review-queue-row="${FAILING}"] a`).click();
  await expect(page.locator("[data-review-strip]")).toBeVisible();
  await expect(page.locator("[data-review-queue-bar]")).toBeVisible();

  const params = () => new URL(page.url()).searchParams;
  await page.locator("body").press("e");
  await page.locator("body").press("e");
  await expect(page.locator(".review-flash")).toHaveAttribute("data-review-step", "6");
  await expect.poll(() => params().get("reviewStep")).toBe("6");

  // A tab switch straight after a jump: both end up in the address, and the queue's parameters stay.
  await page.locator("body").press("e");
  await page.getByRole("tab", { name: "Files changed" }).click();
  await expect(page.locator("[data-review-files]")).toBeVisible();
  await expect.poll(() => `${params().get("reviewStep")} ${params().get("tab")} ${params().get("reviewQueue")} ${params().get("reviewQuery")}`).toBe("10 files job pass:false");
  await page.getByRole("tab", { name: "Verifier" }).click();
  await expect.poll(() => `${params().get("reviewStep")} ${params().get("tab")}`).toBe("10 verifier");

  // Back on the trajectory the page is at that step again, and the address still names it.
  await page.getByRole("tab", { name: "Trajectory" }).click();
  await expect(page.locator(".review-flash")).toHaveAttribute("data-review-step", "10");
  await expect(page.locator('[data-review-step="10"]')).toBeInViewport();
  await expect.poll(() => `${params().get("reviewStep")} ${params().get("tab")}`).toBe("10 null");
  await expect(page.locator('[data-review-tick="10"]')).toHaveClass(/ring-1/);
  // The queue bar is still there: the router saw the step go into the address and kept the rest.
  await expect(page.locator("[data-review-queue-place]")).toContainText("this is 1 of 4");

  // A reload while another tab is shown: the step is kept, and the trajectory opens at it.
  await page.getByRole("tab", { name: "Files changed" }).click();
  await expect.poll(() => params().get("tab")).toBe("files");
  await page.reload();
  await expect(page.locator("[data-review-files]")).toBeVisible();
  expect(params().get("reviewStep")).toBe("10");
  await page.getByRole("tab", { name: "Trajectory" }).click();
  await expect(page.locator(".review-flash")).toHaveAttribute("data-review-step", "10");
  await expect(page.locator('[data-review-step="10"]')).toBeInViewport();
  await expect.poll(() => params().get("reviewStep")).toBe("10");

  // The address bar's step is a working link, and "Copy link" still names the step it is asked for.
  await page.goto(`${tool.origin}/jobs/${DEMO_JOB}/trials/${FAILING}?reviewStep=7`);
  await expect(page.locator(".review-flash")).toHaveAttribute("data-review-step", "7");
  await page.locator('[data-review-copy-link="4"]').click();
  await expect.poll(() => params().get("reviewStep")).toBe("4");
});

test("a change made just before leaving is saved, and the browser asks before leaving only while something is unsaved", async ({ page }) => {
  const notesDir = join(workDir, "notes-leave");
  const tool = await startTool(["--demo", "--port", "8250-8259", "--notes-dir", notesDir]);
  await page.goto(tool.openUrl);
  const open = async (trial: string) => {
    await page.goto(`${tool.origin}/jobs/${DEMO_JOB}/trials/${trial}`);
    await expect(page.locator("[data-review-strip]")).toBeVisible();
  };
  const typeNote = async (step: number, text: string) => {
    await page.locator(`[data-review-step="${step}"] [data-review-add-note]`).click();
    await page.getByLabel("Note text").fill(text);
    await page.getByRole("button", { name: "Save note" }).click();
  };
  const saveState = page.locator("[data-review-notes-save]");
  const stored = (trial: string) => {
    const folder = join(notesDir, DEMO_JOB);
    const file = existsSync(folder) ? readdirSync(folder).find((name) => name.startsWith(trial)) : undefined;
    return file ? JSON.parse(readFileSync(join(folder, file), "utf8")) : null;
  };
  const texts = (trial: string) => (stored(trial)?.notes ?? []).map((note: { text: string }) => note.text);

  // --- the page is reloaded the moment a note is written, before the usual short wait is over ----------
  await open(PASSING);
  await typeNote(2, "written just before leaving");
  await page.reload();
  await expect(page.locator("[data-review-strip]")).toBeVisible();
  await expect(page.locator('[data-review-step="2"] [data-review-note]')).toContainText("written just before leaving");
  expect(texts(PASSING)).toEqual(["written just before leaving"]);

  // --- a change made while an earlier save is still on its way -----------------------------------------
  // The first save is held up and never arrives. The page is left while it waits; what is sent on the
  // way out holds both notes, and names both versions the stored document could be at.
  await open(FLAGGED);
  let held: (() => void) | undefined;
  let holdNext = true;
  const madeFrom: string[] = [];
  await page.route(`**/review-api/notes/${DEMO_JOB}/${FLAGGED}*`, async (route) => {
    if (route.request().method() === "PUT") madeFrom.push(route.request().headers()["x-review-version"] ?? "");
    if (route.request().method() !== "PUT" || !holdNext) return route.continue();
    holdNext = false;
    await new Promise<void>((release) => (held = release));
    await route.abort();
  });
  const firstSave = page.waitForRequest((request) => request.method() === "PUT" && request.url().includes(FLAGGED));
  await typeNote(2, "first note");
  await firstSave;
  await typeNote(3, "second note, written while the first was being saved");
  await page.reload();
  held?.();
  await expect(page.locator("[data-review-strip]")).toBeVisible();
  await page.unroute(`**/review-api/notes/${DEMO_JOB}/${FLAGGED}*`);
  await expect.poll(() => texts(FLAGGED).sort()).toEqual(["first note", "second note, written while the first was being saved"]);
  // It named both versions the stored document could have been at: before the save that was on its way, and after it.
  // (A request sent by a page that is closing is not shown to this test, so only its result is checked here.
  // That such a save may name two versions, and which the store then accepts, is tested with the store itself.)
  expect(madeFrom).toEqual(["none"]);
  await expect(page.locator('[data-review-step="3"] [data-review-note]')).toContainText("second note");

  // --- the browser asks before leaving only while something is unsaved ------------------------------------
  const asked: string[] = [];
  page.on("dialog", (dialog) => {
    asked.push(dialog.type());
    void dialog.dismiss();
  });
  // Everything is saved: the page leaves without a question.
  await page.evaluate(() => window.location.reload());
  await expect(page.locator("[data-review-strip]")).toBeVisible();
  expect(asked).toEqual([]);
  // A save that fails leaves a change unsaved: now the browser asks, and staying keeps the change on the page.
  await page.route(`**/review-api/notes/${DEMO_JOB}/${FLAGGED}*`, (route) =>
    route.request().method() === "PUT" ? route.fulfill({ status: 507, contentType: "application/json", body: '{"error":"The notes folder could not be written (disk full)."}' }) : route.continue(),
  );
  await typeNote(4, "not saved yet");
  await expect(saveState).toHaveAttribute("data-review-notes-save", "failed");
  await page.evaluate(() => window.location.reload());
  await expect.poll(() => asked).toEqual(["beforeunload"]);
  await expect(page.locator('[data-review-step="4"] [data-review-note]')).toContainText("not saved yet");
  // Once it is saved the question goes away again.
  await page.unroute(`**/review-api/notes/${DEMO_JOB}/${FLAGGED}*`);
  await page.locator("[data-review-notes-retry]").click();
  await expect(saveState).toHaveAttribute("data-review-notes-save", "saved");
  await page.evaluate(() => window.location.reload());
  await expect(page.locator('[data-review-step="4"] [data-review-note]')).toContainText("not saved yet");
  expect(asked).toEqual(["beforeunload"]);
  page.removeAllListeners("dialog");

  // --- a document too large to send while the page closes is saved at once, not after the short wait ---------
  // Browsers refuse a closing page's request over 64 KiB. Eight long notes are more than that.
  const LARGE = "fix-csv-totals__Kd9TnBv";
  const address = `${tool.origin}/review-api/notes/${DEMO_JOB}/${LARGE}?id=00000000-0000-4000-8000-00000000d103`;
  const large = {
    format: "review-notes@1",
    job: DEMO_JOB,
    trial: LARGE,
    trialId: "00000000-0000-4000-8000-00000000d103",
    notes: Array.from({ length: 8 }, (_, index) => ({ id: `long-${index}`, stepId: 2, text: `${index} `.padEnd(9_500, "x"), createdAt: "2026-03-03T10:00:00.000Z" })),
  };
  const seeded = await page.request.put(address, {
    headers: { "Content-Type": "application/json", "X-Requested-With": "trajectory-review", "X-Review-Version": "none", Origin: tool.origin },
    data: JSON.stringify(large),
  });
  expect(seeded.status()).toBe(200);
  expect(JSON.stringify(large).length).toBeGreaterThan(64 * 1024);

  const puts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "PUT" && request.url().includes("/review-api/notes/")) puts.push(request.url());
  });
  await open(LARGE);
  await expect(page.locator("[data-review-notes-menu]")).toHaveAttribute("data-review-notes-menu", "8");
  // The page's clock is stopped: a save that waits for a timer cannot happen until the clock is moved on.
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 60_000));
  await typeNote(5, "added to a large document");
  await expect.poll(() => texts(LARGE).length).toBe(9);
  expect(puts.filter((url) => url.includes(LARGE))).toHaveLength(1);

  // A small document on the same stopped clock waits, as it always did, and is saved when the wait is over.
  await page.clock.resume();
  await open("fix-csv-totals__Pb4GvNc");
  await page.clock.pauseAt(new Date(Date.now() + 120_000));
  await typeNote(2, "a small document waits a moment");
  await page.waitForTimeout(600);
  expect(puts.filter((url) => url.includes("Pb4GvNc"))).toHaveLength(0);
  await expect(saveState).toContainText("Saving");
  await page.clock.runFor(1_000);
  await expect.poll(() => texts("fix-csv-totals__Pb4GvNc")).toEqual(["a small document waits a moment"]);
});

test("totals name the trials with no pass or fail call, and a list of a task's trials says where it stopped", async ({ page }) => {
  // The demo's trials as a job of the person's own, with one reward that is neither 0 nor 1.
  const JOB = "graded-job";
  const jobsDir = join(workDir, "jobs-graded");
  mkdirSync(jobsDir, { recursive: true });
  const folder = writeDemo(jobsDir, JOB);
  const resultFile = join(folder, "rotate-logs__Rn6BfQa", "result.json");
  const result = JSON.parse(readFileSync(resultFile, "utf8"));
  result.verifier_result.rewards.reward = 0.5;
  writeFileSync(resultFile, JSON.stringify(result, null, 2));
  const tool = await startTool([folder, "--port", "8260-8269", "--notes-dir", join(workDir, "notes-graded")]);
  await page.goto(tool.openUrl);

  // A reward of 0.5 is not a pass and not a fail. It is counted as neither, and its value is shown.
  await page.goto(`${tool.origin}/jobs/${JOB}/review`);
  await expect(page.locator("[data-review-queue]")).toHaveAttribute("data-review-queue", "complete");
  await expect(page.locator('[data-review-queue-total="passed"]')).toHaveText("4 passed");
  await expect(page.locator('[data-review-queue-total="failed"]')).toHaveText("4 did not pass");
  await expect(page.locator('[data-review-queue-total="unknown"]')).toHaveText("1 with no pass or fail call: reward 0.5 (1)");
  // The rule in the tooltip is the library's own description of pass:.
  await expect(page.locator('[data-review-queue-total="unknown"]')).toHaveAttribute("title", new RegExp(QUERY_HELP.fields.find((field) => field.name === "pass")!.description.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  // Neither pass:true nor pass:false claims it.
  for (const [query, rows] of [["pass:true", 4], ["pass:false", 4]] as const) {
    await page.locator("[data-review-queue-query]").fill(query);
    await expect(page.locator("[data-review-queue-row]:not([data-review-queue-undecided])")).toHaveCount(rows);
  }

  // A task with more trials than are listed: the server says there are ten pages more than are read.
  await page.route("**/api/rollouts?*", async (route) => {
    const url = new URL(route.request().url());
    if (!url.searchParams.has("task")) return route.continue();
    const response = await route.fetch();
    const body = await response.json();
    const pageNumber = Number(url.searchParams.get("page"));
    if (pageNumber > 1) {
      // One more trial of the task on every later page: a failing one, so nothing has to be read for it.
      const extra = { ...body.items.find((row: { reward: number | null }) => row.reward === 0), name: `fix-csv-totals__more${pageNumber}`, id: null };
      body.items = [extra];
    }
    await route.fulfill({ response, json: { ...body, page: pageNumber, total: 2500, total_pages: 25 } });
  });
  await page.goto(`${tool.origin}/compare-trials?a=${encodeURIComponent(`${JOB}/${FAILING}`)}`);
  await expect(page.locator("[data-review-cohort]")).toHaveAttribute("data-review-cohort", "complete");
  const note = page.locator("[data-review-cohort-read] [data-review-task-cut-short]");
  await expect(note).toContainText("Only the first 14 of this task's 2,500 trials were listed.");
  await expect(page.locator("[data-review-partners] [data-review-task-cut-short]")).toContainText("The rest are not looked at here.");
});
