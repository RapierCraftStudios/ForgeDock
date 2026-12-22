// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6081: relaunch, recovery and requeue honour holds and pauses like fresh admission; an operator-stopped held lane is a hold, not an engine-error.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { orchestrate, HOLD_CLEAR_MAX, HOLD_CLEAR_RETRY_MS } from "./orchestrate.mjs";

const memStore = () => { let st = null; return { load: () => (st ? JSON.parse(JSON.stringify(st)) : null), save: (s) => { st = JSON.parse(JSON.stringify(s)); }, log: () => {} }; };
const EE = (detail) => ({ terminalReason: "engine-error", detail });
const STOPPED = EE("lane pid 4242 exited without a result; see lanes/1.log");
const MERGED = { terminalReason: "merged", pr: 9 };
const REC = { owner: "op@h", since: "2026-01-01T00:00:00.000Z", expiresAt: null, reason: "host reserved", ownerPid: null, ownerHost: null };

const run = ({ script, issues = [1], store = memStore(), held = { v: [] }, pause = { v: null }, onStart = () => {}, extra = {}, clock = { t: 1_000_000 } }) => {
  const calls = [], updates = [];
  const p = orchestrate({ issues, parallel: 2, pollMs: 1000, readBody: async () => "", trusted: () => true, now: () => clock.t, store,
    sleep: async (ms) => { clock.t += Math.max(1, Number(ms) || 0); },
    getHeld: () => held.v, getPause: () => pause.v, recovery: { maxAttempts: 1, mechanicalMaxAttempts: 3 },
    breaker: { errors: 2, window_min: 30 },
    runOne: async (n) => { calls.push(n); clock.t += 1000; onStart(n); const l = script[n] ?? [MERGED]; return l[Math.min(calls.filter((c) => c === n).length - 1, l.length - 1)]; },
    onUpdate: (r) => updates.push(r), ...extra });
  return p.then((rows) => ({ rows, calls, updates, byIssue: Object.fromEntries(rows.map((r) => [r.issue, r])) }));
};

describe("#6081: relaunch gates", () => {
  it("held while running, then engine-error: no relaunch until --release", async () => {
    const store = memStore(), held = { v: [] };
    const a = await run({ script: { 1: [EE("boom"), MERGED] }, store, held, onStart: (n) => { if (n === 1) held.v = [1]; } });
    assert.deepEqual(a.calls, [1], "the relaunch waits for the release");
    assert.equal(a.byIssue[1].outcome, "held");
    held.v = [];
    const b = await run({ script: { 1: [MERGED] }, store, held });
    assert.deepEqual(b.calls, [1]);
    assert.equal(b.byIssue[1].outcome, "merged");
  });

  it("a batch pause blocks the engine-error relaunch; the running lane still finishes", async () => {
    const store = memStore(), pause = { v: null };
    const a = await run({ script: { 1: [EE("boom"), MERGED] }, store, pause, onStart: (n) => { if (n === 1) pause.v = REC; } });
    assert.deepEqual(a.calls, [1]);
    assert.equal(a.byIssue[1].outcome, "held");
    pause.v = null;
    const b = await run({ script: { 1: [MERGED] }, store, pause });
    assert.equal(b.byIssue[1].outcome, "merged");
  });

  it("an operator-stopped held lane is a hold row, not an engine-error, and never counts toward the breaker", async () => {
    const held = { v: [] };
    const r = await run({ issues: [1, 2, 3], script: { 1: [STOPPED], 2: [STOPPED], 3: [MERGED] }, held,
      onStart: (n) => { if (n === 1 || n === 2) held.v = [1, 2]; } });
    assert.ok(!r.updates.some((u) => u.outcome === "breaker"), "no breaker trip");
    assert.ok(!r.updates.some((u) => u.outcome === "engine-error"), "no engine-error row");
    assert.ok(r.updates.some((u) => u.issue === 1 && u.outcome === "hold" && /stopped/.test(u.detail)));
    assert.equal(r.byIssue[1].outcome, "held");
    assert.equal(r.byIssue[3].outcome, "merged");
  });
});

describe("#6996: a hold reaches a lane that already claimed the issue", () => {
  const HELD = { terminalReason: "deferred", code: "lane.suspended", detail: "stopped before start a builder session: the issue is held by the operator (b1); its work is saved on feat/issue-1-lean and continues after --release" };
  // a stand-in for FORGE:STATE: the lane stops at its next step while the marker is set
  const lanes = ({ marks, marker, held, steps = 3, onStep = () => {} }) => ({
    suspendLane: async (n, on, why) => { marks.push([n, on, why]); marker.v = on; },
    runOne: async () => { for (let i = 0; i < steps; i++) { onStep(i, held); await new Promise((r) => setTimeout(r, 5)); if (marker.v) return HELD; } return MERGED; },
  });
  const go = (o, store = memStore()) => { const updates = []; return orchestrate({ issues: [1], parallel: 1, pollMs: 1, readBody: async () => "", trusted: () => true, store, getHeld: () => o.held.v,
    recovery: { maxAttempts: 1 }, breaker: { errors: 1, window_min: 30 }, onUpdate: (r) => updates.push(r), ...lanes(o) }).then((rows) => ({ row: rows[0], updates })); };

  it("the marker is written while the lane runs, the lane ends as a hold, and a release runs it again with the marker cleared", async () => {
    const store = memStore(), held = { v: [] }, marks = [], marker = { v: false };
    const a = await go({ held, marks, marker, steps: 50, onStep: (i) => { if (i === 1) held.v = [1]; } }, store);
    assert.deepEqual(marks, [[1, true, "held"]]);
    assert.equal(a.row.outcome, "held");
    assert.ok(a.updates.some((u) => u.issue === 1 && u.outcome === "hold" && /stopped by operator hold/.test(u.detail)));
    assert.ok(!a.updates.some((u) => ["deferred", "recovering", "breaker"].includes(u.outcome)), "no deferral, recovery or breaker count");
    held.v = [];
    const b = await go({ held, marks, marker }, store); // a resumed batch: the marker written by the earlier runner is cleared before the relaunch
    assert.deepEqual(marks, [[1, true, "held"], [1, false, "held"]]);
    assert.equal(b.row.outcome, "merged");
  });

  it("a release before the lane reaches a step clears the marker and the lane finishes", async () => {
    const held = { v: [] }, marks = [], marker = { v: false }; let k = 0;
    const r = await orchestrate({ issues: [1], parallel: 1, pollMs: 1, readBody: async () => "", trusted: () => true, store: memStore(), getHeld: () => held.v,
      suspendLane: async (n, on) => { marks.push(on); marker.v = on; }, onUpdate: () => {},
      runOne: async () => { k++; held.v = [1]; for (let i = 0; i < 200 && !marks.includes(true); i++) await new Promise((x) => setTimeout(x, 2)); held.v = []; for (let i = 0; i < 200 && !marks.includes(false); i++) await new Promise((x) => setTimeout(x, 2)); return marker.v ? HELD : MERGED; } });
    assert.deepEqual([r[0].outcome, k, marks], ["merged", 1, [true, false]]);
  });
});

describe("#7005: a failed clear of the held marker never loops", () => {
  const HELD = { terminalReason: "deferred", code: "lane.suspended", detail: "stopped before start a builder session: the issue is held by the operator (b1)" };
  // Held while its first lane runs, released once that lane has stopped. `clear(k, marker)` is the k-th clear. A runaway loop ends at launch 50.
  const go = async (clear) => {
    const store = memStore(), held = { v: [] }, marker = { v: false }, clock = { t: 1_000_000 }, updates = [];
    let launches = 0, clears = 0;
    const batch = () => orchestrate({ issues: [1], parallel: 1, pollMs: 1000, readBody: async () => "", trusted: () => true, store, getHeld: () => held.v, now: () => clock.t,
      sleep: async (ms) => { clock.t += Math.max(1, Number(ms) || 0); await new Promise((r) => setImmediate(r)); }, onUpdate: (r) => updates.push(r),
      suspendLane: async (n, on) => { if (on) marker.v = true; else await clear(++clears, marker); },
      runOne: async () => {
        if (++launches === 1) { held.v = [1]; for (let i = 0; i < 500 && !marker.v; i++) await new Promise((r) => setImmediate(r)); }
        if (launches >= 50) return MERGED;
        return marker.v ? HELD : MERGED;
      } });
    await batch();
    held.v = [];
    const [row] = await batch();
    return { row, launches, clears, marker, waited: clock.t - 1_000_000, alerts: updates.filter((u) => u.outcome === "hold-alert").map((u) => u.detail), batch };
  };
  const fail = () => { throw new Error("gh: HTTP 502"); };

  it("a clear that always fails: no relaunch, bounded retries with a wait, parked with the reason; a resume recovers it", async () => {
    let broken = true;
    const r = await go((k, m) => { if (broken) fail(); m.v = false; });
    assert.equal(r.launches, 1, "a lane is never launched into a marker that is still set");
    assert.equal(r.clears, HOLD_CLEAR_MAX);
    assert.ok(r.waited >= HOLD_CLEAR_RETRY_MS * 15, "the retries back off");
    assert.equal(r.row.outcome, "held");
    assert.match(r.row.detail, /hold marker could not be cleared on GitHub after 5 attempts \(gh: HTTP 502\)/);
    assert.equal(r.alerts.length, HOLD_CLEAR_MAX);
    assert.match(r.alerts[0], /attempt 1 of 5: gh: HTTP 502\); retry in 30s/);
    broken = false;
    assert.equal((await r.batch())[0].outcome, "merged");
  });

  it("one failed clear: retried before the relaunch, then merged", async () => {
    const r = await go((k, m) => { if (k === 1) fail(); m.v = false; });
    assert.deepEqual([r.row.outcome, r.launches, r.clears, r.alerts.length], ["merged", 2, 2, 1]);
  });

  it("a clear that reports success but leaves the marker (unreadable FORGE:STATE) is bounded too", async () => {
    const r = await go(() => {});
    assert.equal(r.row.outcome, "held");
    assert.equal(r.launches, 1 + HOLD_CLEAR_MAX);
    assert.match(r.row.detail, /the lane still found the marker/);
  });
});
