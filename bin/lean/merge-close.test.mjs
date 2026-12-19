// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mergeCloses, awaitingReleaseNote, AWAITING_RELEASE_MARKER } from "./merge-close.mjs";
import { closeMergedIssue } from "./lean.mjs";

describe("#6973 merge-close rule", () => {
  it("only a merge into a default branch closes; develop, staging, milestone/* and release/* do not; unknown fails closed", () => {
    assert.equal(mergeCloses("main", ["main"]), true);
    assert.equal(mergeCloses("trunk", ["main", "trunk"]), true);
    for (const b of ["develop", "staging", "milestone/v2", "release/20261219-1", "lane/x"]) assert.equal(mergeCloses(b, ["main"]), false, b);
    assert.equal(mergeCloses("", ["main"]), false);
    assert.equal(mergeCloses(null, ["main"]), false);
    assert.equal(mergeCloses("main", []), false);
    assert.equal(mergeCloses("main", undefined), false);
  });
  it("the awaiting-release note names the target and the merged head, carries the tracked remainder and never says closed", () => {
    const b = awaitingReleaseNote({ pr: 45026, target: "develop", head: "37c39cdbce6dcda068617ff1a0f262910c28fc90", tracked: ["#44451"] });
    assert.match(b, /Merged into `develop` by PR #45026 \(merged at 37c39cdbce6dcda068617ff1a0f262910c28fc90\)/);
    assert.match(b, /tracked in #44451/);
    assert.match(b, /workflow:merged/);
    assert.doesNotMatch(b, /Closed as completed/i);
    assert.doesNotMatch(b, /FORGE:TRACKED/, "not a hand-off for the live reconcile");
    assert.equal(AWAITING_RELEASE_MARKER, "FORGE:AWAITING_RELEASE");
  });
  it("closeMergedIssue close:false labels workflow:merged and never calls issue close (nor the close guard)", async () => {
    const calls = [];
    const gh = async (a) => { calls.push(a); if (a[0] === "issue" && a[1] === "view") return JSON.stringify({ labels: [{ name: "workflow:in-review" }] }); return ""; };
    await closeMergedIssue({ gh, repo: "o/r", issue: 7, branch: "feat/issue-7-lean", close: false });
    assert.ok(!calls.some((a) => a[0] === "issue" && a[1] === "close"));
    assert.ok(calls.some((a) => a[0] === "issue" && a[1] === "edit" && a.includes("workflow:merged")));
    assert.ok(calls.some((a) => a.join(" ").includes("DELETE repos/o/r/git/refs/heads/feat/issue-7-lean")));
  });
});
