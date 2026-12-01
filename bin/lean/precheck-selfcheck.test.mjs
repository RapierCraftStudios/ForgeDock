// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// `forgedock check precheck`: the builder's in-session run of the engine's own precheck command set.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../tests/_tmp.mjs";
import { precheckCheckFromCli } from "../engine-cli.mjs";
import { planPrecheck, CHECK_PLAN_FILE } from "./precheck.mjs";
import { deriveCiPrecheck, parseCiPrecheckConfig } from "./ci-precheck.mjs";
import { parsePreflightEvents, precheckSummary, precheckCleanOnTree, PREFLIGHT_LOG_FILE, PRECHECK_SELFCHECK_EVENT } from "./preflight-log.mjs";

const git = (cwd, ...a) => { const r = spawnSync("git", a, { cwd, encoding: "utf8" }); if (r.status !== 0) throw new Error(r.stderr); return r.stdout; };
const step = (command, extra = {}) => ({ name: command, command, cwd: ".", kind: "check", ...extra });
const CI_PLAN = { version: 1, repo: "/wt", jobs: [
  { id: "gha:ci:lint", source: "github-actions", name: "Lint", workflow: ".github/workflows/ci.yml", steps: [step("pnpm lint")], services: [] },
  { id: "gha:ci:unit", source: "github-actions", name: "Unit tests", workflow: ".github/workflows/ci.yml", steps: [step("pnpm test")], services: [] },
] };
const PLANFILE = { v: 1, base: "main", mode: "local", learned: ["node scripts/learned-check.mjs"], invariants: [], maxMinutes: null, precheckTotalSeconds: 600, precheckTimeoutSeconds: 300,
  ci: { cfg: parseCiPrecheckConfig(null), lane: "main", required: ["Lint", "Unit tests"] } };

function lane() {
  const repo = tmpDir("prechk-");
  git(repo, "init", "-q", "-b", "main"); git(repo, "config", "user.email", "t@example.com"); git(repo, "config", "user.name", "t");
  writeFileSync(join(repo, "a.js"), "export const a = 1;\n"); git(repo, "add", "."); git(repo, "commit", "-qm", "base");
  git(repo, "checkout", "-qb", "feat"); writeFileSync(join(repo, "a.js"), "export const a = 2;\n"); git(repo, "commit", "-qam", "change");
  mkdirSync(join(repo, ".forge-lean"), { recursive: true });
  writeFileSync(join(repo, ".forge-lean/contract.json"), "{}\n");
  writeFileSync(join(repo, CHECK_PLAN_FILE), JSON.stringify(PLANFILE));
  return repo;
}
const run = (repo, results = {}) => {
  const ran = [], out = [];
  const deps = { out: (l) => out.push(l), ciLocalPlan: async () => CI_PLAN,
    runCommand: async ({ command }) => { ran.push(command); return results[command] ?? { rc: 0, output: "" }; } };
  return precheckCheckFromCli(["--repo", repo], deps).then((r) => ({ r, ran, out: out.join("\n") }));
};
const events = (repo) => parsePreflightEvents(readFileSync(join(repo, PREFLIGHT_LOG_FILE), "utf8"));

describe("forgedock check precheck", () => {
  it("runs the same command set the engine plans: learned commands plus the CI-derived jobs, selected by planPrecheck", async () => {
    const repo = lane();
    const { r, ran } = await run(repo);
    const derived = await deriveCiPrecheck({ buildPlan: async () => CI_PLAN, required: PLANFILE.ci.required, cfg: PLANFILE.ci.cfg, wt: repo, base: "main", lane: "main", files: ["a.js"], perCommandMs: 300000, writeFile: async () => {} });
    const expected = planPrecheck({ testMap: null, files: ["a.js"], learned: [...PLANFILE.learned, ...derived.commands.map((c) => c.command)], verify: { mode: "local", precheckTotalSeconds: 600, precheckTimeoutSeconds: 300, invariants: [] } }).commands;
    assert.equal(derived.commands.length, 2);
    assert.deepEqual([...ran].sort(), [...expected].sort());
    assert.ok(ran.includes("node scripts/learned-check.mjs") && ran.some((c) => /ci-local/.test(c)));
    assert.equal(r.ok, true); assert.equal(r.exitCode, 0);
  });

  it("a failing command prints its exact output, writes the full log, exits 1 and records PRECHECK_SELFCHECK with the failing commands and the tree hash", async () => {
    const repo = lane();
    const { r, out } = await run(repo, { "node scripts/learned-check.mjs": { rc: 1, output: "eslint-suppressions.json: 3 stale entries\nEXACT-LINE" } });
    assert.equal(r.exitCode, 1); assert.equal(r.ok, false);
    assert.match(out, /FAIL precheck `node scripts\/learned-check\.mjs` \(exit 1\)/); assert.match(out, /EXACT-LINE/);
    assert.match(readFileSync(join(repo, r.failing[0].logPath), "utf8"), /3 stale entries/);
    const [e] = events(repo);
    assert.equal(e.event, PRECHECK_SELFCHECK_EVENT); assert.equal(e.ok, false);
    assert.deepEqual(e.failing_commands, ["node scripts/learned-check.mjs"]); assert.match(e.fingerprint, /^[0-9a-f]{64}$/);
    assert.ok(e.ran.length >= 1);
  });

  it("a clean run records ok with the tree hash; an unrunnable derived job (ci-local degraded) is left to CI, not a failure", async () => {
    const repo = lane();
    const ciCmd = (await deriveCiPrecheck({ buildPlan: async () => CI_PLAN, required: ["Lint"], cfg: PLANFILE.ci.cfg, wt: repo, base: "main", lane: "main", files: ["a.js"], perCommandMs: 300000, writeFile: async () => {} })).commands[0].command;
    writeFileSync(join(repo, CHECK_PLAN_FILE), JSON.stringify({ ...PLANFILE, ci: { ...PLANFILE.ci, required: ["Lint"] } }));
    const { r } = await run(repo, { [ciCmd]: { rc: 2, output: "CI_LOCAL_RESULT: DEGRADED reason=no yq" } });
    assert.equal(r.ok, true);
    const e = events(repo).at(-1); assert.equal(e.ok, true); assert.ok(e.fingerprint);
  });

  it("the clean event on an unchanged tree is detected by the engine's tree hash; an edit makes it stale", async () => {
    const repo = lane();
    const { r } = await run(repo);
    const evs = events(repo);
    assert.deepEqual(precheckSummary(evs), { precheck_preflight_ran: true, precheck_preflight_clean: true });
    assert.equal(precheckCleanOnTree(evs, r.fingerprint), true);
    assert.equal(precheckCleanOnTree(evs, "0".repeat(64)), false);
    assert.equal(precheckCleanOnTree([{ ...evs[0], ok: false }], r.fingerprint), false);
    assert.equal(precheckCleanOnTree([{ ...evs[0], by: "engine" }], r.fingerprint), false, "the engine's own run is not the builder's");
    assert.deepEqual(precheckSummary([]), { precheck_preflight_ran: false, precheck_preflight_clean: false });
  });
});
