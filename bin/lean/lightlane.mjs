// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Light-lane execution (#4450, parent #4442). An eligible issue (light.mjs, mode on) runs ONE builder session: failing
 * test first, then the fix, then the targeted tests. No plan session, no pre-frozen contract: the contract record is
 * derived afterwards from the diff and the test (deriveLightContract) and checked by the same validateContract as a
 * planned one. The deterministic gates are kept (targeted tests, red/green repro, the API-shape detector of #4449);
 * any upgrade trigger hands the lane to the full plan -> freeze -> implement path, with the light work kept on the
 * branch and carried over as a digest (#4400). runLightStep takes every effect as a callback, so lean.mjs only wires it.
 */
import { classifyPath } from "./routing.mjs";
import { upgradeTriggers } from "./light.mjs";
import { inIssue } from "./conformance.mjs";
import { runChecks } from "./precheck.mjs";
import { LEAN_DIR, RESULT_FILE, IMPLEMENTATION_FILE, FORGEDOCK_CLI, hostRules } from "./prompts.mjs";

const UPGRADE_NOTE_MAX = 10;
const DETAIL_MAX = 200;
const one = (s, max = DETAIL_MAX) => {
  const t = String(s ?? "").replace(/<!--|--!?>/g, " ").replace(/\s+/g, " ").trim().replace(/</g, "&lt;");
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/** The one builder session of a light lane: failing test, fix, targeted tests, result.json with what the contract is derived from. */
export function lightBuildPrompt(n, opts = {}) {
  return `Resolve issue #${n} (read it with gh issue view ${n} --comments) in ONE session; this is a light lane for a small, well-specified issue. There is no plan step and no frozen contract: the engine derives the contract from the files the issue names and your test.

${hostRules(opts)}

1. Write the failing regression test first and run it: it must fail on the current code for the reason the issue describes.
2. Make the smallest fix that makes it pass. Keep the public API shape unchanged (signatures, sync/async, generator/function, exported names); the engine checks it.
3. Run the targeted tests (the new test plus the existing tests of the files you changed), run the repo's formatter on the files you changed, and commit. Do not push or touch GitHub.
4. Re-run the targeted tests once more on the committed tree and make sure \`git status\` is clean (the engine runs its own gates afterwards; there is no contract file to check yet).

When done and committed, write ${IMPLEMENTATION_FILE} (markdown, no HTML comments):
### Approach
### Changes   (file: what)
### Verification   (each test command, its result, and whether the new test fails without the fix)

Finally write ${RESULT_FILE}: {"status":"fixed","summary":"one line","requirement":"<one sentence of the issue, verbatim, that this fix delivers>","repro_test":{"path":"<test file>","id":"<test name>","command":"<exact command that runs only that test>"},"test_plan":[{"requirement":"R1","proof":"<the root-cause observable that was wrong and must now hold, never 'the fix is present'>","level":"unit|integration|e2e|live","level_reason":"<why the cheapest level that observes the cause; never mock the component the bug lives in>","repro":"<test id> or no-repro","reason":"<no-repro only>","regression":[],"env":[],"command":"<exact command>"}],"tests":[{"command":"<targeted test command>","result":"pass|fail: ...","fails_without_fix":true|false|"unknown"}]}
If the issue is invalid, already fixed, blocked, or bigger than a small fix (more than a couple of files, a design decision), do not grind: write {"status":"upgrade","summary":"<why>"} and stop. The engine then runs the full lane, keeping what you committed.`;
}

/** "-" (binary) and junk count 0. */
const count = (v) => (/^\d+$/.test(String(v ?? "")) ? Number(v) : 0);
/** A numstat path, rename forms resolved to the new path: `a => b`, `dir/{a => b}/f`. */
const newPath = (p) => {
  const s = String(p ?? "").trim();
  const brace = /^(.*)\{(.*) => (.*)\}(.*)$/.exec(s);
  if (brace) return `${brace[1]}${brace[3]}${brace[4]}`.replace(/\/\/+/g, "/");
  const arrow = s.indexOf(" => ");
  return arrow >= 0 ? s.slice(arrow + 4) : s;
};
/** `git diff --numstat` output -> {files:[{path, added, deleted}]} for upgradeTriggers; the engine's own dir is skipped. */
export function parseNumstat(out) {
  const files = [];
  for (const line of String(out ?? "").split("\n")) {
    const m = /^(\S+)\t(\S+)\t(.+)$/.exec(line.trim() ? line : "");
    if (!m) continue;
    const path = newPath(m[3]);
    if (!path || path === LEAN_DIR || path.startsWith(`${LEAN_DIR}/`)) continue;
    files.push({ path, added: count(m[1]), deleted: count(m[2]) });
  }
  return { files };
}

/** detectApiShape output (apishape.mjs) -> upgradeTriggers apiShape strings; a missing or unreadable result is `unknown` (#4449). */
export function apiShapeReasons(r) {
  if (!r || typeof r !== "object" || !["none", "changed", "unknown"].includes(r.status)) return ["api shape: no detector result (unknown)"];
  const out = [];
  for (const c of Array.isArray(r.changes) ? r.changes : []) out.push(one(`${c?.file ?? "?"}: ${c?.symbol ?? "?"} ${c?.change ?? "changed"}`));
  for (const u of Array.isArray(r.unknown) ? r.unknown : []) out.push(one(`${u?.file ?? "?"}: unknown${u?.lang ? ` (${u.lang})` : ""}${u?.reason ? `, ${u.reason}` : ""}`));
  if (r.status !== "none" && !out.length) out.push(`api shape: ${r.status}`);
  return out;
}

const AC_ITEM_RE = /^\s*[-*+]\s+\[[ xX]\]\s+(.+?)\s*$/;
const AC_MAX = 12;
/** Removes HTML comments until none remain, then any stray delimiter, so nested or unbalanced markers cannot survive (CodeQL js/incomplete-multi-character-sanitization). */
function stripComments(text) {
  // index scan, not a multi-character regex replace: drop every <!-- ... --> span (an unterminated one runs to the end),
  // then every stray delimiter, repeating until nothing changes so a removal cannot splice a new delimiter together
  const drop = (t, tok) => t.split(tok).join("");
  let out = String(text), prev;
  do {
    prev = out;
    let res = "", at = 0;
    for (;;) {
      const s = out.indexOf("<!--", at);
      if (s < 0) { res += out.slice(at); break; }
      res += out.slice(at, s);
      const e = out.indexOf("-->", s + 4);
      if (e < 0) break;
      at = e + 3;
    }
    out = drop(drop(drop(res, "<!--"), "--!>"), "-->");
  } while (out !== prev);
  return out;
}
/** #6332: the issue's checklist items (acceptance criteria) other than `quote`, verbatim, in order (pure). */
export function acceptanceItems(issueText, quote = "") {
  const out = [];
  for (const line of stripComments(String(issueText ?? "")).split("\n")) {
    const item = AC_ITEM_RE.exec(line)?.[1];
    if (item && item !== quote && !out.includes(item)) out.push(item);
  }
  return out.slice(0, AC_MAX);
}

/**
 * The contract record of a light lane, from the diff and the builder's test (pure). requirement: the builder's verbatim
 * issue sentence, else the issue title; deliverables: the changed non-test files; validate: the repro command plus each
 * targeted test command; repro_test: the builder's, else "none" with a reason. validateContract judges it like any other.
 */
export function deriveLightContract({ title = "", issueText = "", result = null, files = [], predictedFiles = null } = {}) {
  const r = result && typeof result === "object" ? result : {};
  const said = typeof r.requirement === "string" ? r.requirement.trim() : "";
  const quote = said && inIssue(said, issueText) ? said : String(title ?? "").trim();
  const paths = [...new Set((Array.isArray(files) ? files : []).map((f) => String(f ?? "").trim()).filter((f) => f && f !== LEAN_DIR && !f.startsWith(`${LEAN_DIR}/`)))];
  const changed = paths.filter((f) => classifyPath(f) !== "test");
  // #4502: deliverables are what the issue names (the diff cannot fail its own scope check); no named files: the diff, as before
  const named = Array.isArray(predictedFiles) ? new Set(predictedFiles.map((f) => String(f ?? "").trim())) : null;
  const code = named ? changed.filter((f) => named.has(f)) : changed;
  const t = r.repro_test;
  const repro = t && typeof t === "object" && !Array.isArray(t) && String(t.path ?? "").trim() && String(t.command ?? "").trim()
    ? { path: String(t.path).trim(), id: String(t.id ?? "").trim(), command: String(t.command).trim() } : null;
  const commands = [...new Set([repro?.command, ...(Array.isArray(r.tests) ? r.tests : []).map((x) => (x && typeof x === "object" ? String(x.command ?? "").trim() : ""))].filter(Boolean))];
  const plan = Array.isArray(r.test_plan) ? r.test_plan.filter((x) => x && typeof x === "object").map((x) => ({ ...x, requirement: "R1" })).slice(0, 1) : []; // #5445: the single light requirement carries one plan row
  // #6332: every acceptance criterion of the issue is a deliver row, so the review judges each one instead of the single sentence
  const requirements = [{ id: "R1", quote, disposition: "deliver" }, ...acceptanceItems(issueText, quote).map((q, i) => ({ id: `R${i + 2}`, quote: q, disposition: "deliver" }))];
  return {
    requirements,
    deliverables: code.map((path, i) => ({ id: `D${i + 1}`, path, change: "light-lane fix (issue-named file)", requirements: requirements.map((x) => x.id) })),
    validate: commands.map((command, i) => ({ id: `V${i + 1}`, command })),
    ...(plan.length ? { test_plan: plan } : {}),
    ...(repro ? { repro_test: repro } : { repro_test: "none", repro_test_reason: "the light-lane builder named no repro test" }),
  };
}

/** The full lane's prompt addition after an upgrade: why the light lane stopped (bounded, one line per reason). */
export function upgradeNote(reasons) {
  const rs = (Array.isArray(reasons) ? reasons : []).filter((x) => x && x.code);
  if (!rs.length) return "";
  const lines = rs.slice(0, UPGRADE_NOTE_MAX).map((x) => `- ${one(x.code, 40)}: ${one(x.detail)}`);
  if (rs.length > UPGRADE_NOTE_MAX) lines.push(`- … ${rs.length - UPGRADE_NOTE_MAX} more`);
  return `\n\nLight-lane upgrade: a single light builder session already worked on this issue and its commits are on the branch. The engine moved the issue to the full lane because:\n${lines.join("\n")}\nKeep the committed work that fits the issue; plan and fix what these reasons show.`;
}

/**
 * #4451: the light targeted tests, concurrently through precheck.mjs runChecks (one heavy slot per running command, the
 * worker cap `parallelism` divided among them) with no round budget: every command runs, none is deferred to CI.
 * run({command, timeoutMs, workers}) -> {rc, output}. Returns [{command, rc, output}] in input order.
 */
export async function runLightTests({ commands, parallelism = 1, run, acquire, now = () => Date.now(), timeoutMs }) {
  // #4502: the configured per-command timeout reaches the runner (else io.runCommand's 300 s default applies); the budget stays far above it,
  // so runChecks never sees a budget cut: a timeout (rc 124) stays a failure
  const per = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 2 ** 40;
  const { results } = await runChecks({ commands, parallelism, budgetMs: Number.MAX_SAFE_INTEGER, perCommandMs: per, now, acquire, run: ({ command, timeoutMs: t, workers }) => run({ command, timeoutMs: t, workers }) });
  return results.map(({ command, rc, output }) => ({ command, rc, output }));
}

/** Non-test changed files (engine dir skipped) that the issue does not name. */
function scopeCreep(files, predicted) {
  const named = new Set(predicted.map((f) => String(f ?? "").trim()));
  return (files ?? []).map((f) => String(f ?? "").trim()).filter((f) => f && f !== LEAN_DIR && !f.startsWith(`${LEAN_DIR}/`) && classifyPath(f) !== "test" && !named.has(f));
}

/** #4502: a typed builder error (budget, idle/timeout deferral, spawn failure, usage limit) belongs to the lane's own catch, not to an upgrade. */
export function isTypedBuilderError(e) {
  if (!e || typeof e !== "object") return false;
  return Boolean(e.laneCode || e.deferCode || e.spawnDeterministic === true || e.usageLimit || /^CLI_/.test(String(e.code ?? "")) || /usage limit/i.test(String(e.message ?? "")));
}

/**
 * One light lane step. ctx callbacks (all async unless noted): build() runs the one builder session; readResult();
 * checkpoint() commits uncommitted work; changedFiles(); numstat() -> `git diff --numstat` text; runTests(commands) ->
 * [{command, rc, output}] or null (no runner); fixTests(failed) resumes the builder once; reproOf(contract) -> {base, head}
 * or null; apiShape() -> detectApiShape output or null; validate(contract) -> {ok, problems} (sync). Plus title, issueText,
 * riskPaths, cfg. Returns {upgrade:false, contract, files, repro, testFailures} or {upgrade:true, reasons, files, ...}, plus the
 * gate inputs of the FORGE:LITE receipt (#4452): diff (parseNumstat), apiShape (apiShapeReasons), testCommands, testRuns.
 * An internal error is the upgrade reason light_error; a typed builder error (isTypedBuilderError) is rethrown.
 */
export async function runLightStep(ctx) {
  const up = (reasons, extra = {}) => ({ upgrade: true, reasons, contract: null, files: [], repro: null, testFailures: 0, diff: null, apiShape: null, testCommands: [], testRuns: null, ...extra });
  try {
    await ctx.build();
    const result = await ctx.readResult();
    await ctx.checkpoint();
    const files = await ctx.changedFiles();
    if (!files.length) return up([{ code: "no_commit", detail: `the light builder made no commit (status ${one(result?.status ?? "none", 40)})` }]);
    if (result?.status !== "fixed") return up([{ code: "not_fixed", detail: `light builder status ${one(result?.status ?? "none", 40)}${result?.summary ? `: ${one(result.summary)}` : ""}` }], { files });
    const predicted = Array.isArray(ctx.predictedFiles) ? ctx.predictedFiles : null;
    const contract = deriveLightContract({ title: ctx.title, issueText: ctx.issueText, result, files, predictedFiles: predicted });
    const vc = ctx.validate(contract);
    if (!vc?.ok && predicted && scopeCreep(files, predicted).length) { // the issue-named deliverables are empty: the diff left the issue's scope
      const t = upgradeTriggers({ diff: parseNumstat(await ctx.numstat()), repro: null, testFailures: 0, riskPaths: ctx.riskPaths ?? [], apiShape: [], cfg: ctx.cfg ?? {} });
      return up([{ code: "scope_creep", detail: `changed file(s) the issue does not name: ${one(scopeCreep(files, predicted).slice(0, 5).join(", "))}` }, ...t.reasons], { files });
    }
    if (!vc?.ok) return up([{ code: "contract_invalid", detail: `derived contract: ${one((vc?.problems ?? [])[0] ?? "invalid")}` }], { files });

    let testFailures = 0;
    const commands = contract.validate.map((v) => v.command);
    let runs = await ctx.runTests(commands);
    let failed = (runs ?? []).filter((x) => x?.rc !== 0);
    if (failed.length) {
      testFailures = 1;
      await ctx.fixTests(failed);
      runs = await ctx.runTests(commands);
      failed = (runs ?? []).filter((x) => x?.rc !== 0);
      if (failed.length) testFailures = 2;
    }
    const now = await ctx.changedFiles();
    // #4451: the three deterministic gates are independent, so they run concurrently
    const [repro, numstat, shape] = await Promise.all([ctx.reproOf(contract), ctx.numstat(), ctx.apiShape()]);
    const diff = parseNumstat(numstat), apiShape = apiShapeReasons(shape);
    const t = upgradeTriggers({ diff, repro, testFailures, riskPaths: ctx.riskPaths ?? [], apiShape, cfg: ctx.cfg ?? {}, reproRequired: ctx.reproRequired !== false });
    const outside = predicted ? scopeCreep(now, predicted) : [];
    const reasons = outside.length ? [...t.reasons, { code: "scope_creep", detail: `changed file(s) the issue does not name: ${one(outside.slice(0, 5).join(", "))}` }] : t.reasons;
    const latest = deriveLightContract({ title: ctx.title, issueText: ctx.issueText, result: (await ctx.readResult()) ?? result, files: now, predictedFiles: predicted });
    return { upgrade: t.upgrade || outside.length > 0, reasons, contract: t.upgrade || outside.length ? null : (ctx.validate(latest)?.ok ? latest : contract), files: now, repro, testFailures,
      diff, apiShape, testCommands: commands, testRuns: runs == null ? null : (runs ?? []).length };
  } catch (e) {
    if (isTypedBuilderError(e)) throw e; // #4502: the lane's own catch ends it as in the full lane, no second builder session
    return up([{ code: "light_error", detail: one(e?.message ?? e) }]);
  }
}

const usd = (x) => (typeof x === "number" && Number.isFinite(x) ? `$${x.toFixed(4)}` : "n/a");
const RECEIPT_ROWS_MAX = 10;
const bullets = (xs) => {
  const lines = xs.slice(0, RECEIPT_ROWS_MAX).map((x) => `  - ${x}`);
  if (xs.length > RECEIPT_ROWS_MAX) lines.push(`  - … ${xs.length - RECEIPT_ROWS_MAX} more`);
  return lines;
};

/**
 * The FORGE:LITE receipt of a light lane (#4452, parent #4442), without the marker (pure): outcome, diff stat, red/green
 * repro, gates (targeted tests, API shape, derived contract), cost and eligibility, plus the upgrade reasons when the lane
 * moved to the full pipeline. `costUsd` is the lane's true cost so far: the sum of #4407 per-session deltas, never a
 * running session total. `lr` is runLightStep's return; `eligibility` is lightEligibility's. `skipped` (#5426) is
 * fastforward.mjs skippedStages: listed only on a fast-forwarded lane that did not upgrade.
 */
export function renderLiteReceipt({ lr = {}, eligibility = null, costUsd = null, contractHash = null, skipped = [] } = {}) {
  const r = lr && typeof lr === "object" ? lr : {};
  const upgraded = !!r.upgrade;
  const rows = Array.isArray(r.diff?.files) ? r.diff.files : null;
  const nonTest = rows ? rows.filter((f) => classifyPath(String(f.path ?? "")) !== "test") : [];
  const add = (xs) => xs.reduce((n, f) => n + (Number(f.added) || 0), 0), del = (xs) => xs.reduce((n, f) => n + (Number(f.deleted) || 0), 0);
  const diff = rows
    ? `${rows.length} file(s), +${add(rows)}/-${del(rows)} (non-test: ${nonTest.length} file(s), ${add(nonTest) + del(nonTest)} line(s))`
    : `n/a${Array.isArray(r.files) && r.files.length ? ` (${r.files.length} changed file(s))` : ""}`;
  const rp = r.repro && typeof r.repro === "object" ? r.repro : null;
  const repro = rp ? `base ${one(rp.base || "?", 40)} → head ${one(rp.head || "?", 40)}${rp.base === "FAILED" ? " (red on base)" : " (not red on base)"}` : "n/a";
  const cmds = Array.isArray(r.testCommands) ? r.testCommands : [];
  const fails = Number(r.testFailures) || 0;
  const tests = r.testRuns == null ? (cmds.length ? `${cmds.length} command(s), no runner` : "not run")
    : `${cmds.length} command(s), ${fails ? (fails >= 2 ? "failed twice" : "failed once, passed after one fix") : "passed"}`;
  const api = Array.isArray(r.apiShape) ? (r.apiShape.length ? `${r.apiShape.length} change(s)/unknown` : "unchanged") : "not checked";
  const contract = upgraded ? "not derived (upgraded)" : contractHash ? `derived, valid (\`${one(contractHash, 20)}\`)` : "derived, valid";
  const e = eligibility && typeof eligibility === "object" ? eligibility : {};
  const eReasons = (Array.isArray(e.reasons) ? e.reasons : []).filter((x) => x && x.code).map((x) => `${one(x.code, 40)}: ${one(x.detail)}`);
  const lines = [
    `## Light lane ${upgraded ? "upgraded to the full lane" : "receipt"}`,
    `**Outcome:** ${upgraded ? "upgraded" : "light"}`,
    `**Diff:** ${diff}`,
    `**Red/green:** ${repro}`,
    "**Gates:**",
    `  - targeted tests: ${tests}`,
    ...bullets(cmds.map((c) => `\`${one(c, 120)}\``)).map((x) => `  ${x}`),
    `  - API shape: ${api}`,
    ...(Array.isArray(r.apiShape) ? bullets(r.apiShape.map((x) => one(x))).map((x) => `  ${x}`) : []),
    `  - contract: ${contract}`,
    `**Cost:** ${usd(costUsd)} (true per-session cost, #4407 deltas)`,
    `**Eligibility:** ${one(e.verdict ?? "unknown", 20)} (mode ${one(e.mode ?? "?", 10)})${e.verdict === "eligible" && !eReasons.length ? ": repro or expected behaviour, predicted files within limits, size S, no risk path" : ""}`,
    ...bullets(eReasons),
  ];
  const skips = (Array.isArray(skipped) ? skipped : []).filter((x) => x && x.stage); // #5426: a fast-forwarded lane names what it skipped
  if (skips.length && !upgraded) lines.push("**Fast-forward (investigation decided the depth):** skipped stages", ...bullets(skips.map((x) => `${one(x.stage, 40)}: ${one(x.why)}`)));
  if (upgraded) {
    const ups = (Array.isArray(r.reasons) ? r.reasons : []).filter((x) => x && x.code).map((x) => `${one(x.code, 40)}: ${one(x.detail)}`);
    lines.push("**Upgrade reasons:**", ...bullets(ups.length ? ups : ["unknown"]));
  }
  return lines.join("\n");
}
