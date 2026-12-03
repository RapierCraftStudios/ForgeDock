// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Flake policy for managed releases (#5568, epic #5549 5.5, I15/I20/I29, R2). Pure functions plus `gh`-injected reads; no model call.
 * Flips and infra signatures go to `flakes.json` (on `_active`); an infra flake is rerun once per job inside `ci.rerun_budget_min`;
 * a repeated flake files one `flake` issue, and only then may a test be quarantined (expiring, capped, never an unskippable class).
 */
import { createHash } from "node:crypto";
import { readActive, updateActive } from "./release-ledger.mjs";

import { stampBody } from "./origin-stamp.mjs";
export const FLAKE_LABEL = "flake";
export const FLAKE_MARKER = "FORGE:FLAKE";
export const UNSKIPPABLE_CLASSES = ["migration", "security", "rollback", "backup-restore", "secrets"];
const DAY_MS = 86_400_000;
const json = (s) => { try { return JSON.parse(String(s)); } catch { return null; } };
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };

/** Known infra signatures (artifact upload outage, runner cancel, Postgres init race, apt/network). */
export const INFRA_SIGNATURES = [
  ["artifact-upload", /artifact.*(upload|storage)|upload-artifact|unable to upload/i],
  ["runner-cancel", /runner.*(lost communication|shutdown|received a shutdown signal)|operation was canceled|the job was canceled/i],
  ["postgres-init", /pg_isready|database system is starting up|connection refused.*5432|postgres.*(not ready|init)/i],
  ["network", /ETIMEDOUT|ECONNRESET|EAI_AGAIN|apt-get.*(failed|unable)|temporary failure in name resolution|could not resolve host|502 bad gateway|503 service unavailable/i],
];

/** forge.yaml policy -> {rerunBudgetMin, quarantineAfter, windowDays, quarantineDays, quarantineMax, unskippable}. */
export function parseFlakeConfig(policy) {
  const ci = policy?.ci ?? {}, f = ci.flake ?? {}, q = policy?.quarantine ?? {};
  return {
    rerunBudgetMin: num(ci.rerun_budget_min, 0), quarantineAfter: num(f.quarantine_after, 3), windowDays: num(f.window_days, 14),
    quarantineDays: num(q.days, 14), quarantineMax: num(q.max, 15), unskippable: [...UNSKIPPABLE_CLASSES, ...(Array.isArray(ci.unskippable) ? ci.unskippable : [])],
  };
}

/** True when `check` is, or is under (`class:x`, `class/x`), an unskippable class; the one matcher for exempt and quarantine. */
export const isUnskippable = (check, classes = UNSKIPPABLE_CLASSES) => classes.some((c) => check === c || check.startsWith(`${c}:`) || check.startsWith(`${c}/`));

/** @returns {{class: "infra"|"unknown", signature: string|null}} from failure text (log tail or annotations). */
export function classifyFailure(text) {
  const hit = INFRA_SIGNATURES.find(([, re]) => re.test(String(text ?? "")));
  return hit ? { class: "infra", signature: hit[0] } : { class: "unknown", signature: null };
}
/** #6015: a deploy or rehearsal workflow is never a CI flake: its failures go through release-deploy recover (classify, file, bounded rerun). */
export const isDeployWorkflow = (name) => /deploy|rehears|migrat/i.test(String(name ?? ""));

const STEP_SECRETS = /decrypt|sops|secrets?\b|age[- ]key|gpg/i, STEP_SSH = /\bssh\b|scp\b|rsync/i;
const LOG_SECRETS = /failed to decrypt|decryption failed|sops.*(error|failed)|no matching keys|cannot decrypt|age: error/i;
const LOG_SSH = /permission denied \(publickey|ssh: connect to host|ssh_exchange_identification|kex_exchange_identification|host key verification failed|ssh: .*(timed out|refused)/i;

/** The step named by the first `--log-failed` line (`job<TAB>step<TAB>time line`) or the first failed step of `steps` [{name, conclusion}]. */
function failedStepName(steps, log) {
  const s = (steps ?? []).find((x) => x?.conclusion === "failure" || x?.conclusion === "timed_out");
  if (s?.name) return String(s.name);
  const m = /^[^\t\n]*\t([^\t\n]+)\t/m.exec(String(log ?? ""));
  return m ? m[1].trim() : null;
}

/**
 * #6015: name the failed deploy step (DEPLOY_FREEZE / LIVE_CHECK semantics of #5560 via `reason`). Pure.
 * Secrets decrypt, SSH, rehearsal, migration, freeze and live-check failures are never transient; only a network/infra signature
 * (shared INFRA_SIGNATURES or `sigs`) in some other step is. @returns {{class, transient: boolean, step: string|null, excerpt: string}}
 */
export function classifyFailedStep({ steps, log, reason, sigs } = {}) {
  const text = String(log ?? ""), step = failedStepName(steps, text), name = step ?? "";
  const excerpt = text.trim().slice(-400), out = (cls, transient = false) => ({ class: cls, transient, step, excerpt });
  if (/DEPLOY_FREEZE|\bfreeze\b/i.test(String(reason ?? ""))) return out("freeze");
  if (/LIVE_CHECK/.test(String(reason ?? ""))) return out("live-check");
  if (STEP_SECRETS.test(name) || LOG_SECRETS.test(text)) return out("secrets");
  if (STEP_SSH.test(name) || (!step && LOG_SSH.test(text))) return out("ssh");
  if (/rehears/i.test(name)) return out("rehearsal");
  if (/migrat/i.test(name) || (!step && /migrat/i.test(text))) return out("migration");
  const configured = (sigs ?? []).some((x) => { try { return new RegExp(x, "i").test(text); } catch { return text.includes(x); } });
  if (INFRA_SIGNATURES.some(([, re]) => re.test(text)) || configured) return out("infra", true);
  return /migrat/i.test(text) ? out("migration") : out("deterministic");
}

export const signatureHash = (check, test, signature) => createHash("sha256").update([check, test ?? "", signature ?? ""].join("\0")).digest("hex").slice(0, 16);

/** Same-SHA flips in `runs` [{sha, check, test?, conclusion, id, at}]: a check that failed and then passed on one sha. */
export function detectSameShaFlip(runs) {
  const by = new Map();
  for (const r of [...runs].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
    const k = `${r.sha}\0${r.check}\0${r.test ?? ""}`, g = by.get(k) ?? { fail: [], flipped: false, r };
    if (r.conclusion === "failure") g.fail.push(r); else if (r.conclusion === "success" && g.fail.length) g.flipped = true;
    g.runs = [...(g.runs ?? []), r.id]; by.set(k, g);
  }
  return [...by.values()].filter((g) => g.flipped).map((g) => ({ check: g.r.check, test: g.r.test ?? null, sha: g.r.sha, run_ids: g.runs }));
}

/** One `flakes.json` entry. */
export const flakeEntry = ({ check, test = null, signature = null, kind, sha = null, runIds = [], at, rerun = false, attempt = null, reuseForfeited = false }) =>
  ({ check, test, signature, signature_hash: signatureHash(check, test, signature), kind, sha, run_ids: runIds, at, ...(rerun ? { rerun: true } : {}), ...(attempt != null ? { attempt } : {}), ...(reuseForfeited ? { reuse_forfeited: "deploy test reuse forfeited" } : {}) });

/** Append entries to `flakes.json` and the `_active` `flakes` key in one commit. */
export async function recordFlakes(lctx, entries, now = Date.now()) {
  if (!entries.length) return { ok: true, recorded: 0 };
  const r = await updateActive(lctx, ["flakes"], (a) => {
    const flakes = [...(a.flakes ?? []), ...entries];
    return { patch: { flakes }, files: { "flakes.json": `${JSON.stringify({ updated: new Date(now).toISOString(), flakes }, null, 2)}\n` } };
  });
  return r.ok ? { ok: true, recorded: entries.length } : { ok: false, error: r.refused ?? "lost the race recording flakes" };
}

/** #6014: a release-PR CI run is rerun at most this many times (Actions run_attempt 1 is the first run, so attempt 3 is the last allowed). */
export const RERUN_ATTEMPT_CAP = 2;

/** @param {{attempt?: number|null, cap?: number}} p @returns {{allow: boolean, why: string}} refuse once `attempt - 1` reruns have already happened. */
export function attemptGuard({ attempt, cap = RERUN_ATTEMPT_CAP }) {
  const n = Number(attempt);
  if (!Number.isFinite(n) || n < 1) return { allow: true, why: "attempt unknown" };
  if (n - 1 >= cap) return { allow: false, why: `run is on attempt ${n}: already rerun ${n - 1} times (cap ${cap}); needs a recorded classification and a filed issue for the failing job` };
  return { allow: true, why: `attempt ${n}, ${n - 1} of ${cap} reruns used` };
}

/**
 * Which failed jobs to `rerun --failed`: infra class only, once per job (`done` = keys of jobs already rerun), and only while the
 * minutes already spent stay inside `ci.rerun_budget_min`. Every job gets a decision, so a skipped rerun is never silent.
 * @param {{jobs: {key, name, class, minutes?}[], done?: Set|string[], spentMin?: number, budgetMin: number}} p
 */
export function planRerun({ jobs, done = [], spentMin = 0, budgetMin }) {
  const seen = new Set(done);
  let spent = spentMin;
  return jobs.map((j) => {
    if (j.attempt != null) { const g = attemptGuard({ attempt: j.attempt }); if (!g.allow) return { ...j, rerun: false, capped: true, why: g.why }; }
    if (j.class !== "infra") return { ...j, rerun: false, why: "not an infra flake" };
    if (seen.has(j.key)) return { ...j, rerun: false, why: "already rerun once" };
    const cost = j.minutes ?? 0;
    if (!(budgetMin > 0) || spent + cost > budgetMin) return { ...j, rerun: false, why: `ci.rerun_budget_min ${budgetMin} exhausted (${spent} spent)` };
    spent += cost; seen.add(j.key);
    return { ...j, rerun: true, why: "infra flake, first rerun" };
  });
}

const targetOf = (f) => f.test ? `${f.check}:${f.test}` : f.check;

/** Targets with >= quarantine_after flips inside window_days: [{target, check, test, count, evidence}]. Infra reruns do not count as flips. */
export function repeatedFlakes(flakes, cfg, now = Date.now()) {
  const groups = new Map();
  for (const f of flakes ?? []) {
    if (f.kind !== "flip" && f.kind !== "test") continue;
    if (now - Date.parse(f.at) > cfg.windowDays * DAY_MS) continue;
    const g = groups.get(targetOf(f)) ?? { target: targetOf(f), check: f.check, test: f.test ?? null, count: 0, evidence: [] };
    g.count++; g.evidence.push(...(f.run_ids ?? [])); groups.set(g.target, g);
  }
  return [...groups.values()].filter((g) => g.count >= cfg.quarantineAfter);
}

/**
 * Quarantine report for the test engine (#5710): the targets `repeatedFlakes` finds, each still run. `mode` `report`
 * (default) keeps every one blocking; `non-blocking` is the repo's opt-in, and never applies to an unskippable class
 * (as a check name, or as a path segment of the test file); `off` reports nothing.
 * @returns {{target, check, test, count, evidence, blocking: boolean, why: string}[]}
 */
export function quarantineReport(flakes, { mode = "report", quarantineAfter = 3, windowDays = 14, unskippable = UNSKIPPABLE_CLASSES, issues } = {}, now = Date.now()) {
  if (mode === "off") return [];
  const open = issues === undefined ? null : new Set(issues);
  return repeatedFlakes(flakes, { quarantineAfter, windowDays }, now).map((g) => {
    const locked = isUnskippable(g.target, unskippable) || unskippable.some((c) => String(g.test ?? "").split("/").includes(c));
    const unfiled = open !== null && !open.has(g.target);
    const blocking = mode !== "non-blocking" || locked || unfiled;
    const why = locked ? "unskippable class: stays blocking" : mode !== "non-blocking" ? "report only: still blocking" : unfiled ? "no open flake issue: still blocking" : "non-blocking: flake issue is open, still run";
    return { ...g, blocking, why };
  });
}

/**
 * #6375: which of the `failed` tests (check `tests`) may not block: the report's non-blocking targets, i.e. repeated flips with an
 * open flake issue (`openIssues` = targets) and no unskippable class. Every other failure stays blocking. Pure.
 * @returns {{test: string, blocking: boolean, why: string}[]}
 */
export function quarantineVerdict({ failed = [], flakes = [], cfg = {}, openIssues = [] }, now = Date.now()) {
  const rep = new Map(quarantineReport(flakes, { ...cfg, issues: openIssues }, now).map((q) => [q.target, q]));
  return [...new Set(failed)].map((test) => {
    const q = rep.get(`tests:${test}`);
    return q ? { test, blocking: q.blocking, why: q.why } : { test, blocking: true, why: "not a repeated flake: blocking" };
  });
}

/**
 * #6375: file one `flake` issue per repeated-flip target (idempotent through the marker; unskippable targets are skipped) and
 * return the targets that now have an open issue, capped at `cfg.quarantineMax` (most flips first).
 * @returns {Promise<{filed: {target, issue, created}[], issues: string[]}>}
 */
export async function quarantineFlakes({ gh, repo, flakes, cfg, now = Date.now() }) {
  const rep = repeatedFlakes(flakes, cfg, now).sort((a, b) => b.count - a.count).slice(0, num(cfg.quarantineMax, 15));
  const filed = [];
  for (const g of rep) {
    if (!canQuarantine({ target: g.target, exemptions: {}, issueLabels: [FLAKE_LABEL], cfg, now }).ok) continue;
    const r = await fileFlakeIssue({ gh, repo, target: g.target, evidence: g.evidence, count: g.count, cfg });
    if (r?.issue) filed.push({ target: g.target, issue: r.issue, created: r.created });
  }
  return { filed, issues: filed.map((f) => f.target) };
}

const markerFor = (target) => `<!-- ${FLAKE_MARKER} target=${target} -->`;

/** The open `flake` issue of `target`, else a new one (label `flake`, evidence). @returns {{issue, created}|null} null for an unskippable target. */
export async function fileFlakeIssue({ gh, repo, target, evidence = [], count = 0, owner = null, cfg }) {
  if (isUnskippable(target, cfg?.unskippable)) return null;
  const mark = markerFor(target);
  const open = json(await gh(["issue", "list", "--repo", repo, "--label", FLAKE_LABEL, "--state", "open", "--json", "number,body", "--limit", "100"])) ?? [];
  const found = open.find((i) => String(i.body ?? "").includes(mark));
  if (found) return { issue: found.number, created: false };
  const body = `${mark}\nRepeated flake: \`${target}\` flipped ${count} time(s) inside the window.${owner ? `\nOwner: ${owner}` : ""}\nRuns: ${evidence.join(", ") || "none"}\n`;
  const url = String(await gh(["issue", "create", "--repo", repo, "--label", FLAKE_LABEL, "--title", `flake: ${target} is flaky`, "--body", stampBody(body, "release-flakes")])).trim();
  return { issue: Number(/(\d+)$/.exec(url)?.[1]) || null, created: true };
}

/** An exemption is live until `until`; a quarantine also lapses `quarantine.days` after it was recorded (fail closed: blocking again). */
export function isLive(e, cfg, now = Date.now()) {
  if (!e || !(Date.parse(e.until) > now)) return false;
  return e.mode !== "quarantine" || now - Date.parse(e.at) <= cfg.quarantineDays * DAY_MS;
}
export const activeQuarantines = (exemptions, cfg, now = Date.now()) => Object.entries(exemptions ?? {}).filter(([, e]) => e?.mode === "quarantine" && isLive(e, cfg, now)).map(([k]) => k);

/**
 * May `target` be quarantined? Refused for an unskippable class, without an existing open `flake` issue, or at the cap.
 * @returns {{ok: true} | {ok: false, why: string}}
 */
export function canQuarantine({ target, exemptions, issueLabels = [], issueOpen = true, cfg, now = Date.now() }) {
  if (isUnskippable(target, cfg.unskippable)) return { ok: false, why: `${target} is an unskippable class and can never be quarantined` };
  if (!issueOpen || !issueLabels.includes(FLAKE_LABEL)) return { ok: false, why: `quarantine needs an open issue labelled ${FLAKE_LABEL} (file it first)` };
  const live = activeQuarantines(exemptions, cfg, now);
  if (live.length >= cfg.quarantineMax && !live.includes(target)) return { ok: false, why: `quarantine cap ${cfg.quarantineMax} reached` };
  return { ok: true };
}

/** I29: a run that needed an in-runner retry or a rerun (a `FLAKE:` annotation) never writes a cache marker. */
export const shouldWriteMarker = ({ retried = false, flakeAnnotated = false, rerun = false, passed = true } = {}) => passed && !retried && !flakeAnnotated && !rerun;

/** Live flakes ledger from `_active` (empty when unreadable). */
export async function readFlakes(lctx) { try { return (await readActive(lctx)).flakes ?? []; } catch { return []; } }
