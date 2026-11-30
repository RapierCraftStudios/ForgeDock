// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseCeilingBySize, ceilingFor, predictRestart, handoffFacts, firstEditTurn, HANDOFF_FILES_MAX, routeHandoff, buildReadsOf, ROUTE_DIGEST_MAX_BYTES, modelCeiling, ceilingInfo, restartDecision, DEFAULT_CEILING, REAL_LIMIT_SHARE } from "./ceiling.mjs";
import { contextRestartPrompt, routeDigestPrompt } from "./prompts.mjs";
import { toolStats } from "./toolstats.mjs";

describe("context ceiling helpers (#5346)", () => {
  it("parseCeilingBySize reads a string or object, ignores junk, null when empty", () => {
    assert.deepEqual(parseCeilingBySize({ context_ceiling_by_size: "S=80000, m=120000;L:0" }), { S: 80000, M: 120000, L: 0 });
    assert.deepEqual(parseCeilingBySize({ context_ceiling_by_size: { L: "160000", X: "5" } }), { L: 160000 });
    assert.equal(parseCeilingBySize({ context_ceiling_by_size: "big" }), null);
    assert.equal(parseCeilingBySize({}), null);
  });
  it("ceilingFor uses the size entry (0 included), else the global ceiling", () => {
    assert.equal(ceilingFor("L", { tokens: 120000, bySize: { L: 160000 } }), 160000);
    assert.equal(ceilingFor("L", { tokens: 120000, bySize: { L: 0 } }), 0);
    assert.equal(ceilingFor("M", { tokens: 120000, bySize: { L: 160000 } }), 120000);
    assert.equal(ceilingFor(null, { tokens: 120000, bySize: { L: 1 } }), 120000);
  });
  it("predictRestart: 60% of the ceiling predicts, named files over the ceiling are certain, off never predicts", () => {
    assert.equal(predictRestart({ ceiling: 100000, promptBytes: 4000, fileBytes: 0 }).predicted, false);
    const near = predictRestart({ ceiling: 100000, promptBytes: 4000, fileBytes: 4 * 59000 });
    assert.deepEqual([near.predicted, near.certain, near.estimate], [true, false, 60000]);
    assert.deepEqual([predictRestart({ ceiling: 100000, fileBytes: 4 * 100001 }).predicted, predictRestart({ ceiling: 100000, fileBytes: 4 * 100001 }).certain], [true, true]);
    assert.equal(predictRestart({ ceiling: 0, fileBytes: 1e9 }).predicted, false);
  });
  it("handoffFacts dedupes, drops read files that were edited, caps the list and keeps the last tool", () => {
    const uses = [{ name: "Read", path: "a" }, { name: "Read", path: "a" }, { name: "Read", path: "b" }, { name: "Edit", path: "b" }, { name: "Bash", cmd: "ls" },
      ...Array.from({ length: 40 }, (_, i) => ({ name: "Read", path: `f${i}` }))];
    const h = handoffFacts(uses, { name: "Edit", input: "x" });
    assert.deepEqual(h.edited, ["b"]);
    assert.equal(h.read.length, HANDOFF_FILES_MAX);
    assert.equal(h.readMore, 11);
    assert.deepEqual(h.last, { name: "Edit", input: "x" });
    assert.deepEqual(handoffFacts(null, null), { read: [], edited: [], readMore: 0, last: null });
  });
  it("firstEditTurn counts distinct assistant messages; toolStats exposes it", () => {
    const uses = [{ msg: "m1", name: "Read", path: "a" }, { msg: "m1", name: "Read", path: "b" }, { msg: "m2", name: "Bash" }, { msg: "m3", name: "Write", path: "c" }];
    assert.equal(firstEditTurn(uses), 3);
    assert.equal(firstEditTurn([{ msg: "m1", name: "Read" }]), null);
    assert.equal(toolStats(uses).first_edit_turn, 3);
    assert.equal("first_edit_turn" in toolStats([{ msg: "m1", name: "Read", path: "a" }]), false);
  });
  it("the restart prompt carries the established block only when there are facts, and keeps its other sections", () => {
    const base = contextRestartPrompt({ stat: "1 file", diff: "d", base: "origin/x", check: "", ceiling: 5 });
    assert.doesNotMatch(base, /<established>/);
    const p = contextRestartPrompt({ stat: "1 file", diff: "d", base: "origin/x", check: "ok", ceiling: 5, established: handoffFacts([{ name: "Read", path: "src/a.js" }], { name: "Read", input: "i" }) });
    assert.match(p, /<established>\nFiles it read[^\n]*\n- src\/a\.js\nIts last tool call: Read i/);
    assert.match(p, /<diff_stat base="origin\/x">/);
    assert.match(p, /Last validate result/);
  });
});

describe("route hand-off (#5812)", () => {
  it("routeHandoff digests a planning session above the bound, capped at half the ceiling; unknown or 0 resumes", () => {
    assert.equal(routeHandoff({ planTokens: 96000, bound: 40000, ceiling: 120000 }).digest, true);
    assert.equal(routeHandoff({ planTokens: 30000, bound: 40000, ceiling: 120000 }).digest, false);
    assert.deepEqual([routeHandoff({ planTokens: 35000, bound: 40000, ceiling: 60000 }).digest, routeHandoff({ planTokens: 35000, bound: 40000, ceiling: 60000 }).bound], [true, 30000]);
    assert.equal(routeHandoff({ planTokens: null, bound: 40000, ceiling: 120000 }).digest, false);
    assert.equal(routeHandoff({ planTokens: 500000, bound: 0, ceiling: 120000 }).digest, false);
    assert.equal(routeHandoff({ planTokens: 96000, bound: 40000 }).digestBytes, ROUTE_DIGEST_MAX_BYTES);
    assert.equal(routeHandoff({ planTokens: 96000, bound: 10000 }).digestBytes, 10000);
  });
  it("buildReadsOf takes the plan reply's last Build reads list", () => {
    assert.equal(buildReadsOf("x\nBuild reads: a.js:1-9\n- grep foo"), "a.js:1-9\n- grep foo");
    assert.equal(buildReadsOf("no list"), "");
    assert.equal(buildReadsOf(null), "");
  });
  it("routeDigestPrompt carries deliverables, decisions, open rows and reads, and stays within maxBytes", () => {
    const contract = { requirements: [{ id: "R1", quote: "do it", disposition: "deliver" }, { id: "R2", quote: "later", disposition: "defer" }],
      deliverables: [{ id: "D1", path: "src/a.js", change: "fix" }], decisions: [{ id: "K1", choice: "reuse b", justification: "b.js:3" }] };
    const p = routeDigestPrompt({ contract, read: ["src/b.js", "src/b.js"], buildReads: "src/a.js:1-5", planTokens: 96000 });
    assert.match(p, /Deliverables:\n- src\/a\.js: fix/);
    assert.match(p, /Decisions:\n- K1 reuse b \(b\.js:3\)/);
    assert.match(p, /Open \(not delivered in this lane; do not implement\):\n- R2 defer: later/);
    assert.doesNotMatch(p, /R1 deliver/);
    assert.equal(p.match(/- src\/b\.js/g).length, 1, "reads deduped");
    assert.doesNotMatch(p, /Branch state/, "no branch section without changes");
    const huge = routeDigestPrompt({ contract, read: Array.from({ length: 500 }, (_, i) => `src/${"x".repeat(80)}${i}.js`), stat: "a | 1", diff: "d".repeat(200000), maxBytes: 4096 });
    assert.ok(Buffer.byteLength(huge) <= 4096, `digest is ${Buffer.byteLength(huge)} bytes`);
    assert.match(huge, /<\/route_digest>$/);
  });
});

describe("model-aware ceiling and cost gate (#5829)", () => {
  it("modelCeiling 1M model gets about 500000", () => {
    assert.equal(modelCeiling("claude-opus-5-5[1m]"), 750000);
    assert.equal(modelCeiling("claude-sonnet-5-5"), 750000, "current Claude families have a 1M window");
    assert.equal(modelCeiling("claude-opus-4-1"), 150000, "older 200k models keep 0.75 of 200k");
    // #6328: dated legacy ids are 200k, not 1M
    for (const id of ["claude-3-5-haiku-20241022", "claude-3-5-sonnet-20241022", "claude-3-opus-20240229", "claude-sonnet-4-20250514"]) assert.equal(modelCeiling(id), 150000, id);
    for (const id of ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5", "claude-fable-5-2", "claude-opus-10-1"]) assert.equal(modelCeiling(id), 750000, id);
    assert.equal(modelCeiling("claude-opus-5-5[1m]", 0.6), 600000);
  });
  it("an unknown or missing model keeps 150000", () => {
    assert.equal(modelCeiling("some-local-model"), DEFAULT_CEILING); assert.equal(modelCeiling(null), 750000, "the CLI default model is a current 1M-window model"); assert.equal(modelCeiling("default"), 750000);
  });
  it("explicit context_ceiling_tokens wins over model default", () => {
    const m = "claude-opus-5-5[1m]";
    assert.equal(ceilingFor("M", { tokens: 90000, model: m }), 90000);
    assert.equal(ceilingFor("M", { tokens: 0, model: m }), 0, "0 = off");
    assert.equal(ceilingFor("M", { tokens: null, bySize: { M: 80000 }, model: m }), 80000);
    assert.equal(ceilingFor("L", { tokens: null, bySize: { M: 80000 }, model: m }), 750000);
    assert.equal(ceilingFor("M", { tokens: null }), 750000, "no model = the CLI default (1M window), nothing set: 0.75 of it, not off");
    assert.equal(ceilingFor("M", { tokens: null, model: "mystery-1" }), DEFAULT_CEILING);
    assert.equal(ceilingFor("L", { tokens: null, bySize: { M: 80000 } }), 750000, "a size without an entry keeps the model default");
  });
  it("restartDecision continues when restart costs more", () => {
    const d = restartDecision({ context: 200000, turnsLeft: 2, cachePrice: 0.5e-6, restartCost: 0.5, window: 1000000 });
    assert.equal(d.action, "continue"); assert.ok(d.continueCost < d.restartCost);
    assert.equal(restartDecision({ context: 200000, turnsLeft: 50, cachePrice: 0.5e-6, restartCost: 0.5, window: 1000000 }).action, "restart");
  });
  it("restartDecision restarts at the model real limit", () => {
    const d = restartDecision({ context: 1000000 * REAL_LIMIT_SHARE, turnsLeft: 0, restartCost: 100, window: 1000000 });
    assert.equal(d.action, "restart"); assert.equal(d.reason, "real_limit");
    assert.equal(restartDecision({ context: 1000, turnsLeft: 0, restartCost: 100 }).action, "restart", "unknown window never continues");
  });
});

describe("ceilingInfo: the chosen ceiling and its source (first-pass)", () => {
  it("a 200k model stops at 150000, not the 100000 that fired 126 times in 170 lanes", () => {
    assert.deepEqual(ceilingInfo("M", { tokens: null, model: "claude-sonnet-4-5" }), { ceiling: 150000, source: "model_window", window: 200000, share: 0.75 });
    // current Claude families and the CLI default have a 1M window: the ceiling is 750000, not 150000
    assert.deepEqual(ceilingInfo("M", { tokens: null, model: "claude-sonnet-5-5" }), { ceiling: 750000, source: "model_window", window: 1000000, share: 0.75 });
    assert.deepEqual(ceilingInfo("M", { tokens: null, model: null }), { ceiling: 750000, source: "model_window", window: 1000000, share: 0.75 });
  });
  it("source names where the ceiling came from", () => {
    assert.equal(ceilingInfo("M", { tokens: null, bySize: { M: 80000 }, model: "claude-sonnet-5-5" }).source, "by_size");
    assert.equal(ceilingInfo("M", { tokens: 90000 }).source, "explicit");
    assert.deepEqual(ceilingInfo("M", { tokens: null, model: "mystery-1" }), { ceiling: DEFAULT_CEILING, source: "default", window: null, share: null });
    assert.equal(ceilingInfo("M", { tokens: null, model: "claude-opus-5-5[1m]", share: 0.5 }).ceiling, 500000, "the share stays configurable");
  });
  it("agrees with ceilingFor", () => {
    for (const o of [{ tokens: null, model: "claude-haiku-5" }, { tokens: 0 }, { tokens: null, bySize: { S: 1 } }]) assert.equal(ceilingInfo("S", o).ceiling, ceilingFor("S", o));
  });
});
