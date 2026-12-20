// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #5759: merge evidence for an OPEN issue, so no park writer labels a delivered issue and a repair pass clears the park labels a
 * merged issue still carries. Evidence is a merged PR on any head (closing references on the issue, `FORGE:STATE.pr`) or the
 * `workflow:merged` label. An issue reopened after the merge (a failed acceptance probe, #4500) is new work: no evidence.
 * Gh is injected; anything unreadable is "no evidence" (the park proceeds as before).
 */
import { stateOf } from "./context.mjs";
import { clearPipelineLabels, pipelineLabels } from "./statuscomment.mjs";
import { AWAITING_RELEASE_MARKER } from "./merge-close.mjs";
import { isTrustedComment } from "../engine/phases.mjs";
import { isHeld } from "./hold.mjs";

const MERGED_LABEL = "workflow:merged";
export const TERMINAL_LABELS = [MERGED_LABEL, "workflow:invalid"];
export const CLASS_SYNC_LABEL = "source:class-sync";
const nameOf = (l) => (typeof l === "string" ? l : l?.name);

/** #6681: a Herald-owned class-sync living issue; only Herald closes it, never a verdict close. */
export const isClassSync = (iss) => (iss?.labels ?? []).map(nameOf).includes(CLASS_SYNC_LABEL);

/** Latest event times (ms) from the issue events: `{reopened, merged, labeled:{<label>: ms}}` (0 = none), null when unreadable. */
async function eventTimes({ gh, repo, issue }) {
  try {
    const out = String(await gh(["api", `repos/${repo}/issues/${issue}/events`, "--paginate", "--jq", '.[] | [.event, .created_at, (.label.name // "")] | @tsv']));
    const t = { reopened: 0, merged: 0, labeled: {} };
    for (const line of out.split("\n")) {
      const [ev, at, name] = line.split("\t");
      const ms = Date.parse(at);
      if (!Number.isFinite(ms)) continue;
      if (ev === "reopened") t.reopened = Math.max(t.reopened, ms);
      if (ev === "labeled" && name === MERGED_LABEL) t.merged = Math.max(t.merged, ms);
      if (ev === "labeled") t.labeled[name] = Math.max(t.labeled[name] ?? 0, ms);
    }
    return t;
  } catch { return null; }
}

/**
 * #6973: time (ms) of the latest trusted FORGE:AWAITING_RELEASE note on the issue (0 = none), null when unreadable. The note is
 * ForgeDock's own record "merged, awaiting release" (posted by the lane, `forgedock close track` or the closing-keyword sweep), so
 * one newer than a reopen says the reopen did not make it new work (e.g. a reopen that undid a premature close on a develop merge).
 * `comments` (REST comment objects) skips the read.
 */
export async function awaitingNoteAt({ gh, repo, issue, comments = null }) {
  let list = comments;
  if (!Array.isArray(list)) {
    try {
      const out = String(await gh(["api", `repos/${repo}/issues/${issue}/comments`, "--paginate", "--jq", `.[] | select(.body | contains("${AWAITING_RELEASE_MARKER}")) | {created_at, author_association, body: "${AWAITING_RELEASE_MARKER}", user: {login: .user.login, type: .user.type}} | @json`]));
      list = out.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
    } catch { return null; }
  }
  let at = 0;
  for (const c of list) {
    if (!String(c?.body ?? "").includes(AWAITING_RELEASE_MARKER) || !isTrustedComment(c)) continue;
    const ms = Date.parse(c?.created_at ?? "");
    if (Number.isFinite(ms)) at = Math.max(at, ms);
  }
  return at;
}

/**
 * `{source, pr?}` when the open issue's fix merged and was not reopened afterwards, else null. `view` is an already-read
 * `{state, body, labels, closedByPullRequestsReferences}` (read here when null).
 */
export async function mergedEvidence({ gh, repo, issue, view = null }) {
  try {
    const v = view ?? JSON.parse(String(await gh(["issue", "view", String(issue), "-R", repo, "--json", "state,body,labels,closedByPullRequestsReferences"])));
    const labelled = (v?.labels ?? []).map(nameOf).includes(MERGED_LABEL);
    const cand = new Set([...(v?.closedByPullRequestsReferences ?? []).map((p) => p?.number), stateOf(v?.body)?.pr].map(Number).filter(Number.isInteger));
    let pr = null, mergedAt = 0;
    for (const n of cand) {
      try {
        const p = JSON.parse(String(await gh(["pr", "view", String(n), "-R", repo, "--json", "state,mergedAt"])));
        const at = Date.parse(p?.mergedAt ?? "");
        if (String(p?.state).toUpperCase() === "MERGED" && Number.isFinite(at) && (pr === null || at > mergedAt)) { pr = n; mergedAt = at; }
      } catch { /* an unreadable PR is not evidence */ }
    }
    if (pr === null && !labelled) return null;
    const t = await eventTimes({ gh, repo, issue });
    if (t === null) return null;
    // #6973: the newest merge signal (a merged PR, the workflow:merged label being applied) must postdate the last reopen; else a
    // trusted FORGE:AWAITING_RELEASE note newer than the reopen still counts
    const at = Math.max(pr !== null ? mergedAt : 0, t.merged);
    if (t.reopened > 0 && t.reopened > at) {
      const note = await awaitingNoteAt({ gh, repo, issue, comments: Array.isArray(v?.comments) ? v.comments : null });
      if (!(note > t.reopened)) return null;
      return { source: "awaiting-note", ...(pr !== null ? { pr } : {}) };
    }
    return pr !== null ? { source: "pr", pr } : { source: "label" };
  } catch { return null; }
}

/**
 * Open issues carrying `workflow:merged` plus a pipeline label (needs-human*, parked:*, remediation-queue) are inconsistent: the park
 * labels come off unless the issue was reopened after the merge. `issues` is a list of `{number, labels}` (listed through the issues API when null; its pull requests are skipped).
 * @returns {Promise<{issue:number, flagged:string[], removed:string[]}[]>} one row per repaired issue.
 */
export async function repairMergedParked({ gh, repo, issues = null, onFail = null }) {
  let list = issues;
  if (!list) {
    try { list = JSON.parse(String(await gh(["api", `repos/${repo}/issues?state=open&labels=${encodeURIComponent(MERGED_LABEL)}&per_page=100`]))); } catch { return []; }
  }
  const out = [];
  for (const i of Array.isArray(list) ? list : []) {
    const flagged = pipelineLabels(i?.labels);
    if (!flagged.length || !Number.isInteger(i?.number) || i.pull_request) continue;
    if (!(await mergedEvidence({ gh, repo, issue: i.number, view: { labels: i.labels } }))) continue;
    const removed = await clearPipelineLabels({ gh, repo, issue: i.number, labels: i.labels, onFail });
    out.push({ issue: i.number, flagged, removed });
  }
  return out;
}

/**
 * #6681: an open issue still carrying `workflow:merged` or `workflow:invalid` that was reopened after the label was applied is new
 * work: the stale terminal label comes off, whoever reopened it (a GITHUB_TOKEN reopen triggers no reopen-clean workflow). A label
 * with no readable labeled event, or an unreadable event list, is left alone. #6973: so is `workflow:merged` when a trusted
 * FORGE:AWAITING_RELEASE note postdates the reopen (or the notes cannot be read).
 * @returns {Promise<{issue:number, removed:string[]}[]>} one row per repaired issue.
 */
export async function repairReopenedTerminal({ gh, repo, issues = null, onFail = null }) {
  let list = issues;
  if (!list) {
    // `labels=a,b` is an AND filter (matches nothing here): one query per label, merged by issue number.
    const byNumber = new Map();
    for (const l of TERMINAL_LABELS) {
      try { for (const i of JSON.parse(String(await gh(["api", `repos/${repo}/issues?state=open&labels=${encodeURIComponent(l)}&per_page=100`])))) if (Number.isInteger(i?.number) && !byNumber.has(i.number)) byNumber.set(i.number, i); } catch { /* this label unreadable: the other still runs */ }
    }
    list = [...byNumber.values()];
  }
  const out = [];
  for (const i of Array.isArray(list) ? list : []) {
    const held = TERMINAL_LABELS.filter((l) => (i?.labels ?? []).map(nameOf).includes(l));
    if (!held.length || !Number.isInteger(i?.number) || i.pull_request) continue;
    if (isHeld(i)) continue; // #6977 follow-up: an operator hold (forge:hold) owns the issue's labels and close; the repair never touches it
    const t = await eventTimes({ gh, repo, issue: i.number });
    if (!t || !t.reopened) continue;
    const removed = [];
    let note;
    for (const l of held) {
      if (!(t.labeled[l] > 0 && t.reopened > t.labeled[l])) continue;
      // #6973: a trusted FORGE:AWAITING_RELEASE note newer than the reopen keeps workflow:merged (the issue still waits for its release)
      if (l === MERGED_LABEL) { note ??= await awaitingNoteAt({ gh, repo, issue: i.number }); if (note === null || note > t.reopened) continue; }
      try { await gh(["issue", "edit", String(i.number), "-R", repo, "--remove-label", l]); removed.push(l); } catch (e) { onFail?.([l], e); }
    }
    if (removed.length) out.push({ issue: i.number, removed });
  }
  return out;
}
