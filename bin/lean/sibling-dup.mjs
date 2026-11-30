// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Sibling duplicate check (#6337). Two issues under one parent epic with the same scope were built and merged twice. Before the
 * contract freeze the lane compares its issue with the epic's other children and the open / merged PRs built for them.
 * Deterministic, no model call, fails open. `engine.sibling_dedupe`: off | shadow (default: event only) | enforce.
 */
import { parseIssueLink } from "./orphan-pr.mjs";
import { parentOf } from "./context.mjs";
import { namedPaths } from "./prefilter.mjs";

export const SIBLING_DEDUPE_MODES = ["off", "shadow", "enforce"];
export const PATH_OVERLAP_MIN = 0.8; // shared named paths (Jaccard) that make same-scope likely
export const TOKEN_OVERLAP_MIN = 0.5; // issue-text overlap that backs a path match
export const TEXT_ONLY_OVERLAP_MIN = 0.85; // issue-text overlap alone, for siblings that name no paths

/** `shadow` unless an explicit valid mode is given. */
export const siblingDedupeMode = (v) => { const m = String(v ?? "").trim().toLowerCase(); return SIBLING_DEDUPE_MODES.includes(m) ? m : "shadow"; };

const tokens = (s) => new Set(String(s ?? "").replace(/<!--[\s\S]*?-->/g, " ").toLowerCase().match(/[a-z0-9_]{4,}/g) ?? []);
export function jaccard(a, b) {
  const x = a instanceof Set ? a : new Set(a), y = b instanceof Set ? b : new Set(b);
  if (!x.size || !y.size) return 0;
  let n = 0;
  for (const v of x) if (y.has(v)) n++;
  return n / (x.size + y.size - n);
}

/** Pure: `{ sibling, pr, state, paths, text }` rows for siblings that overlap `issue`; merged PRs before open ones. */
export function findSiblingDuplicates({ issue, title = "", body = "", siblings = [], prs = [] } = {}) {
  const myPaths = namedPaths(body), myTokens = tokens(`${title}\n${body}`);
  const prFor = new Map();
  for (const p of prs) {
    const n = parseIssueLink(p);
    if (!n || n === issue) continue;
    const state = p.mergedAt || /merged/i.test(String(p.state)) ? "merged" : /open/i.test(String(p.state)) ? "open" : null;
    if (!state) continue;
    const cur = prFor.get(n);
    if (!cur || (state === "merged" && cur.state !== "merged")) prFor.set(n, { number: p.number, state, files: (p.files ?? []).map((f) => f?.path ?? f) });
  }
  const out = [];
  for (const s of siblings) {
    if (!s || s.number === issue) continue;
    const pr = prFor.get(s.number);
    if (!pr) continue; // a sibling nobody built is not a duplicate yet
    const paths = jaccard(myPaths, new Set([...namedPaths(s.body ?? ""), ...pr.files]));
    const text = jaccard(myTokens, tokens(`${s.title}\n${s.body}`));
    if ((paths >= PATH_OVERLAP_MIN && text >= TOKEN_OVERLAP_MIN) || (!myPaths.length && text >= TEXT_ONLY_OVERLAP_MIN)) out.push({ sibling: s.number, pr: pr.number, state: pr.state, paths: +paths.toFixed(2), text: +text.toFixed(2) });
  }
  return out.sort((a, b) => (a.state === b.state ? a.sibling - b.sibling : a.state === "merged" ? -1 : 1));
}

const json = async (io, args) => { try { return JSON.parse(String(await io.gh(args)) || "null"); } catch { return null; } };

/** gh: the epic's other children and their open / merged PRs, then `findSiblingDuplicates`. No parent or any gh failure gives []. */
export async function siblingDuplicates({ repo, io, issue, title, body }) {
  const parent = parentOf(body);
  if (!parent) return [];
  const kids = await json(io, ["issue", "list", "-R", repo, "--state", "all", "--search", `#${parent} in:body`, "--limit", "100", "--json", "number,title,body"]);
  const siblings = (kids ?? []).filter((k) => k.number !== issue && parentOf(k.body) === parent);
  if (!siblings.length) return [];
  const prs = await json(io, ["pr", "list", "-R", repo, "--state", "all", "--limit", "200", "--json", "number,state,mergedAt,headRefName,body,files"]);
  return findSiblingDuplicates({ issue, title, body, siblings, prs: prs ?? [] });
}

/** The first merged duplicate, or null: the only one `enforce` acts on. */
export const mergedDuplicate = (rows) => (rows ?? []).find((r) => r.state === "merged") ?? null;

export const supersededComment = (d) => `Superseded by merged sibling #${d.sibling} (PR #${d.pr}): same parent epic, the same scope (path overlap ${d.paths}, text overlap ${d.text}). Closing without a second build.`;
