// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Fresh fix sessions (#4363): which fix rounds run in a new, narrow session (resume: null, lean.fix_model) instead of
 * resuming the builder's whole plan+build transcript, and the caps of that session's prompt. Pure: no I/O.
 * Repo-agnostic: a failure "cites a file:line" when its text names any `path.ext:N`, whatever the language.
 */

import { noComments } from "./render.mjs";

/** Fix-round kinds whose failures are mechanical: always a fresh session. */
export const MECHANICAL_KINDS = Object.freeze(["precheck", "ci", "docs", "structure", "enumerating", "sequence", "post_merge", "duplicate"]);

/** #6734: safety ceilings (characters) against a runaway prompt, never a token-saving budget: relevant text is kept whole below them and a cut is reported (onTruncate). */
export const FIX_PROMPT_MAX = 600000;
export const FIX_CAPS = Object.freeze({ task: 200000, diff: 240000, contract: 80000, summary: 40000 });

/**
 * #5348: the narrow profile (enumerating and duplicate-export fixes): contract excerpt, failing check output and the named
 * files only. It is narrow by content (no diff, summary or lane text), not by size: the caps are safety ceilings (#6734).
 */
export const NARROW_PROMPT_MAX = 300000;
export const NARROW_CAPS = Object.freeze({ task: 150000, contract: 40000, files: 20000 });

/** One task for every pending narrow fix of a stage: [{title, text}] -> sections, empty ones dropped. */
export function mergeNarrowTasks(pending) {
  return (pending ?? []).filter((x) => x && String(x.text ?? "").trim()).map((x) => `### ${x.title}\n${String(x.text).trim()}`).join("\n\n");
}

const FILE_LINE_RE = /[\w.@/-]+\.[A-Za-z0-9]+:\d+/;

/** True only for a non-empty list whose every failure (a string, or `f.detail`) cites a `path.ext:N`. */
export function citesFileLine(failures) {
  if (!Array.isArray(failures) || !failures.length) return false;
  return failures.every((f) => FILE_LINE_RE.test(typeof f === "string" ? f : String(f?.detail ?? "")));
}

// #6276: a finding that asks for a person's decision (product, spend, credentials, a choice between options) is not a defect statement
const DECISION_RE = /\b(?:product (?:decision|question|call)|decide (?:whether|which|if)|which (?:option|approach|design)|(?:need|needs|requires?) (?:a |an )?(?:owner|operator|human|product)\b|budget|spend(?:ing)? (?:approval|cap|limit)|pricing|credentials?|secrets?|api[ -]?keys?|passwords?)\b/i;
/** #6276: a finding that asks a person to decide (product, spend, credentials, a choice) or is phrased as a question. */
export const decisionFinding = (f) => { const t = String(typeof f === "string" ? f : f?.detail ?? "").trim(); return DECISION_RE.test(t) || /\?\s*$/.test(t); };
/** One review finding is located when it cites `path.ext:N`, states a defect (text beyond the location) and is neither a question nor a product, spend or credential decision. */
export function locatedFinding(f) {
  const text = String(typeof f === "string" ? f : f?.detail ?? "").trim();
  if (!FILE_LINE_RE.test(text) || decisionFinding(text)) return false;
  return text.replace(/[\w.@/-]+\.[A-Za-z0-9]+:\d+(?:-\d+)?/g, " ").replace(/[^A-Za-z]+/g, " ").trim().length >= 15;
}
/** #6276: true only for a non-empty list in which every blocking finding is located: the builder can close it without a human. */
export const locatedFindings = (failures) => Array.isArray(failures) && failures.length > 0 && failures.every(locatedFinding);

/** A mechanical kind, or a conformance/review FAIL whose failures all cite a file:line. */
export function freshFix(kind, failures = []) {
  if (MECHANICAL_KINDS.includes(kind)) return true;
  return (kind === "conformance" || kind === "review") && citesFileLine(failures);
}

/** `s` cut to `max` characters with a marker naming what was dropped; `onTruncate({dropped_chars, kept_chars})` runs when it cuts (#6734). */
export function capText(s, max, onTruncate = null) {
  const t = String(s ?? "");
  if (t.length > max) onTruncate?.({ dropped_chars: t.length - max, kept_chars: max });
  return t.length <= max ? t : `${t.slice(0, max)}\n[... ${t.length - max} more characters cut]`;
}

/** The issue body without HTML comments (FORGE:STATE and other markers), trimmed and capped. */
export function issueSummary(body, max = FIX_CAPS.summary) {
  const t = noComments(body).replace(/\n{3,}/g, "\n\n").trim();
  return capText(t, max);
}

/**
 * #4362: why a PHASE_ATTEMPT_USAGE attempt ran (its `trigger`). Every builder, reviewer and grouping call passes one of
 * these; events written before the field existed read as "unknown" in `forgedock stats`.
 */
export const TRIGGERS = Object.freeze(["plan", "build", "block_correction", "block_escalation", "contract_correction", "precheck", "structure", "docs", "enumerating",
  "sequence", "ci_unavailable", "ci_red", "conformance", "review", "merge_ci", "timeout_restart", "recovery", "verifier", "post_merge", "duplicate",
  "context_restart", // #4390: a session stopped at the context ceiling, restarted fresh (restart_of: the stopped trigger)
  "budget_wrapup", // #4392: the bounded wrap-up after the implement turn budget is spent (restart_of: the stopped trigger)
  "exec_bits", // #6239: the one builder round for 100644 shebang / directly-invoked scripts the engine could not chmod
  "enum_literals", // #6496: the one builder round for string literals outside a CHECK-constrained column's allowed set
  "thin_probe", // #6767: a resumed thin-lane builder round fed failing independent probes
  "thin_tester"]); // #6768: the thin lane's independent tester session (phase "tester", never a builder attempt)

/** Builder attempts after the build that mean its diff needed rework (environment and engine repairs do not). */
export const REWORK_TRIGGERS = Object.freeze(["precheck", "structure", "docs", "enumerating", "sequence", "ci_red", "conformance", "review", "merge_ci", "post_merge", "duplicate", "enum_literals", "thin_probe"]);

/**
 * First pass of one lane from its implement-phase attempts in order ({trigger, restart_of}): null when it never reached the
 * build or an attempt has no trigger (not measurable), else true when no rework-trigger attempt follows the first `build`
 * (or the `timeout_restart`/`context_restart`/`budget_wrapup` of a build, `restart_of: "build"`, when the build itself was killed).
 */
export function firstPassOf(attempts) {
  const list = Array.isArray(attempts) ? attempts : [];
  if (list.some((a) => !a?.trigger)) return null;
  const at = list.findIndex((a) => a.trigger === "build" || (["timeout_restart", "context_restart", "budget_wrapup"].includes(a.trigger) && a.restart_of === "build"));
  if (at < 0) return null;
  return !list.slice(at + 1).some((a) => REWORK_TRIGGERS.includes(a.trigger));
}

/**
 * Triggers of implement attempts that are not rework: the first build (and the plan call that precedes it) and transient
 * infrastructure retries that re-send the same turn. Everything else after the build (contract_correction, conformance,
 * context_compact/restart, precheck, recovery, ...) is rework, and so is any trigger not listed here.
 */
export const NON_REWORK_TRIGGERS = Object.freeze(["build", "plan", "api_error_resume", "ci_unavailable"]);

/**
 * Zero-rework lane (the headline first-pass metric): true when every implement attempt is a build, a plan or a transient
 * retry; false when any other attempt ran; null when it never reached the build or an attempt has no trigger. Stricter than
 * `firstPassOf`, which ignores contract_correction and context_* attempts (79 and 82+42 of the 170 measured lanes' rework).
 */
export function zeroReworkOf(attempts) {
  const list = Array.isArray(attempts) ? attempts : [];
  if (list.some((a) => !a?.trigger)) return null;
  if (!list.some((a) => a.trigger === "build" || (["timeout_restart", "context_restart", "budget_wrapup"].includes(a.trigger) && a.restart_of === "build"))) return null;
  return list.every((a) => NON_REWORK_TRIGGERS.includes(a.trigger));
}

/** The batch report's first-pass line (rows carry `first_pass`), or null when no lane reached the build. */
export function formatFirstPassSummary(rows) {
  const reached = (rows ?? []).filter((r) => typeof r?.first_pass === "boolean");
  if (!reached.length) return null;
  const k = reached.filter((r) => r.first_pass).length;
  return `first-pass: ${Math.round((k / reached.length) * 100)}% (${k}/${reached.length} lane${reached.length === 1 ? "" : "s"} that reached the build)`;
}

/**
 * #4407: one attempt's cost from the CLI envelope's `total_cost_usd`, which is cumulative over a resumed session.
 * `last` maps a session id to its last reported total (updated in place). A resumed attempt costs its total minus the
 * session's previous total; a fresh call, an unknown session or a total below the previous one counts in full, so the
 * deltas of a session's attempts sum to its final total. A non-finite cost yields nulls and leaves `last` alone.
 * #7056: `estimated` = the attempt was stopped before the CLI reported: `cost` covers that attempt alone, is counted now and kept in
 * `pending`. The total a resume then reports includes the stopped turns, so only what exceeds the estimate is added: the larger of the
 * two counts, never both. A total below the previous one does not include them, and counts in full.
 */
export function sessionCostDelta(last, { resume = null, sessionId = null, cost = null, estimated = false, pending = null } = {}) {
  if (!Number.isFinite(cost)) return { delta: null, session: null };
  const key = sessionId ?? resume, r9 = (x) => Math.round(x * 1e9) / 1e9;
  if (estimated) { if (key) pending?.set(key, (pending.get(key) ?? 0) + cost); return { delta: cost, session: null }; }
  const prev = resume ? last.get(resume) : undefined;
  let delta = Number.isFinite(prev) && cost >= prev ? r9(cost - prev) : cost;
  const counted = resume ? pending?.get(resume) : undefined;
  if (counted !== undefined) { pending.delete(resume); if (!(cost < prev)) delta = Math.max(0, r9(delta - counted)); }
  if (key) last.set(key, cost);
  return { delta, session: cost };
}
