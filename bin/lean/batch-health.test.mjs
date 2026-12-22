// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../tests/_tmp.mjs";
import { openBatch } from "./batch.mjs";
import { DEFAULT_HEALTH, parseHealthConfig, rootsOf, evaluateHealth, formatAlert, runCheck, scheduleChecks, scheduleLine, runNotify, deliverAlert,
  resolvedOnGithub, recordRefusal, readRefusals, statusLines, REFUSAL_KEEP,
  evaluateDispatchStall, firstHourReport, writeFirstHour, readFirstHour, recordStallAlert, summaryLines, pauseIdleLines, statelessNeedsHuman, statelessOnGithub,
  DEFAULT_STALL_MIN, MAX_STALL_RECOVERIES, decideStallAction, diagnoseIdleAdmission, recordStallRecovery, readHealth, runningSplit, clearStaleStall, batchVerdict } from "./batch-health.mjs";

// #1 and #3 are roots; #2 depends on #1, #4 on #3.
const base = (results, extra = {}) => ({ order: [1, 2, 3, 4], deps: { 2: [1], 4: [3] }, results, running: {}, pending: [], ...extra });

describe("#5167 evaluateHealth", () => {
  it("roots are the issues with no in-batch dependency", () => {
    assert.deepEqual(rootsOf(base({})), [1, 3]);
    assert.deepEqual(rootsOf({ order: [5, 6], deps: { 6: [99] } }), [5, 6], "an out-of-batch dependency keeps a root");
  });

  it("all roots engine-error, the rest skipped: root-failed and terminal-share, with recovery commands", () => {
    const st = base({ 1: { outcome: "engine-error" }, 2: { outcome: "skipped" }, 3: { outcome: "engine-error" }, 4: { outcome: "skipped" } });
    const h = evaluateHealth(st, { batchId: "b1", repo: "o/r" });
    assert.equal(h.healthy, false);
    assert.deepEqual(h.causes.map((c) => c.code), ["root-failed", "terminal-share"]);
    assert.deepEqual(h.causes[0].issues, [1, 3]);
    assert.match(h.causes[1].detail, /4\/4 rows ended non-merged \(2 engine-error, 2 skipped\), 0 merged/);
    assert.ok(h.recovery.includes(`forgedock orchestrate --requeue b1 1 3 2 4 --reason "batch unhealthy"`), h.recovery.join("\n"));
    assert.ok(h.recovery.includes("forgedock orchestrate --cancel b1") && h.recovery.includes("forgedock status --batch b1"));
    const text = formatAlert({ batchId: "b1", checkpoint: "T+15", health: h });
    assert.match(text, /^BATCH UNHEALTHY b1 \(T\+15\)\n {2}cause: root-failed: root #1 engine-error, #3 engine-error \[#1, #3\]/);
    assert.match(text, /\n {2}recovery:\n {4}forgedock orchestrate --requeue b1 1 3 2 4/);
  });

  it("a healthy batch (running, merged, or a requeued row waiting again) has no cause", () => {
    assert.deepEqual(evaluateHealth(base({ 1: { outcome: "merged" } }, { running: { 3: {} }, pending: [2, 4] })), { healthy: true, causes: [], recovery: [] });
    assert.equal(evaluateHealth(base({ 1: { outcome: "merged" }, 2: { outcome: "merged" }, 3: { outcome: "invalid" }, 4: { outcome: "decomposed" } })).healthy, true);
    assert.equal(evaluateHealth(base({ 1: { outcome: "engine-error" } }, { running: { 1: {} } })).healthy, true, "a relaunched root is running");
    assert.equal(evaluateHealth(base({}, { phase: "setup", pending: [1, 2, 3, 4] })).healthy, true, "setup is not a stall");
  });

  it("terminal-share needs 0 merged and the configured share; root_failed: false turns that cause off", () => {
    const st = base({ 2: { outcome: "needs-human" }, 4: { outcome: "held" }, 1: { outcome: "merged" } }, { running: { 3: {} }, pending: [4] });
    assert.equal(evaluateHealth(st).healthy, true, "one merge keeps the share cause off");
    const st2 = base({ 2: { outcome: "needs-human" }, 4: { outcome: "held" } }, { running: { 1: {}, 3: {} }, pending: [4] });
    assert.deepEqual(evaluateHealth(st2).causes.map((c) => c.code), ["terminal-share"], "held counts even though it stays pending");
    assert.equal(evaluateHealth(st2, { config: { ...DEFAULT_HEALTH, terminalShare: 0.75 } }).healthy, true);
    const st3 = base({ 1: { outcome: "engine-error" } }, { running: { 3: {} }, pending: [2, 4] });
    assert.equal(evaluateHealth(st3, { config: { ...DEFAULT_HEALTH, rootFailed: false } }).healthy, true);
  });

  it("stalled: 0 running with pending, operator-held issues excepted", () => {
    const st = base({ 1: { outcome: "merged" } }, { pending: [2, 3, 4] });
    const h = evaluateHealth(st, { batchId: "b2" });
    assert.deepEqual(h.causes.map((c) => [c.code, c.issues]), [["stalled", [2, 3, 4]]]);
    assert.ok(h.recovery.includes("forgedock orchestrate --resume b2"));
    assert.equal(evaluateHealth(st, { held: [2, 3, 4] }).healthy, true);
    assert.equal(evaluateHealth({ ...st, cancelled: true }).healthy, true);
  });

  it("a refused launch is unhealthy with the merge-or-force relaunch", () => {
    const h = evaluateHealth(null, { refused: { issues: [7], message: "parallel milestone start refused: #7 depends on #9" }, repo: "o/r" });
    assert.deepEqual(h.causes.map((c) => c.code), ["refused"]);
    assert.deepEqual(h.recovery, ["merge the unmet dependencies, then: forgedock orchestrate 7 --repo o/r", `forgedock orchestrate 7 --repo o/r --force "<why the unmet dependencies are acceptable>"`]);
  });
});

describe("#5167 config", () => {
  it("defaults, and orchestrate.health.* (flattened) plus notify.command", () => {
    assert.deepEqual(parseHealthConfig(null), { ...DEFAULT_HEALTH, checksMin: [15, 60] });
    const c = parseHealthConfig({ orchestrate: { root_failed: "false", terminal_share: "0.4", stalled: "false", issue: "#12", checks_min: "[10, 30]" }, notify: { command: "curl -d @- x" } });
    assert.deepEqual(c, { rootFailed: false, terminalShare: 0.4, stalled: false, checksMin: [10, 30], issue: 12, notifyCommand: "curl -d @- x" });
    assert.equal(parseHealthConfig({ orchestrate: { terminal_share: "2" } }).terminalShare, 0.5, "out of range keeps the default");
  });
});

describe("#5167 checkpoints, alert-once and persistence", () => {
  const mkBatch = (state) => {
    const root = tmpDir("bh-"), b = openBatch(root, "b20260101-000000-1");
    mkdirSync(b.dir, { recursive: true });
    b.writePlan({ v: 1, id: b.id, argv: ["1"], created: "2026-01-01T00:00:00.000Z" });
    b.store.save(state);
    return { root, b };
  };
  const bad = base({ 1: { outcome: "engine-error" }, 2: { outcome: "skipped" }, 3: { outcome: "engine-error" }, 4: { outcome: "skipped" } });

  it("the first unhealthy check alerts; later checks and a restart do not alert again", async () => {
    const { root, b } = mkBatch(bad), alerts = [];
    const alert = async (t) => { alerts.push(t); };
    const r1 = await runCheck({ batch: b, checkpoint: "T+15", alert, now: () => Date.parse("2026-01-01T00:15:00Z") });
    const r2 = await runCheck({ batch: openBatch(root, b.id), checkpoint: "T+60", alert });
    await runCheck({ batch: b, checkpoint: "end", alert });
    assert.deepEqual([r1.alerted, r2.alerted, alerts.length], [true, false, 1]);
    const h = JSON.parse(readFileSync(join(b.dir, "health.json"), "utf8"));
    assert.equal(h.alertedAt, "2026-01-01T00:15:00.000Z");
    assert.deepEqual(Object.keys(h.checks), ["T+15", "T+60", "end"]);
    assert.match(statusLines(root, { now: Date.parse("2026-01-01T01:00:00Z") }).join("\n"), /BATCH UNHEALTHY b20260101-000000-1 \(since 2026-01-01T00:15:00.000Z\): root #1 engine-error/);
    const one = statusLines(root, { batch: b.id }).join("\n");
    assert.match(one, /UNHEALTHY since/);
    assert.match(one, /forgedock orchestrate --cancel b20260101-000000-1/);
  });

  it("#5859 agent restart event is shown by status --batch with its requeued count, not as a health cause", () => {
    const { root, b } = mkBatch(base({ 1: { outcome: "merged" } }, { agentRestarts: [{ agent: "legion", at: "2026-01-01T00:05:00.000Z", last: 0, lanes: [1, 2, 3], requeued: 3, closed: true }] }));
    const lines = statusLines(root, { batch: b.id });
    assert.ok(lines.includes("  agent legion restarted at 2026-01-01T00:05:00.000Z; 3 lanes requeued (sandbox.lost)"), lines.join("\n"));
    assert.equal(statusLines(root).length, 0, "not an unhealthy batch");
    const { root: r2, b: b2 } = mkBatch(base({ 1: { outcome: "merged" } }));
    assert.ok(!statusLines(r2, { batch: b2.id }).some((l) => /restarted/.test(l)), "older state without the field");
  });

  it("a healthy check records no alert, and a throwing channel never escapes", async () => {
    const { b, root } = mkBatch(base({ 1: { outcome: "merged" } }, { running: { 3: {} }, pending: [2, 4] }));
    const r = await runCheck({ batch: b, checkpoint: "T+15", alert: async () => { throw new Error("x"); } });
    assert.equal(r.healthy, true);
    assert.equal(statusLines(root).length, 0);
    assert.match(statusLines(root, { batch: b.id })[0], /healthy at T\+15/);
    b.store.save(bad);
    const r2 = await runCheck({ batch: b, checkpoint: "T+60", alert: async () => { throw new Error("gh down"); } });
    assert.equal(r2.alerted, true);
  });

  it("scheduleChecks arms only the checkpoints health.json has not recorded, relative to created", () => {
    const { b } = mkBatch(bad);
    writeFileSync(join(b.dir, "health.json"), JSON.stringify({ checks: { "T+15": "x" } }));
    const armed = [];
    const created = Date.parse("2026-01-01T00:00:00Z");
    const s = scheduleChecks({ batch: b, created, now: () => created + 20 * 60000, setTimer: (fn, ms) => { armed.push(ms); return 1; }, clearTimer: () => armed.push("cleared"), check: () => {} });
    s.cancel();
    assert.deepEqual(armed, [40 * 60000, "cleared"]);
    assert.equal(scheduleLine("b9", created), "health checks: T+15 00:15Z, T+60 01:00Z, and at batch end; forgedock status --batch b9");
  });
});

describe("#5167 channels and refusals", () => {
  it("runNotify pipes the alert JSON and env to the shell command; failures are returned", async () => {
    const out = join(tmpDir("bh-n-"), "got");
    const ok = await runNotify(`cat > ${out}; echo "$FORGEDOCK_ALERT $FORGEDOCK_ALERT_BATCH" >> ${out}`, { batch: "b1", text: "t" });
    assert.deepEqual(ok, { ok: true });
    const got = readFileSync(out, "utf8").split("\n");
    assert.equal(JSON.parse(got[0]).batch, "b1");
    assert.equal(got[1], "BATCH_UNHEALTHY b1");
    assert.deepEqual(await runNotify("exit 3", { batch: "b1" }), { ok: false, error: "exit 3" });
    assert.equal((await runNotify("sleep 5", {}, { timeoutMs: 50 })).ok, false);
  });

  it("deliverAlert comments on the configured issue, else the epics, and reports failed channels", async () => {
    const calls = [], lines = [];
    const sink = { line: (l) => lines.push(l) };
    await deliverAlert({ text: "BATCH UNHEALTHY b1", batchId: "b1", sink, gh: async (a) => { calls.push(a[2]); }, repo: "o/r", epics: [5, 6, 5] });
    await deliverAlert({ text: "BATCH UNHEALTHY b1", batchId: "b1", sink, gh: async (a) => { calls.push(a[2]); throw new Error("403"); }, repo: "o/r", config: { ...DEFAULT_HEALTH, issue: 9, notifyCommand: "x" }, epics: [5], notify: async () => ({ ok: false, error: "exit 1" }) });
    assert.deepEqual(calls, ["5", "6", "9"]);
    assert.deepEqual(lines.filter((l) => /^health:/.test(l)), ["health: comment on #9 failed (403)", "health: notify.command failed (exit 1)"]);
  });

  it("refusals are kept under the batch root, pruned, and shown by status for a day", () => {
    const root = tmpDir("bh-r-");
    for (let i = 0; i < REFUSAL_KEEP + 3; i++) recordRefusal(root, { at: new Date(Date.parse("2026-01-01T00:00:00Z") + i * 1000).toISOString(), issues: [7], message: `refused ${i}` });
    assert.equal(readRefusals(root, { maxAgeMs: Infinity }).length, REFUSAL_KEEP);
    const now = Date.parse("2026-01-01T01:00:00Z");
    assert.match(statusLines(root, { now }).at(-1), /^ {2}LAUNCH REFUSED 2026-01-01T00:00:22.000Z: refused 22$/);
    assert.equal(statusLines(root, { now: now + 2 * 86400000 }).length, 0);
    assert.ok(existsSync(join(root, "refusals.json")));
  });
});

describe("#5243 health re-reads GitHub before declaring root-failed", () => {
  const st = base({ 1: { outcome: "needs-human" }, 2: { outcome: "skipped" }, 3: { outcome: "merged" }, 4: { outcome: "merged" } });
  const mkBatch = () => { const dir = tmpDir("bh5243-"); return { id: "b1", dir, store: { load: () => st } }; };

  it("a root merged by hand is resolved: healthy, no requeue suggestion", async () => {
    const r = await runCheck({ batch: mkBatch(), checkpoint: "T+60", resolve: async (c) => c.map((x) => x.issue) });
    assert.equal(r.healthy, true);
    assert.equal(r.alerted, false);
    assert.ok(!r.recovery.some((x) => /requeue/.test(x)));
  });

  it("an unresolved root, or a failing resolver, still alerts with the requeue command", async () => {
    for (const resolve of [async () => [], async () => { throw new Error("gh down"); }]) {
      const r = await runCheck({ batch: mkBatch(), checkpoint: "T+60", resolve });
      assert.equal(r.healthy, false);
      assert.ok(r.recovery.some((x) => /--requeue b1 1/.test(x)));
    }
  });

  it("resolvedOnGithub: closed with merged PR, or needs-human label removed with a FORGE:DECISION", async () => {
    const views = {
      1: { state: "CLOSED", labels: [], comments: [], closedByPullRequestsReferences: [{ number: 9 }] },
      2: { state: "CLOSED", labels: [], comments: [], closedByPullRequestsReferences: [{ number: 10 }] },
      3: { state: "OPEN", labels: [], comments: [{ body: "<!-- FORGE:DECISION x -->" }] },
      4: { state: "OPEN", labels: [{ name: "needs-human" }], comments: [{ body: "<!-- FORGE:DECISION x -->" }] },
      5: { state: "OPEN", labels: [], comments: [] },
    };
    const gh = async (a) => { if (a[0] === "pr") return JSON.stringify({ state: a[2] === "9" ? "MERGED" : "CLOSED" }); if (a[2] === "6") throw new Error("boom"); return JSON.stringify(views[a[2]]); };
    const cands = [1, 2, 3, 4, 5, 6].map((issue) => ({ issue, outcome: "needs-human" }));
    assert.deepEqual(await resolvedOnGithub(cands, gh, "o/r"), [1, 3]);
  });
});

describe("#5314 dispatch stall and first-hour report", () => {
  const NOW = 10_000_000, MIN = 60000;
  const st = (extra = {}) => ({ order: [1, 2, 3], deps: { 3: [1] }, results: { 1: { outcome: "merged" } }, running: {}, pending: [2, 3], parallel: 2, ...extra });
  const stall = (state, o = {}) => evaluateDispatchStall(state, { lastProgressMs: NOW - 12 * MIN, now: NOW, windowMin: 10, ...o });

  it("#6800: an issue claimed by an open PR is not a stalled runner", () => {
    assert.equal(stall(st({ claimed: { 2: { pr: 9 }, 3: { pr: 9 } } }), { hosted: true }), null);
    assert.deepEqual(stall(st({ claimed: { 2: { pr: 9 } } }), { hosted: true }).ready, [3]);
  });

  it("#6572: owned wait is not a stall (batch.owned / lease.held), and an unowned ready issue still is", () => {
    assert.equal(stall(st({ ownedWaits: { 2: { code: "batch.owned", count: 3 }, 3: { code: "lease.held", count: 1 } } }), { hosted: true }), null);
    assert.deepEqual(stall(st({ ownedWaits: { 2: { code: "batch.owned", count: 1 } } }), { hosted: true }).ready, [3]);
    assert.ok(stall(st(), { hosted: true }), "no owned wait: still a stall");
  });

  it("#6799 a claimed pending issue is not a dispatch stall; an unclaimed one is", () => {
    assert.equal(stall(st({ claimed: { 2: { pr: 41 }, 3: { pr: 41 } } }), { hosted: true }), null);
    assert.deepEqual(stall(st({ claimed: { 2: { pr: 41 } } }), { hosted: true }).ready, [3]);
    assert.equal(stall(st({ results: { 1: { outcome: "merged" }, 2: { outcome: "deferred", code: "claimed.open_pr" }, 3: { outcome: "deferred", code: "claimed.open_pr" } } }), { hosted: true }), null);
  });

  it("#6572: a hosted batch is re-hosted at most once per 30 min, flagged capped", () => {
    const stl = stall(st(), { hosted: true });
    const rec = (agoMin) => ({ sig: "2", at: new Date(NOW - agoMin * MIN).toISOString(), action: "rehost", count: 1 });
    const early = decideStallAction(stl, { recovery: rec(20), hosted: true, now: NOW, windowMin: 3 });
    assert.deepEqual([early.action, early.capped], ["wait", true]);
    assert.equal(decideStallAction(stl, { recovery: rec(31), hosted: true, now: NOW, windowMin: 3 }).action, "rehost");
  });

  it("#5745: gates name the preflight check holding admission; without gates the detail is unchanged", () => {
    const plain = stall(st());
    assert.equal(plain.gates, undefined); assert.ok(!plain.detail.includes("admission held by"));
    const r = stall(st(), { hosted: true, gates: [{ code: "preflight.pool_version", detail: "agent legion runs image version 2.0.0, CLI is 1.61.1" }] });
    assert.deepEqual(r.gates, ["preflight.pool_version"]);
    assert.ok(r.detail.startsWith(plain.detail.replace("no runner hosts the batch", "the runner is alive but not dispatching")));
    assert.match(r.detail, /admission held by preflight\.pool_version: agent legion runs image version 2\.0\.0/);
    assert.equal(stall(st(), { gates: [] }).detail, plain.detail);
  });

  it("#7017: a hold the runner saved in the state is named in the stall", () => {
    const r = stall({ ...st(), admissionHold: { code: "base.probe_pending", detail: "waiting for the base check" } }, { hosted: true });
    assert.deepEqual(r.gates, ["base.probe_pending"]);
    assert.match(r.detail, /admission held by base\.probe_pending: waiting for the base check/);
  });

  it("ready pending issues, a free lane and no progress for the window: stalled, naming the batch's ready issues and who hosts", () => {
    const r = stall(st());
    assert.equal(r.code, "dispatch-stalled");
    assert.deepEqual(r.ready, [2, 3]);
    assert.match(r.detail, /no runner hosts the batch/);
    assert.match(stall(st(), { hosted: true }).detail, /runner is alive but not dispatching/);
  });

  it("not stalled: recent progress, full lanes, held, retry-at ahead, unmet dependency, cancelled, reported, tripped breaker", () => {
    assert.equal(stall(st(), { lastProgressMs: NOW - 2 * MIN }), null);
    assert.equal(stall(st({ running: { 9: {} }, parallel: 1 })), null);
    assert.equal(stall(st(), { held: [2, 3] }), null);
    assert.equal(stall(st({ notBefore: { 2: NOW + MIN, 3: NOW + MIN } })), null);
    assert.deepEqual(stall(st({ results: {} }))?.ready, [2], "#3 waits on #1");
    assert.equal(stall(st(), { cancelled: true }), null);
    assert.equal(stall(st(), { reported: true }), null);
    assert.equal(stall(st({ breaker: { errors: 3 } })), null);
    assert.equal(stall(st(), { lastProgressMs: null }), null);
  });

  it("the first-hour report counts dispatched / running / merged / stuck with reasons, is written once, and reaches summaryLines", () => {
    const root = tmpDir("first-hour-"), b = openBatch(root, "b1");
    b.writePlan({ daemon: true, repo: "o/r" });
    const state = st({ running: { 2: {} }, pending: [3], results: { 1: { outcome: "merged" } } });
    b.store.save(state);
    const rep = firstHourReport(state, { batchId: "b1", now: NOW, held: [3] });
    assert.deepEqual(rep.counts, { total: 3, dispatched: 2, running: 1, merged: 1, stuck: 1 });
    assert.match(rep.summary, /2\/3 dispatched, 1 running, 1 merged, 1 stuck \(#3 held\)/);
    assert.equal(writeFirstHour(b, rep), true);
    assert.equal(writeFirstHour(b, rep), false, "once per batch");
    assert.equal(readFirstHour(b.dir).summary, rep.summary);
    assert.match(readFileSync(join(b.dir, "batch.log"), "utf8"), /first hour: 2\/3 dispatched/);
    assert.ok(summaryLines(root, { now: NOW }).some((l) => l.includes("batch b1: first hour")));
  });

  it("#6696: summaryLines shows PAUSED with its since time for a paused batch", () => {
    const root = tmpDir("pause-line-"), b = openBatch(root, "b1");
    b.writePlan({ daemon: true, repo: "o/r" });
    const rec = b.setPause({ owner: "op@h", reason: "release cut" });
    assert.ok(summaryLines(root, { now: NOW }).some((l) => l.includes(`PAUSED since ${rec.since}`) && /release cut/.test(l)));
    b.clearPause();
    assert.ok(!summaryLines(root, { now: NOW }).some((l) => /PAUSED/.test(l)), "no line once unpaused");
  });

  it("#6696: pauseIdleLines shows PAUSED and runner idle since, and nothing for a fresh unpaused batch", () => {
    const root = tmpDir("pause-idle-"), b = openBatch(root, "b1");
    b.writePlan({ daemon: true, repo: "o/r" });
    b.store.save({ v: 1, order: [1], results: {}, running: {}, pending: [1], parallel: 2 });
    assert.deepEqual(pauseIdleLines(b, { now: Date.now() }), [], "fresh and unpaused");
    const rec = b.setPause({ owner: "op@h", reason: "release cut" });
    const later = Date.now() + 30 * 60000;
    const l = pauseIdleLines(b, { now: later });
    assert.ok(l.some((x) => x.startsWith(`PAUSED since ${rec.since}`) && /release cut/.test(x)));
    assert.ok(l.some((x) => /^runner idle since \d{4}-.* \(no progress for 3\d min\)/.test(x)));
  });

  it("recordStallAlert raises one needs-you item per ready set and statusLines shows it", () => {
    const root = tmpDir("stall-alert-"), b = openBatch(root, "b1");
    b.writePlan({ daemon: true, repo: "o/r" });
    const s1 = stall(st());
    assert.equal(recordStallAlert(b, s1, { now: NOW }), true);
    assert.equal(recordStallAlert(b, s1, { now: NOW }), false);
    assert.equal(recordStallAlert(b, { ...s1, ready: [2] }, { now: NOW }), true, "a different ready set is a new item");
    assert.ok(statusLines(root, { now: Date.now() }).some((l) => /BATCH UNHEALTHY b1/.test(l) || /dispatch-stalled/.test(l)));
    assert.ok(summaryLines(root, { now: Date.parse(new Date(NOW).toISOString()) }).some((l) => /DISPATCH STALLED/.test(l)));
  });
});

describe("#5806 setup/dispatch stall: 3-min threshold, one auto-recovery, then an alert with the probed cause", () => {
  const NOW = 10_000_000, MIN = 60000;
  const setupState = { phase: "setup", setup: { read: 0, total: 4 }, order: [1, 2, 3, 4], deps: {}, results: {}, running: {}, pending: [1, 2, 3, 4], parallel: 4 };
  const at = (idle, o = {}) => evaluateDispatchStall(setupState, { lastProgressMs: NOW - idle * MIN, now: NOW, ...o });

  it("the default window is 3 min: a batch stuck in setup is a stall at 3 min, not at 2, and the detail says so", () => {
    assert.equal(DEFAULT_STALL_MIN, 3);
    assert.equal(at(2), null);
    const s = at(3);
    assert.equal(s.code, "dispatch-stalled");
    assert.equal(s.setup, true);
    assert.match(s.detail, /no progress for 3 min \(stuck in setup, 0\/4 issues read\)/);
    assert.equal(at(3, { windowMin: 10 }), null, "the window stays configurable (FORGEDOCK_SCHEDD_STALL_MIN)");
  });

  it("first stall of a ready set: resume an unhosted batch, restart the daemon for a wedged hosted one", () => {
    const s = at(4);
    assert.deepEqual(decideStallAction(s, { hosted: false }), { action: "resume", sig: "1,2,3,4", cause: null });
    assert.equal(decideStallAction(s, { hosted: true, probe: { ok: true, detail: "batch env PATH resolves gh, git, node" } }).action, "rehost");
  });

  it("a broken batch env alerts at once with the probed cause (no futile recovery)", () => {
    const d = decideStallAction(at(4), { probe: { ok: false, missing: ["gh", "git"], detail: "gh, git not resolvable on the batch env PATH (1 entry: /bogus)" } });
    assert.equal(d.action, "alert");
    assert.match(d.cause, /batch env: gh, git not resolvable on the batch env PATH \(1 entry: \/bogus\)/);
  });

  it("a recovery is recorded (health.json + FORGE:DECISION in batch.log); a repeat waits out the backoff, then is recovered again (#6082)", () => {
    const root = tmpDir("stall-recover-"), b = openBatch(root, "b1");
    b.writePlan({ daemon: true, repo: "o/r" });
    const s = at(4), ok = { ok: true, detail: "batch env PATH resolves gh, git, node" };
    const text = recordStallRecovery(b, s, { action: "resume", now: NOW });
    assert.match(text, /^FORGE:DECISION batch b1 stall-recovery: resume the batch/);
    assert.match(readFileSync(join(b.dir, "batch.log"), "utf8"), /FORGE:DECISION batch b1 stall-recovery/);
    const rec = readHealth(b.dir).stallRecovery;
    assert.deepEqual([rec.sig, rec.action, rec.count], ["1,2,3,4", "resume", 1]);
    // the daemon restarted meanwhile: the decision reads health.json, not memory
    const early = decideStallAction(s, { recovery: rec, hosted: true, probe: ok, now: NOW + 60_000 });
    assert.equal(early.action, "wait", "inside the backoff nothing acts and nothing alerts");
    const later = decideStallAction(s, { recovery: rec, hosted: true, probe: ok, now: NOW + 31 * 60_000 }); // #6572: re-host is capped at one per 30 min
    assert.equal(later.action, "rehost", "the same stall persisting past the backoff is healed again, no operator");
    assert.equal(decideStallAction(s, { recovery: { ...rec, count: 3 }, hosted: false, now: NOW + 3 * 3600_000 }).action, "resume");
  });

  it("a pool-capacity stall only waits: no recovery, no alert (#6082)", () => {
    const s = { code: "pool-capacity", reason: "pool full", ready: [1], detail: "waiting on pool capacity" };
    assert.equal(decideStallAction(s, { hosted: true }).action, "wait");
    assert.equal(decideStallAction(s, { hosted: false, recovery: { sig: "1", at: "x", action: "resume", count: MAX_STALL_RECOVERIES } }).action, "wait");
  });

  it("an alert names the stall code, not always dispatch-stalled (#6082)", () => {
    const root = tmpDir("stall-code-"), b = openBatch(root, "b1");
    b.writePlan({ daemon: true, repo: "o/r" });
    recordStallAlert(b, { ...at(4), code: "pool-capacity" }, { now: NOW });
    assert.match(readHealth(b.dir).alert, /BATCH UNHEALTHY b1 \(pool-capacity\)/);
  });

  it("a batch that spent MAX_STALL_RECOVERIES alerts even on a new ready set", () => {
    const d = decideStallAction(at(4), { recovery: { sig: "9", at: "x", action: "resume", count: MAX_STALL_RECOVERIES } });
    assert.equal(d.action, "alert");
    assert.match(d.cause, /auto-recoveries already spent/);
  });
});

describe("#5466 statelessNeedsHuman", () => {
  const nh = ["<!-- FORGE:NEEDS_HUMAN -->\nx"];
  it("flags an open issue with a NEEDS_HUMAN comment and no state label", () => {
    assert.deepEqual(statelessNeedsHuman([
      { number: 1, state: "OPEN", labels: ["bug"], comments: nh },
      { number: 2, state: "OPEN", labels: ["parked:ci.red"], comments: nh },
      { number: 3, state: "OPEN", labels: ["needs-human"], comments: nh },
      { number: 4, state: "CLOSED", labels: [], comments: nh },
      { number: 5, state: "OPEN", labels: [], comments: ["hello"] },
    ]), [1]);
  });
});

describe("#5466 stateless issues surface in the batch health check", () => {
  it("evaluateHealth reports a stateless cause; statelessOnGithub reads labels and comments", async () => {
    const h = evaluateHealth(base({ 1: { outcome: "merged" } }), { stateless: [2] });
    assert.equal(h.healthy, false);
    assert.equal(h.causes[0].code, "stateless");
    const gh = async (a) => JSON.stringify(a[2] === "1" ? { state: "OPEN", labels: [], comments: [{ body: "<!-- FORGE:NEEDS_HUMAN -->" }] } : { state: "OPEN", labels: [{ name: "needs-human" }], comments: [{ body: "<!-- FORGE:NEEDS_HUMAN -->" }] });
    const ended = { 1: { outcome: "needs-human" }, 2: { outcome: "needs-human" } };
    assert.deepEqual(await statelessOnGithub({ order: [1, 2], results: ended }, gh, "o/r"), [1]);
  });
  it("#5592: a requeued (pending), running, merged or result-less issue is not stateless: its labels were cleared on purpose", async () => {
    const gh = async () => JSON.stringify({ state: "OPEN", labels: [], comments: [{ body: "<!-- FORGE:NEEDS_HUMAN -->\nold run" }] });
    const st = { order: [1, 2, 3, 4, 5], results: { 1: { outcome: "needs-human" }, 2: { outcome: "needs-human" }, 3: { outcome: "needs-human" }, 4: { outcome: "merged" } }, pending: [2], running: { 3: {} } };
    assert.deepEqual(await statelessOnGithub(st, gh, "o/r"), [1], "only the row that ended parked, with no label, is flagged");
  });
});

describe("#5469: holds in health and the first-hour report", () => {
  const since = (h) => new Date(Date.now() - h * 3600000).toISOString();
  it("#5469: a hold older than holdHours is a stale-hold cause; a recent or legacy hold is not", () => {
    const st = base({ 1: { outcome: "merged" } }, { pending: [3], running: { 4: {} } });
    const stale = evaluateHealth(st, { held: [3], holdInfo: { 3: { owner: "op@h", since: since(5) } }, batchId: "b1" });
    assert.equal(stale.healthy, false);
    assert.deepEqual(stale.causes.map((c) => c.code), ["stale-hold"]);
    assert.match(stale.causes[0].detail, /#3 \(op@h, since /);
    assert.equal(evaluateHealth(st, { held: [3], holdInfo: { 3: { owner: "op@h", since: since(1) } } }).healthy, true);
    assert.equal(evaluateHealth(st, { held: [3] }).healthy, true, "a legacy hold has no age");
  });
  it("the first-hour report lists a held issue as held (owner, since)", () => {
    const rep = firstHourReport(base({}, { pending: [3] }), { batchId: "b1", held: [3], holdInfo: { 3: { owner: "op@h", since: "2026-11-11T00:00:00.000Z" } } });
    assert.match(rep.summary, /#3 held \(op@h, since 2026-11-11T00:00:00.000Z\)/);
  });
});

describe("#5938 stall verdict is re-evaluated: full K, recovery lanes, pool capacity, clear", () => {
  const NOW = 10_000_000, MIN = 60000;
  const st = (extra = {}) => ({ order: [1, 2, 3], deps: {}, results: {}, running: {}, pending: [1, 2, 3], parallel: 2, ...extra });
  const stall = (state, o = {}) => evaluateDispatchStall(state, { lastProgressMs: NOW - 12 * MIN, now: NOW, windowMin: 10, ...o });

  it("running == K with ready pending issues is healthy", () => {
    assert.equal(stall(st({ running: { 1: { remote: true }, 2: {} } })), null);
  });
  it("a pending issue with a running record (recovery lane) is not ready", () => {
    const r = stall(st({ running: { 1: {} }, pending: [1, 2] }));
    assert.deepEqual(r.ready, [2]);
    assert.equal(stall(st({ running: { 1: {} }, pending: [1], parallel: 2 })), null);
  });
  it("the detail names running/K with the local/remote split", () => {
    const r = stall(st({ running: { 1: { remote: true } }, pending: [2, 3] }));
    assert.match(r.detail, /running 1\/2 \(local 0, remote 1\)/);
    assert.deepEqual(runningSplit(st({ running: { 1: {}, 2: { remote: true } } })), { running: 2, k: 2, local: 1, remote: 1, text: "running 2/2 (local 1, remote 1)" });
  });
  it("pool capacity deferrals report pool-capacity naming the pool's reason", () => {
    const reason = "host_disk_free 10.8 GB < floor 25 + 3.5/sandbox";
    const r = stall(st({ pending: [2, 3], capReasons: { 2: reason, 3: reason } }));
    assert.equal(r.code, "pool-capacity");
    assert.ok(r.detail.includes(reason));
    assert.equal(stall(st({ pending: [2, 3], capReasons: { 2: reason } })).code, "dispatch-stalled", "one unblocked ready issue keeps the stall");
  });
  it("clearStaleStall removes the stored stall and logs STALL CLEARED; summaryLines skips a stall that no longer holds", () => {
    const root = tmpDir("stall-clear-"), b = openBatch(root, "b1");
    b.writePlan({ daemon: true, repo: "o/r" });
    recordStallAlert(b, stall(st()), { now: NOW });
    assert.equal(clearStaleStall(b, { now: NOW }), true);
    assert.equal(readHealth(b.dir).stall, undefined);
    assert.match(readFileSync(join(b.dir, "batch.log"), "utf8"), /STALL CLEARED/);
    assert.equal(clearStaleStall(b, { now: NOW }), false);
    recordStallAlert(b, stall(st()), { now: NOW });
    b.store.save(st({ running: { 1: {}, 2: {} } }));
    assert.ok(!summaryLines(root, { now: NOW }).some((l) => /DISPATCH STALLED/.test(l)));
  });
  it("batchVerdict: healthy, stalled -> action, stalled -> no action", () => {
    const s = stall(st());
    assert.equal(batchVerdict("b1", null), "batch b1: healthy");
    assert.match(batchVerdict("b1", s, { action: "resume" }, { acted: true }), /stalled -> action resume/);
    assert.match(batchVerdict("b1", s, { action: "alert", cause: "no gh" }), /stalled -> no action, needs you \(no gh;/);
  });
});

describe("#5988: a second restart for the same stall cause is refused", () => {
  const stall = (ready, gates) => ({ code: "dispatch-stalled", ready, gates, detail: "stalled" });
  it("a different ready set with the same cause waits out the backoff and the diagnosis is recorded", () => {
    const root = tmpDir("stallcause");
    mkdirSync(join(root, "b1"), { recursive: true });
    const batch = { id: "b1", dir: join(root, "b1") };
    const first = decideStallAction(stall([1, 2], ["base.red"]), { recovery: null, hosted: true });
    assert.equal(first.action, "rehost");
    recordStallRecovery(batch, stall([1, 2], ["base.red"]), { action: first.action, sig: first.sig });
    const rec = readHealth(batch.dir).stallRecovery;
    assert.equal(rec.cause, "dispatch-stalled[base.red]");
    assert.deepEqual(rec.gates, ["base.red"]);
    const again = decideStallAction(stall([3], ["base.red"]), { recovery: rec, hosted: true });
    assert.equal(again.action, "wait", "#6082: inside the backoff");
    assert.equal(decideStallAction(stall([3], ["base.red"]), { recovery: rec, hosted: true, now: Date.now() + 3600_000 }).action, "rehost", "#6082: after it, healed again");
    assert.equal(decideStallAction(stall([3], []), { recovery: rec, hosted: true }).action, "wait", "backoff is per batch");
  });
});

describe("#5987 efficiency status line", () => {
  it("batch status shows the efficiency line with and without breaches; none without a ledger", async () => {
    const { writeEfficiency } = await import("./efficiency.mjs");
    const root = tmpDir("bh-eff-");
    mkdirSync(join(root, "b1"));
    const b = openBatch(root, "b1");
    b.writePlan({ argv: ["1"], created: new Date().toISOString() });
    assert.ok(!statusLines(root, { batch: "b1" }).some((l) => /efficiency:/.test(l)));
    const eff = { v: 1, concurrency: { running: 3, ceiling: 12, achieved: 3 }, limiters: ["sandbox.capacity", "pool.host_load"], breaches: [] };
    writeEfficiency(b.dir, eff);
    assert.ok(statusLines(root, { batch: "b1" }).includes("  efficiency: 3/12 lanes (25%) - limiter sandbox.capacity pool.host_load"));
    writeEfficiency(b.dir, { ...eff, breaches: [{ issue: 6001 }, { issue: 6001 }] });
    assert.ok(statusLines(root, { batch: "b1" }).includes("  efficiency: 3/12 lanes (25%) - limiter sandbox.capacity pool.host_load; 2 SLO breaches -> FD#6001"));
  });
});

describe("#6471: diagnoseIdleAdmission", () => {
  const now = 1_000_000_000_000;
  it("names an expired retry-at, a pool reason, a gate, or an idle re-adopted runner", () => {
    const base = { v: 1, parallel: 6, pending: [1, 2], running: {}, results: {} };
    const stall = { ready: [1, 2] };
    assert.equal(diagnoseIdleAdmission({ ...base, notBefore: { 1: now - 5 } }, { stall, now }).cause, "retry-at expired but the admission loop did not dispatch");
    assert.match(diagnoseIdleAdmission({ ...base, capReasons: { 1: "lanes ceiling" } }, { stall, now }).cause, /pool capacity/);
    assert.match(diagnoseIdleAdmission(base, { stall: { ...stall, gates: ["base.red"] }, now }).cause, /gate base\.red/);
    const d = diagnoseIdleAdmission({ ...base, running: { 9: { remote: true } } }, { stall, now, hostedSinceMs: now - 5 * 60000 });
    assert.equal(d.cause, "runner re-adopted lanes but admits nothing");
    assert.equal(d.facts.running, 1); assert.equal(d.facts.hostedMin, 5);
  });
});

// #6666: DRAINED is its own cause, distinct from stalled.
describe("drained (#6666)", () => {
  const done = { order: [1], running: {}, pending: [], results: { 1: { outcome: "merged" } } };
  it("0 running, 0 waiting and open issues excluded: a drained cause, no stalled", () => {
    const h = evaluateHealth(done, { drained: { excluded: 52, summary: "host-task 13" } });
    assert.deepEqual(h.causes.map((c) => c.code), ["drained"]);
    assert.match(h.causes[0].detail, /52 open issues excluded.*host-task 13/);
    assert.equal(h.recovery.some((r) => /--requeue/.test(r)), false);
  });
  it("negative: nothing excluded, running lanes, or pending work give no drained cause", () => {
    assert.equal(evaluateHealth(done, { drained: { excluded: 0 } }).healthy, true);
    assert.equal(evaluateHealth(done).healthy, true);
    assert.deepEqual(evaluateHealth({ ...done, pending: [2] }, { drained: { excluded: 3 } }).causes.map((c) => c.code), ["stalled"]);
    assert.equal(evaluateHealth({ ...done, running: { 2: {} } }, { drained: { excluded: 3 } }).healthy, true);
  });
  it("runCheck alerts once through drainedOf", async () => {
    const dir = tmpDir("drained6666");
    const batch = openBatch(dir, "b-6666");
    batch.store.save?.(done);
    const alerts = [];
    const r = await runCheck({ batch, checkpoint: "T+15", drainedOf: async () => ({ excluded: 4, summary: "epic 4" }), alert: async (t) => alerts.push(t) });
    assert.equal(r.causes[0]?.code, "drained");
    assert.equal(alerts.length, 1);
  });
});
