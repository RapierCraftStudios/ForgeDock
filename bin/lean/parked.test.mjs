// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parkedOf, withParked, parkedFromSuspend, PARK_REASONS } from "./parked.mjs";

describe("parked state (#6205)", () => {
  it("maps each legacy hold-like row to one typed reason with an auto_clear", () => {
    const cases = [
      [{ outcome: "hold" }, "operator-hold"], [{ outcome: "hold-expired" }, "operator-hold"], [{ outcome: "hold-alert" }, "operator-hold"],
      [{ outcome: "pause" }, "operator-pause"], [{ outcome: "pause-expired" }, "operator-pause"],
      [{ outcome: "paused", quota: { resumeAt: "2026-12-01T00:00:00Z" } }, "quota"],
      [{ outcome: "held", root: 5 }, "dependency"],
      [{ outcome: "held", envHold: { since: "t" } }, "env"],
      [{ outcome: "held", detail: "waiting on engine/env change: x" }, "env"],
      [{ outcome: "held", detail: "dependency commit not on base" }, "base-wait"],
    ];
    for (const [row, reason] of cases) {
      const p = parkedOf(row);
      assert.equal(p.reason, reason, JSON.stringify(row));
      assert.ok(PARK_REASONS.includes(p.reason) && p.auto_clear, JSON.stringify(row));
    }
    assert.equal(parkedOf({ outcome: "paused", quota: { resumeAt: "X" } }).auto_clear, "at X");
    assert.equal(parkedOf({ outcome: "held", envHold: { since: "s" } }).since, "s");
  });
  it("negative: non-park rows are untouched", () => {
    for (const o of ["merged", "needs-human", "running", "pr-ready", "unblocked", undefined]) assert.equal(parkedOf({ outcome: o }), null);
    assert.equal(parkedOf(null), null);
    const row = { outcome: "merged" };
    assert.equal(withParked(row), row);
  });
  it("withParked keeps the legacy outcome and adds parked", () => {
    const r = withParked({ outcome: "hold", detail: "#1" });
    assert.equal(r.outcome, "hold");
    assert.equal(r.parked.reason, "operator-hold");
  });
  it("FORGE:STATE suspend markers map to a reason", () => {
    assert.equal(parkedFromSuspend("paused", "t").reason, "operator-pause");
    assert.equal(parkedFromSuspend("held").reason, "operator-hold");
    assert.equal(parkedFromSuspend("kept for adopt").reason, "kept-for-adopt");
  });
});

describe("R5: parked rides on FORGE:STATE (#6205)", () => {
  it("the typed park survives the FORGE:STATE codec round trip", async () => {
    const { upsertStateBlock, parseState } = await import("../engine/state.mjs");
    const body = upsertStateBlock("issue body", { v: 1, issue: 1, suspend: { reason: "held", batch: "b", at: "t" }, parked: parkedFromSuspend("held", "t") });
    const got = parseState(body);
    assert.equal(got.parked.reason, "operator-hold");
    assert.ok(got.parked.auto_clear);
  });
});
