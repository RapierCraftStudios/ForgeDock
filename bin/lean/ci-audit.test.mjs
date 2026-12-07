// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { test } from "node:test";
import assert from "node:assert/strict";
import { aggregateJobs, proposeCuts, ciAuditFromCli, collectJobs, formatAudit, cancelledNoSteps, AUDIT_USAGE } from "./ci-audit.mjs";
import { ciFromCli } from "./ci-budget.mjs";

const T = (m) => new Date(Date.UTC(2026, 10, 1, 0, m)).toISOString();
const job = (name, conclusion, { q = 1, d = 5, attempt = 1 } = {}) => ({ name, conclusion, run_attempt: attempt, created_at: T(0), started_at: T(q), completed_at: T(q + d) });
const NOW = Date.UTC(2026, 10, 2);

test("aggregates runner and queue minutes and catch rate", () => {
  const rows = aggregateJobs([[job("a", "success"), job("b", "failure", { d: 2 })], [job("a", "success", { q: 3 })], [job("c", "skipped")]]);
  const a = rows.find((r) => r.name === "a"), b = rows.find((r) => r.name === "b");
  assert.deepEqual([a.runs, a.runnerMinutes, a.queueMinutes, a.catches, a.catchRate], [2, 10, 4, 0, 0]);
  assert.deepEqual([b.runs, b.catches, b.catchRate], [1, 1, 1]);
  assert.equal(rows.some((r) => r.name === "c"), false);
});

test("fail then pass on rerun is flaky, not a catch", () => {
  const [r] = aggregateJobs([[job("t", "failure", { attempt: 1 }), job("t", "success", { attempt: 2 })]]);
  assert.deepEqual([r.failures, r.flaky, r.catches], [1, 1, 0]);
});

test("zero-catch jobs are proposed only with enough runs", () => {
  const runs = Array.from({ length: 3 }, () => [job("quiet", "success"), job("busy", "failure")]);
  const rows = aggregateJobs(runs);
  assert.deepEqual(proposeCuts(rows, { minRuns: 3 }).map((r) => r.name), ["quiet"]);
  assert.deepEqual(proposeCuts(rows, { minRuns: 4 }), []);
});

const fakeGh = async (args) => {
  const p = args[1] ?? "";
  if (args[0] === "repo") return JSON.stringify({ nameWithOwner: "o/r" });
  if (p.includes("/jobs")) return JSON.stringify({ jobs: [job("quiet", "success")] });
  return JSON.stringify({ workflow_runs: [{ id: 1 }, { id: 2 }] });
};

test("CLI prints table, --json, and routes through ci audit", async () => {
  const lines = [];
  assert.equal(await ciAuditFromCli(["--min-runs", "2"], { gh: fakeGh, now: NOW, out: (l) => lines.push(l) }), 0);
  assert.match(lines.join("\n"), /propose cut .*quiet/);
  const j = [];
  await ciFromCli(["audit", "--json", "--days", "7", "--min-runs", "5"], { gh: fakeGh, now: NOW, out: (l) => j.push(l) });
  const parsed = JSON.parse(j.join(""));
  assert.deepEqual([parsed.repo, parsed.days, parsed.jobs[0].runs, parsed.proposeCut], ["o/r", 7, 2, []]);
});

test("bad flags give the usage error", async () => {
  await assert.rejects(ciAuditFromCli(["--bogus"], { gh: fakeGh }), { message: AUDIT_USAGE });
  await assert.rejects(ciAuditFromCli(["--days", "0"], { gh: fakeGh }), { message: AUDIT_USAGE });
});

const pagedGh = (total, { reportTotal = true } = {}) => {
  const calls = [];
  const gh = async (args) => {
    const p = args[1] ?? "";
    if (p.includes("/jobs")) return JSON.stringify({ jobs: [job("quiet", "success")] });
    calls.push(p);
    const page = Number(/[?&]page=(\d+)/.exec(p)?.[1] ?? 1);
    const n = Math.max(0, Math.min(100, total - (page - 1) * 100));
    return JSON.stringify({ ...(reportTotal ? { total_count: total } : {}), workflow_runs: Array.from({ length: n }, (_, i) => ({ id: (page - 1) * 100 + i + 1 })) });
  };
  return { gh, calls };
};

test("audit paginates: 150 runs over two pages are all read, not truncated", async () => {
  const { gh, calls } = pagedGh(150);
  const r = await collectJobs({ gh, repo: "o/r", days: 30, now: NOW });
  assert.deepEqual([r.runs, r.truncated, r.jobs.length, calls.length], [150, false, 150, 2]);
  const lines = [];
  await ciAuditFromCli(["--json"], { gh, now: NOW, out: (l) => lines.push(l) });
  const j = JSON.parse(lines.join(""));
  assert.deepEqual([j.runs, j.truncated], [150, false]);
});

test("audit labels truncation when the page cap leaves runs unread", async () => {
  const { gh, calls } = pagedGh(450);
  const r = await collectJobs({ gh, repo: "o/r", days: 7, now: NOW, maxPages: 2 });
  assert.deepEqual([r.runs, r.truncated, calls.length], [200, true, 2]);
  const exact = await collectJobs({ gh: pagedGh(200).gh, repo: "o/r", days: 7, now: NOW, maxPages: 2 });
  assert.equal(exact.truncated, false);
  const unknown = await collectJobs({ gh: pagedGh(200, { reportTotal: false }).gh, repo: "o/r", days: 7, now: NOW, maxPages: 2 });
  assert.equal(unknown.truncated, true);
  const rows = aggregateJobs(r.jobs);
  const text = formatAudit({ rows, cuts: [], days: 7, minRuns: 20, truncated: true, runs: 200 });
  assert.match(text, /first 200 runs of the last 7 days, truncated/);
  assert.doesNotMatch(formatAudit({ rows, cuts: [], days: 7, minRuns: 20 }), /truncated/);
});

test("ci audit over more than 1000 runs reports truncated in JSON and text", async () => {
  const { gh } = pagedGh(1500);
  const j = [];
  await ciAuditFromCli(["--json"], { gh, now: NOW, out: (l) => j.push(l) });
  assert.deepEqual([JSON.parse(j.join("")).runs, JSON.parse(j.join("")).truncated], [1000, true]);
  const t = [];
  await ciAuditFromCli([], { gh, now: NOW, out: (l) => t.push(l) });
  assert.match(t.join("\n"), /first 1000 runs of the last 30 days, truncated/);
});

const macJob = (id, extra = {}) => ({ id, name: "Shell Compatibility (macos-14)", conclusion: "cancelled", run_attempt: 1, created_at: T(0), started_at: T(0), completed_at: T(0), steps: [], ...extra });
const macGh = (nRuns, annotated = true) => async (args) => {
  const p = args[1] ?? "";
  if (p.includes("/annotations")) return annotated ? JSON.stringify([{ title: "", message: "The configuration 'macos-14-arm64-us-default' is not supported" }]) : "[]";
  if (p.includes("/jobs")) return JSON.stringify({ jobs: [macJob(Number(/runs\/(\d+)\/jobs/.exec(p)[1])), job("ubuntu", "success")] });
  return JSON.stringify({ workflow_runs: Array.from({ length: nRuns }, (_, i) => ({ id: i + 1 })) });
};

test("cancelled job with 0 steps is reported with its annotation text", async () => {
  const lines = [];
  await ciAuditFromCli([], { gh: macGh(2), now: NOW, out: (l) => lines.push(l) });
  assert.match(lines.join("\n"), /CANCELLED 0 steps: Shell Compatibility \(macos-14\) x2 \(.*macos-14-arm64-us-default.*not supported\)/);
  const j = [];
  await ciAuditFromCli(["--json"], { gh: macGh(2), now: NOW, out: (l) => j.push(l) });
  assert.deepEqual(JSON.parse(j.join("")).cancelledNoSteps.map((c) => [c.name, c.count]), [["Shell Compatibility (macos-14)", 2]]);
  assert.equal(aggregateJobs([[macJob(1)]]).length, 0, "never counted as a run or a catch");
});

test("a cancelled job that ran steps is not a 0-step cancellation (negative)", () => {
  assert.deepEqual(cancelledNoSteps([[macJob(1, { steps: [{ name: "build" }] }), job("x", "failure")]]), []);
});

test("alert: required platform job not run in the last N runs", async () => {
  const j = [];
  await ciAuditFromCli(["--json"], { gh: macGh(3), now: NOW, out: (l) => j.push(l) });
  assert.deepEqual(JSON.parse(j.join("")).notRun.map((a) => a.name), ["Shell Compatibility (macos-14)"]);
  const ok = [];
  await ciAuditFromCli(["--json"], { gh: macGh(2), now: NOW, out: (l) => ok.push(l) });
  assert.deepEqual(JSON.parse(ok.join("")).notRun, [], "two runs are below N=3");
});
