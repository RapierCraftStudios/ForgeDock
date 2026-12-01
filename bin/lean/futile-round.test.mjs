// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { roundSignature, futileRound, relevantFiles } from "./futile-round.mjs";
import { failureIds, preflightRecord, parsePreflightEvents, preflightSummary, PREFLIGHT_EVENT, CONTRACT_SELFCHECK_EVENT } from "./preflight-log.mjs";
import { contractCheckFromCli } from "./contract-check.mjs";
import { buildMergeLedger } from "../stats/quality-ledger.mjs";

const contract = { requirements: [{ id: "R1" }, { id: "R2" }], deliverables: [{ path: "src/a.js", requirements: ["R1"] }, { path: "test/a.test.js", requirements: ["R1"] }, { path: "src/b.js", requirements: ["R2"] }], validate: [{ id: "V1", command: "node --test test/a.test.js" }] };
const unimpl = (id) => ({ code: "conformance.unimplemented", kind: "review_unimplemented", detail: `${id} not implemented` });

describe("failureIds / roundSignature", () => {
  it("reads explicit ids and the leading id of a detail, deduplicated and sorted", () => {
    assert.deepEqual(failureIds([unimpl("R2"), unimpl("R1"), { code: "x", id: "V1" }, { code: "y", detail: "validate V3 (`cmd`) failed" }, { code: "z", detail: "no id here" }]), ["R1", "R2", "V1", "V3"]);
  });
  it("same ids and kinds give the same signature whatever the detail text; another id or kind does not", () => {
    assert.equal(roundSignature([unimpl("R1")]), roundSignature([{ ...unimpl("R1"), detail: "R1 still wrong (other words)" }]));
    assert.notEqual(roundSignature([unimpl("R1")]), roundSignature([unimpl("R2")]));
    assert.notEqual(roundSignature([unimpl("R1")]), roundSignature([{ ...unimpl("R1"), kind: "validate_failed" }]));
  });
});

describe("futileRound (no-progress detection, not a budget)", () => {
  const prev = { signature: roundSignature([unimpl("R1")]) };
  it("the first round has nothing to compare: never futile", () => assert.equal(futileRound({ prev: null, failures: [unimpl("R1")], contract, changedFiles: [] }).futile, false));
  it("same set, none of the requirement's files or tests changed: futile, with the evidence", () => {
    const r = futileRound({ prev, failures: [unimpl("R1")], contract, changedFiles: ["src/b.js", ".forge-lean/result.json", "README.md"] });
    assert.equal(r.futile, true); assert.deepEqual(r.ids, ["R1"]); assert.deepEqual(r.kinds, ["review_unimplemented"]);
    assert.match(r.reason, /R1.*none of their files or tests \(src\/a\.js, test\/a\.test\.js\)/);
  });
  it("same set but its source or test file changed: progress", () => {
    for (const f of ["src/a.js", "test/a.test.js"]) assert.equal(futileRound({ prev, failures: [unimpl("R1")], contract, changedFiles: [f] }).futile, false);
  });
  it("a changed failing set is progress regardless of files", () => {
    assert.equal(futileRound({ prev, failures: [unimpl("R2")], contract, changedFiles: [] }).futile, false);
    assert.equal(futileRound({ prev, failures: [unimpl("R1"), unimpl("R2")], contract, changedFiles: [] }).futile, false);
    assert.equal(futileRound({ prev, failures: [{ ...unimpl("R1"), kind: "validate_failed" }], contract, changedFiles: [] }).futile, false);
  });
  it("requirements with no linked file: any change is progress, no change at all is futile", () => {
    const bare = { requirements: [{ id: "R1" }], deliverables: [] };
    assert.equal(futileRound({ prev, failures: [unimpl("R1")], contract: bare, changedFiles: ["x.js"] }).futile, false);
    assert.equal(futileRound({ prev, failures: [unimpl("R1")], contract: bare, changedFiles: [] }).futile, true);
  });
  it("a failing validate id is tied to the paths in its command", () => {
    assert.deepEqual(relevantFiles(contract, [{ code: "c", detail: "validate V1 (`node --test test/a.test.js`) failed" }]), ["test/a.test.js"]);
  });
});

describe("preflight log records", () => {
  it("record, parse and summarise: ran = any conformance run, clean = the last one; contract self-checks are logged but are not preflight runs", () => {
    const a = preflightRecord(PREFLIGHT_EVENT, { ok: false, failures: [unimpl("R1")], at: "t1" });
    const b = preflightRecord(PREFLIGHT_EVENT, { ok: true, at: "t2" });
    const c = preflightRecord(CONTRACT_SELFCHECK_EVENT, { ok: false, problems: ["bad"], at: "t3" });
    assert.deepEqual([a.ok, a.failing, a.codes], [false, ["R1"], ["conformance.unimplemented"]]);
    const events = parsePreflightEvents([a, "garbage{", b, { event: "OTHER" }, c].map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("\n"));
    assert.equal(events.length, 3);
    assert.deepEqual(preflightSummary(events), { preflight_ran: true, preflight_clean: true, preflight_runs: 2 });
    assert.deepEqual(preflightSummary(parsePreflightEvents(JSON.stringify(c))), { preflight_ran: false, preflight_clean: false, preflight_runs: 0 });
    assert.deepEqual(preflightSummary(events.slice(0, 1)), { preflight_ran: true, preflight_clean: false, preflight_runs: 1 });
  });
  it("forgedock check contract appends a CONTRACT_SELFCHECK record when the contract is in a .forge-lean directory, and not elsewhere", () => {
    const written = [];
    const deps = (file) => ({ out: () => {}, readFile: () => JSON.stringify({ requirements: [] }), appendFile: (p, t) => written.push([p, t]) });
    contractCheckFromCli(["/wt/.forge-lean/contract.json"], deps());
    assert.equal(written.length, 1); assert.match(written[0][0], /\.forge-lean\/preflight-events\.jsonl$/);
    const rec = JSON.parse(written[0][1]); assert.equal(rec.event, "CONTRACT_SELFCHECK"); assert.equal(rec.ok, false); assert.ok(rec.problems.length);
    contractCheckFromCli(["/tmp/elsewhere/contract.json"], deps());
    assert.equal(written.length, 1);
  });
  it("the merge ledger carries preflight_ran and preflight_clean (clean only when it ran), and omits them when unknown", () => {
    assert.deepEqual([buildMergeLedger({ preflightRan: true, preflightClean: true }).preflight_ran, buildMergeLedger({ preflightRan: true, preflightClean: true }).preflight_clean], [true, true]);
    const none = buildMergeLedger({ preflightRan: false, preflightClean: true });
    assert.deepEqual([none.preflight_ran, none.preflight_clean], [false, false]);
    assert.equal("preflight_ran" in buildMergeLedger({}), false);
  });
});
