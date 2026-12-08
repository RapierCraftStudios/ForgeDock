// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Scheduled post-deploy rollup runner (#6716, #6712 V4). `sweepRollups` visits every open, trusted post-deploy rollup
 * (`<!-- FORGE:POSTDEPLOY_ROLLUP: <lane> -->`) and works each unticked item by its `[check:<id>]` and `due:YYYY-MM-DD`
 * (set when the item was deferred): not yet due -> left; no runnable check on the default branch -> listed in the summary,
 * never skipped silently; pass -> ticked with the numbers; miss -> one follow-up issue with the numbers (deduped per
 * rollup and check by `FORGE:ROLLUP_MISS`); timeout, or a check that cannot run -> ticked `stale: <reason>`. One summary comment
 * (`FORGE:ROLLUP_RUN`) per rollup per run; the rollup closes when every box is ticked. Commands come only from the checks
 * file on the default branch (postdeploy-check.mjs); no model call. Run by schedd's timer (daily gate) and `probe --due`.
 */
import { resolveDefaultBranch, readProbeConfig, OUTPUT_TAIL } from "./probe.mjs";
import { checksAt, itemStates, runNamedChecks, tickItemAt, CHECKS_FILE } from "./postdeploy-check.mjs";
import { isTrustedIssueComment } from "./prefilter.mjs";
import { listAssociations } from "./gh-assoc.mjs";
import { stampBody } from "./origin-stamp.mjs";

export const ROLLUP_RUN_MARKER = "FORGE:ROLLUP_RUN";
export const ROLLUP_MISS_MARKER = "FORGE:ROLLUP_MISS";
export const DAILY_MS = 20 * 3600e3;
const oneLine = (s, n = 200) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n) || "(no output)";
const day = (ms) => new Date(ms).toISOString().slice(0, 10);

/** The open trusted rollup issues of the repo, lowest number first. */
async function listRollups({ repo, io }) {
  const found = JSON.parse(String(await io.gh(["issue", "list", "-R", repo, "--state", "open", "--search", '"FORGE:POSTDEPLOY_ROLLUP" in:body', "--limit", "50", "--json", "number,body,author,comments"])));
  const assoc = await listAssociations(io.gh, repo); // #4859: authorAssociation comes from REST, not gh --json
  return (Array.isArray(found) ? found : []).map((i) => ({ ...i, authorAssociation: assoc.get(i?.number) })).filter((i) => /<!--\s*FORGE:POSTDEPLOY_ROLLUP:/.test(String(i?.body ?? "")) && isTrustedIssueComment(i)).sort((a, b) => a.number - b.number);
}

/** An existing miss issue (any state) of this rollup and check, so reruns never file a second one. */
async function findMiss({ repo, io, rollup, id }) {
  const m = `<!-- ${ROLLUP_MISS_MARKER} rollup=${rollup} check=${id} -->`;
  const found = JSON.parse(String(await io.gh(["issue", "list", "-R", repo, "--state", "all", "--search", `"${ROLLUP_MISS_MARKER}" in:body`, "--limit", "50", "--json", "number,body"])));
  return (Array.isArray(found) ? found : []).find((i) => String(i?.body ?? "").includes(m))?.number ?? null;
}

async function fileMiss({ repo, io, rollup, id, r, def }) {
  const body = `<!-- ${ROLLUP_MISS_MARKER} rollup=${rollup} check=${id} -->\nPost-deploy check \`${id}\` missed on \`${def}\` (exit ${r.exit}). Rollup: #${rollup}.\n\nNumbers: ${oneLine(r.output, 400)}\n\n\`\`\`\n${String(r.output ?? "").trim().slice(-OUTPUT_TAIL) || "(no output)"}\n\`\`\``.replace(/```\n([\s\S]*?)```/, (_, o) => `\`\`\`\n${o.replace(/```/g, "'''")}\`\`\``);
  const title = `Post-deploy measurement missed: ${id} (rollup #${rollup})`;
  const create = (extra) => io.gh(["issue", "create", "-R", repo, "--title", title, "--body", stampBody(body, "rollup-runner"), ...extra]);
  try { return String(await create(["--label", "followup:engineering"])).trim(); } catch { return String(await create([])).trim(); }
}

async function runOne({ iss, repo, def, checks, cwd, io, now, dryRun, config, env, spawn }) {
  const states = itemStates(iss.body);
  const todo = states.map((t, index) => ({ ...t, index })).filter((t) => !t.done);
  const row = { issue: iss.number, ticked: [], missed: [], stale: [], noCheck: [], notDue: [], closed: false };
  const runnable = [];
  for (const t of todo) {
    if (!t.id || !checks[t.id]) row.noCheck.push(t);
    else if (t.dueMs != null && t.dueMs > now) row.notDue.push(t);
    else runnable.push(t);
  }
  if (dryRun) return { ...row, dryRun: true };
  const results = new Map((runnable.length ? await runNamedChecks({ ids: runnable.map((t) => t.id), checks, cwd, config, env, spawn }) : []).map((r) => [r.id, r]));
  let body = String(iss.body ?? "");
  const missed = new Map();
  for (const t of runnable) {
    const r = results.get(t.id);
    if (r.result === "pass") { body = tickItemAt(body, t.index, `measured ${day(now)}: ${oneLine(r.output)}`); row.ticked.push({ ...t, numbers: oneLine(r.output) }); }
    else if (r.exit == null) { body = tickItemAt(body, t.index, `stale: check ${t.id} timed out on ${day(now)}`); row.stale.push({ ...t, reason: "check timed out" }); }
    else {
      if (!missed.has(t.id)) {
        let n = null;
        try { n = await findMiss({ repo, io, rollup: iss.number, id: t.id }); if (n == null) n = await fileMiss({ repo, io, rollup: iss.number, id: t.id, r, def }); } catch (e) { n = `not filed: ${String(e?.message ?? e).slice(0, 80)}`; }
        missed.set(t.id, n);
      }
      row.missed.push({ ...t, numbers: oneLine(r.output), filed: missed.get(t.id) });
    }
  }
  if (body !== String(iss.body ?? "")) await io.gh(["issue", "edit", String(iss.number), "-R", repo, "--body", body]);
  const left = itemStates(body).filter((t) => !t.done).length;
  const lines = [
    `<!-- ${ROLLUP_RUN_MARKER} -->`, `## Post-deploy rollup run ${day(now)} on \`${def}\``,
    `ticked ${row.ticked.length}, missed ${row.missed.length}, stale ${row.stale.length}, not due ${row.notDue.length}, no runnable check ${row.noCheck.length}; ${left} item(s) left.`,
    ...row.ticked.map((t) => `- ✅ \`${t.id}\`: ${t.numbers}`),
    ...row.missed.map((t) => `- ❌ \`${t.id}\`: ${t.numbers} (follow-up ${t.filed})`),
    ...row.stale.map((t) => `- stale \`${t.id}\`: ${t.reason}`),
    ...row.notDue.map((t) => `- not due \`${t.id}\` until ${day(t.dueMs)}`),
    ...row.noCheck.map((t) => `- no runnable check: ${oneLine(t.text, 120)} (needs \`[check:<id>]\` in \`${CHECKS_FILE}\` on \`${def}\`)`),
  ];
  await io.gh(["issue", "comment", String(iss.number), "-R", repo, "--body", lines.join("\n")]);
  if (!left && states.length) { await io.gh(["issue", "close", String(iss.number), "-R", repo, "--reason", "completed"]); row.closed = true; }
  return row;
}

/**
 * Run the due checks of every open rollup. `minIntervalMs` > 0 skips a rollup whose last summary is newer (the daily gate);
 * `probe --due` passes 0 (post-release). Never throws per rollup: an error is an `error` row.
 */
export async function sweepRollups({ repo, cwd = process.cwd(), io, dryRun = false, now = () => Date.now(), config = readProbeConfig(cwd), env = process.env, spawn, minIntervalMs = 0 } = {}) {
  const rollups = await listRollups({ repo, io });
  if (!rollups.length) return [];
  const def = await resolveDefaultBranch({ repo, io, cwd });
  if (!def) throw new Error("no default branch");
  try { await io.git(["fetch", "origin", def], { cwd }); } catch { /* offline: the local ref */ }
  const checks = await checksAt(io.git, [`origin/${def}`], cwd);
  const rows = [];
  for (const iss of rollups) {
    const last = (iss.comments ?? []).filter((c) => String(c?.body ?? "").includes(`<!-- ${ROLLUP_RUN_MARKER} -->`) && isTrustedIssueComment(c)).map((c) => Date.parse(c.createdAt ?? c.created_at)).filter(Number.isFinite).sort((a, b) => b - a)[0];
    if (minIntervalMs > 0 && last != null && now() - last < minIntervalMs) { rows.push({ issue: iss.number, skipped: "ran recently" }); continue; }
    try { rows.push(await runOne({ iss, repo, def, checks, cwd, io, now: now(), dryRun, config, env, spawn })); } catch (e) { rows.push({ issue: iss.number, error: String(e?.message ?? e).slice(0, 160) }); }
  }
  return rows;
}

/** One line, e.g. `rollups: #5296 ticked 2 missed 1 stale 0 no-check 3 closed`; "" when none. */
export function formatRollupSummary(rows) {
  return (rows ?? []).map((r) => r.error ? `#${r.issue} error (${r.error})` : r.skipped ? `#${r.issue} skipped (${r.skipped})`
    : `#${r.issue} ticked ${r.ticked.length} missed ${r.missed.length} stale ${r.stale.length} not-due ${r.notDue.length} no-check ${r.noCheck.length}${r.closed ? " closed" : ""}`).join("; ");
}
