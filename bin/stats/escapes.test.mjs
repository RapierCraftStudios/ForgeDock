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

describe("escapes: blame signal (#6408)", () => {
  const blame = { window_days: 28, observe_days: 14, min_blamed_lines: 6, fix_prs: 2, fix_prs_unresolved: 0, excluded_bugs: { auto_filed: 1, invalid: 0, not_planned: 0, gap: 0 },
    windows: [{ start: "2026-11-01", end: "2026-11-29", eligible_prs: 4, changed_kloc: 1.2, bug_introducing_prs: 1, rate_per_10k_lines: 8.33, censored: false, unobserved_prs: 0 }] };
  it("R5: citation fields stay in summarise and the records; the blame section sits beside them", () => {
    const recs = linkEscapes({ lanePrs: [lane], candPrs: [], candIssues: [issue(21, ["bug"])] });
    const s = summarise(recs);
    for (const k of ["lane_prs", "escaped", "escape_pct", "matured_prs", "by_kind", "reopened", "gaps_excluded"]) assert.ok(k in s, k);
    assert.deepEqual(recs[0].links, [{ kind: "bug_issue", number: 21 }]);
    assert.doesNotMatch(renderEscapes(recs, "o/r", 14), /Blame signal/);
  });
  it("R7: the report labels the signal relative and prints the precision note", () => {
    const out = renderEscapes([], "o/r", 14, blame);
    assert.match(out, /relative trend measure \(period vs\. period\), never an absolute bug count/);
    assert.match(out, /Precision note:.*>= 6 blamed lines/);
    assert.match(out, /per 10k lines/);
    assert.match(renderEscapes([], "o/r", 14, null), /Blame signal: n\/a/);
  });
});
