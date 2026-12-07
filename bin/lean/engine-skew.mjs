// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6399: an env.engine_skew hold is re-admitted once, pinned to the host's engine; the same skew twice stops instead of looping.

const SKEW_PREFIX = "env.engine_skew|";
const majorMinor = (v) => (/^v?(\d+\.\d+)/.exec(String(v ?? "")) ?? [])[1] ?? null;

/** True for the signature of an env.engine_skew hold (`env.engine_skew|<ran>|<host>`). */
export const isSkewSig = (sig) => String(sig ?? "").startsWith(SKEW_PREFIX);

/** The launch's required engine for a lane re-admitted after skew: the host's major.minor (`min_lane_engine`), null when unknown. */
export const skewPin = (hostVersion) => { const mm = majorMinor(hostVersion); return mm ? `${mm}.0` : null; };

/** Pool agents a lane cannot rely on: a failed self-upgrade, or an engine whose major.minor differs from the host's (below it). */
export const staleAgents = (agents, hostVersion) => {
  const host = majorMinor(hostVersion);
  return (Array.isArray(agents) ? agents : []).filter((a) => a?.upgrading === "failed" || (host && majorMinor(a?.engine_version) && majorMinor(a.engine_version) !== host))
    .map((a) => ({ name: String(a.name ?? "?"), engine_version: a.engine_version ?? null, ...(a.upgrading ? { upgrading: a.upgrading } : {}), ...(a.upgrade_error ? { upgrade_error: String(a.upgrade_error) } : {}) }));
};

/** One line naming each stale agent, its engine and its upgrade state/error. */
export const staleText = (list) => (list?.length
  ? list.map((a) => `${a.name} v${a.engine_version ?? "?"}${a.upgrading ? ` upgrading: ${a.upgrading}` : ""}${a.upgrade_error ? ` (upgrade_error: ${a.upgrade_error})` : ""}`).join("; ")
  : "no stale agent reported by the pool");

/** True when a skew hold repeats the signature of the skew re-admit before it. */
export const skewRepeats = (prior, sig) => Boolean(prior && isSkewSig(sig) && prior.sig === sig);

/** The `orchestrate --status` lines for agents whose self-upgrade failed. */
export const failedUpgradeLines = (list) => (Array.isArray(list) ? list : []).filter((a) => a?.upgrading === "failed")
  .map((a) => `agent ${a.name} upgrade failed (engine v${a.engine_version ?? "?"})${a.upgrade_error ? `: ${a.upgrade_error}` : ""}`);

/** #6537: one `--status` line when every pool agent is stale (`total` agents reported, all in `stale`), with the upgrade command; "" otherwise. */
export const allStaleLine = (stale, total) => (Array.isArray(stale) && stale.length > 0 && Number(total) > 0 && stale.length >= Number(total)
  ? `all ${total} pool agent(s) are stale (${staleText(stale)}); lanes wait for an upgraded agent, run: forgedock pool upgrade --wait`
  : "");

/** #6537: the minimum lane engine a launch carries: forge.yaml's `execution.min_lane_engine` when set, else the dispatcher's own major.minor.0 (null when its version is unknown). */
export const defaultMinLaneEngine = (configured, dispatcherVersion) => configured || skewPin(dispatcherVersion);

/** The `pool status` lines for stale agents (failed upgrade or skewed engine), each with the command that upgrades it (#6531). */
export const staleStatusLines = (list, hostVersion) => (Array.isArray(list) ? list : [])
  .map((a) => `stale agent ${a.name}: engine v${a.engine_version ?? "?"}${hostVersion ? ` (host v${hostVersion})` : ""}${a.upgrading === "failed" ? " upgrade failed" : ""}${a.upgrade_error ? `: ${a.upgrade_error}` : ""}; run: forgedock pool upgrade ${a.name}`);
