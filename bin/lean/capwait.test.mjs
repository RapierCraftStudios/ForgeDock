// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/** #4909: capacity wait as queue time. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { makeCapWait } from "./capwait.mjs";
import { orchestrate } from "./orchestrate.mjs";

describe("makeCapWait (#4909)", () => {
  it("blocks a refused issue only while the pool reports no free slot, and banks the wait as queue time", () => {
    let t = 1000;
    const w = makeCapWait({ now: () => t });
    assert.equal(w.blocked(1, { free: 0 }), false, "never refused: not blocked");
    w.refused(1);
    assert.equal(w.blocked(1, { free: 0 }), true);
    assert.equal(w.blocked(1, null), false, "unknown capacity falls back to the retry-in timer");
    assert.equal(w.blocked(1, { online: 2 }), false);
    t += 5000;
    assert.equal(w.blocked(1, { free: 1 }), false);
    assert.equal(w.admitted(1), 5000);
    assert.deepEqual(w.take(1, { heavy: 7 }), { heavy: 7, queue: 5000 });
    assert.equal(w.take(1, { heavy: 7 }).queue, undefined, "banked once");
    assert.equal(w.take(2, undefined), undefined);
  });
});

describe("at pool capacity a lane waits for a free slot (#4909)", () => {
  it("a capacity-refused lane does not relaunch until free > 0; the wait is its queue time", async () => {
    const c = { t: 1_000_000 };
    let sleeps = 0, freeAt = Infinity;
    const sleep = async (ms) => { await new Promise((r) => setImmediate(r)); c.t += ms; if (++sleeps >= freeAt) free = 1; };
    let free = 1, launches = 0, refusedAt = null, relaunchFree = null;
    const rows = await orchestrate({ issues: [1], parallel: 1, now: () => c.t, sleep, pollMs: 1000, readBody: async () => "",
      remote: { max: 1, isRemote: () => true, capacity: () => ({ free, at: c.t }) },
      runOne: async () => {
        launches++;
        if (launches === 1) { refusedAt = c.t; free = 0; freeAt = sleeps + 3; return { terminalReason: "deferred", code: "sandbox.capacity", retryInSeconds: 60, detail: "HTTP 503" }; }
        relaunchFree = free;
        return { terminalReason: "merged", pr: 101 };
      } });
    assert.equal(rows[0].outcome, "merged");
    assert.equal(launches, 2);
    assert.ok(relaunchFree > 0, "relaunched only with a free slot");
    assert.ok(c.t - refusedAt < 60000, "not the blind 60s retry");
    assert.ok(c.t - refusedAt >= 3000, "waited for the slot");
    assert.ok(Number.isFinite(rows[0].waits?.queue) && rows[0].waits.queue >= 0, "wait recorded as queue time");
  });
});

describe("capwait wakes on the named condition (#5985)", () => {
  it("a host_load refusal holds until load < 1.0 whatever the slots say; host_mem until free mem > floor; no figures: slot fallback", () => {
    let t = 0;
    const w = makeCapWait({ now: () => t });
    w.refused(1, "host_load");
    assert.equal(w.blocked(1, { free: 5, load_per_core: 1.2 }), true, "free slots do not wake a load refusal");
    t += 1000;
    assert.equal(w.blocked(1, { free: 0, load_per_core: 0.8 }), false, "wakes the moment load clears, not on a timer");
    w.refused(2, "pool.host_mem");
    assert.equal(w.blocked(2, { mem_available_gb: 2 }), true);
    assert.equal(w.blocked(2, { mem_available_gb: 9 }), false);
    w.refused(3, "host_load");
    assert.equal(w.blocked(3, { free: 0 }), true, "no load figure: the slot count is the fallback");
    assert.equal(w.conditional(3, { free: 0 }), false);
    assert.equal(w.conditional(1, { load_per_core: 0.5 }), true);
    w.refused(4);
    assert.equal(w.blocked(4, { free: 1, load_per_core: 3 }), false, "no reason: slot gate only");
  });
});

describe("lanes queue on free: 0 instead of being launched and refused (#6954)", () => {
  const run = async ({ capacity, runOne, remote = {}, ticks = 400 }) => {
    const c = { t: 1_000_000, sleeps: 0 }, events = [];
    const rows = await orchestrate({ issues: [1], parallel: 1, now: () => c.t, pollMs: 1000, readBody: async () => "",
      sleep: async (ms) => { await new Promise((r) => setImmediate(r)); c.t += ms; if (++c.sleeps > ticks) throw new Error("stuck"); },
      store: { log: (e) => events.push(e), save(s) { c.saved = s; } },
      remote: { max: 1, isRemote: () => true, capacity: () => capacity(c), ...remote }, runOne: () => runOne(c) });
    return { rows, events, c };
  };
  it("never launches while no slot is free, logs the pool's reason once, and starts when one frees", async () => {
    const why = "marcode2: disk low (38 GB free, floor 40 GB)";
    let launchedAt = null;
    const { rows, events } = await run({ capacity: (c) => (c.t < 1_030_000 ? { free: 0, free_reason: why, online: 1, at: c.t } : { free: 1, online: 1, at: c.t }),
      runOne: async (c) => { launchedAt ??= c.t; return { terminalReason: "merged", pr: 5 }; } });
    assert.equal(rows[0].outcome, "merged");
    assert.ok(launchedAt >= 1_030_000, `launched at ${launchedAt}`);
    assert.deepEqual(events.filter((e) => e.event === "capacity.wait").map((e) => e.reason), [why]);
  });
  it("a refusal while slots are free keeps its retry-in: no relaunch storm", async () => {
    const at = [];
    await run({ capacity: (c) => ({ free: 5, online: 1, at: c.t }),
      runOne: async (c) => { at.push(c.t); return at.length < 3 ? { terminalReason: "deferred", code: "sandbox.capacity", retryInSeconds: 60, detail: "HTTP 503: lane image building" } : { terminalReason: "merged", pr: 5 }; } });
    assert.equal(at.length, 3);
    assert.ok(at[1] - at[0] >= 60_000 && at[2] - at[1] >= 60_000, at.join(","));
  });
  it("execution.fallback_local still reaches the host when the pool stays full", async () => {
    const { rows } = await run({ capacity: (c) => ({ free: 0, online: 1, at: c.t }), remote: { offlineFallback: true, capacityFallbackAfter: 2, headroom: () => ({ ok: true }) },
      runOne: async () => ({ terminalReason: "merged", pr: 5 }) });
    assert.equal(rows[0].outcome, "merged");
  });
});
