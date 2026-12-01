// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Observability for the builder's in-session checks. `forgedock conformance check` and `forgedock check contract` append one
 * line per run to `.forge-lean/preflight-events.jsonl` (git-excluded, in the lane worktree); the engine reads it at hand-off,
 * copies each record into the run log as CONFORMANCE_PREFLIGHT / CONTRACT_SELFCHECK, and stamps preflight_ran / preflight_clean
 * on the lane's RUN_TERMINAL and MERGE_LEDGER so the scorecard can correlate them with rework. Pure helpers: no I/O.
 */

export const PREFLIGHT_LOG_FILE = ".forge-lean/preflight-events.jsonl";
export const PREFLIGHT_EVENT = "CONFORMANCE_PREFLIGHT";
export const CONTRACT_SELFCHECK_EVENT = "CONTRACT_SELFCHECK";
/** `forgedock check precheck`: the lane's exact precheck commands, run by the builder before hand-off. */
export const PRECHECK_SELFCHECK_EVENT = "PRECHECK_SELFCHECK";
const KINDS = new Set([PREFLIGHT_EVENT, CONTRACT_SELFCHECK_EVENT, PRECHECK_SELFCHECK_EVENT]);

/** The requirement / validate ids a finding names: an explicit reqId or id, else the leading id of its detail ("R3 ...", "validate V1 (`cmd`)"). */
export function failureIds(failures) {
  const ids = new Set();
  for (const f of Array.isArray(failures) ? failures : []) {
    const explicit = f?.reqId ?? f?.id;
    if (explicit) { ids.add(String(explicit)); continue; }
    const m = /^\s*(?:validate\s+)?([A-Za-z]{1,6}-?\d+)\b/.exec(String(f?.detail ?? ""));
    if (m) ids.add(m[1]);
  }
  return [...ids].sort();
}

/** @returns {object} the record one run appends: {event, at, ok, failing: ids, codes} */
export function preflightRecord(event, { ok, failures = [], problems = null, at = new Date().toISOString(), fingerprint = null, ran = null, failingCommands = null } = {}) {
  if (!KINDS.has(event)) throw new Error(`unknown preflight event ${event}`);
  const rec = { event, at, ok: ok === true, failing: failureIds(failures), codes: [...new Set((failures ?? []).map((f) => f?.code).filter(Boolean))].sort() };
  if (Array.isArray(problems) && problems.length) rec.problems = problems.slice(0, 20).map((p) => String(p).slice(0, 300));
  if (fingerprint) rec.fingerprint = fingerprint;
  if (Array.isArray(ran)) rec.ran = ran.slice(0, 40).map((c) => String(c).slice(0, 300));
  if (Array.isArray(failingCommands)) rec.failing_commands = failingCommands.slice(0, 20).map((c) => String(c).slice(0, 300));
  return rec;
}

/** Records from the jsonl text, oldest first; malformed lines and unknown events are skipped. */
export function parsePreflightEvents(text) {
  const out = [];
  for (const line of String(text ?? "").split("\n")) {
    if (!line.trim()) continue;
    try { const e = JSON.parse(line); if (e && KINDS.has(e.event)) out.push(e); } catch { /* skip */ }
  }
  return out;
}

/** preflight_ran: the builder ran `conformance check` at least once; preflight_clean: its LAST such run was clean. */
export function preflightSummary(events) {
  const runs = (events ?? []).filter((e) => e?.event === PREFLIGHT_EVENT);
  const last = runs.at(-1) ?? null;
  return { preflight_ran: runs.length > 0, preflight_clean: last ? last.ok === true : false, preflight_runs: runs.length };
}

/** Append one record (never throws: observability must not fail the check). */
export function appendPreflightEvent(rec, { appendFile, mkdir = null, dir = null }) {
  try { if (mkdir && dir) mkdir(dir); appendFile(`${JSON.stringify(rec)}\n`); return true; } catch { return false; }
}

/** precheck_preflight_ran: the builder ran `forgedock check precheck` at least once; precheck_preflight_clean: its LAST run was clean. */
export function precheckSummary(events) {
  const runs = (events ?? []).filter((e) => e?.event === PRECHECK_SELFCHECK_EVENT && e.by !== "engine");
  const last = runs.at(-1) ?? null;
  return { precheck_preflight_ran: runs.length > 0, precheck_preflight_clean: last ? last.ok === true : false };
}

/** True when a builder PRECHECK_SELFCHECK was clean on exactly this tree (`fingerprint`): the engine then skips its own early run. */
export function precheckCleanOnTree(events, fingerprint) {
  const last = (events ?? []).filter((e) => e?.event === PRECHECK_SELFCHECK_EVENT && e.by !== "engine").at(-1);
  return Boolean(last && fingerprint && last.ok === true && last.fingerprint === fingerprint);
}
