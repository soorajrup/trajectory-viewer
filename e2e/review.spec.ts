// One end-to-end pass over the review tool, on a fixture job.
//
// The fixture job is written by make_fixture_job.py from the analysis
// library's own fixtures: two Codex trials of one task, one failed (reward 0),
// one passed. The launcher is started on it exactly as a person would start it.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LAUNCHER = join(ROOT, "launcher");
const JOB = "demo-job";
const FAIL = "sort-numbers__fail";
const PASS = "sort-numbers__pass";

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

test("refuses a visitor who does not hold the launch token", async ({ request }) => {
  const response = await request.get(`${origin}/api/jobs`);
  expect(response.status()).toBe(403);
});

test("review workflows on the fixture job", async ({ page }) => {
  const offOrigin: string[] = [];
  page.on("request", (request) => {
    const url = request.url();
    if (!url.startsWith(origin) && !url.startsWith("data:") && !url.startsWith("blob:")) offOrigin.push(url);
  });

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

  // Nothing was requested from anywhere but the local server.
  expect(offOrigin).toEqual([]);
});
