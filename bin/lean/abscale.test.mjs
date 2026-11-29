// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { armMetrics, decideShare, parseAutoBounds, resolveAutoShare, readAbState } from "./abscale.mjs";
import { parseBuilderRouting, routeBuilder } from "./routing.mjs";
import { builderTierReport, renderTiers } from "../stats/query.mjs";

const m = (n, zr, mr, cost) => ({ n, merged: Math.round(n * mr), merge_rate: mr, zero_rework_rate: zr, zero_rework_n: n, cost_per_merge_usd: cost });
const ev = (arm, i, { merged = true, zero = true, cost = 1, ts = "2026-11-28T00:00:00Z" } = {}) => [
  { event: "RUN_TERMINAL", ts, builder_arm: arm, reason: merged ? "merged" : "ci.red" },
  ...(merged ? [{ event: "MERGE_LEDGER", ts, builder_arm: arm, zero_rework: zero, cost_usd: cost }] : []),
];
const NOW = Date.parse("2026-11-29T00:00:00Z");

describe("auto large_ab (#6312)", () => {
  it("parses auto and its bounds; numeric shares are unchanged", () => {
    const c = parseBuilderRouting({ largeAb: "auto", largeAbMin: "0.2", largeAbMax: "0.7", largeAbStart: "0.4" });
    assert.deepEqual([c.largeAb, c.largeAbAuto], [0, { min: 0.2, max: 0.7, start: 0.4 }]);
    assert.deepEqual(parseBuilderRouting({ largeAb: "AUTO" }).largeAbAuto, { min: 0.1, max: 0.9, start: 0.5 });
    assert.deepEqual(parseAutoBounds({ min: 0, max: 1, start: 5 }), { min: 0.1, max: 0.9, start: 0.5 });
    assert.equal("largeAbAuto" in parseBuilderRouting({ largeAb: 0.3 }), false);
  });
  it("insufficient sample keeps the start share", () => {
    const d = decideShare({ metrics: { mid: m(14, 1, 1, 0.5), top: m(40, 0.5, 0.5, 2) }, bounds: { start: 0.4 } });
    assert.deepEqual([d.action, d.share], ["insufficient", 0.4]);
    assert.equal(decideShare({ metrics: { mid: m(40, 1, 1, 1), top: m(40, 1, 1, 1) }, prev: 0.3, bounds: {} }).share, 0.3);
  });
  it("mid not worse and cheaper steps up by 0.1", () => {
    const d = decideShare({ metrics: { mid: m(20, 0.78, 0.9, 1), top: m(20, 0.8, 0.9, 2) }, prev: 0.5 });
    assert.deepEqual([d.action, d.share, d.prev], ["up", 0.6, 0.5]);
  });
  it("mid not worse but not cheaper holds", () => {
    assert.equal(decideShare({ metrics: { mid: m(20, 0.8, 0.9, 2), top: m(20, 0.8, 0.9, 2) }, prev: 0.5 }).action, "hold");
  });
  it("mid worse beyond the tolerance on either quality metric steps down, even when cheaper", () => {
    assert.deepEqual(["down", 0.4], [(d => d.action)(decideShare({ metrics: { mid: m(20, 0.6, 0.9, 1), top: m(20, 0.8, 0.9, 2) }, prev: 0.5 })), decideShare({ metrics: { mid: m(20, 0.6, 0.9, 1), top: m(20, 0.8, 0.9, 2) }, prev: 0.5 }).share]);
    assert.equal(decideShare({ metrics: { mid: m(20, 0.8, 0.8, 1), top: m(20, 0.8, 0.9, 2) }, prev: 0.5 }).action, "down");
    assert.equal(decideShare({ metrics: { mid: m(20, 0.76, 0.86, 1), top: m(20, 0.8, 0.9, 2) }, prev: 0.5 }).action, "up"); // within the 5 point tolerance
  });
  it("clamps to [min, max] and never reaches 0 or 1", () => {
    const up = { mid: m(20, 1, 1, 1), top: m(20, 0.5, 0.5, 2) }, down = { mid: m(20, 0.1, 0.1, 1), top: m(20, 1, 1, 2) };
    assert.equal(decideShare({ metrics: up, prev: 0.9 }).share, 0.9);
    assert.equal(decideShare({ metrics: down, prev: 0.1 }).share, 0.1);
    assert.equal(decideShare({ metrics: up, prev: 0.9, bounds: { min: 0.2, max: 0.95 } }).share, 0.95);
    assert.equal(decideShare({ metrics: up, prev: 0.95, bounds: { max: 1 } }).share, 0.9);
    assert.equal(decideShare({ metrics: up, prev: 0.5, bounds: { min: 0.3, max: 0.3 } }).share, 0.3);
  });
  it("is deterministic for a given ledger", () => {
    const events = [...Array.from({ length: 20 }, (_, i) => ev("mid", i, { cost: 1 })), ...Array.from({ length: 20 }, (_, i) => ev("top", i, { cost: 2 }))].flat();
    const a = decideShare({ metrics: armMetrics(events), prev: 0.5 }), b = decideShare({ metrics: armMetrics([...events]), prev: 0.5 });
    assert.deepEqual(a, b); assert.equal(a.share, 0.6);
  });
  it("armMetrics windows by ts and ignores events with no arm", () => {
    const old = ev("mid", 0, { ts: "2026-10-01T00:00:00Z" });
    const r = armMetrics([...old, ...ev("mid", 1), { event: "RUN_TERMINAL", reason: "merged" }, ...ev("top", 2, { merged: false })], { sinceMs: NOW - 14 * 86400000 });
    assert.deepEqual([r.mid.n, r.mid.merge_rate, r.top.n, r.top.merge_rate, r.top.cost_per_merge_usd], [1, 1, 1, 0, null]);
  });
});

describe("auto large_ab on disk (#6312)", async () => {
  const { mkdirSync } = await import("node:fs");
  const setup = () => {
    const home = mkdtempSync(join(tmpdir(), "abscale-")), runs = join(home, "runs"); mkdirSync(runs);
    let i = 0; const put = (repo, arm, o) => writeFileSync(join(runs, `${repo.replace("/", "__")}__${++i}.jsonl`), ev(arm, i, o).map((e) => JSON.stringify(e)).join("\n") + "\n");
    return { runs, stateDir: join(home, "ab-scale"), put };
  };
  it("steps once, then serves the stored share until the window passes; other repos are ignored", () => {
    const { runs, stateDir, put } = setup();
    for (let i = 0; i < 16; i++) { put("o/r", "mid", { cost: 1 }); put("o/r", "top", { cost: 2 }); put("x/y", "mid", { zero: false, cost: 9 }); }
    const args = { runsDir: runs, stateDir, repo: "o/r", now: NOW };
    const a = resolveAutoShare(args);
    assert.deepEqual([a.share, a.changed, a.decision.action], [0.6, true, "up"]);
    const b = resolveAutoShare({ ...args, now: NOW + 3600000 });
    assert.deepEqual([b.share, b.changed], [0.6, false]);
    assert.equal(readAbState(stateDir, "o/r").share, 0.6);
    const c = resolveAutoShare({ ...args, now: NOW + 7 * 3600000 });
    assert.deepEqual([c.share, c.changed], [0.7, true]);
    assert.equal(resolveAutoShare({ ...args, repo: "x/y" }).share, 0.5); // no top lanes: insufficient, start share
  });
  it("the resolved share drives routing; risk stays top", () => {
    const big = { deliverables: ["a.js", "b.js", "c.js", "d.js"].map((path) => ({ path })) }, risk = { deliverables: [{ path: "src/auth/x.js" }, { path: "b.js" }, { path: "c.js" }, { path: "d.js" }] };
    assert.equal(routeBuilder({ contract: big, cfg: { largeAb: 0.9 }, seed: "o/r#1" }).arm != null, true);
    assert.equal("arm" in routeBuilder({ contract: risk, cfg: { largeAb: 0.9 }, seed: "o/r#1" }), false);
  });
  it("stats --tiers renders the auto share and its metrics", () => {
    const rep = { ...builderTierReport([]), auto_scale: { share: 0.6, action: "up", computed_at: "t", window_days: 14, reason: "why", mid: m(20, 0.8, 0.9, 1), top: m(20, 0.8, 0.9, 2) } };
    const out = renderTiers(rep);
    assert.match(out, /Auto mid share .*: 0\.6/); assert.match(out, /mid: n 20, zero_rework 0\.8, merge 0\.9, \$\/merge 1/); assert.match(out, /Why: why/);
  });
});
