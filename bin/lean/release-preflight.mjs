// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Host preflight of `forgedock release` (#5277): forge.yaml `release.preflight_command` runs the repo's own suites on the host
 * (not as Actions minutes) before the release PR is opened, again after each fix round, and once more on the final head before
 * the draft PR is marked ready. A failing blocking preflight files one `release-blocker` issue per head and stops the job; `--resume`
 * retries. With no command set every function here is a no-op. No model call. Effects go through `ctx.io`.
 */
import { fileBlocker, tail } from "./release-rehearsal.mjs";
import { classifyFailure } from "./release-flakes.mjs";
import { fenced } from "./release-fence.mjs";
import { headRec, requestCi } from "./release-cigreen.mjs";

export const PREFLIGHT_TIMEOUT_MS = 20 * 60_000;
const json = (s) => JSON.parse(String(s || "null"));
const off = (v) => ["false", "off", "no", "0"].includes(String(v ?? "").trim().toLowerCase());

/** `release.preflight_command` / `_timeout` (seconds) / `_blocking` -> `{command, timeoutMs, blocking}`, or null when no command is set. */
export function parsePreflightConfig(r) {
  const command = typeof r?.preflight_command === "string" ? r.preflight_command.trim() : "";
  if (!command) return null;
  const secs = Number(r.preflight_timeout);
  return { command, timeoutMs: Number.isFinite(secs) && secs > 0 ? secs * 1000 : PREFLIGHT_TIMEOUT_MS, blocking: !off(r.preflight_blocking) };
}

/**
 * Run the preflight at `head`; on failure file/comment the release-blocker issue.
 * @returns {{ok, head, command, blocking, code, timedOut, issue?}}
 */
export async function runHostPreflight(ctx, { head, pr }) {
  const { io, repo, config } = ctx;
  const cfg = config.preflight;
  const run = await io.rehearse(cfg.command, { timeout: cfg.timeoutMs });
  const res = { ok: !!run.ok, head, command: cfg.command, blocking: cfg.blocking, code: run.code ?? null, timedOut: !!run.timedOut, output: run.ok ? "" : tail(run.output) };
  if (!res.ok) res.issue = await fileBlocker({ io, repo, pr, kind: "preflight" }, res);
  const { output, ...kept } = res;
  return kept;
}

const shq = (f) => `'${String(f).replace(/'/g, `'\\''`)}'`;

/**
 * Targeted preflight (#5566): runs `preflight.command` with `{files}` replaced by the quoted target set. A command without `{files}`
 * is not targeted, so it covers nothing: the caller counts that as unvalidated. Files no blocker issue (the caller decides).
 * @returns {Promise<{ok, head, command, covered: string[], code}>}
 */
export async function runTargetedPreflight(ctx, { head, target }) {
  const cfg = ctx.config?.preflight;
  if (!cfg) return { ok: false, head, covered: [], why: "no release.preflight_command configured" };
  const targeted = cfg.command.includes("{files}");
  const command = cfg.command.split("{files}").join(target.map(shq).join(" "));
  const run = await ctx.io.rehearse(command, { timeout: cfg.timeoutMs });
  return { ok: !!run.ok, head, command, covered: run.ok && targeted ? [...target] : [], code: run.code ?? null };
}

const stopOf = (r) => ({ stopped: true, why: `release preflight failed at ${r.head} (release-blocker #${r.issue}); fix it, then resume`, ...r });

/** Step before `release-pr`: preflight on the staging head, so no release PR is opened on a failing head. */
export async function hostPreflightStep(ctx) {
  const cfg = ctx.config.preflight;
  if (!cfg) return { skipped: true };
  const head = String(await ctx.io.gh(["api", `repos/${ctx.repo}/commits/${ctx.staging}`, "--jq", ".sha"])).trim();
  const r = await runHostPreflight(ctx, { head });
  return !r.ok && r.blocking ? stopOf(r) : r;
}

const BAD = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure"]);

/**
 * Staging-health gate (#6013): before a snapshot is cut, every check-run of the staging head must be finished and green. Names ALL
 * failed checks of the run (class: regression|runner via classifyFailure; a flake is a failure a rerun cleared, recorded by the
 * round ledger) and pending ones (staging is behind). `config.allowRedStaging` proceeds with a recorded warning. No model call.
 * Failed checks that the staging branch protection does not require are reported as `parityGap` (lane-check parity).
 * @returns {{ok: true, head, warning?: string, failed?: object[]}|{refused: string, head, failed: object[], pending: string[]}}
 */
/** #6284: numeric semver `a < b` (never a string compare: 1.10.0 > 1.9.0). */
const versionLt = (a, b) => { const x = String(a).split(/[.-]/).map(Number), y = String(b).split(/[.-]/).map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0); return false; };

/** #6284: a release must not be cut while staging lags the published default-branch version (the next release PR would fail the version-regression check). Unreadable versions never refuse. */
async function stagingVersionBehind({ io, repo, staging, def }, at) {
  if (!def) return null;
  const read = async (ref) => { try { const v = JSON.parse(Buffer.from(String(await io.gh(["api", `repos/${repo}/contents/package.json?ref=${ref}`, "--jq", ".content"])), "base64").toString()).version; return typeof v === "string" ? v : null; } catch { return null; } };
  const [published, cur] = [await read(def), await read(at ?? staging)];
  return published && cur && versionLt(cur, published) ? { published, staging: cur } : null;
}

// io.gh is synchronous in the real CLI (ghRunner returns a string or throws) and async in tests; normalise
// to a Promise so .then(ok, fail) handlers see both a value and a thrown error.
const ghAsync = (io, args) => Promise.resolve().then(() => io.gh(args));

/** Check-runs of commit `sha`: `{runs, failed, pending}` (failed names carry their cause, #6482; every list sorted by name). */
async function checkRunsOf(io, repo, sha) {
  const runs = await ghAsync(io, ["api", `repos/${repo}/commits/${sha}/check-runs?per_page=100`, "--jq", "[.check_runs[]|{id,name,status,conclusion,text:((.output.title//\"\")+\" \"+(.output.summary//\"\"))}]"]).then((t) => { try { const v = json(t); return Array.isArray(v) ? v.filter((c) => c && typeof c.status === "string") : []; } catch { return []; } }, () => []);
  // #6482: a cancelled job never ran; its annotation says why (e.g. a retired runner image), so it is read and shown, never an unexplained "regression".
  const annotate = async (c) => {
    if (c.conclusion !== "cancelled" || c.id == null) return "";
    return ghAsync(io, ["api", `repos/${repo}/check-runs/${c.id}/annotations`, "--jq", "[.[]|((.title//\"\")+\" \"+(.message//\"\"))|gsub(\"^ +| +$\";\"\")]|join(\"; \")"]).then((t) => String(t ?? "").trim().slice(0, 300), () => "");
  };
  const failed = (await Promise.all((runs ?? []).filter((c) => c.status === "completed" && BAD.has(c.conclusion))
    .map(async (c) => { const annotation = await annotate(c); return { name: c.name, conclusion: c.conclusion, cause: classifyFailure(`${c.text} ${annotation}`).class === "infra" || /not supported|retired|deprecated|no runner/i.test(annotation) ? "runner" : "regression", ...(annotation ? { annotation } : {}) }; })))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const pending = (runs ?? []).filter((c) => c.status !== "completed").map((c) => c.name).sort();
  return { runs: runs ?? [], failed, pending };
}

/** The required status contexts of `staging` (branch protection), or null when unreadable. */
const requiredChecks = (io, repo, staging) => ghAsync(io, ["api", `repos/${repo}/branches/${staging}/protection/required_status_checks`, "--jq", "[.contexts[]?, .checks[]?.context]"]).then((t) => { try { const v = json(t); return Array.isArray(v) ? v : null; } catch { return null; } }, () => null);

/**
 * Staging commits not yet on the default branch, newest first (the "since the last release" window), FIRST-PARENT chain only (release review of #6842, BUG-2):
 * staging uses merge commits, and commits reachable only through a merge's second parent are PR-branch commits (on their old base) that staging never had as a tree.
 * Cutting a release there would pin a tree that was never CI'd as an integrated staging state. Falls back to the branch history when the compare is unavailable.
 */
async function commitsSinceRelease({ io, repo, staging, def }) {
  const rows = (t) => String(t ?? "").split("\n").map((l) => l.trim().split(/\s+/)).filter((r) => /^[0-9a-f]{40}$/.test(r[0]));
  const JQ = ".[] | .sha + \" \" + (.parents[0].sha // \"\")";
  // `tip` is the newest row; follow parents[0] from it. Stops at the first parent outside the window (the default branch side).
  const chain = (r, tip) => {
    const parent = new Map(r.map(([sha, p]) => [sha, p]));
    const out = [];
    for (let sha = tip; sha && parent.has(sha) && !out.includes(sha); sha = parent.get(sha)) out.push(sha);
    return out;
  };
  if (def) {
    const r = rows(await ghAsync(io, ["api", "--paginate", `repos/${repo}/compare/${def}...${staging}?per_page=100`, "--jq", ".commits[] | .sha + \" \" + (.parents[0].sha // \"\")"]).catch(() => ""));
    if (r.length) return chain(r, r[r.length - 1][0]); // compare lists oldest first; the last row is the staging tip
  }
  const r = rows(await ghAsync(io, ["api", `repos/${repo}/commits?sha=${staging}&per_page=100`, "--jq", JQ]).catch(() => ""));
  return r.length ? chain(r, r[0][0]) : [];
}

/**
 * #6829: the commit a snapshot release is cut at when staging HEAD is not green: the newest staging commit since the last release whose
 * REQUIRED checks are all finished and green (all checks when the protection list is unreadable) and that contains the previous release's
 * version sync. Walks newest to oldest and stops at the first commit that lacks the version sync (older ones lack it too).
 * @returns {{sha, behind: number}|{none: true, checked: number, versionBehind?: object}}
 */
export async function findGreenCut(ctx, head) {
  const { io, repo, staging } = ctx;
  const required = (await requiredChecks(io, repo, staging))?.filter((c) => typeof c === "string");
  const req = required?.length ? required : null; // no required contexts (or unreadable): every check counts
  const list = await commitsSinceRelease(ctx);
  const at = list.indexOf(head);
  const cands = at >= 0 ? list.slice(at) : [head, ...list.filter((x) => x !== head)];
  let checked = 0;
  for (const [i, sha] of cands.entries()) {
    checked++;
    const { runs, failed, pending } = await checkRunsOf(io, repo, sha);
    const scoped = (n) => (req ? req.includes(n) : true);
    if (!runs.length || failed.some((f) => scoped(f.name)) || pending.some(scoped)) continue;
    // every required check must have reported and finished: one that has not started (or never ran) is not green
    if (req && !req.every((n) => runs.some((c) => c.name === n && c.status === "completed"))) continue;
    const behind = await stagingVersionBehind(ctx, sha);
    if (behind) return { none: true, checked, versionBehind: behind };
    return { sha, behind: i };
  }
  return { none: true, checked };
}

/** `{ok: true, head}` (no warning) means every check at the staging tip `head` is green: preflightStep records it as `state.stagingGreen` (#6603). */
export async function stagingHealthStep(ctx) {
  const { io, repo, staging, config } = ctx;
  const behind = await stagingVersionBehind(ctx);
  if (behind) return { refused: `staging ${staging} is at ${behind.staging} but ${ctx.def} published ${behind.published}: merge the version-sync PR (chore/sync-version-${behind.published} into ${staging}) or open it with gh pr create --base ${staging} --head chore/sync-version-${behind.published}, then resume.`, head: null, failed: [], pending: [], versionBehind: behind };
  const head = String(await io.gh(["api", `repos/${repo}/commits/${staging}`, "--jq", ".sha"])).trim();
  const { failed, pending } = await checkRunsOf(io, repo, head);
  if (!failed.length && !pending.length) return { ok: true, head };
  // Lane-check parity (R3): a check red on staging that lane merges do not require is a gap the lane gate let through.
  const req = await requiredChecks(io, repo, staging);
  const parityGap = req ? failed.map((f) => f.name).filter((n) => !req.includes(n)) : [];
  const what = [failed.length ? `failed: ${failed.map((f) => `${f.name} (${f.cause}${f.annotation ? `: ${f.annotation}` : ""})`).join(", ")}` : "", pending.length ? `pending: ${pending.join(", ")}` : ""].filter(Boolean).join("; ");
  const gap = parityGap.length ? ` lane-check parity gap (not required for lane merges): ${parityGap.join(", ")}` : "";
  // #6829: a snapshot release is cut at the newest green commit, so a red or moving staging HEAD never blocks it.
  let none = "";
  if (config?.mode === "snapshot") {
    const cut = await findGreenCut(ctx, head);
    if (cut.sha) return { ok: true, head: cut.sha, stagingHead: head, cutBehind: cut.behind, ...(cut.behind ? { failed, parityGap } : {}) };
    none = cut.versionBehind ? ` no green commit contains the version sync of ${cut.versionBehind.published} (checked ${cut.checked}).` : ` no commit since the last release has all required checks green (checked ${cut.checked}).`;
  }
  if (config?.allowRedStaging) return { ok: true, head, failed, parityGap, warning: `staging ${staging}@${head} is not green (${what}); release.allow_red_staging is set` };
  return { refused: `staging ${staging}@${head} is not green (${what}); fix every failure against ${staging} in one batch, then resume.${gap}${none}`, head, failed, pending, parityGap };
}

/** Step after `fixes`: preflight on the final head, then mark the draft release PR ready so Actions CI runs once on it. */
export async function markReadyStep(ctx) {
  if (!ctx.config.preflight) return { skipped: true };
  const { io, repo } = ctx;
  const { pr } = ctx.state.steps["release-pr"].result;
  const view = json(await io.gh(["pr", "view", String(pr), "--repo", repo, "--json", "headRefOid,isDraft"]));
  const r = await runHostPreflight(ctx, { head: view?.headRefOid, pr });
  if (!r.ok && r.blocking) return stopOf(r);
  const oc = ctx.config.onRequest; // #6519: request-gated CI: the label goes on before the ready event
  if (oc) {
    if (oc.trigger === "manual" && !ctx.state.ciRequested) return { awaiting: `CI of #${pr} is request-gated (ci.on_request.trigger: manual); run \`forgedock release --request-ci ${ctx.state.id}\``, ...r };
    if (!headRec(ctx.state, view?.headRefOid).requested) { await requestCi(ctx, pr); return { ...r, ready: true, wasDraft: !!view?.isDraft, requested: true }; }
  }
  if (view?.isDraft) await io.gh(["pr", "ready", String(pr), "--repo", repo]);
  return { ...r, ready: true, wasDraft: !!view?.isDraft };
}

/**
 * #5567: CI and the review panel start together on the same head. When `ci.fix` is configured (`co_start` or `full_run_workflow`),
 * the draft release PR is marked ready before the review (the host preflight already passed on this head), and the repo's uncached
 * full run is requested in that same pass through the configured workflow, fenced like any dispatch. Unconfigured: nothing happens.
 * @returns {{skipped: true}|{ready: boolean, fullRun: boolean}|{refused: string}}
 */
export async function coStartCi(ctx, { pr }) {
  const fix = ctx.config?.fix;
  if (!fix?.coStart) return { skipped: true };
  const { io, repo } = ctx;
  const view = json(await io.gh(["pr", "view", String(pr), "--repo", repo, "--json", "headRefOid,headRefName,isDraft"]));
  const oc = ctx.config?.onRequest;
  if (oc?.trigger === "at_mark_ready" || (oc && ctx.state?.ciRequested)) { if (!headRec(ctx.state, view?.headRefOid).requested) await requestCi(ctx, pr); } // #6519: label before ready
  else if (oc && view?.isDraft) return { awaiting: `CI of #${pr} is request-gated (ci.on_request.trigger: manual); run \`forgedock release --request-ci ${ctx.state.id}\`` };
  else if (view?.isDraft) await io.gh(["pr", "ready", String(pr), "--repo", repo]);
  let fullRun = false;
  if (fix.fullRunWorkflow) {
    const f = await fenced(ctx.fence, { action: "dispatch", key: `fullrun:${pr}:${view?.headRefOid}` }, (epoch) => io.gh(["workflow", "run", fix.fullRunWorkflow, "--repo", repo, "--ref", view?.headRefName, ...(epoch != null ? ["-f", `forge_epoch=${epoch}`] : [])]));
    if (f.refused) return { refused: f.refused };
    fullRun = true;
  }
  return { ready: true, wasDraft: !!view?.isDraft, fullRun };
}
