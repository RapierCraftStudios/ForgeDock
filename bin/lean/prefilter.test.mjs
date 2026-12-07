// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { prefilterIssue, flakyReason, prodFailureSignal, outcomeOf, outcomeMarker, makePrefilter, postDeployGate, postDeployOnly, deferredFrom, formatParkedLine, lazyDefaultBranch, ownLogins, resolveOwnLogins, formatPrefilterSummary, claimsFix, ciFailureRun, namedPaths, isTrustedIssueComment, DEFAULT_PREFILTER_MODEL, parseMinAge, itemWindowsMs, landedAt, itemDueMs, hasDecisionItem, deferredFromAll, itemDueAnchors, sandboxVerdict } from "./prefilter.mjs";
import { writeFileSync } from "node:fs";
import { tmpDir } from "../tests/_tmp.mjs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { parsePrefilterVerdict, prefilterPrompt } from "./prompts.mjs";
import { orchestrate, formatTable, formatOutcomeLists } from "./orchestrate.mjs";
import { triageFromCli, readPostDeployMinAge } from "../engine-cli.mjs";

const fence = (o) => "```json\n" + JSON.stringify(o) + "\n```";

/** Fake GitHub + git for one repo `o/r`, lane `staging`. */
function world(o = {}) {
  const w = { comments: [], closed: [], labels: [], runner: [], lanes: [], gitCalls: [],
    issues: o.issues ?? {}, prs: o.prs ?? [], commits: o.commits ?? "", paths: new Set(o.paths ?? []), runs: o.runs ?? {}, workflowRuns: o.workflowRuns ?? {}, shaRuns: o.shaRuns ?? {},
    verdict: o.verdict ?? null, mergedPrs: o.mergedPrs ?? [], ancestry: o.ancestry ?? {}, edits: [] };
  w.io = {
    gh: async (a) => {
      const k = a.slice(0, 2).join(" ");
      if (k === "issue view") { const n = Number(a[2]); return JSON.stringify({ number: n, state: "OPEN", labels: [], title: "", body: "", ...w.issues[n] }); }
      if (k === "search prs") return JSON.stringify(w.prs);
      if (k === "repo view") return "main\n";
      if (a[0] === "api") {
        const m = /actions\/runs\/(\d+)$/.exec(a[1]);
        if (m) return JSON.stringify(w.runs[m[1]]);
        const wf = /actions\/workflows\/(\d+)\/runs\?branch=([^&]+)/.exec(a[1]);
        if (wf) return JSON.stringify({ workflow_runs: w.workflowRuns[`${wf[1]}:${decodeURIComponent(wf[2])}`] ?? [] });
        const at = /actions\/workflows\/\d+\/runs\?head_sha=([^&]+)/.exec(a[1]);
        if (at) { w.shaQueries = (w.shaQueries ?? 0) + 1; return JSON.stringify({ workflow_runs: w.shaRuns[at[1]] ?? [] }); }
      }
      if (k === "issue comment") { w.comments.push([Number(a[2]), a[a.indexOf("--body") + 1]]); return ""; }
      if (k === "issue close") { w.closed.push([Number(a[2]), a[a.indexOf("--reason") + 1]]); return ""; }
      if (k === "pr list") return JSON.stringify(w.mergedPrs);
      if (k === "issue edit") { w.edits.push([Number(a[2]), a[5], a[6]]); return ""; }
      throw new Error(`unexpected gh ${a.join(" ")}`);
    },
    git: async (a) => {
      w.gitCalls.push(a);
      if (a[0] === "log") return w.commits;
      if (a[0] === "cat-file") { if (w.paths.has(a[2].replace(/^origin\/staging:/, ""))) return ""; throw new Error("missing"); }
      if (a[0] === "fetch") return "";
      if (a[0] === "merge-base") { const c = w.ancestry[a[2]] ?? 128; if (c === 0) return ""; throw Object.assign(new Error(`exit ${c}`), { code: c }); }
      if (a[0] === "ls-remote") return a.at(-1) === "refs/heads/staging" ? "abc\trefs/heads/staging\n" : "";
      throw new Error(`unexpected git ${a.join(" ")}`);
    },
    runner: async (args) => { w.runner.push(args); return { text: w.verdict ? fence(w.verdict) : "no json", costUsd: 0.02 }; },
    transitionLabel: async (n, s) => { w.labels.push([n, s]); },
  };
  return w;
}
const pf = (w, issue, extra = {}) => prefilterIssue({ issue, repo: "o/r", lane: "staging", cwd: "/repo", io: w.io, ...extra });

describe("pre-filter (#4123)", () => {
  it("claimsFix matches closing keywords and lean-style (#N) titles, not bare mentions or longer numbers", () => {
    assert.ok(claimsFix("Fixes #12", 12));
    assert.ok(claimsFix("this closes o/r#12.", 12));
    assert.ok(claimsFix("fix(core): guard null (#12)", 12));
    assert.ok(!claimsFix("see #12 for context", 12));
    assert.ok(!claimsFix("Fixes #123", 12));
  });

  it("an issue with a merged PR that claims to fix it is validated without a lane and closed with the evidence", async () => {
    const w = world({ issues: { 12: { title: "foo breaks", body: "foo crashes on null" } },
      prs: [{ number: 90, title: "fix: guard foo", body: "Fixes #12", url: "https://github.com/o/r/pull/90" }, { number: 91, title: "docs", body: "see #12" }],
      verdict: { verdict: "ALREADY-FIXED", summary: "guard added in PR #90", evidence: ["src/foo.js:3 null guard"] } });
    const r = await pf(w, 12);
    assert.equal(r.closed, true); assert.equal(r.kind, "validated"); assert.equal(r.cost_usd, 0.02);
    assert.equal(w.runner.length, 1);
    const call = w.runner[0];
    assert.equal(call.model, DEFAULT_PREFILTER_MODEL); assert.equal(call.readOnly, true); assert.equal(call.resume, null); assert.equal(call.cwd, "/repo");
    assert.match(call.prompt, /merged PR #90/); assert.doesNotMatch(call.prompt, /PR #91/);
    assert.deepEqual(w.closed, [[12, "completed"]]); // #5152: ALREADY-FIXED is delivered
    assert.deepEqual(w.labels, [[12, "invalid"]]);
    assert.match(w.comments[0][1], /FORGE:PREFILTER/); assert.match(w.comments[0][1], /src\/foo\.js:3 null guard/); assert.match(w.comments[0][1], /PR #90/);
  });

  it("#4399 an issue reopened by a failed acceptance probe is never re-closed as already-fixed; a pass is no skip", async () => {
    const probe = (result, author = { login: "rapiercraft-forgedock" }, assoc = "CONTRIBUTOR") => ({ author, authorAssociation: assoc,
      body: `<!-- FORGE:PROBE -->\n## Acceptance probe: ${result}\n${JSON.stringify({ fix: "abc1234", default_sha: "d", result, exit: result === "pass" ? 0 : 1, ms: 5 })}` });
    assert.deepEqual(flakyReason({ comments: [probe("fail")] }), { reason: "probe-failed", why: "acceptance probe failed after promotion" });
    assert.equal(flakyReason({ comments: [probe("fail"), probe("pass")] }), null);
    assert.equal(flakyReason({ comments: [probe("fail", { login: "someone" }, "NONE")] }), null);
    const w = world({ issues: { 12: { title: "foo breaks", body: "foo crashes on null", comments: [probe("fail")] } },
      prs: [{ number: 90, title: "fix: guard foo", body: "Fixes #12", url: "https://github.com/o/r/pull/90" }],
      verdict: { verdict: "ALREADY-FIXED", summary: "guard added", evidence: ["src/foo.js:3"] } });
    const r = await pf(w, 12);
    assert.equal(r.closed, false); assert.match(r.detail, /acceptance probe failed after promotion/);
    assert.equal(w.runner.length, 0); assert.deepEqual(w.closed, []); assert.deepEqual(w.comments, []);
  });

  it("#5734 a trusted decision recording the merged fix failing in prod blocks the already-fixed close (AlterLab#40650 sequence)", async () => {
    const bot = { author: { login: "rapiercraft-forgedock" }, authorAssociation: "CONTRIBUTOR" };
    const owner = { author: { login: "op" }, authorAssociation: "OWNER" };
    const decision = { ...owner, url: "https://github.com/o/r/issues/12#issuecomment-3",
      body: `<!-- FORGE:OUTCOME {"prod":"fail","sha":"abc1234","evidence":"Reddit success ~0% in production"} -->\n## Requeue\nPR #90 went live, but Reddit success is still ~0% in production.` };
    const verified = (text) => ({ ...bot, body: `<!-- FORGE:VERIFIED abc1234 -->\n${text}` });
    const outcome = (prod, who = owner) => ({ ...who, body: `<!-- FORGE:OUTCOME {"prod":"${prod}","sha":"abc1234","evidence":"x"} -->` });
    const probe = (result) => ({ ...bot, body: `<!-- FORGE:PROBE -->\n## Acceptance probe: ${result}\n${JSON.stringify({ fix: "abc1234", default_sha: "d", result, exit: result === "pass" ? 0 : 1, ms: 5 })}` });
    const comments = [{ ...bot, body: "<!-- FORGE:TRAJECTORY -->\nmerged at `abc1234`" }, decision];
    const sig = prodFailureSignal(comments);
    assert.ok(sig); assert.match(sig.why, /FORGE:OUTCOME comment by op records the fix failing in production/); assert.equal(sig.url, decision.url); assert.match(sig.excerpt, /0%/);
    assert.equal(flakyReason({ comments }).reason, "prod-failed");
    // #6297: cleared by a later OUTCOME pass, VERIFIED or passing probe; untrusted authors are ignored
    assert.equal(prodFailureSignal([...comments, outcome("pass")]), null);
    assert.equal(prodFailureSignal([...comments, verified("Deployed probe passed in production.")]), null);
    assert.equal(prodFailureSignal([...comments, probe("pass")]), null);
    assert.ok(prodFailureSignal([...comments, outcome("pass"), outcome("fail")]), "a later fail re-blocks");
    assert.ok(prodFailureSignal([probe("fail")]));
    assert.equal(prodFailureSignal([{ ...decision, author: { login: "rando" }, authorAssociation: "NONE" }]), null);
    assert.ok(prodFailureSignal([{ ...decision, author: { login: "me" }, authorAssociation: "NONE" }], ["me"]), "an own login is trusted");
    assert.equal(prodFailureSignal([{ ...owner, body: '<!-- FORGE:OUTCOME {"prod":"maybe"} -->' }]), null, "malformed outcome is no signal");
    // #6297: the four false-park shapes plus the operator requeue are prose and never a signal
    const prose = "fix failing in production: FORGE:DECISION comment by rapiercraft-forgedock records the fix failing in production";
    const shapes = {
      batchNotes: { ...bot, body: "<!-- FORGE:STATUS -->\n<!-- FORGE:DECISION -->\n## Decision (batch b1)\n**What**: relaunch once after engine-error\n**Why**: the run failed with a transient error\n\n## Decision (batch b1)\n**What**: requeued behind #7\n**Why**: needs the deployed pricing decision" },
      parkNotice: { ...bot, body: `<!-- FORGE:PARKED code=builder.no_evidence -->\n## Parked\nBuilder reported "already-fixed", but ${prose}` },
      operatorRequeue: { ...owner, body: `<!-- FORGE:DECISION -->\nRequeue: this is a fix failing in production? No, ${prose}; verified failing in prod ~0%.` },
      statusDigest: { ...bot, body: `<!-- FORGE:STATUS -->\nRecall: FORGE:NEEDS_HUMAN: Builder reported ... ${prose}` },
      verifiedProse: { ...bot, body: `<!-- FORGE:VERIFIED abc1234 -->\nverified failing in production again, 0% success` },
      plain: { ...owner, body: "Note: deployed fix failing in production" },
    };
    for (const [name, c] of Object.entries(shapes)) {
      assert.equal(prodFailureSignal([c]), null, name);
      assert.equal(flakyReason({ comments: [c] }), null, name);
    }
    // a quoted OUTCOME marker inside a prose comment is not a marker (must lead the comment)
    assert.equal(prodFailureSignal([{ ...bot, body: `<!-- FORGE:PARKED -->\nsaw <!-- FORGE:OUTCOME {"prod":"fail"} -->` }]), null);
    assert.ok(outcomeMarker("fail", { sha: "abc", evidence: "a-->b" }).startsWith("<!-- FORGE:OUTCOME "));
    for (const ev of ["a--!>b", "x<!--y", "p-->q"]) assert.doesNotMatch(outcomeMarker("fail", { evidence: ev }).slice(4, -3), /<!--|--!?>/, "evidence cannot open or close the marker comment");
    assert.deepEqual(outcomeOf(outcomeMarker("fail", { sha: "abc", evidence: "e" })), { prod: "fail", sha: "abc", evidence: "e" });
    const w = world({ issues: { 12: { title: "reddit scrape success rate", body: "Acceptance: Reddit success rate above 90% in prod", comments } },
      prs: [{ number: 90, title: "fix: reddit fetch", body: "Fixes #12", url: "https://github.com/o/r/pull/90" }],
      verdict: { verdict: "ALREADY-FIXED", summary: "PR #90 is an ancestor", evidence: ["src/reddit.js:3"] } });
    const r = await pf(w, 12);
    assert.equal(r.closed, false); assert.match(r.detail, /production failure recorded after the fix .*: no already-fixed close; lane/);
    assert.equal(w.runner.length, 0); assert.deepEqual(w.closed, []); assert.deepEqual(w.comments, []);
  });

  it("a candidate the validator CONFIRMS (or answers without evidence) is not closed", async () => {
    const mk = (verdict) => world({ issues: { 12: { body: "x" } }, prs: [{ number: 90, title: "fix (#12)", body: "" }], verdict });
    for (const v of [{ verdict: "CONFIRMED", evidence: ["src/foo.js:3 still derefs"] }, { verdict: "ALREADY-FIXED", evidence: [] }, null]) {
      const w = mk(v);
      const r = await pf(w, 12);
      assert.equal(r.closed, false); assert.equal(r.candidate, true);
      assert.equal(w.closed.length, 0); assert.equal(w.comments.length, 0);
    }
  });

  it("lane commits whose subject ends (#N) are a signal; merge commits and other numbers are not", async () => {
    const w = world({ issues: { 12: { body: "x" } }, commits: "aaaaaaaaaaaaaaaa\tfix(x): guard (#12)\nbbbbbbbbbbbb\tMerge pull request #12 from o/b\ncccccccccccc\tfeat: y (#120)\n",
      verdict: { verdict: "ALREADY-FIXED", evidence: ["a.js:1"] } });
    const r = await pf(w, 12);
    assert.equal(r.closed, true);
    assert.match(w.runner[0].prompt, /commit aaaaaaaaaaaa/);
    assert.doesNotMatch(w.runner[0].prompt, /bbbbbbbbbbbb|cccccccccccc/);
  });

  it("an auto-filed CI-failure issue whose workflow is green again is closed with the run link, without a model call", async () => {
    const body = "Workflow `executable-bit-check` failed on push to staging.\nRun: https://github.com/o/r/actions/runs/500";
    const w = world({ issues: { 34: { title: "executable-bit-check failed on push to staging", body } },
      runs: { 500: { id: 500, workflow_id: 7, name: "executable-bit-check", head_branch: "staging", created_at: "2026-10-10T00:00:00Z", html_url: "https://github.com/o/r/actions/runs/500" } },
      workflowRuns: { "7:staging": [{ id: 600, conclusion: "success", created_at: "2026-10-12T00:00:00Z", html_url: "https://github.com/o/r/actions/runs/600", head_sha: "abcdef1234567890" }] } });
    const r = await pf(w, 34);
    assert.equal(r.closed, true); assert.equal(r.kind, "ci-green");
    assert.equal(w.runner.length, 0);
    assert.match(w.comments[0][1], /actions\/runs\/600/); assert.match(w.comments[0][1], /actions\/runs\/500/);
    assert.deepEqual(w.closed, [[34, "completed"]]); // #5152: CI green again is delivered
  });

  it("#4305 the CI-green shortcut is skipped for intermittent, reopened and same-SHA-flaky CI failures", async () => {
    const link = "Run: https://github.com/o/r/actions/runs/500";
    const green = (issue, extra = {}) => world({ issues: { 34: { title: "shell-compat failed on staging", body: `Workflow failed.\n${link}`, ...issue } },
      runs: { 500: { id: 500, workflow_id: 7, name: "shell-compat", head_branch: "staging", head_sha: "1111111111111111", created_at: "2026-10-10T00:00:00Z", html_url: "https://github.com/o/r/actions/runs/500" } },
      workflowRuns: { "7:staging": [{ id: 600, conclusion: "success", created_at: "2026-10-12T00:00:00Z", html_url: "https://github.com/o/r/actions/runs/600", head_sha: "8d9f6ba0aaaaaaaa" }] }, ...extra });
    const bot = { author: { login: "rapiercraft-forgedock[bot]" }, authorAssociation: "NONE", body: "<!-- FORGE:PREFILTER -->\n<!-- FORGE:VALIDATE -->\n## Pre-filter: CI failure no longer reproduces" };
    const stranger = { author: { login: "someone" }, authorAssociation: "NONE", body: bot.body };
    const cases = [
      ["intermittent wording", green({ body: `\`a.test.sh\` fails intermittently on macOS.\n${link}` }), /issue says the failure is intermittent/, "flaky"],
      ["flaky label", green({ labels: [{ name: "flaky" }] }), /flaky label/, "flaky"],
      ["reopened after a pre-filter close", green({ comments: [bot] }), /reopened after a pre-filter close/, "reopened"],
      ["failed and passed at the same SHA", green({}, { shaRuns: { "8d9f6ba0aaaaaaaa": [{ id: 601, conclusion: "failure" }, { id: 600, conclusion: "success" }] } }), /failed and passed at 8d9f6ba0aaaa/, "same-sha"],
    ];
    for (const [name, w, why, reason] of cases) {
      const r = await pf(w, 34);
      assert.equal(r.closed, false, name); assert.notEqual(r.kind, "ci-green", name);
      assert.deepEqual(w.closed, [], name); assert.deepEqual(w.comments, [], name); assert.equal(w.runner.length, 0, name);
      assert.ok(r.detail.startsWith(`skipped CI-green shortcut: ${reason} (`), `${name}: ${r.detail}`); assert.match(r.detail, why, name);
      assert.match(r.detail, /no already-fixed signal$/, name);
    }
    // wording and the reopen marker need no runs lookup; an untrusted marker comment is no reopen, and a green-only SHA still closes
    const quiet = green({ body: `fails intermittently ${link}` });
    await pf(quiet, 34); assert.equal(quiet.shaQueries ?? 0, 0);
    const forged = green({ comments: [stranger] }, { shaRuns: { "8d9f6ba0aaaaaaaa": [{ id: 600, conclusion: "success" }] } });
    const r = await pf(forged, 34);
    assert.equal(r.kind, "ci-green"); assert.equal(forged.shaQueries, 1);
    // an unreadable same-SHA lookup is no proof either: no shortcut
    const down = green();
    const gh0 = down.io.gh; down.io.gh = async (a) => (/head_sha=/.test(a[1] ?? "") ? (() => { throw new Error("HTTP 502"); })() : gh0(a));
    assert.equal((await pf(down, 34)).closed, false);
  });

  it("#4316 a bare \"sometimes\" is prose, not flaky wording; \"fails sometimes\" and \"sometimes fails\" are", () => {
    assert.equal(flakyReason({ title: "deploy check failed", body: "This sometimes happens after a deploy." }), null);
    assert.equal(flakyReason({ title: "x", body: "Sometimes we rerun it by hand." }), null);
    for (const body of ["the job fails sometimes on macOS", "it sometimes fails on macOS", "shell-compat failed sometimes", "intermittent timeout", "a flaky test"]) {
      assert.equal(flakyReason({ title: "ci failed", body })?.reason, "flaky", body);
    }
  });
  it("#4315 a comment shaped like #4235's real pre-filter comment is the pipeline's own: a reopened CI-failure issue is kept for a lane", async () => {
    const link = "Run: https://github.com/o/r/actions/runs/500";
    const green = (issue, extra = {}) => world({ issues: { 34: { title: "shell-compat failed on staging", body: `Workflow failed.\n${link}`, ...issue } },
      runs: { 500: { id: 500, workflow_id: 7, name: "shell-compat", head_branch: "staging", head_sha: "1111111111111111", created_at: "2026-10-10T00:00:00Z", html_url: "https://github.com/o/r/actions/runs/500" } },
      workflowRuns: { "7:staging": [{ id: 600, conclusion: "success", created_at: "2026-10-12T00:00:00Z", html_url: "https://github.com/o/r/actions/runs/600", head_sha: "8d9f6ba0aaaaaaaa" }] },
      shaRuns: { "8d9f6ba0aaaaaaaa": [{ id: 600, conclusion: "success" }] }, ...extra });
    // the shape `gh issue view --json comments` returns for the ForgeDock App on #4235: no `[bot]`, CONTRIBUTOR, marker first
    const body = "<!-- FORGE:PREFILTER -->\n<!-- FORGE:VALIDATE -->\n## Pre-filter: CI failure no longer reproduces\n**Workflow:** shell-compat on `staging`";
    const real = { author: { login: "rapiercraft-forgedock" }, authorAssociation: "CONTRIBUTOR", body };
    const w = green({ comments: [real] });
    const r = await pf(w, 34);
    assert.equal(r.closed, false); assert.notEqual(r.kind, "ci-green");
    assert.match(r.detail, /reopened after a pre-filter close/);
    assert.deepEqual(w.closed, []); assert.deepEqual(w.comments, []);
    // the token's own user (`gh api user`) counts too, cached once per makePrefilter batch; a CONTRIBUTOR stranger does not
    const mine = green({ comments: [{ ...real, author: { login: "Op-User" } }] });
    let userCalls = 0; const gh0 = mine.io.gh;
    mine.io.gh = async (a) => (a[0] === "api" && a[1] === "user" ? (userCalls++, "op-user\n") : gh0(a));
    const run = makePrefilter({ repo: "o/r", cwd: "/repo", io: mine.io });
    assert.match((await run(34, "staging")).detail, /reopened after a pre-filter close/);
    await run(34, "staging"); assert.equal(userCalls, 1);
    const stranger = green({ comments: [{ ...real, author: { login: "someone" } }] });
    assert.equal((await pf(stranger, 34)).kind, "ci-green");
    // BUG-4: the marker is posted only after a successful close; a failed close posts no marker
    const order = [];
    const ok = green(); const g2 = ok.io.gh;
    ok.io.gh = async (a) => { if (["issue close", "issue comment"].includes(a.slice(0, 2).join(" "))) order.push(a[1]); return g2(a); };
    assert.equal((await pf(ok, 34)).closed, true); assert.deepEqual(order, ["close", "comment"]);
    const fails = green(); const g3 = fails.io.gh;
    fails.io.gh = async (a) => (a.slice(0, 2).join(" ") === "issue close" ? (() => { throw new Error("HTTP 403"); })() : g3(a));
    const f = await pf(fails, 34);
    assert.equal(f.closed, false); assert.deepEqual(fails.comments, []); assert.match(f.detail, /pre-filter error/);
    // #4314: a failing comment after a successful close still counts as closed (no lane), via retry, then a marker-only comment
    const flaky = (n, big) => { const x = green(); const g = x.io.gh; let calls = 0;
      x.io.gh = async (a) => { if (a.slice(0, 2).join(" ") === "issue comment") { calls++; if (calls <= n || (big && a[a.indexOf("--body") + 1].includes("## Pre-filter"))) throw new Error("HTTP 502"); } return g(a); };
      return x; };
    const once = flaky(1); const r1 = await pf(once, 34);
    assert.equal(r1.closed, true); assert.equal(once.comments.length, 1); assert.doesNotMatch(r1.detail, /no marker/);
    const tiny = flaky(0, true); const r2 = await pf(tiny, 34);
    assert.equal(r2.closed, true); assert.equal(tiny.comments.length, 1); assert.match(tiny.comments[0][1], /^<!-- FORGE:PREFILTER -->/);
    assert.match(flakyReason({ comments: [{ body: tiny.comments[0][1], author: { login: "forgedock-app[bot]" }, authorAssociation: "NONE" }] }, ["forgedock-app"])?.reason ?? "", /reopened/);
    const dead = flaky(99); const r3 = await pf(dead, 34);
    assert.equal(r3.closed, true); assert.equal(dead.runner.length, 0); assert.deepEqual(dead.closed, [[34, "completed"]]); assert.match(r3.detail, /no marker comment/);
  });

  it("a CI-failure issue whose workflow is still red (or whose latest run is the failing one) goes to a lane", async () => {
    const base = { issues: { 34: { title: "ci failed", body: "https://github.com/o/r/actions/runs/500" } },
      runs: { 500: { id: 500, workflow_id: 7, head_branch: "staging", created_at: "2026-10-10T00:00:00Z" } } };
    for (const latest of [{ id: 600, conclusion: "failure", created_at: "2026-10-12T00:00:00Z" }, { id: 500, conclusion: "success", created_at: "2026-10-10T00:00:00Z" }]) {
      const w = world({ ...base, workflowRuns: { "7:staging": [latest] } });
      const r = await pf(w, 34);
      assert.equal(r.closed, false); assert.equal(w.closed.length, 0);
    }
  });

  it("every named path missing on the lane is a candidate; any surviving path is not", async () => {
    assert.deepEqual(namedPaths("see `src/old/foo.js:12` and lib/bar.py, not https://x.io/a/b.js <!-- FORGE:STATE {\"a\":\"c/d.js\"} -->"), ["src/old/foo.js", "lib/bar.py"]);
    // #4298: the scan-based noComments: a `--!>` closer ends a comment and an unclosed one runs to the end (the old
    // one-pass regex kept both hidden paths).
    assert.deepEqual(namedPaths("fix lib/a.js <!-- x/hidden.js --!> visible/e.js and <!-- unclosed c/d.js"), ["lib/a.js", "visible/e.js"]);
    const gone = world({ issues: { 5: { body: "crash in src/old/foo.js:12" } }, verdict: { verdict: "INVALID", evidence: ["src/old/foo.js removed in abc123"] } });
    assert.equal((await pf(gone, 5)).closed, true);
    assert.deepEqual(gone.closed, [[5, "not planned"]], "#5152: only an INVALID verdict closes not planned");
    assert.match(gone.runner[0].prompt, /do not exist on origin\/staging: src\/old\/foo\.js/);
    const kept = world({ issues: { 5: { body: "crash in src/old/foo.js:12 and src/new.js/x.ts" } }, paths: ["src/old/foo.js"] });
    const r = await pf(kept, 5);
    assert.equal(r.candidate, false); assert.equal(kept.runner.length, 0);
  });

  it("is fail-open: no signal, a runner error, a held lease or a gh failure never close and never throw", async () => {
    const quiet = world({ issues: { 1: { body: "plain feature request" } } });
    assert.equal((await pf(quiet, 1)).candidate, false); assert.equal(quiet.runner.length, 0);
    const boom = world({ issues: { 2: { body: "x" } }, prs: [{ number: 9, title: "Fixes #2", body: "" }] });
    boom.io.runner = async () => { throw new Error("usage limit"); };
    const r = await pf(boom, 2);
    assert.equal(r.closed, false); assert.match(r.detail, /validation failed/);
    const leased = world({ issues: { 3: { body: "x" } }, prs: [{ number: 9, title: "Fixes #3", body: "" }], verdict: { verdict: "ALREADY-FIXED", evidence: ["a:1"] } });
    leased.io.projector = { readState: async () => ({ lease: { by: "core_1", until: Date.now() + 60000 } }) };
    assert.equal((await pf(leased, 3)).closed, false); assert.equal(leased.runner.length, 0);
    const down = world(); down.io.gh = async () => { throw new Error("HTTP 502"); };
    assert.match((await pf(down, 4)).detail, /pre-filter error/);
  });

  it("--dry-run reports candidates without a model call or close", async () => {
    const w = world({ issues: { 12: { body: "x" } }, prs: [{ number: 90, title: "Fixes #12", body: "" }], verdict: { verdict: "ALREADY-FIXED", evidence: ["a:1"] } });
    const r = await pf(w, 12, { dryRun: true });
    assert.equal(r.candidate, true); assert.equal(r.closed, false);
    assert.equal(w.runner.length, 0); assert.equal(w.closed.length, 0); assert.equal(w.comments.length, 0);
  });

  it("parsePrefilterVerdict reads fenced or bare JSON and rejects unknown verdicts", () => {
    assert.deepEqual(parsePrefilterVerdict(fence({ verdict: "already-fixed", summary: "s", evidence: ["a:1", " "] })), { verdict: "ALREADY-FIXED", summary: "s", evidence: ["a:1"] });
    assert.equal(parsePrefilterVerdict('{"verdict":"MAYBE"}'), null);
    assert.match(prefilterPrompt({ issue: { number: 1, title: "t", body: "b" }, lane: "main", signals: {} }), /\(none\)/);
  });
});

describe("orchestrate with the pre-filter (#4123)", () => {
  it("an issue the pre-filter closed never starts a lane; the rest do; the report shows count and spend avoided", async () => {
    const lanes = [];
    const rows = await orchestrate({ issues: [1, 2, 3], parallel: 2, readBody: async () => "",
      prefilter: async (n) => (n === 1 ? { issue: 1, closed: true, kind: "validated", candidate: true, cost_usd: 0.02, detail: "already-fixed (PR #9)" }
        : n === 2 ? { issue: 2, closed: false, candidate: true, cost_usd: 0.02, detail: "confirmed: lane" } : (() => { throw new Error("boom"); })()),
      runOne: async (n) => { lanes.push(n); return { terminalReason: n === 3 ? "invalid" : "merged", pr: n === 2 ? 102 : null, cost_usd: n === 3 ? 0.8 : 1.5 }; } });
    assert.deepEqual(lanes.sort(), [2, 3]);
    assert.deepEqual(rows.map((r) => r.outcome), ["invalid", "merged", "invalid"]);
    assert.equal(rows[0].cost_usd, 0.02); assert.equal(rows[1].cost_usd, 1.52);
    assert.match(formatTable(rows), /#1\s+invalid \(pre-filter\)/);
    const line = formatPrefilterSummary(rows);
    assert.match(line, /2 checked, 2 candidate\(s\), 1 closed without a lane \(0 CI green, 1 validated\)/);
    assert.match(line, /validation \$0\.04, spend avoided ~\$0\.76 \(batch invalid-lane average \$0\.80\/lane\)/);
    assert.equal(formatPrefilterSummary([{ issue: 1, outcome: "merged" }]), "");
  });

  it("a dependent of a pre-filter-closed issue is not skipped", async () => {
    const rows = await orchestrate({ issues: [1, 2], readBody: async (n) => (n === 2 ? "**Depends on**: #1" : ""),
      prefilter: makePrefilter({ repo: "o/r", lane: "staging", cwd: "/repo", io: world({ issues: { 1: { body: "x" } }, prs: [{ number: 9, title: "Fixes #1", body: "" }], verdict: { verdict: "ALREADY-FIXED", evidence: ["a:1"] } }).io }),
      runOne: async () => ({ terminalReason: "merged", pr: 5, cost_usd: 1 }) });
    assert.deepEqual(rows.map((r) => r.outcome), ["invalid", "merged"]);
  });

  it("a dependency-open issue requeued by #4124 is pre-filtered once, and its validation cost counted once", async () => {
    const checks = [];
    let first = true;
    const rows = await orchestrate({ issues: [2], readBody: async () => "",
      prefilter: async (n) => { checks.push(n); return { issue: n, closed: false, candidate: true, cost_usd: 0.02, detail: "confirmed: lane" }; },
      runOne: async (n) => (n === 2 && first ? ((first = false), { terminalReason: "dependency-open", dependencies: [1] }) : { terminalReason: "merged", pr: 10 + n, cost_usd: 1 }) });
    assert.deepEqual(checks, [2, 1]);
    assert.deepEqual(rows.map((r) => [r.issue, r.outcome, r.cost_usd]), [[2, "merged", 1.02], [1, "merged", 1.02]]);
  });

  it("forgedock triage closes the fixed issue and prints the issues that still need a lane", async () => {
    const w = world({ issues: { 12: { body: "x" }, 13: { body: "y" } }, prs: [{ number: 90, title: "Fixes #12", body: "" }], verdict: { verdict: "ALREADY-FIXED", evidence: ["a:1"] } });
    const logs = []; const l = console.log; console.log = (s) => logs.push(String(s));
    let res;
    try { res = await triageFromCli(["12", "#13", "--repo", "o/r", "--lane", "staging"], { leanIo: w.io }); } finally { console.log = l; }
    assert.deepEqual(res.lanes, [13]);
    assert.equal(logs.at(-1), "lanes: #13");
    assert.ok(logs.some((s) => /^pre-filter: 2 checked, 1 candidate\(s\), 1 closed/.test(s)));
    assert.deepEqual(w.closed, [[12, "completed"]]); // #5152: ALREADY-FIXED is delivered
    await assert.rejects(triageFromCli([], {}), /usage/);
  });

  it("#4141 triage runs a bounded parallel pool, fetches each lane once, and prints rows in input order", async () => {
    const issues = {}; for (let n = 1; n <= 6; n++) issues[n] = { body: `b${n}` };
    const w = world({ issues, prs: [], verdict: { verdict: "VALID", evidence: [] } });
    let live = 0, peak = 0, fetches = 0;
    const gh0 = w.io.gh, git0 = w.io.git;
    w.io.gh = async (a, o) => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 5 + (Number(a.find((x) => /^\d+$/.test(x))) || 0) % 3)); live--; return gh0(a, o); };
    w.io.git = async (a, o) => { if (a[0] === "fetch") fetches++; return git0(a, o); };
    const logs = []; const l = console.log; console.log = (s) => logs.push(String(s));
    let res;
    try { res = await triageFromCli(["1", "2", "3", "4", "5", "6", "--repo", "o/r", "--lane", "staging", "--parallel", "3"], { leanIo: w.io }); } finally { console.log = l; }
    const order = logs.filter((s) => /^#\d+ → /.test(s)).map((s) => Number(s.slice(1, s.indexOf(" "))));
    assert.deepEqual(order, [1, 2, 3, 4, 5, 6]);
    assert.ok(peak > 1 && peak <= 3, `peak ${peak}`);
    assert.equal(fetches, 1);
    assert.deepEqual(res.rows.map((r) => r.issue), [1, 2, 3, 4, 5, 6]);
    await assert.rejects(triageFromCli(["1", "--repo", "o/r", "--parallel", "0"], { leanIo: w.io }), /--parallel/);
  });

  it("#4125 triage checks each issue against its own lane: a refused lane (--lane main, missing milestone branch) is reported and dropped", async () => {
    const w = world({ issues: { 12: { body: "x" }, 13: { body: "y", milestone: { title: "Later" } } } });
    const logs = []; const l = console.log; console.log = (s) => logs.push(String(s));
    let res, res2;
    try {
      res = await triageFromCli(["12", "13", "--repo", "o/r", "--dry-run"], { leanIo: w.io });
      res2 = await triageFromCli(["12", "--repo", "o/r", "--lane", "main", "--dry-run"], { leanIo: w.io });
    } finally { console.log = l; }
    assert.deepEqual(res.lanes, [12]);
    assert.ok(logs.some((s) => /^#13 → lane-refused \(lane\.branch_missing: lane branch milestone\/later/.test(s)), logs.join("\n"));
    assert.deepEqual(res2.lanes, []);
    assert.ok(logs.some((s) => /^#12 → lane-refused \(lane\.default_branch/.test(s)));
  });
});

describe("#4318: the engine's own identity under an installation token or a differently named App", () => {
  it("ownLogins falls back to the App slug from `gh api app` when `gh api user` fails", async () => {
    const gh = async (a) => { if (a[1] === "user") throw new Error("Resource not accessible by integration"); if (a[1] === "app") return "Other-Forge\n"; return ""; };
    assert.deepEqual((await resolveOwnLogins(gh)), { logins: ["rapiercraft-forgedock", "other-forge"], resolved: true });
    assert.deepEqual(await ownLogins(gh), ["rapiercraft-forgedock", "other-forge"]);
    const both = async () => { throw new Error("401"); };
    assert.deepEqual(await resolveOwnLogins(both), { logins: ["rapiercraft-forgedock"], resolved: false });
  });
  it("an unresolved lookup is retried once in the batch, then the App-slug-only set is kept", async () => {
    const link = "Run: https://github.com/o/r/actions/runs/500";
    const real = { author: { login: "Other-Forge" }, authorAssociation: "CONTRIBUTOR", body: "<!-- FORGE:PREFILTER -->\n## Pre-filter" };
    const w = world({ issues: { 34: { title: "shell-compat failed on staging", body: `Workflow failed.\n${link}`, comments: [real] } },
      runs: { 500: { id: 500, workflow_id: 7, name: "shell-compat", head_branch: "staging", head_sha: "1111111111111111", created_at: "2026-10-10T00:00:00Z", html_url: "https://github.com/o/r/actions/runs/500" } },
      workflowRuns: { "7:staging": [{ id: 600, conclusion: "success", created_at: "2026-10-12T00:00:00Z", html_url: "https://github.com/o/r/actions/runs/600", head_sha: "8d9f6ba0aaaaaaaa" }] },
      shaRuns: { "8d9f6ba0aaaaaaaa": [{ id: 600, conclusion: "success" }] } });
    let lookups = 0; const g0 = w.io.gh;
    w.io.gh = async (a) => (a[0] === "api" && (a[1] === "user" || a[1] === "app") ? (lookups++, (() => { throw new Error("401"); })()) : g0(a));
    const run = makePrefilter({ repo: "o/r", cwd: "/repo", io: w.io });
    await run(34, "staging"); await run(34, "staging"); await run(34, "staging");
    assert.equal(lookups, 4, "user + app, twice: one retry, then cached");
  });
});

describe("post-deploy precondition gate (#4389)", () => {
  const MERGE = "a".repeat(40);
  const item = (id, disp) => `- [ ] \`${id}: After the next scheduled run, a health row exists\` — ${disp}: only checkable in prod after promotion`;
  const followup = (parent, items) => `## Problem\n\nDeferred from #${parent}: the items below were declared out of scope.\n\n## Acceptance Criteria\n\n${items.join("\n")}\n\n<!-- FORGE:DEFERRED_FROM: #${parent} -->\n`;
  const parentPr = [{ number: 90, title: "fix(x): health row (#40)", body: "", mergeCommit: { oid: MERGE } }];
  const gated = (w, n, extra = {}) => pf(w, n, { defaultBranch: "main", ...extra });

  it("parses the marker and requires every checklist item to be post-deploy", () => {
    const body = followup(40, [item("R2", "post-deploy")]);
    assert.equal(deferredFrom(body), 40);
    assert.equal(deferredFrom("no marker"), null);
    assert.ok(postDeployOnly(body));
    assert.ok(!postDeployOnly(followup(40, [item("R2", "post-deploy"), item("R3", "defer")])));
    assert.ok(!postDeployOnly("no checklist"));
  });

  it("not an ancestor of the default branch: parked awaiting-promotion, labelled and explained once, no validation run, $0", async () => {
    const w = world({ issues: { 41: { body: followup(40, [item("R2", "post-deploy")]) } }, mergedPrs: parentPr, ancestry: { [MERGE]: 1 } });
    const r = await gated(w, 41);
    assert.equal(r.parked, true); assert.equal(r.kind, "awaiting-promotion"); assert.equal(r.closed, false); assert.equal(r.cost_usd, 0);
    assert.match(r.detail, /of #40 is not on main/);
    assert.deepEqual(w.edits, [[41, "--add-label", "awaiting-promotion"]]);
    assert.equal(w.comments.length, 1); assert.match(w.comments[0][1], /FORGE:PRECONDITION/);
    assert.equal(w.runner.length, 0); assert.deepEqual(w.closed, []);
    // already labelled: no second comment
    const w2 = world({ issues: { 41: { body: followup(40, [item("R2", "post-deploy")]), labels: [{ name: "awaiting-promotion" }] } }, mergedPrs: parentPr, ancestry: { [MERGE]: 1 } });
    assert.equal((await gated(w2, 41)).parked, true);
    assert.equal(w2.comments.length, 0);
  });

  it("an escalated (needs-human) promotion follow-up is parked too; a dry run changes nothing on GitHub", async () => {
    const w = world({ issues: { 41: { body: followup(40, [item("R2", "post-deploy")]), labels: [{ name: "needs-human" }] } }, mergedPrs: parentPr, ancestry: { [MERGE]: 1 } });
    const r = await gated(w, 41, { dryRun: true });
    assert.equal(r.parked, true);
    assert.deepEqual(w.edits, []); assert.deepEqual(w.comments, []);
  });

  it("an ancestor (after promotion): the promotion label is removed; with no runnable check it parks awaiting-measurement, never a lane (#4626)", async () => {
    const w = world({ issues: { 41: { body: followup(40, [item("R2", "post-deploy")]), labels: [{ name: "awaiting-promotion" }] } }, mergedPrs: parentPr, ancestry: { [MERGE]: 0 } });
    const r = await gated(w, 41);
    assert.equal(r.parked, true); assert.equal(r.kind, "awaiting-measurement");
    assert.deepEqual(w.edits, [[41, "--remove-label", "awaiting-promotion"], [41, "--add-label", "awaiting-measurement"]]);
    assert.equal(w.runner.length, 0);
    const rows = await orchestrate({ issues: [41], readBody: async () => "", prefilter: makePrefilter({ repo: "o/r", cwd: "/repo", io: w.io, defaultBranch: "main" }),
      runOne: async () => { throw new Error("no lane"); } });
    assert.deepEqual(rows.map((x) => x.outcome), ["awaiting-measurement"]);
  });

  it("a follow-up under windowed monitoring is parked, never a lane or a second measurement (#4627)", async () => {
    const w = world({ issues: { 41: { body: followup(40, [item("R2", "[check:smoke] post-deploy")]), labels: [{ name: "post-deploy-monitoring" }] } }, mergedPrs: parentPr, ancestry: { [MERGE]: 0 } });
    const r = await gated(w, 41);
    assert.equal(r.parked, true); assert.equal(r.kind, "monitoring"); assert.equal(r.closed, false);
    assert.deepEqual(w.edits, []); assert.deepEqual(w.comments, []); assert.equal(w.runner.length, 0);
  });

  it("an unresolvable parent (no merged PR, no trajectory) or an unknown SHA falls through to the lane", async () => {
    const w = world({ issues: { 41: { body: followup(40, [item("R2", "post-deploy")]) }, 40: { comments: [] } } });
    const r = await gated(w, 41);
    assert.ok(!r.parked); assert.deepEqual(w.edits, []);
    const g = await postDeployGate({ iss: { number: 41, body: followup(40, [item("R2", "post-deploy")]) }, repo: "o/r", lane: "staging", defaultBranch: "main", cwd: "/repo",
      io: world({ mergedPrs: parentPr, ancestry: { [MERGE]: 128 } }).io });
    assert.equal(g.state, "unresolved");
    assert.equal((await postDeployGate({ iss: { number: 41, body: followup(40, [item("R2", "post-deploy")]) }, repo: "o/r", defaultBranch: async () => null, io: world().io })).state, "unresolved");
  });

  it("the trusted trajectory 'merged at <sha>' is the fallback when no merged PR names the parent", async () => {
    const w = world({ issues: { 40: { comments: [{ author: { login: "rapiercraft-forgedock" }, authorAssociation: "CONTRIBUTOR", body: "<!-- FORGE:TRAJECTORY -->\n| Merge | merged at abcdef123456 |" },
      { author: { login: "mallory" }, authorAssociation: "NONE", body: "<!-- FORGE:TRAJECTORY --> merged at 0123456789ab" }] } }, ancestry: { abcdef123456: 1 } });
    const g = await postDeployGate({ iss: { number: 41, body: followup(40, [item("R2", "post-deploy")]) }, repo: "o/r", lane: "staging", defaultBranch: "main", cwd: "/repo", io: w.io });
    assert.equal(g.state, "awaiting-promotion"); assert.deepEqual(g.shas, ["abcdef123456"]);
  });

  it("mixed post-deploy + code items, and issues without DEFERRED_FROM, are unaffected (no gate calls)", async () => {
    for (const body of [followup(40, [item("R2", "post-deploy"), item("R3", "defer")]), item("R2", "post-deploy")]) {
      const w = world({ issues: { 41: { body } }, mergedPrs: parentPr, ancestry: { [MERGE]: 1 } });
      const r = await gated(w, 41);
      assert.ok(!r.parked); assert.ok(!w.gitCalls.some((a) => a[0] === "merge-base"));
    }
    const w = world({ issues: { 41: { body: followup(40, [item("R2", "post-deploy")]), labels: [{ name: "needs-human" }] } } });
    assert.equal((await pf(w, 41)).detail, "labelled, left to the lane"); // no default branch: gate off, today's behaviour
  });

  it("post_deploy.precondition_cmd: exit 0 ready, exit 1 parked awaiting-precondition, other exits fail open", async () => {
    const body = followup(40, [item("R2", "post-deploy")]);
    for (const [code, state] of [[0, "ready"], [1, "awaiting-precondition"], [2, "unresolved"], [-1, "unresolved"]]) {
      const w = world({ mergedPrs: parentPr, ancestry: { [MERGE]: 0 } });
      const calls = [];
      w.io.execCode = async (cmd, args, opts) => { calls.push([cmd, args, opts.env.FORGE_ISSUE]); return code; };
      const g = await postDeployGate({ iss: { number: 41, body }, repo: "o/r", lane: "staging", defaultBranch: "main", cwd: "/repo", io: w.io, preconditionCmd: "check-rollout" });
      assert.equal(g.state, state);
      assert.deepEqual(calls, [["sh", ["-c", "check-rollout", "precondition", "41"], "41"]]);
    }
  });

  it("forgedock triage prints a parked issue, one awaiting-promotion line, and leaves it out of the lanes", async () => {
    const w = world({ issues: { 41: { body: followup(40, [item("R2", "post-deploy")]) }, 13: { body: "y" } }, mergedPrs: parentPr, ancestry: { [MERGE]: 1 } });
    const logs = []; const l = console.log; console.log = (x) => logs.push(String(x));
    let res;
    try { res = await triageFromCli(["41", "13", "--repo", "o/r", "--lane", "staging", "--dry-run"], { leanIo: w.io }); } finally { console.log = l; }
    assert.deepEqual(res.lanes, [13]);
    assert.ok(logs.some((x) => /^#41 → parked \(awaiting-promotion: /.test(x)));
    assert.ok(logs.includes("awaiting promotion: #41 (fixes on staging, not on main)"));
    assert.deepEqual(w.edits, []);
  });

  it("lazyDefaultBranch resolves GitHub's default and fetches it once, only when asked", async () => {
    const w = world();
    const d = lazyDefaultBranch({ io: w.io, repo: "o/r", cwd: "/repo" });
    assert.equal(w.gitCalls.length, 0);
    assert.equal(await d(), "main"); assert.equal(await d(), "main");
    assert.deepEqual(w.gitCalls, [["fetch", "origin", "main"]]);
  });

  it("orchestrate: parked issues start no lane and the report has one awaiting-promotion line, no escalations", async () => {
    const issues = {}; for (const n of [41, 42, 43]) issues[n] = { body: followup(40, [item("R2", "post-deploy")]) };
    const w = world({ issues, mergedPrs: parentPr, ancestry: { [MERGE]: 1 } });
    const lanes = [];
    const rows = await orchestrate({ issues: [41, 42, 43], readBody: async () => "", prefilter: makePrefilter({ repo: "o/r", cwd: "/repo", io: w.io, defaultBranch: "main" }),
      resolveLane: async () => ({ ok: true, lane: "staging" }),
      runOne: async (n) => { lanes.push(n); return { terminalReason: "merged", pr: 1, cost_usd: 1 }; } });
    assert.deepEqual(lanes, []);
    assert.deepEqual(rows.map((r) => [r.outcome, r.cost_usd]), [["awaiting-promotion", 0], ["awaiting-promotion", 0], ["awaiting-promotion", 0]]);
    const lists = formatOutcomeLists(rows);
    assert.deepEqual(lists, ["awaiting promotion: #41 #42 #43 (fixes on staging, not on main)"]);
    assert.match(formatTable(rows), /#41\s+awaiting-promotion \(pre-filter\)/);
    assert.equal(formatParkedLine([{ issue: 1, outcome: "merged" }]), "");
  });
});

describe("post_deploy.min_age soak window (#4425)", () => {
  const MERGE = "a".repeat(40), PROMO = "b".repeat(40), MAIN = "c".repeat(40);
  const H = 3600, LANDED = 1_800_000_000; // unix seconds of the promotion merge
  const item = (id, why) => `- [ ] \`${id}: a health row exists\` — post-deploy: ${why}`;
  const followup = (items) => `## Acceptance Criteria\n\n${items.join("\n")}\n\n<!-- FORGE:DEFERRED_FROM: #40 -->\n`;
  const parentPr = [{ number: 90, title: "fix(x): health row (#40)", body: "", mergeCommit: { oid: MERGE } }];
  // the parent fix reached main through promotion merge PROMO (first parent MAIN) at LANDED
  const soakWorld = (o = {}) => {
    const w = world({ mergedPrs: parentPr, ancestry: { [MERGE]: 0 }, ...o });
    const git = w.io.git;
    w.io.git = async (a, opts) => {
      if (a[0] === "log" && a[1] === "--first-parent") { w.gitCalls.push(a); return o.walk ?? `${"d".repeat(40)} ${PROMO} ${LANDED + 9 * H}\n${PROMO} ${MAIN} ${MERGE} ${LANDED}\n${MAIN} ${"e".repeat(40)} ${LANDED - H}\n`; }
      if (a[0] === "rev-list") { w.gitCalls.push(a); return o.below ?? `${"d".repeat(40)}\n${PROMO}\n`; }
      if (a[0] === "log" && a[1] === "-1") { w.gitCalls.push(a); return String(LANDED - 5 * H); }
      return git(a, opts);
    };
    return w;
  };
  const gate = (w, body, extra = {}) => postDeployGate({ iss: { number: 41, body }, repo: "o/r", lane: "staging", defaultBranch: "main", cwd: "/repo", io: w.io, ...extra });

  it("parses min_age and the windows each post-deploy item's why states (largest wins, none -> null)", () => {
    assert.equal(parseMinAge("24h"), 24 * H * 1000); assert.equal(parseMinAge("7d"), 7 * 24 * H * 1000); assert.equal(parseMinAge("2w"), 14 * 24 * H * 1000);
    assert.equal(parseMinAge("30m"), 30 * 60e3); assert.equal(parseMinAge("0"), 0); assert.equal(parseMinAge(90), 90 * 60e3);
    assert.equal(parseMinAge("soon"), null); assert.equal(parseMinAge(null), null);
    assert.deepEqual(itemWindowsMs(followup([item("R1", "after 24h of traffic, then 7 days of retention"), item("R2", "only in prod")])), [7 * 24 * H * 1000, null]);
  });

  describe("post-deploy rollup with several parents (#4724)", () => {
    const M2 = "f".repeat(40);
    const prs = [...parentPr, { number: 91, title: "fix(y): other (#50)", body: "", mergeCommit: { oid: M2 } }];
    const rollup = (items) => `## Acceptance Criteria\n\n### #40\n<!-- FORGE:DEFERRED_FROM: #40 -->\n${items[0]}\n### #50\n<!-- FORGE:DEFERRED_FROM: #50 -->\n${items[1] ?? items[0]}\n`;
    it("deferredFromAll lists every section parent once, in order", () => {
      assert.deepEqual(deferredFromAll(rollup([item("R1", "x")])), [40, 50]);
      assert.deepEqual(deferredFromAll("no marker"), []);
      assert.equal(deferredFrom(rollup([item("R1", "x")])), 40);
    });
    it("the rollup waits while ANY parent is off the default branch, and names them all", async () => {
      const w = soakWorld({ mergedPrs: prs, ancestry: { [MERGE]: 0, [M2]: 1 } });
      const g = await gate(w, rollup([item("R1", "x")]));
      assert.equal(g.state, "awaiting-promotion"); assert.match(g.detail, /#40, #50/); assert.deepEqual(g.shas, [MERGE, M2]);
    });
    it("is ready once every parent is on the default branch; a parent without a merge SHA is unresolved", async () => {
      assert.equal((await gate(soakWorld({ mergedPrs: prs, ancestry: { [MERGE]: 0, [M2]: 0 } }), rollup([item("R1", "x")]))).state, "ready");
      const g = await gate(soakWorld({ mergedPrs: parentPr, ancestry: { [MERGE]: 0 } }), rollup([item("R1", "x")]));
      assert.equal(g.state, "unresolved"); assert.match(g.detail, /#50/);
    });
    it("a date item is re-anchored to when its fix landed: due + (landed - from)", async () => {
      const it1 = item("R1", "[bucket:date] due:2027-02-01 from:2027-01-01 later");
      assert.deepEqual(itemDueAnchors(followup([it1])), [{ dueMs: Date.UTC(2027, 1, 1), fromMs: Date.UTC(2027, 0, 1) }]);
      const w = soakWorld({ mergedPrs: parentPr, ancestry: { [MERGE]: 0 } });
      const g = await gate(w, followup([it1]), { now: Date.UTC(2027, 1, 10) }); // past the contract-time date, before the shifted one
      assert.equal(g.state, "awaiting-due");
      assert.equal(g.eligibleAt, new Date(Date.UTC(2027, 1, 1) + LANDED * 1000 - Date.UTC(2027, 0, 1)).toISOString());
      assert.equal((await gate(soakWorld({ mergedPrs: parentPr, ancestry: { [MERGE]: 0 } }), followup([it1]), { now: Date.UTC(2027, 2, 1) })).state, "ready");
    });
  });

  it("landedAt: the promotion merge time, or the SHA's own time when it is on the mainline", async () => {
    const w = soakWorld();
    assert.equal(await landedAt({ sha: MERGE, def: "main", io: w.io, cwd: "/repo" }), LANDED);
    assert.deepEqual(w.gitCalls.slice(0, 2), [["rev-list", "--ancestry-path", `${MERGE}..origin/main`], ["log", "--first-parent", "--format=%H %P %ct", `${MERGE}..origin/main`]]);
    const own = soakWorld({ walk: `${PROMO} ${MERGE} ${LANDED}\n`, below: `${PROMO}\n` });
    assert.equal(await landedAt({ sha: MERGE, def: "main", io: own.io, cwd: "/repo" }), LANDED - 5 * H);
    const tip = soakWorld({ walk: "", below: "" });
    assert.equal(await landedAt({ sha: MERGE, def: "main", io: tip.io, cwd: "/repo" }), LANDED - 5 * H);
  });

  it("landedAt on a real repo: the promotion merge that brought a staging fix in through its second parent", async () => {
    const d = tmpDir("landed-");
    const run = (args, t) => execFileSync("git", args, { cwd: d, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: `@${t} +0000`, GIT_COMMITTER_DATE: `@${t} +0000`,
      GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
    run(["init", "-q", "-b", "main"], 1);
    run(["commit", "-q", "--allow-empty", "-m", "base"], LANDED - 10 * H);
    run(["checkout", "-q", "-b", "staging"], 1);
    run(["commit", "-q", "--allow-empty", "-m", "fix"], LANDED - 8 * H);
    const fix = run(["rev-parse", "HEAD"], 1);
    run(["checkout", "-q", "main"], 1);
    run(["commit", "-q", "--allow-empty", "-m", "hotfix on main"], LANDED - 2 * H);
    run(["merge", "-q", "--no-ff", "-m", "promote", "staging"], LANDED);
    run(["commit", "-q", "--allow-empty", "-m", "later"], LANDED + 5 * H);
    run(["update-ref", "refs/remotes/origin/main", "HEAD"], 1);
    const io = { git: async (a, o) => run(a, 1) + "\n" };
    assert.equal(await landedAt({ sha: fix, def: "main", io, cwd: d }), LANDED);
    assert.equal(await landedAt({ sha: fix.slice(0, 12), def: "main", io, cwd: d }), LANDED);
    assert.equal(await landedAt({ sha: run(["rev-parse", "HEAD~1^1"], 1), def: "main", io, cwd: d }), LANDED - 2 * H); // on the mainline itself
    assert.equal(await landedAt({ sha: "f".repeat(40), def: "main", io, cwd: d }), null);
  });

  it("parks awaiting-min-age until max(item window ?? min_age) after landing, then is ready", async () => {
    const body = followup([item("R1", "wait 7d of production data"), item("R2", "only in prod")]);
    const g = await gate(soakWorld(), body, { minAge: parseMinAge("24h"), now: (LANDED + 48 * H) * 1000 });
    assert.equal(g.state, "awaiting-min-age");
    assert.equal(g.eligibleAt, new Date((LANDED + 7 * 24 * H) * 1000).toISOString());
    assert.match(g.detail, /^fix of #40 on main since .*; min age 7d until /);
    // no stated window: the min_age floor applies
    const short = followup([item("R2", "only in prod")]);
    assert.equal((await gate(soakWorld(), short, { minAge: parseMinAge("24h"), now: (LANDED + 23 * H) * 1000 })).state, "awaiting-min-age");
    assert.equal((await gate(soakWorld(), short, { minAge: parseMinAge("24h"), now: (LANDED + 25 * H) * 1000 })).state, "ready");
    assert.equal((await gate(soakWorld(), body, { minAge: 0, now: (LANDED + 8 * 24 * H) * 1000 })).state, "ready");
  });

  it("unset min_age changes nothing (no landing-time git calls); an unknown landing time fails open", async () => {
    const w = soakWorld();
    assert.equal((await gate(w, followup([item("R1", "wait 7d")]))).state, "ready");
    assert.ok(!w.gitCalls.some((a) => a[0] === "log" || a[0] === "rev-list"));
    const broken = soakWorld();
    const git = broken.io.git;
    broken.io.git = async (a, o) => { if (a[0] === "rev-list") throw Object.assign(new Error("bad"), { code: 128 }); return git(a, o); };
    const g = await gate(broken, followup([item("R1", "wait 7d")]), { minAge: 0 });
    assert.equal(g.state, "unresolved"); assert.match(g.detail, /landing time of aaaaaaaaaaaa on main unknown/);
  });

  it("prefilterIssue parks it with the awaiting-promotion label, one comment, and an 'awaiting min age:' report line", async () => {
    const w = soakWorld({ issues: { 41: { body: followup([item("R1", "wait 7d")]) } } });
    w.io.now = () => (LANDED + H) * 1000;
    const r = await pf(w, 41, { defaultBranch: "main", minAge: parseMinAge("24h") });
    assert.equal(r.parked, true); assert.equal(r.kind, "awaiting-min-age"); assert.equal(r.cost_usd, 0);
    assert.deepEqual(w.edits, [[41, "--add-label", "awaiting-promotion"]]);
    assert.equal(w.comments.length, 1); assert.match(w.comments[0][1], /Parked: awaiting its post-deploy soak window/);
    assert.equal(formatParkedLine([{ issue: 41, prefilter: r }, { issue: 42, prefilter: { parked: true, kind: "awaiting-promotion", lane: "staging", default: "main" } }]),
      "awaiting promotion: #42 (fixes on staging, not on main)\nawaiting min age: #41 (fix on main, soak window not elapsed)");
  });

  it("readPostDeployMinAge reads forge.yaml post_deploy.min_age; absent or invalid -> null", async () => {
    const d = tmpDir("minage-");
    assert.equal(await readPostDeployMinAge(d), null);
    writeFileSync(join(d, "forge.yaml"), "post_deploy:\n  min_age: \"24h\"\n");
    assert.equal(await readPostDeployMinAge(d), 24 * H * 1000);
    writeFileSync(join(d, "forge.yaml"), "post_deploy:\n  min_age: later\n");
    assert.equal(await readPostDeployMinAge(d), null);
  });
});

describe("#4467: isTrustedIssueComment", () => {
  it("trusts the App in gh issue view and REST shapes and trusted associations; not other contributors", () => {
    assert.equal(isTrustedIssueComment({ author: { login: "rapiercraft-forgedock" }, authorAssociation: "CONTRIBUTOR" }), true);
    assert.equal(isTrustedIssueComment({ user: { login: "rapiercraft-forgedock[bot]", type: "Bot" }, author_association: "NONE" }), true);
    assert.equal(isTrustedIssueComment({ author: { login: "app/rapiercraft-forgedock" }, authorAssociation: "NONE" }), true);
    assert.equal(isTrustedIssueComment({ author: { login: "owner" }, authorAssociation: "OWNER" }), true);
    assert.equal(isTrustedIssueComment({ author: { login: "someone" }, authorAssociation: "CONTRIBUTOR" }), false);
    assert.equal(isTrustedIssueComment(null), false);
  });
});

describe("due-date and decision follow-ups (#4689)", () => {
  const MERGE = "a".repeat(40);
  const dueItem = (date) => `- [ ] \`R2: the 7-day window shows a health row\` — post-deploy: due:${date} only checkable after the window`;
  const decision = "- [ ] `R3: pick the retention` — decision: owner chooses 30 or 90 days";
  const body = (items) => `## Problem\n\n${items.join("\n")}\n\n<!-- FORGE:DEFERRED_FROM: #40 -->\n`;
  const parentPr = [{ number: 90, title: "fix(x): health row (#40)", body: "", mergeCommit: { oid: MERGE } }];
  const at = (iso) => Date.parse(iso);

  it("parses the due token (latest wins) and decision items; a decision-only body counts as verification-only", () => {
    assert.equal(itemDueMs(body([dueItem("2026-11-03"), dueItem("2026-11-10")])), Date.UTC(2026, 10, 10));
    assert.equal(itemDueMs(body(["- [ ] `R2: x` — post-deploy: no date"])), null);
    assert.ok(postDeployOnly(body([decision]))); assert.ok(hasDecisionItem(body([decision])));
    assert.ok(!hasDecisionItem(body([dueItem("2026-11-03")])));
  });

  it("before the due date the follow-up parks awaiting-due with a due:<date> label, no lane; after it, the labels are removed", async () => {
    const w = world({ issues: { 41: { body: body([dueItem("2026-11-03")]) } }, mergedPrs: parentPr, ancestry: { [MERGE]: 0 } });
    w.io.now = () => at("2026-11-01T00:00:00Z");
    const r = await pf(w, 41, { defaultBranch: "main" });
    assert.equal(r.parked, true); assert.equal(r.kind, "awaiting-due"); assert.equal(r.eligibleAt, "2026-11-03T00:00:00.000Z");
    assert.deepEqual(w.edits, [[41, "--add-label", "awaiting-due,due:2026-11-03"]]);
    assert.equal(w.runner.length, 0);
    assert.match(formatParkedLine([{ issue: 41, prefilter: r }]), /^due date: #41 \(2026-11-03\)/);
    const w2 = world({ issues: { 41: { body: body([dueItem("2026-11-03")]), labels: [{ name: "awaiting-due" }, { name: "due:2026-11-03" }] } }, mergedPrs: parentPr, ancestry: { [MERGE]: 0 } });
    w2.io.now = () => at("2026-11-03T00:00:01Z");
    const r2 = await pf(w2, 41, { defaultBranch: "main", gateOnly: true });
    assert.equal(r2.kind, "awaiting-measurement"); // released from the date; with no check on main it waits on its owner, never a lane
    assert.deepEqual(w2.edits[0], [41, "--remove-label", "awaiting-due,due:2026-11-03"]);
    assert.ok(w2.comments.some(([, b]) => /FORGE:OWNER_ASK/.test(b)));
    assert.equal(w2.runner.length, 0);
  });

  it("a decision item is parked as one typed owner ask (posted once), never a lane, never needs-human", async () => {
    const w = world({ issues: { 42: { body: body([decision]) } }, mergedPrs: parentPr, ancestry: { [MERGE]: 1 } });
    const r = await pf(w, 42, { defaultBranch: "main" });
    assert.equal(r.parked, true); assert.equal(r.kind, "owner-ask"); assert.equal(w.runner.length, 0);
    assert.equal(w.comments.length, 1); assert.match(w.comments[0][1], /FORGE:OWNER_ASK/);
    assert.match(formatParkedLine([{ issue: 42, prefilter: r }]), /^owner ask: #42/);
    assert.deepEqual(w.edits, []);
  });
});

describe("design gate at admission (#6285)", () => {
  const cfg = (gate = "blocking") => ({ system: [], routes: ["web/app/**/page.tsx"], exclude: [], gate, specLabel: "design:approved", neededLabel: "design:needed", viewports: [390, 1440], requireVisual: true });
  const PAGE = "web/app/tools/tls/page.tsx";
  const body = `Add a new page at \`${PAGE}\` listing fingerprints.`;

  it("blocking: a body naming a new page under design.routes with no spec parks design-spec-required, no runner call", async () => {
    const w = world({ issues: { 7: { body } } });
    const r = await pf(w, 7, { designConfig: cfg() });
    assert.equal(r.parked, true); assert.equal(r.kind, "design-spec-required"); assert.deepEqual(r.pages, [PAGE]); assert.equal(r.cost_usd, 0);
    assert.equal(w.runner.length, 0);
  });
  it("a FORGE:DESIGN_SPEC comment (trusted), the spec label, a page already on the base, advisory mode or no design config all go on to the lane", async () => {
    const spec = { author: { login: "rapiercraft-forgedock" }, authorAssociation: "CONTRIBUTOR", body: "<!-- FORGE:DESIGN_SPEC -->\n## Design spec\nhero + grid" };
    for (const [w, extra] of [
      [world({ issues: { 7: { body, comments: [spec] } } }), { designConfig: cfg() }],
      [world({ issues: { 7: { body, labels: [{ name: "design:approved" }] } } }), { designConfig: cfg() }],
      [world({ issues: { 7: { body } }, paths: [PAGE] }), { designConfig: cfg() }],
      [world({ issues: { 7: { body } } }), { designConfig: cfg("advisory") }],
      [world({ issues: { 7: { body } } }), {}],
      [world({ issues: { 7: { body } } }), { designConfig: { ...cfg(), routes: [] } }],
    ]) { const r = await pf(w, 7, extra); assert.notEqual(r.kind, "design-spec-required"); assert.ok(!r.parked); }
  });
  it("a path outside design.routes is not flagged", async () => {
    const w = world({ issues: { 7: { body: "Fix `api/routes/users.ts` crash." } } });
    assert.ok(!(await pf(w, 7, { designConfig: cfg() })).parked);
  });
  it("orchestrate ends the issue needs-human design.spec_required without calling runOne", async () => {
    const w = world({ issues: { 7: { body } } });
    let ran = 0;
    const res = await orchestrate({ issues: [7], parallel: 1, runOne: async () => { ran++; return { terminalReason: "merged", cost_usd: 1 }; }, readBody: async () => body, prefilter: (n, lane) => prefilterIssue({ issue: n, repo: "o/r", lane: lane ?? "staging", cwd: "/repo", io: w.io, designConfig: cfg() }) });
    assert.equal(ran, 0);
    const row = res.find((x) => x.issue === 7);
    assert.ok(row);
    assert.equal(row.outcome, "needs-human"); assert.equal(row.code, "design.spec_required"); assert.equal(row.cost_usd, 0);
  });
});

describe("sandbox pre-filter verdict (#6529)", () => {
  it("maps a closed result to invalid and a design/northstar park to needs-human", () => {
    assert.equal(sandboxVerdict({ closed: true, detail: "fixed by #5" }).outcome, "invalid");
    assert.match(sandboxVerdict({ closed: true, detail: "fixed by #5" }).detail, /^pre-filter: fixed by #5/);
    assert.equal(sandboxVerdict({ parked: true, kind: "design-spec-required", detail: "d" }).codeKey, "DESIGN_SPEC_REQUIRED");
    assert.equal(sandboxVerdict({ parked: true, kind: "northstar-review", detail: "n" }).codeKey, "NORTHSTAR_REVIEW");
  });
  it("defers other parks and lets a normal or missing result through", () => {
    assert.equal(sandboxVerdict({ parked: true, kind: "awaiting-promotion", detail: "x" }).outcome, "deferred");
    assert.equal(sandboxVerdict({ closed: false, candidate: false, detail: "ok" }), null);
    assert.equal(sandboxVerdict(null), null);
  });
});
