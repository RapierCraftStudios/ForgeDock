// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `forgedock release [--repo R] [--merge] [--watch] [--resume <id>]` (#5208): the staging -> default release as one durable,
 * resumable job. State lives in `~/.forge/releases/<id>/state.json` (or `FORGEDOCK_RELEASE_DIR`), written like a batch
 * (tmp + fsync + rename, never tmpfs). Steps run in order and each completed step is recorded, so `--resume <id>` continues
 * from the last completed one. Every effect goes through `io`, so the steps are unit-testable. Review, fixes and post-merge
 * live in release-review.mjs / release-postmerge.mjs (stubs that block until their parts land). Promotion is opt-in: without
 * `--merge` or forge.yaml `release.auto_merge: true` the job stops at GATE_PASS and prints the merge command.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { writeAtomic, assertDiskPath, batchRoot, listBatches, openBatch, isLaneAlive, ACTIVE_BATCH_STALE_MS } from "./batch.mjs";
import { readBranches, DEFAULT_STAGING_BRANCH } from "./lane.mjs";
import { ghRunner } from "./issuewatch.mjs";
import { parseForgeYaml } from "../forge-utils.mjs";
import { reviewStep, fixStep } from "./release-review.mjs";
import { ciGreenStep, ciGreenKeys, parseOnRequest, requestCi } from "./release-cigreen.mjs";
import { postMergeStep } from "./release-postmerge.mjs";
import { deployStep } from "./release-deploy.mjs";
import { riskClass } from "./release-verify.mjs";
import { rehearsalStep, parseRehearsalConfig } from "./release-rehearsal.mjs";
import { budgetReportLine, releaseRuns, detectBudget, readCiPolicy } from "./ci-budget.mjs";
import { parseNightlyConfig, readNightly, blocksRelease, fileNightlyRed } from "./release-nightly.mjs";
import { parseBudgetConfig, applyOnExceed, waveReport, trailingMedian, historyFromRoot, gateHistoryFromRoot, releaseMinutes } from "./release-minutes.mjs";
import { cutSnapshot, writeRecord, checkChain, verifyRelease, defaultBehind, DEFAULT_PATTERN, forwardPorts, deriveRecord, parseRecord, patternPrefix } from "./release-snapshot.mjs";
import { createReleaseLedger, writeRelease, readLedger, acquireLease, heartbeat, recordReleaseRound } from "./release-ledger.mjs";
import { fenced, epochTrailer } from "./release-fence.mjs";
import { holdCheck, exemptionsSection, runControl, VERBS as CONTROL_VERBS } from "./release-control.mjs";
import { parseFlakeConfig, classifyFailure, planRerun, flakeEntry, recordFlakes, readFlakes, isDeployWorkflow } from "./release-flakes.mjs";
import { readActive } from "./release-ledger.mjs";
import { statusFromCli, policyFromYaml } from "./release-status.mjs";
import { parseFixConfig } from "./release-fixloop.mjs";
import { hostPreflightStep, markReadyStep, stagingHealthStep, parsePreflightConfig } from "./release-preflight.mjs";
import { roleRefusal } from "./release-credentials.mjs";
import { mergeGuard } from "./release-gate.mjs";
import { mergeBlackoutKeys, inBlackout } from "./release-blackout.mjs";
import { shipGuard } from "./acceptance.mjs";

export const RELEASE_STEPS = ["preflight", "host-preflight", "release-pr", "ci-green", "review", "fixes", "mark-ready", "rehearsal", "promotion", "post-merge", "deploy"];
const ID_RE = /^r\d{8}-\d{6}-\d+$/;
const BLOCKED_EXIT = 3;

export function releaseRoot(env = process.env) {
  return env.FORGEDOCK_RELEASE_DIR || join(homedir(), ".forge", "releases");
}
export function newReleaseId(now = Date.now(), pid = process.pid) {
  return `r${new Date(now).toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15)}-${pid}`;
}

/** Handle on one release directory; every write is atomic. */
export function openRelease(root, id, mounts) {
  if (!ID_RE.test(String(id ?? ""))) throw new Error(`invalid release id ${JSON.stringify(id)}`);
  const file = join(root, id, "state.json");
  return {
    id, file,
    exists: () => existsSync(file),
    load: () => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } },
    save: (state) => { assertDiskPath(root, mounts); mkdirSync(join(root, id), { recursive: true }); writeAtomic(file, JSON.stringify(state, null, 2) + "\n", { private: true }); },
  };
}

const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
/** Who holds the release job lock (`<id>/job.lock`, #6860): `{pid}` of a live local job, else null (a dead holder's lock is stale). */
export function jobHolder(root, id) {
  try {
    const l = JSON.parse(readFileSync(join(root, id, "job.lock"), "utf8"));
    return Number.isInteger(l?.pid) && pidAlive(l.pid) ? { pid: l.pid } : null;
  } catch { return null; }
}
/** Take the job lock exclusively (wx create, so two concurrent `--resume` runs cannot both win state.json); @returns {{release}|{held: {pid}}} */
export function acquireJobLock(root, id) {
  const file = join(root, id, "job.lock");
  mkdirSync(join(root, id), { recursive: true });
  for (let i = 0; i < 2; i++) {
    try {
      writeFileSync(file, JSON.stringify({ pid: process.pid }) + "\n", { flag: "wx", mode: 0o600 });
      return { release: () => { try { unlinkSync(file); } catch { /* already gone */ } } };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const h = jobHolder(root, id);
      if (h) return { held: h };
      try { unlinkSync(file); } catch { /* raced with another cleaner: retry */ }
    }
  }
  return { held: { pid: 0 } };
}

/** #6833: `release.promotion`: `auto` (the tool merges on GATE_PASS) or `owner` (it stops at GATE_PASS and the owner merges); anything else is unset (today's `auto_merge`/`--merge` behaviour). */
const promotionOf = (v) => { const p = String(v ?? "").trim().toLowerCase(); return p === "auto" || p === "owner" ? p : null; };
/** #6833: whether the promotion step may merge: `release.promotion: owner` never does, even with `--merge`; otherwise `--merge` or `release.auto_merge`/`promotion: auto`. */
const mayMerge = (opts, config) => config.promotion !== "owner" && !!(opts.merge || config.autoMerge);
const STOP_WHY = (config, what) => config.promotion === "owner" ? `${what}; release.promotion is owner: the owner merges` : `${what}; promotion is opt-in (--merge or release.auto_merge)`;

/** forge.yaml `release.*` of `raw`: `{autoMerge, artifactCheck, versionSync, publishWorkflow, rehearsal, preflight, mode, branchPattern, fixMode}` (#5253, #5276, #5277). */
export function readReleaseConfig(raw) {
  let r = {};
  try { r = parseForgeYaml(String(raw ?? ""))?.release ?? {}; } catch { r = {}; }
  const off = (v) => ["false", "off", "no", "0", ""].includes(String(v ?? "").trim().toLowerCase());
  return { ...(r.scorecard !== undefined && !off(r.scorecard) ? { scorecard: true } : {}), autoMerge: promotionOf(r.promotion) === "auto" ? true : promotionOf(r.promotion) === "owner" ? false : !off(r.auto_merge), ...(promotionOf(r.promotion) ? { promotion: promotionOf(r.promotion) } : {}), artifactCheck: r.artifact_check || null, versionSync: !off(r.version_sync), publishWorkflow: r.publish_workflow || null, ...(r.managed !== undefined && !off(r.managed) ? { managed: true } : {}), ...managedKeys(raw, r), ...freezeKeys(raw, r), ...optKeys(r), ...snapshotKeys(r), ...ciGreenKeys(r) };
}

/** `{nightly, budget}` (#5569) only when `release.managed` is on: the forge.yaml `nightly:` and `budget:` blocks. */
function managedKeys(raw, r) {
  if (r.managed === undefined || off2(r.managed)) return {};
  let y = {}; try { y = parseForgeYaml(String(raw ?? "")) ?? {}; } catch { y = {}; }
  return { nightly: parseNightlyConfig(y.nightly), budget: parseBudgetConfig(y.budget) };
};
function off2(v) { return ["false", "off", "no", "0", ""].includes(String(v ?? "").trim().toLowerCase()); }

/**
 * Managed gate before the first step (#5569; there is no APPROVED state, so this is where it applies): a red nightly blocks only
 * `lane: release` (T0-T2 reds and unskippable classes), and a forecast over the month's remaining minutes applies `budget.on_exceed`
 * (p0 never). Every read is best effort: unreadable facts proceed. @returns {{blocked?, reason?, ciMode?}}
 */
export async function managedGate({ io, repo, config, lane, root }) {
  if (lane === "release" && config.managed && io.api) { // #5566: a conflicted or unvalidated merge-back holds the release (never trains or p0)
    try {
      const { syncBlocksRelease } = await import("./release-mergeback.mjs");
      const { readActive } = await import("./release-ledger.mjs");
      const active = await readActive({ io, repo, credential: "driver" });
      if (syncBlocksRelease(active, lane)) return { blocked: true, reason: `merge-back sync PR #${active.sync?.pr ?? "?"} is ${active.sync?.conflicted ? "conflicted" : "unvalidated or unmerged"}; merge it green before a release starts` };
    } catch { /* best effort: an unreadable ledger proceeds */ }
  }
  if (config.nightly) {
    try {
      const n = await readNightly({ gh: (a) => io.gh(a), repo, cfg: config.nightly, now: io.now() });
      if (n?.reds.length) await fileNightlyRed({ gh: (a) => io.gh(a), repo, reds: n.reds, run: n.run });
      const hit = blocksRelease({ lane, reds: n?.reds ?? [], cfg: config.nightly });
      if (hit.length) return { blocked: true, reason: `nightly is red: ${hit.map((r) => r.name).join(", ")}` };
    } catch { /* best effort */ }
  }
  if (config.budget) {
    try {
      const forecast = trailingMedian(historyFromRoot(root), lane);
      const facts = await detectBudget({ gh: (a) => io.gh(a), repo, policy: config.ciPolicy, now: io.now() });
      const remaining = facts.budget != null && facts.mtd != null ? facts.budget * (1 - (config.ciPolicy?.reservePct ?? 10) / 100) - facts.mtd : null;
      const r = applyOnExceed({ lane, forecast, remaining, cfg: config.budget });
      if (r.action === "hold") return { blocked: true, reason: `budget hold: ${r.why}` };
      if (r.action === "local-first") return { ciMode: "local-first", why: r.why };
    } catch { /* best effort */ }
  }
  return {};
}

/** `{intakeAutoResume, tracker}` only when configured (#5555): forge.yaml `freeze.intake_auto_resume`, `release.tracker`. */
function freezeKeys(raw, r) {
  let f = {}; try { f = parseForgeYaml(String(raw ?? ""))?.freeze ?? {}; } catch { f = {}; }
  const on = f.intake_auto_resume !== undefined && !["false", "off", "no", "0", ""].includes(String(f.intake_auto_resume).trim().toLowerCase());
  return { ...(on ? { intakeAutoResume: true } : {}), ...(r.tracker ? { tracker: r.tracker } : {}) };
};

/** `{mode, branchPattern, fixMode}` only when configured (#5276): mode `snapshot` cuts release/<id>; anything else is `freeze`. */
function snapshotKeys(r) {
  const pick = (v, ok, dflt) => (ok.includes(String(v).trim().toLowerCase()) ? String(v).trim().toLowerCase() : dflt);
  return {
    ...(r.mode ? { mode: pick(r.mode, ["snapshot", "freeze"], "freeze") } : {}),
    ...(r.branch_pattern ? { branchPattern: String(r.branch_pattern) } : {}),
    ...(r.fix_mode ? { fixMode: pick(r.fix_mode, ["cherry-pick", "recut"], "cherry-pick") } : {}),
    ...(r.fix_branch ? { fixBranch: pick(r.fix_branch, ["release", "staging"], "staging") } : {}), // release: CI fixes are lanes on release/<id>, forward-ported to staging
    ...mergeBlackoutKeys(r),
  };
};
export const isSnapshot = (config) => config?.mode === "snapshot";

/** `{rehearsal}` / `{preflight}` only when configured, so the config of a repo without them keeps its shape. */
function optKeys(r) { const rehearsal = parseRehearsalConfig(r), preflight = parsePreflightConfig(r); return { ...(r?.allow_red_staging === true || String(r?.allow_red_staging).toLowerCase() === "true" ? { allowRedStaging: true } : {}), ...(rehearsal ? { rehearsal } : {}), ...(preflight ? { preflight } : {}) }; };

const json = (s) => JSON.parse(String(s || "null"));

/** The bundle list of PRs merged into `base` since the last release PR (the newest merged head->base PR). */
export async function bundleList({ io, repo, head, base }) {
  // the last release into base: a staging PR or a snapshot release/* branch (a --head staging lookup never saw snapshot releases, so every bundle hit the 200 cap)
  const prior = json(await io.gh(["pr", "list", "--repo", repo, "--base", base, "--state", "merged", "--limit", "30", "--json", "mergedAt,headRefName"])) ?? [];
  const last = prior.filter((p) => p.headRefName === head || /^release\//.test(String(p.headRefName))).map((p) => p.mergedAt).sort().pop();
  const merged = json(await io.gh(["pr", "list", "--repo", repo, "--base", head, "--state", "merged", "--limit", "200", "--json", "number,title,mergedAt,mergeCommit,closingIssuesReferences"])) ?? [];
  return merged.filter((p) => !last || p.mergedAt > last).sort((a, b) => a.number - b.number);
}

const bundleBody = (list) => `## Release bundle\n\n${list.length ? list.map((p) => `- #${p.number} ${p.title}`).join("\n") : "_No merged PRs found since the last release._"}\n`;

/** #6013: one `state.rounds` entry per distinct head and outcome (a resume does not double-count). */
function noteRound(ctx, r) {
  const { state, io } = ctx;
  if ((state.rounds ?? []).some((x) => x.head === r.head && x.outcome === r.outcome)) return;
  const at = new Date(io.now?.() ?? Date.now()).toISOString();
  recordReleaseRound(state, { ...r, startedAt: at, endedAt: at });
  ctx.save();
}

async function preflightStep(ctx) {
  const { io, repo, state, staging } = ctx;
  // Snapshot mode: lanes keep merging to staging; the release is cut from a fixed SHA, so nothing is refused or held (#5276).
  const health = await stagingHealthStep(ctx);
  if (health.refused) {
    state.knownFailures = health.failed;
    noteRound(ctx, { head: health.head, outcome: "red-staging", cause: health.failed.some((f) => f.cause === "regression") || !health.failed.length ? "regression" : "runner" });
    ctx.save(); return { refused: health.refused, failed: health.failed }; }
  state.knownFailures = health.cutBehind ? [] : (health.failed ?? []); // behind a red HEAD the failures are not in the cut: they must not reach a fix round
  const warn = health.warning ? { warning: health.warning } : {};
  if (health.ok && !health.warning && health.head) state.stagingGreen = { sha: health.head }; // #6603: ci-green reuses it for a release head with the same tree
  if (isSnapshot(ctx.config) && health.ok && !health.warning && /^[0-9a-f]{40}$/.test(String(health.head)) && !state.release) { // #6829: the cut sha is the newest green commit, recorded before any branch exists
    state.cut = { sha: health.head, stagingHead: health.stagingHead ?? health.head, behind: health.cutBehind ?? 0 };
    if (state.cut.behind) io.print?.(`release: staging ${staging}@${String(state.cut.stagingHead).slice(0, 8)} is not green; cutting at the newest green commit ${String(health.head).slice(0, 8)} (${state.cut.behind} commit(s) behind)`);
  }
  if (isSnapshot(ctx.config)) return { snapshot: true, held: 0, ...warn };
  const lanes = await io.runningLanes(repo);
  if (lanes.length) return { refused: `lanes of ${repo} are running (${lanes.map((l) => `${l.batch}#${l.issue}`).join(", ")}); wait or cancel them` };
  const open = json(await io.gh(["pr", "list", "--repo", repo, "--base", staging, "--state", "open", "--json", "number"])) ?? [];
  if (open.length) return { refused: `open PRs target ${staging}: ${open.map((p) => `#${p.number}`).join(", ")}; merge or close them first` };
  // Hold: K=1 on every unfinished batch of the repo; the previous K is recorded so it can be restored, also after a kill.
  state.held ??= [];
  for (const b of await io.batches(repo)) {
    if (state.held.some((h) => h.batch === b.id)) continue;
    state.held.push({ batch: b.id, k: b.k });
    ctx.save();
    await io.setParallel(b.id, 1);
  }
  return { held: state.held.length, ...warn };
}

/** Restore every held batch to its recorded K; best effort, recorded as it goes. */
export async function restoreBatches(ctx) {
  const { io, state } = ctx;
  for (const h of state.held ?? []) {
    if (h.restored) continue;
    try { await io.setParallel(h.batch, h.k ?? 1); h.restored = true; } catch (e) { io.print(`release: could not restore K=${h.k} on batch ${h.batch}: ${e.message}`); }
  }
  ctx.save();
}

/** Snapshot mode: cut release/<id> (once; a resume reuses the recorded branch) and open release/<id> -> default. */
async function snapshotPrStep(ctx) {
  const { io, repo, staging, def, state } = ctx;
  if (!io.git) throw new Error("snapshot releases need io.git");
  if (!state.release) {
    const bundle = await bundleList({ io, repo, head: staging, base: def });
    const cut = await cutSnapshot({ io, git: io.git, repo, staging, def, pattern: ctx.config.branchPattern ?? DEFAULT_PATTERN, id: state.id, bundle, ...(state.cut?.sha ? { at: state.cut.sha } : {}) });
    if (cut.refused) return { refused: cut.refused };
    state.release = cut.record; state.releaseBundle = bundle.filter((p) => cut.record.bundle.includes(p.number)); // PRs merged after the cut are not in this release
    ctx.save();
  }
  const { branch } = state.release;
  const found = json(await io.gh(["pr", "list", "--repo", repo, "--base", def, "--head", branch, "--state", "open", "--json", "number,headRefOid,url"]))?.[0];
  if (found) { noteRound(ctx, { pr: found.number, head: found.headRefOid, outcome: "cut" }); return { pr: found.number, head: found.headRefOid, url: found.url, reused: true, branch }; }
  const list = state.releaseBundle ?? [];
  const url = String(await io.gh(["pr", "create", "--repo", repo, "--base", def, "--head", branch, "--title", `Release: ${branch} -> ${def}`, "--body", bundleBody(list) + await exemptionBody(ctx) + await scorecardBody(ctx)])).trim();
  const n = Number(/\/pull\/(\d+)/.exec(url)?.[1]);
  if (!Number.isSafeInteger(n)) throw new Error(`gh pr create returned no PR url: ${url}`);
  state.steps["release-pr"] = { done: false, result: { pr: n } }; // writeRecord reads the PR number from here
  await writeRecord(ctx);
  const v = json(await io.gh(["pr", "view", String(n), "--repo", repo, "--json", "headRefOid"]));
  noteRound(ctx, { pr: n, head: v?.headRefOid, outcome: "cut" });
  return { pr: n, head: v?.headRefOid, url, reused: false, bundle: list.length, branch };
}

async function releasePrStep(ctx) {
  if (isSnapshot(ctx.config)) return snapshotPrStep(ctx);
  const { io, repo, staging, def } = ctx;
  const found = json(await io.gh(["pr", "list", "--repo", repo, "--base", def, "--head", staging, "--state", "open", "--json", "number,headRefOid,url"]))?.[0];
  if (found) return { pr: found.number, head: found.headRefOid, url: found.url, reused: true };
  const list = await bundleList({ io, repo, head: staging, base: def });
  const url = String(await io.gh(["pr", "create", "--repo", repo, "--base", def, "--head", staging, "--title", `Release: ${staging} -> ${def}`, "--body", bundleBody(list) + await exemptionBody(ctx) + await scorecardBody(ctx), ...(ctx.config.preflight ? ["--draft"] : [])])).trim();
  const n = Number(/\/pull\/(\d+)/.exec(url)?.[1]);
  if (!Number.isSafeInteger(n)) throw new Error(`gh pr create returned no PR url: ${url}`);
  const v = json(await io.gh(["pr", "view", String(n), "--repo", repo, "--json", "headRefOid"]));
  return { pr: n, head: v?.headRefOid, url, reused: false, bundle: list.length };
}

/** The per-release scorecard (#6084) as a PR-body section with its regressions line; "" on any error (never blocks the PR). */
async function scorecardBody({ io, repo, state, config }) {
  // #6621: opt-in (forge.yaml release.scorecard: true). The repo-wide comment crawl took 27-68 min per cut and runs on synchronous gh
  // calls, so no in-process timeout can bound it; a release never pays for it unless asked. A test/host seam (io.scorecard) still renders.
  if (!io.scorecard && config?.scorecard !== true) return "";
  try {
    const sc = io.scorecard ? await io.scorecard({ repo, release: state.release?.version ?? state.id }) : await (await import("../stats/scorecard.mjs")).gatherScorecard({ repo, release: state.release?.version ?? state.id }, { gh: io.gh, useCache: true });
    if (!sc) return "";
    const { renderScorecard } = await import("../stats/scorecard.mjs");
    return `\n\n${renderScorecard(sc)}\n`;
  } catch { return ""; }
}

/** The live operator exemptions as a PR-body section (#5568, I20); "" when unmanaged, none, or `_active` is unreadable. */
async function exemptionBody({ io, repo, config }) {
  if (!config.managed || !io.api) return "";
  try { return exemptionsSection((await readActive({ io, repo, credential: "driver" })).exemptions, io.now?.()); } catch { return ""; }
}

/** GATE_PASS marker on the PR and the `forge/deploy-gate` conclusion at `head`. */
export async function gateState({ io, repo, pr, head }) {
  const comments = json(await io.gh(["pr", "view", String(pr), "--repo", repo, "--json", "comments"]))?.comments ?? [];
  const bodies = comments.map((c) => String(c.body ?? ""));
  let marker = null;
  // #6605: only the final staging-review verdict is the pass, never a pre-check or test-gate comment.
  for (const b of bodies) { if (b.includes("FORGE:GATE_PASS:TYPE=staging-review")) marker = "pass"; else if (b.includes("FORGE:GATE_FAILURE")) marker = "failure"; }
  const checks = json(await io.gh(["api", `repos/${repo}/commits/${head}/check-runs`, "--jq", "[.check_runs[] | {name, conclusion}]"])) ?? [];
  let gate = checks.find((c) => c.name === "forge/deploy-gate");
  // gate-marker-check.yml posts forge/deploy-gate as a commit STATUS (POST /statuses), not a check run: read the
  // combined status too, or promotion never sees the gate it waits for.
  if (!gate) {
    const statuses = json(await io.gh(["api", `repos/${repo}/commits/${head}/status`, "--jq", "[.statuses[] | {name: .context, conclusion: .state}]"])) ?? [];
    gate = statuses.find((c) => c.name === "forge/deploy-gate");
  }
  return { marker, deployGate: gate?.conclusion ?? null };
}

const GATE_POLLS = 12, GATE_POLL_MS = 10_000;

/** Re-run the newest gate-marker-check run on `head`: the bot's GATE_PASS comment never triggers it, so the status would stay pending. */
async function retriggerGate({ io, repo, head, fence }) {
  try {
    const runs = json(await io.gh(["run", "list", "--repo", repo, "--workflow", "gate-marker-check.yml", "--commit", head, "--json", "databaseId", "--limit", "1"])) ?? [];
    if (!runs[0]?.databaseId) return null;
    const f = await fenced(fence, { action: "rerun", key: `rerun:${runs[0].databaseId}` }, () => io.gh(["run", "rerun", String(runs[0].databaseId), "--repo", repo]));
    return f.refused ?? null; // #5553: a fenced host stops here
  } catch { return null; /* a run still in progress cannot be rerun, and it re-reads the markers anyway: just wait */ }
}

/**
 * #5568 (5.5): `rerun --failed` once per job for failed runs on `head` whose failures all carry a known infra signature, inside
 * `ci.rerun_budget_min`; every decision (rerun or not, and why) is recorded in `flakes.json`. Best effort: never throws.
 * @returns {{reran: string[], skipped: object[]}}
 */
export async function rerunInfraFlakes({ io, repo, head, fence, policy }) {
  const out = { reran: [], skipped: [] };
  try {
    const cfg = parseFlakeConfig(policy);
    if (!fence?.lctx || !(cfg.rerunBudgetMin > 0)) return out;
    const prior = await readFlakes(fence.lctx), done = prior.filter((f) => f.rerun).map((f) => `${f.sha}:${f.check}`);
    const runs = json(await io.gh(["run", "list", "--repo", repo, "--commit", head, "--status", "failure", "--json", "databaseId,name,attempt", "--limit", "20"])) ?? [];
    const at = new Date(io.now?.() ?? Date.now()).toISOString(), entries = [];
    let spentMin = 0;
    for (const r of runs) {
      if (isDeployWorkflow(r.name)) { out.skipped.push({ name: r.name, why: "deploy-class: handled by release-deploy recover" }); continue; } // #6015: never a log-regex rerun
      const log = String(await io.gh(["run", "view", String(r.databaseId), "--repo", repo, "--log-failed"]).catch(() => "")).slice(-20_000);
      const c = classifyFailure(log);
      const [d] = planRerun({ jobs: [{ key: `${head}:${r.name}`, name: r.name, class: c.class, attempt: r.attempt }], done, spentMin, budgetMin: cfg.rerunBudgetMin });
      if (d.rerun) {
        const f = await fenced(fence, { action: "rerun", key: `rerun-failed:${r.databaseId}` }, () => io.gh(["run", "rerun", String(r.databaseId), "--repo", repo, "--failed"]));
        if (f.refused) { out.skipped.push({ name: r.name, why: f.refused }); continue; }
        out.reran.push(r.name);
      } else out.skipped.push({ name: r.name, why: d.why, ...(d.capped ? { capped: true } : {}) });
      entries.push(flakeEntry({ check: r.name, signature: c.signature, kind: c.class === "infra" ? "infra" : "decision", sha: head, runIds: [r.databaseId], at, rerun: d.rerun, attempt: r.attempt, reuseForfeited: d.rerun }));
    }
    // #6014: a rerun entry carries the attempt count and the forfeited reuse; a cap refusal is a visible decision entry, never an infra one
    await recordFlakes(fence.lctx, entries.filter((e) => e.kind === "infra" || e.attempt != null && !e.rerun && out.skipped.some((s) => s.capped && s.name === e.check)));
  } catch { /* best effort */ }
  return out;
}

/** Re-trigger the gate, then poll (bounded) until `forge/deploy-gate` is success or failure; @returns the last gateState. */
async function awaitGate({ io, repo, pr, head, gate, fence }) {
  const refused = await retriggerGate({ io, repo, head, fence });
  if (refused) return { ...gate, fenced: refused };
  for (let i = 0; i < GATE_POLLS && gate.deployGate !== "success" && gate.deployGate !== "failure"; i++) {
    await io.sleep(GATE_POLL_MS);
    gate = await gateState({ io, repo, pr, head });
  }
  return gate;
}

/**
 * `release.merge_blackout`: an automatic merge that falls in a window waits until it ends (`io.sleep`), then the promotion step runs again
 * from the top on the then-current head (gate, chain and head checks all re-read). @returns `{held: true}` after the wait, or null.
 */
async function blackoutHold(ctx, pr) {
  if (ctx.config.mergeBlackoutError) return { refused: `${ctx.config.mergeBlackoutError}; fix release.merge_blackout, then resume (no merge while the window cannot be read)` };
  if (!ctx.config.mergeBlackout?.length) return null;
  const b = inBlackout(ctx.config.mergeBlackout, ctx.io.now());
  if (!b) return null;
  const at = new Date(b.untilMs).toISOString();
  ctx.io.print?.(`release: GATE_PASS on #${pr}, but merges to ${ctx.def} are blacked out (${b.spec}); holding the merge until ${at}`);
  (ctx.state.blackoutHolds ??= []).push({ pr, spec: b.spec, until: at }); ctx.save?.();
  await ctx.io.sleep(Math.max(0, b.untilMs - ctx.io.now()));
  return { held: true };
}

async function promotionStep(ctx) {
  const { io, repo, state, opts } = ctx;
  if (state.release && io.git && ctx.config.fixBranch === "release") { try { await forwardPorts(ctx); } catch { /* best effort: retried at the next resume */ } }
  const { pr } = state.steps["release-pr"].result;
  const view = json(await io.gh(["pr", "view", String(pr), "--repo", repo, "--json", "state,mergeCommit,headRefOid,headRefName"]));
  const head = view?.headRefOid;
  // Already merged (by hand, or by a crashed --merge run): hand the merge sha to post-merge; never gate or merge again.
  if (view?.state === "MERGED" && view?.mergeCommit?.oid) return { merged: true, alreadyMerged: true, mergeCommit: view.mergeCommit.oid, head };
  if (view?.state === "CLOSED") return { stopped: true, why: `release PR #${pr} was closed without merging`, head };
  if (state.release) {
    const chain = checkChain({ git: io.git, record: state.release, sha: head, staging: ctx.staging, exact: true });
    if (!chain.ok) return { stopped: true, why: `release head ${head} is not snapshot + recorded cherry-picks: ${chain.why}`, head };
  }
  if (state.release && ctx.config.managed && io.git) { // #5565: a p0 may have landed on the default branch after the cut; the merge refuses until it is in the head (recut brings it in)
    let behind = false; try { behind = defaultBehind({ git: io.git, def: ctx.def, head }); } catch { /* unreadable: the chain check above already read the repo */ }
    if (behind) return { stopped: true, why: `${ctx.def} is not an ancestor of release head ${String(head).slice(0, 8)}: a p0 landed after the cut; set release.fix_mode: recut and resume to merge ${ctx.def} into the pinned release branch`, head };
  }
  if (ctx.fence) return managedPromotion(ctx, { pr, head, headRef: view?.headRefName });
  let gate = await gateState({ io, repo, pr, head });
  if (gate.marker !== "pass") return { stopped: true, why: `no FORGE:GATE_PASS on #${pr} (last marker: ${gate.marker ?? "none"})`, head };
  if (gate.deployGate !== "success" && gate.deployGate !== "failure") gate = await awaitGate({ io, repo, pr, head, gate, fence: ctx.fence });
  if (gate.fenced) return { refused: gate.fenced, head };
  if (gate.deployGate === "failure" && ctx.config.managed && io.git) { // #5568: policy loaded lazily (release-config imports this module)
    const { readPolicy } = await import("./release-config.mjs");
    const policy = readPolicy({ io, defaultBranch: ctx.def }).policy;
    const rr = await rerunInfraFlakes({ io, repo, head, fence: ctx.fence, policy });
    if (rr.reran.length) noteRound(ctx, { pr, head, outcome: "rerun-flake", cause: "flake" }); // #6013: a rerun that clears an infra failure is a flake round
  }
  const cmd = `gh pr merge ${pr} --repo ${repo} --merge --match-head-commit ${head}`;
  if (!mayMerge(opts, ctx.config)) { io.print(`GATE_PASS on #${pr}. Merge when ready:\n  ${cmd}`); return { stopped: true, why: STOP_WHY(ctx.config, "GATE_PASS"), cmd, head, gate }; }
  if (gate.deployGate !== "success") return { stopped: true, why: `forge/deploy-gate is ${gate.deployGate ?? "absent"}, not success${gate.deployGate === "failure" ? "" : ` after ${GATE_POLLS} polls`}`, head, gate };
  const acc = await shipGuard({ io, repo, pr, headRef: view?.headRefName }); // #6493: a milestone/* head never merges past the feature-acceptance gate
  if (!acc.ok) return { stopped: true, why: `feature acceptance blocked #${pr}: ${acc.reasons.join("; ")}`, head, gate };
  const bh = await blackoutHold(ctx, pr);
  if (bh?.refused) return { stopped: true, why: bh.refused, head };
  if (bh) return promotionStep(ctx);
  const f = await fenced(ctx.fence, { action: "merge", key: `merge:${pr}:${head}` }, (epoch) => io.gh(["pr", "merge", String(pr), "--repo", repo, "--merge", "--match-head-commit", head, ...(epoch != null ? ["--body", epochTrailer(epoch)] : [])]));
  if (f.refused) return { refused: f.refused, head, gate };
  return { merged: true, head, gate };
}

const MERGE_FLAG = { "merge-commit": "--merge", squash: "--squash", rebase: "--rebase" };

/** #5561 (I1, I12): the managed merge. The gate is the `forge/release-gate` check run from the configured app, never the GATE_PASS marker. */
export async function managedPromotion(ctx, { pr, head, headRef = null }) {
  const { io, repo, state, opts } = ctx;
  const refusedRole = roleRefusal(ctx.fence.lctx.credential, "merge", { branch: ctx.def });
  if (refusedRole) return { refused: refusedRole, head };
  const { readPolicy } = await import("./release-config.mjs"); // lazy: release-config imports this module
  const policy = readPolicy({ io, defaultBranch: ctx.def }).policy;
  const g = await (io.mergeGuard ?? mergeGuard)({ io, repo, head, state, policy, staging: ctx.staging });
  if (!g.ok) {
    if (policy && /failure|not green/.test(g.why)) await rerunInfraFlakes({ io, repo, head, fence: ctx.fence, policy }); // #5568: transient infra only; the next resume re-checks the guard
    return { stopped: true, why: `merge guard: ${g.why}`, head };
  }
  const flag = MERGE_FLAG[policy.merge?.method ?? "merge-commit"];
  const cmd = `gh pr merge ${pr} --repo ${repo} ${flag} --match-head-commit ${head}`;
  if (!mayMerge(opts, ctx.config)) { io.print(`Release gate passed on #${pr}. Merge when ready:\n  ${cmd}`); return { stopped: true, why: STOP_WHY(ctx.config, "release gate passed"), cmd, head }; }
  const acc = await shipGuard({ io, repo, pr, headRef }); // #6493
  if (!acc.ok) return { stopped: true, why: `feature acceptance blocked #${pr}: ${acc.reasons.join("; ")}`, head };
  const bh = await blackoutHold(ctx, pr);
  if (bh?.refused) return { stopped: true, why: bh.refused, head };
  if (bh) return promotionStep(ctx);
  const f = await fenced(ctx.fence, { action: "merge", key: `merge:${pr}:${head}` }, (epoch) => io.gh(["pr", "merge", String(pr), "--repo", repo, flag, "--match-head-commit", head, "--body", [`Forge-Release: ${state.id}`, ...(epoch != null ? [epochTrailer(epoch)] : [])].join("\n")]));
  if (f.refused) return { refused: f.refused, head };
  return { merged: true, head };
}

/**
 * #6899 `forgedock release adopt <PR>`: an open release PR (`release/*` -> default) the tool did not cut. Its head must be a staging snapshot plus
 * clean `cherry-pick -x` picks of staging commits (`deriveRecord`, verified by `checkChain`). Writes the FORGE:RELEASE marker into the PR body
 * and a run state whose `preflight` and `release-pr` steps are done, so a resume continues from ci-green. A PR that already carries a record
 * with a local run state is that release (returned with `existing`). @returns {{id, snapshot, picks, existing?}|{refused: string}}
 */
export async function adoptRelease({ io, repo, pr, root, config = {}, staging, def }) {
  if (!isSnapshot(config)) return { refused: "release adopt needs release.mode: snapshot (a pinned release/<id> branch)" };
  if (!io.git) return { refused: "release adopt needs io.git" };
  const v = json(await io.gh(["pr", "view", String(pr), "--repo", repo, "--json", "number,state,baseRefName,headRefName,headRefOid,body,url"]));
  if (!v) return { refused: `PR #${pr} not found` };
  if (v.state !== "OPEN") return { refused: `PR #${pr} is ${String(v.state).toLowerCase()}, not open` };
  if (v.baseRefName !== def) return { refused: `PR #${pr} targets ${v.baseRefName}, not ${def}` };
  const prefix = patternPrefix(config.branchPattern ?? DEFAULT_PATTERN);
  if (!String(v.headRefName).startsWith(prefix) && !String(v.headRefName).startsWith("release/")) return { refused: `PR #${pr} head ${v.headRefName} is not a release branch (${prefix}*)` };
  const prior = parseRecord(v.body);
  if (prior?.id && ID_RE.test(prior.id)) { const st = openRelease(root, prior.id).load(); if (st) return { id: prior.id, snapshot: st.release?.snapshot ?? prior.snapshot, picks: (st.release?.picks ?? prior.picks ?? []).length, existing: true }; }
  const id = newReleaseId(io.now());
  const d = deriveRecord({ git: io.git, staging, def, branch: v.headRefName, head: v.headRefOid, id });
  if (d.err) return { refused: `PR #${pr} is not a staging snapshot plus clean cherry-picks: ${d.err}` };
  const all = await bundleList({ io, repo, head: staging, base: def });
  const bundle = all.filter((p) => p.mergeCommit?.oid && isAncestorSafe(io.git, p.mergeCommit.oid, d.record.snapshot));
  d.record.bundle = bundle.map((p) => p.number);
  d.record.issues = [...new Set(bundle.flatMap((p) => (p.closingIssuesReferences ?? []).map((i) => i.number)))].sort((a, b) => a - b);
  const at = new Date(io.now()).toISOString();
  const state = { v: 1, id, repo, startedAt: at, held: [], adoptedFrom: pr, release: d.record, releaseBundle: bundle,
    steps: { preflight: { done: true, at, result: { snapshot: true, adopted: true } }, "release-pr": { done: true, at, result: { pr, head: v.headRefOid, url: v.url, reused: true, adopted: true, branch: v.headRefName } } } };
  openRelease(root, id).save(state);
  await writeRecord({ io, repo, state });
  return { id, snapshot: d.record.snapshot, picks: d.record.picks.length };
}
function isAncestorSafe(git, a, b) { try { git(["merge-base", "--is-ancestor", a, b]); return true; } catch { return false; } };

const OPTIONAL_STEPS = ["host-preflight", "mark-ready", "deploy"];

const STEP_FNS = {
  preflight: preflightStep,
  "host-preflight": hostPreflightStep,
  "release-pr": releasePrStep,
  "ci-green": (ctx) => ciGreenStep(ctx),
  review: (ctx) => reviewStep(ctx),
  fixes: (ctx) => fixStep(ctx),
  "mark-ready": markReadyStep,
  rehearsal: (ctx) => rehearsalStep(ctx),
  promotion: promotionStep,
  "post-merge": (ctx) => postMergeStep(ctx),
  deploy: (ctx) => deployStep(ctx),
};

/** The step table with `over` replacing steps by name (tests stub the steps that need a real repo). */
export const withStubs = (over = {}) => ({ ...STEP_FNS, ...over });

/**
 * Run the job: each step not yet done, in order. A step result with `refused`, `blocked` or `stopped` ends the run and is not
 * marked done (the next resume retries it). Batches are restored on every exit that ends the job (finished, refused, thrown).
 * @returns {{id, status: "done"|"refused"|"blocked"|"stopped"|"awaiting-ci-request", step?, reason?}}
 */
export async function runRelease({ io, repo, opts = {}, config = {}, branches = {}, root, id, steps = STEP_FNS, mounts }) {
  const rel = openRelease(root, id, mounts);
  const lock = acquireJobLock(root, id); // #6860: one job per release; a concurrent --resume must not race on state.json
  if (lock.held) return { id, status: "refused", step: "lock", reason: `another job (pid ${lock.held.pid}) holds release ${id}` };
  try { return await runReleaseLocked({ io, repo, opts, config, branches, root, id, steps, mounts, rel }); } finally { lock.release(); }
}

async function runReleaseLocked({ io, repo, opts, config, branches, root, id, steps, mounts, rel }) {
  // #5550: managed releases read the ledger first (it is authoritative; the local file is a cache); off = no ledger call at all.
  const lctx = config.managed && io.api ? { io, repo, credential: "driver" } : null;
  const led = lctx ? await readLedger(lctx, id) : null;
  if (led?.rejected) return { id, status: "refused", step: "ledger", reason: `ledger of ${id} rejected: ${led.rejected}` };
  let ledgerHead = led?.head ?? null;
  const mirror = async (s) => { // best effort: a lost race means another writer owns the release, which stops this run
    const r = ledgerHead ? await writeRelease(lctx, id, s, ledgerHead) : await createReleaseLedger(lctx, id, s);
    if (r.ok) ledgerHead = r.sha; else throw new Error(`release ${id}: ledger write lost the race (another writer holds the release)`);
  };
  const state = led?.state ?? rel.load() ?? { v: 1, id, repo, startedAt: new Date(io.now()).toISOString(), steps: {}, held: [] };
  state.opts = { merge: !!(opts.merge || state.opts?.merge) };
  if (opts.ciRequested) state.ciRequested = true; // #6519: `release --request-ci` survives a ledger-restored state
  if (lctx) {
    state.lane = opts.lane || state.lane || "release";
    if (!Object.values(state.steps).some((x) => x?.done)) {
      const g = await managedGate({ io, repo, config, lane: state.lane, root });
      if (g.blocked) return { id, status: "blocked", step: "gate", reason: g.reason };
      if (g.ciMode) { state.ciMode = g.ciMode; io.print?.(`release ${id}: ${g.why}; host checks run before paid CI`); }
    }
  }
  const holder = io.holder ?? `host-${process.pid}`;
  let ctx; // assigned below; takeLease runs only after it
  const takeLease = async () => { // #5553: the epoch fences every irreversible effect; the release PR carries the heartbeat comment
    const l = await acquireLease(lctx, { holder, release: id, issue: state.steps["release-pr"].result.pr, ttlS: config.leaseTtlS ?? 120, now: io.now() });
    if (!l.ok) return l.refused ?? "lease lost the race";
    const record = async (rec) => { const a = (state.intents ??= []); const i = a.findIndex((x) => x.key === rec.key); if (i < 0) a.push(rec); else a[i] = rec; ctx.save(); await mirror(state); };
    ctx.fence = { lctx, lease: l.lease, record, now: () => new Date(io.now()).toISOString() };
    return null;
  };
  ctx = { laneStrip: [], io, repo, opts: state.opts, config, state, staging: branches.staging || DEFAULT_STAGING_BRANCH, def: branches.default || "main", git: io.git, save: () => rel.save(state) };
  ctx.rollbackTrigger = (t) => { state.rollbackPending = { reason: t.reason, sha: t.sha }; rel.save(state); io.print?.(`release ${id}: rollback trigger recorded; run \`forgedock release rollback ${id} --reason "${String(t.reason).replace(/"/g, "'")}"\``); }; // #5563
  if (lctx) { // #5567: the fix loop's HELD goes through the control path; an infra-flake rerun through the fenced rerun
    ctx.hold = (ask) => runControl("hold", [id, "--reason", ask], { io, repo, policy: null, actor: holder, host: holder });
    ctx.rerunInfra = ({ head }) => rerunInfraFlakes({ io, repo, head, fence: ctx.fence, policy: config.policy });
  }
  ctx.save();
  if (lctx && io.git) { const { readPolicy } = await import("./release-config.mjs"); ctx.laneStrip = readPolicy({ io, defaultBranch: ctx.def }).policy?.credentials?.lane_env_strip ?? []; }
  let out;
  try {
    let again = true;
    while (again && !out) { // #6830: a cherry-picked blocker fix rewinds the head-bound steps; the job then re-runs them from ci-green
    again = false;
    for (const step of RELEASE_STEPS) {
      if (state.steps[step]?.done) continue;
      if (lctx && !ctx.fence && state.steps["release-pr"]?.done) { const why = await takeLease(); if (why) { out = { id, status: "refused", step: "lease", reason: why }; break; } }
      if (ctx.fence) { // #5556 (I24): a hold stops the run before the next step; an unreadable _active already ends it above
        const held = await holdCheck(lctx, id).catch(() => null);
        if (held) { out = { id, status: "refused", step, reason: held }; break; }
      }
      const result = await steps[step](ctx);
      if (result?.refused) { out = { id, status: "refused", step, reason: result.refused }; break; }
      if (result?.blocked) { out = { id, status: "blocked", step, reason: result.reason }; break; }
      if (result?.rewound) { io.print?.(`release ${id}: ${result.reason}; re-running CI and the delta review of the pick`); again = true; break; }
      if (result?.awaiting) { out = { id, status: "awaiting-ci-request", step, reason: result.awaiting }; break; } // #6519: request-gated CI, resumed by `release --request-ci`
      if (result?.skipped && OPTIONAL_STEPS.includes(step)) continue; // unconfigured: leaves no trace in the state
      if (result?.stopped) { state.steps[step] = { done: false, at: new Date(io.now()).toISOString(), result }; out = { id, status: "stopped", step, reason: result.why }; break; }
      state.steps[step] = { done: true, at: new Date(io.now()).toISOString(), result };
      ctx.save();
      if (lctx) await mirror(state);
      if (lctx && !ctx.fence && step === "release-pr") { const why = await takeLease(); if (why) { out = { id, status: "refused", step: "lease", reason: why }; break; } }
      if (ctx.fence) { // an unreadable _active ends the run too (I5): the next irreversible step would refuse anyway
        const hb = await heartbeat(lctx, ctx.fence.lease).catch((e) => ({ unreadable: e.message }));
        if (hb.fenced || hb.unreadable) { out = { id, status: "refused", step, reason: hb.fenced ? "fenced: another host took over the release lease" : `cannot read _active (${hb.unreadable})` }; break; }
      }
    }
    }
    out ??= { id, status: "done" };
  } finally {
    // A stop at GATE_PASS ends the release hold as well: nothing else is waiting on the batches.
    await restoreBatches(ctx);
  }
  if (lctx) { // #5569: Actions minutes of this release (sum of ceil per job), mirrored to the ledger below
    try { const m = await releaseMinutes({ gh: (a) => io.gh(a), repo, sinceMs: Date.parse(state.startedAt) }); if (m) state.minutes = { runs: m.runs, total: m.minutes }; } catch { /* best effort */ }
  }
  { // #5583: with a catalogue, the deploy-telemetry JSON lines of this release (FORGE_GATE_TELEMETRY file) are kept next to state.minutes; no catalogue, no write
    const tf = process.env.FORGE_GATE_TELEMETRY;
    try {
      if (tf && existsSync(tf) && existsSync(join(process.cwd(), ".forge/gates.yaml"))) {
        const recs = (await import("./release-gates.mjs")).parseTelemetry(readFileSync(tf, "utf8"));
        const gs = state.regates?.at(-1)?.gate_sha; // #5584: which gate-script sha evaluated these gates
        if (recs.length) state.gates = [...(state.gates ?? []), ...recs.map((r) => (gs && !r.gate_sha ? { ...r, gate_sha: gs } : r))];
      }
    } catch { /* best effort */ }
  }
  state.status = out.status; ctx.save();
  if (lctx) await mirror(state);
  return out;
}

/** Real effects. `runningLanes`/`batches` read the batch dirs of `repo` (a plan without `repo` is taken as this repo's). */
export function realReleaseIo({ env = process.env, exec = execFileSync, print = (l) => console.log(l), cwd = process.cwd() } = {}) {
  const gh = ghRunner(exec, print);
  const root = batchRoot(env);
  const mine = (b, repo) => { const r = b.readPlan()?.repo; return !r || r === repo; };
  const unfinished = (repo) => listBatches(root).map((id) => openBatch(root, id)).filter((b) => !b.readReport() && mine(b, repo));
  return {
    gh: (args) => gh(args), print,
    api: (method, path, body) => { // JSON in and out for the ledger (#5550); the error carries the HTTP status
      try { return JSON.parse(String(exec("gh", ["api", "-X", method, path, ...(body ? ["--input", "-"] : [])], { encoding: "utf8", input: body ? JSON.stringify(body) : undefined, maxBuffer: 64 << 20, stdio: ["pipe", "pipe", "pipe"] })) || "null"); }
      catch (e) { throw Object.assign(new Error(`gh api ${method} ${path} failed: ${String(e?.stderr ?? e?.message ?? e).split("\n")[0]}`), { status: Number(/HTTP (\d{3})/.exec(String(e?.stderr ?? ""))?.[1]) || undefined }); }
    }, now: () => Date.now(),
    git: (args, { env: extra, input } = {}) => exec("git", args, { cwd, encoding: "utf8", input, env: { ...env, ...extra }, maxBuffer: 64 << 20, stdio: ["pipe", "pipe", "pipe"] }),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    run: async (cmd) => { try { exec("sh", ["-c", cmd], { stdio: "ignore", timeout: 120_000 }); return { ok: true }; } catch { return { ok: false }; } },
    rehearse: async (cmd, { timeout } = {}) => {
      try { return { ok: true, code: 0, output: String(exec("sh", ["-c", cmd], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout, maxBuffer: 16 << 20 })) }; }
      catch (e) { return { ok: false, code: e.status ?? null, timedOut: e.code === "ETIMEDOUT", output: `${e.stdout ?? ""}${e.stderr ?? ""}` || String(e.message) }; }
    },
    runningLanes: (repo) => unfinished(repo).flatMap((b) => Object.entries(b.store.load()?.lanes ?? {})
      .filter(([n, rec]) => rec?.pid && isLaneAlive(rec.pid, b.resultFile(n)) && !existsSync(b.resultFile(n)))
      .map(([n]) => ({ batch: b.id, issue: n }))),
    // #6487: `live` = state.json saved within the stale window; a batch dir with no state is a husk that admits nothing
    batches: (repo) => unfinished(repo).map((b) => {
      let st = null; try { st = b.store.load(); } catch { /* unreadable: not live */ }
      const last = b.lastProgressMs();
      return { id: b.id, k: b.readParallel() ?? 1, paused: !!b.readPause(), cancelled: !!b.readCancel(), live: !!st && last !== null && Date.now() - last <= ACTIVE_BATCH_STALE_MS, engineVersion: st?.engineVersion ?? null };
    }),
    version: async () => (await import("../engine.mjs")).ENGINE_VERSION,
    // #6487: the blockers that sit in the batch's pending or running set
    admitted: (id, nums) => { const st = openBatch(root, id).store.load(); return nums.filter((n) => (st?.pending ?? []).includes(n) || Object.hasOwn(st?.running ?? {}, String(n))); },
    // #6487: a new batch for the blockers (hosted by the schedd daemon, so this process does not wait for the run); its id is read from the new batch dir
    startBatch: async (nums, repo) => {
      const before = new Set(listBatches(root));
      const args = [fileURLToPath(new URL("../forgedock.mjs", import.meta.url)), "orchestrate", ...nums.map(String), ...(repo ? ["--repo", repo] : [])];
      spawn(process.execPath, args, { cwd, env, detached: true, stdio: "ignore", windowsHide: true }).unref();
      for (const until = Date.now() + 30_000; Date.now() < until; await new Promise((r) => setTimeout(r, 500))) {
        const id = listBatches(root).find((x) => !before.has(x) && nums.every((n) => (openBatch(root, x).readPlan()?.argv ?? []).map(String).includes(String(n))));
        if (id) return id;
      }
      return null;
    },
    setParallel: async (id, k) => {
      const { orchestrateFromCli } = await import("../engine-cli.mjs");
      await orchestrateFromCli(["--set-parallel", id, String(k)]);
    },
  };
}

const flag = (argv, f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : null; };
export const RELEASE_USAGE = "usage: forgedock release [--repo owner/repo] [--merge] [--watch] [--resume <id>] | forgedock release --request-ci <id> [--repo owner/repo] | forgedock release p0 <#issue | --branch B> [--units a,b] [--preempt] [--yes] | forgedock release fix <release id> --pr <N> [--merge] | forgedock release adopt <PR> [--repo owner/repo] [--merge] [--no-run] | forgedock release verify <sha | release id> [--repo owner/repo] | forgedock release recover <release id> [--repo owner/repo] | forgedock release deploy --plan [<release id>] [--sha <sha>] [--json] | forgedock release deploy --resume <release id> [--sha <sha>] | forgedock release rollback <release id> --reason <text> [--to flag|unit|full] [--later id,id] [--repo owner/repo] [--json] | forgedock release plan [--lane auto|train|release|p0] [--milestone <slug>] [--issues N,N] [--repo owner/repo] [--json] | forgedock release start [--plan <id|hash>] [--approve] [--wave train|release|all] [--milestone <slug>] [--repo owner/repo] | forgedock release go <id> [--plan|--merge|--activate <key>] [--repo owner/repo] | forgedock release status [<id>] [--watch] [--interval s] [--json] | forgedock release explain <id | #issue | PR> [--json] | forgedock release check-config [--ref <git ref>] [--coverage] | forgedock release init [--conductor] | forgedock release control <hold|resume|cancel|lane|exempt|freeze|unfreeze> ... --reason <text> [--repo owner/repo] [--json] (the verbs also work as `forgedock release <verb>`) | forgedock release gates [check [--base <ref>] | demote] [--since 30d] [--json] | forgedock release gates record <release-id> --file <jsonl> | forgedock release promote --check|--gate [--sha <sha>] [--digests <file|json>] [--json] | forgedock release promote --attest [--sha <sha>] [--digests <file|json>] [--dry-run] | forgedock release promote --observed pass|fail [--sha <sha>] [--minutes N] | forgedock release promote --report [--last N] | forgedock release promote --images [--base <ref> | --changed a,b] [--previous <file|json>] [--json] | forgedock release report";

/** `forgedock release ...`; @returns the process exit code (0 done or stopped at GATE_PASS, 1 refused, 3 blocked on a manual step). */
export async function releaseFromCli(argv, deps = {}) {
  const cwd = deps.cwd ?? process.cwd(), env = deps.env ?? process.env;
  const io = deps.io ?? realReleaseIo({ env, cwd });
  if (argv[0] === "report") { // #5569: monthly model vs measured minutes of the first 3 managed waves
    let y = {}; try { y = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8")) ?? {}; } catch { /* defaults */ }
    for (const l of waveReport(historyFromRoot(releaseRoot(env)), parseBudgetConfig(y.budget)).lines) io.print(l);
    return 0;
  }
  if (argv[0] === "verify" && ID_RE.test(String(argv[1] ?? ""))) { // #5562: a release id re-runs the deploy verification; a sha keeps the snapshot-chain check
    const { verifyReleaseById } = await import("./release-verify.mjs");
    const { readPolicy } = await import("./release-config.mjs");
    const def = readBranches(cwd).default || "main", rel = openRelease(releaseRoot(env), argv[1]), state = rel.load();
    if (!state) throw new Error(`no release ${argv[1]} in ${releaseRoot(env)}`);
    const r = await verifyReleaseById({ io, state, save: () => rel.save(state), def, policy: readPolicy({ io, defaultBranch: def, cwd }).policy, lane: flag(argv, "--lane") ?? state.lane });
    return r.verified ? 0 : BLOCKED_EXIT;
  }
  if (argv[0] === "plan") { // #5559: the read-only release planner; loaded lazily like the other managed-release modules
    const { planFromCli } = await import("./release-plan.mjs");
    const { readPolicy } = await import("./release-config.mjs");
    const def = readBranches(cwd).default || "main", rp = readPolicy({ io, defaultBranch: def, cwd });
    let raw = ""; try { raw = readFileSync(join(cwd, "forge.yaml"), "utf8"); } catch { /* no forge.yaml: defaults */ }
    const rc = readReleaseConfig(raw), repo = flag(argv, "--repo") ?? JSON.parse(String(await io.gh(["repo", "view", "--json", "nameWithOwner"]))).nameWithOwner;
    const ctx = { io, repo, credential: "driver" };
    return planFromCli([...argv.slice(1).filter((a, i, all) => a !== "--repo" && all[i - 1] !== "--repo"), "--repo", repo], {
      io, policy: rp.policy, policySha: rp.sha, managed: !!rc.managed, newId: newReleaseId(io.now()), history: historyFromRoot(releaseRoot(env)), budget: { cfg: parseBudgetConfig(parseForgeYaml(raw)?.budget) },
      readLanes: rc.managed && io.api ? async () => (await readActive(ctx).catch(() => ({}))).lanes : undefined,
      ledger: async ({ id, plan }) => { await createReleaseLedger(ctx, id, { v: 1, id, repo, kind: "plan", status: "planned", plan }); },
    });
  }
  if (argv[0] === "start" || argv[0] === "go") { // #5571: the managed runner and the typed approval; loaded lazily like the other managed-release modules
    const { startFromCli, goFromCli } = await import("./release-start.mjs");
    const { readPolicy } = await import("./release-config.mjs");
    const { runReleaseTrain } = await import("./release-train.mjs");
    const { verifyReleaseById } = await import("./release-verify.mjs");
    const { syncValidated } = await import("./release-mergeback.mjs");
    const { PLAN_LABEL } = await import("./release-plan.mjs");
    const def = readBranches(cwd).default || "main", rp = readPolicy({ io, defaultBranch: def, cwd });
    let raw = ""; try { raw = readFileSync(join(cwd, "forge.yaml"), "utf8"); } catch { /* no forge.yaml: defaults */ }
    const rc = readReleaseConfig(raw), rest = argv.slice(1), repo = flag(rest, "--repo") ?? JSON.parse(String(await io.gh(["repo", "view", "--json", "nameWithOwner"]))).nameWithOwner;
    const ctx = { io, repo, credential: "driver" }, root = releaseRoot(env), managed = !!rc.managed && !!io.api;
    const ledger = { read: (id) => readLedger(ctx, id), create: (id, st) => createReleaseLedger(ctx, id, st), write: (id, st, head) => writeRelease(ctx, id, st, head), list: async () => (await (await import("./release-ledger.mjs")).listLedgers({ io, repo })).map((l) => l.id ?? l) };
    const tracker = async () => JSON.parse(String(await io.gh(["issue", "list", "--repo", repo, "--label", PLAN_LABEL, "--state", "open", "--json", "number,comments"])) || "[]");
    const post = async (body) => { const t = (await tracker())[0]; if (!t) throw new Error(`no open issue labelled ${PLAN_LABEL} to carry the decision`); await io.gh(["issue", "comment", String(t.number), "--repo", repo, "--body", body]); };
    if (argv[0] === "go") return goFromCli(rest, { io, ledger, post, managed, actor: deps.actor });
    const id = newReleaseId(io.now()), state = { id };
    const prOf = async (n) => Number(JSON.parse(String(await io.gh(["pr", "list", "--repo", repo, "--state", "open", "--search", `#${n} in:body`, "--json", "number"])) || "[]")[0]?.number) || null;
    const { takeFence } = await import("./release-rollback.mjs"), { readRollouts, detectNewOffKeys } = await import("./activation.mjs");
    const rollouts = readRollouts(cwd);
    const takeWaveFence = async (st) => { // the wave lease; intents land in the plan state; the lease comment goes on the plan tracker
      const t = (await tracker())[0];
      return takeFence({ io, repo, state: { id: st.id, steps: { "release-pr": { result: { pr: t?.number } } }, intents: (st.intents ??= []) }, save: () => {} }, io.holder ?? `host-${process.pid}`);
    };
    const runners = {
      rollouts: async (w, plan) => { // feature wave: new default-off rollout keys come from the wave PRs' diffs of the forge.yaml rollouts.files registry
        const feature = w.issues.some((n) => String(plan.issues?.[n]?.reason ?? "").startsWith("feature"));
        if (!feature || !rollouts) return { feature, added: [], offKeys: [] };
        const diffs = await Promise.all(w.issues.map(async (n) => { const pr = await prOf(n); return pr ? String(await io.gh(["pr", "diff", String(pr), "--repo", repo])) : ""; }));
        const offKeys = detectNewOffKeys(rollouts, diffs.join("\n"));
        return { feature, added: offKeys, offKeys };
      },
      train: async (w) => runReleaseTrain({ io, repo, def, state, save: () => {}, config: { deploy: rp.policy?.deploy, ...(rc.mergeBlackout ? { mergeBlackout: rc.mergeBlackout } : {}), ...(rc.mergeBlackoutError ? { mergeBlackoutError: rc.mergeBlackoutError } : {}) }, policy: rp.policy, actor: deps.actor, host: deps.host, date: new Date(io.now()).toISOString().slice(0, 10), n: 1 }, await Promise.all(w.issues.map(async (n) => ({ issue: n, pr: await prOf(n), record: {} })))),
      release: async (w, o) => { const r = await runRelease({ io, repo, opts: { merge: true, lane: "release" }, config: { ...rc, policy: rp.policy, deploy: rp.policy?.deploy, verify: rp.policy?.verify, verifyRisk: o.soak }, branches: readBranches(cwd), root, id }); return { status: r.status === "done" ? "done" : r.status, reason: r.reason }; },
      verify: async (w, r) => ({ verified: r.status === "done" || (await verifyReleaseById({ io, state, save: () => {}, def, policy: rp.policy, lane: "train" })).verified }),
      mergeback: async () => ({ validated: syncValidated(state.sync) || state.sync == null }),
    };
    return startFromCli(rest, { io, policy: rp.policy, policySha: rp.sha, managed, newId: id, history: historyFromRoot(root), budget: { cfg: parseBudgetConfig(parseForgeYaml(raw)?.budget) }, ledger, runners, takeFence: takeWaveFence,
      decisions: async () => (await tracker()).flatMap((i) => (i.comments ?? []).map((c) => ({ author: c.author?.login, body: c.body }))), post, actor: deps.actor });
  }
  if (argv[0] === "rollback") { // #5563: the rollback ladder; loaded lazily like the other managed-release modules
    const { rollbackFromCli } = await import("./release-rollback.mjs");
    const { readPolicy } = await import("./release-config.mjs");
    if (!ID_RE.test(String(argv[1] ?? ""))) throw new Error(`rollback needs a release id; ${RELEASE_USAGE}`);
    const def = readBranches(cwd).default || "main";
    return rollbackFromCli(argv.slice(1), { io, rel: openRelease(releaseRoot(env), argv[1]), policy: readPolicy({ io, defaultBranch: def, cwd }).policy, def, actor: deps.actor, host: deps.host });
  }
  if (argv[0] === "p0") { // #5565: the managed P0 lane; loaded lazily like the other managed-release modules
    const { p0FromCli } = await import("./release-p0.mjs");
    const { readPolicy } = await import("./release-config.mjs");
    const def = readBranches(cwd).default || "main", policy = readPolicy({ io, defaultBranch: def, cwd }).policy;
    let raw = ""; try { raw = readFileSync(join(cwd, "forge.yaml"), "utf8"); } catch { /* no forge.yaml: defaults */ }
    const rc = readReleaseConfig(raw), id = newReleaseId(io.now());
    const config = { ...rc, deploy: policy?.deploy, verify: policy?.verify, verifySoak: policy?.lanes?.p0?.soak_min };
    const ask = deps.ask ?? ((q) => new Promise((res) => { const rl = createInterface({ input: process.stdin, output: process.stdout }); rl.question(q, (a) => { rl.close(); res(a); }); }));
    return p0FromCli(argv.slice(1), { io, rel: openRelease(releaseRoot(env), id), id, config, policy, def, actor: deps.actor, host: deps.host, ask });
  }
  if (argv[0] === "recover") { // #5564: the conductor's host-less recovery; loaded lazily like the other managed-release modules
    const { recoverFromCli } = await import("./release-conductor.mjs");
    const { readPolicy } = await import("./release-config.mjs");
    if (!ID_RE.test(String(argv[1] ?? ""))) throw new Error(`recover needs a release id; ${RELEASE_USAGE}`);
    const def = readBranches(cwd).default || "main";
    return recoverFromCli(argv.slice(1), { io, policy: readPolicy({ io, defaultBranch: def, cwd }).policy ?? {}, def, actor: deps.actor ?? env.GITHUB_ACTOR, host: deps.host });
  }
  if (argv[0] === "deploy") { // #5712: the deploy stage engine; --plan is read-only, --resume falls through to the release job below
    const { deployFromCli, readEngine } = await import("./deploy-stages.mjs");
    const { readPolicy } = await import("./release-config.mjs");
    const def = readBranches(cwd).default || "main", root = releaseRoot(env), rest = argv.slice(1);
    let raw = ""; try { raw = readFileSync(join(cwd, "forge.yaml"), "utf8"); } catch { /* no forge.yaml: the engine is off */ }
    const pol = readPolicy({ io, defaultBranch: def, cwd }).policy, managed = !!readReleaseConfig(raw).managed && !!io.api;
    const repo = flag(rest, "--repo") ?? JSON.parse(String(await io.gh(["repo", "view", "--json", "nameWithOwner"]))).nameWithOwner;
    const lctx = managed ? { io, repo, credential: "driver" } : null;
    const load = async (id) => (ID_RE.test(String(id)) ? openRelease(root, id).load() ?? (lctx ? (await readLedger(lctx, id))?.state ?? null : null) : null);
    const r = await deployFromCli(rest, { io, load, engine: readEngine({ raw, io, def }), config: { deploy: pol?.deploy, policy: pol }, def, repo, lctx });
    if (typeof r === "number") return r;
    argv = ["--resume", r.resume, "--repo", repo, ...(flag(rest, "--lane") ? ["--lane", flag(rest, "--lane")] : [])];
    deps = { ...deps, deploySha: r.sha };
  }
  if (argv[0] === "gates") { // #5583: catalogue, telemetry report, admission check; release-gates is loaded lazily
    const g = await import("./release-gates.mjs");
    const { readPolicy } = await import("./release-config.mjs");
    const defaultBranch = readBranches(cwd).default || "main", root = releaseRoot(env);
    if (argv[1] === "record") { // merge a deploy-telemetry JSON-lines file into the release state; no catalogue, no write
      const id = argv[2], file = flag(argv, "--file");
      if (!id || !file || !existsSync(join(cwd, g.GATES_PATH))) { io.print(`release gates record: needs <release-id>, --file and ${g.GATES_PATH}`); return 1; }
      const rel = openRelease(root, id), st = rel.load();
      if (!st) { io.print(`release gates record: no release ${id}`); return 1; }
      const recs = g.parseTelemetry(readFileSync(file, "utf8"));
      rel.save({ ...st, gates: [...(st.gates ?? []), ...recs] });
      io.print(`release gates record: ${recs.length} record(s) into ${id}`);
      return 0;
    }
    const policy = readPolicy({ io, defaultBranch, cwd }).policy;
    const repo = flag(argv, "--repo") ?? (argv[1] === "demote" ? JSON.parse(String(await io.gh(["repo", "view", "--json", "nameWithOwner"]))).nameWithOwner : undefined);
    return g.gatesFromCli(argv.slice(1), { io, cwd, defaultBranch, policy, repo, history: gateHistoryFromRoot(root) });
  }
  if (argv[0] === "verify") return verifyFromCli(argv.slice(1), { io, cwd });
  if (argv[0] === "fix") { // #6830: pick a merged blocker-fix PR onto the pinned release branch, then resume the job
    const id = argv[1], pr = Number(flag(argv, "--pr"));
    if (!ID_RE.test(String(id ?? "")) || !Number.isSafeInteger(pr) || pr < 1) throw new Error(`release fix needs a release id and --pr <N>; ${RELEASE_USAGE}`);
    const root = releaseRoot(env), rel = openRelease(root, id), st = rel.load();
    const holder = jobHolder(root, id); // #6860: a running job owns state.json and the release branch
    if (holder) { io.print(`release fix: refused: another job (pid ${holder.pid}) holds release ${id}; wait for it to stop, then retry`); return 1; }
    let rawFix = ""; try { rawFix = readFileSync(join(cwd, "forge.yaml"), "utf8"); } catch { /* defaults */ }
    if (readReleaseConfig(rawFix).managed && io.api) { io.print(`release fix: release ${id} is managed (its state lives in the ledger); the blocker fix is picked automatically when you resume it: forgedock release --resume ${id}`); return 1; }
    const repo = flag(argv, "--repo") ?? st?.repo ?? JSON.parse(String(await io.gh(["repo", "view", "--json", "nameWithOwner"]))).nameWithOwner;
    const b = readBranches(cwd);
    const { releaseFix } = await import("./release-pick.mjs");
    const r = await releaseFix({ id, pr, state: st, save: () => rel.save(st), io, repo, staging: b.staging || DEFAULT_STAGING_BRANCH, def: b.default || "main" });
    if (!r.resume) return r.exit;
    argv = [...r.resume, ...(argv.includes("--merge") ? ["--merge"] : [])];
  }
  if (argv[0] === "adopt") { // #6899: take over an open release PR the tool did not cut, then drive it like a resume
    const pos = argv.slice(1).find((a, i, xs) => !a.startsWith("--") && !["--repo", "--lane", "--interval"].includes(xs[i - 1]));
    const pr = Number(String(pos ?? "").replace(/^#/, ""));
    if (!Number.isSafeInteger(pr) || pr < 1) throw new Error(`release adopt needs a release PR number; ${RELEASE_USAGE}`);
    let rawA = ""; try { rawA = readFileSync(join(cwd, "forge.yaml"), "utf8"); } catch { /* defaults */ }
    const repo = flag(argv, "--repo") ?? JSON.parse(String(await io.gh(["repo", "view", "--json", "nameWithOwner"]))).nameWithOwner;
    const b = readBranches(cwd);
    const a = await adoptRelease({ io, repo, pr, root: releaseRoot(env), config: readReleaseConfig(rawA), staging: b.staging || DEFAULT_STAGING_BRANCH, def: b.default || "main" });
    if (a.refused) { io.print(`release adopt: refused: ${a.refused}`); return 1; }
    io.print(`release adopt: #${pr} ${a.existing ? "is already" : "is now"} release ${a.id} (${a.picks} recorded cherry-pick(s) on snapshot ${String(a.snapshot).slice(0, 12)}); continuing from ci-green`);
    if (argv.includes("--no-run")) return 0;
    argv = ["--resume", a.id, ...(flag(argv, "--repo") ? ["--repo", flag(argv, "--repo")] : []), ...(argv.includes("--merge") ? ["--merge"] : []), ...(argv.includes("--watch") ? ["--watch"] : []), ...["--lane", "--interval"].flatMap((f) => (flag(argv, f) ? [f, flag(argv, f)] : []))];
  }
  if (argv[0] === "status" || argv[0] === "explain") return statusCli(argv, { io, cwd, env, deps });
  if (argv[0] === "check-config" || argv[0] === "init") { // #5551: policy file, loaded lazily (release-config imports this module)
    const { checkConfigFromCli, initFromCli } = await import("./release-config.mjs");
    return (argv[0] === "init" ? initFromCli : checkConfigFromCli)(argv.slice(1), { io, cwd });
  }
  if (argv[0] === "promote") { // #5711: build once, promote; `promote <gate> --fixture` stays the control verb below
    const P = await import("./release-promote.mjs");
    if (P.PROMOTE_FLAGS.some((f) => argv.includes(f))) {
      const { readPolicy } = await import("./release-config.mjs");
      const defaultBranch = readBranches(cwd).default || "main";
      let raw = ""; try { raw = readFileSync(join(cwd, "forge.yaml"), "utf8"); } catch { /* no forge.yaml: off */ }
      const policy = P.parsePromoteConfig(raw).enabled ? readPolicy({ io, defaultBranch, cwd }).policy : null; // off: nothing else is read
      return P.promoteFromCli(argv.slice(1), { io, raw, policy, defaultBranch, env, readFile: (f) => readFileSync(f, "utf8"), appendFile: appendFileSync });
    }
  }
  const cv = argv[0] === "control" ? argv[1] : argv[0]; // #5556: one implementation, the bare verbs are aliases
  if (CONTROL_VERBS.includes(cv)) {
    const { controlFromCli } = await import("./release-control.mjs");
    const { readPolicy } = await import("./release-config.mjs");
    const policy = readPolicy({ io, defaultBranch: readBranches(cwd).default || "main", cwd }).policy;
    const cargs = argv.slice(argv[0] === "control" ? 2 : 1);
    const rel = cv === "regate" && cargs[0] && ID_RE.test(cargs[0]) ? openRelease(releaseRoot(env), cargs[0]) : undefined; // #5584: regate reads the release's recorded deploy target
    return controlFromCli(cv, cargs, { io, policy, actor: deps.actor, host: deps.host, rel });
  }
  if (argv[0] === "control") throw new Error(`unknown control verb ${argv[1] ?? ""}; ${RELEASE_USAGE}`);
  const unknown = argv.filter((a, i) => a.startsWith("--") && !["--repo", "--merge", "--watch", "--resume", "--lane", "--interval", "--request-ci"].includes(a) && !(argv[i - 1] === "--resume" || argv[i - 1] === "--request-ci" || argv[i - 1] === "--repo" || argv[i - 1] === "--lane" || argv[i - 1] === "--interval"));
  if (unknown.length) throw new Error(`unknown option ${unknown[0]}; ${RELEASE_USAGE}`);
  if (argv.includes("--watch") && !argv.includes("--merge")) { // the bare flag delegates to the status loop (#5554); `--merge` is a start (#5848)
    const pick = (f) => (flag(argv, f) ? [f, flag(argv, f)] : []);
    return statusCli(["status", ...(flag(argv, "--resume") ? [flag(argv, "--resume")] : []), "--watch", ...pick("--repo"), ...pick("--interval")], { io, cwd, env, deps });
  }
  const root = releaseRoot(env);
  const requestCiId = flag(argv, "--request-ci");
  const resume = flag(argv, "--resume") ?? requestCiId;
  let id = resume ?? newReleaseId(io.now());
  let repo = flag(argv, "--repo");
  let raw = ""; try { raw = readFileSync(join(cwd, "forge.yaml"), "utf8"); } catch { /* no forge.yaml: defaults */ }
  const config = readReleaseConfig(raw);
  if (config.managed) config.ciPolicy = readCiPolicy(cwd);
  if (/^deploy:/m.test(raw)) { // #5712: the deploy stage engine, off unless forge.yaml deploy.engine.enabled
    const { readEngine } = await import("./deploy-stages.mjs");
    const engine = readEngine({ raw, io, def: readBranches(cwd).default || "main" });
    if (engine) { config.deployEngine = engine; if (deps.deploySha) config.deploySha = deps.deploySha; }
  }
  if (config.managed) { // #5560: deploy stages come from the default-branch policy only (I13)
    const { readPolicy } = await import("./release-config.mjs");
    const pol = readPolicy({ io, defaultBranch: readBranches(cwd).default || "main", cwd }).policy;
    if (pol?.deploy) config.deploy = pol.deploy;
    const { conductorGuard } = await import("./release-conductor.mjs"); // #5564: a configured conductor must exist on the default branch
    const noConductor = conductorGuard({ io, policy: pol, def: readBranches(cwd).default || "main" });
    if (noConductor) { io.print(`release: refused: ${noConductor}`); return 1; }
    if (!pol && !resume) { io.print("release: refused: no valid .forge/release.yaml on the default branch (run release check-config)"); return 1; } // #5848: same reason as `release plan`
    config.policy = pol; config.fix = parseFixConfig(pol?.ci?.fix); config.onRequest = parseOnRequest(pol?.ci?.on_request); // #5567: ci.fix.max_rounds / co_start / full_run_workflow
    config.deployPipeline = pol?.lanes?.[flag(argv, "--lane")]?.pipeline ?? "full"; // service/hotfix lanes dispatch with unit inputs
    if (pol?.verify) { // #5562: verification layers; risk class picks the soak minutes
      config.verify = pol.verify;
      config.verifyRisk = riskClass(flag(argv, "--lane"), config.deployPipeline);
      config.verifySoak = pol.lanes?.[flag(argv, "--lane")]?.soak_min;
    }
  }
  if (!config.managed) { // #6831: the release-candidate deploy hook comes from the default-branch policy only; any read failure means no hook (verification then targets the release head checkout)
    try {
      const { readPolicy } = await import("./release-config.mjs");
      const hook = readPolicy({ io, defaultBranch: readBranches(cwd).default || "main", cwd }).policy?.verify?.deploy;
      if (typeof hook === "string" && hook.trim()) config.verifyDeploy = hook.trim();
    } catch { /* no policy file: no hook */ }
  }
  if (resume) {
    const st = openRelease(root, resume).load();
    if (!st && !config.managed) throw new Error(`no release ${resume} in ${root}`); // managed: the ledger may hold it (another host)
    repo ??= st?.repo;
  }
  repo ??= JSON.parse(String(await io.gh(["repo", "view", "--json", "nameWithOwner"]))).nameWithOwner;
  const budget = async (since) => { // #5278: the Actions-minutes line (and any auto switch to local-first); never fails the job
    try { io.print(await budgetReportLine({ cwd, repo, gh: (a) => io.gh(a), now: io.now(), release: since ? await releaseRuns({ gh: (a) => io.gh(a), repo, sinceMs: since }) : null })); } catch { /* best effort */ }
  };
  await budget(null);
  if (requestCiId) { // #6519: label + resignal now, then resume the run from the recorded step
    const rel = openRelease(root, id), st = rel.load(), pr = st?.steps?.["release-pr"]?.result?.pr;
    if (!config.onRequest) { io.print("release: refused: ci.on_request is not enabled in .forge/release.yaml"); return 1; }
    if (!st || !pr) { io.print(`release: refused: release ${id} has no release PR to request CI on`); return 1; }
    st.ciRequested = true;
    await requestCi({ io, repo, config, state: st, save: () => rel.save(st) }, pr);
    rel.save(st);
  }
  const r = await runRelease({ io, repo, opts: { merge: argv.includes("--merge"), lane: flag(argv, "--lane"), ciRequested: !!requestCiId }, config, branches: readBranches(cwd), root, id, mounts: deps.mounts, steps: deps.steps });
  const line = r.status === "done" ? `release ${id}: done` : `release ${id}: ${r.status} at ${r.step}: ${r.reason} (resume: forgedock release ${r.status === "awaiting-ci-request" ? "--request-ci" : "--resume"} ${id})`;
  io.print(line);
  try { await budget(Date.parse(openRelease(root, id).load()?.startedAt) || null); } catch { /* best effort */ }
  const code = r.status === "refused" ? 1 : r.status === "blocked" || r.status === "awaiting-ci-request" ? BLOCKED_EXIT : 0;
  if (argv.includes("--watch") && code === 0 && r.status !== "done") return statusCli(["status", id, "--watch", "--repo", repo, ...(flag(argv, "--interval") ? ["--interval", flag(argv, "--interval")] : [])], { io, cwd, env, deps }); // #5848: watch the record this start created
  return code;
}

/** `forgedock release verify <sha> [--repo R]`: exit 0 when the release head is the snapshot plus its recorded cherry-picks of staging commits, else 1. */
async function verifyFromCli(argv, { io, cwd }) {
  const sha = argv.find((a, i) => !a.startsWith("--") && argv[i - 1] !== "--repo");
  if (!sha || !/^[0-9a-f]{7,40}$/i.test(sha)) throw new Error(`release verify needs a commit sha; ${RELEASE_USAGE}`);
  const repo = flag(argv, "--repo") ?? JSON.parse(String(await io.gh(["repo", "view", "--json", "nameWithOwner"]))).nameWithOwner;
  const full = io.git(["rev-parse", sha]).trim();
  const r = await verifyRelease({ io, git: io.git, repo, staging: readBranches(cwd).staging || DEFAULT_STAGING_BRANCH, sha: full });
  io.print(r.ok ? `release verify ${full}: ok (snapshot + ${r.picks} cherry-pick(s), PR #${r.pr})` : `release verify ${full}: FAILED: ${r.why}`);
  return r.ok ? 0 : 1;
}

/** `release status|explain` (#5554): read-only; the local cache and the gate read are handed to release-status.mjs. */
function statusCli(argv, { io, cwd, env, deps }) {
  let raw = ""; try { raw = readFileSync(join(cwd, "forge.yaml"), "utf8"); } catch { /* defaults */ }
  const root = releaseRoot(env);
  const local = { load: (id) => (ID_RE.test(String(id)) ? openRelease(root, id).load() : null), ids: () => { try { return readdirSync(root).filter((d) => ID_RE.test(d)); } catch { return []; } } };
  const { policy, watch } = policyFromYaml(raw);
  return statusFromCli(argv, { io, config: readReleaseConfig(raw), local, gateState, watch: deps.watch ?? watch, policy: deps.policy ?? policy, maxPolls: deps.maxPolls });
}
