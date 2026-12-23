// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Staging red reaction (#6482): lane PRs merge into staging with only path-scoped lane checks, so a suite-wide break first shows
 * as a red staging push CI. This reads the staging head's recent commits and their check-runs, attributes the red to the merge
 * commit that first turned it red after the last green, and files ONE `staging-red` fix issue linked to the merging PR, within
 * the dispatcher pass that sees it. Deterministic, no LLM (NORTHSTAR 5, 6). Expected delta m: at most one self-filed issue
 * per red staging sha (key-deduped, so a re-run files nothing), capped per batch (`cap`, default 3); the issue says it is self-filed.
 * Every effect goes through the injected `gh` (argv -> string).
 */
import { ensureFiledIssueDetailed } from "./filed-issue.mjs";
import { backoff } from "./gh-poll.mjs";

export const STAGING_RED_LABEL = "staging-red";
export const DEFAULT_CAP = 3, DEFAULT_WINDOW = 10;
/** #7046: a green commit can still turn red (a late workflow), so it is re-read, 1 min to 5 min apart. */
export const GREEN_RECHECK = { baseMs: 60_000, capMs: 5 * 60_000 };
const BAD = new Set(["failure", "timed_out", "startup_failure", "action_required"]);
const sha12 = (s) => String(s ?? "").slice(0, 12);

/** Check-runs of one commit -> {state: red|pending|green|none, failing: [{name, conclusion}]}. A cancelled job (cancel-in-progress superseded it) is not red: a commit with cancelled rows and no failure is `pending` (unsettled, never a green bound). */
export function commitState(checks) {
  const rows = (Array.isArray(checks) ? checks : []).filter((c) => c && typeof c.name === "string");
  if (!rows.length) return { state: "none", failing: [] };
  const failing = rows.filter((c) => c.status === "completed" && BAD.has(c.conclusion)).map((c) => ({ name: c.name, conclusion: c.conclusion }));
  if (failing.length) return { state: "red", failing };
  const unsettled = rows.some((c) => c.status !== "completed" || c.conclusion === "cancelled");
  return { state: unsettled ? "pending" : "green", failing: [] };
}

/**
 * First red after the last green. `commits`: newest first [{sha, subject, state, failing}]. Looks back to the newest green; the
 * oldest red newer than it is the culprit. No green in the window: the oldest red in it (a lower bound, flagged `noGreen`).
 * @returns {{sha, subject, failing, lastGreen: string|null, noGreen: boolean}|null} null when the newest known state is not red
 */
export function attributeRed(commits) {
  const list = Array.isArray(commits) ? commits : [];
  const settled = list.find((c) => c.state === "red" || c.state === "green");
  if (!settled || settled.state !== "red") return null; // green head, or only pending/none: nothing to act on
  const g = list.findIndex((c) => c.state === "green");
  const newer = g < 0 ? list : list.slice(0, g);
  const reds = newer.filter((c) => c.state === "red");
  const first = reds[reds.length - 1];
  return { sha: first.sha, subject: first.subject, failing: first.failing, lastGreen: g < 0 ? null : list[g].sha, noGreen: g < 0 };
}

/** The merging PR number from a squash `(#N)` or merge-commit `Merge pull request #N` subject; null otherwise. */
export function prFromSubject(subject) {
  const s = String(subject ?? "");
  const m = /^Merge pull request #(\d+)\b/.exec(s) ?? /\(#(\d+)\)\s*$/.exec(s);
  return m ? Number(m[1]) : null;
}

export const stagingRedKey = (staging, sha) => `<!-- FORGE:STAGING_RED ${staging}@${sha12(sha)} -->`;

export function stagingRedBody({ staging, att, pr, repo }) {
  const rows = att.failing.map((f) => `- \`${f.name}\` (${f.conclusion})`).join("\n");
  return `${stagingRedKey(staging, att.sha)}\n## Staging CI went red on a lane merge\n\`${staging}\` push CI is red at \`${sha12(att.sha)}\` (${att.subject}), the first red after ${att.lastGreen ? `the last green \`${sha12(att.lastGreen)}\`` : "the checked window (no green found: a lower bound)"}.\n${pr ? `Merging PR: #${pr} (https://github.com/${repo}/pull/${pr}).` : "The merging PR could not be determined from the commit."}\n\nFailing:\n${rows}\n\nFix it against \`${staging}\`; do not wait for the release preflight. Self-filed by the dispatcher (staging-red reaction), one issue per red sha.`;
}

/**
 * One dispatcher pass: read the staging window, attribute, and file one fix issue for a new red sha.
 * `state` (the caller's per-batch record) carries `{filed: [sha12], issues: n}` so a sha is handled once and `cap` bounds the batch.
 * `read` (default `gh`) serves the polling reads; the filing and its dedupe always use `gh`. #7046: the checks of a green commit are
 * re-read at growing intervals (`GREEN_RECHECK`) while it stays the green bound; a new head, a pending or a red one is read every pass.
 * Never throws: an unreadable staging is no evidence.
 * @returns {Promise<{red: boolean, sha?: string, pr?: number|null, issue?: number|null, created?: boolean, skipped?: string}>}
 */
export async function stagingRedPass({ gh, read = gh, repo, staging, state = {}, cap = DEFAULT_CAP, window = DEFAULT_WINDOW, now = Date.now }) {
  try {
    const parse = (t) => String(t ?? "").split("\n").flatMap((l) => { try { return l.trim() ? [JSON.parse(l)] : []; } catch { return []; } });
    const commits = parse(await read(["api", `repos/${repo}/commits?sha=${staging}&per_page=${window}`, "--jq", ".[] | {sha, subject: (.commit.message | split(\"\\n\")[0])}"]));
    const seen = [];
    for (const c of commits) {
      if (state.green?.sha === c.sha && now() < state.green.until) { seen.push({ ...c, state: "green", failing: [] }); break; } // #7046
      // Only the staging push's checks count: a release PR cut at this sha attaches its own suite (head_branch = the release branch) and `forge/*` gate contexts to the same commit.
      const suites = parse(await read(["api", "--paginate", `repos/${repo}/commits/${c.sha}/check-suites?per_page=100`, "--jq", ".check_suites[] | {id, head_branch}"]));
      const pushSuites = new Set(suites.filter((x) => x.head_branch === staging).map((x) => x.id));
      const checks = parse(await read(["api", "--paginate", `repos/${repo}/commits/${c.sha}/check-runs?per_page=100`, "--jq", ".check_runs[] | {name, status, conclusion, suite: .check_suite.id}"]))
        .filter((k) => !String(k.name).startsWith("forge/") && (!pushSuites.size || pushSuites.has(k.suite)));
      seen.push({ ...c, ...commitState(checks) });
      if (seen[seen.length - 1].state === "green") { // the last green bounds the look-back
        const n = state.green?.sha === c.sha ? state.green.n + 1 : 1;
        state.green = { sha: c.sha, n, until: now() + backoff(n, GREEN_RECHECK) };
        break;
      }
      if (state.green?.sha === c.sha) state.green = null; // a green commit that turned: read every pass again
    }
    const att = attributeRed(seen);
    if (!att) return { red: false };
    state.filed ??= []; state.issues ??= 0;
    if (state.filed.includes(sha12(att.sha))) return { red: true, sha: att.sha, skipped: "already handled this batch" };
    if (state.issues >= cap) return { red: true, sha: att.sha, skipped: `cap ${cap} per batch reached` };
    let pr = prFromSubject(att.subject);
    if (!pr) { try { pr = Number(String(await gh(["api", `repos/${repo}/commits/${att.sha}/pulls`, "--jq", ".[0].number"])).trim()) || null; } catch { pr = null; } }
    const r = await ensureFiledIssueDetailed({ ghc: async (a) => gh(a), repo, key: stagingRedKey(staging, att.sha), title: `Staging CI red at ${att.sha.slice(0, 7)}${pr ? ` (merged PR #${pr})` : ""}`, body: stagingRedBody({ staging, att, pr, repo }), labels: [STAGING_RED_LABEL] });
    state.filed.push(sha12(att.sha));
    if (r.created) state.issues++;
    return { red: true, sha: att.sha, pr, issue: r.number ?? null, created: Boolean(r.created) };
  } catch { return { red: false, skipped: "staging unreadable" }; }
}
