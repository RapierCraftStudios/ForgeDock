// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { preflightFindings, CONFORMANCE_UNVERIFIED } from "./conformance-preflight.mjs";
import { unverifiedRequirements } from "./conformance.mjs";
import { selfReviewFindings } from "./selfreview.mjs";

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
    const c = contract({ deliverables: [{ path: "src/p.js", requirements: ["R1"] }] });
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
