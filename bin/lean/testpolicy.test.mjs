// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseTestPolicy, parsePatterns, issueNamedTests, failsOnBase, areaTestFor, freezeProbes, evaluateTestPolicy } from "./testpolicy.mjs";
import { parseVerify } from "./verify.mjs";
import { runOnBase } from "./basered.mjs";

describe("test policy naming (#6715 R1/R2)", () => {
  it("rejects Python and Node issue-numbered test files", () => {
    assert.deepEqual(issueNamedTests(["tests/test_x_6715.py", "src/x.6715.test.mjs", "src/issue-6715.test.ts"]), ["tests/test_x_6715.py", "src/x.6715.test.mjs", "src/issue-6715.test.ts"]);
  });
  it("accepts area-named tests and non-issue digits (negative examples)", () => {
    assert.deepEqual(issueNamedTests(["tests/test_x.py", "src/x.test.mjs", "src/sha256.test.mjs", "tests/test_utf8.py", "tests/test_base64_codec.py", "src/v2.test.ts", "src/e2e.test.mjs"]), []);
  });
  it("ignores non-test files and the directory part", () => {
    assert.deepEqual(issueNamedTests(["src/mod_6715.py", "tests/6715/test_x.py"]), []);
  });
  it("honours a configured pattern, ignoring invalid ones", () => {
    assert.deepEqual(issueNamedTests(["a/test_fix.py", "a/test_x_6715.py"], parsePatterns("fix, (")), ["a/test_fix.py"]);
    assert.deepEqual(parsePatterns(["["]).length, 1);
  });
  it("parseVerify carries test_policy and patterns, omitted at the default", () => {
    assert.equal("testPolicy" in parseVerify({}), false);
    assert.equal(parseVerify({ test_policy: "Enforce", test_policy_patterns: ["fix"] }).testPolicy, "enforce");
    assert.deepEqual(parseVerify({ test_policy: "shadow", test_policy_patterns: ["fix"] }).testPolicyPatterns, ["fix"]);
    assert.equal(parseTestPolicy("bogus"), "off");
  });
});

describe("fails on base (#6715 R3/R4)", () => {
  it("names a test that passes on base; failing and unrunnable ones are accepted", async () => {
    const rc = { "a.test.mjs": 0, "b.test.mjs": 1, "c.test.mjs": 127 };
    const r = await failsOnBase({ tests: Object.keys(rc), runBase: async (p) => ({ rc: rc[p] }) });
    assert.deepEqual(r.passing, ["a.test.mjs"]);
    assert.deepEqual(r.unknown, ["c.test.mjs"]);
  });
  it("evaluate: enforce blocks and names; shadow reports only; off is silent", () => {
    const a = { added: ["t/test_x_1234.py"], baseResult: { passing: ["t/test_y.py"] } };
    const e = evaluateTestPolicy({ mode: "enforce", ...a });
    assert.equal(e.block, true);
    assert.deepEqual(e.violations.map((v) => v.path), ["t/test_x_1234.py", "t/test_y.py"]);
    assert.equal(evaluateTestPolicy({ mode: "shadow", ...a }).block, false);
    assert.deepEqual(evaluateTestPolicy({ mode: "off", ...a }).violations, []);
  });
  it("runOnBase seeds a head-only test file into the base tree", async () => {
    const fs = { files: {}, mkdtempSync: (p) => `${p}x`, writeFileSync(p, c) { this.files[p] = c; }, mkdirSync() {}, existsSync: () => false, rmSync() {}, symlinkSync() {}, readdirSync: () => [], statSync: () => ({ mtimeMs: Date.now() }) };
    const seen = [];
    await runOnBase({ commands: ["x"], seed: [{ path: "t/new.test.mjs", content: "ok" }], git: async () => "", runCommand: async (a) => { seen.push(a.cwd); return { rc: 0, output: "" }; }, mergeBase: "abc", cwd: "/tmp/none", fs, lockWaitMs: 0 });
    assert.ok(Object.entries(fs.files).some(([p, c]) => p.endsWith("t/new.test.mjs") && c === "ok"));
  });
});

describe("area-file placement and probe freeze (#6715 R5/R6/R7)", () => {
  it("picks the existing area test file, Python and Node", () => {
    assert.deepEqual(areaTestFor("src/lib/parse.mjs", ["src/lib/parse.test.mjs", "src/lib/other.test.mjs"]), { path: "src/lib/parse.test.mjs", existing: true });
    assert.deepEqual(areaTestFor("pkg/parse.py", ["tests/test_parse.py"]), { path: "tests/test_parse.py", existing: true });
  });
  it("creates an area-named file only when none exists, never issue-numbered", () => {
    assert.deepEqual(areaTestFor("pkg/parse.py", []), { path: "pkg/test_parse.py", existing: false });
    assert.deepEqual(areaTestFor("src/parse.mjs", ["src/other.test.mjs"]), { path: "src/parse.test.mjs", existing: false });
  });
  it("freezes only durable pass probes; the rest stay evidence", () => {
    const r = freezeProbes([
      { id: "p1", verdict: "pass", durable: true, area: "src/parse.mjs" },
      { id: "p2", verdict: "pass", durable: false, area: "src/parse.mjs" },
      { id: "p3", verdict: "no_delta", durable: true, area: "src/parse.mjs" },
      { id: "p4", verdict: "fail", durable: true, area: "src/parse.mjs" },
      { id: "p5", verdict: "pass", durable: true },
    ], ["src/parse.test.mjs"]);
    assert.deepEqual(r.frozen, [{ id: "p1", path: "src/parse.test.mjs", existing: true }]);
    assert.deepEqual(r.evidenceOnly, ["p2", "p3", "p4", "p5"]);
  });
});
