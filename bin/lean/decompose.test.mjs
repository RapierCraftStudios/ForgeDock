// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #4396: decomposition gate (independence and size) and the batch report's decomposed vs single-lane $/parent line.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { splitGate, rationaleLine, decomposeDecision, formatDecompositionSummary, SPLIT_MIN_FILES, SPLIT_MIN_LINES } from "./decompose.mjs";
import { classifyBlock } from "./lean.mjs";
import { orchestrate } from "./orchestrate.mjs";

const sub = (paths) => ({ title: "t", body: "b", ...(paths ? { paths } : {}) });

describe("splitGate (#4396)", () => {
  it("admits parts with disjoint paths and records independent", () => {
    const g = splitGate({ subissues: [sub(["src/a", "docs/a.md"]), sub(["./src/b/"]), sub(["src/ab"])] });
    assert.equal(g.ok, true);
    assert.deepEqual(g.rationale, { independent: true, oversize: false, overlaps: [], missing: [], size: null });
  });

  it("rejects overlapping parts (same file, or a file under another part's directory) within the size budget", () => {
    for (const [a, b] of [["src/alerts", "src/alerts/routing.ts"], ["src/x.ts", "./src/x.ts"]]) {
      const g = splitGate({ subissues: [sub([a]), sub([b])], size: { files: 3, lines: 200 } });
      assert.equal(g.ok, false, `${a} ~ ${b}`);
      assert.match(g.problem, /parts overlap/);
      assert.match(g.problem, /ordered checklist/);
      assert.match(g.problem, /within the 25-file \/ 1500-line budget/);
    }
  });

  it("reads the #4385 per-sub-issue files as the declared area, alone or with paths", () => {
    const f = (files, paths) => ({ title: "t", body: "b", files, ...(paths ? { paths } : {}) });
    assert.equal(splitGate({ subissues: [f(["src/a.ts"]), f(["/src/b.ts"])] }).ok, true);
    const g = splitGate({ subissues: [f(["src/a.ts"]), f(["src/b.ts"], ["src/a.ts"])] });
    assert.equal(g.ok, false);
    assert.match(g.problem, /0:src\/a\.ts ~ 1:src\/a\.ts/);
  });

  it("rejects a split whose parts declare no paths and that has no size estimate", () => {
    const g = splitGate({ subissues: [sub(), sub(["src/b"])] });
    assert.equal(g.ok, false);
    assert.match(g.problem, /sub-issue\(s\) 0 declare no "paths"/);
    assert.match(g.problem, /no "size" estimate/);
  });

  it("admits overlapping parts when the size estimate exceeds the budget (files or lines); ignores a non-numeric size", () => {
    const parts = [sub(["src/a"]), sub(["src/a/x.ts"])];
    assert.equal(splitGate({ subissues: parts, size: { files: SPLIT_MIN_FILES + 1 } }).rationale.oversize, true);
    const g = splitGate({ subissues: parts, size: { lines: SPLIT_MIN_LINES + 1 } });
    assert.deepEqual({ ok: g.ok, independent: g.rationale.independent, oversize: g.rationale.oversize }, { ok: true, independent: false, oversize: true });
    assert.equal(splitGate({ subissues: parts, size: { files: SPLIT_MIN_FILES, lines: SPLIT_MIN_LINES } }).ok, false, "at the budget is not over it");
    assert.equal(splitGate({ subissues: parts, size: { files: "99" } }).ok, false);
  });

  it("rationaleLine names independence, overlaps and size against the budget", () => {
    const g = splitGate({ subissues: [sub(["src/a"]), sub(["src/a/x.ts"])], size: { files: 40, lines: 3000 } });
    assert.equal(rationaleLine(g.rationale), "independent: no (overlaps 0:src/a ~ 1:src/a/x.ts); size: 40 files, 3000 lines vs budget 25 files / 1500 lines -> oversize yes");
    assert.equal(rationaleLine(null), "");
  });

  it("classifyBlock turns an unjustified split into an untyped block and carries the rationale of an admitted one", () => {
    const bad = classifyBlock({ block: { kind: "split-required", subissues: [sub(["src/a"]), sub(["src/a"])] } }, 7);
    assert.equal(bad.kind, "untyped");
    assert.match(bad.problem, /split is not justified/);
    const ok = classifyBlock({ block: { kind: "split-required", subissues: [sub(["src/a"]), { ...sub(["src/b"]), depends_on: [0] }] } }, 7);
    assert.equal(ok.kind, "split");
    assert.equal(ok.rationale.independent, true);
    assert.deepEqual(ok.subissues.map((s) => s.dependsOn), [[], [0]]);
  });
});

describe("formatDecompositionSummary (#4396)", () => {
  it("is null when no row decomposed", () => {
    assert.equal(formatDecompositionSummary([{ issue: 1, outcome: "merged", cost_usd: 3 }]), null);
    assert.equal(formatDecompositionSummary(undefined), null);
    assert.equal(formatDecompositionSummary([{ issue: 1, outcome: "decomposed", subissues: [] }]), null);
  });

  it("sums a parent with its sub-lanes (recursively) and compares with merged single-lane parents", () => {
    const rows = [
      { issue: 1, outcome: "decomposed", cost_usd: 2, subissues: [11, 12, 13] },
      { issue: 11, outcome: "merged", cost_usd: 4 },
      { issue: 12, outcome: "decomposed", cost_usd: 1, subissues: [121] },
      { issue: 121, outcome: "merged", cost_usd: 3 },
      { issue: 2, outcome: "merged", cost_usd: 5 },
      { issue: 3, outcome: "merged", cost_usd: 7 },
      { issue: 4, outcome: "needs-human", cost_usd: 9 },
    ];
    assert.equal(formatDecompositionSummary(rows), "decomposition: 1 decomposed parent $10.00/parent (3 sub-lanes, 1 outside this batch); 2 single-lane $6.00/parent");
  });

  it("reports no single-lane parents as none and guards a cycle", () => {
    const rows = [{ issue: 1, outcome: "decomposed", cost_usd: 1, subissues: [2] }, { issue: 2, outcome: "decomposed", cost_usd: 1, subissues: [1] }];
    assert.match(formatDecompositionSummary([{ issue: 1, outcome: "decomposed", cost_usd: 2, subissues: [5] }]), /^decomposition: 1 decomposed parent \$2\.00\/parent \(0 sub-lanes, 1 outside this batch\); single-lane none$/);
    assert.ok(formatDecompositionSummary(rows));
  });

  it("the batch row keeps the lane's subissues and decomposition, so the report links a parent to its sub-lanes", async () => {
    const rationale = { independent: true, oversize: false, overlaps: [], missing: [], size: null };
    const script = { 1: { terminalReason: "decomposed", cost_usd: 2, subissues: [8], decomposition: rationale }, 8: { terminalReason: "merged", cost_usd: 4 }, 2: { terminalReason: "merged", cost_usd: 1 } };
    const rows = await orchestrate({ issues: [1, 2], parallel: 1, readBody: async () => "", runOne: async (n) => script[n] });
    const r1 = rows.find((r) => r.issue === 1);
    assert.deepEqual(r1.subissues, [8]);
    assert.deepEqual(r1.decomposition, rationale);
    assert.equal(formatDecompositionSummary(rows), "decomposition: 1 decomposed parent $6.00/parent (1 sub-lane); 1 single-lane $1.00/parent");
  });
});

describe("decomposeDecision (#6563)", () => {
  const mk = (n, pathOf) => ({
    requirements: Array.from({ length: n }, (_, i) => ({ id: `R${i + 1}`, quote: `requirement ${i + 1}`, disposition: "deliver" })),
    deliverables: Array.from({ length: n }, (_, i) => ({ id: `D${i + 1}`, path: pathOf(i), change: "c", requirements: [`R${i + 1}`] })),
  });

  it("splits 9 requirements in 3 disjoint path clusters into one sub-issue per cluster", () => {
    const d = decomposeDecision(mk(9, (i) => `area${i % 3}/f.mjs`));
    assert.equal(d.verdict, "split");
    assert.equal(d.count, 9);
    assert.equal(d.clusters.length, 3);
    assert.equal(d.subissues.length, 3);
    assert.deepEqual(d.subissues[0].files, ["area0/f.mjs"]);
    assert.equal(d.rationale.independent, true);
    assert.deepEqual(d.clusters.map((c) => c.requirements.length), [3, 3, 3]);
  });

  it("keeps 9 requirements sharing a hub file in one coupled lane", () => {
    const c = mk(9, (i) => (i < 8 ? `src/a${i}.mjs` : "src/hub.mjs"));
    c.deliverables.forEach((d) => d.requirements.push("R9")); // R9 touches every file: one cluster
    const d = decomposeDecision(c);
    assert.equal(d.verdict, "single");
    assert.equal(d.coupled, true);
    assert.equal(d.clusters.length, 1);
    assert.deepEqual(d.subissues, []);
  });

  it("treats a file under another requirement's directory as the same cluster", () => {
    const d = decomposeDecision(mk(9, (i) => (i === 0 ? "src" : `src/f${i}.mjs`)));
    assert.equal(d.verdict, "single");
    assert.equal(d.coupled, true);
  });

  it("stays single below the threshold, honours maxRequirements, and ignores non-deliver rows", () => {
    assert.equal(decomposeDecision(mk(8, (i) => `d${i}/x`)).verdict, "single");
    assert.equal(decomposeDecision(mk(8, (i) => `d${i}/x`)).reason, "below-threshold");
    assert.equal(decomposeDecision(mk(4, (i) => `d${i}/x`), { maxRequirements: 4 }).verdict, "split");
    const c = mk(9, (i) => `d${i}/x`);
    c.requirements.slice(0, 2).forEach((r) => { r.disposition = "defer"; });
    const d = decomposeDecision(c);
    assert.equal(d.count, 7);
    assert.equal(d.verdict, "single");
  });

  it("stays single when a requirement names no path", () => {
    const c = mk(9, (i) => `d${i}/x`);
    c.deliverables.pop();
    const d = decomposeDecision(c);
    assert.equal(d.verdict, "single");
    assert.equal(d.reason, "requirements-without-paths");
    assert.equal(decomposeDecision({}).verdict, "single");
  });
});
