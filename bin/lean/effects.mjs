// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Core work-on: the real effects behind runCore's injected `io`. Argv only, no shell. */
import { runApiCall, apiKeyPresent, ApiRunnerError } from "./api-runner.mjs";
import { splitCacheablePrefix } from "./prompts.mjs";
import { execFile, execFileSync, spawn } from "node:child_process";
import { readFileSync, chmodSync, appendFileSync, mkdirSync, mkdtempSync, statSync, existsSync, rmSync, writeFileSync, renameSync, readdirSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir, hostname, freemem, loadavg, cpus, tmpdir } from "node:os";
import { promises as fsp } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { resolveSpawn } from "./winspawn.mjs";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { runCliBackendAsync, resolveClaudeCliBinary, cliProbeTimedOut, spawnTargetMissing, getClaudeCliCapabilities, buildLeanSessionFlags, buildReadOnlyToolFlags, sanitizeCliModel } from "../runner.mjs";
import { makeIo, readSubagentModel } from "../engine-cli.mjs";
import { OUTCOME_CODES } from "../engine/outcome-codes.mjs";
import { makeProjector } from "../engine/projector.mjs";
import { makeLedger, countLiveLanes, ledgerRoot } from "./ledger.mjs";
import { makeDepCache } from "./depcache.mjs";
import { makeHeavyIo, HEAVY_DEFER_CODE, HEAVY_DEFER_MARKER } from "./heavy.mjs";
import { diskLow, ADMISSION_DEFAULTS } from "./admission.mjs";
import { writeAtomic } from "./batch.mjs";
import { sweepBatchTrackers } from "./tracker-sweep.mjs";
import { schedDir } from "./sched.mjs";
import { gatherContextFacts } from "./context.mjs";
import { makePitfallStore } from "./pitfalls.mjs";
import { enumeratingTests, missingEntries } from "./enumerating.mjs";
import { loadNonMembers, writeCache } from "./nonmembers.mjs"; // #6656
import { resolveBaseConflicts } from "./conflictres.mjs";
import { seqNumber, sequenceCollisions, snapshotLane, verifyRenumber, renumberLane, resolveSequenceConflicts, generatorProblems, journalOrderProblems } from "./sequence.mjs";
import { duplicateExports } from "./postmerge.mjs";
import { execBitFindings, applyExecBits } from "./execbit.mjs";
import { englishCopies } from "./i18n.mjs";
import { scopedChecks } from "./checks.mjs";
import { makeBudgetedGh, makeRateState } from "./gh-budget.mjs";
import { makeSequenceLeaseIo } from "./seqlease.mjs";
import { reserveForBuild } from "./seqreserve.mjs";
import { parseVersioned } from "./seqversioned.mjs";
import { followupMap } from "./conformance.mjs";
import { toolStats } from "./toolstats.mjs";
import { detectApiShape } from "./apishape.mjs";
import { verifyLaneWorktree, quarantineDir } from "./laneconfine.mjs";

/** #5531: children started by this process's gh/script helpers still running; the schedd kills them on close so none outlives the daemon. */
const liveChildren = new Set();
export function killTrackedChildren(signal = "SIGKILL") {
  let n = 0;
  for (const c of liveChildren) { try { if (c.kill(signal)) n++; } catch { /* gone */ } }
  liveChildren.clear();
  return n;
}
export const trackedChildCount = () => liveChildren.size;
const pexec = (bin0, args0, opts) => new Promise((res, rej) => {
  const { bin, args } = resolveSpawn(bin0, args0, { env: opts?.env ?? process.env }); // #5799: npm .cmd shims on Windows
  const child = execFile(bin, args, opts, (err, stdout, stderr) => {
    liveChildren.delete(child);
    if (err) { err.stdout = stdout; err.stderr = stderr; rej(err); } else res({ stdout, stderr });
  });
  liveChildren.add(child);
});
const script = (n) => fileURLToPath(new URL(`../../scripts/${n}`, import.meta.url));
/** #5820: the scripts/ci-local plan (module-level so `forgedock check precheck` builds the identical plan). */
export async function ciLocalPlan({ repo: wt, base, baseBranch, releaseBranch = "", files = [] }) {
  const list = join(wt, ".forge-lean", "ci-precheck", "files.txt");
  mkdirSync(dirname(list), { recursive: true }); writeFileSync(list, `${files.join("\n")}\n`);
  try {
    const { stdout } = await pexec(process.execPath, [script("ci-local/cli.mjs"), "plan", "--repo", wt, "--base", base, "--base-branch", baseBranch, ...(releaseBranch ? ["--release-branch", releaseBranch] : []), "--files-from", list, "--json"], { cwd: wt, timeout: 120000, maxBuffer: 64 * 1024 * 1024 });
    return JSON.parse(String(stdout));
  } catch (e) {
    const why = /CI_LOCAL_RESULT: DEGRADED reason=(.*)/.exec(String(e?.stdout ?? ""))?.[1] ?? String(e?.stderr || e?.message || e).split("\n")[0];
    throw new Error(why);
  }
}

/** Argv-only child with stdin input; resolves stdout, rejects on a non-zero exit with stderr attached. */
export function runWithInput(bin, args, input, timeout = 120000, env = undefined) {
  return new Promise((res, rej) => {
    const child = execFile(bin, args, { timeout, maxBuffer: 10 * 1024 * 1024, ...(env ? { env } : {}) }, (err, stdout, stderr) => {
      liveChildren.delete(child);
      if (err) { err.stdout = stdout; err.stderr = stderr; rej(err); } else res(String(stdout));
    });
    liveChildren.add(child);
    // A child that exits before reading stdin closes the pipe: EPIPE must reject via the exit callback, never crash the lane.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

/** Claude CLI session runner: fresh session, or `--resume <id>` for the builder. Resolves usage + session_id. */
let systemdProbe = null;
/** `systemd-run --user --scope` usable here? Probed once and cached. */
export function systemdRunAvailable() {
  if (systemdProbe === null) {
    try { execFileSync("systemd-run", ["--user", "--scope", "-q", "true"], { stdio: "ignore", timeout: 5000 }); systemdProbe = true; } catch { systemdProbe = false; }
  }
  return systemdProbe;
}
const MEM_RE = /^\d+(\.\d+)?[KMGT]?$/i, CPU_RE = /^\d+%$/, TASKS_RE = /^\d+$/;
/** #4690: default `TasksMax` of a lane scope; `tasks_max: 0|off` (or any non-count) turns the cap off. */
export const DEFAULT_LANE_TASKS_MAX = 1024;
let scopeSeq = 0;
/**
 * Cap the whole lane process tree: spawn under `systemd-run --user --scope --unit=.. -p TasksMax=.. [-p MemoryMax=..] [-p CPUQuota=..]`.
 * #4690: `TasksMax` is on by default (one runaway lane cannot fork-bomb the host); unset limits use the default, invalid ones are dropped.
 * Returns `unit` (the scope name) when wrapped, so the runner can read the scope's limit events.
 */
export function wrapLaneLimits(bin, args, limits, unit = `forgedock-lane-${process.pid}-${++scopeSeq}`) {
  const mem = limits?.memory_max && MEM_RE.test(String(limits.memory_max)) ? String(limits.memory_max) : null;
  const cpu = limits?.cpu_quota && CPU_RE.test(String(limits.cpu_quota)) ? String(limits.cpu_quota) : null;
  const raw = limits?.tasks_max === undefined || limits?.tasks_max === null || limits?.tasks_max === "" ? DEFAULT_LANE_TASKS_MAX : String(limits.tasks_max).trim();
  const tasks = TASKS_RE.test(raw) && Number(raw) > 0 ? Number(raw) : null;
  if (!mem && !cpu && !tasks) return { bin, args };
  return { bin: "systemd-run", unit, args: ["--user", "--scope", "-q", `--unit=${unit}`, ...(tasks ? ["-p", `TasksMax=${tasks}`] : []), ...(mem ? ["-p", `MemoryMax=${mem}`] : []), ...(cpu ? ["-p", `CPUQuota=${cpu}`] : []), "--", bin, ...args] };
}
/** #4690: the one line a run logs when lanes get no scope (systemd-run --user --scope unavailable); null when they are capped. */
export const laneCapNotice = (probe = systemdRunAvailable) => (probe() ? null : "lanes are uncapped: `systemd-run --user --scope` is unavailable here, so no TasksMax/MemoryMax/CPUQuota applies to lane process trees");

/** #4211: a judgment call over data in the prompt only (the refactor:split grouping call): no tool can read a file. */
export const noToolFlags = (caps) => (caps?.strictMcp ? ["--tools", ""]
  : ["--disallowedTools", "Read", "Grep", "Glob", "Bash", "Edit", "Write", "MultiEdit", "NotebookEdit", "WebFetch", "WebSearch", "Task"]);

/** #4456: `--settings` registering the re-read nudge (bin/hooks/reread-nudge.mjs) as a PostToolUse hook on Read and Bash. */
export const REREAD_HOOK = fileURLToPath(new URL("../hooks/reread-nudge.mjs", import.meta.url));
export const rereadHooks = (node = process.execPath, hook = REREAD_HOOK) => {
  const hooks = [{ type: "command", command: `${JSON.stringify(node)} ${JSON.stringify(hook)}` }];
  // #4580: the same script denies a full-file Read of an unchanged path already read twice (PreToolUse)
  return { PostToolUse: [{ matcher: "Read|Bash", hooks }], PreToolUse: [{ matcher: "Read", hooks }] };
};
export const rereadNudgeFlags = (node = process.execPath, hook = REREAD_HOOK) => ["--settings", JSON.stringify({ hooks: rereadHooks(node, hook) })];

/**
 * #4843: ForgeDock owns the subagent model of the sessions it launches. An operator settings.json `env` such as
 * CLAUDE_CODE_SUBAGENT_MODEL=sonnet + _FORCE=1 would otherwise override every subagent, the #4391 Haiku explorer
 * included, and a child env var cannot undo it (settings env wins); a `--settings` flag does. FORCE=0 lets a
 * ForgeDock-defined agent's own `model` win. CLAUDE_CODE_SUBAGENT_MODEL (the default for agents without one) is
 * set only from forge.yaml `agents.subagent_model`; unset leaves the operator's own default alone (#4849).
 */
export const ownedModelEnv = (subagentModel = null) => {
  const m = sanitizeCliModel(subagentModel);
  return { ...(m ? { CLAUDE_CODE_SUBAGENT_MODEL: m } : {}), CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "0" };
};
/** #5118: ForgeDock's pre-tool-use guard (bin/hooks/pre-tool-use.mjs, rule 6 blocks Claude attribution trailers). */
export const PRE_TOOL_USE_HOOK = fileURLToPath(new URL("../hooks/pre-tool-use.mjs", import.meta.url));
/** #5118: a lane container has no operator settings.json, so it carries neither the guard nor the attribution pins. */
export const inSandbox = (env = process.env) => env.IS_SANDBOX === "1" || Boolean(env.CS_SANDBOX_ID);
/**
 * The one `--settings` of a lean session: the owned model env, the attribution pins (#5118: Claude Code's default
 * Co-Authored-By trailer off, whatever the config dir holds), the re-read hooks for builder sessions (#4456), and in a
 * sandbox the pre-tool-use guard on Bash (#5118: second line of defence; local lanes get it from operator settings).
 */
export const leanSettingsFlags = ({ subagentModel = null, reread = false, guard = false } = {}) => {
  const hooks = reread ? rereadHooks() : {};
  if (guard) hooks.PreToolUse = [...(hooks.PreToolUse ?? []), { matcher: "Bash", hooks: [{ type: "command", command: `${JSON.stringify(process.execPath)} ${JSON.stringify(PRE_TOOL_USE_HOOK)}` }] }];
  return ["--settings", JSON.stringify({ env: ownedModelEnv(subagentModel), includeCoAuthoredBy: false, attribution: { commit: "", pr: "" }, ...(Object.keys(hooks).length ? { hooks } : {}) })];
};

export function makeLeanRunner({ runCli = runCliBackendAsync, probe = systemdRunAvailable, subagentModel = null, sandboxed = inSandbox(), apiRoles = [], apiFallback = "cli", apiRunner = runApiCall, env: apiEnv = process.env, resolveBin = resolveClaudeCliBinary, probeTimedOut = cliProbeTimedOut, platform = process.platform, binMissing = spawnTargetMissing } = {}) {
  return async ({ role, issue, cwd, model, resume, system, prompt, readOnly = false, noTools = false, apiEligible = false, apiOnly = false, apiRoles: callRoles = null, apiFallback: callFallback = null, rereadNudge = false, maxTurns = null, agents = null, env = null, idleMs = 0, maxMs = 0, laneLimits = null, control = null, onSpawn = null, session = null, contextMax = 0, turnMax = 0, busy = null, busyMs = 0, onIdleExtend = null, bin: pinnedBin = null, fullSession = false }) => {
    // #5821: a configured one-shot role with a key and an eligible prompt is one Messages API call; any failure falls back to the CLI (lean.api_fallback=cli) or throws (fail)
    const roles = callRoles ?? apiRoles, fallback = callFallback ?? apiFallback;
    if (apiEligible && !resume && roles.includes(role) && !agents) {
      if (!apiKeyPresent(apiEnv)) { if (fallback === "fail") throw new ApiRunnerError("auth", `lean.api_roles includes ${role} but ANTHROPIC_API_KEY is not set`); }
      else {
        try { return await apiRunner({ model, system, ...splitCacheablePrefix(prompt), maxMs, env: apiEnv }); }
        catch (e) { if (fallback === "fail" || apiOnly) throw e; }
      }
    }
    if (apiOnly) throw new ApiRunnerError("auth", `${role} is API-only here: the role is not configured, the call is ineligible or ANTHROPIC_API_KEY is not set`);
    // #5205: a rotation relaunch pins the real claude past the tokenbaton shim; absent, the usual resolution
    const resolved = pinnedBin || resolveBin(cwd);
    // #5844: a probe that timed out under host load is not an absent CLI; spawning a bare name would end needs-human
    if (!resolved && probeTimedOut(cwd)) throw Object.assign(new Error("the claude CLI probe timed out (host busy); not spawning an unresolved name"), { deferCode: OUTCOME_CODES.HOST_BUSY, retryInSeconds: 120, deferDetail: "the claude CLI probe timed out under host load; retried later" });
    const bin = resolved || resolveSpawn("claude", [], { platform }).bin; // win32: a probe miss must not fall back to a bare name (spawn ENOENT)
    // #5844: win32 cannot spawn a bare name; left unresolved while absence is not proven, defer instead of ENOENT
    if (!resolved && platform === "win32" && bin === "claude" && !binMissing("claude", process.env, { platform })) throw Object.assign(new Error("the claude CLI is on PATH but did not resolve to a spawnable target; not spawning a bare name"), { deferCode: OUTCOME_CODES.HOST_BUSY, retryInSeconds: 120, deferDetail: "the claude CLI did not resolve to a spawnable target; retried later" });
    const caps = getClaudeCliCapabilities(cwd);
    // #4391: custom subagents (the explorer) for the builder session; null leaves argv unchanged
    // #5516: fullSession keeps slash commands/Skill/Task (the release test gate invokes /test-gate); otherwise the lean minimal group
    const flags = [...(fullSession ? [] : buildLeanSessionFlags(caps)), ...(noTools ? noToolFlags(caps) : readOnly ? buildReadOnlyToolFlags(caps) : []), ...(agents ? ["--agents", JSON.stringify(agents)] : [])];
    // #4843 owned models, in extraArgs so FORGEDOCK_FULL_SESSION=1 (which drops sessionFlags) keeps them (#4848 BUG-1);
    // #4456 re-read hooks: builder sessions only, and like the other session flags not in a full session
    const settings = leanSettingsFlags({ subagentModel, reread: rereadNudge && !readOnly && !noTools && process.env.FORGEDOCK_FULL_SESSION !== "1", guard: sandboxed });
    const r = await runCli({ spec: { name: `core-${role}` }, userMessage: prompt, systemPrompt: resume ? "" : system,
      args: [String(issue)], cwd, bin, model, maxTurns: caps?.maxTurns ? maxTurns : null, env, sessionFlags: flags, extraArgs: [...(resume ? ["--resume", resume] : []), ...settings],
      logger: { log() {} },
      idleMs, maxMs, stream: idleMs > 0, control, onSpawn, session, busy, busyMs, onIdleExtend, ...(contextMax > 0 ? { contextMax } : {}), ...(turnMax > 0 ? { turnMax } : {}), wrap: probe() ? (b, a) => wrapLaneLimits(b, a, laneLimits) : null });
    // #4395: a resumed session's first turn carries the prior history, so only a fresh session reports a baseline.
    return { text: r.text, sessionId: r.sessionId, usage: r.usage, costUsd: r.costUsd, durationMs: r.durationMs, turns: r.turns, model: r.cliModel ?? "default",
      baselineTokens: resume ? null : (r.baselineTokens ?? null), tools: toolStats(r.toolUses), // #4410: tool calls per turn, re-reads
      endTokens: r.endTokens ?? null, toolUses: Array.isArray(r.toolUses) ? r.toolUses : null, route: "cli" }; // #5812: the route hand-off sizes the plan session and lists what it read
  };
}

/** Parent pid from /proc/<pid>/stat (the field after the parenthesised command name); 0 when unreadable. */
const ppidOf = (root, pid) => { try { const st = readFileSync(join(root, String(pid), "stat"), "utf8"); return Number(st.slice(st.lastIndexOf(")") + 2).split(" ")[1]) || 0; } catch { return 0; } };
/**
 * #4162: processes whose cwd is `dir` or inside it, from /proc (Linux). Excludes this process and its ancestors.
 * Returns [{pid, cmd}]; [] where /proc is unavailable (the caller then skips stopping them).
 */
export function procsInDir(dir, { procRoot = "/proc", self = process.pid } = {}) {
  if (!dir || !existsSync(procRoot)) return [];
  try { dir = realpathSync(dir); } catch { /* not on disk: compare as given */ } // /proc cwd links are resolved paths
  const skip = new Set();
  for (let p = self, i = 0; p > 1 && i < 64 && !skip.has(p); i++) { skip.add(p); p = ppidOf(procRoot, p); }
  const out = [];
  for (const e of readdirSync(procRoot)) {
    if (!/^\d+$/.test(e) || skip.has(Number(e))) continue;
    let at; try { at = readlinkSync(join(procRoot, e, "cwd")); } catch { continue; }
    if (at !== dir && !at.startsWith(`${dir}/`)) continue;
    let cmd = ""; try { cmd = readFileSync(join(procRoot, e, "cmdline"), "utf8").split("\0").filter(Boolean).join(" ").slice(0, 200); } catch { /* exited */ }
    out.push({ pid: Number(e), cmd });
  }
  return out;
}

export const RUN_TMP_MAX_AGE_MS = 6 * 3600 * 1000;
/** Timeout of the Checks API POST that reports the forgedock/verify check run (#4270). */
export const CHECK_RUN_TIMEOUT_MS = 60000;
export const runTmpRoot = () => join(homedir(), ".forge", "tmp", "runs");
const OWNER = ".forge-run-owner";
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code !== "ESRCH"; } };

/** The run-owner marker (#5421): any scratch dir ForgeDock creates under ~/.forge/tmp carries it so gc can reclaim it once its owner is dead. */
export function markOwned(dir, { issue = null, now = () => Date.now(), host = hostname() } = {}) {
  try { writeFileSync(join(dir, OWNER), JSON.stringify({ issue, pid: process.pid, host, created: now() })); } catch { /* best effort: unmarked dirs are only reported */ }
}

/** Per-run scratch dirs under ~/.forge/tmp/runs/<issue>-<run>/. Only dirs carrying our owner marker are ever removed. */
export function makeRunTmp({ root = runTmpRoot(), now = () => Date.now(), alive = pidAlive, host = hostname() } = {}) {
  const inside = (d) => { const r = resolve(d); return r.startsWith(resolve(root) + sep) && !r.slice(resolve(root).length + 1).includes(sep); };
  return {
    /** The dir make(issue, runId) creates, so a ledger can register it first (#4179). */
    path: (runId) => join(root, String(runId)),
    async make(issue, runId) {
      const dir = join(root, String(runId));
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, OWNER), JSON.stringify({ issue, pid: process.pid, host, created: now() }));
      return dir;
    },
    /** Remove a dir this module created (marker present, direct child of the runs root). */
    async remove(dir) {
      if (!dir || !inside(dir) || !existsSync(join(dir, OWNER))) return false;
      rmSync(dir, { recursive: true, force: true });
      return true;
    },
    /** Best-effort: dirs older than 6h whose owner pid is dead on this host. Never touches dirs without our marker. */
    async prune({ maxAgeMs = RUN_TMP_MAX_AGE_MS } = {}) {
      const removed = [];
      let names = [];
      try { names = readdirSync(root); } catch { return removed; }
      for (const n of names) {
        const dir = join(root, n);
        try {
          if (!lstatSync(dir).isDirectory()) continue;
          const own = JSON.parse(readFileSync(join(dir, OWNER), "utf8"));
          if (now() - Number(own.created) < maxAgeMs) continue;
          if (own.host === host && Number.isSafeInteger(own.pid) && alive(own.pid)) continue;
          if (own.host !== host) continue;
          rmSync(dir, { recursive: true, force: true });
          removed.push(n);
        } catch { /* not ours or unreadable: leave it */ }
      }
      return removed;
    },
  };
}

/**
 * SIGTERM to a ledger-registered pid's process group (#4179) and every descendant pid (#5746). Only when the pid is alive and, where /proc exists, its
 * command line still names `marker`, so a reused pid is never signalled. Returns true when the pid is gone or signalled.
 */
/** #5746: every descendant pid of `pid` from `/proc/<n>/stat` ppids, children before none; includes ones that left the group (setsid). */
export function descendantPids(pid, { procDir = "/proc" } = {}) {
  const kids = new Map();
  let names = [];
  try { names = readdirSync(procDir); } catch { return []; }
  for (const d of names) {
    if (!/^\d+$/.test(d)) continue;
    let st = "";
    try { st = readFileSync(join(procDir, d, "stat"), "utf8"); } catch { continue; }
    const ppid = Number(st.slice(st.lastIndexOf(")") + 2).split(" ")[1]); // fields after comm: state ppid ...
    if (!Number.isSafeInteger(ppid)) continue;
    if (!kids.has(ppid)) kids.set(ppid, []);
    kids.get(ppid).push(Number(d));
  }
  const out = [], seen = new Set([Number(pid)]), queue = [Number(pid)];
  while (queue.length) for (const c of kids.get(queue.shift()) ?? []) if (!seen.has(c)) { seen.add(c); out.push(c); queue.push(c); }
  return out;
}

export function killLedgerPid(pid, marker, { kill = process.kill.bind(process), procDir = "/proc" } = {}) {
  const n = Number(pid);
  if (!Number.isSafeInteger(n) || n <= 1) return false;
  if (!pidAlive(n)) return true;
  if (marker && existsSync(procDir)) {
    let cmd = "";
    try { cmd = readFileSync(join(procDir, String(n), "cmdline"), "utf8"); } catch { return true; } // exited meanwhile
    if (!cmd.includes(String(marker))) return true; // pid reused by something else: not ours any more
  }
  // #5746: stopping a lane stops its whole process tree; a builder that left the lane's process group (setsid) is signalled by pid
  const tree = existsSync(procDir) ? descendantPids(n, { procDir }) : [];
  let ok;
  try { kill(-n, "SIGTERM"); ok = true; } catch { try { kill(n, "SIGTERM"); ok = true; } catch (e) { ok = e?.code === "ESRCH"; } }
  for (const c of tree) { try { kill(c, "SIGTERM"); } catch { /* gone */ } }
  return ok;
}

/**
 * Heavy-step gate on free disk (#5421): below `minFreeGb()` the guard runs `gc()` (owned GC) once, re-checks, and, if the
 * disk is still low, refuses the step with a DISK_LOW error (an image build must not fill the host). Otherwise it passes
 * through to `heavy.acquire`. A failed gc or probe never refuses.
 */
export function guardHeavyDisk(heavy, { host, minFreeGb = () => null, gc = async () => {} } = {}) {
  if (!heavy) return heavy;
  return {
    ...heavy,
    async acquire(entry, cfg) {
      const min = await minFreeGb();
      if ((await diskLow({ host, minFreeGb: min })).low) {
        try { await gc(); } catch { /* the re-check decides */ }
        const again = await diskLow({ host, minFreeGb: min });
        if (again.low) { const e = new Error(`host disk low: ${again.reasons.join(", ")}`); e.code = "DISK_LOW"; throw e; }
      }
      return heavy.acquire(entry, cfg);
    },
  };
}

/**
 * Lane ramp stamps (#5845): lanes are separate processes, so the lanes admitted within the ramp window are files in
 * `schedDir()/lane-ramp/` (one `<pid>.json` per lane, `{pid, at, mb}`, so concurrent lanes never overwrite each other),
 * plus `peaks.json` (recent peak RSS in MB, newest last). Every read fails open to null/0 and drops dead or expired stamps.
 */
const PEAKS_KEPT = 20;
export function makeRampStore({ dir = join(schedDir(), "lane-ramp"), now = () => Date.now(), pid = process.pid, defaultMb = ADMISSION_DEFAULTS.lane_mem_mb } = {}) {
  const live = (rampS) => {
    const out = [];
    for (const f of readdirSync(dir)) {
      if (!/^\d+\.json$/.test(f)) continue;
      const file = join(dir, f);
      try {
        const st = JSON.parse(readFileSync(file, "utf8"));
        const stale = now() - st.at >= Math.max(rampS, 1) * 1000 * 2; // kept for one extra window so a slightly longer ramp still sees it
        if (stale || !pidAlive(st.pid)) { rmSync(file, { force: true }); continue; }
        if (now() - st.at < rampS * 1000) out.push(st);
      } catch { /* unreadable stamp: ignore */ }
    }
    return out;
  };
  const peaks = () => { try { return (JSON.parse(readFileSync(join(dir, "peaks.json"), "utf8")).peaks ?? []).filter(Number.isFinite); } catch { return []; } };
  const footprint = () => {
    const p = peaks();
    if (!p.length) return defaultMb;
    const sorted = [...p].sort((a, b) => a - b);
    return Math.max(defaultMb, Math.ceil(sorted[Math.floor(sorted.length / 2)]), Math.ceil(sorted[sorted.length - 1] * 0.9)); // conservative: near the max, never under the default
  };
  const guard = (fn, fallback) => (...a) => { try { return fn(...a); } catch { return fallback; } };
  return {
    rampingMb: guard((rampS) => live(rampS).reduce((t, st) => t + (Number(st.mb) > 0 ? Number(st.mb) : defaultMb), 0), null),
    rampingLanes: guard((rampS) => live(rampS).length, null),
    laneFootprintMb: guard(footprint, null),
    /** Called once this lane passed admission: it will grow for the next ramp window. */
    recordAdmission: guard((mb = footprint()) => { writeAtomic(join(dir, `${pid}.json`), JSON.stringify({ pid, at: now(), mb })); return true; }, false),
    /** Called at lane end with the lane's peak RSS in MB. */
    recordPeakRss: guard((mb) => {
      if (!(Number(mb) > 0)) return false;
      writeAtomic(join(dir, "peaks.json"), JSON.stringify({ peaks: [...peaks(), Math.ceil(Number(mb))].slice(-PEAKS_KEPT) }));
      return true;
    }, false),
  };
}

/** Real host probes for admission (#4105). MemAvailable from /proc/meminfo (fallback os.freemem), statfs for tmp. */
export function makeHostProbe() {
  return {
    ...makeRampStore(),
    memAvailableMb() {
      try {
        const m = /^MemAvailable:\s+(\d+)\s+kB/m.exec(readFileSync("/proc/meminfo", "utf8"));
        if (m) return Math.floor(Number(m[1]) / 1024);
      } catch { /* not Linux */ }
      return Math.floor(freemem() / 1048576);
    },
    async freeMb(p) {
      let dir = p;
      while (dir && !existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
      const s = await fsp.statfs(dir);
      return Math.floor((Number(s.bavail) * Number(s.bsize)) / 1048576);
    },
    loadAvg1: () => loadavg()[0],
    cores: () => cpus().length || 1,
    /** Live lanes on this host from the ledger (#4182), this lane included once it registered. */
    activeLanes: () => countLiveLanes({ root: ledgerRoot(), host: hostname() }),
    /** Filesystems a lane fills (#5421): the worktree root and ~/.forge. */
    hygienePaths: (cwd = process.cwd()) => [...new Set([join(cwd, ".claude", "worktrees"), join(homedir(), ".forge")])],
    tmpPaths: () => [...new Set([join(homedir(), ".forge", "tmp"), tmpdir(), "/tmp"].filter((x) => existsSync(x) || x === join(homedir(), ".forge", "tmp")))],
  };
}

/**
 * #5718: the read and cancel seams of CI runs, on any `gh(args)` runner (the lane io and `forgedock ci cancel-superseded` share them).
 * `checkSuites(sha)`: [{id, status, conclusion, app}] (status queued | in_progress | completed), for verify.settle.
 * `branchRuns(branch)`: the queued and running runs, [{id, headSha, status, event, actor, createdAt}], for verify.cancel_superseded.
 * `viewerLogin()`: the login this process acts as; an installation token has no user, so a bot sets FORGE_BOT_LOGIN.
 */
export function ciRunSeams({ gh, repo }) {
  const rows = (out) => String(out ?? "").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  return {
    async checkSuites(sha) { return rows(await gh(["api", "--paginate", `repos/${repo}/commits/${sha}/check-suites`, "--jq", ".check_suites[] | {id, status, conclusion, app: .app.slug} | @json"])); },
    async branchRuns(branch) {
      const jq = ".workflow_runs[] | {id, headSha: .head_sha, status, event, actor: (.triggering_actor.login // .actor.login // null), createdAt: .created_at} | @json";
      const out = [];
      for (const status of ["queued", "in_progress"]) out.push(...rows(await gh(["api", "--paginate", `repos/${repo}/actions/runs?branch=${encodeURIComponent(branch)}&status=${status}&per_page=100`, "--jq", jq])));
      return out;
    },
    async cancelRun(id) { await gh(["api", "-X", "POST", `repos/${repo}/actions/runs/${id}/cancel`]); },
    async viewerLogin() {
      const env = String(process.env.FORGE_BOT_LOGIN ?? "").trim();
      if (env) return env;
      try { return String(await gh(["api", "user", "--jq", ".login"])).trim() || null; } catch { return null; }
    },
  };
}

/**
 * Required status checks for `lane` (#4158): the union of classic branch protection (contexts + checks) and the
 * repository rulesets that apply to the branch (`rules/branches/{lane}`, type required_status_checks). Each source
 * fails independently to [] (so one never hides the other); `unreadable` is set when a source failed for a reason other than a 404 (#5382).
 * `requiredChecksFor` is the names only.
 */
export async function requiredChecksRead({ gh, repo, lane }) {
  const classic = async () => {
    const j = JSON.parse(String(await gh(["api", `repos/${repo}/branches/${lane}/protection/required_status_checks`])));
    return [...(j.contexts ?? []), ...(j.checks ?? []).map((c) => c?.context)];
  };
  const rulesets = async () => {
    // --jq emits one context per line across all pages, so pagination needs no JSON stitching.
    const out = String(await gh(["api", "--paginate", `repos/${repo}/rules/branches/${lane}`,
      "--jq", '.[] | select(.type == "required_status_checks") | .parameters.required_status_checks[]?.context']));
    return out.split("\n").map((x) => x.trim());
  };
  // A 404 is an answer (no protection, no rulesets); any other failure (403 for a non-admin token, network) is an unreadable source.
  let unreadable = false;
  const safe = async (f) => { try { const v = await f(); return Array.isArray(v) ? v : []; } catch (e) { if (!/\b404\b|not found|not protected/i.test(String(e?.message ?? e))) unreadable = true; return []; } };
  const all = [...(await safe(classic)), ...(await safe(rulesets))];
  return { checks: [...new Set(all.filter((x) => typeof x === "string" && x))], unreadable };
}

export const requiredChecksFor = async (opts) => (await requiredChecksRead(opts)).checks;

/** Command-failure messages keep short args verbatim and replace any longer than 200 chars with its length, so stderr stays visible. */
export const elideArgs = (args) => (args ?? []).map((a) => { const t = String(a); return t.length > 200 ? `<${t.length} chars>` : t; }).join(" ");

/** #5592: stdout cap of a lane-path git/gh/docker call; output past it is cut, never an error. */
export const EXEC_CAPPED_BYTES = 100 * 1024 * 1024;
/**
 * #5592: like `execFile` resolving stdout, but a child that prints more than `cap` bytes is stopped and its output
 * truncated (marker appended) instead of failing with `stdout maxBuffer length exceeded`: a commit that removes a
 * 485 MB archive made `git diff base...HEAD` kill the lane after it had pushed. A non-zero exit rejects with
 * {stdout, stderr, code} like execFile, unless the exit came from our own stop (then the capped text is the result).
 */
export function execCapped(bin, args, { cwd, env, timeout = 120000, cap = EXEC_CAPPED_BYTES, spawnFn = spawn } = {}) {
  return new Promise((res, rej) => {
    const child = spawnFn(bin, args, { cwd, ...(env ? { env } : {}), stdio: ["ignore", "pipe", "pipe"] });
    const chunks = []; let size = 0, cut = false, err = "", timedOut = false;
    const timer = timeout > 0 ? setTimeout(() => { timedOut = true; try { child.kill("SIGKILL"); } catch { /* gone */ } }, timeout) : null;
    child.stdout.on("data", (b) => {
      if (cut) return;
      const room = cap - size;
      if (b.length > room) { if (room > 0) chunks.push(b.subarray(0, room)); size = cap; cut = true; try { child.kill("SIGTERM"); } catch { /* gone */ } return; }
      chunks.push(b); size += b.length;
    });
    child.stderr.on("data", (b) => { if (err.length < 64000) err += String(b); });
    child.on("error", (e) => { if (timer) clearTimeout(timer); rej(e); });
    child.on("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      const out = Buffer.concat(chunks).toString("utf8") + (cut ? `\n[forgedock: output truncated at ${cap} bytes]\n` : "");
      if (cut || code === 0) return res(out);
      // 2026-11-26: a long argument (a --body of a FORGE:CONTRACT) filled the recorded detail and hid stderr, the actual reason
      const e = new Error(`Command failed: ${bin} ${elideArgs(args)}${timedOut ? " (timed out)" : ""}\n${err}`);
      Object.assign(e, { code: timedOut ? null : code, signal, killed: timedOut, stdout: out, stderr: err });
      rej(e);
    });
  });
}

/** Combined stdout+stderr kept per declared check command (tail). */
const CHECK_OUTPUT_CAP = 64000;
/** #4240: run a forge.yaml declared check command locally (no gh, no Actions); {rc, output}, rc 124 on timeout. `env` (#4323) is merged over process.env. */
/** #5598: best-effort removal of the containers a check started (labelled by the docker shim); never throws. */
export async function reapContainers(label, { timeoutMs = 20000, env = process.env } = {}) {
  try {
    const ids = String((await pexec("docker", ["ps", "-aq", "--filter", `label=${label}`], { timeout: timeoutMs, env })).stdout ?? "").split(/\s+/).filter(Boolean);
    if (ids.length) await pexec("docker", ["rm", "-f", ...ids], { timeout: timeoutMs, env });
    return ids;
  } catch { return []; }
}

/**
 * #6117: `path` with the system dirs appended when missing. A lane env whose PATH holds only toolchain pins (`/opt/x`) made
 * the preflight probe's `spawn("bash")` ENOENT (rc 127), parking the lane "Remote sandbox lacks bash" while /usr/bin/bash existed.
 * Appended last, so a pinned tool still wins and nothing already on the PATH moves. Not applied on Windows.
 */
export const SYSTEM_DIRS = Object.freeze(["/usr/local/bin", "/usr/bin", "/bin"]);
export function withSystemDirs(path, { platform = process.platform } = {}) {
  if (platform === "win32") return path;
  const have = String(path ?? "").split(":").filter(Boolean);
  return [...have, ...SYSTEM_DIRS.filter((d) => !have.includes(d))].join(":");
}

export function runCheckCommand({ command, cwd, timeoutMs = 300000, env = null, graceMs = 2000 }) {
  const reapLabel = `forgedock.reap=${randomBytes(8).toString("hex")}`;
  const inner = new Promise((finish) => {
    let out = "", timedOut = false, child;
    const add = (b) => { out += String(b); if (out.length > 2 * CHECK_OUTPUT_CAP) out = out.slice(-CHECK_OUTPUT_CAP); };
    const childEnv = { ...process.env, ...(env ?? {}), FORGE_REAP_LABEL: reapLabel };
    childEnv.PATH = withSystemDirs(childEnv.PATH); // #6117
    try { child = spawn("bash", ["-c", String(command)], { cwd, detached: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: childEnv }); }
    catch (e) { finish({ rc: 127, output: String(e?.message ?? e) }); return; }
    const kill = (sig) => { try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* gone */ } } };
    const timer = setTimeout(() => { timedOut = true; kill("SIGTERM"); setTimeout(() => kill("SIGKILL"), graceMs).unref(); }, timeoutMs);
    child.stdout.on("data", add); child.stderr.on("data", add);
    child.on("error", (e) => { clearTimeout(timer); finish({ rc: 127, output: `${out}${String(e?.message ?? e)}`.slice(-CHECK_OUTPUT_CAP) }); });
    child.on("close", (code) => {
      clearTimeout(timer);
      const tail = out.slice(-CHECK_OUTPUT_CAP);
      if (!timedOut && code === HEAVY_DEFER_CODE && tail.includes(HEAVY_DEFER_MARKER) && / deferred, /.test(tail)) { finish({ rc: 124, output: `${tail}\n(heavy gate unavailable: infra, not a code failure)` }); return; } // #6242
      finish(timedOut ? { rc: 124, output: `${tail}\n(timed out after ${Math.round(timeoutMs / 1000)}s)` } : { rc: Number.isInteger(code) ? code : 1, output: tail });
    });
  });
  return inner.then(async (r) => { await reapContainers(reapLabel, { env: { ...process.env, ...(env ?? {}) } }); return r; });
}

/**
 * #4507: a per-run gh HTTP cache (XDG_CACHE_HOME on the gh child only), so concurrent lanes never share a cache entry.
 * `reset()` drops the current dir (only one this cache created) and switches to a fresh one; with no `root` the dirs
 * are mkdtemp dirs under `tmp`, removed by `dispose()`.
 */
export function makeGhCache({ root = null, tmp = tmpdir() } = {}) {
  let n = 0, dir = root ? join(root, "gh-cache") : null, disposed = false;
  const made = new Set();
  const drop = (d) => { if (d && made.has(d)) { try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } made.delete(d); } };
  return {
    env() {
      if (!dir || disposed) return undefined; // after dispose (run teardown) gh falls back to its default cache
      if (!made.has(dir)) { try { mkdirSync(dir, { recursive: true, mode: 0o700 }); made.add(dir); } catch { return undefined; } }
      return { XDG_CACHE_HOME: dir };
    },
    reset() {
      drop(dir);
      if (disposed) return;
      if (root) { dir = join(root, `gh-cache-${++n}`); return; }
      try { dir = mkdtempSync(join(tmp, "forge-gh-cache-")); made.add(dir); markOwned(dir); } catch { dir = null; }
    },
    dispose() { disposed = true; for (const d of [...made]) drop(d); },
  };
}

/** #6233: classify a `claude auth status` result. Only the documented logged-out signal is `ok:false`; everything else that is not success is unknown. */
export function classifyAuthStatus({ error = null, status = null, out = "" } = {}) {
  if (error || status === null) return { ok: null, warning: `claude auth status did not run (${String(error?.code ?? error?.message ?? "timeout or signal").slice(0, 80)})` };
  const text = String(out ?? "");
  if (/"loggedIn"\s*:\s*false/i.test(text) || (status === 1 && /\bnot logged in\b/i.test(text))) return { ok: false };
  if (status === 0) return { ok: true };
  return { ok: null, warning: `claude auth status exited ${status} without the logged-out signal; treated as unknown, not as a login failure: ${text.trim().split("\n")[0].slice(0, 120)}` };
}

export function makeLeanIo({ repo, subagentModel = readSubagentModel() }) {
  const base = makeIo();
  const seqLeaseIo = makeSequenceLeaseIo(); // #5340: one instance: sequence leases, surface leases and declarations
  const rawRun = (bin) => async (args, opts = {}) => execCapped(bin, args, { cwd: opts.cwd, timeout: 120000, ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}) });
  // GitHub API budget: conditional-REST reads, memoised reads, and a hold-and-retry on rate-limit exhaustion (FORGEDOCK_GH_BUDGET=off disables).
  const budgetOn = !/^(off|0|false)$/i.test(process.env.FORGEDOCK_GH_BUDGET ?? "");
  const ghRate = budgetOn ? makeRateState({ gh: rawRun("gh") }) : null;
  const ghBudget = budgetOn ? makeBudgetedGh(rawRun("gh"), { rate: ghRate }) : rawRun("gh");
  const run = (bin) => (bin === "gh" ? ghBudget : rawRun(bin));
  /** #5235: paths the other open PRs on `lane` carry (gh only, no fetch); [] on any failure. */
  const openPrFiles = async (cwd, lane) => {
    try {
      const me = String(await run("git")(["rev-parse", "--abbrev-ref", "HEAD"], { cwd })).trim();
      const prs = JSON.parse(await run("gh")(["pr", "list", "--state", "open", "--base", lane, "--limit", "100", "--json", "headRefName,files"], { cwd }));
      return prs.filter((p) => p?.headRefName !== me).flatMap((p) => (p?.files ?? []).map((f) => String(f?.path ?? "")));
    } catch { return []; }
  };
  // #5990: the dispatcher's read gh runs under nice so a busy host keeps its event loop; spawns are counted by the reader
  const readGh = process.platform === "win32" ? run("gh") : async (args, opts = {}) => run("nice")(["-n", "10", "gh", ...args], opts);
  return {
    ghCache: (root) => makeGhCache({ root }),
    readGh, // #5990: the dispatcher's read gh, under nice
    gh: run("gh"), ghBudget: budgetOn ? ghBudget : null, ghRate: ghRate ? { admission: () => ghRate.admission() } : null, git: run("git"), docker: run("docker"), killGroup: async (pid, marker) => killLedgerPid(pid, marker), ledger: (opts) => makeLedger(opts), runTmp: makeRunTmp(), host: makeHostProbe(), heavy: guardHeavyDisk(makeHeavyIo({ host: makeHostProbe() }), { host: makeHostProbe(), minFreeGb: async () => (await import("../gc.mjs")).readHygiene(process.cwd()).min_free_gb, gc: async () => { const g = await import("../gc.mjs"); return g.runOwnedGc({ probes: g.makeGcProbes({ cwd: process.cwd() }), hygiene: g.readHygiene(process.cwd()), budgetMs: 60000 }); } }), projector: makeProjector({ gh: base.gh }, { repo }), runner: makeLeanRunner({ subagentModel }), waitCiGreen: base.waitCiGreen,
    /** Shared dependency cache (#4220): the repo's own package manager, argv only, bounded by the cache's timeout. */
    deps: makeDepCache({ exec: async (cmd, args, { cwd, env, timeoutMs } = {}) => String((await pexec(cmd, args, { cwd, env: { ...process.env, ...(env ?? {}) }, timeout: timeoutMs ?? 0, maxBuffer: 100 * 1024 * 1024 })).stdout) }),
    /**
     * #6206/#6233: the cheap login probe (`claude auth status`, no model call) the admit probe runs before any builder session. It runs with the
     * lane's own env (`env`: CLAUDE_CONFIG_DIR, API-key vars), so a pinned-profile or API-key lane is probed as itself. `ok` false only for the
     * documented logged-out signal (exit 1 with "Not logged in" or loggedIn:false); any other non-zero exit, a missing binary or a timeout is unknown
     * (`ok` null, `warning` set): the caller fails open and records the warning.
     */
    async claudeAuthProbe({ env = null } = {}) {
      const { spawnSync } = await import("node:child_process");
      const r = spawnSync("claude", ["auth", "status"], { timeout: 15000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...(env ?? {}) } });
      return classifyAuthStatus({ error: r.error, status: r.status, out: `${r.stdout ?? ""}\n${r.stderr ?? ""}` });
    },
    /** #6206: the admit probe's own read of the required checks (a separate seam, so the precheck's and the merge policy's reads are unchanged). */
    async baseRequiredChecks(lane) { return requiredChecksFor({ gh: run("gh"), repo, lane }); },
    /** Names of the checks the base branch requires: classic protection plus rulesets (#4158). [] when neither has any. */
    async requiredChecks(lane) { return requiredChecksFor({ gh: run("gh"), repo, lane }); },
    /**
     * #5820: the scripts/ci-local plan of the lane's change (CI definitions from the base ref plus the lane's edits, change
     * scoped), in a child process so the yq calls never block the lane. Rejects with ci-local's DEGRADED reason (no yq).
     */
    ciLocalPlan: (a) => ciLocalPlan(a),
    /**
     * The engine's own run of `forgedock conformance check` on a lane whose builder never ran it: same code path as the CLI, not recorded
     * as a builder run. Resolves {ok, text, failures}; text is the exact table the builder would have seen.
     */
    async precheckSelfCheck({ wt, base }) {
      const { precheckCheckFromCli } = await import("../engine-cli.mjs");
      const lines = [];
      const r = await precheckCheckFromCli(["--repo", wt, "--base", base], { out: (l) => lines.push(String(l)), appendFile: async () => {} });
      return { ok: r.ok === true, text: lines.join("\n"), failing: r.failing, ran: r.ran, fingerprint: r.fingerprint };
    },
    async conformancePreflight({ wt, base }) {
      const { checkFromCli } = await import("../engine-cli.mjs");
      const lines = [];
      const r = await checkFromCli(["--repo", wt, "--base", base], { out: (l) => lines.push(String(l)), appendFile: async () => {} });
      const failures = [...(r.review ?? []), ...(r.conformance ?? []), ...(r.validate ?? []).filter((x) => !x.status && x.rc !== 0).map((x) => ({ code: "conformance.unimplemented", detail: `validate ${x.id} failed (exit ${x.rc})` }))];
      return { ok: r.ok === true, text: lines.join("\n"), failures };
    },
    /** [{name, state: success|failure|pending, url, head}] for the PR's checks; `head` is the PR head the rollup belongs to (#4240). */
    async checkStates(pr) {
      const j = JSON.parse(await run("gh")(["pr", "view", String(pr), "-R", repo, "--json", "statusCheckRollup,headRefOid"]));
      return (j.statusCheckRollup ?? []).map((c) => {
        const v = String(c.conclusion || c.state || "").toUpperCase();
        const state = ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(v) ? "success" : ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(v) ? "failure" : "pending";
        return { name: c.name ?? c.context, state, url: c.detailsUrl || c.targetUrl || null, head: j.headRefOid ?? null };
      });
    },
    /** #4240: one declared check command (`bash -c`) in `cwd`; never throws. A timeout kills the process group and gives rc 124. */
    runCommand: runCheckCommand,
    /** #4328: a read-only freeze-time probe of a validate command's tool or module (separate from runCommand). */
    probeCommand: runCheckCommand,
    /** #4393: freeze-time execution of a validate command on the base worktree (not read-only; the engine reverts what it changes). */
    preflightRun: runCheckCommand,
    /** #4167 verify-by-CI: `gh workflow run` on the lane branch; inputs become -f key=value. */
    async dispatchWorkflow({ workflow, ref, inputs = {} }) {
      await run("gh")(["workflow", "run", String(workflow), "-R", repo, "--ref", String(ref), ...Object.entries(inputs).flatMap(([k, v]) => ["-f", `${k}=${v}`])]);
    },
    /** Recent workflow_dispatch runs of `workflow` on `branch`, newest first: [{databaseId, headSha, status, conclusion, url, name, attempt}]. */
    async workflowRuns({ workflow, branch }) {
      return JSON.parse(await run("gh")(["run", "list", "-R", repo, "--workflow", String(workflow), "--branch", String(branch), "--event", "workflow_dispatch",
        "--limit", "10", "--json", "databaseId,headSha,status,conclusion,url,name,attempt"]) || "[]");
    },
    /** #4387: rerun the failed jobs of an Actions run once (`gh run rerun <id> --failed`); throws when it cannot start. */
    async rerunFailedJobs(runId) {
      await run("gh")(["run", "rerun", String(runId), "--failed", "-R", repo]);
    },
    /** #5692: Actions runs of a head sha, newest first: [{id, status, conclusion}]. */
    async runsForSha(sha) {
      const j = JSON.parse(await run("gh")(["api", `repos/${repo}/actions/runs?head_sha=${encodeURIComponent(sha)}`]) || "{}");
      return (j.workflow_runs ?? []).map((r) => ({ id: r.id, status: r.status, conclusion: r.conclusion ?? null }));
    },
    /** #5692: jobs of one run with their steps: [{id, name, status, conclusion, steps:[{name, status, conclusion, completed_at}]}]. */
    async jobsOf(runId) {
      const j = JSON.parse(await run("gh")(["api", `repos/${repo}/actions/runs/${encodeURIComponent(String(runId))}/jobs?per_page=100`]) || "{}");
      return (j.jobs ?? []).map((x) => ({ id: x.id, name: x.name, status: x.status, conclusion: x.conclusion ?? null,
        steps: (x.steps ?? []).map((s) => ({ name: s.name, status: s.status, conclusion: s.conclusion ?? null, completed_at: s.completed_at ?? null })) }));
    },
    /** #5692: `gh run cancel <id>`; throws when it cannot. */
    async cancelRun(runId) { await run("gh")(["run", "cancel", String(runId), "-R", repo]); },
    /** #5692: router long-poll GET /ci/events (FORGEDOCK_CI_EVENTS_URL + FORGEDOCK_CI_TOKEN); null when unconfigured or unreachable. */
    async ciEventsWait({ repo: r = repo, sha, pr, since = 0, waitS = 0 }) {
      const base = process.env.FORGEDOCK_CI_EVENTS_URL || process.env.FORGE_CI_EVENTS_URL;
      if (!base) return null;
      try {
        const u = new URL(base);
        u.search = new URLSearchParams({ repo: r, ...(sha ? { sha } : { pr: String(pr) }), since: String(since), wait: String(waitS) }).toString();
        const res = await fetch(u, { headers: process.env.FORGEDOCK_CI_TOKEN ? { authorization: `Bearer ${process.env.FORGEDOCK_CI_TOKEN}` } : {}, signal: AbortSignal.timeout((waitS + 10) * 1000) });
        return res.ok ? await res.json() : null;
      } catch { return null; }
    },
    /** Check runs on a commit (push-triggered CI): [{name, state: success|failure|pending, url, id, conclusion}], same mapping as checkStates; `id` orders attempts (#4387). */
    async commitChecks(sha) {
      const out = String(await run("gh")(["api", "--paginate", `repos/${repo}/commits/${sha}/check-runs`, "--jq", ".check_runs[] | {id, name, status, conclusion, url: .html_url} | @json"]));
      return out.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l)).map((c) => {
        const v = String(c.status === "completed" ? c.conclusion ?? "" : "").toUpperCase();
        const state = ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(v) ? "success" : ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"].includes(v) ? "failure" : "pending";
        return { name: c.name, state, url: c.url ?? null, id: c.id ?? null, conclusion: c.status === "completed" ? String(c.conclusion ?? "").toLowerCase() || null : null }; // #4387 id orders attempts; #4403 raw conclusion (skipped = not run)
      });
    },
    ...ciRunSeams({ gh: run("gh"), repo }), // #5718: checkSuites, branchRuns, cancelRun, viewerLogin
    /**
     * #4270 verify.check_run: one completed check run on `sha` (`gh api -X POST repos/<repo>/check-runs`, JSON on stdin).
     * Needs a token allowed to create check runs (GitHub App, checks:write). Resolves {id, html_url}; throws on failure.
     */
    async createCheckRun({ sha, name, conclusion, title, summary, text }) {
      const body = JSON.stringify({ name, head_sha: sha, status: "completed", conclusion, output: { title, summary, text } });
      const out = await runWithInput("gh", ["api", "-X", "POST", `repos/${repo}/check-runs`, "--input", "-"], body, CHECK_RUN_TIMEOUT_MS);
      const j = JSON.parse(out || "{}");
      return { id: j.id ?? null, html_url: j.html_url ?? null };
    },
    /** Failed-job logs of an Actions run (`gh run view --log-failed`), tail-capped; "" when unreadable. */
    async failedLogs(runId) {
      try { const out = String(await run("gh")(["run", "view", String(runId), "-R", repo, "--log-failed"])); return out.length > 64000 ? out.slice(-64000) : out; } catch { return ""; }
    },
    async transitionLabel(issue, state) { await pexec("bash", [script("transition-label.sh"), String(issue), "-R", repo, state], { timeout: 60000 }); },
    /** Finding lifecycle (#5254): needs-validation to validated / false-positive. */
    async validateLabel(issue, verdict) { await pexec("bash", [script("transition-label.sh"), "--validate", verdict, String(issue), "-R", repo], { timeout: 60000 }); },
    /**
     * Append the parent's deferred items to the aggregates only (scripts/file-deferred-followups.sh: trusted lookup, append,
     * create, duplicate re-check): the release rollup, the batch external aggregate and the batch host aggregate; never a
     * per-parent issue, and an engineering item is rejected (exit 2, #5207). items: [{key, why, class?}]; the key is the
     * item's identity (column 5, column 1 is `-`). milestone / defaultMilestone: the parent's and forge.yaml followups.default_milestone; lane: the release lane of the post-deploy rollup (#4724).
     * batchId: the external aggregate's batch (FORGE_BATCH_ID); rollupLabel: forge.yaml followups.rollup_issue_label (FORGE_ROLLUP_LABEL) (#5078).
     * ownerTracker / postdeployRollup: forge.yaml orchestrate.owner_tracker / postdeploy_rollup (FORGE_OWNER_TRACKER / FORGE_POSTDEPLOY_ROLLUP, #6339): declared destinations, appended to and never replaced by per-batch issues.
     * Returns {key: issueNumber}; throws on exit 2/3/4.
     */
    async fileFollowups({ parent, items, milestone = null, defaultMilestone = null, lane = null, batchId = null, rollupLabel = null, ownerTracker = null, postdeployRollup = null }) {
      const tsv = items.map((i) => `-\t${i.why}\t\t${i.class ?? ""}\t${i.key}`).join("\n") + "\n";
      const env = { ...process.env, ...(milestone ? { FORGE_FOLLOWUP_MILESTONE: String(milestone) } : {}), ...(defaultMilestone ? { FORGE_FOLLOWUPS_DEFAULT_MILESTONE: String(defaultMilestone) } : {}), ...(lane ? { FORGE_RELEASE_LANE: String(lane) } : {}), ...(batchId ? { FORGE_BATCH_ID: String(batchId) } : {}), ...(rollupLabel ? { FORGE_ROLLUP_LABEL: String(rollupLabel) } : {}), ...(ownerTracker ? { FORGE_OWNER_TRACKER: String(ownerTracker) } : {}), ...(postdeployRollup ? { FORGE_POSTDEPLOY_ROLLUP: String(postdeployRollup) } : {}) }; // #4724: the post-deploy rollup is one per release lane
      const out = await runWithInput("bash", [script("file-deferred-followups.sh"), "--parent", String(parent), "--repo", repo], tsv, 180000, env);
      return followupMap(out, items);
    },
    /** #6686: close per-batch aggregate trackers whose items are all ticked or carried by the owner tracker; best effort, never throws. */
    async sweepBatchTrackers({ ownerTracker = null } = {}) {
      try { return await sweepBatchTrackers({ repo, gh: run("gh"), ownerTracker }); } catch { return []; }
    },
    /**
     * forge#4163: forge.yaml env.setup, once per fresh lane worktree: `bash -c <command>` in cwd with the lane env.
     * Resolves {exit, stdout, stderr} (output tails); a non-zero exit, timeout or spawn error never throws.
     */
    runSetup({ cwd, command, env = null, timeoutMs = 15 * 60000 }) {
      return new Promise((res) => {
        execFile("bash", ["-c", command], { cwd, env: { ...process.env, ...(env ?? {}) }, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
          const tail = (x) => String(x ?? "").slice(-2000);
          if (!err) return res({ exit: 0, stdout: tail(stdout), stderr: tail(stderr) });
          const exit = Number.isInteger(err.code) ? err.code : 1;
          const why = err.killed ? `timed out after ${Math.round(timeoutMs / 1000)}s` : typeof err.code === "string" ? err.code : "";
          res({ exit: exit === 0 ? 1 : exit, stdout: tail(stdout), stderr: tail([stderr, why].filter(Boolean).join("\n")) });
        });
      });
    },
    /** forge#4159: scripts/structure-delta.sh over base...HEAD in cwd; null on any failure (never fails a run). */
    async structureDelta({ cwd, base }) {
      try { return JSON.parse((await pexec("bash", [script("structure-delta.sh"), `${base}...HEAD`], { cwd, timeout: 30000, maxBuffer: 16 * 1024 * 1024 })).stdout); } catch { return null; }
    },
    /** #4450: public-API-shape changes of base...HEAD in cwd (bin/lean/apishape.mjs); any failure is {status: "unknown"} (an upgrade). */
    async apiShape({ cwd, base }) {
      try { return await detectApiShape({ cwd, base, head: "HEAD" }); } catch (e) { return { status: "unknown", changes: [], unknown: [{ file: "*", lang: null, reason: String(e?.message ?? e).slice(0, 200) }] }; }
    },
    /** #4375: the repo's learned-pitfall ledger, local only (~/.forge/pitfalls, FORGE_PITFALLS_DIR). */
    pitfalls: makePitfallStore(),
    /** forge#4275: the context pack's facts for one issue (bin/lean/context.mjs), from gh and git only; sources fail independently. */
    contextFacts: (args) => gatherContextFacts({ ...args, io: { gh: run("gh"), git: run("git"), exists: async (p) => existsSync(p), declared: (a) => seqLeaseIo.declared(a) } }), // #5340: in-flight sibling declarations
    /** forge#4195: scripts/hotspots.sh facts for `paths` in cwd (growth since base when given; config = the host forge.yaml, #5163); null on any failure. */
    async hotspots({ cwd, base = null, paths = [], config = null }) {
      const args = [script("hotspots.sh"), ...(config ? ["--config", config] : []), ...(base ? ["--base", base] : []), "--", ...paths];
      try { return JSON.parse((await pexec("bash", args, { cwd, timeout: 30000, maxBuffer: 16 * 1024 * 1024 })).stdout); } catch { return null; }
    },
    /** #4322: tests enumerating the members of the given paths, and new members those tests miss (bin/lean/enumerating.mjs); [] on failure. */
    enumeratingTests: ({ cwd, paths = [] }) => enumeratingTests({ git: (a) => run("git")(a, { cwd }), cwd, paths }),
    enumeratingMissing: ({ cwd, base, excluded, audit }) => missingEntries({ git: (a) => run("git")(a, { cwd }), cwd, base, excluded, audit }),
    /** #6656: per-repo non-member exclusions, a cache rebuilt from FORGE:NONMEMBER issue comments (bin/lean/nonmembers.mjs). */
    nonMembers: { load: (repo) => loadNonMembers({ repo, gh: run("gh") }), save: async (repo, entries) => { try { writeCache(repo, entries); } catch { /* cache only */ } } },
    /** #4322: sequence-numbered files the lane shares with the base (bin/lean/sequence.mjs); snapshot before, verify after a renumber. */
    // #5340: also against the default branch(es) in `extraBases`, which a milestone lane would otherwise not see
    sequenceCheck: async ({ cwd, base, extraBases = [], versioned }) => {
      const git = (a) => run("git")(a, { cwd });
      const out = [...(await sequenceCollisions({ git, base, versioned }))];
      for (const b of extraBases) { try { out.push(...(await sequenceCollisions({ git, base: b, versioned }))); } catch { /* fail-open */ } }
      return out;
    },
    sequenceSnapshot: ({ cwd, base }) => snapshotLane({ git: (a) => run("git")(a, { cwd }), base }),
    sequenceVerify: ({ cwd, base, before, moves, versioned }) => verifyRenumber({ git: (a) => run("git")(a, { cwd }), base, before, moves: moves?.filter((m) => !m.versioned), versioned }),
    /** #4386: the deterministic renumber, sequence-only base-sync resolution, and the host sequence lease at the merge gate. */
    sequenceRenumber: ({ cwd, base, laneRef, regenerate, reserve, openNumbers, versioned }) => renumberLane({ git: (a) => run("git")(a, { cwd }), base, cwd, laneRef, regenerate, reserve, openNumbers, versioned }),
    /** #5235: reserve the numbers / versions the frozen contract's deliverables need before the build (bin/lean/seqreserve.mjs); [] on failure. */
    sequenceReserveBuild: ({ cwd, base, lane, repo, issue, deliverables, versioned }) => reserveForBuild({
      git: (a) => run("git")(a, { cwd }), base, deliverables, versioned,
      reserve: (x) => seqLeaseIo.reserve({ repo, lane, issue, ...x }),
      openNumbers: async ({ dir }) => (await openPrFiles(cwd, lane)).filter((f) => dirname(f) === dir).map((f) => Number(seqNumber(f))).filter(Number.isFinite),
      openVersions: async ({ cls }) => { const [c] = parseVersioned([cls]); return (await openPrFiles(cwd, lane)).map((f) => c.re.exec(dirname(f).slice(c.dir ? c.dir.length + 1 : 0).split("/")[0])?.[1]).filter(Boolean).map(Number); },
    }),
    sequenceResolve: ({ cwd, files, partial }) => resolveSequenceConflicts({ git: (a) => run("git")(a, { cwd }), files, partial }),
    /** #4732: numbers the other open PRs on `lane` already carry in `dir` (gh only, no fetch); [] on any failure. */
    async sequenceOpenNumbers({ cwd, lane, dir }) {
      try {
        const me = String(await run("git")(["rev-parse", "--abbrev-ref", "HEAD"], { cwd })).trim();
        const prs = JSON.parse(await run("gh")(["pr", "list", "--state", "open", "--base", lane, "--limit", "100", "--json", "headRefName,files"], { cwd }));
        return prs.filter((p) => p?.headRefName !== me).flatMap((p) => (p?.files ?? []).map((f) => String(f?.path ?? ""))).filter((f) => dirname(f) === dir).map((f) => Number(seqNumber(f))).filter(Number.isFinite);
      } catch { return []; }
    },
    /** #4588: deterministic base-merge resolution of union / JSON-map / generated files (bin/lean/conflictres.mjs). */
    conflictResolve: ({ cwd, files, cfg }) => resolveBaseConflicts({ git: (a) => run("git")(a, { cwd }), cwd, files, cfg }),
    sequenceLease: seqLeaseIo,
    /** #4591: lane-added migrations the repo's generator did not produce (no journal entry or snapshot); [] on failure. */
    /** #4661: plus journal `when` stamps not above the base max (newest-only migrators skip them). */
    migrationGenerator: async ({ cwd, base }) => { const git = (a) => run("git")(a, { cwd }); return [...await generatorProblems({ git, base }), ...await journalOrderProblems({ git, base })]; },
    /** #4406: the lane's scoped checks after a base merge (bin/lean/checks.mjs; [] on failure), and same-app duplicate exports (bin/lean/postmerge.mjs). */
    postMergeChecks: async ({ cwd, base }) => { try { return scopedChecks({ repo: cwd, base }); } catch { return []; } },
    duplicateExports: ({ cwd, base }) => duplicateExports({ git: (a) => run("git")(a, { cwd }), cwd, base }),
    /** #6239: files the lane adds or modifies at 100644 that need +x (bin/lean/execbit.mjs), and the mechanical fix; [] on failure. */
    execBits: ({ cwd, base }) => execBitFindings({ git: (a) => run("git")(a, { cwd }), base, readFile: async (p) => readFileSync(join(cwd, p), "utf8"), listFiles: async () => String(await run("git")(["ls-files"], { cwd })).split("\n").filter(Boolean) }).catch(() => []),
    execBitsFix: ({ cwd, findings }) => applyExecBits({ git: (a) => run("git")(a, { cwd }), findings, chmod: async (p) => chmodSync(join(cwd, p), 0o755) }),
    /** #4596: keys added to a non-en locale catalog as English copies (bin/lean/i18n.mjs). */
    englishCopies: ({ cwd, base }) => englishCopies({ git: (a) => run("git")(a, { cwd }), base }),
    /**
     * #4271: scripts/acceptance-red-green.sh for the frozen repro_test in cwd; {base, head} words, or null on any failure.
     * `env` (#4325): the lane env (run TMPDIR, toolchain), merged over process.env, so the command sees what the builder saw.
     */
    async redGreen({ cwd, base, command, timeoutSec = 300, env = null }) {
      let outDir = null;
      try { outDir = mkdtempSync(join(tmpdir(), "forge-rg-out-")); } catch { /* no output tails, the words still come back */ }
      const args = [script("acceptance-red-green.sh"), "--repo-path", cwd, "--base-ref", base, "--test-cmd", command, "--timeout", String(timeoutSec), ...(outDir ? ["--output-dir", outDir] : [])];
      // #5732: the last 64 KB of a run's output, for the failure's output tail; undefined when the harness kept none
      const tailOf = (f) => { try { const t = readFileSync(join(outDir, f), "utf8"); return t.length > 65536 ? t.slice(-65536) : t; } catch { return undefined; } };
      try {
        const m = /BASE=(\w+) HEAD=(\w+)(?: PRISTINE=(\w+))?/.exec(String((await pexec("bash", args, { cwd, timeout: (timeoutSec * 2 + 60) * 1000, maxBuffer: 4 * 1024 * 1024, ...(env ? { env: { ...process.env, ...env } } : {}) })).stdout ?? ""));
        if (!m) return null;
        const headOutput = outDir ? tailOf("head.out") : undefined, baseOutput = outDir ? tailOf("base.out") : undefined;
        return { base: m[1], head: m[2], ...(m[3] ? { pristine: m[3] } : {}), ...(headOutput != null ? { headOutput } : {}), ...(baseOutput != null ? { baseOutput } : {}) }; // #5544: pristine only when the base's own test version failed
      } catch { return null; } finally { if (outDir) rmSync(outDir, { recursive: true, force: true }); }
    },
    /** #5825: is the lane folder a worktree of this repo (toplevel + common dir), and moving aside a folder that is not. */
    confine: { verify: ({ wt, cwd }) => verifyLaneWorktree({ git: run("git"), exists: async (p) => existsSync(p), wt, cwd }), quarantine: async ({ wt }) => quarantineDir(wt) },
    /** #4162: processes left running inside a lane worktree (Linux /proc). */
    proc: { inDir: async (dir) => procsInDir(dir), alive: pidAlive, kill: (pid, sig) => { try { process.kill(pid, sig); } catch { /* already gone */ } } },
    fs: {
      read: async (p) => readFileSync(p, "utf8"),
      exists: async (p) => existsSync(p),
      rmdir: async (p) => rmSync(p, { recursive: true, force: true }),
      stat: async (p) => { try { return { mtimeMs: statSync(p).mtimeMs }; } catch { return null; } },
      append: async (p, t) => { mkdirSync(dirname(p), { recursive: true }); appendFileSync(p, t); },
      write: async (p, t) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, t); },
      rename: async (from, to) => renameSync(from, to),
      list: async (d) => { try { return readdirSync(d); } catch { return []; } },
      rm: async (p) => rmSync(p, { force: true }),
    },
  };
}
