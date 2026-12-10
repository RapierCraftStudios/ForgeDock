// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6721: flow logging and mode. flowEvent builds the run-log record for FLOW_SELECTED / FLOW_SWITCH / FLOW_TERMINAL, flowAnnotation the
 * same record as a FORGE annotation (packages/protocol emit), flowAbRecord the DECISION_LOG row of the ab arm. flowMode reads forge.yaml
 * flow.mode and is "off" unless set to a known value. Pure: the caller writes the log line and posts the annotation.
 */
import { emit } from "../../packages/protocol/src/emit.js";
import { propensityRecord } from "../lean/decision-log.mjs";

export const FLOW_MODES = Object.freeze(["off", "shadow", "ab", "on"]);
const REQUIRED = Object.freeze({
  FLOW_SELECTED: ["issue", "workflow", "mode"],
  FLOW_SWITCH: ["issue", "from", "to", "evidence"],
  FLOW_TERMINAL: ["issue", "workflow", "outcome"],
  FLOW_CLASSIFIED: ["issue", "type", "confidence", "source", "mode"], // #6722
});
export const FLOW_EVENTS = Object.freeze(Object.keys(REQUIRED));

export function flowMode(cfg) {
  const m = cfg?.flow?.mode;
  return FLOW_MODES.includes(m) ? m : "off";
}

export function flowEvent(kind, fields = {}) {
  if (!REQUIRED[kind]) throw new Error(`unknown flow event ${kind}`);
  const missing = REQUIRED[kind].filter((k) => fields[k] == null || fields[k] === "");
  if (missing.length) throw new Error(`${kind} missing ${missing.join(", ")}`);
  return { event: kind, ...fields };
}

export function flowAnnotation(kind, fields = {}) {
  const { event, ...rest } = flowEvent(kind, fields);
  return emit(event, Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)])));
}

/** The ab arm: {arm: p} over workflow arms, e.g. {fixed: 0.9, flow: 0.1}. Throws when the arms do not sum to 1. */
export const flowAbRecord = (arm, arms, context = {}) => propensityRecord({ decision: "flow_workflow", policy: "flow_ab@1", arm, arms, context });
