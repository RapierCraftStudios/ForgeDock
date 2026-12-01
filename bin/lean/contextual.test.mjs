// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contextOf, decideContextual, kindOf, parseContextual, readOutcomes, resolveLevel, rewardOf } from "./contextual.mjs";
import { armMetrics, decideShare } from "./abscale.mjs";
import { parseBuilderRouting, routeBuilder } from "./routing.mjs";
import { contextualDecision } from "./decision-log.mjs";

const NOW = Date.parse("2026-12-01T00:00:00Z");
const out = (arm, kind, reward, extra = {}) => ({ arm, class: "large", kind, tsMs: NOW - 86400000, reward, merged: reward > 0, cost: reward > 0 ? (arm === "mid" ? 1 : 2) : null, ...extra });
const many = (n, arm, kind, reward) => Array.from({ length: n }, () => out(arm, kind, reward));
// bug lanes: mid wins (1 vs 0); feature lanes: mid loses (0 vs 1)
const ledger = [...many(40, "mid", "bug", 1), ...many(40, "top", "bug", 0), ...many(40, "mid", "feature", 0), ...many(40, "top", "feature", 1)];
const ctx = (kind) => contextOf({ repo: "o/r", cls: "large", title: "", labels: [kind] });
const dec = (kind, seed, cfg = {}) => decideContextual({ outcomes: ledger, context: ctx(kind), seed, now: NOW, cfg });

describe("kindOf / contextOf (#6423)", () => {
  it("reads labels, then the title", () => {
    assert.equal(kindOf(["bug"], ""), "bug");
    assert.equal(kindOf([{ name: "Enhancement" }], ""), "feature");
    assert.equal(kindOf([], "fix: crash on start"), "bug");
    assert.equal(kindOf([], "feat(engine): router"), "feature");
  });
  it("negative: substrings and unrelated text are other", () => {
    for (const [l, t] of [[["debugging"], ""], [[], "prefix the build"], [[], "Address feedback"], [["chore"], "tidy up"]]) assert.equal(kindOf(l, t), "other", `${l} ${t}`);
  });
  it("class is small, large or other; repo is carried", () => {
    assert.deepEqual(contextOf({ repo: "o/r", cls: "docs-config-test", title: "x" }), { repo: "o/r", class: "other", kind: "other" });
    assert.equal(contextOf({ repo: "o/r", cls: "small" }).class, "small");
  });
});

describe("decideContextual (#6423)", () => {
  it("is deterministic for a ledger and seed", () => {
    assert.deepEqual(dec("bug", "o/r#1"), dec("bug", "o/r#1"));
  });
  it("converges per context where the global auto share cannot", () => {
    const bug = dec("bug", "o/r#1"), feat = dec("feature", "o/r#1");
    assert.ok(bug.arms.mid >= 0.9 - 1e-9, `bug ${bug.arms.mid}`);
    assert.ok(feat.arms.mid <= 0.1 + 1e-9, `feature ${feat.arms.mid}`);
    assert.equal(bug.context.level, "kind");
    // the global rule sees mid and top at 50% merge in aggregate and holds
    const ev = [];
    for (const o of ledger) { ev.push({ event: "RUN_TERMINAL", ts: "2026-11-30T00:00:00Z", builder_arm: o.arm, reason: o.merged ? "merged" : "failed" }); if (o.merged) ev.push({ event: "MERGE_LEDGER", ts: "2026-11-30T00:00:00Z", builder_arm: o.arm, zero_rework: true, cost_usd: o.cost }); }
    const g = decideShare({ metrics: armMetrics(ev, { sinceMs: 0 }), prev: 0.5 });
    assert.ok(g.share >= 0.4 && g.share <= 0.6, JSON.stringify([g.share, g.action])); // one share for both contexts: it cannot be near 0.9 for bug and 0.1 for feature
  });
  it("the floor holds in every context and probabilities sum to 1", () => {
    for (const floor of [0.1, 0.25]) for (const kind of ["bug", "feature", "other"]) {
      const d = dec(kind, "o/r#2", { floor });
      assert.ok(d.arms.mid >= floor - 1e-9 && d.arms.top >= floor - 1e-9, `${kind} ${floor}`);
      assert.ok(Math.abs(d.arms.mid + d.arms.top - 1) < 1e-9);
      assert.equal(d.p, d.arms[d.arm]);
    }
  });
  it("sparse contexts merge up to the parent until min_sample", () => {
    const sparse = [...many(3, "mid", "bug", 1), ...many(3, "top", "bug", 0), ...many(20, "mid", "feature", 1), ...many(20, "top", "feature", 1)];
    const r = resolveLevel(sparse, ctx("bug"), { minSample: 15, now: NOW });
    assert.equal(r.level, "class");
    assert.equal(r.posterior.mid.n, 23);
    const d = decideContextual({ outcomes: sparse, context: ctx("bug"), seed: "o/r#3", now: NOW });
    assert.equal(d.context.merged_from, true);
    assert.equal(resolveLevel(sparse, ctx("feature"), { minSample: 15, now: NOW }).level, "kind");
    assert.equal(resolveLevel([], ctx("bug"), { minSample: 15, now: NOW }).level, "repo");
  });
  it("an empty ledger explores near 50/50 inside the floor", () => {
    const d = decideContextual({ outcomes: [], context: ctx("bug"), seed: "o/r#4", now: NOW });
    assert.ok(d.arms.mid > 0.3 && d.arms.mid < 0.7, String(d.arms.mid));
  });
  it("old outcomes are down-weighted by the half-life", () => {
    const old = ledger.map((o) => ({ ...o, tsMs: NOW - 140 * 86400000 })), fresh = [...many(40, "mid", "bug", 0), ...many(40, "top", "bug", 1)];
    const d = decideContextual({ outcomes: [...old, ...fresh], context: ctx("bug"), seed: "o/r#5", now: NOW, cfg: { halfLifeDays: 14, minSample: 15 } });
    assert.ok(d.arms.mid < 0.5, String(d.arms.mid));
  });
  it("reward: zero-rework merge 1, merge with rework 0.5, else 0", () => {
    assert.deepEqual([rewardOf(true, true), rewardOf(true, false), rewardOf(true, undefined), rewardOf(false, true)], [1, 0.5, 0.5, 0]);
  });
  it("$/merge breaks a tie toward the cheaper arm", () => {
    const tie = [...many(30, "mid", "bug", 1), ...many(30, "top", "bug", 1)];
    const d = decideContextual({ outcomes: tie, context: ctx("bug"), seed: "o/r#6", now: NOW });
    const noCost = decideContextual({ outcomes: tie.map((o) => ({ ...o, cost: null })), context: ctx("bug"), seed: "o/r#6", now: NOW });
    assert.ok(d.arms.mid > noCost.arms.mid);
  });
});

describe("parseContextual / shadow mode (#6423)", () => {
  it("defaults to shadow; invalid values fall back; on is explicit", () => {
    assert.deepEqual(parseContextual(), { mode: "shadow", floor: 0.1, minSample: 15, halfLifeDays: 14 });
    assert.equal(parseContextual({ mode: "ON" }).mode, "on");
    assert.equal(parseContextual({ mode: "maybe", floor: 0.7, minSample: "x", halfLifeDays: -1 }).floor, 0.1);
  });
  it("parseBuilderRouting: contextual keeps largeAb 0 so routing is unchanged; auto and numbers unchanged", () => {
    const c = parseBuilderRouting({ largeAb: "contextual", contextualMode: "shadow" });
    assert.equal(c.largeAb, 0);
    assert.equal(c.largeAbContextual.mode, "shadow");
    assert.equal(parseBuilderRouting({ largeAb: 0.3 }).largeAbContextual, undefined);
    assert.equal(parseBuilderRouting({ largeAb: "auto" }).largeAbContextual, undefined);
    const contract = { deliverables: ["a.js", "b.js", "c.js"].map((path) => ({ path })) };
    const base = routeBuilder({ contract, cfg: parseBuilderRouting({}), seed: "o/r#1" }), shadow = routeBuilder({ contract, cfg: c, seed: "o/r#1" });
    assert.deepEqual(shadow, base);
  });
  it("the shadow record is builder_tier_contextual, the live one builder_tier; arms sum to 1", () => {
    const d = dec("bug", "o/r#7");
    const sh = contextualDecision(d), live = contextualDecision(d, { live: true });
    assert.equal(sh.decision, "builder_tier_contextual");
    assert.equal(live.decision, "builder_tier");
    assert.equal(sh.policy, "builder_contextual@1");
    assert.equal(sh.p, d.p);
  });
});

describe("readOutcomes (#6423)", () => {
  it("joins terminal, ledger and decisions per lane of the repo", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctx-"));
    const lines = [{ event: "DECISION_LOG", decision: "builder_tier", policy: "rule", arm: "mid", p: 0.5 }, { event: "DECISION_LOG", decision: "builder_tier_contextual", policy: "builder_contextual@1", arm: "mid", arms: { mid: 0.7, top: 0.3 }, p: 0.7 },
      { event: "RUN_TERMINAL", ts: "2026-11-30T00:00:00Z", reason: "merged", builder_arm: "mid", builder_class: "large", builder_kind: "bug" }, { event: "MERGE_LEDGER", builder_arm: "mid", zero_rework: true, cost_usd: 3 }];
    writeFileSync(join(dir, "o__r__5.jsonl"), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    writeFileSync(join(dir, "o__other__6.jsonl"), `${JSON.stringify({ event: "RUN_TERMINAL", builder_arm: "top", reason: "merged" })}\n`);
    const [o, ...rest] = readOutcomes(dir, "o/r");
    assert.equal(rest.length, 0);
    assert.deepEqual([o.arm, o.kind, o.reward, o.cost, o.behavior.p, o.target.mid], ["mid", "bug", 1, 3, 0.5, 0.7]);
  });
});
