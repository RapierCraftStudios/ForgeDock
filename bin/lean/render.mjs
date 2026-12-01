// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Fixed comment templates for the core work-on. Pure functions, no model calls. Missing fields read "not reported". */

import { visualSection } from "./ui-quality.mjs";

export const NR = "not reported";
export const MAX_COMMENT_CHARS = 60000;

/** Single-line, table-safe text: collapse newlines, escape pipes. */
export const cell = (v) => {
  const s = v == null ? "" : typeof v === "string" ? v : JSON.stringify(v);
  const t = s.replace(/\r?\n+/g, " ").replace(/\|/g, "\\|").trim();
  return t || NR;
};
const line = (v) => cell(v).replace(/\\\|/g, "|");
const arr = (v) => (Array.isArray(v) ? v : v == null || v === "" ? [] : [v]);
const bullets = (v) => {
  const items = arr(v).map((x) => line(typeof x === "object" && x ? Object.values(x).join(" - ") : x)).filter((x) => x !== NR);
  return items.length ? items.map((x) => `- ${x}`).join("\n") : NR;
};
const objs = (v, key) => arr(v).map((x) => (x && typeof x === "object" ? x : { [key]: x }));
const norm = (r) => r ?? {};

/**
 * Untrusted issue/comment text with HTML comments removed and no comment opener left: comments are cut out by plain
 * scanning (closer `-->` or `--!>`; an unclosed one runs to the end), then every `<` that starts `<!` becomes `‹`.
 * With no `<!` in the output, no HTML comment and no FORGE marker can open, whatever the input nesting. Pack text is
 * posted back in a trusted bot comment, so this is the guarantee that matters.
 */
export function noComments(s, repl = "") {
  const t = String(s ?? "");
  let out = "", i = 0;
  for (;;) {
    const a = t.indexOf("<!--", i);
    if (a < 0) { out += t.slice(i); break; }
    out += t.slice(i, a) + repl;
    const ends = [[t.indexOf("-->", a + 4), 3], [t.indexOf("--!>", a + 4), 4]].filter(([k]) => k >= 0).sort((x, y) => x[0] - y[0]);
    if (!ends.length) break;
    i = ends[0][0] + ends[0][1];
  }
  return out.replace(/<(?=!)/g, "\u2039");
}
/** Builder-written markdown is untrusted: drop any FORGE marker comment (even unterminated ones) and normalise newlines. */
export function sanitizeMd(md) {
  return String(md ?? "").replace(/\r\n/g, "\n").replace(/<!--\s*FORGE:[\s\S]*?(?:-->|$)/gi, "").trim();
}
/** Cap a whole comment (marker lines included) at `max` chars, noting the truncation. */
export function capComment(body, max = MAX_COMMENT_CHARS) {
  const s = String(body);
  if (s.length <= max) return s;
  const note = "\n\n_[truncated: comment exceeded the size cap]_";
  return s.slice(0, max - note.length) + note;
}
/**
 * #4297/#4316: the one evidence text for a recovery that did not merge (lane, settle and batch-exit relabel). `attempt` 0 is
 * the first lane; the detail is its first line capped at 300 chars unless `full`. `queued` (the attempt that never launched)
 * adds why the batch stopped before it.
 */
export function recoveryEvidence({ code, attempt, outcome, resultCode, detail, full = false, queued = 0, cause = "", recoveryMax = 0 }) {
  const how = attempt ? `Recovery pass for \`${code}\` (attempt ${attempt}) did not merge` : "The lane did not merge";
  const d = String(detail ?? "").trim();
  const shown = full ? d : d.split("\n")[0].slice(0, 300);
  const head = `${how}: it ended \`${outcome ?? "needs-human"}\`${resultCode ? ` (\`${resultCode}\`)` : ""}${shown ? `: ${shown}` : ""}`;
  return queued ? `${head}\n\nRecovery attempt ${queued}/${recoveryMax || queued} for \`${code}\` was queued, but the batch stopped (${cause}) before it launched. The issue stays \`needs-human\`.`
    : `${head}. The issue stays \`needs-human\`.`;
}
const usable = (md) => sanitizeMd(md).replace(/\s+/g, " ").length >= 20;

/** Text of the `### heading` section (up to the next heading), or "". */
export function section(md, heading) {
  const s = sanitizeMd(md);
  const re = new RegExp(`^#{2,4}\\s*${heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "im");
  const m = re.exec(s);
  if (!m) return "";
  const rest = s.slice(m.index + m[0].length);
  const next = /^#{2,4}\s/m.exec(rest);
  return (next ? rest.slice(0, next.index) : rest).trim();
}

const VERDICTS = { fixed: "CONFIRMED", "already-fixed": "ALREADY-FIXED", invalid: "INVALID", blocked: "BLOCKED" };

// ---- fallbacks rendered from result.json fields ----
function investigationFallback(r) {
  const x = norm(r);
  return `**Verdict**: ${VERDICTS[x.status] ?? NR}\n**Confidence**: ${NR}\n**Severity**: ${NR}\n**Task Type**: ${NR}\n\n### What Was Claimed\n${NR}\n\n### What We Found\n${bullets(x.evidence)}\n\n### Root Cause\n${line(x.root_cause)}\n\n### Affected Files\n${bullets(objs(x.changes, "file").map((c) => `${c.file ?? ""}${c.change ? `: ${c.change}` : ""}`))}\n\n### Sibling Sweep\n${bullets(x.sibling_sites_checked)}\n\n### History\n${NR}\n\n### Recommendation\n${line(x.summary)}\n\n### Related Issues\n${NR}`;
}
function planFallback(r, gitFiles) {
  const x = norm(r);
  const rows = objs(x.changes, "file");
  const files = rows.length ? rows : gitFiles.map((file) => ({ file }));
  const table = files.length ? ["| File | Change | Why |", "| --- | --- | --- |", ...files.map((c) => `| ${cell(c.file)} | ${cell(c.change)} | ${cell(c.why)} |`)].join("\n") : NR;
  return `### Approach\n${line(x.approach ?? x.summary)}\n\n### Deliverables\n${table}\n\n### Acceptance Criteria\n${NR}\n\n### Implementation Order\n${NR}\n\n### Out of Scope\n${NR}\n\n### Risk Assessment\n${bullets(x.risks)}`;
}
export function verification(r) {
  const rows = objs(norm(r).tests, "command");
  if (!rows.length) return NR;
  return rows.map((t) => `- \`${line(t.command).replace(/`/g, "'")}\`: ${line(t.result)}; fails without fix: ${t.fails_without_fix === true ? "yes" : t.fails_without_fix === false ? "no" : "unknown"}`).join("\n");
}
function implementationFallback(r, gitFiles) {
  const x = norm(r);
  const rows = objs(x.changes, "file");
  const changes = rows.length ? rows.map((c) => `- ${line(c.file)}: ${line(c.change)}`).join("\n") : bullets(gitFiles);
  return `### Approach\n${line(x.approach ?? x.summary)}\n\n### Changes\n${changes}\n\n### Acceptance Criteria Status\n${NR}\n\n### Verification\n${verification(r)}\n\n### Notes\n${bullets([...arr(x.risks), ...arr(x.follow_ups)])}`;
}

// ---- stage comments ----
export function renderInvestigation(md, result) {
  return `## Investigation Report\n${usable(md) ? sanitizeMd(md) : investigationFallback(result)}`;
}
export function renderPlan(md, result, gitFiles = []) {
  return `## Implementation Plan\n${usable(md) ? sanitizeMd(md) : planFallback(result, gitFiles)}`;
}
export function renderImplementation(md, result, { branch, files = [] } = {}) {
  return `## Implementation Complete\n**Branch:** \`${branch ?? NR}\`\n**Files changed:**\n${bullets(files.map((f) => `\`${f}\``))}\n\n${usable(md) ? sanitizeMd(md) : implementationFallback(result, files)}`;
}

/** Builder/reviewer text in a comment: `<` escaped so it can never open an HTML or FORGE marker comment. */
const esc = (v) => cell(v).replace(/</g, "&lt;");
const escl = (v) => line(v).replace(/</g, "&lt;");
/** Canonical contract JSON: stable, and `<` escaped so builder text can never open an HTML/FORGE comment. */
export const contractJson = (c) => JSON.stringify(c, null, 1).replace(/</g, "\\u003c");
// #4265: an optional ", issue S" records the hash of the issue scope (conformance.mjs scopeText) the contract was planned from.
// #5811: an optional ", base B" records the lane base it was planned against (a recovery reuses it only on the same base).
const CONTRACT_BLOCK_RE = /<summary>contract\.json \(sha256 ([0-9a-f]{12})(?:, issue ([0-9a-f]{12}))?(?:, base ([\w./-]+))?\)<\/summary>\s*```json\n([\s\S]*?)\n```/;

/** FORGE:CONTRACT body: readable tables plus the frozen JSON and its hash (read back on a rerun). */
export function renderContract(c, hash, { compact = false, scope = null, base = null } = {}) {
  const json = `<details><summary>contract.json (sha256 ${hash}${scope ? `, issue ${scope}` : ""}${scope && base && /^[\w./-]+$/.test(base) ? `, base ${base}` : ""})</summary>\n\n\`\`\`json\n${contractJson(c)}\n\`\`\`\n</details>`;
  if (compact) return `## Builder Contract (frozen \`${hash}\`)\n\n${c.requirements.length} requirement(s), ${(c.deliverables ?? []).length} deliverable(s); the tables are omitted because the contract is large.\n\n${json}`;
  const disp = (r) => `${r.disposition === "post-deploy" && /\[type:(?:e2e|manual)\]/i.test(String(r.quote ?? "")) ? "post-deploy, transferred to the epic (not met)" : r.disposition}${r.verify === "out_of_band" ? `, verified out of band${r.evidence ? ` (${escl(r.evidence)})` : ""}` : ""}${r.tracked ? ` → ${r.tracked}` : ["defer", "post-deploy"].includes(r.disposition) ? " (filed after review accepts it)" : ""}${r.why ? ` (${escl(r.why)})` : ""}`;
  const req = c.requirements.map((r) => `| ${esc(r.id)} | ${esc(r.quote)} | ${esc(disp(r))} |`).join("\n");
  const del = (c.deliverables ?? []).map((d) => `| ${esc(d.id)} | \`${esc(d.path)}\` | ${esc(d.change)} | ${esc((d.requirements ?? []).join(", "))} |`).join("\n");
  const dec = Array.isArray(c.decisions) && c.decisions.length // forge#4165: decision provenance
    ? `\n\n### Decisions\n| Id | Choice | Justification | Source |\n| --- | --- | --- | --- |\n${c.decisions.map((k) => `| ${esc(k?.id)} | ${esc(k?.choice)} | ${esc(k?.justification)} | ${esc(k?.source)} |`).join("\n")}` : "";
  const tp = Array.isArray(c.test_plan) && c.test_plan.length // #5445: the frozen test plan
    ? `\n\n### Test plan\n| Requirement | Proof | Level | Repro | Regression | Env | Command |\n| --- | --- | --- | --- | --- | --- | --- |\n${c.test_plan.map((t) => `| ${esc(t?.requirement)} | ${esc(t?.proof)} | ${esc(t?.level)} | ${esc(/^no-repro$/i.test(String(t?.repro ?? "").trim()) ? `no-repro: ${t?.reason ?? ""}` : t?.repro)} | ${esc(Array.isArray(t?.regression) ? t.regression.join("; ") : t?.regression)} | ${esc(Array.isArray(t?.env) ? t.env.join("; ") : t?.env)} | \`${esc(t?.command).replace(/`/g, "'")}\` |`).join("\n")}` : "";
  return `## Builder Contract (frozen \`${hash}\`)\n\n### Requirements\n| Id | From the issue | Disposition |\n| --- | --- | --- |\n${req}\n\n### Deliverables\n${del ? `| Id | Path | Change | Requirements |\n| --- | --- | --- | --- |\n${del}` : "None."}\n\n### Preserve\n${(c.preserve ?? []).map((p) => `- ${escl(p.id)}: ${escl(p.what)}`).join("\n") || "None."}\n\n### Validate\n${(c.validate ?? []).map((v) => `- ${escl(v.id)}: \`${escl(v.command).replace(/`/g, "'")}\``).join("\n") || NR}${tp}${dec}\n\n${json}`;
}
/** {contract, hash, scope, base, text} from a FORGE:CONTRACT comment body (scope null pre-#4265, base null pre-#5811), or null. */
export function parseContractComment(body) {
  const m = CONTRACT_BLOCK_RE.exec(String(body ?? ""));
  if (!m) return null;
  try { return { hash: m[1], scope: m[2] ?? null, base: m[3] ?? null, text: m[4], contract: JSON.parse(m[4]) }; } catch { return null; }
}

/** Typed amendments, posted visibly before review. */
export function renderAmendments(applied, filed = {}, state = null) {
  const block = state ? `\n\n<!-- FORGE:AMENDMENT-STATE ${JSON.stringify(state).replace(/</g, "\\u003c").replace(/>/g, "\\u003e")} -->` : "";
  return `## Contract Amendments\n| Kind | Target | Why |\n| --- | --- | --- |\n${applied.map((a) => `| ${esc(a.kind)} | ${esc(a.target)}${filed[a.target] ? ` → ${filed[a.target]}` : ""} | ${esc(a.why)} |`).join("\n")}${block}`;
}

/** #4899: the raw amendments a FORGE:AMENDMENT comment carries, `{contract, amendments}` (contract = frozen hash), or null. */
export function parseAmendmentsComment(body) {
  const m = /<!-- FORGE:AMENDMENT-STATE (.*?) --!?>/.exec(String(body ?? ""));
  if (!m) return null;
  try { const j = JSON.parse(m[1]); return typeof j?.contract === "string" && Array.isArray(j.amendments) ? j : null; } catch { return null; }
}

/** FORGE:REVIEW for a conforming change: the engine-computed verdict and the reviewer's rows. */
/** #5449: the Test adequacy table (rows from testadequacy.mjs), or "" without rows. */
export function renderTestAdequacy(rows) {
  if (!rows?.length) return "";
  const body = rows.map((r) => `| ${esc(r.id)} | ${esc(r.planned)} | ${esc(r.test)} | ${esc(r.level)} | ${esc(r.redgreen)} | ${esc(r.mutation)} | ${esc(r.regression)} | ${esc(r.verdict === "weak" ? `weak (${r.reason})` : r.verdict)} |`).join("\n");
  return `\n\n**Test adequacy**\n| Requirement | Planned proof | Test written | Level | Red→green | Mutation | Regression set | Verdict |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n${body}`;
}

export function renderReview(rv, contract, adequacy = null) {
  const rows = contract.requirements.map((r) => {
    const x = (rv.requirements ?? []).find((y) => y.id === r.id) ?? {};
    if (r.disposition === "guidance") return `| ${esc(r.id)} | ${esc(`guidance (non-binding): ${r.why ?? ""}`)} | ${esc(x.note || x.evidence)} |  |`; // #5750: stance and reason
    const oob = r.verify === "out_of_band" ? ` (out of band${r.evidence ? `: ${r.evidence}` : ""})` : "";
    return `| ${esc(r.id)} | ${oob ? esc(`${x.status ?? ""}${oob}`) : esc(x.status)}${r.tracked ? ` (tracked ${r.tracked})` : ""} | ${esc(x.evidence)} | ${esc(x.validated_by)} |`;
  }).join("\n");
  const guidance = contract.requirements.filter((r) => r.disposition === "guidance");
  const guide = new Set(guidance.map((r) => r.id)), guideQuotes = new Set(guidance.map((r) => r.quote));
  // #5750: guidance rows are non-binding, so they are not counted as covered issue requirements (matched by contract_ids, else by quote)
  const isGuide = (c) => c.guidance === true || (Array.isArray(c.contract_ids) && c.contract_ids.length ? c.contract_ids.every((id) => guide.has(id)) : guideQuotes.has(c.quote));
  const cov = (rv.issue_coverage ?? []).filter((c) => !isGuide(c));
  return `## Conformance Review\n**Verdict:** CONFORMS (computed by the engine from the rows below)\n\n| Requirement | Status | Evidence | Validated by |\n| --- | --- | --- | --- |\n${rows}\n\n**Issue coverage:** ${cov.filter((c) => c.status === "covered").length}/${cov.length} issue requirement(s) covered by the contract\n**Scope:** ${(rv.scope ?? []).map((s) => `\`${escl(s.file)}\` ← ${escl(s.authorized_by)}`).join(", ") || NR}\n**Preserve:** ${(rv.preserve ?? []).map((p) => `${escl(p.id)} ${escl(p.status)}`).join(", ") || "none"}\n**Regressions:** none${renderTestAdequacy(adequacy)}\n\n**Notes:** ${escl(rv.summary)}`;
}

/** FORGE:REVIEW in shadow mode: what the enforced gate would have done, without enforcing it. */
export function renderShadowReview({ would, failures = [], review, contract, degraded = null, adequacy = null }) {
  const head = would === "conforms" ? "would PASS" : `would BLOCK (${escl(would)})`;
  const rows = review ? `\n\n${renderReview(review, contract, adequacy).split("\n").slice(2).join("\n")}` : "";
  const fl = failures.length ? `\n\n**What the enforced gate would have flagged:**\n${failures.slice(0, 30).map((f) => `- \`${escl(f.code)}\`: ${escl(f.detail)}`).join("\n")}` : "";
  const dg = degraded ? `\n\n**Review degraded:** the review stayed incomplete after the targeted re-ask; merged with label \`review-degraded\`, follow-up ${escl(degraded)}.` : "";
  return `## Conformance Review (shadow mode: not enforced)\n**Gate verdict:** ${head}. In shadow mode a requirement not implemented (found by the review or the precheck), a regression, or a review without complete rows blocks; accepted deferrals are filed as follow-ups.${fl}${dg}${rows}`;
}

// ---- PR body ----
export function renderPrBody({ issue, investigation, contract, implementation, result, gitFiles = [], tracked = [], visual = "", closes = true }) {
  const root = section(investigation, "Root Cause") || line(norm(result).root_cause);
  const dels = contract?.deliverables ?? [];
  const deliver = dels.length ? ["| File | Change | Requirements |", "| --- | --- | --- |", ...dels.map((d) => `| ${esc(d.path)} | ${esc(d.change)} | ${esc((d.requirements ?? []).join(", "))} |`)].join("\n")
    : planFallback(result, gitFiles).split("### Deliverables\n")[1].split("\n\n### ")[0];
  const verify = section(implementation, "Verification") || verification(result);
  const remaining = tracked.length ? `\n\n## Remaining work tracked\n${tracked.map((t) => `- ${t}`).join("\n")}` : "";
  // #4404: requirements measured outside the lane; the change delivers their instrumentation, the named job the result
  const oob = (contract?.requirements ?? []).filter((r) => r?.verify === "out_of_band");
  const outOfBand = oob.length ? `\n\n## Verified out of band\n${oob.map((r) => `- ${escl(r.id)}: ${escl(r.quote)} (job ${r.evidence ? `\`${escl(r.evidence).replace(/`/g, "'")}\`` : "not named"})`).join("\n")}` : "";
  return `## Root cause\n${root}\n\n## Deliverables\n${deliver}\n\n## Verification\n${verify}${remaining}${outOfBand}${visual ? `\n\n${visual}` : visualSection(implementation)}\n\n${closes ? "Closes" : "Refs"} #${issue}`;
}

// ---- trajectory ----
/**
 * forge#4165: the merged change's structure delta as a compact table, or "" without one. `s` is the STRUCTURE_DELTA
 * record built at merge: deps_added [{from,to,manifest}], new_edges [{from,to,file}], removed_edges [{from,to}],
 * top_growth [{file,lines}], decisions [{id,source}].
 */
export function renderStructure(s) {
  if (!s || typeof s !== "object") return "";
  const list = (v, fn) => (Array.isArray(v) && v.length ? v.slice(0, 10).map(fn).join(", ") + (v.length > 10 ? `, +${v.length - 10} more` : "") : "none");
  const rows = [
    ["Package deps added", list(s.deps_added, (e) => `${e.from} → ${e.to}${e.manifest ? ` (${e.manifest})` : ""}`)],
    ["Import edges added", list(s.new_edges, (e) => `${e.from} → ${e.to}${e.file ? ` (${e.file})` : ""}`)],
    ["Import edges removed", list(s.removed_edges, (e) => `${e.from} → ${e.to}`)],
    ["Top growth", list(s.top_growth, (g) => `${g.file} +${g.lines}`)],
    ["Decision sources", list(s.decisions, (k) => `${k.id} ${k.source}`)],
  ];
  return `**Structure**\n| Delta | Value |\n| --- | --- |\n${rows.map(([k, v]) => `| ${k} | ${esc(v)} |`).join("\n")}\n\n`;
}
/** #5447: `N declared, N ran, N red→green, N skipped(reason)`. */
const testsCell = (t) => `${t.declared} declared, ${t.ran} ran, ${t.redGreen} red→green, ${t.skipped?.length ?? 0} skipped${t.skipped?.length ? `(${[...new Set(t.skipped.map((s) => s.reason))].join(", ")})` : ""}`;
export function renderTrajectory(T) {
  const rows = [["Validate", T.validate], ["Plan", T.plan], ["Implement", T.implement], ...(T.verify ? [["Verify", T.verify]] : []), ...(T.tests ? [["Tests", testsCell(T.tests)]] : []), ["Review", T.review], ["PR", T.pr], ["Base Sync", T.baseSync ?? "not needed"], ["Merge", T.merge], ["Close", T.close]];
  const cellPair = (v) => {
    const [res, notes] = Array.isArray(v) ? v : [v, ""];
    return `${cell(res ?? "not reached")} | ${notes ? cell(notes) : "-"}`;
  };
  return `## Pipeline Trajectory — #${T.issue}\n\n| Phase | Result | Notes |\n| --- | --- | --- |\n${rows.map(([p, v]) => `| ${p} | ${cellPair(v)} |`).join("\n")}\n\n${renderStructure(T.structure)}**Decisions**\n${(T.decisions ?? []).length ? T.decisions.map((d) => `- ${line(d)}`).join("\n") : "- none"}\n\n**Anomalies**\n${(T.anomalies ?? []).length ? T.anomalies.map((d) => `- ${line(d)}`).join("\n") : "- none"}\n\n${T.usage ? `_${T.usage}_` : ""}`;
}
