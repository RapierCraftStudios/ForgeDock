// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: BUSL-1.1
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classifyUntypedBlock, blockAction, blockEscalationTask } from "./blockladder.mjs";

const cls = (problem, extra = {}) => classifyUntypedBlock({ problem, ...extra });

describe("#6425 classifyUntypedBlock", () => {
  it("env: tool missing, sandbox, timeout, placement", () => {
    assert.deepEqual([cls("python3.12 interpreter is not installed").kind, cls("python3.12 interpreter is not installed").code], ["env", "env.tool_missing"]);
    assert.equal(cls("the sandbox lacks docker access").code, "env.capability_remote");
    assert.equal(cls("the validate command timed out (exit 124)").code, "env.validate_timeout");
    assert.equal(cls("validate placement: the command runs on another host").code, "env.validate_placement");
  });
  it("env from a recent failed command output", () => {
    assert.equal(cls("cannot proceed", { failures: [{ output: "bash: pnpm: command not found" }] }).code, "env.tool_missing");
  });
  it("contract: an invalid validate command", () => {
    const c = cls("the frozen validate command is rejected: unknown option -q");
    assert.deepEqual([c.kind, c.code], ["contract", "contract.invalid_command"]);
  });
  it("capability is the default; negative examples never match env or contract", () => {
    for (const p of ["the refactor needs a design that touches three modules", "tests fail because the parser drops the last row", "needs live wire capture and prod baselines", "a timeout of 30s is configured in the retry helper", "the token budget is unclear"]) {
      assert.equal(cls(p).kind, "capability", p);
    }
    assert.equal(cls("x", { failures: [{ output: "AssertionError: expected 1 to equal 2" }] }).kind, "capability");
  });
});

describe("#6425 blockAction", () => {
  it("the ladder", () => {
    assert.equal(blockAction({ kind: "env" }), "end-env");
    assert.equal(blockAction({ kind: "contract", route: { tier: "mid" } }), "contract");
    assert.equal(blockAction({ kind: "capability", route: { tier: "mid" }, escalated: false }), "escalate");
    assert.equal(blockAction({ kind: "capability", route: { tier: "mid" }, escalated: true }), "resume");
    assert.equal(blockAction({ kind: "capability", route: { tier: "top" } }), "resume");
    assert.equal(blockAction({ kind: "capability", route: null }), "resume");
  });
  it("the fresh-session task carries the problem and the work so far", () => {
    assert.match(blockEscalationTask("stuck on X", " a.js | 2 +-"), /stuck on X[\s\S]*a\.js/);
    assert.match(blockEscalationTask("stuck", ""), /No commits/);
  });
});
