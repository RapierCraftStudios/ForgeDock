/**
 * Headless entry point: `forgedock run-issue <issue>` drives one issue through the
 * durable engine; scanStalls finds dead-lease issues for the orchestrator to resume.
 * `forgedock resume-stalled [--dry-run] [--lane <lane>]` enumerates all in-flight
 * issues, calls scanStalls, and re-dispatches each stalled issue via run-issue.
 */
import { validateForgeYaml, formatFinding } from "./config-schema.mjs";
import { parseDocsConfig } from "./lean/docsgate.mjs";
import { parseLaunchSurfaces } from "./lean/launchsurfaces.mjs";
import { normalizeStacking, parsePlanned, formatPlanned, parseStackedOn, formatStackedOn } from "./lean/stacking.mjs";
import { parseOutcomeEvidenceConfig } from "./lean/outcomeevidence.mjs";
import { parsePagesConfig, PAGE_RE, designHold } from "./lean/pagegate.mjs";
import { parseDesignConfig } from "./lean/design-gate.mjs";
import { readNorthstar, NORTHSTAR_HINT, formatNorthstarLine } from "./lean/northstar.mjs"; // #6368
import { execFileSync } from "node:child_process";
import { mapLimit } from "./lean/pmap.mjs";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
const RECOVERING_LABEL = "workflow:recovering";
import { readdirSync, statSync, readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { killSwitch } from "./flow/ab.mjs"; // #6724
import { flowLanes, escapesFromCache } from "./stats/flow-ab.mjs";
import { readFlowLogs } from "./stats/flow-types.mjs";
import { readEscapeRecords } from "./stats/escapes.mjs";
import { homedir, hostname, cpus } from "node:os";
import { localLaneCap, ADMISSION_DEFAULTS } from "./lean/admission.mjs";
import { memAvailableMb } from "./lean/heavy.mjs";
import { liveOverload, formatOverload, formatHostLoad } from "./lean/hostload.mjs";
import { join, dirname, resolve as resolvePath } from "node:path";
import { holdResumePlan, holdTtlRefusal, runIssue, DEFAULT_MAX_ATTEMPTS, sanitizeLeaseHost, ENGINE_VERSION } from "./engine.mjs";
import { sandboxBudgetKey } from "./lean/liveness.mjs";
import { makeProjector } from "./engine/projector.mjs";
import { decomposedSubissues, isDecomposedRecord, isTrustedActor, parseDependsOn, isTrackerLabels } from "./engine/phases.mjs";
import { readLog, readLogFile, deriveState, runLogPath, migrateRunLogs, attachRunLog } from "./engine/runlog.mjs";
import { assertOpenCodeNativeRuntime } from "./runner.mjs";
import { parseForgeYaml } from "./forge-utils.mjs";
import { affectedCommands } from "./lean/affected-tests.mjs";
import { parseRecurrenceConfig } from "./lean/recurrence.mjs"; // #5751
import { makeEmitTelemetry } from "./engine/telemetry-seam.mjs";
import { makeEventEmitter, probeSweepEvents, experimentEvent } from "./engine/events.mjs";
import { readExperiment } from "./experiment.mjs";
import { readBranches, resolveLane, isDefaultLane, makeLaneCache } from "./lean/lane.mjs";
import { parseVerify } from "./lean/verify.mjs";
import { e2eSpecs, fakedPaths } from "./lean/e2e.mjs";
import { coerceVerify as coerceCiVerify, budgetReportLine, recordHostCheck } from "./lean/ci-budget.mjs";
import { normalizeKindModes } from "./lean/conformance.mjs";
import { parseEnforceDomains } from "./lean/review-trigger.mjs";
import { viewIssue } from "./lean/gh-assoc.mjs";
import { otherLaneOwner, clearLease } from "./lean/lanelock.mjs";
import { makeClaimCheck, openClaimingPr, recordOverride } from "./lean/claimed.mjs"; // #6742
import { parseExecution, placementNeeds, hostFallbackAllowed, detectNeeds } from "./lean/execution.mjs";
import { openRotator, rotatorKind } from "./lean/rotator.mjs";
import { relayPrefetchCommands } from "./lean/relay.mjs";
import { parseCeilingBySize } from "./lean/ceiling.mjs";
import { parseTurnBudgets, formatTurnSummary, TURN_BUDGET_DEFAULTS } from "./lean/budget.mjs";
import { writeAtomic as writeResultAtomic } from "./lean/batch.mjs";
import { parseLightConfig, LIGHT_DEFAULTS } from "./lean/light.mjs";
import { parseLaneMode } from "./lean/thin.mjs";
import { parseCiBudget } from "./lean/ci-gate.mjs";
import { parseCiPrecheckConfig } from "./lean/ci-precheck.mjs";
import { OUTCOME_CODES } from "./engine/outcome-codes.mjs";
import { USER_ERRORS } from "./help-text.mjs";
import * as batchHealth from "./lean/batch-health.mjs";
import { makeAttemptsSeam, issueCapsOf, DEFAULT_MAX_USD, DEFAULT_MAX_REVIEWS } from "./lean/attempts.mjs";
import { cmpVersion } from "./pool/version.mjs";
import { defaultMinLaneEngine, allStaleLine } from "./lean/engine-skew.mjs";
import * as _autoChildren from "./lean/autochildren.mjs";
import { ensureFiledIssueDetailed, updateWaiters, withIssueLock, withWaiters } from "./lean/filed-issue.mjs";
import { ENV_ISSUE_LABEL, DEFAULT_ENGINE_FILED_CAP } from "./lean/engine-filed.mjs";
import { HOLD_LABEL } from "./lean/hold.mjs";

/**
 * Workflow labels that mark an issue as "in the pipeline" (not yet terminal).
 * Shared by resume-stalled's candidate enumeration and countEngineActivity()
 * (the re-entry dashboard's in-flight/stalled counter, #1945) so both surfaces
 * agree on what "in-flight" means — a single source of truth rather than two
 * lists that can silently drift apart.
 */
export const ACTIVE_WORKFLOW_LABELS = [
  "workflow:investigating",
  "workflow:ready-to-build",
  "workflow:building",
  "workflow:in-review",
  "workflow:remediating",
];

const pexec = promisify(execFile);

/**
 * Real gh/git accessors.
 *
 * `timeout: 10000` matches the convention already used for the sibling
 * `gh pr list` call in the interactive dashboard (bin/forgedock.mjs's
 * gatherDashboardData()). Every io.gh()/io.git() call site issues a single,
 * normally-fast metadata command (gh issue view, gh api .../comments,
 * gh pr list/view, git rev-list --count) — none are legitimately
 * long-running — so one shared timeout is appropriate across all callers
 * (the interactive status dashboard, run-issue, and resume-stalled). A
 * hung/black-holed gh process (flaky network, corporate proxy, stuck auth
 * prompt) would otherwise hang commands like `npx forgedock status`
 * indefinitely (#1962). Callers already wrap every io.gh()/io.git() call in
 * try/catch and degrade to null/"unknown" on any rejection, so a timeout
 * fails closed gracefully with no additional error handling required.
 */
export function makeIo() {
  const run = (bin) => async (args) => {
    const { stdout } = await pexec(bin, args, { maxBuffer: 100 * 1024 * 1024, timeout: 10000 });
    return stdout;
  };
  // CI wait seam (scripts/wait-ci-green.sh, argv only, no shell). Resolves { rc, text } for any exit code.
  // `ignore` (forge#4270): check names dropped before deciding (`--ignore-check`); omitted, the argv is unchanged.
  const waitCiGreen = async (pr, repo, timeoutSec, { ignore = [] } = {}) => {
    const script = fileURLToPath(new URL("../scripts/wait-ci-green.sh", import.meta.url));
    try {
      // The engine owns the backoff and the budget: each call is ONE read (no in-script polling, no settle hold;
      // the re-dispatched phase re-runs the full gate before any merge).
      const { stdout } = await pexec("bash", [script, String(pr), "-R", String(repo), "--timeout", String(timeoutSec), ...ignore.flatMap((n) => ["--ignore-check", String(n)])],
        { maxBuffer: 10 * 1024 * 1024, timeout: (timeoutSec + 120) * 1000, env: { ...process.env, FORGE_CI_SETTLE: "0" } });
      return { rc: 0, text: stdout };
    } catch (e) { return { rc: Number.isInteger(e?.code) ? e.code : 2, text: String(e?.stdout ?? "") }; }
  };
  // REST budget seam (`gh api rate_limit`, argv only; the call itself is not rate-limited). Resolves { remaining, limit, reset } or null.
  const rateLimit = async () => {
    try {
      const { stdout } = await pexec("gh", ["api", "rate_limit", "--jq", ".resources.core"], { maxBuffer: 1024 * 1024, timeout: 10000 });
      const j = JSON.parse(stdout);
      return { remaining: j.remaining, limit: j.limit, reset: j.reset };
    } catch { return null; }
  };
  return { gh: run("gh"), git: run("git"), waitCiGreen, rateLimit };
}

/** forge.yaml `engine.ci_pending_max_minutes` from the cwd checkout; undefined when absent or invalid. */
/**
 * #5839: the merge-train A/B reader. Per batch: merged issues per wall-clock hour, slot-hours per merge (summed lane minutes / merged)
 * and post-merge fix sessions (rows that are fix lanes for a merged PR). Compare a batch with orchestration.merge_train on against off at equal parallelism.
 */
export function mergeThroughput(rows, wallMs) {
  const list = Array.isArray(rows) ? rows : [];
  const merged = list.filter((r) => r?.outcome === "merged").length;
  const slotHours = list.reduce((n, r) => n + (Number(r?.minutes) || 0), 0) / 60;
  const fixes = list.filter((r) => r?.postMergeFix === true || /post-merge fix|broke the merged tree/i.test(String(r?.detail ?? ""))).length;
  const hours = Number(wallMs) > 0 ? wallMs / 3600000 : null;
  return { merged, perHour: hours && merged ? Math.round((merged / hours) * 100) / 100 : null, slotHoursPerMerge: merged ? Math.round((slotHours / merged) * 100) / 100 : null, postMergeFixSessions: fixes };
}
export function formatMergeThroughput(rows, wallMs) {
  const t = mergeThroughput(rows, wallMs);
  if (!t.merged) return null;
  return `throughput: merged ${t.merged}, ${t.perHour ?? "n/a"}/hour, slot-hours per merge ${t.slotHoursPerMerge ?? "n/a"}, post-merge fix sessions ${t.postMergeFixSessions}`;
}

export function readCiPendingMaxMinutes(cwd = process.cwd()) {
  try {
    const n = Number(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.engine?.ci_pending_max_minutes);
    return Number.isInteger(n) && n > 0 ? n : undefined;
  } catch { return undefined; }
}

/** forge.yaml `engine.path` (core|full|lean|auto) from the cwd checkout; undefined when absent or invalid. */
export function readEnginePath(cwd = process.cwd()) {
  try {
    const v = String(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.engine?.path ?? "").trim();
    return ENGINE_PATHS.includes(v) ? v : undefined;
  } catch { return undefined; }
}
/** forge.yaml `engine.conformance` (shadow|enforce) for the core work-on gate; undefined when absent or invalid (the core defaults to shadow). */
export function readConformanceMode(cwd = process.cwd()) {
  try {
    const v = String(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.engine?.conformance ?? "").trim();
    return ["shadow", "enforce"].includes(v) ? v : undefined;
  } catch { return undefined; }
}
/** forge.yaml `engine.conformance_kinds`: `"code=mode, code=mode"` (flat: the reader has no third level), mode enforce|shadow; invalid entries are dropped, undefined when none is left. */
export function readConformanceKinds(cwd = process.cwd()) {
  try {
    const k = normalizeKindModes(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.engine?.conformance_kinds);
    return Object.keys(k).length ? k : undefined;
  } catch { return undefined; }
}
/** forge.yaml `flow.mode` (#6722): undefined (off) unless shadow|ab|on. */
export function readFlowMode(cwd = process.cwd()) {
  try { const m = String(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.flow?.mode ?? "").trim(); return ["shadow", "ab", "on"].includes(m) ? m : undefined; } catch { return undefined; }
}
/** #6724: {flowKilled: [types]} from the prior run logs in ab mode (the kill switch); {} in every other mode, reading nothing. */
export function readFlowKilled(cwd = process.cwd(), repo = null, dir = process.env.FORGE_RUNS_DIR || join(homedir(), ".forge", "runs")) {
  if (readFlowMode(cwd) !== "ab") return {};
  try {
    const escapes = repo ? escapesFromCache(readEscapeRecords({ repo })) : null; // the escape-linker cache, when it has this repo
    const flowKilled = killSwitch(flowLanes(readFlowLogs(dir), escapes));
    return flowKilled.length ? { flowKilled } : {};
  } catch { return {}; } // fail open: no history, no revert
}
/** forge.yaml `engine.conformance_mutation` (off|report, #4913): rerun each evidence test with the change reverted; undefined (off) when absent or invalid. */
export function readConformanceMutation(cwd = process.cwd()) {
  try { return String(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.engine?.conformance_mutation ?? "").trim() === "report" ? "report" : undefined; } catch { return undefined; }
}
/** forge.yaml `engine.review_incomplete` (needs-human|degraded, #4160); undefined when absent or invalid (the core defaults to needs-human). */
export function readReviewIncomplete(cwd = process.cwd()) {
  try {
    const v = String(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.engine?.review_incomplete ?? "").trim();
    return ["needs-human", "degraded"].includes(v) ? v : undefined;
  } catch { return undefined; }
}
/** forge.yaml `engine.review_shard_files` / `engine.review_min_coverage` (#6516): diff size (files) from which review runs in shards, and the lowest share of changed files an adopted PR's review must reach; {} when absent or invalid. */
export function readReviewCoverage(cwd = process.cwd()) {
  try {
    const e = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.engine ?? {};
    const files = Number(e.review_shard_files), min = Number(e.review_min_coverage);
    return { ...(Number.isInteger(files) && files >= 1 ? { reviewShardFiles: files } : {}), ...(min > 0 && min <= 1 ? { reviewMinCoverage: min } : {}) };
  } catch { return {}; }
}
/** forge.yaml `engine.lane_instructions` (#4395): repo-relative lane instruction file; undefined when absent, empty or unreadable. */
export function readLaneInstructions(cwd = process.cwd()) {
  try {
    const v = String(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.engine?.lane_instructions ?? "").trim();
    return v || undefined;
  } catch { return undefined; }
}
const warnedContextPack = new Set();
const stderrWarn = (m) => { if (!warnedContextPack.has(m)) { warnedContextPack.add(m); process.stderr.write(`${m}\n`); } };
/** Run each emitter in order; one failing never blocks the next (#4630). */
function composeEmit(...fns) { return async (rec) => { for (const f of fns) { try { await f(rec); } catch { /* telemetry and events never fail a run */ } } }; }
/**
 * forge.yaml `events:` (#4630): `webhook_url`, `webhook_secret_env` (the NAME of the env var holding the HMAC secret; the secret itself is
 * never read from forge.yaml) and `dir` (local JSONL directory). Returns {webhookUrl, secretEnv, dir}; {} when none is set.
 */
export function readEvents(cwd = process.cwd()) {
  try {
    const e = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.events ?? {};
    const v = (k) => String(e[k] ?? "").trim();
    return { ...(v("webhook_url") ? { webhookUrl: v("webhook_url") } : {}), ...(/^[A-Za-z_][A-Za-z0-9_]*$/.test(v("webhook_secret_env")) ? { secretEnv: v("webhook_secret_env") } : {}), ...(v("dir") ? { dir: v("dir") } : {}) };
  } catch { return {}; }
}
/** The probe sweep's `onResult`: one probe.passed / probe.failed event per recorded pass or fail row. Never throws. */
function probeEventSink(repo) {
  const events = makeEventEmitter({ repo, config: readEvents() });
  return async (row) => { for (const p of probeSweepEvents(row)) await events.emitEvent(p.type, p.data, p.ctx); };
}
/** `forgedock stats --experiment <id> --emit-event` (#4632): one experiment.verdict event for a met or missed report; inconclusive emits nothing. Never throws. */
export async function experimentEventSink(repo, report) {
  try {
    const p = experimentEvent(report);
    if (p && p.data.verdict !== "inconclusive") await makeEventEmitter({ repo, config: readEvents() }).emitEvent(p.type, p.data, p.ctx);
  } catch { /* events never fail stats */ }
}
/**
 * forge.yaml context pack (#4275), flat keys under `engine` (the parser flattens one level): `context_pack`
 * (shadow|on|off|ab, #4444), `context_pack_sources` (comma list of graph,attempts,ledger,facts), `context_pack_bytes`,
 * `context_pack_days`. undefined when none is set (the core defaults to shadow). An invalid mode warns through `warn`
 * (stderr, once per message per process) and is dropped; the other keys are kept (#4298).
 */
export function readContextPack(cwd = process.cwd(), warn = stderrWarn) {
  try {
    const e = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.engine ?? {};
    let mode = String(e.context_pack ?? "").trim().toLowerCase();
    if (mode && !["shadow", "on", "off", "ab"].includes(mode)) {
      warn(`forge.yaml engine.context_pack: invalid mode "${mode}" (expected shadow|on|off|ab); using the default, other context_pack_* keys kept`);
      mode = "";
    }
    const out = { ...(mode ? { mode } : {}), ...(e.context_pack_sources != null ? { sources: String(e.context_pack_sources) } : {}),
      ...(e.context_pack_bytes != null ? { bytes: Number(e.context_pack_bytes) } : {}), ...(e.context_pack_days != null ? { days: Number(e.context_pack_days) } : {}),
      ...(e.context_pack_pitfall_lanes != null ? { pitfallLanes: Number(e.context_pack_pitfall_lanes) } : {}) }; // #4375
    return Object.keys(out).length ? out : undefined;
  } catch { return undefined; }
}
/** forge.yaml `engine.sibling_dedupe` (#6337): off|shadow|enforce; undefined when unset or invalid (the core defaults to shadow). */
export function readSiblingDedupe(cwd = process.cwd()) {
  try {
    const v = String(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.engine?.sibling_dedupe ?? "").trim().toLowerCase();
    return ["off", "shadow", "enforce"].includes(v) ? v : undefined;
  } catch { return undefined; }
}
/**
 * forge.yaml `review.trigger` (shadow|enforce|off) and `review.risk_paths` (#4273): a comma-separated scalar or a block
 * list (`  risk_paths:` then `    - glob`); `review.enforce_domains` (#5099) the same way. Returns {mode, riskPaths, enforceDomains?}; undefined when none is set (the core defaults to
 * shadow with the built-in risk patterns). An invalid mode reads as unset.
 */
export function readReviewTrigger(cwd = process.cwd()) {
  let raw;
  try { raw = readFileSync(join(cwd, "forge.yaml"), "utf8"); } catch { return undefined; }
  let sec = {};
  try { sec = parseForgeYaml(raw)?.review ?? {}; } catch { /* unreadable: no trigger config */ }
  const m = String(sec?.trigger ?? "").trim();
  const mode = ["shadow", "enforce", "off"].includes(m) ? m : undefined;
  const scalar = (v) => (typeof v === "string" ? v.split(",").map((x) => x.trim()).filter(Boolean) : []);
  const lists = { risk_paths: scalar(sec?.risk_paths), enforce_domains: scalar(sec?.enforce_domains) }; // #5099: enforce_domains
  const keyOf = (line) => /^\s+(risk_paths|enforce_domains):\s*(#.*)?$/.exec(line)?.[1] ?? null;
  let inReview = false, listIndent = null, listKey = null;
  for (const line of raw.split(/\r?\n/)) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    if (/^\S/.test(line)) { inReview = /^review:\s*(#.*)?$/.test(line); listIndent = null; continue; }
    if (!inReview) continue;
    const indent = line.length - line.trimStart().length;
    if (listIndent === null) { listKey = keyOf(line); if (listKey) listIndent = indent; continue; }
    if (indent <= listIndent) { listKey = keyOf(line); listIndent = listKey ? indent : null; continue; }
    const li = /^\s+-\s+["']?([^"'#]+?)["']?\s*(#.*)?$/.exec(line);
    if (li) lists[listKey].push(li[1].trim());
  }
  const riskPaths = lists.risk_paths;
  const enforceDomains = parseEnforceDomains(lists.enforce_domains);
  if (!mode && !riskPaths.length && !enforceDomains.length) return undefined;
  return { mode: mode ?? "shadow", riskPaths, ...(enforceDomains.length ? { enforceDomains } : {}) };
}
/**
 * forge.yaml `review.verifier` (off|shadow|enforce) and `review.verifier_model`, else `engine.lean_verifier_model` (#4397).
 * Returns {mode, model}; undefined when neither is set or valid (the core defaults to off).
 */
export function readVerifier(cwd = process.cwd()) {
  let sec = {};
  try { sec = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.review ?? {}; } catch { /* absent or unreadable */ }
  const m = String(sec?.verifier ?? "").trim();
  const mode = ["off", "shadow", "enforce"].includes(m) ? m : undefined;
  const v = String(sec?.verifier_model ?? "").trim();
  const model = /^[A-Za-z0-9._:[\]-]+$/.test(v) ? v : readLeanSetting("verifier_model", cwd);
  return mode || model ? { mode: mode ?? "off", ...(model ? { model } : {}) } : undefined;
}
/** forge.yaml `lean.repro_test` (off|prefer, #4271); undefined when absent or invalid (the core defaults to prefer). */
export function readReproTest(cwd = process.cwd()) {
  try {
    const v = String(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.lean?.repro_test ?? "").trim();
    return ["off", "prefer"].includes(v) ? v : undefined;
  } catch { return undefined; }
}
/** forge.yaml `lean.repro_quality` (off|shadow|enforce, #5446); undefined when absent or invalid (the core defaults to shadow). */
export function readReproQuality(cwd = process.cwd()) {
  try {
    const v = String(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.lean?.repro_quality ?? "").trim();
    return ["off", "shadow", "enforce"].includes(v) ? v : undefined;
  } catch { return undefined; }
}
/** forge.yaml `decomposition.close_parent` (#3736, #4337): true closes a decomposed parent at decomposition; anything else keeps it open. */
export function readCloseParent(cwd = process.cwd()) {
  try { return String(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.decomposition?.close_parent ?? "").trim() === "true"; } catch { return false; }
}
/** forge.yaml `decomposition.max_requirements` (#6563): the frozen-contract requirement count at which an up-front split is considered; undefined when absent or invalid (the core defaults to 9). */
export function readMaxRequirements(cwd = process.cwd()) {
  try {
    const n = Number(String(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.decomposition?.max_requirements ?? "").trim());
    return Number.isInteger(n) && n >= 1 ? n : undefined;
  } catch { return undefined; }
}
/** forge.yaml `lean.fix_model` (#4363, else `engine.lean_fix_model`): the model of fresh fix-round sessions; undefined when absent or invalid. */
export function readFixModel(cwd = process.cwd()) {
  try {
    const v = String(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.lean?.fix_model ?? "").trim();
    if (/^[A-Za-z0-9._:[\]-]+$/.test(v)) return v;
  } catch { /* fall through to engine.lean_fix_model */ }
  return readLeanSetting("fix_model", cwd);
}
/**
 * forge.yaml `lean.api_roles` (list, #5821: roles run as direct Messages API calls) and `lean.api_fallback` (cli|fail, default cli);
 * `{}` when no valid role is listed, so the default leaves every role on the CLI.
 */
export function readApiRoles(cwd = process.cwd()) {
  try {
    const lean = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.lean ?? {};
    const raw = Array.isArray(lean.api_roles) ? lean.api_roles : String(lean.api_roles ?? "").replace(/[[\]]/g, "").split(",");
    const roles = raw.map((r) => String(r).trim()).filter((r) => ["reviewer", "verifier", "grouper", "contract_correction", "enumerating_fix", "duplicate_fix"].includes(r));
    if (!roles.length) return {};
    return { apiRoles: roles, apiFallback: String(lean.api_fallback ?? "").trim() === "fail" ? "fail" : "cli" };
  } catch { return {}; }
}
/**
 * forge.yaml `lean.builder_routing` (on|off, #4394) and `lean.builder_mid_model` (else `engine.lean_builder_mid_model`):
 * {mode?, midModel?}; undefined when neither is set or valid (the core defaults to on with claude-sonnet-5-5).
 */
export function readBuilderRouting(cwd = process.cwd()) {
  let sec = {};
  try { sec = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.lean ?? {}; } catch { /* absent or unreadable */ }
  const m = String(sec?.builder_routing ?? "").trim().toLowerCase();
  const mode = ["on", "off"].includes(m) ? m : undefined;
  const v = String(sec?.builder_mid_model ?? "").trim();
  const midModel = /^[A-Za-z0-9._:[\]-]+$/.test(v) ? v : readLeanSetting("builder_mid_model", cwd);
  return mode || midModel ? { ...(mode ? { mode } : {}), ...(midModel ? { midModel } : {}) } : undefined;
}
/**
 * forge.yaml `lean.base_merge_*` (#4588): deterministic base-merge resolution of sibling-lane conflicts. Comma lists of globs
 * `union_globs` (append-only), `json_globs` (JSON maps, key union), `generated_globs` + `generated_command` (base side taken,
 * then regenerated) (flat keys only). undefined when nothing is configured.
 */
export function readBaseMerge(cwd = process.cwd()) {
  let l = {};
  try { l = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.lean ?? {}; } catch { return undefined; }
  const list = (v) => String(v ?? "").replace(/^\[|\]$/g, "").split(",").map((x) => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
  const cfg = { unionGlobs: list(l.base_merge_union_globs), jsonGlobs: list(l.base_merge_json_globs), generatedGlobs: list(l.base_merge_generated_globs), generatedCommand: String(l.base_merge_generated_command ?? "").trim() };
  return cfg.unionGlobs.length || cfg.jsonGlobs.length || cfg.generatedGlobs.length ? cfg : undefined;
}

/**
 * forge.yaml `lean.sequence.regenerate` (#4386): the command that regenerates a schema-changing migration's snapshot
 * after a deterministic renumber. The one-level parser flattens the nested block to `lean.regenerate`; flat
 * `lean.sequence_regenerate` also works and wins. undefined when absent or unreadable.
 */
export function readSequenceRegenerate(cwd = process.cwd()) {
  try { const l = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.lean ?? {}; return String(l.sequence_regenerate ?? l.regenerate ?? "").trim() || undefined; } catch { return undefined; }
}
/**
 * forge.yaml `lean.sequence.versioned` (#5235): versioned-dir sequence classes, `<dir>/v{N} -> companion[, companion]; ...`
 * (`path` or `path=template` companions). The one-level parser flattens the block to `lean.versioned`; flat
 * `lean.sequence_versioned` also works and wins. undefined when absent or unreadable.
 */
export function readSequenceVersioned(cwd = process.cwd()) {
  try { const l = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.lean ?? {}; return String(l.sequence_versioned ?? l.versioned ?? "").trim() || undefined; } catch { return undefined; }
}
/** #5340: forge.yaml `engine.shared_surfaces` (comma scalar or block list of globs, `glob => command` = generated registry), or undefined. */
export function readSharedSurfaces(cwd = process.cwd()) {
  try { const v = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.engine?.shared_surfaces; const out = Array.isArray(v) ? v.map(String) : typeof v === "string" && v.trim() ? [v.trim()] : []; return out.length ? out : undefined; } catch { return undefined; }
}
/** #4664: forge.yaml `followups.default_milestone` (milestone title for deferred follow-ups whose parent's milestone has shipped), or undefined. */
export function readFollowupsDefaultMilestone(cwd = process.cwd()) {
  try { return String(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.followups?.default_milestone ?? "").trim() || undefined; } catch { return undefined; }
}
/** #5078: forge.yaml `followups.rollup_issue_label` (a repo's own open issue with this label is the post-deploy rollup), or undefined. */
export function readFollowupsRollupLabel(cwd = process.cwd()) {
  try { return String(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.followups?.rollup_issue_label ?? "").trim() || undefined; } catch { return undefined; }
}
/** #6339: forge.yaml `orchestrate.owner_tracker` / `orchestrate.postdeploy_rollup` (`41812` or `#41812`): repo-level destinations of deferred follow-ups; each a positive issue number or absent. */
export function readOrchestrateTargets(cwd = process.cwd()) {
  let o = {};
  try { o = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.orchestrate ?? {}; } catch { o = {}; }
  const num = (v) => { const n = Number(String(v ?? "").trim().replace(/^#/, "")); return Number.isInteger(n) && n > 0 ? n : undefined; };
  return { ...(num(o.owner_tracker) ? { ownerTracker: num(o.owner_tracker) } : {}), ...(num(o.postdeploy_rollup) ? { postdeployRollup: num(o.postdeploy_rollup) } : {}),
    ...(() => { const l = o.ledgers && typeof o.ledgers === "object" ? o.ledgers : {}; const g = { ...(num(l.host) ? { host: num(l.host) } : {}), ...(num(l.owner) ? { owner: num(l.owner) } : {}), ...(num(l["post-deploy"]) ? { postDeploy: num(l["post-deploy"]) } : {}) }; return Object.keys(g).length ? { ledgers: g } : {}; })() };
}
/** #5692: forge.yaml `ci.fail_fast` (`deterministic` cancels a CI run on a downstream-class failure; anything else is off), or undefined. */
export function readCiFailFast(cwd = process.cwd()) {
  try { const v = String(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.ci?.fail_fast ?? "").trim(); return v === "deterministic" ? v : undefined; } catch { return undefined; }
}
/** #4389: forge.yaml `post_deploy.precondition_cmd` (exit 0 = ready, 1 = parked, other = ignored), or null. */
export function readPreconditionCmd(cwd = process.cwd()) {
  try {
    const v = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.post_deploy?.precondition_cmd;
    return typeof v === "string" && v.trim() ? v.trim() : null;
  } catch { return null; }
}
/** #6285: forge.yaml `design:` for the admission-time design gate, or null. */
export function readDesignConfig(cwd = process.cwd()) {
  try { return parseDesignConfig(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.design); } catch { return null; }
}
/** #6368: the repo's North Star ({cfg, text, path}) for the alignment gate, or null (none, or `northstar.gate: off`). forge.yaml `northstar:` {gate, path}. */
export function readNorthstarConfig(cwd = process.cwd()) {
  let raw = null;
  try { raw = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.northstar ?? null; } catch { /* no forge.yaml: defaults */ }
  return readNorthstar(cwd, raw);
}
/** #4425: forge.yaml `post_deploy.min_age` ("24h", "7d"; opt-in soak window for parked post-deploy follow-ups) in ms, or null. */
export async function readPostDeployMinAge(cwd = process.cwd()) {
  try {
    const { parseMinAge } = await import("./lean/prefilter.mjs");
    return parseMinAge(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.post_deploy?.min_age);
  } catch { return null; }
}
/** forge.yaml `milestones.close_on` (#4657): `staging` or `default` (the default). */
export function readMilestoneCloseOn(cwd = process.cwd()) {
  try { return String(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.milestones?.close_on ?? "").trim().toLowerCase() === "staging" ? "staging" : "default"; } catch { return "default"; }
}
/** forge.yaml `agents.subagent_model` (#4843): the default model of subagents in sessions ForgeDock launches; null when unset or invalid. */
export function readSubagentModel(cwd = process.cwd()) {
  try {
    const v = String(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.agents?.subagent_model ?? "").trim();
    return /^[A-Za-z0-9._:[\]-]+$/.test(v) ? v : null;
  } catch { return null; }
}
/** forge.yaml `lean.explore` (on|off) and `lean.explore_model` (#4391): the builder's explorer subagent; undefined when neither is set or valid. */
export function readExplore(cwd = process.cwd()) {
  try {
    const l = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.lean ?? {};
    const mode = String(l.explore ?? "").trim().toLowerCase(), model = String(l.explore_model ?? "").trim();
    const out = { ...(["on", "off"].includes(mode) ? { mode } : {}), ...(/^[A-Za-z0-9._:[\]-]+$/.test(model) ? { model } : {}) };
    return Object.keys(out).length ? out : undefined;
  } catch { return undefined; }
}
/** forge.yaml `lean.light` (#4448): {mode: off|shadow|on, maxLines, maxFiles} for bin/lean/light.mjs; the defaults when absent or unreadable. */
export function readLight(cwd = process.cwd()) {
  try { return parseLightConfig(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.lean ?? {}); } catch { return { ...LIGHT_DEFAULTS }; }
}
/** forge.yaml `lean.lane_mode` (current|thin, #6767): "current" when absent or invalid. */
export function readLaneMode(cwd = process.cwd()) {
  try { return parseLaneMode(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.lean?.lane_mode); } catch { return "current"; }
}
/** forge.yaml `lean.thin_tester_model` and `lean.thin_probe_timeout_s` (#6767) as {thin: {...raw}}; {} when neither is set (parseThinConfig applies the defaults). */
export function readThinOptions(cwd = process.cwd()) {
  try {
    const l = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.lean ?? {};
    const thin = { ...(l.thin_tester_model ? { thin_tester_model: l.thin_tester_model } : {}), ...(l.thin_probe_timeout_s ? { thin_probe_timeout_s: l.thin_probe_timeout_s } : {}) };
    return Object.keys(thin).length ? { thin } : {};
  } catch { return {}; }
}
function readLeanSetting(key, cwd = process.cwd()) {
  try {
    const v = String(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.engine?.[`lean_${key}`] ?? "").trim();
    return /^[A-Za-z0-9._:[\]-]+$/.test(v) ? v : undefined;
  } catch { return undefined; }
}
// core is the default; lean and auto are aliases of core. full is the legacy multi-phase pipeline.
/**
 * forge.yaml `engine.admission` (#4105). The parser flattens one nested level into `engine`, so the keys are read as
 * `engine.enabled|min_free_mem_mb|min_free_tmp_mb|max_load_per_core`, or flat `admission_*` equivalents.
 */
/** #4777: `sched.cap` as a function: min(global_parallel, the host-derived local lane cap), re-probed at every admission attempt. */
export function liveLaneCap(globalParallel, { cfg = readAdmission(), host = { cores: () => cpus().length, memAvailableMb } } = {}) {
  return () => {
    let derived = null;
    try { derived = localLaneCap({ cfg, cores: host.cores(), memAvailableMb: host.memAvailableMb(), rampingMb: (() => { try { return host.rampingMb?.(cfg?.ramp_s ?? ADMISSION_DEFAULTS.ramp_s) ?? 0; } catch { return 0; } })() }); } catch { derived = null; }
    return derived === null ? globalParallel : globalParallel === null ? derived : Math.min(globalParallel, derived);
  };
}
export function readAdmission(cwd = process.cwd()) {
  try {
    const e = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.engine ?? {};
    const num = (v) => { const n = Number(v); return v !== undefined && v !== "" && Number.isFinite(n) && n >= 0 ? n : undefined; };
    const pos = (v) => { const n = num(v); return n > 0 ? n : undefined; };
    const en = String(e.admission_enabled ?? e.enabled ?? "").trim().toLowerCase();
    return { ...(en === "false" ? { enabled: false } : {}),
      min_free_mem_mb: num(e.min_free_mem_mb ?? e.admission_min_free_mem_mb), min_free_tmp_mb: num(e.min_free_tmp_mb ?? e.admission_min_free_tmp_mb),
      max_load_per_core: num(e.max_load_per_core ?? e.admission_max_load_per_core),
      lane_cpu_reservation: pos(e.lane_cpu_reservation ?? e.admission_lane_cpu_reservation), lane_mem_mb: pos(e.lane_mem_mb ?? e.admission_lane_mem_mb),
      ramp_s: pos(e.ramp_s ?? e.admission_ramp_s), max_new_per_ramp: num(e.max_new_per_ramp ?? e.admission_max_new_per_ramp), // #5845: 0 = no rate limit
      overload_load_per_core: num(e.overload_load_per_core ?? e.admission_overload_load_per_core) }; // #5174: hostload.mjs overload hold

  } catch { return {}; }
}
/**
 * forge.yaml heavy-step semaphore (#4169), read next to `engine.admission`: `engine.heavy_enabled|heavy_max|
 * heavy_step_mem_mb|heavy_reserve_mb` (or flat `admission_heavy_*`). Unset keys keep the heavy.mjs defaults.
 */
export function readHeavy(cwd = process.cwd()) {
  try {
    const e = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.engine ?? {};
    const num = (v) => { const n = Number(v); return v !== undefined && v !== "" && Number.isFinite(n) && n > 0 ? n : undefined; };
    const pick = (k) => e[`heavy_${k}`] ?? e[`admission_heavy_${k}`];
    const en = String(pick("enabled") ?? "").trim().toLowerCase();
    const out = { ...(en === "false" ? { enabled: false } : {}), max: num(pick("max")), step_mem_mb: num(pick("step_mem_mb")), reserve_mb: num(pick("reserve_mb")) };
    return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
  } catch { return {}; }
}
/**
 * forge.yaml lane caps and CLI timeouts for the core path (#4115, #4112). The parser flattens one nested level, so
 * `pipeline:`/`engine:` then `lane_limits:` with `memory_max`/`cpu_quota` arrives as `memory_max`/`cpu_quota` (or flat
 * `lane_limits_memory_max`/`lane_limits_cpu_quota`), plus `tasks_max` (#4690, default 1024). `engine.cli_idle_minutes` (default 15) and `engine.cli_max_minutes` (default 180).
 * `engine.cli_busy_minutes` (default 45, #4405): extra silence allowed while the builder has a live heavy step or heavy-queue entry.
 * #4390: `engine.context_ceiling_tokens` (unset: model-aware, see below; 0 = off).
 * #5829: unset context_ceiling_tokens = `engine.context_window_share` (default 0.75) of the routed model's window; `engine.context_restart_cost_usd` is the cost gate's restart estimate.
 * #5346: `engine.context_ceiling_by_size` ("S=..,M=..,L=.."; a size without an entry uses context_ceiling_tokens).
 * #5812: `engine.route_handoff_tokens` (default 40000 in runCore; 0 = always resume): a planning session above it is not resumed by the build, which starts from a digest.
 * #6207: `engine.split_plan` (default false: one builder session, plan folded in; true = the old plan then build sessions); `engine.builder_model_tier` (auto|mid|top, default auto = size/risk routing).
 * #4392: `engine.turn_budget_s|m|l` (implement turn budget per lane size; defaults 25/60/100, always returned; 0 = off).
 */
export function readCoreLimits(cwd = process.cwd()) {
  try {
    const y = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8")) ?? {};
    const pick = (k) => { for (const sec of [y.pipeline, y.engine]) { const v = sec?.[k] ?? sec?.[`lane_limits_${k}`]; if (v !== undefined && v !== "") return String(v).trim(); } return undefined; };
    const mem = pick("memory_max"), cpu = pick("cpu_quota"), tasks = pick("tasks_max");
    const posNum = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : undefined; };
    return {
      // #4690: lanes get TasksMax by default; MemoryMax is opt-in (a default K-derived cap killed healthy lanes, #4740); `off`/0 disables one limit
      laneLimits: { ...(mem ? { memory_max: mem } : {}), ...(cpu ? { cpu_quota: cpu } : {}), ...(tasks ? { tasks_max: tasks } : {}) },
      ...(posNum(y.engine?.cli_idle_minutes) ? { cliIdleMinutes: posNum(y.engine.cli_idle_minutes) } : {}),
      ...(posNum(y.engine?.cli_max_minutes) ? { cliMaxMinutes: posNum(y.engine.cli_max_minutes) } : {}),
      ...(posNum(y.engine?.cli_busy_minutes) ? { cliBusyMinutes: posNum(y.engine.cli_busy_minutes) } : {}),
      ...(/^\d+$/.test(String(y.engine?.context_ceiling_tokens ?? "").trim()) ? { contextCeilingTokens: Number(y.engine.context_ceiling_tokens) } : {}),
      ...(Number(y.engine?.context_window_share) > 0 && Number(y.engine.context_window_share) <= 1 ? { contextWindowShare: Number(y.engine.context_window_share) } : {}), // #5829: default ceiling = this share of the routed model's window
      ...(String(y.engine?.context_restart_cost_usd ?? "").trim() !== "" && Number(y.engine.context_restart_cost_usd) >= 0 ? { contextRestartCostUsd: Number(y.engine.context_restart_cost_usd) } : {}),
      ...(parseCeilingBySize(y.engine) ? { contextCeilingBySize: parseCeilingBySize(y.engine) } : {}), // #5346
      ...(/^\d+$/.test(String(y.engine?.route_handoff_tokens ?? "").trim()) ? { routeHandoffTokens: Number(y.engine.route_handoff_tokens) } : {}), // #5812
      ...(String(y.engine?.split_plan ?? "").trim().toLowerCase() === "true" ? { splitPlan: true } : {}), // #6207: the old two-session plan/build path
      ...(["auto", "mid", "top"].includes(String(y.engine?.builder_model_tier ?? "").trim().toLowerCase()) ? { builderModelTier: String(y.engine.builder_model_tier).trim().toLowerCase() } : {}), // #6207
      // `engine.builder_routing.large_ab` (the flat parser reads the nested key as `large_ab`; `builder_routing_large_ab` also works): share of large non-risk lanes routed to mid (A/B)
      ...(() => { const raw = y.engine?.large_ab ?? y.engine?.builder_routing_large_ab; if (String(raw ?? "").trim().toLowerCase() === "contextual") return { builderLargeAb: "contextual", builderContextualMode: y.engine?.contextual_mode, builderContextualFloor: y.engine?.contextual_floor, builderContextualMinSample: y.engine?.contextual_min_sample, builderContextualHalfLifeDays: y.engine?.contextual_half_life_days }; return {}; })(), // #6423: contextual bandit, shadow unless contextual_mode: on
      ...(() => { const raw = y.engine?.large_ab ?? y.engine?.builder_routing_large_ab; if (String(raw ?? "").trim().toLowerCase() === "auto") return { builderLargeAb: "auto", builderLargeAbMin: y.engine?.large_ab_min ?? y.engine?.builder_routing_large_ab_min, builderLargeAbMax: y.engine?.large_ab_max ?? y.engine?.builder_routing_large_ab_max, builderLargeAbStart: y.engine?.large_ab_start ?? y.engine?.builder_routing_large_ab_start }; const v = Number(raw); return v > 0 ? { builderLargeAb: Math.min(1, v) } : {}; })(), // `auto` (#6312): the share adapts per repo from the merge ledger
      turnBudgets: parseTurnBudgets(y.engine) ?? { ...TURN_BUDGET_DEFAULTS }, // #4392: lanes are budgeted by default
    };
  } catch { return { laneLimits: {}, turnBudgets: { ...TURN_BUDGET_DEFAULTS } }; }
}
/** forge.yaml `engine.merge_wait` (required|all|none); undefined when absent or invalid. */
export function readMergeWait(cwd = process.cwd()) {
  try {
    const v = String(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.engine?.merge_wait ?? "").trim();
    return ["required", "all", "none"].includes(v) ? v : undefined;
  } catch { return undefined; }
}
/**
 * forge.yaml `verify:` section (#4167, block style: `verify:` then `  mode: ci`, `  workflow: verify.yml`, `  paths_input`,
 * `  skip_paths` comma-separated, `  max_rounds`, `  check_run: true` (#4270)) for the core path; undefined when the
 * section is absent or unreadable. `  guard_block: false` (#5239) lets verify.invariants fail without blocking the merge.
 */
export function readVerify(cwd = process.cwd()) {
  try {
    const yml = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"));
    // #5480: `lean: enumerating: mechanical: false` turns off the engine's own enumerating-test edits (the one-level reader flattens it to lean.mechanical)
    const enumOff = String(yml?.lean?.enumerating?.mechanical ?? yml?.lean?.mechanical ?? "").trim().toLowerCase() === "false";
    const base = yml?.verify && typeof yml.verify === "object" ? yml.verify : enumOff ? {} : null;
    if (!base) return undefined;
    const sec = enumOff ? { ...base, enumerating_mechanical: "false" } : base;
    const invariants = readInvariants(cwd), flaky = readYamlList(cwd, "verify", "flaky"), guard_command = readYamlMap(cwd, "verify", "guard_command"), baselines = readYamlMap(cwd, "verify", "baselines"), sandboxes = readYamlMap(cwd, "verify", "sandboxes"); // #5448: {when glob: command}
    return coerceCiVerify(parseVerify({ ...sec, ...(invariants ? { invariants } : {}), ...(flaky ? { flaky } : {}), ...(guard_command ? { guard_command } : {}), ...(baselines ? { baselines } : {}), ...(sandboxes ? { sandboxes } : {}) }), { cwd }); // #5278: local-first never pushes for paid CI before review
  } catch { return undefined; }
}
/** #4542: forge.yaml `execution.host_capabilities` (+ patterns) for a lane's remote-block mapping, plus `offload_wrappers`; undefined when none are declared. */
export function readHostCaps(cwd = process.cwd()) {
  const e = readExecution(cwd);
  if (!e?.hostCapabilities?.length && !e?.offloadWrappers?.length) return undefined;
  return { hostCapabilities: e.hostCapabilities ?? [], ...(e.hostCapabilityPatterns ? { hostCapabilityPatterns: e.hostCapabilityPatterns } : {}), ...(e.offloadWrappers ? { offloadWrappers: e.offloadWrappers } : {}) };
}
/** #4778: the capabilities the dispatching host relays to this sandbox lane (`CS_RELAY_CAPS`, set by the remote provider); `{}` when none. */
export function readRelayCaps(env = process.env) {
  const caps = String(env.CS_RELAY_CAPS ?? "").split(",").map((x) => x.trim().toLowerCase()).filter((x) => /^[a-z][a-z0-9_-]*$/.test(x));
  return caps.length ? { relayCaps: [...new Set(caps)] } : {};
}
/**
 * forge.yaml `execution:` section (#4253, block style: `execution:` then `  mode: remote`, `  max_remote: 4`,
 * `  provider: container`, `  image`, `  secrets` comma-separated env names; remote provider #4254: `  endpoint`,
 * `  token_env`, `  cache_store`, `  allow_actions`; #4255 budget: `  budget_minutes`, `  budget_usd`, `  day_budget_minutes`,
 * `  day_budget_usd`, `  on_budget: stop|local`, `  cost_per_minute`) for `orchestrate`; undefined when the section is
 * absent or unreadable.
 */
/** #5652: whether a remote lane's host-capability / tool-missing recovery may run on this host (execution.host_fallback, host.role). */
export function readHostFallback(cwd = process.cwd()) {
  let hostRole = null;
  try { hostRole = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.host?.role ?? null; } catch { /* unreadable: role unset */ }
  const exec = readExecution(cwd);
  return hostFallbackAllowed({ hostFallback: exec?.hostFallback ?? null, hostRole, mode: exec?.mode ?? null });
}
export function readExecution(cwd = process.cwd()) {
  try {
    const sec = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.execution;
    return sec && typeof sec === "object" ? parseExecution(sec) : undefined;
  } catch { return undefined; }
}
/** R2: forge.yaml `execution.min_lane_engine` (a version string such as 1.67); undefined when unset or unreadable. */
export function readMinLaneEngine(cwd = process.cwd()) {
  try { const v = String(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.execution?.min_lane_engine ?? "").trim(); return /^v?\d+(\.\d+)*$/.test(v) ? v.replace(/^v/, "") : undefined; } catch { return undefined; }
}
/** #5748: forge.yaml sets a valid `execution.mode` (even `local`): the explicit opt-out from the public-repo default. */
export function executionModeExplicit(cwd = process.cwd()) {
  try { return ["local", "remote", "hybrid"].includes(String(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.execution?.mode ?? "").trim()); } catch { return false; }
}
/** #5748/#5900: `exec` with the opt-in public-repo default (`execution.public_default: actions`) applied; without the opt-in no API call and no change. Visibility is read once per repo and fails closed to private. */
const visibilityCache = new Map();
export async function withPublicDefault(exec, { repo, gh, deps = {}, cwd = process.cwd() } = {}) {
  if (exec?.publicDefault !== "actions" || executionModeExplicit(cwd)) return exec;
  const execMod = await import("./lean/execution.mjs");
  const key = String(repo ?? "");
  let isPublic = deps.repoPublic;
  if (isPublic === undefined) {
    if (!visibilityCache.has(key)) visibilityCache.set(key, await execMod.repoIsPublic({ repo, gh }));
    isPublic = visibilityCache.get(key);
  }
  return execMod.resolveDefaultExecution(exec, { isPublic });
}
/**
 * forge.yaml `learned.test_commands` (#4240): the repo's declared check commands, run by the core path in the lane
 * worktree before the PR. A block list (`  test_commands:` then `    - "cmd"` or `    - cmd`); parseForgeYaml reads
 * scalars only. undefined when absent, empty or unreadable.
 */
export function readPrecheckCommands(cwd = process.cwd()) {
  return readYamlList(cwd, "learned", "test_commands");
}
/** #4585: forge.yaml `verify.invariants`, a block list of repo-wide check commands; undefined when absent or empty. */
export function readInvariants(cwd = process.cwd()) {
  return readYamlList(cwd, "verify", "invariants");
}
/** #4792: a block map under `section.key` (`    ".py": "cmd"` or `    py: cmd`); the one-level parser drops these lines. undefined when absent or empty. */
export function readYamlMap(cwd, section, key) {
  let raw;
  try { raw = readFileSync(join(cwd, "forge.yaml"), "utf8"); } catch { return undefined; }
  const out = {};
  const head = new RegExp(`^${section}:\\s*(#.*)?$`), keyRe = new RegExp(`^\\s+${key}:\\s*(#.*)?$`);
  let inSection = false, mapIndent = null;
  for (const line of raw.split(/\r?\n/)) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    if (/^\S/.test(line)) { inSection = head.test(line); mapIndent = null; continue; }
    if (!inSection) continue;
    const indent = line.length - line.trimStart().length;
    if (mapIndent === null) { if (keyRe.test(line)) mapIndent = indent; continue; }
    if (indent <= mapIndent) { mapIndent = keyRe.test(line) ? indent : null; continue; }
    const m = /^\s+(?:"([^"]+)"|'([^']+)'|([^\s:#"']+))\s*:\s+(.*)$/.exec(line);
    if (!m) continue;
    let v = m[4].trim();
    const q = /^"((?:[^"\\]|\\.)*)"\s*(#.*)?$/.exec(v) ?? /^'((?:[^']|'')*)'\s*(#.*)?$/.exec(v);
    if (q) v = v.startsWith('"') ? q[1].replace(/\\(["\\])/g, "$1") : q[1].replace(/''/g, "'");
    else v = v.replace(/\s+#.*$/, "").trim();
    if (v) out[m[1] ?? m[2] ?? m[3]] = v;
  }
  return Object.keys(out).length ? out : undefined;
}
function readYamlList(cwd, section, key) {
  let raw;
  try { raw = readFileSync(join(cwd, "forge.yaml"), "utf8"); } catch { return undefined; }
  const out = [];
  const head = new RegExp(`^${section}:\\s*(#.*)?$`), keyRe = new RegExp(`^\\s+${key}:\\s*(#.*)?$`);
  let inSection = false, listIndent = null;
  for (const line of raw.split(/\r?\n/)) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    if (/^\S/.test(line)) { inSection = head.test(line); listIndent = null; continue; }
    if (!inSection) continue;
    const indent = line.length - line.trimStart().length;
    if (listIndent === null) {
      if (keyRe.test(line)) listIndent = indent;
      continue;
    }
    if (indent <= listIndent) { listIndent = keyRe.test(line) ? indent : null; continue; }
    const m = /^\s+-\s+(.*)$/.exec(line);
    if (!m) continue;
    let v = m[1].trim();
    const q = /^"((?:[^"\\]|\\.)*)"\s*(#.*)?$/.exec(v) ?? /^'((?:[^']|'')*)'\s*(#.*)?$/.exec(v);
    if (q) v = v.startsWith('"') ? q[1].replace(/\\(["\\])/g, "$1") : q[1].replace(/''/g, "'");
    else v = v.replace(/\s+#.*$/, "").trim();
    if (v) out.push(v);
  }
  return out.length ? out : undefined;
}
/**
 * forge.yaml `lean.precheck.max_minutes` (#4331): the pre-PR check round budget in minutes (1..120). The one-level
 * parser flattens a nested `precheck:` block under `lean:` to `lean.max_minutes`; flat `lean.precheck_max_minutes` also
 * works and wins. undefined when absent, invalid or unreadable (runCore then uses verify.precheck_total_seconds, default 600 s).
 */
export function readPrecheckBudget(cwd = process.cwd()) {
  try {
    const l = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.lean ?? {};
    const raw = String(l.precheck_max_minutes ?? l.max_minutes ?? "").trim(), n = Number(raw);
    return raw !== "" && Number.isFinite(n) && n >= 1 && n <= 120 ? n : undefined;
  } catch { return undefined; }
}
/** #5820: forge.yaml `lean.ci_precheck*` (flat keys) -> {mode, include, exclude, maxJobs}; null when none is set or unreadable. */
export function readCiPrecheck(cwd = process.cwd()) {
  try {
    const l = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.lean ?? {};
    return Object.keys(l).some((k) => k.startsWith("ci_precheck")) ? parseCiPrecheckConfig(l) : null;
  } catch { return null; }
}
/** #6481: forge.yaml verification.ci_local.accepted_parity_gaps and the include_jobs ["__no_local_ci_jobs__"] opt-out -> {accepted, noLocalCi}; null when neither is set. */
export function readParityAck(cwd = process.cwd()) {
  try {
    const unq = (v) => { const t = v.trim(), q = /^"((?:[^"\\]|\\.)*)"$/.exec(t) ?? /^'((?:[^']|'')*)'$/.exec(t); return q ? q[1] : t.replace(/\s+#.*$/, "").trim(); };
    const lists = { accepted_parity_gaps: [], include_jobs: [] };
    let sec = false, ci = false, key = null, kIndent = 0;
    for (const line of readFileSync(join(cwd, "forge.yaml"), "utf8").split(/\r?\n/)) {
      if (/^\s*(#.*)?$/.test(line)) continue;
      const indent = line.length - line.trimStart().length, t = line.trim();
      if (indent === 0) { sec = /^verification:\s*(#.*)?$/.test(line); ci = false; key = null; continue; }
      if (!sec) continue;
      if (/^ci_local:\s*(#.*)?$/.test(t)) { ci = true; key = null; continue; }
      if (!ci) continue;
      if (key && indent > kIndent && t.startsWith("-")) { lists[key].push(unq(t.slice(1))); continue; }
      const m0 = /^(accepted_parity_gaps|release_only_checks|include_jobs):\s*(.*)$/.exec(t);
      key = null;
      if (!m0) continue;
      const m = [m0[0], m0[1] === "release_only_checks" ? "accepted_parity_gaps" : m0[1], m0[2]]; // #6569: alias
      const flow = /^\[(.*)\]\s*(#.*)?$/.exec(m[2].trim());
      if (flow) lists[m[1]].push(...flow[1].split(",").map(unq).filter(Boolean));
      else if (!m[2].trim() || m[2].trim().startsWith("#")) { key = m[1]; kIndent = indent; }
    }
    const accepted = lists.accepted_parity_gaps.filter(Boolean).map((context) => ({ context }));
    const noLocalCi = lists.include_jobs.includes("__no_local_ci_jobs__");
    return accepted.length || noLocalCi ? { accepted, noLocalCi } : null;
  } catch { return null; }
}
/** runCore `precheck` option: {commands, maxMinutes, ci, parity} from learned.test_commands, lean.precheck.max_minutes, lean.ci_precheck* and verification.ci_local parity keys; {} when none is set. */
function readPrecheckOptions(cwd = process.cwd()) {
  const commands = readPrecheckCommands(cwd), maxMinutes = readPrecheckBudget(cwd), ci = readCiPrecheck(cwd), parity = readParityAck(cwd);
  return commands || maxMinutes || ci || parity ? { precheck: { ...(commands ? { commands } : {}), ...(maxMinutes ? { maxMinutes } : {}), ...(ci ? { ci } : {}), ...(parity ? { parity } : {}) } } : {};
}
/**
 * forge.yaml `env` for core lanes (#4163): `env.toolchain` ("<pm>@<x.y.z>" or "off") and `env.setup` (a command run once
 * per fresh worktree before the builder); `env.sparse_max_kb` (#4221: sparse lane checkout threshold, 0 = off). Returns runCore options; {} when absent.
 */
export function readEnvConfig(cwd = process.cwd()) {
  try {
    const y = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"));
    const e = y?.env ?? {};
    const tr = y?.verification?.test_runners; // #4857: {path prefix: runner command prefix} for validate commands
    const runners = tr && typeof tr === "object" && !Array.isArray(tr) ? Object.fromEntries(Object.entries(tr).filter(([k, v]) => k && typeof v === "string" && v.trim())) : {};
    const rm = readYamlMap(cwd, "validate", "recipes"); // #5020: y?.validate?.recipes, a block map {match regex: replacement} applied to frozen validate and repro commands
    const recipes = Object.entries(rm ?? {}).map(([match, replace]) => ({ match, replace }));
    const catalog = String(typeof y?.validate?.catalog === "string" ? y.validate.catalog : "").split(",").map((x) => x.trim()).filter(Boolean); // #5653: CI files the derived command catalogue reads (default .github/workflows/ci.yml, scripts/ci-local.sh)
    const cf = readYamlMap(cwd, "verification", "coupled_files"); // #5079: {when glob: required glob[, glob]}
    const pp = readYamlMap(cwd, "topology", "prod_parity"); // #5284: {path glob: command | "note: how to verify"} production-only facts
    const s = (v) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
    const rr = s(y?.topology?.route_reachability); // #5087: repo-supplied command: exits non-zero when the ingress does not deliver the added route paths (args) to their service
    const dc = parseDocsConfig(y?.docs); // #5419: forge.yaml docs: (off unless required_for is set)
    const ls = parseLaunchSurfaces(y?.launch_surfaces); // #6280: forge.yaml launch_surfaces: (off unless a surface declares paths and check; advisory only)
    const oe = parseOutcomeEvidenceConfig(y?.outcome_evidence); // #5752: forge.yaml outcome_evidence: (off unless paths declares an area)
    const cb = ["max_workflows", "max_ci_jobs", "monthly_minutes", "shared_regression_job", "pre_merge_minutes", "post_merge_minutes", "release_minutes", "nightly_minutes", "auto_approve_minutes"].some((k) => y?.ci?.[k] !== undefined) ? parseCiBudget(y.ci) : null; // #5760: forge.yaml ci.budget (flattened into ci)
    let appPages = false; // #5428: default-on trigger: the repo tracks Next app/**/page.* files
    try { appPages = String(execFileSync("git", ["ls-files", "--", "*page.*"], { cwd, encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "ignore"] })).split("\n").some((f) => PAGE_RE.test(f)); } catch { /* not a git checkout: off */ }
    const pg = parsePagesConfig(y?.pages, { hasAppPages: appPages }); // #5428: forge.yaml pages: (off for repos without pages)
    const rc = y?.recurrence && typeof y.recurrence === "object" ? parseRecurrenceConfig({ ...y.recurrence, hot_areas: readYamlMap(cwd, "recurrence", "hot_areas") }) : null; // #5751: forge.yaml recurrence: (absent: the engine defaults)
    const dg = parseDesignConfig(y?.design); // #5330: forge.yaml design: (system always read; routes/gate opt in the design gate)
    const kb = typeof e.sparse_max_kb === "string" && /^\d+$/.test(e.sparse_max_kb.trim()) ? Number(e.sparse_max_kb) : e.sparse_max_kb;
    return { ...(s(e.toolchain) ? { toolchainOverride: s(e.toolchain) } : {}), ...(s(e.setup) ? { envSetup: s(e.setup) } : {}),
      ...(Number.isInteger(kb) && kb >= 0 ? { sparseMaxKb: kb } : {}), ...(Object.keys(runners).length ? { testRunners: runners } : {}), ...(recipes.length ? { validateRecipes: recipes } : {}), ...(s(y?.validate?.regenerate) ? { validateRegenerate: s(y.validate.regenerate) } : {}), ...(catalog.length ? { validateCatalogSources: catalog } : {}), ...(cf && Object.keys(cf).length ? { coupledFiles: cf } : {}), ...(rr ? { routeReachability: rr } : {}), ...(dc ? { docsConfig: dc } : {}), ...(ls ? { launchSurfaces: ls } : {}), ...(oe ? { outcomeEvidenceConfig: oe } : {}), ...(cb ? { ciBudget: cb } : {}), ...(pg ? { pagesConfig: pg } : {}), ...(dg ? { designConfig: dg } : {}), ...(rc ? { recurrenceConfig: rc } : {}), ...(pp && Object.keys(pp).length ? { prodParity: pp } : {}) };
  } catch { return {}; }
}
export const ENGINE_PATHS = ["core", "full", "lean", "auto"];

export function runDir() { return join(homedir(), ".forge", "runs"); }

/**
 * Sums the four token-usage fields across every `PHASE_COMMIT`/`PHASE_FAILED`
 * run-log event that carries a non-null `usage` object. Mirrors the writer
 * shape and `?? 0` accumulation convention used by `bin/engine.mjs:411,500`
 * (`usage: outcome.usage ?? null`) and `bin/runner.mjs:1699-1723` (the
 * canonical per-run accumulator) — same field names, same null-safe adds.
 *
 * Only `PHASE_COMMIT`/`PHASE_FAILED` events carry `usage`; other event types
 * are skipped without inspecting their shape.
 *
 * @param {Array<object>} events - run-log events (from readLog())
 * @returns {{input_tokens: number, output_tokens: number, cache_creation_input_tokens: number, cache_read_input_tokens: number} | null}
 *   `null` when no event carried usage data (e.g. an all-CLI-backend run) —
 *   callers MUST treat `null` as "omit the line", never substitute zeros
 *   (a `0 tokens` line would misleadingly imply usage was measured and was
 *   zero, rather than "not measured at all").
 */
export function aggregateUsage(events) {
  let found = false;
  const total = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  // forge#3696: PHASE_COMMIT.usage is cumulative over all attempts, so summing it with
  // PHASE_FAILED would double count. For a phase that has PHASE_ATTEMPT_USAGE events,
  // sum ONLY those; otherwise (old logs) fall back to the legacy COMMIT + FAILED sum.
  const attemptPhases = new Set(events.filter((e) => e.event === "PHASE_ATTEMPT_USAGE").map((e) => e.phase));
  for (const e of events) {
    if (e.event === "PHASE_ATTEMPT_USAGE") {
      // counted as-is (usage null => nothing to add)
    } else if (e.event === "PHASE_COMMIT" || e.event === "PHASE_FAILED") {
      if (attemptPhases.has(e.phase)) continue;
    } else continue;
    if (!e.usage || typeof e.usage !== "object") continue;
    found = true;
    total.input_tokens += e.usage.input_tokens ?? 0;
    total.output_tokens += e.usage.output_tokens ?? 0;
    total.cache_creation_input_tokens += e.usage.cache_creation_input_tokens ?? 0;
    total.cache_read_input_tokens += e.usage.cache_read_input_tokens ?? 0;
  }
  return found ? total : null;
}

/**
 * Renders a single usage-summary line from an `aggregateUsage()` result, or
 * `""` when `usage` is `null` — callers must skip printing entirely in that
 * case rather than print a placeholder/zero line.
 * @param {{input_tokens:number, output_tokens:number, cache_creation_input_tokens:number, cache_read_input_tokens:number} | null} usage
 * @returns {string}
 */
export function formatUsageLine(usage) {
  if (!usage) return "";
  return `  usage:   ${usage.input_tokens} in / ${usage.output_tokens} out (${usage.cache_read_input_tokens} cache-read / ${usage.cache_creation_input_tokens} cache-write)`;
}

/**
 * Renders the diagnostic block printed below the bare terminal line whenever
 * a run does not terminate `merged` (forge#2175). Reconstructs the failing
 * phase, attempt count, and `PHASE_FAILED.reason` from the durable run-log
 * (the same data `bin/engine.mjs`'s `runPhaseWithRetry()` already appends via
 * `appendEvent()`), plus the final committed/branch/pr state, the aggregate
 * per-run token usage (forge#2399 — omitted when no event carries usage
 * data), and the run-log path — closing the gap where an operator previously
 * had to manually open `~/.forge/runs/{issue}.jsonl` and read engine source
 * to interpret a bare `issue #N -> needs-human` line.
 *
 * Best-effort: if the run-log is empty/unreadable (e.g. a `deferred` early
 * return before any event was appended), only the run-log path line is
 * printed — never throws.
 *
 * Validates `issue` internally (mirrors the `Number.isInteger` guard in
 * `lastLocalRun()` below) rather than relying solely on the caller —
 * `runFromCli()` already validates before calling this, but this is an
 * exported helper and a future caller could forget to (forge#2190).
 *
 * @param {string} dir - runDir() (or an injected override for tests)
 * @param {number} issue
 * @param {string|null} [repo] - "owner/repo" (#4432: the run log is keyed by repo + issue); null = legacy `<issue>.jsonl`
 * @returns {string} multi-line diagnostic block (no trailing newline)
 */
export function formatTerminalDiagnostics(dir, issue, repo = null) {
  if (!Number.isInteger(issue)) {
    return `  run-log: <invalid issue: ${JSON.stringify(issue)}>`;
  }
  const logPath = runLogPath(dir, issue, repo);
  let events = [];
  try {
    events = readLog(dir, issue, { repo });
  } catch {
    // Corrupt/unreadable log — degrade to just the run-log path line below.
  }

  const lines = [];
  if (events.length > 0) {
    const state = deriveState(events);
    const lastFailure = [...events].reverse().find((e) => e.event === "PHASE_FAILED");
    if (lastFailure) {
      lines.push(`  phase:   ${lastFailure.phase} (failed ${lastFailure.attempt}/${lastFailure.maxAttempts ?? DEFAULT_MAX_ATTEMPTS} attempts)`);
      lines.push(`  reason:  ${lastFailure.reason}`);
    }
    const committed = state.committed.length ? state.committed.join(",") : "";
    lines.push(`  state:   committed=[${committed}] branch=${state.branch ?? "null"} pr=${state.pr ?? "null"}`);
  }
  lines.push(`  run-log: ${logPath}`);
  const usageLine = formatUsageLine(aggregateUsage(events));
  if (usageLine) lines.push(usageLine);
  return lines.join("\n");
}

// forge#4157: backoff between `gh repo view` attempts. Under host load one call can exceed makeIo's exec timeout.
export const REPO_VIEW_BACKOFF_MS = [2000, 4000];
// forge#4157: how long an orchestrate lane waits before rerunning after `gh` stayed unreachable.
export const GH_UNAVAILABLE_RETRY_S = 60;
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Resolves the repo `gh` would target by default (i.e. resolved from the cwd
 * git remote), via `gh repo view`. Used to validate an explicit `--repo` flag
 * against the ambient context — see `assertRepoMatchesCwd`. A failed call is
 * retried with backoff (forge#4157: it is usually a transient timeout under load).
 * @param {{gh: Function}} io
 * @param {{sleep?: (ms:number)=>Promise<void>, detail?: boolean}} [opts] - `detail: true` returns
 *   `{repo, failed}` so a caller can tell "every attempt errored" from an answer.
 * @returns {Promise<string|null|{repo:string|null, failed:boolean}>} "owner/repo", or null if it can't be determined
 */
async function resolveDefaultRepo(io, { sleep = realSleep, detail = false } = {}) {
  let failed = false;
  for (let attempt = 0; ; attempt++) {
    try {
      const out = await io.gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]);
      const repo = String(out).trim() || null;
      return detail ? { repo, failed: false } : repo;
    } catch {
      failed = true;
      if (attempt >= REPO_VIEW_BACKOFF_MS.length) break;
      await sleep(REPO_VIEW_BACKOFF_MS[attempt]);
    }
  }
  return detail ? { repo: null, failed } : null;
}

/**
 * #4125: the default (production) branch is never a lane, on any path or entry point. Checks forge.yaml
 * `branches.default` and GitHub's default branch (best effort here; the core path re-checks it fail-closed).
 */
export async function assertLaneNotDefault(io, lane, repo = null, cwd = process.cwd()) {
  if (!lane) return;
  let gh = null;
  try { gh = String(await io.gh(["repo", "view", ...(repo ? [repo] : []), "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"])).trim() || null; } catch { gh = null; }
  if (isDefaultLane(lane, [readBranches(cwd).default, gh].filter(Boolean))) {
    throw new Error(`lane.default_branch: --lane ${lane} is the default branch. Lanes are staging or milestone/<slug>; promotion to the default branch is a human-merged release PR.`);
  }
}

/**
 * Guards against cross-repo state confusion (forge#1593): `--repo` used to be
 * threaded into the `gh issue list` enumeration call but never into the
 * projector's state reads/writes or into re-dispatch, so a mismatched
 * `--repo` silently read/wrote FORGE:STATE in the cwd-resolved repo instead
 * of the requested one. Fully threading `--repo` through every `io.gh`/
 * `io.git` call site the engine makes during a run (phases.mjs, reconcile.mjs,
 * projector.mjs) would be a much larger, riskier change. Instead, this fails
 * closed: if `--repo` is given and doesn't match the repo `gh` would use by
 * default, refuse to run at all rather than silently mixing repos.
 * @param {{gh: Function}} io
 * @param {string|null} repo
 * @param {{sleep?: Function}} [opts] - backoff seam for the `gh repo view` retries
 * @returns {Promise<void>}
 */
async function assertRepoMatchesCwd(io, repo, { sleep } = {}) {
  if (!repo) return;
  const { repo: defaultRepo, failed } = await resolveDefaultRepo(io, { sleep, detail: true });
  if (defaultRepo === null) {
    const err = new Error(
      `--repo ${repo} was given, but the current repo could not be determined (\`gh repo view\` failed) to ` +
      `verify it matches. Refusing to run cross-repo without verification.`
    );
    // forge#4157: `gh` kept failing after retries; transient, so run-issue defers instead of erroring.
    if (failed) err.code = OUTCOME_CODES.GH_UNAVAILABLE;
    throw err;
  }
  if (defaultRepo !== repo) {
    throw new Error(
      `--repo ${repo} does not match the current repo (${defaultRepo}). Cross-repo dispatch is not supported — ` +
      `state reads/writes (issue view/edit) are cwd-scoped and would silently target ${defaultRepo} instead of ` +
      `${repo}. Run this command with cwd set to a checkout of ${repo}, or omit --repo to operate on ${defaultRepo}.`
    );
  }
}

/**
 * @param {number[]} issues
 * @param {{readState:(i:number)=>Promise<{terminal:boolean,lease:?{until:number}}|null>}} io
 * @param {number} now
 * @returns {Promise<number[]>} issues that appear stalled (expired lease, non-terminal)
 */
export async function scanStalls(issues, io, now) {
  const stalled = [];
  for (const i of issues) {
    const s = await io.readState(i);
    if (s && !s.terminal && s.lease && s.lease.until < now) stalled.push(i);
  }
  return stalled;
}

/**
 * Read-only in-flight/stalled counter for the `status`/`install` re-entry
 * dashboard (#1945). Reuses the exact same enumeration + lease-expiry logic
 * as `resumeStalledFromCli` (workflow-label search via `gh issue list`, then
 * `scanStalls` against the GitHub-authoritative FORGE:STATE via the
 * projector) — GitHub is this codebase's source of truth for run state, not
 * the local `~/.forge/runs` hot-path log, so the dashboard counts the same
 * way the orchestrator does. Never dispatches or mutates anything.
 *
 * Best-effort: a `gh issue list` failure for one label is swallowed (treated
 * as zero matches for that label) — consistent with resumeStalledFromCli's
 * existing tolerance — so one bad label search never blocks the others.
 *
 * @param {{gh: Function}} io
 * @param {string|null} repo - "owner/repo", or null to use gh's cwd-resolved default
 * @param {number} now
 * @returns {Promise<{total: number, inFlight: number, stalled: number}>}
 */
export async function countEngineActivity(io, repo, now) {
  const repoFlag = repo ? ["--repo", repo] : [];
  const issueSet = new Set();

  for (const label of ACTIVE_WORKFLOW_LABELS) {
    try {
      const out = await io.gh([
        "issue", "list",
        ...repoFlag,
        "--state", "open",
        "--label", label,
        "--limit", "100",
        "--json", "number",
      ]);
      const items = JSON.parse(out);
      for (const { number } of items) issueSet.add(number);
    } catch {
      // gh may return non-zero when no issues match, or fail transiently —
      // treat as empty for this label rather than aborting the whole count.
    }
  }

  if (issueSet.size === 0) return { total: 0, inFlight: 0, stalled: 0 };

  const projector = makeProjector(io);
  const candidates = [...issueSet];
  const stalled = await scanStalls(candidates, projector, now);
  return { total: candidates.length, inFlight: candidates.length - stalled.length, stalled: stalled.length };
}

/**
 * Best-effort summary of the most recently modified local run-log under
 * `~/.forge/runs` (runDir()). This is a MACHINE-LOCAL view — the crash-safe
 * hot-path log described in engine/runlog.mjs, not the GitHub-authoritative
 * state used by countEngineActivity() above. Appropriate only for a "what did
 * I last run here" dashboard row, not for cross-machine in-flight/stalled
 * counts.
 *
 * Never throws: returns null when the runs dir doesn't exist, holds no
 * `.jsonl` files, or the newest file can't be read/parsed. A single corrupt
 * or unreadable file is skipped in favor of the next-newest one rather than
 * failing the whole lookup (forge#1528 — batch operations here must not abort
 * on one bad item).
 *
 * @param {string} dir - runDir()
 * @returns {{issue: number, terminal: boolean, terminalReason: string|null} | null}
 */
export function lastLocalRun(dir) {
  let entries;
  try {
    entries = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
  } catch {
    return null;
  }

  // Sort newest-first by mtime so a corrupt newest file falls through to the
  // next-newest candidate instead of giving up entirely.
  const withMtime = [];
  for (const f of entries) {
    try {
      withMtime.push({ f, mtime: statSync(join(dir, f)).mtimeMs });
    } catch {
      // unreadable — skip
    }
  }
  withMtime.sort((a, b) => b.mtime - a.mtime);

  for (const { f } of withMtime) {
    // #4432: `<issue>.jsonl` (legacy) or `<owner>__<repo>__<issue>.jsonl`; the issue is the trailing number.
    const m = /(?:^|__)(\d+)\.jsonl$/.exec(f);
    if (!m) continue;
    const issue = Number(m[1]);
    try {
      const events = readLogFile(join(dir, f));
      if (events.length === 0) continue;
      const state = deriveState(events);
      return { issue, terminal: state.terminal, terminalReason: state.terminalReason };
    } catch {
      continue; // corrupt file — try the next-newest
    }
  }
  return null;
}

/**
 * @param {string[]} argv
 * @param {{io?: {gh: Function}, runIssue?: Function}} [deps]
 *   Injectable for tests — defaults to real `gh`/`git` (makeIo()) and the real
 *   `runIssue` engine driver.
 *
 * Flags:
 *   --lane <lane>          Core path: optional assertion. The lane is worked out from the issue (milestone →
 *                          forge.yaml branches.feature_pattern, else branches.staging); a different --lane is refused
 *                          (`lane-refused`, lane.mismatch) unless --lane-override. Full path: required.
 *                          The default branch is never accepted (#4125).
 *   --lane-override        Core path: accept a --lane that differs from the resolved lane (recorded in the trajectory).
 *   --repo <owner/repo>    Optional — must match the cwd-resolved repo (forge#1593).
 *   --backend <cli|api|auto>  Optional (forge#2028). Forwarded to every phase's
 *                          `runCommand()` call. Omit to keep runner.mjs's own
 *                          default ("auto" ladder — probes the `claude` CLI, falls
 *                          back to the API). Mirrors `bin/forgedock.mjs`'s `run()`
 *                          `--backend` semantics — validation (rejecting invalid
 *                          values) is left to `runCommand()`'s own `resolveBackend()`
 *                          rather than duplicated here.
 *   --model <id>           Optional (forge#2028). Forwarded to every phase's
 *                          `runCommand()` call; only applies on the "api" backend.
 *                          Omit to keep runner.mjs's default (`FORGEDOCK_MODEL` env
 *                          or its built-in default).
 *   --wait-lease           Optional (forge#3574). If another live holder owns the
 *                          run's lease, wait (bounded by the lease TTL) until it
 *                          expires or its same-host pid is dead, then continue.
 *                          Without it, a held lease exits `deferred` (code 75).
 *   --path <core|full|lean|auto>  Engine path; overrides forge.yaml engine.path. Default core (lean work-on); lean/auto are aliases; full is the legacy multi-phase pipeline.
 *   --result-file <path>   Core path (#4121): write the run result as JSON to <path> (atomically, also when the run
 *                          throws). `forgedock orchestrate` lanes report through it.
 *   --retry                Optional (forge#3511). Reopen a run that ended `engine-error`
 *                          (e.g. a session-limit hit) and resume from its last committed
 *                          phase. A run that ended `phase-complete` (multi-phase issue, phase merged,
 *                          more remain) starts its next cycle from investigate. Other
 *                          terminal reasons are not reopened.
 */
/** --force <reason>: an explicit override (#6742 claims; batch requeue/add); null without a reason. */
const forceOf = (argv) => { const v = flag(argv, "--force"); return v && !String(v).startsWith("--") ? v : null; };
export async function runFromCli(argv, deps = {}) {
  const issue = parseInt(argv[0], 10);
  if (!Number.isInteger(issue)) throw new Error("usage: forgedock run-issue <issue-number> [--lane <lane>] [--lane-override] [--path core|full] [--recover <code> [--recover-attempt n] [--recover-nonfinal]] [--plan] [--planned <hash>:<sha>] [--retry] [--wait-lease] [--force <reason>] [--local]");
  assertOpenCodeNativeRuntime({ operation: "forgedock run-issue" });
  const lane = flag(argv, "--lane");
  if (argv.includes("--lane") && (!lane || lane.startsWith("--"))) throw new Error("--lane requires a value: staging or milestone/<slug>");
  const laneOverride = argv.includes("--lane-override");
  const forceClaim = forceOf(argv); // #6742: --force <reason> admits an issue an open PR from outside the pipeline already links
  const adopt = argv.includes("--adopt"); // #5469: take over an open PR the pipeline did not author (lean.mjs adoptPr)
  const repo = flag(argv, "--repo");
  const backend = flag(argv, "--backend");
  const model = flag(argv, "--model");
  // Boolean flag: only counts at a flag position, never as another flag's value.
  const retry = argv.some((a, i) => a === "--retry" && !["--lane", "--repo", "--backend", "--model", "--path", "--result-file", "--placement", "--placement-reason", "--recover", "--recover-attempt", "--planned", "--stacked-on"].includes(argv[i - 1]));
  // forge#3574: --wait-lease blocks (bounded by the lease TTL) until a live
  // holder's lease expires or becomes reclaimable. Same flag-position guard.
  const waitLease = argv.some((a, i) => a === "--wait-lease" && !["--lane", "--repo", "--backend", "--model"].includes(argv[i - 1]));
  const pathFlag = flag(argv, "--path");
  if (argv.includes("--path") && (!pathFlag || pathFlag.startsWith("--"))) throw new Error(`--path requires a value: ${ENGINE_PATHS.join("|")}`);
  if (pathFlag && !ENGINE_PATHS.includes(pathFlag)) throw new Error(`--path must be one of ${ENGINE_PATHS.join("|")}`);
  const enginePath = pathFlag ?? readEnginePath() ?? "core";
  if (enginePath !== "full" && (retry || waitLease)) {
    throw new Error(USER_ERRORS.retryUnsupported);
  }
  // The full path takes the lane as given (its spec runs classify-lane), so it must be explicit; no default.
  if (enginePath === "full" && !lane) throw new Error(USER_ERRORS.laneRequired);
  // #4298: recovery lanes (#4267) exist only on the core path; the legacy full path would silently ignore --recover.
  if (enginePath === "full" && argv.includes("--recover")) throw new Error(USER_ERRORS.recoverUnsupported);
  const io = deps.io ?? makeIo();
  const resultFile = flag(argv, "--result-file");
  // #4256: where the dispatcher placed this lane (hybrid execution), recorded in the lane's FORGE:STATE.
  const placementWhere = flag(argv, "--placement");
  const placement = placementWhere === "local" || placementWhere === "remote"
    ? { where: placementWhere, reason: String(flag(argv, "--placement-reason") ?? "").slice(0, 300), mode: readExecution()?.mode ?? "local" } : null;
  // #4267: a batch recovery lane for a mechanical needs-human (`--recover <code> [--recover-attempt n]`); #4302: `--recover-nonfinal`
  // marks an attempt the runner may follow with another, so the lane leaves the needs-human relabel to the runner.
  // #5831: stacked lanes: `--plan` plans a dependent (contract frozen, no build); `--planned <hash>:<sha>` hands its plan to the build lane
  const plan = argv.includes("--plan");
  const planned = parsePlanned(flag(argv, "--planned"));
  const stackedOn = parseStackedOn(flag(argv, "--stacked-on")); // #5832: `<dependency>:<sha>:<branch>`
  const recoverCode = flag(argv, "--recover");
  const recoverAttempt = Number(flag(argv, "--recover-attempt"));
  const recover = recoverCode && !recoverCode.startsWith("--") ? { code: recoverCode, attempt: Number.isInteger(recoverAttempt) && recoverAttempt > 0 ? recoverAttempt : 1, final: !argv.includes("--recover-nonfinal") } : null;
  // #5697: a sandbox lane (result under /result/) ships its run log with the result; the host merges it and strips it.
  const report = (r) => { if (resultFile) (deps.writeAtomic ?? writeResultAtomic)(resultFile, JSON.stringify(resultFile.startsWith("/result/") ? attachRunLog(r, { dir: runDir(), issue, repo }) : r) + "\n"); return r; };
  try {
    await assertRepoMatchesCwd(io, repo, { sleep: deps.sleep });
  } catch (e) {
    if (e?.code !== OUTCOME_CODES.GH_UNAVAILABLE) throw e;
    // forge#4157: a scheduling fact, not an engine error; the batch requeues it and the breaker never sees it.
    const res = report({ terminalReason: "deferred", code: OUTCOME_CODES.GH_UNAVAILABLE, detail: e.message, retryInSeconds: GH_UNAVAILABLE_RETRY_S });
    console.log(`issue #${issue} → deferred (${res.detail})`);
    return res;
  }
  await assertLaneNotDefault(io, lane, repo);
  // #5542: placement. A lane already placed (--placement, a batch lane, --adopt, --recover) or forced local runs here; otherwise a
  // remote or hybrid `execution:` hands the single issue to the same batch placement `orchestrate` uses.
  if (enginePath !== "full") {
    const placed = placementWhere || argv.includes("--adopt") || recover || (deps.env ?? process.env).FORGEDOCK_BATCH_ID;
    const exec0 = deps.execution !== undefined ? deps.execution : readExecution();
    const exec = deps.execution === undefined && !placed && !argv.includes("--local") ? await withPublicDefault(exec0, { repo, gh: (a) => io.gh(a), deps }) : exec0; // #5748: no visibility lookup for a lane already placed
    const wantsRemote = exec && (exec.mode === "remote" || (exec.mode === "hybrid" && Number.isInteger(exec.maxRemote) && exec.maxRemote >= 1));
    if (argv.includes("--local")) console.log("placement: local (--local)");
    else if (!placed && wantsRemote) {
      console.log(`placement: ${exec.mode} execution (${exec.provider}); placed by the batch dispatcher`);
      const res = await orchestrateFromCli([String(issue), "--parallel", "1", "--foreground", ...(repo ? ["--repo", repo] : []), ...(lane ? ["--lane", lane] : []),
        ...(laneOverride ? ["--lane-override"] : []), ...(model ? ["--model", model] : [])], deps);
      const row = res?.rows?.find((r) => r.issue === issue) ?? res?.rows?.[0] ?? {};
      let laneRes = null; // the lane's own result file carries cost_usd / wall_ms / light* that the benchmarks read
      try { const bm = await import("./lean/batch.mjs"); laneRes = JSON.parse(readFileSync(bm.openBatch(deps.batchRoot ?? bm.batchRoot(), res.batch).resultFile(issue), "utf8")); } catch { laneRes = null; }
      const metrics = Object.fromEntries(["cost_usd", "wall_ms", "model_ms", "light", "light_eligibility", "light_upgrade"].filter((k) => row[k] !== undefined).map((k) => [k, row[k]])); // the batch row carries them when no lane file exists (sandbox lanes)
      const out = { ...metrics, ...(laneRes ?? {}), terminalReason: laneRes?.terminalReason ?? row.outcome ?? "engine-error", ...(row.pr != null && laneRes?.pr == null ? { pr: row.pr } : {}), ...(row.detail && !laneRes?.detail ? { detail: row.detail } : {}), ...(row.code && !laneRes?.code ? { code: row.code } : {}), ...(row.placement ? { placement: row.placement } : {}) };
      console.log(`issue #${issue} → ${out.terminalReason}`);
      return report(out);
    } else if (!placed) console.log(`placement: local (${exec ? `execution mode ${exec.mode}` : "no execution configured"})`);
  }
  const runIssueFn = deps.runIssue ?? runIssue;
  const agentId = `cli_${sanitizeLeaseHost(hostname())}_${process.pid}`;
  // Injectable for tests (forge#2175) — defaults to the real ~/.forge/runs dir.
  const dir = deps.dir ?? runDir();
  migrateRunLogs(dir); // #4432: split legacy per-issue logs by repo (best effort, never throws)
  // #4432: the run log is keyed by repo + issue. The core path needs the repo anyway; the full path tries once per
  // backoff step without waiting (engine.mjs resolves it again itself), and an unresolved repo keeps the legacy name.
  const logRepo = repo ?? (await resolveDefaultRepo(io, enginePath === "full" ? { sleep: async () => {} } : {}));
  // forge#2240: print the run-log path at the very start of the run, not only
  // in the non-merged completion diagnostics (formatTerminalDiagnostics prints
  // it too, but only post-completion and only for non-"merged" outcomes). A
  // caller tailing this process's stdout should be able to find the run-log
  // to inspect immediately, without waiting for the run to finish.
  console.log(`run-log: ${runLogPath(dir, issue, logRepo)}`);
  // forge#2240: phase-boundary progress lines — the only stdout emitted
  // during the run itself. `runIssue()`'s `onProgress` callback defaults to a
  // no-op, so this is purely additive; engine.mjs never calls console.log
  // directly (keeps it injectable/testable — see its onProgress param doc).
  const onProgress = (e) => {
    if (e.event === "phase_enter") console.log(`→ phase ${e.phase} started`);
    else if (e.event === "phase_exit" && e.status === "committed") console.log(`✓ phase ${e.phase} committed`);
    else if (e.event === "phase_exit" && e.status === "blocked") console.log(`✗ phase ${e.phase} blocked: ${e.detail ?? "no detail"}`);
    // forge#2524: session-limit pause — the engine is waiting in-process
    // until the reported reset time before retrying this same phase, rather
    // than terminating. Distinct glyph from the exit/blocked lines above so
    // an operator tailing this stdout can tell "still alive, just waiting"
    // from "phase actually failed".
    else if (e.event === "phase_paused") console.log(`⏸ phase ${e.phase} paused: ${e.detail ?? "session limit"}`);
  };
  if (enginePath !== "full") {
    // Core work-on (lean): one builder session, one reviewer, GitHub as the register.
    const leanRepo = logRepo;
    if (!leanRepo) throw new Error(USER_ERRORS.noRepo);
    const { runCore } = deps.leanModule ?? (await import("./lean/lean.mjs"));
    const leanIo = deps.leanIo ?? (await import("./lean/effects.mjs")).makeLeanIo({ repo: leanRepo });
    // #4121: a batch lane reports its result through --result-file (written atomically, also for a thrown run).
    // #4179: SIGTERM/SIGINT run the lane's teardown (ledger, checkpoint, worktree, lease), report deferred run.interrupted, exit 128+signo.
    let teardown = null, interrupted = false;
    const on = deps.processOn ?? ((s, f) => process.on(s, f)), off = deps.processOff ?? ((s, f) => process.removeListener(s, f));
    const exit = deps.exit ?? ((c) => process.exit(c));
    const SIGNO = { SIGINT: 2, SIGTERM: 15 };
    const handlers = Object.fromEntries(Object.keys(SIGNO).map((sig) => [sig, async () => {
      if (interrupted) return;
      interrupted = true;
      let r = null;
      // #6081: a teardown that hangs (a builder child that ignores SIGTERM, a blocked git call) must not leave the lane alive after the operator stop:
      // bounded, then the lane reports and exits anyway.
      const bound = Number(deps.teardownMs ?? process.env.FORGEDOCK_TEARDOWN_MS) > 0 ? Number(deps.teardownMs ?? process.env.FORGEDOCK_TEARDOWN_MS) : 30000;
      let timer;
      try { r = teardown ? await Promise.race([teardown(sig), new Promise((res) => { timer = setTimeout(() => res(null), bound); })]) : null; } catch { r = null; }
      clearTimeout(timer);
      try { report({ ...(r ?? {}), terminalReason: "deferred", code: OUTCOME_CODES.RUN_INTERRUPTED, detail: r?.detail ?? `interrupted by ${sig}` }); } catch { /* exit anyway */ }
      console.log(`issue #${issue} → deferred (interrupted by ${sig})`);
      exit(128 + SIGNO[sig]);
    }]));
    for (const [sig, f] of Object.entries(handlers)) on(sig, f);
    const env = deps.env ?? process.env;
    let lres;
    // #5991: on the batch's own host a lease of another batch that no longer owns the issue is taken over at once; a sandbox has no batch dir, so it is unknown there
    const liveBatches = env.FORGEDOCK_BATCH_ID ? await import("./lean/batch.mjs").then((bm) => { const root = bm.batchRoot(env); return (n) => (bm.listBatches(root).includes(env.FORGEDOCK_BATCH_ID) ? bm.batchesOwning(root, leanRepo, n, { exceptId: env.FORGEDOCK_BATCH_ID }).filter((b) => !b.cancelled).map((b) => b.id) : null); }).catch(() => null) : null;
    try {
      lres = await runCore({ issue, repo: leanRepo, deferPostRun: true, ...(adopt ? { adopt: true } : {}), ...(forceClaim ? { forceClaim } : {}), ...(lane ? { lane } : {}), laneOverride, branches: readBranches(), cwd: process.cwd(), dir, io: leanIo, path: enginePath, onProgress,
      ...(rotatorKind({ execution: readExecution(process.cwd()), env }) ? { accountRotator: rotatorKind({ execution: readExecution(process.cwd()), env }) } : {}), // #5094, #5205: detected
      onTeardown: (fn) => { teardown = fn; }, ...(env.FORGEDOCK_BATCH_ID ? { batchId: env.FORGEDOCK_BATCH_ID } : {}), ...(liveBatches ? { liveBatches } : {}), ...(placement ? { placement } : {}), ...(placement?.where === "remote" && !argv.includes("--no-prefilter") ? { prefilter: await makeLanePrefilter({ argv, repo: leanRepo, cwd: process.cwd(), io: leanIo, branches: readBranches(), northstar: readNorthstarConfig() }) } : {}), ...(recover ? { recover } : {}), ...(plan ? { plan: true } : {}), ...(planned ? { planned } : {}), ...(stackedOn ? { stackedOn } : {}), ...(stackedOn ? { stackedOn } : {}),
      emitTelemetry: deps.emitTelemetry ?? composeEmit(makeEmitTelemetry({ repo: leanRepo }), makeEventEmitter({ repo: leanRepo, config: readEvents() }).emit),
      admission: readAdmission(), heavy: readHeavy(), ...readCoreLimits(), issueCaps: issueCapsOf(readOrchestration()), ...readEnvConfig(), ...(readMergeWait() ? { mergeWait: readMergeWait() } : {}), ...(readConformanceMode() ? { conformance: readConformanceMode() } : {}), ...(readConformanceKinds() ? { conformanceKinds: readConformanceKinds() } : {}), ...(readConformanceMutation() ? { conformanceMutation: "report" } : {}), ...(readFlowMode() ? { flowMode: readFlowMode() } : {}), ...readFlowKilled(process.cwd(), leanRepo), ...(readContextPack() ? { contextPack: readContextPack() } : {}), ...(readSiblingDedupe() ? { siblingDedupe: readSiblingDedupe() } : {}), ...(readSequenceVersioned() ? { sequenceVersioned: readSequenceVersioned() } : {}), ...(readSharedSurfaces() ? { sharedSurfaces: readSharedSurfaces() } : {}), ...(readReviewIncomplete() ? { reviewIncomplete: readReviewIncomplete() } : {}), ...readReviewCoverage(), ...(readLaneInstructions() ? { laneInstructions: readLaneInstructions() } : {}), ...(readReproTest() ? { reproTest: readReproTest() } : {}), ...(readReproQuality() ? { reproQuality: readReproQuality() } : {}), ...(readExplore() ? { explore: readExplore() } : {}), ...(readExperiment() ? { experiment: readExperiment() } : {}), light: readLight(), laneMode: readLaneMode(), ...readThinOptions(), ...(readCloseParent() ? { closeParent: true } : {}), ...(readMaxRequirements() ? { maxRequirements: readMaxRequirements() } : {}), ...(readOrchestration().mergeTrain === "on" ? { mergeTrain: "on" } : {}), ...(readReviewTrigger() ? { reviewTrigger: readReviewTrigger() } : {}), ...(readVerify() ? { verify: readVerify() } : {}), ...readPrecheckOptions(), ...(model ? { builderModel: model } : {}), ...(readLeanSetting("reviewer_model") ? { reviewerModel: readLeanSetting("reviewer_model") } : {}), ...(readFixModel() ? { fixModel: readFixModel() } : {}), ...readApiRoles(), ...(readBuilderRouting() ? { builderRouting: readBuilderRouting() } : {}), ...(readVerifier() ? { verifier: readVerifier() } : {}), ...(readHostCaps() ? { hostCaps: readHostCaps() } : {}), hostFallback: readHostFallback(), ...readRelayCaps(), ...(readSequenceRegenerate() ? { sequenceRegenerate: readSequenceRegenerate() } : {}), ...(readBaseMerge() ? { baseMerge: readBaseMerge() } : {}), ...(readFollowupsDefaultMilestone() ? { followupsDefaultMilestone: readFollowupsDefaultMilestone() } : {}), ...(readFollowupsRollupLabel() ? { followupsRollupLabel: readFollowupsRollupLabel() } : {}), ...readOrchestrateTargets(), ...(readCiFailFast() ? { ci: { fail_fast: readCiFailFast() } } : {}), ...(Number.isInteger(Number(readLeanSetting("contract_max_corrections"))) && Number(readLeanSetting("contract_max_corrections")) >= 1 ? { contractMaxCorrections: Number(readLeanSetting("contract_max_corrections")) } : {}), ...(Number.isInteger(Number(readLeanSetting("review_max_resumes"))) && Number(readLeanSetting("review_max_resumes")) >= 1 ? { reviewMaxResumes: Number(readLeanSetting("review_max_resumes")) } : {}) });
    } catch (e) { if (!interrupted) report({ terminalReason: "engine-error", detail: String(e?.message ?? e).slice(0, 500) }); throw e; }
    finally { if (!interrupted) for (const [sig, f] of Object.entries(handlers)) off(sig, f); }
    if (interrupted) return lres; // the signal handler reported and exits
    report(lres);
    if (lres.code === "host.busy") { console.log(`issue #${issue} → deferred (${lres.detail})`); return lres; }
    if (lres.terminalReason === "lane-refused") { console.log(`issue #${issue} → lane-refused ${lres.code} (${lres.detail})`); return lres; }
    console.log(`issue #${issue} → ${lres.terminalReason}`);
    if (!["merged", "invalid"].includes(lres.terminalReason)) console.log(lres.detail ?? "");
    try { await lres.postRun?.(); } catch { /* #5437: recorded as POSTRUN_FAILED, never the outcome */ }
    return lres;
  }
  const res = await runIssueFn({ issue, dir, agentId, lane, io,
    ...(repo ? { repo } : {}),
    runner: (await import("./runner.mjs")).runCommand, now: () => Date.now(),
    onProgress,
    // forge#3835: phase_attempt / run_terminal records reach GitHub so `forgedock stats` works from any machine.
    emitTelemetry: deps.emitTelemetry ?? makeEmitTelemetry({ repo }),
    // Only forwarded when explicitly provided — omitting them preserves
    // runIssue's/runner.mjs's existing defaults (forge#2028).
    ...(backend ? { backend } : {}),
    ...(model ? { model } : {}),
    ...(readCiPendingMaxMinutes() ? { ciPendingMaxMinutes: readCiPendingMaxMinutes() } : {}),
    ...(retry ? { retry: true } : {}),
    ...(waitLease ? { waitLease: true } : {}) });
  console.log(`issue #${issue} → ${res.terminalReason}`);
  if (res.terminalReason === "deferred") {
    // forge#3574: say WHY (holder + expiry); the empty-log diagnostics add nothing.
    console.log(res.detail ?? "run deferred: another holder owns the lease");
    return res;
  }
  if (res.terminalReason === "not-retryable") {
    console.log(res.detail ?? "run is not retryable");
    return res;
  }
  // forge#3932: refused before any state write (open or unreadable **Depends on**); nothing ran.
  if (res.terminalReason === "dependency-open" || res.terminalReason === "dependency-unreadable" || res.code === "path.switch_conflict") {
    console.log(res.detail ?? "run refused: dependency check");
    return res;
  }
  // forge#2175: a non-success termination previously printed nothing beyond
  // the bare reason above — the actual failing phase/attempt/reason was only
  // recoverable by manually reading ~/.forge/runs/{issue}.jsonl and then the
  // engine source. Print it here instead, reconstructed from the same
  // run-log runIssue() just wrote. Skipped for "merged" (the success case)
  // to avoid regressing/cluttering the existing happy-path output.
  if (res.terminalReason !== "merged") {
    console.log(formatTerminalDiagnostics(dir, issue, logRepo));
  } else {
    // forge#2399: formatTerminalDiagnostics() (and its phase/reason/state
    // block) intentionally stays gated to non-merged outcomes above, but the
    // aggregate token-usage total should print for "total tokens per run" to
    // hold on the common success case too — surface just the usage line here
    // rather than the full diagnostic block.
    try {
      const usageLine = formatUsageLine(aggregateUsage(readLog(dir, issue, { repo: logRepo })));
      if (usageLine) console.log(usageLine);
    } catch {
      // Corrupt/unreadable log — degrade silently, same as formatTerminalDiagnostics.
    }
  }
  return res;
}

/**
 * `forgedock resume-stalled [--dry-run] [--lane <lane>] [--repo <owner/repo>]`
 *
 * Enumerates all open issues carrying non-terminal workflow labels, reads each
 * issue's FORGE:STATE block via the projector, identifies those with an expired
 * lease (stalled), and re-dispatches them through the existing run-issue path.
 *
 * Flags:
 *   --dry-run   Print the stalled list and exit 0 without dispatching anything.
 *   --lane      Optional lane assertion passed to run-issue. Omit it to let each issue's lane be worked out from
 *               its milestone (#4125); the default branch is refused.
 *   --repo      GitHub repo (owner/repo). Must match the repo `gh` resolves by default
 *               (the cwd git remote) — cross-repo dispatch is refused (forge#1593),
 *               since state reads/writes are cwd-scoped and would otherwise silently
 *               target the wrong repo. Omit --repo to operate on the cwd-resolved repo.
 *
 * Per-issue dispatch failures are caught and isolated — one issue's engine error
 * (e.g. NO_API_KEY/NO_SDK or any other uncaught phase error from runIssue) does
 * not abort dispatch of the remaining stalled issues in the batch. Failures are
 * recorded in the returned `failed` array; the caller decides how to surface them.
 *
 * @param {string[]} argv
 * @param {{io?: {gh: Function}, dispatch?: (argv: string[]) => Promise<any>}} [deps]
 *   Injectable for tests — defaults to real `gh`/`git` (makeIo()) and the real
 *   `runFromCli` dispatcher.
 */
export async function resumeStalledFromCli(argv, deps = {}) {
  const dryRun = argv.includes("--dry-run");
  const lane   = flag(argv, "--lane");
  if (argv.includes("--lane") && (!lane || lane.startsWith("--"))) throw new Error("--lane requires a value: staging or milestone/<slug>");
  const repo   = flag(argv, "--repo");

  const io = deps.io ?? makeIo();
  await assertRepoMatchesCwd(io, repo, { sleep: deps.sleep });
  await assertLaneNotDefault(io, lane, repo);
  const dispatch = deps.dispatch ?? runFromCli;
  const projector = makeProjector(io, { repo: repo ?? undefined });
  const now = Date.now();

  // Collect candidate issue numbers from all non-terminal workflow labels
  // (ACTIVE_WORKFLOW_LABELS — shared with countEngineActivity() so both
  // surfaces agree on what "in-flight" means).
  const repoFlag = repo ? ["--repo", repo] : [];
  const issueSet = new Set();

  for (const label of ACTIVE_WORKFLOW_LABELS) {
    try {
      const out = await io.gh([
        "issue", "list",
        ...repoFlag,
        "--state", "open",
        "--label", label,
        "--limit", "100",
        "--json", "number",
      ]);
      const items = JSON.parse(out);
      for (const { number } of items) issueSet.add(number);
    } catch {
      // gh may return non-zero when no issues match — treat as empty.
    }
  }

  if (issueSet.size === 0) {
    console.log("resume-stalled: no in-flight issues found.");
    return { stalled: [], dispatched: [], failed: [] };
  }

  const candidates = [...issueSet];
  const stalled = await scanStalls(candidates, projector, now);

  if (stalled.length === 0) {
    console.log("resume-stalled: all in-flight issues have active leases — nothing stalled.");
    return { stalled: [], dispatched: [], failed: [] };
  }

  console.log(`resume-stalled: ${stalled.length} stalled issue(s) found: ${stalled.map((n) => `#${n}`).join(", ")}`);

  if (dryRun) {
    console.log("resume-stalled: --dry-run — not dispatching.");
    return { stalled, dispatched: [], failed: [] };
  }

  const dispatched = [];
  const failed = [];
  for (const issue of stalled) {
    console.log(`resume-stalled: dispatching #${issue} …`);
    try {
      await dispatch([String(issue), ...(lane ? ["--lane", lane] : []), ...(repo ? ["--repo", repo] : [])]);
      dispatched.push(issue);
    } catch (err) {
      const message = err?.message ?? String(err);
      console.error(`resume-stalled: #${issue} failed: ${message}`);
      failed.push({ issue, error: message });
    }
  }

  if (failed.length > 0) {
    console.log(
      `resume-stalled: ${dispatched.length} dispatched, ${failed.length} failed: ` +
        `${failed.map((f) => `#${f.issue}`).join(", ")}`,
    );
  }

  return { stalled, dispatched, failed };
}

function flag(argv, name) { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; }

/**
 * `forgedock orchestrate <issue...> [--parallel K] [--lane L] [--lane-override] [--repo owner/repo] [--no-prefilter]`
 * `forgedock orchestrate --resume <batch-id> [issue...]` · `forgedock orchestrate --set-parallel <batch-id> <K>` · `forgedock orchestrate --add <batch-id> <issue...>`
 * `forgedock orchestrate --cancel <batch-id>`
 * Runs core work-on per issue with K concurrency (default 3), honouring `Depends on` / `Blocked by` among the given issues.
 * A `dependency-open` issue is requeued behind its dependency; a `decomposed` one adds its sub-issues (#4124).
 * The already-fixed pre-filter (#4123) runs before each lane unless `--no-prefilter`. Every start, requeues included, first
 * checks GitHub (#4481, `makeDispatchCheck`): a closed issue or a merged `feat/issue-N-lean` PR ends the row without a lane.
 * Declared acceptance probes (#4399, `lean/probe.mjs`) are swept once at batch start unless `--no-probes`.
 * Each issue gets its own lane, worked out from its milestone (#4125); `--lane` is an assertion checked per issue (a
 * mismatch ends `lane-refused`). Dependency edges between lanes are printed before any lane starts. Prints a summary table.
 * Durable (#4121): the batch is kept in `~/.forge/batches/<id>/` and each lane is a detached `run-issue` process, so
 * `--resume <id>` continues after the dispatcher dies, re-adopting live lanes. `deferred` lanes are requeued by code,
 * forge.yaml `orchestration.breaker` ({errors, window_min}, default 3 in 30) stops admissions on an engine-error
 * burst, and `--set-parallel <id> K` changes K of a running batch.
 * `--set-max-remote <id> N` and `--set-placement <id> remote|hybrid|local` (#5138) change its execution live (live-execution.mjs).
 * Maintenance budget (#4197), only with forge.yaml `maintenance.enabled: true` (or `deps.maintenance`): open issues carrying
 * a `maintenance.labels` label join the batch, each issue is classified from its labels (maintenance; `priority:P<n>`,
 * unlabelled = P2) and admission reserves `maintenance.share` of lane starts for maintenance (`when_idle` drains the rest).
 * Host lane registry (#4191): every lane takes a slot in `~/.forge/sched/` (or `FORGEDOCK_SCHED_DIR`), capped host-wide by
 * `forgedock sched cap N` or forge.yaml `orchestration.global_parallel`; each issue's priority comes from its
 * `priority:P<n>` / `P<n>` labels (unlabelled = P2), read in the same gh call as its body.
 * Host scheduler (#4192): the batch runs in the `forgedock schedd` daemon (auto-spawned, `lean/schedd.mjs`), one process
 * for every batch on the host. This command submits it and streams the rows; Ctrl-C detaches and the batch keeps
 * running; `--resume <id>` reattaches (or replays the report of a finished batch); `--set-parallel` goes through the
 * daemon. `--foreground` or `FORGEDOCK_SCHEDD=0` runs the batch in this process as before (also for injected test deps).
 * `--add <id> N...` (#4408) adds issues to that batch instead of starting a second one: they run under its K and DAG
 * (a running batch picks them up on its next pass, a stopped one on its next `--resume`); `--resume <id> N...` adds N too.
 * `--requeue <id> N... [--reason]` (#4550) returns a terminal issue (and the dependents skipped behind it) to pending after an operator decision.
 * #5203: it also releases a quota-paused pending issue (`paused (quota) until <ISO>`): its notBefore and the pool hold are cleared.
 * `--cancel <id>` (#4376) stops that one batch, never the shared daemon: it admits nothing more, its running local lanes get
 * SIGTERM (their teardown saves the work), remote lanes run to their result and the rest end `held`; `--resume <id>` continues it.
 */
export async function orchestrateFromCli(argv, deps = {}) {
  if (argv.includes("--adopt")) { // #5469: review, base-sync and merge a hand-built open PR of one issue: the single-issue lane in adopt mode
    const issue = argv[argv.indexOf("--adopt") + 1];
    if (!/^#?\d+$/.test(String(issue))) throw new Error(ORCH_USAGE);
    return runFromCli([String(issue).replace("#", ""), "--adopt", ...argv.filter((a, i) => ["--repo", "--lane"].includes(argv[i - 1]) || ["--repo", "--lane"].includes(a))], deps);
  }
  const inProcess = deps.inProcess || deps.leanModule || deps.laneScript || deps.batchRoot || deps.leanIo
    || argv.includes("--foreground") || process.env.FORGEDOCK_SCHEDD === "0";
  if (inProcess) return runBatch({ argv: argv.filter((a) => a !== "--foreground"), cwd: process.cwd(), env: process.env, sink: consoleSink(), deps });
  return orchestrateClient(argv, deps);
}

const formatRowLine = (r) => (r.issue == null ? `${r.outcome}: ${r.detail}` : `#${r.issue} → ${r.waiting && /^dependency #(\d+) /.test(r.detail ?? "") ? `waiting on #${/^dependency #(\d+) /.exec(r.detail)[1]}` : r.outcome}${r.detail && r.outcome !== "merged" ? ` (${r.detail})` : ""}`);
const consoleSink = () => ({ batch: () => {}, row: (r) => console.log(formatRowLine(r)), line: (t) => console.log(t) });

/** forge.yaml `orchestration.env_passthrough` / `path_exclude` (comma-separated) and `execution.token_env` (#4691): what the pinned env keeps beyond the allowlist. */
function readPinnedEnvConfig(cwd) {
  try {
    const y = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"));
    const list = (v) => String(v ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    const tok = String(y?.execution?.token_env ?? "").trim();
    return { passthrough: [...list(y?.orchestration?.env_passthrough), ...(/^[A-Za-z_][A-Za-z0-9_]*$/.test(tok) ? [tok] : [])], pathExclude: list(y?.orchestration?.path_exclude) };
  } catch { return { passthrough: [], pathExclude: [] }; }
}

/** `--show-env <id>` (secrets redacted), `--set-env <id> KEY=VAL`, `--unset-env <id> KEY` (#4691): edits the batch's pinned env in plan.json; newly launched lanes read it. */
async function envBatch({ argv, root, print = (l) => console.log(l) }) {
  const op = ["--show-env", "--set-env", "--unset-env"].find((f) => argv.includes(f));
  const i = argv.indexOf(op), id = argv[i + 1], arg = argv[i + 2];
  if (!id || id.startsWith("--") || (op !== "--show-env" && !arg)) throw new Error(ORCH_USAGE);
  const batchMod = await import("./lean/batch.mjs"), { redactEnv } = await import("./lean/schedd.mjs");
  if (op === "--set-env" && batchMod.SECRET_ENV.test(arg.split("=")[0])) throw new Error(`--set-env: ${arg.split("=")[0]} looks like a secret and is never stored in batch state; set it in the daemon's environment (or keychain) instead`);
  const b = batchMod.openBatch(root, id);
  const plan = b.readPlan();
  if (!plan) throw new Error(`no batch ${id} in ${root}`);
  if (op === "--show-env") {
    const env = redactEnv(plan.env);
    print(plan.env ? Object.entries(env).sort(([a], [c]) => (a < c ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join("\n") : `batch ${id}: pins no env (its lanes use the daemon's)`);
    return { ok: true, batch: id, env };
  }
  const env = { ...(plan.env ?? {}) };
  if (op === "--set-env") {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(arg);
    if (!m) throw new Error("--set-env needs KEY=VAL");
    env[m[1]] = m[2];
    print(`batch ${id}: set ${m[1]} (applies to newly launched lanes)`);
  } else {
    delete env[arg];
    print(`batch ${id}: unset ${arg} (applies to newly launched lanes)`);
  }
  b.writePlan({ ...plan, env });
  return { ok: true, batch: id };
}

const ORCH_USAGE = "usage: forgedock orchestrate <issue...> | --select <query> [--parallel K] [--lane L] [--lane-override] [--force <reason>] [--repo owner/repo] [--auto-children off|decomposed|epic|all] [--epic N] | --resume <id> [issue...] | --set-parallel <id> <K> | --set-max-remote <id> <N> | --set-placement <id> remote|hybrid|local | --clear-breaker <id> | --status <id> | --add <id> <issue...> | --requeue <id> <issue...> [--reason <text>] | --cancel <id> [--stop-remote] | --hold <id> --all [--for 2h] [--reason T] (sugar for --pause) | --stop <id> <issue...> [--reason <text>] (hold + end the running lane, remote sandbox too) | --hold <id> <issue...> [--for <4h|30m|1d>] [--reason <text>] | --pause <id> [--for <4h|30m|1d>] --reason <text> | --unpause <id> | --gc-orphans | --adopt <issue> [--repo owner/repo] [--lane L] | --release <id> <issue...> | --show-env <id> | --set-env <id> KEY=VAL | --unset-env <id> KEY";
const ORCH_VALUED = ["--parallel", "--lane", "--repo", "--model", "--prefilter-model", "--reason", "--force", "--auto-children", "--epic", "--for", "--ttl", "--select"];
const issuesOf = (argv) => {
  const issues = [];
  for (let i = 0; i < argv.length; i++) {
    if (ORCH_VALUED.includes(argv[i])) { i++; continue; }
    if (/^#?\d+$/.test(argv[i])) issues.push(parseInt(argv[i].replace("#", ""), 10));
  }
  return issues;
};
/**
 * #5978: `--status <id>`: the coverage of a selector batch: running + queued + backing-off + waiting on deps + human-blocked = the open
 * issues its selector matches; `unscheduled` is 0 when the order is healthy. A batch without a selector reports its own counts.
 */
/** #6008: writes/clears the `suspend` marker on an issue's FORGE:STATE: the lane re-reads it before push and merge and stops renewing under it. */
const suspendMarker = (projector, batchId) => async (n, on, reason) => {
  const cur = (await projector.readState(n)) ?? {};
  const { parkedFromSuspend } = await import("./lean/parked.mjs"); // #6205: the typed park rides on FORGE:STATE next to the legacy marker
  if (on && cur.suspend?.reason === reason && cur.suspend.batch === batchId) return; // #6996: already marked
  if (on) { const at = new Date().toISOString(); await projector.writeState(n, { ...cur, suspend: { reason, batch: batchId, at }, parked: parkedFromSuspend(reason, at) }); }
  else if (cur.suspend || cur.parked) { const { suspend: _s, parked: _p, ...rest } = cur; await projector.writeState(n, rest); }
};
/** #6575: asks a lane the dispatcher must stop (halt, handover) to commit and push a WIP checkpoint: a `checkpoint` request on its FORGE:STATE, which the lane acts on at its next lease renewal. */
const checkpointMarker = (projector, batchId) => async (n) => {
  const cur = (await projector.readState(n)) ?? {};
  await projector.writeState(n, { ...cur, checkpoint: { reason: "dispatcher stop", batch: batchId, at: new Date().toISOString() } });
};
async function statusBatch({ id, root, io, print = (l) => console.log(l) }) {
  const batchMod = await import("./lean/batch.mjs"), { selectArgs, parseSelected, allOpenArgs, eligibility } = await import("./lean/reconcile.mjs");
  if (!id || String(id).startsWith("--")) throw new Error(ORCH_USAGE);
  const b = batchMod.openBatch(root, id), plan = b.readPlan(), st = b.store.load();
  if (!plan || !st) throw new Error(`no batch ${id} in ${root}`);
  const kept = b.keptSandboxes(!b.readReport() && b.lastProgressMs() !== null && Date.now() - b.lastProgressMs() <= 10 * 60000); // #6008: a batch with no progress for 10 min has no dispatcher
  const showKept = () => { if (kept.length) print(`kept sandboxes (${kept.length}): ${kept.map((k) => `#${k.issue} age ${Math.round((k.ageMs ?? 0) / 60000)}m phase ${k.phase ?? "?"}`).join(", ")}`); };
  showKept();
  { const { pauseIdleLines } = await import("./lean/batch-health.mjs"); for (const l of pauseIdleLines(b)) print(l); } // #6696: PAUSED / runner idle since, explicitly
  { const { failedUpgradeLines } = await import("./lean/engine-skew.mjs"); for (const l of failedUpgradeLines(st.staleAgents)) print(l); const all = allStaleLine(st.staleAgents, st.agentsTotal); if (all) print(all); } // #6399, #6537
  const { laneStageLines, quietMinOf } = await import("./lean/stage.mjs");
  const stageLines = () => { for (const l of laneStageLines(st, { quietMin: quietMinOf() })) print(`  ${l}`); }; // #6245: per running lane `#N <sub-phase> for Xm (last activity Ys ago)`
  const select = flag(plan.argv ?? [], "--select");
  if (!select) { print(`batch ${id}: no selector (a fixed list); ${(st.pending ?? []).length} pending, ${Object.keys(st.running ?? {}).length} running`); stageLines(); return { ok: true, batch: id, unscheduled: [] }; }
  const open = parseSelected(await io.gh(selectArgs(plan.repo, select)));
  if (!open) throw new Error(`cannot read the issues matching '${select}'`);
  const c = batchMod.coverage({ state: st, open });
  const n = (k) => c[k].length;
  if (open.excluded?.heldNumbers?.length) { const { holdReport, holdReportLines, holdsAutoExpire } = await import("./lean/hold.mjs"); for (const l of holdReportLines(await holdReport(open.excluded.heldNumbers, (a) => io.gh(a[0] === "api" ? a : [...a, "-R", plan.repo]), { repo: plan.repo }), { autoExpire: holdsAutoExpire(plan.cwd) })) print(l); } // #6682: expired / ownerless holds
  const ex = open.excluded; if (ex && (ex.held || ex.waitingDependency || ex.invalid || ex.merged)) print(`excluded by the selector: ${ex.held} held (forge:hold), ${ex.waitingDependency} workflow:waiting-dependency, ${ex.invalid} workflow:invalid${ex.merged ? `, ${ex.merged} merged awaiting release (workflow:merged)` : ""}`); // #6682, #6973
  print(`batch ${id} selector '${select}': ${open.length} matching open = ${n("running")} running + ${n("claimed")} claimed + ${n("queued")} queued + ${n("backingOff")} backing-off + ${n("waitingDeps")} waiting on deps + ${n("humanBlocked")} human-blocked + ${n("unscheduled")} unscheduled`);
  if (c.humanBlocked.length) print(`human-blocked: ${c.humanBlocked.map((x) => `#${x} (${c.reasons?.[x] ?? "needs a human"})`).join(", ")}; \`--requeue\` or \`--release\` lifts it`);
  for (const x of c.claimed) print(`  #${x}: ${c.reasons[x]}`); // #6799
  stageLines();
  print(c.unscheduled.length ? `UNSCHEDULED (${c.unscheduled.length}): ${c.unscheduled.map((x) => `#${x}`).join(", ")}` : "unscheduled: 0 (healthy)");
  for (const x of c.unscheduled) print(`  #${x}: ${c.reasons?.[x] ?? "unscheduled"}`);
  // #6666: DRAINED (nothing workable left, distinct from a stall) and why the other open issues are not eligible
  const workable = n("running") + n("queued") + n("backingOff") + n("waitingDeps") + n("unscheduled");
  let elig = null;
  try { elig = eligibility(await io.gh(allOpenArgs(plan.repo)), open.map((o) => o.number)); } catch { elig = null; }
  const drained = workable === 0;
  if (drained) {
    const at = b.lastProgressMs();
    print(`DRAINED${at ? ` at ${new Date(at).toISOString()}` : ""}: 0 eligible remain in the batch (not a stall)${elig?.total ? `; ${elig.total} open issues excluded by the selector` : ""}`);
  }
  if (elig?.total) {
    const parts = Object.entries(elig.groups).sort((a, z) => z[1].length - a[1].length).map(([k, v]) => `${k} ${v.length}`);
    print(`open outside the batch (${elig.total}): ${parts.join(", ")}`);
    for (const e of elig.epicHints) print(`  epic #${e}: all children closed, close or verify?`);
    if (elig.promotion.length) print(`  ${elig.promotion.length} awaiting-promotion issue(s) close on next promotion`);
  }
  return { ok: true, batch: id, coverage: c, unscheduled: c.unscheduled, kept, drained, eligibility: elig };
}
/** #5978: the runner's reconcile seam for a `--select` batch: the gh search, the agent/lane-image version, the base sha, the lane-merge step (#6973: labels workflow:merged, never closes). */
export async function makeReconcile({ select, repo, leanIo, orch, lane, argv, cwd = process.cwd(), pollGh = leanIo.gh }) {
  const { holdsAutoExpire, listHolds, staleHolds, staleHoldLines } = await import("./lean/hold.mjs");
  const { selectArgs, parseSelected, RECONCILE_MS } = await import("./lean/reconcile.mjs");
  const rollup = Number.parseInt(process.env.FORGE_POSTDEPLOY_ROLLUP ?? "", 10) > 0 ? Number.parseInt(process.env.FORGE_POSTDEPLOY_ROLLUP, 10) : null;
  return {
    everyMs: RECONCILE_MS,
    repo, // #6843: hold records are checked against the forge:hold label time (gh api path)
    list: async () => parseSelected(await pollGh(selectArgs(repo, select))),
    gh: (args) => execFileSync("gh", args[0] === "api" ? args : [...args, "-R", repo], { encoding: "utf-8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] }), // #6682: sync gh for releasing expired holds
    autoExpire: () => holdsAutoExpire(cwd), // #7073: read on each pass, so a forge.yaml edit applies without a restart
    staleHolds: async (now) => staleHoldLines(staleHolds(await listHolds(pollGh, { repo, now }), { now }), { now }), // #7073
    version: () => `${ENGINE_VERSION}|${process.env.FORGE_LANE_IMAGE ?? ""}`,
    base: async () => { try { return String(await pollGh(["api", `repos/${repo}/commits/${lane || flag(argv, "--lane") || "staging"}`, "--jq", ".sha"])).trim() || null; } catch { return null; } },
    closeIssue: async (n, { lane: l, row }) => {
      const acc = await (await import("./lean/acceptance.mjs")).closeGuard({ io: leanIo, repo, issue: n }); // #6493
      if (!acc.ok) throw new Error(`feature acceptance holds epic #${n} open: ${acc.reasons.join("; ")}`);
      // #6764: the lane already decided to keep this issue open (FORGE:TRACKED "Left open", or an awaiting label); closing it here would contradict that comment. Resolves, so closeOnce does not retry.
      const held = await leanIo.gh(["issue", "view", String(n), "-R", repo, "--json", "comments,labels"]).then((o) => JSON.parse(String(o) || "{}"), () => null);
      if (held && (await import("./lean/conformance.mjs")).laneKeptOpen(held)) return;
      // #6765: closed as merged only when the linked PR is MERGED into the lane; otherwise the issue stays open with a TRACKED note naming the PR.
      let pr = Number.isInteger(row?.pr) ? row.pr : null;
      let found = null;
      if (!pr) { // a row without its PR number (e.g. a train event): the lane branch's newest PR decides; a failed read leaves the close as before
        const prs = await leanIo.gh(["pr", "list", "-R", repo, "--head", `feat/issue-${n}-lean`, "--state", "all", "--json", "number,state,baseRefName"]).then((o) => JSON.parse(String(o) || "[]")).catch(() => []);
        const mine = Array.isArray(prs) ? prs.filter((x) => Number.isInteger(x?.number)) : [];
        if (mine.length && !mine.some((x) => x.state === "MERGED" && (!x.baseRefName || x.baseRefName === l))) { found = mine.sort((x, y) => y.number - x.number)[0]; pr = found.number; }
      }
      if (pr) {
        const v = found ?? await leanIo.gh(["pr", "view", String(pr), "-R", repo, "--json", "state,baseRefName"]).then((o) => JSON.parse(String(o) || "{}"), () => null);
        if (v?.state && (v.state !== "MERGED" || (v.baseRefName && v.baseRefName !== l))) {
          const mark = `<!-- FORGE:TRACKED -->\n## Left open: PR #${pr} not merged\nThe batch saw this lane as merged, but PR #${pr} is ${v.state}${v.baseRefName ? ` (base \`${v.baseRefName}\`)` : ""}, not merged into \`${l}\`. The issue stays open until it is.`;
          if (!(held?.comments ?? []).some((x) => String(x?.body ?? "").includes(`Left open: PR #${pr} not merged`))) await leanIo.gh(["issue", "comment", String(n), "-R", repo, "--body", mark]);
          return;
        }
      }
      // #6973: a lane is never the default branch, so a lane merge is not live: the issue is not closed here. It keeps workflow:merged
      // (ensured, in case the lane ended before labelling) and the live reconcile closes it once the fix is in the live SHA and verified.
      await leanIo.gh(["issue", "edit", String(n), "-R", repo, "--add-label", "workflow:merged"]);
      if (rollup) await leanIo.gh(["issue", "comment", String(rollup), "-R", repo, "--body", `#${n} merged into \`${l}\`: its post-deploy checks are folded into this release checklist.`]);
      return { closed: false, awaitingRelease: l };
    },
  };
}
/** #5471: the reason of `--force <reason>` (null when absent or valueless): lifts the cross-batch ownership skip. */
/** #4469: the operands among `tokens` (`--add`/`--resume` extras): no flags, and no value of a valued flag (`--parallel 5` is not issue #5). */
const operandsOf = (tokens) => {
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    if (ORCH_VALUED.includes(tokens[i])) { i++; continue; }
    if (!String(tokens[i]).startsWith("--")) out.push(tokens[i]);
  }
  return out;
};
const parallelOf = (argv) => {
  const parallel = flag(argv, "--parallel") == null ? 3 : parseInt(flag(argv, "--parallel"), 10);
  if (!Number.isInteger(parallel) || parallel < 1) throw new Error("--parallel must be a positive integer");
  return parallel;
};

/**
 * #4773: the `Blocked by` / `Depends on` edges the added issues imply: declaration lines of a trusted body whose target is still open
 * (a closed or unreadable target is a no-op, the scheduler skips it too). @returns {{from:number,to:number}[]}
 */
async function addedEdges({ added, records, io, repo, deps = new Map() }) {
  const edges = [], seen = new Map();
  for (const n of added) {
    const rec = records.get(n);
    if (!rec || !bodyTrusted(rec)) continue;
    for (const d of parseDependsOn(rec.body, n)) {
      if (!seen.has(d)) {
        let st = null;
        try { const j = JSON.parse(await io.gh(["issue", "view", String(d), ...(repo ? ["-R", repo] : []), "--json", "state,labels,body"])); st = isTrackerLabels(j?.labels) ? "TRACKER" : j?.state ?? null; deps.set(d, j?.body ?? ""); } catch { st = null; } // #6658: a tracker is no edge
        seen.set(d, st);
      }
      if (seen.get(d) === "OPEN") edges.push({ from: n, to: d });
    }
  }
  return edges;
}

/**
 * #4408: add `tokens` to batch `id`. Not a plain integer: skipped; not OPEN on the batch's repo (`gh issue view --json
 * state`): skipped `closed` (`unreadable` when the read fails); the rest go to the batch's `add` file, through the daemon
 * when `viaDaemon(issues)` answers (non-null), else written here (batch.mjs `addIssues` skips issues already in the batch).
 */
/** #5000: what happened to the batch after an add/requeue; never implies a run when no daemon hosts it. */
const hostedLine = (id, res) => res.reopened ? `batch ${id}: finished batch reopened and hosted by the schedd`
  : res.hosted ? `batch ${id}: hosted by the schedd; the runner picks it up on its next pass (within ~5s while lanes run; if it is finishing, the schedd re-hosts the batch)`
  : `batch ${id}: queued but NOT hosted (no schedd hosts it); run: forgedock orchestrate --resume ${id}`;

/** #5314: `--add`/`--requeue` never exit 0 with nothing scheduled: no runner hosts the batch and none was started → a non-zero exit with the reason. */
const unhostedFailure = (id, res, requireHost, result) => {
  if (requireHost && !res.hosted && !res.reopened) throw Object.assign(new Error(`batch ${id}: the issues are queued in the batch but NOTHING is scheduled: no schedd hosts it. Start the runner: forgedock orchestrate --resume ${id}`), { code: "batch.not-hosted", result });
};

/** #6765: a schedd that answers "hosted" while the batch's runner is dead (no progress for RUNNER_DEAD_MS and no lane running) must not read as success. `b` is read BEFORE the add/requeue file is written. */
const RUNNER_DEAD_MS = 30 * 60_000;
export const runnerSilence = (b, now = Date.now()) => { try { const p = b.lastProgressMs?.(); const running = Object.keys(b.store?.peek?.()?.running ?? {}).length; return p != null && running === 0 && now - p > RUNNER_DEAD_MS ? Math.round((now - p) / 60_000) : null; } catch { return null; } };
export const deadRunnerFailure = (id, res, requireHost, silentMin, result) => {
  if (requireHost && silentMin !== null && res.hosted && !res.reopened) throw Object.assign(new Error(`batch ${id}: the issues are queued but the runner looks dead (no progress for ${silentMin} min, no lane running). Resume it: forgedock orchestrate --resume ${id}`), { code: "batch.runner-dead", result });
};

async function addToBatch({ id, tokens, root, io, viaDaemon = null, requireHost = false, force = null, print = (l) => console.log(l) }) {
  const batchMod = await import("./lean/batch.mjs");
  const b = batchMod.openBatch(root, id);
  if (!b.exists()) throw new Error(`no batch ${id} in ${root}`);
  const repo = b.readPlan()?.repo ?? null;
  const skipped = [], ints = [], state = new Map(), records = new Map();
  for (const t of tokens) {
    if (/^#?\d+$/.test(String(t))) ints.push(parseInt(String(t).replace("#", ""), 10));
    else skipped.push({ issue: t, reason: "not an integer" });
  }
  for (const n of new Set(ints)) {
    let st = null;
    let v = null;
    try { v = await viewIssue(io.gh, repo, n, "state,body,author"); st = v?.state ?? null; } catch { st = null; }
    state.set(n, st); records.set(n, v);
  }
  const open = [];
  for (const n of ints) {
    const st = state.get(n);
    const owner = st === "OPEN" && !force ? batchMod.ownerOf(root, repo, n, id) : null; // #5471
    if (owner) { if (!skipped.some((x) => x.issue === n)) skipped.push({ issue: n, reason: `owned by ${owner}` }); }
    else if (st === "OPEN") open.push(n);
    else if (!skipped.some((x) => x.issue === n)) skipped.push({ issue: n, reason: st ? "closed" : "unreadable" });
  }
  if (force && open.length) { // #6742: --force admits an issue an open foreign PR claims; the marker comment lets the runner (any process) admit it, and the note names the PR
    for (const n of open) {
      const c = await openClaimingPr({ gh: io.gh, repo, issue: n });
      if (c && await recordOverride({ gh: io.gh, repo, issue: n, pr: c.pr, reason: force })) print(`forced: #${n} admitted although open PR #${c.pr} links it`);
    }
  }
  let silent = null, res = { added: [], skipped: [], requeued: [] };
  if (open.length) { // #6658: an edge set that closes a cycle is refused before anything is stored
    const bodies = new Map(), planned = await addedEdges({ added: open, records, io, repo, deps: bodies }), g = new Map();
    for (const e of planned) { g.set(e.from, [...(g.get(e.from) ?? []), e.to]); if (!g.has(e.to)) g.set(e.to, parseDependsOn(bodies.get(e.to) ?? "", e.to)); }
    const cyc = [...(await import("./lean/orchestrate.mjs")).cyclicNodes([...g.keys()], (v) => g.get(v) ?? [])];
    if (cyc.length) throw new Error(`batch ${id}: refused: the dependency edges form a cycle (${cyc.map((n) => `#${n}`).join(" -> ")} -> #${cyc[0]}); nothing was added`);
  }
  if (open.length) {
    silent = runnerSilence(b);
    res = (viaDaemon ? await viaDaemon(open) : null) ?? b.addIssues(open);
    if (res.reopened === undefined && (res.added?.length || res.requeued?.length) && b.readReport()) b.clearReport(); // #4687/#5000: no daemon: the next --resume reruns it
  }
  const out = { ok: true, batch: id, added: res.added ?? [], requeued: res.requeued ?? [], skipped: [...(res.skipped ?? []), ...skipped] };
  if (res.hosted !== undefined) { out.hosted = !!res.hosted; out.reopened = !!res.reopened; }
  out.edges = await addedEdges({ added: out.added, records, io, repo }); // #4773
  print(`batch ${id}: added ${out.added.map((n) => `#${n}`).join(" ") || (out.requeued.length ? "" : "(none)")}${out.requeued.length ? `${out.added.length ? " " : ""}${out.requeued.map((n) => `requeued #${n}`).join(" ")}` : ""}${out.skipped.length ? `; skipped ${out.skipped.map((x) => `${/^\d+$/.test(String(x.issue)) ? "#" : ""}${x.issue} (${x.reason})`).join(", ")}` : ""}`);
  if (out.added.length || out.requeued.length) print(hostedLine(id, res));
  if (out.edges.length) print(`batch ${id}: edges ${out.edges.map((e) => `#${e.from} blocked by #${e.to}`).join(", ")}`);
  if (out.added.length || out.requeued.length) { unhostedFailure(id, res, requireHost, out); deadRunnerFailure(id, res, requireHost, silent, out); }
  return out;
}

/** #4592: a resume's release line, only when it freed something. */
const onlyReleased = (l, out = (t) => console.log(t)) => { if (!l.endsWith("(none)")) out(l); };

/**
 * #5031: the `baseWait` seam of `orchestrate` for issues admitted while a dependency's merge commit was not yet on their base:
 * a detail string until every awaited commit is an ancestor of origin/<base> (fetched at most every 30s per base), else null.
 */
function baseWaitOf(waits, { io, leanIo, cwd, now = () => Date.now() }) {
  const fetched = new Map();
  return async (n) => {
    const l = waits.get(n);
    if (!l) return null;
    const missing = [];
    for (const w of l) {
      if (now() - (fetched.get(w.base) ?? -Infinity) > 30000) { fetched.set(w.base, now()); try { await leanIo.git(["fetch", "origin", w.base], { cwd }); } catch { /* offline: the local ref */ } }
      let on = false;
      for (const ref of [`origin/${w.base}`, w.base]) if (!on) on = await io.git?.(["-C", cwd, "merge-base", "--is-ancestor", w.sha, ref]).then(() => true, () => false);
      if (!on) missing.push(w);
    }
    return missing.length ? `waiting for ${missing.map((w) => `#${w.dep} (${w.sha.slice(0, 10)})`).join(", ")} on ${missing[0].base}` : null;
  };
}

/** #5469: `--for 4h` / `30m` / `2d` / `90s` as ms; null when absent. Throws on a malformed value. */
function parseHoldFor(v) {
  if (v === null || v === undefined) return null;
  const m = /^(\d+(?:\.\d+)?)([smhd])$/.exec(String(v).trim());
  if (!m || !(Number(m[1]) > 0)) throw new Error(`--for expects a duration like 4h, 30m, 2d or 90s, got "${v}"`);
  return Math.round(Number(m[1]) * { s: 1000, m: 60000, h: 3600000, d: 86400000 }[m[2]]);
}
/** #5469: the hold's owner (the operator session: the CLI's parent pid on this host), expiry (`--for`) and `--reason`. */
function holdMeta(argv) {
  const forLabel = flag(argv, "--for") ?? flag(argv, "--ttl"), reason = flag(argv, "--reason");
  return { owner: process.env.FORGE_HOLD_OWNER || `${process.env.USER || process.env.USERNAME || "operator"}@${hostname()}`, ownerPid: process.ppid, ownerHost: hostname(), forMs: parseHoldFor(forLabel), forLabel, reason: reason && !reason.startsWith("--") ? reason : null };
}

/** #6658: `--stop <id> N...` is a hold whose reason tells the runner to end the running lane (remote sandbox included). */
function stopMeta(argv) {
  const m = holdMeta(argv);
  return { ...m, reason: `stop lane (--stop)${m.reason ? `: ${m.reason}` : ""}` };
}

/** #5975: `--hold --all` pauses the batch without a `--reason`: the reason defaults to the flag that asked. */
function holdMetaAll(argv) {
  const m = holdMeta(argv);
  return argv.includes("--hold") && !m.reason ? { ...m, reason: "--hold --all" } : m;
}

/** #5469: `--gc-orphans`: cancel every orphaned batch (unhosted, pending issues, idle for a week) through the daemon or the batch files. */
async function gcOrphans({ root, viaDaemon = null, print = (l) => console.log(l) }) {
  let res = viaDaemon ? await viaDaemon() : null;
  if (!res) {
    const schedd = await import("./lean/schedd.mjs"), batchMod = await import("./lean/batch.mjs");
    const { orphaned } = schedd.findUnhosted(root);
    for (const o of orphaned) batchMod.openBatch(root, o.id).requestCancel({ reason: "gc-orphans" });
    res = { cancelled: orphaned.map((o) => o.id) };
  }
  print(res.cancelled?.length ? `cancelled ${res.cancelled.length} orphaned batch(es): ${res.cancelled.join(" ")}` : "no orphaned batches");
  return { ok: true, cancelled: res.cancelled ?? [] };
}

/**
 * `--pause <id> [--for 2h] --reason T` / `--unpause <id>` (#5975): the batch's `pause` file, through the daemon (`viaDaemon(op, meta)`,
 * null when none runs) or directly. Admission stops for every issue, later re-admissions, requeues and adds included; running lanes
 * are untouched. @returns {{ok, batch, pause}}
 */
/** #6829: a pause "for release" is never needed (releases are cut from a pinned commit while batches keep running); the pause still applies, this only warns. */
export const RELEASE_FREEZE_NOTE = "WARNING: releases do not need a freeze. A release is cut from the newest green staging commit onto its own pinned branch, so batches keep running and merging to staging during a release; consider --unpause.";
export const mentionsRelease = (reason) => /\brelease/i.test(String(reason ?? ""));

async function pauseBatch({ op, id, root, viaDaemon = null, meta = null, projectorFor = null, print = (l) => console.log(l) }) {
  if (!id || String(id).startsWith("--")) throw new Error(ORCH_USAGE);
  if (op === "pause" && !meta?.reason) throw new Error("--pause needs --reason <text>");
  let res = viaDaemon ? await viaDaemon(op, meta) : null;
  if (!res) {
    const b = (await import("./lean/batch.mjs")).openBatch(root, id);
    if (!b.exists()) throw new Error(`no batch ${id} in ${root}`);
    res = op === "pause" ? { pause: b.setPause(meta) } : { changed: b.clearPause() };
  }
  if (op === "unpause" && res.changed !== false && res.hosted !== true) { // #6447: an unpause also lifts the dispatcher's suspend marker on the batch's pending issues
    try {
      const b = (await import("./lean/batch.mjs")).openBatch(root, id), repo = b.readPlan()?.repo;
      const projector = projectorFor ? projectorFor(repo) : (await import("./lean/effects.mjs")).makeLeanIo({ repo }).projector;
      if (projector) for (const n of b.pendingIssues()) await suspendMarker(projector, id)(n, false);
    } catch { /* best effort: the lane guard ignores a foreign marker */ }
  }
  if (op === "pause" && mentionsRelease(meta?.reason)) print(RELEASE_FREEZE_NOTE);
  print(op === "pause" ? `batch ${id}: paused (${meta.reason}, until ${res.pause?.expiresAt ?? "unpause"}); running lanes continue; forgedock orchestrate --unpause ${id} re-admits`
    : res.changed === false ? `batch ${id}: not paused` : `batch ${id}: unpaused`);
  return { ok: true, batch: id, pause: res.pause ?? null };
}

/**
 * `--hold <id> N...` / `--release <id> N...` (#4592): the batch's `hold` file, through the daemon (`viaDaemon(op, issues)`, null
 * when none runs) or directly. A held issue is not admitted, and a running lane stops at its next step (#6996; `--stop` ends it at once); `--release` (or a `--resume` that
 * names it) lets it run again. @returns {{ok, batch, changed:number[]}}
 */
async function holdBatch({ op, id, tokens, root, viaDaemon = null, takeover = null, meta = null, print = (l) => console.log(l) }) {
  const issues = tokens.filter((t) => /^#?\d+$/.test(String(t))).map((t) => parseInt(String(t).replace("#", ""), 10));
  if (op === "hold" && tokens.includes("pending") && id) { // #6008: every issue not running: queued, deferred (notBefore, capacity backoff) and retry-timer ones, not only the ones in `pending` right now
    try { const st = (await import("./lean/batch.mjs")).openBatch(root, id).store.load(); for (const n of st?.pending ?? []) if (!issues.includes(n)) issues.push(n); for (const n of Object.keys(st?.notBefore ?? {})) if (!issues.includes(Number(n))) issues.push(Number(n)); } catch { /* unreadable: the explicit list stands */ }
  }
  if (!id || String(id).startsWith("--") || !issues.length) throw new Error(ORCH_USAGE);
  const refusal = op === "hold" ? holdTtlRefusal(issues, meta?.forMs) : null; // #5988
  if (refusal) throw new Error(refusal);
  let res = viaDaemon ? await viaDaemon(op, issues, meta) : null;
  if (!res) {
    const b = (await import("./lean/batch.mjs")).openBatch(root, id);
    if (!b.exists()) throw new Error(`no batch ${id} in ${root}`);
    res = { changed: op === "hold" ? b.holdIssues(issues, meta) : b.releaseIssues(issues), held: null };
  }
  if (op === "hold" && !res.changed?.length) { // #5526: nothing newly held: name the issues that already are
    let held = res.held;
    if (!Array.isArray(held)) { try { held = (await import("./lean/batch.mjs")).openBatch(root, id).readHeld(); } catch { held = []; } }
    const already = issues.filter((n) => held.includes(n));
    if (already.length) { print(`batch ${id}: already held ${already.map((n) => `#${n}`).join(" ")}`); return { ok: true, batch: id, changed: [], alreadyHeld: already }; }
  }
  if (op === "release" && takeover) { // #5241: a released issue deferred on a cancelled batch's lease is requeued at once
    const batchMod = await import("./lean/batch.mjs"), b = batchMod.openBatch(root, id), st = b.store.load(), repo = b.readPlan()?.repo ?? null;
    const dead = issues.filter((n) => st?.pending?.includes(n) && st?.results?.[n] === undefined && Number.isFinite(st?.notBefore?.[n]) && batchMod.cancelledOwners(root, repo, n, id).length);
    if (dead.length) await takeover(dead);
  }
  const list = (res.changed ?? []).map((n) => `#${n}`).join(" ") || "(none)";
  print(op === "hold" ? `batch ${id}: held ${list}${meta?.forMs ? ` for ${meta.forLabel}` : ""}; forgedock orchestrate --release ${id} <issue...> (or --resume ${id} <issue...>) re-admits them`
    : `batch ${id}: released ${list}; runtime dependency edges of ${issues.map((n) => `#${n}`).join(" ")} dropped`);
  if (op === "hold" && issues.length > 1) print(holdResumePlan(res.changed?.length ? res.changed : issues, meta?.forLabel)); // #5988
  return { ok: true, batch: id, changed: res.changed ?? [] };
}

/**
 * `--requeue <id> N... [--reason "..."]` (#4550): after an operator decision, a terminal issue of the batch (and the dependents
 * skipped behind it) goes back to pending. Closed issues and issues still labelled `needs-human` are refused before anything is
 * written. Through the daemon (`viaDaemon`, null when none runs: the batch's `requeue` file, and a finished batch's report is
 * cleared so `--resume` runs it again). The runner applies the entries and posts the FORGE:DECISION.
 */
async function requeueBatch({ id, tokens, reason, root, io, viaDaemon = null, requireHost = false, force = null, print = (l) => console.log(l) }) {
  if (!id || String(id).startsWith("--") || !tokens.length) throw new Error(ORCH_USAGE);
  const batchMod = await import("./lean/batch.mjs");
  const b = batchMod.openBatch(root, id);
  if (!b.exists()) throw new Error(`no batch ${id} in ${root}`);
  const repo = b.readPlan()?.repo ?? null;
  const refused = [], open = [];
  for (const t of tokens) {
    if (!/^#?\d+$/.test(String(t))) { refused.push({ issue: t, reason: "not an integer" }); continue; }
    const n = parseInt(String(t).replace("#", ""), 10);
    if (open.includes(n) || refused.some((x) => x.issue === n)) continue;
    let v = null;
    try { v = JSON.parse(await io.gh(["issue", "view", String(n), ...(repo ? ["-R", repo] : []), "--json", "state,labels"])); } catch { v = null; }
    if (!v) refused.push({ issue: n, reason: "unreadable" });
    else if (v.state !== "OPEN") refused.push({ issue: n, reason: "closed" });
    else if (!force && batchMod.ownerOf(root, repo, n, id)) refused.push({ issue: n, reason: `owned by ${batchMod.ownerOf(root, repo, n, id)}` }); // #5471
    else if ((v.labels ?? []).some((l) => (l?.name ?? l) === "needs-human")) refused.push({ issue: n, reason: "still labelled needs-human: record the decision and remove the label first" });
    else open.push(n);
  }
  // #5241: an issue deferred on a lease a cancelled batch's lane holds: the lease goes, so the requeue takes over at once
  for (const n of open) {
    if (!batchMod.cancelledOwners(root, repo, n, id).length || !b.store.load()?.pending?.includes(n)) continue;
    try { await clearLease({ projector: makeProjector(io, { repo: repo ?? undefined }), issue: n }); } catch { /* the lease expires */ }
  }
  const why = reason || "operator decision", by = "operator";
  let silent = null, res = { requeued: [], refused: [] };
  if (open.length) {
    silent = runnerSilence(b);
    res = (viaDaemon ? await viaDaemon(open, why, by) : null) ?? b.requeue(open, { reason: why, by });
    if (res.reopened === undefined && res.requeued?.length && b.readReport()) b.clearReport(); // no daemon: the next --resume reruns it
  }
  const out = { ok: true, batch: id, requeued: res.requeued ?? [], refused: [...(res.refused ?? []), ...refused] };
  if (res.hosted !== undefined) { out.hosted = !!res.hosted; out.reopened = !!res.reopened; }
  print(`batch ${id}: ${out.requeued.map((n) => `requeued #${n}`).join(" ") || "requeued (none)"}${out.refused.length ? `; refused ${out.refused.map((x) => `${/^\d+$/.test(String(x.issue)) ? "#" : ""}${x.issue} (${x.reason})`).join(", ")}` : ""}`);
  if (out.requeued.length) { print(hostedLine(id, res)); unhostedFailure(id, res, requireHost, out); deadRunnerFailure(id, res, requireHost, silent, out); }
  return out;
}

/**
 * `--cancel <id>` (#4376): through the daemon (`viaDaemon`, null when none runs) or the batch's `cancel` file directly.
 * A finished batch (report written) is left alone.
 */
async function cancelBatch({ id, root, stopRemote = false, viaDaemon = null, print = (l) => console.log(l) }) {
  if (!id || String(id).startsWith("--")) throw new Error(ORCH_USAGE);
  let res = viaDaemon ? await viaDaemon() : null;
  if (!res) {
    const b = (await import("./lean/batch.mjs")).openBatch(root, id);
    if (!b.exists()) throw new Error(`no batch ${id} in ${root}`);
    if (b.readReport()) res = { cancelled: false, finished: true };
    else { b.requestCancel({ reason: "operator", stopRemote }); res = { cancelled: true }; }
  }
  print(res.cancelled ? `batch ${id}: cancel requested; running lanes stop through their teardown${stopRemote ? " (remote sandboxes too, #4612)" : ""}, the rest stay held (forgedock orchestrate --resume ${id} continues)`
    : `batch ${id}: already finished`);
  return { ok: true, batch: id, cancelled: !!res.cancelled };
}

/**
 * Daemon client (#4192): argument checks here, then submit / attach / set-parallel over the schedd socket. Prints the
 * streamed rows and lines like the in-process run and returns the same `{rows, crossLane, batch, ok}`.
 */
async function orchestrateClient(argv, deps = {}) {
  const schedd = await import("./lean/schedd.mjs");
  const dir = deps.scheddDir ?? (await import("./lean/sched.mjs")).schedDir();
  const connect = () => schedd.connectDaemon({ dir, ...(deps.spawnDaemon !== undefined ? { spawnDaemon: deps.spawnDaemon } : {}), ...(deps.waitMs ? { waitMs: deps.waitMs } : {}) });
  if (argv.includes("--set-parallel")) {
    const i = argv.indexOf("--set-parallel");
    const id = argv[i + 1], k = Number(argv[i + 2]);
    if (!Number.isInteger(k) || k < 1) throw new Error("parallel must be a positive integer");
    let sock = null;
    try { sock = await schedd.connectDaemon({ dir, spawnDaemon: null }); } catch { sock = null; }
    if (sock) await schedd.request(sock, { op: "set-parallel", id, k }, undefined, { timeoutMs: schedd.REQUEST_MS });
    else {
      // No daemon: the batch is not running anywhere; the parallel file is all there is to change.
      const batchMod = await import("./lean/batch.mjs");
      const b = batchMod.openBatch(batchMod.batchRoot(), id);
      if (!b.exists()) throw new Error(`no batch ${id} in ${batchMod.batchRoot()}`);
      b.setParallel(k);
    }
    console.log(`batch ${id}: parallel set to ${k}`);
    return { ok: true, batch: id, parallel: k };
  }
  if (argv.includes("--set-max-remote") || argv.includes("--set-placement")) {
    // #5138: through the daemon when one runs, else the batch's `execution` file directly (nothing hosts the batch).
    const liveExec = await import("./lean/live-execution.mjs");
    const { id, patch } = liveExec.parseSetExecution(argv);
    let sock = null, execution = null;
    try { sock = await schedd.connectDaemon({ dir, spawnDaemon: null }); } catch { sock = null; }
    if (sock) execution = (await schedd.request(sock, { op: "set-execution", id, ...patch }, undefined, { timeoutMs: schedd.REQUEST_MS }))?.execution ?? null;
    else { const batchMod = await import("./lean/batch.mjs"); execution = liveExec.applySetExecution(batchMod.openBatch(batchMod.batchRoot(), id), patch); }
    console.log(`batch ${id}: ${liveExec.formatOverride(patch)}`);
    if (patch.maxRemote !== undefined) { const note = await poolLaneNote(patch.maxRemote, liveExec); if (note) console.log(note); } // #5735
    return { ok: true, batch: id, execution };
  }
  // #4408: --add, and the extra issues of --resume <id> N..., go to the batch (through the daemon when one runs).
  const addVia = (id) => async (issues) => {
    let sock = null;
    try { sock = await schedd.connectDaemon({ dir, spawnDaemon: null }); } catch { sock = null; }
    return sock ? schedd.request(sock, { op: "add", id, issues }, undefined, { timeoutMs: schedd.REQUEST_MS }) : null;
  };
  const requeueVia = (id) => async (issues, reason, by) => {
    let sock = null;
    try { sock = await schedd.connectDaemon({ dir, spawnDaemon: null }); } catch { sock = null; }
    return sock ? schedd.request(sock, { op: "requeue", id, issues, reason, by }, undefined, { timeoutMs: schedd.REQUEST_MS }) : null;
  };
  const holdVia = (id) => async (op, issues, meta = null) => {
    let sock = null;
    try { sock = await schedd.connectDaemon({ dir, spawnDaemon: null }); } catch { sock = null; }
    return sock ? schedd.request(sock, { op, id, issues, ...(meta ? { meta } : {}) }, undefined, { timeoutMs: schedd.REQUEST_MS }) : null;
  };
  const viaPause = async (id, op, meta) => {
    let sock = null;
    try { sock = await schedd.connectDaemon({ dir, spawnDaemon: null }); } catch { sock = null; }
    return sock ? schedd.request(sock, { op, id, ...(meta ? { meta } : {}) }, undefined, { timeoutMs: schedd.REQUEST_MS }) : null;
  };
  const batchRootOf = async () => (await import("./lean/batch.mjs")).batchRoot();
  if (["--show-env", "--set-env", "--unset-env"].some((f) => argv.includes(f))) return envBatch({ argv, root: await batchRootOf() });
  if (argv.includes("--clear-breaker")) return runBatch({ argv, deps, sink: consoleSink() });
  if (argv.includes("--cancel")) {
    const id = flag(argv, "--cancel");
    return cancelBatch({ id, root: await batchRootOf(), stopRemote: argv.includes("--stop-remote"), viaDaemon: async () => {
      let sock = null;
      try { sock = await schedd.connectDaemon({ dir, spawnDaemon: null }); } catch { sock = null; }
      return sock ? schedd.request(sock, { op: "cancel", id, stopRemote: argv.includes("--stop-remote") }, undefined, { timeoutMs: schedd.REQUEST_MS }) : null;
    } });
  }
  if (argv.includes("--requeue")) {
    const i = argv.indexOf("--requeue"), id = argv[i + 1];
    return requeueBatch({ id, tokens: operandsOf(argv.slice(i + 2)), reason: flag(argv, "--reason"), root: await batchRootOf(), io: deps.io ?? makeIo(), viaDaemon: requeueVia(id), requireHost: true, force: forceOf(argv) });
  }
  if (argv.includes("--status")) return statusBatch({ id: flag(argv, "--status"), root: await batchRootOf(), io: deps.io ?? makeIo() });
  if (argv.includes("--gc-orphans")) return gcOrphans({ root: await batchRootOf(), viaDaemon: async () => {
    let sock = null;
    try { sock = await schedd.connectDaemon({ dir, spawnDaemon: null }); } catch { sock = null; }
    return sock ? schedd.request(sock, { op: "gc-orphans" }, undefined, { timeoutMs: schedd.REQUEST_MS }) : null;
  } });
  for (const [flagName, op] of [["--pause", "pause"], ["--unpause", "unpause"], ["--hold", "pause"]]) if (argv.includes(flagName) && (flagName !== "--hold" || argv.includes("--all"))) { // #5975: `--hold <id> --all` is sugar for `--pause`
    const id = flag(argv, flagName), pv = (_o, meta) => viaPause(id, op, meta);
    return pauseBatch({ op, id, root: await batchRootOf(), viaDaemon: pv, meta: op === "pause" ? holdMetaAll(argv) : null });
  }
  if (argv.includes("--stop")) {
    const id = flag(argv, "--stop");
    return holdBatch({ op: "hold", id, tokens: operandsOf(argv.slice(argv.indexOf("--stop") + 2)), root: await batchRootOf(), viaDaemon: holdVia(id), meta: stopMeta(argv) });
  }
  for (const op of ["hold", "release"]) if (argv.includes(`--${op}`)) {
    const id = flag(argv, `--${op}`);
    const root = await batchRootOf(), io = deps.io ?? makeIo();
    return holdBatch({ op, id, tokens: operandsOf(argv.slice(argv.indexOf(`--${op}`) + 2)), root, viaDaemon: holdVia(id), meta: op === "hold" ? holdMeta(argv) : null,
      takeover: (ns) => requeueBatch({ id, tokens: ns, reason: "--release: lease held by a cancelled batch", root, io, viaDaemon: requeueVia(id) }) });
  }
  if (argv.includes("--add")) {
    const i = argv.indexOf("--add"), id = argv[i + 1];
    if (!id || i + 2 >= argv.length) throw new Error(ORCH_USAGE);
    return addToBatch({ id, tokens: operandsOf(argv.slice(i + 2)), root: await batchRootOf(), io: deps.io ?? makeIo(), viaDaemon: addVia(id), requireHost: true, force: forceOf(argv) });
  }
  const resumeId = flag(argv, "--resume");
  const resumeExtra = resumeId ? operandsOf(argv.slice(argv.indexOf("--resume") + 2)) : [];
  if (resumeExtra.length) {
    await addToBatch({ id: resumeId, tokens: resumeExtra, root: await batchRootOf(), io: deps.io ?? makeIo(), viaDaemon: addVia(resumeId), force: forceOf(argv) });
    await holdBatch({ op: "release", id: resumeId, tokens: resumeExtra, root: await batchRootOf(), viaDaemon: holdVia(resumeId), print: (l) => onlyReleased(l) }); // #4592: a named, held issue is re-admitted
  }
  let msg;
  if (resumeId) msg = { op: "attach", id: resumeId, resume: true };
  else {
    if (!issuesOf(argv).length && !flag(argv, "--select")) throw new Error(ORCH_USAGE);
    parallelOf(argv);
    let sub = [...argv];
    if (!flag(sub, "--repo")) {
      const repo = await resolveDefaultRepo(deps.io ?? makeIo());
      if (!repo) throw new Error(USER_ERRORS.noRepoOrchestrate);
      sub = [...sub, "--repo", repo];
    }
    const pinned = schedd.batchEnv(process.env, readPinnedEnvConfig(process.cwd()));
    const dropped = schedd.droppedEnv(process.env, pinned);
    if (dropped.length) console.log(`orchestrate: not pinned into the batch (lanes use the daemon's env or resolve them at lane start): ${dropped.join(", ")}; name them in forge.yaml orchestration.env_passthrough to pin them`);
    msg = { op: "submit", argv: sub, cwd: process.cwd(), env: pinned };
  }
  let sock = await connect(), req = msg, reattached = false, losses = 0;
  let id = resumeId;
  const onMsg = (m) => {
    if (m.type === "batch") id = m.id;
    else if (m.type === "row") { if (!(reattached && m.replay)) console.log(formatRowLine(m.row)); }
    else if (m.type === "line") console.log(m.text);
    else if (m.type === "done" && m.replay && m.report) console.log(m.report);
  };
  // #4503: when the daemon dies mid-batch, reconnect (spawning one unless `spawnDaemon: null`) and re-attach, within `reconnectMs`.
  const reconnectMs = deps.reconnectMs ?? 60_000, sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  for (;;) {
    try {
      return (await schedd.request(sock, req, onMsg)).result;
    } catch (e) {
      if (!id || !(/closed the connection/.test(e?.message ?? "") || ["ECONNRESET", "EPIPE"].includes(e?.code))) throw e;
      const giveUp = () => new Error(`${e.message}; the batch keeps its state: forgedock orchestrate --resume ${id}`);
      if (++losses > 10) throw giveUp();
      console.log(`schedd connection lost; reconnecting to batch ${id}`);
      const end = Date.now() + reconnectMs;
      for (sock = null; !sock;) {
        try { sock = await connect(); } catch {
          if (Date.now() >= end) throw giveUp();
          await sleep(250);
        }
      }
      req = { op: "attach", id };
      reattached = true;
    }
  }
}

const bgSweeps = new Set(); // #7010: repos whose probe sweep runs behind a resumed batch (one per repo at a time)
/**
 * One batch from start to report, in this process: the in-process `orchestrate` path and the schedd daemon's per-batch
 * runner (#4192). `cwd` and `env` are the submitting client's (`env` picks the lanes' account); output goes to `sink`
 * (`batch(b)` once the batch exists, `row(r)` per update, `line(text)` otherwise). A daemon-hosted batch records
 * `daemon: true` and the allowlisted env in its plan, so a restarted daemon resumes it on the same account; `keepBreaker`
 * (a daemon restart, not the operator's resume) leaves a tripped breaker tripped. Writes `report.json` when done.
 */
export async function runBatch({ argv, cwd: callerCwd = process.cwd(), env: callerEnv = process.env, sink = consoleSink(), deps = {}, keepBreaker = false, daemon = false, signal = null }) {
  const batchMod = await import("./lean/batch.mjs");
  const root = deps.batchRoot ?? batchMod.batchRoot();
  if (argv.includes("--clear-breaker")) {
    // #4685: close a tripped breaker without editing state.json; the next --resume (or a running batch's next save) starts closed.
    const b = batchMod.openBatch(root, flag(argv, "--clear-breaker"));
    if (!b.exists()) throw new Error(`no batch ${flag(argv, "--clear-breaker")} in ${root}`);
    // #5947: a schedd-hosted runner holds the breaker in memory; ask it through the sched socket and say whether it acknowledged.
    if (!deps.noDaemon) {
      const schedd = await import("./lean/schedd.mjs");
      let sock = null;
      try { sock = await schedd.connectDaemon({ dir: deps.scheddDir ?? (await import("./lean/sched.mjs")).schedDir(), spawnDaemon: null }); } catch { sock = null; }
      if (sock) {
        let r = null;
        try { const waitMs = 2 * (deps.pollMs || 15000); r = await schedd.request(sock, { op: "clear-breaker", id: b.id, waitMs }, undefined, { timeoutMs: waitMs + 5000 }); } catch { r = null; }
        if (r?.hosted) {
          sink.line(`batch ${b.id}: ${r.acknowledged ? (r.cleared ? "breaker cleared" : "no breaker was tripped") : "pending: the runner will clear it on its next pass"}${r.acknowledged ? " (live runner acknowledged)" : ""}`);
          return { ok: true, batch: b.id, cleared: Boolean(r.cleared), acknowledged: Boolean(r.acknowledged), ...(r.pending ? { pending: true } : {}) };
        }
      }
    }
    const st = b.store.load();
    if (st) b.store.save({ ...st, breaker: null, errorTimes: [] });
    sink.line(`batch ${b.id}: ${st?.breaker ? "breaker cleared" : "no breaker was tripped"}`);
    return { ok: true, batch: b.id, cleared: Boolean(st?.breaker) };
  }
  if (argv.includes("--set-parallel")) {
    const i = argv.indexOf("--set-parallel");
    const b = batchMod.openBatch(root, argv[i + 1]);
    if (!b.exists()) throw new Error(`no batch ${argv[i + 1]} in ${root}`);
    const k = Number(argv[i + 2]);
    b.setParallel(k);
    sink.line(`batch ${b.id}: parallel set to ${k}`);
    return { ok: true, batch: b.id, parallel: k };
  }
  if (argv.includes("--set-max-remote") || argv.includes("--set-placement")) {
    // #5138: live max_remote / placement mode of a batch, re-read by its runner on every admission.
    const liveExec = await import("./lean/live-execution.mjs");
    const { id, patch } = liveExec.parseSetExecution(argv);
    const execution = liveExec.applySetExecution(batchMod.openBatch(root, id), patch);
    sink.line(`batch ${id}: ${liveExec.formatOverride(patch)}`);
    const drain = liveExec.drainNote(patch);
    if (drain) sink.line(drain);
    if (patch.maxRemote !== undefined) { const note = await poolLaneNote(patch.maxRemote, liveExec); if (note) sink.line(note); } // #5735
    return { ok: true, batch: id, execution };
  }
  if (["--show-env", "--set-env", "--unset-env"].some((f) => argv.includes(f))) return envBatch({ argv, root, print: (l) => sink.line(l) });
  if (argv.includes("--cancel")) return cancelBatch({ id: flag(argv, "--cancel"), root, stopRemote: argv.includes("--stop-remote"), print: (l) => sink.line(l) });
  if (argv.includes("--requeue")) {
    const i = argv.indexOf("--requeue");
    return requeueBatch({ id: argv[i + 1], tokens: operandsOf(argv.slice(i + 2)), reason: flag(argv, "--reason"), root, io: deps.io ?? makeIo(), requireHost: true, force: forceOf(argv), print: (l) => sink.line(l) });
  }
  if (argv.includes("--status")) return statusBatch({ id: flag(argv, "--status"), root, io: deps.io ?? makeIo(), print: (l) => sink.line(l) });
  if (argv.includes("--gc-orphans")) return gcOrphans({ root, print: (l) => sink.line(l) });
  for (const [flagName, op] of [["--pause", "pause"], ["--unpause", "unpause"], ["--hold", "pause"]]) if (argv.includes(flagName) && (flagName !== "--hold" || argv.includes("--all"))) { // #5975: `--hold <id> --all` is sugar for `--pause`
    return pauseBatch({ op, id: flag(argv, flagName), root, meta: op === "pause" ? holdMetaAll(argv) : null, print: (l) => sink.line(l) });
  }
  if (argv.includes("--stop")) return holdBatch({ op: "hold", id: flag(argv, "--stop"), tokens: operandsOf(argv.slice(argv.indexOf("--stop") + 2)), root, meta: stopMeta(argv), print: (l) => sink.line(l) });
  for (const op of ["hold", "release"]) if (argv.includes(`--${op}`)) {
    const hid = flag(argv, `--${op}`);
    return holdBatch({ op, id: hid, tokens: operandsOf(argv.slice(argv.indexOf(`--${op}`) + 2)), root, meta: op === "hold" ? holdMeta(argv) : null, print: (l) => sink.line(l),
      takeover: (ns) => requeueBatch({ id: hid, tokens: ns, reason: "--release: lease held by a cancelled batch", root, io: deps.io ?? makeIo(), print: (l) => sink.line(l) }) });
  }
  if (argv.includes("--add")) {
    const i = argv.indexOf("--add");
    if (!argv[i + 1] || i + 2 >= argv.length) throw new Error(ORCH_USAGE);
    return addToBatch({ id: argv[i + 1], tokens: operandsOf(argv.slice(i + 2)), root, io: deps.io ?? makeIo(), requireHost: true, force: forceOf(argv), print: (l) => sink.line(l) });
  }
  const resumeId = flag(argv, "--resume");
  const resumeExtra = resumeId ? operandsOf(argv.slice(argv.indexOf("--resume") + 2)) : [];
  if (resumeExtra.length) {
    await addToBatch({ id: resumeId, tokens: resumeExtra, root, io: deps.io ?? makeIo(), force: forceOf(argv), print: (l) => sink.line(l) });
    await holdBatch({ op: "release", id: resumeId, tokens: resumeExtra, root, print: (l) => onlyReleased(l, (t) => sink.line(t)) }); // #4592
  }
  let batch, plan = null;
  const baseWaits = new Map(); // #5031: issue -> [{dep, sha, base}] merge commits not yet on its base at start
  if (resumeId) {
    batch = batchMod.openBatch(root, resumeId);
    batch.scrubPlan(); // #4787: a pre-fix plan.json keeps no secret; the lanes re-read it from the environment
    plan = batch.readPlan();
    if (!plan) throw new Error(`no batch ${resumeId} in ${root}`);
    argv = plan.argv;
    // #5031: a resume (operator or schedd restart) keeps the base waits recorded at start; a landed commit releases on the first check
    for (const [n, l] of Object.entries(plan.baseWaits ?? {})) if (Array.isArray(l) && l.length) baseWaits.set(Number(n), l.filter((w) => w && typeof w.sha === "string" && typeof w.base === "string"));
  }
  let issues = issuesOf(argv);
  const select = flag(argv, "--select"); // #5978: a standing order: the selector is kept in plan.argv and in the batch state
  if (!issues.length && !select) throw new Error(ORCH_USAGE);
  const parallel = parallelOf(argv);
  // The lanes' env: a resumed daemon batch uses the env its plan kept, over the daemon's own.
  // A pre-#4192 batch resumed by the daemon kept no env: its lanes use the daemon's.
  // #4691: a fresh pin is allowlisted and PATH-sanitised again here (idempotent for a client that already did it).
  const scheddMod = await import("./lean/schedd.mjs");
  const kept = plan?.env ?? (resumeId ? null : daemon || callerEnv !== process.env ? scheddMod.batchEnv(callerEnv, readPinnedEnvConfig(plan?.cwd ?? callerCwd)) : null);
  const env = kept ? scheddMod.mergeEnv(process.env, kept) : process.env;
  // #5806: a pinned env whose PATH cannot resolve gh/git/node left the batch in `phase: setup` with no error; fail here instead
  const probeEnv = deps.probeEnv !== undefined ? deps.probeEnv : (deps.leanIo || deps.leanModule || deps.laneScript) ? null : (await import("./lean/lanecheck.mjs")).probeBatchEnv;
  const envProbe = kept && probeEnv ? probeEnv(env) : null;
  if (envProbe && !envProbe.ok) {
    throw new Error(resumeId ? `batch ${resumeId} cannot resume: ${envProbe.detail}; fix its pin with forgedock orchestrate --set-env ${resumeId} PATH=<dirs holding gh, git and node>, then --resume ${resumeId}`
      : `batch not started: ${envProbe.detail}; run forgedock orchestrate from a shell where gh, git and node resolve (or adjust orchestration.path_exclude)`);
  }
  const lane = flag(argv, "--lane");
  const laneOverride = argv.includes("--lane-override");
  const model = flag(argv, "--model");
  const io = deps.io ?? makeIo();
  const repo = flag(argv, "--repo") ?? plan?.repo ?? (await resolveDefaultRepo(io));
  if (!repo) throw new Error(USER_ERRORS.noRepoOrchestrate);
  const cwd = plan?.cwd ?? callerCwd;
  await assertLaneNotDefault(io, lane, repo, cwd);
  if (!deps.allowTmpfs && process.env.FORGEDOCK_BATCH_ALLOW_TMPFS !== "1") batchMod.assertDiskPath(root);
  if (!batch) {
    // #4659: a milestone start is refused unless every dependency of its issues is merged into its lane, or --force <reason>
    const force = flag(argv, "--force");
    if (argv.includes("--force") && (!force || force.startsWith("--"))) throw new Error("--force requires a reason: --force \"<why the unmet dependencies are acceptable>\"");
    { // #5442: page work waits for an approved design: a design:* issue is never dispatched (--force does not lift it)
      const held = new Map();
      // #5592: bounded-concurrency label reads, not one serial gh call per issue (starved admission on a loaded host)
      const hs = await mapLimit(issues, 6, async (n) => {
        let v = null;
        try { v = JSON.parse(await io.gh(["issue", "view", String(n), "-R", repo, "--json", "labels"])); } catch { v = null; }
        return designHold(v?.labels);
      });
      issues.forEach((n, i) => { if (hs[i]) held.set(n, hs[i]); });
      for (const [n, h] of held) sink.line(`skipped: #${n} design_pending (${h}); run /design, design:approved lifts the hold`);
      if (held.size) {
        if (held.size === issues.length) throw new Error(`every issue is design_pending (${[...held.values()].join(", ")}); run /design first`);
        const out = [];
        for (let i = 0; i < argv.length; i++) {
          if (ORCH_VALUED.includes(argv[i])) { out.push(argv[i], argv[++i]); continue; }
          if (/^#?\d+$/.test(argv[i]) && held.has(parseInt(argv[i].replace("#", ""), 10))) continue;
          out.push(argv[i]);
        }
        argv = out; issues = issuesOf(argv);
      }
    }
    if (!force) {
      const { unmetDependencies } = await import("../scripts/plan-validate-live.mjs");
      const gateBranches = readBranches(cwd);
      const gateIo = deps.leanIo ?? (await import("./lean/effects.mjs")).makeLeanIo({ repo });
      const isAncestor = async (sha, b) => {
        for (const ref of [`origin/${b}`, b]) if (await io.git?.(["-C", cwd, "merge-base", "--is-ancestor", sha, ref]).then(() => true, () => false)) return true;
        return false;
      };
      let unmet = await unmetDependencies({ issues, repo, gh: io.gh, isAncestor, baseOf: async (n) => {
        const r = await resolveLane({ issue: n, repo, io: gateIo, cwd, branches: gateBranches, requested: lane, override: laneOverride });
        return r.ok ? r.lane : null;
      } });
      // #5031: a dependency merged but not yet on the base is admitted and held until its commit lands; any other unmet edge still refuses
      for (const u of unmet.filter((x) => x.kind === "commit")) {
        const list = baseWaits.get(u.issue) ?? []; list.push({ dep: u.dep, sha: u.sha, base: u.base }); baseWaits.set(u.issue, list);
      }
      for (const [n, l] of baseWaits) sink.line(`held: #${n} waits for ${l.map((w) => `#${w.dep} (${w.sha.slice(0, 10)}) on ${w.base}`).join(", ")}; admitted once the commit lands`);
      unmet = unmet.filter((x) => x.kind !== "commit");
      if (unmet.length) {
        const refusal = new Error(`parallel milestone start refused: ${unmet.map((u) => `#${u.issue} depends on #${u.dep} (${u.why}; base ${u.base})`).join("; ")}. Merge the dependencies first, or pass --force "<reason>".`);
        await alertRefusal({ root, issues, repo, cwd, argv, message: refusal.message, unmet, sink, gh: gateIo.gh, deps }); // #5167: recorded for `forgedock status`
        throw refusal;
      }
    }
    // #5241: an issue already pending or running in another active batch of the repo is skipped (naming it), unless --force <reason>
    if (!force) {
      const taken = new Map(issues.map((n) => [n, batchMod.activeBatchOf(root, repo, n)]).filter(([, b]) => b));
      for (const [n, b] of taken) sink.line(`skipped: #${n} is already in active batch ${b}; --force "<reason>" starts it here anyway`);
      if (taken.size) {
        if (taken.size === issues.length) throw new Error(`every issue is already in an active batch (${[...new Set(taken.values())].join(", ")}); pass --force "<reason>" to start them anyway`);
        const out = []; // drop the skipped operands, keeping each valued flag with its value
        for (let i = 0; i < argv.length; i++) {
          if (ORCH_VALUED.includes(argv[i])) { out.push(argv[i], argv[++i]); continue; }
          if (/^#?\d+$/.test(argv[i]) && taken.has(parseInt(argv[i].replace("#", ""), 10))) continue;
          out.push(argv[i]);
        }
        argv = out; issues = issuesOf(argv);
      }
    }
    const base = deps.batchId ?? batchMod.newBatchId();
    batch = batchMod.openBatch(root, base);
    for (let i = 2; batch.exists(); i++) batch = batchMod.openBatch(root, `${base}.${i}`); // never resume by accident
    plan = { v: 1, id: batch.id, argv: [...argv], repo, cwd, created: new Date().toISOString(), ...(force ? { forced: force } : {}), ...(baseWaits.size ? { baseWaits: Object.fromEntries(baseWaits) } : {}), ...(daemon ? { daemon: true, env: kept } : {}) };
    batch.writePlan(plan);
    batch.setParallel(parallel);
  } else {
    // A resume is the operator's decision to continue: the breaker starts closed again.
    const st = batch.store.load();
    if (st && (!keepBreaker || st.breaker?.transport)) batch.store.save({ ...st, breaker: null, errorTimes: [] });
    if (!keepBreaker) batch.clearCancel(); // #4376: the operator's resume continues a cancelled batch
    if (daemon && !plan.daemon) batch.writePlan({ ...plan, daemon: true }); // a daemon restart resumes it from now on
    batch.clearReport();
  }
  if (!batch.store.runnerForeign()) batch.store.claimRunner(); // #7010: claimed before the slow start-up reads, so a dead (previous schedd's) pid never stands as the runner while the batch starts
  sink.batch?.(batch);
  sink.line(`batch: ${batch.id} (${batch.dir}); resume with: forgedock orchestrate --resume ${batch.id}`);
  // #5167: early batch health at T+15/T+60 after plan.created and at batch end; the first unhealthy result alerts once
  const healthConf = deps.healthConfig ?? readHealthConfig(cwd), healthNow = deps.healthNow ?? (() => Date.now());
  const healthCreated = Number.isFinite(Date.parse(plan?.created ?? "")) ? Date.parse(plan.created) : healthNow();
  sink.line(batchHealth.scheduleLine(batch.id, healthCreated, healthConf.checksMin));
  const dir = deps.dir ?? runDir();
  migrateRunLogs(dir); // #4432: split legacy per-issue logs by repo before any lane runs (best effort, never throws)
  const { orchestrate, formatTable, formatWaitSummary, formatSandboxSummary, formatOutcomeLists, formatAlertLines, estimateLaneMinutes, laneHistory, formatEstimateSummary, trackerLineTicked, satisfiedDepsOf } = await import("./lean/orchestrate.mjs");
  const { formatPrecheckSummary } = await import("./lean/precheck.mjs");
  const { formatLedgerSummary, formatPhaseComparison, readBaselineRows } = await import("./lean/phaseledger.mjs");
  const { formatFirstPassSummary } = await import("./lean/fixround.mjs");
  const { formatDecompositionSummary } = await import("./lean/decompose.mjs");
  const { formatShadowSummary } = await import("./lean/conformance.mjs");
  const { formatTestAdequacySummary } = await import("./lean/testadequacy.mjs");
  const leanIo = deps.leanIo ?? (await import("./lean/effects.mjs")).makeLeanIo({ repo });
  // #4399: declared acceptance probes of closed issues whose fix reached the default branch; never fails the batch
  const sweep = deps.sweepProbes !== undefined ? deps.sweepProbes : (await import("./lean/probe.mjs")).sweepProbes;
  // #7010: housekeeping (probe sweep, preflight GC) takes minutes; a batch the daemon resumes dispatches without waiting for it
  const background = Boolean(daemon && resumeId);
  if (sweep && !argv.includes("--no-probes") && !(background && bgSweeps.has(repo))) {
    const runSweep = async () => {
      try { const s = (await import("./lean/probe.mjs")).formatProbeSummary(await sweep({ repo, cwd, io: leanIo, onResult: probeEventSink(repo) })); if (s) sink.line(s); } catch (e) { sink.line(`probes: sweep failed (${String(e?.message ?? e).slice(0, 160)})`); }
    };
    if (background) { bgSweeps.add(repo); runSweep().finally(() => bgSweeps.delete(repo)); } else await runSweep();
  }
  const { formatPrefilterSummary } = await import("./lean/prefilter.mjs");
  const { makeBlockedPoll } = await import("./lean/poll-batch.mjs");
  const branches = readBranches(cwd);
  // #4389: the post-deploy gate's default branch is resolved and fetched once, only when a gated issue asks
  const northstarCfg = argv.includes("--no-prefilter") ? null : readNorthstarConfig(cwd);
  if (!northstarCfg && !argv.includes("--no-prefilter")) sink.line(NORTHSTAR_HINT);
  const prefilter = argv.includes("--no-prefilter") ? null : await makeLanePrefilter({ argv, repo, cwd, io: leanIo, branches, northstar: northstarCfg });
  const fetched = new Set();
  const { makeGhReader } = await import("./lean/gh-reader.mjs");
  const reader = makeGhReader({ gh: leanIo.readGh ?? leanIo.gh, repo, log: (m) => process.stderr.write(`${m}\n`) }); // #5990: one read client per schedd
  // #7046: the loop's repeated reads (never a launch, merge, lease or label decision): one store for every batch this daemon hosts
  const { makePollGh, makePollStore, makeBaseSha, readerStamp } = await import("./lean/gh-poll.mjs");
  const pollOpts = { gh: (a, o) => leanIo.gh(a, o), repo, updatedAt: readerStamp(reader), admission: leanIo.ghRate?.admission ?? null, ...(deps.leanIo ? { store: makePollStore() } : {}) };
  const pollGh = makePollGh(pollOpts), claimGh = makePollGh({ ...pollOpts, backoffCapMs: 50_000 }); // a missed claim lets a lane start: a failed read is retried at the next 60 s check, as before
  const laneCache = makeLaneCache(), milestoneOf = new Map(); // #4963: shared default-branch / ls-remote reads; the milestone readBody already fetched
  const laneOf = async (n) => {
    const known = milestoneOf.get(n); milestoneOf.delete(n); // used once: a later retry re-reads the live milestone
    const r = await resolveLane({ issue: n, repo, io: leanIo, cwd, branches, requested: lane, override: laneOverride, cache: laneCache, milestone: known, reader });
    if (r.ok && prefilter && !fetched.has(r.lane)) { fetched.add(r.lane); try { await leanIo.git(["fetch", "origin", r.lane], { cwd }); } catch { /* offline: use the local ref */ } }
    return r;
  };
  // Lanes: in-process `runCore` when a lean module is injected (tests), otherwise detached `run-issue` processes, or
  // sandboxes when forge.yaml `execution` places them remote (#4253).
  const labelsOf = new Map(); // issue -> label names, filled by readBody (one gh call per issue)
  const trustedOf = new Map(); // #4773: issue -> its body author is trusted (a `Blocked by` line is an edge only then), filled by readBody
  const needsOf = new Map(); // issue -> host-only capabilities its body names (#4542), filled by readBody
  const prefetchOf = new Map(); // issue -> the frozen contract's relayable read-only commands (#4778), filled by readBody
  let execForNeeds = null;
  let poolUsage = []; // #5985: pool usage-history rows (cpu_avg per repo), refreshed in the background; classify lanes light/heavy
  let agentEngine = null, agentList = null;
  let lanes, remote = null, execBudget = null, execConf = null, hybrid = false;
  const execMode = () => (deps.execution !== undefined ? deps.execution : readExecution(cwd))?.mode ?? "local";
  if (deps.leanModule) {
    const { runCore } = deps.leanModule;
    const emitTelemetry = deps.emitTelemetry ?? makeEmitTelemetry({ repo });
    lanes = { adopt: null, runOne: (n, ln, ctx = {}) => runCore({ issue: n, repo, lane: ln, deferPostRun: true, // #5437: orchestrate runs result.postRun once the slot is free
      laneOverride, ...(ctx.placement ? { placement: { ...ctx.placement, mode: execMode() } } : {}), ...(ctx.recover ? { recover: ctx.recover } : {}), ...(ctx.plan ? { plan: true } : {}), ...(ctx.planned ? { planned: ctx.planned } : {}), ...(ctx.stackedOn ? { stackedOn: ctx.stackedOn } : {}), branches, cwd, dir, io: leanIo, agentId: `orch_${process.pid}_${n}`, emitTelemetry, batchId: batch.id,
      liveBatches: (issue) => batchMod.batchesOwning(root, repo, issue, { exceptId: batch.id }).filter((b) => !b.cancelled).map((b) => b.id), // #5991: a lease of any other batch is taken over at once
      ...(rotatorKind({ execution: readExecution(cwd), env }) ? { accountRotator: rotatorKind({ execution: readExecution(cwd), env }) } : {}), // #5094, #5205: detected
      admission: readAdmission(cwd), heavy: readHeavy(cwd), ...readCoreLimits(cwd), issueCaps: issueCapsOf(readOrchestration(cwd)), ...readEnvConfig(cwd), ...(readMergeWait(cwd) ? { mergeWait: readMergeWait(cwd) } : {}), ...(readConformanceMode(cwd) ? { conformance: readConformanceMode(cwd) } : {}), ...(readConformanceKinds(cwd) ? { conformanceKinds: readConformanceKinds(cwd) } : {}), ...(readConformanceMutation(cwd) ? { conformanceMutation: "report" } : {}), ...(readFlowMode(cwd) ? { flowMode: readFlowMode(cwd) } : {}), ...readFlowKilled(cwd, repo), ...(readContextPack(cwd) ? { contextPack: readContextPack(cwd) } : {}), ...(readSiblingDedupe(cwd) ? { siblingDedupe: readSiblingDedupe(cwd) } : {}), ...(readSequenceVersioned(cwd) ? { sequenceVersioned: readSequenceVersioned(cwd) } : {}), ...(readSharedSurfaces(cwd) ? { sharedSurfaces: readSharedSurfaces(cwd) } : {}), ...(readReviewIncomplete(cwd) ? { reviewIncomplete: readReviewIncomplete(cwd) } : {}), ...readReviewCoverage(cwd), ...(readLaneInstructions(cwd) ? { laneInstructions: readLaneInstructions(cwd) } : {}), ...(readReproTest(cwd) ? { reproTest: readReproTest(cwd) } : {}), ...(readReproQuality(cwd) ? { reproQuality: readReproQuality(cwd) } : {}), ...(readExplore(cwd) ? { explore: readExplore(cwd) } : {}), ...(readExperiment(cwd) ? { experiment: readExperiment(cwd) } : {}), light: readLight(cwd), laneMode: readLaneMode(cwd), ...readThinOptions(cwd), ...(readCloseParent(cwd) ? { closeParent: true } : {}), ...(readMaxRequirements(cwd) ? { maxRequirements: readMaxRequirements(cwd) } : {}), ...(readOrchestration(cwd).mergeTrain === "on" ? { mergeTrain: "on" } : {}), ...(readReviewTrigger(cwd) ? { reviewTrigger: readReviewTrigger(cwd) } : {}), ...(readVerify(cwd) ? { verify: readVerify(cwd) } : {}), ...readPrecheckOptions(cwd), ...(model ? { builderModel: model } : {}), ...(readLeanSetting("reviewer_model", cwd) ? { reviewerModel: readLeanSetting("reviewer_model", cwd) } : {}), ...(readFixModel(cwd) ? { fixModel: readFixModel(cwd) } : {}), ...readApiRoles(cwd), ...(readBuilderRouting(cwd) ? { builderRouting: readBuilderRouting(cwd) } : {}), ...(readVerifier(cwd) ? { verifier: readVerifier(cwd) } : {}), ...(readHostCaps(cwd) ? { hostCaps: readHostCaps(cwd) } : {}), hostFallback: readHostFallback(cwd), ...readRelayCaps(), ...(readSequenceRegenerate(cwd) ? { sequenceRegenerate: readSequenceRegenerate(cwd) } : {}), ...(readBaseMerge(cwd) ? { baseMerge: readBaseMerge(cwd) } : {}), ...(readFollowupsDefaultMilestone(cwd) ? { followupsDefaultMilestone: readFollowupsDefaultMilestone(cwd) } : {}), ...(readFollowupsRollupLabel(cwd) ? { followupsRollupLabel: readFollowupsRollupLabel(cwd) } : {}), ...readOrchestrateTargets(cwd), ...(readCiFailFast(cwd) ? { ci: { fail_fast: readCiFailFast(cwd) } } : {}), ...(Number.isInteger(Number(readLeanSetting("contract_max_corrections", cwd))) && Number(readLeanSetting("contract_max_corrections", cwd)) >= 1 ? { contractMaxCorrections: Number(readLeanSetting("contract_max_corrections", cwd)) } : {}), ...(Number.isInteger(Number(readLeanSetting("review_max_resumes", cwd))) && Number(readLeanSetting("review_max_resumes", cwd)) >= 1 ? { reviewMaxResumes: Number(readLeanSetting("review_max_resumes", cwd)) } : {}) }) };
  } else {
    const laneScript = deps.laneScript ?? fileURLToPath(new URL("./forgedock.mjs", import.meta.url));
    // #4690: lanes learn K (the default MemoryMax is derived from it); one line says so when no scope caps them.
    const laneEnv = { ...env, FORGEDOCK_LANE_PARALLEL: String(parallel) };
    // #4691: --set-env / --unset-env edit plan.json while the batch runs; each newly launched lane re-reads the pinned env.
    const laneSpawn = (bin, args, o) => {
      const p = batch.readPlan();
      const fresh = p?.env ? { ...scheddMod.mergeEnv(process.env, p.env), FORGEDOCK_LANE_PARALLEL: String(parallel) } : null;
      return (deps.spawnFn ?? spawn)(bin, args, fresh ? { ...o, env: { ...fresh, FORGEDOCK_BATCH_ID: o.env?.FORGEDOCK_BATCH_ID } } : o);
    };
    const effects = await import("./lean/effects.mjs");
    const uncapped = effects.laneCapNotice(deps.laneCapProbe ?? effects.systemdRunAvailable);
    if (uncapped) (deps.out ?? ((l) => console.log(l)))(uncapped);
    // #4256: the placement orchestrate decided for a lane (ctx.placement) reaches it as --placement/--placement-reason.
    // #4267: a recovery lane (ctx.recover) reaches it as --recover/--recover-attempt.
    const placementOf = new Map(), recoverOf = new Map(), planOf = new Map(), plannedOf = new Map(), stackedOf = new Map(); // #5831, #5832
    const laneArgs = (n, ln) => { const pl = placementOf.get(n), rc = recoverOf.get(n), pn = plannedOf.get(n), so = stackedOf.get(n); return ["--repo", repo, ...(ln ? ["--lane", ln] : []), ...(laneOverride ? ["--lane-override"] : []), ...(model ? ["--model", model] : []),
      ...(pl ? ["--placement", pl.where, "--placement-reason", pl.reason ?? ""] : []), ...(rc ? ["--recover", rc.code, "--recover-attempt", String(rc.attempt ?? 1), ...(rc.final === false ? ["--recover-nonfinal"] : [])] : []),
      ...(planOf.get(n) ? ["--plan"] : []), ...(pn ? ["--planned", formatPlanned(pn)] : []), ...(so ? ["--stacked-on", formatStackedOn(so)] : [])]; };
    const withPlacement = (l) => ({ runOne: (n, ln, ctx = {}) => {
      if (ctx.placement) placementOf.set(n, ctx.placement); else placementOf.delete(n);
      if (ctx.recover) recoverOf.set(n, ctx.recover); else recoverOf.delete(n);
      if (ctx.plan) planOf.set(n, true); else planOf.delete(n);
      if (ctx.planned) plannedOf.set(n, ctx.planned); else plannedOf.delete(n);
      if (ctx.stackedOn) stackedOf.set(n, ctx.stackedOn); else stackedOf.delete(n);
      return l.runOne(n, ln, ctx);
    }, adopt: l.adopt });
    const execMod = await import("./lean/execution.mjs");
    const exec0 = deps.execution !== undefined ? deps.execution : await withPublicDefault(readExecution(cwd), { cwd, repo, gh: (a) => leanIo.gh(a, { cwd }), deps }); // #5748
    const minLane = defaultMinLaneEngine(readMinLaneEngine(cwd), ENGINE_VERSION); // R2: execution.min_lane_engine; #6537: unset = the dispatcher's own engine, so a stale agent is never placed
    const exec = exec0 && minLane && exec0.minLaneEngine === undefined ? { ...exec0, minLaneEngine: minLane } : exec0;
    execForNeeds = exec ?? null;
    hybrid = exec?.mode === "hybrid" && Number.isInteger(exec.maxRemote) && exec.maxRemote >= 1;
    let remoteStop = null; // #4612: the sandbox provider's checkpoint stop, used only when the cancel asks for it
    if (exec && ((execMod.placement(exec) === "remote" && Number.isInteger(exec.maxRemote) && exec.maxRemote >= 1) || hybrid)) {
      // #4253: lanes run in sandboxes, ledger-tracked per lane, admitted against max_remote instead of the host cap.
      let gitDir = null;
      try { gitDir = resolvePath(cwd, String(await leanIo.git(["rev-parse", "--git-common-dir"], { cwd })).trim()); } catch { gitDir = null; }
      const provider = deps.sandboxProvider ?? execMod.providerByName(exec.provider, { batch, repo, cwd, ...(deps.actionsApi ? { actionsApi: deps.actionsApi } : {}), image: exec.image, gitDir, script: laneScript, bin: deps.laneBin, exec, env, prefetch: (n) => prefetchOf.get(n) ?? [], ...(deps.sandboxFetch ? { fetchFn: deps.sandboxFetch } : {}) });
      const { makeLedger } = await import("./lean/ledger.mjs");
      const ledgerFor = deps.sandboxLedger ?? ((n) => makeLedger({ batch: batch.id, lane: `sandbox-${n}`, owner: `orch_${process.pid}`, issue: n }));
      const bud = exec.budget ?? {};
      const holdId = execMod.remoteHoldId(provider); // #5095: the pool account's usage-limit hold key
      const remoteLanes = execMod.providerLanes({ provider, laneArgs, ...(leanIo?.projector ? { checkpointKept: (n) => checkpointMarker(leanIo.projector, batch.id)(n), suspendKept: (n) => suspendMarker(leanIo.projector, batch.id)(n, true, "kept for adopt"), resumeKept: (n) => suspendMarker(leanIo.projector, batch.id)(n, false, "adopted") } : {}), ...(typeof provider.agentOnline === "function" ? { agentOnline: (h) => provider.agentOnline(h) } : {}), ledgerFor, env, secrets: exec.secrets, costPerMinute: bud.costPerMinute ?? 0, holdId,
        ...(Number.isFinite(exec.unreachableWindowMin) ? { unreachableWindowMs: exec.unreachableWindowMin * 60000 } : {}),
        adoptGraceMs: (Number.isFinite(exec.adoptGraceMin) ? exec.adoptGraceMin : 10) * 60000, // #6536
        onReplaced: async ({ issue, oldHost, newHost, offlineMs }) => { // #6536: one decision per re-placed lane
          try { await leanIo.gh(["issue", "comment", String(issue), "-R", repo, "--body", `<!-- FORGE:DECISION -->\nLane re-placed: its pool agent \`${oldHost ?? "unknown"}\` stopped polling for ${Math.round(offlineMs / 60000)} min (adopt_grace_min). The old sandbox is fenced and kept on that agent (never deleted); the lane restarted on \`${newHost ?? "a healthy agent"}\` and resumes from the pushed branch or open PR.`]); } catch { /* best effort */ }
        },
        ...(deps.now ? { now: deps.now } : {}), ...(deps.pollMs ? { pollMs: deps.pollMs } : {}),
        logTail: (h) => { try { return readFileSync(batch.logFile(h.issue), "utf8").slice(-4000); } catch { return ""; } } }); // #4866: a clone failure in the lane log types sandbox.clone
      remoteStop = remoteLanes.stopLane;
      agentList = async () => (await provider.capacity?.())?.agents ?? []; // #6399: per-agent engine and upgrade state, for stale-agent reports
      agentEngine = async () => { // R6: the lane engine of the agent that would run a lane (the best placeable one)
        const best = ((await provider.capacity?.())?.agents ?? []).filter((a) => a.ok && !a.paused).map((a) => a.engine_version).sort((a, b) => cmpVersion(b, a) ?? 0)[0];
        return best ?? null;
      };
      lanes = withPlacement(remoteLanes);
      {
        // #4255: once the budget refuses a remote lane, the rest run as detached host lanes. #4256: hybrid mixes both.
        const local = batchMod.detachedLanes({ batch, cwd, env: laneEnv, script: laneScript, bin: deps.laneBin, pollMs: deps.pollMs, laneArgs, spawnFn: laneSpawn });
        lanes = withPlacement({
          runOne: (n, ln, ctx = {}) => (ctx.remote ? remoteLanes : local).runOne(n, ln, ctx),
          adopt: (n, rec, ctx) => (rec?.remote || rec?.handle ? remoteLanes : local).adopt(n, rec, ctx),
        });
      }
      // #4255: hard execution budget per batch and per host UTC day; every settled sandbox is recorded and reported.
      execConf = exec;
      execBudget = deps.executionBudget ?? execMod.openExecutionBudget({ budget: bud, file: execMod.executionBudgetFile(env), ...(deps.now ? { now: deps.now } : {}) });
      const emitSbx = deps.emitTelemetry ?? makeEmitTelemetry({ repo });
      // #4256: hybrid places each lane from facts (pure placeLane); validation weight is a repo fact, read once per batch.
      const relays = Array.isArray(provider.relays) ? provider.relays : [];
      // #5112: the host-busy guard, shared by hybrid placement and the fallback_local capacity fallback.
      const hostHeadroom = deps.hostHeadroom ?? (() => execMod.hostHeadroom({ cfg: readAdmission(cwd), heavyCfg: readHeavy(cwd) }));
      // #5138: placement and max_remote re-read the batch's live `execution` override (--set-placement / --set-max-remote).
      const liveExec = await import("./lean/live-execution.mjs");
      const verifyMode = (deps.verify !== undefined ? deps.verify : readVerify(cwd))?.mode ?? "local";
      const computeWeight = () => deps.validationWeight ?? execMod.validationWeight({ cwd, precheckCommands: readPrecheckCommands(cwd) ?? [] });
      const weight = liveExec.lazyWeight({ initial: hybrid ? (await Promise.resolve().then(computeWeight).catch(() => null)) ?? { heavy: false, signals: [] } : null, compute: computeWeight });
      const place = (e, n) => (e.mode !== "hybrid" ? execMod.placeLane({ exec: e, needs: needsOf.get(n) ?? [], relays })
        : execMod.placeLane({ exec: e, verifyMode, labels: labelsOf.get(n) ?? [], weight: weight.get(), headroom: hostHeadroom(), needs: needsOf.get(n) ?? [], relays }));
      if (batch.readExecution()?.provider !== true) batch.setExecution({ provider: true });
      // #4540: provider free slots, refreshed in the background (admission is sync); unknown (null) never blocks.
      let usageLast = -Infinity; // #5985: the pool's live load/memory ride the capacity sample
      const { makeCapacitySampler } = await import("./lean/capsample.mjs");
      const sampleCapacity = makeCapacitySampler({ provider, ...(deps.now ? { now: deps.now } : {}), pollMs: deps.pollMs ?? 5000 }); // #4547: online = agents alive, null unknown
      const capacity = () => {
        if (typeof provider.usageHistory === "function" && (deps.now ? deps.now() : Date.now()) - usageLast >= 600000) { usageLast = deps.now ? deps.now() : Date.now(); Promise.resolve().then(() => provider.usageHistory()).then((rows) => { if (Array.isArray(rows)) poolUsage = rows; }, () => {}); }
        return sampleCapacity();
      };
      remote = liveExec.liveRemote({
        hostFallback: readHostFallback(), capacity, isRemote: () => true, identity: () => holdId, ...(exec.fallbackLocal ? { offlineFallback: true, headroom: hostHeadroom, ...(exec.capacityFallbackAfter ? { capacityFallbackAfter: exec.capacityFallbackAfter } : {}) } : {}), onBudget: bud.onBudget ?? "stop", costPerMinute: bud.costPerMinute ?? 0,
        admit: (u) => execBudget.admit(u),
        onUsage: (n, sb, rec) => {
          try { execBudget.record(sandboxBudgetKey(batch.id, sb.id ?? n, rec?.handle?.startedAt ?? rec?.startedAt ?? null), sb); } catch { /* the batch total still counts it */ }
          Promise.resolve(emitSbx({ event: "SANDBOX_USAGE", issue: n, provider: sb.provider, sandbox_id: sb.id, minutes: sb.minutes, cost_usd: sb.cost_usd, batch: batch.id })).catch(() => {});
        },
      }, { exec, readOverride: batch.readExecution, place, onChange: (e) => sink.line(`execution: live placement ${e.mode}, max_remote ${e.maxRemote}`),
        // #5746: a live max_remote left below the pinned value is announced once after FORGEDOCK_MAX_REMOTE_WARN_HOURS (default 6)
        belowPinnedHours: Number(process.env.FORGEDOCK_MAX_REMOTE_WARN_HOURS) || undefined,
        onBelowPinned: (w) => sink.line(`WARNING: execution: live max_remote ${w.maxRemote} has been below the pinned ${w.pinned} for over ${w.hours}h (forgedock orchestrate --set-max-remote ${batch.id} ${w.pinned} restores it)`) });
      sink.line(`execution: ${hybrid ? "hybrid" : "remote"} via ${provider.name}, max_remote ${exec.maxRemote}`);
    } else {
      lanes = withPlacement(batchMod.detachedLanes({ batch, cwd, env: laneEnv, script: laneScript, bin: deps.laneBin, pollMs: deps.pollMs, laneArgs, spawnFn: laneSpawn }));
      if (batch.readExecution()?.provider === true) batch.setExecution({ provider: false }); // #5138: a resume without a provider refuses live remote/hybrid
    }
    // #4376: a cancel stops detached host lanes by SIGTERM to their group (pid-reuse checked by the result path); sandboxes run on unless `--cancel --stop-remote` (#4612).
    const { killLedgerPid } = await import("./lean/effects.mjs");
    const stopLane = deps.stopLane ?? ((n, rec) => (rec?.remote || rec?.handle ? remoteStop?.(n, rec) ?? false : rec?.pid ? killLedgerPid(rec.pid, batch.resultFile(n)) : false));
    // #5241: a cancelled lane that ended gives its issue lease back, unless a live lane of another batch runs the issue.
    const releaseLease = deps.releaseLease ?? (leanIo?.projector ? async (n, _rec, why = {}) => { // #6575: fenced on the lane's lease holder when known; another live batch's lane is never released, logged as LEASE_RELEASED
      await clearLease({ projector: leanIo.projector, issue: n, holder: why.holder ?? null,
        onReleased: ({ issue, holder }) => batch.store.log({ outcome: "lease-released", event: "LEASE_RELEASED", issue, holder, reason: why.reason ?? "ended" }),
        shouldClear: () => !batchMod.batchesOwning(root, repo, n, { exceptId: batch.id }).some((o) => !o.cancelled && o.running) }); } : null);
    const leaseHolderOf = deps.leaseHolderOf ?? (leanIo?.projector ? async (n) => { const l = (await leanIo.projector.readState(n))?.lease; return l?.batch === batch.id && l.until > Date.now() ? l.by ?? null : null; } : null); // #6575: the lane's lease token, read from its FORGE:STATE
    // #6008: hold/pause/keep reach a kept sandbox through the `suspend` marker on the issue's FORGE:STATE (the sandbox cannot read batch files)
    const suspendLane = deps.suspendLane ?? (leanIo?.projector ? suspendMarker(leanIo.projector, batch.id) : null);
    lanes = { ...lanes, stopLane, releaseLease, leaseHolderOf, suspendLane };
  }
  const orch = deps.orchestration ?? readOrchestration(cwd);
  const train = orch.mergeTrain === "on" ? (deps.train ?? (await import("./lean/mergetrain.mjs")).createMergeTrain({ gh: (a) => leanIo.gh(a), repo, batchSize: orch.mergeTrainBatch ?? 4,
    flaky: readYamlList(cwd, "verify", "flaky") ?? [], onBaseRed: async (r) => (await import("./lean/basered.mjs")).reportTrainBaseRed({ ghc: (a) => leanIo.gh(a), repo, ...r }) })) : null; // #5836: off (default) builds nothing; #5838: bisection seams
  // #4965: --auto-children overrides forge.yaml; it is part of plan.argv, so --resume keeps it
  const autoMod = _autoChildren, yamlAuto = readAutoChildren(cwd);
  const autoChildren = { mode: argv.includes("--auto-children") ? autoMod.parseAutoModeFlag(flag(argv, "--auto-children")) : yamlAuto.mode, pollS: yamlAuto.pollS,
    epics: epicsOf(argv) };
  // #4304: recovery lanes run on the core path only (run-issue throws on --recover with full), so a full-path repo gets none.
  const recoveryOn = Boolean(orch.recovery?.maxAttempts) && (deps.enginePath !== undefined ? deps.enginePath : readEnginePath(cwd)) !== "full";
  const stackingOn = (orch.stacking === "plan" || orch.stacking === "full") && (deps.enginePath !== undefined ? deps.enginePath : readEnginePath(cwd)) !== "full"; // #5831: plan lanes run on the core path only
  if (orch.recovery?.maxAttempts && !recoveryOn) sink.line("recovery: off (engine.path is full; recovery lanes run on the core path only)");
  // #5315: a forge.yaml key that is unknown, ignored by this engine path, mistyped or a deprecated alias is named at batch start, never silent.
  try { for (const f of validateForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"), { path: deps.enginePath !== undefined ? deps.enginePath : readEnginePath(cwd) })) sink.line(`config: ${formatFinding(f)}`); } catch { /* no forge.yaml: nothing to validate */ }
  // #4190: usage-limit holds live in the host store keyed by the account the next lane would use.
  const limitsMod = await import("./lean/limits.mjs");
  const limits = deps.limits ?? limitsMod.openLimits(limitsMod.limitsFile(env));
  // #5094: with an account rotator the identity is its current account, and admissions hold only when every account is exhausted.
  const rotator = deps.rotator !== undefined ? deps.rotator : openRotator({ kind: rotatorKind({ execution: readExecution(cwd), env }), env }); // #5205: detected
  const identity = deps.identity ?? (() => limitsMod.laneBackendId(env, rotator));
  const maint = deps.maintenance !== undefined ? deps.maintenance : readMaintenance(cwd);
  const schedMod = await import("./lean/sched.mjs");
  const registry = deps.sched !== undefined ? deps.sched : schedMod.openSched(schedMod.schedDir());
  const overload = deps.overload !== undefined ? deps.overload : registry ? liveOverload(readAdmission(cwd)) : null; // #5174
  const labelNames = async (n, { fresh = false } = {}) => { // #5893: `fresh` re-reads (the readmit decision); the cache serves placement
    if (fresh) { try { await reader.refresh([n]); labelsOf.delete(n); } catch { /* offline: the cached labels */ } } // #5990: one GraphQL call, not a gh spawn per issue
    if (!labelsOf.has(n)) labelsOf.set(n, await reader.labels(n));
    return labelsOf.get(n);
  };
  // #5990: one batched GraphQL refresh for the pass's issues; a failure leaves reads to the TTL cache / per-issue fallback
  reader.beginPass();
  try { await reader.refresh(issues); } catch (e) { process.stderr.write(`gh-reader: refresh failed (${String(e?.message ?? e).slice(0, 120)}); serving cache\n`); }
  reader.endPass("refresh"); // the pass's spawn count against the budget, in schedd.log
  let budget = {};
  if (maint) {
    const mLabels = maint.labels ?? DEFAULT_MAINTENANCE_LABELS;
    for (const l of mLabels) {
      let listed = [];
      try { listed = JSON.parse(await leanIo.gh(["issue", "list", "-R", repo, "--state", "open", "--label", l, "--json", "number,labels", "--limit", "100"])); } catch { listed = []; }
      for (const it of Array.isArray(listed) ? listed : []) {
        const names = (it.labels ?? []).map((x) => x.name);
        if (!labelsOf.has(it.number)) labelsOf.set(it.number, names);
        if (!names.includes("needs-human") && !names.includes(HOLD_LABEL) && !issues.includes(it.number)) issues.push(it.number);
      }
    }
    const classify = async (n) => {
      const names = await labelNames(n);
      const p = names.map((x) => /^priority:P(\d+)$/i.exec(x)?.[1]).find((x) => x !== undefined);
      return { maintenance: names.some((x) => mLabels.includes(x)), priority: p === undefined ? 2 : Number(p) };
    };
    budget = { classify, maintenance: { share: maint.share ?? 0.2, whenIdle: maint.whenIdle ?? true } };
  }
  // forge#4161: milestone drift. Always folds merged milestone lanes into the summary; thresholds and holds only with config.
  let drift = deps.drift;
  if (drift === undefined) {
    const { makeDrift } = await import("./lean/drift.mjs");
    const { affectedFiles } = await import("./orchestrate-preflight.mjs");
    drift = makeDrift({ repo, cwd, io: leanIo, config: readDrift(cwd), stagingBranch: branches.staging ?? "staging", affectedFiles,
      onEvent: (e) => console.log(`#${e.issue} → ${e.detail}`) });
  }
  let lifecycle = deps.lifecycle; // forge#4657: milestone lifecycle; closes at `milestones.close_on`
  if (lifecycle === undefined) {
    const { makeLifecycle } = await import("./lean/lifecycle.mjs");
    lifecycle = makeLifecycle({ gh: leanIo.gh, git: (a) => leanIo.git(a, { cwd }), repo, closeOn: readMilestoneCloseOn(cwd), defaultBranch: branches.default ?? "main" });
  }
  // forge#4667: milestone integration runs (every N lane merges) and the red-streak admission hold; off without forge.yaml ci.workflow.
  let integration = deps.integration;
  if (integration === undefined) {
    const { makeIntegration } = await import("./lean/integration.mjs");
    // forge#5336: the epic journeys run after each child merge (real runs only: injected test seams keep their own io).
    const journeys = deps.leanIo || deps.leanModule || deps.laneScript ? null : (await import("./lean/acceptance.mjs")).makeJourneyRunner({ repo, io: leanIo, cwd });
    integration = makeIntegration({ repo, io: leanIo, cfg: await readIntegration(cwd), pattern: branches.featurePattern ?? undefined, journeys, skeleton: !!journeys, // #5337: the skeleton hold rides the same real-run guard
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)), onEvent: (e) => console.log(`#${e.issue} → ${e.detail}`) });
    try { await integration?.prime(); } catch { /* streaks unknown: nothing is held */ }
  }
  const crossLane = [];
  // #4183: owned-resource GC in preflight and before an admission when the host is near the ceiling (forge.yaml hygiene).
  const gcMod = await import("./gc.mjs");
  // #4361: GC never holds admission for long; what it cannot finish in the budget resumes at the next beforeAdmit interval.
  const GC_BUDGET_MS = 60 * 1000;
  const hygiene = deps.hygiene ?? gcMod.readHygiene(cwd);
  const testDeps = deps.leanIo || deps.leanModule || deps.laneScript;
  const gcRun = !hygiene.auto_gc ? null : deps.gc !== undefined ? deps.gc
    : testDeps ? null : async () => gcMod.runOwnedGc({ probes: gcMod.makeGcProbes({ cwd }), hygiene, budgetMs: GC_BUDGET_MS });
  const reclaimed = { enabled: !!hygiene.auto_gc, items: 0, bytes: 0, preflight: 0, admissions: 0, runs: 0 };
  const nowMs = deps.now ?? (() => Date.now());
  let lastGcAt = null, gcPending = false;
  const runGcPhase = async (phase) => {
    if (!gcRun) return;
    lastGcAt = nowMs();
    try {
      const r = (await gcRun({ phase })) ?? {};
      const n = Number(r.reclaimed) || 0;
      reclaimed.items += n; reclaimed.bytes += Number(r.bytes) || 0; reclaimed.runs++;
      reclaimed[phase === "preflight" ? "preflight" : "admissions"] += n;
      for (const note of r.plan?.notes ?? []) console.log(`gc (${phase}): ${note}`);
      gcPending = Number(r.deferred) > 0;
      if (gcPending) console.log(`gc (${phase}): ${Number(r.deferred)} item(s) deferred to the next admission`);
    } catch (e) { console.log(`gc (${phase}) failed: ${String(e?.message ?? e).slice(0, 200)}`); }
  };
  if (background) runGcPhase("preflight"); else await runGcPhase("preflight"); // never rejects; `lastGcAt` is set at once, so the first admissions skip GC (#7010)
  const GC_ADMISSION_INTERVAL_MS = 5 * 60 * 1000;
  const beforeAdmit = !gcRun ? null : async () => {
    if (lastGcAt !== null && nowMs() - lastGcAt < GC_ADMISSION_INTERVAL_MS) return;
    let near = false;
    try {
      const { nearCeiling } = await import("./lean/admission.mjs");
      const host = deps.host ?? (await import("./lean/effects.mjs")).makeHostProbe();
      near = await nearCeiling({ cfg: readAdmission(cwd), host, ratio: hygiene.max_host_load_ratio, minFreeGb: hygiene.min_free_gb }); // #5421: disk pressure triggers GC too
    } catch { near = false; }
    if (near || gcPending) await runGcPhase("admission");
  };
  // #4318: SIGINT/SIGTERM of a foreground dispatcher run the batch-exit relabel, then exit 128+signo (the lane pattern above).
  let exitRelabel = null, interrupted = false;
  const on = deps.processOn ?? ((s, f) => process.on(s, f)), off = deps.processOff ?? ((s, f) => process.removeListener(s, f));
  const exitProc = deps.exit ?? ((c) => process.exit(c));
  const SIGNO = { SIGINT: 2, SIGTERM: 15 };
  const handlers = daemon ? {} : Object.fromEntries(Object.keys(SIGNO).map((sig) => [sig, async () => {
    if (interrupted) return;
    interrupted = true;
    try { if (exitRelabel) await exitRelabel(`interrupted by ${sig}`); } catch { /* exit anyway */ }
    exitProc(128 + SIGNO[sig]);
  }]));
  for (const [sig, f] of Object.entries(handlers)) on(sig, f);
  // #4409: longest-first admission; lane estimates from the size label, a post-deploy-only body and this repo's run history.
  let estimate = deps.estimate;
  if (estimate === undefined) {
    let history = {};
    try { const { readLocalRuns } = await import("./stats/local-source.mjs"); history = laneHistory(readLocalRuns(dir), repo); } catch { history = {}; }
    estimate = async (n, { body }) => estimateLaneMinutes({ labels: await labelNames(n), body, history });
  }
  // #4866: lane preflight (pool auth/version, PATH shim loops, gh fields): failing checks hold admission, re-checked each pass.
  let preflight = deps.preflight === undefined ? null : deps.preflight;
  if (deps.preflight === undefined && !testDeps) {
    const laneCheck = await import("./lean/lanecheck.mjs");
    const hostIo = await laneCheck.hostLaneIo({ env });
    preflight = async () => (await laneCheck.runLaneChecks({ exec: execForNeeds, env, io: hostIo })).filter((c) => !c.ok);
  }
  // #5992: the base is probed once per (repo, base sha) on the dispatcher, before any sandbox launch; a red verdict holds admissions.
  let baseProbe = deps.baseProbe === undefined ? null : deps.baseProbe;
  const guardCmds = readInvariants(cwd) ?? [];
  if (deps.baseProbe === undefined && !testDeps && guardCmds.length) {
    const { probeBase } = await import("./lean/basered.mjs"), { runCheckCommand } = await import("./lean/effects.mjs");
    const baseRef = readBranches(cwd).staging ?? readBranches(cwd).default ?? "main", vcfg = readVerify(cwd) ?? {};
    const gitIn = (a) => leanIo.git(a, { cwd });
    const readSha = makeBaseSha({ git: gitIn, cwd, ref: baseRef }); // #7046: one ls-remote a minute, a fetch only for a new sha
    const hostProbe = () => probeBase({ repo, base: baseRef, commands: guardCmds, readSha, git: gitIn, runCommand: runCheckCommand, cwd, env, timeoutMs: (vcfg.precheckTimeoutSeconds ?? 300) * 1000 });
    baseProbe = hostProbe;
    // #6528: with a pool router the probe runs as a sandbox job and its verdict is cached per base sha in the router; no router keeps the host probe.
    if (["pool", "remote"].includes(execMode())) {
      try {
        const { poolRouterConfig } = await import("./lean/execution.mjs"), rt = poolRouterConfig({ env });
        if (rt?.endpoint) {
          const { httpTransport } = await import("./lean/sandbox-remote.mjs"), { makePoolProbe, routerVerdicts, routerHttp } = await import("./lean/basered-pool.mjs");
          const poolProbe = makePoolProbe({ transport: httpTransport({ endpoint: rt.endpoint, token: rt.token }), verdicts: routerVerdicts(routerHttp(rt)), ...(vcfg.baseCheckWaitSeconds ? { maxHoldMs: vcfg.baseCheckWaitSeconds * 1000 } : {}) });
          baseProbe = () => poolProbe({ repo, base: baseRef, commands: guardCmds, readSha, git: gitIn, timeoutMs: (vcfg.precheckTimeoutSeconds ?? 300) * 1000 });
        }
      } catch { baseProbe = hostProbe; }
    }
  }
  // #6482: a red staging push CI on a lane merge files one fix issue linked to the merging PR (once per dispatcher pass at most, throttled there).
  let stagingRed = deps.stagingRed === undefined ? null : deps.stagingRed;
  if (deps.stagingRed === undefined && !testDeps && readBranches(cwd).staging) {
    const { stagingRedPass } = await import("./lean/stagingred.mjs"), stagingRef = readBranches(cwd).staging, stagingState = {};
    stagingRed = () => stagingRedPass({ gh: (a) => leanIo.gh(a), read: pollGh, repo, staging: stagingRef, state: stagingState });
  }
  // #6525: with forge.yaml branches.staging_red_label set, an open tracker holds admission of staging lanes (the lane's merge gate re-checks it)
  let stagingRedGate = deps.stagingRedHold === undefined ? null : deps.stagingRedHold;
  if (deps.stagingRedHold === undefined && !testDeps && readBranches(cwd).stagingRedLabel) {
    const { stagingRedHold } = await import("./lean/staging-red-hold.mjs"), br = readBranches(cwd);
    stagingRedGate = { staging: br.staging || "staging", check: () => stagingRedHold({ gh: (a) => leanIo.gh(a), repo, label: br.stagingRedLabel }) };
  }
  const { hostMissingTools } = await import("./lean/toolplace.mjs");
  const envHold = deps.envHold !== undefined ? deps.envHold : testDeps ? null : {
    version: () => scheddMod.readInstalledVersion() ?? ENGINE_VERSION,
    envFingerprint: () => batchMod.envFingerprint(batch.readPlan()?.env),
    envValues: () => batch.readPlan()?.env ?? null, // #5931
    agents: async () => (agentList ? agentList() : []), // #6399
    agentVersion: async () => (agentEngine ? agentEngine() : null), // R6: re-admission of a remote lane checks the agent that will run it
    missingTools: async (tools) => { const p = batch.readPlan()?.env, e = p ? scheddMod.mergeEnv(process.env, p) : env; return hostMissingTools(tools, { path: e.PATH ?? e.Path ?? "" }); },
  };
  // #4785: decisions and the frozen contract's validate commands too. #5824: one view per issue; the plan pass's view is
  // used once by the runner's first read (no second gh call), later reads (requeue, --add) see the live body.
  const planViews = new Map();
  const viewOf = async (n) => {
    const v = await viewIssue(reader.spawn, repo, n, "title,body,labels,comments,author,milestone"); // #6333: labels always (host-capability placement reads the lane kind)
    if ("milestone" in v) milestoneOf.set(n, v.milestone?.title ?? null);
    trustedOf.set(n, bodyTrusted(v));
    if (maint || registry || hybrid) labelsOf.set(n, (v.labels ?? []).map((x) => x.name));
    needsOf.set(n, placementNeeds(v, execForNeeds));
    if (execForNeeds?.relay) prefetchOf.set(n, relayPrefetchCommands(v, execForNeeds.relay));
    return v;
  };
  const readBody = async (n) => { const v = planViews.get(n); planViews.delete(n); return (v ?? await viewOf(n)).body; };
  // #5824: the dependency DAG is built in code and printed as the plan table at a fresh start; a resume keeps the planned one.
  const dagMod = await import("./lean/dag.mjs");
  let dag = plan?.dag ?? null;
  if (!resumeId && deps.planDag !== false) {
    try {
      const views = new Map();
      await (await import("./lean/pmap.mjs")).mapLimit(issues, 6, async (n) => {
        try { const v = await viewOf(n); planViews.set(n, v); views.set(n, dagMod.planView(v, { trusted: trustedOf.get(n) === true })); } catch { /* unreadable: no edges; the runner reads it again */ }
      });
      dag = dagMod.buildDag(issues, views, { exists: (p) => existsSync(join(cwd, p)) });
      for (const l of dagMod.formatPlan(issues, views, dag, { parallel, parallelFrom: flag(argv, "--parallel") != null ? "--parallel" : "default" })) sink.line(l);
      batch.writePlan({ ...batch.readPlan(), dag: { edges: dag.edges, overlaps: dag.overlaps } });
    } catch (e) { sink.line(`plan: n/a (${String(e?.message ?? e).split("\n")[0].slice(0, 160)})`); }
  }
  // #5988: the cheap login probe (`claude auth status`, no model call) on the account the rotator names; ok on exit 0.
  const authProbeOf = () => async ({ configDir = null } = {}) => {
    const { spawnSync } = await import("node:child_process");
    const r = spawnSync("claude", ["auth", "status"], { timeout: 15000, stdio: "ignore", env: { ...process.env, ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}) } });
    return { ok: !r.error && r.status === 0 };
  };
  let rows, childFields = null; // #4965: the host gh's accepted `issue list --json` fields, read once from its help
  const healthCheck = (checkpoint) => batchHealth.runCheck({ batch, checkpoint, config: healthConf, repo, now: healthNow,
    resolve: (cands) => batchHealth.resolvedOnGithub(cands, (a) => leanIo.gh(a), repo),
    statelessOf: (st) => batchHealth.statelessOnGithub(st, (a) => leanIo.gh(a), repo),
    drainedOf: async () => { // #6666: a standing --select batch with nothing workable, while other open issues remain
      const sel = flag(argv, "--select"); if (!sel) return null;
      const { selectArgs, parseSelected, allOpenArgs, eligibility } = await import("./lean/reconcile.mjs");
      const open = parseSelected(await leanIo.gh(selectArgs(repo, sel)));
      if (!open || open.length) return null;
      const e = eligibility(await leanIo.gh(allOpenArgs(repo)), []);
      return e?.total ? { excluded: e.total, summary: Object.entries(e.groups).sort((a, z) => z[1].length - a[1].length).slice(0, 6).map(([k, v]) => `${k} ${v.length}`).join(", ") } : null;
    },
    alert: (text, health) => batchHealth.deliverAlert({ text, batchId: batch.id, health, sink, gh: (a) => leanIo.gh(a), repo, config: healthConf, epics: epicsOf(argv), ...(deps.notify ? { notify: deps.notify } : {}) }) });
  let healthTimers = { cancel: () => {} };
  try { healthTimers = batchHealth.scheduleChecks({ batch, created: healthCreated, config: healthConf, now: healthNow, ...(deps.healthTimer ? { setTimer: deps.healthTimer.set, clearTimer: deps.healthTimer.clear } : {}), check: healthCheck }); } catch { /* health is advisory */ }
  let rampProbe = {};
  try { rampProbe = (deps.host ?? (await import("./lean/effects.mjs")).makeHostProbe()); } catch { rampProbe = {}; } // #5845: the live cap subtracts lanes still ramping
  try { // #5847: report the effective concurrency, its source and a missing forge.yaml; never blocks a batch
    const host = { cores: () => cpus().length, memAvailableMb, rampingMb: rampProbe.rampingMb };
    const d = schedMod.describeConcurrency({ parallel, parallelFrom: flag(argv, "--parallel") != null ? "--parallel" : "default", cwd, yamlFound: existsSync(join(cwd, "forge.yaml")),
      ...(registry ? { registryCap: registry.cap(), globalParallel: orch.globalParallel ?? null, derivedCap: liveLaneCap(null, { cfg: readAdmission(cwd), host })() } : {}) });
    for (const l of [d.line, ...d.warnings]) sink.line(l);
  } catch { /* advisory */ }
  try {
    rows = await orchestrate({
      ...(train ? { train } : {}),
      ...(estimate ? { estimate } : {}),
      beforeAdmit,
      ...(preflight ? { preflight } : {}),
      ...(baseProbe ? { baseProbe } : {}),
      ...(stagingRed ? { stagingRed } : {}),
      ...(stagingRedGate ? { stagingRedHold: stagingRedGate } : {}),
      ...(orch.blockedLabel ? { getBlocked: makeBlockedPoll({ reader, label: orch.blockedLabel, issues: () => [...issues, ...batch.readAdded(), ...reader.trackedIssues()], fallback: async () => JSON.parse(await leanIo.gh(["issue", "list", "-R", repo, "--label", orch.blockedLabel, "--state", "open", "--limit", "200", "--json", "number"])).map((x) => x.number) }) } : {}), // #4773, #6529: one GraphQL batch per tick, the list read as fallback
      trusted: (n) => trustedOf.get(n) === true,
      autoChildren,
      ...(autoMod.addsEpicChildren(autoChildren.mode) ? { getChildren: async () => ({ list: await autoMod.readChildList({ gh: (a) => leanIo.gh(a), repo, fields: childFields ??= await autoMod.hostListFields((a) => leanIo.gh(a)) }), elsewhere: autoMod.liveElsewhere({ batchMod, root, self: batch.id, repo }) }) } : {}),
      ...(select ? { select, reconcile: await makeReconcile({ select, repo, leanIo, orch, lane, argv, cwd, pollGh }) } : {}),
      issues, parallel, prefilter, sandboxPrefilter: Boolean(prefilter), resolveLane: laneOf, store: batch.store, getParallel: batch.readParallel, getClearBreaker: batch.peekClearBreaker, consumeClearBreaker: batch.readClearBreaker, ackClearBreaker: batch.ackClearBreaker, getAdded: batch.readAdded, getRequeued: batch.readRequeued, getCancelled: batch.readCancel, getHeld: batch.readHeld, takeEdgeReleases: batch.takeEdgeReleases,
      // #6568: a runtime edge on a host-task tracker clears when its checkbox line is ticked or a "Dependency satisfied" FORGE:DEPENDENCY comment names it
      trackerLineTicked: deps.trackerLineTicked ?? (async (d, line, n) => trackerLineTicked(JSON.parse(await pollGh(["issue", "view", String(d), "-R", repo, "--json", "body"])).body ?? "", line, n)),
      satisfiedDeps: deps.satisfiedDeps ?? (async (n) => satisfiedDepsOf(JSON.parse(await pollGh(["issue", "view", String(n), "-R", repo, "--json", "comments"])).comments ?? [])), expireHolds: batch.expireHolds, getPause: batch.readPause, expirePause: batch.expirePause, getHoldInfo: batch.readHoldInfo, authProbe: authProbeOf(), onEscalate: async ({ detail, issues: affected }) => { // #5988: the 30 min backend.auth escalation: notify + one issue comment
        const text = `BATCH AUTH OUTAGE ${batch.id}\n  ${detail}\n  recovery: forgedock orchestrate --resume ${batch.id}`;
        await batchHealth.deliverAlert({ text, batchId: batch.id, health: null, sink, gh: (a) => leanIo.gh(a), repo, config: { ...healthConf, issue: null }, epics: [], ...(deps.notify ? { notify: deps.notify } : {}) });
        const n = [...affected].sort((x, y) => x - y)[0];
        if (Number.isInteger(n) && repo) { try { await leanIo.gh(["issue", "comment", String(n), "-R", repo, "--body", `<!-- FORGE:AUTH-OUTAGE batch=${batch.id} -->\n${text}`]); } catch { /* best effort */ } }
      },
      onUncheckedBase: async ({ issue: n, sha, detail }) => { // #7048: the issue says why its lane started on an unchecked base
        if (repo) await leanIo.gh(["issue", "comment", String(n), "-R", repo, "--body", `<!-- FORGE:BASE_UNCHECKED ${String(sha ?? "").slice(0, 12)} -->\nThis lane was launched without a base check verdict: ${detail}.\n\nIf a repo-wide guard fails in this lane, the base may already have been red.`]);
      },
      ...(typeof remote?.quarantineAgent === "function" ? { quarantineAgent: (q) => remote.quarantineAgent(q) } : {}), ...(typeof remote?.reseedCache === "function" ? { reseedCache: (q) => remote.reseedCache(q) } : {}), getGates: batch.readGates, baseWait: baseWaits.size ? baseWaitOf(baseWaits, { io, leanIo, cwd }) : null, ...lanes,
      breaker: orch.breaker, maxDeferrals: orch.maxDeferrals, engineFiledCap: orch.maxEngineFiled, ...(Number.isInteger(orch.transientRetries) ? { transientRetries: orch.transientRetries } : {}), ...(deps.pollMs ? { pollMs: deps.pollMs } : {}), ...budget, limits, identity, rotator, batchId: batch.id, drift, lifecycle, integration,
      ...(registry ? { sched: { registry, batch: batch.id, repo, cap: liveLaneCap(orch.globalParallel ?? null, { cfg: readAdmission(cwd), host: { cores: () => cpus().length, memAvailableMb, rampingMb: rampProbe.rampingMb } }), exclusive: true }, priorityOf: async (n) => schedMod.priorityFromLabels(await labelNames(n)) } : {}),
      // #5174: hold new local admissions while loadavg/cores is above engine.overload_load_per_core (host-wide batches only)
      ...(overload ? { overload } : {}),
      ...(leanIo.ghRate?.admission ? { ghRate: leanIo.ghRate.admission } : {}), // GitHub API budget: hold admissions near the rate-limit ceiling
      ...(remote ? { remote, usageRows: () => poolUsage, repoSlug: repo } : {}),
      // #4267: mechanical needs-human outcomes are recovered in the batch; every runner decision is a FORGE:DECISION.
      ...(recoveryOn ? { recovery: orch.recovery } : {}),
      ...(stackingOn ? { stacking: orch.stacking, ...(orch.stacking === "full" ? { readPrReady: async (n) => (await makeProjector(io, { repo }).readState(n))?.prReady ?? null } : {}) } : {}), // #5831, #5832: PR-ready is read from the dependency lane's FORGE:STATE
      decide: deps.decide ?? (async (d) => {
        if (d?.issue == null) { sink.line(`decision: ${d?.what} (why: ${d?.why}; alternative: ${d?.alternative})`); return; }
        const body = `## Decision (batch ${batch.id})\n**What**: ${d.what}\n**Why**: ${d.why}\n**Alternative**: ${d.alternative}`;
        // #5592: runner decisions are a section of the issue's one FORGE:STATUS comment (last 5 kept), not a comment per requeue
        try { const { postStatusSection } = await import("./lean/statuscomment.mjs"); const { capComment } = await import("./lean/render.mjs"); await postStatusSection({ gh: (a) => leanIo.gh(a), repo, issue: d.issue, markers: ["FORGE:DECISION"], text: body, cap: capComment }); } catch { /* best effort: the batch log keeps the row */ }
      }),
      // A recovery that ended for good without the lane relabelling it (engine-error, deferred): needs-human back, one comment.
      relabelNeedsHuman: deps.relabelNeedsHuman ?? makeRelabelNeedsHuman({ gh: (a) => leanIo.gh(a), repo }),
      markRecovering: deps.markRecovering ?? makeMarkRecovering({ gh: (a) => leanIo.gh(a), repo }), // #5647
      // #4481: a requeued or resumed issue that was closed or whose lane PR merged meanwhile is not run again
      ...(plan?.forced || deps.claimCheck === null ? {} : { claimCheck: deps.claimCheck ?? makeClaimCheck({ gh: claimGh, repo }) }), // #6742: an open PR from outside the pipeline holds the issue (--force at start lifts it)
      dispatchCheck: deps.dispatchCheck !== undefined ? deps.dispatchCheck : makeDispatchCheck({ gh: (a) => leanIo.gh(a), reader, repo, batchId: batch.id, owner: plan?.forced ? null : (n) => batchMod.dispatchOwner(root, repo, n, batch.id) }),
      // #5204: the engine version is saved with the batch state, so a resume after an upgrade names it on each interrupted lane
      version: ENGINE_VERSION,
      // #5805: engine/env-caused failures that would repeat are held and re-admitted on an install version change, a --set-env, or the
      // missing tool appearing on the lanes' PATH (the batch's pinned env over the daemon's); off under the test seams
      ...(envHold ? { envHold } : {}),
      // #5755: one env issue per env.* signature; the affected product issues wait on it (off under the test seams)
      ...((deps.envIssue !== undefined ? deps.envIssue : testDeps ? null : makeEnvIssue({ gh: (a) => leanIo.gh(a), repo })) ? { envIssue: deps.envIssue !== undefined ? deps.envIssue : makeEnvIssue({ gh: (a) => leanIo.gh(a), repo }) } : {}),
      // #5204: an interrupted, requeued lane runs nothing until it is dispatched again: workflow:building comes off (best effort)
      onInterrupted: deps.onInterrupted ?? (async (n) => leanIo.gh(["issue", "edit", String(n), "-R", repo, "--remove-label", "workflow:building"]).catch(() => {})),
      // #4387: an out-of-set dependency labelled needs-human is not pulled into the batch
      issueLabels: labelNames,
      // #5893: a held needs-human root is released only when the label's removal event post-dates the newest FORGE:NEEDS_HUMAN comment
      heldFacts: deps.heldFacts ?? (async (n) => {
        // #6102: one timestamp per line, so empty pages add nothing (joined per-page arrays broke on an empty page)
        const ev = String(await leanIo.gh(["api", `repos/${repo}/issues/${n}/events`, "--paginate", "--jq", ".[] | select(.event==\"unlabeled\" and .label.name==\"needs-human\") | .created_at"])).split("\n").map((l) => l.trim()).filter(Boolean);
        const cs = JSON.parse(await leanIo.gh(["issue", "view", String(n), "-R", repo, "--json", "comments"])).comments ?? [];
        const blk = cs.filter((c) => String(c.body ?? "").includes("<!-- FORGE:NEEDS_HUMAN"));
        const last = blk[blk.length - 1];
        const ask = cs.filter((c) => /FORGE:ASK key=/.test(String(c.body ?? ""))).pop();
        const t = (x) => Date.parse(x);
        return { removals: ev.map(t), removedAt: Math.max(...ev.map(t), -Infinity), blockedAt: last ? t(last.createdAt) : NaN, askKey: ask ? (/FORGE:ASK key=([^\s>]+)/.exec(String(ask.body))?.[1] ?? "") : "" };
      }),
      // #5986: per-issue attempts ledger and input-hash admission (off under the test seams)
      ...((deps.attempts !== undefined ? deps.attempts : testDeps ? null : true) ? { attempts: deps.attempts !== undefined ? deps.attempts : makeAttemptsSeam({ gh: (a) => leanIo.gh(a), repo, engineVersion: ENGINE_VERSION, hostVersion: scheddMod.readInstalledVersion?.() ?? null, sandboxVersion: deps.sandboxVersion ?? null, cfg: { maxAttempts: orch.maxAttemptsPerIssue, maxIdentical: orch.maxIdenticalSignature, ...issueCapsOf(orch) } }) } : {}),
      // #7029: null for an issue, else the PR's state; a pull request is never queued as a lane
      pullState: deps.pullState !== undefined ? deps.pullState : async (n) => (await import("./lean/merge-refusal.mjs")).pullStateOf({ gh: (a) => leanIo.gh(a), repo, n }),
      // #4725: a closed (completed) dependency is satisfied even when it still carries a stale needs-human label
      // #5152: a NOT_PLANNED close labelled workflow:merged, or a decomposition whose sub-issues all closed, is delivered: CLOSED
      issueState: async (n) => {
        const v = JSON.parse(await leanIo.gh(["issue", "view", String(n), "-R", repo, "--json", "state,stateReason,labels"]));
        if (v.state !== "CLOSED" || String(v.stateReason ?? "COMPLETED").toUpperCase() === "COMPLETED") return v.state;
        return ["merged", "moved"].includes(await closedScope({ gh: (a) => leanIo.gh(a), repo, issue: n, labels: v.labels })) ? "CLOSED" : "CLOSED_NOT_PLANNED";
      },
      // #4318: a dispatcher signal relabels the queued recoveries before it exits (the daemon resumes its batches instead)
      ...(daemon ? {} : { onExit: (fn) => { exitRelabel = fn; } }),
      // #4454: the daemon's shutdown stop; orchestrate throws batch.stopped, so no report is written and a resume adopts the lanes
      ...(signal ? { signal } : {}),
      // #4525: a parked needs-human PR is merged with its moved base: clean or union-resolved merges are pushed, other conflicts reported
      ...(deps.syncParked !== undefined ? (deps.syncParked ? { syncParked: deps.syncParked } : {}) : orch.baseSync?.enabled !== true ? {} : { syncParked: async ({ pr, last }) => {
        try {
          const v = JSON.parse(await leanIo.gh(["pr", "view", String(pr), "-R", repo, "--json", "state,headRefName,baseRefName,isCrossRepository"]));
          if (v.state !== "OPEN" || v.isCrossRepository) return { status: "unchanged" };
          const { execFile } = await import("node:child_process"), { promisify } = await import("node:util");
          const run = promisify(execFile);
          return await (await import("./lean/basesync.mjs")).syncParked({ git: async (a, o = {}) => String((await run("git", a, { cwd: o.cwd ?? cwd, maxBuffer: 1 << 24 })).stdout), base: v.baseRefName, branch: v.headRefName,
            unionGlobs: orch.baseSync?.unionGlobs ?? [], last });
        } catch (e) { return { status: "error", detail: String(e?.message ?? e).slice(0, 160) }; }
      } }),
      conflicting: deps.conflicting ?? (async (_n, pr) => {
        try { return JSON.parse(await leanIo.gh(["pr", "view", String(pr), "-R", repo, "--json", "mergeable"]))?.mergeable === "CONFLICTING"; } catch { return false; }
      }),
      onCrossLane: (e) => {
        crossLane.push(e);
        sink.line(`cross-lane: #${e.issue} (${e.lane}) depends on #${e.dependency} (${e.dependencyLane}); its fix will not be on ${e.lane}: re-milestone #${e.dependency} or wait for a milestone sync`);
      },
      readBody, logicalDeps: (n) => dagMod.logicalDepsOf(dag, n), // #5824: the plan's logical edges
      onUpdate: (r) => sink.row(r),
    });
  } finally { for (const [sig, f] of Object.entries(handlers)) off(sig, f); healthTimers.cancel(); }
  try { await integration?.settle?.(); } catch { /* best effort: the state block is the record */ }
  const report = ["\n" + formatTable(rows), ...formatOutcomeLists(rows)];
  const pfLine = formatPrefilterSummary(rows);
  if (pfLine) report.push(pfLine);
  let heavyStats = null; // #4169: live heavy-semaphore queue next to the per-phase waits the lanes reported
  try { heavyStats = deps.heavyStats !== undefined ? deps.heavyStats : (await import("./lean/heavy.mjs")).openHeavy(schedMod.schedDir()).stats(); } catch { heavyStats = null; }
  const trainLine = train ? (await import("./lean/mergetrain.mjs")).formatTrainSummary(train.stats()) : null; // #5836
  if (trainLine) report.push(trainLine);
  { const tl = formatMergeThroughput(rows, Date.now() - (Date.parse(batch.startedAt ?? batch.started_at ?? "") || NaN)); if (tl) report.push(tl); } // #5839
  const waitLine = formatWaitSummary(rows, heavyStats);
  if (waitLine) report.push(waitLine);
  report.push(formatLedgerSummary(rows)); // #4908: per-phase wall time, n/a without ledger rows
  try { report.push(...formatPhaseComparison(rows, readBaselineRows({ excludeId: batch.id }))); } catch { report.push("phases vs prev7d: n/a"); } // #5649: read-only baseline, never fails the report
  const precheckLine = formatPrecheckSummary(rows); // #4331
  if (precheckLine) report.push(precheckLine);
  const firstPassLine = formatFirstPassSummary(rows); // #4362
  if (firstPassLine) report.push(firstPassLine);
  const turnLine = formatTurnSummary(rows); // #4392
  if (turnLine) report.push(turnLine);
  const estLine = formatEstimateSummary(rows); // #4409
  if (estLine) report.push(estLine);
  try { // #4402: $/merge, turns, context, retries by cause, no-action lanes, issue quality, acceptance; never fails a batch
    const { batchEfficiency, formatEfficiencyLines } = await import("./stats/efficiency.mjs");
    report.push(...formatEfficiencyLines(await (deps.efficiency ?? batchEfficiency)({ batchDir: batch.dir, runsDir: dir, repo, gh: (a) => leanIo.gh(a), rows })));
  } catch (e) { report.push(`efficiency: n/a (${String(e?.message ?? e).split("\n")[0].slice(0, 160)})`); }
  try { report.push(...await (await import("./stats/churn.mjs")).readChurn({ gh: (a) => leanIo.gh(a), repo, issues: rows.map((r) => r.issue).filter(Number.isInteger) })); } catch { /* #5979: churn lines never fail a batch */ }
  try { // #6080: unhappy lanes by LANE_AUDIT class (trusted comments only); best effort, never fails a batch
    const q = await import("./lean/lane-audit-query.mjs");
    const { parseAudit, LANE_AUDIT_MARKER } = await import("./lean/lane-audit.mjs");
    const { isTrustedIssueComment } = await import("./lean/prefilter.mjs");
    const unhappy = [...new Set(rows.filter((r) => Number.isInteger(r.issue) && r.outcome != null && !["merged", "invalid", "decomposed"].includes(r.outcome)).map((r) => r.issue))];
    const audits = [];
    for (const n of unhappy) {
      const raw = await leanIo.gh(["api", "--paginate", `repos/${repo}/issues/${n}/comments?per_page=100`, "--jq", `.[] | select(.body | contains("<!-- ${LANE_AUDIT_MARKER}")) | {body, user, author_association} | tojson`]);
      for (const l of String(raw).split("\n").filter(Boolean)) {
        try { const c = JSON.parse(l); const au = isTrustedIssueComment(c) ? parseAudit(c.body) : null; if (au) audits.push({ ...au, issue: n }); } catch { /* skip a malformed comment */ }
      }
    }
    report.push(...q.formatAuditRollup(rows, audits));
  } catch { /* #6080: the audit roll-up never fails a batch */ }
  report.push(await budgetReportLine({ cwd, repo, gh: (a) => leanIo.gh(a) })); // #5278: month usage, projection and any auto switch to local-first
  const adequacyLine = formatTestAdequacySummary(rows); // #5449
  if (adequacyLine) report.push(adequacyLine);
  try { const cl = (await import("./lean/stacking.mjs")).formatCascadeSummary(rows); if (cl) report.push(cl); } catch { /* #5833: the cascade line never fails a batch */ }
  const shadowLine = formatShadowSummary(rows); // #4398
  if (shadowLine) report.push(shadowLine);
  const decompLine = formatDecompositionSummary(rows); // #4396
  if (decompLine) report.push(decompLine);
  let day = null;
  try { day = execBudget ? execBudget.dayTotals() : null; } catch { day = null; }
  const sbxLine = formatSandboxSummary(rows, { budget: execConf?.budget ?? null, day });
  if (sbxLine) report.push(sbxLine);
  let removedEdges = [];
  if (dag?.edges?.length) try { // #5824: planned edges an operator removed (body edited) before the batch ended
    removedEdges = await dagMod.falseHolds(dag, async (n) => { const v = await viewIssue(leanIo.gh, repo, n, "body,author"); return dagMod.declaredDeps(n, { body: v.body, trusted: bodyTrusted(v) }); });
    report.push(dagMod.formatFalseHolds(dag, removedEdges));
  } catch { report.push("false holds: n/a"); }
  if (crossLane.length) report.push(`cross-lane edges: ${crossLane.map((e) => `#${e.issue} (${e.lane}) → #${e.dependency} (${e.dependencyLane})`).join(", ")}`);
  if (rows.some((r) => r.outcome === "held")) report.push(`held issues stay pending: forgedock orchestrate --resume ${batch.id}`);
  report.push(formatReclaimed(reclaimed));
  try { // #4354: fail-soft alerts for the batch's repo from the local run logs, last; nothing when none fired
    const [{ computeAlerts }, { readLanes }, { readAlertConfig }] = await Promise.all([import("./stats/aggregate.mjs"), import("./stats/local-source.mjs"), import("./stats/index.mjs")]);
    report.push(...formatAlertLines(computeAlerts(readLanes(dir), { repo, ...(deps.alertConfig ?? readAlertConfig(cwd)) })));
  } catch { /* alerts never fail a batch */ }
  for (const l of report) sink.line(l);
  const ok = rows.every((r) => ["merged", "invalid", "decomposed"].includes(r.outcome));
  // #4917: a batch with any pending issue is not finished: no report, so a resume or the daemon picks it up
  let unfinished = false;
  try { unfinished = (batch.pendingIssues().length > 0 || batch.unrunAdds().length > 0 || batch.unrunRequeues().length > 0) && !batch.readCancel(); } catch { unfinished = false; } // a cancel ends the batch for good
  if (!unfinished) try { batch.writeReport({ rows, crossLane, ok, reclaimed, ...(rows.some((r) => r.stacked) ? { cascades: (await import("./lean/stacking.mjs")).cascadeRate(rows) } : {}), ...(dag?.edges ? { dag: { planned: dag.edges.length, falseHolds: removedEdges } } : {}), report: report.join("\n") }); } catch { /* the report is a cache of the rows */ }
  try { await healthCheck("end"); } catch { /* #5167: health never fails a batch */ }
  return { rows, crossLane, batch: batch.id, reclaimed, ok };
}

/**
 * #5152: how a CLOSED issue's scope ended, read from its labels rather than its `stateReason` (a NOT_PLANNED close of
 * delivered work, legacy or not, is never dropped scope): "merged" (`workflow:merged`), "moved" (`workflow:decomposed`
 * whose trusted FORGE:DECOMPOSED sub-issues are all closed), "moving" (decomposed, a sub-issue open or unreadable), or null
 * (no delivery label: `stateReason` decides). `labels` is a `gh --json labels` or REST label list. Never throws.
 */
export async function closedScope({ gh, repo, issue, labels }) {
  const names = (Array.isArray(labels) ? labels : []).map((l) => String(l?.name ?? l));
  if (names.includes("workflow:merged")) return "merged";
  if (!isDecomposedRecord({ labels })) return null;
  // decomposedSubissues reads `repos/{owner}/{repo}/...`: pin the placeholder to this batch's repo
  const io = { gh: (a) => gh(a.map((x) => String(x).replace("{owner}/{repo}", repo))) };
  let subs = null;
  try { subs = await decomposedSubissues(issue, io); } catch { subs = null; }
  if (!subs) return "moving";
  for (const s of subs) {
    try {
      const v = JSON.parse(String(await gh(["issue", "view", String(s), "-R", repo, "--json", "state"])));
      if (String(v?.state ?? "").toUpperCase() !== "CLOSED") return "moving";
    } catch { return "moving"; }
  }
  return "moved";
}

/**
 * #4481: the dispatch-time "already done" check: `{outcome:"merged", pr}` when the issue's own lane PR
 * (`feat/issue-N-lean`) merged, `{outcome:"invalid"}` when the issue is closed without one, else null. Anything
 * unreadable (no state, non-JSON, a non-array PR list, a gh error) is null: the lane runs.
 * Release review #4500: an OPEN issue reopened after that PR merged (a failed acceptance probe, #4399, or an operator
 * reopening it for rework) is new work, so the lane runs; an unreadable reopen history also runs the lane.
 */
export function makeDispatchCheck({ gh, reader = null, repo, owner: batchOwner = null, batchId = null }) {
  const json = async (args) => { try { return JSON.parse(String(await gh(args))); } catch { return null; } };
  /** Latest `reopened` event time (ms) on the issue, 0 when never reopened, null when unreadable. */
  const lastReopen = async (n) => {
    try {
      const out = String(await gh(["api", `repos/${repo}/issues/${n}/events`, "--paginate", "--jq", '.[] | select(.event == "reopened") | .created_at']));
      return out.split("\n").map((l) => Date.parse(l.trim())).filter(Number.isFinite).reduce((a, b) => Math.max(a, b), 0);
    } catch { return null; }
  };
  return async (n) => {
    // #5990: the cached batch read (last good value when GitHub is unreachable); the per-issue spawn only without a reader
    const iss = reader ? await reader.get(n).then((e) => ({ state: e.state, stateReason: e.stateReason, labels: (e.labels ?? []).map((name) => ({ name })) }), () => null)
      : await json(["issue", "view", String(n), "-R", repo, "--json", "state,stateReason,labels"]);
    const state = typeof iss?.state === "string" ? iss.state.toUpperCase() : null;
    const notPlanned = String(iss?.stateReason ?? "").toUpperCase().replace(/\s/g, "_") === "NOT_PLANNED";
    const prs = await json(["pr", "list", "-R", repo, "--head", `feat/issue-${n}-lean`, "--state", "merged", "--json", "number,mergedAt", "--limit", "1"]);
    const pr = Array.isArray(prs) && Number.isInteger(prs[0]?.number) ? prs[0].number : null;
    if (pr !== null && state === "OPEN") {
      const mergedAt = Date.parse(prs[0]?.mergedAt ?? "");
      const reopened = await lastReopen(n);
      if (reopened === null || !Number.isFinite(mergedAt)) return null;
      if (reopened > mergedAt) {
        // #6973: a trusted FORGE:AWAITING_RELEASE note newer than the reopen: still merged, awaiting release (the reopen undid a premature close)
        const { awaitingNoteAt } = await import("./lean/merged-park.mjs");
        const note = await awaitingNoteAt({ gh, repo, issue: n }).catch(() => null);
        if (!(note > reopened)) return null;
      }
    }
    // #5592: a merged or closed issue keeps no needs-human / parked:* / remediation-queue (a verify reopen returned null above)
    if (pr !== null || state === "CLOSED") { const { clearPipelineLabels } = await import("./lean/statuscomment.mjs"); await clearPipelineLabels({ gh, repo, issue: n, labels: iss?.labels }); }
    if (pr !== null) return { outcome: "merged", pr, detail: `PR #${pr} already merged` };
    if (state === "CLOSED") {
      // #5152: workflow:merged / a fully closed decomposition is delivered whatever the stateReason; a decomposition still
      // moving is a completed close (its dependents' lanes wait on the sub-issues); only an unlabelled NOT_PLANNED is dropped scope
      const scope = await closedScope({ gh, repo, issue: n, labels: iss?.labels });
      if (scope === "merged") return { outcome: "merged", detail: "issue closed, workflow:merged" };
      if (scope === "moved") return { outcome: "merged", detail: "issue decomposed; all sub-issues closed" };
      if (scope === "moving") return { outcome: "invalid", detail: "issue closed: decomposed, sub-issues still open" };
      return notPlanned ? { outcome: "invalid", detail: "issue closed (not planned)", final: true } : { outcome: "invalid", detail: "issue closed" }; // #4687: final = its dependents stay skipped
    }
    // #4920: a live lease held by another lane, read from GitHub (any batch, any host, across restarts): no lane, no sandbox.
    // Release review #4931: never the open feat/issue-N-lean PR here. That branch is this issue's own lane, which a
    // relaunch or recovery lane resumes by design; a lane still running on it holds the lease.
    // #5471: another live batch of the repo runs / holds the issue: no lane here (--force on the batch lifts it)
    const other = state === "OPEN" && batchOwner ? batchOwner(n) : null;
    if (other) return { outcome: "deferred", code: "batch.owned", detail: `owned by ${other}` };
    const owner = state === "OPEN" ? await otherLaneOwner({ gh, repo, issue: n, checkPr: false, selfBatch: batchId }).catch(() => null) : null;
    if (owner) return { outcome: "deferred", code: "lease.held", detail: owner.detail };
    return null;
  };
}

/**
 * #4318: the batch runner's needs-human relabel. Re-reads the issue first: closed, a live FORGE:STATE lease (the runner
 * never holds one, so it is another actor's), or a merged fix not reopened since (#5759) → "skipped". Label first: a failed label add → "failed" with no comment (a
 * resume retries); then the capped FORGE:NEEDS_HUMAN comment, whose failure keeps the label → true.
 */
export function makeRelabelNeedsHuman({ gh, repo, now = () => Date.now() }) {
  return async ({ issue, evidence, parked = null }) => {
    const { stateOf } = await import("./lean/context.mjs");
    try {
      const v = JSON.parse(await gh(["issue", "view", String(issue), "-R", repo, "--json", "state,body,labels,closedByPullRequestsReferences"]));
      if (String(v?.state ?? "").toUpperCase() === "CLOSED") return "skipped";
      const lease = stateOf(v?.body)?.lease;
      if (lease && Number(lease.until) > now()) return "skipped";
      // #5759: a fix that already merged (any head) is not parked; an issue reopened after the merge still is
      const { mergedEvidence } = await import("./lean/merged-park.mjs");
      if (await mergedEvidence({ gh, repo, issue, view: v })) return "skipped";
    } catch { /* unreadable: relabel as before */ }
    // #4656: a mechanical park carries its code and PR on `parked:<code>` and joins the remediation queue, not the human queue.
    if (parked?.code) {
      const { parkedLabel, REMEDIATION_QUEUE_LABEL } = await import("./engine/outcome-codes.mjs");
      const { parkedRelabel } = await import("./lean/parked-relabel.mjs");
      if (!(await parkedRelabel({ gh, repo, issue, code: parked.code })).ok) return "failed"; // #5466: needs-human stays unless the replacement labels landed
      try {
        const { capComment } = await import("./lean/render.mjs");
        const { postUpsert } = await import("./lean/statuscomment.mjs");
        // #5592: one PARKED comment per issue, edited in place (the marker still leads the body)
        await postUpsert({ gh, repo, issue, markers: ["FORGE:PARKED"], attrs: `code=${parked.code}${parked.pr ? ` pr=${parked.pr}` : ""}`, cap: capComment,
          body: `## Parked (\`${parked.code}\`)\nCode: \`${parked.code}\`\nPR: ${parked.pr ? `#${parked.pr}` : "none"}\nQueue: \`${REMEDIATION_QUEUE_LABEL}\` (\`/work-on:remediate\`)\n${evidence}` });
      } catch { /* best effort */ }
      return true;
    }
    // #4656: a human-owned wait is `needs-human:external` and its comment names the owner and the unblock condition.
    {
      const external = { owner: "", unblock: "" }; // the default non-parked relabel is a human-owned wait
      const { NEEDS_HUMAN_EXTERNAL_LABEL } = await import("./engine/outcome-codes.mjs");
      // #4725: a recorded premise that already holds is not a blocker; an identical owner ask links to its entry instead of a new one.
      const prem = await import("./lean/needs-human-premise.mjs");
      const predicate = prem.parsePredicate(evidence);
      if (predicate && await prem.evalPredicate(predicate, { repo, io: { gh, pkgVersion: prem.registryPkgVersion }, now: now() }) === true) return "skipped";
      const reg = await prem.registerAsk({ repo, io: { gh }, issue, ask: String(evidence ?? "") });
      const extra = [prem.premiseAnnotation(predicate), reg.existing ? `Same owner ask as #${reg.existing} (one ask, linked): answering it unblocks this issue too.` : ""].filter(Boolean).join("\n");
      try { await gh(["issue", "edit", String(issue), "-R", repo, "--add-label", `needs-human,${NEEDS_HUMAN_EXTERNAL_LABEL}`, "--remove-label", RECOVERING_LABEL]); } catch { return "failed"; } // #5647: needs-human and recovering never coexist
      try {
        const { capComment } = await import("./lean/render.mjs");
        await gh(["issue", "comment", String(issue), "-R", repo, "--body", capComment(`<!-- FORGE:NEEDS_HUMAN external=true -->\n## Needs human (external)\nOwner: ${external.owner || "unassigned (name an owner)"}\nUnblock condition: ${external.unblock || "unstated (name the condition that unblocks this issue)"}\n${extra ? `${extra}\n` : ""}${evidence}${!reg.existing && reg.entry ? `\n\n${reg.entry}` : ""}`)]);
      } catch { /* best effort */ }
      return true;
    }
  };
}


/**
 * #5647: a recovery lane is queued, so the issue shows `workflow:recovering` instead of `needs-human`. The label is added and read
 * back before needs-human goes (a failure rolls the add back and keeps needs-human); then one FORGE:RECOVERING comment is upserted.
 * Returns true | "failed".
 */
export function makeMarkRecovering({ gh, repo }) {
  return async ({ issue, code, attempt, max }) => {
    const n = String(issue);
    try { await gh(["label", "create", RECOVERING_LABEL, "-R", repo, "--force", "--color", "C5DEF5", "--description", "Pipeline: automatic recovery in flight. Managed by ForgeDock."]); } catch { /* exists, or no rights: the add says */ }
    try {
      await gh(["issue", "edit", n, "-R", repo, "--add-label", RECOVERING_LABEL]);
      const names = (JSON.parse(await gh(["issue", "view", n, "-R", repo, "--json", "labels"]))?.labels ?? []).map((l) => l?.name);
      if (!names.includes(RECOVERING_LABEL)) throw new Error("label not applied");
      await gh(["issue", "edit", n, "-R", repo, "--remove-label", "needs-human,needs-human:external"]);
    } catch {
      try { await gh(["issue", "edit", n, "-R", repo, "--remove-label", RECOVERING_LABEL]); } catch { /* needs-human is still on */ }
      return "failed";
    }
    try {
      const { capComment } = await import("./lean/render.mjs");
      const { postUpsert } = await import("./lean/statuscomment.mjs");
      await postUpsert({ gh, repo, issue, markers: ["FORGE:RECOVERING"], cap: capComment, body: `## Recovering (attempt ${attempt}/${max})\nrecovering (${code}), attempt ${attempt}/${max}: the watchdog is rebuilding this issue; \`needs-human\` appears only if recovery is exhausted.` });
    } catch { /* best effort */ }
    return true;
  };
}

/**
 * #5755: one env issue per failure signature. `ensure` finds the open issue carrying the signature marker (or files it) and comments the
 * newly affected product issues, which get `waiting-dependency`; `isClosed` reads its state. Best effort per call; ensure returns the number or throws.
 */
export function makeEnvIssue({ gh, repo }) {
  const mark = (sig) => `<!-- FORGE:ENVSIG ${createHash("sha256").update(sig).digest("hex").slice(0, 16)} -->`;
  const list = (issues) => issues.map((i) => `#${i}`).join(", ");
  return {
    ensure: async ({ sig, code, issues = [], evidence = "", number = null }) => {
      // #6302: a host-capability defect is keyed on code + capability names, never on the builder's prose
      const caps = code === OUTCOME_CODES.ENV_CAPABILITY_REMOTE ? detectNeeds(evidence).join(",") : "";
      if (caps) sig = `${code}|${caps}`;
      const m = mark(sig);
      let no = Number.isInteger(number) ? number : null;
      if (no) {
        try { await updateWaiters({ ghc: gh, repo, number: no, add: issues }); } catch { /* best effort */ }
      } else {
        const body = withWaiters(`Environment defect \`${code}\` (engine/env, not product code). Affected: ${list(issues)}. They wait on this issue and are requeued when it closes.\n\n\`\`\`\n${String(evidence).slice(0, 3000)}\n\`\`\`\n\n${m}`, issues);
        try { await gh(["label", "create", ENV_ISSUE_LABEL, "-R", repo, "--force", "--color", "FBCA04", "--description", "Engine-filed environment defect. Never batch work; managed by ForgeDock."]); } catch { /* exists, or no rights: the create falls back to no label */ }
        const r = await ensureFiledIssueDetailed({ ghc: gh, repo, key: m, title: `fix(env): ${code} (${sig.split("|")[1] ?? ""})`, body, occurrence: "", labels: [ENV_ISSUE_LABEL] }); // #6299
        no = r.number;
        if (no && !r.created) { try { await updateWaiters({ ghc: gh, repo, number: no, add: issues }); } catch { /* best effort */ } }
      }
      for (const i of issues) { try { await gh(["issue", "edit", String(i), "-R", repo, "--add-label", "waiting-dependency"]); } catch { /* best effort */ } }
      return no;
    },
    /** #6238: `issue` no longer waits on env issue `number`; closes it with a note when its waiter list empties. */
    release: ({ number, issue }) => withIssueLock({ repo, number }, async () => { // #6261: update, empty check and close are one step
      const r = await updateWaiters({ ghc: gh, repo, number, remove: [issue], locked: true });
      if (r.hadBlock && r.waiters.length === 0 && r.state === "OPEN") {
        await gh(["issue", "comment", String(number), "-R", repo, "--body", `No issue waits on this any more (last: #${issue} closed, delivered or released). Closing; it reopens if the defect recurs.`]);
        const acc = await (await import("./lean/acceptance.mjs")).closeGuard({ io: { gh }, repo, issue: number }); // #6493
        if (!acc.ok) return false;
        await gh(["issue", "close", String(number), "-R", repo]);
        return true;
      }
      return false;
    }),
    /** #6483: an engine-filed issue judged invalid is closed as not planned; its waiters re-admit when the closed state is read. True when closed. */
    retire: ({ number }) => withIssueLock({ repo, number }, async () => {
      const v = JSON.parse(await gh(["issue", "view", String(number), "-R", repo, "--json", "state"]));
      if (v?.state !== "OPEN") return false;
      await gh(["issue", "comment", String(number), "-R", repo, "--body", "The lane judged this engine-filed issue invalid. Closing as not planned; its waiting issues are requeued. It reopens if the defect recurs."]);
      await gh(["issue", "close", String(number), "-R", repo, "--reason", "not planned"]);
      return true;
    }),
    isClosed: async (number) => JSON.parse(await gh(["issue", "view", String(number), "-R", repo, "--json", "state"]))?.state === "CLOSED",
  };
}

/** The batch report's "reclaimed" line (#4183). */
export function formatReclaimed(r) {
  if (!r?.enabled) return "reclaimed: off (hygiene.auto_gc: false)";
  const b = r.bytes, size = b >= 1073741824 ? `${(b / 1073741824).toFixed(1)}G` : b >= 1048576 ? `${(b / 1048576).toFixed(1)}M` : b >= 1024 ? `${Math.round(b / 1024)}K` : `${b}B`;
  return `reclaimed: ${r.items} item(s), ${size} (preflight ${r.preflight}, admissions ${r.admissions})`;
}

/** #6975: schedd's live-SHA gate for the close-once-live pass (one per daemon process). */
let scheddDueGate = null;
/** #7046: the parked sweep's own read store, so its label edits never drop what the hosted batches cached. */
let scheddSweepStore = null;

/** #4627: the daemon's timer callback: re-run the due windowed post-deploy checks of the cwd repo. No repo, no work. */
async function scheddDue() {
  const io = makeIo();
  const repo = await resolveDefaultRepo(io);
  if (!repo) return;
  const { sweepDue } = await import("./lean/postdeploy-monitor.mjs");
  const leanIo = (await import("./lean/effects.mjs")).makeLeanIo({ repo });
  await sweepDue({ repo, cwd: process.cwd(), io: leanIo, onResult: probeEventSink(repo) });
  const { makePollGh, makePollStore } = await import("./lean/gh-poll.mjs");
  scheddSweepStore ??= makePollStore(); // #7046: an unchanged parked issue is not read again on every 15 min pass
  await sweepParkedFollowups({ repo, io: leanIo, pollRead: (gh, updatedAt) => makePollGh({ gh, repo, updatedAt, store: scheddSweepStore, admission: leanIo.ghRate?.admission ?? null, maxAgeMs: 2 * 3600_000 }) }); // #4689: re-queue parked post-deploy follow-ups on the same pass
  await sweepOrphanPrFollowups({ repo, io: leanIo }); // #5505: close open PRs whose issue is closed
  try { const rr = await import("./lean/rollup-runner.mjs"); await rr.sweepRollups({ repo, cwd: process.cwd(), io: leanIo, minIntervalMs: rr.DAILY_MS }); } catch { /* best effort (#6716): daily rollup measurement */ }
  // #6973/#6975: the close-once-live pass (live-due.mjs: reopen repair, closing-keyword sweep of hand merges, capped live reconcile),
  // only when the live SHA moved or every DUE_EVERY_MS; the summary and every verified/capped/error row go to the daemon log
  try {
    const due = await import("./lean/live-due.mjs");
    scheddDueGate ??= due.makeDueGate();
    const g = await scheddDueGate.due({ repo, io: leanIo, cwd: process.cwd() });
    if (g.go) {
      const log = (m) => console.log(`schedd due: ${m}`);
      const res = await due.dueReconcile({ repo, io: leanIo, cwd: process.cwd(), log });
      g.mark();
      const { formatReconcileSummary } = await import("./lean/live-reconcile.mjs");
      const rec = res.reconcile;
      if (rec.live && rec.rows.some((r) => r.outcome !== "awaiting-promotion" && r.outcome !== "tracked")) log(formatReconcileSummary(rec));
      for (const r of rec.rows) if (r.outcome === "verified" || r.outcome === "capped" || r.outcome === "error") log(`live reconcile #${r.issue} → ${r.outcome}${r.detail ? ` (${r.detail})` : ""}`);
    }
  } catch { /* best effort: an unknown live SHA is a no-op */ }
  try { const prem = await import("./lean/needs-human-premise.mjs"); await prem.sweepPremises({ repo, io: { gh: (a) => leanIo.gh(a), pkgVersion: prem.registryPkgVersion } }); } catch { /* best effort (#4725) */ } // clear needs-human whose recorded premise now holds
  try { // #4894: opt-in nightly live selftest (forge.yaml selftest.nightly_interval_hours); best effort
    const { nightlyDue, launchNightly } = await import("./lean/selftest-nightly.mjs");
    // Detached child: the harness calls back into this daemon (orchestrate --add), so it must never run on its event loop.
    const launch = () => launchNightly({ cli: fileURLToPath(new URL("./forgedock.mjs", import.meta.url)), repo });
    await nightlyDue({ repo, cwd: process.cwd(), io: leanIo, launch });
  } catch { /* never stops the other sweeps */ }
}

/** #5505: close or follow up the open lane PRs whose issue is closed (orphan-pr sweep); never throws. */
async function sweepOrphanPrFollowups({ repo, io, dryRun = false }) {
  try {
    const { sweepOrphanPrs } = await import("./lean/orphan-pr.mjs");
    const base = readBranches().staging ?? "staging";
    return await sweepOrphanPrs({ repo, cwd: process.cwd(), io, base, dryRun });
  } catch { return []; }
}

/** #4689: re-evaluate the parked post-deploy follow-ups of the repo (promotion, due date, check now defined); never throws. */
async function sweepParkedFollowups({ repo, io, dryRun = false, pollRead = null }) {
  try {
    const { sweepParked } = await import("./lean/parked-sweep.mjs");
    const branches = readBranches();
    return await sweepParked({ repo, cwd: process.cwd(), io, dryRun, pollRead, defaultBranch: (await import("./lean/prefilter.mjs")).lazyDefaultBranch({ io, repo, cwd: process.cwd(), configured: branches.default }), preconditionCmd: readPreconditionCmd(), minAge: await readPostDeployMinAge() });
  } catch { return []; }
}

/** #6802: tick/strike ledger lines whose source issue closed; never throws. */
async function sweepLedgerFollowups({ repo, io, dryRun = false }) {
  try { const m = await import("./lean/ledger-sweep.mjs"); return await m.sweepLedgers({ repo, io, dryRun }); } catch { return []; }
}

/**
 * `forgedock schedd` (foreground; for a systemd-user unit: `ExecStart=forgedock schedd`) · `forgedock schedd status` (#4192)
 */
export async function scheddFromCli(argv, deps = {}) {
  const schedd = await import("./lean/schedd.mjs");
  const dir = deps.scheddDir ?? (await import("./lean/sched.mjs")).schedDir();
  if (argv[0] === "status") {
    let sock;
    try { sock = await schedd.connectDaemon({ dir, spawnDaemon: null }); } catch { console.log("schedd: not running"); return { running: false }; }
    let st;
    try { st = await schedd.request(sock, { op: "status" }, undefined, { timeoutMs: deps.statusMs ?? schedd.REQUEST_MS }); }
    catch (e) {
      if (e?.code !== "schedd.timeout") throw e;
      console.log(`schedd: not responding (${e.message}); see ${schedd.scheddPaths(dir).log}`);
      process.exitCode = 1;
      return { running: true, responding: false };
    }
    console.log(`schedd: pid ${st.pid}, ${st.batches.length} batch(es)${Number.isFinite(st.lastTick) ? `, last tick ${Math.round((Date.now() - st.lastTick) / 1000)} s ago` : ""}`);
    for (const b of st.batches) {
      const age = b.lastProgressAgeSec == null ? "no progress yet" : `last progress ${b.lastProgressAgeSec}s ago`;
      const pend = b.pendingAdds?.length ? `, pending adds: ${b.pendingAdds.map((n) => `#${n}`).join(" ")}` : "";
      const ln = b.lanes ? `, running ${b.lanes.running}/${b.lanes.k} (local ${b.lanes.local}, remote ${b.lanes.remote})` : "";
      const alive = b.lanesAliveAgeSec == null ? "" : `, lanes alive ${b.lanesAliveAgeSec}s ago`;
      console.log(`  ${b.id}${b.running ? "" : " (not hosted)"}: ${age}${ln}${alive}${pend}`);
      for (const l of b.stages ?? []) console.log(`    ${l}`); // #6245
    }
    for (const l of schedd.sharedPendingLines(st.batches)) console.log(l); // #5471
    if (st.host) { const h = formatOverload(st.host) ?? formatHostLoad(st.host); if (h) console.log(`schedd: ${st.host.overloaded ? h : `host ${h}`}`); } // #5174
    if (st.orphaned?.length) console.log(`schedd: ${st.orphaned.length} orphaned batch(es) (not hosted, pending issues, idle over 7 days): ${st.orphaned.slice(0, 3).map((o) => o.id).join(" ")}${st.orphaned.length > 3 ? " …" : ""} (forgedock orchestrate --gc-orphans cancels them)`);
    if (st.abandoned?.length) console.log(`schedd: abandoned ${st.abandoned.length} batch(es) not hosted and idle past the abandon age: ${st.abandoned.slice(0, 3).join(" ")}${st.abandoned.length > 3 ? " …" : ""} (forgedock orchestrate --resume <id> reopens one)`); // #5531
    if (st.rehosted?.length) console.log(`schedd: re-hosted ${st.rehosted.length} batch(es) not hosted and idle past the abandon age: ${st.rehosted.slice(0, 3).join(" ")}${st.rehosted.length > 3 ? " …" : ""}`); // #5531
    for (const u of st.unhosted ?? []) console.log(`schedd: batch ${u.id} is not hosted but has ${u.pending.length} pending: ${u.pending.map((n) => `#${n}`).join(" ")} (forgedock orchestrate --resume ${u.id})`);
    return { running: true, ...st };
  }
  if (argv[0] === "watchdog") { // #4780: run by the schedd watchdog timer; signals a live daemon whose heartbeat went stale
    const health = await import("./lean/schedd-health.mjs");
    const i = argv.indexOf("--stall-sec"), sec = i >= 0 ? Number(argv[i + 1]) : NaN;
    if (i >= 0 && !(sec > 0)) throw new Error("usage: forgedock schedd watchdog [--stall-sec N]");
    // #5806: a down daemon with unfinished daemon batches (pending, no report/cancel, breaker not tripped) is started again (systemd unit when installed, else a detached daemon)
    const bm = await import("./lean/batch.mjs");
    const unfinished = () => { const root = bm.batchRoot(); return bm.listBatches(root).filter((id) => { try { const b = bm.openBatch(root, id); const br = b.store.peek()?.breaker; return !!b.readPlan()?.daemon && !b.isTerminal() && b.pendingIssues().length > 0 && !(br && !br.transport); } catch { return false; } }); };
    const start = () => { if (schedd.unitState() === null) schedd.defaultSpawn({ dir }); else schedd.startUnit(); };
    const unit = deps.unitState ?? schedd.unitState; // #5966: active unit but no daemon is alerted and the unit restarted
    const batchVerdicts = () => schedd.batchVerdicts(bm.batchRoot());
    return (deps.watchdog ?? health.watchdog)({ dir, ...(sec > 0 ? { stallMs: sec * 1000 } : {}), unfinished, start, restart: () => schedd.restartUnit(), batchVerdicts, unit });
  }
  if (argv.length) throw new Error("usage: forgedock schedd [status | watchdog [--stall-sec N]]");
  (deps.renice ?? (await import("./lean/schedd-health.mjs")).bestEffortRenice)(); // #4780: lanes must not starve the scheduler
  process.title = "forgedock-schedd"; // distinctive name for OOM-killer avoid lists and ps (#4673)
  const d = await (deps.startDaemon ?? schedd.startDaemon)({ dir, runBatch: (a) => runBatch({ ...a, daemon: true, deps: deps.batchDeps ?? {} }), exit: deps.exit ?? ((c) => process.exit(c)), ...(deps.due !== undefined ? { due: deps.due } : { due: scheddDue }),
    ...(deps.daemonPreflight !== undefined ? { preflight: deps.daemonPreflight } : deps.batchDeps ? {} : { preflight: async () => { const lc = await import("./lean/lanecheck.mjs"); return (await lc.runLaneChecks({ exec: readExecution(process.cwd()), io: await lc.hostLaneIo() })).filter((c) => !c.ok); } }) });
  if (!d.running) {
    // #4775: under systemd, exiting here (code 0) makes `Restart=always` loop while another daemon holds the lock: stand by, take over when it dies
    if (!(deps.standby ?? Boolean(process.env.INVOCATION_ID))) return d;
    const wait = deps.standbyMs ?? 5000, alive = deps.alive ?? ((await import("./lean/sched.mjs")).pidAlive);
    do await (deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(wait); while (alive(d.owner));
    return scheddFromCli(argv, deps);
  }
  // #4454: a signal stops the hosted batch loops, then releases the lock and socket, then exits 128+signo
  schedd.exitOnSignals(d, { ...(deps.processOn ? { on: deps.processOn } : {}), ...(deps.exit ? { exit: deps.exit } : {}) });
  await d.closed;
  await d.settled?.(); // #5984: a self-stop keeps spawning/probing the successor after `closed`; exiting now would leave no daemon
  // #5966 R1: a handover whose successor never listened re-hosted the batches in a new daemon; follow it to its end
  let cur = d;
  while (cur.rehosted?.()) { cur = cur.rehosted(); await cur.closed; await cur.settled?.(); }
  // #5966: a self-initiated stop (handover, stall recovery, lost socket) exits non-zero so systemd restarts the unit instead of leaving a zombie
  const code = cur.stopCode?.();
  if (code) (deps.exit ?? ((c) => process.exit(c)))(code);
  return { running: false, ...(code ? { exitCode: code } : {}) };
}

/**
 * `forgedock pool router [install] | enroll [--cpus N --mem GB] | status | upgrade [agent] | remove <agent>` (#4544)
 * The built-in remote compute pool (`bin/pool/`). `pool router` runs in the foreground (for a systemd-user unit:
 * `ExecStart=forgedock pool router`); `router install` installs that unit. `enroll` prints the one-time install command.
 */
export async function poolFromCli(argv, deps = {}) {
  const { runPoolCli } = await import("./pool/cli.mjs");
  return (deps.runPoolCli ?? runPoolCli)(argv, deps.poolDeps ?? {});
}

/**
 * `forgedock limits show` · `forgedock limits clear <id>|--all` (#4190)
 * Usage-limit holds are kept per account (backend identity) in `~/.forge/limits.json` (or `FORGEDOCK_LIMITS_FILE`) and
 * shared by every batch on the host. `show` lists the active holds (identity, reset time, source; `*` marks the account
 * this shell's lanes would use); `clear` drops one hold or all of them, so held batches admit on their next pass.
 */
export async function limitsFromCli(argv, deps = {}) {
  const limitsMod = await import("./lean/limits.mjs");
  const limits = deps.limits ?? limitsMod.openLimits(limitsMod.limitsFile());
  const rotator = deps.rotator !== undefined ? deps.rotator : openRotator({ kind: rotatorKind({ execution: readExecution(process.cwd()), env: process.env }) }); // #5094, #5205: detected
  const current = (deps.identity ?? (() => limitsMod.laneBackendId(process.env, rotator)))();
  const usage = "usage: forgedock limits show | forgedock limits clear <id>|--all";
  const [sub, arg] = argv;
  if (!sub || sub === "show") {
    const holds = limits.list();
    if (!holds.length) console.log(`no usage-limit holds (this account: ${current})`);
    for (const h of holds) console.log(`${h.id === current ? "*" : " "} ${h.id}  until ${new Date(h.until).toISOString()}  source ${h.source ?? "-"}`);
    for (const a of rotator?.accounts ?? []) console.log(`  ${rotator.kind} account ${a.n} (${rotator.accountIdentity(a.n)}): 5h ${a.stale ? "(stale)" : `${a.fiveHourPct}%`} resets ${new Date(a.fiveHourResetMs).toISOString()}`); // #5205: a passed reset is unknown, not its old %
    return { holds, current };
  }
  if (sub === "clear") {
    if (arg === "--all") { const n = limits.clearAll(); console.log(`cleared ${n} usage-limit hold(s)`); return { cleared: n }; }
    if (!arg || arg.startsWith("--")) throw new Error(usage);
    if (!limits.clear(arg)) throw new Error(`no active usage-limit hold for ${arg}`);
    console.log(`cleared usage-limit hold for ${arg}`);
    return { cleared: 1 };
  }
  throw new Error(usage);
}

/**
 * `forgedock decisions list [--stale] [--refresh] [--repo OWNER/NAME] [--base REF]` (#4695): the anchored decisions of the
 * local index (`~/.forge/decisions/`); `--refresh` rebuilds it from the repo's FORGE:DECISION comments first; `--stale`
 * lists the active ones with an anchor that matches no file on the base ref (default HEAD). Read-only apart from the index.
 */
export async function decisionsFromCli(argv, deps = {}) {
  const dec = await import("./lean/decisions.mjs");
  const usage = "usage: forgedock decisions list [--stale] [--refresh] [--repo OWNER/NAME] [--base REF]";
  const [sub, ...rest] = argv;
  if (sub !== "list") throw new Error(usage);
  const flag = (n) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : null; };
  const run = deps.exec ?? (async (cmd, args) => String((await pexec(cmd, args, { maxBuffer: 64 * 1024 * 1024, timeout: 60000 })).stdout));
  const repo = flag("--repo") ?? String(await run("gh", ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"])).trim();
  if (rest.includes("--refresh")) {
    const jq = '.[] | select(.body | startswith("<!-- FORGE:DECISION {")) | {body, user, author_association, issue_url} | tojson';
    const lines = String(await run("gh", ["api", "--paginate", `repos/${repo}/issues/comments?per_page=100`, "--jq", jq])).split("\n").filter(Boolean);
    const { isTrustedIssueComment } = await import("./lean/prefilter.mjs");
    const recs = [];
    for (const l of lines) {
      try {
        const c = JSON.parse(l);
        const r = isTrustedIssueComment(c) ? dec.parseDecisionComment(c.body, { issue: Number(/(\d+)$/.exec(c.issue_url ?? "")?.[1]) || null }) : null;
        if (r) recs.push(r);
      } catch { /* skip a malformed comment */ }
    }
    dec.writeDecisionIndex(repo, recs);
  }
  const all = dec.foldDecisions(dec.readDecisionIndex(repo));
  let rows = all.filter((d) => d.status !== "superseded").map((d) => ({ decision: d, dead: [] }));
  if (rest.includes("--stale")) rows = dec.staleDecisions(all, String(await run("git", ["ls-tree", "-r", "--name-only", flag("--base") ?? "HEAD"])).split("\n").filter(Boolean));
  for (const { decision: d, dead } of rows) console.log(`${d.id}  #${d.issue ?? "?"}  ${d.choice}  [${d.anchors.join(", ")}]${dead.length ? `  stale: ${dead.join(", ")}` : ""}${d.supersedes ? `  supersedes ${d.supersedes}` : ""}`);
  if (!rows.length) console.log(rest.includes("--stale") ? "no stale decisions" : "no active decisions");
  return { rows };
}

/**
 * `forgedock audits [--repo OWNER/NAME] [--version X | --since-version X] [--signature S] [--class C] [--active] [--json]` (#6077):
 * queries the repo's FORGE:LANE_AUDIT comments (trusted authors only). `--active` = active, not fixed_in_later, current version
 * (highest engine_version seen, or --version), grouped per signature with count and lanes. Read-only.
 */
export async function auditsFromCli(argv, deps = {}) {
  const q = await import("./lean/lane-audit-query.mjs");
  const { parseAudit, LANE_AUDIT_MARKER } = await import("./lean/lane-audit.mjs");
  const usage = "usage: forgedock audits [--repo OWNER/NAME] [--version X | --since-version X] [--signature S] [--class C] [--active] [--json]";
  const valued = new Set(["--repo", "--version", "--since-version", "--signature", "--class"]);
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (valued.has(a)) { if (argv[i + 1] == null || argv[i + 1].startsWith("--")) throw new Error(usage); opts[a] = argv[++i]; }
    else if (a === "--active" || a === "--json") opts[a] = true;
    else throw new Error(usage);
  }
  const run = deps.exec ?? (async (cmd, args) => String((await pexec(cmd, args, { maxBuffer: 64 * 1024 * 1024, timeout: 60000 })).stdout));
  const repo = opts["--repo"] ?? String(await run("gh", ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"])).trim();
  const jq = `.[] | select(.body | contains("<!-- ${LANE_AUDIT_MARKER}")) | {body, user, author_association, issue_url} | tojson`;
  const lines = String(await run("gh", ["api", "--paginate", `repos/${repo}/issues/comments?per_page=100`, "--jq", jq])).split("\n").filter(Boolean);
  const { isTrustedIssueComment } = await import("./lean/prefilter.mjs");
  const audits = [];
  for (const l of lines) {
    try {
      const c = JSON.parse(l);
      if (!isTrustedIssueComment(c)) continue;
      const a = parseAudit(c.body);
      if (!a) continue;
      audits.push({ ...a, issue: Number(/(\d+)$/.exec(c.issue_url ?? "")?.[1]) || a.issue || null });
    } catch { /* skip a malformed comment */ }
  }
  const rows = q.filterAudits(audits, { version: opts["--version"], sinceVersion: opts["--since-version"], signature: opts["--signature"], class: opts["--class"] });
  const out = opts["--active"] ? q.summarizeActive(rows, { currentVersion: opts["--version"] ?? q.highestVersion(audits) }) : rows;
  console.log(opts["--json"] ? JSON.stringify(out, null, 2) : q.formatAudits(out, { active: Boolean(opts["--active"]) }));
  return { rows: out };
}

/**
 * The inputs both `forgedock check` and `forgedock check precheck` plan from, resolved once so they cannot disagree with the
 * engine's own precheck: the engine's plan file (else this checkout's forge.yaml), the changed files and the test map.
 * `picked` is the change-scoped plan over the learned commands alone; the precheck self-check re-plans with the CI-derived jobs.
 */
async function resolvePrecheckInputs({ repo, base: baseArg, git, readJson, usage, pre, fsp, deps = {} }) {
  const { readTestMap, readTestMapAtRef } = await import("./lean/testmap.mjs");
  const plan = await readJson(pre.CHECK_PLAN_FILE);
  const base = baseArg ?? plan?.base;
  if (!base) throw Object.assign(new Error(`check: no check plan from the engine; pass --base REF\n${usage}`), { exitCode: 2 });
  const verify = plan ? { mode: plan.mode, precheckTotalSeconds: plan.precheckTotalSeconds, precheckTimeoutSeconds: plan.precheckTimeoutSeconds, invariants: Array.isArray(plan.invariants) ? plan.invariants : [] } : { ...parseVerify({}), ...(readVerify(repo) ?? {}) };
  const learned = plan ? plan.learned : readPrecheckCommands(repo) ?? [];
  const maxMinutes = plan ? plan.maxMinutes : readPrecheckBudget(repo);
  // the engine's changed files (lean.mjs changedFiles: base...HEAD still differing from base), plus uncommitted work
  const names = (x) => String(x ?? "").split("\n").map((f) => f.trim()).filter(Boolean);
  const touched = names(await git(["diff", "--name-only", `${base}...HEAD`])), differs = new Set(names(await git(["diff", "--name-only", base, "HEAD"])));
  const files = [...new Set([...touched.filter((f) => differs.has(f)), ...names(await git(["diff", "--name-only", "HEAD"])), ...names(await git(["ls-files", "-o", "--exclude-standard"]))])]
    .filter((f) => !f.startsWith(".forge-lean/"));
  const testMap = (await readTestMapAtRef(git, base)) ?? (await readTestMap([repo], (p) => fsp.readFile(p, "utf8")));
  const picked = pre.planPrecheck({ testMap, files, learned, maxMinutes, verify });
  return { plan, base, verify, learned, maxMinutes, files, testMap, picked };
}

/**
 * `forgedock check [--repo DIR] [--base REF] [--json]` (#4364), also `forgedock conformance check` (same run, conformance-first output): runs in the lane worktree what the engine runs after the
 * builder: the frozen validate commands (.forge-lean/contract.json) and the change-scoped pre-PR checks, with the plan
 * the engine wrote (.forge-lean/check-plan.json; else this checkout's forge.yaml) and the caller's env (lane TMPDIR,
 * pinned toolchain, heavy shims). Local only: no gh, no push, no workflow. Prints a pass/fail table, records the run in
 * .forge-lean/self-check.json, and returns {ok, exitCode} (0 pass, 1 fail, 2 usage).
 */
export async function checkFromCli(argv, deps = {}) {
  const usage = "usage: forgedock check [--repo DIR] [--base REF] [--json]";
  const pre = await import("./lean/precheck.mjs");
  const { readTestMap, readTestMapAtRef } = await import("./lean/testmap.mjs");
  const fsp = await import("node:fs/promises");
  const out = deps.out ?? ((l) => console.log(l)), env = deps.env ?? process.env;
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === "--repo" || t === "--base") { if (!argv[i + 1]) throw Object.assign(new Error(usage), { exitCode: 2 }); o[t.slice(2)] = argv[++i]; }
    else if (t === "--json") o.json = true;
    else throw Object.assign(new Error(usage), { exitCode: 2 });
  }
  const run0 = deps.git ?? (async (args, cwd) => (await promisify(execFile)("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 })).stdout);
  const repo = resolvePath(o.repo ?? String(await run0(["rev-parse", "--show-toplevel"], deps.cwd ?? process.cwd())).trim());
  const git = (args) => run0(args, repo);
  const readJson = async (f) => { try { return JSON.parse(await (deps.readFile ?? ((p) => fsp.readFile(p, "utf8")))(join(repo, f))); } catch { return null; } };
  const contract = await readJson(".forge-lean/contract.json");
  if (!contract) throw Object.assign(new Error(`check: no .forge-lean/contract.json in ${repo}\n${usage}`), { exitCode: 2 });
  const { plan, base, verify, learned, maxMinutes, files, picked } = await resolvePrecheckInputs({ repo, base: o.base, git, readJson, usage, pre, fsp, deps });
  const par = String(env.FORGE_HOST_PARALLELISM ?? "").trim(), pinned = /^\d+$/.test(par) && Number(par) > 0;
  const runCommand = deps.runCommand ?? (await import("./lean/effects.mjs")).runCheckCommand;
  const { selfReviewFindings } = await import("./lean/selfreview.mjs"); // #5345: the reviewer's deterministic checks, before any reviewer
  const review = selfReviewFindings({ contract, result: await readJson(".forge-lean/result.json"), changedFiles: files });
  const r = await pre.selfCheck({ review, contract, plan: { mode: verify.mode, commands: picked.commands, budgetMs: picked.budgetMs, perCommandMs: picked.perCommandMs },
    parallelism: pinned ? Number(par) : 1, now: deps.now,
    run: ({ command, timeoutMs, workers }) => runCommand({ command, cwd: repo, timeoutMs, env: pinned ? { FORGE_HOST_PARALLELISM: String(workers) } : null }) });
  // in-session conformance preflight: the engine's report-only checks (unverified requirement, in-lane deferral), judged on this run's validate results
  const readResultFile = await readJson(".forge-lean/result.json");
  const { preflightFindings } = await import("./lean/conformance-preflight.mjs");
  const readFileSync2 = deps.readFileSync ?? ((f) => readFileSync(join(repo, f), "utf8"));
  const cmdPaths = [...new Set((contract.validate ?? []).flatMap((v) => String(v.command ?? "").split(/\s+/)).map((t) => t.replace(/^["']+|["']+$/g, "")).filter((t) => t && !t.startsWith("-")))];
  const faked = fakedPaths(cmdPaths, (x) => readFileSync2(x)); // same inputs as the reviewer's decide(): unreadable paths are not faked
  const conformance = preflightFindings({ contract, result: readResultFile, validate: r.validate, readFile: readFileSync2, e2e: { faked, checks: verify.e2e?.checks ?? [], sandboxes: Object.keys(verify.sandboxes ?? {}), isSpec: (x) => e2eSpecs([x], verify.e2e).length > 0 } });
  const engineOk = r.ok; // the record's ok stays the engine's own definition (post-hand-off check unchanged); the command's exit code adds the preflight
  if (conformance.length) { r.conformance = conformance; r.ok = false; }
  // #4390: each failure's full output goes to .forge-lean/logs/ (git-excluded); the table shows its tail, ids and the path
  const failing = [...r.validate.map((x) => [x, `check-${x.id}`]), ...r.commands.map((x, i) => [x, `check-cmd${i + 1}`])].filter(([x]) => !x.status && x.rc !== 0);
  if (failing.length) {
    try {
      await (deps.mkdir ?? ((p) => fsp.mkdir(p, { recursive: true })))(join(repo, pre.CHECK_LOG_DIR));
      for (const [x, name] of failing) {
        const rel = `${pre.CHECK_LOG_DIR}/${name.replace(/[^A-Za-z0-9_.-]/g, "_")}.log`;
        await (deps.writeFile ?? ((p, t) => fsp.writeFile(p, t)))(join(repo, rel), String(x.output ?? ""));
        x.logPath = rel;
      }
    } catch { /* no log files: the table still shows the tails */ }
  }
  let fingerprint = null;
  try { fingerprint = await pre.worktreeFingerprint({ git, base }); } catch { /* recorded without one: the engine reads it as skipped */ }
  const strip = (x) => (x.status ? { ...(x.id ? { id: x.id } : {}), command: x.command, status: x.status } : { ...(x.id ? { id: x.id } : {}), command: x.command, rc: x.rc, ms: x.ms });
  const record = { v: 1, at: new Date((deps.now ?? Date.now)()).toISOString(), base, fingerprint, ok: engineOk, ...(r.review?.length ? { review: r.review.map((f) => ({ code: f.code, detail: f.detail })) } : {}), ...(r.conformance?.length ? { conformance: r.conformance.map((f) => ({ code: f.code, detail: f.detail })) } : {}), validate: r.validate.map(strip), commands: [...r.commands.map(strip), ...r.deferred.map((command) => ({ command, status: "deferred-to-ci" }))] };
  try { await (deps.writeFile ?? ((p, t) => fsp.writeFile(p, t)))(join(repo, pre.SELF_CHECK_FILE), `${JSON.stringify(record)}\n`); } catch { /* .forge-lean missing: still print */ }
  try { // the run is observable in the lane: the engine reads this at hand-off (CONFORMANCE_PREFLIGHT in the run log, preflight_ran/preflight_clean in the ledger)
    const pl = await import("./lean/preflight-log.mjs");
    const failures = [...(r.review ?? []), ...(r.conformance ?? []), ...r.validate.filter((x) => !x.status && x.rc !== 0).map((x) => ({ code: "validate_failed", id: x.id })), ...r.commands.filter((x) => !x.status && x.rc !== 0).map((x) => ({ code: "check_failed", id: x.id }))];
    const rec = pl.preflightRecord(pl.PREFLIGHT_EVENT, { ok: r.ok, failures, at: record.at, fingerprint });
    await (deps.appendFile ?? ((p, t) => fsp.appendFile(p, t)))(join(repo, pl.PREFLIGHT_LOG_FILE), `${JSON.stringify(rec)}\n`);
  } catch { /* observability only */ }
  try { // #5278: parity row for the local green -> remote red hit rate; the attested status in ci.mode local-attested
    const suites = [...record.validate, ...record.commands].filter((x) => !x.status).map((x) => ({ name: x.id ?? x.command, ok: x.rc === 0 }));
    await recordHostCheck({ cwd: repo, head: String(await git(["rev-parse", "HEAD"])).trim(), ok: engineOk, suites });
  } catch { /* best effort */ }
  out(o.json ? JSON.stringify({ ...r, base, fingerprint }, null, 2) : pre.formatCheckTable(r));
  return { ...r, base, fingerprint, files, exitCode: r.ok ? 0 : 1 };
}

/**
 * `forgedock check precheck [--repo DIR] [--base REF] [--json]`: the builder's in-session run of the SAME pre-PR command set the
 * engine runs after hand-off. Same inputs (resolvePrecheckInputs: the engine's check plan, changed files, test map), the same
 * CI-derived jobs (deriveCiPrecheck over the required checks the engine recorded in the plan, via the same ci-local plan builder),
 * the same selection (planPrecheck: budget, per-command timeout, deferrals), the same runner (runChecks) and the same failure
 * classification (ciPrecheckOutcome for derived jobs, splitPrecheckResults: a timeout is host load, an unrunnable derived job is
 * left to CI). Heavy gate: the commands run under the caller's env, so the lane's heavy shims gate heavy binaries exactly as in
 * `check`; the engine's own run takes a heavy slot per command. Prints each failing command's exact output (the full text goes to
 * .forge-lean/logs/), appends PRECHECK_SELFCHECK to .forge-lean/preflight-events.jsonl and returns {ok, failing, ran, exitCode}.
 */
export async function precheckCheckFromCli(argv, deps = {}) {
  const usage = "usage: forgedock check precheck [--repo DIR] [--base REF] [--json]";
  const pre = await import("./lean/precheck.mjs");
  const cip = await import("./lean/ci-precheck.mjs");
  const pl = await import("./lean/preflight-log.mjs");
  const fsp = await import("node:fs/promises");
  const out = deps.out ?? ((l) => console.log(l)), env = deps.env ?? process.env;
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === "--repo" || t === "--base") { if (!argv[i + 1]) throw Object.assign(new Error(usage), { exitCode: 2 }); o[t.slice(2)] = argv[++i]; }
    else if (t === "--json") o.json = true;
    else throw Object.assign(new Error(usage), { exitCode: 2 });
  }
  const run0 = deps.git ?? (async (args, cwd) => (await promisify(execFile)("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 })).stdout);
  const repo = resolvePath(o.repo ?? String(await run0(["rev-parse", "--show-toplevel"], deps.cwd ?? process.cwd())).trim());
  const git = (args) => run0(args, repo);
  const readJson = async (f) => { try { return JSON.parse(await (deps.readFile ?? ((p) => fsp.readFile(p, "utf8")))(join(repo, f))); } catch { return null; } };
  const inputs = await resolvePrecheckInputs({ repo, base: o.base, git, readJson, usage, pre, fsp, deps });
  const { plan, base, verify, learned, maxMinutes, files, testMap } = inputs;
  // the CI-derived jobs, as the engine's ciPrecheckPlan builds them (its required-check lookups are recorded in the plan)
  const ci = plan?.ci ?? {}, cfg = ci.cfg ?? readCiPrecheck(repo) ?? cip.parseCiPrecheckConfig(null);
  const lane = ci.lane ?? String(base).replace(/^origin\//, "");
  const perCommandMs = Number(verify.precheckTimeoutSeconds) > 0 ? Number(verify.precheckTimeoutSeconds) * 1000 : 300000;
  let derived = { commands: [], unrunnable: [] };
  if (cfg.mode !== "off") {
    const buildPlan = deps.ciLocalPlan ?? (await import("./lean/effects.mjs")).ciLocalPlan;
    derived = await cip.deriveCiPrecheck({ buildPlan, required: ci.required ?? null, releaseRequired: ci.releaseRequired ?? null, releaseBranch: ci.releaseBranch ?? "", cfg, wt: repo, base, lane, files, perCommandMs,
      writeFile: async (rel, text) => { await fsp.mkdir(dirname(join(repo, rel)), { recursive: true }); await fsp.writeFile(join(repo, rel), text); } });
  }
  const ciDerived = new Map(derived.commands.map((c) => [c.command, c]));
  const ciCmds = derived.commands.map((c) => c.command);
  // #6558: the same affected-test commands the engine's round adds (lean.mjs pickChecks)
  const affected = affectedCommands({ cwd: repo, changed: files.filter((f) => !f.startsWith(".forge-lean/")), covered: [...learned, ...ciCmds] }).commands;
  const picked = pre.planPrecheck({ testMap, files, learned: [...learned, ...ciCmds, ...affected], maxMinutes, verify });
  const par = String(env.FORGE_HOST_PARALLELISM ?? "").trim(), pinned = /^\d+$/.test(par) && Number(par) > 0;
  const runCommand = deps.runCommand ?? (await import("./lean/effects.mjs")).runCheckCommand;
  const round = await pre.runChecks({ commands: picked.commands, parallelism: pinned ? Number(par) : 1, budgetMs: picked.budgetMs, perCommandMs: picked.perCommandMs, now: deps.now,
    run: ({ command, timeoutMs, workers }) => runCommand({ command, cwd: repo, timeoutMs, env: pinned ? { FORGE_HOST_PARALLELISM: String(workers) } : null }) });
  // the engine's classification: an unrunnable or deferred derived job is left to CI; a timeout is host load; the rest that exited non-zero fail
  const skip = new Set(round.results.filter((x) => ciDerived.has(x.command) && ["unrunnable", "deferred"].includes(cip.ciPrecheckOutcome(x).status)).map((x) => x.command));
  const split = pre.splitPrecheckResults(round.results.filter((x) => !skip.has(x.command))); // #6693: unrunnable (rc 4/5, no-collect output) is environment, left to CI
  const failing = split.failed
    .filter((x) => !ciDerived.has(x.command) || cip.ciPrecheckOutcome(x).status === "fail");
  const ran = round.results.map((x) => x.command);
  const mk = deps.mkdir ?? ((p) => fsp.mkdir(p, { recursive: true })), wf = deps.writeFile ?? ((p, t) => fsp.writeFile(p, t));
  const lines = [];
  for (const [i, f] of failing.entries()) {
    let logPath = null;
    try { const rel = `${pre.CHECK_LOG_DIR}/precheck-self-${i + 1}.log`; await mk(join(repo, pre.CHECK_LOG_DIR)); await wf(join(repo, rel), String(f.output ?? "")); logPath = rel; } catch { /* the tail is still printed */ }
    const name = ciDerived.get(f.command)?.name;
    f.logPath = logPath;
    lines.push(`FAIL precheck ${name ? `${name} ` : ""}\`${f.command}\` (exit ${f.rc})\n${pre.redactSecrets(pre.quietFailure(f.output, { lines: 80, maxChars: 8000, logPath }))}`);
  }
  const ok = failing.length === 0;
  let fingerprint = null;
  try { fingerprint = await pre.worktreeFingerprint({ git, base }); } catch { /* recorded without one: the engine reads it as not clean on this tree */ }
  const at = new Date((deps.now ?? Date.now)()).toISOString();
  try { // observable in the lane: the engine reads this at hand-off (PRECHECK_SELFCHECK in the run log, precheck_preflight_ran/clean in the ledger)
    const rec = pl.preflightRecord(pl.PRECHECK_SELFCHECK_EVENT, { ok, failures: failing.map(() => ({ code: "check_failed" })), at, fingerprint, ran, failingCommands: failing.map((f) => f.command) });
    await (deps.appendFile ?? (async (p, t) => { await fsp.mkdir(dirname(p), { recursive: true }); await fsp.appendFile(p, t); }))(join(repo, pl.PREFLIGHT_LOG_FILE), `${JSON.stringify(rec)}\n`);
  } catch { /* observability only */ }
  const summary = `precheck self-check: ${ok ? "PASS" : `FAIL (${failing.length} of ${ran.length} command(s))`}; ran ${ran.length}${round.deferred.length ? `, ${round.deferred.length} deferred to CI (budget)` : ""}${skip.size ? `, ${skip.size} CI job(s) unrunnable here, left to CI` : ""}${split.unrunnable.length ? `, ${split.unrunnable.length} env.unrunnable (left to CI)` : ""}`;
  const text = [...ran.map((c) => `${failing.some((f) => f.command === c) ? "FAIL" : "PASS"}  ${c}`), ...lines, summary].join("\n");
  out(o.json ? JSON.stringify({ ok, failing: failing.map((f) => ({ command: f.command, rc: f.rc, output: f.output })), ran, deferred: round.deferred, base, fingerprint }, null, 2) : text);
  return { ok, failing, ran, deferred: round.deferred, base, fingerprint, files, exitCode: ok ? 0 : 1 };
}

/**
 * `forgedock sched show` · `forgedock sched cap <N>|--clear` (#4191) · `forgedock sched weight <owner/repo> <N>|--clear` (#4193)
 * The host lane registry (`~/.forge/sched/`, or `FORGEDOCK_SCHED_DIR`) shared by every `forgedock orchestrate` batch.
 * `show` prints the cap, the repo weights, the running slots and the queued issues in grant order; `cap N` sets the
 * host-wide cap live (the next admission pass of every batch uses it); `cap --clear` falls back to each batch's
 * `orchestration.global_parallel`. `weight <owner/repo> N` sets that repo's share of slots within a priority (default 1);
 * `--clear` resets it to 1.
 */
export async function schedFromCli(argv, deps = {}) {
  const schedMod = await import("./lean/sched.mjs");
  const reg = deps.sched ?? schedMod.openSched(schedMod.schedDir());
  const health = await import("./lean/schedd-health.mjs");
  const usage = "usage: forgedock sched show [--json] | forgedock sched cap <N>|--clear | forgedock sched weight <owner/repo> <N>|--clear";
  const [sub, arg, arg2] = argv;
  if (!sub || sub === "show" || sub === "--json") {
    const st = reg.list();
    if (sub === "--json" || arg === "--json") { // stable machine form: scripts read counts here, never by grepping the text rows
      console.log(JSON.stringify({ cap: st.cap ?? null, running: st.slots.length, queued: st.queue.length, remote: (st.remote ?? []).length, slots: st.slots, queue: st.queue, remote_lanes: st.remote ?? [], pool_unreachable: st.pool ?? [] }));
      return st;
    }
    const who = (e) => `#${e.issue} ${e.repo ?? "-"} batch ${e.batch ?? "-"} P${e.priority}`;
    console.log(deps.tick ?? health.tickText(health.stallCheck({ dir: schedMod.schedDir() })));
    console.log(`host cap: ${st.cap ?? "none set here (each batch's orchestration.global_parallel applies)"}; running ${st.slots.length}, queued ${st.queue.length}, remote ${(st.remote ?? []).length}`);
    const ws = Object.entries(st.weights ?? {});
    console.log(`repo weights: ${ws.length ? ws.map(([r, n]) => `${r}=${n}`).join(", ") : "equal (none set)"}`);
    for (const e of st.slots) console.log(`  running ${who(e)}  dispatcher ${e.pid}${e.lanePid ? ` lane ${e.lanePid}` : ""}`);
    for (const e of st.queue) console.log(`  queued  ${who(e)}  dispatcher ${e.pid}`);
    const batchMod = await import("./lean/batch.mjs");
    const agentOf = (e) => { const bm = batchMod; const r = bm.openBatch(bm.batchRoot(), e.batch).store.peek()?.running?.[e.issue]; return r?.placement?.agent ?? r?.agent ?? null; };
    for (const l of schedMod.remoteLines(st, { agentOf })) console.log(l); // #4964
    for (const l of schedMod.concurrencyLines(st, { eventsOf: (b) => batchMod.openBatch(batchMod.batchRoot(), b).store.readLog() })) console.log(l); // #5985
    try { for (const l of (await import("./lean/batch-health.mjs")).summaryLines((await import("./lean/batch.mjs")).batchRoot())) console.log(l); } catch { /* advisory */ } // #5314
    return st;
  }
  if (sub === "cap") {
    if (arg === "--clear") { reg.setCap(null); console.log("host cap cleared"); return { cap: null }; }
    const k = Number(arg);
    if (!/^\d+$/.test(String(arg ?? "")) || !Number.isInteger(k) || k < 1) throw new Error(usage);
    reg.setCap(k);
    console.log(`host cap set to ${k}`);
    return { cap: k };
  }
  if (sub === "weight") {
    if (!arg || arg.startsWith("-")) throw new Error(usage);
    if (arg2 === "--clear") { reg.setWeight(arg, null); console.log(`weight of ${arg} reset to 1`); return { repo: arg, weight: null }; }
    const n = Number(arg2);
    if (!/^\d+$/.test(String(arg2 ?? "")) || !Number.isInteger(n) || n < 1) throw new Error(usage);
    reg.setWeight(arg, n);
    console.log(`weight of ${arg} set to ${n}`);
    return { repo: arg, weight: n };
  }
  throw new Error(usage);
}

/** #4773: is the author of a `viewIssue` record (author plus the REST association, #4859) trusted (the engine admission's `isTrustedActor`)? */
const bodyTrusted = (v) => isTrustedActor({ association: v?.authorAssociation, type: v?.author?.is_bot ? "Bot" : "User", login: v?.author?.login });

/** forge.yaml `orchestration.auto_add_children` (#4965; default `decomposed`) and `auto_add_children_poll_s` (default 120). */
export function readAutoChildren(cwd = process.cwd()) {
  let o = {};
  try { o = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.orchestration ?? {}; } catch { o = {}; }
  return { mode: _autoChildren.parseAutoMode(o.auto_add_children), pollS: _autoChildren.parsePollS(o.auto_add_children_poll_s) };
}

/**
 * forge.yaml `orchestration.breaker` ({errors, window_min}; default 3 engine-errors in 30 min; errors 0 turns it off),
 * `orchestration.max_deferrals` (default 3) and `orchestration.global_parallel` (#4191: host-wide lane cap; unset = none). The parser flattens one nested level, so the breaker keys arrive as
 * `orchestration.errors|window_min` (or flat `breaker_errors|breaker_window_min`).
 * `orchestration.recovery.max_attempts` (#4267; arrives as `max_attempts`, or flat `recovery_max_attempts`): recovery lanes per
 * issue for a mechanical needs-human, default 1, 0 turns recovery off. `orchestration.recovery.mechanical_max_attempts` (#4725; or
 * `mechanical_max_attempts`): the separate budget of env.*, base.conflict and conflicting-PR rows, default 2, never below `max_attempts`.
 * `orchestration.base_sync.enabled` (#4525; default true, false opts out) and `base_sync.union_globs` (comma list of globs of
 * append-only files whose two-sided line additions a parked PR's base sync keeps both of).
 * `orchestration.transient_retries` (#5161; default 4, 0 off): backoff retries of a transient (gateway 5xx) engine-error.
 * `orchestration.blocked_label` (#4773; default `blocked`, empty turns it off): an open issue carrying it is admitted but not dispatched.
 */
export function readOrchestration(cwd = process.cwd()) {
  let o = {};
  try { o = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.orchestration ?? {}; } catch { o = {}; }
  const int = (v, d) => { const n = Number(v); return v !== undefined && v !== "" && Number.isInteger(n) && n >= 0 ? n : d; };
  const errors = int(o.breaker_errors ?? o.errors, 3), windowMin = int(o.breaker_window_min ?? o.window_min, 30);
  const gp = int(o.global_parallel, null);
  const recoveryMax = int(o.recovery_max_attempts ?? o.max_attempts, 1);
  return { maxAttemptsPerIssue: int(o.max_attempts_per_issue, 4) >= 1 ? int(o.max_attempts_per_issue, 4) : 4, maxIdenticalSignature: int(o.max_identical_signature, 2) >= 1 ? int(o.max_identical_signature, 2) : 2, /* #5986 */ maxUsdPerIssue: Number(o.max_usd_per_issue) > 0 ? Number(o.max_usd_per_issue) : DEFAULT_MAX_USD, maxReviewsPerIssue: int(o.max_reviews_per_issue, 0) || DEFAULT_MAX_REVIEWS, /* #7033 */ mergeTrain: String(o.merge_train ?? "off").trim().toLowerCase() === "on" ? "on" : "off", /* #5836 */ mergeTrainBatch: int(o.merge_train_batch, 4) >= 1 ? int(o.merge_train_batch, 4) : 4, /* #5837 */ breaker: errors > 0 && windowMin > 0 ? { errors, window_min: windowMin } : null, maxDeferrals: int(o.max_deferrals, 3), transientRetries: int(o.transient_retries, 4), blockedLabel: String(o.blocked_label ?? "blocked").trim(), maxEngineFiled: int(o.max_engine_filed, DEFAULT_ENGINE_FILED_CAP), /* #6299 */ globalParallel: gp >= 1 ? gp : null,
    stacking: normalizeStacking(o.stacking), // #5831
    recovery: { maxAttempts: recoveryMax, mechanicalMaxAttempts: Math.max(int(o.recovery_mechanical_max_attempts ?? o.mechanical_max_attempts, 2), recoveryMax) }, // #4725: env/base/sequence codes have their own budget
    // #4525: parked-PR base sync. The parser flattens one level, so `base_sync.enabled|union_globs` arrive as `enabled|union_globs` (or flat `base_sync_*`).
    baseSync: { enabled: String(o.base_sync_enabled ?? o.enabled ?? "true").trim().toLowerCase() !== "false",
      unionGlobs: String(o.base_sync_union_globs ?? o.union_globs ?? "").replace(/^\[|\]$/g, "").split(",").map((x) => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean) } };
}

/** `--epic N` operands of an orchestrate argv (#4965, #5167). */
const epicsOf = (argv) => argv.flatMap((a, i) => (a === "--epic" && /^#?\d+$/.test(argv[i + 1] ?? "") ? [parseInt(argv[i + 1].replace("#", ""), 10)] : []));

/**
 * #5167: a refused milestone start leaves no batch dir: record it under the batch root for `forgedock status` and send
 * the BATCH UNHEALTHY channels. Best effort: the caller rethrows the refusal unchanged.
 */
async function alertRefusal({ root, issues, repo, cwd, argv, message, unmet, sink, gh, deps }) {
  try {
    const rec = { at: new Date((deps.healthNow ?? Date.now)()).toISOString(), issues, repo, cwd, message, unmet: unmet.map(({ issue, dep, base }) => ({ issue, dep, base })) };
    try { batchHealth.recordRefusal(root, rec); } catch { /* the stderr line still reports it */ }
    const config = deps.healthConfig ?? readHealthConfig(cwd);
    const health = batchHealth.evaluateHealth(null, { refused: rec, config, repo });
    const text = batchHealth.formatAlert({ batchId: "(refused launch)", checkpoint: "launch", health });
    await batchHealth.deliverAlert({ text, batchId: null, health, sink, gh: gh ? (a) => gh(a) : null, repo, config, epics: epicsOf(argv), ...(deps.notify ? { notify: deps.notify } : {}) });
  } catch { /* never mask the refusal */ }
}

/** forge.yaml `orchestrate.health.*` (flattened to `orchestrate.*`) and `notify.command` (#5167); defaults when unset. */
export function readHealthConfig(cwd = process.cwd()) {
  try { return batchHealth.parseHealthConfig(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))); } catch { return batchHealth.parseHealthConfig(null); }
}

/**
 * forge.yaml `orchestrate.drift` (#4161): `{pairGrowth, packageLines, fileLines, blockDispatch, generatedGlobs}` with
 * only the positive-integer thresholds set, or null when no threshold and no `block_dispatch: true` is set (summary
 * only: no script run, no issue, no hold). The parser flattens `orchestrate.drift.*` to `orchestrate.*`.
 */
export function readDrift(cwd = process.cwd()) {
  let o = null;
  try { o = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.orchestrate ?? null; } catch { o = null; }
  if (!o || typeof o !== "object") return null;
  const int = (v) => { const n = Number(v); return v !== undefined && String(v).trim() !== "" && Number.isInteger(n) && n > 0 ? n : null; };
  const out = { pairGrowth: int(o.pair_growth), packageLines: int(o.package_lines), fileLines: int(o.file_lines),
    blockDispatch: String(o.block_dispatch ?? "").trim() === "true",
    generatedGlobs: String(o.generated_globs ?? "").split(",").map((x) => x.trim()).filter(Boolean) };
  return out.pairGrowth == null && out.packageLines == null && out.fileLines == null && !out.blockDispatch ? null : out;
}

/**
 * forge.yaml text without the `maintenance.hotspot:` sub-map (forge#4195, read by scripts/hotspots.sh via yq). The
 * parser flattens one nested level, so its `enabled`/`file_lines` would otherwise overwrite the budget's own keys.
 */
function withoutHotspotMap(raw) {
  let inMaint = false, sub = -1;
  return String(raw).split(/\r?\n/).filter((l) => {
    if (/^[A-Za-z_][A-Za-z0-9_]*:/.test(l)) { inMaint = /^maintenance:\s*(?:#.*)?$/.test(l); sub = -1; return true; }
    const indent = /^\s*/.exec(l)[0].length;
    if (sub >= 0) { if (/^\s*(?:#.*)?$/.test(l) || indent > sub) return false; sub = -1; }
    if (inMaint && /^\s+hotspot:\s*(?:#.*)?$/.test(l)) { sub = indent; return false; }
    return true;
  }).join("\n");
}

export const DEFAULT_MAINTENANCE_LABELS = ["maintenance", "refactor:split", "dead-code"];

/**
 * forge.yaml `maintenance:` (#4197): null unless `enabled: true`. `share` in (0,1] (default 0.2), `when_idle` (default
 * true), `labels` comma-separated (default maintenance,refactor:split,dead-code), `scan` (default weekly), and the
 * maintenance-scan thresholds `file_lines` (2000) / `doc_kb` (64). Block form only: the parser does not read `{ ... }`.
 */
export function readMaintenance(cwd = process.cwd()) {
  let m = null;
  try { m = parseForgeYaml(withoutHotspotMap(readFileSync(join(cwd, "forge.yaml"), "utf8")))?.maintenance ?? null; } catch { m = null; }
  if (!m || typeof m !== "object" || String(m.enabled ?? "").trim() !== "true") return null;
  const num = (v, d, ok) => { const n = Number(v); return v !== undefined && v !== "" && ok(n) ? n : d; };
  const labels = String(m.labels ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  return { share: num(m.share, 0.2, (n) => n > 0 && n <= 1), whenIdle: String(m.when_idle ?? "true").trim() !== "false",
    labels: labels.length ? labels : [...DEFAULT_MAINTENANCE_LABELS], scan: String(m.scan ?? "weekly").trim() || "weekly",
    fileLines: num(m.file_lines, 2000, (n) => Number.isInteger(n) && n > 0), docKb: num(m.doc_kb, 64, (n) => n > 0) };
}

/** #6529: the lane pre-filter, built once for the dispatcher (local lanes) or for a sandbox lane's first stage (remote lanes). */
async function makeLanePrefilter({ argv, repo, cwd, io, branches, northstar }) {
  const { makePrefilter, lazyDefaultBranch } = await import("./lean/prefilter.mjs");
  return makePrefilter({ repo, cwd, io, ...prefilterModel(argv), defaultBranch: lazyDefaultBranch({ io, repo, cwd, configured: branches.default }), preconditionCmd: readPreconditionCmd(cwd), minAge: await readPostDeployMinAge(cwd), designConfig: readDesignConfig(cwd), northstar, emit: (type, data, ctx) => makeEventEmitter({ repo, config: readEvents(cwd) }).emitEvent(type, data, ctx) });
}

/** `--prefilter-model M`, else forge.yaml `engine.lean_prefilter_model`, else the pre-filter default. */
function prefilterModel(argv) {
  const m = flag(argv, "--prefilter-model") ?? readLeanSetting("prefilter_model");
  return m ? { model: m } : {};
}

/**
 * `forgedock triage <issue...> [--parallel K] [--lane L] [--repo owner/repo] [--dry-run] [--prefilter-model M]` (#4123)
 * Issues are checked through a bounded pool of K (default 8, #4141); each lane is fetched once; rows print in input order.
 * Each issue is checked against its own lane (#4125); `--lane` is an assertion, a refused lane is reported and dropped.
 * Runs only the already-fixed pre-filter: closes issues it proves fixed (with evidence), parks post-deploy follow-ups
 * whose parent fix is not on the default branch (#4389), and prints the issues that still need a lane as the last line (`lanes: #1 #2`). `--dry-run` reports candidates without a model call or close.
 */
export async function triageFromCli(argv, deps = {}) {
  const valued = ["--lane", "--repo", "--prefilter-model", "--parallel"];
  const issues = [];
  for (let i = 0; i < argv.length; i++) {
    if (valued.includes(argv[i])) { i++; continue; }
    if (/^#?\d+$/.test(argv[i])) issues.push(parseInt(argv[i].replace("#", ""), 10));
  }
  if (!issues.length) throw new Error("usage: forgedock triage <issue...> [--lane L] [--repo owner/repo] [--dry-run]");
  const lane = flag(argv, "--lane");
  const io = deps.io ?? makeIo();
  const repo = flag(argv, "--repo") ?? (await resolveDefaultRepo(io));
  if (!repo) throw new Error("triage needs the repo: pass --repo or run inside a checkout with a GitHub remote");
  const leanIo = deps.leanIo ?? (await import("./lean/effects.mjs")).makeLeanIo({ repo });
  const { prefilterIssue, formatPrefilterSummary, formatParkedLine, lazyDefaultBranch } = await import("./lean/prefilter.mjs");
  const branches = readBranches();
  const northstar = readNorthstarConfig(); // #6368
  if (!northstar) console.log(NORTHSTAR_HINT);
  const gate = { defaultBranch: lazyDefaultBranch({ io: leanIo, repo, cwd: process.cwd(), configured: branches.default }), preconditionCmd: readPreconditionCmd(), minAge: await readPostDeployMinAge(), designConfig: readDesignConfig(), northstar, emit: (type, data, ctx) => makeEventEmitter({ repo, config: readEvents() }).emitEvent(type, data, ctx) }; // #4389, #4425, #6368
  const parallel = flag(argv, "--parallel") == null ? 8 : parseInt(flag(argv, "--parallel"), 10);
  if (!Number.isInteger(parallel) || parallel < 1) throw new Error("--parallel must be a positive integer");
  // #4141: bounded pool. Each lane is fetched once (memoized promise); output stays in input order.
  const fetched = new Map();
  const fetchLane = (l) => {
    if (!fetched.has(l)) fetched.set(l, leanIo.git(["fetch", "origin", l], { cwd: process.cwd() }).catch(() => { /* offline: use the local ref */ }));
    return fetched.get(l);
  };
  const uniq = [...new Set(issues)];
  const out = new Array(uniq.length);
  const checkOne = async (n) => {
    // #4125: each issue's own lane; `--lane` is an assertion. A refused lane never reaches the pre-filter or a lane.
    const ln = await resolveLane({ issue: n, repo, io: leanIo, cwd: process.cwd(), branches, requested: lane, override: argv.includes("--lane-override") });
    if (!ln.ok) return { line: `#${n} → lane-refused (${ln.code}: ${ln.detail})`, row: { issue: n, outcome: "lane-refused", cost_usd: 0, prefilter: null } };
    await fetchLane(ln.lane);
    const pf = await prefilterIssue({ issue: n, repo, lane: ln.lane, cwd: process.cwd(), io: leanIo, dryRun: argv.includes("--dry-run"), ...prefilterModel(argv), ...gate });
    if (pf.parked) return { line: `#${n} → parked (${pf.kind}: ${pf.detail})`, row: { issue: n, outcome: pf.kind, cost_usd: 0, prefilter: pf } };
    return { line: `#${n} → ${pf.closed ? "closed" : pf.candidate ? "candidate" : "lane"} (${pf.detail})`, row: { issue: n, outcome: pf.closed ? "invalid" : "pending", cost_usd: pf.cost_usd, prefilter: pf } };
  };
  let next = 0, printed = 0;
  const flush = () => { while (printed < out.length && out[printed]) console.log(out[printed++].line); };
  await Promise.all(Array.from({ length: Math.min(parallel, uniq.length) }, async () => {
    while (next < uniq.length) {
      const i = next++;
      try { out[i] = await checkOne(uniq[i]); } catch (e) {
        out[i] = { line: `#${uniq[i]} → lane (pre-filter error: ${String(e?.message ?? e).slice(0, 120)})`, row: { issue: uniq[i], outcome: "pending", cost_usd: 0, prefilter: { closed: false, candidate: false, detail: "pre-filter error", cost_usd: 0 } } };
      }
      flush();
    }
  }));
  const rows = out.map((r) => r.row);
  const lanes = rows.filter((r) => r.prefilter && !r.prefilter.closed && !r.prefilter.parked).map((r) => r.issue);
  console.log(formatPrefilterSummary(rows));
  const parked = formatParkedLine(rows);
  if (parked) console.log(parked);
  const nsLine = formatNorthstarLine(rows);
  if (nsLine) console.log(nsLine);
  console.log(`lanes: ${lanes.map((n) => `#${n}`).join(" ") || "(none)"}`);
  return { rows, lanes };
}

/**
 * `forgedock probe [issue...] [--repo owner/repo] [--dry-run] [--limit N] [--due]` (#4399; `--due` #4627: re-run due windowed post-deploy checks)
 * Runs the declared acceptance probes (`lean/probe.mjs`) of the given issues, or of the recently closed issues that
 * declare one, once their fix is on the default branch; records FORGE:PROBE and reopens on a fail. No model call.
 */
/** `forgedock integration run` (#4667): one pass of the milestone integration runs (lean/integration.mjs). Resolves the exit code. */
export async function integrationFromCli(argv, deps = {}) {
  const { runIntegrationCli: run } = await import("./lean/integration.mjs");
  return run(argv, deps);
}

/** `forgedock milestone-sync <slug> --reason ...` (#4663): on-demand milestone branch sync (lean/milestonesync.mjs). Resolves the exit code. */
export async function milestoneSyncFromCli(argv, deps = {}) {
  const { runMilestoneSyncCli: run } = await import("./lean/milestonesync.mjs");
  return run(argv, deps);
}

/** `forgedock fix-close-reasons <owner/repo> [--milestone m] [--apply]` (#5177): re-close delivered `not planned` issues as completed (lean/fixclosereasons.mjs). Resolves the exit code. */
export async function fixCloseReasonsFromCli(argv, deps = {}) {
  const { runFixCloseReasonsCli: run } = await import("./lean/fixclosereasons.mjs");
  return run(argv, deps);
}

/**
 * `forgedock milestone train` (#4658): lean/train.mjs over `orchestrateFromCli` (one batch per milestone) and the #4657 lifecycle.
 * The train reads forge.yaml (`orchestration.global_parallel`, `milestones.close_on`) and never writes it.
 */
export async function trainFromCli(argv, deps = {}) {
  const { trainCli } = await import("./lean/train.mjs");
  const batchMod = await import("./lean/batch.mjs");
  const cwd = process.cwd();
  const io = deps.io ?? makeIo();
  const repo = flag(argv, "--repo") ?? (await resolveDefaultRepo(io));
  if (!repo) throw new Error("milestone train needs the repo: pass --repo or run inside a checkout with a GitHub remote");
  const leanIo = deps.leanIo ?? (await import("./lean/effects.mjs")).makeLeanIo({ repo });
  const { makeLifecycle } = await import("./lean/lifecycle.mjs");
  const { readLive } = await import("../scripts/plan-validate-live.mjs");
  const orchestrate = deps.orchestrate ?? orchestrateFromCli;
  return trainCli(argv, {
    root: deps.batchRoot ?? batchMod.batchRoot(), repo, id: deps.id, print: deps.print,
    globalParallel: readOrchestration(cwd).globalParallel,
    readLive: deps.readLive ?? (() => readLive({ gh: io.gh, repo })),
    onBatchEnd: (titles) => (deps.lifecycle ?? makeLifecycle({ gh: leanIo.gh, git: (a) => leanIo.git(a, { cwd }), repo, closeOn: readMilestoneCloseOn(cwd), defaultBranch: readBranches(cwd).default ?? "main" })).onBatchEnd(titles),
    runMilestone: async (title, { parallel, resume }) => {
      if (resume) return orchestrate(["--resume", resume, "--repo", repo]);
      const open = JSON.parse(String(await io.gh(["issue", "list", "-R", repo, "--milestone", title, "--state", "open", "--limit", "200", "--json", "number"])) || "[]");
      if (!open.length) return { ok: true, rows: [] };
      return orchestrate([...open.map((i) => String(i.number)), "--parallel", String(parallel), "--repo", repo]);
    },
  });
}

/** `forgedock guards list|backfill` (#4692): fix guards from the FORGE:GUARD comments on GitHub. */
export async function guardsFromCli(argv, deps = {}) {
  const { guardsCli } = await import("./lean/guards.mjs");
  const io = deps.io ?? makeIo();
  const repo = flag(argv, "--repo") ?? (await resolveDefaultRepo(io));
  if (!repo) throw new Error("guards needs the repo: pass --repo or run inside a checkout with a GitHub remote");
  const leanIo = deps.leanIo ?? (await import("./lean/effects.mjs")).makeLeanIo({ repo });
  return guardsCli(argv.filter((a, i) => a !== "--repo" && argv[i - 1] !== "--repo"), { gh: (a) => leanIo.gh(a), git: (a) => leanIo.git(a, { cwd: process.cwd() }), repo, print: deps.print, root: deps.root });
}

/** forge.yaml `ci` (#4667): the milestone integration config, or null when no `workflow` is set (feature off). */
export function readIntegration(cwd = process.cwd()) {
  let ci = null;
  try { ci = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.ci ?? null; } catch { ci = null; }
  return import("./lean/integration.mjs").then((m) => m.parseIntegration(ci));
}

/** #5704/#6975: run the close-once-live pass (reopen repair, closing-keyword sweep, live reconcile) and print its rows and summary. */
async function runLiveReconcile({ repo, io, dryRun, spawn, print = (m) => console.log(m) }) {
  const { dueReconcile } = await import("./lean/live-due.mjs");
  const { formatReconcileSummary } = await import("./lean/live-reconcile.mjs");
  const out = await dueReconcile({ repo, io, cwd: process.cwd(), dryRun, log: print, ...(spawn ? { spawn } : {}) });
  const res = out.reconcile;
  for (const r of res.rows) print(`#${r.issue} → ${r.outcome}${r.detail ? ` (${r.detail})` : ""}`);
  print(formatReconcileSummary(res) || "live reconcile: no merged issues open");
  return res;
}

/** #5704: `forgedock close reconcile [--repo R] [--dry-run]`: reconcile merged issues against the live SHA (fail closed when unknown). */
export async function closeReconcileFromCli(argv, deps = {}) {
  const [sub, arg] = argv.filter((a, i) => !a.startsWith("--") && argv[i - 1] !== "--repo" && argv[i - 1] !== "--pr");
  const usage = "usage: forgedock close reconcile [--repo owner/name] [--dry-run] | forgedock close track <issue> --pr <n> [--repo owner/name] [--dry-run]";
  if (sub !== "reconcile" && sub !== "track") throw new Error(usage);
  const io = deps.io ?? makeIo();
  const repo = flag(argv, "--repo") ?? (await resolveDefaultRepo(io));
  if (!repo) throw new Error(`close ${sub} needs the repo: pass --repo or run inside a checkout with a GitHub remote`);
  const leanIo = deps.leanIo ?? (await import("./lean/effects.mjs")).makeLeanIo({ repo });
  if (sub === "track") { // #6975: record a hand-merged PR (e.g. one that said `Refs #N`) as the issue's fix, awaiting release
    const issue = Number(String(arg ?? "").replace(/^#/, "")), pr = Number(String(flag(argv, "--pr") ?? "").replace(/^#/, ""));
    if (!Number.isSafeInteger(issue) || issue <= 0 || !Number.isSafeInteger(pr) || pr <= 0) throw new Error(usage);
    const { trackIssue } = await import("./lean/live-due.mjs");
    const { resolveDefaultBranch } = await import("./lean/probe.mjs");
    const def = await resolveDefaultBranch({ repo, io: leanIo, cwd: process.cwd() });
    const r = await trackIssue({ repo, io: leanIo, issue, pr, def, dryRun: argv.includes("--dry-run") });
    (deps.print ?? ((m) => console.log(m)))(`#${r.issue} ${r.action}: ${r.detail}`);
    return r;
  }
  return runLiveReconcile({ repo, io: leanIo, dryRun: argv.includes("--dry-run"), spawn: deps.spawn, ...(deps.print ? { print: deps.print } : {}) });
}

export async function probeFromCli(argv, deps = {}) {
  const valued = ["--repo", "--limit"];
  const issues = [];
  const due = argv.includes("--due"); // #4627
  for (let i = 0; i < argv.length; i++) {
    if (valued.includes(argv[i])) { i++; continue; }
    if (/^#?\d+$/.test(argv[i])) issues.push(parseInt(argv[i].replace("#", ""), 10));
  }
  const io = deps.io ?? makeIo();
  const repo = flag(argv, "--repo") ?? (await resolveDefaultRepo(io));
  if (!repo) throw new Error("probe needs the repo: pass --repo or run inside a checkout with a GitHub remote");
  const limit = flag(argv, "--limit") == null ? 50 : parseInt(flag(argv, "--limit"), 10);
  if (!Number.isInteger(limit) || limit < 1) throw new Error("--limit must be a positive integer");
  const leanIo = deps.leanIo ?? (await import("./lean/effects.mjs")).makeLeanIo({ repo });
  if (due) {
    const { sweepDue, formatDueSummary } = await import("./lean/postdeploy-monitor.mjs");
    const rows = await sweepDue({ repo, cwd: process.cwd(), io: leanIo, dryRun: argv.includes("--dry-run"), onResult: probeEventSink(repo), ...(deps.spawn ? { spawn: deps.spawn } : {}) });
    for (const r of rows) console.log(`#${r.issue} → ${r.outcome}${r.detail ? ` (${r.detail})` : ""}`);
    console.log(formatDueSummary(rows) || "monitoring: nothing due");
    const parkedRows = await sweepParkedFollowups({ repo, io: leanIo, dryRun: argv.includes("--dry-run") }); // #4689
    for (const r of parkedRows) console.log(`#${r.issue} → ${r.outcome}${r.detail ? ` (${r.detail})` : ""}`);
    const { formatParkedSweepSummary } = await import("./lean/parked-sweep.mjs");
    console.log(formatParkedSweepSummary(parkedRows) || "parked: nothing released");
    const orphanRows = await sweepOrphanPrFollowups({ repo, io: leanIo, dryRun: argv.includes("--dry-run") }); // #5505
    console.log((await import("./lean/orphan-pr.mjs")).formatOrphanSummary(orphanRows) || "orphan PRs: none");
    const ledgerRows = await sweepLedgerFollowups({ repo, io: leanIo, dryRun: argv.includes("--dry-run") }); // #6802
    console.log((await import("./lean/ledger-sweep.mjs")).formatLedgerSweepSummary(ledgerRows) || "ledgers: nothing to tick");
    try { // #6716: the post-release pass: due rollup items are measured, ticked, filed or marked stale
      const rr = await import("./lean/rollup-runner.mjs");
      console.log(`rollups: ${rr.formatRollupSummary(await rr.sweepRollups({ repo, cwd: process.cwd(), io: leanIo, dryRun: argv.includes("--dry-run"), ...(deps.spawn ? { spawn: deps.spawn } : {}) })) || "none"}`);
    } catch (e) { console.log(`rollups: error (${String(e?.message ?? e).split("\n")[0]})`); }
    // #5704: the post-release pass: merged issues now in the live SHA are checked, then closed or reported
    let live = null;
    try { live = await runLiveReconcile({ repo, io: leanIo, dryRun: argv.includes("--dry-run"), spawn: deps.spawn }); } catch (e) { console.log(`live reconcile: error (${String(e?.message ?? e).split("\n")[0]})`); }
    return { rows, parkedRows, live };
  }
  const { sweepProbes, formatProbeSummary } = await import("./lean/probe.mjs");
  const rows = await sweepProbes({ repo, cwd: process.cwd(), io: leanIo, issues: [...new Set(issues)], limit, dryRun: argv.includes("--dry-run"), onResult: probeEventSink(repo), ...(deps.spawn ? { spawn: deps.spawn } : {}) });
  for (const r of rows) console.log(`#${r.issue} → ${r.outcome}${r.detail ? ` (${r.detail})` : ""}`);
  console.log(formatProbeSummary(rows) || "probes: nothing to run");
  return { rows };
}

/**
 * #5735: the `--set-max-remote` lane note (live-execution.mjs remoteLaneNote) from the pool router's `GET /agents`.
 * Best effort: no router, an error or no answer within ~5 s gives null, so the set itself never fails because of it.
 */
async function poolLaneNote(n, liveExec, { env = process.env, timeoutMs = 5000 } = {}) {
  let timer = null;
  try {
    const { poolRouterConfig, remoteTransportFor } = await import("./lean/execution.mjs");
    const endpoint = poolRouterConfig({ env })?.endpoint;
    if (!endpoint) return null;
    const t = remoteTransportFor({ provider: "pool", endpoint }, { env });
    const lanes = await Promise.race([t.agentLanes(), new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); timer.unref?.(); })]);
    return liveExec.remoteLaneNote(n, lanes);
  } catch { return null; } finally { clearTimeout(timer); }
}
