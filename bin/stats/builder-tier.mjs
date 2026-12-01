// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6423: `forgedock stats --experiment builder-tier`. Per-context Beta posteriors of the builder-tier arms (contextual.mjs) and a self-normalised
 * inverse-propensity estimate of the mean reward of the contextual policy against the current routing (auto share or rule).
 * Each lane carries the propensity of the policy that routed it (behavior.p, DECISION_LOG builder_tier) and the contextual policy's arm
 * probabilities (target, DECISION_LOG policy builder_contextual@1; logged in shadow too). Contextual value = sum(w r) / sum(w) with
 * w = target[arm] / behavior.p; current value = mean(r) of the lanes that have both (on-policy for the routing that ran). Null without them.
 */
import { CTX_DEFAULTS, contextPosteriors } from "../lean/contextual.mjs";

export const BUILDER_TIER_EXPERIMENT = "builder-tier";
const r4 = (x) => Math.round(x * 1e4) / 1e4;

/** {id, n, contexts: [{context, mid, top}], value: {n, contextual, current, lift}} over readOutcomes() output. */
export function builderTierPolicyReport(outcomes, { repo = "", now = Date.now(), halfLifeDays = CTX_DEFAULTS.halfLifeDays } = {}) {
  const usable = (outcomes ?? []).filter((o) => o.behavior?.p > 0 && o.target && Number.isFinite(o.target[o.arm]));
  let sw = 0, swr = 0, sr = 0;
  for (const o of usable) { const w = o.target[o.arm] / o.behavior.p; sw += w; swr += w * o.reward; sr += o.reward; }
  const contextual = usable.length && sw > 0 ? r4(swr / sw) : null, current = usable.length ? r4(sr / usable.length) : null;
  return { id: BUILDER_TIER_EXPERIMENT, n: (outcomes ?? []).length, contexts: contextPosteriors(outcomes, repo, { now, halfLifeDays }), value: { n: usable.length, contextual, current, lift: contextual != null && current != null ? r4(contextual - current) : null } };
}

const f = (v) => (v == null ? "n/a" : String(v));
export function renderBuilderTier(r) {
  const cell = (p) => `${p.mean} (a ${p.a}, b ${p.b}, n ${p.n}${p.cost != null ? `, $${p.cost}/merge` : ""})`;
  const rows = r.contexts.map((c) => `| ${c.context} | ${cell(c.mid)} | ${cell(c.top)} |`);
  return [`Experiment builder-tier (${r.n} lanes with a builder arm)`, "", "| context | mid posterior mean | top posterior mean |", "|---|---|---|", ...rows, "",
    `Policy value (reward 1 zero-rework merge, 0.5 merge with rework, 0 else; IPW over ${r.value.n} lanes with logged propensities): contextual ${f(r.value.contextual)} vs current ${f(r.value.current)} (lift ${f(r.value.lift)})`].join("\n");
}
