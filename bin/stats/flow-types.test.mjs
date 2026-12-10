// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { flowTypesReport, renderFlowTypes } from "./flow-types.mjs";
import { parseArgs } from "./index.mjs";

const lane = (issue, type, reason) => [{ event: "FLOW_CLASSIFIED", issue, type, confidence: 1, source: "label", mode: "shadow" }, ...(reason ? [{ event: "RUN_TERMINAL", reason }] : [])];

describe("stats --flow-types (#6722)", () => {
  it("reports type mix and per-type outcomes", () => {
    const r = flowTypesReport([lane(1, "feature", "merged"), lane(2, "feature", "needs-human"), lane(3, "epic-tracker", "merged"), [{ event: "RUN_START" }]]);
    assert.equal(r.total, 3);
    assert.deepEqual(r.types[0], { type: "feature", n: 2, share: 2 / 3, outcomes: { merged: 1, "needs-human": 1 } });
    assert.match(renderFlowTypes(r), /feature \| 2 \| 66\.7%/);
  });
  it("scores hand-label agreement", () => {
    const r = flowTypesReport([lane(1, "feature", "merged")], { labels: [{ issue: 1, actual: "feature" }] });
    assert.equal(r.agreement.agree, 1);
    assert.equal(r.agreement.ok, false);
  });
  it("parses the flags", () => {
    assert.equal(parseArgs(["--flow-types"]).flowTypes, true);
    assert.throws(() => parseArgs(["--agreement", "x.json"]), /needs --flow-types/);
  });
  it("says so when nothing was classified", () => assert.match(renderFlowTypes(flowTypesReport([])), /No FLOW_CLASSIFIED/));
});
