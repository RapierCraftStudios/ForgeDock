// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Test policy (#6715, epic #6712 V3): no per-issue test files, a new test must fail on base, and an earned probe is frozen
 * into the EXISTING area test file. Pure and deterministic (0 LLM calls); the lane gate injects git and the runner.
 * `verify.test_policy`: off (default) | shadow (report only) | enforce (a violation fails the gate).
 */
import { basename, dirname, extname, posix } from "node:path";
import { isTestPath } from "./enumerating.mjs";

export const TEST_POLICY_MODES = Object.freeze(["off", "shadow", "enforce"]);
/** Exit code runOnBase uses for "no verdict" (basered.mjs MISSING_RC): a base run that could not run never rejects a test. */
const NO_VERDICT_RC = 127;
/** A 3+ digit number standing alone in a file name (`test_x_6715.py`, `x.6715.test.mjs`, `issue-6715.test.ts`); never glued to letters (`sha256`, `utf8`, `base64`). */
export const DEFAULT_ISSUE_PATTERNS = Object.freeze(["(?<![A-Za-z0-9])(?:issue|gh|pr)?[-_]?\\d{3,}(?![A-Za-z0-9])"]);

export const parseTestPolicy = (v) => { const m = String(v ?? "").trim().toLowerCase(); return TEST_POLICY_MODES.includes(m) ? m : "off"; };

/** Configured patterns (array or comma list of regex sources); invalid sources are dropped; none left means the defaults. */
export function parsePatterns(raw) {
  const list = Array.isArray(raw) ? raw : String(raw ?? "").split(",");
  const ok = [];
  for (const x of list.map((s) => String(s ?? "").trim()).filter(Boolean)) { try { new RegExp(x); ok.push(x); } catch { /* invalid source */ } }
  return ok.length ? [...new Set(ok)] : [...DEFAULT_ISSUE_PATTERNS];
}

/** R1: the added test files whose base name carries an issue number. */
export function issueNamedTests(paths = [], patterns = DEFAULT_ISSUE_PATTERNS) {
  const res = patterns.map((p) => new RegExp(p));
  return (paths ?? []).filter((p) => isTestPath(p) && res.some((re) => re.test(basename(p))));
}

/** R2: the test files that pass on base. `runBase(path)` returns `{rc}`; rc 0 on base means the file cannot tell base from head. A file with any test failing on base is accepted (an unchanged test in a modified file may pass). */
export async function failsOnBase({ tests = [], runBase } = {}) {
  const passing = [], unknown = [];
  for (const path of tests) {
    let r = null;
    try { r = await runBase(path); } catch { r = null; }
    if (!r || !Number.isInteger(r.rc) || r.rc === NO_VERDICT_RC) unknown.push(path);
    else if (r.rc === 0) passing.push(path);
  }
  return { passing, unknown };
}

const stemOf = (p) => basename(p, extname(p)).replace(/\.(?:test|spec)$/, "").replace(/^test_/, "").replace(/_test$/, "");

/** R5/R6: the test file for a source path: an existing one (same stem, same dir or the repo's test dirs), else a new area-named path (never carrying an issue number). */
export function areaTestFor(srcPath, existingTests = []) {
  const stem = stemOf(srcPath), dir = dirname(srcPath), ext = extname(srcPath);
  const tests = (existingTests ?? []).filter(isTestPath);
  const same = tests.filter((t) => stemOf(t) === stem && extname(t) === ext);
  const near = same.find((t) => dirname(t) === dir) ?? same[0];
  if (near) return { path: near, existing: true };
  const py = ext === ".py";
  return { path: py ? posix.join(dir, `test_${stem}${ext}`) : posix.join(dir, `${stem}.test${ext || ".mjs"}`), existing: false };
}

/**
 * R5/R7: split V2 probes (#6714 verdicts: pass | fail | no_delta | inconclusive). Only a `pass` probe flagged `durable`, with an
 * `area` source path, is frozen, into the existing area test file; every other probe stays PR evidence.
 */
export function freezeProbes(probes = [], existingTests = []) {
  const frozen = [], evidenceOnly = [];
  for (const p of probes ?? []) {
    if (p?.verdict === "pass" && p.durable === true && typeof p.area === "string" && p.area) frozen.push({ id: p.id, ...areaTestFor(p.area, existingTests) });
    else evidenceOnly.push(p?.id);
  }
  return { frozen, evidenceOnly };
}

/** The policy verdict for one lane: violations (named) and whether the gate blocks. */
export function evaluateTestPolicy({ mode = "off", added = [], changedTests = [], patterns, baseResult = { passing: [] } } = {}) {
  if (parseTestPolicy(mode) === "off") return { violations: [], block: false };
  const violations = [
    ...issueNamedTests(added, patterns ?? DEFAULT_ISSUE_PATTERNS).map((path) => ({ kind: "issue_named_test", path, detail: `new test file ${path} carries an issue number; add the test to the existing area test file` })),
    ...(baseResult.passing ?? []).map((path) => ({ kind: "passes_on_base", path, detail: `test ${path} passes on base: a lane test must fail on base and pass on head` })),
  ];
  return { violations, block: mode === "enforce" && violations.length > 0 };
}
