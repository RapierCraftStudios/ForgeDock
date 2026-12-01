// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Keep the release review panel subcritical (NORTHSTAR rule 1, #6443).
 *
 * Every pass of the staging review files its blocking findings plus up to `review.max_filed_findings` non-blocking ones, and that cap is
 * per pass, so each release mints a fresh budget. In November 2026 the panel filed about 1.85 issues per release (66% of this repo's
 * self-filed work). This module adds two bounds on the non-blocking part:
 *  - a per-release budget (`release.max_filed_nonblocking`, default 1): overflow is listed as a PR note, never filed and never dropped;
 *  - the m halt: when the repo's trailing-28-day self-generation ratio m has a 95% upper bound >= 1, no non-blocking finding is filed.
 * Blocking findings are never capped: they stop the release. A measurement failure never halts (the budget still bounds the filing).
 */
import { collect } from "../audit/collect.mjs";
import { auditReport } from "../audit/metrics.mjs";
import { makeRegistry } from "../audit/registry.mjs";

export const DEFAULT_NONBLOCKING_BUDGET = 1;
export const GUARD_WINDOW_DAYS = 28;

/** forge.yaml `release.max_filed_nonblocking` (integer >= 0) and `release.self_filing_guard` (off|false|no|0 disables) -> only set keys. */
export function filingKeys(r) {
  const out = {};
  const raw = r?.max_filed_nonblocking;
  if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 0) out.maxFiledNonBlocking = n;
  }
  if (/^(off|false|no|0)$/i.test(String(r?.self_filing_guard ?? ""))) out.selfFilingGuard = false;
  return out;
}

const SEV_RANK = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
const sevRank = (i) => SEV_RANK[String(i?.severity ?? "").toUpperCase()] ?? 4;
/** A CRITICAL finding is filed whatever its confidence or the budget: it is never left only as a note (review SEC-1 on #6444). */
const mustFile = (i) => sevRank(i) === 0;

/**
 * Split review items into what is filed now and what becomes a note. Blocking (`isBlocking`) and CRITICAL items always file. Non-blocking
 * items take up to `budget` in severity order; `halted` makes the budget 0.
 * @returns {{file: object[], overflow: object[], nonBlockingFiled: number, charged: Set<object>}} (`charged`: items that consume the budget)
 */
export function planFiling({ items = [], isBlocking, budget = DEFAULT_NONBLOCKING_BUDGET, halted = false }) {
  const room = halted ? 0 : Math.max(0, Number.isInteger(budget) ? budget : DEFAULT_NONBLOCKING_BUDGET);
  // Non-blocking items take the budget in severity order (stable within a severity), so an unconfirmed HIGH is never a note while a
  // MEDIUM files. Blocking and CRITICAL items always file and do not consume the budget.
  const ranked = items.map((item, idx) => ({ item, idx })).sort((a, b) => sevRank(a.item) - sevRank(b.item) || a.idx - b.idx);
  const keep = new Set(), charged = new Set(), overflow = [];
  let used = 0;
  for (const { item } of ranked) {
    if (isBlocking(item) || mustFile(item)) { keep.add(item); continue; }
    if (used < room) { keep.add(item); charged.add(item); used++; } else overflow.push(item);
  }
  // `file` keeps the input order (the classifier's); `nonBlockingFiled` is what consumed the budget
  return { file: items.filter((i) => keep.has(i)), overflow, nonBlockingFiled: used, charged };
}

const fmt = (x) => (x == null || !Number.isFinite(x) ? "n/a" : x.toFixed(2));

/** PR-note lines for findings that were not filed, naming the reason so a human can triage them. */
export function overflowNotes(overflow, { halted = false, guard = null, budget = DEFAULT_NONBLOCKING_BUDGET } = {}) {
  if (!overflow.length) return [];
  const why = halted
    ? `self-filing halted: trailing-${GUARD_WINDOW_DAYS}d m = ${fmt(guard?.m)} (95% upper ${fmt(guard?.hi)}) >= 1; triage by hand (NORTHSTAR rule 1)`
    : `over the release self-filing budget (release.max_filed_nonblocking: ${budget}; NORTHSTAR rule 1)`;
  return overflow.map((i) => `- [not filed: ${why}] ${i.severity ? `${String(i.severity).toUpperCase()}: ` : ""}${i.title ?? i.id ?? "finding"}`);
}

export const GUARD_DEADLINE_MS = 3 * 60 * 1000;
/**
 * The repo's trailing self-generation ratio from its GitHub history, via the `forgedock audit` code (read-only), bounded by `deadlineMs`.
 * @returns {Promise<{m: number|null, hi: number|null, merged: number, selfFiled: number, halt: boolean}>}
 */
export async function trailingSelfFiling({ gh, repo, days = GUARD_WINDOW_DAYS, now = Date.now(), deadlineMs = GUARD_DEADLINE_MS, clock = Date.now }) {
  const until = new Date(now).toISOString(), since = new Date(now - days * 86400000).toISOString();
  // Bounded (review SPEC-2 on #6444): past the deadline the next call throws, the caller treats it as unmeasured and never halts.
  const start = clock();
  const bounded = async (args) => { if (clock() - start > deadlineMs) throw new Error(`self-filing measurement exceeded ${Math.round(deadlineMs / 1000)}s`); return gh(args); };
  const data = await collect({ gh: bounded, repo, since, until });
  const o = auditReport({ repo, since, until, ...data, registry: makeRegistry() }).overall;
  const hi = o.m_ci95?.[1] ?? null;
  return { m: o.m, hi, merged: o.merged_prs, selfFiled: o.origin.self, halt: hi != null && hi >= 1 };
}
