// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #5986: the per-issue attempts ledger `{attempts, signatures[], lastInputHash, spend}`. It lives in the batch state.json (cache) and is
 * mirrored as one hidden `FORGE:ATTEMPTS` comment (the register). Readmission needs a new input hash; the same hash after a failure is
 * refused (`loop.no_new_input`); a lifetime budget breach escalates once (`FORGE:ESCALATION`, needs-human) until the hash changes.
 * Nothing here clears the ledger: releaseHeld, --requeue and --set-env leave it alone. A missing ledger always admits.
 */
import { createHash } from "node:crypto";
import { parseContractComment } from "./render.mjs";
import { AMENDMENT_ERROR_RE } from "./amendment-schema.mjs";
import { recoveryClassOf, OUTCOME_CODES } from "../engine/outcome-codes.mjs";
import { postUpsert, postKeyed, findLeading, engineCommentCount } from "./statuscomment.mjs";

export const ATTEMPTS_MARKER = "FORGE:ATTEMPTS";
export const ESCALATION_MARKER = "FORGE:ESCALATION";
export const NO_NEW_INPUT = "loop.no_new_input";
export const DEFAULT_ISSUE_ATTEMPTS = 4;
export const DEFAULT_MAX_IDENTICAL = 2;
/** #7033: the hard cap per issue, over every attempt and requeue (owner decision 2026-12-22): whichever is reached first stops the lane. */
export const DEFAULT_MAX_USD = 10;
export const DEFAULT_MAX_REVIEWS = 20;
/** A comment starting with `<!-- FORGE:BUDGET_GRANT usd=N reviews=N -->` from a person with write access raises that issue's cap. */
export const GRANT_MARKER = "FORGE:BUDGET_GRANT";

const sha = (s) => createHash("sha256").update(String(s)).digest("hex").slice(0, 16);
const majorMinor = (v) => (/^v?(\d+)\.(\d+)/.exec(String(v ?? "")) ?? []).slice(1, 3).join(".");
const labelName = (l) => (typeof l === "string" ? l : l?.name);

/** Hash of what a person can change: title+body, labels (not needs-human), operator FORGE:DECISION comments, engine and sandbox engine major.minor, contract hash. */
export function computeInputHash({ title = "", body = "", labels = [], decisions = [], engineVersion = null, sandboxVersion = null, contractHash = null } = {}) {
  const ls = (labels ?? []).map(labelName).filter((n) => n && n !== "needs-human" && !String(n).startsWith("needs-human:")).sort();
  return sha(JSON.stringify([String(title), String(body), ls, (decisions ?? []).map(String), majorMinor(engineVersion), majorMinor(sandboxVersion), contractHash ?? null]));
}

/** #6334: wording variants of one contract or tooling defect share a class, so alternating signatures still count together. */
const ZERO_TESTS_RE = /no test files found|\b0 tests? collected|collected 0 items|no tests? (?:ran|were collected|found)/i;
const CLI_USAGE_RE = /\bUnknown option\b|Unrecognized CLI Parameter|error: unrecognized arguments/i;
export const CONTRACT_CLASS = "contract.invalid";
export function failureClass(code, detail) {
  const d = String(detail ?? "");
  return code === CONTRACT_CLASS || ZERO_TESTS_RE.test(d) || CLI_USAGE_RE.test(d) || AMENDMENT_ERROR_RE.test(d) ? CONTRACT_CLASS : null;
}
const sigClass = (s) => s.cls ?? (s.sig.includes("|") ? failureClass(s.sig.split("|")[0], s.sig.split("|").slice(1).join("|")) : null);
/** Hash of a failure's whole output with numbers and hex ids normalised: two identical validate outputs hash alike. */
export const outputHash = (d) => (String(d ?? "").trim() ? sha(String(d).replace(/\b[0-9a-f]{7,40}\b/g, "").replace(/\d+/g, "#").replace(/\s+/g, " ").trim()) : null);

export const isCapCode = (code) => code === OUTCOME_CODES.BUDGET_ISSUE_USD || code === OUTCOME_CODES.BUDGET_ISSUE_REVIEWS;
/** What a `lanes` entry keeps besides its signature: when the lane ended, whether a recovery followed, whether a person stepped in just before it. */
const laneMarks = (s) => ({ ...(s?.recovered ? { recovered: true } : {}), ...(Number.isFinite(s?.at) ? { at: s.at } : {}), ...(s?.fresh ? { fresh: true } : {}) });
export const emptyLedger = () => ({ attempts: 0, signatures: [], lastInputHash: null, spend: 0 });
export function normalizeLedger(x) {
  if (!x || typeof x !== "object") return emptyLedger();
  return { attempts: Number.isInteger(x.attempts) && x.attempts > 0 ? x.attempts : 0, signatures: Array.isArray(x.signatures) ? x.signatures.map((s) => ({ ...s, sig: String(s?.sig ?? "") })) : [],
    lastInputHash: typeof x.lastInputHash === "string" ? x.lastInputHash : null, spend: Number(x.spend) > 0 ? Number(x.spend) : 0, ...(Number.isInteger(x.comments) && x.comments >= 0 ? { comments: x.comments } : {}), ...(x.escalated ? { escalated: x.escalated } : {}), ...(x.hostPin ? { hostPin: true } : {}), ...(Number(x.usd) > 0 ? { usd: Number(x.usd) } : {}), ...(Number.isInteger(x.reviews) && x.reviews > 0 ? { reviews: x.reviews } : {}), ...(isCapCode(x.capped) ? { capped: x.capped } : {}), ...(Array.isArray(x.lanes) ? { lanes: x.lanes.map((s) => ({ sig: String(s?.sig ?? ""), ...laneMarks(s) })) } : {}) };
}

/** `{maxAttempts, maxIdentical}` from the orchestration config (posint, else the defaults 4 and 2). */
export const budgets = (cfg) => ({ maxAttempts: Number(cfg?.maxAttempts) >= 1 ? Math.floor(cfg.maxAttempts) : DEFAULT_ISSUE_ATTEMPTS, maxIdentical: Number(cfg?.maxIdentical) >= 1 ? Math.floor(cfg.maxIdentical) : DEFAULT_MAX_IDENTICAL });
/** #7033: `orchestration.max_usd_per_issue` / `max_reviews_per_issue` (defaults $10 and 20) as the lane and the attempts ledger take them. */
export const issueCapsOf = (orch) => ({ maxUsd: orch.maxUsdPerIssue, maxReviews: orch.maxReviewsPerIssue });
/** #7033: `{maxUsd, maxReviews}` (positive, else the defaults $10 and 20). */
export const capsOf = (cfg) => ({ maxUsd: Number(cfg?.maxUsd) > 0 ? Number(cfg.maxUsd) : DEFAULT_MAX_USD, maxReviews: Number(cfg?.maxReviews) >= 1 ? Math.floor(cfg.maxReviews) : DEFAULT_MAX_REVIEWS });

const micro = (x) => Math.round(x * 1e6) / 1e6;
/** #7033: an issue's lifetime `{usd, reviews}`. A ledger written before `usd` existed starts from its failed lanes' `spend`. */
export const lifetimeOf = (ledger) => { const l = normalizeLedger(ledger); return { usd: Math.max(l.usd ?? 0, l.spend), reviews: l.reviews ?? 0 }; };
/** The ledger with its lifetime totals raised to `t` (they never go down, so a stale copy cannot erase spend). */
export function mergeTotals(ledger, t) {
  const l = normalizeLedger(ledger), usd = micro(Math.max(l.usd ?? 0, Number(t?.usd) || 0)), reviews = Math.max(l.reviews ?? 0, Number(t?.reviews) || 0);
  return { ...l, ...(usd > 0 ? { usd } : {}), ...(reviews > 0 ? { reviews } : {}) };
}
/** The cap `totals` has reached (`{code, detail}`), or null. Reached means no further model session starts. */
export function capBreach({ usd = 0, reviews = 0 } = {}, cfg) {
  const { maxUsd, maxReviews } = capsOf(cfg), totals = `$${usd.toFixed(2)} of $${maxUsd.toFixed(2)}, ${reviews} of ${maxReviews} reviewer sessions`;
  if (usd >= maxUsd) return { code: OUTCOME_CODES.BUDGET_ISSUE_USD, limit: "cost limit", key: "max_usd_per_issue", totals };
  if (reviews >= maxReviews) return { code: OUTCOME_CODES.BUDGET_ISSUE_REVIEWS, limit: "reviewer-session limit", key: "max_reviews_per_issue", totals };
  return null;
}
/** `cfg` plus every grant on the issue. Only a person with write access can grant: never a bot, so a lane cannot raise its own cap. */
export function withGrants(cfg, comments) {
  let { maxUsd, maxReviews } = capsOf(cfg);
  for (const c of comments ?? []) {
    const m = new RegExp(`^\\s*<!--\\s*${GRANT_MARKER}\\s([^>]*?)-->`).exec(String(c?.body ?? ""));
    if (!m || !["OWNER", "MEMBER", "COLLABORATOR"].includes(c?.authorAssociation) || c?.author?.is_bot || /\[bot\]$|^app\//.test(String(c?.author?.login ?? ""))) continue;
    maxUsd += Number(/\busd=(\d+(?:\.\d+)?)/.exec(m[1])?.[1] ?? 0); maxReviews += Number(/\breviews=(\d+)/.exec(m[1])?.[1] ?? 0);
  }
  return { ...cfg, maxUsd, maxReviews };
}
/** The one comment (and lane detail) of a capped issue: which limit tripped, the totals, the last blocker, where the work is, how to continue. */
export function renderCapStop(b, { blocker = null, branch = null } = {}) {
  return [`Stopped: this issue reached its ${b.limit} (\`orchestration.${b.key}\`).`, "", `**Total so far, all attempts**: ${b.totals}`,
    ...(blocker ? [`**Last blocker**: ${blocker}`] : []), ...(branch ? [`**Work so far**: branch \`${branch}\``] : []), "",
    `No further model session starts. To continue, raise the limit in forge.yaml, or have someone with write access post a comment that starts with \`<!-- ${GRANT_MARKER} usd=5 reviews=10 -->\`; then remove \`needs-human\` or requeue. Removing the label alone does not restart it.`].join("\n");
}

export const REVIEW_ROLES = Object.freeze(["reviewer", "verifier"]);
/**
 * #7033: the cap inside one lane. `seed` reads the earlier totals from the issue's FORGE:ATTEMPTS comment; `take(role)` runs before every
 * model session, throws once a limit is reached, and reserves a reviewer's slot synchronously (parallel reviewers cannot overrun it; a failed
 * or discarded session stays counted); `spend` adds a session's cost; `save` writes the totals back, coalesced and best effort.
 */
export function makeIssueCap({ cfg, gh, repo, issue, trusted }) {
  let caps = capsOf(cfg), base = { usd: 0, reviews: 0 }, wasCapped = false, usd = 0, reviews = 0, sessions = 0, capped = null, queued = null, last = Promise.resolve();
  const totals = () => ({ usd: micro(base.usd + usd), reviews: base.reviews + reviews });
  const write = async () => {
    const comments = JSON.parse(String(await gh(["issue", "view", String(issue), "-R", repo, "--json", "comments"]))).comments ?? [];
    const prior = findLeading(comments, ATTEMPTS_MARKER, trusted), { capped: _, ...l } = mergeTotals(prior ? parseAttempts(prior.body) : null, totals());
    await postUpsert({ gh, repo, issue, markers: ATTEMPTS_MARKER, body: "", trusted, comments, attrs: JSON.stringify(normalizeLedger({ ...l, ...(capped ? { capped } : {}) })) });
  };
  return {
    seed(comments) {
      const c = findLeading(comments, ATTEMPTS_MARKER, trusted), l = c ? parseAttempts(c.body) : null;
      base = lifetimeOf(l); wasCapped = Boolean(l?.capped); caps = capsOf(withGrants(cfg, comments));
    },
    take(role) {
      const b = capBreach(totals(), caps);
      if (b) throw Object.assign(new Error(`${b.code}: ${b.totals}`), { laneCode: b.code, issueCap: b });
      sessions++;
      if (REVIEW_ROLES.includes(role)) reviews++;
    },
    spend(x) { if (Number(x) > 0) usd += Number(x); },
    save() { return (queued ??= last = last.then(() => { queued = null; return write(); }).catch(() => {})); },
    /** Marks the ledger capped; false when an earlier lane already told the person and nothing ran since. */
    stop(code) { capped = code; return !(wasCapped && sessions === 0); },
    /** The last write of the lane: a reserved slot whose session never reported is saved too. */
    async finish() { if (sessions || capped) this.save(); await last; },
    record: () => ({ ...totals(), maxUsd: caps.maxUsd, maxReviews: caps.maxReviews }),
  };
}

/** The ledger after one failed lane (a new object): attempts+1, the signature with its run link, the hash it ran under, spend added. */
const normDetail = (d) => String(d ?? "").replace(/https?:\/\/\S+/g, "").replace(/\b[0-9a-f]{7,40}\b/g, "").replace(/\d+/g, "#").replace(/\s+/g, " ").trim().slice(0, 200);
/** #5931: what blocked a lane: code, normalized detail, contract hash, the engine version the lane ran, placement, and the env keys the detail names. */
export function blockerSignature({ code = null, detail = "", contractHash = null, engineVersion = null, placement = null, env = null } = {}) {
  const envKeys = [...new Set(String(detail ?? "").match(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g) ?? [])].sort();
  return { code: code ?? null, detail: normDetail(detail), contractHash: contractHash ?? null, engineVersion: engineVersion ? majorMinor(engineVersion) || String(engineVersion) : null, placement: placement ?? null, ...(envKeys.length ? { envKeys, env: Object.fromEntries(envKeys.map((k) => [k, env?.[k] == null ? null : sha(env[k])])) } : {}) };
}
/** A credentials block naming ops_credentials is pinned to the host on readmit. */
export const isCredentialsBlock = (detail) => /ops_credentials/i.test(String(detail ?? "")) && /credential/i.test(String(detail ?? ""));

/**
 * Report-only: every failed lane, including one an automatic recovery followed. `attempts` and `signatures` (which enforce) count only the
 * final failure of a recovery chain, so AlterLab#44609 ran 4 full lanes and read as 2. A ledger written before `lanes` starts from its signatures.
 */
export const lanesOf = (ledger) => ledger?.lanes ?? (ledger?.signatures ?? []).map((s) => ({ sig: String(s?.sig ?? "") }));
export function recordFailure(ledger, { signature, hash = null, spend = 0, run = null, blocker = null, output = null, at = null }) {
  const l = normalizeLedger(ledger);
  const changed = hash && l.lastInputHash && hash !== l.lastInputHash; // a new input starts a new escalation window, the lifetime counters stay
  const { escalated, capped, ...rest } = l; // #7033: a lane that ran and failed otherwise is no longer stopped by the cap
  const cls = failureClass(String(signature ?? "").split("|")[0], String(signature ?? "").split("|").slice(1).join("|"));
  const pin = l.hostPin || (blocker && isCredentialsBlock(blocker.detail)); // `comments` (the engine comment count seen at the last mirror) rides along
  return { ...rest, lanes: [...lanesOf(l), { sig: String(signature ?? ""), ...laneMarks({ at }) }], ...(pin ? { hostPin: true } : {}), ...(escalated && !changed ? { escalated } : {}), attempts: l.attempts + 1, signatures: [...l.signatures, { sig: String(signature ?? ""), ...(cls ? { cls } : {}), ...(output ? { out: output } : {}), ...(hash ? { hash } : {}), ...(run ? { run } : {}), ...(blocker ? { blocker } : {}) }], lastInputHash: hash ?? l.lastInputHash, spend: Math.round((l.spend + (Number(spend) || 0)) * 1e6) / 1e6 };
}

/** The ledger with one failed lane that is about to be recovered (a new object); nothing that enforces changes. `fresh`: a person stepped in since the lane before it. */
export function recordRecovered(ledger, signature, { at = null, fresh = false } = {}) {
  const l = normalizeLedger(ledger);
  return { ...l, lanes: [...lanesOf(l), { sig: String(signature ?? ""), ...laneMarks({ recovered: true, at, fresh }) }] };
}

/**
 * Finding kinds that mean one underlying failure whatever code the lane ended on: `failure.repeated` is the engine's own park of a
 * `conformance.unimplemented` it saw before. Add a family only for kinds the same fix resolves.
 */
const FAILURE_FAMILIES = Object.freeze({
  "visual.screenshots": ["visual_screenshots_missing", "page_visual_missing", "page_visual_failed"], // no usable screenshot of the page
  "visual.critique": ["visual_critique_missing", "visual_critique_failed"], // the page was judged, or should have been
});
/** The family of a lane signature, or null. Every finding kind it names must belong: a mixed failure is not the same failure. */
export function failureFamily(sig) {
  const kinds = (/the same failing (?:finding|requirement)\(s\)[^()]*\(([^()]*)\)/.exec(String(sig ?? ""))?.[1] ?? "").split(",").map((k) => k.trim()).filter(Boolean);
  return Object.keys(FAILURE_FAMILIES).find((f) => kinds.length && kinds.every((k) => FAILURE_FAMILIES[f].includes(k))) ?? null;
}
const codeOf = (s) => (s ? s.sig.split("|")[0] : "");
/** The same non-environment failure: the same code, or one family under two codes. An environment (mechanical) code never counts. */
function sameFailure(a, b) {
  if (!codeOf(a) || !codeOf(b) || [a, b].some((s) => recoveryClassOf({ code: codeOf(s) }) === "mechanical")) return false;
  return codeOf(a) === codeOf(b) || (failureFamily(a.sig) !== null && failureFamily(a.sig) === failureFamily(b.sig));
}
/** Whether a `--requeue` entry is a person's: not the runner's own (`by: "reconcile"`), nor the issue watch re-driving a claim through the CLI. */
export const isPersonRequeue = (e) => (e?.by ?? "operator") !== "reconcile" && !/^issue-watch: /.test(String(e?.reason ?? ""));
/**
 * Report-only: the rules that would have stopped the automatic recovery about to start. Never consulted to stop a lane.
 * `repeat`: the last two failed lanes ended on the same failure (`sameFailure`) and no person stepped in between (`fresh`). `regression`:
 * the lane ended conformance.regression. `budget`: today's limits (`breach`), had they counted recovered lanes.
 */
export function wouldStop(ledger, cfg) {
  const l = normalizeLedger(ledger), lanes = lanesOf(l), last = lanes.at(-1), rules = [];
  if (!last?.fresh && sameFailure(last, lanes.at(-2))) rules.push("repeat");
  if (codeOf(last) === "conformance.regression") rules.push("regression");
  if (breach({ attempts: lanes.length, signatures: lanes }, cfg)) rules.push("budget");
  return rules;
}

/** The breach of the lifetime budget, or null: attempts reached the cap, or one signature reached `maxIdentical` failures. */
export function breach(ledger, cfg) {
  const l = normalizeLedger(ledger), { maxAttempts, maxIdentical } = budgets(cfg);
  const counts = new Map();
  for (const s of l.signatures) { const k = sigClass(s) ? `class ${sigClass(s)}` : s.sig; counts.set(k, (counts.get(k) ?? 0) + 1); }
  const worst = [...counts].sort((a, b) => b[1] - a[1])[0];
  if (worst && worst[1] >= maxIdentical) return { kind: "identical", detail: `failure signature \`${worst[0]}\` repeated ${worst[1]} times (max_identical_signature ${maxIdentical})` };
  const [p, q] = l.signatures.slice(-2); // #6334: the same output twice in a row is a loop whatever the signature says
  if (p?.out && p.out === q?.out) return { kind: "identical", detail: "the last two failures had identical output" };
  if (l.attempts >= maxAttempts) return { kind: "attempts", detail: `${l.attempts} lanes ran (max_attempts_per_issue ${maxAttempts})` };
  return null;
}

/**
 * Admission of a re-run. `hash` null (unreadable input) fails open. Returns {ok:true} or {ok:false, code, reason}: `escalate` (a budget
 * breach not yet escalated), or `loop.no_new_input` (the same input after a failure).
 */
export function admitInput(ledger, hash, cfg, cur = null) {
  const l = normalizeLedger(ledger);
  if (!hash || !l.attempts || !l.lastInputHash || hash !== l.lastInputHash) return { ok: true };
  const why = changedSince(l.signatures[l.signatures.length - 1]?.blocker, cur); // #5931: the hash omits placement and env values
  if (why) return { ok: true, reason: why };
  const b = breach(l, cfg);
  if (b && !l.escalated) return { ok: false, code: "escalate", reason: b.detail };
  const last = l.signatures[l.signatures.length - 1]?.sig;
  return { ok: false, code: NO_NEW_INPUT, reason: `input unchanged since the last failure${last ? ` (\`${last}\`)` : ""}${b ? `; ${b.detail}` : ""}` };
}

/** What relevant thing changed since the blocker (engine version, placement, contract hash, a referenced env key), or null. */
export function changedSince(b, cur) {
  if (!b || !cur) return null;
  const diff = (a, c) => a != null && c != null && String(a) !== String(c);
  if (diff(b.engineVersion, cur.engineVersion ? majorMinor(cur.engineVersion) || cur.engineVersion : null)) return `engine version changed ${b.engineVersion} -> ${cur.engineVersion}`;
  if (diff(b.placement, cur.placement)) return `placement changed ${b.placement} -> ${cur.placement}`;
  if (diff(b.contractHash, cur.contractHash)) return "contract hash changed";
  const keys = (b.envKeys ?? []).filter((k) => cur.env && cur.env[k] !== undefined && (b.env?.[k] ?? null) !== (cur.env[k] == null ? null : sha(cur.env[k])));
  return keys.length ? `env key changed: ${keys.join(", ")}` : null;
}

export const markEscalated = (ledger, at) => ({ ...normalizeLedger(ledger), escalated: at ?? true });

/** The one consolidated FORGE:ESCALATION body: signatures with run links, spend, what unblocks it. */
export function renderEscalation(ledger, reason) {
  const l = normalizeLedger(ledger);
  const rows = l.signatures.map((s, i) => `${i + 1}. \`${s.sig}\`${s.run ? ` (${s.run})` : ""}`);
  return [`Escalated to a person after ${l.attempts} attempt${l.attempts === 1 ? "" : "s"}: ${reason}.`, "", ...rows, "", `Spend: $${l.spend.toFixed(2)}`,
    "No further lanes run until the issue's input changes (edit the issue, add a FORGE:DECISION, or upgrade the engine); removing needs-human alone does not readmit it."].join("\n");
}

/** Hidden FORGE:ATTEMPTS comment body and its parse (null when absent or malformed). */
export const renderAttempts = (ledger) => `<!-- ${ATTEMPTS_MARKER} ${JSON.stringify(normalizeLedger(ledger))} -->`;
export function parseAttempts(body) {
  const m = new RegExp(`^\\s*<!--\\s*${ATTEMPTS_MARKER}\\s+(\\{.*\\})\\s*-->`, "s").exec(String(body ?? ""));
  if (!m) return null;
  try { return normalizeLedger(JSON.parse(m[1])); } catch { return null; }
}

/** Hash of the last trusted, parseable FORGE:CONTRACT comment (the frozen contract), or null. */
export function frozenContractHash(comments, trusted) {
  let h = null;
  for (const c of comments ?? []) {
    const b = String(c?.body ?? "");
    if (!b.startsWith("<!-- FORGE:CONTRACT -->") || !trusted(c)) continue;
    const fc = parseContractComment(b);
    if (fc?.hash) h = fc.hash;
  }
  return h;
}

/**
 * The orchestrate seam, bound to GitHub: `hash(n)` reads the issue and computes the input hash (null on any read failure: fail open),
 * `load(n)` reads the FORGE:ATTEMPTS comment, `caps(n)` the issue's cap with its grants, `mirror(n, ledger)` upserts the ledger, `notify(...)` posts the one escalation or the no-new-input note.
 */
export function makeAttemptsSeam({ gh, repo, engineVersion = null, hostVersion = null, sandboxVersion = null, cfg = {}, trusted = null, contractHash = null }) {
  const view = async (n) => JSON.parse(String(await gh(["issue", "view", String(n), "-R", repo, "--json", "title,body,labels,comments"])));
  const isTrusted = async () => trusted ?? (await import("./prefilter.mjs")).isTrustedIssueComment;
  let seenSandbox = sandboxVersion;
  return {
    noteSandboxVersion(v) { if (v) seenSandbox = v; },
    cfg,
    async hash(n) {
      try {
        const v = await view(n), t = await isTrusted();
        const decisions = (v.comments ?? []).filter((c) => /^\s*<!--\s*FORGE:DECISION\b/.test(c?.body ?? "") && t(c)).map((c) => c.body);
        return computeInputHash({ title: v.title, body: v.body, labels: v.labels, decisions, engineVersion, sandboxVersion: seenSandbox ?? hostVersion, // the version the lane ran; the host's only when none is known
           contractHash: contractHash ? await contractHash(n) : frozenContractHash(v.comments, t) });
      } catch { return null; }
    },
    async load(n) {
      try { const c = findLeading((await view(n)).comments, ATTEMPTS_MARKER, await isTrusted()); return c ? parseAttempts(c.body) : null; } catch { return null; }
    },
    /** #7033: the cap config plus the issue's grants; the plain config when the issue is unreadable. */
    async caps(n) { try { return withGrants(cfg, (await view(n)).comments); } catch { return cfg; } },
    /** Upserts the ledger comment (its lifetime totals never go down); returns the issue's engine comment count (for stats). */
    async mirror(n, ledger) {
      const t = await isTrusted();
      ledger = mergeTotals(ledger, await this.load(n));
      await postUpsert({ gh, repo, issue: n, markers: ATTEMPTS_MARKER, body: "", trusted: t, attrs: JSON.stringify(normalizeLedger(ledger)) });
      try { return engineCommentCount((await view(n)).comments, t); } catch { return null; }
    },
    async notify({ issue, code, ledger, reason, relabel = false }) {
      if (isCapCode(code)) { // #7033: `reason` is the comment of a stop decided here; a refused readmission only puts the label back
        if (reason) await postKeyed({ gh, repo, issue, marker: "FORGE:NEEDS_HUMAN", body: `## Needs human\n${reason}`, trusted: await isTrusted(), limit: Infinity }); // the stop is always told, however noisy the issue
        await gh(["issue", "edit", String(issue), "-R", repo, "--add-label", "needs-human"]);
        return;
      }
      if (code === "escalate") {
        await postUpsert({ gh, repo, issue, markers: ESCALATION_MARKER, body: renderEscalation(ledger, reason), trusted: await isTrusted() });
        await gh(["issue", "edit", String(issue), "-R", repo, "--add-label", "needs-human"]);
      } else {
        await postUpsert({ gh, repo, issue, markers: "FORGE:NO_NEW_INPUT", body: `${NO_NEW_INPUT}: ${reason}. Not readmitted; the existing label stays.`, trusted: await isTrusted() });
        if (relabel) await gh(["issue", "edit", String(issue), "-R", repo, "--add-label", "needs-human"]).catch(() => {}); // the label stays: a removal without new input does not readmit
      }
    },
  };
}
