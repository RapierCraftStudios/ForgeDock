// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * GitHub API budget (2026-11-28 incident: a 20-24 lane batch spent the installation's 10,000 GraphQL points/hour; lanes then
 * failed `gh issue view` / `gh repo view` and auto-closes failed). Everything here wraps the one `gh` runner:
 * - `makeGhMeter` counts calls by kind and API (graphql | rest) per lane; the lane records one GH_CALLS event at its end.
 * - `makeBudgetedGh` is the process-wide runner wrapper: reads that GitHub can answer over REST (`pr view`, `issue view` without
 *   comments or authors) go through conditional requests (If-None-Match; a 304 is free against the core limit and never touches
 *   GraphQL); an `issue view` that needs comments is answered from the lane's last read while the issue's `updated_at` ETag is
 *   unchanged; `repo view` is memoised; any write drops the read caches. The same wrapper holds calls while the shared rate
 *   state says the window is spent (and retries after the reset) instead of failing the lane.
 * - `makeRateState` is the shared (cross-process) view of `gh api rate_limit` (a free call); the dispatcher reads it through
 *   `admission()` and holds new admissions near the ceiling.
 * Trust-relevant fields (comments, author) are never translated to REST: GraphQL and REST report App logins differently.
 */
import { openSync, readSync, writeSync, closeSync, fstatSync, renameSync, mkdirSync, unlinkSync, statSync, constants as FS } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const errText = (e) => `${e?.stderr ?? ""}\n${e?.message ?? ""}\n${e?.stdout ?? ""}`;
export const GH_RATE_LIMITED_RE = /API rate limit (?:already )?exceeded|rate limit exceeded|secondary rate limit|abuse detection|HTTP 403[^\n]*rate limit|HTTP 429/i;

// ---------------------------------------------------------------- classification

const GRAPHQL_GROUPS = new Set(["issue", "pr", "repo", "project", "milestone-gql"]);
const READ_VERBS = new Set(["view", "list", "status", "checks", "diff"]);
const flagVal = (args, ...names) => { for (let i = 0; i < args.length - 1; i++) if (names.includes(args[i])) return args[i + 1]; return null; };

/** {kind, api, read}: `kind` is "issue.view", "pr.list", "api.repos/#/issues/#" ...; api is "graphql" or "rest". */
export function classifyGh(args = []) {
  const a = args.map(String);
  const [g, v] = a;
  if (g === "api") {
    const path = a.slice(1).find((x) => !x.startsWith("-")) ?? "";
    if (path === "graphql") return { kind: "api.graphql", api: "graphql", read: !/mutation/.test(a.join(" ")) };
    const norm = path.replace(/\?.*$/, "").replace(/\/\d+/g, "/#").replace(/\/[0-9a-f]{40}\b/g, "/{sha}").replace(/^\//, "");
    const method = (flagVal(a, "-X", "--method") ?? (a.includes("-f") || a.includes("-F") || a.includes("--input") ? "POST" : "GET")).toUpperCase();
    return { kind: `api.${norm}`, api: "rest", read: method === "GET" };
  }
  const kind = v && !v.startsWith("-") ? `${g}.${v}` : String(g);
  const gql = GRAPHQL_GROUPS.has(g) && !(g === "pr" && v === "diff");
  return { kind, api: gql ? "graphql" : "rest", read: READ_VERBS.has(v) || (g === "run" && v === "list") || g === "search" };
}

// ---------------------------------------------------------------- meter

/** Counts gh calls by kind and API. `wrap(gh)` returns a gh with the same signature that records every call. */
export function makeGhMeter() {
  const byKind = {}, apis = { graphql: 0, rest: 0 };
  let total = 0, errors = 0;
  const record = (args) => { const c = classifyGh(args); byKind[c.kind] = (byKind[c.kind] ?? 0) + 1; apis[c.api]++; total++; };
  return {
    record,
    wrap: (gh) => async (args, ...rest) => { record(args); try { return await gh(args, ...rest); } catch (e) { errors++; throw e; } },
    summary() {
      const top = Object.entries(byKind).sort((x, y) => y[1] - x[1]).slice(0, 12);
      return { total, graphql: apis.graphql, rest: apis.rest, errors, by_kind: Object.fromEntries(top) };
    },
  };
}

// ---------------------------------------------------------------- shared rate state

/** #6329: under the user's ~/.forge (created 0700), not the world-writable tmpdir. */
export const defaultRateFile = (env = process.env) => env.FORGEDOCK_GH_RATE_FILE || join(homedir(), ".forge", "gh-rate.json");

const NOFOLLOW = FS.O_NOFOLLOW ?? 0;
const MAX_HELD_MS = 70 * 60_000; // a `heldUntil` further out than this is not believed (the file is shared state)
const spin = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* best effort */ } };
/** Reads `file` without following a symlink; throws on a symlink, a non-regular file or an oversized file. */
function readNoFollow(file) {
  const fd = openSync(file, FS.O_RDONLY | NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 1_000_000) throw new Error("not a plain rate file");
    const buf = Buffer.alloc(st.size);
    let off = 0; while (off < st.size) { const n = readSync(fd, buf, off, st.size - off, off); if (!n) break; off += n; }
    return buf.toString("utf8", 0, off);
  } finally { closeSync(fd); }
}
/** Runs `fn` holding an O_EXCL lockfile next to `file` (a lock older than 10 s is broken); never throws, runs unlocked after ~1 s. */
function withFileLock(file, fn) {
  const lock = `${file}.lock`;
  let held = false;
  for (let i = 0; i < 50 && !held; i++) {
    try { closeSync(openSync(lock, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | NOFOLLOW, 0o600)); held = true; } catch (e) {
      if (e?.code !== "EEXIST") break;
      try { if (Date.now() - statSync(lock).mtimeMs > 10_000) unlinkSync(lock); } catch { /* raced */ }
      spin(20);
    }
  }
  try { return fn(); } finally { if (held) { try { unlinkSync(lock); } catch { /* gone */ } } }
}

/**
 * `gh api rate_limit` sampled into a small JSON file all lane processes and the dispatcher share.
 * resource state: {remaining, limit, reset} (reset in epoch seconds). Never throws.
 */
export function makeRateState({ file = defaultRateFile(), now = () => Date.now(), sampleMs = 60_000, floorRatio = 0.1, minFloor = 200, hardFloor = 20, gh = null } = {}) {
  const read = () => { try { return JSON.parse(readNoFollow(file)) ?? {}; } catch { return {}; } };
  const write = (s) => {
    const t = `${file}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      try { unlinkSync(t); } catch { /* none */ }
      const fd = openSync(t, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | NOFOLLOW, 0o600);
      try { writeSync(fd, JSON.stringify(s)); } finally { closeSync(fd); }
      renameSync(t, file); // replaces a symlink at `file`, never writes through it
    } catch { try { unlinkSync(t); } catch { /* none */ } }
  };
  const heldUntilOf = (s) => (Number.isFinite(s.heldUntil) && s.heldUntil <= now() + MAX_HELD_MS ? s.heldUntil : 0);
  let sampling = null;
  const resetMs = (r) => (Number.isFinite(r?.reset) ? r.reset * 1000 : 0);
  const state = {
    read,
    /** Merge `resource` ({remaining, limit, reset}) and/or a hold into the shared file. */
    note({ resource = "graphql", remaining, limit, reset, heldUntil } = {}) {
      return withFileLock(file, () => {
      const s = read();
      if (Number.isFinite(remaining)) s[resource] = { remaining, limit: Number.isFinite(limit) ? limit : s[resource]?.limit ?? null, reset: Number.isFinite(reset) ? reset : s[resource]?.reset ?? null };
      if (Number.isFinite(heldUntil)) s.heldUntil = Math.max(Math.min(heldUntil, now() + MAX_HELD_MS), heldUntilOf(s));
      s.at = now();
      write(s);
      return s;
      });
    },
    /** One free `gh api rate_limit` call (rate-limited by sampleMs unless `force`); the last known state on failure. */
    async sample({ force = false } = {}) {
      const s = read();
      if (!force && Number.isFinite(s.sampledAt) && now() - s.sampledAt < sampleMs) return s;
      if (!gh) return s;
      sampling ??= (async () => {
        try {
          const r = JSON.parse(String(await gh(["api", "rate_limit"])) || "{}").resources ?? {};
          return withFileLock(file, () => {
            const next = read();
            for (const k of ["graphql", "core"]) if (r[k]) next[k] = { remaining: r[k].remaining, limit: r[k].limit, reset: r[k].reset };
            next.sampledAt = now(); next.at = now();
            write(next);
            return next;
          });
        } catch { return read(); } finally { sampling = null; }
      })();
      return sampling;
    },
    floor: (limit) => Math.max(minFloor, Math.ceil((limit ?? 0) * floorRatio)),
    /**
     * Sync view for admission: held while GraphQL or core remaining is at or below the soft floor and the window has not reset
     * (or a rate-limit error set `heldUntil`). Kicks a background sample when the file is stale.
     */
    admission() {
      const s = read();
      if (gh && (!Number.isFinite(s.sampledAt) || now() - s.sampledAt >= sampleMs)) void state.sample().catch(() => {});
      const t = now();
      const hu = heldUntilOf(s);
      if (hu > t) return { held: true, resource: "secondary", remaining: null, limit: null, resetAt: hu, reason: "GitHub rate-limit error seen" };
      for (const k of ["graphql", "core"]) {
        const r = s[k];
        if (!r || !Number.isFinite(r.remaining)) continue;
        const floor = state.floor(r.limit);
        if (r.remaining <= floor && resetMs(r) > t) return { held: true, resource: k, remaining: r.remaining, limit: r.limit, resetAt: resetMs(r), floor, reason: `${k} ${r.remaining}/${r.limit} left (floor ${floor})` };
      }
      return { held: false };
    },
    /** Ms a call of `api` should wait: only when remaining is at the hard floor (or a limit error set a hold) and the window has not reset. */
    waitMs(api, { maxMs = 70 * 60_000 } = {}) {
      const s = read(), t = now();
      let until = heldUntilOf(s) > t ? heldUntilOf(s) : 0;
      const r = s[api === "graphql" ? "graphql" : "core"];
      if (r && Number.isFinite(r.remaining) && r.remaining <= hardFloor && resetMs(r) > t) until = Math.max(until, resetMs(r));
      return until > t ? Math.min(maxMs, until - t + 1000) : 0;
    },
    /** After a rate-limit error: learn the reset from a forced sample and set the hold; returns the ms to wait. */
    async onLimitError(e, api) {
      const text = errText(e);
      const retryAfter = Number(/retry-after:?\s*(\d+)/i.exec(text)?.[1]);
      const s = await state.sample({ force: true });
      const t = now(), r = s[api === "graphql" ? "graphql" : "core"];
      const exhausted = r && Number.isFinite(r.remaining) && r.remaining <= hardFloor && resetMs(r) > t;
      const until = exhausted ? resetMs(r) + 1000 : t + (Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 60_000); // secondary limit: a minute unless told
      state.note({ heldUntil: until });
      return Math.max(1000, until - t);
    },
  };
  return state;
}

// ---------------------------------------------------------------- REST translation of reads

const PR_FIELDS = new Set(["state", "mergeable", "mergeStateStatus", "baseRefName", "headRefName", "headRefOid", "isCrossRepository", "mergeCommit", "number", "title", "isDraft", "url", "statusCheckRollup"]);
const ISSUE_FIELDS = new Set(["number", "title", "body", "state", "stateReason", "labels", "updatedAt", "createdAt", "url"]);

/** {number, repo, fields} for exactly `gh <group> view N [-R repo] --json a,b`; anything else (jq, web, comments) is null. */
function parseView(args, group, allowed) {
  const a = args.map(String);
  if (a[0] !== group || a[1] !== "view" || !/^\d+$/.test(a[2] ?? "")) return null;
  const rest = a.slice(3);
  let repo = null, fields = null;
  for (let i = 0; i < rest.length; i += 2) {
    if (rest[i] === "-R" || rest[i] === "--repo") repo = rest[i + 1];
    else if (rest[i] === "--json") fields = String(rest[i + 1] ?? "").split(",").filter(Boolean);
    else return null;
    if (rest[i + 1] === undefined) return null;
  }
  if (!fields?.length || !fields.every((f) => allowed.has(f))) return null;
  return { number: a[2], repo, fields };
}

const upper = (s) => String(s ?? "").toUpperCase();
const prShape = (p) => ({
  number: p.number, title: p.title, url: p.html_url, isDraft: Boolean(p.draft),
  state: p.merged_at || p.merged ? "MERGED" : p.state === "closed" ? "CLOSED" : "OPEN",
  mergeable: p.mergeable === true ? "MERGEABLE" : p.mergeable === false ? "CONFLICTING" : "UNKNOWN",
  mergeStateStatus: upper(p.mergeable_state) || "UNKNOWN",
  baseRefName: p.base?.ref ?? "", headRefName: p.head?.ref ?? "", headRefOid: p.head?.sha ?? "",
  isCrossRepository: Boolean(p.head?.repo?.full_name && p.base?.repo?.full_name && p.head.repo.full_name !== p.base.repo.full_name),
  mergeCommit: p.merged_at && p.merge_commit_sha ? { oid: p.merge_commit_sha } : null,
});
const issueShape = (i) => ({
  number: i.number, title: i.title, body: i.body ?? "", url: i.html_url, updatedAt: i.updated_at, createdAt: i.created_at,
  state: upper(i.state), stateReason: upper(i.state_reason),
  labels: (i.labels ?? []).map((l) => (typeof l === "string" ? { name: l } : { id: l.node_id, name: l.name, description: l.description ?? "", color: l.color })),
});
const pick = (o, fields) => Object.fromEntries(fields.map((f) => [f, o[f]]));

/** Splits `gh api -i` output into {status, headers, body}. */
function splitResponse(out) {
  const s = String(out ?? ""), m = /\r?\n\r?\n/.exec(s);
  const head = m ? s.slice(0, m.index) : s, body = m ? s.slice(m.index + m[0].length) : "";
  const lines = head.split(/\r?\n/), status = Number(/^HTTP\/\S+\s+(\d{3})/.exec(lines[0])?.[1]) || 0;
  const headers = {};
  for (const l of lines.slice(1)) { const i = l.indexOf(":"); if (i > 0) headers[l.slice(0, i).toLowerCase()] = l.slice(i + 1).trim(); }
  return { status, headers, body };
}

// ---------------------------------------------------------------- budgeted runner

/**
 * Wraps `inner(args, opts)` (the real gh runner). Options: `rest` (translate reads to conditional REST), `cache` (issue/repo
 * memo), `rate` (a makeRateState: hold and retry on exhaustion), `sleep`, `now`, `ttlMs`, `repoTtlMs`. Returns the wrapped runner
 * with `.stats()` (calls that reached GitHub, by API, plus saved calls) and `.rate`.
 */
export function makeBudgetedGh(inner, { rest = true, cache = true, rate = null, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now(), ttlMs = 90_000, repoTtlMs = 600_000, maxLimitRetries = 3, maxHoldMs = 70 * 60_000 } = {}) {
  const net = { graphql: 0, rest: 0, not_modified: 0, cache_hits: 0, rest_translated: 0, rate_waits: 0, rate_wait_ms: 0, by_kind: {} };
  const etags = new Map(); // REST path -> {etag, body}
  const memo = new Map(); // args key -> {at, value, validator}
  let gen = 0; // #6329: bumped when a write drops the caches; a read that started before it must not re-cache its answer
  const bump = (args, via) => { const c = classifyGh(args); net[c.api]++; net.by_kind[c.kind] = (net.by_kind[c.kind] ?? 0) + 1; return via ?? c; };

  /** One call that really leaves the process: counted, held while the window is spent, retried after the reset. */
  async function send(args, opts, api) {
    for (let attempt = 0; ; attempt++) {
      const w = rate ? rate.waitMs(api, { maxMs: maxHoldMs }) : 0;
      if (w > 0) { net.rate_waits++; net.rate_wait_ms += w; await sleep(w); }
      bump(args);
      try { return await inner(args, opts); } catch (e) {
        if (!rate || !GH_RATE_LIMITED_RE.test(errText(e)) || attempt >= maxLimitRetries) throw e;
        const wait = Math.min(maxHoldMs, await rate.onLimitError(e, api));
        net.rate_waits++; net.rate_wait_ms += wait;
        await sleep(wait);
      }
    }
  }

  /** Conditional GET over REST: {body, notModified}. A 304 is served from the last body and costs no core quota. */
  async function restGet(path, opts) {
    const prev = etags.get(path);
    const args = ["api", "-i", path, ...(prev ? ["-H", `If-None-Match: ${prev.etag}`] : [])];
    let out;
    try { out = await send(args, opts, "rest"); } catch (e) {
      if (prev && /HTTP 304/.test(errText(e))) { net.not_modified++; net.rest--; return { body: prev.body, notModified: true }; } // not counted as a spent call
      throw e;
    }
    const r = splitResponse(out);
    if (r.status && (r.status < 200 || r.status >= 300)) throw Object.assign(new Error(`gh: HTTP ${r.status} ${path}`), { stdout: out });
    if (r.headers["x-ratelimit-remaining"] !== undefined && rate && /core|^$/.test(r.headers["x-ratelimit-resource"] ?? "core")) {
      rate.note({ resource: "core", remaining: Number(r.headers["x-ratelimit-remaining"]), limit: Number(r.headers["x-ratelimit-limit"]), reset: Number(r.headers["x-ratelimit-reset"]) });
    }
    const body = JSON.parse(r.body || "null");
    if (r.headers.etag) { if (etags.size > 400) etags.clear(); etags.set(path, { etag: r.headers.etag, body }); }
    return { body, notModified: false };
  }

  const slug = (repo) => repo ?? "{owner}/{repo}";
  async function translate(args, opts) {
    const pr = parseView(args, "pr", PR_FIELDS);
    if (pr) {
      const { body: p } = await restGet(`repos/${slug(pr.repo)}/pulls/${pr.number}`, opts);
      const base = prShape(p);
      if (pr.fields.includes("statusCheckRollup")) base.statusCheckRollup = await rollup(slug(pr.repo), p.head?.sha, opts);
      net.rest_translated++;
      return JSON.stringify(pick(base, pr.fields));
    }
    const is = parseView(args, "issue", ISSUE_FIELDS);
    if (is) {
      const { body: i } = await restGet(`repos/${slug(is.repo)}/issues/${is.number}`, opts);
      net.rest_translated++;
      return JSON.stringify(pick(issueShape(i), is.fields));
    }
    return null;
  }
  /** statusCheckRollup shape from check-runs + legacy statuses of the head commit (more than 100 of either: GraphQL answers). */
  async function rollup(repo, sha, opts) {
    const [runs, st] = await Promise.all([restGet(`repos/${repo}/commits/${sha}/check-runs?per_page=100`, opts), restGet(`repos/${repo}/commits/${sha}/status?per_page=100`, opts)]);
    if ((runs.body?.total_count ?? 0) > 100 || (st.body?.total_count ?? 0) > 100) throw Object.assign(new Error("rollup too large"), { fallback: true });
    return [
      ...(runs.body?.check_runs ?? []).map((c) => ({ __typename: "CheckRun", name: c.name, status: upper(c.status), conclusion: c.status === "completed" ? upper(c.conclusion) : "", detailsUrl: c.details_url ?? c.html_url ?? "", workflowName: "", startedAt: c.started_at ?? null, completedAt: c.completed_at ?? null })),
      ...(st.body?.statuses ?? []).map((s) => ({ __typename: "StatusContext", context: s.context, state: upper(s.state), targetUrl: s.target_url ?? "" })),
    ];
  }

  /** `issue view` that needs comments: the last answer stands while the issue's `updated_at` ETag is unchanged (and < ttlMs old). */
  async function validatedIssue(args, opts, key) {
    const m = args.map(String);
    if (m[0] !== "issue" || m[1] !== "view" || !/^\d+$/.test(m[2] ?? "") || !m.includes("--json") || m.includes("--jq") || m.includes("-q") || m.includes("--web")) return undefined;
    const hit = memo.get(key);
    const repo = slug(flagVal(m, "-R", "--repo"));
    if (hit && now() - hit.at < ttlMs) {
      try {
        const { notModified } = await restGet(`repos/${repo}/issues/${m[2]}`, opts);
        if (notModified && hit.validator === "etag") { net.cache_hits++; return hit.value; }
      } catch { /* revalidation failed: read for real */ }
    }
    const g = gen;
    // #6329: prime the validator BEFORE the read: a change landing in between then shows as a 200 on the next conditional GET.
    let primed = false;
    try { await restGet(`repos/${repo}/issues/${m[2]}`, opts); primed = true; } catch { /* no validator: plain read next time */ }
    const value = await send(args, opts, "graphql");
    if (g === gen) memo.set(key, { at: now(), value, validator: primed ? "etag" : null });
    return value;
  }

  const isWrite = (c) => !c.read;
  async function run(args, opts) {
    const c = classifyGh(args);
    if (isWrite(c)) { // the read caches describe a world this call is about to change
      gen++; memo.clear(); for (const k of [...etags.keys()]) if (/\/(issues|pulls)\/|\/commits\//.test(k)) etags.delete(k);
      return send(args, opts, c.api);
    }
    if (cache && c.kind === "repo.view") {
      const key = JSON.stringify(args), hit = memo.get(key);
      if (hit && now() - hit.at < repoTtlMs) { net.cache_hits++; return hit.value; }
      const g = gen;
      const value = await send(args, opts, "graphql"); if (g === gen) memo.set(key, { at: now(), value }); return value;
    }
    if (rest && (c.kind === "pr.view" || c.kind === "issue.view")) {
      try { const t = await translate(args, opts); if (t !== null) return t; } catch (e) { if (!e?.fallback && GH_RATE_LIMITED_RE.test(errText(e))) throw e; /* REST read failed: the original call answers */ }
    }
    if (cache && c.kind === "issue.view") {
      const v = await validatedIssue(args, opts, JSON.stringify(args));
      if (v !== undefined) return v;
    }
    return send(args, opts, c.api);
  }
  run.stats = () => ({ ...net, by_kind: { ...net.by_kind }, graphql_calls: net.graphql, rest_calls: net.rest });
  run.rate = rate;
  return run;
}

/** GH_CALLS event payload: what the lane asked for (meter) next to what reached GitHub (budgeted runner). */
export function ghCallsEvent({ meter, budget = null, since = null }) {
  const requested = meter.summary();
  const n = budget?.stats?.() ?? null, s = since;
  const d = (k) => (n ? n[k] - (s?.[k] ?? 0) : 0);
  return {
    event: "GH_CALLS", requested,
    ...(n ? { network: { graphql: d("graphql"), rest: d("rest"), not_modified: d("not_modified"), cache_hits: d("cache_hits"), rest_translated: d("rest_translated"), rate_waits: d("rate_waits"), rate_wait_ms: d("rate_wait_ms") } } : {}),
  };
}
