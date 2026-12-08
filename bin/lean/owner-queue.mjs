// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `forgedock status --owner-queue [--json]` (#6650, #6159 G6): every open FORGE:OWNER_ASK / FORGE:ROLLOUT_ASK ask with its issue,
 * kind, age in days and decision options, oldest first. Reads GitHub only (search + comments); `io.gh` and `now` are injected.
 * An ask is resolved by a closed issue or a later trusted FORGE:DECISION comment. Options come from the comment shapes
 * postdeploy-check.mjs and prefilter.mjs post; when none parse they read "unknown".
 */
import { OWNER_ASK_MARKER, ROLLOUT_ASK_MARKER } from "./postdeploy-check.mjs";
import { isTrustedIssueComment } from "./prefilter.mjs";

export const OWNER_QUEUE_SCHEMA = "forgedock.owner-queue/v1";
const PAGE = 100, DAY = 86_400_000, DECISION = "FORGE:DECISION";
const KINDS = [["owner-ask", OWNER_ASK_MARKER], ["rollout-ask", ROLLOUT_ASK_MARKER]];
const parse = (s) => JSON.parse(String(s || "null"));

/** Every page of a `gh api` list endpoint (arrays, or search `items`) until a short page. */
async function pages(io, endpoint, fields) {
  const out = [];
  for (let page = 1; ; page++) {
    const args = ["api", "-X", "GET", endpoint, "-f", `per_page=${PAGE}`, "-f", `page=${page}`, ...fields.flatMap((f) => ["-f", f])];
    const j = parse(await io.gh(args));
    const rows = Array.isArray(j) ? j : j?.items ?? [];
    out.push(...rows);
    if (rows.length < PAGE) return out;
  }
}

/** Decision options of one ask comment: the list lines, the "Needed from the owner" clauses, or the rollout choice; [] when none parse. */
export function parseOptions(kind, body) {
  const text = String(body ?? "");
  if (kind === "rollout-ask") {
    const flag = /FORGE:ROLLOUT_ASK rollout:(\S+)/.exec(text)?.[1];
    return /\bDecide:/.test(text) && flag ? [`promote ${flag}`, "record a keep-off decision"] : [];
  }
  const lines = text.split("\n").filter((l) => /^\s*[-*]\s+\S/.test(l)).map((l) => l.replace(/^\s*[-*]\s+/, "").trim());
  if (lines.length) return lines;
  const m = /Needed from the owner:\s*(.+?)(?:,\s*or measure the item by hand\.?)?\s*$/m.exec(text);
  return m ? m[1].split(/;\s+/).map((s) => s.trim()).filter(Boolean) : [];
}

/** The unresolved asks in one issue's comments (oldest first per key): `[{kind, flag, created_at, options}]`. */
export function openAsks(comments) {
  const rows = [...(comments ?? [])].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  let asks = new Map();
  for (const c of rows) {
    if (!isTrustedIssueComment(c)) continue;
    const body = String(c.body ?? "");
    if (body.includes(DECISION)) { asks = new Map(); continue; }
    for (const [kind, marker] of KINDS) {
      if (!body.includes(marker)) continue;
      const flag = kind === "rollout-ask" ? /FORGE:ROLLOUT_ASK rollout:(\S+)/.exec(body)?.[1] ?? null : null;
      const key = `${kind}:${flag ?? ""}`;
      if (!asks.has(key)) asks.set(key, { kind, flag, created_at: c.created_at, options: parseOptions(kind, body) });
    }
  }
  return [...asks.values()];
}

export const medianOf = (xs) => { const s = [...xs].sort((a, b) => a - b), n = s.length; return n ? (n % 2 ? s[(n - 1) >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2) : 0; };

/** The queue: `{schema, repo, open, median_age_days, max_age_days, items:[{issue, kind, flag, age_days, created_at, options}]}`. */
export async function ownerQueue({ io, repo, now = () => Date.now() }) {
  const slug = repo || String(await io.gh(["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"])).trim();
  const hits = new Map();
  for (const [, marker] of KINDS)
    for (const i of await pages(io, "search/issues", [`q=repo:${slug} is:issue is:open in:comments "${marker}"`])) if (i.state !== "closed" && !i.pull_request) hits.set(i.number, i);
  const items = [];
  for (const n of [...hits.keys()].sort((a, b) => a - b)) {
    const comments = await pages(io, `repos/${slug}/issues/${n}/comments`, []);
    for (const a of openAsks(comments)) {
      const t = Date.parse(a.created_at);
      items.push({ issue: n, kind: a.kind, flag: a.flag, age_days: Number.isFinite(t) ? Math.max(0, Math.floor((now() - t) / DAY)) : null, created_at: a.created_at ?? null, options: a.options.length ? a.options : "unknown" });
    }
  }
  items.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || a.issue - b.issue);
  const ages = items.map((i) => i.age_days).filter((d) => d !== null);
  return { schema: OWNER_QUEUE_SCHEMA, repo: slug, open: items.length, median_age_days: medianOf(ages), max_age_days: ages.length ? Math.max(...ages) : 0, items };
}

/** The one summary line the digest (G5) reads. */
export const summaryLine = (q) => `owner queue: ${q.open} open, median age ${q.median_age_days}d, max age ${q.max_age_days}d`;

/** Text form: one row per ask, then the summary line. */
export function renderQueue(q) {
  const rows = q.items.map((i) => `  #${i.issue}  ${i.kind}${i.flag ? ` (${i.flag})` : ""}  ${i.age_days ?? "?"}d  options: ${Array.isArray(i.options) ? i.options.join(" | ") : i.options}`);
  return [...rows, summaryLine(q)].join("\n");
}
