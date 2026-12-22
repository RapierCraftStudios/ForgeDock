// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Durable batch state and detached lanes for `forgedock orchestrate` (#4121).
 *
 * A batch lives in `~/.forge/batches/<id>/` (or `FORGEDOCK_BATCH_DIR`): `plan.json` (the command), `state.json` (the
 * scheduler state, rewritten after every transition), `log.jsonl` (one line per lane update), `parallel` (live K),
 * `add` (issues added to the batch by `--add`, #4408: a cumulative JSON set the runner re-reads every pass),
 * `requeue` (`--requeue`, #4550: a cumulative JSON list of `{issue, reason, by, at}` the runner applies once each, moving a terminal issue back to pending),
 * `hold` (issues held by `--hold`, #4592: a cumulative JSON set; the runner admits none of them until `--release` or a `--resume` names them),
 * `cancel` (`{at, reason}` written by `--cancel`, #4376: the runner stops admitting and stops its local lanes; a resume clears it),
 * `lanes/<issue>.{json,log}` (each lane's result and output) and `report.json` (the final rows and printed report, written
 * when the scheduler loop returns; `forgedock orchestrate --resume` on a finished batch replays it, #4192). Every write is tmp + fsync + rename, and the root must be
 * on disk, never tmpfs. A lane is its own session (`setsid` through `detached`), so killing the dispatcher leaves it
 * running; a resumed dispatcher re-attaches to it by pid, checking `/proc/<pid>/cmdline` against its result path. These
 * detached lanes are the `local` execution (#4253); `execution.mjs` is the sandbox-provider seam for remote lanes.
 */
import { appendFileSync, chmodSync, closeSync, existsSync, fchmodSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { humanCode } from "./reconcile.mjs";
import { sanitizeOverride, validateExecutionPatch } from "./live-execution.mjs";

export const RAM_FS = new Set(["tmpfs", "ramfs"]);
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function batchRoot(env = process.env) {
  return env.FORGEDOCK_BATCH_DIR || join(homedir(), ".forge", "batches");
}

/** `[{mount, type}]` from /proc/self/mounts; empty when unreadable (non-Linux). */
export function readMounts(file = "/proc/self/mounts") {
  try {
    return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => {
      const [, mount, type] = l.split(" ");
      return { mount: mount.replace(/\\(\d{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8))), type };
    });
  } catch { return []; }
}

/** Filesystem type of the mount that holds `path` (longest mount-point prefix); null when unknown. */
export function fsTypeOf(path, mounts = readMounts()) {
  const p = resolve(path);
  let best = null;
  for (const m of mounts) {
    const under = m.mount === "/" || p === m.mount || p.startsWith(m.mount.endsWith(sep) ? m.mount : m.mount + sep);
    if (under && (!best || m.mount.length > best.mount.length)) best = m;
  }
  return best?.type ?? null;
}

/** Throws when `path` is on a RAM filesystem: a full tmpfs truncated an earlier state file to 0 bytes. */
export function assertDiskPath(path, mounts = readMounts()) {
  const type = fsTypeOf(path, mounts);
  if (RAM_FS.has(type)) throw new Error(`batch state must be on disk, but ${path} is on ${type}; set FORGEDOCK_BATCH_DIR to a disk path`);
}

/**
 * Write `data` to `file` atomically: a reader sees the old or the new content, never a truncated file.
 * `private` creates the file 0600 and its directory 0700 (batch state can hold pinned secrets, #4751).
 */
export function writeAtomic(file, data, { private: priv = false } = {}) {
  const dir = dirname(file);
  mkdirSync(dir, priv ? { recursive: true, mode: 0o700 } : { recursive: true });
  if (priv) chmodSync(dir, 0o700);
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = priv ? openSync(tmp, "w", 0o600) : openSync(tmp, "w");
  try { if (priv) fchmodSync(fd, 0o600); writeSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, file);
}

/** Env names whose values never reach batch state (#4787): tokens, keys, secrets and passwords. */
export const SECRET_ENV = /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|PRIVATE_?KEY|(^|_)KEY$)/i;

/** @returns {{env: object, names: string[]}} `env` without secret-named keys, and the dropped names (never values). */
export function scrubEnv(env) {
  if (!env || typeof env !== "object") return { env, names: [] };
  const names = Object.keys(env).filter((k) => SECRET_ENV.test(k)).sort();
  return { env: names.length ? Object.fromEntries(Object.entries(env).filter(([k]) => !SECRET_ENV.test(k))) : env, names };
}

/** #5805: stable fingerprint of a batch's pinned env (plan.json `env`, set by --set-env); a change re-admits engine/env holds. */
export function envFingerprint(env) {
  const e = env && typeof env === "object" ? env : {};
  const text = JSON.stringify(Object.keys(e).sort().map((k) => [k, String(e[k])]));
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
/** #5531: parses done by the cached reader (tests assert a scan parses each batch state once). */
export const scanStats = { parses: 0 };
const jsonCache = new Map();
/** #5531: `readJson` keyed by the file's mtime, size and inode (atomic writes change the inode); callers must treat the value as read-only. */
const readJsonCached = (file) => {
  let st;
  try { st = statSync(file); } catch { jsonCache.delete(file); return null; }
  const key = `${st.mtimeMs}:${st.size}:${st.ino}`, hit = jsonCache.get(file);
  if (hit?.key === key) return hit.value;
  const value = readJson(file);
  scanStats.parses++;
  if (jsonCache.size > 4096) jsonCache.clear();
  jsonCache.set(file, { key, value });
  return value;
};

const readAdded = (file) => {
  const v = readJson(file);
  return Array.isArray(v) ? [...new Set(v.filter((n) => Number.isSafeInteger(n) && n > 0))].sort((a, b) => a - b) : [];
};

/** `outcome`s `--requeue` may move back to pending (#4550); #5168: a final `engine-error` too (the runner clears its engine-error count); #5162: `held` rows too. */
/** #6633: a reopened issue (its row says `merged`) or an open one the batch holds no row for and nothing will run: `--requeue` re-admits it (the CLI checks it is open). */
export const reopenable = (st, n) => st.results?.[n]?.outcome === "merged" || (st.results?.[n] === undefined && !(st.pending ?? []).includes(n) && !(st.running && Object.hasOwn(st.running, String(n))));
export const REQUEUABLE = (outcome) => ["needs-human", "engine-error", "held", "invalid", "skipped", "ci-pending", "pr-ready", "budget-exceeded", "lane-refused", "deferred"].includes(outcome) || /^dependency-/.test(String(outcome));
/** Key of one requeue entry; the runner records the applied keys in state.json `requeueApplied`. */
/** #5832: the `{dependency, branch, sha}` a stacked build of `issue` was admitted on (batch state `stacked`), or null. Rows carry `stacked`/`stackedOn`. */
/**
 * #6008: sandboxes kept for adopt (issue, since, age, phase). `state.kept` records them as the lane returned them; a running
 * remote record (handle) of a batch whose dispatcher is gone (`live` false) is a kept sandbox too. Newest listing order: by issue.
 */
export function keptSandboxes(state, { now = Date.now(), live = false } = {}) {
  const out = new Map();
  for (const [k, v] of Object.entries(state?.kept ?? {})) {
    const issue = Number(k); if (!Number.isSafeInteger(issue) || !v) continue;
    out.set(issue, { issue, since: v.since ?? null, phase: v.phase ?? null, ...(v.id ? { id: v.id } : {}) });
  }
  if (!live) for (const [k, rec] of Object.entries(state?.running ?? {})) {
    const issue = Number(k);
    if (!Number.isSafeInteger(issue) || out.has(issue) || !(rec?.handle || rec?.remote)) continue;
    out.set(issue, { issue, since: rec.startedAt ?? null, phase: rec.phase ?? null, ...(rec.handle?.id ? { id: rec.handle.id } : {}) });
  }
  return [...out.values()].sort((a, b) => a.issue - b.issue).map((e) => ({ ...e, ageMs: (() => { const t = typeof e.since === "number" ? e.since : Date.parse(e.since); return Number.isFinite(t) ? Math.max(0, now - t) : null; })() }));
}
export const stackedOnOf = (state, issue) => state?.stacked?.[issue] ?? null;

export const requeueKey = (e) => `${e.issue}@${e.at}`;

const readRequeueFile = (file) => {
  const v = readJson(file);
  return Array.isArray(v) ? v.filter((e) => e && Number.isSafeInteger(e.issue) && e.issue > 0 && typeof e.at === "string") : [];
};

/** The positive integers among `list` (numbers, `7`, `#7`). */
/** #5469: the `hold-info` file as an object; {} when missing or invalid. */
const readHoldInfo = (file) => { try { const v = JSON.parse(readFileSync(file, "utf8")); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; } catch { return {}; } };
/** #5469: the hold owner's session pid is known, on this host, and no longer alive. */
const ownerGone = (e) => {
  if (!Number.isSafeInteger(e?.ownerPid) || e.ownerPid < 1 || (e.ownerHost && e.ownerHost !== hostname())) return false;
  try { process.kill(e.ownerPid, 0); return false; } catch (err) { return err?.code === "ESRCH"; }
};
const ints = (list) => (Array.isArray(list) ? list : []).map((x) => (typeof x === "number" ? x : typeof x === "string" && /^#?\d+$/.test(x.trim()) ? parseInt(x.trim().replace("#", ""), 10) : NaN)).filter((n) => Number.isSafeInteger(n) && n > 0);

export function newBatchId(now = Date.now(), pid = process.pid) {
  return `b${new Date(now).toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15)}-${pid}`;
}

/** Ids of the batches under `root` (directories with a `plan.json`). */
export function listBatches(root) {
  let names = [];
  try { names = readdirSync(root); } catch { return []; }
  return names.filter((n) => ID_RE.test(n) && existsSync(join(root, n, "plan.json"))).sort();
}

/** #5241: a batch whose state has not moved for this long is not counted active (a killed host leaves no report). */
export const ACTIVE_BATCH_STALE_MS = 3 * 60 * 60 * 1000;

/**
 * #5241: the batches of `repo` that own `issue`: `cancelled` ones (a `cancel` file) and `active` ones (no report, not
 * cancelled, state saved within `staleMs`) holding it pending or running. `exceptId` is never counted.
 * @returns {Array<{id:string, cancelled:boolean, running:boolean}>}
 */
export function batchesOwning(root, repo, issue, { exceptId = null, now = Date.now(), staleMs = ACTIVE_BATCH_STALE_MS } = {}) {
  const out = [];
  for (const id of listBatches(root)) {
    if (id === exceptId) continue;
    let b, plan, st;
    try { b = openBatch(root, id); plan = b.readPlan(); st = b.store.load(); } catch { continue; }
    if (!plan || (repo && plan.repo && plan.repo !== repo) || !st) continue;
    const inOrder = (st.order ?? []).includes(issue);
    if (!inOrder) continue;
    const running = st.running != null && Object.hasOwn(st.running, String(issue));
    if (b.readCancel()) { out.push({ id, cancelled: true, running }); continue; }
    const last = b.lastProgressMs();
    const live = !b.readReport() && last !== null && now - last <= staleMs;
    // #5592: a batch that only HOLDS the issue (pending but held) does not run it, so it is not an owner: the batch that now runs it is.
    if (live && (running || (Array.isArray(st.pending) && st.pending.includes(issue) && !b.readHeld().includes(issue)))) out.push({ id, cancelled: false, running });
  }
  return out;
}
/** #5241: cancelled batches of `repo` that include `issue` and no live batch runs it (the lease holder is theirs). */
export const cancelledOwners = (root, repo, issue, exceptId = null, opts = {}) => {
  const all = batchesOwning(root, repo, issue, { ...opts, exceptId });
  return all.some((o) => !o.cancelled && o.running) ? [] : all.filter((o) => o.cancelled).map((o) => o.id);
};
/** #5241: the id of an active (uncancelled) batch of `repo` already holding `issue`, else null. */
export const activeBatchOf = (root, repo, issue, opts = {}) => batchesOwning(root, repo, issue, opts).find((o) => !o.cancelled)?.id ?? null;

/** #5471: the id of another live batch of `repo` that has `issue` pending, running or held (`exceptId` = the asking batch), else null. */
export const ownerOf = (root, repo, issue, exceptId = null, opts = {}) => activeBatchOf(root, repo, issue, { ...opts, exceptId });
/** #5471: the batch that wins `issue` at dispatch: one running it, else one holding it pending/held with a lower id (so two batches never both defer). */
export const dispatchOwner = (root, repo, issue, exceptId, opts = {}) => {
  const live = batchesOwning(root, repo, issue, { ...opts, exceptId }).filter((o) => !o.cancelled);
  return (live.find((o) => o.running) ?? live.find((o) => o.id < exceptId))?.id ?? null;
};

const humanReason = (row, labels) => labels.find((l) => humanCode(null, [l])) ? `label ${labels.find((l) => humanCode(null, [l]))}` : String(row?.detail ?? "needs a human decision").slice(0, 120);
/** #6799: the open PR claiming issue `n` (persisted `claimed`, else a claimed.open_pr row), or null. */
const claimPr = (st, n) => st.claimed?.[n]?.pr ?? (st.results?.[n]?.code === "claimed.open_pr" ? st.results[n].claimed?.open_pr ?? null : null);
/**
 * #5978: coverage of a selector batch: every open issue the selector matches is exactly one of running, queued, backing-off (a
 * deferral or re-admission wait), waiting on deps, human-blocked (the only reason to stay unscheduled), or `unscheduled`
 * (the unhealthy state: matches but nothing will run it). Shared by `forgedock orchestrate --status`.
 * @param {{state:object, open:Array<{number:number,labels?:string[]}>, now?:number}} p
 */
export function coverage({ state, open, now = Date.now() }) {
  const st = state ?? {}, pending = new Set(st.pending ?? []), res = st.results ?? {}, readmit = st.readmit ?? {};
  const out = { running: [], claimed: [], queued: [], backingOff: [], waitingDeps: [], humanBlocked: [], unscheduled: [], reasons: {} };
  for (const { number: n, labels = [], state: gh } of open ?? []) {
    if (/^closed$/i.test(String(gh ?? ""))) continue; // #6633: a closed issue is no longer a match anybody must run
    const row = res[n], deps = (st.deps?.[n] ?? []).filter((d) => res[d]?.outcome !== "merged" && res[d]?.outcome !== "invalid");
    if (st.running && Object.hasOwn(st.running, String(n))) out.running.push(n);
    else if (row && humanCode(row, labels)) { out.humanBlocked.push(n); out.reasons[n] = humanReason(row, labels); }
    else if (!row && labels.some((l) => humanCode(null, [l]))) { out.humanBlocked.push(n); out.reasons[n] = humanReason(null, labels); }
    else if (pending.has(n) && claimPr(st, n)) { out.claimed.push(n); out.reasons[n] = `CLAIMED by PR #${claimPr(st, n)}`; } // #6799: refused for claimed.open_pr, not a generic queued
    else if (pending.has(n) && (st.notBefore?.[n] ?? 0) > now) out.backingOff.push(n);
    else if (pending.has(n) && deps.length) out.waitingDeps.push(n);
    else if (pending.has(n)) out.queued.push(n);
    else if (row && ["deferred", "held", "engine-error"].includes(row.outcome) && readmit[n]) out.backingOff.push(n);
    else if (row && (row.outcome === "pr-ready" || row.outcome === "ci-pending")) out.queued.push(n); // a PR is on its way to merge
    else if (row && /^(skipped|held)$/.test(row.outcome) && deps.length) out.waitingDeps.push(n);
    else { out.unscheduled.push(n); out.reasons[n] = row ? `last outcome ${row.outcome}${row.outcome === "merged" ? " (reopened after merge)" : ""}; \`--requeue\` re-admits it` : "no result and not pending; `--requeue` re-admits it"; }
  }
  return out;
}
/** #6633: why a human-blocked issue is blocked: its label, else the row's detail. */

/** Handle on one batch directory. */
export function openBatch(root, id) {
  if (!ID_RE.test(String(id ?? ""))) throw new Error(`invalid batch id ${JSON.stringify(id)}`);
  const dir = join(root, id);
  const f = (name) => join(dir, name);
  const put = (file, data) => writeAtomic(file, data, { private: true });
  const self = {
    id, dir,
    exists: () => existsSync(f("plan.json")),
    readPlan: () => readJson(f("plan.json")),
    /** Secret-named `plan.env` keys are never written: their names go to `envSecrets`, the value is re-read from the environment on resume (#4787). */
    writePlan: (plan) => {
      const { env, names } = scrubEnv(plan?.env);
      const out = names.length ? { ...plan, env, envSecrets: [...new Set([...(plan.envSecrets ?? []), ...names])].sort() } : plan;
      put(f("plan.json"), JSON.stringify(out, null, 2) + "\n");
    },
    /** Rewrite an existing plan.json that holds secret env values (or is not 0600) as private and scrubbed; @returns the scrubbed names. */
    scrubPlan: () => {
      const plan = readJson(f("plan.json"));
      if (!plan) return [];
      const { names } = scrubEnv(plan.env);
      if (names.length) self.writePlan(plan);
      else { try { chmodSync(f("plan.json"), 0o600); } catch { /* best effort */ } }
      return names;
    },
    store: {
      load: () => readJson(f("state.json")),
      /** #5531: read-only cached state for scans (status, watchdog); never mutate or save the result. */
      peek: () => readJsonCached(f("state.json")),
      save: (state) => put(f("state.json"), JSON.stringify(state) + "\n"),
      /** #6526: the dispatcher claims the batch (`runner` file: pid, host, script, startedAt) so the schedd and a resume can tell a live owner. */
      claimRunner: () => put(f("runner"), JSON.stringify({ pid: process.pid, host: hostname(), script: process.argv[1] ?? null, startedAt: Date.now() }) + "\n"),
      /** #6526: the claim of a live runner other than this process; null when none, dead, on another host or this process's own. */
      runnerForeign: () => foreignRunner(readJson(f("runner"))),
      /** #7010: a claim is on file but its runner is gone: a dead pid of this host (a previous schedd's), never this process's own. */
      runnerDead: () => { const c = readJson(f("runner")); return Number.isSafeInteger(c?.pid) && c.pid !== process.pid && (!c.host || c.host === hostname()) && !foreignRunner(c); },
      /** #6526: drop this process's own claim (a foreign one is left alone). */
      releaseRunner: () => { if (readJson(f("runner"))?.pid === process.pid) rmSync(f("runner"), { force: true }); },
      log: (row) => { try { appendFileSync(f("log.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...row }) + "\n", { mode: 0o600 }); } catch { /* the log is advisory */ } },
    },
    /** Live K: the `parallel` file, read on every scheduler pass; null when missing or invalid. */
    readParallel: () => { try { const k = parseInt(readFileSync(f("parallel"), "utf8"), 10); return Number.isInteger(k) && k >= 1 ? k : null; } catch { return null; } },
    setParallel: (k) => {
      if (!Number.isInteger(k) || k < 1) throw new Error("parallel must be a positive integer");
      put(f("parallel"), `${k}\n`);
    },
    /** #5947: `--clear-breaker` for a hosted runner: the request file (a timestamp) is consumed by the runner, which answers in `clear-breaker.ack`. */
    requestClearBreaker: () => { try { rmSync(f("clear-breaker.ack"), { force: true }); } catch { /* best effort */ } const at = Date.now(); put(f("clear-breaker"), `${at}\n`); return at; },
    /** #5964: the pending request's `at` without deleting it (the runner consumes it after deciding); null when none. */
    peekClearBreaker: () => { try { const at = Number(readFileSync(f("clear-breaker"), "utf8").trim()); return Number.isFinite(at) && at > 0 ? at : true; } catch { return null; } },
    readClearBreaker: () => { try { readFileSync(f("clear-breaker"), "utf8"); rmSync(f("clear-breaker"), { force: true }); return true; } catch { return false; } },
    ackClearBreaker: (info = {}) => put(f("clear-breaker.ack"), JSON.stringify({ at: Date.now(), ...info }) + "\n"),
    readClearBreakerAck: () => readJson(f("clear-breaker.ack")),
    /** Live execution override (#5138): the `execution` file `{maxRemote?, mode?, provider?}`, read on every admission; null when missing or invalid. */
    readExecution: () => sanitizeOverride(readJson(f("execution"))),
    /** Merge a validated patch into the `execution` file. @returns the stored override. */
    setExecution: (patch) => {
      const next = { ...(sanitizeOverride(readJson(f("execution"))) ?? {}), ...validateExecutionPatch(patch) };
      put(f("execution"), JSON.stringify(next) + "\n");
      return next;
    },
    /** Issues added by `--add` (#4408): the `add` file, sorted unique positive integers; [] when missing or invalid. */
    readAdded: () => readAdded(f("add")),
    /**
     * Merge `list` into the `add` file. Not a plain positive integer: skipped `not an integer`; already in state.json
     * `order` or earlier in `list`: skipped `already in batch`; in the file but never in `order` (#6370): added again. @returns {{added:number[], skipped:Array<{issue, reason}>}}
     */
    addIssues: (list) => {
      const st = readJson(f("state.json")) ?? {};
      // #6370: an add-file entry the batch never took into `order` is not "in batch" (--requeue refuses it too): re-admit it
      const have = new Set(st.order ?? []);
      const added = [], skipped = [], requeued = [];
      for (const x of Array.isArray(list) ? list : []) {
        const n = typeof x === "number" ? x : typeof x === "string" && /^#?\d+$/.test(x.trim()) ? parseInt(x.trim().replace("#", ""), 10) : NaN;
        if (!Number.isSafeInteger(n) || n < 1) { skipped.push({ issue: x, reason: "not an integer" }); continue; }
        // #6763: a merged row is a reopened issue (the CLI checked it is open). #4687/#4791: an issue skipped (a dependency ended) or lane-refused in the batch is re-queued, not refused; any other row is "already in batch"
        if (have.has(n) && ["skipped", "lane-refused", "merged"].includes(st.results?.[n]?.outcome) && !requeued.includes(n) && self.requeue([n], { reason: "--add", by: "operator" }).requeued.length) { requeued.push(n); continue; }
        if (have.has(n)) { skipped.push({ issue: n, reason: "already in batch" }); continue; }
        have.add(n); added.push(n);
      }
      if (added.length) put(f("add"), JSON.stringify([...new Set([...readAdded(f("add")), ...added])].sort((a, b) => a - b)) + "\n");
      return { added, skipped, requeued };
    },
    /**
     * `--requeue` (#4550): record that each issue returns to pending. Refused: not a positive integer, not in the batch's
     * `order`, no terminal result yet (`not terminal`; a final `engine-error` is terminal, #5168; a quota-paused pending issue is
     * accepted and released, #5203), or already requeued and not yet applied. The needs-human label and
     * closed checks need GitHub and live in the CLI. @returns {{requeued:number[], refused:Array<{issue, reason}>}}
     */
    requeue: (list, { reason = "operator decision", by = "operator" } = {}) => {
      const st = readJson(f("state.json")) ?? {};
      const order = new Set(st.order ?? []), applied = new Set(st.requeueApplied ?? []);
      const entries = readRequeueFile(f("requeue"));
      const pend = new Set(entries.filter((e) => !applied.has(requeueKey(e))).map((e) => e.issue));
      // #5203: a quota-paused issue (pending, no result, a `quota` entry) is released by --requeue: its notBefore is cleared
      const quotaPaused = (n) => st.results?.[n] === undefined && Array.isArray(st.pending) && st.pending.includes(n) && !!st.quota?.[n];
      // #5241: a pending issue waiting out a deferral (notBefore) whose lease a cancelled batch of the repo holds is released too
      const leaseOrphaned = (n) => st.results?.[n] === undefined && Array.isArray(st.pending) && st.pending.includes(n) && Number.isFinite(st.notBefore?.[n])
        && cancelledOwners(dirname(dir), readJson(f("plan.json"))?.repo, n, id).length > 0;
      const requeued = [], refused = [];
      for (const x of Array.isArray(list) ? list : []) {
        const n = typeof x === "number" ? x : typeof x === "string" && /^#?\d+$/.test(x.trim()) ? parseInt(x.trim().replace("#", ""), 10) : NaN;
        if (!Number.isSafeInteger(n) || n < 1) refused.push({ issue: x, reason: "not an integer" });
        else if (!order.has(n)) refused.push({ issue: n, reason: "not in batch" });
        else if (pend.has(n)) refused.push({ issue: n, reason: "already requeued" });
        else if (!REQUEUABLE(st.results?.[n]?.outcome) && !quotaPaused(n) && !leaseOrphaned(n) && !(reopenable(st, n) && !self.readHeld().includes(n))) {
          // #5592: held here while another batch runs it: say so, and release the hold here (`--release`) or requeue in that batch
          const other = st.results?.[n] === undefined && self.readHeld().includes(n) ? activeBatchOf(dirname(dir), readJson(f("plan.json"))?.repo, n, { exceptId: id }) : null;
          refused.push({ issue: n, reason: other ? `not terminal: held here, run by ${other}; requeue it there` : "not terminal" });
        }
        else { pend.add(n); requeued.push(n); }
      }
      if (requeued.length) {
        const at = new Date().toISOString();
        put(f("requeue"), JSON.stringify([...entries, ...requeued.map((issue) => ({ issue, reason: String(reason), by: String(by), at }))]) + "\n");
      }
      return { requeued, refused };
    },
    /** #4917: the issues still `pending` in state.json (deferred or requeued included); [] when none or unreadable. */
    pendingIssues: () => { const p = readJsonCached(f("state.json"))?.pending; return Array.isArray(p) ? p.filter((n) => Number.isSafeInteger(n)) : []; },
    /** Every `--requeue` entry, in order; [] when missing or invalid. */
    readRequeued: () => readRequeueFile(f("requeue")),
    /** Entries the runner has not applied yet (a finished or unhosted batch with a pending requeue). */
    unrunRequeues: () => { const done = new Set(readJson(f("state.json"))?.requeueApplied ?? []); return readRequeueFile(f("requeue")).filter((e) => !done.has(requeueKey(e))); },
    /** #6008: the kept-sandbox listing of this batch (issue, since, ageMs, phase); `live` = its dispatcher is running. */
    keptSandboxes: (live = false) => keptSandboxes(readJson(f("state.json")), { live }),
    /** Issues held by `--hold` (#4592): the `hold` file, sorted unique positive integers; [] when missing or invalid. */
    readHeld: () => readAdded(f("hold")),
    /** #4656: gates waiting on issues (`gates` file: [{ name, waitsOn: [n...], since? }], written by the ship/settle pre-flight); [] when missing or invalid. */
    readGates: () => { const v = readJson(f("gates")); return Array.isArray(v) ? v.filter((g) => g && typeof g.name === "string" && Array.isArray(g.waitsOn)) : []; },
    /**
     * Merge the positive integers of `list` into the `hold` file. #5469: `meta` ({owner, ownerPid, ownerHost, forMs, reason}) is
     * recorded per newly held issue in the `hold-info` file as {owner, since, expiresAt|null, reason, ownerPid, ownerHost}.
     * @returns {number[]} the issues newly held
     */
    holdIssues: (list, meta = null) => {
      const have = new Set(readAdded(f("hold")));
      const added = [...new Set(ints(list))].filter((n) => !have.has(n)).sort((a, b) => a - b);
      if (added.length) put(f("hold"), JSON.stringify([...have, ...added].sort((a, b) => a - b)) + "\n");
      if (added.length && meta) {
        const now = Date.now(), info = readHoldInfo(f("hold-info"));
        for (const n of added) info[n] = { owner: String(meta.owner ?? "operator"), since: new Date(now).toISOString(), expiresAt: Number(meta.forMs) > 0 ? new Date(now + Number(meta.forMs)).toISOString() : null, reason: meta.reason ? String(meta.reason) : null, ownerPid: Number.isSafeInteger(meta.ownerPid) ? meta.ownerPid : null, ownerHost: meta.ownerHost ?? null };
        put(f("hold-info"), JSON.stringify(info) + "\n");
      }
      return added;
    },
    /** #5469: `{issue: {owner, since, expiresAt, reason, ownerPid, ownerHost}}` for held issues; {} when missing, invalid or a legacy hold. */
    readHoldInfo: () => { const held = new Set(readAdded(f("hold"))), info = readHoldInfo(f("hold-info")); return Object.fromEntries(Object.entries(info).filter(([n]) => held.has(Number(n)))); },
    /** #5469: release every hold whose `expiresAt` has passed. @returns {Array<{issue, owner, since, reason, ownerGone}>} (`ownerGone`: the owner's session pid is dead on this host) */
    expireHolds: (now = Date.now()) => {
      const info = readHoldInfo(f("hold-info")), held = new Set(readAdded(f("hold")));
      const due = Object.entries(info).filter(([n, e]) => held.has(Number(n)) && e.expiresAt && Date.parse(e.expiresAt) <= now).map(([n, e]) => ({ issue: Number(n), ...e }));
      if (!due.length) return [];
      const out = due.map((e) => ({ issue: e.issue, owner: e.owner, since: e.since, reason: e.reason ?? null, ownerGone: ownerGone(e) }));
      self.releaseIssues(due.map((e) => e.issue));
      return out;
    },
    /** #5975: batch-level pause (`pause` file): `{owner, since, expiresAt|null, reason, ownerPid, ownerHost}`; admission stops for every issue, present and future. */
    setPause: ({ owner = "operator", reason = null, forMs = null, ownerPid = null, ownerHost = null } = {}) => {
      const now = Date.now(), rec = { owner: String(owner), since: new Date(now).toISOString(), expiresAt: Number(forMs) > 0 ? new Date(now + Number(forMs)).toISOString() : null, reason: reason ? String(reason) : null, ownerPid: Number.isSafeInteger(ownerPid) ? ownerPid : null, ownerHost: ownerHost ?? null };
      put(f("pause"), JSON.stringify(rec) + "\n");
      return rec;
    },
    /** #5975: the pause record, or null when missing or invalid. */
    readPause: () => { const v = readJson(f("pause")); return v && typeof v === "object" && !Array.isArray(v) && typeof v.since === "string" ? v : null; },
    /** #5975: lift the pause. @returns {boolean} whether one was set */
    clearPause: () => { const had = !!self.readPause(); try { rmSync(f("pause"), { force: true }); } catch { /* already gone */ } if (had) { try { put(f("pause-cleared"), new Date().toISOString() + "\n"); } catch { /* advisory: the stall clock marker */ } self.store.log({ issue: null, outcome: "unpause", detail: "admission resumed" }); } return had; }, // #6696: the log ends on `unpause`, so a replay does not read the last `pause` as current
    /** #5975: lift the pause when its `expiresAt` has passed. @returns {object|null} the expired record (with `ownerGone`) */
    expirePause: (now = Date.now()) => {
      const p = self.readPause();
      if (!p?.expiresAt || !(Date.parse(p.expiresAt) <= now)) return null;
      self.clearPause();
      return { ...p, ownerGone: ownerGone(p) };
    },
    /** #6568: the issues whose runtime dependency edges an operator `--release` asked to drop; read and cleared by the runner. */
    takeEdgeReleases: () => { const got = readAdded(f("edge-release")); if (got.length) put(f("edge-release"), "[]\n"); return got; },
    /** Remove `list` from the `hold` file. @returns {number[]} the issues that were held */
    releaseIssues: (list) => {
      const have = new Set(readAdded(f("hold")));
      const asked = [...new Set(ints(list))]; // #6568: a release also drops the runtime dependency edges of these issues (the runner takes them from `edge-release`)
      if (asked.length) put(f("edge-release"), JSON.stringify([...new Set([...readAdded(f("edge-release")), ...asked])].sort((a, b) => a - b)) + "\n");
      const freed = [...new Set(ints(list))].filter((n) => have.has(n)).sort((a, b) => a - b);
      if (freed.length) put(f("hold"), JSON.stringify([...have].filter((n) => !freed.includes(n)).sort((a, b) => a - b)) + "\n");
      const info = readHoldInfo(f("hold-info"));
      if (freed.some((n) => info[n])) { for (const n of freed) delete info[n]; put(f("hold-info"), JSON.stringify(info) + "\n"); }
      return freed;
    },
    /** `--cancel` (#4376): `{at, reason, stopRemote?}` in the `cancel` file; the runner re-reads it every pass. `stopRemote` (#4612) also asks remote lanes to stop at their checkpoint. */
    requestCancel: ({ reason = "operator", stopRemote = false } = {}) => put(f("cancel"), JSON.stringify({ at: new Date().toISOString(), reason: String(reason), ...(stopRemote === true ? { stopRemote: true } : {}) }) + "\n"),
    /** The cancel record, or null when missing or invalid. */
    readCancel: () => { const v = readJson(f("cancel")); return v && typeof v === "object" && !Array.isArray(v) && typeof v.at === "string" ? v : null; },
    clearCancel: () => rmSync(f("cancel"), { force: true }),
    /** Added issues the batch never took into its `order` (a finished or unhosted batch with pending adds). */
    unrunAdds: () => { const order = new Set(readJsonCached(f("state.json"))?.order ?? []); return readAdded(f("add")).filter((n) => !order.has(n)); },
    /** #6197: age (ms) of the oldest unconsumed add/requeue entry (the add/requeue file's mtime while `unrunAdds()`/`unrunRequeues()` is non-empty), else null. */
    unrunInputAgeMs: (now = Date.now()) => {
      let oldest = null;
      for (const [name, open] of [["add", () => self.unrunAdds().length], ["requeue", () => self.unrunRequeues().length]]) {
        try { if (!open()) continue; const m = statSync(f(name)).mtimeMs; if (oldest === null || m < oldest) oldest = m; } catch { /* absent */ }
      }
      return oldest === null ? null : Math.max(0, now - oldest);
    },
    /** #5531: a `report.json` or `cancel` file exists (two stats, no parse): the batch needs no scanning. */
    isTerminal: () => existsSync(f("report.json")) || existsSync(f("cancel")),
    /** #4775: epoch ms of the batch's last progress (newest mtime of `state.json` / `log.jsonl`), or null when neither exists. */
    lastProgressMs: () => {
      let best = null;
      for (const n of ["state.json", "log.jsonl"]) { try { const m = statSync(f(n)).mtimeMs; if (best === null || m > best) best = m; } catch { /* absent */ } }
      return best;
    },
    /**
     * The dispatch-stall clock: the newer of the last progress and the last operator input that can make an issue ready (a `--release`
     * or hold expiry, `--requeue`, `--add`, a live K / placement change, an unpause, a cleared breaker). Without it a release after
     * hours of holds reads as hours of idle and the runner is declared stalled the moment the issue turns ready.
     */
    lastDispatchClockMs: () => {
      let best = self.lastProgressMs();
      for (const n of ["hold", "hold-info", "requeue", "add", "parallel", "execution", "gates", "pause-cleared", "clear-breaker"]) { try { const m = statSync(f(n)).mtimeMs; if (best === null || m > best) best = m; } catch { /* absent */ } }
      return best;
    },
    /** The lane updates in `log.jsonl`, in order (unparsable lines skipped). */
    readLog: () => {
      let text = "";
      try { text = readFileSync(f("log.jsonl"), "utf8"); } catch { return []; }
      return text.split("\n").flatMap((l) => { try { return l ? [JSON.parse(l)] : []; } catch { return []; } });
    },
    readReport: () => readJson(f("report.json")),
    writeReport: (report) => put(f("report.json"), JSON.stringify(report) + "\n"),
    clearReport: () => rmSync(f("report.json"), { force: true }),
    resultFile: (n) => f(join("lanes", `${n}.json`)),
    logFile: (n) => f(join("lanes", `${n}.log`)),
  };
  return self;
}

/** #6526: `claim` ({pid, host, script}) when it names a live process of this host other than this one (script guards a reused pid); else null. */
export function foreignRunner(claim, { alive = isLaneAlive, self = process.pid } = {}) {
  if (!claim || !Number.isSafeInteger(claim.pid) || claim.pid === self || (claim.host && claim.host !== hostname())) return null;
  return alive(claim.pid, claim.script ?? null) ? claim : null;
}

/** True when `pid` is alive and (where /proc exists) its command line names `marker`, so a reused pid is not adopted. */
export function isLaneAlive(pid, marker, { kill = process.kill.bind(process), procDir = "/proc" } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { kill(pid, 0); } catch (e) { if (e?.code !== "EPERM") return false; }
  if (!existsSync(procDir)) return true;
  let cmd;
  try { cmd = readFileSync(join(procDir, String(pid), "cmdline"), "utf8"); } catch { return false; }
  if (marker && !cmd.split("\0").includes(marker)) return false;
  // A zombie (exited, not yet reaped: PID 1 may not reap) answers `kill(pid, 0)` but is not running.
  try { if (/^\d+ \(.*\) Z /s.test(readFileSync(join(procDir, String(pid), "stat"), "utf8"))) return false; } catch { /* no stat: treat as alive */ }
  return true;
}

/**
 * Start one lane in its own session: `<bin> <script> run-issue <issue> ...args --result-file <lanes/N.json>`, output to
 * `lanes/N.log`. A stale result from an earlier attempt is removed first. @returns {{pid:number}}
 */
export function launchLane({ batch, issue, args = [], bin = process.execPath, script, cwd = process.cwd(), env = process.env, spawnFn = spawn }) {
  const rf = batch.resultFile(issue);
  mkdirSync(dirname(rf), { recursive: true, mode: 0o700 });
  rmSync(rf, { force: true });
  const out = openSync(batch.logFile(issue), "a", 0o600);
  try {
    // FORGEDOCK_BATCH_ID names the lane's resource ledger dir (~/.forge/ledger/<batch>/, #4179).
    const child = spawnFn(bin, [script, "run-issue", String(issue), ...args, "--result-file", rf], { cwd, env: { ...env, FORGEDOCK_BATCH_ID: batch.id }, detached: true, windowsHide: true, stdio: ["ignore", out, out] });
    child.on?.("error", () => { /* surfaces as a dead pid without a result */ });
    child.unref?.();
    return { pid: child.pid };
  } finally { closeSync(out); }
}

/** Poll a lane until its result file appears; a lane that died without one is an engine-error. */
export async function waitLane({ batch, issue, pid, alive = isLaneAlive, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pollMs = 5000 }) {
  const rf = batch.resultFile(issue);
  for (;;) {
    const r = readJson(rf);
    if (r) return r;
    if (!alive(pid, rf)) {
      const last = readJson(rf); // it may have written the result just before exiting
      return last ?? { terminalReason: "engine-error", detail: `lane pid ${pid} exited without a result; see ${batch.logFile(issue)}` };
    }
    await sleep(pollMs);
  }
}

/**
 * Lane seams for `orchestrate()`: `runOne` launches a detached lane, `adopt` re-attaches to a live one (else null). A lane
 * that already ended resolves at once with its result file; a live one calls `ctx.onLive()` before it is awaited (#4504).
 */
export function detachedLanes({ batch, laneArgs, script, cwd, env, bin, alive = isLaneAlive, pollMs, spawnFn }) {
  return {
    runOne: async (n, lane, ctx = {}) => {
      const { pid } = launchLane({ batch, issue: n, args: laneArgs(n, lane), script, cwd, env, bin, spawnFn });
      ctx.onStart?.({ pid });
      return waitLane({ batch, issue: n, pid, alive, pollMs });
    },
    adopt: async (n, rec, ctx = {}) => {
      const rf = batch.resultFile(n);
      if (!existsSync(rf)) {
        if (!alive(rec.pid, rf)) return null;
        ctx.onLive?.();
      }
      return waitLane({ batch, issue: n, pid: rec.pid, alive, pollMs });
    },
  };
}
