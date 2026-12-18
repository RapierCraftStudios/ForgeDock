// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: BUSL-1.1
// #6425: the escalation ladder for an untyped builder block, decided before any paid resume. Pure: facts in, action out.
import { OUTCOME_CODES, ENV_VALIDATE_TIMEOUT, ENV_VALIDATE_PLACEMENT } from "../engine/outcome-codes.mjs";
import { CHECK_TOOL_GAP_RE, envGapBlockCode } from "./envgap.mjs";

export const BLOCK_KINDS = Object.freeze(["env", "contract", "capability"]);
export const BLOCK_ACTIONS = Object.freeze(["end-env", "contract", "escalate", "resume"]);

const TIMEOUT_RE = /\b(?:timed out|timeout|exit(?:ed)?(?: code)? 124)\b[^.\n]{0,80}\b(?:validate|command|check|test|suite)\b|\b(?:validate|command|check|test|suite)\b[^.\n]{0,80}\b(?:timed out|timeout|exit(?:ed)?(?: code)? 124)\b/i;
const PLACEMENT_RE = /\bvalidate[_ ]placement\b|\bplacement\b[^.\n]{0,60}\b(?:validate|command|sandbox|remote|host)\b|\b(?:validate|command)\b[^.\n]{0,60}\bplacement\b/i;
const INVALID_COMMAND_RE = /\b(?:validate|frozen)\b[^.\n]{0,60}\bcommand\b[^.\n]{0,80}\b(?:invalid|rejected|usage error|unknown (?:option|flag)|unrecognized (?:option|flag|argument))|\bunknown (?:option|flag)\b[^.\n]{0,40}(?:-q|--\w+)|\bCACError\b|\bunrecognized arguments?\b|\bcontract\.invalid_command\b/i;

/**
 * Classify an untyped block from its problem text and the lane's recent failed command outputs.
 * @param {{problem?: string, summary?: string, failures?: Array<{output?: string}|string>}} a
 * @returns {{kind: "env"|"contract"|"capability", code: string|null, reason: string}}
 */
export function classifyUntypedBlock({ problem = "", summary = "", failures = [] } = {}) {
  const text = `${problem}\n${summary}`;
  if (TIMEOUT_RE.test(text)) return { kind: "env", code: ENV_VALIDATE_TIMEOUT, reason: "a command timed out" };
  if (PLACEMENT_RE.test(text)) return { kind: "env", code: ENV_VALIDATE_PLACEMENT, reason: "validate placement" };
  const gap = envGapBlockCode("product-decision", text);
  if (gap) return { kind: "env", code: gap, reason: gap === OUTCOME_CODES.ENV_CAPABILITY_REMOTE ? "sandbox capability missing" : gap === OUTCOME_CODES.CONTRACT_POLICY_CONFLICT ? "frozen test paths conflict with the repo test-naming policy" : "tool or interpreter missing" };
  if (INVALID_COMMAND_RE.test(text)) return { kind: "contract", code: OUTCOME_CODES.CONTRACT_INVALID_COMMAND, reason: "a validate command is invalid" };
  if ((failures ?? []).some((f) => CHECK_TOOL_GAP_RE.test(String(f?.output ?? f ?? "")))) return { kind: "env", code: OUTCOME_CODES.ENV_TOOL_MISSING, reason: "a recent command failed on a missing tool" };
  return { kind: "capability", code: null, reason: "no environment or contract signal" };
}

/** The ladder step: env ends the run, contract goes to contract recovery, capability escalates a mid builder once, else resumes. */
export function blockAction({ kind, route = null, escalated = false } = {}) {
  if (kind === "env") return "end-env";
  if (kind === "contract") return "contract";
  return route?.tier === "mid" && !escalated ? "escalate" : "resume";
}

/** The task a fresh top-tier session gets after a mid-tier builder blocked. */
export function blockEscalationTask(problem, stat = "") {
  const work = String(stat ?? "").trim();
  return `The previous builder session on a smaller model reported blocked: ${String(problem)}.\nThat is not a block that needs a human. Continue the task: do the work (fix, commit, update the stage notes and the result file) or write a valid typed "block". Do not push or touch GitHub.${work ? `\n\nWork so far on this branch (git diff --stat):\n${work}` : "\n\nNo commits exist on this branch yet."}`;
}
