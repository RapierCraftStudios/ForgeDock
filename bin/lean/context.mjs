// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * forge#4275: the context compiler. Before the builder's plan call the engine compiles the issue's GitHub/git
 * neighbourhood into a small, budgeted context pack: explicit links (parent, Depends on, cross-references, siblings),
 * prior attempts at this issue, merged PRs on the issue's files that were reverted or whose decisions/findings name a
 * symbol from the issue, and repo-fact file pointers. Only GitHub and git are read; nothing here is ForgeDock-specific
 * beyond the FORGE:* records lanes already write. `gatherContextFacts` does the I/O; `compileContextPack` is pure, so the
 * same facts always give a byte-identical pack. The pack is a hint: it never enters the issue text contracts quote from.
 * #5085: `attempts` also carries subject history: closed issues and merged PRs found by the issue's subject terms (codes,
 * symbols, title words; `subjectTerms`) through GitHub search and a repo-wide `git log --grep`, whatever files they touched.
 * The pack also reports whether the Forge Ledger recall index exists, so a missing index is never skipped silently.
 */
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { parseDependsOn } from "../engine/phases.mjs";
import { codeForTerminalReason } from "../engine/outcome-codes.mjs";
import { runLogKey } from "../engine/runlog.mjs";
import { namedPaths, isTrustedIssueComment as trusted } from "./prefilter.mjs";
import { parseContractComment, noComments } from "./render.mjs";
import { REPO_FACTS_FILE, TEST_MAP_FILE } from "./testmap.mjs";
import { parseFactsComment, factsLines, FACTS_RANK } from "./facts.mjs";

// noComments lives in render.mjs (#4298: one comment-strip helper for context, conformance and prefilter).
export { noComments };

/** #4444: `ab` is the experiment mode: each issue gets a stable arm, `on` or `shadow` (contextArm). */
export const CONTEXT_MODES = Object.freeze(["shadow", "on", "off", "ab"]);
export const CONTEXT_SOURCES = Object.freeze(["graph", "attempts", "pitfalls", "ledger", "facts"]);
export const DEFAULT_CONTEXT_BYTES = 65536; // was 6144 (~1.5k tokens): history was dropped to fit an arbitrary cap; now a safety ceiling only
export const DEFAULT_LEDGER_DAYS = 30;
/** #4375: a pitfall not seen in this many lanes of the repo ages out (forge.yaml engine.context_pack_pitfall_lanes). */
export const DEFAULT_PITFALL_LANES = 50;
/** Bounds on GitHub reads per pack: linked issues read, ledger PRs inspected. */
export const MAX_LINKS = 20;
export const MAX_LEDGER_PRS = 8;
/** #4401: FORGE:FACTS records (earlier lanes) read into one pack: this issue's own attempts first, then the file-path ledger. */
export const MAX_FACT_LANES = 6;
/** #5340: sibling issues whose comments are read for FORGE:FACTS, and in-flight declarations kept, per pack. */
export const MAX_SIBLING_READS = 12;
/** #5085: subject-history bounds per pack: GitHub searches run, rows kept. */
export const MAX_SUBJECT_QUERIES = 3;
export const MAX_SUBJECT_ITEMS = 8;
/** #5085: where the Forge Ledger recall CLI ships (the ForgeDock install) and its default index file (bin/recall.mjs). */
const RECALL_INSTALL = fileURLToPath(new URL("../recall.mjs", import.meta.url));
const RECALL_INDEX = join(homedir(), ".forge", "index", "knowledge.jsonl");
const BUILD_INDEX_CLI = fileURLToPath(new URL("../../scripts/build-knowledge-index.mjs", import.meta.url));
/** #6338: build the Forge Ledger index once, bounded (3 min), never mirroring to the orphan branch; true when it exited 0. */
export const defaultBuildIndex = ({ timeoutMs = 180000, cmd = process.execPath, args = [BUILD_INDEX_CLI, "--full-rebuild", "--no-mirror"] } = {}) => new Promise((resolve) => { // #6365: async spawn, so the lane's event loop keeps running during the build
  try {
    const child = spawn(cmd, args, { stdio: "ignore" });
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* already gone */ } resolve(false); }, timeoutMs);
    child.on("error", () => { clearTimeout(timer); resolve(false); });
    child.on("close", (code) => { clearTimeout(timer); resolve(code === 0); });
  } catch { resolve(false); }
});
export const REPO_FACT_FILES = Object.freeze([REPO_FACTS_FILE, TEST_MAP_FILE]);
const ATTEMPT_MARKERS = ["NEEDS_HUMAN", "BASE_SYNC", "FIX_CI"];
const LINE_MAX = 200;

const hash12 = (s) => createHash("sha256").update(String(s)).digest("hex").slice(0, 12);
const oneLine = (s, max = LINE_MAX) => {
  const t = noComments(s, " ").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const stripComments = (s) => noComments(s).replace(/\r\n/g, "\n").trim();
const byNum = (a, b) => a - b;

/** forge.yaml engine.context_pack (+ _sources, _bytes, _days, _pitfall_lanes) normalised; invalid values fall back to the defaults. */
export function parseContextPackConfig({ mode, sources, bytes, days, pitfallLanes } = {}) {
  const m = String(mode ?? "").trim().toLowerCase();
  const list = Array.isArray(sources) ? sources : typeof sources === "string" && sources.trim() ? sources.split(/[\s,]+/) : null;
  const picked = list ? CONTEXT_SOURCES.filter((s) => list.map((x) => String(x).trim().toLowerCase()).includes(s)) : [...CONTEXT_SOURCES];
  const pos = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : d; };
  return { mode: CONTEXT_MODES.includes(m) ? m : "on", sources: picked, budgetBytes: pos(bytes, DEFAULT_CONTEXT_BYTES), days: pos(days, DEFAULT_LEDGER_DAYS), pitfallLanes: pos(pitfallLanes, DEFAULT_PITFALL_LANES) };
}

/**
 * #5340: the mode of a lane once its milestone and parent are known. An explicit forge.yaml engine.context_pack (any valid
 * mode, `ab` included) always wins; unset, a lane with a milestone or a parent epic gets `on` so it sees its siblings,
 * and every other lane gets the default (on since 2026-12-08: history reaches the prompt). `cfg` is parseContextPackConfig's result (after any ab arm).
 */
export function resolveContextMode(raw, cfg, { milestone = null, parent = null } = {}) {
  const explicit = CONTEXT_MODES.includes(String(raw?.mode ?? "").trim().toLowerCase());
  if (explicit || cfg.mode !== "shadow") return cfg.mode;
  return milestone || parent ? "on" : cfg.mode;
}

/**
 * #4444: the effective mode of one lane. In `ab` the arm comes from a stable hash of `repo#issue`, so every rerun of an
 * issue stays in its arm and the arms are random, matched cohorts per lane type; any other mode passes through.
 */
export function contextArm({ mode, repo = "", issue } = {}) {
  if (mode !== "ab") return { mode, ab: false };
  const byte = createHash("sha256").update(`${String(repo).toLowerCase()}#${issue}`).digest()[0];
  return { mode: byte % 2 === 0 ? "on" : "shadow", ab: true };
}

/** `**Parent**: #N` (decomposition sub-issue body line); null when absent. */
export function parentOf(body) {
  const m = /^[ \t]*(?:[-*+][ \t]+)?(?:\*\*|__)?parent(?:\*\*|__)?[ \t]*:?(?:\*\*|__)?[ \t]*:?[ \t]*#(\d+)\b/im.exec(stripComments(body));
  return m ? Number(m[1]) : null;
}

/** The FORGE:STATE record a projector keeps in an issue body, or null. */
export function stateOf(body) {
  const m = /<!--\s*FORGE:STATE\s*(\{[\s\S]*?\})\s*-->/.exec(String(body ?? ""));
  if (!m) return null;
  try { const j = JSON.parse(m[1]); return j && typeof j === "object" ? j : null; } catch { return null; }
}

/** Issue numbers the body links to: `#N` and same-repo issue/PR URLs (HTML comments ignored). */
export function bodyLinks(body, repo, self) {
  const s = stripComments(body);
  const out = new Set([...s.matchAll(/(?:^|[^\w&/#])#(\d+)\b/g)].map((m) => Number(m[1])));
  if (repo) {
    const esc = String(repo).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    for (const m of s.matchAll(new RegExp(`github\\.com/${esc}/(?:issues|pull)/(\\d+)`, "g"))) out.add(Number(m[1]));
  }
  out.delete(Number(self));
  return [...out].filter((n) => Number.isSafeInteger(n) && n > 0).sort(byNum);
}

/**
 * Code symbols the issue names in backticks: identifiers with a case change, an underscore, a dot or a call `()`.
 * Plain lowercase words (`shadow`, `on`) and paths are left out, so a match means a specific function or symbol.
 */
export function issueSymbols(body) {
  const out = new Set();
  for (const m of stripComments(body).matchAll(/`([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)(\(\))?`/g)) {
    const id = m[1];
    if (id.length < 3) continue;
    if (m[2] || /[a-z][A-Z]|_|\./.test(id) || /^[A-Z][a-z]+[A-Z]/.test(id)) out.add(id.split(".").at(-1));
  }
  return [...out].sort();
}

const reEscape = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const namesSymbol = (text, symbols) => symbols.some((s) => new RegExp(`(?:^|[^\\w$])${reEscape(s)}(?:$|[^\\w$])`).test(String(text)));

const STOPWORDS = new Set(("about after again also always another because before being between both cannot could does doing during each every from have having into issue issues just make makes more most must never only other over same should some such than that their them then there these they this those through under until very what when where which while will with within without would your " +
  "fix fixes fixed bug bugs feat chore docs test tests file files when wrong error errors fail fails failed failing add adds remove update use uses").split(" "));
/** #5110: status/label-like tokens that match a large share of any repo's history; a code or word made only of them is not a subject. */
const GENERIC_TERMS = new Set("blocked generic broad base status state failure failures result results page pages response default common general detection handling".split(" "));
const isGeneric = (t) => String(t).toLowerCase().split(/[._-]+/).filter(Boolean).every((x) => GENERIC_TERMS.has(x) || STOPWORDS.has(x));
const FILE_EXT = /\.(?:m?[jt]sx?|cjs|md|sh|json|ya?ml|py|go|rs|rb|css|html|txt|toml|lock|sql)$/i;
/** #5085: subject terms split by kind: codes and symbols (exact, quoted searches) and distinctive title words. */
function subjectParts({ title = "", body = "" } = {}) {
  const text = `${stripComments(title)}\n${stripComments(body)}`;
  const codes = [];
  const add = (t) => { if (t && !codes.some((c) => c.toLowerCase() === t.toLowerCase())) codes.push(t); };
  for (const m of text.matchAll(/`([a-z][a-z0-9_.-]{2,63})`/g)) if (/[._-]/.test(m[1]) && !FILE_EXT.test(m[1]) && /[a-z0-9]$/.test(m[1])) add(m[1]);
  for (const m of text.matchAll(/(?<![\w/#:])([A-Z][A-Z0-9]*_[A-Z0-9_]*[A-Z0-9])(?![\w:])/g)) if (!/^FORGE_/.test(m[1])) add(m[1]);
  for (const m of text.matchAll(/\bHTTP\s*([1-5]\d\d)\b|(?<![\w#])([1-5]xx)\b/gi)) add(m[1] ?? m[2].toLowerCase());
  for (const s of issueSymbols(body)) if (!codes.some((c) => c.toLowerCase().endsWith(`.${s.toLowerCase()}`))) add(s);
  const head = stripComments(title).replace(/^\s*\w+(?:\([^)]*\))?!?:\s*/, "");
  const words = [];
  const tokens = [...(head.match(/\b[A-Z][A-Z0-9]{2}\b/g) ?? []), ...(head.toLowerCase().match(/[a-z][a-z0-9-]{3,}/g) ?? [])];
  for (const raw of tokens) { const w = raw.toLowerCase(); if (!isGeneric(w) && !words.includes(w) && !codes.some((c) => c.toLowerCase() === w)) words.push(w); }
  return { codes: codes.filter((c) => !isGeneric(c)).slice(0, 3), words: words.slice(0, 3) };
}
/** #5085: the issue's subject terms, codes and symbols first, then title words; deterministic, deduped, at most 6. */
export function subjectTerms({ title = "", body = "" } = {}) {
  const { codes, words } = subjectParts({ title, body });
  return [...codes, ...words];
}

/** Rerun (an earlier run left a record or salvage), decomposed child (`**Parent**`), or first attempt. */
export function laneType({ resumed = false, attempts = 0, body = "" } = {}) {
  if (resumed || attempts > 0) return "rerun";
  if (parentOf(body) != null) return "child";
  return "first";
}

/** Earlier runs visible without any extra call: a FORGE:STATE terminal reason in the body plus trusted attempt records. */
export function priorAttempts(body, comments = []) {
  return (stateOf(body)?.terminalReason ? 1 : 0) + comments.filter((c) => ATTEMPT_MARKERS.includes(markerOf(c?.body)) && trusted(c)).length;
}

/**
 * Cache key for a compiled pack: issue (with `repo`, #4432: repo-scoped) + base head SHA, plus the config that shapes it and (#4298, #4304) the hash of the
 * issue's human scope text (`scope`) and prior-attempt count, so an edit or a new attempt on the same base compiles a
 * fresh pack. Not `updatedAt`: the lane's own FORGE:STATE/CONTEXT posts and label edits bump it, so the cache never hit.
 * #4375: `stamp.pitfalls` (the selected pitfall signatures) joins the key, so a newly learned pitfall is never served stale.
 */
export const contextPackCacheKey = (issue, headSha, cfg = {}, stamp = {}, repo = null) =>
  `context-${runLogKey(issue, repo)}-${String(headSha ?? "").trim().slice(0, 40) || "nohead"}-${hash12(JSON.stringify([cfg.sources ?? [], cfg.budgetBytes ?? null, cfg.days ?? null,
    ...(stamp?.scope != null || stamp?.attempts != null ? [String(stamp.scope ?? ""), Number(stamp.attempts) || 0] : []),
    ...(stamp?.links ? [`links:${stamp.links}`] : []), ...(stamp?.pitfalls?.length ? [`pitfalls:${stamp.pitfalls.join(",")}`] : [])]))}.json`;

/** Max referenced issues whose state is read for the cache stamp (#4318: one GraphQL call for all of them). */
export const LINK_STAMP_MAX = 100;
/**
 * #4316: the linked-issue part of the cache stamp: a hash of `n:STATE` for each issue the body references (parent, Depends
 * on, `#N` links), so a pack never shows a linked issue as open after it closed on the same base. #4318: one GraphQL call
 * reads every state plus the issue's own cross-reference/connected timeline count (a new relation changes the stamp too);
 * above LINK_STAMP_MAX the highest (most recent) numbers are kept. A failed call counts every number as `n:?`; never
 * throws; '' (and no call) when the body references nothing.
 */
export async function linkStateStamp({ gh, repo, issue, body }) {
  const parent = parentOf(body);
  const nums = [...new Set([...(parent ? [parent] : []), ...parseDependsOn(stripComments(body), issue), ...bodyLinks(body, repo, issue)])]
    .filter((n) => Number.isSafeInteger(n) && n > 0 && n !== Number(issue)).sort(byNum).slice(-LINK_STAMP_MAX);
  if (!nums.length) return "";
  const [owner, name] = String(repo ?? "").split("/");
  const self = Number(issue);
  const q = `query($o:String!,$n:String!){repository(owner:$o,name:$n){${Number.isSafeInteger(self) && self > 0
    ? `self:issueOrPullRequest(number:${self}){... on Issue{timelineItems(itemTypes:[CROSS_REFERENCED_EVENT,CONNECTED_EVENT,DISCONNECTED_EVENT]){totalCount}}}` : ""}${
    nums.map((n) => `i${n}:issueOrPullRequest(number:${n}){... on Issue{state} ... on PullRequest{state}}`).join(" ")}}}`;
  let r = null;
  try { r = JSON.parse(String(await gh(["api", "graphql", "-f", `query=${q}`, "-f", `o=${owner ?? ""}`, "-f", `n=${name ?? ""}`])))?.data?.repository ?? null; } catch { r = null; }
  const states = nums.map((n) => `${n}:${String(r?.[`i${n}`]?.state ?? "").toUpperCase() || "?"}`);
  const rel = r?.self?.timelineItems?.totalCount;
  return hash12([...states, `rel:${Number.isInteger(rel) ? rel : "?"}`].join(","));
}

// ---- gather (I/O) ----

const parseLines = (out) => String(out ?? "").split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((x) => x && typeof x === "object");
const commentId = (c) => /#issuecomment-(\d+)/.exec(String(c?.url ?? ""))?.[1] ?? c?.id ?? null;
/**
 * forge#4297: a FORGE:STATE value as an outcome code (`ci.red`, `needs-human`, `conformance.unimplemented`), or null. A
 * linked issue's body is anyone's text, so a multi-line, marked-up or over-long value never reaches the pack.
 */
export const codeOf = (v) => (typeof v === "string" && /^[a-z][a-z0-9_.-]{0,63}$/.test(v) ? v : null);
/**
 * The typed outcome of a FORGE:STATE record: the `terminalCode` and `failureClasses` the engine writes at the end of a run
 * (forge#4275); older records fall back to the code their terminal reason maps to (null for the catch-all).
 */
const outcomeOf = (st) => {
  const reason = codeOf(st?.terminalReason);
  const c = codeOf(st?.terminalCode) ?? (reason ? codeForTerminalReason(reason) : null);
  return codeOf(c) && c !== "unclassified" ? c : null;
};
const failuresOf = (st) => (Array.isArray(st?.failureClasses) ? [...new Set(st.failureClasses.map(codeOf).filter(Boolean))].sort().slice(0, 5) : []);
/** First line of a FORGE record that is not a marker or a heading. */
const recordLine = (body) => oneLine(noComments(body).split("\n").map((l) => l.trim()).find((l) => l && !/^#+\s/.test(l)) ?? "");
const markerOf = (body) => /^\s*<!--\s*FORGE:([A-Z_]+)\s*-->/.exec(String(body ?? ""))?.[1] ?? null;

/**
 * #5152: a closed record's result for the builder context. Delivered (`workflow:merged`) or moved (`workflow:decomposed`)
 * scope reads `completed` whatever its `stateReason`, so a legacy NOT_PLANNED close of delivered work never reads as dropped.
 */
export const closedResult = (rec) => (["workflow:merged", "workflow:decomposed"].some((l) => (rec?.labels ?? []).includes(l)) ? "completed" : rec?.stateReason ?? "closed");
async function readIssue(gh, repo, n) {
  const j = JSON.parse(String(await gh(["api", `repos/${repo}/issues/${n}`])));
  return { number: Number(j.number ?? n), title: oneLine(j.title, 120), state: String(j.state ?? "").toUpperCase() || null, stateReason: j.state_reason ?? null, body: String(j.body ?? ""), pr: Boolean(j.pull_request),
    labels: (Array.isArray(j.labels) ? j.labels : []).map((l) => String(l?.name ?? l)) };
}
async function readComments(gh, repo, n) {
  return parseLines(await gh(["api", "--paginate", `repos/${repo}/issues/${n}/comments`, "--jq", ".[] | {id, body, author_association, user: {type: .user.type, login: .user.login}} | @json"]));
}

/**
 * #5085: closed issues and merged PRs on the same subject, found by term rather than by issue number or file: up to
 * MAX_SUBJECT_QUERIES GitHub searches (each non-generic code/symbol quoted, then the title words, #5110: generic codes are never searched) and one `git log --grep`
 * over the whole history of `base`. `exclude` (self, linked issues) is dropped; rows are ranked by the number of
 * matched terms, then newest first, and capped. A failed query lands in `errors`; the rest still count.
 * @returns {Promise<{terms:string[], rows:{number:number, kind:string, status:string, title:string, matched:string[]}[], errors:string[]}>}
 */
export async function subjectHistory({ io, repo, issue = null, title = "", body = "", base = null, exclude = [], max = MAX_SUBJECT_ITEMS }) {
  const { codes, words } = subjectParts({ title, body });
  const terms = [...codes, ...words], errors = [], hits = new Map();
  const skip = new Set([Number(issue), ...exclude.map(Number)]);
  const hit = (n, info, matched) => {
    if (!Number.isSafeInteger(n) || n <= 0 || skip.has(n)) return;
    const row = hits.get(n) ?? { number: n, kind: info.kind, status: info.status, title: info.title, matched: [] };
    if (info.src === "gh") Object.assign(row, { kind: info.kind, status: info.status, title: info.title || row.title });
    for (const t of matched) if (!row.matched.includes(t)) row.matched.push(t);
    hits.set(n, row);
  };
  if (!terms.length) return { terms, rows: [], errors };
  // #5110: words are searched whatever the codes are; three words run as overlapping pairs so an earlier attempt that names only two of them still matches (full matches rank first)
  const groups = words.length > 2 ? [words.slice(0, 2), words.slice(1)] : words.length ? [words] : [];
  const queries = [...codes.slice(0, MAX_SUBJECT_QUERIES - groups.length).map((c) => [c]), ...groups].slice(0, MAX_SUBJECT_QUERIES);
  for (const q of queries) {
    const text = q.length === 1 && codes.includes(q[0]) ? `"${q[0]}"` : q.join(" ");
    try {
      const out = await io.gh(["api", "-X", "GET", "search/issues", "-f", `q=repo:${repo} is:closed ${text}`, "-f", "per_page=10", "--jq",
        ".items[] | {number, title, state_reason, pr: (.pull_request != null), merged: (.pull_request.merged_at != null)} | @json"]);
      for (const it of parseLines(out)) {
        const status = it.pr ? (it.merged ? "merged" : "closed unmerged") : (it.state_reason ? String(it.state_reason) : "closed");
        hit(Number(it.number), { src: "gh", kind: it.pr ? "PR" : "issue", status: codeOf(status.replace(" ", "-")) ? status : "closed", title: oneLine(it.title, 120) }, q);
      }
    } catch (e) { errors.push(`attempts: subject search ${oneLine(e?.message ?? e, 80)}`); }
  }
  if (base && io.git) {
    // one repo-wide log per kind: codes (any), words (all of a group)
    const runs = [...(codes.length ? [{ greps: ["-E", `--grep=${codes.map(reEscape).join("|")}`], groups: codes.map((c) => [c]) }] : []),
      ...(words.length ? [{ greps: ["--all-match", ...words.map((w) => `--grep=${reEscape(w)}`)], groups: [words] }] : [])];
    for (const run of runs) {
      try {
        const out = String(await io.git(["log", "-i", ...run.greps, "-n", "20", "--format=%x1e%H%x1f%s%x1f%b", base]));
        for (const rec of out.split("\x1e").filter((x) => x.trim())) {
          const [, subject = "", msg = ""] = rec.split("\x1f");
          const pr = Number(/Merge pull request #(\d+)/.exec(subject)?.[1] ?? /\(#(\d+)\)\s*$/.exec(subject.trim())?.[1]) || null;
          const hay = `${subject}\n${msg}`.toLowerCase();
          const matched = run.groups.filter((g) => g.every((t) => hay.includes(t.toLowerCase()))).flat();
          if (!pr || !matched.length) continue;
          const named = /^Merge pull request/.test(subject) ? msg.split("\n").map((l) => l.trim()).find(Boolean) ?? subject : subject;
          hit(pr, { src: "git", kind: "PR", status: "merged", title: oneLine(named, 120) }, matched);
        }
      } catch (e) { errors.push(`attempts: subject git log ${oneLine(e?.message ?? e, 80)}`); }
    }
  }
  const rows = [...hits.values()].sort((a, b) => b.matched.length - a.matched.length || b.number - a.number)
    .slice(0, max);
  return { terms, rows, errors };
}

/** #5085: is the Forge Ledger recall CLI (repo or ForgeDock install) and its index there? null when it cannot be probed. */
async function recallStatus(io, dirs, index) {
  if (typeof io?.exists !== "function") return null;
  let cli = false;
  for (const p of [...dirs.filter(Boolean).map((d) => `${d}/bin/recall.mjs`), RECALL_INSTALL]) if (await io.exists(p)) { cli = true; break; }
  if (!cli) return { present: false, reason: "bin/recall.mjs missing" };
  if (!(await io.exists(index))) {
    // #6338: one bounded best-effort build (scripts/build-knowledge-index.mjs --full-rebuild --no-mirror) instead of skipping silently
    const build = typeof io.buildIndex === "function" ? io.buildIndex : index === RECALL_INDEX ? defaultBuildIndex : null; // the default builder only ever targets the real default index
    let built = false;
    try { built = build != null && (await build({ index })) === true && (await io.exists(index)); } catch { /* the reason below says it is missing */ }
    if (!built) return { present: false, reason: "index ~/.forge/index missing" };
  }
  return { present: true, reason: "" };
}

/**
 * Collect the facts for one issue's pack. `io`: {gh, git, exists}; git runs in `cwd` (the lane worktree), base is the
 * base ref; `checkout` (the main checkout, optional) is where repo-fact files absent from the worktree are looked up.
 * Every source is independent and best effort: a failing source is listed in `errors` and contributes nothing.
 */
export async function gatherContextFacts({ io, repo, issue, iss, comments = [], cwd, checkout = null, base, sources = CONTEXT_SOURCES, days = DEFAULT_LEDGER_DAYS, now = Date.now(), pitfalls = [], recallIndex = RECALL_INDEX, milestone = null }) {
  const facts = { issue: Number(issue), links: [], attempts: [], pitfalls: [], ledger: [], facts: [], lanes: [], siblings: [], inflight: [], errors: [], recall: null };
  const body = String(iss?.body ?? "");
  const on = new Set(sources);
  const step = async (name, fn) => { if (!on.has(name)) return; try { await fn(); } catch (e) { facts.errors.push(`${name}: ${oneLine(e?.message ?? e, 120)}`); } };
  const git = (args) => io.git(args, { cwd });

  await step("graph", async () => {
    const rel = new Map();
    const parent = parentOf(body);
    if (parent) rel.set(parent, "parent");
    for (const d of parseDependsOn(stripComments(body), issue)) if (!rel.has(d)) rel.set(d, "depends-on");
    for (const n of bodyLinks(body, repo, issue)) if (!rel.has(n)) rel.set(n, "link");
    let xrefs = [];
    try {
      // forge#4297: a reference from another repo carries that repo's number; only same-repo references are read here
      const own = `/repos/${String(repo).toLowerCase()}`;
      xrefs = String(await io.gh(["api", "--paginate", `repos/${repo}/issues/${issue}/timeline`, "--jq", '.[] | select(.event == "cross-referenced") | "\(.source.issue.repository_url) \(.source.issue.number)"']))
        .split("\n").map((l) => l.trim().split(" ")).filter(([url]) => String(url ?? "").toLowerCase().endsWith(own))
        .map(([, n]) => Number(n)).filter((n) => Number.isSafeInteger(n) && n > 0 && n !== Number(issue));
    } catch (e) { facts.errors.push(`graph: timeline ${oneLine(e?.message ?? e, 80)}`); }
    for (const n of [...new Set(xrefs)].sort(byNum)) if (!rel.has(n)) rel.set(n, "cross-ref");
    if (parent) {
      try {
        const pc = (await readComments(io.gh, repo, parent)).filter(trusted);
        const dec = [...pc].reverse().find((c) => markerOf(c.body) === "DECOMPOSED");
        const subs = dec ? [...String(dec.body).matchAll(/^[ \t]*[-*][ \t]+#(\d+)\b/gm)].map((m) => Number(m[1])) : [];
        for (const s of [...new Set(subs)].sort(byNum)) if (s !== Number(issue) && !rel.has(s)) rel.set(s, "sibling");
      } catch (e) { facts.errors.push(`graph: siblings ${oneLine(e?.message ?? e, 80)}`); }
    }
    facts.siblings = [...rel.entries()].filter(([, r]) => r === "sibling").map(([n]) => n);
    const order = { parent: 0, "depends-on": 1, link: 2, "cross-ref": 3, sibling: 4 };
    const picked = [...rel.entries()].sort((a, b) => order[a[1]] - order[b[1]] || a[0] - b[0]).slice(0, MAX_LINKS);
    for (const [n, r] of picked) {
      let rec;
      try { rec = await readIssue(io.gh, repo, n); } catch { facts.links.push({ number: n, rel: r, title: null, state: null, code: null, result: "unreadable" }); continue; }
      const st = stateOf(rec.body);
      const reason = codeOf(st?.terminalReason), fails = failuresOf(st);
      facts.links.push({ number: n, rel: r, kind: rec.pr ? "pr" : "issue", title: rec.title, state: rec.state, code: outcomeOf(st),
        result: reason ?? (rec.state === "CLOSED" ? closedResult(rec) : null), ...(fails.length ? { failures: fails } : {}), ...(r === "parent" || r === "depends-on" ? { body: stripComments(rec.body) } : {}) });
    }
  });

  await step("attempts", async () => {
    const st = stateOf(body), reason = codeOf(st?.terminalReason), pr = Number(st?.pr);
    if (reason) facts.attempts.push({ kind: "state", ref: `#${issue} FORGE:STATE`, line: `last run ended ${reason}${outcomeOf(st) ? ` (${outcomeOf(st)})` : ""}${failuresOf(st).length ? `; failures ${failuresOf(st).join(", ")}` : ""}${Number.isSafeInteger(pr) && pr > 0 ? `, PR #${pr}` : ""}` });
    for (const c of comments) {
      const m = markerOf(c?.body);
      if (!m || !ATTEMPT_MARKERS.includes(m) || !trusted(c)) continue;
      facts.attempts.push({ kind: m.toLowerCase().replace("_", "-"), ref: `comment ${commentId(c) ?? "?"}`, line: `FORGE:${m}: ${recordLine(c.body)}` });
    }
    const refs = String(await git(["for-each-ref", "--format=%(refname) %(objectname:short)", `refs/forge/salvage/${issue}/`])).split("\n").map((l) => l.trim()).filter(Boolean).sort();
    for (const l of refs) { const [ref, sha] = l.split(" "); facts.attempts.push({ kind: "salvage", ref, line: `salvaged uncommitted work at ${sha ?? "?"} (git diff HEAD ${ref} --stat)` }); }
    // #5085: earlier issues and PRs on the same subject, deduped against the graph (or, with graph off, the body's own links)
    const exclude = [...facts.links.map((l) => l.number), ...bodyLinks(body, repo, issue), ...parseDependsOn(stripComments(body), issue), ...(parentOf(body) ? [parentOf(body)] : [])];
    const sh = await subjectHistory({ io: { gh: io.gh, git }, repo, issue, title: String(iss?.title ?? ""), body, base, exclude });
    facts.errors.push(...sh.errors);
    for (const r of sh.rows) facts.attempts.push({ kind: "subject", ref: `#${r.number}`, line: `[${r.kind}] ${r.status} "${r.title}"; matched ${r.matched.join(", ")}` });
  });
  try { facts.recall = await recallStatus(io, [...new Set([cwd, checkout])], recallIndex); } catch { facts.recall = null; }

  // #4375: already read and selected by the engine from the local ledger (pitfalls.mjs selectPitfalls); no I/O here
  await step("pitfalls", async () => {
    for (const p of Array.isArray(pitfalls) ? pitfalls : []) {
      if (p && typeof p.sig === "string") facts.pitfalls.push({ sig: p.sig, trigger: String(p.trigger ?? ""), lesson: oneLine(p.lesson ?? "", 160), globs: (p.globs ?? []).slice(0, 5), count: Number(p.count) || 1, match: p.match === "files" ? "files" : "repo" });
    }
  });

  // The file-path ledger walk (merged PRs on the issue's named paths) and each PR's trusted records, shared by the ledger
  // and facts sources (#4401): run once per gather, and only when a source that needs them is on.
  const paths = namedPaths(body);
  let walked = null;
  const walk = () => (walked ??= (async () => {
    if (!paths.length || !base) return [];
    const since = new Date(now - days * 86400000).toISOString().slice(0, 10);
    const out = String(await git(["log", "--first-parent", `--since=${since}`, "--format=%x1e%H%x1f%s%x1f%b%x1f", "--name-only", base, "--", ...paths]));
    return out.split("\x1e").filter((x) => x.trim()).map((rec) => {
      const [sha, subject = "", msg = "", files = ""] = rec.split("\x1f");
      const pr = Number(/Merge pull request #(\d+)/.exec(subject)?.[1] ?? /\(#(\d+)\)\s*$/.exec(subject)?.[1]) || null;
      return { sha: sha.trim(), subject: subject.trim(), msg, pr, files: files.split("\n").map((f) => f.trim()).filter(Boolean),
        revert: /^Revert\b/.test(subject.trim()) || /\/revert-\d+-/.test(subject) || /^This reverts commit [0-9a-f]{7,40}/m.test(msg) };
    });
  })());
  const prReads = new Map();
  const prInfo = (n) => {
    if (!prReads.has(n)) prReads.set(n, (async () => {
      const pr = JSON.parse(String(await io.gh(["api", `repos/${repo}/pulls/${n}`, "--jq", "{title, body, head: .head.ref}"])));
      const linked = Number(/issue-(\d+)/.exec(String(pr.head ?? ""))?.[1] ?? /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)/i.exec(String(pr.body ?? ""))?.[1]) || null;
      const recs = [...(await readComments(io.gh, repo, n)), ...(linked ? await readComments(io.gh, repo, linked) : [])].filter(trusted);
      return { title: pr.title, linked, recs };
    })());
    return prReads.get(n);
  };
  const ledgerPrs = async () => (await walk()).filter((x) => x.pr || x.revert).slice(0, MAX_LEDGER_PRS);

  await step("ledger", async () => {
    const symbols = issueSymbols(body);
    const commits = await walk();
    if (!commits.length) return;
    const reverts = commits.filter((c) => c.revert);
    const revertedBy = (c) => reverts.find((r) => r !== c && ((c.pr && (new RegExp(`#${c.pr}\\b`).test(`${r.subject}\n${r.msg}`) || new RegExp(`/revert-${c.pr}-`).test(r.subject))) || r.msg.includes(c.sha) || r.msg.includes(c.sha.slice(0, 12))));
    for (const c of await ledgerPrs()) {
      let title = c.subject, notes = [];
      const reverted = c.revert ? null : revertedBy(c);
      if (c.pr) {
        try {
          const pr = await prInfo(c.pr);
          title = oneLine(pr.title ?? title, 120);
          for (const r of pr.recs) {
            const m = markerOf(r.body);
            if (m === "DECISION") notes.push(...String(r.body).split("\n").slice(1).map((l) => oneLine(l, 160)).filter((l) => l && !l.startsWith("#")).map((l) => `decision: ${l}`));
            if (m === "CONTRACT") for (const d of parseContractComment(r.body)?.contract?.decisions ?? []) notes.push(oneLine(`decision ${d?.id ?? ""}: ${d?.choice ?? ""}`, 160));
            if (m === "REVIEW") notes.push(...String(r.body).split("\n").filter((l) => /^- `[\w.-]+`:/.test(l.trim())).map((l) => oneLine(`finding ${l.trim().slice(2)}`, 160)));
          }
        } catch (e) { facts.errors.push(`ledger: PR #${c.pr} ${oneLine(e?.message ?? e, 80)}`); }
      }
      const named = [...new Set(notes)].filter((n) => namesSymbol(n, symbols));
      const titleNames = namesSymbol(`${title}\n${c.subject}`, symbols);
      if (!(c.revert || reverted || named.length || titleNames)) continue;
      facts.ledger.push({ pr: c.pr, sha: c.sha.slice(0, 12), title, revert: c.revert, reverted: reverted ? reverted.sha.slice(0, 12) : null, files: c.files.slice(0, 4), notes: named.slice(0, 2) });
    }
  });

  await step("facts", async () => {
    // #4401: FORGE:FACTS of earlier lanes: this issue's own attempts (newest first), then merged PRs on the issue's files
    // whose record names an overlapping file. Only trusted comments; a malformed record contributes nothing.
    const seen = new Set();
    const add = (rec, ref, n, pr) => {
      const key = JSON.stringify(rec);
      if (!rec || seen.has(key) || facts.lanes.length >= MAX_FACT_LANES) return;
      seen.add(key);
      facts.lanes.push({ ref, issue: n, pr, ...rec });
    };
    for (const c of [...comments].reverse()) if (trusted(c)) add(parseFactsComment(c?.body), `#${issue} earlier attempt`, Number(issue), null);
    // #5340: siblings first: the FORGE:FACTS of the lane's siblings (same parent, same milestone), whatever files they touched,
    // and what in-flight sibling lanes declared they will add on shared surfaces (host declarations).
    let ms = [];
    if (milestone) { try { ms = JSON.parse(String(await io.gh(["issue", "list", "-R", repo, "--milestone", String(milestone), "--state", "all", "--limit", "40", "--json", "number"]))).map((x) => Number(x?.number)); } catch (e) { facts.errors.push(`facts: milestone ${oneLine(e?.message ?? e, 80)}`); } }
    facts.siblings = [...new Set([...facts.siblings, ...ms])].filter((n) => Number.isSafeInteger(n) && n > 0 && n !== Number(issue)).sort(byNum);
    for (const n of facts.siblings.slice(0, MAX_SIBLING_READS)) {
      try { for (const c of [...(await readComments(io.gh, repo, n))].reverse().filter(trusted)) add(parseFactsComment(c?.body), `#${n} sibling`, n, null); } catch (e) { facts.errors.push(`facts: sibling #${n} ${oneLine(e?.message ?? e, 80)}`); }
    }
    try { facts.inflight = ((await io.declared?.({ repo, except: issue })) ?? []).slice(0, MAX_SIBLING_READS); } catch (e) { facts.errors.push(`facts: in-flight ${oneLine(e?.message ?? e, 80)}`); }
    const overlaps = (files) => files.some((f) => paths.some((p) => f === p || f.startsWith(`${p.replace(/\/+$/, "")}/`) || p.startsWith(`${f}/`)));
    let prs = [];
    try { prs = await ledgerPrs(); } catch (e) { facts.errors.push(`facts: ledger ${oneLine(e?.message ?? e, 80)}`); }
    for (const c of prs) {
      if (!c.pr || facts.lanes.length >= MAX_FACT_LANES) continue;
      let pr;
      try { pr = await prInfo(c.pr); } catch (e) { facts.errors.push(`facts: PR #${c.pr} ${oneLine(e?.message ?? e, 80)}`); continue; }
      for (const r of [...pr.recs].reverse()) {
        const rec = parseFactsComment(r.body);
        if (rec && overlaps(rec.files)) add(rec, `${pr.linked ? `#${pr.linked}, ` : ""}PR #${c.pr}`, pr.linked, c.pr);
      }
    }
    // #4400: the .forge/ caches are untracked, so a fresh lane worktree lacks them: the main checkout is the fallback
    for (const p of REPO_FACT_FILES) {
      for (const d of [...new Set([cwd, checkout].filter(Boolean))]) if (await io.exists(`${d}/${p}`)) { facts.facts.push(p); break; }
    }
  });
  return facts;
}

// ---- compile (pure) ----

// forge#4297: codes are re-checked here too, so facts read back from the cache get the same whitelist
const linkLine = (l) => { const fails = (Array.isArray(l.failures) ? l.failures : []).map(codeOf).filter(Boolean), res = codeOf(l.result);
  return `- #${l.number} [${l.rel}${l.kind === "pr" ? ", PR" : ""}] ${l.state ?? "?"}${l.title ? ` "${l.title}"` : ""}${codeOf(l.code) ? `; outcome ${l.code}` : ""}${res ? `; ${res}` : ""}${fails.length ? `; failures ${fails.join(", ")}` : ""}`; };
const pitfallLine = (p) => `- [${p.trigger}] ${oneLine(p.lesson, 160)}${p.globs?.length ? ` (${p.globs.join(", ")})` : ""}; seen ${p.count}×`;
const ledgerLine = (p) => `- ${p.pr ? `PR #${p.pr}` : "commit"} ${p.sha}${p.revert ? " [revert]" : ""}${p.reverted ? ` [reverted by ${p.reverted}]` : ""} "${p.title}"${p.files?.length ? ` (${p.files.join(", ")})` : ""}${p.notes?.length ? ` — ${p.notes.join("; ")}` : ""}`;

/** #5347: the files earlier merged PRs on the issue's symbols touched (the ledger's), unique, at most 8: the builder's cheap answer to "where to look". */
const packFiles = (facts) => [...new Set((facts.ledger ?? []).flatMap((p) => p.files ?? []))].slice(0, 8);

/**
 * The pack text for `facts`, ranked: explicit links (parent > Depends on > body links > cross-references > siblings),
 * prior attempts, recurring pitfalls of the repo (#4375, in the engine's selected order), the symbol ledger (newest first), repo-fact pointers. One line per item; a parent or dependency also
 * carries its full body when it fits. Items that do not fit `budgetBytes` are dropped whole and counted in `truncated`.
 * `pitfalls` lists the kept pitfalls ({sig, match}) for the run log (#4375).
 * @returns {{text:string, bytes:number, items:number, truncated:number, dropped_bytes:number, sources:object, found:object, hash:string|null, pitfalls:object[]}}
 */
export function compileContextPack(facts, { budgetBytes = DEFAULT_CONTEXT_BYTES, sources = CONTEXT_SOURCES } = {}) {
  const on = new Set(sources);
  const cand = [];
  if (on.has("graph")) for (const l of facts?.links ?? []) cand.push({ src: "graph", line: linkLine(l), full: l.body ? `${linkLine(l)}\n${l.body.split("\n").map((x) => `  > ${x}`).join("\n")}` : null });
  if (on.has("attempts")) for (const a of facts?.attempts ?? []) cand.push({ src: "attempts", line: `- ${a.ref}: ${oneLine(a.line)}` });
  if (on.has("pitfalls")) for (const p of facts?.pitfalls ?? []) cand.push({ src: "pitfalls", line: pitfallLine(p), pit: { sig: p.sig, match: p.match } });
  if (on.has("ledger")) for (const p of facts?.ledger ?? []) cand.push({ src: "ledger", line: ledgerLine(p) });
  if (on.has("facts")) {
    // #4401: earlier lanes' facts by kind (rejected approaches first, across lanes), then the repo-fact file pointers
    // #5340: siblings first: what in-flight siblings declared they will add, then merged siblings' facts, then the rest
    for (const d of facts?.inflight ?? []) cand.push({ src: "facts", line: oneLine(`- #${d.issue} (in flight, sibling) will touch shared surface ${(d.surfaces ?? []).join(", ")}${d.paths?.length ? `: ${d.paths.slice(0, 6).join(", ")}` : ""}`) });
    const sib = new Set(facts?.siblings ?? []);
    const all = (facts?.lanes ?? []).map((l) => ({ sib: sib.has(l.issue), lines: factsLines(l, l.ref) }));
    for (const group of [all.filter((l) => l.sib), all.filter((l) => !l.sib)]) for (const k of FACTS_RANK) for (const l of group) for (const line of l.lines[k]) cand.push({ src: "facts", line: oneLine(line) });
    for (const f of facts?.facts ?? []) cand.push({ src: "facts", line: `- ${f} (repo facts file; read it if relevant)` });
  }
  const found = Object.fromEntries(CONTEXT_SOURCES.map((s) => [s, cand.filter((c) => c.src === s).length]));
  const recall = facts?.recall && typeof facts.recall === "object" ? { present: Boolean(facts.recall.present), reason: oneLine(facts.recall.reason ?? "", 80) } : null;
  const empty = { text: "", bytes: 0, items: 0, truncated: 0, sources: Object.fromEntries(CONTEXT_SOURCES.map((s) => [s, 0])), found, hash: null, pitfalls: [], recall, files: [] };
  if (!cand.length) return empty;
  const titles = { graph: "Linked issues and PRs", attempts: "Prior attempts (this issue and the same subject)", pitfalls: "Recurring pitfalls in this repo (past rework)", ledger: "Merged PRs on the same symbols (reverts, decisions, findings)", facts: "Facts from earlier lanes and repo facts" };
  const head = `Context pack for #${facts.issue}`;
  const size = (s) => Buffer.byteLength(s, "utf8");
  const kept = [];
  let used = size(head) + 1, truncated = 0, droppedBytes = 0;
  for (const c of cand) {
    const secCost = kept.some((k) => k.src === c.src) ? 0 : size(`\n${titles[c.src]}:`) + 1;
    const pick = [c.full, c.line].find((t) => t && used + secCost + size(t) + 1 <= budgetBytes);
    if (!pick) { truncated++; droppedBytes += size(c.line ?? c.full ?? ""); continue; }
    kept.push({ src: c.src, text: pick, pit: c.pit });
    used += secCost + size(pick) + 1;
  }
  if (!kept.length) return { ...empty, truncated, dropped_bytes: droppedBytes };
  const parts = [head];
  for (const s of CONTEXT_SOURCES) {
    const rows = kept.filter((k) => k.src === s);
    if (rows.length) parts.push(`\n${titles[s]}:`, ...rows.map((r) => r.text));
  }
  const text = parts.join("\n");
  return { text, bytes: size(text), items: kept.length, truncated, dropped_bytes: droppedBytes, sources: Object.fromEntries(CONTEXT_SOURCES.map((s) => [s, kept.filter((k) => k.src === s).length])), found, hash: hash12(text), pitfalls: kept.filter((k) => k.pit).map((k) => k.pit), recall, files: packFiles(facts) };
}

/** The pack text without its pitfalls section (#4375: pitfalls are local only and never posted). */
export function publicPackText(text) {
  const out = [];
  let skip = false;
  for (const l of String(text ?? "").split("\n")) {
    if (/^[^\s-].*:$/.test(l)) skip = l === "Recurring pitfalls in this repo (past rework):";
    else if (skip && l === "") skip = false;
    if (!skip) out.push(l);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
}

/** The collapsed FORGE:CONTEXT issue record body (without the marker); pitfalls show as a count only (#4375). */
export function renderContextRecord(pack, { mode, laneType: lt }) {
  const src = CONTEXT_SOURCES.map((s) => `${s} ${pack.sources?.[s] ?? 0}/${pack.found?.[s] ?? 0}`).join(", ");
  return `<details><summary>Context pack: ${pack.items} item(s), ${pack.bytes} bytes, ${pack.truncated} dropped (mode ${mode}, lane ${lt}, hash ${pack.hash})</summary>\n\nSources (included/found): ${src}${pack.sources?.pitfalls ? " (pitfalls are local only, not shown)" : ""}${pack.recall && !pack.recall.present ? `\n\nRecall index: absent (${pack.recall.reason || "unknown"}); subject history comes from live search.` : ""}\n\n~~~~text\n${noComments(publicPackText(pack.text)).replace(/~~~~/g, "~~~")}\n~~~~\n</details>`;
}

/**
 * The pack for one run: read from the cache (`cacheDir`, keyed by issue + base head SHA + config + `stamp` {scope, attempts}) or gathered
 * and compiled, then cached. `gather` returns the facts; `fs` is {read, write, rename?, list?, rm?}. A gather that
 * reported source errors is not cached (#4298), the write goes through a temp file and a rename, and the issue's other
 * cached packs are pruned. A cache miss or any write/rename/prune failure is not an error.
 */
export async function contextPackFor({ cfg, issue, repo = null, headSha, cacheDir, fs, gather, stamp = {} }) {
  const name = cacheDir && headSha ? contextPackCacheKey(issue, headSha, cfg, stamp, repo) : null;
  const file = name ? join(cacheDir, name) : null;
  if (file && fs?.read) {
    try { const c = JSON.parse(await fs.read(file)); if (c?.pack && typeof c.pack.text === "string") return { ...c, cached: true }; } catch { /* miss */ }
  }
  const facts = await gather();
  const out = { pack: compileContextPack(facts, cfg), errors: facts?.errors ?? [] };
  if (file && fs?.write && !out.errors.length) await cachePack(fs, cacheDir, file, name, runLogKey(issue, repo), JSON.stringify(out));
  return { ...out, cached: false };
}

async function cachePack(fs, cacheDir, file, name, key, text) {
  try {
    if (typeof fs.rename === "function") {
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.write(tmp, text);
      await fs.rename(tmp, file);
    } else await fs.write(file, text);
  } catch { return; /* cache is optional */ }
  if (typeof fs.list !== "function" || typeof fs.rm !== "function") return;
  try {
    const prefix = `context-${key}-`;
    for (const f of await fs.list(cacheDir)) {
      if (f !== name && f.startsWith(prefix) && f.endsWith(".json")) { try { await fs.rm(join(cacheDir, f)); } catch { /* best effort */ } }
    }
  } catch { /* best effort */ }
}
