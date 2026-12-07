// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { readParityAck } from "../engine-cli.mjs";
import { classifyBaseRed, baseRedPaths, issueOf, attribute, runOnBase, reportBaseRed, reportParityGaps, splitParityGaps, probeBase, bypassesGuard, acquireProbeLock, sweepOrphans, cachedBaseVerdict, recordBaseVerdict, clearBaseVerdicts, BASE_PROBE_TTL_MS } from "./basered.mjs";

const SHA = "13834f1c51".padEnd(40, "0");

describe("base red (#5239)", () => {
  it("classifyBaseRed treats a hostconfig open failure as environment", () => {
    const out = "error: failed to open file `/x/run/hostconfig/uv.toml`: No such file or directory (os error 2)";
    const r = classifyBaseRed({ failed: [{ command: "a" }, { command: "b" }], baseRuns: [{ command: "a", rc: 2, output: out }, { command: "b", rc: 1, output: "AssertionError" }] });
    assert.deepEqual([r.env.length, r.baseRed.length], [1, 1]);
  });
  it("classifyBaseRed: base red only when the base run itself failed", () => {
    const failed = [{ command: "a" }, { command: "b" }, { command: "c" }, { command: "d" }];
    const r = classifyBaseRed({ failed, baseRuns: [{ command: "a", rc: 1 }, { command: "b", rc: 0 }, { command: "c", rc: 124 }] });
    assert.deepEqual(r.baseRed.map((f) => f.command), ["a"]);
    assert.deepEqual(r.laneOwn.map((f) => f.command), ["b", "c", "d"]);
    assert.deepEqual(classifyBaseRed({ failed, baseRuns: [] }).baseRed, [], "no base run: the failure stays the lane's");
  });

  it("baseRedPaths lists the guarded code before the guard's own test file", () => {
    const p = baseRedPaths([{ command: "pytest services/api/tests/test_rate_limit_rejection_sites_guard.py", output: "bare 429 at services/api/app/routers/listing_feeds.py:41" }]);
    assert.deepEqual(p.src, ["services/api/app/routers/listing_feeds.py"]);
    assert.deepEqual(p.tests, ["services/api/tests/test_rate_limit_rejection_sites_guard.py"]);
  });

  it("issueOf prefers a closing keyword, then the issue branch, then the last (#N)", () => {
    assert.equal(issueOf("feat: x (#40001)", "Closes #39805"), 39805);
    assert.equal(issueOf("Merge pull request #39996 from o/feat/issue-39805-lean", ""), 39805);
    assert.equal(issueOf("feat(api): feeds (#39805)", ""), 39805);
    assert.equal(issueOf("chore: nothing", ""), null);
  });

  it("attribute names the newest base commit touching the guarded code, else the tests; null when none", async () => {
    const calls = [];
    const git = async (a) => { calls.push(a); return a.includes("services/api/app/routers/listing_feeds.py") ? `${SHA}\x1ffeat(api): listing feeds (#39805)\x1f` : ""; };
    const failed = [{ command: "pytest t/test_guard.py", output: "bare 429 at services/api/app/routers/listing_feeds.py" }];
    const att = await attribute({ failed, git, base: "origin/staging" });
    assert.equal(att.sha, SHA); assert.equal(att.issue, 39805);
    assert.deepEqual(calls[0].slice(0, 5), ["log", "-1", "--format=%H%x1f%s%x1f%b", "origin/staging", "--"]);
    assert.equal(await attribute({ failed: [{ command: "make guard", output: "" }], git, base: "origin/staging" }), null);
    assert.equal(await attribute({ failed, git: async () => { throw new Error("boom"); }, base: "b" }), null);
  });

  it("runOnBase runs each command in a detached base worktree and removes it", async () => {
    const calls = [], cwds = [];
    const git = async (a) => { calls.push(a.slice(0, 3).join(" ")); return a[0] === "rev-parse" ? `${"d".repeat(40)}\n` : ""; };
    const envs = [];
    const out = await runOnBase({ commands: ["x", "y"], git, mergeBase: "origin/staging", cwd: "/nonexistent", timeoutMs: 1000, env: { A: "1" },
      runCommand: async ({ command, cwd, env }) => { cwds.push(cwd); envs.push(env); return { rc: command === "x" ? 1 : 0, output: `${"z".repeat(5000)}tail-${command}` }; } });
    assert.deepEqual(out.map((o) => [o.command, o.rc]), [["x", 1], ["y", 0]]);
    assert.equal(out[0].output.length, 4096); assert.ok(out[0].output.endsWith("tail-x"), "the tail of the output is kept");
    assert.deepEqual(envs[0], { A: "1", BASE_SHA: "d".repeat(40), LANE_CHECK_BASE: "d".repeat(40) });
    assert.match(calls[0], /^worktree add --detach$|^worktree add --detach /);
    assert.ok(calls.some((c) => c.startsWith("worktree remove --force")));
    assert.equal(cwds[0], cwds[1]);
    assert.deepEqual(await runOnBase({ commands: ["x"], git: async () => { throw new Error("no"); }, runCommand: async () => ({ rc: 0 }), mergeBase: "b", cwd: "/x" }), [], "no base tree: no verdict");
  });

  it("reportBaseRed reopens a closed introducing issue and comments; files a new issue when unattributable", async () => {
    const gh = [];
    const ghc = async (a) => { gh.push(a); return a[1] === "view" ? "CLOSED\n" : a[1] === "create" ? "https://github.com/o/r/issues/77\n" : ""; };
    const n = await reportBaseRed({ ghc, repo: "o/r", base: "staging", att: { sha: SHA, subject: "feat", issue: 39805 }, laneIssue: 5, commands: ["pytest g"] });
    assert.equal(n, 39805);
    assert.deepEqual(gh.map((a) => a[1]), ["view", "reopen", "comment"]);
    assert.match(gh[2].at(-1), /FORGE:BASE_RED[\s\S]*Lane #5 is deferred/);
    gh.length = 0;
    assert.equal(await reportBaseRed({ ghc, repo: "o/r", base: "staging", att: null, laneIssue: 5, commands: ["pytest g"] }), 77);
    assert.ok(gh.some((a) => a[1] === "create"));
    assert.equal(await reportBaseRed({ ghc: async () => { throw new Error("x"); }, repo: "o/r", base: "s", att: null, laneIssue: 5, commands: ["c"] }), null);
  });
});

describe("base red dedupe and env classification (#5945)", () => {
  const SHA12 = "a".repeat(12);
  const fake = (issues) => { const log = []; const ghc = async (a) => { log.push(a); if (a[1] === "list") return JSON.stringify(issues.filter((i) => i.body)); if (a[1] === "create") { issues.push({ number: 90, state: "OPEN", author: { login: "forge-bot", is_bot: true }, createdAt: new Date().toISOString(), body: a[a.indexOf("--body") + 1] }); return "https://github.com/o/r/issues/90\n"; } return ""; }; return { log, ghc }; };
  const args = (ghc, extra = {}) => ({ ghc, repo: "o/r", base: "staging", att: null, baseSha: "a".repeat(40), laneIssue: 5, commands: ["g"], outputs: { g: "boom ENDTAIL" }, ...extra });

  it("two lanes with the same base+sha give one create then a comment; body holds the base output", async () => {
    const { log, ghc } = fake([]);
    assert.equal(await reportBaseRed(args(ghc)), 90);
    assert.equal(await reportBaseRed(args(ghc, { laneIssue: 6 })), 90);
    assert.equal(log.filter((a) => a[1] === "create").length, 1);
    assert.equal(log.filter((a) => a[1] === "comment").length, 1);
    const body = log.find((a) => a[1] === "create")[log.find((a) => a[1] === "create").indexOf("--body") + 1];
    assert.match(body, /boom ENDTAIL/); assert.ok(body.includes(`staging@${SHA12}`));
  });

  it("a closed match closed after the commit is left closed; within 24h it is commented, not duplicated", async () => {
    const key = `<!-- FORGE:BASE_RED_KEY staging@${SHA12} -->`;
    const old = new Date(Date.now() - 3 * 86400000).toISOString(), recent = new Date(Date.now() - 3600000).toISOString();
    let f = fake([{ number: 7, state: "CLOSED", author: { login: "forge-bot", is_bot: true }, createdAt: old, closedAt: old, body: key }]);
    await reportBaseRed(args(f.ghc, { commitDate: new Date(Date.now() - 86400000).toISOString() }));
    assert.ok(!f.log.some((a) => a[1] === "reopen"), "closed before the commit: not reopened");
    assert.ok(f.log.some((a) => a[1] === "create"), "older than a day: a new issue");
    f = fake([{ number: 7, state: "CLOSED", author: { login: "forge-bot", is_bot: true }, createdAt: old, closedAt: recent, body: key }]);
    assert.equal(await reportBaseRed(args(f.ghc, { commitDate: new Date(Date.now() - 86400000).toISOString() })), 7);
    assert.ok(!f.log.some((a) => a[1] === "reopen" || a[1] === "comment" || a[1] === "create"), "#6570: an operator close after the commit is never reopened");
    f = fake([{ number: 8, state: "CLOSED", author: { login: "forge-bot", is_bot: true }, createdAt: recent, closedAt: recent, body: key }]);
    assert.equal(await reportBaseRed(args(f.ghc)), 8, "rate limit: one issue per base+sha per day");
    assert.ok(!f.log.some((a) => a[1] === "create" || a[1] === "reopen"));
  });

  it("classifyBaseRed: env signatures in the base output are env, not base red (and a clean red stays base red)", () => {
    const failed = ["a", "b", "c", "d"].map((command) => ({ command, rc: 1 }));
    const baseRuns = [{ command: "a", rc: 1, output: "ModuleNotFoundError: No module named x" }, { command: "b", rc: 1, output: "gh: fail closed" }, { command: "c", rc: 1, output: "fatal: bad revision 'origin/staging...HEAD'" }, { command: "d", rc: 1, output: "AssertionError: real" }];
    const r = classifyBaseRed({ failed, baseRuns });
    assert.deepEqual(r.env.map((f) => f.command), ["a", "b", "c"]); assert.deepEqual(r.baseRed.map((f) => f.command), ["d"]); assert.deepEqual(r.laneOwn, []);
  });
});

describe("reportTrainBaseRed (#5838)", () => {
  it("files a base-red issue naming the checks, the base tip and the batch, without a lane", async () => {
    const calls = []; const ghc = async (a) => { calls.push(a); return "https://github.com/o/r/issues/77\n"; };
    const { reportTrainBaseRed } = await import("./basered.mjs");
    assert.equal(await reportTrainBaseRed({ ghc, repo: "o/r", base: "staging", baseSha: "c".repeat(40), checks: [{ name: "build", url: "https://ci/1" }], batch: "b1" }), 77);
    const cr = calls.find((a) => a[1] === "create");
    const body = cr[cr.indexOf("--body") + 1];
    assert.match(body, /FORGE:BASE_RED/); assert.match(body, /`build` https:\/\/ci\/1/); assert.match(body, /batch b1/); assert.doesNotMatch(body, /Lane #/);
    assert.match(cr[cr.indexOf("--title") + 1], /staging is red on required check build/);
  });
});

describe("base probe cache (#5992)", () => {
  const SHA2 = "2".repeat(40);
  const mk = (sha, rc = 1) => {
    const calls = { run: 0 };
    const git = async (a) => (a[0] === "rev-parse" ? sha : a[0] === "log" ? `${sha}\x1ffix: x (#7)\x1f` : "");
    const runCommand = async () => { calls.run++; return { rc, output: "tests/guard.test.mjs failed" }; };
    return { calls, git, runCommand, readSha: async () => sha };
  };
  const base = { repo: "o/r", base: "staging", commands: ["guard"], cwd: process.cwd(), timeoutMs: 1000 };

  it("hit within the TTL: one probe run serves every later call and carries the attribution", async () => {
    clearBaseVerdicts();
    const m = mk(SHA);
    const a = await probeBase({ ...base, ...m, now: 1000 });
    const b = await probeBase({ ...base, ...m, now: 1000 + BASE_PROBE_TTL_MS - 1 });
    assert.equal(m.calls.run, 2, "a red probe is confirmed by one more run");
    assert.equal(a.red, true);
    assert.deepEqual(b, a);
    assert.equal(b.att.issue, 7);
  });

  it("miss after the TTL", async () => {
    clearBaseVerdicts();
    const m = mk(SHA);
    await probeBase({ ...base, ...m, now: 1000 });
    await probeBase({ ...base, ...m, now: 1000 + BASE_PROBE_TTL_MS });
    assert.equal(m.calls.run, 4);
  });

  it("miss when the base sha moves; a green base is cached as not red", async () => {
    clearBaseVerdicts();
    const m = mk(SHA);
    await probeBase({ ...base, ...m, now: 1000 });
    const m2 = mk(SHA2, 0);
    const v = await probeBase({ ...base, ...m2, now: 1001 });
    assert.equal(m2.calls.run, 1);
    assert.equal(v.red, false);
    assert.equal(cachedBaseVerdict({ repo: "o/r", base: "staging", sha: SHA, now: 1002 }), null);
  });

  it("a lane's recorded red verdict is reused without a probe run; an env failure is no verdict of red", async () => {
    clearBaseVerdicts();
    recordBaseVerdict({ repo: "o/r", base: "staging", sha: SHA, red: true, commands: ["guard"], now: 5 });
    const m = mk(SHA);
    assert.equal((await probeBase({ ...base, ...m, now: 6 })).red, true);
    assert.equal(m.calls.run, 0);
    clearBaseVerdicts();
    const env = mk(SHA);
    env.runCommand = async () => ({ rc: 1, output: "ModuleNotFoundError: x" });
    assert.equal((await probeBase({ ...base, ...env, now: 7 })).red, false);
  });

  it("probeBase confirms a red with a second run: a flaky first failure is not red, two failures are, outputs kept (#6327)", async () => {
    clearBaseVerdicts();
    const flaky = mk(SHA);
    let n = 0;
    flaky.runCommand = async () => { flaky.calls.run++; return n++ === 0 ? { rc: 1, output: "boom under load" } : { rc: 0, output: "ok" }; };
    const v = await probeBase({ ...base, ...flaky, now: 1 });
    assert.equal(flaky.calls.run, 2);
    assert.equal(v.red, false);
    clearBaseVerdicts();
    const real = mk(SHA);
    const r = await probeBase({ ...base, ...real, now: 2 });
    assert.equal(real.calls.run, 2);
    assert.equal(r.red, true);
    assert.match(r.outputs.guard, /guard\.test/);
  });

  it("probeBase confirm waits while the host is overloaded, then re-runs (#6327)", async () => {
    clearBaseVerdicts();
    const m = mk(SHA);
    let load = 2, slept = 0;
    await probeBase({ ...base, ...m, now: 3, overloaded: () => load-- > 0, sleep: async () => { slept++; } });
    assert.equal(slept, 2);
    assert.equal(m.calls.run, 2);
  });
});

describe("#5992: path-scoped guard bypass", () => {
  const att = { sha: "a".repeat(40), files: ["src/guard.mjs", "tests/dir"] };
  it("bypasses a lane clear of the guarded surface", () => assert.equal(bypassesGuard({ laneFiles: ["docs/a.md"], att }), true));
  it("does not bypass when the lane touches a named file or a file under a named dir", () => {
    assert.equal(bypassesGuard({ laneFiles: ["docs/a.md", "src/guard.mjs"], att }), false);
    assert.equal(bypassesGuard({ laneFiles: ["tests/dir/x.mjs"], att }), false);
  });
  it("does not bypass without a known surface or lane diff, or on a sibling-prefix name", () => {
    assert.equal(bypassesGuard({ laneFiles: ["a"], att: null }), false);
    assert.equal(bypassesGuard({ laneFiles: [], att }), false);
    assert.equal(bypassesGuard({ laneFiles: ["tests/directory.mjs"], att }), true);
  });
});

// #6238: a fake issue tracker whose search ignores hidden markers (as GitHub's does): dedupe must not rely on it.
const tracker = () => {
  const issues = []; const log = [];
  const ghc = async (a) => {
    log.push(a);
    if (a[1] === "list") return JSON.stringify(issues);
    if (a[1] === "create") { issues.push({ number: issues.length + 1, state: "OPEN", closedAt: null, author: { login: "forge-bot", is_bot: true }, createdAt: new Date().toISOString(), body: a[a.indexOf("--body") + 1] }); return `https://github.com/o/r/issues/${issues.length}`; }
    if (a[1] === "reopen") { issues.find((i) => i.number === Number(a[2])).state = "OPEN"; return ""; }
    return "";
  };
  return { issues, log, ghc };
};
describe("#6238 engine-filed issue dedupe", () => {
  it("a parity gap with a punctuated context name is filed once over repeated runs", async () => {
    const t = tracker();
    const gaps = [{ context: "CI / build (linux): e2e", reason: "no lane equivalent" }];
    const first = await reportParityGaps({ ghc: t.ghc, repo: "o/r", release: "main", gaps });
    const second = await reportParityGaps({ ghc: t.ghc, repo: "o/r", release: "main", gaps });
    assert.deepEqual(first, [1]);
    assert.deepEqual(second, []);
    assert.equal(t.issues.length, 1);
  });
  it("a closed parity-gap issue is reopened, not refiled", async () => {
    const t = tracker();
    const gaps = [{ context: "CI", reason: "x" }];
    await reportParityGaps({ ghc: t.ghc, repo: "o/r", release: "main", gaps });
    t.issues[0].state = "CLOSED"; t.issues[0].closedAt = new Date().toISOString();
    assert.deepEqual(await reportParityGaps({ ghc: t.ghc, repo: "o/r", release: "main", gaps }), []);
    assert.equal(t.issues.length, 1);
    assert.equal(t.issues[0].state, "OPEN");
  });
  it("#6481 parity gap acknowledgment: closed not-planned plus config-acknowledged gap, two runs, zero new issues", async () => {
    const t = tracker();
    const gaps = [{ context: "CI", reason: "no job" }, { context: "Shadow-Database Migration Dry Run", reason: "no job" }];
    assert.deepEqual(await reportParityGaps({ ghc: t.ghc, repo: "o/r", release: "main", gaps: [gaps[0]] }), [1]);
    t.issues[0].state = "CLOSED"; t.issues[0].stateReason = "NOT_PLANNED"; t.issues[0].closedAt = new Date().toISOString();
    const split = splitParityGaps({ gaps, accepted: [{ context: "Shadow-Database Migration Dry Run" }] });
    assert.deepEqual(split.remaining.map((g) => g.context), ["CI"]);
    assert.deepEqual(split.acknowledged.map((g) => g.context), ["Shadow-Database Migration Dry Run"]);
    for (let i = 0; i < 2; i++) assert.deepEqual(await reportParityGaps({ ghc: t.ghc, repo: "o/r", release: "main", gaps: split.remaining }), []);
    assert.equal(t.issues.length, 1);
    assert.equal(t.issues[0].state, "CLOSED");
  });
  it("#6481 a changed reason re-arms a closed not-planned gap", async () => {
    const t = tracker();
    await reportParityGaps({ ghc: t.ghc, repo: "o/r", release: "main", gaps: [{ context: "CI", reason: "no job" }] });
    t.issues[0].state = "CLOSED"; t.issues[0].stateReason = "NOT_PLANNED"; t.issues[0].closedAt = new Date().toISOString();
    assert.deepEqual(await reportParityGaps({ ghc: t.ghc, repo: "o/r", release: "main", gaps: [{ context: "CI", reason: "job skipped: heavy" }] }), [2]);
    assert.deepEqual(await reportParityGaps({ ghc: t.ghc, repo: "o/r", release: "main", gaps: [{ context: "CI", reason: "job skipped: heavy" }] }), []);
  });
  it("#6481 the no-local-CI opt-out acknowledges every gap; an unlisted gap stays", () => {
    const gaps = [{ context: "A" }, { context: "B" }];
    assert.deepEqual(splitParityGaps({ gaps, noLocalCi: true }).remaining, []);
    assert.deepEqual(splitParityGaps({ gaps, accepted: ["A"] }).remaining, [{ context: "B" }]);
  });
  const slow = (t) => async (a) => { await new Promise((r) => setTimeout(r, 5)); return t.ghc(a); };
  const lockDir = () => mkdtempSync(join(tmpdir(), "parity-lock-"));
  it("#6569 concurrent reportParityGaps files one issue", async () => {
    const t = tracker(); const ghc = slow(t); const dir = lockDir();
    await reportParityGaps({ ghc: t.ghc, repo: "o/r", release: "main", gaps: [{ context: "CI", reason: "no job" }], lockDir: dir });
    t.issues[0].state = "CLOSED"; t.issues[0].stateReason = "NOT_PLANNED"; t.issues[0].closedAt = new Date().toISOString();
    await Promise.all(Array.from({ length: 10 }, () => reportParityGaps({ ghc, repo: "o/r", release: "main", gaps: [{ context: "CI", reason: "job skipped: heavy" }], lockDir: dir })));
    assert.equal(t.issues.length, 2); // the original plus exactly one re-armed copy
  });
  it("#6569 40 lanes two gaps", async () => {
    const t = tracker(); const ghc = slow(t); const dir = lockDir();
    const gaps = [{ context: "CI", reason: "r" }, { context: "Shadow", reason: "r" }];
    await Promise.all(Array.from({ length: 40 }, () => reportParityGaps({ ghc, repo: "o/r", release: "main", gaps, lockDir: dir })));
    assert.ok(t.issues.length <= 2);
  });
  it("#6569 unverifiable dedupe files nothing", async () => {
    const t = tracker(); const dir = lockDir(); const logs = []; let down = true;
    const ghc = async (a) => { if (down && a[1] === "list") throw new Error("rate limited"); return t.ghc(a); };
    const gaps = [{ context: "CI", reason: "r" }];
    assert.deepEqual(await reportParityGaps({ ghc, repo: "o/r", release: "main", gaps, lockDir: dir, log: (d) => logs.push(d) }), []);
    assert.equal(t.issues.length, 0); assert.equal(logs.length, 1);
    down = false;
    assert.deepEqual(await reportParityGaps({ ghc, repo: "o/r", release: "main", gaps, lockDir: dir }), [1]);
  });
  it("#6569 release_only_checks alias", () => {
    const d = mkdtempSync(join(tmpdir(), "parity-yaml-"));
    writeFileSync(join(d, "forge.yaml"), 'verification:\n  ci_local:\n    release_only_checks: ["CI", "Shadow-Database Migration Dry Run"]\n');
    const ack = readParityAck(d);
    assert.deepEqual(ack.accepted.map((a) => a.context), ["CI", "Shadow-Database Migration Dry Run"]);
    assert.deepEqual(splitParityGaps({ gaps: [{ context: "CI" }, { context: "X" }], ...ack }).remaining, [{ context: "X" }]);
  });
  it("base-red reported repeatedly for one base sha is one issue", async () => {
    const t = tracker();
    const a = { ghc: t.ghc, repo: "o/r", base: "main", att: null, laneIssue: 5, commands: ["npm test"], outputs: {}, baseSha: "abcdef1234567890" };
    const x = await reportBaseRed(a), y = await reportBaseRed(a);
    assert.equal(x, y);
    assert.equal(t.issues.length, 1);
  });
});

describe("base red probe fixes (#6570)", () => {
  const sh = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
  const repo = () => {
    const d = mkdtempSync(join(tmpdir(), "r6570-"));
    sh(d, "init", "-q"); sh(d, "config", "user.email", "t@t"); sh(d, "config", "user.name", "t");
    mkdirSync(join(d, "scripts")); mkdirSync(join(d, "app")); mkdirSync(join(d, "web"));
    writeFileSync(join(d, "app/feasibility_checker.py"), "x=1\n"); writeFileSync(join(d, "web/openapi.json"), "{}\n");
    sh(d, "add", "."); sh(d, "commit", "-qm", "feat: checker (#43363)");
    writeFileSync(join(d, "scripts/lane-checks.sh"), "echo\n"); sh(d, "add", "."); sh(d, "commit", "-qm", "chore: guard script (#43297)");
    return d;
  };
  const gitIn = (d) => async (a) => execFileSync("git", a, { cwd: d, encoding: "utf8" });
  const failed = [{ command: "bash scripts/lane-checks.sh", output: "Would reformat: app/feasibility_checker.py" }];

  it("6570 attribute names the failing file not the wrapper script", async () => {
    const d = repo();
    try {
      const att = await attribute({ failed, git: gitIn(d), base: "HEAD" });
      assert.equal(att.issue, 43363); assert.deepEqual(att.files, ["app/feasibility_checker.py"]);
      assert.deepEqual(baseRedPaths([{ command: "bash scripts/lane-checks.sh", output: "" }]).src, ["scripts/lane-checks.sh"], "no output paths: the command is the fallback");
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  const key = `<!-- FORGE:BASE_RED_KEY staging@${"a".repeat(12)} -->`;
  const op = (comments, state = "CLOSED") => { const log = []; const ghc = async (a) => { log.push(a); if (a[1] === "view") return `${state}\n${comments}`; if (a[1] === "list") return "[]"; if (a[1] === "create") return "https://github.com/o/r/issues/99\n"; return ""; }; return { log, ghc }; };
  const rb = (ghc, att) => reportBaseRed({ ghc, repo: "o/r", base: "staging", att, baseSha: "a".repeat(40), laneIssue: 5, commands: ["g"], outputs: {} });

  it("6570 no reopen after key: a closed issue that already carries the key files the tracking issue instead", async () => {
    const { log, ghc } = op(`x\n${key}\ny`);
    assert.equal(await rb(ghc, { sha: "a".repeat(40), subject: "s", issue: 43138 }), 99);
    assert.ok(!log.some((a) => a[1] === "reopen"));
    assert.ok(!log.some((a) => a[1] === "comment" && a[2] === "43138"));
    assert.equal(log.filter((a) => a[1] === "create").length, 1);
  });

  it("6570 no reopen after key: an open issue is commented once, a first report on a closed one still reopens", async () => {
    let t = op(key, "OPEN");
    assert.equal(await rb(t.ghc, { sha: "a".repeat(40), subject: "s", issue: 7 }), 7);
    assert.ok(!t.log.some((a) => a[1] === "comment" || a[1] === "create"));
    t = op("", "CLOSED");
    await rb(t.ghc, { sha: "a".repeat(40), subject: "s", issue: 7 });
    assert.deepEqual(t.log.map((a) => a[1]), ["view", "reopen", "comment"]);
  });

  it("6570 replay 43138: red probe after an operator close gives no reopen and attributes to the failing file's commit", async () => {
    const d = repo();
    try {
      const att = await attribute({ failed, git: gitIn(d), base: "HEAD" });
      const { log, ghc } = op(`${key.replace("a".repeat(12), att.sha.slice(0, 12))}`);
      const n = await reportBaseRed({ ghc, repo: "o/r", base: "staging", att, baseSha: att.sha, laneIssue: 5, commands: ["bash scripts/lane-checks.sh"], outputs: {} });
      assert.equal(att.issue, 43363); assert.equal(n, 99);
      assert.ok(!log.some((a) => a[1] === "reopen"));
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  it("6570 missing tracked file is no verdict", async () => {
    const d = repo();
    try {
      const run = (output) => runOnBase({ commands: ["gen"], git: gitIn(d), mergeBase: "HEAD", cwd: d, timeoutMs: 1000, runCommand: async () => ({ rc: 1, output }) });
      const [a] = await run("FileNotFoundError: [Errno 2] No such file or directory: '/tmp/basered-x/web/openapi.json'");
      assert.equal(a.rc, 127); assert.equal(classifyBaseRed({ failed: [{ command: "gen" }], baseRuns: [a] }).baseRed.length, 0);
      const [b] = await run("FileNotFoundError: No such file or directory: '/tmp/basered-x/web/untracked.json'");
      assert.equal(b.rc, 1, "an untracked path is a real failure");
      const [c] = await run("AssertionError");
      assert.equal(c.rc, 1);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  it("6570 lock serializes probes per repo and a dead owner's lock is taken over", async () => {
    const key = `k-${process.pid}-${Math.random()}`;
    const release = await acquireProbeLock({ key, sleep: async () => {} });
    let second = false;
    const p = acquireProbeLock({ key, waitMs: 5000, sleep: async () => { if (!second) { second = true; release(); } } });
    const r2 = await p; assert.ok(second, "the second probe waited for the first"); r2();
    const k2 = `${key}-dead`;
    const dead = await acquireProbeLock({ key: k2, sleep: async () => {} });
    const r3 = await acquireProbeLock({ key: k2, alive: () => false, sleep: async () => { throw new Error("must not wait"); } });
    dead(); r3();
    const k3 = `${key}-live`, held = await acquireProbeLock({ key: k3, sleep: async () => {} });
    const r4 = await acquireProbeLock({ key: k3, waitMs: 0, alive: () => true, sleep: async () => {} }); // wait budget spent: proceeds unlocked
    r4(); held();
  });

  it("6570 lock and sweep: dead-owner worktrees are removed with uncommitted work saved; live-owner ones are kept", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "sweep6570-"));
    try {
      const mk = (name, pid) => { mkdirSync(join(tmp, name)); if (pid) writeFileSync(join(tmp, `${name}.owner`), String(pid)); };
      mk("basered-dead", 111); mk("basered-live", 222); mk("basered-fresh", null); mk("other-dir", null);
      mk("basered-old", null); const old = new Date(Date.now() - 2 * 3600_000); utimesSync(join(tmp, "basered-old"), old, old);
      const calls = [];
      const git = async (a) => { calls.push(a.join(" ")); return a.includes("status") ? " M f.py" : a.includes("diff") ? "+new" : ""; };
      const removed = await sweepOrphans({ git, tmp, alive: (p) => p === 222 });
      assert.deepEqual(removed.map((d) => d.split("/").pop()).sort(), ["basered-dead", "basered-old"]);
      assert.ok(existsSync(join(tmp, "basered-live")) && existsSync(join(tmp, "basered-fresh")) && existsSync(join(tmp, "other-dir")));
      assert.ok(!existsSync(join(tmp, "basered-dead")));
      assert.match(readFileSync(join(tmp, "basered-dead.uncommitted.patch"), "utf8"), /M f\.py[\s\S]*\+new/);
      assert.ok(calls.includes("worktree prune"));
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });
});
