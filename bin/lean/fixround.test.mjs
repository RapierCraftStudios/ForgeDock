// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// bin/lean siblings (#6716): rollup-runner is not enumerated here. ledger-sweep (#6802) is not enumerated here either.
// bin/lean siblings (#6742): claimed is not enumerated here.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MECHANICAL_KINDS, citesFileLine, freshFix, issueSummary, capText, TRIGGERS, REWORK_TRIGGERS, firstPassOf, formatFirstPassSummary, sessionCostDelta, NARROW_PROMPT_MAX, NARROW_CAPS, mergeNarrowTasks } from "./fixround.mjs";
import { fixSessionPrompt, ciFailurePrompt, narrowFixPrompt, boundDiff } from "./prompts.mjs";

describe("#4363 fresh fix sessions: which rounds, and the prompt caps", () => {
  it("every mechanical kind is fresh; block/contract/conflict kinds are not", () => {
    assert.deepEqual([...MECHANICAL_KINDS], ["precheck", "ci", "docs", "structure", "enumerating", "sequence", "post_merge", "duplicate"]);
    for (const k of MECHANICAL_KINDS) assert.equal(freshFix(k, []), true, k);
    for (const k of ["block", "contract", "base-sync", "ci-unavailable"]) assert.equal(freshFix(k, [{ detail: "src/a.js:1" }]), false, k);
  });

  it("a conformance or review FAIL is fresh only when every failure cites a file:line", () => {
    const cited = [{ code: "c", detail: "R1 partial: null throws (src/foo.js:9)" }, { code: "c", detail: "P1 violated (lib/bar.ts:12)" }];
    const mixed = [...cited, { code: "c", detail: "validate V1 (`npm test`) failed (exit 1)" }];
    for (const k of ["conformance", "review"]) {
      assert.equal(freshFix(k, cited), true, k);
      assert.equal(freshFix(k, mixed), false, `${k}: one failure without a file:line`);
      assert.equal(freshFix(k, []), false, `${k}: no failures`);
    }
  });

  it("file:line detection is codebase-agnostic", () => {
    for (const d of ["app/models.py:42", "cmd/main.go:7", "src/lib.rs:310", "web/src/App.tsx:5", "lib/x/y.rb:1", "@scope/pkg/index.mjs:88", "Foo.java:3"]) {
      assert.equal(citesFileLine([`fails at ${d}`]), true, d);
    }
    for (const d of ["the foo module", "R1 partial", "exit 1: 3 tests failed", "http://host:8080"]) assert.equal(citesFileLine([d]), false, d);
  });

  it("the issue summary drops HTML comments (FORGE:STATE) and is capped", () => {
    const s = issueSummary(`## Problem\nfoo breaks\n\n<!-- FORGE:STATE\n{"v":1}\n-->\n${"y".repeat(5000)}`, 1500);
    assert.doesNotMatch(s, /FORGE:STATE|"v":1/);
    assert.match(s, /^## Problem\nfoo breaks/);
    assert.ok(s.length < 1600);
    assert.equal(capText("abc", 5), "abc");
  });

  it("the issue summary leaves no comment opener for nested or unclosed markers", () => {
    for (const body of ["a <!<!-- x -->-- FORGE:STATE --> b", "a <!-- unclosed FORGE:STATE", "a <!--<!-- x -->--> b"]) {
      assert.doesNotMatch(issueSummary(body), /<!--|<!/);
    }
  });

  it("an oversized task, diff and contract still give a prompt under 60K with the title, summary, contract and diff", () => {
    const diff = Array.from({ length: 50 }, (_, i) => `diff --git a/src/f${i}.js b/src/f${i}.js\n${"+line\n".repeat(2000)}`).join("");
    const contract = { requirements: [{ id: "R1", quote: "q".repeat(50000), disposition: "deliver" }] };
    const p = fixSessionPrompt({ task: `lint failed\n${"z".repeat(200000)}`, diff, stat: " src/f0.js | 2000 +", base: "origin/staging", contract, title: "foo breaks", summary: "foo crashes on null" });
    assert.match(p, /no earlier session/); assert.match(p, /## Issue: foo breaks\nfoo crashes on null/);
    assert.match(p, /"id": "R1"/); assert.match(p, /diff --git a\/src\/f0\.js/); assert.match(p, /git diff origin\/staging\.\.\.HEAD/);
    assert.match(p, /lint failed/); assert.match(p, /Host rules/);
  });
});

describe("#4362 attempt triggers and first pass", () => {
  const t = (...xs) => xs.map((trigger) => ({ trigger }));
  it("the trigger vocabulary is the issue's closed list; rework is a subset", () => {
    assert.deepEqual([...TRIGGERS], ["plan", "build", "block_correction", "block_escalation", "contract_correction", "precheck", "structure", "docs", "enumerating",
      "sequence", "ci_unavailable", "ci_red", "conformance", "review", "merge_ci", "timeout_restart", "recovery", "verifier", "post_merge", "duplicate", "context_restart", "budget_wrapup", "exec_bits", "enum_literals", "thin_probe", "thin_tester"]);
    for (const r of REWORK_TRIGGERS) assert.ok(TRIGGERS.includes(r), r);
  });
  it("firstPassOf: null without a build or with an untagged attempt; rework after the build breaks it, repairs do not", () => {
    assert.equal(firstPassOf(t("plan")), null);
    assert.equal(firstPassOf([{ trigger: "plan" }, {}]), null);
    assert.equal(firstPassOf(t("plan", "build")), true);
    assert.equal(firstPassOf(t("plan", "precheck", "build")), true, "only attempts after the build count");
    assert.equal(firstPassOf(t("plan", "build", "timeout_restart", "recovery", "ci_unavailable", "block_correction")), true);
    for (const r of REWORK_TRIGGERS) assert.equal(firstPassOf(t("plan", "build", r)), false, r);
    const killed = [{ trigger: "plan" }, { trigger: "timeout_restart", restart_of: "build" }];
    assert.equal(firstPassOf(killed), true, "a killed and restarted build still reached the build");
    assert.equal(firstPassOf([...killed, { trigger: "review" }]), false);
    assert.equal(firstPassOf([{ trigger: "timeout_restart", restart_of: "plan" }]), null, "a restarted plan is not the build");
    assert.equal(firstPassOf([{ trigger: "plan" }, { trigger: "context_restart", restart_of: "build" }]), true, "#4390: a context-ceiling restart of the build reached the build");
    assert.equal(firstPassOf(t("plan", "build", "context_restart")), true, "#4390: a context restart is not rework");
  });
  it("formatFirstPassSummary counts only rows that reached the build", () => {
    assert.equal(formatFirstPassSummary([{ first_pass: true }, { first_pass: false }, { issue: 3 }, { first_pass: true }]), "first-pass: 67% (2/3 lanes that reached the build)");
    assert.equal(formatFirstPassSummary([{ first_pass: true }]), "first-pass: 100% (1/1 lane that reached the build)");
    assert.equal(formatFirstPassSummary([{ issue: 1 }]), null);
    assert.equal(formatFirstPassSummary(undefined), null);
  });
});

describe("#7056 sessionCostDelta: an attempt stopped before the CLI reported", () => {
  const stopThen = (est, total, prev = null) => {
    const last = new Map(prev == null ? [] : [["s", prev]]), pending = new Map();
    const stop = sessionCostDelta(last, { sessionId: "s", cost: est, estimated: true, pending });
    return [stop.delta, sessionCostDelta(last, { resume: "s", sessionId: "s", cost: total, pending }).delta, sessionCostDelta(last, { resume: "s", sessionId: "s", cost: total + 1, pending }).delta];
  };
  it("counts the larger of the estimate and the later report, once, and then plain deltas again", () => {
    assert.deepEqual(stopThen(0.5, 0.8), [0.5, 0.3, 1], "the report includes the stopped turns");
    assert.deepEqual(stopThen(0.5, 0.3), [0.5, 0, 1], "a high estimate stays");
    assert.deepEqual(stopThen(0.5, 2.8, 2), [0.5, 0.3, 1], "a session that had reported before");
    assert.deepEqual(stopThen(0.5, 1, 2), [0.5, 1, 1], "a total that restarted does not include them");
  });
  it("several stops of one session add up, and another session is not touched", () => {
    const last = new Map(), pending = new Map(), stop = () => sessionCostDelta(last, { sessionId: "s", cost: 0.5, estimated: true, pending });
    stop(); stop();
    assert.equal(sessionCostDelta(last, { resume: "x", sessionId: "x", cost: 1, pending }).delta, 1);
    assert.equal(sessionCostDelta(last, { resume: "s", sessionId: "s", cost: 1.25, pending }).delta, 0.25);
  });
});

describe("#4407 sessionCostDelta: per-attempt cost from a resumed session's running total", () => {
  it("a session of N attempts: the deltas sum to the final session total", () => {
    const last = new Map(), totals = [2.33, 2.41, 15.25, 16.31];
    const ds = totals.map((cost, i) => sessionCostDelta(last, { resume: i ? "s" : null, sessionId: "s", cost }));
    assert.deepEqual(ds.map((d) => d.session), totals);
    assert.equal(Math.round(ds.reduce((a, d) => a + d.delta, 0) * 1e9) / 1e9, 16.31);
    assert.deepEqual(ds.map((d) => d.delta), [2.33, 0.08, 12.84, 1.06]);
  });

  it("a fresh call, an unknown session and a total below the previous one count in full", () => {
    const last = new Map([["s", 5]]);
    assert.equal(sessionCostDelta(last, { resume: null, sessionId: "s", cost: 1 }).delta, 1, "fresh");
    assert.equal(sessionCostDelta(new Map(), { resume: "x", sessionId: "x", cost: 3 }).delta, 3, "unknown session");
    const l2 = new Map([["s", 5]]);
    assert.equal(sessionCostDelta(l2, { resume: "s", sessionId: "s", cost: 2 }).delta, 2, "below the previous total");
  });

  it("a non-finite cost yields nulls and leaves the map alone", () => {
    const last = new Map([["s", 1]]);
    assert.deepEqual(sessionCostDelta(last, { resume: "s", sessionId: "s", cost: null }), { delta: null, session: null });
    assert.deepEqual(sessionCostDelta(last, { resume: "s", sessionId: "s", cost: NaN }), { delta: null, session: null });
    assert.deepEqual([...last], [["s", 1]]);
  });

  it("a resume that returns a new session id: the next resume of that id subtracts its total", () => {
    const last = new Map();
    sessionCostDelta(last, { resume: null, sessionId: "a", cost: 1 });
    assert.equal(sessionCostDelta(last, { resume: "a", sessionId: "b", cost: 1.5 }).delta, 0.5);
    assert.equal(sessionCostDelta(last, { resume: "b", sessionId: "b", cost: 2 }).delta, 0.5);
  });
});

describe("#4987 CI fix prompt: unrelated failures", () => {
  it("tells the builder an out-of-diff failing check is a note, not an amendment", () => {
    const p = ciFailurePrompt([{ job: "core-tests" }], "ci");
    assert.match(p, /not an amendment/);
    assert.match(p, /unknown amendment kinds are rejected/);
  });
});

describe("#5348 narrow fix profile: safety ceiling", () => {
  const big = "x".repeat(200000);
  const contract = { requirements: [{ id: "R1", quote: big }], deliverables: Array.from({ length: 200 }, (_, i) => ({ id: `D${i}`, path: `p/${i}.mjs`, change: big })), preserve: [{ id: "P1", what: big }], validate: [{ id: "V1", command: big }] };
  it("stays under the safety ceiling on worst-case inputs and reports what it cut (#6734)", () => {
    const p = narrowFixPrompt({ task: big, contract, files: Array.from({ length: 500 }, (_, i) => `dir/file-${i}.test.mjs`) });
    assert.ok(p.length <= NARROW_PROMPT_MAX, "the safety ceiling still holds on worst-case input");
  });
  it("carries the contract excerpt, the failure and the files, and none of the diff, summary or lane text", () => {
    const p = narrowFixPrompt({ task: "enumerating test a.test.mjs misses `foo`", contract: { deliverables: [{ id: "D1", path: "bin/x.mjs", change: "add foo" }], requirements: [{ quote: "SECRET-QUOTE" }] }, files: ["a.test.mjs"] });
    assert.match(p, /bin\/x\.mjs/); assert.match(p, /misses `foo`/); assert.match(p, /- a\.test\.mjs/);
    assert.doesNotMatch(p, /SECRET-QUOTE|## Diff|## Issue/);
  });
  it("is far smaller than the diff-carrying fix prompt", () => {
    const diff = "+line\n".repeat(20000);
    assert.ok(narrowFixPrompt({ task: "t", contract, files: ["a"] }).length < fixSessionPrompt({ task: "t", diff, contract }).length / 2);
  });
  it("mergeNarrowTasks: one task, a section per pending fix, empty ones dropped", () => {
    assert.equal(mergeNarrowTasks([{ title: "A", text: "fix a" }, { title: "B", text: " " }, { title: "C", text: "fix c" }]), "### A\nfix a\n\n### C\nfix c");
    assert.equal(mergeNarrowTasks(null), "");
  });
});

// #6713: sibling module "probes" (bin/lean/probes.mjs) is not enumerated here.

describe("#6734 truncation is reported, never silent", () => {
  it("capText reports dropped chars to onTruncate and keeps its marker", () => {
    const seen = [];
    const out = capText("a".repeat(30), 10, (t) => seen.push(t));
    assert.deepEqual(seen, [{ dropped_chars: 20, kept_chars: 10 }]);
    assert.match(out, /\[\.\.\. 20 more characters cut\]/);
    capText("short", 10, (t) => seen.push(t));
    assert.equal(seen.length, 1, "no event when nothing is cut");
  });
  it("a prompt carrying an oversized task reports the part that was cut", () => {
    const seen = [];
    narrowFixPrompt({ task: "z".repeat(NARROW_CAPS.task + 50), contract: {}, files: [], onTruncate: (t) => seen.push(t) });
    assert.ok(seen.some((t) => t.part === "task" && t.dropped_chars === 50));
  });
});

describe("#6734 boundDiff reports the cut and keeps contract files first", () => {
  const chunk = (p, n) => `diff --git a/${p} b/${p}\n${"+x\n".repeat(n)}`;
  it("onTruncate carries byte counts, and a priority file survives over an earlier larger one", () => {
    const seen = [];
    const diff = chunk("a.js", 400) + chunk("b.js", 20);
    const out = boundDiff(diff, { maxBytes: 200, priority: ["b.js"], onTruncate: (t) => seen.push(t) });
    assert.match(out, /diff --git a\/b\.js/); assert.match(out, /- a\.js/);
    assert.equal(seen.length, 1); assert.equal(seen[0].omitted_files, 1); assert.ok(seen[0].dropped_bytes > 1000);
  });
  it("no event when the diff fits", () => {
    const seen = [];
    boundDiff(chunk("a.js", 2), { maxBytes: 1000, onTruncate: (t) => seen.push(t) });
    assert.equal(seen.length, 0);
  });
});

describe("#6734 docs/engine-caps.md inventory", () => {
  const doc = readFileSync(new URL("../../docs/engine-caps.md", import.meta.url), "utf8");
  it("lists each remaining cap with its location, origin and a safety|relevance|arbitrary class", () => {
    for (const name of ["DEFAULT_CONTEXT_BYTES", "FIX_PROMPT_MAX", "NARROW_PROMPT_MAX", "RESTART_DIFF_MAX_BYTES", "REVIEW_DIFF_MAX_BYTES", "LOG_CAP", "VERIFY_TEXT_CAP", "EVIDENCE_CAP", "BIND_MAX"]) assert.ok(doc.includes(name), name);
    const rows = doc.split("\n").filter((l) => /^\| `/.test(l));
    assert.ok(rows.length >= 10);
    for (const r of rows) assert.match(r, /safety|relevance|arbitrary/, r);
  });
  it("names every TRUNCATED event the engine emits", () => {
    for (const e of ["CONTEXT_PACK_TRUNCATED", "FIX_PROMPT_TRUNCATED", "REVIEW_DIFF_TRUNCATED", "CI_LOG_TRUNCATED"]) assert.ok(doc.includes(e), e);
  });
});

// #6715: sibling module "testpolicy" (bin/lean/testpolicy.mjs) is not enumerated here.

// #6714: sibling module "verify-runner" (bin/lean/verify-runner.mjs) is not enumerated here.
// #6649: sibling module "prodwatch-digest" (bin/lean/prodwatch-digest.mjs) is not enumerated here.
