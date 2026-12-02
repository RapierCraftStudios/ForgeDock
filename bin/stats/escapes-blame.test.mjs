// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blameEscapes, blameProbes, creditMap, excludedClass, fixLinks, isCarrier, parseEscapesConfig } from "./escapes-blame.mjs";

const NOW = Date.parse("2026-12-01T00:00:00Z");
const at = (d) => new Date(NOW - d * 86400000).toISOString();
let dir;
const g = (...a) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
const file = (n, lines) => writeFileSync(join(dir, "src.js"), `${lines.map((l, i) => `${l}${n}${i}`).join("\n")}\n`);
const issues = [{ number: 5, title: "broken", labels: [{ name: "bug" }], createdAt: at(30) }];
const base = (extra = {}) => ({ now: NOW, issues, minBlamedLines: 6, ...extra });

describe("escapes-blame fixture repo (R1, R2)", () => {
  let shas;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "escblame-"));
    g("init", "-q", "-b", "main"); file("a", Array(10).fill("x")); g("add", "."); g("commit", "-qm", "base");
    g("checkout", "-qb", "staging");
    g("checkout", "-qb", "feat/issue-7-lean"); file("b", Array(10).fill("y")); g("commit", "-qam", "feat: thing (#999)");
    g("checkout", "-q", "staging"); g("merge", "--no-ff", "-qm", "Merge PR 10", "feat/issue-7-lean"); const lane = g("rev-parse", "HEAD");
    file("c", Array(10).fill("z")); g("commit", "-qam", "fix: repair (#5)"); const fix = g("rev-parse", "HEAD");
    g("checkout", "-q", "main"); g("merge", "--no-ff", "-qm", "Release", "staging"); const rel = g("rev-parse", "HEAD");
    shas = { lane, fix, rel, base: g("rev-list", "--max-parents=0", "HEAD") };
  });
  after(() => rmSync(dir, { recursive: true, force: true }));
  const prs = () => [
    { number: 999, title: "unrelated", headRefName: "feat/other", mergedAt: at(60), mergeSha: shas.base, additions: 10, deletions: 0 },
    { number: 10, title: "feat: thing", headRefName: "feat/issue-7-lean", mergedAt: at(40), mergeSha: shas.lane, additions: 100, deletions: 0 },
    { number: 30, title: "fix: repair #5", headRefName: "fix/repair-5", mergedAt: at(35), mergeSha: shas.fix, additions: 10, deletions: 10 },
    { number: 20, title: "Release staging", headRefName: "staging", mergedAt: at(30), mergeSha: shas.rel, additions: 5000, deletions: 0 },
  ];
  it("R1: the release PR re-merging the lane's commits gets no credit; the lane PR does", () => {
    const git = blameProbes(dir), credit = creditMap(prs(), git);
    const laneCommit = g("rev-parse", `${shas.lane}^2`);
    assert.equal(credit.get(laneCommit), 10);
    assert.ok(![...credit.values()].includes(20));
    const r = blameEscapes(base({ prs: prs(), git }));
    assert.equal(r.windows.reduce((n, w) => n + w.bug_introducing_prs, 0), 1);
    assert.equal(r.excluded_bugs.invalid, 0);
  });
  it("R2: a (#N) commit subject that is not a trunk squash merge is not credited to N", () => {
    const git = blameProbes(dir), laneCommit = g("rev-parse", `${shas.lane}^2`);
    assert.match(g("log", "-1", "--format=%s", laneCommit), /\(#999\)/);
    const credit = creditMap(prs(), git);
    assert.equal(credit.get(laneCommit), 10);
    assert.ok(!credit.has(laneCommit) || credit.get(laneCommit) !== 999);
  });
  it("R6: below min_blamed_lines the lane is not bug-introducing", () => {
    const r = blameEscapes(base({ prs: prs(), git: blameProbes(dir), minBlamedLines: 11 }));
    assert.equal(r.windows.reduce((n, w) => n + w.bug_introducing_prs, 0), 0);
  });
});

describe("escapes-blame linkage and exclusion (R3, R4)", () => {
  const bugs = new Set([123]);
  it("R3: branch fix/foo-123 and feat/issue-123-lean link to bug 123", () => {
    assert.deepEqual(fixLinks({ headRefName: "fix/foo-123", title: "x" }, bugs), [123]);
    assert.deepEqual(fixLinks({ headRefName: "feat/issue-123-lean", title: "x" }, bugs), [123]);
    assert.deepEqual(fixLinks({ title: "fix thing (#123)" }, bugs), [123]);
    assert.deepEqual(fixLinks({ closingIssues: [{ number: 123 }] }, bugs), [123]);
  });
  it("negatives: other numbers, non-bugs and path-like refs do not link", () => {
    assert.deepEqual(fixLinks({ headRefName: "fix/foo-124", title: "see o/r#123" }, bugs), []);
    assert.deepEqual(fixLinks({ headRefName: "feat/issue-1234-lean" }, bugs), []);
  });
  it("carriers: release, milestone sync; not a lane PR", () => {
    assert.equal(isCarrier({ headRefName: "staging", title: "x" }), true);
    assert.equal(isCarrier({ headRefName: "x", title: "Release v1" }), true);
    assert.equal(isCarrier({ headRefName: "feat/issue-5-lean", title: "feat: releases page" }), false);
  });
  it("excluded classes", () => {
    assert.equal(excludedClass({ labels: ["bug"], stateReason: "NOT_PLANNED" }), "not_planned");
    assert.equal(excludedClass({ labels: ["bug", "invalid"] }), "invalid");
    assert.equal(excludedClass({ labels: ["bug"], title: "CI failure on main" }), "auto_filed");
    assert.equal(excludedClass({ labels: ["bug"], title: "Crash when CI config is empty" }), null);
    assert.equal(excludedClass({ labels: ["bug"], title: "x" }, () => true), "gap");
  });
  it("R4: window row has eligible PRs, kLOC, rate, censored flag and excluded counts", () => {
    const fake = { parents: () => [], revList: () => [], oldRanges: () => [{ file: "a.js", start: 1, end: 8 }], blame: () => Array(8).fill("c1") };
    const prs = [
      { number: 1, title: "feat", headRefName: "feat/issue-1-x", mergedAt: at(20), mergeSha: "c1", additions: 3000, deletions: 0 },
      { number: 2, title: "fix #5", headRefName: "fix/y", mergedAt: at(19), mergeSha: "f1", additions: 1, deletions: 1 },
      { number: 3, title: "recent", headRefName: "feat/issue-3-x", mergedAt: at(2), mergeSha: "c3", additions: 10, deletions: 0 },
    ];
    const issues = [{ number: 5, title: "b", labels: ["bug"] }, { number: 6, title: "b", labels: ["bug", "invalid"] }, { number: 8, title: "CI failure", labels: ["bug"] }];
    const r = blameEscapes({ prs, issues, git: fake, now: NOW, minBlamedLines: 6 });
    assert.deepEqual(r.excluded_bugs, { auto_filed: 1, invalid: 1, not_planned: 0, gap: 0 });
    const w = r.windows.find((x) => x.eligible_prs > 0), c = r.windows.find((x) => x.censored);
    assert.equal(w.bug_introducing_prs, 1);
    assert.equal(w.changed_kloc, 2.0 + 0.0, "lines capped at 2000 for PR 1 plus 2 for the fix");
    assert.equal(w.rate_per_10k_lines, Math.round((1 / (2002 / 10000)) * 100) / 100);
    assert.ok(c, "a window with an unobserved PR is censored");
  });
  it("config: default 6, nested or dotted override", () => {
    assert.equal(parseEscapesConfig(null).minBlamedLines, 6);
    assert.equal(parseEscapesConfig({ escapes: { min_blamed_lines: 9 } }).minBlamedLines, 9);
    assert.equal(parseEscapesConfig({ "escapes.min_blamed_lines": 3 }).minBlamedLines, 3);
  });
});
