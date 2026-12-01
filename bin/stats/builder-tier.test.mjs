// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { builderTierPolicyReport, renderBuilderTier } from "./builder-tier.mjs";

const o = (arm, kind, reward, behaviorP, target) => ({ arm, class: "large", kind, tsMs: Date.now(), reward, merged: reward > 0, cost: null, behavior: { arm, p: behaviorP }, target });

describe("builderTierPolicyReport (#6423)", () => {
  // behavior sends mid 50/50; mid wins for bug (1 vs 0), loses for feature (0 vs 1); the contextual policy routes bug->mid, feature->top at 0.9
  const rows = [];
  for (let i = 0; i < 100; i++) {
    rows.push(o("mid", "bug", 1, 0.5, { mid: 0.9, top: 0.1 }), o("top", "bug", 0, 0.5, { mid: 0.9, top: 0.1 }));
    rows.push(o("mid", "feature", 0, 0.5, { mid: 0.1, top: 0.9 }), o("top", "feature", 1, 0.5, { mid: 0.1, top: 0.9 }));
  }
  it("the IPW policy value of contextual beats the current routing", () => {
    const r = builderTierPolicyReport(rows, { repo: "o/r" });
    assert.equal(r.value.current, 0.5);
    assert.ok(Math.abs(r.value.contextual - 0.9) < 1e-9, String(r.value.contextual));
    assert.ok(r.value.lift > 0.3);
  });
  it("lists per-context posteriors", () => {
    const r = builderTierPolicyReport(rows, { repo: "o/r" });
    const bug = r.contexts.find((c) => c.context === "o/r|large|bug");
    assert.ok(bug.mid.mean > 0.9 && bug.top.mean < 0.1);
    assert.match(renderBuilderTier(r), /o\/r\|large\|feature/);
  });
  it("is null without logged propensities", () => {
    const r = builderTierPolicyReport([{ arm: "mid", class: "large", kind: null, tsMs: Date.now(), reward: 1, merged: true, cost: null, behavior: null, target: null }]);
    assert.equal(r.value.contextual, null);
    assert.equal(r.value.n, 0);
  });
});
