// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Parked post-deploy follow-up sweep (#4689). A follow-up parked by the #4389 gate (`awaiting-promotion`, `awaiting-due`,
 * `awaiting-measurement`) is re-evaluated on the daemon timer, next to `sweepDue`, instead of waiting for the next batch:
 * `prefilterIssue` with `gateOnly` re-runs the same deterministic gate (git ancestry, due date, soak window, precondition,
 * named checks; no model call, no lane). A released issue loses its wait labels and is picked up by the next scheduler pass;
 * one that is still waiting is left as it is.
 */
import { prefilterIssue, lazyDefaultBranch, AWAITING_PROMOTION_LABEL, AWAITING_DUE_LABEL } from "./prefilter.mjs";
import { AWAITING_MEASUREMENT_LABEL } from "./postdeploy-check.mjs";
import { evaluateHold, WAITING_DEPENDENCY_LABEL } from "./promotion-evidence.mjs";

export const PARKED_LABELS = [AWAITING_PROMOTION_LABEL, AWAITING_DUE_LABEL, AWAITING_MEASUREMENT_LABEL];

/**
 * #6680: a labelled issue that is not a gated follow-up is re-evaluated against its PRs on every pass: a PR now on the default branch (or
 * no merged PR) clears the label, an open FORGE:DEPENDENCY re-parks it as `workflow:waiting-dependency`, a merged-off-default PR keeps it. Never needs-human.
 */
async function reevaluateHold({ issue, repo, cwd, io, def, dryRun, row }) {
  if (!def) return row;
  const v = JSON.parse(String(await io.gh(["issue", "view", String(issue), "-R", repo, "--json", "labels,comments"])));
  if (!(v.labels ?? []).some((l) => (l?.name ?? l) === AWAITING_PROMOTION_LABEL)) return row;
  const hold = await evaluateHold({ n: issue, repo, io, cwd, def, comments: v.comments });
  if (hold.action === "keep") return { ...row, outcome: "still-parked", detail: hold.reason, kind: AWAITING_PROMOTION_LABEL };
  if (!dryRun) {
    await io.gh(["issue", "edit", String(issue), "-R", repo, "--remove-label", AWAITING_PROMOTION_LABEL]);
    if (hold.action === "waiting-dependency") { // best effort: a repo without the label gets it created first
      const add = () => io.gh(["issue", "edit", String(issue), "-R", repo, "--add-label", WAITING_DEPENDENCY_LABEL]);
      try { await add(); } catch { try { await io.gh(["label", "create", WAITING_DEPENDENCY_LABEL, "-R", repo, "--force"]); await add(); } catch { /* the release of the hold still stands */ } }
    }
  }
  return { ...row, outcome: "released", detail: hold.reason, kind: hold.action === "waiting-dependency" ? WAITING_DEPENDENCY_LABEL : AWAITING_PROMOTION_LABEL };
}

/**
 * Re-evaluate every parked follow-up of the repo. Sequential; an error is an `error` row, never a throw.
 * #7046: `pollRead(gh, updatedAt)` (the daemon's) wraps `io.gh` so an issue whose `updatedAt` (from the label lists) did not move is judged
 * again from its last read: the gate also depends on dates and promotions, so it always runs, but starts no `gh issue view`.
 * Outcomes: released | closed | still-parked | skipped | error.
 */
export async function sweepParked({ repo, cwd = process.cwd(), io, defaultBranch = null, preconditionCmd = null, minAge = null, dryRun = false, onResult = null, pollRead = null } = {}) {
  const found = new Set(), stamps = new Map(), listGh = io.gh; // the lists carry the change stamps: always read live
  if (pollRead) io = { ...io, gh: pollRead(io.gh, (n) => stamps.get(n) ?? null) };
  for (const label of PARKED_LABELS) {
    try {
      const list = JSON.parse(String(await listGh(["issue", "list", "-R", repo, "--state", "open", "--label", label, "--limit", "100", "--json", "number,updatedAt"])));
      for (const i of Array.isArray(list) ? list : []) if (Number.isInteger(i?.number)) { found.add(i.number); if (i.updatedAt) stamps.set(i.number, i.updatedAt); }
    } catch { /* one unreadable label list: the others still run */ }
  }
  const resolve = defaultBranch ?? lazyDefaultBranch({ io, repo, cwd });
  const rows = [];
  for (const issue of [...found].sort((a, b) => a - b)) {
    let row;
    try {
      const r = await prefilterIssue({ issue, repo, cwd, io, dryRun, defaultBranch: resolve, preconditionCmd, minAge, gateOnly: true });
      row = { issue, outcome: /^pre-filter error/.test(r.detail) ? "error" : r.closed ? "closed" : r.parked ? "still-parked" : /^released/.test(r.detail) ? "released" : "skipped", detail: r.detail, kind: r.kind ?? null };
      if (row.outcome === "skipped" && /not a gated follow-up/.test(r.detail)) row = await reevaluateHold({ issue, repo, cwd, io, def: typeof resolve === "function" ? await resolve() : resolve, dryRun, row });
    } catch (e) { row = { issue, outcome: "error", detail: String(e?.message ?? e).slice(0, 160) }; }
    rows.push(row);
    try { if (!dryRun) await onResult?.(row); } catch { /* an event sink never fails the sweep */ }
  }
  return rows;
}

/** One line, e.g. `parked: released #4 #5; closed #6`; "" when nothing changed. */
export function formatParkedSweepSummary(rows) {
  const parts = [["released", "released"], ["closed", "closed"], ["error", "error"]].map(([k, l]) => [l, (rows ?? []).filter((r) => r.outcome === k).map((r) => `#${r.issue}`)]).filter(([, a]) => a.length).map(([l, a]) => `${l} ${a.join(" ")}`);
  return parts.length ? `parked: ${parts.join("; ")}` : "";
}
