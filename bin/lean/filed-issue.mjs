// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6238: one shared dedupe primitive for engine-filed issues. GitHub's text search does not reliably match hidden HTML-comment
// markers, so the lookup lists issues (state all) and filters bodies locally with `includes`; the search is only a hint.

import { issueAssociation } from "./gh-assoc.mjs";
import { isTrustedActor } from "../engine/phases.mjs";

import { stampBody } from "./origin-stamp.mjs";
const DAY_MS = 86_400_000;
export const REOPEN_WITHIN_MS = 30 * DAY_MS;
const WAITERS_RE = /<!-- FORGE:WAITERS ([\d,]*) -->/;

const parse = (raw) => { try { const r = JSON.parse(String(raw || "[]")); return Array.isArray(r) ? r : []; } catch { return []; } };
const isOpen = (r) => String(r?.state ?? "").toUpperCase() === "OPEN";
const numberOf = (out) => Number(/\/issues\/(\d+)/.exec(String(out))?.[1]) || null;

/** The plain alphanumeric token of a marker (`<!-- FORGE:X a.b -->` -> `FORGEXab`): safe as a search query, never a qualifier. */
export function plainToken(key) { return String(key).replace(/[^A-Za-z0-9]/g, ""); }

// #6483: the engine files as a machine user (association CONTRIBUTOR, not a bot); its own issues are dedupe targets. Read once per process; unreadable = no login.
let selfLogin = null;
async function engineLogin(ghc) {
  if (selfLogin === null) { try { selfLogin = String(await ghc(["api", "user", "--jq", ".login"])).trim(); } catch { return ""; } }
  return selfLogin;
}
export const resetEngineLogin = () => { selfLogin = null; };

// #6262: anyone can paste a hidden marker into an issue; only issues by a bot, a trusted login or a trusted association are dedupe targets.
async function trustedRows({ ghc, repo, rows }) {
  const out = [];
  for (const r of rows) {
    const a = r?.author;
    let ok = isTrustedActor({ type: a?.is_bot ? "Bot" : "User", login: a?.login });
    if (!ok) { const me = await engineLogin(ghc); ok = Boolean(me) && a?.login === me; }
    if (!ok) ok = isTrustedActor({ association: await issueAssociation(ghc, repo, r.number), type: "User", login: a?.login }); // list json has no association (#4859); unreadable = untrusted
    if (ok) out.push(r);
  }
  return out;
}

/** Issues whose body carries `key` and whose author is trusted, newest first. Tries a plain-token search, then the unfiltered list. Throws when gh fails (#6569: unverifiable is not "none"). */
export async function findFiledIssuesStrict({ ghc, repo, key }) {
  const cols = ["--state", "all", "--json", "number,state,stateReason,closedAt,createdAt,body,author", "--limit", "100"];
  const local = (rows) => rows.filter((r) => String(r?.body ?? "").includes(key)).sort((x, y) => Number(y.number) - Number(x.number));
  const tok = plainToken(key);
  const hits = tok ? await trustedRows({ ghc, repo, rows: local(parseStrict(await ghc(["issue", "list", "-R", repo, "--search", tok, ...cols]))) }) : [];
  if (hits.length) return hits;
  return trustedRows({ ghc, repo, rows: local(parseStrict(await ghc(["issue", "list", "-R", repo, ...cols]))) });
}
const parseStrict = (raw) => { const r = JSON.parse(String(raw)); if (!Array.isArray(r)) throw new Error("issue list is not an array"); return r; };

/** Same lookup, empty on failure. */
export async function findFiledIssues(args) {
  try { return await findFiledIssuesStrict(args); } catch { return []; }
}

/** The waiter numbers in a body's FORGE:WAITERS block, or null when it has none. */
export function parseWaiters(body) {
  const m = WAITERS_RE.exec(String(body ?? ""));
  return m ? m[1].split(",").filter(Boolean).map(Number) : null;
}

/** `body` with its waiter block (visible line plus marker) replaced or appended. */
export function withWaiters(body, waiters) {
  const nums = [...new Set(waiters)].sort((a, b) => a - b);
  const block = `Waiting issues: ${nums.length ? nums.map((n) => `#${n}`).join(", ") : "none"}\n<!-- FORGE:WAITERS ${nums.join(",")} -->`;
  const text = String(body ?? "");
  const old = /(?:Waiting issues: [^\n]*\n)?<!-- FORGE:WAITERS [\d,]* -->/;
  return old.test(text) ? text.replace(old, block) : `${text}\n\n${block}`;
}

// #6261: one in-process promise chain per key; every release/ensure caller shares the engine process, so a read-modify-write on a
// shared issue body runs one at a time. A failed step never blocks the next one.
const chains = new Map();
export function withKeyLock(key, fn) {
  const prev = chains.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  chains.set(key, tail);
  tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
  return run;
}
/** Runs `fn` while holding the waiter lock of issue `number` (callers that hold it pass `locked: true` to updateWaiters). */
export const withIssueLock = ({ repo, number }, fn) => withKeyLock(`issue:${repo}#${number}`, fn);

/** Adds/removes waiters in issue `number`'s body; reopens a closed issue when adding. Returns {waiters, hadBlock, state} (waiters null when unreadable). Serialized per issue; `locked` skips the lock for a caller already inside withIssueLock. */
export async function updateWaiters({ ghc, repo, number, add = [], remove = [], locked = false }) {
  if (!locked) return withIssueLock({ repo, number }, () => updateWaiters({ ghc, repo, number, add, remove, locked: true }));
  const view = async () => JSON.parse(String(await ghc(["issue", "view", String(number), "-R", repo, "--json", "state,body"])));
  const v = await view();
  const prior = parseWaiters(v.body);
  const next = [...new Set([...(prior ?? []), ...add])].filter((n) => !remove.includes(n));
  const open = isOpen(v);
  if (add.length && !open) await ghc(["issue", "reopen", String(number), "-R", repo]);
  if (add.length || (prior && next.length !== prior.length)) {
    if (!prior || next.join() !== prior.join() || (add.length && !open)) {
      const edit = () => ghc(["issue", "edit", String(number), "-R", repo, "--body", withWaiters(v.body, next)]);
      await edit();
      // read back: a writer outside this process may have clobbered the edit; re-apply once
      let back = null;
      try { back = parseWaiters((await view()).body); } catch { /* unreadable: keep the edit */ }
      if (back && back.join() !== [...new Set(next)].sort((x, y) => x - y).join()) await edit();
    }
  }
  return { waiters: next, hadBlock: prior !== null, state: add.length ? "OPEN" : String(v.state ?? "").toUpperCase() };
}

/**
 * File or find the one issue carrying `key`: prefers open, else reopens a closed match closed within `reopenWithinMs`, else
 * creates. `occurrence` is appended as a comment only when not already on the issue. Returns {number, created, reopened}; number null on failure to create.
 */
export function ensureFiledIssueDetailed(args) {
  return withKeyLock(`ensure:${args.repo}:${args.key}`, () => ensureUnlocked(args)); // #6261: find-then-create runs one at a time per key
}
async function ensureUnlocked({ ghc, repo, key, title, body, occurrence = "", reopenWithinMs = REOPEN_WITHIN_MS, now = Date.now(), labels = [] }) {
  const hits = await findFiledIssues({ ghc, repo, key });
  const hit = hits.find(isOpen) ?? hits.find((h) => now - Date.parse(h.closedAt) < reopenWithinMs);
  if (!hit) {
    const base = ["issue", "create", "-R", repo, "--title", String(title).slice(0, 120), "--body", stampBody(body, "filed-issue")];
    let out;
    try { out = await ghc(labels.length ? [...base, ...labels.flatMap((l) => ["--label", l])] : base); } catch (e) { if (!labels.length) throw e; out = await ghc(base); } // a missing label never stops the issue
    const mine = numberOf(out);
    // #6483: another process may have filed the same key between our find and create: the lowest open number wins, a later copy is closed.
    try {
      const dup = (await findFiledIssues({ ghc, repo, key })).filter(isOpen).map((h) => Number(h.number)).sort((x, y) => x - y);
      if (mine && dup.length > 1 && dup[0] !== mine && dup.includes(mine)) {
        await ghc(["issue", "close", String(mine), "-R", repo, "--reason", "not planned", "--comment", `Duplicate of #${dup[0]} (same marker); closed by the engine.`]);
        return { number: dup[0], created: false, reopened: false };
      }
    } catch { /* best effort */ }
    return { number: mine, created: true, reopened: false };
  }
  const reopened = !isOpen(hit);
  if (reopened) await ghc(["issue", "reopen", String(hit.number), "-R", repo]);
  if (labels.length) { try { await ghc(["issue", "edit", String(hit.number), "-R", repo, ...labels.flatMap((l) => ["--add-label", l])]); } catch { /* best effort */ } }
  const occ = String(occurrence ?? "").trim();
  if (occ && !String(hit.body ?? "").includes(occ)) {
    let seen = false;
    try { seen = (JSON.parse(String(await ghc(["issue", "view", String(hit.number), "-R", repo, "--json", "comments"])))?.comments ?? []).some((c) => String(c?.body ?? "").includes(occ)); } catch { /* comment anyway */ }
    if (!seen) await ghc(["issue", "comment", String(hit.number), "-R", repo, "--body", occ]);
  }
  return { number: Number(hit.number), created: false, reopened };
}

/** ensureFiledIssueDetailed, returning only the issue number. */
export async function ensureFiledIssue(args) { return (await ensureFiledIssueDetailed(args)).number; }
