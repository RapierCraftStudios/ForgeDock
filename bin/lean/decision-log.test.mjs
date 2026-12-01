// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { propensityRecord, ruleDecision, builderTierDecision, experimentDecision, terminalFields } from "./decision-log.mjs";
import { routeBuilder } from "./routing.mjs";

const sum = (d) => Object.values(d.arms).reduce((a, b) => a + b, 0);

describe("DECISION_LOG (#6421)", () => {
  it("a rule logs p 1 with policy rule", () => {
    const d = ruleDecision("builder_tier", "top", { class: "risk" });
    assert.equal(d.policy, "rule"); assert.equal(d.p, 1); assert.deepEqual(d.arms, { top: 1 });
  });
  it("the large A/B logs the share in force; arms sum to 1 and p matches the arm", () => {
    const route = { mode: "on", class: "large", tier: "mid", arm: "mid", risk: [] };
    const d = builderTierDecision(route, 0.3, "o/r#1");
    assert.equal(d.p, 0.3); assert.equal(d.arms.top, 0.7); assert.ok(Math.abs(sum(d) - 1) < 1e-9); assert.equal(d.seed, "o/r#1");
    const t = builderTierDecision({ ...route, tier: "top", arm: "top" }, 0.3, "o/r#2");
    assert.equal(t.p, 0.7); assert.equal(t.p, t.arms[t.arm]);
  });
  it("a non-A/B route is a rule", () => {
    const d = builderTierDecision({ mode: "on", class: "small", tier: "mid", risk: [] }, 0.5, "s");
    assert.equal(d.policy, "rule"); assert.equal(d.p, 1);
  });
  it("the same seed reproduces the same record and routing is unchanged by logging", () => {
    const cfg = { mode: "on", tier: "auto", largeAb: 0.4 }, contract = { deliverables: ["a", "b", "c", "d"].map((x) => ({ path: `src/${x}.js` })) };
    const r1 = routeBuilder({ contract, cfg, seed: "o/r#9" }), r2 = routeBuilder({ contract, cfg, seed: "o/r#9" });
    assert.deepEqual(r1, r2); assert.ok(r1.arm);
    assert.deepEqual(builderTierDecision(r1, 0.4, "o/r#9"), builderTierDecision(r2, 0.4, "o/r#9"));
  });
  it("an experiment assignment logs ratio / total", () => {
    const d = experimentDecision({ id: "e", arms: ["a", "b"], ratio: [1, 3] }, "b", 7);
    assert.equal(d.decision, "experiment:e"); assert.equal(d.p, 0.75); assert.equal(d.arms.a, 0.25); assert.equal(d.seed, "e:7");
  });
  it("rejects malformed records", () => {
    assert.throws(() => propensityRecord({ decision: "x", arm: "a", arms: { a: 0.5, b: 0.4 } }));
    assert.throws(() => propensityRecord({ decision: "x", arm: "c", arms: { a: 0.5, b: 0.5 } }));
  });
  it("terminalFields carries decision, arm, p", () => {
    assert.deepEqual(terminalFields([ruleDecision("builder_tier", "top")]), { decisions: [{ decision: "builder_tier", arm: "top", p: 1 }] });
    assert.deepEqual(terminalFields([]), {});
  });
});
