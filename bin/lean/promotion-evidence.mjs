// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6680: evidence for `awaiting-promotion`. The label means "merged to a non-default lane, not on the default branch yet". It is
 * applied only with that evidence: at least one PR from `feat/issue-<n>-lean` merged to a branch other than the default whose merge
 * commit is not an ancestor of origin/<default>. No merged PR is no label (an open FORGE:DEPENDENCY maps to `waiting-dependency`);
 * a PR already on the default branch releases the hold. Facts only (gh + git), no model call, never throws.
 */
import { REMEDIATION_TRACKED_MARKER } from "./issuewatch-reconcile.mjs";

export const WAITING_DEPENDENCY_LABEL = "workflow:waiting-dependency";

const commentBodies = (comments) => (comments ?? []).map((c) => String(c?.body ?? ""));

/** True when a FORGE:TRACKED hand-off marks the issue as partly merged (the remediation merge's own note is not one). */
export const isPartialHandOff = (comments) => commentBodies(comments).some((b) => /FORGE:TRACKED/.test(b) && !b.includes(REMEDIATION_TRACKED_MARKER));

/** The issue numbers the newest FORGE:DEPENDENCY comment waits on (`#N` refs after its heading line), or []. */
export function dependencyRefs(comments) {
  const b = commentBodies(comments).filter((x) => x.includes("FORGE:DEPENDENCY")).at(-1);
  if (!b || /Dependency satisfied/i.test(b)) return [];
  const head = /^##\s*(?:Blocked by|Waiting on)\b(.*)$/im.exec(b);
  return head ? [...new Set([...head[1].matchAll(/#(\d+)/g)].map((m) => Number(m[1])))] : [];
}

/** true / false / null (unknown): is `sha` an ancestor of origin/<def>? git when the io has it, else the GitHub compare API. */
async function onDefault({ sha, def, repo, io, cwd }) {
  if (io.git) {
    try { await io.git(["merge-base", "--is-ancestor", sha, `origin/${def}`], { cwd }); return true; } catch (e) { return e?.code === 1 || /exit 1/.test(String(e?.message)) ? false : null; }
  }
  try { const s = String(await io.gh(["api", `repos/${repo}/compare/${def}...${sha}`, "--jq", ".status"])).trim(); return s === "ahead" || s === "diverged" ? false : s ? true : null; } catch { return null; }
}

/** The state of an open issue number: "open" | "closed" | null. */
async function stateOf({ n, repo, io }) {
  try { return String(JSON.parse(String(await io.gh(["issue", "view", String(n), "-R", repo, "--json", "state"]))).state).toLowerCase(); } catch { return null; }
}

/**
 * Evaluate the hold on issue `n`. @returns {Promise<{action:"keep"|"clear"|"waiting-dependency", reason:string, evidence?:true}>}
 * keep: merged off the default branch (or unreadable: nothing changes); clear: no merged PR, or every merged PR is on the default branch;
 * waiting-dependency: no merged PR and an open FORGE:DEPENDENCY.
 */
export async function evaluateHold({ n, repo, io, cwd = process.cwd(), def, comments = [] }) {
  let prs;
  try { prs = JSON.parse(String(await io.gh(["pr", "list", "-R", repo, "--head", `feat/issue-${n}-lean`, "--state", "merged", "--json", "number,baseRefName,mergeCommit", "--limit", "10"])) || "[]"); }
  catch { return { action: "keep", reason: "linked PRs unreadable" }; }
  const merged = (Array.isArray(prs) ? prs : []).filter((p) => p?.mergeCommit?.oid);
  if (!merged.length) {
    for (const d of dependencyRefs(comments)) if ((await stateOf({ n: d, repo, io })) === "open") return { action: "waiting-dependency", reason: `no merged PR; FORGE:DEPENDENCY open on #${d}` };
    return { action: "clear", reason: "no merged PR" };
  }
  let unknown = false;
  for (const p of merged) {
    if (p.baseRefName === def) continue;
    const on = await onDefault({ sha: p.mergeCommit.oid, def, repo, io, cwd });
    if (on === false) return { action: "keep", evidence: true, reason: `PR #${p.number} merged to ${p.baseRefName}, not on ${def}` };
    if (on === null) unknown = true;
  }
  return unknown ? { action: "keep", reason: "ancestry unreadable" } : { action: "clear", reason: `merged PR is on ${def}` };
}

/** True only when `evaluateHold` finds merged-off-default evidence (the label may be applied or kept). */
export const hasPromotionEvidence = async (args) => (await evaluateHold(args)).evidence === true;
