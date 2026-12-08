// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Non-member exclusions (#6656): when a builder justifies a symbol the enumerating detector flagged as no member of its list
 * (result.json "not_members"), the engine records the decision as `<!-- FORGE:NONMEMBER {json} -->` on the issue (GitHub is the
 * register; no file in the target repo changes). `~/.forge/nonmembers/<repo>.json` is a cache rebuilt from those comments.
 * Entries are keyed by group (module or directory), kind and a symbol pattern (naming style + last word), so a similar later symbol
 * matches. An entry lapses at detection time (never edited in the register) when the group's rule signature changed or a test now
 * lists its symbol by hand. Codebase-agnostic and deterministic: 0 LLM calls.
 */
import * as nodeFs from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { styles } from "./enumerating.mjs";
import { isTrustedIssueComment } from "./prefilter.mjs";

export const NONMEMBER_MARKER = "FORGE:NONMEMBER";
const RE = /<!-- FORGE:NONMEMBER (\{[\s\S]*?\}) -->/;
export const CACHE_MAX_AGE_MS = 6 * 3600 * 1000;

export const cachePath = (repo, root = join(homedir(), ".forge", "nonmembers")) => join(root, `${String(repo).replace(/[^A-Za-z0-9._-]/g, "_")}.json`);

/** Last word of a name (camel, snake, kebab or dotted); "" for a single word. */
const tailOf = (n) => { const w = String(n).replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[\s_.-]+/).filter(Boolean); return w.length > 1 ? w[w.length - 1].toLowerCase() : ""; };
/** Pattern of a symbol: its naming styles and last word. */
export const patternOf = (symbol) => ({ styles: styles(symbol), tail: tailOf(symbol) });
/** Signature of a group's membership rule: the naming styles its existing members use. */
export const ruleSig = (names) => [...new Set((names ?? []).map((n) => styles(n)[0]))].sort().join("|");

/** True when the cached entry covers `c` {module, kind, symbol, rule}: same group and kind, an overlapping style and the same last word. */
export function matchEntry(e, c) {
  if (!e || e.group !== c.module || e.kind !== c.kind || e.rule !== c.rule) return false;
  const p = patternOf(c.symbol);
  return (e.pattern?.styles ?? []).some((x) => p.styles.includes(x)) && (e.pattern?.tail ?? "") === p.tail;
}

/** Justified flagged rows (`raw` from the detector) as decisions; a non-empty `why` is required, as for unjustified(). */
export function buildDecisions({ repo, issue, run, raw, notMembers, groups = {} }) {
  const ok = new Map((Array.isArray(notMembers) ? notMembers : []).filter((n) => n && String(n.why ?? "").trim()).map((n) => [`${n.symbol}\0${n.test}`, String(n.why).trim()]));
  const seen = new Set(), out = [];
  for (const r of raw ?? []) {
    const g = groups[r.module];
    if (!g || !ok.has(`${r.symbol}\0${r.test}`) || seen.has(`${r.module}\0${r.symbol}`)) continue;
    seen.add(`${r.module}\0${r.symbol}`);
    out.push({ v: 1, repo, issue, run, group: r.module, kind: g.kind, symbol: r.symbol, pattern: patternOf(r.symbol), rule: g.rule });
  }
  return out;
}

export const renderNonMember = (d) => `<!-- ${NONMEMBER_MARKER} ${JSON.stringify(d).replace(/</g, "\\u003c").replace(/>/g, "\\u003e")} -->`;
export function parseDecision(body) {
  const m = RE.exec(String(body ?? ""));
  if (!m) return null;
  try { const d = JSON.parse(m[1]); return d && d.v === 1 && d.group && d.kind && d.symbol && d.pattern ? d : null; } catch { return null; }
}

const json = (s, d) => { try { return JSON.parse(String(s) || "null") ?? d; } catch { return d; } };
const keyOf = (d) => `${d.group}\0${d.kind}\0${d.symbol}\0${d.rule}`;
const uniq = (list) => [...new Map(list.map((d) => [keyOf(d), d])).values()].sort((a, b) => keyOf(a).localeCompare(keyOf(b)));

/** Decisions read from the repo's trusted issue comments (the register of record), in a stable order. */
export async function collectDecisions({ gh, repo, limit = 500 }) {
  const rows = json(await gh(["issue", "list", "-R", repo, "--state", "all", "--search", `${NONMEMBER_MARKER} in:comments`, "--limit", String(limit), "--json", "number,comments"]), []);
  const out = [];
  for (const r of rows) for (const c of r.comments ?? []) { const d = isTrustedIssueComment(c) ? parseDecision(c?.body) : null; if (d) out.push(d); }
  return uniq(out);
}

export function writeCache(repo, entries, { root, fs = nodeFs } = {}) {
  const p = cachePath(repo, root);
  fs.mkdirSync(dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ v: 1, repo, entries: uniq(entries) }, null, 1));
  return p;
}
export function readCache(repo, { root, fs = nodeFs } = {}) {
  try { const j = JSON.parse(fs.readFileSync(cachePath(repo, root), "utf8")); return Array.isArray(j?.entries) ? j.entries : null; } catch { return null; }
}

/** The exclusion set: the cache while fresh, else rebuilt from GitHub (a stale cache still serves when GitHub is unreachable). */
export async function loadNonMembers({ repo, gh, root, fs = nodeFs, now = Date.now() }) {
  const cached = readCache(repo, { root, fs });
  let age = Infinity;
  try { age = now - fs.statSync(cachePath(repo, root)).mtimeMs; } catch { /* no cache yet */ }
  if (cached && age < CACHE_MAX_AGE_MS) return cached;
  try { const e = await collectDecisions({ gh, repo }); writeCache(repo, e, { root, fs }); return e; } catch { return cached ?? []; }
}

/**
 * After the enumerating gate: record each newly justified non-member (annotation via `post`, cache append) and report the
 * detector's skips and lapsed entries to the run log. Fail-open: any failure only loses the learning.
 */
export async function settleNonMembers({ repo, issue, run, seen, notMembers, audit, post, ev, cache, save }) {
  try {
    const decisions = buildDecisions({ repo, issue, run, raw: seen, notMembers, groups: audit?.groups });
    const fresh = decisions.filter((d) => !(cache ?? []).some((e) => keyOf(e) === keyOf(d)));
    for (const d of fresh) { await post?.(NONMEMBER_MARKER, renderNonMember(d)); ev?.({ event: "NONMEMBER_RECORDED", group: d.group, kind: d.kind, symbol: d.symbol, run }); }
    if (fresh.length) await save?.(repo, [...(cache ?? []), ...fresh]);
    const sk = [...new Map((audit?.skipped ?? []).map((x) => [`${x.module}\0${x.symbol}`, x])).values()];
    if (sk.length) ev?.({ event: "NONMEMBER_SKIPPED", count: sk.length, skipped: sk.slice(0, 20) });
    const ex = [...new Map((audit?.expired ?? []).map((x) => [`${x.module}\0${x.symbol}\0${x.why}`, x])).values()];
    if (ex.length) ev?.({ event: "NONMEMBER_EXPIRED", count: ex.length, expired: ex.slice(0, 20) });
    return { recorded: fresh.length, skipped: sk.length, expired: ex.length };
  } catch { return { recorded: 0, skipped: 0, expired: 0 }; }
}
