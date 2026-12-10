// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6714: in-process probe runner. After the build a tester session runs each in_process probe (#6713) on a base and a head
// worktree and the engine derives a verdict per requirement from what it observed. Only `fail` costs the builder a round.
// Every effect (environment, tester session, clock, post) is injected, so the module runs under stub fixtures.
import { routeProbes } from "./probes.mjs";

export const VerifyRunnerVERIFY_MARKER = "FORGE:VERIFY";
import { ENV_UNRUNNABLE } from "./precheck.mjs"; // same label (#6693)
export const VERDICTS = Object.freeze(["pass", "fail", "no_delta", "inconclusive"]);
export const DEFAULT_BUDGET = Object.freeze({ probes: 15, turns: 12, seconds: 600, rounds: 1 });
export const REGRESSION_MAX = 3; // previously passing probes re-run (head only) with a re-verify
export const EVIDENCE_CAP = 600;
export const TESTER_RUN_SYSTEM = "You are an independent acceptance tester. Run the probe with throwaway scripts in the scratch directory only, never edit the repo. Reply with one JSON object and nothing else.";

const posInt = (v, d) => { const n = Number.parseInt(String(v ?? ""), 10); return Number.isFinite(n) && n > 0 ? n : d; };
/** forge.yaml `verify.budget` {probes, turns, seconds, rounds}: bad or missing values fall back to the defaults. */
export const parseBudget = (v) => { const s = v && typeof v === "object" && !Array.isArray(v) ? v : {}; return { probes: posInt(s.probes, DEFAULT_BUDGET.probes), turns: posInt(s.turns, DEFAULT_BUDGET.turns), seconds: posInt(s.seconds, DEFAULT_BUDGET.seconds), rounds: posInt(s.rounds, DEFAULT_BUDGET.rounds) }; };

const cut = (s, n = EVIDENCE_CAP) => { const t = String(s ?? ""); return t.length <= n ? t : `${t.slice(0, n)}...[${t.length - n} more chars]`; };

/** Prepare the environment once: head is the lane worktree (deps already installed), base is a detached worktree with deps from its lockfile. */
export async function prepareEnv({ git, prepareDeps, baseRef, baseDir }) {
  try {
    await git(["worktree", "add", "--detach", baseDir, baseRef]);
    if (prepareDeps) await prepareDeps(baseDir);
    return { ok: true, baseDir };
  } catch (e) {
    return { ok: false, code: ENV_UNRUNNABLE, error: cut(e?.message ?? e, 300) };
  }
}

/** The tester's prompt: the requirement, the probe and where to run it. Never the builder's reasoning; a diff only when `diff` is given (re-verify of a failed probe). */
export function testerRunPrompt({ requirement = "", probe, dir, scratch, ref, budget = DEFAULT_BUDGET, diff = "" }) {
  return `Run this acceptance probe against the ${ref} checkout at ${dir}. Write throwaway scripts under ${scratch} only; use at most ${budget.turns} turns. Adapt follow-up probes to what you observe.\n\n`
    + `## Requirement\n${requirement}\n\n## Probe\n${JSON.stringify(probe)}\n`
    + (diff ? `\n## Diff under test (re-verification of a failed probe)\n${cut(diff, 12000)}\n` : "")
    + `\nReply with {"ran":"<command or script>","observed":"<what happened>","matches":true|false,"output":"<output excerpt>"}.`;
}

/** End index of the balanced, string-aware JSON object starting at `from`; -1 when unbalanced. */
function objectEnd(body, from) {
  let depth = 0, str = false;
  for (let i = from; i < body.length; i++) {
    const c = body[i];
    if (str) { if (c === "\\") i++; else if (c === '"') str = false; continue; }
    if (c === '"') str = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i;
  }
  return -1;
}

/** Parse one tester observation: the first balanced JSON object with a boolean `matches`, ignoring surrounding prose; null when unusable. */
export function parseObservation(text) {
  const s = String(text ?? ""), m = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  for (const body of m ? [m[1], s] : [s]) {
    for (let a = body.indexOf("{"); a >= 0; a = body.indexOf("{", a + 1)) {
      const e = objectEnd(body, a);
      if (e < 0) continue;
      try { const j = JSON.parse(body.slice(a, e + 1)); if (j && typeof j.matches === "boolean") return { ran: cut(j.ran, 300), observed: cut(j.observed, 300), matches: j.matches, output: cut(j.output) }; } catch { /* next candidate */ }
    }
  }
  return null;
}

/** Verdict from the head and base observations (null = the tester gave nothing usable). A failing head is the caller's retry. */
export function verdictFor({ head, base }) {
  if (!head || !base) return "inconclusive";
  if (!head.matches) return "fail";
  return base.matches ? "no_delta" : "pass";
}

/** Probes to re-run after a builder round: the failed ones in full plus a short head-only regression pass over earlier passes. */
export function reverifySet(results) {
  const list = Array.isArray(results) ? results : [];
  return { failed: list.filter((r) => r.verdict === "fail").map((r) => r.requirement), regression: list.filter((r) => r.verdict === "pass").map((r) => r.requirement).slice(0, REGRESSION_MAX) };
}

/** ONE consolidated builder report for the fail verdicts: ran X, expected Y, got Z. */
export function consolidatedReport(results) {
  const fails = (Array.isArray(results) ? results : []).filter((r) => r.verdict === "fail");
  if (!fails.length) return "";
  return `The independent tester ran ${fails.length} acceptance probe(s) on your head and they failed. Fix all of them in one round.\n\n`
    + fails.map((r) => `- ${r.requirement}: ran ${r.head?.ran ?? r.action}; expected ${r.expected}; got ${r.head?.observed ?? "no observation"}${r.retried ? " (failed twice)" : ""}`).join("\n");
}

/** Table-cell text: backslashes first, then pipes escaped and line breaks flattened. */
const cell = (x) => String(x).replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

/** The FORGE:VERIFY annotation body: verdicts with truncated evidence; no_delta is flagged for the reviewer. */
export function renderVerify({ results, mode, env }) {
  const rows = results.map((r) => `| ${r.requirement} | ${r.verdict}${r.verdict === "no_delta" ? " (passes on base too: reviewer, check)" : ""} | ${cell(cut(r.head?.ran ?? r.action, 120))} | ${cell(cut(r.head?.observed ?? "", 160))} |`);
  const ev = results.filter((r) => r.head).map((r) => `#### ${r.requirement}\nhead: \`${cut(r.head.ran, 200)}\`\n\n\`\`\`\n${cut(r.head.output)}\n\`\`\`\n${r.base ? `base:\n\n\`\`\`\n${cut(r.base.output)}\n\`\`\`\n` : ""}`);
  return `<!-- ${VerifyRunnerVERIFY_MARKER} ${mode} -->\n## Acceptance verification (${mode})\n\n${env && env.ok === false ? `Environment: ${env.code}\n\n` : ""}| Requirement | Verdict | Ran | Observed |\n|---|---|---|---|\n${rows.join("\n")}\n\n${ev.join("\n")}`;
}

/**
 * Run the in-lane probes. `tester({prompt, ref})` returns the tester's reply text; `only` limits the run (re-verify) and
 * `headOnly` names regression probes that skip the base run. Stops at the budget (rest inconclusive).
 */
export async function runVerify({ probes, requirements = [], budget = DEFAULT_BUDGET, tester, dirs, scratch, now = () => 0, only = null, headOnly = [], diffFor = () => "" }) {
  const list = routeProbes(probes).inLane.filter((p) => !only || only.includes(p.requirement)), t0 = now(), results = [];
  const quote = (id) => requirements.find((r) => r.id === id)?.quote ?? "";
  const observe = async (p, ref, withDiff) => parseObservation(await tester({ ref, prompt: testerRunPrompt({ requirement: quote(p.requirement), probe: p, dir: dirs[ref], scratch, ref, budget, diff: withDiff ? diffFor(p.requirement) : "" }) }).catch(() => null));
  for (const [i, p] of list.entries()) {
    const row = { requirement: p.requirement, action: p.action, expected: p.expected, head: null, base: null, retried: false, verdict: "inconclusive" };
    results.push(row);
    if (i >= budget.probes || (now() - t0) / 1000 >= budget.seconds) continue;
    const reverify = Boolean(only) && !headOnly.includes(p.requirement); // the diff goes only with a failed probe, never a regression one
    row.head = await observe(p, "head", reverify);
    if (row.head && !row.head.matches) { row.retried = true; row.head = (await observe(p, "head", reverify)) ?? row.head; } // a failing probe is retried once
    if (headOnly.includes(p.requirement)) { row.verdict = !row.head ? "inconclusive" : row.head.matches ? "pass" : "fail"; continue; }
    if (row.head?.matches) row.base = await observe(p, "base", false);
    row.verdict = row.head && !row.head.matches ? "fail" : verdictFor({ head: row.head, base: row.base });
  }
  return results;
}

/**
 * The whole stage: env once, run, post FORGE:VERIFY, then (enforce only) one consolidated builder round per `budget.rounds`
 * on fail verdicts and a re-verify of the failed probes plus a short regression pass. shadow never rounds.
 * Returns {env, results, rounds, replaced}: `replaced` = enforce and the probes ran, so FORGE:VERIFY stands in for the hand-off matrix.
 */
export async function verifyStage({ mode, probes, requirements, budget, env, tester, scratch, now, post, builderRound, diffFor, ev = () => {} }) {
  if (!routeProbes(probes).inLane.length) return { env: null, results: [], rounds: 0, replaced: false };
  if (!env.ok) { ev({ event: "VERIFY_ENV_UNRUNNABLE", code: env.code, error: env.error }); await post([VerifyRunnerVERIFY_MARKER], renderVerify({ results: [], mode, env })); return { env, results: [], rounds: 0, replaced: false };
  }
  const dirs = { head: env.headDir, base: env.baseDir }, args = { probes, requirements, budget, tester, dirs, scratch, now, diffFor };
  let results = await runVerify(args), rounds = 0;
  while (mode === "enforce" && builderRound && rounds < budget.rounds && results.some((r) => r.verdict === "fail")) {
    const report = consolidatedReport(results), { failed, regression } = reverifySet(results);
    rounds++; ev({ event: "VERIFY_ROUND", round: rounds, failed });
    await builderRound(report);
    const again = await runVerify({ ...args, only: [...failed, ...regression], headOnly: regression });
    results = results.map((r) => again.find((x) => x.requirement === r.requirement) ?? r);
  }
  ev({ event: mode === "shadow" ? "VERIFY_SHADOW" : "VERIFY_RESULT", mode, rounds, verdicts: Object.fromEntries(results.map((r) => [r.requirement, r.verdict])) });
  await post([VerifyRunnerVERIFY_MARKER], renderVerify({ results, mode, env }));
  return { env, results, rounds, replaced: mode === "enforce" };
}
