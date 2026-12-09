// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6833: ForgeDock owns the release workflow. Pure helpers: the "Releases" block the SessionStart hook injects (rendered from the
// repo's own forge.yaml) and the scan that finds repo instruction files carrying their own release/promotion procedure.
// Nothing here edits a downstream repo; findings are warnings with file:line.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The canonical guide, relative to the ForgeDock install (docs/ ships in the package). */
export const RELEASE_GUIDE = "docs/RELEASES.md";

/** Files agents load as instructions. `@path.md` imports found in them are scanned too (one level). */
export const INSTRUCTION_FILES = ["CLAUDE.md", ".claude/CLAUDE.md", "AGENTS.md", "devdocs/WORKFLOW.md", "docs/WORKFLOW.md", "WORKFLOW.md", ".github/copilot-instructions.md"];

const val = (v, d) => { const s = String(v ?? "").trim(); return s || d; };
const promotionOf = (r) => { const p = val(r?.promotion, "").toLowerCase(); return p === "auto" || p === "owner" ? p : null; };
const truthy = (v) => !["", "false", "off", "no", "0"].includes(String(v ?? "").trim().toLowerCase());

/** How the release PR reaches the default branch in this repo: `auto` | `owner` | `opt-in` (today's default: stops at GATE_PASS unless --merge or auto_merge). */
export function promotionMode(release) {
  return promotionOf(release) ?? (truthy(release?.auto_merge) ? "auto" : "opt-in");
}

/**
 * The "Releases" section for a managed-active session: the rules in a few lines, rendered from `forgeYaml` (`branches`, `release`).
 * @param {{branches?:object, release?:object}} forgeYaml
 * @param {{guide?:string}} [o] `guide`: absolute path of the guide in the ForgeDock install
 */
export function renderReleasesSection(forgeYaml, { guide = RELEASE_GUIDE } = {}) {
  const staging = val(forgeYaml?.branches?.staging, "staging"), def = val(forgeYaml?.branches?.default, "main");
  const mode = promotionMode(forgeYaml?.release);
  const snapshot = String(forgeYaml?.release?.mode ?? "").trim().toLowerCase() === "snapshot";
  const managed = forgeYaml?.release?.managed !== undefined && truthy(forgeYaml.release.managed); // same off-values as release.mjs
  const promo = {
    auto: `\`release.promotion: auto\`: the tool merges the release PR into \`${def}\` itself once the gate passes (GATE_PASS).`,
    owner: `\`release.promotion: owner\`: the tool stops at GATE_PASS and asks the owner to merge into \`${def}\`; never merge it yourself.`,
    "opt-in": `the tool stops at GATE_PASS and prints the merge command unless \`--merge\` or \`release.auto_merge\` is set; the operator runs it.`,
  }[mode];
  return [
    "### Releases (ForgeDock owns this workflow)",
    "",
    `- \`forgedock release\` is the only entrypoint: ${snapshot ? `${staging} -> pinned \`release/<id>\` branch -> ${def}` : `${staging} -> release PR -> ${def}`}. Do not hand-run promotion steps, hand-merge or hand-edit a release PR.`,
    snapshot
      ? `- Rolling staging: lanes keep merging into \`${staging}\` during a release. Never pause or freeze batches or merges for a release.`
      : `- Never pause batches or freeze \`${staging}\` yourself for a release; the tool holds what it needs (set \`release.mode: snapshot\` to stop freezing at all).`,
    `- Order: CI green first, then one review; findings are filed, only blockers stop the release.`,
    snapshot && managed
      ? `- A blocker is fixed with a normal PR into \`${staging}\`; the managed release keeps its state in the ledger and picks the fix up automatically when you use \`forgedock release --resume <id>\`.`
      : snapshot
      ? `- A blocker is fixed with a normal PR into \`${staging}\` and brought in with \`forgedock release fix <id> --pr <N>\` (cherry-pick, delta review of the pick), not by a fresh cut.`
      : `- A blocker closes the release PR: fix it with a normal PR into \`${staging}\`, then the operator starts a fresh \`forgedock release\` once it has merged. Cherry-picking blockers onto a pinned release branch needs \`release.mode: snapshot\`.`,
    `- Promotion to \`${def}\`: ${promo} Merge only on GATE_PASS.`,
    `- After publish: the version-sync PR, the publish run and the deploy stages are the tool's post-merge steps; resume with \`forgedock release --resume <id>\`.`,
    `- If this repo's CLAUDE.md or AGENTS.md says otherwise, follow this and run \`forgedock doctor\`. Full guide: \`${guide}\`.`,
  ].join("\n");
}

const RULES = [
  { kind: "freeze-staging", re: /\b(?:freez\w*|stop merging|no merges?|do not merge|don'?t merge)\b[^.\n]{0,60}\b(?:staging|batch(?:es)?|lanes?|merges?|development)\b[^.\n]{0,80}\b(?:release|deploy(?:ment)?|promotion|ship(?:ping)?)\b/i },
  { kind: "freeze-staging", re: /\b(?:release|deploy(?:ment)?|promotion)\b[^.\n]{0,40}\bfreeze\b/i },
  { kind: "freeze-staging", re: /\bduring (?:a |the |each |every )?(?:release|deploy|promotion)\b[^.\n]{0,60}\b(?:no merges?|do not merge|don'?t merge|pause|freez\w*|hold)\b/i },
  { kind: "pause-batches", re: /\b(?:pause|hold|stop)\b[^.\n]{0,40}\b(?:batch(?:es)?|orchestrat\w*|lanes?|schedd)\b[^.\n]{0,60}\b(?:release|deploy(?:ment)?|promotion)\b/i },
  { kind: "manual-promotion", re: /\b(?:merge|promote|push|fast-forward)\b[^.\n]{0,30}\bstaging\b[^.\n]{0,20}(?:\binto\b|\bto\b|->|→)\s*`?(?:main|master|production)\b/i },
  { kind: "manual-promotion", re: /\bgh pr merge\b[^\n]*(?:\brelease\b|\bmain\b|\bpromot)/i },
  { kind: "manual-promotion", re: /\bgit (?:merge|push|checkout|cherry-pick)\b[^\n]*\b(?:release\/\S*|staging)\b[^\n]*\b(?:main|master)\b/i },
  { kind: "never-merge-default", re: /\bnever\b[^.\n]{0,20}\b(?:merge|push)\b[^.\n]{0,30}\b(?:to|into)\s+`?(?:main|master)\b/i },
  { kind: "own-procedure", re: /^\s{0,3}#{1,6}\s.*\b(?:release|promotion|deploy(?:ment)?)\s+(?:procedure|process|steps|runbook|checklist|workflow)\b/i },
];
/** A line that already defers to ForgeDock is not folklore. */
const DEFERS = /\bforgedock (?:release|doctor)\b|RELEASES\.md/i;
/** Lines longer than this are not prose; the regex scan skips them. */
const MAX_LINE = 2000;
const SUGGEST = `replace it with a pointer to the ForgeDock release guide (${RELEASE_GUIDE}); \`forgedock release\` owns the flow`;

/**
 * Release/promotion folklore in instruction `text`: `[{file, line, kind, text, suggestion}]`, one per offending line (fenced code is scanned too).
 * @param {string} text @param {string} file
 */
export function scanText(text, file) {
  const out = [];
  String(text ?? "").split(/\r?\n/).forEach((l, i) => {
    if (l.length > MAX_LINE || DEFERS.test(l)) return; // #6857: minified-looking lines backtrack quadratically in RULES
    const hit = RULES.find((r) => r.re.test(l));
    if (hit) out.push({ file, line: i + 1, kind: hit.kind, text: l.trim().slice(0, 160), suggestion: SUGGEST });
  });
  return out;
}

/**
 * Scan the repo's instruction files (and one level of `@file.md` imports) under `root`. Read-only.
 * @returns {Array<{file:string, line:number, kind:string, text:string, suggestion:string}>}
 */
export function scanInstructionFiles(root, { exists = existsSync, read = (p) => readFileSync(p, "utf8") } = {}) {
  const seen = new Set(), out = [];
  const visit = (rel, depth) => {
    if (seen.has(rel)) return;
    seen.add(rel);
    const abs = join(root, rel);
    if (!exists(abs)) return;
    let text; try { text = read(abs); } catch { return; }
    out.push(...scanText(text, rel));
    if (depth === 0) for (const m of text.matchAll(/^\s*@(\S+\.md)\s*$/gm)) if (!m[1].startsWith("/") && !m[1].includes("..") && !m[1].startsWith("~")) visit(m[1], 1);
  };
  for (const f of INSTRUCTION_FILES) visit(f, 0);
  return out;
}

/** The single session-start line for `findings` (empty string when none). */
export function conflictLine(findings) {
  if (!findings?.length) return "";
  const f = findings[0], more = findings.length > 1 ? ` (+${findings.length - 1} more)` : "";
  return `ForgeDock: ${f.file}:${f.line} carries its own release procedure (${f.kind})${more}; ForgeDock's release guide wins (${RELEASE_GUIDE}). Run \`forgedock doctor\` for details.`;
}

/** Doctor detail: one `file:line  kind  text` row per finding, then the suggestion. */
export function conflictDetail(findings) {
  const rows = findings.map((f) => `${f.file}:${f.line} [${f.kind}] ${f.text}`);
  return `${rows.join("\n       ")}\n       Suggestion: ${findings[0].suggestion}. Warning only; ForgeDock never edits this repo's files.`;
}
