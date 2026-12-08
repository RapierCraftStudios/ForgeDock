// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { preflightFindings, requirementMatrix, CONFORMANCE_UNVERIFIED } from "./conformance-preflight.mjs";
import { unverifiedRequirements } from "./conformance.mjs";
import { selfReviewFindings, selfCheckFailures, isBuilderCatchable, sectionOfKind, CONFORMANCE_MATRIX_EMPTY } from "./selfreview.mjs";

const contract = (over = {}) => ({
  requirements: [{ id: "R1", quote: "the parser rejects empty input", disposition: "deliver" }],
  deliverables: [{ path: "src/p.js", requirements: ["R1"] }, { path: "src/p.test.js", requirements: ["R1"] }],
  validate: [{ id: "V1", command: "node --test src/p.test.js" }],
  ...over,
});

describe("preflightFindings (in-session conformance preflight)", () => {
  it("a deliver requirement whose linked test ran green has no finding", () => {
    assert.deepEqual(preflightFindings({ contract: contract(), validate: [{ id: "V1", rc: 0 }] }), []);
  });
  it("a red or unrun validate leaves the requirement unverified, naming the requirement and why", () => {
    for (const validate of [[{ id: "V1", rc: 1 }], [{ id: "V1", status: "deferred-to-ci" }], []]) {
      const f = preflightFindings({ contract: contract(), validate });
      assert.equal(f.length, 1);
      assert.equal(f[0].code, CONFORMANCE_UNVERIFIED);
      assert.match(f[0].detail, /^R1: no executed passing validate runs its test/);
    }
  });
  it("a validate left to CI counts as covered, as the engine accepts it on a CI-verified head", () => {
    assert.deepEqual(preflightFindings({ contract: contract(), validate: [{ id: "V1", status: "ci" }] }), []);
  });
  it("a requirement with no linked test is unverified whatever ran", () => {
    const c = contract({ deliverables: [{ path: "src/p.js", requirements: ["R1"] }], validate: [{ id: "V1", command: "make check" }] });
    assert.match(preflightFindings({ contract: c, validate: [{ id: "V1", rc: 0 }] })[0].detail, /no test deliverable linked/);
  });
  it("agrees with the engine's own unverifiedRequirements for the same evidence", () => {
    for (const rc of [0, 1]) {
      const c = contract();
      const engine = unverifiedRequirements(c, { reruns: { V1: { rc } } }).map((u) => u.id);
      assert.deepEqual(preflightFindings({ contract: c, validate: [{ id: "V1", rc }] }).map((f) => f.detail.split(":")[0]), engine);
    }
  });
  it("an in-lane engineering deferral is an unjustified deferral", () => {
    const c = contract({ requirements: [{ id: "R1", quote: "q", disposition: "deliver" }, { id: "R2", quote: "refactor the retry loop", disposition: "defer", bucket: "engineering" }] });
    const f = preflightFindings({ contract: c, validate: [{ id: "V1", rc: 0 }] });
    assert.ok(f.some((x) => x.code === "conformance.unjustified_deferral" && x.detail.startsWith("R2 ")));
  });
  it("judges the contract with the builder's amendments, as the gate does", () => {
    const f = preflightFindings({ contract: contract(), result: { amendments: [] }, validate: [{ id: "V1", rc: 0 }] });
    assert.deepEqual(f, []);
  });
  it("scope creep and omission stay with the shared selfReviewFindings the same command prints", () => {
    const sr = selfReviewFindings({ contract: contract(), result: { requirements: [{ id: "R1", status: "implemented" }] }, changedFiles: ["src/p.js", "src/p.test.js", "src/other.js"] });
    assert.ok(sr.some((f) => f.code === "conformance.scope_creep" && /src\/other\.js/.test(f.detail)));
  });
  it("no contract, no findings", () => {
    assert.deepEqual(preflightFindings({}), []);
  });
});

describe("requirement -> file:line -> test matrix (R1, R2)", () => {
  const done = (rows) => ({ status: "fixed", requirements: rows });
  it("a closed row has no finding; an empty row is named with what is missing", () => {
    assert.deepEqual(preflightFindings({ contract: contract(), result: done([{ id: "R1", evidence: "src/p.js:12", validated_by: "V1" }]), validate: [{ id: "V1", rc: 0 }] }), []);
    for (const row of [{ id: "R1", evidence: "done", validated_by: "V1" }, { id: "R1", evidence: "src/p.js:12", validated_by: "" }]) {
      const f = preflightFindings({ contract: contract(), result: done([row]), validate: [{ id: "V1", rc: 0 }] });
      assert.equal(f.length, 1);
      assert.equal(f[0].code, CONFORMANCE_MATRIX_EMPTY);
      assert.match(f[0].detail, /^R1: requirement -> file:line -> test row is missing/);
    }
  });
  it("unresolved evidence is an empty matrix row (#6672)", () => {
    const result = done([{ id: "R1", evidence: "src/missing.js:3", validated_by: "V1" }]), validate = [{ id: "V1", rc: 0 }];
    const f = preflightFindings({ contract: contract(), result, validate, readFile: () => "" });
    assert.equal(f.length, 1);
    assert.equal(f[0].code, CONFORMANCE_MATRIX_EMPTY);
    assert.match(f[0].detail, /src\/missing\.js:3 not found/);
    assert.equal(preflightFindings({ contract: contract(), result: done([{ id: "R1", evidence: "src/p.js:99", validated_by: "V1" }]), validate, readFile: () => "a\nb\n" }).length, 1, "a line past the end of the file");
    assert.equal(preflightFindings({ contract: contract(), result: done([{ id: "R1", evidence: "src/p.js:2", validated_by: "V1" }]), validate, readFile: () => "a\nb\n" }).length, 0, "a resolving citation is closed");
    assert.equal(preflightFindings({ contract: contract(), result, validate }).length, 0, "no readFile: format-only, as before");
  });
  it("a missing status row is an empty row; no result yet is not judged; out-of-band needs no test id", () => {
    assert.equal(preflightFindings({ contract: contract(), result: done([]), validate: [{ id: "V1", rc: 0 }] }).filter((f) => f.code === CONFORMANCE_MATRIX_EMPTY).length, 1);
    assert.deepEqual(requirementMatrix(contract(), null)[0].empty, ["file:line evidence"], "the linked test deliverable supplies the test id");
    assert.equal(requirementMatrix(contract({ deliverables: [{ path: "src/p.js", requirements: ["R1"] }], validate: [] }), null)[0].empty.length, 2, "no linked test and no validate row: the test id is empty too");
    assert.deepEqual(requirementMatrix(contract({ requirements: [{ id: "R1", disposition: "deliver", verify: "out_of_band" }] }), done([{ id: "R1", evidence: "a/b.js:3" }]))[0].empty, []);
  });
  it("the matrix finding makes the builder's red self-check record fail the hand-off", () => {
    const rec = { conformance: [{ code: CONFORMANCE_MATRIX_EMPTY, detail: "R1: ..." }, { code: CONFORMANCE_UNVERIFIED, detail: "x" }] };
    assert.deepEqual(selfCheckFailures(rec).map((f) => f.code), [CONFORMANCE_MATRIX_EMPTY]);
  });
});

describe("preflightFindings e2e_row (reviewer's e2e rule, in-session)", () => {
  const e2eContract = (command) => contract({ requirements: [{ id: "R1", quote: "[type:e2e] the page renders the table", disposition: "deliver" }], validate: [{ id: "V1", command }] });
  const result = { requirements: [{ id: "R1", status: "implemented", evidence: "src/p.js:3", validated_by: "V1" }] };
  it("flags a unit-validated [type:e2e] row", () => {
    const f = preflightFindings({ contract: e2eContract("node --test src/p.test.js"), result, validate: [{ id: "V1", rc: 0 }] });
    assert.ok(f.some((x) => x.code === "conformance.e2e_unverified" && x.kind === "e2e_row" && x.detail.startsWith("R1 ")));
  });
  it("a playwright-validated row is clean", () => {
    const f = preflightFindings({ contract: e2eContract("npx playwright test e2e/page.spec.ts"), result, validate: [{ id: "V1", rc: 0 }] });
    assert.ok(!f.some((x) => x.kind === "e2e_row"));
  });
  it("flags a deferred [type:e2e] row", () => {
    const c = e2eContract("node --test src/p.test.js");
    c.requirements[0].disposition = "defer";
    assert.ok(preflightFindings({ contract: c, result, validate: [{ id: "V1", rc: 0 }] }).some((x) => x.kind === "e2e_row"));
  });
  it("a contract without e2e rows, or no result yet, raises no e2e_row finding", () => {
    assert.ok(!preflightFindings({ contract: contract(), result, validate: [{ id: "V1", rc: 0 }] }).some((x) => x.kind === "e2e_row"));
    assert.ok(!preflightFindings({ contract: e2eContract("node --test src/p.test.js"), validate: [{ id: "V1", rc: 0 }] }).some((x) => x.kind === "e2e_row"));
  });
});

describe("e2e_unverified is builder-catchable and red in the builder's own check (#6659)", () => {
  const rt = () => contract({ requirements: [{ id: "R1", quote: "the worker executes the queued job", disposition: "deliver" }] });
  const result = { requirements: [{ id: "R1", status: "implemented", evidence: "src/p.js:3", validated_by: "V1" }] };
  it("flags a runtime row validated only by a faked test, and a sandbox run clears it", () => {
    const e2e = { faked: ["src/p.test.js"], sandboxes: ["db"] };
    const f = preflightFindings({ contract: rt(), result, validate: [{ id: "V1", rc: 0 }], e2e });
    assert.ok(f.some((x) => x.kind === "runtime_fake_only" && x.code === "conformance.e2e_unverified"));
    const c = rt(); c.validate[0].env = ["db"];
    assert.ok(!preflightFindings({ contract: c, result, validate: [{ id: "V1", rc: 0 }], e2e }).some((x) => x.kind === "runtime_fake_only"));
    assert.ok(!preflightFindings({ contract: rt(), result, validate: [{ id: "V1", rc: 0 }], e2e: { faked: [], sandboxes: [] } }).some((x) => x.kind === "runtime_fake_only"));
  });
  it("BUILDER_CATCHABLE and KIND_SECTION know the kind", () => {
    assert.equal(isBuilderCatchable("conformance.e2e_unverified"), true);
    assert.equal(sectionOfKind("conformance.e2e_unverified"), "validate");
    assert.equal(isBuilderCatchable("conformance.regression"), false);
  });
  it("selfCheckFailures turns a red e2e finding into a resume failure, and ignores other preflight kinds", () => {
    const rec = { review: [], conformance: [{ code: "conformance.e2e_unverified", kind: "e2e_row", detail: "R1 is e2e" }, { code: "conformance.unjustified_deferral", detail: "x" }] };
    assert.deepEqual(selfCheckFailures(rec), [{ code: "conformance.e2e_unverified", detail: "R1 is e2e" }]);
  });
});
