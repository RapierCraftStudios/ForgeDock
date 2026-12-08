// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6205: one typed `parked{reason, auto_clear, since}` for every hold-like lane row (hold, held, pause, paused, hold-expired,
 * hold-alert). The legacy outcome strings stay on the row (readers key on them); `parked` is derived from them, pure, no I/O.
 * #6635: a release freeze parks the lane at its merge step (`releaseFreeze:{pr}`, auto-clears when the release PR merges or closes); it never gates admission.
 */
export const PARK_REASONS = Object.freeze(["operator-hold", "operator-pause", "dependency", "env", "base-wait", "quota", "kept-for-adopt", "release-freeze"]);

const AUTO_CLEAR = Object.freeze({
  "operator-hold": "release or hold expiry (--hold --for)",
  "operator-pause": "unpause or pause expiry (--pause --for)",
  dependency: "the root issue it waits on closes, its tracker line is ticked, a Dependency satisfied comment names it, or --release",
  env: "engine version or host tools change",
  "base-wait": "the dependency merge commit lands on the base",
  quota: "the quota resume time",
  "kept-for-adopt": "adopt, or the dispatcher takes the lane",
  "release-freeze": "the release PR is merged or closed (never a timer)",
});

/** `{reason, auto_clear, since?}` for a hold-like row, else null. `since` is the row's own timestamp or `envHold.since` when present. */
export function parkedOf(row) {
  if (!row || typeof row !== "object") return null;
  const o = row.outcome, detail = String(row.detail ?? "");
  let reason = null;
  if (o === "hold" || o === "hold-expired" || o === "hold-alert" || o === "release") reason = "operator-hold";
  else if (o === "pause" || o === "pause-expired") reason = "operator-pause";
  else if (o === "paused") reason = row.quota ? "quota" : "operator-pause";
  else if (o === "held") {
    if (row.envHold || /^waiting on (env issue|engine\/env change)/.test(detail)) reason = "env";
    else if (Number.isInteger(row.root)) reason = "dependency";
    else if (/dependency|merge commit|base/i.test(detail)) reason = "base-wait";
    else reason = "dependency";
  } else if (row.suspend?.reason === "kept for adopt") reason = "kept-for-adopt";
  else if (row.releaseFreeze) reason = "release-freeze";
  if (!reason) return null;
  const since = row.envHold?.since ?? row.since ?? null;
  const auto_clear = reason === "quota" && row.quota?.resumeAt ? `at ${row.quota.resumeAt}` : AUTO_CLEAR[reason];
  return { reason, auto_clear, ...(since ? { since } : {}) };
}

/** The row with `parked` attached when it is hold-like; the same object otherwise. */
export function withParked(row) {
  if (row?.parked) return row;
  const p = parkedOf(row);
  return p ? { ...row, parked: p } : row;
}

/** `parked` value for a FORGE:STATE `suspend` marker (`reason` is the marker text: "paused", "held", "kept for adopt"). */
export function parkedFromSuspend(reason, at = null) {
  const r = reason === "paused" ? "operator-pause" : reason === "held" ? "operator-hold" : "kept-for-adopt";
  return { reason: r, auto_clear: AUTO_CLEAR[r], ...(at ? { since: at } : {}) };
}

/** #6635: `parked: release-freeze (#<pr>)`, the text of the status row and the lane comment. */
export function parkedText(parked, pr = null) {
  const n = pr ?? parked?.pr ?? null;
  return `parked: ${parked?.reason ?? "release-freeze"}${n != null ? ` (#${n})` : ""}`;
}
