// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { tmpDir } from "../tests/_tmp.mjs";
import { join } from "node:path";
import { validateProbes, routeProbes, probesHash, probesEdited, parseProbesMode, runProbes, testerPrompt, probesBuildBlock, parseTesterOutput, PROBES_FILE } from "./probes.mjs";
import { parseVerify } from "./verify.mjs";

const dir = join(import.meta.dirname, "fixtures", "probes");
const fixtures = readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => [f, JSON.parse(readFileSync(join(dir, f), "utf8"))]);

describe("probe schema (#6713)", () => {
  for (const [name, fx] of fixtures) it(`${name}: valid, one probe per deliver requirement`, () => assert.deepEqual(validateProbes(fx.probes, fx.requirements), []));
  const [, fx] = fixtures[0];
  it("rejects a missing probe, a bad tier, a duplicate and an unknown requirement", () => {
    assert.match(validateProbes([], fx.requirements).join("\n"), /R1: no probe/);
    assert.match(validateProbes(fx.probes.map((p) => ({ ...p, tier: "e2e" })), fx.requirements).join("\n"), /tier must be/);
    assert.match(validateProbes([...fx.probes, fx.probes[0]], fx.requirements).join("\n"), /more than one probe/);
    assert.match(validateProbes([{ ...fx.probes[0], requirement: "R9" }], fx.requirements).join("\n"), /not a deliver requirement/);
    assert.match(validateProbes([{ requirement: "R1", tier: "in_process" }], fx.requirements).join("\n"), /action must be/);
    assert.deepEqual(validateProbes("x", fx.requirements), ["probes must be an array"]);
  });
  it("parseTesterOutput reads fenced, wrapped and bare JSON; garbage is null", () => {
    assert.equal(parseTesterOutput("```json\n{\"probes\":[{\"a\":1}]}\n```").length, 1);
    assert.equal(parseTesterOutput("here: [{\"a\":1}] done").length, 1);
    assert.equal(parseTesterOutput("no json"), null);
  });
  it("parseTesterOutput terminates on unparsable replies (#6890)", () => {
    assert.equal(parseTesterOutput("[1, oops]"), null);
    assert.equal(parseTesterOutput("{\"a\": oops}"), null);
    assert.deepEqual(parseTesterOutput("Probes for R1 [see below]:\n[{\"a\":1}]"), [{ a: 1 }]);
  });
});

describe("tier routing (#6713)", () => {
  it("measurement probes go to the post-release list, never in-lane or into the builder prompt", () => {
    for (const [, fx] of fixtures) {
      const r = routeProbes(fx.probes);
      assert.equal(r.inLane.length + r.postRelease.length, fx.probes.length);
      assert.ok(r.inLane.every((p) => p.tier === "in_process") && r.postRelease.every((p) => p.tier === "measurement"));
      for (const p of r.postRelease) assert.ok(!probesBuildBlock(fx.probes).includes(p.action));
    }
  });
});

describe("read-only enforcement (#6713)", () => {
  const [, fx] = fixtures[0], hash = probesHash(fx.probes), text = JSON.stringify(fx.probes);
  it("an untouched file passes; an edit, a deletion or a diff entry fails", () => {
    assert.deepEqual(probesEdited({ hash, current: text, changed: ["src/a.js"] }), []);
    assert.equal(probesEdited({ hash, current: JSON.stringify([]), changed: [] }).length, 1);
    assert.match(probesEdited({ hash, current: null, changed: [] })[0], /deleted/);
    assert.match(probesEdited({ hash, current: text, changed: [PROBES_FILE] })[0], /diff/);
  });
});

describe("mode and tester isolation (#6713)", () => {
  it("defaults to off and never calls the tester", async () => {
    assert.equal(parseProbesMode(undefined), "off"); assert.equal(parseProbesMode("bogus"), "off"); assert.equal(parseProbesMode("Enforce"), "enforce");
    assert.equal(await runProbes({ mode: "off", call: () => assert.fail("called") }), null);
  });
  it("verify.mode keeps local|ci|hybrid; verify.probes is a separate key", () => {
    assert.equal(parseVerify({ mode: "shadow" }).mode, "local");
    assert.equal(parseVerify({ mode: "ci", probes: "enforce" }).probes, "enforce");
    assert.equal("probes" in parseVerify({}), false);
  });
  it("the tester prompt has the issue, requirements and repo map only; probes are written and posted", async () => {
    const [, fx] = fixtures[1], wt = tmpDir("probes-"); mkdirSync(join(wt, ".forge-lean"));
    const posted = []; let seen = null;
    const r = await runProbes({ mode: "shadow", wt, issueBody: "ISSUE-BODY", requirements: fx.requirements, repoMap: "bin/mycli.mjs",
      call: async (a) => { seen = a; return { text: JSON.stringify({ probes: fx.probes }) }; }, post: async (m, b) => posted.push([m, b]) });
    assert.equal(seen.resume, null); assert.equal(seen.noTools, true);
    assert.match(seen.prompt, /ISSUE-BODY[\s\S]*R1[\s\S]*bin\/mycli\.mjs/); assert.doesNotMatch(seen.prompt, /R3: Part of epic/);
    assert.deepEqual(JSON.parse(readFileSync(join(wt, PROBES_FILE), "utf8")), fx.probes);
    assert.equal(posted[0][0][0], "FORGE:PROBES"); assert.equal(r.hash, probesHash(fx.probes));
    assert.match(testerPrompt({ requirements: fx.requirements }), /R2/);
  });
  it("an invalid tester reply writes nothing", async () => {
    const [, fx] = fixtures[0];
    const r = await runProbes({ mode: "shadow", wt: "/nonexistent", requirements: fx.requirements, call: async () => ({ text: "sorry" }), post: async () => assert.fail("posted") });
    assert.equal(r.probes, null); assert.ok(r.problems.length);
  });
});
