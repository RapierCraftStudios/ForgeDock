// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6525: hold lane admissions and merges into staging while the repo's open `staging-red` tracker issue exists. Deterministic,
 * no LLM; reads GitHub only (the open issue is the state register), fails open on a lookup error, never closes the tracker.
 * Off unless forge.yaml `branches.staging_red_label` is set (lane.mjs readBranches -> `stagingRedLabel`).
 */
export const EXEMPT_LABEL = "fixes-staging-red";

/** The open tracker, or null. Throws when gh fails or prints unparseable output (callers fail open). */
export async function openTracker({ gh, repo, label }) {
  const rows = JSON.parse(String(await gh(["issue", "list", "--repo", repo, "--label", label, "--state", "open", "--json", "number,url", "--limit", "1"])) || "[]");
  const t = Array.isArray(rows) ? rows[0] : null;
  return t && Number.isInteger(t.number) ? { number: t.number, url: String(t.url ?? "") } : null;
}

/** True when the PR fixes the failing jobs: label `fixes-staging-red` or `#<tracker>` in its body. */
export function exempt({ number, prBody = "", prLabels = [] }) {
  const names = (prLabels ?? []).map((l) => String(l?.name ?? l));
  return names.includes(EXEMPT_LABEL) || new RegExp(`(^|[^\\w/])#${number}(?!\\d)`).test(String(prBody ?? ""));
}

/**
 * @param {object} o
 * @param {(args: string[]) => Promise<string>} o.gh
 * @param {string} o.repo
 * @param {string|null} o.label    null/empty: the hold is off
 * @param {string} [o.prBody]
 * @param {Array<{name:string}|string>} [o.prLabels]
 * @returns {Promise<{held: boolean, number?: number, url?: string, reason?: string, warning?: string}>}
 */
export async function stagingRedHold({ gh, repo, label, prBody = "", prLabels = [] }) {
  if (!label) return { held: false };
  let t;
  try { t = await openTracker({ gh, repo, label }); } catch (e) { return { held: false, warning: `staging-red lookup failed (${String(e?.message ?? e).split("\n")[0].slice(0, 120)}); not holding` }; }
  if (!t) return { held: false };
  if (exempt({ number: t.number, prBody, prLabels })) return { held: false, number: t.number, url: t.url, reason: `exempt: fixes staging-red #${t.number}` };
  return { held: true, number: t.number, url: t.url, reason: `staging is red: tracker #${t.number} is open (${t.url})` };
}
