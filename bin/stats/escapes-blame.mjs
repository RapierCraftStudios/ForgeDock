// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Blame-based escape attribution for `forgedock stats escapes` (#6408), an offline-SZZ pass over merged PRs. Pure over injected
 * git probes (compounding.mjs gitProbes plus parents/revList): link each bug-fix PR to a bug issue (closing refs, branch, title),
 * blame the old-side lines of its source files at its merge parent, credit each blamed commit to the earliest NON-carrier PR that
 * merged it (release and milestone-sync PRs re-merge everyone's commits), and count a PR as bug-introducing only when one fix
 * blames >= min_blamed_lines lines to it. Squash merges are only a first-parent merge commit that is a known PR's merge sha:
 * a `(#N)` in a commit subject is never read. Rates are per 10k changed lines with a fixed observation window per PR.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseForgeYaml } from "../forge-utils.mjs";
import { gitProbes } from "./compounding.mjs";

const DAY = 86400000;
export const DEFAULT_MIN_BLAMED_LINES = 6;
export const MAX_LINES_PER_FIX = 500; // blamed lines per fix PR
export const MAX_LINES_PER_PR = 2000; // changed lines counted per PR in the rate denominator
const ms = (t) => { const n = Date.parse(t); return Number.isFinite(n) ? n : null; };
const labelsOf = (x) => (x.labels ?? []).map((l) => String(l?.name ?? l).toLowerCase());

/** gitProbes plus the two probes squash/merge detection needs; a miss is null. */
export function blameProbes(cwd) {
  const run = (args) => { try { return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 }); } catch { return null; } };
  return {
    ...gitProbes(cwd),
    parents: (sha) => { const o = run(["rev-list", "--parents", "-n", "1", sha]); return o == null ? null : o.trim().split(/\s+/).slice(1); },
    revList: (range) => { const o = run(["rev-list", range]); return o == null ? null : o.split("\n").filter(Boolean); },
  };
}

/** forge.yaml `stats.escapes.min_blamed_lines` (nested or dotted key) -> {minBlamedLines}. */
export function parseEscapesConfig(stats) {
  const s = stats && typeof stats === "object" ? stats : {};
  const v = Number(s.escapes?.min_blamed_lines ?? s["escapes.min_blamed_lines"]);
  return { minBlamedLines: Number.isFinite(v) && v >= 1 ? Math.floor(v) : DEFAULT_MIN_BLAMED_LINES };
}
export function readEscapesConfig(cwd = process.cwd()) {
  try { return parseEscapesConfig(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.stats); } catch { return parseEscapesConfig(null); }
}

/** Release (staging -> main), milestone-sync and merge-back PRs: they re-merge other PRs' commits and never take blame. */
export const isCarrier = (p) => /^(staging|release[/-]|milestone[/-]|sync[/-]|merge-back)/i.test(p.headRefName ?? "") || /^(release\b|chore\(release\)|milestone[- ]sync|sync\b|merge (staging|main)\b)/i.test(p.title ?? "");

/** Bug numbers a PR links to: closing references, branch (`issue-N`, trailing `-N`) and title `#N`; only numbers in `bugs` count. */
export function fixLinks(p, bugs) {
  const n = new Set((p.closingIssues ?? p.closingIssuesReferences ?? []).map((i) => Number(i.number)));
  const head = p.headRefName ?? "";
  for (const m of head.matchAll(/(?:^|[/-])issue-(\d+)(?=-|$)/g)) n.add(Number(m[1]));
  const t = /-(\d+)$/.exec(head)?.[1]; if (t) n.add(Number(t));
  for (const m of String(p.title ?? "").matchAll(/(?:^|[^\w/])#(\d+)(?!\d)/g)) n.add(Number(m[1]));
  return [...n].filter((x) => bugs.has(x));
}

const AUTO_FILED = /^(ci[- ]?fail|auto[- ]?filed|forge:auto|prod-incident)/;
const AUTO_FILED_TITLE = /^(\[?ci\]?[: -]*(fail|failure|failed)|ci failure|nightly .*fail|e2e .*fail)/i;
const INVALID = /^(invalid|duplicate|wontfix|not[- ]a[- ]bug|false[- ]positive)$/;
/** Classify a bug issue: null when it is a valid bug, else the excluded class. */
export function excludedClass(i, isGap = () => false) {
  const l = labelsOf(i);
  if (String(i.stateReason ?? "").toUpperCase().replace(/ /g, "_") === "NOT_PLANNED" || l.includes("wontfix")) return "not_planned";
  if (l.some((x) => INVALID.test(x))) return "invalid";
  if (l.some((x) => AUTO_FILED.test(x)) || AUTO_FILED_TITLE.test(i.title ?? "")) return "auto_filed";
  if (isGap(i)) return "gap";
  return null;
}

/** Only source files: not tests, docs, lockfiles or data. */
export const isSourceFile = (f) => !/(^|\/)(tests?|__tests__|docs?|devdocs|fixtures?)\//.test(f) && !/\.(test|spec)\.[cm]?[jt]sx?$/.test(f)
  && !/\.(md|txt|lock|json|ya?ml|svg|png|jpe?g|snap)$/i.test(f) && !/(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/.test(f);

/** Commits a PR merged: a merge commit owns its branch (first-parent exclusive range); anything else is only its own sha (a squash). */
export function commitsOfPr(p, git) {
  if (!p.mergeSha) return [];
  const parents = git.parents(p.mergeSha);
  if (parents && parents.length > 1) return git.revList(`${p.mergeSha}^1..${p.mergeSha}`) ?? [p.mergeSha];
  return [p.mergeSha];
}

/** sha -> earliest non-carrier PR that merged it. Never parses commit subjects. */
export function creditMap(prs, git) {
  const credit = new Map();
  for (const p of [...prs].filter((x) => !isCarrier(x) && x.mergeSha && ms(x.mergedAt) != null).sort((a, b) => ms(a.mergedAt) - ms(b.mergedAt)))
    for (const sha of commitsOfPr(p, git)) if (!credit.has(sha)) credit.set(sha, p.number);
  return credit;
}

/** Blamed lines per credited PR for one fix PR (old-side lines of source files at its merge parent, -w, capped); null when unresolved. */
export function blameFix(fix, git, credit) {
  const ranges = git.oldRanges(fix.mergeSha);
  if (!ranges) return null;
  const lines = new Map(); let left = MAX_LINES_PER_FIX;
  for (const r of ranges) {
    if (left <= 0) break;
    if (!isSourceFile(r.file)) continue;
    const end = Math.min(r.end, r.start + left - 1);
    const shas = git.blame(`${fix.mergeSha}^`, r.file, r.start, end, { w: true, lines: true });
    if (shas == null) continue;
    left -= end - r.start + 1;
    for (const s of shas) { const n = credit.get(s); if (n != null && n !== fix.number) lines.set(n, (lines.get(n) ?? 0) + 1); }
  }
  return lines;
}

/**
 * The report: prs = merged PRs [{number,title,headRefName,mergedAt,mergeSha,additions,deletions,closingIssues}], issues = bug candidates.
 * Windows of windowDays count back from `now`; a PR is eligible only with observeDays full days observed, and only fixes inside
 * that observation window count against it. A window holding any unobserved PR is censored.
 */
export function blameEscapes({ prs, issues, git, now = Date.now(), windowDays = 28, observeDays = 14, minBlamedLines = DEFAULT_MIN_BLAMED_LINES, isBug = () => true, isGap = () => false }) {
  const excluded = { auto_filed: 0, invalid: 0, not_planned: 0, gap: 0 }, bugs = new Set();
  for (const i of issues) { if (!isBug(i)) continue; const c = excludedClass(i, isGap); if (c) excluded[c]++; else bugs.add(i.number); }
  const merged = prs.map((p) => ({ ...p, mergeSha: p.mergeSha ?? p.mergeCommit?.oid ?? null })).filter((p) => ms(p.mergedAt) != null);
  const credit = creditMap(merged, git);
  const fixes = merged.filter((p) => !isCarrier(p) && p.mergeSha && fixLinks(p, bugs).length);
  const culprits = new Map(); // pr -> [{fix, lines, at}]
  let unresolved = 0;
  for (const f of fixes) {
    const lines = blameFix(f, git, credit);
    if (!lines) { unresolved++; continue; }
    for (const [n, c] of lines) { if (!culprits.has(n)) culprits.set(n, []); culprits.get(n).push({ fix: f.number, lines: c, at: ms(f.mergedAt) }); }
  }
  const win = windowDays * DAY, byWin = new Map();
  for (const p of merged.filter((x) => !isCarrier(x))) {
    const t = ms(p.mergedAt), idx = Math.max(0, Math.floor((now - t) / win));
    if (!byWin.has(idx)) byWin.set(idx, { start: new Date(now - (idx + 1) * win).toISOString().slice(0, 10), end: new Date(now - idx * win).toISOString().slice(0, 10), eligible_prs: 0, unobserved_prs: 0, lines: 0, bug_introducing_prs: 0 });
    const w = byWin.get(idx);
    if (t + observeDays * DAY > now) { w.unobserved_prs++; continue; }
    w.eligible_prs++;
    w.lines += Math.min((p.additions ?? 0) + (p.deletions ?? 0), MAX_LINES_PER_PR);
    if ((culprits.get(p.number) ?? []).some((c) => c.lines >= minBlamedLines && c.at > t && c.at <= t + observeDays * DAY)) w.bug_introducing_prs++;
  }
  const windows = [...byWin.entries()].sort((a, b) => a[0] - b[0]).map(([, w]) => ({ start: w.start, end: w.end, eligible_prs: w.eligible_prs, changed_kloc: Math.round(w.lines / 10) / 100,
    bug_introducing_prs: w.bug_introducing_prs, rate_per_10k_lines: w.lines ? Math.round((w.bug_introducing_prs / (w.lines / 10000)) * 100) / 100 : null, censored: w.unobserved_prs > 0, unobserved_prs: w.unobserved_prs }));
  return { window_days: windowDays, observe_days: observeDays, min_blamed_lines: minBlamedLines, fix_prs: fixes.length, fix_prs_unresolved: unresolved, excluded_bugs: excluded, windows };
}

/** R7: the label and the configured precision note printed with the signal. */
export const trendLabel = () => "Blame signal: a relative trend measure (period vs. period), never an absolute bug count.";
export const precisionNote = (min) => `Precision note: hand-validated on agent-written repos, 25% strict / 50% lenient link precision; counting a PR only at >= ${min} blamed lines (stats.escapes.min_blamed_lines) raised strict precision to 53%.`;

export function renderBlame(b) {
  if (!b) return "Blame signal: n/a (no local clone of the repo)\n";
  const ex = Object.entries(b.excluded_bugs).map(([k, n]) => `${k} ${n}`).join(", ");
  const lines = [trendLabel(), precisionNote(b.min_blamed_lines), `bug-fix PRs ${b.fix_prs} (${b.fix_prs_unresolved} unresolved); observation window ${b.observe_days}d per PR, windows of ${b.window_days}d; bugs excluded: ${ex}`];
  for (const w of b.windows) lines.push(`  ${w.start}..${w.end}: eligible PRs ${w.eligible_prs}, ${w.changed_kloc} kLOC, bug-introducing ${w.bug_introducing_prs}, ${w.rate_per_10k_lines ?? "n/a"} per 10k lines${w.censored ? " (censored)" : ""}`);
  return `${lines.join("\n")}\n`;
}
