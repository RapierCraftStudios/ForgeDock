// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { collectProbe, planAffected, affectedCommands, jsRunner, readAffectedMax, AFFECTED_MAX_DEFAULT } from "./affected-tests.mjs";
import { splitPrecheckResults, planPrecheck } from "./precheck.mjs";
import { parseTestsConfig } from "./testengine.mjs";

const cwd = new URL("../..", import.meta.url).pathname;
const cfg = parseTestsConfig(null);
const fixture = (src, extra = {}) => {
  const tree = { "package.json": JSON.stringify({ scripts: { test: "node --test" } }), ...src, ...extra };
  return { files: Object.keys(tree), read: (f) => tree[f] ?? null, cfg };
};
const named = (r, test) => r.commands.some((c) => c.includes(test));

describe("affected tests join the pre-PR round (#6558)", () => {
  it("replay of #6551: a changed bin/lean/sandbox-remote.mjs runs sandbox-provider.contract.test.mjs", () => {
    const r = affectedCommands({ cwd, changed: ["bin/lean/sandbox-remote.mjs"] });
    assert.equal(r.mode, "subset");
    assert.ok(named(r, "bin/lean/sandbox-provider.contract.test.mjs"), r.commands.join("\n"));
  });

  it("replay of #6548: a changed bin/pool/agent.mjs or bin/engine/sandbox-end.mjs runs pool-agent-bundle.test.mjs within the cap", () => {
    for (const f of ["bin/pool/agent.mjs", "bin/engine/sandbox-end.mjs", "bin/pool/cli.mjs"]) {
      const r = affectedCommands({ cwd, changed: [f] });
      assert.ok(named(r, "bin/tests/pool-agent-bundle.test.mjs"), `${f}: ${r.commands.join("\n")}`);
      assert.ok(r.tests.length <= AFFECTED_MAX_DEFAULT, f);
    }
  });

  it("caps the selection, nearest importers first, and chunks the commands", () => {
    const src = { "lib/a.mjs": "export const a = 1;", "lib/mid.mjs": 'import "./a.mjs";' };
    for (let i = 0; i < 30; i++) src[`test/far${String(i).padStart(2, "0")}.test.mjs`] = 'import "../lib/mid.mjs";';
    src["test/zdirect.test.mjs"] = 'import "../lib/a.mjs";';
    const r = planAffected({ ...fixture(src), changed: ["lib/a.mjs"], max: 5, chunk: 2 });
    assert.equal(r.tests.length, 5);
    assert.equal(r.tests[0], "test/zdirect.test.mjs");
    assert.equal(r.dropped, 26);
    assert.equal(r.commands.length, 3);
    for (const c of r.commands) assert.match(c, /^node --test/);
  });

  it("adds nothing when no test imports the change, when the selection is run-everything, or when disabled", () => {
    const f = fixture({ "lib/a.mjs": "export const a = 1;", "lib/lonely.mjs": "export const b = 1;", "test/a.test.mjs": 'import "../lib/a.mjs";' });
    const lone = planAffected({ ...f, changed: ["lib/lonely.mjs"] });
    assert.equal(lone.commands.length, 0);
    assert.equal(lone.mode, "all", "an unmapped file selects everything; left to CI");
    const lock = planAffected({ ...f, changed: ["package.json"] });
    assert.deepEqual([lock.commands, lock.mode], [[], "all"]);
    assert.equal(planAffected({ ...f, changed: ["lib/a.mjs"], max: 0 }).commands.length, 0);
    assert.equal(planAffected({ ...f, changed: [] }).commands.length, 0);
  });

  it("drops tests a declared command already names", () => {
    const f = fixture({ "lib/a.mjs": "export const a = 1;", "test/a.test.mjs": 'import "../lib/a.mjs";', "test/b.test.mjs": 'import "../lib/a.mjs";' });
    const r = planAffected({ ...f, changed: ["lib/a.mjs"], covered: ["node --test test/a.test.mjs"] });
    assert.deepEqual(r.tests, ["test/b.test.mjs"]);
  });

  it("is generic across ecosystems: a python change selects a pytest command, a vitest repo a vitest command", () => {
    const py = planAffected({ ...fixture({ "pkg/__init__.py": "", "pkg/core.py": "X = 1", "tests/test_core.py": "from pkg import core" }), changed: ["pkg/core.py"] });
    assert.deepEqual(py.commands, ["python -m pytest -q tests/test_core.py"]);
    const vt = planAffected({ ...fixture({ "src/a.ts": "export const a = 1", "src/a.test.ts": 'import { a } from "./a"' }, { "package.json": JSON.stringify({ scripts: { test: "vitest run" } }) }), changed: ["src/a.ts"] });
    assert.deepEqual(vt.commands, ["npx vitest run src/a.test.ts"]);
  });

  it("emits no js command when the repo's test script names no known runner, and quotes odd paths", () => {
    assert.equal(jsRunner(() => JSON.stringify({ scripts: { test: "make test" } })), null);
    assert.equal(jsRunner(() => "not json"), null);
    const r = planAffected({ ...fixture({ "lib/a.mjs": "export const a = 1;", "test/it's.test.mjs": 'import "../lib/a.mjs";' }), changed: ["lib/a.mjs"] });
    assert.ok(r.commands[0].includes(`'test/it'\\''s.test.mjs'`), r.commands[0]);
  });

  it("fails open: a broken input yields no commands", () => {
    const r = affectedCommands({ cwd, changed: ["x"], inputs: () => { throw new Error("git gone"); } });
    assert.deepEqual([r.commands, r.mode], [[], "error"]);
  });

  it("reads the cap from forge.yaml, defaulting when absent", () => {
    assert.equal(readAffectedMax("/nonexistent-dir"), AFFECTED_MAX_DEFAULT);
  });

  it("an affected command that fails is a failed check (a builder fix round), and shares the round budget", () => {
    const cmd = "node --test test/b.test.mjs";
    const plan = planPrecheck({ files: ["lib/a.mjs"], learned: ["npm run lint", cmd], verify: { precheckTotalSeconds: 120 } });
    assert.ok(plan.commands.includes(cmd));
    assert.equal(plan.budgetMs, 120000);
    assert.deepEqual(splitPrecheckResults([{ command: cmd, rc: 1, output: "not ok" }, { command: "npm run lint", rc: 0 }]).failed.map((x) => x.command), [cmd]);
  });
});

describe("#6693 collection probe", () => {
  it("maps pytest, jest and vitest to their collection-only form; node --test and compound commands have none", () => {
    assert.equal(collectProbe("python -m pytest -q a.py b.py"), "python -m pytest -q a.py b.py --collect-only -q");
    assert.equal(collectProbe("npx jest a.test.js"), "npx jest a.test.js --listTests");
    assert.equal(collectProbe("npx vitest run a.test.ts"), "npx vitest list a.test.ts");
    assert.equal(collectProbe("node --test${FORGE_HOST_PARALLELISM:+ --test-concurrency=$FORGE_HOST_PARALLELISM} a.test.mjs"), null);
    assert.equal(collectProbe("pytest a.py && make lint"), null);
    assert.equal(collectProbe("make test"), null);
  });
});
