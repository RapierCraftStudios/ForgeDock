// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// Release-branch fixes (`release.fix_branch: release`), forward-port to staging, `release adopt` (#6899) and `release.merge_blackout`.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../tests/_tmp.mjs";
import { checkChain, recordReleasePr, forwardPorts, deriveRecord, forwardPortBranch, parseRecord, verifyRelease, recordMarker } from "./release-snapshot.mjs";
import { parseWindow, mergeBlackoutKeys, inBlackout } from "./release-blackout.mjs";
import { releaseRoundStop } from "./release-cigreen.mjs";
import { fixRound } from "./release-review.mjs";
import { adoptRelease, readReleaseConfig, runRelease, withStubs, newReleaseId, openRelease } from "./release.mjs";

const ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const DISK = [{ mount: "/", type: "ext4" }];

/** Bare origin + clone: main = staging = init; `on(branch, file, text, msg)` commits on a branch and pushes it. */
function repo() {
  const root = tmpDir("fixbranch-"), origin = join(root, "origin.git"), work = join(root, "work");
  execFileSync("git", ["init", "--bare", "-b", "main", origin], { env: { ...process.env, ...ENV } });
  execFileSync("git", ["clone", "-q", origin, work], { env: { ...process.env, ...ENV }, stdio: "ignore" });
  const git = (args, { env, input } = {}) => execFileSync("git", args, { cwd: work, encoding: "utf8", input, env: { ...process.env, ...ENV, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  git(["checkout", "-q", "-b", "main"]);
  writeFileSync(join(work, "a.txt"), "a\n"); writeFileSync(join(work, "b.txt"), "b\n"); git(["add", "."]); git(["commit", "-qm", "init"]); git(["push", "-q", "origin", "main"]);
  git(["checkout", "-q", "-b", "staging"]); git(["push", "-q", "origin", "staging"]);
  const on = (branch, file, text, msg) => { git(["checkout", "-q", branch]); writeFileSync(join(work, file), text); git(["add", "."]); git(["commit", "-qm", msg]); git(["push", "-q", "origin", branch]); return git(["rev-parse", "HEAD"]).trim(); };
  return { git, work, on, root };
}

/** Cut release/x at staging's tip and merge a fix branch into it with a merge commit (what a lane's `gh pr merge --merge` makes). */
function cutAndMergeFix(r, { file = "a.txt", text = "a fixed\n" } = {}) {
  const snapshot = r.git(["rev-parse", "origin/staging"]).trim();
  r.git(["checkout", "-q", "-b", "release/x", snapshot]); r.git(["push", "-q", "origin", "release/x"]);
  r.git(["checkout", "-q", "-b", "fix/issue-77", snapshot]);
  const fixHead = r.on("fix/issue-77", file, text, "fix: red check (#77)");
  r.git(["checkout", "-q", "release/x"]);
  r.git(["merge", "-q", "--no-ff", "-m", "Merge pull request #78 from fix/issue-77", "fix/issue-77"]);
  r.git(["push", "-q", "origin", "release/x"]);
  return { snapshot, fixHead, merge: r.git(["rev-parse", "HEAD"]).trim() };
}

function ghFake(over = {}) {
  const w = { body: "", calls: [], created: [], issues: [], ...over };
  const gh = async (a) => {
    w.calls.push(a);
    const j = a.join(" ");
    const hit = w.pm?.(a); if (hit !== undefined) return hit;
    if (j.startsWith("pr view") && j.includes("--json body")) return JSON.stringify({ body: w.body });
    if (j.startsWith("pr edit")) { w.body = a[a.indexOf("--body") + 1]; return ""; }
    if (j.startsWith("pr list")) return "[]";
    if (j.startsWith("pr create")) { w.created.push(a); return "https://github.com/o/r/pull/501"; }
    if (j.startsWith("pr merge") || j.startsWith("pr comment") || j.startsWith("label create")) return "";
    if (j.startsWith("issue create")) { w.issues.push(a); return "https://github.com/o/r/issues/601"; }
    throw new Error(`unexpected gh ${j}`);
  };
  return { gh, w };
}

const ctxOf = (r, gh, rec) => ({ io: { gh, now: () => Date.now(), print() {} }, git: r.git, repo: "o/r", staging: "staging", def: "main", config: { mode: "snapshot", fixBranch: "release" }, state: { id: "r1", steps: { "release-pr": { result: { pr: 9 } } }, release: rec }, save() {} });

describe("release-branch fix PR recorded as a release-pr pick", () => {
  it("records the merged fix PR and checkChain accepts it; an unrecorded commit after it is refused", async () => {
    const r = repo();
    const { snapshot, fixHead, merge } = cutAndMergeFix(r);
    const rec = { v: 1, id: "r1", branch: "release/x", snapshot, range: { base: null, head: snapshot }, bundle: [], issues: [], picks: [] };
    const { gh, w } = ghFake({ pm: (a) => (a[0] === "pr" && a[1] === "view" && a.join(" ").includes("mergeCommit") ? JSON.stringify({ state: "MERGED", baseRefName: "release/x", mergeCommit: { oid: merge }, headRefOid: fixHead }) : undefined) });
    const ctx = ctxOf(r, gh, rec);
    const got = await recordReleasePr(ctx, { pr: 78 });
    assert.deepEqual(got.pick, { sha: merge, orig: fixHead, pr: 78, kind: "release-pr", merge: true });
    assert.equal(parseRecord(w.body).picks.length, 1, "the FORGE:RELEASE marker carries the pick");
    assert.deepEqual(checkChain({ git: r.git, record: rec, sha: merge, staging: "staging", exact: true }), { ok: true, picks: 1 });
    assert.equal((await recordReleasePr(ctx, { pr: 78 })).pick.sha, merge, "idempotent");
    const stray = r.on("release/x", "b.txt", "stray\n", "hand edit");
    assert.equal(checkChain({ git: r.git, record: rec, sha: stray, staging: "staging" }).ok, false);
  });

  it("refuses a PR merged elsewhere, or a release branch that moved by more than the merge", async () => {
    const r = repo();
    const { snapshot, fixHead, merge } = cutAndMergeFix(r);
    const rec = () => ({ v: 1, id: "r1", branch: "release/x", snapshot, range: {}, bundle: [], issues: [], picks: [] });
    const view = (base) => ghFake({ pm: (a) => (a[1] === "view" && a.join(" ").includes("mergeCommit") ? JSON.stringify({ state: "MERGED", baseRefName: base, mergeCommit: { oid: merge }, headRefOid: fixHead }) : undefined) }).gh;
    assert.match((await recordReleasePr(ctxOf(r, view("staging"), rec()), { pr: 78 })).err, /merged into staging, not release\/x/);
    r.on("release/x", "b.txt", "more\n", "another commit");
    assert.match((await recordReleasePr(ctxOf(r, view("release/x"), rec()), { pr: 78 })).err, /moved by 2 commit/);
  });
});

describe("forward-port of release fixes to staging", () => {
  it("opens one PR into staging with the fix applied onto the staging tip (staging moved meanwhile), requests auto-merge, and is idempotent", async () => {
    const r = repo();
    const { snapshot, fixHead, merge } = cutAndMergeFix(r);
    r.on("staging", "c.txt", "lane work\n", "lane merge during the release");
    const rec = { v: 1, id: "r1", branch: "release/x", snapshot, range: {}, bundle: [], issues: [], picks: [{ sha: merge, orig: fixHead, pr: 78, kind: "release-pr", merge: true }] };
    const { gh, w } = ghFake();
    const ctx = ctxOf(r, gh, rec);
    const fp = await forwardPorts(ctx);
    assert.deepEqual(fp[78], { status: "opened", pr: 501, branch: forwardPortBranch("release/x", 78) });
    const c = w.created[0];
    assert.equal(c[c.indexOf("--base") + 1], "staging");
    assert.ok(w.calls.some((a) => a[0] === "pr" && a[1] === "merge" && a.includes("--auto")));
    r.git(["fetch", "-q", "origin"]);
    const port = `origin/${forwardPortBranch("release/x", 78)}`;
    assert.equal(r.git(["show", `${port}:a.txt`]), "a fixed\n");
    assert.equal(r.git(["show", `${port}:c.txt`]), "lane work\n", "built on the staging tip, which kept moving");
    assert.equal(r.git(["rev-parse", `${port}^`]).trim(), r.git(["rev-parse", "origin/staging"]).trim());
    await forwardPorts(ctx);
    assert.equal(w.created.length, 1, "no second PR");
  });

  it("flags a fix that does not apply cleanly: an issue and a release PR comment, no PR", async () => {
    const r = repo();
    const { snapshot, fixHead, merge } = cutAndMergeFix(r);
    r.on("staging", "a.txt", "staging rewrote a\n", "conflicting lane merge");
    const rec = { v: 1, id: "r1", branch: "release/x", snapshot, range: {}, bundle: [], issues: [], picks: [{ sha: merge, orig: fixHead, pr: 78, kind: "release-pr", merge: true }] };
    const { gh, w } = ghFake();
    const fp = await forwardPorts(ctxOf(r, gh, rec));
    assert.deepEqual(fp[78], { status: "conflict", issue: 601 });
    assert.equal(w.created.length, 0);
    assert.ok(w.calls.some((a) => a[0] === "pr" && a[1] === "comment" && a[2] === "9"));
  });
});

describe("release adopt (#6899)", () => {
  /** A hand-made release branch: snapshot of staging + one `cherry-pick -x` of a later staging commit. */
  function handRelease(r) {
    const snapshot = r.git(["rev-parse", "origin/staging"]).trim();
    const later = r.on("staging", "b.txt", "blocker fix\n", "fix: blocker (#44083)");
    r.git(["checkout", "-q", "-b", "release/2026-12-10", snapshot]);
    r.git(["cherry-pick", "-x", later], { env: ENV });
    r.git(["push", "-q", "origin", "release/2026-12-10"]);
    return { snapshot, later, head: r.git(["rev-parse", "HEAD"]).trim() };
  }

  it("derives snapshot + clean cherry-picks, writes the marker and a state that resumes at ci-green", async () => {
    const r = repo();
    const { snapshot, later, head } = handRelease(r);
    const { gh, w } = ghFake({ pm: (a) => {
      const j = a.join(" ");
      if (a[1] === "view" && j.includes("headRefName")) return JSON.stringify({ number: 44037, state: "OPEN", baseRefName: "main", headRefName: "release/2026-12-10", headRefOid: head, body: "hand-made release", url: "u" });
      if (a[1] === "list" && j.includes("--base main")) return "[]";
      if (a[1] === "list" && j.includes("--base staging")) return JSON.stringify([{ number: 1, title: "x", mergedAt: "2026-12-01", mergeCommit: { oid: snapshot }, closingIssuesReferences: [{ number: 11 }] }, { number: 44083, title: "y", mergedAt: "2026-12-10", mergeCommit: { oid: later }, closingIssuesReferences: [] }]);
      return undefined;
    } });
    const root = tmpDir("adopt-root-");
    const a = await adoptRelease({ io: { gh, git: r.git, now: () => Date.now() }, repo: "o/r", pr: 44037, root, config: readReleaseConfig("release:\n  mode: snapshot\n"), staging: "staging", def: "main" });
    assert.equal(a.snapshot, snapshot);
    assert.equal(a.picks, 1);
    const st = openRelease(root, a.id).load();
    assert.equal(st.steps["release-pr"].result.pr, 44037);
    assert.ok(st.steps.preflight.done && st.steps["release-pr"].done);
    assert.deepEqual(st.release.picks.map((p) => p.orig), [later]);
    assert.deepEqual(st.release.bundle, [1], "the later staging PR rides as a pick, not in the bundle");
    assert.equal(parseRecord(w.body).id, a.id);
    const again = await adoptRelease({ io: { gh: ghFake({ pm: (x) => (x[1] === "view" ? JSON.stringify({ state: "OPEN", baseRefName: "main", headRefName: "release/2026-12-10", headRefOid: head, body: w.body }) : undefined) }).gh, git: r.git, now: () => Date.now() }, repo: "o/r", pr: 44037, root, config: { mode: "snapshot" }, staging: "staging", def: "main" });
    assert.equal(again.id, a.id); assert.equal(again.existing, true);
  });

  it("refuses a head with a commit that is not a recorded cherry-pick, and a non-snapshot repo", async () => {
    const r = repo();
    handRelease(r);
    const bad = r.on("release/2026-12-10", "a.txt", "hand edit\n", "hand edit on the release branch");
    const { gh } = ghFake({ pm: (a) => (a[1] === "view" ? JSON.stringify({ state: "OPEN", baseRefName: "main", headRefName: "release/2026-12-10", headRefOid: bad, body: "" }) : undefined) });
    const io = { gh, git: r.git, now: () => Date.now() };
    const a = await adoptRelease({ io, repo: "o/r", pr: 5, root: tmpDir("adopt-root-"), config: { mode: "snapshot" }, staging: "staging", def: "main" });
    assert.match(a.refused, /not a recorded cherry-pick/);
    assert.match((await adoptRelease({ io, repo: "o/r", pr: 5, root: tmpDir("adopt-root-"), config: {}, staging: "staging", def: "main" })).refused, /release.mode: snapshot/);
    assert.match(deriveRecord({ git: r.git, staging: "staging", def: "main", branch: "release/2026-12-10", head: bad, id: "r1" }).err, /not a recorded cherry-pick/);
  });
});

describe("release.merge_blackout", () => {
  const IST = mergeBlackoutKeys({ merge_blackout: "07:15-09:15 Asia/Kolkata" }).mergeBlackout;
  it("parses windows; a bad spec throws instead of opening the window", () => {
    assert.deepEqual(parseWindow("07:15-09:15 Asia/Kolkata"), { start: 435, end: 555, tz: "Asia/Kolkata", spec: "07:15-09:15 Asia/Kolkata" });
    assert.equal(mergeBlackoutKeys({}).mergeBlackout, undefined);
    assert.equal(mergeBlackoutKeys({ merge_blackout: ["01:00-02:00", "03:00-04:00 UTC"] }).mergeBlackout.length, 2);
    assert.throws(() => parseWindow("7-9"), /HH:MM/);
    assert.throws(() => parseWindow("07:15-09:15 Mars/Base"), /unknown time zone/);
    assert.equal(readReleaseConfig("release:\n  mode: snapshot\n  merge_blackout: \"07:15-09:15 Asia/Kolkata\"\n").mergeBlackout[0].tz, "Asia/Kolkata");
  });
  it("07:15-09:15 IST is 01:45-03:45 UTC; the end is exclusive", () => {
    assert.equal(inBlackout(IST, Date.parse("2026-12-10T01:44:59Z")), null);
    assert.equal(inBlackout(IST, Date.parse("2026-12-10T01:45:00Z")).untilMs, Date.parse("2026-12-10T03:45:00Z"));
    assert.equal(inBlackout(IST, Date.parse("2026-12-10T03:00:30Z")).untilMs, Date.parse("2026-12-10T03:45:00Z"));
    assert.equal(inBlackout(IST, Date.parse("2026-12-10T03:45:00Z")), null);
    const wrap = mergeBlackoutKeys({ merge_blackout: "23:00-01:00 UTC" }).mergeBlackout;
    assert.equal(inBlackout(wrap, Date.parse("2026-12-10T23:30:00Z")).untilMs, Date.parse("2026-12-11T01:00:00Z"));
  });

  it("an auto-merge on GATE_PASS inside the window waits for its end, re-checks the gate, then merges", async () => {
    const HEAD = "a".repeat(40);
    let clock = Date.parse("2026-12-10T02:00:00Z"); // 07:30 IST
    const calls = [], sleeps = [];
    const io = {
      now: () => clock, print() {}, sleep: async (ms) => { sleeps.push(ms); clock += ms; },
      runningLanes: async () => [], batches: async () => [], setParallel: async () => {},
      gh: async (a) => {
        calls.push({ a, at: clock });
        const j = a.join(" ");
        if (a[1] === "list" && j.includes("--head")) return JSON.stringify([{ number: 7, headRefOid: HEAD, url: "u" }]);
        if (a[1] === "list") return "[]";
        if (a[1] === "view" && j.includes("state,mergeCommit")) return JSON.stringify({ state: "OPEN", headRefOid: HEAD, headRefName: "staging" });
        if (j.includes("--json headRefOid")) return JSON.stringify({ headRefOid: HEAD });
        if (j.includes("--json comments")) return JSON.stringify({ comments: [{ body: "<!-- FORGE:GATE_PASS:TYPE=staging-review -->" }] });
        if (a[0] === "api") return JSON.stringify([{ name: "forge/deploy-gate", conclusion: "success" }]);
        if (a[1] === "merge") return "";
        throw new Error(`unexpected gh ${j}`);
      },
    };
    io.ciGreen = { isDraft: async () => true };
    const ok = async () => ({ ok: true });
    const config = readReleaseConfig("release:\n  promotion: auto\n  merge_blackout: \"07:15-09:15 Asia/Kolkata\"\n");
    const out = await runRelease({ io, repo: "o/r", root: tmpDir("blackout-"), mounts: DISK, id: newReleaseId(), config, branches: { staging: "staging", default: "main" }, steps: withStubs({ "ci-green": ok, review: ok, fixes: ok, "post-merge": ok }) });
    assert.equal(out.status, "done");
    const merge = calls.find((c) => c.a[1] === "merge");
    assert.ok(merge, "merged after the window");
    assert.equal(merge.at, Date.parse("2026-12-10T03:45:00Z"), "not before 09:15 IST");
    assert.ok(merge.a.includes("--match-head-commit"));
    const gateReads = calls.filter((c) => c.a.join(" ").includes("--json comments"));
    assert.ok(gateReads.some((c) => c.at >= Date.parse("2026-12-10T03:45:00Z")), "the gate is re-read after the hold");
  });
});

describe("fix rounds on the release branch run until green", () => {
  const ctx = (heads, fix) => ({ config: { mode: "snapshot", fixBranch: "release", ...(fix ? { fix } : {}) }, state: { release: {}, fixloop: { heads } } });
  it("a first red head always gets a round", () => assert.equal(releaseRoundStop(ctx({}), { head: "h0", failing: ["unit"] }), null));
  it("a fix head that changed which checks fail gets another round", () => assert.equal(releaseRoundStop(ctx({ h1: { parent: "h0", rounds: 1, failedBefore: ["unit", "lint"] } }), { head: "h1", failing: ["unit"] }), null));
  it("a fix head failing exactly what its round was given stops (no progress)", () => assert.match(releaseRoundStop(ctx({ h1: { parent: "h0", rounds: 1, failedBefore: ["lint", "unit"] } }), { head: "h1", failing: ["unit", "lint"] }), /no progress/));
  it("the fuse stops at 5 rounds unless ci.fix.max_rounds says otherwise", () => {
    const heads = Object.fromEntries([1, 2, 3, 4, 5].map((i) => [`h${i}`, { rounds: i, failedBefore: [`c${i}`] }]));
    assert.match(releaseRoundStop(ctx(heads), { head: "h5", failing: ["other"] }), /5 fix round/);
    assert.equal(releaseRoundStop(ctx(heads, { max_rounds: 8 }), { head: "h5", failing: ["other"] }), null);
  });
});

describe("fixRound with release.fix_branch: release", () => {
  it("runs the fix lane on release/<id> (lane override), records its merged PR as a release-pr pick and forward-ports it to staging", async () => {
    const r = repo();
    const snapshot = r.git(["rev-parse", "origin/staging"]).trim();
    r.git(["checkout", "-q", "-b", "release/x", snapshot]); r.git(["push", "-q", "origin", "release/x"]);
    let merge = null, fixHead = null;
    const lanes = [];
    const seam = {
      failedJobs: async () => [{ name: "unit", conclusion: "failure", log: "not ok 1 - x" }],
      fileDeferred: async () => [], fileFixIssue: async () => 77, issueMerged: async () => false, mergedFixPr: async () => null,
      runLane: async (a) => { // what the lane does: branch from release/x, PR into it, merge with a merge commit
        lanes.push(a);
        r.git(["checkout", "-q", "-b", "fix/issue-77", "origin/release/x"]);
        fixHead = r.on("fix/issue-77", "a.txt", "a fixed\n", "fix: unit (#77)");
        r.git(["checkout", "-q", "release/x"]); r.git(["merge", "-q", "--no-ff", "-m", "Merge pull request #78", "fix/issue-77"]); r.git(["push", "-q", "origin", "release/x"]);
        merge = r.git(["rev-parse", "HEAD"]).trim();
        return { terminalReason: "merged", pr: 78 };
      },
      headOf: async () => merge,
    };
    const { gh, w } = ghFake({ pm: (a) => (a[1] === "view" && a.join(" ").includes("mergeCommit") ? JSON.stringify({ state: "MERGED", baseRefName: "release/x", mergeCommit: { oid: merge }, headRefOid: fixHead }) : undefined) });
    const rec = { v: 1, id: "r1", branch: "release/x", snapshot, range: {}, bundle: [], issues: [], picks: [] };
    const ctx = ctxOf(r, gh, rec);
    const out = await fixRound(ctx, seam, { pr: 9, head: snapshot, blocking: [], items: [], guards: [], ciFailing: 1 });
    assert.equal(out.head, merge);
    assert.deepEqual(lanes, [{ issue: 77, lane: "release/x", override: true }]);
    assert.equal(rec.picks[0].kind, "release-pr");
    assert.equal(ctx.state.forwardPorts[78].status, "opened");
    assert.ok(w.created.some((c) => c[c.indexOf("--base") + 1] === "staging"));
    assert.equal(ctx.state.fixloop.heads[merge].parent, snapshot, "the round is keyed on the new head for the next until-green check");
  });
});

describe("review fixes (PR #6900)", () => {
  it("a bad merge_blackout never throws from the config read; the promotion merge refuses on it", () => {
    const c = readReleaseConfig("release:\n  merge_blackout: \"7-9\"\n");
    assert.deepEqual(c.mergeBlackout, []);
    assert.match(c.mergeBlackoutError, /HH:MM/);
    assert.match(mergeBlackoutKeys({ merge_blackout: "09:00-09:00 UTC" }).mergeBlackoutError, /empty window/);
  });
  it("the until-green fuse ignores the parsed config.fix default of 1 round", () => {
    const heads = { h1: { rounds: 1, failedBefore: ["a"] } };
    assert.equal(releaseRoundStop({ config: { mode: "snapshot", fixBranch: "release", fix: { maxRounds: 1, coStart: false } }, state: { release: {}, fixloop: { heads } } }, { head: "h1", failing: ["b"] }), null);
    assert.match(releaseRoundStop({ config: { mode: "snapshot", fixBranch: "release", policy: { ci: { fix: { max_rounds: 1 } } } }, state: { release: {}, fixloop: { heads } } }, { head: "h1", failing: ["b"] }), /1 fix round/);
  });
});

describe("verifyRelease confirms release-pr picks on GitHub (SEC-1)", () => {
  it("passes only when the pick is the merge commit of a PR merged into the release branch", async () => {
    const r = repo();
    const { snapshot, fixHead, merge } = cutAndMergeFix(r);
    const record = { v: 1, id: "r1", branch: "release/x", snapshot, range: {}, bundle: [], issues: [], picks: [{ sha: merge, orig: fixHead, pr: 78, kind: "release-pr", merge: true }] };
    const io = (view) => ({ gh: async (a) => (a[0] === "api" ? JSON.stringify([{ number: 9, body: recordMarker(record) }]) : JSON.stringify(view)) });
    assert.equal((await verifyRelease({ io: io({ state: "MERGED", baseRefName: "release/x", mergeCommit: { oid: merge } }), git: r.git, repo: "o/r", staging: "staging", sha: merge })).ok, true);
    const forged = await verifyRelease({ io: io({ state: "OPEN", baseRefName: "release/x", mergeCommit: null }), git: r.git, repo: "o/r", staging: "staging", sha: merge });
    assert.equal(forged.ok, false); assert.match(forged.why, /not the merge commit of PR #78/);
  });
});
