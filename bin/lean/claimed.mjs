// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6742: an open PR from outside the pipeline that links an issue is the register saying "taken": lanes do not admit it.
// A leaf module (no imports): the pure matcher, the one gh read, and the override marker.

export const CLAIM_CODE = "claimed.open_pr";
/** The comment marker an explicit override (`--force`) leaves on the issue, so any later pass (any process) admits it. */
export const OVERRIDE_MARKER = "FORGE:CLAIM_OVERRIDE";
export const CLAIM_MARKER = "FORGE:CLAIMED";

/** A head branch the pipeline itself uses (a lane's own PR, resumed by design): never a foreign claim. */
export const isPipelineBranch = (b) => /^feat\/issue-\d+-lean$/.test(String(b ?? ""));

const CLOSING = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+(?:[\w.-]+\/[\w.-]+)?#(\d+)/gi;

/** True when the PR links `issue`: closingIssuesReferences, a closing keyword, or a plain `#N` in its body or title. */
export function linksIssue(pr, issue) {
  if ((pr?.closingIssuesReferences ?? []).some((r) => Number(r?.number) === issue)) return true;
  const text = `${pr?.title ?? ""}\n${pr?.body ?? ""}`;
  for (const m of text.matchAll(CLOSING)) if (Number(m[1]) === issue) return true;
  return new RegExp(`(?<![\\w/])#${issue}(?!\\d)`).test(text);
}

/** The open PR (from `prs`, an open-state list) that claims `issue`: a link from a non-pipeline branch. Null when none. */
export function claimingPr(prs, issue) {
  for (const pr of Array.isArray(prs) ? prs : [])
    if (Number.isInteger(pr?.number) && !isPipelineBranch(pr.headRefName) && linksIssue(pr, issue)) return pr;
  return null;
}

/** Open PRs of `repo` with the fields the matcher reads; [] on any failure (fail open: no claim without a clean read). */
export async function readOpenPrs(gh, repo) {
  try {
    const v = JSON.parse(String(await gh(["pr", "list", "-R", repo, "--state", "open", "--limit", "200", "--json", "number,title,body,headRefName,closingIssuesReferences"])) || "[]");
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}

/** `{pr, title}` of the open foreign PR claiming `issue`, or null. */
export async function openClaimingPr({ gh, repo, issue }) {
  const pr = claimingPr(await readOpenPrs(gh, repo), issue);
  return pr ? { pr: pr.number, title: pr.title ?? "" } : null;
}

/** Batch form: `Map<issue, {pr}>` for the `issues` claimed by an open foreign PR (one list call). */
export async function openClaims({ gh, repo, issues }) {
  const prs = await readOpenPrs(gh, repo), out = new Map();
  for (const n of issues) { const pr = claimingPr(prs, n); if (pr) out.set(n, { pr: pr.number }); }
  return out;
}

/** True when an override comment for PR `pr` is on the issue (fail open to "not overridden"). */
export async function overridden({ gh, repo, issue, pr }) {
  try {
    const v = JSON.parse(String(await gh(["issue", "view", String(issue), "-R", repo, "--json", "comments"])) || "{}");
    return (v.comments ?? []).some((c) => new RegExp(`${OVERRIDE_MARKER}\\s+pr=${pr}\\b`).test(c?.body ?? ""));
  } catch { return false; }
}

/** Post the override marker (best effort). */
export async function recordOverride({ gh, repo, issue, pr, reason }) {
  try {
    await gh(["issue", "comment", String(issue), "-R", repo, "--body", `<!-- ${OVERRIDE_MARKER} pr=${pr} -->\nClaim override: admitted despite open PR #${pr} (${reason}).`]);
    return true;
  } catch { return false; }
}

/** Post the single skip comment per (issue, PR); idempotent through its marker. Returns true when posted. */
export async function commentClaim({ gh, repo, issue, pr }) {
  try {
    const v = JSON.parse(String(await gh(["issue", "view", String(issue), "-R", repo, "--json", "comments"])) || "{}");
    const mark = `${CLAIM_MARKER} pr=${pr}`;
    if ((v.comments ?? []).some((c) => String(c?.body ?? "").includes(mark))) return false;
    await gh(["issue", "comment", String(issue), "-R", repo, "--body", `<!-- ${mark} -->\n${CLAIM_CODE}: not admitted; open PR #${pr} already links this issue. The pipeline admits it again if that PR closes unmerged (\`--force "<reason>"\` overrides).`]);
    return true;
  } catch { return false; }
}

/** Claim check for a batch runner: `check(issues) -> Map<issue,{pr}>`, one list read, overridden issues dropped, one comment per (issue, PR). */
export function makeClaimCheck({ gh, repo }) {
  const overrides = new Set(); // `${issue}:${pr}` pairs known overridden (an override is never withdrawn)
  return async (issues) => {
    const found = await openClaims({ gh, repo, issues }), out = new Map();
    for (const [n, c] of found) {
      const k = `${n}:${c.pr}`;
      if (!overrides.has(k) && await overridden({ gh, repo, issue: n, pr: c.pr })) overrides.add(k);
      if (overrides.has(k)) continue;
      await commentClaim({ gh, repo, issue: n, pr: c.pr });
      out.set(n, c);
    }
    return out;
  };
}
