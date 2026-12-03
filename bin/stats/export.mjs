// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6416: `forgedock stats export --out DIR [--since DATE] [--anonymize]`: versioned JSONL tables (prs, issues, runs, releases)
 * rebuilt from GitHub alone. PRs and issues come from created-date windowed GraphQL search (a window over the 1,000-result
 * cap is split in half; never page-based REST listing or `gh ... list --limit`). Runs come from trusted FORGE:TELEMETRY
 * comments; ~/.forge/runs only fills runs GitHub has no record of. Rows are flagged, never dropped. Schema: docs/STATS-EXPORT.md.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseTelemetryComments, runsFromRecords, isValidRepo } from "./github-source.mjs";

export const EXPORT_SCHEMA_VERSION = 1;
export const EXPORT_TABLES = Object.freeze(["prs", "issues", "runs", "releases"]);
export const SEARCH_CAP = 1000;
const PAGE = 100;
const EPOCH = "2008-01-01T00:00:00Z";

export const EXPORT_HELP = `Export: forgedock stats export --out <dir> [--repo <owner/repo>] [--since <date>] [--anonymize]
  Writes prs.jsonl, issues.jsonl, runs.jsonl and releases.jsonl (schema_version ${EXPORT_SCHEMA_VERSION} on every row; see docs/STATS-EXPORT.md).
  PRs and issues: windowed GraphQL search by created date. Runs: FORGE:TELEMETRY comments on GitHub (local run logs only fill gaps).
  --anonymize replaces titles and bodies with a sha256 hash and drops logins.`;

const COMMENT_FIELDS = "pageInfo { hasNextPage endCursor } nodes { body authorAssociation author { login __typename } }";
const NODE_FIELDS = `id number createdAt closedAt title body author { login }
  comments(first: ${PAGE}) { ${COMMENT_FIELDS} }`;
const SEARCH_QUERY = `query($q: String!, $first: Int!, $after: String) { search(query: $q, type: ISSUE, first: $first, after: $after) {
  issueCount pageInfo { hasNextPage endCursor }
  nodes { __typename
    ... on PullRequest { ${NODE_FIELDS} mergedAt state baseRefName headRefName additions deletions changedFiles
      closingIssuesReferences(first: 20) { nodes { number } } }
    ... on Issue { ${NODE_FIELDS} state stateReason labels(first: 50) { nodes { name } } }
  } } }`;
const COMMENTS_QUERY = `query($id: ID!, $after: String) { node(id: $id) { ... on Issue { comments(first: ${PAGE}, after: $after) { ${COMMENT_FIELDS} } }
  ... on PullRequest { comments(first: ${PAGE}, after: $after) { ${COMMENT_FIELDS} } } } }`;
const RELEASES_QUERY = `query($owner: String!, $name: String!, $after: String) { repository(owner: $owner, name: $name) {
  releases(first: ${PAGE}, after: $after, orderBy: { field: CREATED_AT, direction: ASC }) { pageInfo { hasNextPage endCursor }
    nodes { tagName name createdAt publishedAt isPrerelease } } } }`;

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
const sha = (s) => `sha256:${createHash("sha256").update(String(s ?? "")).digest("hex")}`;
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

async function gql(gh, query, vars) {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [k, v] of Object.entries(vars)) if (v != null) args.push(typeof v === "number" ? "-F" : "-f", `${k}=${v}`);
  const out = JSON.parse(String((await gh(args)) ?? "").trim() || "{}");
  if (Array.isArray(out.errors) && out.errors.length && !out.data) throw new Error(`GraphQL: ${out.errors.map((e) => e?.message).join("; ")}`);
  return out.data ?? {};
}

/** Every node of one created-date window `[fromMs, toMs]` (whole seconds): split in half while the search reports over the cap. */
async function crawlWindow(gh, base, fromMs, toMs, out, stats) {
  const q = `${base} created:${iso(fromMs)}..${iso(toMs)}`;
  const first = (await gql(gh, SEARCH_QUERY, { q, first: PAGE })).search ?? {};
  stats.queries++;
  if ((first.issueCount ?? 0) > SEARCH_CAP) {
    if (toMs - fromMs >= 2000) {
      const mid = Math.floor((fromMs + toMs) / 2000) * 1000;
      await crawlWindow(gh, base, fromMs, mid, out, stats);
      await crawlWindow(gh, base, mid + 1000, toMs, out, stats);
      return;
    }
    stats.capped.push(q); // one second holding over 1000 items: cannot split further, reported not hidden
  }
  let page = first;
  for (;;) {
    out.push(...(page.nodes ?? []).filter(Boolean));
    if (!page.pageInfo?.hasNextPage || !page.pageInfo.endCursor) return;
    page = (await gql(gh, SEARCH_QUERY, { q, first: PAGE, after: page.pageInfo.endCursor })).search ?? {};
    stats.queries++;
  }
}

/** All comments of a node: the first page came with the search, the rest by cursor on that node. */
async function commentsOf(gh, node) {
  const all = [...(node.comments?.nodes ?? [])];
  let pi = node.comments?.pageInfo;
  while (pi?.hasNextPage && pi.endCursor) {
    const c = (await gql(gh, COMMENTS_QUERY, { id: node.id, after: pi.endCursor })).node?.comments;
    all.push(...(c?.nodes ?? []));
    pi = c?.pageInfo;
  }
  return all.filter(Boolean).map((c) => ({ body: c.body ?? "", author_association: c.authorAssociation, user: { login: c.author?.login ?? "", type: c.author?.__typename ?? "User" } }));
}

export async function crawlReleases(gh, repo) {
  const [owner, name] = repo.split("/");
  const rel = [];
  let after = null;
  for (;;) {
    const r = (await gql(gh, RELEASES_QUERY, { owner, name, after })).repository?.releases;
    rel.push(...(r?.nodes ?? []).filter(Boolean));
    if (!r?.pageInfo?.hasNextPage || !r.pageInfo.endCursor) return rel;
    after = r.pageInfo.endCursor;
  }
}

const ORIGIN_RE = /<!--\s*FORGE:ORIGIN\s+(\{.*?\})\s*-->/s;
const originOf = (body) => { try { const m = ORIGIN_RE.exec(body ?? ""); return m ? JSON.parse(m[1]) : null; } catch { return null; } };
const withSchema = (row) => ({ schema_version: EXPORT_SCHEMA_VERSION, ...row });

function runRow(repo, r) {
  const phases = {};
  let usd = null, out = 0, cr = 0;
  for (const [id, p] of Object.entries(r.phases ?? {})) {
    phases[id] = { attempts: p.attempts ?? null, ms: p.ms ?? null, usd: p.usd ?? null };
    if (Number.isFinite(p.usd)) usd = (usd ?? 0) + p.usd;
    out += p.out ?? 0; cr += p.cr ?? 0;
  }
  const flags = [];
  if (!r.version) flags.push("version_missing");
  if (r.source === "local") flags.push("local_only");
  if (r.finished === false) flags.push("unfinished");
  if (r.source === "github" && !r.usageEvents) flags.push("no_usage");
  return withSchema({
    repo: r.repo ?? repo, issue: r.issue ?? null, run: r.run ?? null, source: r.source ?? "github",
    version: r.version ?? null, version_missing: !r.version, flags,
    outcome: r.reason ?? null, code: r.code ?? null, needs_human: r.reason == null ? null : r.reason === "needs-human",
    tokens: { output: out, cache_read: cr }, cost_usd: usd == null ? null : Math.round(usd * 1e6) / 1e6, phases,
    start: r.startTs ?? null, end: r.endTs ?? null, wall_ms: r.wallMs ?? null,
  });
}

/**
 * Build the four tables. `gh` is the injectable runner; `localRuns` is the optional ~/.forge/runs summary list.
 * Returns { tables: {prs, issues, runs, releases}, stats: { queries, capped } }.
 */
export async function buildExport({ repo, gh, since = null, anonymize = false, localRuns = [], now = Date.now(), env = process.env, onProgress = () => {} }) {
  if (!isValidRepo(repo)) throw new Error(`invalid repo: ${repo}`);
  const fromMs = since != null ? Math.floor(Date.parse(since) / 1000) * 1000 : Date.parse(EPOCH);
  if (Number.isNaN(fromMs)) throw new Error(`invalid --since date: ${since}`);
  const stats = { queries: 0, capped: [] };
  const toMs = Math.floor(now / 1000) * 1000;
  const prNodes = [], issueNodes = [];
  onProgress("prs");
  await crawlWindow(gh, `repo:${repo} is:pr`, fromMs, toMs, prNodes, stats);
  onProgress("issues");
  await crawlWindow(gh, `repo:${repo} is:issue`, fromMs, toMs, issueNodes, stats);
  const records = [];
  for (const n of [...issueNodes, ...prNodes]) {
    const cs = await commentsOf(gh, n);
    const recs = parseTelemetryComments(cs, env);
    records.push(...recs.map((r) => ({ ...r, repo: r.repo ?? repo, issue: r.issue ?? n.number })));
  }
  const ghRuns = runsFromRecords(records);
  const have = new Set(ghRuns.map((r) => `${r.repo ?? repo}#${r.issue}`));
  const fill = localRuns.filter((r) => r.issue != null && (r.repo == null || r.repo === repo) && !have.has(`${repo}#${r.issue}`));
  const runByIssue = new Map();
  const runs = [...ghRuns, ...fill].map((r) => runRow(repo, r));
  for (const r of runs) if (r.issue != null && r.run != null) runByIssue.set(r.issue, r.run);
  onProgress("releases");
  const sinceIso = since != null ? iso(fromMs) : null;
  const releases = (await crawlReleases(gh, repo)).map((r) => withSchema({ repo, tag: r.tagName, version: String(r.tagName ?? "").replace(/^v/, ""), tag_time: r.publishedAt ?? r.createdAt ?? null, prerelease: Boolean(r.isPrerelease), ...(anonymize ? { name: r.name ? sha(r.name) : null } : { name: r.name ?? null }) }))
    .filter((r) => sinceIso == null || (r.tag_time ?? "") >= sinceIso);
  const text = (s) => (anonymize ? { title_hash: sha(s) } : { title: s ?? "" });
  const body = (s) => (anonymize ? { body_hash: sha(s) } : { body: s ?? "" });
  const prs = prNodes.map((n) => withSchema({
    repo, number: n.number, created: n.createdAt, merged: n.mergedAt ?? null, closed: n.closedAt ?? null, state: n.state, base: n.baseRefName, head: n.headRefName,
    size: { additions: n.additions ?? null, deletions: n.deletions ?? null, files: n.changedFiles ?? null },
    linked_issues: (n.closingIssuesReferences?.nodes ?? []).map((i) => i?.number).filter(Number.isSafeInteger).sort((a, b) => a - b),
    run: (n.closingIssuesReferences?.nodes ?? []).map((i) => runByIssue.get(i?.number)).find((x) => x != null) ?? null,
    ...text(n.title), ...body(n.body), ...(anonymize ? {} : { author: n.author?.login ?? null }),
  }));
  const issues = issueNodes.map((n) => withSchema({
    repo, number: n.number, created: n.createdAt, closed: n.closedAt ?? null, state: n.state, state_reason: n.stateReason ?? null,
    labels: (n.labels?.nodes ?? []).map((l) => l?.name).filter(Boolean).sort(),
    origin: originOf(n.body), run: runByIssue.get(n.number) ?? null,
    ...text(n.title), ...body(n.body), ...(anonymize ? {} : { author: n.author?.login ?? null }),
  }));
  const num = (a, b) => (a.number ?? 0) - (b.number ?? 0);
  return {
    tables: {
      prs: prs.sort(num), issues: issues.sort(num), releases: releases.sort((a, b) => cmp(a.tag_time ?? "", b.tag_time ?? "") || cmp(a.tag, b.tag)),
      runs: runs.sort((a, b) => (a.issue ?? 0) - (b.issue ?? 0) || cmp(a.run ?? "", b.run ?? "")),
    },
    stats,
  };
}

/** One `<table>.jsonl` per table under `dir`; same input, same bytes. */
export function writeExport(dir, tables) {
  mkdirSync(dir, { recursive: true });
  for (const t of EXPORT_TABLES) writeFileSync(join(dir, `${t}.jsonl`), (tables[t] ?? []).map((r) => `${JSON.stringify(r)}\n`).join(""));
}
