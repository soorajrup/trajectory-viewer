// End-to-end pass over sharing: a share server, the real `share` command, and
// the shared trial opened in a browser by someone who is not signed in.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LAUNCHER = join(ROOT, "launcher");
const JOB = "demo-job";
const FAIL = "sort-numbers__fail";

let server: ChildProcess | undefined;
let workDir = "";
let origin = "";
let apiKey = "";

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
  return spawnSync("uv", ["run", "--project", LAUNCHER, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

/** Run the real share command against the test server and return the link it prints. */
function share(folder: string, visibility: "private" | "unlisted" | "public", title: string): string {
  const done = uv(["trajectory-review", "share", folder, "--visibility", visibility, "--title", title, "--yes"], {
    TRAJECTORY_REVIEW_SERVER: origin,
    TRAJECTORY_REVIEW_KEY: apiKey,
  });
  if (done.status !== 0) throw new Error(`share failed:\n${done.stdout}\n${done.stderr}`);
  const link = /(http:\/\/127\.0\.0\.1:\d+\/s\/[A-Za-z0-9_-]+)\/?/.exec(done.stdout);
  if (!link) throw new Error(`share printed no link:\n${done.stdout}`);
  return link[1];
}

test.beforeAll(async () => {
  if (!existsSync(join(LAUNCHER, "src", "trajectory_review", "static", "index.html"))) {
    throw new Error("The web app is not built. Run scripts/build-web.sh first.");
  }
  workDir = mkdtempSync(join(tmpdir(), "review-share-e2e-"));
  const data = join(workDir, "data");
  const jobs = join(workDir, "jobs");

  const made = uv(["python", join(ROOT, "e2e", "make_fixture_job.py"), jobs]);
  if (made.status !== 0) throw new Error(`Could not write the fixture job:\n${made.stdout}\n${made.stderr}`);

  const added = uv(["trajectory-review-server", "user", "add", "alice", "--data", data]);
  const key = /(trv_[A-Za-z0-9_-]+)/.exec(added.stdout);
  if (!key) throw new Error(`No API key printed:\n${added.stdout}\n${added.stderr}`);
  apiKey = key[1];

  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  server = spawn(
    "uv",
    ["run", "--project", LAUNCHER, "trajectory-review-server", "serve", "--data", data, "--port", String(port), "--public-url", origin],
    { env: { ...process.env, PYTHONUNBUFFERED: "1" } },
  );
  let output = "";
  server.stdout!.on("data", (chunk: Buffer) => (output += chunk.toString()));
  server.stderr!.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const deadline = Date.now() + 45_000;
  for (;;) {
    try {
      const response = await fetch(`${origin}/healthz`);
      if (response.ok) break;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) throw new Error(`The share server did not start:\n${output}`);
    await new Promise((wait) => setTimeout(wait, 200));
  }
});

test.afterAll(() => {
  server?.kill();
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

test("an unlisted share opens for someone who is not signed in, with the review features working", async ({ page }) => {
  const link = share(join(workDir, "jobs", JOB, FAIL), "unlisted", "Sorting task, failed run");

  const offOrigin: string[] = [];
  const failed: string[] = [];
  page.on("request", (request) => {
    const url = request.url();
    if (!url.startsWith(origin) && !url.startsWith("data:") && !url.startsWith("blob:")) offOrigin.push(url);
  });
  page.on("response", (response) => {
    // The app asks a few optional things that a share legitimately lacks (a recording, for one).
    if (response.status() >= 500) failed.push(`${response.status()} ${response.url()}`);
  });
  const consoleErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error" && /Content Security Policy|Refused to/.test(message.text())) {
      consoleErrors.push(message.text());
    }
  });

  await page.goto(link);
  // The app runs under the share's own prefix.
  await expect(page).toHaveURL(new RegExp(`${link.replace(/[/.]/g, "\\$&")}/`));

  // Find the shared trial through the app's own navigation and open it.
  await page.goto(`${link}/jobs/${JOB}/trials/${FAIL}`);
  const strip = page.locator("[data-review-strip]");
  await expect(strip).toHaveAttribute("data-review-strip", "failed-with-failures");
  await expect(strip).toContainText("test_numbers_are_sorted");
  await expect(page.locator('[data-review-step="5"] [data-review-mark="failed-command"]')).toHaveCount(1);

  // Search and the Files tab work against the share's own API.
  await page.locator("body").press("/");
  await page.getByLabel("Search this trial").fill("def divide");
  await expect(page.locator("[data-review-hits]")).toContainText(/\d+ match/);
  await page.getByRole("tab", { name: "Files changed" }).click();
  await expect(page.locator("[data-review-files]")).toContainText("/app/calc.py");

  // Links inside the app stay under the share's prefix.
  await page.getByRole("tab", { name: "Trajectory" }).click();
  await expect(page).toHaveURL(new RegExp(`/s/[A-Za-z0-9_-]+/jobs/${JOB}/trials/${FAIL}`));

  // A share is read-only and exposes only itself.
  const write = await page.request.post(`${link}/api/jobs/${JOB}/trials/${FAIL}/summarize`);
  expect([403, 405]).toContain(write.status());
  const preview = await page.request.get(`${link}/api/jobs/${JOB}/trials/${FAIL}/preview/agent/trajectory.json`);
  expect(preview.status()).toBe(403);
  const sibling = await page.request.get(`${link}/api/jobs/${JOB}/trials/sort-numbers__pass`);
  expect(sibling.status()).toBe(404);

  expect(offOrigin).toEqual([]);
  expect(failed).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("on a share, notes and the verdict stay in this browser, and a copied step link opens the same share", async ({ page }) => {
  const link = share(join(workDir, "jobs", JOB, FAIL), "unlisted", "Notes and links on a share");
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  const failed: string[] = [];
  const writes: string[] = [];
  // Asking a share where notes are kept must never be a server error, and nothing but that one
  // question is put to the notes address. (Other requests are left out of this check: the share
  // server answers 503 "busy" to a burst, and a quick reload, as below, can make one.)
  const asked: string[] = [];
  page.on("response", (response) => {
    if (!response.url().includes("/review-api/")) return;
    asked.push(new URL(response.url()).pathname.replace(/^\/s\/[^/]+/, ""));
    if (response.status() >= 500) failed.push(`${response.status()} ${response.url()}`);
  });
  page.on("request", (request) => {
    if (request.method() !== "GET") writes.push(`${request.method()} ${request.url()}`);
  });

  await page.goto(`${link}/jobs/${JOB}/trials/${FAIL}`);
  await expect(page.locator("[data-review-strip]")).toHaveAttribute("data-review-strip", "failed-with-failures");

  // A share has no notes folder: the page says where notes are kept instead.
  const saved = page.locator("[data-review-bar] [data-review-notes-save]");
  await expect(saved).toHaveAttribute("data-review-notes-home", "browser");
  await expect(saved).toContainText("Kept in this browser only");

  const step5 = page.locator('[data-review-step="5"]');
  await step5.locator("[data-review-add-note]").click();
  await step5.locator("[data-review-note-form]").getByLabel("Note text").fill("seen on the share");
  await step5.locator("[data-review-note-form]").getByRole("button", { name: "Save note" }).click();
  await page.locator("#review-verdict").selectOption("legitimate fail");
  await expect(saved).toHaveAttribute("data-review-notes-save", "saved");
  // Kept in the browser's own storage, and nothing was sent to the share server.
  const stored = await page.evaluate(() => Object.entries(window.localStorage).filter(([key]) => key.startsWith("review-notes@1:")));
  expect(stored).toHaveLength(1);
  expect(JSON.parse(stored[0][1])).toMatchObject({ format: "review-notes@1", trial: FAIL, verdict: { value: "legitimate fail" } });
  expect(writes).toEqual([]);
  expect(asked).toEqual(["/review-api/info"]);
  await page.reload();
  await expect(step5.locator('[data-review-note="mine"]')).toContainText("seen on the share");
  await expect(page.locator("#review-verdict")).toHaveValue("legitimate fail");

  // A jump names the step in the address, still under the share's prefix.
  await page.locator('[data-review-minimap] [data-review-tick="7"]').click();
  await expect(page.locator(".review-flash")).toHaveAttribute("data-review-step", "7");
  // The address follows the jump a moment later (it is written through the router, not behind its back).
  await expect(page).toHaveURL(`${link}/jobs/${JOB}/trials/${FAIL}?reviewStep=7`);

  // Copy link gives the address of this step on this share; opening it lands there.
  const copy = step5.locator("[data-review-copy-link]");
  await copy.click();
  await expect(copy).toHaveText("Link copied");
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toBe(`${link}/jobs/${JOB}/trials/${FAIL}?reviewStep=5`);
  await page.goto(copied);
  await expect(page).toHaveURL(copied);
  await expect(page.locator(".review-flash")).toHaveAttribute("data-review-step", "5");

  expect(failed).toEqual([]);
  expect(writes).toEqual([]);
});

test("a private share is invisible to others and opens for its owner after signing in", async ({ page, browser }) => {
  const link = share(join(workDir, "jobs", JOB, FAIL), "private", "Private run");

  // Someone else: the page, the API and the files all answer "not found".
  const stranger = await browser.newContext();
  const strangerPage = await stranger.newPage();
  for (const path of ["/", `/api/jobs`, `/api/jobs/${JOB}/trials/${FAIL}`, `/api/jobs/${JOB}/trials/${FAIL}/files/agent/trajectory.json`]) {
    const response = await strangerPage.request.get(`${link}${path}`);
    expect(response.status(), path).toBe(404);
  }
  await stranger.close();

  // The owner signs in with their key on the website, then opens the link.
  await page.goto(`${origin}/signin`);
  await page.locator('input[name="key"]').fill(apiKey);
  await page.locator('input[name="key"]').press("Enter");
  await expect(page.getByText("Private run")).toBeVisible();
  await page.goto(`${link}/jobs/${JOB}/trials/${FAIL}`);
  await expect(page.locator("[data-review-strip]")).toHaveAttribute("data-review-strip", "failed-with-failures");
});

test("a public share is listed on the explore page; an unlisted one is not", async ({ page }) => {
  share(join(workDir, "jobs", JOB, FAIL), "public", "Public <b>run</b>");
  await page.goto(`${origin}/explore`);
  // The title is shown as text, never as markup.
  await expect(page.getByText("Public <b>run</b>")).toBeVisible();
  await expect(page.locator("b", { hasText: "run" })).toHaveCount(0);
  await expect(page.getByText("Sorting task, failed run")).toHaveCount(0);
});
