// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../tests/_tmp.mjs";
import { releaseFromCli, readReleaseConfig, openRelease, newReleaseId, withStubs, RELEASE_STEPS } from "./release.mjs";
import { reviewStep, fixStep, realSeam } from "./release-review.mjs";
import { postMergeStep } from "./release-postmerge.mjs";

const DISK = [{ mount: "/", type: "ext4" }]; // CI /tmp can be tmpfs, which assertDiskPath refuses
const tmp = () => tmpDir("release-");
const REPO = "o/r", HEAD = "a".repeat(40);

/** io fake; `world` tunes the gh answers. */
function fakeIo(world = {}) {
  const calls = [], par = [], printed = [];
  const w = { lanes: [], openStaging: [], batches: [], releasePr: [{ number: 7, headRefOid: HEAD, url: "u" }], comments: [{ body: "<!-- FORGE:GATE_PASS:TYPE=staging-review -->" }], gate: "success", ...world };
  const io = {
    calls, par, printed, now: () => 1_700_000_000_000, print: (l) => printed.push(l),
    sleeps: [], ran: [], sleep: async (ms) => { io.sleeps.push(ms); },
    run: async (cmd) => { io.ran.push(cmd); return { ok: io.ran.length >= (w.artifactOkAt ?? 1) }; },
    runningLanes: async () => w.lanes,
    batches: async () => w.batches,
    setParallel: async (id, k) => { par.push([id, k]); },
    gh: async (a) => {
      calls.push(a);
      const j = a.join(" ");
      const pm = w.pm?.(a); if (pm !== undefined) return pm;
      if (a[0] === "pr" && a[1] === "list" && a.includes("--state") && a[a.indexOf("--state") + 1] === "open") return JSON.stringify(a.includes("--head") ? w.releasePr : w.openStaging);
      if (a[0] === "pr" && a[1] === "list") return JSON.stringify([]);
      if (a[0] === "pr" && a[1] === "create") return "https://github.com/o/r/pull/9";
      if (a[0] === "pr" && a[1] === "view" && j.includes("--json state,mergeCommit,headRefOid")) return JSON.stringify({ state: w.prState ?? "OPEN", mergeCommit: w.prState === "MERGED" ? { oid: "m".repeat(40) } : null, headRefOid: HEAD, headRefName: "release/x" });
      if (j.includes("--json headRefOid")) return JSON.stringify({ headRefOid: HEAD });
      if (j.includes("--json comments")) return JSON.stringify({ comments: w.comments });
      if (a[0] === "api" && /\/commits\/[^/]+\/status$/.test(a[1])) return JSON.stringify(io.reran && w.afterRerun ? [{ name: "forge/deploy-gate", conclusion: w.afterRerun }] : w.statusGate ? [{ name: "forge/deploy-gate", conclusion: w.statusGate }] : []);
      if (a[0] === "api") return JSON.stringify(w.gate ? [{ name: "forge/deploy-gate", conclusion: w.gate }] : []);
      if (a[0] === "pr" && a[1] === "merge") return "";
      if (a[0] === "run" && a[1] === "list") return JSON.stringify(w.noRun ? [] : [{ databaseId: 42 }]);
      if (a[0] === "run" && a[1] === "rerun") { if (w.rerunFails) throw new Error("run in progress"); io.reran = (io.reran ?? 0) + 1; return ""; }
      throw new Error(`unexpected gh ${j}`);
    },
  };
  io.ciGreen = { isDraft: async () => true }; // real ci-green steps skip like a draft PR: CI waiting is tested in release-cigreen.test.mjs
  if (w.scorecard) io.scorecard = w.scorecard;
  return io;
}
const ok = async () => ({ ok: true });

describe("unmanaged release carries no epoch (#5553)", () => {
  it("promotion merges with the plain argv and makes no ledger call", async () => {
    const mod = await import("./release.mjs");
    const io = fakeIo();
    io.api = async () => { throw new Error("no ledger call expected"); };
    const out = await mod.runRelease({ io, repo: REPO, root: tmp(), mounts: DISK, id: newReleaseId(), opts: { merge: true }, config: {}, branches: { staging: "staging", default: "main" }, steps: mod.withStubs({ "ci-green": ok, review: ok, fixes: ok, "post-merge": ok }) });
    assert.equal(out.status, "done");
    const merge = io.calls.find((a) => a[0] === "pr" && a[1] === "merge");
    assert.deepEqual(merge, ["pr", "merge", "7", "--repo", REPO, "--merge", "--match-head-commit", HEAD]);
  });
});

describe("legacy managed promotion without a fence (#5561 regression)", () => {
  it("a failing deploy-gate still reads the policy to rerun infra flakes (as before the managed split)", async () => {
    const mod = await import("./release.mjs");
    const io = fakeIo({ gate: "failure" });
    const shown = [];
    io.git = (a) => { if (a[0] === "show") shown.push(a[1]); throw new Error("no git"); };
    await mod.runRelease({ io, repo: REPO, root: tmp(), mounts: DISK, id: newReleaseId(), opts: { merge: true }, config: { managed: true }, branches: { staging: "staging", default: "main" }, steps: mod.withStubs({ "ci-green": ok, review: ok, fixes: ok, "post-merge": ok }) });
    assert.ok(shown.some((x) => x.startsWith("origin/main:")), "policy read for the flake rerun");
  });
});

describe("release job (#5211)", () => {
  const promote = async (world, { opts = {}, config = {} } = {}) => {
    const io = fakeIo(world), root = tmp(), id = newReleaseId();
    // Real preflight/release-pr/promotion, with review/fixes/post-merge replaced by no-ops.
    const mod = await import("./release.mjs");
    const out = await mod.runRelease({ io, repo: REPO, root, mounts: DISK, id, opts, config, branches: { staging: "staging", default: "main" }, steps: mod.withStubs({ "ci-green": ok, review: ok, fixes: ok, "post-merge": ok }) });
    return { io, out, root, id };
  };

  it("R3: stops at GATE_PASS without --merge / auto_merge and prints the command; never merges", async () => {
    const { io, out } = await promote({});
    assert.equal(out.status, "stopped");
    assert.ok(io.printed.some((l) => l.includes(`gh pr merge 7 --repo ${REPO} --merge --match-head-commit ${HEAD}`)));
    assert.ok(!io.calls.some((a) => a[0] === "pr" && a[1] === "merge"));
  });

  it("R3: --merge merges with --match-head-commit when forge/deploy-gate is success", async () => {
    const { io, out } = await promote({}, { opts: { merge: true } });
    assert.equal(out.status, "done");
    assert.ok(io.calls.some((a) => a[1] === "merge" && a.includes("--match-head-commit") && a.includes(HEAD)));
  });

  it("R3: release.auto_merge merges too; a non-success deploy-gate does not", async () => {
    const a = await promote({}, { config: { autoMerge: true } });
    assert.equal(a.out.status, "done");
    for (const gate of ["pending", "failure", null]) {
      const b = await promote({ gate }, { opts: { merge: true } });
      assert.equal(b.out.status, "stopped", String(gate));
      assert.ok(!b.io.calls.some((c) => c[1] === "merge"));
    }
  });

  it("#6833: release.promotion: auto merges on GATE_PASS; owner stops at GATE_PASS even with --merge; unset keeps today's behaviour", async () => {
    const mod = await import("./release.mjs");
    const auto = await promote({}, { config: mod.readReleaseConfig("release:\n  promotion: auto\n") });
    assert.equal(auto.out.status, "done");
    const owner = await promote({}, { opts: { merge: true }, config: mod.readReleaseConfig("release:\n  promotion: owner\n  auto_merge: true\n") });
    assert.equal(owner.out.status, "stopped");
    assert.ok(!owner.io.calls.some((a) => a[0] === "pr" && a[1] === "merge"));
    assert.ok(owner.io.printed.some((l) => l.includes(`gh pr merge 7 --repo ${REPO}`)), "the owner gets the merge command");
    const unset = await promote({}, { opts: { merge: true }, config: mod.readReleaseConfig("release:\n  mode: freeze\n") });
    assert.equal(unset.out.status, "done");
    assert.equal(mod.readReleaseConfig("release:\n  promotion: bogus\n  auto_merge: true\n").autoMerge, true);
    assert.equal("promotion" in mod.readReleaseConfig("release:\n  promotion: bogus\n"), false);
  });

  it("forge/deploy-gate posted as a commit status (gate-marker-check.yml) counts: no check run, status success -> merges", async () => {
    const ok = await promote({ gate: null, statusGate: "success" }, { opts: { merge: true } });
    assert.equal(ok.out.status, "done");
    assert.ok(ok.io.calls.some((a) => a[1] === "merge" && a.includes("--match-head-commit")));
    const pend = await promote({ gate: null, statusGate: "pending" }, { opts: { merge: true } });
    assert.equal(pend.out.status, "stopped");
  });

  it("#5417: a pending gate is re-run on the head, awaited, and --merge then merges", async () => {
    const r = await promote({ gate: null, statusGate: "pending", afterRerun: "success" }, { opts: { merge: true } });
    assert.equal(r.out.status, "done");
    assert.equal(r.io.reran, 1);
    assert.ok(r.io.calls.some((a) => a[0] === "run" && a.includes("--commit") && a.includes(HEAD)));
    assert.ok(r.io.calls.some((a) => a[1] === "merge"));
    assert.equal(r.io.sleeps.length, 1);
  });

  it("#5417: without --merge the wait still happens, then the merge command is printed", async () => {
    const r = await promote({ gate: null, statusGate: "pending", afterRerun: "success" });
    assert.equal(r.io.reran, 1);
    assert.ok(r.io.printed.some((l) => l.includes("gh pr merge 7")));
  });

  it("#5417: a gate that stays pending stops after the bounded polls; a failing rerun does not throw", async () => {
    const r = await promote({ gate: null, statusGate: "pending", rerunFails: true }, { opts: { merge: true } });
    assert.equal(r.out.status, "stopped");
    assert.equal(r.io.sleeps.length, 12);
    assert.ok(!r.io.calls.some((a) => a[1] === "merge"));
    const f = await promote({ gate: "failure" }, { opts: { merge: true } });
    assert.equal(f.io.sleeps.length, 0);
    assert.equal(f.io.reran, undefined);
  });

  it("#5266: a release PR merged by hand moves to post-merge with the merge sha, without the opt-in stop", async () => {
    const io = fakeIo({ prState: "MERGED" }), root = tmp(), id = newReleaseId();
    const mod = await import("./release.mjs");
    let seen = null;
    const out = await mod.runRelease({ io, repo: REPO, root, mounts: DISK, id, opts: {}, config: {}, branches: { staging: "staging", default: "main" }, steps: mod.withStubs({ "ci-green": ok, review: ok, fixes: ok, "post-merge": async (c) => { seen = c.state.steps.promotion.result; return {}; } }) });
    assert.equal(out.status, "done");
    assert.equal(seen.alreadyMerged, true);
    assert.equal(seen.mergeCommit, "m".repeat(40));
  });

  it("#5266: --merge resume on an already-merged PR does not call gh pr merge", async () => {
    const { io, out } = await promote({ prState: "MERGED" }, { opts: { merge: true } });
    assert.equal(out.status, "done");
    assert.ok(!io.calls.some((a) => a[0] === "pr" && a[1] === "merge"));
  });

  it("#5266: a release PR closed without merging stops", async () => {
    const { io, out } = await promote({ prState: "CLOSED" }, { opts: { merge: true } });
    assert.equal(out.status, "stopped");
    assert.ok(!io.calls.some((a) => a[0] === "pr" && a[1] === "merge"));
  });

  it("R3: no GATE_PASS marker never merges", async () => {
    const { io, out } = await promote({ comments: [{ body: "FORGE:GATE_FAILURE" }] }, { opts: { merge: true } });
    assert.equal(out.status, "stopped");
    assert.ok(!io.calls.some((c) => c[1] === "merge"));
  });

  it("preflight refuses while a lane runs; nothing is held", async () => {
    const { io, out } = await promote({ lanes: [{ batch: "b1", issue: 3 }], batches: [{ id: "b1", k: 4 }] });
    assert.equal(out.status, "refused");
    assert.match(out.reason, /b1#3/);
    assert.deepEqual(io.par, []);
  });

  it("preflight refuses while PRs to the staging branch are open", async () => {
    const { io, out } = await promote({ openStaging: [{ number: 12 }], batches: [{ id: "b1", k: 4 }] });
    assert.equal(out.status, "refused");
    assert.match(out.reason, /#12/);
    assert.deepEqual(io.par, []);
  });

  it("preflight holds batches at K=1 and restores the previous K at the end", async () => {
    const { io, out, root, id } = await promote({ batches: [{ id: "b1", k: 4 }, { id: "b2", k: 2 }] });
    assert.equal(out.status, "stopped");
    assert.deepEqual(io.par, [["b1", 1], ["b2", 1], ["b1", 4], ["b2", 2]]);
    assert.ok(openRelease(root, id).load().held.every((h) => h.restored));
  });

  it("release PR: reuses an open one; otherwise creates it with the bundle list", async () => {
    const a = await promote({});
    assert.ok(!a.io.calls.some((c) => c[1] === "create"));
    const b = await promote({ releasePr: [] });
    const create = b.io.calls.find((c) => c[1] === "create");
    assert.ok(create && create.includes("--head") && create.includes("staging") && create.includes("main"));
  });

  it("#6084: the release PR body carries the scorecard with regressions; a scorecard failure still creates the PR", async () => {
    const body = (c) => c[c.indexOf("--body") + 1];
    const sc = { release: "v2", against: "v1", minN: 10, values: { first_pass_rate: 0.5 }, previous: { first_pass_rate: 0.9 }, verdicts: { first_pass_rate: "regressed" }, regressions: ["first_pass_rate"] };
    const a = await promote({ releasePr: [], scorecard: async () => sc });
    const withCard = body(a.io.calls.find((c) => c[1] === "create"));
    assert.match(withCard, /Release scorecard v2/);
    assert.match(withCard, /Regressions vs v1: first-pass merge rate/);
    const b = await promote({ releasePr: [], scorecard: async () => { throw new Error("boom"); } });
    const create = b.io.calls.find((c) => c[1] === "create");
    assert.ok(create);
    assert.doesNotMatch(body(create), /scorecard/i);
  });

  it("#6621: without release.scorecard the cut never crawls comments for the scorecard and the PR body has none", async () => {
    const a = await promote({ releasePr: [] });
    const create = a.io.calls.find((c) => c[1] === "create");
    assert.ok(create);
    assert.doesNotMatch(create[create.indexOf("--body") + 1], /scorecard/i);
    assert.ok(!a.io.calls.some((c) => c.some((x) => /issues\/comments|pulls\/comments/.test(String(x)))), "no comment crawl on the release path");
    const { readReleaseConfig } = await import("./release.mjs");
    assert.equal(readReleaseConfig("release:\n  scorecard: true\n").scorecard, true);
    assert.equal(readReleaseConfig("release:\n  mode: snapshot\n").scorecard, undefined);
  });

  it("#6603: preflight records the green staging SHA for ci-green's tree reuse", async () => {
    const io = fakeIo(), root = tmp(), id = newReleaseId();
    const mod = await import("./release.mjs");
    const steps = mod.withStubs({ "ci-green": ok, review: ok, fixes: ok, "post-merge": ok });
    await mod.runRelease({ io, repo: REPO, root, mounts: DISK, id, opts: { merge: true }, config: {}, branches: {}, steps });
    assert.match(String(openRelease(root, id).load().stagingGreen?.sha), /^[0-9a-f]{7,40}$|^\S+$/);
  });

  it("R5: a killed job resumes from the last completed step", async () => {
    const io = fakeIo(), root = tmp(), id = newReleaseId();
    const mod = await import("./release.mjs");
    const ran = [];
    const rec = (n, fn) => async (ctx) => { ran.push(n); return fn(ctx); };
    const base = mod.withStubs({ "ci-green": ok, review: ok, fixes: ok, "post-merge": ok });
    const kill = async () => { throw new Error("killed"); };
    const first = { ...base, preflight: rec("preflight", base.preflight), "release-pr": rec("release-pr", base["release-pr"]), review: kill };
    await assert.rejects(() => mod.runRelease({ io, repo: REPO, root, mounts: DISK, id, opts: { merge: true }, config: {}, branches: {}, steps: first }), /killed/);
    const st = openRelease(root, id).load();
    assert.deepEqual(Object.keys(st.steps), ["preflight", "release-pr", "ci-green"]);
    const second = { ...base, preflight: rec("preflight2", base.preflight), "release-pr": rec("release-pr2", base["release-pr"]) };
    const out = await mod.runRelease({ io, repo: REPO, root, mounts: DISK, id, opts: { merge: true }, config: {}, branches: {}, steps: second });
    assert.equal(out.status, "done");
    assert.deepEqual(ran, ["preflight", "release-pr"]); // preflight/release-pr not run again
  });

  it("#5779: resuming a release stuck after a BLOCK DEPLOY review reaches the fix step despite a CI run that never completes", async () => {
    const root = tmp(), id = newReleaseId(), io = fakeIo(), mod = await import("./release.mjs");
    const at = new Date(io.now()).toISOString();
    const review = { pr: 7, head: HEAD, verdict: "BLOCK DEPLOY", marker: "FORGE:GATE_FAILURE", blocking: [101], filed: [101], ciFailing: 1, items: [] };
    openRelease(root, id, DISK).save({ v: 1, id, repo: REPO, startedAt: at, held: [], steps: { preflight: { done: true, at, result: {} }, "release-pr": { done: true, at, result: { pr: 7, head: HEAD } }, "ci-green": { done: true, at, result: {} }, review: { done: true, at, result: review } } });
    const stuckGh = (a) => {
      if (a[0] === "run" && a[1] === "list") return JSON.stringify([{ databaseId: 1, name: "Shell Compatibility", status: "in_progress", conclusion: "" }, { databaseId: 2, name: "CI", status: "completed", conclusion: "failure" }]);
      if (a[0] === "run" && a[1] === "view") return "boom";
      throw new Error(`unexpected gh ${a.join(" ")}`);
    };
    const waits = [], log = [];
    const real = realSeam({ repo: REPO, def: "main", env: {}, cwd: "/tmp", gh: stuckGh, io: { now: () => 0, sleep: async (ms) => { waits.push(ms); }, print: () => {} } });
    io.ciGreen = { now: () => 0, sleep: async () => {}, isDraft: async () => false, headOf: async () => HEAD, checks: async () => [], required: async () => [] };
    io.review = {
      failedJobs: real.failedJobs, headOf: async () => HEAD, issueMerged: async () => false,
      fileDeferred: async () => [], fileFixIssue: async () => { log.push("fix-issue"); return 200; },
      runLane: async () => { log.push("lane"); return { terminalReason: "merged" }; },
      pre: async () => ({ code: 1, data: null, lines: ["stopped"] }), // ends the delta review right after the fix lane
    };
    const timer = new Promise((_, rej) => setTimeout(() => rej(new Error("still waiting after 5000ms")), 5000).unref());
    const out = await Promise.race([mod.runRelease({ io, repo: REPO, root, mounts: DISK, id, opts: { merge: true }, config: { reviewFixes: true }, branches: { staging: "staging", default: "main" }, steps: mod.withStubs({ "post-merge": ok }) }), timer]);
    assert.deepEqual(log, ["fix-issue", "lane"]);
    assert.deepEqual(waits, []);
    assert.equal(out.step, "fixes"); // reached the fix step and ran it, not stopped at review
  });

  it("unfinished steps return a blocked result that names the manual path; the job exits blocked", async () => {
    for (const r of [await reviewStep({}), await fixStep({})]) { assert.equal(r.blocked, true); assert.match(r.reason, /manual path/); }
    const io = fakeIo(), root = tmp();
    io.review = { pre: async () => ({ code: 1, data: null, lines: ["stopped"] }) }; // the review step runs against a seam, never a real repo
    const out = await (await import("./release.mjs")).runRelease({ io, repo: REPO, root, mounts: DISK, id: newReleaseId(), opts: {}, config: {}, branches: {} });
    assert.equal(out.status, "blocked");
    assert.equal(out.step, "review");
  });

  it("state is written atomically under FORGEDOCK_RELEASE_DIR and is private", async () => {
    const root = tmp(), id = newReleaseId();
    openRelease(root, id, DISK).save({ v: 1 });
    assert.deepEqual(JSON.parse(readFileSync(join(root, id, "state.json"), "utf8")), { v: 1 });
    assert.ok(!existsSync(join(root, id, `state.json.tmp-${process.pid}`)));
    assert.throws(() => openRelease(root, "../x"), /invalid release id/);
  });

  it("readReleaseConfig reads auto_merge / artifact_check / version_sync", () => {
    assert.deepEqual(readReleaseConfig("release:\n  auto_merge: true\n  artifact_check: npm view x\n  version_sync: true\n"), { autoMerge: true, artifactCheck: "npm view x", versionSync: true, publishWorkflow: null });
    assert.deepEqual(readReleaseConfig(""), { autoMerge: false, artifactCheck: null, versionSync: false, publishWorkflow: null });
    assert.equal(readReleaseConfig("release:\n  publish_workflow: pub.yml\n").publishWorkflow, "pub.yml");
  });

  it("#5550: managed is off by default (config shape unchanged) and then no ledger call or GitHub write is made", async () => {
    assert.equal("managed" in readReleaseConfig("release:\n  auto_merge: true\n"), false);
    assert.equal(readReleaseConfig("release:\n  managed: false\n").managed, undefined);
    assert.equal(readReleaseConfig("release:\n  managed: true\n").managed, true);
    const apiCalls = [], ghCalls = [], io = { print() {}, now: () => 1_700_000_000_000, runningLanes: async () => [], batches: async () => [], setParallel: async () => {}, gh: async (a) => { ghCalls.push(a); return ""; }, api: async (...a) => { apiCalls.push(a); return {}; } };
    const ok = async () => ({});
    const out = await (await import("./release.mjs")).runRelease({ io, repo: REPO, root: tmp(), mounts: DISK, id: newReleaseId(), opts: {}, config: {}, branches: {}, steps: { preflight: ok, "host-preflight": ok, "release-pr": ok, "ci-green": ok, review: ok, fixes: ok, "mark-ready": ok, rehearsal: ok, promotion: ok, "post-merge": ok, deploy: async () => ({ skipped: true }) } });
    assert.equal(out.status, "done");
    assert.deepEqual(apiCalls, []);
    assert.deepEqual(ghCalls, []);
  });

  it("CLI: rejects unknown options and exits 3 on a blocked step, naming the resume command", async () => {
    const root = tmp(), io = fakeIo();
    await assert.rejects(() => releaseFromCli(["--bogus"], { io, env: { FORGEDOCK_RELEASE_DIR: root }, cwd: root, mounts: DISK }), /unknown option/);
    const code = await releaseFromCli(["--repo", REPO], { io, env: { FORGEDOCK_RELEASE_DIR: root }, cwd: root, mounts: DISK });
    assert.equal(code, 3);
    assert.ok(io.printed.some((l) => /forgedock release --resume r\d/.test(l)));
  });
});

describe("release post-merge step (#5213)", () => {
  const SHA = "b".repeat(40);
  const PKG = Buffer.from(JSON.stringify({ version: "1.2.3" })).toString("base64");
  /** gh answers for the post-merge calls; `o` tunes them. */
  const pmWorld = (o = {}) => {
    const st = { runs: o.runs ?? [[{ databaseId: 5, status: "completed", conclusion: "success" }]], runCalls: 0, dispatched: 0, syncPrs: o.syncPrs ?? [], created: 0, bodies: [], views: 0 };
    return {
      st,
      pm: (a) => {
        const j = a.join(" ");
        if (a[0] === "pr" && a[1] === "view" && j.includes("mergeCommit")) return JSON.stringify({ state: o.prState ?? "MERGED", mergeCommit: { oid: SHA } });
        if (a[0] === "run" && a[1] === "list") { assert.ok(j.includes(`--commit ${SHA}`) && j.includes(`--workflow ${o.wf ?? "publish.yml"}`)); const r = st.runs[Math.min(st.runCalls++, st.runs.length - 1)]; return JSON.stringify(r); }
        if (a[0] === "workflow" && a[1] === "run") { st.dispatched++; assert.ok(a.includes("main")); return ""; }
        if (a[0] === "api" && j.includes("contents/package.json?ref=staging") && a.includes("--jq")) return Buffer.from(JSON.stringify({ version: o.stagingVersion ?? "1.2.2" })).toString("base64");
        // #6284: the pre-cut guard reads the default branch by name; the fixture keeps it level with staging (the release is not yet published).
        if (a[0] === "api" && j.includes("contents/package.json?ref=main") && a.includes("--jq")) return Buffer.from(JSON.stringify({ version: o.stagingVersion ?? "1.2.2" })).toString("base64");
        if (a[0] === "api" && j.includes("contents/package.json") && a.includes("--jq")) return PKG;
        if (a[0] === "api" && j.includes("git/ref/heads/staging")) return "s".repeat(40);
        if (a[0] === "api" && a.includes("POST") && j.includes("git/refs")) { st.refs = (st.refs ?? 0) + 1; return ""; }
        if (a[0] === "api" && a.includes("PUT")) { (st.puts ??= []).push(a); return ""; }
        if (a[0] === "api" && j.includes("contents/") && j.includes("ref=staging")) return JSON.stringify({ sha: "f".repeat(40), content: Buffer.from(JSON.stringify({ name: "x", version: "1.2.2" })).toString("base64") });
        if (a[0] === "api" && j.includes("branches/chore/sync-version-1.2.3")) { if (o.noBranch) throw new Error("404"); return "x"; }
        if (a[0] === "pr" && a[1] === "list" && j.includes("chore/sync-version")) return JSON.stringify(st.syncPrs);
        if (a[0] === "pr" && a[1] === "create") { st.created++; st.bodies.push(a[a.indexOf("--body") + 1]); assert.ok(a.includes("staging") && a.includes("chore/sync-version-1.2.3")); return "https://github.com/o/r/pull/30"; }
        if (a[0] === "pr" && a[1] === "view" && j.includes("--json state") && Number(a[2]) >= 30) { if (o.directMerge && (st.direct ?? 0) > 0) return JSON.stringify({ state: "MERGED" }); const mss = typeof o.mss === "function" ? o.mss(st.views) : o.mss; return JSON.stringify({ state: st.views++ >= (o.mergesAfter ?? 0) ? (o.final ?? "MERGED") : "OPEN", ...(mss ? { mergeStateStatus: mss } : {}) }); }
        if (a[0] === "pr" && a[1] === "comment") { (st.comments ??= []).push(a[a.indexOf("--body") + 1]); return ""; }
        if (a[0] === "pr" && a[1] === "update-branch") { st.updated = (st.updated ?? 0) + 1; return ""; }
        if (a[0] === "pr" && a[1] === "merge" && Number(a[2]) >= 30) { if (a.includes("--auto")) { if (o.autoFails) throw new Error("auto merge is not allowed"); return ""; } st.direct = (st.direct ?? 0) + 1; if (o.directFails) throw new Error("not mergeable"); return ""; }
        return undefined;
      },
    };
  };
  const run = (o = {}, config = {}) => {
    const w = pmWorld(o), io = fakeIo({ pm: w.pm, ...o });
    const ctx = { io, repo: REPO, def: "main", staging: "staging", config: { postMerge: { publishPolls: 2, runPolls: 2, branchPolls: 2, autoPolls: 2, artifactTries: 3 }, ...config }, state: { steps: { "release-pr": { result: { pr: 7 } } } } };
    return postMergeStep(ctx).then((out) => ({ out, io, st: w.st }));
  };

  it("R1: a publish run for the merge commit is confirmed; nothing is dispatched", async () => {
    const { out, st } = await run();
    assert.equal(out.published, true);
    assert.equal(out.run, 5);
    assert.equal(st.dispatched, 0);
  });

  it("R2: no run appears -> one is dispatched on the default branch, then awaited", async () => {
    const { out, st } = await run({ runs: [[], [], [{ databaseId: 8, status: "completed", conclusion: "success" }]] });
    assert.equal(out.published, true);
    assert.equal(out.dispatched, true);
    assert.equal(st.dispatched, 1);
  });

  it("R2: a custom release.publish_workflow is used", async () => {
    const { out } = await run({ wf: "pub.yml" }, { publishWorkflow: "pub.yml" });
    assert.equal(out.published, true);
  });

  it("blocked when no run appears even after the dispatch, or the run fails or never finishes", async () => {
    const a = await run({ runs: [[]] });
    assert.equal(a.out.blocked, true); assert.equal(a.st.dispatched, 1);
    const b = await run({ runs: [[{ databaseId: 1, status: "completed", conclusion: "failure" }]] });
    assert.match(b.out.reason, /failure/);
    const c = await run({ runs: [[{ databaseId: 1, status: "in_progress", conclusion: null }]] });
    assert.match(c.out.reason, /did not finish/);
  });

  it("stopped (not blocked) while the release PR is not merged", async () => {
    const { out, st } = await run({ prState: "OPEN" });
    assert.equal(out.stopped, true);
    assert.equal(st.runCalls, 0);
  });

  it("R3: artifact_check is polled with exponential backoff until it passes; exhausting it blocks", async () => {
    const a = await run({ artifactOkAt: 3 }, { artifactCheck: "npm view x@1" });
    assert.equal(a.out.artifact, true);
    assert.deepEqual(a.io.ran, ["npm view x@1", "npm view x@1", "npm view x@1"]);
    assert.deepEqual(a.io.sleeps.slice(-2), [5000, 10000]);
    const b = await run({ artifactOkAt: 99 }, { artifactCheck: "npm view x@1" });
    assert.equal(b.out.blocked, true);
    assert.match(b.out.reason, /artifact_check/);
  });

  it("R4: version_sync opens the sync PR then enables auto-merge; staging already synced makes no calls", async () => {
    const { out, st, io } = await run({}, { versionSync: true });
    assert.equal(st.created, 1);
    assert.match(st.bodies[0], /^docs-not-needed: \S/m);
    assert.equal(out.sync.merged, true);
    assert.equal(out.sync.pr, 30);
    const kinds = io.calls.filter((a) => a[0] === "pr" && (a[1] === "create" || a[1] === "merge")).map((a) => a[1]);
    assert.deepEqual(kinds, ["create", "merge"]);
    assert.ok(io.calls.some((a) => a[1] === "merge" && a.includes("--merge") && a.includes("--auto") && !a.includes("--match-head-commit")));
    const synced = await run({ stagingVersion: "1.2.3" }, { versionSync: true });
    assert.equal(synced.out.sync.skipped, true);
    assert.ok(!synced.io.calls.some((a) => (a[0] === "pr" && ["create", "merge", "list"].includes(a[1])) || a[0] === "api" && a.join(" ").includes("branches/")));
    assert.equal(synced.st.created, 0);
  });

  it("version_sync reuses an open sync PR and skips a merged one", async () => {
    const open = await run({ syncPrs: [{ number: 31, state: "OPEN" }] }, { versionSync: true });
    assert.equal(open.st.created, 0);
    assert.ok(open.io.calls.some((a) => a[1] === "merge" && a.includes("31") && a.includes("--auto")));
    const merged = await run({ syncPrs: [{ number: 32, state: "MERGED" }] }, { versionSync: true });
    assert.equal(merged.out.sync.merged, true);
    assert.ok(!merged.io.calls.some((a) => a[1] === "merge"));
  });

  it("R5: a missing sync branch is cut from staging with a version-only commit, then the PR opens", async () => {
    const { out, st } = await run({ noBranch: true }, { versionSync: true });
    assert.equal(st.refs, 1);
    assert.deepEqual(st.puts.map((a) => a.find((x) => x.startsWith("sha="))), ["sha=" + "f".repeat(40), "sha=" + "f".repeat(40)]);
    assert.equal(st.created, 1);
    assert.equal(out.sync.merged, true);
  });

  it("#6829: an auto-merge that is not done in time, is closed, or conflicts is reported (ERROR line and a release PR comment), not blocked and not silent", async () => {
    for (const o of [{ mergesAfter: 99 }, { final: "CLOSED", mergesAfter: 0 }, { mergesAfter: 99, mss: "DIRTY" }]) {
      const { out, io, st } = await run(o, { versionSync: true });
      assert.equal(out.published, true, JSON.stringify(o));
      assert.equal(out.sync.merged, false);
      assert.match(out.sync.warning, /version-sync PR #30/);
      assert.ok(io.printed.some((l) => l.includes("ERROR") && l.includes("version-sync")), JSON.stringify(o));
      assert.match(st.comments?.[0] ?? "", /Version-sync did not complete/);
    }
  });

  it("#6829: where auto-merge is not allowed the release tool merges the sync PR itself once its checks are clean (no human step)", async () => {
    const { out, io, st } = await run({ autoFails: true, directMerge: true, mss: (n) => (n < 1 ? "BLOCKED" : "CLEAN"), mergesAfter: 99 }, { versionSync: true, postMerge: { publishPolls: 2, runPolls: 2, branchPolls: 2, autoPolls: 6, artifactTries: 3 } });
    assert.equal(out.sync.merged, true);
    assert.equal(st.direct, 1, "one direct merge, only after the status turned CLEAN");
    assert.ok(io.calls.some((a) => a[1] === "merge" && a.includes("--merge") && !a.includes("--auto") && a.includes("30")));
    assert.equal(st.comments, undefined, "nothing to report");
    assert.ok(!io.printed.some((l) => l.includes("ERROR")));
  });

  it("#6829: staging moved on (no freeze): a sync PR that is BEHIND is updated, then merges", async () => {
    const { out, st } = await run({ mss: (n) => (n < 2 ? "BEHIND" : "CLEAN"), mergesAfter: 2 }, { versionSync: true, postMerge: { publishPolls: 2, runPolls: 2, branchPolls: 2, autoPolls: 6, artifactTries: 3 } });
    assert.equal(out.sync.merged, true);
    assert.ok(st.updated >= 1);
  });

  it("#6829: no auto-merge and a direct merge that fails is reported, not silent", async () => {
    const { out, io } = await run({ autoFails: true, directFails: true, mss: "CLEAN", mergesAfter: 99 }, { versionSync: true });
    assert.equal(out.sync.merged, false);
    assert.match(out.sync.warning, /direct merge failed/);
    assert.ok(io.printed.some((l) => l.includes("ERROR")));
  });

  it("R1: through the job, a blocked post-merge is retried on resume and finishes once the run exists", async () => {
    const mod = await import("./release.mjs");
    const root = tmp(), id = newReleaseId();
    const world = (runs) => pmWorld({ runs });
    const go = async (runs) => {
      const io = fakeIo({ pm: world(runs).pm });
      const config = { postMerge: { publishPolls: 1, runPolls: 1 } };
      return mod.runRelease({ io, repo: REPO, root, mounts: DISK, id, opts: { merge: true }, config, branches: { staging: "staging", default: "main" }, steps: mod.withStubs({ "ci-green": ok, review: ok, fixes: ok }) });
    };
    assert.equal((await go([[{ databaseId: 1, status: "completed", conclusion: "failure" }]])).status, "blocked");
    assert.equal((await go([[{ databaseId: 2, status: "completed", conclusion: "success" }]])).status, "done");
  });
});

describe("snapshot releases (#5276)", () => {
  const S = "5".repeat(40), F = "f".repeat(40);
  /** git fake for a clean cut and an unmodified chain; `revList` is what `rev-list snapshot..head` answers. */
  const gitFake = (revList = "") => (a) => {
    if (a[0] === "rev-parse" && a[1].startsWith("refs/remotes/")) return `${S}\n`;
    if (a[0] === "rev-list") return revList;
    return "";
  };
  const snapWorld = (extra = {}) => ({
    releasePr: [], git: gitFake(), lanes: [{ batch: "b1", issue: 7 }], openStaging: [{ number: 5 }], batches: [{ id: "b1", k: 20 }],
    pm: (a) => (a[1] === "view" && a.includes("body") ? JSON.stringify({ body: "" }) : a[1] === "edit" ? "" : undefined), ...extra,
  });
  const go = async (world, config = { mode: "snapshot" }, opts = { merge: true }) => {
    const io = fakeIo(world);
    if (world.git) io.git = world.git;
    const mod = await import("./release.mjs");
    const out = await mod.runRelease({ io, repo: REPO, root: tmp(), mounts: DISK, id: newReleaseId(), opts, config, branches: { staging: "staging", default: "main" }, steps: mod.withStubs({ "ci-green": ok, review: ok, fixes: ok, "post-merge": ok }) });
    return { io, out };
  };

  it("readReleaseConfig reads mode / branch_pattern / fix_mode only when set; unknown values fall back", () => {
    assert.deepEqual(readReleaseConfig("release:\n  mode: snapshot\n  branch_pattern: \"rel/{date}-{n}\"\n  fix_mode: recut\n"), { autoMerge: false, artifactCheck: null, versionSync: false, publishWorkflow: null, mode: "snapshot", branchPattern: "rel/{date}-{n}", fixMode: "recut" });
    assert.deepEqual(readReleaseConfig("release:\n  mode: weird\n  fix_mode: nope\n").mode, "freeze");
    assert.equal(readReleaseConfig("release:\n  fix_mode: nope\n").fixMode, "cherry-pick");
    assert.equal("mode" in readReleaseConfig(""), false);
  });

  it("R1/R6: with lanes running and PRs open on staging, the cut refuses nothing, leaves every K alone and opens release/<id> -> main", async () => {
    const { io, out } = await go(snapWorld());
    assert.equal(out.status, "done");
    assert.deepEqual(io.par, [], "no batch K was set (no hold, no restore)");
    const create = io.calls.find((a) => a[1] === "create");
    assert.equal(create[create.indexOf("--head") + 1], "release/20231114-1");
    assert.equal(create[create.indexOf("--base") + 1], "main");
    assert.ok(!io.calls.some((a) => (a[1] === "create" || a.includes("open")) && a[a.indexOf("--head") + 1] === "staging"), "staging is never the PR head");
  });

  it("R8: promotion still merges with --match-head-commit", async () => {
    const { io } = await go(snapWorld());
    assert.ok(io.calls.some((a) => a[1] === "merge" && a.includes("--merge") && a.includes("--match-head-commit") && a.includes(HEAD)));
  });

  it("R3: a commit on the release branch that is not a recorded cherry-pick stops promotion; nothing is merged", async () => {
    const { io, out } = await go(snapWorld({ git: gitFake(`${F} ${S}\n`) }));
    assert.equal(out.status, "stopped");
    assert.match(out.reason, /not snapshot \+ recorded cherry-picks: 1 commit\(s\)/);
    assert.ok(!io.calls.some((a) => a[1] === "merge"));
  });

  it("#6829: staging HEAD red and moving: the release branch is cut at the older green commit, the PR bundle stops there, and no step re-syncs it from staging", async () => {
    const [R, G] = ["a".repeat(40), "b".repeat(40)], pushes = [];
    const git = (a) => {
      if (a[0] === "push") pushes.push(a);
      if (a[0] === "rev-parse" && a.includes("--verify")) return `${a[a.length - 1].replace(/\^\{commit\}$/, "")}\n`;
      if (a[0] === "rev-parse" && a[1].startsWith("refs/remotes/")) return `${R}\n`;
      if (a[0] === "merge-base") return ""; // every commit is an ancestor of the tip
      return a[0] === "rev-list" ? `${G}\n`.replace(G, "") : "";
    };
    const runs = { [R]: [{ name: "suite", status: "completed", conclusion: "failure", text: "assertion failed" }], [G]: [{ name: "suite", status: "completed", conclusion: "success" }] };
    const pm = (a) => {
      if (a[1] === "view" && a.includes("body")) return JSON.stringify({ body: "" });
      if (a[1] === "edit") return "";
      const p = a[0] === "api" ? (a[1] === "--paginate" ? a[2] : a[1]) : "";
      if (p.includes("/check-runs")) return JSON.stringify(runs[p.split("/commits/")[1].split("/")[0]]);
      if (p.includes("required_status_checks")) return JSON.stringify(["suite"]);
      if (p.includes("/compare/")) return `${G} ${"0".repeat(40)}\n${R} ${G}\n`; // oldest first: "sha first-parent"
      if (p.includes("contents/package.json")) return Buffer.from(JSON.stringify({ version: "1.0.0" })).toString("base64");
      if (p.endsWith("/commits/staging")) return `${R}\n`;
      return undefined;
    };
    const { io, out } = await go(snapWorld({ git, pm, lanes: [] , openStaging: [] }));
    assert.notEqual(out.status, "refused", JSON.stringify(out)); // the run goes on past preflight and the cut (promotion has no deploy-gate in this fixture)
    assert.equal(out.step, "promotion");
    assert.ok(pushes.some((a) => a.includes(`${G}:refs/heads/release/20231114-1`)), "pushed the green commit, not the red tip");
    assert.ok(!pushes.some((a) => a.some((x) => String(x).startsWith(`${R}:`))));
    assert.ok(io.printed.some((l) => /cutting at the newest green commit/.test(l)));
    assert.ok(!io.calls.some((a) => a.includes("update-branch")), "the release PR is never updated from staging");
  });

  it("R11: a release branch already in flight refuses the cut", async () => {
    const world = snapWorld({ git: (a) => (a[0] === "ls-remote" ? `${S}\trefs/heads/release/20231114-1\n` : "") });
    const { out } = await go(world);
    assert.equal(out.status, "refused");
    assert.match(out.reason, /already in flight/);
  });

  it("R4: freeze mode (and no mode) keeps the refusal on running lanes, the K=1 hold and staging as PR head", async () => {
    for (const config of [{ mode: "freeze" }, {}]) {
      const { io, out } = await go({ lanes: [{ batch: "b1", issue: 7 }] }, config);
      assert.equal(out.status, "refused");
      assert.match(out.reason, /lanes of o\/r are running/);
    }
    const { io, out } = await go({ batches: [{ id: "b1", k: 20 }], releasePr: [] }, { mode: "freeze" });
    assert.equal(out.status, "done");
    assert.deepEqual(io.par, [["b1", 1], ["b1", 20]]);
    const create = io.calls.find((a) => a[1] === "create");
    assert.equal(create[create.indexOf("--head") + 1], "staging");
  });

  it("#5562: `release verify <id>` is routed to the deploy verification, not the sha check", async () => {
    const io = { gh: async () => { throw new Error("gh must not be called"); }, print() {}, git: () => "", now: () => 0 };
    await assert.rejects(releaseFromCli(["verify", "r20260101-000000-1"], { io, cwd: tmp(), env: { ...process.env, FORGEDOCK_RELEASE_DIR: tmp() } }), /no release r20260101-000000-1/);
  });
  it("R10: `release verify <sha>` exits 0 for a head that is the snapshot, 1 for a PR without a record", async () => {
    const rec = { v: 1, snapshot: S, picks: [] };
    const mk = (body) => { const io = fakeIo({ pm: (a) => (a[0] === "api" ? JSON.stringify([{ number: 9, body }]) : undefined) }); io.git = gitFake(); io.git = ((g) => (a, o) => (a[0] === "rev-parse" && !a[1].startsWith("refs/") ? `${S}\n` : g(a, o)))(io.git); return io; };
    const good = mk(`x\n<!-- FORGE:RELEASE ${JSON.stringify(rec)} -->`);
    assert.equal(await releaseFromCli(["verify", S.slice(0, 12), "--repo", REPO], { io: good, cwd: tmp() }), 0);
    assert.ok(good.printed.some((l) => /: ok \(snapshot \+ 0 cherry-pick/.test(l)));
    const bad = mk("no record");
    assert.equal(await releaseFromCli(["verify", S, "--repo", REPO], { io: bad, cwd: tmp() }), 1);
    await assert.rejects(releaseFromCli(["verify"], { io: bad, cwd: tmp() }), /needs a commit sha/);
  });

  it("R9: post-merge deletes release/<id> after a snapshot release, and touches no branch otherwise", async () => {
    const pm = (a) => (a[1] === "view" ? JSON.stringify({ state: "MERGED", mergeCommit: { oid: "b".repeat(40) } }) : a[0] === "run" ? JSON.stringify([{ databaseId: 5, status: "completed", conclusion: "success" }]) : undefined);
    const step = async (release) => {
      const io = fakeIo({ pm }), pushes = [];
      io.git = (a) => { pushes.push(a); return ""; };
      const out = await postMergeStep({ io, repo: REPO, def: "main", staging: "staging", config: {}, state: { release, steps: { "release-pr": { result: { pr: 7 } } } } });
      return { out, pushes };
    };
    const snap = await step({ branch: "release/20231114-1" });
    assert.equal(snap.out.published, true);
    assert.deepEqual(snap.pushes, [["push", "--quiet", "origin", "--delete", "release/20231114-1"]]);
    assert.deepEqual((await step(undefined)).pushes, []);
  });
});


describe("release control routing (#5556)", () => {
  it("`release hold` and `release control hold` share one implementation and refuse without --reason", async () => {
    for (const argv of [["hold", "r20260101-000000-1"], ["control", "hold", "r20260101-000000-1"]]) {
      const out = [];
      const io = { print: (l) => out.push(l), gh: async () => JSON.stringify({ nameWithOwner: "o/r" }), api: async () => { throw new Error("no api"); }, git: () => { throw new Error("none"); }, now: () => 1 };
      assert.equal(await releaseFromCli([...argv, "--json"], { io, cwd: tmp() }), 1);
      assert.match(out[0], /forgedock.release.control\/v1/);
      assert.match(out[0], /--reason is required/);
    }
  });
  it("an unknown control verb is an error", async () => {
    await assert.rejects(releaseFromCli(["control", "nope"], { io: { print() {}, gh: async () => "" }, cwd: tmp() }), /unknown control verb/);
  });
});

describe("managed merge (#5561)", () => {
  const LEASE = { holder: "A", epoch: 3 };
  const fence = (lctxCred = "driver") => ({ lctx: { repo: REPO, credential: lctxCred, io: { api: async (_m, path) => {
    if (/active\.json/.test(path)) return { content: Buffer.from(JSON.stringify({ epoch: 3, lease: LEASE })).toString("base64") };
    throw Object.assign(new Error("404 Not Found"), { status: 404 });
  } } }, lease: { ...LEASE, release: "r1" }, now: () => "t", record: async () => {} });
  const mk = (over = {}, method) => {
    const merges = [];
    const io = { print() {}, git: () => `schema: 1\nmerge: {method: ${method ?? "merge-commit"}}\n`, gh: async (a) => { merges.push(a); return ""; }, mergeGuard: async () => ({ ok: true }), ...over };
    return { merges, ctx: { io, repo: REPO, state: { id: "r20240101-000000-1" }, opts: { merge: true }, config: { managed: true }, def: "main", staging: "staging", fence: fence() } };
  };
  it("merge carries --match-head-commit, Forge-Release and Forge-Epoch trailers", async () => {
    const { ctx, merges } = mk();
    const { managedPromotion } = await import("./release.mjs");
    assert.deepEqual(await managedPromotion(ctx, { pr: 7, head: HEAD, headRef: "release/x" }), { merged: true, head: HEAD });
    assert.deepEqual(merges[0], ["pr", "merge", "7", "--repo", REPO, "--merge", "--match-head-commit", HEAD, "--body", "Forge-Release: r20240101-000000-1\nForge-Epoch: 3"]);
  });
  it("merge.method picks the gh flag", async () => {
    const { managedPromotion } = await import("./release.mjs");
    for (const [m, flag] of [["squash", "--squash"], ["rebase", "--rebase"]]) {
      const { ctx, merges } = mk({}, m);
      await managedPromotion(ctx, { pr: 7, head: HEAD, headRef: "release/x" });
      assert.ok(merges[0].includes(flag), m);
    }
  });
  it("a refused guard (moved head, stale approval, no gate status, unreadable gate) merges nothing", async () => {
    const { managedPromotion } = await import("./release.mjs");
    const { ctx, merges } = mk({ mergeGuard: async () => ({ ok: false, why: "no forge/release-gate on x" }) });
    const r = await managedPromotion(ctx, { pr: 7, head: HEAD, headRef: "release/x" });
    assert.match(r.why, /merge guard: no forge\/release-gate/);
    assert.equal(merges.length, 0);
  });
  it("I12: a lane-role context cannot merge", async () => {
    const { managedPromotion } = await import("./release.mjs");
    const { ctx, merges } = mk();
    ctx.fence = fence("lane");
    assert.match((await managedPromotion(ctx, { pr: 7, head: HEAD, headRef: "release/x" })).refused, /role lane may not merge/);
    assert.equal(merges.length, 0);
  });
});

describe("release plan routing (#5559)", () => {
  const POLICY_TEXT = "schema: 1\nbranches: {default: main}\nplan: {approval: wait}\nlanes: {release: {pipeline: existing}}\nmerge: {approval: confirm}\nunits:\n  api: {paths: [\"api/**\"]}\ntrust: {actors: [owner]}\ndeploy: {live_release_command: \"echo live\"}\n";
  const issue = { number: 5, title: "t", body: "", labels: [], createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z", comments: [{ author: { login: "b" }, body: "<!-- FORGE:CLASSIFY -->\n```json\n{\"type\":\"bug\",\"severity\":\"P2\",\"exists_in\":\"live\",\"confidence\":0.9,\"files\":[\"api/a.py\"]}\n```" }] };
  const mkIo = (out, gh) => ({ print: (l) => out.push(l), gh: async (a) => { gh.push(a); return a[0] === "issue" ? JSON.stringify([issue]) : JSON.stringify({ nameWithOwner: "o/r" }); }, git: (a) => { if (a[0] === "show") return POLICY_TEXT; throw new Error("none"); }, rehearse: async () => ({ ok: true, output: "abc1234" }), now: () => 1 });
  it("`release plan --json` is read-only and lists the plan; the bare release options still reject unknown flags", async () => {
    const out = [], gh = [];
    assert.equal(await releaseFromCli(["plan", "--json"], { io: mkIo(out, gh), cwd: tmp(), env: { ...process.env, FORGEDOCK_RELEASE_DIR: tmp() } }), 0);
    const p = JSON.parse(out[0]);
    assert.equal(p.schema, "forgedock.release.plan/v1"); assert.equal(p.issues[5].lane, "train"); assert.equal(p.live_sha, "abc1234");
    assert.ok(gh.every((a) => a[0] === "issue" || a[0] === "repo"));
    await assert.rejects(releaseFromCli(["--bogus"], { io: mkIo([], []), cwd: tmp() }), /unknown option/);
  });
});

describe("release start|go routing (#5571)", () => {
  const POLICY_TEXT = "schema: 1\nbranches: {default: main}\nlanes: {release: {pipeline: existing}}\nunits:\n  api: {paths: [\"api/**\"]}\ntrust: {actors: [owner]}\n";
  const mkIo = (out, gh) => ({ print: (l) => out.push(l), gh: async (a) => { gh.push(a); return a[0] === "repo" ? JSON.stringify({ nameWithOwner: "o/r" }) : "[]"; }, git: (a) => (a[0] === "show" ? POLICY_TEXT : "abc1234\n"), now: () => 1_700_000_000_000 });
  const opts = (out, gh) => ({ io: mkIo(out, gh), cwd: tmp(), env: { ...process.env, FORGEDOCK_RELEASE_DIR: tmp() } });
  it("an unmanaged `start` and `go <id>` make no GitHub writes; `go` needs an id; a bad --wave is rejected", async () => {
    const out = [], gh = [];
    assert.equal(await releaseFromCli(["start"], opts(out, gh)), 0);
    assert.equal(await releaseFromCli(["go", "r1"], opts(out, gh)), 0);
    assert.ok(out.every((l) => /unmanaged/.test(l)) && gh.every((a) => a[0] === "repo"));
    await assert.rejects(releaseFromCli(["go"], opts([], [])), /release id/);
    await assert.rejects(releaseFromCli(["start", "--wave", "x"], opts([], [])), /--wave/);
  });
});

describe("preflight staging-health gate (#6013)", () => {
  const snap = { mode: "snapshot" };
  const world = (runs) => ({ pm: (a) => (a[0] === "api" && /check-runs/.test(a[1]) ? JSON.stringify(runs) : undefined) });
  it("refuses a snapshot cut on a red staging head and proceeds when green", async () => {
    const mod = await import("./release.mjs");
    const root = tmp(), id = newReleaseId();
    const base = (io) => ({ io, repo: REPO, root, mounts: DISK, id, opts: {}, config: snap, branches: { staging: "staging", default: "main" }, steps: mod.withStubs({ "release-pr": ok, "ci-green": ok, review: ok, fixes: ok, promotion: ok, "post-merge": ok }) });
    const reds = await mod.runRelease(base(fakeIo(world([{ name: "black", status: "completed", conclusion: "failure", text: "" }]))));
    assert.equal(reds.status, "refused");
    assert.match(JSON.stringify(reds), /black/);
    const saved = JSON.parse(readFileSync(join(root, id, "state.json"), "utf8").toString());
    assert.equal(saved.rounds[0].outcome, "red-staging");
    assert.equal(saved.rounds[0].cause, "regression");
    const green = await mod.runRelease({ ...base(fakeIo(world([{ name: "black", status: "completed", conclusion: "success", text: "" }]))), id: newReleaseId() });
    assert.notEqual(green.status, "refused");
  });
});

describe("default ci-green flow in the conductor (#6164)", () => {
  it("runs ci-green after release-pr and before review; a review blocker stops the job as blocked (exit 3) with the blockers named", async () => {
    const mod = await import("./release.mjs");
    const order = [], io = fakeIo();
    const rec = (n, r = {}) => async () => { order.push(n); return r; };
    const steps = mod.withStubs({ "ci-green": rec("ci-green"), review: rec("review"), fixes: async () => ({ blocked: true, held: true, reason: "review blockers #101 #102; release PR #7 closed; the next release starts fresh after they merge" }), "post-merge": ok });
    const out = await mod.runRelease({ io, repo: REPO, root: tmp(), mounts: DISK, id: newReleaseId(), opts: { merge: true }, config: {}, branches: { staging: "staging", default: "main" }, steps: { ...steps, preflight: ok, "release-pr": rec("release-pr", { pr: 7, head: HEAD }) } });
    assert.deepEqual(order, ["release-pr", "ci-green", "review"]);
    assert.equal(out.status, "blocked"); assert.equal(out.step, "fixes"); assert.match(out.reason, /^review blockers #101 #102/);
  });
  it("release.block_severity and release.ci_green_max_wait_min only tune the default; absent keys leave it on", () => {
    const c = readReleaseConfig("release:\n  block_severity: medium\n  ci_green_max_wait_min: 15\n");
    assert.equal(c.blockSeverity, "MEDIUM"); assert.deepEqual(c.ciGreen, { maxWaitMin: 15 });
    assert.equal(readReleaseConfig("release:\n  auto_merge: true\n").ciGreen, undefined);
    assert.equal(readReleaseConfig("release:\n  auto_merge: true\n").reviewFixes, undefined, "review fix lanes are off unless release.review_fixes: true (compatibility)");
    assert.equal(readReleaseConfig("release:\n  review_fixes: true\n").reviewFixes, true);
    assert.equal(readReleaseConfig("release:\n  auto_merge: true\n").fixForward, undefined, "fix-forward is on unless release.fix_forward: false (#6601)");
    assert.equal(readReleaseConfig("release:\n  fix_forward: false\n").fixForward, false);
  });
});

describe("realReleaseIo.batches reports paused/cancelled (#6178)", () => {
  it("flags a paused and a cancelled batch, leaves an open one unflagged", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { realReleaseIo } = await import("./release.mjs");
    const root = tmpDir("release-6178");
    const seed = (id, files = {}) => {
      const d = join(root, id); mkdirSync(join(d, "lanes"), { recursive: true });
      writeFileSync(join(d, "plan.json"), JSON.stringify({ repo: REPO })); writeFileSync(join(d, "state.json"), JSON.stringify({ lanes: {} }));
      for (const [n, v] of Object.entries(files)) writeFileSync(join(d, n), JSON.stringify(v));
    };
    seed("b20261110-000000-1"); seed("b20261110-000000-2", { pause: { since: "2026-11-10T00:00:00Z" } }); seed("b20261110-000000-3", { cancel: { at: "2026-11-10T00:00:00Z" } });
    const io = realReleaseIo({ env: { ...process.env, FORGEDOCK_BATCH_DIR: root }, print: () => {} });
    const by = Object.fromEntries((await io.batches(REPO)).map((b) => [b.id.slice(-1), b]));
    assert.deepEqual([by[1].paused, by[1].cancelled], [false, false]);
    assert.deepEqual([by[2].paused, by[2].cancelled], [true, false]);
    assert.deepEqual([by[3].paused, by[3].cancelled], [false, true]);
  });
});

describe("realReleaseIo.batches live/engineVersion and admitted (#6487)", () => {
  it("a batch dir without state.json is not live; a saved state is, and admitted reads pending/running", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { realReleaseIo } = await import("./release.mjs");
    const root = tmpDir("release-6487");
    const seed = (id, state) => {
      const d = join(root, id); mkdirSync(join(d, "lanes"), { recursive: true });
      writeFileSync(join(d, "plan.json"), JSON.stringify({ repo: REPO })); writeFileSync(join(d, "log.jsonl"), "");
      if (state) writeFileSync(join(d, "state.json"), JSON.stringify(state));
    };
    seed("b20261019-000000-1");
    seed("b20261203-000000-2", { engineVersion: "9.9.9", pending: [7], running: { 8: {} }, lanes: {} });
    const io = realReleaseIo({ env: { ...process.env, FORGEDOCK_BATCH_DIR: root }, print: () => {} });
    const by = Object.fromEntries((await io.batches(REPO)).map((b) => [b.id.slice(-1), b]));
    assert.deepEqual([by[1].live, by[1].engineVersion], [false, null]);
    assert.deepEqual([by[2].live, by[2].engineVersion], [true, "9.9.9"]);
    assert.deepEqual(io.admitted("b20261203-000000-2", [7, 8, 9]), [7, 8]);
    assert.deepEqual(io.admitted("b20261019-000000-1", [7]), []);
  });
});

describe("awaiting-ci-request (#6519)", () => {
  it("R3: a step result with awaiting ends the run as awaiting-ci-request (exit 3), is not marked done and names `--request-ci`", async () => {
    const root = tmp(), io = fakeIo();
    const steps = Object.fromEntries(RELEASE_STEPS.map((n) => [n, async () => ({})]));
    steps["release-pr"] = async () => ({ pr: 9 }); steps["mark-ready"] = async () => ({ awaiting: "CI of #9 is request-gated" });
    const code = await releaseFromCli(["--repo", REPO], { io, env: { FORGEDOCK_RELEASE_DIR: root }, cwd: root, mounts: DISK, steps: withStubs(steps) });
    assert.equal(code, 3);
    const line = io.printed.find((l) => /awaiting-ci-request at mark-ready/.test(l));
    assert.match(line, /forgedock release --request-ci r\d/);
    const id = /release (r[\d-]+):/.exec(line)[1];
    assert.notEqual(openRelease(root, id).load().steps["mark-ready"]?.done, true);
  });
  it("R10: --request-ci is an accepted option; without ci.on_request enabled it refuses and requests nothing", async () => {
    const root = tmp(), io = fakeIo(), id = newReleaseId(1_700_000_000_000);
    const rel = openRelease(root, id);
    rel.save({ v: 1, id, repo: REPO, steps: { "release-pr": { done: true, result: { pr: 9 } } }, held: [] });
    const gh = [];
    const code = await releaseFromCli(["--request-ci", id, "--repo", REPO], { io: { ...io, gh: async (a) => { gh.push(a); return io.gh(a); } }, env: { FORGEDOCK_RELEASE_DIR: root }, cwd: root, mounts: DISK });
    assert.equal(code, 1);
    assert.ok(io.printed.some((l) => /ci\.on_request is not enabled/.test(l)));
    assert.ok(!gh.some((a) => a[0] === "pr"));
  });
});

describe("one job holds a release (#6860)", () => {
  const lockOf = (root, id, pid) => { const rel = openRelease(root, id); rel.save({ v: 1, id, repo: REPO, steps: {}, held: [] }); writeFileSync(join(root, id, "job.lock"), JSON.stringify({ pid }) + "\n"); };
  it("R12/R13: a --resume while a live job holds the release is refused and leaves state.json alone", async () => {
    const root = tmp(), io = fakeIo(), id = newReleaseId(1_700_000_000_000);
    lockOf(root, id, process.ppid);
    const before = readFileSync(join(root, id, "state.json"), "utf8");
    const code = await releaseFromCli(["--resume", id, "--repo", REPO], { io, env: { FORGEDOCK_RELEASE_DIR: root }, cwd: root, mounts: DISK, steps: withStubs({}) });
    assert.equal(code, 1);
    assert.ok(io.printed.some((l) => /another job .* holds release/.test(l)));
    assert.equal(readFileSync(join(root, id, "state.json"), "utf8"), before);
  });
  it("a stale lock (dead pid) is taken over, and the lock is released when the job ends", async () => {
    const root = tmp(), io = fakeIo(), id = newReleaseId(1_700_000_000_000);
    lockOf(root, id, 2 ** 22 + 12345);
    const steps = Object.fromEntries(RELEASE_STEPS.map((n) => [n, async () => ({})]));
    steps["release-pr"] = async () => ({ pr: 9 });
    const code = await releaseFromCli(["--resume", id, "--repo", REPO], { io, env: { FORGEDOCK_RELEASE_DIR: root }, cwd: root, mounts: DISK, steps: withStubs(steps) });
    assert.equal(code, 0);
    assert.equal(existsSync(join(root, id, "job.lock")), false);
  });
  it("R18: release fix refuses while another job holds the release", async () => {
    const root = tmp(), io = fakeIo(), id = newReleaseId(1_700_000_000_000);
    lockOf(root, id, process.ppid);
    const code = await releaseFromCli(["fix", id, "--pr", "5", "--repo", REPO], { io, env: { FORGEDOCK_RELEASE_DIR: root }, cwd: root, mounts: DISK });
    assert.equal(code, 1);
    assert.ok(io.printed.some((l) => /release fix: refused: another job .* holds release/.test(l)));
    assert.equal(io.calls.length, 0);
  });
});
