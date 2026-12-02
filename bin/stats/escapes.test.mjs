// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { linkEscapes, renderEscapes, summarise } from "./escapes.mjs";

const lane = { number: 10, headRefName: "feat/issue-5-x", mergedAt: "2026-11-01T00:00:00Z", title: "t", body: "" };
const issue = (number, labels) => ({ number, title: "regression after #10", body: "broke", labels: labels.map((name) => ({ name })), createdAt: "2026-11-02T00:00:00Z" });

describe("escapes: defect:gap (#6415)", () => {
  it("excludes gap issues from attribution and counts them", () => {
    const recs = linkEscapes({ lanePrs: [lane], candPrs: [], candIssues: [issue(20, ["bug", "defect:gap"]), issue(21, ["bug", "defect:wrong"])] });
    assert.deepEqual(recs[0].links, [{ kind: "bug_issue", number: 21 }]);
    assert.deepEqual(recs[0].gaps, [20]);
    assert.equal(summarise(recs).gaps_excluded, 1);
  });
  it("a gap alone does not make the PR escaped, and the count is printed", () => {
    const recs = linkEscapes({ lanePrs: [lane], candPrs: [], candIssues: [issue(20, ["bug", "defect:gap"])] });
    assert.equal(recs[0].escaped, false);
    assert.match(renderEscapes(recs, "o/r", 14), /defect:gap excluded from attribution: 1/);
  });
});
