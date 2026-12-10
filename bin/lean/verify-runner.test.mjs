// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { prepareEnv, runVerify, verifyStage, verdictFor, parseBudget, parseObservation, consolidatedReport, reverifySet, renderVerify, testerRunPrompt, DEFAULT_BUDGET } from "./verify-runner.mjs";
import { ENV_UNRUNNABLE } from "./precheck.mjs";
import { parseVerify } from "./verify.mjs";

const fx = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "probes", "node-cli.json"), "utf8"));
const obs = (matches, extra = {}) => JSON.stringify({ ran: "node bin/mycli.mjs", observed: matches ? "ok" : "exit 0", matches, output: "out", ...extra });
/** Stub tester: `plan[ref][requirement]` is a list of successive answers (the last repeats); `calls` records every prompt. */
function stub(plan) {
  const calls = [], idx = {};
  const tester = async ({ ref, prompt }) => {
    const id = /"requirement":"(R\d+)"/.exec(prompt)[1], k = `${ref}${id}`, q = plan[ref]?.[id] ?? [];
    calls.push({ ref, id, prompt }); const i = idx[k] ?? 0; idx[k] = i + 1;
    const a = q[Math.min(i, q.length - 1)]; return a === undefined ? "garbage" : obs(a);
  };
  return { tester, calls };
}
const base = { probes: fx.probes, requirements: fx.requirements, budget: DEFAULT_BUDGET, dirs: { head: "/h", base: "/b" }, scratch: "/s" };
const verdicts = (r) => Object.fromEntries(r.map((x) => [x.requirement, x.verdict]));

describe("verify runner (#6714)", () => {
  it("env: a base that cannot come up is env.unrunnable and the builder gets no round", async () => {
    const env = await prepareEnv({ git: async () => { throw new Error("worktree add failed"); }, baseRef: "origin/staging", baseDir: "/b" });
    assert.equal(env.ok, false); assert.equal(env.code, ENV_UNRUNNABLE);
    let rounds = 0, posted = 0;
    const out = await verifyStage({ mode: "enforce", ...base, env, tester: async () => { throw new Error("never"); }, post: async () => { posted++; }, builderRound: async () => { rounds++; } });
    assert.equal(rounds, 0); assert.equal(out.replaced, false); assert.equal(posted, 1);
  });
  it("env: head and base are prepared once, deps installed on base", async () => {
    const seen = [];
    const env = await prepareEnv({ git: async (a) => { seen.push(a[0]); }, prepareDeps: async (d) => seen.push(d), baseRef: "origin/staging", baseDir: "/b" });
    assert.deepEqual(seen, ["worktree", "/b"]); assert.equal(env.ok, true);
  });
  it("verdicts: pass, fail, no_delta, inconclusive", async () => {
    const m = { matches: true }, n = { matches: false };
    assert.equal(verdictFor({ head: m, base: n }), "pass"); assert.equal(verdictFor({ head: n, base: n }), "fail");
    assert.equal(verdictFor({ head: m, base: m }), "no_delta"); assert.equal(verdictFor({ head: null, base: m }), "inconclusive");
    const { tester } = stub({ head: { R1: [true], R2: [false] }, base: { R1: [true], R2: [false] } });
    assert.deepEqual(verdicts(await runVerify({ ...base, tester })), { R1: "no_delta", R2: "fail" });
    const g = stub({ head: { R1: [true] }, base: { R1: [false] } });
    assert.deepEqual(verdicts(await runVerify({ ...base, tester: g.tester })), { R1: "pass", R2: "inconclusive" });
  });
  it("a failing probe is retried once before it counts, and a flake then passes", async () => {
    const s = stub({ head: { R1: [false, true], R2: [false] }, base: { R1: [false] } });
    const r = await runVerify({ ...base, tester: s.tester });
    assert.equal(r[0].verdict, "pass"); assert.equal(r[0].retried, true);
    assert.equal(r[1].verdict, "fail"); assert.equal(s.calls.filter((c) => c.id === "R2").length, 2);
  });
  it("budget: probes beyond verify.budget.probes are inconclusive and not run", async () => {
    const s = stub({ head: { R1: [true], R2: [true] }, base: { R1: [false], R2: [false] } });
    const r = await runVerify({ ...base, budget: { ...DEFAULT_BUDGET, probes: 1 }, tester: s.tester });
    assert.deepEqual(verdicts(r), { R1: "pass", R2: "inconclusive" }); assert.equal(s.calls.some((c) => c.id === "R2"), false);
    let t = 0;
    const z = await runVerify({ ...base, budget: { ...DEFAULT_BUDGET, seconds: 5 }, tester: s.tester, now: () => (t += 10_000) });
    assert.equal(z.every((x) => x.verdict === "inconclusive"), true);
  });
  it("enforce: only fail triggers ONE consolidated round; re-verify runs failed probes plus a head-only regression", async () => {
    const plan = { head: { R1: [true], R2: [false, false, true] }, base: { R1: [false], R2: [false] } }, s = stub(plan);
    const reports = [], posts = [];
    const out = await verifyStage({ mode: "enforce", ...base, env: { ok: true, headDir: "/h", baseDir: "/b" }, tester: s.tester, post: async (m, b) => posts.push(b), diffFor: () => "DIFF-BODY",
      builderRound: async (r) => { reports.push(r); } });
    assert.equal(reports.length, 1); assert.match(reports[0], /R2: ran .*; expected exit code 2.*; got exit 0/); assert.doesNotMatch(reports[0], /R1:/);
    assert.deepEqual(verdicts(out.results), { R1: "pass", R2: "pass" }); assert.equal(out.replaced, true);
    assert.equal(s.calls.filter((c) => c.id === "R1" && c.ref === "base").length, 1, "regression pass does not re-run base");
    assert.match(posts.at(-1), /FORGE:VERIFY enforce/);
  });
  it("no round when nothing failed; shadow records verdicts and never rounds", async () => {
    let rounds = 0; const events = [];
    const s = stub({ head: { R1: [true], R2: [false] }, base: { R1: [false] } });
    const sh = await verifyStage({ mode: "shadow", ...base, env: { ok: true }, tester: s.tester, post: async () => {}, builderRound: async () => { rounds++; }, ev: (e) => events.push(e) });
    assert.equal(rounds, 0); assert.equal(sh.replaced, false); assert.deepEqual(events.at(-1).verdicts, { R1: "pass", R2: "fail" }); assert.equal(events.at(-1).event, "VERIFY_SHADOW");
    const ok = stub({ head: { R1: [true], R2: [true] }, base: { R1: [false], R2: [false] } });
    await verifyStage({ mode: "enforce", ...base, env: { ok: true }, tester: ok.tester, post: async () => {}, builderRound: async () => { rounds++; } });
    assert.equal(rounds, 0);
  });
  it("tester isolation: no builder reasoning; the diff only on re-verify of a failed probe", async () => {
    const p = fx.probes[0], first = testerRunPrompt({ requirement: "q", probe: p, dir: "/h", scratch: "/s", ref: "head" });
    assert.doesNotMatch(first, /Diff under test/); assert.match(testerRunPrompt({ requirement: "q", probe: p, dir: "/h", scratch: "/s", ref: "head", diff: "d" }), /Diff under test/);
    const s = stub({ head: { R1: [true], R2: [false, false, true] }, base: { R1: [false] } });
    await verifyStage({ mode: "enforce", ...base, env: { ok: true }, tester: s.tester, post: async () => {}, diffFor: () => "SECRET-DIFF", builderRound: async () => {} });
    const withDiff = s.calls.filter((c) => /SECRET-DIFF/.test(c.prompt));
    assert.ok(withDiff.length > 0); assert.ok(withDiff.every((c) => c.id === "R2" && c.ref === "head"));
    assert.equal(s.calls.slice(0, 4).some((c) => /SECRET-DIFF/.test(c.prompt)), false);
  });
  it("FORGE:VERIFY truncates evidence and flags no_delta; helpers", () => {
    const long = "x".repeat(5000), body = renderVerify({ mode: "enforce", results: [{ requirement: "R1", verdict: "no_delta", action: "a", head: { ran: "c", observed: "o", output: long }, base: { output: long } }] });
    assert.ok(body.length < 2500); assert.match(body, /no_delta \(passes on base too/);
    assert.equal(consolidatedReport([{ verdict: "pass" }]), ""); assert.deepEqual(reverifySet([{ requirement: "R1", verdict: "fail" }, { requirement: "R2", verdict: "pass" }]), { failed: ["R1"], regression: ["R2"] });
    assert.equal(parseObservation("no"), null); assert.equal(parseObservation('{"matches":"yes"}'), null);
  });
  it("parseObservation tolerates braces in surrounding prose", () => {
    const ok = '{"ran":"node x.mjs","observed":"printed {3}","matches":true,"output":"3"}';
    assert.equal(parseObservation(ok)?.matches, true);
    assert.equal(parseObservation(ok + "\n\nNote: the {template} path was skipped.")?.matches, true);
    assert.equal(parseObservation("I ran {the probe} first.\n" + ok)?.matches, true);
    assert.equal(parseObservation("I ran {the probe} first.\n" + ok)?.observed, "printed {3}");
    assert.equal(parseObservation('{"a":1} {"matches":"yes"}'), null);
  });
  it("renderVerify escapes backslash before pipe in the Ran cell", () => {
    const body = renderVerify({ mode: "enforce", results: [{ requirement: "R1", verdict: "pass", action: "a", head: { ran: "a\\|b", observed: "o", output: "" } }] });
    assert.ok(body.includes("| a\\\\\\|b |"), body);
  });
  it("renderVerify escapes backslash before pipe in the Observed cell", () => {
    const body = renderVerify({ mode: "enforce", results: [{ requirement: "R1", verdict: "pass", action: "a", head: { ran: "r", observed: "a\\|b\nc", output: "" } }] });
    assert.ok(body.includes("| r | a\\\\\\|b c |"), body);
  });
  it("verify.budget parses with safe defaults and is omitted at the default", () => {
    assert.deepEqual(parseBudget(undefined), DEFAULT_BUDGET); assert.equal(parseBudget({ probes: "-3", turns: "x" }).probes, DEFAULT_BUDGET.probes);
    assert.equal("budget" in parseVerify({}), false); assert.equal(parseVerify({ budget: { probes: 5 } }).budget.probes, 5);
  });
});
