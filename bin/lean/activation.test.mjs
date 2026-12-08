// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readRollouts, detectNewOffKeys, activationFailures, dormancyReport, normalizeFlagState, applyPromotion, coversFlag, rolloutModes, liveDeferralBlocks } from "./activation.mjs";
import { precheck } from "./conformance.mjs";

const cfg = { files: ["config/rollouts.json"], days: 14 };
const DIFF = [
  "diff --git a/config/rollouts.json b/config/rollouts.json", "--- a/config/rollouts.json", "+++ b/config/rollouts.json", "@@ -1,3 +1,5 @@",
  '+  "clearance_exit_routing": false,', '+  "already_on": true,', '-  "old_flag": true', '+  "old_flag": false,',
  "diff --git a/src/other.json b/src/other.json", "--- a/src/other.json", "+++ b/src/other.json", '+  "elsewhere": false,',
].join("\n");
const Q_SHADOW = "Hit > 0 and unbound < 5% in shadow within a week";
const contract = (reqs) => ({ requirements: reqs, deliverables: [], preserve: [], validate: [] });
const pre = (c, newOffKeys) => precheck({ contract: c, result: { requirements: c.requirements.map((r) => ({ id: r.id, status: "implemented" })) }, changedFiles: [], newOffKeys });

describe("activation rows (#4769)", () => {
  it("reads the forge.yaml rollouts registry", () => {
    assert.deepEqual(readRollouts("/x", () => 'rollouts:\n  files: "a.json, b.py"\n  dormant_days: 30\n'), { files: ["a.json", "b.py"], days: 30 });
    assert.equal(readRollouts("/x", () => "engine:\n  path: core\n"), null);
    assert.equal(readRollouts("/x", () => { throw new Error("none"); }), null);
  });

  it("a registry diff yields only new off keys in declared files", () => {
    assert.deepEqual(detectNewOffKeys(cfg, DIFF), ["clearance_exit_routing"]);
    assert.deepEqual(detectNewOffKeys(null, DIFF), []);
  });

  it("a contract without an activation row fails; an owner:promote row or a named deliver row passes", () => {
    const base = { id: "R1", quote: "Ship the clearance routing change", disposition: "deliver" };
    const keys = detectNewOffKeys(cfg, DIFF);
    const bad = pre(contract([base]), keys);
    assert.equal(bad.ok, false); assert.ok(bad.failures.some((f) => f.kind === "activation_missing"));
    const owner = { id: "R2", quote: "Turn it on after shadow", disposition: "defer", bucket: "owner:promote:clearance_exit_routing", why: "w" };
    assert.equal(pre(contract([base, owner]), keys).ok, true);
    assert.equal(pre(contract([base, { ...owner, bucket: "owner:promote:clearance_*" }]), keys).ok, true);
    assert.equal(pre(contract([{ ...base, why: "also flips clearance_exit_routing to the first cohort" }]), keys).ok, true);
    assert.equal(coversFlag({ disposition: "defer", bucket: "owner:promote:other" }, "clearance_exit_routing"), false);
  });

  it("no new off key leaves precheck unchanged", () => {
    assert.equal(pre(contract([{ id: "R1", quote: Q_SHADOW, disposition: "deliver" }]), []).ok, true);
    assert.equal(pre(contract([{ id: "R1", quote: Q_SHADOW, disposition: "deliver" }]), null).ok, true);
  });

  it("an 'in shadow' AC fails when the change ships off with no activation row, and passes with one", () => {
    const ac = { id: "R1", quote: Q_SHADOW, disposition: "deliver" };
    const fails = activationFailures(contract([ac]), ["clearance_exit_routing"]);
    assert.ok(fails.some((f) => f.kind === "mode_unreachable" && /R1 names shadow/.test(f.detail)));
    const row = { id: "R2", quote: "Promote it", disposition: "defer", bucket: "owner:promote:clearance_exit_routing", why: "w" };
    assert.deepEqual(activationFailures(contract([ac, row]), ["clearance_exit_routing"]), []);
  });
});

describe("dormancy report (#4769)", () => {
  const now = Date.parse("2026-10-29T00:00:00Z");
  const introduced = [
    { flag: "EXTRACTION_V2_CANARY_PCT", parent: 21002, since: "2026-06-17" },
    { flag: "clearance_exit_routing", parent: 36817, since: "2026-10-10" },
    { flag: "recent_flag", parent: 1, since: "2026-10-25" },
    { flag: "now_on", parent: 2, since: "2026-01-01" },
    { flag: "egress_country_exploration", parent: 36623, since: "2026-09-01" },
  ];
  const flagState = async (f) => (f === "now_on" ? "on" : "off");
  it("lists still-off flags past N days with days dormant and parent", async () => {
    const r = await dormancyReport({ introduced, flagState, now });
    assert.deepEqual(r.map((x) => [x.flag, x.parent, x.days]), [["EXTRACTION_V2_CANARY_PCT", 21002, 134], ["egress_country_exploration", 36623, 58], ["clearance_exit_routing", 36817, 19]]);
    assert.deepEqual((await dormancyReport({ introduced, flagState, now, days: 60 })).map((x) => x.flag), ["EXTRACTION_V2_CANARY_PCT"]);
  });
  it("a keep-off decision (exact or wildcard) silences the entry", async () => {
    const r = await dormancyReport({ introduced, flagState, now, decisions: [{ flag: "EXTRACTION_V2_*", decision: "keep-off" }, { flag: "egress_country_exploration", decision: "promote" }] });
    assert.deepEqual(r.map((x) => x.flag), ["egress_country_exploration", "clearance_exit_routing"]);
  });
});

describe("#5240 rolloutModes", () => {
  const files = { "config/rollouts.json": '{\n  "t4_retry_byte_gate": "shadow",\n  "other_flag": "on",\n  "unused": "off"\n}', "svc/retry.py": "if rollout('t4_retry_byte_gate'):\n  pass\nother_flag_x = 1", "svc/b.py": "other_flag()" };
  const read = (f) => { if (!(f in files)) throw new Error("ENOENT"); return files[f]; };
  it("reports the mode of flags a changed file names; shadow/off are not live", () => {
    assert.deepEqual(rolloutModes(cfg, ["svc/retry.py", "svc/b.py"], read), [{ flag: "other_flag", mode: "on", live: true }, { flag: "t4_retry_byte_gate", mode: "shadow", live: false }]);
  });
  it("is empty without a registry, an unreadable registry, or a change that names no flag", () => {
    assert.deepEqual(rolloutModes(null, ["svc/retry.py"], read), []);
    assert.deepEqual(rolloutModes(cfg, ["svc/retry.py"], () => { throw new Error("x"); }), []);
    assert.deepEqual(rolloutModes(cfg, ["gone.py"], read), []);
  });
});

describe("liveDeferralBlocks (#5285)", () => {
  const c = { requirements: [{ id: "R1", disposition: "deliver" }, { id: "R3", disposition: "defer", bucket: "post-deploy", why: "live acceptance run" }] };
  it("a live rollout with deferred live acceptance blocks (the #38819 replay)", () => {
    assert.deepEqual(liveDeferralBlocks(c, [{ flag: "alterlab_google_pool", mode: "on", live: true }]), [{ id: "R3", flag: "alterlab_google_pool" }]);
  });
  it("a default-off (inert) rollout or no rollout ships with the deferral", () => {
    assert.deepEqual(liveDeferralBlocks(c, [{ flag: "alterlab_google_pool", mode: "off", live: false }]), []);
    assert.deepEqual(liveDeferralBlocks(c, []), []);
  });
  it("a deferral that is not about live verification does not block", () => {
    assert.deepEqual(liveDeferralBlocks({ requirements: [{ id: "R2", disposition: "defer", bucket: "owner:rotate key", why: "needs a credential" }] }, [{ flag: "f", mode: "on", live: true }]), []);
  });
});

describe("liveDeferralBlocks transferred requirements (#5339)", () => {
  it("a live rollout with a post-deploy e2e/manual requirement transferred to the epic blocks, even without a live bucket", () => {
    const c = { requirements: [{ id: "R2", quote: "Search works against the live web [type:e2e]", disposition: "post-deploy", bucket: "date:2027-01-01" }] };
    assert.deepEqual(liveDeferralBlocks(c, [{ flag: "pool", mode: "on", live: true }]), [{ id: "R2", flag: "pool" }]);
    assert.deepEqual(liveDeferralBlocks(c, [{ flag: "pool", mode: "off", live: false }]), []);
  });
});

describe("#6652 structured dormancy", () => {
  const now = Date.parse("2026-10-29T00:00:00Z");
  const since = "2026-10-09"; // 20 days
  const dcfg = { files: ["r.json"], days: 14, target: 100 };
  const run = async (st, c = dcfg) => (await dormancyReport({ introduced: [{ flag: "f", parent: 1, since }], flagState: async () => st, now, cfg: c })).map((x) => x.reason);
  it("off, shadow 20d and 5% 20d are dormant; 100% and on are not", async () => {
    assert.deepEqual(await run({ mode: "off" }), ["off"]);
    assert.deepEqual(await run({ mode: "shadow" }), ["below_target"]);
    assert.deepEqual(await run({ mode: "percent", percent: 5 }), ["below_target"]);
    assert.deepEqual(await run({ mode: "percent", percent: 100 }), []);
    assert.deepEqual(await run("on"), []);
  });
  it("a per-flag target overrides the registry target", async () => {
    assert.deepEqual(await run({ mode: "percent", percent: 5 }, { ...dcfg, targets: { f: 5 } }), []);
    assert.deepEqual(await run({ mode: "percent", percent: 5 }, { ...dcfg, targets: { "f*": 10 } }), ["below_target"]);
  });
  it("starved exposure (no jobs seen in N days) is dormant even at 100%", async () => {
    const c = { ...dcfg, starvedDays: 7 };
    assert.deepEqual(await run({ mode: "on", lastSeen: "2026-10-01" }, c), ["starved"]);
    assert.deepEqual(await run({ mode: "on", lastSeen: "2026-10-27" }, c), []);
    assert.deepEqual(await run({ mode: "on", lastSeen: "2026-10-01" }), []);
  });
  it("an unrecognised state fails closed to unknown and is reported", async () => {
    assert.deepEqual(await run("canary-ish"), ["unknown"]);
    assert.deepEqual(await run({ mode: "percent", percent: 500 }), ["unknown"]);
    assert.deepEqual(await run(undefined, null), ["off"]);
    assert.equal(normalizeFlagState("weird").mode, "unknown");
  });
  it("string adapters keep working (back-compat)", () => {
    assert.deepEqual(normalizeFlagState("off"), { mode: "off", percent: 0, since: null, exposure: 0, lastSeen: null });
    assert.equal(normalizeFlagState("5%").percent, 5);
    assert.equal(normalizeFlagState("ON").exposure, 100);
  });
  it("without target keys a shadow flag is not reported (behaviour unchanged)", async () => {
    assert.deepEqual(await run("shadow", { files: ["r.json"], days: 14 }), []);
  });
  it("readRollouts reads the optional keys only when declared", () => {
    const y = 'rollouts:\n  files: "a.json"\n  target_exposure: 50\n  starved_days: 7\n  targets: "x=100, y_*=10%, bad"\n  promote_file: ".forge/promote.json"\n';
    assert.deepEqual(readRollouts("/x", () => y), { files: ["a.json"], days: 14, target: 50, starvedDays: 7, targets: { x: 100, "y_*": 10 }, promoteFile: ".forge/promote.json" });
  });
});

describe("#6652 applyPromotion", () => {
  const cfg = { promoteFile: ".forge/promote.json" };
  const read = () => JSON.stringify({ "flag_a": { run: "promote a" }, "grp_*": "promote grp" });
  const owner = [{ flag: "flag_a", decision: "promote", by: "owner", at: "2026-10-28" }];
  it("applies the allow-listed command for a recorded owner decision and audits it", async () => {
    const ran = [];
    const r = await applyPromotion({ cfg, flag: "flag_a", decisions: owner, read, run: async (c) => { ran.push(c); return 0; }, now: 0 });
    assert.deepEqual(ran, ["promote a"]);
    assert.deepEqual(r, { applied: true, flag: "flag_a", cmd: "promote a", by: "owner", at: "1970-01-01T00:00:00.000Z", exit: 0 });
  });
  it("never runs without the key, a decision (a timeout is not one), or an allow-list entry", async () => {
    const run = async () => { throw new Error("must not run"); };
    assert.equal((await applyPromotion({ cfg: {}, flag: "flag_a", decisions: owner, read, run })).reason, "disabled");
    assert.equal((await applyPromotion({ cfg, flag: "flag_a", decisions: [{ flag: "flag_a", decision: "keep-off", by: "o" }], read, run })).reason, "no_owner_decision");
    assert.equal((await applyPromotion({ cfg, flag: "flag_a", decisions: [{ flag: "flag_a", decision: "promote" }], read, run })).reason, "no_owner_decision");
    assert.equal((await applyPromotion({ cfg, flag: "other", decisions: [{ flag: "other", decision: "promote", by: "o" }], read, run })).reason, "not_allow_listed");
    assert.equal((await applyPromotion({ cfg, flag: "flag_a", decisions: owner, read: () => { throw new Error("x"); }, run })).reason, "promote_file_unreadable");
  });
  it("a failing command is not reported applied", async () => {
    const r = await applyPromotion({ cfg, flag: "flag_a", decisions: owner, read, run: async () => 2 });
    assert.equal(r.applied, false); assert.equal(r.reason, "command_failed");
  });
});
