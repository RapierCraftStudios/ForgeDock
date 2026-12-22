// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { reviewStep, fixStep, missingReviewers, SPEC_PANEL, MAX_DELTA_PASSES, realSeam, withIntegrityMarker, TEST_GATE_SKIP_NO_TESTS, testGatePrompt, integrationTestCount, resolveSkillName, mapLimit, reviewMaxParallel, defaultReviewParallel, REVIEW_NICE } from "./release-review.mjs";
import { buildFindingBody, reviewStopReason } from "./release-review.mjs";
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { targetMarker } from "./release-target.mjs";
import { reviewStagingJson, classifyChecks, cancelOnlyChecks } from "../review-staging.mjs";

const H1 = "a".repeat(40), H2 = "b".repeat(40);
const manifest = (head, delta = null) => ({ pr: 7, headSha: head, bundle: [1, 2], scopeMode: "full", contextFile: "/sd/review-ctx-7.json", launchedFile: "/sd/7_launched", briefs: [{ domain: "security", path: "/sd/brief-security.md" }], delta });
const fin = (extra = {}) => ({ code: 0, data: { head: H1, toFile: [], notes: [], ...extra }, lines: [] });

/** Seam fake: `heads` is what headOf answers in turn; `fins` what finalize answers in turn. */
function fakeSeam({ heads = [H1], fins = [fin()], summary, lanes = [], jobs = [], gatePlan = { clusters: 1, skill: "forgedock:test-gate" }, maxParallel = 2, selfFilingResult = { m: 0.1, hi: 0.2, halt: false } } = {}) {
  const log = [], agents = [], gateSaved = [], agentCalls = [];
  let h = 0, f = 0, l = 0, n = 100;
  return {
    log, agents, gateSaved, agentCalls,
    pre: async (a) => { log.push(["pre", a.delta]); return { code: 0, data: manifest(a.delta ? heads[heads.length - 1] : H1, a.delta ? { from: a.delta, files: ["x"] } : null), lines: [] }; },
    finalize: async () => { log.push(["finalize"]); return fins[Math.min(f++, fins.length - 1)]; },
    summary: async (a) => { log.push(["summary", a.filed]); return summary ?? { code: 0, data: { verdict: "APPROVE FOR DEPLOY", marker: "FORGE:GATE_PASS", ciFailing: 0 }, lines: [] }; },
    headOf: async () => heads[Math.min(h++, heads.length - 1)],
    readFile: (p) => `brief ${p}`,
    markLaunched: (file, domains) => log.push(["launched", domains]),
    saveTestGate: (pr, text) => { gateSaved.push(text); return "/sd/7_test_gate_output.txt"; },
    testGatePlan: async () => gatePlan,
    runHook: async () => ({ code: 1, stdout: "", stderr: "no hook expected" }),
    maxParallel: () => maxParallel,
    runAgent: async (a) => { agentCalls.push(a); agents.push(a.role + (a.prompt.includes("findings block required") ? ":reask" : "")); return { text: "ok" }; },
    fileIssue: async ({ item }) => { log.push(["file", item.title]); return n++; },
    failedJobs: async () => jobs,
    queueBlockers: async () => ({ batch: null }),
    holdReleasePr: async () => ({ closed: true }),
    fileDeferred: async ({ items }) => { log.push(["deferred", items.map((i) => i.title)]); return []; },
    fileFixIssue: async () => { log.push(["fix-issue"]); return n++; },
    issueMerged: async () => false,
    mergedFixPr: async () => null,
    addNotes: async (pr, notes) => log.push(["notes", notes]),
    selfFiling: async () => selfFilingResult,
    runLane: async (a) => { log.push(["lane", a.issue, a.lane]); return lanes[l++] ?? { terminalReason: "merged" }; },
  };
}
/** ci-green seam fake: every required check green at once (no CI to wait for). */
export const greenCi = (over = {}) => ({ now: () => 0, sleep: async () => {}, isDraft: async () => false, headOf: async () => H1, checks: async () => [], required: async () => [], ...over });
/** Legacy suite: `config.reviewFixes` (the #5212 fix lanes and delta passes) is on; the default flow is tested under "default flow (v1.0 contract)". */
const ctx = (seam, steps = {}, extra = {}) => ({ config: { reviewFixes: true }, io: { review: seam, ciGreen: greenCi() }, ...extra, repo: "o/r", def: "main", staging: "staging", state: { steps: { "release-pr": { result: { pr: 7 } }, ...steps } }, save() {} });

describe("#6098 reviewer fan-out is capped and niced", () => {
  it("mapLimit never has more than the cap in flight and keeps order", async () => {
    let live = 0, peak = 0;
    const out = await mapLimit([1, 2, 3, 4, 5, 6, 7, 8], 3, async (x) => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 5)); live--; return x * 2; });
    assert.equal(peak, 3); assert.deepEqual(out, [2, 4, 6, 8, 10, 12, 14, 16]);
  });
  it("review.max_parallel is read from forge.yaml; the default is max(2, cores/2)", () => {
    assert.equal(reviewMaxParallel("a: 1\nreview:\n  depth:\n    x: 1\n  max_parallel: 3 # cap\nother:\n  max_parallel: 9\n"), 3);
    assert.equal(reviewMaxParallel("other:\n  max_parallel: 9\n"), null);
    assert.equal(reviewMaxParallel("review:\n  max_parallel: 0\n"), null);
    assert.equal(defaultReviewParallel(4), 4); assert.equal(defaultReviewParallel(2), 4); assert.equal(defaultReviewParallel(16), 8);
  });
  it("the panel never runs more reviewers at once than the cap", async () => {
    const s = fakeSeam({ maxParallel: 2 });
    let live = 0, peak = 0;
    s.runAgent = async (a) => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 5)); live--; return { text: "ok" }; };
    await reviewStep(ctx(s));
    assert.ok(SPEC_PANEL.length + 1 > 2, "the panel is larger than the cap");
    assert.equal(peak, 2);
  });
  it("reviewer processes are lowered to nice 19 / ionice idle on spawn", async () => {
    let spec = null;
    const real = realSeam({ repo: "o/r", def: "main", env: {}, cwd: "/tmp", makeRunner: () => async (a) => { spec = a; return { text: "" }; } });
    await real.runAgent({ role: "release-review-security", issue: 7, prompt: "p" });
    assert.equal(typeof spec.onSpawn, "function"); assert.equal(REVIEW_NICE, 19);
    assert.equal(spec.onSpawn({ pid: -1 }), false); // an invalid pid is a no-op, never a throw
  });
});

describe("reviewStep", () => {
  it("reviewStopReason keeps the last line of the output", () => {
    assert.match(reviewStopReason(["first", "blocker: x"]), /blocker: x/);
  });

  it("reviewer sessions run the release job's own forgedock build", async () => {
    let seen = null;
    const real = realSeam({ repo: "o/r", def: "main", env: { PATH: "/usr/bin" }, cwd: "/tmp", makeRunner: () => async (a) => { seen = a; return { text: "" }; } });
    await real.runAgent({ role: "release-review-security", issue: 7, prompt: "p" });
    const [dir, ...rest] = seen.env.PATH.split(":");
    assert.equal(rest.join(":"), "/usr/bin");
    const shim = readFileSync(`${dir}/forgedock`, "utf8");
    assert.ok(shim.includes(process.execPath) && shim.includes("bin/forgedock.mjs"), shim);
  });

  it("a failed reviewer session is reported with its exit and tail", async () => {
    const s = fakeSeam({ fins: [{ code: 1, data: null, lines: ["finalize failed"] }] });
    s.runAgent = async (a) => { if (a.role === "release-review-security") throw Object.assign(new Error("forgedock: unknown option --post-reviewer"), { code: 2 }); return { text: "ok" }; };
    const r = await reviewStep(ctx(s));
    assert.match(r.reason, /session failures: security \(exit 2: forgedock: unknown option --post-reviewer\)/);
  });

  it("realSeam exposes every effect the steps use, matching the fake seam", () => {
    const real = Object.keys(realSeam({ repo: "o/r", def: "main", env: {}, cwd: "/tmp" })).sort();
    assert.deepEqual(real, Object.keys(fakeSeam()).filter((k) => !["log", "agents", "gateSaved", "agentCalls"].includes(k)).sort());
  });

  it("realSeam.runLane spawns the fix lane with the sandbox env, not the lane name (#5785)", async () => {
    let seen = null;
    const spawn = (cmd, args, opts) => { seen = { args, opts }; const c = new EventEmitter(); c.kill = () => {}; setImmediate(() => c.emit("exit", 0)); return c; };
    const real = realSeam({ repo: "o/r", def: "main", env: { PATH: "/usr/bin", HOME: "/h", FORGE_DRIVER_TOKEN: "secret" }, cwd: "/tmp", spawn });
    await real.runLane({ issue: 9, lane: "staging" });
    assert.equal(seen.args[seen.args.indexOf("--lane") + 1], "staging");
    assert.equal(typeof seen.opts.env, "object");
    assert.equal(seen.opts.env.PATH, "/usr/bin");
    assert.equal(seen.opts.env.HOME, "/h");
    assert.ok(!("FORGE_DRIVER_TOKEN" in seen.opts.env));
    assert.equal(seen.opts.env.FORGE_RELEASE_FIX_LANE, "1", "#5794 marks the release fix lane");
  });

  it("runs the briefs and the spec panel in parallel, then test gate, finalize and summary in order", async () => {
    const s = fakeSeam();
    const r = await reviewStep(ctx(s));
    assert.equal(r.marker, "FORGE:GATE_PASS");
    assert.deepEqual(s.agents.slice().sort(), ["release-review-security", "release-test-gate", ...SPEC_PANEL.map((p) => `release-review-${p.domain}`)].sort());
    assert.deepEqual(s.log.map((e) => e[0]), ["pre", "launched", "finalize", "summary"]);
    assert.deepEqual(s.log[1][1], ["security", ...SPEC_PANEL.map((p) => p.domain)]);
  });

  it("R2: a head move triggers a --delta pass from the reviewed sha and never finalizes at the moved head", async () => {
    const s = fakeSeam({ heads: [H2, H2] });
    const r = await reviewStep(ctx(s));
    const pres = s.log.filter((e) => e[0] === "pre");
    assert.deepEqual(pres.map((e) => e[1]), [null, H1], "second pass is --delta <reviewed sha>");
    assert.equal(s.log.filter((e) => e[0] === "finalize").length, 1, "finalize ran once, after the delta pass");
    assert.ok(s.log.findIndex((e) => e[0] === "finalize") > s.log.findLastIndex((e) => e[0] === "pre"));
    assert.equal(r.verdict, "APPROVE FOR DEPLOY");
    // the delta pass credits the spec panel: only the briefs are re-run
    assert.equal(s.agents.filter((a) => a === "release-review-material-change").length, 1);
  });

  it("a finalize refusal for a moved head also becomes a delta pass", async () => {
    const s = fakeSeam({ fins: [{ code: 1, data: null, lines: ["REVIEW_RESULT: status: BLOCKED, blocker: head moved since the review (aaaaaaa -> bbbbbbb)"] }, fin()] });
    await reviewStep(ctx(s));
    assert.equal(s.log.filter((e) => e[0] === "pre").length, 2);
  });

  it("blocks when the head keeps moving", async () => {
    const s = fakeSeam();
    let i = 0;
    s.headOf = async () => String(++i).padStart(40, "c");
    const r = await reviewStep(ctx(s));
    assert.equal(r.blocked, true);
    assert.match(r.reason, new RegExp(`${MAX_DELTA_PASSES} delta passes`));
  });

  it("re-asks only the reviewer with a missing findings block, once, then finalizes", async () => {
    const s = fakeSeam({ fins: [{ code: 1, data: null, lines: ["REVIEW DELIVERY FAILURE: missing findings comment(s) for: security code-quality"] }, fin()] });
    const r = await reviewStep(ctx(s));
    assert.equal(r.blocked, undefined);
    assert.deepEqual(s.agents.filter((a) => a.endsWith(":reask")).sort(), ["release-review-code-quality:reask", "release-review-security:reask"]);
  });

  it("a second miss is a degraded panel (blocked, no further re-ask)", async () => {
    const bad = { code: 1, data: null, lines: ["REVIEW DELIVERY FAILURE: no structured findings block from: security."] };
    const s = fakeSeam({ fins: [bad] });
    const r = await reviewStep(ctx(s));
    assert.equal(r.blocked, true);
    assert.match(r.reason, /degraded panel/);
    assert.equal(s.agents.filter((a) => a.endsWith(":reask")).length, 1);
    assert.equal(s.log.filter((e) => e[0] === "summary").length, 0);
  });

  it("files each FILE item, lists NOTEs in the PR body, then summarises with --filed", async () => {
    const s = fakeSeam({ fins: [fin({ toFile: [{ title: "a", severity: "HIGH" }, { title: "b", severity: "LOW" }], notes: ["- n1"] })] });
    const r = await reviewStep(ctx(s));
    assert.deepEqual(s.log.slice(-4).map((e) => e[0]), ["file", "file", "notes", "summary"]);
    assert.deepEqual(s.log.at(-1)[1], [100, 101]);
    assert.deepEqual(r.blocking, [100], "only CRITICAL/HIGH findings block");
  });

  it("blocks when filing fails, before any summary is posted", async () => {
    const s = fakeSeam({ fins: [fin({ toFile: [{ title: "a", severity: "HIGH" }] })] });
    s.fileIssue = async () => null;
    const r = await reviewStep(ctx(s));
    assert.equal(r.blocked, true);
    assert.equal(s.log.filter((e) => e[0] === "summary").length, 0);
  });

  it("blocks without a release PR", async () => {
    assert.equal((await reviewStep({ ...ctx(fakeSeam()), state: { steps: {} } })).blocked, true);
  });
});

describe("fixStep", () => {
  const failed = { pr: 7, head: H1, verdict: "BLOCK DEPLOY", marker: "FORGE:GATE_FAILURE", blocking: [101], filed: [101], ciFailing: 0 };

  it("never passes a delta review while a blocker of the stopped review has no merged fix (#6877)", async () => {
    const s = fakeSeam();
    const c = ctx(s, { review: { result: { ...failed, verdict: "APPROVE FOR DEPLOY", marker: "FORGE:GATE_PASS", blocking: [] } } });
    c.config = {};
    c.state.id = "rel1";
    c.state.release = { branch: "release/rel1", snapshot: H1, picks: [] };
    c.state.blockersSeen = [102];
    c.git = () => "";
    c.io.gh = async () => "[]";
    const r = await fixStep(c);
    assert.equal(r.verdict, undefined);
    assert.equal(r.blocked, true);
    assert.match(r.reason, /#102/);
  });

  it("a GATE_PASS delta review with a blocker whose fix is already picked is not blocked for rerun (#6905)", async () => {
    const s = fakeSeam();
    const c = ctx(s, { review: { result: { ...failed, verdict: "APPROVE FOR DEPLOY", marker: "FORGE:GATE_PASS", blocking: [] } } });
    c.config = {};
    c.state.id = "rel1";
    c.state.release = { branch: "release/rel1", snapshot: H1, picks: [] };
    c.state.blockersSeen = [102];
    c.git = () => "";
    c.io.gh = async (a) => (a[0] === "issue" && a[1] === "list" ? JSON.stringify([{ number: 102, state: "CLOSED" }]) : "[]");
    const r = await fixStep(c);
    assert.equal(r.blocked, undefined);
    assert.equal(r.verdict, "APPROVE FOR DEPLOY");
    assert.equal(c.state.blockersSeen, undefined);
  });

  it("does nothing on GATE_PASS", async () => {
    const s = fakeSeam();
    const r = await fixStep(ctx(s, { review: { result: { ...failed, verdict: "APPROVE FOR DEPLOY", marker: "FORGE:GATE_PASS" } } }));
    assert.equal(r.blocked, undefined);
    assert.equal(s.log.length, 0);
  });

  it("runs ONE lane on the consolidated fix issue on the staging branch, then a delta review from the reviewed head", async () => {
    const s = fakeSeam({ heads: [H2] });
    const c = ctx(s, { review: { result: failed } });
    const r = await fixStep(c);
    assert.deepEqual(s.log.slice(0, 3), [["fix-issue"], ["lane", 100, "staging"], ["pre", H1]]);
    assert.equal(r.verdict, "APPROVE FOR DEPLOY");
    assert.equal(c.state.fixloop.heads[H2].rounds, 1, "the round is counted per head sha");
  });

  it("#6013: failures the staging-health gate named ride in the one fix brief with the release-PR round's failures", async () => {
    const s = fakeSeam({ heads: [H2], jobs: [{ name: "lint", conclusion: "failure", log: "bad" }] });
    let brief = "";
    s.fileFixIssue = async (a) => { brief = a.brief; return 100; };
    const c = ctx(s, { review: { result: { ...failed, ciFailing: 1 } } });
    c.state.knownFailures = [{ name: "black", cause: "regression" }, { name: "lint", cause: "regression" }];
    await fixStep(c);
    assert.match(brief, /ci:black/);
    assert.equal((brief.match(/ci:lint/g) ?? []).length, 1);
  });

  it("only CONFIRMED CRITICAL/HIGH blocks; MEDIUM, LOW and unconfirmed findings never trigger a fix or head move (#6164); non-blocking ones file within the release budget (#6443)", async () => {
    const s = fakeSeam({ fins: [fin({ toFile: [{ id: "m", title: "med", severity: "MEDIUM" }, { id: "l", title: "unconfirmed", severity: "HIGH" }, { id: "c", title: "real", severity: "HIGH" }], confirmedIds: ["m", "c"] })] });
    const r = await reviewStep(ctx(s));
    assert.deepEqual(s.log.filter((e) => e[0] === "file").map((e) => e[1]), ["unconfirmed", "real"], "the blocker plus the highest-severity non-blocking finding (default budget 1; review SEC-1 on #6444)");
    assert.ok(s.log.find((e) => e[0] === "notes")?.[1].some((n) => /not filed: over the release self-filing budget.*med/.test(n)), "the overflow is listed as a note");
    assert.deepEqual(r.blocking, [101], "only the confirmed HIGH blocks");
    const s2 = fakeSeam({ fins: [fin({ toFile: [{ id: "m", title: "med", severity: "MEDIUM" }], confirmedIds: ["m"] })], summary: { code: 0, data: { verdict: "APPROVE FOR DEPLOY", marker: "FORGE:GATE_PASS", ciFailing: 0 }, lines: [] } });
    const r2 = await reviewStep(ctx(s2));
    assert.deepEqual(r2.blocking, []);
    assert.equal((await fixStep(ctx(s2, { review: { result: r2 } }))).verdict, "APPROVE FOR DEPLOY");
    assert.equal(s2.log.filter((e) => e[0] === "lane").length, 0, "no fix lane");
  });

  it("legacy review_fixes: a head move during review goes back through ci-green before the delta review (#6164)", async () => {
    const order = [];
    const s = fakeSeam({ heads: [H2, H2, H2], fins: [fin({ head: H2 })] });
    const pre = s.pre; s.pre = async (a) => { order.push(a.delta ? "delta-review" : "review"); return pre(a); };
    const c = ctx(s);
    c.io.ciGreen = greenCi({ checks: async () => { order.push("ci-green"); return []; } });
    await reviewStep(c);
    assert.deepEqual(order, ["ci-green", "review", "ci-green", "delta-review"], "legacy knob: ci-green before the review and again before the delta");
  });

  it("the delta review after the fix round is preceded by ci-green on the new head and records timing", async () => {
    const order = [];
    const s = fakeSeam({ heads: [H2], fins: [fin({ head: H2 })] });
    const pre = s.pre; s.pre = async (a) => { order.push(a.delta ? "delta" : "pre"); return pre(a); };
    const c = ctx(s, { review: { result: { ...failed, blocking: [], ciFailing: 2 } } });
    c.io.ciGreen = greenCi({ checks: async () => { order.push("ci-green"); return []; } });
    await fixStep(c);
    assert.deepEqual(order, ["ci-green", "delta"]);
    assert.equal(c.state.timing.fix_rounds, 1);
    assert.equal(c.state.timing.review_passes, 1);
    assert.equal(typeof c.state.timing.review_min, "number");
  });

  it("blocks when a lane does not merge", async () => {
    const s = fakeSeam({ lanes: [{ terminalReason: "needs-human" }] });
    assert.equal((await fixStep(ctx(s, { review: { result: failed } }))).blocked, true);
  });

  it("red CI with no finding files one CI issue and runs a lane on it, then reviews the delta", async () => {
    const s = fakeSeam({ heads: [H2] });
    const r = await fixStep(ctx(s, { review: { result: { ...failed, blocking: [], ciFailing: 2 } } }));
    assert.deepEqual(s.log.slice(0, 3), [["fix-issue"], ["lane", 100, "staging"], ["pre", H1]]);
    assert.equal(r.blocked, undefined);
  });

  it("a resume skips fix issues already closed as merged and goes on to the delta review", async () => {
    const s = fakeSeam({ heads: [H2] });
    s.issueMerged = async (n) => n === 100;
    const r = await fixStep(ctx(s, { review: { result: failed } }));
    assert.equal(s.log.filter((e) => e[0] === "lane").length, 0);
    assert.deepEqual(s.log.slice(0, 2), [["fix-issue"], ["pre", H1]]);
    assert.equal(r.blocked, undefined);
  });

  it("6620 a lane ending invalid on a fix already merged to staging by hand does not block", async () => {
    const s = fakeSeam({ heads: [H2], lanes: [{ terminalReason: "invalid" }] });
    let calls = 0;
    s.issueMerged = async (n, o) => { assert.equal(o?.base, "staging"); return ++calls > 1 && n === 100; };
    const r = await fixStep(ctx(s, { review: { result: failed } }));
    assert.equal(s.log.filter((e) => e[0] === "lane").length, 1);
    assert.equal(r.blocked, undefined);
  });

  it("6620 a lane ending invalid with no fix on staging still blocks", async () => {
    const s = fakeSeam({ lanes: [{ terminalReason: "invalid" }] });
    const r = await fixStep(ctx(s, { review: { result: failed } }));
    assert.match(r.reason, /ended invalid/);
  });

  it("6620 resume after lane ended on the same head does not re-dispatch", async () => {
    const s = fakeSeam({ heads: [H2], lanes: [{ terminalReason: "invalid" }, { terminalReason: "merged" }] });
    s.fileFixIssue = async () => 100; // the real seam reuses the issue filed for the same head
    const c = ctx(s, { review: { result: failed } });
    const first = await fixStep(c);
    assert.match(first.reason, /ended invalid/);
    const again = await fixStep(c);
    assert.equal(s.log.filter((e) => e[0] === "lane").length, 1);
    assert.match(again.reason, /ended invalid/);
  });

  it("6620 realSeam.issueMerged accepts a closed issue fixed by a merged staging PR", async () => {
    const mk = (prs, labels = []) => realSeam({ repo: "o/r", def: "main", env: {}, cwd: "/tmp", gh: (a) => JSON.stringify(a[0] === "issue" ? { state: "CLOSED", labels } : prs) });
    const pr = (body, headRefName = "x") => [{ number: 9, body, headRefName }];
    assert.equal(await mk(pr("Closes #6618")).issueMerged(6618, { base: "staging" }), true);
    assert.equal(await mk(pr("", "fix/issue-6618-x")).issueMerged(6618, { base: "staging" }), true);
    assert.equal(await mk(pr("Closes #66180")).issueMerged(6618, { base: "staging" }), false);
    assert.equal(await mk([], [{ name: "workflow:merged" }]).issueMerged(6618), true);
    assert.equal(await mk([]).issueMerged(6618, { base: "staging" }), false);
  });

  it("realSeam.fileFixIssue reuses the issue already filed for the same release head", async () => {
    const calls = [];
    const gh = (args) => { calls.push(args); if (args[0] === "issue" && args[1] === "list") return JSON.stringify([{ number: 5396, title: "Release PR #7: one-round fix at b48bae6" }]); throw new Error("unexpected"); };
    const seam = realSeam({ repo: "o/r", def: "main", env: {}, cwd: "/tmp", gh });
    assert.equal(await seam.fileFixIssue({ pr: 7, head: "b48bae6628432906aa96f509eddfe6d49608e725", brief: "b" }), 5396);
    assert.equal(calls.length, 1);
  });

  it("6955 realSeam.fileFixIssue files a body carrying the FORGE:RELEASE_FIX marker", async () => {
    const seam = realSeam({ repo: "o/r", def: "main", env: {}, cwd: "/tmp", gh: () => { throw new Error("no lookup"); } });
    let item = null;
    seam.fileIssue = async (x) => { item = x.item; return 9; };
    assert.equal(await seam.fileFixIssue({ pr: 7, head: "b48bae6", brief: "b" }), 9);
    assert.match(item.body, /<!-- FORGE:RELEASE_FIX pr=7 head=b48bae6 -->/);
  });

  // #5779: a stale run stuck in_progress on the release head sha made failedJobs sleep 60x60s silently after BLOCK DEPLOY
  const stuckGh = (calls = []) => (args) => {
    calls.push(args);
    if (args[0] === "run" && args[1] === "list") return JSON.stringify([{ databaseId: 1, name: "Shell Compatibility", status: "in_progress", conclusion: "" }, { databaseId: 2, name: "CI", status: "completed", conclusion: "failure" }]);
    if (args[0] === "run" && args[1] === "view") return "boom";
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  const within = (p, ms = 3000) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`still waiting after ${ms}ms`)), ms).unref())]);

  it("realSeam.failedJobs with a run that never completes: bounded wait, progress lines, pending reported (#5779)", async () => {
    let t = 0;
    const sleeps = [], printed = [];
    const io = { now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; }, print: (m) => printed.push(m) };
    const seam = realSeam({ repo: "o/r", def: "main", env: {}, cwd: "/tmp", gh: stuckGh(), io });
    const jobs = await within(seam.failedJobs({ pr: 7, head: H1 }));
    assert.deepEqual(jobs.map((j) => j.name), ["CI"]);
    assert.deepEqual(jobs.pending, ["Shell Compatibility"]);
    assert.ok(sleeps.length > 0 && sleeps.length <= 15, `sleeps ${sleeps.length}`);
    assert.ok(printed.some((m) => /waiting on 1 CI run.*Shell Compatibility/.test(m)), printed.join("\n"));
  });

  it("review -> BLOCK DEPLOY -> fixes: a stuck CI run does not stop the fix issue and lane (#5779)", async () => {
    const printed = [], sleeps = [];
    const seam = realSeam({ repo: "o/r", def: "main", env: {}, cwd: "/tmp", gh: stuckGh(), io: { now: () => 0, sleep: async (ms) => { sleeps.push(ms); }, print: (m) => printed.push(m) } });
    const s = fakeSeam({ heads: [H2] });
    const c = ctx({ ...s, failedJobs: seam.failedJobs }, { review: { result: { ...failed, ciFailing: 1 } } });
    await within(fixStep(c));
    assert.deepEqual(s.log.filter((e) => e[0] === "fix-issue" || e[0] === "lane").map((e) => e[0]), ["fix-issue", "lane"]);
    assert.equal(sleeps.length, 0); // blocking findings: no wait at all, the completed runs go into the brief
  });

  it("no finding and only a still-running CI run: blocks with a typed pending reason, no lane (#5779)", async () => {
    const s = fakeSeam();
    s.failedJobs = async () => Object.assign([], { pending: ["Shell Compatibility"] });
    const r = await fixStep(ctx(s, { review: { result: { ...failed, blocking: [], filed: [], ciFailing: 1 } } }));
    assert.match(r.reason, /still running.*Shell Compatibility/);
    assert.equal(s.log.filter((e) => e[0] === "lane").length, 0);
  });

  it("a blocking finding and red CI together get ONE lane on one consolidated issue", async () => {
    const s = fakeSeam({ heads: [H2] });
    await fixStep(ctx(s, { review: { result: { ...failed, ciFailing: 1 } } }));
    assert.deepEqual(s.log.filter((e) => e[0] === "lane").map((e) => e[1]), [100]);
  });

  it("only cancelled CI: no CI issue, no lane, no round spent; re-summarises and goes on", async () => {
    const pass = { code: 0, data: { verdict: "APPROVE FOR DEPLOY", marker: "FORGE:GATE_PASS", ciFailing: 0 }, lines: [] };
    const s = fakeSeam({ summary: pass });
    const r = await fixStep(ctx(s, { review: { result: { ...failed, blocking: [], filed: [], ciFailing: 2, ciCancelOnly: true } } }));
    assert.deepEqual(s.log, [["summary", []]]);
    assert.equal(r.blocked, undefined);
    assert.equal(r.verdict, "APPROVE FOR DEPLOY");
    const still = { code: 0, data: { verdict: "BLOCK DEPLOY", marker: "FORGE:GATE_FAILURE", ciFailing: 1, ciCancelOnly: true }, lines: [] };
    const s2 = fakeSeam({ summary: still });
    const r2 = await fixStep(ctx(s2, { review: { result: { ...failed, blocking: [], filed: [], ciFailing: 1, ciCancelOnly: true } } }));
    assert.match(r2.reason, /still cancelled/);
    assert.ok(!s2.log.some((e) => e[0] === "fix-issue" || e[0] === "lane"));
  });

  it("only pending CI (#5519): blocks without a CI issue or lane; a real failure alongside still files", async () => {
    const s = fakeSeam();
    s.summary = async () => ({ code: 0, data: { verdict: "BLOCK DEPLOY", marker: "FORGE:GATE_FAILURE", ciFailing: 1, ciPendingOnly: true }, lines: [] });
    const r = await fixStep(ctx(s, { review: { result: { ...failed, blocking: [], filed: [], ciFailing: 1, ciPendingOnly: true } } }));
    assert.match(r.reason, /still pending/);
    assert.deepEqual(s.log, []);
    const s2 = fakeSeam();
    await fixStep(ctx(s2, { review: { result: { ...failed, blocking: [], filed: [], ciFailing: 2, ciPendingOnly: false } } }));
    assert.ok(s2.log.some((e) => e[0] === "fix-issue"));
  });

  it("#5912: a stale pending-only GATE_FAILURE is re-summarised on resume and passes once CI is green", async () => {
    const s = fakeSeam();
    const r = await fixStep(ctx(s, { review: { result: { ...failed, blocking: [], filed: [], ciFailing: 3, ciPendingOnly: true } } }));
    assert.equal(r.verdict, "APPROVE FOR DEPLOY");
    assert.deepEqual(s.log, [["summary", []]]);
  });

  it("#5912: a GATE_FAILURE with a blocking finding is not re-summarised away", async () => {
    const s = fakeSeam();
    await fixStep(ctx(s, { review: { result: { ...failed, ciFailing: 0, ciPendingOnly: false } } }));
    assert.ok(s.log.some((e) => e[0] === "fix-issue"));
  });

  it("#5912: a moved head is not re-summarised on resume", async () => {
    const s = fakeSeam({ heads: [H2] });
    await fixStep(ctx(s, { review: { result: { ...failed, blocking: [], filed: [], ciFailing: 3, ciPendingOnly: true } } }));
    assert.ok(!s.log.some((e) => e[0] === "summary"));
  });

  it("#5912: still pending after the re-summarise blocks with the pending reason", async () => {
    const s = fakeSeam({ summary: { code: 0, data: { verdict: "BLOCK DEPLOY", marker: "FORGE:GATE_FAILURE", ciFailing: 2, ciPendingOnly: true }, lines: [] } });
    const r = await fixStep(ctx(s, { review: { result: { ...failed, blocking: [], filed: [], ciFailing: 3, ciPendingOnly: true } } }));
    assert.match(r.reason, /still pending/);
    assert.equal(s.log.filter((e) => e[0] === "summary").length, 1);
  });

  it("#5912: nothing pending and nothing failed names the verdict and never says still pending", async () => {
    const s = fakeSeam({ summary: { code: 0, data: { verdict: "BLOCK DEPLOY", marker: "FORGE:GATE_FAILURE", ciFailing: 0 }, lines: [] } });
    const r = await fixStep(ctx(s, { review: { result: { ...failed, blocking: [], filed: [], ciFailing: 0 } } }));
    assert.match(r.reason, /BLOCK DEPLOY \(FORGE:GATE_FAILURE\).*neither/);
    assert.doesNotMatch(r.reason, /still pending/);
  });

  it("#5912: only forge/deploy-gate and the gate marker non-green gives zero blocking checks", () => {
    const checks = [{ name: "build", bucket: "pass" }, { name: "forge/deploy-gate", bucket: "fail" }, { name: "Check for FORGE gate markers", bucket: "pending" }];
    assert.equal(classifyChecks(checks, ["build"]).blocking, 0);
    assert.deepEqual(cancelOnlyChecks(checks, ["build"]), []);
  });

  it("blocks when the verdict is not a pass but there is nothing to fix", async () => {
    assert.match((await fixStep(ctx(Object.assign(fakeSeam(), { summary: async () => ({ code: 0, data: { verdict: "BLOCK DEPLOY", marker: "FORGE:GATE_FAILURE", ciFailing: 0 }, lines: [] }) }), { review: { result: { ...failed, blocking: [], ciFailing: 0 } } }))).reason, /nothing to fix|neither/);
  });
});

describe("missingReviewers", () => {
  it("reads the names from the delivery and extract messages", () => {
    assert.deepEqual(missingReviewers(["x", "REVIEW DELIVERY FAILURE: missing findings comment(s) for: a b-c"]), ["a", "b-c"]);
    assert.deepEqual(missingReviewers(["REVIEW DELIVERY FAILURE: no structured findings block from: a, b. Re-dispatch them once"]), ["a", "b"]);
    assert.deepEqual(missingReviewers(["nothing"]), []);
  });
});

describe("reviewStagingJson (library entry)", () => {
  const io = (gh) => ({ root: "/r", env: {}, cwd: "/c", run: async () => ({ code: 0, stdout: "", stderr: "" }), gh, readFile: () => { throw new Error("nofile"); }, writeFile() {}, rm() {}, mkdir() {}, out: () => assert.fail("printed"), err: () => assert.fail("printed") });
  it("returns a stop as {code, lines} without printing and never throws", async () => {
    const r = await reviewStagingJson(["--summary"], io(async () => { throw new Error("no gh"); }));
    assert.equal(r.data, null);
    assert.ok(r.code >= 1);
    assert.ok(r.lines.length > 0);
  });
});

describe("fixStep one-round loop (#5567)", () => {
  const failed = { pr: 7, head: H1, verdict: "BLOCK DEPLOY", marker: "FORGE:GATE_FAILURE", blocking: [], filed: [], ciFailing: 1, items: [] };
  const bad = { code: 0, data: { verdict: "BLOCK DEPLOY", marker: "FORGE:GATE_FAILURE", ciFailing: 1 }, lines: [] };
  it("the brief the lane gets is one compiled record of every failed job (fail-late)", async () => {
    const s = fakeSeam({ heads: [H2], jobs: [{ name: "unit", conclusion: "failure", log: "AssertionError" }, { name: "lint", conclusion: "success" }] });
    let brief = null;
    s.fileFixIssue = async (a) => { brief = a.brief; return 100; };
    await fixStep(ctx(s, { review: { result: failed } }));
    assert.match(brief, /## Invariant: ci:unit/);
    assert.match(brief, /## Sibling sweep/);
    assert.ok(!brief.includes("lint"), "a passing job is not in the brief");
  });
  it("ci.fix.max_rounds raises the round budget", async () => {
    const s = fakeSeam({ heads: [H2], summary: bad, jobs: [{ name: "unit", conclusion: "failure", log: "AssertionError" }] });
    const c = ctx(s, { review: { result: failed } });
    c.config = { reviewFixes: true, fix: { maxRounds: 2 } };
    await fixStep(c);
    assert.equal(s.log.filter((e) => e[0] === "lane").length, 2);
  });
  it("a remaining infra flake gets one rerun, no code change, then GATE_PASS", async () => {
    const s = fakeSeam({ heads: [H2], summary: bad, jobs: [{ name: "unit", conclusion: "failure", log: "ECONNRESET" }] });
    const c = ctx(s, { review: { result: failed } });
    let reran = 0;
    c.rerunInfra = async () => { reran++; s.summary = async () => ({ code: 0, data: { verdict: "APPROVE FOR DEPLOY", marker: "FORGE:GATE_PASS", ciFailing: 0 }, lines: [] }); return { reran: ["unit"], skipped: [] }; };
    const r = await fixStep(c);
    assert.equal(r.verdict, "APPROVE FOR DEPLOY");
    assert.equal(reran, 1);
    assert.equal(s.log.filter((e) => e[0] === "lane").length, 1, "the rerun is not a fix lane");
  });
  it("an infra flake that still fails after its one rerun is HELD, never rerun again", async () => {
    const s = fakeSeam({ heads: [H2], summary: bad, jobs: [{ name: "unit", conclusion: "failure", log: "ECONNRESET" }] });
    const c = ctx(s, { review: { result: failed } });
    let reran = 0, held = null;
    c.rerunInfra = async () => { reran++; return { reran: ["unit"], skipped: [] }; };
    c.hold = async (ask) => { held = ask; };
    const r = await fixStep(c);
    assert.equal(reran, 1);
    assert.equal(r.held, true);
    assert.match(held, /already used/);
  });
  it("a fix that regressed a check is reverted mechanically once (snapshot mode), then HELD if still red", async () => {
    const SNAP = "1".repeat(40), PK = "4".repeat(40), RV = "5".repeat(40);
    const git = [];
    const s = fakeSeam({ heads: [H2, H2], summary: bad });
    let call = 0;
    s.failedJobs = async () => (call++ === 0 ? [{ name: "unit", conclusion: "failure", log: "x" }] : [{ name: "unit", conclusion: "failure", log: "x" }, { name: "e2e", conclusion: "failure", log: "y" }]);
    const c = ctx(s, { review: { result: failed } });
    c.config = { reviewFixes: true, mode: "snapshot" };
    c.git = (a) => { git.push(a); if (a[0] === "commit-tree") return `${RV}\n`; return `${"6".repeat(40)}\n`; };
    c.io = { ...c.io, git: c.git, gh: async (a) => (a[1] === "list" ? "[]" : JSON.stringify({ body: "" })) };
    c.state.release = { branch: "release/x", snapshot: SNAP, range: {}, picks: [{ sha: PK, orig: "3".repeat(40), kind: "fix" }] };
    c.hold = async () => {};
    const r = await fixStep(c);
    assert.ok(git.some((a) => a[0] === "push" && a.includes(`${RV}:refs/heads/release/x`)), "the revert is pushed");
    assert.deepEqual(c.state.release.picks.at(-1), { sha: RV, orig: PK, kind: "revert" });
    assert.equal(r.held, true);
    assert.equal(s.log.filter((e) => e[0] === "lane").length, 1, "the revert is not a lane");
  });
});

describe("fixStep deferred findings and guards (#5567)", () => {
  const failed = { pr: 7, head: H1, verdict: "BLOCK DEPLOY", marker: "FORGE:GATE_FAILURE", blocking: [], filed: [], ciFailing: 1, items: [{ title: "nit", severity: "LOW" }, { title: "far", severity: "HIGH", wave: false }, { title: "real", severity: "HIGH" }], guards: [{ name: "test-gate", why: "FAIL" }] };
  it("non-blocking and out-of-wave findings are filed for the next plan, not into the fix brief; guard failures are in the brief", async () => {
    const s = fakeSeam({ heads: [H2], jobs: [{ name: "unit", conclusion: "failure", log: "x" }] });
    let brief = "";
    s.fileFixIssue = async (a) => { brief = a.brief; return 100; };
    await fixStep(ctx(s, { review: { result: failed } }));
    assert.deepEqual(s.log.find((e) => e[0] === "deferred")[1].sort(), ["far", "nit"]);
    assert.match(brief, /guard:test-gate/);
    assert.match(brief, /real/);
    assert.ok(!/far|nit\b/.test(brief.split("## Sibling")[0].replace(/ci:unit/g, "")), "deferred findings stay out of the brief");
  });
  it("the checks that will rerun are those whose input hash differs from the last run", async () => {
    const s = fakeSeam({ heads: [H2], jobs: [{ name: "unit", conclusion: "failure", log: "x", inputHash: "h1" }, { name: "e2e", conclusion: "failure", log: "y", inputHash: "h2" }] });
    let brief = "";
    s.fileFixIssue = async (a) => { brief = a.brief; return 100; };
    const c = ctx(s, { review: { result: failed } });
    c.state.fixloop = { heads: {}, hashes: { unit: "h1", e2e: "old" } };
    await fixStep(c);
    assert.match(brief, /## Checks that will rerun\n- e2e\n\n?$/);
  });
});

describe("fixStep in snapshot mode (#5276)", () => {
  const failed = { pr: 7, head: H1, verdict: "BLOCK DEPLOY", marker: "FORGE:GATE_FAILURE", blocking: [101], filed: [101], ciFailing: 0 };
  const SNAP = "1".repeat(40), TIP = "2".repeat(40), ORIG = "3".repeat(40), PICK = "4".repeat(40);
  /** git/gh fakes for one blocker fix (PR 55, closes issue 101) merged on staging; `conflict` makes merge-tree fail. */
  const world = ({ conflict = false } = {}) => {
    const git = [], gh = [];
    const io = {
      git: (a) => {
        git.push(a);
        if (a[0] === "rev-parse") return a[1] === "refs/remotes/origin/release/x" ? `${SNAP}\n` : `${TIP}\n`; // the live release branch is still at the cut
        if (a[0] === "merge-base") { if (a[2] === ORIG && a[3] === SNAP) throw new Error("not an ancestor"); return ""; }
        if (a[0] === "rev-list") return `${ORIG} ${"5".repeat(40)}\n`;
        if (a[0] === "merge-tree") { if (conflict) throw new Error("CONFLICT"); return "tree\n"; }
        if (a[0] === "log") return a.includes("--format=%B") ? "fix: blocker\n" : "An\nae@x\n2026-01-01T00:00:00Z\n";
        if (a[0] === "commit-tree") return `${PICK}\n`;
        return "";
      },
      gh: async (a) => {
        gh.push(a);
        if (a[1] === "list" && a[0] === "issue") return "[]";
        if (a[0] === "pr" && a[1] === "list") return JSON.stringify([{ number: 55, mergeCommit: { oid: ORIG }, mergedAt: "t", labels: [], closingIssuesReferences: [{ number: 101 }] }]);
        if (a[0] === "pr" && a[1] === "view") return JSON.stringify({ body: "" });
        return "";
      },
    };
    return { io, git, gh };
  };
  const snapCtx = (seam, w, fixMode) => {
    const c = ctx(seam, { review: { result: failed } });
    c.io = { ...c.io, ...w.io };
    c.git = w.io.git;
    c.config = { reviewFixes: true, mode: "snapshot", ...(fixMode ? { fixMode } : {}) };
    c.state.release = { branch: "release/x", snapshot: SNAP, range: {}, picks: [] };
    return c;
  };

  it("R2: after the fix lane merges, its commit is cherry-picked onto the release branch before the delta review", async () => {
    const s = fakeSeam({ heads: [H2] }), w = world();
    const c = snapCtx(s, w);
    const r = await fixStep(c);
    assert.equal(r.blocked, undefined);
    assert.deepEqual(c.state.release.picks, [{ sha: PICK, orig: ORIG, pr: 55, kind: "fix" }]);
    assert.ok(w.git.some((a) => a[0] === "push" && a.includes(`${PICK}:refs/heads/release/x`)));
    assert.ok(w.gh.some((a) => a[1] === "edit" && a[a.indexOf("--body") + 1].includes("FORGE:RELEASE")), "the record is written to the PR");
    assert.deepEqual(s.log.slice(0, 3), [["fix-issue"], ["lane", 100, "staging"], ["pre", H1]]);
  });

  it("a conflicting cherry-pick blocks the job instead of reviewing a head that lacks the fix", async () => {
    const s = fakeSeam({ heads: [H2] });
    const r = await fixStep(snapCtx(s, world({ conflict: true })));
    assert.equal(r.blocked, true);
    assert.match(r.reason, /conflicts/);
    assert.ok(!s.log.some((e) => e[0] === "pre"));
  });

  it("#6829: fix_mode recut no longer moves the pinned branch to the staging tip", async () => {
    const s = fakeSeam({ heads: [H2] }), w = world();
    const c = snapCtx(s, w, "recut");
    const snapshot = c.state.release.snapshot;
    await fixStep(c);
    assert.ok(!w.git.some((a) => a[0] === "push" && a.includes("--force")));
    assert.ok(!w.git.some((a) => a[0] === "push" && a.some((x) => String(x).startsWith(`${TIP}:`))));
    assert.equal(c.state.release.snapshot, snapshot);
  });

  it("freeze mode (no mode) never touches git", async () => {
    const s = fakeSeam({ heads: [H2] }), w = world();
    const c = snapCtx(s, w);
    c.config = {};
    await fixStep(c);
    assert.deepEqual(w.git, []);
  });
});

describe("withIntegrityMarker (filing release findings through issue-create.sh)", () => {
  const count = (s) => (s.match(/<!-- FORGE:BODY-INTEGRITY:[^>]+ -->/g) ?? []).length;
  it("appends exactly one marker to a body that has none", () => {
    const out = withIntegrityMarker("Found by the staging review of PR #5389.\n- **severity**: HIGH", "release-5389-REG-1");
    assert.equal(count(out), 1);
    assert.match(out, /<!-- FORGE:BODY-INTEGRITY:release-5389-REG-1 -->\n$/);
  });
  it("keeps a body that already has exactly one marker unchanged", () => {
    const body = "x\n<!-- FORGE:BODY-INTEGRITY:abc -->\n";
    assert.equal(withIntegrityMarker(body, "y"), body);
  });
  it("collapses several markers to one and sanitises the id", () => {
    const out = withIntegrityMarker("a <!-- FORGE:BODY-INTEGRITY:1 -->\nb <!-- FORGE:BODY-INTEGRITY:2 -->", "fix: auto-spawned schedd (review finding)");
    assert.equal(count(out), 1);
    assert.match(out, /FORGE:BODY-INTEGRITY:fix-auto-spawned-schedd-review-finding -->/);
  });
});

describe("#5516 release test gate", () => {
  it("no integration_tests configured: no gate session, and the saved output carries the guard's SKIP marker", async () => {
    const s = fakeSeam({ gatePlan: { clusters: 0, skill: "forgedock:test-gate" } });
    await reviewStep(ctx(s));
    assert.ok(!s.agents.includes("release-test-gate"), "no session decides a deterministic SKIP");
    assert.equal(s.gateSaved.length, 1);
    assert.match(s.gateSaved[0], /FORGE:TEST_GATE:RESULT=SKIP/);
    assert.match(s.gateSaved[0], /reason=no-tests-configured/);
  });
  it("before the fix the gate output had no marker (finalize failed closed); the SKIP output has exactly one RESULT marker", () => {
    assert.equal((TEST_GATE_SKIP_NO_TESTS.match(/FORGE:TEST_GATE:RESULT=(BLOCK|PASS|SKIP)/g) ?? []).length, 1);
  });
  it("clusters configured: the gate runs in a full session and the prompt names the resolved skill", async () => {
    const s = fakeSeam({ gatePlan: { clusters: 2, skill: "forgedock:test-gate" } });
    await reviewStep(ctx(s));
    const g = s.agentCalls.find((a) => a.role === "release-test-gate");
    assert.ok(g && g.fullSession === true, "Skill/Task/Bash available to the gate session");
    assert.match(g.prompt, /Invoke the Skill "forgedock:test-gate" with args: --prs "1 2" --base main/);
    assert.ok(!/^\/test-gate/.test(g.prompt));
    const reviewers = s.agentCalls.filter((a) => a.role !== "release-test-gate");
    assert.ok(reviewers.every((a) => !a.fullSession), "reviewers keep the lean session");
  });
  it("an unreadable config (clusters null) still runs the gate session, never a SKIP", async () => {
    const s = fakeSeam({ gatePlan: { clusters: null, skill: "test-gate" } });
    await reviewStep(ctx(s));
    assert.ok(s.agents.includes("release-test-gate"));
  });
  it("integrationTestCount reads the verification block", () => {
    assert.equal(integrationTestCount("project:\n  repo: x\n"), 0);
    assert.equal(integrationTestCount("verification:\n  integration_tests: []\n"), 0);
    assert.equal(integrationTestCount("verification:\n  test_gate:\n    posture: blocking\n"), 0);
    assert.equal(integrationTestCount("verification:\n  integration_tests:\n    - cluster: api\n      command: pytest\n    - cluster: web\n      command: npm test\n  test_services:\n    api: c\n"), 2);
    assert.equal(integrationTestCount("verification:\n  integration_tests: [{cluster: a}]\n"), null);
  });
  it("resolveSkillName: prefixed on a plugin install, bare otherwise", () => {
    assert.equal(resolveSkillName("test-gate", { configDir: "/c", read: () => '{"plugins":{"forgedock@forgedock":[{}]}}' }), "forgedock:test-gate");
    assert.equal(resolveSkillName("test-gate", { configDir: "/c", read: () => '{"plugins":{}}' }), "test-gate");
    assert.equal(resolveSkillName("test-gate", { configDir: "/c", read: () => { throw new Error("ENOENT"); } }), "test-gate");
  });
  it("testGatePrompt", () => {
    assert.match(testGatePrompt("test-gate", [5, 6], "main"), /Skill "test-gate" with args: --prs "5 6" --base main/);
  });
});

describe("#6831 release verification targets the release head, never the moving staging", () => {
  const STG = "c".repeat(40);
  const gateText = (sha, url = null, verdict = "PASS") => `${targetMarker({ check: "api", sha, url })}\nFORGE:TEST_GATE:RESULT=${verdict}`;
  /** The gate agent echoes the sha its prompt names, as commands/test-gate.md does; `onGate` runs while it works (staging moves). */
  const gateSeam = (over = {}, onGate = () => {}) => {
    const s = fakeSeam({ gatePlan: { clusters: 1, skill: "test-gate" }, fins: [fin()] });
    const base = s.runAgent;
    s.runAgent = async (a) => {
      if (a.role !== "release-test-gate") return base(a);
      s.agentCalls.push(a); onGate();
      const head = /--head (\w+)/.exec(a.prompt)?.[1], url = /--target-url (\S+)/.exec(a.prompt)?.[1] ?? null;
      return { text: over.text ? over.text(head, url) : gateText(head, url) };
    };
    return s;
  };
  it("staging moves while the gate runs: the gate is still asked for, and records, the release sha", async () => {
    let staging = H1;
    const s = gateSeam({}, () => { staging = STG; });
    const r = await reviewStep(ctx(s));
    assert.equal(staging, STG, "staging moved during verification");
    assert.equal(r.blocked, undefined);
    const g = s.agentCalls.find((a) => a.role === "release-test-gate");
    assert.ok(g.prompt.includes(`--head ${H1}`) && !g.prompt.includes(STG), g.prompt);
    assert.deepEqual(r.verifyTarget, { sha: H1, url: null, source: "release-head", checks: [{ check: "api", sha: H1, url: null }] });
  });
  it("a check that ran against a different sha fails the gate and nothing is finalized", async () => {
    const s = gateSeam({ text: () => gateText(STG) });
    const r = await reviewStep(ctx(s));
    assert.equal(r.blocked, true);
    assert.match(r.reason, /did not run against the release head: check api ran against cccccccc, not the release head aaaaaaaa/);
    assert.ok(!s.log.some((l) => l[0] === "finalize"));
  });
  it("a PASS that records no target fails closed", async () => {
    const r = await reviewStep(ctx(gateSeam({ text: () => "FORGE:TEST_GATE:RESULT=PASS" })));
    assert.match(r.reason, /without recording the sha/);
  });
  it("the candidate-deploy hook gets the release sha; its URL is passed to the gate and recorded", async () => {
    const hooks = [];
    const s = gateSeam();
    s.runHook = async (cmd, o) => { hooks.push([cmd, o.sha]); return { code: 0, stdout: "building\nhttps://rc.example.test/\n", stderr: "" }; };
    const r = await reviewStep({ ...ctx(s), config: { reviewFixes: true, verify: { deploy: "./deploy-rc.sh" } } });
    assert.deepEqual(hooks, [["./deploy-rc.sh", H1]]);
    assert.match(s.agentCalls.find((a) => a.role === "release-test-gate").prompt, new RegExp(`--head ${H1} --target-url https://rc.example.test/`));
    assert.equal(r.verifyTarget.url, "https://rc.example.test/");
    assert.equal(r.verifyTarget.source, "candidate-deploy");
  });
  it("with a hook, a check that ran against the staging URL fails the gate", async () => {
    const s = gateSeam({ text: (h) => gateText(h, "https://staging.example.test") });
    s.runHook = async () => ({ code: 0, stdout: "https://rc.example.test\n", stderr: "" });
    const r = await reviewStep({ ...ctx(s), config: { reviewFixes: true, verifyDeploy: "./deploy-rc.sh" } });
    assert.match(r.reason, /staging\.example\.test, not https:\/\/rc\.example\.test/);
  });
  it("a failing hook blocks before the gate runs (no silent fallback)", async () => {
    const s = gateSeam();
    s.runHook = async () => ({ code: 2, stdout: "", stderr: "no capacity" });
    const r = await reviewStep({ ...ctx(s), config: { reviewFixes: true, verifyDeploy: "./deploy-rc.sh" } });
    assert.match(r.reason, /target could not be resolved: verify\.deploy hook failed.*no capacity/);
    assert.ok(!s.agents.includes("release-test-gate"));
  });
  it("no clusters configured: no target is needed for the deterministic SKIP", async () => {
    const s = fakeSeam({ gatePlan: { clusters: 0, skill: "test-gate" } });
    s.runHook = async () => assert.fail("no hook run for a SKIP");
    const r = await reviewStep({ ...ctx(s), config: { reviewFixes: true, verifyDeploy: "./deploy-rc.sh" } });
    assert.equal(r.blocked, undefined);
    assert.equal(r.verifyTarget, undefined);
  });
  it("realSeam.runHook runs the command with the sha as $1 and FORGE_RELEASE_SHA, in the sandbox env", async () => {
    const real = realSeam({ repo: "o/r", def: "main", env: { PATH: process.env.PATH, GH_TOKEN: "driver", KEEP: "1" }, laneStrip: ["GH_TOKEN"], cwd: process.cwd() });
    const r = await real.runHook('printf "https://rc.test/%s/%s/%s\\n" "$1" "$FORGE_RELEASE_SHA" "${GH_TOKEN:-none}"', { sha: H1, env: { FORGE_RELEASE_SHA: H1 } });
    assert.equal(r.code, 0);
    assert.equal(r.stdout.trim(), `https://rc.test/${H1}/${H1}/none`);
    assert.equal((await real.runHook("exit 4", { sha: H1 })).code, 4);
  });
  it("realSeam.runHook timeout kills the process group", async () => {
    const real = realSeam({ repo: "o/r", def: "main", env: { PATH: process.env.PATH }, cwd: process.cwd(), io: { hookMs: 300 } });
    const t0 = Date.now();
    const r = await Promise.race([
      real.runHook("sleep 30 & echo $! ; wait", { sha: H1 }),
      new Promise((res) => setTimeout(() => res("HUNG"), 5000)),
    ]);
    assert.notEqual(r, "HUNG", "a grandchild holding stdout must not hang the hook");
    assert.equal(r.code, 124);
    assert.ok(Date.now() - t0 < 4000);
    const pid = Number(r.stdout.trim().split("\n")[0]);
    await new Promise((res) => setTimeout(res, 200));
    assert.throws(() => process.kill(pid, 0), "grandchild is dead");
  });
});

describe("#5516 makeLeanRunner fullSession", () => {
  it("fullSession drops the lean minimal flags (slash commands/Skill stay available); the default keeps them", async () => {
    const { makeLeanRunner } = await import("./effects.mjs");
    const seen = [];
    const runCli = async (o) => { seen.push(o.sessionFlags); return { text: "", usage: null, costUsd: 0, durationMs: 0, turns: 0, sessionId: "s" }; };
    const base = { role: "release-test-gate", issue: 1, cwd: process.cwd(), prompt: "p", system: "" };
    await makeLeanRunner({ runCli, probe: () => false })({ ...base });
    await makeLeanRunner({ runCli, probe: () => false })({ ...base, fullSession: true });
    const [lean, full] = seen;
    assert.deepEqual(full, [], "no --disable-slash-commands / tool restriction for the gate session");
    if (lean.length) assert.ok(lean.some((f) => /slash|tools|mcp/i.test(f)), `lean flags restrict the session: ${lean.join(" ")}`);
  });
});

describe("default flow (v1.0 contract, dcfb86bf): one review pass, nothing found by review is fixed in the release PR (#6164)", () => {
  const def = (seam, steps = {}) => ctx(seam, steps, { config: { fixForward: false } });
  const blockFin = fin({ toFile: [{ id: "A", title: "leak", severity: "HIGH" }, { id: "B", title: "nit", severity: "MEDIUM" }], confirmedIds: ["A", "B"] });
  const bad = { code: 0, data: { verdict: "BLOCK DEPLOY", marker: "FORGE:GATE_FAILURE", ciFailing: 0 }, lines: [] };
  it("reviews once, files every finding, and a confirmed HIGH is the only blocker", async () => {
    const s = fakeSeam({ fins: [blockFin] });
    const r = await reviewStep(def(s));
    assert.equal(s.log.filter((e) => e[0] === "file").length, 2, "Phase 7: every finding is filed");
    assert.deepEqual(r.blocking, [100]);
    assert.equal(s.log.filter((e) => e[0] === "pre").length, 1);
  });
  it("a head that moves during the review is never delta-reviewed in place: the job stops and the release is re-run", async () => {
    const s = fakeSeam({ heads: [H2, H2, H2] });
    const r = await reviewStep(def(s));
    assert.equal(r.blocked, true); assert.match(r.reason, /moved during the review/);
    assert.deepEqual(s.log.filter((e) => e[0] === "pre"), [["pre", null]], "no --delta pass");
  });
  it("GATE_PASS passes with no lane", async () => {
    const s = fakeSeam();
    const c = def(s); const r = await reviewStep(c); c.state.steps.review = { done: true, result: r };
    assert.equal((await fixStep(c)).verdict, "APPROVE FOR DEPLOY");
    assert.equal(s.log.filter((e) => e[0] === "lane" || e[0] === "fix-issue").length, 0);
  });
  it("a blocker is never passed on GATE_PASS (#6174: block_severity medium)", async () => {
    const s = fakeSeam();
    const c = def(s, { review: { done: true, result: { pr: 7, head: H1, verdict: "APPROVE FOR DEPLOY", marker: "FORGE:GATE_PASS", blocking: [101], filed: [101], ciFailing: 0 } } });
    const r = await fixStep(c);
    assert.equal(r.blocked, true); assert.equal(r.held, true);
  });
  it("a confirmed blocker stops the release: no fix lane, blockers queued into the open batch, release PR closed, status names the blockers", async () => {
    const s = fakeSeam({ fins: [blockFin], summary: bad });
    const calls = [];
    s.queueBlockers = async (a) => { calls.push(["queue", a.blockers]); return { batch: "b-1" }; };
    s.holdReleasePr = async (a) => { calls.push(["hold", a.pr]); return { closed: true }; };
    const c = def(s); c.state.steps.review = { done: true, result: await reviewStep(c) };
    const r = await fixStep(c);
    assert.equal(r.blocked, true); assert.match(r.reason, /^review blockers #100 \(queued in batch b-1\); release PR #7 closed/);
    assert.deepEqual(calls, [["queue", [100]], ["hold", 7]]);
    assert.equal(s.log.filter((e) => e[0] === "lane" || e[0] === "fix-issue").length, 0, "nothing is fixed inside the release PR");
    assert.equal(s.log.filter((e) => e[0] === "pre").length, 1, "no delta pass");
    assert.equal((await fixStep(c)).reason, r.reason); assert.equal(calls.length, 2, "a resume queues nothing twice");
  });
  it("no open batch: the blockers are still named and the PR held", async () => {
    const s = fakeSeam({ fins: [blockFin], summary: bad });
    s.queueBlockers = async () => ({ batch: null }); s.holdReleasePr = async () => ({ closed: false });
    const c = def(s); c.state.steps.review = { done: true, result: await reviewStep(c) };
    assert.match((await fixStep(c)).reason, /^review blockers #100; release PR #7 held/);
  });
  describe("#6178 queueBlockers picks an open batch and checks the add", () => {
    const mk = (batches, add, calls = []) => realSeam({ repo: "o/r", def: "main", env: {}, cwd: "/tmp", gh: (a) => { calls.push(a); return ""; }, io: { batches: async () => batches, addToBatch: add } });
    it("skips paused and cancelled batches", async () => {
      const added = [];
      const r = await mk([{ id: "p", paused: true }, { id: "c", cancelled: true }, { id: "ok" }], async (id) => { added.push(id); return { added: [100], skipped: [] }; }).queueBlockers({ blockers: [100] });
      assert.deepEqual(added, ["ok"]); assert.equal(r.batch, "ok");
    });
    it("no open batch: nothing is added", async () => {
      let called = false;
      const r = await mk([{ id: "p", paused: true }], async () => { called = true; return {}; }).queueBlockers({ blockers: [100] });
      assert.equal(r.batch, null); assert.equal(called, false);
    });
    it("a skipped-only add is not reported as queued", async () => {
      const r = await mk([{ id: "b" }], async () => ({ added: [], requeued: [], skipped: [{ issue: 100, reason: "owned by x" }] })).queueBlockers({ blockers: [100] });
      assert.equal(r.batch, null); assert.match(r.error, /#100 owned by x/);
    });
    describe("#6487 blockers go to a batch that can run them", () => {
      const seam = (batches, o = {}) => realSeam({ repo: "o/r", def: "main", env: {}, cwd: "/tmp", gh: () => "", io: { batches: async () => batches, version: () => "2.0.0", ...o } });
      it("6487 stale batch starts new", async () => {
        const added = [], started = [];
        const stale = { id: "b-oct", live: false, engineVersion: null }; // no state.json, an older engine
        const old = { id: "b-old", live: true, engineVersion: "1.0.0" };
        const r = await seam([stale, old], { addToBatch: async (id) => { added.push(id); return { added: [100] }; }, startBatch: async (nums) => { started.push(nums); return "b-new"; }, admitted: async (id) => (id === "b-new" ? [100] : []) }).queueBlockers({ blockers: [100] });
        assert.deepEqual(added, []); assert.deepEqual(started, [[100]]); assert.equal(r.batch, "b-new");
      });
      it("6487 live batch gets add", async () => {
        const added = [], started = [];
        const r = await seam([{ id: "b-old", live: false }, { id: "b-live", live: true, engineVersion: "2.0.0" }], { addToBatch: async (id) => { added.push(id); return { added: [100] }; }, startBatch: async (n) => { started.push(n); return "x"; }, admitted: async () => [100] }).queueBlockers({ blockers: [100] });
        assert.deepEqual(added, ["b-live"]); assert.deepEqual(started, []); assert.equal(r.batch, "b-live");
      });
      it("6487 admission checked", async () => {
        const r = await seam([{ id: "b-live", live: true, engineVersion: "2.0.0" }], { addToBatch: async () => ({ added: [100] }), admitted: async () => [] }).queueBlockers({ blockers: [100] });
        assert.equal(r.batch, null); assert.match(r.error, /#100/);
      });
    });
    it("holdReleasePr leaves the PR open with a status when nothing was queued", async () => {
      const calls = [];
      const r = await mk([], async () => ({}), calls).holdReleasePr({ pr: 7, blockers: [100], guards: [], queued: { batch: null } });
      assert.equal(r.closed, false); assert.equal(calls[0][1], "comment"); assert.match(calls[0].join(" "), /stays open/);
    });
    it("a guard-only hold (no blockers) still closes the PR", async () => {
      const calls = [];
      const r = await mk([], async () => ({}), calls).holdReleasePr({ pr: 7, blockers: [], guards: [{ name: "g" }], queued: { batch: null } });
      assert.equal(r.closed, true); assert.equal(calls[0][1], "close");
    });
  });
  it("MEDIUM, LOW and unconfirmed findings never block: GATE_PASS stays a pass", async () => {
    const s = fakeSeam({ fins: [fin({ toFile: [{ id: "u", title: "maybe", severity: "HIGH" }, { id: "m", title: "med", severity: "MEDIUM" }], confirmedIds: ["m"] })] });
    const r = await reviewStep(def(s));
    assert.deepEqual(r.blocking, []);
  });
  it("#6175: a red or pending CI block clears ci-green and review, so a resume re-runs both instead of re-reading the stale result", async () => {
    for (const pend of [false, true]) {
      const s = fakeSeam({ heads: [H1] });
      s.summary = async () => ({ code: 0, data: { verdict: "BLOCK DEPLOY", marker: "FORGE:GATE_FAILURE", ciFailing: 2, ciPendingOnly: pend }, lines: [] });
      const c = def(s, { "ci-green": { done: true }, review: { done: true, result: { pr: 7, head: H1, verdict: "BLOCK DEPLOY", marker: "FORGE:GATE_FAILURE", blocking: [], guards: [], ciFailing: 2, ciPendingOnly: pend } } });
      let saved = 0; c.save = () => { saved++; };
      const r = await fixStep(c);
      assert.equal(r.blocked, true);
      assert.equal(c.state.steps["ci-green"], undefined, "ci-green is re-run on resume");
      assert.equal(c.state.steps.review, undefined, "review is re-run on resume");
      assert.ok(saved > 0, "the cleared ledger is saved");
    }
  });
  it("#6175: a review blocker keeps ci-green and review done (the stop is sticky)", async () => {
    const s = fakeSeam({ fins: [blockFin], summary: bad });
    s.queueBlockers = async () => ({ batch: "b-1" }); s.holdReleasePr = async () => ({ closed: true });
    const c = def(s, { "ci-green": { done: true } }); c.state.steps.review = { done: true, result: await reviewStep(c) };
    await fixStep(c);
    assert.ok(c.state.steps["ci-green"].done && c.state.steps.review.done);
  });
  it("#6175: the legacy pending-only block clears ci-green and review so a resume re-runs them", async () => {
    const s = fakeSeam({ heads: [H1] });
    const res = { pr: 7, head: H1, verdict: "BLOCK DEPLOY", marker: "FORGE:GATE_FAILURE", blocking: [], guards: [], ciFailing: 1, ciPendingOnly: true };
    const c = ctx(s, { "ci-green": { done: true }, review: { done: true, result: res } });
    s.summary = async () => ({ code: 0, data: res, lines: [] });
    let saved = 0; c.save = () => { saved++; };
    const r = await fixStep(c);
    assert.equal(r.blocked, true);
    assert.equal(c.state.steps["ci-green"], undefined);
    assert.equal(c.state.steps.review, undefined);
    assert.ok(saved > 0);
  });
  it("coStartCi is not run in the default flow", async () => {
    const s = fakeSeam(); const c = def(s); c.config.fix = { coStart: true };
    const gh = []; c.io.gh = async (a) => { gh.push(a); return "{}"; };
    await reviewStep(c);
    assert.ok(!gh.some((a) => a[0] === "workflow" || a[1] === "ready"));
  });
});

describe("#6443 release self-filing budget and m halt (NORTHSTAR rule 1)", () => {
  const four = () => fin({ toFile: [{ id: "b", title: "blocker", severity: "HIGH" }, { id: "n1", title: "nb1", severity: "MEDIUM" }, { id: "n2", title: "nb2", severity: "MEDIUM" }, { id: "n3", title: "nb3", severity: "LOW" }], confirmedIds: ["b", "n1", "n2", "n3"] });
  const filedTitles = (s) => s.log.filter((e) => e[0] === "file").map((e) => e[1]);
  const notes = (s) => s.log.find((e) => e[0] === "notes")?.[1] ?? [];
  it("R1: 1 blocking + 3 non-blocking with budget 1 files 2 and lists 2 as notes", async () => {
    const s = fakeSeam({ fins: [four()] });
    const r = await reviewStep(ctx(s));
    assert.deepEqual(filedTitles(s), ["blocker", "nb1"]);
    assert.equal(notes(s).filter((n) => /not filed: over the release self-filing budget/.test(n)).length, 2);
    assert.equal(r.notFiled, 2);
  });
  it("R2: budget 0 files only blocking findings; blocking findings are never capped", async () => {
    const s = fakeSeam({ fins: [four()] });
    await reviewStep(ctx(s, {}, { config: { maxFiledNonBlocking: 0 } }));
    assert.deepEqual(filedTitles(s), ["blocker"]);
    assert.equal(notes(s).length, 3);
  });
  it("R3: m upper bound >= 1 halts all non-blocking filing and the notes state the halt and the m values", async () => {
    const s = fakeSeam({ fins: [four()], selfFilingResult: { m: 0.9, hi: 1.12, halt: true } });
    const r = await reviewStep(ctx(s));
    assert.deepEqual(filedTitles(s), ["blocker"]);
    assert.ok(notes(s).every((n) => /self-filing halted: trailing-28d m = 0\.90 \(95% upper 1\.12\) >= 1/.test(n)));
    assert.equal(r.selfFiling.halt, true);
  });
  it("R4: a guard that throws does not halt; the budget still applies", async () => {
    const s = fakeSeam({ fins: [four()] });
    s.selfFiling = async () => { throw new Error("rate limited"); };
    const r = await reviewStep(ctx(s));
    assert.deepEqual(filedTitles(s), ["blocker", "nb1"]);
    assert.match(r.selfFiling.error, /rate limited/);
  });
  it("the guard is not consulted when every finding blocks, and self_filing_guard: off skips it", async () => {
    let calls = 0;
    const s = fakeSeam({ fins: [fin({ toFile: [{ id: "b", title: "blocker", severity: "HIGH" }], confirmedIds: ["b"] })] });
    s.selfFiling = async () => { calls++; return { halt: true }; };
    await reviewStep(ctx(s));
    assert.equal(calls, 0);
    const s2 = fakeSeam({ fins: [four()] });
    s2.selfFiling = async () => { calls++; return { halt: true }; };
    await reviewStep(ctx(s2, {}, { config: { selfFilingGuard: false } }));
    assert.equal(calls, 0); assert.deepEqual(filedTitles(s2), ["blocker", "nb1"]);
  });
  it("review SPEC-1 (#6444): the budget is per release, shared by every review pass (state.selfFilingUsed)", async () => {
    const s = fakeSeam({ fins: [four()] });
    const c = ctx(s, {}, { config: { maxFiledNonBlocking: 2 } });
    c.state.selfFilingUsed = 1;
    await reviewStep(c);
    assert.deepEqual(filedTitles(s), ["blocker", "nb1"], "only 1 of the 2 left for this release");
    assert.equal(c.state.selfFilingUsed, 2);
    const s2 = fakeSeam({ fins: [four()] });
    const c2 = ctx(s2, {}, { config: { maxFiledNonBlocking: 2 } });
    c2.state.selfFilingUsed = 2;
    await reviewStep(c2);
    assert.deepEqual(filedTitles(s2), ["blocker"], "an exhausted release budget files only blockers");
  });
  it("review SPEC-4 (#6444): the legacy fix step's delta review draws on the same release budget, charged per filed issue", async () => {
    const failed = { pr: 7, head: H1, verdict: "BLOCK DEPLOY", marker: "FORGE:GATE_FAILURE", blocking: [101], filed: [101], ciFailing: 0 };
    const s = fakeSeam({ heads: [H2], fins: [fin({ toFile: [{ id: "n1", title: "nb1", severity: "MEDIUM" }, { id: "n2", title: "nb2", severity: "MEDIUM" }], confirmedIds: ["n1", "n2"] })] });
    let saves = 0;
    const c = ctx(s, { review: { result: failed } }, { config: { reviewFixes: true, maxFiledNonBlocking: 2 } });
    c.save = () => { saves++; };
    c.state.selfFilingUsed = 1;
    await fixStep(c);
    assert.deepEqual(filedTitles(s), ["nb1"], "only the 1 remaining of this release's budget of 2");
    assert.equal(c.state.selfFilingUsed, 2);
    assert.ok(saves > 0, "the charge is saved");
  });
  it("review SPEC-3 (#6444): a filing failure after a charged issue keeps the charge", async () => {
    const s = fakeSeam({ fins: [fin({ toFile: [{ id: "n1", title: "nb1", severity: "MEDIUM" }, { id: "b", title: "blocker", severity: "HIGH" }], confirmedIds: ["n1", "b"] })] });
    let n = 0;
    s.fileIssue = async ({ item }) => { s.log.push(["file", item.title]); return ++n === 1 ? 200 : null; };
    const c = ctx(s, {}, { config: { maxFiledNonBlocking: 2 } });
    const r = await reviewStep(c);
    assert.ok(r.blocked);
    assert.equal(c.state.selfFilingUsed, 1);
  });
});

describe("fix-forward (#6601)", () => {
  const dflt = (seam, steps = {}) => ctx(seam, steps, { config: {} });
  const blocked = { pr: 7, head: H1, verdict: "BLOCK DEPLOY", marker: "FORGE:GATE_FAILURE", blocking: [101], filed: [101], items: [{ id: "A", title: "leak", severity: "HIGH", blocking: true, filed: true }], ciFailing: 0 };
  it("fix-forward: a blocking finding is fixed and delta-reviewed without a recut", async () => {
    const s = fakeSeam({ heads: [H2] });
    let queued = 0, held = 0;
    s.queueBlockers = async () => { queued++; return { batch: "b" }; };
    s.holdReleasePr = async () => { held++; return { closed: true }; };
    const r = await fixStep(dflt(s, { review: { done: true, result: blocked } }));
    assert.equal(r.verdict, "APPROVE FOR DEPLOY");
    assert.deepEqual(s.log.filter((e) => ["fix-issue", "lane", "pre"].includes(e[0])).map((e) => e[0] === "pre" ? ["pre", e[1]] : e[0]), ["fix-issue", "lane", ["pre", H1]], "fix lane at once, then a delta review from the reviewed head only");
    assert.equal(queued + held, 0, "the release is neither queued nor held");
  });
  it("fix-forward: release.fix_forward false keeps the stop-at-blocker verdict", async () => {
    const s = fakeSeam({ heads: [H2] });
    const r = await fixStep(ctx(s, { review: { done: true, result: blocked } }, { config: { fixForward: false } }));
    assert.equal(r.held, true);
    assert.equal(s.log.filter((e) => e[0] === "lane").length, 0);
  });
  it("fix-forward: an empty panel is retried", async () => {
    const s = fakeSeam();
    let calls = 0;
    const total = (await s.pre({})).data.briefs.length + SPEC_PANEL.length;
    s.runAgent = async (a) => { s.agentCalls.push(a); if (calls++ < total) throw new Error("backend down"); return { text: "ok" }; };
    const r = await reviewStep(dflt(s));
    assert.equal(r.blocked, undefined);
    assert.equal(r.marker, "FORGE:GATE_PASS");
    assert.ok(s.agentCalls.filter((a) => a.role !== "release-test-gate").length > total, "the panel was dispatched again");
  });
  it("fix-forward: a head with a trusted verdict is not re-reviewed", async () => {
    const s = fakeSeam({ heads: [H1] });
    const prior = { pr: 7, head: H1, verdict: "APPROVE FOR DEPLOY", marker: "FORGE:GATE_PASS", filed: [], blocking: [] };
    const r = await reviewStep(dflt(s, { review: { done: true, result: prior } }));
    assert.deepEqual(r, prior);
    assert.equal(s.log.filter((e) => e[0] === "pre").length, 0);
    assert.equal(s.agentCalls.length, 0);
  });
  it("fix-forward: head move gets a delta pass instead of a block", async () => {
    const s = fakeSeam({ heads: [H2, H2, H2, H2] });
    const r = await reviewStep(dflt(s));
    assert.ok(!/moved during the review/.test(r.reason ?? ""), "not the one-pass block");
    assert.ok(s.log.filter((e) => e[0] === "pre").length >= 2, "a delta review ran");
  });
});

describe("#6850 release review keeps finding content and records drops", () => {
  it("finding body carries the finding text under ## Problem, never placeholders", () => {
    const b = buildFindingBody({ id: "BUG-2", title: "t", severity: "HIGH", file: "a.mjs", line: 4, text: "findGreenCut walks merge parents.", scenario: "a merge on staging picks a side branch" }, 7);
    assert.match(b, /## Problem\n\nfindGreenCut walks merge parents\./);
    assert.match(b, /side branch/);
    assert.doesNotMatch(b, /Root cause unknown/);
    assert.match(b, /## Affected Files/); assert.match(b, /## Acceptance Criteria/);
  });
  it("every unfiled finding is recorded with a reason in release state", async () => {
    const items = ["a", "b", "c"].map((id) => ({ id, title: `t${id}`, severity: "MEDIUM" }));
    const s = fakeSeam({ fins: [fin({ toFile: items, skipped: [{ id: "d", title: "td", action: "skip-dedup", dedup_of: 5 }], confirmedIds: ["a", "b", "c"] })] });
    const c = ctx(s, {}, { save: () => {} });
    const r = await reviewStep({ ...c, config: {} });
    assert.equal(r.blocked, undefined);
    const ids = c.state.reviewDrops.map((d) => d.id).sort();
    assert.deepEqual(ids, ["b", "c", "d"]);
    assert.ok(c.state.reviewDrops.every((d) => d.reason));
    assert.equal(c.state.reviewDrops.length + r.filed.length, 4);
  });
  it("pre-dispatch failure prints stderr reason", async () => {
    const s = fakeSeam();
    s.pre = async () => ({ code: 1, data: null, lines: ["PRs in staging→main bundle: " + "1 ".repeat(400), "review-staging-pre: git fetch origin main staging failed (fail closed)"] });
    const r = await reviewStep(ctx(s));
    assert.equal(r.blocked, true);
    assert.match(r.reason, /git fetch origin main staging failed/);
  });
});
