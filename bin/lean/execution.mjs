// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Lane execution targets (#4253): forge.yaml `execution: {mode, max_remote, provider}` and the sandbox-provider seam
 * behind `orchestrate`'s `runOne`/`adopt`.
 *
 * A provider is `{name, idFor(issue), start({issue, args, env, secrets}) -> handle, status(handle) -> running|exited|gone,
 * fetchResult(handle) -> result|null, teardown(handle) -> boolean}`. A handle is JSON (persisted in the batch state so a
 * resumed dispatcher re-attaches) with `{provider, id, issue}`; `id` is `idFor(issue)`, known before the sandbox exists.
 * `teardown` returns true only when the sandbox is gone. Providers here: `local` (today's detached child, batch.mjs) and
 * the reference `container` (an ephemeral local container with its own clone of the checkout and a read-only shared
 * cache mount). The lane inside still runs `run-issue`, so results, leases and FORGE annotations flow through GitHub; the
 * dispatcher only reads the result file.
 *
 * `providerLanes` registers each sandbox in the lane ledger (kind `sandbox`) BEFORE `start` and releases it only after
 * `teardown` returned true, on every exit path (result, failure, no result, error, adopt after a restart). A dispatcher
 * killed mid-lane leaves the entry under its dead pid: a `--resume` adopts the sandbox, `forgedock gc --apply` reaps it.
 * Secrets reach a sandbox only by NAME from `execution.secrets` (plus FORGEDOCK_BATCH_ID and GH_REPO, the target repo);
 * values never appear in argv, the handle, the ledger or the batch state.
 *
 * `remote` (#4254, sandbox-remote.mjs) reaches a runner pool or remote session through a transport (`execution.endpoint`,
 * credential `execution.token_env` from the env or the keychain). It is never a default, and a GitHub Actions endpoint
 * needs `allow_actions: true`. A sandbox that fails to start is a typed outcome, not an engine-error: `deferred` `sandbox.capacity`
 * when the provider marks the error retryable (429/503), `deferred` `sandbox.transient` for any other 5xx (#5095), `deferred`
 * `sandbox.auth` for 401/403, else `needs-human` `sandbox.start_failed` (a 4xx config error). #5095: a sandbox that exits without
 * a result while its log tail shows a usage limit ends `deferred` `rate_limited` held under `remoteHoldId` (never the breaker). A provider that
 * sets `handle.minutes` (billable sandbox minutes) has them used as the lane's sandbox minutes (#4255 below).
 *
 * Sandbox cost and budget (#4255): a provider may implement `usage(handle, {startedAt, endedAt}) -> {minutes, cost_usd}`;
 * otherwise a lane's usage is its wall-clock minutes (from the handle's persisted `startedAt`) times
 * `execution.cost_per_minute`. `providerLanes` attaches it to every result as `sandbox: {provider, id, minutes, cost_usd}`.
 * `openExecutionBudget` enforces the hard caps (`budget_minutes`/`budget_usd` per batch, `day_budget_*` per host UTC day,
 * from the host-day store `execution-budget.json` in the sched dir): pure arithmetic, no LLM.
 *
 * #5112: `execution.capacity_fallback_after` (positive integer, `capacityFallbackAfter`) is how many `sandbox.capacity` deferrals of one
 * issue make `fallback_local` run it on the host (orchestrate `CAPACITY_FALLBACK_AFTER` when unset), gated by `hostHeadroom`.
 *
 * Hybrid (#4256): `placeLane` places each lane from facts (lane kind, validation weight, host headroom, verify.mode);
 * orchestrate runs a remote-placed lane locally when `max_remote` or the execution budget is exhausted.
 *
 * Host capabilities (#4542): a lane that needs something only the dispatching host has (the SOPS/age key, scoped ops
 * credentials, read-only prod monitor SSH) is placed local in `remote` and `hybrid` mode unless the provider relays it
 * (`detectNeeds`, `placeLane` `needs`/`relays`). #4778: a remote provider relays the capabilities of forge.yaml
 * `execution.relay_commands` (allowlisted read-only wrappers the host runs for the sandbox, relay.mjs). forge.yaml `execution.host_capabilities` declares which the host has; a
 * remote lane that blocks on one of them ends `env.capability_remote` and is recovered locally (`hostCapabilityBlock`).
 * #4785: needs are read from the body, FORGE:DECISION comments and the frozen contract's validate commands
 * (`placementText`); a remote lane whose frozen validate commands name a declared one ends before building (`contractHostNeeds`).
 * #4776: the body is read without its quoted material (comments, code, quotes, evidence sections) and the frozen
 * `repro_test` command counts like a validate command, so a quoted evidence query no longer pins a lane to the host.
 * #5725: body prose pins only on a command signal (`sops -d`, an age key path, `needs: sops`); a bare mention of sops or
 * credentials.yaml counts only in decisions, contract commands and block summaries (`placementNeeds`).
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { cpus, homedir, loadavg } from "node:os";
import { dirname, join } from "node:path";
import { mergeRemoteLog } from "../engine/runlog.mjs";
import { promisify } from "node:util";
import { isLaneAlive, launchLane, writeAtomic } from "./batch.mjs";
import { schedDir } from "./sched.mjs";
import { dockerLabels, safeSegment } from "./ledger.mjs";
import { OUTCOME_CODES } from "../engine/outcome-codes.mjs";
import { classifySandboxEnd } from "../engine/sandbox-end.mjs";
import { validateLaneTools, validateRepoRecipes } from "../pool/lane-tools.mjs";
import { resolveCredential, memoKeychain, defaultKeychain } from "./credentials.mjs";
import { httpTransport, isActionsEndpoint, remoteProvider } from "./sandbox-remote.mjs";
import { actionsProvider, laneCap } from "./sandbox-actions.mjs";
import { ADMISSION_DEFAULTS } from "./admission.mjs";
import { classifyStep, heavyConfig, memAvailableMb } from "./heavy.mjs";
import { detectPins } from "./toolchain.mjs";
import { parseContractComment, noComments } from "./render.mjs";
import { parseRelayCommands } from "./relay.mjs";
import { classifyTransportLoss, AGENT_UP_WINDOW_MS } from "./liveness.mjs";
import { detectUsageLimit, parseSessionLimitResetEpochMs } from "../runner.mjs";

export const EXECUTION_MODES = Object.freeze(["local", "remote", "hybrid"]);
export const SANDBOX_PROVIDERS = Object.freeze(["local", "container", "remote", "pool", "actions"]);
const NAME_RE = /^[a-z][a-z0-9-]*$/;
const CAPABILITY_RE = /^[a-z][a-z0-9_-]*$/;
const safeRegExp = (src) => { try { return new RegExp(src, "i"); } catch { return null; } };
const ENV_RE = /^[A-Z_][A-Z0-9_]*$/;
const IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._\/:@-]*$/;
const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
const TRANSPORT_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "EPIPE", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);
/** #4672: a failure of the link to the provider (connection refused/reset, `fetch failed`, timeout, 502/503/504), not of the lane. */
export function isTransportError(e) {
  if (!e || e.unreachable) return false;
  if (e.transient === true || [502, 503, 504].includes(e.status)) return true;
  const code = e.code ?? e.cause?.code;
  if (TRANSPORT_CODES.has(code)) return true;
  if (e.name === "AbortError" || e.name === "TimeoutError") return true;
  return /fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|socket hang up|network error|timed? ?out/i.test(String(e.message ?? ""));
}
const CLONE_RE = /\bclone\b[^\n]*\b(time[ds]?\s?out|timeout|fail\w*|refused|reset|unreachable|early eof|could not)|\b(time[ds]?\s?out|timeout|fail\w*)\b[^\n]*\bclone\b/i;
/** #4866: text of a sandbox clone failure (timeout, transport) as seen in an error or a lane result's detail. */
export const isCloneFailure = (text) => CLONE_RE.test(String(text ?? ""));
const CLONE_RETRY_S = 120;
/** Outcome code of a retryable sandbox clone failure; local (not in OUTCOME_CODES), like the preflight codes in lanecheck.mjs. */
export const SANDBOX_CLONE_CODE = "sandbox.clone";
/** #4866: a sandbox clone failure is a retryable `deferred` `sandbox.clone`, never an engine-error (so the breaker never sees it). */
const cloneDeferred = (id, detail) => ({ terminalReason: "deferred", code: SANDBOX_CLONE_CODE, retryInSeconds: CLONE_RETRY_S, detail: `sandbox ${id} could not clone the repo: ${detail}; retry in ${CLONE_RETRY_S}s` });
// #5923: a hung github.com connection (ls-remote/fetch, or a connect timeout inside a clone) is egress, not a plain clone failure.
const EGRESS_RE = /Connection timed out|Failed to connect to|\b(ls-remote|fetch)\b[^\n]*\b(time[ds]?\s?out|timeout|hung|hang)|\b(time[ds]?\s?out|timeout)\b[^\n]*\b(ls-remote|fetch)\b/i;
export const isEgressTimeout = (text) => EGRESS_RE.test(String(text ?? ""));
/** Outcome code of a sandbox whose git egress hung to a timeout; local like sandbox.clone. */
export const SANDBOX_EGRESS_TIMEOUT_CODE = "sandbox.egress_timeout";
const egressDeferred = (id, detail) => ({ terminalReason: "deferred", code: SANDBOX_EGRESS_TIMEOUT_CODE, retryInSeconds: CLONE_RETRY_S, detail: `sandbox ${id} git egress timed out: ${detail}; retry in ${CLONE_RETRY_S}s` });
const errLine = (t) => String(t ?? "").split("\n")[0].slice(0, 300);
const errText = (e) => String(e?.stderr || e?.message || e).split("\n")[0].slice(0, 300);

/**
 * forge.yaml `execution:` section (block style; parseForgeYaml gives strings) → {mode, maxRemote, provider, image,
 * secrets, budget}, plus the remote provider settings `endpoint`, `tokenEnv`, `cacheStore`, `allowActions` (#4254) when set
 * (absent means null/false). Invalid values fall back to the defaults; mode defaults to local (today's behaviour). The
 * provider default is never `remote`. `budget` is the flat-key `execution.budget` (#4255): a missing, non-numeric or
 * negative cap is null (no cap).
 */
export function parseExecution(sec = {}) {
  const s = sec && typeof sec === "object" ? sec : {};
  const str = (v) => (v === undefined || v === null ? "" : String(v).trim());
  const mode = EXECUTION_MODES.includes(str(s.mode)) ? str(s.mode) : "local";
  const n = Number(str(s.max_remote));
  const maxRemote = str(s.max_remote) !== "" && Number.isInteger(n) && n >= 0 ? n : 0;
  const provider = NAME_RE.test(str(s.provider)) ? str(s.provider) : mode === "local" ? "local" : "container";
  const image = IMAGE_RE.test(str(s.image)) ? str(s.image) : null;
  const raw = Array.isArray(s.secrets) ? s.secrets : str(s.secrets) ? str(s.secrets).split(",") : [];
  const secrets = [...new Set(raw.map((x) => String(x).trim()).filter((x) => ENV_RE.test(x)))];
  let endpoint = null;
  try { const u = new URL(str(s.endpoint)); if (u.protocol === "https:" || u.protocol === "http:") endpoint = str(s.endpoint); } catch { endpoint = null; }
  const tokenEnv = ENV_RE.test(str(s.token_env)) ? str(s.token_env) : null;
  const tokenFile = str(s.token_file) || null; // #5131: explicit pool/remote token file
  const cacheStore = str(s.cache_store) || null;
  const allowActions = str(s.allow_actions).toLowerCase() === "true";
  const fallbackLocal = str(s.fallback_local).toLowerCase() === "true";
  const cfa = Number(str(s.capacity_fallback_after));
  const capacityFallbackAfter = Number.isInteger(cfa) && cfa > 0 ? cfa : null; // #5112: unset: orchestrate's CAPACITY_FALLBACK_AFTER
  const heavyRaw = str(s.heavy).toLowerCase();
  const heavy = heavyRaw === "true" ? true : heavyRaw === "false" ? false : null;
  const cap = (v) => { const t = str(v), x = Number(t); return t !== "" && Number.isFinite(x) && x >= 0 ? x : null; };
  const cpm = cap(s.cost_per_minute);
  const budget = { batchMinutes: cap(s.budget_minutes), batchUsd: cap(s.budget_usd), dayMinutes: cap(s.day_budget_minutes), dayUsd: cap(s.day_budget_usd),
    onBudget: str(s.on_budget) === "local" ? "local" : "stop", costPerMinute: cpm ?? 0 };
  const capList = (v) => (Array.isArray(v) ? v : str(v) ? str(v).split(",") : []).map((x) => str(x).toLowerCase()).filter((x) => CAPABILITY_RE.test(x));
  const hostCapabilities = [...new Set(capList(s.host_capabilities))];
  const offloadWrappers = [...new Set(capList(s.offload_wrappers))]; // unclog: host commands that only send work elsewhere (e.g. a remote-run wrapper); a sandbox runs their argument directly
  const patRaw = Array.isArray(s.host_capability_patterns) ? s.host_capability_patterns : str(s.host_capability_patterns) ? str(s.host_capability_patterns).split(",") : [];
  const hostCapabilityPatterns = patRaw.map((x) => { const t = str(x), i = t.indexOf(":"); return { name: t.slice(0, i).trim().toLowerCase(), pattern: t.slice(i + 1).trim() }; })
    .filter((x) => CAPABILITY_RE.test(x.name) && x.pattern && safeRegExp(x.pattern));
  const repoSource = ["dispatcher", "github", "auto"].includes(str(s.repo_source).toLowerCase()) ? str(s.repo_source).toLowerCase() : null; // #5949: where a pool sandbox's repo mirror comes from; unset = auto
  const wsN = Number(str(s.warm_sandboxes));
  const warmSandboxes = str(s.warm_sandboxes) !== "" && Number.isInteger(wsN) && wsN > 0 ? wsN : 0; // #4912: warm sandboxes the pool agent keeps ready; 0 = off
  const ltr = validateRepoRecipes(s.lane_tool_recipes); // #6523: repo-defined recipes
  const lt = validateLaneTools(s.lane_tools); // #5650: invalid entries are dropped here and reported in laneToolsErrors; the remote provider refuses to start with them
  const hfRaw = str(s.host_fallback).toLowerCase(), hostFallback = hfRaw === "true" ? true : hfRaw === "false" ? false : null; // #5652: unset defers to host.role
  const relay = Object.fromEntries(Object.entries(parseRelayCommands(s.relay_commands)).filter(([c]) => CAPABILITY_RE.test(c))); // #4778
  const uw = Number(str(s.unreachable_window_min));
  // #5094: rotator.mjs reads its per-account quota state; #5205: off/none/false disables auto-detection, anything else is unset (auto)
  const rot = str(s.account_rotator).toLowerCase(), accountRotator = rot === "tokenbaton" ? "tokenbaton" : ["off", "none", "false"].includes(rot) ? "off" : null;
  const aw = Number(str(s.adopt_grace_min)), adoptGraceMin = str(s.adopt_grace_min) !== "" && Number.isFinite(aw) && aw >= 0 ? aw : null; // #6536: unset: the engine defaults to 10
  const unreachableWindowMin = str(s.unreachable_window_min) !== "" && Number.isFinite(uw) && uw >= 0 ? uw : null; // unset: providerLanes defaults to 5
  // #5748: the `actions` provider's plan (concurrent-job limit), explicit job_limit, CI reserve and dispatcher identity
  const jl = Number(str(s.job_limit)), cr = Number(str(s.ci_reserve));
  const jobLimit = str(s.job_limit) !== "" && Number.isInteger(jl) && jl > 0 ? jl : null;
  const ciReserve = str(s.ci_reserve) !== "" && Number.isInteger(cr) && cr >= 0 ? cr : null;
  const plan = ["free", "pro", "team", "enterprise"].includes(str(s.plan).toLowerCase()) ? str(s.plan).toLowerCase() : null;
  const publicDefault = str(s.public_default).toLowerCase() === "actions" ? "actions" : null; // #5900: opt-in only
  const dispatcher = /^[A-Za-z0-9][A-Za-z0-9-]*(\[bot\])?$/.test(str(s.dispatcher)) ? str(s.dispatcher) : null;
  return { mode, maxRemote, provider, image, secrets, budget, ...(adoptGraceMin !== null ? { adoptGraceMin } : {}), ...(jobLimit ? { jobLimit } : {}), ...(ciReserve !== null ? { ciReserve } : {}), ...(Object.keys(ltr.recipes).length ? { laneToolRecipes: ltr.recipes } : {}), ...(ltr.errors.length ? { laneToolRecipeErrors: ltr.errors } : {}), ...(plan ? { plan } : {}), ...(publicDefault ? { publicDefault } : {}), ...(dispatcher ? { dispatcher } : {}), ...(hostFallback !== null ? { hostFallback } : {}), ...(hostCapabilities.length ? { hostCapabilities } : {}), ...(offloadWrappers.length ? { offloadWrappers } : {}), ...(hostCapabilityPatterns.length ? { hostCapabilityPatterns } : {}), ...(endpoint ? { endpoint } : {}), ...(tokenEnv ? { tokenEnv } : {}), ...(tokenFile ? { tokenFile } : {}), ...(cacheStore ? { cacheStore } : {}), ...(allowActions ? { allowActions } : {}), ...(fallbackLocal ? { fallbackLocal } : {}), ...(capacityFallbackAfter !== null ? { capacityFallbackAfter } : {}), ...(heavy !== null ? { heavy } : {}), ...(unreachableWindowMin !== null ? { unreachableWindowMin } : {}), ...(Object.keys(relay).length ? { relay } : {}), ...(warmSandboxes ? { warmSandboxes } : {}), ...(repoSource ? { repoSource } : {}), ...(accountRotator ? { accountRotator } : {}), ...(lt.tools.length ? { laneTools: lt.tools } : {}), ...(lt.errors.length ? { laneToolsErrors: lt.errors } : {}) };
}

const round1 = (x) => Math.round(x * 10) / 10;
const round6 = (x) => Math.round(x * 1e6) / 1e6;
const nonNeg = (x) => (Number.isFinite(x) && x >= 0 ? x : null);

/** The host-day budget store: `FORGEDOCK_EXECUTION_BUDGET_FILE`, else `execution-budget.json` in the sched dir. */
export function executionBudgetFile(env = process.env) {
  return env.FORGEDOCK_EXECUTION_BUDGET_FILE || join(schedDir(env), "execution-budget.json");
}

const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const KEEP_DAYS = 7;

/**
 * The execution budget (#4255). `record(key, {minutes, cost_usd})` adds one lane attempt to today's host total; the key
 * (`<batch>#<sandbox id>`) holds one entry per sandbox with its latest cumulative usage (#5987); an identical repeat is a no-op. `admit({minutes, cost_usd, running})` gets the
 * batch's settled + running usage (`running` the running part alone) and refuses once a batch cap, or a day cap with
 * today's host total plus this batch's running usage, is reached. A corrupt or unreadable day file refuses while a day
 * cap is set (a hard cap fails closed) and is ignored otherwise; it is never overwritten.
 */
export function openExecutionBudget({ budget = {}, file = executionBudgetFile(), now = () => Date.now() } = {}) {
  const b = budget ?? {};
  const dayCap = b.dayMinutes != null || b.dayUsd != null;
  const read = () => {
    let raw;
    try { raw = readFileSync(file, "utf8"); } catch (e) { return e?.code === "ENOENT" ? { ok: true, days: {} } : { ok: false }; }
    try {
      const o = JSON.parse(raw);
      if (!o || typeof o !== "object" || (o.days !== undefined && (typeof o.days !== "object" || o.days === null || Array.isArray(o.days)))) return { ok: false };
      return { ok: true, days: o.days ?? {} };
    } catch { return { ok: false }; }
  };
  const totals = (day) => {
    let minutes = 0, cost_usd = 0;
    for (const u of Object.values(day ?? {})) { minutes += nonNeg(u?.minutes) ?? 0; cost_usd += nonNeg(u?.cost_usd) ?? 0; }
    return { minutes: round1(minutes), cost_usd: round6(cost_usd) };
  };
  const dayTotals = () => { const r = read(); return r.ok ? { ok: true, day: utcDay(now()), ...totals(r.days[utcDay(now())]) } : { ok: false, day: utcDay(now()), minutes: null, cost_usd: null }; };
  return {
    file, budget: b,
    record: (key, u) => {
      const r = read();
      if (!r.ok) return false;
      const d = utcDay(now()), today = { ...(r.days[d] ?? {}) };
      const min = nonNeg(u?.minutes) ?? 0, usd = nonNeg(u?.cost_usd) ?? 0;
      // #5991: one row per key; a replay of the same sandbox keeps the larger usage instead of adding a row
      if (today[key] && !(min > (nonNeg(today[key].minutes) ?? 0) || usd > (nonNeg(today[key].cost_usd) ?? 0))) return false;
      today[key] = { minutes: Math.max(min, nonNeg(today[key]?.minutes) ?? 0), cost_usd: Math.max(usd, nonNeg(today[key]?.cost_usd) ?? 0), at: now() };
      const days = { [d]: today };
      for (const [k, v] of Object.entries(r.days)) if (k !== d && Date.parse(k) > now() - KEEP_DAYS * 86400000) days[k] = v;
      writeAtomic(file, JSON.stringify({ v: 1, days }, null, 2) + "\n");
      return true;
    },
    dayTotals,
    admit: (u = {}) => {
      const m = nonNeg(u.minutes) ?? 0, c = nonNeg(u.cost_usd) ?? 0;
      if (b.batchMinutes != null && m >= b.batchMinutes) return { ok: false, reason: `batch sandbox minutes ${round1(m)} >= budget_minutes ${b.batchMinutes}` };
      if (b.batchUsd != null && c >= b.batchUsd) return { ok: false, reason: `batch sandbox cost $${c.toFixed(2)} >= budget_usd ${b.batchUsd}` };
      if (!dayCap) return { ok: true };
      const t = dayTotals();
      if (!t.ok) return { ok: false, reason: `host-day budget file ${file} is unreadable; fix or remove it` };
      const dm = t.minutes + (nonNeg(u.running?.minutes) ?? 0), dc = t.cost_usd + (nonNeg(u.running?.cost_usd) ?? 0);
      if (b.dayMinutes != null && dm >= b.dayMinutes) return { ok: false, reason: `host sandbox minutes today ${round1(dm)} >= day_budget_minutes ${b.dayMinutes}` };
      if (b.dayUsd != null && dc >= b.dayUsd) return { ok: false, reason: `host sandbox cost today $${dc.toFixed(2)} >= day_budget_usd ${b.dayUsd}` };
      return { ok: true };
    },
  };
}

/**
 * #5748/#5900: opt-in public-repo placement. Only when forge.yaml sets `execution.public_default: actions` and no
 * `execution.mode` (`exec.modeExplicit` unset) does a public repo place lanes on GitHub-hosted runners (`provider: actions`,
 * free minutes), capped at the plan's job limit minus a CI reserve. Without the opt-in nothing changes (lanes stay local, as
 * before 1.62.0): the actions provider needs owner setup (workflow file, `forgedock-lane` environment and secret, branch
 * protection) that an upgrade cannot do. A private repo, an unknown visibility (`isPublic` not true: fails closed) and any
 * explicit mode, `local` included, keep `exec` as is.
 */
export function resolveDefaultExecution(exec, { isPublic = false } = {}) {
  if (exec?.publicDefault !== "actions" || exec?.modeExplicit || isPublic !== true) return exec;
  const base = exec ?? parseExecution({});
  const cap = laneCap({ jobLimit: base.jobLimit ?? null, plan: base.plan ?? null, ciReserve: base.ciReserve });
  return { ...base, mode: "remote", provider: "actions", maxRemote: cap, defaultedActions: true };
}

/** #5748: whether `repo` is public, from `gh api repos/<repo>`; any failure is false (private: today's default). */
export async function repoIsPublic({ repo, gh }) {
  if (!repo || typeof gh !== "function") return false;
  try { return JSON.parse(await gh(["api", `repos/${repo}`]))?.private === false; } catch { return false; }
}

/** Where a `mode: remote` lane runs: always remote (#5933: `max_remote 0` pauses starts, it never falls back to the host). Hybrid is placed per lane by `placeLane` (#4256). */
export function placement(exec) {
  return exec?.mode === "remote" ? "remote" : "local";
}

/** An explicit need written in prose (#5725): `needs: sops`, `needs sops`, `host capability: sops`. */
const DECLARE = String.raw`\b(?:needs?|host[ _-]capabilit(?:y|ies))\s*:?\s+`;

/**
 * Host-only capabilities and the issue-text signals that mean a lane needs them (#4542). #5725: `command` is a signal that
 * the lane itself uses the capability and counts everywhere, issue prose included; `mention` (only sops and ops_credentials)
 * merely names it and counts only outside body prose (FORGE:DECISION comments, frozen contract commands, block summaries).
 */
const CAPABILITY_SIGNALS = Object.freeze({
  sops: {
    command: new RegExp(String.raw`\bsops\s+(?:-d|--decrypt|-e|--encrypt|edit|exec-env|exec-file|updatekeys|-i|--in-place|rotate)\b|\.age\/[\w.-]+\.key\b|\.secrets\/[^\s\x60'")]*\.enc\.ya?ml|${DECLARE}sops\b`, "i"),
    mention: /\.secrets\/[^\s`'")]*\.enc\.ya?ml|\bsops\b|\bage key\b|\.age\//i,
  },
  prod_monitor: { command: /\bssh\s+[\w.-]*-monitor\b|\b(?:ovh|netcup)-monitor\b|\bobs-psql\b|\bprod(?:uction)?[ _-]monitor|\bread[- ]only (?:prod(?:uction)? )?(?:prod(?:uction)? )?telemetry\b/i },
  ops_credentials: {
    command: /\b(?:cat|less|head|yq|jq|source|grep|sed)\s+\S*credentials\.yaml\b|\bops[ _-]credentials\b/i,
    mention: /\bcredentials\.yaml\b|\bops[ _-]credentials\b/i,
  },
});

/**
 * Host-only capabilities named by `text` (issue body, contract or a builder summary), zero LLM, sorted by name: the
 * built-in signals above, a declared name written out (`prod_monitor`, `prod monitor`) and `exec.hostCapabilityPatterns`.
 * #5725: `prose: true` (issue body prose) counts only command signals, and a declared name only in declaration form
 * (`needs: <name>`, `host capability: <name>`), so prose that merely names SOPS no longer pins a lane to the host.
 */
export function detectNeeds(text, exec = null, { prose = false } = {}) {
  const t = String(text ?? "");
  const found = new Set();
  for (const [name, { command, mention }] of Object.entries(CAPABILITY_SIGNALS)) if (command.test(t) || (!prose && mention?.test(t))) found.add(name);
  for (const name of exec?.hostCapabilities ?? []) if (new RegExp(`${prose ? DECLARE : "\\b"}${name.replace(/[_-]/g, "[ _-]")}\\b`, "i").test(t)) found.add(name);
  for (const { name, pattern } of exec?.hostCapabilityPatterns ?? []) { const re = safeRegExp(pattern); if (re?.test(t)) found.add(name); }
  return [...found].sort();
}

/**
 * #5652: may a remote lane that lacks a tool or host capability be re-placed on the dispatching host? An explicit
 * `execution.host_fallback` wins; else off when forge.yaml `host.role` is `orchestrator`; else off in `mode: remote` (#5746);
 * else on (hybrid and local unchanged).
 */
export function hostFallbackAllowed({ hostFallback = null, hostRole = null, mode = null } = {}) {
  if (typeof hostFallback === "boolean") return hostFallback;
  if (String(hostRole ?? "").trim().toLowerCase() === "orchestrator") return false;
  // #5746: in remote mode the host is not a fallback unless the repo opts in with host_fallback: true
  return mode !== "remote";
}

/** Declared host capabilities a remote lane's block summary names (#4542); empty when it names none the host has. */
export function hostCapabilityBlock(summary, caps = null) {
  // #5080: with no declared capabilities, the read-only prod monitor (the dispatching host's, never a secret) still counts
  const have = new Set(caps?.hostCapabilities?.length ? caps.hostCapabilities : ["prod_monitor"]);
  const named = detectNeeds(summary, caps);
  return named.length && named.every((n) => have.has(n)) ? named : [];
}

const EVIDENCE_HEADING = /^(#{1,6})\s*(?:evidence|logs?|data|observations?|measurements?|quer(?:y|ies)|samples?|findings?)\b/i;

/**
 * An issue body without its quoted material (#4776), pure: HTML comments (FORGE:STATE too), fenced code blocks, evidence-like
 * sections (heading to the next heading of the same or higher level), blockquote lines and inline code spans. What is left is
 * prose the author wrote as an instruction, not evidence they pasted.
 */
function proseOf(body) {
  const kept = [];
  let fence = null, skip = 0;
  for (const line of noComments(body).split("\n")) {
    const f = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) { if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null; continue; }
    if (f) { fence = f[1]; continue; }
    const h = /^(#{1,6})\s/.exec(line);
    if (h && skip && h[1].length <= skip) skip = 0;
    if (!skip) { const e = EVIDENCE_HEADING.exec(line); if (e) skip = e[1].length; }
    if (skip || /^\s*>/.test(line)) continue;
    kept.push(line.replace(/`[^`\n]*`/g, ""));
  }
  return kept.join("\n");
}

/** The validate and repro_test commands of a frozen contract (#4776). */
function contractCommands(contract) {
  const cmds = (Array.isArray(contract?.validate) ? contract.validate : []).map((x) => String(x?.command ?? "")).filter(Boolean);
  const r = contract?.repro_test;
  if (r && typeof r === "object" && typeof r.command === "string" && r.command) cmds.push(r.command);
  return cmds;
}

/**
 * The text host-capability placement reads (#4785, #4776), pure: the issue body without quoted material (`proseOf`), every
 * `<!-- FORGE:DECISION` comment (prose or JSON, unstripped) and the validate and repro_test commands of the last parseable
 * `<!-- FORGE:CONTRACT -->` comment. `comments` are gh comment objects (`{body}`) or strings; anything else is ignored.
 */
export function placementText({ body = "", comments = [] } = {}) {
  return [proseOf(body), ...commentSources(comments)].join("\n");
}

/** Every `<!-- FORGE:DECISION` comment body and the last frozen contract's validate and repro_test commands (#4785, #4776). */
function commentSources(comments) {
  const bodies = (Array.isArray(comments) ? comments : []).map((c) => String((typeof c === "string" ? c : c?.body) ?? "").trimStart());
  let validate = [];
  for (const b of bodies) {
    if (!b.startsWith("<!-- FORGE:CONTRACT -->")) continue;
    const c = parseContractComment(b)?.contract;
    if (c && typeof c === "object") validate = contractCommands(c);
  }
  return [...bodies.filter((b) => b.startsWith("<!-- FORGE:DECISION")), ...validate];
}

/** #6333: lane kinds whose work reads production: labels that mark an investigation, an incident or a host task. */
const PROD_READ_LABELS = new Set(["investigate", "investigation", "incident", "host-task"]);
/** #6333: prose that asks for production evidence (a prod read verb on prod data, a "needs prod telemetry" ask, an eMemo source). */
const PROD_READ_PROSE = [
  /\b(?:query|read|measure|inspect|pull|compare)\b[^.\n]{0,40}\b(?:prod(?:uction)?|live)\s+(?:data(?:base)?|telemetry|metrics|logs|db|traffic)\b/i,
  /\bneeds?\s+(?:read[- ]only\s+)?prod(?:uction)?\s+(?:telemetry|data|evidence|access)\b/i,
  /\bememo\s+source\b|\bsource:\s*ememo\b/i,
];

/** Whether an issue's labels or body prose mean its lane reads production data (#6333), pure, zero LLM. */
export function proseNeedsProdRead(prose = "", labels = []) {
  const names = (Array.isArray(labels) ? labels : []).map((l) => String(typeof l === "string" ? l : l?.name ?? "").trim().toLowerCase());
  return names.some((l) => PROD_READ_LABELS.has(l)) || PROD_READ_PROSE.some((re) => re.test(String(prose ?? "")));
}

/**
 * Host-only capabilities an issue needs for placement (#5725), pure, sorted: body prose (`proseOf`) counts only command
 * signals (`detectNeeds` `prose: true`), while FORGE:DECISION comments and the frozen contract's commands also count mentions.
 */
export function placementNeeds({ body = "", comments = [], labels = [] } = {}, exec = null) {
  const found = new Set(detectNeeds(proseOf(body), exec, { prose: true }));
  if (proseNeedsProdRead(proseOf(body), labels)) found.add("prod_monitor"); // #6333
  for (const n of detectNeeds(commentSources(comments).join("\n"), exec)) found.add(n);
  return [...found].sort();
}

/** Declared host capabilities a contract's validate and repro_test commands name (#4785, #4776): `{caps, ids}`, both empty when none. */
export function contractHostNeeds(contract, caps = null) {
  const have = new Set(caps?.hostCapabilities ?? []);
  const ids = [], found = new Set();
  const rows = (Array.isArray(contract?.validate) ? contract.validate : []).map((v) => [String(v?.id ?? ""), v?.command]);
  if (typeof contract?.repro_test?.command === "string") rows.push(["repro_test", contract.repro_test.command]);
  for (const [id, command] of rows) {
    const named = detectNeeds(command, caps).filter((n) => have.has(n));
    if (named.length) { ids.push(id); for (const n of named) found.add(n); }
  }
  return { caps: [...found].sort(), ids };
}

const DOCS_LABELS = new Set(["docs", "documentation", "type:docs"]);

/**
 * Hybrid placement (#4256), pure: facts in, `{where: "local"|"remote", reason}` out. `exec` is parseExecution output,
 * `verifyMode` forge.yaml `verify.mode`, `labels` the issue's label names (the lane kind), `weight` from
 * `validationWeight`, `headroom` from `hostHeadroom`. In order: a non-hybrid mode keeps `placement()` (remote mode stays remote at `max_remote` 0: orchestrate holds it pending); `max_remote` 0 is
 * local; `verify.mode: ci` is local (heavy validation already runs, and is billed, on CI); a docs-only lane is local; a
 * heavy-validation lane is remote; a host without headroom sends the lane remote; anything else stays on the host.
 * A `needs` entry (host-only capability, #4542) the provider does not `relays` is local first, in `remote` mode too.
 * Capacity (`max_remote` reached, the execution budget) is applied at admission by orchestrate, which falls back to local.
 */
export function placeLane({ exec = null, verifyMode = "local", labels = [], weight = null, headroom = null, needs = [], relays = [] } = {}) {
  const mode = exec?.mode;
  if (mode === "remote" || mode === "hybrid") {
    const missing = (Array.isArray(needs) ? needs : []).map(String).filter((n) => n && !(Array.isArray(relays) ? relays : []).includes(n));
    if (missing.length) return { where: "local", reason: `host capability: ${missing.join(", ")}` };
  }
  if (mode !== "hybrid") {
    const where = placement(exec);
    return { where, reason: `mode ${EXECUTION_MODES.includes(mode) ? mode : "local"}` };
  }
  if (!(Number.isInteger(exec.maxRemote) && exec.maxRemote >= 1)) return { where: "local", reason: "max_remote 0" };
  if (verifyMode === "ci") return { where: "local", reason: "verify.mode ci: validation runs on CI, not billed twice" };
  const names = (Array.isArray(labels) ? labels : []).map((l) => String(l ?? "").trim().toLowerCase());
  if (names.some((l) => DOCS_LABELS.has(l))) return { where: "local", reason: "docs-only lane" };
  if (exec.heavy === true) return { where: "remote", reason: "execution.heavy: true" };
  if (exec.heavy !== false && weight?.heavy === true) {
    const sig = (Array.isArray(weight.signals) ? weight.signals : []).map(String).filter(Boolean);
    return { where: "remote", reason: `heavy validation${sig.length ? `: ${sig.join(", ")}` : ""}` };
  }
  if (headroom && headroom.ok === false) return { where: "remote", reason: `host without headroom${headroom.detail ? `: ${headroom.detail}` : ""}` };
  return { where: "local", reason: "light lane, host has headroom" };
}

/** Repo files that mean a heavy validation toolchain (type checks, linters, test suites, compiles). */
const HEAVY_MARKERS = Object.freeze([
  ["tsconfig.json", "tsc"], ["Cargo.toml", "cargo"], ["go.mod", "go"], ["pyproject.toml", "python"], ["setup.cfg", "python"], ["pytest.ini", "pytest"],
  ["pom.xml", "maven"], ["build.gradle", "gradle"], ["build.gradle.kts", "gradle"],
  ["eslint.config.js", "eslint"], ["eslint.config.mjs", "eslint"], ["eslint.config.cjs", "eslint"], [".eslintrc", "eslint"], [".eslintrc.js", "eslint"], [".eslintrc.cjs", "eslint"], [".eslintrc.json", "eslint"], [".eslintrc.yml", "eslint"],
]);
const SKIP_DIRS = new Set(["node_modules", "vendor", "dist", "build", "target", "venv", "__pycache__"]);
const MAX_SCAN_DIRS = 200;
const defaultList = async (d) => (await readdir(d, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
const HEAVY_SCRIPTS = Object.freeze(["test", "lint", "typecheck", "type-check", "build"]);

/**
 * The repo's expected validation weight (#4256): heavy when a declared check command (forge.yaml `learned.test_commands`)
 * classifies heavy (heavy.mjs `classifyStep`), or a heavy toolchain marker or package.json test/lint/typecheck/build script
 * exists. The toolchain pin (toolchain.mjs `detectPins`) names the package manager among the signals. Zero LLM.
 */
export async function validationWeight({ cwd = process.cwd(), precheckCommands = [], read = (p) => readFile(p, "utf8"), list = defaultList } = {}) {
  const signals = [];
  const add = (s) => { if (!signals.includes(s)) signals.push(s); };
  for (const cmd of Array.isArray(precheckCommands) ? precheckCommands : []) {
    const [name, ...args] = String(cmd ?? "").trim().split(/\s+/).filter(Boolean);
    if (name && classifyStep(name, args) === "heavy") add(name.split("/").pop());
  }
  const exists = async (f) => { try { await read(join(cwd, f)); return true; } catch { return false; } };
  const scan = async (dir) => {
    for (const [f, sig] of HEAVY_MARKERS) if (await exists(join(dir, f))) add(sig);
    let pkg = null;
    try { pkg = JSON.parse(String(await read(join(cwd, dir, "package.json")))); } catch { pkg = null; }
    const scripts = pkg?.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
    for (const k of HEAVY_SCRIPTS) if (typeof scripts[k] === "string" && scripts[k].trim()) add(`${k} script`);
  };
  await scan("");
  // Monorepo (#4523): markers one and two levels down (`web/tsconfig.json`, `services/x/pyproject.toml`), bounded.
  const subdirs = async (dir) => { try { return (await list(join(cwd, dir))).filter((d) => !SKIP_DIRS.has(d) && !d.startsWith(".")).sort(); } catch { return []; } };
  let scanned = 0;
  outer: for (const d1 of await subdirs("")) {
    for (const dir of [d1, ...(await subdirs(d1)).map((d2) => join(d1, d2))]) {
      if (scanned++ >= MAX_SCAN_DIRS) break outer;
      await scan(dir);
    }
  }
  if (signals.length) {
    let pins = null;
    try { pins = await detectPins(cwd, { read: (p) => read(p) }); } catch { pins = null; }
    if (pins?.pm?.name) add(pins.pm.name);
  }
  return { heavy: signals.length > 0, signals };
}

/**
 * Host headroom snapshot for placement (#4256), synchronous: not ok when available memory is below the admission floor
 * (`min_free_mem_mb`) plus one heavy step (`step_mem_mb`), or the 1-min load per core exceeds `max_load_per_core` when
 * that is configured. Probes are injected; an unreadable probe does not count against the host.
 */
export function hostHeadroom({ cfg = {}, heavyCfg = {}, host = { memAvailableMb, loadAvg1: () => loadavg()[0], cores: () => cpus().length || 1 } } = {}) {
  const c = { ...ADMISSION_DEFAULTS, ...Object.fromEntries(Object.entries(cfg ?? {}).filter(([, v]) => v !== undefined && v !== null)) };
  const h = heavyConfig(heavyCfg ?? {});
  const probe = (fn) => { try { const v = fn?.(); return Number.isFinite(v) ? v : null; } catch { return null; } };
  if (c.enabled === false) return { ok: true, detail: "" };
  const reasons = [];
  const need = c.min_free_mem_mb + h.step_mem_mb, mem = probe(host?.memAvailableMb);
  const ramping = mem === null ? 0 : Math.max(0, probe(() => host?.rampingMb?.(c.ramp_s)) ?? 0); // #5845: lanes admitted within the ramp window have not grown yet
  if (mem !== null && mem - ramping < need) reasons.push(ramping > 0 ? `mem ${mem} MB − ramping ${ramping} MB < ${need} MB` : `mem ${mem} MB < ${need} MB`);
  const maxLoad = typeof c.max_load_per_core === "number" && Number.isFinite(c.max_load_per_core) ? c.max_load_per_core : null;
  if (maxLoad !== null) {
    const load = probe(host?.loadAvg1), cores = probe(host?.cores);
    if (load !== null && cores && load / cores > maxLoad) reasons.push(`load ${(load / cores).toFixed(1)}/core > ${maxLoad}`);
  }
  return { ok: reasons.length === 0, detail: reasons.join(", ") };
}

/** The env a sandbox gets: FORGEDOCK_BATCH_ID, GH_REPO and the allowlisted secret names present in `env`. Nothing else. */
export function scopedEnv({ env = {}, secrets = [], batchId, repo }) {
  const out = {};
  if (batchId) out.FORGEDOCK_BATCH_ID = String(batchId);
  if (repo) out.GH_REPO = String(repo);
  for (const k of secrets) if (ENV_RE.test(k) && env[k] !== undefined && env[k] !== "") out[k] = String(env[k]);
  return out;
}

/** Today's detached child as a provider: the handle carries the pid; nothing to tear down (the lane is its own process). */
export function localProvider({ batch, script, cwd, bin, spawnFn, alive = isLaneAlive }) {
  return {
    name: "local",
    idFor: (issue) => `local-${safeSegment(batch.id)}-${issue}`,
    async start({ issue, args = [], env = process.env }) {
      const { pid } = launchLane({ batch, issue, args, script, cwd, env, ...(bin ? { bin } : {}), ...(spawnFn ? { spawnFn } : {}) });
      return { provider: "local", id: `local-${safeSegment(batch.id)}-${issue}`, issue, pid };
    },
    async status(h) { return alive(h?.pid, batch.resultFile(h?.issue)) ? "running" : "exited"; },
    async fetchResult(h) { return readJson(batch.resultFile(h?.issue)); },
    async teardown() { return true; },
  };
}

const pexec = promisify(execFile);
/** `docker <args>` with exactly `env` added to a minimal base (PATH, HOME, DOCKER_*), so `-e NAME` reads only those. */
export const runDocker = async (args, { env = {} } = {}) => {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => k === "PATH" || k === "HOME" || k.startsWith("DOCKER_")));
  return (await pexec("docker", args, { env: { ...base, ...env }, maxBuffer: 16 * 1024 * 1024, timeout: 120000 })).stdout;
};

/**
 * Reference sandbox: `docker run -d --rm --pull never` of `image`, labelled like every ForgeDock container (#4181) plus
 * `forgedock.sandbox=1` (`labels` entries override the lane's own of the same key). The image must provide git and
 * `forgedock`. Mounts: the checkout's git dir read-only at /src (cloned into the container's own /work), the
 * shared cache dir read-only at /cache (when it exists), and the batch `lanes/` dir at /result (result + log).
 * `command(issue, args, resultPath, logPath)` overrides the in-container argv (tests run a stub lane).
 */
export function containerProvider({ batch, repo, image, gitDir, cacheDir = `${homedir()}/.forge/verify-cache`, docker = runDocker, labels = [],
  mounts = [], command = null, user = typeof process.getuid === "function" ? `${process.getuid()}:${process.getgid()}` : null, now = () => Date.now(), ttlMs = 6 * 3600 * 1000 }) {
  const idFor = (issue) => `fdsbx-${safeSegment(batch.id)}-${issue}`;
  const defaultCommand = (issue, args, rf, log) => ["sh", "-c",
    'exec >>"$LANE_LOG" 2>&1; git -c safe.directory="*" clone -q /src /work && cd /work && exec forgedock "$@"', "sandbox", "run-issue", String(issue), ...args, "--result-file", rf];
  return {
    name: "container",
    idFor,
    async start({ issue, args = [], env = {}, secrets = [] }) {
      if (!image) throw new Error("execution.image is required for the container provider");
      if (!gitDir) throw new Error("container provider needs the checkout's git dir");
      const rf = batch.resultFile(issue);
      rmSync(rf, { force: true });
      const lanesDir = dirname(rf);
      mkdirSync(lanesDir, { recursive: true }); // docker would create a missing bind source as root
      const scoped = { ...scopedEnv({ env, secrets, batchId: batch.id, repo }), HOME: "/tmp", LANE_LOG: `/result/${issue}.log` };
      const id = idFor(issue);
      const own = dockerLabels({ batch: batch.id, lane: `sandbox-${issue}`, issue, expires: now() + ttlMs });
      const argv = ["run", "-d", "--rm", "--pull", "never", "--name", id,
        ...[...own.filter((o) => !labels.some((l) => String(l).split("=")[0] === o.split("=")[0])), ...labels, "forgedock.sandbox=1"].flatMap((l) => ["--label", l]),
        ...(user ? ["--user", user] : []),
        "-v", `${gitDir}:/src:ro`, ...(cacheDir && existsSync(cacheDir) ? ["-v", `${cacheDir}:/cache:ro`] : []), "-v", `${lanesDir}:/result`,
        ...mounts.flatMap((m) => ["-v", m]),
        ...Object.keys(scoped).flatMap((k) => ["-e", k]), // names only: docker reads each value from its own env
        image, ...(command ?? defaultCommand)(issue, args, `/result/${issue}.json`, `/result/${issue}.log`)];
      await docker(argv, { env: scoped });
      return { provider: "container", id, issue };
    },
    async status(h) {
      let s;
      try { s = String(await docker(["inspect", "-f", "{{.State.Status}}", h.id])).trim(); } catch { return "gone"; }
      return ["running", "created", "restarting", "paused"].includes(s) ? "running" : "exited";
    },
    async fetchResult(h) {
      const r = readJson(batch.resultFile(h?.issue));
      if (!r || typeof r !== "object" || !r.runLog) return r;
      const { runLog, ...rest } = r; // #5697: merge the lane's exported run log into the host run log
      mergeRemoteLog(process.env.FORGE_RUNS_DIR || join(homedir(), ".forge", "runs"), h.issue, runLog, { repo });
      return rest;
    },
    async teardown(h) {
      try { await docker(["rm", "-f", h.id]); return true; } catch (e) {
        if (/no such container/i.test(errText(e))) return true;
        // `--rm` may be removing it already ("removal ... already in progress"): torn down once inspect finds nothing.
        try { await docker(["inspect", "-f", "{{.Id}}", h.id]); return false; } catch { return true; }
      }
    },
  };
}

const typedError = (code, message) => Object.assign(new Error(message), { code });

/** #5131: an endpoint as `scheme://host:port` (default ports filled, no path or trailing slash); null when unparsable. */
const endpointKey = (u) => { try { const x = new URL(String(u)); return `${x.protocol}//${x.hostname}:${x.port || (x.protocol === "https:" ? "443" : "80")}`; } catch { return null; } };

/** #5131: the trimmed contents of a token file (`~/` is the home dir); null when unset, unreadable or empty. */
const readTokenFile = (file) => {
  if (!file) return null;
  try { return readFileSync(String(file).startsWith("~/") ? join(homedir(), String(file).slice(2)) : String(file), "utf8").trim() || null; } catch { return null; }
};

/**
 * #5131: the one pool/remote credential resolver, shared by both providers, `remoteTransportFor` and `preflight.pool_auth`:
 * `token_env` from the env, then the keychain; then `execution.token_file`; then the local router's `forgedock_token_file`
 * (`router`, poolRouterConfig output): always for `pool`, for `remote` only when its endpoint is unset or the router's.
 * Returns `{token, source}`; `source` names where it came from (env name, `token_file`, `forgedock_token_file`), never the value.
 */
export function poolCredential(exec = {}, { env = process.env, router = null, keychain } = {}) {
  if (exec?.tokenEnv) {
    const v = resolveCredential(exec.tokenEnv, { env, ...(keychain ? { keychain } : {}) });
    if (v) return { token: v, source: exec.tokenEnv };
  }
  const f = readTokenFile(exec?.tokenFile);
  if (f) return { token: f, source: "token_file" };
  const routerOk = Boolean(router?.token) && ((exec?.provider ?? "pool") === "pool" || !exec?.endpoint || endpointKey(exec.endpoint) === endpointKey(router.endpoint));
  return routerOk ? { token: router.token, source: "forgedock_token_file" } : { token: null, source: null };
}

/**
 * The remote transport for forge.yaml `execution` settings: `opts.transport` when injected, else `httpTransport` on
 * `exec.endpoint` with the credential `exec.tokenEnv` from `credentials`, or by default poolCredential (#5131: env,
 * keychain, `token_file`, the matching local router's token; #5159: the keychain lookup is memoised per transport, `keychain`
 * is its seam). `fetchFn` is a test seam. Throws `execution.provider.misconfigured`
 * without an endpoint, `execution.provider.actions_refused` for a GitHub Actions endpoint without `allow_actions`.
 */
export function remoteTransportFor(exec = {}, { transport = null, env = process.env, credentials = null, router, fetchFn, keychain } = {}) {
  if (transport) return transport;
  if (!exec?.endpoint) throw typedError("execution.provider.misconfigured", "execution.provider remote needs execution.endpoint");
  if (isActionsEndpoint(exec.endpoint) && exec.allowActions !== true) {
    throw typedError("execution.provider.actions_refused", "execution.endpoint is a GitHub Actions API; set execution.allow_actions: true to spend Actions minutes");
  }
  // #5144: a getter, so the bearer is resolved on every request (a token fixed or rotated mid-batch is picked up), not once here.
  const rt = credentials ? null : (router !== undefined ? router : poolRouterConfig({ env }));
  // #5159: the env and token files are re-read per request; the sync keychain lookup is memoised (misses too) for its TTL.
  const kc = credentials ? null : memoKeychain({ keychain: keychain ?? defaultKeychain });
  const token = credentials ? () => (exec.tokenEnv ? credentials(exec.tokenEnv) : null)
    : () => poolCredential({ provider: "remote", ...exec }, { env, router: rt, keychain: kc }).token;
  return httpTransport({ endpoint: exec.endpoint, token, ...(fetchFn ? { fetchFn } : {}) });
}

/**
 * The local pool router's endpoint and token (#4546): `COMPUTESHARE_CONFIG` or `~/.config/computeshare/router.json`
 * (`listen.host`/`listen.port`), token from `forgedock_token_file` or the sibling `forgedock.token`. Null when unreadable.
 */
export function poolRouterConfig({ env = process.env, path = env.COMPUTESHARE_CONFIG || join(homedir(), ".config/computeshare/router.json") } = {}) {
  const c = readJson(path);
  if (!c?.listen?.host || !c.listen.port) return null;
  let token = null;
  try { token = readFileSync(c.forgedock_token_file ?? join(dirname(path), "forgedock.token"), "utf8").trim() || null; } catch { token = null; }
  return { endpoint: `http://${c.listen.host}:${c.listen.port}`, token };
}

/** A provider by name; throws a typed error for an unknown one. `remote` reads `opts.exec` (parseExecution output). */
export function providerByName(name, opts) {
  if (name === "local") return localProvider(opts);
  if (name === "container") return containerProvider(opts);
  if (name === "actions") return actionsProvider({ batch: opts.batch, repo: opts.repo, settings: opts.exec ?? {}, env: opts?.env ?? process.env, ...(opts?.transport ? { transport: opts.transport } : {}), ...(opts?.actionsApi ? { api: opts.actionsApi } : {}), ...(opts?.now ? { now: opts.now } : {}) });
  if (name === "remote" || name === "pool") {
    const env = opts?.env ?? process.env;
    const exec = opts?.exec ?? {};
    const pool = name === "pool";
    // #4546: `pool` is `remote` with the endpoint and token defaulted to the local router, and the repo's forge.yaml sent along.
    // #5131: `remote` reads the router config too, for the token fallback when its endpoint is the local router's.
    const router = opts?.transport || (pool && exec.endpoint) ? null : poolRouterConfig({ env, ...(opts?.poolConfigPath ? { path: opts.poolConfigPath } : {}) });
    if (pool && !opts?.transport && !exec.endpoint && !router) throw typedError("execution.provider.misconfigured", "execution.provider pool needs a local router config (forgedock pool router) or execution.endpoint");
    let forgeYaml = null;
    if (pool) { try { forgeYaml = opts?.cwd ? readFileSync(join(opts.cwd, "forge.yaml"), "utf8") : null; } catch { forgeYaml = null; } }
    const endpoint = exec.endpoint ?? (pool ? router?.endpoint : undefined);
    // #5144: the router's token file is re-read per call (a rotated or newly written token), its endpoint stays as at construction.
    const routerEligible = !(opts?.transport || (pool && exec.endpoint));
    const routerNow = () => {
      if (!routerEligible) return null;
      const c = poolRouterConfig({ env, ...(opts?.poolConfigPath ? { path: opts.poolConfigPath } : {}) });
      return c ? { endpoint: router?.endpoint ?? c.endpoint, token: c.token } : router;
    };
    // #5159: one memoised keychain per provider, so a `token_env` absent from the env does not spawn the keychain per request.
    const keychain = memoKeychain({ keychain: opts?.keychain ?? defaultKeychain });
    const resolve = () => poolCredential({ ...exec, provider: name, ...(endpoint ? { endpoint } : {}) }, { env, router: routerNow(), keychain });
    // A token read from a file is resolved under a fixed name so remoteProvider redacts it like any `token_env` credential.
    // #5144: set even when no token exists yet, so one that appears later is still resolved per call (and redacted).
    const fixed = pool ? "FORGEDOCK_POOL_TOKEN" : "FORGEDOCK_REMOTE_TOKEN";
    const tokenEnv = exec.tokenEnv ?? fixed;
    // #4685/#5131: an empty env/keychain lookup of `token_env` falls back to `token_file`, then the (matching) router's token file.
    const credentials = (n) => (n === tokenEnv ? resolve().token : resolveCredential(n, { env, keychain })); // per call, keychain memoised (#5159)
    const settings = { ...exec, ...(endpoint ? { endpoint } : {}), ...(tokenEnv ? { tokenEnv } : {}), ...(forgeYaml ? { forgeYaml } : {}),
      ...(typeof opts?.prefetch === "function" ? { prefetch: opts.prefetch } : {}), ...(pool && opts?.cwd ? { repoDir: opts.cwd } : {}) }; // #4778; #5949: the dispatcher's clone seeds the pool mirror: dispatch-time relay pre-fetch
    return remoteProvider({ batch: opts.batch, repo: opts.repo, settings, ...(pool ? { name: "pool" } : {}), env, credentials,
      transport: remoteTransportFor(settings, { transport: opts?.transport, env, credentials, ...(opts?.fetchFn ? { fetchFn: opts.fetchFn } : {}) }), ...(opts?.now ? { now: opts.now } : {}) });
  }
  const e = new Error(`unknown execution.provider ${JSON.stringify(name)} (known: ${SANDBOX_PROVIDERS.join(", ")})`);
  e.code = "execution.provider.unknown";
  throw e;
}

/** #5095: the usage-limit hold key of a remote provider's account (the pool's), known to the dispatcher before any lane runs. */
export const remoteHoldId = (provider) => `remote:${String(provider?.name ?? "remote")}`;
const TRANSIENT_RETRY_S = 60;
const LIMIT_RE = /usage limit hit; resets at ([^\n;]+)/i;
const RESETS_RE = /\bresets?\s+(?:at\s+)?(\d{1,2}(?::\d{2})?\s*[ap]m\s*\([^)]+\)|\d{1,2}:\d{2}\s*\([^)]+\))/i;
/** #5095: the usage-limit reset text in a lane log tail (the lean finish line, else the CLI's own limit message), or null. */
export function usageLimitInTail(tail) {
  const t = String(tail ?? "");
  const lean = LIMIT_RE.exec(t);
  if (lean) return { resetAt: lean[1].trim() };
  if (!detectUsageLimit("", t)) return null;
  return { resetAt: RESETS_RE.exec(t)?.[1]?.trim() ?? null };
}

const ADOPT_CONFIRM = 2; // #6282: extra polls before an adopted sandbox that reads as not running is reaped
const HALTED = { terminalReason: "deferred", detail: "batch halted (schedd handover); sandbox kept for adopt" }; // #5669: dropped by orchestrate's settle

/**
 * Lane seams for `orchestrate()` over a provider, the same contract as batch.mjs `detachedLanes`. `ledgerFor(issue)`
 * returns that sandbox's ledger (ledger.mjs `makeLedger`). #5095: with `holdId` every `rate_limited` result is held under it
 * (`backendId`; the sandbox's own id kept as `laneBackendId`), so orchestrate can place lanes away from a limited pool.
 */
export function providerLanes({ provider, laneArgs, ledgerFor, env = process.env, secrets = [], pollMs = 5000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  costPerMinute = 0, now = () => Date.now(), unreachableWindowMs = 300000, logTail = null, holdId = null, agentOnline = null, suspendKept = null, resumeKept = null, checkpointKept = null, phaseOf = null, adoptGraceMs = 0, onReplaced = null }) {
  // #6008: a sandbox kept for adopt keeps running with no dispatcher: record it (issue, since, phase) and tell it to suspend (the lane refuses push/merge until adopted)
  const keepNote = (r, n, h) => {
    if (!Number.isInteger(n)) return r;
    let phase = null; try { phase = phaseOf?.(n) ?? null; } catch { phase = null; }
    const kept = { issue: n, since: now(), phase, ...(h?.id ? { id: h.id } : {}) };
    try { Promise.resolve(suspendKept?.(n, kept)).catch(() => {}); } catch { /* best effort */ }
    try { Promise.resolve(checkpointKept?.(n, kept)).catch(() => {}); } catch { /* best effort */ } // #6575: the lane commits and pushes a WIP checkpoint before the dispatcher is gone
    return { ...r, kept };
  };
  const cpm = nonNeg(Number(costPerMinute)) ?? 0;
  // #4255: the sandbox's usage: the provider's `usage()`, else the billable minutes it put on the handle (#4254), else wall
  // clock since the handle's startedAt; cost is the provider's, else minutes x cost_per_minute.
  const withUsage = async (r, h) => {
    if (!r || typeof r !== "object") return r;
    if (holdId && (r.code === OUTCOME_CODES.RATE_LIMITED || r.code === OUTCOME_CODES.QUOTA_EXHAUSTED)) r = { ...r, backendId: holdId, ...(r.backendId && r.backendId !== holdId ? { laneBackendId: r.backendId } : {}) };
    const endedAt = now(), startedAt = Number.isFinite(h?.startedAt) ? h.startedAt : endedAt;
    let u = null;
    try { u = typeof provider.usage === "function" ? await provider.usage(h, { startedAt, endedAt }) : null; } catch { u = null; }
    const minutes = nonNeg(u?.minutes) ?? nonNeg(h?.minutes) ?? round1(Math.max(0, endedAt - startedAt) / 60000);
    const cost = nonNeg(u?.cost_usd) ?? minutes * cpm;
    const agent = typeof u?.agent === "string" && u.agent ? u.agent : typeof h?.agent === "string" && h.agent ? h.agent : null; // #4549: the pool agent
    return { ...r, sandbox: { provider: provider.name, id: h.id, minutes: round1(minutes), cost_usd: round6(cost), ...(agent ? { agent } : {}) } };
  };
  const tear = async (led, h) => {
    let ok = false;
    try { ok = (await provider.teardown(h)) === true; } catch { ok = false; }
    if (ok) { try { led?.release("sandbox", h.id); led?.remove(); } catch { /* the reaper retries */ } }
    return ok;
  };
  // #5808: the result is handed back at once; the teardown starts now and the dispatcher's postRun hook waits for it (the batch
  // never ends before it, the ledger still holds the sandbox until it is released), so it is off the slot's path.
  const tearAfter = (led, h, r) => {
    const torn = tear(led, h), prev = r && typeof r === "object" && typeof r.postRun === "function" ? r.postRun : null;
    const postRun = async () => { await torn; if (prev) await prev(); };
    return (r && typeof r === "object") ? { ...r, postRun } : r;
  };
  // #4672: a transport failure (router restart, refused/reset connection, 502/503/504) is retried with backoff until the lane has
  // waited `unreachableWindowMs` in a row without one successful poll; then it ends sandbox.unreachable with the sandbox kept.
  const guard = (st) => async (fn) => {
    for (;;) {
      try { const v = await fn(); st.waited = 0; st.tries = 0; return v; } catch (e) {
        if (!isTransportError(e)) throw e;
        // release review BUG-6: a 401 that outlasts the window is an auth failure (capped sandbox.auth), not an uncapped unreachable pool
        // #5991: once the wait reaches the agent-up window, ask the pool agent; an answering agent means this sandbox is gone
        let up = null;
        if (typeof agentOnline === "function" && st.waited >= AGENT_UP_WINDOW_MS && st.waited < unreachableWindowMs) { try { up = (await agentOnline(st.h)) === true; } catch { up = false; } }
        if (classifyTransportLoss({ agentOnline: up, waitedMs: st.waited, windowMs: unreachableWindowMs }) === "unreachable") throw Object.assign(new Error(`unreachable for ${Math.round(st.waited / 1000)}s: ${errText(e)}`), { unreachable: true, ...(e?.status === 401 ? { auth: true, hop: e.hop } : {}) });
        const d = Math.min(pollMs * 2 ** Math.min(st.tries++, 10), 30000, Math.max(1, unreachableWindowMs - st.waited),
          typeof agentOnline === "function" && st.waited < AGENT_UP_WINDOW_MS ? AGENT_UP_WINDOW_MS - st.waited : Infinity); // land on the probe point
        st.waited += d;
        await sleep(d);
      }
    }
  };
  const unreachable0 = (h, e) => (e?.auth
    ? { terminalReason: "deferred", code: OUTCOME_CODES.SANDBOX_AUTH, retryInSeconds: 300, detail: `sandbox ${h.id} kept answering 401 (${e.hop === "agent" ? "the pool agent refused the router" : "check the pool token"}): ${errText(e)}; kept for adopt on resume` }
    : { terminalReason: "deferred", code: OUTCOME_CODES.SANDBOX_UNREACHABLE, retryInSeconds: 60,
      detail: `sandbox ${h.id} ${errText(e)}; kept for adopt on resume` });
  // #6536: a sandbox whose pool agent has been silent for `adoptGraceMs` is declared lost: the router fences it (re-keyed, kept on the
  // agent, never deleted) and the lane starts fresh on a healthy agent (run-issue resumes from the pushed branch or open PR itself).
  const replacedFrom = new Map(); // issue -> {host, ms}: fenced here, reported once the replacement has started
  const lost = async (n, h) => {
    if (!(adoptGraceMs > 0) || typeof provider.agentSilentMs !== "function" || typeof provider.fence !== "function") return false;
    const sil = await provider.agentSilentMs(h).catch(() => null);
    if (!sil || !Number.isFinite(sil.ms) || sil.ms < adoptGraceMs) return false;
    let ok = false; try { ok = (await provider.fence(h)) === true; } catch { ok = false; }
    if (ok) replacedFrom.set(n, { host: sil.agent ?? null, ms: sil.ms });
    return ok;
  };
  const reportReplaced = async (n, h) => {
    const from = replacedFrom.get(n);
    if (!from) return;
    replacedFrom.delete(n);
    try { const to = await provider.agentSilentMs?.(h).catch(() => null); await onReplaced?.({ issue: n, oldHost: from.host, newHost: h.agent ?? to?.agent ?? null, offlineMs: from.ms }); } catch { /* best effort */ }
  };
  const unreachable = (h, e) => keepNote(unreachable0(h, e), h?.issue, h);
  const tailOf = async (h) => { try { return typeof logTail === "function" ? String(await logTail(h) ?? "") : ""; } catch { return ""; } };
  const settleClone = (r, id) => (r?.terminalReason === "engine-error" && r.code === undefined && isEgressTimeout(r.detail) ? egressDeferred(id, errLine(r.detail))
    : r?.terminalReason === "engine-error" && r.code === undefined && isCloneFailure(r.detail) ? cloneDeferred(id, errLine(r.detail)) : r);
  // #5669: a halted batch (schedd handover) stops polling; the sandbox is neither torn down nor released, so the next daemon adopts it.
  const wait = async (h, g = guard({ waited: 0, tries: 0, h }), sig = null, onStage = null) => {
    for (;;) {
      if (sig?.aborted) return null;
      const r = await g(() => provider.fetchResult(h));
      if (r) return r;
      const st = await g(() => provider.status(h));
      if (st !== "running") {
        const last = await g(() => provider.fetchResult(h)); // it may have written the result just before exiting
        if (last) return last;
        const why = `sandbox ${h.id} ${st} without a result${h.endReason ? ` (${h.endReason})` : ` (no end reason reported by agent ${typeof h?.agent === "string" && h.agent ? h.agent : "unknown"})`}`; // #6538: the agent's reason, e.g. "exit code 0"; #6662: its absence is named too
        const tail = await tailOf(h);
        // #5095: the pool account hit its usage limit: a known-time wait (held, never the breaker), not an engine-error
        const lim = usageLimitInTail(tail);
        if (lim) {
          const at = lim.resetAt ? parseSessionLimitResetEpochMs(lim.resetAt, now()) : undefined;
          return { terminalReason: "deferred", code: OUTCOME_CODES.RATE_LIMITED, resetAt: lim.resetAt ?? "unknown", resetAtEpochMs: Number.isFinite(at) ? at : null,
            detail: `${why}: usage limit hit; resets at ${lim.resetAt ?? "unknown"}` };
        }
        const full = classifySandboxEnd({ tail }); // #6538: out of disk shows in the tail even when the agent saw a plain exit
        if (full.code) return { terminalReason: "deferred", code: full.code, retryInSeconds: 60, detail: `${why}: ${full.reason}; rescheduled` };
        // #5859: tagged with its pool agent so the runner can tell an agent/VM restart (many lost on one agent) from one dead sandbox
        if (isEgressTimeout(tail)) return egressDeferred(h.id, why);
        return isCloneFailure(tail) ? cloneDeferred(h.id, why) : { terminalReason: "engine-error", detail: why, lostWithoutResult: true, ...(typeof h?.agent === "string" && h.agent ? { agent: h.agent } : {}) };
      }
      if (h.stage && typeof onStage === "function" && (h.stage.stage !== h.stageSeen?.stage || h.stage.round !== h.stageSeen?.round || now() - (h.stageSeenAt ?? 0) >= 60000)) { // #6245: persisted when the sub-phase changes, else at most once a minute
        h.stageSeen = { stage: h.stage.stage, round: h.stage.round }; h.stageSeenAt = now();
        try { onStage({ ...h.stage }); } catch { /* status only */ }
      }
      await sleep(pollMs);
    }
  };
  // A start failure repeats on a relaunch: typed, never engine-error (#4254). Retryable (capacity) defers with backoff.
  // #4685: a refused or missing credential defers with its own code (a fixed token is picked up on the retry), never needs-human.
  const startFailed = (id, e) => ([401, 403].includes(e?.status)
    ? { terminalReason: "deferred", code: OUTCOME_CODES.SANDBOX_AUTH, retryInSeconds: 300, detail: `sandbox ${id} could not start (auth): ${errText(e)}; ${e?.hop === "agent" ? "the pool agent refused the router (re-enroll or fix the agent token)" : "check the pool token (COMPUTESHARE_TOKEN or ~/.config/computeshare/forgedock.token)"}` }
    : e?.retryable === true
    ? { terminalReason: "deferred", code: OUTCOME_CODES.SANDBOX_CAPACITY, detail: `sandbox ${id} could not start (capacity): ${errText(e)}`, ...(typeof e.poolCode === "string" ? { reason: e.poolCode.replace(/^pool\./, "").replace(/^disk_(low|cap)$/, "disk") } : {}), ...(e.live ? { live: e.live } : {}), ...(typeof e.agent === "string" && e.agent ? { agent: e.agent } : {}), ...(Number(e.retryInSeconds) > 0 ? { retryInSeconds: Number(e.retryInSeconds) } : {}) }
    // #5095: a 5xx from the pool router or agent is infrastructure: deferred with backoff (capped), never needs-human
    : (Number.isInteger(e?.status) && e.status >= 500 && e.status <= 599) || e?.transient === true || (isTransportError(e) && !isCloneFailure(errText(e))) // #5656: fetch failed, ECONNRESET, ETIMEDOUT; a clone timeout keeps its own code
    ? { terminalReason: "deferred", code: OUTCOME_CODES.SANDBOX_TRANSIENT, retryInSeconds: Number(e.retryInSeconds) > 0 ? Number(e.retryInSeconds) : TRANSIENT_RETRY_S,
      detail: `sandbox ${id} could not start (transient${Number.isInteger(e?.status) ? ` HTTP ${e.status}` : ""}): ${errText(e)}` }
    : isCloneFailure(errText(e)) ? cloneDeferred(id, errText(e))
    : { terminalReason: "needs-human", code: OUTCOME_CODES.SANDBOX_START_FAILED, detail: `sandbox ${id} failed to start: ${errText(e)}` });
  return {
    // #4612: a graceful stop of a live sandbox (the provider's checkpoint stop); false when it has none.
    // #5241: false leaves its reason on `rec.stopNote`, so the cancel reports a lane it could not stop.
    stopLane: async (n, rec) => {
      const note = (why) => { if (rec && typeof rec === "object") rec.stopNote = why; };
      if (typeof provider.stop !== "function") { note("the provider cannot stop a lane"); return false; }
      if (!rec?.handle) { note("no sandbox handle yet"); return false; }
      let ok = false;
      try { ok = (await provider.stop(rec.handle)) === true; } catch (e) { note(`stop failed: ${e?.message ?? e}`); return false; }
      if (!ok) note((typeof provider.stopReason === "function" ? provider.stopReason(rec.handle) : null) ?? "stop not accepted");
      return ok;
    },
    runOne: async (n, lane, ctx = {}) => {
      // #6124: this dispatcher owns the lane now: a suspend marker left by an earlier keep-for-adopt would make the fresh lane
      // refuse its own push ("kept for adopt") on every relaunch, so it is cleared before the lane starts.
      try { await resumeKept?.(n); } catch { /* best effort: the lane fails open on an unreadable state */ }
      const led = ledgerFor(n);
      const base = { provider: provider.name, id: provider.idFor(n), issue: n, startedAt: now() };
      // A sandbox an earlier attempt left behind (same id) goes first, or the new one could not start.
      const left = (led?.entries("sandbox") ?? []).find((e) => e.value === base.id);
      if (left) {
        // #4672: a sandbox kept as unreachable is adopted when the provider answers again; it is torn down only when it is gone.
        const kept = (await lost(n, left.handle ?? base)) ? null : await adoptLeft(n, left, ctx); // #6536: a fenced sandbox is not adopted
        if (kept) return kept;
        if (!(await tear(led, base))) return { terminalReason: "engine-error", detail: `sandbox ${base.id} from an earlier attempt could not be torn down` };
      }
      led?.register("sandbox", base.id, { provider: provider.name, handle: base }); // before it exists
      let h = base, r, started = false;
      try {
        h = { ...base, ...(await provider.start({ issue: n, args: laneArgs(n, lane), env, secrets, ...(ctx.minLaneEngine ? { minLaneEngine: ctx.minLaneEngine } : {}) })) };
        if (!Number.isFinite(h.startedAt)) h.startedAt = base.startedAt;
        started = true;
        await reportReplaced(n, h); // #6536
        ctx.onStart?.({ ...(Number.isInteger(h.pid) ? { pid: h.pid } : {}), handle: h, remote: true });
        r = settleClone(await wait(h, undefined, ctx.signal, ctx.onStage), base.id);
        if (ctx.signal?.aborted) return keepNote(HALTED, n, h); // #5669: the sandbox stays for adopt, whatever `r` is
      } catch (e) {
        if (started && e?.unreachable) return withUsage(unreachable(h, e), h); // #4672: no tear, the ledger keeps it
        r = started ? settleClone({ terminalReason: "engine-error", detail: `sandbox ${base.id}: ${errText(e)}` }, base.id) : startFailed(base.id, e);
      }
      const torn = tearAfter(led, h, r); // every path, after the result is in (tear never throws); #5808: not awaited here
      return started ? withUsage(torn, h) : torn; // a sandbox that never started used nothing
    },
    adopt: (n, rec, ctx = {}) => adoptSaved(n, rec, ctx),
  };
  async function adoptSaved(n, rec, ctx = {}) {
      let saved = rec?.handle;
      // #5204: a record saved before its handle (the old dispatcher halted first) finds the sandbox through the lane's ledger,
      // which registers it before it exists: a live one is reattached, a gone one reaped below, never orphaned.
      if (!saved?.id) {
        const id = provider.idFor(n);
        saved = (ledgerFor(n)?.entries("sandbox") ?? []).find((e) => e.value === id && (e.provider ?? e.handle?.provider) === provider.name)?.handle;
      }
      if (!saved?.id || saved.provider !== provider.name) return null;
      try { Promise.resolve(resumeKept?.(n)).catch(() => {}); } catch { /* best effort */ } // #6008: adopted: the lease is re-established
      // Usage runs from the sandbox's real start (persisted on the handle), not from this adopt.
      const h = { ...saved, ...(Number.isFinite(saved.startedAt) ? {} : Number.isFinite(rec?.startedAt) ? { startedAt: rec.startedAt } : {}) };
      const led = ledgerFor(n);
      led?.register("sandbox", h.id, { provider: provider.name, handle: { provider: h.provider, id: h.id, issue: h.issue, ...(Number.isFinite(h.startedAt) ? { startedAt: h.startedAt } : {}) } }); // now owned by this dispatcher
      let r;
      const g = guard({ waited: 0, tries: 0, h });
      try {
        let ended = await g(() => provider.fetchResult(h));
        let st = ended ? "ended" : await g(() => provider.status(h));
        // #6282: one reading of "not running" must not destroy a live sandbox (an agent or docker hiccup reads as exited, and the
        // teardown below deletes it with its uncommitted work): it is confirmed over a few polls, a result or a running reading wins.
        for (let i = 0; i < ADOPT_CONFIRM && st !== "running" && !ended; i++) {
          await sleep(pollMs);
          if (ctx.signal?.aborted) break;
          ended = await g(() => provider.fetchResult(h));
          st = ended ? "ended" : await g(() => provider.status(h));
        }
        if (ctx.signal?.aborted && !ended) { keepNote(HALTED, n, h); return null; }
        if (!ended && st !== "running") r = null; // confirmed gone or exited without a result: relaunched
        else if (ended) r = ended;
        else { ctx.onLive?.(); r = await wait(h, g, ctx.signal, ctx.onStage); } // #4504: a live sandbox is awaited in the background
        if (ctx.signal?.aborted) { keepNote(HALTED, n, h); return null; } // #5669: halted: left for the next adopt, no tear
      } catch (e) {
        if (e?.unreachable) { if (await lost(n, h)) return null; return withUsage(unreachable(h, e), h); } // #4672: same tolerance; no tear, left for the next adopt; #6536: unless the agent stayed silent past the grace
        r = { terminalReason: "engine-error", detail: `sandbox ${h.id}: ${errText(e)}` };
      }
      return withUsage(tearAfter(led, h, r), h); // #5808: teardown runs after the result is handed back
  }
  // A leftover ledger entry of this lane's sandbox: its result if it can still be had, else null (torn down by the caller).
  async function adoptLeft(n, left, ctx) {
    const r = await adoptSaved(n, { handle: left.handle }, ctx).catch(() => null);
    return r ?? null;
  }
}
