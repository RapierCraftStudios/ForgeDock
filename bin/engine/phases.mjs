/**
 * Declarative phase table for the headless work-on pipeline. The ENGINE (not an
 * LLM) chooses the next phase via pickPhase. Each phase's outcome is read from
 * GitHub/git AFTER the run (detectOutcome); the runner's return is advisory.
 * @typedef ... (see plan "Shared types")
 */

// forge#2378: marker/label strings are single-sourced from packages/protocol's
// phase registry (itself derived from RESERVED_TYPES' completionSentinel fields
// where available) — do NOT reintroduce inline "FORGE:..."/"INVESTIGATION:..."/
// "workflow:merged" literals in this file. bin/hooks/interactive-engine.mjs
// imports the identical registry, so the two can no longer drift apart the way
// they did in forge#2375/PR#2395.
import { PHASE_MARKERS } from "../../packages/protocol/src/phases.js";
// forge#3833: closed outcome-code enum; every code below comes from structured evidence, never `detail` prose.
import { OUTCOME_CODES as OC } from "./outcome-codes.mjs";
import { parseState } from "./state.mjs";
import { hasSection } from "../lean/statuscomment.mjs";

// forge#2261: "engine-error" is a distinct terminal reason for engine/tool-level
// failures (e.g. an exhausted retry loop where the runner itself never once
// succeeded, or a fail-fast CLI_BACKEND_FAILED/NO_API_KEY/NO_SDK throw) — kept
// separate from "needs-human" so it is never misclassified as a genuine
// human-judgment block by /orchestrate's classify_predecessor_state().
//
// forge#2379: "awaiting-merge" mirrors the `workflow:awaiting-merge` label
// commands/work-on/remediate.md's Phase M8 sets on a HELD-AWAITING-MERGE
// re-gate outcome (a clean re-review that didn't clear the #1809 Q1 auto-land
// bar) — already recognized as a terminal state by work-on.md's Universal
// Phase Dispatcher; this just gives the `remediate` phase's detectOutcome a
// matching engine-level terminal reason to report instead of overloading
// "needs-human" (which would misrepresent a clean-but-unmet-bar re-review as
// a fresh human-judgment escalation).
export const TERMINAL_REASONS = ["merged", "invalid", "needs-human", "decomposed", "engine-error", "awaiting-merge", "phase-complete"];
// forge#3545: "phase-complete" is close's CLOSE_RESULT PHASE_COMPLETE exit: the PR
// merged but later phases of a multi-phase issue remain, so the issue is
// deliberately left OPEN (FORGE:PHASE:COMPLETE posted). Distinct from "merged"
// (nothing shipped-and-closed) and "awaiting-merge" (no PR merged yet).

/**
 * Trust predicate for FORGE marker comments (forge#3542) — a JS port of
 * `scripts/trusted-comments.sh`, the ONE predicate the specs use. A comment is
 * trusted when
 *   - its `author_association` is in FORGE_TRAIL_TRUSTED_ASSOCIATIONS
 *     (default OWNER,MEMBER,COLLABORATOR; an explicitly EMPTY value trusts no
 *     association — `??`, not `||`), OR
 *   - its `user.type` is "Bot" (a GitHub App installation always reports
 *     association NONE), OR
 *   - its `user.login` is in FORGE_TRAIL_TRUSTED_LOGINS (default empty).
 * A comment carrying no author data at all (a bare string, `{body}` only) is
 * UNTRUSTED: fail closed.
 */
export function isTrustedComment(c) {
  if (!c || typeof c !== "object") return false;
  return isTrustedActor({ association: c.author_association, type: c.user?.type, login: c.user?.login });
}

/**
 * The ONE actor predicate behind `isTrustedComment` and the issue-body
 * FORGE:STATE gate (projector). `association` is the GitHub author association,
 * `type` the actor's `__typename`/`user.type` ("Bot", "User"...), `login` its
 * login. Missing fields fail closed.
 */
export function isTrustedActor({ association, type, login } = {}) {
  const list = (v) => String(v).split(",").map((x) => x.trim()).filter(Boolean);
  const assoc = list(process.env.FORGE_TRAIL_TRUSTED_ASSOCIATIONS ?? "OWNER,MEMBER,COLLABORATOR");
  const logins = list(process.env.FORGE_TRAIL_TRUSTED_LOGINS ?? "");
  return assoc.includes(association ?? "")
    || (type ?? "") === "Bot"
    || logins.includes(login ?? "");
}

/**
 * Fetch the issue's comments, keeping ONLY trusted ones (forge#3542). Returns
 * `{ comments }`: an array of trusted comment bodies, preserving per-comment
 * boundaries and chronological order. Every marker gate below goes through
 * `markedComments()`/`hasMarker()`/`latestMarked()`, which additionally require
 * the marker to be ANCHORED (typed header leading, sentinel on its own line) —
 * prose that merely quotes a marker never matches.
 *
 * The `--jq` query asks `gh` for one JSON object per comment
 * (`{body, author_association, user:{type,login}}`, paginated, one per line); a
 * single JSON array of such objects is also accepted. Anything unparsable, or a
 * comment without author data, yields no trusted comment (fail closed) — there is
 * deliberately no "trust unauthored" escape hatch; tests supply authored comments.
 */
async function issueMarkers(issue, io) {
  // `--paginate` so an issue with >30 comments still exposes its newest trail;
  // `{...} | @json` emits one JSON document per line per page, which (unlike
  // `[.[]]`, one array per page) concatenates safely across pages.
  const out = await io.gh(["api", "--paginate", `repos/{owner}/{repo}/issues/${issue}/comments`, "--jq",
    ".[] | {body, author_association, user: {type: .user.type, login: .user.login}} | @json"]);
  const text = out || "";
  let raw = null;
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) raw = parsed;
  } catch { /* not a single JSON document — try one JSON value per line */ }
  if (!raw) {
    try {
      const vals = text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
      // Tolerate a line that is itself an array (concatenated pages).
      if (vals.length > 0) raw = vals.flatMap((v) => (Array.isArray(v) ? v : [v]));
    } catch { /* fall through */ }
  }
  const comments = (raw || [])
    .filter((c) => c && typeof c === "object" && typeof c.body === "string" && isTrustedComment(c))
    .map((c) => c.body);
  return { comments };
}

/** Non-terminal held-resume record (remediate.md Phase M8, forge#3685): header and sentinel are the same line; never a COMPLETE marker. */
const REMEDIATION_HELD_MARKER = "FORGE:REMEDIATION_HELD";
/** Non-terminal deferral record (remediate.md Phase M0 liveness step): a live earlier run holds the lease. Never a COMPLETE/trail marker. */
const REMEDIATION_DEFERRED_MARKER = "FORGE:REMEDIATION_DEFERRED";
/** Per-dispatch record the engine posts on every remediate dispatch (forge#3807): scopes a DEFERRED record to its own dispatch. Never a COMPLETE/trail marker. */
const REMEDIATION_DISPATCH_MARKER = "FORGE:REMEDIATION_DISPATCH";
/** Lease holder ids the engine mints (`cli_<host>_<pid>`) are passed to remediate only when they match this shape (same as remediate-liveness.sh). */
const LEASE_HOLDER_RE = /^[A-Za-z0-9._-]{1,128}$/;
const reEscape = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** True when `body` STARTS with the typed header `<!-- {header}` (e.g. `FORGE:BUILDER`). */
function startsWithHeader(body, header) {
  return typeof body === "string" && new RegExp(`^\\s*<!--\\s*${reEscape(header)}(?![A-Za-z0-9_])`).test(body);
}
/** True when `body` carries `<!-- {sentinel} -->` as a full line of its own. */
function hasSentinelLine(body, sentinel) {
  return new RegExp(`^[ \\t]*<!--[ \\t]*${reEscape(sentinel)}[ \\t]*-->[ \\t]*$`, "m").test(body);
}
/**
 * Trusted comments that START with `header` AND carry `sentinel` as a full line.
 * The sentinel is not required to be the LAST line: `FORGE:BUILDER:COMPLETE` is
 * appended in place to an existing builder comment (validate.md Phase V5).
 */
function markedComments(comments, header, sentinel) {
  return comments.filter((b) => startsWithHeader(b, header) && hasSentinelLine(b, sentinel));
}
function hasMarker(comments, header, sentinel) { return markedComments(comments, header, sentinel).length > 0; }
/** Newest marked comment, or null. */
function latestMarked(comments, header, sentinel) {
  const all = markedComments(comments, header, sentinel);
  return all.length ? all[all.length - 1] : null;
}
/**
 * Cycle boundary (forge#3657). `--retry` on a phase-complete run starts a new
 * cycle; the engine publishes `<!-- FORGE:CYCLE: n -->` so builder evidence from
 * earlier cycles (branch, merged PR) is not re-adopted. Callers pass TRUSTED
 * comments only (issueMarkers), so an untrusted comment cannot move the boundary.
 */
export function cycleMarker(n) { return `<!-- FORGE:CYCLE: ${n} -->`; }
const CYCLE_RE = /^[ \t]*<!--[ \t]*FORGE:CYCLE:[ \t]*(\d+)[ \t]*-->[ \t]*$/m;
function cycleNumber(body) {
  if (!startsWithHeader(body, "FORGE:CYCLE")) return null;
  const m = String(body).match(CYCLE_RE);
  return m ? Number(m[1]) : null;
}
/** Comments after the newest cycle marker; all comments when none is present. */
export function sliceToCurrentCycle(comments) {
  for (let i = comments.length - 1; i >= 0; i--) {
    if (cycleNumber(comments[i]) !== null) return comments.slice(i + 1);
  }
  return comments;
}
/**
 * Next cycle number: one past the higher of the newest trusted FORGE:CYCLE on
 * GitHub and `localCycles` (the local RUN_NEXT_CYCLE count). A rehydrated log
 * never replays RUN_NEXT_CYCLE, so the local count alone can reset to 0 while
 * GitHub already carries markers. Errors propagate (caller fails closed).
 */
export async function nextCycleNumber(issue, localCycles, io) {
  return Math.max(await newestCycle(issue, io), localCycles) + 1;
}
/**
 * Highest trusted FORGE:CYCLE number on the issue (0 when none). Reads only
 * trusted comments via issueMarkers/cycleNumber; errors propagate so the caller
 * fails closed (forge#3931: hydration must not reset on an unreadable trail).
 */
export async function newestCycle(issue, io) {
  const { comments } = await issueMarkers(issue, io);
  let highest = 0;
  for (const body of comments) {
    const c = cycleNumber(body);
    if (c !== null && c > highest) highest = c;
  }
  return highest;
}
/**
 * Idempotently publish the FORGE:CYCLE marker for cycle `n`: skipped when the
 * newest trusted cycle marker already is `n` (crash between post and the log
 * append retries safely). Errors propagate so the caller can fail closed.
 */
export async function postCycleMarker(issue, n, io) {
  const { comments } = await issueMarkers(issue, io);
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = cycleNumber(comments[i]);
    if (c !== null) { if (c === n) return { posted: false }; break; }
  }
  await io.gh(["issue", "comment", String(issue), "--body", cycleMarker(n)]);
  return { posted: true };
}

/**
 * Acceptance-gate state (build.md B6.5; forge#3545). `FORGE:BUILDER:COMPLETE` is
 * appended at validate V5, BEFORE the gate runs, so the marker alone is not proof
 * the build passed. Newest marker wins, by comment ORDER (never blob presence):
 * `FORGE:ACCEPTANCE_GATE:PASSED` => "pass"; `:FAILED`, `:BLOCKED` or a
 * `FORGE:BUILD_BLOCKED` comment => "blocked"; none => "none" (legacy / crash
 * paths keep their prior behaviour). `comments` are trusted bodies, oldest first.
 * Stays fail-closed by design. A blocked state clears only via a newer PASSED, which a
 * re-invocation posts: build.md B0 "gate resume" re-enters B6.5 instead of returning
 * ALREADY_DONE when the newest gate marker is blocked (forge#3725).
 */
function latestGateState(comments) {
  return latestGateMarker(comments).state;
}
/**
 * Single newest-first scan used by latestGateState. Returns the newest gate marker's state and its comment index
 * (`{state: "none", index: -1}` when there is none).
 */
function latestGateMarker(comments) {
  const gate = "FORGE:ACCEPTANCE_GATE";
  for (let i = comments.length - 1; i >= 0; i--) {
    const b = comments[i];
    if (startsWithHeader(b, "FORGE:BUILD_BLOCKED")) return { state: "blocked", index: i };
    if (!startsWithHeader(b, gate)) continue;
    // :DEGRADED is pass-class (forge#3628): the build completed, and review gates the merge on the degraded paths.
    if (hasSentinelLine(b, `${gate}:PASSED`) || hasSentinelLine(b, `${gate}:DEGRADED`)) return { state: "pass", index: i };
    if (hasSentinelLine(b, `${gate}:FAILED`) || hasSentinelLine(b, `${gate}:BLOCKED`)) return { state: "blocked", index: i };
  }
  return { state: "none", index: -1 };
}
/**
 * Investigation exit evidence (forge#3534): a trusted comment led by
 * `<!-- FORGE:INVESTIGATION:DELIVERABLES -->` as a full line. Anchored like every
 * other marker, so the string quoted inside another comment never counts.
 */
function hasInvestigationMarker(comments) {
  const m = PHASE_MARKERS.build.investigationMarker;
  return hasMarker(comments, m, m);
}
/**
 * forge#3534 (SEC-3716-1): does the issue carry a trusted current-cycle investigation exit marker?
 * The implement child closes an investigation issue itself (CLOSED, no `workflow:merged`), so the
 * engine's divergence guard must not read that as a dead issue before build.reconcile runs.
 * Fail closed: any fetch error means "no marker" (the guard then behaves as before).
 */
export async function hasInvestigationExit(issue, io) {
  try {
    const { comments } = await issueMarkers(issue, io);
    return hasInvestigationMarker(sliceToCurrentCycle(comments));
  } catch { return false; }
}
/** close.md C2 PHASE_COMPLETE evidence in the current cycle (forge#3545). */
function hasPhaseComplete(comments) {
  return hasMarker(comments, "FORGE:PHASE:COMPLETE", "FORGE:PHASE:COMPLETE");
}

/**
 * close.md's own idempotency key: a trusted FORGE:TRAJECTORY comment (or, #5592, a section of the FORGE:STATUS comment). Shared by close.reconcile
 * and close.detectOutcome so the two cannot drift. Throws on fetch error; callers fail closed.
 */
async function hasTrajectory(issue, io) {
  const { comments } = await issueMarkers(issue, io);
  return comments.some((b) => hasSection(b, "FORGE:TRAJECTORY"));
}

/**
 * forge#3772: investigation close evidence, shared by close.reconcile and close.detectOutcome.
 * A trusted FORGE:TRAJECTORY, or a trusted current-cycle FORGE:PHASE:COMPLETE (multi-phase body).
 * Throws on fetch error; callers fail closed.
 */
async function hasInvestigationCloseEvidence(issue, io) {
  const { comments } = await issueMarkers(issue, io);
  return comments.some((b) => hasSection(b, "FORGE:TRAJECTORY"))
    || hasPhaseComplete(sliceToCurrentCycle(comments));
}

/** A SIZE_OVERRIDE needs a non-empty justification — the first non-blank, non-HTML-comment line after the marker line. */
function overrideHasJustification(body) {
  const lines = String(body).replace(/\r\n/g, "\n").split("\n");
  return lines.slice(1).some((l) => l.trim() !== "" && !l.trimStart().startsWith("<!--"));
}

/**
 * forge#3862 / forge#3932: does trusted GitHub state show a REVOKED decomposition?
 * Revoked = a trusted `<!-- FORGE:DECOMPOSED:REVOKED -->` comment newer than the newest
 * trusted `FORGE:DECOMPOSED` comment (or one with no `FORGE:DECOMPOSED` left). The revocation
 * alone is the operator's explicit signal: the size gate that once required a justified
 * `FORGE:SIZE_OVERRIDE` alongside it is gone, so no override clause remains. An untrusted
 * revocation never counts. Fail closed: an unreadable comment trail is `false`, never "revoked".
 */
export async function decompositionRevoked(issue, io) {
  let comments;
  try { comments = (await issueMarkers(issue, io)).comments; } catch { return false; }
  const last = (pred) => { for (let i = comments.length - 1; i >= 0; i--) if (pred(comments[i])) return i; return -1; };
  const revokedAt = last((c) => startsWithHeader(c, "FORGE:DECOMPOSED:REVOKED"));
  if (revokedAt < 0) return false;
  // `startsWithHeader` also matches `FORGE:DECOMPOSED:REVOKED` for the header `FORGE:DECOMPOSED` (":" ends
  // the identifier), so the live decomposition record is the newest one that is not the revocation itself.
  const decomposedAt = last((c) => startsWithHeader(c, "FORGE:DECOMPOSED") && !startsWithHeader(c, "FORGE:DECOMPOSED:REVOKED"));
  return decomposedAt <= revokedAt;
}

/** Read one issue's REST record (`state`, `body`, author provenance). Throws on a failed read; null on unparsable/non-object output. */
/** #6658: a `tracking` / `epic` issue never closes, so a `Child of` / `Depends on #T` reference to it is not a blocking edge. */
export const TRACKER_LABELS = ["tracking", "epic"];
export const isTrackerLabels = (labels) => (Array.isArray(labels) ? labels : []).some((l) => TRACKER_LABELS.includes(String(l?.name ?? l).toLowerCase()));

async function readIssueRecord(n, io) {
  const out = String((await io.gh(["api", `repos/{owner}/{repo}/issues/${n}`])) ?? "").trim();
  if (!out) return { empty: true };
  try {
    const j = JSON.parse(out);
    return j && typeof j === "object" && !Array.isArray(j) ? j : null;
  } catch { return null; }
}

// A declaration line: optional list marker, optional bold, "Depends on" or "Blocked by" (any case), then one linear run of blanks, colons
// and bold markers (no chained quantifiers: #4517), then a list of `#N` (#4121, #4506). The list is `#N` items joined by `,` `&` `and` `or`
// (each item may carry a parenthetical note, whose own `#N` are prose); any other text ends it, so a trailing
// "see #99", "Fixes #12", a code span or a sentence never adds an edge (release review #4515).
const DEPENDS_ON_RE = /^[ \t]*(?:[-*+][ \t]+)?(?:\*\*|__)?(?:depends on|blocked by)[ \t:*_]*(#\d+\b[^\n]*)/gim;
const DEP_ITEM_RE = /^(?<![\w/])#(\d+)\b(?:[ \t]*\([^()\n]*\))?/;
const DEP_JOIN_RE = /^[ \t]*(?:,[ \t]*(?:(?:and|or)\b[ \t]*)?|&[ \t]*|(?:and|or)\b[ \t]*)/i;

/** The `#N` list at the start of a declaration's tail: items and joiners only, stopping at the first other text. */
function dependsOnList(tail) {
  const out = [];
  let rest = tail;
  for (;;) {
    const item = DEP_ITEM_RE.exec(rest);
    if (!item) break;
    out.push(Number(item[1]));
    rest = rest.slice(item[0].length);
    const join = DEP_JOIN_RE.exec(rest);
    if (!join || !/^#\d/.test(rest.slice(join[0].length))) break;
    rest = rest.slice(join[0].length);
  }
  return out;
}

/**
 * Issue numbers an issue body declares it waits on: `**Depends on**: #X`, `**Depends on** #X, #Y`, `Depends on #X`,
 * `- Depends on: #X and #Y`, `Depends on #X (why) and #Y (why)`, `Blocked by #X`. Only declaration lines count, and on
 * them only the leading `#N` list; a mid-line or trailing mention is prose. Shared by the engine's admission
 * (`openDependency`) and `forgedock orchestrate` so both agree on what blocks what.
 * @returns {number[]} unique, positive, never `issue` itself
 */
export function parseDependsOn(body, issue = null) {
  const out = new Set();
  for (const m of String(body ?? "").replace(/\r\n/g, "\n").matchAll(DEPENDS_ON_RE)) {
    for (const n of dependsOnList(m[1])) out.add(n);
  }
  return [...out].filter((n) => Number.isSafeInteger(n) && n > 0 && n !== Number(issue));
}

/**
 * forge#3932: does the issue declare a `Depends on` / `Blocked by` dependency that is still OPEN?
 * Honoured only when the issue BODY's author is trusted (`isTrustedComment`: OWNER/MEMBER/COLLABORATOR,
 * Bot, or FORGE_TRAIL_TRUSTED_LOGINS) and only for a declaration line's leading `#N` list as `parseDependsOn` reads it (mid-line
 * and trailing prose is ignored). A self-reference is ignored. Returns `null` (nothing blocking), `{ open: [N, ...] }`, or `{ unreadable: true, detail }`
 * when the issue or a declared dependency cannot be read (fail closed: the caller refuses the run).
 * An empty read of the issue itself means "no body to trust" and yields `null`.
 */
export async function openDependency(issue, io, { lane = null } = {}) {
  const satisfied = [];
  const prsOnLane = lane ? laneMergedPrs(lane, io) : null;
  /** An open dependency whose change is already on `lane` is satisfied (records the merge commit). */
  const onLane = async (n, rec = null) => {
    if (!prsOnLane) return false;
    const hit = await dependencyOnLane(n, lane, await prsOnLane, io, rec);
    if (hit) satisfied.push({ issue: n, ...hit });
    return !!hit;
  };
  let rec;
  try { rec = await readIssueRecord(issue, io); } catch (e) {
    return { unreadable: true, detail: `issue ${issue} could not be read for its **Depends on** line: ${e?.message || e}` };
  }
  if (rec === null) return { unreadable: true, detail: `issue ${issue} could not be parsed for its **Depends on** line` };
  if (rec.empty || typeof rec.body !== "string" || !isTrustedComment(rec)) return null;
  const deps = parseDependsOn(rec.body, issue);
  const open = [];
  for (const dep of deps) {
    let d;
    try { d = await readIssueRecord(dep, io); } catch (e) {
      return { unreadable: true, detail: `dependency #${dep} of issue ${issue} could not be read: ${e?.message || e}` };
    }
    const st = typeof d?.state === "string" ? d.state.toLowerCase() : "";
    if (isTrackerLabels(d?.labels)) continue; // #6658: a tracker is never a prerequisite
    // #4153 / #4337: a decomposed parent, open or closed, is a tracker; the edge resolves to its sub-issues (satisfied
    // when all close). No usable trail (none, untrusted, revoked, unreadable) keeps the parent itself open (fail closed).
    if (isDecomposedRecord(d) && (st === "open" || st === "closed")) {
      const subs = await decomposedSubissues(dep, io);
      if (!subs) { if (!(st === "open" && await onLane(dep, d))) open.push(dep); continue; }
      for (const s of subs) {
        let sr;
        try { sr = await readIssueRecord(s, io); } catch (e) {
          return { unreadable: true, detail: `sub-issue #${s} of decomposed dependency #${dep} could not be read: ${e?.message || e}` };
        }
        const ss = typeof sr?.state === "string" ? sr.state.toLowerCase() : "";
        if (ss === "open") { if (!(await onLane(s, sr))) open.push(s); }
        else if (ss !== "closed") return { unreadable: true, detail: `sub-issue #${s} of decomposed dependency #${dep} has no readable state` };
      }
    }
    else if (st === "open") { if (!(await onLane(dep, d))) open.push(dep); }
    else if (st !== "closed") return { unreadable: true, detail: `dependency #${dep} of issue ${issue} has no readable state` };
  }
  const still = [...new Set(open)].filter((n) => n !== Number(issue));
  if (still.length) return { open: still, ...(satisfied.length ? { satisfied } : {}) };
  return satisfied.length ? { satisfied } : null;
}

/** Merged PRs on base `lane` (null when the list cannot be read: fail closed, nothing is satisfied). */
export async function laneMergedPrs(lane, io) {
  try {
    const out = String((await io.gh(["pr", "list", "--state", "merged", "--base", lane, "--limit", "200", "--json", "number,mergeCommit,closingIssuesReferences,title,body"])) ?? "").trim();
    const j = out ? JSON.parse(out) : [];
    return Array.isArray(j) ? j : null;
  } catch { return null; }
}

/**
 * #4711: the `mergedTo` {lane, pr, sha} fact on a trusted issue record's FORGE:STATE, when it names `lane`, the PR reads MERGED with that
 * merge commit, and the commit is an ancestor of `origin/<lane>` ({ pr, sha }), else null. Any lookup error is "not on the lane".
 */
async function mergedToByState(lane, io, rec) {
  if (!rec || typeof rec.body !== "string" || !isTrustedComment(rec)) return null;
  const m = parseState(rec.body)?.mergedTo;
  if (!m || m.lane !== lane || !Number.isInteger(m.pr) || typeof m.sha !== "string" || !/^[0-9a-f]{7,64}$/i.test(m.sha)) return null;
  try {
    const pr = JSON.parse(String((await io.gh(["pr", "view", String(m.pr), "--json", "state,mergeCommit,baseRefName"])) ?? "{}"));
    if (String(pr.state).toUpperCase() !== "MERGED" || pr.mergeCommit?.oid !== m.sha || (pr.baseRefName && pr.baseRefName !== lane)) return null;
    try { await io.git(["fetch", "origin", lane]); } catch { /* offline: use the local ref */ }
    await io.git(["merge-base", "--is-ancestor", m.sha, `origin/${lane}`]);
    return { pr: m.pr, sha: m.sha };
  } catch { return null; }
}

/**
 * #4686: the PR that closes or references issue `n` and whose merge commit is an ancestor of `origin/<lane>`
 * ({ pr, sha }), else null. Judged by commit ancestry, not issue state; any lookup error is "not on the lane".
 */
export async function dependencyOnLane(n, lane, prs, io, rec = null) {
  const stated = await mergedToByState(lane, io, rec);
  if (stated) return stated;
  if (!Array.isArray(prs)) return null;
  const ref = new RegExp(`(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?|references?|part of)[ \\t:]+(?:[\\w.-]+/[\\w.-]+)?#${n}(?!\\d)`, "i");
  const cands = prs.filter((p) => typeof p?.mergeCommit?.oid === "string" && p.mergeCommit.oid
    && ((p.closingIssuesReferences ?? []).some((r) => Number(r?.number) === n) || ref.test(`${p.title ?? ""}\n${p.body ?? ""}`)));
  if (!cands.length) return null;
  try { await io.git(["fetch", "origin", lane]); } catch { /* offline: use the local ref */ }
  for (const p of cands) {
    try {
      await io.git(["merge-base", "--is-ancestor", p.mergeCommit.oid, `origin/${lane}`]);
      return { pr: p.number, sha: p.mergeCommit.oid };
    } catch { /* not on the lane */ }
  }
  return null;
}

/**
 * #4153: sub-issues of a decomposed parent, from the `- #N` lines of its newest trusted `<!-- FORGE:DECOMPOSED -->`
 * comment (lean `- #N title` and decompose.md `- #N: title`). `null` when there is none, it lists no issue, it was
 * revoked, or the trail is unreadable: the caller then keeps the parent as the dependency (fail closed).
 */
export async function decomposedSubissues(issue, io) {
  let comments;
  try { comments = (await issueMarkers(issue, io)).comments; } catch { return null; }
  const head = /^\s*<!--\s*FORGE:DECOMPOSED\s*-->/;
  const revoked = /^\s*<!--\s*FORGE:DECOMPOSED:REVOKED(?![A-Za-z0-9_])/;
  let rec = null;
  for (let i = comments.length - 1; i >= 0; i--) {
    if (revoked.test(comments[i])) return null;
    if (head.test(comments[i])) { rec = comments[i]; break; }
  }
  if (!rec) return null;
  const subs = [...new Set([...rec.matchAll(/^[ \t]*[-*][ \t]+#(\d+)\b/gm)].map((m) => Number(m[1])))].filter((n) => Number.isSafeInteger(n) && n > 0 && n !== Number(issue));
  return subs.length ? subs : null;
}

/**
 * #4337: reopen a CLOSED `workflow:decomposed` issue whose decomposition trusted GitHub state shows revoked
 * (`decompositionRevoked`). `true` only when it was reopened; an open issue, no/untrusted revocation, or any read or
 * write error is `false` (never throws), so the closed tracker keeps gating its dependents.
 */
export async function reopenRevokedDecomposition(issue, io) {
  try {
    const rec = await readIssueRecord(issue, io);
    if (!rec || rec.empty || String(rec.state).toLowerCase() !== "closed" || !isDecomposedRecord(rec)) return false;
    if (!(await decompositionRevoked(issue, io))) return false;
    await io.gh(["api", "-X", "PATCH", `repos/{owner}/{repo}/issues/${issue}`, "-f", "state=open"]);
    return true;
  } catch { return false; }
}

/** True when a REST/`gh --json` issue record carries the `workflow:decomposed` label. */
export const isDecomposedRecord = (rec) => (rec?.labels ?? []).some((l) => (l?.name ?? l) === "workflow:decomposed");

/**
 * Decompose loop guard (mirrors decompose.md Guard 1; forge#3676). Returns a
 * short reason string when the issue must NOT be routed to decompose, else null:
 * a `**Parent**: #N` body line (a sub-issue; decompose Guard 1 would BLOCK it), a
 * TRUSTED `FORGE:DECOMPOSED` comment, or a TRUSTED justified `FORGE:SIZE_OVERRIDE`.
 * `comments` MUST be trusted bodies. A body-fetch failure fails toward the guard
 * (not decomposed) so an error can never route into a refusing decompose phase.
 */
async function decomposeLoopGuard(issue, comments, io) {
  const starts = (c, m) => typeof c === "string" && c.trimStart().startsWith(`<!-- ${m}`);
  if (comments.some((c) => starts(c, "FORGE:DECOMPOSED"))) return "already decomposed (FORGE:DECOMPOSED)";
  if (comments.some((c) => starts(c, PHASE_MARKERS.build.sizeOverrideMarker) && overrideHasJustification(c)))
    return "justified FORGE:SIZE_OVERRIDE";
  let body;
  try {
    const out = String((await io.gh(["issue", "view", String(issue), "--json", "body", "--jq", ".body"])) ?? "");
    body = out;
    if (out.trimStart().startsWith("{")) {
      try { const j = JSON.parse(out); if (j && typeof j.body === "string") body = j.body; } catch { /* raw text */ }
    }
  } catch {
    return "issue body unavailable (failing toward not decomposed)";
  }
  if (/^\*\*Parent\*\*:[ \t]*#\d+/m.test(body.replace(/\r\n/g, "\n"))) return "sub-issue (**Parent**: #N)";
  return null;
}

/**
 * Count commits on `branch` ahead of `lane`'s base. On the first build the
 * branch does not exist yet, so real git rejects the ref range — swallow
 * that (and any other git failure) as "0 ahead" rather than letting it
 * propagate and crash runIssue (C1).
 *
 * Takes explicit `lane`/`branch` args (rather than reading them off `state`)
 * so every call site is forced to resolve the branch it means to check —
 * see `resolveBranch()` below (forge#2174: the previous `state.branch`-only
 * signature let the build phase evaluate this against a guessed branch name
 * that never matched the branch the builder actually created).
 *
 * Returns -1 (rather than 0) when the underlying `git` call itself failed
 * (lock contention, transient I/O error, ref not yet fetched, etc.) — distinct
 * from a genuine, successfully-computed 0. More generally, -1 means "this
 * count was not computed" — that includes both a git failure here AND a
 * caller that had no resolvable branch to check in the first place (forge#2211:
 * `detectOutcome` mirrors this same -1 sentinel for its unresolved-branch case
 * rather than synthesizing its own 0). This distinction matters to the
 * build phase's `detectOutcome` (forge#2176): a *genuine* 0 ahead (git ran
 * cleanly and reported no new commits) is a stable fixed point safe to mark
 * non-retryable, but a transient git error — or a not-yet-resolved branch —
 * folded into the same 0 would not be — the very next attempt could see a
 * different, computed result with no external input having changed, so it
 * must remain retryable. Callers that only compare `> 0` (reconcile()'s
 * satisfied check) are unaffected: -1 is still not `> 0`, so existing
 * behavior there is unchanged.
 */
async function commitsAhead(lane, branch, io) {
  try {
    const n = await io.git(["rev-list", "--count", `origin/${lane}..${branch}`]);
    return parseInt(String(n).trim(), 10) || 0;
  } catch {
    return -1;
  }
}
/**
 * The interactive workflow persists its conservative complexity decision in a
 * FORGE:FAST_PATH comment. The engine must consume that decision too; otherwise
 * its separate context/architect phases negate the documented trivial path.
 * Only an exact TRIVIAL value is eligible to skip work, so malformed or absent
 * annotations continue through the full pipeline.
 */
function complexityBand(comments) {
  for (let i = comments.length - 1; i >= 0; i--) {
    const body = comments[i];
    if (!startsWithHeader(body, "FORGE:FAST_PATH")) continue;
    const match = body.match(/\*\*COMPLEXITY_BAND\*\*:\s*([A-Z_]+)/);
    if (match) return match[1];
  }
  return null;
}

/**
 * Fetch the issue's live `state` (OPEN/CLOSED) and `labels` in one call.
 *
 * This is the single data source for two consumers (forge#2352):
 *  - the `close` phase's `reconcile`/`detectOutcome` below (which already made
 *    this exact call inline before this helper existed — factored out here so
 *    both call sites share one shape instead of drifting independently);
 *  - the divergence guard in `bin/engine.mjs`'s `runIssue()` phase loop, which
 *    calls this once per loop iteration (before running any phase other than
 *    `close`) to detect an issue that was closed / labeled `workflow:invalid`
 *    / labeled `needs-human` out from under an in-flight run.
 *
 * Returns `{ ok: false, state: null, labels: [] }` on any fetch/parse failure
 * — callers must treat `ok: false` as "could not determine, do not act on
 * this" rather than "issue has no labels/is not closed". This mirrors the
 * existing fail-open behavior `close`'s `reconcile` already had (a `gh`
 * failure there degrades to "not satisfied", never to a false positive).
 */
export async function issueSnapshot(issue, io) {
  const out = await io.gh(["issue", "view", String(issue), "--json", "state,labels"]);
  let j;
  try {
    j = JSON.parse(out || "{}");
  } catch {
    return { ok: false, state: null, labels: [] };
  }
  const labels = (j.labels || []).map((l) => l.name || l);
  return { ok: true, state: j.state || null, labels };
}

/**
 * Parse the real branch name out of the `FORGE:BUILDER` comment's
 * `**Branch**: \`{BRANCH}\`` field (see `commands/work-on/build/implement.md`
 * Phase I6 — this is the exact format the builder posts). Ground truth for
 * "what branch did the builder actually create" — the engine has no other
 * reliable source, since the branch name is slug-derived from the issue
 * title and cannot be guessed or precomputed (forge#2174).
 *
 * SCOPING (forge#2184, forge#3542): only TRUSTED comments that start with the
 * `<!-- FORGE:BUILDER` header and carry `<!-- FORGE:BUILDER:COMPLETE -->` as a full
 * line — the same anchored completion check the build phase gates on — are eligible
 * to supply the branch. A `**Branch**:` field inside any other comment (a
 * FORGE:CONTRACT, FORGE:ARCHITECT, FORGE:CONTEXT, reviewer, or remediation
 * comment) is never considered, even if it happens to match the same regex
 * shape. If more than one FORGE:BUILDER:COMPLETE comment exists (e.g. a
 * resumed/retried build re-posting a fresh completion comment), the LAST one
 * — by array/chronological order — wins, so the most recent build attempt's
 * branch is used. Returns null (never invents a value) if no eligible comment
 * contains the field.
 *
 * WITHIN-COMMENT FIELD ORDER (forge#2193 — investigated, no change): once the
 * winning comment is selected (comment-level last-match, above — settled by
 * forge#2184, do not conflate with this paragraph), `body.match(re)` returns
 * the FIRST `**Branch**:` occurrence in that comment, because `re` has no
 * `/g` flag. This is intentional, not an oversight: there is exactly one
 * producer of this field — `commands/work-on/build/implement.md` Phase I6 —
 * which posts `**Branch**: \`{BRANCH}\`` exactly once per FORGE:BUILDER
 * comment. `FORGE:BUILDER:COMPLETE` is appended IN PLACE to that same
 * existing comment by `commands/work-on/build/validate.md` Phase V5 (an edit,
 * not a new comment), so no code path in this pipeline ever produces two
 * `**Branch**:` fields inside one FORGE:BUILDER:COMPLETE-eligible comment.
 * First-match and last-match are therefore equivalent for every real input;
 * first-match is kept because it's the simpler default. If a future producer
 * ever posts more than one `**Branch**:` field in a single eligible comment,
 * this will silently keep returning the first one — revisit this comment
 * before changing that invariant.
 */
function parseBranchFromMarkers(comments) {
  const re = /\*\*Branch\*\*:\s*`([^`]+)`/;
  for (let i = comments.length - 1; i >= 0; i--) {
    const body = comments[i];
    if (!body || !startsWithHeader(body, PHASE_MARKERS.build.header) || !hasSentinelLine(body, PHASE_MARKERS.build.completionMarker)) continue;
    const match = body.match(re);
    if (match) return match[1];
  }
  return null;
}

/**
 * Resolve the branch to evaluate the build phase against: ground truth from
 * the FORGE:BUILDER:COMPLETE comment if present (see `parseBranchFromMarkers()`
 * for the exact scoping rule), else whatever `state.branch` already holds
 * (e.g. a real branch carried forward from a prior PHASE_COMMIT — see
 * `runlog.mjs:deriveState`). Never invents a value.
 */
function resolveBranch(state, comments) {
  return parseBranchFromMarkers(comments) || state.branch || null;
}


/**
 * forge#3499: non-blocking evidence about the context / architect children that
 * `work-on/build` now runs itself. Recorded for visibility only — a missing
 * marker NEVER fails build (context is advisory; the TRIVIAL band legitimately
 * skips both children). A BLOCKED / missing-arg child is not hidden here: it
 * shows up as `absent`, never as a fabricated "skipped" commit.
 */
function buildChildEvidence(comments) {
  const trivial = complexityBand(comments) === "TRIVIAL";
  const state = (phase) => (hasMarker(comments, PHASE_MARKERS[phase].header, PHASE_MARKERS[phase].completionMarker)
    ? "complete" : trivial ? "skipped-trivial" : "absent");
  return { context: state("context"), architect: state("architect") };
}

// ---------------------------------------------------------------------------
// forge#3499: per-phase argument construction.
//
// Every `work-on` phase sub-skill takes ALL of its inputs as arguments (forge#3398
// forked-phase router) and stops with BLOCKED when one is missing. Each phase's
// `buildArgs` emits exactly the flags its `commands/<command>.md` `argument-hint`
// requires; bin/engine/phases-args.test.mjs pins the two together.
//
// Values are validated against strict allowlists before use: the runner joins the
// args array with single spaces into the prompt, so a value with whitespace,
// quotes or newlines would splice extra arguments (forge#3466 class).
// ---------------------------------------------------------------------------

export class PhaseArgsError extends Error {
  constructor(message) { super(message); this.name = "PhaseArgsError"; this.code = "PHASE_ARGS_INVALID"; }
}

/**
 * forge#3530: review `remediation` kind -> the bound marker router Phase 4R posts
 * (commands/work-on.md). review.md R4 counts these; remediate.md M0 keys its per-kind
 * guard on them.
 */
export const REMEDIATION_BOUND_MARKERS = Object.freeze({
  "ci-gate": "CI_REMEDIATION",
  "inpr-fix": "INPR_REMEDIATION",
  "base-sync": "BASESYNC_REMEDIATION",
});
function isRemediationKind(k) {
  return typeof k === "string" && Object.hasOwn(REMEDIATION_BOUND_MARKERS, k);
}

// forge#4021: the newest remediation trail reported an in-PR fix request (remediate.md M8).
const INPR_REQUESTED_RE = /\*\*Re-gate outcome\*\*:\s*INPR-FIX-REQUESTED\b/;

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH_RE = /^[A-Za-z0-9._][A-Za-z0-9._\/-]*$/;
const LANE_RE = BRANCH_RE;
const PATH_RE = /^[A-Za-z0-9_.\/\\:@+~-]+$/;

function need(value, name, re) {
  if (value === null || value === undefined || value === "") throw new PhaseArgsError(`missing ${name}`);
  const v = String(value);
  if (!re.test(v) || v.includes("..")) throw new PhaseArgsError(`invalid ${name}: ${JSON.stringify(v)}`);
  return v;
}
/** @returns {string[]} the `--repo`/`--gh-flag` pair (gh-flag is ONE quoted token, as in the argument-hint). */
function repoArgs(ctx) {
  const repo = need(ctx.repo, "repo", REPO_RE);
  return ["--repo", repo, "--gh-flag", `"-R ${repo}"`];
}
function baseArgs(state) { return ["--base", need(state.lane, "base (lane)", LANE_RE)]; }

/**
 * Resolve the linked worktree checked out on `branch` from `git worktree list
 * --porcelain` — the only engine-side ground truth (build.md B1C creates it).
 * Returns null when absent/prunable/unresolvable; never invents a path.
 */
export async function resolveWorktree(state, io) {
  if (state.worktree) return state.worktree;
  if (!state.branch) return null;
  let out;
  try { out = await io.git(["worktree", "list", "--porcelain"]); } catch { return null; }
  for (const block of String(out || "").split(/\n\s*\n/)) {
    const lines = block.split("\n");
    const wt = lines.find((l) => l.startsWith("worktree "));
    const br = lines.find((l) => l.startsWith("branch "));
    if (!wt || !br || lines.some((l) => l.startsWith("prunable"))) continue;
    if (br.slice("branch ".length).trim() === `refs/heads/${state.branch}`) return wt.slice("worktree ".length).trim();
  }
  return null;
}

async function reviewArgs(state, ctx, io) {
  const worktree = need(await resolveWorktree(state, io), "worktree (no linked worktree for branch)", PATH_RE);
  return [String(state.issue), ...repoArgs(ctx), "--worktree", worktree,
          "--branch", need(state.branch, "branch", BRANCH_RE), ...baseArgs(state)];
}

/**
 * Is the issue assessed for decomposition? Evaluated on ONE comment: the newest
 * trusted `<!-- FORGE:INVESTIGATOR` report (forge#3542 selects it; forge#3543's
 * parsing applies within it). Within the comment the strict structured signals
 * decide, in order: the `**YES**`/`**NO**` verdict under `### Decomposition
 * Assessment`, then a marker alone on its own line (`<!-- DECOMPOSE:YES|NO -->`).
 * Quoted markers mid-line are ignored. A heading/marker conflict fails safe (not
 * decomposed) and is logged.
 */
function isDecomposed(report) {
  const text = String(report || "").replace(/\r\n/g, "\n");
  const section = text.match(/^### Decomposition Assessment[^\n]*\n([\s\S]*?)(?=^###[^#]|(?![\s\S]))/m);
  const verdict = section ? (/^\s*\*\*(YES|NO)\*\*/m.exec(section[1]) || [])[1] : undefined;
  const markers = new Set();
  for (const m of text.matchAll(/^<!-- DECOMPOSE:(YES|NO) -->[ \t]*$/gm)) markers.add(m[1]);
  const marker = markers.size === 1 ? [...markers][0] : undefined;
  if (markers.size > 1 || (verdict && marker && verdict !== marker)) {
    console.error(`[engine] conflicting decomposition signals (heading=${verdict ?? "none"}, markers=${[...markers].join("+") || "none"}); treating as not decomposed`);
    return false;
  }
  // forge#3862: decomposition is a planning decision on SEPARABILITY, never on size. The engine has
  // no line-count rule and no estimate net: an estimate, however large, never routes to decompose.
  // A YES must be backed by the separability evidence the investigator records: an own-line
  // `INDEPENDENT_SEAMS:` of at least 2 and an own-line `DECOMPOSE_JUSTIFICATION:`. A report that
  // carries the seam field but not that evidence is downgraded to NO (fail toward building).
  // A YES with no `INDEPENDENT_SEAMS:` field at all (an older or malformed report) is kept.
  if ((verdict ?? marker) === "YES") {
    const seamsM = /^INDEPENDENT_SEAMS:[ \t]*(\d+)[ \t]*$/m.exec(text);
    if (seamsM) {
      const seams = Number(seamsM[1]);
      const justified = /^DECOMPOSE_JUSTIFICATION:[ \t]*\S/m.test(text);
      if (seams < 2 || !justified) {
        console.error(`[engine] unsupported DECOMPOSE:YES (separable seams ${seams}${justified ? "" : ", no DECOMPOSE_JUSTIFICATION"}); treating as not decomposed`);
        return false;
      }
    }
    return true;
  }
  return false;
}

/** @type {Phase[]} */
export const PHASES = [
  {
    id: "investigate",
    command: "work-on/investigate",
    buildArgs: async (state, ctx) => [String(state.issue), ...repoArgs(ctx)],
    entryCondition: () => true,
    async detectOutcome(state, io) {
      // forge#3542: evaluate ONE comment — the newest trusted comment that starts with
      // the `<!-- FORGE:INVESTIGATOR` header — and read its verdict from its LAST
      // non-empty line (the sentinel investigate.md Phase 1C closes with). A report that
      // merely quotes `INVESTIGATION:INVALID` in prose, or any untrusted comment, can
      // never flip the verdict.
      const { comments } = await issueMarkers(state.issue, io);
      const report = [...comments].reverse().find((b) => startsWithHeader(b, PHASE_MARKERS.investigate.header));
      const closing = report ? report.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() : "";
      const invalid = `<!-- ${PHASE_MARKERS.investigate.invalidMarker} -->`;
      const complete = `<!-- ${PHASE_MARKERS.investigate.completionMarker} -->`;
      if (closing === invalid)
        return { status: "committed", terminalReason: "invalid", code: OC.INVALID, outputs: { verdict: "INVALID" } };
      if (closing === complete) {
        // investigate.md emits `### Decomposition Assessment` then `**YES**|**NO**`.
        if (isDecomposed(report)) {
          // Lazy: the body fetch only happens on the decompose path. A child / already
          // decomposed / overridden issue cannot be decomposed (decompose Guard 1 BLOCKs).
          const guard = await decomposeLoopGuard(state.issue, comments, io);
          if (guard) {
            console.error(`[engine] decompose suppressed for #${state.issue}: ${guard}; treating as not decomposed`);
            return { status: "committed", outputs: { verdict: "CONFIRMED" } };
          }
          return { status: "committed", terminalReason: "decomposed", code: OC.DECOMPOSED, outputs: { decompose: true } };
        }
        return { status: "committed", outputs: { verdict: "CONFIRMED" } };
      }
      return { status: "failed", detail: `no ${PHASE_MARKERS.investigate.completionMarker} marker` };
    },
    // forge#2379: no longer terminal after "decomposed" — that reason now
    // hands off to the "decompose" phase below (see bin/engine.mjs's
    // runIssue(), which special-cases exactly this phase/reason combination
    // to skip its own immediate-terminate check and let pickPhase run again).
    // "invalid" is unaffected — investigate.md never posts anything further
    // after INVESTIGATION:INVALID, so that path still terminates in place.
    isTerminalAfter: (s) => s.terminalReason === "invalid",
  },
  {
    // forge#2379: "decompose" was previously only a terminal reason on
    // investigate (the run stopped the instant DECOMPOSE:YES was seen) —
    // work-on/decompose (sub-issue fan-out, FORGE:DECOMPOSED posting) was
    // never actually dispatched by the engine. This phase closes that gap:
    // entryCondition fires exactly when investigate's own outcome signaled
    // decompose, so pickPhase now genuinely dispatches work-on/decompose
    // before the run terminates.
    id: "decompose",
    command: "work-on/decompose",
    buildArgs: async (state, ctx) => [String(state.issue), ...repoArgs(ctx)],
    entryCondition: (s) => s.terminalReason === "decomposed",
    async detectOutcome(state, io) {
      const { comments } = await issueMarkers(state.issue, io);
      if (hasMarker(comments, PHASE_MARKERS.decompose.header, PHASE_MARKERS.decompose.completionMarker))
        return { status: "committed", terminalReason: "decomposed", code: OC.DECOMPOSED, outputs: {} };
      return { status: "failed", detail: `no ${PHASE_MARKERS.decompose.completionMarker} marker` };
    },
    // Always terminal: decomposition spawns independent sub-issues, each of
    // which runs its own /work-on pipeline — nothing more for THIS run to do.
    isTerminalAfter: () => true,
  },
  {
    id: "build",
    command: "work-on/build",
    buildArgs: async (state, ctx) => [String(state.issue), ...repoArgs(ctx), ...baseArgs(state)],
    // forge#3499: work-on/build owns worktree creation and runs the context /
    // architect / implement / validate children itself (it needs the worktree
    // as `--repo-path`), so the engine no longer schedules context/architect as
    // top-level phases — build is eligible as soon as investigate committed.
    entryCondition: (s) => s.committed.includes("investigate"),
    async reconcile(state, io) {
      // Idempotent resume: resolve the real branch from ground truth (FORGE:BUILDER
      // comment) rather than trusting a possibly-stale/absent state.branch, then
      // check it's already ahead of base → treat as done, skip the LLM (forge#2174).
      const { comments: allComments } = await issueMarkers(state.issue, io);
      const comments = sliceToCurrentCycle(allComments); // forge#3657: current-cycle evidence only
      const branch = resolveBranch(state, comments);
      // forge#3545: a failed/blocked acceptance gate newer than any PASSED means build is NOT done.
      if (latestGateState(comments) === "blocked") return { satisfied: false };
      if (branch && hasMarker(comments, PHASE_MARKERS.build.header, PHASE_MARKERS.build.completionMarker) && (await commitsAhead(state.lane, branch, io)) > 0) {
        return { satisfied: true, outputs: { branch } };
      }
      // forge#3535: work already merged into the lane has ahead=0 by definition;
      // positive merged-PR evidence (base === lane) means build is satisfied.
      if (branch && hasMarker(comments, PHASE_MARKERS.build.header, PHASE_MARKERS.build.completionMarker)) {
        const merged = await mergedPrForBranch(branch, state.lane, io);
        if (merged) return { satisfied: true, outputs: { branch, pr: merged.number } };
      }
      // forge#3534: an investigation exit already posted its deliverables marker: build is done.
      if (hasInvestigationMarker(comments)) return { satisfied: true, terminalReason: "investigation", outputs: {} };
      return { satisfied: false };
    },
    async detectOutcome(state, io) {
      const { comments: allComments } = await issueMarkers(state.issue, io);
      const comments = sliceToCurrentCycle(allComments); // forge#3657
      const complete = hasMarker(comments, PHASE_MARKERS.build.header, PHASE_MARKERS.build.completionMarker); // #1305: require :COMPLETE …
      // Resolve the branch the builder actually created from the FORGE:BUILDER:COMPLETE
      // comment (ground truth), scoped to that specific comment — see
      // resolveBranch()/parseBranchFromMarkers() above (forge#2174, forge#2184).
      const branch = resolveBranch(state, comments);
      // forge#2211: an unresolved branch means the commit count was never
      // computed at all — mirror commitsAhead()'s own "-1 = not computed"
      // sentinel here instead of synthesizing a `0`, which is indistinguishable
      // from a genuine git-confirmed zero and would wrongly trip the
      // non-retryable guard below on the very first attempt.
      const ahead = branch ? await commitsAhead(state.lane, branch, io) : -1; // … AND real commits
      // forge#3545: fail closed. COMPLETE is written before the B6.5 acceptance gate, so a
      // newer FAILED/BLOCKED gate (or BUILD_BLOCKED) must not be committed and move on to
      // review. Non-retryable: a retry would only re-read the same append-only markers.
      // A newer PASSED clears this: either the in-build repair loop posts it, or a fresh
      // build invocation does via build.md B0 gate resume (re-enters B6.5; forge#3725).
      // forge#3862: the build never routes to decompose (no size-gate decomposed outcome).
      if (latestGateState(comments) === "blocked") {
        return { status: "failed", detail: `acceptance gate blocked (builder complete=${complete} commitsAhead=${ahead} branch=${branch || "unresolved"})`, code: OC.BUILD_ACCEPTANCE_FAILED, retryable: false };
      }
      if (complete && ahead > 0) {
        return { status: "committed", outputs: { branch, ...buildChildEvidence(comments) } };
      }
      // forge#3534: INVESTIGATION_COMPLETE writes no code and opens no PR, so it never
      // posts FORGE:BUILDER:COMPLETE with commits. The durable deliverables marker is the
      // ground truth. Not retried; review is skipped and close runs `--terminal-state investigation`.
      if (hasInvestigationMarker(comments)) {
        return { status: "committed", terminalReason: "investigation", outputs: {} };
      }
      const detail = `builder complete=${complete} commitsAhead=${ahead} branch=${branch || "unresolved"}`;
      // forge#2176: when the builder has already posted FORGE:BUILDER:COMPLETE
      // but the resolved (real, ground-truth) branch has zero commits ahead of
      // the lane base, this is a stable fixed point, not a transient failure.
      // commands/work-on/build.md's own early-exit (Phase B0) means any
      // subsequent re-invocation of this phase's runner will see
      // FORGE:BUILDER:COMPLETE already present and immediately no-op with
      // `BUILD_RESULT: status: ALREADY_DONE` — it will never touch git again,
      // so `ahead` cannot change without new, out-of-band input (e.g. a human
      // pushing a commit). Retrying is therefore guaranteed to reproduce this
      // exact result; mark it non-retryable so the engine escalates after a
      // single attempt instead of burning the full attempt budget.
      //
      // When `complete` is false, the builder never finished at all (crashed,
      // ran out of iterations, or was interrupted) — that IS worth a fresh
      // retry, so this branch intentionally leaves `retryable` unset
      // (defaults to retryable in bin/engine.mjs's runPhaseWithRetry).
      //
      // `ahead === -1` means the count was never computed — either
      // commitsAhead() itself failed (transient git error) or the branch
      // could not be resolved at all (forge#2211: `resolveBranch()` returned
      // null, e.g. on the very first build attempt before any
      // FORGE:BUILDER:COMPLETE comment names a branch). Neither is a
      // confirmed zero — both are exactly the kind of failure a retry might
      // resolve, so both must stay retryable. Only a successfully-computed
      // ahead of 0 on a *resolved* branch (a real "nothing new to commit"
      // result) is the true fixed point this non-retryable signal targets.
      // forge#3535: before the fixed point, check whether the branch already
      // merged into the lane — then ahead=0 is the success state, not a missing
      // build. Only positive evidence converts; everything else falls through.
      if (complete && branch) {
        const merged = await mergedPrForBranch(branch, state.lane, io);
        if (merged) {
          return { status: "committed", outputs: { branch, pr: merged.number, ...buildChildEvidence(comments) } };
        }
      }
      if (complete && ahead !== -1) return { status: "failed", detail, retryable: false };
      return { status: "failed", detail };
    },
  },
  {
    id: "review",
    command: "work-on/review",
    buildArgs: reviewArgs,
    // forge#3534: an investigation build has no PR to review; close runs directly.
    entryCondition: (s) => s.committed.includes("build") && s.terminalReason !== "investigation",
    async reconcile(state, io) {
      const pr = await openPrFor(state, io);   // adopt an existing PR instead of opening a second
      return pr ? { satisfied: false, outputs: { pr } } : { satisfied: false };
    },
    async detectOutcome(state, io, result) {
      const pr = await prStatusFor(state, io);
      if (!pr) return { status: "failed", detail: "no PR created" };
      if (pr.merged) return { status: "committed", outputs: { pr: pr.number } };
      // forge#3521: the spec (commands/work-on/review.md) signals an in-PR fix
      // by returning REVIEW_RESULT `status: NEXT / next: remediate`. forge#3541: the
      // issue is labelled `workflow:remediating` (non-human "autonomous remediation
      // pending"), no longer `needs-human`; both labels still trigger the handoff below
      // (needs-human = back-compat for older runs). The PR label is back-compat only.
      // The PR number from GitHub (openPrFor) always wins over parsed text.
      const outputs = { pr: pr.number };
      // Opt-in: only an explicit escalation signal sets handoff:true. A PR number alone never hands off.
      const escalated = { status: "blocked", detail: "review escalated", outputs, handoff: true, code: OC.REVIEW_ESCALATED };
      const rr = parseReviewResult(result?.text);
      // forge#3530: carry the review's remediation kind (router Phase 4R parity) so the
      // remediate phase can post the matching bound marker. Untrusted model output: only
      // the three known kinds are carried verbatim; any other non-empty value is recorded as
      // the "unknown" sentinel (never the raw text) so remediate's buildArgs fails closed.
      if (rr && rr.status === "NEXT" && rr.next === "remediate" && rr.remediation)
        outputs.remediation = isRemediationKind(rr.remediation) ? rr.remediation : "unknown";
      if (pr.needsHuman || pr.remediating) return escalated;
      if (rr && rr.status === "NEXT" && rr.next === "remediate") return { ...escalated, code: OC.REVIEW_CHANGES_REQUESTED };
      // An explicit REVIEW_RESULT status is authoritative: BLOCKED/COMPLETE exits
      // (phase trail, ci gate, base conflict, merge refusal) also label the issue
      // needs-human but are NOT remediation handoffs, so skip the label fallback.
      // CI still running when the merge gate's wait window ended: nothing failed, so this is a wait the engine
      // polls (runIssue), not a block. Structured `blocker` field only, never PR/comment prose; "ci gate"
      // (red CI) is a disjoint phrase and keeps the REVIEW_PR_OPEN path below.
      if (rr && rr.status === "BLOCKED" && isCiPendingBlocker(rr.blocker))
        return { status: "failed", detail: "checks still pending", retryable: false, handoff: false, wait: "ci-pending", outputs, code: OC.REVIEW_PR_OPEN };
      if (rr && rr.status) return { status: "failed", detail: "PR open, not merged", retryable: false, handoff: false, outputs, code: OC.REVIEW_PR_OPEN };
      let snap = null;
      try { snap = await issueSnapshot(state.issue, io); } catch { snap = null; }
      if (snap?.ok && (snap.labels.includes("needs-human") || snap.labels.includes("workflow:remediating"))) return escalated;
      // forge#3931: an idempotent re-review at an unchanged head posts nothing new, so the only evidence of a
      // blocking finding is the trusted FORGE:NOTE_DISPOSITION already on the PR for this head. Hand off to remediate.
      if (await blockingDispositionAtHead(pr, io)) return { ...escalated, detail: "blocking ISSUE finding at unchanged head", code: OC.REVIEW_BLOCKING_ISSUE };
      return { status: "failed", detail: "PR open, not merged", retryable: false, outputs, code: OC.REVIEW_PR_OPEN };
    },
  },
  {
    // forge#2379: `remediate` re-drives a needs-human PR via
    // commands/work-on/remediate.md (checkout → classify FIXABLE/UNFIXABLE →
    // fix → quality-gate → re-review → #1809 auto-land bar → merge-or-hold),
    // finishing with a `FORGE:REMEDIATION`/`FORGE:REMEDIATION:COMPLETE`
    // marker posted to BOTH the PR and this issue (Phase M8), carrying a
    // `**Re-gate outcome**: AUTO-LANDED | HELD-AWAITING-MERGE | RE-ESCALATED
    // | UNFIXABLE` field. This entry registers that outcome vocabulary in the
    // phase table (closing the literal "remediate appears nowhere in the
    // engine" gap) and is fully unit-tested via `pickPhase`/`detectOutcome`.
    //
    // A blocked review is committed with terminalReason "needs-human" before
    // the engine selects this phase, preserving the review verdict while
    // handing the PR to remediation in the same run.
    id: "remediate",
    command: "work-on/remediate",
    // forge#3530: this is the engine's second implementation of router Phase 4R
    // (commands/work-on.md): post the per-kind bound marker immediately BEFORE
    // dispatching remediation, so remediate.md M0's per-kind guard and review.md R4's
    // loop bounds see it. Fail closed (PhaseArgsError -> engine-error, no runner call)
    // on a missing/unknown kind or a marker that cannot be posted: an unrecorded bound
    // must not run. Keep in sync with Phase 4R.
    buildArgs: async (state, ctx, io) => {
      const pr = need(state.pr, "pr", /^[0-9]+$/);
      const kind = state.remediationKind ?? null;
      // Pass the dispatching lease holder so remediate.md M0 can tell a live OTHER run from this engine's own lease.
      const holderArgs = () => (typeof ctx.agentId === "string" && LEASE_HOLDER_RE.test(ctx.agentId) ? ["--lease-holder", ctx.agentId] : []);
      const legacyArgs = () => [pr, "--issue", String(state.issue), ...repoArgs(ctx), ...baseArgs(state), ...holderArgs()];
      // Legacy handoff with no kind (needs-human label fallback, or no REVIEW_RESULT): there
      // is nothing to bind, so dispatch as before. remediate.md M0 then applies its default
      // single-attempt guard. A present-but-unknown kind is never dispatched.
      // forge#3807: every dispatch (kind-bound or legacy) posts a dispatch marker AFTER the bound marker,
      // never deduped, so detectOutcome can tell a stale deferral from an earlier dispatch from this one's.
      const postDispatchMarker = async () => {
        try {
          await io.gh(["issue", "comment", String(state.issue), "--body",
            `<!-- ${REMEDIATION_DISPATCH_MARKER}: pr=${pr} -->\nEngine dispatching remediation for PR #${pr}.`]);
        } catch (e) {
          throw new PhaseArgsError(`github-unavailable: could not post ${REMEDIATION_DISPATCH_MARKER}; remediation not invoked (${e?.message || e})`);
        }
      };
      if (kind === null) { await postDispatchMarker(); return legacyArgs(); }
      if (!isRemediationKind(kind))
        throw new PhaseArgsError(`unknown remediation kind: ${JSON.stringify(kind)}`);
      const boundMarker = REMEDIATION_BOUND_MARKERS[kind];
      const marker = `<!-- FORGE:${boundMarker}: pr=${pr} -->`;
      try {
        const { comments } = await issueMarkers(state.issue, io);
        // Resume idempotency: a handoff interrupted after the marker post must not double-count.
        // forge#3542: only a full-line marker in a trusted comment counts.
        // forge#4021: an in-PR fix re-armed by the re-gate (the newest trail after the newest marker reports
        // INPR-FIX-REQUESTED) needs a FRESH marker, or M0's per-kind guard sees the first trail as this dispatch's
        // and returns ALREADY_DONE. The marker count is also the bound (detectOutcome allows one re-arm); it is
        // enforced here too, where the marker is posted, so a crash-resume after round 2 never posts marker 3.
        const sentinel = `FORGE:${boundMarker}: pr=${pr}`;
        let markerAt = -1;
        comments.forEach((b, i) => { if (hasSentinelLine(b, sentinel)) markerAt = i; });
        const trailAfter = markerAt < 0 ? null : latestMarked(comments.slice(markerAt + 1), PHASE_MARKERS.remediate.header, PHASE_MARKERS.remediate.completionMarker);
        const priorMarkers = comments.filter((b) => hasSentinelLine(b, sentinel)).length;
        const rearmed = kind === "inpr-fix" && trailAfter !== null && INPR_REQUESTED_RE.test(trailAfter) && priorMarkers < 2;
        if (markerAt < 0 || rearmed) {
          await io.gh(["issue", "comment", String(state.issue), "--body",
            `${marker}\nReview handed PR #${pr} to remediation (${kind}); the engine is dispatching it once.`]);
        }
      } catch (e) {
        throw new PhaseArgsError(`github-unavailable: could not post FORGE:${boundMarker}; remediation not invoked (${e?.message || e})`);
      }
      await postDispatchMarker();
      return legacyArgs();
    },
    // forge#4021: also re-entered (with remediationKind "inpr-fix") after a re-gate that requested one in-PR fix round.
    entryCondition: (s) => s.committed.includes("review") && (s.terminalReason === "needs-human" || s.remediationKind === "inpr-fix"),
    async detectOutcome(state, io) {
      // forge#3530: read the NEWEST completed trail only. A concatenated oldest-first blob
      // returned a stale outcome from an earlier remediation when a later one posted nothing.
      const { comments } = await issueMarkers(state.issue, io);
      const completion = PHASE_MARKERS.remediate.completionMarker;
      // forge#3542: trusted, header-led comment with the sentinel as its own line.
      // The trail must also belong to THIS run: when a per-kind bound marker was posted for
      // this PR (buildArgs above), only trails posted AFTER the newest such trusted marker
      // count — a stale earlier trail (or a forged one that predates dispatch) never decides.
      let scoped = comments;
      if (isRemediationKind(state.remediationKind ?? null) && state.pr != null) {
        const bound = `FORGE:${REMEDIATION_BOUND_MARKERS[state.remediationKind]}: pr=${state.pr}`;
        let at = -1;
        comments.forEach((b, i) => { if (hasSentinelLine(b, bound)) at = i; });
        if (at >= 0) scoped = comments.slice(at + 1);
      }
      const latest = latestMarked(scoped, PHASE_MARKERS.remediate.header, completion);
      // forge#3647: ground-truth PR read. An interrupted or rate-limited remediation can leave the
      // PR already merged with no COMPLETE marker (or a stale HELD-AWAITING-MERGE report). The
      // reported outcome is never upgraded to a merge decision; only the live PR state is. Same
      // merged predicate as reconcile (`mergedAt` or state MERGED). Unreadable => null (fail closed).
      const prMerged = async () => {
        if (state.pr == null) return false;
        try {
          const out = await io.gh(["pr", "view", String(state.pr), "--json", "state,mergedAt,baseRefName"]);
          const j = JSON.parse(out || "{}");
          return !!j.mergedAt || j.state === "MERGED";
        } catch { return false; }
      };
      // Shared with the AUTO-LANDED case: CLOSED + workflow:merged means genuinely finished;
      // anything else (including an unreadable snapshot) hands off to idempotent `close`.
      const mergedResult = async (reGateOutcome) => {
        let closed = false;
        try {
          const snap = await issueSnapshot(state.issue, io);
          closed = snap.ok && snap.state === "CLOSED" &&
            snap.labels.includes(PHASE_MARKERS.close.completionLabel);
        } catch { closed = false; }
        return closed
          ? { status: "committed", terminalReason: "merged", outputs: { reGateOutcome } }
          : { status: "committed", terminalReason: "merged", outputs: { reGateOutcome, closeHandoff: true } };
      };
      // forge#3685: a resume that ends HELD posts a non-terminal FORGE:REMEDIATION_HELD record (no COMPLETE).
      // Newest-wins between the held record and COMPLETE, by position in the (trusted, scoped) comment list.
      // forge#3947: a trail posted after THIS dispatch's marker is this run's outcome; a push that moved the PR
      // head after it was posted must not reclassify it. Only an older trail is judged against the live head.
      const headStale = async () => {
        let dispatchAt = -1, trailAt = -1;
        const dispatchSentinel = `${REMEDIATION_DISPATCH_MARKER}: pr=${state.pr}`;
        scoped.forEach((b, i) => {
          if (state.pr != null && hasSentinelLine(b, dispatchSentinel)) dispatchAt = i;
          if (startsWithHeader(b, PHASE_MARKERS.remediate.header) && hasSentinelLine(b, completion)) trailAt = i;
        });
        if (dispatchAt >= 0 && trailAt > dispatchAt) return false;
        return remediationHeadStale(state, io);
      };
      const isHeld = (b) => startsWithHeader(b, REMEDIATION_HELD_MARKER) && hasSentinelLine(b, REMEDIATION_HELD_MARKER);
      let heldAt = -1, completeAt = -1;
      scoped.forEach((b, i) => {
        if (isHeld(b)) heldAt = i;
        if (startsWithHeader(b, PHASE_MARKERS.remediate.header) && hasSentinelLine(b, completion)) completeAt = i;
      });
      if (heldAt >= 0 && heldAt > completeAt) {
        // Merged PR hands to close; otherwise awaiting-merge (terminal for the engine, re-entered by an operator), never a retry.
        if (await prMerged()) return mergedResult("AUTO-LANDED");
        // CI still pending at M7 is a wait, not a park: the engine polls CI (no model) and re-dispatches this phase, which
        // resumes at M7. Only the structured `Hold reason` line of the newest trusted held record counts; the stale-head
        // and deploy-gate holds keep the terminal awaiting-merge result below.
        if (/^\*\*Hold reason\*\*:[ \t]*CI pending\b/m.test(scoped[heldAt]))
          return { status: "failed", detail: "checks still pending", retryable: false, handoff: false, wait: "ci-pending",
                   outputs: { reGateOutcome: "HELD-AWAITING-MERGE" }, code: OC.REVIEW_PR_OPEN };
        return { status: "committed", terminalReason: "awaiting-merge", outputs: { reGateOutcome: "HELD-AWAITING-MERGE" } };
      }
      if (latest === null) {
        if (await prMerged()) return mergedResult("AUTO-LANDED");
        // A deferral to a live earlier run (remediate.md M0 liveness step) is not a failed attempt. The
        // decision was made by the script at M0 time, so the record is not re-judged against the clock (a
        // lease that expired since is the NEXT dispatch's business). Only a trusted, full-line record for THIS
        // PR counts, and only while it is newer than every `FORGE:REMEDIATION` trail comment: a later run
        // that proceeded posts one, which retires the deferral.
        // forge#3807: a deferral older than this dispatch's marker is stale (a later dispatch proceeded and
        // crashed before posting a trail), so it is a failed attempt. No marker (older runs) => dispatchAt -1.
        let deferredAt = -1, trailAt = -1, dispatchAt = -1, deferred = null;
        const dispatchSentinel = `${REMEDIATION_DISPATCH_MARKER}: pr=${state.pr}`;
        scoped.forEach((b, i) => {
          if (state.pr != null && hasSentinelLine(b, dispatchSentinel)) dispatchAt = i;
          if (startsWithHeader(b, REMEDIATION_DEFERRED_MARKER) && hasSentinelLine(b, REMEDIATION_DEFERRED_MARKER)) { deferredAt = i; deferred = b; }
          else if (startsWithHeader(b, PHASE_MARKERS.remediate.header)) trailAt = i;
        });
        if (deferred !== null && deferredAt > trailAt && deferredAt > dispatchAt && (state.pr == null || /^pr=(\d+)\s*$/m.exec(deferred)?.[1] === String(state.pr))) {
          const kind = /^kind=(\w+)\s*$/m.exec(deferred)?.[1] ?? "lease";
          return { status: "blocked", reason: "deferred", code: OC.REMEDIATE_DEFERRED_LIVE_RUN, retryable: false, detail: `deferred-live-run: ${kind}` };
        }
        return { status: "failed", code: OC.REMEDIATE_NO_MARKER, detail: `no ${completion} marker` };
      }
      // Parse the **Re-gate outcome**: field remediate.md's Phase M8 posts
      // (e.g. "**Re-gate outcome**: AUTO-LANDED to staging" — value is the
      // first whitespace-delimited token after the colon).
      const matches = [...latest.matchAll(/\*\*Re-gate outcome\*\*:\s*([A-Z-]+)/g)];
      const match = matches.length ? matches[matches.length - 1] : null;
      const reGateOutcome = match ? match[1] : null;
      switch (reGateOutcome) {
        case "AUTO-LANDED":
          // forge#3624: remediate.md M8 drives close itself on this outcome, but an
          // engine phase session may skip or fail that delegated close and nothing
          // verified it. Check the issue's real state: CLOSED + workflow:merged means
          // the run is genuinely finished (terminal merged). Anything else, including
          // an unreadable snapshot, hands off to `close` (idempotent via its reconcile).
          // The reason stays "merged" either way so the commit replaces the review's
          // sticky "needs-human" and close.buildArgs accepts --terminal-state merged.
          return mergedResult(reGateOutcome);
        case "HELD-AWAITING-MERGE":
          // forge#3647: a HELD report for a PR that has since merged must still drive close.
          if (await prMerged()) return mergedResult(reGateOutcome);
          return { status: "committed", terminalReason: "awaiting-merge", outputs: { reGateOutcome } };
        case "RE-ESCALATED":
        case "UNFIXABLE":
          // forge#3931: a trail recorded against an older PR head must not be replayed as this run's outcome.
          if (await headStale())
            return { status: "failed", code: OC.REMEDIATE_NO_MARKER, detail: `stale ${completion} trail: PR head moved since it was recorded` };
          // Both leave the issue at needs-human (a fresh escalation, or a
          // policy judgment call respectively) — reuse the existing
          // "needs-human" terminal reason rather than inventing two more,
          // matching the #2352/#2353 precedent of reusing an existing
          // TERMINAL_REASONS value where semantically equivalent. forge#3833:
          // the two stay distinguishable by outcome code.
          return { status: "committed", terminalReason: "needs-human",
                   code: reGateOutcome === "UNFIXABLE" ? OC.REMEDIATE_UNFIXABLE : OC.REMEDIATE_RE_ESCALATED,
                   outputs: { reGateOutcome } };
        case "INPR-FIX-REQUESTED": {
          // forge#4021: the re-review approved but posted a FORGE:INPR_FIX work order. One further in-PR fix
          // remediation is allowed (never needs-human on the first request); the bound marker count caps it.
          if (await headStale())
            return { status: "failed", code: OC.REMEDIATE_NO_MARKER, detail: `stale ${completion} trail: PR head moved since it was recorded` };
          if (await prMerged()) return mergedResult(reGateOutcome);
          const round = /\*\*INPR round\*\*:\s*(\d+)/.exec(latest)?.[1] ?? null;
          const outputs = { reGateOutcome, ...(round ? { inprRound: Number(round) } : {}) };
          const boundSentinel = `FORGE:${REMEDIATION_BOUND_MARKERS["inpr-fix"]}: pr=${state.pr}`;
          const priorMarkers = state.pr == null ? 2 : comments.filter((b) => hasSentinelLine(b, boundSentinel)).length;
          if (priorMarkers >= 2)
            return { status: "committed", terminalReason: "needs-human", code: OC.REMEDIATE_RE_ESCALATED, outputs };
          return { status: "committed", code: OC.REMEDIATE_INPR_REQUESTED, outputs: { ...outputs, remediation: "inpr-fix" } };
        }
        case "REREVIEW-REQUIRED":
          if (await headStale())
            return { status: "failed", code: OC.REMEDIATE_NO_MARKER, detail: `stale ${completion} trail: PR head moved since it was recorded` };
          return { status: "committed", terminalReason: "needs-human", code: OC.REMEDIATE_RE_ESCALATED, outputs: { reGateOutcome } };
        default:
          return { status: "failed", detail: `FORGE:REMEDIATION:COMPLETE present but Re-gate outcome unrecognized/missing: ${reGateOutcome || "none"}` };
      }
    },
    // forge#4021: a committed in-PR fix request continues the run (remediate re-arms) instead of ending it.
    isTerminalAfter: (s) => s.remediationKind !== "inpr-fix",
  },
  {
    id: "close",
    command: "work-on/close",
    buildArgs: async (state, ctx, io) => {
      // Only --terminal-state is required by close.md; the rest are optional context.
      // forge#3506: fail closed — `merged` only from a null/merged reason. A residual
      // non-merged handoff reason (needs-human, awaiting-merge, engine-error, ...) must never
      // be closed as merged.
      const reason = state.terminalReason ?? null;
      if (reason !== null && !["merged", "decomposed", "invalid", "investigation"].includes(reason))
        throw new PhaseArgsError(`refusing close --terminal-state merged from terminalReason ${JSON.stringify(reason)}`);
      const terminal = reason === "decomposed" ? "decomposed"
        : reason === "invalid" ? "invalid"
        : reason === "investigation" ? "investigation" : "merged";
      const args = [String(state.issue), ...repoArgs(ctx), ...baseArgs(state)];
      // forge#3504: a merged close with no PR is fabricated evidence — require it.
      // forge#3534: an investigation close is PR-less by definition; never pass --pr.
      if (terminal !== "investigation" && (state.pr != null || terminal === "merged")) args.push("--pr", need(state.pr, "pr", /^[0-9]+$/));
      if (state.branch) args.push("--branch", need(state.branch, "branch", BRANCH_RE));
      const wt = await resolveWorktree(state, io);
      if (wt && PATH_RE.test(wt)) args.push("--worktree", wt);
      args.push("--terminal-state", terminal);
      return args;
    },
    entryCondition: (s) => s.committed.includes("review")
      || (s.committed.includes("build") && s.terminalReason === "investigation"), // forge#3534
    async reconcile(state, io) {
      // Idempotent resume: issue already CLOSED → skip the LLM re-run. forge#3644: the
      // workflow:merged label alone is NOT proof close ran — remediate M7 labels the issue
      // merged right after `gh pr merge`, while a staging-base PR leaves it OPEN. Treating
      // OPEN + workflow:merged as done made close.reconcile swallow remediate's closeHandoff
      // (remediate's own check, in its AUTO-LANDED branch, requires CLOSED + the label, a
      // strict subset of what satisfies this predicate on a CLOSED issue).
      const snap = await issueSnapshot(state.issue, io);
      if (!snap.ok) return { satisfied: false };
      if (snap.state === "CLOSED" && state.terminalReason === "investigation") {
        // forge#3534: the implement child closes an investigation issue itself, so CLOSED is no
        // proof close.md ran (board, summary, trajectory). Its own idempotency key is the
        // FORGE:TRAJECTORY comment; only that makes this satisfied.
        // forge#3772: investigation exits are normally single-phase (close.md C1 skips the
        // multi-phase guard for them); a trusted current-cycle PHASE:COMPLETE is accepted as a
        // safety net so a multi-phase body cannot make every retry fail.
        try {
          return { satisfied: await hasInvestigationCloseEvidence(state.issue, io), terminalReason: "investigation" };
        } catch { return { satisfied: false }; }
      }
      if (snap.state === "CLOSED") return { satisfied: true };
      // forge#3545: a current-cycle FORGE:PHASE:COMPLETE means close already ran to its
      // PHASE_COMPLETE exit; do not re-run it.
      if (snap.state === "OPEN") {
        try {
          const { comments } = await issueMarkers(state.issue, io);
          if (hasPhaseComplete(sliceToCurrentCycle(comments))) return { satisfied: true, terminalReason: "phase-complete" };
        } catch { /* fail closed: not satisfied */ }
      }
      return { satisfied: false };
    },
    async detectOutcome(state, io) {
      const snap = await issueSnapshot(state.issue, io);
      if (!snap.ok) return { status: "failed", detail: "malformed gh response" };
      // forge#2353: a bare `state === "CLOSED"` is NOT sufficient evidence that
      // a PR actually merged — the divergence guard in bin/engine.mjs (forge#2352)
      // can now route a closed-as-invalid or otherwise closed-not-merged issue
      // into this phase (see that guard's own comment for why `close` is exempt
      // from it), and reporting `terminalReason: "merged"` for that case would
      // inflate run-log/telemetry merge-rate consumers with runs that never
      // shipped a PR. Only `workflow:merged` — the label the review phase's own
      // merge flow sets — is proof of an actual merge. A CLOSED issue without
      // that label is still a real terminal state (nothing left for this phase
      // to do), just not a "merged" one — reuse the existing "invalid" reason
      // (already in TERMINAL_REASONS) rather than inventing a new one.
      // SEC-1: the label alone is not proof either. A reopened or never-closed issue can still
      // carry a stale `workflow:merged`, so "merged" requires CLOSED together with the label
      // (same predicate as the remediate `mergedResult`). A label without CLOSED falls through
      // to the OPEN / PHASE_COMPLETE / "issue not closed" paths below.
      if (snap.state === "CLOSED" && snap.labels.includes(PHASE_MARKERS.close.completionLabel))
        return { status: "committed", terminalReason: "merged", outputs: {} };
      // forge#3534: an investigation exit closes the issue itself; keep that reason honest.
      if (snap.state === "CLOSED") {
        if (state.terminalReason !== "investigation")
          return { status: "committed", terminalReason: "invalid", outputs: {} };
        // The issue is always already CLOSED for an investigation run, so require the same
        // positive evidence as reconcile (a trusted FORGE:TRAJECTORY); fail closed on error.
        let ran = false;
        try { ran = await hasInvestigationCloseEvidence(state.issue, io); } catch { ran = false; }
        return ran
          ? { status: "committed", terminalReason: "investigation", outputs: {} }
          : { status: "failed", detail: "investigation close: no FORGE:TRAJECTORY" };
      }
      // forge#3545: PHASE_COMPLETE is a valid close exit (multi-phase issue: PR merged,
      // issue deliberately left OPEN). Only the current cycle's marker counts.
      if (snap.state === "OPEN") {
        const { comments } = await issueMarkers(state.issue, io);
        if (hasPhaseComplete(sliceToCurrentCycle(comments)))
          return { status: "committed", terminalReason: "phase-complete", outputs: {} };
      }
      return { status: "failed", detail: "issue not closed" };
    },
    isTerminalAfter: () => true,
  },
];

/**
 * forge#3570: confirm a phase's outcome from GitHub ground truth, through the
 * same trusted (`isTrustedComment`) + anchored (header-led, full-line sentinel)
 * marker model the headless engine uses. For callers that only know a phase id
 * (the interactive SubagentStop hook) and must never trust transcript text.
 *
 * `context` / `architect` are not engine phases (forge#3499) but the interactive
 * path still tracks them: committed iff a trusted, anchored `:COMPLETE` comment
 * exists. Unknown phase ids fail. Fetch errors propagate (the caller fails open).
 *
 * @param {string} phaseId
 * @param {object} state
 * @param {object} io
 * @returns {Promise<{status: string, detail?: string, terminalReason?: string, outputs?: object}>}
 */
export async function detectTrustedOutcome(phaseId, state, io) {
  const phase = PHASES.find((p) => p.id === phaseId);
  if (phase) return phase.detectOutcome(state, io);
  if (phaseId === "context" || phaseId === "architect") {
    const m = PHASE_MARKERS[phaseId];
    const { comments } = await issueMarkers(state.issue, io);
    if (hasMarker(comments, m.header, m.completionMarker)) return { status: "committed", outputs: {} };
    return { status: "failed", detail: `no ${m.completionMarker} marker` };
  }
  return { status: "failed", detail: `unknown phase: ${phaseId}` };
}

/**
 * Parse the LAST `REVIEW_RESULT:` block from a phase's final reply (forge#3521).
 * Untrusted model output: only the fixed keys below are read, via anchored
 * line matches; `pr_number` must be digits-only. Returns null when absent.
 */
export function isCiPendingBlocker(blocker) {
  return typeof blocker === "string" && /checks still pending/i.test(blocker) && !/ci gate/i.test(blocker);
}

export function parseReviewResult(text) {
  if (typeof text !== "string" || !text) return null;
  const lines = text.split(/\r?\n/);
  let start = -1;
  for (let i = 0; i < lines.length; i++) if (/^\s*REVIEW_RESULT:\s*$/.test(lines[i])) start = i;
  if (start < 0) return null;
  const out = {};
  for (let i = start + 1; i < lines.length; i++) {
    const m = /^\s+(status|next|remediation|pr_number):[ \t]*(\S*)[ \t]*$/.exec(lines[i]);
    if (m) { if (!(m[1] in out)) out[m[1]] = m[2]; continue; }
    // `blocker` is free text (spaces): rest of the anchored line, first wins, only ever substring-tested.
    const b = /^\s+blocker:[ \t]*(.*?)[ \t]*$/.exec(lines[i]);
    if (b) { if (!("blocker" in out)) out.blocker = b[1].slice(0, 500); continue; }
    if (/^\s+[A-Za-z_]+:/.test(lines[i]) || !lines[i].trim()) continue;
    break;
  }
  if (out.pr_number !== undefined && !/^[0-9]+$/.test(out.pr_number)) delete out.pr_number;
  return out;
}

async function openPrFor(state, io) {
  if (!state.branch) return null;
  const out = await io.gh(["pr", "list", "--head", state.branch, "--json", "number", "--state", "all"]);
  try { const a = JSON.parse(out || "[]"); return a[0]?.number ?? null; } catch { return null; }
}
/**
 * forge#3535: the merged PR (if any) that shipped `branch` into `lane`.
 * Build keys off the branch resolved from FORGE:BUILDER:COMPLETE, not
 * `state.branch` (null on a fresh re-run), so this takes the branch explicitly.
 * A PR merged into a different base, a closed-unmerged PR, no PR, or any
 * gh/JSON error yields null: unknown is never "merged" (forge#3504/#3506).
 * Returns `{ number }` with a real integer PR number, else null.
 */
async function mergedPrForBranch(branch, lane, io) {
  if (!branch || !lane) return null;
  try {
    const out = await io.gh(["pr", "list", "--head", branch, "--state", "all",
      "--json", "number,state,mergedAt,baseRefName"]);
    const a = JSON.parse(out || "[]");
    if (!Array.isArray(a)) return null;
    const hit = a.find((p) => p && typeof p === "object" && Number.isInteger(p.number)
      && (!!p.mergedAt || p.state === "MERGED") && p.baseRefName === lane);
    return hit ? { number: hit.number } : null;
  } catch { return null; }
}
/**
 * forge#3931: true when the newest trusted FORGE:NOTE_DISPOSITION on the PR covers the live head
 * (`reviewed_sha`) and filed at least one ISSUE (`findings_filed` > 0). Trusted comments only; an
 * unreadable PR, missing head or unparsable record returns false (fail closed: no handoff).
 */
async function blockingDispositionAtHead(pr, io) {
  if (!pr?.head) return false;
  try {
    const { comments } = await issueMarkers(pr.number, io);
    const recs = comments.filter((b) => /^\s*<!--\s*FORGE:NOTE_DISPOSITION:/.test(b));
    if (!recs.length) return false;
    const first = recs[recs.length - 1].split("\n", 1)[0];
    const sha = /\breviewed_sha=([0-9a-f]{40,64})\b/.exec(first)?.[1];
    const filed = /\bfindings_filed=(\d+)\b/.exec(first)?.[1];
    return sha === pr.head && Number(filed) > 0;
  } catch { return false; }
}
async function prStatusFor(state, io) {
  const n = await openPrFor(state, io);
  if (!n) return null;
  const out = await io.gh(["pr", "view", String(n), "--json", "number,state,labels,mergedAt,headRefOid"]);
  let j;
  try { j = JSON.parse(out || "{}"); } catch { return null; }
  const labels = (j.labels || []).map((l) => l.name || l);
  return { number: j.number, merged: !!j.mergedAt || j.state === "MERGED",
           needsHuman: labels.includes("needs-human"),
           remediating: labels.includes("workflow:remediating"),
           head: typeof j.headRefOid === "string" && SHA_RE.test(j.headRefOid) ? j.headRefOid : null };
}
const SHA_RE = /^[0-9a-f]{40,64}$/;

/**
 * forge#3931: true only when the newest trusted FORGE:REMEDIATION:COMPLETE names a
 * `**Head**:` SHA that differs from the live PR head, i.e. the trail was produced for
 * an older head. Any unreadable input (no pr, no trail, `unknown`/missing head, gh or
 * parse failure) returns false so callers keep today's behaviour (fail closed).
 */
export async function remediationHeadStale(state, io) {
  if (state?.pr == null) return false;
  try {
    const { comments } = await issueMarkers(state.issue, io);
    const latest = latestMarked(comments, PHASE_MARKERS.remediate.header, PHASE_MARKERS.remediate.completionMarker);
    const recorded = latest === null ? null : /\*\*Head\*\*:[ \t]*([0-9a-f]{40,64})\b/.exec(latest)?.[1] ?? null;
    if (!recorded) return false;
    const j = JSON.parse((await io.gh(["pr", "view", String(state.pr), "--json", "headRefOid"])) || "{}");
    return typeof j.headRefOid === "string" && SHA_RE.test(j.headRefOid) && j.headRefOid !== recorded;
  } catch { return false; }
}

/**
 * forge#3931 (CONC-1): hydrate-time cycle reset is safe only when the hydrated progress is provably from an
 * OLDER cycle. The index carries no cycle number, so a same-cycle mid-flight or blocked run must not reset.
 * Provable = a terminal index AND live GitHub state showing the issue OPEN with `needs-human` and
 * `workflow:remediating` both clear AND no OPEN PR on the branch. Any unreadable input returns false.
 */
export async function cycleResetProvable(state, io) {
  if (!state?.terminal) return false;
  try {
    const snap = await issueSnapshot(state.issue, io);
    if (!snap.ok || snap.state !== "OPEN") return false;
    if (snap.labels.includes("needs-human") || snap.labels.includes("workflow:remediating")) return false;
    if (state.branch) {
      const a = JSON.parse((await io.gh(["pr", "list", "--head", state.branch, "--json", "number,state", "--state", "all"])) || "[]");
      if (!Array.isArray(a) || a.some((p) => p && p.state === "OPEN")) return false;
    }
    return true;
  } catch { return false; }
}

/** The engine's transition function: first uncommitted phase whose gate holds. */
export function pickPhase(state) {
  if (state.terminal) return null;
  for (const p of PHASES) {
    if (state.committed.includes(p.id)) continue;
    if (p.entryCondition(state)) return p;
  }
  return null;
}
