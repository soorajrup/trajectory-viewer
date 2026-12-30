// One end-to-end pass over the review tool, on a fixture job.
//
// The fixture job is written by make_fixture_job.py from the analysis
// library's own fixtures: two Codex trials of one task, one failed (reward 0),
// one passed and carrying a shared notes file, plus two trials of a second
// task (one ended by an exception, one never judged). The launcher is started
// on it exactly as a person would start it.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LAUNCHER = join(ROOT, "launcher");
const JOB = "demo-job";
const FAIL = "sort-numbers__fail";
const PASS = "sort-numbers__pass";
const TIMEOUT = "reverse-words__timeout";
const UNJUDGED = "reverse-words__unjudged";
const FAILED_TEST = "test_outputs.py::test_numbers_are_sorted";

let server: ChildProcess | undefined;
let workDir = "";
let origin = "";
let openUrl = "";

test.beforeAll(async () => {
  if (!existsSync(join(LAUNCHER, "src", "trajectory_review", "static", "index.html"))) {
    throw new Error("The web app is not built. Run scripts/build-web.sh first.");
  }
  workDir = mkdtempSync(join(tmpdir(), "review-e2e-"));
  const made = spawnSync("uv", ["run", "--project", LAUNCHER, "python", join(ROOT, "e2e", "make_fixture_job.py"), workDir], {
    encoding: "utf8",
  });
  if (made.status !== 0) throw new Error(`Could not write the fixture job:\n${made.stdout}\n${made.stderr}`);

  server = spawn("uv", ["run", "--project", LAUNCHER, "trajectory-review", workDir, "--no-open", "--port", "8140-8159"], {
    env: { ...process.env, PYTHONUNBUFFERED: "1" },
  });
  openUrl = await new Promise<string>((resolveUrl, reject) => {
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
    server!.stdout!.on("data", onData);
    server!.stderr!.on("data", onData);
    server!.on("exit", (code) => reject(new Error(`The review tool exited with ${code}:\n${output}`)));
  });
  origin = new URL(openUrl).origin;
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
  await expect(partners).toHaveCount(1);
  await expect(partners.first()).toContainText(PASS);
  await partners.first().click();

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
  await expect(progress).toHaveText("Reading trials: read 3 of 4.");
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
  await expect(page.locator("[data-review-triage-progress]")).toHaveText("All 4 trials read.");
  const total = (name: string) => page.locator(`[data-review-total="${name}"]`);
  await expect(total("trials")).toHaveAttribute("data-review-total-value", "4");
  await expect(total("passed")).toHaveAttribute("data-review-total-value", "1");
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
