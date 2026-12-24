// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6426: `forge:hold` is the one reserved "an operator is building this, do not claim it" label. Every intake path (issue-watch, the
// --select selector, the orchestrate runner, the OpenCode preflight, maintenance listing) asks isHeld instead of keeping its own list,
// and `needs-human` is no longer misused for it. One leaf module, the engine-filed.mjs pattern.
// #7070: a pull request that links, mentions or closes a held issue never lifts the hold: only removing the label, `forgedock issue release`, or the
// expiry recorded with the hold (off with #7073 `holds.auto_expire: false`) does.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseForgeYaml } from "../forge-utils.mjs";

/** The reserved label; created by `forgedock labels setup` (bin/labels.json). */
export const HOLD_LABEL = "forge:hold";
export const HOLD_DESCRIPTION = "Held by an operator; ForgeDock will not claim it";
/** Must equal the forge:hold color in bin/labels.json (pinned by hold.test.mjs). */
export const HOLD_COLOR = "5319E7";

/** #6524: create forge:hold when the repo lacks it (`gh issue edit` fails atomically on an unknown label). Idempotent (--force); a failing create is ignored so the edit reports the real error. */
export function ensureHoldLabel(gh) {
  try {
    gh(["label", "create", HOLD_LABEL, "--color", HOLD_COLOR, "--description", HOLD_DESCRIPTION, "--force"]);
  } catch { /* the following edit surfaces the real failure */ }
}

const nameOf = (l) => String(typeof l === "string" ? l : l?.name ?? "").toLowerCase();

/** True when the issue (or a bare label list) carries forge:hold. */
export function isHeld(issue) {
  const labels = Array.isArray(issue) ? issue : issue?.labels;
  return (labels ?? []).some((l) => nameOf(l) === HOLD_LABEL);
}

/** The skip reason an intake path logs for a held issue (a hold, never a stall), or null. */
export const heldReason = (issue) => (isHeld(issue) ? `held (${HOLD_LABEL})` : null);

/** Issue numbers a PR body closes (`Closes #N`, `Fixes #N`, `Resolves #N`). */
export function closingRefs(body) {
  const out = new Set();
  for (const m of String(body ?? "").matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+#(\d+)/gi)) out.add(Number(m[1]));
  return [...out];
}

// #6682: a hold carries an owner, reason and expiry in a `FORGE:HOLD {json}` issue comment; an expired or ownerless hold is reported and released.
export const HOLD_MARKER = "FORGE:HOLD";
export const DEFAULT_HOLD_TTL_H = 72;
/** #7073: a hold older than this is listed by the stale-hold report (reported, never lifted by it). */
export const STALE_HOLD_H = 72;

/**
 * #7073: forge.yaml `holds.auto_expire` (default true). False: no hold of this repo expires, whatever expiry its record carries; only removing
 * the label or `forgedock issue release` lifts it. The nearest forge.yaml at or above `cwd` counts. One that exists but cannot be read counts as false: a wrong release is not undone.
 */
export function holdsAutoExpire(cwd = process.cwd(), read = (p) => readFileSync(p, "utf8")) {
  let raw;
  for (let dir = resolve(cwd); raw === undefined; dir = dirname(dir)) {
    try { raw = read(join(dir, "forge.yaml")); } catch (e) { if (e?.code !== "ENOENT") return false; if (dir === dirname(dir)) return true; }
  }
  const h = parseForgeYaml(raw)?.holds;
  const v = typeof h === "string" ? /\bauto_expire\s*:\s*["']?(\w+)/.exec(h)?.[1] : h?.auto_expire; // `holds: {auto_expire: false}` parses to a string
  return !/^(false|no|off)$/i.test(String(v ?? "").trim());
}

/** The hold comment body. A reason is required (throws without one); `expires` defaults to now + ttlH, and is null with `autoExpire: false` (#7073). */
export function holdComment({ owner, reason, ttlH = DEFAULT_HOLD_TTL_H, now = Date.now(), expires, autoExpire = true } = {}) {
  if (!String(reason ?? "").trim()) throw new Error(`${HOLD_LABEL} needs a --reason (recorded in the ${HOLD_MARKER} comment)`);
  const ttl = Number(ttlH);
  if (!(ttl > 0)) throw new Error("--ttl must be a positive number of hours");
  const exp = autoExpire ? expires ?? new Date(now + ttl * 3600000).toISOString() : null;
  return `${HOLD_MARKER} ${JSON.stringify({ owner: String(owner ?? "").trim(), reason: String(reason).trim(), expires: exp })}\n\nHeld by an operator; ForgeDock will not claim it until ${exp ? `${exp} (\`forgedock issue release <n>\` lifts it earlier)` : `the ${HOLD_LABEL} label is removed or \`forgedock issue release <n>\` is run`}.`;
}

/** Comment author associations allowed to write a hold record: anyone else (a drive-by commenter) can neither pin nor release a hold. */
export const TRUSTED_HOLD_ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR"];

/** A raw string is internal; a gh comment object must carry a trusted authorAssociation. */
const trustedComment = (c) => typeof c === "string" || TRUSTED_HOLD_ASSOCIATIONS.includes(String(c?.authorAssociation ?? "").toUpperCase());

/** The latest FORGE:HOLD record among trusted comments (strings or gh {body, authorAssociation, createdAt}), or null. #6843: with `since` (ms of the latest `labeled forge:hold` event) a comment created before it is a stale record of an earlier hold and is ignored. */
export function parseHold(comments, { since = null } = {}) {
  let last = null;
  for (const c of comments ?? []) {
    if (!trustedComment(c)) continue;
    if (Number.isFinite(since) && typeof c !== "string") { const t = Date.parse(c?.createdAt ?? ""); if (!Number.isFinite(t) || t < since) continue; }
    const m = /^\s*FORGE:HOLD\s+(\{.*\})/m.exec(String(typeof c === "string" ? c : c?.body ?? ""));
    if (!m) continue;
    try { const j = JSON.parse(m[1]); last = { owner: String(j.owner ?? ""), reason: String(j.reason ?? ""), expires: j.expires ?? null }; } catch { /* a malformed record is ownerless */ }
  }
  return last;
}

/** {ownerless, expired, owner, reason, expires} for a held issue's comments; a hold with no record (or no owner/expiry) is ownerless. */
export function holdStatus(comments, { now = Date.now(), since = null } = {}) {
  const h = parseHold(comments, { since });
  const t = Date.parse(h?.expires ?? "");
  return { owner: h?.owner ?? "", reason: h?.reason ?? "", expires: h?.expires ?? null, ownerless: !h || !h.owner, expired: Number.isFinite(t) && t <= now };
}

/** #6843: the `gh api` args listing the `labeled forge:hold` event times of issue `n` (the repo rides in the path, so a wrapper must not append -R to an `api` call); null without a repo. */
export const holdEventsArgs = (n, repo) => repo ? ["api", `repos/${repo}/issues/${n}/events?per_page=100`, "--paginate", "--jq", `.[] | select(.event == "labeled" and .label.name == "${HOLD_LABEL}") | .created_at`] : null;

/** ms of the latest labeled-forge:hold event in the `holdEventsArgs` output, or null. */
export function latestLabeledAt(out) {
  const ts = String(out ?? "").split("\n").map((l) => Date.parse(l.trim())).filter(Number.isFinite);
  return ts.length ? Math.max(...ts) : null;
}

/** Held issue numbers whose hold is expired (or has no readable expiry and no owner), via injected `gh(args)`; failing reads are skipped. */
export function expiredHolds(numbers, gh, { now = Date.now(), repo = null } = {}) {
  const out = [];
  for (const n of numbers ?? []) {
    try { // #6843: with `repo`, a record older than the latest forge:hold label event belongs to an earlier hold; a failing events read leaves the hold held
      const ev = holdEventsArgs(n, repo);
      const s = holdStatus(JSON.parse(gh(["issue", "view", String(n), "--json", "comments"])).comments ?? [], { now, since: ev ? latestLabeledAt(gh(ev)) : null });
      if (s.expired) out.push({ number: n, ...s });
    } catch { /* fail open: unreadable stays held */ }
  }
  return out;
}

/** Remove the label of each expired hold and say why; returns the released numbers. Best effort. `autoExpire: false` (holdsAutoExpire) releases nothing. */
export function releaseExpired(numbers, gh, { autoExpire = true, ...opts } = {}) {
  if (!autoExpire) return [];
  const done = [];
  for (const h of expiredHolds(numbers, gh, opts)) {
    try {
      gh(["issue", "edit", String(h.number), "--remove-label", HOLD_LABEL]);
      gh(["issue", "comment", String(h.number), "--body", `${HOLD_LABEL} released: expired ${h.expires} (owner ${h.owner || "unknown"}). Re-hold with \`forgedock issue hold ${h.number} --reason ...\` to extend.`]);
      done.push(h.number);
    } catch { /* retried on the next sweep */ }
  }
  return done;
}

/** Holds among `numbers` that are expired or ownerless ({number, expired, ownerless, owner, expires}), via injected `gh(args)` (sync or async); unreadable ones are skipped. */
export async function holdReport(numbers, gh, { now = Date.now(), repo = null } = {}) {
  const out = [];
  for (const n of numbers ?? []) {
    try {
      const ev = holdEventsArgs(n, repo);
      const s = holdStatus(JSON.parse(await gh(["issue", "view", String(n), "--json", "comments"])).comments ?? [], { now, since: ev ? latestLabeledAt(await gh(ev)) : null });
      if (s.expired || s.ownerless) out.push({ number: n, ...s });
    } catch { /* unreadable: not reported */ }
  }
  return out;
}

/** One status/log line per expired or ownerless hold; an ownerless hold is escalated (named for an operator), never auto-released. */
export const holdReportLines = (rows, { autoExpire = true } = {}) => (rows ?? []).map((h) => `${HOLD_LABEL} #${h.number}: ${h.expired ? `EXPIRED ${h.expires} (owner ${h.owner || "unknown"}); ${autoExpire ? "released on the next reconcile pass" : "stays held (holds.auto_expire: false)"}` : "OWNERLESS (no FORGE:HOLD owner/expiry recorded); escalated: record one with `forgedock issue hold <n> --reason ...` or release it"}`);

// #7073: the stale-hold report asks GitHub for the held issues itself: a selector with `-label:forge:hold` never returns them.
// 10 issues a page: at 25 GitHub returned pages with label events missing and no error (11 of 228 AlterLab holds, 2026-12-25).
const HELD_QUERY = `query($owner: String!, $repo: String!, $endCursor: String) { repository(owner: $owner, name: $repo) { issues(labels: ["${HOLD_LABEL}"], states: OPEN, first: 10, after: $endCursor) {
  pageInfo { hasNextPage endCursor }
  nodes { number title timelineItems(itemTypes: [LABELED_EVENT], last: 100) { nodes { ... on LabeledEvent { createdAt actor { login } label { name } } } } comments(last: 100) { nodes { body authorAssociation createdAt author { login } } } }
} } }`;
const HELD_JQ = `.data.repository.issues.nodes[] | {number, title, labeled: ([.timelineItems.nodes[] | select(.label.name == "${HOLD_LABEL}") | {at: .createdAt, by: .actor.login}] | last), comments: [.comments.nodes[] | select(.body | contains("${HOLD_MARKER}")) | {body, authorAssociation, createdAt, by: .author.login}]}`;
const oneLine = (s) => String(s ?? "").replace(/[\s\p{Cc}]+/gu, " ").trim();

/**
 * Every open held issue, one paginated read: `{number, title, since, setBy, reason, ...holdStatus}`. `since` (ms) and `setBy` come from the latest
 * `labeled forge:hold` event, null when GitHub has none. `reason` also accepts a record by whoever set the label (an app's comments carry no
 * trusted association): it is shown, and never decides an expiry. Without `repo` gh fills in the current repository. Throws when gh fails.
 */
export async function listHolds(gh, { repo = null, now = Date.now() } = {}) {
  const [owner, name] = repo ? repo.split("/") : ["{owner}", "{repo}"], as = repo ? "-f" : "-F"; // -F fills the placeholders, but would turn a repo named 2048 into a number
  const out = String(await gh(["api", "graphql", "--paginate", as, `owner=${owner}`, as, `repo=${name}`, "-f", `query=${HELD_QUERY}`, "--jq", HELD_JQ]) ?? "");
  return out.split("\n").filter((l) => l.trim()).map((l) => {
    const i = JSON.parse(l);
    const t = Date.parse(i.labeled?.at ?? ""), since = Number.isFinite(t) ? t : null, setBy = i.labeled?.by ?? null;
    const shown = parseHold((i.comments ?? []).map((c) => (setBy && c.by === setBy ? { ...c, authorAssociation: "MEMBER" } : c)), { since });
    return { number: i.number, title: oneLine(i.title), since, setBy, ...holdStatus(i.comments, { now, since }), reason: oneLine(shown?.reason) };
  });
}

/** The holds of `listHolds` older than `hours`, oldest first; one with no known start is included (never hidden). */
export const staleHolds = (holds, { now = Date.now(), hours = STALE_HOLD_H } = {}) =>
  (holds ?? []).filter((h) => h.since === null || now - h.since > hours * 3600000).sort((a, b) => (a.since ?? 0) - (b.since ?? 0));

/** The report: a header and one line per stale hold (issue, who set it, when, reason); [] when there is none. */
export function staleHoldLines(stale, { now = Date.now(), hours = STALE_HOLD_H } = {}) {
  if (!stale?.length) return [];
  return [`${stale.length} ${HOLD_LABEL} older than ${hours} h (still held; lift one with \`forgedock issue release <n>\`):`,
    ...stale.map((h) => `#${h.number} set by ${h.setBy || h.owner || "unknown"} ${h.since === null ? "at an unknown time" : `${new Date(h.since).toISOString().slice(0, 16)}Z (${Math.floor((now - h.since) / 86400000)}d)`}: ${h.reason || "no reason recorded"} [${h.title}]`)];
}
