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

  it("without a transport it is the host probeBase", async () => {
    clearBaseVerdicts();
    let ran = 0;
    const probe = makePoolProbe({ fallback: { runCommand: async () => { ran++; return { rc: 0, output: "" }; } } });
    const v = await probe({ ...base, cwd: process.cwd(), readSha: async () => SHA, git: async (a) => (a[0] === "rev-parse" ? SHA : "") });
    assert.equal(v?.red, false);
    assert.ok(ran >= 1);
  });

  it("probeSpec: a deterministic id and the sha pinned as the checkout ref; routerVerdicts treats errors and sha mismatches as a miss", async () => {
    const s = probeSpec({ ...base, sha: SHA });
    assert.equal(s.repo.ref, SHA);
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
    execFileSync(process.execPath, ["-e", PROBE_PROGRAM.replaceAll('"/work"', JSON.stringify(dir))], { env: { ...process.env, BASE_SHA: "", LANE_CHECK_BASE: "", BASEPROBE_SPEC: JSON.stringify(spec) } });
    const res = JSON.parse(fs.readFileSync(out, "utf8"));
    assert.equal(res.runs[0].rc, 0); assert.equal(res.runs[0].output.trim(), sha);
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
