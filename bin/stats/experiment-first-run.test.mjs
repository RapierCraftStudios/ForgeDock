// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { experimentReport, firstRunOf } from "./experiment.mjs";
import { runsFromRecords } from "./github-source.mjs";
import { summariseLog, earlierRunsOf } from "./local-source.mjs";
import { parseExperiment } from "../experiment.mjs";

const exp = { id: "e", arms: ["a", "b"], metrics: ["merge_rate", "first_run_merge_rate"], targets: [], minN: 1, exitMetric: "a.first_run_merge_rate>=0.9xb" };
const term = (issue, run, ts, reason, arm) => ({ event: "run_terminal", repo: "o/r", issue, run, ts, reason, experiment: "e", arm });

describe("first_run_merge_rate (#6936)", () => {
  it("a merge finished by a later recovery run is not the arm's first-run merge", () => {
    // arm a: issue 1 failed, then a recovery run merged; issue 2 merged first time. arm b: issues 3, 4 merged first time.
    const runs = runsFromRecords([
      term(1, "r1", "2026-01-01T00:00:00Z", "needs-human", "a"), term(1, "r2", "2026-01-01T01:00:00Z", "merged", "a"),
      term(2, "r3", "2026-01-01T00:00:00Z", "merged", "a"),
      term(3, "r4", "2026-01-01T00:00:00Z", "merged", "b"), term(4, "r5", "2026-01-01T00:00:00Z", "merged", "b"),
    ]);
    const r = experimentReport(runs, exp);
    assert.equal(r.arms.a.merge_rate, 1);
    assert.equal(r.arms.a.first_run_merge_rate, 0.5);
    assert.equal(r.arms.b.first_run_merge_rate, 1);
    assert.equal(r.exit_metric_met, false);
    assert.equal(r.exit_metric_limit, 0.9);
  });

  it("runs before the experiment are not the issue's first run in it", () => {
    const r = { reason: "merged", experiment: "e", arm: "a", earlierRuns: [{ reason: "failed", experiment: null, arm: null }] };
    assert.equal(firstRunOf(r, "e").reason, "merged");
    assert.equal(firstRunOf(r, null).reason, "failed");
  });

  it("an unfinished earlier run is skipped; the earliest finished one counts", () => {
    const runs = runsFromRecords([
      { event: "phase_attempt", repo: "o/r", issue: 7, run: "r0", ts: "2026-01-01T00:00:00Z", phase: "implement", experiment: "e", arm: "a" },
      term(7, "r1", "2026-01-01T01:00:00Z", "decomposed", "a"), term(7, "r2", "2026-01-01T02:00:00Z", "merged", "a"),
    ]);
    assert.deepEqual(runs[0].earlierRuns, [{ reason: "decomposed", experiment: "e", arm: "a" }]);
  });

  it("local run logs carry the earlier finished slices", () => {
    const ev = [
      { event: "RUN_START", issue: 9, ts: "2026-01-01T00:00:00Z" }, { event: "RUN_TERMINAL", reason: "needs-human", experiment: "e", arm: "a", ts: "2026-01-01T00:10:00Z" },
      { event: "RUN_START", issue: 9, ts: "2026-01-01T01:00:00Z" }, { event: "RUN_START", issue: 9, ts: "2026-01-01T02:00:00Z" },
      { event: "RUN_TERMINAL", reason: "merged", experiment: "e", arm: "a", ts: "2026-01-01T02:10:00Z" },
    ];
    assert.deepEqual(earlierRunsOf(ev.slice(0, 3)), [{ reason: "needs-human", experiment: "e", arm: "a" }]);
    const s = summariseLog(ev);
    assert.equal(s.reason, "merged");
    assert.deepEqual(s.earlierRuns, [{ reason: "needs-human", experiment: "e", arm: "a" }]);
  });

  it("first_run_merge_rate is a valid exit_metric and target", () => {
    const p = parseExperiment({ id: "e", arms: "a,b", metrics: "merge_rate,first_run_merge_rate", targets: "a.first_run_merge_rate>=0.9xb", exit_metric: "a.first_run_merge_rate>=0.9xb" });
    assert.equal(p.exitMetric, "a.first_run_merge_rate>=0.9xb");
    assert.equal(p.targets[0].metric, "first_run_merge_rate");
  });
});
