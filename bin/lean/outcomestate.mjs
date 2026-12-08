// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6654 (#6159 G3): outcome state on a merged outcome-class issue. An outcome-class issue is one naming a post-deploy check
 * (`[check:<id>]`) whose entry in .forge/post-deploy-checks.json carries a metric baseline ({metric, value, better}).
 * `bindOutcome` (at merge, after the close) labels it `outcome:pending` and records the check id and baseline in a FORGE:OUTCOME
 * comment; an issue with no bound baseline check stays unstated. `evaluateOutcomes` (run by sweepDue on the post-deploy schedule,
 * read-only, no lane, no model call) runs the check from the default branch and sets `outcome:met` or `outcome:missed` with the
 * numbers (baseline, observed, window). A miss files at most one follow-up (reused on re-evaluation) naming the original issue; a
 * pending issue past its window with no data is reported `unknown` and left pending. Closing behaviour on merge is unchanged.
 */
import { CHECKS_FILE, itemCheckIds, runNamedChecks } from "./postdeploy-check.mjs";
import { rawChecksAt } from "./outcomeevidence.mjs";
import { parseMinAge, isTrustedIssueComment } from "./prefilter.mjs";
import { stampBody } from "./origin-stamp.mjs";
import { verdict } from "./outcomecheck.mjs";

export const OUTCOME_MARKER = "FORGE:OUTCOME";
export const OUTCOME_MISS_MARKER = "FORGE:OUTCOME_MISS";
export const OUTCOME_LABELS = Object.freeze({ pending: "outcome:pending", met: "outcome:met", missed: "outcome:missed" });
export const AWAITING_OUTCOME_LABEL = "workflow:awaiting-outcome"; // #6739
export const DEFAULT_WINDOW_MS = 7 * 24 * 3600e3;
const BETTER = ["higher", "lower"];
const numOf = (v) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);
const COLORS = { pending: "FEF2C0", met: "0E8A16", missed: "B60205" };

/** The FORGE:OUTCOME record of a comment body ({state, check, metric, baseline, better, at, window_ms, ...}), or null. */
export function outcomeRecord(body) {
  const text = String(body ?? "");
  if (!text.includes(`<!-- ${OUTCOME_MARKER} -->`)) return null;
  const line = text.split("\n").find((l) => /^\s*\{.*"state"/.test(l));
  try {
    const j = JSON.parse(line.trim());
    return j && OUTCOME_LABELS[j.state] && typeof j.check === "string" ? j : null;
  } catch { return null; }
}

/** The bound baseline check of an issue body: `{id, metric, baseline, better, windowMs}` or null (no check, no metric baseline). */
export async function boundCheck({ body, git, refs, cwd }) {
  const ids = itemCheckIds(body).filter(Boolean);
  if (!ids.length || !refs?.length) return null;
  const raw = await rawChecksAt((a) => git(a, { cwd }), refs);
  for (const id of ids) {
    const b = raw[id]?.baseline;
    if (!b || typeof b.metric !== "string" || !b.metric.trim() || !Number.isFinite(numOf(b.value)) || (b.better !== undefined && !BETTER.includes(b.better))) continue;
    const win = raw[id].for == null ? null : parseMinAge(raw[id].for);
    return { id, metric: b.metric.trim(), baseline: numOf(b.value), better: b.better ?? "higher", windowMs: win ?? DEFAULT_WINDOW_MS };
  }
  return null;
}

const record = (state, extra) => `<!-- ${OUTCOME_MARKER} -->\n## Outcome: ${state}\n${JSON.stringify({ state, ...extra })}\n`;

async function setLabel({ gh, repo, issue, state, remove = [] }) {
  const edit = () => gh(["issue", "edit", String(issue), "-R", repo, "--add-label", OUTCOME_LABELS[state], ...remove.flatMap((r) => ["--remove-label", OUTCOME_LABELS[r]])]);
  try { await edit(); } catch {
    try { await gh(["label", "create", OUTCOME_LABELS[state], "-R", repo, "--force", "--color", COLORS[state], "--description", `Outcome of a merged outcome-class issue (${state}). Managed by ForgeDock.`]); await edit(); } catch { /* the FORGE:OUTCOME record still shows it */ }
  }
}

/** At merge: bind `outcome:pending` when the issue names a check with a metric baseline. Best effort; returns the bound check or null. */
export async function bindOutcome({ gh, git, repo, issue, def, cwd = process.cwd(), now = () => Date.now() }) {
  try {
    if (!git || !def) return null;
    const iss = JSON.parse(String(await gh(["issue", "view", String(issue), "-R", repo, "--json", "body,comments"])));
    if ((iss.comments ?? []).some((c) => outcomeRecord(c?.body))) return null; // already bound
    const b = await boundCheck({ body: iss.body, git, refs: [`origin/${def}`], cwd });
    if (!b) return null;
    const rec = { check: b.id, metric: b.metric, baseline: b.baseline, better: b.better, window_ms: b.windowMs, at: new Date(now()).toISOString() };
    await gh(["issue", "comment", String(issue), "-R", repo, "--body", `${record("pending", rec)}\nBound to post-deploy check \`${b.id}\` (${CHECKS_FILE}); evaluated after deploy.`]);
    await setLabel({ gh, repo, issue, state: "pending" });
    return b;
  } catch { return null; }
}

/** The last number printed by a metric check (its observed value), or null. */
export const observedOf = (output) => {
  const m = [...String(output ?? "").matchAll(/-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi)].pop();
  return m ? Number(m[0]) : null;
};
const improved = (observed, baseline, better) => (better === "lower" ? observed < baseline : observed > baseline);

async function findMiss(io, repo, issue, check) {
  const found = JSON.parse(String(await io.gh(["issue", "list", "-R", repo, "--state", "all", "--search", `"${OUTCOME_MISS_MARKER}" "Outcome of: #${issue}" in:body`, "--limit", "30", "--json", "number,body"])));
  const hit = (Array.isArray(found) ? found : []).find((i) => {
    const b = String(i?.body ?? "");
    return b.includes(`<!-- ${OUTCOME_MISS_MARKER} -->`) && new RegExp(`Outcome of: #${issue}(?!\\d)`).test(b) && b.includes(`Check: \`${check}\``);
  });
  return hit ? String(hit.number) : null;
}


const trustedRecs = (comments) => (comments ?? []).filter((c) => isTrustedIssueComment(c)).map((c) => outcomeRecord(c?.body)).filter(Boolean);

/**
 * #6739: at merge, bind an issue's own `## Outcome` check (`decl` from outcomecheck.parseOutcomeSection): the issue stays open under
 * `workflow:awaiting-outcome` and a FORGE:OUTCOME pending record carries the command, target, window and the prior attempts (the
 * PRs and observed numbers of earlier missed rounds). Best effort; returns the record or null.
 */
export async function bindDeclared({ gh, repo, issue, decl, pr = null, authorTrusted = false, now = () => Date.now() }) {
  try {
    if (!decl?.run || authorTrusted !== true) return null; // #6756: the run command is issue text; only a trusted author's section may become a runnable record
    const iss = JSON.parse(String(await gh(["issue", "view", String(issue), "-R", repo, "--json", "comments"])));
    const recs = trustedRecs(iss.comments);
    if (recs.length && recs[recs.length - 1].state === "pending") return null; // already awaiting
    const attempts = [...(recs.filter((r) => r.declared).pop()?.attempts ?? []), ...(recs.length && recs[recs.length - 1].declared && recs[recs.length - 1].state === "missed" ? [{ pr: recs[recs.length - 1].pr ?? null, observed: recs[recs.length - 1].observed }] : [])];
    const rec = { check: "declared", declared: true, run: decl.run, threshold: decl.threshold, window_ms: decl.windowMs, pr, attempts, at: new Date(now()).toISOString() };
    await gh(["issue", "comment", String(issue), "-R", repo, "--body", `${record("pending", rec)}\nMerged${pr ? ` by PR #${pr}` : ""}: the PR's part only. Awaiting the declared outcome (\`${decl.run}\` ${decl.threshold.op} ${decl.threshold.value}) after its window.`]);
    try { await gh(["issue", "edit", String(issue), "-R", repo, "--add-label", AWAITING_OUTCOME_LABEL]); } catch { /* the record shows it */ }
    return rec;
  } catch { return null; }
}

/** A declared-check issue (open, awaiting): outcome-met (closed completed) | outcome-missed (back in the lane queue) | outcome-pending | outcome-unknown. */
async function evaluateDeclared({ issue, repo, io, now, dryRun, config, env, spawn, cwd, bound, row }) {
  const boundAt = Date.parse(bound.at), windowMs = Number(bound.window_ms) || DEFAULT_WINDOW_MS;
  const expired = Number.isFinite(boundAt) && now - boundAt >= windowMs;
  if (!expired) return row("outcome-pending", "declared window still open", { check: "declared" });
  if (dryRun) return row("dry-run", "dry run: not run");
  const [r] = await runNamedChecks({ ids: ["declared"], checks: { declared: { run: String(bound.run).trim(), pass: { kind: "exit" }, timeoutS: null } }, cwd, config, env, spawn });
  const observed = r?.result === "pass" ? observedOf(r.output) : null;
  const state = verdict({ observed, threshold: bound.threshold });
  if (!state) return row("outcome-unknown", "no data from the declared check after its window", { check: "declared" });
  const t = `${bound.threshold.op} ${bound.threshold.value}`;
  const prior = (bound.attempts ?? []).map((a) => `- ${a.pr ? `PR #${a.pr}` : "earlier attempt"}: observed ${a.observed ?? "n/a"}`);
  const attempts = [...prior, `- ${bound.pr ? `PR #${bound.pr}` : "latest attempt"}: observed ${observed}`];
  const numbers = { check: "declared", declared: true, run: bound.run, threshold: bound.threshold, observed, pr: bound.pr ?? null, attempts: state === "missed" ? (bound.attempts ?? []) : undefined, window: { from: bound.at, ms: windowMs }, at: new Date(now).toISOString() };
  const text = state === "met" ? `Outcome met: observed ${observed} (target ${t}). Closing as completed.` : `Outcome missed: observed ${observed} (target ${t}). Back in the lane queue. Prior attempts:\n${attempts.join("\n")}`;
  await io.gh(["issue", "comment", String(issue), "-R", repo, "--body", `${record(state, numbers)}\n${text}`]);
  try { await io.gh(["issue", "edit", String(issue), "-R", repo, "--remove-label", AWAITING_OUTCOME_LABEL]); } catch { /* already clear */ }
  if (state === "met") await io.gh(["issue", "close", String(issue), "-R", repo, "--reason", "completed"]);
  await setLabel({ gh: io.gh, repo, issue, state, remove: ["pending"] });
  return row(`outcome-${state}`, `declared: observed ${observed} vs ${t}`, { check: "declared" });
}

/** One closed `outcome:pending` issue: skipped | not-bound | outcome-met | outcome-missed | outcome-pending | outcome-unknown | dry-run. */
export async function evaluateOne({ issue, repo, def, cwd, io, now, dryRun, config, env, spawn }) {
  const row = (outcome, detail = "", extra = {}) => ({ issue, outcome, detail, ...extra });
  const iss = JSON.parse(String(await io.gh(["issue", "view", String(issue), "-R", repo, "--json", "number,body,state,labels,comments"])));
  const recs = (iss.comments ?? []).filter((c) => isTrustedIssueComment(c)).map((c) => outcomeRecord(c?.body)).filter(Boolean);
  const last = recs[recs.length - 1];
  if (last?.declared) return last.state === "pending" ? evaluateDeclared({ issue, repo, io, now, dryRun, config, env, spawn, cwd, bound: last, row }) : row("skipped", "already evaluated"); // #6739
  const bound = recs.find((r) => r.state === "pending");
  if (!bound) return row("not-bound", "no FORGE:OUTCOME pending record");
  if (recs.some((r) => r.state === "met" || r.state === "missed")) return row("skipped", "already evaluated");
  const raw = await rawChecksAt((a) => io.git(a, { cwd }), [`origin/${def}`]);
  const entry = raw[bound.check];
  const windowMs = Number(bound.window_ms) || DEFAULT_WINDOW_MS, boundAt = Date.parse(bound.at), expired = Number.isFinite(boundAt) && now - boundAt >= windowMs;
  const window = { from: bound.at, until: Number.isFinite(boundAt) ? new Date(boundAt + windowMs).toISOString() : null, ms: windowMs };
  const unknown = () => row("outcome-unknown", `no data for ${bound.check} after its window`, { check: bound.check });
  if (!entry?.run) return expired ? unknown() : row("outcome-pending", `check ${bound.check} not on ${def}`);
  if (dryRun) return row("dry-run", "dry run: not run");
  const [r] = await runNamedChecks({ ids: [bound.check], checks: { [bound.check]: { run: String(entry.run).trim(), pass: { kind: "exit" }, timeoutS: Number(entry.timeout) > 0 ? Number(entry.timeout) : null } }, cwd, config, env, spawn });
  const observed = r?.result === "pass" ? observedOf(r.output) : null;
  if (observed == null) return expired ? unknown() : row("outcome-pending", `no data from ${bound.check} yet`, { check: bound.check });
  const state = improved(observed, bound.baseline, bound.better) ? "met" : "missed";
  const nums = { check: bound.check, metric: bound.metric, baseline: bound.baseline, observed, better: bound.better, window, at: new Date(now).toISOString() };
  let followup = null;
  if (state === "missed") {
    followup = await findMiss(io, repo, issue, bound.check);
    if (!followup) {
      const body = [`<!-- ${OUTCOME_MISS_MARKER} -->`, `The outcome of #${issue} was not met after deploy.`, "", `- Check: \`${bound.check}\``, `- Metric: ${bound.metric} (${bound.better} is better)`, `- Baseline: ${bound.baseline}`, `- Observed: ${observed}`, `- Window: ${window.from} .. ${window.until}`, `- Outcome of: #${issue}`].join("\n");
      const created = String(await io.gh(["issue", "create", "-R", repo, "--title", `Outcome missed: #${issue} (${bound.check}: ${observed} vs baseline ${bound.baseline})`, "--body", stampBody(body, "outcomestate", { parent: issue })]));
      followup = /\/issues\/(\d+)/.exec(created)?.[1] ?? null;
    }
  }
  await io.gh(["issue", "comment", String(issue), "-R", repo, "--body", `${record(state, { ...nums, followup: followup ? Number(followup) : null })}\nbaseline ${bound.baseline}, observed ${observed}, ${bound.better} is better.${followup ? ` Follow-up #${followup}.` : ""}`]);
  await setLabel({ gh: io.gh, repo, issue, state, remove: ["pending"] });
  return row(`outcome-${state}`, `${bound.check}: baseline ${bound.baseline}, observed ${observed}`, { check: bound.check, followup });
}

/** The closed `outcome:pending` issue numbers (empty when the listing fails). */
export async function pendingOutcomes({ repo, io }) {
  try {
    const found = JSON.parse(String(await io.gh(["issue", "list", "-R", repo, "--state", "closed", "--label", OUTCOME_LABELS.pending, "--limit", "100", "--json", "number"])));
    const open = JSON.parse(String(await io.gh(["issue", "list", "-R", repo, "--state", "open", "--label", AWAITING_OUTCOME_LABEL, "--limit", "100", "--json", "number"]))); // #6739
    return [...new Set([...(Array.isArray(found) ? found : []), ...(Array.isArray(open) ? open : [])].map((i) => i.number).filter(Number.isInteger))];
  } catch { return []; }
}

/** Evaluate the given closed `outcome:pending` issues. Sequential; an error is an `error` row, never a throw. */
export async function evaluateOutcomes({ issues, repo, def, cwd, io, now = Date.now(), dryRun = false, config, env, spawn }) {
  const rows = [];
  for (const issue of issues) {
    try { rows.push(await evaluateOne({ issue, repo, def, cwd, io, now, dryRun, config, env, spawn })); } catch (e) { rows.push({ issue, outcome: "error", detail: String(e?.message ?? e).slice(0, 160) }); }
  }
  return rows.filter((r) => r.outcome.startsWith("outcome-") || r.outcome === "error");
}
