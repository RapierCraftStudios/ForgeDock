// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `forgedock audit [--repo owner/name] [--since DATE] [--until DATE] [--json] [--out FILE] [--window-days N]
 *                  [--agent-authors a,b] [--reviewers a,b]`
 *
 * Read-only audit of any GitHub repository's history: does the agent pipeline manufacture its own work? Reports the
 * self-generation ratio m with a 95% interval and regime (subcritical / near-critical / supercritical), the work multiplier
 * W = 1/(1-m), where new issues come from, the AI-review footprint, and lower-bound escape signals, overall and per month.
 * Works without ForgeDock installed in the target repo. Only GitHub reads; nothing is written to GitHub.
 */
import { accessSync, constants, existsSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { defaultGh, isValidRepo } from "../stats/github-source.mjs";
import { resolveRepo } from "../stats/index.mjs";
import { collect } from "./collect.mjs";
import { auditReport } from "./metrics.mjs";
import { makeRegistry } from "./registry.mjs";

const HELP = `Usage: forgedock audit [--repo owner/name] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--json] [--out FILE]
                       [--window-days N] [--agent-authors a,b] [--reviewers a,b]

Read-only audit of a repository's GitHub history. Does the agent pipeline manufacture its own work?

  m          issues filed by review or by agents about the system's own output, per merged PR (m_eff: only completed ones)
  regime     subcritical (95% upper < 1) / near-critical / supercritical (95% lower > 1)
  W          1/(1-m): expected merged changes per intended change under a branching model
  origin     new issues split into requested / self-filed / production signal
  AI review  share of merged PRs reviewed by an AI reviewer, and how often review led to further commits
  escapes    reverts and bug issues citing a recently merged PR as the cause (lower bounds)

  --repo         default: forge.yaml project, else the git origin remote
  --since        default: 180 days before --until      --until   default: now
  --window-days  escape citation window (default 30)
  --agent-authors / --reviewers   extra logins to count as coding agents / AI reviewers
  --json         machine-readable report         --out FILE   also write the JSON report to FILE`;

export function parseArgs(argv) {
  const o = { repo: null, since: null, until: null, json: false, out: null, windowDays: 30, agentAuthors: [], reviewers: [], help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => { const v = argv[++i]; if (v == null || v.startsWith("--")) throw new Error(`${a} needs a value`); return v; };
    if (a === "--help" || a === "-h") o.help = true;
    else if (a === "--json") o.json = true;
    else if (a === "--repo") o.repo = next();
    else if (a === "--since") o.since = next();
    else if (a === "--until") o.until = next();
    else if (a === "--out") o.out = next();
    else if (a === "--window-days") { o.windowDays = Number(next()); if (!(o.windowDays > 0)) throw new Error("--window-days must be a positive number"); }
    else if (a === "--agent-authors") o.agentAuthors = next().split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--reviewers") o.reviewers = next().split(",").map((s) => s.trim()).filter(Boolean);
    else throw new Error(`unknown argument: ${a}`);
  }
  for (const k of ["since", "until"]) if (o[k] && !Number.isFinite(Date.parse(o[k]))) throw new Error(`--${k} is not a date: ${o[k]}`);
  return o;
}

const pct = (x) => (x == null ? "n/a" : `${(100 * x).toFixed(1)}%`);
const num = (x, d = 2) => (x == null ? "n/a" : x === Infinity ? "∞" : x.toFixed(d));
const wOf = (v, unbounded) => (unbounded ? "∞" : num(v));

export function renderText(r) {
  const o = r.overall, L = [];
  L.push(`forgedock audit — ${r.repo}  (${r.since.slice(0, 10)} → ${r.until.slice(0, 10)})`, "");
  L.push(`Merged PRs ${o.merged_prs} (agent-authored where detectable: ${o.agent_prs})   New issues ${o.issues}`);
  L.push(`Origin of new issues: requested ${o.origin.requested} · self-filed ${o.origin.self} · production ${o.origin.production}`, "");
  L.push(`Self-generation ratio  m = ${num(o.m, 3)}  [95% ${num(o.m_ci95[0], 3)}–${num(o.m_ci95[1], 3)}]   W = ${wOf(o.W, o.W_unbounded)}`);
  L.push(`Effective (completed)  m_eff = ${num(o.m_eff, 3)}  [95% ${num(o.m_eff_ci95[0], 3)}–${num(o.m_eff_ci95[1], 3)}]   W = ${wOf(o.W_eff, o.W_eff_unbounded)}   regime: ${o.regime.toUpperCase()}`, "");
  L.push(`AI review: ${o.ai_reviewed_prs} merged PRs reviewed (${pct(o.ai_review_share)}); review followed by more commits in ${pct(o.in_pr_response_share)}`);
  L.push(`Escape signals (lower bounds): reverts ${o.reverts} (${num(o.reverts_per_100)}/100 PRs) · bug issues citing a PR merged ≤${r.window_days}d earlier ${o.cited_escapes} (${num(o.cited_escapes_per_100)}/100 PRs)`, "");
  L.push("month     merged  issues  self  m      m_eff  W      AI-rev  reverts");
  for (const m of r.months) L.push(`${m.month}  ${String(m.merged_prs).padStart(6)}  ${String(m.issues).padStart(6)}  ${String(m.origin.self).padStart(4)}  ${num(m.m, 3).padEnd(5)}  ${num(m.m_eff, 3).padEnd(5)}  ${wOf(m.W_eff, m.W_eff_unbounded).padEnd(5)}  ${pct(m.ai_review_share).padStart(6)}  ${m.reverts}`);
  const t = r.truncation ?? {};
  const capped = (t.capped_windows ?? []).reduce((s, c) => s + (c.total - c.kept), 0);
  if (capped || t.prs_reviews_truncated || t.prs_commits_truncated) {
    L.push("", `⚠ Truncated by GitHub limits: ${capped} search results dropped in ${(t.capped_windows ?? []).length} window(s); ${t.prs_reviews_truncated ?? 0} PR(s) with >30 reviews and ${t.prs_commits_truncated ?? 0} with >40 commits only partly read. Figures above are lower bounds where affected.`);
  }
  L.push("", ...r.notes.map((n) => `· ${n}`));
  return L.join("\n");
}

/** Throws unless `path` can be written: the file itself when it exists, else its directory. Never creates or truncates. */
export function checkWritable(path) {
  const p = resolve(path);
  if (existsSync(p)) accessSync(p, constants.W_OK);
  else accessSync(dirname(p), constants.W_OK);
}

export async function runAudit(argv, deps = {}) {
  let o;
  try { o = parseArgs(argv); } catch (err) { process.stderr.write(`forgedock audit: ${err.message}\n${HELP}\n`); return 2; }
  if (o.help) { process.stdout.write(`${HELP}\n`); return 0; }
  const repo = o.repo ?? (deps.resolveRepo ?? resolveRepo)(null);
  if (!isValidRepo(repo)) { process.stderr.write(`forgedock audit: no valid repository (pass --repo owner/name)\n`); return 2; }
  const now = deps.now ? deps.now() : Date.now();
  const until = new Date(o.until ? Date.parse(o.until) : now).toISOString();
  const since = new Date(o.since ? Date.parse(o.since) : Date.parse(until) - 180 * 86400000).toISOString();
  if (!(Date.parse(since) < Date.parse(until))) { process.stderr.write("forgedock audit: --since must be before --until\n"); return 2; }
  const log = deps.log ?? ((t) => process.stderr.write(`${t}\n`));
  const fsw = deps.writeFile ?? writeFileSync;
  // Fail before the crawl, not after it: an unwritable --out path must not cost a full GitHub crawl (review note SYN-1).
  // Probe without writing: an existing report must survive a crawl that later fails (review note SEC-1/SPEC-1 on #6440).
  if (o.out) {
    try { (deps.checkWritable ?? checkWritable)(o.out); } catch (err) { process.stderr.write(`forgedock audit: cannot write --out ${o.out}: ${err.message}\n`); return 2; }
  }
  let data;
  try {
    data = await collect({ gh: deps.gh ?? defaultGh, repo, since, until,
      onProgress: (p) => log(`forgedock audit: ${p.kind} ${p.window[0].slice(0, 10)}..${p.window[1].slice(0, 10)} +${p.count} (total ${p.total})`) });
  } catch (err) { process.stderr.write(`forgedock audit: GitHub read failed: ${err.message}\n`); return 1; }
  const report = auditReport({ repo, since, until, ...data, registry: makeRegistry(o), windowDays: o.windowDays });
  let outFailed = false;
  if (o.out) {
    try { fsw(o.out, JSON.stringify(report, null, 2)); } catch (err) { outFailed = true; process.stderr.write(`forgedock audit: writing --out ${o.out} failed: ${err.message}; the report is printed below\n`); }
  }
  (deps.write ?? ((t) => process.stdout.write(t)))(`${o.json ? JSON.stringify(report, null, 2) : renderText(report)}\n`);
  return outFailed ? 1 : 0;
}
