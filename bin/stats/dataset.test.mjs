// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { datasetRows, readDatasetRows, FEATURE_EVENTS } from "./dataset.mjs";
import { parseArgs, runStats } from "./index.mjs";

const at = (n) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();
const usage = (trigger, cost, phase = "implement") => ({ event: "PHASE_ATTEMPT_USAGE", phase, attempt: 1, trigger, cost_usd_delta: cost, usage: {} });
const run = (id, over = {}) => [
  { event: "RUN_START", run: id, issue: 7, repo: "o/r", version: "1.2.3", ts: at(0) },
  { event: "INPUT_SNAPSHOT", title: "t", body: "b", labels: ["x"], snapshot_version: 1 },
  { event: "CONTEXT_PACK", found: 5, items: 3, bytes: 900, truncated: 1 },
  { event: "BUILDER_PREROUTE", class: "small", reason: "r1" },
  { event: "CONTRACT_FROZEN", hash: "h", requirements: 4, deferred: 1, named_files: 2 },
  { event: "CONTEXT_PREDICT", estimate_tokens: 99999 },
  { event: "DECISION_LOG", decision: "builder_tier", policy: "rule", arm: "top", arms: { top: 1 }, p: 1, context: {} },
  usage("plan", 0.1, "plan"), usage("build", 1), usage("conformance", 0.5),
  { event: "RUN_TERMINAL", reason: "merged", code: "ok", wall_ms: 5000, ts: at(5) },
];
const clone = (x) => JSON.parse(JSON.stringify(x));

describe("datasetRows", () => {
  it("one row per run, with a recovery run ordinal and flag", () => {
    const evs = [...run("a"), { event: "RUN_START", run: "b", issue: 7, repo: "o/r", ts: at(10) }, { event: "RECOVERY_START", code: "x", attempt: 2 }, ...run("c")];
    const rows = datasetRows(evs);
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map((r) => [r.ordinal, r.recovery]), [[1, false], [2, true], [3, false]]);
    assert.equal(rows[0].schema_version, 1);
    assert.equal(rows[0].engine_version, "1.2.3");
    assert.deepEqual(rows[0].features, { input_snapshot: { title: "t", body: "b", labels: ["x"], snapshot_version: 1 }, preroute_class: "small", preroute_reason: "r1",
      named_files: 2, requirements: 4, deferred: 1, context_estimate_bytes: 900, context_pack: { found: 5, items: 3, bytes: 900, truncated: 1 } });
    assert.equal(rows[0].decisions[0].p, 1);
    assert.deepEqual(rows[0].labels, { terminal_reason: "merged", terminal_code: "ok", merged: true, first_pass: false, rework_n: 1, rework_triggers: ["conformance"],
      total_cost_usd: 1.6, rework_cost_usd: 0.5, wall_ms: 5000, labels_complete: true });
  });
  it("a run with no frozen contract has null features but keeps labels (cost never leaks into features)", () => {
    const evs = run("a").filter((e) => e.event !== "CONTRACT_FROZEN");
    const [r] = datasetRows(evs);
    assert.equal(r.frozen, false);
    assert.equal(r.features, null);
    assert.equal(r.labels.merged, true);
    assert.equal(r.labels.total_cost_usd, 1.6);
  });
  it("a pre-trigger-era log has labels_complete false and no first_pass or rework", () => {
    const evs = run("a").map((e) => (e.event === "PHASE_ATTEMPT_USAGE" ? { ...e, trigger: undefined } : e));
    const [r] = datasetRows(evs);
    assert.equal(r.labels.labels_complete, false);
    assert.equal(r.labels.first_pass, null);
    assert.equal(r.labels.rework_n, null);
    assert.equal(r.labels.rework_triggers, null);
    const legacy = datasetRows([{ event: "RUN_START", run: "o", issue: 1 }, { event: "PHASE_COMMIT", phase: "implement", usage: {} }, { event: "RUN_TERMINAL", reason: "merged" }]);
    assert.equal(legacy[0].labels.labels_complete, false);
  });
  it("a zero-rework merge is first_pass", () => {
    const evs = run("a").filter((e) => e.trigger !== "conformance");
    assert.equal(datasetRows(evs)[0].labels.first_pass, true);
  });
  it("LEAK GUARD: no feature column depends on an event after CONTRACT_FROZEN", () => {
    const base = run("a");
    const fz = base.findIndex((e) => e.event === "CONTRACT_FROZEN");
    const mutated = clone(base).map((e, i) => {
      if (i <= fz) return e;
      if (e.event === "CONTEXT_PREDICT") return { ...e, estimate_tokens: 1 };
      if (e.event === "PHASE_ATTEMPT_USAGE") return { ...e, cost_usd_delta: 50 };
      if (e.event === "RUN_TERMINAL") return { ...e, reason: "failed" };
      return e;
    });
    // events of every kind a feature may read, repeated after the freeze with different values, must be ignored
    const late = [{ event: "INPUT_SNAPSHOT", title: "LATE" }, { event: "CONTEXT_PACK", found: 0, items: 0, bytes: 1 }, { event: "BUILDER_PREROUTE", class: "LATE", reason: "LATE" }];
    mutated.splice(fz + 1, 0, ...late);
    const [a] = datasetRows(base), [b] = datasetRows(mutated);
    assert.deepEqual(b.features, a.features);
    assert.notDeepEqual(b.labels, a.labels, "labels do read the whole run");
    assert.ok(FEATURE_EVENTS.every((k) => k !== "CONTEXT_PREDICT" && k !== "PHASE_ATTEMPT_USAGE" && k !== "RUN_TERMINAL" && k !== "BUILDER_ROUTE"));
  });
});

describe("export-dataset CLI", () => {
  const dir = mkdtempSync(join(tmpdir(), "ds-"));
  const log = (name, evs) => writeFileSync(join(dir, name), evs.map((e) => JSON.stringify(e)).join("\n") + "\n");
  log("o__r__9.jsonl", run("z").map((e) => (e.issue ? { ...e, issue: 9 } : e)));
  log("o__r__2.jsonl", run("y").map((e) => (e.issue ? { ...e, issue: 2 } : e)));
  log("p__q__3.jsonl", run("x").map((e) => (e.repo ? { ...e, repo: "p/q", issue: 3 } : e)));
  it("is sorted, repo/since filtered, and byte-identical across runs", async () => {
    const out1 = join(dir, "a.out"), out2 = join(dir, "b.out");
    const argv = (o) => ["--export-dataset", o, "--repo", "o/r"];
    const deps = { runsDir: dir };
    const w = process.stdout.write; process.stdout.write = () => true;
    try { assert.equal(await runStats(argv(out1), deps), 0); assert.equal(await runStats(argv(out2), deps), 0); } finally { process.stdout.write = w; }
    const text = readFileSync(out1, "utf8");
    assert.equal(text, readFileSync(out2, "utf8"));
    assert.deepEqual(text.trim().split("\n").map((l) => JSON.parse(l).issue), [2, 9]);
    assert.equal(readDatasetRows(dir, { repo: "o/r", sinceMs: Date.parse("2027-01-01") }).length, 0);
    assert.equal(readDatasetRows(dir, { repo: "p/q" }).length, 1);
  });
  it("parses the flag", () => {
    assert.equal(parseArgs(["--export-dataset", "x.jsonl"]).exportDataset, "x.jsonl");
    assert.throws(() => parseArgs(["--export-dataset"]), /needs a value/);
  });
});
