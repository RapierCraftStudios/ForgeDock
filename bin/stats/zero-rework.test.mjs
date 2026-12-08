// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { zeroReworkOf, firstPassOf } from "../lean/fixround.mjs";
import { buildMergeLedger } from "./quality-ledger.mjs";
import { weeklyScorecard, renderWeekly } from "./weekly.mjs";
import { buildScorecard, renderScorecard, SCORECARD_METRICS } from "./scorecard.mjs";

const t = (...xs) => xs.map((x) => (typeof x === "string" ? { trigger: x } : x));

describe("zeroReworkOf (the headline first-pass metric)", () => {
  it("a lane with only its build is zero-rework; transient retries do not count", () => {
    assert.equal(zeroReworkOf(t("plan", "build")), true);
    assert.equal(zeroReworkOf(t("build", "api_error_resume", "ci_unavailable")), true);
  });
  it("every other attempt is rework, including the ones firstPassOf ignores", () => {
    for (const x of ["contract_correction", "context_compact", "context_compact_continue", "context_restart", "recovery", "conformance", "precheck", "enumerating", "some_future_trigger"]) {
      assert.equal(zeroReworkOf(t("build", x)), false, x);
    }
    assert.equal(firstPassOf(t("build", "contract_correction")), true, "the older metric misses contract_correction");
    assert.equal(zeroReworkOf(t("build", "contract_correction")), false);
  });
  it("#6661: an in-session handoff round keeps firstPassOf true but is not zero-rework", () => {
    assert.equal(firstPassOf(t("plan", "build", "handoff")), true);
    assert.equal(zeroReworkOf(t("plan", "build", "handoff")), false);
    assert.equal(firstPassOf(t("plan", "build", "handoff", "conformance")), false, "the post-review conformance round stays rework");
  });
  it("null when it never built or an attempt has no trigger", () => {
    assert.equal(zeroReworkOf([]), null);
    assert.equal(zeroReworkOf(t("plan")), null);
    assert.equal(zeroReworkOf([{ trigger: "build" }, {}]), null);
  });
});

describe("MERGE_LEDGER zero_rework", () => {
  it("is true only for a zero-rework, non-recovered first attempt without CI fix rounds", () => {
    assert.equal(buildMergeLedger({ firstPass: true, zeroRework: true }).zero_rework, true);
    assert.equal(buildMergeLedger({ firstPass: true, zeroRework: false }).zero_rework, false);
    assert.equal(buildMergeLedger({ firstPass: true, zeroRework: true, recovered: true }).zero_rework, false);
    assert.equal(buildMergeLedger({ firstPass: true, zeroRework: true, attempt: 2 }).zero_rework, false);
    assert.equal(buildMergeLedger({ firstPass: true, zeroRework: true, ciFixRounds: 1 }).zero_rework, false);
    assert.equal(buildMergeLedger({ zeroRework: null }).zero_rework, null);
  });
});

describe("weekly scorecard headline", () => {
  const T0 = Date.UTC(2026, 10, 23, 10);
  const rec = (issue, zero) => ({ key: `b#${issue}`, issue, repo: "o/r", version: "1.70.0", spend: [{ t: T0, usd: 2 }], spendUsd: 2, humanTouches: 0, merged: true, mergedAt: T0 + 1000, firstPass: true, zeroRework: zero, queue: null, issueToMergeMs: 1000 });
  it("reports zero-rework % beside merges and $/merge, ahead of first-pass", () => {
    const [w] = weeklyScorecard([rec(1, true), rec(2, false), rec(3, false), rec(4, null)]);
    assert.deepEqual([w.merges, w.zero_rework_pct, w.zero_rework_n, w.first_pass_pct], [4, 1 / 3, 3, 1]);
    const out = renderWeekly([w]);
    const head = out.split("\n").find((l) => l.startsWith("week") && l.includes("merges"));
    assert.match(head, /merges +zero-rework +\$\/merge/);
    assert.match(out, /33% \(3\)/);
  });
});

describe("release scorecard headline", () => {
  const run = (i, trig) => ({ version: "1.0.0", issue: i, finished: true, reason: "merged", remediated: false, wallMs: 600000, verified: true, phases: { implement: { usd: 2, ms: 1 } }, builderAttempts: t(...trig) });
  it("zero_rework_rate is the first metric and counts contract_correction as rework", () => {
    assert.equal(SCORECARD_METRICS[0].key, "zero_rework_rate");
    const records = [run(1, ["build"]), run(2, ["build", "contract_correction"]), run(3, ["build", "context_compact"]), run(4, ["build"])];
    const sc = buildScorecard({ records, release: "1.0.0", minN: 2 });
    assert.equal(sc.values.zero_rework_rate, 0.5);
    assert.match(renderScorecard(sc), /zero-rework lanes \(headline\) \| 50%/);
  });
});
