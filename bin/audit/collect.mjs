// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Read-only crawl for `forgedock audit`: merged PRs (by merge date) and issues (by creation date) of one repo, through GitHub's
 * GraphQL search. Search returns at most 1,000 results per query, so the window is split in half until each piece is under
 * the cap; page-based REST listing is never used (it caps out on large repos, forge#5363). `gh` is injected for tests.
 */
const PR_FIELDS = `... on PullRequest { number title body mergedAt headRefName author { login }
  reviews(first: 30) { totalCount nodes { author { login } submittedAt } }
  commits(last: 40) { totalCount nodes { commit { committedDate } } } }`;
const ISSUE_FIELDS = `... on Issue { number title body createdAt closedAt stateReason author { login }
  labels(first: 30) { nodes { name } } }`;
const CAP = 1000, MIN_SPAN_MS = 60 * 60 * 1000;

const query = (fields, first) => `query($q: String!, $after: String) { search(query: $q, type: ISSUE, first: ${first}, after: $after) {
  issueCount pageInfo { hasNextPage endCursor } nodes { ${fields} } } }`;

async function gql(gh, q, vars) {
  const args = ["api", "graphql", "-f", `query=${q}`];
  for (const [k, v] of Object.entries(vars)) if (v != null) args.push("-f", `${k}=${v}`);
  const out = JSON.parse(await gh(args));
  if (out.errors?.length) throw new Error(`GraphQL: ${out.errors.map((e) => e.message).join("; ")}`);
  return out.data.search;
}

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** All nodes for `base` (a search qualifier string) whose `field` date lies in [from, to); splits windows over the cap. */
export async function crawlWindowed({ gh, base, field, from, to, fields, first = 50, onProgress = () => {}, onCapped = () => {} }) {
  const out = [], stack = [[from, to]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const q = query(fields, first), sq = `${base} ${field}:${iso(a)}..${iso(b - 1000)}`;
    let page = await gql(gh, q, { q: sq });
    if (page.issueCount > CAP && b - a > MIN_SPAN_MS) { const mid = a + Math.floor((b - a) / 2); stack.push([mid, b], [a, mid]); continue; }
    // A window already at the split floor that still exceeds the cap is truncated by GitHub: report it, never hide it.
    if (page.issueCount > CAP) onCapped({ window: [iso(a), iso(b)], total: page.issueCount, kept: CAP });
    const got = [...page.nodes];
    while (page.pageInfo.hasNextPage) { page = await gql(gh, q, { q: sq, after: page.pageInfo.endCursor }); got.push(...page.nodes); }
    out.push(...got.filter(Boolean));
    onProgress({ window: [iso(a), iso(b)], count: got.length, total: out.length });
  }
  return [...new Map(out.map((n) => [n.number, n])).values()];
}

const flat = {
  pr: (n) => ({ number: n.number, title: n.title, body: n.body, mergedAt: n.mergedAt, headRefName: n.headRefName, author: n.author?.login ?? null,
    reviews: (n.reviews?.nodes ?? []).map((r) => ({ author: r.author?.login ?? null, submittedAt: r.submittedAt })),
    commitDates: (n.commits?.nodes ?? []).map((c) => c.commit?.committedDate).filter(Boolean),
    reviewsTruncated: (n.reviews?.totalCount ?? 0) > (n.reviews?.nodes?.length ?? 0),
    commitsTruncated: (n.commits?.totalCount ?? 0) > (n.commits?.nodes?.length ?? 0) }),
  issue: (n) => ({ number: n.number, title: n.title, body: n.body, createdAt: n.createdAt, closedAt: n.closedAt, stateReason: n.stateReason,
    author: n.author?.login ?? null, labels: (n.labels?.nodes ?? []).map((l) => l.name) }),
};

/** { prs, issues, truncation } for repo between since and until (ISO dates). */
export async function collect({ gh, repo, since, until, onProgress = () => {} }) {
  const from = Date.parse(since), to = Date.parse(until), cappedWindows = [];
  const onCapped = (c) => cappedWindows.push(c);
  const prs = await crawlWindowed({ gh, base: `repo:${repo} is:pr is:merged`, field: "merged", from, to, fields: PR_FIELDS, first: 25,
    onProgress: (p) => onProgress({ kind: "prs", ...p }), onCapped: (c) => onCapped({ kind: "prs", ...c }) });
  const issues = await crawlWindowed({ gh, base: `repo:${repo} is:issue`, field: "created", from, to, fields: ISSUE_FIELDS, first: 50,
    onProgress: (p) => onProgress({ kind: "issues", ...p }), onCapped: (c) => onCapped({ kind: "issues", ...c }) });
  const flatPrs = prs.map(flat.pr);
  return { prs: flatPrs, issues: issues.map(flat.issue), truncation: {
    capped_windows: cappedWindows,
    prs_reviews_truncated: flatPrs.filter((p) => p.reviewsTruncated).length,
    prs_commits_truncated: flatPrs.filter((p) => p.commitsTruncated).length } };
}
