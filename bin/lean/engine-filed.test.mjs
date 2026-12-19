// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6299 / #6278: engine-filed issues (env issues, host-task trackers, external prerequisites) are never admitted by a batch selector,
// a lane on one never files another env issue, the env re-admit honours the blocked label, the per-batch cap holds the rest,
// and engine-filed env issues carry a label.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { orchestrate } from "./orchestrate.mjs";
import { engineFiledReason, isEngineFiled, ENGINE_FILED_LABELS, ENV_ISSUE_LABEL, DEFAULT_ENGINE_FILED_CAP } from "./engine-filed.mjs";
import { DEFAULT_SKIP_LABELS } from "./issuewatch-parity.mjs";
import { parseSelected, selectArgs, excludedCounts } from "./reconcile.mjs";
import { realSeam } from "./release-review.mjs";
import { makeEnvIssue, readOrchestration } from "../engine-cli.mjs";

const lbl = (...n) => n.map((name) => ({ name }));
const ENVSIG = "x\n<!-- FORGE:ENVSIG 0123456789abcdef -->";

describe("engine-filed classification", () => {
  it("labels, markers and the env title identify an engine-filed issue; ordinary issues are not", () => {
    for (const l of ["host-task", "followup:host", "followup:external", "external-prerequisite", ENV_ISSUE_LABEL]) assert.ok(isEngineFiled({ labels: lbl(l) }), l);
    assert.ok(isEngineFiled({ body: ENVSIG }));
    assert.ok(isEngineFiled({ body: "Waiting issues: #1\n<!-- FORGE:WAITERS 1 -->" }));
    assert.match(engineFiledReason({ title: "fix(env): env.capability_remote (sops)" }), /env issue title/);
    assert.equal(engineFiledReason({ labels: lbl("bug"), body: "plain", title: "fix: a bug" }), null);
    assert.equal(engineFiledReason({}), null);
  });
  it("#6804: rollup markers and any followup:* label are excluded, even with a custom skip list", () => {
    assert.match(engineFiledReason({ body: "<!-- FORGE:POSTDEPLOY_ROLLUP: default -->" }), /POSTDEPLOY_ROLLUP/);
    assert.match(engineFiledReason({ labels: lbl("followup:ledger") }, []), /followup:ledger/);
    assert.equal(engineFiledReason({ labels: lbl("followup") }), null);
    assert.equal(engineFiledReason({ labels: lbl("followup:ledger") }, [], { ledger: false }), null); // the watcher keeps include_followups
  });
  it("the issue watcher's skip list is built from the same engine-filed list", () => {
    for (const l of ENGINE_FILED_LABELS) assert.ok(DEFAULT_SKIP_LABELS.includes(l), l);
  });
});

describe("selectors never match engine-filed issues", () => {
  it("selectArgs reads the body, parseSelected drops engine-filed rows and keeps the rest", () => {
    assert.match(selectArgs("o/r", "no:milestone").at(-1), /body/);
    const rows = [
      { number: 1, labels: lbl("bug"), body: "real" },
      { number: 2, labels: [], title: "fix(env): env.capability_remote (x)", body: ENVSIG },
      { number: 3, labels: lbl("host-task", "followup:host"), body: "" },
      { number: 4, labels: lbl("followup:external"), body: "" },
      { number: 5, labels: lbl("external-prerequisite"), body: "" },
      { number: 6, labels: [], body: "Waiting issues: #1\n<!-- FORGE:WAITERS 1 -->" },
      { number: 7, labels: lbl(ENV_ISSUE_LABEL), body: "" },
    ];
    assert.deepEqual(parseSelected(JSON.stringify(rows)).map((x) => x.number), [1]);
  });
});

describe("env issues are labelled at creation (#6299)", () => {
  it("makeEnvIssue creates the label and files the issue with --label", async () => {
    const calls = [];
    const gh = async (a) => { calls.push(a); if (a[1] === "list") return "[]"; if (a[1] === "create") return "https://x/issues/55"; return ""; };
    const no = await makeEnvIssue({ gh, repo: "o/r" }).ensure({ sig: "env.capability_remote|sops", code: "env.capability_remote", issues: [1], evidence: "e" });
    assert.equal(no, 55);
    assert.ok(calls.some((a) => a[0] === "label" && a[1] === "create" && a.includes(ENV_ISSUE_LABEL)));
    const create = calls.find((a) => a[1] === "create" && a[0] === "issue");
    assert.equal(create[create.indexOf("--label") + 1], ENV_ISSUE_LABEL);
  });
  it("a repo that rejects the label still gets the issue", async () => {
    const gh = async (a) => { if (a[1] === "list") return "[]"; if (a[1] === "create" && a.includes("--label")) throw new Error("label not found"); if (a[1] === "create") return "https://x/issues/56"; return ""; };
    assert.equal(await makeEnvIssue({ gh, repo: "o/r" }).ensure({ sig: "s|a", code: "env.x", issues: [1], evidence: "" }), 56);
  });
});

describe("orchestration.max_engine_filed", () => {
  it("defaults to 3 and is configurable", () => {
    assert.equal(DEFAULT_ENGINE_FILED_CAP, 3);
    assert.equal(readOrchestration("/nonexistent-dir-6299").maxEngineFiled, 3);
  });
});

const harness = ({ script, issues, extra = {} }) => {
  let t = 1_000_000;
  const calls = [], decisions = [];
  return orchestrate({ issues, parallel: 1, readBody: async () => "", now: () => t, pollMs: 1000,
    sleep: async (ms) => { t += Math.max(1, Number(ms) || 0); },
    recovery: { maxAttempts: 1, mechanicalMaxAttempts: 3 },
    envHold: { maxMs: 120_000, watchMs: 30_000 },
    runOne: async (n) => { calls.push(n); t += 1000; const l = script[n] ?? [{ terminalReason: "merged", pr: 1 }]; return l[Math.min(calls.filter((c) => c === n).length - 1, l.length - 1)]; },
    decide: (d) => decisions.push(d), ...extra }).then((rows) => ({ rows, calls, decisions, byIssue: Object.fromEntries(rows.map((r) => [r.issue, r])) }));
};
const envEnd = (tool) => ({ terminalReason: "needs-human", code: "env.capability_docker", detail: `capability ${tool} is missing` }); // #6333: env.capability_remote is never filed as an env issue

describe("a lane on an engine-filed issue never files another env issue (#6299)", () => {
  const seam = () => { const calls = []; return { calls, ensure: async (a) => { calls.push(a); return 900; }, isClosed: async () => false }; };
  it("labelled forge:env: ends held with a reason, ensure never called", async () => {
    const e = seam();
    const r = await harness({ issues: [7], script: { 7: [envEnd("sops")] }, extra: { envIssue: e, issueLabels: async () => [ENV_ISSUE_LABEL] } });
    assert.equal(e.calls.length, 0);
    assert.equal(r.byIssue[7].outcome, "held");
    assert.match(r.byIssue[7].detail, /itself an engine-filed issue/);
    assert.ok(r.decisions.some((d) => d.issue === 7 && /no env issue filed/.test(d.what)));
  });
  it("an unlabelled legacy env issue is recognised by its FORGE:ENVSIG body", async () => {
    const e = seam();
    const r = await harness({ issues: [7], script: { 7: [envEnd("sops")] }, extra: { envIssue: e, readBody: async () => ENVSIG } });
    assert.equal(e.calls.length, 0);
    assert.equal(r.byIssue[7].outcome, "held");
  });
  it("an ordinary issue still files its env issue", async () => {
    const e = seam();
    await harness({ issues: [7], script: { 7: [envEnd("sops")] }, extra: { envIssue: e } });
    assert.equal(e.calls.length, 1);
  });
});

describe("the env re-admit honours the blocked label (#6299)", () => {
  it("an env issue that closed does not re-admit an issue carrying the blocked label", async () => {
    let filed = false; // the label appears after the lane ended (a person or the batch operator adds it)
    const e = { ensure: async () => { filed = true; return 900; }, isClosed: async () => true };
    const r = await harness({ issues: [1], script: { 1: [envEnd("sops"), { terminalReason: "merged", pr: 1 }] }, extra: { envIssue: e, getBlocked: async () => (filed ? [1] : []) } });
    assert.equal(r.calls.length, 1, "never relaunched");
    assert.equal(r.byIssue[1].outcome, "held");
    assert.ok(r.decisions.some((d) => d.issue === 1 && /blocked label/.test(d.what) && /not re-admitted/.test(d.what)));
  });
  it("without the label the same re-admit runs", async () => {
    const e = { ensure: async () => 900, isClosed: async () => true };
    const r = await harness({ issues: [1], script: { 1: [envEnd("sops"), { terminalReason: "merged", pr: 1 }] }, extra: { envIssue: e, getBlocked: async () => [] } });
    assert.equal(r.byIssue[1].outcome, "merged");
  });
});

describe("a batch never dispatches an env issue it filed (#6483)", () => {
  it("env issues from the engine are tracked but never run as lanes, even with a selector that matches them", async () => {
    let polls = 0, no = 0;
    const ac = new AbortController();
    const e = { ensure: async ({ number }) => number ?? 900 + ++no, isClosed: async () => false };
    const script = Object.fromEntries(["sops", "vault", "kms"].map((t, i) => [i + 1, [envEnd(t)]]));
    const r = await harness({ issues: [1, 2, 3], script, extra: { envIssue: e, select: "no:milestone", signal: ac.signal,
      reconcile: { everyMs: 1000, list: async () => { if (++polls > 12) ac.abort(); return []; } } } });
    assert.equal(r.calls.filter((n) => n > 900).length, 0);
    assert.equal(r.decisions.filter((d) => /held engine-filed issue/.test(d.what)).length, 0);
  });
  it("an engine-filed issue that ends invalid is retired and its held waiter is re-admitted", async () => {
    const retired = [];
    let open = true;
    const e = { ensure: async () => 900, isClosed: async () => !open, retire: async ({ number }) => { retired.push(number); open = false; return true; } };
    const r = await harness({ issues: [1, 900], script: { 1: [envEnd("sops"), { terminalReason: "merged", pr: 1 }], 900: [{ terminalReason: "invalid", detail: "not a code defect" }] },
      extra: { envIssue: e, issueLabels: async (n) => (n === 900 ? [ENV_ISSUE_LABEL] : []) } });
    assert.deepEqual(retired, [900]);
    assert.equal(r.byIssue[900].outcome, "invalid");
    assert.equal(r.byIssue[1].outcome, "merged", "the waiter is requeued once the env issue closes");
  });
  it("an ordinary issue that ends invalid is not retired", async () => {
    const retired = [];
    const e = { ensure: async () => 900, isClosed: async () => false, retire: async ({ number }) => { retired.push(number); return true; } };
    await harness({ issues: [5], script: { 5: [{ terminalReason: "invalid", detail: "x" }] }, extra: { envIssue: e } });
    assert.deepEqual(retired, []);
  });
});

// #6333: a host-only capability is re-placed on the host, never filed as an env issue.
import { isHostCapabilityCode } from "./engine-filed.mjs";
describe("host capability codes", () => {
  it("env.capability_remote is a host capability code; other env codes are not", () => {
    assert.ok(isHostCapabilityCode("env.capability_remote"));
    for (const c of ["env.tool_missing", "env.setup_failed", "", null]) assert.ok(!isHostCapabilityCode(c), String(c));
  });
});

describe("#6682 selector excluded counts", () => {
  it("counts held, waiting-dependency and invalid rows; parseSelected still drops held", () => {
    const rows = [
      { number: 1, labels: lbl("bug") },
      { number: 2, labels: lbl("forge:hold") },
      { number: 3, labels: lbl("workflow:waiting-dependency") },
      { number: 4, labels: lbl("workflow:invalid") },
    ];
    const out = parseSelected(JSON.stringify(rows));
    assert.deepEqual(out.map((x) => x.number), [1, 3, 4]);
    assert.deepEqual(out.excluded, { held: 1, heldNumbers: [2], waitingDependency: 1, invalid: 1, merged: 0 });
    assert.deepEqual(excludedCounts([{ number: 9, labels: lbl("bug") }]), { held: 0, heldNumbers: [], waitingDependency: 0, invalid: 0, merged: 0 });
  });
});

describe("#6955: the release's own fix issue is never selector work", () => {
  it("release fix marker is engine-filed and dropped by parseSelected", async () => {
    const seam = realSeam({ repo: "o/r", def: "main", env: {}, cwd: "/tmp", gh: () => { throw new Error("no lookup"); } });
    let item = null;
    seam.fileIssue = async (a) => { item = a.item; return 9; };
    assert.equal(await seam.fileFixIssue({ pr: 7, head: "b48bae6628432906aa96f509eddfe6d49608e725", brief: "b" }), 9);
    assert.match(engineFiledReason({ labels: lbl("review-finding"), body: item.body }), /FORGE:RELEASE_FIX/);
    const rows = [{ number: 1, state: "OPEN", labels: [], body: "plain" }, { number: 2, state: "OPEN", labels: lbl("review-finding"), body: item.body }];
    assert.deepEqual(parseSelected(JSON.stringify(rows)).map((o) => o.number), [1]);
  });
});
