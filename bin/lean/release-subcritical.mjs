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

/**
 * Split review items into what is filed now and what becomes a note. `isBlocking(item)` decides blocking; blocking items always file.
 * Non-blocking items file in their given order (the classifier's ranking) up to `budget`; `halted` makes the budget 0.
 * @returns {{file: object[], overflow: object[]}}
 */
export function planFiling({ items = [], isBlocking, budget = DEFAULT_NONBLOCKING_BUDGET, halted = false }) {
  const room = halted ? 0 : Math.max(0, Number.isInteger(budget) ? budget : DEFAULT_NONBLOCKING_BUDGET);
  const file = [], overflow = [];
  let used = 0;
  for (const item of items) {
    if (isBlocking(item)) { file.push(item); continue; }
    if (used < room) { file.push(item); used++; } else overflow.push(item);
  }
  return { file, overflow };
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

/**
 * The repo's trailing self-generation ratio from its GitHub history, via the `forgedock audit` code (read-only).
 * @returns {Promise<{m: number|null, hi: number|null, merged: number, selfFiled: number, halt: boolean}>}
 */
export async function trailingSelfFiling({ gh, repo, days = GUARD_WINDOW_DAYS, now = Date.now() }) {
  const until = new Date(now).toISOString(), since = new Date(now - days * 86400000).toISOString();
  const data = await collect({ gh, repo, since, until });
  const o = auditReport({ repo, since, until, ...data, registry: makeRegistry() }).overall;
  const hi = o.m_ci95?.[1] ?? null;
  return { m: o.m, hi, merged: o.merged_prs, selfFiled: o.origin.self, halt: hi != null && hi >= 1 };
}
