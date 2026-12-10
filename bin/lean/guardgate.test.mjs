// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// bin/lean siblings (#6716): rollup-runner is not enumerated here. ledger-sweep (#6802) is not enumerated here either.
// bin/lean siblings (#6742): claimed is not enumerated here.
import test from "node:test";
import assert from "node:assert/strict";
import * as nodeFs from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { oldRanges, selectGuards, runGuards, commandFor, basePathOf, failingNames, guardFailures, supersessionComment, supersededIds, loadGuards, weakGuardNotes } from "./guardgate.mjs";
import { applyAmendments, precheck } from "./conformance.mjs";
import { builderImplementPrompt, conformanceResumePrompt, preserveChecklist } from "./prompts.mjs";
import { tmpDir } from "../tests/_tmp.mjs";

const sh = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
const gitIn = (cwd) => async (args) => sh(cwd, ...args);
const { NODE_TEST_CONTEXT: _ctx, ...CLEAN_ENV } = process.env; // the fixture runs node --test inside a test
const runCommand = async ({ command, cwd }) => { const r = spawnSync("sh", ["-c", command], { cwd, encoding: "utf8", env: CLEAN_ENV }); return { rc: r.status ?? 1, output: `${r.stdout}${r.stderr}` }; };
const put = (cwd, p, body) => { mkdirSync(join(cwd, p, ".."), { recursive: true }); writeFileSync(join(cwd, p), body); };

const TEST_SRC = (v) => `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { price } from "./a.mjs";\ntest("price is ${v}", () => assert.equal(price(), ${v}));\n`;

/** A repo whose fix commit (merge_sha) made price() return 2, guarded by src/a.test.mjs; the lane starts from it. */
function fixture(testSrc = TEST_SRC(2)) {
  const d = tmpDir("guardgate-");
  sh(d, "init", "-q", "-b", "main");
  put(d, "src/a.mjs", "export function price() {\n  return 1;\n}\n");
  sh(d, "add", "-A"); sh(d, "commit", "-qm", "init");
  put(d, "src/a.mjs", "export function price() {\n  return 2;\n}\n");
  put(d, "src/a.test.mjs", testSrc);
  sh(d, "add", "-A"); sh(d, "commit", "-qm", "fix: price");
  const sha = sh(d, "rev-parse", "HEAD").trim();
  put(d, "src/other.mjs", "export const x = 1;\n");
  sh(d, "add", "-A"); sh(d, "commit", "-qm", "later");
  sh(d, "update-ref", "refs/remotes/origin/main", "HEAD");
  sh(d, "checkout", "-qb", "lane");
  const guard = { v: 1, issue: 7, pr: 9, merge_sha: sha, tests: [{ path: "src/a.test.mjs", ids: [] }], hunks: [{ file: "src/a.mjs", start: 2, end: 2, symbol: "price" }], why: "price must be 2" };
  return { d, guard };
}
const commit = (d, m) => { sh(d, "add", "-A"); sh(d, "commit", "-qm", m); };
const files = (d) => sh(d, "diff", "--name-only", "origin/main...HEAD").split("\n").filter(Boolean);
const gate = async (d, guard, contract = {}) => {
  const git = gitIn(d);
  const { selected, mergeBase } = await selectGuards({ guards: [guard], files: files(d), git, base: "origin/main" });
  const r = selected.length ? await runGuards({ selected, mergeBase, contract, git, runCommand, cwd: d, env: process.env }) : null;
  return { selected, r };
};

test("a lane that reverts a guarded fix fails guard_broken even when it also edits the guard's test to pass", async () => {
  const { d, guard } = fixture();
  put(d, "src/a.mjs", "export function price() {\n  return 1;\n}\n"); // reverts the fix
  put(d, "src/a.test.mjs", TEST_SRC(1)); // and weakens the test so the lane's own copy passes
  commit(d, "revert");
  assert.equal((await runCommand({ command: "node --test src/a.test.mjs", cwd: d })).rc, 0, "the lane's own edited test passes");
  const { selected, r } = await gate(d, guard);
  assert.equal(selected.length, 1);
  assert.match(selected[0].reason, /src\/a\.mjs/);
  assert.equal(r.failures.length, 1, JSON.stringify({ runs: r.runs, skipped: r.skipped }));
  assert.equal(r.failures[0].code, "conformance.guard_broken");
  assert.equal(r.failures[0].guard, "#7");
  assert.match(r.failures[0].detail, /price must be 2/);
  assert.match(r.failures[0].detail, /src\/a\.test\.mjs/);
  assert.deepEqual(readdirSync(join(d, "src")).filter((f) => f.includes("__guardbase")), [], "base copies are removed");
  const pc = precheck({ contract: { requirements: [], deliverables: [{ id: "D1", path: "src/a.mjs" }, { id: "D2", path: "src/a.test.mjs" }], validate: [] }, result: {}, changedFiles: files(d), guardFailures: r.failures });
  assert.deepEqual(pc.failures.filter((f) => f.kind === "guard_broken").map((f) => f.guard), ["#7"]);
  assert.equal(pc.ok, false);
});

test("an accepted supersedes amendment passes the precheck and names the superseded guard for the issue comment", async () => {
  const { d, guard } = fixture();
  put(d, "src/a.mjs", "export function price() {\n  return 3;\n}\n");
  commit(d, "change");
  const { selected, r } = await gate(d, guard);
  assert.equal(r.failures.length, 1);
  const frozen = { requirements: [], deliverables: [{ id: "D1", path: "src/a.mjs" }], validate: [] };
  const a = applyAmendments(frozen, [{ kind: "supersedes", guard: "#7", why: "price is now 3 by product decision" }]);
  assert.deepEqual(a.problems, []);
  assert.deepEqual(a.applied, [{ kind: "supersedes", target: "#7", why: "price is now 3 by product decision" }]);
  const pc = precheck({ contract: a.contract, result: {}, changedFiles: ["src/a.mjs"], guardFailures: r.failures });
  assert.equal(pc.ok, true, JSON.stringify(pc.failures));
  const sup = supersededIds(a.contract, selected);
  assert.deepEqual(sup.map((s) => s.guard), ["#7"]);
  assert.match(supersessionComment({ guard: "#7", pr: 12, why: sup[0].why }), /#7 was superseded by PR #12: price is now 3/);
  assert.deepEqual(supersededIds(a.contract, []), [], "only selected guards are retired");
});

test("a supersedes amendment without a guard id is not applied (#6083)", () => {
  const a = applyAmendments({ requirements: [], deliverables: [] }, [{ kind: "supersedes", why: "x" }, { kind: "supersedes", guard: "abc", why: "x" }]);
  assert.deepEqual(a.contract.supersedes ?? [], []);
});

test("a lane touching no guarded hunk selects nothing and runs no git or test", async () => {
  const { d, guard } = fixture();
  put(d, "src/other.mjs", "export const x = 2;\n");
  commit(d, "unrelated");
  const calls = [];
  const git = async (a) => { calls.push(a[0]); return gitIn(d)(a); };
  const r = await selectGuards({ guards: [guard], files: files(d), git, base: "origin/main" });
  assert.deepEqual(r.selected, []);
  assert.deepEqual(calls, [], "no git call at all");
  // same file as the guard but lines far from the hunk, with the guard's commit not the blamed one
  const big = { ...guard, hunks: [{ file: "src/a.mjs", start: 200, end: 210 }] };
  assert.deepEqual((await selectGuards({ guards: [big], files: files(d).concat("src/a.mjs"), git: gitIn(d), base: "origin/main" })).selected, []);
});

test("deleting or editing a guard's test selects it even when no guarded line changed", async () => {
  const { d, guard } = fixture();
  sh(d, "rm", "-q", "src/a.test.mjs");
  commit(d, "drop test");
  const { selected, r } = await gate(d, guard);
  assert.equal(selected.length, 1);
  assert.match(selected[0].reason, /edits or deletes its test/);
  assert.deepEqual(r.failures, [], "the base test still passes against the unchanged code");
  assert.equal(r.runs.length, 1);
});

test("a base test that cannot run in the cap, or has no known runner, is skipped and never blocks", async () => {
  const { d, guard } = fixture();
  put(d, "src/a.mjs", "export function price() {\n  return 1;\n}\n");
  commit(d, "revert");
  const git = gitIn(d);
  const { selected, mergeBase } = await selectGuards({ guards: [guard], files: files(d), git, base: "origin/main" });
  const slow = await runGuards({ selected, mergeBase, contract: {}, git, runCommand: async () => ({ rc: 124, output: "" }), cwd: d, env: {} });
  assert.deepEqual(slow.failures, []);
  assert.match(slow.skipped[0], /guard cap/);
  const none = await runGuards({ selected: [{ guard: { ...guard, tests: [{ path: "src/a.test.rb" }] }, reason: "" }], mergeBase, contract: {}, git, runCommand, cwd: d, env: {} });
  assert.match(none.skipped[0], /no runner/);
  assert.equal(existsSync(join(d, basePathOf("src/a.test.mjs"))), false);
});

test("a verify.guard_command template wins over the contract and the fallbacks (#4792)", async () => {
  const gc = { ".py": "scripts/pytest {path}" };
  assert.equal(commandFor("tests/test_a__guardbase.py", {}, gc), "scripts/pytest tests/test_a__guardbase.py");
  assert.equal(commandFor("tests/test_a__guardbase.py", { validate: [{ command: "pytest -q tests/test_a.py" }] }, gc), "scripts/pytest tests/test_a__guardbase.py");
  assert.equal(commandFor("tests/test_a__guardbase.py", {}, { ".py": "uv run pytest -q" }), "uv run pytest -q tests/test_a__guardbase.py");
  assert.equal(commandFor("src/a.test__guardbase.mjs", {}, gc), "node --test src/a.test__guardbase.mjs");
  const { d, guard } = fixture();
  put(d, "src/a.mjs", "export function price() {\n  return 1;\n}\n");
  commit(d, "revert");
  const git = gitIn(d);
  const { selected, mergeBase } = await selectGuards({ guards: [guard], files: files(d), git, base: "origin/main" });
  const seen = [];
  const r = await runGuards({ selected, mergeBase, contract: {}, guardCommand: { ".mjs": "run-it {path}" }, git, runCommand: async (a) => { seen.push(a); return { rc: 0, output: "" }; }, cwd: d, env: {} });
  assert.equal(r.runs.length, 1);
  assert.equal(seen[0].command, "run-it src/a.test__guardbase.mjs");
  assert.equal(seen[0].cwd, d);
});

test("pytest-style guards run through the contract's own validate command with the path substituted", () => {
  assert.equal(commandFor("tests/test_a__guardbase.py", { validate: [{ command: "pytest -q tests/test_a.py" }] }), "pytest -q tests/test_a__guardbase.py");
  assert.equal(commandFor("tests/test_a__guardbase.py", {}), "python -m pytest -q tests/test_a__guardbase.py");
  assert.equal(commandFor("src/a.test__guardbase.mjs", { validate: [{ command: "node --test src/a.test.mjs -t x" }] }), "node --test src/a.test__guardbase.mjs");
  assert.equal(commandFor("a.rb", {}), null);
  assert.equal(basePathOf("src/a.test.mjs"), "src/a.test__guardbase.mjs");
});

test("oldRanges reads old-side lines of non-test files and skips pure insertions", () => {
  const diff = "--- a/src/a.mjs\n+++ b/src/a.mjs\n@@ -3,2 +3 @@\n-a\n-b\n+c\n@@ -9,0 +9,2 @@\n+x\n+y\n@@ -20 +19,0 @@\n-z\n--- a/src/a.test.mjs\n+++ b/src/a.test.mjs\n@@ -1 +1 @@\n";
  assert.deepEqual(oldRanges(diff), { "src/a.mjs": [[3, 4], [20, 20]] });
});

test("guardFailures keeps only failing runs and loadGuards falls back to a stale index when GitHub is down", async () => {
  assert.deepEqual(guardFailures([{ issue: 1, rc: 0 }]), []);
  const root = tmpDir("guardgate-idx-");
  const fs = await import("node:fs");
  const { writeIndex } = await import("./guards.mjs");
  writeIndex("o/r", [{ issue: 3 }], { root });
  const old = new Date(Date.now() - 48 * 3600000);
  fs.utimesSync(join(root, "o_r.json"), old, old);
  const down = await loadGuards({ repo: "o/r", gh: async () => { throw new Error("offline"); }, root });
  assert.deepEqual(down, [{ issue: 3 }]);
  assert.deepEqual(await loadGuards({ repo: "o/none", gh: async () => "[]", root }), []);
});

test("guard_broken detail names the supersedes override and survives the resume prompt", async () => {
  const { d, guard } = fixture();
  put(d, "src/a.mjs", "export function price() {\n  return 3;\n}\n");
  commit(d, "change");
  const { r } = await gate(d, guard);
  assert.match(r.failures[0].detail, /"kind":"supersedes","guard":"#7"/);
  assert.match(r.failures[0].detail, /adding a code to an enum/);
  assert.match(conformanceResumePrompt(r.failures), /"kind":"supersedes","guard":"#7"/);
  assert.match(builderImplementPrompt("local"), /"kind":"supersedes","guard":"#N"/);
});

test("an additive enum change that updates its coverage test fails the guard without supersedes and passes with it", async () => {
  const d = tmpDir("guardgate-enum-");
  const cov = (codes) => `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { CODES } from "./codes.mjs";\ntest("every enum code has a declared coverage entry", () => assert.deepEqual(Object.values(CODES).sort(), ${JSON.stringify(codes)}));\n`;
  sh(d, "init", "-q", "-b", "main");
  put(d, "src/codes.mjs", "export const CODES = {\n  A: \"a\",\n};\n");
  put(d, "src/codes.test.mjs", cov(["a"]));
  sh(d, "add", "-A"); sh(d, "commit", "-qm", "fix: codes");
  const sha = sh(d, "rev-parse", "HEAD").trim();
  sh(d, "update-ref", "refs/remotes/origin/main", "HEAD");
  sh(d, "checkout", "-qb", "lane");
  put(d, "src/codes.mjs", "export const CODES = {\n  A: \"a\",\n  B: \"b\",\n};\n");
  put(d, "src/codes.test.mjs", cov(["a", "b"]));
  commit(d, "add code b");
  const guard = { v: 1, issue: 5, pr: 6, merge_sha: sha, tests: [{ path: "src/codes.test.mjs", ids: [] }], hunks: [{ file: "src/codes.mjs", start: 2, end: 2, symbol: "CODES" }], why: "enum coverage" };
  const { selected, r } = await gate(d, guard);
  assert.equal(selected.length, 1);
  assert.equal(r.failures.length, 1, JSON.stringify({ runs: r.runs, skipped: r.skipped }));
  const contract = { requirements: [], deliverables: [{ id: "D1", path: "src/codes.mjs" }, { id: "D2", path: "src/codes.test.mjs" }], validate: [] };
  const base = { result: {}, changedFiles: files(d), guardFailures: r.failures };
  const without = precheck({ contract, ...base });
  assert.deepEqual(without.failures.filter((f) => f.kind === "guard_broken").map((f) => f.guard), ["#5"]);
  const a = applyAmendments(contract, [{ kind: "supersedes", guard: "#5", why: "new code added to the closed enum" }]);
  const withIt = precheck({ contract: a.contract, ...base });
  assert.deepEqual(withIt.failures.filter((f) => f.kind === "guard_broken"), []);
});

// #4968: a guard test already red on the merge base must not block the lane
const FLAKY = (v) => `${TEST_SRC(v)}test("env dependent", () => assert.fail("red on base"));\n`;
const revert = (d) => { put(d, "src/a.mjs", "export function price() {\n  return 1;\n}\n"); commit(d, "revert"); };

test("a guard test that already fails on base is skipped (fails on base), not guard_broken", async () => {
  const { d, guard } = fixture(FLAKY(2));
  put(d, "src/a.mjs", "export function price() {\n  return 1 + 1;\n}\n"); // harmless edit of the guarded line
  commit(d, "refactor");
  const { selected, r } = await gate(d, guard);
  assert.equal(selected.length, 1);
  assert.equal(r.failures.length, 0, JSON.stringify(r));
  assert.ok(r.skipped.some((x) => /guard #7 .*fails on base/.test(x)), r.skipped.join("|"));
});

test("a test that passes on base and fails on the lane is blocked, with no skip", async () => {
  const { d, guard } = fixture();
  revert(d);
  const { r } = await gate(d, guard);
  assert.equal(r.failures.length, 1);
  assert.deepEqual(r.skipped, []);
  assert.match(r.failures[0].detail, /failing tests: price is 2:/);
});

test("a new failure in a file that already had one is blocked and its name leads the detail", async () => {
  const { d, guard } = fixture(FLAKY(2));
  revert(d);
  const { r } = await gate(d, guard);
  assert.equal(r.failures.length, 1, JSON.stringify({ skipped: r.skipped }));
  const detail = r.failures[0].detail;
  assert.match(detail, /failing tests: price is 2:\n/, "only the new failure is named");
  assert.ok(detail.indexOf("failing tests:") < detail.indexOf("env dependent"), "names precede the output tail (any reporter)");
});

test("a passing guard adds no baseline worktree, and a failing one removes its worktree", async () => {
  const pass = fixture();
  const calls = [];
  const spy = (cwd) => async (args) => { calls.push(args[0]); return sh(cwd, ...args); };
  put(pass.d, "src/a.mjs", "export function price() {\n  return 1 + 1;\n}\n"); commit(pass.d, "refactor");
  let git = spy(pass.d);
  let { selected, mergeBase } = await selectGuards({ guards: [pass.guard], files: files(pass.d), git, base: "origin/main" });
  calls.length = 0;
  const ok = await runGuards({ selected, mergeBase, contract: {}, git, runCommand, cwd: pass.d, env: process.env });
  assert.equal(ok.failures.length, 0);
  assert.ok(!calls.includes("worktree"), calls.join(","));
  const bad = fixture();
  revert(bad.d);
  git = spy(bad.d);
  ({ selected, mergeBase } = await selectGuards({ guards: [bad.guard], files: files(bad.d), git, base: "origin/main" }));
  calls.length = 0;
  const r = await runGuards({ selected, mergeBase, contract: {}, git, runCommand, cwd: bad.d, env: process.env });
  assert.equal(r.failures.length, 1);
  assert.ok(calls.includes("worktree"));
  assert.equal(sh(bad.d, "worktree", "list").trim().split("\n").length, 1, "baseline worktree removed");
});

test("the baseline rerun uses the verify.guard_command runner, so a real break still blocks", async () => {
  const { d, guard } = fixture();
  revert(d);
  const git = gitIn(d);
  const { selected, mergeBase } = await selectGuards({ guards: [guard], files: files(d), git, base: "origin/main" });
  const seen = [];
  // run-it only exists through guard_command: the lane copy fails, the base copy passes
  const r = await runGuards({ selected, mergeBase, contract: {}, guardCommand: { ".mjs": "run-it {path}" }, git, runCommand: async (a) => {
    seen.push(a);
    return a.cwd === d ? { rc: 1, output: "not ok 1 - price is 2\n" } : { rc: 0, output: "ok 1 - price is 2\n" };
  }, cwd: d, env: {} });
  assert.deepEqual(seen.map((s) => s.command), ["run-it src/a.test__guardbase.mjs", "run-it src/a.test.mjs"]);
  assert.notEqual(seen[1].cwd, d, "baseline runs in the merge-base worktree");
  assert.equal(r.failures.length, 1, JSON.stringify(r.skipped));
});

test("a baseline that cannot run is skipped, never blocking", async () => {
  const { d, guard } = fixture();
  revert(d);
  const git = async (a) => { if (a[0] === "worktree" && a[1] === "add") throw new Error("no worktree"); return sh(d, ...a); };
  const { selected, mergeBase } = await selectGuards({ guards: [guard], files: files(d), git, base: "origin/main" });
  const r = await runGuards({ selected, mergeBase, contract: {}, git, runCommand, cwd: d, env: process.env });
  assert.equal(r.failures.length, 0);
  assert.match(r.skipped[0], /baseline unavailable \(no worktree\)/);
});

test("failingNames reads TAP, spec and pytest output and ignores skips", () => {
  assert.deepEqual(failingNames("ok 1 - a\nnot ok 2 - b c\n    not ok 1 - nested # SKIP why\nnot ok 3 - d # TODO x"), ["b c"]);
  assert.deepEqual(failingNames("  ✖ spec one (1.2ms)\n✖ failing tests:\n  ✖ spec one (1.2ms)"), ["spec one"]);
  assert.deepEqual(failingNames("FAILED tests/t.py::test_x - assert 1 == 2"), ["tests/t.py::test_x"]);
  assert.equal(failingNames("all fine"), null);
});

test("guards sharing one runner run as one invocation over the union of base copies; a red batch falls back per file (#5436)", async () => {
  const guard = (issue, path) => ({ v: 1, issue, pr: issue, merge_sha: "a".repeat(40), tests: [{ path, ids: [] }], hunks: [], why: `g${issue}` });
  const selected = [{ guard: guard(1, "src/a.test.mjs"), reason: "r" }, { guard: guard(2, "src/b.test.mjs"), reason: "r" }, { guard: guard(3, "src/a.test.mjs"), reason: "r" }];
  const fs = { ...nodeFs, mkdirSync() {}, writeFileSync() {}, rmSync() {} };
  const git = async () => "body";
  const calls = [];
  const green = await runGuards({ selected, mergeBase: "base", contract: {}, git, fs, cwd: "/w", env: {}, runCommand: async (a) => { calls.push(a.command); return { rc: 0, output: "ok" }; } });
  assert.deepEqual(calls, ["node --test src/a.test__guardbase.mjs src/b.test__guardbase.mjs"]);
  assert.equal(green.runs.length, 3);
  assert.equal(green.batches, 1);
  assert.equal(green.failures.length, 0);
  const seen = [];
  const red = await runGuards({ selected: selected.slice(0, 2), mergeBase: "base", contract: {}, git, fs, cwd: "/w", env: {}, runCommand: async (a) => {
    seen.push(a.command);
    return a.cwd !== "/w" || /a\.test__guardbase\.mjs$/.test(a.command) ? { rc: 0, output: "ok" } : { rc: 1, output: "not ok 1 - b\n" };
  } });
  assert.equal(seen[0], "node --test src/a.test__guardbase.mjs src/b.test__guardbase.mjs");
  assert.ok(seen.length > 2, "the failed batch reran per file");
  assert.equal(red.batches, 0);
  assert.deepEqual(red.failures.map((f) => f.guard), ["#2"], "the failing guard is still attributed to its own test");
});

test("a template that does not end in the path is never batched", async () => {
  const guard = (issue, path) => ({ v: 1, issue, pr: issue, merge_sha: "a".repeat(40), tests: [{ path, ids: [] }], hunks: [], why: "w" });
  const fs = { ...nodeFs, mkdirSync() {}, writeFileSync() {}, rmSync() {} };
  const calls = [];
  await runGuards({ selected: [{ guard: guard(1, "a.test.mjs"), reason: "r" }, { guard: guard(2, "b.test.mjs"), reason: "r" }], mergeBase: "b", contract: {}, guardCommand: { ".mjs": "run {path} --quiet" }, git: async () => "x", fs, cwd: "/w", env: {}, runCommand: async (a) => { calls.push(a.command); return { rc: 0, output: "" }; } });
  assert.deepEqual(calls.sort(), ["run a.test__guardbase.mjs --quiet", "run b.test__guardbase.mjs --quiet"]);
});

test("a template that repeats the path is never batched", async () => {
  const guard = (issue, path) => ({ v: 1, issue, pr: issue, merge_sha: "a".repeat(40), tests: [{ path, ids: [] }], hunks: [], why: "w" });
  const fs = { ...nodeFs, mkdirSync() {}, writeFileSync() {}, rmSync() {} };
  const calls = [];
  await runGuards({ selected: [{ guard: guard(1, "a.test.mjs"), reason: "r" }, { guard: guard(2, "b.test.mjs"), reason: "r" }], mergeBase: "b", contract: {}, guardCommand: { ".mjs": "run {path} {path}" }, git: async () => "x", fs, cwd: "/w", env: {}, runCommand: async (a) => { calls.push(a.command); return { rc: 0, output: "" }; } });
  assert.ok(calls.every((c) => !c.includes("a.test__guardbase.mjs") || !c.includes("b.test__guardbase.mjs")), "no single invocation spans both files");
});

const WEAK_SRC = `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { readFileSync } from "node:fs";\nconst src = readFileSync("src/a.mjs", "utf8");\ntest("price literal", () => assert.match(src, /return 2;/));\n`;

test("#5752: a broken weak guard (literal-presence test) is a review note, never guard_broken", async () => {
  const { d, guard } = fixture(WEAK_SRC);
  put(d, "src/a.mjs", "export function price() {\n  return 3;\n}\n");
  commit(d, "change");
  const { r } = await gate(d, guard);
  assert.equal(r.runs.length, 1, JSON.stringify(r.skipped));
  assert.equal(r.runs[0].weak, true);
  assert.notEqual(r.runs[0].rc, 0);
  assert.deepEqual(r.failures, [], "weak guards never park");
  const notes = weakGuardNotes(r.runs);
  assert.deepEqual(notes.map((n) => [n.guard, n.test]), [["#7", "src/a.test.mjs"]]);
  assert.match(notes[0].note, /review note, not a park/);
  const pc = precheck({ contract: { requirements: [], deliverables: [{ id: "D1", path: "src/a.mjs" }], validate: [] }, result: {}, changedFiles: ["src/a.mjs"], guardFailures: r.failures });
  assert.equal(pc.ok, true, JSON.stringify(pc.failures));
});

test("#5752: a broken behavioural guard stays strong: guard_broken and no weak note", async () => {
  const { d, guard } = fixture();
  put(d, "src/a.mjs", "export function price() {\n  return 3;\n}\n");
  commit(d, "change");
  const { r } = await gate(d, guard);
  assert.equal(r.runs[0].weak, false);
  assert.deepEqual(r.failures.map((f) => f.kind), ["guard_broken"]);
  assert.deepEqual(weakGuardNotes(r.runs), []);
  assert.deepEqual(guardFailures([{ issue: 1, test: "t", rc: 1, weak: true, output: "" }]), [], "guardFailures excludes weak runs");
});

test("#5752: a mechanism amendment reaches supersededIds only for guards whose test files the lane deleted", () => {
  const sel = [
    { guard: { issue: 7, tests: [{ path: "src/a.test.mjs" }] } },
    { guard: { issue: 8, tests: [{ path: "src/b.test.mjs" }, { path: "src/c.test.mjs" }] } },
    { guard: { issue: 9, tests: [{ path: "src/d.test.mjs" }] } },
  ];
  const contract = { mechanisms: [{ mechanism: "keyword triage", why: "replaced by the scorer" }], supersedes: [{ guard: "#9", why: "own" }] };
  const ids = supersededIds(contract, sel, ["src/a.test.mjs", "src/b.test.mjs", "src/d.test.mjs"]);
  assert.deepEqual(ids.map((s) => s.guard), ["#9", "#7"], "#8 keeps a surviving test; #9 is listed once");
  assert.match(ids[1].why, /mechanism keyword triage removed: replaced by the scorer/);
  assert.deepEqual(supersededIds({ supersedes: [] }, sel, ["src/a.test.mjs"]), [], "no mechanism: deleted tests retire nothing");
  assert.deepEqual(supersededIds(contract, sel).map((s) => s.guard), ["#9"], "no removed paths: per-guard rows only");
});

test("the implement prompt's final checklist lists each preserve row (R4)", () => {
  const p = builderImplementPrompt("local", { preserve: [{ id: "P1", what: "bin/a.mjs keeps its export" }, { id: "P2", what: "stats fields stay" }] });
  assert.match(p, /Final checklist, preserve rows[^\n]*\n- \[ \] P1: bin\/a\.mjs keeps its export\n- \[ \] P2: stats fields stay/);
  for (const none of [null, [], [{ id: "P3" }]]) { assert.equal(preserveChecklist(none), ""); assert.doesNotMatch(builderImplementPrompt("local", { preserve: none }), /Final checklist/); }
});

test("loadGuards stays within its rebuild budget when the register crawl is slow, and writes no index", async () => {
  const root = tmpDir("guardgate-slow-");
  const t0 = Date.now();
  const slow = () => new Promise((res) => setTimeout(() => res("[]"), 300));
  assert.deepEqual(await loadGuards({ repo: "o/slow", gh: slow, root, budgetMs: 50 }), []);
  assert.ok(Date.now() - t0 < 1500, "returned within the budget, not after the crawl");
  assert.equal(nodeFs.existsSync(join(root, "o_slow.json")), false);
});

// #6713: sibling module "probes" (bin/lean/probes.mjs) is not enumerated here.
// #6715: sibling module "testpolicy" (bin/lean/testpolicy.mjs) is not enumerated here.

// #6714: sibling module "verify-runner" (bin/lean/verify-runner.mjs) is not enumerated here.
// #6649: sibling module "prodwatch-digest" (bin/lean/prodwatch-digest.mjs) is not enumerated here.
