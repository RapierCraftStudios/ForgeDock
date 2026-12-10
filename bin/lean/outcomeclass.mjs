// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6648 (#6159 G4): post-merge repeat-class escalation. Closed outcome-class issues (those carrying an outcome:* label) are grouped
 * by failure signature: an explicit `[class:<sig>]` in the body or a `class:<sig>` / `signature:<sig>` label, else the check id of
 * the FORGE:OUTCOME record, else an outcome code (`ci.red`) named in the title; and by hot area (`area:<prefix>`, the first two
 * path segments of the closing PRs' changed files). When N or more closures (forge.yaml `outcome_class: {threshold: N}`, default 3;
 * the section's presence opts in) share a signature and the latest recorded outcome is `missed`, exactly one class issue is opened
 * (or its body updated in place) with the prior-attempt pack, and later symptom issues of that signature get one pointer comment.
 * Read-only adapters (gh), run logs and records only: no lane, no model call, nothing gated. Signatures are never repo-specific.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseForgeYaml } from "../forge-utils.mjs";
import { outcomeRecord, OUTCOME_LABELS } from "./outcomestate.mjs";
import { isTrustedIssueComment } from "./prefilter.mjs";
import { stampBody, ORIGIN_RE } from "./origin-stamp.mjs";

export const CLASS_MARKER = "FORGE:OUTCOME_CLASS";
export const CLASS_LINK_MARKER = "FORGE:OUTCOME_CLASS_LINK";
export const DEFAULT_THRESHOLD = 3;
const FIELDS = "number,title,body,state,labels,comments,closedByPullRequestsReferences,closedAt";

/**
 * forge.yaml `outcome_class`: `{threshold}` (default 3). Opt-in (#6919): null when the section is absent (or empty) or says
 * `enabled: false`, so an upgrade never starts opening class issues in a repo that did not ask for them.
 */
export function readClassConfig(cwd, read = (p) => readFileSync(p, "utf8")) {
  let cfg = {};
  try { cfg = parseForgeYaml(read(join(cwd, "forge.yaml"))) ?? {}; } catch { return null; /* no forge.yaml: not opted in */ }
  const sec = cfg.outcome_class ?? cfg.outcome_escalation ?? cfg.repeat_class;
  if (sec == null || sec === "" || sec === false || String(sec?.enabled) === "false") return null; // absent or opted out
  const n = Number(sec?.threshold ?? sec?.n ?? sec?.N ?? sec?.min_closures ?? sec?.escalate_after);
  return { threshold: Number.isInteger(n) && n >= 1 ? n : DEFAULT_THRESHOLD };
}

const slug = (s) => String(s ?? "").trim().toLowerCase().replace(/[^a-z0-9._:/-]+/g, "-").replace(/^-+|-+$/g, "");
const names = (i) => (i.labels ?? []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean);

/** Explicit and derived failure signatures of an issue (generic: whatever vocabulary the repo uses), deduplicated. */
export function signaturesOf(iss, rec = null) {
  const out = new Set();
  const body = String(iss.body ?? "");
  for (const m of body.matchAll(/\[class:([^\]\s]+)\]/gi)) out.add(slug(m[1]));
  for (const n of names(iss)) { const m = /^(?:class|signature):(.+)$/i.exec(n); if (m) out.add(slug(m[1])); }
  for (const m of body.matchAll(/^\W*(?:failure[ _-]?class|class|signature|outcome[ _-]?code|code)\s*[:=]\s*`?([A-Za-z][\w.-]*)`?/gim)) out.add(slug(m[1]));
  for (const k of ["signature", "class", "code", "failure_class", "outcome_code"]) if (!out.size && typeof rec?.[k] === "string") out.add(slug(rec[k]));
  if (!out.size && rec?.check && rec.check !== "declared") out.add(slug(rec.check));
  if (!out.size) { const m = /\b[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+\b/.exec(String(iss.title ?? "")); if (m) out.add(slug(m[0])); }
  out.delete("");
  return [...out];
}

/** Hot-area prefix of a changed path: its first two directory segments (one for a shallow path, `.` for a root file). */
export const dirAreaOf = (file) => { const d = String(file).replace(/^\.\//, "").split("/").slice(0, -1); return d.length ? d.slice(0, 2).join("/") : "."; };

const parse = (out) => { try { const j = JSON.parse(String(out)); return Array.isArray(j) ? j : []; } catch { return []; } };
const recordsOf = (iss) => (iss.comments ?? []).filter((c) => isTrustedIssueComment(c)).map((c) => outcomeRecord(c?.body)).filter(Boolean);
const prsOf = (iss) => (iss.closedByPullRequestsReferences ?? []).map((p) => p?.number).filter(Number.isInteger);

async function prInfo(io, repo, n, cache) {
  if (!cache.has(n)) {
    let v = { number: n, title: "", files: [] };
    try { const j = JSON.parse(String(await io.gh(["pr", "view", String(n), "-R", repo, "--json", "title,files"]))); v = { number: n, title: String(j.title ?? ""), files: (j.files ?? []).map((f) => f?.path).filter(Boolean) }; } catch { /* the link alone */ }
    cache.set(n, v);
  }
  return cache.get(n);
}

const line = (e) => {
  const r = e.rec;
  const metric = r && r.observed != null ? `; ${r.metric ?? r.check}: baseline ${r.baseline ?? r.threshold?.value ?? "n/a"}, observed ${r.observed} (${r.state})` : r ? `; outcome ${r.state}` : "";
  const prs = e.prs.length ? e.prs.map((p) => `PR #${p.number}${p.title ? ` ${p.title}` : ""}${p.files.length ? ` (changed ${p.files.slice(0, 8).join(", ")}${p.files.length > 8 ? ` +${p.files.length - 8} more` : ""})` : ""}`).join("; ") : "no linked PR";
  return `- #${e.number} ${e.title}: ${prs}${metric}`;
};

/** The class issue body: stable marker + signature line, the linked closures with their PRs and what each changed, and the metric history. */
export function classBody(sig, entries, threshold) {
  const history = entries.flatMap((e) => (e.recs ?? []).filter((r) => r.observed != null).map((r) => `- #${e.number}${r.at ? ` @ ${r.at}` : ""}: ${r.state}, observed ${r.observed}${r.baseline != null ? ` (baseline ${r.baseline})` : ""}`));
  return [
    `<!-- ${CLASS_MARKER} -->`, `${entries.length} closed outcome issues share one failure signature (threshold ${threshold}) and the outcome is still missed. Fix the class, not the next symptom.`, "",
    `- Signature: \`${sig}\``, "", "## Prior attempts", ...entries.map(line), "", "## Metric history", ...(history.length ? history : ["- (no numbers recorded)"]),
  ].join("\n");
}

/**
 * Group, escalate and link. Returns rows `{signature, outcome: class-opened|class-updated|class-linked|class-unchanged, class, linked}`;
 * an error is swallowed per signature (never a throw), a repo without `outcome_class` in forge.yaml returns [].
 */
export async function escalateClasses({ repo, io, cwd = process.cwd(), config = readClassConfig(cwd), dryRun = false }) {
  if (!config) return [];
  const rows = [];
  try {
    const closed = [];
    for (const s of Object.values(OUTCOME_LABELS)) closed.push(...parse(await io.gh(["issue", "list", "-R", repo, "--state", "closed", "--label", s, "--limit", "100", "--json", FIELDS])));
    const open = parse(await io.gh(["issue", "list", "-R", repo, "--state", "open", "--limit", "100", "--json", FIELDS]));
    const prs = new Map(), seen = new Set(), groups = new Map();
    for (const iss of closed) {
      if (seen.has(iss.number) || String(iss.body ?? "").includes(`<!-- ${CLASS_MARKER} -->`) || String(iss.body ?? "").includes("<!-- FORGE:OUTCOME_MISS -->")) continue;
      seen.add(iss.number);
      const recs = recordsOf(iss), lab = names(iss).map((n) => /^outcome:(met|missed)$/.exec(n)?.[1]).find(Boolean);
      const rec = recs[recs.length - 1] ?? (lab ? { state: lab } : null); // no trusted record: the outcome label still states it
      if (!rec) continue;
      const pr = await Promise.all(prsOf(iss).map((n) => prInfo(io, repo, n, prs)));
      const sigs = new Set(signaturesOf(iss, rec));
      for (const f of pr.flatMap((p) => p.files)) sigs.add(`area:${dirAreaOf(f)}`);
      const e = { number: iss.number, title: iss.title ?? "", rec, recs, prs: pr, at: Date.parse(rec.at) || Date.parse(iss.closedAt) || 0 };
      for (const s of sigs) (groups.get(s) ?? groups.set(s, []).get(s)).push(e);
    }
    const existing = parse(await io.gh(["issue", "list", "-R", repo, "--state", "all", "--search", `"${CLASS_MARKER}" in:body`, "--limit", "100", "--json", "number,body,state"]));
    for (const [sig, entries] of groups) {
      entries.sort((a, b) => a.number - b.number);
      const latest = [...entries].sort((a, b) => a.at - b.at || a.number - b.number).pop();
      if (entries.length < config.threshold || latest.rec.state !== "missed") continue;
      try {
        const body = classBody(sig, entries, config.threshold);
        const hit = existing.find((i) => String(i.body ?? "").includes(`<!-- ${CLASS_MARKER} -->`) && String(i.body).includes(`- Signature: \`${sig}\`\n`) && String(i.state).toUpperCase() !== "CLOSED") ?? existing.find((i) => String(i.body ?? "").includes(`- Signature: \`${sig}\`\n`));
        let num = hit?.number ?? null, outcome = "class-unchanged";
        if (dryRun) { rows.push({ signature: sig, outcome: "dry-run", class: num, linked: [] }); continue; }
        if (hit) {
          const stamped = stampBody(body, "outcomeclass", { signature: sig });
          if (String(hit.body).replace(ORIGIN_RE, "").trim() !== body.trim()) { await io.gh(["issue", "edit", String(hit.number), "-R", repo, "--body", stamped]); outcome = "class-updated"; }
        } else {
          const created = String(await io.gh(["issue", "create", "-R", repo, "--title", `Outcome class: ${sig} (${entries.length} closures, still missed)`, "--body", stampBody(body, "outcomeclass", { signature: sig })]));
          num = Number(/\/issues\/(\d+)/.exec(created)?.[1]) || null;
          if (num) existing.push({ number: num, body, state: "OPEN" });
          outcome = "class-opened";
        }
        const linked = [];
        if (num) {
          const symptoms = [...entries.map((e) => closed.find((c) => c.number === e.number)), ...open.filter((o) => signaturesOf(o).includes(sig) && o.number !== num && !String(o.body ?? "").includes(`<!-- ${CLASS_MARKER} -->`))].filter(Boolean);
          for (const s of symptoms) {
            if ((s.comments ?? []).some((c) => String(c?.body ?? "").includes(`<!-- ${CLASS_LINK_MARKER} #${num} -->`))) continue;
            await io.gh(["issue", "comment", String(s.number), "-R", repo, "--body", `<!-- ${CLASS_LINK_MARKER} #${num} -->\nThis is a repeat symptom of failure class \`${sig}\`: see the class issue #${num} for the prior attempts and metric history.`]);
            linked.push(s.number);
          }
          if (linked.length && outcome === "class-unchanged") outcome = "class-linked";
        }
        rows.push({ signature: sig, outcome, class: num, linked });
      } catch (e) { rows.push({ signature: sig, outcome: "error", detail: String(e?.message ?? e).slice(0, 160) }); }
    }
  } catch (e) { rows.push({ signature: "", outcome: "error", detail: String(e?.message ?? e).slice(0, 160) }); }
  return rows;
}
