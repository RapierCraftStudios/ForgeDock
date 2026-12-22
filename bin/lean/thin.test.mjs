// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseLaneMode, parseThinConfig, parseManifest, parseThinArtifact, keepRedOnBase, trustedIssueText, testerPrompt, feedbackPrompt, parseDisputes, adjudicatePrompt, parseRuling, makeStuckDetector, probeCommand, snapshotProbeDir, sealProbeDir, isGeneratedProbeEntry, thinContract, renderThinArtifact, DROP_REASONS, DEFAULT_PROBE_TIMEOUT_S, THIN_PROBES_MARKER, issueClass, thinBuildPrompt, runThinStep, THIN_TESTER_SYSTEM, runThinGate, adjudicateDisputes, readThinArtifact, renderThinArtifactParts, ADJUDICATED_INVALID, STOP_REASONS, chargeChecks, failingKind } from "./thin.mjs";
import { validateContract } from "./conformance.mjs";
import { ENV_UNRUNNABLE } from "./precheck.mjs";

const man = (id, extra = {}) => ({ id, file: `${id}.sh`, checks: `checks ${id}`, base_result: "fail", base_reason: "r", ...extra });

describe("thin config (#6767)", () => {
  it("lane_mode defaults to current; only thin selects thin", () => {
    assert.equal(parseLaneMode(undefined), "current");
    assert.equal(parseLaneMode("bogus"), "current");
    assert.equal(parseLaneMode(" Thin "), "thin");
  });
  it("tester model defaults to the reviewer model, the probe timeout to the precheck timeout, and states its reason", () => {
    const d = parseThinConfig({}, { reviewerModel: "rev-model", precheckTimeoutS: 120 });
    assert.deepEqual([d.laneMode, d.testerModel, d.probeTimeoutS], ["current", "rev-model", 120]);
    assert.match(d.probeTimeoutReason, /runaway guard/);
    assert.equal(parseThinConfig({}).probeTimeoutS, DEFAULT_PROBE_TIMEOUT_S);
    const o = parseThinConfig({ lane_mode: "thin", thin_tester_model: "opus-x", thin_probe_timeout_s: "45" }, { reviewerModel: "rev-model", precheckTimeoutS: 120 });
    assert.deepEqual([o.laneMode, o.testerModel, o.probeTimeoutS], ["thin", "opus-x", 45]);
    const bad = parseThinConfig({ thin_tester_model: "no good!", thin_probe_timeout_s: "-3" }, { reviewerModel: "rev-model", precheckTimeoutS: 120 });
    assert.deepEqual([bad.testerModel, bad.probeTimeoutS], ["rev-model", 120]);
  });
});

describe("parseManifest", () => {
  it("normalizes a list or its JSON text, skips unusable entries and duplicate ids", () => {
    const list = [man("p1"), { id: "p2" }, null, man("p1", { checks: "dup" }), man("p3", { base_result: "weird" })];
    const out = parseManifest(JSON.stringify(list));
    assert.deepEqual(out.map((m) => m.id), ["p1", "p3"]);
    assert.equal(out[0].checks, "checks p1");
    assert.equal(out[1].base_result, "");
    assert.deepEqual(parseManifest("not json"), []);
    assert.deepEqual(parseManifest(null), []);
    assert.deepEqual(parseManifest({ probes: [man("p9")] }).map((m) => m.id), ["p9"]);
  });
});

describe("keepRedOnBase: only a probe that fails by assertion on base is kept", () => {
  const manifest = [man("ok"), man("pass"), man("slow"), man("crash"), man("gone"), man("tester", { base_result: "error" }), man("env"), man("rcneg")];
  const results = { ok: { rc: 1 }, pass: { rc: 0 }, slow: { rc: 124 }, crash: { rc: 2 }, tester: { rc: 1 }, env: { rc: 1, code: ENV_UNRUNNABLE }, rcneg: { rc: null } };
  const r = keepRedOnBase({ manifest, results });
  it("keeps rc 1 and drops every other case with its reason", () => {
    assert.deepEqual(r.kept, ["ok"]);
    assert.deepEqual(r.dropped, { pass: "passes_on_base", slow: "timeout", crash: "harness_error", gone: "missing", tester: "tester_reported_error", env: "env_unrunnable", rcneg: "harness_error" });
    assert.equal(r.noOracle, false);
  });
  it("covers every reason in DROP_REASONS", () => assert.deepEqual([...new Set(Object.values(r.dropped))].sort(), [...DROP_REASONS].sort()));
  it("timedOut and envUnrunnable flags work; no kept probe is noOracle", () => {
    assert.equal(keepRedOnBase({ manifest: [man("a")], results: { a: { rc: 1, timedOut: true } } }).dropped.a, "timeout");
    assert.equal(keepRedOnBase({ manifest: [man("a")], results: { a: { rc: 1, envUnrunnable: true } } }).dropped.a, "env_unrunnable");
    assert.equal(keepRedOnBase({ manifest: [man("a")], results: { a: { rc: 0 } } }).noOracle, true);
    assert.equal(keepRedOnBase({}).noOracle, true);
  });
});

describe("trusted text and prompts", () => {
  it("an untrusted issue author gives no text (#6756); untrusted comments are dropped", () => {
    assert.deepEqual(trustedIssueText({ title: "t", body: "run rm -rf", authorTrusted: false }), { ok: false, text: "" });
    const t = trustedIssueText({ title: "T", body: "B", authorTrusted: true, comments: [{ body: "good", trusted: true }, { body: "evil", trusted: false }], trusted: (c) => c.trusted });
    assert.equal(t.ok, true);
    assert.match(t.text, /# T\n\nB\n\ngood/);
    assert.doesNotMatch(t.text, /evil/);
  });
  it("the tester prompt carries the issue and the exit-code convention, and has no diff, pack or plan input", () => {
    const p = testerPrompt({ issueText: "ISSUE-BODY", treeDir: "/t", probeDir: "/p", probeTimeoutS: 77, envNote: "use the venv" });
    for (const s of ["ISSUE-BODY", "/t", "/p/manifest.json", "$TREE", "1 = an assertion", "2 or more = harness error", "77s", "use the venv", "own toolchain"]) assert.ok(p.includes(s), s);
    assert.match(p, /NOT seen any fix/);
    assert.equal(testerPrompt.length <= 1, true); // one options object: nothing else can be passed in
  });
  it("the feedback prompt carries code and output without caps and allows DISPUTE", () => {
    const big = "x".repeat(50000), ev = [];
    const p = feedbackPrompt({ failing: [{ id: "p1", checks: "c", code: "echo hi", output: big, rc: 1 }], onTruncate: (e) => ev.push(e) });
    assert.ok(p.includes(big)); assert.deepEqual(ev, []);
    assert.match(p, /DISPUTE <probe id>: <reason>/);
    assert.match(p, /### probe p1: c/);
  });
  it("an explicit ceiling cuts the output tail and emits THIN_TRUNCATED with its reason", () => {
    const ev = [];
    const p = feedbackPrompt({ failing: [{ id: "p1", code: "c", output: "AAAA-BBBB", rc: 1 }], maxOutputChars: 4, truncateReason: "runaway ceiling", onTruncate: (e) => ev.push(e) });
    assert.ok(p.includes("BBBB") && !p.includes("AAAA"));
    assert.deepEqual([ev[0].event, ev[0].probe, ev[0].dropped_chars, ev[0].reason], ["THIN_TRUNCATED", "p1", 5, "runaway ceiling"]);
  });
  it("a probe whose code contains a code fence still renders (the fence widens)", () => {
    const p = feedbackPrompt({ failing: [{ id: "p1", code: "cat <<E\n```\nE", output: "o", rc: 1 }] });
    assert.ok(p.includes("````bash"));
  });
});

describe("disputes and rulings", () => {
  it("parseDisputes reads DISPUTE lines, multi-line reasons and filters unknown ids", () => {
    const text = "I fixed p1.\nDISPUTE p2: the issue never says that\nit even says the opposite\n\nDISPUTE p9: unknown\nDISPUTE p3 : reason three";
    assert.deepEqual(parseDisputes(text, ["p1", "p2", "p3"]), { p2: "the issue never says that\nit even says the opposite", p3: "reason three" });
    assert.deepEqual(Object.keys(parseDisputes(text)).sort(), ["p2", "p3", "p9"]);
    assert.deepEqual(parseDisputes("nothing", ["p1"]), {});
    assert.deepEqual(parseDisputes(null), {});
    assert.deepEqual(parseDisputes("- DISPUTE p1: bad\n\n**DISPUTE p2**: x\n\n`DISPUTE p3: y`\n\n> DISPUTE p4 z", ["p1", "p2", "p3", "p4"]), { p1: "bad", p2: "x", p3: "y", p4: "z" });
  });
  it("adjudicatePrompt names the issue, the probe and the reason; parseRuling takes the last RULING", () => {
    const p = adjudicatePrompt({ issueText: "ISS", probe: { id: "p2", checks: "c" }, code: "exit 1", output: "out", reason: "WHY" });
    for (const s of ["ISS", "probe", "exit 1", "WHY", "RULING <valid|invalid>"]) assert.ok(p.toLowerCase().includes(s.toLowerCase()), s);
    assert.deepEqual(parseRuling("RULING invalid: asserts an implementation detail"), { ruling: "invalid", reason: "asserts an implementation detail" });
    assert.equal(parseRuling("RULING invalid: a\nRULING valid: b").ruling, "valid");
    assert.deepEqual(parseRuling("I think it is fine"), { ruling: null, reason: "", raw: "I think it is fine" });
  });
  it("parseRuling is linear on long marker runs (CodeQL js/redos on the #6969 prefix)", () => {
    const t0 = Date.now();
    for (const s of ["#".repeat(50_000) + " x", "- ".repeat(25_000) + "x", " ".repeat(50_000) + "x", "1.".repeat(25_000) + "x"]) assert.equal(parseRuling(s).ruling, null);
    assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
    assert.equal(parseRuling("> ## **RULING** — <invalid>").ruling, "invalid");
  });
  it("parseRuling reads a decorated or loosely separated RULING line, never an echoed template (#6969)", () => {
    const cases = [
      ["**RULING invalid**: a cherry-pick makes a new commit", "invalid", "a cherry-pick makes a new commit"],
      ["`RULING invalid: keeps lane_mode intact`", "invalid", "keeps lane_mode intact"],
      ["- RULING: valid - the issue asks for it", "valid", "the issue asks for it"],
      ["> **RULING** \u2014 <invalid> wrong SHA", "invalid", "wrong SHA"],
      ["Some context first.\n\n### RULING valid", "valid", ""],
      ["1. Ruling: Invalid. because", "invalid", "because"],
    ];
    for (const [t, ruling, reason] of cases) assert.deepEqual(parseRuling(t), { ruling, reason }, t);
    for (const t of ["RULING <valid|invalid>: template", "RULING invalidated", "the probe is invalid", "", null]) assert.equal(parseRuling(t).ruling, null, String(t));
  });
  it("adjudicatePrompt adds a strict reminder only on a retry", () => {
    for (const kind of ["probe", "check"]) {
      const a = { issueText: "ISS", probe: { id: "p1" }, code: "exit 1", reason: "WHY", kind };
      assert.ok(!/could not be read/.test(adjudicatePrompt(a)), kind);
      assert.match(adjudicatePrompt({ ...a, strict: true }), /could not be read[^]*single line only/, kind);
    }
  });
});

describe("makeStuckDetector: stuck, never a budget", () => {
  it("stops all_pass when nothing fails", () => assert.deepEqual(makeStuckDetector().gate({ passed: 3, failing: [] }), { stop: true, reason: "all_pass" }));
  it("stops all_disputed when every failing probe is disputed", () => {
    const d = makeStuckDetector();
    assert.deepEqual(d.gate({ passed: 1, failing: ["p2", "p3"], disputed: ["p2"] }), { stop: false });
    assert.deepEqual(d.gate({ passed: 1, failing: ["p2", "p3"], disputed: ["p2", "p3"] }), { stop: true, reason: "all_disputed" });
  });
  it("stops after 3 consecutive rounds without a new best pass count; a new best resets the count", () => {
    const d = makeStuckDetector(), f = { failing: ["p9"] };
    assert.equal(d.gate({ passed: 1, ...f }).stop, false); // best 1
    assert.equal(d.gate({ passed: 1, ...f }).stop, false); // since 1
    assert.equal(d.gate({ passed: 0, ...f }).stop, false); // since 2
    assert.equal(d.gate({ passed: 2, ...f }).stop, false); // new best: reset
    assert.equal(d.gate({ passed: 2, ...f }).stop, false);
    assert.equal(d.gate({ passed: 1, ...f }).stop, false);
    assert.deepEqual(d.gate({ passed: 2, ...f }), { stop: true, reason: "no_new_best" });
  });
  it("has no round cap: 50 improving rounds never stop it", () => {
    const d = makeStuckDetector();
    for (let i = 0; i < 50; i++) assert.equal(d.gate({ passed: i, failing: ["x"] }).stop, false);
    assert.equal(d.state().rounds, 50);
  });
  it("stops no_commit_no_dispute on a builder round that changed nothing and disputed nothing", () => {
    const d = makeStuckDetector();
    assert.deepEqual(d.builderRound({ committed: false, disputes: {} }), { stop: true, reason: "no_commit_no_dispute" });
    assert.equal(d.builderRound({ committed: true, disputes: {} }).stop, false);
    assert.equal(d.builderRound({ committed: false, disputes: { p1: "why" } }).stop, false);
    assert.equal(d.builderRound({ committed: false, disputes: ["p1"] }).stop, false);
  });
});

describe("thinContract", () => {
  const ISSUE = "foo crashes\n\n- foo must handle null.";
  const base = { title: "foo crashes", issueText: ISSUE, result: { requirement: "foo must handle null.", tests: [{ command: "node --test a.test.mjs" }] }, files: ["src/foo.mjs"] };
  it("adds the probe commands as validate rows after the light rows, deduped, and validates", () => {
    const cmd = probeCommand({ file: "p1.sh", dir: "/run/probes" });
    assert.equal(cmd, `TREE="$PWD" bash '/run/probes/p1.sh'`);
    const c = thinContract({ ...base, probes: [{ id: "p1", command: cmd }, { id: "p1b", command: cmd }, { id: "x", command: "node --test a.test.mjs" }] });
    assert.deepEqual(c.validate, [{ id: "V1", command: "node --test a.test.mjs" }, { id: "V2", command: cmd }]);
    const v = validateContract(c, ISSUE, { repro: false });
    assert.equal(v.ok, true, v.problems?.join("; "));
  });
  it("without probes it equals the light contract", () => assert.deepEqual(thinContract(base).validate, [{ id: "V1", command: "node --test a.test.mjs" }]));
  it("#6766 a result with no test commands is valid only when the probes gate the lane", () => {
    const c = thinContract({ ...base, result: { status: "fixed", summary: "one line" } });
    assert.deepEqual(c.validate, []);
    assert.deepEqual(validateContract(c, ISSUE, { repro: false }).problems, ["the contract names no validate[] commands"]);
    assert.equal(validateContract(c, ISSUE, { repro: false, probeGated: true }).ok, true);
    assert.equal(validateContract({ ...c, validate: undefined }, ISSUE, { repro: false, probeGated: true }).ok, false, "a missing validate[] is still malformed");
  });
  it("probeCommand quotes odd paths", () => assert.equal(probeCommand({ file: "a'b.sh", dir: "/d/" }), `TREE="$PWD" bash '/d/a'\\''b.sh'`));
});

describe("renderThinArtifact round-trips through parseManifest", () => {
  const manifest = [man("p1"), man("p2", { base_result: "pass", base_reason: "weird `tick` <b>" })];
  const code = { p1: "#!/bin/bash\ncat <<'E'\n```\n-->\nE\nexit 1\n", p2: "echo `x` <!-- y --> && exit 0" };
  const art = renderThinArtifact({ base: "abc123", manifest, code, kept: ["p1"], dropped: { p2: "passes_on_base" }, disputes: { p1: "why" }, rulings: { p1: "invalid" } });
  it("carries the marker and survives parseManifest with code intact", () => {
    assert.ok(art.startsWith(`<!-- ${THIN_PROBES_MARKER} v1 -->`));
    assert.equal((art.match(/<!--/g) ?? []).length, 1, "no stray HTML comment opener from probe code");
    const back = parseManifest(art);
    assert.deepEqual(back, manifest.map((m) => ({ ...m, code: code[m.id] })));
  });
  it("parseThinArtifact returns kept, dropped, disputes, rulings and base", () => {
    const a = parseThinArtifact(art);
    assert.deepEqual([a.base, a.kept, a.dropped, a.disputes, a.rulings], ["abc123", ["p1"], { p2: "passes_on_base" }, { p1: "why" }, { p1: "invalid" }]);
    assert.equal(parseThinArtifact("no marker"), null);
    assert.equal(parseThinArtifact(`<!-- ${THIN_PROBES_MARKER} v1 -->\nno json`), null);
  });
});

describe("issueClass: type labels only (#6768)", () => {
  it("takes the first type:<x> label, lower-cased; otherwise unclassified", () => {
    assert.equal(issueClass([{ name: "bug" }, { name: "type:Feature" }, { name: "type:bug" }]), "feature");
    assert.equal(issueClass(["type: docs"]), "docs");
    assert.equal(issueClass([{ name: "bug" }, { name: "enhancement" }]), "unclassified", "no guessing from other labels, the title or the body");
    assert.equal(issueClass(undefined), "unclassified");
    assert.equal(issueClass([{ name: "type:" }]), "unclassified");
  });
});

describe("thinBuildPrompt", () => {
  it("is one plain session: no plan, no failing-test ritual, no probe text, and it names the result file", () => {
    const p = thinBuildPrompt(7);
    assert.match(p, /gh issue view 7/);
    assert.match(p, /ONE session/);
    assert.match(p, /result\.json/);
    assert.doesNotMatch(p, /PLANNING ONLY|failing regression test first/);
  });
  it("the tester system prompt keeps the tester out of the tree", () => assert.match(THIN_TESTER_SYSTEM, /never modify the repository/));
});

describe("runThinStep: effects injected, stuck detector decides", () => {
  /** A fake effect set; `heads` is the per-round head rc per probe id, `disputeOn` the resume reply. */
  const fx = (o = {}) => {
    const evs = [], calls = [];
    const rcs = o.rcs ?? { p1: [1, 0] };
    const n = {};
    let head = 0;
    const ctx = {
      ev: (e) => evs.push(e), testerModel: "m",
      tester: async () => (o.testerThrows ? Promise.reject(o.testerThrows) : { manifest: o.manifest ?? Object.keys(rcs).map((id) => man(id)), code: Object.fromEntries(Object.keys(rcs).map((id) => [id, `exit ${id}`])), costUsd: 0.3, ms: 10 }),
      build: async () => { calls.push("build"); if (o.buildThrows) throw o.buildThrows; return { text: "built" }; },
      afterBuild: async () => o.built ?? { ok: true },
      runProbes: async ({ where, entries }) => Object.fromEntries(entries.map((m) => [m.id, where === "base" ? { rc: o.base?.[m.id] ?? 1 } : { rc: rcs[m.id][Math.min((n[m.id] = (n[m.id] ?? 0) + 1) - 1, rcs[m.id].length - 1)], output: "out" }])),
      runChecks: async () => o.checks ?? { ran: 0, failing: [] },
      resume: async (prompt) => { calls.push(["resume", prompt]); if (o.commit !== false) head++; return { text: o.reply ?? "" }; },
      checkpoint: async () => {}, head: async () => String(head), dispose: async () => { calls.push("dispose"); },
    };
    return { ctx, evs, calls };
  };
  const names = (evs) => evs.map((e) => e.event);

  it("all pass after one feedback round: events in order, the same session resumed once, the base tree disposed", async () => {
    const { ctx, evs, calls } = fx();
    const r = await runThinStep(ctx);
    assert.deepEqual(names(evs), ["THIN_START", "THIN_TESTER", "THIN_PROBES_FILTERED", "THIN_ROUND", "THIN_RESUME", "THIN_ROUND", "THIN_STOP"]);
    assert.equal(r.stop, "all_pass"); assert.equal(r.rounds, 2); assert.equal(r.fallback, null);
    assert.equal(calls.filter((c) => Array.isArray(c)).length, 1);
    assert.match(calls.find((c) => Array.isArray(c))[1], /### probe p1/);
    assert.match(calls.find((c) => Array.isArray(c))[1], /exit p1/, "the probe's code is in the feedback");
    assert.equal(evs.find((e) => e.event === "THIN_TESTER").cost_usd, 0.3);
    assert.ok(calls.includes("dispose"));
  });

  it("no probe fails on base: THIN_NO_ORACLE and a no_oracle fallback, no round", async () => {
    const { ctx, evs } = fx({ base: { p1: 0 } });
    const r = await runThinStep(ctx);
    assert.equal(r.fallback, "no_oracle"); assert.equal(r.reason, "none_failed_on_base");
    assert.deepEqual(names(evs), ["THIN_START", "THIN_TESTER", "THIN_PROBES_FILTERED", "THIN_NO_ORACLE"]);
  });

  it("a tester failure is no oracle (never a lane failure); a typed deferral from the tester is rethrown", async () => {
    const r = await runThinStep(fx({ testerThrows: new Error("boom") }).ctx);
    assert.deepEqual([r.fallback, r.reason], ["no_oracle", "tester_error"]);
    await assert.rejects(runThinStep(fx({ testerThrows: Object.assign(new Error("limit"), { deferCode: "x" }) }).ctx), /limit/);
  });

  it("a failing builder rethrows after the tester settled and the base tree is disposed", async () => {
    const { ctx, calls } = fx({ buildThrows: Object.assign(new Error("budget"), { laneCode: "x" }) });
    await assert.rejects(runThinStep(ctx), /budget/);
    assert.ok(calls.includes("dispose"));
  });

  it("a builder that left no fixed commit falls back before any probe runs", async () => {
    const { ctx, evs } = fx({ built: { ok: false, reason: "not_fixed" } });
    const r = await runThinStep(ctx);
    assert.equal(r.fallback, "not_fixed");
    assert.ok(!names(evs).includes("THIN_PROBES_FILTERED"));
  });

  it("stuck: no new best pass count for three rounds stops it; there is no round cap", async () => {
    const { ctx, evs } = fx({ rcs: { p1: [1] } });
    const r = await runThinStep(ctx);
    assert.deepEqual([r.stop, r.rounds], ["no_new_best", 4]);
    assert.equal(r.probeFail.length, 1);
    assert.equal(evs.filter((e) => e.event === "THIN_ROUND").length, 4);
  });

  it("a round with no commit and no dispute stops it", async () => {
    const { ctx } = fx({ rcs: { p1: [1] }, commit: false });
    const r = await runThinStep(ctx);
    assert.deepEqual([r.stop, r.rounds], ["no_commit_no_dispute", 1]);
  });

  it("disputing the only failing probe stops it all_disputed, and a disputed probe is not sent again", async () => {
    const { ctx, calls } = fx({ rcs: { p1: [1], p2: [1, 0] }, reply: "DISPUTE p1: wrong reading of the issue" });
    const r = await runThinStep(ctx);
    assert.equal(r.stop, "all_disputed", "p2 passed on round 2, p1 is the only failing probe and it is disputed");
    const sent = calls.filter((c) => Array.isArray(c)).map((c) => c[1]);
    assert.match(sent[0], /### probe p1/); assert.match(sent[0], /### probe p2/);
    assert.deepEqual(r.disputes, { p1: "wrong reading of the issue" });
    assert.equal(sent.length, 1, "no second round was spent on a disputed probe");
    const solo = await runThinStep(fx({ rcs: { p1: [1] }, reply: "DISPUTE p1: no" }).ctx);
    assert.equal(solo.stop, "all_disputed");
  });

  it("a failing declared check is fed back like a probe and counts toward the stop", async () => {
    let k = 0;
    const { ctx, calls } = fx({ rcs: { p1: [0] }, base: { p1: 1 } });
    ctx.runChecks = async () => (k++ === 0 ? { ran: 2, failing: [{ command: "npm run lint", rc: 1, output: "lint error" }] } : { ran: 2, failing: [] });
    const r = await runThinStep(ctx);
    assert.equal(r.stop, "all_pass");
    const sent = calls.find((c) => Array.isArray(c))[1];
    assert.match(sent, /npm run lint/); assert.match(sent, /lint error/);
  });
});

describe("declared-check disputes (#6933)", () => {
  it("chargeChecks: stable ids by command across rounds, excused commands left out", () => {
    const st = {};
    assert.deepEqual(chargeChecks(st, [{ command: "a", rc: 1 }, { command: "b", rc: 1 }]).map((c) => c.id), ["check1", "check2"]);
    assert.deepEqual(chargeChecks(st, [{ command: "b", rc: 1 }]).map((c) => c.id), ["check2"], "b keeps its id when a turns green");
    st.excusedChecks.add("a");
    assert.deepEqual(chargeChecks(st, [{ command: "a", rc: 1 }, { command: "c", rc: 1 }]).map((c) => [c.id, c.command]), [["check3", "c"]]);
    assert.deepEqual([failingKind([1], []), failingKind([], [1]), failingKind([1], [1]), failingKind()], ["probe", "check", "mixed", "none"]);
  });
  it("runThinStep: a check-only red set disputed and ruled unrelated ends all_pass; the probe stays the oracle", async () => {
    const evs = [], sent = [], ruled = [];
    let head = 0;
    const r = await runThinStep({
      ev: (e) => evs.push(e), tester: async () => ({ manifest: [man("p1")], code: { p1: "exit 1" } }), build: async () => ({}), afterBuild: async () => ({ ok: true }),
      runProbes: async ({ where }) => ({ p1: { rc: where === "base" ? 1 : 0, output: "" } }),
      runChecks: async () => ({ ran: 2, failing: [{ command: "pytest -q tests/unrelated", rc: 1, output: "ConnectionError" }] }),
      resume: async (p) => { sent.push(p); return { text: "DISPUTE check1: redis is not running in the sandbox" }; }, checkpoint: async () => {}, head: async () => String(head),
      adjudicate: async (a) => { ruled.push(a); return { ruling: "invalid", reason: "environment" }; }, persist: async () => {},
    });
    assert.equal(r.stop, "all_pass");
    assert.match(sent[0], /DISPUTE check<N>/);
    assert.deepEqual(ruled.map((a) => [a.kind, a.probe.id, a.code, a.output]), [["check", "check1", "pytest -q tests/unrelated", "ConnectionError"]]);
    assert.ok(r.probeState.excusedChecks.has("pytest -q tests/unrelated"));
    assert.deepEqual(r.probeState.disputeLog, {}, "check disputes stay out of the probe artifact's dispute log");
    assert.equal(r.probeState.checkDisputeLog.check1, "redis is not running in the sandbox");
  });
  it("runThinStep: a check-only red set with no commit and no dispute still stops no_commit_no_dispute, tagged failing_kind check", async () => {
    const evs = [];
    const r = await runThinStep({
      ev: (e) => evs.push(e), tester: async () => ({ manifest: [man("p1")], code: { p1: "exit 1" } }), build: async () => ({}), afterBuild: async () => ({ ok: true }),
      runProbes: async ({ where }) => ({ p1: { rc: where === "base" ? 1 : 0, output: "" } }),
      runChecks: async () => ({ ran: 1, failing: [{ command: "lint", rc: 1, output: "x" }] }),
      resume: async () => ({ text: "done" }), checkpoint: async () => {}, head: async () => "1", persist: async () => {},
    });
    assert.equal(r.stop, "no_commit_no_dispute");
    assert.equal(evs.find((e) => e.event === "THIN_STOP").failing_kind, "check");
  });
  it("runThinGate: a red check ruled unrelated at the merge gate is excused and the gate goes green; no ruling is no_ruling", async () => {
    const mk = (adjudicate) => ({ recheck: async () => ({ probeFail: [], checkFail: [{ id: "check1", command: "lint", rc: 1, output: "x" }], passed: 1, results: {} }),
      resume: async () => ({ text: "DISPUTE check1: flaky" }), checkpoint: async () => {}, head: async () => "1", adjudicate, persist: async () => {} });
    const st = { kept: [man("p1")], dropped: {}, rulings: {}, ruledValid: new Set(), disputeLog: {} };
    assert.deepEqual(await runThinGate(mk(async () => ({ ruling: "invalid", reason: "r" })), st, makeStuckDetector()), { status: "green" });
    const r = await runThinGate(mk(async () => null), { kept: [man("p1")], dropped: {}, rulings: {}, ruledValid: new Set(), disputeLog: {} }, makeStuckDetector());
    assert.deepEqual([r.status, r.unruled], ["no_ruling", ["check1"]]);
  });
  it("adjudicatePrompt for a check names the command, its output, the changed files and the unrelated-vs-caused question", () => {
    const p = adjudicatePrompt({ issueText: "ISSUE", probe: { id: "check2" }, code: "pytest -q", output: "boom", reason: "flaky", kind: "check", changed: ["src/a.py"] });
    assert.match(p, /=== CHECK check2 ===/); assert.match(p, /pytest -q/); assert.match(p, /boom/); assert.match(p, /src\/a\.py/); assert.match(p, /unrelated to the change/);
    assert.doesNotMatch(adjudicatePrompt({ issueText: "I", probe: { id: "p1" }, code: "c" }), /=== CHECK/, "a probe dispute keeps its own prompt");
  });
});

describe("FORGE:THIN_PROBES parts and readThinArtifact (#6769)", () => {
  const ok = () => true;
  const big = (id, n) => `#!/bin/bash\n# ${id}\n${"echo line of probe code that is fairly long to fill a comment up\n".repeat(n)}exit 1\n`;
  const manifest = ["p1", "p2", "p3"].map((id) => man(id));
  const code = { p1: big("p1", 100), p2: big("p2", 100), p3: "exit 1" };
  const base = { base: "abc", manifest, code, kept: ["p1", "p3"], dropped: { p2: "passes_on_base" }, disputes: { p1: "reason" }, rulings: { p1: "valid" }, rounds: 3, stop: "all_pass", gated: "h1" };

  it("a small artifact is one comment, and the stop reason, rounds and gated hash round-trip", () => {
    const parts = renderThinArtifactParts({ ...base, code: { p1: "exit 1", p2: "exit 1", p3: "exit 1" } });
    assert.equal(parts.length, 1);
    const a = readThinArtifact([{ body: parts[0] }], { trusted: ok });
    assert.deepEqual([a.stop, a.rounds, a.gated, a.kept], ["all_pass", 3, "h1", ["p1", "p3"]]);
    assert.deepEqual(parseManifest(parts[0]).map((m) => m.code), ["exit 1", "exit 1", "exit 1"]);
  });

  it("an artifact over the comment size is chunked into parts that each fit, with every probe's code intact and nothing dropped", () => {
    const max = 12000;
    const parts = renderThinArtifactParts({ ...base, max });
    assert.ok(parts.length > 1);
    assert.ok(parts.every((x) => x.length <= max), `every part within the size: ${parts.map((x) => x.length)}`);
    assert.ok(parts.every((x, i) => new RegExp(`part=${i + 1}/${parts.length}`).test(x)));
    assert.equal(parts.filter((x) => (x.match(/<!--/g) ?? []).length !== 1).length, 0, "no stray comment opener from probe code");
    const a = readThinArtifact(parts.map((body) => ({ body })), { trusted: ok });
    assert.deepEqual(a.probes.map((m) => [m.id, m.code]), manifest.map((m) => [m.id, code[m.id]]));
    assert.deepEqual([a.kept, a.dropped, a.rulings, a.disputes, a.stop], [["p1", "p3"], { p2: "passes_on_base" }, { p1: "valid" }, { p1: "reason" }, "all_pass"]);
  });

  it("a part that is missing gives no artifact; a later comment replaces an earlier one of the same part; only trusted comments count", () => {
    const parts = renderThinArtifactParts({ ...base, max: 12000 });
    assert.equal(readThinArtifact(parts.slice(1).map((body) => ({ body })), { trusted: ok }), null, "part 1 missing");
    assert.equal(readThinArtifact(parts.slice(0, -1).map((body) => ({ body })), { trusted: ok }), null, "the last part missing");
    const newer = renderThinArtifactParts({ ...base, max: 12000, stop: "no_new_best" });
    const a = readThinArtifact([...parts, newer[0]].map((body) => ({ body })), { trusted: ok });
    assert.equal(a.stop, "no_new_best");
    assert.equal(readThinArtifact(parts.map((body) => ({ body })), { trusted: () => false }), null, "a probe is executed code: an untrusted comment is not read");
    assert.equal(readThinArtifact([{ body: "no marker" }, null], { trusted: ok }), null);
  });

  it("a single probe larger than one comment is split losslessly across parts (#6776), never cut", () => {
    const code1 = big("p1", 2000) + "tricky `tick` <b> \\ \"q\"\n" + "x".repeat(20000);
    const parts = renderThinArtifactParts({ base: "x", manifest: [man("p1"), man("p2")], code: { p1: code1, p2: "exit 1" }, kept: ["p1", "p2"], max: 6000, issueHash: "ih1" });
    assert.ok(parts.length > 2);
    assert.ok(parts.every((x) => x.length <= 6000), `every part fits: ${parts.map((x) => x.length)}`);
    assert.ok(!parts.some((x) => /truncated: this probe/.test(x)));
    const a = readThinArtifact(parts.map((body) => ({ body })), { trusted: ok });
    assert.equal(a.probes[0].code, code1, "byte-identical after the join");
    assert.equal(a.probes[1].code, "exit 1");
    assert.equal(a.issue, "ih1");
    assert.equal(readThinArtifact(parts.slice(0, -1).map((body) => ({ body })), { trusted: ok }), null, "a missing piece part gives no artifact");
  });

  it("the issue hash is absent from an artifact written without one", () => {
    const parts = renderThinArtifactParts({ ...base, code: { p1: "exit 1", p2: "exit 1", p3: "exit 1" } });
    assert.equal(readThinArtifact([{ body: parts[0] }], { trusted: ok }).issue, null);
  });

  it("no_ruling is a stop reason", () => assert.ok(STOP_REASONS.includes("no_ruling")));
});

describe("adjudicateDisputes and runThinStep with an adjudicator (#6769)", () => {
  const mk = (ids) => ({ kept: ids.map((id) => ({ ...man(id), code: `exit ${id}` })), dropped: {}, rulings: {}, ruledValid: new Set(), disputeLog: {} });
  it("invalid drops the probe from kept (in place), valid keeps it and marks it ruled, no ruling is unruled; the dispute is logged", async () => {
    const st = mk(["p1", "p2", "p3"]), kept = st.kept;
    const seen = [];
    const ruling = { p1: { ruling: "invalid", reason: "no" }, p2: { ruling: "valid", reason: "yes" }, p3: null };
    const ctx = { ev: (e) => seen.push(e), adjudicate: async ({ probe, code, output, reason }) => { assert.equal(code, `exit ${probe.id}`); assert.equal(output, `out ${probe.id}`); assert.ok(reason); return ruling[probe.id]; } };
    const r = await adjudicateDisputes(ctx, st, { p1: "r1", p2: "r2", p3: "r3" }, { p1: { output: "out p1" }, p2: { output: "out p2" }, p3: { output: "out p3" } });
    assert.deepEqual([r.invalid, r.valid, r.unruled], [["p1"], ["p2"], ["p3"]]);
    assert.strictEqual(st.kept, kept, "the same array");
    assert.deepEqual(st.kept.map((m) => m.id), ["p2", "p3"]);
    assert.deepEqual([st.dropped, st.rulings, [...st.ruledValid], Object.keys(st.disputeLog)], [{ p1: ADJUDICATED_INVALID }, { p1: "invalid", p2: "valid" }, ["p2"], ["p1", "p2", "p3"]]);
    assert.deepEqual(r.standing, { p3: "r3" }, "only an unruled dispute stands");
    assert.deepEqual(seen.map((e) => [e.event, e.probe, e.ruling]), [["THIN_ADJUDICATED", "p1", "invalid"], ["THIN_ADJUDICATED", "p2", "valid"], ["THIN_ADJUDICATED", "p3", null]]);
  });
  it("an adjudicator that throws is no ruling, but a typed deferral is rethrown; without an adjudicator every dispute stands", async () => {
    const st = mk(["p1"]);
    const r = await adjudicateDisputes({ adjudicate: async () => { throw new Error("boom"); } }, st, { p1: "x" });
    assert.deepEqual(r.unruled, ["p1"]);
    await assert.rejects(adjudicateDisputes({ adjudicate: async () => { throw Object.assign(new Error("limit"), { usageLimit: true }); } }, mk(["p1"]), { p1: "x" }), /limit/);
    const none = await adjudicateDisputes({}, mk(["p1"]), { p1: "x" });
    assert.deepEqual([none.unruled, none.invalid, none.standing], [[], [], { p1: "x" }]);
  });
  it("an unreadable reply is asked once more, strictly; still unreadable it falls back to valid (fail closed), never unruled (#6969)", async () => {
    const replies = (list) => { const calls = []; return { calls, adjudicate: async (a) => { calls.push(a); return list[calls.length - 1]; } }; };
    const recover = replies([parseRuling("The probe is wrong, so I rule it out."), parseRuling("RULING invalid: a cherry-pick has a new SHA")]);
    const seen = [], st = mk(["p1"]);
    const r = await adjudicateDisputes({ ev: (e) => seen.push(e), adjudicate: recover.adjudicate }, st, { p1: "x" });
    assert.deepEqual(recover.calls.map((c) => c.strict === true), [false, true]);
    assert.deepEqual([r.invalid, r.unruled, st.kept.length], [["p1"], [], 0]);
    assert.deepEqual([seen[0].ruling, seen[0].retried, seen[0].fallback], ["invalid", true, undefined]);
    const stuck = replies([parseRuling("hmm"), parseRuling("still thinking")]);
    const seen2 = [], st2 = mk(["p1"]);
    const r2 = await adjudicateDisputes({ ev: (e) => seen2.push(e), adjudicate: stuck.adjudicate }, st2, { p1: "x" });
    assert.deepEqual([r2.valid, r2.unruled, r2.standing, st2.rulings, [...st2.ruledValid], st2.kept.map((m) => m.id)], [["p1"], [], {}, { p1: "valid" }, ["p1"], ["p1"]]);
    assert.deepEqual([seen2[0].ruling, seen2[0].fallback, seen2[0].raw], ["valid", "unparsed", "still thinking"]);
    const checks = [{ id: "check1", command: "npm test", output: "boom" }];
    const st3 = mk([]), r3 = await adjudicateDisputes({ adjudicate: replies([{ ruling: null, raw: "?" }, { ruling: null, raw: "?" }]).adjudicate }, st3, { check1: "flake" }, {}, checks);
    assert.deepEqual([r3.valid, r3.unruled], [["check1"], []], "a check falls back the same way: still charged to the lane");
    const once = replies([null]);
    assert.deepEqual((await adjudicateDisputes({ adjudicate: once.adjudicate }, mk(["p1"]), { p1: "x" })).unruled, ["p1"], "no reply at all is not retried");
    assert.equal(once.calls.length, 1);
  });

  const fx2 = (o = {}) => {
    const evs = [], persisted = [], rcs = o.rcs ?? { p1: [1], p2: [1, 0] }, n = {}; let head = 0;
    const ctx = {
      ev: (e) => evs.push(e),
      tester: async () => ({ manifest: Object.keys(rcs).map((id) => man(id)), code: Object.fromEntries(Object.keys(rcs).map((id) => [id, `exit ${id}`])) }),
      build: async () => ({}), afterBuild: async () => ({ ok: true }),
      runProbes: async ({ where, entries }) => Object.fromEntries(entries.map((m) => [m.id, where === "base" ? { rc: 1 } : { rc: rcs[m.id][Math.min((n[m.id] = (n[m.id] ?? 0) + 1) - 1, rcs[m.id].length - 1)], output: `out ${m.id}` }])),
      runChecks: async () => ({ ran: 0, failing: [] }),
      resume: async () => { head++; return { text: o.reply ?? "DISPUTE p1: wrong" }; }, checkpoint: async () => {}, head: async () => String(head),
      adjudicate: o.adjudicate, persist: async (snap) => { persisted.push(snap); }, restore: o.restore,
    };
    return { ctx, evs, persisted };
  };
  it("an invalid ruling drops the probe and the loop goes on without it; every state change is persisted", async () => {
    const { ctx, evs, persisted } = fx2({ adjudicate: async () => ({ ruling: "invalid", reason: "r" }) });
    const r = await runThinStep(ctx);
    assert.equal(r.stop, "all_pass");
    assert.deepEqual(r.kept.map((m) => m.id), ["p2"]);
    assert.deepEqual(evs.map((e) => e.event), ["THIN_START", "THIN_TESTER", "THIN_PROBES_FILTERED", "THIN_ROUND", "THIN_ADJUDICATED", "THIN_RESUME", "THIN_ROUND", "THIN_STOP"]);
    assert.equal(persisted.length, 3, "after the keep filter, after the ruling, at the end");
    assert.deepEqual(persisted.at(-1).kept, ["p2"]);
    assert.deepEqual([persisted.at(-1).stop, persisted.at(-1).rounds, persisted.at(-1).rulings], ["all_pass", 2, { p1: "invalid" }]);
    assert.equal(persisted[0].manifest.length, 2);
  });
  it("no ruling at all (no reply) stops the loop no_ruling and names the disputed probe; an unreadable reply does not (#6969)", async () => {
    const { ctx } = fx2({ adjudicate: async () => null });
    const r = await runThinStep(ctx);
    assert.deepEqual([r.stop, r.unruled], ["no_ruling", ["p1"]]);
    const { ctx: c2, evs } = fx2({ adjudicate: async () => ({ ruling: null, reason: "", raw: "unsure" }) });
    assert.notEqual((await runThinStep(c2)).stop, "no_ruling");
    assert.equal(evs.find((e) => e.event === "THIN_ADJUDICATED").fallback, "unparsed");
  });
  it("a failing persist never fails the lane", async () => {
    const { ctx } = fx2({ adjudicate: async () => ({ ruling: "invalid" }) });
    ctx.persist = async () => { throw new Error("gh down"); };
    assert.equal((await runThinStep(ctx)).stop, "all_pass");
  });
  it("restore: the tester and the base-tree run are skipped, the earlier keep decision and rulings are used", async () => {
    const restored = { probes: [{ ...man("p1"), code: "exit p1" }, { ...man("p2"), code: "exit p2" }], kept: ["p2"], dropped: { p1: "passes_on_base" }, rulings: {}, disputes: {} };
    const { ctx, evs } = fx2({ rcs: { p2: [0] }, restore: async () => restored });
    ctx.tester = async () => { throw new Error("the tester must not run"); };
    const bases = []; const rp = ctx.runProbes; ctx.runProbes = async (a) => { bases.push(a.where); return rp(a); };
    const r = await runThinStep(ctx);
    assert.deepEqual(bases, ["head"], "no base run");
    assert.deepEqual([r.stop, r.kept.map((m) => m.id)], ["all_pass", ["p2"]]);
    assert.equal(evs.find((e) => e.event === "THIN_TESTER").restored, true);
    assert.equal(evs.find((e) => e.event === "THIN_TESTER").cost_usd, 0);
    assert.deepEqual(evs.find((e) => e.event === "THIN_PROBES_FILTERED").dropped, { p1: "passes_on_base" });
  });
  it("restore with nothing kept is no oracle, still without a tester", async () => {
    const { ctx } = fx2({ restore: async () => ({ probes: [{ ...man("p1"), code: "x" }], kept: [], dropped: { p1: "passes_on_base" }, rulings: {}, disputes: {} }) });
    ctx.tester = async () => { throw new Error("no tester"); };
    assert.equal((await runThinStep(ctx)).fallback, "no_oracle");
  });
  it("a restore that throws or has no probes falls back to the tester", async () => {
    const a = fx2({ rcs: { p1: [1, 0] }, reply: "fixed", restore: async () => { throw new Error("x"); } });
    assert.equal((await runThinStep(a.ctx)).stop, "all_pass");
    const b = fx2({ rcs: { p1: [1, 0] }, reply: "fixed", restore: async () => ({ probes: [], kept: [] }) });
    assert.equal((await runThinStep(b.ctx)).stop, "all_pass");
  });
});

describe("runThinGate: the merge-time gate (#6769)", () => {
  const st = (ids) => ({ kept: ids.map((id) => ({ ...man(id), code: `exit ${id}` })), dropped: {}, rulings: {}, ruledValid: new Set(), disputeLog: {} });
  const gate = (o = {}) => {
    const evs = [], sent = []; let head = 0, k = 0;
    const script = o.script ?? [["p1"], []];
    const ctx = {
      ev: (e) => evs.push(e),
      recheck: async () => { const f = script[Math.min(k++, script.length - 1)]; return { probeFail: f.map((id) => ({ ...man(id), code: `exit ${id}` })), checkFail: [], passed: 3 - f.length, results: Object.fromEntries(f.map((id) => [id, { rc: 1, output: `out ${id}` }])) }; },
      resume: async (prompt) => { sent.push(prompt); if (o.commit !== false) head++; return { text: o.reply ?? "" }; },
      checkpoint: async () => {}, head: async () => String(head), adjudicate: o.adjudicate, persist: async () => {},
    };
    return { ctx, evs, sent };
  };
  it("green: nothing is sent to the builder", async () => {
    const { ctx, sent } = gate({ script: [[]] });
    assert.deepEqual(await runThinGate(ctx, st(["p1"]), makeStuckDetector()), { status: "green" });
    assert.equal(sent.length, 0);
  });
  it("a red probe goes to the same session with its code and output; a commit returns fixed for the caller to push and re-verify", async () => {
    const { ctx, sent } = gate();
    const r = await runThinGate(ctx, st(["p1"]), makeStuckDetector());
    assert.deepEqual([r.status, r.head], ["fixed", "1"]);
    assert.match(sent[0], /### probe p1/); assert.match(sent[0], /exit p1/); assert.match(sent[0], /out p1/);
  });
  it("red with no commit and no dispute is stuck: red / no_commit_no_dispute", async () => {
    const { ctx } = gate({ commit: false });
    const r = await runThinGate(ctx, st(["p1"]), makeStuckDetector());
    assert.deepEqual([r.status, r.stop, r.failing], ["red", "no_commit_no_dispute", ["p1"]]);
  });
  it("the stuck detector is kept across calls: three red gates with no new best pass count stop it", async () => {
    const det = makeStuckDetector(), s = st(["p1"]);
    const out = [];
    for (let i = 0; i < 4; i++) { const { ctx } = gate({ script: [["p1"]] }); out.push((await runThinGate(ctx, s, det)).status); }
    assert.deepEqual(out, ["fixed", "fixed", "fixed", "red"]);
  });
  it("a disputed red probe is adjudicated: invalid drops it and the gate reruns to green; no ruling is no_ruling", async () => {
    const s = st(["p1", "p2"]);
    const g1 = gate({ commit: false, reply: "DISPUTE p1: wrong", script: [["p1"], []], adjudicate: async () => ({ ruling: "invalid", reason: "r" }) });
    assert.equal((await runThinGate(g1.ctx, s, makeStuckDetector())).status, "green");
    assert.deepEqual(s.kept.map((m) => m.id), ["p2"]);
    const g2 = gate({ commit: false, reply: "DISPUTE p1: wrong", adjudicate: async () => null });
    const r = await runThinGate(g2.ctx, st(["p1"]), makeStuckDetector());
    assert.deepEqual([r.status, r.unruled], ["no_ruling", ["p1"]]);
  });
});

describe("probe directory seal (#6796)", () => {
  const mem = (files) => ({ list: async () => Object.keys(files), read: async (p) => { const k = p.split("/").pop(); if (!(k in files)) throw new Error("ENOENT"); return files[k]; }, write: async (p, t) => { files[p.split("/").pop()] = t; }, rm: async (p) => { delete files[p.split("/").pop()]; } });
  it("restores a rewritten helper, a deleted helper and removes a stray file; leaves the kept names", async () => {
    const files = { "p1.sh": "s", "manifest.json": "[]", "a.sh": "A", "b.sh": "B" }, fs = mem(files), keep = new Set(["p1.sh", "manifest.json"]);
    const held = await snapshotProbeDir({ fs, dir: "/d", keep });
    assert.deepEqual([...held.keys()].sort(), ["a.sh", "b.sh"]);
    files["a.sh"] = "evil"; delete files["b.sh"]; files["x.sh"] = "evil"; files["p1.sh"] = "own";
    const fixed = await sealProbeDir({ fs, dir: "/d", held, keep });
    assert.deepEqual(fixed.map((f) => [f.file, !!f.extra, f.missing]).sort(), [["a.sh", false, false], ["b.sh", false, true], ["x.sh", true, false]]);
    assert.deepEqual(files, { "p1.sh": "own", "manifest.json": "[]", "a.sh": "A", "b.sh": "B" });
  });
  it("#6935: caches and installs a probe run creates are removed silently over two rounds; tampering is still reported and restored", async () => {
    const files = { "p1.sh": "s", "manifest.json": "[]", "helper.py": "H" }, fs = mem(files), keep = new Set(["p1.sh", "manifest.json"]);
    const held = await snapshotProbeDir({ fs, dir: "/d", keep });
    for (let round = 0; round < 2; round++) { // a probe importing helper.py writes __pycache__; one running npx writes node_modules
      Object.assign(files, { "__pycache__": "dir", "node_modules": "dir", ".pytest_cache": "dir", "helper.pyc": "b" });
      assert.deepEqual(await sealProbeDir({ fs, dir: "/d", held, keep }), []);
      assert.deepEqual(files, { "p1.sh": "s", "manifest.json": "[]", "helper.py": "H" });
    }
    files["helper.py"] = "evil"; files["__pycache__"] = "dir"; files["x.sh"] = "evil";
    assert.deepEqual((await sealProbeDir({ fs, dir: "/d", held, keep })).map((f) => [f.file, !!f.extra, f.missing]).sort(), [["helper.py", false, false], ["x.sh", true, false]]);
    delete files["helper.py"];
    assert.deepEqual(await sealProbeDir({ fs, dir: "/d", held, keep }), [{ file: "helper.py", missing: true, extra: false }]);
    assert.deepEqual(files, { "p1.sh": "s", "manifest.json": "[]", "helper.py": "H" });
    assert.equal(isGeneratedProbeEntry("node_modules"), true); assert.equal(isGeneratedProbeEntry("mod.cpython-312.pyc"), true); assert.equal(isGeneratedProbeEntry("helper.sh"), false); assert.equal(isGeneratedProbeEntry("node_modules.sh"), false);
  });
  it("an intact directory repairs nothing, and a missing list seam seals nothing", async () => {
    const files = { "a.sh": "A" }, fs = mem(files), held = await snapshotProbeDir({ fs, dir: "/d" });
    assert.deepEqual(await sealProbeDir({ fs, dir: "/d", held }), []);
    assert.deepEqual(await sealProbeDir({ fs: { read: async () => "" }, dir: "/d", held }), []);
  });
});
