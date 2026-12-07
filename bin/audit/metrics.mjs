// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Pure metrics for `forgedock audit`: classify PRs and issues, then compute the self-generation ratio m (issues the system
 * filed about its own output per merged PR), its effective value, the work multiplier W = 1/(1-m), the AI-review footprint and
 * lower-bound escape signals, overall and per month. No I/O; every input comes from collect.mjs or a test fixture.
 */
import { normLogin, AGENT_BRANCH_RE, SELF_LABEL_RE, PRODUCTION_LABEL_RE, BUG_LABEL_RE, REVIEW_LINK_RE, CAUSAL_RE } from "./registry.mjs";

const labels = (x) => (x.labels ?? []).map((l) => String(l?.name ?? l));
const DAY = 86400000;

/** PR -> { agent, aiReviewed, inPrResponse, revert } */
export function classifyPr(pr, reg) {
  const author = normLogin(pr.author);
  const agent = reg.agents.has(author) || AGENT_BRANCH_RE.test(pr.headRefName ?? "");
  const aiReviews = (pr.reviews ?? []).filter((r) => reg.reviewers.has(normLogin(r.author)) && normLogin(r.author) !== author);
  const firstAi = aiReviews.map((r) => Date.parse(r.submittedAt)).filter(Number.isFinite).sort((a, b) => a - b)[0];
  const inPrResponse = firstAi != null && (pr.commitDates ?? []).some((d) => Date.parse(d) > firstAi);
  const revert = /^revert\b/i.test(pr.title ?? "") || /\bThis reverts commit [0-9a-f]{7,40}\b/.test(pr.body ?? "");
  return { agent, aiReviewed: aiReviews.length > 0, inPrResponse, revert };
}

/**
 * Issue -> origin: "self" (filed by review about the system's own output: a self-filing label, a link to a PR review, or a
 * pure review bot as author), "production", or "requested". General agents are not "self": they also file requested work.
 */
export function classifyIssue(issue, reg) {
  const ls = labels(issue), author = normLogin(issue.author);
  if (ls.some((l) => SELF_LABEL_RE.test(l)) || REVIEW_LINK_RE.test(issue.body ?? "") || reg.reviewOnly.has(author)) return "self";
  if (ls.some((l) => PRODUCTION_LABEL_RE.test(l))) return "production";
  return "requested";
}

/**
 * A bug issue that cites a PR merged up to `windowDays` before it, with a causal word within 100 characters of the citation.
 * A lower bound on escaped defects: most fixes never cite their cause.
 */
export function escapeCitation(issue, mergedAt, windowDays = 30) {
  if (!labels(issue).some((l) => BUG_LABEL_RE.test(l))) return null;
  const text = `${issue.title ?? ""}\n${issue.body ?? ""}`, t = Date.parse(issue.createdAt);
  for (const m of text.matchAll(/(?:^|[^\w/])#(\d{1,7})(?!\d)/g)) {
    const at = mergedAt.get(Number(m[1]));
    if (!at || !(at < t) || t - at > windowDays * DAY) continue;
    const near = text.slice(Math.max(0, m.index - 100), m.index + 100);
    if (CAUSAL_RE.test(near)) return Number(m[1]);
  }
  return null;
}

/** P(X <= k) for X ~ Poisson(lambda), summed in log space so large lambda does not underflow exp(-lambda) to 0. */
function poissonCdf(k, lambda) {
  if (lambda <= 0) return 1;
  const logL = Math.log(lambda);
  let logTerm = -lambda, logSum = logTerm;
  for (let i = 1; i <= k; i++) {
    logTerm += logL - Math.log(i);
    const hi = Math.max(logSum, logTerm);
    logSum = hi + Math.log(Math.exp(logSum - hi) + Math.exp(logTerm - hi));
  }
  return Math.min(1, Math.exp(logSum));
}

/** Bisect for the lambda in [lo, hi] where f(lambda) crosses 0 (f increasing). */
function solve(f, lo, hi) {
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (f(mid) < 0) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * Exact (Garwood) 95% interval for a Poisson count S over a fixed denominator M. Inputs are counts, so a pilot with
 * few issues gets a wide interval, and S = 0 still has a positive upper bound (about 3.69 / M).
 */
export function rateCi(S, M) {
  if (!M) return [null, null];
  const alpha = 0.025, cap = S + 10 * Math.sqrt(S + 1) + 10;
  // lower: P(X >= S | lo) = alpha, i.e. P(X <= S-1 | lo) = 1 - alpha (decreasing in lambda)
  const lo = S === 0 ? 0 : solve((l) => (1 - alpha) - poissonCdf(S - 1, l), 0, cap);
  // upper: P(X <= S | hi) = alpha
  const hi = solve((l) => alpha - poissonCdf(S, l), 0, cap);
  return [lo / M, hi / M];
}

export const MIN_BOOTSTRAP_DAYS = 7, BOOTSTRAP_DRAWS = 4000, BOOTSTRAP_SEED = 0x5eed;

/** Small deterministic PRNG (mulberry32) so the bootstrap interval is reproducible. */
function mulberry32(a) {
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Day-block bootstrap 95% intervals for m and m_eff: resample the active days with replacement (a day's merges and filings
 * move together), recompute S/M, take the 2.5 / 97.5 percentiles. Filing is bursty (one review files several findings), so
 * this is wider than the Poisson interval. `days` is an array of { merged, filed, filedCompleted }. Seeded.
 */
export function dayBlockCi(days, { draws = BOOTSTRAP_DRAWS, seed = BOOTSTRAP_SEED } = {}) {
  const rnd = mulberry32(seed), n = days.length;
  const m = [], mEff = [];
  for (let d = 0; d < draws; d++) {
    let M = 0, S = 0, C = 0;
    for (let i = 0; i < n; i++) { const x = days[Math.floor(rnd() * n)]; M += x.merged; S += x.filed; C += x.filedCompleted; }
    if (M) { m.push(S / M); mEff.push(C / M); }
  }
  const pct = (a) => {
    if (!a.length) return [null, null];
    a.sort((x, y) => x - y);
    return [a[Math.floor(0.025 * (a.length - 1))], a[Math.ceil(0.975 * (a.length - 1))]];
  };
  return { m: pct(m), mEff: pct(mEff) };
}

/** subcritical: upper < 1; supercritical: lower > 1; near-critical otherwise. */
export function regime([lo, hi]) {
  if (lo == null) return "n/a";
  if (hi < 1) return "subcritical";
  if (lo > 1) return "supercritical";
  return "near-critical";
}

const W = (m) => (m == null ? null : m < 1 ? 1 / (1 - m) : Infinity);
const r3 = (x) => (x == null || !Number.isFinite(x) ? x : Math.round(x * 1000) / 1000);

function summarise(prs, issues, mergedAt, reg, windowDays) {
  const merged = prs.length;
  const c = prs.map((p) => classifyPr(p, reg));
  const origin = { self: 0, production: 0, requested: 0 };
  let selfCompleted = 0, escapes = 0;
  for (const i of issues) {
    const o = classifyIssue(i, reg); origin[o]++;
    if (o === "self" && i.closedAt && i.stateReason !== "NOT_PLANNED") selfCompleted++;
    if (escapeCitation(i, mergedAt, windowDays) != null) escapes++;
  }
  const m = merged ? origin.self / merged : null, mEff = merged ? selfCompleted / merged : null;
  let ci = rateCi(origin.self, merged), ciEff = rateCi(selfCompleted, merged), ciMethod = "garwood";
  const byDay = new Map();
  const day = (t) => { const k = String(t).slice(0, 10); if (!byDay.has(k)) byDay.set(k, { merged: 0, filed: 0, filedCompleted: 0 }); return byDay.get(k); };
  for (const p of prs) day(p.mergedAt).merged++;
  for (const i of issues) {
    if (classifyIssue(i, reg) !== "self") continue;
    const d = day(i.createdAt); d.filed++;
    if (i.closedAt && i.stateReason !== "NOT_PLANNED") d.filedCompleted++;
  }
  if (merged && byDay.size >= MIN_BOOTSTRAP_DAYS) {
    const b = dayBlockCi([...byDay.values()]);
    if (b.m[0] != null && b.mEff[0] != null) { ci = b.m; ciEff = b.mEff; ciMethod = "day-block-bootstrap"; }
  }
  const aiReviewed = c.filter((x) => x.aiReviewed).length;
  return {
    merged_prs: merged,
    agent_prs: c.filter((x) => x.agent).length,
    issues: issues.length,
    origin,
    m: r3(m), m_ci95: ci.map(r3), m_eff: r3(mEff), m_eff_ci95: ciEff.map(r3), ci_method: ciMethod,
    // JSON has no Infinity (it would serialise as null, indistinguishable from "no data"): flag unbounded W explicitly.
    W: Number.isFinite(W(m)) ? r3(W(m)) : null, W_unbounded: W(m) === Infinity,
    W_eff: Number.isFinite(W(mEff)) ? r3(W(mEff)) : null, W_eff_unbounded: W(mEff) === Infinity, regime: regime(ciEff),
    ai_reviewed_prs: aiReviewed,
    ai_review_share: merged ? r3(aiReviewed / merged) : null,
    in_pr_response_share: aiReviewed ? r3(c.filter((x) => x.inPrResponse).length / aiReviewed) : null,
    reverts: c.filter((x) => x.revert).length,
    reverts_per_100: merged ? r3((100 * c.filter((x) => x.revert).length) / merged) : null,
    cited_escapes: escapes,
    cited_escapes_per_100: merged ? r3((100 * escapes) / merged) : null,
  };
}

/** Full report: overall plus one row per calendar month (UTC). */
export function auditReport({ repo, since, until, prs, issues, registry, windowDays = 30, truncation = null }) {
  const mergedAt = new Map(prs.map((p) => [p.number, Date.parse(p.mergedAt)]));
  const month = (d) => String(d).slice(0, 7);
  const months = [...new Set([...prs.map((p) => month(p.mergedAt)), ...issues.map((i) => month(i.createdAt))])].sort();
  return {
    repo, since, until, window_days: windowDays,
    truncation: truncation ?? { capped_windows: [], prs_reviews_truncated: 0, prs_commits_truncated: 0 },
    overall: summarise(prs, issues, mergedAt, registry, windowDays),
    months: months.map((mo) => ({ month: mo, ...summarise(prs.filter((p) => month(p.mergedAt) === mo), issues.filter((i) => month(i.createdAt) === mo), mergedAt, registry, windowDays) })),
    notes: [
      "m counts issues filed by review or by agents about the system's own output, per merged PR; m_eff counts only those later completed.",
      "W = 1/(1-m) is the expected work per intended change under a branching model; it is a diagnostic, not a forecast.",
      "Escape signals (reverts, causally cited bug issues) are lower bounds: most fixes never cite their cause.",
    ],
  };
}
