// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6525: an open staging-red tracker holds admission of staging lanes; closing it resumes; a lookup error fails open.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { orchestrate } from "./orchestrate.mjs";

const memStore = () => { let st = null; return { load: () => (st ? JSON.parse(JSON.stringify(st)) : null), save: (s) => { st = JSON.parse(JSON.stringify(s)); }, log: () => {} }; };
const TRACKER = { held: true, number: 43145, url: "https://x/issues/43145" };

const run = async ({ check, bodies = {}, issues = [1] }) => {
  const clock = { t: 1_000_000 }, calls = [], updates = [], started = [];
  const rows = await orchestrate({ issues, parallel: 2, pollMs: 1000, readBody: async (n) => bodies[n] ?? "", trusted: () => true, now: () => clock.t, store: memStore(),
    sleep: async (ms) => { clock.t += Math.max(1, Number(ms) || 0); },
    stagingRedHold: { staging: "staging", check: async () => { calls.push(clock.t); return check(calls.length); } },
    runOne: async (n) => { started.push({ n, polls: calls.length }); clock.t += 1000; return { terminalReason: "merged", pr: 9 }; },
    onUpdate: (r) => updates.push(r) });
  return { rows, calls, updates, started };
};

describe("#6525 orchestrate staging-red admission hold", () => {
  it("a lane is not admitted while the tracker is open (URL in the log), and runs once it closes", async () => {
    const r = await run({ check: (n) => (n <= 2 ? TRACKER : { held: false }) });
    assert.ok(r.started[0].polls >= 3, "admitted only after the tracker closed");
    assert.equal(r.rows.find((x) => x.issue === 1).outcome, "merged");
    assert.ok(r.updates.some((u) => /tracker #43145 is open \(https:\/\/x\/issues\/43145\)/.test(u.detail ?? "")));
    assert.ok(r.updates.some((u) => /tracker closed; admissions resumed/.test(u.detail ?? "")));
  });
  it("an issue referencing the tracker is exempt; others in the same batch wait", async () => {
    const r = await run({ issues: [1, 2], bodies: { 2: "Fixes #43145" }, check: (n) => (n <= 2 ? TRACKER : { held: false }) });
    const first = r.started[0];
    assert.equal(first.n, 2);
    assert.equal(first.polls, 1, "the exempt fix lane starts under the red tracker");
    assert.ok(r.started.find((s) => s.n === 1).polls >= 3);
  });
  it("a lookup error fails open: lanes are admitted and a warning row is logged", async () => {
    const r = await run({ check: () => ({ held: false, warning: "staging-red lookup failed (boom); not holding" }) });
    assert.equal(r.started[0].polls, 1);
    assert.ok(r.updates.some((u) => /lookup failed/.test(u.detail ?? "")));
  });
  it("no stagingRedHold dep: admission is unchanged", async () => {
    const rows = await orchestrate({ issues: [1], parallel: 1, readBody: async () => "", trusted: () => true, store: memStore(), runOne: async () => ({ terminalReason: "merged", pr: 9 }) });
    assert.equal(rows[0].outcome, "merged");
  });
});
