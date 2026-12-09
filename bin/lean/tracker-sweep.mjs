// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6686: per-batch aggregate trackers (FORGE:EXTERNAL_BATCH / FORGE:HOST_BATCH) are closed as completed once every item they list is
// ticked or already carried by the consolidated owner tracker (forge.yaml orchestrate.owner_tracker). Idempotent: a closed tracker is not listed again.

const BATCH_MARKER = /<!--\s*FORGE:(?:EXTERNAL|HOST)_BATCH:/;
const ITEM = /^\s*- \[([ xX])\]\s*`([^`]+)`/;
const norm = (s) => String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim();

/** Checklist items of a tracker body: [{identity, done}]. */
export function trackerItems(body) {
  const out = [];
  for (const line of String(body ?? "").split(/\r?\n/)) {
    const m = ITEM.exec(line);
    if (m) out.push({ identity: m[2], done: m[1] !== " " });
  }
  return out;
}

/** Pure: whether a per-batch tracker is rolled up. Needs at least one item; each is ticked or listed (by identity) in the owner body. */
export function rolledUp(body, ownerBody = "") {
  const items = trackerItems(body);
  if (!items.length) return false;
  const owner = norm(ownerBody);
  return items.every((i) => i.done || (owner && owner.includes(norm(i.identity))));
}

/**
 * Close every stale per-batch tracker. gh: (args) => stdout. Returns [{issue, closed, error?}].
 * Only open issues carrying a batch marker, other than the owner tracker itself, are considered.
 */
export async function sweepBatchTrackers({ repo, gh, ownerTracker = null }) {
  const owner = Number(ownerTracker) || null;
  let ownerBody = "";
  if (owner) {
    try { ownerBody = String(JSON.parse(await gh(["issue", "view", String(owner), "-R", repo, "--json", "body"])).body ?? ""); } catch { return []; }
  }
  const results = [];
  for (const label of ["external-prerequisite", "host-task"]) {
    let list = [];
    try { list = JSON.parse(await gh(["issue", "list", "-R", repo, "--state", "open", "--label", label, "--limit", "100", "--json", "number,body"])); } catch { continue; }
    for (const t of list) {
      if (t.number === owner || !BATCH_MARKER.test(String(t.body ?? "")) || results.some((r) => r.issue === t.number)) continue;
      if (!rolledUp(t.body, ownerBody)) continue;
      try {
        if (owner) await gh(["issue", "comment", String(t.number), "-R", repo, "--body", `Rolled into #${owner}: every item here is ticked or carried by the consolidated tracker.`]);
        else await gh(["issue", "comment", String(t.number), "-R", repo, "--body", "Every item here is ticked; closing as completed."]);
        await gh(["issue", "close", String(t.number), "-R", repo, "--reason", "completed"]);
        results.push({ issue: t.number, closed: true });
      } catch (e) { results.push({ issue: t.number, closed: false, error: String(e?.message ?? e).slice(0, 200) }); }
    }
  }
  return results;
}
