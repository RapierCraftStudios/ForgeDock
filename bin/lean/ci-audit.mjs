// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `forgedock ci audit [--repo owner/repo] [--days N] [--min-runs N] [--json]` (#6376, parent #6169): CI value audit.
 * Per job name: runs, runner minutes (completed - started), queue minutes (started - created), catches and catch rate.
 * A catch is a failed job run that did not pass on a later attempt of the same run (fail then pass = flaky, not a catch).
 * Jobs with zero catches over at least `--min-runs` runs are proposed for cut. Read-only, no LLM; gh is injected.
 */
export const AUDIT_USAGE = "usage: forgedock ci audit [--repo owner/repo] [--days N] [--min-runs N] [--json]";
export const DEFAULT_DAYS = 30, DEFAULT_MIN_RUNS = 20;

const mins = (a, b) => { const ms = Date.parse(b) - Date.parse(a); return Number.isFinite(ms) && ms > 0 ? ms / 60000 : 0; };
const round = (n) => Math.round(n * 10) / 10;

/** Jobs of one run (every attempt) -> per-name outcomes with the flaky failures removed. */
export function runJobOutcomes(jobs) {
  const okAttempts = new Map();
  for (const j of jobs) if (j.conclusion === "success") okAttempts.set(j.name, Math.max(okAttempts.get(j.name) ?? 0, j.run_attempt ?? 1));
  return jobs.filter((j) => j.conclusion === "success" || j.conclusion === "failure").map((j) => ({
    name: j.name, runMin: mins(j.started_at, j.completed_at), queueMin: mins(j.created_at, j.started_at),
    failed: j.conclusion === "failure", flaky: j.conclusion === "failure" && (okAttempts.get(j.name) ?? 0) > (j.run_attempt ?? 1),
  }));
}

/** Per-run job lists -> [{name, runs, runnerMinutes, queueMinutes, failures, flaky, catches, catchRate}] by runner minutes desc. */
export function aggregateJobs(runJobs) {
  const by = new Map();
  for (const jobs of runJobs) for (const o of runJobOutcomes(jobs)) {
    const r = by.get(o.name) ?? { name: o.name, runs: 0, runnerMinutes: 0, queueMinutes: 0, failures: 0, flaky: 0, catches: 0 };
    r.runs++; r.runnerMinutes += o.runMin; r.queueMinutes += o.queueMin;
    if (o.failed) { r.failures++; if (o.flaky) r.flaky++; else r.catches++; }
    by.set(o.name, r);
  }
  return [...by.values()].map((r) => ({ ...r, runnerMinutes: round(r.runnerMinutes), queueMinutes: round(r.queueMinutes), catchRate: r.runs ? r.catches / r.runs : 0 }))
    .sort((a, b) => b.runnerMinutes - a.runnerMinutes || a.name.localeCompare(b.name));
}

/** #6482: a job cancelled with 0 steps never ran (runner image retired, no runner): never a catch, never silent. */
export const isCancelledNoSteps = (j) => j?.conclusion === "cancelled" && !(Array.isArray(j.steps) && j.steps.length);
export const DEFAULT_NOT_RUN = 3;

/** Per-run job lists -> [{name, count, annotation}] of jobs cancelled with 0 steps, annotation text of the latest one. */
export function cancelledNoSteps(runJobs) {
  const by = new Map();
  for (const jobs of runJobs) for (const j of jobs) if (isCancelledNoSteps(j)) {
    const r = by.get(j.name) ?? { name: j.name, count: 0, annotation: "" };
    r.count++; r.annotation ||= String(j.annotation ?? "");
    by.set(j.name, r);
  }
  return [...by.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Alert rows [{name, runs, annotation}] for a job that has not run: in each of its `n` most recent runs (runJobs is newest
 * first) it only ever ended cancelled/skipped, never success or failure.
 */
export function notRunAlerts(runJobs, { n = DEFAULT_NOT_RUN } = {}) {
  const seen = new Map();
  for (const jobs of runJobs) {
    const byName = new Map();
    for (const j of jobs) { const r = byName.get(j.name) ?? { ran: false, annotation: "" }; r.ran ||= j.conclusion === "success" || j.conclusion === "failure"; r.annotation ||= String(j.annotation ?? ""); byName.set(j.name, r); }
    for (const [name, r] of byName) { const l = seen.get(name) ?? []; l.push(r); seen.set(name, l); }
  }
  return [...seen].map(([name, l]) => ({ name, recent: l.slice(0, n) })).filter((x) => x.recent.length >= n && x.recent.every((r) => !r.ran))
    .map((x) => ({ name: x.name, runs: n, annotation: x.recent.map((r) => r.annotation).find(Boolean) ?? "" })).sort((a, b) => a.name.localeCompare(b.name));
}

/** Zero-catch jobs with enough runs to trust the zero. */
export const proposeCuts = (rows, { minRuns = DEFAULT_MIN_RUNS } = {}) => rows.filter((r) => r.catches === 0 && r.runs >= minRuns);

export function formatAudit({ rows, cuts, days, minRuns, truncated = false, runs = 0, cancelled = [], notRun = [] }) {
  const span = truncated ? `first ${runs} runs of the last ${days} days, truncated` : `last ${days} days`;
  const extra = [
    ...cancelled.map((c) => `CANCELLED 0 steps: ${c.name} x${c.count}${c.annotation ? ` (${c.annotation})` : " (no annotation)"}`),
    ...notRun.map((a) => `NOT RUN in the last ${a.runs} runs: ${a.name}${a.annotation ? ` (${a.annotation})` : ""}`),
  ];
  if (!rows.length) return [`ci audit: no completed job runs in the ${span}`, ...extra].join("\n");
  const lines = [`ci audit (${span}): job  runs  catches  catch-rate  runner-min  queue-min`];
  for (const r of rows) lines.push(`  ${r.name}  ${r.runs}  ${r.catches}  ${(r.catchRate * 100).toFixed(1)}%  ${r.runnerMinutes}  ${r.queueMinutes}${r.flaky ? `  (${r.flaky} flaky excluded)` : ""}`);
  lines.push(cuts.length ? `propose cut (0 catches over >= ${minRuns} runs): ${cuts.map((c) => `${c.name} (${c.runnerMinutes} runner-min)`).join(", ")}` : `no zero-catch jobs with >= ${minRuns} runs`);
  return [...lines, ...extra].join("\n");
}

/**
 * Fetches completed runs (paged, 100 per page, at most `maxPages` pages) and their jobs.
 * `truncated` is true when runs in the window were left unread (the page cap was hit with more runs reported).
 * @returns {runs, truncated, jobs: Job[][]}
 */
export async function collectJobs({ gh, repo, days, now, maxPages = 10 }) {
  const since = new Date(now - days * 86400000).toISOString();
  const runs = []; let truncated = false;
  for (let page = 1; ; page++) {
    const body = JSON.parse(String(await gh(["api", `repos/${repo}/actions/runs?per_page=100&page=${page}&status=completed&created=>=${since}`])) || "{}");
    const batch = body.workflow_runs ?? [];
    runs.push(...batch);
    if (batch.length < 100) break;
    if (page >= maxPages) { truncated = Number.isFinite(body.total_count) ? body.total_count > runs.length : true; break; }
  }
  const jobs = [];
  for (const r of runs) {
    try {
      const js = JSON.parse(String(await gh(["api", `repos/${repo}/actions/runs/${r.id}/jobs?per_page=100&filter=all`]))).jobs ?? [];
      for (const j of js) if (isCancelledNoSteps(j) && j.id != null) { // #6482: the annotation says why it never ran
        try { j.annotation = (JSON.parse(String(await gh(["api", `repos/${repo}/check-runs/${j.id}/annotations`]))) ?? []).map((a) => [a.title, a.message].filter(Boolean).join(": ")).filter(Boolean).join("; ").slice(0, 300); } catch { j.annotation = ""; }
      }
      jobs.push(js);
    } catch { /* run's jobs unreadable: skipped */ }
  }
  return { runs: runs.length, truncated, jobs };
}

/** `forgedock ci audit ...`; @returns the exit code. `deps`: {gh, out, now}. */
export async function ciAuditFromCli(argv, deps = {}) {
  const out = deps.out ?? ((l) => console.log(l)), now = deps.now ?? Date.now();
  const o = { days: DEFAULT_DAYS, minRuns: DEFAULT_MIN_RUNS, json: false, repo: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") o.json = true;
    else if (a === "--repo" || a === "--days" || a === "--min-runs") {
      const v = argv[++i];
      if (v == null || v.startsWith("--")) throw new Error(AUDIT_USAGE);
      if (a === "--repo") o.repo = v;
      else { const n = Number(v); if (!Number.isInteger(n) || n < 1) throw new Error(AUDIT_USAGE); if (a === "--days") o.days = n; else o.minRuns = n; }
    } else throw new Error(AUDIT_USAGE);
  }
  const repo = o.repo ?? JSON.parse(String(await deps.gh(["repo", "view", "--json", "nameWithOwner"]))).nameWithOwner;
  const { runs, truncated, jobs } = await collectJobs({ gh: deps.gh, repo, days: o.days, now });
  const rows = aggregateJobs(jobs), cuts = proposeCuts(rows, { minRuns: o.minRuns });
  const cancelled = cancelledNoSteps(jobs), notRun = notRunAlerts(jobs);
  out(o.json ? JSON.stringify({ repo, days: o.days, minRuns: o.minRuns, runs, truncated, jobs: rows, proposeCut: cuts.map((c) => c.name), cancelledNoSteps: cancelled, notRun }, null, 2) : formatAudit({ rows, cuts, days: o.days, minRuns: o.minRuns, truncated, runs, cancelled, notRun }));
  return 0;
}
