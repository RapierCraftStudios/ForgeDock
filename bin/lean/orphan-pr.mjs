// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Orphan-PR sweep (#5505). A lane PR targets the lane base (`staging`), so GitHub never links it to its issue
 * (`closingIssuesReferences` is empty) and nothing closed it when the issue was resolved another way. The issue → PR link is
 * derived here from the lane branch `feat/issue-<n>-lean` or a `FORGE:ISSUE_PR` marker in the PR body, never from GitHub's link.
 * Deterministic, no model call. Each open PR whose issue is closed is classified, in order:
 *   backport-pending (kept) > held / keep-open (kept) > not_planned > duplicate > superseded > unsure (commented, left open) > undelivered.
 */
import { stampBody } from "./origin-stamp.mjs";
import { isHeld, parseHold, closingRefs, HOLD_LABEL, HOLD_MARKER } from "./hold.mjs";
import { isTrustedIssueComment } from "./prefilter.mjs";
export const BACKPORT_LABEL = "backport-pending";
export const ALERT_AGE_MS = 24 * 3600 * 1000;
const MARK = (n) => `<!-- FORGE:ISSUE_PR issue=${n} -->`;

/** Issue number a PR was built for, or null (not a ForgeDock PR). */
export function parseIssueLink(pr) {
  const m = /^feat\/issue-(\d+)-lean$/.exec(String(pr?.headRefName ?? "")) ?? /FORGE:ISSUE_PR issue=(\d+)/.exec(String(pr?.body ?? ""));
  return m ? Number(m[1]) : null;
}
export const issuePrMarker = MARK;

// #7049: what a PR's comments say about its fate. A false match only leaves a PR open, so the wording is matched loosely.
const KEEP_RE = /\b(?:keep|keeping|kept|leave|leaving|left)\s+(?:(?:this|that|the|it|as|lane|draft|pr|pull request|branch|#\d+)\s+){0,6}open\b|\b(?:pr|pull request|#\d+|this|it)\s+(?:(?:should|must|will|to)\s+)?(?:stays?|remains?)\s+open\b|\b(?:do not|don['’]t|never)\s+close\b/i;
const CLOSED_BY_US_RE = /^(?:Closing: issue #\d+ is closed and this PR is orphaned|Superseded by #\d+: one live PR per issue)/;
const SUPERSEDED_RE = /\bsuperseded by\b(?:\s+(?:PR\s+)?(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/|#)(\d+))?/i;
const leftOpenMarker = (n) => `<!-- FORGE:ORPHAN_PR pr=${n} left-open -->`;

/** Pure: `{ kind: "held"|"keep-open", detail }` when PR `pr` ({labels, comments}) must stay open, else null. `issue`: its issue, whose hold counts too. */
export function keepReason(pr, { issue = null, now = Date.now() } = {}) {
  if (isHeld(pr)) return { kind: "held", detail: `${HOLD_LABEL} is on the PR` };
  if (isHeld(issue)) return { kind: "held", detail: `${HOLD_LABEL} is on the issue` };
  const comments = (pr.comments ?? []).filter((c) => !String(c?.body ?? "").includes(leftOpenMarker(pr.number)));
  const trusted = comments.filter(isTrustedIssueComment).map((c) => String(c.body ?? ""));
  const hold = parseHold(trusted);
  if (hold && !(Date.parse(hold.expires ?? "") <= now)) return { kind: "held", detail: `a ${HOLD_MARKER} comment is on the PR` };
  if (trusted.some((b) => CLOSED_BY_US_RE.test(b))) return { kind: "keep-open", detail: "ForgeDock closed it before and it is open again" };
  if (comments.some((c) => KEEP_RE.test(String(c?.body ?? "")))) return { kind: "keep-open", detail: "a comment asks to keep it open" };
  return null;
}

/** The trusted "superseded by" claim of a PR's comments: `{ pr }`, the latest PR of `repo` one names (null when none names one), or null without a claim. */
export function supersededClaim(comments, repo) {
  let last = null;
  for (const c of comments ?? []) {
    const m = isTrustedIssueComment(c) ? SUPERSEDED_RE.exec(String(c.body ?? "")) : null;
    if (!m) continue;
    const n = m[2] && (!m[1] || m[1].toLowerCase() === String(repo).toLowerCase()) ? Number(m[2]) : null;
    if (n || !last) last = { pr: n };
  }
  return last;
}

/** Pure: `{ kind, detail }` for one open PR whose issue is closed. `ctx`: { issue:{stateReason,labels}, keep, preferred, merged, supersededBy, onBase, unsure, base }. */
export function classifyOrphanPr(pr, ctx) {
  const labels = (ctx.issue?.labels ?? []).map((l) => (typeof l === "string" ? l : l?.name));
  if (labels.includes(BACKPORT_LABEL)) return { kind: "backport-pending", detail: "the backport is still pending" };
  if (ctx.keep) return ctx.keep;
  if (/^(not_planned|duplicate)$/i.test(String(ctx.issue?.stateReason ?? ""))) return { kind: "not_planned", detail: "the issue was closed as not planned" };
  if (ctx.merged) return { kind: "duplicate", detail: `PR #${ctx.merged} for the same issue is merged` };
  if (ctx.preferred && ctx.preferred !== pr.number) return { kind: "duplicate", detail: `PR #${ctx.preferred} is the preferred PR for the same issue` };
  if (ctx.supersededBy) return { kind: "superseded", detail: `its work was delivered by PR #${ctx.supersededBy}, merged into \`${ctx.base}\`` };
  if (ctx.onBase) return { kind: "superseded", detail: `an equivalent change is already on \`${ctx.base}\` (${ctx.onBase})` };
  if (ctx.unsure) return { kind: "unsure", detail: ctx.unsure };
  return { kind: "undelivered", detail: `the change is not on \`${ctx.base}\`` };
}

/** `{ count, oldestAgeMs, alert }` over rows with an `ageMs`; alert when any orphan is older than 24h. Kept PRs (backport-pending, held, keep-open) and cleanup rows (backport-merged) do not count. */
const KEPT_KINDS = new Set(["backport-pending", "held", "keep-open"]);
const NOT_ORPHAN_KINDS = new Set([...KEPT_KINDS, "backport-merged"]);
export function orphanTelemetry(rows) {
  const r = (rows ?? []).filter((x) => x.kind && !NOT_ORPHAN_KINDS.has(x.kind));
  const oldestAgeMs = r.reduce((m, x) => Math.max(m, x.ageMs ?? 0), 0);
  return { count: r.length, oldestAgeMs, alert: r.length > 0 && oldestAgeMs > ALERT_AGE_MS };
}

const json = async (io, args) => { try { const v = JSON.parse(String(await io.gh(args)) || "null"); return v; } catch { return null; } };

/** Open PRs (other than `exceptPr`) built for `issue`; empty when the close is `not planned`/`duplicate` or gh fails (fail open). */
export async function openPrBlockingClose({ repo, io, issue, reason = "completed", exceptPr = null }) {
  if (/not.?planned|duplicate/i.test(reason)) return [];
  const prs = await json(io, ["pr", "list", "-R", repo, "--state", "open", "--limit", "200", "--json", "number,headRefName,body"]);
  return (prs ?? []).filter((p) => p.number !== exceptPr && parseIssueLink(p) === issue).map((p) => p.number);
}

/** A PR's `{number, labels, comments}`; throws when it cannot be read, so a caller never closes a PR it could not check. */
async function readPr(io, repo, n) {
  const v = JSON.parse(String(await io.gh(["pr", "view", String(n), "-R", repo, "--json", "labels,comments"])));
  if (!Array.isArray(v?.labels) || !Array.isArray(v?.comments)) throw new Error(`PR #${n}: labels or comments unreadable`);
  return { number: n, labels: v.labels, comments: v.comments };
}

/** One live PR per issue: close every other open PR of `issue` as superseded by `newPr`, except one that is held, marked keep-open or unreadable (#7049). Returns the closed numbers. */
export async function supersedeOlderPrs({ repo, io, issue, newPr, dryRun = false }) {
  const prs = await json(io, ["pr", "list", "-R", repo, "--state", "open", "--limit", "200", "--json", "number,headRefName,body"]);
  const old = [];
  for (const p of (prs ?? []).filter((x) => x.number !== newPr && parseIssueLink(x) === issue)) {
    try { if (!keepReason(await readPr(io, repo, p.number), { now: io.now?.() ?? Date.now() })) old.push(p.number); } catch { /* unreadable: left open, the sweep judges it later */ }
  }
  if (!dryRun) for (const n of old) await io.gh(["pr", "close", String(n), "-R", repo, "--comment", `Superseded by #${newPr}: one live PR per issue (#${issue}).`]);
  return old;
}

/**
 * #7049: was the work of `pr` delivered by another merged PR? `{ supersededBy }` when a trusted comment names a PR merged into `base`, or a PR
 * merged into `base` after `pr` was opened closes the same issue (`Fixes #N` in its body; a hand-made PR has no lane branch or marker).
 * `{ unsure }` when a comment claims it but it cannot be confirmed, or the merged PRs cannot be read; `{}` when neither.
 */
async function findSuperseding({ repo, io, base, pr, issue, comments, merged }) {
  const claim = supersededClaim(comments, repo);
  if (claim?.pr && claim.pr !== pr.number) {
    const v = await json(io, ["pr", "view", String(claim.pr), "-R", repo, "--json", "state,baseRefName"]);
    if (String(v?.state).toUpperCase() === "MERGED" && v.baseRefName === base) return { supersededBy: claim.pr };
  }
  const found = await json(io, ["pr", "list", "-R", repo, "--state", "merged", "--base", base, "--search", `"#${issue}" in:body`, "--limit", "50", "--json", "number,body,mergedAt"]);
  const by = [...(merged ?? []), ...(found ?? [])].find((p) => p.number !== pr.number && closingRefs(p.body).includes(issue) && Date.parse(p.mergedAt ?? "") >= Date.parse(pr.createdAt ?? ""));
  if (by) return { supersededBy: by.number };
  if (claim) return { unsure: `a comment says it was superseded${claim.pr ? ` by #${claim.pr}` : ""}, but no such PR is merged into \`${base}\`` };
  return merged && found ? {} : { unsure: "the merged PRs could not be read" };
}

/** Sweep every open PR to `base` whose issue is closed; one row per PR. Never throws; an unreadable PR is an `error` row. */
export async function sweepOrphanPrs({ repo, cwd = process.cwd(), io, base = "staging", dryRun = false, onResult = null } = {}) {
  const now = io.now?.() ?? Date.now();
  const rows = [];
  const open = await json(io, ["pr", "list", "-R", repo, "--state", "open", "--base", base, "--limit", "200", "--json", "number,headRefName,body,createdAt"]);
  const merged = await json(io, ["pr", "list", "-R", repo, "--state", "merged", "--base", base, "--limit", "200", "--json", "number,headRefName,body,mergedAt"]);
  const byIssue = new Map();
  for (const p of open ?? []) { const n = parseIssueLink(p); if (n) byIssue.set(n, [...(byIssue.get(n) ?? []), p]); }
  const mergedFor = new Map();
  for (const p of merged ?? []) { const n = parseIssueLink(p); if (n && !mergedFor.has(n)) mergedFor.set(n, p.number); }
  for (const [issue, prs] of [...byIssue].sort((a, b) => a[0] - b[0])) {
    const iss = await json(io, ["issue", "view", String(issue), "-R", repo, "--json", "state,stateReason,labels"]);
    if (!iss || String(iss.state).toUpperCase() !== "CLOSED") continue;
    const preferred = Math.max(...prs.map((p) => p.number));
    for (const pr of prs.sort((a, b) => a.number - b.number)) {
      let row = { pr: pr.number, issue, kind: null, ageMs: Math.max(0, now - Date.parse(pr.createdAt ?? now)) };
      try {
        const { labels, comments } = await readPr(io, repo, pr.number); // #7049: a throw is an `error` row; the PR stays open
        const keep = keepReason({ number: pr.number, labels, comments }, { issue: iss, now });
        let onBase = null, gitFailed = false;
        if (!keep) try {
          await io.git(["fetch", "-q", "origin", base, pr.headRefName], { cwd });
          const cherry = String(await io.git(["cherry", `origin/${base}`, `origin/${pr.headRefName}`], { cwd })).split("\n").filter(Boolean);
          if (!cherry.some((l) => l.startsWith("+"))) onBase = String(await io.git(["rev-parse", "--short=12", `origin/${base}`], { cwd })).trim();
        } catch { onBase = null; gitFailed = true; } // unknown: never close as superseded or undelivered on a git failure
        const ctx = { issue: iss, keep, preferred, merged: mergedFor.get(issue), onBase, base };
        let c = classifyOrphanPr(pr, ctx);
        if (c.kind === "undelivered") { // #7049: about to file and close, so rule out a delivery by another PR first
          const sup = await findSuperseding({ repo, io, base, pr, issue, comments, merged });
          c = classifyOrphanPr(pr, { ...ctx, unsure: gitFailed ? `its branch could not be compared with \`${base}\`` : null, ...sup });
        }
        row = { ...row, ...c };
        if (c.kind === "unsure" && !dryRun) {
          if (!comments.some((x) => String(x?.body ?? "").includes(leftOpenMarker(pr.number)))) await io.gh(["pr", "comment", String(pr.number), "-R", repo, "--body", `Leaving this PR open: issue #${issue} is closed, but ForgeDock cannot tell whether this work was delivered (${c.detail}). Close it if it is not needed, or add \`${HOLD_LABEL}\` to keep it.\n\n${leftOpenMarker(pr.number)}`]);
        } else if (!KEPT_KINDS.has(c.kind) && !dryRun) {
          let note = `Closing: issue #${issue} is closed and this PR is orphaned (${c.kind}): ${c.detail}.`;
          if (c.kind === "undelivered") {
            const marker = `FORGE:ORPHAN_PR pr=${pr.number}`;
            const found = await json(io, ["issue", "list", "-R", repo, "--state", "all", "--search", `"${marker}" in:body`, "--json", "number"]);
            if (!found) throw new Error("follow-up search failed; PR left open"); // #7049: an unread search would file a second follow-up
            let ref = found[0]?.number ? `#${found[0].number}` : null;
            if (!ref) { const out = String(await io.gh(["issue", "create", "-R", repo, "--title", `Follow-up: undelivered work from PR #${pr.number} (issue #${issue})`, "--body", stampBody(`PR #${pr.number} (branch \`${pr.headRefName}\`) was never merged and issue #${issue} is closed. Its change is not on \`${base}\`.\n\n<!-- ${marker} -->`, "orphan-pr")])).trim(); ref = /(\d+)$/.test(out) ? `#${/(\d+)$/.exec(out)[1]}` : out; }
            row.followup = ref;
            note += ` Follow-up filed: ${ref} (branch \`${pr.headRefName}\` is kept).`;
          }
          await io.gh(["pr", "close", String(pr.number), "-R", repo, "--comment", note]);
          row.closed = true;
        }
      } catch (e) { row = { ...row, kind: "error", detail: String(e?.message ?? e).slice(0, 160) }; }
      rows.push(row);
      try { if (!dryRun) await onResult?.(row); } catch { /* an event sink never fails the sweep */ }
    }
  }
  if (!dryRun) await clearBackportPending({ repo, io, rows });
  return rows;
}

/** A closed issue labelled `backport-pending` whose backport PR (a `hotfix/*` or `backport/*` head naming it) is merged and none open: unlabel and close it. */
async function clearBackportPending({ repo, io, rows }) {
  const issues = await json(io, ["issue", "list", "-R", repo, "--state", "all", "--label", BACKPORT_LABEL, "--limit", "100", "--json", "number,state"]);
  for (const i of issues ?? []) {
    try {
      const prs = (await json(io, ["pr", "list", "-R", repo, "--state", "all", "--search", `#${i.number} in:title,body`, "--limit", "20", "--json", "number,state,headRefName"])) ?? [];
      const bp = prs.filter((p) => /^(hotfix|backport)\//.test(p.headRefName));
      if (!bp.length || bp.some((p) => p.state === "OPEN") || !bp.some((p) => p.state === "MERGED")) continue;
      await io.gh(["issue", "edit", String(i.number), "-R", repo, "--remove-label", BACKPORT_LABEL]);
      if (String(i.state).toUpperCase() === "OPEN") await io.gh(["issue", "close", String(i.number), "-R", repo, "--reason", "completed", "--comment", `The backport merged (PR #${bp.find((p) => p.state === "MERGED").number}); closing.`]);
      rows.push({ issue: i.number, kind: "backport-merged", detail: "label cleared" });
    } catch { /* retried on the next sweep */ }
  }
}

/** One line, e.g. `orphan PRs: closed 2 (superseded #4); ALERT oldest 30h`; "" when nothing orphaned. */
export function formatOrphanSummary(rows) {
  const t = orphanTelemetry(rows);
  const closed = (rows ?? []).filter((r) => r.closed);
  if (!t.count && !closed.length) return "";
  return `orphan PRs: ${t.count} found, ${closed.length} closed${closed.length ? ` (${closed.map((r) => `${r.kind} #${r.pr}`).join(", ")})` : ""}${t.alert ? `; ALERT oldest ${Math.round(t.oldestAgeMs / 3600000)}h` : ""}`;
}
