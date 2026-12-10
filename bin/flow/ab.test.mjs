// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { assignFlowArm, switchFor, SWITCHES, killSwitch, makeFlowLane, LIVE_TYPES, MIN_LANES } from "./ab.mjs";
import { CATALOGUE } from "./catalogue.mjs";
import { validateWorkflow } from "./invariants.mjs";

const rows = (type, arm, n, merged, escaped = null) => Array.from({ length: n }, (_, i) => ({ type, arm, merged: i < merged, escaped }));

describe("flow-ab assignment (#6724)", () => {
  it("sends about 20% of live-type issues to flow", () => {
    let flow = 0;
    for (let i = 1; i <= 10000; i++) if (assignFlowArm(i, "measurement") === "flow") flow++;
    assert.ok(flow > 1800 && flow < 2200, String(flow));
  });
  it("never assigns a non-live type, nor a killed one", () => {
    for (let i = 1; i <= 500; i++) { assert.equal(assignFlowArm(i, "feature"), "fixed"); assert.equal(assignFlowArm(i, "measurement", ["measurement"]), "fixed"); }
  });
  it("is deterministic per issue", () => { for (let i = 1; i <= 50; i++) assert.equal(assignFlowArm(i, "epic-tracker"), assignFlowArm(i, "epic-tracker")); });
  it("the live workflows and the environment target pass the invariant checker", () => {
    for (const t of [...LIVE_TYPES, "environment"]) { const r = validateWorkflow(CATALOGUE[t], { issueKind: CATALOGUE[t].kind }); assert.equal(r.ok, true, JSON.stringify(r.violations)); }
    assert.ok(!CATALOGUE.environment.steps.some((s) => ["build", "merge"].includes(s.step)));
  });
});

describe("flow-ab mid-run switches", () => {
  const flowIssue = (type) => { for (let i = 1; ; i++) if (assignFlowArm(i, type) === "flow") return i; };
  const lane = (type = "measurement") => makeFlowLane({ issue: flowIssue(type), mode: "ab", type });
  it("maps the three signals", () => {
    assert.deepEqual({ ...SWITCHES }, { base_red: "defer", env_unrunnable: "environment", tracker: "epic-tracker" });
    assert.equal(switchFor("nope"), null);
  });
  it("base red -> defer, env unrunnable -> environment, tracker -> epic-tracker (decompose only)", () => {
    assert.equal(lane().switchTo("base_red", "e2e red").to, "defer");
    assert.equal(lane().switchTo("env_unrunnable", "pytest").to, "environment");
    const t = lane().switchTo("tracker", "split"); assert.equal(t.to, "epic-tracker"); assert.equal(t.from, "measurement");
    assert.ok(!CATALOGUE[t.to].steps.some((s) => ["build", "merge"].includes(s.step)));
  });
  it("the fixed arm does not switch, and a lane already on the target does not log a switch", () => {
    const fixed = (() => { for (let i = 1; ; i++) if (assignFlowArm(i, "measurement") === "fixed") return makeFlowLane({ issue: i, mode: "ab", type: "measurement" }); })();
    assert.equal(fixed.switchTo("base_red", "x"), null);
    assert.equal(lane("epic-tracker").switchTo("tracker", "x"), null);
  });
  it("logs the assignment with its propensity and the terminal outcome", () => {
    const l = lane(), s = l.start();
    assert.equal(s.decision.decision, "flow_workflow"); assert.equal(s.decision.p, 0.2); assert.equal(s.selected.event, "FLOW_SELECTED");
    assert.equal(l.terminal("merged", { rounds: 1 }).outcome, "merged");
    assert.equal(makeFlowLane({ issue: 1, mode: "ab", type: "feature" }).start().decision, null);
  });
});

describe("flow-ab kill switch", () => {
  const worse = [...rows("measurement", "flow", MIN_LANES, 10), ...rows("measurement", "fixed", 40, 30)];
  it("does not revert below 30 flow lanes", () => assert.deepEqual(killSwitch([...rows("measurement", "flow", MIN_LANES - 1, 0), ...rows("measurement", "fixed", 40, 40)]), []));
  it("reverts at 30 lanes when the merge rate is worse", () => assert.deepEqual(killSwitch(worse), ["measurement"]));
  it("reverts at 30 lanes when escapes are worse, merge rate equal", () => {
    assert.deepEqual(killSwitch([...rows("epic-tracker", "flow", 30, 30, true), ...rows("epic-tracker", "fixed", 30, 30, false)]), ["epic-tracker"]);
  });
  it("keeps a type that is not worse, and needs a fixed baseline", () => {
    assert.deepEqual(killSwitch([...rows("measurement", "flow", 30, 30), ...rows("measurement", "fixed", 30, 20)]), []);
    assert.deepEqual(killSwitch(rows("measurement", "flow", 30, 0)), []);
    assert.deepEqual(killSwitch([...rows("feature", "flow", 30, 0), ...rows("feature", "fixed", 30, 30)]), [], "non-live types are never judged");
  });
});
