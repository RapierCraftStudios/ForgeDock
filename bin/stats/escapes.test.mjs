// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { gatherEscapes, linkEscapes, renderEscapes, summarise, PR_LIST_LIMIT } from "./escapes.mjs";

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

describe("escapes: not-checked count and per-PR cache (#6778)", () => {
  const NOW = Date.parse("2026-12-01T00:00:00Z");
  const mk = (n) => ({ number: n, headRefName: `feat/issue-${n}-x`, mergedAt: "2026-11-01T00:00:00Z", title: "t", body: "" });
  const fakeGh = (merged, { failEvents = [], calls = [] } = {}) => async (args) => {
    calls.push(args.join(" "));
    if (args[0] === "api") { const n = Number(/issues\/(\d+)\/events/.exec(args[1])[1]); if (failEvents.includes(n)) throw new Error("boom"); return "[]"; }
    return args[0] === "pr" && args.includes("merged") ? JSON.stringify(merged) : "[]";
  };
  it("a PR whose events cannot be read is unchecked, counted and printed, not 'no escape'", async () => {
    const r = await gatherEscapes({ repo: "o/r", now: NOW, gh: fakeGh([mk(1), mk(2)], { failEvents: [2] }) });
    assert.deepEqual(r.records.map((x) => !!x.unchecked), [false, true]);
    assert.deepEqual(r.unchecked, { prs: 1, truncated: false });
    assert.match(renderEscapes(r.records, "o/r", 14, undefined, r.unchecked), /not checked: 1 lane PR/);
  });
  it("summarise: an unchecked PR with a known escape counts in numerator and denominator; an unchecked non-escape in neither (#6784)", () => {
    const rec = (pr, escaped, unchecked) => ({ pr, issue: pr, mergedAt: "2026-11-01T00:00:00Z", links: [], reopened: 0, escaped, ...(unchecked ? { unchecked: true } : {}) });
    const s = summarise([rec(1, false, false), rec(2, true, true), rec(3, false, true)]);
    assert.deepEqual([s.lane_prs, s.escaped, s.escape_pct, s.unchecked], [2, 1, 0.5, 2]);
  });
  it("a list at the limit is reported as truncated", async () => {
    const r = await gatherEscapes({ repo: "o/r", now: NOW, gh: fakeGh(Array.from({ length: PR_LIST_LIMIT }, (_, i) => mk(i + 1))) });
    assert.equal(r.unchecked.truncated, true);
    assert.match(renderEscapes(r.records, "o/r", 14, undefined, r.unchecked), /reached 1000/);
  });
  it("a record gathered after its window closed is reused without re-reading events; an early one is not", async () => {
    const calls = [];
    const first = await gatherEscapes({ repo: "o/r", now: NOW, gh: fakeGh([mk(1)], { calls }) });
    const cached = new Map(first.records.map((x) => [x.pr, x]));
    calls.length = 0;
    await gatherEscapes({ repo: "o/r", now: NOW + 1000, gh: fakeGh([mk(1)], { calls }), cached });
    assert.equal(calls.filter((c) => c.startsWith("api")).length, 0);
    calls.length = 0;
    cached.set(1, { ...cached.get(1), checkedAt: "2026-11-03T00:00:00Z" }); // gathered before the window closed
    await gatherEscapes({ repo: "o/r", now: NOW, gh: fakeGh([mk(1)], { calls }), cached });
    assert.equal(calls.filter((c) => c.startsWith("api")).length, 1);
  });
  it("a record gathered with another link window is not reused", async () => {
    const calls = [];
    const first = await gatherEscapes({ repo: "o/r", now: NOW, windowDays: 3, gh: fakeGh([mk(1)], { calls }) });
    assert.equal(first.records[0].windowDays, 3);
    const cached = new Map(first.records.map((x) => [x.pr, x]));
    calls.length = 0;
    await gatherEscapes({ repo: "o/r", now: NOW + 1000, windowDays: 14, gh: fakeGh([mk(1)], { calls }), cached });
    assert.equal(calls.filter((c) => c.startsWith("api")).length, 1);
  });
});
