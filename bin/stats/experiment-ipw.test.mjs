// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { experimentReport, ipwMetrics } from "./experiment.mjs";
import { runsFromRecords } from "./github-source.mjs";
import { buildMergeLedger } from "./quality-ledger.mjs";

// Easy issues merge 90%, hard 50%. The router sends easy issues to arm "a" 80% of the time, hard issues 20%: naive a looks better.
// True population: half easy, half hard, so the true merge rate of an arm is 0.7.
function ledger() {
  const runs = [];
  const add = (arm, p, easy, n, merged) => { for (let i = 0; i < n; i++) runs.push({ finished: true, experiment: "e", arm, p, reason: i < merged ? "merged" : "failed", phases: { implement: { usd: 2 } }, builderAttempts: [{ trigger: "build" }] }); };
  add("a", 0.8, true, 80, 72); add("a", 0.2, false, 20, 10);
  add("b", 0.2, true, 20, 18); add("b", 0.8, false, 80, 40);
  return runs;
}

describe("IPW experiment metrics (#6421)", () => {
  it("naive merge rate is biased; the weighted one recovers the truth", () => {
    const a = ledger().filter((r) => r.arm === "a"), b = ledger().filter((r) => r.arm === "b");
    const ma = ipwMetrics(a), mb = ipwMetrics(b);
    assert.ok(Math.abs(ma.naive_merge_rate - 0.82) < 1e-9); assert.ok(Math.abs(mb.naive_merge_rate - 0.58) < 1e-9);
    assert.ok(Math.abs(ma.ipw_merge_rate - 0.7) < 1e-9, String(ma.ipw_merge_rate));
    assert.ok(Math.abs(mb.ipw_merge_rate - 0.7) < 1e-9, String(mb.ipw_merge_rate));
    assert.equal(ma.ipw_usd_per_merge, 2); assert.equal(ma.ipw_zero_rework_rate, 1);
  });
  it("is null without logged propensities", () => {
    const m = ipwMetrics([{ reason: "merged", phases: {} }]);
    assert.equal(m.ipw_merge_rate, null); assert.equal(m.ipw_n, 0);
  });
  it("experimentReport carries the weighted numbers next to the naive ones", () => {
    const r = experimentReport(ledger(), { id: "e", arms: ["a", "b"], metrics: [], targets: [], minN: 10 });
    assert.ok(Math.abs(r.arms.a.ipw_merge_rate - 0.7) < 1e-9); assert.ok(r.arms.a.naive_merge_rate > r.arms.b.naive_merge_rate);
  });
  it("MERGE_LEDGER carries decision, arm and p", () => {
    const l = buildMergeLedger({ decisions: [{ decision: "builder_tier", arm: "mid", p: 0.3, extra: 1 }] });
    assert.deepEqual(l.decisions, [{ decision: "builder_tier", arm: "mid", p: 0.3 }]);
    assert.equal(buildMergeLedger({}).decisions, undefined);
  });
  it("#6442: runsFromRecords takes the propensity from the run_terminal experiment_p scalar", () => {
    const [run] = runsFromRecords([{ event: "run_terminal", eid: "1", repo: "o/r", issue: 5, run: "x", ts: "2026-01-01T00:00:00Z", reason: "merged", experiment: "e", arm: "a", experiment_p: 0.8 }]);
    assert.equal(run.p, 0.8);
    assert.equal(ipwMetrics([{ ...run, reason: "merged", phases: {} }]).ipw_n, 1);
  });
});
