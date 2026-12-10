// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6724: the lean wiring of the flow-ab arm. runCore's fake world lives in lean.test.mjs; this drives the lane state the way runCore
// does (same calls, same order) and guards the call sites in lean.mjs and engine-cli.mjs.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeFlowLane, assignFlowArm } from "../flow/ab.mjs";
import { readFlowKilled } from "../engine-cli.mjs";

const src = (f) => readFileSync(new URL(f, import.meta.url), "utf8");
const flowIssue = (() => { for (let i = 1; ; i++) if (assignFlowArm(i, "measurement") === "flow") return i; })();

describe("flow-ab lane wiring", () => {
  it("logs assignment, the switch and the terminal in order for a flow-arm lane", () => {
    const log = [], l = makeFlowLane({ issue: flowIssue, mode: "ab", type: "measurement" }), st = l.start();
    log.push(st.decision, st.selected, l.switchTo("base_red", "e2e red"), l.terminal("deferred", { rounds: 0 }));
    assert.deepEqual(log.map((e) => e.event), ["DECISION_LOG", "FLOW_SELECTED", "FLOW_SWITCH", "FLOW_TERMINAL"]);
    assert.equal(log[3].workflow, "defer");
  });
  it("lean.mjs wires assignment, the three switches and the terminal, behind ab mode and fail-open", () => {
    const s = src("./lean.mjs");
    assert.match(s, /if \(flowMode === "ab"\)[\s\S]{0,200}import\("\.\.\/flow\/ab\.mjs"\)/);
    for (const sig of ["base_red", "env_unrunnable", "tracker"]) assert.match(s, new RegExp(`flowLane\\.switchTo\\("${sig}"`));
    assert.match(s, /flowLane\.terminal\(reason/);
    assert.match(s, /killed: o\.flowKilled \?\? \[\]/);
  });
  it("mode off and shadow read no history and pass no kill list", () => {
    const dir = mkdtempSync(join(tmpdir(), "flowab-"));
    assert.deepEqual(readFlowKilled(dir), {});
    writeFileSync(join(dir, "forge.yaml"), "flow:\n  mode: shadow\n");
    assert.deepEqual(readFlowKilled(dir), {});
  });
  it("ab mode reverts a type whose 30 flow lanes merged worse than fixed", () => {
    const cwd = mkdtempSync(join(tmpdir(), "flowab-")), runs = mkdtempSync(join(tmpdir(), "flowab-runs-"));
    writeFileSync(join(cwd, "forge.yaml"), "flow:\n  mode: ab\n");
    const lane = (i, arm, outcome) => [{ event: "FLOW_SELECTED", issue: i, workflow: "measurement", mode: "ab", type: "measurement", arm }, { event: "FLOW_TERMINAL", issue: i, workflow: "measurement", outcome }];
    const logs = [...Array.from({ length: 30 }, (_, i) => lane(i, "flow", "needs-human")), ...Array.from({ length: 30 }, (_, i) => lane(100 + i, "fixed", "merged"))];
    logs.forEach((evs, i) => writeFileSync(join(runs, `l${i}.jsonl`), evs.map((e) => JSON.stringify(e)).join("\n") + "\n"));
    assert.deepEqual(readFlowKilled(cwd, null, runs), { flowKilled: ["measurement"] });
  });
});
