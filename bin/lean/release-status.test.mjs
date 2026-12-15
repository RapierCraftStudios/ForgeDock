// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import { writeFileSync } from "node:fs";
import { tmpDir } from "../tests/_tmp.mjs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { releaseFromCli, withStubs, gateState } from "./release.mjs";
import { controlFromCli, VERBS } from "./release-control.mjs";
import { CONTROL_VERBS, collectStatus, renderReleaseStatus, watchStatus, explainIssue, explainPr, renderExplain, parseNextAction, policyFromYaml, registerPlannerRule, PLANNER_RULES } from "./release-status.mjs";

const REPO = "o/r", ID = "r20261112-141530-4242", HEAD = "a".repeat(40);
const STATE = { v: 1, id: ID, repo: REPO, steps: { preflight: { done: true, at: "T1" }, "release-pr": { done: true, at: "T2", result: { pr: 7, head: HEAD } }, promotion: { done: false, at: "T3" } }, release: { snapshot: "s1", issues: [12, 5], picks: [] } };
const GOLDEN_ISSUE = "{\"schema\":\"forgedock.release.explain/v1\",\"kind\":\"issue\",\"repo\":\"o/r\",\"issue\":40,\"lane\":\"pool\",\"classification\":\"absent\",\"trace\":[{\"step\":1,\"rule\":\"classification\",\"config_key\":\"FORGE:CLASSIFY\",\"result\":\"n/a\",\"detail\":\"classification: absent\",\"would_change\":[]},{\"step\":2,\"rule\":\"skip_labels\",\"config_key\":\"plan.skip_labels\",\"result\":\"pass\",\"detail\":\"no skip label\",\"would_change\":[]},{\"step\":3,\"rule\":\"min_confidence\",\"config_key\":\"classify.min_confidence\",\"result\":\"n/a\",\"detail\":\"no minimum configured\",\"would_change\":[]},{\"step\":4,\"rule\":\"risk.rules\",\"config_key\":\"risk.rules\",\"result\":\"n/a\",\"detail\":\"no rules configured\",\"would_change\":[]},{\"step\":5,\"rule\":\"forces\",\"config_key\":\"forces\",\"result\":\"n/a\",\"detail\":\"no rules configured\",\"would_change\":[]},{\"step\":6,\"rule\":\"priority\",\"config_key\":\"issue_watch.watches.<name>.immediate\",\"result\":\"pass\",\"detail\":\"priority P1\",\"would_change\":[]},{\"step\":7,\"rule\":\"theme\",\"config_key\":\"issue_watch.watches.<name>.theme_map\",\"result\":\"fail\",\"detail\":\"no theme rule matches\",\"would_change\":[\"add a theme_map rule (label:, scope: or path:) in forge.yaml\"]},{\"step\":8,\"rule\":\"depends_on\",\"config_key\":\"release.managed\",\"result\":\"pass\",\"detail\":\"no open prerequisite\",\"would_change\":[]},{\"step\":9,\"rule\":\"release_set\",\"config_key\":\"release.mode\",\"result\":\"fail\",\"detail\":\"no release recorded\",\"would_change\":[\"include it in the next release cut\"]},{\"step\":10,\"rule\":\"planner\",\"config_key\":\"release.planner\",\"result\":\"n/a\",\"detail\":\"planner: not installed\",\"would_change\":[]},{\"step\":11,\"rule\":\"lane\",\"config_key\":\"controls.jsonl lane | plan lane\",\"result\":\"n/a\",\"detail\":\"lane pool (plan)\",\"would_change\":[\"label or config key above, or: forgedock release lane #40 --force <train|release|p0|exclude> --reason <reason>\"]}],\"would_change\":[\"add a theme_map rule (label:, scope: or path:) in forge.yaml\",\"include it in the next release cut\",\"label or config key above, or: forgedock release lane #40 --force <train|release|p0|exclude> --reason <reason>\"],\"next_actions\":[\"forgedock release status --repo o/r --json\"]}";
const GOLDEN_PR = "{\"schema\":\"forgedock.release.explain/v1\",\"kind\":\"pr\",\"repo\":\"o/r\",\"pr\":7,\"head\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"decision\":\"pass\",\"demoted\":[],\"trace\":[{\"step\":1,\"rule\":\"gate_marker\",\"config_key\":\"release.gate\",\"result\":\"pass\",\"detail\":\"FORGE:GATE_PASS marker: pass\",\"would_change\":[]},{\"step\":2,\"rule\":\"deploy_gate\",\"config_key\":\"forge/deploy-gate\",\"result\":\"pass\",\"detail\":\"forge/deploy-gate: success\",\"would_change\":[]},{\"step\":3,\"rule\":\"check:unit\",\"config_key\":\"branches.required_checks\",\"result\":\"pass\",\"detail\":\"success\",\"would_change\":[]}],\"would_change\":[],\"next_actions\":[\"forgedock release explain 7 --repo o/r --json\"]}";
const GOLDEN_PR_TEXT = "PR #7  head aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  decision=pass\n  1. pass  gate_marker  [release.gate]  FORGE:GATE_PASS marker: pass\n  2. pass  deploy_gate  [forge/deploy-gate]  forge/deploy-gate: success\n  3. pass  check:unit  [branches.required_checks]  success\n  next:\n    forgedock release explain 7 --repo o/r --json";
const b64 = (o) => ({ content: Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64") });

/** io fake: GitHub is a read-only world; any non-GET api call is recorded in `writes`. */
function fakeIo(world = {}) {
  const writes = [], printed = [], gh = [];
  const w = { controls: null, state: STATE, active: { lease: { holder: "h", epoch: 2, release: ID }, holds: [] }, issues: {}, marker: "pass", deployGate: "success", checks: [], ...world };
  const io = {
    writes, printed, now: () => 1, print: (l) => printed.push(l), sleep: async () => {},
    api: async (method, path) => {
      if (method !== "GET") { writes.push([method, path]); throw new Error("write"); }
      if (path.includes("git/matching-refs")) return [{ ref: `refs/heads/forge-ledger/${ID}` }, { ref: "refs/heads/forge-ledger/_active" }];
      if (path.includes("git/ref/heads/forge-ledger/")) return { object: { sha: "h" } };
      if (path.includes("contents/state.json")) return b64(w.state);
      if (path.includes("contents/active.json")) return b64(w.active);
      if (path.includes("contents/controls.jsonl") && w.controls) return b64(w.controls.map((c) => JSON.stringify(c)).join("\n"));
      throw Object.assign(new Error("HTTP 404"), { status: 404 });
    },
    gh: async (a) => {
      gh.push(a); const j = a.join(" ");
      if (j.includes("repo view")) return JSON.stringify({ nameWithOwner: REPO });
      if (j.includes("--json comments")) return JSON.stringify({ comments: w.marker ? [{ body: `<!-- FORGE:GATE_${w.marker.toUpperCase()}:TYPE=staging-review -->` }] : [] });
      if (j.includes("--json headRefOid")) return JSON.stringify({ headRefOid: HEAD });
      if (a[0] === "api" && /\/status$/.test(a[1])) return JSON.stringify([]);
      if (a[0] === "api") return JSON.stringify([{ name: "forge/deploy-gate", conclusion: w.deployGate }, ...w.checks]);
      if (a[0] === "issue" && a[1] === "view") return JSON.stringify(w.issues[a[2]]);
      if (a[0] === "issue" && a[1] === "list") return JSON.stringify(Object.values(w.issues));
      throw new Error(`unexpected gh ${j}`);
    },
  };
  return io;
}
const managedDir = tmpDir("rs5554-"); writeFileSync(join(managedDir, "forge.yaml"), "release:\n  managed: true\n");
const local = { load: () => null, ids: () => [] };
const base = (io, over = {}) => ({ io, repo: REPO, config: { managed: true }, local, gateState, ...over });

describe("release status / explain (#5554)", () => {
  it("R1: status reads the ledger plus GitHub, JSON has schema and next_actions, no write is made", async () => {
    const io = fakeIo(), s = await collectStatus(base(io));
    assert.equal(s.schema, "forgedock.release.status/v1");
    assert.equal(s.id, ID); assert.equal(s.source, "ledger"); assert.equal(s.next_step, "promotion");
    assert.deepEqual(s.pr.gate, { marker: "pass", deployGate: "success" });
    assert.deepEqual(s.release.issues, [5, 12]);
    assert.ok(s.next_actions.includes(`forgedock release --resume ${ID} --repo ${REPO} --merge`));
    assert.deepEqual(io.writes, []);
  });

  it("R4: golden text output", async () => {
    const out = renderReleaseStatus(await collectStatus(base(fakeIo(), { id: ID })));
    assert.equal(out, [
      `${ID}  o/r  status=running next=promotion  source=ledger  hold=no  intake=unknown`,
      "  parked: release-freeze (#7)", "  wave: unknown  lane: unknown", "  lease: holder=h epoch=2 heartbeat_age_s=unknown", "  cut: s1",
      "  [x] preflight  T1", "  [ ] host-preflight", "  [x] release-pr  T2", "  [ ] ci-green", "  [ ] review", "  [ ] fixes", "  [ ] mark-ready", "  [ ] rehearsal", "  [ ] promotion  T3", "  [ ] post-merge",
      `  PR #7  head ${HEAD}  gate marker=pass deploy-gate=success  ci: total=1 failed=0 pending=0`,
      "  timing: unknown", `  review: verdict=GATE_PASS head=${HEAD}`, "  merge: unknown", "  deploy: unknown", "  rollback: target=unknown auto=unknown",
      "  release set: #5 #12  picks=0",
      "  next:",
      `    forgedock release --resume ${ID} --repo o/r`,
      `    forgedock release --resume ${ID} --repo o/r --merge`,
      `    forgedock release hold ${ID} --repo o/r --reason <reason>`,
      `    forgedock release cancel ${ID} --repo o/r --reason <reason>`,
      "    forgedock release lane #5 --repo o/r --force <train|release|p0|exclude> --reason <reason>",
      "    forgedock release lane #12 --repo o/r --force <train|release|p0|exclude> --reason <reason>",
      `    forgedock release explain 7 --repo o/r`,
      `    forgedock release explain ${ID} --repo o/r`,
      `    forgedock release status ${ID} --repo o/r --json`,
    ].join("\n"));
  });

  it("R4: a second host (other cwd, env, clock) prints the same bytes", async () => {
    const run = async (cwd, now) => { const io = fakeIo(); io.now = () => now; const code = await releaseFromCli(["status", "--json", "--repo", REPO], { io, cwd: managedDir, env: { HOME: cwd, FORGEDOCK_RELEASE_DIR: `${cwd}/rel`, HOSTNAME: cwd } }); return [code, io.printed.join("\n")]; };
    const [a, b] = [await run("/tmp/hostA", 1), await run("/tmp/hostB", 99)];
    assert.deepEqual(a, b); assert.equal(a[0], 0); assert.equal(JSON.parse(a[1]).source, "ledger");
  });

  it("status ignores runs recorded for another repo and labels a run with its own repo (#6897)", async () => {
    const OLD = "r20261112-141530-1111", NEW = "r20261210-144410-2222";
    const runs = { [OLD]: { ...STATE, id: OLD }, [NEW]: { ...STATE, id: NEW, repo: "other/x" } };
    const loc = { load: (id) => runs[id] ?? null, ids: () => [OLD, NEW] };
    const cfg = { config: {}, local: loc };
    const s = await collectStatus(base(fakeIo(), cfg));
    assert.equal(s.id, OLD); assert.equal(s.repo, REPO);
    const o = await collectStatus(base(fakeIo(), { ...cfg, id: NEW }));
    assert.equal(o.repo, "other/x");
    assert.ok(o.next_actions.every((a) => !a.includes("--repo o/r")));
    assert.equal(await collectStatus(base(fakeIo(), { config: {}, repo: "none/here", local: loc })), null);
  });

  it("R1: local cache is used when release.managed is off, with no ledger call", async () => {
    const io = fakeIo(), calls = []; const api = io.api; io.api = async (...a) => { calls.push(a); return api(...a); };
    const s = await collectStatus({ ...base(io, { config: {}, id: ID }), local: { load: () => STATE, ids: () => [ID] } });
    assert.equal(s.source, "local"); assert.deepEqual(calls, []);
  });

  const RULES = ["classification", "skip_labels", "min_confidence", "risk.rules", "forces", "priority", "theme", "depends_on", "release_set", "planner", "lane"];

  it("R5: explain #N gives an ordered {step,rule,config_key,result,would_change} trace, planner not installed, lane", async () => {
    const issues = { 40: { number: 40, title: "fix(api): x", body: "Depends on #41", labels: [{ name: "P1" }, { name: "needs-human" }] }, 41: { number: 41, title: "y", body: "", labels: [] } };
    const e = await explainIssue({ io: fakeIo({ issues }), repo: REPO, number: 40, state: { id: ID, release: { issues: [12] } }, watch: { theme_map: { api: ["scope:api"] } } });
    assert.deepEqual(e.trace.map((t) => t.rule), RULES);
    assert.deepEqual(e.trace.map((t) => t.step), RULES.map((_, i) => i + 1));
    assert.deepEqual(e.trace.map((t) => t.result), ["n/a", "fail", "n/a", "n/a", "n/a", "pass", "pass", "fail", "fail", "n/a", "n/a"]);
    assert.ok(e.trace.every((t) => t.config_key && Array.isArray(t.would_change)));
    assert.equal(e.classification, "absent"); assert.match(e.trace[0].detail, /classification: absent/);
    assert.equal(e.trace[1].config_key, "plan.skip_labels");
    assert.equal(e.trace[9].detail, "planner: not installed");
    assert.equal(e.lane, "excluded");
    assert.match(e.trace[7].detail, /#41/);
    assert.ok(e.would_change.some((w) => w.includes("needs-human")));
    assert.ok(e.trace[10].would_change[0].includes("release lane #40 --force"));
    assert.match(renderExplain(e), /^#40  lane=excluded\n  1\. n\/a   classification  \[FORGE:CLASSIFY\]  classification: absent/);
  });

  it("classify record survives comment markers containing > or nested openers", async () => {
    const body = "<!-- FORGE:CLASSIFY -->\nsource: <!-- a > b -->model\nconfidence: 0.9<!-<!-- x -->-\nset_by: bot";
    const issues = { 13: { number: 13, title: "fix(api): z", body: "", labels: [{ name: "P2" }], comments: [{ body }] } };
    const e = await explainIssue({ io: fakeIo({ issues }), repo: REPO, number: 13, state: null });
    assert.equal(e.classification.source, "model");
    assert.ok(!String(e.classification.confidence).includes("<!--"));
  });

  it("R5: explain #N reads the FORGE:CLASSIFY record, risk/forces rules, min_confidence, a registered planner rule and a controls lane", async () => {
    const body = "<!-- FORGE:CLASSIFY -->\n" + JSON.stringify({ files: ["a.js"], confidence: 0.4, source: "model", set_by: "bot" });
    const issues = { 12: { number: 12, title: "fix(api): z", body: "", labels: [{ name: "P2" }, { name: "risky" }], comments: [{ body }] } };
    const policy = { min_confidence: 0.8, risk_rules: [{ label: "risky", lane: "solo" }], forces: [{ label: "force-x" }] };
    PLANNER_RULES.length = 0; registerPlannerRule(() => ({ rule: "units_max", config_key: "plan.units_max", result: "pass", detail: "ok" }));
    try {
      const e = await explainIssue({ io: fakeIo({ issues }), repo: REPO, number: 12, state: { id: ID, release: { issues: [12] } }, watch: { theme_map: { api: ["scope:api"] } }, policy, lanes: { 12: { force: "p0", reason: "r", actor: "op", at: "T" } } });
      assert.deepEqual(e.classification, { files: ["a.js"], confidence: 0.4, source: "model", set_by: "bot" });
      assert.deepEqual(e.trace.map((t) => [t.rule, t.config_key, t.result]).slice(0, 5), [["classification", "FORGE:CLASSIFY", "pass"], ["skip_labels", "plan.skip_labels", "pass"], ["min_confidence", "classify.min_confidence", "fail"], ["risk.rules", "risk.rules[0]", "fail"], ["forces", "forces[0]", "pass"]]);
      assert.equal(e.trace.at(-2).rule, "units_max"); assert.ok(!e.trace.some((t) => t.rule === "planner"));
      assert.equal(e.lane, "p0"); assert.match(e.trace.at(-1).detail, /control decision by op/);
      const viaLog = await explainIssue({ io: fakeIo({ issues }), repo: REPO, number: 12, state: null, controls: [{ verb: "lane", after: { 12: "exclude" }, actor: "ops" }, { verb: "lane", after: { 12: "train" }, actor: "ops2" }] });
      assert.equal(viaLog.lane, "train"); assert.match(viaLog.trace.at(-1).detail, /by ops2/);
    } finally { PLANNER_RULES.length = 0; }
  });

  it("R5 classify record survives nested and > containing HTML comments", async () => {
    const rec = { files: ["a.js"], confidence: 0.9, source: "model", set_by: "bot" };
    const body = "<!-- FORGE:CLASSIFY -->\n<!-- {x} > y -->\n<!<!-- z -->-- w -->\n" + JSON.stringify(rec);
    const issues = { 13: { number: 13, title: "fix(api): z", body: "", labels: [{ name: "P2" }], comments: [{ body }] } };
    const e = await explainIssue({ io: fakeIo({ issues }), repo: REPO, number: 13, state: null });
    assert.deepEqual(e.classification, rec);
  });

  it("R8: explain #N and explain <PR> JSON are byte-for-byte goldens", async () => {
    const issues = { 40: { number: 40, title: "fix(api): x", body: "", labels: [{ name: "P1" }] } };
    const e = await explainIssue({ io: fakeIo({ issues }), repo: REPO, number: 40, state: null });
    assert.equal(JSON.stringify(e), GOLDEN_ISSUE);
    const p = await explainPr({ io: fakeIo({ checks: [{ name: "unit", conclusion: "success" }] }), repo: REPO, pr: 7, gateState, policy: { required_checks: ["unit"] } });
    assert.equal(JSON.stringify(p), GOLDEN_PR);
    assert.equal(renderExplain(p), GOLDEN_PR_TEXT);
  });

  it("R5/R6: policyFromYaml reads skip_labels, min_confidence, risk/forces labels and required_checks from forge.yaml", () => {
    const { policy } = policyFromYaml("plan:\n  skip_labels: [epic, foo]\nclassify:\n  min_confidence: 0.7\nrisk:\n  rules:\n    - label: risky\nbranches:\n  required_checks: [ci, lint]\n");
    assert.deepEqual(policy.skip_labels, ["epic", "foo"]); assert.equal(policy.min_confidence, 0.7);
    assert.deepEqual(policy.risk_rules, [{ label: "risky" }]); assert.deepEqual(policy.required_checks, ["ci", "lint"]);
    assert.deepEqual(policyFromYaml("").policy.skip_labels, undefined);
  });

  it("R6: explain <PR> lists each required check, the demotion (actor, expiry, reason, issue) and the gate decision", async () => {
    const io = fakeIo({ marker: "failure", deployGate: "failure", checks: [{ name: "lint", conclusion: "failure" }, { name: "unit", conclusion: "failure" }, { name: "e2e", conclusion: "success" }] });
    const exemptions = { unit: { mode: "skip", issue: "99", reason: "flaky", actor: "op", at: "2026-11-30T00:00:00Z", until: "2026-12-01T00:00:00Z" } }; // the `_active.exemptions` record `release exempt` writes
    io.now = () => Date.parse("2026-11-30T12:00:00Z");
    const e = await explainPr({ io, repo: REPO, pr: 7, gateState, exemptions });
    assert.equal(e.decision, "hold");
    assert.deepEqual(e.trace.map((t) => [t.rule, t.result]), [["gate_marker", "fail"], ["deploy_gate", "fail"], ["check:e2e", "pass"], ["check:forge/deploy-gate", "fail"], ["check:lint", "fail"], ["check:unit", "n/a"]]);
    assert.deepEqual(e.demoted, [{ check: "unit", mode: "skip", actor: "op", expires: "2026-12-01T00:00:00Z", reason: "flaky", issue: "99" }]);
    assert.match(e.trace.at(-1).detail, /demoted \(skip\) by op until 2026-12-01T00:00:00Z: flaky \(issue 99\)/);
    io.now = () => Date.parse("2026-12-02T00:00:00Z"); // expired: the check counts again
    const late = await explainPr({ io, repo: REPO, pr: 7, gateState, exemptions });
    assert.deepEqual(late.demoted, []); assert.equal(late.trace.at(-1).result, "fail");
    const ok = await explainPr({ io: fakeIo(), repo: REPO, pr: 7, gateState });
    assert.equal(ok.decision, "pass");
  });

  it("R5/R6: explain via the CLI dispatches #N, bare number and PR URL, and every command is read-only", async () => {
    const issues = { 12: { number: 12, title: "t", body: "", labels: [] } };
    for (const [arg, kind] of [["#12", "issue"], ["7", "pr"], ["https://github.com/o/r/pull/7", "pr"], [ID, "release"]]) {
      const io = fakeIo({ issues, controls: [{ type: "lane", issue: 12, lane: "pool" }] });
      assert.equal(await releaseFromCli(["explain", arg, "--json", "--repo", REPO], { io, cwd: managedDir, env: { FORGEDOCK_RELEASE_DIR: join(managedDir, "rel") }, deps: {} }).catch((e) => e.message), 0, arg);
      assert.equal(JSON.parse(io.printed.join("")).kind, kind); assert.deepEqual(io.writes, []);
    }
  });

  it("R2/R3: missing fields print unknown; recorded fields are shown; every next_actions command parses", async () => {
    const st = { ...STATE, wave: { n: 1, of: 3 }, lane: "fast", merge_sha: "m1", deploy: { run: 5, stage: "canary", attempt: 2 }, rollback: { target: "v1", armed: true }, steps: { ...STATE.steps, review: { done: true, result: { verdict: "pass" } }, promotion: { done: true } } };
    const active = { lease: { holder: "h", epoch: 2, release: ID, heartbeat_at: "1970-01-01T00:00:00.100Z" }, holds: { [ID]: { reason: "r", actor: "o", at: "T" } }, intake: { paused: true } };
    const io = fakeIo({ state: st, active }); io.now = () => 5100;
    const s = await collectStatus(base(io));
    assert.equal(s.wave, "1/3"); assert.equal(s.lane, "fast"); assert.equal(s.lease.heartbeat_age_s, 5); assert.equal(s.hold, true); assert.equal(s.intake, "paused");
    assert.equal(s.merge_sha, "m1"); assert.deepEqual(s.deploy, { run: 5, stage: "canary", attempt: 2 }); assert.equal(s.rollback_target, "v1"); assert.equal(s.auto_rollback, "armed");
    assert.deepEqual(s.review, { verdict: "GATE_PASS", head: HEAD });
    const bare = await collectStatus(base(fakeIo()));
    for (const k of ["wave", "lane", "cut_sha", "merge_sha", "deploy", "rollback_target", "auto_rollback", "intake"]) assert.ok(bare[k] === "unknown" || k === "cut_sha", k);
    for (const x of [s, bare]) for (const a of x.next_actions) parseNextAction(a);
    assert.ok(s.next_actions.some((a) => /release resume .* --reason <reason>/.test(a)));
    assert.ok(!s.next_actions.some((a) => /release rollback/.test(a)), "rollback has no CLI verb");
    assert.ok(s.next_actions.some((a) => /release lane #12 .* --force <train\|release\|p0\|exclude> --reason <reason>/.test(a)));
    assert.deepEqual(CONTROL_VERBS, VERBS);
    // each command runs through the real CLI grammar: no usage refusal (read-only ones fully; control ones against a fake that rejects writes)
    for (const a of s.next_actions) {
      const [, , verb, ...rest] = a.replace("<reason>", "why").replace(/<train\|[^>]*>/, "release").split(/\s+/);
      const io2 = fakeIo({ state: st, active }); let out = "";
      if (VERBS.includes(verb)) { try { await controlFromCli(verb, rest, { io: io2, policy: null }); } catch { /* the write is refused by the fake */ } out = io2.printed.join("\n"); }
      else if (verb === "status" || verb === "explain") { assert.equal(await releaseFromCli([verb, ...rest], { io: io2, cwd: managedDir, env: { FORGEDOCK_RELEASE_DIR: join(managedDir, "rel") }, deps: {} }), 0, a); }
      else assert.ok(a.includes("--resume"), a);
      assert.doesNotMatch(out, /required|unknown control verb|must be one of|at least one/, a);
    }
    assert.throws(() => parseNextAction("forgedock release hold x"), /needs --reason/);
    assert.throws(() => parseNextAction("forgedock release status x --bogus"), /unknown option/);
  });

  it("#5709: status shows the active manual merge hold, else a pending release-CI hold", async () => {
    const active = { lease: { holder: "h", epoch: 2, release: ID }, holds: [], mergeHold: { reason: "release CI", actor: "o", at: "T" } };
    const s = await collectStatus(base(fakeIo({ active })));
    assert.deepEqual(s.merge_hold, { reason: "release CI", actor: "o", at: "T" });
    assert.match(renderReleaseStatus(s).split("\n")[0], /hold=no {2}merge_hold=yes \(release CI\) {2}intake=/);
    const ci = await collectStatus(base(fakeIo({ checks: [{ name: "unit", conclusion: null }] })));
    assert.equal(ci.merge_hold, null); assert.deepEqual(ci.merge_hold_release_ci, { pr: 7, pending: 1 });
    assert.match(renderReleaseStatus(ci).split("\n")[0], /merge_hold=release-ci \(PR #7, 1 pending\)/);
    const none = await collectStatus(base(fakeIo()));
    assert.equal(none.merge_hold, null); assert.equal(none.merge_hold_release_ci, null); assert.doesNotMatch(renderReleaseStatus(none), /merge_hold/);
  });
  it("R1: no active release prints `no active release`", async () => {
    const io = fakeIo({ active: {} });
    assert.equal(await releaseFromCli(["status", "--repo", REPO], { io, cwd: managedDir, env: { FORGEDOCK_RELEASE_DIR: join(managedDir, "rel") }, deps: {} }), 1);
    assert.deepEqual(io.printed, ["no active release"]);
  });

  it("R4/R11: status --watch prints only on change, stops at a terminal state, honours --interval", async () => {
    const seq = ["running", "running", "done"], slept = [], printed = [];
    const last = await watchStatus({ collect: async () => ({ status: seq.shift(), id: ID, repo: REPO, steps: [], next_actions: [] }), print: (l) => printed.push(l), sleep: async (ms) => slept.push(ms), asJson: true, intervalMs: 2500 });
    assert.equal(last.status, "done"); assert.equal(printed.length, 2); assert.deepEqual(slept, [2500, 2500]);
  });

  it("R4: bare `release --watch` and `status --watch --interval` run the loop; a terminal release ends it; bad interval and unknown options are rejected", async () => {
    const term = { ...STATE, status: "done" };
    const run = (argv) => { const io = fakeIo({ state: term }); return releaseFromCli(argv, { io, cwd: managedDir, env: { FORGEDOCK_RELEASE_DIR: join(managedDir, "rel") }, deps: {} }).then((code) => [code, io]); };
    for (const argv of [["--watch", "--repo", REPO], ["status", "--watch", "--interval", "3", "--repo", REPO]]) { const [code, io] = await run(argv); assert.equal(code, 0); assert.equal(io.printed.length, 1); assert.match(io.printed[0], /status=done/); }
    await assert.rejects(run(["status", "--watch", "--interval", "0", "--repo", REPO]), /positive number/);
    await assert.rejects(releaseFromCli(["status", "--bogus"], { io: fakeIo() }), /unknown option --bogus/);
  });

  it("#5848: `release --merge --watch` without a valid release.yaml prints the reason and check-config hint, exits 1, shows no older record", async () => {
    const io = fakeIo({ state: { ...STATE, status: "refused" } });
    const code = await releaseFromCli(["--merge", "--watch", "--repo", REPO], { io, cwd: managedDir, env: { FORGEDOCK_RELEASE_DIR: join(managedDir, "rel") }, deps: {} });
    const out = io.printed.join("\n");
    assert.equal(code, 1);
    assert.match(out, /refused: no valid \.forge\/release\.yaml.*check-config/);
    assert.ok(!out.includes(ID), out);
  });
  it("#5848: plain `release --merge` without a valid release.yaml also refuses with the check-config hint and exits 1", async () => {
    const io = fakeIo({ state: { ...STATE, status: "refused" } });
    const code = await releaseFromCli(["--merge", "--repo", REPO], { io, cwd: managedDir, env: { FORGEDOCK_RELEASE_DIR: join(managedDir, "rel") }, deps: {} });
    const out = io.printed.join("\n");
    assert.equal(code, 1);
    assert.match(out, /check-config/);
    assert.ok(!out.includes(ID), out);
  });

  it("#5848: `release --merge --watch` with a valid release.yaml prints only the record this start created", async () => {
    const io = fakeIo({ state: { ...STATE, status: "refused" }, active: { lease: null, holds: [] } });
    const policy = "schema: 1\nbranches: {default: main, integration: staging}\nunits:\n  api: {paths: [\"services/api/**\"], criticality: high}\nlanes:\n  release: {pipeline: full, ci_tier: T3, base: integration}\ndeploy:\n  pipelines:\n    full: {workflow: deploy.yml, trigger: push, wait: true}\nci:\n  tiers: {T3: {jobs: [e2e]}}\n";
    io.git = (a) => { if (String(a[1]).endsWith(".forge/release.yaml")) return policy; throw new Error("git"); };
    io.now = () => Date.UTC(2026, 10, 20, 1, 2, 3);
    io.runningLanes = async () => [];
    const refs = {}, commits = {}, trees = {}; // an in-memory git ledger: what this start writes is what the watch reads
    const miss = () => Object.assign(new Error("HTTP 404"), { status: 404 });
    io.api = async (m, p, body) => {
      const n = Object.keys(commits).length + 1;
      if (m === "POST" && p.endsWith("/git/trees")) { trees[`t${n}`] = { ...(body.base_tree ? trees[body.base_tree] : {}), ...Object.fromEntries(body.tree.map((f) => [f.path, f.content])) }; return { sha: `t${n}` }; }
      if (m === "POST" && p.endsWith("/git/commits")) { commits[`c${n}`] = body.tree; return { sha: `c${n}` }; }
      if (m === "POST" && p.endsWith("/git/refs")) { const br = body.ref.replace("refs/heads/", ""); if (refs[br]) throw Object.assign(new Error("HTTP 422"), { status: 422 }); refs[br] = body.sha; return {}; }
      if (m === "PATCH") { refs[/git\/refs\/heads\/(.+)$/.exec(p)[1]] = body.sha; return {}; }
      if (m !== "GET") return {};
      let r;
      if ((r = /git\/commits\/(.+)$/.exec(p))) return { tree: { sha: commits[r[1]] } };
      if ((r = /git\/ref\/heads\/(.+)$/.exec(p))) { if (!refs[r[1]]) throw miss(); return { object: { sha: refs[r[1]] } }; }
      if ((r = /git\/matching-refs\/heads\/(.*)$/.exec(p))) return Object.keys(refs).filter((b) => b.startsWith(r[1])).map((b) => ({ ref: `refs/heads/${b}` }));
      if ((r = /contents\/([^?]+)\?ref=(.+)$/.exec(p))) { const f = trees[commits[refs[decodeURIComponent(r[2])]]]?.[r[1]]; if (f === undefined) throw miss(); return { content: Buffer.from(f).toString("base64") }; }
      throw miss();
    };
    const steps = { preflight: async () => ({ stopped: true, why: "stub stop" }) }; // the start ends non-terminal, so the watch begins
    let polls = 0; io.sleep = async () => { if (++polls > 2) throw new Error("watch-ended"); }; // a stopped release never turns terminal: end the loop after a few polls
    await assert.rejects(releaseFromCli(["--merge", "--watch", "--repo", REPO], { io, cwd: managedDir, env: { FORGEDOCK_RELEASE_DIR: join(managedDir, "rel2") }, steps: withStubs(steps) }), /watch-ended/);
    const out = io.printed.join("\n");
    const created = /release (r[\w-]+): stopped at preflight/.exec(out)?.[1];
    assert.ok(created && created !== ID, out);
    assert.ok(Object.keys(refs).includes(`forge-ledger/${created}`), "the start wrote its ledger");
    const watched = io.printed.filter((l) => l.startsWith("status=") || /status=/.test(l)).map((l) => /\b(r\d{8}-[\w-]+)/.exec(l)?.[1]).filter(Boolean);
    assert.ok(watched.length && watched.every((w) => w === created), out); // the watch shows the created release only
    assert.ok(!out.includes(ID), out);
    assert.doesNotMatch(out, /no valid \.forge\/release\.yaml/);
  });
});

describe("gateState marker (#6605)", () => {
  const io = (bodies) => ({ gh: async (a) => (a[0] === "pr" ? JSON.stringify({ comments: bodies.map((body) => ({ body })) }) : "[]") });
  const state = (bodies) => gateState({ io: io(bodies), repo: REPO, pr: 7, head: "a".repeat(40) });
  const pre = "<!-- FORGE:OPEN_FINDING_PASS -->\n<!-- FORGE:OPEN_FINDING_PASS:TYPE=open-review-finding -->";
  const legacy = "<!-- FORGE:GATE_PASS -->\n<!-- FORGE:GATE_PASS:TYPE=open-review-finding -->";
  const final = "<!-- FORGE:GATE_PASS -->\n<!-- FORGE:GATE_PASS:TYPE=staging-review|BUNDLE=1 -->";
  it("gateState ignores the open-finding pre-check comment", async () => {
    assert.equal((await state([pre])).marker, null);
    assert.equal((await state([legacy])).marker, null);
  });
  it("only the staging-review verdict is the pass marker, one per head", async () => {
    assert.equal((await state([pre, final])).marker, "pass");
    assert.equal((await state([final, pre])).marker, "pass");
  });
});

describe("release freeze status (#6635)", () => {
  it("shows parked: release-freeze (#pr) while the release PR is open, nothing once terminal", async () => {
    const s = await collectStatus(base(fakeIo(), { id: ID }));
    assert.deepEqual(s.release_freeze, { pr: 7 });
    assert.match(renderReleaseStatus(s), /^ {2}parked: release-freeze \(#7\)$/m);
    const done = await collectStatus(base(fakeIo({ state: { ...STATE, status: "done" } }), { id: ID }));
    assert.equal(done.release_freeze, null);
    assert.doesNotMatch(renderReleaseStatus(done), /release-freeze/);
  });
});
