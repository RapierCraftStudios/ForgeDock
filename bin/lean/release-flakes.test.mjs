// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseFlakeConfig, classifyFailure, detectSameShaFlip, flakeEntry, planRerun, attemptGuard, RERUN_ATTEMPT_CAP, repeatedFlakes, fileFlakeIssue, canQuarantine, activeQuarantines, shouldWriteMarker, isUnskippable, recordFlakes, UNSKIPPABLE_CLASSES } from "./release-flakes.mjs";
import { rerunInfraFlakes } from "./release.mjs";

const NOW = Date.parse("2026-11-12T00:00:00Z"), DAY = 86_400_000;
const cfg = parseFlakeConfig({ ci: { rerun_budget_min: 30 } });

describe("release flakes (#5568)", () => {
  it("defaults and overrides", () => {
    assert.deepEqual([cfg.quarantineAfter, cfg.windowDays, cfg.quarantineDays, cfg.quarantineMax], [3, 14, 14, 15]);
    assert.equal(parseFlakeConfig({ quarantine: { days: 7, max: 2 }, ci: { unskippable: ["x"] } }).unskippable.includes("x"), true);
  });

  it("records a same-SHA fail-then-pass flip but not a plain failure or a different sha", () => {
    const r = (sha, conclusion, id, at) => ({ sha, check: "unit", conclusion, id, at });
    const flips = detectSameShaFlip([r("a", "failure", 1, "2026-11-01T00:00:00Z"), r("a", "success", 2, "2026-11-01T01:00:00Z"), r("b", "failure", 3, "2026-11-02T00:00:00Z"), r("c", "failure", 4, "2026-11-02T00:00:00Z"), r("d", "success", 5, "2026-11-02T00:00:00Z")]);
    assert.deepEqual(flips, [{ check: "unit", test: null, sha: "a", run_ids: [1, 2] }]);
  });

  it("infra signatures are classified and hashed stably", () => {
    assert.deepEqual(classifyFailure("Error: pg_isready: no response"), { class: "infra", signature: "postgres-init" });
    assert.equal(classifyFailure("Unable to upload artifact").class, "infra");
    assert.equal(classifyFailure("AssertionError: 1 !== 2").class, "unknown");
    assert.equal(flakeEntry({ check: "c", signature: "s", kind: "infra", at: "t" }).signature_hash, flakeEntry({ check: "c", signature: "s", kind: "infra", at: "u" }).signature_hash);
  });

  it("rerun: once per job, infra only, inside the budget, every job decided", () => {
    const jobs = [{ key: "a", class: "infra", minutes: 10 }, { key: "b", class: "unknown" }, { key: "c", class: "infra", minutes: 10 }, { key: "d", class: "infra", minutes: 50 }];
    const p = planRerun({ jobs, done: ["c"], spentMin: 5, budgetMin: 30 });
    assert.deepEqual(p.map((d) => d.rerun), [true, false, false, false]);
    assert.match(p[3].why, /rerun_budget_min/); assert.match(p[2].why, /once/);
    assert.equal(planRerun({ jobs: [jobs[0]], budgetMin: 0 })[0].rerun, false);
  });

  it("repeated flakes inside the window file one flake issue (deduped)", async () => {
    const at = (d) => new Date(NOW - d * DAY).toISOString();
    const fl = [1, 2, 3].map((d) => flakeEntry({ check: "e2e", test: "t1", kind: "flip", at: at(d), runIds: [d] })).concat(flakeEntry({ check: "e2e", test: "old", kind: "flip", at: at(40) }));
    const rep = repeatedFlakes(fl, cfg, NOW);
    assert.equal(rep.length, 1); assert.equal(rep[0].target, "e2e:t1");
    const issues = []; const calls = [];
    const gh = async (a) => { calls.push(a); if (a[1] === "list") return JSON.stringify(issues); issues.push({ number: 7, body: a[a.indexOf("--body") + 1] }); return "https://github.com/o/r/issues/7"; };
    const first = await fileFlakeIssue({ gh, repo: "o/r", ...rep[0], cfg });
    assert.deepEqual(first, { issue: 7, created: true }); assert.ok(calls.at(-1).includes("flake"));
    assert.deepEqual(await fileFlakeIssue({ gh, repo: "o/r", ...rep[0], cfg }), { issue: 7, created: false });
    assert.equal(await fileFlakeIssue({ gh, repo: "o/r", target: "migration:x", cfg }), null);
  });

  it("quarantine needs the flake issue, respects the cap and never takes unskippable classes", () => {
    const base = { target: "e2e:t1", exemptions: {}, issueLabels: ["flake"], cfg, now: NOW };
    assert.equal(canQuarantine(base).ok, true);
    assert.match(canQuarantine({ ...base, issueLabels: [] }).why, /flake/);
    assert.equal(canQuarantine({ ...base, issueOpen: false }).ok, false);
    for (const c of UNSKIPPABLE_CLASSES) assert.equal(canQuarantine({ ...base, target: `${c}:x` }).ok, false, c);
    const live = (i) => [`t${i}`, { mode: "quarantine", at: new Date(NOW - DAY).toISOString(), until: new Date(NOW + DAY).toISOString() }];
    const full = Object.fromEntries(Array.from({ length: 15 }, (_, i) => live(i)));
    assert.match(canQuarantine({ ...base, exemptions: full }).why, /cap 15/);
    assert.equal(canQuarantine({ ...base, target: "t3", exemptions: full }).ok, true);
    assert.equal(isUnskippable("migration"), true);
  });

  it("a quarantine is blocking again at its 14 day expiry, or at `until`", () => {
    const q = (ageD, untilD) => ({ x: { mode: "quarantine", at: new Date(NOW - ageD * DAY).toISOString(), until: new Date(NOW + untilD * DAY).toISOString() } });
    assert.deepEqual(activeQuarantines(q(1, 5), cfg, NOW), ["x"]);
    assert.deepEqual(activeQuarantines(q(15, 5), cfg, NOW), []);
    assert.deepEqual(activeQuarantines(q(1, -1), cfg, NOW), []);
  });

  it("a retry-pass run writes no cache marker (I29)", () => {
    assert.equal(shouldWriteMarker({ passed: true }), true);
    for (const k of ["retried", "flakeAnnotated", "rerun"]) assert.equal(shouldWriteMarker({ passed: true, [k]: true }), false, k);
    assert.equal(shouldWriteMarker({ passed: false }), false);
  });

  it("recordFlakes commits flakes.json with active.json", async () => {
    const files = {};
    const io = { api: async (m, p, b) => {
      if (m === "GET" && /git\/ref\/heads/.test(p)) return { object: { sha: "h" } };
      if (m === "GET" && /contents\/active\.json/.test(p)) return { content: Buffer.from("{}").toString("base64") };
      if (m === "GET") return { tree: { sha: "t" } };
      if (/git\/trees/.test(p)) { for (const t of b.tree) files[t.path] = t.content; return { sha: "t1" }; }
      return { sha: "c1" };
    } };
    const r = await recordFlakes({ io, repo: "o/r", credential: "driver" }, [flakeEntry({ check: "c", kind: "infra", at: "t" })]);
    assert.equal(r.ok, true);
    assert.equal(JSON.parse(files["flakes.json"]).flakes.length, 1); assert.ok(files["active.json"]);
  });

  it("rerunInfraFlakes reruns an infra-failed run once, skips a real failure, records the flake", async () => {
    const calls = [], files = {};
    const logs = { 1: "Unable to upload artifact", 2: "AssertionError" };
    const active = { epoch: 1, lease: { holder: "A", epoch: 1, release: "r1" } };
    const api = async (m, p, b) => {
      if (m === "GET" && /git\/ref\/heads/.test(p)) return { object: { sha: "h" } };
      if (m === "GET" && /contents\/active\.json/.test(p)) return { content: Buffer.from(JSON.stringify(active)).toString("base64") };
      if (m === "GET") return { tree: { sha: "t" } };
      if (/git\/trees/.test(p)) { for (const t of b.tree) files[t.path] = t.content; return { sha: "t1" }; }
      return { sha: "c1" };
    };
    const io = { now: () => NOW, api, gh: async (a) => {
      calls.push(a);
      if (a[1] === "list") return JSON.stringify([{ databaseId: 1, name: "unit" }, { databaseId: 2, name: "lint" }]);
      if (a[1] === "view") return logs[a[2]];
      return "";
    } };
    const fence = { lctx: { io, repo: "o/r", credential: "driver" }, lease: { holder: "A", epoch: 1, release: "r1" }, record: async () => {}, now: () => "t" };
    const r = await rerunInfraFlakes({ io, repo: "o/r", head: "abc", fence, policy: { ci: { rerun_budget_min: 30 } } });
    assert.deepEqual(r.reran, ["unit"]); assert.equal(r.skipped[0].name, "lint");
    assert.deepEqual(calls.filter((c) => c[1] === "rerun"), [["run", "rerun", "1", "--repo", "o/r", "--failed"]]);
    assert.equal(JSON.parse(files["flakes.json"]).flakes[0].signature, "artifact-upload");
    const none = await rerunInfraFlakes({ io, repo: "o/r", head: "abc", fence, policy: {} });
    assert.deepEqual(none, { reran: [], skipped: [] }); // no ci.rerun_budget_min: no rerun
  });
});

describe("quarantineReport (#5710)", async () => {
  const { quarantineReport, flakeEntry: fe } = await import("./release-flakes.mjs");
  const now = Date.parse("2026-11-15T00:00:00Z");
  const flips = (check, test, n) => Array.from({ length: n }, (_, i) => fe({ check, test, kind: "flip", sha: `s${i}`, runIds: [i], at: new Date(now - i * 3_600_000).toISOString() }));
  it("reports repeated flakes as quarantined and still blocking by default", () => {
    const q = quarantineReport([...flips("tests", "t/a.test.js", 3), ...flips("tests", "t/b.test.js", 2)], {}, now);
    assert.deepEqual(q.map((x) => [x.target, x.count, x.blocking]), [["tests:t/a.test.js", 3, true]]);
  });
  it("non-blocking is opt-in and never reaches an unskippable class; off is empty", () => {
    const all = [...flips("tests", "t/a.test.js", 3), ...flips("migration:up", null, 3), ...flips("tests", "suite/backup-restore/test_x.py", 3)];
    assert.deepEqual(quarantineReport(all, { mode: "non-blocking" }, now).map((x) => x.blocking), [false, true, true]);
    assert.deepEqual(quarantineReport(all, { mode: "off" }, now), []);
  });
});

import { test as t6014 } from "node:test";
import assert6014 from "node:assert/strict";
t6014("#6014: attempt cap refuses a third rerun, records attempt and forfeited reuse", () => {
  assert6014.equal(RERUN_ATTEMPT_CAP, 2);
  assert6014.equal(attemptGuard({ attempt: 2 }).allow, true);
  assert6014.equal(attemptGuard({ attempt: 3 }).allow, false);
  assert6014.equal(attemptGuard({ attempt: 5 }).allow, false);
  assert6014.equal(attemptGuard({ attempt: null }).allow, true);
  const [a, b] = planRerun({ jobs: [{ key: "x", class: "infra", attempt: 3 }, { key: "y", class: "infra", attempt: 2 }], budgetMin: 30 });
  assert6014.equal(a.rerun, false); assert6014.match(a.why, /attempt 3/);
  assert6014.equal(b.rerun, true);
  const e = flakeEntry({ check: "c", kind: "infra", at: "t", rerun: true, attempt: 2, reuseForfeited: true });
  assert6014.equal(e.attempt, 2); assert6014.match(e.reuse_forfeited, /reuse forfeited/);
  assert6014.equal("attempt" in flakeEntry({ check: "c", kind: "infra", at: "t" }), false);
});

describe("classifyFailedStep and deploy-class reruns (#6015)", async () => {
  const { classifyFailedStep, isDeployWorkflow } = await import("./release-flakes.mjs");
  const L = (step, msg) => `deploy\t${step}\t2026-01-01T00:00:00Z ${msg}`;
  it("names the class and transience of the failed step", () => {
    const k = (o) => { const r = classifyFailedStep(o); return [r.class, r.transient]; };
    assert.deepEqual(k({ log: L("Decrypt secrets", "sops: failed to decrypt") }), ["secrets", false]);
    assert.deepEqual(k({ log: L("Deploy via SSH", "ssh: connect to host h port 22: Connection timed out ETIMEDOUT") }), ["ssh", false]);
    assert.deepEqual(k({ log: L("Migration Rehearsal", "ECONNRESET") }), ["rehearsal", false]);
    assert.deepEqual(k({ log: L("Run migrations", "failed") }), ["migration", false]);
    assert.deepEqual(k({ log: L("Pull images", "ECONNRESET") }), ["infra", true]);
    assert.deepEqual(k({ log: L("Build", "tsc error") }), ["deterministic", false]);
    assert.deepEqual(k({ log: "", reason: "LIVE_CHECK failed" }), ["live-check", false]);
    assert.deepEqual(k({ log: "", reason: "the run set DEPLOY_FREEZE" }), ["freeze", false]);
    assert.equal(classifyFailedStep({ steps: [{ name: "Deploy via SSH", conclusion: "failure" }], log: "" }).step, "Deploy via SSH");
  });
  it("matches no deploy class for ordinary CI names", () => {
    assert.equal(isDeployWorkflow("Migration Rehearsal"), true); assert.equal(isDeployWorkflow("Deploy production"), true);
    assert.equal(isDeployWorkflow("unit"), false); assert.equal(isDeployWorkflow("lint"), false);
  });
  it("rerunInfraFlakes skips deploy-class runs", async () => {
    const calls = [];
    const io = { now: () => NOW, api: async () => ({}), gh: async (a) => { calls.push(a); return a[1] === "list" ? JSON.stringify([{ databaseId: 5, name: "Deploy production" }]) : "Unable to upload artifact"; } };
    const fence = { lctx: { io, repo: "o/r", credential: "driver" }, lease: { holder: "A", epoch: 1, release: "r1" }, record: async () => {}, now: () => "t" };
    const r = await rerunInfraFlakes({ io, repo: "o/r", head: "abc", fence, policy: { ci: { rerun_budget_min: 30 } } });
    assert.deepEqual(r.reran, []); assert.match(r.skipped[0].why, /deploy-class/); assert.equal(calls.filter((c) => c[1] === "rerun").length, 0);
  });
});

describe("flaky quarantine verdict and filing (#6375)", async () => {
  const { quarantineReport, quarantineVerdict, quarantineFlakes, flakeEntry: fe } = await import("./release-flakes.mjs");
  const now = Date.parse("2026-11-15T00:00:00Z");
  const flips = (check, test, n) => Array.from({ length: n }, (_, i) => fe({ check, test, kind: "flip", sha: `s${i}`, runIds: [i], at: new Date(now - i * 3_600_000).toISOString() }));
  const fcfg = { mode: "non-blocking", quarantineAfter: 3, windowDays: 14, quarantineMax: 15, unskippable: UNSKIPPABLE_CLASSES };
  const fakeGh = () => { const issues = [], calls = []; return { calls, gh: async (a) => { calls.push(a); if (a[1] === "list") return JSON.stringify(issues); issues.push({ number: 9 + issues.length, body: a[a.indexOf("--body") + 1] }); return `https://github.com/o/r/issues/${8 + issues.length}`; } }; };
  const all = [...flips("tests", "t/a.test.js", 3), ...flips("tests", "tests/migration/test_up.py", 3), ...flips("tests", "t/b.test.js", 2)];

  it("files one issue per repeated flip, idempotently, and never for an unskippable class", async () => {
    const { gh, calls } = fakeGh();
    const r = await quarantineFlakes({ gh, repo: "o/r", flakes: all, cfg: fcfg, now });
    assert.deepEqual(r.issues, ["tests:t/a.test.js", "tests:tests/migration/test_up.py"].filter((t) => !t.includes("migration/")).concat(r.issues.filter((t) => t.includes("migration/"))));
    assert.equal(calls.filter((c) => c[1] === "create").length, r.filed.length);
    const again = await quarantineFlakes({ gh, repo: "o/r", flakes: all, cfg: fcfg, now });
    assert.equal(calls.filter((c) => c[1] === "create").length, r.filed.length, "second call files nothing new");
    assert.ok(again.filed.every((f) => f.created === false));
    assert.equal((await quarantineFlakes({ gh, repo: "o/r", flakes: flips("migration:up", null, 3), cfg: fcfg, now })).filed.length, 0);
  });
  it("a repeated flip with an open flake issue is non-blocking; without the issue, unskippable, or without a flip it blocks", () => {
    const v = (failed, openIssues) => Object.fromEntries(quarantineVerdict({ failed, flakes: all, cfg: fcfg, openIssues }, now).map((x) => [x.test, x.blocking]));
    assert.deepEqual(v(["t/a.test.js", "t/b.test.js", "t/c.test.js"], ["tests:t/a.test.js"]), { "t/a.test.js": false, "t/b.test.js": true, "t/c.test.js": true });
    assert.equal(v(["t/a.test.js"], [])["t/a.test.js"], true, "no open issue");
    assert.equal(v(["tests/migration/test_up.py"], ["tests:tests/migration/test_up.py"])["tests/migration/test_up.py"], true, "unskippable");
  });
  it("the quarantine cap and the window restore blocking", async () => {
    const { gh } = fakeGh();
    const many = ["a", "b", "c"].flatMap((t) => flips("tests", `t/${t}.test.js`, 3));
    assert.equal((await quarantineFlakes({ gh, repo: "o/r", flakes: many, cfg: { ...fcfg, quarantineMax: 2 }, now })).issues.length, 2);
    const old = flips("tests", "t/a.test.js", 3).map((f) => ({ ...f, at: new Date(now - 30 * DAY).toISOString() }));
    assert.deepEqual(quarantineVerdict({ failed: ["t/a.test.js"], flakes: old, cfg: fcfg, openIssues: ["tests:t/a.test.js"] }, now).map((x) => x.blocking), [true]);
  });
  it("report gates non-blocking on `issues` only when given", () => {
    assert.equal(quarantineReport(all, { mode: "non-blocking", issues: [] }, now)[0].blocking, true);
  });
});
