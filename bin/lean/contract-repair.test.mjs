// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { autoRepairContract } from "./contract-repair.mjs";
import { checkContractText, contractCheckFromCli } from "./contract-check.mjs";
import { validateContract, testPlanProblems } from "./conformance.mjs";
import { builderPlanPrompt } from "./prompts.mjs";
import { segmentSpans } from "./skeleton.mjs";

const Q = "foo must handle a null argument without throwing.";
const row = (o = {}) => ({ requirement: "R1", proof: "foo throws a TypeError on null today; after the fix foo(null) returns a value", level: "unit", level_reason: "a pure function, a direct call observes the cause", repro: "test/foo.test.js#foo handles null", command: "node --test test/foo.test.js", ...o });
const base = (plan) => ({ requirements: [{ id: "R1", quote: Q, disposition: "deliver" }], deliverables: [{ id: "D1", path: "src/foo.js", change: "guard null", requirements: ["R1"] }], preserve: [], validate: [{ id: "V1", command: "node --test test/foo.test.js" }], test_plan: plan });

describe("autoRepairContract", () => {
  it("normalises an inline or alias no-repro reason into `reason`", () => {
    const c = base([row({ repro: "no-repro: probe ran, observed 200", command: "node --test test/foo.test.js" }), row({ requirement: "R1", repro: "no-repro", repro_reason: "needs prod data", level_reason: "x y z" })]);
    const n = autoRepairContract(c);
    assert.equal(n["test_plan.reason"], 2);
    assert.equal(c.test_plan[0].reason, "probe ran, observed 200");
    assert.equal(c.test_plan[1].reason, "needs prod data");
    assert.deepEqual(testPlanProblems(c).filter((p) => /no-repro/.test(p)), []);
  });
  it("fills a blank command from the one matching validate entry, strips id noise, dedupes, links deliverables", () => {
    const c = base([row({ command: "", repro: "`test/foo.test.js#foo handles null`." }), row({ command: "", repro: "`test/foo.test.js#foo handles null`." })]);
    const n = autoRepairContract(c);
    assert.deepEqual(n, { "test_plan.repro_noise": 2, "test_plan.command": 2, "test_plan.dedupe": 1, "test_plan.link": 1 });
    assert.equal(c.test_plan.length, 1);
    assert.equal(c.test_plan[0].repro, "test/foo.test.js#foo handles null");
    assert.equal(c.test_plan[0].command, "node --test test/foo.test.js");
    assert.ok(c.deliverables.some((d) => d.path === "test/foo.test.js"));
    assert.deepEqual(autoRepairContract(c), {}, "idempotent");
  });
  it("leaves an ambiguous command and genuinely missing fields alone", () => {
    const c = base([row({ command: "", proof: "" })]);
    c.validate.push({ id: "V2", command: "node --test test/foo.test.js --other" });
    assert.equal(autoRepairContract(c)["test_plan.command"], undefined);
    assert.ok(testPlanProblems(c).some((p) => /proof/.test(p)));
  });
  it("wraps a lone row object", () => {
    const c = base(row());
    assert.equal(autoRepairContract(c)["test_plan.shape"], 1);
    assert.ok(Array.isArray(c.test_plan));
  });
});

describe("checkContractText / forgedock check contract", () => {
  it("prints exactly the problems the validator returns (after repair)", () => {
    const c = base([row({ proof: "", level: "bogus", command: "" })]); c.validate = [{ id: "V1", command: "true" }];
    const text = JSON.stringify(c);
    const expect = (() => { const x = JSON.parse(text); autoRepairContract(x); return validateContract(x, Q, { repro: false, testPlan: false }).problems; })();
    const r = checkContractText(text);
    assert.deepEqual(r.problems, expect);
    assert.ok(r.problems.length >= 3);
    const lines = []; const res = contractCheckFromCli(["c.json"], { out: (l) => lines.push(l), readFile: () => text });
    assert.equal(res.exitCode, 1);
    for (const p of expect) assert.ok(lines.join("\n").includes(p));
  });
  it("exits 0 for a valid contract, 2 for usage errors", () => {
    const text = JSON.stringify(base([row()]));
    assert.equal(contractCheckFromCli(["c.json"], { out() {}, readFile: () => text }).exitCode, 0);
    assert.throws(() => contractCheckFromCli(["--bogus"], { out() {} }), (e) => e.exitCode === 2);
  });
  it("the plan prompt tells the builder to run it", () => {
    assert.match(builderPlanPrompt(7), /check contract --issue-file/);
  });
});

describe("every test_plan problem names its field and expected shape", () => {
  it("each problem string carries the field and a shape or example", () => {
    const rows = [{}, { requirement: "R1" }, { requirement: "R1", proof: "x", level: "no", level_reason: "", repro: "", command: "" }, { requirement: "R1", proof: "x", level: "unit", level_reason: "y", repro: "no-repro", command: "ls" }];
    const ps = [...testPlanProblems({ test_plan: "x" }), ...testPlanProblems({ test_plan: rows }), ...testPlanProblems({ requirements: [{ id: "R9", disposition: "deliver" }], test_plan: [] }, { required: true })];
    assert.ok(ps.length >= 8);
    for (const p of ps) assert.match(p, /"[a-z_-]+"|test_plan (?:proof|level|repro|no-repro|command)|\bone of\b/, p);
    for (const p of ps.filter((x) => /needs the exact command|row without|must be an array|needs a row|level needs|proof must/.test(x))) assert.match(p, /e\.g\.|"requirement"|\[\{|one of|non-empty/, p);
  });
});

describe("#6562 engine skeleton in autoRepairContract", () => {
  const issue = "foo must handle a null argument without throwing.\nCallers pass null from the legacy importer today.\n";
  const bug = () => ({ requirements: [{ id: "R1", span: "S1", disposition: "deliver" }], deliverables: [{ id: "D1", path: "src/foo.js", change: "guard null", requirements: ["R1"] }], preserve: [], validate: [{ id: "V1", command: "node --test test/foo.test.js" }], repro_test: { path: "test/foo.test.js", id: "handles null" } });
  it("fills a quote from a span id, a blank test_plan row and the repro command", () => {
    const c = bug();
    const n = autoRepairContract(c, { spans: segmentSpans(issue), fillRows: true });
    assert.deepEqual(n, { "skeleton.span": 1, "skeleton.row": 1, "skeleton.repro_command": 1 });
    assert.equal(c.requirements[0].quote, "foo must handle a null argument without throwing.");
    assert.deepEqual(c.test_plan.map((t) => t.requirement), ["R1"]);
    assert.equal(c.repro_test.command, "node --test --test-name-pattern='handles null' test/foo.test.js");
  });
  it("adds no rows outside a bug lane and nothing without spans or a path", () => {
    const c = bug(); c.repro_test = "none";
    assert.deepEqual(autoRepairContract(c), {});
    assert.equal(c.test_plan, undefined);
    assert.equal(c.requirements[0].span, "S1");
  });
  it("check contract reports no quote or row problem for a span-built bug contract", () => {
    const c = bug(); c.requirements[0].span = "S2";
    const r = checkContractText(JSON.stringify(c), { issueText: issue, testPlan: true });
    assert.equal(r.repaired["skeleton.span"], 1);
    assert.deepEqual(r.problems.filter((p) => /not verbatim|needs a row|repro_test must be/.test(p)), []);
  });
});
