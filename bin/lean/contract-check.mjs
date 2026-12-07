// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// `forgedock check contract <file>`: the engine's contract validator, run in the planning session.
import { readFileSync, appendFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { PREFLIGHT_LOG_FILE, CONTRACT_SELFCHECK_EVENT, preflightRecord } from "./preflight-log.mjs";
import { validateContract } from "./conformance.mjs";
import { autoRepairContract } from "./contract-repair.mjs";
import { segmentSpans } from "./skeleton.mjs";

const USAGE = "usage: forgedock check contract [FILE] [--issue-file F] [--test-plan] [--json]   (FILE defaults to .forge-lean/contract.json)";

/**
 * Same repair + validation the engine runs at freeze. Without issueText the quotes are not checked (the issue text is
 * built from the contract's own quotes). Pure.
 * @returns {{ok:boolean, problems:string[], repaired:Record<string,number>}}
 */
export function checkContractText(text, { issueText = null, testPlan = false } = {}) {
  let c;
  try { c = JSON.parse(text); } catch (e) { return { ok: false, problems: [`contract is not valid JSON: ${e.message}`], repaired: {} }; }
  const repaired = autoRepairContract(c, { spans: issueText == null ? null : segmentSpans(issueText), fillRows: testPlan });
  const issue = issueText ?? (Array.isArray(c?.requirements) ? c.requirements.map((r) => r?.quote ?? "").join("\n") : "");
  const v = validateContract(c, issue, { repro: testPlan, testPlan });
  return { ok: v.ok, problems: v.problems, repaired };
}

/** @returns {{exitCode:number}} 0 valid, 1 problems; usage errors throw with exitCode 2 */
export function contractCheckFromCli(argv, deps = {}) {
  const out = deps.out ?? ((l) => console.log(l)), read = deps.readFile ?? ((p) => readFileSync(p, "utf8"));
  const o = { file: ".forge-lean/contract.json" };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === "--issue-file") { if (!argv[i + 1]) throw Object.assign(new Error(USAGE), { exitCode: 2 }); o.issueFile = argv[++i]; }
    else if (t === "--test-plan") o.testPlan = true;
    else if (t === "--json") o.json = true;
    else if (t.startsWith("-")) throw Object.assign(new Error(USAGE), { exitCode: 2 });
    else o.file = t;
  }
  let text;
  try { text = read(o.file); } catch { throw Object.assign(new Error(`check contract: cannot read ${o.file}\n${USAGE}`), { exitCode: 2 }); }
  let issueText = null;
  if (o.issueFile) { try { issueText = read(o.issueFile); } catch { throw Object.assign(new Error(`check contract: cannot read ${o.issueFile}`), { exitCode: 2 }); } }
  const r = checkContractText(text, { issueText, testPlan: o.testPlan });
  try { // observable in the lane: only when the contract lives in a lane's .forge-lean directory
    const dir = dirname(resolve(o.file));
    if (basename(dir) === ".forge-lean") (deps.appendFile ?? appendFileSync)(join(dir, basename(PREFLIGHT_LOG_FILE)), `${JSON.stringify(preflightRecord(CONTRACT_SELFCHECK_EVENT, { ok: r.ok, problems: r.problems }))}\n`);
  } catch { /* observability only */ }
  if (o.json) out(JSON.stringify({ ok: r.ok, problems: r.problems, repaired: r.repaired }, null, 2));
  else {
    const fixed = Object.entries(r.repaired).map(([k, n]) => `${k} x${n}`).join(", ");
    if (fixed) out(`the engine auto-repairs these at freeze (no action needed): ${fixed}`);
    out(r.ok ? "contract OK" : `${r.problems.length} problem(s):\n${r.problems.map((p) => `- ${p}`).join("\n")}`);
  }
  return { exitCode: r.ok ? 0 : 1 };
}
