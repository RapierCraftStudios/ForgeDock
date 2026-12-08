// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolveTools, rewriteExe, probeValidateTools, toolProbeEvent, TOOL_PROBE_EVENT } from "./toolprobe.mjs";

/** A fake lane image: `cmds` are on PATH, `modules` importable per interpreter, `pipOk` whether `python3 -m pip` runs. */
const image = ({ cmds = [], modules = {}, pipOk = false } = {}) => (command) => {
  const cv = /^command -v -- '([^']+)'/.exec(command);
  if (cv) return cmds.includes(cv[1]) ? 0 : 1;
  if (/^python3 -m pip --version/.test(command)) return pipOk ? 0 : 1;
  const mod = /^'([^']+)' -c '.*?' '([^']+)'/.exec(command);
  if (mod) return cmds.includes(mod[1]) && (modules[mod[1]] ?? []).includes(mod[2]) ? 0 : 3;
  return 1;
};
const C = (...commands) => ({ deliverables: [], validate: commands.map((command, i) => ({ id: `V${i + 1}`, command })) });
const names = (c) => resolveTools(c).map((n) => `${n.kind}:${n.tool}${n.interp ? `@${n.interp}` : ""}`);

describe("#6269 resolveTools unwraps to the real executable", () => {
  it("cd, env, nice, timeout then the program and its python module", () => {
    assert.deepEqual(names("cd svc && env FOO=1 nice -n 5 timeout 60 python -m pytest -q"), ["command:env", "command:nice", "command:timeout", "command:python", "python-module:pytest@python"]);
  });
  it("runners are probed, what they run inside their environment is not", () => {
    assert.deepEqual(names("poetry run pytest -q"), ["command:poetry"]);
    assert.deepEqual(names("uv run --with x python -m pytest"), ["command:uv"]);
    assert.deepEqual(names("cd web && npx --yes vitest run"), ["command:npx"]);
    assert.deepEqual(names("pnpm -C web exec tsc --noEmit"), ["command:pnpm"]);
  });
  it("paths, $VAR and builtins are never probed; bash -c is unwrapped", () => {
    assert.deepEqual(names("./scripts/x.sh && .venv/bin/python -m pytest && $PY -m x && echo hi"), []);
    assert.deepEqual(names(`bash -c "cd a && cargo test"`), ["command:bash", "command:cargo"]);
  });
  it("go and cargo are plain executables", () => {
    assert.deepEqual(names("go test ./... && cargo clippy -- -D warnings"), ["command:go", "command:cargo"]);
  });
});

describe("#6269 rewriteExe only touches the program word", () => {
  it("python -> python3 at command positions, not as an argument", () => {
    assert.equal(rewriteExe("cd a && nice -n 5 python -m pytest -k python && python x.py", "python", "python3"), "cd a && nice -n 5 python3 -m pytest -k python && python3 x.py");
    assert.equal(rewriteExe("pip install -q x | tee pip.log", "pip", "python3 -m pip"), "python3 -m pip install -q x | tee pip.log");
    assert.equal(rewriteExe("python3 -m pytest", "python", "python3"), "python3 -m pytest");
  });
});

describe("#6269 probeValidateTools (Python, Node, Go, Rust fixtures)", () => {
  it("an available tool passes untouched and nothing is installed", async () => {
    const r = await probeValidateTools({ contract: C("python3 -m pytest -q", "go test ./..."), probe: image({ cmds: ["python3", "go"], modules: { python3: ["pytest"] } }), install: async () => { throw new Error("no install"); } });
    assert.equal(r.changed, false);
    assert.deepEqual(r.results.map((x) => x.status), ["ok", "ok"]);
    assert.equal(r.summary.missing, 0);
  });
  it("Python: `python -m pytest` in an image with only python3 is rewritten and recorded", async () => {
    const c = C("cd svc && python -m pytest tests/ -q");
    const r = await probeValidateTools({ contract: c, probe: image({ cmds: ["python3"], modules: { python3: ["pytest"] } }) });
    assert.equal(r.contract.validate[0].command, "cd svc && python3 -m pytest tests/ -q");
    assert.deepEqual(r.rewrites, [{ from: "python", to: "python3" }]);
    assert.equal(r.results[0].status, "rewritten");
    const ev = toolProbeEvent(r, { image: "lane:1" });
    assert.equal(ev.event, TOOL_PROBE_EVENT); assert.equal(ev.rewritten, 1); assert.equal(ev.results[0].to, "cd svc && python3 -m pytest tests/ -q");
  });
  it("Python: pip -> python3 -m pip when pip is absent but the module runs", async () => {
    const r = await probeValidateTools({ contract: C("pip install -q -r req.txt"), probe: image({ cmds: ["python3"], pipOk: true }) });
    assert.equal(r.contract.validate[0].command, "python3 -m pip install -q -r req.txt");
  });
  it("Python: a missing module is pip-installed in a sandbox and re-probed", async () => {
    let installed = false; const mods = { python3: [] };
    const probe = (cmd) => image({ cmds: ["python3"], modules: mods })(cmd);
    const r = await probeValidateTools({ contract: C("python3 -m pytest"), probe, install: async (cmds) => { installed = /pip install/.test(cmds.join(" ")); mods.python3.push("pytest"); return { ok: true }; } });
    assert.ok(installed); assert.equal(r.results[0].status, "provisioned"); assert.equal(r.contract.validate[0].command, "python3 -m pytest");
  });
  it("Python: a tool with a lane_tools recipe (jq; shellcheck is a pinned download since #6694) is provisioned, not dropped", async () => {
    const cmds = ["python3"];
    const r = await probeValidateTools({ contract: C("python3 -c 1", "jq . a.json"), probe: image({ cmds }), install: async () => { cmds.push("jq"); return { ok: true }; } });
    assert.deepEqual(r.provision.map((p) => p.tool), ["jq"]); assert.equal(r.results[1].status, "provisioned"); assert.equal(r.contract.validate.length, 2);
  });
  it("Node: a runner absent from the image with no installer is marked out of band, never frozen", async () => {
    const r = await probeValidateTools({ contract: C("python3 -c 1", "cd web && pnpm exec tsc --noEmit"), probe: image({ cmds: ["python3"] }), install: async () => ({ ok: true }) });
    assert.deepEqual(r.contract.validate.map((v) => v.id), ["V1"]);
    assert.equal(r.contract.out_of_band_validate[0].id, "V2"); assert.match(r.contract.out_of_band_validate[0].reason, /pnpm/);
    assert.equal(r.results[1].status, "out_of_band");
  });
  it("Go and Rust: absent toolchains never reach the builder; present ones do", async () => {
    const r = await probeValidateTools({ contract: C("go vet ./...", "cargo test --all", "node --check a.js"), probe: image({ cmds: ["node", "cargo"] }), install: async () => ({ ok: true }) });
    assert.deepEqual(r.contract.validate.map((v) => v.command), ["cargo test --all", "node --check a.js"]);
    assert.deepEqual(r.outOfBand, ["V1"]);
  });
  it("a failed install falls through to out of band", async () => {
    const r = await probeValidateTools({ contract: C("python3 -c 1", "shellcheck a.sh"), probe: image({ cmds: ["python3"] }), install: async () => ({ ok: false }) });
    assert.equal(r.results[1].status, "out_of_band");
  });
  it("never empties the validate list: a sole unrunnable command stays unresolved for the existing correction", async () => {
    const r = await probeValidateTools({ contract: C("go test ./..."), probe: image({}), install: async () => ({ ok: true }) });
    assert.equal(r.contract.validate.length, 1); assert.equal(r.results[0].status, "unresolved"); assert.deepEqual(r.unresolved, ["V1"]);
  });
  it("without an install seam (a host placement) an installable tool is left unresolved, not installed", async () => {
    const r = await probeValidateTools({ contract: C("python3 -c 1", "jq . a.json"), probe: image({ cmds: ["python3"] }) });
    assert.equal(r.results[1].status, "unresolved"); assert.equal(r.contract.validate.length, 2);
  });
  it("names the repo tracks or a dependency install owns are not probed", async () => {
    const r = await probeValidateTools({ contract: C("python3 -c 1", "mytool --check"), probe: image({ cmds: ["python3"] }), repoHas: (n) => n === "mytool" });
    assert.equal(r.summary.missing, 0);
  });
  it("repro_test is rewritten like a validate", async () => {
    const r = await probeValidateTools({ contract: { ...C("python3 -c 1"), repro_test: { command: "python -m pytest t.py::a" } }, probe: image({ cmds: ["python3"], modules: { python3: ["pytest"] } }) });
    assert.equal(r.contract.repro_test.command, "python3 -m pytest t.py::a");
  });
});
