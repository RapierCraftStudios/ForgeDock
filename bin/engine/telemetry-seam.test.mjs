// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { makeEmitTelemetry, mapRecord } from "./telemetry-seam.mjs";

const attempt = { event: "PHASE_ATTEMPT_USAGE", phase: "build", attempt: 2, issue: 7, duration_ms: 1234, cost_usd: 0.123456789, model: "sonnet", turns: null,
  usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 } };

function harness(over = {}) {
  const calls = [];
  const emit = makeEmitTelemetry({ repo: "o/r", emitFn: (...a) => { calls.push(a); }, now: () => 5000, env: {}, ...over });
  return { calls, emit };
}

describe("engine telemetry seam", () => {
  it("#4362: phase_attempt carries the trigger, omitted when absent", () => {
    assert.equal(mapRecord({ event: "PHASE_ATTEMPT_USAGE", phase: "implement", attempt: 3, trigger: "ci_red" }, 0).payload.trigger, "ci_red");
    assert.equal("trigger" in mapRecord({ event: "PHASE_ATTEMPT_USAGE", phase: "implement", attempt: 1, trigger: null }, 0).payload, false);
    assert.equal("trigger" in mapRecord({ event: "PHASE_ATTEMPT_USAGE", phase: "implement", attempt: 1 }, 0).payload, false);
  });

  it("forge#4395: phase_attempt carries baseline_tokens and lane_profile, omitted when absent", () => {
    const p = mapRecord({ event: "PHASE_ATTEMPT_USAGE", phase: "implement", attempt: 1, baseline_tokens: 21000, lane_profile: "lane" }, 0).payload;
    assert.equal(p.baseline_tokens, 21000); assert.equal(p.lane_profile, "lane");
    const q = mapRecord({ event: "PHASE_ATTEMPT_USAGE", phase: "implement", attempt: 1 }, 0).payload;
    assert.equal("baseline_tokens" in q, false); assert.equal("lane_profile" in q, false);
  });

  it("forge#4837: PRODWATCH_METRICS maps to prodwatch_metrics, absent values omitted", () => {
    const m = mapRecord({ event: "PRODWATCH_METRICS", source: "memo", sample: 7, fp_rate: 0.25, signal_to_issue_ms: 1000, signal_to_merge_ms: null }, 0);
    assert.equal(m.event, "prodwatch_metrics");
    assert.deepEqual(m.payload, { source: "memo", sample: 7, fp_rate: 0.25, signal_to_issue_ms: 1000 });
  });

  it("forge#4257: phase_attempt carries the backend, omitted when unreported", () => {
    assert.equal(mapRecord({ event: "PHASE_ATTEMPT_USAGE", phase: "build", attempt: 1, backend: "api" }, 0).payload.backend, "api");
    // #4407: the per-attempt cost and the session running total ride along; absent fields are omitted
    const c = mapRecord({ event: "PHASE_ATTEMPT_USAGE", phase: "implement", attempt: 3, cost_usd: 2.5, cost_usd_delta: 0.123456789, cost_usd_session: 2.5 }, 0).payload;
    assert.deepEqual([c.cost_usd, c.cost_usd_delta, c.cost_usd_session], [2.5, 0.123457, 2.5]);
    const none = mapRecord({ event: "PHASE_ATTEMPT_USAGE", phase: "implement", attempt: 1, cost_usd: 1, cost_usd_delta: null }, 0).payload;
    assert.equal("cost_usd_delta" in none, false); assert.equal("cost_usd_session" in none, false);
    assert.equal("backend" in mapRecord({ event: "PHASE_ATTEMPT_USAGE", phase: "build", attempt: 1, backend: null }, 0).payload, false);
    assert.equal("backend" in mapRecord({ event: "PHASE_ATTEMPT_USAGE", phase: "build", attempt: 1 }, 0).payload, false);
  });

  it("flattens usage, omits nulls and passes repo/issue/run/phase as ctx (not payload)", async () => {
    const { calls, emit } = harness();
    await emit(attempt);
    const [event, payload, ctx] = calls[0];
    assert.equal(event, "phase_attempt");
    assert.deepEqual(payload, { attempt: 2, model: "sonnet", duration_ms: 1234, cost_usd: 0.123457, input_tokens: 1, output_tokens: 2, cache_read_tokens: 3, cache_creation_tokens: 4 });
    assert.equal(ctx.repo, "o/r");
    assert.equal(ctx.issue, 7);
    assert.equal(ctx.phase, "build");
    assert.match(ctx.run, /^r_7_\d+$/);
    for (const v of Object.values(payload)) assert.notEqual(typeof v, "object");
  });
  it("maps RUN_TERMINAL with reason, code and wall time; ignores other records", async () => {
    let t = 1000;
    const { calls, emit } = harness({ now: () => t });
    t = 61000;
    await emit({ event: "RUN_TERMINAL", reason: "needs-human", code: "review.escalated", issue: 7 });
    await emit({ event: "PHASE_START", phase: "build", issue: 7 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], "run_terminal");
    assert.deepEqual(calls[0][1], { reason: "needs-human", code: "review.escalated", wall_ms: 60000 });
    assert.equal(calls[0][2].phase, undefined);
  });
  it("#5339: RUN_TERMINAL carries verified as 0/1, omitted when absent", () => {
    assert.equal(mapRecord({ event: "RUN_TERMINAL", reason: "merged", verified: false, issue: 7 }, 10).payload.verified, 0);
    assert.equal(mapRecord({ event: "RUN_TERMINAL", reason: "merged", verified: true, issue: 7 }, 10).payload.verified, 1);
    assert.equal("verified" in mapRecord({ event: "RUN_TERMINAL", reason: "merged", issue: 7 }, 10).payload, false);
  });
  it("maps STRUCTURE_DELTA (forge#4159) to structure_delta with scalar counts and 0/1 flags", () => {
    const m = mapRecord({ event: "STRUCTURE_DELTA", issue: 7, edges_added: 1, edges_removed: 0, import_files_added: 8, import_files_removed: 2, boundary_changed: true, boundary_loosened: false }, 10);
    assert.deepEqual(m, { event: "structure_delta", phase: "implement", payload: { edges_added: 1, edges_removed: 0, import_files_added: 8, import_files_removed: 2, boundary_changed: 1, boundary_loosened: 0 } });
  });
  it("forge#4165: the merge-time STRUCTURE_DELTA and RUN_TERMINAL carry scalar lists, milestone and the pr in ctx", async () => {
    const { calls, emit } = harness();
    await emit({ event: "STRUCTURE_DELTA", issue: 7, pr: 41, phase: "merge", milestone: "M", edges_added: 1, edges_removed: 0, import_files_added: 2, import_files_removed: 0,
      boundary_changed: false, boundary_loosened: false, deps_added: [{ from: "@s/a", to: "@s/b" }], deps_removed: [], new_edges: [{ from: "@s/a", to: "@s/c", file: "x.ts" }, { from: "@s/d", to: "@s/c" }],
      removed_edges: [], top_growth: [{ file: "x.ts", lines: 9 }], decisions: [{ id: "K1", source: "lint" }, { id: "K2", source: null }] });
    await emit({ event: "RUN_TERMINAL", issue: 7, pr: 41, reason: "merged", code: null, milestone: "M", conformance_mode: "shadow", shadow_would: "conforms" });
    assert.equal(calls.length, 2);
    const [[e1, p1, c1], [e2, p2, c2]] = calls;
    assert.deepEqual([e1, c1.pr, c1.phase, e2, c2.pr], ["structure_delta", 41, "merge", "run_terminal", 41]);
    assert.deepEqual([p1.deps_added, p1.new_edges, p1.removed_edges, p1.top_growth, p1.decisions, p1.decisions_lint, p1.decisions_doc, p1.milestone],
      ["@s/a:@s/b", "@s/a:@s/c,@s/d:@s/c", "none", "x.ts+9", "K1:lint,K2:none", 1, 0, "M"]);
    for (const v of [...Object.values(p1), ...Object.values(p2)]) assert.notEqual(typeof v, "object");
    assert.deepEqual(p2, { reason: "merged", wall_ms: 0, milestone: "M", conformance_mode: "shadow", shadow_would: "conforms" });
    assert.equal(mapRecord({ event: "RUN_TERMINAL", reason: "merged", pr: 0 }, 1).pr, undefined, "no pr 0 in ctx");
  });
  it("#6442: run_terminal carries experiment_p from the experiment decision, omitted otherwise", () => {
    const decisions = [{ decision: "builder_tier", arm: "mid", p: 0.3 }, { decision: "experiment:e", arm: "a", p: 0.8 }];
    assert.equal(mapRecord({ event: "RUN_TERMINAL", reason: "merged", decisions }, 1).payload.experiment_p, 0.8);
    assert.equal("experiment_p" in mapRecord({ event: "RUN_TERMINAL", reason: "merged", decisions: [decisions[0]] }, 1).payload, false);
    assert.equal("experiment_p" in mapRecord({ event: "RUN_TERMINAL", reason: "merged" }, 1).payload, false);
  });
  it("#4705: RUN_TERMINAL carries the guard gate's added wall time beside wall_ms", () => {
    const m = mapRecord({ event: "RUN_TERMINAL", reason: "merged", wall_ms: 1000, guard_added_ms: 40 }, 1);
    assert.equal(m.payload.guard_added_ms, 40);
  });
  it("forge#4255: SANDBOX_USAGE maps to sandbox_usage with provider, minutes and cost", async () => {
    const { calls, emit } = harness();
    await emit({ event: "SANDBOX_USAGE", issue: 7, provider: "container", sandbox_id: "fdsbx-b-7", minutes: 12.5, cost_usd: 0.1234567891, batch: "b1" });
    const [event, payload, ctx] = calls[0];
    assert.equal(event, "sandbox_usage");
    assert.deepEqual(payload, { provider: "container", sandbox_id: "fdsbx-b-7", minutes: 12.5, cost_usd: 0.123457, batch: "b1" });
    assert.equal(ctx.issue, 7);
    assert.equal(ctx.phase, undefined);
  });

  it("null usage yields a record with no token fields", () => {
    assert.deepEqual(mapRecord({ event: "PHASE_ATTEMPT_USAGE", phase: "build", attempt: 1, usage: null, duration_ms: 5 }).payload, { attempt: 1, duration_ms: 5 });
  });
  it("never throws, even when the emitter throws, and honours FORGE_TELEMETRY=off", async () => {
    const boom = harness({ emitFn: () => { throw new Error("down"); } });
    await boom.emit(attempt);
    const off = harness({ env: { FORGE_TELEMETRY: "off" } });
    await off.emit(attempt);
    assert.equal(off.calls.length, 0);
  });
  it("drops records with no resolvable repo (the Node emitter would drop them) and resolves lazily once", async () => {
    let resolves = 0;
    const none = harness({ repo: null, resolveRepo: () => { resolves++; return null; } });
    await none.emit(attempt); await none.emit(attempt);
    assert.equal(none.calls.length, 0);
    assert.equal(resolves, 1);
    const some = harness({ repo: null, resolveRepo: () => "a/b" });
    await some.emit(attempt);
    assert.equal(some.calls[0][2].repo, "a/b");
  });
});

describe("first_review on run_terminal (#5345)", () => {
  it("is flattened to scalar fr_* fields and read back by stats --first-review", async () => {
    const { firstReviewLanes } = await import("../stats/first-review.mjs");
    const first_review = { state: "fail", kinds: ["conformance.omission", "conformance.scope_creep"], rounds: 2, clean: false, incomplete: false, type: "bug", surfaces: ["auth"] };
    const { payload } = mapRecord({ event: "RUN_TERMINAL", reason: "merged", code: 0, first_review }, 0);
    assert.equal("first_review" in payload, false);
    assert.deepEqual([payload.fr_state, payload.fr_kinds, payload.fr_rounds, payload.fr_clean, payload.fr_surfaces], ["fail", "conformance.omission,conformance.scope_creep", 2, 0, "auth"]);
    const [lane] = firstReviewLanes([{ event: "run_terminal", issue: 7, ts: "2026-01-01", repo: "o/r", reason: "merged", ...payload }]);
    assert.deepEqual([lane.clean, lane.rounds, lane.kinds, lane.surfaces, lane.type], [false, 2, first_review.kinds, ["auth"], "bug"]);
  });
});
