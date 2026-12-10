// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// Lane execution targets (#4253): config, sandbox-provider seam, ledger-tracked teardown, gc reaping, max_remote admission.
// bin/lean siblings (#6716): rollup-runner is not enumerated here. ledger-sweep (#6802) is not enumerated here either.
// bin/lean siblings (#6742): claimed is not enumerated here.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../tests/_tmp.mjs";
import { renderContract } from "./render.mjs";
import { sandboxBudgetKey } from "./liveness.mjs";
import { parseExecution, hostFallbackAllowed, SANDBOX_PROVIDERS, detectNeeds, hostCapabilityBlock, placementText, contractHostNeeds, placement, placeLane, validationWeight, hostHeadroom, scopedEnv, providerLanes, remoteHoldId, usageLimitInTail, isTransportError, isCloneFailure, isEgressTimeout, SANDBOX_EGRESS_TIMEOUT_CODE, containerProvider, providerByName, openExecutionBudget, poolCredential, remoteTransportFor, resolveDefaultExecution, repoIsPublic, proseNeedsProdRead } from "./execution.mjs";
import * as executionModule from "./execution.mjs";
import { remoteProvider } from "./sandbox-remote.mjs";
import { makeLedger, countLiveLanes } from "./ledger.mjs";
import { openBatch } from "./batch.mjs";
import { orchestrate, formatTable, formatSandboxSummary } from "./orchestrate.mjs";
import { planGc, applyGc } from "../gc.mjs";
import { orchestrateFromCli, readExecution } from "../engine-cli.mjs";

const HOST = "testhost";
const quiet = async (fn) => { const l = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = l; } };

/** In-memory provider: `results[issue]` is what the sandbox "writes"; `opts.startThrows`, `opts.teardownOk`. */
function fakeProvider(opts = {}) {
  const p = {
    name: "fake", calls: [], live: new Set(), results: {}, ledgerAtStart: null,
    idFor: (n) => `fake-${n}`,
    async start({ issue, env, secrets }) {
      p.calls.push(["start", issue]);
      p.ledgerAtStart = opts.ledger?.entries("sandbox").map((e) => e.value) ?? null;
      if (opts.startThrows) throw Object.assign(new Error("boom: no capacity"), typeof opts.startThrows === "number" ? { status: opts.startThrows } : {});
      p.live.add(issue);
      p.env = env; p.secrets = secrets;
      if (opts.finish) { const r = opts.finish(issue); if (r !== undefined) { p.results[issue] = r; p.live.delete(issue); } }
      return { provider: "fake", id: `fake-${issue}`, issue };
    },
    async status(h) { p.calls.push(["status", h.issue]); return p.live.has(h.issue) ? "running" : "exited"; },
    async fetchResult(h) { return p.results[h.issue] ?? null; },
    async teardown(h) { p.calls.push(["teardown", h.id]); p.live.delete(h.issue); return opts.teardownOk ?? true; },
    ...(opts.usage ? { usage: opts.usage } : {}),
  };
  return p;
}

const NO_BUDGET = { batchMinutes: null, batchUsd: null, dayMinutes: null, dayUsd: null, onBudget: "stop", costPerMinute: 0 };
const ledgerIn = (root, { pid = process.pid, host = HOST } = {}) => (n) => makeLedger({ root, batch: "bt", lane: `sandbox-${n}`, owner: "orch_test", issue: n, host, pid });

describe("execution config (#4253)", () => {
  it("warm_sandboxes: positive integer kept, default 0 omitted (#4912)", () => {
    assert.equal(parseExecution({ mode: "remote", warm_sandboxes: "2" }).warmSandboxes, 2);
    for (const v of [undefined, "0", "-1", "x", "1.5"]) assert.ok(!("warmSandboxes" in parseExecution({ mode: "remote", ...(v === undefined ? {} : { warm_sandboxes: v }) })));
  });
  it("pool is a known sandbox provider (#4546)", () => {
    assert.ok(SANDBOX_PROVIDERS.includes("pool"));
    assert.equal(parseExecution({ mode: "hybrid", max_remote: "1", provider: "pool" }).provider, "pool");
  });

  it("absent, empty or invalid config is local; max_remote and secrets are validated", () => {
    assert.deepEqual(parseExecution(undefined), { mode: "local", maxRemote: 0, provider: "local", image: null, secrets: [], budget: NO_BUDGET });
    assert.deepEqual(parseExecution({ mode: "cloud", max_remote: "-1" }), { mode: "local", maxRemote: 0, provider: "local", image: null, secrets: [], budget: NO_BUDGET });
    assert.deepEqual(parseExecution({ mode: "remote", max_remote: "4", image: "node:22-slim", secrets: "GH_TOKEN, bad-name,ANTHROPIC_API_KEY,GH_TOKEN" }),
      { mode: "remote", maxRemote: 4, provider: "container", image: "node:22-slim", secrets: ["GH_TOKEN", "ANTHROPIC_API_KEY"], budget: NO_BUDGET });
    assert.equal(parseExecution({ mode: "remote", provider: "My Provider" }).provider, "container");
  });

  it("remote mode with max_remote 0 pauses starts (#5933)", () => {
    assert.notEqual(placement({ mode: "remote", maxRemote: 0 }), "local");
    assert.equal(placeLane({ exec: { mode: "remote", maxRemote: 0 } }).where, "remote");
  });
  it("#5933 hybrid max_remote 0 stays local", () => {
    assert.deepEqual(placeLane({ exec: { mode: "hybrid", maxRemote: 0 } }), { where: "local", reason: "max_remote 0" });
  });

  it("placement: remote only for mode remote with max_remote >= 1; hybrid is placed per lane by placeLane (#4256)", () => {
    assert.equal(placement(parseExecution({})), "local");
    assert.equal(placement(parseExecution({ mode: "remote", max_remote: "0" })), "remote");
    assert.equal(placement(parseExecution({ mode: "hybrid", max_remote: "3" })), "local");
    assert.equal(placement(parseExecution({ mode: "remote", max_remote: "3" })), "remote");
    assert.equal(placement(undefined), "local");
  });

  it("readExecution reads the forge.yaml block; absent section is undefined", () => {
    const dir = tmpDir("exec-cfg-");
    writeFileSync(join(dir, "forge.yaml"), "project:\n  name: x\n");
    assert.equal(readExecution(dir), undefined);
    writeFileSync(join(dir, "forge.yaml"), "execution:\n  mode: remote\n  max_remote: 5\n  provider: container\n  image: node:22\n  secrets: GH_TOKEN\n");
    assert.deepEqual(readExecution(dir), { mode: "remote", maxRemote: 5, provider: "container", image: "node:22", secrets: ["GH_TOKEN"], budget: NO_BUDGET });
  });

  it("scopedEnv forwards only the batch id, the target repo and allowlisted secret names", () => {
    const env = { GH_TOKEN: "t0k", AWS_SECRET_ACCESS_KEY: "nope", HOME: "/home/x", EMPTY: "" };
    assert.deepEqual(scopedEnv({ env, secrets: ["GH_TOKEN", "EMPTY", "MISSING"], batchId: "bt", repo: "o/r" }), { FORGEDOCK_BATCH_ID: "bt", GH_REPO: "o/r", GH_TOKEN: "t0k" });
  });

  it("an unknown provider is a typed error", () => {
    assert.throws(() => providerByName("k8s", {}), (e) => e.code === "execution.provider.unknown" && /k8s/.test(e.message));
  });
});

describe("providerLanes: an unreachable provider is retried, then deferred without teardown (#4672)", () => {
  const flaky = (failPolls) => {
    const prov = fakeProvider(); let polls = 0;
    prov.live.add(7);
    const gate = () => { if (polls++ < failPolls) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); };
    prov.fetchResult = async (h) => { gate(); return prov.results[h.issue] ?? null; };
    prov.status = async (h) => { gate(); prov.calls.push(["status", h.issue]); return prov.live.has(h.issue) ? "running" : "exited"; };
    return prov;
  };
  const lanes = (prov, extra = {}) => { const root = tmpDir("exec-unreach-"); const ledgerFor = ledgerIn(root); const slept = [];
    return { slept, ledgerFor, l: providerLanes({ provider: prov, laneArgs: () => [], ledgerFor, pollMs: 1000, now: () => 1000, sleep: async (ms) => { slept.push(ms); if (slept.length === 6) { prov.results[7] = { terminalReason: "merged", pr: 9 }; prov.live.delete(7); } }, ...extra }) }; };

  it("unreachable: N failed polls then recovery yields the real result", async () => {
    const prov = flaky(3); prov.start = async () => ({ provider: "fake", id: "fake-7", issue: 7 });
    const { l, slept } = lanes(prov);
    const r = await l.runOne(7, "staging");
    assert.equal(r.terminalReason, "merged");
    assert.ok(slept.length >= 3 && slept[1] > slept[0]); // backoff
    assert.equal(prov.calls.filter((c) => c[0] === "teardown").length, 1); // only after the result
  });

  it("unreachable: down past the window yields sandbox.unreachable, no teardown, ledger kept", async () => {
    const prov = flaky(1e9); prov.start = async () => ({ provider: "fake", id: "fake-7", issue: 7 });
    const { l, ledgerFor } = lanes(prov, { unreachableWindowMs: 5000 });
    const r = await l.runOne(7, "staging");
    assert.deepEqual([r.terminalReason, r.code], ["deferred", "sandbox.unreachable"]);
    assert.equal(prov.calls.some((c) => c[0] === "teardown"), false);
    assert.deepEqual(ledgerFor(7).entries("sandbox").map((e) => e.value), ["fake-7"]);
  });

  it("#5991 transport failure with the agent answering ends sandbox.unreachable within 90 s; agent down keeps the window", async () => {
    const run = async (agentOnline) => {
      const prov = flaky(1e9); prov.start = async () => ({ provider: "fake", id: "fake-7", issue: 7 }); let total = 0;
      const r = await providerLanes({ provider: prov, laneArgs: () => [], ledgerFor: ledgerIn(tmpDir("exec-up-")), pollMs: 5000, unreachableWindowMs: 300000, agentOnline, sleep: async (ms) => { total += ms; } }).runOne(7, "staging");
      return { r, total };
    };
    const up = await run(async () => true);
    assert.deepEqual([up.r.terminalReason, up.r.code], ["deferred", "sandbox.unreachable"]);
    assert.ok(up.total <= 90000, `waited ${up.total}`);
    for (const a of [async () => false, async () => { throw new Error("router down"); }, null]) {
      const down = await run(a);
      assert.equal(down.r.code, "sandbox.unreachable");
      assert.ok(down.total >= 300000, `waited ${down.total}`);
    }
  });

  it("#5991 24 replayed attempts of one sandbox leave one budget row within 5% of the real minutes", () => {
    const file = join(tmpDir("exec-budget-"), "execution-budget.json");
    const b = openExecutionBudget({ file, now: () => 0 });
    for (let i = 1; i <= 24; i++) b.record(sandboxBudgetKey("b1", "fdrsbx-9"), { minutes: i * 5, cost_usd: 0 });
    const rows = Object.values(JSON.parse(readFileSync(file, "utf8")).days).flatMap((d) => Object.keys(d));
    assert.deepEqual(rows, ["b1#fdrsbx-9"]);
    assert.ok(Math.abs(b.dayTotals().minutes - 120) / 120 <= 0.05);
    assert.equal(b.record(sandboxBudgetKey("b1", "fdrsbx-9"), { minutes: 10 }), false); // a smaller replay changes nothing
    const before = b.dayTotals().minutes;
    b.record(sandboxBudgetKey("b1", "fdrsbx-9", 99), { minutes: 7 }); // #6023: a rerun reusing the sandbox id adds its own usage
    assert.equal(b.dayTotals().minutes, before + 7);
  });

  it("#5053 a 401 on status/result of a launched sandbox is retried, then ends sandbox.auth (capped), never engine-error", async () => {
    const e401 = () => Object.assign(new Error("sandbox status: HTTP 401 (agent a1 auth)"), { status: 401, hop: "agent", transient: true });
    const mk = (failPolls) => { const prov = flaky(0); let polls = 0; prov.start = async () => ({ provider: "fake", id: "fake-7", issue: 7 });
      prov.status = async (h) => { if (polls++ < failPolls) throw e401(); return prov.live.has(h.issue) ? "running" : "exited"; }; return prov; };
    const ok = mk(2); ok.results[7] = { terminalReason: "merged", pr: 1 }; ok.live.delete(7);
    assert.equal((await lanes(ok).l.runOne(7, "staging")).terminalReason, "merged");
    const down = mk(1e9);
    const r = await lanes(down, { unreachableWindowMs: 5000 }).l.runOne(7, "staging");
    // release review BUG-6: a persistent 401 is sandbox.auth (capped by max_deferrals), not the uncapped sandbox.unreachable
    assert.deepEqual([r.terminalReason, r.code, r.retryInSeconds], ["deferred", "sandbox.auth", 300]);
    assert.match(r.detail, /agent a1 auth/);
    assert.match(r.detail, /pool agent refused the router/);
  });

  it("#5053 launch 401 from the agent hop says the agent refused, not the forgedock token", async () => {
    const prov = fakeProvider(); prov.start = async () => { throw Object.assign(new Error("sandbox launch: HTTP 401 (agent a1 auth)"), { status: 401, hop: "agent" }); };
    const r = await lanes(prov).l.runOne(7, "staging");
    assert.equal(r.code, "sandbox.auth");
    assert.match(r.detail, /agent a1 auth.*pool agent refused the router/);
  });

  it("unreachable: adopt applies the same tolerance, and a non-transport error is still engine-error", async () => {
    const down = flaky(1e9);
    const { l } = lanes(down, { unreachableWindowMs: 3000 });
    const r = await l.adopt(7, { handle: { provider: "fake", id: "fake-7", issue: 7 } });
    assert.equal(r.code, "sandbox.unreachable");
    assert.equal(down.calls.some((c) => c[0] === "teardown"), false);
    const ok = flaky(2); ok.results[7] = { terminalReason: "merged", pr: 1 };
    assert.equal((await lanes(ok).l.adopt(7, { handle: { provider: "fake", id: "fake-7", issue: 7 } })).terminalReason, "merged");
    const bad = fakeProvider(); bad.fetchResult = async () => { throw new Error("boom"); };
    assert.equal((await lanes(bad).l.adopt(7, { handle: { provider: "fake", id: "fake-7", issue: 7 } })).terminalReason, "engine-error");
  });

  it("unreachable: classifies transport errors and parses the window key", () => {
    for (const e of [new TypeError("fetch failed"), Object.assign(new Error("x"), { code: "ECONNRESET" }), Object.assign(new Error("x"), { status: 502 }), Object.assign(new Error("x"), { name: "AbortError" })]) assert.equal(isTransportError(e), true);
    for (const e of [new Error("boom"), Object.assign(new Error("HTTP 404"), { status: 404 })]) assert.equal(isTransportError(e), false);
    for (const t of ["fatal: git clone timed out after 300s", "git clone failed: early EOF"]) assert.equal(isCloneFailure(t), true); // #4866
    for (const t of ["clone of repo ok", "", null]) assert.equal(isCloneFailure(t), false);
    assert.equal(parseExecution({}).unreachableWindowMin, undefined); // providerLanes defaults it to 5 min
    assert.equal(parseExecution({ unreachable_window_min: "2" }).unreachableWindowMin, 2);
  });
});

describe("providerLanes: runOne returns the result before sandbox teardown (#5808)", () => {
  const setup = (usage) => {
    const root = tmpDir("exec-5808-");
    const ledgerFor = ledgerIn(root);
    const prov = fakeProvider({ finish: () => ({ terminalReason: "merged", pr: 9 }), ...(usage ? { usage } : {}) });
    let release;
    const gate = new Promise((res) => { release = res; });
    const origTeardown = prov.teardown;
    prov.teardown = async (h) => { await gate; return origTeardown(h); };
    const lanes = providerLanes({ provider: prov, laneArgs: () => [], ledgerFor, pollMs: 1, now: () => 1000 });
    return { prov, lanes, release, led: ledgerFor(7) };
  };
  it("runOne resolves while teardown is pending; postRun finishes it and releases the ledger", async () => {
    const { prov, lanes, release, led } = setup();
    const r = await lanes.runOne(7, "staging"); // resolves although provider.teardown is still gated
    assert.equal(r.terminalReason, "merged");
    assert.equal(typeof r.postRun, "function");
    assert.deepEqual(led.entries("sandbox").map((e) => e.value), ["fake-7"]); // still listed until torn down
    release();
    await r.postRun();
    assert.ok(prov.calls.some((c) => c[0] === "teardown" && c[1] === "fake-7"));
    assert.equal(led.read(), null);
  });
  it("a failed teardown keeps the entry for the reaper after postRun", async () => {
    const root = tmpDir("exec-5808b-");
    const ledgerFor = ledgerIn(root);
    const prov = fakeProvider({ finish: () => ({ terminalReason: "merged" }), teardownOk: false });
    const r = await providerLanes({ provider: prov, laneArgs: () => [], ledgerFor, pollMs: 1 }).runOne(7, null);
    await r.postRun();
    assert.deepEqual(ledgerFor(7).entries("sandbox").map((e) => e.value), ["fake-7"]);
  });
  it("an unreachable provider still ends without a teardown", async () => {
    const root = tmpDir("exec-5808c-");
    const ledgerFor = ledgerIn(root);
    const prov = fakeProvider();
    prov.fetchResult = async () => { throw Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" }); };
    prov.status = async () => { throw Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" }); };
    const r = await providerLanes({ provider: prov, laneArgs: () => [], ledgerFor, pollMs: 1, unreachableWindowMs: 0, sleep: async () => {} }).runOne(7, null);
    assert.equal(prov.calls.some((c) => c[0] === "teardown"), false);
    assert.equal(r.postRun, undefined);
  });
});

describe("providerLanes: sandbox ledger and teardown on every exit path (#4253)", () => {
  const run = async ({ finish, startThrows, teardownOk, pollMs = 1 } = {}) => {
    const root = tmpDir("exec-ledger-");
    const ledgerFor = ledgerIn(root);
    const prov = fakeProvider({ finish, startThrows, teardownOk, ledger: ledgerFor(7) });
    let ticks = 0;
    const lanes = providerLanes({ provider: prov, laneArgs: () => ["--repo", "o/r"], ledgerFor, pollMs, env: { GH_TOKEN: "x" }, secrets: ["GH_TOKEN"], now: () => 1000,
      sleep: async () => { if (++ticks === 2 && !finish) { prov.results[7] = { terminalReason: "merged", pr: 9 }; prov.live.delete(7); } } });
    const started = [];
    const r = await lanes.runOne(7, "staging", { onStart: (i) => started.push(i) });
    await r.postRun?.(); // #5808: the teardown runs after the result is handed back
    return { r: Object.fromEntries(Object.entries(r).filter(([k]) => k !== "postRun")), prov, started, led: ledgerFor(7) };
  };

  it("success: registered before start, result reaches the batch, torn down and released", async () => {
    const { r, prov, started, led } = await run();
    assert.deepEqual(prov.ledgerAtStart, ["fake-7"]); // registered BEFORE the sandbox was created
    assert.deepEqual(r, { terminalReason: "merged", pr: 9, sandbox: { provider: "fake", id: "fake-7", minutes: 0, cost_usd: 0 } });
    assert.deepEqual(started, [{ handle: { provider: "fake", id: "fake-7", issue: 7, startedAt: 1000 }, remote: true }]);
    assert.ok(prov.calls.some((c) => c[0] === "teardown" && c[1] === "fake-7"));
    assert.equal(led.read(), null); // released and the empty ledger removed
  });

  it("failure result: torn down and released", async () => {
    const { r, prov, led } = await run({ finish: () => ({ terminalReason: "needs-human", detail: "ci.red" }) });
    assert.equal(r.terminalReason, "needs-human");
    assert.ok(prov.calls.some((c) => c[0] === "teardown"));
    assert.equal(led.read(), null);
  });

  it("sandbox exited without a result: engine-error row, still torn down", async () => {
    const { r, prov, led } = await run({ finish: () => null });
    assert.equal(r.terminalReason, "engine-error");
    assert.match(r.detail, /fake-7 exited without a result/);
    assert.ok(prov.calls.some((c) => c[0] === "teardown"));
    assert.equal(led.read(), null);
  });

  it("#5859 lost without a result: the engine-error carries the pool agent; usage-limit and clone-failure mappings stay", async () => {
    const lost = async (tail, agent = "legion") => {
      const prov = fakeProvider({ finish: () => null });
      const start = prov.start; prov.start = async (o) => ({ ...(await start(o)), agent });
      const lanes = providerLanes({ provider: prov, laneArgs: () => [], ledgerFor: ledgerIn(tmpDir("exec-lost-")), pollMs: 1, now: () => 1000, sleep: async () => {}, logTail: async () => tail });
      const r = await lanes.runOne(7, "staging", {});
      await r.postRun?.();
      return r;
    };
    const r = await lost("");
    assert.equal(r.terminalReason, "engine-error");
    assert.equal(r.agent, "legion");
    assert.equal(r.lostWithoutResult, true);
    assert.match(r.detail, /^sandbox fake-7 exited without a result \(no end reason reported by agent legion\)$/);
    const lim = await lost("x\n[lane] deferred: usage limit hit; resets at 3:20pm (UTC)\n");
    assert.equal(lim.terminalReason, "deferred");
    assert.equal(lim.code, "rate_limited");
    assert.equal(lim.lostWithoutResult, undefined);
    const clone = await lost("git clone failed: early EOF");
    assert.equal(clone.terminalReason, "deferred");
    assert.equal(clone.lostWithoutResult, undefined);
  });

  it("#4685 start refused with HTTP 401: deferred sandbox.auth with a long retry, never needs-human", async () => {
    const { r } = await run({ startThrows: 401 });
    assert.equal(r.terminalReason, "deferred");
    assert.equal(r.code, "sandbox.auth");
    assert.equal(r.retryInSeconds, 300);
  });

  it("start throws: typed needs-human sandbox.start_failed row (#4254), teardown still runs", async () => {
    const { r, prov, led } = await run({ startThrows: true });
    assert.equal(r.terminalReason, "needs-human");
    assert.equal(r.code, "sandbox.start_failed");
    assert.match(r.detail, /boom/);
    assert.ok(prov.calls.some((c) => c[0] === "teardown"));
    assert.equal(led.read(), null);
  });

  it("a teardown that fails keeps the sandbox listed for the reaper", async () => {
    const { led } = await run({ finish: () => ({ terminalReason: "merged" }), teardownOk: false });
    assert.deepEqual(led.entries("sandbox").map((e) => [e.value, e.provider]), [["fake-7", "fake"]]);
  });

  it("adopt after a restart: re-registers under this dispatcher, waits, tears down", async () => {
    const root = tmpDir("exec-adopt-");
    makeLedger({ root, batch: "bt", lane: "sandbox-7", owner: "orch_dead", issue: 7, host: HOST, pid: 999999 }).register("sandbox", "fake-7", { provider: "fake" });
    const ledgerFor = ledgerIn(root);
    const prov = fakeProvider();
    prov.live.add(7);
    const lanes = providerLanes({ provider: prov, laneArgs: () => [], ledgerFor, pollMs: 1, sleep: async () => { prov.results[7] = { terminalReason: "merged", pr: 3 }; prov.live.delete(7); } });
    const { postRun, ...r } = await lanes.adopt(7, { pid: undefined, remote: true, handle: { provider: "fake", id: "fake-7", issue: 7 } });
    await postRun(); // #5808
    assert.deepEqual(r, { terminalReason: "merged", pr: 3, sandbox: { provider: "fake", id: "fake-7", minutes: 0, cost_usd: 0 } });
    assert.ok(prov.calls.some((c) => c[0] === "teardown"));
    assert.equal(ledgerFor(7).read(), null);
    // Nothing to adopt (no handle): null, so orchestrate relaunches.
    assert.equal(await lanes.adopt(8, { pid: 5 }), null);
  });

  it("a sandbox an earlier attempt left behind is torn down before the relaunch", async () => {
    const root = tmpDir("exec-relaunch-");
    const ledgerFor = ledgerIn(root);
    ledgerFor(7).register("sandbox", "fake-7", { provider: "fake" });
    const prov = fakeProvider({ finish: () => ({ terminalReason: "merged" }) });
    await providerLanes({ provider: prov, laneArgs: () => [], ledgerFor, pollMs: 1 }).runOne(7, null);
    assert.deepEqual(prov.calls.map((c) => c[0]).slice(0, 2), ["teardown", "start"]);
  });
});

describe("#5204: a remote lane saved without its handle is reattached or reaped through the sandbox ledger", () => {
  const leftBy = (root, n, provider = "fake") => makeLedger({ root, batch: "bt", lane: `sandbox-${n}`, owner: "orch_old", issue: n, host: HOST, pid: 999999 })
    .register("sandbox", `fake-${n}`, { provider, handle: { provider, id: `fake-${n}`, issue: n, startedAt: 500 } });
  it("a live sandbox is reattached (onLive, then its result) and torn down after", async () => {
    const root = tmpDir("exec-5204-live-");
    leftBy(root, 7);
    const ledgerFor = ledgerIn(root);
    const prov = fakeProvider();
    prov.live.add(7);
    let live = 0;
    const lanes = providerLanes({ provider: prov, laneArgs: () => [], ledgerFor, pollMs: 1, now: () => 500, sleep: async () => { prov.results[7] = { terminalReason: "merged", pr: 4 }; prov.live.delete(7); } });
    const r = await lanes.adopt(7, { startedAt: 1, remote: true }, { onLive: () => { live++; } });
    assert.equal(live, 1, "reattached as a live lane");
    assert.equal(r.terminalReason, "merged");
    assert.equal(r.pr, 4);
    assert.ok(prov.calls.some((c) => c[0] === "teardown" && c[1] === "fake-7"));
    assert.equal(ledgerFor(7).read(), null, "the ledger entry is released");
  });
  it("a gone sandbox is reaped (torn down, ledger released) and the adopt returns null so the lane is requeued", async () => {
    const root = tmpDir("exec-5204-gone-");
    leftBy(root, 8);
    const ledgerFor = ledgerIn(root);
    const prov = fakeProvider();
    const r = await providerLanes({ provider: prov, laneArgs: () => [], ledgerFor, pollMs: 1 }).adopt(8, { startedAt: 1, remote: true });
    assert.equal(r, null);
    assert.ok(prov.calls.some((c) => c[0] === "teardown" && c[1] === "fake-8"), "reaped, never orphaned");
    assert.equal(ledgerFor(8).read(), null);
  });
  it("another provider's ledger entry, or no entry, is not adopted", async () => {
    const root = tmpDir("exec-5204-other-");
    leftBy(root, 9, "other");
    const prov = fakeProvider();
    const lanes = providerLanes({ provider: prov, laneArgs: () => [], ledgerFor: ledgerIn(root), pollMs: 1 });
    assert.equal(await lanes.adopt(9, { remote: true }), null);
    assert.equal(await lanes.adopt(10, { remote: true }), null);
    assert.ok(!prov.calls.some((c) => c[0] === "teardown"));
  });
});

describe("#6282: a dispatcher restart re-adopts every live remote sandbox by id", () => {
  const N = 5;
  const savedState = (ids) => ({ v: 1, engineVersion: "1.73.0", order: ids, deps: Object.fromEntries(ids.map((n) => [n, []])), lanes: {}, crossSeen: [], results: {},
    running: Object.fromEntries(ids.map((n) => [n, { startedAt: 1, remote: true, handle: { provider: "fake", id: `fake-${n}`, issue: n, startedAt: 1 } }])), pending: [], notBefore: {}, requeues: {}, deferrals: {} });
  it(`restart with ${N} live remote sandboxes: ${N} adopted, 0 interrupted, none torn down early, none relaunched`, async () => {
    const ids = [1, 2, 3, 4, 5];
    const root = tmpDir("exec-6282-");
    for (const n of ids) makeLedger({ root, batch: "bt", lane: `sandbox-${n}`, owner: "orch_dead", issue: n, host: HOST, pid: 999999 }).register("sandbox", `fake-${n}`, { provider: "fake", handle: { provider: "fake", id: `fake-${n}`, issue: n, startedAt: 1 } });
    const prov = fakeProvider();
    for (const n of ids) prov.live.add(n);
    let sleeps = 0;
    const lanes = providerLanes({ provider: prov, laneArgs: () => [], ledgerFor: ledgerIn(root), pollMs: 1,
      sleep: async () => { if (++sleeps >= 3) for (const n of ids) { prov.results[n] = { terminalReason: "merged", pr: 100 + n }; prov.live.delete(n); } } }); // the sandboxes finish while the new dispatcher polls
    let state = savedState(ids);
    const store = { load: () => state, save: (x) => { state = x; }, log: () => {} };
    const updates = [], launched = [];
    const rows = await orchestrate({ issues: [], parallel: 8, store, readBody: async () => "", remote: { max: 8, isRemote: () => true }, version: "1.73.1", onUpdate: (r) => updates.push(r),
      adopt: lanes.adopt, runOne: async (n) => { launched.push(n); return { terminalReason: "merged" }; } });
    assert.deepEqual(rows.map((r) => [r.issue, r.outcome, r.pr]).sort((a, b) => a[0] - b[0]), ids.map((n) => [n, "merged", 100 + n]));
    assert.equal([...rows, ...updates].filter((r) => r?.code === "run.interrupted").length, 0, "0 interrupted");
    assert.deepEqual(launched, [], "nothing relaunched: the sandboxes were adopted");
  });
  it("only a sandbox its agent reports gone is requeued; the live one is adopted", async () => {
    const root = tmpDir("exec-6282-gone-");
    for (const n of [1, 2]) makeLedger({ root, batch: "bt", lane: `sandbox-${n}`, owner: "orch_dead", issue: n, host: HOST, pid: 999999 }).register("sandbox", `fake-${n}`, { provider: "fake", handle: { provider: "fake", id: `fake-${n}`, issue: n, startedAt: 1 } });
    const prov = fakeProvider();
    prov.live.add(1); // #2 is gone on its agent
    const lanes = providerLanes({ provider: prov, laneArgs: () => [], ledgerFor: ledgerIn(root), pollMs: 1, sleep: async () => { prov.results[1] = { terminalReason: "merged", pr: 11 }; prov.live.delete(1); } });
    let state = savedState([1, 2]);
    const updates = [], launched = [];
    const rows = await orchestrate({ issues: [], parallel: 4, store: { load: () => state, save: (x) => { state = x; }, log: () => {} }, readBody: async () => "", remote: { max: 4, isRemote: () => true }, version: "1.73.1", onUpdate: (r) => updates.push(r),
      adopt: lanes.adopt, runOne: async (n) => { launched.push(n); return { terminalReason: "merged", pr: 20 + n }; } });
    assert.deepEqual(updates.filter((r) => r?.code === "run.interrupted").map((r) => r.issue), [2]);
    assert.deepEqual(launched, [2]);
    assert.deepEqual(rows.map((r) => [r.issue, r.pr]).sort((a, b) => a[0] - b[0]), [[1, 11], [2, 22]]);
  });
  it("a sandbox that reads as not running once (agent or docker hiccup) is not torn down: a later poll finds it running", async () => {
    const root = tmpDir("exec-6282-blip-");
    makeLedger({ root, batch: "bt", lane: "sandbox-7", owner: "orch_dead", issue: 7, host: HOST, pid: 999999 }).register("sandbox", "fake-7", { provider: "fake", handle: { provider: "fake", id: "fake-7", issue: 7, startedAt: 1 } });
    const prov = fakeProvider();
    let polls = 0;
    prov.status = async (h) => { prov.calls.push(["status", h.issue]); return ++polls === 1 ? "exited" : "running"; }; // one bad reading, then the sandbox answers
    const lanes = providerLanes({ provider: prov, laneArgs: () => [], ledgerFor: ledgerIn(root), pollMs: 1, sleep: async () => { if (polls >= 2) prov.results[7] = { terminalReason: "merged", pr: 5 }; } });
    let live = 0;
    const r = await lanes.adopt(7, { remote: true, handle: { provider: "fake", id: "fake-7", issue: 7, startedAt: 1 } }, { onLive: () => { live++; } });
    assert.equal(r.terminalReason, "merged");
    assert.equal(live, 1, "adopted as a live lane");
    assert.ok(!prov.calls.some((c) => c[0] === "teardown" && polls < 2), "no teardown on the first bad reading");
  });
});

describe("runner kill: a sandbox left by a dead dispatcher is reaped by gc --apply (#4253)", () => {
  it("lists the stale sandbox, removes the container, releases the ledger; a live one is only reported", async () => {
    const home = tmpDir("exec-gc-");
    const root = join(home, ".forge", "ledger");
    mkdirSync(join(home, ".forge", "tmp"), { recursive: true });
    const dead = makeLedger({ root, batch: "bt", lane: "sandbox-7", owner: "orch_1", issue: 7, host: HOST, pid: 424242 });
    dead.register("sandbox", "fdsbx-bt-7", { provider: "container", handle: { provider: "container", id: "fdsbx-bt-7", issue: 7 } });
    const live = makeLedger({ root, batch: "bt", lane: "sandbox-8", owner: "orch_2", issue: 8, host: HOST, pid: 111 });
    live.register("sandbox", "fdsbx-bt-8", { provider: "container" });
    const docker = [];
    const probes = { cwd: home, host: HOST, ledgerRoot: root, forgeTmpRoot: join(home, ".forge", "tmp"), worktreeRoot: join(home, "wt"), fs: undefined,
      alive: (pid) => pid === 111, ppid: () => 0, procsInDir: () => [], dirSize: () => 0,
      docker: async (args) => { docker.push(args.join(" ")); if (args[0] === "ps") return [JSON.stringify({ Names: "fdsbx-bt-8", Labels: "forgedock.owner=1,forgedock.expires=1", CreatedAt: "2020-01-01 00:00:00 +0000 UTC", Size: "0B" })].join("\n"); return ""; },
      git: async () => "", gh: async () => "[]" };
    delete probes.fs;
    const plan = await planGc({ probes });
    const sb = plan.items.filter((i) => i.type === "sandbox");
    assert.deepEqual(sb.map((i) => [i.id, i.action]).sort(), [["fdsbx-bt-7", "reclaim"], ["fdsbx-bt-8", "report"]]);
    // The live sandbox's container is not reclaimed by the labelled-container pass even though its label expired.
    assert.equal(plan.items.some((i) => i.type === "container" && i.id === "fdsbx-bt-8"), false);
    const res = await applyGc(plan, probes);
    assert.deepEqual(res.reclaimed.map((i) => i.id), ["fdsbx-bt-7"]);
    assert.ok(docker.includes("rm -f fdsbx-bt-7"));
    assert.equal(docker.some((d) => d.includes("fdsbx-bt-8") && d.startsWith("rm")), false);
    assert.equal(existsSync(dead.path), false);
    assert.equal(live.entries("sandbox").length, 1);
  });

  it("an unknown provider is reported, never reclaimed", async () => {
    const home = tmpDir("exec-gc-unk-");
    const root = join(home, ".forge", "ledger");
    makeLedger({ root, batch: "bt", lane: "sandbox-9", owner: "o", issue: 9, host: HOST, pid: 424243 }).register("sandbox", "x-9", { provider: "k8s" });
    const probes = { cwd: home, host: HOST, ledgerRoot: root, forgeTmpRoot: join(home, "t"), worktreeRoot: join(home, "wt"), alive: () => false, ppid: () => 0,
      procsInDir: () => [], docker: async () => "", git: async () => "", gh: async () => "[]" };
    const plan = await planGc({ probes, scopes: new Set(["sandboxes"]) });
    assert.deepEqual(plan.items.map((i) => [i.type, i.action, i.reason]), [["sandbox", "report", "unknown sandbox provider k8s"]]);
  });

  it("a sandbox-only ledger file is not a live lane on this host", () => {
    const root = tmpDir("exec-count-");
    makeLedger({ root, batch: "bt", lane: "sandbox-1", owner: "o", issue: 1, host: HOST, pid: process.pid }).register("sandbox", "s-1", { provider: "container" });
    makeLedger({ root, batch: "bt", lane: "lean-2", owner: "o", issue: 2, host: HOST, pid: process.pid }).register("worktree", "/tmp/wt-2");
    assert.equal(countLiveLanes({ root, host: HOST }), 1);
  });
});

describe("container provider (#4253)", () => {
  it("docker run: --rm --pull never, ownership labels, read-only git and cache mounts, secret names only", async () => {
    const work = tmpDir("exec-ctr-");
    const cache = join(work, "cache"); mkdirSync(cache);
    const batch = openBatch(join(work, "batches"), "bt");
    const calls = [];
    const docker = async (args, o = {}) => { calls.push({ args, env: o.env }); return "cid\n"; };
    const p = containerProvider({ batch, repo: "o/r", image: "node:22", gitDir: "/repo/.git", cacheDir: cache, docker, user: "1000:1000", now: () => 5, ttlMs: 10 });
    const h = await p.start({ issue: 7, args: ["--repo", "o/r"], env: { GH_TOKEN: "s3cret", AWS_KEY: "leak" }, secrets: ["GH_TOKEN"] });
    assert.deepEqual(h, { provider: "container", id: "fdsbx-bt-7", issue: 7 });
    const a = calls[0].args, s = a.join(" ");
    assert.deepEqual(a.slice(0, 7), ["run", "-d", "--rm", "--pull", "never", "--name", "fdsbx-bt-7"]);
    for (const l of ["forgedock.owner=1", "forgedock.batch=bt", "forgedock.lane=sandbox-7", "forgedock.issue=7", "forgedock.expires=15", "forgedock.sandbox=1"]) assert.ok(s.includes(`--label ${l}`), l);
    assert.ok(s.includes("-v /repo/.git:/src:ro"));
    assert.ok(s.includes(`-v ${cache}:/cache:ro`));
    assert.ok(s.includes(`-v ${join(work, "batches", "bt", "lanes")}:/result`));
    assert.ok(s.includes("-e GH_TOKEN") && s.includes("-e GH_REPO") && s.includes("-e FORGEDOCK_BATCH_ID"));
    assert.equal(s.includes("s3cret"), false, "secret values never in argv");
    assert.equal(s.includes("AWS_KEY") || s.includes("leak"), false, "non-allowlisted env never forwarded");
    assert.equal(calls[0].env.GH_TOKEN, "s3cret");
    assert.equal(calls[0].env.AWS_KEY, undefined);
    assert.ok(a.includes("node:22") && a.includes("run-issue") && a.at(-1) === "/result/7.json");
    assert.equal(JSON.stringify(h).includes("s3cret"), false);
  });

  it("status maps docker states; teardown treats a gone container as torn down", async () => {
    const batch = openBatch(tmpDir("exec-ctr2-"), "bt");
    let state = "running", rmErr = null;
    const docker = async (args) => {
      if (args[0] === "inspect") { if (state === null) throw new Error("Error: No such object"); return `${state}\n`; }
      if (args[0] === "rm") { if (rmErr) { const e = new Error("x"); e.stderr = rmErr; throw e; } return ""; }
      return "";
    };
    const p = containerProvider({ batch, image: "i", gitDir: "/g", docker });
    const h = { provider: "container", id: "fdsbx-bt-1", issue: 1 };
    assert.equal(await p.status(h), "running");
    state = "paused"; assert.equal(await p.status(h), "running"); // #5957
    state = "exited"; assert.equal(await p.status(h), "exited");
    state = null; assert.equal(await p.status(h), "gone");
    assert.equal(await p.teardown(h), true);
    rmErr = "Error response from daemon: No such container: fdsbx-bt-1"; assert.equal(await p.teardown(h), true);
    rmErr = "removal of container fdsbx-bt-1 is already in progress"; state = null; assert.equal(await p.teardown(h), true);
    rmErr = "Cannot connect to the Docker daemon"; state = "running"; assert.equal(await p.teardown(h), false);
    await assert.rejects(containerProvider({ batch, gitDir: "/g", docker }).start({ issue: 1 }), /execution.image/);
  });
});

describe("max_remote admission (#4253)", () => {
  it("remote lanes run up to max_remote, never take a host registry slot, the rest wait", async () => {
    let live = 0, peak = 0;
    const gates = new Map();
    const acquired = [];
    const registry = { tryAcquire: (k) => { acquired.push(k); return { ok: false, reason: "host cap 1 reached" }; }, offer: () => {}, withdraw: () => {}, release: () => {}, setLanePid: () => {}, adoptSlot: () => {} };
    const runOne = (n) => new Promise((res) => { live++; peak = Math.max(peak, live); gates.set(n, () => { live--; res({ terminalReason: "merged", pr: n }); }); });
    const done = orchestrate({ issues: [1, 2, 3], parallel: 5, runOne, readBody: async () => "", sched: { registry, batch: "bt", repo: "o/r", cap: 1 }, priorityOf: async () => 2,
      remote: { max: 2, isRemote: () => true }, pollMs: 1, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms ?? 1, 5))) });
    const until = async (c) => { for (let i = 0; i < 400 && !c(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(c()); };
    await until(() => gates.size === 2);
    assert.deepEqual([...gates.keys()], [1, 2]);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(gates.size, 2, "the third waits for a remote slot");
    gates.get(1)();
    await until(() => gates.has(3));
    gates.get(2)(); gates.get(3)();
    const rows = await done;
    assert.deepEqual(rows.map((r) => r.outcome), ["merged", "merged", "merged"]);
    assert.equal(peak, 2);
    assert.deepEqual(acquired, [], "the host cap was never consulted");
  });

  it("a resumed batch re-counts adopted remote lanes against max_remote", async () => {
    let state = { v: 1, order: [1, 2], deps: { 1: [], 2: [] }, lanes: {}, crossSeen: [], results: {}, running: { 1: { startedAt: 1, remote: true, handle: { provider: "fake", id: "fake-1", issue: 1 } } }, pending: [2], notBefore: {}, requeues: {}, deferrals: {}, engineErrors: {}, prefilter: {}, errorTimes: [], breaker: null };
    const store = { load: () => state, save: (s) => { state = s; }, log: () => {} };
    const order = [];
    const rows = await orchestrate({ issues: [], parallel: 5, store, readBody: async () => "", remote: { max: 1, isRemote: () => true },
      adopt: async (n) => { order.push(`adopt${n}`); return { terminalReason: "merged", pr: 10 + n }; },
      runOne: async (n) => { order.push(`run${n}`); return { terminalReason: "merged", pr: 20 + n }; } });
    assert.deepEqual(rows.map((r) => [r.issue, r.pr]), [[1, 11], [2, 22]]);
    assert.deepEqual(order, ["adopt1", "run2"]);
  });
});

describe("runBatch wiring (#4253)", () => {
  const leanIo = { gh: async (a) => a.includes("milestone") ? JSON.stringify({ milestone: null }) : a[0] === "repo" ? "main\n" : JSON.stringify({ body: "" }),
    git: async (a) => (a[0] === "ls-remote" ? "abc\trefs/heads/staging\n" : a[0] === "rev-parse" ? ".git\n" : "") };
  const base = (work, extra) => ({ batchRoot: join(work, "batches"), allowTmpfs: true, pollMs: 5, orchestration: { breaker: null, maxDeferrals: 3 }, io: { gh: async () => "o/r\n" }, leanIo, sched: null, maintenance: null,
    executionBudget: openExecutionBudget({ file: join(work, "execution-budget.json") }), emitTelemetry: () => {}, ...extra });

  it("execution remote: lanes go through the provider with a sandbox ledger; result reaches the batch", async () => {
    const work = tmpDir("exec-cli-");
    const ledRoot = join(work, "ledger");
    const prov = fakeProvider({ finish: (n) => ({ terminalReason: "merged", pr: 100 + n, cost_usd: 0 }) });
    const res = await quiet(() => orchestrateFromCli(["1", "2", "--repo", "o/r", "--no-prefilter"], base(work, { batchId: "be1",
      execution: parseExecution({ mode: "remote", max_remote: "2", secrets: "GH_TOKEN" }), sandboxProvider: prov,
      sandboxLedger: (n) => makeLedger({ root: ledRoot, batch: "be1", lane: `sandbox-${n}`, owner: "t", issue: n }) })));
    assert.deepEqual(res.rows.map((r) => [r.issue, r.outcome, r.pr]), [[1, "merged", 101], [2, "merged", 102]]);
    assert.deepEqual(prov.calls.filter((c) => c[0] === "start").map((c) => c[1]), [1, 2]);
    assert.deepEqual(prov.secrets, ["GH_TOKEN"]);
    assert.equal(existsSync(join(ledRoot, "be1", "sandbox-1.json")), false); // torn down and released
  });

  it("execution absent or local: today's detached lanes (the provider is never used)", async () => {
    const work = tmpDir("exec-cli-local-");
    const stub = join(work, "stub.mjs");
    writeFileSync(stub, `import { writeFileSync } from "node:fs"; const a = process.argv.slice(2); writeFileSync(a[a.indexOf("--result-file") + 1], JSON.stringify({ terminalReason: "merged", pr: 7 }));\n`);
    for (const execution of [undefined, parseExecution({ mode: "local", max_remote: "4" }), parseExecution({ mode: "hybrid", max_remote: "0" })]) {
      const prov = fakeProvider();
      const res = await quiet(() => orchestrateFromCli(["1", "--repo", "o/r", "--no-prefilter"], base(work, { batchId: `bl-${execution?.mode ?? "absent"}`, laneScript: stub, execution, sandboxProvider: prov })));
      assert.deepEqual(res.rows.map((r) => [r.issue, r.outcome, r.pr]), [[1, "merged", 7]]);
      assert.deepEqual(prov.calls, []);
    }
  });

  it("#5138: a live --set-placement local makes the next lane of a remote batch a detached host lane", async () => {
    const work = tmpDir("exec-cli-live-");
    const stub = join(work, "stub.mjs");
    writeFileSync(stub, `import { writeFileSync } from "node:fs"; const a = process.argv.slice(2); writeFileSync(a[a.indexOf("--result-file") + 1], JSON.stringify({ terminalReason: "merged", pr: 9 }));\n`);
    const root = join(work, "batches");
    let recorded = null;
    const prov = fakeProvider({ finish: (n) => {
      const b = openBatch(root, "blive");
      recorded = b.readExecution();
      if (n === 1) b.setExecution({ mode: "local" }); // the operator's --set-placement before #2 is admitted
      return { terminalReason: "merged", pr: 100 + n, cost_usd: 0 };
    } });
    const res = await quiet(() => orchestrateFromCli(["1", "2", "--repo", "o/r", "--no-prefilter", "--parallel", "1"], base(work, { batchId: "blive", laneScript: stub,
      execution: parseExecution({ mode: "remote", max_remote: "1" }), sandboxProvider: prov,
      sandboxLedger: (n) => makeLedger({ root: join(work, "ledger"), batch: "blive", lane: `sandbox-${n}`, owner: "t", issue: n }) })));
    assert.deepEqual(recorded, { provider: true });
    assert.deepEqual(res.rows.map((r) => [r.issue, r.outcome, r.pr, r.placement?.where]), [[1, "merged", 101, "remote"], [2, "merged", 9, "local"]]);
    assert.match(res.rows[1].placement.reason, /live placement/);
    assert.deepEqual(prov.calls.filter((c) => c[0] === "start").map((c) => c[1]), [1]);
  });
});

describe("execution budget and sandbox cost (#4255)", () => {
  const leanIo = { gh: async (x) => x.includes("milestone") ? JSON.stringify({ milestone: null }) : x[0] === "repo" ? "main\n" : JSON.stringify({ body: "" }),
    git: async (x) => (x[0] === "ls-remote" ? "abc\trefs/heads/staging\n" : x[0] === "rev-parse" ? ".git\n" : "") };
  const base = (work, extra) => ({ batchRoot: join(work, "batches"), allowTmpfs: true, pollMs: 5, orchestration: { breaker: null, maxDeferrals: 3 }, io: { gh: async () => "o/r\n" }, leanIo, sched: null, maintenance: null, ...extra });
  const sbx = (minutes, cost_usd = 0) => ({ provider: "fake", id: "x", minutes, cost_usd });
  // Remote lanes that each report `minutes` of sandbox time; `ctxs` records ctx.remote per launch.
  const budgetRun = ({ issues = [1, 2, 3, 4], budget, onBudget = "stop", file, store = null, minutes = 10, ctxs = [] }) => {
    const b = openExecutionBudget({ budget, file, now: () => 0 });
    return orchestrate({ issues, parallel: 1, store, readBody: async () => "", now: () => 0,
      remote: { max: 1, isRemote: () => true, admit: (u) => b.admit(u), onBudget, onUsage: (n, sb) => b.record(`bt#${n}#${ctxs.length}`, sb) },
      runOne: async (n, _l, ctx) => { ctxs.push([n, ctx.remote]); return { terminalReason: "merged", pr: n, cost_usd: 1, ...(ctx.remote ? { sandbox: sbx(minutes, 0.5) } : {}) }; } });
  };

  it("parseExecution reads the flat budget keys; invalid caps are no cap", () => {
    assert.deepEqual(parseExecution({ mode: "remote", max_remote: "2", budget_minutes: "30", budget_usd: "2.5", day_budget_minutes: "x", day_budget_usd: "-1", on_budget: "local", cost_per_minute: "0.05" }).budget,
      { batchMinutes: 30, batchUsd: 2.5, dayMinutes: null, dayUsd: null, onBudget: "local", costPerMinute: 0.05 });
    assert.equal(parseExecution({ on_budget: "fallback" }).budget.onBudget, "stop");
  });

  it("providerLanes attaches sandbox usage: from the provider, else wall clock x cost_per_minute; adopt measures from the persisted start", async () => {
    const root = tmpDir("exec-usage-");
    let t = 0;
    const now = () => t;
    const finish = () => ({ terminalReason: "merged", pr: 1 });
    const reported = fakeProvider({ finish, usage: async () => ({ minutes: 12.34, cost_usd: 0.5 }) });
    const r1 = await providerLanes({ provider: reported, laneArgs: () => [], ledgerFor: ledgerIn(root), pollMs: 1, now }).runOne(1, null);
    assert.deepEqual(r1.sandbox, { provider: "fake", id: "fake-1", minutes: 12.3, cost_usd: 0.5 });
    const wall = fakeProvider({ finish: () => { t += 10 * 60000; return finish(); } });
    const r2 = await providerLanes({ provider: wall, laneArgs: () => [], ledgerFor: ledgerIn(root), pollMs: 1, now, costPerMinute: 0.1 }).runOne(2, null);
    assert.deepEqual(r2.sandbox, { provider: "fake", id: "fake-2", minutes: 10, cost_usd: 1 });
    const throws = fakeProvider({ finish, usage: async () => { throw new Error("api down"); } });
    assert.equal((await providerLanes({ provider: throws, laneArgs: () => [], ledgerFor: ledgerIn(root), pollMs: 1, now }).runOne(3, null)).sandbox.minutes, 0);
    const adopted = fakeProvider();
    adopted.results[4] = { terminalReason: "merged", pr: 4 };
    t = 30 * 60000;
    const r4 = await providerLanes({ provider: adopted, laneArgs: () => [], ledgerFor: ledgerIn(root), pollMs: 1, now, costPerMinute: 0.1 })
      .adopt(4, { startedAt: 0, remote: true, handle: { provider: "fake", id: "fake-4", issue: 4, startedAt: 6 * 60000 } });
    assert.deepEqual(r4.sandbox, { provider: "fake", id: "fake-4", minutes: 24, cost_usd: 2.4 });
  });

  it("billable minutes a provider puts on the handle (#4254) are the lane's minutes, priced by cost_per_minute; a sandbox that never started has no usage", async () => {
    const root = tmpDir("exec-hmin-");
    const prov = fakeProvider({ finish: () => ({ terminalReason: "merged" }) });
    const start = prov.start;
    prov.start = async (o) => ({ ...(await start(o)), minutes: 7.5 });
    const r = await providerLanes({ provider: prov, laneArgs: () => [], ledgerFor: ledgerIn(root), pollMs: 1, costPerMinute: 0.2 }).runOne(1, null);
    assert.deepEqual(r.sandbox, { provider: "fake", id: "fake-1", minutes: 7.5, cost_usd: 1.5 });
    const failed = await providerLanes({ provider: fakeProvider({ startThrows: true }), laneArgs: () => [], ledgerFor: ledgerIn(root), pollMs: 1 }).runOne(2, null);
    assert.equal(failed.sandbox, undefined);
  });

  it("a batch that hits the budget admits no further remote lanes; on_budget stop holds the rest (fake provider)", async () => {
    const ctxs = [];
    const rows = await budgetRun({ budget: { batchMinutes: 20 }, file: join(tmpDir("exec-bud-"), "b.json"), ctxs });
    assert.deepEqual(ctxs, [[1, true], [2, true]], "the third lane is never started remote");
    assert.deepEqual(rows.map((r) => r.outcome), ["merged", "merged", "held", "held"]);
    assert.match(rows[2].detail, /^execution budget: batch sandbox minutes 20 >= budget_minutes 20/);
    assert.deepEqual(rows[0].sandbox, { minutes: 10, cost_usd: 0.5, attempts: 1 });
  });

  it("the USD cap through providerLanes x orchestrate: no remote start past budget_usd", async () => {
    const root = tmpDir("exec-bud-usd-");
    const prov = fakeProvider({ finish: () => ({ terminalReason: "merged" }), usage: async () => ({ minutes: 1, cost_usd: 0.75 }) });
    const lanes = providerLanes({ provider: prov, laneArgs: () => [], ledgerFor: ledgerIn(root), pollMs: 1 });
    const b = openExecutionBudget({ budget: { batchUsd: 1.5 }, file: join(root, "b.json") });
    const rows = await orchestrate({ issues: [1, 2, 3], parallel: 1, readBody: async () => "", ...lanes, remote: { max: 2, isRemote: () => true, admit: (u) => b.admit(u), onBudget: "stop" } });
    assert.deepEqual(prov.calls.filter((c) => c[0] === "start").map((c) => c[1]), [1, 2]);
    assert.deepEqual(rows.map((r) => r.outcome), ["merged", "merged", "held"]);
  });

  it("on_budget local: once the cap is hit the rest run as local lanes (ctx.remote false)", async () => {
    const ctxs = [];
    const rows = await budgetRun({ budget: { batchMinutes: 20 }, onBudget: "local", file: join(tmpDir("exec-bud-l-"), "b.json"), ctxs });
    assert.deepEqual(ctxs, [[1, true], [2, true], [3, false], [4, false]]);
    assert.deepEqual(rows.map((r) => r.outcome), ["merged", "merged", "merged", "merged"]);
    assert.equal(rows[3].sandbox, undefined);
  });

  it("budget state survives --resume: a resumed batch at the cap starts no remote lane", async () => {
    let state = null;
    const store = { load: () => state, save: (s) => { state = JSON.parse(JSON.stringify(s)); }, log: () => {} };
    const file = join(tmpDir("exec-bud-r-"), "b.json");
    await budgetRun({ budget: { batchMinutes: 20 }, file, store });
    assert.deepEqual(state.sandbox, { 1: { minutes: 10, cost_usd: 0.5, attempts: 1 }, 2: { minutes: 10, cost_usd: 0.5, attempts: 1 } });
    const ctxs = [];
    const rows = await budgetRun({ issues: [], budget: { batchMinutes: 20 }, file: join(tmpDir("exec-bud-r2-"), "fresh.json"), store, ctxs });
    assert.deepEqual(ctxs, [], "the batch total came from the saved state, not the host file");
    assert.deepEqual(rows.map((r) => r.outcome), ["merged", "merged", "held", "held"]);
    // A pre-#4255 state (no sandbox key) resumes as zero usage.
    const legacy = { v: 1, order: [5], deps: { 5: [] }, lanes: {}, crossSeen: [], results: {}, running: {}, pending: [5], notBefore: {}, requeues: {}, deferrals: {}, engineErrors: {}, prefilter: {}, errorTimes: [], breaker: null };
    const ctx2 = [];
    const r2 = await budgetRun({ issues: [], budget: { batchMinutes: 20 }, file, store: { load: () => legacy, save: () => {}, log: () => {} }, ctxs: ctx2 });
    assert.deepEqual(ctx2, [[5, true]]);
    assert.equal(r2[0].outcome, "merged");
  });

  it("host-day budget survives a schedd restart: totals reload from the file, a repeated record is not double-counted", () => {
    const file = join(tmpDir("exec-day-"), "sched", "execution-budget.json");
    const now = () => Date.parse("2026-10-20T10:00:00Z");
    const a = openExecutionBudget({ budget: { dayMinutes: 15 }, file, now });
    assert.equal(a.record("b1#fdsbx-1#100", { minutes: 10, cost_usd: 1 }), true);
    assert.equal(a.record("b1#fdsbx-1#100", { minutes: 10, cost_usd: 1 }), false);
    // #5987: cumulative samples of one sandbox are one entry holding the latest usage; the day sum tracks the log's minutes
    const u = openExecutionBudget({ budget: {}, file: join(tmpDir("exec-up-"), "b.json"), now });
    for (const m of [1, 2, 3, 5, 8, 10]) u.record("b2#fdsbx-2", { minutes: m, cost_usd: m / 10 });
    u.record("b2#fdsbx-3", { minutes: 20, cost_usd: 2 });
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(u.file, "utf8")).days["2026-10-20"]).sort(), ["b2#fdsbx-2", "b2#fdsbx-3"]);
    const logMinutes = 10 + 20;
    assert.ok(Math.abs(u.dayTotals().minutes - logMinutes) <= logMinutes * 0.05);
    const b = openExecutionBudget({ budget: { dayMinutes: 15 }, file, now }); // a fresh daemon
    assert.deepEqual(b.dayTotals(), { ok: true, day: "2026-10-20", minutes: 10, cost_usd: 1 });
    assert.equal(b.admit({ minutes: 0, cost_usd: 0, running: { minutes: 0, cost_usd: 0 } }).ok, true);
    assert.match(b.admit({ minutes: 5, cost_usd: 0, running: { minutes: 5, cost_usd: 0 } }).reason, /day_budget_minutes 15/);
    // The next UTC day starts from zero.
    assert.equal(openExecutionBudget({ budget: { dayMinutes: 15 }, file, now: () => Date.parse("2026-10-21T00:00:01Z") }).admit({}).ok, true);
    // A corrupt store fails closed only while a day cap is set, and is never overwritten.
    writeFileSync(file, "{not json");
    assert.match(openExecutionBudget({ budget: { dayUsd: 5 }, file, now }).admit({}).reason, /unreadable/);
    assert.equal(openExecutionBudget({ budget: { batchMinutes: 50 }, file, now }).admit({}).ok, true);
    assert.equal(openExecutionBudget({ budget: {}, file, now }).record("k", { minutes: 1 }), false);
    assert.equal(readFileSync(file, "utf8"), "{not json");
  });

  it("report: sandbox columns next to token cost only when a lane used a sandbox; summary line", () => {
    const local = [{ issue: 1, outcome: "merged", pr: 2, cost_usd: 1.5, minutes: 3 }];
    assert.doesNotMatch(formatTable(local), /sbx/);
    assert.equal(formatSandboxSummary(local), null);
    const rows = [{ issue: 1, outcome: "merged", pr: 2, cost_usd: 1.5, minutes: 3, sandbox: { minutes: 12.5, cost_usd: 0.25, attempts: 1 } },
      { issue: 2, outcome: "held", pr: null, cost_usd: 0, minutes: 0, detail: "execution budget: batch sandbox minutes 12.5 >= budget_minutes 10" }];
    const t = formatTable(rows);
    assert.match(t.split("\n")[0], /cost\s+sbx-min\s+sbx-\$\s+min/);
    assert.match(t, /#1\s+merged\s+#2\s+\$1\.50\s+12\.5\s+\$0\.25\s+3/);
    assert.equal(formatSandboxSummary(rows, { budget: { batchMinutes: 10, batchUsd: null, dayMinutes: null, dayUsd: 20 }, day: { ok: true, minutes: 12.5, cost_usd: 0.25 } }),
      "sandbox: 1 lane, 12.5 min, $0.25 (token cost $1.50); budget: batch 10 min, day $20; host today 12.5 min, $0.25; cap reached, 1 held");
  });

  it("report: sandbox usage agent becomes per-agent minutes on the row and a by-agent summary suffix (#4549)", async () => {
    const lines = formatSandboxSummary([
      { issue: 1, outcome: "merged", cost_usd: 1, sandbox: { minutes: 10, cost_usd: 0, attempts: 1, by_agent: { legion: 10 } } },
      { issue: 2, outcome: "merged", cost_usd: 1, sandbox: { minutes: 30.5, cost_usd: 0, attempts: 2, by_agent: { legion: 20.5, box2: 10 } } }]);
    assert.match(lines, /; by agent: legion 30\.5 min, box2 10\.0 min$/);
    assert.doesNotMatch(formatSandboxSummary([{ issue: 1, outcome: "merged", cost_usd: 1, sandbox: { minutes: 1, cost_usd: 0 } }]), /by agent/);
    const prov = fakeProvider({ finish: () => ({ terminalReason: "merged", pr: 2 }), usage: async () => ({ minutes: 7, agent: "legion" }) });
    const lanes = providerLanes({ provider: prov, laneArgs: () => [], ledgerFor: ledgerIn(tmpDir("exec-agent-")), pollMs: 1, now: () => 1000 });
    const rows = await orchestrate({ issues: [5], parallel: 1, store: null, readBody: async () => "", now: () => 0, remote: { max: 1, isRemote: () => true },
      runOne: (n, l, ctx) => lanes.runOne(n, l, ctx) });
    assert.deepEqual(rows[0].sandbox.by_agent, { legion: 7 });
  });

  it("runBatch: rows, report.json and FORGE:TELEMETRY carry each lane's sandbox usage; the host-day store records it", async () => {
    const work = tmpDir("exec-cli-cost-");
    const ledRoot = join(work, "ledger");
    const prov = fakeProvider({ finish: (n) => ({ terminalReason: "merged", pr: 100 + n, cost_usd: 2 }), usage: async (h) => ({ minutes: 5 * h.issue, cost_usd: 0.1 * h.issue }) });
    const events = [];
    const file = join(work, "day.json");
    const printed = []; // #4917: #3 stays pending (budget hold), so the batch is not finalised: no report.json, the printed report carries the sandbox lines
    const log0 = console.log; console.log = (l) => { printed.push(String(l)); };
    const res = await (async () => { try { return await orchestrateFromCli(["1", "2", "3", "--repo", "o/r", "--no-prefilter"], base(work, { batchId: "bc1",
      execution: parseExecution({ mode: "remote", max_remote: "1", budget_minutes: "15" }), sandboxProvider: prov,
      sandboxLedger: (n) => makeLedger({ root: ledRoot, batch: "bc1", lane: `sandbox-${n}`, owner: "t", issue: n }),
      executionBudget: openExecutionBudget({ budget: parseExecution({ budget_minutes: "15" }).budget, file }), emitTelemetry: (rec) => { events.push(rec); } })); } finally { console.log = log0; } })();
    assert.deepEqual(res.rows.map((r) => [r.issue, r.outcome, r.sandbox?.minutes ?? null]), [[1, "merged", 5], [2, "merged", 10], [3, "held", null]]);
    assert.equal(openBatch(join(work, "batches"), "bc1").readReport(), null);
    assert.deepEqual(res.rows[1].sandbox, { minutes: 10, cost_usd: 0.2, attempts: 1 });
    const text = printed.join("\n");
    assert.match(text, /sandbox: 2 lanes, 15\.0 min, \$0\.30 \(token cost \$4\.00\); budget: batch 15 min/);
    assert.match(text, /sbx-min/);
    assert.deepEqual(events.filter((e) => e.event === "SANDBOX_USAGE").map((e) => [e.issue, e.minutes, e.cost_usd, e.batch]), [[1, 5, 0.1, "bc1"], [2, 10, 0.2, "bc1"]]);
    assert.equal(Object.keys(JSON.parse(readFileSync(file, "utf8")).days[new Date().toISOString().slice(0, 10)]).length, 2);
  });
});

describe("hybrid placement (#4256)", () => {
  const hy = (max = "2") => parseExecution({ mode: "hybrid", max_remote: max });
  const HEAVY = { heavy: true, signals: ["tsc", "eslint"] }, LIGHT = { heavy: false, signals: [] };
  const ROOMY = { ok: true, detail: "" }, BUSY = { ok: false, detail: "mem 900 MB < 4096 MB" };

  it("placeLane is pure and decides from the facts in order", () => {
    const cases = [
      [{ exec: parseExecution({}) }, "local", "mode local"],
      [{ exec: parseExecution({ mode: "remote", max_remote: "3" }), weight: LIGHT }, "remote", "mode remote"],
      [{ exec: parseExecution({ mode: "remote", max_remote: "0" }) }, "remote", "mode remote"],
      [{ exec: hy("0"), weight: HEAVY }, "local", "max_remote 0"],
      [{ exec: hy(), verifyMode: "ci", weight: HEAVY, headroom: BUSY }, "local", "verify.mode ci: validation runs on CI, not billed twice"],
      [{ exec: hy(), labels: ["Documentation"], weight: HEAVY, headroom: BUSY }, "local", "docs-only lane"],
      [{ exec: hy(), labels: ["type:docs"], weight: HEAVY }, "local", "docs-only lane"],
      [{ exec: hy(), verifyMode: "hybrid", weight: HEAVY, headroom: ROOMY }, "remote", "heavy validation: tsc, eslint"],
      [{ exec: hy(), labels: ["bug"], weight: LIGHT, headroom: BUSY }, "remote", "host without headroom: mem 900 MB < 4096 MB"],
      [{ exec: hy(), weight: LIGHT, headroom: ROOMY }, "local", "light lane, host has headroom"],
      [{ exec: hy(), weight: null, headroom: null }, "local", "light lane, host has headroom"],
      [{}, "local", "mode local"],
      [undefined, "local", "mode local"],
      [{ exec: hy(), labels: "docs", weight: { heavy: true, signals: null } }, "remote", "heavy validation"],
    ];
    for (const [facts, where, reason] of cases) assert.deepEqual(placeLane(facts), { where, reason }, JSON.stringify(facts));
    const facts = { exec: hy(), weight: HEAVY, headroom: ROOMY, labels: ["x"] };
    const snap = JSON.stringify(facts);
    assert.deepEqual(placeLane(facts), placeLane(facts));
    assert.equal(JSON.stringify(facts), snap, "inputs are not mutated");
  });

  it("validationWeight reads the repo's own toolchain facts (multi-ecosystem)", async () => {
    const repoWith = (files) => { const d = tmpDir("vw-"); for (const [f, t] of Object.entries(files)) writeFileSync(join(d, f), t); return d; };
    assert.deepEqual(await validationWeight({ cwd: repoWith({ "README.md": "x" }) }), { heavy: false, signals: [] });
    assert.deepEqual(await validationWeight({ cwd: repoWith({ "Cargo.toml": "[package]" }) }), { heavy: true, signals: ["cargo"] });
    assert.deepEqual(await validationWeight({ cwd: repoWith({ "go.mod": "module x" }) }), { heavy: true, signals: ["go"] });
    assert.deepEqual(await validationWeight({ cwd: repoWith({ "pyproject.toml": "[project]" }) }), { heavy: true, signals: ["python"] });
    const js = await validationWeight({ cwd: repoWith({ "tsconfig.json": "{}", "package.json": JSON.stringify({ packageManager: "pnpm@10.4.1", scripts: { test: "vitest", start: "node ." } }) }) });
    assert.deepEqual(js, { heavy: true, signals: ["tsc", "test script", "pnpm"] });
    assert.deepEqual(await validationWeight({ cwd: repoWith({ "package.json": JSON.stringify({ scripts: { start: "node ." } }) }), precheckCommands: ["pnpm run test", "echo ok"] }),
      { heavy: true, signals: ["pnpm"] });
    assert.deepEqual(await validationWeight({ cwd: repoWith({}), precheckCommands: ["echo ok", "git diff --check"] }), { heavy: false, signals: [] });
  });

  it("validationWeight sees monorepo subdirectory markers (#4523)", async () => {
    const repo = (files) => { const d = tmpDir("vw-mono-"); for (const [f, t] of Object.entries(files)) { mkdirSync(join(d, f, ".."), { recursive: true }); writeFileSync(join(d, f), t); } return d; };
    const mono = repo({ "package.json": "{}", "services/x/pyproject.toml": "[project]", "web/tsconfig.json": "{}" });
    assert.deepEqual(await validationWeight({ cwd: mono }), { heavy: true, signals: ["python", "tsc"] });
    assert.equal((await validationWeight({ cwd: repo({ "web/package.json": JSON.stringify({ scripts: { lint: "eslint ." } }) }) })).heavy, true);
    assert.deepEqual(await validationWeight({ cwd: repo({ "node_modules/a/tsconfig.json": "{}", ".git/x/go.mod": "m", "a/b/c/Cargo.toml": "x" }) }), { heavy: false, signals: [] });
  });

  it("execution.heavy overrides placement only (#4523)", () => {
    const hy = (heavy) => parseExecution({ mode: "hybrid", max_remote: "2", ...(heavy === undefined ? {} : { heavy }) });
    assert.equal(hy().heavy, undefined);
    assert.equal(hy("TRUE").heavy, true);
    assert.equal(hy("false").heavy, false);
    assert.equal(hy("maybe").heavy, undefined);
    const LIGHT = { heavy: false, signals: [] }, HEAVY = { heavy: true, signals: ["tsc"] };
    assert.deepEqual(placeLane({ exec: hy("true"), weight: LIGHT, headroom: { ok: true } }), { where: "remote", reason: "execution.heavy: true" });
    assert.deepEqual(placeLane({ exec: hy("false"), weight: HEAVY, headroom: { ok: true } }), { where: "local", reason: "light lane, host has headroom" });
    assert.equal(placeLane({ exec: hy("false"), weight: HEAVY, headroom: { ok: false, detail: "mem" } }).where, "remote");
    assert.equal(placeLane({ exec: hy("true"), verifyMode: "ci", weight: LIGHT }).where, "local");
    assert.equal(placeLane({ exec: parseExecution({ mode: "hybrid", max_remote: "0", heavy: "true" }), weight: LIGHT }).where, "local");
  });

  it("hostHeadroom: memory below the admission floor plus one heavy step, or a configured load ceiling", () => {
    const host = (mem, load = 1, cores = 4) => ({ memAvailableMb: () => mem, loadAvg1: () => load, cores: () => cores });
    assert.deepEqual(hostHeadroom({ host: host(8000) }), { ok: true, detail: "" });
    assert.deepEqual(hostHeadroom({ host: host(3000) }), { ok: false, detail: "mem 3000 MB < 4096 MB" });
    assert.deepEqual(hostHeadroom({ cfg: { min_free_mem_mb: 512 }, heavyCfg: { step_mem_mb: 1024 }, host: host(3000) }), { ok: true, detail: "" });
    assert.deepEqual(hostHeadroom({ cfg: { max_load_per_core: 2 }, host: host(8000, 12, 4) }), { ok: false, detail: "load 3.0/core > 2" });
    assert.deepEqual(hostHeadroom({ host: host(8000, 99, 1) }), { ok: true, detail: "" }, "load is ignored without max_load_per_core");
    assert.deepEqual(hostHeadroom({ host: { memAvailableMb: () => { throw new Error("x"); } } }), { ok: true, detail: "" });
    assert.deepEqual(hostHeadroom({ cfg: { enabled: false }, host: host(10) }), { ok: true, detail: "" });
  });

  const run = (opts) => {
    const ctxs = [];
    const done = orchestrate({ issues: opts.issues ?? [1, 2, 3], parallel: opts.parallel ?? 5, readBody: async () => "", now: () => 0, pollMs: 1,
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms ?? 1, 5))), remote: opts.remote,
      runOne: async (n, _l, ctx) => { ctxs.push([n, ctx.remote, ctx.placement]); if (opts.gate) await opts.gate(n); return { terminalReason: "merged", pr: n, ...(ctx.remote ? { sandbox: { provider: "fake", id: `f${n}`, minutes: 10, cost_usd: 0 } } : {}) }; } });
    return { done, ctxs };
  };

  it("hybrid: a heavy lane goes remote, a light lane stays local; the placement reaches runOne and the row", async () => {
    const place = (n) => (n === 1 ? { where: "remote", reason: "heavy validation: tsc" } : { where: "local", reason: "docs-only lane" });
    const { done, ctxs } = run({ issues: [1, 2], remote: { max: 2, place, isRemote: () => true, fallbackLocal: true } });
    const rows = await done;
    assert.deepEqual(ctxs.sort((a, b) => a[0] - b[0]), [[1, true, { where: "remote", reason: "heavy validation: tsc" }], [2, false, { where: "local", reason: "docs-only lane" }]]);
    assert.deepEqual(rows.map((r) => r.placement), [{ where: "remote", reason: "heavy validation: tsc" }, { where: "local", reason: "docs-only lane" }]);
  });

  it("hybrid: max_remote reached runs the next remote-placed lane locally instead of waiting", async () => {
    const gates = new Map();
    const gate = (n) => new Promise((r) => gates.set(n, r));
    const { done, ctxs } = run({ issues: [1, 2, 3], gate, remote: { max: 1, place: () => ({ where: "remote", reason: "heavy validation: go" }), fallbackLocal: true } });
    for (let i = 0; i < 200 && gates.size < 3; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(gates.size, 3, "all three run at once: one remote, two local");
    for (const g of gates.values()) g();
    const rows = await done;
    assert.deepEqual(ctxs.map((c) => [c[0], c[1]]), [[1, true], [2, false], [3, false]]);
    assert.equal(rows[1].placement.where, "local");
    assert.equal(rows[1].placement.reason, "fallback to local: max_remote 1 reached (heavy validation: go)");
  });

  it("hybrid: an exhausted execution budget runs the rest locally even under on_budget stop", async () => {
    const work = tmpDir("hy-budget-");
    const b = openExecutionBudget({ budget: { batchMinutes: 10 }, file: join(work, "b.json"), now: () => 0 });
    const { done, ctxs } = run({ issues: [1, 2, 3], parallel: 1, remote: { max: 1, place: () => ({ where: "remote", reason: "heavy validation" }), fallbackLocal: true, onBudget: "stop", admit: (u) => b.admit(u) } });
    const rows = await done;
    assert.deepEqual(rows.map((r) => r.outcome), ["merged", "merged", "merged"]);
    assert.deepEqual(ctxs.map((c) => [c[0], c[1]]), [[1, true], [2, false], [3, false]]);
    assert.match(rows[1].placement.reason, /^fallback to local: execution budget: batch sandbox minutes 10 >= budget_minutes 10/);
    assert.match(rows[2].placement.reason, /^fallback to local: execution budget: /);
  });

  it("mode remote is unchanged: a full max_remote waits and a budget refusal stops", async () => {
    const work = tmpDir("rm-budget-");
    const b = openExecutionBudget({ budget: { batchMinutes: 10 }, file: join(work, "b.json"), now: () => 0 });
    const { done, ctxs } = run({ issues: [1, 2], parallel: 1, remote: { max: 1, isRemote: () => true, onBudget: "stop", admit: (u) => b.admit(u) } });
    const rows = await done;
    assert.deepEqual(rows.map((r) => r.outcome), ["merged", "held"]);
    assert.deepEqual(ctxs.map((c) => [c[0], c[1]]), [[1, true]]);
  });

  it("runBatch wiring: hybrid routes per lane and passes --placement to the local lane", async () => {
    const work = tmpDir("exec-cli-hybrid-");
    const stub = join(work, "stub.mjs");
    writeFileSync(stub, `import { writeFileSync } from "node:fs"; const a = process.argv.slice(2); writeFileSync(a[a.indexOf("--result-file") + 1], JSON.stringify({ terminalReason: "merged", pr: 7, detail: a.slice(a.indexOf("--placement")).slice(0, 4).join("|") }));\n`);
    const labels = { 1: [], 2: [{ name: "docs" }] };
    const leanIo = { gh: async (a) => a.includes("milestone") ? JSON.stringify({ milestone: null }) : a[0] === "repo" ? "main\n" : JSON.stringify({ body: "", labels: labels[Number(a[2])] ?? [] }),
      git: async (a) => (a[0] === "ls-remote" ? "abc\trefs/heads/staging\n" : a[0] === "rev-parse" ? ".git\n" : "") };
    const prov = fakeProvider({ finish: (n) => ({ terminalReason: "merged", pr: 100 + n, cost_usd: 0 }) });
    const res = await quiet(() => orchestrateFromCli(["1", "2", "--repo", "o/r", "--no-prefilter"], { batchRoot: join(work, "batches"), allowTmpfs: true, pollMs: 5,
      orchestration: { breaker: null, maxDeferrals: 3 }, io: { gh: async () => "o/r\n" }, leanIo, sched: null, maintenance: null, batchId: "bh1", laneScript: stub,
      executionBudget: openExecutionBudget({ file: join(work, "execution-budget.json") }), emitTelemetry: () => {},
      execution: parseExecution({ mode: "hybrid", max_remote: "2" }), verify: { mode: "local" }, validationWeight: { heavy: true, signals: ["tsc"] }, hostHeadroom: () => ({ ok: true, detail: "" }),
      sandboxProvider: prov, sandboxLedger: (n) => makeLedger({ root: join(work, "ledger"), batch: "bh1", lane: `sandbox-${n}`, owner: "t", issue: n }) }));
    assert.deepEqual(res.rows.map((r) => [r.issue, r.outcome, r.pr]), [[1, "merged", 101], [2, "merged", 7]]);
    assert.deepEqual(prov.calls.filter((c) => c[0] === "start").map((c) => c[1]), [1]);
    assert.equal(res.rows[1].detail, "--placement|local|--placement-reason|docs-only lane");
    assert.deepEqual(res.rows[0].placement, { where: "remote", reason: "heavy validation: tsc" });
  });
});

describe("#5923: egress timeout classification", () => {
  it("isEgressTimeout matches network hangs only", () => {
    assert.equal(SANDBOX_EGRESS_TIMEOUT_CODE, "sandbox.egress_timeout");
    assert.equal(isEgressTimeout("ssh: connect: Connection timed out"), true);
    assert.equal(isEgressTimeout("fatal: unable to access: Failed to connect to github.com"), true);
    assert.equal(isEgressTimeout("fatal: repository not found"), false);
  });
});

describe("#5652: host fallback policy", () => {
  it("parseExecution reads execution.host_fallback only when explicit", () => {
    assert.equal(parseExecution({ mode: "remote" }).hostFallback, undefined);
    assert.equal(parseExecution({ mode: "remote", host_fallback: "true" }).hostFallback, true);
    assert.equal(parseExecution({ mode: "remote", host_fallback: "false" }).hostFallback, false);
  });
  it("hostFallbackAllowed: role orchestrator is off, role unset is on, explicit opt-in overrides", () => {
    assert.equal(hostFallbackAllowed({ hostRole: "orchestrator" }), false);
    assert.equal(hostFallbackAllowed({}), true);
    assert.equal(hostFallbackAllowed({ hostRole: "worker" }), true);
    assert.equal(hostFallbackAllowed({ hostRole: "orchestrator", hostFallback: true }), true);
    assert.equal(hostFallbackAllowed({ hostFallback: false }), false);
  });
});

describe("#4547: fallback_local and agent liveness", () => {
  it("parseExecution: fallback_local is opt-in", () => {
    assert.equal(parseExecution({ mode: "remote", max_remote: "2" }).fallbackLocal, undefined);
    assert.equal(parseExecution({ mode: "remote", max_remote: "2", fallback_local: "true" }).fallbackLocal, true);
    assert.equal(parseExecution({ mode: "remote", fallback_local: "yes" }).fallbackLocal, undefined);
  });
  it("#5112 parseExecution: capacity_fallback_after is a positive integer, absent otherwise", () => {
    assert.equal(parseExecution({ mode: "remote", fallback_local: "true", capacity_fallback_after: "5" }).capacityFallbackAfter, 5);
    for (const v of [undefined, "", "0", "-1", "2.5", "x"]) assert.equal("capacityFallbackAfter" in parseExecution({ mode: "remote", capacity_fallback_after: v }), false, String(v));
  });
  it("transport capacity carries free and liveness; none valid is unknown", async () => {
    const { httpTransport } = await import("./sandbox-remote.mjs");
    const cap = async (data, ok = true) => httpTransport({ endpoint: "http://pool.test", token: "t", fetchFn: async () => ({ ok, status: ok ? 200 : 500, headers: new Headers(), text: async () => JSON.stringify(data) }) }).capacity();
    assert.deepEqual(await cap({ online: 0, total: 2, agents: [] }), { online: 0, total: 2 });
    assert.deepEqual(await cap({ free: 3 }), { free: 3 });
    assert.equal(await cap({ online: -1 }), null);
    assert.equal(await cap({ online: 1 }, false), null);
  });
});

describe("host capabilities in placement (#4542)", () => {
  it("placeLane: a need the provider does not relay is local in remote and hybrid mode, with the reason", () => {
    assert.deepEqual(placeLane({ exec: { mode: "remote" }, needs: ["sops"] }), { where: "local", reason: "host capability: sops" });
    assert.deepEqual(placeLane({ exec: { mode: "hybrid", maxRemote: 2, heavy: true }, needs: ["prod_monitor", "sops"] }), { where: "local", reason: "host capability: prod_monitor, sops" });
    assert.equal(placeLane({ exec: { mode: "remote", maxRemote: 2 }, needs: ["sops"], relays: ["sops"] }).where, "remote");
  });

  it("no needs: placement is unchanged", () => {
    assert.deepEqual(placeLane({ exec: { mode: "remote", maxRemote: 2 }, needs: [] }), { where: "remote", reason: "mode remote" });
    assert.deepEqual(placeLane({ exec: { mode: "remote", maxRemote: 2 } }), { where: "remote", reason: "mode remote" });
    assert.equal(placeLane({ exec: { mode: "hybrid", maxRemote: 2, heavy: true } }).where, "remote");
  });

  it("detectNeeds: built-in signals, declared names and declared patterns, zero LLM", () => {
    assert.deepEqual(detectNeeds("Edit `.secrets/prod.enc.yaml` and run ssh ovh-monitor; see credentials.yaml"), ["ops_credentials", "prod_monitor", "sops"]);
    assert.deepEqual(detectNeeds("plain change to src/a.js"), []);
    const exec = parseExecution({ mode: "remote", max_remote: "2", host_capabilities: "vault, Bad Name", host_capability_patterns: "vault:vault\\s+kv, x:(" });
    assert.deepEqual(exec.hostCapabilities, ["vault"]);
    assert.deepEqual(exec.hostCapabilityPatterns, [{ name: "vault", pattern: "vault\\s+kv" }]);
    assert.deepEqual(detectNeeds("run vault kv get", exec), ["vault"]);
    assert.deepEqual(detectNeeds("needs the Vault", exec), ["vault"]);
  });

  it("hostCapabilityBlock: only declared capabilities count; a mixed or unknown need stays a human block", () => {
    const caps = { hostCapabilities: ["sops"] };
    assert.deepEqual(hostCapabilityBlock("this lane has no sops key", caps), ["sops"]);
    assert.deepEqual(hostCapabilityBlock("this lane has no sops key", null), []);
    assert.deepEqual(hostCapabilityBlock("no sops key and no ssh ovh-monitor", caps), []);
    assert.deepEqual(hostCapabilityBlock("owner must create an account", caps), []);
  });

  it("#5080 the read-only prod monitor is a host capability by its own name or as read-only production telemetry, declared or not", () => {
    const text = "D1 is gated by contract decision K1 on read-only production telemetry: a host-only prod_monitor capability this sandbox lacks";
    assert.deepEqual(detectNeeds(text), ["prod_monitor"]);
    assert.deepEqual(hostCapabilityBlock(text, null), ["prod_monitor"]);
    assert.deepEqual(hostCapabilityBlock(text, { hostCapabilities: ["sops"] }), []);
    assert.deepEqual(hostCapabilityBlock("no sops key", null), []);
  });

  it("#4785 placementText: body, FORGE:DECISION comments and the last frozen contract's validate commands", () => {
    const exec = parseExecution({ mode: "remote", max_remote: 2, host_capabilities: "promtool" });
    const k = (cmd) => "<!-- FORGE:CONTRACT -->\n<!-- FORGE:PLAN -->\n" + renderContract({ requirements: [], deliverables: [], validate: [{ id: "V1", command: cmd }] }, "abcdef123456");
    const comments = [{ body: "<!-- FORGE:DECISION -->\n## Decision\ngather the data via `ssh ovh-monitor obs-psql`" }, { body: k("node --test a.mjs") },
      { body: k("promtool test rules x.yml") }, { body: "just chatter about sops" }, "not an object", null];
    const t = placementText({ body: "add an alert", comments });
    assert.deepEqual(detectNeeds(t, exec), ["prod_monitor", "promtool"]);
    assert.doesNotMatch(t, /chatter|node --test a\.mjs/);
    assert.deepEqual(detectNeeds("add an alert", exec), []); // the body alone: what placement read before #4785
    assert.equal(placementText({ body: "b", comments: undefined }), "b");
    assert.equal(placementText(), "");
  });

  it("#4785 contractHostNeeds: only declared capabilities in validate commands", () => {
    const caps = { hostCapabilities: ["promtool"] };
    const c = { validate: [{ id: "V1", command: "node --test a.mjs" }, { id: "V2", command: "promtool check rules r.yml" }, { id: "V3", command: "sops -d x.enc.yaml" }] };
    assert.deepEqual(contractHostNeeds(c, caps), { caps: ["promtool"], ids: ["V2"] });
    assert.deepEqual(contractHostNeeds(c, null), { caps: [], ids: [] });
    assert.deepEqual(contractHostNeeds(null, caps), { caps: [], ids: [] });
  });

  it("#4776 placementText ignores quoted evidence in the body (AlterLab #37290-#37317 fixture)", () => {
    const rows = JSON.parse(readFileSync(new URL("../tests/fixtures/alterlab-capability-bodies.json", import.meta.url), "utf8"));
    assert.equal(rows.length, 6);
    for (const r of rows) {
      assert.deepEqual(detectNeeds(placementText({ body: r.body })), r.needs, `#${r.issue}: ${r.note}`);
      if (!r.needs.length) assert.ok(detectNeeds(r.body).includes("prod_monitor"), `#${r.issue} pinned before #4776`);
    }
  });

  it("#4776 placementText: fences, quotes, comments and evidence sections are dropped, prose and decisions stay", () => {
    const body = "Intro.\n```sh\nssh ovh-monitor obs-psql\n```\n> ssh ovh-monitor\n<!-- FORGE:STATE\n{\"reason\":\"prod_monitor\"}\n-->\n## Logs\nobs-psql here\n### Sub\nobs-psql sub\n## Plan\nneeds sops access\n";
    assert.deepEqual(detectNeeds(placementText({ body })), ["sops"]);
    assert.deepEqual(detectNeeds(placementText({ body: "~~~\nobs-psql\n~~~\nrun `obs-psql`" })), []);
    assert.deepEqual(detectNeeds(placementText({ body: "needs the prod monitor" })), ["prod_monitor"]);
    assert.deepEqual(detectNeeds(placementText({ body: "x", comments: [{ body: "<!-- FORGE:DECISION -->\nuse `ssh ovh-monitor obs-psql`" }] })), ["prod_monitor"]);
  });

  it("#4776 repro_test commands count: placementText and contractHostNeeds", () => {
    const exec = parseExecution({ mode: "remote", max_remote: 2, host_capabilities: "promtool" });
    const caps = { hostCapabilities: ["promtool"] };
    const c = { validate: [{ id: "V1", command: "node --test a.mjs" }], repro_test: { command: "promtool test rules x.yml" } };
    assert.deepEqual(contractHostNeeds(c, caps), { caps: ["promtool"], ids: ["repro_test"] });
    assert.deepEqual(contractHostNeeds({ validate: [], repro_test: "none" }, caps), { caps: [], ids: [] });
    const comment = "<!-- FORGE:CONTRACT -->\n<!-- FORGE:PLAN -->\n" + renderContract({ requirements: [], deliverables: [], validate: [{ id: "V1", command: "node --test a.mjs" }], repro_test: { command: "promtool test rules x.yml" } }, "abcdef123456");
    const t = placementText({ body: "b", comments: [{ body: comment }] });
    assert.deepEqual(detectNeeds(t, exec), ["promtool"]);
  });

  // Namespace lookup (#5725): the file still loads on a base without this export, so the repro fails as an assertion, not a link error.
  const placementNeeds = (...a) => executionModule.placementNeeds(...a);
  const declSops = () => parseExecution({ mode: "remote", max_remote: 2, host_capabilities: "sops" });
  const frozen = (cmd) => "<!-- FORGE:CONTRACT -->\n<!-- FORGE:PLAN -->\n" + renderContract({ requirements: [], deliverables: [], validate: [{ id: "V1", command: cmd }] }, "abcdef123456");

  it("#5725 T1: prose that only names the secrets tool does not pin", () => {
    for (const body of ["add X to SOPS per devdocs/SOPS.md", "the key lives in SOPS", "rotate the age key"]) {
      for (const exec of [null, declSops()]) {
        assert.deepEqual(placementNeeds({ body }, exec), [], body);
        assert.deepEqual(detectNeeds(body, exec, { prose: true }), [], body);
      }
      assert.deepEqual(detectNeeds(placementText({ body }), declSops()), ["sops"], `${body}: pinned before #5725`);
    }
  });

  it("#5725 T2: commands, key paths and declarations in prose still pin", () => {
    for (const body of ["run sops -d .secrets/prod.enc.yaml first", "sops exec-env .secrets/x.enc.yaml ./run", "load ~/.age/prod.key",
      "needs: sops", "host capability: sops", "Edit .secrets/prod.enc.yaml"]) {
      assert.deepEqual(placementNeeds({ body }), ["sops"], body);
      assert.deepEqual(placementNeeds({ body }, declSops()), ["sops"], body);
    }
  });

  it("#5725 T3: decisions and frozen contract commands still pin on a bare mention", () => {
    assert.deepEqual(placementNeeds({ body: "x", comments: [{ body: "<!-- FORGE:DECISION -->\nthe owner keeps this in sops" }] }), ["sops"]);
    assert.deepEqual(placementNeeds({ body: "x", comments: [{ body: frozen("sops -d x.enc.yaml") }] }), ["sops"]);
    assert.deepEqual(placementNeeds({ body: "the key lives in SOPS", comments: [{ body: "just chatter about sops" }] }), []);
    assert.deepEqual(contractHostNeeds({ validate: [{ id: "V1", command: "sops -d x.enc.yaml" }] }, { hostCapabilities: ["sops"] }), { caps: ["sops"], ids: ["V1"] });
  });

  it("#5725 T4: credentials.yaml named in prose does not pin", () => {
    assert.deepEqual(placementNeeds({ body: "the owner adds the token to credentials.yaml" }), []);
    assert.deepEqual(placementNeeds({ body: "cat ~/ops/credentials.yaml" }), ["ops_credentials"]);
    assert.deepEqual(placementNeeds({ body: "needs ops_credentials" }), ["ops_credentials"]);
    assert.deepEqual(placementNeeds({ body: "x", comments: [{ body: "<!-- FORGE:DECISION -->\nread the token from credentials.yaml" }] }), ["ops_credentials"]);
  });

  it("#5725 T5: AlterLab#40984 body places remote under mode remote", () => {
    const body = ["## Problem", "The DataImpulse balance is never estimated and the poller is dormant.", "",
      "The login is read from `.secrets/prod.enc.yaml` at deploy time.", "", "## Fix", "Wire a balance estimate and alert when the poller stays dormant.", "",
      "## Owner steps", "- add `proxy.dataimpulse_api_login` to SOPS per `devdocs/SOPS.md`", "",
      "<!-- FORGE:STATE\n{\"placement\":{\"where\":\"local\",\"reason\":\"host capability: sops\"}}\n-->"].join("\n");
    const exec = declSops(), view = { body, comments: [] };
    assert.deepEqual(detectNeeds(placementText(view), exec), ["sops"]); // pinned before #5725
    const needs = placementNeeds(view, exec);
    assert.deepEqual(needs, []);
    assert.equal(placeLane({ exec, needs }).where, "remote");
    assert.equal(placeLane({ exec, needs: ["sops"] }).where, "local");
  });

  it("#5725 T6: block-summary recovery and prod monitor signal unchanged", () => {
    assert.deepEqual(hostCapabilityBlock("this lane has no sops key", { hostCapabilities: ["sops"] }), ["sops"]);
    assert.equal(proseNeedsProdRead("", [{ name: "investigate" }]), true);
    assert.equal(proseNeedsProdRead("fix a typo", []), false);
    assert.deepEqual(placementNeeds({ body: "needs the prod monitor" }), ["prod_monitor"]);
    assert.deepEqual(placementNeeds({ body: "run ssh ovh-monitor obs-psql for counts" }), ["prod_monitor"]);
  });

  it("#4785/#5423 orchestrate: a remote lane that ends env.tool_missing is retried remotely once (sandbox provisioned), see recovery.test.mjs for the host fallback", async () => {
    const calls = [];
    const rows = await orchestrate({ issues: [5], parallel: 2, recovery: { maxAttempts: 1 }, readBody: async () => "",
      remote: { max: 2, isRemote: () => true, place: () => ({ where: "remote", reason: "mode remote" }), admit: () => ({ ok: true }), onBudget: "stop", costPerMinute: 0 },
      runOne: async (n, _l, ctx = {}) => {
        calls.push({ placement: ctx.placement?.where, reason: ctx.placement?.reason, recover: ctx.recover?.code ?? null });
        return ctx.recover ? { terminalReason: "merged", pr: 9 } : { terminalReason: "needs-human", code: "env.tool_missing", detail: "promtool: command not found" };
      } });
    assert.deepEqual(calls.map((c) => [c.placement, c.recover]), [["remote", null], ["remote", "env.tool_missing"]]);
    assert.equal(calls[1].reason, "retry remotely after sandbox provisioning");
    assert.equal(rows.find((r) => r.issue === 5).outcome, "merged");
  });

  it("#5727 placeOf does not retry a recipe-less tool miss remotely", async () => {
    for (const toolNoRecipe of [true, false]) {
      const calls = [];
      await orchestrate({ issues: [5], parallel: 2, recovery: { maxAttempts: 1 }, readBody: async () => "",
        remote: { max: 2, isRemote: () => true, place: () => ({ where: "remote", reason: "mode remote" }), admit: () => ({ ok: true }), onBudget: "stop", costPerMinute: 0 },
        runOne: async (n, _l, ctx = {}) => {
          calls.push({ placement: ctx.placement?.where, reason: ctx.placement?.reason });
          return ctx.recover ? { terminalReason: "merged", pr: 9 } : { terminalReason: "needs-human", code: "env.tool_missing", detail: "Remote sandbox lacks forgedock, and no lane_tools recipe exists for it.", placement: { where: "remote" }, ...(toolNoRecipe ? { toolNoRecipe } : {}) };
        } });
      assert.equal(calls.length, 2);
      if (toolNoRecipe) { assert.equal(calls[1].placement, "local"); assert.notEqual(calls[1].reason, "retry remotely after sandbox provisioning"); }
      else assert.equal(calls[1].reason, "retry remotely after sandbox provisioning");
    }
  });

  it("#5371 orchestrate: a remote env.validate_placement or mechanical failure is requeued on a different placement", async () => {
    for (const code of ["env.validate_placement", "env.repro_unrunnable"]) {
      const calls = [];
      const rows = await orchestrate({ issues: [5], parallel: 2, recovery: { maxAttempts: 1 }, readBody: async () => "",
        remote: { max: 2, isRemote: () => true, place: () => ({ where: "remote", reason: "mode remote" }), admit: () => ({ ok: true }), onBudget: "stop", costPerMinute: 0 },
        runOne: async (n, _l, ctx = {}) => {
          calls.push([ctx.placement?.where, ctx.recover?.code ?? null]);
          return ctx.recover ? { terminalReason: "merged", pr: 9 } : { terminalReason: "needs-human", code, detail: "x" };
        } });
      assert.deepEqual(calls, [["remote", null], ["local", code]], code);
      assert.equal(rows.find((r) => r.issue === 5).outcome, "merged");
    }
  });

  it("#5331 orchestrate: a lane whose frozen contract names a tool the sandbox lacks is placed locally before it starts", async () => {
    const calls = [];
    const contract = { validate: [{ id: "V3", command: "promtool check rules a.yml" }] };
    const rows = await orchestrate({ issues: [5], parallel: 2, readBody: async () => "",
      remote: { max: 2, isRemote: () => true, lacks: ["promtool"], contractOf: () => contract, place: () => ({ where: "remote", reason: "mode remote" }), admit: () => ({ ok: true }), onBudget: "stop", costPerMinute: 0 },
      runOne: async (n, _l, ctx = {}) => { calls.push([ctx.placement?.where, ctx.placement?.reason]); return { terminalReason: "merged", pr: 9 }; } });
    assert.deepEqual(calls, [["local", "host tool: sandbox lacks promtool"]]);
    assert.equal(rows.find((r) => r.issue === 5).outcome, "merged");
  });

  it("orchestrate: a remote lane that ends env.capability_remote is relaunched locally once", async () => {
    const calls = [];
    const rows = await orchestrate({ issues: [5], parallel: 2, recovery: { maxAttempts: 1 }, readBody: async () => "",
      remote: { max: 2, isRemote: () => true, place: () => ({ where: "remote", reason: "mode remote" }), admit: () => ({ ok: true }), onBudget: "stop", costPerMinute: 0 },
      runOne: async (n, _l, ctx = {}) => {
        calls.push({ remote: !!ctx.remote, placement: ctx.placement?.where, recover: ctx.recover?.code ?? null });
        return ctx.recover ? { terminalReason: "merged", pr: 9 } : { terminalReason: "needs-human", code: "env.capability_remote", detail: "no sops" };
      } });
    assert.deepEqual(calls, [{ remote: true, placement: "remote", recover: null }, { remote: false, placement: "local", recover: "env.capability_remote" }]);
    assert.equal(rows.find((r) => r.issue === 5).outcome, "merged");
  });
});

describe("#5095: launch 5xx and a pool usage limit are deferred, never needs-human or engine-error", () => {
  const lanesFor = (prov, extra = {}) => providerLanes({ provider: prov, laneArgs: () => [], ledgerFor: ledgerIn(tmpDir("exec-5095-")), pollMs: 1, now: () => 1000, sleep: async () => {}, ...extra });

  it("#5095 start HTTP 5xx (500/502/504): deferred with a retry delay, never needs-human", async () => {
    for (const status of [500, 502, 504]) {
      const r = await lanesFor(fakeProvider({ startThrows: status })).runOne(7, null);
      assert.equal(r.terminalReason, "deferred", `HTTP ${status}`);
      assert.equal(r.code, "sandbox.transient");
      assert.equal(r.retryInSeconds, 60);
      assert.match(r.detail, new RegExp(`HTTP ${status}`));
    }
    // a Retry-After the pool sent wins over the default delay
    const prov = fakeProvider();
    prov.start = async () => { throw Object.assign(new Error("sandbox launch: HTTP 500"), { status: 500, transient: true, retryInSeconds: 12 }); };
    assert.equal((await lanesFor(prov).runOne(7, null)).retryInSeconds, 12);
  });

  it("#5656 start transport error (fetch failed, ECONNRESET, ETIMEDOUT): deferred sandbox.transient, never needs-human", async () => {
    const errs = [
      Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) }),
      new TypeError("fetch failed"),
      Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }),
    ];
    for (const e of errs) {
      const prov = fakeProvider();
      prov.start = async () => { throw e; };
      const r = await lanesFor(prov).runOne(7, null);
      assert.deepEqual([r.terminalReason, r.code, r.retryInSeconds], ["deferred", "sandbox.transient", 60], e.message);
    }
  });

  it("#5656 a clone timeout on start keeps its clone deferral, not sandbox.transient", async () => {
    const prov = fakeProvider();
    prov.start = async () => { throw new Error("git clone timed out after 120s"); };
    const r = await lanesFor(prov).runOne(7, null);
    assert.equal(r.terminalReason, "deferred");
    assert.notEqual(r.code, "sandbox.transient");
    assert.match(r.detail, /could not clone/);
  });

  it("a non-auth 4xx config error stays needs-human sandbox.start_failed; 429/503 stay sandbox.capacity", async () => {
    const r = await lanesFor(fakeProvider({ startThrows: 422 })).runOne(7, null);
    assert.deepEqual([r.terminalReason, r.code], ["needs-human", "sandbox.start_failed"]);
    const prov = fakeProvider();
    prov.start = async () => { throw Object.assign(new Error("sandbox launch: HTTP 503"), { status: 503, transient: true, retryable: true }); };
    assert.equal((await lanesFor(prov).runOne(7, null)).code, "sandbox.capacity");
  });

  it("a pool refusal code and live figures ride the sandbox.capacity deferral row as reason/live (#5985)", async () => {
    const prov = fakeProvider();
    prov.start = async () => { throw Object.assign(new Error("sandbox launch: HTTP 503"), { status: 503, retryable: true, poolCode: "pool.host_load", live: { load_per_core: 2.1, mem_available_gb: 8 }, retryInSeconds: 60 }); };
    const r = await lanesFor(prov).runOne(7, null);
    assert.deepEqual([r.code, r.reason, r.live.load_per_core, r.retryInSeconds], ["sandbox.capacity", "host_load", 2.1, 60]);
    prov.start = async () => { throw Object.assign(new Error("x"), { status: 503, retryable: true, poolCode: "pool.disk_low" }); };
    assert.equal((await lanesFor(prov).runOne(7, null)).reason, "disk");
  });

  it("usageLimitInTail reads the lean finish line and the CLI's own limit message", () => {
    assert.deepEqual(usageLimitInTail("x\n[lane] deferred: usage limit hit; resets at 3:20pm (UTC)\n"), { resetAt: "3:20pm (UTC)" });
    assert.equal(usageLimitInTail("sandbox exited 1\nclone ok"), null);
    assert.equal(usageLimitInTail(""), null);
  });

  it("a remote lane with no result and a usage limit in its log tail ends deferred rate_limited, held under the pool id, and never trips the breaker", async () => {
    const prov = fakeProvider({ finish: () => null });
    const holdId = remoteHoldId(prov);
    assert.equal(holdId, "remote:fake");
    const lanes = lanesFor(prov, { holdId, logTail: async () => "building...\nusage limit hit; resets at 3:20pm (UTC)\n" });
    const r = await lanes.runOne(7, null);
    assert.equal(r.terminalReason, "deferred");
    assert.equal(r.code, "rate_limited");
    assert.equal(r.resetAt, "3:20pm (UTC)");
    assert.ok(Number.isFinite(r.resetAtEpochMs));
    assert.equal(r.backendId, "remote:fake");
    assert.ok(prov.calls.some((c) => c[0] === "teardown"));
    // the same lane ends through orchestrate: a breaker of one engine-error never trips, the issue is requeued behind the hold
    let t = 0, calls = 0;
    const rows = await orchestrate({ issues: [7], parallel: 1, readBody: async () => "", now: () => t, sleep: async (ms) => { t += ms ?? 1; }, pollMs: 1,
      breaker: { errors: 1, window_min: 30 }, identity: () => "local",
      runOne: async () => (++calls === 1 ? { ...r, resetAtEpochMs: t + 60_000 } : { terminalReason: "merged", pr: 1 }) });
    assert.ok(!rows.some((x) => x.outcome === "breaker"), "a usage limit is not an engine-error");
    assert.equal(rows.find((x) => x.issue === 7).outcome, "merged");
  });

  it("a sandbox's own rate_limited result is held under the pool id, its own id kept as laneBackendId", async () => {
    const prov = fakeProvider({ finish: () => ({ terminalReason: "deferred", code: "rate_limited", backendId: "cli:abc", resetAtEpochMs: 5000 }) });
    const r = await lanesFor(prov, { holdId: remoteHoldId(prov) }).runOne(7, null);
    assert.deepEqual([r.backendId, r.laneBackendId], ["remote:fake", "cli:abc"]);
    // without a usage-limit signature the no-result path stays engine-error
    const plain = await lanesFor(fakeProvider({ finish: () => null }), { logTail: async () => "exit 1" }).runOne(7, null);
    assert.equal(plain.terminalReason, "engine-error");
  });
});

describe("remote/pool credential resolver (#5131)", () => {
  /** A router config dir: router.json listening on 127.0.0.1:7710 and the sibling forgedock.token. */
  const routerDir = () => {
    const d = tmpDir("router-5131-");
    writeFileSync(join(d, "router.json"), JSON.stringify({ listen: { host: "127.0.0.1", port: 7710 } }));
    writeFileSync(join(d, "forgedock.token"), "router-tok\n");
    return d;
  };
  const recorder = () => {
    const seen = [];
    const fetchFn = async (url, init = {}) => { seen.push({ url: String(url), auth: init.headers?.authorization ?? null }); return new Response("{}", { status: 200 }); };
    return { seen, fetchFn };
  };
  const remoteVia = (exec, { fetchFn, dir }) => providerByName("remote", { batch: { id: "b5131" }, repo: "o/r", exec: parseExecution({ mode: "remote", max_remote: "1", provider: "remote", ...exec }),
    env: {}, poolConfigPath: join(dir, "router.json"), fetchFn });

  it("5131: providerByName remote with no env/keychain token sends the router token file's bearer only to the router's endpoint", async () => {
    const dir = routerDir();
    const hit = recorder();
    await remoteVia({ endpoint: "http://127.0.0.1:7710/" }, { fetchFn: hit.fetchFn, dir }).capacity();
    assert.ok(hit.seen.length >= 1);
    assert.equal(hit.seen[0].auth, "Bearer router-tok");
    const miss = recorder();
    await remoteVia({ endpoint: "https://runner.example.com" }, { fetchFn: miss.fetchFn, dir }).capacity();
    assert.ok(miss.seen.length >= 1);
    assert.equal(miss.seen[0].auth, null, "the local router token never goes to another endpoint");
  });

  it("5131: poolCredential order is token_env (env, keychain), token_file, then the matching router token; source never holds the value", () => {
    const dir = routerDir();
    const file = join(dir, "explicit.token");
    writeFileSync(file, "  file-tok \n");
    const router = { endpoint: "http://127.0.0.1:7710", token: "router-tok" };
    const keychain = () => null;
    assert.deepEqual(poolCredential({ provider: "remote", tokenEnv: "COMPUTESHARE_TOKEN", endpoint: "http://127.0.0.1:7710" }, { env: { COMPUTESHARE_TOKEN: "env-tok" }, router, keychain }), { token: "env-tok", source: "COMPUTESHARE_TOKEN" });
    assert.deepEqual(poolCredential({ provider: "remote", tokenEnv: "COMPUTESHARE_TOKEN", endpoint: "http://127.0.0.1:7710" }, { env: {}, router, keychain: () => "kc-tok" }), { token: "kc-tok", source: "COMPUTESHARE_TOKEN" });
    assert.deepEqual(poolCredential({ provider: "remote", tokenEnv: "COMPUTESHARE_TOKEN", endpoint: "http://127.0.0.1:7710/" }, { env: {}, router, keychain }), { token: "router-tok", source: "forgedock_token_file" });
    assert.deepEqual(poolCredential({ provider: "remote", tokenEnv: "COMPUTESHARE_TOKEN", tokenFile: file, endpoint: "https://x.example" }, { env: {}, router, keychain }), { token: "file-tok", source: "token_file" });
    assert.deepEqual(poolCredential({ provider: "remote", tokenEnv: "COMPUTESHARE_TOKEN", endpoint: "https://x.example" }, { env: {}, router, keychain }), { token: null, source: null });
    assert.deepEqual(poolCredential({ provider: "pool", endpoint: "https://x.example" }, { env: {}, router, keychain }), { token: "router-tok", source: "forgedock_token_file" });
    assert.deepEqual(poolCredential({ provider: "remote", tokenFile: join(dir, "missing.token") }, { env: {}, router: null }), { token: null, source: null });
  });

  it("5131: execution.token_file is parsed and sent as the bearer to any endpoint", async () => {
    const dir = routerDir();
    const file = join(dir, "explicit.token");
    writeFileSync(file, "file-tok\n");
    assert.equal(parseExecution({ token_file: file }).tokenFile, file);
    assert.equal(parseExecution({ token_file: "" }).tokenFile, undefined);
    const hit = recorder();
    await remoteVia({ endpoint: "https://runner.example.com", token_file: file }, { fetchFn: hit.fetchFn, dir }).capacity();
    assert.equal(hit.seen[0].auth, "Bearer file-tok");
  });

  it("5144: a token that appears or rotates after the provider is built is the next request's bearer", async () => {
    const dir = tmpDir("router-5144-");
    const tokenFile = join(dir, "forgedock.token");
    writeFileSync(join(dir, "router.json"), JSON.stringify({ listen: { host: "127.0.0.1", port: 7710 } }));
    writeFileSync(tokenFile, "\n"); // router config with no token yet
    const hit = recorder();
    const env = {};
    const mk = (name, exec) => providerByName(name, { batch: { id: "b5144" }, repo: "o/r", exec: parseExecution({ mode: "remote", max_remote: "1", provider: name, ...exec }),
      env, poolConfigPath: join(dir, "router.json"), fetchFn: hit.fetchFn });
    for (const [name, exec] of [["remote", { endpoint: "http://127.0.0.1:7710" }], ["pool", {}]]) {
      writeFileSync(tokenFile, "\n");
      hit.seen.length = 0;
      const p = mk(name, exec);
      await p.capacity();
      assert.equal(hit.seen.at(-1).auth, null, `${name}: no token at construction`);
      writeFileSync(tokenFile, "router-new\n");
      await p.capacity();
      assert.equal(hit.seen.at(-1).auth, "Bearer router-new", `${name}: a token written later is sent`);
      writeFileSync(tokenFile, "router-rotated\n");
      await p.capacity();
      assert.equal(hit.seen.at(-1).auth, "Bearer router-rotated", `${name}: a rotated token is sent`);
    }
  });

  it("5144: an env token_env that is set after construction is sent; remoteTransportFor default path resolves per call", async () => {
    const dir = routerDir();
    const hit = recorder();
    const penv = {};
    const q = providerByName("remote", { batch: { id: "b5144e" }, repo: "o/r", exec: parseExecution({ mode: "remote", max_remote: "1", provider: "remote", endpoint: "https://runner.example.com", token_env: "COMPUTESHARE_TOKEN" }),
      env: penv, poolConfigPath: join(dir, "router.json"), fetchFn: hit.fetchFn, keychain: () => null }); // never the test host's keychain token
    await q.capacity();
    assert.equal(hit.seen.at(-1).auth, null);
    penv.COMPUTESHARE_TOKEN = "env-late";
    await q.capacity();
    assert.equal(hit.seen.at(-1).auth, "Bearer env-late");
    const tenv = {};
    const t = remoteTransportFor({ endpoint: "https://runner.example.com", tokenEnv: "COMPUTESHARE_TOKEN" }, { env: tenv, router: null, fetchFn: hit.fetchFn, keychain: () => null });
    await t.capacity();
    assert.equal(hit.seen.at(-1).auth, null);
    tenv.COMPUTESHARE_TOKEN = "env-late-2";
    await t.capacity();
    assert.equal(hit.seen.at(-1).auth, "Bearer env-late-2");
  });

  it("5159: a token_env absent from the env runs the keychain once, not on every request; the token_file bearer and a later env token still apply", async () => {
    const dir = tmpDir("kc-5159-");
    const file = join(dir, "explicit.token");
    writeFileSync(file, "file-tok\n");
    const hit = recorder();
    let calls = 0;
    const keychain = () => { calls++; return null; };
    const env = {};
    const p = providerByName("remote", { batch: { id: "b5159" }, repo: "o/r", exec: parseExecution({ mode: "remote", max_remote: "1", provider: "remote", endpoint: "https://runner.example.com", token_env: "COMPUTESHARE_TOKEN", token_file: file }),
      env, poolConfigPath: join(dir, "none.json"), fetchFn: hit.fetchFn, keychain });
    for (let i = 0; i < 4; i++) await p.capacity();
    assert.ok(hit.seen.length >= 4);
    assert.ok(hit.seen.every((x) => x.auth === "Bearer file-tok"), "every request carries the token_file bearer");
    assert.ok(calls <= 1, `keychain ran ${calls} times`);
    env.COMPUTESHARE_TOKEN = "env-late";
    await p.capacity();
    assert.equal(hit.seen.at(-1).auth, "Bearer env-late");
    let tcalls = 0;
    const tenv = {};
    const t = remoteTransportFor({ endpoint: "https://runner.example.com", tokenEnv: "COMPUTESHARE_TOKEN", tokenFile: file }, { env: tenv, router: null, fetchFn: hit.fetchFn, keychain: () => { tcalls++; return null; } });
    for (let i = 0; i < 4; i++) await t.capacity();
    assert.equal(hit.seen.at(-1).auth, "Bearer file-tok");
    assert.equal(tcalls, 1, "remoteTransportFor: one keychain lookup across requests");
    tenv.COMPUTESHARE_TOKEN = "env-late-2";
    await t.capacity();
    assert.equal(hit.seen.at(-1).auth, "Bearer env-late-2");
  });

  it("5131: remoteTransportFor's default credentials (gc) fall back to the matching router token", async () => {
    const hit = recorder();
    const t = remoteTransportFor({ endpoint: "http://127.0.0.1:7710" }, { env: {}, router: { endpoint: "http://127.0.0.1:7710", token: "router-tok" }, fetchFn: hit.fetchFn });
    await t.capacity();
    assert.equal(hit.seen[0].auth, "Bearer router-tok");
    assert.throws(() => remoteTransportFor({}, { env: {}, router: null }), (e) => e.code === "execution.provider.misconfigured");
  });
});

describe("#5650: execution.lane_tools", () => {
  it("parses name and name@version, sorted and deduped", () => {
    assert.deepEqual(parseExecution({ lane_tools: ["promtool@2.54.1", "playwright", "playwright"] }).laneTools, ["playwright", "promtool@2.54.1"]);
    assert.deepEqual(parseExecution({ lane_tools: "postgresql-client, python@3.12" }).laneTools, ["postgresql-client", "python@3.12"]);
  });
  it("invalid entries are dropped and reported by name; empty or absent leaves the shape unchanged", () => {
    const e = parseExecution({ lane_tools: ["ok", "bad;rm", ""] });
    assert.deepEqual(e.laneTools, ["ok"]);
    assert.equal(e.laneToolsErrors.length, 2);
    assert.ok(e.laneToolsErrors[0].includes("bad;rm"));
    for (const sec of [{}, { lane_tools: [] }]) { const x = parseExecution(sec); assert.equal("laneTools" in x, false); assert.equal("laneToolsErrors" in x, false); }
  });
  it("the remote launch spec carries lane_tools only when set, and start refuses invalid entries", async () => {
    const mk = (settings) => { const launched = []; const p = remoteProvider({ batch: { id: "b", logFile: () => "/dev/null" }, repo: "o/r", settings, transport: { launch: async (s) => launched.push(s), status: async () => ({ state: "running" }) }, credentials: () => "", gitIdentity: () => ({}) }); return { p, launched }; };
    const a = mk({ laneTools: ["promtool@2.54.1"] }); await a.p.start({ issue: 1, args: ["--lane", "main"] });
    assert.deepEqual(a.launched[0].lane_tools, ["promtool@2.54.1"]);
    const b = mk({}); await b.p.start({ issue: 1, args: [] });
    assert.equal("lane_tools" in b.launched[0], false);
    const c = mk({ laneToolsErrors: ['invalid execution.lane_tools entry "x;y"'] });
    await assert.rejects(c.p.start({ issue: 1 }), (err) => err.code === "lane_tools.invalid" && err.message.includes("x;y"));
    assert.equal(c.launched.length, 0);
  });
});

describe("providerLanes: a halted batch keeps its sandbox for adopt (#5669)", () => {
  it("#5669: a halt while the sandbox runs neither tears it down nor releases the ledger; adopt reattaches", async () => {
    const prov = fakeProvider(); const root = tmpDir("exec-halt-"); const ledgerFor = ledgerIn(root);
    const l = providerLanes({ provider: prov, laneArgs: () => [], ledgerFor, pollMs: 5 });
    const ac = new AbortController();
    const run = l.runOne(8, "main", { signal: ac.signal });
    await new Promise((r) => setTimeout(r, 30));
    ac.abort();
    prov.results[8] = { terminalReason: "merged", pr: 8 }; prov.live.delete(8);
    await run;
    assert.deepEqual(prov.calls.filter((c) => c[0] === "teardown"), [], "no teardown after the halt");
    assert.ok(ledgerFor(8).entries("sandbox").some((e) => e.value === "fake-8"), "ledger entry kept");
    const r = await l.adopt(8, { handle: { provider: "fake", id: "fake-8", issue: 8 } }, {});
    assert.equal(r.terminalReason, "merged");
  });
});

describe("#5746 remote-mode host fallback and max_remote 0", () => {
  it("hostFallbackAllowed: remote unset false, hybrid true, explicit true wins", () => {
    assert.equal(hostFallbackAllowed({ mode: "remote" }), false);
    assert.equal(hostFallbackAllowed({ mode: "hybrid" }), true);
    assert.equal(hostFallbackAllowed({ mode: "remote", hostFallback: true }), true);
  });
  it("placeLane: remote mode with max_remote 0 stays remote (#5933 pauses starts, never the host)", () => {
    assert.equal(placeLane({ exec: { mode: "remote", maxRemote: 0 } }).where, "remote");
    assert.equal(placeLane({ exec: { mode: "remote", maxRemote: 2 } }).reason, "mode remote");
  });
});

describe("public-repo default placement (#5748)", () => {
  const OPT = parseExecution({ public_default: "actions" }); // #5900: the actions default is opt-in
  it("actions is a known provider; plan, job_limit, ci_reserve and dispatcher parse", () => {
    assert.ok(SANDBOX_PROVIDERS.includes("actions"));
    assert.equal(providerByName("actions", { batch: { id: "b" }, repo: "o/r", exec: {}, actionsApi: async () => null }).name, "actions");
    const e = parseExecution({ plan: "Team", job_limit: "30", ci_reserve: "4", dispatcher: "forgedock[bot]" });
    assert.deepEqual([e.plan, e.jobLimit, e.ciReserve, e.dispatcher], ["team", 30, 4, "forgedock[bot]"]);
    for (const k of ["jobLimit", "ciReserve", "plan", "dispatcher"]) assert.ok(!(k in parseExecution({ plan: "x", job_limit: "0", ci_reserve: "-1", dispatcher: "a b" })));
  });
  it("#5900: without execution.public_default a public repo keeps its placement (no silent switch to actions on upgrade)", () => {
    assert.equal(resolveDefaultExecution(undefined, { isPublic: true }), undefined);
    const base = parseExecution({ image: "i:1" });
    assert.equal(resolveDefaultExecution(base, { isPublic: true }), base);
    assert.ok(!("publicDefault" in parseExecution({ public_default: "pool" })));
    assert.equal(placeLane({ exec: resolveDefaultExecution(undefined, { isPublic: true }) }).where, "local");
  });
  it("opt-in public + mode unset -> actions, capped at job limit minus reserve; private or unknown visibility unchanged", () => {
    const d = resolveDefaultExecution(OPT, { isPublic: true });
    assert.equal(d.provider, "actions"); assert.equal(placement(d), "remote"); assert.equal(d.maxRemote, 15);
    assert.equal(placeLane({ exec: d }).where, "remote");
    assert.equal(resolveDefaultExecution(parseExecution({ public_default: "actions", plan: "team", ci_reserve: "10" }), { isPublic: true }).maxRemote, 50);
    const base = parseExecution({ image: "i:1", public_default: "actions" });
    assert.equal(resolveDefaultExecution(base, { isPublic: false }), base);
    assert.equal(resolveDefaultExecution(base, {}), base);
    assert.equal(resolveDefaultExecution(undefined, { isPublic: false }), undefined);
    assert.equal(resolveDefaultExecution(OPT, { isPublic: false }), OPT);
  });
  it("an explicit mode always wins, local included", () => {
    for (const mode of ["local", "remote", "hybrid"]) {
      const e = { ...parseExecution({ mode, max_remote: "2", provider: "pool", public_default: "actions" }), modeExplicit: true };
      assert.equal(resolveDefaultExecution(e, { isPublic: true }), e);
    }
  });
  it("a defaulted lane that needs a host capability still places local", () => {
    assert.equal(placeLane({ exec: resolveDefaultExecution(OPT, { isPublic: true }), needs: ["sops"] }).where, "local");
  });
  it("repoIsPublic reads private:false and fails closed", async () => {
    assert.equal(await repoIsPublic({ repo: "o/r", gh: async () => JSON.stringify({ private: false }) }), true);
    assert.equal(await repoIsPublic({ repo: "o/r", gh: async () => JSON.stringify({ private: true }) }), false);
    assert.equal(await repoIsPublic({ repo: "o/r", gh: async () => { throw new Error("timeout"); } }), false);
    assert.equal(await repoIsPublic({ repo: "o/r", gh: async () => "not json" }), false);
    assert.equal(await repoIsPublic({ repo: null, gh: async () => "{}" }), false);
  });
});

describe("providerLanes: a fresh dispatch clears a stale suspend marker (#6124)", () => {
  it("runOne calls resumeKept before launching, so the new lane does not refuse its own push", async () => {
    const order = [];
    const prov = fakeProvider({ finish: () => ({ terminalReason: "merged", pr: 9 }) });
    const origStart = prov.start;
    prov.start = async (...a) => { order.push("start"); return origStart(...a); };
    const lanes = providerLanes({ provider: prov, laneArgs: () => [], ledgerFor: ledgerIn(tmpDir("exec-6124-")), pollMs: 1, now: () => 1000, resumeKept: async (n) => { order.push(`resume:${n}`); } });
    const r = await lanes.runOne(7, "staging");
    assert.equal(r.terminalReason, "merged");
    assert.deepEqual(order.slice(0, 2), ["resume:7", "start"]);
    await r.postRun?.();
  });
  it("a failing resumeKept does not stop the lane", async () => {
    const prov = fakeProvider({ finish: () => ({ terminalReason: "merged", pr: 9 }) });
    const lanes = providerLanes({ provider: prov, laneArgs: () => [], ledgerFor: ledgerIn(tmpDir("exec-6124b-")), pollMs: 1, now: () => 1000, resumeKept: async () => { throw new Error("gh down"); } });
    const r = await lanes.runOne(7, "staging");
    assert.equal(r.terminalReason, "merged");
    await r.postRun?.();
  });
});

describe("remote provider: the sub-phase from the sandbox run log (#6245)", () => {
  it("status() puts the newest LANE_STAGE and last event time on the handle and notes a change in the lane log", async () => {
    const root = tmpDir("exec-stage-"), file = join(root, "7.log");
    const run = [{ ts: "2026-11-28T10:00:00.000Z", event: "LANE_STAGE", stage: "plan" }, { ts: "2026-11-28T10:03:00.000Z", event: "LANE_STAGE", stage: "fix", round: 1, reason: "conformance.unimplemented R3" }].map((e) => JSON.stringify(e)).join("\n");
    let polls = 0, t = 1_000_000;
    const p = remoteProvider({ batch: { id: "b", logFile: () => file }, repo: "o/r", settings: {}, now: () => t, credentials: () => "", gitIdentity: () => ({}),
      transport: { status: async () => "running", logs: async () => ({ text: "", cursor: 0 }), runlog: async () => { polls++; return { runLog: run, tail: "" }; } } });
    const h = { id: "s1", issue: 7 };
    assert.equal(await p.status(h), "running");
    assert.equal(h.stage.stage, "fix"); assert.equal(h.stage.round, 1); assert.equal(h.stage.lastEventAt, Date.parse("2026-11-28T10:03:00.000Z"));
    assert.match(readFileSync(file, "utf8"), /\[stage\] fix round 1 \(conformance\.unimplemented R3\)/);
    await p.status(h); assert.equal(polls, 1, "the run log is read at most every 30 s");
    t += 31000; await p.status(h); assert.equal(polls, 2);
  });
});

describe("#6523 lane_tool_recipes", () => {
  it("#6523 parseExecution exposes valid repo recipes and reports bad ones", () => {
    const e = parseExecution({ lane_tool_recipes: { hadolint: { steps: ["RUN true"] }, bad: { steps: ["nope"] } } });
    assert.deepEqual(Object.keys(e.laneToolRecipes), ["hadolint"]);
    assert.equal(e.laneToolRecipeErrors.length, 1);
    assert.equal(parseExecution({}).laneToolRecipes, undefined);
  });
});
// #6715: sibling module "testpolicy" (bin/lean/testpolicy.mjs) is not enumerated here.

// #6714: sibling module "verify-runner" (bin/lean/verify-runner.mjs) is not enumerated here.
// #6649: sibling module "prodwatch-digest" (bin/lean/prodwatch-digest.mjs) is not enumerated here.
