// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../tests/_tmp.mjs";
import { cutSnapshot, checkChain, parseRecord } from "./release-snapshot.mjs";
import { rewindAfterPick, autoPick, releaseFix } from "./release-pick.mjs";
import { runRelease, openRelease, withStubs, releaseFromCli } from "./release.mjs";
import { reviewStep, fixStep } from "./release-review.mjs";

const ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const mk = (cwd) => (args, { env, input } = {}) => execFileSync("git", args, { cwd, encoding: "utf8", input, env: { ...process.env, ...ENV, ...env }, stdio: ["pipe", "pipe", "pipe"] });
const DISK = [{ mount: "/", type: "ext4" }];
const ID = "r20261209-120000-1";
const NOW = Date.parse("2026-12-09T12:00:00Z");

/** Real bare origin + clone (main = staging = init), a staging commit helper, and a gh fake for merged staging PRs and the release PR. */
function world() {
  const root = tmpDir("rel-pick-"), origin = join(root, "origin.git"), work = join(root, "work");
  execFileSync("git", ["init", "--bare", "-b", "main", origin], { env: { ...process.env, ...ENV } });
  execFileSync("git", ["clone", "-q", origin, work], { env: { ...process.env, ...ENV }, stdio: "ignore" });
  const git = mk(work);
  git(["checkout", "-q", "-b", "main"]);
  writeFileSync(join(work, "a.txt"), "a\n"); git(["add", "."]); git(["commit", "-qm", "init"]); git(["push", "-q", "origin", "main"]);
  git(["checkout", "-q", "-b", "staging"]); git(["push", "-q", "origin", "staging"]);
  const commit = (file, text, msg) => { writeFileSync(join(work, file), text); git(["add", "."]); git(["commit", "-qm", msg]); git(["push", "-q", "origin", "staging"]); return git(["rev-parse", "HEAD"]).trim(); };
  const w = { prs: {}, body: "", edits: 0, calls: [], relState: "OPEN", merged: [] };
  const remoteHead = (branch) => git(["ls-remote", "origin", `refs/heads/${branch}`]).split("\t")[0];
  const gh = async (a) => {
    w.calls.push(a);
    const j = a.join(" ");
    if (a[0] === "pr" && a[1] === "view" && a[2] === "9") {
      if (j.includes("--json body")) return JSON.stringify({ body: w.body });
      if (j.includes("--json state,mergeCommit,headRefOid,headRefName")) return JSON.stringify({ state: w.relState, mergeCommit: null, headRefOid: remoteHead(w.branch), headRefName: w.branch });
      if (j.includes("--json state")) return JSON.stringify({ state: w.relState });
      if (j.includes("--json headRefOid")) return JSON.stringify({ headRefOid: remoteHead(w.branch) });
      if (j.includes("--json comments")) return JSON.stringify({ comments: [{ body: w.mark }] });
    }
    if (a[0] === "pr" && a[1] === "view") { const p = w.prs[a[2]]; if (!p) throw new Error(`no PR ${a[2]}`); return JSON.stringify({ ...p, closingIssuesReferences: (p.closes ?? []).map((number) => ({ number })) }); }
    if (a[0] === "pr" && a[1] === "edit") { w.body = a[a.indexOf("--body") + 1]; w.edits++; return ""; }
    if (a[0] === "pr" && a[1] === "merge") { w.merged.push(a); return ""; }
    if (a[0] === "pr" && a[1] === "list") return j.includes("closingIssuesReferences") ? JSON.stringify(Object.values(w.prs).filter((p) => p.state === "MERGED").map((p) => ({ ...p, labels: [], closingIssuesReferences: p.closes.map((number) => ({ number })) }))) : "[]";
    if (a[0] === "issue" && a[1] === "list") return "[]";
    if (a[0] === "api") return JSON.stringify([{ name: "forge/deploy-gate", conclusion: "success" }]);
    if (a[0] === "run") return JSON.stringify([]);
    throw new Error(`unexpected gh ${j}`);
  };
  const printed = [];
  const io = { gh, git, now: () => NOW, print: (l) => printed.push(l), sleep: async () => {}, runningLanes: async () => [], batches: async () => [], setParallel: async () => {}, ciGreen: { now: () => 0, sleep: async () => {}, isDraft: async () => false, headOf: async () => remoteHead(w.branch), checks: async () => [], required: async () => [] } };
  /** PR `n` merged into staging with commit `oid`, closing `closes`. */
  const merged = (n, oid, closes = []) => { w.prs[n] = { number: n, state: "MERGED", baseRefName: "staging", mergeCommit: { oid }, mergedAt: `2026-12-09T13:0${n % 10}:00Z`, closes }; };
  return { root, work, git, commit, w, io, printed, remoteHead, merged };
}

/** Cut a release at the staging tip and return the pre-seeded job state (cut, release PR 9 open, preflight done). */
async function cut(s, mode = {}) {
  const c = await cutSnapshot({ io: s.io, git: s.git, repo: "o/r", staging: "staging", def: "main", id: ID, bundle: [] });
  s.w.branch = c.branch;
  const state = { v: 1, id: ID, repo: "o/r", startedAt: new Date(NOW).toISOString(), held: [], steps: { preflight: { done: true }, "release-pr": { done: true, result: { pr: 9, head: c.record.snapshot } } }, release: c.record, ...mode };
  s.w.body = `bundle\n`;
  return { c, state };
}

const ctxOf = (s, state, config = { mode: "snapshot" }, seam) => ({ io: { ...s.io, review: seam }, git: s.git, repo: "o/r", def: "main", staging: "staging", config, state, save() {} });

/** Review seam over the real release branch: `blockers` (issue numbers the first, full review files) and a log of every pre()/summary(). */
function seam(s, { blockers = [] } = {}) {
  const log = [];
  let reviewed = 0;
  return {
    log,
    pre: async ({ delta }) => { log.push(["pre", delta ?? null]); return { code: 0, data: { pr: 9, headSha: s.remoteHead(s.w.branch), bundle: [], scopeMode: delta ? "delta" : "full", contextFile: "/c", launchedFile: "/l", briefs: [], delta: delta ? { from: delta, files: ["x"] } : null }, lines: [] }; },
    finalize: async () => { const first = reviewed++ === 0; return { code: 0, data: { head: s.remoteHead(s.w.branch), toFile: first ? blockers.map((n) => ({ title: `blocker ${n}`, severity: "CRITICAL", id: `B${n}` })) : [], notes: [] }, lines: [] }; },
    summary: async () => { const bad = reviewed === 1 && blockers.length; s.w.mark = bad ? "FORGE:GATE_FAILURE" : "FORGE:GATE_PASS:TYPE=staging-review"; return { code: 0, data: { verdict: bad ? "BLOCK DEPLOY" : "APPROVE FOR DEPLOY", marker: bad ? "FORGE:GATE_FAILURE" : "FORGE:GATE_PASS", ciFailing: 0 }, lines: [] }; },
    headOf: async () => s.remoteHead(s.w.branch),
    readFile: () => "brief", markLaunched() {}, saveTestGate: () => "/g", testGatePlan: async () => ({ clusters: 0, skill: "x" }), maxParallel: () => 2,
    runAgent: async () => ({ text: "ok" }),
    fileIssue: async ({ item }) => Number(String(item.id).slice(1)), failedJobs: async () => [], fileDeferred: async () => [], addNotes: async () => {},
    queueBlockers: async ({ blockers: b }) => { log.push(["queue", b]); return { batch: "b1" }; },
    holdReleasePr: async () => { log.push(["hold-pr"]); return { closed: true }; },
    issueMerged: async () => false, selfFiling: async () => ({ m: 0, hi: 0, halt: false }),
  };
}

describe("blocker fix by cherry-pick (#6830)", () => {
  it("blocker found -> fix PR merged to staging -> pick on the pinned branch -> delta review of the pick only -> GATE_PASS merge; staging commits made meanwhile are not in the release", async () => {
    const s = world();
    s.commit("b.txt", "b\n", "feat: b");
    const { c, state } = await cut(s);
    const rel = openRelease(s.root, ID); rel.save(state);
    const sm = seam(s, { blockers: [101] });
    // staging keeps moving during the release
    const meanwhile = s.commit("later.txt", "later\n", "feat: unrelated, merged during the release");
    const steps = withStubs({ preflight: async () => ({}), "ci-green": async () => ({ green: true }), review: (cx) => reviewStep(cx), fixes: (cx) => fixStep(cx), "post-merge": async () => ({ done: true }) });
    const config = { mode: "snapshot", fixForward: false };
    const run = (opts = { merge: true }) => runRelease({ io: { ...s.io, review: sm }, repo: "o/r", opts, config, branches: { staging: "staging", default: "main" }, root: s.root, mounts: DISK, id: ID, steps });

    // 1. the full review finds a blocker: the release stops, the PR stays open (a snapshot release is never closed for a blocker)
    const first = await run();
    assert.equal(first.status, "blocked");
    assert.match(first.reason, /blockers #101/);
    assert.match(first.reason, /release fix r20261209-120000-1 --pr/);
    assert.ok(!sm.log.some((e) => e[0] === "hold-pr"), "the release PR is not closed");
    const snapshotHead = s.remoteHead(c.branch);
    assert.equal(snapshotHead, c.record.snapshot);

    // 2. the fix is a normal PR into staging
    const fix = s.commit("fix.txt", "fixed\n", "fix: blocker 101");
    s.merged(40, fix, [101]);
    const st = rel.load();
    const out = await releaseFix({ id: ID, pr: 40, state: st, save: () => rel.save(st), io: s.io, repo: "o/r", staging: "staging", def: "main" });
    assert.deepEqual(out, { resume: ["--resume", ID, "--repo", "o/r"] });
    const head = s.remoteHead(c.branch);
    assert.notEqual(head, snapshotHead);
    assert.equal(s.git(["rev-list", "--count", `${snapshotHead}..${head}`]).trim(), "1", "exactly the fix's commit");
    assert.equal(s.git(["show", `${head}:fix.txt`]), "fixed\n");
    assert.throws(() => s.git(["cat-file", "-e", `${head}:later.txt`]), "staging commits made meanwhile are not in the release");
    assert.ok(!s.git(["rev-list", head]).includes(meanwhile));
    assert.deepEqual(rel.load().pick, { from: snapshotHead, to: head, prs: [40] });
    assert.deepEqual(parseRecord(s.w.body).picks.map((p) => [p.pr, p.kind]), [[40, "fix"]]);

    // 3. resume: ONE delta review from the head that was reviewed, then the gate passes and the release merges
    sm.log.length = 0;
    const second = await run();
    assert.equal(second.status, "done", second.reason);
    assert.deepEqual(sm.log.filter((e) => e[0] === "pre"), [["pre", snapshotHead]], "one review pass, a delta over the pick only");
    assert.equal(s.w.merged.length, 1);
    assert.ok(s.w.merged[0].includes(head) && s.w.merged[0].includes("--match-head-commit"));
    assert.equal(rel.load().pick, undefined);
    assert.deepEqual(checkChain({ git: s.git, record: rel.load().release, sha: head, staging: "staging", exact: true }), { ok: true, picks: 1 });
  });

  it("a blocker whose fix PR merged is picked automatically at the next resume (no verb needed)", async () => {
    const s = world();
    const { c, state } = await cut(s);
    openRelease(s.root, ID).save(state);
    const sm = seam(s, { blockers: [101] });
    const steps = withStubs({ preflight: async () => ({}), "ci-green": async () => ({ green: true }), review: (cx) => reviewStep(cx), fixes: (cx) => fixStep(cx), "post-merge": async () => ({ done: true }) });
    const run = () => runRelease({ io: { ...s.io, review: sm }, repo: "o/r", opts: { merge: true }, config: { mode: "snapshot", fixForward: false }, branches: { staging: "staging", default: "main" }, root: s.root, mounts: DISK, id: ID, steps });
    assert.equal((await run()).status, "blocked");
    assert.equal((await run()).status, "blocked", "no fix merged yet: still stopped, nothing picked");
    assert.equal(s.remoteHead(c.branch), c.record.snapshot);
    const fix = s.commit("fix.txt", "fixed\n", "fix: blocker 101");
    s.merged(41, fix, [101]);
    sm.log.length = 0;
    const out = await run();
    assert.equal(out.status, "done", out.reason);
    assert.deepEqual(sm.log.filter((e) => e[0] === "pre"), [["pre", c.record.snapshot]]);
    assert.ok(s.printed.some((l) => /picked #41 onto release\//.test(l)));
    assert.equal(s.w.merged.length, 1);
  });

  it("a pick that does not apply cleanly stops with that reason, resolves nothing, and leaves the branch, record and steps alone", async () => {
    const s = world();
    const { c, state } = await cut(s);
    s.commit("a.txt", "staging changed a\n", "feat: touches a after the cut"); // staging moved on a.txt; the release branch still has the cut's a.txt
    const fix = s.commit("a.txt", "fix built on the moved a\n", "fix: blocker");
    s.merged(42, fix, [101]);
    state.steps.review = { done: true, result: { pr: 9 } };
    const before = JSON.stringify(state.steps);
    const out = await releaseFix({ id: ID, pr: 42, state, save() {}, io: s.io, repo: "o/r", staging: "staging", def: "main" });
    assert.deepEqual(out, { exit: 1 });
    assert.ok(s.printed.some((l) => /#42 .* conflicts: it does not apply cleanly, nothing was picked/.test(l) && /fresh cut/.test(l)), s.printed.join("\n"));
    assert.equal(s.remoteHead(c.branch), c.record.snapshot);
    assert.deepEqual(state.release.picks, []);
    assert.equal(JSON.stringify(state.steps), before);
    assert.equal(state.pick, undefined);
    // the same conflict at the automatic path blocks the job with the reason
    const ctx = ctxOf(s, state);
    const auto = await autoPick(ctx, [101]);
    assert.equal(auto.blocked, true);
    assert.match(auto.reason, /conflicts/);
  });

  it("autoPick of one blocker's fix keeps the unfixed second blocker tracked (#6877)", async () => {
    const s = world();
    const { state } = await cut(s);
    const fix = s.commit("f9.txt", "9\n", "fix: one blocker");
    s.merged(60, fix, [101]);
    state.blockersSeen = [101, 102];
    const auto = await autoPick(ctxOf(s, state), [101, 102]);
    assert.equal(auto.rewound, true);
    assert.deepEqual(state.blockersSeen, [102]);
  });

  it("release fix --pr of one blocker's fix keeps the other blocker of the stopped review tracked (#6877)", async () => {
    const s = world();
    const { state } = await cut(s);
    const fix = s.commit("f8.txt", "8\n", "fix: 101");
    s.merged(61, fix, [101]);
    state.reviewBlocked = { head: state.release.snapshot, blockers: [101, 102], reason: "x" };
    const out = await releaseFix({ id: ID, pr: 61, state, save() {}, io: s.io, repo: "o/r", staging: "staging", def: "main" });
    assert.ok(out.resume);
    assert.deepEqual(state.blockersSeen, [102]);
  });

  it("autoPick prunes blockers already on the branch: the PR only mentions #N and closingIssuesReferences is empty (#6905)", async () => {
    const s = world();
    const { state } = await cut(s);
    const fix = s.commit("f7.txt", "7\n", "fix: 101");
    s.merged(70, fix, []);
    s.w.prs[70].body = "Fix for #101, targets staging";
    await releaseFix({ id: ID, pr: 70, state, save() {}, io: s.io, repo: "o/r", staging: "staging", def: "main" });
    state.blockersSeen = [101, 102];
    state.reviewBlocked = { head: state.release.snapshot, blockers: [101, 102], reason: "x" };
    const c = ctxOf(s, state);
    assert.equal(await autoPick(c, [101, 102]), null, "nothing new to pick");
    assert.deepEqual(state.blockersSeen, [102]);
    assert.deepEqual(state.reviewBlocked.blockers, [102]);
  });

  it("autoPick drops every tracked blocker once the last resolved one is pruned (#6905)", async () => {
    const s = world();
    const { state } = await cut(s);
    const fix = s.commit("f6.txt", "6\n", "fix: 103");
    s.merged(71, fix, []);
    s.w.prs[71].body = "<!-- FORGE:ISSUE_PR issue=103 -->";
    await releaseFix({ id: ID, pr: 71, state, save() {}, io: s.io, repo: "o/r", staging: "staging", def: "main" });
    state.blockersSeen = [103];
    assert.equal(await autoPick(ctxOf(s, state), [103]), null);
    assert.equal(state.blockersSeen, undefined);
  });

  it("releaseFix of an already-picked PR resolves its blocker and resumes instead of exiting (#6905)", async () => {
    const s = world();
    const { state } = await cut(s);
    const fix = s.commit("f5.txt", "5\n", "fix: 101");
    s.merged(72, fix, []);
    s.w.prs[72].body = "Refs #101";
    const args = { id: ID, pr: 72, state, save() {}, io: s.io, repo: "o/r", staging: "staging", def: "main" };
    await releaseFix(args);
    state.blockersSeen = [101];
    const out = await releaseFix(args);
    assert.ok(out.resume, "resumes the release");
    assert.equal(state.blockersSeen, undefined);
    state.blockersSeen = [105];
    assert.equal((await releaseFix(args)).exit, 0, "an unrelated blocker stays tracked and nothing resumes");
    assert.deepEqual(state.blockersSeen, [105]);
  });

  it("refuses a PR that is not merged into staging, a non-snapshot release, an unknown release and a closed release PR", async () => {
    const s = world();
    const { state } = await cut(s);
    const call = (over = {}) => releaseFix({ id: ID, pr: 50, state, save() {}, io: s.io, repo: "o/r", staging: "staging", def: "main", ...over });
    s.w.prs[50] = { number: 50, state: "OPEN", baseRefName: "staging", mergeCommit: null, closes: [] };
    assert.deepEqual(await call(), { exit: 1 });
    assert.ok(s.printed.at(-1).includes("is open, not merged"));
    s.w.prs[50] = { number: 50, state: "MERGED", baseRefName: "feature", mergeCommit: { oid: "a".repeat(40) }, mergedAt: "t", closes: [] };
    assert.deepEqual(await call(), { exit: 1 });
    assert.ok(s.printed.at(-1).includes("merged into feature, not staging"));
    assert.deepEqual(await call({ state: { ...state, release: undefined } }), { exit: 1 });
    assert.ok(s.printed.at(-1).includes("not a snapshot release"));
    assert.deepEqual(await call({ state: null }), { exit: 1 });
    s.w.relState = "CLOSED";
    assert.deepEqual(await call(), { exit: 1 });
    assert.ok(s.printed.at(-1).includes("cut a fresh release"));
  });

  it("a fix already on the release branch is a no-op; several picks keep the delta base at the last reviewed head", async () => {
    const s = world();
    const { state } = await cut(s);
    const f1 = s.commit("f1.txt", "1\n", "fix: one"); s.merged(43, f1, []);
    const f2 = s.commit("f2.txt", "2\n", "fix: two"); s.merged(44, f2, []);
    const snap = state.release.snapshot;
    state.steps.review = { result: { head: snap, marker: "m" } };
    const call = (pr) => releaseFix({ id: ID, pr, state, save() {}, io: s.io, repo: "o/r", staging: "staging", def: "main" });
    assert.ok((await call(43)).resume);
    assert.ok((await call(44)).resume);
    assert.equal(state.pick.from, snap, "no review ran between the picks: the delta still starts at the reviewed head");
    assert.deepEqual(state.pick.prs, [43, 44]);
    assert.deepEqual(await call(43), { exit: 0 });
  });

  it("the delta base is the reviewed head, never the head at pick time: no completed review means no delta (full review)", async () => {
    const s = world();
    const { state } = await cut(s);
    const f1 = s.commit("f1.txt", "1\n", "fix: one"); s.merged(45, f1, []);
    const f2 = s.commit("f2.txt", "2\n", "fix: two"); s.merged(46, f2, []);
    const call = (pr) => releaseFix({ id: ID, pr, state, save() {}, io: s.io, repo: "o/r", staging: "staging", def: "main" });
    // fix-forward path: a pick landed (rec.picks has P1) while the review of the snapshot stands; the operator then runs `release fix`
    state.steps.review = { result: { head: state.release.snapshot, marker: "m" } };
    assert.ok((await call(45)).resume);
    delete state.pick; // as if the first pick's review/CI never completed the pick state
    state.steps.review = { result: { head: state.release.snapshot, marker: "m" } };
    assert.ok((await call(46)).resume);
    assert.equal(state.pick.from, state.release.snapshot, "reviewed head, not the unreviewed first pick");
    // no review at all: no delta base
    const s2 = world();
    const c2 = await cut(s2);
    const g = s2.commit("g.txt", "g\n", "fix: g"); s2.merged(47, g, []);
    assert.ok((await releaseFix({ id: ID, pr: 47, state: c2.state, save() {}, io: s2.io, repo: "o/r", staging: "staging", def: "main" })).resume);
    assert.equal(c2.state.pick.from, null);
  });

  it("rewindAfterPick voids every head-bound step and the stale blocker verdict, and keeps preflight and the release PR", () => {
    const state = { steps: { preflight: { done: true }, "release-pr": { done: true }, "ci-green": { done: true }, review: { done: true }, fixes: {}, rehearsal: { done: true } }, reviewBlocked: { head: "h" }, blockersSeen: [1] };
    rewindAfterPick({ state }, { to: "b", prs: [1] });
    assert.deepEqual(Object.keys(state.steps), ["preflight", "release-pr"]);
    assert.equal(state.reviewBlocked, undefined);
    assert.equal(state.blockersSeen, undefined);
  });

  it("non-snapshot (freeze) releases are untouched: no pick state, the blocker still closes the release PR", async () => {
    const s = world();
    const { state } = await cut(s);
    delete state.release; // freeze mode has no FORGE:RELEASE record
    const sm = seam(s);
    const c = { ...ctxOf(s, state, {}, sm) };
    c.state.steps.review = { result: { pr: 9, head: "h".repeat(40), verdict: "BLOCK DEPLOY", marker: "FORGE:GATE_FAILURE", blocking: [101], filed: [101], ciFailing: 0 } };
    c.config = { fixForward: false };
    const r = await fixStep(c);
    assert.equal(r.held, true);
    assert.ok(sm.log.some((e) => e[0] === "hold-pr"));
    assert.equal(c.state.blockersSeen, undefined);
    assert.equal(c.state.pick, undefined);
  });

  it("the CLI verb needs a release id and --pr, and refuses an unknown release", async () => {
    const s = world();
    await assert.rejects(releaseFromCli(["fix", ID], { io: s.io, cwd: s.root, env: { FORGEDOCK_RELEASE_DIR: s.root } }), /release fix needs a release id and --pr/);
    const code = await releaseFromCli(["fix", ID, "--pr", "5", "--repo", "o/r"], { io: s.io, cwd: s.root, env: { FORGEDOCK_RELEASE_DIR: s.root } });
    assert.equal(code, 1);
    assert.ok(s.printed.at(-1).includes(`no release ${ID}`));
  });
});
