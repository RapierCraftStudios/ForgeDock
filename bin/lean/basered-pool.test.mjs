// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6528: the base probe as a pool sandbox job with a router-cached verdict.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { makePoolProbe, probeSpec, probeJobId, routerVerdicts, PROBE_PROGRAM } from "./basered-pool.mjs";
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

  it("a failed job is no evidence (null, not red) and is retried only after a delay", async () => {
    clearBaseVerdicts();
    let clock = 0;
    const t = { ...mkTransport(0), async launch() { throw new Error("pool down"); } };
    const probe = makePoolProbe({ transport: t, verdicts: mkCache(), sleep: async () => {}, now: () => clock });
    await probe({ ...base, readSha: async () => SHA, git: mkGit(SHA) });
    await settle();
    assert.equal(await probe({ ...base, readSha: async () => SHA, git: mkGit(SHA) }), null);
  });

  it("#7017: after a failure the sha stays open when the next pass comes later than the retry delay, and a retry's verdict is served", async () => {
    clearBaseVerdicts();
    let clock = 0, down = true;
    const t = mkTransport(0), launch = t.launch;
    t.launch = async (spec) => { await launch(spec); if (down) throw new Error("clone failed"); };
    const probe = makePoolProbe({ transport: t, verdicts: mkCache(), sleep: async () => {}, now: () => clock });
    const ask = () => probe({ ...base, readSha: async () => SHA, git: mkGit(SHA) });
    assert.equal((await ask()).pending, true);
    for (let i = 0; i < 3; i++) { await settle(); clock += 90_000; assert.equal(await ask(), null, "a retry holds nothing"); }
    assert.equal(t.calls.launch.length, 4, "it is still retried");
    await settle(); down = false; clock += 90_000;
    assert.equal(await ask(), null);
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
    clock = 300_000; assert.equal(await ask(), null);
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
