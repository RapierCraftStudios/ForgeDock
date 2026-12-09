// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Living-ledger sweep (#6802, part 2 of #6689). A ledger line carries `<!-- ledger-key: #<source> R<n> -->` (written by `followups fold`)
 * or `<!-- FORGE:KEY: <source>#<R<n>> -->` (written by scripts/file-deferred-followups.sh, the path every lane uses; #6848). When the source
 * issue closes as completed the line is ticked and annotated `closed by #<PR>`; closed as not planned it is struck with the
 * reason. Every touched line also gets a `#<source>` link. Only the matching lines are rewritten, the body is re-read right
 * before the write and the edit is skipped when `updatedAt` moved (compare-and-swap), and a settled line is never touched
 * again, so a re-run is a no-op. Reads and writes go through `io.gh(args)`; an error is an `error` row, never a throw.
 */
export const LEDGER_LABELS = ["ledger:host", "ledger:owner", "ledger:post-deploy"];
/** Both marker formats: groups 1-2 = `ledger-key: #<source> <req>`, groups 3-4 = `FORGE:KEY: <source>#<req>`. Use `keyParts`. */
export const LEDGER_KEY_RE = /<!--\s*(?:ledger-key:\s*#(\d+)\s+(\S+?)|FORGE:KEY:\s*(\d+)#(\S+?))\s*-->/;
const KEY_RE = LEDGER_KEY_RE;
export const keyParts = (m) => ({ source: Number(m[1] ?? m[3]), req: m[2] ?? m[4] });
const TRUSTED_ASSOC = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const LINE_RE = /^(\s*[-*] )\[( |x|X)\] (.*)$/;

/** The ledger lines of a body: [{index, source, req, ticked, struck}] for every line with a ledger-key marker. */
export function parseLedgerLines(body) {
  const out = [];
  String(body ?? "").split("\n").forEach((line, index) => {
    const k = KEY_RE.exec(line), m = LINE_RE.exec(line);
    if (!k || !m) return;
    out.push({ index, ...keyParts(k), ticked: m[2] !== " ", struck: /~~/.test(m[3]) });
  });
  return out;
}

/** Rewrite one line for a closed source; `src` = {reason: "completed"|"not_planned", pr, why}. Returns the line unchanged when settled. */
export function applyLedgerUpdate(line, source, src) {
  const m = LINE_RE.exec(line), k = KEY_RE.exec(line);
  if (!m || !k) return line;
  if (m[2] !== " ") return line;
  const text = m[3].slice(0, k.index - (line.length - m[3].length)).trimEnd();
  const marker = k[0];
  const link = new RegExp(`(^|[^\\w/])#${source}\\b`).test(text) ? "" : ` (#${source})`;
  if (src.reason === "not_planned") {
    // #6848: the reason is text from an issue comment: it never carries an HTML comment or marker into the ledger line (a `FORGE:KEY` there could spoof a dedupe key)
    const why = String(src.why ?? "").replace(/<!--[\s\S]*?(?:--!?>|$)/g, "").replace(/--!?>|[<>]/g, "").replace(/\s+/g, " ").trim();
    return `${m[1]}[x] ~~${text}~~${link} not planned${why ? `: ${why}` : ""} ${marker}`;
  }
  return `${m[1]}[x] ${text}${link}${src.pr ? ` closed by #${src.pr}` : " closed"} ${marker}`;
}

const json = async (io, args) => JSON.parse(String(await io.gh(args)));

async function sourceState(io, repo, n, cache) {
  if (cache.has(n)) return cache.get(n);
  let v = null;
  try {
    const i = await json(io, ["issue", "view", String(n), "-R", repo, "--json", "state,stateReason,closedByPullRequestsReferences,comments"]);
    if (String(i.state).toUpperCase() === "CLOSED") {
      const notPlanned = /not.?planned/i.test(String(i.stateReason ?? ""));
      const prs = (i.closedByPullRequestsReferences ?? []).map((p) => p?.number).filter(Number.isInteger);
      // #6848: only a maintainer's comment may explain a close (an outsider's last comment is untrusted text)
      const last = [...(i.comments ?? [])].reverse().find((c) => TRUSTED_ASSOC.has(String(c?.authorAssociation ?? "").toUpperCase()) && String(c?.body ?? "").trim());
      v = { reason: notPlanned ? "not_planned" : "completed", pr: prs.length ? prs[prs.length - 1] : null, why: notPlanned ? String(last?.body ?? "").split("\n")[0].slice(0, 160) : "" };
    }
  } catch { v = undefined; }
  cache.set(n, v);
  return v;
}

/** Sweep every open ledger issue. Outcomes: updated | unchanged | conflict | error. */
export async function sweepLedgers({ repo, io, dryRun = false, onResult = null } = {}) {
  const found = new Map();
  for (const label of LEDGER_LABELS) {
    try { for (const i of await json(io, ["issue", "list", "-R", repo, "--state", "open", "--label", label, "--limit", "20", "--json", "number"])) if (Number.isInteger(i?.number)) found.set(i.number, label); }
    catch { /* one unreadable label list: the others still run */ }
  }
  const cache = new Map(), rows = [];
  for (const issue of [...found.keys()].sort((a, b) => a - b)) {
    let row;
    try {
      const view = await json(io, ["issue", "view", String(issue), "-R", repo, "--json", "body,updatedAt"]);
      const lines = String(view.body ?? "").split("\n");
      const ticked = [];
      for (const l of parseLedgerLines(view.body)) {
        if (l.ticked || l.source === issue) continue;
        const src = await sourceState(io, repo, l.source, cache);
        if (!src) continue;
        const next = applyLedgerUpdate(lines[l.index], l.source, src);
        if (next !== lines[l.index]) { lines[l.index] = next; ticked.push(`#${l.source} ${l.req}`); }
      }
      if (!ticked.length) row = { issue, outcome: "unchanged", detail: "", lines: [] };
      else if (dryRun) row = { issue, outcome: "updated", detail: `dry-run: ${ticked.join(", ")}`, lines: ticked };
      else {
        const again = await json(io, ["issue", "view", String(issue), "-R", repo, "--json", "updatedAt"]);
        if (again.updatedAt !== view.updatedAt) row = { issue, outcome: "conflict", detail: "edited during the sweep; retried next sweep", lines: [] };
        else { await io.gh(["issue", "edit", String(issue), "-R", repo, "--body", lines.join("\n")]); row = { issue, outcome: "updated", detail: ticked.join(", "), lines: ticked }; }
      }
    } catch (e) { row = { issue, outcome: "error", detail: String(e?.message ?? e).slice(0, 160), lines: [] }; }
    rows.push(row);
    try { if (!dryRun) await onResult?.(row); } catch { /* an event sink never fails the sweep */ }
  }
  return rows;
}

/** One line, e.g. `ledgers: ticked #7 (#43242 R4)`; "" when nothing changed. */
export function formatLedgerSweepSummary(rows) {
  const parts = [["updated", "ticked"], ["conflict", "conflict"], ["error", "error"]]
    .map(([k, l]) => [l, (rows ?? []).filter((r) => r.outcome === k).map((r) => `#${r.issue}${r.lines?.length ? ` (${r.lines.join(", ")})` : ""}`)]).filter(([, a]) => a.length).map(([l, a]) => `${l} ${a.join(" ")}`);
  return parts.length ? `ledgers: ${parts.join("; ")}` : "";
}
