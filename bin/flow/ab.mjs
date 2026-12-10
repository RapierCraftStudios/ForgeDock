// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6724 (epic #6719 F4): the live `flow-ab` arm. Pure: the lane passes in an event sink, nothing here reads a file.
 * Only LIVE_TYPES are ever assigned to the flow arm (20%, the rest stay on the fixed pipeline). Assignment reuses assignArm (sha1 of
 * id:issue), so a resume or re-run keeps its arm. SWITCHES are the mid-run signals that move a flow-arm lane to another workflow;
 * killSwitch reverts a live type to the fixed pipeline once its flow arm has MIN_LANES finished lanes and is worse than fixed.
 */
import { assignArm } from "../experiment.mjs";
import { flowEvent, flowAbRecord } from "./log.mjs";

export const FLOW_AB_ID = "flow-ab";
export const LIVE_TYPES = Object.freeze(["epic-tracker", "measurement"]); // spike Q3 (devdocs/evidence/2026-12-08-flow-spike.md)
export const MIN_LANES = 30;
const EXP = Object.freeze({ id: FLOW_AB_ID, arms: ["flow", "fixed"], ratio: [1, 4] });
const ARMS = Object.freeze({ flow: 0.2, fixed: 0.8 });

/** The arm of an issue of `type`: "flow" for 1 in 5 issues of a live type not in `killed`, else "fixed". */
export const assignFlowArm = (issue, type, killed = []) => (LIVE_TYPES.includes(type) && !killed.includes(type) ? assignArm(EXP, issue) : "fixed");

/** Mid-run signal -> the workflow a flow-arm lane switches to. */
export const SWITCHES = Object.freeze({ base_red: "defer", env_unrunnable: "environment", tracker: "epic-tracker" });
export const switchFor = (signal) => SWITCHES[signal] ?? null;

const rate = (hit, n) => (n ? hit / n : null);
const ratesOf = (rs) => ({ n: rs.length, merge: rate(rs.filter((r) => r.merged).length, rs.length), escape: rate(rs.filter((r) => r.escaped === true).length, rs.filter((r) => r.escaped != null).length) });

/**
 * rows: finished lanes {type, arm, merged, escaped: true|false|null}. Returns the live types whose flow arm has at least `minLanes`
 * lanes and a lower merge rate, or a higher escape rate, than the fixed arm of the same type. No fixed baseline is no evidence.
 */
export function killSwitch(rows, { minLanes = MIN_LANES } = {}) {
  const out = [];
  for (const type of LIVE_TYPES) {
    const f = ratesOf((rows ?? []).filter((r) => r.type === type && r.arm === "flow")), x = ratesOf((rows ?? []).filter((r) => r.type === type && r.arm === "fixed"));
    if (f.n < minLanes || !x.n) continue;
    if ((f.merge != null && x.merge != null && f.merge < x.merge) || (f.escape != null && x.escape != null && f.escape > x.escape)) out.push(type);
  }
  return out;
}

/** One lane's flow-ab state: start() -> {decision, selected}; switchTo(signal, evidence) and terminal(outcome, fields) -> the event, or null. */
export function makeFlowLane({ issue, mode, type, killed = [] }) {
  const arm = assignFlowArm(issue, type, killed);
  let workflow = arm === "flow" ? type : "fixed";
  return {
    arm, type,
    get workflow() { return workflow; },
    start: () => ({
      decision: LIVE_TYPES.includes(type) && !killed.includes(type) ? flowAbRecord(arm, ARMS, { type }) : null,
      selected: flowEvent("FLOW_SELECTED", { issue, workflow, mode, type, arm }),
    }),
    switchTo(signal, evidence) {
      const to = switchFor(signal);
      if (arm !== "flow" || !to || to === workflow) return null;
      const e = flowEvent("FLOW_SWITCH", { issue, from: workflow, to, evidence: String(evidence ?? signal).slice(0, 300) });
      workflow = to;
      return e;
    },
    terminal: (outcome, fields = {}) => flowEvent("FLOW_TERMINAL", { issue, workflow, outcome, type, arm, ...fields }),
  };
}
