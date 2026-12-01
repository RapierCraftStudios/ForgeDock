// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6421: the common DECISION_LOG record for every stochastic or policy-driven routing choice:
 * {decision, policy: "<id>@<version>" | "rule", arm, arms: {arm: p}, p, context, seed?}. A deterministic rule logs p 1 with policy "rule",
 * so mixed logs stay analysable and a later offline evaluator (inverse-propensity weighting) can use every row. Pure: no I/O.
 * The draws themselves are unchanged (routing.mjs inLargeAb, experiment.mjs assignArm); this only records their distribution.
 */
import { CONTEXTUAL_POLICY } from "./contextual.mjs";
export const AB_POLICY = "builder_large_ab@1", EXPERIMENT_POLICY = "experiment_ratio@1";

/** The record; throws when the arms do not sum to 1 or the chosen arm is not one of them (a malformed record is a bug, not data). */
export function propensityRecord({ decision, policy = "rule", arm, arms, context = {}, seed } = {}) {
  const probs = arms ?? { [arm]: 1 };
  const sum = Object.values(probs).reduce((a, b) => a + b, 0);
  if (!Object.values(probs).every((x) => Number.isFinite(x) && x >= 0 && x <= 1) || Math.abs(sum - 1) > 1e-9) throw new Error(`decision ${decision}: arms must sum to 1`);
  if (!Object.hasOwn(probs, arm)) throw new Error(`decision ${decision}: arm ${arm} not in arms`);
  return { event: "DECISION_LOG", decision, policy, arm, arms: probs, p: probs[arm], context, ...(seed != null ? { seed: String(seed) } : {}) };
}

export const ruleDecision = (decision, arm, context = {}) => propensityRecord({ decision, policy: "rule", arm, context });

/** The builder tier: the large-lane A/B logs the share in force (mid: share, top: 1 - share); every other route is a rule, p 1. */
export function builderTierDecision(route, abShare, seed) {
  const context = { class: route.class, risk: route.risk?.length ? route.risk.length : 0, mode: route.mode };
  if (route.arm && abShare > 0 && abShare < 1) {
    return propensityRecord({ decision: "builder_tier", policy: AB_POLICY, arm: route.arm, arms: { mid: abShare, top: 1 - abShare }, context: { ...context, large_ab: abShare }, seed });
  }
  return ruleDecision("builder_tier", route.tier, context);
}

/**
 * #6423: the contextual router's decision (decideContextual output). Live (`on`, the lane routed by it) it IS the builder_tier decision; in shadow
 * it is logged as builder_tier_contextual next to the real one, so the routing record is never double-counted and never changes.
 */
export function contextualDecision(dec, { live = false } = {}) {
  return propensityRecord({ decision: live ? "builder_tier" : "builder_tier_contextual", policy: CONTEXTUAL_POLICY, arm: dec.arm, arms: dec.arms, context: dec.context, seed: dec.seed });
}

/** An experiment assignment: p = ratio[arm] / sum(ratio), seeded by the same string assignArm hashes. */
export function experimentDecision(exp, arm, issue) {
  const total = exp.ratio.reduce((a, b) => a + b, 0);
  const arms = Object.fromEntries(exp.arms.map((a, i) => [a, exp.ratio[i] / total]));
  return propensityRecord({ decision: `experiment:${exp.id}`, policy: EXPERIMENT_POLICY, arm, arms, context: { ratio: exp.ratio.join(":") }, seed: `${exp.id}:${issue}` });
}

/** The compact fields carried on RUN_TERMINAL and MERGE_LEDGER: {decisions: [{decision, arm, p}]}, or {} when none. */
export const terminalFields = (decisions) => (decisions?.length ? { decisions: decisions.map((d) => ({ decision: d.decision, arm: d.arm, p: d.p })) } : {});
