// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const md = readFileSync(new URL("../../commands/test-gate.md", import.meta.url), "utf8");
const phase7 = md.split("=== Phase 7: Emitting verdict ===")[1].split("# Emit machine-readable verdict marker")[0];
// Keep only the counting + verdict-selection part (up to the final fi).
const script = 'BATCH_FAILURES=""; BASE_BRANCH=main\n' + phase7.slice(phase7.indexOf("BATCH_FAILURE_COUNT=")).replace(/\necho "="[\s\S]*$/, "\n") + '\necho "VERDICT=$VERDICT"\n';

function verdict(clusterResults) {
  const r = spawnSync("bash", ["-c", `CLUSTER_RESULTS='${clusterResults}'\n${script}`], { encoding: "utf8" });
  assert.equal(r.stderr, "", r.stderr);
  return /VERDICT=(\w+)/.exec(r.stdout)[1];
}

describe("test-gate Phase 7 verdict", () => {
  it("all clusters NOT RUN gives SKIP, not PASS", () => {
    assert.equal(verdict("\\n- api: NOT RUN (needs a running deployment; none declared)"), "SKIP");
  });
  it("a passing cluster still gives PASS", () => {
    assert.equal(verdict("\\n- api: PASS"), "PASS");
    assert.equal(verdict("\\n- api: PASS\\n- web: NOT RUN (needs a running deployment; none declared)"), "PASS");
  });
});
