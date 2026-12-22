// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #7029: the last read before `gh pr merge`, shared by the lane (lean.mjs) and the merge train (mergetrain.mjs), and the
// issue-or-PR probe the batch runner uses. GitHub numbers issues and PRs in one series and `gh issue view N` answers for both.

import { isHeld, HOLD_LABEL } from "./hold.mjs";
import { parentOf } from "./context.mjs";
import { parseOrigin } from "./origin-stamp.mjs";

const isPullUrl = (url) => /\/pull\/\d+/.test(String(url ?? ""));

/** Null when `n` is an issue, else the pull request's state: OPEN | MERGED | CLOSED. Throws when the number cannot be read. */
export async function pullStateOf({ gh, repo, n }) {
  const v = JSON.parse(String(await gh(["issue", "view", String(n), "-R", repo, "--json", "url,state"])));
  if (!v?.url) throw new Error(`#${n}: GitHub returned no url`);
  return isPullUrl(v.url) ? String(v.state ?? "").toUpperCase() : null;
}

/**
 * Why PR `pr` of `issue` must not be merged now, or null.
 * `derived`: the issue, or an issue it was split from (`**Parent**: #N`, else the FORGE:ORIGIN parent), is itself a pull request. Permanent.
 * `held`: `forge:hold` is on the PR or on the issue. Lifted by removing the label.
 * Throws when a label or an ancestor cannot be read: a merge cannot be undone, so the caller waits instead of merging.
 * @returns {Promise<{kind:"derived"|"held", reason:string}|null>}
 */
export async function mergeRefusal({ gh, repo, issue, pr }) {
  const view = async (kind, n, fields) => JSON.parse(String(await gh([kind, "view", String(n), "-R", repo, "--json", fields])));
  const own = await view("issue", issue, "url,labels,body");
  const seen = new Set();
  for (let n = Number(issue), v = own; ;) {
    if (isPullUrl(v.url)) return { kind: "derived", reason: n === Number(issue) ? `#${n} is a pull request, not an issue` : `#${issue} was split from pull request #${n}` };
    seen.add(n);
    const up = parentOf(v.body ?? "") ?? parseOrigin(v.body)?.parent ?? null;
    if (up === null || seen.has(up)) break;
    n = up; v = await view("issue", n, "url,body");
  }
  const on = [...(isHeld(await view("pr", pr, "labels")) ? [`PR #${pr}`] : []), ...(isHeld(own) ? [`issue #${issue}`] : [])];
  return on.length ? { kind: "held", reason: `${HOLD_LABEL} is on ${on.join(" and ")}` } : null;
}
