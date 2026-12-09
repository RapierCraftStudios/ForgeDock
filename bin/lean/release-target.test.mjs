// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { deployHookOf, parseHookUrl, resolveTarget, targetArgs, targetMarker, parseTargets, checkTargets } from "./release-target.mjs";

const REL = "a".repeat(40), STG = "b".repeat(40);

describe("#6831 release verification target", () => {
  it("no hook: the target is the release head, no URL", async () => {
    const t = await resolveTarget({ config: {}, sha: REL, run: () => assert.fail("no hook to run") });
    assert.deepEqual(t, { sha: REL, url: null, source: "release-head" });
    assert.equal(targetArgs(t), ` --head ${REL}`);
  });
  it("the hook (flat config or verify.deploy) gets the release sha and its last line is the URL", async () => {
    const calls = [];
    const run = async (cmd, o) => { calls.push([cmd, o]); return { code: 0, stdout: "deploying...\nhttps://rc-1.example.test/app\n", stderr: "" }; };
    for (const config of [{ verify: { deploy: " ./deploy-rc.sh " } }, { verifyDeploy: "./deploy-rc.sh" }]) {
      const t = await resolveTarget({ config, sha: REL, run });
      assert.deepEqual(t, { sha: REL, url: "https://rc-1.example.test/app", source: "candidate-deploy" });
      assert.equal(targetArgs(t), ` --head ${REL} --target-url https://rc-1.example.test/app`);
    }
    assert.deepEqual(calls[0], ["./deploy-rc.sh", { sha: REL, env: { FORGE_RELEASE_SHA: REL } }]);
  });
  it("a failing hook, a hook with no URL, or one that cannot run is an error, never a fallback to staging", async () => {
    const cfg = { verifyDeploy: "x" };
    assert.match((await resolveTarget({ config: cfg, sha: REL, run: async () => ({ code: 3, stdout: "", stderr: "boom\n" }) })).error, /failed.*exit 3.*boom/);
    assert.match((await resolveTarget({ config: cfg, sha: REL, run: async () => ({ code: 0, stdout: "done\n" }) })).error, /printed no URL/);
    assert.match((await resolveTarget({ config: cfg, sha: REL, run: async () => { throw new Error("ENOENT"); } })).error, /could not run: ENOENT/);
    assert.match((await resolveTarget({ config: {}, sha: "nope", run: async () => ({}) })).error, /no release head sha/);
  });
  it("parseHookUrl / deployHookOf are strict", () => {
    assert.equal(parseHookUrl("a\nftp://x\n"), null);
    assert.equal(parseHookUrl("https://x.test/y z"), null);
    assert.equal(deployHookOf({ verify: { deploy: "   " } }), null);
    assert.equal(deployHookOf(null), null);
  });
  it("markers round-trip", () => {
    const text = `${targetMarker({ check: "api", sha: REL, url: "https://rc.test" })}\n${targetMarker({ check: "cli", sha: REL, url: null })}\nFORGE:TEST_GATE:RESULT=PASS`;
    assert.deepEqual(parseTargets(text), [{ check: "api", sha: REL, url: "https://rc.test" }, { check: "cli", sha: REL, url: null }]);
  });
  it("a check that ran against another sha fails the gate; so does another URL, or a URL with no hook", () => {
    const head = { sha: REL, url: null };
    const bad = checkTargets({ text: `${targetMarker({ check: "api", sha: STG, url: null })}\nFORGE:TEST_GATE:RESULT=PASS`, target: head });
    assert.equal(bad.ok, false);
    assert.match(bad.reasons[0], /api ran against bbbbbbbb, not the release head aaaaaaaa/);
    const other = checkTargets({ text: targetMarker({ check: "api", sha: REL, url: "https://staging.example.test" }), target: head });
    assert.match(other.reasons[0], /https:\/\/staging\.example\.test, not the release head checkout/);
    const wrongUrl = checkTargets({ text: targetMarker({ check: "api", sha: REL, url: "https://staging.example.test" }), target: { sha: REL, url: "https://rc.test" } });
    assert.match(wrongUrl.reasons[0], /not https:\/\/rc\.test/);
    const noUrl = checkTargets({ text: targetMarker({ check: "api", sha: REL, url: null }), target: { sha: REL, url: "https://rc.test" } });
    assert.equal(noUrl.ok, false);
  });
  it("matching sha (and URL) passes; a PASS with no recorded target fails; SKIP and BLOCK need none", () => {
    assert.equal(checkTargets({ text: `${targetMarker({ check: "api", sha: REL.slice(0, 12), url: "https://rc.test" })}\nFORGE:TEST_GATE:RESULT=PASS`, target: { sha: REL, url: "https://rc.test" } }).ok, true);
    assert.match(checkTargets({ text: "FORGE:TEST_GATE:RESULT=PASS", target: { sha: REL, url: null } }).reasons[0], /without recording the sha/);
    assert.equal(checkTargets({ text: "FORGE:TEST_GATE:RESULT=SKIP", target: { sha: REL, url: null } }).ok, true);
    assert.equal(checkTargets({ text: "FORGE:TEST_GATE:RESULT=BLOCK", target: { sha: REL, url: null } }).ok, true);
    assert.equal(checkTargets({ text: "", target: null }).ok, false);
  });
});
