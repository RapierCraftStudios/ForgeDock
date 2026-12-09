// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseLaneMode, parseThinConfig, parseManifest, parseThinArtifact, keepRedOnBase, trustedIssueText, testerPrompt, feedbackPrompt, parseDisputes, adjudicatePrompt, parseRuling, makeStuckDetector, probeCommand, thinContract, renderThinArtifact, DROP_REASONS, DEFAULT_PROBE_TIMEOUT_S, THIN_PROBES_MARKER, issueClass, thinBuildPrompt, runThinStep, THIN_TESTER_SYSTEM } from "./thin.mjs";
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
    assert.deepEqual(parseRuling("I think it is fine"), { ruling: null, reason: "" });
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
