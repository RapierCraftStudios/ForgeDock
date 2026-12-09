// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `forgedock stats escapes [--days 14] [--repo R] [--json]` (#6203): the escape linker. For lane PRs merged in the window, find
 * later fix or revert PRs and bug issues that cite the lane PR number or its issue (within WINDOW_DAYS of the merge), plus
 * reopen events on the lane's issue. Deterministic, gh reads only, no model. A citation count is a lower bound on the true
 * escape rate. Results merge into ~/.forge/stats-cache/escapes-<owner>__<repo>.json, which the weekly scorecard reads.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { defaultGh, isValidRepo, parsePages } from "./github-source.mjs";
import { resolveRepo } from "./index.mjs";
import { blameEscapes, renderBlame } from "./escapes-blame.mjs";
import { forgeHome } from "./weekly.mjs";

export const WINDOW_DAYS = 14;
const DAY = 86400000;
const labelsOf = (x) => (x.labels ?? []).map((l) => String(l?.name ?? l).toLowerCase());
const cites = (text, n) => new RegExp(`(^|[^\\w/])#${n}(?!\\d)`).test(String(text ?? ""));

/** The lane's issue number: from the lane branch, else a `Closes #N` in the body. */
export function laneIssueOf(pr) {
  const b = /^feat\/issue-(\d+)(-|$)/.exec(pr.headRefName ?? "")?.[1];
  if (b) return Number(b);
  const c = /\b(?:closes|fixes|resolves)\s+#(\d+)/i.exec(pr.body ?? "")?.[1];
  return c ? Number(c) : null;
}
export const isFixPr = (p) => /^(revert|fix|hotfix)\b/i.test(p.title ?? "") || /^(fix|revert|hotfix)\//i.test(p.headRefName ?? "");
export const isBugIssue = (i) => labelsOf(i).some((l) => /^(bug|regression|revert|type:bug)$/.test(l) || l.includes("regression"));
/** #6415: a bug that was never built (defect:gap) is not a bug-introducing escape; it is reported separately. */
export const isGapIssue = (i) => labelsOf(i).includes("defect:gap");
const CAUSAL = /regress|introduc|broke|breaks|caused|revert|follow.?up|fallout|missed|incomplete|hotfix|left behind|undid/i;
/** A citation of #n that blames it: the number sits within 100 chars of a causal word (a bare mention in a tracker does not count). */
export const blames = (text, n) => {
  const t = String(text ?? ""), re = new RegExp(`(^|[^\\w/])#${n}(?!\\d)`, "g");
  for (let m; (m = re.exec(t));) if (CAUSAL.test(t.slice(Math.max(0, m.index - 100), m.index + 100))) return true;
  return false;
};

/** Pure link step: lane PRs, candidate PRs and issues, reopen counts -> per-PR escape records. */
export function linkEscapes({ lanePrs, candPrs, candIssues, reopens = new Map(), windowDays = WINDOW_DAYS, failed = new Set() }) {
  return lanePrs.map((p) => {
    const issue = laneIssueOf(p), t0 = Date.parse(p.mergedAt), t1 = t0 + windowDays * DAY, links = [];
    const hit = (x, kind) => {
      if (x.number === p.number || x.number === issue) return;
      const created = Date.parse(x.createdAt);
      if (!(created > t0 && created <= t1)) return;
      // fix/revert PRs may cite the lane PR directly; every other citation (the lane's issue, or a bug issue) must blame it
      const direct = kind !== "bug_issue" && (cites(x.title, p.number) || cites(x.body, p.number));
      const blamed = blames(x.title, p.number) || blames(x.body, p.number) || (issue && (blames(x.title, issue) || blames(x.body, issue)));
      if (direct || blamed) links.push({ kind, number: x.number });
    };
    for (const x of candPrs) if (isFixPr(x)) hit(x, /^revert/i.test(x.title ?? "") ? "revert_pr" : "fix_pr");
    const gapLinks = [];
    for (const x of candIssues) if (isBugIssue(x)) { if (isGapIssue(x)) { const n = links.length; hit(x, "bug_issue"); if (links.length > n) { links.pop(); gapLinks.push(x.number); } } else hit(x, "bug_issue"); }
    const reopened = issue ? (reopens.get(issue) ?? 0) : 0;
    return { pr: p.number, issue, mergedAt: p.mergedAt, links, gaps: gapLinks, reopened, escaped: links.length > 0 || reopened > 0, ...(issue && failed.has(issue) ? { unchecked: true } : {}) };
  });
}

const readdirSyncSafe = (d) => { try { return readdirSync(d); } catch { return []; } };
const cachePath = (home, repo) => join(home, "stats-cache", `escapes-${String(repo).replace("/", "__")}.json`);
/** Map "PR number" -> escaped boolean for the weekly scorecard; null without a cache. */
export function readEscapeCache({ home = forgeHome(), repo = null } = {}) {
  const repos = repo ? [repo] : [];
  const m = new Map();
  for (const r of repos.length ? repos : []) { try { for (const [pr, v] of Object.entries(JSON.parse(readFileSync(cachePath(home, r), "utf8")).prs ?? {})) m.set(Number(pr), Boolean(v.escaped)); } catch { /* none */ } }
  if (!repo) { // no repo given: every cached repo
    try { for (const f of readdirSyncSafe(join(home, "stats-cache"))) if (f.startsWith("escapes-")) for (const [pr, v] of Object.entries(JSON.parse(readFileSync(join(home, "stats-cache", f), "utf8")).prs ?? {})) m.set(Number(pr), Boolean(v.escaped)); } catch { /* none */ }
  }
  return m.size ? m : null;
}

/** #6778: the cached per-PR records (full records, matured only), PR number -> record; empty without a cache. */
export function readEscapeRecords({ home = forgeHome(), repo } = {}) {
  const m = new Map();
  try { for (const [pr, v] of Object.entries(JSON.parse(readFileSync(cachePath(home, repo), "utf8")).prs ?? {})) if (v && Array.isArray(v.links)) m.set(Number(pr), v); } catch { /* none */ }
  return m;
}
/** #6778: lane PR cap of one gather; a result this long may have dropped older PRs. */
export const PR_LIST_LIMIT = 1000;

/**
 * `cached` (#6778): PR number -> a record from an earlier gather. A cached record that was gathered after its PR's escape window closed (`checkedAt`) is final, so it is reused and its events are not re-read. Returns `unchecked` {prs, truncated}: lane PRs whose
 * reopen events could not be read (their record has `unchecked: true`), and whether the merged-PR list hit PR_LIST_LIMIT.
 */
export function writeEscapeRecords({ home = forgeHome(), repo, records }) {
  const file = cachePath(home, repo);
  let prs = {}; try { prs = JSON.parse(readFileSync(file, "utf8")).prs ?? {}; } catch { /* new cache */ }
  for (const r of records) if (!r.unchecked) prs[r.pr] = r;
  if (!existsSync(dirname(file))) mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ repo, updated: new Date().toISOString(), prs }));
}

export async function gatherEscapes({ repo, days = WINDOW_DAYS, gh = defaultGh, now = Date.now(), windowDays = WINDOW_DAYS, git = null, minBlamedLines, cached = null } = {}) {
  const day = (ms) => new Date(ms).toISOString().slice(0, 10);
  const from = day(now - days * DAY), upto = day(now - 0);
  const j = async (args) => JSON.parse(await gh(args) || "[]");
  const merged = await j(["pr", "list", "-R", repo, "--state", "merged", "--search", `merged:>=${from}`, "--limit", String(PR_LIST_LIMIT), "--json", "number,title,body,headRefName,mergedAt,mergeCommit,additions,deletions,closingIssuesReferences"]);
  const allLane = merged.filter((p) => laneIssueOf(p) != null && /^feat\/issue-\d+/.test(p.headRefName ?? ""));
  const final = (p) => { const c = cached?.get(p.number); return c && !c.unchecked && (c.windowDays ?? WINDOW_DAYS) === windowDays && Date.parse(c.checkedAt) >= Date.parse(p.mergedAt) + windowDays * DAY; }; // checked after the window closed, with the same link window (a record gathered with another windowDays has other links)
  const lanePrs = allLane.filter((p) => !final(p)), reused = allLane.filter(final).map((p) => cached.get(p.number));
  const candFrom = from;
  const candPrs = await j(["pr", "list", "-R", repo, "--state", "all", "--search", `created:>=${candFrom}`, "--limit", "1000", "--json", "number,title,body,headRefName,createdAt"]);
  const candIssues = await j(["issue", "list", "-R", repo, "--state", "all", "--search", `created:>=${candFrom}`, "--limit", "1000", "--json", "number,title,body,labels,createdAt"]);
  const reopens = new Map(), failed = new Set(), issues = [...new Set(lanePrs.map(laneIssueOf))];
  let i = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (;;) {
      const n = issues[i++]; if (n === undefined) return;
      const pr = lanePrs.find((p) => laneIssueOf(p) === n), t0 = Date.parse(pr.mergedAt);
      try {
        const ev = parsePages(await gh(["api", `repos/${repo}/issues/${n}/events`, "--paginate"])).filter((e) => e.event === "reopened").map((e) => e.created_at);
        reopens.set(n, ev.filter((t) => Date.parse(t) > t0 && Date.parse(t) <= t0 + windowDays * DAY).length);
      } catch { failed.add(n); } // #6778: counted as not checked, never folded into "no reopen" 
    }
  }));
  let blame = null; // #6408: needs a local clone; null renders as n/a and leaves the citation fields untouched
  if (git) {
    const bugIssues = await j(["issue", "list", "-R", repo, "--state", "all", "--search", `created:>=${day(now - (days + 90) * DAY)}`, "--limit", "1000", "--json", "number,title,labels,state,stateReason,createdAt"]);
    blame = blameEscapes({ prs: merged, issues: bugIssues, git, now, minBlamedLines, isBug: isBugIssue, isGap: isGapIssue });
  }
  const records = [...reused, ...linkEscapes({ lanePrs, candPrs, candIssues, reopens, windowDays, failed }).map((r) => ({ ...r, checkedAt: new Date(now).toISOString(), windowDays }))];
  return { upto, blame, records, unchecked: { prs: records.filter((r) => r.unchecked).length, truncated: merged.length >= PR_LIST_LIMIT } };
}

export function summarise(all) {
  const records = all.filter((r) => !r.unchecked || r.escaped); // #6784: an unchecked PR with no known escape is unknown, not "no escape": it leaves the denominator; a known escape stays
  const done = records.filter((r) => Date.parse(r.mergedAt) <= Date.now() - WINDOW_DAYS * DAY), esc = (rs) => rs.filter((r) => r.escaped).length;
  return { lane_prs: records.length, escaped: esc(records), escape_pct: records.length ? esc(records) / records.length : null,
    matured_prs: done.length, matured_escaped: esc(done), matured_escape_pct: done.length ? esc(done) / done.length : null,
    by_kind: records.flatMap((r) => r.links.map((l) => l.kind)).reduce((a, k) => ({ ...a, [k]: (a[k] ?? 0) + 1 }), {}), reopened: records.filter((r) => r.reopened > 0).length, gaps_excluded: records.reduce((n, r) => n + (r.gaps?.length ?? 0), 0), unchecked: all.filter((r) => r.unchecked).length };
}

export function renderEscapes(records, repo, days, blame, unchecked = null) {
  const s = summarise(records), p = (v) => (v == null ? "n/a" : `${(v * 100).toFixed(1)}%`);
  const lines = [`Escapes for ${repo}: lane PRs merged in the last ${days}d, linked to fix/revert PRs and bug issues citing the PR or its issue within ${WINDOW_DAYS}d, plus reopens.`,
    `lane PRs ${s.lane_prs}  escaped ${s.escaped}  escape ${p(s.escape_pct)}  (matured ${WINDOW_DAYS}d+: ${s.matured_escaped}/${s.matured_prs} = ${p(s.matured_escape_pct)})  reopened ${s.reopened}`,
    `links by kind: ${Object.entries(s.by_kind).map(([k, n]) => `${k} ${n}`).join(", ") || "none"}. Citation-based, so a lower bound.`];
  if (s.unchecked) lines.push(`not checked: ${s.unchecked} lane PR(s) (reopen events unreadable); their escape state is unknown, not "no escape"`);
  if (unchecked?.truncated) lines.push(`not checked: the merged-PR list reached ${PR_LIST_LIMIT}; older lane PRs in the window were not read (shorten --days)`);
  lines.push(`defect:gap excluded from attribution: ${s.gaps_excluded}`);
  for (const r of records.filter((x) => x.escaped)) lines.push(`  PR #${r.pr} (issue ${r.issue ?? "?"}): ${r.links.map((l) => `${l.kind} #${l.number}`).join(", ")}${r.reopened ? ` reopened x${r.reopened}` : ""}`);
  return `${lines.join("\n")}\n${blame === undefined ? "" : renderBlame(blame)}`;
}

export async function runEscapes(argv, deps = {}) {
  const val = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };
  const days = Number(val("--days") ?? WINDOW_DAYS), repo = resolveRepo(val("--repo"));
  if (!isValidRepo(repo) || !(days > 0)) { process.stderr.write("forgedock stats escapes [--days N] [--repo owner/repo] [--json]\n"); return 2; }
  const git = deps.git !== undefined ? deps.git : deps.blameProbes && resolveRepo(null)?.toLowerCase() === repo.toLowerCase() ? deps.blameProbes(process.cwd()) : null;
  const { records, blame, unchecked } = await gatherEscapes({ repo, days, gh: deps.gh ?? defaultGh, now: deps.now?.() ?? Date.now(), git, minBlamedLines: deps.escapesConfig?.minBlamedLines });
  if (!deps.noCache) { // merge into the cache: a re-run replaces the PRs it covers (the linker is deterministic) and keeps older ones
    writeEscapeRecords({ home: deps.home ?? forgeHome(), repo, records }); // an unread PR is not cached: it is retried next time
  }
  (deps.out ?? ((s) => process.stdout.write(s)))(argv.includes("--json") ? `${JSON.stringify({ repo, days, ...summarise(records), unchecked_list_truncated: unchecked.truncated, blame, records }, null, 2)}\n` : renderEscapes(records, repo, days, blame, unchecked));
  return 0;
}
