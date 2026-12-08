// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FLOW_STEPS, CATALOGUE, ROOT_ARTIFACTS, validateWorkflow } from "./index.mjs";

describe("step registry (#6721 R1, R2, R13, R14)", () => {
  it("defines the reused pipeline steps as data with inputs, outputs, impl and evidence", () => {
    for (const id of ["worktree", "build", "verify", "ci", "merge", "decompose", "report"]) assert.ok(FLOW_STEPS[id], id);
    for (const [id, s] of Object.entries(FLOW_STEPS)) {
      assert.equal(s.id, id);
      assert.ok(Array.isArray(s.inputs) && Array.isArray(s.outputs) && s.outputs.length, id);
      assert.ok(s.impl && s.evidence, id);
    }
  });
  it("registry and catalogue are frozen", () => {
    assert.ok(Object.isFrozen(FLOW_STEPS) && Object.isFrozen(FLOW_STEPS.build) && Object.isFrozen(CATALOGUE));
    assert.deepEqual([...ROOT_ARTIFACTS], ["issue"]);
  });
  it("catalogue types are step DAGs that the checker accepts", () => {
    for (const [t, wf] of Object.entries(CATALOGUE)) assert.equal(validateWorkflow(wf, { issueKind: wf.kind }).ok, true, t);
  });
});
