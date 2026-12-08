// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { e2eCheckFor, mergeCheckEntries, parseChecks, itemCheckIds, measureFollowup, monitorRecord, CHECK_ID_RE, tickItems, runNamedChecks } from "./postdeploy-check.mjs";
import { postDeployOnly } from "./prefilter.mjs";
import { validateContract, applyAmendments, precheck, followupItems } from "./conformance.mjs";
import { PROBE_MARKER } from "./probe.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpDir } from "../tests/_tmp.mjs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const item = (id, why) => `- [ ] \`${id}: some quote here\` — post-deploy: ${why}`;
const body = (items) => `## Acceptance Criteria\n\n${items.join("\n")}\n\n<!-- FORGE:DEFERRED_FROM: #40 -->\n`;
const CHECKS = JSON.stringify({ smoke: { run: "echo ok", timeout: 5 }, bad: "echo nope", "bad id!": "x", rx: { run: "echo up", pass: "/up/" }, norun: {} });

function world({ file = CHECKS, spawn } = {}) {
  const w = { gh: [], git: [], spawned: [] };
  w.io = {
    gh: async (a) => { w.gh.push(a); return ""; },
    git: async (a) => { w.git.push(a); if (a[0] === "show") { if (file == null) throw new Error("missing"); return file; } return "deadbeef\n"; },
  };
  w.spawn = async (o) => { w.spawned.push(o.run); return spawn ? spawn(o) : { code: o.run === "echo nope" ? 1 : 0, stdout: o.run === "echo nope" ? "boom" : "ok", stderr: "" }; };
  return w;
}
const run = (w, bodyText, extra = {}) => measureFollowup({ iss: { number: 41, body: bodyText, comments: [] }, repo: "o/r", parent: 40, def: "main", shas: ["abc"], cwd: "/repo", io: w.io, config: { env: [], timeoutS: 5 }, env: {}, spawn: w.spawn, ...extra });

describe("post-deploy named checks (#4626)", () => {
  it("parses the checks file; malformed entries are dropped", () => {
    const c = parseChecks(CHECKS);
    assert.deepEqual(Object.keys(c).sort(), ["bad", "rx", "smoke"]);
    assert.equal(c.smoke.timeoutS, 5); assert.equal(c.rx.pass.kind, "regex");
    assert.deepEqual(parseChecks("not json"), {});
    assert.ok(CHECK_ID_RE.test("login-smoke") && !CHECK_ID_RE.test("Bad Id"));
  });

  it("postDeployOnly still matches items with and without a [check:id] token", () => {
    assert.ok(postDeployOnly(body([item("R1", "[check:smoke] soak"), item("R2", "only in prod")])));
  });
  it("extracts [check:id] per item; an item without one yields null", () => {
    assert.deepEqual(itemCheckIds(body([item("R1", "[check:smoke] soak"), item("R2", "only in prod")])), ["smoke", null]);
  });

  it("pass: runs the default-branch command, records FORGE:PROBE, closes the follow-up, no reopen", async () => {
    const w = world();
    const r = await run(w, body([item("R1", "[check:smoke] x")]));
    assert.equal(r.state, "pass");
    assert.deepEqual(w.spawned, ["echo ok"]);
    assert.ok(w.git.some((a) => a.join(" ") === "show origin/main:.forge/post-deploy-checks.json"));
    const cm = w.gh.find((a) => a[1] === "comment");
    assert.match(cm[cm.indexOf("--body") + 1], new RegExp(PROBE_MARKER));
    assert.ok(w.gh.some((a) => a[1] === "close" && a[2] === "41"));
    assert.ok(!w.gh.some((a) => a[1] === "reopen"));
  });

  it("fail: reopens the parent with the output and does not close", async () => {
    const w = world();
    const r = await run(w, body([item("R1", "[check:bad] x")]));
    assert.equal(r.state, "fail");
    assert.ok(w.gh.some((a) => a[1] === "reopen" && a[2] === "40"));
    assert.ok(w.gh.some((a) => a[1] === "comment" && a[2] === "40" && a[a.indexOf("--body") + 1].includes("boom")));
    assert.ok(!w.gh.some((a) => a[1] === "close"));
  });

  it("no runnable check: awaiting-measurement, nothing runs, no model call", async () => {
    for (const [file, b] of [[CHECKS, body([item("R1", "[check:ghost] x")])], [null, body([item("R1", "[check:smoke] x")])], [CHECKS, body([item("R1", "x"), item("R2", "[check:smoke] y")])]]) {
      const w = world({ file });
      assert.equal((await run(w, b)).state, "awaiting-measurement");
      assert.deepEqual(w.spawned, []); assert.ok(w.gh.every((a) => a[1] === "comment" && /FORGE:OWNER_ASK/.test(a[a.indexOf("--body") + 1])), "only the typed owner ask (#4689)");
    }
  });

  it("a command declared in the issue body never runs", async () => {
    const w = world();
    const b = body([item("R1", "[check:ghost] x")]) + "\n```forge-probe\nrun: rm -rf /\n```\n";
    assert.equal((await run(w, b)).state, "awaiting-measurement");
    assert.deepEqual(w.spawned, []);
  });

  it("migration: the six open follow-up shapes (no check id) all park awaiting-measurement", async () => {
    for (const n of [4415, 4421, 4438, 4488, 4495, 4498]) {
      const w = world();
      const r = await run(w, body([item(`R${n % 7}`, "only checkable after the next deploy")]));
      assert.equal(r.state, "awaiting-measurement", `#${n}`);
      assert.deepEqual(w.spawned, []);
    }
  });

  it("a recorded fail for the same fix is not re-run", async () => {
    const w = world();
    const c = { body: `<!-- ${PROBE_MARKER} -->\n${JSON.stringify({ fix: "abc", result: "fail" })}` };
    const r = await run(w, body([item("R1", "[check:smoke] x")]), { iss: { number: 41, body: body([item("R1", "[check:smoke] x")]), comments: [c] }, isTrusted: () => true });
    assert.equal(r.state, "recorded-fail"); assert.deepEqual(w.spawned, []);
  });

  it("contract: post-deploy needs a check id; amendment too; followup item names it", () => {
    const Q = "The deploy-time health row must exist after promotion.";
    const c = { requirements: [{ id: "R1", quote: Q, disposition: "post-deploy", why: "w" }], deliverables: [], preserve: [], validate: [{ id: "V1", command: "true" }] };
    assert.ok(validateContract(c, Q).problems.some((p) => /needs a check id/.test(p)));
    assert.ok(!validateContract({ ...c, requirements: [{ ...c.requirements[0], check: "smoke" }] }, Q).problems.some((p) => /check id/.test(p)));
    const frozen = { ...c, requirements: [{ id: "R1", quote: Q, disposition: "deliver" }] };
    const deferred = applyAmendments(frozen, [{ kind: "post-deploy", requirement: "R1", why: "w" }], Q); // #5020: no check id defers to the orchestrator
    assert.deepEqual(deferred.problems, []);
    assert.equal(deferred.contract.requirements[0].disposition, "defer");
    const ok = applyAmendments(frozen, [{ kind: "post-deploy", requirement: "R1", why: "w", check: "smoke" }], Q);
    assert.equal(ok.contract.requirements[0].check, "smoke");
    assert.match(followupItems([{ ...c.requirements[0], check: "smoke" }])[0].why, /^post-deploy: \[check:smoke\] w/);
  });
});

describe("windowed post-deploy checks (#4627)", () => {
  const WIN = JSON.stringify({ soak: { run: "echo ok", for: "7d", every: "6h" }, soakd: { run: "echo ok", for: "2d" }, noFor: { run: "echo ok", every: "6h" }, badFor: { run: "echo ok", for: "soon" }, zero: { run: "echo ok", for: "0" }, plain: "echo ok" });
  const NOW = Date.parse("2026-10-26T00:00:00Z");
  it("parses for/every; every defaults to 6h; every without for or a bad duration drops the entry", () => {
    const c = parseChecks(WIN);
    assert.deepEqual(Object.keys(c).sort(), ["plain", "soak", "soakd"]);
    assert.equal(c.soak.forMs, 7 * 86400e3); assert.equal(c.soak.everyMs, 6 * 3600e3);
    assert.equal(c.soakd.everyMs, 6 * 3600e3);
    assert.equal(c.plain.forMs, undefined);
  });
  it("first pass records the release and window, labels, and keeps the follow-up open", async () => {
    const w = world({ file: WIN });
    const r = await run(w, body([item("R1", "[check:soak] x")]), { now: () => NOW });
    assert.equal(r.state, "monitoring");
    assert.ok(!w.gh.some((a) => a[1] === "close") && !w.gh.some((a) => a[1] === "reopen"));
    assert.ok(w.gh.some((a) => a[1] === "edit" && a.includes("post-deploy-monitoring")));
    const cm = w.gh.find((a) => a[1] === "comment");
    const rec = monitorRecord(cm[cm.indexOf("--body") + 1]);
    assert.equal(rec.result, "pass"); assert.equal(rec.until, NOW + 7 * 86400e3); assert.equal(rec.everyMs, 6 * 3600e3); assert.equal(rec.defaultSha, "deadbeef");
  });
  it("a recorded windowed pass is not re-measured by the pre-filter path", async () => {
    const w = world({ file: WIN });
    const rec = { body: `<!-- ${PROBE_MARKER} -->\n${JSON.stringify({ fix: "abc", result: "pass", at: new Date(NOW).toISOString(), window_until: new Date(NOW + 1e9).toISOString() })}` };
    const b = body([item("R1", "[check:soak] x")]);
    const r = await run(w, b, { iss: { number: 41, body: b, comments: [rec] }, isTrusted: () => true });
    assert.equal(r.state, "monitoring"); assert.deepEqual(w.spawned, []);
  });
  it("a non-windowed check still closes on pass (part 1 unchanged)", async () => {
    const w = world({ file: WIN });
    assert.equal((await run(w, body([item("R1", "[check:plain] x")]))).state, "pass");
    assert.ok(w.gh.some((a) => a[1] === "close"));
  });
  it("a first-run fail of a windowed check reopens the parent as before", async () => {
    const w = world({ file: JSON.stringify({ soak: { run: "echo nope", for: "7d" } }), spawn: () => ({ code: 1, stdout: "boom", stderr: "" }) });
    assert.equal((await run(w, body([item("R1", "[check:soak] x")]))).state, "fail");
    assert.ok(w.gh.some((a) => a[1] === "reopen" && a[2] === "40"));
  });
  it("a failed parent reopen posts no fail record, so the next pass re-runs and retries", async () => {
    const w = world();
    const gh = w.io.gh;
    let failReopen = true;
    w.io.gh = async (a) => { if (a[1] === "reopen" && failReopen) { w.gh.push(a); throw new Error("api down"); } return gh(a); };
    const b = body([item("R1", "[check:bad] x")]);
    const r = await run(w, b);
    assert.equal(r.state, "fail"); assert.match(r.detail, /reopen of #40 failed/);
    assert.ok(!w.gh.some((a) => a[1] === "comment"));
    failReopen = false;
    const r2 = await run(w, b);
    assert.ok(w.gh.filter((a) => a[1] === "reopen").length === 2 && /#40 reopened/.test(r2.detail));
    const order = w.gh.map((a) => a[1] === "comment" ? `c${a[2]}` : a[1]);
    assert.ok(order.indexOf("reopen", 1) < order.indexOf("c41"));
  });
  it("a recorded windowed pass retries the monitoring label", async () => {
    const w = world({ file: WIN });
    const rec = { body: `<!-- ${PROBE_MARKER} -->\n${JSON.stringify({ fix: "abc", result: "pass", at: new Date(NOW).toISOString(), window_until: new Date(NOW + 1e9).toISOString() })}` };
    const b = body([item("R1", "[check:soak] x")]);
    await run(w, b, { iss: { number: 41, body: b, comments: [rec] }, isTrusted: () => true });
    assert.ok(w.gh.some((a) => a[1] === "edit" && a.includes("post-deploy-monitoring")));
  });
});


describe("verification outcome (#4689)", () => {
  it("a pass ticks the post-deploy items with the evidence in the PROBE record, and writes no code", async () => {
    const w = world();
    const r = await run(w, body([item("R1", "[check:smoke] x")]));
    assert.equal(r.state, "pass");
    const edit = w.gh.find((a) => a[0] === "issue" && a[1] === "edit");
    const text = edit[edit.indexOf("--body") + 1];
    assert.match(text, /- \[x\] `R1: some quote here`/);
    assert.equal(tickItems("- [ ] `R9: other` — defer: code"), "- [ ] `R9: other` — defer: code");
    const probe = w.gh.find((a) => a[1] === "comment" && /FORGE:PROBE/.test(a[a.indexOf("--body") + 1]));
    assert.match(probe[probe.indexOf("--body") + 1], /"id":"smoke","result":"pass"/);
    assert.ok(w.git.every((a) => ["show", "rev-parse"].includes(a[0])), "no git write: " + JSON.stringify(w.git));
    assert.equal(tickItems("no items"), "no items");
  });

  it("a fail files one engineering issue per failing check and ticks nothing", async () => {
    const w = world({ file: JSON.stringify({ bad: "echo nope", worse: "echo nope", smoke: "echo ok" }) });
    const r = await run(w, body([item("R1", "[check:bad] x"), item("R2", "[check:worse] x"), item("R3", "[check:smoke] x")]));
    assert.equal(r.state, "fail");
    const created = w.gh.filter((a) => a[0] === "issue" && a[1] === "create");
    assert.equal(created.length, 2);
    assert.ok(created.every((a) => a.includes("followup:engineering")));
    assert.ok(created[0][created[0].indexOf("--title") + 1].includes("bad"));
    assert.ok(!w.gh.some((a) => a[1] === "edit" && a.includes("--body")));
  });

  it("an item with no runnable check posts one typed owner ask, once", async () => {
    const w = world({ file: null });
    assert.equal((await run(w, body([item("R1", "[check:smoke] x")]))).state, "awaiting-measurement");
    const asks = w.gh.filter((a) => a[1] === "comment" && /FORGE:OWNER_ASK/.test(a[a.indexOf("--body") + 1]));
    assert.equal(asks.length, 1);
    const seen = { number: 41, body: body([item("R1", "[check:smoke] x")]), comments: [{ body: "<!-- FORGE:OWNER_ASK -->\nask", author: { login: "rapiercraft-forgedock" }, authorAssociation: "CONTRIBUTOR" }] };
    const w2 = world({ file: null });
    await run(w2, seen.body, { iss: seen, isTrusted: () => true });
    assert.equal(w2.gh.filter((a) => a[1] === "comment").length, 0);
  });
});

describe("post-deploy rollup is verified per item (#4755)", () => {
  const rollup = (items) => `## Acceptance Criteria\n\n### #40\n<!-- FORGE:DEFERRED_FROM: #40 -->\n${items.join("\n")}\n\n<!-- FORGE:POSTDEPLOY_ROLLUP: default -->\n`;
  const files = JSON.stringify({ bad: "echo nope", smoke: "echo ok", other: "echo ok" });
  it("ticks the passing item, files one issue for the failure, one owner ask for the check-less item, stays open", async () => {
    const w = world({ file: files });
    const r = await run(w, rollup([item("R1", "[check:smoke] x"), item("R2", "[check:bad] x"), item("R3", "[check:gone] x")]));
    assert.equal(r.state, "awaiting-measurement");
    const edit = w.gh.find((a) => a[1] === "edit" && a.includes("--body"));
    const text = edit[edit.indexOf("--body") + 1];
    assert.match(text, /- \[x\] `R1:/);
    assert.match(text, /- \[ \] `R2:/);
    assert.match(text, /- \[ \] `R3:/);
    assert.equal(w.gh.filter((a) => a[1] === "create").length, 1);
    assert.equal(w.gh.filter((a) => a[1] === "comment" && /FORGE:OWNER_ASK/.test(a[a.indexOf("--body") + 1])).length, 1);
    assert.ok(!w.gh.some((a) => a[1] === "close" || a[1] === "reopen"));
    const probe = w.gh.find((a) => a[1] === "comment" && /FORGE:PROBE/.test(a[a.indexOf("--body") + 1]));
    assert.match(probe[probe.indexOf("--body") + 1], /"id":"smoke","result":"pass"/);
  });
  it("a failing check does not block the passing items, and is not re-run for the same fix", async () => {
    const w = world({ file: files });
    const b = rollup([item("R1", "[check:smoke] x"), item("R2", "[check:bad] x")]);
    assert.equal((await run(w, b)).state, "fail");
    const probe = w.gh.find((a) => a[1] === "comment" && /FORGE:PROBE/.test(a[a.indexOf("--body") + 1]));
    const ticked = w.gh.find((a) => a[1] === "edit")[w.gh.find((a) => a[1] === "edit").indexOf("--body") + 1];
    const w2 = world({ file: files });
    const r = await run(w2, ticked, { iss: { number: 41, body: ticked, comments: [{ body: probe[probe.indexOf("--body") + 1] }] }, isTrusted: () => true });
    assert.equal(r.state, "recorded-fail");
    assert.deepEqual(w2.spawned, []);
    assert.equal(w2.gh.filter((a) => a[1] === "create").length, 0);
  });
  it("closes only when every item is ticked", async () => {
    const w = world({ file: files });
    assert.equal((await run(w, rollup([item("R1", "[check:smoke] x"), item("R2", "[check:other] x")]))).state, "pass");
    assert.ok(w.gh.some((a) => a[1] === "close"));
    assert.ok(!w.gh.some((a) => a[1] === "create"));
  });
  it("tickItems with an id set ticks only those items", () => {
    const b = [item("R1", "[check:a] x"), item("R2", "[check:b] x")].join("\n");
    assert.equal(tickItems(b, new Set(["b"])), `${item("R1", "[check:a] x")}\n${item("R2", "[check:b] x")}`.replace("- [ ] `R2", "- [x] `R2"));
  });
});

describe("rollout-blocked rows raise one owner ask per flag (#4769)", () => {
  const rollup = (items) => `## Acceptance Criteria\n\n### #40\n<!-- FORGE:DEFERRED_FROM: #40 -->\n${items.join("\n")}\n\n<!-- FORGE:POSTDEPLOY_ROLLUP: default -->\n`;
  const checks = JSON.stringify({ a: "echo a", b: "echo b", ok: "echo ok" });
  const blockedOut = (evidence) => ({ code: 1, stdout: `BLOCKED: clearance_exit_routing = off in the rollout controller; owner must promote\n${evidence}`, stderr: "" });
  const b = rollup([item("R1", "[check:a] x"), item("R2", "[check:b] y"), item("R3", "[check:ok] z")]);
  const spawn = (evidence) => (o) => (o.run === "echo ok" ? { code: 0, stdout: "ok", stderr: "" } : blockedOut(evidence));
  const asks = (w) => w.gh.filter((a) => a[1] === "comment").map((a) => a[a.indexOf("--body") + 1]).filter((t) => /FORGE:ROLLOUT_ASK/.test(t));

  it("two blocked items on one flag give one ask, no failure issue and no PROBE fail", async () => {
    const w = world({ file: checks, spawn: spawn("hits=0") });
    const r = await run(w, b);
    assert.equal(r.state, "awaiting-measurement"); assert.deepEqual(r.blocked, ["clearance_exit_routing"]);
    assert.equal(asks(w).length, 1);
    assert.ok(!w.gh.some((a) => a[1] === "create"), "no failing-check issue");
    assert.ok(!w.gh.some((a) => a[1] === "comment" && /Post-deploy check: fail/.test(a[a.indexOf("--body") + 1])));
  });

  it("the next release with the same evidence raises nothing; changed evidence raises it again", async () => {
    const w1 = world({ file: checks, spawn: spawn("hits=0") });
    await run(w1, b);
    const posted = { body: asks(w1)[0] };
    const w2 = world({ file: checks, spawn: spawn("hits=0") });
    await run(w2, b, { iss: { number: 41, body: b, comments: [posted] }, isTrusted: () => true });
    assert.equal(asks(w2).length, 0, "same evidence: no new ask");
    const w3 = world({ file: checks, spawn: spawn("hits=7") });
    await run(w3, b, { iss: { number: 41, body: b, comments: [posted] }, isTrusted: () => true });
    assert.equal(asks(w3).length, 1, "changed evidence: re-raised");
  });

  it("the ask carries mode, percent, days since change, exposure and the decision options (#6653)", async () => {
    const since = new Date(Date.now() - 20 * 864e5).toISOString();
    const w = world({ file: checks, spawn: spawn(`ROLLOUT_STATE: ${JSON.stringify({ mode: "percent", percent: 5, since, exposure: 0.04 })}`) });
    await run(w, b);
    const t = asks(w)[0];
    assert.match(t, /mode: percent/); assert.match(t, /percent: 5/); assert.match(t, /days since last change: 20/); assert.match(t, /exposure: 0.04/);
    assert.match(t, /promote it/); assert.match(t, /keep-off/); assert.match(t, /extend the hold/);
  });

  it("missing state shows unknown; a malformed or unrecognised state fails closed to unknown, still reported (#6653)", async () => {
    const w = world({ file: checks, spawn: spawn("hits=0") });
    await run(w, b);
    assert.match(asks(w)[0], /days since last change: unknown/); assert.match(asks(w)[0], /exposure: unknown/);
    const w2 = world({ file: checks, spawn: spawn("ROLLOUT_STATE: {nope") });
    await run(w2, b);
    assert.match(asks(w2)[0], /mode: unknown/);
    const w3 = world({ file: checks, spawn: spawn('ROLLOUT_STATE: {"mode":"weird"}') });
    await run(w3, b);
    assert.match(asks(w3)[0], /mode: unknown/);
  });

  it("a plain failing check is still a failure", async () => {
    const w = world({ file: checks, spawn: () => ({ code: 1, stdout: "boom", stderr: "" }) });
    const r = await run(w, rollup([item("R1", "[check:a] x")]));
    assert.equal(r.state, "fail"); assert.equal(asks(w).length, 0);
  });
});

describe("R2-remote-hotspot-config check command (#5198)", () => {
  const cmd = JSON.parse(readFileSync(new URL("../../.forge/post-deploy-checks.json", import.meta.url), "utf8"))["R2-remote-hotspot-config"].run;
  // Stub gh: applies the --jq filter's two selects to the comments in comments.json and prints the per-page count.
  const runCheck = (comments) => {
    const dir = tmpDir("r2chk-");
    writeFileSync(join(dir, "comments.json"), JSON.stringify(comments));
    writeFileSync(join(dir, "gh"), `#!/usr/bin/env node
const fs = require("fs"); const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(dir, "argv.log"))}, a.join(" ") + "\\n");
if (a[0] !== "api") process.exit(2);
const jq = a[a.indexOf("--jq") + 1];
const start = (jq.match(/startswith\\("([^"]*)"\\)/) || [])[1];
const has = (jq.match(/contains\\("([^"]*)"\\)/) || [])[1];
const cs = JSON.parse(fs.readFileSync(${JSON.stringify(join(dir, "comments.json"))}, "utf8"));
console.log(cs.filter((c) => c.body.startsWith(start) && c.body.includes(has)).length);
`, { mode: 0o755 });
    const r = spawnSync("bash", ["-c", cmd], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, encoding: "utf8" });
    return { code: r.status, argv: readFileSync(join(dir, "argv.log"), "utf8") };
  };
  const traj = (anoms) => ({ id: 1, body: `<!-- FORGE:TRAJECTORY -->\n## Pipeline Trajectory\n\n**Anomalies**\n${anoms}\n` });

  it("is repo-scoped (comments API, no gh search)", () => {
    assert.doesNotMatch(cmd, /gh search/);
    const r = runCheck([]);
    assert.match(r.argv, /^api repos\/\{owner\}\/\{repo\}\/issues\/comments\?since=\d{4}-\d\d-\d\dT/);
  });
  it("passes with no comments", () => assert.equal(runCheck([]).code, 0));
  it("fails on a trajectory comment carrying the anomaly bullet", () => {
    assert.equal(runCheck([traj("- hotspot_config_missing: no forge.yaml readable")]).code, 1);
  });
  it("ignores prose that quotes the token", () => {
    assert.equal(runCheck([{ id: 2, body: "Release notes: the `hotspot_config_missing` anomaly is recorded" }, traj("- none")]).code, 0);
  });
});

describe("generated e2e checks (#5468)", () => {
  it("a concrete URL is probed, a templated one probes its origin, no URL generates nothing; entries parse and merge", () => {
    const a = e2eCheckFor("R4", "https://x.example.io/health returns 200 [type:e2e]");
    assert.match(a.entry.run, /'https:\/\/x\.example\.io\/health'/);
    assert.match(e2eCheckFor("R4", "https://x.example.io/{slug}/a.md is 200").entry.run, /'https:\/\/x\.example\.io\/'/);
    assert.equal(e2eCheckFor("R4", "after deploy it works"), null);
    assert.ok(CHECK_ID_RE.test(a.id));
    const merged = parseChecks(mergeCheckEntries(JSON.stringify({ smoke: "echo ok" }), { [a.id]: a.entry }));
    assert.ok(merged.smoke && merged[a.id]);
  });
});

describe("post-deploy check expect field (#5704)", () => {
  const cfg = { env: [], timeoutS: 30 };
  const spawnBy = (codes, seen = []) => async ({ run }) => { seen.push(run); return { code: codes[run] ?? 0, stdout: `out:${run}`, stderr: "", timedOut: false }; };

  it("parses an optional expect; entries without it are unchanged; a blank or non-string expect drops the entry", () => {
    const c = parseChecks(JSON.stringify({ quiet: { run: "./no-alert.sh", expect: " ./rule-loaded.sh " }, plain: { run: "./x" }, bad: { run: "./y", expect: "" }, bad2: { run: "./z", expect: 3 } }));
    assert.equal(c.quiet.expect, "./rule-loaded.sh");
    assert.deepEqual(c.plain, { run: "./x", pass: { kind: "exit" }, timeoutS: null });
    assert.ok(!c.bad && !c.bad2);
  });

  it("a passing run with a failing expect is a fail carrying the expect output; both passing is a pass", async () => {
    const checks = parseChecks(JSON.stringify({ quiet: { run: "./no-alert.sh", expect: "./rule-loaded.sh" } }));
    const seen = [];
    const [f] = await runNamedChecks({ ids: ["quiet"], checks, cwd: "/tmp", config: cfg, env: {}, spawn: spawnBy({ "./rule-loaded.sh": 1 }, seen) });
    assert.equal(f.result, "fail");
    assert.match(f.output, /expect \(positive evidence\) failed[\s\S]*out:\.\/rule-loaded\.sh/);
    assert.deepEqual(seen, ["./no-alert.sh", "./rule-loaded.sh"]);
    const [p] = await runNamedChecks({ ids: ["quiet"], checks, cwd: "/tmp", config: cfg, env: {}, spawn: spawnBy({}) });
    assert.equal(p.result, "pass");
  });

  it("a failing run never runs expect; an entry without expect runs once", async () => {
    const seen = [];
    const checks = parseChecks(JSON.stringify({ quiet: { run: "./no-alert.sh", expect: "./rule-loaded.sh" }, plain: "./x" }));
    const rows = await runNamedChecks({ ids: ["quiet", "plain"], checks, cwd: "/tmp", config: cfg, env: {}, spawn: spawnBy({ "./no-alert.sh": 2 }, seen) });
    assert.deepEqual(rows.map((r) => r.result), ["fail", "pass"]);
    assert.deepEqual(seen, ["./no-alert.sh", "./x"]);
  });
});
