// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classifyIssue, classifyPr, escapeCitation, rateCi, regime, auditReport, dayBlockCi } from "./metrics.mjs";
import { makeRegistry, normLogin } from "./registry.mjs";
import { crawlWindowed } from "./collect.mjs";
import { parseArgs, runAudit, checkWritable } from "./index.mjs";
import { writeFileSync as wfs, readFileSync as rfs } from "node:fs";
import { tmpDir } from "../tests/_tmp.mjs";
import { join as pjoin } from "node:path";

const reg = makeRegistry();
const D = (s) => `2026-${s}T12:00:00Z`;

describe("forgedock audit: classification", () => {
  it("normalises bot logins from GraphQL and REST alike", () => {
    assert.equal(normLogin("CodeRabbitAI[bot]"), "coderabbitai");
    assert.equal(normLogin("coderabbitai"), "coderabbitai");
  });
  it("self-filed: label, review link, or a pure review bot as author", () => {
    assert.equal(classifyIssue({ labels: ["review-finding"], author: "alice" }, reg), "self");
    assert.equal(classifyIssue({ labels: [], author: "alice", body: "from https://github.com/o/r/pull/12#discussion_r123" }, reg), "self");
    assert.equal(classifyIssue({ labels: [], author: "coderabbitai" }, reg), "self");
  });
  it("a general coding agent filing an issue is not self-filed (it also files requested work)", () => {
    assert.equal(classifyIssue({ labels: [], author: "devin-ai-integration" }, reg), "requested");
    assert.equal(classifyIssue({ labels: [], author: "claude" }, reg), "requested");
  });
  it("production labels are kept apart from churn", () => {
    assert.equal(classifyIssue({ labels: ["post-deploy"], author: "alice" }, reg), "production");
    assert.equal(classifyIssue({ labels: ["enhancement"], author: "alice" }, reg), "requested");
  });
  it("PR: agent by author or branch; AI review by a different account; response = commit after first AI review; revert", () => {
    const pr = { author: "alice", headRefName: "copilot/fix-1", title: "Revert \"x\"", reviews: [{ author: "coderabbitai", submittedAt: D("01-02") }], commitDates: [D("01-01"), D("01-03")] };
    assert.deepEqual(classifyPr(pr, reg), { agent: true, aiReviewed: true, inPrResponse: true, revert: true });
    const selfReview = { author: "claude", headRefName: "x", title: "t", reviews: [{ author: "claude", submittedAt: D("01-02") }], commitDates: [] };
    assert.equal(classifyPr(selfReview, reg).aiReviewed, false);
  });
});

describe("forgedock audit: day-block bootstrap interval", () => {
  const dayStr = (i) => `2026-03-${String(i + 1).padStart(2, "0")}T12:00:00Z`;
  // `days` days, `perDay` merged PRs each; filings[i] self-filed (completed) issues on day i.
  const fixture = (days, perDay, filings) => {
    const prs = [], issues = [];
    for (let i = 0; i < days; i++) {
      for (let k = 0; k < perDay; k++) prs.push({ number: prs.length + 1, mergedAt: dayStr(i), author: "a", title: "t" });
      for (let k = 0; k < filings[i]; k++) issues.push({ number: 1000 + issues.length, createdAt: dayStr(i), closedAt: dayStr(i), labels: ["review-finding"], author: "a" });
    }
    return auditReport({ repo: "o/r", since: "2026-03-01T00:00:00Z", until: "2026-04-01T00:00:00Z", prs, issues, registry: reg }).overall;
  };
  const width = ([lo, hi]) => hi - lo;
  it("bursty filing on one day is wider than the same count spread evenly, and the bootstrap is used", () => {
    const bursty = fixture(14, 3, [42, ...Array(13).fill(0)]);
    const even = fixture(14, 3, Array(14).fill(3));
    assert.equal(bursty.ci_method, "day-block-bootstrap");
    assert.equal(bursty.m_eff, even.m_eff);
    assert.ok(width(bursty.m_eff_ci95) > width(even.m_eff_ci95) * 3, `${bursty.m_eff_ci95} vs ${even.m_eff_ci95}`);
    assert.ok(width(bursty.m_eff_ci95) > width(rateCi(42, 42)) * 3, "far wider than Poisson");
    assert.ok(width(bursty.m_ci95) > width(rateCi(42, 42)) * 3, "m interval uses the same method");
  });
  it("uniform daily filing with Poisson-like spread gives an interval close to Garwood", () => {
    const f = Array.from({ length: 40 }, (_, i) => [2, 8, 4, 6, 5][i % 5]);
    const o = fixture(40, 5, f);
    const g = rateCi(f.reduce((a, b) => a + b, 0), 200);
    const ratio = width(o.m_eff_ci95) / width(g);
    assert.ok(ratio > 0.6 && ratio < 1.5, `${o.m_eff_ci95} vs ${g}`);
  });
  it("fewer than 7 active days falls back to Garwood", () => {
    const o = fixture(6, 3, [18, 0, 0, 0, 0, 0]);
    assert.equal(o.ci_method, "garwood");
    assert.deepEqual(o.m_eff_ci95, rateCi(18, 18).map((x) => Math.round(x * 1000) / 1000));
  });
  it("is seeded: identical data gives identical intervals", () => {
    const days = Array.from({ length: 10 }, (_, i) => ({ merged: 3, filed: i % 4, filedCompleted: i % 3 }));
    assert.deepEqual(dayBlockCi(days), dayBlockCi(days));
    const a = fixture(10, 3, [9, 0, 0, 3, 0, 0, 0, 1, 0, 0]), b = fixture(10, 3, [9, 0, 0, 3, 0, 0, 0, 1, 0, 0]);
    assert.deepEqual(a.m_eff_ci95, b.m_eff_ci95);
  });
});

describe("forgedock audit: m, interval and regime", () => {
  it("rateCi is an exact Poisson interval", () => {
    const near = (a, b) => Math.abs(a - b) < 2e-3;
    const [lo, hi] = rateCi(100, 100);
    assert.ok(near(lo, 0.814) && near(hi, 1.216), `${lo} ${hi}`);
    const [l1, h1] = rateCi(1, 100);
    assert.ok(near(l1, 0.00025) && near(h1, 0.0557), `${l1} ${h1}`);
    const [l0, h0] = rateCi(0, 100);
    assert.equal(l0, 0);
    assert.ok(near(h0, 0.03689), `${h0}`);
    assert.equal(regime(rateCi(0, 2)), "near-critical");
    assert.deepEqual(rateCi(5, 0), [null, null]);
  });
  it("rateCi large counts", () => {
    for (const S of [1000, 5000]) {
      const [lo, hi] = rateCi(S, S);
      const half = 1.96 * Math.sqrt(S) / S;
      assert.ok(Number.isFinite(lo) && Number.isFinite(hi) && lo < 1 && 1 < hi, `${S}: ${lo} ${hi}`);
      assert.ok(Math.abs(lo - (1 - half)) < 0.01 && Math.abs(hi - (1 + half)) < 0.01, `${S}: ${lo} ${hi}`);
    }
    assert.equal(regime(rateCi(1000, 1000)), "near-critical");
  });
  it("auditReport: zero self issues over few merged PRs is near-critical, not subcritical", () => {
    const prs = [1, 2].map((n) => ({ number: n, mergedAt: D("01-10"), author: "a", title: "t" }));
    const r = auditReport({ repo: "o/r", since: D("01-01"), until: D("02-01"), prs, issues: [], registry: reg });
    assert.equal(r.overall.m, 0);
    assert.ok(r.overall.m_ci95[1] > 1, String(r.overall.m_ci95));
    assert.equal(r.overall.regime, "near-critical");
  });
  it("regime: subcritical when the upper bound is below 1, supercritical when the lower bound is above 1", () => {
    assert.equal(regime([0.1, 0.3]), "subcritical");
    assert.equal(regime([0.9, 1.2]), "near-critical");
    assert.equal(regime([1.1, 1.4]), "supercritical");
    assert.equal(regime([null, null]), "n/a");
  });
  it("m counts self-filed issues per merged PR; m_eff only completed ones; W = 1/(1-m)", () => {
    const prs = Array.from({ length: 4 }, (_, i) => ({ number: i + 1, mergedAt: D("01-10"), author: "a", title: "t" }));
    const issues = [
      { number: 10, createdAt: D("01-11"), labels: ["review-finding"], closedAt: D("01-12"), stateReason: "COMPLETED" },
      { number: 11, createdAt: D("01-11"), labels: ["review-finding"], closedAt: D("01-12"), stateReason: "NOT_PLANNED" },
      { number: 12, createdAt: D("01-11"), labels: ["enhancement"] },
    ];
    const r = auditReport({ repo: "o/r", since: D("01-01"), until: D("02-01"), prs, issues, registry: reg });
    assert.equal(r.overall.m, 0.5); assert.equal(r.overall.m_eff, 0.25); assert.equal(r.overall.W, 2); assert.equal(r.overall.W_eff, 1.333);
    assert.deepEqual(r.overall.origin, { self: 2, production: 0, requested: 1 });
    assert.equal(r.months.length, 1);
  });
});

describe("forgedock audit: escape citations (lower bound)", () => {
  const merged = new Map([[5, Date.parse(D("01-01"))]]);
  it("a bug issue citing a recently merged PR with a causal word counts", () => {
    assert.equal(escapeCitation({ labels: ["bug"], createdAt: D("01-10"), title: "Crash", body: "Regression introduced by #5" }, merged), 5);
  });
  it("no bug label, no causal word, too late, or a forward reference does not count", () => {
    assert.equal(escapeCitation({ labels: [], createdAt: D("01-10"), body: "regression from #5" }, merged), null);
    assert.equal(escapeCitation({ labels: ["bug"], createdAt: D("01-10"), body: "see #5 for context" }, merged), null);
    assert.equal(escapeCitation({ labels: ["bug"], createdAt: D("03-10"), body: "regression from #5" }, merged), null);
    assert.equal(escapeCitation({ labels: ["bug"], createdAt: "2025-12-01T00:00:00Z", body: "regression from #5" }, merged), null);
  });
});

describe("forgedock audit: windowed crawl", () => {
  it("splits a window whose result count is over the 1,000 cap and never pages past it", async () => {
    const calls = [];
    const gh = async (args) => {
      const q = args.find((a) => a.startsWith("q=")).slice(2); calls.push(q);
      const [, a] = /merged:(\S+)\.\./.exec(q); const wide = calls.length === 1;
      return JSON.stringify({ data: { search: { issueCount: wide ? 1500 : 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: wide ? [] : [{ number: Date.parse(a) }] } } });
    };
    const out = await crawlWindowed({ gh, base: "repo:o/r is:pr is:merged", field: "merged", from: Date.parse(D("01-01")), to: Date.parse(D("01-03")), fields: "x" });
    assert.equal(calls.length, 3);
    assert.equal(out.length, 2);
  });
  it("surfaces GraphQL errors instead of returning a silent empty result", async () => {
    const gh = async () => JSON.stringify({ errors: [{ message: "rate limited" }] });
    await assert.rejects(crawlWindowed({ gh, base: "b", field: "created", from: 0, to: 3600e3 * 48, fields: "x" }), /rate limited/);
  });
});

describe("forgedock audit: CLI", () => {
  it("parses flags and rejects bad input", () => {
    const o = parseArgs(["--repo", "o/r", "--since", "2026-01-01", "--json", "--reviewers", "mybot,other"]);
    assert.equal(o.repo, "o/r"); assert.equal(o.json, true); assert.deepEqual(o.reviewers, ["mybot", "other"]);
    assert.throws(() => parseArgs(["--since", "yesterday"]), /not a date/);
    assert.throws(() => parseArgs(["--bogus"]), /unknown argument/);
    assert.throws(() => parseArgs(["--repo"]), /needs a value/);
  });
  it("end to end over a stubbed gh: read-only calls only, JSON report out", async () => {
    const seen = [];
    const gh = async (args) => {
      seen.push(args);
      const isPr = args.some((a) => a.includes("is:pr"));
      const nodes = isPr
        ? [{ number: 1, title: "feat", body: "", mergedAt: D("01-05"), headRefName: "copilot/x", author: { login: "Copilot" }, reviews: { nodes: [] }, commits: { nodes: [] } }]
        : [{ number: 2, title: "finding", body: "", createdAt: D("01-06"), closedAt: null, stateReason: null, author: { login: "coderabbitai" }, labels: { nodes: [] } }];
      return JSON.stringify({ data: { search: { issueCount: 1, pageInfo: { hasNextPage: false }, nodes } } });
    };
    let out = "";
    const code = await runAudit(["--repo", "o/r", "--since", "2026-01-01", "--until", "2026-01-31", "--json"], { gh, log: () => {}, write: (t) => { out += t; } });
    assert.equal(code, 0);
    const r = JSON.parse(out);
    assert.equal(r.overall.merged_prs, 1); assert.equal(r.overall.agent_prs, 1); assert.equal(r.overall.origin.self, 1); assert.equal(r.overall.m, 1);
    assert.ok(seen.every((a) => a[0] === "api" && a[1] === "graphql" && !a.some((x) => /mutation/.test(x))));
  });
  it("exit 2 when no repository can be resolved", async () => {
    const code = await runAudit([], { resolveRepo: () => null, log: () => {}, write: () => {} });
    assert.equal(code, 2);
  });
});

describe("forgedock audit: review notes SYN-1..3", () => {
  it("SYN-1: an unwritable --out fails before any GitHub call (exit 2)", async () => {
    let calls = 0;
    const gh = async () => { calls++; return "{}"; };
    const code = await runAudit(["--repo", "o/r", "--since", "2026-01-01", "--until", "2026-01-31", "--out", "/nonexistent-dir-forge-audit/x.json"], { gh, log: () => {}, write: () => {} });
    assert.equal(code, 2); assert.equal(calls, 0);
  });
  it("SYN-1: if the final --out write fails, the report is still printed and the exit code is 1", async () => {
    let n = 0, out = "";
    const writeFile = () => { n++; throw new Error("EIO"); };
    const gh = async () => JSON.stringify({ data: { search: { issueCount: 0, pageInfo: { hasNextPage: false }, nodes: [] } } });
    const code = await runAudit(["--repo", "o/r", "--since", "2026-01-01", "--until", "2026-01-31", "--out", "x.json", "--json"], { gh, writeFile, checkWritable: () => {}, log: () => {}, write: (t) => { out += t; } });
    assert.equal(code, 1); assert.equal(JSON.parse(out).repo, "o/r");
  });
  it("SYN-2: a window still over the cap at the split floor is reported, not hidden", async () => {
    const capped = [];
    const gh = async () => JSON.stringify({ data: { search: { issueCount: 1500, pageInfo: { hasNextPage: false }, nodes: [{ number: 1 }] } } });
    await crawlWindowed({ gh, base: "b", field: "created", from: 0, to: 30 * 60 * 1000, fields: "x", onCapped: (c) => capped.push(c) });
    assert.equal(capped.length, 1); assert.equal(capped[0].total, 1500); assert.equal(capped[0].kept, 1000);
  });
  it("SYN-2: PRs with more reviews or commits than fetched are counted in the report's truncation block", async () => {
    let out = "";
    const gh = async (args) => {
      const isPr = args.some((a) => a.includes("is:pr"));
      const nodes = isPr ? [{ number: 1, title: "t", body: "", mergedAt: D("01-05"), headRefName: "x", author: { login: "a" },
        reviews: { totalCount: 45, nodes: [] }, commits: { totalCount: 41, nodes: [] } }] : [];
      return JSON.stringify({ data: { search: { issueCount: nodes.length, pageInfo: { hasNextPage: false }, nodes } } });
    };
    await runAudit(["--repo", "o/r", "--since", "2026-01-01", "--until", "2026-01-31", "--json"], { gh, log: () => {}, write: (t) => { out += t; } });
    const t = JSON.parse(out).truncation;
    assert.equal(t.prs_reviews_truncated, 1); assert.equal(t.prs_commits_truncated, 1); assert.deepEqual(t.capped_windows, []);
  });
  it("SYN-3: m >= 1 gives W null plus W_unbounded true, which survives JSON", () => {
    const prs = [{ number: 1, mergedAt: D("01-10"), author: "a", title: "t" }];
    const issues = [{ number: 2, createdAt: D("01-11"), labels: ["review-finding"], closedAt: D("01-12"), stateReason: "COMPLETED" },
                    { number: 3, createdAt: D("01-11"), labels: ["review-finding"], closedAt: D("01-12"), stateReason: "COMPLETED" }];
    const r = JSON.parse(JSON.stringify(auditReport({ repo: "o/r", since: D("01-01"), until: D("02-01"), prs, issues, registry: reg })));
    assert.equal(r.overall.W, null); assert.equal(r.overall.W_unbounded, true); assert.equal(r.overall.W_eff_unbounded, true);
  });
  it("SEC-1/SPEC-1: the --out probe never truncates an existing report, so a failed crawl keeps it", async () => {
    const dir = tmpDir("forge-audit-"), f = pjoin(dir, "audit.json");
    wfs(f, '{"previous":true}');
    checkWritable(f);
    assert.equal(rfs(f, "utf8"), '{"previous":true}');
    const gh = async () => { throw new Error("rate limited"); };
    const code = await runAudit(["--repo", "o/r", "--since", "2026-01-01", "--until", "2026-01-31", "--out", f], { gh, log: () => {}, write: () => {} });
    assert.equal(code, 1); assert.equal(rfs(f, "utf8"), '{"previous":true}');
  });
  it("day-block bootstrap docs (R5, #6460): AUDIT.md Known limits describe the bootstrap and ci_method, not a Poisson-only interval", () => {
    const doc = rfs(new URL("../../docs/AUDIT.md", import.meta.url), "utf8");
    assert.doesNotMatch(doc, /treats self-filed issues as a Poisson count/);
    assert.match(doc, /day-block bootstrap/);
    assert.match(doc, /ci_method/);
  });
});
