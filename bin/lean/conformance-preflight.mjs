// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * In-session conformance preflight (the #4149 principle: the builder closes its own concerns, the reviewer is the goalkeeper).
 * `forgedock conformance check` / `forgedock check` print the conformance findings the engine would raise after hand-off.
 * Everything here calls the engine's own functions (precheck via selfReviewFindings for omission, unimplemented, scope creep,
 * preserve and untracked deferral; unverifiedRequirements; inLaneDeferral), so the preflight and the gate cannot disagree.
 * The engine's post-hand-off check is authoritative and unchanged: this only adds the two checks that were report-only there
 * (REQUIREMENT_UNVERIFIED, in-lane deferral) to the builder's own view. Pure: no I/O.
 */

import { applyAmendments, unverifiedRequirements, inLaneDeferral } from "./conformance.mjs";
import { OUTCOME_CODES } from "../engine/outcome-codes.mjs";

/** Preflight-only code: the engine records REQUIREMENT_UNVERIFIED as an event, not a failure code. */
export const CONFORMANCE_UNVERIFIED = "conformance.unverified";
const CONFORMANCE_UNJUSTIFIED_DEFERRAL = OUTCOME_CODES.CONFORMANCE_UNJUSTIFIED_DEFERRAL;
const SECTION = { [CONFORMANCE_UNVERIFIED]: "validate", [CONFORMANCE_UNJUSTIFIED_DEFERRAL]: "requirements" };

/**
 * The findings the engine's report-only checks would name for the current tree.
 * `validate`: the check's validate rows ({id, rc} ran, or {id, status} not run: "ci" = left to CI, which the engine accepts as
 * covering them; "deferred-to-ci" = not run, no evidence). Evidence is read as the engine reads it: a green rerun, else CI.
 * @returns {{code: string, kind: string, detail: string, section: string}[]}
 */
export function preflightFindings({ contract: frozen, result = null, validate = [], readFile = null } = {}) {
  if (!frozen || typeof frozen !== "object") return [];
  const contract = Array.isArray(result?.amendments) && result.amendments.length ? applyAmendments(frozen, result.amendments).contract : frozen;
  const rows = Array.isArray(validate) ? validate : [];
  const reruns = {};
  const ciCovered = [];
  for (const v of rows) {
    if (!v?.id) continue;
    if (v.status === "ci") ciCovered.push(v.id);
    else if (!v.status && Number.isInteger(v.rc)) reruns[v.id] = { rc: v.rc };
  }
  const out = unverifiedRequirements(contract, { reruns, ciCovered, readFile }).map((u) => ({ code: CONFORMANCE_UNVERIFIED, kind: "requirement_unverified", detail: `${u.id}: ${u.reason}; link a test deliverable to it and make a validate command run it green`, section: SECTION[CONFORMANCE_UNVERIFIED] }));
  for (const r of contract.requirements ?? []) {
    if (inLaneDeferral(r)) out.push({ code: CONFORMANCE_UNJUSTIFIED_DEFERRAL, kind: "unjustified_deferral", detail: `${r.id} is in-lane engineering work (bucket ${r.bucket ?? "none"}) contracted as ${r.disposition}: deliver it (amend-requirement to deliver); only post-deploy, owner and external items may be deferred`, section: SECTION[CONFORMANCE_UNJUSTIFIED_DEFERRAL] });
  }
  return out;
}
