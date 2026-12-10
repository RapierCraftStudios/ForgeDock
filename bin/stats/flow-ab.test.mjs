// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { flowAbReport, renderFlowAb, escapesFromCache } from "./flow-ab.mjs";

const lane = (issue, arm, outcome, extra = {}) => [{ event: "FLOW_SELECTED", issue, workflow: arm === "flow" ? "measurement" : "fixed", mode: "ab", type: "measurement", arm },
  { event: "FLOW_TERMINAL", issue, workflow: "x", outcome, first_pass: true, rounds: 2, usd: 4, wall_ms: 1000, ...extra }];

describe("stats --experiment flow-ab (#6724)", () => {
  it("compares the arms per type on the five metrics", () => {
    const logs = [lane(1, "flow", "merged"), lane(2, "flow", "merged", { first_pass: false, rounds: 4, usd: 8, wall_ms: 3000 }), lane(3, "fixed", "merged"), lane(4, "fixed", "needs-human")];
    const r = flowAbReport(logs, { minN: 2, escapes: new Map([[1, true], [2, false]]) });
    const c = r.types.measurement.flow;
    assert.deepEqual([c.n, c.first_pass_rate, c.rounds, c.usd_per_merge, c.wall_p50_ms, c.escape_rate], [2, 0.5, 3, 6, 2000, 0.5]);
    assert.equal(r.types.measurement.fixed.n, 2);
    assert.equal(r.types.measurement.fixed.escape_rate, null, "no escape data for the fixed arm");
  });
  it("is n/a below min n and ignores lanes without a terminal", () => {
    const r = flowAbReport([lane(1, "flow", "merged"), [lane(9, "flow", "merged")[0]]], { minN: 5 });
    assert.equal(r.total, 1); assert.equal(r.types.measurement.flow.first_pass_rate, null);
    assert.match(renderFlowAb(r), /n\/a/);
  });
  it("says so when empty, and escapesFromCache maps issues", () => {
    assert.match(renderFlowAb(flowAbReport([])), /No flow-ab lanes/);
    assert.equal(escapesFromCache(new Map([[5, { issue: 9, escaped: true }]])).get(9), true);
    assert.equal(escapesFromCache(new Map()), null);
  });
});
