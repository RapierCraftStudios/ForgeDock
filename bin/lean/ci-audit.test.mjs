// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { test } from "node:test";
import assert from "node:assert/strict";
import { aggregateJobs, proposeCuts, ciAuditFromCli, AUDIT_USAGE } from "./ci-audit.mjs";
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
