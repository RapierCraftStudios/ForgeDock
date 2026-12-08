// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #5820: the PR's required CI checks, run in the lane before the PR opens. No LLM, no new planner: the check set is
 * `scripts/ci-local` `buildPlan` (workflow parsing, path filters, matrix, secrets/deploy deferral, change scoping) narrowed
 * here to what the PR must pass:
 * - Required: jobs whose name or id is a required status check on the lane base (`io.requiredChecks`: classic protection
 *   plus rulesets), plus the jobs a required aggregator job `needs`. No required check maps to a job (none configured,
 *   unreadable, or only non-workflow checks): the conservative fallback, the lint, typecheck and unit-test jobs.
 * - Heavy jobs (e2e, visual/storybook, lighthouse, app builds, docker images) stay CI-only unless forge.yaml
 *   `lean.ci_precheck_include` names them; `lean.ci_precheck_exclude` always wins; at most `lean.ci_precheck_max_jobs`.
 * - Each selected job is one pre-PR check command: `ci-local.sh run --plan <one-job plan>`, so the job runs with
 *   ci-local's env, services, result cache and machine-wide slots, inside the engine's precheck round (heavy slot, budget,
 *   per-command timeout). Exit 1 is a failure (the precheck fix round); exit 2, 124 or 127 is unrunnable (recorded with
 *   its reason, never a fix round, never blocking the PR).
 * Pure apart from `writeFile`; lean.mjs owns every effect and the events (`CI_PRECHECK_PLAN`, `CI_PRECHECK_RESULT`).
 */
import { fileURLToPath } from "node:url";

/** The ci-local entry the derived commands call (install root, never the lane worktree). */
export const CI_LOCAL_SH = fileURLToPath(new URL("../../scripts/ci-local.sh", import.meta.url));
/** Per-job plan files, under the lane's untracked tool state. */
export const CI_PRECHECK_DIR = ".forge-lean/ci-precheck";
export const DEFAULT_MAX_JOBS = 8;
/** ci-local adapters that read CI definitions (task runners, portability and extra_commands are not CI jobs). */
const CI_SOURCES = new Set(["github-actions", "gitlab-ci", "circleci", "azure-pipelines", "bitbucket", "buildkite"]);
/** Job kinds that stay CI-only by default (#5820), first match wins; `text` is id + name, `cmds` the job's step commands. */
const HEAVY = [
  ["e2e", (t, c) => /\be2e\b|end[-_ ]to[-_ ]end|playwright|cypress|webdriver|selenium/i.test(`${t}\n${c}`)],
  ["visual", (t, c) => /storybook|chromatic|\bvisual\b|percy|backstop|\bloki\b/i.test(`${t}\n${c}`)],
  ["lighthouse", (t, c) => /lighthouse|\blhci\b/i.test(`${t}\n${c}`)],
  ["docker", (t, c) => /\bdocker\b|\bimages?\b|\bcontainer\b/i.test(t) || /docker\s+(?:buildx\s+)?build\b|docker\s+compose\s+build\b|\bpodman\s+build\b/.test(c)],
  ["build", (t, c) => /(?:^|[^a-z])(?:build|bundle|dist)(?:[^a-z]|$)/i.test(t) || /\b(?:next|vite|nuxt|astro|remix|webpack)\s+build\b|\bturbo\s+(?:run\s+)?build\b/.test(c)],
];
const CHEAP = [
  ["typecheck", /type-?check|\btsc\b|\bmypy\b|pyright|\btypes\b/i],
  ["lint", /lint|eslint|ruff|prettier|\bformat|\bfmt\b|\bblack\b|gofmt|rustfmt|clippy|shellcheck|golangci|\bvet\b|stylelint|biome/i],
  ["wiring", /wiring|registered|\bmanifest\b|\bcoverage[-_ ]map\b/i],
  ["test", /test|vitest|jest|pytest|\bspec\b|mocha|\bbats\b/i],
];
export const HEAVY_KINDS = HEAVY.map(([k]) => k);

const str = (v) => (v === undefined || v === null ? "" : String(v).trim());
/** A forge.yaml list value: a block list (array), a flow list `[a, b]` or a comma-separated string. */
const list = (v) => (Array.isArray(v) ? v : str(v).replace(/^\[|\]$/g, "").split(",")).map((x) => str(x).replace(/^(["'])(.*)\1$/, "$2")).filter(Boolean);
const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
const globRe = (g) => new RegExp(`^${String(g).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i");

/**
 * forge.yaml `lean:` (one-level, flat keys) -> {mode, include, exclude, maxJobs}. `ci_precheck: off` turns it off;
 * include/exclude entries are a heavy kind (`e2e`, `visual`, `lighthouse`, `docker`, `build`), a job id (`gha:ci:lint`) or
 * a job name, `*` globs allowed.
 */
export function parseCiPrecheckConfig(sec) {
  const s = sec && typeof sec === "object" ? sec : {};
  const mode = /^(off|false|no|0)$/i.test(str(s.ci_precheck)) ? "off" : "on";
  const raw = str(s.ci_precheck_max_jobs), n = Number(raw);
  return { mode, include: list(s.ci_precheck_include), exclude: list(s.ci_precheck_exclude), maxJobs: raw !== "" && Number.isInteger(n) && n >= 0 ? n : DEFAULT_MAX_JOBS };
}

/** The job's runnable step commands (install, noop, builtin and scope-skipped steps dropped). */
const liveSteps = (j) => (Array.isArray(j?.steps) ? j.steps : []).filter((s) => s && !s.noop && !s.skip && !s.builtin && s.kind !== "install" && str(s.command));

/** {kind, heavy}: the first heavy class, else lint/typecheck/test, else `other`. */
export function classifyJob(job) {
  const key = str(job?.id).split(":").pop();
  const text = `${key}\n${str(job?.name)}`, cmds = liveSteps(job).map((s) => s.command).join("\n");
  for (const [kind, hit] of HEAVY) if (hit(text, cmds)) return { kind, heavy: true };
  for (const [kind, re] of CHEAP) if (re.test(text)) return { kind, heavy: false };
  for (const [kind, re] of CHEAP) if (re.test(cmds)) return { kind, heavy: false };
  return { kind: "other", heavy: false };
}

const matchesEntry = (job, kind, entry) => {
  const e = str(entry);
  if (!e) return false;
  if (e.toLowerCase() === kind) return true;
  const re = globRe(e), key = str(job.id).split(":").pop();
  return re.test(str(job.id)) || re.test(str(job.name)) || re.test(key);
};

/** The required check contexts this job reports as: its name or job key, alone, with a matrix suffix `name (a, b)`, or behind a caller `caller / name`. */
export function requiredFor(job, required) {
  const names = [...new Set([str(job?.name), str(job?.id).split(":").pop()].filter(Boolean))];
  return (required ?? []).filter((ctx) => {
    const c = str(ctx);
    return names.some((n) => c === n || c.startsWith(`${n} (`) || c.endsWith(` / ${n}`) || c.includes(` / ${n} (`));
  });
}

/**
 * Narrow a ci-local plan to the precheck set.
 * @param {{plan:object, required:string[]|null, cfg?:object}} p
 * @returns {{source:"required"|"fallback", run:object[], skipped:{job,name,reason}[], unrunnable:{job,name,reason}[], note:string}}
 *   run: [{job, name, workflow, kind, why, steps: string[], plan: object}] (plan: a one-job ci-local plan)
 */
export function selectCiPrecheck({ plan, required = null, releaseRequired = null, cfg = parseCiPrecheckConfig(null) }) {
  const jobs = (Array.isArray(plan?.jobs) ? plan.jobs : []).filter((j) => j && CI_SOURCES.has(j.source) && !/:variants$/.test(str(j.id)));
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const req = (Array.isArray(required) ? required : []).map(str).filter(Boolean);
  // required jobs, then (transitively) the jobs an aggregator required job needs
  const why = new Map();
  for (const j of jobs) { const hit = requiredFor(j, req); if (hit.length) why.set(j.id, `required check ${hit.map((h) => `"${h}"`).join(", ")}`); }
  // #6049: required checks of the release branch, run in the lane too (a release-only formatter or wiring job)
  const relReq = (Array.isArray(releaseRequired) ? releaseRequired : []).map(str).filter(Boolean);
  const relHit = new Set();
  for (const j of jobs) {
    const hit = requiredFor(j, relReq);
    for (const h of hit) relHit.add(h);
    if (hit.length && !why.has(j.id)) why.set(j.id, `required check ${hit.map((h) => `"${h}"`).join(", ")} on release branch`);
  }
  const queue = [...why.keys()];
  while (queue.length) {
    const id = queue.shift();
    for (const n of byId.get(id)?.needs ?? []) if (byId.has(n) && !why.has(n)) { why.set(n, `needed by required job ${id}`); queue.push(n); }
  }
  const source = why.size ? "required" : "fallback";
  const note = why.size ? "" : req.length ? "no required check maps to a CI job; conservative lint/typecheck/test set" : "no required checks readable on the base; conservative lint/typecheck/test set";
  const run = [], skipped = [], unrunnable = [];
  for (const j of jobs) {
    const { kind, heavy } = classifyJob(j);
    const base = { job: j.id, name: str(j.name) || j.id };
    if (j.not_applicable) { skipped.push({ ...base, reason: str(j.not_applicable) }); continue; }
    const included = cfg.include.some((e) => matchesEntry(j, kind, e));
    if (cfg.exclude.some((e) => matchesEntry(j, kind, e))) { skipped.push({ ...base, reason: "excluded by lean.ci_precheck_exclude" }); continue; }
    let reason = why.get(j.id) ?? null;
    if (!reason && source === "fallback" && ["lint", "typecheck", "test"].includes(kind)) reason = `${kind} job (fallback set)`;
    if (!reason && included) reason = "named by lean.ci_precheck_include";
    if (heavy && !included && (reason || source === "fallback")) { skipped.push({ ...base, reason: `heavy (${kind}): CI-only unless lean.ci_precheck_include names it` }); continue; }
    if (!reason) { skipped.push({ ...base, reason: source === "required" ? "not a required check" : `${kind} job is not in the fallback set` }); continue; }
    if (j.deferred_reason) { unrunnable.push({ ...base, reason: str(j.deferred_reason) }); continue; }
    const steps = liveSteps(j).map((s) => (s.cwd && s.cwd !== "." ? `cd ${s.cwd} && ${s.command}` : s.command));
    if (!steps.length) { skipped.push({ ...base, reason: "no step runs for this change (scoped out)" }); continue; }
    run.push({ ...base, workflow: str(j.workflow) || null, kind, why: reason, steps, contexts: requiredFor(j, req), plan: { ...plan, jobs: [j] } });
  }
  const cap = Number.isInteger(cfg.maxJobs) ? cfg.maxJobs : DEFAULT_MAX_JOBS;
  for (const r of run.splice(cap)) skipped.push({ job: r.job, name: r.name, reason: `over lean.ci_precheck_max_jobs (${cap}): left to CI` });
  // #6049: release-required contexts with no job the lane runs (no job maps, or the job is skipped / unrunnable here)
  const covered = new Set(run.flatMap((r) => requiredFor(jobs.find((j) => j.id === r.job), relReq)));
  const parity = relReq.filter((c) => !covered.has(c)).map((context) => {
    const j = jobs.find((x) => requiredFor(x, [context]).length);
    if (!j) return { context, reason: "no CI job maps to this required release check" };
    const s = [...skipped, ...unrunnable].find((x) => x.job === j.id);
    return { context, job: j.id, reason: s?.reason ?? "job not run in the lane" };
  });
  // #6109: the lane base's required contexts no local job proves green (none runs, or an unrunnable job touches it): never attested
  const runCtx = new Set(run.flatMap((r) => r.contexts));
  const unrunCtx = new Set(unrunnable.flatMap((u) => requiredFor(jobs.find((j) => j.id === u.job) ?? {}, req)));
  const laneGaps = req.filter((c) => !runCtx.has(c) || unrunCtx.has(c));
  return { source, run, skipped, unrunnable, note, parity, laneGaps };
}

const slug = (id) => str(id).replace(/[^A-Za-z0-9_.-]+/g, "_").slice(0, 120) || "job";

/** The pre-PR check command of one selected job; ci-local's own budget ends a little before the engine's timeout. */
export function ciPrecheckCommand(sel, { perCommandMs = 300000, script = CI_LOCAL_SH } = {}) {
  const minutes = Math.max(1, Math.floor((Number(perCommandMs) > 0 ? Number(perCommandMs) : 300000) / 60000) - 1);
  return `FORGE_CI_LOCAL_MAX_PARALLEL=1 bash ${q(script)} run --repo . --plan ${q(`${CI_PRECHECK_DIR}/${slug(sel.job)}.json`)} --budget-minutes ${minutes}`;
}

/**
 * One round's plan: build the ci-local plan, select, write the one-job plans, and return the commands.
 * Never throws: a planner failure (no yq, unreadable repo) is one unrunnable entry with its reason.
 * @param {{buildPlan:Function, required:string[]|null, cfg:object, wt:string, base:string, lane:string, files:string[], perCommandMs?:number, writeFile:Function, skipJobs?:Set<string>}} p
 *   skipJobs: job ids an earlier round found unrunnable (not rerun)
 * @returns {Promise<{source, note, commands:{job,name,workflow,kind,why,steps,command}[], skipped, unrunnable}>}
 */
export async function deriveCiPrecheck({ buildPlan, required = null, releaseRequired = null, releaseBranch = "", cfg, wt, base, lane, files = [], perCommandMs, writeFile, skipJobs = new Set() }) {
  // The plan build (ci-local, a subprocess) and the two required-check lookups (gh) are independent: they overlap, so the
  // lead of a precheck round costs the slower of them, not their sum. `required`/`releaseRequired` may be promises.
  let plan;
  const planP = Promise.resolve().then(() => buildPlan({ repo: wt, base, baseBranch: lane, ...(releaseBranch ? { releaseBranch } : {}), files }));
  const [planR, requiredV, releaseV] = await Promise.all([planP.then((v) => ({ v }), (e) => ({ e })), Promise.resolve(required).catch(() => null), Promise.resolve(releaseRequired).catch(() => null)]);
  required = requiredV; releaseRequired = releaseV;
  try { if (planR.e) throw planR.e; plan = planR.v; } catch (e) {
    return { source: "none", note: "", commands: [], skipped: [], unrunnable: [{ job: "*", name: "ci-local plan", reason: `CI check plan unavailable: ${str(e?.message ?? e).split("\n")[0].slice(0, 200)}` }], parity: [] };
  }
  const sel = selectCiPrecheck({ plan, required, releaseRequired, cfg });
  const commands = [], unrunnable = [...sel.unrunnable], skipped = [...sel.skipped];
  for (const r of sel.run) {
    if (skipJobs.has(r.job)) { skipped.push({ job: r.job, name: r.name, reason: "unrunnable in an earlier round: left to CI" }); continue; }
    // #6482: the job's repo-wide lint steps run as their own command, first, so a long or timed-out test step cannot hide a lint failure.
    const inv = invariantSplit(r.plan.jobs[0]);
    if (inv) {
      const job = `${r.job}#invariants`, file = `${CI_PRECHECK_DIR}/${slug(job)}.json`;
      if (!skipJobs.has(job)) {
        try {
          await writeFile(file, `${JSON.stringify({ ...r.plan, jobs: [inv.lint] })}\n`);
          commands.push({ job, name: `${r.name} (suite-wide lint)`, workflow: r.workflow, kind: "lint", why: `${r.why}; repo-wide lint steps are never scoped away`, steps: inv.steps, contexts: r.contexts, command: ciPrecheckCommand({ job }, { perCommandMs }) });
          r.steps = r.steps.filter((x) => !inv.steps.includes(x));
          r.plan = { ...r.plan, jobs: [inv.rest] };
        } catch (e) { unrunnable.push({ job, name: r.name, reason: `plan file not written: ${str(e?.message ?? e).slice(0, 120)}` }); }
      }
    }
    try { await writeFile(`${CI_PRECHECK_DIR}/${slug(r.job)}.json`, `${JSON.stringify(r.plan)}\n`); } catch (e) { unrunnable.push({ job: r.job, name: r.name, reason: `plan file not written: ${str(e?.message ?? e).slice(0, 120)}` }); continue; }
    commands.push({ job: r.job, name: r.name, workflow: r.workflow, kind: r.kind, why: r.why, steps: r.steps, contexts: r.contexts, command: ciPrecheckCommand(r, { perCommandMs }) });
  }
  return { source: sel.source, note: sel.note, commands, skipped, unrunnable, parity: sel.parity, laneGaps: [...sel.laneGaps, ...unrunnable.filter((u) => !sel.unrunnable.includes(u)).flatMap((u) => sel.run.find((r) => r.job === u.job)?.contexts ?? [])] };
}

/** A repo-wide lint step: `bash scripts/check-*.sh` (not its `.test.sh`), the shape of the tmp-cleanup, spec-bash and wiring lints. */
const SUITE_LINT = /^(?:bash|sh)\s+['"]?(?:\.\/)?scripts\/check-[\w.-]+(?<!\.test)\.sh['"]?(?:\s|$)/;
export const isSuiteLint = (s) => Boolean(s) && !s.skip && !s.noop && s.kind !== "install" && (!s.cwd || s.cwd === ".") && SUITE_LINT.test(str(s.command));

/**
 * A job with repo-wide lint steps AND other live steps splits in two: `lint` (only the lint steps live) and `rest` (the lint
 * steps skipped). null when the job has no lint step or nothing else to separate them from.
 */
function invariantSplit(job) {
  const live = liveSteps(job);
  const lint = live.filter(isSuiteLint);
  if (!lint.length || lint.length === live.length) return null;
  const mark = (keep) => (s) => (s.kind === "install" || s.noop || s.skip || keep(s) ? s : { ...s, skip: keep === isSuiteLint ? "left to the job's own command" : "run first as the suite-wide lint command" });
  return { lint: { ...job, id: `${job.id}#invariants`, steps: job.steps.map(mark(isSuiteLint)) }, rest: { ...job, steps: job.steps.map(mark((s) => !isSuiteLint(s))) }, steps: lint.map((s) => s.command) };
}

/** The first line of `output` starting with `prefix`, without it; "" when none. */
const lineAfter = (output, prefix) => (String(output ?? "").split("\n").find((l) => l.startsWith(prefix)) ?? "").slice(prefix.length).trim();

/** A require-flag guard (`FAIL: <tool> required (X_REQUIRE_Y=1) but ...`): the repo's own "this tool must be installed" check. */
const REQUIRE_GUARD = /^\W*FAIL:\s*(.*\((?:[A-Z0-9_]*REQUIRE[A-Z0-9_]*)=1\) but .*)$/;
/** Other failure evidence (a test runner's own failures, an exception): never an environment gap. */
const OTHER_FAILURE = /(?:^|\s)(?:not ok\b|FAILED\b|AssertionError|Error:|VIOLATION)|^\W*FAIL:(?!.*\b[A-Z0-9_]*REQUIRE[A-Z0-9_]*=1\) but )/m;
/** #6482: the guard's message when it is the ONLY failure evidence in `output` (the tool is missing in this worktree, not broken code), else "". */
export function missingToolOnly(output) {
  const lines = String(output ?? "").split("\n");
  const hit = lines.map((l) => REQUIRE_GUARD.exec(l)?.[1]).find(Boolean);
  if (!hit) return "";
  const rest = lines.filter((l) => !REQUIRE_GUARD.test(l) && !/^\W*CI_LOCAL_/.test(l) && !/\b\d+ failed\b|failed=\d+/.test(l)).join("\n");
  return OTHER_FAILURE.test(rest) ? "" : hit.trim();
}

/** #6565: a missing-module/command line in a failing job's tail: what an un-run setup step leaves behind. */
const GAP_EVIDENCE = /ModuleNotFoundError|No module named|ImportError|Cannot find (?:module|package)|command not found|: not found$|No such file or directory/;
/** #6565: the un-run setup step named by a `CI_LOCAL_SETUP_GAP: <job> | <step> | <command>` line when it explains the whole failure (the rest of the output holds no other failure evidence), else "". */
export function setupGapOnly(output) {
  const lines = String(output ?? "").split("\n");
  const hit = lines.map((l) => /^\W*CI_LOCAL_SETUP_GAP:\s*(.*)$/.exec(l)?.[1]).find(Boolean);
  if (!hit) return "";
  const rest = lines.filter((l) => !/^\W*CI_LOCAL_/.test(l) && !GAP_EVIDENCE.test(l) && !/\b\d+ failed\b|failed=\d+/.test(l)).join("\n");
  if (OTHER_FAILURE.test(rest)) return "";
  const [, step = "", command = ""] = hit.split(" | ");
  return `${step.trim()}${command.trim() ? ` (${command.trim()})` : ""}`.trim() || hit.trim();
}

/**
 * One derived command's result -> {status: pass|fail|unrunnable|deferred, reason}. Exit 1 is a real failure; exit 2
 * (ci-local DEGRADED: budget, job timeout, missing yq), 124 (killed by the engine's timeout) and 127 (no bash/node) are
 * unrunnable; exit 0 with a CI_LOCAL_DEFERRED line is a job ci-local could not prove here (left to CI).
 */
export function ciPrecheckOutcome(r) {
  const rc = Number(r?.rc), out = String(r?.output ?? "");
  const missing = missingToolOnly(out);
  if (rc === 1 && missing) return { status: "unrunnable", reason: `required tool absent here (CI installs it in a step ci-local does not run): ${missing}`.slice(0, 200) };
  const gap = rc === 1 ? setupGapOnly(out) : "";
  if (gap) return { status: "unrunnable", reason: (/\[pre-install failed:/.test(gap) ? `env.setup_step: ${gap}; the failing step needs what it installs` : `env.setup_step: ${gap} is not run by ci-local; the failing step needs what it installs`).slice(0, 300) }; // #6644: a failed pre-install names its step
  if (rc === 1) return { status: "fail", reason: lineAfter(out, "CI_LOCAL_FAIL:") || "exit 1" };
  if (rc === 0) { const d = lineAfter(out, "CI_LOCAL_DEFERRED:"); return d ? { status: "deferred", reason: d.split(" | ").slice(2).join(" | ") || d } : { status: "pass", reason: "" }; }
  if (rc === 124) return { status: "unrunnable", reason: "timed out (host load or a long suite); left to CI" };
  if (rc === 127) return { status: "unrunnable", reason: `could not start: ${out.split("\n").map((l) => l.trim()).find(Boolean)?.slice(0, 160) ?? "command not found"}` };
  const deg = lineAfter(out, "CI_LOCAL_RESULT: DEGRADED");
  return { status: "unrunnable", reason: (deg.replace(/^reason=/, "") || lineAfter(out, "CI_LOCAL_DEGRADED:") || `exit ${Number.isFinite(rc) ? rc : "?"}`).slice(0, 200) };
}
