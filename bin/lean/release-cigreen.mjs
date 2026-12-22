// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `ci-green` step of `forgedock release`. The default, ForgeDock-owned release flow is the v1.0 contract restored (commands/review-pr-staging.md
 * at dcfb86bf): open-finding gate -> CI green -> ONE review pass on the green head -> verdict. CI comes first because a CI failure after the
 * review moves the head and voids it (drift: #4358, #4360, #5212, #5567).
 *
 * The step runs the open-finding gate (an open review-finding issue blocks the release first), then waits for every required check of the
 * release PR head (branch protection and rulesets of the default branch plus forge.yaml gate.required_checks; forgedock/verify, forge/deploy-gate
 * and the gate-marker check are excluded). A failed check is rerun ONCE (reusing the #5502/#6014 attempt cap); if the rerun passes it is a flake:
 * green, and a `flaky-test` issue is filed naming the test when the log shows it. A check still red after its rerun gets ONE fix round (`fixRound`:
 * a CI fix in the release PR), then CI is awaited again. Timings (`ci_green_min`, `review_min`, `fix_rounds`, `review_passes`) go to `state.timing`,
 * which release status prints and the ledger mirrors. There is no switch to turn the step off.
 */
import { ciState, pendingCheckNames, requiredSet, settleStuckChecks, reviewStagingJson, reviewStagingIo } from "../review-staging.mjs";
import { requiredChecksRead } from "./effects.mjs";
import { attemptGuard, classifyFailure } from "./release-flakes.mjs";

export const CI_GREEN_POLL_MS = 30_000;
import { filingKeys } from "./release-subcritical.mjs";
import { stampBody } from "./origin-stamp.mjs";
export const CI_GREEN_MAX_WAIT_MIN = 40;
/** Statuses the release itself resolves after ci-green (the deploy gate settles at review): never awaited here, or ci-green waits on its own later step until the deadline. */
export const RELEASE_OWN_CHECKS = ["forge/deploy-gate", "forgedock/verify"];
/** The managed release gate (#5561): only a `release.managed` repo's verdict; elsewhere ci-green never waits on it. */
const MANAGED_GATE = "forge/release-gate";
const SEVERITY_ORDER = ["CRITICAL", "HIGH", "MEDIUM", "LOW"];
const json = (s) => JSON.parse(String(s || "null"));
/** `gh api --paginate --jq '.x[] | {..}'` prints one JSON object per line, across all pages. */
const ndjson = (s) => String(s || "").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
/** Polls (CI_GREEN_POLL_MS apart) to wait for a rerun's attempt number to advance before the checks are read again (#6173: a stale failed read is not a second failure); an unknown or never-advancing attempt ends after this many polls, bounded by the deadline, and reads as red. */
const RERUN_SETTLE_POLLS = 10;

/** forge.yaml `release.ci_green.max_wait_min` and `release.block_severity` (lowest blocking severity; default high) -> `{ciGreen, blockSeverity}`; only set keys are returned. */
export function ciGreenKeys(r) {
  const out = {};
  const wait = Number(r?.ci_green?.max_wait_min ?? r?.ci_green_max_wait_min);
  if (Number.isFinite(wait) && wait > 0) out.ciGreen = { maxWaitMin: Math.min(wait, 240) };
  const br = r?.ci_green?.base_relative_checks; // #6603: names (substrings) of checks always awaited on the release head
  if (Array.isArray(br) && br.length) out.ciGreen = { ...out.ciGreen, baseRelative: br.map(String) };
  const sev = String(r?.block_severity ?? "").trim().toUpperCase();
  if (SEVERITY_ORDER.includes(sev)) out.blockSeverity = sev;
  if (/^(true|on|yes|1)$/i.test(String(r?.review_fixes ?? ""))) out.reviewFixes = true; // compatibility knob, default off: the #5212 review fix lanes and delta passes
  if (/^(false|off|no|0)$/i.test(String(r?.fix_forward ?? ""))) out.fixForward = false; // #6601: default on (fix forward on a blocking finding); off restores the stop-at-blocker verdict
  Object.assign(out, filingKeys(r)); // #6443: release self-filing budget and m halt (NORTHSTAR rule 1)
  return out;
}

/** Set of severities that block: CRITICAL down to `config.blockSeverity` (default HIGH). */
export function blockSetOf(config) {
  const at = SEVERITY_ORDER.indexOf(config?.blockSeverity);
  return new Set(SEVERITY_ORDER.slice(0, at >= 0 ? at + 1 : 2));
}

/** `state.timing[key]`: minutes (1 decimal) added for `ms`, or a raw count with `raw`, or the value itself with `set`. */
export function addTiming(ctx, key, n, { raw = false, set = false } = {}) {
  const t = (ctx.state.timing ??= {});
  t[key] = set ? n : raw ? (t[key] ?? 0) + n : Math.round(((t[key] ?? 0) + n / 60_000) * 10) / 10;
  ctx.save?.();
}

/** Best-effort test name from a failed log: tap `not ok`, node test runner, jest/mocha, pytest/cargo style lines. */
export function flakyTestName(log) {
  const text = String(log ?? "");
  const pats = [/^\s*not ok \d+ - (.+)$/m, /^\s*(?:✖|✗|×) (.+?)(?: \(\d[^)]*\))?\s*$/m, /^\s*● (.+)$/m, /^\s*(?:FAILED|FAIL) (\S+(?:::\S+)*)/m, /^\s*test (\S+) \.\.\. FAILED/m, /^\s*\d+\) (.+)$/m];
  for (const re of pats) { const m = re.exec(text); if (m?.[1]?.trim()) return m[1].trim().slice(0, 120); }
  return null;
}

const runIdOf = (link) => /\/actions\/runs\/(\d+)/.exec(String(link ?? ""))?.[1] ?? null;
const bucketOf = (status, conclusion) => {
  if (status && status !== "completed") return "pending";
  if (["success", "neutral", "skipped"].includes(conclusion)) return "pass";
  if (conclusion === "cancelled") return "cancel";
  return conclusion ? "fail" : "pending";
};

/** Real effects of ci-green. Tests inject `ctx.io.ciGreen` with the same shape. */
export function realCiSeam(ctx) {
  const { io, repo } = ctx;
  const gh = (a) => io.gh(a);
  return {
    sleep: (ms) => io.sleep(ms),
    now: () => io.now?.() ?? Date.now(),
    // The open-finding gate first (review-staging --gate-only: bundle PR set + open review-finding issues). @returns null when it passes, else the reason.
    openGate: async (pr) => {
      const r = await reviewStagingJson([String(pr), "--gate-only"], { ...reviewStagingIo(), cwd: ctx.cwd ?? process.cwd(), env: process.env });
      return r.code === 0 ? null : String((r.lines ?? []).filter(Boolean).slice(-3).join(" | ")).slice(0, 400) || `exit ${r.code}`;
    },
    hasLabel: async (pr, label) => (json(await gh(["pr", "view", String(pr), "--repo", repo, "--json", "labels"]))?.labels ?? []).some((l) => (l.name ?? l) === label),
    isDraft: async (pr) => Boolean(json(await gh(["pr", "view", String(pr), "--repo", repo, "--json", "isDraft"]))?.isDraft),
    headOf: async (pr) => String(await gh(["pr", "view", String(pr), "--repo", repo, "--json", "headRefOid", "--jq", ".headRefOid"])).trim(),
    checks: async ({ head }) => {
      const runs = ndjson(await gh(["api", "--paginate", `repos/${repo}/commits/${head}/check-runs?per_page=100`, "--jq", ".check_runs[] | {name, status, conclusion, link: .details_url}"]));
      let statuses = [];
      try { statuses = ndjson(await gh(["api", "--paginate", `repos/${repo}/commits/${head}/status?per_page=100`, "--jq", ".statuses[] | {name: .context, state, link: .target_url}"])); } catch { /* check runs alone */ }
      const stuck = await settleStuckChecks([
        ...runs.map((k) => ({ name: k.name, bucket: bucketOf(k.status, k.conclusion), link: k.link })),
        ...statuses.map((k) => ({ name: k.name, bucket: k.state === "success" ? "pass" : k.state === "pending" ? "pending" : "fail", link: k.link })),
      ], async (id) => { // #6914: a check-run stuck in_progress under a completed+success run is a pass
        const run = json(await gh(["api", `repos/${repo}/actions/runs/${id}`, "--jq", "{status}"]));
        const jobs = ndjson(await gh(["api", "--paginate", `repos/${repo}/actions/runs/${id}/jobs?per_page=100`, "--jq", ".jobs[] | {id, name, conclusion}"]));
        return { status: run?.status, jobs };
      });
      return stuck;
    },
    required: async () => {
      const read = await requiredChecksRead({ gh, repo, lane: ctx.def });
      return requiredSet(read, ctx.config?.requiredChecks ?? []);
    },
    // #6603: tree SHA of a commit, null when unreadable (reuse then never applies).
    treeOf: async (sha) => { try { return String(await gh(["api", `repos/${repo}/commits/${sha}`, "--jq", ".commit.tree.sha"])).trim() || null; } catch { return null; } },
    runAttempt: async (id) => { try { return json(await gh(["run", "view", id, "--repo", repo, "--json", "attempt"]))?.attempt ?? null; } catch { return null; } },
    failedLog: async (id) => { try { return String(await gh(["run", "view", id, "--repo", repo, "--log-failed"])).slice(-20_000); } catch { return ""; } },
    rerunFailed: (id) => gh(["run", "rerun", id, "--repo", repo, "--failed"]),
    fileFlake: async ({ check, test, signature, tail, sha, pr }) => {
      const title = `Flaky test: ${test ?? check}`;
      try {
        const hit = json(await gh(["issue", "list", "--repo", repo, "--state", "open", "--search", `"${title}" in:title`, "--json", "number,title"]))?.find((i) => i.title === title);
        if (hit) return hit.number;
      } catch { /* no lookup: file a new one */ }
      const body = [`Required check \`${check}\` failed on release PR #${pr} at ${String(sha).slice(0, 7)} and passed on one rerun, so the release treated it as green and went on.`, test ? `Test: \`${test}\`` : "The log did not show a test name.", signature ? `Failure signature: ${signature}` : "", "", "```", String(tail ?? "").slice(-1200), "```"].filter((l) => l !== "").join("\n");
      try { await gh(["label", "create", "flaky-test", "--repo", repo, "--color", "FBCA04", "--description", "A test that fails and then passes on rerun", "--force"]); } catch { /* the label is best effort */ }
      for (const labels of [["--label", "flaky-test"], []]) {
        try { return Number(/\/issues\/(\d+)/.exec(String(await gh(["issue", "create", "--repo", repo, "--title", title, "--body", stampBody(body, "release-cigreen"), ...labels])))?.[1]) || null; } catch { /* retry without the label */ }
      }
      return null;
    },
  };
}
const ciSeamOf = (ctx) => ctx.io.ciGreen ?? (ctx.ciSeam ??= realCiSeam(ctx));

/** #6603: checks judged against the base branch, so a green staging run says nothing about them; they are always awaited on the release head. */
export const BASE_RELATIVE_DEFAULT = ["codeql", "code scanning", "code-scanning", "dco"];
const baseRelativeOf = (config) => { const l = (Array.isArray(config?.ciGreen?.baseRelative) ? config.ciGreen.baseRelative : BASE_RELATIVE_DEFAULT).map((x) => String(x).toLowerCase()); return (name) => l.some((x) => String(name).toLowerCase().includes(x)); };

/**
 * #6603: when the release head's tree equals the tree of the staging SHA preflight found green, the required checks that are not base-relative
 * already passed on it. @returns `{sha, passed}` (the non-base-relative required checks are green on staging SHA `sha`; `passed` names its green checks), else null; any unreadable read is null.
 */
async function stagingReuse(ctx, seam, head, required) {
  const sha = ctx.state?.stagingGreen?.sha;
  if (!sha || !seam.treeOf) return null;
  try {
    const [a, b] = [await seam.treeOf(head), await seam.treeOf(sha)];
    if (!a || a !== b) return null;
    const baseRel = baseRelativeOf(ctx.config);
    const checks = await seam.checks({ pr: null, head: sha });
    const st = ciState(checks, required.filter((n) => !baseRel(n)));
    return st.green ? { sha, passed: [...new Set(checks.filter((k) => k?.bucket === "pass").map((k) => String(k.name)))] } : null;
  } catch { return null; }
}

/** Per-head bookkeeping: checks already rerun, the first failure of each (test name, signature) and the flakes already filed. */
export const headRec = (state, head) => ((state.ciGreen ??= { heads: {}, flakes: [] }).heads[head] ??= { reran: [], firstFail: {}, filed: [] });

/**
 * #6519: `ci.on_request` of the release policy (a host that starts release-PR CI on purpose, by label). Disabled or absent: null, and no
 * code path below runs. @returns {{label, trigger, resignal, marker}|null}
 */
export function parseOnRequest(raw) {
  if (!raw || raw.enabled !== true) return null;
  const s = (v, d) => (typeof v === "string" && v.trim() ? v.trim() : d);
  return { label: s(raw.label, "ci:run"), trigger: raw.trigger === "manual" ? "manual" : "at_mark_ready", resignal: raw.resignal === "rerun" ? "rerun" : "draft_flip", marker: s(raw.not_requested_marker, "CI not requested") };
}

/**
 * Request CI on `pr`: the label first, then the ready event. A draft PR is marked ready (the first ready_for_review run is attempt 1); an
 * already-ready PR is re-signalled by `resignal` (a draft flip, or a rerun of the latest run). Recorded per head so it happens once.
 */
export async function requestCi(ctx, pr) {
  const { io, repo } = ctx, oc = ctx.config.onRequest;
  const view = json(await io.gh(["pr", "view", String(pr), "--repo", repo, "--json", "headRefOid,headRefName,isDraft"]));
  await io.gh(["pr", "edit", String(pr), "--repo", repo, "--add-label", oc.label]);
  if (view?.isDraft) await io.gh(["pr", "ready", String(pr), "--repo", repo]);
  else if (oc.resignal === "rerun") {
    const id = json(await io.gh(["run", "list", "--repo", repo, "--branch", String(view?.headRefName), "--limit", "1", "--json", "databaseId"]))?.[0]?.databaseId;
    if (id) await io.gh(["run", "rerun", String(id), "--repo", repo]);
  } else {
    await io.gh(["pr", "ready", String(pr), "--repo", repo, "--undo"]);
    await io.gh(["pr", "ready", String(pr), "--repo", repo]);
  }
  if (ctx.state && view?.headRefOid) { headRec(ctx.state, view.headRefOid).requested = true; ctx.save?.(); }
  return { head: view?.headRefOid ?? null, wasDraft: !!view?.isDraft };
}

/** Best effort: take the request label off `pr` (cancel/abandon). */
export async function dropRequestLabel(ctx, pr) {
  const oc = ctx.config?.onRequest;
  if (!oc || !pr) return false;
  try { await ctx.io.gh(["pr", "edit", String(pr), "--repo", ctx.repo, "--remove-label", oc.label]); return true; } catch { return false; }
}

/**
 * Wait until every required check of `pr`'s head is green. @returns
 * `{ok: true, head, flakes}` | `{red: true, head, failing}` (still red after its one rerun) | `{blocked: true, reason}` (timed out)
 * | `{notRequested, head, requested}` (#6519: checks gated behind the request label, only with `ci.on_request`).
 */
async function waitGreen(ctx, pr, seam) {
  const { state } = ctx;
  const deadline = seam.now() + (ctx.config?.ciGreen?.maxWaitMin ?? CI_GREEN_MAX_WAIT_MIN) * 60_000;
  for (;;) {
    const head = await seam.headOf(pr);
    let [checks, required] = [await seam.checks({ pr, head }), await seam.required()];
    if (!ctx.config?.managed) { required = required.filter((n) => n !== MANAGED_GATE); checks = checks.filter((k) => k.name !== MANAGED_GATE); } // the managed gate is not the verdict here (GATE_PASS + forge/deploy-gate are)
    const rec = headRec(state, head);
    if (rec.reusedFrom === undefined) { const r = await stagingReuse(ctx, seam, head, required); rec.reusedFrom = r?.sha ?? null; rec.stagingPassed = r?.passed ?? []; }
    if (rec.reusedFrom) { // #6603: only the base-relative checks, and checks staging never ran green (#6632: pull_request-only), are awaited on this head
      const baseRel = baseRelativeOf(ctx.config);
      const awaited = (n) => baseRel(n) || !(rec.stagingPassed ?? []).includes(String(n));
      required = required.filter(awaited); checks = checks.filter((k) => awaited(k.name));
      if (!rec.reuseNoted) { rec.reuseNoted = true; ctx.io.print?.(`release: ci-green: tree of ${String(head).slice(0, 7)} equals green staging ${String(rec.reusedFrom).slice(0, 7)}; awaiting only base-relative and PR-only checks (${required.join(", ") || "none"})`); ctx.save?.(); }
    }
    const st = ciState(checks, required);
    { // #6795: any running check is waited for, required or not, as review's pre-dispatch does (one shared definition)
      const pend = pendingCheckNames(checks);
      st.pending = [...new Set([...st.pending, ...pend])]; st.green = st.green && !pend.length;
    }
    if (st.green) {
      const flakes = [];
      for (const [check, ff] of Object.entries(rec.firstFail)) {
        if (rec.filed.includes(check)) continue;
        const issue = await seam.fileFlake({ check, test: ff.test, signature: ff.signature, tail: ff.tail, sha: head, pr });
        rec.filed.push(check);
        state.ciGreen.flakes.push({ check, test: ff.test ?? null, issue: issue ?? null, sha: head });
        flakes.push({ check, test: ff.test ?? null, issue: issue ?? null });
      }
      if (flakes.length) ctx.io.print?.(`release: ci-green: ${flakes.map((f) => `${f.check} (passed on rerun${f.issue ? `, flaky-test #${f.issue}` : ""})`).join("; ")}`);
      ctx.save?.();
      return { ok: true, head, flakes };
    }
    if (st.pending.length) {
      if (seam.now() >= deadline) return { blocked: true, reason: `required checks of #${pr} still pending after ${ctx.config?.ciGreen?.maxWaitMin ?? CI_GREEN_MAX_WAIT_MIN} min (${st.pending.join(", ")}); re-run the release once CI finishes` };
      await seam.sleep(CI_GREEN_POLL_MS);
      continue;
    }
    const oc = ctx.config?.onRequest;
    if (oc) { // #6519: a gated (never requested) check is not red: no rerun, no firstFail, no fix round, no flake
      const labelled = await seam.hasLabel(pr, oc.label);
      const gated = [];
      for (const name of st.failing) {
        const row = checks.find((k) => k.name === name && k.bucket === "fail");
        const id = runIdOf(row?.link);
        if (!labelled || (id && String(await seam.failedLog(id)).includes(oc.marker))) gated.push(name);
      }
      if (gated.length) {
        if (rec.requested && seam.now() < deadline) { await seam.sleep(CI_GREEN_POLL_MS); continue; } // the requested run is not registered yet
        return { notRequested: gated, head, requested: !!rec.requested };
      }
    }
    const fresh = st.failing.filter((n) => !rec.reran.includes(n));
    if (!fresh.length) return { red: true, head, failing: st.failing };
    // First failure of these checks: one rerun of each failed run, never past the attempt cap. A status context has no run: it stays red.
    const ids = new Map();
    for (const name of fresh) {
      rec.reran.push(name);
      const row = checks.find((k) => k.name === name && (k.bucket === "fail" || k.bucket === "cancel"));
      const id = runIdOf(row?.link);
      if (!id) continue;
      if (row.bucket === "fail" && !checks.some((k) => k.bucket === "cancel" && runIdOf(k.link) === id)) { // #6993: a gate job that is red because its run was cancelled is not a flaky test
        const log = await seam.failedLog(id);
        rec.firstFail[name] = { test: flakyTestName(log), signature: classifyFailure(log).signature ?? null, tail: log.slice(-1200) };
      }
      ids.set(id, name);
    }
    ctx.save?.();
    let reran = 0;
    const before = new Map();
    for (const id of ids.keys()) {
      const attempt = await seam.runAttempt(id);
      if (!attemptGuard({ attempt }).allow) continue;
      await seam.rerunFailed(id);
      before.set(id, attempt);
      reran++;
    }
    if (!reran) return { red: true, head, failing: st.failing };
    ctx.io.print?.(`release: ci-green: rerunning ${[...ids.values()].join(", ")} once`);
    // The old failure stays visible until GitHub registers the new attempt: wait for the attempt number to advance (bounded), not a fixed sleep.
    for (let n = 0; n < RERUN_SETTLE_POLLS; n++) {
      await seam.sleep(CI_GREEN_POLL_MS);
      if (seam.now() >= deadline) break;
      let settled = true;
      for (const [id, was] of before) { const now = await seam.runAttempt(id); if (was == null || now == null || now <= was) settled = false; }
      if (settled) break;
    }
  }
}

/**
 * Wait for CI green on `pr`; on a real red run the fix path once (unless `noFix`) and wait again. Time spent is added to `ci_green_min`.
 * @returns `{ok, head}` | `{red, failing}` (only with `noFix` or after the fix round) | `{blocked, reason}`
 */
export async function ciGreenWait(ctx, pr, { noFix = false } = {}) {
  const seam = ciSeamOf(ctx);
  const t0 = Date.now();
  try {
    if (await seam.isDraft?.(pr)) return { ok: true, skipped: "draft" }; // host preflight mode: no Actions CI until mark-ready
    for (;;) {
      const w = await waitGreen(ctx, pr, seam);
      if (w.notRequested) { // #6519: request it per trigger once, else stop; never a rerun or a fix round
        const why = `required checks of #${pr} were not requested (${w.notRequested.join(", ")})`;
        if (w.requested) return { blocked: true, reason: `${why}; still not requested after the request label and ${ctx.config.onRequest.resignal}` };
        if (ctx.config.onRequest.trigger === "manual") return { blocked: true, awaiting: true, reason: `${why}; run \`forgedock release --request-ci ${ctx.state.id}\`` };
        await requestCi(ctx, pr);
        continue;
      }
      if (!w.red || noFix) return w;
      if (releaseFixBranch(ctx)) { // `release.fix_branch: release`: fix lanes on release/<id> until CI is green; stop only when a round made no progress
        const stop = releaseRoundStop(ctx, w);
        if (stop) return { blocked: true, reason: `required checks of #${pr} are red after ${stop}` };
      } else if (Object.values(ctx.state.fixloop?.heads ?? {}).some((h) => !h.second)) return { blocked: true, reason: `required checks of #${pr} are red again after the fix round (${w.failing.join(", ")}); the one fix round is spent` };
      const { fixRound, seamOf } = await import("./release-review.mjs");
      const f = await fixRound(ctx, seamOf(ctx), { pr, head: w.head, blocking: [], items: [], guards: [], ciFailing: w.failing.length });
      if (f.blocked) return f;
    }
  } finally { addTiming(ctx, "ci_green_min", Date.now() - t0); }
}

/** Fix rounds allowed with `release.fix_branch: release` when `ci.fix.max_rounds` is not set: a fuse, not a budget (a no-progress round stops first). */
export const RELEASE_FIX_ROUNDS_FUSE = 5;
function releaseFixBranch(ctx) { return ctx.config?.mode === "snapshot" && ctx.config?.fixBranch === "release" && !!ctx.state?.release; }

/**
 * `release.fix_branch: release`: whether another fix round may start on red head `w.head`. Stops when this head was already produced by a fix
 * round and fails exactly the checks it failed before (no progress), or at the fuse. @returns the stop reason, or null to run the round.
 */
export function releaseRoundStop(ctx, w) {
  const heads = ctx.state.fixloop?.heads ?? {};
  const rounds = Object.values(heads).filter((h) => !h.second).length;
  const max = Number(ctx.config?.policy?.ci?.fix?.max_rounds ?? ctx.config?.fix?.max_rounds) || RELEASE_FIX_ROUNDS_FUSE; // only an explicit setting: the parsed config.fix defaults to 1
  const at = heads[w.head];
  const same = (a = [], b = []) => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);
  if (at && same(at.failedBefore, w.failing)) return `fix round ${rounds} with no progress (${w.failing.join(", ")} still red)`;
  if (rounds >= max) return `${rounds} fix round(s) on the release branch (${w.failing.join(", ")}); set ci.fix.max_rounds to allow more`;
  return null;
}

/** The `ci-green` release step. A draft release PR (host preflight mode) has no Actions CI yet, so it is recorded as skipped there. */
export async function ciGreenStep(ctx) {
  const pr = ctx.state?.steps?.["release-pr"]?.result?.pr;
  if (!pr) return { blocked: true, reason: "no release PR recorded by the release-pr step" };
  const seam = ciSeamOf(ctx);
  const gate = await seam.openGate?.(pr); // 1. the open-finding gate: an open review-finding issue blocks the release before CI or any reviewer
  if (gate) return { blocked: true, reason: `open-finding gate: ${gate}; merge or close the open review-finding issues, then re-run the release` };
  if (await seam.isDraft?.(pr)) return { green: false, skipped: "draft PR: CI starts at mark-ready, host preflight runs first" };
  const w = await ciGreenWait(ctx, pr);
  if (w.blocked) return w.awaiting ? { awaiting: w.reason } : w;
  if (w.red) return { blocked: true, reason: `required checks of #${pr} are red: ${w.failing.join(", ")}` };
  return { green: true, head: w.head, flakes: w.flakes, minutes: ctx.state.timing?.ci_green_min ?? 0 };
}
