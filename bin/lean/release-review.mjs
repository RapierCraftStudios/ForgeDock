// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Review and fix steps of `forgedock release` (#5208 part 2, #5212). `reviewStep` runs the staging panel the way an operator
 * session would (commands/review-pr-staging.md) but as one job: pre-dispatch, one isolated runner session per brief plus the
 * spec-owned panel, the /test-gate output, a head check (a moved head is a `--delta` pass, never a finalize), finalize with
 * one re-ask of reviewers whose findings block is missing, filing, NOTEs in the PR body, then `--summary`. `fixStep` starts a
 * fix lane per blocking finding on the staging branch and re-reviews the delta, bounded like lanes. Every effect goes through
 * a seam (`ctx.io.review`, default `realSeam`) so the steps are unit-tested without gh, git or a model.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir, homedir, cpus } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runHostPreflight } from "./release-preflight.mjs";
import { lowerPriority } from "./hostload.mjs";
import { reviewStagingJson, reviewStagingIo, CI_EXCLUDED_CHECKS } from "../review-staging.mjs";
import { pickFixes, recut, revertLast, recordReleasePr, forwardPorts } from "./release-snapshot.mjs";
import { autoPick } from "./release-pick.mjs";
import { planFiling, overflowNotes, trailingSelfFiling, DEFAULT_NONBLOCKING_BUDGET } from "./release-subcritical.mjs";
import { parseFixConfig, collectFindings, blockingOf, compileBrief, roundsAt, recordRound, secondPush, secondPushOf, holdForOwner, jobsToRerun, inputHash, deferredOf } from "./release-fixloop.mjs";
import { laneEnv } from "./release-credentials.mjs";
import { ciGreenWait, addTiming, blockSetOf } from "./release-cigreen.mjs";
import { resolveTarget, checkTargets, targetArgs, HOOK_STUCK_MS } from "./release-target.mjs";

/** Delta passes after a head move: past it the job blocks for the manual path. Fix rounds are `ci.fix.max_rounds` (release-fixloop.mjs, default 1, #5567). */
export const MAX_DELTA_PASSES = 2;
/** #6601: a panel where no reviewer completed (backend or usage failure) is dispatched again this many times before it counts as a failure. */
export const EMPTY_PANEL_RETRIES = 2;
const REVIEW_MS = 45 * 60_000, LANE_MS = 3 * 60 * 60_000;
const CI_WAIT_MS = 10 * 60_000, CI_POLL_MS = 60_000; // #5779: bounded fail-late CI wait of the fix step
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const DEFAULT_BLOCK = new Set(["CRITICAL", "HIGH"]);
/** Default policy (no off switch): a finding blocks only when CONFIRMED and at or above the blocking severity (default HIGH; forge.yaml release.block_severity tightens or loosens it). Everything else is filed for the next release. */
const isBlocking = (item, st, set) => set.has(String(item.severity ?? "").toUpperCase()) && (!Array.isArray(st.confirmedIds) || st.confirmedIds.includes(item.id));
const MANUAL = "use the manual path: forgedock review-staging <PR> (commands/review-pr-staging.md)";
const blocked = (why) => ({ blocked: true, reason: `${why}; ${MANUAL}` });

/**
 * scripts/issue-create.sh (programmatic mode) refuses a body file without exactly one `FORGE:BODY-INTEGRITY` marker, so a
 * finding body gets one appended unless it already carries exactly one. The id is reduced to the marker's allowed chars.
 */
export function withIntegrityMarker(body, id) {
  const text = String(body ?? "");
  const n = (text.match(/<!-- FORGE:BODY-INTEGRITY:[^>]+ -->/g) ?? []).length;
  if (n === 1) return text;
  const clean = text.replace(/<!-- FORGE:BODY-INTEGRITY:[^>]+ -->\n?/g, "").trimEnd();
  const tag = String(id ?? "finding").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "finding";
  return `${clean}\n\n<!-- FORGE:BODY-INTEGRITY:${tag} -->\n`;
}

/** Reviewers whose prompts are prose in the spec (not briefed by the pre-dispatch): marker domain -> spec phase. */
export const SPEC_PANEL = [
  { domain: "material-change", phase: "Phase 2 (material-change)" },
  { domain: "bug-hunter-general", phase: "Phase 3 (bug hunters)" },
  { domain: "code-quality", phase: "Phase 4 (code-quality)" },
  { domain: "regression-risk", phase: "Phase 6 (regression-risk)" },
];

const specPrompt = (p, m, def) => [
  `You are the ${p.domain} reviewer of the staging -> ${def} release review of PR #${m.pr}, head ${m.headSha}.`,
  `Read commands/review-pr-staging.md, ${p.phase}, and do exactly what that phase asks for this PR (bundle PRs: ${(m.bundle ?? []).join(" ") || "none"}; scope mode ${m.scopeMode}; the scope lists are in ${m.pr}_scope.json next to ${m.contextFile}).`,
  `Post your own comment on the PR with \`gh pr comment\`: it starts with \`<!-- FORGE:REVIEW-AGENT:${p.domain} -->\`, then the line \`Reviewed-SHA: ${m.headSha}\`, and ends with the structured findings block (REVIEW-FINDINGS-START/END, FINDING markers; an empty block when nothing is found).`,
  "Read-only git rule: never checkout, switch, reset, stash or merge in the shared checkout.",
].join("\n\n");

/** `Reviewers` named by a finalize stop: delivery (`missing findings comment(s) for: a b`) or extract (`no structured findings block from: a, b.`). */
export function missingReviewers(lines) {
  const t = (lines ?? []).join("\n");
  const m = /missing findings comment\(s\) for:\s*([^\n]+)/.exec(t) ?? /no structured findings block from:\s*([^\n]+?)\.?(?:\s+Re-dispatch|\n|$)/.exec(t);
  return m ? m[1].split(/[\s,]+/).filter((d) => /^[a-z0-9-]+$/.test(d)) : [];
}
/** A reviewer session's failure as one line: exit status and the last lines of what it said. */
const sessionFailure = (e) => {
  const out = String(e?.stderr || e?.message || e || "").trim().split("\n").slice(-3).join(" | ").slice(0, 300);
  return `exit ${e?.code ?? e?.status ?? e?.exitCode ?? "?"}: ${out}`;
};
const failureNote = (failures) => (failures.size ? `; session failures: ${[...failures].map(([d, f]) => `${d} (${f})`).join("; ")}` : "");
const headMoved = (lines) => /head moved since/.test((lines ?? []).join("\n"));

/** #5516: commands/test-gate.md missing-config guard output, verbatim markers (consumed by review-staging-post.sh test-gate). */
export const TEST_GATE_SKIP_NO_TESTS = "ADVISORY: verification.integration_tests is not configured in forge.yaml.\nNo tests to run. Emitting SKIP verdict.\n<!-- FORGE:TEST_GATE:SKIP|reason=no-tests-configured -->\n<!-- FORGE:TEST_GATE:RESULT=SKIP -->\n";
/** #5516: the gate session's prompt names the exact Skill to invoke (prefixed on a plugin install). */
export const testGatePrompt = (skill, bundle, def, target = null) =>
  `Invoke the Skill "${skill}" with args: --prs "${(bundle ?? []).join(" ")}" --base ${def}${targetArgs(target)}\n\nPrint the complete gate output, ending with its FORGE:TEST_GATE:RESULT= marker. If the Skill cannot be invoked, say so and print no marker.`;
/** #5516: count of `verification.integration_tests` entries in forge.yaml text; null when it cannot be read (the gate session then runs). */
export function integrationTestCount(raw) {
  const lines = String(raw ?? "").split("\n");
  const v = lines.findIndex((l) => /^verification:\s*(#.*)?$/.test(l));
  if (v < 0) return 0;
  let n = null;
  for (let i = v + 1; i < lines.length && !/^\S/.test(lines[i]); i++) {
    const m = /^(\s+)integration_tests:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const inline = m[2].replace(/#.*$/, "").trim();
    if (inline === "[]" || inline === "null" || inline === "~") return 0;
    if (inline) return null; // a flow sequence or anchor: not parsed here
    n = 0;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (!l.trim() || /^\s*#/.test(l)) continue;
      const ind = /^(\s*)/.exec(l)[1].length;
      if (ind <= m[1].length && !/^\s*-/.test(l)) break;
      if (ind < m[1].length) break;
      if (/^\s*-\s/.test(l) && ind <= m[1].length + 2) n++;
    }
    return n;
  }
  return n ?? 0;
}
/** #5516: `forgedock:<name>` when ForgeDock is installed as a Claude Code plugin under `configDir`, else the bare name. */
export function resolveSkillName(name, { configDir, read = (p) => readFileSync(p, "utf8") } = {}) {
  try { return /"forgedock(@[^"]*)?"\s*:/.test(read(join(configDir, "plugins", "installed_plugins.json"))) ? `forgedock:${name}` : name; } catch { return name; }
}

/** #6098: default reviewer fan-out on this host: max(4, cores / 2). Reviewers wait on the model API, not the CPU; 2 at a time made an 11-reviewer panel 6 serial waves. */
export const defaultReviewParallel = (cores = cpus().length || 1) => Math.max(4, Math.floor(cores / 2));
/**
 * #6850: the body of a filed review finding: the finding's own text (evidence, failure scenario, fix) under `## Problem`, so a lane
 * picking the issue up never starts blind and scripts/issue-create.sh has no section to fill with placeholders.
 */
export function buildFindingBody(item, pr) {
  if (typeof item?.body === "string" && item.body.trim()) return item.body;
  const meta = [["id", item?.id], ["severity", item?.severity], ["confidence", item?.confidence], ["location", item?.loc ?? (item?.file ? `${item.file}${item.line ? `:${item.line}` : ""}` : null)], ["agent", item?.agent], ["priority", item?.priority]]
    .filter(([, v]) => v != null && v !== "").map(([k, v]) => `- **${k}**: ${v}`);
  const text = String(item?.text ?? "").trim();
  const scen = item?.scenario && !["unknown", "absent", "present"].includes(item.scenario) ? `\n\n**Failure scenario**: ${item.scenario}` : "";
  const problem = text || `The staging review of PR #${pr} reported this finding without further prose; see the review comments on PR #${pr} (${item?.id ?? "finding"}).`;
  return [`Found by the staging review of PR #${pr}.`, "", ...meta, "", "## Problem", "", `${problem}${scen}`, "", "## Affected Files", "", item?.file ? `- \`${item.file}\`${item.line ? ` (line ${item.line})` : ""}` : "See the location above.", "", "## Acceptance Criteria", "", `- [ ] The defect described above is fixed and covered by a test (finding ${item?.id ?? ""}).`].join("\n");
}

/** #6850: a stopped step's reason: the last line (the reason) first and whole, the line before it clipped, so a long echo cannot push the reason out. */
export function reviewStopReason(lines) {
  const ls = (lines ?? []).map((l) => String(l).trim()).filter(Boolean);
  if (!ls.length) return "no output";
  const last = ls[ls.length - 1].slice(0, 300);
  return ls.length > 1 ? `${last} | after: ${ls[ls.length - 2].slice(0, 120)}` : last;
}

/** #6098: forge.yaml `review.max_parallel` (a positive integer) read from raw text; null when absent or invalid. */
export function reviewMaxParallel(raw) {
  const lines = String(raw ?? "").split("\n");
  const at = lines.findIndex((l) => /^review:\s*(#.*)?$/.test(l));
  if (at < 0) return null;
  for (let i = at + 1; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim() || /^\s*#/.test(l)) continue;
    if (/^\S/.test(l)) break;
    const m = /^\s+max_parallel:\s*["']?(\d+)["']?\s*(#.*)?$/.exec(l);
    if (m) return Number(m[1]) > 0 ? Number(m[1]) : null;
  }
  return null;
}
/** #6098: run `fn` over `items` with at most `cap` in flight; the rest queue. Results keep the input order; a rejection rejects the batch. */
export async function mapLimit(items, cap, fn) {
  const n = Math.max(1, Math.floor(Number(cap)) || 1), out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { for (;;) { const i = next++; if (i >= items.length) return; out[i] = await fn(items[i], i); } }));
  return out;
}

/** One review round at the current head: dispatch, test gate, head check, finalize. @returns {{moved: string}|{fail}|{ok}} */
async function reviewRound({ seam, pr, def, delta, config = null }) {
  const pre = await seam.pre({ pr, delta });
  const m = pre.data;
  if (pre.code !== 0 || !m?.headSha) return { fail: `the pre-dispatch stopped (exit ${pre.code}): ${reviewStopReason(pre.lines)}` };
  m.pr ??= pr;
  // A delta pass credits the spec panel from the earlier pass: only the briefs the delta touches are dispatched.
  const agents = [
    ...m.briefs.map((b) => ({ domain: b.domain, prompt: () => seam.readFile(b.path) })),
    ...(m.delta ? [] : SPEC_PANEL.map((p) => ({ domain: p.domain, prompt: () => specPrompt(p, m, def) }))),
  ];
  const prompts = new Map(agents.map((a) => [a.domain, a.prompt()]));
  seam.markLaunched(m.launchedFile, agents.map((a) => a.domain), m.headSha);
  const send = (domain, note = "") => seam.runAgent({ role: `release-review-${domain}`, issue: pr, prompt: note ? `${prompts.get(domain)}\n\n${note}` : prompts.get(domain) });
  const failures = new Map();
  const attempt = (domain, note) => send(domain, note).catch((e) => { failures.set(domain, sessionFailure(e)); return null; });
  const cap = Math.max(1, Math.floor(Number(seam.maxParallel?.()) || 0)) || defaultReviewParallel(); // #6098: queue beyond the cap, never every reviewer at once
  await mapLimit(agents, cap, (a) => attempt(a.domain));
  // #6601: every reviewer session threw (no reviewer completed): the backend failed, not the code. Dispatch the panel again, never a block verdict.
  for (let i = 0; i < EMPTY_PANEL_RETRIES && agents.length && failures.size >= agents.length; i++) {
    failures.clear();
    await mapLimit(agents, cap, (a) => attempt(a.domain));
  }
  // #5516: the missing-config guard of commands/test-gate.md is deterministic, so no session decides it; otherwise the gate
  // session gets a full tool set (Skill, Task, Bash) and the resolved skill name, never a bare `/test-gate`.
  const plan = await seam.testGatePlan();
  // #6831: the gate verifies the release head (and the release-candidate deployment of it when `verify.deploy` is declared), never the moving staging.
  let target = null;
  if (plan.clusters !== 0) {
    target = await resolveTarget({ config, sha: m.headSha, run: (cmd, o) => (seam.runHook ? seam.runHook(cmd, o) : Promise.reject(new Error("no hook runner"))) });
    if (target.error) return { fail: `the release verification target could not be resolved: ${target.error}` };
  }
  const gate = plan.clusters === 0 ? { text: TEST_GATE_SKIP_NO_TESTS }
    : await seam.runAgent({ role: "release-test-gate", issue: pr, fullSession: true, prompt: testGatePrompt(plan.skill, m.bundle, def, target) });
  const tc = target ? checkTargets({ text: gate?.text ?? "", target }) : null;
  if (tc && !tc.ok) return { fail: `release verification did not run against the release head: ${tc.reasons.join("; ")}` };
  const gateFile = seam.saveTestGate(pr, gate?.text ?? "");

  // The head moved while the panel ran: finalize would refuse, and must never run at the moved head. Delta from what was reviewed.
  if ((await seam.headOf(pr)) !== m.headSha) return { moved: m.headSha };
  let fin = await seam.finalize({ pr, testGateOutput: gateFile });
  if (fin.code !== 0 || !fin.data) {
    if (headMoved(fin.lines)) return { moved: m.headSha };
    const missing = missingReviewers(fin.lines).filter((d) => prompts.has(d));
    if (!missing.length) return { fail: `finalize stopped (exit ${fin.code}): ${reviewStopReason(fin.lines)}${failureNote(failures)}` };
    // once: the same brief with the note the spec prescribes; a second miss is a degraded panel. #6601: no reviewer delivered at all = a backend failure, re-asked up to EMPTY_PANEL_RETRIES more times.
    const reask = (d) => attempt(d, "structured findings block required: post your findings comment again, ending with the REVIEW-FINDINGS-START/END block.");
    await mapLimit(missing, cap, reask);
    fin = await seam.finalize({ pr, testGateOutput: gateFile });
    for (let i = 0; i < EMPTY_PANEL_RETRIES && (fin.code !== 0 || !fin.data) && !headMoved(fin.lines); i++) {
      const again = missingReviewers(fin.lines).filter((d) => prompts.has(d));
      if (again.length < prompts.size) break;
      await mapLimit(again, cap, reask);
      fin = await seam.finalize({ pr, testGateOutput: gateFile });
    }
    if (fin.code !== 0 || !fin.data) {
      if (headMoved(fin.lines)) return { moved: m.headSha };
      return { fail: `reviewer findings block still missing after one re-ask (${missing.join(", ")}): degraded panel${failureNote(failures)}` };
    }
  }
  // #5567: guard failures of this round (a failed test gate), collected into the fix record next to jobs and findings
  const guards = /FORGE:TEST_GATE:RESULT=FAIL/.test(gate?.text ?? "") ? [{ name: "test-gate", why: "the release test gate reported FAIL" }] : [];
  return { ok: { ...fin.data, guards: [...(fin.data.guards ?? []), ...guards], ...(target ? { verifyTarget: { sha: target.sha, url: target.url, source: target.source, checks: tc.targets } } : {}) } };
}

/** The whole review of PR `pr`: rounds until one finalizes at its own head. @returns the step result or `{blocked}`. */
async function runReview({ seam, pr, def, delta = null, green = null, blockSet = DEFAULT_BLOCK, maxDelta = 0, filing = null, config = null }) {
  let st = null;
  for (let pass = 0; ; pass++) {
    const r = await reviewRound({ seam, pr, def, delta, config });
    if (r.fail) return blocked(r.fail);
    if (r.ok) { st = r.ok; break; }
    // Default flow: ONE review pass on the green head. A head that moves under the review is not reviewed again in place: re-run the release (ci-green re-checks the new head).
    if (!maxDelta) return blocked(`head of #${pr} moved during the review (${String(r.moved).slice(0, 7)} -> ${String(await seam.headOf(pr)).slice(0, 7)}); re-run the release: ci-green re-checks the new head, then one review pass`);
    if (pass >= maxDelta) return blocked(`head of #${pr} kept moving during the review (${maxDelta} delta passes)`);
    delta = r.moved;
    if (green) { const g = await green(); if (g?.blocked) return g; } // a head move goes back through ci-green before the delta review
  }
  const filed = [], blocking = [];
  // #6443 (NORTHSTAR rule 1): blocking findings always file; non-blocking ones get a per-release budget, and none file while the repo's
  // trailing m is at or over the critical point. Overflow is listed as a PR note (never dropped). No `filing` = file everything (as before).
  const items = st.toFile ?? [];
  const blockingItem = (i) => isBlocking(i, st, blockSet);
  let plan = { file: items, overflow: [] }, guard = null;
  if (filing) {
    if (filing.guard && items.some((i) => !blockingItem(i))) {
      try { guard = await filing.guard(); } catch (e) { guard = { error: String(e?.message ?? e).split("\n")[0] }; }
    }
    plan = planFiling({ items, isBlocking: blockingItem, budget: filing.budget, halted: Boolean(guard?.halt) });
  }
  for (const item of plan.file) {
    const n = await seam.fileIssue({ item, pr, head: st.head });
    if (!n) return blocked(`could not file the finding "${item.title ?? item.id}"`);
    filed.push(n);
    if (blockingItem(item)) blocking.push(n);
    // charged per filed issue (review SPEC-3 on #6444): a later filing failure or a crash mid-pass never forgets what was already filed
    if (plan.charged?.has(item)) filing?.onFiled?.(1);
  }
  const capNotes = overflowNotes(plan.overflow, { halted: Boolean(guard?.halt), guard, budget: filing?.configured ?? filing?.budget });
  if ((st.notes ?? []).length || capNotes.length) await seam.addNotes(pr, [...(st.notes ?? []), ...capNotes]);
  const sum = await seam.summary({ pr, filed });
  if (!sum.data) return blocked(`the gate summary was not posted (exit ${sum.code}): ${reviewStopReason(sum.lines)}`);
  // #6850: every finding the review raised is filed or recorded here with the reason it was not
  const halted = Boolean(guard?.halt);
  const dropped = [
    ...plan.overflow.map((i) => ({ id: i.id ?? null, title: i.title ?? null, severity: i.severity ?? null, reason: halted ? "self-filing halted (trailing m >= 1)" : `over the release self-filing budget (release.max_filed_nonblocking: ${filing?.configured ?? filing?.budget})` })),
    ...(st.skipped ?? []).map((i) => ({ id: i.id ?? null, title: i.title ?? null, severity: i.severity ?? null, reason: i.action === "skip-dedup" && i.dedup_of ? `skip-dedup: duplicate of #${i.dedup_of}` : String(i.action ?? "skipped") })),
  ];
  return { dropped, pr, head: st.head, verdict: sum.data.verdict, marker: sum.data.marker, ciFailing: sum.data.ciFailing, ciCancelOnly: Boolean(sum.data.ciCancelOnly), ciPendingOnly: Boolean(sum.data.ciPendingOnly), filed, blocking, items: plan.file.map((i) => ({ ...i, blocking: blockingItem(i), filed: true })), notFiled: plan.overflow.length, selfFiling: guard, guards: st.guards ?? [], delta: st.delta?.from ?? null, ...(st.verifyTarget ? { verifyTarget: st.verifyTarget } : {}) }; // #6831: the sha/URL each check ran against
}

/**
 * Review step: ONE review pass on a head whose required checks are green (the v1.0 contract, commands/review-pr-staging.md at dcfb86bf).
 * Every finding is filed (Phase 7) and nothing the review finds is fixed in the release PR. The `release.review_fixes` knob (default
 * off) restores the #5212 delta passes. @returns {{pr, head, verdict, marker, filed, blocking}|{blocked: true, reason: string}}
 */
/** #6601: fix forward on a blocking finding (default); `release.fix_forward: false` restores the stop-and-queue verdict. */
const fixForwardOn = (ctx) => ctx.config?.fixForward !== false;
export const seamOf = (ctx) => ctx.io.review ?? (ctx.seam ??= realSeam(ctx));
/**
 * #6443: the release self-filing bounds: the budget (release.max_filed_nonblocking, default 1) is per RELEASE, so every review pass of
 * this release (default, legacy delta, second round) shares it through `state.selfFilingUsed`; the m guard is on unless
 * `self_filing_guard: off` or the seam has no measurement.
 */
export function filingOf(ctx, seam) {
  const config = ctx?.config;
  const configured = Number.isInteger(config?.maxFiledNonBlocking) ? config.maxFiledNonBlocking : DEFAULT_NONBLOCKING_BUDGET;
  const used = Number(ctx?.state?.selfFilingUsed ?? 0) || 0;
  const guard = config?.selfFilingGuard === false || typeof seam?.selfFiling !== "function" ? null : () => seam.selfFiling();
  const onFiled = (n) => { if (!n || !ctx?.state) return; ctx.state.selfFilingUsed = (Number(ctx.state.selfFilingUsed ?? 0) || 0) + n; ctx.save?.(); };
  return { budget: Math.max(0, configured - used), configured, guard, onFiled };
}
export async function reviewStep(ctx) {
  const pr = ctx.state?.steps?.["release-pr"]?.result?.pr;
  if (!pr) return blocked("no release PR recorded by the release-pr step");
  const g = await ciGreenWait(ctx, pr); // cheap when already green; covers a head that moved since the ci-green step (a resume)
  if (g.blocked) return g;
  const legacy = Boolean(ctx.config?.reviewFixes);
  const seam = seamOf(ctx);
  // #6601: a head that already carries a review verdict is never reviewed again in full.
  const prior = ctx.state?.steps?.review?.result;
  if (prior?.pr === pr && prior.marker && prior.head && prior.head === (await seam.headOf(pr))) return prior;
  const filing = filingOf(ctx, seam);
  // #6830: after a cherry-pick of a blocker fix only the pick is reviewed: one delta review from the head the last review covered.
  const picked = ctx.state?.pick;
  const delta = picked?.from ?? null; // no reviewed head to start from (null): a full review
  const res = await timedReview(ctx, () => runReview({ seam, pr, def: ctx.def, delta, green: () => ciGreenWait(ctx, pr), blockSet: blockSetOf(ctx.config), maxDelta: legacy || fixForwardOn(ctx) ? MAX_DELTA_PASSES : 0, filing, config: ctx.config }));
  if (res.dropped?.length && ctx.state) { ctx.state.reviewDrops = [...(ctx.state.reviewDrops ?? []).filter((d) => d.head !== res.head), ...res.dropped.map((d) => ({ ...d, head: res.head }))]; ctx.save?.(); }
  if (picked && !res.blocked) { ctx.state.pickReviewed = { ...picked, reviewedHead: res.head }; delete ctx.state.pick; ctx.save?.(); }
  return res;
}
/** Review minutes and passes of this release go to `state.timing` (read by release status and the ledger). */
async function timedReview(ctx, fn) {
  const t0 = Date.now();
  try { return await fn(); } finally { addTiming(ctx, "review_min", Date.now() - t0); addTiming(ctx, "review_passes", 1, { raw: true }); }
}

/** Re-read the gate summary into the review result (after a rerun or a re-summarise). */
async function resummarise(ctx, seam, r) {
  const sum = await seam.summary({ pr: r.pr, filed: r.filed ?? [] });
  if (!sum.data) return { err: `the gate summary was not posted (exit ${sum.code}) after rerunning the checks of #${r.pr}` };
  const next = { ...r, verdict: sum.data.verdict, marker: sum.data.marker, ciFailing: sum.data.ciFailing, ciCancelOnly: Boolean(sum.data.ciCancelOnly), ciPendingOnly: Boolean(sum.data.ciPendingOnly) };
  ctx.state.steps.review = { ...ctx.state.steps.review, result: next };
  ctx.save();
  return { r: next };
}

/**
 * The round budget (`ci.fix.max_rounds`) is spent and the head is still not GATE_PASS. The only second push is a mechanical revert of
 * the fix commit or an infra-flake rerun, once; anything else is HELD with an owner ask (#5567, no LLM adjudication).
 * @returns {{r}|{blocked}}
 */
async function secondRound(ctx, seam, r, cfg) {
  const rec = collectFindings({ head: r.head, jobs: await seam.failedJobs({ pr: r.pr, head: r.head }), findings: r.items ?? [], guards: r.guards ?? [] });
  const rounds = roundsAt(ctx.state, r.head);
  const failedBefore = ctx.state.fixloop?.heads?.[r.head]?.failedBefore ?? null;
  const d = secondPush({ rec, failedBefore, lastPush: secondPushOf(ctx.state, r.head), maxRounds: cfg.maxRounds, rounds });
  if (d.action === "hold") return holdForOwner(ctx, `${d.ask}`);
  if (d.action === "rerun") {
    const out = await ctx.rerunInfra?.({ head: r.head });
    if (!out?.reran?.length) return holdForOwner(ctx, `Owner: only infra flakes remain on #${r.pr} but no rerun was possible (${(out?.skipped ?? []).map((x) => x.why).join("; ") || "no rerun seam"}).`);
    recordRound(ctx.state, { from: r.head, to: r.head, kind: "rerun" });
    ctx.save();
    const s = await resummarise(ctx, seam, r);
    return s.err ? blocked(s.err) : { r: s.r };
  }
  if (ctx.config?.mode !== "snapshot") return holdForOwner(ctx, `Owner: the fix regressed ${rec.ci.map((j) => j.name).join(", ")} on #${r.pr}; a mechanical revert needs release.mode: snapshot.`);
  const rev = await revertLast(ctx);
  if (rev.err) return holdForOwner(ctx, `Owner: the mechanical revert of the fix on #${r.pr} failed: ${rev.err}`);
  const head = await seam.headOf(r.pr);
  recordRound(ctx.state, { from: r.head, to: head, kind: "revert", failedBefore: rec.ci.map((j) => j.name) });
  ctx.save();
  const next = await runReview({ seam, pr: r.pr, def: ctx.def, delta: r.head, maxDelta: MAX_DELTA_PASSES, filing: filingOf(ctx, seam), config: ctx.config });
  if (next.blocked) return next;
  ctx.state.steps.review = { ...ctx.state.steps.review, result: next };
  ctx.save();
  return { r: next };
}

/**
 * One fix round on release PR `r.pr`: collect every failed CI job, blocking finding and guard on `r.head`, compile one brief, file one fix
 * issue, run one lane, bring the fix onto the release branch and record the head move. No review here: the caller sends the new head back
 * through ci-green and then ONE delta review. @returns {{head, rec}|{blocked: true, reason}}
 */
export async function fixRound(ctx, seam, r) {
  const cfg = parseFixConfig(ctx.config?.fix);
  // #5779: with blocking findings in hand the fix round starts now (completed runs go into the brief); else the wait is bounded
  const seen = r.ciFailing > 0 ? await seam.failedJobs({ pr: r.pr, head: r.head, wait: !r.blocking?.length }) : [];
  // #6013: failures the staging-health gate named earlier ride along in the same brief, so all fixes are dispatched together.
  const known = (ctx.state.knownFailures ?? []).filter((k) => !seen.some((j) => j.name === k.name)).map((k) => ({ name: k.name, conclusion: "failure", log: `failed on staging (${k.cause})` }));
  const jobs = Object.assign([...seen, ...known], { pending: seen.pending });
  const rec = collectFindings({ head: r.head, jobs, findings: r.items ?? [], guards: r.guards ?? [] });
  const b = blockingOf(rec);
  if (!b.ci.length && !b.review.length && !b.guards.length && !r.blocking?.length && jobs.pending?.length) return blocked(`required checks of #${r.pr} still running (${jobs.pending.join(", ")}), with no failure to fix yet; re-run the release once CI finishes`);
  if (!b.ci.length && !b.review.length && !b.guards.length && !r.blocking?.length && !(r.ciFailing > 0)) return blocked(`${r.verdict} (${r.marker}) on #${r.pr} at ${String(r.head).slice(0, 7)} with neither a blocking finding nor red CI to fix: nothing is pending or failing, so the gate summary names the actual blocker; read it and re-run the release`);
  const hashesNow = Object.fromEntries(rec.ci.map((j) => [j.name, j.inputHash ?? inputHash(j.name, r.head)]));
  const brief = compileBrief(rec, { commands: ctx.config?.preflight ? [ctx.config.preflight.command] : [], rerunChecks: jobsToRerun(hashesNow, ctx.state.fixloop?.hashes ?? {}) });
  // Non-blocking and out-of-wave findings become next-plan issues, once per head; they are never part of the fix and never merged after READY (I16).
  const fl = (ctx.state.fixloop ??= { heads: {} });
  fl.hashes = hashesNow;
  if (!fl.deferred?.includes(r.head)) {
    const later = deferredOf(rec).filter((x) => !x.filed); // review findings are already filed for the next release by the review round
    if (later.length) await seam.fileDeferred?.({ pr: r.pr, head: r.head, items: later });
    fl.deferred = [...(fl.deferred ?? []), r.head];
    ctx.save();
  }
  // One issue carries the whole brief (blocking findings stay filed as their own issues and are referenced); its lane is the one fix lane.
  const issue = await seam.fileFixIssue({ pr: r.pr, head: r.head, brief, blocking: r.blocking ?? [] });
  if (!issue) return blocked(`could not file the fix issue for #${r.pr}`);
  // A resume after the fix already merged (by this job or by an intake lane): its lane would end invalid on a closed issue.
  const ended = fl.lanes?.[r.head];
  // `release.fix_branch: release`: the fix lane works in a worktree of release/<id> and its reviewed PR merges into release/<id>; the merge is
  // recorded as a `release-pr` pick and forward-ported to staging. Staging keeps taking lane merges the whole time.
  const onRelease = ctx.config?.mode === "snapshot" && ctx.config?.fixBranch === "release" && !!ctx.state.release;
  if (onRelease && ended?.issue === issue && ended.pr && ended.terminalReason === "merged") { /* resume after the lane merged: record below */ }
  else if (!(await seam.issueMerged?.(issue, { base: onRelease ? ctx.state.release.branch : ctx.staging }))) {
    // #6620: a lane that already ended for this head is not dispatched again on resume
    if (ended?.issue === issue && ended.terminalReason !== "merged") return blocked(`fix lane for #${issue} ended ${ended.terminalReason}`);
    const lane = await seam.runLane({ issue, lane: onRelease ? ctx.state.release.branch : ctx.staging, ...(onRelease ? { override: true } : {}) });
    (fl.lanes ??= {})[r.head] = { issue, terminalReason: lane?.terminalReason ?? "without a result", ...(lane?.pr ?? lane?.mergedTo?.pr ? { pr: Number(lane.pr ?? lane.mergedTo.pr) } : {}) };
    ctx.save();
    // #6620: invalid/already-fixed with the fix on staging (a hand-merged PR) counts as merged
    const onStaging = ["invalid", "already-fixed"].includes(lane?.terminalReason) && (await seam.issueMerged?.(issue, { base: ctx.staging }));
    if (lane?.terminalReason !== "merged" && !onStaging) return blocked(`fix lane for #${issue} ended ${lane?.terminalReason ?? "without a result"}`);
  }
  // Snapshot mode (#5276): the fixes are merged on staging; bring exactly those onto release/<id> (or recut it) before the delta review.
  if (onRelease) {
    const pr = fl.lanes?.[r.head]?.pr ?? (await seam.mergedFixPr?.(issue, { base: ctx.state.release.branch }));
    if (!pr) return blocked(`fix lane for #${issue} merged, but no merged PR into ${ctx.state.release.branch} was found to record`);
    const got = await recordReleasePr(ctx, { pr });
    if (got.err) return blocked(got.err);
    await forwardPorts(ctx); // never blocks the release: a conflict is filed and flagged on the release PR
  } else if (ctx.config?.mode === "snapshot") {
    // #6829: the release branch is pinned; `fix_mode: recut` no longer moves it to staging, it picks the fixes and takes only a default-branch p0 (main-sync).
    const moved = await pickFixes(ctx, { issues: [issue, ...(r.blocking ?? [])] });
    if (moved.err) return blocked(moved.err);
    if (ctx.config.fixMode === "recut") { const m = await recut(ctx); if (m.err) return blocked(m.err); }
  }
  // The host preflight re-runs on the head the fixes produced, before the delta review (the draft PR has no Actions CI yet, #5277).
  const head = await seam.headOf(r.pr);
  if (ctx.config?.preflight) {
    const pf = await runHostPreflight(ctx, { head, pr: r.pr });
    if (!pf.ok && pf.blocking) return blocked(`host preflight failed at ${pf.head} after the fix round (release-blocker #${pf.issue})`);
  }
  recordRound(ctx.state, { from: r.head, to: head, failedBefore: rec.ci.map((j) => j.name) });
  ctx.save();
  addTiming(ctx, "fix_rounds", Object.values(ctx.state.fixloop?.heads ?? {}).filter((h) => !h.second).length, { set: true });
  return { head, rec };
}

/**
 * Verdict step (default flow, the v1.0 contract at dcfb86bf): GATE_PASS passes. A CONFIRMED CRITICAL/HIGH blocker (or a failed guard)
 * STOPS the release: no fix lane, no delta pass. The blocker issues are queued into the repo's open orchestrate batch, the release PR is
 * closed with the verdict, and the next release starts fresh once they merge (the open-finding gate enforces that). Everything else the
 * review found is already filed for later. The `release.review_fixes` knob (default off) restores the #5212 fix lanes below.
 */
export async function fixStep(ctx) {
  const r = ctx.state?.steps?.review?.result;
  if (!r?.pr) return blocked("no review result recorded by the review step");
  // #6830: a blocker whose fix PR merged into staging is cherry-picked onto the pinned release branch (delta review of the pick only); the job
  // re-runs from ci-green. The first visit only records the blockers (their fix cannot be merged yet); a resume looks for merged fixes.
  if (ctx.state.release && r.marker !== "FORGE:GATE_PASS") {
    const blockers = [...new Set([...(ctx.state.blockersSeen ?? []), ...(ctx.state.reviewBlocked?.blockers ?? []), ...(r.blocking ?? [])])];
    if (ctx.state.blockersSeen?.length) {
      const auto = await autoPick(ctx, blockers);
      if (auto?.blocked) return blocked(auto.reason);
      if (auto?.rewound) return { rewound: true, reason: `picked ${auto.picked.map((n) => `#${n}`).join(" ")} onto ${ctx.state.release.branch}` };
    } else if (blockers.length) { ctx.state.blockersSeen = blockers; ctx.save?.(); }
  }
  if (ctx.config?.reviewFixes) return legacyFixStep(ctx);
  const seam = seamOf(ctx);
  if (ctx.state.reviewBlocked?.head === r.head) return { blocked: true, reason: ctx.state.reviewBlocked.reason }; // a resume of a stopped release says the same thing, queues nothing twice
  let res = r;
  // #5912: a CI-only gap at an unmoved head is re-summarised once, so CI that finished green since posts GATE_PASS.
  if (res.marker !== "FORGE:GATE_PASS" && !res.blocking?.length && !res.guards?.length && (res.ciPendingOnly || res.ciCancelOnly || !(res.ciFailing > 0)) && (await seam.headOf(res.pr)) === res.head) {
    const s = await resummarise(ctx, seam, res);
    if (s.err) return blocked(s.err);
    res = s.r;
  }
  if (res.marker === "FORGE:GATE_PASS" && ctx.state.release && ctx.state.blockersSeen?.length) { // #6877: a blocker the picks did not fix is still open: a delta review cannot pass it
    const auto = await autoPick(ctx, ctx.state.blockersSeen);
    if (auto?.blocked) return blocked(auto.reason);
    if (auto?.rewound) return { rewound: true, reason: `picked ${auto.picked.map((n) => `#${n}`).join(" ")} onto ${ctx.state.release.branch}` };
    if (ctx.state.blockersSeen?.length) return blockedForRerun(ctx, `review blockers ${ctx.state.blockersSeen.map((n) => `#${n}`).join(" ")} have no merged fix on ${ctx.staging}; merge the fixes, then \`forgedock release fix ${ctx.state.id} --pr <N>\` (or resume) cherry-picks them`);
  }
  if (res.marker === "FORGE:GATE_PASS" && !res.blocking?.length && !res.guards?.length) return { verdict: res.verdict, head: res.head };
  if (res.blocking?.length || res.guards?.length) {
    // #6601: fix forward: the fix lane starts now, its commits are picked onto the release branch and one delta review covers them (no recut).
    if (fixForwardOn(ctx)) { ctx.state.steps.review = { ...ctx.state.steps.review, result: res }; return legacyFixStep(ctx); }
    const names = res.blocking?.length ? res.blocking.map((n) => `#${n}`).join(" ") : (res.guards ?? []).map((g) => g.name).join(", ");
    const queued = res.blocking?.length ? await seam.queueBlockers?.({ pr: res.pr, blockers: res.blocking }) : null;
    // #6830: a snapshot release keeps its PR open: the fix goes to staging and is cherry-picked (forgedock release fix <id> --pr N, or at the next resume)
    const closed = ctx.state.release ? null : await seam.holdReleasePr?.({ pr: res.pr, blockers: res.blocking ?? [], guards: res.guards ?? [], queued, verdict: res.verdict });
    const reason = `review blockers ${names}${queued?.batch ? ` (queued in batch ${queued.batch})` : ""}; release PR #${res.pr} ${ctx.state.release ? `stays open: merge the fix into ${ctx.staging}, then \`forgedock release fix ${ctx.state.id} --pr <N>\` (or resume) cherry-picks it onto ${ctx.state.release.branch} for a delta review of the pick only` : `${closed?.closed ? "closed" : "held"}; the next release starts fresh after they merge`}`;
    ctx.state.reviewBlocked = { head: res.head, blockers: res.blocking ?? [], batch: queued?.batch ?? null, reason };
    ctx.save();
    return { blocked: true, held: true, reason };
  }
  if (res.ciFailing > 0) return blockedForRerun(ctx, `required checks of #${res.pr} are not green at ${String(res.head).slice(0, 7)} (${res.ciPendingOnly ? "pending" : "red"}); re-run the release: ci-green waits and fixes CI once, then one review pass`);
  return blockedForRerun(ctx, `${res.verdict} (${res.marker}) on #${res.pr} at ${String(res.head).slice(0, 7)} with no blocking finding and no red CI: the gate summary names the blocker; read it and re-run the release`);
}

/** #6175: a block that tells the operator to re-run must leave ci-green and review undone, else the resume re-reads the same stale review result. */
function blockedForRerun(ctx, reason) {
  delete ctx.state.steps["ci-green"];
  delete ctx.state.steps.review;
  ctx.save();
  return blocked(reason);
}

/**
 * Legacy review-fix step (#5212, #5567), only with `release.review_fixes: true` (default off): nothing to do on GATE_PASS; else ONE round (`ci.fix.max_rounds`, counted per head sha): collect every failed job, finding
 * and guard on the head, compile one invariant-grouped brief, file one fix issue, run one lane, push once, delta-review the fix commits.
 * A still-failing head after the budget gets only a mechanical revert or an infra-flake rerun, once; else HELD with an owner ask.
 */
async function legacyFixStep(ctx) {
  let r = ctx.state?.steps?.review?.result;
  if (!r?.pr) return blocked("no review result recorded by the review step");
  const seam = seamOf(ctx);
  const cfg = parseFixConfig(ctx.config?.fix);
  // #5912: a resume reads the result saved while CI was still running. A CI-only failure at an unmoved head is re-summarised once, so CI
  // that finished green since posts GATE_PASS instead of the stale "still pending" block.
  if (r.marker !== "FORGE:GATE_PASS" && !r.blocking?.length && !r.guards?.length && (r.ciPendingOnly || !(r.ciFailing > 0)) && (await seam.headOf(r.pr)) === r.head) {
    const s = await resummarise(ctx, seam, r);
    if (s.err) return blocked(s.err);
    r = s.r;
  }
  while (r.marker !== "FORGE:GATE_PASS") {
    // Only cancelled duplicate runs are red (#5502): nothing to fix. The summary reruns them once; re-summarise without spending the round.
    if (!r.blocking?.length && r.ciFailing > 0 && r.ciCancelOnly) {
      const s = await resummarise(ctx, seam, r);
      if (s.err) return blocked(s.err);
      r = s.r;
      if (r.marker === "FORGE:GATE_PASS") break;
      if (r.ciCancelOnly) return blockedForRerun(ctx, `required checks of #${r.pr} still cancelled after a rerun, with no failure to fix`);
      continue;
    }
    // Required checks that are only still pending (#5519) have not failed: no CI issue or lane, the release re-runs once CI finishes.
    if (!r.blocking?.length && r.ciFailing > 0 && r.ciPendingOnly) return blockedForRerun(ctx, `required checks of #${r.pr} still pending, with no failure to fix; re-run the release once CI finishes`);
    if (roundsAt(ctx.state, r.head) >= cfg.maxRounds) {
      const s = await secondRound(ctx, seam, r, cfg);
      if (s.blocked) return s;
      r = s.r;
      continue;
    }
    const f = await fixRound(ctx, seam, r);
    if (f.blocked) return f;
    const { head, rec } = f;
    // The fix moved the head: ci-green first (it never starts a second fix), then ONE delta review limited to what the fix touched.
    const g = await ciGreenWait(ctx, r.pr, { noFix: true });
    if (g.blocked || g.red) return g.blocked ? g : blocked(`required checks of #${r.pr} are still red after the fix round (${g.failing.join(", ")})`);
    const next = await timedReview(ctx, () => runReview({ seam, pr: r.pr, def: ctx.def, delta: r.head, green: () => ciGreenWait(ctx, r.pr, { noFix: true }), blockSet: blockSetOf(ctx.config), maxDelta: MAX_DELTA_PASSES, filing: filingOf(ctx, seam), config: ctx.config }));
    if (next.blocked) return next;
    if (next.head && next.head !== head) { recordRound(ctx.state, { from: r.head, to: next.head, failedBefore: rec.ci.map((j) => j.name) }); ctx.save(); } // the reviewed head is the one the budget is keyed on
    r = next;
    ctx.state.steps.review = { ...ctx.state.steps.review, result: r };
    ctx.save();
  }
  return { verdict: r.verdict, head: r.head };
}


/** Real effects of the review steps: the review-staging library, the engine runner, the filing scripts, gh and a lane process. */
/** #6098: CPU niceness of reviewer processes (ionice idle class is applied alongside). */
export const REVIEW_NICE = 19;
export function realSeam({ repo, def, env = process.env, laneStrip = [], cwd = process.cwd(), makeRunner = null, gh: ghIn = null, io = null, spawn: spawnIn = spawn }) {
  const sleep = io?.sleep ?? ((ms) => new Promise((res) => setTimeout(res, ms))), now = io?.now ?? (() => Date.now());
  const say = io?.print ?? ((m) => process.stderr.write(`${m}\n`));
  const rs = { ...reviewStagingIo(), cwd, env };
  const sandboxEnv = laneEnv(env, laneStrip); // #5561: reviewer, fix and lane sandboxes never see the driver token
  const sd = env.FORGE_SCRATCHPAD || join(cwd, ".forge-scratch");
  let runner = null, shimEnv = null;
  // Reviewer briefs say `forgedock ...`: pin that name to this release job's own build, whatever is installed globally.
  const pinnedEnv = () => {
    if (shimEnv) return shimEnv;
    const dir = mkdtempSync(join(tmpdir(), "release-forgedock-"));
    writeFileSync(join(dir, "forgedock"), `#!/bin/sh\nexec "${process.execPath}" "${join(ROOT, "bin", "forgedock.mjs")}" "$@"\n`, { mode: 0o755 });
    process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
    return (shimEnv = { ...sandboxEnv, PATH: `${dir}${delimiter}${sandboxEnv.PATH ?? ""}` });
  };
  const gh = ghIn ?? ((args, input) => execFileSync("gh", args, { encoding: "utf8", input, maxBuffer: 64 << 20, env }));
  return {
    pre: ({ pr, delta }) => reviewStagingJson([String(pr), ...(delta ? ["--delta", delta] : [])], rs),
    finalize: ({ pr, testGateOutput }) => reviewStagingJson([String(pr), "--finalize", "--test-gate-output", testGateOutput], rs),
    summary: ({ pr, filed }) => reviewStagingJson([String(pr), "--summary", ...(filed.length ? ["--filed", filed.join(",")] : [])], rs),
    headOf: (pr) => gh(["pr", "view", String(pr), "-R", repo, "--json", "headRefOid", "--jq", ".headRefOid"]).trim(),
    readFile: (p) => readFileSync(p, "utf8"),
    markLaunched: (file, domains, head) => { appendFileSync(file, domains.map((d) => `${d}\n`).join("")); writeFileSync(`${file}.head`, `${head}\n`); },
    saveTestGate: (pr, text) => { mkdirSync(sd, { recursive: true }); const f = join(sd, `${pr}_test_gate_output.txt`); writeFileSync(f, text); return f; },
    maxParallel: () => { // #6098
      try { return reviewMaxParallel(readFileSync(env.FORGE_CONFIG || join(cwd, "forge.yaml"), "utf8")) ?? defaultReviewParallel(); } catch { return defaultReviewParallel(); }
    },
    runAgent: async ({ role, issue, prompt, fullSession = false }) => {
      runner ??= makeRunner ? makeRunner() : (await import("./effects.mjs")).makeLeanRunner();
      // not readOnly: each reviewer posts its own PR comment; the test gate (#5516) needs Skill/Task, so a full session
      return runner({ role, issue, cwd, env: pinnedEnv(), prompt, fullSession, system: "You are an isolated reviewer of one release PR. Do only what the prompt asks.", maxMs: REVIEW_MS, idleMs: 10 * 60_000,
        onSpawn: (child) => lowerPriority(child?.pid, { level: REVIEW_NICE }) }); // #6098: reviewers run at nice 19 / ionice idle on the orchestrator host
    },
    // #6831: the `verify.deploy` hook (default-branch policy only) gets the release sha as $1 and FORGE_RELEASE_SHA; it runs in the sandbox env, never with the driver token
    runHook: (cmd, { sha, env: extra = {} }) => new Promise((res) => {
      // #6859: own process group, so the timeout kills grandchildren too (they would hold the pipes open)
      const child = spawnIn("sh", ["-c", cmd, "sh", sha], { cwd, env: { ...sandboxEnv, ...extra }, stdio: ["ignore", "pipe", "pipe"], detached: true, windowsHide: true });
      let out = "", err = "", done = false, t = null;
      const finish = (r) => { if (done) return; done = true; clearTimeout(t); res(r); };
      t = setTimeout(() => {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
        child.stdout?.destroy(); child.stderr?.destroy();
        finish({ code: 124, stdout: out, stderr: err });
      }, io?.hookMs ?? HOOK_STUCK_MS);
      child.stdout?.on("data", (d) => { out += d; }); child.stderr?.on("data", (d) => { err += d; });
      child.on("error", (e) => finish({ code: 127, stdout: out, stderr: String(e?.message ?? e) }));
      child.on("close", (code) => finish({ code: code ?? 1, stdout: out, stderr: err }));
    }),
    testGatePlan: async () => {
      let raw = null;
      try { raw = readFileSync(env.FORGE_CONFIG || join(cwd, "forge.yaml"), "utf8"); } catch { raw = null; }
      const clusters = raw == null ? null : integrationTestCount(raw);
      return { clusters, skill: resolveSkillName("test-gate", { configDir: env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude") }) };
    },
    // closed by a merged fix: state CLOSED with the workflow:merged label (a read failure is "not merged", so the lane runs)
    // #6620: or closed with a merged PR into `base` that references it (a hand-merged staging fix never gets the label)
    issueMerged: async (issue, { base } = {}) => {
      try {
        const v = JSON.parse(gh(["issue", "view", String(issue), "-R", repo, "--json", "state,labels"]));
        if (v.state !== "CLOSED") return false;
        if ((v.labels ?? []).some((l) => l.name === "workflow:merged")) return true;
        if (!base) return false;
        const prs = JSON.parse(gh(["pr", "list", "-R", repo, "--base", base, "--state", "merged", "--search", `${issue} in:body,title`, "--json", "number,body,headRefName", "--limit", "50"]));
        const closes = new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s*:?\\s+#${issue}\\b`, "i"), branch = new RegExp(`(?:^|[^0-9])${issue}(?:[^0-9]|$)`);
        return prs.some((p) => closes.test(p.body ?? "") || branch.test(p.headRefName ?? ""));
      } catch { return false; }
    },
    // fail-late (#5567): wait (bounded, CI_WAIT_MS, a line per poll) until every CI run on `head` finished, then read the log of each
    // failed one. #5779: a run that never completes (a stale run on a shared sha) used to idle the job silently for an hour; the
    // unfinished ones are now returned as `.pending`, and `wait: false` (blocking findings already in hand) lists once, no wait.
    failedJobs: async ({ head, wait = true }) => {
      const list = () => JSON.parse(gh(["run", "list", "-R", repo, "--commit", head, "--json", "databaseId,name,status,conclusion", "--limit", "50"]));
      const open = (rs) => rs.filter((x) => x.status !== "completed").map((x) => x.name);
      let runs = list();
      for (const until = now() + CI_WAIT_MS; wait && open(runs).length && now() < until;) {
        say(`release: waiting on ${open(runs).length} CI run(s) at ${head.slice(0, 7)}: ${open(runs).join(", ")} (gives up in ${Math.ceil((until - now()) / 60_000)} min)`);
        await sleep(Math.min(CI_POLL_MS, Math.max(0, until - now())));
        runs = list();
      }
      if (open(runs).length) say(`release: ${open(runs).length} CI run(s) at ${head.slice(0, 7)} still running, going on without them: ${open(runs).join(", ")}`);
      const jobs = runs.filter((x) => x.status === "completed").map((x) => {
        let log = "";
        if (x.conclusion === "failure") { try { log = gh(["run", "view", String(x.databaseId), "-R", repo, "--log-failed"]).slice(-20_000); } catch { /* no log: unknown class */ } }
        return { name: x.name, conclusion: x.conclusion, log };
      });
      return Object.assign(jobs, { pending: open(runs) });
    },
    // #5567: findings that do not block (or lie outside the wave) are filed for the next plan, labelled so the release never picks them up
    // Default flow: a blocking verdict queues the blocker issues into the repo's open orchestrate batch (when one exists) and closes the release PR.
    queueBlockers: async ({ blockers }) => {
      try {
        const batches = (await io?.batches?.(repo)) ?? [];
        // #6487: only a live batch of the current engine version can run the blockers (a finished or stale one admits nothing)
        const cur = (await io?.version?.()) ?? null;
        const usable = batches.filter((b) => !b.paused && !b.cancelled && b.live !== false && (cur == null || b.engineVersion === cur));
        const open = usable[0];
        const names = blockers.map((n) => `#${n}`).join(" ");
        let id;
        if (open) {
          const add = io?.addToBatch ?? (async (bid, nums) => { const { orchestrateFromCli } = await import("../engine-cli.mjs"); return orchestrateFromCli(["--add", bid, ...nums.map(String)]); });
          const res = await add(open.id, blockers);
          // #6178: queued only when the add scheduled something; skipped ones (owned elsewhere, closed, unreadable) are not queued
          if (res && !(res.added?.length || res.requeued?.length)) return { batch: null, error: `batch ${open.id} took none of ${names}: ${(res.skipped ?? []).map((x) => `#${x.issue} ${x.reason}`).join(", ") || "nothing added"}` };
          id = open.id;
        } else if (io?.startBatch) id = await io.startBatch(blockers, repo);
        else return { batch: null, ...(batches.length ? { error: "no live batch of this engine version" } : {}) };
        if (!id) return { batch: null, error: `no batch could be started for ${names}` };
        // #6487: "queued" is true only when every blocker is pending or running in that batch (polled: a daemon applies the add asynchronously)
        if (io?.admitted) {
          let have = [];
          for (const until = now() + 15_000; ; await sleep(500)) {
            have = (await io.admitted(id, blockers)) ?? [];
            if (blockers.every((n) => have.includes(n)) || now() >= until) break;
          }
          const missing = blockers.filter((n) => !have.includes(n));
          if (missing.length) return { batch: null, error: `batch ${id} did not admit ${missing.map((n) => `#${n}`).join(" ")} (not pending or running)` };
        }
        return { batch: id };
      } catch (e) { return { batch: null, error: String(e?.message ?? e).split("\n")[0] }; }
    },
    holdReleasePr: async ({ pr, blockers, guards, queued, verdict }) => {
      const what = blockers.length ? `confirmed CRITICAL/HIGH finding(s) ${blockers.map((n) => `#${n}`).join(" ")}` : `failed guard(s) ${guards.map((g) => g.name).join(", ")}`;
      // #6178: with nothing queued the PR stays open with a status; closing it would drop the blockers
      const queuedLine = queued?.batch ? `They are queued in orchestrate batch ${queued.batch}.` : `No open orchestrate batch took them${queued?.error ? ` (${queued.error})` : ""}: start one with \`forgedock orchestrate ${blockers.join(" ")}\`. This release PR stays open.`;
      const body = `Release stopped: ${verdict ?? "BLOCK DEPLOY"}. ${what} block this release. ${queuedLine} Nothing found by the review is fixed inside the release PR; the next release starts fresh after they merge (the open-finding gate enforces it).`;
      if (!queued?.batch && blockers.length) { try { gh(["pr", "comment", String(pr), "-R", repo, "--body", body]); } catch { /* the blocked result still stops the job */ } return { closed: false }; }
      try { gh(["pr", "close", String(pr), "-R", repo, "--comment", body]); return { closed: true }; } catch { try { gh(["pr", "comment", String(pr), "-R", repo, "--body", body]); } catch { /* the blocked result still stops the job */ } return { closed: false }; }
    },
    async fileDeferred({ pr, items }) {
      const out = [];
      for (const f of items) { const n = await this.fileIssue({ item: { title: `Next plan: ${f.title}`, severity: f.severity ?? "LOW", body: `Not blocking release PR #${pr} (non-blocking or outside the wave); deferred to the next plan.` }, pr }); if (n) out.push(n); }
      return out;
    },
    async fileFixIssue({ pr, head, brief, blocking = [] }) {
      // one issue per release head: a resume reuses the issue filed for the same head instead of filing a duplicate
      const title = `Release PR #${pr}: one-round fix at ${head.slice(0, 7)}`;
      try {
        const hit = JSON.parse(gh(["issue", "list", "-R", repo, "--state", "all", "--search", `"${title}" in:title`, "--json", "number,title"])).find((i) => i.title === title);
        if (hit) return hit.number;
      } catch { /* no lookup: file a new one */ }
      const refs = blocking.length ? `\n\nBlocking findings filed separately: ${blocking.map((n) => `#${n}`).join(", ")}.` : "";
      return this.fileIssue({ item: { title, severity: "HIGH", body: `${brief}${refs}\n\nFix them on the staging branch.\n\n<!-- FORGE:RELEASE_FIX pr=${pr} head=${head} -->` }, pr });
    },
    fileIssue: async ({ item, pr }) => {
      const dir = mkdtempSync(join(tmpdir(), "release-finding-"));
      try {
        const body = buildFindingBody(item, pr);
        const bodyFile = join(dir, "body.md");
        writeFileSync(bodyFile, withIntegrityMarker(body, `release-${pr}-${item.id ?? item.title ?? "finding"}`));
        let out = "";
        try { out = execFileSync("bash", [join(ROOT, "scripts", "issue-create.sh"), "--title", item.title, "--body-file", bodyFile, "--label", "review-finding", "--label", "staging-review", "--repo", repo], { encoding: "utf8", cwd, env }); } catch (e) { out = String(e.stdout ?? ""); }
        try {
          return Number(/ISSUE_NUM=(\d+)/.exec(execFileSync("bash", [join(ROOT, "scripts", "review-finalize.sh"), "file-verify", "--pr", String(pr), "--repo", repo, "--context", join(sd, `review-ctx-${pr}.json`)], { encoding: "utf8", input: out, cwd, env }))?.[1]) || null;
        } catch { return null; }
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
    // #6443: the repo's trailing-28d self-generation ratio (read-only GraphQL via the audit code) for the release m halt
    // per-call timeout (review SPEC-2 on #6444); the whole measurement is also deadline-bounded in trailingSelfFiling
    selfFiling: () => trailingSelfFiling({ gh: async (args) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 << 20, env, timeout: 60_000 }), repo }),
    addNotes: async (pr, notes) => {
      const body = JSON.parse(gh(["pr", "view", String(pr), "-R", repo, "--json", "body"])).body ?? "";
      const list = notes.map((n) => (n.startsWith("-") ? n : `- ${n}`)).join("\n");
      const next = body.includes("## Non-blocking notes") ? `${body.trimEnd()}\n${list}\n` : `${body.trimEnd()}\n\n## Non-blocking notes\n${list}\n`;
      gh(["pr", "edit", String(pr), "-R", repo, "--body-file", "-"], next);
    },
    // `release.fix_branch: release`: the merged PR of the fix lane for `issue` into `base` (its lane branch names the issue).
    mergedFixPr: async (issue, { base }) => {
      try {
        const list = JSON.parse(gh(["pr", "list", "-R", repo, "--base", base, "--state", "merged", "--limit", "50", "--json", "number,headRefName"]) || "[]");
        const re = new RegExp(`(^|[^0-9])${Number(issue)}([^0-9]|$)`);
        return list.find((p) => /issue-\d+/.test(String(p.headRefName)) && re.test(String(p.headRefName)))?.number ?? null; // a lane branch (`*/issue-N-*`) only, never a body mention
      } catch { return null; }
    },
    runLane: ({ issue, lane, override = false }) => new Promise((resolve) => {
      const dir = mkdtempSync(join(tmpdir(), "release-lane-"));
      const rf = join(dir, "result.json");
      // #5794: FORGE_RELEASE_FIX_LANE marks the release job's own fix lane so its merge is not held on the release PR's CI
      // #5785: `lane` is the lane name; the child gets the sandbox env (a string env leaves it without PATH or auth)
      const child = spawnIn(process.execPath, [join(ROOT, "bin", "forgedock.mjs"), "run-issue", String(issue), "--lane", lane, ...(override ? ["--lane-override"] : []), "--result-file", rf], { cwd, env: { ...sandboxEnv, FORGE_RELEASE_FIX_LANE: "1" }, stdio: "ignore" });
      const timer = setTimeout(() => child.kill("SIGTERM"), LANE_MS);
      const done = () => { clearTimeout(timer); let r = null; try { r = JSON.parse(readFileSync(rf, "utf8")); } catch { /* no result */ } rmSync(dir, { recursive: true, force: true }); resolve(r); };
      child.on("error", done); child.on("exit", done);
    }),
  };
}
