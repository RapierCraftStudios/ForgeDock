// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { validateWorkflow, FLOW_STEPS, CATALOGUE, WORKFLOW_TYPES, INVARIANTS } from "./index.mjs";

const n = (id, needs = [], step = id) => ({ id, step, needs });
const inv = (r) => r.violations.map((v) => v.invariant);
const good = { steps: [n("worktree"), n("build", ["worktree"]), n("verify", ["build"]), n("ci", ["build"]), n("merge", ["verify", "ci"])] };

describe("workflow invariants (#6721)", () => {
  it("accepts a compliant workflow", () => assert.deepEqual(validateWorkflow(good), { ok: true, violations: [] }));
  it("rejects a code change with no independent verify", () => {
    const r = validateWorkflow({ steps: [n("worktree"), n("build", ["worktree"])] });
    assert.deepEqual(inv(r), ["independent-verify"]);
  });
  it("rejects a verify run by the builder's own actor", () => {
    const registry = { ...FLOW_STEPS, verify: { ...FLOW_STEPS.verify, actor: "builder" } };
    assert.ok(inv(validateWorkflow(good, { registry })).includes("independent-verify"));
  });
  it("rejects a verify that is not downstream of the build", () => {
    const r = validateWorkflow({ steps: [n("worktree"), n("build", ["worktree"]), n("verify", ["worktree"], "verify")] });
    assert.ok(inv(r).includes("structure") || inv(r).includes("independent-verify"));
  });
  it("rejects a merge without a green required check", () => {
    const r = validateWorkflow({ steps: [n("worktree"), n("build", ["worktree"]), n("verify", ["build"]), n("merge", ["verify"])] });
    assert.deepEqual(inv(r), ["green-check-before-merge"]);
  });
  it("rejects a build step on an epic or a tracker", () => {
    for (const issueKind of ["epic", "tracker"]) assert.ok(inv(validateWorkflow(good, { issueKind })).includes("no-build-on-tracker"));
    assert.equal(validateWorkflow(CATALOGUE["epic-tracker"], { issueKind: "epic" }).ok, true);
  });
  it("rejects deploy, secrets and spend steps without an owner gate", () => {
    const reg = { ...FLOW_STEPS, spend: { ...FLOW_STEPS.deploy, id: "spend", inputs: ["plan"], effects: { spend: true } }, secrets: { ...FLOW_STEPS.deploy, id: "secrets", inputs: ["plan"], effects: { secrets: true } } };
    const wf = (s) => ({ steps: [n("worktree"), n("dry-run", ["worktree"]), n(s, ["dry-run"])] });
    reg.deploy = { ...FLOW_STEPS.deploy, inputs: ["plan"] };
    for (const s of ["deploy", "spend", "secrets"]) assert.deepEqual(inv(validateWorkflow(wf(s), { registry: reg })), ["owner-gate"]);
  });
  it("rejects a step not recorded on the register", () => {
    const registry = { ...FLOW_STEPS, report: { ...FLOW_STEPS.report, evidence: "" } };
    assert.deepEqual(inv(validateWorkflow({ steps: [n("report")] }, { registry })), ["recorded"]);
    assert.deepEqual(inv(validateWorkflow({ steps: [{ ...n("report"), evidence: " " }] })), ["recorded"]);
  });
  it("rejects unknown steps, unknown needs, duplicates, cycles and unsatisfied inputs", () => {
    assert.match(validateWorkflow({ steps: [n("x", [], "nope")] }).violations[0].message, /unknown step/);
    assert.match(validateWorkflow({ steps: [n("report", ["ghost"])] }).violations[0].message, /unknown step ghost/);
    assert.match(validateWorkflow({ steps: [n("report"), n("report")] }).violations[0].message, /duplicate/);
    assert.match(validateWorkflow({ steps: [n("worktree", ["build"]), n("build", ["worktree"])] }).violations[0].message, /cycle/);
    assert.match(validateWorkflow({ steps: [n("build")] }).violations[0].message, /input workspace/);
    assert.equal(validateWorkflow({}).ok, false);
  });
  it("names only declared invariants", () => {
    const r = validateWorkflow({ steps: [n("worktree"), n("build", ["worktree"])] });
    for (const v of r.violations) assert.ok([...INVARIANTS, "structure"].includes(v.invariant));
  });
  it("every catalogue workflow passes for its issue kind", () => {
    assert.equal(WORKFLOW_TYPES.length, 10); // #6724: the nine of #6721 plus environment
    for (const t of WORKFLOW_TYPES) assert.deepEqual(validateWorkflow(CATALOGUE[t], { issueKind: CATALOGUE[t].kind }), { ok: true, violations: [] }, t);
  });
  it("steps are codebase-agnostic data: no repo paths", () => {
    for (const s of Object.values(FLOW_STEPS)) assert.doesNotMatch(JSON.stringify(s), /(apps|packages|src)\//);
  });
});
