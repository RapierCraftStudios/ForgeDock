// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6680: evidence for `awaiting-promotion`. The label means "merged to a non-default lane, not on the default branch yet". It is
 * applied only with that evidence: at least one PR of the fix (the lane branch `feat/issue-<n>-lean`, any merged PR whose title/body closes the issue, or the
 * trusted FORGE:TRAJECTORY `merged at <sha>`; never the branch-name convention alone, #6849) merged to a branch other than the default whose merge
 * commit is not an ancestor of origin/<default>. No merged PR is no label (an open FORGE:DEPENDENCY maps to `waiting-dependency`);
 * a PR already on the default branch releases the hold. Facts only (gh + git), no model call, never throws.
 */
import { REMEDIATION_TRACKED_MARKER } from "./issuewatch-reconcile.mjs";
import { closesRe } from "./probe.mjs";
import { isTrustedActor } from "../engine/phases.mjs";

/** Trusted author of a comment in either shape: REST (`author_association`, `user`) or `gh --json comments` (`authorAssociation`, `author`). */
const commentTrusted = (c) => isTrustedActor({ association: c?.authorAssociation ?? c?.author_association, type: c?.author?.is_bot ? "Bot" : c?.user?.type, login: c?.author?.login ?? c?.user?.login });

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

/** The sha of the newest trusted FORGE:TRAJECTORY `merged at <sha>` comment, or null. */
function trajectorySha(comments) {
  for (const c of [...(comments ?? [])].reverse()) {
    if (!String(c?.body ?? "").includes("FORGE:TRAJECTORY") || !commentTrusted(c)) continue;
    const m = /merged at ([0-9a-f]{7,40})\b/.exec(c.body);
    if (m) return m[1];
  }
  return null;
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
  try {
    const list = async (extra) => { const r = JSON.parse(String(await io.gh(["pr", "list", "-R", repo, "--state", "merged", ...extra, "--json", "number,title,body,baseRefName,mergeCommit", "--limit", "20"])) || "[]"); return Array.isArray(r) ? r : []; };
    const byBranch = await list(["--head", `feat/issue-${n}-lean`]);
    const byRef = (await list(["--search", `#${n}`])).filter((p) => closesRe(n).test(`${p.title ?? ""}\n${p.body ?? ""}`));
    prs = [...byBranch, ...byRef].filter((p, i, a) => a.findIndex((q) => q?.number === p?.number) === i);
  } catch { return { action: "keep", reason: "linked PRs unreadable" }; }
  const sha = trajectorySha(comments);
  if (sha && !prs.some((p) => p?.mergeCommit?.oid && (p.mergeCommit.oid.startsWith(sha) || sha.startsWith(p.mergeCommit.oid)))) prs.push({ number: 0, baseRefName: null, mergeCommit: { oid: sha } });
  const merged = (Array.isArray(prs) ? prs : []).filter((p) => p?.mergeCommit?.oid);
  if (!merged.length) {
    for (const d of dependencyRefs(comments)) if ((await stateOf({ n: d, repo, io })) === "open") return { action: "waiting-dependency", reason: `no merged PR; FORGE:DEPENDENCY open on #${d}` };
    return { action: "clear", reason: "no merged PR" };
  }
  let unknown = false;
  for (const p of merged) {
    if (p.baseRefName === def) continue;
    const on = await onDefault({ sha: p.mergeCommit.oid, def, repo, io, cwd });
    if (on === false) return { action: "keep", evidence: true, reason: p.number ? `PR #${p.number} merged to ${p.baseRefName}, not on ${def}` : `fix ${p.mergeCommit.oid.slice(0, 9)} (FORGE:TRAJECTORY) not on ${def}` };
    if (on === null) unknown = true;
  }
  return unknown ? { action: "keep", reason: "ancestry unreadable" } : { action: "clear", reason: `merged PR is on ${def}` };
}

/** True only when `evaluateHold` finds merged-off-default evidence (the label may be applied or kept). */
export const hasPromotionEvidence = async (args) => (await evaluateHold(args)).evidence === true;
