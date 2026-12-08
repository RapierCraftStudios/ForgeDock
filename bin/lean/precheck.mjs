// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Pre-PR declared check commands (#4240), one round (#4331): the commands run concurrently up to the host worker cap,
 * each timed, inside one total budget. #4344: the worker cap is shared, not multiplied (k running commands get
 * max(1, floor(N / k)) workers each), and `acquire` takes one heavy-step slot per running command. A command that never
 * started before the budget ran out, or that the budget cut short, is left to CI (`deferred-to-ci`), never a failure.
 * Repo-agnostic: commands are opaque `bash -c` strings run through the injected `run`.
 * #4364: `planPrecheck` is the one selection and budget rule shared by the engine's pre-PR round and `forgedock check`,
 * which the builder runs in-session (`selfCheck`); `worktreeFingerprint` tells whether that run saw the final tree.
 */
import { createHash } from "node:crypto";
import { loadavg, cpus } from "node:os";
import { scopeChecks, selectCommands, mergeChecks } from "./testmap.mjs";
import { LOG_CAP } from "./verify.mjs";

const TIMEOUT_RC = 124;
/**
 * #5332: a check that hit its own timeout even after the one longer retry (rc 124) is host load, not a failing check.
 * `failed` are the real failures (builder-visible, ci.red); `timedOut` are left to CI or end a recoverable timeout code.
 */
export function splitPrecheckResults(results) {
  const list = Array.isArray(results) ? results : [];
  const unrunnable = list.filter((r) => isUnrunnableCheck(r));
  return { failed: list.filter((r) => r.rc !== 0 && r.rc !== TIMEOUT_RC && !unrunnable.includes(r)), timedOut: list.filter((r) => r.rc === TIMEOUT_RC), unrunnable };
}

/** #6693: label of a check the environment cannot run (event and anomaly code; the lane continues, CI stays the gate). */
export const ENV_UNRUNNABLE = "env.unrunnable";
const PYTEST_CMD = /\bpy\.?test\b/;
// a runner that found nothing to run or cannot load a dependency before any test starts; a missing relative module is the builder's, so only bare packages count
const UNRUNNABLE_OUTPUT = /No tests found, exiting|No test files found|Error \[ERR_MODULE_NOT_FOUND\]: Cannot find package '[^'./][^']*' imported from|ImportError while loading conftest|ERROR: file or directory not found/;

/** #6693: pytest rc 4 (usage/conftest error) or 5 (nothing collected), or a runner's no-tests / missing-package output on a non-zero exit: environment, never a builder failure. rc 1 (a real failure) and 124 are not. */
export function isUnrunnableCheck({ command, rc, output } = {}) {
  if (!Number.isInteger(rc) || rc === 0 || rc === TIMEOUT_RC) return false;
  if ((rc === 4 || rc === 5) && PYTEST_CMD.test(String(command ?? ""))) return true;
  return UNRUNNABLE_OUTPUT.test(String(output ?? ""));
}

/** #6693: stable digest of a failing check's output with timings, counts, paths and hashes masked, to tell an identical repeat from a changed failure. */
export function checkFailureSignature(output) {
  const norm = String(output ?? "").replace(/\/(?:[\w.@-]+\/)+/g, "/").replace(/\b[0-9a-f]{7,40}\b/g, "H").replace(/\d+(?:\.\d+)?/g, "N").replace(/\s+/g, " ").trim();
  return createHash("sha256").update(norm).digest("hex").slice(0, 16);
}

/** #5332: names each timed-out command and its limit (the `(timed out after Ns)` the run reported, i.e. the retry's, else `limitMs`). */
export function timedOutDetail(timedOut, limitMs) {
  return (timedOut ?? []).map((t) => {
    const m = /\(timed out after (\d+)s\)/.exec(String(t.output ?? "")), s = m ? Number(m[1]) : Number(limitMs) > 0 && Number.isFinite(Number(limitMs)) ? Math.round(Number(limitMs) / 1000) : null;
    return `\`${t.command}\` (timed out${s ? ` after ${s} s` : ""}, exit 124)`;
  }).join(", ");
}

/** #4364: the engine's check plan for `forgedock check` (written beside contract.json) and the CLI's last run record. */
export const CHECK_PLAN_FILE = ".forge-lean/check-plan.json";
export const SELF_CHECK_FILE = ".forge-lean/self-check.json";
/** #4390: full output of each failing check command (`forgedock check`, the engine's precheck round). */
export const CHECK_LOG_DIR = ".forge-lean/logs";

/** rc of a command killed by its timeout (effects.mjs runCheckCommand). */

/** Ceiling of a load-scaled retry timeout. */
const MAX_RETRY_MS = 3600000;

/** Host load per core, from the OS; the default `load` of `runWithTimeoutRetry`. */
const hostLoad = () => ({ load1: loadavg()[0], cores: cpus().length || 1 });

/**
 * #4589: the timeout of the one retry after a command hit its own timeout: `perMs * max(2, ceil(load1 / cores))`, at most
 * 3600 s and never below `perMs`. Deterministic; a timed-out command has no measured duration, so load scales it.
 */
export function retryTimeoutMs({ perMs, load1, cores }) {
  const per = Number(perMs);
  if (!(per > 0) || !Number.isFinite(per)) return per;
  const factor = Math.max(2, Math.ceil((Number(load1) || 0) / (Number(cores) > 0 ? Number(cores) : 1)));
  return Math.max(per, Math.min(per * factor, MAX_RETRY_MS));
}

/**
 * #4589: a check timeout (rc 124) is a busy host, not a failing command: run `run(timeoutMs)`, and when it timed out on its
 * own, once more with `retryTimeoutMs`. `left` (ms still available in a round budget) caps the retry; an exhausted budget, or a retry the budget cut
 * short, is `cut` (left to CI); a budget with room for no longer retry leaves the first rc 124 a failure (#4620). A repeated timeout keeps rc 124 and says it was infrastructure. Other rcs are never retried.
 * @param {(timeoutMs:number) => Promise<{rc:number, output?:string}>} run
 * @returns {Promise<{r:{rc:number, output?:string}, retried:boolean, cut:boolean}>}
 */
export async function runWithTimeoutRetry(run, timeoutMs, { left = () => Infinity, load = hostLoad } = {}) {
  const r = await run(timeoutMs);
  if (r?.rc !== TIMEOUT_RC || !(timeoutMs > 0) || !Number.isFinite(timeoutMs)) return { r, retried: false, cut: false };
  let want = timeoutMs;
  try { want = retryTimeoutMs({ perMs: timeoutMs, ...load() }); } catch { /* no load reading: the minimum factor */ want = timeoutMs * 2; }
  const room = left();
  if (!(room > 0)) return { r, retried: false, cut: true }; // the budget is spent: CI runs it
  const t2 = Math.min(want, room);
  if (!(t2 > timeoutMs)) return { r, retried: false, cut: false }; // #4620: no room for a longer retry; its own timeout stays a failure
  const r2 = await run(t2);
  const cut = r2?.rc === TIMEOUT_RC && t2 < want;
  if (r2?.rc === TIMEOUT_RC && !cut) return { r: { ...r2, output: `${String(r2.output ?? "")}\n(infra timeout: host load, not a code failure; retried once with ${Math.round(t2 / 1000)}s)` }, retried: true, cut };
  return { r: r2, retried: true, cut };
}

/**
 * @param {{commands:string[], parallelism?:number, budgetMs:number, perCommandMs:number, now?:() => number,
 *   acquire?:() => Promise<{release?:Function}|null>,
 *   run:(a:{command:string, timeoutMs:number, workers:number}) => Promise<{rc:number, output?:string}>}} p
 *   acquire: awaited per command before its timeout is computed (the wait counts against the budget); a throw runs ungated
 * @returns {Promise<{results:{command:string, rc:number, output:string, ms:number}[], deferred:string[], ms:number}>}
 *   results in input order (commands that ran and were not cut by the budget); deferred in input order
 */
export async function runChecks({ commands, parallelism = 1, budgetMs, perCommandMs, now = () => Date.now(), acquire, run, load }) {
  const list = Array.isArray(commands) ? commands : [];
  const workers = Math.max(1, Math.floor(Number(parallelism)) || 1);
  const k = Math.max(1, Math.min(workers, list.length)), share = Math.max(1, Math.floor(workers / k));
  const start = now(), deadline = start + (Number(budgetMs) > 0 ? Number(budgetMs) : 0);
  const per = Number(perCommandMs) > 0 ? Number(perCommandMs) : Infinity;
  const slots = new Array(list.length).fill(null);
  let next = 0;
  /** One command, once its slot (if any) is held: the slot wait counts against the budget. */
  async function runOne(command) {
    const left = deadline - now();
    if (left <= 0) return { deferred: true };
    const timeoutMs = Math.min(per, left), t = now();
    let r;
    try {
      if (timeoutMs >= per) { // #4589: its own timeout, not the budget's: one longer retry
        const x = await runWithTimeoutRetry((ms) => run({ command, timeoutMs: ms, workers: share }), timeoutMs, { left: () => deadline - now(), ...(load ? { load } : {}) });
        if (x.cut) return { deferred: true };
        r = x.r;
      } else r = await run({ command, timeoutMs, workers: share });
    } catch (e) { r = { rc: 127, output: String(e?.message ?? e) }; }
    const rc = Number.isInteger(r?.rc) ? r.rc : 1;
    // the budget, not the command's own timeout, cut it short: CI runs it
    if (rc === TIMEOUT_RC && timeoutMs < per) return { deferred: true };
    return { command, rc, output: String(r?.output ?? ""), ms: Math.max(0, now() - t) };
  }
  async function worker() {
    while (next < list.length) {
      const i = next++, command = list[i];
      if (deadline - now() <= 0) { slots[i] = { deferred: true }; continue; }
      let g = null;
      try { g = acquire ? await acquire() : null; } catch { g = null; }
      try { slots[i] = await runOne(command); } finally { try { g?.release?.(); } catch { /* fail-open */ } }
    }
  }
  await Promise.all(Array.from({ length: Math.min(workers, list.length) }, worker));
  const results = [], deferred = [];
  slots.forEach((s, i) => { if (s?.deferred) deferred.push(list[i]); else if (s) results.push(s); });
  return { results, deferred, ms: Math.max(0, now() - start) };
}

/**
 * #4331 batch-report line: pre-PR check wall time summed over the rows' `precheck_ms`, and the commands deferred to CI
 * (`precheck_deferred`). Null when no lane ran pre-PR checks.
 */
export function formatPrecheckSummary(rows) {
  const ran = (rows ?? []).filter((r) => Number.isFinite(r?.precheck_ms) && r.precheck_ms >= 0);
  if (!ran.length) return null;
  const ms = ran.reduce((a, r) => a + r.precheck_ms, 0);
  const deferred = ran.reduce((a, r) => a + (Number.isInteger(r.precheck_deferred) ? r.precheck_deferred : 0), 0);
  return `precheck: ${(ms / 60000).toFixed(1)}m total over ${ran.length} lane${ran.length === 1 ? "" : "s"}${deferred ? `, ${deferred} deferred to CI` : ""}`;
}

/**
 * #4364: the pre-PR commands and budget for a round: `scopeChecks` over the trimmed learned commands (a mapped learned
 * command runs only when its globs match a changed file); budget lean.precheck.max_minutes, else
 * verify.precheck_total_seconds (default 600 s); per command verify.precheck_timeout_seconds. #4585: `invariants`
 * (verify.invariants) are appended unscoped after the selected commands, deduped; the test map never drops them.
 * @returns {{commands:string[], source:string, added:number, dropped:string[], selected:number, invariants?:number, budgetMs:number, perCommandMs:number}}
 */
export function planPrecheck({ testMap = null, files = [], learned = [], maxMinutes, verify = {}, invariants = verify?.invariants }) {
  const list = (Array.isArray(learned) ? learned : []).map((c) => String(c ?? "").trim()).filter(Boolean);
  const s = scopeChecks(testMap, files, list);
  const inv = (Array.isArray(invariants) ? invariants : []).map((c) => String(c ?? "").trim()).filter(Boolean);
  const withInv = mergeChecks(inv, s.commands);
  const m = inv.length ? { ...s, commands: withInv.commands } : s;
  const max = Number(maxMinutes);
  const budgetMs = (max > 0 ? max * 60 : Number(verify.precheckTotalSeconds) || 600) * 1000;
  return { ...m, ...(inv.length ? { invariants: inv.length } : {}), selected: testMap ? selectCommands(testMap, files).length : 0, budgetMs, perCommandMs: (Number(verify.precheckTimeoutSeconds) || 300) * 1000 };
}

const lines = (out) => String(out ?? "").split("\n").map((x) => x.trim()).filter(Boolean);

/**
 * #4364: content fingerprint of the worktree against merge-base(base, HEAD): sha256 over the sorted (path, blob sha or
 * "deleted") pairs of every tracked path that differs (committed, staged or not) plus untracked non-ignored files,
 * `.forge-lean/` excluded. Committing after a check leaves it unchanged; any edit changes it.
 * @param {{git:(args:string[]) => Promise<string>, base:string}} p
 */
export async function worktreeFingerprint({ git, base }) {
  const mb = String(await git(["merge-base", base, "HEAD"])).trim();
  const keep = (f) => !f.startsWith(".forge-lean/");
  const deleted = new Set(lines(await git(["diff", "--name-only", "--diff-filter=D", mb])).filter(keep));
  const paths = [...new Set([...lines(await git(["diff", "--name-only", mb])), ...lines(await git(["ls-files", "-o", "--exclude-standard"]))])].filter(keep).sort();
  const live = paths.filter((f) => !deleted.has(f)), blobs = new Map();
  for (let i = 0; i < live.length; i += 200) {
    const part = live.slice(i, i + 200), shas = lines(await git(["hash-object", "--", ...part]));
    part.forEach((f, j) => blobs.set(f, shas[j] ?? ""));
  }
  return createHash("sha256").update(paths.map((f) => `${f}\0${blobs.get(f) ?? "deleted"}`).join("\n")).digest("hex");
}

/** #4364: 'skipped' (no record), 'stale' (another tree), 'red' (this tree, failing) or 'green' (this tree, passing). */
export function selfCheckState(record, fingerprint) {
  if (!record || typeof record !== "object" || !record.fingerprint) return "skipped";
  if (record.fingerprint !== fingerprint) return "stale";
  return record.ok === true ? "green" : "red";
}

/**
 * #4364 `forgedock check`: the contract's validate commands (reported `ci`, not run, in verify.mode ci, as the engine
 * accepts them on a CI-verified head), then the planned pre-PR commands under the plan's budget, both through
 * `runChecks` with the same worker cap. No heavy slot is taken here: the heavy shims on the builder's PATH gate the
 * heavy binaries. ok = every command that ran exited 0 (deferred and `ci` are not failures, as in the engine).
 * @param {{contract:object, plan:{mode?:string, commands:string[], budgetMs:number, perCommandMs:number}, parallelism?:number, now?:() => number, run:Function}} p
 */
export async function selfCheck({ contract, plan, parallelism = 1, now = () => Date.now(), run, review = [] }) {
  const vals = (Array.isArray(contract?.validate) ? contract.validate : []).filter((v) => v && String(v.command ?? "").trim());
  const ci = plan?.mode === "ci", per = Number(plan?.perCommandMs) > 0 ? Number(plan.perCommandMs) : 300000;
  const validate = [];
  if (ci) for (const v of vals) validate.push({ id: v.id, command: String(v.command), status: "ci" });
  else if (vals.length) {
    const cmds = vals.map((v) => String(v.command));
    // as the engine's validate rerun: each command its own timeout, no round budget
    const r = await runChecks({ commands: cmds, parallelism, budgetMs: Infinity, perCommandMs: per, now, run });
    const byCmd = new Map(r.results.map((x) => [x.command, x]));
    for (const v of vals) { const x = byCmd.get(String(v.command)); validate.push(x ? { id: v.id, ...x } : { id: v.id, command: String(v.command), status: "deferred-to-ci" }); }
  }
  const pre = await runChecks({ commands: plan?.commands ?? [], parallelism, budgetMs: plan?.budgetMs ?? 0, perCommandMs: per, now, run });
  const commands = [...pre.results];
  // #5345: the reviewer's deterministic findings (selfreview.mjs) are failures of the check, so a red tree is never sent to review
  const ok = [...validate, ...commands].every((x) => x.status || x.rc === 0) && review.length === 0;
  return { ok, validate, commands, deferred: pre.deferred, ...(review.length ? { review } : {}) };
}

/** #4390: summary lines naming a failing test, as common runners print them (pytest, TAP/node --test, jest/vitest, go, cargo). */
const FAIL_ID_RE = /^\s*(?:FAILED |ERROR |not ok \d|FAIL |[✕×✗] |--- FAIL: |test \S.* \.\.\. FAILED)/;
export const QUIET_TAIL_LINES = 40;

/**
 * #4390 quiet-output contract: one failure as its last `lines` lines (at most `maxChars`, cut marked with `…`), the
 * failing-test-id lines found anywhere in the output (deduped, at most `maxIds`) and, when given, the full log's path.
 */
export function quietFailure(output, { lines = QUIET_TAIL_LINES, maxChars = Infinity, logPath = null, maxIds = 30 } = {}) {
  const all = String(output ?? "").split("\n");
  while (all.length && !all[all.length - 1].trim()) all.pop();
  const from = Math.max(0, all.length - lines);
  let tail = all.slice(from).join("\n");
  const cut = from > 0 || tail.length > maxChars;
  if (tail.length > maxChars) tail = tail.slice(-maxChars);
  const ids = [...new Set(all.filter((l) => FAIL_ID_RE.test(l)).map((l) => l.trim().slice(0, 300)))];
  const out = [tail ? `${cut ? "…" : ""}${tail}` : "(no output)"];
  if (ids.length) out.push(`failing tests:\n${ids.slice(0, maxIds).map((l) => `  ${l}`).join("\n")}${ids.length > maxIds ? `\n  … and ${ids.length - maxIds} more` : ""}`);
  if (logPath) out.push(`full log: ${logPath}`);
  return out.join("\n");
}

/** #6107: masks credential-looking text before a check's output reaches a needs-human comment or the run log. Generic patterns only. */
export function redactSecrets(text) {
  return String(text ?? "")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted private key]")
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr|github_pat|glpat|xox[abprs]|npm|AKIA|ASIA)[_-]?[A-Za-z0-9_-]{12,}/g, "[redacted]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{8,}/gi, "$1 [redacted]")
    .replace(/\b([A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|private[_-]?key|credential|authorization)[A-Za-z0-9_.-]*)(["']?\s*[:=]\s*["']?)[^\s"',}]{4,}/gi, "$1$2[redacted]")
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/[^\s:@\/]+:)[^\s@\/]+@/gi, "$1[redacted]@");
}

/**
 * #6107: one failed check as park/run-log text: its name (a CI job name, else the command) and the last `lines` lines of
 * its output, secrets redacted, within `maxChars`.
 */
export function checkFailureTail(f, { name = null, lines = QUIET_TAIL_LINES, maxChars = 4000 } = {}) {
  const label = name ? `${name} (\`${f.command}\`)` : `\`${f.command}\``;
  return `\n\nFailing check ${label}, exit ${f.rc}, last ${lines} lines of its output:\n${redactSecrets(quietFailure(f.output, { lines, maxChars }))}`;
}

/** #4364: the compact pass/fail table `forgedock check` prints; #4390: each failure quiet (`quietFailure`), within `cap` chars. */
export function formatCheckTable(r, cap = LOG_CAP) {
  const word = (x) => (x.status === "ci" ? "CI" : x.status ? "DEFERRED" : x.rc === 0 ? "PASS" : `FAIL exit ${x.rc}`);
  const rows = [...(r.validate ?? []).map((x) => ({ ...x, label: `${x.id} ${x.command}` })), ...(r.commands ?? []).map((x) => ({ ...x, label: x.command })),
    ...(r.deferred ?? []).map((c) => ({ command: c, label: c, status: "deferred-to-ci" }))];
  const out = rows.map((x) => `${word(x).padEnd(12)} ${Number.isFinite(x.ms) ? `${(x.ms / 1000).toFixed(1)}s`.padStart(7) : "".padStart(7)}  ${x.label}`);
  const failed = rows.filter((x) => !x.status && x.rc !== 0);
  const per = Math.max(500, Math.floor(cap / Math.max(1, failed.length))); // verify.mjs capLogs share
  for (const f of failed) out.push("", `--- ${f.label} (exit ${f.rc})`, quietFailure(f.output, { maxChars: per, logPath: f.logPath ?? null }));
  for (const f of r.review ?? []) out.push(`FAIL review  ${f.code}: ${f.detail}`);
  for (const f of r.conformance ?? []) out.push(`FAIL conformance  ${f.code}: ${f.detail}`);
  out.push("", r.ok ? "check: PASS" : `check: FAIL (${failed.length + (r.review?.length ?? 0) + (r.conformance?.length ?? 0)} failing)`);
  return out.join("\n");
}
