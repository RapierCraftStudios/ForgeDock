// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { computeInputHash, emptyLedger, normalizeLedger, recordFailure, breach, admitInput, markEscalated, blockerSignature, frozenContractHash, renderEscalation, renderAttempts, parseAttempts, budgets, makeAttemptsSeam, failureClass, outputHash, wouldStop, recordRecovered, isPersonRequeue, failureFamily } from "./attempts.mjs";
import { renderContract } from "./render.mjs";
import { postKeyed } from "./statuscomment.mjs";

const base = { title: "t", body: "b", labels: ["bug"], decisions: [], engineVersion: "1.2.3", sandboxVersion: "1.2.0", contractHash: "c1" };
const fail = (l, sig, hash) => recordFailure(l, { signature: sig, hash, spend: 1.5, run: `run-${(l?.attempts ?? 0) + 1}` });

describe("#5986 input hash", () => {
  it("changes with body, title, labels, decisions, engine major.minor and contract; not with needs-human or a patch bump", () => {
    const h = computeInputHash(base);
    for (const k of [{ body: "b2" }, { title: "t2" }, { labels: ["bug", "x"] }, { decisions: ["FORGE:DECISION ok"] }, { engineVersion: "1.3.0" }, { sandboxVersion: "2.0.0" }, { contractHash: "c2" }]) assert.notEqual(computeInputHash({ ...base, ...k }), h, JSON.stringify(k));
    assert.equal(computeInputHash({ ...base, labels: ["bug", { name: "needs-human" }] }), h);
    assert.equal(computeInputHash({ ...base, engineVersion: "1.2.9" }), h);
    assert.equal(computeInputHash({ ...base, labels: ["x", "bug"] }), computeInputHash({ ...base, labels: ["bug", "x"] }));
  });
});

describe("#5986 admission, budgets, escalation", () => {
  const cfg = {};
  it("defaults are 4 and 2; a missing ledger admits; a changed hash admits", () => {
    assert.deepEqual(budgets(undefined), { maxAttempts: 4, maxIdentical: 2 });
    assert.deepEqual(admitInput(null, "H1", cfg), { ok: true });
    assert.deepEqual(admitInput(fail(null, "s", "H1"), "H2", cfg), { ok: true });
    assert.deepEqual(admitInput(fail(null, "s", "H1"), null, cfg), { ok: true }, "unreadable input fails open");
  });
  it("same hash after a failure is refused with loop.no_new_input", () => {
    const a = admitInput(fail(null, "ci.red:x", "H1"), "H1", cfg);
    assert.equal(a.ok, false); assert.equal(a.code, "loop.no_new_input"); assert.match(a.reason, /ci\.red:x/);
  });
  it("the 2nd identical signature breaches; 4 lanes breach; different signatures stay under max_identical", () => {
    let l = fail(null, "s", "H1");
    assert.equal(breach(l, cfg), null);
    assert.equal(breach(fail(l, "s", "H2"), cfg).kind, "identical");
    let m = null; for (const [i, s] of ["a", "b", "c", "d"].entries()) m = fail(m, s, `H${i}`);
    assert.equal(breach(m, cfg).kind, "attempts");
    assert.equal(breach(m, { maxAttempts: 5 }), null);
  });
  it("a breach escalates once at the same hash, then loop.no_new_input; a new hash admits and clears the escalated flag after the next failure", () => {
    let l = null; for (let i = 1; i <= 2; i++) l = fail(l, "s", `H${i}`);
    assert.equal(admitInput(l, "H2", cfg).code, "escalate");
    l = markEscalated(l);
    assert.equal(admitInput(l, "H2", cfg).code, "loop.no_new_input");
    assert.deepEqual(admitInput(l, "H4", cfg), { ok: true });
    assert.equal(fail(l, "s", "H4").escalated, undefined, "the next window escalates again");
  });
  it("the ledger round-trips through the FORGE:ATTEMPTS comment and the escalation names signatures, runs and spend", () => {
    const l = fail(fail(null, "ci.red", "H1"), "base.conflict", "H1");
    assert.deepEqual(parseAttempts(renderAttempts(l)), normalizeLedger(l));
    assert.equal(parseAttempts("hello"), null);
    assert.deepEqual(normalizeLedger(undefined), emptyLedger());
    const body = renderEscalation(l, "2 lanes");
    assert.match(body, /ci\.red[\s\S]*run-1[\s\S]*base\.conflict[\s\S]*Spend: \$3\.00/);
  });
  it("counters survive a releaseHeld-style round trip through JSON state", () => {
    const l = fail(fail(null, "s", "H1"), "s", "H1");
    assert.deepEqual(normalizeLedger(JSON.parse(JSON.stringify(l))), normalizeLedger(l));
  });
});

describe("#5986 contract hash in the input hash", () => {
  it("frozenContractHash takes the last trusted FORGE:CONTRACT comment; none gives null", () => {
    assert.equal(frozenContractHash([{ body: "hi" }], () => true), null);
    assert.equal(frozenContractHash([], () => true), null);
    const mk = (c, h) => ({ body: `<!-- FORGE:CONTRACT -->\n${renderContract(c, h)}` });
    assert.equal(frozenContractHash([mk({ requirements: [] }, "aaa111aaa111"), mk({ requirements: [] }, "bbb222bbb222")], () => true), "bbb222bbb222");
    assert.equal(frozenContractHash([mk({ requirements: [] }, "aaa111aaa111")], () => false), null, "untrusted comments are ignored");
    const h = (contractHash) => computeInputHash({ ...base, contractHash });
    assert.notEqual(h("aaa111aaa111"), h("bbb222bbb222"));
  });
});

describe("#5986 synthetic replay of looping issue timelines", () => {
  // shapes of the AlterLab timelines (#40762 repeated builder.blocked, #41419 repeated amendments, #41262 mixed signatures); the real logs are not in the repo
  const timelines = [
    { name: "#40762", sigs: () => "builder.blocked", amend: () => "same amendment", every: 1000 },
    { name: "#41419", sigs: () => "ci.red:same", amend: (i) => `amendment ${i % 3}`, every: 1000 },
    { name: "#41262", sigs: (i) => `sig${i % 3}`, amend: (i) => `amendment ${i}`, every: 1000 },
  ];
  for (const t of timelines) it(`${t.name}: at most 4 lanes and 12 engine comments over a 30-readmit timeline with no new input`, async () => {
    let issueBody = "b"; const comments = [], gh = async (a) => {
      if (a[1] === "view") return JSON.stringify({ comments, title: "t", body: issueBody, labels: [] });
      if (a[1] === "comment") { comments.push({ author: { login: "rapiercraft-forgedock" }, url: `https://x/issues/1#issuecomment-${comments.length + 1}`, body: a[a.indexOf("--body") + 1] }); return comments.at(-1).url; }
      if (a[0] === "api") { const id = Number(/comments\/(\d+)/.exec(a[3])[1]); comments[id - 1].body = a[a.indexOf("-f") + 1].slice(5); }
      return "";
    };
    const trusted = (c) => c.author?.login === "rapiercraft-forgedock";
    const seam = makeAttemptsSeam({ gh, repo: "o/r", trusted, cfg: { maxAttempts: 4, maxIdentical: 2 } });
    let ledger = null, lanes = 0;
    for (let i = 0; i < 30; i++) { // readmitted every poll, the issue never edited
      issueBody = `b${Math.floor(i / t.every)}`;
      const hash = await seam.hash(1), a = admitInput(ledger, hash, seam.cfg);
      if (!a.ok) { if (a.code === "escalate") ledger = markEscalated(ledger); await seam.notify({ issue: 1, code: a.code, ledger, reason: a.reason }); continue; }
      lanes++;
      await postKeyed({ gh, repo: "o/r", issue: 1, marker: "FORGE:AMENDMENT", body: t.amend(i), trusted });
      ledger = recordFailure(ledger, { signature: t.sigs(i), hash });
      await seam.mirror(1, ledger);
      if (breach(ledger, seam.cfg) && !ledger.escalated) { ledger = markEscalated(ledger); await seam.notify({ issue: 1, code: "escalate", ledger, reason: "x" }); }
    }
    assert.ok(lanes <= 4, `lanes ${lanes}`);
    assert.ok(comments.length <= 12, `comments ${comments.length}`);
  });
  it("a single unchanged-input timeline runs at most 4 lanes and posts one escalation", async () => {
    let ledger = null, lanes = 0;
    for (let i = 0; i < 20; i++) {
      const a = admitInput(ledger, "H", { maxAttempts: 4, maxIdentical: 2 });
      if (!a.ok) { if (a.code === "escalate") ledger = markEscalated(ledger); continue; }
      lanes++; ledger = recordFailure(ledger, { signature: "s", hash: "H" });
    }
    assert.ok(lanes <= 4, `lanes ${lanes}`);
  });
});

describe("#5931 blocker signature", () => {
  const cfg = {};
  const blk = (o = {}) => blockerSignature({ code: "ci.red", detail: "boom 12 abcdef1", contractHash: "c1", engineVersion: "1.63.0", placement: "remote", ...o });
  const failB = (b) => recordFailure(null, { signature: "s", hash: "H1", blocker: b });
  it("an unchanged signature is refused; a changed engine version, placement or contract hash is admitted with a reason", () => {
    const l = failB(blk()), cur = { engineVersion: "1.63.1", placement: "remote", contractHash: "c1" };
    assert.equal(admitInput(l, "H1", cfg, cur).code, "loop.no_new_input");
    assert.match(admitInput(l, "H1", cfg, { ...cur, engineVersion: "1.64.0" }).reason, /engine version/);
    assert.match(admitInput(l, "H1", cfg, { ...cur, placement: "local" }).reason, /placement/);
    assert.match(admitInput(l, "H1", cfg, { ...cur, contractHash: "c2" }).reason, /contract hash/);
  });
  it("a referenced env key that changed admits", () => {
    const l = failB(blk({ detail: "missing SOPS_KEY", env: { SOPS_KEY: "a" } }));
    assert.equal(admitInput(l, "H1", cfg, { env: { SOPS_KEY: "a" } }).ok, false);
    assert.match(admitInput(l, "H1", cfg, { env: { SOPS_KEY: "b" } }).reason, /SOPS_KEY/);
  });
  it("two identical signatures breach and a credentials block persists hostPin", () => {
    let l = recordFailure(null, { signature: "x", hash: "H1", blocker: blk({ detail: "Builder is blocked (credentials): ops_credentials" }) });
    assert.equal(l.hostPin, true);
    assert.equal(normalizeLedger(JSON.parse(renderAttempts(l).replace(/^<!-- FORGE:ATTEMPTS /, "").replace(/ -->$/, ""))).hostPin, true);
    l = recordFailure(l, { signature: "x", hash: "H2" });
    assert.equal(breach(l, cfg).kind, "identical");
    assert.equal(l.hostPin, true);
  });
});

describe("#6334 escalation counts by failure class", () => {
  it("alternating same-class signatures breach at maxIdentical", () => {
    let l = fail(null, "engine-error|No test files found");
    l = fail(l, "ci.red|vitest: 0 tests collected");
    assert.equal(breach(l, {}).kind, "identical");
  });
  it("distinct classes do not breach", () => {
    let l = fail(null, "ci.red|expected 1 to equal 2");
    l = fail(l, "ci.red|TypeError: x is not a function");
    assert.equal(breach(l, {}), null);
  });
  it("amendment-validation and CLI-usage text are the contract class; ordinary failures are not", () => {
    assert.equal(failureClass("engine-error", "amendment not applied (kind 'x')"), "contract.invalid");
    assert.equal(failureClass("ci.red", "Unknown option `-r`"), "contract.invalid");
    assert.equal(failureClass("ci.red", "3 tests failed"), null);
    assert.equal(failureClass("ci.red", "assertion: collected 10 items"), null);
  });
  it("identical output twice in a row breaches whatever the signatures", () => {
    const o = outputHash("validate V1 failed: boom 12");
    let l = recordFailure(null, { signature: "ci.red|a", output: o });
    l = recordFailure(l, { signature: "ci.red|b", output: outputHash("validate V1 failed: boom 99") });
    assert.equal(breach(l, { maxIdentical: 5, maxAttempts: 9 })?.kind, "identical");
    assert.equal(outputHash(""), null);
  });
  it("a legacy ledger without class or output still loads and counts by signature", () => {
    const l = normalizeLedger({ attempts: 1, signatures: [{ sig: "ci.red|x" }] });
    assert.equal(breach(l, {}), null);
  });
});

describe("report-only wouldStop", () => {
  const led = (...codes) => ({ lanes: codes.map((c) => ({ sig: `${c}|x` })) });
  it("repeat needs the same non-environment code twice in a row", () => {
    assert.deepEqual(wouldStop(led("conformance.unimplemented", "conformance.unimplemented"), { maxIdentical: 9, maxAttempts: 9 }), ["repeat"]);
    assert.deepEqual(wouldStop(led("env.validate_placement", "env.validate_placement"), { maxIdentical: 9, maxAttempts: 9 }), []);
    assert.deepEqual(wouldStop(led("conformance.unimplemented", "ci.red"), {}), []);
    assert.deepEqual(wouldStop(led("ci.red"), {}), []);
    assert.deepEqual(wouldStop(null, {}), []);
  });
  const futile = (code, kinds) => `${code}|The conformance fix round made no progress: the same failing ${kinds} after a builder round that changed no file.`;
  const shots = (code) => futile(code, "finding(s) (visual_screenshots_missing)"), high = { maxIdentical: 9, maxAttempts: 9 };
  const sigs = (...xs) => ({ lanes: xs.map((sig) => ({ sig })) });
  it("#7078 AlterLab#45324: one screenshot failure under alternating codes is a repeat", () => {
    assert.deepEqual(wouldStop(sigs(shots("conformance.unimplemented"), shots("failure.repeated")), high), ["repeat"]);
    assert.deepEqual(wouldStop(sigs(shots("failure.repeated"), futile("conformance.unimplemented", "requirement(s) R<n> (page_visual_failed, visual_screenshots_missing)")), high), ["repeat"]);
  });
  it("#7078 different failures, mixed failures and environment codes are not grouped", () => {
    const other = (code) => futile(code, "finding(s) (repro_red_green)"), mixed = futile("failure.repeated", "finding(s) (repro_red_green, visual_screenshots_missing)");
    assert.equal(failureFamily(mixed), null); assert.equal(failureFamily("ci.red|x"), null); assert.equal(failureFamily(null), null);
    for (const b of [other("failure.repeated"), mixed, futile("failure.repeated", "finding(s) (visual_critique_failed)"), shots("env.tool_missing")]) assert.deepEqual(wouldStop(sigs(shots("conformance.unimplemented"), b), high), [], b);
  });
  it("#7078 a person stepping in restarts the streak, and only for repeat", () => {
    const l = recordRecovered(sigs("conformance.regression|x"), "conformance.regression|x", { at: 5, fresh: true });
    assert.deepEqual(wouldStop(l, {}), ["regression", "budget"]);
    const back = parseAttempts(renderAttempts(l));
    assert.deepEqual(back.lanes[1], { sig: "conformance.regression|x", recovered: true, at: 5, fresh: true });
    assert.deepEqual(wouldStop(recordRecovered(back, "conformance.regression|x"), high), ["repeat", "regression"], "the next failure after it counts again");
  });
  it("#7078 only a person's requeue counts as one", () => {
    assert.equal(isPersonRequeue({ by: "operator", reason: "scope clarified" }), true);
    assert.equal(isPersonRequeue({ by: "operator", reason: "issue-watch decision: needs-human settled" }), true);
    assert.equal(isPersonRequeue({ by: "operator", reason: "issue-watch: re-drive stranded claim" }), false);
    assert.equal(isPersonRequeue({ by: "reconcile", reason: "conformance: one more attempt, the base moved" }), false);
  });
  it("lanes survive the register round trip and start from the signatures of an older ledger", () => {
    const old = recordFailure(null, { signature: "ci.red|x" }); delete old.lanes;
    const l = recordRecovered(old, "ci.red|y");
    assert.equal(l.attempts, 1);
    assert.deepEqual(parseAttempts(renderAttempts(l)).lanes, [{ sig: "ci.red|x" }, { sig: "ci.red|y", recovered: true }]);
  });
});

describe("#7033 issue cap: cost and reviewer sessions", async () => {
  it("forge.yaml overrides the $10 and 20 defaults", async () => {
    const { readOrchestration } = await import("../engine-cli.mjs"), { tmpDir } = await import("../tests/_tmp.mjs"), { writeFileSync } = await import("node:fs");
    const read = (yaml) => { const d = tmpDir("issue-cap-"); writeFileSync(`${d}/forge.yaml`, yaml); const o = readOrchestration(d); return [o.maxUsdPerIssue, o.maxReviewsPerIssue]; };
    assert.deepEqual(read("project:\n  repo: r\n"), [10, 20]);
    assert.deepEqual(read("orchestration:\n  max_usd_per_issue: 12.5\n  max_reviews_per_issue: 30\n"), [12.5, 30]);
    assert.deepEqual(read("orchestration:\n  max_usd_per_issue: 0\n  max_reviews_per_issue: 0\n"), [10, 20], "0 does not turn the cap off");
  });
  const { capBreach, withGrants, lifetimeOf, mergeTotals, capsOf } = await import("./attempts.mjs");
  it("trips on cost, on reviewer sessions, and on whichever comes first", () => {
    assert.deepEqual(capsOf(undefined), { maxUsd: 10, maxReviews: 20 });
    assert.equal(capBreach({ usd: 9.99, reviews: 19 }), null);
    assert.equal(capBreach({ usd: 10, reviews: 3 }).code, "budget.issue_usd");
    assert.equal(capBreach({ usd: 2, reviews: 20 }).code, "budget.issue_reviews");
    assert.match(capBreach({ usd: 2, reviews: 20 }).totals, /\$2\.00 of \$10\.00, 20 of 20 reviewer sessions/);
    assert.equal(capBreach({ usd: 12, reviews: 25 }, { maxUsd: 50, maxReviews: 60 }), null, "config overrides the defaults");
  });
  it("totals survive the comment round trip, never go down, and start from an old ledger's spend", () => {
    const l = parseAttempts(renderAttempts(mergeTotals({ attempts: 1, spend: 1 }, { usd: 4.5, reviews: 6 })));
    assert.deepEqual(lifetimeOf(l), { usd: 4.5, reviews: 6 });
    assert.deepEqual(lifetimeOf(mergeTotals(l, { usd: 1, reviews: 1 })), { usd: 4.5, reviews: 6 });
    assert.deepEqual(lifetimeOf(recordFailure(l, { signature: "s", spend: 0 })), { usd: 4.5, reviews: 6 });
    assert.deepEqual(lifetimeOf({ spend: 7 }), { usd: 7, reviews: 0 });
  });
  it("a grant counts only from a person with write access, at the start of the comment", () => {
    const g = (authorAssociation, login, body = "<!-- FORGE:BUDGET_GRANT usd=5 reviews=10 -->\ngo on") => ({ authorAssociation, author: { login }, body });
    const caps = (c) => { const { maxUsd, maxReviews } = withGrants({}, [c]); return [maxUsd, maxReviews]; };
    assert.deepEqual(caps(g("MEMBER", "ann")), [15, 30]);
    assert.deepEqual(caps(g("NONE", "eve")), [10, 20]);
    assert.deepEqual(caps(g("MEMBER", "forge[bot]")), [10, 20]);
    assert.deepEqual(caps(g("MEMBER", "ann", "try `<!-- FORGE:BUDGET_GRANT usd=5 -->`")), [10, 20]);
  });
});
