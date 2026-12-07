// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6528: a pending pool base probe holds every admission (no stale verdict) without a base.red note, and the exact-sha verdict releases it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { orchestrate } from "../lean/orchestrate.mjs";

const fakeClock = () => { const c = { t: 1_000_000 }; return { c, now: () => c.t, sleep: async (ms) => { c.t += ms; } }; };
const SHA = "a".repeat(40);

test("pending verdict pauses admission with no base.red note; a green verdict resumes it", async () => {
  const { now, sleep } = fakeClock();
  const updates = [], launched = [];
  let probes = 0;
  const baseProbe = async () => (++probes < 4 ? { pending: true, red: false, sha: SHA } : { red: false, sha: SHA });
  const rows = await orchestrate({ issues: [1, 2], parallel: 2, maxDeferrals: 3, now, readBody: async () => "", baseProbe, pollMs: 10, sleep, onUpdate: (u) => updates.push(u),
    runOne: async (n) => { launched.push({ n, probes }); return { terminalReason: "merged", pr: 100 + n }; } });
  assert.ok(launched.length === 2 && launched.every((l) => l.probes >= 4), "no lane launched before the verdict arrived");
  assert.equal(updates.some((u) => u.code === "base.red"), false);
  assert.ok(rows.every((r) => r.outcome === "merged"));
});

test("a red verdict after pending still holds with the base.red note", async () => {
  const { now, sleep } = fakeClock();
  const updates = [];
  let probes = 0;
  const baseProbe = async () => (++probes < 2 ? { pending: true, red: false, sha: SHA } : probes < 4 ? { red: true, sha: SHA, commands: ["guard"], outputs: {} } : { red: false, sha: SHA });
  await orchestrate({ issues: [1], parallel: 1, maxDeferrals: 3, now, readBody: async () => "", baseProbe, pollMs: 10, sleep, onUpdate: (u) => updates.push(u),
    runOne: async (n) => ({ terminalReason: "merged", pr: 100 + n }) });
  assert.ok(updates.some((u) => u.code === "base.red"));
});
