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
    const at = pr !== null ? mergedAt : t.merged;
    if (t.reopened > 0 && (at === 0 || t.reopened > at)) return null;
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
 * with no readable labeled event, or an unreadable event list, is left alone.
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
    const t = await eventTimes({ gh, repo, issue: i.number });
    if (!t || !t.reopened) continue;
    const removed = [];
    for (const l of held) {
      if (!(t.labeled[l] > 0 && t.reopened > t.labeled[l])) continue;
      try { await gh(["issue", "edit", String(i.number), "-R", repo, "--remove-label", l]); removed.push(l); } catch (e) { onFail?.([l], e); }
    }
    if (removed.length) out.push({ issue: i.number, removed });
  }
  return out;
}
