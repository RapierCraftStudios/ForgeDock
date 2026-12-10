// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * forgedock stats (forge#3835): a deterministic version-over-version report, no model in the loop.
 * GitHub is the primary source (trusted FORGE:TELEMETRY comments + labels); ~/.forge/stats-cache is an optional,
 * deletable cache; ~/.forge/runs is an optional extra source for runs that predate telemetry.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { aggregate, computeAlerts, DEFAULT_ALERTS, DEFAULT_MIN_N } from "./aggregate.mjs";
import { defaultGh, fetchGithubRecords, isValidRepo, toModel } from "./github-source.mjs";
import { readLanes, readLocalLaneRuns, readLocalRuns, runsDir } from "./local-source.mjs";
import { parseForgeYaml } from "../forge-utils.mjs";
import { renderCompact, renderJson, renderMarkdown } from "./render.mjs";
import { buildCard, renderCardMarkdown, renderCardPng, renderCardSvg } from "./card.mjs";
import { readAbState } from "../lean/abscale.mjs";
import { edgeQuery, parseEdge, verdictMix, contextPackAb, renderContextAb, builderTierReport, renderTiers, exploreAb, renderExploreAb, laneProfileReport, renderLaneProfiles } from "./query.mjs";
import { batchEfficiency, windowEfficiency, compareEfficiency, formatEfficiencyLines, formatCompareLines, parseWindows } from "./efficiency.mjs";
import { releaseMetrics, renderReleaseMetrics, metricsComment, postMetrics, runReleaseLedger, parseLedgerConfig, ledgerSince } from "./release.mjs";
import { experimentReport, renderExperiment, exitMetricFails } from "./experiment.mjs";
import { readExperiment } from "../experiment.mjs";
import { BUILDER_TIER_EXPERIMENT, builderTierPolicyReport, renderBuilderTier } from "./builder-tier.mjs"; // #6423
import { readOutcomes } from "../lean/contextual.mjs";
import { compoundingReport, gatherCompounding, renderCompounding, DEFAULT_BUCKETS, DEFAULT_WINDOW_MS } from "./compounding.mjs";
import { poolUtilisation, formatPoolLines } from "./pool.mjs";
import { chainsReport, formatChainLines } from "./chains.mjs";
import { attemptsReport, formatAttemptLines } from "./attempts.mjs";
import { ciAwarenessReport, readCiLogs, renderCiAwareness } from "./ci-awareness.mjs";
import { gatherIssues, selfFiledReport, renderSelfFiled } from "./selffiled.mjs";
import { firstReviewReport, renderFirstReview } from "./first-review.mjs";
import { firstMergeReport, gatherFirstRunIssues, medianMinutes, renderFirstMerge } from "./firstmerge.mjs";
import { gatherOriginIssues, originReport, originShare, renderOrigin } from "./origin.mjs";
import { buildDepth, renderDepth } from "./depth.mjs";
import { gatherScoreboard, renderScoreboard } from "./scoreboard.mjs";
import { batchRoot } from "../lean/batch.mjs";
import { conformanceOutcomes, gatherConformanceOutcomes, joinedNumbers, renderConformanceOutcomes, replayPrs, renderReplay, DEFAULT_OUTCOME_MIN_N, DEFAULT_WINDOW_DAYS, DEFAULT_LOOKBACK_DAYS } from "./conformance-outcomes.mjs";
import { conformanceVerdicts, readBatchRows } from "./query.mjs";
import { gitProbes } from "./compounding.mjs";
import { DATASET_HELP, readDatasetRows, writeDataset } from "./dataset.mjs";
import { flowAbReport, renderFlowAb, escapesFromCache } from "./flow-ab.mjs"; // #6724
import { FLOW_AB_ID } from "../flow/ab.mjs";
import { flowTypesReport, readFlowLogs, readAgreementLabels, renderFlowTypes } from "./flow-types.mjs"; // #6722
import { EXPORT_HELP, buildExport, writeExport } from "./export.mjs"; // #6416

const here = dirname(fileURLToPath(import.meta.url));

export const HELP = `Usage: forgedock stats escapes [--days 14] [--repo <owner/repo>] [--json]   (lane PRs later fixed/reverted/reopened, plus a blame signal per 10k lines)
       forgedock stats scorecard --weekly [--repo <owner/repo>] [--json]   (by week and engine version)
       forgedock stats [--since <version|date>] [--repo <owner/repo>] [--json] [--refresh]
                      [--compact] [--no-local] [--no-cache] [--min-n N] [--release-times FILE]
       forgedock stats --experiment <id> [--by class] [--days N] [--require-met] [--min-n N] [--repo <owner/repo>] [--json]
       forgedock stats --by version [--post-metrics <pr>] [--min-n N] [--repo <owner/repo>] [--json]
       forgedock stats --pool [--window 7d,30d] [--repo <owner/repo>] [--json]
       forgedock stats --chains [--window 7d,30d] [--repo <owner/repo>] [--json]
       forgedock stats --flow-types [--agreement <labels.json>] [--repo <owner/repo>] [--json]   (issue-type mix and per-type outcomes, local run logs)
       forgedock stats --attempts [--window 7d,30d] [--repo <owner/repo>] [--json]
       forgedock stats --ci-awareness [--repo <owner/repo>] [--since <date>] [--json]
       forgedock stats --first-review [--repo <owner/repo>] [--since <date>] [--min-n 20] [--json]
       forgedock stats --first-merge [--repo <owner/repo>[,<owner/repo>...]] [--json]
       forgedock stats --self-filed [--repo <owner/repo>] [--since <date>] [--json]
       forgedock stats --origin [--repo <owner/repo>] [--since <date>] [--json]
       forgedock stats --compounding [--window 30d] [--bucket 100,500] [--since <date>] [--min-n N] [--repo <owner/repo>] [--json]
       forgedock stats --conformance-outcomes [--repo <owner/repo>] [--since <date>] [--window-days 7] [--min-n 20] [--json]
       forgedock stats --efficiency [--batch <id>] [--window 7d,30d] [--compare <date|version>] [--offline] [--repo <owner/repo>] [--json]
       forgedock stats --card [--week|--month] [--include-repo-names] [--public-repo] [--out <dir>] [--repo <owner/repo>]
       forgedock stats --depth [--since <version|date>] [--min-n N] [--offline] [--repo <owner/repo>] [--json]
       forgedock stats export --out <dir> [--repo <owner/repo>] [--since <date>] [--anonymize] [--no-local]   (versioned prs/issues/runs/releases JSONL)
       forgedock stats --export-dataset <path> [--repo <owner/repo>] [--since <date>]   (leak-safe run dataset, JSONL)
       forgedock stats --release-ledger [--repo <owner/repo>] [--since <date|21d>] [--baseline save|compare] [--baseline-file <path>]
                      [--deploy-workflow <name|file>] [--release-head <branch|any>] [--no-cache] [--json]

Version-over-version report: Cost, Time, Flow, Review funnel, Gates and Issue flow per (version, repo), with a
delta against the previous version and a low-n flag for samples under 10. Missing data prints n/a.

  --since <v|date>      only versions >= <v> (e.g. 1.16.0) or activity on/after <date> (YYYY-MM-DD);
                        also bounds the GitHub crawl to that window
  --repo <owner/repo>   target repo (default: forge.yaml project, else the git origin remote)
  --card                shareable aggregate-only card (Markdown on stdout, or stats-card.svg + .png + .md in --out);
                        --week/--month bound it to the last 7/30 days; --include-repo-names adds the repo name;
                        --public-repo (repo is public) also adds a run-history link
  --json                machine-readable output
  --refresh             ignore the local cache and re-read everything from GitHub
  (progress is printed to stderr while crawling)
  --compact             one-row-per-version table (embedded in the staging review summary)
  --no-local            ignore ~/.forge/runs (FORGE_RUNS_DIR)
  --no-cache            do not read or write ~/.forge/stats-cache
  --min-n N             low-n threshold (default ${DEFAULT_MIN_N})
  --release-times FILE  "<version> <epoch-seconds>" lines used to estimate versions of unversioned records
                        (default: git tags v* of the ForgeDock checkout)

Per-release regression rule (forge#4628):
  --require-met         with --experiment: exit 1 unless every target is met (#4634; for a named post-deploy check), the exit_metric is met if declared, and the experiment is not past its until: with an unmet exit_metric (#6770)
  --by class            with --experiment: per issue class (type: label) and arm: merge rate, median cost, wall p50, zero-rework rate, escape rate and the thin-lane rates; n/a below min n (#6770)
  --days N              with --experiment: the escape window of escape_rate (default 14; stats escapes linker, merges younger than N days not counted)
  --experiment <id>     arms of the forge.yaml experiment: section (arms, ratio, metrics, targets, min_n) against its targets; n/a below min n
                        flow-ab (built in, #6724): flow vs fixed arm per flow type on firstPassOf, rounds, cost per merge, wall time and escapes (local run logs)
  --emit-event          with --experiment: emit one experiment.verdict event (met or missed; docs/EVENTS.md)
  --by version          median cost per run, wall p50, first-pass rate and needs-human rate of each release against the
                        previous one; a metric under --min-n runs is null and its verdict null, never a pass
  --post-metrics <pr>   post (or update) the <!-- FORGE:METRICS v1 --> snapshot comment on that release PR

ALERTS (forge#4354; local run logs only, skipped with --no-local): fail-soft rates over the last 50 lanes of the repo
(DEPS_PREPARED failed per ecosystem, deferred-to-ci, repeated TOOLCHAIN_WARNING, outcome codes whose share doubled) plus
origin_share (GitHub issues: pipeline-filed share of the last 7 days above stats.alerts.origin_share, default 0.40, n >= 30);
thresholds under forge.yaml stats.alerts.*. Nothing is printed when none fired or under 10 lanes.

Audit queries (forge#4165; JSON, from structure_delta / run_terminal telemetry, no comment bodies read):
  --edge FROM:TO        merged PRs that added the dependency or import edge FROM -> TO (e.g. @s/web:@s/db)
  --milestone M         feature scoreboard of milestone M (number or title: journey status at ship, first merge to first green journey, defects
                        after the last child by class, rework share, interventions; forge#5341) plus the conformance verdict mix and
                        per-day structure series (--json: query.scoreboard, query.mix)

Context-pack A/B (forge#4275; local run logs only, no GitHub crawl):
  --context-ab          first-pass yield, builder turns, cache tokens and cost per lane type (rerun, child,
                        first) and context_pack mode (on, off, shadow); --json for JSON

Explorer A/B (forge#4418; local run logs only, every run of each log, no GitHub crawl):
  --explore-ab          builder turns, builder cache-read, merge and conformance rates per size (S, M, L) and
                        lean.explore mode (on, off), plus the same issues run in both modes; --json for JSON

Pool (forge#4549; local batch reports, no gh):
  --ci-awareness        median/p90 CI awareness latency, CI rounds per PR and wall per round, per engine version, from local run logs (#5692);
                        --since <date> keeps only the lanes started on/after that date
  --pool                remote lane minutes, lanes and share per pool agent over --window (default 7d,30d)
  --attempts            lanes per merged issue (failed lanes in the attempts ledger + the merging one) and engine comments per issue, from local batch files (#5986)
  --chains              stacked-lane chains from local batch reports: wall time p50 by depth, per-link overlap, cascade rework rate (#5834)

Efficiency (forge#4402; local batch dirs and run logs, gh only for merged issues' bodies, labels and probes):
  --efficiency          $/merge, turns/merge, context/turn per size and model, retries/merge by cause, no-action
                        lanes, issue quality vs cost and the acceptance pass rate 7 days after promotion,
                        non-model (wait) time by phase and cause
  --batch <id>          also report one batch (~/.forge/batches/<id>, FORGEDOCK_BATCH_DIR)
  --window <list>       trailing windows over the repo's batches (default 7d,30d)
  --compare <date|v>    before/after A/B around a deploy (date or release tag): equal-span cohorts of batches either side,
                        turns/merge, implement wall p50, calls/turn p50, re-reads/merge, merge and conformance rates,
                        their delta and full-lane cohorts matched per size (forge#4491)
  --offline             skip the GitHub crawl for merged issues (issue quality and acceptance print n/a)

Issue origin (#5294; GitHub issues and telemetry):
  --origin              requested vs pipeline-generated issues (production, review-finding, follow-up; unknown stays unknown),
                        how the pipeline-originated ones closed and their share of cost; --since <date> (default: last 30 days)

Self-filed issues (#5207; GitHub issues only):
  --first-review        clean-first-review rate by repo, change type and risk surface, with first-round finding kinds (#5345)
  --first-merge         setup start to first merged PR on a first-run repo, against the 15 min target (#5290)
  --self-filed          share of new issues the pipeline filed itself, by kind (follow-up, review-finding, staging-review,
                        rollup), against the 15% target; --since <date> bounds the window (default: the last 30 days)

Lane depth (forge#5209; local run logs, gh only for post-merge defect signals, no model):
  --depth               light-eligible versus ineligible lanes (LIGHT_ELIGIBILITY verdict) with merge, first-pass and
                        needs-human rates, median cost, wall time, review findings, conformance failures and post-merge
                        defects (reopen, revert, a fix PR touching the same files within 7 days), grouped by verdict and
                        by every reason/signal code, plus the #5052 light-lane promotion verdict: light-shaped lanes cost
                        <= 1.2x and wall <= 1.3x model time, defect rate <= eligible full lanes of the same size;
                        "insufficient data" under --min-n per cell. With lean.light.source: investigation (#5426) it also
                        reports the fast-forward eligibility rate and the outcomes (merge, defects, reverts) of
                        fast-forwarded, upgraded and full lanes. --offline skips the defect crawl (n/a);
                        --since defaults to the last 30 days; defect results of closed windows are cached
                        (--no-cache / --refresh), progress goes to stderr; the output ends with a recommendation
                        (promote, do not promote, insufficient data) with eligible share and would-be saving

Compounding (forge#4696; GitHub + git of the current clone, no model):
  --compounding         reintroduction rate (guarded fix reopened, or its lines blamed by a later guarded fix within 90 days),
                        reopen-after-close rate, guard activity (guard_run, guard_broken, supersedes_accepted) and decision
                        churn (decision_superseded, decision_violation), as a rolling window, per release and per lane-age
                        bucket; n/a where no data is recorded. Pair with --efficiency --compare for $/merge and turns/merge
  --bucket <list>       lane-age bucket upper bounds (default 100,500: lanes 1-100, 101-500, 501+)

Conformance outcomes (forge#5210; read only: one GraphQL search per 100 merged PRs, FORGE:TELEMETRY, local run and batch logs, git):
  --conformance-outcomes  each merged lane PR's last conformance verdict (mode, failure kinds) joined to post-merge defect
                        signals inside the window (reverted, closing issue reopened, cited by a later fix, a later fix
                        touching the same hunks via local git blame); defect rate, n and a Wilson 95% interval of
                        nonconforming-merged vs conforming-merged per repo, mode and failure kind; n/a under --min-n
                        (default ${DEFAULT_OUTCOME_MIN_N} per cell); a lane's test-adequacy class (adequate|weak|missing) is also split by
                        reopened within 14 days (#5449); the last line is the conclusion or "insufficient data"
  --replay <pr,...>     with --conformance-outcomes: per named PR, its mode, shadow verdict and risk surfaces, and whether the
                        --enforce-domains <list> / --risk-paths <globs> config would have enforced (nonconforming), only flagged
                        (verdict would pass) or not touched it; the cells also gain per-surface rows (domain:*, risk:*)
  --window-days N       post-merge defect window in days (default ${DEFAULT_WINDOW_DAYS}); --since defaults to 30 days ago

Builder model tiers (forge#4394; local run logs only, no GitHub crawl):
  --tiers               merge, conformance and post-merge-rework rates, first-pass yield and cost per builder tier
                        (mid, mid->top escalated, top) and routing class; --json for JSON

Lane profile baseline (forge#4436; local run logs only, every run of each issue, no GitHub crawl):
  --lane-profile        first-turn baseline_tokens per lane profile (full, memory-off, lane) and phase, and the
                        conformance rate per profile; --json for JSON
  --issues <list>       pin the report to these issues (comma list), for a before/after on the same issue set

${DATASET_HELP}
`;

/** #4634: 0, or 1 when --require-met and the experiment's targets are not all met (a named post-deploy check gates on it). */
export function experimentExit(opts, report) { return opts.requireMet && (report.targets_met !== true || exitMetricFails(report)) ? 1 : 0; } // #6770: and its exit_metric, once declared or expired

export function parseArgs(argv) {
  const o = { exportDataset: null, card: false, week: false, month: false, includeRepoNames: false, publicRepo: false, out: null, depth: false, conformanceOutcomes: false, windowDays: null, since: null, repo: null, edge: null, milestone: null, contextAb: false, exploreAb: false, tiers: false, compounding: false, selfFiled: false, origin: false, firstMerge: false, bucket: null, laneProfile: false, issues: null, efficiency: false, pool: false, chains: false, attempts: false, ciAwareness: false, batch: null, windows: null, compare: null, by: null, days: null, experiment: null, emitEvent: false, requireMet: false, postMetrics: null, offline: false, json: false, refresh: false, compact: false, local: true, cache: true, minN: DEFAULT_MIN_N, releaseTimes: null, help: false };
  const val = (i, name) => {
    const v = argv[i + 1];
    if (v == null || v.startsWith("--")) throw new Error(`${name} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.startsWith("--") && a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : null;
    const name = eq ? eq[0] : a;
    const take = () => { if (eq) return eq[1]; const v = val(i, name); i++; return v; };
    if (name === "--since") o.since = take();
    else if (name === "--repo") o.repo = take();
    else if (name === "--release-times") o.releaseTimes = take();
    else if (name === "--edge") { const v = take(); if (!parseEdge(v)) throw new Error("--edge must be FROM:TO"); o.edge = v; }
    else if (name === "--milestone") o.milestone = take();
    else if (name === "--context-ab") o.contextAb = true;
    else if (name === "--explore-ab") o.exploreAb = true;
    else if (name === "--tiers") o.tiers = true;
    else if (name === "--compounding") o.compounding = true;
    else if (name === "--self-filed") o.selfFiled = true;
    else if (name === "--first-merge") o.firstMerge = true;
    else if (name === "--first-review") o.firstReview = true;
    else if (name === "--origin") o.origin = true;
    else if (name === "--bucket") { const v = take(); if (!/^[1-9]\d*(,[1-9]\d*)*$/.test(v)) throw new Error("--bucket must be a comma list of lane counts"); const b = v.split(",").map(Number); if (b.some((x, i) => i && x <= b[i - 1])) throw new Error("--bucket must be increasing"); o.bucket = b; }
    else if (name === "--lane-profile") o.laneProfile = true;
    else if (name === "--issues") { const v = take(); if (!/^[1-9]\d*(,[1-9]\d*)*$/.test(v)) throw new Error("--issues must be a comma list of issue numbers"); o.issues = v.split(",").map(Number); }
    else if (name === "--conformance-outcomes") o.conformanceOutcomes = true;
    else if (name === "--window-days") { const v = take(); if (!/^[1-9]\d*$/.test(v)) throw new Error("--window-days must be a positive integer"); o.windowDays = Number(v); }
    else if (name === "--replay") { const v = take(); if (!/^[1-9]\d*(,[1-9]\d*)*$/.test(v)) throw new Error("--replay must be a comma list of PR numbers"); o.replay = v.split(",").map(Number); }
    else if (name === "--enforce-domains") o.enforceDomains = take();
    else if (name === "--risk-paths") o.riskPaths = take();
    else if (name === "--efficiency") o.efficiency = true;
    else if (name === "--depth") o.depth = true;
    else if (name === "--pool") o.pool = true;
    else if (name === "--flow-types") o.flowTypes = true;
    else if (name === "--agreement") o.agreement = take();
    else if (name === "--chains") o.chains = true;
    else if (name === "--attempts") o.attempts = true;
    else if (name === "--export-dataset") o.exportDataset = take();
    else if (name === "--release-ledger") o.releaseLedger = true;
    else if (name === "--baseline") { const v = take(); if (v !== "save" && v !== "compare") throw new Error("--baseline must be save or compare"); o.baseline = v; }
    else if (name === "--baseline-file") o.baselineFile = take();
    else if (name === "--deploy-workflow") o.deployWorkflow = take();
    else if (name === "--release-head") o.releaseHead = take();
    else if (name === "--ci-awareness") o.ciAwareness = true;
    else if (name === "--batch") { const v = take(); if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v)) throw new Error(`invalid --batch id: ${v}`); o.batch = v; }
    else if (name === "--window") o.windows = parseWindows(take());
    else if (name === "--compare") { // #4491
      const v = take(), bad = () => new Error(`--compare must be a date (YYYY-MM-DD[THH:MM:SSZ]) or a version (1.32.0): ${v}`);
      try { if (!v || !Object.keys(parseSince(v)).length) throw bad(); } catch { throw bad(); }
      o.compare = v;
    }
    else if (name === "--by") { const v = take(); if (v !== "version" && v !== "class") throw new Error("--by must be version or class"); o.by = v; }
    else if (name === "--days") { const v = take(); if (!/^[1-9]\d*$/.test(v)) throw new Error("--days must be a positive integer"); o.days = Number(v); }
    else if (name === "--experiment") { const v = take(); if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v)) throw new Error("--experiment must be an experiment id"); o.experiment = v; }
    else if (name === "--emit-event") o.emitEvent = true;
    else if (name === "--post-metrics") { const v = take(); if (!/^[1-9]\d*$/.test(v)) throw new Error("--post-metrics must be a PR number"); o.postMetrics = Number(v); }
    else if (name === "--require-met") o.requireMet = true;
    else if (name === "--offline") o.offline = true;
    else if (name === "--min-n") { const v = take(); if (!/^\d+$/.test(v)) throw new Error("--min-n must be a non-negative integer"); o.minN = Number(v); o.minNSet = true; }
    else if (name === "--card") o.card = true;
    else if (name === "--week") o.week = true;
    else if (name === "--month") o.month = true;
    else if (name === "--include-repo-names") o.includeRepoNames = true;
    else if (name === "--public-repo") o.publicRepo = true;
    else if (name === "--out") o.out = take();
    else if (name === "--json") o.json = true;
    else if (name === "--refresh") o.refresh = true;
    else if (name === "--compact") o.compact = true;
    else if (name === "--no-local") o.local = false;
    else if (name === "--no-cache") o.cache = false;
    else if (name === "--help" || name === "-h") o.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if ((o.week || o.month || o.includeRepoNames || o.publicRepo || o.out) && !o.card) throw new Error("--week, --month, --include-repo-names, --public-repo and --out need --card");
  if (o.week && o.month) throw new Error("--week and --month are mutually exclusive");
  if (o.card && (o.depth || o.pool || o.chains || o.attempts || o.ciAwareness || o.efficiency || o.compounding || o.selfFiled || o.conformanceOutcomes || o.contextAb || o.exploreAb || o.tiers || o.laneProfile || o.edge || o.milestone || o.experiment || o.by)) throw new Error("--card cannot be combined with another query mode");
  if (o.card && (o.week || o.month) && o.since) throw new Error("--week/--month and --since are mutually exclusive");
  if (o.batch && !o.efficiency) throw new Error("--batch and --window need --efficiency");
  if (o.windows && !o.efficiency && !o.pool && !o.chains && !o.attempts && !o.compounding) throw new Error("--batch and --window need --efficiency");
  if (o.agreement && !o.flowTypes) throw new Error("--agreement needs --flow-types");
  if (o.bucket && !o.compounding) throw new Error("--bucket needs --compounding");
  if (o.compare && !o.efficiency) throw new Error("--compare and --offline need --efficiency");
  if (o.offline && !o.efficiency && !o.depth) throw new Error("--compare and --offline need --efficiency (--offline also works with --depth)");
  if (o.windowDays != null && !o.conformanceOutcomes) throw new Error("--window-days needs --conformance-outcomes");
  if ((o.replay || o.enforceDomains || o.riskPaths) && !o.conformanceOutcomes) throw new Error("--replay, --enforce-domains and --risk-paths need --conformance-outcomes");
  if ((o.enforceDomains || o.riskPaths) && !o.replay) throw new Error("--enforce-domains and --risk-paths need --replay");
  if (o.postMetrics && o.by !== "version") throw new Error("--post-metrics needs --by version");
  if (o.by === "class" && !o.experiment) throw new Error("--by class needs --experiment <id>"); // #6770
  if (o.days != null && !o.experiment) throw new Error("--days needs --experiment (the escape window of escape_rate)");
  if ((o.baseline || o.baselineFile || o.deployWorkflow || o.releaseHead) && !o.releaseLedger) throw new Error("--baseline, --baseline-file, --deploy-workflow and --release-head need --release-ledger");
  return o;
}

/** "--since" is a date (YYYY-MM-DD[...]) or a version (1.16.0). */
export function parseSince(since) {
  if (!since) return {};
  if (/^\d{4}-\d{2}-\d{2}/.test(since)) {
    const ms = Date.parse(since);
    if (Number.isNaN(ms)) throw new Error(`invalid --since date: ${since}`);
    return { sinceMs: ms };
  }
  if (/^v?\d+(\.\d+)*$/.test(since)) return { sinceVersion: since.replace(/^v/, "") };
  throw new Error(`--since must be a version (1.16.0) or a date (YYYY-MM-DD): ${since}`);
}

export function parseReleaseTimes(text) {
  return String(text ?? "").split("\n").map((l) => l.trim().split(/\s+/))
    .filter((p) => p.length === 2 && /^\d+$/.test(p[1])).map((p) => ({ v: p[0].replace(/^v/, ""), t: Number(p[1]) }));
}

// A version --since becomes the tag's release time minus this margin: unversioned records are placed by release time, so
// the crawl must start a little before the tag.
const VERSION_SINCE_MARGIN_MS = 24 * 60 * 60 * 1000;

/**
 * Lower-bound timestamp for the GitHub crawl from `--since`: a date as is, a version as its tag time minus a margin.
 * Returns { since: ISO | null, note }: since null means a full crawl (no --since, or a version with no known tag time).
 */
export function sinceToTimestamp(since, releaseTimes = []) {
  const p = parseSince(since);
  const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  if (p.sinceMs != null) return { since: iso(p.sinceMs), note: null };
  if (p.sinceVersion) {
    const hit = releaseTimes.find((r) => r.v === p.sinceVersion);
    if (hit) return { since: iso(hit.t * 1000 - VERSION_SINCE_MARGIN_MS), note: null };
    return { since: null, note: `no release time known for ${p.sinceVersion}; crawling the full history (pass --release-times or use a date to bound it)` };
  }
  return { since: null, note: null };
}

/** #4491: `--compare` pivot in ms: a date as is, a version as its exact tag time (no crawl margin); throws when unknown. */
export function comparePivot(v, releaseTimes = []) {
  const p = parseSince(v);
  if (p.sinceMs != null) return p.sinceMs;
  const hit = releaseTimes.find((r) => r.v === p.sinceVersion);
  if (!hit) throw new Error(`--compare: no release time known for ${p.sinceVersion} (pass --release-times or a date)`);
  return hit.t * 1000;
}

/** Throttled stderr progress printer (never stdout, so --json stays parseable). */
export function makeProgressPrinter(write = (t) => process.stderr.write(t), now = Date.now) {
  let last = 0, lastPhase = null;
  return ({ phase, done, total, etaMs }) => {
    const t = now();
    const final = total != null && done >= total;
    if (phase === lastPhase && !final && t - last < 2000) return;
    last = t; lastPhase = phase;
    write(`forgedock stats: ${phase} ${done}${total != null ? `/${total}` : ""}${etaMs ? ` (eta ${Math.ceil(etaMs / 1000)}s)` : ""}\n`);
  };
}

function gitTagTimes() {
  try {
    const out = execFileSync("git", ["-C", join(here, "..", ".."), "for-each-ref", "refs/tags", "--format=%(refname:short) %(creatordate:unix)"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return parseReleaseTimes(out.split("\n").filter((l) => /^v\d/.test(l)).join("\n"));
  } catch { return []; }
}

/** --repo, else forge.yaml project.owner/repo, else the git origin remote. */
export function resolveRepo(explicit, cwd = process.cwd()) {
  if (explicit) return explicit;
  for (const f of ["forge.yaml", ".forge.yaml"]) {
    const p = join(cwd, f);
    if (!existsSync(p)) continue;
    try {
      const m = /^project:\s*\n((?:[ \t]+.*\n?|\s*\n)*)/m.exec(readFileSync(p, "utf8"));
      const owner = /^[ \t]+owner:\s*"?([\w.-]+)"?/m.exec(m?.[1] ?? "")?.[1];
      const repo = /^[ \t]+repo:\s*"?([\w.-]+)"?/m.exec(m?.[1] ?? "")?.[1];
      if (owner && repo) return `${owner}/${repo}`;
    } catch { /* fall through */ }
  }
  try {
    const url = execFileSync("git", ["-C", cwd, "remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const m = /[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?$/.exec(url);
    if (m) return `${m[1]}/${m[2]}`;
  } catch { /* none */ }
  return null;
}

const ALERT_KEYS = { window: "window", min_lanes: "minLanes", deps_failed_pct: "depsFailedPct", deferred_to_ci_pct: "deferredPct",
  toolchain_warning_pct: "toolchainWarningPct", outcome_share_factor: "outcomeShareFactor", origin_share: "originShare" };

/**
 * forge.yaml `stats.alerts.*` (forge#4354). The one-level parser flattens a nested `alerts:` block under `stats:` to
 * `stats.<key>`; the flat `stats.alerts_<key>` form also works and wins. Invalid or unreadable values keep DEFAULT_ALERTS.
 */
export function readAlertConfig(cwd = process.cwd()) {
  const out = { ...DEFAULT_ALERTS };
  try {
    const s = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.stats ?? {};
    for (const [key, name] of Object.entries(ALERT_KEYS)) {
      const raw = String(s[`alerts_${key}`] ?? s[key] ?? "").trim(), n = Number(raw);
      if (raw !== "" && Number.isFinite(n) && n > 0) out[name] = n;
    }
  } catch { /* no forge.yaml: defaults */ }
  return out;
}

/** forge.yaml `stats.ledger_*` (+ `branches.staging` as the default release head) for `--release-ledger`. */
export function readLedgerConfig(cwd = process.cwd()) {
  try { const y = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8")); return parseLedgerConfig(y?.stats, y?.branches); } catch { return parseLedgerConfig(null, null); }
}

/** Release state of a managed repo (`release.managed: true`) from its GitHub ledger; [] otherwise or when it cannot be read. */
async function managedReleaseRecords(gh, repo, sinceMs, cwd = process.cwd()) {
  try {
    if (String(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.release?.managed ?? "").trim().toLowerCase() !== "true") return [];
    const { releaseRecords } = await import("../lean/release-ledger.mjs");
    const api = async (_method, path) => { try { return JSON.parse(await gh(["api", path])); } catch (e) { if (/HTTP 404/.test(String(e?.stderr ?? e?.message ?? ""))) e.status = 404; throw e; } };
    return await releaseRecords({ io: { api }, repo }, { sinceMs });
  } catch { return []; }
}

/** forge.yaml `branding.show_attribution` (default true): the card footer link. */
export function readAttribution(cwd = process.cwd()) {
  try { return String(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.branding?.show_attribution ?? "true") !== "false"; } catch { return true; }
}

/** Build the report object. deps: { gh, env, localRuns, now, onProgress, warn, sleep } for tests. Never touches the network when `gh` is stubbed. */
export async function buildReport(opts, deps = {}) {
  const env = deps.env ?? process.env;
  const repo = opts.repo;
  if (opts.firstMerge) { // #5290: GitHub issues + closing PRs only
    const gh = deps.gh ?? defaultGh;
    const repos = String(repo).split(",");
    const reports = [];
    for (const r of repos) reports.push(firstMergeReport({ issues: await gatherFirstRunIssues({ gh, repo: r }), repo: r }));
    if (repos.length === 1) return { repo, query: { first_merge: reports[0] } };
    const med = medianMinutes(reports);
    return { repo, query: { first_merge: { repo, repos: reports, median_minutes: med, target_minutes: 15, met: med == null ? null : med <= 15 } } };
  }
  if (opts.selfFiled) { // #5207: GitHub issues only, no telemetry crawl
    const p = parseSince(opts.since);
    if (p.sinceVersion) throw new Error("--self-filed: --since must be a date (YYYY-MM-DD)");
    const since = new Date(p.sinceMs ?? (deps.now?.() ?? Date.now()) - 30 * 86400000).toISOString().slice(0, 10);
    const issues = await gatherIssues({ gh: deps.gh ?? defaultGh, repo, since });
    return { repo, query: { self_filed: selfFiledReport({ issues, since, repo }) } };
  }
  if (opts.origin) { // #5294: GitHub issues plus trusted telemetry runs for cost
    const p = parseSince(opts.since);
    if (p.sinceVersion) throw new Error("--origin: --since must be a date (YYYY-MM-DD)");
    const since = new Date(p.sinceMs ?? (deps.now?.() ?? Date.now()) - 30 * 86400000).toISOString().slice(0, 10);
    const gh = deps.gh ?? defaultGh;
    const issues = await gatherOriginIssues({ gh, repo, since });
    const fetched = await fetchGithubRecords({ repo, since: `${since}T00:00:00Z`, refresh: opts.refresh, useCache: opts.cache, gh: deps.gh, env, onProgress: deps.onProgress, sleep: deps.sleep, now: deps.now });
    return { repo, query: { origin: originReport({ issues, runs: toModel(repo, fetched).runs, since, repo }) } };
  }
  let releaseTimes = [];
  if (opts.releaseTimes) releaseTimes = parseReleaseTimes(readFileSync(opts.releaseTimes, "utf8"));
  else if (deps.releaseTimes) releaseTimes = deps.releaseTimes;
  else releaseTimes = gitTagTimes();
  if (opts.ciAwareness) { // #5692: local run logs only
    const p = parseSince(opts.since);
    if (p.sinceVersion) throw new Error("--ci-awareness: --since must be a date (YYYY-MM-DD)");
    return { repo, query: { ci_awareness: ciAwarenessReport(readCiLogs(deps.runsDir ?? runsDir(env), repo), { sinceMs: p.sinceMs ?? null }) } };
  }
  if (opts.experiment === FLOW_AB_ID) { // #6724: per flow type, local run logs; escapes from the escape-linker cache when it has them
    return { repo, query: { flow_ab: flowAbReport(readFlowLogs(deps.runsDir ?? runsDir(env)), { minN: opts.minN, escapes: escapesFromCache((await import("./escapes.mjs")).readEscapeRecords({ home: deps.home ?? undefined, repo })) }) } };
  }
  if (opts.flowTypes) { // #6722: local run logs only
    return { repo, query: { flow_types: flowTypesReport(readFlowLogs(deps.runsDir ?? runsDir(env)), { labels: opts.agreement ? readAgreementLabels(opts.agreement) : null }) } };
  }
  if (opts.pool) { // forge#4549: local batch reports only
    const pool = poolUtilisation({ batchRoot: deps.batchRoot ?? batchRoot(env), repo, windows: opts.windows ?? parseWindows("7d,30d"), now: deps.now?.() ?? Date.now() });
    return { repo, query: { pool } };
  }
  if (opts.attempts) { // #5986: local batch files only
    return { repo, query: { attempts: attemptsReport({ batchRoot: deps.batchRoot ?? batchRoot(env), repo, windows: opts.windows ?? parseWindows("7d,30d"), now: deps.now?.() ?? Date.now() }) } };
  }
  if (opts.chains) { // #5834: local batch reports only
    return { repo, query: { chains: chainsReport({ batchRoot: deps.batchRoot ?? batchRoot(env), repo, windows: opts.windows ?? parseWindows("7d,30d"), now: deps.now?.() ?? Date.now() }) } };
  }
  if (opts.depth) { // forge#5209: run logs; gh only for post-merge defect signals
    const st = sinceToTimestamp(opts.since, releaseTimes), nowMs = deps.now?.() ?? Date.now();
    let sinceMs = st.since ? Date.parse(st.since) : null;
    if (sinceMs == null) { // #5318: no --since must not crawl all history
      sinceMs = nowMs - DEFAULT_LOOKBACK_DAYS * 86400000;
      (deps.warn ?? ((t) => process.stderr.write(`${t}\n`)))(`--depth: no --since, using the last ${DEFAULT_LOOKBACK_DAYS} days (pass --since <date> for more)`);
    }
    const depth = await buildDepth({ runsDir: deps.runsDir ?? runsDir(env), repo, sinceMs, gh: opts.offline ? null : (deps.gh ?? defaultGh), minN: opts.minN,
      now: nowMs, env, useCache: opts.cache, refresh: opts.refresh, onProgress: deps.onProgress,
      git: deps.git !== undefined ? deps.git : resolveRepo(null)?.toLowerCase() === repo.toLowerCase() ? gitProbes(process.cwd()) : null });
    return { repo, query: { depth } };
  }
  if (opts.efficiency) { // forge#4402: local batch dirs + run logs; gh only for merged issues
    const root = deps.batchRoot ?? batchRoot(env), rd = deps.runsDir ?? runsDir(env), now = deps.now?.() ?? Date.now(), gh = opts.offline ? null : (deps.gh ?? defaultGh);
    const efficiency = {};
    if (opts.batch) efficiency.batch = await batchEfficiency({ batchDir: join(root, opts.batch), runsDir: rd, repo, gh, now });
    efficiency.windows = await windowEfficiency({ batchRoot: root, runsDir: rd, repo, gh, now, windows: opts.windows ?? parseWindows("7d,30d") });
    if (opts.compare) efficiency.compare = await compareEfficiency({ batchRoot: root, runsDir: rd, repo, gh, now, pivot: comparePivot(opts.compare, releaseTimes) });
    return { repo, query: { efficiency } };
  }
  if (opts.contextAb) { // forge#4275: run logs only
    const runs = (deps.localRuns ?? readLocalRuns(runsDir(env))).filter((r) => r.repo == null || r.repo === repo);
    return { repo, sources: { local: { runs: runs.length } }, query: { context_ab: contextPackAb(runs) } };
  }
  if (opts.exploreAb) { // forge#4418: run logs only, every RUN_START slice
    const runs = (deps.localRuns ?? readLocalLaneRuns(runsDir(env))).filter((r) => r.repo == null || r.repo === repo);
    return { repo, sources: { local: { runs: runs.length } }, query: { explore_ab: exploreAb(runs) } };
  }
  if (opts.tiers) { // forge#4394: run logs only
    const runs = (deps.localRuns ?? readLocalRuns(runsDir(env))).filter((r) => r.repo == null || r.repo === repo);
    const tiers = builderTierReport(runs);
    const dir = runsDir(env), st = readAbState(join(dir, "..", "ab-scale"), repo); // #6312: the live auto share and the metrics it was based on
    if (st) tiers.auto_scale = st;
    return { repo, sources: { local: { runs: runs.length } }, query: { tiers } };
  }
  if (opts.laneProfile) { // forge#4436: run logs only, every RUN_START slice
    const runs = (deps.localRuns ?? readLocalRuns(runsDir(env), { allSlices: true })).filter((r) => r.repo == null || r.repo === repo);
    return { repo, sources: { local: { runs: runs.length } }, query: { lane_profile: laneProfileReport(runs, { issues: opts.issues }) } };
  }
  const bound = sinceToTimestamp(opts.since, releaseTimes);
  if (opts.conformanceOutcomes && !bound.since) bound.since = new Date((deps.now?.() ?? Date.now()) - DEFAULT_LOOKBACK_DAYS * 86400000).toISOString().replace(/\.\d{3}Z$/, "Z"); // #5210: bounded crawl
  if (bound.note) (deps.warn ?? ((m) => process.stderr.write(`forgedock stats: ${m}\n`)))(bound.note);
  // #5363: the merged lane PRs come first (one GraphQL search per 100), so only their PRs and closing issues are crawled.
  const input = opts.conformanceOutcomes ? await (deps.gatherConformanceOutcomes ?? gatherConformanceOutcomes)({ repo, gh: deps.gh ?? defaultGh, since: bound.since, now: deps.now?.() ?? Date.now() }) : null;
  const gh = await fetchGithubRecords({ repo, since: bound.since, refresh: opts.refresh, useCache: opts.cache, gh: deps.gh, env,
    onProgress: deps.onProgress, sleep: deps.sleep, now: deps.now, ...(input ? { numbers: joinedNumbers(input.prs) } : {}) });
  if (opts.edge || opts.milestone) { // forge#4165: audit query instead of the version report
    const e = opts.edge ? parseEdge(opts.edge) : null;
    const query = { ...(e ? { edge: { ...e, prs: edgeQuery(gh.records, e.from, e.to) } } : {}), ...(opts.milestone ? { mix: verdictMix(gh.records, gh.items, opts.milestone) } : {}) };
    if (opts.milestone) { // forge#5341: the feature scoreboard from GitHub plus the local run logs; best-effort, absent when the milestone is unknown
      try {
        const runs = opts.local ? (deps.localRuns ?? readLocalRuns(runsDir(env))).filter((r) => r.repo == null || r.repo === repo) : [];
        const board = await gatherScoreboard({ io: { gh: deps.gh ?? defaultGh }, repo, ref: opts.milestone, runs });
        if (board) query.scoreboard = board;
      } catch (e) { (deps.warn ?? ((m) => process.stderr.write(`forgedock stats: ${m}\n`)))(`--milestone: scoreboard unavailable: ${e.message}`); }
    }
    return { repo, sources: { github: { items: gh.items.length, records: gh.records.length, cached: gh.fromCache } }, query };
  }
  if (opts.firstReview) return { repo, sources: { github: { items: gh.items.length, records: gh.records.length, cached: gh.fromCache } }, query: { first_review: firstReviewReport({ records: gh.records, repo, minN: opts.minNSet ? opts.minN : undefined }) } }; // #5345
  if (opts.conformanceOutcomes) { // forge#5210: read only; GraphQL search per 100 PRs + the telemetry records above + local logs + git
    const now = deps.now?.() ?? Date.now();
    const verdicts = conformanceVerdicts({ records: gh.records,
      runs: opts.local ? (deps.localRuns ?? readLocalRuns(runsDir(env))).filter((r) => r.repo == null || r.repo === repo) : [],
      batchRows: opts.local ? (deps.batchRows ?? readBatchRows({ batchRoot: deps.batchRoot ?? batchRoot(env), repo })) : [] });
    const git = deps.git !== undefined ? deps.git : resolveRepo(null)?.toLowerCase() === repo.toLowerCase() ? gitProbes(process.cwd()) : null;
    const report = conformanceOutcomes({ prs: input.prs, verdicts, minN: opts.minNSet ? opts.minN : DEFAULT_OUTCOME_MIN_N, windowDays: opts.windowDays ?? DEFAULT_WINDOW_DAYS,
      now, git, graphqlCalls: input.graphqlCalls, since: input.since, onProgress: deps.onProgress });
    if (input.capped) report.sources.capped = true;
    if (opts.replay) report.replay = replayPrs({ prs: input.prs, verdicts, numbers: opts.replay, enforceDomains: opts.enforceDomains ?? "", riskPaths: opts.riskPaths ?? "" });
    return { repo, sources: { github: { items: gh.items.length, records: gh.records.length, cached: gh.fromCache } }, query: { conformance_outcomes: report } };
  }
  const model = toModel(repo, gh);
  if (opts.compounding) { // forge#4696: GitHub records + guards + git, no model
    const inputs = await (deps.gatherCompounding ?? gatherCompounding)({ repo, gh: deps.gh ?? defaultGh });
    const query = { compounding: compoundingReport({ ...inputs, runs: model.runs, events: model.events, windowMs: opts.windows?.[0] ?? DEFAULT_WINDOW_MS,
      buckets: opts.bucket ?? DEFAULT_BUCKETS, now: deps.now?.() ?? Date.now(), minN: opts.minN }) };
    return { repo, sources: { github: { items: gh.items.length, records: gh.records.length, cached: gh.fromCache } }, query };
  }
  const ghKeys = new Set(model.runs.map((r) => `${r.repo}#${r.issue}`));
  let local = [];
  if (opts.local) {
    local = (deps.localRuns ?? readLocalRuns(runsDir(env))).filter((r) => r.repo === repo && !ghKeys.has(`${r.repo}#${r.issue}`));
  }
  const report = aggregate({ runs: [...model.runs, ...local], events: model.events, issues: model.issues },
    { minN: opts.minN, releaseTimes, ...parseSince(opts.since) });
  if (opts.experiment === BUILDER_TIER_EXPERIMENT) return { repo, sources: { local: { runs: local.length } }, query: { builder_tier: builderTierPolicyReport(deps.outcomes ?? readOutcomes(deps.runsDir ?? runsDir(env), repo), { repo }) } }; // #6423: built in, no forge.yaml experiment
  if (opts.experiment) { // forge#4629
    const exp = deps.experiment ?? readExperiment();
    if (!exp || exp.id !== opts.experiment) throw new Error(`experiment ${opts.experiment} is not declared in forge.yaml (experiment: id, arms, ...)`);
    const runs = [...model.runs, ...local], days = opts.days ?? 14, now = deps.now?.() ?? Date.now();
    let escapes = null, escapeUnchecked = null; // #6770: issue -> escaped, from the escape linker; unreadable = null, so escape_rate is n/a rather than a guess
    if (opts.by === "class" || exp.metrics.includes("escape_rate") || exp.exitMetric?.includes("escape_rate")) {
      try {
        const first = Math.min(...runs.filter((r) => r.experiment === exp.id && Date.parse(r.endTs ?? "")).map((r) => Date.parse(r.endTs)));
        const lookback = Number.isFinite(first) ? Math.ceil((now - first) / 86400000) + 1 : days;
        const esc = await import("./escapes.mjs"), real = !deps.gatherEscapes, home = deps.home ?? undefined; // #6778: the cache is read and written only by the real gatherer
        const cached = real ? esc.readEscapeRecords({ home, repo }) : null;
        const got = await (deps.gatherEscapes ?? esc.gatherEscapes)({ repo, days: Math.max(days, lookback), windowDays: days, gh: deps.gh ?? defaultGh, now, cached });
        const { records } = got;
        if (real && days === esc.WINDOW_DAYS) { try { esc.writeEscapeRecords({ home, repo, records }); } catch { /* the cache is an optimisation */ } }
        escapes = new Map(); // a PR whose events could not be read is unknown (absent), not "no escape"
        for (const r of records) if (r.issue != null && (!r.unchecked || r.escaped)) escapes.set(r.issue, escapes.get(r.issue) === true || r.escaped === true);
        escapeUnchecked = { prs: records.filter((r) => r.unchecked).length, truncated: got.unchecked?.truncated === true };
      } catch (err) { process.stderr.write(`forgedock stats: escape rate unavailable (${String(err.message).split("\n")[0]})\n`); }
    }
    return { repo, sources: { github: { items: gh.items.length, records: gh.records.length, cached: gh.fromCache }, local: { runs: local.length } }, query: { experiment: experimentReport(runs, { ...exp, minN: opts.minNSet ? opts.minN : exp.minN }, { byClass: opts.by === "class", escapes, days, now, escapeUnchecked }) } };
  }
  if (opts.by === "version") return { repo, sources: { github: { items: gh.items.length, records: gh.records.length, cached: gh.fromCache }, local: { runs: local.length } }, query: { release_metrics: releaseMetrics(report.groups, { minN: opts.minN, repo }) } };
  // forge#4354: fail-soft alerts from the local run logs only (no gh call)
  const alertConfig = deps.alertConfig ?? readAlertConfig();
  const alerts = opts.local ? computeAlerts(deps.localLanes ?? readLanes(runsDir(env)), { repo, ...alertConfig }) : [];
  if (opts.local && !opts.offline) { // #6409: pipeline-originated issue share of the trailing 7 days; fail-soft, no model
    try {
      const now = deps.now?.() ?? Date.now(), since = new Date(now - 7 * 86400000).toISOString().slice(0, 10);
      const share = originShare({ issues: await gatherOriginIssues({ gh: deps.gh ?? defaultGh, repo, since }), now, threshold: alertConfig.originShare ?? DEFAULT_ALERTS.originShare });
      if (share.fired) alerts.push({ event: "origin_share", kind: "origin_share", rate: share.share, count: share.pipeline, sample: share.n, threshold: share.threshold, example: null, top: share.top, production: share.production });
    } catch { /* gh unreadable: no origin alert */ }
  }
  return { repo, sources: { github: { items: gh.items.length, records: gh.records.length, cached: gh.fromCache }, local: { runs: local.length } }, ...report, alerts };
}

/** #6416: `stats export`: its own flags, GitHub-sourced tables written under --out. */
async function runExport(argv, deps) {
  const o = { out: null, repo: null, since: null, anonymize: false, local: true, help: false };
  try {
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i], eq = a.startsWith("--") && a.includes("=") ? a.indexOf("=") : -1, name = eq > 0 ? a.slice(0, eq) : a;
      const take = () => { const v = eq > 0 ? a.slice(eq + 1) : argv[++i]; if (v == null || v.startsWith("--")) throw new Error(`${name} needs a value`); return v; };
      if (name === "--out") o.out = take();
      else if (name === "--repo") o.repo = take();
      else if (name === "--since") o.since = take();
      else if (name === "--anonymize") o.anonymize = true;
      else if (name === "--no-local") o.local = false;
      else if (name === "--help" || name === "-h") o.help = true;
      else throw new Error(`unknown argument: ${a}`);
    }
    if (o.help) { process.stdout.write(`${EXPORT_HELP}\n`); return 0; }
    if (!o.out) throw new Error("export needs --out <dir>");
    if (o.since && parseSince(o.since).sinceMs == null) throw new Error("export: --since must be a date (YYYY-MM-DD)");
    const repo = resolveRepo(o.repo);
    if (!repo || !isValidRepo(repo)) throw new Error("could not resolve a valid owner/repo (pass --repo owner/repo)");
    const localRuns = o.local ? (deps.localRuns ?? readLocalRuns(deps.runsDir ?? runsDir(deps.env ?? process.env), { allSlices: false })) : [];
    const { tables, stats } = await buildExport({ repo, gh: deps.gh ?? defaultGh, since: o.since, anonymize: o.anonymize, localRuns, now: deps.now?.() ?? Date.now(), env: deps.env ?? process.env });
    writeExport(o.out, tables);
    const flagged = tables.runs.filter((r) => r.flags.length).length;
    process.stdout.write(`forgedock stats: exported ${tables.prs.length} PR(s), ${tables.issues.length} issue(s), ${tables.runs.length} run(s) (${flagged} flagged), ${tables.releases.length} release(s) to ${o.out}\n`);
    if (stats.capped.length) process.stderr.write(`forgedock stats: ${stats.capped.length} one-second window(s) held over 1000 results; items may be missing\n`);
    return 0;
  } catch (err) { process.stderr.write(`forgedock stats: ${err.message}\n`); return err.message.startsWith("unknown argument") || err.message.includes("needs") ? 2 : 1; }
}

export async function runStats(argv, deps = {}) {
  if (argv[0] === "export") return runExport(argv.slice(1), deps); // #6416
  if (argv[0] === "escapes") { // #6203; #6408 adds the blame signal, which needs local git for the repo of the cwd and stats.escapes.min_blamed_lines
    const { blameProbes, readEscapesConfig } = await import("./escapes-blame.mjs");
    return (await import("./escapes.mjs")).runEscapes(argv.slice(1), { ...deps, blameProbes, escapesConfig: deps.escapesConfig ?? readEscapesConfig(process.cwd()) });
  }
  if (argv[0] === "scorecard" && argv.includes("--weekly")) return (await import("./weekly.mjs")).runWeekly(argv.slice(1), deps); // #6203
  let opts;
  try { opts = parseArgs(argv); } catch (err) {
    process.stderr.write(`forgedock stats: ${err.message}\n\n${HELP}`);
    return 2;
  }
  if (opts.help) { process.stdout.write(HELP); return 0; }
  if (opts.requireMet && !opts.experiment) {
    process.stderr.write(`forgedock stats: --require-met needs --experiment <id>\n`);
    return 2;
  }
  const multi = opts.firstMerge && opts.repo?.includes(","); // #5290: --repo a/x,b/y reports the median across repos
  if (!multi) opts.repo = resolveRepo(opts.repo);
  if (!opts.repo || !(multi ? opts.repo.split(",").every(isValidRepo) : isValidRepo(opts.repo))) {
    process.stderr.write(`forgedock stats: could not resolve a valid owner/repo (pass --repo owner/repo)\n`);
    return 2;
  }
  if (opts.exportDataset) { // #6422: local run logs only
    try {
      const p = parseSince(opts.since);
      if (p.sinceVersion) throw new Error("--export-dataset: --since must be a date (YYYY-MM-DD)");
      const rows = readDatasetRows(deps.runsDir ?? runsDir(deps.env ?? process.env), { repo: opts.repo, sinceMs: p.sinceMs ?? null });
      writeDataset(opts.exportDataset, rows);
      process.stdout.write(`forgedock stats: wrote ${rows.length} run row(s) to ${opts.exportDataset}\n`);
      return 0;
    } catch (err) { process.stderr.write(`forgedock stats: ${err.message}\n`); return 1; }
  }
  if (opts.releaseLedger) { // #5718: its own read path (Actions runs/jobs/steps), no telemetry crawl
    try {
      const gh = deps.gh ?? defaultGh;
      const ledger = deps.ledger ?? await managedReleaseRecords(gh, opts.repo, ledgerSince(opts.since, deps.now?.() ?? Date.now()));
      return await runReleaseLedger(opts, { gh, config: deps.ledgerConfig ?? readLedgerConfig(), ...deps, ledger });
    } catch (err) { process.stderr.write(`forgedock stats: ${err.message}\n`); return 1; }
  }
  if (opts.card && (opts.week || opts.month)) opts.since = new Date((deps.now?.() ?? Date.now()) - (opts.week ? 7 : 30) * 86400000).toISOString().slice(0, 10);
  if (!opts.json) { // #6645: stderr, so stdout (and --json) is unchanged
    try { const ol = await import("../lean/outcome-loop.mjs"); const line = ol.outcomeLoopLine(ol.readOutcomeLoop(process.cwd())); if (line) process.stderr.write(`${line}\n`); } catch { /* advisory */ }
  }
  try {
    const report = await buildReport(opts, { onProgress: makeProgressPrinter(), ...deps });
    if (opts.card) {
      const card = buildCard(report, { includeRepoNames: opts.includeRepoNames, publicRepo: opts.publicRepo, attribution: readAttribution(), repo: opts.repo,
        windowLabel: opts.week ? "last 7 days" : opts.month ? "last 30 days" : opts.since ? `since ${opts.since}` : "all time" });
      if (opts.out) {
        mkdirSync(opts.out, { recursive: true });
        writeFileSync(join(opts.out, "stats-card.svg"), `${renderCardSvg(card)}\n`);
        writeFileSync(join(opts.out, "stats-card.png"), renderCardPng(card));
        writeFileSync(join(opts.out, "stats-card.md"), `${renderCardMarkdown(card)}\n`);
      }
      process.stdout.write(`${opts.json ? renderJson(card) : renderCardMarkdown(card)}\n`);
      return 0;
    }
    if (report.query?.release_metrics) {
      const rm = report.query.release_metrics;
      if (opts.postMetrics) await postMetrics({ gh: deps.gh ?? defaultGh, repo: opts.repo, pr: opts.postMetrics, body: metricsComment(rm) });
      process.stdout.write(`${opts.json ? renderJson(report) : renderReleaseMetrics(rm)}\n`);
      return 0;
    }
    if (report.query?.experiment && opts.emitEvent) await (deps.emitExperiment ?? (async (r, x) => (await import("../engine-cli.mjs")).experimentEventSink(r, x)))(opts.repo, report.query.experiment);
    if (report.query?.builder_tier) { process.stdout.write(`${opts.json ? renderJson(report) : renderBuilderTier(report.query.builder_tier)}\n`); return 0; }
    if (report.query?.experiment) { process.stdout.write(`${opts.json ? renderJson(report) : renderExperiment(report.query.experiment)}\n`); return experimentExit(opts, report.query.experiment); }
    if (report.query?.scoreboard && !opts.json) { process.stdout.write(`${renderScoreboard(report.query.scoreboard)}\n`); return 0; }
    if (report.query?.lane_profile && !opts.json) { process.stdout.write(`${renderLaneProfiles(report.query.lane_profile)}\n`); return 0; }
    if (report.query?.first_review && !opts.json) { process.stdout.write(`${renderFirstReview(report.query.first_review)}\n`); return 0; }
    if (report.query?.tiers && !opts.json) { process.stdout.write(`${renderTiers(report.query.tiers)}\n`); return 0; }
    if (report.query?.conformance_outcomes && !opts.json) { const co = report.query.conformance_outcomes; process.stdout.write(`${renderConformanceOutcomes(co)}${co.replay ? `\n\n${renderReplay(co.replay)}` : ""}\n`); return 0; }
    if (report.query?.compounding && !opts.json) { process.stdout.write(`${renderCompounding(report.query.compounding)}\n`); return 0; }
    if (report.query?.first_merge && !opts.json) { process.stdout.write(`${renderFirstMerge(report.query.first_merge)}\n`); return 0; }
    if (report.query?.origin && !opts.json) { process.stdout.write(`${renderOrigin(report.query.origin)}\n`); return 0; }
    if (report.query?.self_filed && !opts.json) { process.stdout.write(`${renderSelfFiled(report.query.self_filed)}\n`); return 0; }
    if (report.query?.depth && !opts.json) { process.stdout.write(`${renderDepth(report.query.depth, { repo: report.repo, since: opts.since })}\n`); return 0; }
    if (report.query?.ci_awareness && !opts.json) { process.stdout.write(`${renderCiAwareness(report.query.ci_awareness)}\n`); return 0; }
    if (report.query?.attempts && !opts.json) { process.stdout.write(`${formatAttemptLines(report.query.attempts).join("\n")}\n`); return 0; }
    if (report.query?.chains && !opts.json) { process.stdout.write(`${formatChainLines(report.query.chains).join("\n")}\n`); return 0; }
    if (report.query?.flow_ab && !opts.json) { process.stdout.write(`${renderFlowAb(report.query.flow_ab)}\n`); return 0; }
    if (report.query?.flow_types && !opts.json) { process.stdout.write(`${renderFlowTypes(report.query.flow_types)}\n`); return 0; }
    if (report.query?.pool && !opts.json) { process.stdout.write(`${formatPoolLines(report.query.pool).join("\n")}\n`); return 0; }
    if (report.query?.efficiency && !opts.json) {
      const e = report.query.efficiency;
      const lines = [...(e.batch ? formatEfficiencyLines(e.batch, `batch ${e.batch.batch ?? opts.batch}`) : []),
        ...Object.entries(e.windows).flatMap(([w, m]) => formatEfficiencyLines(m, `${w}, ${m.batches} batch${m.batches === 1 ? "" : "es"}`)),
        ...(e.compare ? formatCompareLines(e.compare) : [])];
      process.stdout.write(`${lines.join("\n")}\n`);
      return 0;
    }
    if (report.query?.context_ab && !opts.json) { process.stdout.write(`${renderContextAb(report.query.context_ab)}\n`); return 0; }
    if (report.query?.explore_ab && !opts.json) { process.stdout.write(`${renderExploreAb(report.query.explore_ab)}\n`); return 0; }
    process.stdout.write(`${opts.json || report.query ? renderJson(report) : opts.compact ? renderCompact(report) : renderMarkdown(report)}\n`);
    if (!opts.json && !report.query) { // #5290: activation metric on the default report; best-effort, silent when absent
      try {
        const fm = firstMergeReport({ issues: await gatherFirstRunIssues({ gh: deps.gh ?? defaultGh, repo: opts.repo }), repo: opts.repo });
        if (fm.started) process.stdout.write(`\n${renderFirstMerge(fm)}\n`);
      } catch { /* no first-run data */ }
    }
    return 0;
  } catch (err) {
    process.stderr.write(`forgedock stats: ${err.message}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runStats(process.argv.slice(2));
}
