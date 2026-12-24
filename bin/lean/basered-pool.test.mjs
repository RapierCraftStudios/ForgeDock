// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6528: the base probe as a pool sandbox job with a router-cached verdict.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { makePoolProbe, probeSpec, probeJobId, routerVerdicts, probeLimits, timeoutText, MAX_HOLD_MS, START_RESERVE_MS, PROBE_PROGRAM } from "./basered-pool.mjs";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "../tests/_tmp.mjs";
import { clearBaseVerdicts } from "./basered.mjs";

const SHA = "b".repeat(40), SHA2 = "c".repeat(40);
const base = { repo: "o/r", base: "staging", commands: ["guard"], timeoutMs: 1000 };
const mkGit = (sha) => async (a) => (a[0] === "log" ? `${sha}\x1ffix: x (#7)\x1f` : "");
const mkTransport = (rc, calls = { launch: [], destroy: [] }) => ({
  calls,
  async launch(spec) { calls.launch.push(spec); },
  async result() { return { sha: JSON.parse(calls.launch.at(-1).env.BASEPROBE_SPEC).sha, runs: [{ command: "guard", rc, output: "tests/guard.test.mjs failed" }] }; },
  async status() { return "exited"; },
  async destroy(id) { calls.destroy.push(id); return true; },
});
const mkCache = () => { const m = new Map(), calls = { get: 0, put: 0 }; return { m, calls, get: async (k) => { calls.get++; return m.get(k.sha) ?? null; }, put: async (k, v) => { calls.put++; m.set(k.sha, v); } }; };
const settle = () => new Promise((r) => setTimeout(r, 20));

describe("pool base probe (#6528)", () => {
  it("pool probe never runs invariants on the dispatcher host", async () => {
    clearBaseVerdicts();
    const t = mkTransport(0), cache = mkCache();
    let hostRuns = 0;
    const probe = makePoolProbe({ transport: t, verdicts: cache, fallback: { runCommand: async () => { hostRuns++; return { rc: 0, output: "" }; } }, sleep: async () => {} });
    const first = await probe({ ...base, readSha: async () => SHA, git: mkGit(SHA) });
    assert.deepEqual([first.pending, first.red], [true, false], "admission waits: pending, not a stale or green verdict");
    await settle();
    const v = await probe({ ...base, readSha: async () => SHA, git: mkGit(SHA) });
    assert.deepEqual([v.pending, v.red, v.sha], [undefined, false, SHA]);
    assert.equal(hostRuns, 0);
    assert.equal(t.calls.launch.length, 1);
    assert.equal(t.calls.launch[0].id, probeJobId("o/r", "staging", SHA));
    assert.equal(cache.calls.put, 1);
  });

  it("red verdict carries attribution and is shared through the router cache with a second dispatcher", async () => {
    clearBaseVerdicts();
    const cache = mkCache(), t1 = mkTransport(1);
    const p1 = makePoolProbe({ transport: t1, verdicts: cache, sleep: async () => {} });
    await p1({ ...base, readSha: async () => SHA, git: mkGit(SHA) });
    await settle();
    clearBaseVerdicts(); // another dispatcher process: empty local cache
    const t2 = mkTransport(1);
    const p2 = makePoolProbe({ transport: t2, verdicts: cache, sleep: async () => {} });
    const v = await p2({ ...base, readSha: async () => SHA, git: mkGit(SHA) });
    assert.equal(v.red, true);
    assert.equal(v.att.issue, 7);
    assert.equal(t2.calls.launch.length, 0, "router cache hit: no second job");
  });

  it("a moved sha is never served the old verdict: it launches a new job", async () => {
    clearBaseVerdicts();
    const t = mkTransport(0), probe = makePoolProbe({ transport: t, verdicts: mkCache(), sleep: async () => {} });
    await probe({ ...base, readSha: async () => SHA, git: mkGit(SHA) });
    await settle();
    const v = await probe({ ...base, readSha: async () => SHA2, git: mkGit(SHA2) });
    assert.equal(v.pending, true);
    assert.equal(t.calls.launch.length, 2);
  });

  it("a failed job is no evidence (no verdict, not red) and is retried only after a delay", async () => {
    clearBaseVerdicts();
    let clock = 0;
    const t = { ...mkTransport(0), async launch() { throw new Error("pool down"); } };
    const probe = makePoolProbe({ transport: t, verdicts: mkCache(), sleep: async () => {}, now: () => clock });
    await probe({ ...base, readSha: async () => SHA, git: mkGit(SHA) });
    await settle();
    const v = await probe({ ...base, readSha: async () => SHA, git: mkGit(SHA) });
    assert.deepEqual([v.red, v.pending, v.noVerdict.state, v.noVerdict.error], [false, undefined, "ended", "pool down"]);
    assert.doesNotMatch(v.noVerdict.detail, /pool down/, "#7048: the transport error stays out of the text posted on issues");
  });

  it("#7017: after a failure the sha stays open when the next pass comes later than the retry delay, and a retry's verdict is served", async () => {
    clearBaseVerdicts();
    let clock = 0, down = true;
    const t = mkTransport(0), launch = t.launch;
    t.launch = async (spec) => { await launch(spec); if (down) throw new Error("clone failed"); };
    const probe = makePoolProbe({ transport: t, verdicts: mkCache(), sleep: async () => {}, now: () => clock });
    const ask = () => probe({ ...base, readSha: async () => SHA, git: mkGit(SHA) });
    assert.equal((await ask()).pending, true);
    for (let i = 0; i < 3; i++) { await settle(); clock += 90_000; assert.equal((await ask()).noVerdict.state, "ended", "a retry holds nothing"); }
    assert.equal(t.calls.launch.length, 4, "it is still retried");
    await settle(); down = false; clock += 90_000;
    assert.equal((await ask()).noVerdict.state, "ended");
    await settle();
    assert.equal((await ask()).red, false);
  });

  it("#7017: a base that keeps moving holds admissions for at most maxHoldMs without a verdict", async () => {
    clearBaseVerdicts();
    let clock = 0, i = 0;
    const t = { ...mkTransport(0), launch: () => new Promise(() => {}) };
    const probe = makePoolProbe({ transport: t, sleep: async () => {}, maxHoldMs: 300_000, now: () => clock });
    const ask = () => { const sha = String(i++ % 10).repeat(40); return probe({ ...base, readSha: async () => sha, git: mkGit(sha) }); };
    assert.equal((await ask()).pending, true);
    clock = 200_000; assert.equal((await ask()).pending, true);
    clock = 300_000;
    const v = await ask();
    assert.equal(v.noVerdict.state, "running");
    assert.match(v.noVerdict.detail, /still running, 300 s after the wait began: `guard`/);
  });

  it("without a transport it is the host probeBase", async () => {
    clearBaseVerdicts();
    let ran = 0;
    const probe = makePoolProbe({ fallback: { runCommand: async () => { ran++; return { rc: 0, output: "" }; } } });
    const v = await probe({ ...base, cwd: process.cwd(), readSha: async () => SHA, git: async (a) => (a[0] === "rev-parse" ? SHA : "") });
    assert.equal(v?.red, false);
    assert.ok(ran >= 1);
  });

  it("probeSpec: a deterministic id, the base branch as the clone ref and the sha in the program spec; routerVerdicts treats errors and sha mismatches as a miss", async () => {
    const s = probeSpec({ ...base, sha: SHA });
    assert.equal(s.repo.ref, "staging");
    assert.equal(JSON.parse(s.env.BASEPROBE_SPEC).sha, SHA);
    assert.equal(s.id, probeJobId("o/r", "staging", SHA));
    assert.match(s.id, /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
    assert.equal(await routerVerdicts(async () => { throw new Error("down"); }).get({ ...base, sha: SHA }), null);
    assert.equal(await routerVerdicts(async () => ({ status: 200, data: { verdict: { sha: SHA2, red: false } } })).get({ ...base, sha: SHA }), null);
    await routerVerdicts(async () => { throw new Error("down"); }).put({ ...base, sha: SHA }, {});
  });
});

describe("pool base probe parity with the host probe (release #6597 BUG-1)", () => {
  it("the sandbox program runs guards with BASE_SHA and LANE_CHECK_BASE set to the probed sha", () => {
    const dir = tmpDir("baseprobe-");
    const g = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
    g("init", "-q"); fs.writeFileSync(path.join(dir, "a"), "1"); g("add", "a"); g("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "a");
    const sha = g("rev-parse", "HEAD"), out = path.join(dir, "res.json");
    const spec = { sha, commands: ['test "$BASE_SHA" = "$LANE_CHECK_BASE" && echo "$BASE_SHA"'], timeoutMs: 10_000, out };
    execFileSync(process.execPath, ["-e", PROBE_PROGRAM], { cwd: dir, env: { ...process.env, BASE_SHA: "", LANE_CHECK_BASE: "", BASEPROBE_SPEC: JSON.stringify(spec) } });
    const res = JSON.parse(fs.readFileSync(out, "utf8"));
    assert.equal(res.runs[0].rc, 0); assert.equal(res.runs[0].output.trim(), sha);
  });

  it("#7017: the spec's ref clones the way the sandbox entrypoint does, and the program checks out the exact sha behind the branch tip", () => {
    const dir = tmpDir("baseprobe-clone-"), up = path.join(dir, "up"), wt = path.join(dir, "work", "repo"), out = path.join(dir, "res.json");
    fs.mkdirSync(up);
    const g = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
    const commit = (m) => { fs.writeFileSync(path.join(up, "a"), m); g(up, "add", "a"); g(up, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", m); return g(up, "rev-parse", "HEAD"); };
    g(up, "init", "-q", "-b", "staging");
    const sha = commit("one"); commit("two");
    const s = probeSpec({ ...base, sha, commands: ["cat a"], timeoutMs: 10_000 });
    g(dir, "clone", "--quiet", "--branch", s.repo.ref, up, wt); // pool/image/entrypoint.sh checkout_repo, which then starts the command in the clone
    execFileSync(s.command[0], s.command.slice(1), { cwd: wt, env: { ...process.env, BASEPROBE_SPEC: JSON.stringify({ ...JSON.parse(s.env.BASEPROBE_SPEC), out }) } });
    const res = JSON.parse(fs.readFileSync(out, "utf8"));
    assert.equal(res.sha, sha); assert.deepEqual([res.runs[0].rc, res.runs[0].output], [0, "one"]);
  });

  it("a red run that reports a missing tracked file is a broken probe tree: no red verdict is cached", async () => {
    clearBaseVerdicts();
    const cache = mkCache();
    const t = { calls: { launch: [], destroy: [] }, async launch(spec) { this.calls.launch.push(spec); },
      async result() { return { sha: SHA, runs: [{ command: "guard", rc: 1, output: "Error: ENOENT: no such file or directory, open 'scripts/guard.mjs'" }] }; },
      async status() { return "exited"; }, async destroy() { return true; } };
    const git = async (a) => (a[0] === "ls-tree" ? "scripts/guard.mjs\nREADME.md" : a[0] === "log" ? `${SHA}\x1ffix: x (#7)\x1f` : "");
    const probe = makePoolProbe({ transport: t, verdicts: cache, sleep: async () => {} });
    await probe({ ...base, readSha: async () => SHA, git });
    await settle();
    const v = await probe({ ...base, readSha: async () => SHA, git });
    assert.equal(v?.red ?? false, false);
    assert.ok(![...cache.m.values()].some((x) => x.red), "no red verdict shared through the router");
  });
});

describe("#7048: the base check's limits fit inside the launch wait", () => {
  const repo = () => {
    const dir = tmpDir("baseprobe-hang-"), g = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
    g("init", "-q"); fs.writeFileSync(path.join(dir, "a"), "1"); g("add", "a"); g("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "a");
    return { dir, sha: g("rev-parse", "HEAD"), out: path.join(dir, "res.json") };
  };
  const runProgram = ({ dir, sha, out }, commands, limits) => {
    execFileSync(process.execPath, ["-e", PROBE_PROGRAM], { cwd: dir, env: { ...process.env, BASEPROBE_SPEC: JSON.stringify({ sha, commands, ...limits, out }) } });
    return JSON.parse(fs.readFileSync(out, "utf8"));
  };
  const alive = (pid) => { try { return !/^\d+ \(.*\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return false; } };
  const resultTransport = (results, specs = []) => ({ specs, async launch(s) { specs.push(JSON.parse(s.env.BASEPROBE_SPEC)); }, async result() { return results[Math.min(specs.length, results.length) - 1]; }, async status() { return "exited"; }, async destroy() { return true; } });
  const HUNG = { sha: SHA, runs: [{ command: "guard", rc: 124, timedOut: true, output: "lint..." }], timeouts: [{ command: "guard", ms: 270_000, output: "lint..." }, { command: "guard", ms: 270_000, output: "lint..." }] };

  it("two attempts plus the start reserve never exceed the wait, whatever the repo's own command limit is", () => {
    for (const waitMs of [120_000, MAX_HOLD_MS, 1_200_000, 3_600_000]) for (const commandMs of [null, 60_000, 900_000, 3_600_000]) {
      const l = probeLimits({ waitMs, commandMs });
      assert.ok(2 * l.timeoutMs <= l.budgetMs && l.budgetMs + START_RESERVE_MS <= waitMs, JSON.stringify({ waitMs, commandMs, l }));
    }
    assert.deepEqual(probeLimits({ commandMs: 900_000 }), { budgetMs: 540_000, timeoutMs: 270_000 });
    assert.equal(probeLimits({ commandMs: 60_000 }).timeoutMs, 60_000, "a shorter configured limit wins");
  });

  it("a guard that hangs on its first run and passes on the retry gives a green result, and nothing it started survives", { skip: process.platform !== "linux" }, () => {
    const r = repo(), pids = path.join(r.dir, "pids");
    // the hang is a grandchild that ignores SIGTERM and holds stdout open, as a tool under `sh` > `bash` > `python3` does
    const guard = `if [ -f ${pids} ]; then echo ok; else echo checking; sh -c 'trap "" TERM; echo $$ > ${pids}; while :; do sleep 0.2; done' & wait; fi`;
    const t0 = Date.now(), res = runProgram(r, [guard], { timeoutMs: 1500, budgetMs: 20_000 });
    assert.deepEqual([res.runs.length, res.runs[0].rc, res.runs[0].output.trim()], [1, 0, "ok"]);
    assert.equal(res.timeouts.length, 1);
    assert.equal(res.timeouts[0].command, guard); assert.ok(res.timeouts[0].ms >= 1500); assert.match(res.timeouts[0].output, /checking/);
    assert.ok(Date.now() - t0 < 20_000);
    assert.equal(alive(Number(fs.readFileSync(pids, "utf8"))), false, "the hung grandchild is dead");
  });

  it("commands that all hang end at the budget, and the ones left without time are reported, not run", () => {
    const t0 = Date.now(), res = runProgram(repo(), ["sleep 30", "sleep 31"], { timeoutMs: 1500, budgetMs: 3000 });
    assert.ok(Date.now() - t0 < 15_000);
    assert.ok(res.runs.every((x) => x.rc === 124 && x.timedOut));
    assert.match(timeoutText(res.timeouts), /`sleep 30` timed out after \d+ s, then again had no time left to run/);
  });

  it("the waited-for job gets the derived limits; a command that times out twice is no verdict, and the unwaited retry gets the repo's own limit", async () => {
    clearBaseVerdicts();
    let clock = 0;
    const cache = mkCache(), t = resultTransport([HUNG]);
    const probe = makePoolProbe({ transport: t, verdicts: cache, sleep: async () => {}, now: () => clock });
    const ask = () => probe({ ...base, timeoutMs: 900_000, readSha: async () => SHA, git: mkGit(SHA) });
    assert.equal((await ask()).pending, true);
    assert.deepEqual([t.specs[0].timeoutMs, t.specs[0].budgetMs], [270_000, 540_000]);
    await settle();
    const v = await ask();
    assert.equal(v.noVerdict.state, "ended");
    assert.match(v.noVerdict.detail, /`guard` timed out after 270 s, then again timed out after 270 s/);
    assert.equal(cache.calls.put, 0, "a hang is never cached as green");
    clock += 90_000; await ask();
    assert.equal(t.specs[1].timeoutMs, Math.min(900_000, probeLimits({ waitMs: 30 * 60_000 }).timeoutMs));
    await settle(); clock += 90_000;
    assert.equal((await ask()).noVerdict.state, "ended");
    assert.equal(t.specs.length, 2, "timed out at the full limit too: not probed again");
  });

  it("#7053: a check that ended without a verdict ends the wait: the next base sha is waited for in full, and its wait time is its own", async () => {
    clearBaseVerdicts();
    let clock = 0, sha = SHA, running = false;
    const t = { ...resultTransport([HUNG]), async status() { return running ? "running" : "exited"; } };
    const result = t.result; t.result = async () => (running ? null : result());
    const parked = []; // the running job sleeps until the test ends it
    const probe = makePoolProbe({ transport: t, verdicts: mkCache(), sleep: () => (running ? new Promise((r) => parked.push(r)) : Promise.resolve()), now: () => clock });
    const ask = () => probe({ ...base, readSha: async () => sha, git: mkGit(sha) });
    await ask(); await settle(); // the first check of SHA hangs twice
    assert.equal((await ask()).noVerdict.state, "ended");
    clock += 90_000; await ask(); await settle(); // so does its background retry: SHA is never probed again
    clock += 3_600_000;
    assert.equal((await ask()).noVerdict.state, "ended");
    assert.equal(t.specs.length, 2);
    sha = SHA2; running = true;
    const first = await ask();
    assert.deepEqual([first.pending, first.noVerdict], [true, undefined], "launches wait for the new sha's check");
    assert.equal(t.specs.length, 3);
    clock += MAX_HOLD_MS - 1; assert.equal((await ask()).pending, true, "for the whole wait");
    clock += 1;
    const late = await ask();
    assert.equal(late.noVerdict.state, "running");
    assert.match(late.noVerdict.detail, /still running, 600 s after the wait began/);
    running = false; parked.forEach((r) => r()); await settle();
  });

  it("a hang that passed on the retry is a verdict that still names the hang; a longer configured wait raises the limit", async () => {
    clearBaseVerdicts();
    const t = resultTransport([{ sha: SHA, runs: [{ command: "guard", rc: 0, output: "" }], timeouts: HUNG.timeouts.slice(0, 1) }]);
    const probe = makePoolProbe({ transport: t, verdicts: mkCache(), sleep: async () => {}, maxHoldMs: 1_200_000 });
    const ask = () => probe({ ...base, timeoutMs: 900_000, readSha: async () => SHA, git: mkGit(SHA) });
    await ask(); await settle();
    const v = await ask();
    assert.deepEqual([v.red, v.noVerdict, v.timeouts[0].ms, t.specs[0].timeoutMs], [false, undefined, 270_000, 570_000]);
  });

  it("a red command stays red evidence when another one hangs", async () => {
    clearBaseVerdicts();
    const t = resultTransport([{ ...HUNG, runs: [...HUNG.runs, { command: "other", rc: 1, output: "tests/x.test.mjs failed" }] }]);
    const probe = makePoolProbe({ transport: t, verdicts: mkCache(), sleep: async () => {} });
    const ask = () => probe({ ...base, commands: ["guard", "other"], readSha: async () => SHA, git: mkGit(SHA) });
    await ask(); await settle();
    const v = await ask();
    assert.deepEqual([v.red, v.commands], [true, ["other"]]);
  });
});
