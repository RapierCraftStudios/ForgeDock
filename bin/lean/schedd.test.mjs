// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { tmpDir } from "../tests/_tmp.mjs";
import { openBatch, isLaneAlive, listBatches, SECRET_ENV, scanStats } from "./batch.mjs";
import { killTrackedChildren, runWithInput, trackedChildCount } from "./effects.mjs";
import { createSpanLog, findUnhosted, startDaemon, scheddPaths, connectDaemon, request, unitState, SCHEDD_SCRIPT, mergeEnv, batchEnv, droppedEnv, sanitizePath, redactEnv, exitOnSignals, readInstalledVersion, batchVerdicts, restartUnit } from "./schedd.mjs";
import { schedDir } from "./sched.mjs";
import { readHeartbeat } from "./schedd-health.mjs";
import { formatTable, orchestrate } from "./orchestrate.mjs";
import { orchestrateFromCli, scheddFromCli, runBatch } from "../engine-cli.mjs";
import { probeBatchEnv } from "./lanecheck.mjs";

// #4503: this process, and the env its clients submit for their lanes, never resolve the host's `~/.forge/sched`.
process.env.FORGEDOCK_SCHED_DIR = tmpDir("schedd-home-");
// Stub lanes run detached: a host whose test never reached its `finally` still has them reaped when the file ends.
const hosts = [];
process.on("exit", () => { for (const h of hosts) h.reap(); });
const LANE_MAX_MS = 120_000;

const until = async (cond, ms = 15000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error("timed out waiting"); await new Promise((r) => setTimeout(r, 25)); }
};
const capture = async (fn) => {
  const lines = [], l = console.log;
  console.log = (...a) => lines.push(a.join(" "));
  try { return { res: await fn(), lines }; } finally { console.log = l; }
};

/** A host: sched + batch dirs, a stub lane that waits for `release`, and a daemon script with injected lanes. */
function host() {
  const work = tmpDir("schedd-");
  const h = { work, sched: join(work, "s"), root: join(work, "batches"), launches: join(work, "launches"), release: join(work, "release"), procs: [],
    lanePidFile: join(work, "lane-pids"), log: join(work, "schedd.log") };
  writeFileSync(h.launches, "");
  writeFileSync(h.lanePidFile, "");
  hosts.push(h);
  const stub = join(work, "stub-lane.mjs");
  writeFileSync(stub, `import { appendFileSync, existsSync, writeFileSync, renameSync } from "node:fs";
const a = process.argv.slice(2); const n = Number(a[1]); const rf = a[a.indexOf("--result-file") + 1];
appendFileSync(${JSON.stringify(h.launches)}, n + "\\n");
appendFileSync(${JSON.stringify(h.lanePidFile)}, process.pid + "\\n");
// #4503: a stub whose test run is gone (work dir removed) or that outlived its bound exits instead of polling forever.
const born = Date.now();
const t = setInterval(() => { if (!existsSync(${JSON.stringify(work)}) || Date.now() - born > ${LANE_MAX_MS}) process.exit(0);
  if (!existsSync(${JSON.stringify(h.release)})) return; clearInterval(t);
  writeFileSync(rf + ".tmp", JSON.stringify({ terminalReason: "merged", pr: 100 + n, cost_usd: 0 })); renameSync(rf + ".tmp", rf); }, 20);
// Like run-issue's #4179 teardown: SIGTERM reports deferred run.interrupted.
process.once("SIGTERM", () => { writeFileSync(rf + ".tmp", JSON.stringify({ terminalReason: "deferred", code: "run.interrupted", detail: "interrupted by SIGTERM" })); renameSync(rf + ".tmp", rf); process.exit(143); });
`);
  h.daemonScript = join(work, "daemon.mjs");
  writeFileSync(h.daemonScript, `import { startDaemon, exitOnSignals } from ${JSON.stringify(new URL("./schedd.mjs", import.meta.url).href)};
import { runBatch } from ${JSON.stringify(new URL("../engine-cli.mjs", import.meta.url).href)};
const deps = { allowTmpfs: true, laneScript: ${JSON.stringify(stub)}, pollMs: 30, orchestration: { breaker: null, maxDeferrals: 3 }, io: { gh: async () => "o/r\\n" },
  leanIo: { gh: async (a) => a.includes("milestone") ? JSON.stringify({ milestone: null }) : a[0] === "repo" ? "main\\n" : JSON.stringify({ url: "https://github.com/o/r/issues/" + a[2], state: "OPEN", body: a[2] === "3" ? "Depends on #1" : "", labels: [] }),
    git: async (a) => (a[0] === "ls-remote" ? "abc\\trefs/heads/staging\\n" : "") } };
const d = await startDaemon({ runBatch: (a) => runBatch({ ...a, daemon: true, deps }), idleMs: 600000 });
if (!d.running) process.exit(3);
exitOnSignals(d); // the forgedock schedd handler (#4454)
await d.closed;
`);
  h.env = { ...process.env, FORGEDOCK_SCHED_DIR: h.sched, FORGEDOCK_BATCH_DIR: h.root, FORGEDOCK_LIMITS_FILE: join(work, "limits.json") };
  h.daemon = async () => {
    const before = existsSync(scheddPaths(h.sched).lock) ? readFileSync(scheddPaths(h.sched).lock, "utf8") : null;
    const out = openSync(h.log, "a");
    let child;
    try { child = spawn(process.execPath, [h.daemonScript], { env: h.env, stdio: ["ignore", out, out] }); } finally { closeSync(out); }
    h.procs.push(child);
    await until(() => existsSync(scheddPaths(h.sched).sock) && existsSync(scheddPaths(h.sched).lock) && readFileSync(scheddPaths(h.sched).lock, "utf8") === String(child.pid) && readFileSync(scheddPaths(h.sched).lock, "utf8") !== before);
    // Wait for the socket to accept.
    for (let i = 0; i < 100; i++) { try { (await connectDaemon({ dir: h.sched, spawnDaemon: null })).destroy(); break; } catch { await new Promise((r) => setTimeout(r, 30)); } }
    return child;
  };
  h.client = { scheddDir: h.sched, spawnDaemon: null };
  // A forge.yaml with host admission off, so a test that needs N live lanes does not depend on this host's free memory/cores
  // (liveLaneCap derives the cap from them). Run the clients from h.work via h.inWork to use it.
  writeFileSync(join(work, "forge.yaml"), "engine:\n  admission_enabled: false\n");
  h.inWork = async (fn) => { const prev = process.cwd(); process.chdir(work); try { return await fn(); } finally { process.chdir(prev); } };
  // #5204: a whole-test h.inWork for tests that start clients in the background (and a child client); cleanup restores the cwd.
  h.enter = () => { h.prevCwd ??= process.cwd(); process.chdir(work); };
  h.launched = () => readFileSync(h.launches, "utf8").trim().split("\n").filter(Boolean).map(Number).sort();
  h.lanePids = () => listBatches(h.root).flatMap((id) => Object.values(openBatch(h.root, id).store.load()?.running ?? {}).map((r) => r.pid).filter(Boolean));
  h.stubPids = () => (existsSync(h.lanePidFile) ? readFileSync(h.lanePidFile, "utf8").trim().split("\n").filter(Boolean).map(Number) : []);
  h.reap = () => {
    for (const p of h.procs) { try { p.kill("SIGKILL"); } catch { /* gone */ } }
    for (const pid of h.stubPids()) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  };
  h.cleanup = async () => {
    if (h.prevCwd) { process.chdir(h.prevCwd); h.prevCwd = undefined; }
    if (existsSync(h.work)) writeFileSync(h.release, "");
    h.reap();
    await until(() => h.stubPids().every((pid) => !isLaneAlive(pid, null)), 5000).catch(() => {});
  };
  return h;
}

describe("schedd host scheduler (#4192)", () => {
  // The client and the daemon both resolve the batch root from FORGEDOCK_BATCH_DIR.
  const withRoot = async (h, fn) => {
    const prev = process.env.FORGEDOCK_BATCH_DIR;
    process.env.FORGEDOCK_BATCH_DIR = h.root;
    try { return await fn(); } finally { if (prev === undefined) delete process.env.FORGEDOCK_BATCH_DIR; else process.env.FORGEDOCK_BATCH_DIR = prev; }
  };

  it("writes a heartbeat that advances, reports lastTick in status and removes it on a clean close (#4780)", async () => {
    const h = host();
    try {
      const child = await h.daemon();
      await until(() => readHeartbeat(h.sched) !== null, 30000);
      const first = readHeartbeat(h.sched);
      assert.equal(first.pid, child.pid);
      const st = await request(await connectDaemon({ dir: h.sched, spawnDaemon: null }), { op: "status" });
      assert.ok(Number.isFinite(st.lastTick) && st.lastTick >= first.ts);
      child.kill("SIGTERM");
      await until(() => readHeartbeat(h.sched) === null && !existsSync(scheddPaths(h.sched).lock), 30000);
    } finally { await h.cleanup(); }
  });

  it("one daemon hosts every batch: registry slots are the daemon's, its RSS stays ≤ 150 MB, set-parallel goes through it", async () => {
    const h = host();
    try {
      const d = await h.daemon();
      const submit = (issues) => orchestrateFromCli([...issues, "--parallel", "2", "--repo", "o/r", "--no-prefilter"], h.client);
      // One capture for the three concurrent clients (console.log is process-wide).
      const all = capture(() => h.inWork(() => Promise.all([submit(["1", "2"]), submit(["4"]), submit(["5"])])));
      await until(() => h.launched().length === 4 && h.lanePids().length === 4);
      const reg = JSON.parse(readFileSync(join(h.sched, "registry.json"), "utf8"));
      assert.equal(Object.keys(reg.slots).length, 4);
      for (const s of Object.values(reg.slots)) assert.equal(s.pid, d.pid, "every lane slot belongs to the one daemon");
      const st = await request(await connectDaemon({ dir: h.sched, spawnDaemon: null }), { op: "status" });
      assert.equal(st.pid, d.pid);
      assert.equal(st.batches.length, 3);
      const rssKb = Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${d.pid}/status`, "utf8"))[1]);
      assert.ok(rssKb <= 150 * 1024, `daemon RSS ${rssKb} kB hosting 3 batches`);
      writeFileSync(h.release, "");
      const { res: done, lines } = await all;
      assert.deepEqual(done.map((res) => res.rows.map((r) => [r.issue, r.outcome, r.pr])), [[[1, "merged", 101], [2, "merged", 102]], [[4, "merged", 104]], [[5, "merged", 105]]]);
      assert.ok(lines.some((l) => /^#1 → merged$/.test(l)), "rows stream to the client");
      for (const res of done) assert.ok(lines.some((l) => l.includes(formatTable(res.rows))), "each report table is printed");
      const id = done[0].batch;
      await withRoot(h, () => capture(() => orchestrateFromCli(["--set-parallel", id, "5"], h.client)));
      assert.equal(openBatch(h.root, id).readParallel(), 5);
    } finally { await h.cleanup(); }
  });

  it("#5964 a hosted clear-breaker not acked within its wait answers pending, and the request is still honoured by the runner (never dropped)", async () => {
    const h = host();
    try {
      await h.daemon();
      const all = capture(() => h.inWork(() => orchestrateFromCli(["1", "2", "--parallel", "1", "--repo", "o/r", "--no-prefilter"], h.client)));
      await until(() => h.launched().length === 1 && h.lanePids().length === 1);
      const [id] = listBatches(h.root);
      const b = openBatch(h.root, id);
      // a 1 ms wait only polls the ack once, so the reply is pending unless the runner happened to ack in that instant: retry until it does not
      let r = null;
      for (let i = 0; i < 40 && !r?.pending; i++) r = await request(await connectDaemon({ dir: h.sched, spawnDaemon: null }), { op: "clear-breaker", id, waitMs: 1 }, undefined, { timeoutMs: 20000 });
      assert.deepEqual({ hosted: r.hosted, acknowledged: r.acknowledged, pending: r.pending }, { hosted: true, acknowledged: false, pending: true });
      // the old code deleted the request here and rewrote state.json, so no ack would ever follow
      await until(() => b.readClearBreakerAck() && !existsSync(join(h.root, id, "clear-breaker")));
      writeFileSync(h.release, "");
      await all;
    } finally { await h.cleanup(); }
  });

  it("#5964 cli prints pending message when the hosted runner has not acked within its wait", async () => {
    const h = host();
    try {
      await h.daemon();
      const all = capture(() => h.inWork(() => orchestrateFromCli(["1", "2", "--parallel", "1", "--repo", "o/r", "--no-prefilter"], h.client)));
      await until(() => h.launched().length === 1 && h.lanePids().length === 1);
      const [id] = listBatches(h.root);
      const lines = []; let r = null;
      for (let i = 0; i < 40 && !r?.pending; i++) { lines.length = 0; r = await runBatch({ argv: ["--clear-breaker", id], deps: { batchRoot: h.root, scheddDir: h.sched, pollMs: 1 }, sink: { line: (l) => lines.push(l) } }); }
      assert.equal(r.pending, true);
      assert.match(lines[0], /pending: the runner will clear it on its next pass/);
      assert.doesNotMatch(lines[0], /did not acknowledge/);
      writeFileSync(h.release, "");
      await all;
    } finally { await h.cleanup(); }
  });

  it("#5947 clear-breaker on a hosted batch reaches the live runner, which acknowledges it (no daemon restart)", async () => {
    const h = host();
    try {
      const d = await h.daemon();
      const all = capture(() => h.inWork(() => orchestrateFromCli(["1", "2", "--parallel", "1", "--repo", "o/r", "--no-prefilter"], h.client)));
      await until(() => h.launched().length === 1 && h.lanePids().length === 1);
      const [id] = listBatches(h.root);
      const r = await request(await connectDaemon({ dir: h.sched, spawnDaemon: null }), { op: "clear-breaker", id }, undefined, { timeoutMs: 20000 });
      assert.equal(r.type, "ok");
      assert.equal(r.hosted, true);
      assert.equal(r.acknowledged, true, "the hosted runner consumed the request and acked");
      assert.equal(openBatch(h.root, id).readClearBreakerAck().cleared, false, "no breaker was tripped");
      assert.equal(existsSync(join(h.root, id, "clear-breaker")), false, "the request file is consumed");
      assert.equal((await request(await connectDaemon({ dir: h.sched, spawnDaemon: null }), { op: "status" })).pid, d.pid, "same daemon");
      writeFileSync(h.release, "");
      await all;
    } finally { await h.cleanup(); }
  });

  it("a client that disconnects does not stop the batch; --resume reattaches, and replays the report once done", async () => {
    const h = host(); h.enter(); // admission off: this test needs >1 concurrent local lane on any host
    try {
      await h.daemon();
      const clientScript = join(h.work, "client.mjs");
      writeFileSync(clientScript, `import { orchestrateFromCli } from ${JSON.stringify(new URL("../engine-cli.mjs", import.meta.url).href)};
await orchestrateFromCli(["1", "2", "--parallel", "2", "--repo", "o/r", "--no-prefilter"], { scheddDir: ${JSON.stringify(h.sched)}, spawnDaemon: null });
`);
      const client = spawn(process.execPath, [clientScript], { env: h.env, stdio: "ignore" });
      h.procs.push(client);
      const exited = new Promise((r) => client.on("exit", r));
      await until(() => h.launched().length === 2 && h.lanePids().length === 2);
      client.kill("SIGKILL");
      await exited;
      const [id] = listBatches(h.root);
      for (const pid of h.lanePids()) assert.equal(isLaneAlive(pid, null), true, "lanes outlive the client");
      const attached = capture(() => orchestrateFromCli(["--resume", id], h.client));
      setTimeout(() => writeFileSync(h.release, ""), 200);
      const { res } = await attached;
      assert.deepEqual(res.rows.map((r) => [r.issue, r.outcome, r.pr]), [[1, "merged", 101], [2, "merged", 102]]);
      assert.deepEqual(h.launched(), [1, 2], "no lane relaunched");
      // Finished: the report is replayed from report.json, nothing runs again.
      const again = await capture(() => orchestrateFromCli(["--resume", id], h.client));
      assert.deepEqual(again.res.rows, res.rows);
      assert.ok(again.lines.join("\n").includes(formatTable(res.rows)));
      assert.deepEqual(h.launched(), [1, 2]);
    } finally { await h.cleanup(); }
  });

  it("a daemon restart resumes the batch from state and re-adopts its live lanes without duplicate launches", async () => {
    const h = host(); h.enter(); // admission off: this test needs >1 concurrent local lane on any host
    try {
      const d1 = await h.daemon();
      const first = capture(() => orchestrateFromCli(["1", "2", "3", "--parallel", "2", "--repo", "o/r", "--no-prefilter"], h.client)).then(() => null, (e) => e);
      await until(() => h.launched().length === 2 && h.lanePids().length === 2);
      const lanes = h.lanePids();
      const d1exit = new Promise((r) => d1.on("exit", r));
      d1.kill("SIGKILL");
      await d1exit;
      assert.match(String((await first)?.message), /--resume/, "the client is told how to reattach");
      for (const pid of lanes) assert.equal(isLaneAlive(pid, null), true, "lanes outlive the daemon");
      const [id] = listBatches(h.root);
      await h.daemon(); // takes over the dead daemon's lock and socket, resumes the batch
      const attached = capture(() => orchestrateFromCli(["--resume", id], h.client));
      setTimeout(() => writeFileSync(h.release, ""), 200);
      const { res } = await attached;
      assert.deepEqual(res.rows.map((r) => [r.issue, r.outcome, r.pr]), [[1, "merged", 101], [2, "merged", 102], [3, "merged", 103]]);
      assert.deepEqual(h.launched(), [1, 2, 3], "adopted, not relaunched");
      assert.deepEqual(openBatch(h.root, id).store.load().running, {});
    } finally { await h.cleanup(); }
  });

  it("#4408: --add and --resume <id> N add issues to the live batch (no second batch); an unhosted finished batch runs its adds on --resume", async () => {
    const h = host();
    try {
      await h.daemon();
      const client = { ...h.client, io: { gh: async (a) => (a[0] === "issue" ? JSON.stringify({ state: a[2] === "9" ? "CLOSED" : "OPEN" }) : "o/r\n") } };
      const { res } = await withRoot(h, () => h.inWork(() => capture(async () => {
        const first = orchestrateFromCli(["1", "--parallel", "3", "--repo", "o/r", "--no-prefilter"], h.client);
        await until(() => h.launched().length === 1 && h.lanePids().length === 1);
        const [id] = listBatches(h.root);
        const add = await orchestrateFromCli(["--add", id, "2", "1", "x", "9"], client);
        assert.deepEqual(add.added, [2]);
        assert.deepEqual(add.skipped.map((x) => [x.issue, x.reason]).sort(), [[1, "already in batch"], [9, "closed"], ["x", "not an integer"]]);
        await until(() => h.launched().includes(2));
        const resumed = orchestrateFromCli(["--resume", id, "4"], client);
        await until(() => h.launched().includes(4));
        assert.deepEqual(listBatches(h.root), [id], "no second batch");
        writeFileSync(h.release, "");
        const [done] = await Promise.all([first, resumed]);
        assert.deepEqual(done.rows.map((r) => [r.issue, r.outcome]), [[1, "merged"], [2, "merged"], [4, "merged"]]);
        // Finished and no longer hosted: the add is persisted and the next --resume runs it instead of replaying the report.
        const later = await orchestrateFromCli(["--add", id, "6"], client);
        assert.deepEqual(later.added, [6]);
        const again = await orchestrateFromCli(["--resume", id], client);
        assert.deepEqual(again.rows.map((r) => [r.issue, r.outcome]), [[1, "merged"], [2, "merged"], [4, "merged"], [6, "merged"]]);
        return done;
      })));
      assert.equal(res.rows.length, 3);
      assert.deepEqual(h.launched(), [1, 2, 4, 6], "each issue launched once");
    } finally { await h.cleanup(); }
  });

  it("#4550: --requeue on a finished batch with a report reopens it through the daemon and runs the issue again; --add still skips it", async () => {
    const h = host();
    try {
      await h.daemon();
      const client = { ...h.client, io: { gh: async (a) => (a[0] === "issue" ? JSON.stringify({ state: "OPEN", labels: [] }) : "o/r\n") } };
      await withRoot(h, () => capture(async () => {
        writeFileSync(h.release, "");
        const first = await orchestrateFromCli(["1", "--parallel", "2", "--repo", "o/r", "--no-prefilter"], h.client);
        assert.deepEqual(first.rows.map((r) => [r.issue, r.outcome]), [[1, "merged"]]);
        const [id] = listBatches(h.root);
        const b = openBatch(h.root, id);
        // The lane ended needs-human and the operator decided it: the finished batch holds that terminal row.
        b.store.save({ ...b.store.load(), results: { 1: { issue: 1, outcome: "needs-human", pr: null, cost_usd: 0, minutes: 0 } } });
        const rep = b.readReport();
        b.writeReport({ ...rep, rows: [{ issue: 1, outcome: "needs-human" }] });
        assert.deepEqual((await orchestrateFromCli(["--add", id, "1"], client)).skipped.map((x) => x.reason), ["already in batch"]);
        const res = await orchestrateFromCli(["--requeue", id, "1", "--reason", "decided"], client);
        assert.deepEqual(res.requeued, [1]);
        await until(() => h.launched().length === 2);
        await until(() => b.store.load()?.results?.[1]?.outcome === "merged" && b.readReport()?.rows?.[0]?.outcome === "merged");
        assert.deepEqual(listBatches(h.root), [id], "no second batch");
        assert.equal(b.readReport().rows[0].requeued.reason, "decided");
      }));
    } finally { await h.cleanup(); }
  });

  it("#5000: add to a finished unhosted batch reopens it through the daemon and runs the new issue", async () => {
    const h = host();
    try {
      await h.daemon();
      const client = { ...h.client, io: { gh: async (a) => (a[0] === "issue" ? JSON.stringify({ state: "OPEN", labels: [] }) : "o/r\n") } };
      await withRoot(h, () => capture(async () => {
        writeFileSync(h.release, "");
        await orchestrateFromCli(["1", "--parallel", "2", "--repo", "o/r", "--no-prefilter"], h.client);
        const [id] = listBatches(h.root);
        const b = openBatch(h.root, id);
        const res = await orchestrateFromCli(["--add", id, "6"], client);
        assert.deepEqual(res.added, [6]);
        assert.equal(res.reopened, true, "the finished batch is hosted again");
        await until(() => h.launched().includes(6));
        await until(() => b.store.load()?.results?.[6]?.outcome === "merged");
        assert.deepEqual(listBatches(h.root), [id], "no second batch");
      }));
    } finally { await h.cleanup(); }
  });

  it("#6526: live runner claim: add does not reopen a batch a foreground runner owns; a dead claim still reopens", async () => {
    const h = host();
    try {
      await h.daemon();
      const client = { ...h.client, io: { gh: async (a) => (a[0] === "issue" ? JSON.stringify({ state: "OPEN", labels: [] }) : "o/r\n") } };
      await withRoot(h, () => capture(async () => {
        writeFileSync(h.release, "");
        await orchestrateFromCli(["1", "--parallel", "2", "--repo", "o/r", "--no-prefilter"], h.client);
        const [id] = listBatches(h.root);
        const b = openBatch(h.root, id);
        const claim = { pid: process.ppid, host: (await import("node:os")).hostname(), script: null, startedAt: Date.now() };
        writeFileSync(join(b.dir, "runner"), JSON.stringify(claim));
        const res = await orchestrateFromCli(["--add", id, "6"], client);
        assert.deepEqual(res.added, [6]);
        assert.equal(res.reopened, false, "a live runner drains the add file itself");
        assert.ok(!h.launched().includes(6), "no second dispatcher launched it");
        writeFileSync(join(b.dir, "runner"), JSON.stringify({ ...claim, pid: 2 ** 22 + 12345 }));
        const rq = await orchestrateFromCli(["--add", id, "7"], client);
        assert.equal(rq.reopened, true, "a dead claim does not block the reopen");
      }));
    } finally { await h.cleanup(); }
  });

  it("#4917: a held (pending) issue is flagged unhosted by status once its report is gone; --requeue re-hosts it and says so", async () => {
    const h = host();
    try {
      await h.daemon();
      const client = { ...h.client, io: { gh: async (a) => (a[0] === "issue" ? JSON.stringify({ state: "OPEN", labels: [] }) : "o/r\n") } };
      await withRoot(h, () => capture(async () => {
        const run = orchestrateFromCli(["1", "2", "--parallel", "1", "--repo", "o/r", "--no-prefilter"], h.client);
        await until(() => h.launched().length === 1 && listBatches(h.root).length === 1);
        const [id] = listBatches(h.root);
        const b = openBatch(h.root, id);
        b.holdIssues([2]);
        writeFileSync(h.release, "");
        const res = await run;
        assert.equal(res.rows.find((r) => r.issue === 2).outcome, "held");
        assert.deepEqual(b.pendingIssues(), [2]);
        b.clearReport(); // a batch finalised before the fix, or one never resumed
        const st = await request(await connectDaemon({ dir: h.sched, spawnDaemon: null }), { op: "status" });
        assert.deepEqual(st.unhosted, [{ id, pending: [2] }]);
        // finalised by an older version: a report plus unapplied requeue entries still reopens, and the CLI says so
        b.releaseIssues([2]);
        b.store.save({ ...b.store.load(), results: { ...b.store.load().results, 1: { issue: 1, outcome: "needs-human", pr: null, cost_usd: 0, minutes: 0 } } });
        b.writeReport({ rows: [{ issue: 1, outcome: "needs-human" }] });
        const rq = await capture(() => orchestrateFromCli(["--requeue", id, "1"], client));
        assert.deepEqual(rq.res.requeued, [1]);
        assert.ok(rq.lines.some((l) => l.includes("reopened and hosted by the schedd")), rq.lines.join("\n"));
      }));
    } finally { await h.cleanup(); }
  });

  it("#4376: --cancel stops one batch (its lane torn down, the rest held, report written); the other batch and the daemon run on", async () => {
    const h = host(); h.enter(); // admission off: this test needs >1 concurrent local lane on any host
    try {
      const d = await h.daemon();
      await withRoot(h, () => capture(async () => {
        const a = orchestrateFromCli(["1", "2", "--parallel", "1", "--repo", "o/r", "--no-prefilter"], h.client);
        await until(() => h.launched().length === 1 && h.lanePids().length === 1);
        const [idA] = listBatches(h.root);
        const b = orchestrateFromCli(["5", "--parallel", "1", "--repo", "o/r", "--no-prefilter"], h.client);
        await until(() => h.launched().includes(5) && h.lanePids().length === 2);
        const idB = listBatches(h.root).find((x) => x !== idA);
        const res = await orchestrateFromCli(["--cancel", idA], h.client);
        assert.deepEqual(res, { ok: true, batch: idA, cancelled: true });
        const doneA = await a;
        assert.deepEqual(doneA.rows.map((r) => [r.issue, r.outcome, r.detail]), [[1, "held", "cancelled by operator"], [2, "held", "cancelled by operator"]]);
        assert.ok(openBatch(h.root, idA).readReport(), "the cancelled batch wrote its report");
        assert.deepEqual(h.launched(), [1, 5], "#2 never launched");
        const st = await request(await connectDaemon({ dir: h.sched, spawnDaemon: null }), { op: "status" });
        assert.equal(st.pid, d.pid, "the daemon kept running");
        assert.deepEqual(st.batches.map((x) => x.id), [idB]);
        writeFileSync(h.release, "");
        const doneB = await b;
        assert.deepEqual(doneB.rows.map((r) => [r.issue, r.outcome]), [[5, "merged"]]);
        const again = await orchestrateFromCli(["--cancel", idA], h.client);
        assert.equal(again.cancelled, false, "a finished batch is left alone");
        await assert.rejects(orchestrateFromCli(["--cancel", "nope"], h.client), /no batch nope/);
      }));
    } finally { await h.cleanup(); }
  });

  it("#4592: --hold keeps #2 from running on a live batch; --resume <id> 2 after a cancel re-admits it", async () => {
    const h = host();
    try {
      await h.daemon();
      await withRoot(h, () => capture(async () => {
        const first = orchestrateFromCli(["1", "2", "--parallel", "1", "--repo", "o/r", "--no-prefilter"], h.client);
        await until(() => h.launched().length === 1 && h.lanePids().length === 1);
        const [id] = listBatches(h.root);
        const b = openBatch(h.root, id);
        const held = await orchestrateFromCli(["--hold", id, "2", "x"], h.client);
        assert.deepEqual(held.changed, [2]);
        assert.deepEqual(b.readHeld(), [2]);
        await assert.rejects(orchestrateFromCli(["--hold", id], h.client), /usage/);
        await assert.rejects(orchestrateFromCli(["--release", "nope", "2"], h.client), /no batch nope/);
        const res = await orchestrateFromCli(["--cancel", id], h.client);
        assert.equal(res.cancelled, true);
        const cancelled = await first;
        assert.deepEqual(cancelled.rows.map((r) => [r.issue, r.outcome]), [[1, "held"], [2, "held"]]);
        assert.deepEqual(b.readHeld(), [2], "the hold survives the cancel");
        // The issue's case: a resume naming the issue re-admits it (it used to print `skipped #2 (already in batch)`).
        const io = { gh: async (x) => (x[0] === "issue" ? JSON.stringify({ state: "OPEN" }) : "o/r\n") };
        const resumed = orchestrateFromCli(["--resume", id, "2"], { ...h.client, io });
        await until(() => b.readCancel() === null && b.readHeld().length === 0);
        setTimeout(() => writeFileSync(h.release, ""), 300);
        const done = await resumed;
        assert.deepEqual(done.rows.map((r) => [r.issue, r.outcome]), [[1, "merged"], [2, "merged"]]);
      }));
    } finally { await h.cleanup(); }
  });

  it("#4481: a batch cancelled through the daemon is not resumed by a schedd restart", async () => {
    const h = host();
    try {
      const statusIds = async () => (await request(await connectDaemon({ dir: h.sched, spawnDaemon: null }), { op: "status" })).batches.map((x) => x.id);
      const kill = async (d) => { const gone = new Promise((r) => d.on("exit", r)); d.kill("SIGKILL"); await gone; };
      let d = await h.daemon();
      await withRoot(h, () => capture(async () => {
        const a = orchestrateFromCli(["1", "2", "--parallel", "1", "--repo", "o/r", "--no-prefilter"], h.client);
        await until(() => h.launched().length === 1 && h.lanePids().length === 1);
        const [idA] = listBatches(h.root);
        assert.equal((await orchestrateFromCli(["--cancel", idA], h.client)).cancelled, true);
        await a;
        await kill(d);
        d = await h.daemon();
        await new Promise((r) => setTimeout(r, 300));
        assert.deepEqual(await statusIds(), [], "the restarted daemon hosts no cancelled batch");
        assert.deepEqual(h.launched(), [1]);
      }));
    } finally { await h.cleanup(); }
  });

  it("single instance: a live daemon keeps its lock; a dead owner's lock and socket are taken over", async () => {
    const h = host();
    try {
      const d = await h.daemon();
      const second = await startDaemon({ dir: h.sched, root: h.root, runBatch: async () => ({}), log: () => {}, resumeOnStart: false });
      assert.deepEqual(second, { running: false, owner: d.pid });
      const dexit = new Promise((r) => d.on("exit", r));
      d.kill("SIGKILL");
      await dexit;
      assert.ok(existsSync(scheddPaths(h.sched).lock) && existsSync(scheddPaths(h.sched).sock), "stale lock and socket left behind");
      const third = await startDaemon({ dir: h.sched, root: h.root, runBatch: async () => ({}), log: () => {}, resumeOnStart: false });
      try {
        assert.equal(third.running, true);
        const st = await request(await connectDaemon({ dir: h.sched, spawnDaemon: null }), { op: "status" });
        assert.equal(st.pid, process.pid);
      } finally { await third.close(); }
      assert.equal(existsSync(scheddPaths(h.sched).lock), false, "lock released on close");
    } finally { await h.cleanup(); }
  });

  it("#4917: a batch that ends unreported with a deferred issue waiting is re-hosted by the running daemon once its retry-at is near", async () => {
    const dir = tmpDir("schedd-rehost-"), root = join(dir, "batches"), id = "b20261031-000000-4917";
    const calls = [];
    const runBatch = async ({ argv, sink }) => {
      calls.push(argv);
      const b = openBatch(root, id);
      if (argv[0] !== "--resume") {
        b.writePlan({ daemon: true, repo: "o/r" });
        b.store.save({ v: 1, order: [1], results: {}, running: {}, pending: [1], notBefore: { 1: Date.now() + 1200 } });
      } else b.store.save({ ...b.store.load(), pending: [], results: { 1: { issue: 1, outcome: "merged" } } });
      sink.batch({ id, dir: b.dir });
      return {};
    };
    const d = await startDaemon({ dir, root, runBatch, log: () => {}, resumeOnStart: false });
    try {
      await request(await connectDaemon({ dir, spawnDaemon: null }), { op: "submit", argv: ["1"], cwd: dir, env: {} });
      await until(() => calls.length === 2, 8000);
      assert.deepEqual(calls[1], ["--resume", id]);
    } finally { await d.close(); }
  });

  it("#5242: an add that lands while the runner is past its dispatch loop is dispatched by a re-host, not left for a manual --resume", async () => {
    for (const drains of [true, false]) {
      const dir = tmpDir("schedd-tail-add-"), root = join(dir, "batches"), id = "b20261108-000000-5242";
      const calls = [];
      let release;
      const gate = new Promise((r) => { release = r; });
      const runBatch = async ({ argv, sink }) => {
        calls.push(argv);
        const b = openBatch(root, id);
        if (argv[0] !== "--resume") {
          b.writePlan({ daemon: true, repo: "o/r" });
          b.store.save({ v: 1, order: [1], results: { 1: { issue: 1, outcome: "merged" } }, running: {}, pending: [] });
          sink.batch({ id, dir: b.dir });
          await gate; // the run's tail: hosted, no longer draining adds
        } else {
          sink.batch({ id, dir: b.dir });
          if (drains) b.store.save({ ...b.store.load(), order: [1, 6], results: { 1: { issue: 1, outcome: "merged" }, 6: { issue: 6, outcome: "merged" } } });
        }
        return {};
      };
      const d = await startDaemon({ dir, root, runBatch, log: () => {}, resumeOnStart: false });
      try {
        const submitted = request(await connectDaemon({ dir, spawnDaemon: null }), { op: "submit", argv: ["1"], cwd: dir, env: {} }).catch(() => {}); // streams until the run ends
        await until(() => calls.length === 1 && openBatch(root, id).readPlan());
        const res = await request(await connectDaemon({ dir, spawnDaemon: null }), { op: "add", id, issues: [6] });
        assert.deepEqual(res.added, [6]);
        assert.equal(res.reopened, false, "the runner still counts as hosted");
        release();
        await submitted;
        await until(() => calls.length === 2, 8000);
        assert.deepEqual(calls[1], ["--resume", id]);
        await new Promise((r) => setTimeout(r, 300));
        assert.equal(calls.length, 2, drains ? "drained: no further re-host" : "an add that cannot drain does not loop");
      } finally { release(); await d.close(); }
    }
  });

  it("#5314: a batch whose runner is gone with ready issues pending is re-hosted by the watchdog; a runner that dispatches nothing raises one alert", async () => {
    const dir = tmpDir("schedd-stall-"), root = join(dir, "batches"), id = "b20261104-052317-5314";
    const calls = [];
    const b = openBatch(root, id);
    b.writePlan({ daemon: true, repo: "o/r", created: new Date(Date.now() - 90 * 60000).toISOString() });
    b.store.save({ v: 1, order: [1], results: {}, running: {}, pending: [1], parallel: 2 });
    const old = new Date(Date.now() - 30 * 60000);
    utimesSync(join(b.dir, "state.json"), old, old);
    const runBatch = async ({ argv, sink }) => { calls.push(argv); sink.batch({ id, dir: b.dir }); return await new Promise(() => {}); }; // a wedged runner
    const d = await startDaemon({ dir, root, runBatch, log: () => {}, resumeOnStart: false, stallCheckMs: 50, stallMin: 10 });
    try {
      await until(() => calls.length === 1, 8000);
      assert.deepEqual(calls[0], ["--resume", id], "re-hosted without operator action");
      await until(() => existsSync(join(b.dir, "first-hour.json")), 8000);
      utimesSync(join(b.dir, "state.json"), old, old); // the wedged runner still dispatched nothing
      await until(() => existsSync(join(b.dir, "health.json")) && readFileSync(join(b.dir, "health.json"), "utf8").includes("dispatch-stalled"), 8000);
      assert.equal(calls.length, 1, "a hosted runner is not re-hosted again");
    } finally { await d.close(); }
  });

  it("#6696: an unconsumed-input stall on a hosted batch persists across ticks (not raised then cleared in the same tick)", async () => {
    const dir = tmpDir("schedd-unrun6696-"), root = join(dir, "batches"), id = "b20261206-042735-6696", lines = [];
    const b = openBatch(root, id);
    b.writePlan({ daemon: true, repo: "o/r", created: new Date().toISOString() });
    b.store.save({ v: 1, order: [1], results: {}, running: { 1: {} }, pending: [], parallel: 2 });
    writeFileSync(join(b.dir, "add"), "[5]\n");
    const old = new Date(Date.now() - 60000);
    utimesSync(join(b.dir, "add"), old, old);
    const runBatch = async ({ sink }) => { sink.batch({ id, dir: b.dir }); return await new Promise(() => {}); }; // a hosted runner that never consumes the add
    const d = await startDaemon({ dir, root, runBatch, log: (m) => lines.push(m), resumeOnStart: false, stallCheckMs: 50, unrunStaleMs: 1 });
    try {
      await until(() => existsSync(join(b.dir, "health.json")) && readFileSync(join(b.dir, "health.json"), "utf8").includes("unconsumed"), 8000);
      await new Promise((r) => setTimeout(r, 400)); // several more ticks
      assert.ok(readFileSync(join(b.dir, "health.json"), "utf8").includes("unconsumed"), "the stall is still recorded");
      assert.ok(!lines.some((l) => /STALL CLEARED/.test(l)), "no raise/clear flap");
    } finally { await d.close(); }
  });

  it("R3: efficiencyTick reads forge.yaml from plan.cwd (not the daemon cwd) and spawns introspect there", async () => {
    const dir = tmpDir("schedd-slo-cwd-"), root = join(dir, "batches"), repo = join(dir, "repo"), id = "b20261126-000000-6025", ghCalls = [], spawned = [];
    mkdirSync(repo, { recursive: true });
    const b = openBatch(root, id);
    b.writePlan({ daemon: true, repo: "o/r", cwd: repo, created: new Date().toISOString() });
    b.store.save({ v: 1, order: [1], results: {}, running: {}, pending: [], parallel: 2 });
    b.writeReport({ done: true });
    const start = () => startDaemon({ dir, root, runBatch: async () => ({}), log: () => {}, resumeOnStart: false, stallCheckMs: 50, sloGh: async (a) => { ghCalls.push(a); return "[]"; }, introspect: (i, cwd) => spawned.push([i, cwd]) });
    writeFileSync(join(repo, "forge.yaml"), "orchestrate:\n  slo:\n    file_issues: false\n");
    let d = await start();
    try { await new Promise((r) => setTimeout(r, 600)); } finally { await d.close(); }
    assert.deepEqual(spawned, [], "file_issues false in plan.cwd is honored");
    assert.equal(ghCalls.length, 0);
    writeFileSync(join(repo, "forge.yaml"), "orchestrate:\n  slo:\n    file_issues: true\n");
    d = await start();
    try { await until(() => spawned.length === 1, 8000); } finally { await d.close(); }
    assert.deepEqual(spawned[0], [id, repo], "introspect runs on the batch repo");
  });

  it("#5938: a stored stall clears within one tick (STALL CLEARED) once the batch is at K; status shows running/K and the split; the watchdog verdict is healthy", async () => {
    const dir = tmpDir("schedd-stall-clear-"), root = join(dir, "batches"), id = "b20261122-000000-5938", lines = [];
    const b = openBatch(root, id);
    b.writePlan({ daemon: true, repo: "o/r", created: new Date(Date.now() - 90 * 60000).toISOString() });
    b.store.save({ v: 1, order: [1, 2, 3], results: {}, running: {}, pending: [1, 2, 3], parallel: 2 });
    const old = new Date(Date.now() - 30 * 60000);
    utimesSync(join(b.dir, "state.json"), old, old);
    assert.match(batchVerdicts(root, { windowMin: 10 })[0], /stalled/);
    writeFileSync(join(b.dir, "health.json"), JSON.stringify({ stall: { at: new Date().toISOString(), sig: "1,2,3", detail: "old" } }) + "\n");
    b.store.save({ v: 1, order: [1, 2, 3], results: {}, running: { 1: { startedAt: 1 }, 2: { startedAt: 1, remote: true } }, pending: [1, 2, 3], parallel: 2 });
    utimesSync(join(b.dir, "state.json"), old, old);
    const runBatch = async ({ sink }) => { sink.batch({ id, dir: b.dir }); return await new Promise(() => {}); };
    const d = await startDaemon({ dir, root, runBatch, log: (m) => lines.push(m), resumeOnStart: true, stallCheckMs: 50, stallMin: 10 });
    try {
      await until(() => !readFileSync(join(b.dir, "health.json"), "utf8").includes("stall\""), 8000);
      assert.match(readFileSync(join(b.dir, "batch.log"), "utf8"), /STALL CLEARED/);
      assert.equal(batchVerdicts(root, { windowMin: 10 })[0], `batch ${id}: healthy`);
      const st = await request(await connectDaemon({ dir, spawnDaemon: null }), { op: "status" });
      assert.deepEqual(st.batches.find((x) => x.id === id).lanes, { running: 2, k: 2, local: 1, remote: 1 });
    } finally { await d.close(); }
  });

  it("#5806: a hosted runner wedged in setup is re-hosted alone (decision logged, no daemon restart); the same stall again is healed again after the backoff, no alert (#6082)", async () => {
    const dir = tmpDir("schedd-stall-setup-"), root = join(dir, "batches"), id = "b20261121-000000-5806";
    const b = openBatch(root, id);
    b.writePlan({ daemon: true, repo: "o/r", created: new Date().toISOString() });
    b.store.save({ v: 1, phase: "setup", setup: { read: 0, total: 2 }, order: [1, 2], deps: {}, results: {}, running: {}, pending: [1, 2], parallel: 2 });
    const old = new Date(Date.now() - 10 * 60000);
    utimesSync(join(b.dir, "state.json"), old, old);
    const runBatch = async ({ sink, signal }) => { sink.batch({ id, dir: b.dir }); return await new Promise((_, rej) => signal.addEventListener("abort", () => rej(Object.assign(new Error("stopped"), { code: "batch.stopped" })))); }; // wedged in setup, ends when aborted
    const restarts = [], lines = [];
    const d = await startDaemon({ dir, root, runBatch: (a) => { restarts.push(id); return runBatch(a); }, log: (m) => lines.push(m), stallCheckMs: 50, stallMin: 0.001, rehostGapMin: 0.001 });
    try {
      await until(() => restarts.length === 2, 8000); // the start-up host, then the per-batch re-host
      assert.deepEqual(restarts, [id, id]);
      assert.ok(lines.some((l) => /FORGE:DECISION batch .+ stall-recovery: re-host the batch alone/.test(l)), lines.join("\n"));
      assert.equal(JSON.parse(readFileSync(join(b.dir, "health.json"), "utf8")).stallRecovery.action, "rehost");
      utimesSync(join(b.dir, "state.json"), old, old);
      await until(() => restarts.length >= 3, 8000);
      assert.equal(JSON.parse(readFileSync(join(b.dir, "health.json"), "utf8")).stallRecovery.count >= 2, true, "a second recovery is recorded");
      assert.doesNotMatch(readFileSync(join(b.dir, "batch.log"), "utf8"), /BATCH UNHEALTHY/, "no operator alert while self-heal has attempts left");
    } finally { await d.close(); }
  });

  it("#6471: a stalled hosted batch is re-hosted alone", async () => {
    const dir = tmpDir("schedd-stall-alone-"), root = join(dir, "batches"), ids = ["b20261121-000000-6471", "b20261121-000001-6471"];
    const old = new Date(Date.now() - 10 * 60000), signals = {}, hosts = {};
    for (const id of ids) {
      const b = openBatch(root, id);
      b.writePlan({ daemon: true, repo: "o/r", created: new Date().toISOString() });
      b.store.save({ v: 1, phase: "setup", setup: { read: 0, total: 2 }, order: [1, 2], deps: {}, results: {}, running: {}, pending: [1, 2], parallel: 2 });
      if (id === ids[0]) utimesSync(join(b.dir, "state.json"), old, old); // only the first batch is wedged
    }
    const runBatch = async ({ argv, sink, signal }) => {
      const id = argv.includes("--resume") ? argv[argv.indexOf("--resume") + 1] : ids[0];
      hosts[id] = (hosts[id] ?? 0) + 1; signals[id] = signal;
      sink.batch({ id, dir: openBatch(root, id).dir });
      return await new Promise((_, rej) => signal.addEventListener("abort", () => rej(Object.assign(new Error("stopped"), { code: "batch.stopped" }))));
    };
    const lines = [], d = await startDaemon({ dir, root, runBatch, log: (m) => lines.push(m), stallCheckMs: 50, stallMin: 0.001, rehostGapMin: 0.001 });
    try {
      await until(() => hosts[ids[0]] >= 2, 8000);
      assert.ok(lines.some((l) => /stall-recovery: re-host the batch alone.*diagnosis: /.test(l)), "the re-host logs why the admission loop was idle");
      assert.ok(JSON.parse(readFileSync(join(openBatch(root, ids[0]).dir, "health.json"), "utf8")).stallRecovery.diagnosis.cause, "the diagnosis is persisted");
      assert.ok(!signals[ids[1]].aborted, "the unrelated batch's runner is never aborted");
      assert.equal(hosts[ids[1]], 1, "the unrelated batch is not re-hosted");
      assert.ok(!lines.some((l) => /restarting to recover/.test(l)), "the daemon is not restarted");
    } finally { await d.close(); }
  });

  it("#6561: a re-host never starts a successor while the aborted runner is unsettled, and the old run's late cleanup keeps the live successor hosted", async () => {
    const dir = tmpDir("schedd-rehost-overlap-"), root = join(dir, "batches"), id = "b20261121-000000-6561";
    const b = openBatch(root, id);
    b.writePlan({ daemon: true, repo: "o/r", created: new Date().toISOString() });
    b.store.save({ v: 1, phase: "setup", setup: { read: 0, total: 2 }, order: [1, 2], deps: {}, results: {}, running: {}, pending: [1, 2], parallel: 2 });
    const old = new Date(Date.now() - 10 * 60000);
    utimesSync(join(b.dir, "state.json"), old, old);
    let starts = 0, live = 0, maxLive = 0, releaseFirst;
    const runBatch = async ({ sink, signal }) => {
      const n = ++starts;
      live++; maxLive = Math.max(maxLive, live);
      sink.batch({ id, dir: b.dir });
      try {
        if (n === 1) await new Promise((r) => { releaseFirst = r; }); // wedged: ignores its abort until released
        else await new Promise((_, rej) => signal.addEventListener("abort", () => rej(Object.assign(new Error("stopped"), { code: "batch.stopped" }))));
      } finally { live--; }
      throw Object.assign(new Error("stopped"), { code: "batch.stopped" });
    };
    const lines = [], d = await startDaemon({ dir, root, runBatch, log: (m) => lines.push(m), stallCheckMs: 50, stallMin: 0.001, stopMs: 300 });
    try {
      await until(() => lines.some((l) => /stall-recovery: re-host the batch alone/.test(l)));
      await new Promise((r) => setTimeout(r, 900)); // well past stopMs: the old runner is still unsettled
      assert.equal(starts, 1, "no successor while the aborted runner is still running");
      releaseFirst();
      await until(() => starts >= 2, 8000);
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(maxLive, 1, "never two runners for one batch");
      const st = await request(d.sock, { op: "status" }).catch(() => null);
      if (st?.batches) assert.ok(st.batches.some((x) => x.id === id), "the successor is still hosted after the old run's cleanup");
    } finally { releaseFirst?.(); await d.close(); }
  });

  it("#5806: an unhosted stalled batch whose pinned PATH lost gh/git/node is not resumed: it alerts with the probed cause", async () => {
    const dir = tmpDir("schedd-stall-env-"), root = join(dir, "batches"), id = "b20261121-000001-5806";
    const b = openBatch(root, id);
    b.writePlan({ daemon: true, repo: "o/r", created: new Date().toISOString(), env: { PATH: join(dir, "bogus") } });
    b.store.save({ v: 1, order: [1], results: {}, running: {}, pending: [1], parallel: 1 });
    const old = new Date(Date.now() - 10 * 60000);
    utimesSync(join(b.dir, "state.json"), old, old);
    const calls = [];
    const d = await startDaemon({ dir, root, runBatch: async ({ argv }) => { calls.push(argv); return await new Promise(() => {}); }, log: () => {}, resumeOnStart: false, stallCheckMs: 50, stallMin: 0.001, rehostGapMin: 0.001 });
    try {
      await until(() => existsSync(join(b.dir, "health.json")) && readFileSync(join(b.dir, "health.json"), "utf8").includes("probed: batch env"), 8000);
      assert.deepEqual(calls, [], "a resume would stall the same way");
      assert.match(JSON.parse(readFileSync(join(b.dir, "health.json"), "utf8")).stall.cause, /gh, git, node not resolvable on the batch env PATH/);
    } finally { await d.close(); }
  });

  it("#4917: a resume that leaves the waiting issue unadmitted (breaker tripped, retry-at passed) is not re-hosted again", async () => {
    const dir = tmpDir("schedd-rehost-loop-"), root = join(dir, "batches"), id = "b20261031-000000-4918";
    const calls = [];
    const runBatch = async ({ argv, sink }) => {
      calls.push(argv);
      const b = openBatch(root, id);
      // first run: deferred issue 1 waits 300 ms; every resume ends at once (a tripped breaker), leaving it pending with a past retry-at
      if (argv[0] !== "--resume") { b.writePlan({ daemon: true, repo: "o/r" }); b.store.save({ v: 1, order: [1], results: {}, running: {}, pending: [1], notBefore: { 1: Date.now() + 300 } }); }
      sink.batch({ id, dir: b.dir });
      return {};
    };
    const d = await startDaemon({ dir, root, runBatch, log: () => {}, resumeOnStart: false });
    try {
      await request(await connectDaemon({ dir, spawnDaemon: null }), { op: "submit", argv: ["1"], cwd: dir, env: {} });
      await until(() => calls.length >= 2, 8000);
      await new Promise((r) => setTimeout(r, 3500));
      assert.equal(calls.length, 2, `re-hosted ${calls.length - 1} times; a past retry-at the resume did not act on must not loop`);
    } finally { await d.close(); }
  });

  // #6197: an add that no resume consumed is retried by the watchdog once it is older than unrunStaleMs.
  const staleAddRun = async ({ tag, staleMs, ageMs, cancel = false, waitMs }) => {
    const dir = tmpDir(`schedd-stale-${tag}-`), root = join(dir, "batches"), id = `b20261031-000000-619${tag}`;
    const calls = [];
    const runBatch = async ({ argv, sink }) => {
      calls.push(argv);
      const b = openBatch(root, id);
      if (argv[0] !== "--resume") {
        b.writePlan({ daemon: true, repo: "o/r", created: new Date().toISOString() });
        b.store.save({ v: 1, order: [1], results: { 1: { terminalReason: "merged" } }, running: {}, pending: [] });
        b.writeReport({ done: true });
        writeFileSync(join(b.dir, "add"), "[2]\n");
        const old = new Date(Date.now() - ageMs);
        utimesSync(join(b.dir, "add"), old, old);
        if (cancel) b.requestCancel({ reason: "operator" });
      }
      sink.batch({ id, dir: b.dir });
      return {};
    };
    const d = await startDaemon({ dir, root, runBatch, log: () => {}, resumeOnStart: false, stallCheckMs: 50, unrunStaleMs: staleMs });
    try {
      await request(await connectDaemon({ dir, spawnDaemon: null }), { op: "submit", argv: ["1"], cwd: dir, env: {} });
      await new Promise((r) => setTimeout(r, waitMs));
      return calls.length;
    } finally { await d.close(); }
  };
  it("#6197: a reported batch whose add stayed unconsumed past the stale window is re-hosted again after the one-shot re-host", async () => {
    const n = await staleAddRun({ tag: "1", staleMs: 300, ageMs: 10_000, waitMs: 1500 });
    assert.ok(n >= 3, `initial + one-shot re-host + stale re-host; got ${n}`);
    assert.ok(n <= 10, `rate limited, not a loop; got ${n}`);
  });
  it("#6197: an add younger than the stale window gets only the one-shot re-host", async () => {
    assert.equal(await staleAddRun({ tag: "2", staleMs: 60_000, ageMs: 0, waitMs: 1000 }), 2);
  });
  it("#6197: a cancelled batch is never re-hosted for a stale add", async () => {
    assert.equal(await staleAddRun({ tag: "3", staleMs: 300, ageMs: 10_000, cancel: true, waitMs: 1000 }), 1);
  });

  it("#4917: a batch whose breaker tripped (not transport) is not re-hosted by the timer", async () => {
    const dir = tmpDir("schedd-rehost-brk-"), root = join(dir, "batches"), id = "b20261031-000000-4919";
    const calls = [];
    const runBatch = async ({ argv, sink }) => {
      calls.push(argv);
      const b = openBatch(root, id);
      b.writePlan({ daemon: true, repo: "o/r" });
      b.store.save({ v: 1, order: [1], results: {}, running: {}, pending: [1], notBefore: { 1: Date.now() + 300 }, breaker: { at: Date.now(), errors: 3 } });
      sink.batch({ id, dir: b.dir });
      return {};
    };
    const d = await startDaemon({ dir, root, runBatch, log: () => {}, resumeOnStart: false });
    try {
      await request(await connectDaemon({ dir, spawnDaemon: null }), { op: "submit", argv: ["1"], cwd: dir, env: {} });
      await new Promise((r) => setTimeout(r, 2000));
      assert.equal(calls.length, 1, "a tripped breaker holds the batch for an operator --resume");
    } finally { await d.close(); }
  });

  it("#6042: a batch whose breaker is environmental is re-hosted by the timer", async () => {
    const dir = tmpDir("schedd-rehost-env-"), root = join(dir, "batches"), id = "b20261031-000000-6042";
    const calls = [];
    const runBatch = async ({ argv, sink }) => {
      calls.push(argv);
      const b = openBatch(root, id);
      if (argv[0] !== "--resume") { b.writePlan({ daemon: true, repo: "o/r" }); b.store.save({ v: 1, order: [1], results: {}, running: {}, pending: [1], notBefore: { 1: Date.now() + 300 }, breaker: { at: Date.now(), errors: 3, environmental: true } }); }
      sink.batch({ id, dir: b.dir });
      return {};
    };
    const d = await startDaemon({ dir, root, runBatch, log: () => {}, resumeOnStart: false });
    try {
      await request(await connectDaemon({ dir, spawnDaemon: null }), { op: "submit", argv: ["1"], cwd: dir, env: {} });
      await until(() => calls.length >= 2, 8000);
      assert.equal(calls[1][0], "--resume");
    } finally { await d.close(); }
  });

  it("#4454: close() stops every hosted batch loop before releasing the lock; no batch admits a lane after close()", async () => {
    const dir = tmpDir("schedd-stop-"), root = join(dir, "batches"), lock = scheddPaths(dir).lock;
    const started = { a: [], b: [] }, stoppedWithLock = {};
    let releaseLane;
    const lane = new Promise((r) => { releaseLane = r; });
    // An unref'd cancellable sleep: a base without the stop cannot hang the test process on the 30-min requeue delay.
    const sleep = (ms, sig) => new Promise((r) => { const t = setTimeout(r, ms); t.unref(); sig?.addEventListener("abort", () => { clearTimeout(t); r(); }, { once: true }); });
    const runBatch = async ({ argv, sink, signal }) => {
      const id = argv[0];
      sink.batch({ id, dir: join(root, id) });
      try {
        return await orchestrate({ issues: id === "a" ? [1, 2] : [9], parallel: 1, readBody: async () => "", signal, sleep,
          runOne: async (n) => {
            started[id].push(n);
            if (n === 1) { await lane; return { terminalReason: "merged" }; } // a detached lane, still running at shutdown
            if (n === 9) return { terminalReason: "deferred", detail: `leased by x until ${new Date(Date.now() + 3600e3).toISOString()}` };
            return { terminalReason: "merged" };
          } });
      } finally { stoppedWithLock[id] = existsSync(lock); }
    };
    const d = await startDaemon({ dir, root, runBatch, log: () => {}, resumeOnStart: false });
    const submit = async (id) => request(await connectDaemon({ dir, spawnDaemon: null }), { op: "submit", argv: [id], cwd: dir, env: {} }).catch((e) => e);
    const clients = [submit("a"), submit("b")]; // each resolves (or rejects) once its connection ends
    await until(() => started.a.length === 1 && started.b.length === 1);
    await new Promise((r) => setTimeout(r, 100)); // b is asleep on its requeue delay
    const t0 = Date.now();
    await d.close();
    assert.ok(Date.now() - t0 < 3000, `close() took ${Date.now() - t0} ms`);
    assert.deepEqual(stoppedWithLock, { a: true, b: true }, "both batch loops stopped while the lock was still held");
    assert.equal(existsSync(lock), false, "lock released after the loops stopped");
    assert.equal(existsSync(scheddPaths(dir).sock), false);
    releaseLane();
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(started, { a: [1], b: [9] }, "no hosted batch admits a lane after close()");
    await Promise.all(clients);
  });

  it("#4454: close() waits at most stopMs for a batch that ignores the stop, then releases the lock", async () => {
    const dir = tmpDir("schedd-bound-");
    const d = await startDaemon({ dir, root: join(dir, "batches"), log: () => {}, resumeOnStart: false, stopMs: 200,
      runBatch: ({ sink }) => { sink.batch({ id: "x", dir }); return new Promise(() => {}); } });
    request(await connectDaemon({ dir, spawnDaemon: null }), { op: "submit", argv: ["x"], cwd: dir, env: {} }).catch(() => {});
    await new Promise((r) => setTimeout(r, 50));
    const t0 = Date.now();
    await d.close();
    const took = Date.now() - t0;
    assert.ok(took >= 150 && took < 2000, `close() took ${took} ms`);
    assert.equal(existsSync(scheddPaths(dir).lock), false);
  });

  it("#4454: kill -TERM stops both batches and exits 143 within the bound; lanes keep running; the next daemon resumes and adopts them", async () => {
    const h = host(); h.enter(); // admission off: this test needs >1 concurrent local lane on any host
    try {
      const d1 = await h.daemon();
      const { lines } = await withRoot(h, () => capture(async () => {
        // #4503: a gives up at once (reconnectMs 0) with the resume hint; b re-attaches to the next daemon on its own.
        const a = orchestrateFromCli(["1", "2", "--parallel", "1", "--repo", "o/r", "--no-prefilter"], { ...h.client, reconnectMs: 0 }).then(() => null, (e) => e);
        await until(() => h.launched().length === 1 && h.lanePids().length === 1);
        const [idA] = listBatches(h.root);
        const b = orchestrateFromCli(["5", "--parallel", "1", "--repo", "o/r", "--no-prefilter"], h.client);
        await until(() => h.launched().includes(5) && h.lanePids().length === 2);
        const idB = listBatches(h.root).find((x) => x !== idA);
        const lanes = h.lanePids();
        const exit = new Promise((r) => d1.on("exit", (code) => r(code)));
        const t0 = Date.now();
        d1.kill("SIGTERM");
        assert.equal(await exit, 143);
        assert.ok(Date.now() - t0 < 12000, "exits within the bound");
        for (const pid of lanes) assert.equal(isLaneAlive(pid, null), true, "lanes keep running");
        assert.equal(existsSync(scheddPaths(h.sched).lock), false);
        assert.equal(openBatch(h.root, idA).readReport(), null, "a stopped batch writes no report");
        assert.equal(openBatch(h.root, idB).readReport(), null);
        assert.match(String((await a)?.message), /--resume/);
        await h.daemon(); // resumes both batches
        const ra = orchestrateFromCli(["--resume", idA], h.client);
        setTimeout(() => writeFileSync(h.release, ""), 200);
        assert.deepEqual((await ra).rows.map((r) => [r.issue, r.outcome]), [[1, "merged"], [2, "merged"]]);
        assert.deepEqual((await b).rows.map((r) => [r.issue, r.outcome]), [[5, "merged"]], "b re-attached and finished");
        assert.deepEqual(h.launched(), [1, 2, 5], "adopted, not relaunched");
      }));
      assert.ok(lines.some((l) => l.startsWith("schedd connection lost; reconnecting to batch ")), "the client said it reconnects");
      const log = readFileSync(h.log, "utf8");
      assert.match(log, /^schedd: exiting \(SIGTERM\)$/m);
      assert.match(log, /^schedd: exited \(code 143\)$/m);
    } finally { await h.cleanup(); }
  });

  it("#4503: every schedd exit writes a reason line", async () => {
    for (const [ev, arg, code, re] of [["SIGTERM", undefined, 143, /^schedd: exiting \(SIGTERM\)$/], ["SIGINT", undefined, 130, /^schedd: exiting \(SIGINT\)$/],
      ["SIGHUP", undefined, 129, /^schedd: exiting \(SIGHUP\)$/], ["uncaughtException", new Error("boom\nmore"), 1, /^schedd: exiting \(uncaught: boom\)$/],
      ["unhandledRejection", new Error("nope"), 1, /^schedd: exiting \(unhandled rejection: nope\)$/]]) {
      const handlers = {}, lines = [], exits = [];
      exitOnSignals({ close: async () => { lines.push("closed"); } }, { on: (s, f) => { handlers[s] = f; }, exit: (c) => exits.push(c), log: (m) => lines.push(m) });
      await handlers[ev](arg);
      assert.match(lines[0], re, `${ev}: the reason is logged before close()`);
      assert.equal(lines.at(-1), "closed");
      assert.deepEqual(exits, [code]);
      handlers.exit(code);
      assert.equal(lines.at(-1), `schedd: exited (code ${code})`);
    }
    const dir = tmpDir("schedd-idle-"), lines = [];
    const d = await startDaemon({ dir, root: join(dir, "batches"), runBatch: async () => ({}), log: (m) => lines.push(m), resumeOnStart: false, idleMs: 50 });
    await d.closed;
    assert.ok(lines.includes("schedd: idle, exiting"));
  });

  it("#4503: a daemon that lost its lock or socket logs it and stops its batches resumable, never removing the successor's lock or socket; a dead owner's takeover is logged", async () => {
    const dir = tmpDir("schedd-lost-"), p = scheddPaths(dir), root = join(dir, "batches"), lines = [];
    let stopped = false;
    const d = await startDaemon({ dir, root, log: (m) => lines.push(m), resumeOnStart: false, lockCheckMs: 30,
      runBatch: ({ sink, signal }) => { sink.batch({ id: "x", dir }); return new Promise((_, rej) => signal.addEventListener("abort", () => { stopped = true; rej(Object.assign(new Error("stopped"), { code: "batch.stopped" })); })); } });
    request(await connectDaemon({ dir, spawnDaemon: null }), { op: "submit", argv: ["x"], cwd: dir, env: {} }).catch(() => {});
    await until(() => lines.some((l) => l.includes("listening")));
    await new Promise((r) => setTimeout(r, 50));
    writeFileSync(p.lock, "999999999"); // a successor (now dead) took the lock
    await d.closed;
    assert.ok(lines.includes("schedd: lost lock (owner pid 999999999), exiting"), lines.join("\n"));
    assert.equal(stopped, true, "the hosted batch loop was stopped (no report: the next daemon resumes it)");
    assert.equal(readFileSync(p.lock, "utf8"), "999999999", "the successor's lock is left alone");
    assert.equal(existsSync(p.sock), true, "the successor's socket is left alone");

    const lines2 = [];
    const d2 = await startDaemon({ dir, root, runBatch: async () => ({}), log: (m) => lines2.push(m), resumeOnStart: false, lockCheckMs: 30 });
    assert.ok(lines2.includes("schedd: took over the lock of dead pid 999999999 (it exited without a clean shutdown)"), lines2.join("\n"));
    rmSync(p.sock);
    await d2.closed;
    assert.ok(lines2.includes(`schedd: lost socket ${p.sock}, exiting`), lines2.join("\n"));
    assert.equal(existsSync(p.lock), false, "its own lock is released");
  });

  it("#5204: an install that moves under the daemon hands over once: batches stop resumable, lock and socket released, then respawn starts the next daemon", async () => {
    const dir = tmpDir("schedd-upgrade-"), p = scheddPaths(dir), root = join(dir, "batches"), lines = [];
    let version = "1.51.0", stopped = false, d2 = null, lockAtRespawn = null, respawns = 0;
    const d = await startDaemon({ dir, root, log: (m) => lines.push(m), resumeOnStart: false, lockCheckMs: 30, installedVersion: () => version,
      runBatch: ({ sink, signal }) => { sink.batch({ id: "x", dir }); return new Promise((_, rej) => signal.addEventListener("abort", () => { stopped = true; rej(Object.assign(new Error("stopped"), { code: "batch.stopped" })); })); },
      respawn: async () => { respawns++; lockAtRespawn = existsSync(p.lock); d2 = await startDaemon({ dir, root, runBatch: async () => ({}), log: () => {}, resumeOnStart: false, installedVersion: () => version }); } });
    request(await connectDaemon({ dir, spawnDaemon: null }), { op: "submit", argv: ["x"], cwd: dir, env: {} }).catch(() => {});
    await until(() => lines.some((l) => l.includes("listening")));
    await new Promise((r) => setTimeout(r, 90));
    assert.ok(!lines.some((l) => l.includes("handing over")), "no handover while the install is unchanged");
    version = "1.52.0";
    await d.closed;
    await until(() => d2 !== null);
    try {
      assert.equal(lines.filter((l) => l === "schedd: install moved v1.51.0 → v1.52.0; handing over").length, 1, lines.join("\n"));
      assert.equal(stopped, true, "the hosted batch stopped resumable (no admission, lanes keep running)");
      assert.equal(lockAtRespawn, false, "the lock was released before the respawn");
      assert.equal(respawns, 1);
      assert.equal(d2.running, true, "the next daemon took the lock");
    } finally { await d2?.close?.(); }
  });

  it("#6282: an install that moves while remote lanes are live defers the re-exec, then hands over once none are live (or the defer window ends, with adoption)", async () => {
    const dir = tmpDir("schedd-upgrade-defer-"), root = join(dir, "batches"), lines = [];
    let version = "1.51.0", remote = 3, respawns = 0;
    const d = await startDaemon({ dir, root, log: (m) => lines.push(m), resumeOnStart: false, lockCheckMs: 20, installedVersion: () => version, liveRemote: () => remote, upgradeDeferMs: 60_000,
      runBatch: ({ sink, signal }) => { sink.batch({ id: "x", dir }); return new Promise((_, rej) => signal.addEventListener("abort", () => rej(Object.assign(new Error("stopped"), { code: "batch.stopped" })))); },
      respawn: async () => { respawns++; } , probe: async () => true });
    request(await connectDaemon({ dir, spawnDaemon: null }), { op: "submit", argv: ["x"], cwd: dir, env: {} }).catch(() => {});
    await until(() => lines.some((l) => l.includes("listening")));
    version = "1.52.0";
    await until(() => lines.some((l) => l.includes("deferring the re-exec while 3 remote lane(s) are live")));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(respawns, 0, "no restart while remote lanes are live");
    assert.equal(lines.filter((l) => l.includes("deferring")).length, 1, "the deferral is logged once per live count");
    remote = 0;
    await d.closed;
    await until(() => respawns === 1);
    assert.ok(lines.some((l) => l === "schedd: install moved v1.51.0 → v1.52.0; handing over"), lines.join("\n"));
    // Past the defer window the handover goes ahead and says it relies on adoption.
    const dir2 = tmpDir("schedd-upgrade-defer2-"), lines2 = []; let respawns2 = 0, reads = 0;
    const d2 = await startDaemon({ dir: dir2, root: join(dir2, "batches"), log: (m) => lines2.push(m), resumeOnStart: false, lockCheckMs: 20, installedVersion: () => (reads++ ? "1.53.0" : "1.52.0"), liveRemote: () => 2, upgradeDeferMs: 1,
      runBatch: async () => ({}), respawn: async () => { respawns2++; }, probe: async () => true });
    await d2.closed;
    await until(() => respawns2 === 1);
    assert.ok(lines2.some((l) => /handing over with adoption of 2 live remote lane\(s\)/.test(l)), lines2.join("\n"));
  });

  it("#5966: a handover under an active unit exits non-zero after close, and the hard bound fires when a batch stop hangs", async () => {
    for (const hang of [false, true]) {
      const dir = tmpDir("schedd-exit-"), root = join(dir, "batches"), lines = [], exits = [];
      let version = "1.51.0";
      const d = await startDaemon({ dir, root, log: (m) => lines.push(m), resumeOnStart: false, lockCheckMs: 30, installedVersion: () => version, unit: () => "active",
        exit: (c) => exits.push(c), stopMs: hang ? 60_000 : 1000, hardExitMs: 200,
        runBatch: ({ sink, signal }) => { sink.batch({ id: "x", dir }); return new Promise((_, rej) => { if (!hang) signal.addEventListener("abort", () => rej(Object.assign(new Error("stopped"), { code: "batch.stopped" }))); }); } });
      request(await connectDaemon({ dir, spawnDaemon: null }), { op: "submit", argv: ["x"], cwd: dir, env: {} }).catch(() => {});
      await until(() => lines.some((l) => l.includes("listening")));
      version = "1.52.0";
      await until(() => exits.length > 0);
      assert.deepEqual(exits, [1], `hang=${hang}`);
      assert.equal(d.stopCode(), 1);
      if (hang) assert.ok(lines.some((l) => l.includes("did not finish within")), lines.join("\n"));
      await d.close();
    }
  });

  it("#5966 R1: without a unit, a handover whose successor never listens keeps hosting (re-hosted here); if that fails it exits non-zero", async () => {
    const dir = tmpDir("schedd-nosucc-"), root = join(dir, "batches"), lines = [], exits = [];
    let version = "1.51.0", spawns = 0;
    const d = await startDaemon({ dir, root, log: (m) => lines.push(m), resumeOnStart: false, lockCheckMs: 30, installedVersion: () => version, unit: () => null,
      exit: (c) => exits.push(c), respawn: () => { spawns++; }, probe: async () => false, successorMs: 50, successorPollMs: 10, runBatch: async () => ({}) });
    version = "1.52.0";
    await until(() => d.rehosted());
    const d2 = d.rehosted();
    try {
      assert.equal(d2.running, true, "a daemon hosts again and holds the lock");
      assert.equal(readFileSync(scheddPaths(dir).lock, "utf8").trim(), String(process.pid));
      assert.deepEqual(exits, [], "no exit while hosting continues");
      assert.equal(spawns, 2, "the successor was started twice");
      assert.ok(lines.some((l) => l.includes("hosting the batches again")));
    } finally { await d2.close(); }
    // re-host impossible -> exit non-zero
    const dir2 = tmpDir("schedd-nosucc2-"), exits2 = [];
    let v2 = "1.51.0";
    await startDaemon({ dir: dir2, root: join(dir2, "batches"), log: () => {}, resumeOnStart: false, lockCheckMs: 30, installedVersion: () => v2, unit: () => null,
      exit: (c) => exits2.push(c), respawn: () => {}, probe: async () => false, successorMs: 30, successorPollMs: 10, rehost: async () => null, runBatch: async () => ({}) });
    v2 = "1.52.0";
    await until(() => exits2.length > 0);
    assert.deepEqual(exits2, [1]);
  });

  it("#5983: unitless, the hard bound does not cut the successor waits short of the re-host; a hung close still exits", async () => {
    const dir = tmpDir("schedd-bound-"), lines = [], exits = [];
    let version = "1.51.0";
    const d = await startDaemon({ dir, root: join(dir, "batches"), log: (m) => lines.push(m), resumeOnStart: false, lockCheckMs: 30, installedVersion: () => version, unit: () => null,
      exit: (c) => exits.push(c), hardExitMs: 100, respawn: () => {}, probe: async () => false, successorMs: 150, successorPollMs: 10, runBatch: async () => ({}) });
    version = "1.52.0";
    await until(() => d.rehosted());
    try {
      assert.equal(d.rehosted().running, true, "re-hosted after waits longer than hardExitMs");
      await new Promise((r) => setTimeout(r, 250));
      assert.deepEqual(exits, [], "the hard timer did not fire");
    } finally { await d.rehosted().close(); }
    const dir2 = tmpDir("schedd-bound2-"), exits2 = [];
    let v2 = "1.51.0";
    await startDaemon({ dir: dir2, root: join(dir2, "batches"), log: () => {}, resumeOnStart: false, lockCheckMs: 30, installedVersion: () => v2, unit: () => null,
      exit: (c) => exits2.push(c), hardExitMs: 150, stopMs: 400, respawn: () => {}, probe: async () => false, successorMs: 50, successorPollMs: 10,
      runBatch: ({ sink }) => { sink.batch({ id: "x", dir: dir2 }); return new Promise(() => {}); } }).then(async (d3) => {
      request(await connectDaemon({ dir: dir2, spawnDaemon: null }), { op: "submit", argv: ["x"], cwd: dir2, env: {} }).catch(() => {});
      await until(() => d3.running);
      v2 = "1.52.0";
      await until(() => exits2.length > 0);
      assert.deepEqual(exits2, [1]);
      await until(() => d3.rehosted()); // the stop carries on after the bound fired; release what it re-hosts
      await d3.rehosted().close();
    });
  });

  it("#5983: unitless re-host that hangs still exits via the last-resort timer", async () => {
    const dir = tmpDir("schedd-bound3-"), exits = [];
    let version = "1.51.0";
    const d = await startDaemon({ dir, root: join(dir, "batches"), log: () => {}, resumeOnStart: false, lockCheckMs: 30, installedVersion: () => version, unit: () => null,
      exit: (c) => exits.push(c), hardExitMs: 100, respawn: () => {}, probe: async () => false, successorMs: 30, successorPollMs: 10,
      rehost: () => new Promise(() => {}), runBatch: async () => ({}) });
    try {
      version = "1.52.0";
      await until(() => exits.length > 0);
      assert.deepEqual(exits, [1]);
    } finally {
      // the mocked exit leaves the daemon's timers and socket alive: close it (bounded, the re-host never settles) so the test file can exit
      await Promise.race([d.close(), new Promise((r) => setTimeout(r, 1000).unref())]);
    }
  });

  it("#5984 handover: settled() outlives closed until the successor is spawned and probed (CLI exits only after it)", async () => {
    const dir = tmpDir("schedd-settled-"), order = [];
    let version = "1.51.0";
    const d = await startDaemon({ dir, root: join(dir, "batches"), log: () => {}, resumeOnStart: false, lockCheckMs: 30, installedVersion: () => version, unit: () => null,
      exit: (c) => order.push(`daemon-exit${c}`), respawn: () => order.push("respawn"), probe: async () => { order.push("probe"); return true; }, successorMs: 200, successorPollMs: 10, runBatch: async () => ({}) });
    version = "1.52.0";
    await d.closed;
    order.push("closed-seen"); // what scheddFromCli used to exit on
    await d.settled();
    order.push("settled");
    order.push(`exit${d.stopCode()}`); // the CLI's exit(stopCode), issued only once settled() resolved
    assert.ok(order.indexOf("respawn") < order.indexOf("settled") && order.indexOf("probe") < order.indexOf("settled"), order.join(","));
    assert.ok(order.indexOf("probe") < order.indexOf("settled") && order.indexOf("settled") < order.indexOf("exit1"), `exit1 after respawn, probe and settled: ${order.join(",")}`);
    assert.equal(d.stopCode(), 1);
  });

  it("#5984 rehost: settled() of the stopped daemon resolves once the rehosted daemon is up; lost-lock/idle close settles via closed", async () => {
    const dir = tmpDir("schedd-settled2-");
    let version = "1.51.0";
    const d = await startDaemon({ dir, root: join(dir, "batches"), log: () => {}, resumeOnStart: false, lockCheckMs: 30, installedVersion: () => version, unit: () => null,
      exit: () => {}, respawn: () => {}, probe: async () => false, successorMs: 30, successorPollMs: 10, runBatch: async () => ({}) });
    version = "1.52.0";
    await d.closed; await d.settled();
    const d2 = d.rehosted();
    assert.equal(d2?.running, true, "rehosted before settled resolves");
    await d2.close();
    const dir3 = tmpDir("schedd-settled3-");
    const d3 = await startDaemon({ dir: dir3, root: join(dir3, "batches"), log: () => {}, resumeOnStart: false, runBatch: async () => ({}) });
    await d3.close();
    await d3.settled();
    assert.equal(d3.stopCode(), null);
  });

  it("#5966: a stall-recovery restart also exits (shared self-stop path)", async () => {
    const dir = tmpDir("schedd-stallexit-"), root = join(dir, "batches"), exits = [];
    let version = "1.51.0";
    const d = await startDaemon({ dir, root, log: () => {}, resumeOnStart: false, lockCheckMs: 30, installedVersion: () => version, unit: () => "active", exit: (c) => exits.push(c), runBatch: async () => ({}) });
    version = "1.52.0";
    await until(() => exits.length > 0);
    assert.deepEqual(exits, [1]);
    await d.closed;
  });

  it("#5204: readInstalledVersion reads this install's package.json version, null when unreadable", () => {
    assert.equal(readInstalledVersion(), JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version);
    const dir = tmpDir("schedd-ver-");
    writeFileSync(join(dir, "package.json"), "{not json");
    assert.equal(readInstalledVersion({ file: join(dir, "package.json") }), null);
    assert.equal(readInstalledVersion({ file: join(dir, "missing.json") }), null);
  });

  it("#5204: an unreadable install version never hands over", async () => {
    const dir = tmpDir("schedd-upgrade-null-"), lines = [];
    let calls = 0;
    const d = await startDaemon({ dir, root: join(dir, "batches"), runBatch: async () => ({}), log: (m) => lines.push(m), resumeOnStart: false, lockCheckMs: 20,
      installedVersion: () => (++calls === 1 ? "1.51.0" : null), respawn: () => assert.fail("no respawn") });
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(calls > 1, "checked on the tick");
    assert.ok(!lines.some((l) => l.includes("handing over")));
    await d.close();
  });

  it("#4503: a client whose daemon is SIGKILLed re-attaches to the next daemon and finishes, without relaunching a lane", async () => {
    const h = host();
    try {
      const d1 = await h.daemon();
      await withRoot(h, () => capture(async () => {
        const a = orchestrateFromCli(["1", "--parallel", "1", "--repo", "o/r", "--no-prefilter"], h.client);
        await until(() => h.launched().length === 1 && h.lanePids().length === 1);
        const gone = new Promise((r) => d1.on("exit", r));
        d1.kill("SIGKILL");
        await gone;
        await new Promise((r) => setTimeout(r, 300)); // the client is retrying against the dead socket
        await h.daemon();
        setTimeout(() => writeFileSync(h.release, ""), 200);
        assert.deepEqual((await a).rows.map((r) => [r.issue, r.outcome]), [[1, "merged"]]);
        assert.deepEqual(h.launched(), [1], "adopted, not relaunched");
      }));
      assert.match(readFileSync(h.log, "utf8"), /^schedd: took over the lock of dead pid \d+ \(it exited without a clean shutdown\)$/m);
    } finally { await h.cleanup(); }
  });

  it("#4503: test runs never resolve ~/.forge/sched, and teardown leaves no live stub lane", async () => {
    assert.notEqual(schedDir(), join(homedir(), ".forge", "sched"));
    assert.ok(schedDir().startsWith(tmpdir()), schedDir());
    const h = host(); h.enter(); // admission off: this test needs >1 concurrent local lane on any host
    let pids = [], a;
    try {
      await h.daemon();
      await withRoot(h, async () => {
        a = capture(() => orchestrateFromCli(["1", "2", "--parallel", "2", "--repo", "o/r", "--no-prefilter"], { ...h.client, reconnectMs: 0 })).catch((e) => e);
        await until(() => h.stubPids().length === 2 && h.lanePids().length === 2);
      });
      pids = h.stubPids();
      for (const pid of pids) assert.equal(isLaneAlive(pid, null), true);
      const [id] = listBatches(h.root);
      assert.equal(openBatch(h.root, id).readPlan().env.FORGEDOCK_SCHED_DIR, schedDir(), "the lanes' env pins the test sched dir");
    } finally { await h.cleanup(); }
    await a;
    assert.equal(pids.length, 2);
    for (const pid of pids) assert.equal(isLaneAlive(pid, null), false, `stub lane ${pid} reaped`);
  });

  it("lane env: allowlisted keys come from the client only, the rest from the daemon", () => {
    const kept = batchEnv({ PATH: "/", CLAUDE_CONFIG_DIR: "/acct-b", SECRET_X: "no", FORGEDOCK_SCHED_DIR: "/s", LC_CTYPE: "C" });
    assert.deepEqual(kept, { PATH: "/", CLAUDE_CONFIG_DIR: "/acct-b", FORGEDOCK_SCHED_DIR: "/s", LC_CTYPE: "C" });
    const env = mergeEnv({ PATH: "/d", ANTHROPIC_API_KEY: "daemon-key", NODE_OPTIONS: "x" }, kept);
    assert.equal(mergeEnv({ GH_TOKEN: "d" }, kept).GH_TOKEN, "d", "a secret-named daemon key (never pinned) stays for the lane");
    assert.deepEqual(env, { NODE_OPTIONS: "x", ANTHROPIC_API_KEY: "daemon-key", PATH: "/", CLAUDE_CONFIG_DIR: "/acct-b", FORGEDOCK_SCHED_DIR: "/s", LC_CTYPE: "C" });
  });

  it("#4787: a plan without the token resumes with the daemon's token; SECRET_ENV covers *_KEY", () => {
    assert.ok(SECRET_ENV.test("AWS_ACCESS_KEY") && SECRET_ENV.test("COMPUTESHARE_TOKEN") && !SECRET_ENV.test("KEYBOARD"));
    const env = mergeEnv({ COMPUTESHARE_TOKEN: "daemon-tok", PATH: "/d" }, { PATH: "/" });
    assert.equal(env.COMPUTESHARE_TOKEN, "daemon-tok");
  });

  it("5131: a daemon secret wins over an empty pin, a non-empty pin wins (REG-1 #5142), batchEnv pins no empty value", () => {
    assert.equal(mergeEnv({ COMPUTESHARE_TOKEN: "daemon-tok" }, { COMPUTESHARE_TOKEN: "" }).COMPUTESHARE_TOKEN, "daemon-tok");
    assert.equal(mergeEnv({ COMPUTESHARE_TOKEN: "daemon-tok" }, { COMPUTESHARE_TOKEN: "client-tok" }).COMPUTESHARE_TOKEN, "client-tok", "a non-empty passthrough pin wins (release review #5142 REG-1)");
    assert.equal(mergeEnv({ GH_TOKEN: "daemon-acct" }, { GH_TOKEN: "pinned-acct" }).GH_TOKEN, "pinned-acct", "an env_passthrough GH_TOKEN keeps the batch's account");
    assert.equal(mergeEnv({ PATH: "/d" }, { COMPUTESHARE_TOKEN: "client-tok" }).COMPUTESHARE_TOKEN, "client-tok");
    assert.equal(mergeEnv({ COMPUTESHARE_TOKEN: "" }, { COMPUTESHARE_TOKEN: "client-tok" }).COMPUTESHARE_TOKEN, "client-tok");
    assert.equal(mergeEnv({}, { COMPUTESHARE_TOKEN: "" }).COMPUTESHARE_TOKEN, undefined, "an empty pin never overrides");
    assert.equal(mergeEnv({ CLAUDE_CONFIG_DIR: "/d" }, { CLAUDE_CONFIG_DIR: "/c" }).CLAUDE_CONFIG_DIR, "/c", "non-secret pins keep winning");
    const kept = batchEnv({ PATH: "/", COMPUTESHARE_TOKEN: "", GH_HOST: "" }, { passthrough: ["COMPUTESHARE_TOKEN"], exists: () => true });
    assert.deepEqual(Object.keys(kept), ["PATH"]);
    assert.deepEqual(batchEnv({ COMPUTESHARE_TOKEN: "client-tok" }, { passthrough: ["COMPUTESHARE_TOKEN"] }), { COMPUTESHARE_TOKEN: "client-tok" });
  });

  it("#4734: the pin keeps non-secret provider selectors, drops secrets and session ids, and droppedEnv names what was left out", () => {
    const client = { PATH: "/", GH_TOKEN: "fresh", CLAUDE_CODE_USE_BEDROCK: "1", ANTHROPIC_BASE_URL: "http://proxy", ANTHROPIC_MODEL: "m", ANTHROPIC_API_KEY: "k",
      FORGEDOCK_POOL_TOKEN: "p", CLAUDE_CONFIG_DIR: "/acct", CLAUDE_CODE_SESSION_ID: "s", CLAUDE_PID: "1" };
    const kept = batchEnv(client);
    assert.deepEqual(Object.keys(kept).sort(), ["ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CONFIG_DIR", "PATH"]);
    assert.deepEqual(droppedEnv(client, kept), ["ANTHROPIC_API_KEY", "FORGEDOCK_POOL_TOKEN", "GH_TOKEN"]);
    assert.deepEqual(droppedEnv(client, batchEnv(client, { passthrough: ["GH_TOKEN"] })), ["ANTHROPIC_API_KEY", "FORGEDOCK_POOL_TOKEN"]);
    assert.deepEqual(droppedEnv({ PATH: "/", CLAUDE_CODE_SESSION_ID: "s" }, {}), [], "nothing to name: no warning");
    assert.equal(mergeEnv({ ANTHROPIC_BASE_URL: "daemon", GH_TOKEN: "d" }, kept).ANTHROPIC_BASE_URL, "http://proxy");
  });

  it("#4691: the pinned env drops session tokens and ids, session temp PATH dirs and path_exclude dirs", () => {
    const work = tmpDir("schedd-env-");
    const keep = join(work, "bin"), session = join(work, "claude-1", "arg0"), wrapper = join(work, "wrap", "shims");
    for (const d of [keep, session, wrapper]) mkdirSync(d, { recursive: true });
    const session_env = { PATH: [keep, session, wrapper, join(work, "gone")].join(":"), HOME: "/h", CLAUDE_CODE_MESSAGING_TOKEN: "tok", CLAUDE_CODE_SESSION_ID: "s", CLAUDE_PID: "1",
      CLAUDE_CODE_SESSION_ATTENDED: "1", ANTHROPIC_API_KEY: "k", FORGEDOCK_SANDBOX_TOKEN: "t", MY_FLAG: "1", MY_SECRET_PASS: "p", GH_HOST: "h" };
    const pin = batchEnv(session_env, { passthrough: ["MY_FLAG", "MY_SECRET_PASS"], pathExclude: [`${work}/wrap/*`], tmpRoots: [work] });
    assert.equal(pin.PATH, keep, "only the live, non-session, non-excluded dir stays");
    assert.deepEqual(Object.keys(pin).sort(), ["GH_HOST", "HOME", "MY_FLAG", "MY_SECRET_PASS", "PATH"]);
    assert.equal(sanitizePath(`${session}:${keep}`, { tmpRoots: [work] }), keep);
    assert.equal(sanitizePath(`${session}:${keep}`, { tmpRoots: ["/nowhere"] }), `${session}:${keep}`, "an arg0 dir outside a temp root is not session-scoped");
    assert.deepEqual(redactEnv({ A: "1", GH_TOKEN: "x" }), { A: "1", GH_TOKEN: "<redacted>" });
  });

  it("#5806: sanitizePath splits a win32 PATH on `;` (splitting on `:` left one bogus entry pinned)", () => {
    const win = "C:\\Windows\\system32;C:\\Program Files\\GitHub CLI;C:\\gone";
    const exists = (d) => d !== "C:\\gone";
    assert.equal(sanitizePath(win, { sep: ";", exists, tmpRoots: [] }), "C:\\Windows\\system32;C:\\Program Files\\GitHub CLI");
    assert.equal(sanitizePath("/usr/bin:/gone", { sep: ":", exists: (d) => d !== "/gone", tmpRoots: [] }), "/usr/bin");
  });

  it("#5806: a create or resume whose pinned env PATH cannot resolve gh/git/node fails fast with that reason", async () => {
    const root = tmpDir("schedd-probe-"), bogus = join(root, "bogus");
    const deps = { allowTmpfs: true, batchRoot: root, probeEnv: probeBatchEnv, io: { gh: async () => "o/r\n" } };
    const sink = { batch: () => {}, row: () => {}, line: () => {} };
    await assert.rejects(runBatch({ argv: ["1", "--repo", "o/r"], cwd: root, env: { PATH: bogus }, sink, deps, daemon: true }),
      /batch not started: gh, git, node not resolvable on the batch env PATH \(empty\)/, "the sanitised pin drops the missing dir");
    assert.deepEqual(listBatches(root), [], "no batch dir is left behind");
    const b = openBatch(root, "b-env");
    b.writePlan({ v: 1, id: "b-env", argv: ["1", "--repo", "o/r"], repo: "o/r", cwd: root, created: new Date().toISOString(), daemon: true, env: { PATH: bogus } });
    await assert.rejects(runBatch({ argv: ["--resume", "b-env"], cwd: root, sink, deps, daemon: true }),
      /batch b-env cannot resume: gh, git, node not resolvable on the batch env PATH \(1 entry: .*bogus\); fix its pin with forgedock orchestrate --set-env b-env PATH=/);
  });

  it("#4691: plan.json holds none of the session token, temp PATH dir or excluded wrapper dir; --show/--set/--unset-env edit it", async () => {
    const h = host();
    const work = tmpDir("schedd-pin-");
    const keep = join(work, "bin"), session = join(work, "claude-9", "arg0"), wrapper = join(work, "wrap", "shims");
    for (const d of [keep, session, wrapper]) mkdirSync(d, { recursive: true });
    writeFileSync(join(work, "forge.yaml"), `orchestration:\n  path_exclude: ${work}/wrap/*\n`);
    const saved = { cwd: process.cwd(), path: process.env.PATH, tmp: process.env.TMPDIR };
    let a;
    try {
      await h.daemon();
      process.chdir(work);
      process.env.PATH = [keep, session, wrapper].join(":");
      process.env.TMPDIR = work;
      process.env.CLAUDE_CODE_MESSAGING_TOKEN = "msg-token";
      process.env.CLAUDE_CODE_SESSION_ID = "session-id-never-pinned"; // not a short "sess": a branch name in GITHUB_HEAD_REF can hold that
      await withRoot(h, async () => {
        a = capture(() => orchestrateFromCli(["1", "--repo", "o/r", "--no-prefilter"], { ...h.client, reconnectMs: 0 })).catch((e) => e);
        await until(() => h.stubPids().length === 1 && h.lanePids().length === 1);
      });
      const [id] = listBatches(h.root);
      const raw = readFileSync(join(h.root, id, "plan.json"), "utf8");
      const env = JSON.parse(raw).env;
      assert.equal(env.PATH, keep);
      for (const bad of ["msg-token", "session-id-never-pinned", "CLAUDE_CODE_", session, wrapper]) assert.equal(raw.includes(bad), false, `${bad} not pinned`);
      await withRoot(h, async () => {
        await capture(() => orchestrateFromCli(["--set-env", id, "MY_VAR=1"], h.client));
        // A value no env var can hold by chance: "abc" matched GITHUB_SHA on a CI push run (8b70782b...068abc...).
        const secret = "gh-token-value-never-pinned";
        await assert.rejects(() => orchestrateFromCli(["--set-env", id, `GH_TOKEN=${secret}`], h.client), /never stored in batch state/); // #4787
        assert.equal(openBatch(h.root, id).readPlan().env.MY_VAR, "1");
        const { lines } = await capture(() => orchestrateFromCli(["--show-env", id], h.client));
        assert.equal(/GH_TOKEN/.test(lines.join("\n")), false);
        assert.match(lines.join("\n"), /^MY_VAR=1$/m);
        assert.equal(lines.join("\n").includes(secret), false);
        await capture(() => orchestrateFromCli(["--unset-env", id, "MY_VAR"], h.client));
        assert.equal("MY_VAR" in openBatch(h.root, id).readPlan().env, false);
        await assert.rejects(() => orchestrateFromCli(["--set-env", id, "NOEQUALS"], h.client), /KEY=VAL/);
      });
      writeFileSync(h.release, "");
    } finally {
      process.chdir(saved.cwd); process.env.PATH = saved.path;
      if (saved.tmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved.tmp;
      delete process.env.CLAUDE_CODE_MESSAGING_TOKEN; delete process.env.CLAUDE_CODE_SESSION_ID;
      await h.cleanup();
    }
    await a;
  });
});

describe("#7010: a restarted schedd takes over a batch whose runner is dead", () => {
  const DEAD = 2 ** 22 + 12345; // above pid_max: the previous schedd's pid, gone
  const seed = (root, id, pid = DEAD) => {
    const b = openBatch(root, id);
    b.writePlan({ v: 1, id, daemon: true, repo: "o/r", cwd: root, argv: ["1", "--parallel", "1", "--repo", "o/r", "--no-prefilter"], created: new Date().toISOString() });
    b.store.save({ v: 1, order: [1], deps: {}, results: {}, running: {}, pending: [1], parallel: 1 });
    writeFileSync(join(b.dir, "runner"), JSON.stringify({ pid, host: hostname(), script: null, startedAt: 1 }));
    return b;
  };
  const claimPid = (b) => { try { return JSON.parse(readFileSync(join(b.dir, "runner"), "utf8")).pid; } catch { return null; } };

  it("claims the batch and dispatches at once, while the probe sweep and the preflight GC are still running", async () => {
    const dir = tmpDir("schedd-7010-"), root = join(dir, "batches"), b = seed(root, "b20261222-000000-7010"), ran = [];
    let endSweep, endGc, endLane;
    const slow = { sweep: new Promise((r) => { endSweep = () => r([]); }), gc: new Promise((r) => { endGc = () => r({}); }), lane: new Promise((r) => { endLane = r; }) };
    const deps = { allowTmpfs: true, batchRoot: root, dir: join(dir, "runs"), pollMs: 10, sched: null, orchestration: { breaker: null, maxDeferrals: 3 }, limits: null, io: { gh: async () => "o/r\n" },
      sweepProbes: () => slow.sweep, gc: () => slow.gc, hygiene: { auto_gc: true, max_host_load_ratio: 0.8 },
      leanModule: { runCore: async ({ issue }) => { ran.push(issue); await slow.lane; return { terminalReason: "merged", pr: 1, cost_usd: 0 }; } },
      leanIo: { gh: async (a) => (a.includes("milestone") ? JSON.stringify({ milestone: null }) : a[0] === "repo" ? "main\n" : JSON.stringify({ body: "", labels: [] })), git: async (a) => (a[0] === "ls-remote" ? "abc\trefs/heads/staging\n" : "") } };
    const d = await startDaemon({ dir, root, runBatch: (a) => runBatch({ ...a, daemon: true, deps }), log: () => {} });
    try {
      await until(() => ran.length === 1, 8000);
      assert.equal(claimPid(b), process.pid, "the new daemon holds the claim");
      endLane();
      await until(() => b.readReport(), 8000);
    } finally { endLane(); endSweep(); endGc(); await d.close(); }
  });

  // The runner this daemon hosts found a claim still alive (the old schedd was exiting) and left it; that process is dead now.
  const stale = async (opts, act) => {
    const dir = tmpDir("schedd-7010-"), root = join(dir, "batches"), id = "b20261222-000001-7010", b = seed(root, id), starts = [];
    const runBatch = async ({ sink, signal }) => {
      starts.push(id);
      if (starts.length > 1) b.store.claimRunner();
      sink.batch({ id, dir: b.dir });
      return await new Promise((_, rej) => signal.addEventListener("abort", () => rej(Object.assign(new Error("stopped"), { code: "batch.stopped" }))));
    };
    const d = await startDaemon({ dir, root, runBatch, log: () => {}, ...opts });
    try { await until(() => starts.length === 1); await act({ dir, id, b, starts }); } finally { await d.close(); }
    assert.equal(claimPid(b), null, "a stopped daemon leaves no claim behind");
  };

  it("the watchdog re-hosts a hosted batch whose claim names a dead process, once", () => stale({ stallCheckMs: 30 }, async ({ b, starts }) => {
    await until(() => starts.length === 2, 8000);
    assert.equal(claimPid(b), process.pid);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(starts.length, 2);
  }));

  it("--resume takes the batch over from a dead runner", () => stale({ stallCheckMs: 600_000 }, async ({ dir, id, b, starts }) => {
    const sock = await connectDaemon({ dir, spawnDaemon: null });
    const got = [];
    request(sock, { op: "attach", id, resume: true }, (m) => got.push(m)).catch(() => {});
    await until(() => got.some((m) => m.type === "batch"), 8000);
    assert.equal(starts.length, 2);
    assert.equal(claimPid(b), process.pid);
    sock.destroy();
  }));
});

describe("schedd due timer (#4627)", () => {
  const boot = async (opts) => startDaemon({ dir: tmpDir("schedd-due-"), root: tmpDir("schedd-due-b-"), runBatch: async () => ({}), resumeOnStart: false, log: () => {}, ...opts });

  it("runs the due callback on its interval, never overlapped, and survives a throwing callback", async () => {
    let calls = 0, active = 0, overlap = false;
    const logs = [];
    const d = await boot({ dueMs: 15, log: (m) => logs.push(m), due: async () => {
      calls++; active++; if (active > 1) overlap = true;
      await new Promise((r) => setTimeout(r, 40));
      active--; if (calls === 1) throw new Error("boom");
    } });
    try {
      await until(() => calls >= 3);
      assert.equal(overlap, false);
      assert.ok(logs.some((m) => /due run failed: boom/.test(m)));
      assert.ok(existsSync(d.sock));
    } finally { await d.close(); }
    const n = calls;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(calls, n, "the timer is cleared on close");
  });

  it("without a due callback there is no timer", async () => {
    const d = await boot({ dueMs: 10 });
    await d.close();
  });
});

// #4775: a client never races a systemd-managed daemon; a stalled daemon is visible and bounded.
describe("schedd under load and restart (#4775)", () => {
  const noSleep = () => Promise.resolve();
  it("connectDaemon never spawns while the unit is active or activating, and starts an installed stopped unit instead of spawning", async () => {
    for (const state of ["active", "activating", "reloading"]) {
      let spawned = 0;
      await assert.rejects(connectDaemon({ dir: tmpDir("schedd-unit-"), waitMs: 0, sleep: noSleep, spawnDaemon: () => { spawned++; }, unit: () => state, start: () => { spawned++; } }), /did not start/);
      assert.equal(spawned, 0, `${state}: nothing is started`);
    }
    const calls = [];
    await assert.rejects(connectDaemon({ dir: tmpDir("schedd-unit-"), waitMs: 0, sleep: noSleep, spawnDaemon: () => calls.push("spawn"), unit: () => "inactive", start: () => calls.push("unit") }), /did not start/);
    assert.deepEqual(calls, ["unit"]);
  });

  it("connectDaemon spawns the daemon itself only when no unit is installed; spawnDaemon:null starts nothing", async () => {
    const calls = [];
    await assert.rejects(connectDaemon({ dir: tmpDir("schedd-unit-"), waitMs: 0, sleep: noSleep, spawnDaemon: () => calls.push("spawn"), unit: () => null, start: () => calls.push("unit") }), /did not start/);
    assert.deepEqual(calls, ["spawn"]);
    await assert.rejects(connectDaemon({ dir: tmpDir("schedd-unit-"), spawnDaemon: null, unit: () => { throw new Error("not consulted"); } }), { code: "ENOENT" });
  });

  it("restartUnit issues systemctl --user restart --no-block and never throws", () => {
    const calls = [];
    restartUnit({ run: (...a) => { calls.push(a); } });
    assert.equal(calls[0][0], "systemctl");
    assert.deepEqual(calls[0][1].slice(0, 3), ["--user", "restart", "--no-block"]);
    assert.equal(calls[0][1].length, 4);
    restartUnit({ run: () => { throw new Error("x"); } });
  });

  it("unitState reads the systemctl state (also from a non-zero exit) and is null without a unit file", () => {
    assert.equal(unitState({ exists: () => false }), null);
    assert.equal(unitState({ exists: () => true, run: () => "activating\n" }), "activating");
    assert.equal(unitState({ exists: () => true, run: () => { throw Object.assign(new Error("exit 3"), { stdout: "inactive\n" }); } }), "inactive");
    assert.equal(unitState({ exists: () => true, run: () => { throw Object.assign(new Error("none"), { code: "ENOENT" }); } }), null);
  });

  it("request(timeoutMs) rejects a daemon that never answers instead of hanging", async () => {
    const dir = tmpDir("schedd-mute-"), sock = scheddPaths(dir).sock;
    const server = (await import("node:net")).createServer(() => { /* accepts, never answers */ });
    await new Promise((r) => server.listen(sock, r));
    try {
      const c = await connectDaemon({ dir, spawnDaemon: null });
      await assert.rejects(request(c, { op: "status" }, undefined, { timeoutMs: 80 }), { code: "schedd.timeout" });
    } finally { server.close(); }
  });

  it("status reports per-batch last-progress age and pending adds, including an unhosted batch with un-admitted adds", async () => {
    const root = tmpDir("schedd-st-b-"), dir = tmpDir("schedd-st-");
    const mk = (id, files) => { mkdirSync(join(root, id), { recursive: true }); writeFileSync(join(root, id, "plan.json"), JSON.stringify({ daemon: true })); for (const [n, t] of Object.entries(files)) writeFileSync(join(root, id, n), t); };
    mk("b-stuck", { "state.json": JSON.stringify({ order: [1] }), add: "[7,8]" });
    mk("b-quiet", { "state.json": JSON.stringify({ order: [1] }) });
    const d = await startDaemon({ dir, root, runBatch: async () => ({}), resumeOnStart: false, log: () => {} });
    try {
      const st = await request(await connectDaemon({ dir, spawnDaemon: null }), { op: "status" });
      assert.equal(st.batches.length, 1, "a quiet unhosted batch is not listed");
      const [b] = st.batches;
      assert.equal(b.id, "b-stuck");
      assert.equal(b.running, false);
      assert.deepEqual(b.pendingAdds, [7, 8]);
      assert.ok(b.lastProgressAgeSec >= 0 && b.lastProgressAgeSec < 60);
    } finally { await d.close(); }
  });

  it("#5174: status carries the host load snapshot (null when the probe throws) and `schedd status` prints host_overloaded", async () => {
    const root = tmpDir("schedd-host-b-"), dir = tmpDir("schedd-host-");
    const snap = { overloaded: true, load1: 18, cores: 4, perCore: 4.5, threshold: 2 };
    let probe = () => snap;
    const d = await startDaemon({ dir, root, runBatch: async () => ({}), resumeOnStart: false, log: () => {}, hostLoad: () => probe() });
    try {
      const st = await request(await connectDaemon({ dir, spawnDaemon: null }), { op: "status" });
      assert.deepEqual(st.host, snap);
      assert.ok("pid" in st && "lastTick" in st && Array.isArray(st.batches) && Array.isArray(st.unhosted), "existing fields unchanged");
      const lines = []; const l = console.log; console.log = (x) => lines.push(String(x));
      try { await scheddFromCli(["status"], { scheddDir: dir }); } finally { console.log = l; }
      assert.ok(lines.includes("schedd: host_overloaded (load 4.5/core > 2): new local admissions held"), lines.join("\n"));
      probe = () => ({ ...snap, overloaded: false, load1: 2, perCore: 0.5 });
      lines.length = 0; console.log = (x) => lines.push(String(x));
      try { await scheddFromCli(["status"], { scheddDir: dir }); } finally { console.log = l; }
      assert.ok(lines.includes("schedd: host load 0.5/core (threshold 2)"), lines.join("\n"));
      probe = () => { throw new Error("no /proc"); };
      assert.equal((await request(await connectDaemon({ dir, spawnDaemon: null }), { op: "status" })).host, null);
    } finally { await d.close(); }
  });

  it("a batch whose start stalls does not block another batch's request, and the stalled request answers an error", async () => {
    const root = tmpDir("schedd-stall-b-"), dir = tmpDir("schedd-stall-");
    for (const id of ["b-hung", "b-ok"]) { mkdirSync(join(root, id), { recursive: true }); writeFileSync(join(root, id, "plan.json"), JSON.stringify({ daemon: true })); writeFileSync(join(root, id, "state.json"), JSON.stringify({ order: [1] })); }
    const d = await startDaemon({ dir, root, resumeOnStart: false, admitMs: 150, log: () => {},
      runBatch: ({ argv, sink }) => (argv[1] === "b-hung" ? new Promise(() => {}) : Promise.resolve().then(() => { sink.batch({ id: argv[1], dir: join(root, argv[1]) }); return {}; })) });
    try {
      const ask = async (id) => request(await connectDaemon({ dir, spawnDaemon: null }), { op: "attach", id }).catch((e) => e);
      const hung = ask("b-hung");
      const ok = await ask("b-ok");
      assert.notEqual(ok instanceof Error && /did not start/.test(ok.message), true, "the healthy batch is served");
      const e = await hung;
      assert.match(e.message, /did not start within 150 ms/);
    } finally { await d.close(); }
  });

  it("#6001 scheddFromCli handover: exit(stopCode) runs only after the successor is spawned and probed (awaits d.settled)", async () => {
    const events = [], tick = () => new Promise((r) => setTimeout(r, 15));
    const d = { running: true, closed: Promise.resolve(), stopCode: () => 1, rehosted: () => null,
      settled: async () => { await tick(); events.push("respawn"); await tick(); events.push("probe"); } };
    const res = await scheddFromCli([], { scheddDir: tmpDir("schedd-cli-h-"), startDaemon: async () => d, processOn: () => {}, exit: (c) => events.push(`exit${c}`), due: null, renice: () => {}, batchDeps: {} });
    assert.deepEqual(events, ["respawn", "probe", "exit1"]);
    assert.deepEqual(res, { running: false, exitCode: 1 });
  });

  it("#6001 scheddFromCli rehost: exit waits for the rehosted daemon's closed and settled", async () => {
    const events = [], tick = () => new Promise((r) => setTimeout(r, 15));
    let closeB, settleB;
    const b = { running: true, closed: new Promise((r) => { closeB = r; }), stopCode: () => 1, rehosted: () => null, settled: () => new Promise((r) => { settleB = r; }) };
    const a = { running: true, closed: Promise.resolve(), stopCode: () => 1, rehosted: () => b, settled: async () => {} };
    const done = scheddFromCli([], { scheddDir: tmpDir("schedd-cli-r-"), startDaemon: async () => a, processOn: () => {}, exit: (c) => events.push(`exit${c}`), due: null, renice: () => {}, batchDeps: {} });
    await tick();
    assert.deepEqual(events, [], "exit must wait for the rehosted daemon's closed");
    closeB(); await tick();
    assert.deepEqual(events, [], "exit must wait for the rehosted daemon's settled");
    settleB(); await done;
    assert.deepEqual(events, ["exit1"]);
  });

  it("the unit stands by while another daemon holds the lock instead of exiting 0 (no Restart=always loop)", async () => {
    const dir = tmpDir("schedd-sb-"), root = tmpDir("schedd-sb-b-");
    const owner = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    const gone = new Promise((r) => owner.on("exit", r));
    mkdirSync(dir, { recursive: true });
    writeFileSync(scheddPaths(dir).lock, String(owner.pid)); // a live daemon of another process
    const slept = [];
    process.env.FORGEDOCK_SCHEDD_IDLE_MS = "100"; // the successor daemon exits when idle, so the call returns
    process.env.FORGEDOCK_BATCH_DIR = root;
    try {
      const r = await Promise.race([
        scheddFromCli([], { scheddDir: dir, standby: true, standbyMs: 1, sleep: async () => { slept.push(1); if (slept.length === 3) { owner.kill("SIGKILL"); await gone; } }, processOn: () => {}, exit: () => {}, batchDeps: {}, due: null }),
        new Promise((res) => setTimeout(() => res("timeout"), 5000)),
      ]);
      assert.ok(slept.length >= 3, "waited for the owner before retrying");
      assert.notEqual(r, "timeout");
    } finally { delete process.env.FORGEDOCK_SCHEDD_IDLE_MS; delete process.env.FORGEDOCK_BATCH_DIR; owner.kill("SIGKILL"); }
  });
});

describe("#4762 win32 socket path", () => {
  it("win32 derives a stable per-dir named pipe; other platforms keep the unix socket file", () => {
    const a = scheddPaths("/tmp/a", "win32"), b = scheddPaths("/tmp/b", "win32");
    assert.match(a.sock, /^\\\\\.\\pipe\\forgedock-schedd-[0-9a-f]{12}$/);
    assert.equal(a.sock, scheddPaths("/tmp/a", "win32").sock);
    assert.notEqual(a.sock, b.sock);
    assert.equal(a.lock, scheddPaths("/tmp/a").lock);
    for (const pl of ["linux", "darwin"]) assert.equal(scheddPaths("/tmp/a", pl).sock, join("/tmp/a", "schedd.sock"));
  });
  it("the spawn script is a filesystem path, not a URL pathname", () => {
    assert.ok(existsSync(SCHEDD_SCRIPT), SCHEDD_SCRIPT);
    assert.doesNotMatch(SCHEDD_SCRIPT, /^\/[A-Za-z]:/);
  });
});

describe("#5469: orphaned batches", () => {
  it("#5469: findUnhosted splits unhosted batches with pending issues by idle time and skips cancelled ones", () => {
    const root = tmpDir("schedd-orphan-");
    const mk = (id, ageMs) => { const b = openBatch(root, id); b.writePlan({ argv: [], repo: "o/r" }); b.store.save({ order: [1], pending: [1], results: {} }); const t = new Date(Date.now() - ageMs); utimesSync(join(b.dir, "state.json"), t, t); return b; };
    mk("ancient", 10 * 86400000); mk("recent", 60000); mk("hosted", 10 * 86400000); mk("cancelled", 10 * 86400000).requestCancel({ reason: "t" });
    const r = findUnhosted(root, { isHosted: (id) => id === "hosted" });
    assert.deepEqual(r.orphaned, [{ id: "ancient", pending: [1] }]);
    assert.deepEqual(r.unhosted, [{ id: "recent", pending: [1] }]);
  });
});

describe("#6447 gc-orphans daemon op", () => {
  it("#6447 gc-orphans daemon op answers ok and cancels the orphaned batch", async () => {
    const dir = tmpDir("schedd-gc-"), root = join(dir, "batches");
    const b = openBatch(root, "ancient"); b.writePlan({ argv: [], repo: "o/r" }); b.store.save({ order: [1], pending: [1], results: {} });
    const t = new Date(Date.now() - 10 * 86400000); utimesSync(join(b.dir, "state.json"), t, t);
    const d = await startDaemon({ dir, root, runBatch: async () => ({}), log: () => {}, resumeOnStart: false });
    try {
      const r = await request(await connectDaemon({ dir, spawnDaemon: null }), { op: "gc-orphans" });
      assert.equal(r.type, "ok");
      assert.deepEqual(r.cancelled, ["ancient"]);
    } finally { await d.close(); }
  });
});

describe("schedd scans stay off the loop (#5531)", () => {
  const mk = (root, id, state, ageDays = 0) => {
    const b = openBatch(root, id);
    b.writePlan({ daemon: true, repo: "o/r", created: new Date(Date.now() - (ageDays + 1) * 86400000).toISOString() });
    b.store.save(state);
    if (ageDays) { const old = new Date(Date.now() - ageDays * 86400000); utimesSync(join(b.dir, "state.json"), old, old); }
    return b;
  };

  it("#5531: status and watchdog scans yield and parse each batch state once", async () => {
    const dir = tmpDir("schedd-scan-"), root = join(dir, "batches");
    for (let i = 0; i < 60; i++) mk(root, `b20261031-000000-${5000 + i}`, { v: 1, order: [1], results: {}, running: {}, pending: [], parallel: 1 }, 1);
    const d = await startDaemon({ dir, root, runBatch: async () => {}, log: () => {}, resumeOnStart: false });
    try {
      const sock = await connectDaemon({ dir, spawnDaemon: null });
      let ticks = 0, stop = false;
      const spin = () => { if (!stop) { ticks++; setImmediate(spin); } };
      spin();
      const before = scanStats.parses;
      const st = await request(sock, { op: "status" });
      stop = true;
      assert.equal(st.type, "status");
      assert.ok(ticks >= 60, `loop turned ${ticks} times during the scan (one yield per batch expected)`);
      assert.ok(scanStats.parses - before <= 60, `parsed ${scanStats.parses - before} states for 60 batches`);
      const mid = scanStats.parses;
      await request(await connectDaemon({ dir, spawnDaemon: null }), { op: "status" });
      assert.equal(scanStats.parses, mid, "unchanged files are not parsed again");
    } finally { await d.close(); }
  });

  it("#5531: close kills the daemon's own tracked child processes", async () => {
    const dir = tmpDir("schedd-kill-"), root = join(dir, "batches");
    let called = 0;
    const d = await startDaemon({ dir, root, runBatch: async () => {}, log: () => {}, resumeOnStart: false, killChildren: () => { called++; return 0; } });
    await d.close();
    assert.equal(called, 1);
    const p = runWithInput("sleep", ["30"], "").catch((e) => e);
    await until(() => trackedChildCount() === 1, 5000);
    assert.equal(killTrackedChildren(), 1);
    assert.ok((await p) instanceof Error, "the killed child rejects");
    assert.equal(trackedChildCount(), 0);
  });

  it("#5531: long-unhosted batch abandoned once", async () => {
    const dir = tmpDir("schedd-abandon-"), root = join(dir, "batches");
    const blocked = mk(root, "b20261001-000000-6001", { v: 1, order: [2, 9], results: {}, running: {}, pending: [2], deps: { 2: [9] }, parallel: 1 }, 20);
    const logs = [], calls = [];
    const d = await startDaemon({ dir, root, runBatch: async ({ argv }) => { calls.push(argv); }, log: (l) => logs.push(l), resumeOnStart: false, stallCheckMs: 50, stallMin: 10 });
    try {
      await until(() => blocked.readCancel()?.reason === "abandoned", 8000);
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(logs.filter((l) => /abandoned/.test(l)).length, 1, "reported once");
      assert.equal(calls.length, 0, "nothing ready: not re-hosted");
      const st = await request(await connectDaemon({ dir, spawnDaemon: null }), { op: "status" });
      assert.deepEqual(st.abandoned, [blocked.id]);
      const again = await request(await connectDaemon({ dir, spawnDaemon: null }), { op: "status" });
      assert.deepEqual(again.abandoned, [], "status reports an abandoned batch once");
    } finally { await d.close(); }
  });

  it("#5531: long-unhosted batch with a ready issue is re-hosted, not abandoned", async () => {
    const dir = tmpDir("schedd-rehost-old-"), root = join(dir, "batches");
    const ready = mk(root, "b20261001-000000-6002", { v: 1, order: [3], results: {}, running: {}, pending: [3], parallel: 1 }, 20);
    const calls = [];
    const runBatch = async ({ argv, sink }) => { calls.push(argv); sink.batch({ id: ready.id, dir: ready.dir }); return await new Promise(() => {}); };
    const d = await startDaemon({ dir, root, runBatch, log: () => {}, resumeOnStart: false, stallCheckMs: 50, stallMin: 10 });
    try {
      await until(() => calls.length === 1, 8000);
      await new Promise((r) => setTimeout(r, 300));
      assert.deepEqual(calls[0], ["--resume", ready.id]);
      assert.equal(ready.readCancel(), null);
      const st = await request(await connectDaemon({ dir, spawnDaemon: null }), { op: "status" });
      assert.deepEqual(st.rehosted, [ready.id]);
      assert.deepEqual((await request(await connectDaemon({ dir, spawnDaemon: null }), { op: "status" })).rehosted, [], "reported once");
    } finally { await d.close(); }
  });
});

it("#6677: stall line names the blocking span", async () => {
  const log = createSpanLog({ minMs: 10 });
  let t = 0;
  const fake = createSpanLog({ minMs: 10, clock: () => t });
  fake.time("fast", () => { t += 5; });
  fake.time("readLog b1", () => { t += 3000; });
  fake.time("other", () => { t += 400; });
  assert.equal(fake.attribute(0, t), "readLog b1 3.0s, other 0.4s");
  assert.equal(fake.attribute(t + 1, t + 2), "");
  assert.equal(log.time("x", () => 7), 7);
  const dir = tmpDir("schedd-lag-"), root = join(dir, "batches"), lines = [];
  let block = false;
  const d = await startDaemon({ dir, root, log: (m) => lines.push(m), resumeOnStart: false, lockCheckMs: 100, lagMs: 100, spanMinMs: 50,
    installedVersion: () => { if (block) { block = false; const e = Date.now() + 1500; while (Date.now() < e); } return "1.0.0"; }, runBatch: async () => ({}) });
  try {
    await until(() => lines.some((l) => l.includes("listening")));
    block = true;
    await until(() => lines.some((l) => l.includes("event loop stalled")), 8000);
    assert.match(lines.find((l) => l.includes("event loop stalled")), /slow sync steps: installedVersion 1\.\ds/);
  } finally { await d.close(); }
});
