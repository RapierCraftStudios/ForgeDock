// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6299 / #6278: issues the engine files itself (env issues, host-task trackers, external prerequisites) are never batch work picked up
// by a selector: a lane on one would file another (recursion) or burn a lane on work no sandbox can do. One leaf module (no imports) so the
// selector (reconcile.mjs), the runner (orchestrate.mjs), the filer (engine-cli.mjs) and the issue watcher all share one list.

/** Label the engine puts on the env issues it files (#6299), so humans and selectors can see them. */
export const ENV_ISSUE_LABEL = "forge:env";
/** Labels that mark an engine-filed or host/external issue; part of issuewatch-parity's DEFAULT_SKIP_LABELS. */
export const ENGINE_FILED_LABELS = ["host-task", "followup:host", "followup:external", "external-prerequisite", ENV_ISSUE_LABEL];

/**
 * Returns true if an issue label, title, or body indicates it needs host-only capabilities
 * (such as prod read or monitor SSH), or is an investigation / incident / host-task that must be routed to host at placement.
 */
export function needsHostCapabilities({ labels = [], title = "", body = "" } = {}) {
  const l = (labels || []).map((x) => String(typeof x === "string" ? x : x?.name ?? "").toLowerCase());
  const t = String(title || "").toLowerCase();
  const b = String(body || "").toLowerCase();
  
  const hasKeyword = (s) => /(investigate|incident|host-task|prod read|monitor ssh|prod telemetry)/i.test(s);
  
  if (l.some((x) => x === "host-task" || x === "incident" || x === "investigate" || x.includes("prod") || x.includes("ssh"))) {
    return true;
  }
  if (hasKeyword(t) || hasKeyword(b)) {
    return true;
  }
  return false;
}
/** Hidden body markers of engine-filed issues (env issue signature, waiter list). */
export const ENGINE_FILED_MARKERS = ["FORGE:ENVSIG", "FORGE:WAITERS", "FORGE:POSTDEPLOY_ROLLUP"];
/** The title shape of an env issue filed before it carried a label: `fix(env): env.capability_remote (...)`. */
const ENV_TITLE = /^fix\(env\):\s*env\./i;
/** Default per-batch cap on engine-filed issues admitted (`orchestration.max_engine_filed`). */
export const DEFAULT_ENGINE_FILED_CAP = 3;

const nameOf = (l) => String(typeof l === "string" ? l : l?.name ?? "").toLowerCase();

/** The reason an issue is engine-filed (a label, a marker, the env title), or null. `skipLabels` replaces the default label list. */
export function engineFiledReason({ labels = [], body = "", title = "" } = {}, skipLabels = ENGINE_FILED_LABELS, { ledger = true } = {}) {
  const have = new Set((labels ?? []).map(nameOf));
  const hit = skipLabels.find((l) => have.has(String(l).toLowerCase()));
  if (hit) return `label ${hit}`;
  // #6804: rollup and ledger issues (every `followup:*` label) are never lane work, whatever the selector or a custom skip list says
  const ledgerLabel = ledger ? [...have].find((l) => l.startsWith("followup:")) : null; // the watcher opts out: its include_followups decides
  if (ledgerLabel) return `label ${ledgerLabel}`;
  const text = String(body ?? "");
  const m = ENGINE_FILED_MARKERS.find((k) => text.includes(k));
  if (m) return `marker ${m}`;
  if (ENV_TITLE.test(String(title ?? ""))) return "env issue title";
  return null;
}

export const isEngineFiled = (issue, skipLabels) => engineFiledReason(issue, skipLabels) !== null;

/** #6333: result codes that mean a lane lacked a host-only capability (prod read, monitor SSH): the host has it, so it is re-placed there, never filed as an env issue. */
export const HOST_CAPABILITY_CODES = ["env.capability_remote"];
export const isHostCapabilityCode = (code) => HOST_CAPABILITY_CODES.includes(String(code ?? ""));
