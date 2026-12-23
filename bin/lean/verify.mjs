// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Verify-by-CI (#4167): run the lane's heavy verification on CI runners instead of the host. The engine pushes the
 * branch, dispatches the configured workflow (or waits on the head commit's push-triggered checks), and returns the
 * failed jobs' log tails for the builder's fix loop. All GitHub effects go through the injected io.
 */
import { parseProbesMode } from "./probes.mjs"; // #6713
import { parseTestPolicy, parsePatterns } from "./testpolicy.mjs"; // #6715
import { parseBudget, DEFAULT_BUDGET } from "./verify-runner.mjs"; // #6714
import { ciPollDelayMs } from "../engine.mjs";
import { parseE2e } from "./e2e.mjs";
import { parseSandboxes } from "./testsandbox.mjs";
import { parseBaselines } from "./baselines.mjs";

export const VERIFY_MODES = Object.freeze(["local", "ci", "hybrid"]);
/** Changed files that never need the CI matrix (docs-only lanes skip CI verification). */
export const DEFAULT_SKIP_PATHS = Object.freeze(["*.md", "*.mdx", "*.rst", "*.txt", "docs/**", "devdocs/**"]);
export const DEFAULT_MAX_ROUNDS = 2;
/** Per-command timeout of the pre-PR declared check commands (#4240, `verify.precheck_timeout_seconds`). */
export const DEFAULT_PRECHECK_TIMEOUT_SECONDS = 300;
/** #7048: how long launches wait for the base check (`verify.base_check_wait_seconds`); its per-command limit is derived from this (basered-pool.mjs probeLimits). */
export const DEFAULT_BASE_CHECK_WAIT_SECONDS = 600;
/** Total budget of one round of pre-PR check commands (#4318, `verify.precheck_total_seconds`; 10 min since #4331, and
 * forge.yaml `lean.precheck.max_minutes` overrides it). The rest of the round is deferred to CI. */
export const DEFAULT_PRECHECK_TOTAL_SECONDS = 600;
/** Safety ceiling: total characters of failed-job log handed to the builder (#6734: raised from 12000; a cut is reported by capLogs). */
export const LOG_CAP = 400000;
/** No run or check for the head after this long means CI is unavailable (local fallback). */
export const DEFAULT_GRACE_MS = 5 * 60000;
const LEAN_PREFIX = ".forge-lean/";
/** The lane's own report-only check run (#4270, `verify.check_run`): never part of ForgeDock's own CI waits. */
export const VERIFY_CHECK_NAME = "forgedock/verify";
/** Checks API output.text limit is 65535 characters; stay well under it. */
export const VERIFY_TEXT_CAP = 60000;
const OK = ["success", "neutral", "skipped"];
/** #5718 `verify.cancel_superseded`: off (default) | own (runs this actor triggered) | all (every run of the branch). */
export const CANCEL_SUPERSEDED_MODES = Object.freeze(["off", "own", "all"]);
export const parseCancelSuperseded = (v) => { const s = String(v ?? "").trim().toLowerCase(); return s === "true" ? "own" : CANCEL_SUPERSEDED_MODES.includes(s) ? s : "off"; };
/**
 * #5718 `verify.settle`: how long gate checks that have not reported are waited on. `fixed` (default): the whole grace
 * period, as before. `condition`: until the head's check suites say nothing more can report (settleKnown), at most the
 * grace period. `shadow`: waits as `fixed` and records when `condition` would have decided and whether the gating set
 * was the same.
 */
export const SETTLE_MODES = Object.freeze(["fixed", "shadow", "condition"]);
/** The condition never holds before this long after the push: GitHub creates check suites asynchronously. */
export const SETTLE_MIN_MS = 20000;
/**
 * #5718: true when the required set of a head is known: its check suites were read on two consecutive polls with the
 * same ids, at least one exists, every suite is completed, and `minMs` has passed. A suite that is queued or in progress
 * may still register checks, so the set is not known. `prev` is the id list of the previous poll (null on the first).
 * @returns {{known: boolean, ids: string[]}}
 */
export function settleKnown({ suites, prev, elapsedMs, minMs = SETTLE_MIN_MS }) {
  const list = Array.isArray(suites) ? suites : [];
  const ids = list.map((x) => String(x?.id)).sort();
  const stable = Array.isArray(prev) && prev.length === ids.length && prev.every((id, i) => id === ids[i]);
  return { known: ids.length > 0 && stable && elapsedMs >= minMs && list.every((x) => String(x?.status).toLowerCase() === "completed"), ids };
}

/**
 * forge.yaml `verify:` section (block style; parseForgeYaml gives strings) → {mode, workflow, pathsInput, skipPaths,
 * maxRounds, precheckTimeoutSeconds, precheckTotalSeconds, checkRun, checks, postMerge, duplicateExports, e2e}. Invalid values fall back to the defaults; mode defaults to local (today's
 * behaviour); checkRun (`check_run`, #4270) is true only for the literal `true`; checks (#4387) is the optional allow-list
 * of check names that gate CI verification, or null; e2e is the e2e merge gate (#4403, e2e.mjs parseE2e). #4406: postMerge (`post_merge`) is the command run on
 * the merged tree at base-sync before the push (null: the lane's scoped typecheck); duplicateExports is false only for the literal `false`. #4585: invariants (`invariants`, a block list read by engine-cli
 * readVerify) are repo-wide check commands that run in every pre-PR round whichever tests were selected; [] when none.
 */
export function parseVerify(sec = {}) {
  const s = sec && typeof sec === "object" ? sec : {};
  const str = (v) => (v === undefined || v === null ? "" : String(v).trim());
  const mode = VERIFY_MODES.includes(str(s.mode)) ? str(s.mode) : "local";
  const workflow = /^[A-Za-z0-9._/-]+$/.test(str(s.workflow)) ? str(s.workflow) : null;
  const pathsInput = /^[A-Za-z_][A-Za-z0-9_-]*$/.test(str(s.paths_input)) ? str(s.paths_input) : null;
  const rawSkip = Array.isArray(s.skip_paths) ? s.skip_paths : str(s.skip_paths) ? str(s.skip_paths).split(",") : null;
  const skipPaths = rawSkip ? rawSkip.map((x) => String(x).trim()).filter(Boolean) : [...DEFAULT_SKIP_PATHS];
  const n = Number(str(s.max_rounds));
  const maxRounds = str(s.max_rounds) !== "" && Number.isInteger(n) && n >= 0 && n <= 10 ? n : DEFAULT_MAX_ROUNDS;
  const t = Number(str(s.precheck_timeout_seconds));
  const precheckTimeoutSeconds = str(s.precheck_timeout_seconds) !== "" && Number.isInteger(t) && t >= 1 && t <= 3600 ? t : DEFAULT_PRECHECK_TIMEOUT_SECONDS;
  const tt = Number(str(s.precheck_total_seconds));
  const precheckTotalSeconds = str(s.precheck_total_seconds) !== "" && Number.isInteger(tt) && tt >= 1 && tt <= 7200 ? tt : DEFAULT_PRECHECK_TOTAL_SECONDS;
  const bw = Number(str(s.base_check_wait_seconds)), baseCheckWaitSeconds = Number.isInteger(bw) && bw >= 120 && bw <= 3600 ? bw : DEFAULT_BASE_CHECK_WAIT_SECONDS; // omitted from the result at the default
  const checkRun = str(s.check_run).toLowerCase() === "true";
  const rawChecks = Array.isArray(s.checks) ? s.checks : str(s.checks).split(",");
  const names = rawChecks.map((x) => String(x ?? "").trim()).filter(Boolean);
  const checks = names.length ? [...new Set(names)] : null;
  const settle = SETTLE_MODES.includes(str(s.settle).toLowerCase()) ? str(s.settle).toLowerCase() : "fixed"; // #5718: both keys are absent from the result at their defaults
  const postMerge = str(s.post_merge) || null;
  // a flow list (`[a, "b c"]`) arrives as one scalar from the one-level reader: strip the brackets and quotes
  const rawFlaky = Array.isArray(s.flaky) ? s.flaky : str(s.flaky).trim().replace(/^\[(.*)\]$/s, "$1").split(",");
  const flaky = [...new Set(rawFlaky.map((x) => String(x ?? "").trim().replace(/^(["'])(.*)\1$/s, "$2").trim()).filter(Boolean))];
  const duplicateExports = str(s.duplicate_exports).toLowerCase() !== "false";
  const execBits = str(s.exec_bits).toLowerCase() !== "false"; // #6239: off only for the literal `false`; omitted from the result at the default
  const enumeratingMechanical = str(s.enumerating_mechanical).toLowerCase() !== "false"; // #5480: forge.yaml lean.enumerating.mechanical
  const invariants = [...new Set((Array.isArray(s.invariants) ? s.invariants : []).map((x) => String(x ?? "").trim()).filter(Boolean))];
  // #4792: guard_command maps an extension (`.py` or `py`) to a test-file command template; read by engine-cli readYamlMap; the key is omitted when empty so unconfigured repos parse as before
  const guardCommand = {};
  if (s.guard_command && typeof s.guard_command === "object" && !Array.isArray(s.guard_command)) {
    for (const [k, v] of Object.entries(s.guard_command)) {
      const ext = String(k).trim().toLowerCase().replace(/^\.?/, "."), cmd = str(v);
      if (ext.length > 1 && cmd) guardCommand[ext] = cmd;
    }
  }
  const sandboxes = parseSandboxes(s.sandboxes); // #5450: omitted when none, so unconfigured repos parse as before
  const baselines = parseBaselines(s.baselines); // #5448: suites validate runs when matching paths change
  const precheckBlock = str(s.precheck_block).toLowerCase() === "true"; // #5079: a still-failing declared check stops the lane (ci.red)
  const guardBlock = str(s.guard_block).toLowerCase() !== "false"; // #5239: verify.invariants (the pre-merge guard set) block the merge unless false
  const guardBypass = str(s.guard_bypass).toLowerCase() === "true"; // #5992: opt in: a lane clear of a red guard's files proceeds; the guard is re-run at merge
  const probes = parseProbesMode(s.probes); // #6713: verify.probes off|shadow|enforce, a separate key from `mode`; omitted at the default
  const testPolicy = parseTestPolicy(s.test_policy); // #6715: verify.test_policy off|shadow|enforce; omitted at the default
  const testPolicyPatterns = s.test_policy_patterns == null ? null : parsePatterns(s.test_policy_patterns);
  const budget = s.budget && typeof s.budget === "object" ? parseBudget(s.budget) : null; // #6714: verify.budget {probes,turns,seconds,rounds}; omitted at the defaults
  return { ...(probes !== "off" ? { probes } : {}), ...(testPolicy !== "off" ? { testPolicy } : {}), ...(testPolicyPatterns ? { testPolicyPatterns } : {}), ...(budget && JSON.stringify(budget) !== JSON.stringify(DEFAULT_BUDGET) ? { budget } : {}), ...(settle !== "fixed" ? { settle } : {}), ...(parseCancelSuperseded(s.cancel_superseded) !== "off" ? { cancelSuperseded: parseCancelSuperseded(s.cancel_superseded) } : {}), mode, workflow, pathsInput, skipPaths, maxRounds, precheckTimeoutSeconds, precheckTotalSeconds, ...(baseCheckWaitSeconds !== DEFAULT_BASE_CHECK_WAIT_SECONDS ? { baseCheckWaitSeconds } : {}), checkRun, checks, postMerge, flaky, duplicateExports, ...(execBits ? {} : { execBits: false }), enumeratingMechanical, invariants, ...(precheckBlock ? { precheckBlock } : {}), ...(guardBlock ? {} : { guardBlock: false }), ...(Object.keys(guardCommand).length ? { guardCommand } : {}), ...(baselines.length ? { baselines } : {}), ...(Object.keys(sandboxes).length ? { sandboxes } : {}), e2e: parseE2e(s), ...(guardBypass ? { guardBypass } : {}) };
}

const globRe = (g) => new RegExp(`^${g.split("**").map((p) => p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")).join(".*")}$`);
/** A glob without "/" matches the basename anywhere (gitignore style); one with "/" matches the whole path. */
export function matchesGlob(file, glob) {
  const f = String(file), g = String(glob).replace(/^\.?\//, "");
  return g.includes("/") ? globRe(g).test(f) : globRe(g).test(f.split("/").at(-1));
}
/** Changed files that CI must see: everything except the engine's own `.forge-lean/` hand-off files. */
export const verifiableFiles = (files) => (files ?? []).filter((f) => f && !String(f).startsWith(LEAN_PREFIX));
/** True when every verifiable changed file matches a skip glob (a docs-only lane), or there is none. */
export function skipsCi(files, skipPaths = DEFAULT_SKIP_PATHS) {
  const fs = verifiableFiles(files);
  return fs.every((f) => skipPaths.some((g) => matchesGlob(f, g)));
}

/** Tail each log so the total stays under `cap` characters; a cut log carries `dropped_chars` (#6734). */
export function capLogs(failures, cap = LOG_CAP) {
  const per = Math.max(500, Math.floor(cap / Math.max(1, failures.length)));
  return failures.map((f) => { const l = String(f.log ?? ""); return l.length > per ? { ...f, log: `…${l.slice(-per)}`, dropped_chars: l.length - per } : { ...f, log: l }; });
}
const runIdOf = (url) => /\/actions\/runs\/(\d+)/.exec(String(url ?? ""))?.[1] ?? null;
/**
 * Failed checks [{name, url}] → capped [{job, url, log}]: one `failedLogs` fetch per Actions run id, the log attached to
 * the first check of that run only (#4240: shared by runCiVerify and the merge-time fix rounds).
 */
export async function collectFailedLogs(io, failedChecks) {
  const logs = {}, out = [];
  for (const c of failedChecks ?? []) {
    const id = runIdOf(c.url);
    if (id && !(id in logs)) { try { logs[id] = String((await io.failedLogs?.(id)) ?? ""); } catch { logs[id] = ""; } }
    out.push({ job: c.name, url: c.url ?? null, log: id && !out.some((x) => runIdOf(x.url) === id) ? logs[id] : "" });
  }
  return capLogs(out);
}
/**
 * #4586: split failures [{job, log}] by `verify.flaky` ids: a failure is flaky when its job name equals an id. Flaky
 * failures are reported only; `own` is what may block or reach the builder. Never by log text: a job whose log names a
 * flaky test can also hold a real failure, and an Actions run attaches its failed logs to its first failed check (#4614).
 */
export function splitFlaky(failures, flaky = []) {
  const ids = (flaky ?? []).filter(Boolean);
  const own = [], known = [];
  for (const f of failures ?? []) (ids.includes(f?.job) ? known : own).push(f);
  return { own, flaky: known };
}
const RANK = { failure: 2, pending: 1, success: 0 };
/**
 * #4387: one check per name at its latest attempt: the highest check-run id (ids grow monotonically, so a rerun or a later
 * push/pull_request run of the same job wins). A name with any entry lacking a numeric id keeps its worst state.
 */
export function latestPerName(checks) {
  const by = new Map();
  for (const c of checks ?? []) { if (!by.has(c?.name)) by.set(c?.name, []); by.get(c?.name).push(c); }
  return [...by.values()].map((xs) => xs.every((c) => Number.isFinite(Number(c?.id)) && c?.id !== null && c?.id !== "")
    ? xs.reduce((a, b) => (Number(b.id) > Number(a.id) ? b : a))
    : xs.reduce((a, b) => ((RANK[b?.state] ?? 1) > (RANK[a?.state] ?? 1) ? b : a)));
}
/**
 * #4387: the check names that gate CI verification: forge.yaml `verify.checks`, else the base branch's required checks
 * under `merge_wait: required`, else null (every check gates, as before). An unreadable or empty required set is null.
 */
export async function ciGate({ io, lane, mergeWait, verify }) {
  if (verify?.checks?.length) return [...verify.checks];
  if (mergeWait !== "required" || !io?.requiredChecks) return null;
  let req = [];
  try { req = (await io.requiredChecks(lane)) ?? []; } catch { req = []; }
  return Array.isArray(req) && req.length ? req : null;
}
/** #4387: the `rerunOf` of the re-verify after a rerun of `v`'s failed jobs: [{name, id}] (commit checks) or {runId, attempt}. */
export const rerunTarget = (v) => (v?.failedChecks ? v.failedChecks.map((c) => ({ name: c.name, id: c.id ?? null })) : { runId: v?.runId ?? null, attempt: v?.attempt ?? null });
/**
 * #4387: rerun the failed jobs of a red verification once (`io.rerunFailedJobs`, `gh run rerun <id> --failed`), so a
 * no-commit fix round can tell a flake from a real failure. Returns {ok, runs, jobs, detail}; never throws.
 */
export async function rerunFailedOnce({ io, v }) {
  const jobs = (v?.failures ?? []).map((f) => f.job);
  const runs = v?.failedChecks ? [...new Set(v.failedChecks.map((c) => runIdOf(c.url)).filter(Boolean))] : v?.runId != null ? [String(v.runId)] : [];
  if (!io?.rerunFailedJobs) return { ok: false, runs, jobs, detail: "no rerun seam" };
  if (!runs.length) return { ok: false, runs, jobs, detail: "no Actions run to rerun" };
  try { for (const id of runs) await io.rerunFailedJobs(id); }
  catch (e) { return { ok: false, runs, jobs, detail: `rerun could not start: ${String(e?.stderr ?? e?.message ?? e).split("\n")[0].slice(0, 200)}` }; }
  return { ok: true, runs, jobs, detail: `reran ${runs.length} run(s)` };
}
const sameSha = (a, b) => Boolean(a && b) && (String(a).startsWith(b) || String(b).startsWith(a));

/**
 * One CI verification of `head` on `branch`. Returns {result: pass|fail|timeout|unavailable|skipped, failures, runUrl,
 * detail, runId}. `push` is called before any CI call (never for a skipped lane); `exclude` lists run ids already judged,
 * so a re-dispatch on the same head never reuses an old run; `onPoll` runs before each wait (lease renew, progress).
 * #4387: `gate` (ciGate) limits which commit checks decide; each name counts at its latest attempt. `rerunOf`
 * (rerunTarget) makes the re-verify after a rerun wait for newer attempts than the ones judged red.
 */
export async function runCiVerify({ io, branch, head, changedFiles, verify, ciMaxMinutes = 360, now = () => Date.now(), sleep, random = Math.random,
  push = async () => {}, exclude = [], onPoll = async () => {}, graceMs = DEFAULT_GRACE_MS, gate = null, rerunOf = null, onSettle = () => {} }) {
  const v = verify ?? parseVerify({});
  // #5718: `fixed` never reads check suites; the two other modes need the seam, else they are `fixed` too.
  const settleMode = SETTLE_MODES.includes(v.settle) && v.settle !== "fixed" && io?.checkSuites ? v.settle : "fixed";
  const st = { prev: null, knownAt: null, knownNames: null, reported: false };
  const files = verifiableFiles(changedFiles);
  if (skipsCi(files, v.skipPaths)) return { result: "skipped", failures: [], runUrl: null, detail: `all ${files.length} changed file(s) match skip_paths` };
  await push();
  const startedAt = now();
  const unavailable = (detail) => ({ result: "unavailable", failures: [], runUrl: null, detail });
  if (v.workflow) {
    if (!io.dispatchWorkflow || !io.workflowRuns) return unavailable("no workflow dispatch seam");
    const inputs = v.pathsInput ? { [v.pathsInput]: files.join("\n") } : {};
    try { await io.dispatchWorkflow({ workflow: v.workflow, ref: branch, inputs }); }
    catch (e) { return unavailable(`workflow ${v.workflow} could not be dispatched: ${String(e?.stderr ?? e?.message ?? e).split("\n")[0].slice(0, 200)}`); }
  } else if (!io.commitChecks) return unavailable("no commit-checks seam");
  const skip = new Set(exclude.map(String));
  const rerunRun = rerunOf && !Array.isArray(rerunOf) && rerunOf.runId != null ? rerunOf : null;
  if (rerunRun) skip.delete(String(rerunRun.runId));
  const staleIds = new Map(Array.isArray(rerunOf) ? rerunOf.filter((c) => c?.id != null).map((c) => [c.name, Number(c.id)]) : []);
  const gateSet = Array.isArray(gate) && gate.length ? new Set(gate) : null;
  for (let i = 0; ; i++) {
    if (v.workflow) {
      let runs = [];
      try { runs = (await io.workflowRuns({ workflow: v.workflow, branch })) ?? []; } catch { runs = []; }
      const run = runs.find((r) => sameSha(r?.headSha, head) && !skip.has(String(r?.databaseId)));
      const stale = run && rerunRun && String(run.databaseId) === String(rerunRun.runId) && !(Number(run.attempt) > Number(rerunRun.attempt ?? 0));
      if (run && !stale && String(run.status).toLowerCase() === "completed") {
        const c = String(run.conclusion ?? "").toLowerCase();
        if (OK.includes(c)) return { result: "pass", failures: [], runUrl: run.url ?? null, runId: run.databaseId, detail: `${v.workflow} ${c}` };
        let log = "";
        try { log = String((await io.failedLogs?.(run.databaseId)) ?? ""); } catch { log = ""; }
        return { result: "fail", failures: capLogs([{ job: run.name ?? v.workflow, url: run.url ?? null, log }]), runUrl: run.url ?? null, runId: run.databaseId, attempt: run.attempt ?? null, detail: `${v.workflow} ${c || "failed"}` };
      }
      if (!run && now() - startedAt >= graceMs) return unavailable(`no ${v.workflow} run for ${String(head).slice(0, 12)} appeared within ${Math.round(graceMs / 60000)} min`);
    } else {
      let checks = [];
      try { checks = ((await io.commitChecks(head)) ?? []).filter((c) => c?.name !== VERIFY_CHECK_NAME); } catch { checks = []; }
      if (!checks.length && now() - startedAt >= graceMs) return unavailable(`no checks reported for ${String(head).slice(0, 12)} within ${Math.round(graceMs / 60000)} min`);
      const latest = latestPerName(checks).map((c) => (staleIds.has(c.name) && !(Number(c.id) > staleIds.get(c.name)) ? { ...c, state: "pending" } : c));
      // #4387: only gating checks decide; gate names not reported yet are waited on for the grace period, and with none reported every check gates.
      const gating = gateSet ? latest.filter((c) => gateSet.has(c.name)) : [];
      const relevant = gating.length ? gating : latest;
      const missing = gateSet ? [...gateSet].filter((n) => !latest.some((c) => c.name === n)) : [];
      let waitMissing = missing.length && now() - startedAt < graceMs;
      if (settleMode !== "fixed" && missing.length && st.knownAt === null && waitMissing) {
        let suites = null;
        try { suites = await io.checkSuites(head); } catch { suites = null; } // unreadable: not known, keep waiting
        const k = settleKnown({ suites, prev: st.prev, elapsedMs: now() - startedAt });
        st.prev = suites ? k.ids : null;
        if (k.known) { st.knownAt = now() - startedAt; st.knownNames = (gating.length ? gating : latest).map((c) => c.name).sort(); }
      }
      if (settleMode === "condition" && st.knownAt !== null) waitMissing = false;
      if (settleMode !== "fixed" && missing.length && !waitMissing && !st.reported) {
        st.reported = true;
        const names = relevant.map((c) => c.name).sort();
        try { onSettle({ mode: settleMode, missing, waited_ms: now() - startedAt, known_at_ms: st.knownAt, grace_ms: graceMs, agreed: st.knownNames === null ? null : JSON.stringify(st.knownNames) === JSON.stringify(names) }); } catch { /* a record, never a verdict */ }
      }
      if (relevant.length && !waitMissing && relevant.every((c) => c.state !== "pending")) {
        const failed = relevant.filter((c) => c.state === "failure");
        const ignored = gating.length ? latest.filter((c) => !gateSet.has(c.name) && c.state === "failure").map((c) => c.name) : [];
        const note = ignored.length ? `; ignored non-gating: ${ignored.join(", ")}` : "";
        if (!failed.length) return { result: "pass", failures: [], runUrl: null, detail: `${relevant.length} ${gating.length ? "gating " : ""}check(s) green${note}` };
        return { result: "fail", failures: await collectFailedLogs(io, failed), failedChecks: failed.map((c) => ({ name: c.name, id: c.id ?? null, url: c.url ?? null })), runUrl: failed[0].url ?? null,
          detail: `${failed.length} check(s) failed: ${failed.map((c) => c.name).join(", ")}${note}` };
      }
    }
    if (now() - startedAt >= ciMaxMinutes * 60000) return { result: "timeout", failures: [], runUrl: null, detail: `CI still pending after ${ciMaxMinutes} min` };
    await onPoll();
    await sleep(ciPollDelayMs(i, random));
  }
}

/** Events whose runs only verify a head; a push or dispatch run may deploy, so it is never cancelled here. */
export const SUPERSEDED_EVENTS = Object.freeze(["pull_request", "pull_request_target"]);
/**
 * #5718: the runs of `branch` a push of `head` superseded (pure): queued or running, of a verification event, for another
 * head sha, created before `pushedAt` when it is given, and under `own` triggered by `actor`. `runs`: [{id, headSha, status, event, actor, createdAt}].
 */
export function supersededRuns({ runs, head, mode = "own", actor = null, events = SUPERSEDED_EVENTS, pushedAt = null }) {
  if (mode !== "own" && mode !== "all") return [];
  if (!head || (mode === "own" && !actor)) return [];
  const live = ["queued", "in_progress", "waiting", "pending", "requested"];
  return (runs ?? []).filter((r) => r?.id != null && r.headSha && !sameSha(r.headSha, head) && live.includes(String(r.status).toLowerCase()) && events.includes(r.event)
    && (mode === "all" || String(r.actor ?? "").toLowerCase() === String(actor).toLowerCase()) && (pushedAt == null || !(Date.parse(r.createdAt) > pushedAt)));
}
/**
 * #5718: cancel the superseded runs of `branch` after `head` was pushed. Seams: `io.branchRuns(branch)`, `io.cancelRun(id)`,
 * `io.viewerLogin()` (only for `own`). Never throws and never touches a run of `head`: {cancelled: id[], failed: id[], skipped?: why}.
 */
export async function cancelSuperseded({ io, branch, head, mode = "off", pushedAt = null, dryRun = false }) {
  if (mode !== "own" && mode !== "all") return { cancelled: [], failed: [], skipped: "off" };
  if (!io?.branchRuns || !io?.cancelRun) return { cancelled: [], failed: [], skipped: "no seam" };
  let runs = [], actor = null;
  try { actor = mode === "own" ? await io.viewerLogin?.() : null; runs = (await io.branchRuns(branch)) ?? []; } catch { return { cancelled: [], failed: [], skipped: "runs unreadable" }; }
  if (mode === "own" && !actor) return { cancelled: [], failed: [], skipped: "actor unknown" };
  const out = { cancelled: [], failed: [] };
  for (const r of supersededRuns({ runs, head, mode, actor, pushedAt })) {
    if (dryRun) { out.cancelled.push(r.id); continue; }
    try { await io.cancelRun(r.id); out.cancelled.push(r.id); } catch { out.failed.push(r.id); } // already finished (409) or no permission: the run just completes
  }
  return out;
}

const VALIDATE_KINDS = ["validate_missing", "validate_failed"], REQUIREMENT_KINDS = ["requirement_unimplemented", "requirement_no_status", "untracked_deferral"];
/**
 * #4270: the `forgedock/verify` check-run payload from the results the lane already computed (no gate logic of its own).
 * commands: [{command, rc}] of the last declared-check round, or null (none configured); structure: the structure delta or
 * null; undeclaredEdges: package edges the contract does not name; docs: io.docsFreshness result or null; precheck: the
 * conformance precheck failures of the last gate() run (null = never ran); amendments: its amendment problems; hotspots:
 * whether hotspot facts were available; thin (#6769): the thin lane's merge-time probe gate {probes, failing: [id], rounds} or null (not a thin lane: the gate is absent). Returns {conclusion, gates: [{id, ok, ran, evidence}], title, summary, text}. A gate
 * counts only when it ran (#4297): failure if a gate that ran failed, neutral ("no gates ran") when none ran, else success.
 */
export function verifyReport({ head = null, commands = null, structure = null, undeclaredEdges = [], docs = null, precheck = null, amendments = [], hotspots = false, contract = null, result = null, thin = null } = {}) {
  const NOT_RUN = "not run";
  const pre = Array.isArray(precheck) ? precheck : [];
  const details = (kinds) => pre.filter((f) => kinds.includes(f?.kind)).map((f) => String(f.detail ?? f.code ?? ""));
  const runs = Array.isArray(result?.validation) ? result.validation : [];
  const reqs = Array.isArray(result?.requirements) ? result.requirements : [];
  const edges = (xs) => (xs ?? []).map((e) => `${e?.from}→${e?.to}${e?.manifest ? ` (${e.manifest})` : ""}`);
  const gate = (id, ran, failures, okEvidence) => ({ id, ok: !failures.length, ran: Boolean(ran), evidence: !ran ? NOT_RUN : failures.length ? failures : okEvidence });
  const gates = [
    gate("precheck.commands", Array.isArray(commands), (commands ?? []).filter((c) => c.rc !== 0).map((c) => `${c.command} (exit ${c.rc})`),
      (commands ?? []).map((c) => ({ command: c.command, rc: c.rc }))),
    gate("structure.edges", Boolean(structure), edges(undeclaredEdges).map((e) => `undeclared ${e}`), { added: edges(structure?.package_edges_added) }),
    gate("docs.freshness", Boolean(docs), docs && !docs.ok ? [String(docs.output ?? "stale docs").slice(0, 2000)] : [], "ok"),
    gate("conformance.scope", precheck !== null, details(["scope_creep"]), "every changed file is inside the contract's deliverables"),
    gate("conformance.validate", precheck !== null, details(VALIDATE_KINDS),
      (contract?.validate ?? []).map((v) => { const r = runs.find((x) => x?.id === v.id); return { id: v.id, command: v.command, ...(r?.exit !== undefined ? { exit: r.exit } : r?.ci ? { ci: true } : {}) }; })),
    gate("conformance.requirements", precheck !== null, details(REQUIREMENT_KINDS), reqs.map((r) => ({ id: r?.id, status: r?.status }))),
    gate("maintenance.hotspot_growth", precheck !== null && Boolean(hotspots), details(["hotspot_growth"]), "no over-threshold file grew past the limit"),
    gate("conformance.amendments", precheck !== null, (amendments ?? []).map((a) => String(a?.detail ?? a)), "ok"),
    ...(thin ? [thin.probes > 0 || (thin.failing ?? []).length ? gate("thin.probes", true, (thin.failing ?? []).map((id) => (thin.probes > 0 || !/^check\d+$/.test(String(id)) ? `probe ${id} fails at the merge head` : `declared check ${id} fails at the merge head`)), { probes: thin.probes ?? 0, head })
      : { ...gate("thin.probes", false, [], NOT_RUN), note: "no kept probe remains: the lane fell back to its declared checks" }] : []), // #6776: zero kept probes is not a pass of the probe oracle
  ];
  const ran = gates.filter((g) => g.ran), failed = ran.filter((g) => !g.ok);
  const conclusion = failed.length ? "failure" : ran.length ? "success" : "neutral";
  const title = failed.length ? `${failed.length} of ${ran.length} deterministic gate(s) failed` : ran.length ? `${ran.length} deterministic gate(s) passed` : "no gates ran";
  const summary = [`ForgeDock deterministic gates${head ? ` at \`${String(head).slice(0, 12)}\`` : ""}: report only (requiring it is the repository's branch-protection choice).`, "",
    ...((ran.length || gates.some((g) => g.note)) ? gates.map((g) => `- ${!g.ran ? "⏭️" : g.ok ? "✅" : "❌"} \`${g.id}\`${g.ran ? "" : ` (not run${g.note ? `: ${g.note}` : ""})`}`) : ["no gates ran"])].join("\n");
  let json = JSON.stringify({ head, conclusion, gates }, null, 2);
  if (json.length > VERIFY_TEXT_CAP) json = JSON.stringify({ head, conclusion, truncated: true, gates: gates.map((g) => ({ id: g.id, ok: g.ok, ran: g.ran, evidence: JSON.stringify(g.evidence).slice(0, Math.floor(VERIFY_TEXT_CAP / (gates.length + 1))) })) }, null, 2);
  return { conclusion, gates, title, summary, text: "```json\n" + json + "\n```" };
}

/**
 * #5718 `forgedock ci cancel-superseded (--pr N | --branch B) [--repo o/r] [--mode own|all] [--dry-run]`: cancel the
 * verification runs an older head of a branch still has in flight. The mode comes from forge.yaml
 * `verify.cancel_superseded` unless `--mode` is given; off does nothing. `deps`: {seams({repo}), gh(args), config, print}.
 */
export async function cancelSupersededFromCli(argv, deps) {
  const print = deps.print ?? ((s) => process.stdout.write(`${s}\n`));
  const opt = (name) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : null; };
  const pr = opt("--pr"), dryRun = argv.includes("--dry-run");
  let branch = opt("--branch"), head = null;
  const mode = opt("--mode") ? parseCancelSuperseded(opt("--mode")) : deps.config?.cancelSuperseded ?? "off";
  const repo = opt("--repo") ?? deps.repo ?? null;
  if (!repo || (!pr && !branch) || (pr && !/^\d+$/.test(pr))) { print("usage: forgedock ci cancel-superseded (--pr N | --branch B) [--repo owner/repo] [--mode own|all] [--dry-run]"); return 2; }
  if (mode === "off") { print("cancel-superseded: off (set verify.cancel_superseded: own|all in forge.yaml, or pass --mode)"); return 0; }
  try {
    if (pr) { const v = JSON.parse(await deps.gh(["pr", "view", pr, "-R", repo, "--json", "headRefName,headRefOid"])); branch = v.headRefName; head = v.headRefOid; }
    else head = String(await deps.gh(["api", `repos/${repo}/branches/${encodeURIComponent(branch)}`, "--jq", ".commit.sha"])).trim();
  } catch (e) { print(`cancel-superseded: cannot read the head of ${pr ? `#${pr}` : branch}: ${String(e?.stderr ?? e?.message ?? e).split("\n")[0].slice(0, 200)}`); return 1; }
  const r = await cancelSuperseded({ io: deps.seams({ repo }), branch, head, mode, dryRun });
  print(`cancel-superseded: ${branch} at ${String(head).slice(0, 12)} (${mode}${dryRun ? ", dry run" : ""}): ${r.skipped ? `skipped (${r.skipped})` : `${r.cancelled.length} run(s) ${dryRun ? "would be cancelled" : "cancelled"}${r.cancelled.length ? `: ${r.cancelled.join(", ")}` : ""}${r.failed.length ? `; ${r.failed.length} could not be cancelled` : ""}`}`);
  return r.skipped && r.skipped !== "off" ? 1 : 0;
}
