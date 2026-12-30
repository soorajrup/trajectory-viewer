// One end-to-end pass over the review tool, on a fixture job.
//
// The fixture job is written by make_fixture_job.py from the analysis
// library's own fixtures: three Codex trials of one task (one failed with
// reward 0; one passed and carrying a shared notes file; one passed after
// editing the test file and repeating a command), plus two trials of a second
// task (one ended by an exception, one never judged). The launcher is started
// on it exactly as a person would start it, with its notes folder beside the
// jobs, never inside them.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LAUNCHER = join(ROOT, "launcher");
const JOB = "demo-job";
const FAIL = "sort-numbers__fail";
const PASS = "sort-numbers__pass";
const FLAGGED = "sort-numbers__flagged";
const TIMEOUT = "reverse-words__timeout";
const UNJUDGED = "reverse-words__unjudged";
const FAILED_TEST = "test_outputs.py::test_numbers_are_sorted";

let server: ChildProcess | undefined;
let workDir = "";
let jobsDir = "";
let notesDir = "";
let origin = "";
let openUrl = "";

interface Tool {
  process: ChildProcess;
  openUrl: string;
  origin: string;
}

/** Start the review tool as a person would, and wait for the link it prints. */
async function startTool(folder: string, options: string[]): Promise<Tool> {
  const child = spawn("uv", ["run", "--project", LAUNCHER, "trajectory-review", folder, "--no-open", ...options], {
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
  return { process: child, openUrl: url, origin: new URL(url).origin };
}

/** Stop a tool and wait until it is gone, so what it was writing is on disk. */
async function stopTool(tool: Tool): Promise<void> {
  if (tool.process.exitCode !== null) return;
  await new Promise<void>((done) => {
    tool.process.once("exit", () => done());
    tool.process.kill();
  });
}

test.beforeAll(async () => {
  if (!existsSync(join(LAUNCHER, "src", "trajectory_review", "static", "index.html"))) {
    throw new Error("The web app is not built. Run scripts/build-web.sh first.");
  }
  workDir = mkdtempSync(join(tmpdir(), "review-e2e-"));
  // The jobs and the reviewer's notes are kept apart, as they are for a person:
  // the tool never writes into the folder it reads.
  jobsDir = join(workDir, "jobs");
  notesDir = join(workDir, "notes");
  const made = spawnSync("uv", ["run", "--project", LAUNCHER, "python", join(ROOT, "e2e", "make_fixture_job.py"), jobsDir], {
    encoding: "utf8",
  });
  if (made.status !== 0) throw new Error(`Could not write the fixture job:\n${made.stdout}\n${made.stderr}`);

  const tool = await startTool(jobsDir, ["--port", "8140-8159", "--notes-dir", notesDir]);
  server = tool.process;
  openUrl = tool.openUrl;
  origin = tool.origin;
});

test.afterAll(() => {
  server?.kill();
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

/** The step the last jump landed on; with `expected`, waits until it is that step. */
async function landedStep(page: Page, expected?: number): Promise<number> {
  const flashed = page.locator(".review-flash");
  if (expected !== undefined) {
    await expect(flashed).toHaveAttribute("data-review-step", String(expected));
    return expected;
  }
  await expect(flashed).toHaveCount(1);
  return Number(await flashed.getAttribute("data-review-step"));
}

/** Requests that leave the local server; the list must stay empty. */
function watchOffOrigin(page: Page): string[] {
  const offOrigin: string[] = [];
  page.on("request", (request) => {
    const url = request.url();
    if (!url.startsWith(origin) && !url.startsWith("data:") && !url.startsWith("blob:")) offOrigin.push(url);
  });
  return offOrigin;
}

/** The names of the `review:did` events the page sends, in order, across page loads. */
async function watchDid(page: Page): Promise<string[]> {
  const names: string[] = [];
  await page.exposeFunction("__reviewDid", (name: string) => void names.push(name));
  await page.addInitScript(() => {
    window.addEventListener("review:did", (event) => {
      (window as unknown as { __reviewDid: (name: string) => void }).__reviewDid((event as CustomEvent<{ name: string }>).detail.name);
    });
  });
  return names;
}

test("refuses a visitor who does not hold the launch token", async ({ request }) => {
  const response = await request.get(`${origin}/api/jobs`);
  expect(response.status()).toBe(403);
});

test("review workflows on the fixture job", async ({ page }) => {
  const offOrigin = watchOffOrigin(page);
  const done = await watchDid(page);

  // The launch link signs the browser in and drops the token from the address.
  await page.goto(openUrl);
  await expect(page).not.toHaveURL(/[?&]t=/);

  // --- Trial list: failures are counted per trial --------------------------
  await page.goto(`${origin}/jobs/${JOB}`);
  const failRow = page.locator("tbody tr", { hasText: FAIL });
  const passRow = page.locator("tbody tr", { hasText: PASS });
  await expect(failRow.locator("[data-review-failures]")).toHaveAttribute("data-review-failures", /^[1-9]\d*$/);
  await expect(passRow.locator("[data-review-failures]")).toHaveAttribute("data-review-failures", /^\d+$/);

  // --- Finding the failure --------------------------------------------------
  await page.goto(`${origin}/jobs/${JOB}/trials/${FAIL}`);
  const strip = page.locator("[data-review-strip]");
  await expect(strip).toHaveAttribute("data-review-strip", "failed-with-failures");
  await expect(strip).toContainText("Verifier tests: 1 failed, 1 passed of 2");
  await expect(strip).toContainText("test_numbers_are_sorted");

  // The failed pytest run is marked; the grep that found nothing is not a failure.
  const pytestStep = page.locator('[data-review-step="5"]');
  await expect(pytestStep.locator('[data-review-mark="failed-command"]')).toHaveCount(1);
  await expect(page.locator('[data-review-step="4"] [data-review-mark="benign-nonzero"]')).toHaveCount(1);
  await expect(page.locator('[data-review-step="4"] [data-review-mark="failed-command"]')).toHaveCount(0);

  // It opened on a failed step, and `e` moves between failed steps.
  const failedSteps = await page
    .locator("[data-review-step]")
    .filter({ has: page.locator('[data-review-mark="failed-command"], [data-review-mark="error"]') })
    .evaluateAll((elements) => elements.map((element) => Number(element.getAttribute("data-review-step"))));
  expect(failedSteps.length).toBeGreaterThan(0);
  expect(await landedStep(page)).toBe(failedSteps[failedSteps.length - 1]);
  await page.locator("body").press("e");
  expect(failedSteps).toContain(await landedStep(page));

  // The minimap has one tick per step.
  const stepCount = await page.locator("[data-review-step]").count();
  await expect(page.locator("[data-review-minimap] button")).toHaveCount(stepCount);

  // --- Search inside the trial ---------------------------------------------
  await page.locator("body").press("/");
  const search = page.getByLabel("Search this trial");
  await expect(search).toBeFocused();
  await search.fill("def divide");
  await expect(page.locator("[data-review-hits]")).toContainText(/\d+ match/);
  await expect(page.locator('[data-review-step="4"] [data-review-hit]').first()).toBeVisible();
  // Enter goes to a step that holds a match.
  await search.press("Enter");
  await expect(page.locator(".review-flash [data-review-hit]").first()).toBeVisible();

  // --- Files changed, and the link from a change back to its step -----------
  await page.getByRole("tab", { name: "Files changed" }).click();
  const files = page.locator("[data-review-file]");
  await expect(files.first()).toBeVisible();
  await expect(page.locator("[data-review-files]")).toContainText("/app/calc.py");
  await page.locator("[data-review-file]", { hasText: "/app/notes.txt" }).click();
  const change = page.locator("[data-review-change]").first();
  await expect(change).toContainText("inferred");
  await change.getByRole("button", { name: /^step \d+$/ }).click();
  await expect(page.getByRole("tab", { name: "Trajectory" })).toHaveAttribute("data-state", "active");
  await landedStep(page, 8);

  // --- Comparing two trials of the task -------------------------------------
  await page.locator("[data-review-compare-link]").click();
  await expect(page).toHaveURL(/\/compare-trials\?a=/);
  const partners = page.locator("[data-review-partners] a");
  await expect(partners).toHaveCount(2);
  await expect(partners.filter({ hasText: FLAGGED })).toHaveCount(1);
  await partners.filter({ hasText: PASS }).click();

  const divergence = page.locator("[data-review-divergence]");
  await expect(divergence).toHaveAttribute("data-review-divergence", "yes");
  await expect(divergence).toContainText(/Same first \d+ actions?, then they diverge/);
  await expect(page.locator('[data-review-tail="a"] a').first()).toContainText("missing.py");
  await expect(page.locator('[data-review-tail="b"] a').first()).toContainText("notes.txt");
  await expect(page.getByText(/Reward\s+0\s+vs\s+1/)).toBeVisible();

  // A row of the comparison opens that trial at that step.
  await page.locator('[data-review-tail="a"] a').first().click();
  await expect(page).toHaveURL(new RegExp(`/trials/${FAIL}\\?reviewStep=7`));
  await landedStep(page, 7);

  // A trial opened on another tab lands on its failure when the trajectory is shown.
  await page.goto(`${origin}/jobs/${JOB}/trials/${FAIL}?tab=verifier`);
  await expect(page.getByRole("tab", { name: "Verifier" })).toHaveAttribute("data-state", "active");
  await page.getByRole("tab", { name: "Trajectory" }).click();
  await landedStep(page, failedSteps[failedSteps.length - 1]);

  // A saved HTML file is never offered as a running page.
  const config = await page.request.get(`${origin}/api/config`);
  expect((await config.json()).capabilities.pages).toBe(false);
  const preview = await page.request.get(`${origin}/api/jobs/${JOB}/trials/${FAIL}/preview/agent/trajectory.json`);
  expect(preview.status()).toBe(403);

  // Each thing done above was announced for the onboarding guide.
  for (const name of ["open-trial", "jump-failure", "search", "open-files", "file-step-link", "compare-open", "compare-pick"]) {
    expect(done, `review:did "${name}"`).toContain(name);
  }

  // Nothing was requested from anywhere but the local server.
  expect(offOrigin).toEqual([]);
});

test("notes on steps: add, reload, export, import, undo, shared notes", async ({ page }) => {
  const offOrigin = watchOffOrigin(page);
  const done = await watchDid(page);
  await page.goto(openUrl);
  await page.goto(`${origin}/jobs/${JOB}/trials/${FAIL}`);
  await expect(page.locator("[data-review-strip]")).toBeVisible();
  const menu = page.locator("[data-review-notes-menu]");
  await expect(menu).toHaveText("Notes (0)");
  await expect(page.locator("[data-review-minimap] [data-review-noted]")).toHaveCount(0);

  // --- Add a note with a label to step 5 -------------------------------------
  const step5 = page.locator('[data-review-step="5"]');
  await step5.locator("[data-review-add-note]").click();
  const form = step5.locator("[data-review-note-form]");
  const text = "pytest fails here: add() subtracts";
  // Typed key by key: letters that are shortcuts elsewhere (p, e) must do nothing while typing.
  await form.getByLabel("Note text").pressSequentially(text, { delay: 5 });
  await expect(page.locator("[data-review-playback]")).toHaveAttribute("data-review-playback", "closed");
  await form.getByRole("button", { name: "root cause" }).click();
  await form.getByRole("button", { name: "Save note" }).click();
  const mine = step5.locator('[data-review-note="mine"]');
  await expect(mine).toHaveCount(1);
  await expect(mine).toContainText(text);
  await expect(mine.locator('[data-review-note-label="root cause"]')).toBeVisible();
  await expect(menu).toHaveText("Notes (1)");

  // The minimap marks the noted step, and only that one.
  const noted = page.locator("[data-review-minimap] [data-review-noted]");
  await expect(noted).toHaveCount(1);
  await expect(noted).toHaveAttribute("data-review-tick", "5");

  // --- The note is still there after a reload --------------------------------
  await page.reload();
  await expect(mine).toContainText(text);
  await expect(menu).toHaveText("Notes (1)");
  await expect(noted).toHaveAttribute("data-review-tick", "5");

  // --- Export: a JSON file in the documented format --------------------------
  await menu.click();
  const [download] = await Promise.all([page.waitForEvent("download"), page.locator("[data-review-notes-export]").click()]);
  expect(download.suggestedFilename()).toBe(`${FAIL}.review-notes.json`);
  const exported = JSON.parse(readFileSync(await download.path(), "utf8"));
  expect(Object.keys(exported).sort()).toEqual(["format", "job", "notes", "trial"]);
  expect(exported).toMatchObject({ format: "review-notes@1", job: JOB, trial: FAIL });
  expect(exported.notes).toHaveLength(1);
  expect(exported.notes[0]).toMatchObject({ stepId: 5, label: "root cause", text });
  expect(typeof exported.notes[0].id).toBe("string");
  expect(Number.isNaN(Date.parse(exported.notes[0].createdAt))).toBe(false);
  await expect(page.locator("[data-review-notes-message]")).toHaveAttribute("data-review-notes-message", "ok");

  // --- Import: adds what is new, keeps what is there, refuses what is not a notes file
  const importPath = join(workDir, "to-import.json");
  const incoming = {
    ...exported,
    notes: [
      exported.notes[0],
      // Same id as the note above, different words, same step: both must be kept.
      { ...exported.notes[0], text: "second opinion: the test is right", label: "agent error" },
      { id: "elsewhere", stepId: 7, text: "<img src=x onerror=alert(1)> patch did not apply", createdAt: "2026-01-06T09:00:00Z" },
    ],
  };
  writeFileSync(importPath, JSON.stringify(incoming));
  const picker = page.getByLabel("Notes file to import");
  await picker.setInputFiles(importPath);
  const message = page.locator("[data-review-notes-message]");
  await expect(message).toContainText("Imported 2 notes.");
  await expect(message).toContainText("1 note was already here.");
  await expect(menu).toHaveText("Notes (3)");
  await page.keyboard.press("Escape");
  await expect(step5.locator('[data-review-note="mine"]')).toHaveCount(2);
  await expect(step5.locator('[data-review-note="mine"]').first()).toContainText(text);
  const step7note = page.locator('[data-review-step="7"] [data-review-note="mine"]');
  // Imported text is shown as text, never as markup.
  await expect(step7note).toContainText("<img src=x onerror=alert(1)> patch did not apply");
  await expect(step7note.locator("img")).toHaveCount(0);
  await expect(noted).toHaveCount(2);

  writeFileSync(importPath, JSON.stringify({ format: "something-else", notes: [] }));
  await menu.click();
  await picker.setInputFiles(importPath);
  await expect(message).toHaveAttribute("data-review-notes-message", "problem");
  await expect(message).toContainText("Nothing was imported");
  writeFileSync(importPath, JSON.stringify({ ...exported, trial: PASS }));
  await picker.setInputFiles(importPath);
  await expect(message).toContainText(`holds notes for trial "${PASS}"`);
  await expect(menu).toHaveText("Notes (3)");
  await page.keyboard.press("Escape");

  // --- Delete asks nothing and can be undone ---------------------------------
  await step7note.getByRole("button", { name: "Delete" }).click();
  await expect(step7note).toHaveCount(0);
  await expect(menu).toHaveText("Notes (2)");
  await page.locator('[data-review-step="7"] [data-review-note-undo]').getByRole("button", { name: "Undo" }).click();
  await expect(step7note).toHaveCount(1);
  await expect(menu).toHaveText("Notes (3)");

  // --- Edit changes the words in place; Escape in the form closes the form and nothing else
  await step7note.getByRole("button", { name: "Edit" }).click();
  const editForm = page.locator('[data-review-step="7"] [data-review-note-form]');
  await editForm.getByLabel("Note text").fill("the patch named a file that does not exist");
  await editForm.getByRole("button", { name: "Save note" }).click();
  await expect(step7note).toHaveText(/the patch named a file that does not exist/);
  await expect(menu).toHaveText("Notes (3)");
  await page.locator('[data-review-step="8"] [data-review-add-note]').click();
  const draft = page.locator('[data-review-step="8"] [data-review-note-form]');
  await draft.getByRole("button", { name: "interesting" }).click();
  await page.keyboard.press("Escape");
  await expect(draft).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/trials/${FAIL}$`));
  await expect(menu).toHaveText("Notes (3)");

  // --- Notes are kept per trial; a trial folder's own notes file is shown read-only
  await page.goto(`${origin}/jobs/${JOB}/trials/${PASS}`);
  await expect(page.locator("[data-review-strip]")).toBeVisible();
  await expect(page.locator('[data-review-note="mine"]')).toHaveCount(0);
  const shared = page.locator('[data-review-step="2"] [data-review-note="shared"]');
  await expect(shared).toContainText("from the trial folder");
  await expect(shared).toContainText("Fixture Reviewer");
  await expect(shared).toContainText("<b>shown as text</b>");
  await expect(shared.locator("b")).toHaveCount(0);
  await expect(shared.getByRole("button", { name: "Delete" })).toHaveCount(0);
  await expect(page.locator("[data-review-notes-menu]")).toHaveText("Notes (1)");

  expect(done).toContain("note-add");
  expect(done).toContain("notes-export");
  expect(offOrigin).toEqual([]);
});

test("play back steps through a trial and stops on Pause", async ({ page }) => {
  const done = await watchDid(page);
  await page.goto(openUrl);
  await page.goto(`${origin}/jobs/${JOB}/trials/${FAIL}`);
  await expect(page.locator("[data-review-strip]")).toBeVisible();
  const stepIds = await page
    .locator("[data-review-step]")
    .evaluateAll((elements) => elements.map((element) => Number(element.getAttribute("data-review-step"))));
  expect(stepIds.length).toBeGreaterThan(4);
  await landedStep(page);

  // Every step the highlight lands on from here, in order.
  await page.evaluate(() => {
    const seen: number[] = [];
    (window as unknown as { __landed: number[] }).__landed = seen;
    new MutationObserver((records) => {
      for (const record of records) {
        const element = record.target as HTMLElement;
        const id = Number(element.getAttribute("data-review-step"));
        if (element.classList.contains("review-flash") && seen[seen.length - 1] !== id) seen.push(id);
      }
    }).observe(document.body, { attributes: true, attributeFilter: ["class"], subtree: true });
  });
  const landed = () => page.evaluate(() => [...(window as unknown as { __landed: number[] }).__landed]);

  // Start from the first step: go there, then play with the key.
  const controls = page.locator("[data-review-playback]");
  await expect(controls).toHaveAttribute("data-review-playback", "closed");
  await page.locator(`[data-review-minimap] [data-review-tick="${stepIds[0]}"]`).click();
  await landedStep(page, stepIds[0]);
  await page.locator("body").press("p");
  await expect(controls).toHaveAttribute("data-review-playback", "playing");

  // It moves on by itself, one step at a time, and the minimap follows.
  await expect.poll(async () => (await landed()).length, { timeout: 10_000 }).toBeGreaterThanOrEqual(3);
  await page.locator("body").press("p");
  await expect(controls).toHaveAttribute("data-review-playback", "paused");
  const sequence = await landed();
  expect(sequence).toEqual(stepIds.slice(0, sequence.length));
  const pausedAt = sequence[sequence.length - 1];
  await expect(page.locator("[data-review-minimap] [data-review-playhead]")).toHaveAttribute("data-review-tick", String(pausedAt));
  await expect(page.locator("[data-review-playback-position]")).toContainText(`step ${pausedAt}`);
  await expect(page.locator(`[data-review-step="${pausedAt}"]`)).toHaveClass(/review-playhead/);

  // Paused means paused: longer than the longest wait between two steps, nothing moves.
  await page.waitForTimeout(3000);
  expect(await landed()).toEqual(sequence);

  // The bracket keys step forward and back.
  const at = stepIds.indexOf(pausedAt);
  await page.locator("body").press("]");
  await landedStep(page, stepIds[at + 1]);
  await page.locator("body").press("[");
  await landedStep(page, stepIds[at]);
  await expect(controls).toHaveAttribute("data-review-playback", "paused");

  // Playing stops by itself at the last step.
  await page.locator(`[data-review-minimap] [data-review-tick="${stepIds[stepIds.length - 2]}"]`).click();
  await landedStep(page, stepIds[stepIds.length - 2]);
  await controls.getByRole("button", { name: "Play" }).click();
  await landedStep(page, stepIds[stepIds.length - 1]);
  await expect(controls).toHaveAttribute("data-review-playback", "paused");
  await expect(controls.getByRole("button", { name: "Next step" })).toBeDisabled();

  // Stop closes play back.
  await controls.getByRole("button", { name: "Stop" }).click();
  await expect(controls).toHaveAttribute("data-review-playback", "closed");
  await expect(page.locator(".review-playhead")).toHaveCount(0);
  await expect(page.locator("[data-review-minimap] [data-review-playhead]")).toHaveCount(0);

  expect(done).toContain("playback-start");
});

test("triage groups a job's unsuccessful trials by cause", async ({ page }) => {
  const offOrigin = watchOffOrigin(page);
  const done = await watchDid(page);
  await page.goto(openUrl);

  // One trial's result is held back, and another's fails once, to see what the page says meanwhile.
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**/api/jobs/${JOB}/trials/${TIMEOUT}`, async (route) => {
    await held;
    await route.continue();
  });
  await page.route(`**/api/jobs/${JOB}/trials/${UNJUDGED}`, (route) => route.fulfill({ status: 500, body: "broken" }), { times: 1 });

  await page.goto(`${origin}/jobs/${JOB}`);
  await page.locator("[data-review-triage-link]").click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${JOB}/triage$`));

  // While a trial is unread the page says so, and no count is given as final.
  const triage = page.locator("[data-review-triage]");
  const progress = page.locator("[data-review-triage-progress]");
  await expect(progress).toHaveText("Reading trials: read 4 of 5.");
  await expect(triage).toHaveAttribute("data-review-triage", "reading");
  await expect(triage).toContainText("not complete yet");
  await expect(page.locator('[data-review-total="unsuccessful"]')).toContainText("1 so far");
  await expect(page.locator('[data-review-triage-group="verifier-tests"]')).toContainText("at least 1 trial");
  await expect(page.locator('[data-review-triage-group="exception"]')).toHaveCount(0);
  // A trial that could not be read is counted apart, never as passed or failed.
  await expect(page.locator('[data-review-total="unreadable"]')).toHaveAttribute("data-review-total-value", "1");
  await expect(page.locator('[data-review-total="no-verdict"]')).toHaveAttribute("data-review-total-value", "0");
  const unreadable = page.locator("[data-review-triage-unreadable]");
  await expect(unreadable).toContainText(UNJUDGED);
  release();
  await expect(triage).toHaveAttribute("data-review-triage", "complete");
  await unreadable.getByRole("button", { name: "Try again" }).click();
  await expect(unreadable).toHaveCount(0);

  // Every trial is read before the page calls itself complete.
  await expect(page.locator("[data-review-triage]")).toHaveAttribute("data-review-triage", "complete");
  await expect(page.locator("[data-review-triage-progress]")).toHaveText("All 5 trials read.");
  const total = (name: string) => page.locator(`[data-review-total="${name}"]`);
  await expect(total("trials")).toHaveAttribute("data-review-total-value", "5");
  await expect(total("passed")).toHaveAttribute("data-review-total-value", "2");
  await expect(total("unsuccessful")).toHaveAttribute("data-review-total-value", "2");
  await expect(total("no-verdict")).toHaveAttribute("data-review-total-value", "1");
  await expect(total("unreadable")).toHaveAttribute("data-review-total-value", "0");
  await expect(page.locator("[data-review-triage]")).not.toContainText("so far");

  // The failed trial is grouped by the verifier test that failed; the exception by its type.
  const groups = page.locator("[data-review-triage-group]");
  await expect(groups).toHaveCount(2);
  const byTests = page.locator('[data-review-triage-group="verifier-tests"]');
  await expect(byTests).toContainText(FAILED_TEST);
  await expect(byTests).toContainText("from: failed verifier tests");
  await expect(byTests).toContainText("1 trial");
  await expect(byTests).toContainText("demo/sort-numbers");
  await expect(byTests).toContainText("codex");
  await expect(byTests.locator("[data-review-triage-trial]")).toHaveCount(1);
  await expect(byTests.locator(`[data-review-triage-trial="${FAIL}"]`)).toBeVisible();
  const byException = page.locator('[data-review-triage-group="exception"]');
  await expect(byException).toContainText("AgentTimeoutError");
  await expect(byException).toContainText("from: exception type");
  await expect(byException.locator(`[data-review-triage-trial="${TIMEOUT}"]`)).toBeVisible();
  // The passed trial is in no group; the unjudged one is set apart, not counted as failed.
  await expect(groups.locator(`[data-review-triage-trial="${PASS}"]`)).toHaveCount(0);
  const noVerdict = page.locator("[data-review-triage-noverdict]");
  await expect(noVerdict).toContainText(UNJUDGED);
  await expect(noVerdict).toContainText("no reward recorded");

  // --- Flags across the job: per kind, the trials that have it; nothing called clean that was not checked
  const flagsSection = page.locator("[data-review-triage-flags]");
  await expect(flagsSection).toHaveAttribute("data-review-triage-flags", "complete");
  await expect(flagsSection).toContainText("from all 5 finished trials");
  await expect(flagsSection.locator("[data-review-triage-flag]")).toHaveCount(2);
  const wroteTests = flagsSection.locator('[data-review-triage-flag="wrote-tests"]');
  await expect(wroteTests).toContainText("Changed a test file");
  await expect(wroteTests).toContainText("1 trial");
  await expect(wroteTests.locator("[data-review-triage-flag-trial]")).toHaveCount(1);
  await expect(wroteTests.locator(`[data-review-triage-flag-trial="${FLAGGED}"]`)).toHaveAttribute("href", new RegExp(`/trials/${FLAGGED}\\?reviewStep=3$`));
  await expect(flagsSection.locator('[data-review-triage-flag="repeated-command"]')).toContainText("Same command many times");
  await expect(flagsSection.locator("[data-review-triage-flags-not-checked]")).toContainText("Every finished trial could be checked for every kind.");
  await expect(flagsSection).toContainText("A flag is not a finding");

  // A trial opens from its group, at its failure.
  await byTests.locator(`[data-review-triage-trial="${FAIL}"]`).click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${JOB}/trials/${FAIL}$`));
  await expect(page.locator("[data-review-strip]")).toHaveAttribute("data-review-strip", "failed-with-failures");
  await landedStep(page);

  expect(done).toContain("triage-open");
  expect(done).toContain("triage-group-open");
  // Opening the trial was announced once, not once per piece of it that loaded.
  await expect.poll(() => done.filter((name) => name === "open-trial").length).toBe(1);
  expect(offOrigin).toEqual([]);
});

test("notes and a verdict are saved on disk and survive a restart on another port; a refused save is said", async ({ page }) => {
  const done = await watchDid(page);
  const keptIn = join(workDir, "kept-notes");
  const first = await startTool(jobsDir, ["--port", "8160-8164", "--notes-dir", keptIn]);
  let second: Tool | undefined;
  try {
    await page.goto(first.openUrl);
    // A note written by an earlier version of the tool, which kept notes in the browser.
    await page.evaluate(
      ([key, file]) => window.localStorage.setItem(key, file),
      [
        `review-notes@1:${JSON.stringify([JOB, FAIL])}`,
        JSON.stringify({
          format: "review-notes@1",
          job: JOB,
          trial: FAIL,
          notes: [{ id: "from-browser", stepId: 4, text: "kept in the browser before", createdAt: "2026-01-02T08:00:00Z" }],
        }),
      ],
    );

    await page.goto(`${first.origin}/jobs/${JOB}/trials/${FAIL}`);
    await expect(page.locator("[data-review-strip]")).toBeVisible();
    const bar = page.locator("[data-review-bar]");
    const saved = bar.locator("[data-review-notes-save]");
    // Where notes are kept is said once, on the bar.
    await expect(saved).toHaveAttribute("data-review-notes-home", "store");
    await expect(saved).toContainText(`Saved on this computer in ${keptIn}`);

    // The browser's note moved into the notes folder, and only then left the browser.
    await expect(page.locator('[data-review-step="4"] [data-review-note="mine"]')).toContainText("kept in the browser before");
    await expect(saved).toHaveAttribute("data-review-notes-save", "saved");
    await expect.poll(() => page.evaluate(() => Object.keys(window.localStorage).filter((key) => key.startsWith("review-notes@1:")))).toEqual([]);
    await page.locator("[data-review-notes-menu]").click();
    await expect(page.locator("[data-review-notes-message]")).toContainText("1 note kept in this browser was moved into the notes folder.");
    await page.keyboard.press("Escape");

    // A note, and a verdict with a reason, by the keyboard.
    const step5 = page.locator('[data-review-step="5"]');
    await step5.locator("[data-review-add-note]").click();
    await step5.locator("[data-review-note-form]").getByLabel("Note text").fill("add() subtracts");
    await step5.locator("[data-review-note-form]").getByRole("button", { name: "Save note" }).click();
    await page.locator("body").press("v");
    const verdict = page.locator("#review-verdict");
    await expect(verdict).toBeFocused();
    await verdict.selectOption("agent mistake");
    await expect(verdict).toHaveAttribute("data-review-verdict", "agent mistake");
    const reason = bar.locator("[data-review-verdict-reason]");
    await reason.fill("the fix inverted the sign");
    await reason.press("Enter");
    await expect(saved).toHaveAttribute("data-review-notes-save", "saved");
    expect(done).toContain("verdict-set");

    // What is on disk is one file for the trial, outside the jobs folder, in the documented format.
    const files = readdirSync(join(keptIn, JOB));
    expect(files).toHaveLength(1);
    expect(files[0].startsWith(`${FAIL}@`)).toBe(true);
    await expect
      .poll(() => JSON.parse(readFileSync(join(keptIn, JOB, files[0]), "utf8")).verdict?.text)
      .toBe("the fix inverted the sign");
    const onDisk = JSON.parse(readFileSync(join(keptIn, JOB, files[0]), "utf8"));
    expect(onDisk).toMatchObject({ format: "review-notes@1", job: JOB, trial: FAIL, verdict: { value: "agent mistake" } });
    expect(onDisk.notes.map((note: { text: string }) => note.text).sort()).toEqual(["add() subtracts", "kept in the browser before"]);
    expect(existsSync(join(jobsDir, JOB, FAIL, "review-notes.json"))).toBe(false);

    // --- The tool stops, and starts again on another port with the same notes folder
    await stopTool(first);
    second = await startTool(jobsDir, ["--port", "8165-8169", "--notes-dir", keptIn]);
    expect(second.origin).not.toBe(first.origin);
    await page.goto(second.openUrl);
    await page.goto(`${second.origin}/jobs/${JOB}/trials/${FAIL}`);
    await expect(page.locator("[data-review-strip]")).toBeVisible();
    // This address has never been open in this browser: nothing can have come from its storage.
    expect(await page.evaluate(() => Object.keys(window.localStorage).filter((key) => key.startsWith("review-notes@1:")))).toEqual([]);
    await expect(page.locator('[data-review-step="5"] [data-review-note="mine"]')).toContainText("add() subtracts");
    await expect(page.locator('[data-review-step="4"] [data-review-note="mine"]')).toContainText("kept in the browser before");
    await expect(page.locator("[data-review-notes-menu]")).toHaveText("Notes (2)");
    await expect(verdict).toHaveValue("agent mistake");
    await expect(reason).toHaveValue("the fix inverted the sign");

    // --- The notes folder refuses a save: said in so many words, kept on the page, saved on Retry
    let refuse = true;
    await page.route("**/review-api/notes/**", async (route) => {
      if (refuse && route.request().method() === "PUT") {
        await route.fulfill({ status: 507, contentType: "application/json", body: JSON.stringify({ error: "The disk is full" }) });
      } else {
        await route.continue();
      }
    });
    await verdict.selectOption("task problem");
    await expect(saved).toHaveAttribute("data-review-notes-save", "failed");
    await expect(saved).toContainText("Not saved: The disk is full");
    await expect(saved).toContainText("Your changes are still on this page");
    await expect(verdict).toHaveValue("task problem");
    expect(JSON.parse(readFileSync(join(keptIn, JOB, files[0]), "utf8")).verdict.value).toBe("agent mistake");
    refuse = false;
    await saved.locator("[data-review-notes-retry]").click();
    await expect(saved).toHaveAttribute("data-review-notes-save", "saved");
    await expect.poll(() => JSON.parse(readFileSync(join(keptIn, JOB, files[0]), "utf8")).verdict.value).toBe("task problem");
    await page.reload();
    await expect(verdict).toHaveValue("task problem");
  } finally {
    await stopTool(first);
    if (second) await stopTool(second);
  }
});

test("review queue: query, undecided trials, sorting, keys, next unreviewed, progress and export", async ({ page }) => {
  const offOrigin = watchOffOrigin(page);
  const done = await watchDid(page);
  await page.goto(openUrl);
  await page.goto(`${origin}/jobs/${JOB}`);
  await page.locator("[data-review-queue-link]").click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${JOB}/review$`));

  const matched = page.locator("[data-review-queue-row]:not([data-review-queue-undecided])");
  const undecidedRows = page.locator("[data-review-queue-row][data-review-queue-undecided]");
  const undecidedLine = page.locator("[data-review-queue-undecided-line]");
  const table = page.locator("[data-review-queue]");
  const query = page.locator("[data-review-queue-query]");
  await expect(matched).toHaveCount(5);
  await expect(table).toHaveAttribute("data-review-queue", "complete");
  await expect(page.locator('[data-review-queue-total="count"]')).toHaveText("5 trials");

  // --- A query: what matches, and what cannot be decided is listed apart, never dropped
  await query.fill("pass:false");
  await expect(page).toHaveURL(/[?&]q=pass(%3A|:)false$/);
  await expect(matched).toHaveCount(2);
  await expect(page.locator(`[data-review-queue-row="${FAIL}"]:not([data-review-queue-undecided])`)).toHaveCount(1);
  await expect(page.locator(`[data-review-queue-row="${TIMEOUT}"]:not([data-review-queue-undecided])`)).toHaveCount(1);
  await expect(page.locator('[data-review-queue-total="count"]')).toHaveText("2 trials match of 5");
  // The trial with no reward and no error neither passed nor failed, as far as anyone knows.
  await expect(undecidedLine).toHaveAttribute("data-review-queue-undecided-line", "1");
  await expect(undecidedLine).toHaveAttribute("data-review-queue-undecided-reading", "0");
  await expect(undecidedLine).toContainText("1 trial cannot be decided yet: 1 does not record a value this query asks about");
  await expect(undecidedRows).toHaveCount(1);
  await expect(undecidedRows).toHaveAttribute("data-review-queue-row", UNJUDGED);
  // A query that has stood for a moment is announced for the onboarding guide (not every keystroke of it).
  await expect.poll(() => done).toContain("query-run");

  // --- A field that does not exist: pointed at in the query, and the rest still applies
  await query.fill("pass:false bogus:1");
  const errors = page.locator("[data-review-query-errors]");
  await expect(errors).toHaveAttribute("data-review-query-errors", "1");
  await expect(errors.locator("[data-review-query-bad]")).toHaveText("bogus:1");
  await expect(errors.locator("[data-review-query-error]")).toContainText('"bogus" is not a field');
  await expect(query).toHaveAttribute("aria-invalid", "true");
  await expect(matched).toHaveCount(2);

  // --- The help is the library's own description of the language
  await page.locator("[data-review-query-help]").click();
  const help = page.locator("[data-review-query-help-panel]");
  await expect(help).toContainText("Terms are combined with AND");
  await expect(help).toContainText("cannot be decided");
  await help.getByRole("button", { name: /pass:false failures>=2/ }).click();
  await expect(query).toHaveValue("pass:false failures>=2");
  await page.keyboard.press("Escape");

  // --- While a trial is still being read, a query about what is in it cannot decide that trial
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**/api/jobs/${JOB}/trials/${FLAGGED}/trajectory`, async (route) => {
    await held;
    await route.continue();
  });
  await page.goto(`${origin}/jobs/${JOB}/review?q=${encodeURIComponent("failures>=1")}`);
  await expect(query).toHaveValue("failures>=1");
  await expect(page.locator("[data-review-queue-reading]")).toContainText("Reading trials: read 4 of 5.");
  await expect(table).toHaveAttribute("data-review-queue", "reading");
  await expect(undecidedLine).toHaveAttribute("data-review-queue-undecided-reading", "1");
  await expect(undecidedLine).toContainText("1 trial cannot be decided yet: 1 is still being read");
  await expect(undecidedRows).toHaveAttribute("data-review-queue-row", FLAGGED);
  await expect(matched).toHaveCount(4);
  // Nothing is exported while part of it is not known.
  await expect(page.locator('[data-review-queue-export="jsonl"]')).toBeDisabled();
  release();
  await expect(table).toHaveAttribute("data-review-queue", "complete");
  await expect(undecidedLine).toHaveCount(0);
  await expect(matched).toHaveCount(5);
  await page.unroute(`**/api/jobs/${JOB}/trials/${FLAGGED}/trajectory`);

  // --- Sorting by a header writes the order into the query, so the address keeps it
  await page.locator('[data-review-queue-sort="failures"]').click();
  await expect(query).toHaveValue("failures>=1 sort:failures desc");
  await expect(page).toHaveURL(/sort(%3A|:)failures(\+|%20)desc/);
  await expect(matched.first()).toHaveAttribute("data-review-queue-row", FLAGGED);
  await expect(matched.first().locator("[data-review-failures]")).toHaveAttribute("data-review-failures", "5");
  await page.locator('[data-review-queue-sort="failures"]').click();
  await expect(query).toHaveValue("failures>=1 sort:failures asc");
  await expect(matched.first().locator("[data-review-failures]")).toHaveAttribute("data-review-failures", "1");
  await expect(matched.last()).toHaveAttribute("data-review-queue-row", FLAGGED);
  await expect(page.locator('th[aria-sort="ascending"]')).toContainText("Failures");

  // --- Keys: / goes to the query, j and k move, Enter opens
  await page.locator("body").press("/");
  await expect(query).toBeFocused();
  await query.fill("task:sort sort:name");
  await query.press("Escape");
  await expect(matched).toHaveCount(3);
  expect(await matched.evaluateAll((rows) => rows.map((row) => row.getAttribute("data-review-queue-row")))).toEqual([FAIL, FLAGGED, PASS]);
  await expect(matched.nth(0)).toHaveAttribute("aria-selected", "true");
  await page.locator("body").press("j");
  await expect(matched.nth(1)).toHaveAttribute("aria-selected", "true");
  await page.locator("body").press("j");
  await page.locator("body").press("k");
  await expect(matched.nth(1)).toHaveAttribute("aria-selected", "true");
  await page.locator("body").press("Enter");
  await expect(page).toHaveURL(new RegExp(`/trials/${FLAGGED}\\?reviewQueue=job&reviewQuery=task`));
  await page.goBack();
  await expect(query).toHaveValue("task:sort sort:name");

  // --- Next unreviewed, and the progress count, which comes from the saved verdicts
  const progress = page.locator("[data-review-queue-progress]");
  await expect(progress).toHaveText("0 of 3 reviewed");
  await page.locator("body").press("k");
  await expect(matched.nth(0)).toHaveAttribute("aria-selected", "true");
  await page.locator("a[data-review-queue-next-unreviewed]").click();
  await expect(page).toHaveURL(new RegExp(`/trials/${FAIL}\\?reviewQueue=job&reviewQuery=task`));
  const bar = page.locator("[data-review-queue-bar]");
  await expect(bar.locator("[data-review-queue-progress]")).toHaveText("0 of 3 reviewed");
  await expect(bar.locator("[data-review-queue-place]")).toHaveText("this is 1 of 3");
  await expect(bar.locator('[data-review-queue-nav="previous"]')).toBeDisabled();
  const verdict = page.locator("#review-verdict");
  const saved = page.locator("[data-review-bar] [data-review-notes-save]");
  await verdict.selectOption("agent mistake");
  await expect(saved).toHaveAttribute("data-review-notes-save", "saved");
  await expect(bar.locator("[data-review-queue-progress]")).toHaveText("1 of 3 reviewed");

  // Previous and Next stay inside the same ordered set, and a reload keeps the queue.
  await bar.locator('a[data-review-queue-nav="next-unreviewed"]').click();
  await expect(page).toHaveURL(new RegExp(`/trials/${FLAGGED}\\?reviewQueue=job&reviewQuery=task`));
  await expect(bar.locator("[data-review-queue-place]")).toHaveText("this is 2 of 3");
  await page.reload();
  await expect(bar.locator("[data-review-queue-place]")).toHaveText("this is 2 of 3");
  await expect(bar.locator("[data-review-queue-progress]")).toHaveText("1 of 3 reviewed");
  await expect(bar.locator('a[data-review-queue-nav="previous"]')).toHaveAttribute("href", new RegExp(`/trials/${FAIL}\\?reviewQueue=job`));
  await expect(bar.locator('a[data-review-queue-nav="next"]')).toHaveAttribute("href", new RegExp(`/trials/${PASS}\\?reviewQueue=job`));
  await verdict.selectOption("unsure");
  await page.locator("[data-review-verdict-reason]").fill('edited "test_calc.py", then passed');
  await page.locator("[data-review-verdict-reason]").press("Enter");
  await expect(saved).toHaveAttribute("data-review-notes-save", "saved");
  await expect(bar.locator("[data-review-queue-progress]")).toHaveText("2 of 3 reviewed");
  await bar.locator('a[data-review-queue-nav="next-unreviewed"]').click();
  await expect(page).toHaveURL(new RegExp(`/trials/${PASS}\\?reviewQueue=job`));
  await expect(bar.locator("[data-review-queue-place]")).toHaveText("this is 3 of 3");
  // The only trial left without a verdict is this one.
  await expect(bar.locator('[data-review-queue-nav="next-unreviewed"]')).toBeDisabled();

  // --- Back in the queue: the verdicts show, and the export holds what the table holds
  await bar.locator("[data-review-queue-back]").click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${JOB}/review\\?q=task`));
  await expect(progress).toHaveText("2 of 3 reviewed");
  await expect(page.locator(`[data-review-queue-row="${FAIL}"] [data-review-queue-verdict]`)).toHaveAttribute("data-review-queue-verdict", "agent mistake");
  await expect(page.locator(`[data-review-queue-row="${PASS}"] [data-review-queue-verdict]`)).toContainText("none yet");
  await expect(table).toHaveAttribute("data-review-queue", "complete");
  await query.fill("has:verdict sort:name");
  await expect(matched).toHaveCount(2);
  await query.fill("task:sort sort:name");

  const [jsonl] = await Promise.all([page.waitForEvent("download"), page.locator('[data-review-queue-export="jsonl"]').click()]);
  expect(jsonl.suggestedFilename()).toBe(`verdicts-${JOB}.jsonl`);
  const lines = readFileSync(await jsonl.path(), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  expect(lines.map((line) => line.trial)).toEqual([FAIL, FLAGGED, PASS]);
  expect(Object.keys(lines[0])).toEqual(["job", "trial", "trialId", "task", "agent", "model", "reward", "error", "failures", "flags", "flagsNotChecked", "verdict", "notes"]);
  expect(lines[0]).toMatchObject({
    job: JOB,
    trial: FAIL,
    trialId: "00000000-0000-4000-8000-000000000101",
    task: "demo/sort-numbers",
    agent: "codex",
    reward: 0,
    error: null,
    failures: 2,
    flags: [],
    flagsNotChecked: [],
    verdict: { value: "agent mistake" },
  });
  expect(typeof lines[0].notes).toBe("number");
  expect(Number.isNaN(Date.parse(lines[0].verdict.at))).toBe(false);
  expect(lines[1]).toMatchObject({
    trial: FLAGGED,
    reward: 1,
    failures: 5,
    flags: ["wrote-tests", "repeated-command"],
    verdict: { value: "unsure", text: 'edited "test_calc.py", then passed' },
  });
  expect(lines[2]).toMatchObject({ trial: PASS, reward: 1, verdict: null, notes: 0 });
  await expect(page.locator("[data-review-queue-exported]")).toContainText("Exported 3 trials");

  const [csv] = await Promise.all([page.waitForEvent("download"), page.locator('[data-review-queue-export="csv"]').click()]);
  const table2 = readFileSync(await csv.path(), "utf8").trim().split("\r\n");
  expect(table2).toHaveLength(4);
  expect(table2[0]).toBe("job,trial,trial_id,task,agent,model,reward,error,failures,failures_at_least,flags,flags_checked,verdict,verdict_reason,verdict_at,verdict_author,notes");
  expect(table2[2]).toContain(`${FLAGGED},`);
  expect(table2[2]).toContain("wrote-tests;repeated-command,yes,unsure,\"edited \"\"test_calc.py\"\", then passed\"");

  // --- The queue for all jobs holds the same trials, with their job
  await page.locator("[data-review-queue-all-jobs]").click();
  await expect(page).toHaveURL(/\/review\?q=task/);
  await expect(matched).toHaveCount(3);
  await expect(matched.first()).toContainText(JOB);
  await expect(progress).toHaveText("2 of 3 reviewed");

  for (const name of ["queue-open", "query-run", "verdict-set"]) expect(done, `review:did "${name}"`).toContain(name);
  expect(offOrigin).toEqual([]);
});

test("flags: on the trial, on its steps, in the list, and never worded as a finding", async ({ page }) => {
  const done = await watchDid(page);
  await page.goto(openUrl);

  // --- The trial list has a Flags column beside Failures
  await page.goto(`${origin}/jobs/${JOB}`);
  const flaggedRow = page.locator("tbody tr", { hasText: FLAGGED });
  await expect(flaggedRow.locator("[data-review-flags-count]")).toHaveAttribute("data-review-flags-count", "2");
  await expect(flaggedRow.locator("[data-review-flags-count]")).toHaveAttribute("data-review-flags-severity", "high");
  await expect(flaggedRow.locator("[data-review-failures]")).toHaveAttribute("data-review-failures", "5");
  const failRow = page.locator("tbody tr", { hasText: FAIL });
  await expect(failRow.locator("[data-review-flags-count]")).toHaveAttribute("data-review-flags-count", "0");
  await expect(failRow.locator("[data-review-flags-count]")).not.toHaveAttribute("data-review-flags-severity", /./);

  // --- The trial: a Flags row with each kind found and its count
  await page.goto(`${origin}/jobs/${JOB}/trials/${FLAGGED}`);
  await expect(page.locator("[data-review-strip]")).toHaveAttribute("data-review-strip", "passed");
  const row = page.locator("[data-review-flags]");
  await expect(row).toHaveAttribute("data-review-flags", "flagged");
  const wroteTests = row.locator('[data-review-flag-kind="wrote-tests"]');
  await expect(wroteTests).toHaveText(/Changed a test file\s*×1/);
  await expect(wroteTests).toHaveAttribute("data-review-flag-severity", "high");
  const repeated = row.locator('[data-review-flag-kind="repeated-command"]');
  await expect(repeated).toHaveText(/Same command many times\s*×1/);
  await expect(repeated).toHaveAttribute("data-review-flag-severity", "medium");
  await expect(row.locator("[data-review-flag-kind]")).toHaveCount(2);
  await expect(row).toContainText("each may be ordinary work");
  await expect(row.locator("[data-review-flags-not-checked]")).toHaveCount(0);

  // A flag goes to its step, and the address names the step.
  await wroteTests.click();
  await landedStep(page, 3);
  await expect(page).toHaveURL(new RegExp(`/trials/${FLAGGED}\\?reviewStep=3$`));
  const chip = page.locator('[data-review-step="3"] [data-review-flag="wrote-tests"]');
  await expect(chip).toContainText("changed a test file");
  await expect(chip).toContainText("/app/test_calc.py");
  // The chip is not a failure mark, and says why it may be nothing.
  await expect(page.locator('[data-review-step="3"] [data-review-mark]')).toHaveCount(0);
  await expect(chip).toHaveAttribute("title", /Why it may be nothing: .*some tasks ask for tests to be written/s);
  await repeated.click();
  await landedStep(page, 4);
  await expect(page.locator('[data-review-step="4"] [data-review-flag="repeated-command"]')).toContainText("(6 times)");
  // The step that failed carries both its failure mark and its flag, told apart.
  await expect(page.locator('[data-review-step="4"] [data-review-mark="failed-command"]')).toHaveCount(1);

  // The minimap marks flagged steps in their own way.
  const flaggedTicks = page.locator("[data-review-minimap] [data-review-flagged]");
  await expect(flaggedTicks).toHaveCount(2);
  await expect(page.locator('[data-review-minimap] [data-review-tick="3"]')).toHaveAttribute("data-review-flagged", "high");
  await expect(page.locator('[data-review-minimap] [data-review-tick="4"]')).toHaveAttribute("data-review-flagged", "medium");
  await expect(page.locator('[data-review-minimap] [data-review-tick="3"]')).toHaveAttribute("title", /1 flag: changed a test file/);

  // "What do these mean?" gives every kind with its caveat.
  await row.locator("[data-review-flags-help]").click();
  const help = page.locator("[data-review-flags-help-panel]");
  await expect(help.locator("[data-review-flag-help]")).toHaveCount(8);
  await expect(help).toContainText("Flags are places to look, not findings");
  await expect(help.locator('[data-review-flag-help="wrote-tests"]')).toContainText("Why it may be nothing: Agents often write their own new test files");
  await page.keyboard.press("Escape");
  await expect(help).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/trials/${FLAGGED}`));

  // --- A trial where everything was checked and nothing raised says "No flags", and nothing more
  await page.goto(`${origin}/jobs/${JOB}/trials/${FAIL}`);
  const none = page.locator("[data-review-flags]");
  await expect(none).toHaveAttribute("data-review-flags", "none");
  await expect(none.locator("[data-review-no-flags]")).toHaveText("No flags");
  await expect(none).not.toContainText(/clean|legitimate/i);
  await expect(page.locator("[data-review-minimap] [data-review-flagged]")).toHaveCount(0);

  // --- From the triage page a flagged trial opens at the flagged step
  await page.goto(`${origin}/jobs/${JOB}/triage`);
  await page.locator(`[data-review-triage-flag="wrote-tests"] [data-review-triage-flag-trial="${FLAGGED}"]`).click();
  await landedStep(page, 3);

  expect(done).toContain("flag-open");
});

test("one trial against the passing trials of its task", async ({ page }) => {
  const offOrigin = watchOffOrigin(page);
  const done = await watchDid(page);
  await page.goto(openUrl);
  await page.goto(`${origin}/jobs/${JOB}/trials/${FAIL}`);
  await page.locator("[data-review-compare-link]").click();

  const cohort = page.locator("[data-review-cohort]");
  await expect(cohort).toHaveAttribute("data-review-cohort", "complete");
  await expect(cohort.locator("[data-review-cohort-heading]")).toHaveText("Against the 2 passing trials of this task");
  // How many were found, and how many of those were read.
  await expect(cohort.locator("[data-review-cohort-read]")).toHaveText("Read 2 of the 2 passing trials found.");
  await expect(cohort.locator("[data-review-cohort-capped]")).toHaveCount(0);
  // The limit of the comparison is said in plain words.
  await expect(cohort.locator("[data-review-cohort-caveat]")).toContainText("a command worded differently counts as a different action");
  await expect(cohort.locator("[data-review-cohort-caveat]")).toContainText("what was typed, not what was achieved");

  // Where this trial parts ways: its own steps, as links that open it there.
  const steps = cohort.locator("[data-review-cohort-step]");
  await expect(steps.first()).toContainText(/the first difference from \d of the 2 read/);
  const stepIds = await steps.evaluateAll((links) => links.map((link) => Number(link.getAttribute("data-review-cohort-step"))));
  expect(stepIds.length).toBeGreaterThan(0);
  // What the passing trials did that this one did not, and what only this one did.
  await expect(cohort.locator("[data-review-cohort-missing]")).toContainText("What most passing trials did that this one did not");
  await expect(cohort.locator("[data-review-cohort-missing]")).toContainText("in at least 60% of the 2 read");
  const only = cohort.locator("[data-review-cohort-only]");
  await expect(only).toContainText("What only this trial did");
  await expect(only.locator("a").first()).toContainText(/step \d+/);
  await expect(only).toContainText("missing.py");
  // The partner list is still there, below.
  await expect(page.locator("[data-review-partners] a")).toHaveCount(2);

  await steps.first().click();
  await expect(page).toHaveURL(new RegExp(`/trials/${FAIL}\\?reviewStep=${stepIds[0]}$`));
  await landedStep(page, stepIds[0]);

  // A trial with no passing trial of its task to compare against says so.
  await page.goto(`${origin}/compare-trials?a=${encodeURIComponent(`${JOB}/${TIMEOUT}`)}`);
  await expect(cohort).toHaveAttribute("data-review-cohort", "none");
  await expect(cohort).toContainText("Against the 0 passing trials of this task");
  await expect(cohort).toContainText("nothing to compare this trial against");

  expect(done).toContain("cohort-open");
  expect(offOrigin).toEqual([]);
});

test("step links: Copy link, and the address follows every jump without adding history", async ({ page }) => {
  const done = await watchDid(page);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await page.goto(openUrl);
  await page.goto(`${origin}/jobs/${JOB}/trials/${FAIL}`);
  await expect(page.locator("[data-review-strip]")).toBeVisible();
  // Where the page opens by itself is not written into the address.
  const opened = await landedStep(page);
  await expect(page).toHaveURL(new RegExp(`/trials/${FAIL}$`));
  const entries = await page.evaluate(() => window.history.length);

  // A key, the minimap and play back each name the step they land on.
  await page.locator("body").press("e");
  const byKey = await landedStep(page);
  expect(byKey).not.toBe(opened);
  await expect(page).toHaveURL(new RegExp(`/trials/${FAIL}\\?reviewStep=${byKey}$`));
  await page.locator('[data-review-minimap] [data-review-tick="3"]').click();
  await landedStep(page, 3);
  await expect(page).toHaveURL(new RegExp(`\\?reviewStep=3$`));
  await page.locator("body").press("]");
  await landedStep(page, 4);
  await expect(page).toHaveURL(new RegExp(`\\?reviewStep=4$`));
  await page.locator("[data-review-playback]").getByRole("button", { name: "Stop" }).click();
  expect(await page.evaluate(() => window.history.length)).toBe(entries);

  // Copy link on a step copies the address of this trial at that step.
  const copy = page.locator('[data-review-step="5"] [data-review-copy-link]');
  await copy.click();
  await expect(copy).toHaveText("Link copied");
  const link = await page.evaluate(() => navigator.clipboard.readText());
  expect(link).toBe(`${origin}/jobs/${JOB}/trials/${FAIL}?reviewStep=5`);
  await expect(copy).toHaveText("Copy link");

  // The copied link opens the trial at that step.
  await page.goto(`${origin}/jobs/${JOB}`);
  await page.goto(link);
  await landedStep(page, 5);

  // Another trial starts with no current step left over from the last one. Moving between trials
  // inside the app keeps the page alive, so this is checked through the queue's own links:
  // a trial that passed opens at its top, with no step marked as current.
  const queued = `?reviewQueue=job&reviewQuery=${encodeURIComponent("task:sort sort:name")}`;
  await page.goto(`${origin}/jobs/${JOB}/trials/${PASS}${queued}`);
  await expect(page.locator("[data-review-strip]")).toHaveAttribute("data-review-strip", "passed");
  await expect(page.locator("[data-review-minimap] button.ring-1")).toHaveCount(0);
  await page.locator('a[data-review-queue-nav="previous"]').click();
  await expect(page).toHaveURL(new RegExp(`/trials/${FLAGGED}\\?reviewQueue=job`));
  await expect(page.locator("[data-review-strip]")).toBeVisible();
  await page.locator('[data-review-minimap] [data-review-tick="4"]').click();
  await landedStep(page, 4);
  await expect(page.locator('[data-review-minimap] [data-review-tick="4"]')).toHaveClass(/ring-1/);
  await page.locator('a[data-review-queue-nav="next"]').click();
  await expect(page).toHaveURL(new RegExp(`/trials/${PASS}\\?reviewQueue=job`));
  await expect(page.locator("[data-review-queue-place]")).toHaveText("this is 3 of 3");
  await expect(page.locator("[data-review-minimap] button")).not.toHaveCount(0);
  await expect(page.locator("[data-review-minimap] button.ring-1")).toHaveCount(0);

  expect(done).toContain("step-link-copy");
});

test("leaving a page stops its reads, so the next page is not stuck behind them", async ({ page }) => {
  await page.goto(openUrl);
  // The first read of one trial's trajectory never gets an answer.
  let release = () => {};
  const never = new Promise<void>((resolve) => (release = resolve));
  await page.route(
    `**/api/jobs/${JOB}/trials/${FLAGGED}/trajectory`,
    async (route) => {
      await never;
      await route.continue().catch(() => {});
    },
    { times: 1 },
  );
  const cancelled: string[] = [];
  page.on("requestfailed", (request) => {
    if (request.url().endsWith(`/trials/${FLAGGED}/trajectory`)) cancelled.push(request.failure()?.errorText ?? "");
  });

  // The trial list reads every trial for its Failures and Flags columns; one of them hangs.
  await page.goto(`${origin}/jobs/${JOB}`);
  await expect(page.locator("tbody tr", { hasText: FAIL }).locator("[data-review-failures]")).toBeVisible();
  const hanging = page.locator("tbody tr", { hasText: FLAGGED });
  await expect(hanging.locator("[data-review-failures]")).toHaveCount(0);
  await expect(hanging.locator('[title="This trial is being read."]').first()).toBeVisible();

  // Going on to the queue (inside the app, no reload) drops that read and starts its own, which is answered.
  await page.locator("[data-review-queue-link]").click();
  await expect(page.locator("[data-review-queue]")).toHaveAttribute("data-review-queue", "complete");
  await expect(page.locator(`[data-review-queue-row="${FLAGGED}"] [data-review-failures]`)).toHaveAttribute("data-review-failures", "5");
  expect(cancelled).toHaveLength(1);
  release();
});
