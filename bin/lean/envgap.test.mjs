// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: BUSL-1.1
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { baseMergeOnlyBlock, envGapBlockCode, toolGapFailures, packageDirsMissingDeps, failureOutsideDiff } from "./envgap.mjs";

describe("#6926 test-naming policy conflict", () => {
  it("6953 frozen *_<n>.py paths and issue-named wording are policy conflicts", () => {
    assert.equal(envGapBlockCode("product-decision", "Frozen V1/D5 require *_44201.py test files, which the lane-checks issue-named-test policy rejects"), "contract.policy_conflict");
    assert.equal(envGapBlockCode("product-decision", "frozen V/D/D require test_keyless_serp_runner_<n>.py"), "contract.policy_conflict");
  });
  it("6953 unrelated product-decision text is not a policy conflict", () => {
    assert.notEqual(envGapBlockCode("product-decision", "choose between two pricing tiers for the new plan"), "contract.policy_conflict");
    assert.notEqual(envGapBlockCode("product-decision", "frozen schema requires a migration; which column name should we use"), "contract.policy_conflict");
  });
  it("6926 policy-conflict product-decision block is contract.policy_conflict", () => {
    assert.equal(envGapBlockCode("product-decision", "lane-checks policy rejects new issue-numbered test files, frozen path test_x_6926.py conflicts"), "contract.policy_conflict");
    assert.equal(envGapBlockCode("product-decision", "the repo test naming policy bans issue-numbered test paths"), "contract.policy_conflict");
  });
  it("6926 negative examples stay human or unclassified", () => {
    assert.equal(envGapBlockCode("product-decision", "needs a pricing decision from the product owner"), null);
    assert.equal(envGapBlockCode("product-decision", "which option should the product take?"), null);
    assert.equal(envGapBlockCode("approval", "lane-checks policy rejects issue-numbered test files"), null);
  });
});

describe("#6106 env gap classification", () => {
  it("a check that fails on a PATH pass-through wrapper with no real binary is a tool gap", () => {
    const out = "forgedock heavy: eslint at /w/web/node_modules/.bin/eslint is a PATH pass-through wrapper with no real binary behind it";
    assert.equal(toolGapFailures([{ command: "cd web && eslint .", rc: 127, output: out }, { command: "node --test", rc: 1, output: "not ok 1 - assertion" }]).length, 1);
    assert.equal(toolGapFailures([{ command: "x", rc: 1, output: "AssertionError: expected 1 to equal 2" }]).length, 0);
  });
  it("block reasons naming a missing tool/interpreter/recipe/sandbox capability map to env codes", () => {
    assert.equal(envGapBlockCode("product-decision", "the yaml lane-tools recipe lives in the engine"), "env.tool_missing");
    assert.equal(envGapBlockCode("credentials", "no Python 3.11 interpreter (only 3.12.3)"), "env.tool_missing");
    assert.equal(envGapBlockCode("credentials", "the sandbox lacks network access to the registry"), "env.capability_remote");
  });
  it("genuine human reasons stay human", () => {
    assert.equal(envGapBlockCode("product-decision", "needs Stripe approval"), null);
    assert.equal(envGapBlockCode("credentials", "no docker credentials: need the registry token"), null);
    assert.equal(envGapBlockCode("product-decision", "which option should the product take?"), null);
    assert.equal(envGapBlockCode("approval", "no interpreter"), null);
  });
  it("package dirs the checks touch that have a manifest but no node_modules are found", () => {
    const have = new Set(["web/package.json", "api/package.json", "api/node_modules"]);
    const exists = (p) => have.has(p);
    assert.deepEqual(packageDirsMissingDeps(["cd web && npx eslint .", "cd api && npm test", "node --test"], exists), ["web"]);
    assert.deepEqual(packageDirsMissingDeps(["npm --prefix web run lint"], exists), ["web"]);
    assert.deepEqual(packageDirsMissingDeps(["web/node_modules/.bin/eslint src"], exists), ["web"]);
    assert.deepEqual(packageDirsMissingDeps(["cd ../x && ls"], () => true), []);
  });
});

describe("#6094 failures outside the diff", () => {
  it("names a test file the diff does not touch -> outside; touched or unnamed -> not", () => {
    const out = "not ok 5 - ten concurrent\n location: '/w/bin/tests/mirror-script.test.mjs:48:3'";
    assert.equal(failureOutsideDiff(out, ["bin/lean/release.mjs"]), true);
    assert.equal(failureOutsideDiff(out, ["bin/tests/mirror-script.test.mjs"]), false);
    assert.equal(failureOutsideDiff("make: *** [lint] Error 1", ["a.js"]), false);
    assert.equal(failureOutsideDiff("FAILED tests/test_api.py::t - x", ["web/app.ts"]), true);
  });
  it("scans long path-like output in linear time (the old regex backtracked exponentially and froze the lane)", () => {
    const evil = `${"a/".repeat(20000)}b ${"x.".repeat(20000)}y ${"@-".repeat(20000)}`;
    const t0 = Date.now();
    assert.equal(failureOutsideDiff(evil, ["a.js"]), false);
    assert.equal(failureOutsideDiff(`${evil}\n at /w/src/deep/app.spec.ts:3:1`, ["a.js"]), true);
    assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
  });
  it("names Go/Java/py test files and strips ./ prefixes", () => {
    assert.equal(failureOutsideDiff("--- FAIL: TestX (0.00s)\n    ./pkg/foo_test.go:12: boom", ["pkg/foo_test.go"]), false);
    assert.equal(failureOutsideDiff("at src/com/x/FooTest.java:9", ["src/Bar.java"]), true);
  });
});

describe("#6137 a base merge into the lane branch is never a human gate", () => {
  it("only-a-base-merge blocks are mechanical; real human reasons stay human", () => {
    assert.equal(baseMergeOnlyBlock("product-decision", "needs a user-approved merge of staging (CLAUDE.md forbids agent git merge)"), true);
    assert.equal(baseMergeOnlyBlock("product-decision", "the branch is behind: please merge main into the lane branch first"), true);
    assert.equal(baseMergeOnlyBlock("product-decision", "needs a user-approved merge of staging, and the Stripe pricing decision from the owner"), false);
    assert.equal(baseMergeOnlyBlock("product-decision", "merge the PR into main and promote to production"), false);
    assert.equal(baseMergeOnlyBlock("credentials", "needs a merge of staging"), false);
    assert.equal(baseMergeOnlyBlock("product-decision", "which pagination style?"), false);
  });
});

describe("#6539 shell test failures outside the diff", () => {
  it("names a *.test.sh the diff does not touch -> outside; touched -> not", () => {
    const out = "FAIL: wait ticket order (ci-local.test.sh)\nscripts/ci-local.test.sh: 3 failed";
    assert.equal(failureOutsideDiff(out, ["bin/lean/x.mjs"]), true);
    assert.equal(failureOutsideDiff(out, ["scripts/ci-local.test.sh"]), false);
    assert.equal(failureOutsideDiff("bats: tests/api.bats failed", ["bin/lean/x.mjs"]), true);
  });
});

describe("#6539 shell-test matcher negatives", () => {
  it("non-test shell scripts and lookalike names do not count as test files", () => {
    assert.equal(failureOutsideDiff("scripts/build.sh: line 3: boom", ["a.js"]), false);
    assert.equal(failureOutsideDiff("scripts/install.sh exited 1; latest.sh missing", ["a.js"]), false);
    assert.equal(failureOutsideDiff("see docs/bats-guide.md and testing.sh", ["a.js"]), false);
  });
});
