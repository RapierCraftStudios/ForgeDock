// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6742: an open PR from outside the pipeline that links an issue holds it: matcher, gh reads, claim check and the batch runner.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { claimingPr, linksIssue, openClaimingPr, makeClaimCheck, overridden, OVERRIDE_MARKER } from "./claimed.mjs";
import { orchestrate } from "./orchestrate.mjs";

const pr = (o) => ({ number: 50, title: "t", body: "", headRefName: "hand/fix", closingIssuesReferences: [], ...o });
const ghOf = (prs, comments = []) => async (a) => (a[0] === "pr" ? JSON.stringify(prs) : a[0] === "issue" && a[1] === "view" ? JSON.stringify({ comments }) : "");

describe("#6742 claim matcher", () => {
  it("foreign open PR claims the issue", () => assert.equal(claimingPr([pr({ body: "work" , closingIssuesReferences: [{ number: 7 }] })], 7)?.number, 50));
  it("closing keyword claims", () => { for (const k of ["Closes #7", "fixes #7", "Resolved: #7"]) assert.equal(claimingPr([pr({ body: k })], 7)?.number, 50, k); });
  it("closingIssuesReferences claims", () => assert.equal(claimingPr([pr({ closingIssuesReferences: [{ number: 7 }] })], 7)?.number, 50));
  it("bare reference in body or title is not a claim", () => {
    assert.equal(claimingPr([pr({ body: "follow-ups: #7, #8" })], 7), null);
    assert.equal(claimingPr([pr({ title: "tweak (#7)" })], 7), null);
    assert.equal(claimingPr([pr({ body: "Fixes #3\nfollow-up: #7" })], 7), null);
  });
  it("does not match other numbers or longer ones", () => {
    assert.equal(claimingPr([pr({ body: "Closes #70, refs #17, org/repo#7" })], 7), null);
    assert.equal(linksIssue(pr({ body: "v#7" }), 7), false);
  });
  it("own pipeline PR is not a claim", () => assert.equal(claimingPr([pr({ headRefName: "feat/issue-7-lean", body: "Closes #7" })], 7), null));
  it("another issue's pipeline PR mentioning the issue is not a claim", () => assert.equal(claimingPr([pr({ headRefName: "feat/issue-9-lean", body: "sibling of #7" })], 7), null));
  it("closed unmerged and merged foreign PRs are never listed by the open read: no claim", async () => {
    let args = null;
    const r = await openClaimingPr({ gh: async (a) => { args = a; return "[]"; }, repo: "o/r", issue: 7 });
    assert.equal(r, null);
    assert.ok(args.includes("open") && !args.includes("all"), "reads open PRs only");
  });
  it("a failed read fails open", async () => assert.equal(await openClaimingPr({ gh: async () => { throw new Error("gh"); }, repo: "o/r", issue: 7 }), null));
  it("open foreign PR is reported with its number", async () => assert.deepEqual(await openClaimingPr({ gh: ghOf([pr({ body: "Closes #7" })]), repo: "o/r", issue: 7 }), { pr: 50, title: "t" }));
});

describe("#6742 claim check", () => {
  it("comments once per (issue, PR) and holds the issue", async () => {
    const posted = [];
    const gh = async (a) => { if (a[1] === "comment") { posted.push(a.at(-1)); return ""; } return ghOf([pr({ body: "Closes #7" })], posted.map((body) => ({ body })))(a); };
    const check = makeClaimCheck({ gh, repo: "o/r" });
    assert.equal((await check([7, 8])).get(7).pr, 50);
    await check([7, 8]);
    assert.equal(posted.length, 1);
    assert.match(posted[0], /claimed\.open_pr/);
    assert.match(posted[0], /#50/);
  });
  it("an override comment naming the PR admits the issue", async () => {
    const gh = ghOf([pr({ body: "Closes #7" })], [{ body: `<!-- ${OVERRIDE_MARKER} pr=50 -->` }]);
    assert.equal((await makeClaimCheck({ gh, repo: "o/r" })([7])).size, 0);
    assert.equal(await overridden({ gh, repo: "o/r", issue: 7, pr: 51 }), false);
  });
});

describe("#6742 batch runner", () => {
  const MERGED = { terminalReason: "merged", pr: 1 };
  const go = async (claimCheck, extra = {}) => {
    const ran = [], updates = [];
    const p = orchestrate({ issues: [1], parallel: 1, pollMs: 5, claimEveryMs: 0, claimCheck, readBody: async () => "", runOne: async (n) => { ran.push(n); return MERGED; }, onUpdate: (r) => updates.push(r), ...extra });
    return { p, ran, updates };
  };
  it("a claimed issue is not launched, logs claimed.open_pr with the PR, and is admitted once the PR closes unmerged", async () => {
    let claimed = true, calls = 0;
    const { p, ran, updates } = await go(async () => { calls++; if (calls >= 3) claimed = false; return claimed ? new Map([[1, { pr: 50 }]]) : new Map(); });
    await p;
    assert.ok(calls >= 3, "re-checked on later passes");
    assert.deepEqual(ran, [1], "launched only after the claim cleared");
    const logged = updates.filter((u) => u.code === "claimed.open_pr");
    assert.equal(logged.length, 1, "logged once");
    assert.equal(logged[0].claimed.open_pr, 50);
  });
  it("without a claim the lane launches (own PR resume path is unaffected)", async () => {
    const { p, ran } = await go(async () => new Map());
    await p;
    assert.deepEqual(ran, [1]);
  });
  it("a closed issue is dropped by the dispatch check, never launched", async () => {
    let calls = 0;
    const { p, ran } = await go(async () => (++calls < 2 ? new Map([[1, { pr: 50 }]]) : new Map()), { dispatchCheck: async () => ({ outcome: "merged", detail: "closed" }) });
    const rows = await p;
    assert.deepEqual(ran, []);
    assert.equal(rows[0].outcome, "merged");
  });
  it("no claimCheck seam (forced batch): launches at once", async () => {
    const { p, ran } = await go(null);
    await p;
    assert.deepEqual(ran, [1]);
  });
});
