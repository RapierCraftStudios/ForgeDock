// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { findSiblingDuplicates, siblingDuplicates, siblingDedupeMode, mergedDuplicate, supersededComment, jaccard } from "./sibling-dup.mjs";

const body = (n) => `**Parent**: #100\n\nMove the observability stack to netcup. Change deploy/netcup/observability.yml and scripts/test-netcup-observability.sh.${n ?? ""}`;
const sib = (number, extra = {}) => ({ number, title: "Move observability to netcup", body: body(), ...extra });
const pr = (number, issue, extra = {}) => ({ number, headRefName: `feat/issue-${issue}-lean`, body: "", state: "MERGED", mergedAt: "2026-11-25T10:00:00Z", files: [], ...extra });
const mine = { issue: 2, title: "Move observability to netcup", body: body() };

describe("findSiblingDuplicates", () => {
  it("flags a sibling with the same scope that has a merged PR", () => {
    const r = findSiblingDuplicates({ ...mine, siblings: [sib(1)], prs: [pr(50, 1)] });
    assert.equal(r.length, 1);
    assert.deepEqual([r[0].sibling, r[0].pr, r[0].state], [1, 50, "merged"]);
    assert.equal(mergedDuplicate(r).sibling, 1);
  });
  it("does not flag an unrelated sibling", () => {
    const other = sib(3, { title: "Add login rate limit", body: "**Parent**: #100\n\nThrottle src/auth/login.ts to five tries a minute." });
    assert.deepEqual(findSiblingDuplicates({ ...mine, siblings: [other], prs: [pr(51, 3)] }), []);
  });
  it("does not flag a sibling nobody built, nor the issue's own PR", () => {
    assert.deepEqual(findSiblingDuplicates({ ...mine, siblings: [sib(1)], prs: [] }), []);
    assert.deepEqual(findSiblingDuplicates({ ...mine, siblings: [sib(1)], prs: [pr(52, 2)] }), []);
  });
  it("reports open and merged siblings separately, merged first; only merged is actionable", () => {
    const r = findSiblingDuplicates({ ...mine, siblings: [sib(1), sib(4)], prs: [pr(53, 1, { state: "OPEN", mergedAt: null }), pr(54, 4)] });
    assert.deepEqual(r.map((x) => x.state), ["merged", "open"]);
    const open = findSiblingDuplicates({ ...mine, siblings: [sib(1)], prs: [pr(53, 1, { state: "OPEN", mergedAt: null })] });
    assert.equal(mergedDuplicate(open), null);
  });
  it("does not match a closed unmerged PR", () => {
    assert.deepEqual(findSiblingDuplicates({ ...mine, siblings: [sib(1)], prs: [pr(55, 1, { state: "CLOSED", mergedAt: null })] }), []);
  });
});

describe("siblingDuplicates (gh)", () => {
  const io = (kids, prs, fail = false) => ({ gh: async (a) => { if (fail) throw new Error("gh down"); return JSON.stringify(a[0] === "issue" ? kids : prs); } });
  const run = (i) => siblingDuplicates({ repo: "o/r", io: i, issue: 2, title: mine.title, body: mine.body });
  it("finds the duplicate through gh", async () => { assert.equal((await run(io([sib(1)], [pr(50, 1)]))).length, 1); });
  it("ignores children of another parent", async () => { assert.deepEqual(await run(io([sib(1, { body: body().replace("#100", "#999") })], [pr(50, 1)])), []); });
  it("fails open on a gh failure", async () => { assert.deepEqual(await run(io([], [], true)), []); });
  it("returns nothing without a parent epic", async () => {
    assert.deepEqual(await siblingDuplicates({ repo: "o/r", io: io([sib(1)], [pr(50, 1)]), issue: 2, title: "t", body: "no parent here" }), []);
  });
});

describe("mode and helpers", () => {
  it("defaults to shadow; honours off and enforce", () => {
    assert.equal(siblingDedupeMode(undefined), "shadow");
    assert.equal(siblingDedupeMode("bogus"), "shadow");
    assert.equal(siblingDedupeMode("Enforce"), "enforce");
    assert.equal(siblingDedupeMode("off"), "off");
  });
  it("comment names the sibling and PR; jaccard handles empties", () => {
    assert.match(supersededComment({ sibling: 1, pr: 50, paths: 1, text: 1 }), /Superseded by merged sibling #1 \(PR #50\)/);
    assert.equal(jaccard([], ["a"]), 0);
  });
});
