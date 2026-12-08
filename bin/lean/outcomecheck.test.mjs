// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseOutcomeSection, verdict, darkMerge, diagnosticsOnly } from "./outcomecheck.mjs";
import { bindDeclared, evaluateOutcomes, pendingOutcomes, outcomeRecord, AWAITING_OUTCOME_LABEL } from "./outcomestate.mjs";
import { closePlan } from "./conformance.mjs";

const T0 = Date.parse("2026-11-01T00:00:00Z"), D = 24 * 3600e3;
const BODY = "## Problem\nslow\n\n## Outcome\n- Check: `./measure --rate`\n- Target: >= 0.95\n- Window: 7d\n\n## Acceptance Criteria\n- R1\n";
const decl = parseOutcomeSection(BODY);
const contract = { requirements: [{ id: "R1", disposition: "deliver" }] };
const trusted = (body) => ({ authorAssociation: "OWNER", author: { login: "bot" }, body });
const pending = (o = {}) => trusted(`<!-- FORGE:OUTCOME -->\n## Outcome: pending\n${JSON.stringify({ state: "pending", check: "declared", declared: true, run: "./measure --rate", threshold: { op: ">=", value: 0.95 }, window_ms: 7 * D, pr: 11, attempts: [], at: new Date(T0).toISOString(), ...o })}\n`);

function world({ comments = [], out = "0.97", code = 0 } = {}) {
  const w = { gh: [], spawned: [] };
  w.io = {
    gh: async (a) => {
      w.gh.push(a);
      const k = a.slice(0, 2).join(" ");
      if (k === "issue view") return JSON.stringify({ number: 9, state: "OPEN", body: BODY, labels: [], comments });
      if (k === "issue list") return JSON.stringify([{ number: 9 }]);
      return "";
    },
    git: async () => "",
  };
  w.spawn = async (o) => { w.spawned.push(o.run); return { code, stdout: out, stderr: "" }; };
  return w;
}
const evalAt = (w, now) => evaluateOutcomes({ issues: [9], repo: "o/r", def: "main", cwd: "/repo", io: w.io, now, config: { env: [], timeoutS: 5 }, env: {}, spawn: w.spawn });
const calls = (w, k) => w.gh.filter((a) => a.slice(0, 2).join(" ") === k);
const bodyOf = (a) => a[a.indexOf("--body") + 1];

describe("outcome check section (#6739)", () => {
  it("R1 R2 R13: parses command, threshold and window from any repo's section", () => {
    assert.deepEqual(decl, { run: "./measure --rate", threshold: { op: ">=", value: 0.95 }, windowMs: 7 * D });
    assert.equal(parseOutcomeSection("## Outcome\n```\ncurl -s x/stats\n```\nTarget: < 200\n").run, "curl -s x/stats");
    assert.equal(parseOutcomeSection("## Outcome\nCheck: `x`\nTarget: <= 5\n").windowMs, 7 * D);
  });
  it("no outcome section, no command or no target is null", () => {
    for (const b of [null, "", "## Problem\nx", "## Outcome\nCheck: `x`\n", "## Outcome\nTarget: >= 1\n", "mention of outcome: >= 1 `x`"]) assert.equal(parseOutcomeSection(b), null);
  });
  it("verdict judges the target", () => {
    assert.equal(verdict({ observed: 0.97, threshold: decl.threshold }), "met");
    assert.equal(verdict({ observed: 0.9, threshold: decl.threshold }), "missed");
    assert.equal(verdict({ observed: 5, threshold: { op: "<", value: 5 } }), "missed");
    assert.equal(verdict({ observed: null, threshold: decl.threshold }), null);
  });
});

describe("dark merge (#6739)", () => {
  it("R7 R8: a flag off or under 100%, or a diagnostics-only change, is dark; a live change is not", () => {
    assert.equal(darkMerge({ modes: [{ flag: "f", mode: "off", live: false }] }).dark, true);
    assert.equal(darkMerge({ diagnostics: diagnosticsOnly(["src/telemetry/log.mjs", "src/a.test.mjs"]) }).dark, true);
    assert.equal(darkMerge({ modes: [{ flag: "f", mode: "on", live: true }] }).dark, false);
    assert.equal(darkMerge({}).dark, false);
  });
  it("diagnosticsOnly: behaviour files, empty and docs-only changes are not diagnostics", () => {
    assert.equal(diagnosticsOnly(["src/router.mjs", "src/metrics.mjs"]), false);
    assert.equal(diagnosticsOnly([]), false);
    assert.equal(diagnosticsOnly(["README.md"]), false);
  });
  it("closePlan: a dark merge of an outcome issue is partial; a live one, and a no-outcome issue, still complete", () => {
    const p = closePlan(contract, { outcomeCheck: decl, dark: true });
    assert.deepEqual([p.reason, p.held], ["partial", "dark-merge"]);
    assert.equal(closePlan(contract, { outcomeCheck: decl, dark: false }).reason, "completed");
    assert.equal(closePlan(contract, { dark: true }).reason, "completed");
  });
});

describe("awaiting outcome (#6739)", () => {
  it("R3 R4: binds a pending record and workflow:awaiting-outcome, leaving the issue open", async () => {
    const w = world();
    const rec = await bindDeclared({ gh: w.io.gh, repo: "o/r", issue: 9, decl, pr: 11, authorTrusted: true, now: () => T0 });
    assert.equal(rec.pr, 11);
    assert.equal(outcomeRecord(bodyOf(calls(w, "issue comment")[0])).state, "pending");
    assert.ok(calls(w, "issue edit")[0].includes(AWAITING_OUTCOME_LABEL));
    assert.equal(calls(w, "issue close").length, 0);
  });
  it("a still-pending issue is not bound twice", async () => {
    const w = world({ comments: [pending()] });
    assert.equal(await bindDeclared({ gh: w.io.gh, repo: "o/r", issue: 9, decl, authorTrusted: true }), null);
    assert.equal(calls(w, "issue comment").length, 0);
  });
  it("pendingOutcomes lists the open awaiting-outcome issues", async () => {
    const w = world();
    assert.deepEqual(await pendingOutcomes({ repo: "o/r", io: w.io }), [9]);
    assert.ok(calls(w, "issue list").some((a) => a.includes(AWAITING_OUTCOME_LABEL)));
  });
  it("inside the window nothing runs", async () => {
    const w = world({ comments: [pending()] });
    assert.equal((await evalAt(w, T0 + D))[0].outcome, "outcome-pending");
    assert.equal(w.spawned.length, 0);
  });
  it("R5 met: closes as completed with the numbers", async () => {
    const w = world({ comments: [pending()] });
    const rows = await evalAt(w, T0 + 8 * D);
    assert.equal(rows[0].outcome, "outcome-met");
    assert.deepEqual(w.spawned, ["./measure --rate"]);
    const rec = outcomeRecord(bodyOf(calls(w, "issue comment")[0]));
    assert.deepEqual([rec.state, rec.observed], ["met", 0.97]);
    assert.ok(calls(w, "issue close")[0].includes("completed"));
  });
  it("R6 missed: back in the queue (label removed, not closed) with numbers and prior attempts", async () => {
    const w = world({ comments: [pending({ attempts: [{ pr: 5, observed: 0.5 }] })], out: "0.6" });
    const rows = await evalAt(w, T0 + 8 * D);
    assert.equal(rows[0].outcome, "outcome-missed");
    assert.equal(calls(w, "issue close").length, 0);
    assert.ok(calls(w, "issue edit").some((a) => a.includes("--remove-label") && a.includes(AWAITING_OUTCOME_LABEL)));
    const text = bodyOf(calls(w, "issue comment")[0]);
    assert.match(text, /PR #5: observed 0\.5/); assert.match(text, /PR #11: observed 0\.6/);
  });
  it("a rebind after a miss carries the prior attempts", async () => {
    const missed = trusted(`<!-- FORGE:OUTCOME -->\n## Outcome: missed\n${JSON.stringify({ state: "missed", check: "declared", declared: true, observed: 0.6, pr: 11, attempts: [{ pr: 5, observed: 0.5 }] })}\n`);
    const w = world({ comments: [pending(), missed] });
    const rec = await bindDeclared({ gh: w.io.gh, repo: "o/r", issue: 9, decl, pr: 12, authorTrusted: true });
    assert.deepEqual(rec.attempts, [{ pr: 5, observed: 0.5 }, { pr: 11, observed: 0.6 }]);
  });
  it("no data after the window is unknown, not met", async () => {
    const w = world({ comments: [pending()], code: 1 });
    assert.equal((await evalAt(w, T0 + 8 * D))[0].outcome, "outcome-unknown");
    assert.equal(calls(w, "issue close").length, 0);
  });
});

describe("no-outcome issue (#6739)", () => {
  it("lean.mjs only waits when an outcome is declared; the plain close path is untouched", () => {
    const src = readFileSync(new URL("./lean.mjs", import.meta.url), "utf8");
    assert.match(src, /const outcomeWait = Boolean\(outcomeDecl\) && closing\.reason === "completed"/);
  });
});
