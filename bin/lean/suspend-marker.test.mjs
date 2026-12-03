import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { keptMarkerSatisfied, mergeLiveMarker, KEPT_MARKER_TTL_MS } from "./suspend-marker.mjs";

const now = Date.parse("2026-12-02T00:00:00Z");
const kept = (batch, at) => ({ reason: "kept for adopt", batch, at });
describe("#6400 keptMarkerSatisfied", () => {
  it("own batch satisfies; fresh foreign does not; past the TTL does", () => {
    assert.equal(keptMarkerSatisfied(kept("b1", new Date(now).toISOString()), { batchId: "b1", now }), true);
    assert.equal(keptMarkerSatisfied(kept("b2", new Date(now - 1000).toISOString()), { batchId: "b1", now }), false);
    assert.equal(keptMarkerSatisfied(kept("b2", new Date(now - KEPT_MARKER_TTL_MS - 1000).toISOString()), { batchId: "b1", now }), true);
    assert.equal(keptMarkerSatisfied(kept("b2", new Date(now - 5000).toISOString()), { batchId: "b1", now, ttlMs: 1000 }), true);
  });
  it("held, paused, absent and undated markers never are", () => {
    for (const reason of ["held", "paused"]) assert.equal(keptMarkerSatisfied({ reason, batch: "b1", at: "2020-01-01T00:00:00Z" }, { batchId: "b1", now }), false);
    assert.equal(keptMarkerSatisfied(null, { now }), false);
    assert.equal(keptMarkerSatisfied(kept("b2"), { batchId: "b1", now }), false);
  });
});
describe("#6400 mergeLiveMarker", () => {
  const snap = { v: 1, phase: "x", suspend: kept("b2", "2020-01-01"), parked: { reason: "kept-for-adopt" } };
  it("drops the snapshot's marker; takes the current one only when it still binds", () => {
    assert.deepEqual(mergeLiveMarker(snap, { v: 1 }, { now }), { v: 1, phase: "x" });
    const m = { reason: "held", batch: "b1", at: "t" };
    assert.deepEqual(mergeLiveMarker(snap, { suspend: m, parked: { reason: "operator-hold" } }, { now }), { v: 1, phase: "x", suspend: m, parked: { reason: "operator-hold" } });
    assert.deepEqual(mergeLiveMarker(snap, { suspend: kept("b1", "t") }, { batchId: "b1", now }), { v: 1, phase: "x" });
  });
});
