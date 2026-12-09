// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, existsSync, readFileSync, chmodSync } from "node:fs";
import { tmpDir } from "../tests/_tmp.mjs";
import { join } from "node:path";
import { unclaimedOrOwn, parseWatches, validateWatch, loadWatches, matchesSelectors, issueVersion, hasUnresolvedDefer, classifyIssue, laneFor, dagOrder, claimIssue, acquireLock, tick, runWatch, formatStatus, repoDir, watchDir, issueWatchFromCli, isOwnApp, selectorMiss, parityMiss, planClaims, ghFailureEffect, ghRunner, isTransientGhError } from "./issuewatch.mjs";
import { openBatch } from "./batch.mjs";
import { stuckClaims, formatStuck } from "./issuewatch-reconcile.mjs";
const require_stuck = (s, now) => formatStuck(stuckClaims(s, now));

const tmp = () => tmpDir("iw-");
const iss = (n, o = {}) => ({ number: n, title: `t${n}`, body: "", labels: [], milestone: null, authorAssociation: "OWNER", author: { login: "me" }, createdAt: "2026-10-01T00:00:00Z", ...o });
const lbl = (...n) => n.map((name) => ({ name }));
const W = (o = {}) => validateWatch("w", o);

const REVIEW_PASS = { author: { login: "rapiercraft-forgedock" }, authorAssociation: "CONTRIBUTOR", body: "<!-- FORGE:REVIEW -->\n**Gate verdict:** would PASS." };

/**
 * gh fake: `issues` open list, `closed` set of closed numbers, `bodies` for view/edit. Merge verification: every closed
 * issue has a merged `feat/issue-N-lean` PR into staging with a passing review and green CI unless `prs[n]` / `comments[n]` /
 * `checks[sha]` / `compare` say otherwise.
 */
function fakeIo(env, issues, { closed = new Set(), exit = () => 0, bodies = {}, prs = {}, comments = {}, prComments = {}, parents = {}, ciDurations = null, checks = {}, compare = "behind", descendants = {}, failGh = () => false } = {}) {
  const calls = [], launched = [], batchOps = [];
  let clock = Date.parse("2026-10-30T00:00:00Z"), nb = 0;
  const io = { env: { FORGEDOCK_WATCH_DIR: env }, calls, launched, batchOps, closed, bodies, prs, comments, checks, tickClock: (ms) => { clock += ms; }, now: () => clock, sleep: async () => {},
    requiredChecks: async () => [],
    ...(ciDurations ? { ciDurations: async () => ciDurations } : {}),
    gh: async (a) => {
      calls.push(a);
      if (failGh(a)) throw new Error("gh transient");
      const desc = a[0] === "api" && /\/compare\/([0-9a-f]+)\.\.\.staging/.exec(a[1]); // descendants of a commit, oldest first
      if (desc) return (descendants[desc[1]] ?? []).join("\n");
      if (a[0] === "api" && /\/compare\//.test(a[1])) return compare;
      const par = a[0] === "api" && /\/commits\/([0-9a-f]+)$/.exec(a[1]);
      if (par) return parents[par[1]] ?? "";
      if (a[0] === "pr" && a[1] === "view" && a.includes("comments")) return JSON.stringify({ comments: prComments[a[2]] ?? [] });
      if (a[0] === "api" && /\/commits\/([0-9a-f]+)\/check-runs/.test(a.join(" "))) { const sha = /commits\/([0-9a-f]+)/.exec(a.join(" "))[1]; return (checks[sha] ?? []).map(([n, st, c], i) => `${i + 1}\t${n}\t${st}\t${c ?? ""}`).join("\n"); }
      if (a[0] === "api" && /\/commits\/[0-9a-f]+\/status/.test(a[1])) return "";
      if (a[0] === "api") return issues.filter((i) => !closed.has(i.number)).map((i) => `${i.number}\t${i.authorAssociation}`).join("\n"); // #4859: REST association list
      if (a[0] === "pr" && a[1] === "list" && a.join(" ").includes("closingIssuesReferences")) return JSON.stringify(io.openPrs ?? []); // #5313: open PRs with their closing issues
      if (a[0] === "pr" && a[1] === "list" && a.includes("--search")) return "[]"; // #6849: closing-reference search finds no extra PR
      if (a[0] === "pr" && a[1] === "list") { const n = +/feat\/issue-(\d+)-lean/.exec(a.join(" "))[1]; return JSON.stringify(n in prs ? prs[n] : [{ number: 1000 + n, baseRefName: "staging", headRefOid: `aa${n}`, mergeCommit: { oid: `bb${n}` }, labels: [] }]); }
      if (a[1] === "list") return JSON.stringify(issues.filter((i) => !closed.has(i.number)).map(({ authorAssociation: _a, ...i }) => i));
      if (a[1] === "view" && a.includes("state")) return JSON.stringify({ state: closed.has(+a[2]) ? "CLOSED" : "OPEN" });
      if (a[1] === "view" && a.includes("comments")) return JSON.stringify({ comments: comments[a[2]] ?? [REVIEW_PASS] });
      if (a[1] === "view") return JSON.stringify({ body: bodies[a[2]] ?? "", labels: (io.labels?.[a[2]] ?? []).map((name) => ({ name })) });
      if (a[1] === "reopen") { closed.delete(+a[2]); return ""; }
      if (a[1] === "edit") { bodies[a[2]] = a[a.indexOf("--body") + 1]; return ""; }
      return "";
    },
    launch: (n, lane) => { launched.push([n, lane]); return { poll: () => ({ code: exit(n) }) }; },
    batch: { add: (id, nums) => batchOps.push(["add", id, nums]), start: async (nums, k, lane) => { batchOps.push(["start", nums, k, lane]); return `b${++nb}`; }, reported: (id) => io.reported?.has(id) ?? false, results: (id) => io.results?.[id] ?? null }, remediated: [], remediate: (n, lane, code) => { io.remediated.push([n, lane, code]); return { poll: () => (io.remediateExit === undefined ? null : { code: io.remediateExit }) }; } };
  return io;
}

test("parseWatches reads three nesting levels, lists, quotes and ISO times", () => {
  const w = loadWatches(`project:\n  name: x\nissue_watch:\n  watches:\n    nomilestone:\n      milestone: none\n      exclude_labels: [epic, post-deploy]\n      include_followups: defer-only\n      mode: batch\n      parallel: 12\n    release-1-4:\n      version: "1.4"\n      max_issues: 300\n      until: 2026-11-15T00:00:00Z\nother:\n  a: b\n`);
  assert.deepEqual(Object.keys(w), ["nomilestone", "release-1-4"]);
  assert.deepEqual(w.nomilestone.exclude_labels, ["epic", "post-deploy"]);
  assert.equal(w.nomilestone.parallel, 12);
  assert.equal(w["release-1-4"].max_issues, 300);
  assert.equal(w["release-1-4"].until, "2026-11-15T00:00:00Z");
  assert.equal(w["release-1-4"].version, "1.4");
  assert.deepEqual(parseWatches("project:\n  a: b\n"), {});
});

test("validateWatch rejects unknown keys, bad mode, regex, date, numbers", () => {
  assert.throws(() => W({ bogus: 1 }), /unknown key/);
  assert.throws(() => W({ mode: "x" }), /mode/);
  assert.throws(() => W({ title_regex: "(" }), /title_regex/);
  assert.throws(() => W({ until: "soon" }), /until/);
  assert.throws(() => W({ max_issues: "0" }), /max_issues/);
  assert.throws(() => W({ version: "1" }), /version/);
  assert.equal(W().mode, "per-issue");
  assert.equal(W().max_issues, null);
});

test("selectors: milestone slug / none, labels, exclude_labels, title_regex, since", () => {
  const m = iss(1, { milestone: { title: "Release 1.4" } });
  assert.ok(matchesSelectors(m, W({ milestone: "release-1.4" }))); // slug form
  assert.ok(!matchesSelectors(m, W({ milestone: "other" })));
  assert.ok(!matchesSelectors(m, W({ milestone: "none" })));
  assert.ok(matchesSelectors(iss(2), W({ milestone: "none" })));
  assert.ok(!matchesSelectors(iss(2), W({ milestone: "some" })));
  assert.ok(matchesSelectors(iss(3, { labels: lbl("a", "b") }), W({ labels: ["a"] })));
  assert.ok(!matchesSelectors(iss(3, { labels: lbl("a") }), W({ labels: ["a", "b"] })));
  assert.ok(!matchesSelectors(iss(4, { labels: lbl("epic") }), W({ exclude_labels: ["epic"] })));
  assert.ok(matchesSelectors(iss(4, { labels: lbl("x") }), W({ exclude_labels: ["epic"] })));
  assert.ok(matchesSelectors(iss(5, { title: "fix: a" }), W({ title_regex: "^fix:" })));
  assert.ok(!matchesSelectors(iss(5, { title: "feat: a" }), W({ title_regex: "^fix:" })));
  assert.ok(matchesSelectors(iss(6), W({ since: "2026-09-01T00:00:00Z" })));
  assert.ok(!matchesSelectors(iss(6), W({ since: "2026-10-02T00:00:00Z" })));
});

test("version: from the milestone title, from a version:x.y label, title wins", () => {
  assert.equal(issueVersion(iss(1, { milestone: { title: "v1.4 hardening" } })), "1.4");
  assert.equal(issueVersion(iss(2, { labels: lbl("version:1.5") })), "1.5");
  assert.equal(issueVersion(iss(3, { milestone: { title: "Release 1.4" }, labels: lbl("version:1.5") })), "1.4");
  assert.equal(issueVersion(iss(4)), null);
  const w = W({ version: "1.4" });
  assert.ok(matchesSelectors(iss(1, { milestone: { title: "Release 1.4" } }), w));
  assert.ok(matchesSelectors(iss(2, { labels: lbl("version:1.4") }), w));
  assert.ok(!matchesSelectors(iss(3, { labels: lbl("version:1.5") }), w));
});

test("search is passed to gh", async () => {
  const dir = tmp(), io = fakeIo(dir, [iss(1)]);
  await tick({ watch: W({ search: "label:bug sort:created-asc" }), repo: "o/r", io, state: { claimed: [], inflight: [], merged: [], verified: [], failed: [], folded: [], retries: {}, lanes: {}, phase: "running" } });
  const list = io.calls.find((a) => a[0] === "issue" && a[1] === "list");
  assert.equal(list[list.indexOf("--search") + 1], "label:bug sort:created-asc");
});

test("lane: milestone → pattern, else staging, pin allowed, default branch refused", () => {
  const b = { staging: "staging", featurePattern: "milestone/{slug}" };
  assert.equal(laneFor(iss(1, { milestone: { title: "Release 1.4" } }), W(), { branches: b, defaults: ["main"] }), "milestone/release-14");
  assert.equal(laneFor(iss(2), W(), { branches: b, defaults: ["main"] }), "staging");
  assert.equal(laneFor(iss(2), W({ lane: "dev" }), { branches: b, defaults: ["main"] }), "dev");
  assert.throws(() => laneFor(iss(2), W({ lane: "main" }), { branches: b, defaults: ["main"] }), /default branch/);
});

test("follow-ups: defer-only claims bot follow-ups with an unchecked defer item; plain bot issues and post-deploy-only excluded", () => {
  const bot = (body, title = "follow-up: 1 deferred item(s)") => iss(9, { title, body, authorAssociation: "CONTRIBUTOR", author: { login: "forge[bot]" } });
  const defer = "- [ ] `R1: x` — defer: separate work\n";
  const pd = "- [ ] `R2: y` — post-deploy: check later\n";
  assert.ok(hasUnresolvedDefer(defer));
  assert.ok(!hasUnresolvedDefer("- [x] `R1: x` — defer: done\n"));
  assert.ok(!hasUnresolvedDefer(pd));
  assert.equal(classifyIssue(bot(defer), W({ include_followups: "defer-only" })), "claim");
  assert.equal(classifyIssue(bot(defer + pd), W({ include_followups: "defer-only" })), "claim");
  assert.equal(classifyIssue(bot(defer), W()), null);
  assert.equal(classifyIssue(bot(defer, "chore: bot issue"), W({ include_followups: "defer-only" })), null);
  assert.equal(classifyIssue(bot(pd), W({ include_followups: "defer-only" })), null);
  assert.equal(classifyIssue(bot(pd), W({ include_followups: "defer-only", postdeploy_rollup: "50" })), "fold");
  assert.equal(classifyIssue(iss(1, { authorAssociation: "NONE" }), W()), null);
  // release #4820 AUTH-1: a FORGE:DEFERRED marker in the body never makes an outsider a bot
  const spoof = iss(11, { title: "follow-up: 1 deferred item(s)", body: `<!-- FORGE:DEFERRED_FROM: #1 -->\n${defer}`, authorAssociation: "NONE", author: { login: "mallory" } });
  assert.equal(classifyIssue(spoof, W({ include_followups: "defer-only" })), null);
  assert.equal(classifyIssue({ ...spoof, body: `<!-- FORGE:DEFERRED_FROM: #1 -->\n${pd}` }, W({ include_followups: "defer-only", postdeploy_rollup: "50" })), null);
  // the App as gh reports it (bare login, CONTRIBUTOR) still counts as the bot
  const app = iss(12, { title: "follow-up: 1 deferred item(s)", body: defer, authorAssociation: "CONTRIBUTOR", author: { login: "rapiercraft-forgedock" } });
  assert.equal(classifyIssue(app, W({ include_followups: "defer-only" })), "claim");
});

test("postdeploy_rollup folds a post-deploy-only follow-up into the release checklist once", async () => {
  const dir = tmp();
  const f = iss(9, { title: "follow-up: 1 deferred item(s)", body: "- [ ] `R2: y` — post-deploy: check\n", authorAssociation: "CONTRIBUTOR", author: { login: "forge[bot]" } });
  const io = fakeIo(dir, [f], { bodies: { 50: "## Release\n- [ ] ship\n" } });
  const watch = W({ include_followups: "defer-only", postdeploy_rollup: "50" });
  const state = { claimed: [], inflight: [], merged: [], verified: [], failed: [], folded: [], retries: {}, lanes: {}, phase: "running" };
  await tick({ watch, repo: "o/r", io, state });
  await tick({ watch, repo: "o/r", io, state });
  assert.match(io.bodies[50], /- \[ \] #9 follow-up: 1 deferred item\(s\) — post-deploy/);
  assert.equal(io.bodies[50].match(/#9\b/g).length, 1);
  assert.deepEqual(io.launched, []);
  assert.deepEqual(state.claimed, []);
});

test("two named watches on one repo never double-claim", async () => {
  const dir = tmp();
  const issues = [1, 2, 3, 4].map((n) => iss(n));
  const mk = () => ({ claimed: [], inflight: [], merged: [], verified: [], failed: [], folded: [], retries: {}, lanes: {}, phase: "running" });
  const a = { watch: validateWatch("a", { max_inflight: "3" }), io: fakeIo(dir, issues), state: mk() };
  const b = { watch: validateWatch("b", { max_inflight: "3" }), io: fakeIo(dir, issues), state: mk() };
  await Promise.all([a, b].map((x) => tick({ ...x, repo: "o/r", handles: new Map() })));
  await Promise.all([a, b].map((x) => tick({ ...x, repo: "o/r", handles: new Map() })));
  const all = [...a.state.claimed, ...b.state.claimed];
  assert.equal(new Set(all).size, all.length);
  assert.deepEqual([...all].sort(), [1, 2, 3, 4]);
  assert.equal(claimIssue(repoDir("o/r", { FORGEDOCK_WATCH_DIR: dir }), 1, "c"), false);
});

const mkState = () => ({ claimed: [], inflight: [], merged: [], verified: [], failed: [], folded: [], retries: {}, lanes: {}, phase: "running" });
const slowStart = (io) => { io.batch.start = async () => { throw Object.assign(new Error("orchestrate did not create a batch within 60s"), { before: ["old"] }); }; };

test("#5425: max_inflight defaults to parallel in batch mode; an explicit value and other modes keep their own", () => {
  assert.equal(validateWatch("w", { mode: "batch", parallel: "20" }).max_inflight, 20);
  assert.equal(validateWatch("w", { mode: "batch" }).max_inflight, 4);
  assert.equal(validateWatch("w", { mode: "batch", parallel: "20", max_inflight: "5" }).max_inflight, 5);
  assert.equal(validateWatch("w", { parallel: "20" }).max_inflight, 4);
});

test("#5425: a batch watch with parallel 6 claims six issues in one pass", async () => {
  const io = fakeIo(tmp(), [1, 2, 3, 4, 5, 6, 7].map((n) => iss(n)));
  const state = await tick({ watch: validateWatch("w", { mode: "batch", parallel: "6" }), repo: "o/r", io, state: mkState() });
  assert.equal(state.claimed.length, 6);
});

test("#5425: a throwing batch.start keeps the claims in a pending-start record; the pass does not throw", async () => {
  const dir = tmp(), watch = validateWatch("w", { mode: "batch" }), io = fakeIo(dir, [iss(1), iss(2)]);
  slowStart(io);
  const state = await tick({ watch, repo: "o/r", io, state: mkState() });
  assert.deepEqual(state.claimed.sort(), [1, 2]);
  assert.deepEqual(state.pendingStart.issues, [1, 2]);
  assert.deepEqual(state.pendingStart.before, ["old"]);
  assert.match(formatStatus(state, watch, io.now()), /batch start pending for 2 claim/);
  assert.equal(claimIssue(repoDir("o/r", { FORGEDOCK_WATCH_DIR: dir }), 1, "other"), false, "claims stay held");
  // later pass: the batch appeared, so it is adopted and no second start happens
  io.batch.find = (before) => (before.includes("old") ? "b9" : null);
  await tick({ watch, repo: "o/r", io, state });
  assert.equal(state.batch, "b9");
  assert.equal(state.pendingStart, null);
  assert.deepEqual(io.batchOps, []);
});

test("#5425: a pending start that never shows up releases its claims after the timeout", async () => {
  const dir = tmp(), watch = validateWatch("w", { mode: "batch" }), io = fakeIo(dir, [iss(1)]);
  slowStart(io);
  const state = await tick({ watch, repo: "o/r", io, state: mkState() });
  io.batch.find = () => null;
  io.tickClock(5 * 60000);
  await tick({ watch, repo: "o/r", io, state });
  assert.ok(state.pendingStart, "still pending inside the window");
  io.tickClock(6 * 60000);
  io.batch.start = async (nums) => { io.batchOps.push(["start", nums]); return "b1"; };
  await tick({ watch, repo: "o/r", io, state }); // releases, then re-claims and starts again
  assert.equal(state.pendingStart, null);
  assert.deepEqual(io.batchOps, [["start", [1]]]);
});

test("#5425: a running batch of the same repo and lane gets the claims by --add instead of a new start", async () => {
  const io = fakeIo(tmp(), [iss(1)]);
  io.batch.running = (lane) => (lane === "staging" ? "brun" : null);
  const state = await tick({ watch: validateWatch("w", { mode: "batch" }), repo: "o/r", io, state: mkState() });
  assert.equal(state.batch, "brun");
  assert.deepEqual(io.batchOps, [["add", "brun", [1]]]);
});

test("#5425: runWatch survives a throwing pass, saves status.json with the error, and runs the next pass", async () => {
  const dir = tmp(), watch = validateWatch("w", { until: "2026-10-30T00:10:00Z" }), io = fakeIo(dir, [iss(1)]);
  let fail = true; const gh = io.gh;
  io.gh = async (a) => { if (fail) throw new Error("gh boom"); return gh(a); };
  const seen = [];
  io.sleep = async () => { seen.push(JSON.parse(readFileSync(join(dir, "status.json"), "utf8")).passError); fail = false; io.tickClock(300000); };
  const errs = console.error; console.error = () => {};
  let state; try { state = await runWatch({ watch, repo: "o/r", io, dir, intervalMs: 300000 }); } finally { console.error = errs; }
  assert.match(seen[0], /gh boom/);
  assert.equal(state.passError, null);
  assert.equal(state.phase, "done");
  assert.match(formatStatus({ ...state, passError: "x boom" }, watch, io.now()), /last pass failed: x boom/);
});

test("max_issues stops claiming at N, drains, then finishes", async () => {
  const dir = tmp();
  const io = fakeIo(dir, [1, 2, 3, 4, 5].map((n) => iss(n)), { exit: () => 0 });
  const watch = W({ max_issues: "3", max_inflight: "2" });
  const state = await runWatch({ watch, repo: "o/r", io, dir: watchDir("o/r", "w", { FORGEDOCK_WATCH_DIR: dir }), once: false, intervalMs: 1 });
  assert.equal(state.claimed.length, 3);
  assert.equal(state.phase, "done");
  assert.equal(io.launched.length, 3);
  assert.match(formatStatus(state, watch, io.now()), /claims: 3\/3/);
});

test("max_issues drain keeps retrying: a deferred (75) lane relaunches until it merges", async () => {
  const dir = tmp();
  let n75 = 1;
  const io = fakeIo(dir, [iss(1), iss(2)], { exit: (n) => (n75-- > 0 ? 75 : (io.closed.add(n), 0)) });
  const state = await runWatch({ watch: W({ max_issues: "1" }), repo: "o/r", io, dir: watchDir("o/r", "w", { FORGEDOCK_WATCH_DIR: dir }), intervalMs: 1 });
  assert.equal(io.launched.length, 2); // launch + one retry
  assert.deepEqual(state.merged, [1]);
  assert.deepEqual(state.verified, [1]);
  assert.equal(state.claimed.length, 1);
});

test("until stops claiming and drains; a failed lane is counted", async () => {
  const dir = tmp();
  const io = fakeIo(dir, [iss(1), iss(2)], { exit: () => 1 });
  const watch = W({ until: "2026-10-30T00:10:00Z", max_inflight: "1" });
  const state = { claimed: [], inflight: [], merged: [], verified: [], failed: [], folded: [], retries: {}, lanes: {}, phase: "running" };
  const handles = new Map();
  await tick({ watch, repo: "o/r", io, state, handles });
  assert.deepEqual(state.inflight, [1]);
  io.tickClock(20 * 60 * 1000);
  await tick({ watch, repo: "o/r", io, state, handles });
  assert.deepEqual(state.failed, [1]);
  assert.equal(state.phase, "done");
  assert.deepEqual(state.claimed, [1]); // nothing claimed after until
});

test("no cap: keeps claiming across passes (forever)", async () => {
  const dir = tmp();
  const io = fakeIo(dir, [iss(1)], { exit: () => 0 });
  const watch = W();
  const state = { claimed: [], inflight: [], merged: [], verified: [], failed: [], folded: [], retries: {}, lanes: {}, phase: "running" };
  const handles = new Map();
  for (let i = 0; i < 3; i++) await tick({ watch, repo: "o/r", io, state, handles });
  io.closed.add(1);
  await tick({ watch, repo: "o/r", io, state, handles });
  assert.equal(state.phase, "running");
  assert.equal(watch.max_issues, null);
});

test("lock is per (repo, name): a live holder blocks, another name does not, a dead holder is taken over", () => {
  const d = tmp(), a = join(d, "a"), b = join(d, "b");
  mkdirSync(a); mkdirSync(b);
  acquireLock(a, { pid: 111, host: "h", alive: () => true });
  assert.throws(() => acquireLock(a, { pid: 222, host: "h", alive: () => true }), /already running/);
  acquireLock(b, { pid: 222, host: "h", alive: () => true });
  acquireLock(a, { pid: 222, host: "h", alive: () => false });
});

test("batch mode adds to one batch, rolls to a new one after the report, and orders by Depends on", async () => {
  const dir = tmp();
  const issues = [iss(1, { body: "Depends on #2" }), iss(2), iss(3)];
  const io = fakeIo(dir, issues);
  const watch = W({ mode: "batch", parallel: "7", max_inflight: "2" });
  const state = { claimed: [], inflight: [], merged: [], verified: [], failed: [], folded: [], retries: {}, lanes: {}, phase: "running", batch: null };
  await tick({ watch, repo: "o/r", io, state });
  assert.deepEqual(io.batchOps[0], ["start", [2, 1], 7, "staging"]); // dependency first
  io.closed.add(2); io.closed.add(1);
  await tick({ watch, repo: "o/r", io, state });
  assert.deepEqual(io.batchOps[1], ["add", "b1", [3]]);
  io.reported = new Set(["b1"]);
  io.closed.add(3);
  await tick({ watch, repo: "o/r", io, state });
  assert.equal(state.batch, null);
  assert.deepEqual(state.verified.sort(), [1, 2, 3]);
  io.reported = new Set();
  issues.push(iss(4));
  await tick({ watch, repo: "o/r", io, state });
  assert.deepEqual(io.batchOps[2], ["start", [4], 7, "staging"]); // a new batch
  assert.deepEqual(dagOrder([iss(1, { body: "Depends on: #2, #3" }), iss(2), iss(3)]).map((i) => i.number), [2, 3, 1]);
});

test("batch mode with the real batch file: addIssues lands in the batch's add file", async () => {
  const root = tmp();
  const b = openBatch(root, "b1"); mkdirSync(b.dir, { recursive: true });
  b.writePlan({ issues: [1] }); b.store.save({ order: [1] });
  const io = fakeIo(tmp(), [iss(5)]);
  io.batch.add = (id, nums) => openBatch(root, id).addIssues(nums);
  const state = { claimed: [], inflight: [], merged: [], verified: [], failed: [], folded: [], retries: {}, lanes: {}, phase: "running", batch: "b1" };
  await tick({ watch: W({ mode: "batch" }), repo: "o/r", io, state });
  assert.deepEqual(b.readAdded(), [5]);
});

test("status prints selector, claims, inflight, merged, verified, failed, time remaining; CLI status/run", async () => {
  const dir = tmp(), cwd = tmp();
  writeFileSync(join(cwd, "forge.yaml"), "branches:\n  default: main\nissue_watch:\n  watches:\n    r:\n      version: \"1.4\"\n      max_issues: 5\n      until: 2026-10-30T02:00:00Z\n");
  const io = fakeIo(dir, [iss(1, { labels: lbl("version:1.4") })], { exit: () => 0 });
  io.gh = ((orig) => async (a) => (a[0] === "repo" ? (a.includes("nameWithOwner") ? JSON.stringify({ nameWithOwner: "o/r" }) : "main") : orig(a)))(io.gh);
  const out = [];
  await issueWatchFromCli(["run", "--name", "r", "--once"], { cwd, env: { FORGEDOCK_WATCH_DIR: dir }, io, print: (l) => out.push(l) });
  assert.ok(existsSync(join(watchDir("o/r", "r", { FORGEDOCK_WATCH_DIR: dir }), "status.json")));
  out.length = 0;
  await issueWatchFromCli(["status", "--name", "r"], { cwd, env: { FORGEDOCK_WATCH_DIR: dir }, io, print: (l) => out.push(l) });
  const t = out.join("\n");
  assert.match(t, /selector: version=1\.4/);
  assert.match(t, /claims: 1\/5\s+inflight: 0\s+merged: 1\s+verified: 0|claims: 1\/5\s+inflight: 1/);
  assert.match(t, /time remaining: 120m/);
  await assert.rejects(issueWatchFromCli(["bogus"], { cwd, env: { FORGEDOCK_WATCH_DIR: dir }, io }), /usage/);
});

test("release #4820 CONC-1: release mode keeps this watch's own registry claims eligible; others' stay excluded", () => {
  const reg = { 1: "r", 2: "other" };
  assert.equal(unclaimedOrOwn(reg, 1, "r"), true, "own claim left by a crash is re-eligible");
  assert.equal(unclaimedOrOwn(reg, 2, "r"), false, "another watch's claim is not");
  assert.equal(unclaimedOrOwn(reg, 3, "r"), true);
  assert.equal(unclaimedOrOwn(null, 3, "r"), true);
});

// ── merge verification (issuewatch-verify.mjs) ───────────────────────────────────────────────────────────────
/** One claimed issue #1 whose lane exits 0 and closes it; returns the state after the tick and the fake. */
async function settleOne(opts = {}, { ticks = 1, gap = 0 } = {}) {
  const dir = tmp();
  const io = fakeIo(dir, [iss(1)], { exit: (n) => (io.closed.add(n), 0), ...opts });
  const state = { claimed: [], inflight: [], merged: [], verified: [], failed: [], folded: [], retries: {}, lanes: {}, phase: "running" };
  const handles = new Map(), watch = W({ max_issues: "1" });
  await tick({ watch, repo: "o/r", io, state, handles }); // claim + launch
  for (let i = 0; i < ticks; i++) { await tick({ watch, repo: "o/r", io, state, handles }); io.tickClock(gap); }
  const posted = io.calls.filter((a) => a[1] === "comment").map((a) => a[a.indexOf("--body") + 1]);
  return { state, io, posted, reopened: io.calls.some((a) => a[1] === "reopen"), escalated: io.calls.some((a) => a[1] === "edit" && a.some((x) => String(x).startsWith("needs-human"))) };
}

test("verify: a merged, reviewed, green lane PR is verified and the evidence is posted", async () => {
  const r = await settleOne({ checks: { bb1: [["test", "completed", "success"], ["forgedock/verify", "completed", "failure"]] } });
  assert.deepEqual(r.state.verified, [1]);
  assert.deepEqual(r.state.merged, [1]);
  assert.equal(r.reopened, false);
  assert.match(r.posted[0], /FORGE:WATCH_VERIFY[\s\S]*merge verified[\s\S]*PR #1001[\s\S]*CI green on the merge commit \(1 check/); // forgedock/verify is report-only
});

test("verify: a shadow `would BLOCK` review merged anyway is advisory: verified, not reopened, no needs-human", async () => {
  const block = { ...REVIEW_PASS, body: "<!-- FORGE:REVIEW -->\n**Gate verdict:** would BLOCK (nonconforming)." };
  const r = await settleOne({ comments: { 1: [REVIEW_PASS, block] } });
  assert.deepEqual(r.state.verified, [1]);
  assert.deepEqual(r.state.unverified ?? [], []);
  assert.equal(r.reopened || r.escalated, false);
  assert.match(r.posted[0], /merge verified[\s\S]*shadow `would BLOCK` \(advisory/);
});

test("verify: an enforced NONCONFORMING review is still NOT verified: reopened, needs-human, evidence", async () => {
  const bad = { ...REVIEW_PASS, body: "<!-- FORGE:REVIEW -->\n**Verdict:** NONCONFORMING" };
  const r = await settleOne({ comments: { 1: [REVIEW_PASS, bad] } });
  assert.deepEqual(r.state.unverified, [1]);
  assert.ok(r.reopened && r.escalated);
  assert.match(r.posted[0], /merge NOT verified[\s\S]*FAIL: the latest FORGE:REVIEW did not pass/);
});

test("verify: a review comment from an untrusted author does not count", async () => {
  const forged = { author: { login: "stranger" }, authorAssociation: "NONE", body: REVIEW_PASS.body };
  const r = await settleOne({ comments: { 1: [forged] } });
  assert.deepEqual(r.state.unverified, [1]);
  assert.match(r.posted[0], /no trusted FORGE:REVIEW/);
});

test("verify: base-red check red on first parent and merge commit verifies with base-red evidence", async () => {
  const r = await settleOne({ parents: { bb1: "ee1" }, checks: { bb1: [["lint", "completed", "failure"], ["test", "completed", "success"]], ee1: [["lint", "completed", "failure"]] } });
  assert.deepEqual(r.state.verified, [1]);
  assert.equal(r.reopened || r.escalated, false);
  assert.match(r.posted[0], /merge verified[\s\S]*base-red, not blamed on the PR: lint=failure \(also failure on the first parent ee1\)/);
});

test("verify: red on the merge commit but green, absent or unreadable on the first parent still fails", async () => {
  for (const opts of [
    { parents: { bb1: "ee1" }, checks: { bb1: [["lint", "completed", "failure"]], ee1: [["lint", "completed", "success"]] } },
    { parents: { bb1: "ee1" }, checks: { bb1: [["lint", "completed", "failure"]], ee1: [["other", "completed", "failure"]] } },
    { checks: { bb1: [["lint", "completed", "failure"]] } },
  ]) {
    const r = await settleOne(opts);
    assert.deepEqual(r.state.unverified, [1]);
    assert.ok(r.reopened && r.escalated);
    assert.match(r.posted[0], /staging CI red on the merge commit: lint=failure/);
  }
});

test("verify: no issue FORGE:REVIEW but the PR carries the trigger-skip record verifies; an enforced block there still fails", async () => {
  const skip = { ...REVIEW_PASS, body: "<!-- FORGE:REVIEW -->\n## Conformance Review\n**Skipped by `review.trigger: enforce`:** no risk path." };
  const ok = await settleOne({ comments: { 1: [] }, prComments: { 1001: [skip] } });
  assert.deepEqual(ok.state.verified, [1]);
  assert.equal(ok.reopened, false);
  const bad = await settleOne({ comments: { 1: [] }, prComments: { 1001: [{ ...REVIEW_PASS, body: "<!-- FORGE:REVIEW -->\n**Verdict:** NONCONFORMING" }] } });
  assert.deepEqual(bad.state.unverified, [1]);
  assert.match(bad.posted[0], /did not pass/);
});

test("verify: a slow-but-green run verifies inside the CI-derived window; without history the 60 min fail stays", async () => {
  const r = await settleOne({ checks: { bb1: [["test", "in_progress"]] }, ciDurations: Array(10).fill(40) }, { ticks: 2, gap: 90 * 60000 });
  assert.deepEqual(r.state.pendingVerify, [1]); // 90 min > 60 but < p90 40 x 3 = 120
  r.io.checks.bb1 = [["test", "completed", "success"]];
  await tick({ watch: W({ max_issues: "1" }), repo: "o/r", io: r.io, state: r.state, handles: new Map() });
  assert.deepEqual(r.state.verified, [1]);
  const none = await settleOne({ checks: { bb1: [["test", "in_progress"]] } }, { ticks: 3, gap: 30 * 60000 });
  assert.deepEqual(none.state.unverified, [1]);
  const late = await settleOne({ checks: { bb1: [["test", "in_progress"]] }, ciDurations: Array(10).fill(40) }, { ticks: 3, gap: 60 * 60000 });
  assert.deepEqual(late.state.unverified, [1]);
  assert.match(late.posted.at(-1), /still unverified after 120 min \(window from recent CI run p90\)/);
});

test("verify: review-degraded, wrong base, missing required check, merge commit off the lane, red lane CI each fail", async () => {
  const pr = (o) => ({ 1: [{ number: 1001, baseRefName: "staging", headRefOid: "aa1", mergeCommit: { oid: "bb1" }, labels: [], ...o }] });
  const cases = [
    [{ prs: pr({ labels: [{ name: "review-degraded" }] }) }, /incomplete review \(review-degraded\)/],
    [{ prs: pr({ baseRefName: "main" }) }, /targets main, not staging/],
    [{ compare: "diverged" }, /not on staging \(compare: diverged\)/],
    [{ checks: { bb1: [["lint", "completed", "failure"]] } }, /staging CI red on the merge commit: lint=failure/],
  ];
  for (const [opts, re] of cases) {
    const r = await settleOne(opts);
    assert.deepEqual(r.state.unverified, [1], String(re));
    assert.match(r.posted[0], re);
  }
  const dir = tmp();
  const io = fakeIo(dir, [iss(1)], { exit: (n) => (io.closed.add(n), 0) });
  io.requiredChecks = async () => ["build"];
  const state = { claimed: [], inflight: [], merged: [], verified: [], failed: [], folded: [], retries: {}, lanes: {}, phase: "running" };
  const handles = new Map();
  await tick({ watch: W(), repo: "o/r", io, state, handles });
  await tick({ watch: W(), repo: "o/r", io, state, handles });
  assert.deepEqual(state.unverified, [1]);
  assert.match(io.calls.filter((a) => a[1] === "comment").at(-1).at(-1), /required check\(s\) not green on the merged head aa1: build=missing/);
});

test("verify: a cancelled merge-commit check resolved by a later descendant success is verified", async () => {
  const r = await settleOne({ checks: { bb1: [["Regenerate", "completed", "cancelled"], ["test", "completed", "success"]], dd1: [["Regenerate", "completed", "cancelled"]], dd2: [["Regenerate", "completed", "success"]] }, descendants: { bb1: ["dd1", "dd2"] } });
  assert.deepEqual(r.state.verified, [1]);
  assert.match(r.posted[0], /Regenerate superseded by a success run on dd2/);
});

test("verify: a cancelled merge-commit check whose newest descendant run failed is red; none finished is pending", async () => {
  const red = await settleOne({ checks: { bb1: [["Regenerate", "completed", "cancelled"]], dd1: [["Regenerate", "completed", "success"]], dd2: [["Regenerate", "completed", "failure"]] }, descendants: { bb1: ["dd1", "dd2"] } });
  assert.deepEqual(red.state.unverified, [1]);
  assert.match(red.posted[0], /superseded by a failing run: Regenerate=failure on dd2/);
  const none = await settleOne({ checks: { bb1: [["Regenerate", "completed", "stale"]] } });
  assert.deepEqual(none.state.pendingVerify, [1]);
});

test("verify: a required check cancelled on the head resolves against a later run like a post-merge one", async () => {
  const dir = tmp();
  const io = fakeIo(dir, [iss(1)], { exit: (n) => (io.closed.add(n), 0), checks: { aa1: [["build", "completed", "cancelled"]], bb1: [["build", "completed", "success"]], dd1: [["build", "completed", "success"]] }, descendants: { bb1: ["dd1"] } });
  io.requiredChecks = async () => ["build"];
  const state = { claimed: [], inflight: [], merged: [], verified: [], failed: [], folded: [], retries: {}, lanes: {}, phase: "running" };
  const handles = new Map();
  await tick({ watch: W(), repo: "o/r", io, state, handles });
  await tick({ watch: W(), repo: "o/r", io, state, handles });
  assert.deepEqual(state.verified, [1]);
});

test("verify: pending merge-commit CI waits, holds the drain, then fails after 60 minutes", async () => {
  const r = await settleOne({ checks: { bb1: [["test", "in_progress"]] } }, { ticks: 2, gap: 30 * 60000 });
  assert.deepEqual(r.state.pendingVerify, [1]);
  assert.notEqual(r.state.phase, "done"); // max_issues 1 reached, but the merge is mid-verification
  assert.equal(r.posted.length, 0);
  const s = r.state;
  await tick({ watch: W({ max_issues: "1" }), repo: "o/r", io: r.io, state: s, handles: new Map() });
  assert.deepEqual(s.unverified, [1]);
  assert.match(r.io.calls.filter((a) => a[1] === "comment").at(-1).at(-1), /staging CI pending: test[\s\S]*still unverified after 60 min/);
  await tick({ watch: W({ max_issues: "1" }), repo: "o/r", io: r.io, state: s, handles: new Map() });
  assert.equal(s.phase, "done");
});

test("verify: an issue closed with no merged lane PR is closed-unmerged, never verified or escalated", async () => {
  const r = await settleOne({ prs: { 1: [] } });
  assert.deepEqual(r.state.closed, [1]);
  assert.deepEqual(r.state.verified, []);
  assert.deepEqual(r.state.merged, []);
  assert.equal(r.reopened || r.escalated, false);
  assert.equal(r.posted.length, 0);
});

test("verify: failed verify swaps workflow:merged for workflow:merged-unverified", async () => {
  const block = { ...REVIEW_PASS, body: "<!-- FORGE:REVIEW -->\n**Verdict:** NONCONFORMING" };
  const r = await settleOne({ comments: { 1: [REVIEW_PASS, block] } });
  const at = (f) => r.io.calls.findIndex(f);
  const human = at((a) => a[1] === "edit" && a[a.indexOf("--add-label") + 1] === "needs-human");
  const create = at((a) => a[0] === "label" && a[1] === "create" && a[2] === "workflow:merged-unverified" && a.includes("--force"));
  const swap = at((a) => a[1] === "edit" && a[a.indexOf("--add-label") + 1] === "workflow:merged-unverified");
  assert.ok(human >= 0 && create > human && swap > create, "needs-human edit, then label create, then swap edit");
  assert.equal(r.io.calls[swap][r.io.calls[swap].indexOf("--remove-label") + 1], "workflow:merged");
  assert.ok(at((a) => a[1] === "reopen") > swap);
});

test("verify: a missing workflow:merged-unverified label still reopens and flags needs-human (#5484)", async () => {
  const block = { ...REVIEW_PASS, body: "<!-- FORGE:REVIEW -->\n**Verdict:** NONCONFORMING" };
  const dir = tmp();
  const missing = (a) => (a[1] === "edit" && a.some((x) => String(x).includes("workflow:merged-unverified"))) || (a[0] === "label" && a[1] === "create");
  const io = fakeIo(dir, [iss(1)], { exit: (n) => (io.closed.add(n), 0), comments: { 1: [block] }, failGh: missing });
  const state = { claimed: [], inflight: [], merged: [], verified: [], failed: [], folded: [], retries: {}, lanes: {}, phase: "running" };
  const handles = new Map(), watch = W({ max_issues: "1" });
  await tick({ watch, repo: "o/r", io, state, handles });
  await tick({ watch, repo: "o/r", io, state, handles }); // on base this rejects: the combined edit names the missing label
  const n = (f) => io.calls.filter(f).length;
  assert.equal(n((a) => a[1] === "edit" && a[a.indexOf("--add-label") + 1] === "needs-human"), 1);
  assert.equal(n((a) => a[1] === "reopen"), 1);
  assert.deepEqual(state.unverified, [1]);
  assert.deepEqual(state.pendingVerify, []);
  assert.deepEqual(state.escalation ?? {}, {});
});

for (const [what, bad] of [["label", (a) => a[1] === "edit" && a.some((x) => String(x).startsWith("needs-human"))], ["comment", (a) => a[1] === "comment"]]) {
  test(`verify: a failed ${what} call leaves the issue closed and the next tick completes the escalation`, async () => {
    const block = { ...REVIEW_PASS, body: "<!-- FORGE:REVIEW -->\n**Verdict:** NONCONFORMING" };
    let failing = true;
    const dir = tmp();
    const io = fakeIo(dir, [iss(1)], { exit: (n) => (io.closed.add(n), 0), comments: { 1: [block] }, failGh: (a) => failing && bad(a) });
    const state = { claimed: [], inflight: [], merged: [], verified: [], failed: [], folded: [], retries: {}, lanes: {}, phase: "running" };
    const handles = new Map(), watch = W({ max_issues: "1" });
    await tick({ watch, repo: "o/r", io, state, handles });
    await assert.rejects(tick({ watch, repo: "o/r", io, state, handles }), /gh transient/);
    assert.equal(io.calls.some((a) => a[1] === "reopen"), false); // not reopened while evidence is missing
    assert.deepEqual(state.unverified ?? [], []);
    assert.deepEqual(state.pendingVerify, [1]);
    failing = false;
    await tick({ watch, repo: "o/r", io, state, handles });
    const n = (f) => io.calls.filter(f).length;
    assert.equal(n((a) => a[1] === "comment"), what === "comment" ? 2 : 1); // the failed attempt is recorded too
    assert.equal(n((a) => a[1] === "edit" && a.some((x) => String(x).startsWith("needs-human"))), what === "label" ? 2 : 1);
    assert.equal(n((a) => a[1] === "reopen"), 1);
    assert.deepEqual(state.unverified, [1]);
    assert.deepEqual(state.pendingVerify, []);
  });
}

test("#4793 sweep_needs_human and max_launches are watch keys; max_launches caps the claims of a tick", async () => {
  assert.equal(W({ sweep_needs_human: true, max_launches: 1 }).max_launches, 1);
  assert.throws(() => W({ max_launches: "x" }), /max_launches/);
  const env = tmp();
  const io = fakeIo(env, [iss(1), iss(2), iss(3)]);
  const w = W({ max_launches: 2 });
  const state = await runWatch({ watch: w, repo: "o/r", io, dir: env, branches: {}, defaults: [], once: true, cwd: tmp() });
  assert.equal(state.claimed.length, 2);
  assert.equal(io.launched.length, 2);
});

test("#4793 formatStatus lists decided / evidence-gathered / folded / external-kept from the stage rows", () => {
  const w = W();
  const s = { name: "w", repo: "o/r", phase: "running", claimed: [], inflight: [], merged: [], verified: [], failed: [],
    decisions: { rows: [{ action: "decided" }, { action: "evidence-needed" }, { action: "post-deploy-only" }, { action: "external", kept: true }, { action: "external", kept: true }] } };
  assert.match(formatStatus(s, w, 0), /needs-human decisions: decided 1  evidence-gathered 1  folded 1  external-kept 2/);
});

// ── #5088: opt-in trust for the repo's own ForgeDock App, claim dry-run, named 401/403 ──────────────────────────────
const appIss = (n, login = "rapiercraft-forgedock[bot]", o = {}) => iss(n, { title: `fix: app ${n}`, authorAssociation: "NONE", author: { login }, ...o });

test("#5088 trust_app / trust_app_labels are validated watch keys, default off", () => {
  assert.equal(W().trust_app, false);
  assert.deepEqual(W().trust_app_labels, []);
  assert.equal(W({ trust_app: "true" }).trust_app, true);
  assert.equal(W({ trust_app: "false" }).trust_app, false);
  assert.deepEqual(W({ trust_app: true, trust_app_labels: ["operator"] }).trust_app_labels, ["operator"]);
  assert.throws(() => W({ trust_app: "yes" }), /trust_app must be true or false/);
  assert.throws(() => W({ trust_app_labels: ["operator"] }), /trust_app_labels needs trust_app: true/);
  assert.deepEqual(parseWatches("issue_watch:\n  watches:\n    a:\n      trust_app: true\n      trust_app_labels: [operator, intake]\n").a, { trust_app: "true", trust_app_labels: ["operator", "intake"] });
});

test("#6338 trust_authors opts a listed bot in (github-actions); default and other bots stay out", () => {
  const gha = (n, o = {}) => appIss(n, "github-actions[bot]", o);
  assert.deepEqual(W().trust_authors, []);
  assert.equal(classifyIssue(gha(1), W()), null, "default: skipped");
  const on = W({ trust_authors: ["github-actions[bot]"] });
  assert.deepEqual(on.trust_authors, ["github-actions"]);
  assert.equal(classifyIssue(gha(2), on), "claim");
  assert.equal(classifyIssue(appIss(3, "app/github-actions"), on), "claim");
  for (const l of ["dependabot[bot]", "github-actions-evil", "forge[bot]"]) assert.equal(classifyIssue(appIss(4, l), on), null, l);
  assert.equal(classifyIssue(iss(5, { authorAssociation: "NONE", author: { login: "github-actions" } }), on), null, "a human with the same login is not a bot");
  const narrow = W({ trust_authors: "github-actions", trust_app_labels: ["p1"], trust_app: true });
  assert.equal(classifyIssue(gha(6), narrow), null);
  assert.equal(classifyIssue(gha(6, { labels: lbl("p1") }), narrow), "claim");
  assert.equal(classifyIssue(gha(7, { title: "follow-up: x", body: "" }), on), null, "follow-up rules still govern");
});

test("#5088 trust_app claims the repo's own App issues only; other bots and NONE humans stay out", () => {
  const on = W({ trust_app: true });
  // Release review #5123 (AUTH-1): the bare slug counts only with a bot signal; a human who registers the slug is never the App.
  assert.ok(isOwnApp(appIss(1, "rapiercraft-forgedock", { author: { login: "rapiercraft-forgedock", is_bot: true } })));
  assert.ok(!isOwnApp(appIss(1, "rapiercraft-forgedock", { author: { login: "rapiercraft-forgedock", is_bot: false } })), "human with the slug as login");
  assert.equal(classifyIssue(appIss(1, "rapiercraft-forgedock", { author: { login: "rapiercraft-forgedock", is_bot: false } }), on), null, "human slug never claimed");
  for (const l of ["rapiercraft-forgedock[bot]", "app/rapiercraft-forgedock"]) {
    assert.ok(isOwnApp(appIss(1, l)), l);
    assert.equal(classifyIssue(appIss(1, l), on), "claim", l);
  }
  for (const l of ["forge[bot]", "dependabot[bot]", "rapiercraft-forgedock-evil"]) assert.equal(classifyIssue(appIss(2, l), on), null, l);
  assert.ok(!isOwnApp(appIss(2, "rapiercraft-forgedock-evil")));
  assert.equal(classifyIssue(iss(3, { authorAssociation: "NONE", author: { login: "mallory" } }), on), null);
  assert.equal(classifyIssue(iss(4), on), "claim"); // trusted humans unchanged
  const narrow = W({ trust_app: true, trust_app_labels: ["operator"] });
  assert.equal(classifyIssue(appIss(5), narrow), null);
  assert.equal(classifyIssue(appIss(5, undefined, { labels: lbl("operator") }), narrow), "claim");
  // App follow-ups stay governed by include_followups (post-deploy-only folds, never claims)
  const defer = "- [ ] `R1: x` — defer: separate work\n", pd = "- [ ] `R2: y` — post-deploy: check later\n";
  const fu = (body) => appIss(6, undefined, { title: "follow-up: 1 deferred item(s)", body });
  const onFu = W({ trust_app: true, include_followups: "defer-only", postdeploy_rollup: "50" });
  assert.equal(classifyIssue(fu(defer), onFu), "claim");
  assert.equal(classifyIssue(fu(pd), onFu), "fold");
  assert.equal(classifyIssue(fu("no items"), onFu), null);
  assert.equal(classifyIssue(fu(pd), W({ trust_app: true })), null);
});

test("#5088 regression: without trust_app an App-authored issue is not claimed", async () => {
  for (const l of ["rapiercraft-forgedock[bot]", "app/rapiercraft-forgedock", "rapiercraft-forgedock"]) assert.equal(classifyIssue(appIss(1, l), W()), null, l);
  const io = fakeIo(tmp(), [appIss(1), iss(2)]);
  const s = await tick({ watch: W(), repo: "o/r", io, state: { phase: "running", claimed: [], inflight: [], merged: [], verified: [], failed: [], folded: [], retries: {}, lanes: {}, batch: null } });
  assert.deepEqual(s.claimed, [2]);
});

test("#5088 tick with trust_app claims and launches the App issue, not a NONE human or another bot", async () => {
  const io = fakeIo(tmp(), [appIss(1), appIss(2, "forge[bot]"), iss(3, { authorAssociation: "NONE", author: { login: "mallory" } }), iss(4)]);
  const s = await tick({ watch: W({ trust_app: true }), repo: "o/r", io, state: { phase: "running", claimed: [], inflight: [], merged: [], verified: [], failed: [], folded: [], retries: {}, lanes: {}, batch: null } });
  assert.deepEqual(s.claimed, [1, 4]);
  assert.deepEqual(io.launched.map(([n]) => n), [1, 4]);
});

test("#5088 selectorMiss names the failing selector", () => {
  assert.equal(selectorMiss(iss(1, { labels: lbl("epic") }), W({ exclude_labels: ["epic"] })), "excluded label epic");
  assert.equal(selectorMiss(iss(1), W({ labels: ["ready"] })), "missing label ready");
  assert.equal(selectorMiss(iss(1), W()), null);
});

for (const mode of ["per-issue", "batch"]) {
  test(`#5088 --dry-run (${mode}) lists would-claim and skipped issues with reasons and writes nothing`, async () => {
    const dir = tmp(), cwd = tmp();
    writeFileSync(join(cwd, "forge.yaml"), `branches:\n  default: main\nissue_watch:\n  watches:\n    intake:\n      mode: ${mode}\n      trust_app: true\n      exclude_labels: [epic]\n`);
    const io = fakeIo(dir, [appIss(1), iss(2, { labels: lbl("epic") }), iss(3, { authorAssociation: "NONE", author: { login: "mallory" } }), iss(4), appIss(5, "dependabot[bot]")]);
    io.gh = ((orig) => async (a) => (a[0] === "repo" ? (a.includes("nameWithOwner") ? JSON.stringify({ nameWithOwner: "o/r" }) : "main") : orig(a)))(io.gh);
    const rdir = repoDir("o/r", io.env);
    mkdirSync(rdir, { recursive: true });
    writeFileSync(join(rdir, "claims.json"), JSON.stringify({ 4: "other" }) + "\n");
    const out = [];
    const r = await issueWatchFromCli(["run", "--name", "intake", "--dry-run"], { cwd, env: io.env, io, print: (l) => out.push(l) });
    const t = out.join("\n");
    assert.match(t, /would claim #1 -> staging: ForgeDock App author \(trust_app\)/);
    assert.match(t, /skip #2: (excluded|skip) label epic/);
    assert.match(t, /skip #3: untrusted author mallory \(NONE\)/);
    assert.match(t, /skip #4: already claimed by watch other/);
    assert.match(t, /skip #5: bot author dependabot\[bot\]/);
    assert.deepEqual(r.dryRun.claim, [{ number: 1, lane: "staging", reason: "ForgeDock App author (trust_app)" }]);
    assert.ok(Array.isArray(r.dryRun.rows));
    assert.deepEqual(JSON.parse(readFileSync(join(rdir, "claims.json"), "utf8")), { 4: "other" });
    assert.ok(!existsSync(join(watchDir("o/r", "intake", io.env), "status.json")));
    assert.deepEqual(io.launched, []);
    assert.deepEqual(io.batchOps, []);
  });
}

test("#5088 planClaims: own registry claim stays claimable, room caps the rest as over capacity", async () => {
  const io = fakeIo(tmp(), [iss(1), iss(2), iss(3)]);
  const rdir = repoDir("o/r", io.env);
  mkdirSync(rdir, { recursive: true });
  writeFileSync(join(rdir, "claims.json"), JSON.stringify({ 1: "w" }) + "\n");
  const p = await planClaims({ watch: W(), repo: "o/r", io, state: { claimed: [3], inflight: [] }, room: 1 });
  assert.deepEqual(p.claim.map((c) => c.number), [1]);
  assert.deepEqual(p.skip, [{ number: 3, reason: "already claimed by this watch" }, { number: 2, reason: "over capacity (room 1)" }]);
});

test("#5088 ghRunner names the failing call; 401/403 also warn with the effect on the pass", () => {
  const assocArgs = ["api", "repos/o/r/issues?state=open&per_page=100", "--paginate", "--jq", ".[]"];
  assert.match(ghFailureEffect(assocArgs), /every author untrusted/);
  assert.match(ghFailureEffect(["api", "user", "--jq", ".login"]), /^no effect/);
  assert.match(ghFailureEffect(["api", "app", "--jq", ".slug"]), /^no effect/);
  assert.match(ghFailureEffect(["api", "repos/o/r/branches/staging/protection/required_status_checks"]), /required checks unknown/);
  assert.match(ghFailureEffect(["issue", "list", "-R", "o/r"]), /raised to its caller/);
  const warned = [];
  const fail = (stderr) => () => { throw Object.assign(new Error("Command failed"), { status: 1, stderr }); };
  const gh403 = ghRunner(fail("gh: Resource not accessible by integration (HTTP 403)\n"), (l) => warned.push(l));
  assert.throws(() => gh403(assocArgs), (e) => /gh api repos\/o\/r\/issues\?state=open&per_page=100 --paginate failed: gh: Resource not accessible by integration \(HTTP 403\)/.test(e.message) && e.status === 1);
  assert.equal(warned.length, 1);
  assert.match(warned[0], /gh api repos\/o\/r\/issues\?state=open.* -> HTTP 403: .*effect: pass degraded: .*every author untrusted/);
  const gh401 = ghRunner(fail("gh: A JSON web token could not be decoded (HTTP 401)"), (l) => warned.push(l));
  assert.throws(() => gh401(["api", "app", "--jq", ".slug"]), /gh api app --jq failed/);
  assert.match(warned[1], /gh api app --jq -> HTTP 401: .*effect: no effect/);
  const gh500 = ghRunner(fail("gh: Server Error (HTTP 500)"), (l) => warned.push(l));
  assert.throws(() => gh500(["issue", "list"]), /gh issue list failed: gh: Server Error/);
  assert.equal(warned.length, 2);
  let seen;
  assert.equal(ghRunner((cmd, args, opts) => { seen = { cmd, args, opts }; return "out"; })(["repo", "view"]), "out");
  assert.equal(seen.cmd, "gh");
  assert.deepEqual(seen.opts.stdio, ["ignore", "pipe", "pipe"]);
});

test("#5469 planClaims: an open closing PR from a foreign branch is adopted; the pipeline's own PR is still skipped", async () => {
  const io = fakeIo(tmp(), [iss(3), iss(4)]);
  io.openPrs = [{ number: 50, headRefName: "hand/fix-3", closingIssuesReferences: [{ number: 3 }] }, { number: 51, headRefName: "feat/issue-4-lean", closingIssuesReferences: [{ number: 4 }] }];
  const p = await planClaims({ watch: W(), repo: "o/r", io, state: { claimed: [], inflight: [] }, room: 5 });
  assert.deepEqual(p.claim.map((c) => [c.number, c.adopt === true]), [[3, true]]);
  assert.deepEqual(p.skip, [{ number: 4, reason: "open closing PR #51" }]);
  assert.deepEqual([...p.adopt], [3]);
});

test("#5469 tick: an adopted issue is launched with the adopt option", async () => {
  const io = fakeIo(tmp(), [iss(3)]);
  io.openPrs = [{ number: 50, headRefName: "hand/fix-3", closingIssuesReferences: [{ number: 3 }] }];
  const opts = [];
  io.launch = (n, lane, o) => { opts.push([n, o]); return { poll: () => null }; };
  const state = { claimed: [], inflight: [], lanes: {}, retries: {}, phase: "running" };
  await tick({ watch: W({ max_inflight: 2 }), repo: "o/r", io, state, dir: io.env.FORGEDOCK_WATCH_DIR, handles: new Map() });
  assert.deepEqual(opts, [[3, { adopt: true }]]);
});

const TLS = Object.assign(new Error("gh failed"), { status: 1, stderr: 'Post "https://api.github.com/graphql": net/http: TLS handshake timeout\n' });

test("#5465 fault injection: ghRunner retries a transient TLS timeout with backoff, never a 4xx", () => {
  const naps = []; let calls = 0;
  const gh = ghRunner(() => { if (calls++ < 2) throw TLS; return "ok"; }, () => {}, { sleep: (ms) => naps.push(ms), delayMs: 10 });
  assert.equal(gh(["issue", "view", "1"]), "ok");
  assert.deepEqual(naps, [10, 20]);
  let n = 0;
  const hard = ghRunner(() => { n++; throw Object.assign(new Error("x"), { stderr: "gh: Not Found (HTTP 404)" }); }, () => {}, { sleep: () => {} });
  assert.throws(() => hard(["issue", "view", "1"]), /failed: gh: Not Found/);
  assert.equal(n, 1);
  let m = 0;
  assert.throws(() => ghRunner(() => { m++; throw TLS; }, () => {}, { sleep: () => {}, retries: 2 })(["api", "x"]), /TLS handshake timeout/);
  assert.equal(m, 3);
  for (const t of ["HTTP 502", "HTTP 429", "read: ECONNRESET", "You have exceeded a secondary rate limit"]) assert.ok(isTransientGhError(t), t);
  assert.ok(!isTransientGhError("HTTP 403: Resource not accessible"));
});

test("#5465 fault injection: a TLS timeout on one gh call keeps the watch up and the next tick claims", async () => {
  const dir = tmp(), watch = validateWatch("w", { until: "2026-10-30T00:10:00Z" }), io = fakeIo(dir, [iss(1)]);
  let fail = true; const gh = io.gh;
  io.gh = async (a) => { if (fail) { fail = false; throw TLS; } return gh(a); };
  io.sleep = async () => { io.tickClock(300000); };
  const errs = console.error; console.error = () => {};
  let state; try { state = await runWatch({ watch, repo: "o/r", io, dir, intervalMs: 300000 }); } finally { console.error = errs; }
  assert.deepEqual(state.claimed, [1]);
  assert.notEqual(state.phase, "exited");
});

test("#5465 a crash or a single pass leaves phase exited with the reason, never running", async () => {
  const dir = tmp(), io = fakeIo(dir, []);
  io.sleep = async () => { throw new Error("disk gone"); };
  const errs = console.error; console.error = () => {};
  try { await assert.rejects(runWatch({ watch: W({}), repo: "o/r", io, dir, intervalMs: 1 }), /disk gone/); } finally { console.error = errs; }
  const s = JSON.parse(readFileSync(join(dir, "status.json"), "utf8"));
  assert.equal(s.phase, "exited"); assert.match(s.exitReason, /crashed: disk gone/);
  const text = formatStatus(s, W({}), io.now());
  assert.match(text, /\[exited,/); assert.match(text, /state: exited \(crashed: disk gone\)/);
});

const batchState = (o = {}) => ({ claimed: [1, 2, 3, 4], inflight: [1, 2, 3, 4], merged: [], verified: [], failed: [], folded: [], retries: {}, lanes: { 1: "staging", 2: "staging", 3: "staging", 4: "staging" }, phase: "running", batch: "b1", ...o });
const parkedRow = (code) => ({ outcome: "needs-human", code });

test("inflight drops issues whose batch result is final and parked lanes get remediation", async () => {
  const io = fakeIo(tmp(), []);
  io.results = { b1: { 1: parkedRow("conformance.e2e_unverified"), 2: parkedRow("conformance.unimplemented"), 3: parkedRow("maintenance.hotspot_growth"), 4: { outcome: "needs-human" } } };
  const state = batchState();
  await tick({ watch: W({ mode: "batch" }), repo: "o/r", io, state });
  assert.deepEqual(state.inflight, []); // the batch has not reported, yet every result is final
  assert.deepEqual(io.remediated.map((r) => r[0]), [1, 2, 3]);
  assert.deepEqual(io.remediated[0], [1, "staging", "conformance.e2e_unverified"]);
  assert.equal(state.outcomes[4].kind, "needs-human"); // no terminal code: not a mechanical park
  const t = formatStatus(state, W({ mode: "batch" }), io.now());
  assert.match(t, /parked 3/); assert.match(t, /needs-human 1/);
});

test("a failed remediation lane makes the parked issue needs-human with the reason; budget caps lanes", async () => {
  const io = fakeIo(tmp(), []);
  io.results = { b1: { 1: parkedRow("ci.red"), 2: parkedRow("ci.red") } };
  io.remediateExit = 1;
  const state = batchState({ claimed: [1, 2], inflight: [1, 2] });
  await tick({ watch: W({ mode: "batch", max_remediations: "1" }), repo: "o/r", io, state });
  assert.equal(io.remediated.length, 1);
  assert.equal(state.outcomes[1].kind, "needs-human");
  assert.match(state.outcomes[1].reason, /exited 1/);
  assert.ok(io.calls.some((a) => a[1] === "edit" && a.includes("needs-human")));
});

test("a needs-human issue a person cleared with a new comment is re-claimed; stuck lists old claims", async () => {
  const io = fakeIo(tmp(), []);
  io.results = { b1: { 1: { outcome: "needs-human" } } };
  const state = batchState({ claimed: [1], inflight: [1], started: io.now() - 30 * 3600_000 });
  const w = W({ mode: "batch" });
  await tick({ watch: w, repo: "o/r", io, state });
  assert.match(require_stuck(state, io.now()), /#1 claimed 30h ago.*needs-human/);
  const at = state.outcomes[1].at;
  io.gh = ((orig) => async (a) => (a[1] === "view" && a.includes("state,labels,comments") ? JSON.stringify({ state: "OPEN", labels: [], comments: [{ authorAssociation: "OWNER", body: "fixed the cause", createdAt: new Date(at + 1000).toISOString() }] }) : orig(a)))(io.gh);
  await tick({ watch: w, repo: "o/r", io, state });
  assert.ok(!state.outcomes?.[1]); // released, then re-selected is up to planClaims
});

// #5529: real tick/reconcile/redrive over a real batch state.json (openBatch) and the real claims.json registry; the
// orchestrate --requeue spawn and gh are the external seams (calls recorded); claude is resolved on a real temp PATH
const stageClaude = (d) => { mkdirSync(d, { recursive: true }); writeFileSync(join(d, "claude"), "#!/bin/sh\n"); chmodSync(join(d, "claude"), 0o755); return d; };

test("#5529 a missing-executable engine-error is requeued once claude resolves, not before; other stranded claims are re-driven within budget", async () => {
  const dir = tmp(), root = tmp(), noClaude = tmp(), bin = join(tmp(), "bin");
  const b = openBatch(root, "b1");
  mkdirSync(b.dir, { recursive: true });
  b.store.save({ order: [1, 2], results: { 1: { outcome: "engine-error", detail: "claude CLI exited with status 1. Output: Failed to find executable claude: No such file or directory" }, 2: { outcome: "engine-error", detail: "lane pid 9 exited without a result" } } });
  const io = fakeIo(dir, []), requeued = [];
  io.env.PATH = noClaude;
  io.batch.results = (id) => openBatch(root, id).store.load()?.results ?? null;
  io.batch.requeue = (id, n) => { requeued.push(n); const st = b.store.load(); delete st.results[n]; b.store.save(st); return true; }; // what orchestrate --requeue does to the row
  for (const n of [1, 2]) assert.equal(claimIssue(repoDir("o/r", io.env), n, "w"), true);
  const state = batchState({ claimed: [1, 2], inflight: [1, 2], lanes: { 1: "staging", 2: "staging" } });
  const watch = W({ mode: "batch" });
  await tick({ watch, repo: "o/r", io, state });
  assert.deepEqual(requeued, [2], "claude still missing: only the generic stranded claim is re-driven");
  assert.match(formatStatus(state, watch, io.now()), /stranded 1/);
  await tick({ watch, repo: "o/r", io, state });
  assert.deepEqual(requeued, [2], "still not resolvable: no requeue");
  io.env.PATH = `${noClaude}:${stageClaude(bin)}`;
  await tick({ watch, repo: "o/r", io, state });
  assert.deepEqual(requeued, [2, 1]);
  assert.ok(state.inflight.includes(1) && !state.failed.includes(1));
  assert.match(formatStatus(state, watch, io.now()), /stranded 0.*re-driven 2/);
  assert.equal(claimIssue(repoDir("o/r", io.env), 1, "other"), false, "the claim stays with this watch while it is requeued");
  // budget: issue 2 keeps failing; it is requeued at most twice in total
  for (let i = 0; i < 3; i++) { const st = b.store.load(); st.results[2] = { outcome: "engine-error", detail: "boom" }; b.store.save(st); await tick({ watch, repo: "o/r", io, state }); }
  assert.equal(requeued.filter((n) => n === 2).length, 2);
  assert.match(formatStatus(state, watch, io.now()), /stranded 1/);
});

test("#5529 the running watcher records whether it resolves claude and status warns when it cannot", async () => {
  const dir = tmp(), bin = join(tmp(), "bin"), watch = W({ mode: "batch" });
  const io = fakeIo(dir, []);
  io.env.PATH = tmp();
  const wd = watchDir("o/r", "w", io.env);
  let state = await runWatch({ watch, repo: "o/r", io, dir: wd, once: true });
  assert.equal(state.claude, null);
  assert.equal(JSON.parse(readFileSync(join(wd, "status.json"), "utf8")).claude, null);
  assert.match(formatStatus(state, watch, io.now()), /WARNING: this watcher cannot resolve claude/);
  io.env.PATH = stageClaude(bin);
  state = await runWatch({ watch, repo: "o/r", io, dir: wd, once: true });
  assert.equal(state.claude, join(bin, "claude"));
  assert.doesNotMatch(formatStatus(state, watch, io.now()), /cannot resolve claude/);
});

test("mode: triage parses, with triage.max_per_hour (flat or nested); other modes are unchanged", () => {
  const w = validateWatch("t", { mode: "triage", "triage.max_per_hour": "4", trust_app: true });
  assert.equal(w.mode, "triage"); assert.equal(w.triage_max_per_hour, 4); assert.equal(w.release_pause, true);
  assert.equal(validateWatch("t", { mode: "triage", triage: { max_per_hour: 2 } }).triage_max_per_hour, 2);
  assert.equal(loadWatches("issue_watch:\n  watches:\n    t:\n      mode: triage\n      triage.max_per_hour: 3\n").t.triage_max_per_hour, 3);
  assert.throws(() => validateWatch("t", { mode: "triage", "triage.max_per_hour": 0 }), /positive integer/);
  assert.throws(() => validateWatch("t", { "triage.max_per_hour": 2 }), /needs mode: triage/);
  assert.throws(() => validateWatch("t", { mode: "nope" }), /per-issue, batch, release or triage/);
  assert.equal(validateWatch("t", {}).mode, "per-issue"); assert.equal(validateWatch("t", {}).release_pause, false);
});

test("#6302 engine-filed env issues are never claimed, with trust_app and without skip labels", () => {
  const base = { number: 7, state: "OPEN", labels: [], author: { login: "app/forgedock", is_bot: true }, authorAssociation: "NONE" };
  const w = W({ trust_app: true });
  assert.equal(w.skip_labels.length, 0);
  assert.match(parityMiss({ ...base, title: "fix(env): env.capability_remote (sops)", body: "x" }, w), /engine-filed/);
  assert.match(parityMiss({ ...base, title: "something", body: "<!-- FORGE:ENVSIG abc -->" }, w), /engine-filed/);
  assert.equal(parityMiss({ ...base, title: "fix(env): not an env code", body: "plain" }, w), null);
});

test("verify: a failed verification of an awaiting-promotion issue waits: no needs-human, no reopen (#6336)", async () => {
  const dir = tmp();
  const io = fakeIo(dir, [iss(1)], { exit: (n) => (io.closed.add(n), 0), prs: { 1: [{ number: 1001, baseRefName: "release", headRefOid: "aa1", mergeCommit: { oid: "bb1" }, labels: [] }] } });
  io.labels = { 1: ["awaiting-promotion"] };
  io.git = async () => { throw Object.assign(new Error("exit 1"), { code: 1 }); }; // #6680: the merge commit is not on main
  io.gh = ((orig) => async (a) => (a[0] === "repo" && a[1] === "view" ? "main" : orig(a)))(io.gh);
  const state = { claimed: [], inflight: [], merged: [], verified: [], failed: [], folded: [], retries: {}, lanes: {}, phase: "running" };
  const handles = new Map(), watch = W({ max_issues: "1" });
  await tick({ watch, repo: "o/r", io, state, handles }); await tick({ watch, repo: "o/r", io, state, handles });
  assert.equal(io.calls.some((a) => a[1] === "reopen"), false);
  assert.equal(io.calls.some((a) => a[1] === "edit" && a.includes("needs-human")), false);
  assert.ok(io.calls.some((a) => a[1] === "comment" && /awaiting promotion/.test(a[a.indexOf("--body") + 1])));
});

test("verify: a bare awaiting-promotion label does not mask a review-degraded or red-check failure (#6365)", async () => {
  for (const [what, opts] of [
    ["review-degraded", { prs: { 1: [{ number: 1001, baseRefName: "staging", headRefOid: "aa1", mergeCommit: { oid: "bb1" }, labels: [{ name: "review-degraded" }] }] } }],
    ["red required check", { checks: { aa1: [["build", "completed", "failure"]], bb1: [["build", "completed", "success"]] }, req: ["build"] }],
    ["upstream base with a red check", { prs: { 1: [{ number: 1001, baseRefName: "release", headRefOid: "aa1", mergeCommit: { oid: "bb1" }, labels: [] }] }, checks: { aa1: [["build", "completed", "failure"]] }, req: ["build"] }],
  ]) {
    const dir = tmp();
    const io = fakeIo(dir, [iss(1)], { exit: (n) => (io.closed.add(n), 0), ...opts });
    io.labels = { 1: ["awaiting-promotion"] };
    if (opts.req) io.requiredChecks = async () => opts.req;
    const state = { claimed: [], inflight: [], merged: [], verified: [], failed: [], folded: [], retries: {}, lanes: {}, phase: "running" };
    const handles = new Map(), watch = W({ max_issues: "1" });
    await tick({ watch, repo: "o/r", io, state, handles }); await tick({ watch, repo: "o/r", io, state, handles });
    assert.ok(io.calls.some((a) => a[1] === "reopen"), `${what}: reopened`);
    assert.ok(io.calls.some((a) => a[1] === "edit" && a.includes("needs-human")), `${what}: needs-human`);
    assert.deepEqual(state.unverified, [1], what);
  }
});

test("verify: a green upstream-merged PR with the label waits and is re-verified each tick, not settled (#6365)", async () => {
  const dir = tmp();
  const io = fakeIo(dir, [iss(1)], { exit: (n) => (io.closed.add(n), 0), prs: { 1: [{ number: 1001, baseRefName: "release", headRefOid: "aa1", mergeCommit: { oid: "bb1" }, labels: [] }] } });
  io.labels = { 1: ["awaiting-promotion"] };
  io.git = async () => { throw Object.assign(new Error("exit 1"), { code: 1 }); }; // #6680: the merge commit is not on main
  io.gh = ((orig) => async (a) => (a[0] === "repo" && a[1] === "view" ? "main" : orig(a)))(io.gh);
  const state = { claimed: [], inflight: [], merged: [], verified: [], failed: [], folded: [], retries: {}, lanes: {}, phase: "running" };
  const handles = new Map(), watch = W({ max_issues: "1" });
  await tick({ watch, repo: "o/r", io, state, handles }); await tick({ watch, repo: "o/r", io, state, handles }); await tick({ watch, repo: "o/r", io, state, handles });
  assert.deepEqual(state.pendingVerify, [1]);
  assert.equal(Object.keys(state.verifyFrom ?? {}).length, 0);
  assert.equal(io.calls.filter((a) => a[1] === "pr" || a[0] === "pr").filter((a) => a[1] === "list" && a.includes("merged")).length >= 2, true, "verified again on the next tick");
  assert.equal(io.calls.filter((a) => a[1] === "comment").length, 1, "comment once");
  assert.equal(io.calls.some((a) => a[1] === "reopen"), false);
});

test("verify: a required check red on the head and on the first parent is the base's: verified, not needs-human (#6336)", async () => {
  const dir = tmp();
  const io = fakeIo(dir, [iss(1)], { exit: (n) => (io.closed.add(n), 0), parents: { bb1: "ee1" }, checks: { aa1: [["build", "completed", "failure"]], bb1: [["build", "completed", "success"]], ee1: [["build", "completed", "failure"]] } });
  io.requiredChecks = async () => ["build"];
  const state = { claimed: [], inflight: [], merged: [], verified: [], failed: [], folded: [], retries: {}, lanes: {}, phase: "running" };
  const handles = new Map(), watch = W({ max_issues: "1" });
  await tick({ watch, repo: "o/r", io, state, handles }); await tick({ watch, repo: "o/r", io, state, handles });
  assert.deepEqual(state.verified, [1]);
  assert.equal(io.calls.some((a) => a[1] === "reopen"), false);
});

test("verify: merged on an upstream branch not yet on the lane (compare ahead) is a promotion wait: awaiting-promotion, no needs-human, no reopen (#6336)", async () => {
  const r = await settleOne({ prs: { 1: [{ number: 1001, baseRefName: "release", headRefOid: "aa1", mergeCommit: { oid: "bb1" }, labels: [] }] }, compare: "ahead" });
  assert.equal(r.reopened || r.escalated, false);
  assert.ok(r.io.calls.some((a) => a[1] === "edit" && a.includes("awaiting-promotion")));
  assert.match(r.posted[0], /awaiting promotion/);
  assert.deepEqual(r.state.unverified ?? [], []);
});

test("#6681: the tick strips a stale workflow:invalid from an issue reopened after the label", async () => {
  const io = fakeIo(tmp(), [iss(1)]), base = io.gh, edits = [];
  io.gh = async (a) => {
    if (a[0] === "api" && /state=open&labels=workflow/.test(a[1])) return JSON.stringify([{ number: 43104, labels: [{ name: "workflow:invalid" }, { name: "source:class-sync" }] }]);
    if (a[0] === "api" && /issues\/43104\/events/.test(a[1])) return "labeled\t2026-12-07T12:21:00.000Z\tworkflow:invalid\nreopened\t2026-12-08T01:40:00.000Z\t";
    if (a[0] === "issue" && a[1] === "edit" && a[2] === "43104") { edits.push(a.join(" ")); return ""; }
    return base(a);
  };
  const state = await tick({ watch: validateWatch("w", { mode: "batch" }), repo: "o/r", io, state: mkState() });
  assert.equal(edits.length, 1);
  assert.match(edits[0], /--remove-label workflow:invalid/);
  assert.deepEqual(state.repaired?.map((r) => r.issue), [43104]);
});
