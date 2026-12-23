// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #7046: the scheduler's polling reads. A `gh` start costs about 0.12 CPU-seconds even when GitHub answers 304, so a poll whose
 * answer cannot have changed must not start a process at all.
 * - `makePollGh` wraps a gh runner for POLLING call sites only (a loop that asks the same question again). Identical reads are served
 *   from one process-wide store for `ttlMs`, whichever hosted batch asks; concurrent ones share one process. An `issue view N --json`
 *   is repeated only when the issue's `updatedAt` (from the batched gh-reader read) moved, or after `maxAgeMs`.
 * - Backoff: while the shared rate state holds, the last value is served; a failing read is retried at growing intervals.
 * - `makeBaseSha` reads a branch head with one `git ls-remote` per minute, and fetches only a sha it has not fetched.
 * A read that decides a launch, a merge, a lease or a label never comes through here: it asks GitHub.
 */
import { classifyGh } from "./gh-budget.mjs";
import { READER_TTL_MS } from "./gh-reader.mjs";

export const POLL_TTL_MS = 30_000;
/** Safety net under the `updatedAt` check: a deleted comment does not move it. */
export const POLL_MAX_AGE_MS = 30 * 60_000;
export const BACKOFF_BASE_MS = 30_000;
export const BACKOFF_CAP_MS = 5 * 60_000;
/** The oldest value served while GitHub is unreadable or rate-limited (a rate window is an hour). */
export const STALE_MAX_MS = 70 * 60_000;
/** `updatedAt` has whole seconds: a change right after the read could carry the same stamp, so a stamp this recent is not kept. */
const STAMP_SETTLE_MS = 5000;
const MAX_ENTRIES = 1000;

/** @returns {number} the wait after `n` (1-based) failures or unchanged answers in a row */
export const backoff = (n, { baseMs = BACKOFF_BASE_MS, capMs = BACKOFF_CAP_MS } = {}) => Math.min(capMs, baseMs * 2 ** Math.max(0, Math.min(n - 1, 16)));

/** `entries`: key -> {at, value, stamp}; `fails`: key -> {n, until, error}; `gen` moves on every write, so a read that began before one is never kept. */
export const makePollStore = () => ({ entries: new Map(), fails: new Map(), inflight: new Map(), gen: 0 });
/** The daemon's store: every hosted batch runs in this process. */
export const sharedPollStore = makePollStore();

/** The issue number of a plain `issue view N -R <repo> --json fields`, else null. */
function issueOf(args, repo) {
  const a = args.map(String);
  if (a[0] !== "issue" || a[1] !== "view" || !/^\d+$/.test(a[2] ?? "") || a.length !== 7) return null;
  const at = (...names) => { const i = a.findIndex((x) => names.includes(x)); return i > 2 ? a[i + 1] : null; };
  return at("--json") && at("-R", "--repo") === repo ? Number(a[2]) : null;
}

/**
 * @param {{gh: Function, repo: string, updatedAt?: (n:number)=>(string|null|Promise<string|null>), admission?: ()=>{held:boolean}, store?: object}} o
 *   `updatedAt` answers from a batched read; null or a throw means unknown, and the plain TTL applies.
 */
export function makePollGh({ gh, repo, updatedAt = null, admission = null, store = sharedPollStore, ttlMs = POLL_TTL_MS, maxAgeMs = POLL_MAX_AGE_MS, backoffCapMs = BACKOFF_CAP_MS, now = () => Date.now() }) {
  const stats = { calls: 0, served: 0, stale: 0, spawned: 0 };
  const drop = () => { store.gen++; store.entries.clear(); store.inflight.clear(); };
  const held = () => { try { return admission?.()?.held === true; } catch { return false; } };

  async function read(key, args, opts, stamp) {
    const gen = store.gen, at = now();
    stats.spawned++;
    try {
      const value = await gh(args, opts);
      store.fails.delete(key);
      if (gen === store.gen) {
        const settled = stamp && at - Date.parse(stamp) >= STAMP_SETTLE_MS;
        store.entries.delete(key); store.entries.set(key, { at, value, stamp: settled ? stamp : null });
        if (store.entries.size > MAX_ENTRIES) store.entries.delete(store.entries.keys().next().value);
      }
      return value;
    } catch (error) {
      const n = (store.fails.get(key)?.n ?? 0) + 1;
      if (store.fails.size > MAX_ENTRIES) store.fails.clear();
      store.fails.set(key, { n, until: now() + backoff(n, { capMs: backoffCapMs }), error });
      throw error;
    }
  }

  async function pollGh(args, opts) {
    stats.calls++;
    if (!classifyGh(args).read) { drop(); try { return await gh(args, opts); } finally { drop(); } }
    const key = JSON.stringify([opts?.cwd ?? "", args.map(String)]);
    const n = updatedAt ? issueOf(args, repo) : null;
    let stamp = null;
    if (n !== null) { try { stamp = (await updatedAt(n)) ?? null; } catch { stamp = null; } }
    const e = store.entries.get(key), age = e ? now() - e.at : Infinity;
    if (e && (stamp ? e.stamp === stamp && age < maxAgeMs : age < ttlMs)) { stats.served++; return e.value; }
    const stale = age < STALE_MAX_MS && (!stamp || e.stamp === stamp), f = store.fails.get(key); // a value known to be outdated is never served
    if (stale && held()) { stats.stale++; return e.value; }
    if (f && now() < f.until) { if (stale) { stats.stale++; return e.value; } throw f.error; }
    let p = store.inflight.get(key);
    if (p) stats.served++;
    else {
      p = read(key, args, opts, stamp).finally(() => { if (store.inflight.get(key) === p) store.inflight.delete(key); });
      store.inflight.set(key, p);
    }
    try { return await p; } catch (error) { if (stale) { stats.stale++; return e.value; } throw error; }
  }
  pollGh.stats = () => ({ ...stats });
  return pollGh;
}

/** `updatedAt` from a gh-reader. The reader serves an old entry when its refresh fails or its budget is spent: that is unknown, not unchanged. */
export const readerStamp = (reader, { now = () => Date.now(), ttlMs = READER_TTL_MS } = {}) => async (n) => {
  const e = await reader.get(n);
  return now() - e.at < ttlMs ? e.updatedAt ?? null : null;
};

// ---------------------------------------------------------------- base sha

export const BASE_SHA_TTL_MS = 60_000;
const sharedShas = new Map(); // `${cwd}\0${ref}` -> {at, sha, fetched, fails, inflight}

/**
 * `readSha` of the base probe: the head of `origin/<ref>`, one `ls-remote` per `ttlMs` and per (cwd, ref) across the hosted batches, one
 * `fetch` per new sha (a failed fetch is retried with the next ls-remote). Offline: the local tracking ref, and the remote is asked again with backoff.
 */
export function makeBaseSha({ git, cwd = "", ref, ttlMs = BASE_SHA_TTL_MS, store = sharedShas, now = () => Date.now() }) {
  const key = `${cwd}\0${ref}`;
  if (!store.has(key)) store.set(key, { until: -Infinity, sha: null, fetched: null, fails: 0, inflight: null });
  const s = store.get(key);
  const refresh = async () => {
    try {
      const m = String(await git(["ls-remote", "origin", `refs/heads/${ref}`])).trim().split(/\s+/)[0];
      if (!/^[0-9a-f]{40}$/.test(m)) throw new Error(`no head for ${ref}`);
      if (s.fetched !== m) { try { await git(["fetch", "origin", ref]); s.fetched = m; } catch { /* the sha still stands */ } }
      Object.assign(s, { sha: m, fails: 0, until: now() + ttlMs });
    } catch { s.fails++; Object.assign(s, { sha: null, until: now() + backoff(s.fails) }); }
  };
  return async () => {
    if (now() >= s.until) await (s.inflight ??= refresh().finally(() => { s.inflight = null; }));
    return s.sha ?? git(["rev-parse", `origin/${ref}`]);
  };
}
