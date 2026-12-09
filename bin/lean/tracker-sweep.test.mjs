// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { rolledUp, sweepBatchTrackers } from "./tracker-sweep.mjs";

const batch = (items) => `<!-- FORGE:EXTERNAL_BATCH: b1 -->\n### #1\n${items.join("\n")}\n`;

describe("tracker sweep (#6686)", () => {
  it("rolledUp: all ticked, or carried by the owner tracker", () => {
    assert.equal(rolledUp(batch(["- [x] `a` — w", "- [X] `b` — w"])), true);
    assert.equal(rolledUp(batch(["- [ ] `a` — w"])), false);
    assert.equal(rolledUp(batch(["- [ ] `a` — w"]), "- [ ] `A` — w"), true);
    assert.equal(rolledUp("no items"), false);
  });
  it("closes stale per-batch trackers with a rolled-into comment, leaves the rest", async () => {
    const calls = [];
    const issues = [
      { number: 10, body: batch(["- [ ] `a` — w"]) },
      { number: 11, body: batch(["- [ ] `zzz` — w"]) },
      { number: 12, body: "- [x] `a` unmarked" },
      { number: 99, body: batch(["- [ ] `a` — w"]) },
    ];
    const gh = async (a) => {
      calls.push(a);
      if (a[1] === "view") return JSON.stringify({ body: "- [ ] `a` — w" });
      if (a[1] === "list") return JSON.stringify(a.includes("host-task") ? [] : issues);
      return "";
    };
    const r = await sweepBatchTrackers({ repo: "o/r", gh, ownerTracker: 99 });
    assert.deepEqual(r, [{ issue: 10, closed: true }]);
    assert.ok(calls.some((a) => a[1] === "comment" && a.some((x) => /Rolled into #99/.test(x))));
    assert.ok(calls.some((a) => a[1] === "close" && a[2] === "10"));
    assert.equal(calls.filter((a) => a[1] === "close").length, 1);
  });
});
