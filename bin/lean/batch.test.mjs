// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// bin/lean siblings (#6716): rollup-runner is not enumerated here. ledger-sweep (#6802) is not enumerated here either.
// bin/lean siblings (#6742): claimed is not enumerated here.
import { hostname } from "node:os";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../tests/_tmp.mjs";
import { resolveLane, makeLaneCache } from "./lane.mjs";
import { orchestrate, deferPolicy, DEFER_BACKOFF_S, formatOutcomeLists, CAPACITY_FALLBACK_AFTER, isTransientEngineError, transientRetryDelayMs, DEFAULT_TRANSIENT_RETRIES } from "./orchestrate.mjs";
import { selectArgs, parseSelected } from "./reconcile.mjs";
import { coverage, openBatch, fsTypeOf, assertDiskPath, isLaneAlive, writeAtomic, launchLane, detachedLanes, stackedOnOf, keptSandboxes, foreignRunner } from "./batch.mjs";
import { makeLedger } from "./ledger.mjs";
import { makePoolProbe } from "./basered-pool.mjs";
import { clearBaseVerdicts } from "./basered.mjs";
import { placeLane } from "./execution.mjs";
import { liveRemote } from "./live-execution.mjs";
import { providerLanes } from "./execution.mjs";
import { orchestrateFromCli, runFromCli, readOrchestration, makeRelabelNeedsHuman, makeMarkRecovering, makeDispatchCheck } from "../engine-cli.mjs";
// Windows hosts: these tests exercise POSIX-only behaviour (file modes, tmpfs, systemd units, sh/bash scripts, file-URL paths); Linux CI runs them.
const POSIX_ONLY = process.platform === "win32" && "POSIX-only behaviour";

// orchestrateFromCli opens the host lane registry (#4191): keep it in a temp dir, also for spawned dispatchers.
process.env.FORGEDOCK_SCHED_DIR = tmpDir("batch-sched-");
const quiet = async (fn) => { const l = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = l; } };
const until = async (cond, ms = 15000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error("timed out waiting"); await new Promise((r) => setTimeout(r, 25)); }
};
// A fake clock: `sleep` advances it, so delays are asserted without waiting.
const fakeClock = () => { const c = { t: 1_000_000 }; return { c, now: () => c.t, sleep: async (ms) => { c.t += ms; } }; };

describe("durable batch runner (#4121)", () => {
  it("killing the dispatcher mid-batch and --resume re-adopts live lanes and finishes without duplicate launches", async () => {
    const work = tmpDir("batch-int-");
    const root = join(work, "batches");
    const launches = join(work, "launches"), release = join(work, "release");
    writeFileSync(launches, "");
    // Stub lane: records its launch, waits for the release file, then writes its result like `run-issue --result-file`.
    const stub = join(work, "stub-lane.mjs");
    writeFileSync(stub, `import { appendFileSync, existsSync, writeFileSync, renameSync } from "node:fs";
const a = process.argv.slice(2); const n = Number(a[1]); const rf = a[a.indexOf("--result-file") + 1];
appendFileSync(${JSON.stringify(launches)}, n + "\\n");
const t = setInterval(() => { if (!existsSync(${JSON.stringify(release)})) return; clearInterval(t);
  writeFileSync(rf + ".tmp", JSON.stringify({ terminalReason: "merged", pr: 100 + n, cost_usd: 0 })); renameSync(rf + ".tmp", rf); }, 20);
`);
    const depsSrc = `{ batchRoot: ${JSON.stringify(root)}, batchId: "bt1", allowTmpfs: true, laneScript: ${JSON.stringify(stub)}, pollMs: 30,
      orchestration: { breaker: null, maxDeferrals: 3 }, io: { gh: async () => "o/r\\n" },
      leanIo: { gh: async (a) => a.includes("milestone") ? JSON.stringify({ milestone: null }) : a[0] === "repo" ? "main\\n" : JSON.stringify({ body: a[2] === "3" ? "Depends on #1" : "" }),
        git: async (a) => (a[0] === "ls-remote" ? "abc\\trefs/heads/staging\\n" : "") } }`;
    const dispatcher = join(work, "dispatcher.mjs");
    writeFileSync(dispatcher, `import { orchestrateFromCli } from ${JSON.stringify(new URL("../engine-cli.mjs", import.meta.url).href)};
await orchestrateFromCli(["1", "2", "3", "--parallel", "2", "--repo", "o/r", "--no-prefilter"], ${depsSrc});
`);
    const batch = openBatch(root, "bt1");
    const pids = () => Object.values(batch.store.load()?.running ?? {}).map((r) => r.pid).filter(Boolean);
    let lanePids = [];
    try {
      // The two-lane wait must not depend on host memory: the live local lane cap (#4777) reads forge.yaml from the dispatcher's cwd.
      writeFileSync(join(work, "forge.yaml"), "engine:\n  admission_enabled: false\n");
      const child = spawn(process.execPath, [dispatcher], { stdio: "ignore", cwd: work });
      const exited = new Promise((r) => child.on("exit", r));
      await until(() => readFileSync(launches, "utf8").trim().split("\n").filter(Boolean).length === 2 && pids().length === 2);
      lanePids = pids();
      child.kill("SIGKILL");
      await exited;
      // The lanes run in their own session: the dispatcher's death did not take them down.
      for (const pid of lanePids) assert.equal(isLaneAlive(pid, null), true, `lane ${pid} survived`);
      const deps = (await import(`data:text/javascript,export default ${encodeURIComponent(depsSrc)}`)).default;
      const resumed = quiet(() => orchestrateFromCli(["--resume", "bt1"], deps));
      setTimeout(() => writeFileSync(release, ""), 200);
      const res = await resumed;
      assert.deepEqual(res.rows.map((r) => [r.issue, r.outcome, r.pr]), [[1, "merged", 101], [2, "merged", 102], [3, "merged", 103]]);
      assert.deepEqual(readFileSync(launches, "utf8").trim().split("\n").map(Number).sort(), [1, 2, 3]); // no duplicate launch
      assert.deepEqual(batch.store.load().running, {});
    } finally {
      writeFileSync(release, "");
      for (const pid of lanePids) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
    }
  });

  it("deferred codes are requeued with their own delay; non-host deferrals stop at the cap", async () => {
    const { now, sleep } = fakeClock();
    const seq = [
      { code: "host.busy", retryInSeconds: 60 },
      { code: "rate_limited", resetAtEpochMs: null, retryInSeconds: 600 },
      { code: "merge.transient" },
      { code: "push.transient" },
      { code: "cli.idle" },
      { code: "cli.idle" },
    ];
    const starts = [];
    const rows = await orchestrate({ issues: [1], readBody: async () => "", now, sleep, maxDeferrals: 3,
      runOne: async () => { starts.push(now()); const d = seq.shift(); return { terminalReason: "deferred", detail: d.code, ...d }; } });
    const gaps = starts.slice(1).map((t, i) => (t - starts[i]) / 1000);
    assert.deepEqual(gaps, [60, 600, DEFER_BACKOFF_S, DEFER_BACKOFF_S * 2, DEFER_BACKOFF_S * 4]);
    assert.equal(rows[0].outcome, "deferred");
    assert.match(rows[0].detail, /gave up after 3 deferrals/);
    // the usage-limit reset time and a lease expiry are honoured
    assert.deepEqual(deferPolicy({ code: "rate_limited", resetAtEpochMs: 5000 }, { now: 1000 }), { delayMs: 4000, hold: true });
    assert.equal(deferPolicy({ code: "lease-held", detail: "leased by x until 1970-01-01T00:01:40.000Z" }, { now: 0 }).delayMs, 105000);
    assert.deepEqual(deferPolicy({ code: "host.busy" }, { now: 0, deferrals: 99 }), { delayMs: 60000, host: true });
  });

  it("#4685 a breaker tripped by transport errors closes itself after the cooldown; any other stays tripped", async () => {
    const run = async (detail) => {
      let t = 0; const updates = []; const saves = [];
      const rows = await orchestrate({ issues: [1, 2, 3, 4], parallel: 1, readBody: async () => "", now: () => t, sleep: async (ms) => { t += ms; }, maxDeferrals: 3, breaker: { errors: 3, window_min: 30 },
        onUpdate: (r) => updates.push(r), store: { load: () => null, save: (s) => saves.push(s) },
        runOne: async (n) => { t += 1000; return n <= 3 ? { terminalReason: "engine-error", detail } : { terminalReason: "merged", pr: 5 }; } });
      return { rows, updates, saves };
    };
    const tr = await run("sandbox launch: fetch failed");
    const trip = tr.saves.map((s) => s.breaker).find(Boolean);
    assert.equal(trip?.transport, true);
    const other = await run("boom");
    assert.equal(other.saves.map((s) => s.breaker).find(Boolean)?.transport, undefined);
  });

  it("breaker trip with pending issues keeps the batch open and dispatches after the cooldown (#6042)", async () => {
    const run = async (detail, clearAt = null) => {
      let t = 0; const launched = []; let req = null;
      const rows = await orchestrate({ issues: [1, 2, 3, 4], parallel: 1, readBody: async () => "", now: () => t, maxDeferrals: 3, breaker: { errors: 3, window_min: 30 }, pollMs: 1000,
        sleep: async (ms) => { t += ms; if (clearAt !== null && t >= clearAt) req = t; },
        getClearBreaker: clearAt === null ? null : () => req, consumeClearBreaker: () => { req = null; },
        store: { load: () => null, save: () => {} },
        runOne: async (n) => { launched.push(n); t += 1000; return n <= 3 && launched.filter((x) => x === n).length === 1 && launched.length <= 3 ? { terminalReason: "engine-error", detail } : { terminalReason: "merged", pr: 5 }; } });
      return { rows, launched };
    };
    const env = await run("VM restart: sandbox.lost");
    assert.ok(env.launched.length > 3, "the environmental trip auto-clears after the cooldown and dispatch resumes");
    const hosted = await run("boom", 60000);
    assert.ok(hosted.launched.length > 3, "a hosted clear request resumes dispatch without a --resume");
  });

  it("a sandbox-gone burst from one pool agent (VM restart) does not trip the breaker (#6042, #5859)", async () => {
    const updates = []; const seen = new Set();
    const rows = await orchestrate({ issues: [1, 2, 3, 4, 5], parallel: 5, readBody: async () => "", maxDeferrals: 3, breaker: { errors: 3, window_min: 10 }, onUpdate: (r) => updates.push(r),
      store: { load: () => null, save: () => {} },
      runOne: async (n) => { if (!seen.has(n)) { seen.add(n); return { terminalReason: "engine-error", detail: `sandbox fake-${n} exited without a result`, lostWithoutResult: true, agent: "legion" }; } return { terminalReason: "merged", pr: 5 }; } });
    assert.ok(!updates.some((u) => u.outcome === "breaker"), "the breaker never trips");
    assert.ok(rows.filter((r) => r.outcome === "merged").length === 5);
  });

  it("a non-environmental breaker with no clear channel still ends the run with issues pending (#6042 P1)", async () => {
    let t = 0; const launched = [];
    await orchestrate({ issues: [1, 2, 3, 4], parallel: 1, readBody: async () => "", now: () => t, sleep: async (ms) => { t += ms; }, maxDeferrals: 3, breaker: { errors: 3, window_min: 30 },
      store: { load: () => null, save: () => {} },
      runOne: async (n) => { launched.push(n); t += 1000; return { terminalReason: "engine-error", detail: "boom" }; } });
    assert.ok(!launched.includes(4));
  });

  it("gh.unavailable deferrals (forge#4157) are requeued, never relaunched as engine-error, and never trip the breaker", async () => {
    const { now, sleep } = fakeClock();
    const updates = [];
    let calls = 0;
    const rows = await orchestrate({ issues: [1], readBody: async () => "", now, sleep, maxDeferrals: 3, breaker: { errors: 3, window_min: 30 },
      onUpdate: (r) => updates.push(r),
      runOne: async () => (++calls <= 3
        ? { terminalReason: "deferred", code: "gh.unavailable", retryInSeconds: 60, detail: "gh repo view failed" }
        : { terminalReason: "merged", pr: 5 }) });
    assert.equal(calls, 4);
    assert.equal(rows[0].outcome, "merged");
    assert.ok(!updates.some((u) => u.outcome === "breaker" || u.outcome === "engine-error"));
    assert.equal(updates.filter((u) => /requeued in 60s: gh.unavailable/.test(u.detail ?? "")).length, 3);
    assert.deepEqual(deferPolicy({ code: "gh.unavailable", retryInSeconds: 60 }, { now: 0 }), { delayMs: 60000 });
  });

  it("gh.auth deferrals (forge#4662) are requeued, never relaunched as engine-error, and never trip the breaker", async () => {
    const { now, sleep } = fakeClock();
    const updates = [];
    let calls = 0;
    const rows = await orchestrate({ issues: [1], readBody: async () => "", now, sleep, maxDeferrals: 3, breaker: { errors: 3, window_min: 30 },
      onUpdate: (r) => updates.push(r),
      runOne: async () => (++calls <= 3
        ? { terminalReason: "deferred", code: "gh.auth", retryInSeconds: 120, detail: "gh auth failed (HTTP 401)" }
        : { terminalReason: "merged", pr: 5 }) });
    assert.equal(calls, 4);
    assert.equal(rows[0].outcome, "merged");
    assert.ok(!updates.some((u) => u.outcome === "breaker" || u.outcome === "engine-error"));
    assert.equal(updates.filter((u) => /requeued in 120s: gh.auth/.test(u.detail ?? "")).length, 3);
  });

  it("#4690 env.lane_limit (needs-human) is never counted by the breaker and the batch keeps admitting", async () => {
    const { now, sleep } = fakeClock();
    const updates = [], ran = [];
    const rows = await orchestrate({ issues: [1, 2, 3], parallel: 1, readBody: async () => "", now, sleep, breaker: { errors: 1, window_min: 30 }, onUpdate: (r) => updates.push(r),
      runOne: async (n) => { ran.push(n); return n === 1 ? { terminalReason: "needs-human", code: "env.lane_limit", detail: "TasksMax" } : { terminalReason: "merged", pr: n }; } });
    assert.deepEqual(ran, [1, 2, 3]);
    assert.ok(!updates.some((u) => u.outcome === "breaker" || u.outcome === "engine-error"));
    assert.deepEqual(rows.map((r) => r.outcome), ["needs-human", "merged", "merged"]);
  });

  it("a usage limit holds every admission until its reset; a deferred issue's dependents wait instead of being skipped", async () => {
    const { now, sleep, c } = fakeClock();
    const t0 = c.t, starts = {};
    let limited = true;
    const rows = await orchestrate({ issues: [1, 2, 3], parallel: 1, now, sleep, readBody: async (n) => (n === 3 ? "Blocked by #1" : ""),
      runOne: async (n) => {
        (starts[n] ??= []).push(now());
        if (n === 1 && limited) { limited = false; return { terminalReason: "deferred", code: "rate_limited", resetAtEpochMs: t0 + 600_000 }; }
        return { terminalReason: "merged" };
      } });
    assert.deepEqual(rows.map((r) => r.outcome), ["merged", "merged", "merged"]);
    assert.ok(starts[2][0] >= t0 + 600_000, "no admission during the hold");
    assert.equal(starts[1].length, 2);
  });

  it("#4518 cli.host_killed deferrals are requeued and never trip the breaker", async () => {
    const { now, sleep } = fakeClock();
    const updates = []; let calls = 0;
    const rows = await orchestrate({ issues: [1], readBody: async () => "", now, sleep, maxDeferrals: 3, breaker: { errors: 1, window_min: 30 },
      onUpdate: (r) => updates.push(r),
      runOne: async () => (++calls <= 2 ? { terminalReason: "deferred", code: "cli.host_killed", retryInSeconds: 60, detail: "builder host kill" } : { terminalReason: "merged", pr: 5 }) });
    assert.equal(rows[0].outcome, "merged");
    assert.ok(!updates.some((u) => u.outcome === "breaker" || u.outcome === "engine-error"));
  });

  it("the breaker stops admissions after N engine-errors in M minutes and lets running lanes finish", async () => {
    const started = [];
    let releaseSlow;
    const slow = new Promise((r) => { releaseSlow = r; });
    // #3 runs slowly; #1 fails (relaunch queued behind #2, #4), then #2 fails: two errors in the window trip the breaker.
    const rows = await orchestrate({ issues: [3, 1, 2, 4], parallel: 2, breaker: { errors: 2, window_min: 30 }, readBody: async () => "",
      onUpdate: (r) => { if (r.outcome === "breaker") setTimeout(releaseSlow, 10); },
      runOne: async (n) => {
        started.push(n);
        if (n === 3) { await slow; return { terminalReason: "merged", pr: 103 }; }
        throw new Error(`boom ${n}`);
      } });
    assert.deepEqual(started, [3, 1, 2]);
    assert.deepEqual(rows.map((r) => r.outcome), ["merged", "held", "held", "held"]);
    assert.match(rows[1].detail, /circuit breaker: 2 engine-errors within 30 min/);
  });

  it("an engine-error is relaunched once; a resume after the breaker continues the held issues", async () => {
    const saved = { state: null };
    const store = { load: () => saved.state, save: (s) => { saved.state = JSON.parse(JSON.stringify(s)); } };
    const runs = [];
    let fail = true;
    const runOne = async (n) => { runs.push(n); if (fail) throw new Error("x"); return { terminalReason: "merged" }; };
    let rows = await orchestrate({ issues: [1, 2, 3], parallel: 1, breaker: { errors: 2, window_min: 30 }, store, readBody: async () => "", runOne });
    assert.deepEqual(runs, [1, 2]); // #1's relaunch is queued behind #2, whose error trips the breaker
    assert.deepEqual(rows.map((r) => r.outcome), ["held", "held", "held"]);
    fail = false;
    saved.state = { ...saved.state, breaker: null, errorTimes: [] }; // what --resume does
    rows = await orchestrate({ issues: [1, 2, 3], parallel: 1, breaker: { errors: 2, window_min: 30 }, store, readBody: async () => "", runOne });
    assert.deepEqual(rows.map((r) => r.outcome), ["merged", "merged", "merged"]);
    assert.deepEqual(runs, [1, 2, 3, 1, 2]);
    // without a breaker an engine-error is relaunched exactly once, then final
    const again = [];
    const [row] = await orchestrate({ issues: [9], readBody: async () => "", runOne: async (n) => { again.push(n); throw new Error("boom"); } });
    assert.deepEqual([again, row.outcome], [[9, 9], "engine-error"]);
  });

  it("#4153 a resume re-derives a pending issue's lane from its current milestone", async () => {
    const saved = { state: null };
    const store = { load: () => saved.state, save: (s) => { saved.state = JSON.parse(JSON.stringify(s)); } };
    const milestoneLane = { 1: "staging", 2: "staging" };
    const resolveLane = async (n) => ({ ok: true, lane: milestoneLane[n] });
    const runs = [];
    let rows = await orchestrate({ issues: [1, 2], parallel: 1, breaker: { errors: 1, window_min: 30 }, store, resolveLane, readBody: async () => "",
      runOne: async (n, lane) => { runs.push([n, lane]); throw new Error("x"); } });
    assert.deepEqual(rows.map((r) => r.outcome), ["held", "held"]);
    assert.equal(saved.state.lanes["2"].lane, "staging");
    milestoneLane[1] = milestoneLane[2] = "milestone/m1"; // the operator re-milestones both issues
    saved.state = { ...saved.state, breaker: null, errorTimes: [] }; // what --resume does
    rows = await orchestrate({ issues: [1, 2], parallel: 1, store, resolveLane, readBody: async () => "",
      runOne: async (n, lane) => { runs.push([n, lane]); return { terminalReason: "merged" }; } });
    assert.deepEqual(rows.map((r) => r.outcome), ["merged", "merged"]);
    assert.deepEqual(runs.slice(1).sort((a, b) => a[0] - b[0]), [[1, "milestone/m1"], [2, "milestone/m1"]]);
    assert.equal(saved.state.lanes["2"].lane, "milestone/m1");
  });

  it("concurrency follows the live K", async () => {
    let k = 1, active = 0, maxActive = 0;
    const rows = await orchestrate({ issues: [1, 2, 3, 4, 5, 6, 7], parallel: 1, pollMs: 5, getParallel: () => k, readBody: async () => "",
      onUpdate: () => { k = 3; },
      runOne: async () => { active++; maxActive = Math.max(maxActive, active); await new Promise((r) => setTimeout(r, 15)); active--; return { terminalReason: "merged" }; } });
    assert.equal(maxActive, 3);
    assert.equal(rows.length, 7);
  });

  it("batch files: atomic writes, live K via --set-parallel, tmpfs refused, pid reuse not adopted", { skip: POSIX_ONLY }, async () => {
    const root = tmpDir("batch-files-");
    const b = openBatch(root, "b1");
    b.writePlan({ argv: ["1"] });
    await quiet(() => orchestrateFromCli(["--set-parallel", "b1", "7"], { batchRoot: root }));
    assert.equal(b.readParallel(), 7);
    await assert.rejects(orchestrateFromCli(["--set-parallel", "nope", "2"], { batchRoot: root }), /no batch nope/);
    await assert.rejects(orchestrateFromCli(["--set-parallel", "b1", "0"], { batchRoot: root }), /positive integer/);
    assert.throws(() => openBatch(root, "../x"), /invalid batch id/);
    writeAtomic(join(root, "f.json"), "{}");
    assert.equal(readFileSync(join(root, "f.json"), "utf8"), "{}");
    const mounts = [{ mount: "/", type: "ext4" }, { mount: "/tmp", type: "tmpfs" }, { mount: "/home", type: "btrfs" }];
    assert.equal(fsTypeOf("/tmp/x/y", mounts), "tmpfs");
    assert.equal(fsTypeOf("/tmpx/y", mounts), "ext4");
    assert.throws(() => assertDiskPath("/tmp/batches", mounts), /must be on disk/);
    assert.doesNotThrow(() => assertDiskPath("/home/u/.forge/batches", mounts));
    assert.equal(isLaneAlive(process.pid, "--definitely-not-in-my-cmdline"), false);
    assert.equal(isLaneAlive(2 ** 22 + 12345, null), false);
    // #4592: a zombie answers kill(pid, 0) but is not a live lane.
    const proc = tmpDir("proc-"), pd = join(proc, "42");
    mkdirSync(pd, { recursive: true });
    writeFileSync(join(pd, "cmdline"), "node\0lane\0");
    writeFileSync(join(pd, "stat"), "42 (node) S 1 42 42 0 -1\n");
    assert.equal(isLaneAlive(42, "lane", { kill: () => true, procDir: proc }), true);
    writeFileSync(join(pd, "stat"), "42 (no) de) Z 1 42 42 0 -1\n");
    assert.equal(isLaneAlive(42, "lane", { kill: () => true, procDir: proc }), false);
    assert.deepEqual(stackedOnOf({ stacked: { 7: { dependency: 6, branch: "b", sha: "abcdef1" } } }, 7), { dependency: 6, branch: "b", sha: "abcdef1" }, "#5832: stackedOn read from batch state");
    assert.equal(stackedOnOf({}, 7), null);
    assert.deepEqual(readOrchestration(root), { breaker: { errors: 3, window_min: 30 }, maxDeferrals: 3, maxEngineFiled: 3, transientRetries: 4, blockedLabel: "blocked", globalParallel: null, stacking: "off", recovery: { maxAttempts: 1, mechanicalMaxAttempts: 2 }, baseSync: { enabled: true, unionGlobs: [] }, mergeTrain: "off", mergeTrainBatch: 4, maxAttemptsPerIssue: 4, maxIdenticalSignature: 2, maxUsdPerIssue: 10, maxReviewsPerIssue: 20 });
    writeFileSync(join(root, "forge.yaml"), "orchestration:\n  breaker:\n    errors: 5\n    window_min: 10\n  max_deferrals: 2\n  global_parallel: 4\n  transient_retries: 2\n");
    assert.deepEqual(readOrchestration(root), { breaker: { errors: 5, window_min: 10 }, maxDeferrals: 2, maxEngineFiled: 3, transientRetries: 2, blockedLabel: "blocked", globalParallel: 4, stacking: "off", recovery: { maxAttempts: 1, mechanicalMaxAttempts: 2 }, baseSync: { enabled: true, unionGlobs: [] }, mergeTrain: "off", mergeTrainBatch: 4, maxAttemptsPerIssue: 4, maxIdenticalSignature: 2, maxUsdPerIssue: 10, maxReviewsPerIssue: 20 });
  });

  it("run-issue --result-file writes the lane result, also when the run throws", async () => {
    const d = tmpDir("batch-rf-");
    const rf = join(d, "lanes", "7.json");
    const base = { dir: d, emitTelemetry: async () => {}, leanIo: {}, io: { gh: async () => "o/r\n" } };
    await quiet(() => runFromCli(["7", "--repo", "o/r", "--result-file", rf], { ...base, leanModule: { runCore: async () => ({ terminalReason: "merged", pr: 9 }) } }));
    assert.deepEqual(JSON.parse(readFileSync(rf, "utf8")), { terminalReason: "merged", pr: 9 });
    await assert.rejects(quiet(() => runFromCli(["7", "--repo", "o/r", "--result-file", rf], { ...base, leanModule: { runCore: async () => { throw new Error("kaboom"); } } })), /kaboom/);
    assert.equal(JSON.parse(readFileSync(rf, "utf8")).terminalReason, "engine-error");
    assert.ok(!existsSync(`${rf}.tmp-${process.pid}`));
  });
});

describe("lane launch env (#4179)", () => {
  it("launchLane passes FORGEDOCK_BATCH_ID (the ledger dir) in the lane env and keeps the rest of the env and argv", () => {
    const batch = openBatch(tmpDir("batch-"), "b20261019-120000-1");
    const spawned = [];
    const { pid } = launchLane({ batch, issue: 7, args: ["--repo", "o/r"], script: "/x/forgedock.mjs", bin: "node", env: { PATH: "/bin", KEEP: "1" },
      spawnFn: (bin, argv, opts) => { spawned.push({ bin, argv, opts }); return { pid: 99, unref() {}, on() {} }; } });
    assert.equal(pid, 99);
    assert.equal(spawned[0].opts.env.FORGEDOCK_BATCH_ID, batch.id);
    assert.equal(spawned[0].opts.env.KEEP, "1");
    assert.equal(spawned[0].opts.windowsHide, true, "a detached lane must not open a console window on Windows");
    assert.equal(spawned[0].opts.detached, true);
    assert.deepEqual(spawned[0].argv, ["/x/forgedock.mjs", "run-issue", "7", "--repo", "o/r", "--result-file", batch.resultFile(7)]);
  });
});

describe("#4318: the batch dispatcher's signal relabel and the needs-human relabel hook", () => {
  it("SIGINT of a foreground dispatcher relabels a queued recovery with the signal as cause, then exits 130; handlers are removed", async () => {
    const leanIo = {
      gh: async (a) => (a.includes("milestone") ? JSON.stringify({ milestone: null }) : JSON.stringify({ body: "" })),
      git: async (a) => (a[0] === "ls-remote" ? "abc\trefs/heads/staging\n" : ""),
    };
    const handlers = new Map(), removed = [], exits = [], relabels = [];
    const l = console.log;
    console.log = () => {};
    try {
      await orchestrateFromCli(["1", "2", "--parallel", "1", "--repo", "o/r", "--no-prefilter"], { dir: tmpDir("sig-"), batchRoot: tmpDir("sig-batch-"), allowTmpfs: true,
        emitTelemetry: async () => {}, io: { gh: async () => "o/r\n" }, leanIo, sched: null, decide: () => {},
        orchestration: { breaker: null, maxDeferrals: 3, globalParallel: null, recovery: { maxAttempts: 2 } },
        processOn: (s, f) => handlers.set(s, f), processOff: (s, f) => { if (handlers.get(s) === f) removed.push(s); }, exit: (c) => exits.push(c),
        relabelNeedsHuman: async (x) => { relabels.push(x); return true; },
        leanModule: { runCore: async (o) => {
          if (o.issue === 1 && !o.recover) return { terminalReason: "needs-human", code: "ci.red", detail: "Required check(s) failed on PR #55: test" };
          if (o.issue === 2) await handlers.get("SIGINT")(); // issue 1's attempt is queued behind issue 2 (K=1)
          return { terminalReason: "merged", pr: 50 + o.issue };
        } } });
    } finally { console.log = l; }
    assert.deepEqual(exits, [130]);
    assert.equal(relabels.length, 1); assert.equal(relabels[0].issue, 1);
    assert.match(relabels[0].evidence, /the batch stopped \(interrupted by SIGINT\)/);
    assert.deepEqual(removed.sort(), ["SIGINT", "SIGTERM"]);
  });

  describe("makeMarkRecovering (#5647)", () => {
    const hook = (failOn = null, labels = ["needs-human", "workflow:recovering"]) => {
      const calls = [];
      const gh = async (a) => {
        calls.push(a.join(" "));
        if (failOn && a.join(" ").includes(failOn)) throw new Error("boom");
        if (a[1] === "view" && a.includes("labels")) return JSON.stringify({ labels: labels.map((name) => ({ name })) });
        if (a[1] === "view") return JSON.stringify({ comments: [] });
        return "";
      };
      return { calls, run: () => makeMarkRecovering({ gh, repo: "o/r" })({ issue: 7, code: "ci.red", attempt: 1, max: 2 }) };
    };
    it("adds workflow:recovering, reads it back, then removes needs-human and posts the attempt comment", async () => {
      const h = hook();
      assert.equal(await h.run(), true);
      const i = (x) => h.calls.findIndex((c) => c.includes(x));
      assert.ok(i("label create workflow:recovering") < i("--add-label workflow:recovering"));
      assert.ok(i("--add-label workflow:recovering") < i("--remove-label needs-human,needs-human:external"));
      assert.ok(h.calls.some((c) => c.includes("attempt 1/2")));
    });
    it("a failed add keeps needs-human and rolls the label back", async () => {
      const h = hook("--add-label");
      assert.equal(await h.run(), "failed");
      assert.ok(!h.calls.some((c) => c.includes("--remove-label needs-human")));
    });
    it("an add that did not read back keeps needs-human", async () => {
      const h = hook(null, ["needs-human"]);
      assert.equal(await h.run(), "failed");
      assert.ok(!h.calls.some((c) => c.includes("--remove-label needs-human")));
    });
    it("the final needs-human relabel removes workflow:recovering after the skip checks", async () => {
      const calls = [];
      const gh = async (a) => { calls.push(a.join(" ")); return a[1] === "view" ? JSON.stringify({ state: "OPEN", body: "" }) : ""; };
      await makeRelabelNeedsHuman({ gh, repo: "o/r", now: () => 1000 })({ issue: 7, evidence: "why" });
      assert.ok(calls.some((c) => c.includes("--add-label needs-human") && c.includes("--remove-label workflow:recovering")));
      assert.ok(calls[0].includes("view"));
    });
  });

  describe("makeRelabelNeedsHuman", () => {
    const LIVE = (until) => `body\n<!-- FORGE:STATE\n${JSON.stringify({ v: 1, issue: 7, lease: { by: "core_1", until, host: "h", pid: 1 } })}\n-->`;
    const hook = (view, fail = {}) => {
      const calls = [];
      const gh = async (a) => {
        calls.push(a[1]);
        if (a[1] === "view") return JSON.stringify(view);
        if (fail[a[1]]) throw new Error(`${a[1]} failed`);
        return "";
      };
      return { calls, run: () => makeRelabelNeedsHuman({ gh, repo: "o/r", now: () => 1000 })({ issue: 7, evidence: "why" }) };
    };
    it("a closed issue or a live lease is skipped without a write", async () => {
      for (const view of [{ state: "CLOSED", body: "" }, { state: "OPEN", body: LIVE(5000) }]) {
        const h = hook(view);
        assert.equal(await h.run(), "skipped");
        assert.deepEqual(h.calls, ["view"]);
      }
    });
    it("relabel skips an open issue whose fix PR merged on a non-lean head", async () => {
      const calls = [];
      const gh = async (a) => {
        calls.push(a.slice(0, 2).join(" "));
        if (a[1] === "view" && a[0] === "issue") return JSON.stringify({ state: "OPEN", body: "", labels: [], closedByPullRequestsReferences: [{ number: 41 }] });
        if (a[0] === "pr") return JSON.stringify({ state: "MERGED", mergedAt: "2026-11-17T15:43:35Z" });
        return "";
      };
      for (const parked of [null, { code: "env.validate_timeout" }]) assert.equal(await makeRelabelNeedsHuman({ gh, repo: "o/r", now: () => 1000 })({ issue: 7, evidence: "why", parked }), "skipped");
      assert.ok(!calls.includes("issue edit"));
      const labelled = async (a) => (a[0] === "issue" && a[1] === "view" ? JSON.stringify({ state: "OPEN", body: "", labels: [{ name: "workflow:merged" }] }) : "");
      assert.equal(await makeRelabelNeedsHuman({ gh: labelled, repo: "o/r", now: () => 1000 })({ issue: 7, evidence: "why" }), "skipped");
    });
    it("relabel still parks an issue reopened after merge", async () => {
      const calls = [];
      const gh = async (a) => {
        calls.push(a.slice(0, 2).join(" "));
        if (a[0] === "issue" && a[1] === "view") return JSON.stringify({ state: "OPEN", body: "", labels: [], closedByPullRequestsReferences: [{ number: 41 }] });
        if (a[0] === "pr") return JSON.stringify({ state: "MERGED", mergedAt: "2026-11-17T15:43:35Z" });
        if (a[0] === "api" && a[1].endsWith("/events")) return "reopened\t2026-11-18T00:00:00.000Z\t";
        return "";
      };
      assert.equal(await makeRelabelNeedsHuman({ gh, repo: "o/r", now: () => 1000 })({ issue: 7, evidence: "why" }), true);
      assert.ok(calls.includes("issue edit"));
    });
    it("an expired lease relabels: the label first, then the comment", async () => {
      const h = hook({ state: "OPEN", body: LIVE(500) });
      assert.equal(await h.run(), true);
      assert.deepEqual(h.calls, ["view", "list", "edit", "comment"]); // #4725: the ask registry lookup
    });
    it("a failed label add posts no comment and reports failed; a failed comment keeps the label", async () => {
      const a = hook({ state: "OPEN", body: "" }, { edit: true });
      assert.equal(await a.run(), "failed");
      assert.deepEqual(a.calls, ["view", "list", "edit"]);
      const b = hook({ state: "OPEN", body: "" }, { comment: true });
      assert.equal(await b.run(), true);
    });
    it("#4736: a mechanical park creates its parked:<code> label before the edit", async () => {
      const calls = [];
      const gh = async (a) => { calls.push(a.slice(0, 3).join(" ")); return a[1] === "view" ? JSON.stringify({ state: "OPEN", body: "", labels: [{ name: "parked:ci.red" }, { name: "remediation-queue" }] }) : ""; };
      assert.equal(await makeRelabelNeedsHuman({ gh, repo: "o/r", now: () => 1000 })({ issue: 7, evidence: "e", parked: { code: "ci.red", pr: 3 } }), true);
      assert.deepEqual(calls.slice(0, 3), ["issue view 7", "label create parked:ci.red", "label create remediation-queue"]);
    });
  });

  it("#4736: a parked relabel that reports failed is not reported as queued for remediation", async () => {
    const leanIo = { gh: async (a) => (a.includes("milestone") ? JSON.stringify({ milestone: null }) : JSON.stringify({ body: "" })), git: async (a) => (a[0] === "ls-remote" ? "abc\trefs/heads/staging\n" : "") };
    const out = [], l = console.log;
    console.log = (...x) => out.push(x.join(" "));
    try {
      await orchestrateFromCli(["1", "--parallel", "1", "--repo", "o/r", "--no-prefilter"], { dir: tmpDir("pf-"), batchRoot: tmpDir("pf-batch-"), allowTmpfs: true,
        emitTelemetry: async () => {}, io: { gh: async () => "o/r\n" }, leanIo, sched: null, decide: () => {},
        orchestration: { breaker: null, maxDeferrals: 3, globalParallel: null, recovery: { maxAttempts: 1 } },
        relabelNeedsHuman: async (x) => (x.parked ? "failed" : true),
        leanModule: { runCore: async () => ({ terminalReason: "needs-human", code: "ci.red", detail: "x", pr: 5 }) } });
    } finally { console.log = l; }
    assert.doesNotMatch(out.join("\n"), /remediation queue/);
  });
  it("#5466: a failed parked relabel is reported as a batch event", async () => {
    const evs = [];
    const leanIo = { gh: async (a) => (a.includes("milestone") ? JSON.stringify({ milestone: null }) : JSON.stringify({ body: "" })), git: async (a) => (a[0] === "ls-remote" ? "abc\trefs/heads/staging\n" : "") };
    const l = console.log;
    console.log = (...x) => evs.push(x.join(" "));
    try {
      await orchestrateFromCli(["1", "--parallel", "1", "--repo", "o/r", "--no-prefilter"], { dir: tmpDir("pf-"), batchRoot: tmpDir("pf-batch-"), allowTmpfs: true,
        emitTelemetry: async () => {}, io: { gh: async () => "o/r\n" }, leanIo, sched: null, decide: () => {},
        orchestration: { breaker: null, maxDeferrals: 3, globalParallel: null, recovery: { maxAttempts: 1 } },
        relabelNeedsHuman: async (x) => (x.parked ? "failed" : true),
        leanModule: { runCore: async () => ({ terminalReason: "needs-human", code: "ci.red", detail: "x", pr: 5 }) } });
    } finally { console.log = l; }
    assert.match(evs.join("\n"), /relabel\.failed|parked relabel failed/);
  });
});

describe("#4354: the batch report ends with the fail-soft alerts of the batch's repo", () => {
  const seed = (dir, repo, status) => {
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 10; i++) {
      const evs = [{ event: "RUN_START", ts: new Date(Date.UTC(2026, 9, 1, 0, i)).toISOString(), repo, issue: 500 + i },
        { event: "DEPS_PREPARED", eco: "pnpm", status, reason: "tool not found: spawn pnpm ENOENT" }, { event: "RUN_TERMINAL", reason: "merged", code: "completed" }];
      writeFileSync(join(dir, `${500 + i}.jsonl`), evs.map((e) => JSON.stringify(e)).join("\n") + "\n");
    }
  };
  const run = async (dir) => {
    const lines = [], l = console.log;
    console.log = (...a) => lines.push(a.join(" "));
    try {
      await orchestrateFromCli(["1", "--repo", "o/r", "--no-prefilter"], { dir, batchRoot: tmpDir("alert-batch-"), allowTmpfs: true,
        emitTelemetry: async () => {}, io: { gh: async () => "o/r\n" }, sched: null, decide: () => {}, alertConfig: {}, heavyStats: null,
        leanIo: { gh: async (a) => (a.includes("milestone") ? JSON.stringify({ milestone: null }) : JSON.stringify({ body: "" })), git: async (a) => (a[0] === "ls-remote" ? "abc\trefs/heads/staging\n" : "") },
        orchestration: { breaker: null, maxDeferrals: 3, globalParallel: null, recovery: { maxAttempts: 2 } },
        leanModule: { runCore: async () => ({ terminalReason: "merged", pr: 51 }) } });
    } finally { console.log = l; }
    return lines.join("\n").split("\n").filter((x) => x.trim());
  };

  it("prints ALERTS last for the repo's failing dependency cache, nothing for a healthy one or another repo's lanes", async () => {
    const bad = tmpDir("alert-runs-");
    seed(bad, "o/r", "failed");
    const out = await run(bad);
    const at = out.indexOf("ALERTS");
    assert.ok(at > 0, out.join("\n"));
    assert.match(out[at + 1], /^DEPS_PREPARED failed \(pnpm\): 100% \(10\/10 lanes, threshold 20%\), e\.g\. "tool not found: spawn pnpm ENOENT"$/);
    assert.equal(out.length, at + 2, "the alerts end the report");
    const good = tmpDir("alert-runs-");
    seed(good, "o/r", "hit");
    assert.ok(!(await run(good)).some((x) => /ALERTS|DEPS_PREPARED/.test(x)));
    const other = tmpDir("alert-runs-");
    seed(other, "x/y", "failed");
    assert.ok(!(await run(other)).some((x) => /ALERTS/.test(x)));
  });
});

describe("#4402: the batch report prints the efficiency lines, fail-soft", () => {
  const run = async (deps) => {
    const lines = [], l = console.log;
    console.log = (...a) => lines.push(a.join(" "));
    try {
      await orchestrateFromCli(["1", "--repo", "o/r", "--no-prefilter"], { dir: tmpDir("eff-runs-"), batchRoot: tmpDir("eff-batch-"), allowTmpfs: true,
        emitTelemetry: async () => {}, io: { gh: async () => "o/r\n" }, sched: null, decide: () => {}, alertConfig: {}, heavyStats: null,
        leanIo: { gh: async (a) => (a.includes("milestone") ? JSON.stringify({ milestone: null }) : a[0] === "api" ? (String(a[1]).endsWith("/comments") ? "" : JSON.stringify({ body: "## Root cause\na.js:1\n## Fix", labels: [] })) : JSON.stringify({ body: "" })),
          git: async (a) => (a[0] === "ls-remote" ? "abc\trefs/heads/staging\n" : "") },
        orchestration: { breaker: null, maxDeferrals: 3, globalParallel: null, recovery: { maxAttempts: 2 } },
        leanModule: { runCore: async () => ({ terminalReason: "merged", pr: 51 }) }, ...deps });
    } finally { console.log = l; }
    return lines.join("\n").split("\n").filter((x) => x.trim());
  };
  it("prints the batch's efficiency section", async () => {
    const out = await run({});
    const at = out.findIndex((x) => x.startsWith("efficiency: merged 1,"));
    assert.ok(at > 0, out.join("\n"));
    assert.match(out[at + 3], /^retries\/merge 0\.00 \(env 0, engine 0, code 0, review 0, unknown 0; lane reruns 0\)$/);
    assert.match(out[at + 5], /^issue quality: full n=1 /);
    assert.equal(out[at + 6], "acceptance (7d after promotion): pass 0/0, pending 0, unprobed 1");
  });
  it("a throwing efficiency stub still ends the batch with its other report lines", async () => {
    const out = await run({ efficiency: async () => { throw new Error("boom"); } });
    assert.ok(out.includes("efficiency: n/a (boom)"), out.join("\n"));
    assert.ok(out.some((x) => x.startsWith("reclaimed:")), out.join("\n"));
  });
});

// #5314: with no daemon the CLI queues the issues, then fails loudly (nothing is scheduled); the queued result rides on the error.
const queued = (p) => p.catch((e) => { if (e?.code === "batch.not-hosted") return e.result; throw e; });

describe("#4408: issues added to a running batch (forgedock orchestrate --add)", () => {
  const gate = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };
  it("one lane running: an added independent issue starts on the next pass, an added one that Depends on the running issue waits for its merge", async () => {
    const bodies = { 1: "", 2: "", 3: "Depends on #1" };
    let added = [];
    const started = [], g1 = gate(), log = [], decisions = [];
    const done = orchestrate({ issues: [1], parallel: 3, pollMs: 5, readBody: async (n) => bodies[n] ?? "", getAdded: () => added,
      decide: (d) => { decisions.push(d); }, onUpdate: (r) => log.push(r),
      runOne: async (n) => { started.push(n); if (n === 1) await g1.p; return { terminalReason: "merged" }; } });
    await until(() => started.includes(1));
    added = [2, 3];
    await until(() => started.includes(2), 3000);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(started, [1, 2], "#3 waits for #1 to merge");
    g1.open();
    const rows = await done;
    assert.deepEqual(started, [1, 2, 3]);
    assert.deepEqual(rows.map((r) => [r.issue, r.outcome]), [[1, "merged"], [2, "merged"], [3, "merged"]]);
    assert.deepEqual(log.filter((r) => r.outcome === "added").map((r) => r.detail), ["#2, #3"], "one added row; re-reads add nothing");
    assert.equal(decisions.filter((d) => d.issue === null).length, 1);
  });

  it("edges hold both ways: a pending issue that Depends on an added one (declared, or written after the batch started) waits for it", async () => {
    const bodies = { 7: "", 4: "Depends on #5", 8: "", 5: "", 6: "" };
    let added = [];
    const started = [], g7 = gate();
    const done = orchestrate({ issues: [7, 4, 8], parallel: 1, pollMs: 5, readBody: async (n) => bodies[n] ?? "", getAdded: () => added,
      runOne: async (n) => { started.push(n); if (n === 7) await g7.p; return { terminalReason: "merged" }; } });
    await until(() => started.includes(7));
    bodies[8] = "Depends on #6"; // edited while the batch runs
    added = [5, 6];
    await new Promise((r) => setTimeout(r, 50));
    g7.open();
    const rows = await done;
    assert.deepEqual(started, [7, 5, 4, 6, 8]);
    assert.ok(rows.every((r) => r.outcome === "merged"));
  });

  it("an add after the queue drained still runs before the batch returns; without getAdded nothing changes", async () => {
    let added = [];
    const started = [];
    const rows = await orchestrate({ issues: [1], parallel: 2, pollMs: 5, readBody: async () => "", getAdded: () => added,
      runOne: async (n) => { started.push(n); if (n === 1) added = [2]; return { terminalReason: "merged" }; } });
    assert.deepEqual(rows.map((r) => r.issue), [1, 2]);
    const plain = await orchestrate({ issues: [1], parallel: 2, readBody: async () => "", runOne: async () => ({ terminalReason: "merged" }) });
    assert.deepEqual(plain.map((r) => r.issue), [1]);
  });

  it("#4791 --requeue and --add accept a lane-refused issue", () => {
    const b = openBatch(tmpDir("batch-lane-refused-"), "b1");
    b.writePlan({ argv: ["1"], repo: "o/r" });
    b.store.save({ order: [1, 2], results: { 1: { outcome: "lane-refused", code: "lane.unresolved" }, 2: { outcome: "lane-refused" } } });
    assert.deepEqual(b.requeue([1]).requeued, [1]);
    assert.deepEqual(b.addIssues([2]).requeued, [2]);
  });

  it("#6633 requeue accepts a reopened merged issue", () => {
    const b = openBatch(tmpDir("batch-reopen-"), "b1");
    b.writePlan({ argv: ["1"], repo: "o/r" });
    b.store.save({ order: [1], results: { 1: { outcome: "merged" } } });
    assert.deepEqual(b.requeue([1]).requeued, [1]);
    assert.equal(b.requeue([1]).refused[0].reason, "already requeued");
  });

  it("#6633 unscheduled issue can be requeued; a running or pending one is still refused", () => {
    const b = openBatch(tmpDir("batch-unsched-"), "b1");
    b.writePlan({ argv: ["1"], repo: "o/r" });
    b.store.save({ order: [1, 2, 3], pending: [2], running: { 3: {} }, results: {} });
    const r = b.requeue([1, 2, 3, 9]);
    assert.deepEqual(r.requeued, [1]);
    assert.deepEqual(r.refused.map((x) => x.reason), ["not terminal", "not terminal", "not in batch"]);
  });

  it("#6633 closed issues drop out of UNSCHEDULED: the selector asks for state and drops a closed row a lagging search returns", () => {
    assert.ok(selectArgs("o/r", "label:x").some((a) => /(^|,)state(,|$)/.test(a)));
    const ghOut = JSON.stringify([{ number: 1, state: "CLOSED", labels: [] }, { number: 2, state: "OPEN", labels: [] }]);
    const open = parseSelected(ghOut);
    assert.deepEqual(open.map((x) => x.number), [2]);
    assert.deepEqual(coverage({ state: { pending: [], results: {} }, open }).unscheduled, [2]);
    assert.deepEqual(coverage({ state: { pending: [], results: {} }, open: [{ number: 1, state: "CLOSED" }] }).unscheduled, []);
  });

  it("#6799 an issue refused for claimed.open_pr is CLAIMED by PR #X, not queued", () => {
    const c = coverage({ state: { pending: [7, 8], results: {}, claimed: { 7: { pr: 41 } } }, open: [{ number: 7 }, { number: 8 }] });
    assert.deepEqual(c.claimed, [7]);
    assert.deepEqual(c.queued, [8]);
    assert.equal(c.reasons[7], "CLAIMED by PR #41");
  });

  it("#6799 a deferred claimed.open_pr row is CLAIMED even while backing off", () => {
    const now = Date.now(), row = { outcome: "deferred", code: "claimed.open_pr", claimed: { open_pr: 77 } };
    const c = coverage({ state: { pending: [5], notBefore: { 5: now + 600000 }, results: { 5: row } }, open: [{ number: 5 }], now });
    assert.deepEqual(c.claimed, [5]);
    assert.equal(c.reasons[5], "CLAIMED by PR #77");
  });

  it("#6633 human-blocked names its reason", () => {
    const c = coverage({ state: { pending: [], results: {} }, open: [{ number: 5, labels: ["human:credentials"] }, { number: 6 }] });
    assert.deepEqual(c.humanBlocked, [5]);
    assert.match(c.reasons[5], /human:credentials/);
    assert.match(c.reasons[6], /requeue/);
  });

  it("#6633 reopened merged issue is readmitted by the runner", async () => {
    const ran = [];
    let applied = false;
    const rows = await orchestrate({ issues: [1], parallel: 1, readBody: async () => "", runOne: async (n) => { ran.push(n); return { terminalReason: "merged" }; },
      getRequeued: () => (ran.length && !applied ? (applied = true, [{ issue: 1, reason: "reopened", by: "operator", at: "t" }]) : []) });
    assert.deepEqual(ran, [1, 1]);
    assert.ok(rows.length >= 1);
  });

  it("#6929 a requeued issue re-resolves its lane instead of keeping the cached one", async () => {
    let base = "staging", applied = false;
    const lanesRun = [];
    await orchestrate({ issues: [1], parallel: 1, readBody: async () => "", resolveLane: async () => ({ ok: true, lane: base }),
      runOne: async (n, lane) => { lanesRun.push(lane); base = "develop"; return { terminalReason: "needs-human" }; },
      getRequeued: () => (lanesRun.length && !applied ? (applied = true, [{ issue: 1, reason: "again", by: "operator", at: "t" }]) : []) });
    assert.deepEqual(lanesRun, ["staging", "develop"]);
  });

  it("#4791 a transient lane-resolution failure is retried with backoff, never capped, and not terminal", async () => {
    const { now, sleep } = fakeClock();
    const updates = [];
    let tries = 0;
    const launched = [];
    const rows = await orchestrate({ issues: [1], readBody: async () => "", now, sleep, maxDeferrals: 1, onUpdate: (r) => updates.push(r),
      resolveLane: async () => (++tries <= 3 ? { ok: false, code: "lane.unresolved", detail: "TLS handshake timeout", transient: true } : { ok: true, lane: "staging" }),
      runOne: async (n, lane) => { launched.push(lane); return { terminalReason: "merged", pr: 5 }; } });
    assert.equal(rows[0].outcome, "merged");
    assert.deepEqual(launched, ["staging"]);
    assert.ok(updates.some((u) => /requeued in 120s: lane.unresolved/.test(u.detail ?? "")));
    assert.ok(updates.some((u) => /requeued in 240s: lane.unresolved/.test(u.detail ?? "")));
    const hard = await orchestrate({ issues: [2], readBody: async () => "", now, sleep, resolveLane: async () => ({ ok: false, code: "lane.branch_missing", detail: "x" }), runOne: async () => { throw new Error("no"); } });
    assert.equal(hard[0].outcome, "lane-refused");
  });

  it("6763 --add requeues a reopened merged row instead of 'already in batch'", () => {
    const b = openBatch(tmpDir("batch-add-reopened-"), "b1");
    b.writePlan({ argv: ["1"], repo: "o/r" });
    b.store.save({ order: [1], results: { 1: { outcome: "merged" } } });
    const r = b.addIssues([1]);
    assert.deepEqual([r.requeued, r.skipped], [[1], []]);
  });

  it("#4687 --add re-queues an issue that is skipped in the batch; any other ended issue stays 'already in batch'", () => {
    const root = tmpDir("batch-add-skipped-");
    const b = openBatch(root, "b1");
    b.writePlan({ argv: ["1"], repo: "o/r" });
    b.store.save({ order: [1, 2, 3], results: { 1: { outcome: "needs-human" }, 2: { outcome: "skipped", detail: "dependency #1 ended needs-human" }, 3: { outcome: "merged" } } });
    const r = b.addIssues([2, 3, 1]);
    assert.deepEqual(r.requeued, [2, 3]); // #6763: the merged row (3) is a reopened issue
    assert.deepEqual(r.added, []);
    assert.deepEqual(r.skipped.map((x) => [x.issue, x.reason]), [[1, "already in batch"]]);
    assert.deepEqual(b.readRequeued().map((e) => e.issue), [2, 3]);
    assert.deepEqual(b.readAdded(), []);
  });

  it("#6370 --add re-admits an add-file issue the batch never took into order", () => {
    const root = tmpDir("batch-add-unrun-");
    const b = openBatch(root, "b1");
    b.writePlan({ argv: ["1"], repo: "o/r" });
    b.store.save({ order: [1] });
    assert.deepEqual(b.addIssues([7]).added, [7]);
    const r = b.addIssues([7, 1, 7]);
    assert.deepEqual(r.added, [7]);
    assert.deepEqual(r.skipped.map((x) => [x.issue, x.reason]), [[1, "already in batch"], [7, "already in batch"]]);
    assert.deepEqual(b.readAdded(), [7]);
    assert.deepEqual(b.requeue([7]).refused.map((x) => x.reason), ["not in batch"]);
  });

  it("the add file: integers only, no issue twice, cumulative; --add through the CLI skips closed and unreadable issues", async () => {
    const root = tmpDir("batch-add-");
    const b = openBatch(root, "b1");
    b.writePlan({ argv: ["1"], repo: "o/r" });
    b.store.save({ order: [1] });
    assert.deepEqual(b.readAdded(), []);
    const r = b.addIssues([2, "#3", "abc", 1, 2, 0, -4]);
    assert.deepEqual(r.added, [2, 3]);
    assert.deepEqual(r.skipped.map((x) => [x.issue, x.reason]), [["abc", "not an integer"], [1, "already in batch"], [2, "already in batch"], [0, "not an integer"], [-4, "not an integer"]]);
    assert.deepEqual(b.addIssues([5]).added, [5]);
    assert.deepEqual(b.readAdded(), [2, 3, 5]);
    assert.deepEqual(b.unrunAdds(), [2, 3, 5]);
    const views = [];
    const io = { gh: async (a) => { if (a[0] === "api") return "OWNER\n"; views.push(a); if (a[2] === "8") throw new Error("gh down"); return JSON.stringify({ state: a[2] === "7" ? "CLOSED" : "OPEN" }); } };
    const res = await queued(quiet(() => orchestrateFromCli(["--add", "b1", "6", "7", "8", "3", "x"], { batchRoot: root, io })));
    assert.deepEqual(res.added, [6, 3]);
    assert.deepEqual(res.skipped.map((x) => [x.issue, x.reason]).sort(), [[7, "closed"], [8, "unreadable"], ["x", "not an integer"]]);
    assert.ok(views.every((a) => a.includes("-R") && a.includes("o/r")), "state read against the batch's repo");
    assert.deepEqual(b.readAdded(), [2, 3, 5, 6]);
    await assert.rejects(orchestrateFromCli(["--add", "nope", "2"], { batchRoot: root, io }), /no batch nope/);
  });

  it("#4469: --resume <id> and --add ignore the values of valued flags (--parallel 5 is not issue #5)", async () => {
    const root = tmpDir("batch-add-flags-");
    const b = openBatch(root, "b1");
    b.writePlan({ argv: [], repo: "o/r" }); // no issues: the resume stops with the usage error after its adds
    b.store.save({ order: [1] });
    const views = [];
    const io = { gh: async (a) => { if (a[0] === "api") return "OWNER\n"; views.push(a[2]); return JSON.stringify({ state: "OPEN" }); } };
    await assert.rejects(quiet(() => orchestrateFromCli(["--resume", "b1", "--parallel", "5"], { batchRoot: root, io })), /usage/);
    assert.deepEqual(views, [], "no issue read for a flag value");
    assert.deepEqual(b.readAdded(), []);
    await assert.rejects(quiet(() => orchestrateFromCli(["--resume", "b1", "--parallel", "5", "6", "--lane", "staging"], { batchRoot: root, io })), /usage/);
    assert.deepEqual(views, ["6"]);
    assert.deepEqual(b.readAdded(), [6]);
    const res = await queued(quiet(() => orchestrateFromCli(["--add", "b1", "7", "--parallel", "5"], { batchRoot: root, io })));
    assert.deepEqual(res.added, [7]);
    assert.deepEqual(res.skipped, []);
    assert.deepEqual(b.readAdded(), [6, 7]);
  });
});

describe("#4376: forgedock orchestrate --cancel", () => {
  it("the cancel file: requestCancel / readCancel / clearCancel; invalid content reads as null", () => {
    const b = openBatch(tmpDir("batch-cancel-"), "b1");
    b.writePlan({ argv: ["1"], repo: "o/r" });
    assert.equal(b.readCancel(), null);
    b.requestCancel({ reason: "operator" });
    assert.equal(b.readCancel().reason, "operator");
    assert.match(b.readCancel().at, /^\d{4}-\d\d-\d\dT/);
    b.clearCancel();
    assert.equal(b.readCancel(), null);
    writeFileSync(join(b.dir, "cancel"), "[1]\n");
    assert.equal(b.readCancel(), null);
    writeFileSync(join(b.dir, "cancel"), "not json");
    assert.equal(b.readCancel(), null);
  });

  it("a cancel while a lane runs: no more admissions, the lane is stopped once, its interrupt is no deferral, the rest end held; a resume runs them", async () => {
    let cancel = null, saved = null;
    const store = { load: () => saved, save: (s) => { saved = s; }, log: () => {} };
    const started = [], stops = [], log = [];
    let release;
    const stopped = new Promise((r) => { release = r; });
    const done = orchestrate({ issues: [1, 2, 3], parallel: 1, pollMs: 5, readBody: async () => "", store, getCancelled: () => cancel,
      stopLane: (n, rec) => { stops.push([n, rec.pid]); release(); }, onUpdate: (r) => log.push(r),
      runOne: async (n, _lane, ctx) => {
        started.push(n);
        ctx.onStart?.({ pid: 4242 });
        if (n !== 1) return { terminalReason: "merged" };
        await stopped; // the lane's SIGTERM teardown reports deferred run.interrupted
        return { terminalReason: "deferred", code: "run.interrupted", detail: "interrupted by SIGTERM" };
      } });
    await until(() => started.includes(1));
    cancel = { at: new Date().toISOString(), reason: "operator" };
    const rows = await done;
    assert.deepEqual(started, [1], "nothing admitted after the cancel");
    assert.deepEqual(stops, [[1, 4242]], "the running lane is stopped exactly once");
    assert.deepEqual(rows.map((r) => [r.issue, r.outcome, r.detail]), [[1, "held", "cancelled by operator"], [2, "held", "cancelled by operator"], [3, "held", "cancelled by operator"]]);
    assert.equal(log.filter((r) => r.outcome === "cancelled").length, 1);
    assert.deepEqual(saved.deferrals, {}, "an operator stop is not counted as a deferral");
    assert.ok(saved.cancelled, "the cancel is persisted with the batch state");
    // The operator's resume clears the cancel file: the held issues run.
    cancel = null;
    const resumed = await orchestrate({ issues: [], parallel: 1, pollMs: 5, readBody: async () => "", store, getCancelled: () => cancel,
      runOne: async (n) => { started.push(n); return { terminalReason: "merged" }; } });
    assert.deepEqual(resumed.map((r) => [r.issue, r.outcome]), [[1, "merged"], [2, "merged"], [3, "merged"]]);
    assert.equal(saved.cancelled, undefined);
  });

  it("without getCancelled nothing changes: a deferred lane still counts a deferral", async () => {
    let saved = null, k = 0;
    const store = { load: () => saved, save: (s) => { saved = s; }, log: () => {} };
    const { now, sleep } = fakeClock();
    const rows = await orchestrate({ issues: [1], parallel: 1, readBody: async () => "", store, now, sleep, stopLane: () => { throw new Error("never"); },
      runOne: async () => (k++ ? { terminalReason: "merged" } : { terminalReason: "deferred", code: "run.interrupted" }) });
    assert.equal(rows[0].outcome, "merged");
    assert.deepEqual(saved.deferrals, { 1: 1 });
  });

  for (const stopRemote of [false, true]) {
    it(`a cancel ${stopRemote ? "with" : "without"} stopRemote ${stopRemote ? "stops" : "leaves"} a remote lane (#4612)`, async () => {
      let cancel = null, saved = null;
      const store = { load: () => saved, save: (s) => { saved = s; }, log: () => {} };
      const started = [], stops = [];
      let release;
      const gate = new Promise((r) => { release = r; });
      const done = orchestrate({ issues: [1], parallel: 1, pollMs: 5, readBody: async () => "", store, getCancelled: () => cancel,
        stopLane: (n, rec) => { stops.push([n, rec.remote]); release(); },
        runOne: async (n, _lane, ctx) => {
          started.push(n);
          ctx.onStart?.({ remote: true, handle: { id: "sbx-1" } });
          if (!stopRemote) setTimeout(release, 100);
          await gate;
          return { terminalReason: "deferred", code: "run.interrupted" };
        } });
      await until(() => started.includes(1));
      cancel = { at: new Date().toISOString(), reason: "operator", ...(stopRemote ? { stopRemote: true } : {}) };
      await done;
      assert.deepEqual(stops, stopRemote ? [[1, true]] : []);
    });
  }

  it("requestCancel records stopRemote only when asked (#4612)", () => {
    const b = openBatch(tmpDir("batch-cancel-stop-"), "b1");
    b.requestCancel({});
    assert.equal(b.readCancel().stopRemote, undefined);
    b.requestCancel({ stopRemote: true });
    assert.equal(b.readCancel().stopRemote, true);
  });

  it("through the CLI: --cancel during a lane holds the rest, a finished batch is left alone, unknown ids reject, --resume clears it", async () => {
    const root = tmpDir("batch-cancel-cli-");
    const leanIo = {
      gh: async (a) => (a.includes("milestone") ? JSON.stringify({ milestone: null }) : JSON.stringify({ body: "" })),
      git: async (a) => (a[0] === "ls-remote" ? "abc\trefs/heads/staging\n" : ""),
    };
    const ran = [];
    const deps = { dir: tmpDir("cancel-run-"), batchRoot: root, batchId: "bc1", allowTmpfs: true, emitTelemetry: async () => {}, io: { gh: async () => "o/r\n" }, leanIo, sched: null,
      decide: () => {}, orchestration: { breaker: null, maxDeferrals: 3, globalParallel: null },
      leanModule: { runCore: async (o) => {
        ran.push(o.issue);
        if (o.issue === 1) {
          const res = await quiet(() => orchestrateFromCli(["--cancel", "bc1"], { batchRoot: root }));
          assert.equal(res.cancelled, true);
        }
        return { terminalReason: "merged", pr: 50 + o.issue };
      } } };
    const first = await quiet(() => orchestrateFromCli(["1", "2", "--parallel", "1", "--repo", "o/r", "--no-prefilter"], deps));
    assert.deepEqual(first.rows.map((r) => [r.issue, r.outcome]), [[1, "merged"], [2, "held"]]);
    assert.equal(first.rows[1].detail, "cancelled by operator");
    assert.deepEqual(ran, [1]);
    const b = openBatch(root, "bc1");
    assert.ok(b.readCancel());
    const lines = [];
    const l = console.log;
    console.log = (...a) => lines.push(a.join(" "));
    try { assert.equal((await orchestrateFromCli(["--cancel", "bc1"], { batchRoot: root })).cancelled, false); } finally { console.log = l; }
    assert.match(lines.join("\n"), /batch bc1: already finished/);
    await assert.rejects(orchestrateFromCli(["--cancel", "nope"], { batchRoot: root }), /no batch nope/);
    await assert.rejects(orchestrateFromCli(["--cancel"], { batchRoot: root }), /usage: forgedock orchestrate/);
    const resumed = await quiet(() => orchestrateFromCli(["--resume", "bc1"], deps));
    assert.equal(b.readCancel(), null, "the operator's resume clears the cancel");
    assert.deepEqual(resumed.rows.map((r) => [r.issue, r.outcome]), [[1, "merged"], [2, "merged"]]);
    assert.deepEqual(ran, [1, 2]);
  });
});

describe("#4454: orchestrate's shutdown signal (schedd stop)", () => {
  it("#4454: an aborted signal admits nothing more, leaves without awaiting or stopping the running lane, relabels nothing, keeps it adoptable", async () => {
    let saved = null;
    const store = { load: () => saved, save: (s) => { saved = s; }, log: () => {} };
    const started = [], stops = [], relabels = [];
    let releaseLane;
    const lane = new Promise((r) => { releaseLane = r; });
    const ac = new AbortController();
    const done = orchestrate({ issues: [1, 2], parallel: 1, pollMs: 5, readBody: async () => "", store, signal: ac.signal,
      stopLane: (n) => stops.push(n), relabelNeedsHuman: async (x) => { relabels.push(x); return true; },
      runOne: async (n, _lane, ctx) => { started.push(n); ctx.onStart?.({ pid: 4242 }); if (n === 1) await lane; return { terminalReason: "merged" }; } });
    await until(() => started.includes(1) && saved?.running?.["1"]?.pid === 4242);
    const t0 = Date.now();
    ac.abort();
    await assert.rejects(done, (e) => e.code === "batch.stopped");
    assert.ok(Date.now() - t0 < 1000, "the running lane is not awaited");
    releaseLane();
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(started, [1], "nothing admitted after the stop, also once the lane ends");
    assert.deepEqual(stops, [], "lanes are detached: no stop on shutdown");
    assert.deepEqual(relabels, []);
    assert.equal(saved.running["1"].pid, 4242, "the running lane stays in the state for a resume to adopt");
    assert.deepEqual(saved.pending, [2]);
    assert.deepEqual(saved.results, {}, "the lane that ended after the stop is not recorded by this process");
  });

  it("#4454: an abort wakes a loop sleeping on a long requeue delay", async () => {
    const ac = new AbortController();
    let deferred = 0;
    const done = orchestrate({ issues: [9], parallel: 1, readBody: async () => "", signal: ac.signal,
      runOne: async () => { deferred++; return { terminalReason: "deferred", detail: `leased by x until ${new Date(Date.now() + 3600e3).toISOString()}` }; } });
    await until(() => deferred === 1);
    await new Promise((r) => setTimeout(r, 50));
    const t0 = Date.now();
    ac.abort();
    await assert.rejects(done, (e) => e.code === "batch.stopped");
    assert.ok(Date.now() - t0 < 1000);
  });
});

describe("#4481: a closed issue or a merged lane PR is skipped at dispatch", () => {
  it("a requeued issue whose PR merged meanwhile ends merged without a second lane", async () => {
    const { now, sleep } = fakeClock();
    let runs = 0, checks = 0;
    const rows = await orchestrate({ issues: [1], readBody: async () => "", now, sleep,
      dispatchCheck: async () => (++checks === 1 ? null : { outcome: "merged", pr: 77, detail: "PR #77 already merged" }),
      runOne: async () => { runs++; return { terminalReason: "deferred", code: "host.busy", retryInSeconds: 60 }; } });
    assert.deepEqual([runs, checks], [1, 2], "checked on every start, the requeue included");
    assert.deepEqual([rows[0].outcome, rows[0].pr], ["merged", 77]);
    assert.match(rows[0].detail, /skipped at dispatch: PR #77 already merged/);
  });

  it("a closed issue ends invalid without a lane and its dependents still run; a throwing check runs the lane", async () => {
    const ran = [];
    const rows = await orchestrate({ issues: [1, 2], readBody: async (n) => (n === 2 ? "Depends on #1" : ""),
      dispatchCheck: async (n) => (n === 1 ? { outcome: "invalid", detail: "issue closed" } : (() => { throw new Error("gh down"); })()),
      runOne: async (n) => { ran.push(n); return { terminalReason: "merged", cost_usd: 0 }; } });
    assert.deepEqual(ran, [2]);
    assert.deepEqual(rows.map((r) => [r.issue, r.outcome]), [[1, "invalid"], [2, "merged"]]);
  });

  it("#4920 makeDispatchCheck defers an issue another lane owns: a live foreign lease; an expired or unreadable one runs, and the issue's own open lane PR runs (#4931)", async () => {
    const mk = (issue, opts) => makeDispatchCheck({ repo: "o/r", gh: async (a) => {
      if (a[0] === "issue" && a[a.length - 1] === "body") { if (opts.body instanceof Error) throw opts.body; return opts.body ?? "{}"; }
      if (a[0] === "issue") return issue;
      if (a.includes("open")) { if (opts.open instanceof Error) throw opts.open; return opts.open ?? "[]"; }
      return "[]";
    } });
    const lease = (until) => JSON.stringify({ body: `x\n<!-- FORGE:STATE\n${JSON.stringify({ v: 1, issue: 9, lease: { by: "core_1", until, host: "sbx", pid: 1 } })}\n-->` });
    const OPEN = '{"state":"OPEN"}';
    const held = await mk(OPEN, { body: lease(Date.now() + 600000) })(9);
    assert.equal(held.outcome, "deferred"); assert.equal(held.code, "lease.held"); assert.match(held.detail, /leased by core_1 until \d{4}-/);
    assert.equal(await mk(OPEN, { body: lease(Date.now() - 1000) })(9), null, "expired lease: run");
    // #4931: an open feat/issue-9-lean PR is this issue's own lane (ci.red / base.conflict recovery, a relaunch after
    // engine-error or ci-pending resumes it), never another lane's: the lane runs
    assert.equal(await mk(OPEN, { open: '[{"number":4919}]' })(9), null, "own open lane PR: run (resume it)");
    assert.equal(await mk(OPEN, { body: new Error("down"), open: new Error("down") })(9), null, "unreadable: fail open");
    assert.equal((await mk('{"state":"CLOSED"}', { body: lease(Date.now() + 600000) })(9)).outcome, "invalid", "closed wins");
  });
  it("#5654 makeDispatchCheck: a lease written by another run of the same batch does not defer; another batch's or a batch-less lease still does", async () => {
    const body = (batch) => JSON.stringify({ body: `x\n<!-- FORGE:STATE\n${JSON.stringify({ v: 1, issue: 9, lease: { by: "core_h_1_aaaaaa", until: Date.now() + 600000, host: "h", pid: 1, ...(batch ? { batch } : {}) } })}\n-->` });
    const mk = (b, batchId) => makeDispatchCheck({ repo: "o/r", batchId, gh: async (a) => (a[0] === "issue" && a[a.length - 1] === "body" ? b : a[0] === "issue" ? '{"state":"OPEN"}' : "[]") });
    assert.equal(await mk(body("bt1"), "bt1")(9), null, "same batch, different run suffix: dispatched");
    assert.equal((await mk(body("bt2"), "bt1")(9)).code, "lease.held", "another batch still defers");
    assert.equal((await mk(body(null), "bt1")(9)).code, "lease.held", "a batch-less lease still defers");
    assert.equal((await mk(body("bt1"), null)(9)).code, "lease.held", "no batch id: foreign");
  });
  it("#4920 a deferred dispatch check launches no lane and no sandbox, and a restarted batch (new orchestrate) defers again", async () => {
    for (const round of [1, 2]) { // round 2: a fresh orchestrate call = a daemon restart; the answer is read from GitHub each time
      const { now, sleep } = fakeClock();
      let launched = 0;
      const rows = await orchestrate({ issues: [5], readBody: async () => "", now, sleep, maxDeferrals: 1,
        remote: { max: 1, place: () => ({ where: "remote", reason: "heavy" }) },
        dispatchCheck: async () => ({ outcome: "deferred", code: "lease.held", detail: "issue 5 leased by core_1 until 2999-01-01T00:00:00.000Z" }),
        runOne: async () => { launched++; return { terminalReason: "merged", cost_usd: 0 }; } });
      assert.equal(launched, 0, `round ${round}: no lane, no sandbox`);
      assert.equal(rows[0].outcome, "deferred", `round ${round}`);
    }
  });
  it("makeDispatchCheck: merged head-branch PR, closed issue, open issue, unreadable answers fail open", async () => {
    const mk = (issue, prs, events = "", { body = "{}", open = "[]" } = {}) => makeDispatchCheck({ repo: "o/r", gh: async (a) => {
      if (a[0] === "issue" && a[a.length - 1] === "body") return body; // #4920: the lease lookup
      if (a[0] === "pr" && a.includes("open")) return open; // #4920: the open lane PR lookup
      if (a[0] === "issue") { assert.deepEqual(a, ["issue", "view", "9", "-R", "o/r", "--json", "state,stateReason,labels"]); if (issue instanceof Error) throw issue; return issue; }
      if (a[0] === "api") { assert.equal(a[1], "repos/o/r/issues/9/events"); if (events instanceof Error) throw events; return events; }
      assert.deepEqual(a.slice(0, 6), ["pr", "list", "-R", "o/r", "--head", "feat/issue-9-lean"]);
      if (prs instanceof Error) throw prs;
      return prs;
    } });
    const merged = '[{"number":12,"mergedAt":"2026-10-23T08:00:00Z"}]';
    assert.deepEqual(await mk('{"state":"OPEN"}', merged)(9), { outcome: "merged", pr: 12, detail: "PR #12 already merged" }, "open, never reopened: the merge is still closing it");
    assert.deepEqual(await mk('{"state":"OPEN"}', merged, "2026-10-22T08:00:00Z\n")(9), { outcome: "merged", pr: 12, detail: "PR #12 already merged" }, "reopened before the merge");
    assert.equal(await mk('{"state":"OPEN"}', merged, "2026-10-22T08:00:00Z\n2026-10-23T09:00:00Z\n")(9), null, "reopened after the merge (failed probe, rework): the lane runs");
    assert.equal(await mk('{"state":"OPEN"}', merged, new Error("api down"))(9), null, "unreadable reopen history: the lane runs");
    assert.equal(await mk('{"state":"OPEN"}', '[{"number":12}]')(9), null, "no mergedAt: the lane runs");
    assert.deepEqual(await mk('{"state":"CLOSED"}', merged, new Error("not read"))(9), { outcome: "merged", pr: 12, detail: "PR #12 already merged" }, "closed: no reopen lookup");
    assert.deepEqual(await mk('{"state":"CLOSED"}', "[]")(9), { outcome: "invalid", detail: "issue closed" });
    assert.deepEqual(await mk('{"state":"CLOSED","stateReason":"NOT_PLANNED"}', "[]")(9), { outcome: "invalid", detail: "issue closed (not planned)", final: true }, "#4687: not planned is final");
    assert.equal(await mk('{"state":"OPEN"}', "[]")(9), null);
    assert.equal(await mk('{"body":"","labels":[]}', '{"body":""}')(9), null, "a stub without state or a list: run");
    assert.equal(await mk(new Error("x"), new Error("y"))(9), null);
  });
  it("#6975 makeDispatchCheck: reopened after the lane merge but a trusted FORGE:AWAITING_RELEASE note postdates the reopen: merged, no lane", async () => {
    const BOT = { author_association: "NONE", user: { login: "forgedock[bot]", type: "Bot" } };
    const mk = (notes) => makeDispatchCheck({ repo: "o/r", gh: async (a) => {
      if (a[0] === "issue") return '{"state":"OPEN"}';
      if (a[0] === "api" && a[1].endsWith("/events")) return "2026-12-19T17:07:51Z\n";
      if (a[0] === "api" && a[1].endsWith("/comments")) return notes.map((c) => JSON.stringify(c)).join("\n");
      if (a[0] === "pr" && a.includes("merged")) return '[{"number":45026,"mergedAt":"2026-12-19T12:51:49Z"}]';
      return "[]";
    } });
    const note = (at, who = BOT) => ({ ...who, created_at: at, body: "<!-- FORGE:AWAITING_RELEASE -->\n## Merged, awaiting release" });
    assert.deepEqual(await mk([note("2026-12-20T09:00:00Z")])(9), { outcome: "merged", pr: 45026, detail: "PR #45026 already merged" });
    assert.equal(await mk([note("2026-12-19T12:52:00Z")])(9), null, "a note older than the reopen: new work, the lane runs");
    assert.equal(await mk([note("2026-12-20T09:00:00Z", { author_association: "NONE", user: { login: "someone", type: "User" } })])(9), null, "an untrusted note does not count");
  });
  it("#5152 makeDispatchCheck: a merged investigation closed as partial (NOT_PLANNED + workflow:merged) satisfies its dependents", async () => {
    // the blocker's lane PR is not on feat/issue-9-lean (legacy or renamed branch): only its labels say it was delivered
    let closed = false;
    const gh = async (a) => {
      if (a[0] === "issue" && a[2] === "9" && a.includes("state,stateReason,labels")) {
        return JSON.stringify(closed ? { state: "CLOSED", stateReason: "NOT_PLANNED", labels: [{ name: "workflow:merged" }] } : { state: "OPEN", labels: [] });
      }
      if (a[0] === "issue" && a[a.length - 1] === "body") return "{}";
      if (a[0] === "pr") return "[]";
      return "";
    };
    const dispatchCheck = makeDispatchCheck({ repo: "o/r", gh });
    closed = true;
    assert.deepEqual(await dispatchCheck(9), { outcome: "merged", detail: "issue closed, workflow:merged" }, "never final: delivered scope");
    closed = false;
    const ran = [];
    const rows = await orchestrate({ issues: [9, 1], parallel: 1, readBody: async (n) => (n === 1 ? "**Depends on**: #9" : ""), dispatchCheck,
      runOne: async (n) => { ran.push(n); if (n === 9) { closed = true; return { terminalReason: "needs-human", detail: "ci.red" }; } return { terminalReason: "merged", pr: 101 }; } });
    assert.ok(ran.includes(1), "the dependent runs instead of being skipped");
    assert.deepEqual(rows.find((r) => r.issue === 1)?.outcome, "merged");
  });
  it("#5152 makeDispatchCheck: decomposed parents are satisfied once every sub-issue closed; only an unlabelled NOT_PLANNED is final", async () => {
    const dec = '<!-- FORGE:DECOMPOSED -->\n## Split into sub-issues\n- #21 a\n- #22 b';
    const mk = (labels, subs, { decomposed = dec } = {}) => makeDispatchCheck({ repo: "o/r", gh: async (a) => {
      if (a[0] === "issue" && a[2] === "9") return JSON.stringify({ state: "CLOSED", stateReason: "NOT_PLANNED", labels });
      if (a[0] === "issue" && ["21", "22"].includes(a[2])) return JSON.stringify({ state: subs[a[2]] });
      if (a[0] === "api") { assert.equal(a.find((x) => String(x).includes("/issues/9/comments")), "repos/o/r/issues/9/comments", "pinned to the batch repo"); return JSON.stringify({ body: decomposed, author_association: "NONE", user: { type: "Bot", login: "forgedock[bot]" } }); }
      if (a[0] === "pr") return "[]";
      return "";
    } });
    const d = [{ name: "workflow:decomposed" }];
    assert.deepEqual(await mk(d, { 21: "CLOSED", 22: "CLOSED" })(9), { outcome: "merged", detail: "issue decomposed; all sub-issues closed" });
    assert.deepEqual(await mk(d, { 21: "CLOSED", 22: "OPEN" })(9), { outcome: "invalid", detail: "issue closed: decomposed, sub-issues still open" }, "moving: not final");
    assert.deepEqual(await mk(d, {}, { decomposed: "no trail" })(9), { outcome: "invalid", detail: "issue closed: decomposed, sub-issues still open" }, "no trail: not final");
    assert.deepEqual(await mk([{ name: "workflow:invalid" }], {})(9), { outcome: "invalid", detail: "issue closed (not planned)", final: true }, "#4687 kept: dropped scope is final");
  });
});

describe("#4504: a resume settles lanes that ended while no dispatcher ran", () => {
  it("#4504: a resume settles a dead lane's result and requeues a dead lane without one before scheduling, while an earlier live lane still runs", async () => {
    const dir = tmpDir("batch-4504-");
    const batch = { resultFile: (n) => join(dir, `${n}.json`), logFile: (n) => join(dir, `${n}.log`) };
    writeFileSync(batch.resultFile(2), JSON.stringify({ terminalReason: "merged", pr: 102 }));
    const { adopt } = detachedLanes({ batch, laneArgs: () => [], script: "x", alive: (pid) => pid === 11, pollMs: 5 });
    let saved = { v: 1, order: [1, 2, 3, 4], deps: { 1: [], 2: [], 3: [], 4: [] }, lanes: {}, crossSeen: [], results: {},
      running: { 1: { startedAt: 1, pid: 11 }, 2: { startedAt: 1, pid: 22 }, 3: { startedAt: 1, pid: 33 } }, pending: [4],
      notBefore: {}, requeues: {}, deferrals: {}, engineErrors: {}, prefilter: {}, errorTimes: [], breaker: null };
    const store = { load: () => saved, save: (s) => { saved = s; }, log: () => {} };
    const launched = [];
    const done = orchestrate({ issues: [], parallel: 3, pollMs: 5, readBody: async () => "", store, adopt,
      runOne: async (n) => { launched.push(n); return { terminalReason: "merged", pr: 100 + n }; } });
    let rows;
    try {
      await until(() => launched.includes(3) && launched.includes(4) && saved.results?.["2"], 3000);
      assert.equal(saved.results["2"].outcome, "merged", "the dead lane's result is settled");
      assert.equal(saved.results["2"].pr, 102);
      assert.ok(saved.running["1"], "the live lane is still running");
      assert.equal(saved.running["2"], undefined, "the settled lane left running");
      assert.ok(!launched.includes(1) && !launched.includes(2), "neither adopted lane is relaunched");
    } finally {
      writeFileSync(batch.resultFile(1), JSON.stringify({ terminalReason: "merged", pr: 101 })); // the live lane ends
      rows = await done;
    }
    assert.deepEqual(rows.map((r) => [r.issue, r.outcome, r.pr]), [[1, "merged", 101], [2, "merged", 102], [3, "merged", 103], [4, "merged", 104]]);
    assert.deepEqual(launched.sort(), [3, 4], "the dead lane without a result is requeued and run once");
  });
});

describe("#5204: lanes interrupted by an upgrade are logged and requeued, never dropped", () => {
  const stateOf = (running, extra = {}) => ({ v: 1, order: Object.keys(running).map(Number), deps: Object.fromEntries(Object.keys(running).map((k) => [k, []])), lanes: {}, crossSeen: [], results: {},
    running, pending: [], notBefore: {}, requeues: {}, deferrals: {}, engineErrors: {}, prefilter: {}, errorTimes: [], breaker: null, ...extra });
  it("#5204: a resume after an upgrade logs an interrupted row and requeues a lane that ended without a result", async () => {
    let saved = stateOf({ 3: { startedAt: 1, pid: 33 }, 5: { startedAt: 1, remote: true }, 6: { startedAt: 1, pid: 66 }, 7: { startedAt: 1 } }, { engineVersion: "1.51.0" });
    const logged = [], updates = [], decisions = [], interrupted = [], adopted = [];
    const store = { load: () => saved, save: (s) => { saved = s; }, log: (r) => logged.push(r) };
    const adopt = async (n, rec) => { adopted.push(n); if (n === 6) throw new Error("ledger unreadable"); return null; };
    const launched = [];
    const rows = await orchestrate({ issues: [], parallel: 3, pollMs: 5, readBody: async () => "", store, adopt, version: "1.52.0",
      onUpdate: (r) => updates.push(r), decide: (d) => decisions.push(d),
      onInterrupted: async (n, detail) => { interrupted.push([n, detail.cause]); if (n === 3) throw new Error("gh down"); }, // errors are swallowed
      runOne: async (n) => { launched.push(n); return { terminalReason: "merged", pr: 100 + n }; } });
    assert.deepEqual(adopted.sort(), [3, 5, 6], "a handle-less remote record is still adopted (the ledger seam); a record with nothing to adopt is not");
    const ir = logged.filter((r) => r.code === "run.interrupted");
    assert.deepEqual(ir.map((r) => r.issue).sort(), [3, 5, 6, 7], "one interrupted row per requeued lane");
    for (const r of ir) {
      assert.equal(r.outcome, "deferred");
      assert.equal(r.pr, null); assert.equal(r.cost_usd, 0); assert.equal(r.minutes, 0);
      assert.match(r.detail, /^interrupted: upgrade v1\.51\.0→v1\.52\.0; .+; requeued$/);
    }
    assert.match(ir.find((r) => r.issue === 6).detail, /adopt failed: ledger unreadable/, "the adopt error is kept");
    assert.match(ir.find((r) => r.issue === 7).detail, /no adoptable pid or handle/);
    assert.match(ir.find((r) => r.issue === 3).detail, /ended without a result/);
    assert.deepEqual(updates.filter((r) => r.code === "run.interrupted").length, 4, "onUpdate sees the same rows");
    assert.deepEqual(decisions.filter((d) => d.what === "requeued (interrupted)").map((d) => d.issue).sort(), [3, 5, 6, 7]);
    assert.deepEqual(interrupted.map(([n]) => n).sort(), [3, 5, 6, 7]);
    assert.ok(interrupted.every(([, c]) => c === "upgrade v1.51.0→v1.52.0"));
    assert.deepEqual(launched.sort(), [3, 5, 6, 7], "each requeued lane runs once");
    assert.deepEqual(rows.map((r) => [r.issue, r.outcome]).sort((a, b) => a[0] - b[0]), [[3, "merged"], [5, "merged"], [6, "merged"], [7, "merged"]], "the interrupted row is not a result");
    assert.deepEqual(saved.deferrals, {}, "no deferral consumed");
    assert.deepEqual(saved.engineErrors, {}, "no engine-error consumed");
    assert.equal(saved.engineVersion, "1.52.0", "the running engine version is saved");
  });
  it("#5204: without a version change the cause is a dispatcher restart; a lane with a result is settled, not interrupted", async () => {
    let saved = stateOf({ 1: { startedAt: 1, pid: 11 }, 2: { startedAt: 1, pid: 22 } }, { engineVersion: "1.52.0" });
    const logged = [];
    const store = { load: () => saved, save: (s) => { saved = s; }, log: (r) => logged.push(r) };
    const adopt = async (n) => (n === 1 ? { terminalReason: "merged", pr: 101 } : null);
    const rows = await orchestrate({ issues: [], parallel: 2, pollMs: 5, readBody: async () => "", store, adopt, version: "1.52.0",
      runOne: async (n) => ({ terminalReason: "merged", pr: 100 + n }) });
    const ir = logged.filter((r) => r.code === "run.interrupted");
    assert.deepEqual(ir.map((r) => r.issue), [2]);
    assert.match(ir[0].detail, /^interrupted: dispatcher restart; the lane ended without a result; requeued$/);
    assert.deepEqual(rows.map((r) => [r.issue, r.outcome, r.pr]), [[1, "merged", 101], [2, "merged", 102]]);
  });
});

describe("#4528: a full sandbox pool (sandbox.capacity) is never capped", () => {
  it("sandbox.capacity is uncapped and honours retryInSeconds; other codes still cap at maxDeferrals", () => {
    assert.deepEqual(deferPolicy({ code: "sandbox.capacity" }, { now: 0, deferrals: 99 }), { delayMs: 60000, host: true });
    assert.deepEqual(deferPolicy({ code: "sandbox.capacity", retryInSeconds: 30 }, { now: 0, deferrals: 99, maxDeferrals: 3 }), { delayMs: 30000, host: true });
    assert.deepEqual(deferPolicy({ code: "sandbox.unreachable", retryInSeconds: 60 }, { now: 0, deferrals: 99, maxDeferrals: 3 }), { delayMs: 60000, host: true }); // #4788
    for (const code of ["merge.transient", "gh.unavailable", "cli.idle", "sandbox.start_failed"]) {
      assert.deepEqual(deferPolicy({ code, retryInSeconds: 60 }, { now: 0, deferrals: 3, maxDeferrals: 3 }), { capped: true }, code);
    }
  });

  it("with K above the pool size every issue eventually runs and none is skipped for capacity", async () => {
    const c = { t: 1_000_000 };
    const now = () => c.t;
    // Fake clock that advances after a macrotask, so running lanes progress while deferred ones wait.
    const sleep = async (ms) => { await new Promise((r) => setImmediate(r)); c.t += ms; };
    const POOL = 2;
    let inUse = 0;
    const capacityDefers = new Map();
    const rows = await orchestrate({ issues: [1, 2, 3, 4, 5, 6], parallel: 4, maxDeferrals: 3, now, sleep, readBody: async () => "",
      runOne: async (n) => {
        if (inUse >= POOL) {
          capacityDefers.set(n, (capacityDefers.get(n) ?? 0) + 1);
          return { terminalReason: "deferred", code: "sandbox.capacity", retryInSeconds: 60, detail: "sandbox launch: HTTP 503" };
        }
        inUse++;
        try { await new Promise((r) => setTimeout(r, 20)); } finally { inUse--; }
        return { terminalReason: "merged", pr: 100 + n };
      } });
    assert.deepEqual(rows.map((r) => [r.issue, r.outcome]).sort((a, b) => a[0] - b[0]), [1, 2, 3, 4, 5, 6].map((n) => [n, "merged"]));
    assert.ok(!rows.some((r) => /gave up/.test(r.detail ?? "")));
    assert.ok(Math.max(...capacityDefers.values()) > 3, "an issue was deferred for capacity more than maxDeferrals times");
  });
});

describe("#4784: usage-limit deferrals", () => {
  it("rate_limited is never capped and keeps its hold; a deferred row is requeuable", async () => {
    assert.deepEqual(deferPolicy({ code: "rate_limited", resetAtEpochMs: 5000 }, { now: 1000, deferrals: 99, maxDeferrals: 3 }), { delayMs: 4000, hold: true });
    const { now, sleep } = fakeClock();
    let runs = 0;
    const rows = await orchestrate({ issues: [1], readBody: async () => "", now, sleep, maxDeferrals: 3,
      runOne: async () => (++runs <= 6 ? { terminalReason: "deferred", code: "rate_limited", retryInSeconds: 600 } : { terminalReason: "merged", pr: 9 }) });
    assert.equal(runs, 7);
    assert.equal(rows[0].outcome, "merged");
    const b = openBatch(tmpDir("batch-requeue-deferred-"), "b1");
    b.writePlan({ argv: ["1"], repo: "o/r" });
    b.store.save({ order: [1], results: { 1: { outcome: "deferred" } } });
    assert.deepEqual(b.requeue([1]).requeued, [1]);
  });
  it("#4957: a blocker deferred on a usage limit past maxDeferrals keeps its dependents pending; the chain runs in order after the hold", async () => {
    const { c, now, sleep } = fakeClock();
    const bodies = { 1: "", 2: "Depends on #1", 3: "Depends on #2" };
    const starts = [];
    let limited = 0;
    const rows = await orchestrate({ issues: [1, 2, 3], parallel: 3, readBody: async (n) => bodies[n], now, sleep, maxDeferrals: 3,
      runOne: async (n) => {
        starts.push(n);
        if (n === 1 && limited++ < 5) return { terminalReason: "deferred", code: "rate_limited", resetAtEpochMs: c.t + 600_000, detail: "usage limit hit" };
        return { terminalReason: "merged" };
      } });
    assert.deepEqual(starts, [1, 1, 1, 1, 1, 1, 2, 3], "#2 and #3 never start before #1 merges");
    assert.deepEqual(rows.map((r) => [r.issue, r.outcome]), [[1, "merged"], [2, "merged"], [3, "merged"]]);
  });
  it("a requeuable deferred row: an issue that gave up after N deferrals (#4984)", async () => {
    const { now, sleep } = fakeClock();
    const rows = await orchestrate({ issues: [1], readBody: async () => "", now, sleep, maxDeferrals: 3,
      runOne: async () => ({ terminalReason: "deferred", code: "followup.unavailable", detail: "no tracking issue was returned for R2" }) });
    assert.match(rows[0].detail, /gave up after 3 deferrals/);
    const b = openBatch(tmpDir("batch-requeue-gaveup-"), "b1");
    b.writePlan({ argv: ["1"], repo: "o/r" });
    b.store.save({ order: [1], results: { 1: { outcome: rows[0].outcome, detail: rows[0].detail } } });
    assert.deepEqual(b.requeue([1]).requeued, [1]);
  });
});

describe("#4550: forgedock orchestrate --requeue", () => {
  const gate = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };
  it("a needs-human issue is requeued and relaunched; its skipped dependent returns to pending and runs after it merges; one row per issue", async () => {
    const bodies = { 1: "", 2: "Depends on #1", 3: "" };
    let entries = [];
    const started = [], g3 = gate(), log = [], decisions = [];
    const done = orchestrate({ issues: [1, 2, 3], parallel: 3, pollMs: 5, readBody: async (n) => bodies[n] ?? "", getRequeued: () => entries,
      decide: (d) => { decisions.push(d); }, onUpdate: (r) => log.push(r),
      runOne: async (n) => {
        started.push(n);
        if (n === 3) { await g3.p; return { terminalReason: "merged" }; }
        if (n === 1 && started.filter((x) => x === 1).length === 1) return { terminalReason: "needs-human", detail: "builder.blocked: product-decision" };
        return { terminalReason: "merged" };
      } });
    await until(() => log.some((r) => r.issue === 2 && ["skipped", "held"].includes(r.outcome)));
    entries = [{ issue: 1, reason: "decided in scope", by: "operator", at: "2026-10-24T00:00:00Z" }];
    await until(() => started.filter((x) => x === 2).length === 1, 3000);
    g3.open();
    const rows = await done;
    assert.deepEqual(started.filter((x) => x === 1).length, 2, "relaunched once");
    assert.deepEqual(rows.map((r) => [r.issue, r.outcome]), [[1, "merged"], [2, "merged"], [3, "merged"]]);
    assert.equal(rows[0].requeued.reason, "decided in scope");
    assert.equal(rows[0].requeued.prior[0].outcome, "needs-human");
    assert.deepEqual(formatOutcomeLists(rows), ["requeued: #1 (decided in scope)"]);
    assert.ok(decisions.some((d) => d.issue === 1 && /requeued/.test(d.what) && d.why === "decided in scope"));
    assert.ok(started.indexOf(2) > started.lastIndexOf(1) - 1 && started.filter((x) => x === 2).length === 1, "#2 ran once, after #1 was relaunched");
  });

  it("an entry is applied once; one for an issue that is not terminal changes nothing", async () => {
    const entries = [{ issue: 1, reason: "r", by: "operator", at: "t1" }];
    let runs = 0;
    const rows = await orchestrate({ issues: [1], parallel: 1, pollMs: 5, readBody: async () => "", getRequeued: () => entries,
      runOne: async () => { runs++; return { terminalReason: "merged" }; } });
    assert.equal(runs, 1);
    assert.equal(rows[0].requeued, undefined);
  });

  it("batch.requeue: terminal issues are recorded; unknown, merged and double requests are refused; --add still says already in batch", () => {
    const b = openBatch(tmpDir("batch-requeue-"), "b1");
    b.writePlan({ argv: ["1"], repo: "o/r" });
    b.store.save({ order: [1, 2, 3, 4], pending: [4], results: { 1: { outcome: "needs-human" }, 2: { outcome: "merged" }, 3: { outcome: "dependency-blocked" } } });
    const r = b.requeue([1, 2, 3, 4, 9, "x", 1], { reason: "why", by: "me" });
    assert.deepEqual(r.requeued, [1, 2, 3]); // #6633: a merged row is a reopened issue
    assert.deepEqual(r.refused.map((x) => [x.issue, x.reason]), [[4, "not terminal"], [9, "not in batch"], ["x", "not an integer"], [1, "already requeued"]]);
    assert.deepEqual(b.readRequeued().map((e) => [e.issue, e.reason, e.by]), [[1, "why", "me"], [2, "why", "me"], [3, "why", "me"]]);
    assert.equal(b.unrunRequeues().length, 3);
    assert.deepEqual(b.addIssues([1]).skipped, [{ issue: 1, reason: "already in batch" }]);
  });

  it("the CLI refuses a needs-human-labelled or closed issue and writes nothing; an open, cleared one is requeued (a finished batch's report is cleared)", async () => {
    const root = tmpDir("batch-requeue-cli-");
    const b = openBatch(root, "b1");
    b.writePlan({ argv: ["1"], repo: "o/r" });
    b.store.save({ order: [5, 6, 7], results: { 5: { outcome: "needs-human" }, 6: { outcome: "needs-human" }, 7: { outcome: "needs-human" } } });
    b.writeReport({ rows: [], report: "x" });
    const io = { gh: async (a) => JSON.stringify({ state: a[2] === "6" ? "CLOSED" : "OPEN", labels: a[2] === "7" ? [{ name: "needs-human" }] : [] }) };
    const bad = await quiet(() => orchestrateFromCli(["--requeue", "b1", "6", "7", "--reason", "r"], { batchRoot: root, io }));
    assert.deepEqual(bad.requeued, []);
    assert.deepEqual(bad.refused.map((x) => x.issue), [6, 7]);
    assert.match(bad.refused[1].reason, /needs-human/);
    assert.deepEqual(b.readRequeued(), []);
    assert.ok(b.readReport(), "nothing changed");
    const ok = await queued(quiet(() => orchestrateFromCli(["--requeue", "b1", "5", "--reason", "decided"], { batchRoot: root, io })));
    assert.deepEqual(ok.requeued, [5]);
    assert.equal(b.readRequeued()[0].reason, "decided");
    assert.equal(b.readReport(), null, "the finished batch is reopened for --resume");
  });

  it("#5000/#5314: --add/--requeue on a finished batch without a daemon queue the issue and fail loudly (nothing is scheduled)", async () => {
    const root = tmpDir("batch-add-finished-");
    const b = openBatch(root, "b1");
    b.writePlan({ argv: ["1"], repo: "o/r" });
    b.store.save({ order: [5], results: { 5: { outcome: "needs-human" } } });
    b.writeReport({ rows: [], report: "x" });
    const io = { gh: async () => JSON.stringify({ state: "OPEN", labels: [], body: "", author: { login: "a" } }) };
    const lines = [];
    const run = async (argv) => { const l = console.log; console.log = (x) => lines.push(String(x)); try { return await orchestrateFromCli(argv, { batchRoot: root, io }); } finally { console.log = l; } };
    await assert.rejects(run(["--add", "b1", "7"]), /NOTHING is scheduled.*--resume b1/);
    assert.deepEqual(b.readAdded(), [7], "the add itself is kept");
    assert.equal(b.readReport(), null, "a plain add reopens the finished batch for --resume");
    assert.ok(lines.some((l) => /NOT hosted.*--resume b1/.test(l)));
    b.writeReport({ rows: [], report: "x" });
    lines.length = 0;
    await assert.rejects(run(["--requeue", "b1", "5"]), /NOTHING is scheduled/);
    assert.equal(b.readReport(), null);
    assert.ok(lines.some((l) => /NOT hosted.*--resume b1/.test(l)));
  });
});

describe("#4540: remote admissions are capped to the provider's free capacity", () => {
  const run = async (capacity) => {
    const c = { t: 1_000_000 };
    const sleep = async (ms) => { await new Promise((r) => setImmediate(r)); c.t += ms; };
    let live = 0, peak = 0, bounced = 0;
    const POOL = 2;
    const rows = await orchestrate({ issues: [1, 2, 3, 4, 5], parallel: 5, now: () => c.t, sleep, pollMs: 1, readBody: async () => "",
      remote: { max: 5, isRemote: () => true, capacity: capacity(() => POOL - live) },
      runOne: async (n) => {
        if (live >= POOL) { bounced++; return { terminalReason: "deferred", code: "sandbox.capacity", retryInSeconds: 1, detail: "sandbox launch: HTTP 503" }; }
        live++; peak = Math.max(peak, live);
        try { await new Promise((r) => setTimeout(r, 10)); } finally { live--; }
        return { terminalReason: "merged", pr: 100 + n };
      } });
    return { rows, peak, bounced };
  };
  it("queues beyond the free slots inside the batch: no 503 bounce, every issue still runs", async () => {
    let at = 0;
    const { rows, bounced } = await run((free) => () => ({ free: free(), at: ++at })); // a fresh sample on every read
    assert.equal(bounced, 0);
    assert.deepEqual(rows.map((r) => r.outcome), ["merged", "merged", "merged", "merged", "merged"]);
  });
  it("unknown capacity (null) admits as before and the 503 deferral path is the backstop", async () => {
    const { rows, bounced } = await run(() => () => null);
    assert.ok(bounced > 0);
    assert.deepEqual(rows.map((r) => r.outcome).filter((o) => o !== "merged"), []);
  });
});

describe("#6204: a capacity-gated refusal is a wait, not a deferral row", () => {
  it("a sandbox.capacity bounce while the pool reports slots writes no deferred row and the issue still runs", async () => {
    const c = { t: 1_000_000 };
    const sleep = async (ms) => { await new Promise((r) => setImmediate(r)); c.t += ms; };
    const updates = [], events = [];
    let tries = 0, at = 0;
    const rows = await orchestrate({ issues: [1], parallel: 1, now: () => c.t, sleep, pollMs: 1, readBody: async () => "", onUpdate: (r) => updates.push(r),
      store: { log: (e) => events.push(e), save() {}, load: () => null },
      remote: { max: 1, isRemote: () => true, capacity: () => ({ free: 1, online: 1, at: ++at }) },
      runOne: async (n) => (++tries === 1 ? { terminalReason: "deferred", code: "sandbox.capacity", retryInSeconds: 60, detail: "sandbox launch: HTTP 503" } : { terminalReason: "merged", pr: 100 + n }) });
    assert.deepEqual(rows.map((r) => r.outcome), ["merged"]);
    assert.equal(updates.filter((r) => r.outcome === "deferred").length, 0, "no deferred row");
    assert.equal(events.filter((e) => e.event === "capacity.wait").length, 1, "one wait event");
    assert.equal(tries, 2);
  });
});

describe("#4547: opt-in local fallback in mode remote when no pool agent is online", () => {
  const run = async (remoteExtra, online) => {
    const c = { t: 1_000_000 };
    const sleep = async (ms) => { await new Promise((r) => setImmediate(r)); c.t += ms; };
    const where = new Map();
    let remoteTries = 0;
    const rows = await orchestrate({ issues: [1, 2, 3], parallel: 3, now: () => c.t, sleep, pollMs: 1, readBody: async () => "",
      remote: { max: 3, isRemote: () => true, capacity: () => (online === null ? null : { free: null, online, at: 1 }), ...remoteExtra },
      runOne: async (n, _ln, ctx = {}) => {
        where.set(n, ctx.placement?.where ?? "remote");
        if (ctx.placement?.where !== "local") { remoteTries++; if (online === 0) return { terminalReason: "deferred", code: "sandbox.capacity", retryInSeconds: 1, detail: "HTTP 503" }; }
        return { terminalReason: "merged", pr: 100 + n };
      } });
    return { rows, where, remoteTries };
  };
  it("every agent offline: the batch completes on the host", async () => {
    const { rows, where, remoteTries } = await run({ offlineFallback: true }, 0);
    assert.deepEqual(rows.map((r) => r.outcome), ["merged", "merged", "merged"]);
    assert.ok([...where.values()].every((w) => w === "local"));
    assert.equal(remoteTries, 0);
  });
  it("an agent online, or liveness unknown, stays remote", async () => {
    for (const online of [1, null]) {
      const { where } = await run({ offlineFallback: true }, online);
      assert.ok([...where.values()].every((w) => w === "remote"), String(online));
    }
  });
});

describe("#5112: late dependents of a decomposed issue, edge re-read on --requeue, capacity fallback_local", () => {
  const gate = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };
  it("#5112 an issue added after its dependency decomposed waits on the sub-issues, not skipped", async () => {
    const bodies = { 1: "", 3: "Depends on #1", 5: "Depends on #1", 6: "", 11: "", 12: "" };
    let added = [];
    const started = [], finished = [], log = [], g = gate();
    const done = orchestrate({ issues: [1, 3], parallel: 4, pollMs: 5, readBody: async (n) => bodies[n] ?? "", getAdded: () => added, onUpdate: (r) => log.push(r),
      runOne: async (n) => {
        started.push(n);
        if (n === 1) return { terminalReason: "decomposed", subissues: [11, 12] };
        if (n === 11 || n === 12) await g.p;
        finished.push(n);
        return { terminalReason: "merged", pr: 100 + n };
      } });
    await until(() => started.includes(11) && started.includes(12));
    added = [5];
    await until(() => log.some((r) => r.outcome === "added" && /#5/.test(r.detail ?? "")));
    added = [5, 6]; // an unrelated later --add re-reads the pending bodies: #3's edge to #1 must stay resolved
    await until(() => log.some((r) => r.outcome === "added" && /#6/.test(r.detail ?? "")));
    g.open();
    const rows = await done;
    const out = Object.fromEntries(rows.map((r) => [r.issue, r.outcome]));
    assert.equal(out[5], "merged", JSON.stringify(rows.find((r) => r.issue === 5)));
    assert.equal(out[3], "merged", JSON.stringify(rows.find((r) => r.issue === 3)));
    for (const n of [3, 5]) assert.ok(finished.indexOf(n) > finished.indexOf(11) && finished.indexOf(n) > finished.indexOf(12), `#${n} ran after the sub-issues`);
  });

  it("#5112 --requeue re-reads the edited Depends on edges", async () => {
    const bodies = { 1: "", 2: "Depends on #1", 3: "" };
    let entries = [];
    const started = [], log = [], decisions = [], g3 = gate();
    const done = orchestrate({ issues: [1, 2, 3], parallel: 3, pollMs: 5, readBody: async (n) => bodies[n] ?? "", getRequeued: () => entries,
      decide: (d) => { decisions.push(d); }, onUpdate: (r) => log.push(r),
      runOne: async (n) => {
        started.push(n);
        if (n === 3) { await g3.p; return { terminalReason: "merged" }; }
        return n === 1 ? { terminalReason: "needs-human", detail: "builder.blocked: product-decision" } : { terminalReason: "merged" };
      } });
    await until(() => log.some((r) => r.issue === 2 && ["skipped", "held"].includes(r.outcome)));
    bodies[2] = ""; // the operator dropped the wrong edge
    entries = [{ issue: 2, reason: "edge dropped", by: "operator", at: "2026-11-05T00:00:00Z" }];
    await until(() => started.includes(2), 3000);
    g3.open();
    const rows = await done;
    assert.deepEqual(rows.map((r) => [r.issue, r.outcome]), [[1, "needs-human"], [2, "merged"], [3, "merged"]]);
    assert.ok(decisions.some((d) => d.issue === 2 && /edges re-read: #2 -> none/.test(d.what)));
  });

  it("#5112 --requeue of a dependent skipped behind a decomposed issue waits on its sub-issues", async () => {
    const saved = { v: 1, order: [1, 2, 11], deps: { 1: [], 2: [1], 11: [] }, pending: [11],
      results: { 1: { issue: 1, outcome: "decomposed", subissues: [11] }, 2: { issue: 2, outcome: "skipped", detail: "dependency #1 ended decomposed" } } };
    let entries = [];
    const finished = [], g = gate();
    const done = orchestrate({ issues: [], parallel: 2, pollMs: 5, readBody: async (n) => (n === 2 ? "Depends on #1" : ""), getRequeued: () => entries,
      store: { load: () => saved, save: () => {} },
      runOne: async (n) => { if (n === 11) await g.p; finished.push(n); return { terminalReason: "merged" }; } });
    entries = [{ issue: 2, reason: "parent decomposed", by: "operator", at: "2026-11-05T00:00:00Z" }];
    await new Promise((r) => setTimeout(r, 50));
    g.open();
    const rows = await done;
    assert.equal(rows.find((r) => r.issue === 2)?.outcome, "merged");
    assert.deepEqual(finished, [11, 2]);
  });

  const runCap = async (remoteExtra) => {
    const c = { t: 1_000_000 };
    const sleep = async (ms) => { await new Promise((r) => setImmediate(r)); c.t += ms; };
    const where = [], decisions = [];
    let remoteTries = 0;
    const rows = await orchestrate({ issues: [1], parallel: 1, now: () => c.t, sleep, pollMs: 1, readBody: async () => "", decide: (d) => decisions.push(d),
      remote: { max: 1, isRemote: () => true, capacity: () => ({ free: null, online: 1, at: 1 }), ...remoteExtra },
      runOne: async (n, _ln, ctx = {}) => {
        where.push(ctx.placement ?? { where: "remote" });
        if (ctx.placement?.where === "local") return { terminalReason: "merged", pr: 101 };
        remoteTries++;
        return remoteTries >= 5 ? { terminalReason: "merged", pr: 101 } : { terminalReason: "deferred", code: "sandbox.capacity", retryInSeconds: 1, detail: "HTTP 503 capacity" };
      } });
    return { rows, where, remoteTries, decisions };
  };
  it("#5112 fallback_local runs a lane locally after N sandbox.capacity deferrals when the host has headroom", async () => {
    const { rows, where, remoteTries, decisions } = await runCap({ offlineFallback: true, capacityFallbackAfter: 2, headroom: () => ({ ok: true, detail: "" }) });
    assert.equal(rows[0].outcome, "merged");
    assert.equal(remoteTries, 2);
    assert.equal(where.at(-1).where, "local");
    assert.match(where.at(-1).reason, /pool at capacity after 2 deferrals/);
    assert.equal(decisions.filter((d) => d.issue === 1 && /capacity/.test(d.what)).length, 1);
  });
  it("#5112 a busy host (headroom not ok, or a throwing probe) or fallback_local off keeps the lane remote", async () => {
    for (const extra of [{ offlineFallback: true, capacityFallbackAfter: 2, headroom: () => ({ ok: false, detail: "mem" }) },
      { offlineFallback: true, capacityFallbackAfter: 2, headroom: () => { throw new Error("probe"); } }, { capacityFallbackAfter: 2 }]) {
      const { where, remoteTries } = await runCap(extra);
      assert.equal(remoteTries, 5);
      assert.ok(where.every((w) => w.where !== "local"));
    }
  });
  it("#5112 without capacityFallbackAfter the default CAPACITY_FALLBACK_AFTER applies", async () => {
    const { remoteTries, where } = await runCap({ offlineFallback: true });
    assert.equal(remoteTries, CAPACITY_FALLBACK_AFTER);
    assert.equal(where.at(-1).where, "local");
  });
});

describe("#4788: a pool offline for longer than N minutes is reported once", () => {
  const run = async (onlineAt) => {
    const c = { t: 1_000_000 };
    const sleep = async (ms) => { await new Promise((r) => setImmediate(r)); c.t += ms; };
    const events = [];
    let tries = 0;
    await orchestrate({ issues: [1], parallel: 1, now: () => c.t, sleep, pollMs: 1, readBody: async () => "", onUpdate: (row) => events.push(row),
      remote: { max: 1, isRemote: () => true, poolOfflineMin: 1, capacity: () => ({ free: null, online: onlineAt(c.t), at: 1 }) },
      runOne: async () => { tries++; if (tries < 80) { c.t += 5000; return { terminalReason: "deferred", code: "sandbox.unreachable", retryInSeconds: 1, detail: "HTTP 502" }; } return { terminalReason: "merged", pr: 1 }; } });
    return { events, tries };
  };
  it("zero live agents past the limit: one pool-offline event; unreachable never gives up", async () => {
    const { events, tries } = await run(() => 0);
    assert.equal(events.filter((e) => e.outcome === "pool-offline").length, 1);
    assert.equal(tries, 80);
    assert.equal(events.some((e) => /gave up/.test(e.detail ?? "")), false);
  });
  it("an agent online: no event", async () => {
    const { events } = await run(() => 1);
    assert.equal(events.some((e) => e.outcome === "pool-offline"), false);
  });
});

describe("#4592: forgedock orchestrate --hold / --release", () => {
  it("the hold file: holdIssues / readHeld / releaseIssues merge sorted unique positive integers; invalid content reads as []", () => {
    const b = openBatch(tmpDir("batch-hold-"), "b1");
    b.writePlan({ argv: ["1"], repo: "o/r" });
    assert.deepEqual(b.readHeld(), []);
    assert.deepEqual(b.holdIssues([5, "#3", "x", 0, 5, "7"]), [3, 5, 7]);
    assert.deepEqual(b.holdIssues([3, 9]), [9], "already held is not newly held");
    assert.deepEqual(b.readHeld(), [3, 5, 7, 9]);
    assert.deepEqual(b.releaseIssues([5, 4, "#9"]), [5, 9]);
    assert.deepEqual(b.readHeld(), [3, 7]);
    writeFileSync(join(b.dir, "hold"), "not json");
    assert.deepEqual(b.readHeld(), []);
  });

  it("a held issue is never admitted; the rest run, the batch ends with it held, and a release (resume) runs it", async () => {
    let saved = null, held = [2];
    const store = { load: () => saved, save: (s) => { saved = s; }, log: () => {} };
    const started = [], log = [];
    const run = (issues) => orchestrate({ issues, parallel: 2, pollMs: 5, readBody: async () => "", store, getHeld: () => held, onUpdate: (r) => log.push(r),
      runOne: async (n) => { started.push(n); return { terminalReason: "merged" }; } });
    const rows = await run([1, 2, 3]);
    assert.deepEqual(started.sort(), [1, 3], "#2 is not admitted");
    assert.deepEqual(rows.map((r) => [r.issue, r.outcome]), [[1, "merged"], [2, "held"], [3, "merged"]]);
    assert.equal(rows[1].detail, "held by operator");
    assert.equal(log.filter((r) => r.outcome === "hold").length, 1, "one row when the set changes");
    held = [];
    const resumed = await run([]);
    assert.deepEqual(resumed.map((r) => [r.issue, r.outcome]), [[1, "merged"], [2, "merged"], [3, "merged"]]);
    assert.deepEqual(started.sort(), [1, 2, 3]);
  });

  it("a release while another lane runs admits the held issue in the same batch", async () => {
    let saved = null, held = [2], free;
    const gate = new Promise((r) => { free = r; });
    const store = { load: () => saved, save: (s) => { saved = s; }, log: () => {} };
    const started = [];
    const done = orchestrate({ issues: [1, 2], parallel: 2, pollMs: 5, readBody: async () => "", store, getHeld: () => held,
      runOne: async (n) => { started.push(n); if (n === 1) await gate; return { terminalReason: "merged" }; } });
    await until(() => started.includes(1));
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(started, [1]);
    held = [];
    await until(() => started.includes(2));
    free();
    assert.deepEqual((await done).map((r) => [r.issue, r.outcome]), [[1, "merged"], [2, "merged"]]);
  });

  it("a hold placed while a lane runs skips its recovery lane", async () => {
    let held = [], free, saved = null;
    const gate = new Promise((r) => { free = r; });
    const store = { load: () => saved, save: (s) => { saved = s; }, log: () => {} };
    const started = [], log = [];
    const done = orchestrate({ issues: [1], parallel: 1, pollMs: 5, readBody: async () => "", store, getHeld: () => held, recovery: { maxAttempts: 1 },
      onUpdate: (r) => log.push(r), decide: () => {},
      runOne: async (n) => { started.push(n); await gate; return { terminalReason: "needs-human", code: "conformance.omission", detail: "omitted" }; } });
    await until(() => started.includes(1));
    held = [1];
    free();
    const rows = await done;
    assert.deepEqual(started, [1], "no recovery lane launched");
    assert.equal(rows[0].outcome, "needs-human");
    assert.ok(!log.some((r) => r.outcome === "recovering"), "no recovering row");
  });

  it("a hold placed while a lane runs is reported held after launch", async () => {
    let held = [], free;
    const gate = new Promise((r) => { free = r; });
    const store = { load: () => null, save: () => {}, log: () => {} };
    const started = [], log = [];
    const done = orchestrate({ issues: [1, 2], parallel: 2, pollMs: 5, readBody: async () => "", store, getHeld: () => held, onUpdate: (r) => log.push(r),
      runOne: async (n) => { started.push(n); if (n === 1) await gate; return { terminalReason: "merged" }; } });
    await until(() => started.includes(1));
    await until(() => started.includes(2));
    held = [1];
    await until(() => log.some((r) => /held after launch: lane still running/.test(r.detail ?? "")));
    free();
    await done;
  });

  it("a second hold names the already held issues", async () => {
    const root = tmpDir("batch-hold-twice-");
    const b = openBatch(root, "b1");
    b.writePlan({ argv: [], repo: "o/r" });
    b.store.save({ order: [1, 2] });
    const io = { gh: async () => JSON.stringify({ state: "OPEN" }) };
    await quiet(() => orchestrateFromCli(["--hold", "b1", "1"], { batchRoot: root, io }));
    const lines = []; const l = console.log; console.log = (x) => lines.push(String(x));
    try { await orchestrateFromCli(["--hold", "b1", "1"], { batchRoot: root, io }); } finally { console.log = l; }
    assert.ok(lines.some((x) => /already held #1/.test(x)), lines.join("\n"));
    assert.ok(!lines.some((x) => /held \(none\)/.test(x)));
  });

  it("#5988: --hold on more than 10 issues needs an explicit --ttl and prints the resume plan; --ttl is parsed like --for", async () => {
    const root = tmpDir("batch-hold-ttl-");
    const b = openBatch(root, "b1");
    const many = Array.from({ length: 12 }, (_, i) => i + 1);
    b.writePlan({ argv: [], repo: "o/r" });
    b.store.save({ order: many });
    const io = { gh: async () => JSON.stringify({ state: "OPEN" }) };
    await assert.rejects(orchestrateFromCli(["--hold", "b1", ...many.map(String)], { batchRoot: root, io }), /requires an explicit --ttl/);
    assert.deepEqual(b.readHeld(), []);
    const lines = []; const l = console.log; console.log = (x) => lines.push(String(x));
    let res; try { res = await orchestrateFromCli(["--hold", "b1", ...many.map(String), "--ttl", "4h"], { batchRoot: root, io }); } finally { console.log = l; }
    assert.equal(res.changed.length, 12);
    assert.ok(lines.some((x) => /resume plan: 12 issues held for 4h; an alert posts 30 min before expiry/.test(x)), lines.join("\n"));
    assert.ok(Object.values(b.readHoldInfo()).every((h) => Number.isFinite(Date.parse(h.expiresAt))), "the ttl set an expiry");
  });

  it("through the CLI: --hold / --release write the hold file (usage and unknown batch reject); --resume <id> N releases N", async () => {
    const root = tmpDir("batch-hold-cli-");
    const b = openBatch(root, "b1");
    b.writePlan({ argv: [], repo: "o/r" });
    b.store.save({ order: [1, 2] });
    const io = { gh: async () => JSON.stringify({ state: "OPEN" }) };
    let res = await quiet(() => orchestrateFromCli(["--hold", "b1", "1", "2"], { batchRoot: root, io }));
    assert.deepEqual(res.changed, [1, 2]);
    res = await quiet(() => orchestrateFromCli(["--release", "b1", "1"], { batchRoot: root, io }));
    assert.deepEqual(res.changed, [1]);
    assert.deepEqual(b.readHeld(), [2]);
    await assert.rejects(orchestrateFromCli(["--hold", "b1"], { batchRoot: root, io }), /usage/);
    await assert.rejects(orchestrateFromCli(["--hold", "nope", "1"], { batchRoot: root, io }), /no batch nope/);
    // A resume naming a held issue re-admits it (the plan has no issues, so the resume stops with the usage error after that step).
    await assert.rejects(quiet(() => orchestrateFromCli(["--resume", "b1", "2"], { batchRoot: root, io })), /usage/);
    assert.deepEqual(b.readHeld(), []);
    assert.deepEqual(b.readAdded(), [], "an issue already in the batch is not added again");
  });
});

describe("#4751: batch state is private", () => {
  it("batch state files are private", { skip: POSIX_ONLY }, () => {
    const root = tmpDir("batch-private");
    const old = process.umask(0o022);
    try {
      mkdirSync(join(root, "b1"), { mode: 0o755 });
      const b = openBatch(root, "b1");
      b.writePlan({ argv: ["1"], env: { TOKEN: "s3cret" } });
      b.store.save({ v: 1 });
      b.store.log({ ev: "x" });
      const mode = (p) => statSync(p).mode & 0o777;
      assert.equal(mode(b.dir), 0o700);
      assert.equal(mode(join(b.dir, "plan.json")), 0o600);
      assert.equal(mode(join(b.dir, "state.json")), 0o600);
      assert.equal(mode(join(b.dir, "log.jsonl")), 0o600);
      writeAtomic(join(root, "plain.json"), "{}");
      assert.equal(mode(join(root, "plain.json")), 0o644);
    } finally { process.umask(old); }
  });
});

describe("batch plan secrets (#4787)", () => {
  it("writePlan never writes secret env values and keeps the plan 0600", { skip: POSIX_ONLY }, () => {
    const b = openBatch(join(tmpDir("batch-sec-"), "batches"), "b20260101-000000-1");
    b.writePlan({ v: 1, env: { PATH: "/bin", COMPUTESHARE_TOKEN: "tok-123", AWS_ACCESS_KEY: "k-456" } });
    const raw = readFileSync(join(b.dir, "plan.json"), "utf8");
    assert.ok(!raw.includes("tok-123") && !raw.includes("k-456"));
    assert.deepEqual(b.readPlan().env, { PATH: "/bin" });
    assert.deepEqual(b.readPlan().envSecrets, ["AWS_ACCESS_KEY", "COMPUTESHARE_TOKEN"]);
    assert.equal(statSync(join(b.dir, "plan.json")).mode & 0o777, 0o600);
  });
  it("scrubPlan rewrites a pre-fix 0644 plan and is a no-op otherwise", { skip: POSIX_ONLY }, () => {
    const b = openBatch(join(tmpDir("batch-sec-"), "batches"), "b20260101-000000-2");
    mkdirSync(b.dir, { recursive: true });
    writeFileSync(join(b.dir, "plan.json"), JSON.stringify({ v: 1, env: { PATH: "/bin", COMPUTESHARE_TOKEN: "tok-123" } }), { mode: 0o644 });
    assert.deepEqual(b.scrubPlan(), ["COMPUTESHARE_TOKEN"]);
    assert.ok(!readFileSync(join(b.dir, "plan.json"), "utf8").includes("tok-123"));
    assert.equal(statSync(join(b.dir, "plan.json")).mode & 0o777, 0o600);
    assert.deepEqual(b.scrubPlan(), []);
  });

  it("setup reads run with bounded concurrency, keep order and deps, and write an early setup state (#4963)", async () => {
    const saves = []; let live = 0, peak = 0;
    const bodies = { 1: "Blocked by #2", 2: "", 3: "Depends on #1", 4: "", 5: "" };
    const store = { load: () => null, save: (s) => saves.push(JSON.parse(JSON.stringify(s))) };
    await orchestrate({ issues: [1, 2, 3, 4, 5], parallel: 1, store, setupConcurrency: 2, trusted: () => true,
      readBody: async (n) => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 15 - n * 2)); live--; return bodies[n]; },
      runOne: async () => ({ terminalReason: "merged" }), now: () => Date.now(), sleep: async () => {}, pollMs: 1 });
    assert.equal(peak, 2);
    const setupSaves = saves.filter((s) => s.phase === "setup");
    assert.deepEqual(setupSaves[0].setup, { read: 0, total: 5 });
    assert.equal(setupSaves.at(-1).setup.read, 5);
    assert.deepEqual(setupSaves[0].order, [1, 2, 3, 4, 5]);
    const last = saves.at(-1);
    assert.equal(last.phase, undefined);
    assert.deepEqual(last.deps, { 1: [2], 2: [], 3: [1], 4: [], 5: [] });
  });

  it("a setup save never records an issue as read before its lane is resolved (#4963 resume safety)", async () => {
    const saves = [];
    const store = { load: () => null, save: (s) => saves.push(JSON.parse(JSON.stringify(s))) };
    await orchestrate({ issues: [1, 2, 3, 4], parallel: 1, store, setupConcurrency: 4, trusted: () => true,
      readBody: async () => "",
      resolveLane: async (n) => { await new Promise((r) => setTimeout(r, 5 + n * 10)); return { ok: true, lane: "staging" }; },
      runOne: async () => ({ terminalReason: "merged" }), now: () => Date.now(), sleep: async () => {}, pollMs: 1 });
    for (const s of saves.filter((x) => x.phase === "setup")) for (const n of Object.keys(s.deps ?? {})) assert.ok(s.lanes?.[n], `setup save lists #${n} in deps without its lane`);
  });

  it("5 issues with slow gh/git calls reach their first admitted lane in a fraction of the serial setup time (#4963)", async () => {
    const LAT = 30; // ms per gh/git call, standing in for a loaded host
    const wait = () => new Promise((r) => setTimeout(r, LAT));
    const firstLane = async (setupConcurrency, cache) => {
      const io = { gh: async (a) => { await wait(); return a[0] === "repo" ? "main\n" : JSON.stringify({ milestone: null }); }, git: async () => { await wait(); return "abc\trefs/heads/staging\n"; } };
      const t0 = Date.now(); let first = null;
      await orchestrate({ issues: [1, 2, 3, 4, 5], parallel: 5, setupConcurrency, trusted: () => true, now: () => Date.now(), sleep: async () => {}, pollMs: 1,
        readBody: async () => { await wait(); return ""; },
        resolveLane: (n) => resolveLane({ issue: n, repo: "o/r", io, cwd: "/r", ...(cache ? { cache: makeLaneCache(), milestone: null } : {}) }),
        runOne: async () => { first ??= Date.now() - t0; return { terminalReason: "merged" }; } });
      return first;
    };
    const serial = await firstLane(1, false), fast = await firstLane(6, true);
    // Serial: 5 issues x 4 calls x LAT = 600 ms; bounded + shared lookups: about 3 rounds = 90 ms. The 2-minute target is a 5x cut or better here.
    assert.ok(fast < serial / 3, `fast ${fast} ms vs serial ${serial} ms`);
    assert.ok(fast < 10 * LAT, `first lane after ${fast} ms`);
  });
});

describe("#5138: live max_remote and placement of a running batch", () => {
  const tick = () => new Promise((r) => setTimeout(r, 1));
  it("live max_remote raised from 1 to 2 admits a waiting remote lane while the first still runs", async () => {
    let m = 1, open;
    const gate = new Promise((r) => { open = r; });
    const live = new Set(), seen = [];
    const done = orchestrate({ issues: [1, 2], parallel: 2, pollMs: 1, readBody: async () => "", sleep: tick,
      remote: { get max() { return m; }, isRemote: () => true, capacity: () => null },
      runOne: async (n, _ln, ctx = {}) => { live.add(n); seen.push([n, ctx.placement?.where, [...live].sort()]); if (n === 1) await gate; live.delete(n); return { terminalReason: "merged", pr: 100 + n }; } });
    await until(() => live.has(1));
    for (let i = 0; i < 20; i++) await tick();
    assert.ok(!seen.some(([n]) => n === 2), "#2 waits: max_remote 1 is taken by #1");
    m = 2;
    await until(() => seen.some(([n]) => n === 2));
    assert.deepEqual(seen.find(([n]) => n === 2), [2, "remote", [1, 2]]);
    open();
    const rows = await done;
    assert.deepEqual(rows.map((r) => r.outcome), ["merged", "merged"]);
  });
  it("live max_remote raised from 0 to 1 admits a waiting remote lane (nothing running)", async () => {
    let m = 0;
    const seen = [];
    const done = orchestrate({ issues: [1], parallel: 2, pollMs: 1, readBody: async () => "", sleep: tick,
      remote: { get max() { return m; }, isRemote: () => true, capacity: () => null },
      runOne: async (n, _ln, ctx = {}) => { seen.push([n, ctx.placement?.where]); return { terminalReason: "merged", pr: 100 + n }; } });
    for (let i = 0; i < 20; i++) await tick();
    assert.deepEqual(seen, [], "#1 waits under max_remote 0");
    m = 1;
    const rows = await done;
    assert.deepEqual(seen, [[1, "remote"]]);
    assert.deepEqual(rows.map((r) => r.outcome), ["merged"]);
  });
  it("live max_remote lowered from 2 to 1 stops no running lane and holds new remote admissions", async () => {
    let m = 2;
    const live = new Set(), gates = new Map(), seen = [];
    const gate = (n) => { let open; const p = new Promise((r) => { open = r; }); gates.set(n, open); return p; };
    const done = orchestrate({ issues: [1, 2, 3], parallel: 3, pollMs: 1, readBody: async () => "", sleep: tick,
      remote: { get max() { return m; }, isRemote: () => true, capacity: () => null },
      runOne: async (n) => { live.add(n); seen.push([n, [...live].sort()]); if (n !== 3) await gate(n); live.delete(n); return { terminalReason: "merged", pr: 100 + n }; } });
    await until(() => live.size === 2);
    m = 1;
    gates.get(1)();
    for (let i = 0; i < 20; i++) await tick();
    assert.ok(!seen.some(([n]) => n === 3), "#3 waits while #2 holds the one remote slot");
    assert.ok(live.has(2), "#2 keeps running");
    gates.get(2)();
    const rows = await done;
    assert.deepEqual(rows.map((r) => r.outcome), ["merged", "merged", "merged"]);
    assert.deepEqual(seen.find(([n]) => n === 3)[1], [3]);
  });
  const liveDrain = (state) => liveRemote({ isRemote: () => true, capacity: () => null }, { exec: { mode: "remote", maxRemote: 2 }, readOverride: () => ({ maxRemote: state.m }), place: (e) => placeLane({ exec: e }) });
  it("#5933 remote batch at max_remote 0 holds lanes pending", async () => {
    const st = { m: 0 }, seen = [];
    const done = orchestrate({ issues: [1], parallel: 2, pollMs: 1, readBody: async () => "", sleep: tick, remote: liveDrain(st),
      runOne: async (n, _ln, ctx = {}) => { seen.push([n, ctx.placement?.where]); return { terminalReason: "merged", pr: 100 + n }; } });
    for (let i = 0; i < 20; i++) await tick();
    assert.deepEqual(seen, [], "nothing runs, locally or remotely, at max_remote 0");
    st.m = 1;
    await done;
    assert.deepEqual(seen, [[1, "remote"]]);
  });
  it("#5933 lowering max_remote to 0 leaves a running lane running", async () => {
    const st = { m: 2 }, seen = [];
    let open, running = false;
    const gate = new Promise((r) => { open = r; });
    const done = orchestrate({ issues: [1, 2], parallel: 2, pollMs: 1, readBody: async () => "", sleep: tick, remote: liveDrain(st),
      runOne: async (n, _ln, ctx = {}) => { seen.push([n, ctx.placement?.where]); if (n === 1) { running = true; await gate; } return { terminalReason: "merged", pr: 100 + n }; } });
    await until(() => running);
    st.m = 0;
    for (let i = 0; i < 20; i++) await tick();
    assert.ok(!seen.some(([n, w]) => w === "local"), "no lane lands on the host");
    open();
    await new Promise((r) => setTimeout(r, 5));
    st.m = 2;
    const rows = await done;
    assert.deepEqual(rows.map((r) => r.outcome), ["merged", "merged"]);
  });
  it("#5933 --set-max-remote 0 prints drain semantics", async () => {
    const root = tmpDir("batch-drain-");
    const b = openBatch(root, "b1");
    b.writePlan({ argv: ["1"] });
    const lines = [], l = console.log;
    console.log = (...x) => { lines.push(x.join(" ")); };
    try { await orchestrateFromCli(["--set-max-remote", "b1", "0"], { batchRoot: root }); } finally { console.log = l; }
    assert.match(lines.join("\n"), /remote starts paused; nothing runs locally/);
  });
  it("--set-max-remote / --set-placement write the batch's execution file; bad values and provider-less remote refused", async () => {
    const root = tmpDir("batch-live-exec-");
    const b = openBatch(root, "b1");
    b.writePlan({ argv: ["1"] });
    await quiet(() => orchestrateFromCli(["--set-max-remote", "b1", "3"], { batchRoot: root }));
    assert.deepEqual(b.readExecution(), { maxRemote: 3 });
    await quiet(() => orchestrateFromCli(["--set-placement", "b1", "local"], { batchRoot: root }));
    assert.deepEqual(b.readExecution(), { maxRemote: 3, mode: "local" });
    await assert.rejects(orchestrateFromCli(["--set-placement", "b1", "hybrid"], { batchRoot: root }), /no remote provider/);
    await assert.rejects(orchestrateFromCli(["--set-max-remote", "b1", "-1"], { batchRoot: root }), /non-negative integer/);
    await assert.rejects(orchestrateFromCli(["--set-placement", "b1", "cloud"], { batchRoot: root }), /placement must be one of/);
    await assert.rejects(orchestrateFromCli(["--set-max-remote", "nope", "1"], { batchRoot: root }), /no batch nope/);
    b.setExecution({ provider: true });
    await quiet(() => orchestrateFromCli(["--set-placement", "b1", "hybrid"], { batchRoot: root }));
    assert.equal(b.readExecution().mode, "hybrid");
  });
});

describe("#5161 transient engine-error retries", () => {
  const CURL_502 = 'claude CLI exited with status 1. Output: curl: (22) The requested URL returned error: 502 {"duration_api_ms":0}';
  // Launch times per issue under the fake clock.
  const launches = () => { const at = new Map(); return { at, note: (n, t) => at.set(n, [...(at.get(n) ?? []), t]) }; };
  const gaps = (ts) => ts.slice(1).map((t, i) => t - ts[i]);

  it("#5161 the classifier: curl 502, HTTP/1.1 5xx, Bad Gateway, Service Unavailable, overloaded and resets are transient; code failures are not", () => {
    for (const d of [CURL_502, "HTTP/1.1 503 Service Unavailable", "HTTP/2 504", "502 Bad Gateway", "Service Unavailable", "API overloaded", "read ECONNRESET", "sandbox launch: fetch failed"])
      assert.equal(isTransientEngineError(d), true, d);
    for (const d of ["boom", "TypeError: x is undefined", "", null, undefined]) assert.equal(isTransientEngineError(d), false, String(d));
    assert.deepEqual([1, 2, 3, 4, 5].map(transientRetryDelayMs), [30_000, 120_000, 480_000, 900_000, 900_000]);
    assert.equal(DEFAULT_TRANSIENT_RETRIES, 4);
  });

  it("#5161 a curl 502 engine-error is retried with growing backoff and merges, not ended after one immediate relaunch", async () => {
    const { c, now, sleep } = fakeClock();
    const l = launches(), updates = [];
    let tries = 0;
    const rows = await orchestrate({ issues: [1], readBody: async () => "", now, sleep, onUpdate: (r) => updates.push(r),
      runOne: async (n) => { l.note(n, c.t); if (++tries <= 3) throw new Error(CURL_502); return { terminalReason: "merged", pr: 7 }; } });
    assert.equal(rows[0].outcome, "merged");
    const g = gaps(l.at.get(1));
    assert.equal(g.length, 3);
    assert.ok(g[0] >= 30_000 && g[1] >= 120_000 && g[2] >= 480_000, `gaps ${g}`);
    assert.ok(!updates.some((u) => /relaunching once/.test(u.detail ?? "")));
  });

  it("#5161 an always-502 issue is retried up to transientRetries with growing delays, then ends engine-error; one decided row per retry", async () => {
    const { c, now, sleep } = fakeClock();
    const l = launches(), decisions = [];
    const [row] = await orchestrate({ issues: [1], readBody: async () => "", now, sleep, transientRetries: 2, decide: (d) => decisions.push(d),
      runOne: async (n) => { l.note(n, c.t); throw new Error(CURL_502); } });
    assert.equal(row.outcome, "engine-error");
    assert.match(row.detail, /gave up after 2 transient retries/);
    const g = gaps(l.at.get(1));
    assert.equal(g.length, 2);
    assert.ok(g[0] > 0 && g[1] > g[0], `gaps ${g}`);
    assert.equal(decisions.length, 2);
    assert.ok(decisions.every((d) => d.issue === 1 && /^transient: /.test(d.why) && /retry after transient engine-error \(\d\/2\)/.test(d.what)));
  });

  it("#5161 a dependent stays pending while its root's transient retries are pending and runs after it merges", async () => {
    const { now, sleep } = fakeClock();
    const started = [], updates = [];
    let tries = 0;
    const rows = await orchestrate({ issues: [1, 2], parallel: 2, readBody: async (n) => (n === 2 ? "Depends on #1" : ""), now, sleep, onUpdate: (r) => updates.push(r),
      runOne: async (n) => { started.push(n); if (n === 1 && ++tries <= 2) throw new Error(CURL_502); return { terminalReason: "merged", pr: 10 + n }; } });
    assert.deepEqual(rows.map((r) => r.outcome), ["merged", "merged"]);
    assert.ok(!updates.some((u) => u.issue === 2 && u.outcome === "skipped"));
    assert.deepEqual(started, [1, 1, 1, 2]);
  });

  it("#5161 a non-transient engine-error keeps the single immediate relaunch", async () => {
    const { c, now, sleep } = fakeClock();
    const l = launches();
    const [row] = await orchestrate({ issues: [9], readBody: async () => "", now, sleep, runOne: async (n) => { l.note(n, c.t); throw new Error("boom"); } });
    assert.equal(row.outcome, "engine-error");
    assert.deepEqual(gaps(l.at.get(9)), [0]);
  });

  it("#5161 the breaker still counts transient engine-errors as transport errors (#4685)", async () => {
    const { now, sleep } = fakeClock();
    const saves = [];
    const rows = await orchestrate({ issues: [1, 2], parallel: 1, readBody: async () => "", now, sleep, breaker: { errors: 2, window_min: 30 },
      store: { load: () => null, save: (st) => saves.push(st) }, runOne: async () => { throw new Error(CURL_502); } });
    assert.equal(saves.map((st) => st.breaker).find(Boolean)?.transport, true);
    assert.ok(!rows.some((r) => r.outcome === "held"), "#6042: a transport trip pauses admission and the batch stays open instead of ending held");
  });
});

describe("#5242 an add that lands after the last dispatch pass keeps the batch open", () => {
  it("a run that receives an add in its post-loop tail writes no report.json, so the add is not stranded", async () => {
    const batchRoot = tmpDir("tail-add-batch-");
    const leanIo = { gh: async (a) => (a[0] === "issue" && a[1] === "view" ? JSON.stringify({ body: "", milestone: null, comments: [], author: { login: "x" } }) : a[0] === "repo" ? "main\n" : "[]"), git: async (a) => (a[0] === "ls-remote" ? "abc\tref\n" : "") };
    const deps = { dir: tmpDir("tail-add-run-"), batchRoot, allowTmpfs: true, emitTelemetry: async () => {}, leanIo, pollMs: 5, preflight: null,
      io: { gh: async (a) => (a[0] === "issue" ? JSON.stringify({ body: "", state: "OPEN" }) : "o/r\n"), git: async () => "" },
      alertConfig: { get tailAdd() { openBatch(batchRoot, readdirSync(batchRoot)[0]).addIssues([9]); return null; } }, // read by the post-loop alerts step
      leanModule: { runCore: async (o) => ({ terminalReason: "merged", pr: o.issue, cost_usd: 0, wall_ms: 1 }) } };
    const adm = tmpDir("tail-add-adm-"), prevCwd = process.cwd();
    writeFileSync(join(adm, "forge.yaml"), "engine:\n  admission_enabled: false\n");
    process.chdir(adm);
    const l = console.log; console.log = () => {};
    try { await orchestrateFromCli(["1", "--repo", "o/r", "--no-prefilter"], deps); } finally { console.log = l; process.chdir(prevCwd); }
    const b = openBatch(batchRoot, readdirSync(batchRoot)[0]);
    assert.deepEqual(b.unrunAdds(), [9], "the add was never drained");
    assert.equal(b.readReport(), null, "the batch stays open for a re-host or --resume");
  });
});

describe("#5167 early batch health in runBatch", () => {
  // #1 and #3 are roots, #2 depends on #1. #3 runs until `release`; the captured T+15 timer fires while it runs.
  const mk = ({ fail, merged = false }) => {
    const timers = [], comments = [], notes = [], gate = { open: null };
    const released = new Promise((r) => { gate.open = r; });
    const bodies = { 1: "", 2: "Depends on #1", 3: "" };
    const leanIo = { gh: async (a) => {
      if (a[0] === "issue" && a[1] === "comment") { if (/FORGE:BATCH-HEALTH/.test(a.at(-1))) comments.push(a); return ""; }
      if (merged && a[0] === "issue" && a[1] === "view" && a.some((x) => /closedByPullRequestsReferences/.test(x))) return JSON.stringify({ state: "CLOSED", labels: [], comments: [], closedByPullRequestsReferences: [{ number: 99 }] });
      if (merged && a[0] === "pr" && a[1] === "view") return JSON.stringify({ state: "MERGED" });
      if (a[0] === "issue" && a[1] === "view") return JSON.stringify({ body: bodies[a[2]] ?? "", milestone: { title: "M Two" }, comments: [], author: { login: "x" } });
      return a[0] === "repo" ? "main\n" : "[]";
    }, git: async (a) => (a[0] === "ls-remote" ? "abc\tref\n" : "") };
    const deps = { dir: tmpDir("bh-run-"), batchRoot: tmpDir("bh-batch-"), allowTmpfs: true, emitTelemetry: async () => {}, leanIo, pollMs: 5, preflight: null,
      io: { gh: async (a) => (a[0] === "issue" ? JSON.stringify({ body: bodies[a[2]] ?? "", state: "OPEN" }) : "o/r\n"), git: async () => "" },
      healthConfig: { rootFailed: true, terminalShare: 0.5, stalled: true, checksMin: [15, 60], issue: 77, notifyCommand: "notify-me" },
      healthTimer: { set: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clear: () => {} },
      notify: async (cmd, payload) => { notes.push([cmd, payload]); return { ok: true }; },
      leanModule: { runCore: async (o) => {
        if (o.issue === 3) { await released; return { terminalReason: "merged", pr: 3, cost_usd: 0, wall_ms: 1 }; }
        return fail ? { terminalReason: "engine-error", detail: "lane crashed: boom", cost_usd: 0, wall_ms: 1 } : { terminalReason: "merged", pr: o.issue, cost_usd: 0, wall_ms: 1 };
      } } };
    return { deps, timers, comments, notes, gate };
  };
  const capture = async (fn) => { const lines = [], l = console.log; console.log = (...a) => lines.push(a.join(" ")); try { await fn(); } finally { console.log = l; } return lines; };

  it("#5243 roots whose issues were merged by hand raise no BATCH UNHEALTHY and no requeue suggestion", async () => {
    const { deps, timers, comments, gate } = mk({ fail: true, merged: true });
    let id = null;
    const adm = tmpDir("bh-adm-"), prevCwd = process.cwd();
    writeFileSync(join(adm, "forge.yaml"), "engine:\n  admission_enabled: false\n");
    process.chdir(adm);
    const lines = await capture(async () => {
      const run = orchestrateFromCli(["1", "2", "3", "--repo", "o/r", "--no-prefilter", "--parallel", "3"], deps);
      try {
        await until(() => { id = readdirSyncSafe(deps.batchRoot)[0]; return id && JSON.parse(readFileSync(join(deps.batchRoot, id, "state.json"), "utf8")).results?.[1]; });
        await timers[0].fn();
        await until(() => existsSync(join(deps.batchRoot, id, "health.json")), 5000);
      } finally { gate.open(); await run; process.chdir(prevCwd); }
    });
    assert.ok(!lines.some((l) => /BATCH UNHEALTHY|--requeue/.test(l)), lines.join("\n"));
    assert.equal(comments.length, 0);
    assert.equal(JSON.parse(readFileSync(join(deps.batchRoot, id, "health.json"), "utf8")).alertedAt, undefined);
  });

  it("#5167 roots ending engine-error raise one BATCH UNHEALTHY at T+15 with recovery commands, on every channel", async () => {
    const { deps, timers, comments, notes, gate } = mk({ fail: true });
    let id = null;
    // Three concurrent roots must not depend on host memory: the live local lane cap (#4777) reads forge.yaml from the cwd.
    const adm = tmpDir("bh-adm-"), prevCwd = process.cwd();
    writeFileSync(join(adm, "forge.yaml"), "engine:\n  admission_enabled: false\n");
    process.chdir(adm);
    const lines = await capture(async () => {
      const run = orchestrateFromCli(["1", "2", "3", "--repo", "o/r", "--no-prefilter", "--parallel", "3"], deps);
      try {
        await until(() => { id = readdirSyncSafe(deps.batchRoot)[0]; return id && JSON.parse(readFileSync(join(deps.batchRoot, id, "state.json"), "utf8")).results?.[1]; });
        assert.deepEqual(timers.map((t) => t.ms > 14 * 60000 && t.ms <= 15 * 60000 ? 15 : t.ms > 59 * 60000 ? 60 : t.ms), [15, 60], "T+15 and T+60 armed");
        await timers[0].fn();
        await until(() => existsSync(join(deps.batchRoot, id, "health.json")) && JSON.parse(readFileSync(join(deps.batchRoot, id, "health.json"), "utf8")).alertedAt, 5000);
        await until(() => notes.length === 1, 5000);
      } finally { gate.open(); await run; process.chdir(prevCwd); }
    });
    assert.ok(lines.some((l) => /^health checks: T\+15 \d\d:\d\dZ, T\+60 \d\d:\d\dZ, and at batch end; forgedock status --batch /.test(l)), lines.join("\n"));
    const alerts = lines.filter((l) => /^BATCH UNHEALTHY /.test(l));
    assert.equal(alerts.length, 1, "alerted once (T+15), not again at batch end");
    assert.match(alerts[0], /\(T\+15\)/);
    assert.match(alerts[0], /cause: root-failed: root #1 engine-error/);
    assert.match(alerts[0], /recovery:\n {4}forgedock orchestrate --requeue \S+ 1 2 --reason/);
    assert.match(alerts[0], new RegExp(`forgedock orchestrate --cancel ${id}`));
    assert.equal(comments.length, 1);
    assert.deepEqual(comments[0].slice(0, 5), ["issue", "comment", "77", "-R", "o/r"]);
    assert.equal(notes[0][0], "notify-me");
    assert.equal(notes[0][1].batch, id);
    const h = JSON.parse(readFileSync(join(deps.batchRoot, id, "health.json"), "utf8"));
    assert.deepEqual(Object.keys(h.checks).sort(), ["T+15", "end"]);
  });

  it("#5167 a healthy batch emits no alert", async () => {
    const { deps, timers, comments, notes, gate } = mk({ fail: false });
    gate.open();
    const lines = await capture(() => orchestrateFromCli(["1", "2", "3", "--repo", "o/r", "--no-prefilter"], deps));
    for (const t of timers) await t.fn(); // a late timer after the end still finds the batch healthy
    assert.ok(!lines.some((l) => /BATCH UNHEALTHY/.test(l)), lines.join("\n"));
    assert.equal(comments.length + notes.length, 0);
    const [id] = readdirSyncSafe(deps.batchRoot);
    const h = JSON.parse(readFileSync(join(deps.batchRoot, id, "health.json"), "utf8"));
    assert.equal(h.last.healthy, true);
    assert.equal(h.alertedAt, undefined);
  });
});


describe("#5168: --requeue accepts engine-error; a claude login failure is held, not an engine-error", () => {
  const gate = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };
  it("#5168 --requeue accepts a final engine-error outcome and resets its engine-error count", async () => {
    const b = openBatch(tmpDir("batch-requeue-5168-"), "b1");
    b.writePlan({ argv: ["1"], repo: "o/r" });
    b.store.save({ order: [1, 2], results: { 1: { outcome: "engine-error" }, 2: { outcome: "merged" } } });
    const r = b.requeue([1, 2], { reason: "login fixed", by: "operator" });
    assert.deepEqual(r.requeued, [1, 2]); // #6633: a merged row is a reopened issue
    assert.deepEqual(r.refused, []);

    // The runner applies it: the issue returns to pending with a fresh relaunch (its engine-error count reset).
    let entries = [];
    const started = [], g2 = gate(), log = [];
    const done = orchestrate({ issues: [1, 2], parallel: 2, pollMs: 5, readBody: async () => "", getRequeued: () => entries, onUpdate: (u) => log.push(u),
      runOne: async (n) => {
        started.push(n);
        if (n === 2) { await g2.p; return { terminalReason: "merged" }; }
        return started.filter((x) => x === 1).length <= 3 ? { terminalReason: "engine-error", detail: "Failed to authenticate" } : { terminalReason: "merged" };
      } });
    await until(() => log.some((u) => u.issue === 1 && u.outcome === "engine-error" && !/relaunching/.test(u.detail ?? "")));
    entries = [{ issue: 1, reason: "login fixed", by: "operator", at: "2026-11-07T00:00:00Z" }];
    try { await until(() => started.filter((x) => x === 1).length >= 4, 3000); } catch { /* asserted below */ }
    g2.open();
    const rows = await done;
    assert.equal(started.filter((x) => x === 1).length, 4, "two runs before the requeue, then a fresh run and its relaunch");
    assert.equal(rows.find((x) => x.issue === 1).outcome, "merged");
    assert.equal(rows.find((x) => x.issue === 1).requeued.prior[0].outcome, "engine-error");
  });

  it("#5203 --requeue accepts a quota-paused pending issue; other pending issues stay refused not terminal", () => {
    const b = openBatch(tmpDir("batch-requeue-5203-"), "b1");
    b.writePlan({ argv: ["1"], repo: "o/r" });
    b.store.save({ order: [1, 2, 3], pending: [1, 2], results: { 3: { outcome: "merged" } }, notBefore: { 1: 9e12, 2: 9e12 }, quota: { 1: { cost_usd: 0, minutes: 1, resumeAt: 9e12, rotations: 0 } } });
    const r = b.requeue([1, 2, 3], { reason: "accounts usable", by: "operator" });
    assert.deepEqual(r.requeued, [1, 3]);
    assert.deepEqual(r.refused, [{ issue: 2, reason: "not terminal" }]);
    assert.deepEqual(b.readRequeued().map((e) => e.issue), [1, 3]);
  });

  it("#5762 deferPolicy retries backend.cli_failed shortly, capped, with no account hold", () => {
    assert.deepEqual(deferPolicy({ code: "backend.cli_failed", retryInSeconds: 120 }, { now: 0, deferrals: 0, maxDeferrals: 3 }), { delayMs: 120_000 });
    assert.deepEqual(deferPolicy({ code: "backend.cli_failed", retryInSeconds: 120 }, { now: 0, deferrals: 3, maxDeferrals: 3 }), { capped: true });
  });

  it("#5168 deferPolicy holds backend.auth like a usage limit: never capped, never counted", () => {
    assert.deepEqual(deferPolicy({ code: "backend.auth", retryInSeconds: 900 }, { now: 0, deferrals: 99, maxDeferrals: 3 }), { delayMs: 900_000, hold: true });
    assert.equal(deferPolicy({ code: "backend.auth" }, { now: 0 }).hold, true);
  });

  it("#5168 a backend.auth lane stays pending under the account hold: no relaunch used, no breaker, no engine-error", async () => {
    const { now, sleep, c } = fakeClock();
    const t0 = c.t, updates = [], starts = {};
    let calls = 0;
    const rows = await orchestrate({ issues: [1, 2], parallel: 1, now, sleep, readBody: async () => "", breaker: { errors: 1, window_min: 30 }, maxDeferrals: 1,
      onUpdate: (u) => updates.push(u),
      runOne: async (n) => {
        (starts[n] ??= []).push(now());
        if (n === 1 && ++calls <= 3) return { terminalReason: "deferred", code: "backend.auth", retryInSeconds: 900, backendId: "default", detail: "claude CLI authentication failed" };
        return { terminalReason: "merged", pr: 5 };
      } });
    assert.deepEqual(rows.map((r) => r.outcome), ["merged", "merged"]);
    assert.equal(starts[1].length, 4, "deferred past maxDeferrals: the hold is uncapped");
    assert.ok(starts[2][0] >= t0 + 300_000, "the held account admits nothing until the next probe (#5988: held at most 5 min, not the 15 min retry hint)");
    assert.ok(!updates.some((u) => u.outcome === "breaker" || u.outcome === "engine-error"));
    assert.ok(updates.some((u) => u.outcome === "paused" && /paused \(backend\.auth\)/.test(u.detail ?? "")));
  });
});

function readdirSyncSafe(d) { try { return readdirSync(d).filter((n) => !n.endsWith(".json")); } catch { return []; } }

describe("#5469: holds carry an owner and an expiry", () => {
  it("#5469: an expired hold is re-admitted", async () => {
    let saved = null, held = [2], free, expired = false;
    const gate = new Promise((r) => { free = r; });
    const store = { load: () => saved, save: (s) => { saved = s; }, log: () => {} };
    const started = [], log = [];
    const done = orchestrate({ issues: [1, 2], parallel: 2, pollMs: 5, readBody: async () => "", store, getHeld: () => held, onUpdate: (r) => log.push(r),
      expireHolds: () => { if (!expired) return []; expired = false; held = []; return [{ issue: 2, owner: "op@h", since: "2026-11-11T00:00:00.000Z", reason: "hand-build", ownerGone: true }]; },
      runOne: async (n) => { started.push(n); if (n === 1) await gate; return { terminalReason: "merged" }; } });
    await until(() => started.includes(1));
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(started, [1], "held until it expires");
    expired = true;
    try { await until(() => started.includes(2), 3000); } finally { free(); } // a failure frees the gate so the run ends instead of hanging
    assert.deepEqual((await done).map((r) => [r.issue, r.outcome]), [[1, "merged"], [2, "merged"]]);
    assert.ok(log.some((r) => r.outcome === "hold-expired" && /#2 \(op@h/.test(r.detail)));
    assert.ok(log.some((r) => r.outcome === "hold-alert" && /owner session \(op@h\) is gone/.test(r.detail)), "a dead owner session raises an alert row");
  });

  it("#5469: a finished batch with only a held issue waits for the expiry, re-admits it, and alerts when the owner is gone", async () => {
    let saved = null, held = [2], due = false;
    const store = { load: () => saved, save: (st) => { saved = st; }, log: () => {} };
    const started = [], log = [];
    const info = { 2: { owner: "op@h", since: "2026-11-11T00:00:00.000Z", expiresAt: "2026-11-11T04:00:00.000Z" } };
    const done = orchestrate({ issues: [1, 2], parallel: 2, pollMs: 5, readBody: async () => "", store, getHeld: () => held, getHoldInfo: () => (held.length ? info : {}), onUpdate: (r) => log.push(r),
      expireHolds: () => { if (!due) return []; due = false; held = []; return [{ issue: 2, owner: "op@h", since: info[2].since, reason: null, ownerGone: true }]; },
      runOne: async (n) => { started.push(n); return { terminalReason: "merged" }; } });
    try {
      await until(() => started.includes(1), 3000);
      await new Promise((r) => setTimeout(r, 60));
      assert.deepEqual(started, [1], "the batch stays open while the hold has not expired");
      due = true;
      await until(() => started.includes(2), 3000);
    } finally { due = true; held = []; }
    assert.deepEqual((await done).map((r) => [r.issue, r.outcome]), [[1, "merged"], [2, "merged"]]);
    assert.ok(log.some((r) => r.outcome === "hold-alert"));
  });

  it("a batch that ends with a held issue names its owner and since; a legacy hold keeps the plain detail", async () => {
    let saved = null;
    const store = { load: () => saved, save: (s) => { saved = s; }, log: () => {} };
    const run = (info) => orchestrate({ issues: [1, 2], parallel: 2, pollMs: 5, readBody: async () => "", store: { ...store, load: () => null }, getHeld: () => [2], getHoldInfo: () => info,
      runOne: async () => ({ terminalReason: "merged" }) });
    const rows = await run({ 2: { owner: "op@h", since: "2026-11-11T00:00:00.000Z" } });
    assert.equal(rows.find((r) => r.issue === 2).detail, "held by operator (op@h, since 2026-11-11T00:00:00.000Z)");
    assert.equal((await run({})).find((r) => r.issue === 2).detail, "held by operator");
  });

  it("the batch API: hold metadata, expireHolds releases only the due ones, release drops the metadata", () => {
    const b = openBatch(tmpDir("batch-hold5469-"), "b1");
    b.writePlan({ argv: ["1"], repo: "o/r" });
    b.holdIssues([2, 3], { owner: "op@h", forMs: 3600000, reason: "hand-build", ownerPid: 2147483646, ownerHost: null });
    b.holdIssues([4]);
    const info = b.readHoldInfo();
    assert.deepEqual(Object.keys(info), ["2", "3"]);
    assert.equal(info[2].reason, "hand-build");
    assert.deepEqual(b.expireHolds(Date.now()), []);
    const due = b.expireHolds(Date.now() + 2 * 3600000);
    assert.deepEqual(due.map((d) => [d.issue, d.owner, d.ownerGone]), [[2, "op@h", true], [3, "op@h", true]], "a pid that does not exist is a gone owner");
    assert.deepEqual(b.readHeld(), [4], "a legacy hold has no expiry");
    b.holdIssues([5], { owner: "x", forMs: 0 });
    b.releaseIssues([5]);
    assert.deepEqual(b.readHoldInfo(), {});
  });

  it("through the CLI: --hold --for --reason records owner and expiry; a malformed --for rejects", async () => {
    const root = tmpDir("batch-hold5469-cli-");
    const b = openBatch(root, "b1");
    b.writePlan({ argv: [], repo: "o/r" });
    b.store.save({ order: [1, 2] });
    const io = { gh: async () => JSON.stringify({ state: "OPEN" }) };
    const res = await quiet(() => orchestrateFromCli(["--hold", "b1", "1", "--for", "4h", "--reason", "hand build"], { batchRoot: root, io }));
    assert.deepEqual(res.changed, [1]);
    const e = b.readHoldInfo()[1];
    assert.equal(e.reason, "hand build");
    assert.ok(Date.parse(e.expiresAt) - Date.parse(e.since) === 4 * 3600000);
    await assert.rejects(orchestrateFromCli(["--hold", "b1", "2", "--for", "soon"], { batchRoot: root, io }), /--for expects/);
  });

  it("--gc-orphans cancels unhosted batches idle past the threshold and leaves recent ones", async () => {
    const root = tmpDir("batch-gc5469-");
    const mk = (id, ageMs) => { const b = openBatch(root, id); b.writePlan({ argv: [], repo: "o/r" }); b.store.save({ order: [1], pending: [1], results: {} }); const t = new Date(Date.now() - ageMs); utimesSync(join(b.dir, "state.json"), t, t); return b; };
    const old = mk("old", 9 * 86400000), fresh = mk("fresh", 60000);
    const res = await quiet(() => orchestrateFromCli(["--gc-orphans"], { batchRoot: root, io: { gh: async () => "" } }));
    assert.deepEqual(res.cancelled, ["old"]);
    assert.ok(old.readCancel()); assert.equal(fresh.readCancel(), null);
  });
});

describe("batch scan cache (#5531)", () => {
  it("#5531: pendingIssues re-reads after the state file changes; isTerminal sees report and cancel", () => {
    const root = tmpDir("batch-cache-"), b = openBatch(root, "b20261031-000000-7001");
    b.writePlan({ daemon: true });
    b.store.save({ v: 1, order: [1], pending: [1] });
    assert.deepEqual(b.pendingIssues(), [1]);
    b.store.save({ v: 1, order: [1, 2], pending: [1, 2] });
    assert.deepEqual(b.pendingIssues(), [1, 2]);
    assert.equal(b.isTerminal(), false);
    b.requestCancel({ reason: "x" });
    assert.equal(b.isTerminal(), true);
  });
});

describe("#5669: an upgrade handover adopts live lanes instead of requeueing them", () => {
  const OLD = "1.59.1", NEW = "1.59.2";
  const memStore = (init = null) => { const st = { saved: init, logged: [] }; return Object.assign(st, { load: () => st.saved, save: (x) => { st.saved = x; }, log: (r) => st.logged.push(r) }); };
  const common = { parallel: 1, pollMs: 5, readBody: async () => "" };
  it("#5669: handover adopts a live remote lane without an interrupted row", async () => {
    const live = new Set([5]), results = {}, calls = [];
    const provider = { name: "mem", idFor: (n) => `mem-${n}`,
      start: async ({ issue }) => { calls.push("start"); return { provider: "mem", id: `mem-${issue}`, issue }; },
      status: async (h) => (live.has(h.issue) ? "running" : "exited"), fetchResult: async (h) => results[h.issue] ?? null,
      teardown: async (h) => { calls.push(["teardown", h.id]); delete results[h.issue]; live.delete(h.issue); return true; } }; // a torn-down sandbox is gone with its result
    const root = tmpDir("handover-remote-");
    const ledgerFor = (n) => makeLedger({ root, batch: "bt", lane: `sandbox-${n}`, owner: "orch_test", issue: n });
    const lanes = providerLanes({ provider, laneArgs: () => [], ledgerFor, pollMs: 5, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
    const store = memStore(), ac = new AbortController();
    const old = orchestrate({ issues: [5], ...common, store, version: OLD, signal: ac.signal, runOne: lanes.runOne }).catch((e) => e);
    await until(() => store.saved?.running?.[5]?.handle);
    ac.abort();
    assert.equal((await old).code, "batch.stopped");
    results[5] = { terminalReason: "merged", pr: 105 }; live.delete(5); // the sandbox finishes while the old process is still running
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(calls.filter((c) => c[0] === "teardown"), [], "the halted lane leaves its sandbox for the new daemon");
    const launched = [];
    const rows = await orchestrate({ issues: [], ...common, store, version: NEW, adopt: lanes.adopt, runOne: async (n) => { launched.push(n); return { terminalReason: "merged", pr: 1 }; } });
    assert.deepEqual(launched, [], "adopted, not relaunched");
    assert.deepEqual(rows.map((r) => [r.issue, r.outcome, r.pr]), [[5, "merged", 105]], "the result is recorded once");
    assert.deepEqual(store.logged.filter((r) => r.code === "run.interrupted"), []);
  });
  it("#5669: handover adopts a live local lane", async () => {
    const rf = join(tmpDir("handover-local-"), "r.json");
    let up = true;
    const batch = { resultFile: () => rf, logFile: () => "log" };
    const lanes = detachedLanes({ batch, alive: () => up, pollMs: 5 });
    const store = memStore({ v: 1, order: [3], deps: { 3: [] }, lanes: {}, crossSeen: [], results: {}, running: { 3: { startedAt: 1, pid: 33 } }, pending: [], notBefore: {}, requeues: {}, deferrals: {}, engineErrors: {}, prefilter: {}, errorTimes: [], breaker: null, engineVersion: OLD });
    setTimeout(() => { writeFileSync(rf, JSON.stringify({ terminalReason: "merged", pr: 103 })); up = false; }, 50);
    const launched = [];
    const rows = await orchestrate({ issues: [], ...common, store, version: NEW, adopt: lanes.adopt, runOne: async (n) => { launched.push(n); return { terminalReason: "merged" }; } });
    assert.deepEqual(launched, []);
    assert.deepEqual(rows.map((r) => [r.issue, r.outcome, r.pr]), [[3, "merged", 103]]);
    assert.deepEqual(store.logged.filter((r) => r.code === "run.interrupted"), []);
  });
  it("#5669: handover requeues a dead lane with the upgrade cause", async () => {
    const batch = { resultFile: () => join(tmpDir("handover-dead-"), "none.json"), logFile: () => "log" };
    const lanes = detachedLanes({ batch, alive: () => false, pollMs: 5 });
    const store = memStore({ v: 1, order: [4], deps: { 4: [] }, lanes: {}, crossSeen: [], results: {}, running: { 4: { startedAt: 1, pid: 44 } }, pending: [], notBefore: {}, requeues: {}, deferrals: {}, engineErrors: {}, prefilter: {}, errorTimes: [], breaker: null, engineVersion: OLD });
    const rows = await orchestrate({ issues: [], ...common, store, version: NEW, adopt: lanes.adopt, runOne: async () => ({ terminalReason: "merged", pr: 9 }) });
    const ir = store.logged.filter((r) => r.code === "run.interrupted");
    assert.equal(ir.length, 1);
    assert.match(ir[0].detail, /^interrupted: upgrade v1\.59\.1→v1\.59\.2; /);
    assert.deepEqual(rows.map((r) => [r.issue, r.outcome]), [[4, "merged"]]);
  });
});

describe("#5975: batch pause", () => {
  it("#6696: pause: summaryLines shows PAUSED with its since time for a paused batch", async () => {
    const root = tmpDir("batch-pause6696-"), b = openBatch(root, "b1");
    const { summaryLines } = await import("./batch-health.mjs");
    b.writePlan({ daemon: true, repo: "o/r" });
    const rec = b.setPause({ owner: "op@h", reason: "release cut" });
    assert.ok(summaryLines(root, { now: Date.now() }).some((l) => l.includes(`PAUSED since ${rec.since}`) && /release cut/.test(l)));
    b.clearPause();
    assert.ok(!summaryLines(root, { now: Date.now() }).some((l) => /PAUSED/.test(l)), "no line once unpaused");
  });

  it("pause file: set, read, clear, expiry and invalid content", () => {
    const b = openBatch(tmpDir("batch-pause5975-"), "b1");
    b.writePlan({ argv: [], repo: "o/r" });
    assert.equal(b.readPause(), null);
    const rec = b.setPause({ owner: "op@h", reason: "release cut", forMs: 7200000 });
    assert.equal(rec.reason, "release cut");
    assert.equal(Date.parse(b.readPause().expiresAt) - Date.parse(b.readPause().since), 7200000);
    assert.equal(b.expirePause(Date.now()), null, "not due yet");
    const gone = b.expirePause(Date.now() + 7300000);
    assert.equal(gone.owner, "op@h");
    assert.equal(b.readPause(), null, "expiry lifts it");
    b.setPause({ owner: "op@h", reason: "x" });
    assert.equal(b.expirePause(Date.now() + 1e12), null, "no expiry never expires");
    assert.equal(b.clearPause(), true);
    assert.equal(b.readLog().at(-1)?.outcome, "unpause", "#6696: the log ends on an unpause row");
    assert.equal(b.clearPause(), false);
    writeFileSync(join(b.dir, "pause"), "not json");
    assert.equal(b.readPause(), null);
    writeFileSync(join(b.dir, "pause"), "[1]");
    assert.equal(b.readPause(), null);
  });

  it("through the CLI: --pause needs --reason, records the expiry, --unpause lifts it; sched show lists it", async () => {
    const root = tmpDir("batch-pause5975-cli-");
    const b = openBatch(root, "b1");
    b.writePlan({ argv: [], repo: "o/r" });
    b.store.save({ order: [1, 2], pending: [1, 2] });
    const io = { gh: async () => JSON.stringify({ state: "OPEN" }) };
    await assert.rejects(orchestrateFromCli(["--pause", "b1"], { batchRoot: root, io }), /--reason/);
    await assert.rejects(orchestrateFromCli(["--pause", "b1", "--reason", "x", "--for", "soon"], { batchRoot: root, io }), /--for expects/);
    await assert.rejects(orchestrateFromCli(["--pause", "nope", "--reason", "x"], { batchRoot: root, io }), /no batch nope/);
    const res = await quiet(() => orchestrateFromCli(["--pause", "b1", "--for", "2h", "--reason", "release cut"], { batchRoot: root, io }));
    assert.equal(res.pause.reason, "release cut");
    assert.ok(Date.parse(b.readPause().expiresAt) - Date.parse(b.readPause().since) === 2 * 3600000);
    const { summaryLines } = await import("./batch-health.mjs");
    assert.ok(summaryLines(root).some((l) => /batch b1: paused \(release cut, until \d{4}-/.test(l)));
    await quiet(() => orchestrateFromCli(["--unpause", "b1"], { batchRoot: root, io }));
    assert.equal(b.readPause(), null);
    assert.ok(!summaryLines(root).some((l) => /paused/.test(l)));
  });

  it("#6829: a pause whose reason mentions a release warns that releases need no freeze (the pause still applies); other reasons print no warning", async () => {
    const root = tmpDir("batch-pause6829-");
    const b = openBatch(root, "b1");
    b.writePlan({ argv: [], repo: "o/r" });
    b.store.save({ order: [1], pending: [1] });
    const io = { gh: async () => JSON.stringify({ state: "OPEN" }) };
    const lines = [];
    const grab = async (fn) => { const l = console.log; console.log = (x) => lines.push(String(x)); try { return await fn(); } finally { console.log = l; } };
    await grab(() => orchestrateFromCli(["--pause", "b1", "--reason", "release freeze until unpause"], { batchRoot: root, io }));
    assert.ok(lines.some((l) => /WARNING: releases do not need a freeze/.test(l)));
    assert.equal(b.readPause().reason, "release freeze until unpause", "warning only: the pause is recorded");
    await quiet(() => orchestrateFromCli(["--unpause", "b1"], { batchRoot: root, io }));
    lines.length = 0;
    await grab(() => orchestrateFromCli(["--pause", "b1", "--reason", "rate limit"], { batchRoot: root, io }));
    assert.ok(!lines.some((l) => /WARNING/.test(l)));
  });

  it("--hold <id> --all is sugar for --pause; --hold <id> N still holds one issue (#5975)", async () => {
    const root = tmpDir("batch-pause5975-all-");
    const b = openBatch(root, "b1");
    b.writePlan({ argv: [], repo: "o/r" });
    b.store.save({ order: [1, 2], pending: [1, 2] });
    const io = { gh: async () => JSON.stringify({ state: "OPEN" }) };
    await quiet(() => orchestrateFromCli(["--hold", "b1", "1"], { batchRoot: root, io }));
    assert.equal(b.readPause(), null, "a per-issue hold does not pause the batch");
    await quiet(() => orchestrateFromCli(["--hold", "b1", "--all", "--for", "2h"], { batchRoot: root, io }));
    assert.equal(b.readPause().reason, "--hold --all");
    assert.ok(Date.parse(b.readPause().expiresAt) > Date.parse(b.readPause().since));
    await quiet(() => orchestrateFromCli(["--unpause", "b1"], { batchRoot: root, io }));
    assert.equal(b.readPause(), null);
  });

  it("a paused batch is not a dispatch stall", async () => {
    const { evaluateDispatchStall } = await import("./batch-health.mjs");
    const state = { order: [1], pending: [1], results: {}, running: {}, parallel: 1 };
    const opts = { hosted: true, lastProgressMs: 0, now: 3600000 * 5, windowMin: 10 };
    assert.ok(evaluateDispatchStall(state, opts), "unpaused: a stall");
    assert.equal(evaluateDispatchStall(state, { ...opts, paused: { reason: "x" } }), null);
  });
});

describe("#5992: base.red is a batch hold, not a per-issue capped deferral", () => {
  it("base.red is uncapped; other codes still cap", () => {
    assert.deepEqual(deferPolicy({ code: "base.red", retryInSeconds: 900 }, { now: 0, deferrals: 99, maxDeferrals: 3 }), { delayMs: 900000, host: true });
    assert.deepEqual(deferPolicy({ code: "merge.transient", retryInSeconds: 60 }, { now: 0, deferrals: 3, maxDeferrals: 3 }), { capped: true });
  });

  it("base.red row carries the failing output tails and the hold lifts when a same-sha re-probe is green (#6327)", async () => {
    const { now, sleep } = fakeClock();
    const sha = "a".repeat(40), updates = [];
    let probes = 0;
    const baseProbe = async () => (++probes < 3 ? { red: true, sha, commands: ["guard"], outputs: { guard: "FAIL x.test.mjs" } } : { red: false, sha });
    const rows = await orchestrate({ issues: [1, 2], parallel: 2, maxDeferrals: 3, now, readBody: async () => "", baseProbe, pollMs: 10, onUpdate: (u) => updates.push(u), sleep,
      runOne: async (n) => ({ terminalReason: "merged", pr: 100 + n }) });
    assert.ok(updates.some((u) => u.code === "base.red" && /FAIL x\.test/.test(u.outputs?.guard ?? "")));
    assert.ok(updates.some((u) => /base\.red cleared/.test(u.detail ?? "")));
    assert.ok(rows.every((r) => r.outcome === "merged"));
  });

  it("#7017: a base check that never answers is logged once, and dispatch passes slower than its retry delay still launch the lane", async () => {
    clearBaseVerdicts();
    const { c, now, sleep } = fakeClock();
    const sha = "a".repeat(40), updates = [], launched = [];
    let probes = 0, passes = 0;
    const transport = { async launch() { probes++; throw new Error("clone failed"); }, async destroy() { return true; } };
    const probe = makePoolProbe({ transport, sleep: async () => {}, now });
    const rows = await orchestrate({ issues: [1], parallel: 1, maxDeferrals: 3, now, readBody: async () => "", pollMs: 10, onUpdate: (u) => updates.push(u),
      baseProbe: () => { if (++passes > 40) throw new Error("no verdict"); return probe({ repo: "o/r", base: "staging", commands: ["guard"], readSha: async () => sha, git: async () => "", timeoutMs: 1000 }); },
      sleep: async (ms) => { await sleep(ms); c.t += 90_000; await new Promise((r) => setImmediate(r)); }, // every pass takes 90 s
      runOne: async (n) => { launched.push(passes); return { terminalReason: "merged", pr: 100 + n }; } });
    assert.equal(rows[0].outcome, "merged");
    assert.ok(launched[0] <= 3, `launched on pass ${launched[0]}`);
    assert.ok(probes >= 1);
    assert.equal(updates.filter((u) => u.code === "base.probe_pending").length, 1);
    assert.ok(updates.some((u) => /launching without one/.test(u.detail ?? "")));
  });

  it("#7048: lanes launched without a base verdict record the command and its duration in the log and on the issue; a running check reads differently", async () => {
    for (const [noVerdict, row] of [
      [{ state: "ended", detail: "`guard` timed out after 270 s", error: "http://pool.internal" }, /gave no verdict, launching without one: `guard` timed out after 270 s: http:\/\/pool\.internal/],
      [{ state: "running", detail: "the check of aaa is still running, 600 s after the wait began: `guard`" }, /launching without waiting longer: .*still running, 600 s/],
    ]) {
      const { now, sleep } = fakeClock();
      const sha = "a".repeat(40), updates = [], logged = [], notes = [];
      let probes = 0;
      const rows = await orchestrate({ issues: [1, 2], parallel: 2, maxDeferrals: 3, now, sleep, readBody: async () => "", pollMs: 10, onUpdate: (u) => updates.push(u), store: { load: () => null, save: () => {}, log: (e) => logged.push(e) },
        baseProbe: async () => (++probes < 3 ? { pending: true, red: false, sha } : { red: false, sha, noVerdict, timeouts: [{ command: "guard", ms: 270_000, output: "tail" }] }),
        onUncheckedBase: async (x) => { notes.push(x); throw new Error("gh down"); },
        runOne: async (n) => ({ terminalReason: "merged", pr: 100 + n }) });
      assert.ok(rows.every((r) => r.outcome === "merged"), "a failing comment never fails the lane");
      const cleared = updates.filter((u) => /probe_pending cleared/.test(u.detail ?? ""));
      assert.equal(cleared.length, 1); assert.match(cleared[0].detail, row); assert.equal(cleared[0].outputs.guard, "tail");
      assert.deepEqual(notes.map((x) => [x.issue, x.detail]), [[1, noVerdict.detail], [2, noVerdict.detail]]);
      assert.deepEqual(logged.filter((e) => e.event === "base.unchecked").map((e) => [e.issue, e.detail]), [[1, noVerdict.detail], [2, noVerdict.detail]]);
    }
  });

  it("10 lanes + red base: 1 probe run, only the fixer launches, no 'gave up'; a sha move resumes admission in one pass", async () => {
    const { c, now, sleep } = fakeClock();
    const issues = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const launches = [], updates = [];
    let sha = "a".repeat(40), probes = 0;
    const baseProbe = async () => { probes++; return sha === "a".repeat(40) ? { red: true, sha, commands: ["guard"], att: { sha: "f".repeat(40), issue: 10 } } : { red: false, sha }; };
    let passes = 0;
    const rows = await orchestrate({ issues, parallel: 10, maxDeferrals: 3, now, readBody: async () => "", baseProbe, pollMs: 10,
      onUpdate: (u) => updates.push(u),
      sleep: async (ms) => { await sleep(ms); if (++passes === 3) sha = "b".repeat(40); },
      runOne: async (n) => { launches.push([n, sha === "a".repeat(40) ? "red" : "green"]); return { terminalReason: "merged", pr: 100 + n }; } });
    const redLaunches = launches.filter((l) => l[1] === "red").map((l) => l[0]);
    assert.deepEqual(redLaunches, [10], "only the attributed fixer is admitted while the base is red");
    assert.equal(launches.length, 10, "every lane runs once after the base moves");
    assert.ok(rows.every((r) => r.outcome === "merged"));
    assert.ok(!rows.some((r) => /gave up/.test(r.detail ?? "")));
    assert.equal(updates.filter((u) => u.code === "base.red").length, 1, "one batch-level hold row");
    assert.ok(updates.some((u) => /base\.red cleared/.test(u.detail ?? "")));
    assert.ok(c.t >= 1_000_000);
  });
});

// #5978: the selector is kept in the batch plan argv/state; coverage classifies every matching open issue.
import { coverage as coverage5978 } from "./batch.mjs";
describe("coverage (#5978)", () => {
  it("every open match lands in exactly one class; human-blocked is the only unscheduled-allowed class", () => {
    const state = { pending: [2], running: { 1: {} }, results: { 3: { outcome: "needs-human", detail: "needs a product decision" } } };
    const c = coverage5978({ state, open: [1, 2, 3].map((number) => ({ number })) });
    assert.deepEqual([c.running, c.queued, c.humanBlocked, c.unscheduled], [[1], [2], [3], []]);
  });
  it("a human label blocks an issue with no row; an unknown one is unscheduled", () => {
    const c = coverage5978({ state: { pending: [] }, open: [{ number: 4, labels: ["human:credentials"] }, { number: 5, labels: ["bug"] }] });
    assert.deepEqual([c.humanBlocked, c.unscheduled], [[4], [5]]);
  });
});

describe("#6008 kept-sandbox listing", () => {
  it("lists issue, age and phase from state.kept and, with no live dispatcher, from remote run records", () => {
    const state = { kept: { 5: { issue: 5, since: 1_000, phase: "review", id: "sbx-5" } }, running: { 6: { startedAt: 4_000, remote: true, handle: { id: "sbx-6" } }, 7: { startedAt: 4_000, pid: 99 } } };
    const rows = keptSandboxes(state, { now: 61_000 });
    assert.deepEqual(rows.map((r) => [r.issue, r.ageMs, r.phase]), [[5, 60_000, "review"], [6, 57_000, null]]);
    assert.deepEqual(keptSandboxes(state, { now: 61_000, live: true }).map((r) => r.issue), [5], "a live dispatcher's running lanes are not kept");
  });
});

describe("runner claim (#6526)", () => {
  it("foreignRunner: a live other pid is returned; self, dead, other-host and a reused pid (script mismatch) are not", async () => {
    
    const claim = { pid: process.ppid, host: hostname(), script: null };
    assert.equal(foreignRunner(claim), claim);
    assert.equal(foreignRunner({ ...claim, pid: process.pid }), null);
    assert.equal(foreignRunner({ ...claim, pid: 2 ** 22 + 12345 }), null);
    assert.equal(foreignRunner({ ...claim, host: "elsewhere" }), null);
    assert.equal(foreignRunner({ ...claim, script: "/no/such/script.mjs" }), process.platform === "linux" ? null : claim);
    assert.equal(foreignRunner(null), null);
  });
  it("store claim/release: own claim is not foreign and release removes it; a foreign claim survives release", () => {
    const b = openBatch(tmpDir("claim-"), "bC");
    b.writePlan({ v: 1, id: "bC" });
    b.store.claimRunner();
    assert.equal(b.store.runnerForeign(), null);
    b.store.releaseRunner();
    assert.equal(existsSync(join(b.dir, "runner")), false);
    writeFileSync(join(b.dir, "runner"), JSON.stringify({ pid: process.ppid, host: hostname(), script: null }));
    b.store.releaseRunner();
    assert.ok(existsSync(join(b.dir, "runner")));
    assert.equal(b.store.runnerForeign()?.pid, process.ppid);
  });
});
// #6715: sibling module "testpolicy" (bin/lean/testpolicy.mjs) is not enumerated here.

// #6714: sibling module "verify-runner" (bin/lean/verify-runner.mjs) is not enumerated here.

// #6666: eligibility breakdown for the open issues outside a selector batch.
import { eligibility as eligibility6666 } from "./reconcile.mjs";
describe("eligibility (#6666)", () => {
  it("groups excluded open issues by label/milestone, hints finished epics, counts awaiting-promotion", () => {
    const L = (...n) => n.map((name) => ({ name }));
    const text = JSON.stringify([
      { number: 1, labels: L("bug") }, { number: 2, labels: L("host-task") }, { number: 3, labels: L("epic"), body: "- [x] #10 #11" },
      { number: 4, labels: L("awaiting-promotion") }, { number: 5, labels: [], milestone: { title: "v2" } }, { number: 6, labels: [] },
    ]);
    const e = eligibility6666(text, [1]);
    assert.deepEqual(e.groups, { "host-task": [2], epic: [3], "awaiting-promotion": [4], milestoned: [5], "no selector match": [6] });
    assert.deepEqual([e.total, e.epicHints, e.promotion], [5, [3], [4]]);
    assert.equal(eligibility6666("nope", []), null);
  });
});
// #6649: sibling module "prodwatch-digest" (bin/lean/prodwatch-digest.mjs) is not enumerated here.
