// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6975: the "close once live" pass, shared by schedd's due timer and `forgedock close reconcile`.
 *
 * 1. Reopen repair (merged-park.mjs `repairReopenedTerminal`): an issue reopened after its merge sheds a stale `workflow:merged`,
 *    unless a trusted FORGE:AWAITING_RELEASE note postdates the reopen.
 * 2. Hand merges (`trackClosingMerges`): a PR merged into a non-default branch whose title or body says `Closes/Fixes/Resolves #N`
 *    for an open issue gets the same record a lane merge leaves: `workflow:merged` plus one FORGE:AWAITING_RELEASE note
 *    (`merged at <sha>`), so the live reconcile closes it once that commit is live. GitHub ignores closing keywords on a
 *    non-default base; `Refs #N` is never tracked (a reference is not a claim to fix). Lane PRs (`feat/issue-N-lean`) are skipped:
 *    the lane posts its own note; an issue under an operator hold (`forge:hold`) is skipped. `trackIssue` (`forgedock close track <issue> --pr <n>`) does it for one named PR.
 * 3. The live reconcile (live-reconcile.mjs `reconcileLive`, capped closes).
 *
 * schedd runs the pass only when the live SHA changed since its last pass or `DUE_EVERY_MS` elapsed (`dueGate`): a full pass reads
 * every open merged issue (~7 GitHub calls each), and nothing can close before the live SHA moves.
 */
import { awaitingReleaseNote, AWAITING_RELEASE_MARKER } from "./merge-close.mjs";
import { repairReopenedTerminal } from "./merged-park.mjs";
import { reconcileLive, readLiveSha } from "./live-reconcile.mjs";
import { resolveDefaultBranch } from "./probe.mjs";
import { isTrustedComment } from "../engine/phases.mjs";
import { isHeld } from "./hold.mjs";

export const DUE_EVERY_MS = 6 * 60 * 60 * 1000;
export const TRACK_DAYS = 14;
const LANE_HEAD = /^feat\/issue-\d+-lean$/;
const CLOSING_RE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s+(?:([\w.-]+\/[\w.-]+))?#(\d+)(?!\d)/gi;

/** Issue numbers a PR text closes (`Closes #N`, `fixes owner/repo#N` for this repo), distinct, in order. */
export function closingRefs(text, repo) {
  const out = [];
  for (const m of String(text ?? "").matchAll(CLOSING_RE)) {
    if (m[1] && m[1].toLowerCase() !== String(repo ?? "").toLowerCase()) continue;
    const n = Number(m[2]);
    if (Number.isSafeInteger(n) && n > 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

const ms = (t) => { const v = Date.parse(t ?? ""); return Number.isFinite(v) ? v : 0; };

async function trustedNotes({ gh, repo, issue }) {
  const out = String(await gh(["api", `repos/${repo}/issues/${issue}/comments`, "--paginate", "--jq", `.[] | select(.body | contains("${AWAITING_RELEASE_MARKER}")) | @json`]));
  return out.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l)).filter(isTrustedComment);
}

async function lastReopen({ gh, repo, issue }) {
  const out = String(await gh(["api", `repos/${repo}/issues/${issue}/events`, "--paginate", "--jq", '.[] | select(.event == "reopened") | .created_at']));
  return out.split("\n").map(ms).reduce((a, b) => Math.max(a, b), 0);
}

async function record({ gh, repo, issue, pr, base, head }) {
  await gh(["issue", "comment", String(issue), "-R", repo, "--body", `<!-- ${AWAITING_RELEASE_MARKER} -->\n${awaitingReleaseNote({ pr, target: base, head })}`]);
  try { await gh(["issue", "edit", String(issue), "-R", repo, "--add-label", "workflow:merged"]); } catch { /* the note is the record; the reconcile lists by label, so a retry adds it */ }
}

/**
 * Decide (and unless dryRun, record) one merged PR for one open issue.
 * @returns {Promise<{issue:number, pr:number, action:"tracked"|"would-track"|"skip", detail:string}>}
 */
async function trackOne({ gh, repo, issue, pr, base, head, mergedAt, dryRun, force = false }) {
  const row = (action, detail) => ({ issue, pr, action, detail });
  const notes = await trustedNotes({ gh, repo, issue });
  if (notes.some((c) => new RegExp(`by PR #${pr}(?!\\d)`).test(String(c.body ?? "")))) return row("skip", `PR #${pr} already tracked`);
  if (!force) {
    if (notes.some((c) => ms(c.created_at) > ms(mergedAt))) return row("skip", "a newer merge is already tracked");
    const reopened = await lastReopen({ gh, repo, issue });
    if (reopened > ms(mergedAt)) return row("skip", `reopened after PR #${pr} merged: new work`);
  }
  if (dryRun) return row("would-track", `PR #${pr} merged into ${base} at ${String(head).slice(0, 12)}`);
  await record({ gh, repo, issue, pr, base, head });
  return row("tracked", `PR #${pr} merged into ${base} at ${String(head).slice(0, 12)}`);
}

/** Hand PRs merged into a non-default branch in the last `days` that close an open issue: tracked as awaiting release. */
export async function trackClosingMerges({ repo, io, def, days = TRACK_DAYS, dryRun = false, now = () => Date.now() }) {
  const gh = (a) => io.gh(a);
  const since = new Date(now() - days * 86400000).toISOString().slice(0, 10);
  const prs = JSON.parse(String(await gh(["pr", "list", "-R", repo, "--state", "merged", "--search", `merged:>=${since} -base:${def}`, "--json", "number,headRefName,baseRefName,mergedAt,mergeCommit,title,body", "--limit", "200"])) || "[]");
  const hand = (Array.isArray(prs) ? prs : []).filter((p) => p?.baseRefName && p.baseRefName !== def && !LANE_HEAD.test(String(p.headRefName ?? "")) && p.mergeCommit?.oid)
    .map((p) => ({ ...p, refs: closingRefs(`${p.title ?? ""}\n${p.body ?? ""}`, repo) })).filter((p) => p.refs.length)
    .sort((a, b) => ms(a.mergedAt) - ms(b.mergedAt)); // oldest first, so a newer merge's note is the newer one
  const rows = [];
  if (!hand.length) return rows;
  // an operator hold (forge:hold) owns the issue: never recorded here
  const open = new Set(JSON.parse(String(await gh(["issue", "list", "-R", repo, "--state", "open", "--limit", "5000", "--json", "number,labels"])) || "[]").filter((i) => !isHeld(i)).map((i) => Number(i.number)));
  for (const p of hand) {
    for (const n of p.refs) {
      if (!open.has(n)) continue;
      try { rows.push(await trackOne({ gh, repo, issue: n, pr: p.number, base: p.baseRefName, head: p.mergeCommit.oid, mergedAt: p.mergedAt, dryRun })); }
      catch (e) { rows.push({ issue: n, pr: p.number, action: "error", detail: String(e?.message ?? e).split("\n")[0].slice(0, 160) }); }
    }
  }
  return rows;
}

/** `forgedock close track <issue> --pr <n>`: record one merged PR as the issue's fix, awaiting release (the operator's explicit call: no newer-note or reopen check). */
export async function trackIssue({ repo, io, issue, pr, def, dryRun = false }) {
  const gh = (a) => io.gh(a);
  const p = JSON.parse(String(await gh(["pr", "view", String(pr), "-R", repo, "--json", "number,state,baseRefName,mergeCommit,mergedAt"])));
  if (String(p?.state).toUpperCase() !== "MERGED" || !p?.mergeCommit?.oid) throw new Error(`PR #${pr} is not merged`);
  if (p.baseRefName === def) throw new Error(`PR #${pr} merged into the default branch ${def}: the live reconcile already places it`);
  const v = JSON.parse(String(await gh(["issue", "view", String(issue), "-R", repo, "--json", "state"])));
  if (String(v?.state).toUpperCase() !== "OPEN") throw new Error(`#${issue} is not open`);
  return trackOne({ gh, repo, issue, pr: p.number, base: p.baseRefName, head: p.mergeCommit.oid, mergedAt: p.mergedAt, dryRun, force: true });
}

/**
 * The whole pass. Dry run: no repair (it only writes), tracking and reconcile report what they would do.
 * @returns {Promise<{repaired:object[], tracked:object[], reconcile:object}>}
 */
export async function dueReconcile({ repo, io, cwd = process.cwd(), dryRun = false, log = () => {}, maxClose, spawn }) {
  const out = { repaired: [], tracked: [], reconcile: { live: null, rows: [] } };
  if (!dryRun) {
    try { out.repaired = await repairReopenedTerminal({ gh: (a) => io.gh(a), repo }); } catch { /* best effort (#6681) */ }
    for (const r of out.repaired) log(`#${r.issue} reopened after its merge: removed ${r.removed.join(", ")}`);
  }
  try {
    const def = await resolveDefaultBranch({ repo, io, cwd });
    if (def) out.tracked = await trackClosingMerges({ repo, io, def, dryRun });
  } catch (e) { log(`closing-keyword sweep failed: ${String(e?.message ?? e).split("\n")[0].slice(0, 160)}`); }
  for (const r of out.tracked) if (r.action !== "skip") log(`#${r.issue} ${r.action} (${r.detail})`);
  out.reconcile = await reconcileLive({ repo, io, cwd, dryRun, ...(maxClose !== undefined ? { maxClose } : {}), ...(spawn ? { spawn } : {}) });
  return out;
}

/**
 * schedd's gate: run when the live SHA differs from the last pass's, or `everyMs` elapsed, or never ran in this process.
 * `state` is a Map repo → {live, at}; an unknown live SHA still runs on the timer (the repair and the sweep need no live SHA).
 */
export function makeDueGate({ everyMs = DUE_EVERY_MS, now = () => Date.now(), readLive = readLiveSha } = {}) {
  const state = new Map();
  return {
    async due({ repo, io, cwd }) {
      let live = null;
      try { live = await readLive({ repo, io, cwd }); } catch { live = null; }
      const last = state.get(repo);
      const go = !last || (live && live !== last.live) || now() - last.at >= everyMs;
      return { go, live, mark: () => state.set(repo, { live, at: now() }) };
    },
  };
}
