// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `forgedock scorecard --repo R --release vX [--json]` (#6084): a per-release scorecard computed from the register
 * (GitHub telemetry records, optional batch rows and LANE_AUDIT annotations), compared to the previous release. No LLM
 * and no network beyond the injected `gh`. Each metric is null (n/a) when its source is absent or below min n; a verdict
 * is null when either side is null. Verdict rule and tolerances match bin/stats/release.mjs (#4628).
 */
import { DEFAULT_MIN_N, UNKNOWN, compareVersions, percentile } from "./aggregate.mjs";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { batchRoot, listBatches } from "../lean/batch.mjs";
import { zeroReworkOf } from "../lean/fixround.mjs";
import { defaultGh, fetchGithubRecords, isTrusted, isValidRepo, parsePages, toModel } from "./github-source.mjs";

export const SCORECARD_MARKER = "<!-- FORGE:SCORECARD v1 -->";
const isNum = (x) => typeof x === "number" && Number.isFinite(x);
// kind: rate (absolute tolerance) | rel (relative tolerance)
export const SCORECARD_METRICS = [
  { key: "zero_rework_rate", label: "zero-rework lanes (headline)", lowerBetter: false, flat: 0.02, kind: "rate" },
  { key: "first_pass_rate", label: "first-pass merge rate", lowerBetter: false, flat: 0.02, kind: "rate" },
  { key: "interventions_per_batch", label: "operator interventions/batch", lowerBetter: true, flat: 0.05, kind: "rel" },
  { key: "needs_human_genuine", label: "needs-human (genuine)", lowerBetter: true, flat: 0.05, kind: "rel" },
  { key: "needs_human_pipeline", label: "needs-human (pipeline)", lowerBetter: true, flat: 0.05, kind: "rel" },
  { key: "queue_min", label: "queue min/lane", lowerBetter: true, flat: 0.05, kind: "rel" },
  { key: "active_min", label: "active min/lane", lowerBetter: true, flat: 0.05, kind: "rel" },
  { key: "wait_min", label: "wait min/lane", lowerBetter: true, flat: 0.05, kind: "rel" },
  { key: "minutes_per_merge", label: "minutes/merge", lowerBetter: true, flat: 0.05, kind: "rel" },
  { key: "usd_per_merge", label: "$/merge", lowerBetter: true, flat: 0.05, kind: "rel" },
  { key: "revert_rate", label: "revert rate", lowerBetter: true, flat: 0.02, kind: "rate" },
  { key: "rework_rate", label: "rework rate", lowerBetter: true, flat: 0.02, kind: "rate" },
  { key: "tested_requirements_rate", label: "requirements covered by tests", lowerBetter: false, flat: 0.02, kind: "rate" },
  { key: "stuck_issues", label: "stuck issues (>1 attempt)", lowerBetter: true, flat: 0.05, kind: "rel" },
];

const ratio = (a, b, minN) => (b >= minN && b > 0 ? a / b : null);
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const median = (xs, minN) => (xs.length >= minN ? percentile(xs, 50) : null);
const phaseSum = (r, k) => { const v = Object.values(r.phases ?? {}).map((p) => p?.[k]).filter(isNum); return v.length ? sum(v) : null; };

/** The metric values of one release; every one null when its source is absent or its own sample is below minN. */
export function scorecardValues({ records = [], batchRows = [], laneAudits = [] } = {}, release, minN = DEFAULT_MIN_N) {
  const runs = records.filter((r) => r?.version === release && r.finished);
  const merged = runs.filter((r) => r.reason === "merged");
  const rows = batchRows.filter((b) => b && (b.release == null || b.release === release) && isNum(b.interventions));
  const audits = laneAudits.filter((a) => a && (a.release == null || a.release === release) && (a.class === "genuine" || a.class === "pipeline"));
  const nh = (c) => (audits.length >= minN ? audits.filter((a) => a.class === c).length : null);
  const wall = merged.map((r) => r.wallMs).filter(isNum);
  const usd = merged.map((r) => phaseSum(r, "usd")).filter(isNum);
  const field = (k) => median(merged.map((r) => r[k]).filter(isNum), minN);
  const active = merged.map((r) => phaseSum(r, "ms")).filter(isNum);
  const revFlagged = merged.filter((r) => typeof r.reverted === "boolean");
  const verifiable = merged.filter((r) => r.verified != null);
  const attempts = (r) => r.builderAttempts?.length ?? 0;
  return {
    n: runs.length,
    zero_rework_rate: ratio(merged.filter((r) => zeroReworkOf(r.builderAttempts) === true).length, merged.filter((r) => zeroReworkOf(r.builderAttempts) != null).length, minN),
    first_pass_rate: ratio(merged.filter((r) => !r.remediated && attempts(r) <= 1).length, merged.length, minN),
    interventions_per_batch: rows.length >= minN ? sum(rows.map((b) => b.interventions)) / rows.length : null,
    needs_human_genuine: nh("genuine"),
    needs_human_pipeline: nh("pipeline"),
    queue_min: field("queueMin"),
    active_min: active.length >= minN ? percentile(active, 50) / 60000 : null,
    wait_min: field("waitMin"),
    minutes_per_merge: wall.length >= minN ? percentile(wall, 50) / 60000 : null,
    usd_per_merge: usd.length >= minN ? sum(usd) / usd.length : null,
    revert_rate: ratio(revFlagged.filter((r) => r.reverted).length, revFlagged.length, minN),
    rework_rate: ratio(merged.filter((r) => r.remediated).length, merged.length, minN),
    tested_requirements_rate: ratio(verifiable.filter((r) => r.verified).length, verifiable.length, minN),
    stuck_issues: runs.length >= minN ? runs.filter((r) => attempts(r) > 1).length : null,
  };
}

function verdict(m, cur, prev) {
  if (!isNum(cur) || !isNum(prev)) return null;
  const d = m.kind === "rate" ? cur - prev : prev === 0 ? (cur === 0 ? 0 : Infinity) : (cur - prev) / prev;
  if (Math.abs(d) <= m.flat) return "flat";
  return (d < 0) === m.lowerBetter ? "improved" : "regressed";
}

/** #6368 shadow exit criterion: leave shadow (to enforce) once at least MIN_VERDICTS hold-class verdicts exist and the false-hold rate is at most MAX. */
export const NORTHSTAR_EXIT = Object.freeze({ maxFalseHoldRate: 0.1, minVerdicts: 20 });
/**
 * #6368: North Star gate verdict counts (one entry per judged issue, latest wins). Hold-class verdicts (off-direction,
 * challenges-northstar) are what enforce would hold, so they count in shadow too; a false hold is a hold-class issue the owner
 * later approved (it merged). `exit` is "met" | "not met" | "insufficient (k/N)" against NORTHSTAR_EXIT. Verdicts placed
 * deterministically (labels, cited clauses) leave no comment and are not counted here. Null when nothing was judged.
 */
export function northstarSummary(entries = [], records = []) {
  const byIssue = new Map();
  for (const e of entries ?? []) if (e && Number.isInteger(e.issue) && typeof e.verdict === "string") byIssue.set(e.issue, e);
  if (!byIssue.size) return null;
  const all = [...byIssue.values()];
  const counts = { aligned: 0, amend: 0, "off-direction": 0, "challenges-northstar": 0 };
  for (const e of all) if (e.verdict in counts) counts[e.verdict]++;
  const holdClass = all.filter((e) => e.verdict === "off-direction" || e.verdict === "challenges-northstar");
  const held = all.filter((e) => e.held === true);
  const mergedIssues = new Set((records ?? []).filter((r) => r?.reason === "merged").map((r) => r.issue));
  const falseHolds = holdClass.filter((e) => mergedIssues.has(e.issue)).length;
  const rate = holdClass.length ? falseHolds / holdClass.length : null;
  const exit = holdClass.length < NORTHSTAR_EXIT.minVerdicts ? `insufficient (${holdClass.length}/${NORTHSTAR_EXIT.minVerdicts})` : rate <= NORTHSTAR_EXIT.maxFalseHoldRate ? "met" : "not met";
  return { n: all.length, counts, shares: Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, v / all.length])), held: held.length, holdClass: holdClass.length, falseHolds, falseHoldRate: rate, exit };
}

/** Never throws: a malformed input yields an all-null scorecard. */
export function buildScorecard({ records = [], batchRows = [], laneAudits = [], northstar = [], release, prev = null, minN = DEFAULT_MIN_N } = {}) {
  try {
    const known = [...new Set((records ?? []).map((r) => r?.version).filter((v) => v && v !== UNKNOWN))].sort(compareVersions);
    const prevVersion = prev ?? (known.includes(release) ? known[known.indexOf(release) - 1] ?? null : null);
    const src = { records: records ?? [], batchRows: batchRows ?? [], laneAudits: laneAudits ?? [] };
    const values = scorecardValues(src, release, minN);
    const before = prevVersion ? scorecardValues(src, prevVersion, minN) : null;
    const verdicts = Object.fromEntries(SCORECARD_METRICS.map((m) => [m.key, before ? verdict(m, values[m.key], before[m.key]) : null]));
    const regressions = SCORECARD_METRICS.filter((m) => verdicts[m.key] === "regressed").map((m) => m.key);
    return { release, against: prevVersion, minN, values, previous: before, verdicts, regressions, northstar: northstarSummary(northstar, records) };
  } catch {
    const values = Object.fromEntries(SCORECARD_METRICS.map((m) => [m.key, null]));
    return { release, against: null, minN, values, previous: null, verdicts: Object.fromEntries(SCORECARD_METRICS.map((m) => [m.key, null])), regressions: [] };
  }
}

const fmt = (m, v) => (v == null ? "n/a" : m.kind === "rate" ? `${(v * 100).toFixed(0)}%` : m.key === "usd_per_merge" ? `$${v.toFixed(2)}` : String(Math.round(v * 100) / 100));

export function renderScorecard(sc) {
  const line = (r) => `| ${r.join(" | ")} |`;
  const head = ["metric", sc.release, sc.against ?? "previous", "verdict"];
  const rows = SCORECARD_METRICS.map((m) => [m.label, fmt(m, sc.values[m.key]), sc.previous ? fmt(m, sc.previous[m.key]) : "n/a", sc.verdicts[m.key] ?? "n/a"]);
  const reg = sc.regressions.length ? `Regressions vs ${sc.against}: ${SCORECARD_METRICS.filter((m) => sc.regressions.includes(m.key)).map((m) => m.label).join(", ")}` : `Regressions: none${sc.against ? ` vs ${sc.against}` : ""}`;
  const ns = sc.northstar ? `\nNorth Star gate: ${sc.northstar.n} judged; ${Object.entries(sc.northstar.counts).map(([k, v]) => `${k} ${v} (${Math.round((sc.northstar.shares[k] ?? 0) * 100)}%)`).join(", ")}; hold-class ${sc.northstar.holdClass}, held ${sc.northstar.held}, false-hold rate ${sc.northstar.falseHoldRate == null ? "n/a" : `${Math.round(sc.northstar.falseHoldRate * 100)}%`}; shadow exit ${sc.northstar.exit}` : "";
  return [`Release scorecard ${sc.release} (min n ${sc.minN}; n/a when the source is absent or below it)`, line(head), line(head.map(() => "---")), ...rows.map(line), "", reg + ns].join("\n");
}

/** The FORGE:SCORECARD section: marker, table and snapshot as fenced JSON. */
export function scorecardComment(sc) {
  return `${SCORECARD_MARKER}\n${renderScorecard(sc)}\n\n\`\`\`json\n${JSON.stringify(sc)}\n\`\`\`\n`;
}

export const SCORECARD_HELP = `forgedock scorecard --repo <owner/repo> --release <vX> [--json] [--min-n N]
Per-release scorecard from the GitHub register, compared to the previous release. No LLM calls.
`;

export function parseScorecardArgs(argv) {
  const o = { repo: null, release: null, json: false, help: false, minN: DEFAULT_MIN_N, error: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") o.help = true;
    else if (a === "--json") o.json = true;
    else if (a === "--repo" || a === "--release" || a === "--min-n") {
      const v = argv[++i];
      if (v == null || v.startsWith("--")) { o.error = `${a} needs a value`; break; }
      if (a === "--min-n") { const n = Number(v); if (!Number.isInteger(n) || n < 1) { o.error = "--min-n must be a positive integer"; break; } o.minN = n; }
      else o[a.slice(2)] = v;
    } else { o.error = `unknown argument ${a}`; break; }
  }
  return o;
}

/** Batch logs of `repo` on disk: one row per batch, interventions = operator requeues applied (state.json `requeueApplied`). */
export function batchRowsFromDisk(repo, root = batchRoot()) {
  const read = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
  return listBatches(root).flatMap((id) => {
    const plan = read(join(root, id, "plan.json")), st = existsSync(join(root, id, "state.json")) ? read(join(root, id, "state.json")) : null;
    if (!plan || plan.repo !== repo || !st) return [];
    return [{ batch: id, interventions: Array.isArray(st.requeueApplied) ? st.requeueApplied.length : 0 }];
  });
}

export const LANE_AUDIT_RE = /^<!-- FORGE:LANE_AUDIT v1 -->/;
export const NORTHSTAR_VERDICT_RE = /^<!-- FORGE:NORTHSTAR_VERDICT v1 -->/; // #6368
export const FAILURE_CENSUS_RE = /^<!-- FORGE:FAILURE_CENSUS v1 -->/;

/**
 * Trusted LANE_AUDIT and failure-census comments -> entries. Each comment starts with its marker and carries a fenced
 * json block holding one object or an array: LANE_AUDIT `{issue, release?, class: "genuine"|"pipeline"}`, failure-census
 * `{issue, release?, class?, reverted?}` (a census `class` counts as a needs-human audit when no LANE_AUDIT covers the issue).
 */
export function parseRegisterComments(comments, env = process.env) {
  const out = { laneAudits: [], census: [], northstar: [] };
  for (const c of comments ?? []) {
    const body = String(c?.body ?? "");
    const kind = LANE_AUDIT_RE.test(body) ? "laneAudits" : FAILURE_CENSUS_RE.test(body) ? "census" : NORTHSTAR_VERDICT_RE.test(body) ? "northstar" : null;
    if (!kind || !isTrusted(c, env)) continue;
    const block = /```json\n([\s\S]*?)(?:\n```|$)/.exec(body);
    if (!block) continue;
    let v; try { v = JSON.parse(block[1]); } catch { continue; }
    for (const e of Array.isArray(v) ? v : [v]) if (e && typeof e === "object") out[kind].push(e);
  }
  const audited = new Set(out.laneAudits.map((a) => a.issue));
  out.laneAudits.push(...out.census.filter((e) => e.class && !audited.has(e.issue)).map((e) => ({ issue: e.issue, release: e.release, class: e.class })));
  return out;
}

/** Fetch the register and build the scorecard. `deps.gh`/`deps.fetch` are injectable. */
export async function gatherScorecard({ repo, release, minN = DEFAULT_MIN_N }, deps = {}) {
  const result = await (deps.fetch ?? fetchGithubRecords)({ repo, gh: deps.gh ?? defaultGh, useCache: deps.useCache ?? true });
  const model = toModel(repo, result);
  let reg = { laneAudits: [], census: [] };
  try { reg = deps.register ?? parseRegisterComments(parsePages(await (deps.gh ?? defaultGh)(["api", "--paginate", `repos/${repo}/issues/comments`]))); } catch { /* no register comments: those metrics stay n/a */ }
  const reverted = new Set(reg.census.filter((e) => e.reverted === true).map((e) => e.issue)), tracked = new Set(reg.census.filter((e) => typeof e.reverted === "boolean").map((e) => e.issue));
  const runs = model.runs.map((r) => (tracked.has(r.issue) ? { ...r, reverted: reverted.has(r.issue) } : r));
  return buildScorecard({ records: runs, laneAudits: [...(deps.laneAudits ?? []), ...reg.laneAudits], northstar: reg.northstar ?? [], batchRows: deps.batchRows ?? (() => { try { return batchRowsFromDisk(repo); } catch { return []; } })(), release, minN });
}

export async function runScorecard(argv, deps = {}) {
  const o = parseScorecardArgs(argv);
  if (o.help) { process.stdout.write(SCORECARD_HELP); return 0; }
  const fail = (msg) => { process.stderr.write(`forgedock scorecard: ${msg}\n`); return 2; };
  if (o.error) return fail(o.error);
  if (!o.release) return fail("--release is required");
  if (!isValidRepo(o.repo)) return fail("--repo owner/repo is required");
  try {
    const sc = await gatherScorecard(o, deps);
    process.stdout.write(`${o.json ? JSON.stringify(sc) : renderScorecard(sc)}\n`);
    return 0;
  } catch (err) { process.stderr.write(`forgedock scorecard: ${err.message}\n`); return 1; }
}
