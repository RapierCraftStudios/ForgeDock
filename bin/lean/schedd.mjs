// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Host scheduler daemon (#4192): one process hosts the `orchestrate()` loop of every batch on the host, instead of one
 * dispatcher per `forgedock orchestrate`. Single instance: `schedd.lock` (the daemon pid, created with O_EXCL; a dead
 * owner's lock is taken over) plus the unix socket `schedd.sock`, both in `schedDir()` (`~/.forge/sched/`, or
 * `FORGEDOCK_SCHED_DIR`). Auto-spawned by the first `orchestrate` client, or run in the foreground by a systemd-user unit.
 *
 * Protocol: newline-delimited JSON, one request per connection.
 *   {op:"submit", argv, cwd, env} → {type:"batch", id, dir}, {type:"row", row}…, {type:"line", text}…, {type:"done", result, report}
 *   {op:"attach", id, resume?}    → (`resume` also clears a pending cancel, #4592) log.jsonl rows replayed, then live rows/lines and done; a finished batch replays report.json
 *                                   ({type:"done", replay:true}) unless it has unrun added issues; a batch nobody hosts is resumed here
 *   {op:"set-parallel", id, k}    → {type:"ok", parallel}
 *   {op:"clear-breaker", id}      → {type:"ok", cleared, acknowledged, hosted} (#5947): a hosted runner resets its in-memory breaker (request file + ack, #5964: the request is never dropped; no ack within waitMs → pending:true); otherwise state.json is rewritten
 *   {op:"set-execution", id, maxRemote?, mode?} → {type:"ok", execution} (#5138): live max_remote / placement (remote|hybrid|local); remote/hybrid refused for a batch with no provider
 *   {op:"requeue", id, issues, reason, by} → {type:"ok", requeued, refused, hosted, reopened} (#4550): see batch.requeue; a finished batch is hosted again
 *   {op:"add", id, issues}        → {type:"ok", added, skipped, hosted} (#4408): merged into the batch's `add` file, which a
 *                                   hosted runner reads on its next pass and an unhosted batch on its next resume
 *   {op:"cancel", id, stopRemote?}           → {type:"ok", cancelled:true, hosted} (#4376): writes the batch's `cancel` file; that batch
 *                                   admits nothing more, its running local lanes get SIGTERM (their teardown saves the work)
 *                                   and the rest end held; no other batch and not the daemon. A finished, unhosted batch:
 *                                   {type:"ok", cancelled:false, finished:true}, nothing written
 *   {op:"hold"|"release", id, issues} → {type:"ok", changed, hosted} (#4592): merges into / removes from the batch's `hold` file; a hosted
 *                                   runner admits no held issue from its next pass (a running lane stops at its next step, #6996)
 *   {op:"status"}                 → {type:"status", pid, lastTick, batches:[{id, running, lastProgressAt, lastProgressAgeSec, pendingAdds}], unhosted, host} (#4775: also an unhosted batch with pending adds;
 *                                   #5174: host = hostload.mjs snapshot {overloaded, load1, cores, perCore, threshold} from the
 *                                   `hostLoad` probe, null when it throws)
 * Failures answer {type:"error", message}. A client closing its connection never cancels a batch (only `cancel` stops one), and stopping the daemon
 * never stops a lane (lanes are detached sessions). On start the daemon resumes every daemon-hosted batch without a
 * report, so live lanes are re-adopted through the batch runner's `adopt`. It exits after `idleMs` with no batch and no client.
 * Shutdown (#4454): `close()` aborts every hosted batch's `signal` (its loop admits nothing more and leaves, lanes keep
 * running, no report is written), waits for them up to `stopMs`, and only then releases `schedd.lock` and the socket, so a
 * daemon started next never resumes a batch this one still dispatches. `exitOnSignals` exits 128+signo after that.
 * Exit reasons (#4503): every exit logs a line: `idle, exiting`, `exiting (<signal>|uncaught: …)`, `lost lock|socket …,
 * exiting` (checked every `lockCheckMs`: the lock no longer holds this pid, or the socket is gone; nothing it does not own
 * is removed), then `exited (code N)`. Taking over a dead owner's lock is logged, so a SIGKILLed daemon leaves a trace.
 * Standing orders (#5978): a `--select` batch's reconcile tick (selector join/leave, re-admission, breaker auto-reset) runs inside the
 * batch's runner, which this daemon hosts: no watcher process, and no change to how the daemon or its batches are kept alive.
 * Upgrade handover (#5204): the same `lockCheckMs` tick compares `installedVersion()` (the `version` of the package.json of
 * this install) with the version loaded at start. When the install moved (`npm i -g`, `forgedock update`) it logs
 * `schedd: install moved v<old> → v<new>; handing over` once, runs `close()` (no admission, lanes keep running, lock and
 * socket released), then `respawn()`: a fresh daemon from the new install when no systemd unit runs it (`Restart=always`
 * restarts an active unit). The new daemon resumes every batch; each lane it cannot adopt is requeued with an
 * `interrupted: upgrade vX→vY` row (orchestrate.mjs).
 * #6282: while a hosted batch has remote (pool) lanes live, the handover is deferred (logged, re-checked every tick) for at most
 * `upgradeDeferMs` (6 h); after that it hands over and the new daemon re-adopts each sandbox by id (the log line says `with adoption`).
 * `runBatch({argv, cwd, env, sink, keepBreaker, signal})` is injected (engine-cli `runBatch`); `sink` gets `batch(b)`, `row(r)`, `line(text)`.
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { execFileSync, spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { schedDir, pidAlive } from "./sched.mjs";
import { DEFAULT_STALL_MIN, MIN_REHOST_GAP_MIN, FIRST_HOUR_FILE, FIRST_HOUR_MIN, batchVerdict, clearStaleStall, decideStallAction, evaluateDispatchStall, firstHourReport, readHealth, recordStallAlert, diagnoseIdleAdmission, recordStallRecovery, runningSplit, writeFirstHour } from "./batch-health.mjs";
import { probeBatchEnv } from "./lanecheck.mjs";
import { computeEfficiency, idleCause, operatorEvents, readEfficiency, writeEfficiency } from "./efficiency.mjs";
import { ledgerPass, parseSloConfig } from "./slo.mjs";
import { introspectReportPath } from "../introspect-schedule.mjs";
import { parseForgeYaml } from "../forge-utils.mjs";
import { HEARTBEAT_MS, writeHeartbeat, clearHeartbeat } from "./schedd-health.mjs";
import { batchRoot, listBatches, openBatch, SECRET_ENV } from "./batch.mjs";
import { killTrackedChildren } from "./effects.mjs";
import { applySetExecution } from "./live-execution.mjs";
import { liveOverload } from "./hostload.mjs";
import { laneStageLines, quietMinOf } from "./stage.mjs"; // #6245

/** #5938: epoch ms of the newest lane log of a running issue (a lane heartbeat), or null. */
/** #6197: an add/requeue unconsumed this long (ms) re-hosts or flags its batch. */
export const UNRUN_STALE_MS = 60_000;
export function lanesAlive(b, state) {
  let best = null;
  for (const n of Object.keys(state?.running ?? {})) { try { const m = statSync(b.logFile(n)).mtimeMs; if (best === null || m > best) best = m; } catch { /* no lane log yet */ } }
  return best;
}

/** #5938: one verdict line per unfinished daemon batch (offline, from saved state): healthy, stalled -> action, or stalled -> no action. */
export function batchVerdicts(root, { now = Date.now(), windowMin = DEFAULT_STALL_MIN } = {}) {
  const out = [];
  for (const id of listBatches(root)) {
    try {
      const b = openBatch(root, id);
      if (!b.readPlan()?.daemon || b.isTerminal()) continue;
      const state = b.store.peek(), stall = evaluateDispatchStall(state, { held: b.readHeld(), parallel: b.readParallel(), hosted: false, paused: b.readPause?.() ?? null, lastProgressMs: b.lastDispatchClockMs(), now, windowMin, lanesAliveMs: lanesAlive(b, state) });
      const decision = stall ? decideStallAction(stall, { recovery: readHealth(b.dir)?.stallRecovery ?? null, hosted: false, now, windowMin }) : null;
      out.push(batchVerdict(id, stall, decision));
    } catch { /* one unreadable batch has no verdict */ }
  }
  return out;
}

/** #5471: `schedd status` warning lines for issues pending in two or more hosted batches. */
export function sharedPendingLines(batches) {
  const shared = new Map();
  for (const b of batches ?? []) if (b.running) for (const n of b.pending ?? []) shared.set(n, [...(shared.get(n) ?? []), b.id]);
  return [...shared].filter(([, ids]) => ids.length > 1).map(([n, ids]) => `schedd: warning: #${n} is pending in ${ids.length} batches (${ids.join(", ")}); only one should run it`);
}

export const ORPHAN_AGE_MS = 7 * 24 * 3600 * 1000; // #5469: an unhosted batch idle this long with pending issues is orphaned
export const IDLE_MS = 10 * 60 * 1000;
export const STOP_MS = 10 * 1000;
export const HARD_EXIT_MS = 30 * 1000; // #5966: a self-initiated stop exits by then even if close() hangs
export const UPGRADE_DEFER_MS = 6 * 3600 * 1000; // #6282: how long a version change waits for the batches' remote lanes to end before it hands over with adoption
export const SUCCESSOR_MS = 10 * 1000; // #5966: how long a handover waits for the successor to listen
export const LOCK_CHECK_MS = 5 * 1000;
export const ADMIT_MS = 120 * 1000; // #4775: how long one add/requeue/attach/resume waits for its batch to start before answering an error
export const LAG_MS = 5 * 1000; // #4775: an event-loop stall longer than this is logged
export const SPAN_MIN_MS = 200; // #6677: a synchronous daemon step at least this long is remembered for stall attribution
/** #6677: bounded record of slow synchronous steps; a stall line names the ones that overlap it. */
export function createSpanLog({ minMs = SPAN_MIN_MS, keep = 50, clock = Date.now } = {}) {
  const spans = [];
  return {
    /** Run `fn` synchronously and remember it when it took at least `minMs`. */
    time(name, fn) {
      const t0 = clock();
      try { return fn(); } finally { const t1 = clock(); if (t1 - t0 >= minMs) { spans.push({ name, t0, t1 }); if (spans.length > keep) spans.shift(); } }
    },
    /** Longest first, at most `top`, as `name 3.2s` text; spans overlapping [from, to]. */
    attribute(from, to, top = 3) {
      return spans.filter((x) => x.t1 >= from && x.t0 <= to).sort((a, b) => (b.t1 - b.t0) - (a.t1 - a.t0)).slice(0, top).map((x) => `${x.name} ${((x.t1 - x.t0) / 1000).toFixed(1)}s`).join(", ");
    },
  };
}
export const REQUEST_MS = 15 * 1000; // #4775: default bound of a control/status request
/**
 * #5469: the unhosted batches of `root` that still have pending issues and are not cancelled, split by idle time:
 * `orphaned` (no progress for `minAgeMs`) and `unhosted` (recent). @returns {{unhosted: Array<{id, pending}>, orphaned: Array<{id, pending}>}}
 */
export function findUnhosted(root, { isHosted = () => false, now = Date.now(), minAgeMs = ORPHAN_AGE_MS } = {}) {
  const unhosted = [], orphaned = [];
  for (const id of listBatches(root)) classifyUnhosted(root, id, { isHosted, now, minAgeMs, unhosted, orphaned });
  return { unhosted, orphaned };
}
function classifyUnhosted(root, id, { isHosted, now, minAgeMs, unhosted, orphaned }) {
  if (isHosted(id)) return;
  try {
    const b = openBatch(root, id), pending = b.pendingIssues();
    if (!pending.length || b.readCancel()) return;
    const last = b.lastProgressMs();
    (last !== null && now - last > minAgeMs ? orphaned : unhosted).push({ id, pending });
  } catch { /* advisory */ }
}
export const yieldLoop = () => new Promise((r) => setImmediate(r));
/** #5531: `findUnhosted` that yields to the event loop after every batch, so a long history never occupies one loop turn. */
export async function findUnhostedAsync(root, { isHosted = () => false, now = Date.now(), minAgeMs = ORPHAN_AGE_MS } = {}) {
  const unhosted = [], orphaned = [];
  for (const id of listBatches(root)) { classifyUnhosted(root, id, { isHosted, now, minAgeMs, unhosted, orphaned }); await yieldLoop(); }
  return { unhosted, orphaned };
}
export const ABANDON_AGE_MS = 14 * 24 * 3600 * 1000; // #5531: an unhosted batch with pending issues and no progress for this long is re-hosted (when ready) or abandoned
export const UNIT = "forgedock-schedd";
export const DUE_MS = 15 * 60 * 1000; // #4627: how often the due callback (windowed post-deploy monitoring) runs while the daemon is up

/** #4762: win32 `net` servers only accept named pipes, so the socket is a per-dir pipe there (it vanishes with its server). */
export function scheddPaths(dir = schedDir(), platform = process.platform) {
  const sock = platform === "win32" ? `\\\\.\\pipe\\forgedock-schedd-${createHash("sha1").update(resolve(dir)).digest("hex").slice(0, 12)}` : join(dir, "schedd.sock");
  return { dir, sock, lock: join(dir, "schedd.lock"), log: join(dir, "schedd.log") };
}

// Env keys a batch keeps for its lanes (account selectors, tool paths); persisted in plan.json (#4691). Session-scoped
// `CLAUDE_CODE_*` / `CLAUDE_PID` and `ANTHROPIC_*` are not kept, except the non-secret provider/endpoint/model selectors
// (`CLAUDE_CODE_USE_*`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_MODEL`, ...; #4734); more names come from `orchestration.env_passthrough`.
const ENV_KEEP = /^(PATH|HOME|USER|SHELL|LANG|LC_.*|TMPDIR|CLAUDE_CONFIG_DIR|CLAUDE_CODE_USE_.*|ANTHROPIC_(BASE_URL|MODEL|SMALL_FAST_MODEL|DEFAULT_.*_MODEL)|FORGEDOCK_.*|GH_.*|GITHUB_.*)$/;
// What the 1.36.0 pin carried (plus FORGEDOCK_*): a key of these families not pinned now is named at submit (#4734).
const LEGACY_PIN = /^(CLAUDE_.*|ANTHROPIC_.*|GH_.*|GITHUB_.*|FORGEDOCK_.*)$/;
const SESSION_SCOPED = /^(CLAUDE_PID|CLAUDE_CODE_(SESSION|MESSAGING|ENTRYPOINT|EXECPATH|SSE).*)$/;
// A secret never rides the allowlist: it resolves at lane start (env, keychain) unless the operator names it as a passthrough.
const SESSION_DIR = /(^|\/)(arg0|claude[^/]*)(\/|$)/;

/** A forge.yaml glob (`*` within a segment, `**` across segments, `?`) as an anchored RegExp. */
export function globToRegExp(glob) {
  const re = String(glob).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*").replace(/\?/g, "[^/]");
  return new RegExp(`^${re}$`);
}

/**
 * `path` without non-existent dirs, per-session temp dirs (an `arg0`/`claude*` dir under a temp root) and `exclude` glob matches.
 * #5806: split on the platform's PATH separator (`;` on win32): splitting `C:\a;C:\b` on `:` left one bogus entry pinned.
 */
export function sanitizePath(path, { exclude = [], exists = existsSync, tmpRoots = ["/tmp", "/var/tmp", tmpdir(), process.env.TMPDIR], sep = delimiter } = {}) {
  const globs = exclude.map(globToRegExp);
  const roots = tmpRoots.filter(Boolean).map((r) => r.replace(/\/+$/, ""));
  const keep = (d) => d && exists(d) && !globs.some((g) => g.test(d.replace(/\/+$/, "")))
    && !(roots.some((r) => d === r || d.startsWith(`${r}/`)) && SESSION_DIR.test(d));
  const seen = new Set();
  return String(path).split(sep).filter((d) => keep(d) && !seen.has(d) && seen.add(d)).join(sep);
}

/**
 * The allowlisted part of `env`, with PATH sanitised. `passthrough` names extra keys to keep (`orchestration.env_passthrough`,
 * the configured `execution.token_env`); `pathExclude` is `orchestration.path_exclude`. Secret-looking names are dropped unless named.
 * An empty value is never pinned, passthrough keys included (#5131: an empty pin would mask the daemon's secret).
 */
export function batchEnv(env = process.env, { passthrough = [], pathExclude = [], exists = existsSync, tmpRoots } = {}) {
  const extra = new Set(passthrough);
  const out = Object.fromEntries(Object.entries(env).filter(([k, v]) => typeof v === "string" && v !== "" && (extra.has(k) || (ENV_KEEP.test(k) && !SECRET_ENV.test(k)))));
  if (typeof out.PATH === "string") out.PATH = sanitizePath(out.PATH, { exclude: pathExclude, exists, ...(tmpRoots ? { tmpRoots } : {}) });
  return out;
}

/** Sorted names (never values) of `env` keys the pre-allowlist pin carried that `kept` does not: the lane gets the daemon's value or resolves it at lane start (#4734). */
export function droppedEnv(env = process.env, kept = {}) {
  return Object.keys(env).filter((k) => typeof env[k] === "string" && LEGACY_PIN.test(k) && !SESSION_SCOPED.test(k) && !(k in kept)).sort();
}

/** `env` with secret-looking values redacted (`--show-env`). */
export function redactEnv(env) {
  return Object.fromEntries(Object.entries(env ?? {}).map(([k, v]) => [k, SECRET_ENV.test(k) ? "<redacted>" : v]));
}

/**
 * `base` without its allowlisted non-secret keys, plus `kept`: an account selector the client did not set never leaks in from
 * the daemon, and a pinned key wins. A secret-named key is only pinned when named (`env_passthrough`, `token_env`): a non-empty
 * pin wins, as before #5131 (the operator chose that account); an empty secret pin never overrides the daemon's value (#5131).
 */
export function mergeEnv(base, kept) {
  const out = Object.fromEntries(Object.entries(base).filter(([k]) => k in kept || !ENV_KEEP.test(k) || SECRET_ENV.test(k)));
  for (const [k, v] of Object.entries(kept)) {
    if (!SECRET_ENV.test(k) || (typeof v === "string" && v !== "")) out[k] = v;
  }
  return out;
}

/** Take the daemon lock: `{took}` (the dead owner's pid it replaced, or null); null when another live daemon holds it. */
function takeLock(lock, pid, alive) {
  let took = null;
  for (let i = 0; i < 5; i++) {
    try {
      const fd = openSync(lock, "wx");
      try { writeSync(fd, String(pid)); } finally { closeSync(fd); }
      return { took };
    } catch (e) { if (e?.code !== "EEXIST") throw e; }
    let owner = NaN;
    try { owner = parseInt(readFileSync(lock, "utf8"), 10); } catch { continue; }
    if (Number.isInteger(owner) && owner !== pid && alive(owner)) return null;
    if (Number.isInteger(owner) && owner !== pid) took = owner;
    rmSync(lock, { force: true });
  }
  return null;
}

/**
 * Start the daemon. @returns {Promise<{running:true, pid, close, closed:Promise} | {running:false, owner:number}>}
 */
export async function startDaemon({ dir = schedDir(), runBatch, idleMs = Number(process.env.FORGEDOCK_SCHEDD_IDLE_MS) || IDLE_MS,
  root = batchRoot(), log = (m) => console.log(m), pid = process.pid, alive = pidAlive, resumeOnStart = true, stopMs = STOP_MS,
  lockCheckMs = LOCK_CHECK_MS, admitMs = Number(process.env.FORGEDOCK_SCHEDD_ADMIT_MS) || ADMIT_MS, lagMs = LAG_MS, spanMinMs = SPAN_MIN_MS, stallCheckMs = Number(process.env.FORGEDOCK_SCHEDD_STALL_CHECK_MS) || 60_000, stallMin = Number(process.env.FORGEDOCK_SCHEDD_STALL_MIN) || DEFAULT_STALL_MIN, rehostGapMin = Number(process.env.FORGEDOCK_SCHEDD_REHOST_GAP_MIN) || MIN_REHOST_GAP_MIN, unrunStaleMs = UNRUN_STALE_MS, due = null, dueMs = Number(process.env.FORGEDOCK_SCHEDD_DUE_MS) || DUE_MS, preflight = null,
  abandonMs = (Number(process.env.FORGEDOCK_SCHEDD_ABANDON_DAYS) > 0 ? Number(process.env.FORGEDOCK_SCHEDD_ABANDON_DAYS) * 24 * 3600 * 1000 : ABANDON_AGE_MS), killChildren = killTrackedChildren,
  hostLoad = liveOverload(), installedVersion = readInstalledVersion, respawn = undefined, probeEnv = (env) => probeBatchEnv(env),
  exit = null, hardExitMs = HARD_EXIT_MS, unit = unitState, probe = undefined, successorMs = SUCCESSOR_MS, successorPollMs = 200, rehost = undefined, sloGh = undefined, introspect = undefined,
  liveRemote = undefined, upgradeDeferMs = Number(process.env.FORGEDOCK_SCHEDD_UPGRADE_DEFER_MS) || UPGRADE_DEFER_MS } = {}) {
  const startOpts = arguments[0] ?? {};
  const p = scheddPaths(dir);
  // #5204: default handover target: a new daemon from the (new) install unless systemd restarts the unit itself
  const respawnFn = respawn !== undefined ? respawn : () => { if (!["active", "activating"].includes(unitState())) defaultSpawn({ dir }); };
  mkdirSync(dir, { recursive: true });
  const lock = takeLock(p.lock, pid, alive);
  if (lock?.took) log(`schedd: took over the lock of dead pid ${lock.took} (it exited without a clean shutdown)`);
  if (!lock) {
    let owner = NaN;
    try { owner = parseInt(readFileSync(p.lock, "utf8"), 10); } catch { /* gone */ }
    log(`schedd: already running (pid ${owner})`);
    return { running: false, owner };
  }
  if (process.platform !== "win32") rmSync(p.sock, { force: true });

  const hosted = new Map(); // batch id -> {id, dir, subs:Set<fn>}
  const conns = new Set();
  const runs = new Map(); // every runBatch in flight (hosted or not yet started) -> its AbortController (#4454)
  const starting = new Map(); // batch id -> host() promise of a start-up resume not yet hosted (#4503: an attach waits for it)
  let closing = null, resolveClosed, keepSock = false, stopCode = null, rehosted = null;
  const capLogged = new Map(); // #6572: batch id -> ready-set sig whose re-host cap was logged
  let idleTimer, lockTimer, lagTimer, stallTimer, dueTimer; // assigned below; close() clears them
  let lastActive = Date.now();
  const touch = () => { lastActive = Date.now(); };
  let lastTick = Date.now();
  const spanLog = createSpanLog({ minMs: spanMinMs }), timed = (name, fn) => spanLog.time(name, fn); // #6677
  let lastPhase = { name: "idle", at: Date.now() };
  const phase = (name) => { lastPhase = { name, at: Date.now() }; };
  // #5531: long-unhosted batches this daemon abandoned (cancel reason "abandoned") or re-hosted; the next `status` reports each once
  const lateReport = { abandoned: [], rehosted: [] };

  /** Run one batch here. Resolves with {id, dir} once the batch exists, rejects when it fails before that. */
  const host = ({ argv, cwd, env, keepBreaker = false }, first = null) => new Promise((resolve, reject) => {
    if (closing) return reject(new Error("schedd is shutting down"));
    const ac = new AbortController();
    const ent = { id: null, dir: null, ac, run: null, subs: new Set(first ? [first] : []) };
    const emit = (m) => { for (const s of ent.subs) s(m); };
    let started = false, endedClean = false;
    const sink = {
      batch: (b) => { ent.id = b.id; ent.dir = b.dir; ent.since = Date.now(); hosted.set(b.id, ent); started = true; resolve(ent); },
      row: (row) => emit({ type: "row", row }),
      line: (text) => emit({ type: "line", text }),
    };
    touch();
    const run = Promise.resolve().then(() => runBatch({ argv, cwd, env, sink, keepBreaker, signal: ac.signal })).then((result) => {
      const report = ent.dir ? openBatch(root, ent.id).readReport()?.report ?? null : null;
      emit({ type: "done", result, report });
      if (ent.id) { rehostLater(ent.id); endedClean = true; } // #4917
    }, (e) => {
      const message = e?.message ?? String(e);
      if (e?.code === "batch.stopped") { log(`schedd: batch ${ent.id ?? argv.join(" ")} stopped (lanes keep running; resumed by the next daemon)`); if (!started) reject(new Error(message)); return; }
      if (!started) reject(new Error(message)); else { log(`schedd: batch ${ent.id} failed: ${message}`); emit({ type: "error", message }); }
    }).finally(() => { if (ent.id && hosted.get(ent.id) === ent) { hosted.delete(ent.id); try { openBatch(root, ent.id).store.releaseRunner(); } catch { /* best effort */ } } ent.subs.clear(); runs.delete(run); touch(); if (ent.id && endedClean) rehostUnrun(ent.id); });
    ent.run = run;
    runs.set(run, ac);
  });

  // #4917: a batch that ended with a deferred issue still waiting (no report) is re-hosted once its retry-at is near, without a restart
  const rehostTimers = new Set();
  function rehostLater(id) {
    if (closing) return;
    let b, st;
    try { b = openBatch(root, id); if (b.readReport() || b.readCancel() || !b.pendingIssues().length) return; st = b.store.load(); } catch { return; }
    if (st?.breaker && !st.breaker.transport && !st.breaker.environmental) return; // a tripped breaker holds the batch for an operator --resume (a re-host would stop again at once)
    const at = Math.min(...b.pendingIssues().map((n) => Number(st?.notBefore?.[n]) || Infinity));
    if (!Number.isFinite(at)) return; // nothing waits on the clock: a deliberate hold stays for --resume
    if (at <= Date.now()) return; // the run that just ended already saw this retry-at pass and did not admit: re-hosting would loop every second
    const t = setTimeout(() => {
      rehostTimers.delete(t);
      if (closing || hosted.has(id) || starting.has(id)) return;
      log(`schedd: re-hosting batch ${id} (pending issues waiting on a retry)`);
      const started = host({ argv: ["--resume", id], cwd: process.cwd(), env: {}, keepBreaker: true });
      starting.set(id, started);
      started.catch((e) => log(`schedd: re-host ${id} failed: ${e?.message ?? e}`)).finally(() => starting.delete(id));
    }, Math.min(60_000, Math.max(1000, at - Date.now())));
    t.unref?.();
    rehostTimers.add(t);
  }

  // #5242: an add/requeue that landed while the runner was past its dispatch loop (still "hosted", no longer draining) is
  // dispatched by re-hosting the batch once the run has ended. Once per distinct set of unrun entries, so an add that cannot
  // drain (a cancel, a tripped breaker) never loops.
  const rehostedUnrun = new Map();
  const unrunRehostAt = new Map(); // #6197: last stale-input re-host per batch (rate limit)
  function rehostUnrun(id) {
    if (closing || hosted.has(id) || starting.has(id)) return;
    let sig;
    try {
      const b = openBatch(root, id);
      if (b.readCancel()) return;
      const st = b.store.load();
      if (st?.breaker && !st.breaker.transport && !st.breaker.environmental) return;
      sig = JSON.stringify([b.unrunAdds(), b.unrunRequeues().map((e) => e.issue ?? e)]);
      if (!b.unrunAdds().length && !b.unrunRequeues().length) { rehostedUnrun.delete(id); return; }
    } catch { return; }
    if (rehostedUnrun.get(id) === sig) return;
    rehostedUnrun.set(id, sig);
    log(`schedd: re-hosting batch ${id} (an add or requeue arrived after its runner stopped draining)`);
    const started = host({ argv: ["--resume", id], cwd: process.cwd(), env: {}, keepBreaker: true });
    starting.set(id, started);
    started.catch((e) => log(`schedd: re-host ${id} failed: ${e?.message ?? e}`)).finally(() => starting.delete(id));
  }

  /** #4775: wait for a batch start at most `admitMs`; the start itself goes on (a second host() would duplicate the batch). */
  const bound = (p, what) => {
    let t;
    return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what} did not start within ${admitMs} ms (schedd is busy; retry)`)), admitMs); t.unref?.(); })]).finally(() => clearTimeout(t));
  };
  const hostBounded = (args, first = null, what = "batch") => bound(host(args, first), what);

  /** #4775: per batch id, last progress and pending adds: every hosted batch, plus any daemon batch holding adds it never took. */
  const statusBatches = async () => {
    const now = Date.now(), out = [];
    const ids = new Set(hosted.keys());
    for (const id of starting.keys()) ids.add(id);
    try { for (const id of listBatches(root)) { if (!ids.has(id)) { const b = openBatch(root, id); if (!b.isTerminal() && b.readPlan()?.daemon) ids.add(id); await yieldLoop(); } } } catch { /* unreadable root */ }
    for (const id of [...ids].sort()) {
      await yieldLoop();
      const isHosted = hosted.has(id) || starting.has(id);
      let last = null, pending = [], pend = [], split = null, alive = null, stages = [];
      try {
        const b = openBatch(root, id); last = b.lastProgressMs(); pending = b.unrunAdds(); pend = b.pendingIssues();
        const st = b.store.peek(); split = runningSplit(st, b.readParallel());
        alive = lanesAlive(b, st); // #5938: lane output is a heartbeat
        stages = laneStageLines(st, { now, quietMin: quietMinOf() }); // #6245
      } catch { /* a half-written batch */ }
      if (!isHosted && !pending.length) continue;
      out.push({ id, running: isHosted, lastProgressAt: last === null ? null : new Date(last).toISOString(), lastProgressAgeSec: last === null ? null : Math.max(0, Math.round((now - last) / 1000)), ...(split ? { lanes: { running: split.running, k: split.k, local: split.local, remote: split.remote } } : {}), lanesAliveAgeSec: alive === null ? null : Math.max(0, Math.round((now - alive) / 1000)), pendingAdds: pending, pending: pend, ...(stages.length ? { stages } : {}) });
    }
    return out;
  };

  const rehostAt = new Map(); // #6471: in-memory floor between two re-hosts of one batch, held even when health.json cannot be written
  // #6471: a wedged runner is stopped and resumed alone (its lanes keep running and are re-adopted); no other batch is interrupted.
  const rehostBatch = async (id, stall, b) => {
    const ent = hosted.get(id);
    if (ent) {
      ent.ac.abort();
      let timer;
      const settled = await Promise.race([ent.run?.then(() => true, () => true), new Promise((r) => { timer = setTimeout(() => r(false), stopMs); })]);
      clearTimeout(timer);
      if (!settled && runs.has(ent.run)) { log(`schedd: re-host ${id} deferred: the aborted runner did not stop within ${stopMs} ms (#6561)`); return; } // a successor beside a live runner would dispatch the batch twice
      if (hosted.get(id) === ent) hosted.delete(id);
    }
    if (closing) return;
    const started = host({ argv: ["--resume", id], cwd: process.cwd(), env: {}, keepBreaker: true });
    starting.set(id, started);
    started.catch((e) => { log(`schedd: re-host ${id} failed: ${e?.message ?? e}`); recordStallAlert(b, stall, { cause: `resume failed: ${String(e?.message ?? e).slice(0, 300)}` }); }).finally(() => starting.delete(id));
  };
  const deadRunner = (b) => ({ ready: b.pendingIssues(), code: "runner-dead", detail: "the runner claim names a dead process" }); // #7010

  const unhostedBatches = (now, minAgeMs = ORPHAN_AGE_MS) => findUnhostedAsync(root, { isHosted: (id) => hosted.has(id) || starting.has(id), now, minAgeMs });

  const handle = async (req, send) => {
    if (req.op === "status") {
      // #4917: a batch dir that still holds pending issues but is not hosted (finalised early, or never resumed)
      // #5469: ones idle longer than ORPHAN_AGE_MS collapse into `orphaned` (one line; `orchestrate --gc-orphans` cancels them)
      phase("status");
      const { unhosted, orphaned } = await unhostedBatches(Date.now());
      let host = null; try { host = hostLoad?.() ?? null; } catch { host = null; } // #5174
      return send({ type: "status", pid, lastTick, batches: await statusBatches(), unhosted, orphaned, abandoned: lateReport.abandoned.splice(0), rehosted: lateReport.rehosted.splice(0), host }, true);
    }
    if (req.op === "set-parallel") {
      const b = openBatch(root, req.id);
      if (!b.exists()) throw new Error(`no batch ${req.id} in ${root}`);
      b.setParallel(Number(req.k));
      return send({ type: "ok", parallel: Number(req.k) }, true);
    }
    if (req.op === "clear-breaker") {
      // #5947: a hosted runner holds the breaker in memory; it consumes the request file and acks. An unhosted (or silent) batch gets the state.json rewrite.
      const b = openBatch(root, req.id);
      if (!b.exists()) throw new Error(`no batch ${req.id} in ${root}`);
      const isHosted = hosted.has(req.id);
      let acknowledged = false, cleared = false;
      if (isHosted) {
        const at = b.requestClearBreaker();
        // #5964: never drop the request: the runner consumes it on its next pass (time-scoped against the trip)
        const budget = Math.min(Number.isFinite(req.waitMs) && req.waitMs > 0 ? req.waitMs : 7000, 60000);
        for (let i = 0, n = Math.ceil(budget / 50); i < n && !acknowledged; i++) {
          const a = b.readClearBreakerAck();
          if (a && a.at >= at) { acknowledged = true; cleared = Boolean(a.cleared); } else await new Promise((r) => setTimeout(r, 50));
        }
        if (!acknowledged) return send({ type: "ok", cleared: false, acknowledged: false, pending: true, hosted: true }, true);
      }
      if (!acknowledged) {
        b.readClearBreaker(); // drop an unconsumed request so it cannot clear a later trip
        const st = b.store.load();
        cleared = Boolean(st?.breaker);
        if (st) b.store.save({ ...st, breaker: null, errorTimes: [] });
      }
      return send({ type: "ok", cleared, acknowledged, hosted: isHosted }, true);
    }
    if (req.op === "set-execution") {
      // #5138: live max_remote / placement mode; the hosted runner re-reads the batch's `execution` file on every admission.
      const b = openBatch(root, req.id);
      if (!b.exists()) throw new Error(`no batch ${req.id} in ${root}`);
      const execution = applySetExecution(b, { ...(req.maxRemote !== undefined ? { maxRemote: req.maxRemote } : {}), ...(req.mode !== undefined ? { mode: req.mode } : {}) });
      return send({ type: "ok", execution }, true);
    }
    if (req.op === "add") {
      const b = openBatch(root, req.id);
      if (!b.exists()) throw new Error(`no batch ${req.id} in ${root}`);
      const { added, skipped, requeued = [] } = b.addIssues(req.issues ?? []);
      const liveRunner = b.store.runnerForeign(); // #6526: a foreground runner owns it and drains the add file itself
      // #4687/#5000/#4917: a re-queued skipped issue or a newly added one reopens a finished, unhosted batch like --requeue does
      const reopen = (added.length > 0 || requeued.length > 0 || b.unrunAdds().length > 0 || b.unrunRequeues().length > 0) && !hosted.has(req.id) && !starting.has(req.id) && !liveRunner;
      if (reopen) await hostBounded({ argv: ["--resume", req.id], cwd: process.cwd(), env: {} }, null, `batch ${req.id}`);
      return send({ type: "ok", added, skipped, requeued, hosted: hosted.has(req.id) || !!liveRunner, reopened: reopen }, true);
    }
    if (req.op === "requeue") {
      // #4550: the runner applies the entries on its next pass; a finished, unhosted batch is reopened (hosted as a resume).
      const b = openBatch(root, req.id);
      if (!b.exists()) throw new Error(`no batch ${req.id} in ${root}`);
      const { requeued, refused } = b.requeue(req.issues ?? [], { reason: req.reason, by: req.by });
      const liveRunner = b.store.runnerForeign(); // #6526
      // #4917: a refused repeat requeue still reopens when an earlier entry was never applied
      const reopen = (requeued.length > 0 || b.unrunRequeues().length > 0) && !hosted.has(req.id) && !starting.has(req.id) && !liveRunner;
      if (reopen) await hostBounded({ argv: ["--resume", req.id], cwd: process.cwd(), env: {} }, null, `batch ${req.id}`);
      return send({ type: "ok", requeued, refused, hosted: hosted.has(req.id) || !!liveRunner, reopened: reopen }, true);
    }
    if (req.op === "hold" || req.op === "release") {
      const b = openBatch(root, req.id);
      if (!b.exists()) throw new Error(`no batch ${req.id} in ${root}`);
      const changed = req.op === "hold" ? b.holdIssues(req.issues ?? [], req.meta ?? null) : b.releaseIssues(req.issues ?? []);
      return send({ type: "ok", changed, held: b.readHeld(), hosted: hosted.has(req.id) }, true);
    }
    if (req.op === "pause" || req.op === "unpause") { // #5975: batch-level admission pause
      const b = openBatch(root, req.id);
      if (!b.exists()) throw new Error(`no batch ${req.id} in ${root}`);
      if (req.op === "pause" && !req.meta?.reason) throw new Error("--pause needs --reason <text>");
      const res = req.op === "pause" ? { pause: b.setPause(req.meta ?? {}) } : { changed: b.clearPause() };
      return send({ type: "ok", ...res, hosted: hosted.has(req.id) }, true);
    }
    if (req.op === "gc-orphans") { // #5469: cancel every orphaned batch (unhosted, pending issues, idle past the threshold)
      const { orphaned } = await unhostedBatches(Date.now(), Number.isFinite(req.minAgeMs) ? req.minAgeMs : ORPHAN_AGE_MS);
      for (const o of orphaned) openBatch(root, o.id).requestCancel({ reason: "gc-orphans" });
      return send({ type: "ok", cancelled: orphaned.map((o) => o.id) }, true);
    }
    if (req.op === "cancel") {
      const b = openBatch(root, req.id);
      if (!b.exists()) throw new Error(`no batch ${req.id} in ${root}`);
      if (!hosted.has(req.id) && b.readReport()) return send({ type: "ok", cancelled: false, finished: true }, true);
      b.requestCancel({ reason: "operator", stopRemote: req.stopRemote === true });
      return send({ type: "ok", cancelled: true, hosted: hosted.has(req.id) }, true);
    }
    const sub = (m) => send(m, m.type === "done" || m.type === "error");
    if (req.op === "submit") {
      const ent = await host({ argv: req.argv ?? [], cwd: req.cwd ?? process.cwd(), env: req.env ?? {} }, sub);
      return send({ type: "batch", id: ent.id, dir: ent.dir });
    }
    if (req.op === "attach") {
      if (req.resume) { const rb = openBatch(root, req.id); if (rb.exists()) rb.clearCancel(); } // #4592: the operator's resume continues a cancelled batch the daemon still hosts
      if (req.resume && hosted.has(req.id) && !starting.has(req.id)) { // #7010: the operator's resume takes over from a dead runner
        const rb = openBatch(root, req.id);
        if (rb.store.runnerDead()) { log(`schedd: re-hosting batch ${req.id} (--resume; its runner claim names a dead process)`); await rehostBatch(req.id, deadRunner(rb), rb); }
      }
      if (!hosted.has(req.id) && starting.has(req.id)) await bound(starting.get(req.id), `batch ${req.id}`).catch((e) => { if (/did not start within/.test(e?.message)) throw e; });
      const live = hosted.get(req.id);
      if (live) {
        // Synchronous read + subscribe: no row is lost or doubled between the replay and the live stream.
        for (const row of timed(`attach-replay ${req.id}`, () => openBatch(root, req.id).readLog())) send({ type: "row", row, replay: true });
        live.subs.add(sub);
        return send({ type: "batch", id: live.id, dir: live.dir });
      }
      const b = openBatch(root, req.id);
      if (!b.exists()) throw new Error(`no batch ${req.id} in ${root}`);
      const rep = b.readReport();
      if (rep && !(rep.rows ?? []).some((r) => r.outcome === "held") && !b.unrunAdds().length && !b.unrunRequeues().length) {
        return send({ type: "done", replay: true, result: { rows: rep.rows ?? [], crossLane: rep.crossLane ?? [], batch: b.id, ok: !!rep.ok }, report: rep.report ?? null }, true);
      }
      const ent = await hostBounded({ argv: ["--resume", req.id], cwd: process.cwd(), env: {} }, sub, `batch ${req.id}`);
      return send({ type: "batch", id: ent.id, dir: ent.dir });
    }
    throw new Error(`unknown op ${JSON.stringify(req.op)}`);
  };

  const server = createServer((conn) => {
    conns.add(conn);
    touch();
    let buf = "", seen = false, ended = false;
    const send = (m, last = false) => {
      if (ended || conn.destroyed) return;
      conn.write(JSON.stringify(m) + "\n");
      if (last) { ended = true; conn.end(); }
    };
    conn.on("error", () => { /* a client went away */ });
    conn.on("close", () => { conns.delete(conn); ended = true; touch(); });
    conn.on("data", (d) => {
      if (seen) return;
      buf += d;
      const i = buf.indexOf("\n");
      if (i < 0) return;
      seen = true;
      let req;
      try { req = JSON.parse(buf.slice(0, i)); } catch { return send({ type: "error", message: "bad request" }, true); }
      handle(req, send).catch((e) => send({ type: "error", message: e?.message ?? String(e) }, true));
    });
  });
  await new Promise((res, rej) => { server.once("error", rej); server.listen(p.sock, () => { server.off("error", rej); res(); }); });
  log(`schedd: pid ${pid} listening on ${p.sock}`);
  // #4780: a heartbeat from the event loop itself; a starved or wedged loop stops it and the watchdog restarts the daemon.
  const beat = () => { lastTick = Date.now(); try { writeHeartbeat({ dir, pid, now: () => lastTick }); } catch { /* a full disk must not stop the daemon */ } };
  beat();
  const beatTimer = setInterval(beat, HEARTBEAT_MS);
  beatTimer.unref?.();

  const closed = new Promise((r) => { resolveClosed = r; });
  const close = () => {
    if (closing) return closing;
    clearInterval(idleTimer);
    clearInterval(lockTimer);
    clearInterval(lagTimer);
    clearInterval(stallTimer);
    clearInterval(beatTimer);
    for (const t of rehostTimers) clearTimeout(t);
    if (dueTimer) clearInterval(dueTimer);
    for (const c of conns) c.destroy();
    try { const n = killChildren?.(); if (n) log(`schedd: killed ${n} child process(es) of its own`); } catch { /* best effort */ } // #5531: lanes survive, the daemon's own gh/script children do not
    const stopping = [...runs.keys()];
    for (const ac of runs.values()) ac.abort();
    let timer;
    // #4454: the lock goes only once every hosted batch loop has stopped (or `stopMs` passed: the caller exits regardless)
    const stopped = stopping.length ? Promise.race([Promise.allSettled(stopping).then(() => true), new Promise((r) => { timer = setTimeout(() => r(false), stopMs); })])
      .then((ok) => { clearTimeout(timer); if (!ok) log(`schedd: ${runs.size} batch(es) did not stop within ${stopMs} ms`); }) : Promise.resolve();
    // A lost lock: the socket path may be the successor's, and closing the server unlinks it (libuv), so leave it unref'd.
    const serverClosed = keepSock ? Promise.resolve(server.unref()) : new Promise((r) => server.close(() => r()));
    closing = Promise.all([serverClosed, stopped]).then(() => {
      try { if (parseInt(readFileSync(p.lock, "utf8"), 10) === pid) rmSync(p.lock, { force: true }); } catch { /* gone */ }
      if (!keepSock && process.platform !== "win32") rmSync(p.sock, { force: true });
      if (!keepSock) clearHeartbeat(dir);
      resolveClosed();
    });
    return closing;
  };
  // #5966: a self-initiated stop (version handover, stall recovery). Under a systemd unit the process exits non-zero after a bounded
  // drain so `Restart=` starts the successor (a hard bound fires even if close() hangs; path-scoped, see selfStop, #5983); without a unit it starts the successor and
  // waits for it to listen, retrying once, then exits non-zero instead of lingering as an unreachable zombie.
  const defaultProbe = () => new Promise((r) => {
    if (process.platform === "win32") return r(true);
    const c = createConnection(p.sock);
    c.once("connect", () => { c.destroy(); r(true); });
    c.once("error", () => r(false));
  });
  const probeFn = probe !== undefined ? probe : respawn === undefined ? defaultProbe : null;
  const waitListening = async () => {
    const end = Date.now() + successorMs;
    for (;;) {
      try { if (await probeFn()) return true; } catch { /* not yet */ }
      if (Date.now() >= end) return false;
      await new Promise((r) => setTimeout(r, successorPollMs));
    }
  };
  let selfStopping = null;
  const selfStop = () => (selfStopping ??= (async () => {
    stopCode = 1;
    const underUnit = ["active", "activating"].includes(unit());
    let hard;
    // Path-scoped bound: under a unit it covers the whole stop (close only); unitless it covers close(), then a last-resort bound
    // outlasts the two successor waits and the re-host (a flat hardExitMs equals the sum of those phases and would exit unhosted).
    const arm = (ms, what) => { if (!exit) return undefined; const t = setTimeout(() => { log(`schedd: ${what} did not finish within ${ms} ms, exiting`); exit(1); }, ms); t.unref?.(); return t; };
    hard = arm(hardExitMs, "stop");
    try {
      await close();
      if (!underUnit && exit) { clearTimeout(hard); hard = arm(2 * successorMs + 2 * successorPollMs + hardExitMs, "successor handover"); }
      const spawnOnce = () => { try { respawnFn?.(); } catch (e) { log(`schedd: respawn failed: ${e?.message ?? e}`); } };
      spawnOnce();
      if (probeFn && !underUnit) {
        let ok = await waitListening();
        if (!ok) { log("schedd: successor not listening; retrying"); spawnOnce(); ok = await waitListening(); }
        if (!ok) {
          // R1 (#5966): no successor came up: keep hosting by resuming the batches in this process (the lock is free again)
          log(`schedd: no successor listening after ${successorMs} ms; hosting the batches again`);
          try { rehosted = await (rehost !== undefined ? rehost() : startDaemon({ ...startOpts })); } catch (e) { log(`schedd: re-host failed: ${e?.message ?? e}`); }
          if (rehosted?.running) { clearTimeout(hard); return; }
          rehosted = null;
          log("schedd: could not host again; exiting non-zero");
        }
      }
    } catch (e) { log(`schedd: stop failed: ${e?.message ?? e}`); }
    clearTimeout(hard);
    if (exit) exit(1);
  })());
  idleTimer = setInterval(() => {
    if (!hosted.size && !conns.size && Date.now() - lastActive >= idleMs) { log("schedd: idle, exiting"); close(); }
  }, Math.min(idleMs, 30_000));
  idleTimer.unref?.();
  // #5204: the version this daemon runs; an install that moves under it hands over on the next tick.
  const versionOf = () => { try { return timed("installedVersion", () => installedVersion?.() ?? null); } catch { return null; } };
  const loadedVersion = versionOf();
  let movedAt = null, deferLogged = -1;
  // #6282: remote (pool) lanes live in the hosted batches' saved state (`running[n].remote`); unreadable state counts as none (fail-open to the old handover).
  const remoteLaneCount = () => {
    try {
      if (liveRemote) return Number(liveRemote()) || 0;
      let n = 0;
      for (const id of [...hosted.keys(), ...starting.keys()]) { try { n += runningSplit(openBatch(root, id).store.peek(), null).remote; } catch { /* a half-written batch */ } }
      return n;
    } catch { return 0; }
  };
  // #4503: a daemon whose lock or socket was taken stops (its batches stay resumable) instead of running unreachable.
  lockTimer = setInterval(() => {
    if (closing) return;
    const now = loadedVersion ? versionOf() : null;
    if (now && now !== loadedVersion) {
      // #6282: a re-exec is safe for remote lanes only through adoption; until then it waits for the live ones to end (bounded), and says which it did.
      const live = remoteLaneCount();
      movedAt ??= Date.now();
      if (live > 0 && Date.now() - movedAt < upgradeDeferMs) {
        if (deferLogged !== live) { deferLogged = live; log(`schedd: install moved v${loadedVersion} → v${now}; deferring the re-exec while ${live} remote lane(s) are live (re-checked every tick, at most ${Math.round(upgradeDeferMs / 60000)} min)`); }
        return;
      }
      log(`schedd: install moved v${loadedVersion} → v${now}; handing over${live > 0 ? ` with adoption of ${live} live remote lane(s) (defer window over)` : ""}`);
      selfStop();
      return;
    }
    let owner = NaN;
    try { owner = parseInt(readFileSync(p.lock, "utf8"), 10); } catch { /* gone */ }
    if (owner !== pid) { keepSock = true; log(`schedd: lost lock (owner ${Number.isInteger(owner) ? `pid ${owner}` : "none"}), exiting`); close(); }
    else if (process.platform !== "win32" && !existsSync(p.sock)) { log(`schedd: lost socket ${p.sock}, exiting`); stopCode = 1; close(); }
  }, lockCheckMs);
  lockTimer.unref?.();
  // #4775: an event loop starved by host load leaves sockets unanswered and children unreaped; leave a trace of it.
  let lagAt = Date.now(), lagLogged = 0;
  lagTimer = setInterval(() => {
    const now = Date.now(), lag = now - lagAt - 1000;
    lagAt = now;
    if (lag >= lagMs && now - lagLogged >= 60_000) { lagLogged = now; log(`schedd: event loop stalled ${Math.round(lag / 1000)}s (host overloaded?; last phase: ${lastPhase.name}, started ${Math.round((now - lastPhase.at) / 1000)}s ago${((a) => (a ? `; slow sync steps: ${a}` : ""))(spanLog.attribute(now - lag - 1000, now))})`); }
  }, 1000);
  lagTimer.unref?.();
  // #5314: a batch with ready issues, free lanes and no dispatch for `stallMin` is re-hosted once per ready set, else one needs-you
  // alert is recorded (health.json, status, sched show); every batch also gets its first-hour report once, without operator action.
  const rehostedStall = new Map();
  // #5806: a hosted batch whose runner is alive but makes no progress (a wedged setup read, a hung child) is recovered per batch (#6471).
  let watching = false;
  const watchBatches = async () => {
    if (closing || watching) return;
    watching = true;
    phase("watch");
    try { await watchPass(); } finally { watching = false; phase("idle"); }
  };
  // #5987: per-pass efficiency ledger + SLO filing (default-off) + one introspect run at batch end. Advisory: every failure is swallowed.
  const sloGhDefault = (args) => new Promise((ok, no) => { import("node:child_process").then(({ execFile }) => execFile("gh", args, { timeout: 30000 }, (e, out) => (e ? no(e) : ok(String(out))))); });
  async function efficiencyTick(b, plan, state, { now, reported, cancelled }) {
    try {
      if (cancelled || !state) return;
      const repoCwd = plan.cwd ?? process.cwd();
      let cfg;
      try { cfg = parseSloConfig(parseForgeYaml(readFileSync(join(repoCwd, "forge.yaml"), "utf8"))); } catch { cfg = parseSloConfig({}); }
      const ceiling = b.readParallel() ?? Number(state.parallel ?? plan.parallel) ?? 0, running = Object.keys(state.running ?? {}).length;
      const sample = reported ? null : { t: now, running, ceiling: Number.isFinite(ceiling) ? ceiling : running, ready: (state.pending ?? []).length, ...((c) => (c ? { cause: c } : {}))(b.readPause?.() ? "auth-pause" : idleCause(timed(`readLog ${b.id ?? ""}`, () => b.readLog()), now) ?? (b.readHeld().length ? "hold" : undefined)) };
      const r = await ledgerPass({ batch: b, sample, cfg, gh: sloGh ?? sloGhDefault, now, repo: plan.repo ?? null, operator: operatorEvents(b.dir), compute: computeEfficiency, readEff: readEfficiency, writeEff: writeEfficiency, reportPath: cfg.fileIssues ? introspectReportPath(repoCwd) : null });
      if (r?.actions?.length) log(`schedd: slo ${r.actions.map((a) => `${a.op} ${a.sig} #${a.issue}`).join(", ")}`);
      const mark = join(b.dir, "introspect.json");
      if (reported && cfg.fileIssues && !existsSync(mark)) {
        writeEfficiency(b.dir, { ...r.eff, introspect: { at: new Date(now).toISOString() } });
        writeFileSync(mark, JSON.stringify({ at: new Date(now).toISOString() }) + "\n", { mode: 0o600 });
        (introspect ?? ((id, cwd) => spawn(process.execPath, [join(fileURLToPath(new URL("..", import.meta.url)), "introspect-schedule.mjs"), "--run"], { cwd, stdio: "ignore", detached: true, windowsHide: true }).unref()))(b.id, repoCwd);
      }
    } catch { /* advisory */ }
  }
  async function watchPass() {
    const now = Date.now();
    for (const id of listBatches(root)) {
      await yieldLoop(); // #5531: one batch per loop turn, so status and dispatch are never starved by a long history
      phase(`watch ${id}`); // #6677
      if (closing) return;
      try {
        const b = openBatch(root, id), plan = b.readPlan();
        if (!plan?.daemon) continue;
        const created = Date.parse(plan.created ?? "");
        if (b.isTerminal() && (!Number.isFinite(created) || now - created >= 24 * 3600_000)) continue; // nothing left to report or re-host
        const reported = !!b.readReport(), cancelled = !!b.readCancel(), state = b.store.peek(), isHosted = hosted.has(id) || starting.has(id);
        await efficiencyTick(b, plan, state, { now, reported, cancelled }); // #5987: advisory; never throws, never changes dispatch
        // #6197: an add/requeue left unconsumed past UNRUN_STALE_MS is a stall of its own: re-host an unhosted batch (reported ones too,
        // even when rehostUnrun's one-shot signature already fired; at most once per window), alert on a hosted one that is not draining.
        // #7010: hosted here while the claim names a dead runner (the previous schedd was still exiting when this one resumed the batch)
        if (!cancelled && hosted.has(id) && !starting.has(id) && b.store.runnerDead() && now - (rehostAt.get(id) ?? 0) >= stallMin * 60_000) {
          rehostAt.set(id, now);
          log(`schedd: re-hosting batch ${id} (its runner claim names a dead process)`);
          await rehostBatch(id, deadRunner(b), b);
          continue;
        }
        const unrunAge = !cancelled ? b.unrunInputAgeMs(now) : null;
        let unrunAlerted = false; // #6696: an unconsumed-input alert standing this tick must not be cleared by the same tick's no-stall branch
        if (unrunAge !== null && unrunAge > unrunStaleMs) {
          const st = b.store.load();
          if (!(st?.breaker && !st.breaker.transport && !st.breaker.environmental)) {
            const adds = b.unrunAdds(), reqs = b.unrunRequeues().map((e) => e.issue ?? e), what = [...adds, ...reqs].map((n) => `#${n}`).join(", ");
            if (!isHosted) {
              if (now - (unrunRehostAt.get(id) ?? 0) >= unrunStaleMs) {
                unrunRehostAt.set(id, now);
                log(`schedd: re-hosting batch ${id} (unconsumed add/requeue ${what} for ${Math.round(unrunAge / 1000)}s)`);
                const started = host({ argv: ["--resume", id], cwd: process.cwd(), env: {}, keepBreaker: true });
                starting.set(id, started);
                started.catch((e) => log(`schedd: re-host ${id} failed: ${e?.message ?? e}`)).finally(() => starting.delete(id));
              }
              continue;
            }
            unrunAlerted = true;
            if (recordStallAlert(b, { ready: [...adds, ...reqs], code: "unconsumed-input", detail: `add/requeue ${what} unconsumed for ${Math.round(unrunAge / 1000)}s` })) log(`schedd: batch ${id} needs you: unconsumed add/requeue ${what}`);
          }
        }
        const stallOpts = { held: b.readHeld(), paused: b.readPause?.() ?? null, parallel: b.readParallel(), hosted: isHosted, lastProgressMs: b.lastDispatchClockMs(), now, windowMin: stallMin, cancelled, reported, lanesAliveMs: lanesAlive(b, state) };
        let stall = evaluateDispatchStall(state, stallOpts);
        if (stall && preflight) { // #5745: name the preflight gate holding admission (advisory; dispatch decisions are unchanged)
          let gates = [];
          try { gates = ((await preflight()) ?? []).filter((f) => f && f.ok !== true && f.code).map((f) => ({ code: f.code, detail: f.detail })); } catch { gates = []; }
          if (gates.length) stall = evaluateDispatchStall(state, { ...stallOpts, gates }) ?? stall;
        }
        if (Number.isFinite(created) && (reported || now - created >= FIRST_HOUR_MIN * 60_000) && !existsSync(join(b.dir, FIRST_HOUR_FILE)) && now - created < 24 * 3600_000) {
          if (writeFirstHour(b, firstHourReport(state, { batchId: id, now, held: b.readHeld(), holdInfo: b.readHoldInfo?.() ?? null, paused: b.readPause?.() ?? null, stall }))) log(`schedd: first-hour report written for batch ${id}`);
        }
        const sig = stall ? stall.ready.join(",") : "";
        const last = b.lastProgressMs();
        if (!isHosted && !cancelled && !reported && state?.pending?.length && last !== null && now - last > abandonMs && (!stall || rehostedStall.get(id) === sig || readHealth(b.dir)?.stallRecovery?.sig === sig)) {
          b.requestCancel({ reason: "abandoned" }); // #5531: idle past N days and not re-hostable: marked once (the cancel file ends the scan for it)
          lateReport.abandoned.push(id);
          log(`schedd: batch ${id} abandoned (not hosted, ${state.pending.length} pending, no progress for ${Math.round((now - last) / 86400_000)} days)`);
          continue;
        }
        if (!stall) { if (!unrunAlerted && clearStaleStall(b, { now })) log(`schedd: batch ${id} STALL CLEARED`); continue; } // #5938: re-evaluated every tick; a stored stall that no longer holds is cleared
        // #5806: the batch env is probed first (a PATH without gh/git/node stalls every resume the same way); the first stall of a
        // ready set is recovered once (health.json stallRecovery survives a daemon restart), a repeat alerts with the probed cause.
        let probe = null;
        try { probe = plan.env ? probeEnv(mergeEnv(process.env, plan.env)) : null; } catch { probe = null; }
        const decision = decideStallAction(stall, { recovery: readHealth(b.dir)?.stallRecovery ?? null, probe, hosted: isHosted, now, windowMin: stallMin, rehostGapMin });
        if (decision.action === "wait" && decision.capped && capLogged.get(id) !== sig) { capLogged.set(id, sig); log(`schedd: batch ${id} stall-recovery skipped: ${decision.cause}`); } // #6572: one line per capped ready set
        if (decision.action === "wait") continue; // #6082: a capacity wait or a recovery still inside its backoff
        if (decision.action === "alert") {
          if (recordStallAlert(b, stall, { cause: decision.cause })) log(`schedd: batch ${id} needs you: ${stall.detail}${decision.cause ? `; probed: ${decision.cause}` : ""}`);
          continue;
        }
        // #5806: a runner this daemon (re)started less than a window ago is not restarted yet (its first save may still be due)
        if (decision.action === "rehost" && now - (hosted.get(id)?.since ?? now) < stallMin * 60_000) continue;
        if (decision.action === "rehost" && now - (rehostAt.get(id) ?? 0) < stallMin * 60_000) continue;
        if (decision.action === "rehost") rehostAt.set(id, now);
        rehostedStall.set(id, sig);
        const diagnosis = diagnoseIdleAdmission(state, { stall, hostedSinceMs: hosted.get(id)?.since ?? null, now, lanesAliveMs: stallOpts.lanesAliveMs });
        log(`schedd: ${recordStallRecovery(b, stall, { action: decision.action, sig, diagnosis })}`);
        if (decision.action === "rehost") { rehostBatch(id, stall, b).catch((e) => log(`schedd: re-host ${id} failed: ${e?.message ?? e}`)); continue; }
        log(`schedd: re-hosting batch ${id} (${stall.detail})`);
        if (last !== null && now - last > abandonMs) lateReport.rehosted.push(id); // #5531
        const started = host({ argv: ["--resume", id], cwd: process.cwd(), env: {}, keepBreaker: true });
        starting.set(id, started);
        started.catch((e) => { log(`schedd: re-host ${id} failed: ${e?.message ?? e}`); recordStallAlert(b, stall, { cause: `resume failed: ${String(e?.message ?? e).slice(0, 300)}` }); }).finally(() => starting.delete(id));
      } catch { /* advisory: one unreadable batch never stops the watchdog */ }
    }
  }
  stallTimer = setInterval(() => { watchBatches().catch(() => {}); }, stallCheckMs);
  stallTimer.unref?.();

  // #4627: windowed post-deploy checks. One run at a time; a failure is logged and never stops the daemon.
  let dueRunning = false;
  dueTimer = due ? setInterval(async () => {
    if (closing || dueRunning) return;
    dueRunning = true;
    try { await due(); } catch (e) { log(`schedd: due run failed: ${e?.message ?? e}`); } finally { dueRunning = false; }
  }, dueMs) : null;
  dueTimer?.unref?.();

  // #4866: lane preflight at daemon start: each failing check is logged once with its typed code (batches re-check on every admission pass).
  // Not awaited: gh and pool pings are slow, and startup (resume, socket) must not wait on them.
  if (preflight) Promise.resolve().then(preflight).then((fails) => { for (const f of fails ?? []) log(`schedd: ${f.code}: ${f.detail}`); }).catch(() => { /* advisory */ });

  // #4787: plans written before secrets were dropped still hold token values; scrub them on start.
  for (const id of listBatches(root)) { try { const n = openBatch(root, id).scrubPlan(); if (n.length) log(`schedd: scrubbed ${n.join(", ")} from batch ${id}`); } catch { /* advisory */ } }

  // Daemon restart: resume every daemon-hosted batch that never wrote its report; live lanes are re-adopted.
  if (resumeOnStart) {
    for (const id of listBatches(root)) {
      const b = openBatch(root, id);
      if (!b.readPlan()?.daemon || b.readReport()) continue;
      log(`schedd: resuming batch ${id}`);
      const started = host({ argv: ["--resume", id], cwd: process.cwd(), env: {}, keepBreaker: true });
      starting.set(id, started);
      const stall = setTimeout(() => log(`schedd: batch ${id} has not started after ${admitMs} ms (still resuming; other batches are served)`), admitMs);
      stall.unref?.();
      started.finally(() => clearTimeout(stall)).catch(() => {});
      started.catch((e) => log(`schedd: resume ${id} failed: ${e?.message ?? e}`)).finally(() => starting.delete(id));
    }
  }
  return { running: true, pid, sock: p.sock, close: () => (rehosted ? rehosted.close() : close()), closed, stopCode: () => stopCode, rehosted: () => rehosted, settled: () => selfStopping ?? closed };
}

/** #5204: `version` of the package.json of this install (../../package.json), null when it cannot be read. */
export function readInstalledVersion({ file = fileURLToPath(new URL("../../package.json", import.meta.url)) } = {}) {
  try { return String(JSON.parse(readFileSync(file, "utf8")).version ?? "") || null; } catch { return null; }
}

/**
 * #4454: on SIGTERM/SIGINT/SIGHUP stop the daemon (`close()`: batch loops first, then lock and socket), then exit 128+signo,
 * once; an uncaught exception or unhandled rejection does the same and exits 1. #4503: each logs its reason first, and the
 * process `exit` logs `schedd: exited (code N)`.
 */
export function exitOnSignals(d, { on = (s, f) => (s.startsWith("SIG") || s === "exit" ? process.once(s, f) : process.on(s, f)),
  exit = (c) => process.exit(c), log = (m) => console.log(m), signals = ["SIGTERM", "SIGINT", "SIGHUP"] } = {}) {
  const SIGNO = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };
  let fired = false;
  const stop = async (reason, code, detail = null) => {
    if (fired) return;
    fired = true;
    log(`schedd: exiting (${reason})`);
    if (detail) log(detail);
    try { await d.close(); } catch { /* exit anyway */ }
    exit(code);
  };
  for (const sig of signals) on(sig, () => stop(sig, 128 + (SIGNO[sig] ?? 0)));
  on("uncaughtException", (e) => stop(`uncaught: ${String(e?.message ?? e).split("\n")[0]}`, 1, e?.stack ?? null));
  on("unhandledRejection", (e) => stop(`unhandled rejection: ${String(e?.message ?? e).split("\n")[0]}`, 1, e?.stack ?? null));
  on("exit", (code) => log(`schedd: exited (code ${code})`));
}

/**
 * #4775: state of the systemd-user unit (`active`, `activating`, `inactive`, ...), or null when no unit is installed or
 * systemd is not usable here (then a client may spawn the daemon itself).
 */
export function unitState({ unitFile = join(homedir(), ".config", "systemd", "user", `${UNIT}.service`), exists = existsSync, run = execFileSync } = {}) {
  if (!exists(unitFile)) return null;
  try { return String(run("systemctl", ["--user", "is-active", UNIT], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] })).trim() || null; }
  catch (e) { return e?.code === "ENOENT" || e?.killed ? null : String(e?.stdout ?? "").trim() || null; } // is-active exits 3 and prints the state when not active
}

/** Start the installed unit (best effort: the connect retry reports a failure). */
export function startUnit({ run = execFileSync } = {}) {
  try { run("systemctl", ["--user", "start", "--no-block", UNIT], { timeout: 5000, stdio: "ignore" }); } catch { /* reported by the connect retry */ }
}

/** Restart the installed unit (best effort); `start` is a no-op on an active unit with no daemon (#5966). */
export function restartUnit({ run = execFileSync } = {}) {
  try { run("systemctl", ["--user", "restart", "--no-block", UNIT], { timeout: 5000, stdio: "ignore" }); } catch { /* the next watchdog run alerts again */ }
}

/**
 * Connect to the daemon. When nobody listens it is started: a systemd-managed instance (`unitState()` active, activating
 * or reloading: restarting) is waited for and never raced by a second daemon, an installed but stopped unit is started
 * (`startUnit()`), and only without a unit does `spawnDaemon()` run (#4775). `spawnDaemon: null` never starts anything.
 * @returns {Promise<import("node:net").Socket>}
 */
export async function connectDaemon({ dir = schedDir(), spawnDaemon = defaultSpawn, waitMs = 10_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  unit = unitState, start = startUnit } = {}) {
  const { sock } = scheddPaths(dir);
  const tryConnect = () => new Promise((res, rej) => {
    const c = createConnection(sock);
    c.once("connect", () => { c.off("error", rej); res(c); });
    c.once("error", rej);
  });
  try { return await tryConnect(); } catch (e) { if (!["ENOENT", "ECONNREFUSED"].includes(e?.code) || !spawnDaemon) throw e; }
  const state = unit();
  if (state === null) spawnDaemon({ dir });
  else if (!["active", "activating", "reloading"].includes(state)) start();
  const end = Date.now() + waitMs;
  for (;;) {
    await sleep(100);
    try { return await tryConnect(); } catch (e) { if (Date.now() > end) throw new Error(`schedd did not start within ${waitMs} ms (see ${scheddPaths(dir).log}): ${e?.message ?? e}`); }
  }
}

export const SCHEDD_SCRIPT = fileURLToPath(new URL("../forgedock.mjs", import.meta.url));

/** `forgedock schedd` in its own session, output to `schedd.log`. */
export function defaultSpawn({ dir = schedDir(), script = SCHEDD_SCRIPT, env = process.env } = {}) {
  mkdirSync(dir, { recursive: true });
  const out = openSync(scheddPaths(dir).log, "a");
  try {
    const child = spawn(process.execPath, [script, "schedd"], { env, detached: true, windowsHide: true, stdio: ["ignore", out, out] });
    child.on?.("error", () => { /* the connect retry reports it */ });
    child.unref?.();
  } finally { closeSync(out); }
}

/**
 * Send one request and feed every reply to `onMsg`. Resolves with the last message (`done`, `ok`, `status`), rejects on
 * `error` or when the daemon closes the stream first.
 */
export function request(sock, msg, onMsg = () => {}, { timeoutMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    let buf = "", last = null, settled = false, timer = null;
    const finish = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); fn(v); } };
    // #4775: a bound for one-shot requests; a stalled daemon answers an error instead of hanging the caller (streams pass none)
    if (timeoutMs > 0) timer = setTimeout(() => { sock.destroy(); finish(reject, Object.assign(new Error(`schedd did not answer within ${Math.round(timeoutMs / 1000)}s (not responding)`), { code: "schedd.timeout" })); }, timeoutMs);
    sock.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line) continue;
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        last = m;
        if (m.type === "error") return finish(reject, new Error(m.message));
        onMsg(m);
        if (["done", "ok", "status"].includes(m.type)) { sock.end(); return finish(resolve, m); }
      }
    });
    sock.on("error", (e) => finish(reject, e));
    sock.on("close", () => finish(reject, Object.assign(new Error("schedd closed the connection before the batch finished"), { last })));
    sock.write(JSON.stringify(msg) + "\n");
  });
}

export const scheddExists = (dir = schedDir()) => existsSync(process.platform === "win32" ? scheddPaths(dir).lock : scheddPaths(dir).sock);
