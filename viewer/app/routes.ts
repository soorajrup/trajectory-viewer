import { type RouteConfig, index, route } from "@react-router/dev/routes";

export default [
  index("routes/home.tsx"),
  route("rollouts", "routes/rollouts.tsx"),
  route("run", "routes/run.tsx"),
  route("compare", "routes/compare.tsx"),
  // Review build: two trials of one task, side by side.
  route("compare-trials", "review/compare-trials.tsx"),
  route("jobs/:jobName", "routes/job.tsx"),
  // Review build: a job's unsuccessful trials grouped by cause.
  route("jobs/:jobName/triage", "review/triage.tsx"),
  // Review build: the review queue, for one job and for all jobs.
  route("jobs/:jobName/review", "review/review-queue.tsx", { id: "review-queue-job" }),
  route("review", "review/review-queue.tsx", { id: "review-queue-all" }),
  // Review build: the help page, the reference for every mark, label and key.
  route("help", "review/help.tsx"),
  route("jobs/:jobName/trials/:trialName", "routes/trial.tsx"),
  route("task-definitions", "routes/task-definitions.tsx"),
  route("task-definitions/:taskName", "routes/task-definition.tsx"),
] satisfies RouteConfig;
