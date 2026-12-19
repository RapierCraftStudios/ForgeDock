// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Outcome-based acceptance (#4399): an issue may declare an acceptance probe, a command plus its pass condition. Once the
 * issue's fix is on the default (production) branch, the probe runs deterministically (no model call, no lane), the
 * result is recorded on the issue as a `FORGE:PROBE` comment, and a fail reopens the issue with the output attached.
 *
 * Declaration: a top-level fenced block in the issue body or a comment by a declarer (the latest comment wins):
 *   ```forge-probe
 *   run: curl -fsS https://example.com/health
 *   pass: exit 0            # default; or `pass: /regex/flags` matched against stdout
 *   timeout: 120            # seconds, capped at 900
 *   ```
 * Only declarers' commands run (`isProbeDeclarer`, fail closed): a human trusted association or trusted login, never a
 * Bot/App, the engine included, since bot-filed text quotes untrusted content (#4468). A block nested in another fence
 * or indented as code is quoted content, not a declaration. The fix commit is the latest
 * trusted FORGE:TRAJECTORY `merged at <sha>`, else the merge commit of the latest merged PR that closes the issue; it is
 * promoted when `git merge-base --is-ancestor <fix> origin/<default>` holds. A recorded result is never re-run for the
 * same fix. The probe gets a minimal env (PATH, HOME, LANG, TMPDIR) plus forge.yaml `acceptance_probe.env` (the repo's
 * designated test identity); those values are masked in the posted output.
 * Triggers: `forgedock probe [issue...]` and a sweep at the start of every `forgedock orchestrate` batch (`--no-probes`).
 */
import { spawn as nodeSpawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseForgeYaml } from "../forge-utils.mjs";
import { isTrustedComment } from "../engine/phases.mjs";
import { noComments } from "./render.mjs";
import { AWAITING_RELEASE_MARKER } from "./merge-close.mjs"; // #6973

export const PROBE_MARKER = "FORGE:PROBE";
export const DEFAULT_TIMEOUT_S = 120;
export const MAX_TIMEOUT_S = 900;
export const OUTPUT_TAIL = 4000;
const BASE_ENV = ["PATH", "HOME", "LANG", "TMPDIR"];

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const isForgeMarker = (body) => /^\s*<!--\s*FORGE:/.test(String(body ?? ""));

/**
 * #4468: the contents of the top-level CommonMark fences of `text` whose info string is `forge-probe`. A fence closes on
 * a line of its own character at least as long; anything inside another fence (a quoted sample) or indented 4+ columns
 * (an indented code block) is content, never a declaration. An unclosed fence yields nothing.
 */
export function fencedBlocks(text, tag = "forge-probe") {
  const blocks = [];
  let open = null;
  for (const line of text.split("\n")) {
    const m = FENCE_RE.exec(line);
    if (!open) {
      if (m && !(m[1][0] === "`" && m[2].includes("`"))) open = { ch: m[1][0], len: m[1].length, lines: m[2].trim() === tag ? [] : null };
    } else if (m && m[1][0] === open.ch && m[1].length >= open.len && !m[2].trim()) {
      if (open.lines) blocks.push(open.lines.join("\n"));
      open = null;
    } else open.lines?.push(line);
  }
  return blocks;
}

const probeBlocks = (text) => fencedBlocks(text, "forge-probe");

/** The last top-level ```forge-probe block of `text`: {run, pass, timeoutS}, or null when absent or malformed. */
export function parseProbe(text) {
  const blocks = probeBlocks(noComments(String(text ?? ""), " ").replace(/\r\n?/g, "\n"));
  if (!blocks.length) return null;
  const fields = {};
  for (const line of blocks[blocks.length - 1].split("\n")) {
    const m = /^\s*(run|pass|timeout)\s*:\s*(.*?)\s*$/i.exec(line);
    if (m && !(m[1].toLowerCase() in fields)) fields[m[1].toLowerCase()] = m[2];
  }
  if (!fields.run) return null;
  let pass = { kind: "exit" };
  const p = (fields.pass ?? "").replace(/\s+#.*$/, "");
  if (p && !/^exit\s+0$/i.test(p)) {
    const r = /^\/(.+)\/([a-z]*)$/.exec(p);
    if (!r) return null;
    try { new RegExp(r[1], r[2]); } catch { return null; }
    pass = { kind: "regex", re: r[1], flags: r[2] };
  }
  let timeoutS = null;
  if (fields.timeout) {
    const t = parseInt(fields.timeout, 10);
    if (!Number.isFinite(t) || t <= 0) return null;
    timeoutS = Math.min(t, MAX_TIMEOUT_S);
  }
  return { run: fields.run, pass, timeoutS };
}

/** REST issue/comment author fields as the trust predicate reads them. */
const actorOf = (o) => ({ association: o?.author_association, type: o?.user?.type, login: o?.user?.login });

/**
 * #4468: who may declare a probe, a command the host runs. Unlike `isTrustedActor` (which trusts every Bot so engine
 * markers count), only a human: association in FORGE_TRAIL_TRUSTED_ASSOCIATIONS (default OWNER,MEMBER,COLLABORATOR;
 * explicitly empty trusts none) or login in FORGE_TRAIL_TRUSTED_LOGINS, never a Bot/App or `[bot]` login, the engine
 * included: the issues it files quote untrusted PR content. Missing author data fails closed.
 */
export function isProbeDeclarer({ association, type, login } = {}) {
  if (!type || type === "Bot" || /\[bot\]$/i.test(String(login ?? ""))) return false;
  const list = (v) => String(v).split(",").map((x) => x.trim()).filter(Boolean);
  return list(process.env.FORGE_TRAIL_TRUSTED_ASSOCIATIONS ?? "OWNER,MEMBER,COLLABORATOR").includes(association ?? "")
    || list(process.env.FORGE_TRAIL_TRUSTED_LOGINS ?? "").includes(login ?? "");
}

/**
 * The probe the issue declares: the latest declarer comment's block, else the body's when its author is a declarer.
 * {probe, source} | {untrusted: true} (a block exists but only from non-declarers) | null.
 */
export function declaredProbe(iss) {
  let untrusted = false;
  for (const c of [...(iss?.comments ?? [])].reverse()) {
    if (isForgeMarker(c?.body)) continue; // the engine's own comments (a FORGE:PROBE output tail) never declare a probe
    const probe = parseProbe(c?.body);
    if (!probe) continue;
    if (isProbeDeclarer(actorOf(c))) return { probe, source: "comment" };
    untrusted = true;
  }
  const probe = parseProbe(iss?.body);
  if (probe) {
    if (isProbeDeclarer(actorOf(iss))) return { probe, source: "body" };
    untrusted = true;
  }
  return untrusted ? { untrusted: true } : null;
}

const OUTCOME_RE = /<!--\s*FORGE:OUTCOME\s+(\{[^]*?\})\s*-->/;
/** The marker line a writer appends to a comment to record a production outcome ("pass" or "fail"). */
export const outcomeMarker = (prod, { sha = "", evidence = "" } = {}) => `<!-- FORGE:OUTCOME ${JSON.stringify({ prod: prod === "fail" ? "fail" : "pass", sha: String(sha), evidence: String(evidence).replace(/<!--|--!?>|[\r\n]+/g, " ").slice(0, 300) })} -->`;
/** {prod, sha, evidence} of a FORGE:OUTCOME marker at the start of a comment body, or null. */
export function outcomeOf(body) {
  const s = String(body ?? "").trimStart();
  const m = OUTCOME_RE.exec(s);
  if (!m || m.index !== 0) return null;
  try {
    const j = JSON.parse(m[1]);
    return j && (j.prod === "fail" || j.prod === "pass") ? { prod: j.prod, sha: String(j.sha ?? ""), evidence: String(j.evidence ?? "") } : null;
  } catch { return null; }
}
/** {fix, result} of a FORGE:PROBE comment body, or null. */
export function probeResultOf(body) {
  const s = String(body ?? "");
  if (!s.trimStart().startsWith(`<!-- ${PROBE_MARKER} -->`)) return null;
  const line = s.split("\n").find((l) => /^\s*`?\{.*"result"/.test(l));
  if (!line) return null;
  try {
    const j = JSON.parse(line.trim().replace(/^`|`$/g, ""));
    return j && (j.result === "pass" || j.result === "fail") ? { fix: String(j.fix ?? ""), result: j.result } : null;
  } catch { return null; }
}

const sameSha = (a, b) => !!a && !!b && (a.startsWith(b) || b.startsWith(a));
export const closesRe = (n) => new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\b:?\\s+(?:[\\w.-]+/[\\w.-]+)?#${n}(?!\\d)`, "i");

/**
 * The fix commit: the NEWEST merge among the trusted FORGE:TRAJECTORY / FORGE:AWAITING_RELEASE (#6973) `merged at <sha>` comments, the
 * merged PRs closing #N, and (#6973: a lane PR opened with `Refs #N` carries no closing keyword) the merged PRs of the lane branch
 * `feat/issue-<N>-lean`. Newest by time (comment `created_at`, PR `mergedAt`), so a later fix after a reopen wins over the first
 * one; equal or missing times keep that order of preference.
 */
export async function fixSha(iss, io, repo) {
  const cands = [];
  const at = (t) => { const ms = Date.parse(t ?? ""); return Number.isFinite(ms) ? ms : 0; };
  for (const c of [...(iss?.comments ?? [])].reverse()) {
    const b = String(c?.body ?? "");
    if (!(b.includes("FORGE:TRAJECTORY") || b.includes(AWAITING_RELEASE_MARKER)) || !isTrustedComment(c)) continue;
    const m = /merged at ([0-9a-f]{7,40})\b/.exec(b);
    if (m) { cands.push({ sha: m[1], at: at(c.created_at), rank: 0 }); break; }
  }
  const prs = (list, keep, rank) => { for (const p of Array.isArray(list) ? list : []) if (p?.mergeCommit?.oid && keep(p)) cands.push({ sha: p.mergeCommit.oid, at: at(p.mergedAt), rank }); };
  try {
    prs(JSON.parse(String(await io.gh(["pr", "list", "-R", repo, "--state", "merged", "--search", `#${iss.number}`, "--json", "number,title,body,mergeCommit,mergedAt", "--limit", "20"]))), (p) => closesRe(iss.number).test(`${p.title ?? ""}\n${p.body ?? ""}`), 1);
  } catch { /* the other sources */ }
  try {
    prs(JSON.parse(String(await io.gh(["pr", "list", "-R", repo, "--state", "merged", "--head", `feat/issue-${iss.number}-lean`, "--json", "number,mergeCommit,mergedAt", "--limit", "20"]))), () => true, 2);
  } catch { /* the other sources */ }
  cands.sort((a, b) => b.at - a.at || a.rank - b.rank);
  return cands[0]?.sha ?? null;
}

/** True when `sha` is an ancestor of origin/<defaultBranch>; any git failure (unknown object) is false. */
export async function onDefault({ sha, defaultBranch, io, cwd }) {
  try { await io.git(["merge-base", "--is-ancestor", sha, `origin/${defaultBranch}`], { cwd }); return true; } catch { return false; }
}

/** forge.yaml `acceptance_probe`: {env: [names], timeoutS, sweepDays, enabled}. */
export function readProbeConfig(cwd = process.cwd()) {
  let c = {};
  try { c = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.acceptance_probe ?? {}; } catch { c = {}; }
  if (typeof c !== "object" || !c) c = {};
  const list = Array.isArray(c.env) ? c.env : String(c.env ?? "").replace(/^\[|\]$/g, "").split(/[\s,]+/);
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return {
    env: list.map((s) => String(s).trim().replace(/^["']|["']$/g, "")).filter((s) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s)),
    timeoutS: Math.min(num(c.timeout_s, DEFAULT_TIMEOUT_S), MAX_TIMEOUT_S),
    sweepDays: num(c.sweep_days, 30),
    enabled: !/^(false|no|off|0)$/i.test(String(c.enabled ?? "true").trim()),
  };
}

/** The probe's environment: the base names plus the allowlisted test identity, nothing else. */
export function probeEnv(allow = [], env = process.env) {
  return Object.fromEntries([...BASE_ENV, ...allow].filter((k) => typeof env[k] === "string").map((k) => [k, env[k]]));
}

/** Run `sh -c <run>` in its own process group; a timeout kills the group. Resolves {code, stdout, stderr, timedOut}. */
export function spawnProbe({ run, cwd, env, timeoutMs }) {
  return new Promise((resolve) => {
    let stdout = "", stderr = "", timedOut = false;
    const child = nodeSpawn("sh", ["-c", run], { cwd, env, detached: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const cap = (s, d) => (s + d).slice(-OUTPUT_TAIL * 4);
    child.stdout.on("data", (d) => { stdout = cap(stdout, d); });
    child.stderr.on("data", (d) => { stderr = cap(stderr, d); });
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } }, timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); resolve({ code: 127, stdout, stderr: `${stderr}${e.message}`, timedOut }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? 1, stdout, stderr, timedOut }); });
  });
}

/** Run a probe: {result: pass|fail, exit, ms, output}. The output tail masks the allowlisted env values. */
export async function runProbe(probe, { cwd, env = {}, mask = [], timeoutS = DEFAULT_TIMEOUT_S, spawn = spawnProbe, now = () => Date.now() } = {}) {
  const t0 = now();
  const r = await spawn({ run: probe.run, cwd, env, timeoutMs: (probe.timeoutS ?? timeoutS) * 1000 });
  const ms = now() - t0;
  let ok = !r.timedOut && r.code === 0;
  if (!r.timedOut && probe.pass?.kind === "regex") ok = new RegExp(probe.pass.re, probe.pass.flags).test(String(r.stdout ?? ""));
  let output = `${r.stdout ?? ""}${r.stderr ? `\n${r.stderr}` : ""}${r.timedOut ? `\n[timed out after ${probe.timeoutS ?? timeoutS}s]` : ""}`;
  for (const v of mask) if (typeof v === "string" && v.length >= 4) output = output.split(v).join("***");
  return { result: ok ? "pass" : "fail", exit: r.timedOut ? null : r.code, ms, output: output.slice(-OUTPUT_TAIL) };
}

/** The FORGE:PROBE comment. */
export function renderProbeComment({ probe, fix, defaultBranch, defaultSha, r }) {
  const fence = "`".repeat(Math.max(3, ...[...String(r.output).matchAll(/`+/g)].map((m) => m[0].length + 1)));
  const pass = probe.pass?.kind === "regex" ? `stdout matches \`/${probe.pass.re}/${probe.pass.flags}\`` : "exit 0";
  return [
    `<!-- ${PROBE_MARKER} -->`,
    `## Acceptance probe: ${r.result}`,
    JSON.stringify({ fix, default_sha: defaultSha, result: r.result, exit: r.exit, ms: r.ms }),
    "",
    `Ran after the fix \`${String(fix).slice(0, 12)}\` reached \`${defaultBranch}\`. Pass condition: ${pass}.${r.result === "fail" ? " The issue is reopened." : ""}`,
    "",
    fence, r.output.trim() || "(no output)", fence,
  ].join("\n");
}

export const POST_DEPLOY_FAILED_LABEL = "post-deploy-failed";
const AWAITING_PROMOTION = "awaiting-promotion";

/** #5704: drop `awaiting-promotion` (the fix is live); best effort, a missing label or no rights changes nothing. */
export async function clearAwaitingPromotion({ io, repo, issue }) {
  try { await io.gh(["issue", "edit", String(issue), "-R", repo, "--remove-label", AWAITING_PROMOTION]); } catch { /* not labelled or no rights */ }
}

/** #5704: the fix is live and its verification failed: `awaiting-promotion` -> `post-deploy-failed` (label created on first use); best effort. */
export async function markPostDeployFailed({ io, repo, issue }) {
  await clearAwaitingPromotion({ io, repo, issue });
  const add = () => io.gh(["issue", "edit", String(issue), "-R", repo, "--add-label", POST_DEPLOY_FAILED_LABEL]);
  try { await add(); } catch {
    try { await io.gh(["label", "create", POST_DEPLOY_FAILED_LABEL, "-R", repo, "--force", "--color", "D93F0B", "--description", "Fix is live but its post-deploy verification failed. Managed by ForgeDock."]); await add(); } catch { /* the comment still shows it */ }
  }
}

/** Read the issue (REST, for author_association) and its comments. */
async function readIssue(issue, repo, io) {
  const iss = JSON.parse(String(await io.gh(["api", `repos/${repo}/issues/${issue}`])));
  const raw = String(await io.gh(["api", `repos/${repo}/issues/${issue}/comments`, "--paginate", "--jq", ".[]"]));
  const comments = raw.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  return { ...iss, number: issue, comments };
}

/**
 * Probe one issue. Outcomes: no-probe | untrusted | unresolved | already-recorded | awaiting-promotion | pass | fail.
 * Writes (comment, reopen) only for pass/fail and never with `dryRun`.
 */
export async function probeIssue({ issue, repo, cwd = process.cwd(), io, defaultBranch, dryRun = false, config = readProbeConfig(cwd), env = process.env, spawn }) {
  const row = (outcome, detail = "", extra = {}) => ({ issue, outcome, detail, ...extra });
  const iss = await readIssue(issue, repo, io);
  const d = declaredProbe(iss);
  if (!d) return row("no-probe");
  if (d.untrusted) return row("untrusted", "forge-probe declared only by untrusted actors; not run");
  const fix = await fixSha(iss, io, repo);
  if (!fix) return row("unresolved", "no fix commit found (FORGE:TRAJECTORY or a merged closing PR)");
  const recorded = iss.comments.filter((c) => isTrustedComment(c)).map((c) => probeResultOf(c.body)).filter(Boolean).reverse()
    .find((p) => sameSha(p.fix, fix));
  if (recorded) return row("already-recorded", `${recorded.result} for ${fix.slice(0, 12)}`, { fix });
  if (!(await onDefault({ sha: fix, defaultBranch, io, cwd }))) return row("awaiting-promotion", `fix ${fix.slice(0, 12)} is not on ${defaultBranch}`, { fix });
  let defaultSha = null;
  try { defaultSha = String(await io.git(["rev-parse", `origin/${defaultBranch}`], { cwd })).trim() || null; } catch { /* recorded as null */ }
  const r = await runProbe(d.probe, { cwd, env: probeEnv(config.env, env), mask: config.env.map((k) => env[k]), timeoutS: config.timeoutS, ...(spawn ? { spawn } : {}) });
  const detail = `exit ${r.exit ?? "timeout"} in ${r.ms}ms`;
  if (dryRun) return row(r.result, `${detail} (dry run: not recorded)`, { fix, defaultBranch, output: r.output });
  const body = renderProbeComment({ probe: d.probe, fix, defaultBranch, defaultSha, r });
  let note = "";
  if (r.result === "fail") {
    try { await io.gh(["issue", "reopen", String(issue), "-R", repo]); } catch (e) { note = `; reopen failed: ${String(e?.message ?? e).slice(0, 120)}`; }
  }
  await io.gh(["issue", "comment", String(issue), "-R", repo, "--body", body]);
  await (r.result === "fail" ? markPostDeployFailed : clearAwaitingPromotion)({ io, repo, issue }); // #5704
  return row(r.result, detail + note, { fix, defaultBranch });
}

/** The default branch: forge.yaml `branches.default`, else GitHub's. */
export async function resolveDefaultBranch({ repo, io, cwd = process.cwd() }) {
  try {
    const b = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.branches?.default;
    if (typeof b === "string" && b.trim()) return b.trim();
  } catch { /* GitHub's */ }
  return String(await io.gh(["repo", "view", repo, "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"])).trim() || null;
}

/**
 * Probe `issues`, or (none given) the issues closed within `sweepDays` that mention `forge-probe`, capped at `limit`.
 * Sequential: probes hit production. Never throws per issue: an error is an `error` row.
 */
export async function sweepProbes({ repo, cwd = process.cwd(), io, issues = null, limit = 50, sinceDays = null, dryRun = false, config = readProbeConfig(cwd), now = () => Date.now(), env = process.env, spawn, onResult = null } = {}) {
  if (!config.enabled && !issues?.length) return [];
  const defaultBranch = await resolveDefaultBranch({ repo, io, cwd });
  if (!defaultBranch) throw new Error("no default branch");
  let list = issues;
  if (!list?.length) {
    const since = new Date(now() - (sinceDays ?? config.sweepDays) * 86400000).toISOString().slice(0, 10);
    const found = JSON.parse(String(await io.gh(["issue", "list", "-R", repo, "--state", "closed", "--search", `forge-probe in:body,comments closed:>=${since}`, "--limit", String(limit), "--json", "number"])));
    list = (Array.isArray(found) ? found : []).map((i) => i.number).filter(Number.isInteger);
  }
  if (!list.length) return [];
  try { await io.git(["fetch", "origin", defaultBranch], { cwd }); } catch { /* offline: the local ref */ }
  const rows = [];
  for (const issue of list) {
    try { rows.push(await probeIssue({ issue, repo, cwd, io, defaultBranch, dryRun, config, env, spawn })); } catch (e) {
      rows.push({ issue, outcome: "error", detail: `probe #${issue}: ${String(e?.message ?? e).slice(0, 140)}` });
    }
    try { if (!dryRun) await onResult?.(rows[rows.length - 1]); } catch { /* an event sink never fails the sweep (#4630) */ }
  }
  return rows;
}

const GROUPS = [["pass", "pass"], ["fail", "fail (reopened)"], ["awaiting-promotion", "awaiting promotion"], ["unresolved", "unresolved fix"], ["untrusted", "untrusted (not run)"], ["error", "error"]];
/** One line, e.g. `probes: pass #A; fail (reopened) #B; awaiting promotion #C`; "" when nothing ran or waits. */
export function formatProbeSummary(rows) {
  // #5080: an error row names its cause (the probe step and message) instead of a bare issue number
  const ref = (r) => r.outcome === "error" && String(r.detail ?? "").trim() ? `#${r.issue} (${String(r.detail).replace(/\s+/g, " ").trim().slice(0, 120)})` : `#${r.issue}`;
  const parts = GROUPS.map(([k, label]) => [label, (rows ?? []).filter((r) => r.outcome === k).map(ref)])
    .filter(([, l]) => l.length).map(([label, l]) => `${label} ${l.join(" ")}`);
  return parts.length ? `probes: ${parts.join("; ")}` : "";
}
