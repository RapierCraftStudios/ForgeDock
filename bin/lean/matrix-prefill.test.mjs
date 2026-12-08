// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { prefillMatrix, firstAddedLines } from "./matrix-prefill.mjs";
import { preflightFindings } from "./conformance-preflight.mjs";
import { CONFORMANCE_MATRIX_EMPTY } from "./selfreview.mjs";

const contract = {
  requirements: [{ id: "R1", quote: "the parser rejects empty input", disposition: "deliver" }, { id: "R2", quote: "the parser trims input", disposition: "deliver" }],
  deliverables: [{ path: "src/p.js", requirements: ["R1"] }, { path: "src/p.test.js", requirements: ["R1"] }, { path: "src/q.js", requirements: ["R2"] }],
  validate: [{ id: "V1", command: "node --test src/p.test.js" }],
};
const diff = "diff --git a/src/p.js b/src/p.js\n--- a/src/p.js\n+++ b/src/p.js\n@@ -3,0 +4,2 @@\n+x\n+y\n@@ -9 +11 @@\n-a\n+b\n+++ b/src/p.test.js\n@@ -0,0 +1,3 @@\n+t\n";
const matrix = (r) => preflightFindings({ contract, result: r, validate: [{ id: "V1", rc: 0 }] }).filter((f) => f.code === CONFORMANCE_MATRIX_EMPTY);

describe("prefill (#6692)", () => {
  it("prefill: a lane whose diff covers every requirement needs no builder round", () => {
    const covered = { ...contract, requirements: [contract.requirements[0]] };
    const result = { status: "fixed", requirements: [{ id: "R1", status: "implemented", evidence: "done" }] };
    assert.equal(preflightFindings({ contract: covered, result, validate: [{ id: "V1", rc: 0 }] }).filter((f) => f.code === CONFORMANCE_MATRIX_EMPTY).length, 1);
    const p = prefillMatrix({ contract: covered, result, diff });
    assert.deepEqual(p.filled, ["R1"]);
    assert.equal(p.result.requirements[0].evidence, "done (src/p.js:4)");
    assert.equal(preflightFindings({ contract: covered, result: p.result, validate: [{ id: "V1", rc: 0 }] }).filter((f) => f.code === CONFORMANCE_MATRIX_EMPTY).length, 0);
  });
  it("prefill: only underivable rows remain and are named", () => {
    const result = { status: "fixed", requirements: [{ id: "R1", status: "implemented" }, { id: "R2", status: "implemented" }] };
    const p = prefillMatrix({ contract, result, diff });
    assert.deepEqual(p.unresolved, ["R2"]);
    assert.deepEqual(matrix(p.result).map((f) => f.detail.split(":")[0]), ["R2"]);
  });
  it("prefill: builder values, deferred and status-less rows are untouched", () => {
    const result = { status: "fixed", requirements: [{ id: "R1", status: "implemented", evidence: "src/z.js:1", validated_by: "T9" }, { id: "R2", status: "deferred" }] };
    const p = prefillMatrix({ contract, result, diff });
    assert.deepEqual(p.result.requirements, result.requirements);
    const none = prefillMatrix({ contract, result: { requirements: [] }, diff });
    assert.deepEqual(none.result.requirements, []);
  });
  it("prefill: first added line per file, pure deletions skipped", () => {
    assert.equal(firstAddedLines(diff).get("src/p.js"), 4);
    assert.equal(firstAddedLines("+++ b/a.js\n@@ -1,2 +0,0 @@\n-x\n").has("a.js"), false);
  });
});
