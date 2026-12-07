// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { tmpDir } from "../tests/_tmp.mjs";
import { runRelease, withStubs, readReleaseConfig, newReleaseId } from "./release.mjs";
import { parsePreflightConfig, markReadyStep, coStartCi, stagingHealthStep } from "./release-preflight.mjs";
import { fixStep } from "./release-review.mjs";

const DISK = [{ mount: "/", type: "ext4" }];
const REPO = "o/r", HEAD = "a".repeat(40);
const ok = async () => ({ ok: true });

/** io fake: `preflightOk(n)` decides the n-th host command run; gh answers just what the preflight steps ask. */
function fakeIo({ preflightOk = () => true, draft = true } = {}) {
  const calls = [], ran = [];
  return {
    calls, ran, now: () => 1_700_000_000_000, print() {}, sleep: async () => {},
    runningLanes: async () => [], batches: async () => [], setParallel: async () => {},
    rehearse: async (cmd) => { ran.push(cmd); return preflightOk(ran.length) ? { ok: true, code: 0, output: "" } : { ok: false, code: 1, output: "suite red" }; },
    gh: async (a) => {
      calls.push(a);
      const j = a.join(" ");
      if (a[0] === "api") return `${HEAD}\n`;
      if (a[0] === "pr" && a[1] === "list" && a.includes("open") && a.includes("--head")) return "[]";
      if (a[0] === "pr" && a[1] === "list") return "[]";
      if (a[0] === "pr" && a[1] === "create") return "https://github.com/o/r/pull/9";
      if (a[0] === "pr" && a[1] === "view") return JSON.stringify({ headRefOid: HEAD, headRefName: "release/x", isDraft: draft, state: "OPEN" });
      if (a[0] === "pr" && (a[1] === "ready" || a[1] === "edit")) return "";
      if (a[0] === "issue" && a[1] === "list") return "[]";
      if (a[0] === "issue" && a[1] === "create") return "https://github.com/o/r/issues/50";
      throw new Error(`unexpected gh ${j}`);
    },
  };
}
const run = (io, config, over = {}) => runRelease({ io, repo: REPO, root: tmpDir("rel-pf-"), mounts: DISK, id: newReleaseId(), opts: {}, config, branches: { staging: "staging", default: "main" }, steps: withStubs({ "ci-green": ok, review: ok, fixes: ok, promotion: ok, "post-merge": ok, ...over }) });
const CFG = readReleaseConfig("release:\n  preflight_command: npm test\n");

describe("release host preflight (#5277)", () => {
  it("parses the flat keys and is null when unset", () => {
    assert.equal(parsePreflightConfig({}), null);
    assert.deepEqual(parsePreflightConfig({ preflight_command: " make t ", preflight_timeout: "30", preflight_blocking: "false" }), { command: "make t", timeoutMs: 30000, blocking: false });
    assert.equal(CFG.preflight.command, "npm test");
    assert.equal("preflight" in readReleaseConfig(""), false);
  });

  it("R6: a failing preflight opens no PR, files one release-blocker and stops the release", async () => {
    const io = fakeIo({ preflightOk: () => false });
    const out = await run(io, CFG);
    assert.equal(out.status, "stopped");
    assert.equal(out.step, "host-preflight");
    assert.ok(!io.calls.some((a) => a[0] === "pr" && a[1] === "create"));
    const create = io.calls.find((a) => a[0] === "issue" && a[1] === "create");
    assert.ok(create.includes("release-blocker") && create.some((x) => x.includes("kind=preflight")));
  });

  it("R2/R6: a passing preflight opens the PR as a draft; unset opens it ready with no preflight work", async () => {
    const on = fakeIo();
    await run(on, CFG);
    assert.ok(on.calls.find((a) => a[0] === "pr" && a[1] === "create").includes("--draft"));
    const off = fakeIo();
    const out = await run(off, readReleaseConfig(""));
    assert.equal(out.status, "done");
    assert.ok(!off.calls.find((a) => a[0] === "pr" && a[1] === "create").includes("--draft"));
    assert.equal(off.ran.length, 0);
    assert.ok(!off.calls.some((a) => a[0] === "pr" && a[1] === "ready"));
  });

  it("R4/R7: the final preflight passes, then the draft is marked ready once, after review and fixes", async () => {
    const order = [];
    const io = fakeIo();
    const out = await run(io, CFG, { review: async () => { order.push("review"); return {}; }, fixes: async () => { order.push("fixes"); return {}; } });
    assert.equal(out.status, "done");
    assert.equal(io.calls.filter((a) => a[1] === "ready").length, 1);
    assert.deepEqual(order, ["review", "fixes"]);
    assert.ok(io.calls.findIndex((a) => a[1] === "create") < io.calls.findIndex((a) => a[1] === "ready"));
    assert.equal(io.ran.length, 2); // before the PR and before ready
  });

  it("R6: a head whose final preflight fails is not marked ready", async () => {
    const io = fakeIo({ preflightOk: (n) => n < 2 });
    const out = await run(io, CFG);
    assert.equal(out.step, "mark-ready");
    assert.equal(out.status, "stopped");
    assert.ok(!io.calls.some((a) => a[1] === "ready"));
  });

  it("an already-ready PR is not re-marked; non-blocking failures do not stop", async () => {
    const io = fakeIo({ draft: false });
    const r = await markReadyStep({ io, repo: REPO, config: CFG, state: { steps: { "release-pr": { result: { pr: 9 } } } } });
    assert.equal(r.ready, true);
    assert.ok(!io.calls.some((a) => a[1] === "ready"));
    const nb = fakeIo({ preflightOk: () => false });
    const r2 = await markReadyStep({ io: nb, repo: REPO, config: { preflight: { ...CFG.preflight, blocking: false } }, state: { steps: { "release-pr": { result: { pr: 9 } } } } });
    assert.equal(r2.stopped, undefined);
    assert.ok(nb.calls.some((a) => a[1] === "ready"));
  });

  it("R3: fixStep re-runs the preflight on the new head before the delta review, and a red one blocks", async () => {
    const mk = (pfOk) => {
      const io = fakeIo({ preflightOk: () => pfOk });
      const seam = {
        headOf: async () => HEAD, runLane: async () => ({ terminalReason: "merged" }), fileFixIssue: async () => 3, failedJobs: async () => [],
        calls: [],
      };
      return { io, seam, ctx: { io: Object.assign(io, { review: seam }), repo: REPO, def: "main", staging: "staging", config: { ...CFG, reviewFixes: true }, save() {}, state: { steps: { review: { result: { pr: 9, marker: "FORGE:GATE_FAILURE", verdict: "X", head: "b".repeat(40), blocking: [11], ciFailing: 0 } } } } } };
    };
    const red = mk(false);
    const out = await fixStep(red.ctx);
    assert.equal(out.blocked, true);
    assert.match(out.reason, /host preflight failed/);
    assert.equal(red.io.ran.length, 1);
  });
});

describe("co-start CI (#5567)", () => {
  it("unconfigured: zero writes (no gh call at all)", async () => {
    const calls = [];
    const r = await coStartCi({ io: { gh: async (a) => { calls.push(a); return "{}"; } }, repo: REPO, config: {} }, { pr: 9 });
    assert.deepEqual(r, { skipped: true });
    assert.deepEqual(calls, []);
  });
  it("configured: marks the draft ready and requests the full run on the same head", async () => {
    const calls = [];
    const gh = async (a) => { calls.push(a.join(" ")); return a[1] === "view" ? JSON.stringify({ headRefOid: HEAD, headRefName: "release/x", isDraft: true }) : ""; };
    const r = await coStartCi({ io: { gh }, repo: REPO, config: { fix: { coStart: true, fullRunWorkflow: "full.yml" } } }, { pr: 9 });
    assert.deepEqual(r, { ready: true, wasDraft: true, fullRun: true });
    assert.ok(calls.some((c) => c.startsWith("pr ready")) && calls.some((c) => c.startsWith("workflow run full.yml")));
  });
});

describe("staging-health gate (#6013)", () => {
  const checks = (list) => ({ ...fakeIo(), gh: async (a) => (a[1].includes("/check-runs") ? JSON.stringify(list) : `${HEAD}\n`) });
  const ctxOf = (io, config = {}) => ({ io, repo: REPO, staging: "staging", config });
  const red = [
    { name: "black", status: "completed", conclusion: "failure", text: "would reformat" },
    { name: "suite", status: "completed", conclusion: "failure", text: "ECONNRESET while pulling image" },
    { name: "lint", status: "completed", conclusion: "success", text: "" },
  ];

  it("#6284: staging version behind main refuses the cut naming the sync branch; equal or unreadable proceeds", async () => {
    const pkg = (v) => Buffer.from(JSON.stringify({ version: v })).toString("base64");
    const io = (stagingV) => ({ ...fakeIo(), gh: async (a) => (a[1].includes("contents/package.json") ? (a[1].endsWith("ref=main") ? pkg("1.10.0") : pkg(stagingV)) : a[1].includes("/check-runs") ? "[]" : `${HEAD}\n`) });
    const ctx = (v) => ({ ...ctxOf(io(v)), def: "main" });
    const r = await stagingHealthStep(ctx("1.9.0"));
    assert.match(r.refused, /chore\/sync-version-1\.10\.0/);
    assert.equal((await stagingHealthStep(ctx("1.10.0"))).ok, true);
    assert.equal((await stagingHealthStep({ ...ctxOf(checks([])), def: "main" })).ok, true);
  });
  it("works with the real synchronous gh (ghRunner returns a string or throws), not only an async mock", async () => {
    // the CLI's io.gh is synchronous; calling .then on its result crashed every release run
    const sync = (list, protectionThrows) => ({ ...fakeIo(), gh: (a) => {
      if (a[1].includes("/protection/")) { if (protectionThrows) throw new Error("gh api failed: HTTP 404"); return "[]"; }
      return a[1].includes("/check-runs") ? JSON.stringify(list) : `${HEAD}\n`;
    } });
    assert.equal((await stagingHealthStep(ctxOf(sync([])))).ok, true);
    const r = await stagingHealthStep(ctxOf(sync(red, true)));
    assert.ok(r.refused && /black/.test(r.refused));
  });
  it("refuses a red head naming every failed check with its cause", async () => {
    const r = await stagingHealthStep(ctxOf(checks(red)));
    assert.match(r.refused, /black \(regression\)/);
    assert.match(r.refused, /suite \(runner\)/);
    assert.equal(r.failed.length, 2);
  });
  it("#6482: a cancelled 0-step macOS job is refused with its annotation, as runner, not an unexplained regression", async () => {
    const list = [{ id: 77, name: "Shell Compatibility (macos-14)", status: "completed", conclusion: "cancelled", text: "" }];
    const io = { ...fakeIo(), gh: async (a) => (a[1].includes("/annotations") ? "The configuration 'macos-14-arm64-us-default' is not supported" : a[1].includes("/check-runs") ? JSON.stringify(list) : `${HEAD}\n`) };
    const r = await stagingHealthStep(ctxOf(io));
    assert.match(r.refused, /macos-14\) \(runner: The configuration 'macos-14-arm64-us-default' is not supported\)/);
    assert.equal(r.failed[0].cause, "runner");
    const plain = await stagingHealthStep(ctxOf({ ...fakeIo(), gh: async (a) => (a[1].includes("/annotations") ? "" : a[1].includes("/check-runs") ? JSON.stringify([{ id: 5, name: "t", status: "completed", conclusion: "failure", text: "assertion failed" }]) : `${HEAD}\n`) }));
    assert.doesNotMatch(plain.refused, /t \(regression:/, "no annotation read for a plain failure");
  });
  it("R3: names failed checks that lane merges do not require as a parity gap", async () => {
    const io = { ...fakeIo(), gh: async (a) => (a[1].includes("/check-runs") ? JSON.stringify(red) : a[1].includes("required_status_checks") ? JSON.stringify(["suite"]) : `${HEAD}\n`) };
    const r = await stagingHealthStep(ctxOf(io));
    assert.deepEqual(r.parityGap, ["black"]);
    assert.match(r.refused, /parity gap.*black/);
  });
  it("proceeds on green; refuses pending; override proceeds with a warning", async () => {
    assert.equal((await stagingHealthStep(ctxOf(checks([{ name: "a", status: "completed", conclusion: "success" }])))).ok, true);
    const pend = await stagingHealthStep(ctxOf(checks([{ name: "slow", status: "in_progress", conclusion: null }])));
    assert.match(pend.refused, /pending: slow/);
    const o = await stagingHealthStep(ctxOf(checks(red), { allowRedStaging: true }));
    assert.equal(o.ok, true);
    assert.match(o.warning, /allow_red_staging/);
    assert.equal(readReleaseConfig("release:\n  allow_red_staging: true\n").allowRedStaging, true);
  });
  it("N known failures resolve in 2 rounds: gate refuses once, then the cut proceeds", async () => {
    let fixed = false, cuts = 0;
    const io = { ...fakeIo(), gh: async (a) => (a[1].includes("/check-runs") ? JSON.stringify(fixed ? [] : red) : `${HEAD}\n`) };
    const one = await stagingHealthStep(ctxOf(io));
    assert.equal(one.failed.length, 2); // round 1: all failures named together, no snapshot cut
    fixed = true; // one batched fix merged
    if ((await stagingHealthStep(ctxOf(io))).ok) cuts++; // round 2
    assert.equal(cuts, 1);
  });
});

describe("ci.on_request at mark-ready (#6519)", () => {
  const OC = { label: "ci:run", trigger: "at_mark_ready", resignal: "draft_flip", marker: "CI not requested" };
  const names = (io) => io.calls.filter((a) => a[0] === "pr" && ["edit", "ready"].includes(a[1])).map((a) => a.slice(0, 2).concat(a.includes("--undo") ? ["--undo"] : []).join(" "));
  it("R2: the label goes on before the draft is marked ready, once, with no flip (the ready event is attempt 1)", async () => {
    const io = fakeIo();
    const out = await run(io, { ...CFG, onRequest: OC });
    assert.equal(out.status, "done");
    assert.deepEqual(names(io), ["pr edit", "pr ready"]);
    assert.ok(io.calls.find((a) => a[1] === "edit").includes("ci:run"));
    assert.ok(!io.calls.some((a) => a[0] === "run" && a[1] === "rerun"), "never a rerun (attempt=2)");
  });
  it("R9: an already-ready PR is re-signalled by a draft flip after the label", async () => {
    const io = fakeIo({ draft: false });
    await run(io, { ...CFG, onRequest: OC });
    assert.deepEqual(names(io), ["pr edit", "pr ready --undo", "pr ready"]);
  });
  it("R3: trigger manual stops at awaiting-ci-request, labels and readies nothing; a recorded request resumes it", async () => {
    const io = fakeIo();
    const cfg = { ...CFG, onRequest: { ...OC, trigger: "manual" } };
    const out = await run(io, cfg);
    assert.equal(out.status, "awaiting-ci-request");
    assert.match(out.reason, /--request-ci/);
    assert.deepEqual(names(io), []);
    const ctx = { io, repo: REPO, config: cfg, state: { id: "r1", ciRequested: true, steps: { "release-pr": { result: { pr: 9 } } } }, save() {} };
    const r = await markReadyStep(ctx);
    assert.equal(r.ready, true);
    assert.deepEqual(names(io), ["pr edit", "pr ready"]);
  });
  it("co-start: the label precedes the ready event there too", async () => {
    const io = fakeIo();
    const r = await coStartCi({ io, repo: REPO, state: { id: "r1", steps: {} }, config: { onRequest: OC, fix: { coStart: true } } }, { pr: 9 });
    assert.equal(r.ready, true);
    assert.deepEqual(names(io), ["pr edit", "pr ready"]);
  });
  it("P1: disabled (no onRequest) makes the identical calls: ready only, never an edit", async () => {
    const io = fakeIo();
    await run(io, CFG);
    assert.deepEqual(names(io), ["pr ready"]);
  });
});
