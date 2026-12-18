// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Blocker fixes by cherry-pick (#6830, epic #6828 slice 2). In a snapshot release (`release.mode: snapshot`) the release branch is pinned
 * at the cut; a confirmed blocker is fixed by a normal PR into staging, and exactly that fix's commit is picked onto the release branch
 * (`forgedock release fix <id> --pr <N>`, and automatically at the next fixes step when a blocker's fix PR has merged). Only the pick is
 * reviewed (one delta review from the head that was reviewed before the pick), plus required CI on the new head; then the release
 * resumes and merges on GATE_PASS. The rest of staging is never pulled in. A pick that does not apply cleanly stops with that reason
 * (no conflict resolution); the fallback is a fresh cut. Never fixes review findings inside the release PR by hand.
 * Pure state handling plus `pickFixes` (release-snapshot.mjs); the CLI verb returns the argv that resumes the release job.
 */
import { pickFixes, isAncestor } from "./release-snapshot.mjs";

/** The head of the release branch the record describes: the last pick, else the cut. */
export const releaseHead = (rec) => rec.picks.at(-1)?.sha ?? rec.snapshot;
/** `pickFixes` plus the head before and after: `{picked, from, to}` or `{err}`. */
async function pickWithRange(ctx, opts) {
  const from = releaseHead(ctx.state.release);
  const out = await pickFixes(ctx, opts);
  return out.err ? out : { ...out, from, to: releaseHead(ctx.state.release) };
}

/** Steps whose results are void once the head moved: they re-run on the new head (ci-green, ONE delta review, ...). */
const REWIND = ["ci-green", "review", "fixes", "mark-ready", "rehearsal", "promotion"];

/**
 * The head the delta review starts from: the head a completed review actually covered (`steps.review.result.head`, with its marker) when
 * it is an ancestor of the new head, else the base kept from an earlier pick, else null (no usable reviewed head: the review runs in full).
 * Never the head of the branch at pick time: an earlier pick may never have been reviewed.
 */
function deltaBase(ctx, to) {
  const rev = ctx.state.steps?.review?.result;
  const git = ctx.git ?? ctx.io?.git;
  if (rev?.head && rev.marker && git && isAncestor(git, rev.head, to)) return rev.head;
  return ctx.state.pick?.from ?? null;
}

/**
 * Record a pick in the release state and rewind the steps that depend on the head. `state.pick.from` is the head the last review covered
 * (kept across several picks), so the delta review spans exactly the picked commits; null when no review covered an ancestor head.
 */
export function rewindAfterPick(ctx, { to, prs }) {
  const { state } = ctx;
  const prior = state.pick;
  const stopped = state.reviewBlocked;
  // #6877: the delta review covers only the pick: a blocker whose fix is not picked stays tracked, and the verdict step will not pass without it
  const pending = [...new Set([...(state.blockersSeen ?? []), ...(state.reviewBlocked?.blockers ?? [])])];
  const unfixed = ctx.closedIssues ? pending.filter((n) => !ctx.closedIssues.has(n)) : [];
  state.pick = { from: deltaBase(ctx, to), to, prs: [...new Set([...(prior?.prs ?? []), ...prs])] };
  for (const s of REWIND) delete state.steps[s];
  delete state.reviewBlocked;
  delete state.blockersSeen; // the delta review finds its own blockers
  if (unfixed.length) { state.blockersSeen = unfixed; if (stopped) state.reviewBlocked = { ...stopped, blockers: unfixed }; } // #6877: the unfixed blockers stay on record
  ctx.save?.();
  return state.pick;
}

/** #6905: stop tracking blockers `ctx.closedIssues` resolves (fix already on the branch, or issue closed). @returns {boolean} whether any was dropped */
export function pruneResolved(ctx) {
  const seen = ctx.state.blockersSeen;
  if (!ctx.closedIssues || !seen?.length) return false;
  const left = seen.filter((n) => !ctx.closedIssues.has(n));
  if (left.length === seen.length) return false;
  if (left.length) ctx.state.blockersSeen = left; else delete ctx.state.blockersSeen;
  const rb = ctx.state.reviewBlocked;
  if (rb?.blockers) ctx.state.reviewBlocked = { ...rb, blockers: rb.blockers.filter((n) => !ctx.closedIssues.has(n)) };
  ctx.save?.();
  return true;
}

/**
 * At the fixes step of a snapshot release: pick the merged fixes of the review's blockers, if any, and rewind. null: nothing to pick;
 * `{rewound, picked}`: head moved, the job re-runs ci-green and the delta review; `{blocked, reason}`: the pick failed (conflict or refused).
 */
export async function autoPick(ctx, blockers = []) {
  if (!ctx.state?.release || !blockers.length) return null;
  const out = await pickWithRange(ctx, { issues: blockers });
  if (out.err) return { blocked: true, reason: out.err };
  if (!out.picked.length) {
    pruneResolved(ctx); // #6905: nothing new to pick, but a blocker whose fix is already on the branch (or that is closed) is resolved
    return null;
  }
  const pick = rewindAfterPick(ctx, { to: out.to, prs: out.picked });
  return { rewound: true, picked: out.picked, pick };
}

/**
 * `forgedock release fix <release id> --pr <N> [--merge]`: pick the merged staging PR `N` onto the pinned release branch, rewind, and hand
 * back the argv that resumes the job (delta review of the pick only, CI, gate, merge on GATE_PASS).
 * @returns {{exit: number}|{resume: string[]}}
 */
export async function releaseFix({ id, pr, state, save, io, repo, staging, def }) {
  const say = (m) => io.print?.(m);
  if (!state) { say(`release fix: no release ${id}`); return { exit: 1 }; }
  if (!state.release) { say(`release fix: release ${id} is not a snapshot release (release.mode: snapshot); blocker fixes are picked only onto a pinned release branch`); return { exit: 1 }; }
  if (state.steps?.["post-merge"]?.done || state.steps?.promotion?.result?.merged) { say(`release fix: release ${id} is already merged`); return { exit: 1 }; }
  const relPr = state.steps?.["release-pr"]?.result?.pr;
  if (relPr) {
    const v = JSON.parse(String(await io.gh(["pr", "view", String(relPr), "--repo", repo, "--json", "state"])) || "null");
    if (v?.state && v.state !== "OPEN") { say(`release fix: release PR #${relPr} is ${v.state.toLowerCase()}; cut a fresh release`); return { exit: 1 }; }
  }
  const ctx = { io, git: io.git, repo, staging, def, state, save };
  const out = await pickWithRange(ctx, { prs: [pr] });
  if (out.err) { say(`release fix: ${out.err}`); return { exit: 1 }; }
  if (!out.picked.length) {
    if (pruneResolved(ctx)) { say(`release fix: #${pr} is already on ${state.release.branch}; the blockers it resolves are no longer tracked; resuming`); return { resume: ["--resume", id, "--repo", repo] }; } // #6905
    say(`release fix: #${pr} is already on ${state.release.branch}; nothing to pick`); return { exit: 0 };
  }
  const p = rewindAfterPick(ctx, { to: out.to, prs: out.picked });
  say(`release fix: picked #${out.picked.join(", #")} onto ${state.release.branch} (${out.from ? String(out.from).slice(0, 8) : "?"}..${String(p.to).slice(0, 8)}); resuming: ${p.from ? "delta review of the pick only" : "full review (no reviewed head to delta from)"}, CI on the new head, gate`);
  return { resume: ["--resume", id, "--repo", repo] };
}
