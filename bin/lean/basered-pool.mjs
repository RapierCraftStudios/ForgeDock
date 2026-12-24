// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6528: the dispatcher's base probe as a pool sandbox job, with the verdict cached per base sha in the router.
// The heavy verify.invariants run in the sandbox; the dispatcher only launches, polls and classifies (no host runCommand).
import { classifyBaseRed, attribute, cachedBaseVerdict, recordBaseVerdict, probeBase, missingTrackedFile, MISSING_RC } from "./basered.mjs";

const RESULT_FILE = "/result/baseprobe.json";
const FAIL_RETRY_MS = 60_000;
/** #7017: admissions wait at most this long without any verdict, across base moves; past it the probe runs behind them. */
export const MAX_HOLD_MS = 10 * 60_000;

/** #7048: kept back from the wait for the sandbox start, the clone, the kill grace and the result poll. */
export const START_RESERVE_MS = 60_000;

/**
 * #7048: the limits of one probe job, derived from the wait so they cannot drift apart: the commands and their one retry share
 * `budgetMs`, and one attempt gets at most half of it, so a hung command plus its retry ends inside `waitMs`. A shorter `commandMs` wins.
 */
export function probeLimits({ waitMs = MAX_HOLD_MS, commandMs = null } = {}) {
  const budgetMs = Math.max(2000, waitMs - START_RESERVE_MS), half = Math.floor(budgetMs / 2);
  return { budgetMs, timeoutMs: Number(commandMs) > 0 ? Math.min(Number(commandMs), half) : half };
}

/**
 * The node program a probe sandbox runs in its checkout (the start directory, #7017): checks out `sha`, runs each command, re-runs the red
 * and timed-out ones once (#6327), writes the runs to RESULT_FILE. #7048: a command runs in its own process group, which is killed whole at
 * `timeoutMs` or at the end of `budgetMs`; every timed-out attempt is listed in `timeouts`.
 */
export const PROBE_PROGRAM = `
const { execFileSync, spawn } = require("node:child_process"), fs = require("node:fs");
const { sha, commands, timeoutMs, budgetMs, out } = JSON.parse(process.env.BASEPROBE_SPEC);
const deadline = Date.now() + (budgetMs || Infinity), GRACE_MS = 2000, timeouts = [];
try { execFileSync("git", ["checkout", "-q", "--detach", sha]); }
catch { execFileSync("git", ["fetch", "-q", "origin", sha]); execFileSync("git", ["checkout", "-q", "--detach", sha]); }
const run = (command) => new Promise((resolve) => {
  const t0 = Date.now(), limit = Math.min(timeoutMs || Infinity, deadline - t0);
  let text = "", timer = null, timedOut = false, done = false;
  const finish = (rc) => {
    if (done) return; done = true; clearTimeout(timer);
    const r = { command, rc, output: text.slice(-4000), ...(timedOut ? { timedOut } : {}) };
    if (timedOut) timeouts.push({ command, ms: Date.now() - t0, output: r.output.slice(-1000) });
    resolve(r);
  };
  if (limit < 1000 && limit < timeoutMs) { timedOut = true; text = "(not run: no time left)"; return finish(124); }
  // BASE_SHA / LANE_CHECK_BASE = the probed sha, as the host probe (runOnBase) sets them: diff-scoped guards then see an empty diff, not a false red
  const child = spawn("sh", ["-c", command], { detached: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, BASE_SHA: sha, LANE_CHECK_BASE: sha } });
  const add = (b) => { text = (text + b).slice(-65536); };
  child.stdout.on("data", add); child.stderr.on("data", add);
  child.on("error", (e) => { add(String(e.message)); finish(127); });
  child.on("close", (code) => { if (!timedOut) finish(code ?? 1); }); // after a timeout only the group SIGKILL below ends the attempt
  const kill = (sig) => { try { process.kill(-child.pid, sig); } catch { /* the group is gone */ } };
  if (limit < Infinity) timer = setTimeout(() => {
    timedOut = true; kill("SIGTERM");
    setTimeout(() => { kill("SIGKILL"); child.stdout.destroy(); child.stderr.destroy(); setTimeout(() => finish(124), 50); }, Math.min(GRACE_MS, limit));
  }, limit);
});
(async () => {
  let runs = [];
  for (const c of commands) runs.push(await run(c));
  const red = runs.filter((r) => r.rc !== 0).map((r) => r.command);
  if (red.length) { runs = runs.filter((r) => !red.includes(r.command)); for (const c of red) runs.push(await run(c)); }
  fs.writeFileSync(out + ".tmp", JSON.stringify({ sha, runs, timeouts })); fs.renameSync(out + ".tmp", out);
})();
`;

const oneLine = (c) => { const t = String(c ?? "").replace(/\s+/g, " ").replace(/`/g, "'").trim(); return t.length > 160 ? `${t.slice(0, 157)}...` : t; };
const secs = (ms) => `${Math.round(ms / 1000)} s`;
/** #7048: which commands timed out and after how long, one clause per command; "" when none did. */
export function timeoutText(timeouts = []) {
  const by = new Map();
  for (const t of Array.isArray(timeouts) ? timeouts : []) by.set(t.command, [...(by.get(t.command) ?? []), Number(t.ms) || 0]);
  return [...by].map(([c, ms]) => `\`${oneLine(c)}\` ${ms.map((x) => (x > 0 ? `timed out after ${secs(x)}` : "had no time left to run")).join(", then again ")}`).join("; ");
}

export const probeJobId = (repo, base, sha) => `baseprobe-${String(repo ?? "r").replace(/[^A-Za-z0-9]+/g, "-").slice(0, 40)}-${String(base).replace(/[^A-Za-z0-9]+/g, "-").slice(0, 20)}-${String(sha).slice(0, 12)}`;

/** The sandbox spec for one probe job; the id is deterministic so concurrent dispatchers join the same job. */
export function probeSpec({ repo, base, sha, commands, timeoutMs, budgetMs = null, env = {} }) {
  const spec = { sha, commands, timeoutMs, budgetMs, out: RESULT_FILE };
  return {
    id: probeJobId(repo, base, sha), batch: null, priority: "borrow", image: null,
    repo: { slug: repo ?? null, url: repo ? `https://github.com/${repo}.git` : null, ref: base }, // #7017: the entrypoint clones with `--branch`, which takes no sha; the program checks out the exact sha
    cache: null, env: { ...env, BASEPROBE_SPEC: JSON.stringify(spec) },
    command: ["node", "-e", PROBE_PROGRAM], result_file: RESULT_FILE,
  };
}

/** Router verdict-cache client over any `http(method, path, body) -> {status, data}`. Errors are a miss, never thrown. */
export function routerVerdicts(http) {
  const path = ({ repo, base, sha }) => `/basered?${new URLSearchParams({ repo: repo ?? "", base, sha })}`;
  return {
    async get(k) { try { const r = await http("GET", path(k)); return r.status === 200 && r.data?.verdict?.sha === k.sha ? r.data.verdict : null; } catch { return null; } },
    async put(k, verdict) { try { await http("PUT", path(k), { verdict }); } catch { /* a cache: the next dispatcher recomputes */ } },
  };
}

/** `http(method, path, body)` for the router's verdict cache: bearer from the router config, JSON in and out. */
export function routerHttp({ endpoint, token = null }, fetchFn = globalThis.fetch) {
  const root = String(endpoint ?? "").replace(/\/+$/, "");
  return async (method, path, body) => {
    const res = await fetchFn(`${root}${path}`, { method, headers: { accept: "application/json", ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    let data = null; try { const t = await res.text(); data = t ? JSON.parse(t) : null; } catch { data = null; }
    return { status: res.status, data };
  };
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Pool-backed counterpart of probeBase. Returns the verdict for the exact current base sha, `{pending: true, sha, red: false}` while the
 * sandbox job runs (admission waits, no stale verdict is served), or `{red: false, sha, noVerdict: {state, detail}}` when no evidence exists (#7048: `state`
 * is `running` when the job outlasted the wait and `ended` when it gave none; `detail` says which command and how long). #7017: once a probe of a sha failed,
 * that sha holds nothing while retries run in the background, however slow the caller polls, and no wait without a verdict exceeds `maxHoldMs`.
 * #7048: the waited-for job gets limits that fit the wait (probeLimits). A background retry holds nothing, so it keeps the caller's own `timeoutMs`:
 * a check that is slow, not hung, still gets its late verdict. When that times out too, the sha is not probed again. Without a transport it is probeBase.
 * Order: local cache, router cache, in-flight job, new job.
 */
export function makePoolProbe({ transport = null, verdicts = null, fallback = {}, maxWaitMs = 30 * 60_000, pollMs = 5000, maxHoldMs = MAX_HOLD_MS, sleep = sleepMs, now = () => Date.now(), env = {} } = {}) {
  const jobs = new Map(), jobWaitMs = Math.max(maxWaitMs, maxHoldMs);
  let heldSince = null; // first `pending` answer of the current wait; a verdict or a check that ended without one closes it
  const settle = (key, sha, job) => { if (jobs.get(key)?.sha === sha) jobs.set(key, { sha, ...job }); }; // a late job never replaces a newer sha's
  const answered = (v) => { heldSince = null; return v; };
  const hold = (sha, commands) => {
    heldSince ??= now();
    const waited = now() - heldSince;
    if (waited < maxHoldMs) return { pending: true, red: false, sha };
    return { red: false, sha, noVerdict: { state: "running", detail: `the check of ${sha.slice(0, 12)} is still running, ${secs(waited)} after the wait began: ${commands.map((c) => `\`${oneLine(c)}\``).join(", ")}` } };
  };
  const none = (sha, job) => {
    heldSince = null; // #7053: admissions reopen here, so the wait is over: the next base sha gets a full one
    return { red: false, sha, ...(job?.timeouts?.length ? { timeouts: job.timeouts } : {}), noVerdict: { state: "ended", detail: job?.detail ?? "the check job failed", ...(job?.error ? { error: job.error } : {}) } };
  };
  async function work({ repo, base, commands, sha, git, timeoutMs, retry }, key) {
    const spec = probeSpec({ repo, base, sha, commands, ...probeLimits({ waitMs: retry ? jobWaitMs : maxHoldMs, commandMs: timeoutMs }), env }), started = now();
    try {
      await transport.launch(spec);
      const t0 = now();
      let res = null;
      while (now() - t0 < jobWaitMs) {
        res = await transport.result(spec.id).catch(() => null);
        if (Array.isArray(res?.runs) && res.sha === sha) break;
        res = null;
        const st = await transport.status(spec.id).catch(() => "running");
        if (st !== "running") { res = await transport.result(spec.id).catch(() => null); if (Array.isArray(res?.runs) && res.sha === sha) break; res = null; break; }
        await sleep(pollMs);
      }
      if (!res) throw new Error("the check job ended without a result");
      const timeouts = Array.isArray(res.timeouts) ? res.timeouts : [], hung = res.runs.filter((r) => r.timedOut).map((r) => r.command);
      const baseRuns = [];
      for (const r of res.runs) { // #6570 parity with runOnBase: a missing tracked file is a broken probe tree (rc 127, no verdict), not a red base
        let rc = Number.isInteger(r.rc) ? r.rc : 1; const output = String(r.output ?? "");
        if (rc !== 0 && git && await missingTrackedFile({ output, git, sha })) rc = MISSING_RC;
        baseRuns.push({ command: r.command, rc, output });
      }
      const { baseRed } = classifyBaseRed({ failed: commands.map((command) => ({ command })), baseRuns });
      const cmds = baseRed.map((f) => f.command);
      if (hung.length && !cmds.length) throw Object.assign(new Error(timeoutText(timeouts.filter((t) => hung.includes(t.command)))), { timeouts }); // #7048: a command that never finished is no evidence, not a green base
      const att = cmds.length ? await attribute({ failed: baseRuns.filter((b) => cmds.includes(b.command)), git, base: sha }) : null;
      const outputs = Object.fromEntries(baseRuns.filter((b) => cmds.includes(b.command)).map((b) => [b.command, b.output]));
      const verdict = recordBaseVerdict({ repo, base, sha, red: cmds.length > 0, att, commands: cmds, outputs, timeouts, now: now() });
      await verdicts?.put({ repo, base, sha }, verdict);
      settle(key, sha, { verdict });
    } catch (e) { // no evidence: not a red base
      const all = `(check of ${sha.slice(0, 12)}, ${secs(now() - started)} in all)`; // `detail` is posted on issues: a transport error, which can name hosts, stays in `error` for the batch log
      settle(key, sha, { failed: true, failedAt: now(), stop: retry && !!e?.timeouts, ...(e?.timeouts ? { timeouts: e.timeouts, detail: `${e.message} ${all}` } : { detail: `the check job failed before it gave a result ${all}`, error: String(e?.message ?? e).slice(0, 300) }) });
    } finally { transport.destroy?.(spec.id).catch?.(() => {}); }
  }
  return async function poolProbe({ repo, base, commands = [], readSha, git, timeoutMs } = {}) {
    try {
      if (!commands.length) return null;
      if (!transport) return await probeBase({ repo, base, commands, readSha, git, timeoutMs, ...fallback });
      const sha = String((await readSha()) ?? "").trim();
      if (!sha) return null;
      const local = cachedBaseVerdict({ repo, base, sha, now: now() });
      if (local) return answered(local);
      const shared = verdicts ? await verdicts.get({ repo, base, sha }) : null;
      if (shared) return answered(recordBaseVerdict({ ...shared, repo, base, now: now() }));
      const key = `${repo ?? ""}\u0000${base}`, job = jobs.get(key);
      if (job?.sha === sha) {
        if (job.verdict) return answered(job.verdict);
        if (job.pending) return job.failed ? none(sha, job) : hold(sha, commands);
        if (job.stop || now() - job.failedAt < FAIL_RETRY_MS) return none(sha, job);
      }
      const failed = job?.sha === sha; // only a failed job of this sha gets here: its retry holds nothing
      jobs.set(key, failed ? { ...job, pending: true } : { sha, pending: true });
      void work({ repo, base, commands, sha, git, timeoutMs, retry: failed }, key);
      return failed ? none(sha, job) : hold(sha, commands);
    } catch { return null; }
  };
}
