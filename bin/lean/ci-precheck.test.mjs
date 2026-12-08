// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../tests/_tmp.mjs";
import { parseCiPrecheckConfig, classifyJob, requiredFor, selectCiPrecheck, deriveCiPrecheck, ciPrecheckCommand, ciPrecheckOutcome, missingToolOnly, setupGapOnly, CI_PRECHECK_DIR, DEFAULT_MAX_JOBS } from "./ci-precheck.mjs";

const step = (command, extra = {}) => ({ name: command, command, cwd: ".", kind: "check", ...extra });
const job = (key, name, cmds, extra = {}) => ({ id: `gha:ci:${key}`, source: "github-actions", name, workflow: ".github/workflows/ci.yml", steps: [step("pnpm install --frozen-lockfile", { kind: "install" }), ...cmds.map((c) => step(c))], services: [], needs: [], ...extra });
const PLAN = {
  version: 1, repo: "/wt", jobs: [
    job("lint", "Lint", ["pnpm lint"]),
    job("typecheck", "Typecheck", ["pnpm turbo run typecheck --filter=...[origin/main]"]),
    job("unit", "Unit tests", ["pnpm vitest related src/a.ts"]),
    job("e2e", "E2E", ["pnpm playwright test"]),
    job("storybook", "Storybook", ["pnpm build-storybook"]),
    job("lighthouse", "Lighthouse", ["lhci autorun"]),
    job("build", "Build", ["pnpm next build"]),
    job("image", "Docker image", ["docker build -t app ."]),
    job("dco", "DCO", ["bash scripts/check-dco.sh"]),
    { id: "gha:docs:links", source: "github-actions", name: "Links", not_applicable: "pull_request path filter selects none of the changed files", steps: [], services: [] },
    { id: "explicit:extra", source: "explicit", name: "extra", steps: [step("make extra")], services: [] },
  ],
};

describe("#5820 ci-precheck config", () => {
  it("defaults on, kind/glob lists from block, flow or comma forms; off and max_jobs parse", () => {
    assert.deepEqual(parseCiPrecheckConfig(null), { mode: "on", include: [], exclude: [], maxJobs: DEFAULT_MAX_JOBS });
    const c = parseCiPrecheckConfig({ ci_precheck: "off", ci_precheck_include: ["e2e", "gha:ci:build"], ci_precheck_exclude: "[\"Lint\", 'dco']", ci_precheck_max_jobs: "3" });
    assert.deepEqual(c, { mode: "off", include: ["e2e", "gha:ci:build"], exclude: ["Lint", "dco"], maxJobs: 3 });
    assert.deepEqual(parseCiPrecheckConfig({ ci_precheck_exclude: "a, b" }).exclude, ["a", "b"]);
    assert.equal(parseCiPrecheckConfig({ ci_precheck_max_jobs: "junk" }).maxJobs, DEFAULT_MAX_JOBS);
  });
});

describe("#5820 job classes", () => {
  it("heavy suites are classed by name or command; cheap ones by name, then command", () => {
    const k = (key) => classifyJob(PLAN.jobs.find((j) => j.id === `gha:ci:${key}`));
    assert.deepEqual(["e2e", "storybook", "lighthouse", "build", "image"].map((x) => k(x)), [{ kind: "e2e", heavy: true }, { kind: "visual", heavy: true }, { kind: "lighthouse", heavy: true }, { kind: "build", heavy: true }, { kind: "docker", heavy: true }]);
    assert.deepEqual(["lint", "typecheck", "unit", "dco"].map((x) => k(x).kind), ["lint", "typecheck", "test", "other"]);
    assert.equal(classifyJob(job("checks", "Checks", ["pnpm exec playwright test"])).kind, "e2e", "a heavy runner in the steps of a neutral job name");
    assert.equal(classifyJob(job("checks", "Checks", ["pnpm build && pnpm vitest run"])).kind, "test", "a plain package build before tests is not an app build");
  });

  it("required contexts match the job name, key, a matrix suffix or a caller prefix", () => {
    const j = job("unit", "Unit tests", ["x"]);
    assert.deepEqual(requiredFor(j, ["Unit tests", "unit (ubuntu-latest, 22)", "CI / Unit tests", "Lint", "Unit tests extra"]), ["Unit tests", "unit (ubuntu-latest, 22)", "CI / Unit tests"]);
  });
});

describe("#5820 selection", () => {
  it("required checks select their jobs (plus what an aggregator needs); heavy required jobs stay CI-only", () => {
    const plan = { ...PLAN, jobs: [...PLAN.jobs, { ...job("all", "All checks", ["true"]), needs: ["gha:ci:typecheck"] }] };
    const s = selectCiPrecheck({ plan, required: ["Lint", "All checks", "E2E", "DCO"] });
    assert.equal(s.source, "required");
    assert.deepEqual(s.run.map((r) => [r.job, r.why]), [["gha:ci:lint", 'required check "Lint"'], ["gha:ci:typecheck", "needed by required job gha:ci:all"], ["gha:ci:dco", 'required check "DCO"'], ["gha:ci:all", 'required check "All checks"']]);
    assert.match(s.skipped.find((x) => x.job === "gha:ci:e2e").reason, /heavy \(e2e\)/);
    assert.equal(s.skipped.find((x) => x.job === "gha:ci:unit").reason, "not a required check");
    assert.ok(!s.run.some((r) => r.job === "explicit:extra"), "ci-local extra commands are not CI jobs");
    assert.deepEqual(s.run[0].steps, ["pnpm lint"], "install steps dropped");
    assert.deepEqual(s.run[0].plan.jobs.map((j) => j.id), ["gha:ci:lint"], "a one-job plan for ci-local run");
  });

  it("no required checks: the conservative lint/typecheck/test fallback, heavy and other jobs left to CI", () => {
    for (const required of [[], null, ["some-external-app"]]) {
      const s = selectCiPrecheck({ plan: PLAN, required });
      assert.equal(s.source, "fallback");
      assert.deepEqual(s.run.map((r) => r.kind), ["lint", "typecheck", "test"]);
      assert.match(s.note, /conservative/);
    }
    const s = selectCiPrecheck({ plan: PLAN, required: [] });
    for (const id of ["e2e", "storybook", "lighthouse", "build", "image"]) assert.match(s.skipped.find((x) => x.job === `gha:ci:${id}`).reason, /^heavy/);
    assert.match(s.skipped.find((x) => x.job === "gha:ci:dco").reason, /not in the fallback set/);
    assert.match(s.skipped.find((x) => x.job === "gha:docs:links").reason, /path filter/);
  });

  it("include opts a heavy kind or a job in; exclude always wins; max_jobs caps the rest", () => {
    const cfg = parseCiPrecheckConfig({ ci_precheck_include: ["e2e", "Build"], ci_precheck_exclude: ["gha:ci:lint"], ci_precheck_max_jobs: "3" });
    const s = selectCiPrecheck({ plan: PLAN, required: [], cfg });
    assert.deepEqual(s.run.map((r) => r.job), ["gha:ci:typecheck", "gha:ci:unit", "gha:ci:e2e"]);
    assert.equal(s.skipped.find((x) => x.job === "gha:ci:lint").reason, "excluded by lean.ci_precheck_exclude");
    assert.match(s.skipped.find((x) => x.job === "gha:ci:build").reason, /max_jobs \(3\)/);
  });

  it("a job ci-local deferred (secrets, missing tool) is unrunnable with its reason; a scoped-out job is skipped", () => {
    const plan = { jobs: [job("unit", "Unit tests", ["x"], { deferred_reason: "tool not installed locally: cargo" }), { ...job("lint", "Lint", []), steps: [step("eslint a.js", { skip: "no changed js file" })] }] };
    const s = selectCiPrecheck({ plan, required: ["Unit tests", "Lint"] });
    assert.deepEqual(s.unrunnable, [{ job: "gha:ci:unit", name: "Unit tests", reason: "tool not installed locally: cargo" }]);
    assert.match(s.skipped.find((x) => x.job === "gha:ci:lint").reason, /scoped out/);
    assert.equal(s.run.length, 0);
  });
});

describe("#6049 release-branch required checks", () => {
  const plan = { ...PLAN, jobs: [...PLAN.jobs, job("fmt", "Format check", ["black --check ."]), job("wiring", "Suite wiring", ["bash scripts/check-test-wiring.sh"])] };
  it("a release-only required formatter and a wiring job are selected with a release-branch why", () => {
    const s = selectCiPrecheck({ plan, required: ["Lint"], releaseRequired: ["Format check", "Suite wiring"] });
    assert.deepEqual(s.run.map((r) => [r.job, r.why]), [["gha:ci:lint", 'required check "Lint"'], ["gha:ci:fmt", 'required check "Format check" on release branch'], ["gha:ci:wiring", 'required check "Suite wiring" on release branch']]);
    assert.deepEqual(s.parity, []);
  });
  it("a required release context with no job (or a heavy one) is a parity gap", () => {
    const s = selectCiPrecheck({ plan, required: ["Lint"], releaseRequired: ["Format check", "Release signing", "E2E"] });
    assert.deepEqual(s.parity.map((g) => g.context), ["Release signing", "E2E"]);
    assert.match(s.parity[0].reason, /no CI job/);
    assert.match(s.parity[1].reason, /heavy \(e2e\)/);
  });
  it("no gaps and an unchanged selection when releaseRequired is empty; ci_precheck exclude still applies", () => {
    const a = selectCiPrecheck({ plan, required: ["Lint"] }), b = selectCiPrecheck({ plan, required: ["Lint"], releaseRequired: [] });
    assert.deepEqual(b.run.map((r) => r.job), a.run.map((r) => r.job)); assert.deepEqual(b.parity, []);
    const x = selectCiPrecheck({ plan, required: ["Lint"], releaseRequired: ["Format check"], cfg: parseCiPrecheckConfig({ ci_precheck_exclude: "gha:ci:fmt" }) });
    assert.deepEqual(x.parity.map((g) => g.context), ["Format check"]);
  });
  it("classifier negatives: a deploy or docs job is not treated as wiring or formatting", () => {
    assert.equal(classifyJob(job("deploy", "Deploy docs", ["bash deploy.sh"])).kind, "other");
  });
});

describe("#5820 derive + outcome", () => {
  it("writes one plan file per job and returns bounded ci-local commands", async () => {
    const written = new Map();
    const d = await deriveCiPrecheck({ buildPlan: async (a) => { assert.deepEqual(a, { repo: "/wt", base: "origin/main", baseBranch: "main", files: ["src/a.ts"] }); return PLAN; },
      required: ["Lint"], cfg: parseCiPrecheckConfig(null), wt: "/wt", base: "origin/main", lane: "main", files: ["src/a.ts"], perCommandMs: 600000, writeFile: async (p, t) => written.set(p, JSON.parse(t)) });
    assert.equal(d.commands.length, 1);
    assert.equal(d.commands[0].command, ciPrecheckCommand({ job: "gha:ci:lint" }, { perCommandMs: 600000 }));
    assert.match(d.commands[0].command, /ci-local\.sh' run --repo \. --plan '\.forge-lean\/ci-precheck\/gha_ci_lint\.json' --budget-minutes 9$/);
    assert.deepEqual([...written.keys()], [`${CI_PRECHECK_DIR}/gha_ci_lint.json`]);
    const again = await deriveCiPrecheck({ buildPlan: async () => PLAN, required: ["Lint"], cfg: parseCiPrecheckConfig(null), wt: "/wt", base: "b", lane: "l", writeFile: async () => {}, skipJobs: new Set(["gha:ci:lint"]) });
    assert.equal(again.commands.length, 0); assert.match(again.skipped.at(-1).reason, /earlier round/);
  });


  it("#6482: the repo-wide lint step runs as its own first command; a violation fails it even when the test step is unrunnable (tmp-cleanup lint kept in precheck)", async () => {
    const plan = { version: 1, repo: "/wt", jobs: [job("unit", "Unit tests", ["bash scripts/check-test-tmp-cleanup.sh", "bash scripts/check-test-tmp-cleanup.test.sh", "npm test"])] };
    const written = new Map();
    const d = await deriveCiPrecheck({ buildPlan: async () => plan, required: ["Unit tests"], cfg: parseCiPrecheckConfig(null), wt: "/wt", base: "b", lane: "l", writeFile: async (p, t) => written.set(p, JSON.parse(t)) });
    assert.deepEqual(d.commands.map((c) => c.job), ["gha:ci:unit#invariants", "gha:ci:unit"]);
    assert.deepEqual(d.commands[0].steps, ["bash scripts/check-test-tmp-cleanup.sh"]);
    assert.deepEqual(d.commands[1].steps, ["bash scripts/check-test-tmp-cleanup.test.sh", "npm test"]);
    const live = (f) => written.get(f).jobs[0].steps.filter((s) => s.kind !== "install" && !s.skip).map((s) => s.command);
    assert.deepEqual(live(`${CI_PRECHECK_DIR}/gha_ci_unit_invariants.json`), ["bash scripts/check-test-tmp-cleanup.sh"]);
    assert.deepEqual(live(`${CI_PRECHECK_DIR}/gha_ci_unit.json`), ["bash scripts/check-test-tmp-cleanup.test.sh", "npm test"]);
    // a lint failure is a precheck fail (the fix round, then ci.red), while the long suite timing out stays unrunnable
    assert.equal(ciPrecheckOutcome({ rc: 1, output: "CI_LOCAL_FAIL: tmp-cleanup VIOLATION" }).status, "fail");
    assert.equal(ciPrecheckOutcome({ rc: 124, output: "" }).status, "unrunnable");
  });
  it("#6482 negative: a job whose only live step is the lint, or whose script is a .test.sh / other cwd, is not split", async () => {
    for (const cmds of [["bash scripts/check-dco.sh"], ["bash scripts/check-foo.test.sh", "npm test"], ["node scripts/check-foo.mjs", "npm test"]]) {
      const d = await deriveCiPrecheck({ buildPlan: async () => ({ version: 1, repo: "/wt", jobs: [job("unit", "Unit tests", cmds)] }), required: ["Unit tests"], cfg: parseCiPrecheckConfig(null), wt: "/wt", base: "b", lane: "l", writeFile: async () => {} });
      assert.deepEqual(d.commands.map((c) => c.job), ["gha:ci:unit"]);
    }
  });
  it("#6482: a require-flag guard naming a missing tool is unrunnable, never a precheck fail; real failures still fail", () => {
    const guard = "  | FAIL: ts-morph required (SYMBOL_MOVE_REQUIRE_TS_MORPH=1) but SYMBOL_MOVE_TS_NODE_MODULES has no ts-morph\n  | symbol-move-ts.test.sh: 12 passed, 1 failed\nCI_LOCAL_FAIL: job | step | exit 1";
    const o = ciPrecheckOutcome({ rc: 1, output: guard });
    assert.equal(o.status, "unrunnable");
    assert.match(o.reason, /ts-morph required/);
    // negatives: the guard plus any other failure evidence, a plain FAIL line, a test failure, or no guard at all
    for (const extra of ["  | FAIL: tmp-cleanup VIOLATION in a.test.mjs", "not ok 3 - something", "AssertionError: x", "FAILED tests/test_a.py::t"]) {
      assert.equal(ciPrecheckOutcome({ rc: 1, output: `${guard}\n${extra}` }).status, "fail", extra);
    }
    assert.equal(ciPrecheckOutcome({ rc: 1, output: "FAIL: something required but missing" }).status, "fail");
    assert.equal(missingToolOnly("all good"), "");
    assert.equal(ciPrecheckOutcome({ rc: 0, output: guard }).status, "pass");
  });
  it("#6565 setup gap: a failing job whose un-run setup step explains it is unrunnable env.setup_step, naming the step (python and node)", () => {
    const py = "CI_LOCAL_FAIL: gha:check:spec | step: bash scripts/check-spec-markers.sh | exit 1\nCI_LOCAL_SETUP_GAP: gha:check:spec | python3 -m pip install libcst | python3 -m pip install --user libcst\nCI_LOCAL_RESULT: FAIL";
    const o = ciPrecheckOutcome({ rc: 1, output: py });
    assert.equal(o.status, "unrunnable");
    assert.match(o.reason, /^env\.setup_step: python3 -m pip install libcst/);
    const node = "  | Error: Cannot find module 'ts-morph'\nCI_LOCAL_FAIL: j | step: node t.js | exit 1\nCI_LOCAL_SETUP_GAP: j | npm ci | npm ci";
    assert.match(ciPrecheckOutcome({ rc: 1, output: node }).reason, /^env\.setup_step: npm ci/);
  });
  it("#6565 negative: a gap line next to real failure evidence, or no gap line, stays a fail", () => {
    const gap = "CI_LOCAL_FAIL: j | step: s | exit 1\nCI_LOCAL_SETUP_GAP: j | pip install x | pip install x";
    for (const extra of ["not ok 3 - a", "AssertionError: x", "FAILED tests/a.py::t", "  | FAIL: tmp VIOLATION in a"]) {
      assert.equal(ciPrecheckOutcome({ rc: 1, output: `${gap}\n${extra}` }).status, "fail", extra);
    }
    assert.equal(ciPrecheckOutcome({ rc: 1, output: "  | ModuleNotFoundError: No module named 'x'\nCI_LOCAL_FAIL: j | step: s | exit 1" }).status, "fail");
    assert.equal(setupGapOnly("all good"), "");
    assert.equal(ciPrecheckOutcome({ rc: 0, output: gap }).status, "pass");
  });
  it("starts the plan build and the required-check lookups together; promises are accepted; a rejected lookup is null", async () => {
    const order = []; let release;
    const gate = new Promise((r) => { release = r; });
    const required = (async () => { order.push("required:start"); await gate; order.push("required:done"); return ["Lint"]; })();
    const releaseRequired = Promise.reject(new Error("gh down"));
    releaseRequired.catch(() => {});
    const d = deriveCiPrecheck({ buildPlan: async () => { order.push("plan:start"); release(); return PLAN; }, required, releaseRequired, releaseBranch: "main", cfg: parseCiPrecheckConfig(null), wt: "/wt", base: "b", lane: "l", writeFile: async () => {} });
    const r = await d;
    assert.deepEqual(order, ["required:start", "plan:start", "required:done"], "both lookups were in flight before either finished");
    assert.ok(r.commands.length >= 1 && r.commands.every((c) => /Lint|lint/i.test(c.name)), "the resolved required list still selects the jobs");
  });
  it("a planner failure (no yq) is one unrunnable entry, never a throw", async () => {
    const d = await deriveCiPrecheck({ buildPlan: async () => { throw new Error("yq not found (mikefarah yq v4 is required to read CI definitions)"); }, cfg: parseCiPrecheckConfig(null), wt: "/wt", base: "b", lane: "l", writeFile: async () => {} });
    assert.deepEqual(d.commands, []); assert.equal(d.source, "none");
    assert.match(d.unrunnable[0].reason, /CI check plan unavailable: yq not found/);
  });

  it("exit 1 fails; exit 2/124/127 are unrunnable with a reason; exit 0 with a deferred line is deferred", () => {
    assert.deepEqual(ciPrecheckOutcome({ rc: 0, output: "CI_LOCAL_RESULT: PASS" }), { status: "pass", reason: "" });
    assert.deepEqual(ciPrecheckOutcome({ rc: 1, output: "x\nCI_LOCAL_FAIL: gha:ci:lint | step: pnpm lint | exit 1\n" }), { status: "fail", reason: "gha:ci:lint | step: pnpm lint | exit 1" });
    assert.deepEqual(ciPrecheckOutcome({ rc: 2, output: "CI_LOCAL_RESULT: DEGRADED reason=budget_exhausted" }), { status: "unrunnable", reason: "budget_exhausted" });
    assert.equal(ciPrecheckOutcome({ rc: 124, output: "" }).status, "unrunnable");
    assert.match(ciPrecheckOutcome({ rc: 127, output: "bash: node: command not found" }).reason, /could not start: bash: node/);
    assert.deepEqual(ciPrecheckOutcome({ rc: 0, output: "CI_LOCAL_DEFERRED: gha:ci:unit | Unit | version drift (node 18 vs 22)\nCI_LOCAL_RESULT: PASS" }), { status: "deferred", reason: "version drift (node 18 vs 22)" });
  });
});

// Plan derivation from a sample workflow through the real ci-local planner; needs mikefarah yq v4 (skipped without it).
const yq = spawnSync("yq", ["-o=json", ".", "-"], { input: "a: 1\n", encoding: "utf8" });
describe("#5820 plan derivation from workflow YAML (ci-local planner)", { skip: yq.status === 0 && /"a": 1/.test(yq.stdout) ? false : "yq v4 not installed" }, () => {
  it("required lint and unit jobs run, the e2e job stays CI-only, the docs-only workflow does not apply", async () => {
    const { buildPlan } = await import("../../scripts/ci-local/plan.mjs");
    const repo = tmpDir("ci-precheck-"), g = (...a) => spawnSync("git", ["-C", repo, ...a], { encoding: "utf8" });
    g("init", "-q", "-b", "main"); g("config", "user.email", "t@example.com"); g("config", "user.name", "t");
    mkdirSync(join(repo, ".github", "workflows"), { recursive: true }); mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, ".github", "workflows", "ci.yml"), [
      "name: CI", "on:", "  pull_request:", "jobs:",
      "  lint:", "    name: Lint", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v4", "      - run: echo lint-ok",
      "  unit:", "    name: Unit tests", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v4", "      - run: echo unit-ok",
      "  e2e:", "    name: E2E", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v4", "      - run: echo playwright",
      "  deploy:", "    runs-on: ubuntu-latest", "    environment: prod", "    steps:", "      - run: echo deploy", ""].join("\n"));
    writeFileSync(join(repo, ".github", "workflows", "docs.yml"), ["name: Docs", "on:", "  pull_request:", "    paths: ['docs/**']", "jobs:", "  links:", "    runs-on: ubuntu-latest", "    steps:", "      - run: echo links", ""].join("\n"));
    writeFileSync(join(repo, "src", "a.js"), "1\n"); g("add", "-A"); g("commit", "-qm", "base");
    const plan = buildPlan({ repo, base: "main", files: ["src/a.js"], noCache: true });
    const s = selectCiPrecheck({ plan, required: ["Lint", "Unit tests", "E2E"] });
    assert.equal(s.source, "required");
    assert.deepEqual(s.run.map((r) => [r.job, r.steps]), [["gha:ci:lint", ["echo lint-ok"]], ["gha:ci:unit", ["echo unit-ok"]]]);
    assert.match(s.skipped.find((x) => x.job === "gha:ci:e2e").reason, /^heavy \(e2e\)/);
    assert.match(s.skipped.find((x) => /docs/.test(x.job)).reason, /path filter/);
  });
});

describe("#6109 per-context attestation inputs", () => {
  it("run jobs carry the required contexts they satisfy; laneGaps lists required contexts no local job proves", () => {
    const s = selectCiPrecheck({ plan: PLAN, required: ["Lint", "Docker image", "Nowhere"] });
    assert.deepEqual(s.run.find((r) => r.job === "gha:ci:lint").contexts, ["Lint"]);
    assert.deepEqual(s.laneGaps.sort(), ["Docker image", "Nowhere"]);
  });
  it("a required context whose job is scoped out of this change is a gap (never attested)", () => {
    const s = selectCiPrecheck({ plan: PLAN, required: ["Links"] });
    assert.deepEqual(s.laneGaps, ["Links"]);
  });
});

describe("#6644 failed setup pre-install", () => {
  it("names the failed pre-install step and is still unrunnable env.setup_step", () => {
    const out = "CI_LOCAL_FAIL: gha:check:spec | step: bash check.sh | exit 1\nCI_LOCAL_SETUP_GAP: gha:check:spec | python3 -m pip install libcst [pre-install failed: Install tool: no matching distribution]";
    const o = ciPrecheckOutcome({ rc: 1, output: out });
    assert.equal(o.status, "unrunnable");
    assert.match(o.reason, /^env\.setup_step: .*pre-install failed: Install tool/);
    assert.doesNotMatch(o.reason, /is not run by ci-local/);
  });
  it("negative: a real failure without a gap line stays a failure", () => {
    assert.equal(ciPrecheckOutcome({ rc: 1, output: "CI_LOCAL_FAIL: j | step: s | exit 1\n  | AssertionError: boom" }).status, "fail");
  });
});
