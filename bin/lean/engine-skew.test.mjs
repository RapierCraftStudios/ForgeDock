// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6399: pure helpers for the engine_skew re-admit pin, the repeat stop and the stale-agent report.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isSkewSig, skewPin, staleAgents, staleText, skewRepeats, failedUpgradeLines, staleStatusLines } from "./engine-skew.mjs";

describe("#6399 engine-skew", () => {
  it("pins to the host major.minor, so a patch difference is not skew", () => {
    assert.equal(skewPin("1.75.3"), "1.75.0");
    assert.equal(skewPin("v1.75.0"), "1.75.0");
    assert.equal(skewPin(null), null);
    assert.equal(skewPin("nonsense"), null);
  });

  it("recognises only the skew signature", () => {
    assert.ok(isSkewSig("env.engine_skew|1.74.0|1.75.0"));
    assert.ok(!isSkewSig("env.tool_missing|git"));
    assert.ok(!isSkewSig(null));
  });

  it("a repeat needs a prior re-admit with the same skew signature", () => {
    const sig = "env.engine_skew|1.74.0|1.75.0";
    assert.ok(skewRepeats({ sig }, sig));
    assert.ok(!skewRepeats(undefined, sig));
    assert.ok(!skewRepeats({ sig }, "env.engine_skew|1.73.0|1.75.0"));
    assert.ok(!skewRepeats({ sig: "env.tool_missing|git" }, "env.tool_missing|git"));
  });

  it("lists agents behind the host or with a failed upgrade, not healthy ones", () => {
    const list = staleAgents([{ name: "a", engine_version: "1.74.0", upgrading: "failed", upgrade_error: "exit 6" }, { name: "b", engine_version: "1.75.2" }, { name: "c", engine_version: "1.75.0", upgrading: "failed" }], "1.75.0");
    assert.deepEqual(list.map((a) => a.name), ["a", "c"]);
    assert.match(staleText(list), /a v1\.74\.0 upgrading: failed \(upgrade_error: exit 6\)/);
    assert.equal(staleText([]), "no stale agent reported by the pool");
  });

  it("#6399 status lists failed upgrade", () => {
    const lines = failedUpgradeLines([{ name: "a", engine_version: "1.74.0", upgrading: "failed", upgrade_error: "exit 6" }, { name: "b", engine_version: "1.74.0", upgrading: "idle" }]);
    assert.deepEqual(lines, ["agent a upgrade failed (engine v1.74.0): exit 6"]);
    assert.deepEqual(failedUpgradeLines(undefined), []);
  });
  it("staleStatusLines names each stale agent with its upgrade command (#6531)", () => {
    const l = staleStatusLines([{ name: "m", engine_version: "1.78.0" }, { name: "n", engine_version: "1.78.0", upgrading: "failed", upgrade_error: "exit 6" }], "1.79.0");
    assert.deepEqual(l, ["stale agent m: engine v1.78.0 (host v1.79.0); run: forgedock pool upgrade m", "stale agent n: engine v1.78.0 (host v1.79.0) upgrade failed: exit 6; run: forgedock pool upgrade n"]);
    assert.deepEqual(staleStatusLines(undefined, "1.79.0"), []);
  });
});
