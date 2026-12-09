// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `forgedock issue-watch` (#4765): named, scoped, capped watches that claim matching open issues and feed them to lanes.
 * One watch = one (repo, name) with its own dir `~/.forge/watch/<repo>/<name>/` (or `FORGEDOCK_WATCH_DIR`), lock and
 * `status.json`; `~/.forge/watch/<repo>/claims.json` is the repo-wide registry that gives an issue at most one claim across
 * watches. Selectors, caps and the lane rule are pure functions; gh, the clock and lane/batch launching are injected (`io`).
 * `mode: per-issue` runs `forgedock run-issue` per claim; `mode: batch` `--add`s claims into one long-lived orchestrate
 * batch (batch.mjs `addIssues`, so K, the `Depends on` DAG and the report apply) and starts a new one after it reports.
 * No LLM calls, except `mode: triage` (#5558, issuewatch-triage.mjs), which only classifies and labels and never claims.
 */
import { routeEscalation, ROUTES } from "./escalation-route.mjs";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync } from "node:fs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeAtomic, batchRoot, openBatch, listBatches } from "./batch.mjs";
import { milestoneSlug, readBranches, isDefaultLane, defaultBranches, DEFAULT_STAGING_BRANCH, DEFAULT_FEATURE_PATTERN } from "./lane.mjs";
import { postDeployOnly } from "./prefilter.mjs";
import { designHold } from "./pagegate.mjs"; // #5442
import { releaseTick, formatDryRun } from "./issuewatch-release.mjs";
import { triageTick } from "./issuewatch-triage.mjs";
import { releaseRoot } from "./release.mjs";
import { loadPolicy } from "./decision-engine.mjs";
import { decisionContext, decisionsActive, decisionStep, decisionCounts, formatDecisionDryRun, claimsUsed } from "./issuewatch-decisions.mjs";
import { repairMergedParked, repairReopenedTerminal } from "./merged-park.mjs";
import { reconcileClaims, remediateStep, reclaimStep, redriveStep, claimCounts, stuckClaims, formatStuck } from "./issuewatch-reconcile.mjs";
import { APP_SLUG } from "../init-repo.mjs";
import { noComments } from "./render.mjs";
import { engineFiledReason } from "./engine-filed.mjs";
import { heldReason } from "./hold.mjs";
import { listAssociations } from "./gh-assoc.mjs";
import { verifyMerge, verifyComment } from "./issuewatch-verify.mjs";
import { percentile } from "./efficiency.mjs";
import { hasPromotionEvidence } from "./promotion-evidence.mjs";
import { resolveDefaultBranch } from "./probe.mjs";
import { DEFAULT_SKIP_LABELS, isPullRequest, searchesPullRequests, skipLabelHit, closingPrIssues, releaseInFlight, watchLiveness, alertDeadWatches, resolveOnPath } from "./issuewatch-parity.mjs";

const WATCH_KEYS = ["milestone", "labels", "exclude_labels", "search", "title_regex", "since", "version", "lane", "max_issues", "max_inflight", "until", "mode", "parallel", "include_followups", "postdeploy_rollup", "threshold", "immediate", "max_release_issues", "theme_map", "tracker", "sweep_needs_human", "max_launches", "trust_app", "trust_app_labels", "trust_authors", "skip_labels", "release_pause", "max_remediations", "triage.max_per_hour", "triage"];
export const TRUSTED = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const RETRIES = 3;
const readFile = (f) => readFileSync(f, "utf8");
const JUDGE_TIMEOUT_MS = 120_000; // a hung `claude --print` must not stall the watch round
const CLAUDE_MAX_BUFFER = 8 * 1024 * 1024;
const PENDING_START_MS = 10 * 60000; // #5425: how long a slow `orchestrate` start may take to create its batch before the claims are released
const VERIFY_WAIT_MS = 60 * 60000; // floor and fallback of how long a merge commit's CI may stay pending before verification fails
const VERIFY_WAIT_CAP_MS = 6 * 60 * 60000;
const VERIFY_WAIT_FACTOR = 3; // window = p90 of recent CI run minutes x this

/** Verify window (ms) from recent CI run durations in minutes: p90 x 3, floored at 60 min, capped at 6 h; no history = 60 min. */
export function verifyWindowMs(minutes) {
  const sorted = (Array.isArray(minutes) ? minutes : []).map(Number).filter((m) => Number.isFinite(m) && m > 0).sort((a, b) => a - b);
  const p90 = percentile(sorted, 0.9);
  return p90 === null ? VERIFY_WAIT_MS : Math.min(VERIFY_WAIT_CAP_MS, Math.max(VERIFY_WAIT_MS, Math.round(p90 * VERIFY_WAIT_FACTOR * 60000)));
}
const readJson = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };

// ── config ───────────────────────────────────────────────────────────────────────────────────────────────────
const scalar = (v) => {
  const s = String(v ?? "").replace(/\s+#.*$/, "").trim();
  if (/^\{.*\}$/.test(s)) return Object.fromEntries(s.slice(1, -1).split(",").map((x) => x.split(/:(.*)/s).slice(0, 2).map((y) => scalar(y))).filter(([k]) => k).map(([k, v]) => [k, v !== "" && Number.isFinite(Number(v)) ? Number(v) : v]));
  if (/^\[.*\]$/.test(s)) return s.slice(1, -1).split(",").map((x) => scalar(x)).filter((x) => x !== "");
  return s.replace(/^(["'])(.*)\1$/, "$2");
};

/** The `issue_watch.watches.<name>.<key>` block of forge.yaml text (three nesting levels, which parseForgeYaml does not read): `{name: {key: value}}`. */
export function parseWatches(raw) {
  const out = {};
  let inSec = false, inWatches = false, cur = null, sub = null;
  for (const line of String(raw ?? "").split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(line)) continue;
    const indent = /^\s*/.exec(line)[0].length;
    const m = /^\s*([A-Za-z_][\w.-]*):\s*(.*)$/.exec(line);
    if (!m) continue;
    if (indent === 0) { inSec = m[1] === "issue_watch"; inWatches = false; cur = null; continue; }
    if (!inSec) continue;
    if (indent <= 2) { inWatches = m[1] === "watches"; cur = null; continue; }
    if (!inWatches) continue;
    if (indent <= 4) { cur = m[1]; out[cur] = {}; sub = null; continue; }
    if (indent <= 6) sub = null;
    if (cur && sub) { out[cur][sub][m[1]] = scalar(m[2]); continue; }
    if (cur && m[1] === "theme_map" && m[2] === "") { out[cur].theme_map = {}; sub = "theme_map"; continue; } // one nested block: theme -> rule list
    if (cur) out[cur][m[1]] = scalar(m[2]);
  }
  return out;
}

/** Validate one watch and return it with defaults; throws on an unknown key, bad mode, regex, date or number. */
export function validateWatch(name, cfg = {}) {
  if (!NAME_RE.test(String(name))) throw new Error(`invalid watch name ${JSON.stringify(name)}`);
  for (const k of Object.keys(cfg)) if (!WATCH_KEYS.includes(k)) throw new Error(`watch ${name}: unknown key ${k}`);
  const list = (v) => (Array.isArray(v) ? v : v ? String(v).split(",").map((x) => x.trim()).filter(Boolean) : []);
  const int = (k, d) => {
    if (cfg[k] === undefined || cfg[k] === "") return d;
    const n = Number(cfg[k]);
    if (!Number.isInteger(n) || n < 1) throw new Error(`watch ${name}: ${k} must be a positive integer`);
    return n;
  };
  const parallel = int("parallel", 4);
  const w = { name, milestone: cfg.milestone || null, labels: list(cfg.labels), exclude_labels: list(cfg.exclude_labels), search: cfg.search || null, title_regex: cfg.title_regex || null,
    since: cfg.since || null, version: cfg.version ? String(cfg.version) : null, lane: cfg.lane || null, max_issues: int("max_issues", null), max_inflight: int("max_inflight", cfg.mode === "batch" ? parallel : 4), // #5425: a batch watch takes up to its K at once
    until: cfg.until || null, mode: cfg.mode || "per-issue", parallel, include_followups: cfg.include_followups || "none", postdeploy_rollup: cfg.postdeploy_rollup ? Number(String(cfg.postdeploy_rollup).replace("#", "")) : null,
    max_launches: int("max_launches", null), max_remediations: int("max_remediations", 10), // #5467: remediation lanes per watch
 sweep_needs_human: cfg.sweep_needs_human === true || String(cfg.sweep_needs_human).toLowerCase() === "true",
    trust_app: cfg.trust_app === true || String(cfg.trust_app).toLowerCase() === "true", trust_app_labels: list(cfg.trust_app_labels), trust_authors: list(cfg.trust_authors).map((l) => l.toLowerCase().replace(/^app\//, "").replace(/\[bot\]$/, "")), // #6338
    skip_labels: cfg.skip_labels === undefined ? (cfg.mode === "batch" ? DEFAULT_SKIP_LABELS : []) : list(cfg.skip_labels), // #5313: the bash watcher's skip list; batch watches take it by default
    release_pause: cfg.release_pause === undefined ? ["batch", "triage"].includes(cfg.mode) : /^true$/i.test(String(cfg.release_pause)) };
  if (cfg.sweep_needs_human !== undefined && !/^(true|false)$/i.test(String(cfg.sweep_needs_human))) throw new Error(`watch ${name}: sweep_needs_human must be true or false`);
  if (cfg.release_pause !== undefined && !/^(true|false)$/i.test(String(cfg.release_pause))) throw new Error(`watch ${name}: release_pause must be true or false`);
  if (searchesPullRequests(w.search)) throw new Error(`watch ${name}: search must not select pull requests (a watch claims issues only)`);
  if (cfg.trust_app !== undefined && !/^(true|false)$/i.test(String(cfg.trust_app))) throw new Error(`watch ${name}: trust_app must be true or false`);
  if (w.trust_app_labels.length && !w.trust_app) throw new Error(`watch ${name}: trust_app_labels needs trust_app: true`);
  if (!["per-issue", "batch", "release", "triage"].includes(w.mode)) throw new Error(`watch ${name}: mode must be per-issue, batch, release or triage`);
  const tcfg = cfg.triage && typeof cfg.triage === "object" ? cfg.triage : {}; // #5558: `triage.max_per_hour` (flat key) or `triage: {max_per_hour: n}`
  const tph = cfg["triage.max_per_hour"] ?? tcfg.max_per_hour;
  for (const k of Object.keys(tcfg)) if (k !== "max_per_hour") throw new Error(`watch ${name}: unknown triage key ${k}`);
  if (tph !== undefined && !(Number.isInteger(Number(tph)) && Number(tph) >= 1)) throw new Error(`watch ${name}: triage.max_per_hour must be a positive integer`);
  if (tph !== undefined && w.mode !== "triage") throw new Error(`watch ${name}: triage.max_per_hour needs mode: triage`);
  w.triage_max_per_hour = tph === undefined ? null : Number(tph);
  if (w.mode === "release") validateRelease(name, cfg, w, int);
  else for (const k of ["threshold", "immediate", "max_release_issues", "theme_map", "tracker"]) if (cfg[k] !== undefined) throw new Error(`watch ${name}: ${k} needs mode: release`);
  if (!["none", "defer-only"].includes(w.include_followups)) throw new Error(`watch ${name}: include_followups must be none or defer-only`);
  if (w.title_regex) { try { new RegExp(w.title_regex); } catch { throw new Error(`watch ${name}: invalid title_regex`); } }
  for (const k of ["until", "since"]) if (w[k] && !Number.isFinite(Date.parse(w[k]))) throw new Error(`watch ${name}: ${k} is not an ISO time`);
  if (w.version && !/^\d+\.\d+$/.test(w.version)) throw new Error(`watch ${name}: version must be x.y`);
  if (w.postdeploy_rollup != null && !(Number.isInteger(w.postdeploy_rollup) && w.postdeploy_rollup > 0)) throw new Error(`watch ${name}: postdeploy_rollup must be an issue number`);
  return w;
}

/** `mode: release` keys: threshold {min_issues,min_score,max_age_days}, immediate [label:x|priority:Px], max_release_issues, theme_map {theme: [label:|path:|scope:]}, tracker. */
function validateRelease(name, cfg, w, int) {
  const th = cfg.threshold && typeof cfg.threshold === "object" ? cfg.threshold : {};
  for (const k of Object.keys(th)) if (!["min_issues", "min_score", "max_age_days"].includes(k)) throw new Error(`watch ${name}: unknown threshold key ${k}`);
  for (const [k, v] of Object.entries(th)) if (!(Number(v) > 0)) throw new Error(`watch ${name}: threshold.${k} must be a positive number`);
  w.threshold = Object.fromEntries(Object.entries(th).map(([k, v]) => [k, Number(v)]));
  w.immediate = (Array.isArray(cfg.immediate) ? cfg.immediate : cfg.immediate ? [cfg.immediate] : []).map(String);
  for (const r of w.immediate) if (!/^(label:.+|priority:P[0-3])$/i.test(r)) throw new Error(`watch ${name}: immediate entry ${r} must be label:<name> or priority:P0..P3`);
  if (!Object.keys(w.threshold).length && !w.immediate.length) throw new Error(`watch ${name}: mode release needs a threshold or immediate trigger`);
  w.max_release_issues = int("max_release_issues", 40);
  const tm = cfg.theme_map && typeof cfg.theme_map === "object" ? cfg.theme_map : {};
  w.theme_map = Object.fromEntries(Object.entries(tm).map(([t, rules]) => [t, [].concat(rules).map(String)]));
  for (const [t, rules] of Object.entries(w.theme_map)) for (const r of rules) if (!/^(label|path|scope):.+/.test(r)) throw new Error(`watch ${name}: theme_map.${t} rule ${r} must be label:, path: or scope:`);
  w.tracker = cfg.tracker ? Number(String(cfg.tracker).replace("#", "")) : null;
  if (w.tracker != null && !(Number.isInteger(w.tracker) && w.tracker > 0)) throw new Error(`watch ${name}: tracker must be an issue number`);
}

/** All watches of a forge.yaml text, validated. */
export const loadWatches = (raw) => Object.fromEntries(Object.entries(parseWatches(raw)).map(([n, c]) => [n, validateWatch(n, c)]));

// ── selectors ────────────────────────────────────────────────────────────────────────────────────────────────
export const labelNames = (i) => (i.labels ?? []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean);

/** An issue's target version: x.y from its milestone title, else from a `version:x.y` label; null when none. */
export function issueVersion(issue) {
  const m = /(\d+\.\d+)/.exec(issue.milestone?.title ?? "");
  if (m) return m[1];
  for (const l of labelNames(issue)) { const v = /^version:(\d+\.\d+)$/i.exec(l); if (v) return v[1]; }
  return null;
}

/** The first selector `issue` fails, as a reason (`missing label x`, `excluded label x`, ...), or null when all match. `search` is applied by gh, not here. */
export function selectorMiss(issue, sel) {
  const names = labelNames(issue);
  if (sel.milestone === "none" ? issue.milestone : sel.milestone && milestoneSlug(issue.milestone?.title) !== milestoneSlug(sel.milestone)) return "milestone";
  const missing = (sel.labels ?? []).find((l) => !names.includes(l));
  if (missing !== undefined) return `missing label ${missing}`;
  const excluded = (sel.exclude_labels ?? []).find((l) => names.includes(l));
  if (excluded !== undefined) return `excluded label ${excluded}`;
  if (sel.title_regex && !new RegExp(sel.title_regex).test(issue.title ?? "")) return "title_regex";
  if (sel.since && !(Date.parse(issue.createdAt) >= Date.parse(sel.since))) return "since";
  if (sel.version && issueVersion(issue) !== sel.version) return "version";
  return null;
}

/**
 * #5469: `Map<issue, PR number>` of open PRs to `repo` that close an issue from a head branch the pipeline did not use
 * (anything but `feat/issue-<n>-lean`): the hand-built PRs `orchestrate --adopt` takes over. A failed read is an empty map.
 */
export async function foreignClosingPrs(gh, repo) {
  const out = new Map();
  try {
    for (const pr of JSON.parse(String(await gh(["pr", "list", "-R", repo, "--state", "open", "--limit", "200", "--json", "number,headRefName,closingIssuesReferences"]))) ?? [])
      for (const r of pr.closingIssuesReferences ?? []) if (pr.headRefName && pr.headRefName !== `feat/issue-${r.number}-lean` && !out.has(r.number)) out.set(r.number, pr.number);
  } catch { /* no adoption without a clean read */ }
  return out;
}

/** #5313: why the bash watcher's rules skip `issue` (a PR, a skip label, an open closing PR), or null. */
export function parityMiss(issue, watch, closing = new Map()) {
  if (isPullRequest(issue)) return "pull request (a watch claims issues only)";
  const held = heldReason(issue); // #6426: forge:hold, in every mode and whatever skip_labels says; a hold, not a stall
  if (held) return held;
  const dh = designHold(issue.labels); // #5442: page work waits for an approved design, whatever skip_labels says
  if (dh) return `design_pending: ${dh} (run /design; design:approved lifts the hold)`;
  const ef = engineFiledReason(issue, [], { ledger: false }); // #6302: marker / env title, in every mode and whatever trust_app or skip_labels say
  if (ef) return `engine-filed (${ef})`;
  const l = skipLabelHit(issue, watch.skip_labels);
  if (l) return `skip label ${l}`;
  return closing.has(issue.number) ? `open closing PR #${closing.get(issue.number)}` : null;
}

/** AND of every set selector. `search` is applied by gh, not here. */
export const matchesSelectors = (issue, sel) => !selectorMiss(issue, sel);

const CHECK_RE = /^\s*[-*]\s+\[ \]\s+(.*)$/;
/** True when the body has an unchecked `— defer` checklist item. */
export const hasUnresolvedDefer = (body) => noComments(body).split("\n").some((l) => { const t = CHECK_RE.exec(l)?.[1]; return t != null && /\s[—-]+\s*defer\b/.test(t); });

// Bot authorship comes from the author only, never the body: a `FORGE:DEFERRED` marker in an outsider's issue is not
// the App. `gh` reports the ForgeDock App as a bare login with no `[bot]` suffix (#4467), so it is matched by slug.
const bareLogin = (i) => String(i.author?.login ?? "").trim().toLowerCase().replace(/^app\//, "").replace(/\[bot\]$/, "");
export const isBot = (i) => { const l = String(i.author?.login ?? ""); return /\[bot\]$|^app\//i.test(l) || i.author?.is_bot === true || bareLogin(i) === APP_SLUG; };
/** #5088: the issue's author is this repo's ForgeDock App (`app/<slug>`, `<slug>[bot]` or the bare slug); never another bot. */
// Release review of #5123 (AUTH-1): the slug alone is a username anyone could register. Require a bot signal too: the
// REST/gh forms `<slug>[bot]` / `app/<slug>`, or `is_bot: true` (gh --json author) for the bare GraphQL login.
export const isOwnApp = (i) => {
  if (bareLogin(i) !== APP_SLUG) return false;
  const l = String(i.author?.login ?? "").trim();
  return /\[bot\]$|^app\//i.test(l) || i.author?.is_bot === true;
};
const isFollowup = (i) => /^follow-up\b/i.test(i.title ?? "");

/** {kind, reason}: `kind` as classifyIssue returns it; `reason` says why (shown by the per-issue/batch `--dry-run`). */
function classifyWhy(issue, watch) {
  const login = issue.author?.login ?? "unknown";
  if (isBot(issue)) {
    if (isFollowup(issue)) { // trust_app never overrides the follow-up rules: a post-deploy-only follow-up folds, never claims (#5088 K3)
      if (watch.include_followups !== "defer-only") return { kind: null, reason: `bot follow-up by ${login} (include_followups: none)` };
      if (postDeployOnly(issue.body)) return watch.postdeploy_rollup ? { kind: "fold", reason: "post-deploy-only follow-up" } : { kind: null, reason: "post-deploy-only follow-up (no postdeploy_rollup)" };
      return hasUnresolvedDefer(issue.body) ? { kind: "claim", reason: "defer follow-up" } : { kind: null, reason: "bot follow-up without an unchecked defer item" };
    }
    if ((watch.trust_authors ?? []).includes(bareLogin(issue))) { // #6338: an explicitly listed bot (e.g. github-actions); default empty
      const wl = watch.trust_app_labels ?? [];
      if (wl.length && !labelNames(issue).some((l) => wl.includes(l))) return { kind: null, reason: `bot author ${login} (trust_app_labels not matched)` };
      return { kind: "claim", reason: `trusted bot author ${login} (trust_authors)` };
    }
    if (!watch.trust_app || !isOwnApp(issue)) return { kind: null, reason: `bot author ${login}` };
    const want = watch.trust_app_labels ?? [];
    if (want.length && !labelNames(issue).some((l) => want.includes(l))) return { kind: null, reason: `bot author ${login} (trust_app_labels not matched)` };
    return { kind: "claim", reason: "ForgeDock App author (trust_app)" };
  }
  return TRUSTED.has(issue.authorAssociation) ? { kind: "claim", reason: `trusted author (${issue.authorAssociation})` } : { kind: null, reason: `untrusted author ${login} (${issue.authorAssociation ?? "unknown"})` };
}

/**
 * `claim` (a lane/batch takes it), `fold` (post-deploy-only follow-up for the rollup), or null (not for this watch).
 * #5088: with `trust_app: true` an issue the repo's own ForgeDock App authored is claimed (narrowed by `trust_app_labels`).
 */
export const classifyIssue = (issue, watch) => classifyWhy(issue, watch).kind;

/** `milestone/<slug>` (forge.yaml feature pattern) for a milestone issue, else staging; a pinned `lane:` wins but is never a default branch. Throws on a default-branch lane. */
export function laneFor(issue, watch, { branches = {}, defaults = [] } = {}) {
  const staging = branches.staging || DEFAULT_STAGING_BRANCH;
  const slug = issue.milestone?.title ? milestoneSlug(issue.milestone.title) : "";
  const lane = watch.lane || (slug ? (branches.featurePattern || DEFAULT_FEATURE_PATTERN).replace("{slug}", slug) : staging);
  if (isDefaultLane(lane, defaults)) throw new Error(`lane ${lane} is a default branch; a watch never targets it`);
  return lane;
}

/** Order `issues` so an issue named in another's `Depends on #N` line comes after it (stable otherwise). */
export function dagOrder(issues) {
  const nums = new Set(issues.map((i) => i.number));
  const deps = (i) => [...String(i.body ?? "").matchAll(/^\s*(?:[-*]\s*)?\**depends on\**:?\s*(.+)$/gim)].flatMap((m) => [...m[1].matchAll(/#(\d+)/g)].map((x) => +x[1])).filter((n) => nums.has(n) && n !== i.number);
  const out = [], seen = new Set();
  const visit = (i, stack = new Set()) => {
    if (seen.has(i.number) || stack.has(i.number)) return;
    stack.add(i.number);
    for (const d of deps(i)) visit(issues.find((x) => x.number === d), stack);
    seen.add(i.number); out.push(i);
  };
  issues.forEach((i) => visit(i));
  return out;
}

// ── state: dir, lock, claims ───────────────────────────────────────────────────────────────────────────────────
export const watchRoot = (env = process.env) => env.FORGEDOCK_WATCH_DIR || join(homedir(), ".forge", "watch");
export const repoDir = (repo, env = process.env) => join(watchRoot(env), String(repo).replace("/", "__"));
export const watchDir = (repo, name, env = process.env) => join(repoDir(repo, env), name);

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };

/** Take the (repo, name) lock; throws when a live watcher on this host holds it. A dead holder is taken over. @returns {() => void} release */
export function acquireLock(dir, { pid = process.pid, host = hostname(), alive = pidAlive } = {}) {
  const f = join(dir, "lock");
  const held = readJson(f);
  if (held && held.host === host && held.pid !== pid && alive(held.pid)) throw new Error(`watch already running (pid ${held.pid}); lock ${f}`);
  writeAtomic(f, JSON.stringify({ pid, host }) + "\n");
  return () => { const now = readJson(f); if (now?.pid === pid) { try { writeAtomic(f, "{}\n"); } catch { /* best effort */ } } };
}

/**
 * Claim `issue` for `name` in the repo-wide registry; false when another watch already has it. Serialised across processes by a
 * mkdir lock. Idempotent for the holder: the registry is written before the watch saves its own state or launches, so after a
 * crash or a throwing launch the same watch re-claims its issue on the next pass instead of losing it (release #4820 BUG-1).
 */
export function claimIssue(rdir, issue, name) {
  const lock = join(rdir, "claims.lock");
  mkdirSync(rdir, { recursive: true });
  for (let i = 0; ; i++) {
    try { mkdirSync(lock); break; } catch (e) { if (e.code !== "EEXIST" || i > 200) throw e; sleepSync(10); }
  }
  try {
    const f = join(rdir, "claims.json");
    const claims = readJson(f) ?? {};
    if (claims[issue]) return claims[issue] === name;
    claims[issue] = name;
    writeAtomic(f, JSON.stringify(claims) + "\n");
    return true;
  } finally { rmdirSync(lock); }
}

/** Verify closed issue `n` (see tick); a pending result waits up to the CI-derived window (verifyWindowMs) from the first attempt. */
async function verifyClosed({ n, repo, io, state, now, lane }) {
  const comments = JSON.parse(String(await io.gh(["issue", "view", String(n), "-R", repo, "--json", "comments"]))).comments ?? [];
  let r = await verifyMerge({ gh: io.gh, repo, lane, issue: n, comments, ...(io.requiredChecks ? { requiredChecks: io.requiredChecks } : {}) });
  state.verifyFrom = { ...(state.verifyFrom ?? {}) };
  state.verifyFrom[n] ??= now;
  if (r.status === "pending") {
    let minutes = null;
    try { minutes = (await io.ciDurations?.(repo, lane)) ?? null; } catch { minutes = null; } // best effort: unreadable = the 60 min floor
    const wait = verifyWindowMs(minutes);
    if (now - state.verifyFrom[n] < wait) return;
    r = { ...r, status: "failed", evidence: [...r.evidence, `FAIL: still unverified after ${Math.round(wait / 60000)} min${wait === VERIFY_WAIT_MS ? "" : " (window from recent CI run p90)"}`] };
  }
  // Side effects first, state last: a failed gh call throws with the issue still closed and in pendingVerify, so the next tick
  // resumes (state.escalation records the finished steps). Reopen is last because only closed issues are revisited.
  const settled = () => { state.pendingVerify = state.pendingVerify.filter((x) => x !== n); delete state.verifyFrom[n]; };
  if (r.status === "unmerged") { settled(); state.closed.push(n); return; }
  if (r.status === "verified") {
    await io.gh(["issue", "comment", String(n), "-R", repo, "--body", verifyComment(r, now)]);
    settled(); state.merged.push(n); state.verified.push(n); return;
  }
  // #6336/#6365: merged upstream of the lane and not promoted yet is a wait, not a failed merge. A bare awaiting-promotion label only counts when the
  // base mismatch is the sole failure (r.baseMismatch: green, not review-degraded); a review-degraded PR or a red check escalates whatever the label says.
  const byRoute = r.route === "promotion";
  let waiting = byRoute;
  if (!waiting && r.baseMismatch) try { // #6680: a bare label is a wait only with evidence (a merged PR off the default branch)
    if ((JSON.parse(String(await io.gh(["issue", "view", String(n), "-R", repo, "--json", "labels"]))).labels ?? []).some((l) => (l?.name ?? l) === "awaiting-promotion")) {
      const def = await resolveDefaultBranch({ repo, io });
      waiting = !!def && await hasPromotionEvidence({ n, repo, io, def, comments });
    }
  } catch { waiting = false; }
  if (routeEscalation({ promotionWait: waiting }).route === ROUTES.AWAITING_PROMOTION) { // #6336: merged on a branch that still has to be promoted: wait, no needs-human, no reopen
    state.escalation = { ...(state.escalation ?? {}) };
    const w = (state.escalation[n] ??= {});
    if (!w.comment) { await io.gh(["issue", "comment", String(n), "-R", repo, "--body", `## Issue watch: awaiting promotion\nThe fix is merged upstream of ${lane} and waits on a promotion, so this is not treated as a failed merge. It is re-verified after promotion.\n${r.evidence.map((l) => `- ${l}`).join("\n")}`]); w.comment = true; }
    if (!w.label) { await io.gh(["issue", "edit", String(n), "-R", repo, "--add-label", "awaiting-promotion"]); w.label = true; }
    if (!byRoute) { delete state.verifyFrom[n]; return; } // #6365: a label-only wait stays in pendingVerify and is re-verified each tick (verifyFrom cleared so a draining watch is not held)
    delete state.escalation[n];
    settled(); state.merged.push(n); return;
  }
  state.escalation = { ...(state.escalation ?? {}) };
  const done = (state.escalation[n] ??= {});
  if (!done.comment) { await io.gh(["issue", "comment", String(n), "-R", repo, "--body", verifyComment(r, now)]); done.comment = true; }
  if (!done.label) { await io.gh(["issue", "edit", String(n), "-R", repo, "--add-label", "needs-human"]); done.label = true; }
  // #5484: the merged -> merged-unverified swap is best effort and separate, so a repo without the label (or without the
  // right to create it) still gets needs-human and the reopen. Create first (--force), as parked-relabel.mjs does.
  if (!done.swap) {
    try { await io.gh(["label", "create", "workflow:merged-unverified", "-R", repo, "--force", "--color", "FBCA04", "--description", "Pipeline: PR merged but verification failed, needs a human decision. Managed by ForgeDock."]); } catch { /* exists, or no rights: the edit says */ }
    try { await io.gh(["issue", "edit", String(n), "-R", repo, "--add-label", "workflow:merged-unverified", "--remove-label", "workflow:merged"]); } catch { /* reopen-clean workflow strips workflow:merged where installed */ }
    done.swap = true;
  }
  await io.gh(["issue", "reopen", String(n), "-R", repo]);
  delete state.escalation[n];
  settled(); state.merged.push(n); state.unverified.push(n);
}

// ── the watch ────────────────────────────────────────────────────────────────────────────────────────────────
const fresh = (watch, repo) => ({ name: watch.name, repo, phase: "running", started: null, claimed: [], inflight: [], merged: [], verified: [], unverified: [], closed: [], failed: [], folded: [], retries: {}, lanes: {}, batch: null, laneFor: {} });

/** #5425: drop `nums` from the repo-wide registry (under its lock) so a later pass or another watch can claim them again. */
export function releaseClaims(rdir, nums, name) {
  const lock = join(rdir, "claims.lock");
  mkdirSync(rdir, { recursive: true });
  for (let i = 0; ; i++) {
    try { mkdirSync(lock); break; } catch (e) { if (e.code !== "EEXIST" || i > 200) throw e; sleepSync(10); }
  }
  try {
    const f = join(rdir, "claims.json"), claims = readJson(f) ?? {};
    for (const n of nums) if (claims[n] === name) delete claims[n];
    writeAtomic(f, JSON.stringify(claims) + "\n");
  } finally { rmdirSync(lock); }
}

/**
 * One pass. `io`: `gh(args)→string`, `now()→ms`, `launch(issue,lane)→{poll()→null|{code}}` (per-issue), `batch.{add(id,issues),start(issues,parallel,lane)→id,reported(id)→bool}` (batch mode).
 * Settles inflight issues, applies the caps, claims new ones. Mutates and returns `state`; `state.phase === "done"` when a capped watch has drained.
 * A closed issue is verified, not trusted: `verified` only when its merge checks out (issuewatch-verify.mjs), `unverified`
 * (reopened, `needs-human`) when it does not, `closed` when no lane PR merged. `io.requiredChecks(lane)` overrides the lookup.
 */
export async function tick({ watch, repo, io, state, dir, branches = {}, defaults = [], handles = new Map() }) {
  const now = io.now();
  state.started ??= now;
  const ghJson = async (args) => JSON.parse(String(await io.gh(args)));
  const closed = async (n) => (await ghJson(["issue", "view", String(n), "-R", repo, "--json", "state"])).state === "CLOSED";
  const fail = (n) => { state.inflight = state.inflight.filter((x) => x !== n); state.failed.push(n); };
  const settle = (n) => { state.inflight = state.inflight.filter((x) => x !== n); state.pendingVerify = [...(state.pendingVerify ?? []), n]; };
  for (const k of ["unverified", "closed"]) state[k] ??= [];
  const verify = (n) => verifyClosed({ n, repo, io, state, now, lane: state.lanes[n] ?? branches.staging ?? DEFAULT_STAGING_BRANCH });

  if (watch.mode === "batch" && state.batch) reconcileClaims({ state, results: io.batch.results?.(state.batch), now, fail, settle }); // #5467: a final batch result leaves inflight now, not when the batch reports
  for (const n of [...state.inflight]) {
    if (watch.mode === "batch") { if (await closed(n)) settle(n); continue; }
    const h = handles.get(n);
    if (!h) { handles.set(n, state.adopt?.[n] ? io.launch(n, state.lanes[n], { adopt: true }) : io.launch(n, state.lanes[n])); continue; } // a restarted watch re-launches (run-issue resumes from GitHub)
    const r = h.poll();
    if (!r) continue;
    handles.delete(n);
    if (r.code === 0) settle(n);
    else if (r.code === 75 && (state.retries[n] = (state.retries[n] ?? 0) + 1) <= RETRIES) handles.set(n, io.launch(n, state.lanes[n]));
    else fail(n);
  }
  // #5759: an open issue with workflow:merged still carrying park labels is inconsistent; clear them
  try { for (const r of await repairMergedParked({ gh: io.gh, repo })) (state.repaired ??= []).push({ issue: r.issue, labels: r.flagged, at: now }); } catch { /* best effort */ }
  try { for (const r of await repairReopenedTerminal({ gh: io.gh, repo })) (state.repaired ??= []).push({ issue: r.issue, labels: r.removed, at: now }); } catch { /* best effort (#6681) */ }
  if (watch.mode === "batch") {
    await remediateStep({ watch, repo, io, state, handles, now, settle, fail });
    await reclaimStep({ repo, io, state, trusted: (c) => TRUSTED.has(c?.authorAssociation), release: (n) => { releaseClaims(repoDir(repo, io.env), [n], watch.name); state.claimed = state.claimed.filter((x) => x !== n); delete state.lanes[n]; unsettle(state, n); } });
    // #5529: stranded claims are re-driven (budgeted); a missing-executable one once this watcher, whose env its lanes inherit, finds claude
    redriveStep({ state, now, resolved: () => resolveOnPath("claude", (io.env ?? process.env).PATH) !== null, redrive: (n) => {
      if (state.batch) {
        if (!io.batch?.requeue?.(state.batch, n, "issue-watch: re-drive stranded claim")) return false;
        unsettle(state, n); if (!state.inflight.includes(n)) state.inflight.push(n);
        return true;
      }
      releaseClaims(repoDir(repo, io.env), [n], watch.name); state.claimed = state.claimed.filter((x) => x !== n); delete state.lanes[n]; unsettle(state, n);
      return true;
    } });
  }
  for (const n of [...(state.pendingVerify ?? [])]) if (await closed(n)) await verify(n);
  if (watch.mode === "batch" && state.batch && io.batch.reported(state.batch)) { state.inflight.forEach(fail); state.batch = null; }

  if (watch.mode === "batch" && state.pendingStart) { // #5425: a slow `orchestrate` start: adopt its batch when it shows up, else release the claims after a while
    const ps = state.pendingStart, id = io.batch.find?.(ps.before ?? []);
    if (id) { state.batch = id; state.pendingStart = null; }
    else if (now - ps.at > PENDING_START_MS) {
      releaseClaims(repoDir(repo, io.env), ps.issues, watch.name);
      state.claimed = state.claimed.filter((n) => !ps.issues.includes(n)); state.inflight = state.inflight.filter((n) => !ps.issues.includes(n));
      for (const n of ps.issues) delete state.lanes[n];
      state.pendingStart = null;
    }
  }

  const used = claimsUsed(state); // the decision stage (#4793) draws on the same caps
  const capped = (watch.max_issues && used.issues >= watch.max_issues) || (watch.max_launches && used.launches >= watch.max_launches) || (watch.until && now >= Date.parse(watch.until));
  if (capped && state.phase === "running") state.phase = "draining";
  if (state.phase === "draining") { if (!state.inflight.length && !Object.keys(state.verifyFrom ?? {}).length && !Object.values(state.remediated ?? {}).some((r) => r.status === "running")) state.phase = "done"; return state; } // a merge mid-verification holds the drain

  const room = state.pendingStart ? 0 : roomFor(watch, state); // a pending start holds new claims
  const plan = await planClaims({ watch, repo, io, state, branches, defaults, room });
  for (const i of plan.folds) await fold({ issue: i, watch, repo, io, state });
  const taken = [];
  for (const i of plan.candidates) {
    if (taken.length >= room) break;
    const lane = laneFor(i, watch, { branches, defaults });
    if (!claimIssue(repoDir(repo, io.env), i.number, watch.name)) continue;
    state.claimed.push(i.number); (state.claimedAt ??= {})[i.number] = now; state.inflight.push(i.number); state.lanes[i.number] = lane; taken.push({ n: i.number, lane });
  }
  if (taken.length && watch.mode === "batch") {
    const nums = taken.map((t) => t.n);
    if (state.batch && io.batch.reported(state.batch)) { state.inflight.filter((n) => !nums.includes(n)).forEach(fail); state.batch = null; } // #5313: it reported since the check above; never add to a finished batch
    state.batch ??= io.batch.running?.(taken[0].lane) ?? null; // #5425: another running batch of this repo and lane takes the claims
    if (state.batch) io.batch.add(state.batch, nums);
    else {
      try { state.batch = await io.batch.start(nums, watch.parallel, taken[0].lane); } catch (e) { // #5425: the claims are kept; a later pass adopts the batch or releases them
        state.pendingStart = { issues: nums, at: now, before: e?.before ?? [], error: String(e?.message ?? e).slice(0, 200) };
      }
    }
  } else for (const t of taken) {
    if (plan.adopt?.has(t.n)) { (state.adopt ??= {})[t.n] = true; handles.set(t.n, io.launch(t.n, t.lane, { adopt: true })); } // #5469
    else handles.set(t.n, io.launch(t.n, t.lane));
  }
  return state;
}

const roomFor = (watch, state) => { const used = claimsUsed(state); return Math.min(watch.max_inflight - state.inflight.length, watch.max_issues ? watch.max_issues - used.issues : Infinity, watch.max_launches ? watch.max_launches - used.launches : Infinity); };

/**
 * #5088: what one pass would take, without writing anything. `candidates` are the issues `tick` tries to claim (in order);
 * `claim` [{number, lane, reason}] and `skip` [{number, reason}] are the read-only forecast (registry read, never written;
 * `room` caps the claims), `fold` the post-deploy-only follow-up numbers (`folds` the issues).
 */
export async function planClaims({ watch, repo, io, state, branches = {}, defaults = [], room = Infinity }) {
  const args = ["issue", "list", "-R", repo, "--state", "open", "--limit", "200", "--json", "number,title,body,labels,milestone,author,createdAt"];
  if (watch.search) args.push("--search", watch.search);
  const found = [], folds = [], skip = [], why = new Map();
  const assoc = await listAssociations(io.gh, repo); // #4859: not a `gh issue list` field
  const closing = await closingPrIssues(io.gh, repo); // #5313
  const foreign = watch.mode === "batch" || !closing.size ? new Map() : await foreignClosingPrs(io.gh, repo); // #5469: a hand-built PR is adopted, not skipped
  const adopt = new Set();
  for (const raw of JSON.parse(String(await io.gh(args)))) {
    const i = { ...raw, authorAssociation: assoc.get(raw.number) };
    const adoptable = foreign.has(i.number) && closing.get(i.number) === foreign.get(i.number);
    const parity = parityMiss(i, watch, adoptable ? new Map() : closing);
    if (parity) { skip.push({ number: i.number, reason: parity }); continue; }
    if (adoptable) adopt.add(i.number);
    const miss = selectorMiss(i, watch);
    if (miss) { skip.push({ number: i.number, reason: miss }); continue; }
    const c = classifyWhy(i, watch);
    if (c.kind === "fold") { folds.push(i); continue; }
    if (c.kind !== "claim") { skip.push({ number: i.number, reason: c.reason }); continue; }
    if (state.claimed.includes(i.number)) { skip.push({ number: i.number, reason: "already claimed by this watch" }); continue; }
    found.push(i); why.set(i.number, c.reason);
  }
  const candidates = watch.mode === "batch" ? dagOrder(found) : found;
  const registry = readJson(join(repoDir(repo, io.env), "claims.json")) ?? {};
  const claim = [];
  for (const i of candidates) {
    const owner = registry[i.number];
    if (owner && owner !== watch.name) { skip.push({ number: i.number, reason: `already claimed by watch ${owner}` }); continue; }
    let lane;
    try { lane = laneFor(i, watch, { branches, defaults }); } catch (e) { skip.push({ number: i.number, reason: String(e?.message ?? e) }); continue; }
    if (claim.length >= room) { skip.push({ number: i.number, reason: `over capacity (room ${Math.max(0, room)})` }); continue; }
    claim.push({ number: i.number, lane, reason: why.get(i.number), ...(adopt.has(i.number) ? { adopt: true } : {}) });
  }
  return { candidates, claim, adopt, fold: folds.map((i) => i.number), folds, skip };
}

/** The per-issue/batch `--dry-run` lines of a planClaims result. */
export function formatClaimPlan(plan) {
  const out = plan.claim.length ? plan.claim.map((c) => `would claim #${c.number} -> ${c.lane}: ${c.reason}`) : ["would claim: none"];
  for (const n of plan.fold) out.push(`would fold #${n}`);
  for (const s of plan.skip) out.push(`skip #${s.number}: ${s.reason}`);
  return out.join("\n");
}

/** True when the registry leaves issue `n` to watch `name`: unclaimed, or already this watch's own claim (crash-safe re-claim, #4825). */
export const unclaimedOrOwn = (registry, n, name) => !registry?.[n] || registry[n] === name;

/** `mode: release` pass: wires the pure selectors, claim registry and lane rule into releaseTick (bin/lean/issuewatch-release.mjs). */
async function releaseStep({ watch, repo, io, state, dir, branches = {}, defaults = [], dryRun = false, cwd = process.cwd() }) {
  const args = ["issue", "list", "-R", repo, "--state", "open", "--limit", "200", "--json", "number,title,body,labels,milestone,author,createdAt"];
  if (watch.search) args.push("--search", watch.search);
  const registry = () => readJson(join(repoDir(repo, io.env), "claims.json")) ?? {};
  let closing = new Map();
  const listOpen = async () => {
    const assoc = await listAssociations(io.gh, repo); // #4859
    closing = await closingPrIssues(io.gh, repo); // #5313
    const all = JSON.parse(String(await io.gh(args))).filter((i) => !isPullRequest(i)).map((i) => ({ ...i, authorAssociation: assoc.get(i.number) }));
    if (!dryRun) for (const i of all) if (matchesSelectors(i, watch) && classifyIssue(i, watch) === "fold") await fold({ issue: i, watch, repo, io, state });
    return all;
  };
  const eligible = (i) => !parityMiss(i, watch, closing) && matchesSelectors(i, watch) && classifyIssue(i, watch) === "claim" && !state.claimed.includes(i.number) && unclaimedOrOwn(registry(), i.number, watch.name); // release #4820 CONC-1: own claims stay eligible
  const p = loadPolicy({ io: { readFile }, cwd });
  return releaseTick({ watch, repo, io, state, defaults, listOpen, eligible, claim: (n) => claimIssue(repoDir(repo, io.env), n, watch.name), laneFor: (i) => laneFor(i, watch, { branches, defaults }), dagOrder,
    policy: { path: p.policyPath, text: p.policyText }, dryRun });
}

/** `mode: triage` pass (#5558): lists new open issues and hands them to triageTick, which gets no claim, launch or batch seam. */
async function triageStep({ watch, repo, io, state, defaults = [], cwd = process.cwd() }) {
  let policy = io.triagePolicy ?? null;
  if (!policy) {
    try { const { readPolicy } = await import("./release-config.mjs"); policy = readPolicy({ io: { git: (a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }) }, defaultBranch: defaults[0] ?? "main", cwd }).policy; } catch { /* no policy: defaults */ }
  }
  const args = ["issue", "list", "-R", repo, "--state", "open", "--limit", "100", "--json", "number,title,body,labels,author,createdAt,comments"];
  if (watch.search) args.push("--search", watch.search);
  let assoc = new Map();
  const listOpen = async () => {
    assoc = await listAssociations(io.gh, repo);
    return JSON.parse(String(await io.gh(args))).filter((i) => !isPullRequest(i) && matchesSelectors(i, watch)).map((i) => ({ ...i, authorAssociation: assoc.get(i.number) }));
  };
  return triageTick({ watch, repo, io: { gh: io.gh, now: io.now, triageClassify: io.triageClassify, pause: io.triagePause }, state, listOpen, trusted: (i) => classifyIssue(i, watch) === "claim", policy });
}

/** Append a post-deploy-only follow-up to the rollup issue's checklist, once per follow-up. */
async function fold({ issue, watch, repo, io, state }) {
  if (state.folded.includes(issue.number)) return;
  const target = String(watch.postdeploy_rollup);
  const body = JSON.parse(String(await io.gh(["issue", "view", target, "-R", repo, "--json", "body"]))).body ?? "";
  if (!new RegExp(`#${issue.number}\\b`).test(body)) await io.gh(["issue", "edit", target, "-R", repo, "--body", `${body.replace(/\s*$/, "")}\n- [ ] #${issue.number} ${issue.title} — post-deploy: folded follow-up\n`]);
  state.folded.push(issue.number);
}

/** Status text: selector, claims against max_issues, inflight, merged, verified, unverified, failed, time remaining. */
export function formatStatus(s, watch, now = Date.now()) {
  const sel = ["milestone", "labels", "exclude_labels", "search", "title_regex", "since", "version", "lane"].filter((k) => (Array.isArray(watch[k]) ? watch[k].length : watch[k])).map((k) => `${k}=${[].concat(watch[k]).join(",")}`).join(" ") || "(all trusted issues)";
  const left = watch.until ? `${Math.max(0, Math.round((Date.parse(watch.until) - now) / 60000))}m` : "forever";
  const live = s.heartbeat || s.paused || s.phase === "exited" ? watchLiveness(s, now) : null;
  return [`watch ${s.name} (${s.repo}) [${s.phase}, ${watch.mode}]`, ...(live ? [`  state: ${live.state === "dead" ? "DEAD" : live.state}${["paused", "dead", "exited"].includes(live.state) ? ` (${live.reason})` : ""}  last heartbeat: ${s.heartbeat ?? "never"}${live.ageMs != null ? ` (${Math.round(live.ageMs / 1000)}s ago)` : ""}`] : []), `  selector: ${sel}`,
    ...(s.claude === null ? ["  WARNING: this watcher cannot resolve claude on its PATH; its lanes fail 'Failed to find executable claude' (reinstall: forgedock issue-watch install)"] : []), // #5529
    `  reconciled: ${Object.entries(claimCounts(s)).map(([k, v]) => `${k} ${v}`).join("  ")}${s.redriven && Object.keys(s.redriven).length ? `  re-driven ${Object.keys(s.redriven).length}` : ""}`,
    `  claims: ${s.claimed.length}/${watch.max_issues ?? "∞"}  inflight: ${s.inflight.length}  merged: ${s.merged.length}  verified: ${s.verified.length}  unverified: ${(s.unverified ?? []).length}  closed unmerged: ${(s.closed ?? []).length}  failed: ${s.failed.length}`, `  time remaining: ${left}`,
    ...(s.decisions ? [(({ decided, evidence, folded, external_kept: kept }) => `  needs-human decisions: decided ${decided}  evidence-gathered ${evidence}  folded ${folded}  external-kept ${kept}`)(decisionCounts(s))] : []),
    ...(s.passError ? [`  last pass failed: ${s.passError}`] : []), // #5425
    ...(s.pendingStart ? [`  batch start pending for ${s.pendingStart.issues.length} claim(s) since ${new Date(s.pendingStart.at).toISOString()}: ${s.pendingStart.error}`] : []),
    ...(s.decisionError ? [`  needs-human decisions: last round failed: ${s.decisionError}`] : []), // release #5068 CQ-1
    ...(watch.mode === "release" ? [`  pool: ${(s.pool ?? []).length}  releases: ${(s.releases ?? []).length + (s.release ? 1 : 0)}${s.release ? `  active: ${s.release.theme} (${s.release.issues.length} issues, batch ${s.release.batch})` : ""}  llm-classified: ${s.llm ?? 0}`] : [])].join("\n");
}

const unsettle = (state, n) => { for (const k of ["failed", "unverified", "closed", "pendingVerify"]) if (state[k]) state[k] = state[k].filter((x) => x !== n); delete state.retries[n]; };
/**
 * #4793: a decided or evidence-gathered issue (needs-human already cleared) goes back to a lane. Per-issue watches launch it
 * here. Release #5068 MAT-1: batch and release watches never re-select an issue they hold in `claimed`, so a batch watch
 * requeues it into its batch (`orchestrate --requeue`), and an issue the watch has not taken yet, or a release watch's,
 * has its claim released so the next pass selects it. @returns {boolean} true when a lane runs or the next pass takes it.
 */
export function decisionLaunch({ i, watch, repo, io, state, handles, branches, defaults }) {
  const n = i.number;
  // release #5068 delta SPEC-1: a batch issue stays inflight until its batch reports, so a running batch is requeued
  // whatever inflight says; once the batch reported (tick moved it to failed, state.batch null) the claim is released
  if (watch.mode === "batch" && state.batch && state.claimed.includes(n)) {
    if (!io.batch?.requeue?.(state.batch, n, "issue-watch decision: needs-human settled")) return false;
    unsettle(state, n);
    if (!state.inflight.includes(n)) state.inflight.push(n);
    return true;
  }
  if (watch.mode !== "per-issue") { // the next tick / release pass re-selects it (own registry claims stay eligible)
    state.claimed = state.claimed.filter((x) => x !== n); state.inflight = state.inflight.filter((x) => x !== n); delete state.lanes[n];
    unsettle(state, n);
    return true;
  }
  if (state.inflight.includes(n) || !claimIssue(repoDir(repo, io.env), n, watch.name)) return false;
  const lane = laneFor(i, watch, { branches, defaults });
  if (!state.claimed.includes(n)) state.claimed.push(n);
  unsettle(state, n); state.inflight.push(n); state.lanes[n] = lane; handles.set(n, io.launch(n, lane));
  return true;
}

/** Run until done (capped) or `once`; writes status.json each pass. */
export async function runWatch({ watch, repo, io, dir, branches, defaults, once = false, intervalMs = 300000, release = () => {}, cwd, signals = false }) {
  const state = readJson(join(dir, "status.json")) ?? fresh(watch, repo);
  if (state.phase === "exited") { state.phase = "running"; delete state.exitReason; delete state.exitedAt; } // a supervised restart resumes the watch
  const handles = new Map();
  const ctx = decisionContext({ loadPolicy, readFile, cwd: cwd ?? process.cwd() });
  const shared = { matches: matchesSelectors, fold, labelNames, isBot, TRUSTED };
  const launch = (i) => decisionLaunch({ i, watch, repo, io, state, handles, branches, defaults });
  // #5465: whatever ends the process, status.json says so instead of staying `running` with a dying heartbeat
  const markExit = (reason) => {
    if (state.phase === "done") return;
    state.phase = "exited"; state.exitReason = String(reason).slice(0, 200); state.exitedAt = new Date(io.now()).toISOString();
    try { writeAtomic(join(dir, "status.json"), JSON.stringify(state) + "\n"); } catch { /* the heartbeat goes stale and status shows DEAD */ }
  };
  const onSignal = (sig) => { markExit(`stopped by ${sig}`); release(); process.exit(0); };
  if (signals) for (const sig of ["SIGTERM", "SIGINT"]) process.once(sig, () => onSignal(sig));
  try {
    do {
      state.heartbeat = new Date(io.now()).toISOString(); state.heartbeatEveryMs = intervalMs; // #5313: liveness lives in the state, not a process grep
      state.claude = resolveOnPath("claude", (io.env ?? process.env).PATH); // #5529: what this watcher's lanes inherit; status/doctor warn on null
      let rel = null; try { rel = watch.release_pause && state.phase === "running" ? (io.releaseInFlight ?? releaseInFlight)({ root: releaseRoot(io.env), repo, now: io.now() }) : null; } catch { /* unreadable release state: not paused */ }
      let gp = null; // #5555 (I18): GitHub truth, every host; only for a managed release repo, so defaults make no call
      if (!rel && watch.release_pause && state.phase === "running") { try { gp = await githubIntake({ io, repo, cwd, state }); } catch (e) { state.pauseError = String(e?.message ?? e).slice(0, 200); } }
      if (gp) { state.paused = { reason: gp.reason, source: gp.source, since: state.paused?.since ?? state.heartbeat }; writeAtomic(join(dir, "status.json"), JSON.stringify(state) + "\n"); if (once) break; await io.sleep(intervalMs); continue; }
      if (rel) { // a release job holds staging: no claims, retries or decisions until it ends; the next pass resumes by itself
        state.paused = { reason: `release ${rel.id} in flight${rel.step ? ` (${rel.step})` : ""}`, release: rel.id, since: state.paused?.since ?? state.heartbeat };
        writeAtomic(join(dir, "status.json"), JSON.stringify(state) + "\n");
        if (once) break;
        await io.sleep(intervalMs); continue;
      }
      state.paused = null;
      if (state.phase === "running" && watch.mode !== "triage" && decisionsActive(watch, ctx.policy)) { // triage never decides or launches (#5558); // #4793: a failed round must not stop the watch
        try { await decisionStep({ watch, repo, io, state, ctx, shared, launch }); state.decisionError = null; } catch (e) { state.decisionError = String(e?.message ?? e).slice(0, 200); }
      }
      let passErr = null;
      try { // #5425: an error in one pass is recorded and shown by `status`; the next pass runs
        if (watch.mode === "triage") await triageStep({ watch, repo, io, state, defaults, cwd }); else if (watch.mode === "release") await releaseStep({ watch, repo, io, state, dir, branches, defaults, cwd }); else await tick({ watch, repo, io, state, dir, branches, defaults, handles });
        state.passError = null;
      } catch (e) {
        passErr = e; state.passError = `${new Date(io.now()).toISOString()} ${String(e?.message ?? e).slice(0, 200)}`;
        console.error(`issue-watch ${watch.name}: pass failed: ${String(e?.message ?? e)}`);
      }
      writeAtomic(join(dir, "status.json"), JSON.stringify(state) + "\n");
      if (passErr && once) throw passErr;
      if (state.phase === "done") break;
      if (once) { markExit("single pass (--once)"); break; }
      await io.sleep(intervalMs);
    } while (true);
  } catch (e) { markExit(`crashed: ${String(e?.message ?? e)}`); throw e; } finally { if (signals) for (const sig of ["SIGTERM", "SIGINT"]) process.removeAllListeners(sig); release(); }
  return state;
}

// ── real io + CLI ───────────────────────────────────────────────────────────────────────────────────────────
const judgePrompt = ({ decision, options, policy, policyPath, precedent }) => `You settle one decision for a repository from its own policy file (${policyPath ?? "none"}) and prior decisions. Reply with only a JSON object {"choice","clause","rejected","reversibility":"reversible|one-way","confidence":"high|medium|low","anchors":[]}. "clause" quotes the policy clause or precedent that supports the choice; leave it empty when none applies.\n\nPolicy:\n${policy}\n\nPrior decisions:\n${JSON.stringify((precedent ?? []).slice(0, 20))}\n\nDecision needed:\n${decision}\n${(options ?? []).length ? `Options: ${options.join(" | ")}\n` : ""}`;
const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "forgedock.mjs");
function realIo(repo, env = process.env) {
  const gh = ghRunner(execFileSync, (l) => console.error(l));
  const root = batchRoot(env), findNew = (before) => listBatches(root).find((b) => !before.includes(b)) ?? null;
  return { env, gh, now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    ciDurations: async (r, lane) => { // minutes of the lane's recent completed Actions runs, for the verify window
      const out = String(await gh(["api", `repos/${r}/actions/runs?per_page=100&status=completed&branch=${encodeURIComponent(lane)}`, "--jq", ".workflow_runs[] | [.run_started_at // .created_at, .updated_at] | @tsv"]));
      return out.split("\n").filter(Boolean).map((l) => { const [a, b] = l.split("\t"); return (Date.parse(b) - Date.parse(a)) / 60000; }).filter((m) => m > 0);
    },
    classify: (issues, themes) => { // the one LLM judgment of release mode: issues no theme_map rule classifies
      const prompt = `Classify each GitHub issue into exactly one theme of [${themes.join(", ")}], or "general" when none fits. Reply with only a JSON object {"<number>": "<theme>"}.\n\n${issues.map((i) => `#${i.number} ${i.title}\n${String(i.body ?? "").slice(0, 20000)}`).join("\n---\n")}`;
      return JSON.parse(/\{[\s\S]*\}/.exec(execFileSync("claude", ["--print"], { input: prompt, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }))[0]);
    },
    triageClassify: (issue) => { // #5558: the one small model call of triage mode, text only
      const prompt = `Classify this GitHub issue from its text alone. Reply with only a JSON object {"type":"bug|feature|chore|docs|infra|incident","severity":"P0|P1|P2|P3","lane_hint":"none|release|hotfix|train|integration","confidence":0..1}.\n\n#${issue.number} ${issue.title}\n${String(issue.body ?? "").slice(0, 100000)}`;
      return JSON.parse(/\{[^{}]*\}/.exec(execFileSync("claude", ["--print"], { input: prompt, encoding: "utf8", maxBuffer: CLAUDE_MAX_BUFFER, timeout: JUDGE_TIMEOUT_MS }))[0]);
    },
    judge: ({ decision, options, policy, policyPath, precedent }) => { // #4793: the one LLM judgment of the decision stage
      const prompt = judgePrompt({ decision, options, policy, policyPath, precedent });
      return JSON.parse(/\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/.exec(execFileSync("claude", ["--print"], { input: prompt, encoding: "utf8", maxBuffer: CLAUDE_MAX_BUFFER, timeout: JUDGE_TIMEOUT_MS }))[0]);
    },
    remediate: (n, lane, code) => { // #5467: one recovery lane for a mechanical park
      let res = null;
      const p = spawn(process.execPath, [CLI, "run-issue", String(n), ...(lane ? ["--lane", lane] : []), "--recover", String(code), "--recover-attempt", "1"], { detached: true, windowsHide: true, stdio: "ignore", cwd: process.cwd(), env });
      p.on("close", (c) => { res = { code: c ?? 1 }; }); p.on("error", () => { res = { code: 1 }; });
      return { poll: () => res };
    },
    launch: (n, lane, opts = {}) => {
      let res = null;
      const p = spawn(process.execPath, [CLI, "run-issue", String(n), "--lane", lane, ...(opts.adopt ? ["--adopt"] : [])], { detached: true, windowsHide: true, stdio: "ignore", cwd: process.cwd(), env });
      p.on("close", (code) => { res = { code: code ?? 1 }; }); p.on("error", () => { res = { code: 1 }; });
      return { poll: () => res };
    },
    release: {
      // #5214: start the resumable `forgedock release` job for the deploy PR; no --merge (promotion is release.auto_merge only)
      start: async ({ repo: r }) => {
        const dir = releaseRoot(env), ls = () => { try { return readdirSync(dir); } catch { return []; } }, before = new Set(ls());
        spawn(process.execPath, [CLI, "release", "--repo", r], { detached: true, windowsHide: true, stdio: "ignore", cwd: process.cwd(), env }).unref();
        for (let i = 0; i < 10; i++) { const id = ls().find((x) => !before.has(x)); if (id) return id; await new Promise((res) => setTimeout(res, 500)); }
        return "started";
      },
    },
    batch: {
      add: (id, issues) => openBatch(root, id).addIssues(issues),
      // release #5068 MAT-1: the CLI path checks the label, reopens a finished batch and hosts it on the schedd
      requeue: (id, n, reason) => (spawnSync(process.execPath, [CLI, "orchestrate", "--requeue", id, String(n), "--reason", reason], { cwd: process.cwd(), env, encoding: "utf8", timeout: 120000, windowsHide: true }).stdout ?? "").match(new RegExp(`requeued #${n}\\b`)) !== null,
      results: (id) => openBatch(root, id).store.load()?.results ?? null, // #5467: the per-issue lane results, final as they land
      reported: (id) => existsSync(join(root, id, "report.json")),
      find: findNew,
      // #5425: a running (started, not reported, not cancelled) batch of this repo and lane
      running: (lane) => listBatches(root).find((b) => { const p = openBatch(root, b).readPlan(), a = p?.argv ?? []; return p?.repo === repo && a[a.indexOf("--lane") + 1] === lane && existsSync(join(root, b, "state.json")) && !existsSync(join(root, b, "report.json")) && !existsSync(join(root, b, "cancel")); }) ?? null,
      start: async (issues, parallel, lane) => {
        const before = listBatches(root);
        spawn(process.execPath, [CLI, "orchestrate", ...issues.map(String), "--parallel", String(parallel), "--lane", lane, "--repo", repo], { detached: true, windowsHide: true, stdio: "ignore", cwd: process.cwd(), env }).unref();
        for (let i = 0; i < 60; i++) { const id = findNew(before); if (id) return id; await new Promise((r) => setTimeout(r, 1000)); }
        throw Object.assign(new Error("orchestrate did not create a batch within 60s"), { before }); // #5425: tick keeps a pending-start record
      },
    } };
}

/** #5088: what a failed gh call does to the watch pass, from its argv (the callers that swallow it degrade; the rest fail). */
export function ghFailureEffect(args) {
  const a = (args ?? []).map(String), s = a.join(" ");
  if (a[0] === "api" && /(^| )repos\/[^ ]+\/issues\?state=open/.test(s)) return "pass degraded: author associations unknown, every author untrusted (nothing claimed or settled this pass)";
  if (a[0] === "api" && (a[1] === "user" || a[1] === "app")) return "no effect: the App slug stands in for the engine's own login";
  if (/\/protection\/required_status_checks|\/rules\/branches\//.test(s)) return "verification degraded: required checks unknown, a merge is verified without them";
  if (/\/check-runs|\/commits\/[^ /]+\/status/.test(s)) return "verification degraded: check states unread";
  if (/\/compare\//.test(s)) return "verification pending: merge placement unknown";
  return "the error is raised to its caller (that step fails)";
}

export const GH_RETRIES = 3;
export const GH_BACKOFF_MS = 2000;
/** #5465: a network or server hiccup worth retrying (TLS/handshake timeout, reset, DNS, HTTP 5xx, 429, secondary rate limit), not a 4xx. */
export const isTransientGhError = (text) => /TLS handshake timeout|i\/o timeout|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|connection reset|connection refused|unexpected EOF|no such host|temporary failure|HTTP (5\d\d|429)\b|secondary rate limit|abuse detection|timeout awaiting/i.test(String(text ?? ""));

/**
 * #5088: `gh(args)→stdout` over `exec` (execFileSync's signature) with gh's stderr captured instead of leaked. A failure
 * throws an Error naming the call (`.status`, `.stderr` kept); an HTTP 401/403 first `warn`s one line with the call and
 * its effect on the pass (ghFailureEffect).
 */
export function ghRunner(exec, warn = () => {}, { retries = GH_RETRIES, sleep = sleepSync, delayMs = GH_BACKOFF_MS } = {}) {
  return (args) => {
    for (let attempt = 0; ; attempt++) try { return exec("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }); } catch (e) {
      if (attempt < retries && isTransientGhError(`${e?.stderr ?? ""}\n${e?.message ?? ""}`)) { sleep(delayMs * 2 ** attempt); continue; } // #5465
      const call = args.slice(0, 3).join(" "), stderr = String(e?.stderr ?? "");
      const first = stderr.split("\n").map((l) => l.trim()).find(Boolean) ?? String(e?.message ?? e).split("\n")[0];
      const code = /HTTP (40[13])\b/.exec(stderr)?.[1];
      if (code) warn(`issue-watch: gh ${call} -> HTTP ${code}: ${first}; effect: ${ghFailureEffect(args)}`);
      throw Object.assign(new Error(`gh ${call} failed: ${first}`), { status: e?.status, stderr });
    }
  };
}

/** #5555: `{reason, source}` when GitHub says intake is paused (null otherwise); auto-resumes a pause whose release ended. */
async function githubIntake({ io, repo, cwd, state }) {
  const { readReleaseConfig } = await import("./release.mjs"), { githubPause, ghGet, setIntake } = await import("./intake.mjs");
  let raw = ""; try { raw = readFileSync(join(cwd, "forge.yaml"), "utf8"); } catch { /* defaults */ }
  const cfg = readReleaseConfig(raw);
  if (!cfg.managed) return null;
  const g = await githubPause({ get: ghGet(io.gh), repo, autoResume: !!cfg.intakeAutoResume });
  state.pauseError = null;
  if (g.resume) {
    const api = io.api ?? (await import("./release.mjs")).realReleaseIo({ env: io.env, cwd }).api;
    await setIntake({ io: { api }, repo, paused: false, by: "issue-watch", tracker: cfg.tracker ?? null, now: io.now() });
    return null;
  }
  return g.paused && g.admission !== false ? g : null; // #6205: a release freeze gates the merge, lanes keep building
}

const flag = (argv, f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : null; };

/** `forgedock issue-watch run [--name w] [--repo o/r] [--once] [--interval s] | status [--name w] [--repo o/r]`; `--dry-run` writes nothing: mode release prints the would-cut set, per-issue/batch the would-claim/fold/skip plan (#5088) and the needs-human classification. */
export async function issueWatchFromCli(argv, deps = {}) {
  const [op] = argv;
  const usage = "usage: forgedock issue-watch run [--name <w>] [--repo owner/repo] [--once] [--interval <s>] [--dry-run] | status [--name <w>] [--repo owner/repo] [--stuck [--hours <n>]] | install [--name <w>] [--repo owner/repo] [--interval <s>] | watchdog";
  if (!["run", "status", "install", "watchdog"].includes(op)) throw new Error(usage);
  const cwd = deps.cwd ?? process.cwd(), env = deps.env ?? process.env, print = deps.print ?? ((l) => console.log(l));
  let raw = ""; try { raw = readFileSync(join(cwd, "forge.yaml"), "utf8"); } catch { /* no forge.yaml: the default watch */ }
  const watches = loadWatches(raw);
  if (op === "watchdog") { // #5465: alert (events.webhook_url) once for every watch whose heartbeat is dead; run by the install timer
    const { makeEventEmitter } = await import("../engine/events.mjs"), { readEvents } = await import("../engine-cli.mjs");
    const dead = await alertDeadWatches({ root: watchRoot(env), now: (deps.now ?? Date.now)(), emit: deps.emit ?? ((type, data, ctx) => makeEventEmitter({ repo: ctx.repo, config: readEvents(cwd) }).emitEvent(type, data, ctx)) });
    for (const w of dead) print(`watch ${w.name} (${w.repo}) DEAD: ${w.live.reason}`);
    return { ok: true, dead: dead.length };
  }
  const name = flag(argv, "--name") ?? (Object.keys(watches).length === 1 ? Object.keys(watches)[0] : "default");
  const watch = watches[name] ?? (name === "default" ? validateWatch("default", {}) : null);
  if (!watch) throw new Error(`no watch ${name} in forge.yaml issue_watch.watches`);
  if (op === "install") {
    const { installWatchUnit } = await import("./issuewatch-install.mjs");
    const r = installWatchUnit({ name, repo: flag(argv, "--repo"), interval: flag(argv, "--interval"), cwd, cli: CLI, ...(deps.install ?? {}) });
    print(`issue-watch ${name}: installed ${r.files.join(", ")}`);
    return { ok: true, ...r };
  }
  const io = deps.io ?? realIo(null, env);
  const repo = flag(argv, "--repo") ?? JSON.parse(String(await io.gh(["repo", "view", "--json", "nameWithOwner"]))).nameWithOwner;
  const dir = watchDir(repo, name, env);
  if (op === "status") {
    const s = readJson(join(dir, "status.json"));
    if (s && argv.includes("--stuck")) print(formatStuck(stuckClaims(s, io.now(), Number(flag(argv, "--hours")) || undefined), Number(flag(argv, "--hours")) || undefined)); // #5467
    else print(s ? formatStatus(s, watch, io.now()) : `watch ${name}: no status yet`);
    return { ok: true };
  }
  const ctx = decisionContext({ loadPolicy, readFile, cwd }), shared = { matches: matchesSelectors, fold, labelNames, isBot, TRUSTED };
  if (argv.includes("--dry-run") && watch.mode === "triage") { print("triage mode: classifies and labels new issues only; a dry run makes no model call and no write"); return { ok: true, dryRun: { triage: true } }; }
  if (argv.includes("--dry-run") && watch.mode !== "release") { // #5088 would-claim/skip with reasons, then #4793 the needs-human classification; nothing written
    const real = deps.io ?? realIo(repo, env), branches = readBranches(cwd);
    const defaults = await defaultBranches({ repo, io: { gh: async (a) => real.gh(a) }, branches });
    const state = readJson(join(dir, "status.json")) ?? fresh(watch, repo);
    const { claim, fold: folded, skip } = await planClaims({ watch, repo, io: real, state, branches, defaults, room: roomFor(watch, state) });
    print(formatClaimPlan({ claim, fold: folded, skip }));
    const { rows } = await decisionStep({ watch, repo, io: real, state, ctx, shared, dryRun: true });
    print(formatDecisionDryRun(rows));
    return { ok: true, dryRun: { rows, claim, fold: folded, skip } };
  }
  if (argv.includes("--dry-run")) {
    const real = deps.io ?? realIo(repo, env), branches = readBranches(cwd);
    const defaults = await defaultBranches({ repo, io: { gh: async (a) => real.gh(a) }, branches });
    const state = readJson(join(dir, "status.json")) ?? fresh(watch, repo);
    const r = await releaseStep({ watch, repo, io: real, state, dir, branches, defaults, dryRun: true, cwd });
    print(r.decision ? formatDryRun(r.decision, r.pool, r.themes) : "release in flight; nothing to cut");
    if (decisionsActive(watch, ctx.policy)) print(formatDecisionDryRun((await decisionStep({ watch, repo, io: real, state, ctx, shared, dryRun: true })).rows));
    return { ok: true, dryRun: r };
  }
  mkdirSync(dir, { recursive: true });
  const release = acquireLock(dir);
  const real = deps.io ?? realIo(repo, env);
  const branches = readBranches(cwd);
  const defaults = await defaultBranches({ repo, io: { gh: async (a) => real.gh(a) }, branches });
  const state = await runWatch({ watch, repo, io: real, dir, branches, defaults, cwd, once: argv.includes("--once"), signals: true, intervalMs: (Number(flag(argv, "--interval")) || 300) * 1000, release });
  print(formatStatus(state, watch, real.now()));
  return { ok: true, state };
}
