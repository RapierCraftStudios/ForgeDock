// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Escalation routing (#6336): which owner an unhappy terminal belongs to, decided from facts, 0 LLM calls.
 * `needs-human` is for genuine owner asks only. Promotion waits, a base that is red for reasons the diff did not cause, host
 * capability gaps and an invalid contract are not human blockers. Pure.
 */
import { OUTCOME_CODES } from "../engine/outcome-codes.mjs";

export const ROUTES = Object.freeze({
  AWAITING_PROMOTION: "awaiting-promotion", // the fix is merged and waits on a promotion to the release branch
  HOST_TASK: "host-task", // a host-only capability: the dispatching host does the work
  REPLAN: "replan", // contract.invalid: a fresh plan before a person is asked
  BASE_RED: "base-red", // the base fails the same check without the diff: deferred behind its cause
  NEEDS_HUMAN: "needs-human",
});

// #6683: env.tool_missing is an engine/placement defect (the host has the tool), never an owner action, so it routes to the host too
const HOST_CODES = [OUTCOME_CODES.ENV_CAPABILITY_REMOTE, OUTCOME_CODES.ENV_CAPABILITY_DOCKER, OUTCOME_CODES.ENV_TOOL_MISSING];

/**
 * @param {{code?:string, promotionWait?:boolean, baseRed?:boolean, final?:boolean}} f
 *   `final`: a final recovery lane (no further plan requeue). `baseRed`/`promotionWait` are facts the caller read.
 * @returns {{route:string, label:string|null}} `label` is the label to add instead of needs-human (null: none)
 */
export function routeEscalation({ code = null, promotionWait = false, baseRed = false, final = false } = {}) {
  if (promotionWait) return { route: ROUTES.AWAITING_PROMOTION, label: "awaiting-promotion" };
  if (baseRed || code === OUTCOME_CODES.BASE_RED) return { route: ROUTES.BASE_RED, label: null };
  if (HOST_CODES.includes(code)) return { route: ROUTES.HOST_TASK, label: "host-task" };
  if (code === OUTCOME_CODES.CONTRACT_INVALID && !final) return { route: ROUTES.REPLAN, label: null };
  return { route: ROUTES.NEEDS_HUMAN, label: "needs-human" };
}
