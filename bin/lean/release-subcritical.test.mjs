// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { filingKeys, planFiling, overflowNotes, trailingSelfFiling, DEFAULT_NONBLOCKING_BUDGET } from "./release-subcritical.mjs";
import { ciGreenKeys } from "./release-cigreen.mjs";

describe("#6443 release self-filing bounds", () => {
  it("R5: filingKeys parses the budget (integer >= 0) and the guard switch; invalid values fall back to defaults", () => {
    assert.deepEqual(filingKeys({ max_filed_nonblocking: 0 }), { maxFiledNonBlocking: 0 });
    assert.deepEqual(filingKeys({ max_filed_nonblocking: "3" }), { maxFiledNonBlocking: 3 });
    assert.deepEqual(filingKeys({ max_filed_nonblocking: -1 }), {});
    assert.deepEqual(filingKeys({ max_filed_nonblocking: "two" }), {});
    assert.deepEqual(filingKeys({ max_filed_nonblocking: "" }), {});
    assert.deepEqual(filingKeys({ self_filing_guard: "off" }), { selfFilingGuard: false });
    assert.deepEqual(filingKeys({ self_filing_guard: true }), {});
    assert.deepEqual(filingKeys(undefined), {});
  });
  it("R5: the release config reader (ciGreenKeys) carries the new keys", () => {
    assert.deepEqual(ciGreenKeys({ max_filed_nonblocking: 2, self_filing_guard: "no" }), { maxFiledNonBlocking: 2, selfFilingGuard: false });
  });
  it("planFiling: blocking always files, non-blocking up to the budget in order, halted means zero", () => {
    const items = [{ id: "a", b: false }, { id: "x", b: true }, { id: "c", b: false }, { id: "d", b: false }];
    const isBlocking = (i) => i.b;
    assert.deepEqual(planFiling({ items, isBlocking, budget: 1 }).file.map((i) => i.id), ["a", "x"]);
    assert.deepEqual(planFiling({ items, isBlocking, budget: 2 }).overflow.map((i) => i.id), ["d"]);
    assert.deepEqual(planFiling({ items, isBlocking, budget: 5, halted: true }).file.map((i) => i.id), ["x"]);
    assert.equal(planFiling({ items, isBlocking }).file.length, 1 + DEFAULT_NONBLOCKING_BUDGET);
  });
  it("overflowNotes names the reason; nothing to note gives no lines", () => {
    assert.deepEqual(overflowNotes([]), []);
    assert.match(overflowNotes([{ title: "t", severity: "medium" }], { budget: 1 })[0], /^- \[not filed: over the release self-filing budget \(release\.max_filed_nonblocking: 1; NORTHSTAR rule 1\)\] MEDIUM: t$/);
    assert.match(overflowNotes([{ title: "t" }], { halted: true, guard: { m: 1.27, hi: 1.5 } })[0], /self-filing halted: trailing-28d m = 1\.27 \(95% upper 1\.50\) >= 1/);
  });
  it("R6: trailingSelfFiling computes m and its upper bound from the audit metrics over a stubbed crawl, read-only", async () => {
    const calls = [];
    const now = Date.parse("2026-12-01T00:00:00Z");
    const gh = async (args) => {
      calls.push(args);
      const isPr = args.some((a) => a.includes("is:pr"));
      const nodes = isPr
        ? Array.from({ length: 4 }, (_, i) => ({ number: i + 1, title: "t", body: "", mergedAt: "2026-11-20T00:00:00Z", headRefName: "x", author: { login: "a" }, reviews: { nodes: [] }, commits: { nodes: [] } }))
        : Array.from({ length: 6 }, (_, i) => ({ number: 100 + i, title: "f", body: "", createdAt: "2026-11-21T00:00:00Z", closedAt: null, stateReason: null, author: { login: "a" }, labels: { nodes: [{ name: "review-finding" }] } }));
      return JSON.stringify({ data: { search: { issueCount: nodes.length, pageInfo: { hasNextPage: false }, nodes } } });
    };
    const r = await trailingSelfFiling({ gh, repo: "o/r", now });
    assert.equal(r.merged, 4); assert.equal(r.selfFiled, 6); assert.equal(r.m, 1.5);
    assert.ok(r.hi > 1.5); assert.equal(r.halt, true);
    assert.ok(calls.every((a) => a[0] === "api" && a[1] === "graphql" && !a.some((x) => /mutation/.test(x))));
    assert.ok(calls.some((a) => a.some((x) => x.includes("merged:2026-11-03"))), "28-day window");
  });
  it("trailingSelfFiling halts on the day-block bootstrap upper bound for bursty filing (#6460)", async () => {
    const now = Date.parse("2026-12-01T00:00:00Z");
    // 14 merge days, 1 PR each; 10 findings on one day only: m = 6/14.
    const gh = async (args) => {
      const isPr = args.some((a) => a.includes("is:pr"));
      const nodes = isPr
        ? Array.from({ length: 14 }, (_, i) => ({ number: i + 1, title: "t", body: "", mergedAt: `2026-11-${String(10 + i).padStart(2, "0")}T00:00:00Z`, headRefName: "x", author: { login: "a" }, reviews: { nodes: [] }, commits: { nodes: [] } }))
        : Array.from({ length: 6 }, (_, i) => ({ number: 100 + i, title: "f", body: "", createdAt: "2026-11-12T00:00:00Z", closedAt: null, stateReason: null, author: { login: "a" }, labels: { nodes: [{ name: "review-finding" }] } }));
      return JSON.stringify({ data: { search: { issueCount: nodes.length, pageInfo: { hasNextPage: false }, nodes } } });
    };
    const r = await trailingSelfFiling({ gh, repo: "o/r", now });
    assert.equal(r.m, 0.429);
    assert.ok(r.hi >= 1, `bursty upper ${r.hi} must reach 1 (Garwood upper for 6/14 is ~0.93)`);
    assert.equal(r.halt, true);
  });
  it("review SEC-1 (#6444): non-blocking items take the budget in severity order; CRITICAL always files, even halted", () => {
    const items = [{ id: "m", severity: "MEDIUM" }, { id: "h", severity: "HIGH" }, { id: "c", severity: "CRITICAL" }, { id: "l", severity: "LOW" }];
    const none = () => false;
    const p = planFiling({ items, isBlocking: none, budget: 1 });
    assert.deepEqual(p.file.map((i) => i.id), ["h", "c"], "the unconfirmed HIGH beats the MEDIUM; the CRITICAL files outside the budget; input order kept");
    assert.deepEqual(p.overflow.map((i) => i.id), ["m", "l"]);
    assert.equal(p.nonBlockingFiled, 1);
    assert.deepEqual(planFiling({ items, isBlocking: none, budget: 3, halted: true }).file.map((i) => i.id), ["c"]);
  });
  it("review SPEC-2 (#6444): the measurement is deadline-bounded and throws past it", async () => {
    let t = 0;
    const gh = async () => { t += 200_000; return JSON.stringify({ data: { search: { issueCount: 1, pageInfo: { hasNextPage: false }, nodes: [] } } }); };
    await assert.rejects(trailingSelfFiling({ gh, repo: "o/r", now: Date.parse("2026-12-01T00:00:00Z"), deadlineMs: 180_000, clock: () => t }), /exceeded 180s/);
  });
});
