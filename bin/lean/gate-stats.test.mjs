// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../tests/_tmp.mjs";
import { recordGateVerdict, readGateRows, gateRates, gateReport, deleteCandidates, formatGateReport } from "./gate-stats.mjs";

const DAY = 86400000;
const NOW = 100 * DAY;

describe("gate block-rate ledger (#6208)", () => {
  it("records rows and computes block and true-positive rates", () => {
    const root = tmpDir("gatestats-");
    assert.equal(recordGateVerdict({ gate: "ci", outcome: "pass", at: NOW, root }), true);
    recordGateVerdict({ gate: "ci", outcome: "block", truePositive: true, issue: 7, at: NOW, root });
    recordGateVerdict({ gate: "ci", outcome: "block", truePositive: null, at: NOW, root });
    recordGateVerdict({ gate: "ci", outcome: "pass", at: NOW, root });
    const r = gateRates(readGateRows({ gate: "ci", now: NOW, root }));
    assert.deepEqual(r, { runs: 4, blocks: 2, blockRate: 0.5, truePositives: 1, tpRate: 0.5 });
  });

  it("a gate with only blocks and no true positive is a delete candidate; one true positive clears it", () => {
    const root = tmpDir("gatestats-");
    recordGateVerdict({ gate: "page", outcome: "block", at: NOW, root });
    recordGateVerdict({ gate: "page", outcome: "block", truePositive: false, at: NOW, root });
    recordGateVerdict({ gate: "dco", outcome: "block", truePositive: true, at: NOW, root });
    assert.deepEqual(deleteCandidates({ now: NOW, root }).map((g) => g.gate), ["page"]);
    assert.match(formatGateReport(gateReport({ now: NOW, root })), /page: runs=2 blocks=2 block_rate=100% true_positives=0 tp_rate=0% DELETE-CANDIDATE/);
  });

  it("applies the 30-day window: a true positive 29 days old counts, 31 days old does not", () => {
    const root = tmpDir("gatestats-");
    recordGateVerdict({ gate: "a", outcome: "block", truePositive: true, at: NOW - 29 * DAY, root });
    recordGateVerdict({ gate: "b", outcome: "block", truePositive: true, at: NOW - 31 * DAY, root });
    assert.deepEqual(deleteCandidates({ now: NOW, root }).map((g) => g.gate), []);
    assert.equal(readGateRows({ now: NOW, root }).some((r) => r.gate === "b"), false);
  });

  it("skips malformed rows and rejects invalid verdicts", () => {
    const root = tmpDir("gatestats-");
    recordGateVerdict({ gate: "g", outcome: "pass", at: NOW, root });
    appendFileSync(join(root, "g.jsonl"), "not json\n{\"gate\":\"g\",\"outcome\":\"weird\",\"at\":1}\n");
    assert.equal(readGateRows({ now: NOW, root }).length, 1);
    assert.equal(recordGateVerdict({ gate: "g", outcome: "maybe", root }), false);
    assert.equal(recordGateVerdict({ outcome: "pass", root }), false);
  });

  it("an unsafe gate name cannot escape the root; a failing fs never throws", () => {
    const root = tmpDir("gatestats-");
    recordGateVerdict({ gate: "../../evil", outcome: "pass", at: NOW, root });
    assert.deepEqual(readdirSync(root), [".._.._evil.jsonl"]);
    writeFileSync(join(root, "file"), "");
    assert.equal(recordGateVerdict({ gate: "x", outcome: "pass", root: join(root, "file") }), false);
    assert.deepEqual(readGateRows({ root: join(root, "missing") }), []);
  });
});
