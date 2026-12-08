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

import { applyAmendments, unverifiedRequirements, inLaneDeferral, isTestPath, isOutOfBand, wantsE2e, e2eVerified, prodOnlyE2e } from "./conformance.mjs";
import { OUTCOME_CODES } from "../engine/outcome-codes.mjs";
import { CONFORMANCE_MATRIX_EMPTY } from "./selfreview.mjs";
import { fakeOnlyRuntimeRows } from "./realinfra.mjs";

/** Preflight-only code: the engine records REQUIREMENT_UNVERIFIED as an event, not a failure code. */
export const CONFORMANCE_UNVERIFIED = "conformance.unverified";
const CONFORMANCE_UNJUSTIFIED_DEFERRAL = OUTCOME_CODES.CONFORMANCE_UNJUSTIFIED_DEFERRAL;
const SECTION = { [CONFORMANCE_UNVERIFIED]: "validate", [CONFORMANCE_UNJUSTIFIED_DEFERRAL]: "requirements", [CONFORMANCE_MATRIX_EMPTY]: "requirements" };
const FILE_LINE_RE = /[\w@.-]+(?:\/[\w@.*-]+)*\.\w+:\d+/;
const FILE_LINE_CAPTURE_RE = /([\w@.-]+(?:\/[\w@.*-]+)*\.\w+):(\d+)/g;

/** #6737: the distinct files cited as file:line in the result.json requirement evidence, for a caller that prefetches them through io.fs. */
export function evidenceFiles(result) {
  const files = new Set();
  for (const r of Array.isArray(result?.requirements) ? result.requirements : []) for (const m of String(r?.evidence ?? "").matchAll(FILE_LINE_CAPTURE_RE)) files.add(m[1]);
  return [...files];
}

/** #6672: file:line citations of an evidence string that do not resolve (file unreadable or empty, or line past its end). */
function unresolvedCitations(evidence, readFile) {
  const bad = [];
  for (const m of evidence.matchAll(FILE_LINE_CAPTURE_RE)) {
    let text = "";
    try { text = String(readFile(m[1]) ?? ""); } catch { /* unreadable */ }
    if (!text || Number(m[2]) > text.split("\n").length) bad.push(m[0]);
  }
  return bad;
}

/**
 * The reviewer's checklist as the builder sees it: one row per deliver requirement, requirement -> file:line evidence -> test id,
 * read from the builder's result.json status rows. `empty` names what is missing; an out-of-band row needs no test id.
 * @returns {{id: string, evidence: string, test: string, empty: string[]}[]}
 */
export function requirementMatrix(contract, result, readFile = null) {
  const reported = new Map((Array.isArray(result?.requirements) ? result.requirements : []).map((x) => [x?.id, x]));
  return (contract?.requirements ?? []).filter((r) => r?.disposition === "deliver").map((r) => {
    const row = reported.get(r.id) ?? {};
    const evidence = String(row.evidence ?? "").trim();
    // result.json rows carry no test id: the test is the builder's validated_by when given, else the requirement's linked test deliverable, its test_plan row or the contract's first validate row
    const linked = (contract.deliverables ?? []).find((d) => (d?.requirements ?? []).includes(r.id) && isTestPath(String(d.path ?? "")))?.path;
    const test = String(row.validated_by ?? row.test ?? linked ?? (contract.test_plan ?? []).find((t) => t?.requirement === r.id)?.command ?? (contract.validate ?? []).find((v) => v?.id)?.id ?? "").trim();
    const empty = [];
    if (!FILE_LINE_RE.test(evidence)) empty.push("file:line evidence");
    else if (typeof readFile === "function" && r.verify !== "out_of_band") { const bad = unresolvedCitations(evidence, readFile); if (bad.length) empty.push(`resolvable file:line evidence (${bad.slice(0, 3).join(", ")} not found in the tree)`); }
    if (!test && r.verify !== "out_of_band") empty.push("test id (validated_by)");
    return { id: r.id, evidence, test, empty, missing: !reported.has(r.id), quote: r.quote };
  });
}

/**
 * The findings the engine's report-only checks would name for the current tree.
 * `validate`: the check's validate rows ({id, rc} ran, or {id, status} not run: "ci" = left to CI, which the engine accepts as
 * covering them; "deferred-to-ci" = not run, no evidence). Evidence is read as the engine reads it: a green rerun, else CI.
 * `e2e` (optional {checks, isSpec, sandboxes, faked}): the repo's e2e config, as the reviewer's decide() gets it.
 * @returns {{code: string, kind: string, detail: string, section: string}[]}
 */
export function preflightFindings({ contract: frozen, result = null, validate = [], readFile = null, e2e = null } = {}) {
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
  if (Array.isArray(result?.requirements)) out.push(...e2eRowFindings(contract, result, e2e)); // the reviewer's e2e_row rule, judged in-session
  if (Array.isArray(result?.requirements)) { // the builder reported done: every deliver row must be closed in-session (#4149)
    const matrix = requirementMatrix(contract, result, readFile);
    // a row the builder reported deferred is the deferral gate's (tracked or untracked), not an empty matrix row
    const deferred = new Set(result.requirements.filter((x) => x?.status === "deferred").map((x) => x.id));
    for (const m of matrix.filter((x) => x.empty.length && !deferred.has(x.id))) out.push({ code: CONFORMANCE_MATRIX_EMPTY, kind: m.missing ? "requirement_no_status" : "matrix_empty", ...(m.missing ? { reqId: m.id, quote: m.quote } : {}), detail: `${m.id}: requirement -> file:line -> test row is missing ${m.empty.join(" and ")} (matrix: ${matrix.map((x) => `${x.id}=${x.evidence || "-"}=>${x.test || "-"}`).join("; ")}); fill ${m.id}'s status row in result.json`, section: SECTION[CONFORMANCE_MATRIX_EMPTY] });
  }
  return out;
}

/**
 * The reviewer's `e2e_row` rule (decide() in conformance.mjs) for the builder's own result rows: a deliver [type:e2e]/[type:manual]
 * requirement must cite (validated_by) a real e2e validate; a deferred one is not met. Production-only rows are precheck's e2e_placement.
 */
function e2eRowFindings(contract, result, e2e) {
  const reported = new Map(result.requirements.map((x) => [x?.id, x]));
  const out = [];
  for (const r of contract.requirements ?? []) {
    if (!wantsE2e(r)) continue;
    const row = reported.get(r.id);
    if (r.disposition === "deliver" && row && !isOutOfBand(r) && !prodOnlyE2e(r.quote) && !e2eVerified(row, contract, e2e)) {
      out.push({ code: OUTCOME_CODES.CONFORMANCE_E2E_UNVERIFIED, kind: "e2e_row", detail: `${r.id} is a [type:e2e]/[type:manual] criterion but ${row.validated_by || "its validated_by"} is not a real end-to-end check (the repo's e2e set, Playwright/browser/live stack); run one and cite it in validated_by, or mark ${r.id} post-deploy`, section: "validate" });
    } else if (r.disposition === "defer" && r.e2e_tracked !== true) {
      out.push({ code: OUTCOME_CODES.CONFORMANCE_E2E_UNVERIFIED, kind: "e2e_row", detail: `${r.id} is a [type:e2e]/[type:manual] criterion deferred without a run; run the real path, or mark ${r.id} post-deploy`, section: "validate" });
    }
  }
  for (const x of fakeOnlyRuntimeRows(contract, result.requirements, e2e?.faked ?? [], e2e?.sandboxes ?? [])) out.push({ code: OUTCOME_CODES.CONFORMANCE_E2E_UNVERIFIED, kind: "runtime_fake_only", detail: x.detail, section: "validate" }); // #6494
  return out;
}
