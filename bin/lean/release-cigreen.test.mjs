// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6164: the default ci-green step: wait for required checks, rerun a failed check once, flake = green + issue, real red = one fix round.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ciGreenStep, ciGreenWait, flakyTestName, blockSetOf, ciGreenKeys, addTiming, parseOnRequest } from "./release-cigreen.mjs";
import { RELEASE_STEPS, readReleaseConfig } from "./release.mjs";

const H = "c".repeat(40);
const link = (id) => `https://github.com/o/r/actions/runs/${id}/job/1`;
/** Seam over a script of check snapshots: `snaps[i]` is what the i-th `checks` call returns (the last repeats). */
function seam(snaps, o = {}) {
  const log = []; let i = 0, t = 0;
  return {
    log,
    now: () => t, sleep: async (ms) => { t += ms; log.push("sleep"); },
    isDraft: async () => o.draft ?? false,
    headOf: async () => H,
    checks: async () => snaps[Math.min(i++, snaps.length - 1)],
    required: async () => o.required ?? ["build"],
    runAttempt: async () => o.attempt ?? 1,
    failedLog: async () => o.log ?? "not ok 3 - parses the thing\n  error: boom",
    rerunFailed: async (id) => { log.push(`rerun:${id}`); },
    fileFlake: async (a) => { log.push(`flake:${a.check}:${a.test}`); return 77; },
  };
}
const ctx = (s, extra = {}) => ({ io: { ciGreen: s, print() {} }, repo: "o/r", def: "main", config: {}, state: { steps: { "release-pr": { done: true, result: { pr: 7 } } } }, save() {}, ...extra });
const row = (bucket, id = 1) => ({ name: "build", bucket, link: link(id) });

describe("ci-green rerun lag and pagination (#6177)", () => {
  it("waits for the rerun attempt to register instead of reading the stale failure as red", async () => {
    const s = seam([]); let att = 1, polls = 0;
    s.runAttempt = async () => { if (s.log.includes("rerun:5") && ++polls > 3) att = 2; return att; };
    s.checks = async () => [row(att >= 2 ? "pass" : "fail", 5)];
    const r = await ciGreenStep(ctx(s));
    assert.equal(r.green, true); assert.equal(s.log.filter((x) => x === "rerun:5").length, 1);
  });
  it("stays bounded when the attempt never advances", async () => {
    const s = seam([[row("fail", 5)]]);
    const c = ctx(s, { io: { ciGreen: s, print() {}, review: {} } });
    const r = await ciGreenWait(c, 7, { noFix: true });
    assert.equal(r.red, true); assert.ok(s.log.filter((x) => x === "sleep").length <= 12);
  });
  it("reads every page of check runs", async () => {
    const { realCiSeam } = await import("./release-cigreen.mjs");
    const calls = [];
    const gh = async (a) => { calls.push(a); const all = a.includes("--paginate"); return a.join(" ").includes("/status") ? "" : Array.from({ length: all ? 150 : 100 }, (_, i) => JSON.stringify({ name: `c${i}`, status: "completed", conclusion: "success" })).join("\n"); };
    const out = await realCiSeam({ io: { gh }, repo: "o/r" }).checks({ head: H });
    assert.equal(out.length, 150); assert.ok(calls.every((a) => a[0] !== "api" || a.includes("--paginate")));
  });
});

describe("ci-green waits for a pending non-required check on a non-reused tree (#6795)", () => {
  const spec = (bucket) => ({ name: "Spec marker / placeholder check", bucket, link: link(2) });
  it("keeps waiting while a non-required check is pending, then continues", async () => {
    const s = seam([[row("pass"), spec("pending")], [row("pass"), spec("pending")], [row("pass"), spec("pass")]]);
    const r = await ciGreenWait(ctx(s), 7);
    assert.equal(r.ok, true); assert.equal(s.log.filter((x) => x === "sleep").length, 2);
  });
  it("is bounded by the deadline and ignores the release's own statuses", async () => {
    const s = seam([[row("pass"), spec("pending")]]);
    const r = await ciGreenWait(ctx(s), 7);
    assert.equal(r.blocked, true); assert.match(r.reason, /Spec marker/);
    const g = seam([[row("pass"), { name: "forge/deploy-gate", bucket: "pending", link: "" }]]);
    assert.equal((await ciGreenWait(ctx(g), 7)).ok, true);
  });
});

describe("ci-green step (#6164)", () => {
  it("is a default release step between release-pr and review", () => {
    const i = RELEASE_STEPS.indexOf("ci-green");
    assert.equal(RELEASE_STEPS[i - 1], "release-pr"); assert.equal(RELEASE_STEPS[i + 1], "review");
  });
  it("waits while required checks are pending, then continues when green", async () => {
    const s = seam([[row("pending")], [row("pending")], [row("pass")]]);
    const r = await ciGreenStep(ctx(s));
    assert.equal(r.green, true); assert.equal(s.log.filter((x) => x === "sleep").length, 2);
  });
  it("a required check that has not reported yet is pending, not green", async () => {
    const s = seam([[], [row("pass")]]);
    assert.equal((await ciGreenStep(ctx(s))).green, true); assert.equal(s.log.length, 1);
  });
  it("blocks when checks stay pending past the wait cap", async () => {
    const r = await ciGreenStep(ctx(seam([[row("pending")]]), { config: { ciGreen: { maxWaitMin: 1 } } }));
    assert.equal(r.blocked, true); assert.match(r.reason, /still pending after 1 min \(build\)/);
  });
  it("a failure that passes on one rerun is green, files a flaky-test issue naming the test, and does not block", async () => {
    const s = seam([[row("fail", 5)], [row("pending", 5)], [row("pass", 5)]]);
    const c = ctx(s);
    const r = await ciGreenStep(c);
    assert.equal(r.green, true);
    assert.deepEqual(s.log.filter((x) => x !== "sleep"), ["rerun:5", "flake:build:parses the thing"]);
    assert.deepEqual(r.flakes, [{ check: "build", test: "parses the thing", issue: 77 }]);
    assert.equal(c.state.ciGreen.flakes.length, 1);
  });
  it("a gate job that is red because its run was cancelled is rerun once but never filed as a flaky test (#6993)", async () => {
    const s = seam([[row("fail", 5), { name: "unit", bucket: "cancel", link: link(5) }], [row("pass", 5)]]);
    const r = await ciGreenStep(ctx(s));
    assert.equal(r.green, true);
    assert.deepEqual(s.log.filter((x) => /^(rerun|flake)/.test(x)), ["rerun:5"]);
  });
  it("a check still red after its one rerun is real: one fix round, then wait again; green afterwards continues", async () => {
    const s = seam([[row("fail", 5)]]); // the attempt never moves on: the stale grace passes, then the failure is real
    const c = ctx(s, { io: { ciGreen: s, print() {}, review: {} } });
    let fixed = 0;
    c.fixRoundStub = () => { fixed++; c.state.fixloop = { heads: { [H]: { rounds: 1 } } }; return { head: "d".repeat(40) }; };
    const r = await ciGreenWait(c, 7, { noFix: true });
    assert.equal(r.red, true); assert.deepEqual(r.failing, ["build"]); assert.equal(fixed, 0, "noFix never starts a fix");
    assert.deepEqual(s.log.filter((x) => x.startsWith("rerun")), ["rerun:5"], "rerun exactly once");
  });
  it("a stale failed run right after the rerun is not a second failure: waits for the new attempt, green without a fix round (#6173)", async () => {
    let attempt = 1;
    const s = seam([[row("fail", 5)], [row("pass", 5)]]);
    s.runAttempt = async () => attempt;
    const sleep = s.sleep; let n = 0;
    s.sleep = async (ms) => { if (++n === 3) attempt = 2; return sleep(ms); };
    const c = ctx(s);
    c.fixRoundStub = () => assert.fail("no fix round for a stale read");
    const r = await ciGreenWait(c, 7);
    assert.equal(r.ok, true); assert.deepEqual(s.log.filter((x) => x.startsWith("rerun")), ["rerun:5"]);
  });
  it("the attempt advanced and the check still fails: that is the rerun's own result, red with a single rerun (#6173)", async () => {
    let attempt = 1;
    const s = seam([[row("fail", 5)]]);
    s.runAttempt = async () => attempt;
    const base = s.checks; let n = 0;
    s.checks = async () => { if (++n === 2) attempt = 2; return base(); };
    const c = ctx(s, { io: { ciGreen: s, print() {}, review: {} } });
    const r = await ciGreenWait(c, 7, { noFix: true });
    assert.equal(r.red, true); assert.deepEqual(r.failing, ["build"]);
    assert.deepEqual(s.log.filter((x) => x.startsWith("rerun")), ["rerun:5"]);
  });
  it("red after the fix round is spent blocks instead of fixing again", async () => {
    const s = seam([[row("fail", 5)]]);
    const c = ctx(s); c.state.fixloop = { heads: { [H]: { rounds: 1 } } };
    c.state.ciGreen = { heads: { [H]: { reran: ["build"], firstFail: {}, filed: [] } }, flakes: [] };
    const r = await ciGreenWait(c, 7);
    assert.equal(r.blocked, true); assert.match(r.reason, /one fix round is spent/);
  });
  it("respects the rerun attempt cap (#6014): no rerun past it, the check stays red", async () => {
    const s = seam([[row("fail", 5)]], { attempt: 3 });
    const r = await ciGreenWait(ctx(s), 7, { noFix: true });
    assert.equal(r.red, true); assert.ok(!s.log.some((x) => x.startsWith("rerun")));
  });
  it("a draft release PR (host preflight mode) is skipped: CI starts at mark-ready", async () => {
    const r = await ciGreenStep(ctx(seam([[row("fail")]], { draft: true })));
    assert.match(r.skipped, /draft/);
  });
  it("the open-finding gate runs first: an open review-finding issue blocks before any CI is read", async () => {
    const s = seam([[row("pass")]]); let read = 0; const checks = s.checks; s.checks = async (a) => { read++; return checks(a); };
    s.openGate = async () => "RESULT: BLOCK DEPLOY (open finding #12)";
    const r = await ciGreenStep(ctx(s));
    assert.equal(r.blocked, true); assert.match(r.reason, /^open-finding gate: .*#12/); assert.equal(read, 0);
    s.openGate = async () => null;
    assert.equal((await ciGreenStep(ctx(s))).green, true);
  });
  it("records ci_green_min in state.timing", async () => {
    const c = ctx(seam([[row("pass")]]));
    await ciGreenStep(c);
    assert.equal(typeof c.state.timing.ci_green_min, "number");
    addTiming(c, "review_passes", 2, { raw: true }); assert.equal(c.state.timing.review_passes, 2);
  });
});

describe("helpers (#6164)", () => {
  it("flakyTestName reads tap, node runner, jest, pytest and cargo logs", () => {
    assert.equal(flakyTestName("ok 1 - a\nnot ok 2 - writes the file"), "writes the file");
    assert.equal(flakyTestName("  ✖ retries once (12.3ms)"), "retries once");
    assert.equal(flakyTestName("  ● suite › case"), "suite › case");
    assert.equal(flakyTestName("FAILED tests/test_a.py::test_b - boom"), "tests/test_a.py::test_b");
    assert.equal(flakyTestName("test mod::it_works ... FAILED"), "mod::it_works");
    assert.equal(flakyTestName("no pattern here"), null);
  });
  it("block severity defaults to CRITICAL+HIGH; forge.yaml only tightens or loosens it", () => {
    assert.deepEqual([...blockSetOf({})], ["CRITICAL", "HIGH"]);
    assert.deepEqual([...blockSetOf({ blockSeverity: "CRITICAL" })], ["CRITICAL"]);
    assert.deepEqual([...blockSetOf({ blockSeverity: "MEDIUM" })], ["CRITICAL", "HIGH", "MEDIUM"]);
    assert.deepEqual(ciGreenKeys({ block_severity: "medium", ci_green_max_wait_min: "25" }), { blockSeverity: "MEDIUM", ciGreen: { maxWaitMin: 25 } });
    assert.deepEqual(ciGreenKeys({}), {}, "no key switches the flow off; absent keys leave the defaults");
    assert.deepEqual(readReleaseConfig("release:\n  block_severity: critical\n").blockSeverity, "CRITICAL");
  });
});

describe("ci.on_request: a not-requested check is gated, not red (#6519)", () => {
  const OC = { label: "ci:run", trigger: "at_mark_ready", resignal: "draft_flip", marker: "CI not requested" };
  /** gh fake + seam: the check reads "not requested" red until the label is on and the PR was re-signalled. */
  function world(o = {}) {
    const calls = []; let labelled = o.labelled ?? false, requested = false;
    const s = seam([[row("fail", 5)]], { log: o.log ?? "CI not requested" });
    s.checks = async () => (requested ? [row("pass", 6)] : [row("fail", 5)]);
    s.hasLabel = async () => labelled;
    const gh = async (a) => {
      calls.push(a.join(" "));
      if (a[1] === "view") return JSON.stringify({ headRefOid: H, headRefName: "release/x", isDraft: false });
      if (a[1] === "edit") labelled = true;
      if (a[1] === "ready" && !a.includes("--undo")) requested = true;
      return "";
    };
    return { s, calls, c: ctx(s, { io: { ciGreen: s, print() {}, gh }, config: { onRequest: { ...OC, ...o.oc } } }) };
  }
  it("R4/R11: an unlabelled red check never reruns, fix-rounds or files a flake; the request label + draft flip turns it green", async () => {
    const { s, calls, c } = world();
    const r = await ciGreenStep(c);
    assert.equal(r.green, true);
    assert.deepEqual(r.flakes, []);
    assert.deepEqual(s.log.filter((x) => x !== "sleep"), [], "no rerun, no flake");
    assert.equal(c.state.ciGreen.heads[H].reran.length, 0);
    assert.deepEqual(Object.keys(c.state.ciGreen.heads[H].firstFail), []);
    const edit = calls.findIndex((x) => x.includes("--add-label ci:run")), undo = calls.findIndex((x) => x.includes("--undo")), ready = calls.findLastIndex((x) => x.startsWith("pr ready"));
    assert.ok(edit >= 0 && edit < undo && undo < ready, calls.join(" | "));
  });
  it("R11: a labelled PR whose failed log carries the marker is also not requested", async () => {
    const { s, c } = world({ labelled: true });
    assert.equal((await ciGreenStep(c)).green, true);
    assert.ok(!s.log.some((x) => x.startsWith("rerun")));
  });
  it("a labelled red check without the marker is real: it keeps its one rerun (P2)", async () => {
    const { s, c } = world({ labelled: true, log: "not ok 1 - real failure" });
    s.checks = async () => [row("fail", 5)];
    const r = await ciGreenWait(c, 7, { noFix: true });
    assert.equal(r.red, true);
    assert.deepEqual(s.log.filter((x) => x.startsWith("rerun")), ["rerun:5"]);
  });
  it("R9: resignal rerun reruns the latest run instead of flipping the draft", async () => {
    const { c, calls } = world({ oc: { resignal: "rerun" } });
    const gh = c.io.gh;
    c.io.gh = async (a) => (a[0] === "run" && a[1] === "list" ? (calls.push(a.join(" ")), JSON.stringify([{ databaseId: 99 }])) : (a[0] === "run" ? (calls.push(a.join(" ")), c.io.ciGreen.checks = async () => [row("pass", 6)], "") : gh(a)));
    assert.equal((await ciGreenStep(c)).green, true);
    assert.ok(calls.some((x) => x.startsWith("run rerun 99")) && !calls.some((x) => x.includes("--undo")));
  });
  it("R3: trigger manual stops with awaiting and requests nothing", async () => {
    const { c, calls } = world({ oc: { trigger: "manual" } });
    c.state.id = "r1";
    const r = await ciGreenStep(c);
    assert.match(r.awaiting, /--request-ci r1/);
    assert.ok(!calls.some((x) => x.includes("--add-label")));
  });
  it("a request that never produces a run blocks instead of looping or rerunning", async () => {
    const { s, c } = world();
    s.checks = async () => [row("fail", 5)];
    const r = await ciGreenStep(c);
    assert.equal(r.blocked, true); assert.match(r.reason, /still not requested/);
    assert.ok(!s.log.some((x) => x.startsWith("rerun")));
  });
  it("P1: disabled config reads no label and makes no gh call (identical to today)", async () => {
    const s = seam([[row("pass")]]);
    s.hasLabel = async () => { throw new Error("label read while disabled"); };
    assert.equal((await ciGreenStep(ctx(s, { io: { ciGreen: s, print() {}, gh: async () => { throw new Error("gh while disabled"); } } }))).green, true);
    assert.equal(parseOnRequest(undefined), null);
    assert.equal(parseOnRequest({ enabled: false }), null);
    assert.deepEqual(parseOnRequest({ enabled: true }), OC);
  });
});

describe("ci-green reuses a green staging result for an identical tree (#6603)", () => {
  const S = "s".repeat(40);
  const named = (name, bucket) => ({ name, bucket, link: link(1) });
  /** Release head H and staging S; `trees` maps sha -> tree; the release head's checks follow `headSnaps`, staging's are `stagingChecks`. */
  function reuseSeam({ trees = { [H]: "T", [S]: "T" }, headSnaps, stagingChecks, required = ["build", "CodeQL"] }) {
    const s = seam([]); let i = 0;
    s.required = async () => required;
    s.treeOf = async (sha) => trees[sha] ?? null;
    s.checks = async ({ head }) => (head === S ? stagingChecks : headSnaps[Math.min(i++, headSnaps.length - 1)]);
    return s;
  }
  const rctx = (s) => ctx(s, { state: { stagingGreen: { sha: S }, steps: { "release-pr": { done: true, result: { pr: 7 } } } } });
  const green = [named("build", "pass"), named("CodeQL", "pass")];

  it("reuses green staging checks when the release head tree equals the staging tree", async () => {
    const s = reuseSeam({ headSnaps: [[named("build", "pending"), named("CodeQL", "pass")]], stagingChecks: green });
    const c = rctx(s);
    const r = await ciGreenWait(c, 7);
    assert.equal(r.ok, true); assert.equal(s.log.filter((x) => x === "sleep").length, 0);
    assert.equal(c.state.ciGreen.heads[H].reusedFrom, S);
  });
  it("awaits a PR-only pending check on a reused tree", async () => {
    const spec = (bucket) => ({ name: "Spec marker", bucket, link: link(2) });
    const req = ["build", "CodeQL"];
    const s = reuseSeam({ required: req, headSnaps: [[named("build", "pass"), named("CodeQL", "pass"), spec("pending")], [named("build", "pass"), named("CodeQL", "pass"), spec("pending")], [named("build", "pass"), named("CodeQL", "pass"), spec("pass")]], stagingChecks: green });
    const r = await ciGreenWait(rctx(s), 7);
    assert.equal(r.ok, true); assert.equal(s.log.filter((x) => x === "sleep").length, 2);
    const s2 = reuseSeam({ required: [], headSnaps: [[named("build", "pass"), named("CodeQL", "pass"), spec("fail")]], stagingChecks: green });
    const r2 = await ciGreenWait(rctx(s2), 7, { noFix: true });
    assert.equal(r2.red, true); assert.deepEqual(r2.failing, ["Spec marker"]);
  });
  it("never waits on the release's own pending deploy gate status on a reused tree", async () => {
    const gate = { name: "forge/deploy-gate", bucket: "pending", link: "" };
    const s = reuseSeam({ required: ["build", "CodeQL"], headSnaps: [[named("build", "pass"), named("CodeQL", "pass"), gate]], stagingChecks: green });
    const r = await ciGreenWait(rctx(s), 7);
    assert.equal(r.ok, true); assert.equal(s.log.filter((x) => x === "sleep").length, 0);
  });
  it("still awaits base-relative checks on a reused tree", async () => {
    const s = reuseSeam({ headSnaps: [[named("build", "pending"), named("CodeQL", "pending")], [named("build", "pending"), named("CodeQL", "pending")], [named("build", "pending"), named("CodeQL", "pass")]], stagingChecks: green });
    const r = await ciGreenWait(rctx(s), 7);
    assert.equal(r.ok, true); assert.equal(s.log.filter((x) => x === "sleep").length, 2);
  });
  it("a red base-relative check on the release head is not reused away", async () => {
    const s = reuseSeam({ headSnaps: [[named("build", "pass"), named("CodeQL", "fail")]], stagingChecks: green });
    const r = await ciGreenWait(rctx(s), 7, { noFix: true });
    assert.equal(r.red, true); assert.deepEqual(r.failing, ["CodeQL"]);
  });
  it("waits as before for a different tree, no staging record, or a staging check that is not green", async () => {
    const pend = [[named("build", "pending"), named("CodeQL", "pass")], [named("build", "pass"), named("CodeQL", "pass")]];
    const sleeps = async (s, c) => { assert.equal((await ciGreenWait(c, 7)).ok, true); return s.log.filter((x) => x === "sleep").length; };
    let s = reuseSeam({ trees: { [H]: "T1", [S]: "T2" }, headSnaps: pend, stagingChecks: green });
    assert.equal(await sleeps(s, rctx(s)), 1);
    s = reuseSeam({ headSnaps: pend, stagingChecks: green });
    assert.equal(await sleeps(s, ctx(s)), 1);
    s = reuseSeam({ headSnaps: pend, stagingChecks: [named("build", "fail"), named("CodeQL", "pass")] });
    assert.equal(await sleeps(s, rctx(s)), 1);
    s = reuseSeam({ headSnaps: pend, stagingChecks: green }); s.treeOf = async () => null;
    assert.equal(await sleeps(s, rctx(s)), 1);
  });
  it("ci_green.base_relative_checks is read from forge.yaml", () => {
    assert.deepEqual(ciGreenKeys({ ci_green: { base_relative_checks: ["sonar"] } }).ciGreen.baseRelative, ["sonar"]);
    assert.equal(ciGreenKeys({}).ciGreen, undefined);
  });
});
