// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6426: `forge:hold` is the one reserved "an operator is building this, do not claim it" label. Every intake path (issue-watch, the
// --select selector, the orchestrate runner, the OpenCode preflight, maintenance listing) asks isHeld instead of keeping its own list,
// and `needs-human` is no longer misused for it. One leaf module (no imports), the engine-filed.mjs pattern.

/** The reserved label; created by `forgedock labels setup` (bin/labels.json). */
export const HOLD_LABEL = "forge:hold";
export const HOLD_DESCRIPTION = "Held by an operator; ForgeDock will not claim it";
/** A hold older than this with no linked open PR is reported as stale by pipeline-status. */
export const STALE_HOLD_DAYS = 7;

const nameOf = (l) => String(typeof l === "string" ? l : l?.name ?? "").toLowerCase();

/** True when the issue (or a bare label list) carries forge:hold. */
export function isHeld(issue) {
  const labels = Array.isArray(issue) ? issue : issue?.labels;
  return (labels ?? []).some((l) => nameOf(l) === HOLD_LABEL);
}

/** The skip reason an intake path logs for a held issue (a hold, never a stall), or null. */
export const heldReason = (issue) => (isHeld(issue) ? `held (${HOLD_LABEL})` : null);

/** Issue numbers a PR body closes (`Closes #N`, `Fixes #N`, `Resolves #N`). */
export function closingRefs(body) {
  const out = new Set();
  for (const m of String(body ?? "").matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+#(\d+)/gi)) out.add(Number(m[1]));
  return [...out];
}

/** Held issues older than `days` (by `heldSince` ISO time, else `updatedAt`) whose number is not in `linkedPrIssues`. */
export function staleHolds(issues, { now = 0, days = STALE_HOLD_DAYS, linkedPrIssues = [] } = {}) {
  const linked = new Set(linkedPrIssues);
  return (issues ?? []).filter((i) => {
    if (!isHeld(i) || linked.has(i.number)) return false;
    const t = Date.parse(i.heldSince ?? i.updatedAt ?? "");
    return Number.isFinite(t) && now - t > days * 86400000;
  });
}
