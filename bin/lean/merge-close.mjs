// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6973: "merged" is not "live". A merge closes its issue only when it lands on a default (production) branch; a merge into
 * any other branch (staging, develop, milestone/*, release/*, lane/*) leaves the issue open with `workflow:merged` and one
 * FORGE:AWAITING_RELEASE note. The live reconcile (live-reconcile.mjs, `forgedock close reconcile`, schedd's due timer) closes
 * it once the fix is an ancestor of the live SHA and its post-deploy checks pass. Lanes never merge into a default branch
 * (lean.mjs refuses it), so in practice no lane merge closes its issue. Pure helpers, no I/O.
 */

export const AWAITING_RELEASE_MARKER = "FORGE:AWAITING_RELEASE";

/** True only when `target` (the branch the PR merged into) is one of the repo's default branches. Unknown target or defaults: false (fail closed: the issue stays open). */
export function mergeCloses(target, defaults) {
  const t = String(target ?? "").trim();
  return Boolean(t) && (defaults ?? []).some((d) => typeof d === "string" && d.trim() === t);
}

/**
 * The FORGE:AWAITING_RELEASE body: where the change merged, the head it merged at (`merged at <sha>`, read by probe.mjs fixSha so the
 * live reconcile can place the fix), and the tracked remainder. Never says "closed".
 */
export function awaitingReleaseNote({ pr, target, head = null, tracked = [], partial = false }) {
  const at = head ? ` (merged at ${String(head).slice(0, 40)})` : "";
  const rest = tracked?.length ? `\n\n${partial ? "The investigation's stated question is not answered in this change; it is" : "The contracted deferred and post-deploy requirements are"} tracked in ${tracked.join(", ")}.` : "";
  return `## Merged, awaiting release\nMerged into \`${target}\` by PR #${pr}${at}. Not closed: \`${target}\` is not the default branch. The issue keeps \`workflow:merged\` and closes once the fix is in the live release and verified (\`forgedock close reconcile\`, also run by the schedd due timer).${rest}`;
}
