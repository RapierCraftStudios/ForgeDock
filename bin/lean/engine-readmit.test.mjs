// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6091: a lane held on env.engine_skew is re-admitted by the engine of the agent that will run it, not the orchestrator's.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { orchestrate } from "./orchestrate.mjs";

const SKEW = { terminalReason: "needs-human", code: "recurrence.design_missing", detail: "gate fired", engineVersion: "1.66.0" };
const MERGED = { terminalReason: "merged", pr: 9 };
const run = ({ agentVersion, script }) => {
  let t = 1_000_000, k = 0;
  const calls = [];
  return orchestrate({ issues: [1], parallel: 1, readBody: async () => "", now: () => t, pollMs: 1000, version: "1.67.0",
    sleep: async (ms) => { t += Math.max(1, Number(ms) || 0); },
    envHold: { version: () => "1.67.0", maxMs: 120_000, watchMs: 30_000, agentVersion: () => agentVersion(calls.length) },
    runOne: async (n) => { calls.push(n); t += 1000; return script[Math.min(k++, script.length - 1)]; },
    remote: { max: 2, isRemote: () => true, admit: () => ({ ok: true }), onBudget: "stop", costPerMinute: 0 } })
    .then((rows) => ({ rows, calls }));
};

describe("#6091 engine-held re-admission follows the agent's engine", () => {
  it("stays held while the only agent is still on the old engine", async () => {
    const { rows, calls } = await run({ agentVersion: () => "1.66.0", script: [SKEW, MERGED] });
    assert.equal(calls.length, 1, "not relaunched onto the old agent");
    assert.equal(rows[0].outcome, "held");
    assert.equal(rows[0].code, "env.engine_skew");
    assert.equal(rows[0].engineVersion, "1.66.0", "the engine that ran stays on the row");
  });

  it("is re-admitted once the agent upgrades to the needed engine", async () => {
    const { rows, calls } = await run({ agentVersion: (n) => (n >= 1 ? "1.67.1" : "1.66.0"), script: [SKEW, MERGED] });
    assert.deepEqual(calls, [1, 1]);
    assert.equal(rows[0].outcome, "merged");
  });
});

// #6399: a skew re-admit is pinned to the host's engine, and the same skew twice is reported instead of looped.
const runCtx = ({ script, agents }) => {
  let t = 1_000_000, k = 0;
  const ctxs = [];
  return orchestrate({ issues: [1], parallel: 1, readBody: async () => "", now: () => t, pollMs: 1000, version: "1.67.0",
    sleep: async (ms) => { t += Math.max(1, Number(ms) || 0); },
    envHold: { version: () => "1.67.0", maxMs: 120_000, watchMs: 30_000, agentVersion: () => (ctxs.length >= 1 ? "1.67.1" : "1.66.0"), agents: async () => agents },
    runOne: async (n, _l, ctx) => { ctxs.push(ctx); t += 1000; return script[Math.min(k++, script.length - 1)]; },
    remote: { max: 2, isRemote: () => true, admit: () => ({ ok: true }), onBudget: "stop", costPerMinute: 0 } })
    .then((rows) => ({ rows, ctxs }));
};

describe("#6399 engine_skew re-admit", () => {
  it("#6399 re-admitted skew lane is pinned to the host engine", async () => {
    const { rows, ctxs } = await runCtx({ script: [SKEW, MERGED], agents: [] });
    assert.equal(ctxs.length, 2);
    assert.equal(ctxs[0].minLaneEngine, undefined, "the first launch is not pinned");
    assert.equal(ctxs[1].minLaneEngine, "1.67.0");
    assert.equal(rows[0].outcome, "merged");
  });

  it("#6399 repeated skew signature is not re-admitted a third time and names the stale agent", async () => {
    const agents = [{ name: "agent-a", ok: true, engine_version: "1.66.0", upgrading: "failed", upgrade_error: "apt-get update exit 6" }, { name: "agent-b", ok: true, engine_version: "1.67.1" }];
    const { rows, ctxs } = await runCtx({ script: [SKEW, SKEW, MERGED], agents });
    assert.equal(ctxs.length, 2, "no third admission");
    assert.notEqual(rows[0].outcome, "held");
    assert.equal(rows[0].code, "env.engine_skew");
    assert.match(rows[0].detail, /agent-a/);
    assert.match(rows[0].detail, /apt-get update exit 6/);
    assert.doesNotMatch(rows[0].detail, /agent-b/);
  });
});
