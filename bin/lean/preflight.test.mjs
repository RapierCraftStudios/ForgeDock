// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, delimiter } from "node:path";
import { manifestDepOwner, venvPythonRewrite, testRunnerProblems, shellSegments, pythonImports, nodeImports, preflightProbes, preflightProblems, runProbeMiss, unsetEnvVars, runPreflight, knownToContract, contractCommands, depInstallFailures, toolMissingInstalls, testRunSummary, projectBinDirs, withLocalBins, collectOnlyCommand, collectImportMiss, declaredEnv, hostEnvDefects } from "./preflight.mjs";
import { runCheckCommand } from "./effects.mjs";
import { repoTracks } from "./conformance.mjs";
import { tmpDir } from "../tests/_tmp.mjs";

const C = (...commands) => ({ deliverables: [], validate: commands.map((command, i) => ({ id: `V${i + 1}`, command })) });
const needs = (c, o) => preflightProbes(c, o).probes.map((p) => [p.kind, p.tool, p.interp ?? null, p.ids.join(",")]);

describe("#4328 validate preflight: what a command needs", () => {
  it("splits on && || | ; and newlines, keeps quotes and $(...) whole", () => {
    assert.deepEqual(shellSegments(`cd a && python3 -c "import yaml; print('x | y')" | tee "$TMPDIR/o" ; git diff $(git merge-base HEAD origin/x) -- a || true`),
      [["cd", "a"], ["python3", "-c", "import yaml; print('x | y')"], ["tee", "$TMPDIR/o"], ["git", "diff", "$(git merge-base HEAD origin/x)", "--", "a"], ["true"]]);
  });
  it("python -c imports and -m modules (top-level, absolute only); node -e bare packages", () => {
    assert.deepEqual(pythonImports("import yaml, os.path as p\nfrom jsonschema.validators import x; from . import y; from __future__ import annotations; __import__('toml')"), ["yaml", "os", "jsonschema", "toml"]);
    assert.deepEqual(nodeImports(`const z=require("zod"); import("@scope/pkg/sub"); import fs from "node:fs"; require("./x"); require("path")`), ["zod", "@scope/pkg"]);
  });
  it("probes each bare executable, a bare python's modules and node -e packages, deduped across validate ids", () => {
    assert.deepEqual(needs(C(`FOO=1 python3 -c "import yaml,json"`, "python3 -m pytest -q tests/x.py && jq . a.json", `node -e "require('zod')"`, "python3 -c 'import yaml'")), [
      ["command", "python3", null, "V1,V2,V4"], ["python-module", "yaml", "python3", "V1,V4"], ["python-module", "json", "python3", "V1"],
      ["python-module", "pytest", "python3", "V2"], ["command", "jq", null, "V2"], ["command", "node", null, "V3"], ["node-module", "zod", "node", "V3"]]);
  });
  it("wrappers and paths: only the wrapper is probed; ./script and .venv/bin/python and $VAR never are", () => {
    assert.deepEqual(needs(C(`uv run python -c "import yaml"`, "./scripts/check.sh", `.venv/bin/python -c "import yaml"`, "$PY -m x", "npx vitest run a.test.ts")),
      [["command", "uv", null, "V1"], ["command", "npx", null, "V5"]]);
  });
  it("skips names the repo tracks and names a deliverable's change adds", () => {
    const c = { ...C(`python3 -c "import app, yaml"`, `node -e "require('left-pad')"`), deliverables: [{ id: "D1", path: "package.json", change: "add devDependency left-pad for the check" }] };
    assert.deepEqual(needs(c, { repoHas: repoTracks(["app/__init__.py"]) }).map((x) => x[1]), ["python3", "yaml", "node"]);
  });
  it("caps the probes and reports the dropped count", () => {
    const r = preflightProbes(C(Array.from({ length: 25 }, (_, i) => `tool${i}`).join(" && ")), { cap: 20 });
    assert.equal(r.probes.length, 20); assert.equal(r.dropped, 5);
  });
  it("a problem line names the ids, the kind and the tool and forbids a global install", () => {
    const [p] = preflightProblems([{ ids: ["V5"], tool: "yaml", kind: "python-module", interp: "python3" }]);
    assert.match(p, /^V5: needs Python module 'yaml' \(for python3\), which this host lacks/);
    assert.match(p, /repo's own toolchain .*never a global install/);
  });
  it("the probes are real read-only shell checks: present tools pass, absent ones fail", async () => {
    const dir = tmpDir("preflight-");
    mkdirSync(join(dir, "node_modules", "here"), { recursive: true }); writeFileSync(join(dir, "node_modules", "here", "package.json"), "{}");
    mkdirSync(join(dir, "sub"));
    const probes = preflightProbes(C("bash -c true", "no-such-tool-4328 --x", `node -e "require('here'); require('fs'); require('absent-pkg-4328')"`)).probes;
    const rc = {};
    for (const p of probes) rc[`${p.kind}:${p.tool}`] = (await runCheckCommand({ command: p.probe, cwd: join(dir, "sub"), timeoutMs: 15000 })).rc;
    assert.equal(rc["command:bash"], 0); assert.notEqual(rc["command:no-such-tool-4328"], 0);
    assert.equal(rc["command:node"], 0); assert.equal(rc["node-module:here"], 0, "found in an ancestor node_modules");
    assert.notEqual(rc["node-module:absent-pkg-4328"], 0);
    const py = preflightProbes(C(`python3 -c "import json, no_such_mod_4328"`)).probes.filter((p) => p.kind === "python-module");
    if ((await runCheckCommand({ command: "python3 -c pass", cwd: dir })).rc === 0) { // #5753: a Windows Store python3 stub is on PATH but runs nothing
      assert.deepEqual(await Promise.all(py.map(async (p) => (await runCheckCommand({ command: p.probe, cwd: dir })).rc !== 0)), [false, true]);
    }
  });
});

describe("#4393 validate preflight: running the command on base", () => {
  const known = knownToContract({ deliverables: [{ id: "D1", path: "tools/new_check.py", change: "add module newlib" }], repro_test: { path: "test/r.test.mjs" } }, ["shared/detection/__init__.py", "scripts/run.sh"]);
  it("unrunnable: a missing module, command or path; a repo-tracked or deliverable-named module is not the host", () => {
    assert.deepEqual(runProbeMiss({ rc: 1, output: "Traceback (most recent call last):\nModuleNotFoundError: No module named 'httpx'\n" }, known),
      { tool: "httpx", kind: "python-module", line: "ModuleNotFoundError: No module named 'httpx'" });
    assert.equal(runProbeMiss({ rc: 1, output: "ModuleNotFoundError: No module named 'shared'" }, known), null);
    assert.equal(runProbeMiss({ rc: 1, output: "ModuleNotFoundError: No module named 'newlib'" }, known), null);
    assert.equal(runProbeMiss({ rc: 127, output: "bash: line 1: jq: command not found" }, known).tool, "jq");
    assert.deepEqual(runProbeMiss({ rc: 127, output: "bash: line 1: ./scripts/gone.sh: No such file or directory" }, known), { tool: "./scripts/gone.sh", kind: "path", line: "bash: line 1: ./scripts/gone.sh: No such file or directory" });
    assert.equal(runProbeMiss({ rc: 2, output: "python3: can't open file '/wt/x/tools/old.py': [Errno 2] No such file or directory" }, known).kind, "path");
  });
  it("runs: passes, RED test failures, timeouts and paths the change adds are no miss", () => {
    for (const r of [{ rc: 0, output: "" }, { rc: 1, output: "AssertionError: expected 1 to equal 2" }, { rc: 124, output: "ModuleNotFoundError: No module named 'httpx'\n(timed out after 30s)" },
      { rc: 2, output: "python3: can't open file '/wt/x/tools/new_check.py': [Errno 2] No such file or directory" }, { rc: 4, output: "ERROR: file or directory not found: tests/test_new.py" },
      { rc: 1, output: "Could not find '/wt/x/test/r.test.mjs'" }, { rc: 1, output: "cat: data.json: No such file or directory" }]) assert.equal(runProbeMiss(r, known), null, r.output);
  });
  it("unset env vars: empty or unset, outside single quotes, not assigned or defaulted by the command", () => {
    assert.deepEqual(unsetEnvVars(`cat "$TMPDIR/x" && echo \${OUT} '$SINGLE' \\$ESC \${D:-1} $? $HOME`, { TMPDIR: "", HOME: "/h" }), ["TMPDIR", "OUT"]);
    assert.deepEqual(unsetEnvVars(`X=1; echo $X; export Y=2 && echo "$Y"; for F in a b; do echo $F; done; echo $SET`, { SET: "s" }), []);
  });
  it("runPreflight runs every command with the env and a capped timeout, skips ids, honours the budget and reverts only what the runs changed", async () => {
    const ran = [], gits = [];
    let clock = 0, st = " M kept.js\n";
    const run = async (a) => { ran.push([a.command, a.timeoutMs, a.env.K]); clock += 70000; st += "?? new.log\n M src/a.js\n"; return { rc: 1, output: a.command === "c1" ? "ModuleNotFoundError: No module named 'httpx'" : "" }; };
    const git = async (args) => { gits.push(args.join(" ")); return args[0] === "status" ? st : ""; };
    const contract = { validate: ["c1", "c2", "c3", "c4"].map((command, i) => ({ id: `V${i + 1}`, command })) };
    const r = await runPreflight({ contract, run, git, env: { K: "v" }, skipIds: ["V2"], now: () => clock });
    assert.deepEqual(ran, [["c1", 30000, "v"], ["c3", 30000, "v"]]);
    assert.deepEqual(r.misses.map((m) => [m.ids, m.tool, m.kind, m.source]), [[["V1"], "httpx", "python-module", "run"]]);
    assert.deepEqual(r.skipped, ["V4"]);
    assert.deepEqual(r.reverted, ["new.log", "src/a.js"]);
    assert.deepEqual(gits.filter((g) => !g.startsWith("status")), ["clean -fdq -- new.log", "checkout -- src/a.js"], "kept.js was dirty before: untouched");
  });
  it("problem lines name the id, the tool and the observed line, or the env var", () => {
    const [run, env] = preflightProblems([{ ids: ["V4"], tool: "httpx", kind: "python-module", source: "run", line: "ModuleNotFoundError: No module named 'httpx'" }, { ids: ["V2"], tool: "TMPDIR", kind: "env-var", source: "env" }]);
    assert.match(run, /^V4: running it on the base worktree stopped before any test ran: needs Python module 'httpx' \(`ModuleNotFoundError[^`]*`\)[\s\S]*repo's own toolchain .*never a global install/);
    assert.match(env, /^V2: uses \$TMPDIR, which is unset or empty in the lane environment/);
  });
  it("a real run: a missing module is a miss, a failing test is not", async () => {
    const dir = tmpDir("preflight-run-");
    const git = async () => "";
    const contract = C(`node -e "require('absent-pkg-4393')"`, `node -e "process.exit(1)"`);
    const r = await runPreflight({ contract, run: (a) => runCheckCommand({ ...a, cwd: dir }), git });
    assert.deepEqual(r.misses.map((m) => [m.ids[0], m.tool]), [["V1", "absent-pkg-4393"]]);
  });
});

describe("testRunnerProblems (#4857)", () => {
  const runners = { "services/worker": "poetry -C services/worker run" };
  it("flags a validate on a mapped path that skips its runner", () => {
    const p = testRunnerProblems(C("python3 -m pytest services/worker/tests/test_a.py"), runners);
    assert.equal(p.length, 1);
    assert.match(p[0], /V1: touches services\/worker\//);
  });
  it("accepts the runner, other paths, and no config", () => {
    assert.deepEqual(testRunnerProblems(C("poetry -C services/worker run pytest tests/test_a.py"), runners), []);
    assert.deepEqual(testRunnerProblems(C("node --test bin/lean/x.test.mjs"), runners), []);
    assert.deepEqual(testRunnerProblems(C("pytest services/worker/t.py"), null), []);
  });
});

describe("#5020 repro_test is probed like a validate command", () => {
  const c = { validate: [{ id: "V1", command: "node --test a.test.mjs" }], repro_test: { path: "t.py", id: "t", command: "madeuptool --run t.py" } };
  it("contractCommands lists validate entries then the repro_test", () => {
    assert.deepEqual(contractCommands(c).map((x) => x.id), ["V1", "repro_test"]);
    assert.deepEqual(contractCommands({ repro_test: "none" }), []);
  });
  it("preflightProbes probes the repro command's tool", () => {
    const { probes } = preflightProbes(c);
    assert.ok(probes.some((p) => p.tool === "madeuptool" && p.ids.includes("repro_test")));
  });
});

describe("#5447 unrunnable tests: install classification and the Tests summary", () => {
  it("a failed install covering a changed source file blocks; an unrelated one is logged", () => {
    const results = [{ status: "failed", eco: "poetry", dir: "services/cortex", reason: "install failed" }, { status: "failed", eco: "npm", dir: "web", reason: "ERESOLVE" }, { status: "miss-installed", eco: "uv", dir: "." }];
    const r = depInstallFailures({ results, changedFiles: ["services/cortex/app/x.py", "README.md"] });
    assert.deepEqual(r.block.map((f) => [f.code, f.kind, f.tool]), [["env.tool_missing", "dep_install", "poetry"]]);
    assert.equal(r.logged.length, 1); assert.match(r.logged[0], /npm in web/);
    assert.deepEqual(depInstallFailures({ results: [{ status: "failed", eco: null, reason: "x" }], changedFiles: ["a.py"] }).block, []);
  });
  it("a root install failure does not block for a file owned by a nested project", () => {
    const results = [{ status: "failed", eco: "uv", dir: ".", reason: "r" }, { status: "hit", eco: "uv", dir: "svc" }];
    assert.deepEqual(depInstallFailures({ results, changedFiles: ["svc/a.py"] }).block, []);
    assert.equal(depInstallFailures({ results, changedFiles: ["top.py"] }).block.length, 1);
  });
  it("#5651 a row coded env.tool_missing blocks without a changed-file match", () => {
    const r = depInstallFailures({ results: [{ status: "failed", eco: "poetry", dir: ".", code: "env.tool_missing", reason: "no python satisfying the declared range" }], changedFiles: ["README.md"] });
    assert.equal(r.block.length, 1);
    assert.equal(r.block[0].code, "env.tool_missing");
  });
  it("#5804 toolMissingInstalls picks tool-not-found and env.tool_missing rows only, naming the spawned binary", () => {
    const r = toolMissingInstalls([
      { status: "failed", eco: "pnpm", dir: ".", reason: "tool not found: spawn pnpm ENOENT" },
      { status: "failed", eco: "poetry", dir: "svc", code: "env.tool_missing", reason: "poetry is not available under python3.12" },
      { status: "failed", eco: "npm", dir: ".", reason: "install failed: ERESOLVE" },
      { status: "hit", eco: "uv", reason: "tool not found: spawn uv ENOENT" },
    ], { files: ["./svc/app/main.py"] });
    assert.deepEqual(r.map((m) => m.tool), ["pnpm", "poetry"]);
    assert.match(r[1].label, /^poetry in svc: /);
    assert.deepEqual(toolMissingInstalls(null), []);
  });
  it("#5804 a sub-project install counts only when a named or deliverable path is under it; the root install always counts", () => {
    const rows = [{ status: "failed", eco: "poetry", dir: "services/worker", reason: "tool not found: spawn poetry ENOENT" }];
    assert.deepEqual(toolMissingInstalls(rows), [], "no files place the change: the gate judges it");
    assert.deepEqual(toolMissingInstalls(rows, { files: ["web/src/a.ts", "services/workers/x.py"] }), [], "a sibling prefix is not under it");
    assert.deepEqual(toolMissingInstalls(rows, { files: ["services/worker/app.py"] }).map((m) => m.tool), ["poetry"]);
    assert.deepEqual(toolMissingInstalls([{ status: "failed", eco: "pnpm", reason: "tool not found: spawn pnpm ENOENT" }]).map((m) => m.tool), ["pnpm"], "no dir is the root");
  });
  it("testRunSummary counts declared, ran, red->green and skipped(reason)", () => {
    const c = { validate: [{ id: "V1", command: "a" }, { id: "V2", command: "b" }], repro_test: { command: "c" } };
    const t = testRunSummary({ contract: c, failures: [{ kind: "validate_env", detail: "validate V2 (`b`) could not run" }], repro: { base: "FAILED", head: "RAN" } });
    assert.deepEqual(t, { declared: 3, ran: 2, redGreen: 1, skipped: [{ id: "V2", reason: "validate_env" }] });
  });
});

describe("#6447 declaredEnv none", () => {
  it("#6447 declaredEnv none: none, -, None, n/a mean no requirement", () => {
    for (const env of ["none", "-", "None", "n/a", "NA", ""]) assert.deepEqual(declaredEnv({ test_plan: { env } }), [], env);
    assert.deepEqual(declaredEnv({ test_plan: [{ requirement: "R1", env: "none" }, { requirement: "R2", env: "-" }] }), []);
    assert.deepEqual(declaredEnv({ test_plan: { env: "none, pytest" } }), ["pytest"]);
    assert.deepEqual(declaredEnv({ test_plan: { env: "nonexistent-tool" } }), ["nonexistent-tool"], "only the whole word is a sentinel");
  });
});

describe("#5447 declaredEnv", () => {
  it("reads test_plan.env tool names", async () => {
    const { declaredEnv } = await import("./preflight.mjs");
    assert.deepEqual(declaredEnv({ test_plan: { env: ["pytest", { tool: "uv" }, "bad name"] } }), ["pytest", "uv"]);
    assert.deepEqual(declaredEnv({ test_plan: [{ requirement: "R1", env: "pytest, uv" }, { requirement: "R2" }] }), ["pytest", "uv"]);
    assert.deepEqual(declaredEnv({}), []);
    // #5590: fixtures and libraries are not executables
    assert.deepEqual(declaredEnv({ test_plan: { env: ["pytest", "caplog", "FakeRedis", "tmp_path", "node", "psql"] } }), ["pytest", "node", "psql"]);
    // a test file named in env is not a host tool (#5651 parked env.tool_missing on depcache.test.mjs)
    assert.deepEqual(declaredEnv({ test_plan: [{ requirement: "R1", env: ["depcache.test.mjs", "conftest.py", "node", "python3.12"] }] }), ["node", "python3.12"]);
  });
});

describe("project-local executables (#5592 3d/9)", () => {
  const mkBin = (wt, rel, name) => { const d = join(wt, rel); mkdirSync(d, { recursive: true }); writeFileSync(join(d, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 }); };
  it("finds root and monorepo-service .venv/bin and node_modules/.bin, existing dirs only", () => {
    const wt = tmpDir("fd-localbin-");
    mkBin(wt, "services/cortex/.venv/bin", "pytest"); mkBin(wt, "web/node_modules/.bin", "vitest"); mkBin(wt, ".venv/bin", "ruff");
    const dirs = projectBinDirs(wt, ["pyproject.toml", "services/cortex/poetry.lock", "services/other/uv.lock", "web/package.json", "web/node_modules/x/package.json"]);
    assert.deepEqual(dirs, [join(wt, ".venv/bin"), join(wt, "web/node_modules/.bin"), join(wt, "services/cortex/.venv/bin")]);
  });
  it("a command probe over PATH + local bins finds a venv-only pytest (the tool check no longer says 'lacks pytest')", async () => {
    const wt = tmpDir("fd-localbin-");
    mkBin(wt, "services/cortex/.venv/bin", "pytest-fd5592");
    const contract = { validate: [{ id: "V1", command: "pytest-fd5592 -q" }] };
    const { probes } = preflightProbes(contract);
    assert.equal(probes[0].kind, "command");
    const base = process.env.PATH;
    assert.notEqual((await runCheckCommand({ command: probes[0].probe, cwd: wt, env: { PATH: base } })).rc, 0, "absent from plain PATH");
    const local = projectBinDirs(wt, ["services/cortex/poetry.lock"]);
    assert.equal((await runCheckCommand({ command: probes[0].probe, cwd: wt, env: { PATH: withLocalBins(base, local) } })).rc, 0);
  });
  it("local bins go after the lane PATH, never ahead, and are not duplicated", () => {
    assert.equal(withLocalBins(["/a", "/b"].join(delimiter), ["/c", "/a"]), ["/a", "/b", "/c"].join(delimiter)); // #5753: the host PATH delimiter (; on Windows)
  });
});

describe("#5683 sub-project manifest deps and venv python", () => {
  const files = ["package.json", "web/package.json", "services/api/pyproject.toml", "shared/content/pyproject.toml", "tools/requirements-dev.txt"];
  const texts = { "web/package.json": JSON.stringify({ devDependencies: { vitest: "^1", vite: "^5" } }), "services/api/pyproject.toml": 'dependencies = ["Fast_Api>=1", "httpx"]\n[dependency-groups]\ndev = ["pytest>=8"]', "tools/requirements-dev.txt": "# dev\nruff==0.4\nblack[jupyter]>=24\n" };
  const read = (f) => texts[f] ?? "";
  it("manifestDepOwner resolves vitest to web", () => {
    assert.equal(manifestDepOwner("vitest", files, read), "web");
    assert.equal(manifestDepOwner("vite", files, read), "web");
    assert.equal(manifestDepOwner("pytest", files, read), "services/api");
    assert.equal(manifestDepOwner("fast-api", files, read), "services/api");
    assert.equal(manifestDepOwner("black", files, read), "tools");
  });
  it("manifestDepOwner null for host tools", () => {
    for (const t of ["psql", "promtool", "ruf"]) assert.equal(manifestDepOwner(t, files, read), null);
    assert.equal(manifestDepOwner("vitest", ["web/node_modules/x/package.json"], () => texts["web/package.json"]), null);
  });
  const exists = (p) => ["services/api/.venv/bin/python", "shared/content/.venv/bin/python"].includes(p);
  it("venvPythonRewrite uses sub-project venv", () => {
    assert.equal(venvPythonRewrite("pytest -q", ["pyproject.toml"], (p) => p === ".venv/bin/python"), ".venv/bin/python -m pytest -q");
    assert.equal(venvPythonRewrite("python -m pytest tests/x.py", files, exists), "python -m pytest tests/x.py");
    assert.equal(venvPythonRewrite("cd services/api && .venv/bin/python -m pytest t.py", files, exists), "cd services/api && .venv/bin/python -m pytest t.py");
    assert.equal(venvPythonRewrite("cd services/api && python -m pytest t.py", files, () => false), "cd services/api && python -m pytest t.py");
  });
  it("venvPythonRewrite cd prefix and nearest manifest", () => {
    assert.equal(venvPythonRewrite("cd services/api && python -m pytest tests/x.py -q", files, exists), "cd services/api && .venv/bin/python -m pytest tests/x.py -q");
    assert.equal(venvPythonRewrite("python3 -m pytest shared/content/tests/t.py::a", files, exists), "shared/content/.venv/bin/python -m pytest shared/content/tests/t.py::a");
    assert.equal(venvPythonRewrite("cd web && pytest", files, exists), "cd web && pytest");
  });
});

describe("#5749 host-only and busy-loop validates", () => {
  const V = (...commands) => ({ deliverables: [], validate: commands.map((command, i) => ({ id: `V${i + 1}`, command })) });
  it("#5749 hostOnlyProblems rejects host-only and busy-loop validates", async () => {
    const { hostOnlyProblems } = await import("./preflight.mjs");
    const bad = [`legion-run bash -lc 'for i in $(seq $(nproc)); do (timeout 300 sh -c "while :; do :; done") & done; npx vitest run'`, "ssh build-host make test", "bash /home/u/x/check.sh", "yes > /dev/null & npx vitest run"];
    for (const c of bad) assert.equal(hostOnlyProblems(V(c)).length, 1, c);
    assert.match(hostOnlyProblems(V(bad[0]))[0], /^V1: /);
    assert.deepEqual(hostOnlyProblems(V("npx vitest run", "python -m pytest tests/x.py", "while read l; do echo $l; done < f", "git diff origin/staging...HEAD --stat")), []);
    assert.equal(hostOnlyProblems({ ...V("npx vitest run"), repro_test: { path: "t.py", id: "t", command: "ssh h pytest t.py" } }).length, 1);
  });
  it("#5749 repro_test python -m pytest is probed at freeze", () => {
    const c = { ...V("npx vitest run"), repro_test: { path: "tests/x.py", id: "t", command: "python -m pytest tests/x.py::t" } };
    const got = preflightProbes(c).probes.map((p) => [p.kind, p.tool, p.ids.join(",")]);
    assert.deepEqual(got.filter((x) => x[2] === "repro_test"), [["command", "python", "repro_test"], ["python-module", "pytest", "repro_test"]]);
  });
});

describe("#5753 collect-only import preflight and tracked-dir env names", () => {
  it("collectOnlyCommand adds --collect-only -q after the pytest invocation, dropping later segments", () => {
    assert.equal(collectOnlyCommand("cd services/worker && poetry run pytest ../../shared/t.py -x"), "cd services/worker && poetry run pytest --collect-only -q ../../shared/t.py -x");
    assert.equal(collectOnlyCommand("python3 -m pytest -q tests/t.py | tail -5"), "python3 -m pytest --collect-only -q -q tests/t.py ");
    assert.equal(collectOnlyCommand(".venv/bin/python -m pytest t.py"), ".venv/bin/python -m pytest --collect-only -q t.py");
    assert.equal(collectOnlyCommand("uv run --frozen pytest"), "uv run --frozen pytest --collect-only -q");
    assert.equal(collectOnlyCommand("node --test x.test.mjs"), null);
  });
  it("a collect-only ModuleNotFoundError of a module the repo does not track is a miss; RED-on-base shapes are not", () => {
    const out = "ImportError while importing test module '/w/shared/detection/test_x.py'.\nE   ModuleNotFoundError: No module named 'html2text'\n";
    assert.deepEqual(collectImportMiss({ rc: 2, output: out }), { tool: "html2text", kind: "python-module", line: "E   ModuleNotFoundError: No module named 'html2text'" });
    assert.equal(collectImportMiss({ rc: 2, output: out }, { repoHas: (n) => n === "html2text" }), null, "a repo-owned module is the change's");
    assert.equal(collectImportMiss({ rc: 2, output: "ImportError: cannot import name 'new_fn' from 'shared.x'" }), null, "a name the change adds");
    assert.equal(collectImportMiss({ rc: 0, output: out }), null);
    assert.equal(collectImportMiss({ rc: 5, output: "no tests ran" }), null);
  });
  it("a tracked repo directory name (shared) in declared env is never a host tool", () => {
    const c = { test_plan: [{ requirement: "R1", env: ["shared", "pytest"] }] };
    assert.deepEqual(declaredEnv(c, ["shared/detection/test_x.py", "services/worker/pyproject.toml"]), ["pytest"]);
    assert.deepEqual(declaredEnv(c), ["shared", "pytest"], "without tracked paths the name is unchanged");
  });
});

describe("hostEnvDefects (#5917)", () => {
  it("surfaces a poisoned poetry host config as an env defect, not a miss", () => {
    const d = tmpDir("preflight-poetry-"); writeFileSync(join(d, "config.toml"), "[virtualenvs]\ncreate = false\n");
    const r = hostEnvDefects({ env: { POETRY_CONFIG_DIR: d } });
    assert.equal(r.length, 1);
    assert.equal(r[0].code, "env.host_poetry_config");
    assert.deepEqual(hostEnvDefects({ env: { POETRY_CONFIG_DIR: tmpDir("preflight-empty-") } }), []);
  });
});

describe("#6037 provided() skips image-manifest command probes", () => {
  it("skips provided tools, still probes others and modules", () => {
    const c = C("shellcheck x.sh && yq . a.yml && ripgrep foo && python3 -c 'import yaml'");
    const provided = (n) => ["shellcheck", "yq", "python3"].includes(n);
    assert.deepEqual(needs(c, { provided }), [["command", "ripgrep", null, "V1"], ["python-module", "yaml", "python3", "V1"]]);
    assert.deepEqual(needs(c), needs(c, {}));
    assert.ok(needs(c).some((p) => p[1] === "shellcheck"));
  });
});

describe("#6480 declaredEnv and envProbeCommand", () => {
  it("#6480 declaredEnv and envProbeCommand: check ids are not host tools", () => {
    assert.deepEqual(declaredEnv({ test_plan: { env: ["pytest", "listing-official-canary", "waiter-check"] }, requirements: [{ id: "R1", check: "waiter-check" }] }, [], { checkIds: ["listing-official-canary"] }), ["pytest"]);
    assert.deepEqual(declaredEnv({ test_plan: { env: ["psql"] } }, [], { checkIds: ["x"] }), ["psql"]);
  });
  it("#6480 declaredEnv and envProbeCommand: stdlib modules resolve, unknown names do not", async () => {
    const { envProbeCommand } = await import("./preflight.mjs");
    const { spawnSync } = await import("node:child_process");
    const run = (t) => spawnSync("bash", ["-c", envProbeCommand(t)], { encoding: "utf8" }).status;
    assert.equal(run("tracemalloc"), 0);
    assert.equal(run("json"), 0);
    assert.notEqual(run("no-such-tool-6480"), 0);
  });
  it("#6499 envProbeCommand resolves xvfb to xvfb-run", async () => {
    const { envProbeCommand } = await import("./preflight.mjs");
    const { spawnSync } = await import("node:child_process");
    const bin = tmpDir("probe6499-"), empty = tmpDir("probe6499-empty-");
    writeFileSync(join(bin, "xvfb-run"), "#!/bin/sh\n", { mode: 0o755 });
    const run = (t, dir) => spawnSync("/bin/bash", ["-c", envProbeCommand(t)], { encoding: "utf8", cwd: empty, env: { ...process.env, PATH: dir === empty ? empty : `${dir}${delimiter}${process.env.PATH}` } }).status;
    assert.equal(run("xvfb", bin), 0, "package name xvfb resolves through its binary xvfb-run");
    assert.equal(run("xvfb-run", bin), 0);
    assert.notEqual(run("xvfb", empty), 0, "no alias installed: still missing");
  });
});

describe("#6523 declaredEnv ignores non-tool env values", () => {
  const plan = (rows) => ({ test_plan: rows });
  it("#6523 declaredEnv ignores capability aliases and repo modules", () => {
    const c = plan([{ env: "netcup-monitor, app.routers, ruff", level: "unit" }]);
    assert.deepEqual(declaredEnv(c, ["services/api/app/routers/a.py"], { capabilities: ["netcup-monitor"] }), ["ruff"]);
    assert.deepEqual(declaredEnv(plan([{ env: "app.routers" }]), ["services/api/app/routers.py"]), []);
  });
  it("#6523 negatives: unknown dotted names, python3.12 and uncapabilitied aliases still count", () => {
    assert.deepEqual(declaredEnv(plan([{ env: "python3.12" }]), ["src/a.py"]), ["python3.12"]);
    assert.deepEqual(declaredEnv(plan([{ env: "netcup-monitor" }]), []), ["netcup-monitor"]);
    assert.deepEqual(declaredEnv(plan([{ env: "other.mod" }]), ["services/api/app/routers.py"]), ["other.mod"]);
  });
  it("#6523 live row without env token contributes nothing; one that invokes it still gates", () => {
    assert.deepEqual(declaredEnv(plan([{ env: "netcup-monitor", level: "live", command: "bash -n scripts/x.sh" }])), []);
    assert.deepEqual(declaredEnv(plan([{ env: "netcup-monitor", level: "live", command: "ssh netcup-monitor uptime" }])), ["netcup-monitor"]);
    assert.deepEqual(declaredEnv(plan([{ env: "ruff", level: "unit", command: "node --test x" }])), ["ruff"]);
  });
});

describe("#6571 repo modules are never host tools", () => {
  const c = { test_plan: [{ env: "app.routers, ruff", level: "unit" }], deliverables: [{ id: "D1", path: "services/api/app/routers/health.py" }] };
  it("#6571 a module the change adds (deliverable path, untracked) is not a declared env tool", () => {
    assert.deepEqual(declaredEnv(c, []), ["ruff"]);
  });
  it("#6571 negatives: an unrelated dotted name still counts", () => {
    assert.deepEqual(declaredEnv({ ...c, test_plan: [{ env: "other.mod" }] }, []), ["other.mod"]);
  });
  it("#6571 resolvesInRepo: dotted names under a tracked dir resolve; bare tools and unknown modules do not", async () => {
    const { resolvesInRepo } = await import("./preflight.mjs");
    assert.equal(resolvesInRepo("app.routers", ["services/api/app/main.py"]), true);
    assert.equal(resolvesInRepo("ruff", ["services/api/app/main.py"]), false);
    assert.equal(resolvesInRepo("other.mod", ["services/api/app/main.py"]), false);
  });
});
