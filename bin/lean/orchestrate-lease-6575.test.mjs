// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6575: a dispatcher restart re-adopts remote lanes, a lane the dispatcher ended releases its lease fenced and at once, a
// stopped lane is asked to checkpoint, and the efficiency report counts idle minutes spent waiting on a dead lease.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { orchestrate } from "./orchestrate.mjs";
import { clearLease } from "./lanelock.mjs";
import { providerLanes } from "./execution.mjs";
import { deadLeaseIdleMinutes, computeEfficiency } from "./efficiency.mjs";

const stateOf = (running) => ({ v: 1, order: Object.keys(running).map(Number), deps: Object.fromEntries(Object.keys(running).map((k) => [k, []])), lanes: {}, crossSeen: [], results: {},
  running, pending: [], deferrals: {}, engineErrors: {}, engineVersion: "1.0.0" });
const projector = (state) => ({ readState: async () => state.v, writeState: async (_n, s) => { state.v = s; } });

describe("#6575 fenced lease release", () => {
  it("fenced release and same-pass relaunch", async () => {
    // a lane ended by the dispatcher: the lease is released fenced on its holder, then the issue relaunches in the same pass
    const st = { v: { lease: { by: "core_dead", until: Date.now() + 1e6, batch: "b1" } } };
    const events = [];
    const release = (holder) => clearLease({ projector: projector(st), issue: 5, holder, onReleased: (e) => events.push(e) });
    assert.equal(await release("core_other"), false, "a lease another run holds is never stolen");
    assert.ok(st.v.lease, "left alone");
    assert.equal(await release("core_dead"), true);
    assert.equal(st.v.lease, null);
    assert.deepEqual(events, [{ issue: 5, holder: "core_dead" }], "LEASE_RELEASED payload");

    const lease = { by: "core_dead", until: Date.now() + 1e6 };
    const st2 = { v: { lease } };
    const order = [];
    let runs = 0;
    const rows = await orchestrate({ issues: [], parallel: 1, pollMs: 5, readBody: async () => "", version: "1.0.0",
      store: { load: () => stateOf({ 5: { startedAt: 1, remote: true, handle: { id: "s" } } }), save: () => {}, log: () => {} },
      adopt: async () => null,
      releaseLease: async (n, _rec, why) => { order.push(`release:${why.reason}`); assert.equal(await clearLease({ projector: projector(st2), issue: n }), true); },
      runOne: async () => { order.push(st2.v.lease ? "launch-lease-held" : "launch"); runs++; return { terminalReason: "merged", pr: 1 }; } });
    assert.equal(runs, 1);
    assert.match(order[0], /^release:lane lost/);
    assert.equal(order[1], "launch", "no lease-held deferral: the relaunch starts right after the release");
    assert.equal(rows.find((r) => r.issue === 5).outcome, "merged");
  });

  it("restart with 3 in-flight remote lanes re-adopts all of them: 0 run.interrupted", async () => {
    const logged = [];
    const running = Object.fromEntries([1, 2, 3].map((n) => [n, { startedAt: 1, remote: true, handle: { id: `s${n}` } }]));
    let runs = 0;
    const rows = await orchestrate({ issues: [], parallel: 3, pollMs: 5, readBody: async () => "", version: "1.0.0",
      store: { load: () => stateOf(running), save: () => {}, log: (r) => logged.push(r) },
      adopt: async (n, _rec, ctx) => { ctx.onLive?.(); return { terminalReason: "merged", pr: 100 + n }; },
      runOne: async () => { runs++; return { terminalReason: "merged" }; } });
    assert.equal(logged.filter((r) => r.code === "run.interrupted").length, 0);
    assert.equal(runs, 0);
    assert.deepEqual(rows.map((r) => [r.issue, r.outcome]), [[1, "merged"], [2, "merged"], [3, "merged"]]);
  });

  it("a halted lane is asked to checkpoint before the dispatcher is gone", async () => {
    const asked = [];
    const provider = { name: "p", idFor: (n) => `s${n}`, fetchResult: async () => null, status: async () => "running", teardown: async () => true };
    const lanes = providerLanes({ provider, laneArgs: () => [], ledgerFor: () => ({ register() {}, entries: () => [] }), pollMs: 1, sleep: async () => {},
      checkpointKept: (n) => asked.push(n) });
    const ac = new AbortController(); ac.abort();
    const r = await lanes.adopt(9, { handle: { provider: "p", id: "s9", issue: 9 } }, { signal: ac.signal });
    assert.equal(r, null);
    assert.deepEqual(asked, [9]);
  });
});

describe("#6575 dead-lease idle minutes", () => {
  const at = (m) => new Date(Date.UTC(2026, 0, 1, 12, m)).toISOString();
  const rows = [
    { at: at(0), issue: 7, outcome: "deferred", code: "run.interrupted" },
    { at: at(3), issue: 7, outcome: "deferred", code: "lease-held", detail: `issue 7 leased by core_x until ${at(23)}` },
    { at: at(3), issue: 8, outcome: "deferred", code: "lease-held", detail: `issue 8 leased by core_y until ${at(30)}` },
  ];
  it("counts only waits on a lane the dispatcher had ended", () => {
    assert.equal(deadLeaseIdleMinutes(rows), 20);
    assert.equal(deadLeaseIdleMinutes([]), 0);
    assert.equal(computeEfficiency({ rows, now: Date.UTC(2026, 0, 1, 13) }).deadLeaseIdleMin, 20);
  });
});

describe("#6575 daemon restart mid-lane against a fake router (#6282 path)", () => {
  it("restarts the dispatcher with 3 live remote sandboxes: all re-adopted from the saved state, none relaunched, 0 run.interrupted", async () => {
    const { remoteProvider: mk } = await import("./sandbox-remote.mjs");
    // the fake router outlives both dispatchers: it keeps each sandbox until a result is published
    const router = { box: new Map(), launches: 0 };
    const transport = { launch: async (s) => { router.launches++; router.box.set(s.id, { state: "running", result: null }); },
      status: async (id) => router.box.get(id)?.state ?? "gone", result: async (id) => router.box.get(id)?.result ?? null, destroy: async (id) => { router.box.delete(id); } };
    const entries = [];
    const ledgerFor = () => ({ register: (kind, value, extra) => entries.push({ kind, value, ...extra }), entries: () => entries.filter((e) => e.kind === "sandbox"),
      release: (_k, v) => { const i = entries.findIndex((e) => e.value === v); if (i >= 0) entries.splice(i, 1); }, remove: () => {} });
    const dispatcher = () => {
      const provider = mk({ batch: { id: "b1", logFile: () => "/dev/null" }, repo: "o/r", settings: {}, transport, credentials: () => "", gitIdentity: () => ({}) });
      return providerLanes({ provider, laneArgs: () => [], ledgerFor, pollMs: 5, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))) });
    };
    let saved = null;
    const store = { load: () => saved, save: (s) => { saved = JSON.parse(JSON.stringify(s)); }, log: () => {} };
    // dispatcher 1 launches three lanes, then is halted (a restart); the sandboxes stay on the router
    const ac = new AbortController(), first = dispatcher();
    const run1 = orchestrate({ issues: [1, 2, 3], parallel: 3, pollMs: 5, readBody: async () => "", store, version: "1.0.0", signal: ac.signal, runOne: first.runOne });
    for (let i = 0; i < 200 && router.box.size < 3; i++) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 30));
    ac.abort();
    await run1.catch(() => {});
    assert.equal(router.launches, 3);
    assert.equal(router.box.size, 3, "the halted dispatcher left the sandboxes running");
    for (const id of router.box.keys()) router.box.get(id).result = { terminalReason: "merged", pr: Number(id.split("-").pop()) + 100 };
    // dispatcher 2 (the restarted daemon) re-adopts them by id
    const logged = [], second = dispatcher();
    const rows = await orchestrate({ issues: [], parallel: 3, pollMs: 5, readBody: async () => "", store: { ...store, log: (r) => logged.push(r) }, version: "1.0.0", adopt: second.adopt, runOne: second.runOne });
    assert.equal(logged.filter((r) => r.code === "run.interrupted").length, 0);
    assert.equal(router.launches, 3, "no sandbox was relaunched");
    assert.deepEqual(rows.map((r) => [r.issue, r.outcome]).sort(), [[1, "merged"], [2, "merged"], [3, "merged"]]);
  });
});

describe("#6575 the release is fenced on the lane's recorded lease token", () => {
  it("records the holder on the run record and releases with it; the relaunch is not released by the old holder's fence", async () => {
    const fenced = [];
    let saved = null;
    await orchestrate({ issues: [4], parallel: 1, pollMs: 5, readBody: async () => "", version: "1.0.0",
      store: { load: () => saved, save: (s) => { saved = s; }, log: () => {} },
      leaseHolderOf: async () => "core_lane_4",
      releaseLease: async (n, _rec, why) => { fenced.push([n, why.holder, why.reason]); },
      runOne: async (n, _l, ctx) => { ctx.onStart?.({ remote: true, handle: { id: "s4" } }); await new Promise((r) => setTimeout(r, 30)); return { terminalReason: "deferred", code: "run.interrupted" }; } }).catch(() => {});
    assert.deepEqual(fenced[0], [4, "core_lane_4", "run.interrupted"]);
  });
});

describe("#6710 a drained or sandbox-ended lane releases its lease", () => {
  const cases = [
    ["sandbox.capacity", "sandbox s was drained to free capacity for reserved work (owner busy: owner load 1.35/core); rescheduled", true],
    ["sandbox.disk_pressure", "stopped to save the host drive", true],
    ["sandbox.capacity", "sandbox s could not start (capacity): pool full", false],
    ["lease.held", "leased by X until 2099-01-01T00:00:00Z", false],
    ["batch.owned", "owned by another batch", false],
  ];
  for (const [code, detail, want] of cases) {
    it(`${code} "${detail.slice(0, 30)}" -> release=${want}`, async () => {
      const released = []; const ac = new AbortController(); let n = 0;
      setTimeout(() => ac.abort(), 300);
      await orchestrate({ issues: [5], parallel: 1, pollMs: 5, readBody: async () => "", version: "1.0.0", signal: ac.signal,
        store: { load: () => null, save: () => {}, log: () => {} },
        releaseLease: async (i, _r, why) => { released.push([i, why.reason]); },
        runOne: async () => (n++ ? { terminalReason: "merged", pr: 9 } : { terminalReason: "deferred", code, detail, retryInSeconds: 0 }) }).catch(() => {});
      assert.equal(released.length > 0, want);
    });
  }
});
