// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6649 (#6159 G5): the daily outcome-loop digest. One deterministic report per repo per UTC day, written in place to ONE owner
 * digest issue (found by its marker, created once): flags below target exposure with age (G2), outcome-missed counts (G3), open
 * repeat-class issues (G4) and the owner-ask backlog with age (G6). Each section reads through a read-only adapter (the declared
 * flag-state command, gh) and degrades to "unavailable" alone when it fails. When a count reaches a threshold declared in forge.yaml
 * `owner_digest` (thresholds default to off), exactly one policy-level issue is filed per crossing and linked to the digest; the
 * crossing is remembered in the digest body, so a rerun does not refile and a count that falls back below the threshold re-arms it.
 * No model call, no lane. The section's presence in forge.yaml opts a repo in.
 */
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { parseForgeYaml } from "../forge-utils.mjs";
import { dormancyReport, readRollouts } from "./activation.mjs";
import { OUTCOME_LABELS } from "./outcomestate.mjs";
import { CLASS_MARKER } from "./outcomeclass.mjs";
import { ownerQueue } from "./owner-queue.mjs";
import { stampBody, ORIGIN_RE } from "./origin-stamp.mjs";

export const DIGEST_MARKER = "FORGE:OWNER_DIGEST";
export const POLICY_MARKER = "FORGE:OWNER_DIGEST_POLICY";
const DAY = 86_400_000;
const STATE_RE = new RegExp(`<!-- ${DIGEST_MARKER}_STATE (\\{.*?\\}) -->`);
export const SECTIONS = Object.freeze({
  exposure: { threshold: "exposure_flags", title: "Flags below target exposure", policy: "rollout policy" },
  missed: { threshold: "outcome_missed", title: "Outcomes missed", policy: "outcome scoreboard" },
  repeat: { threshold: "repeat_classes", title: "Repeat failure classes", policy: "repeat-class" },
  asks: { threshold: "owner_asks", title: "Owner-ask backlog", policy: "owner-ask backlog" },
});

/**
 * forge.yaml `owner_digest`: `{flagsCommand, thresholds: {exposure, missed, repeat, asks}}`; null when the section is absent or
 * `enabled: false`. A threshold that is missing or not a positive integer is off (absent from `thresholds`).
 */
export function readDigestConfig(cwd, read = (p) => readFileSync(p, "utf8")) {
  let sec;
  try { sec = parseForgeYaml(read(join(cwd, "forge.yaml")))?.owner_digest; } catch { return null; }
  if (!sec || typeof sec !== "object" || String(sec.enabled) === "false") return null;
  const thresholds = {};
  for (const [k, s] of Object.entries(SECTIONS)) { const n = Number(sec[s.threshold]); if (Number.isInteger(n) && n >= 1) thresholds[k] = n; }
  const cmd = String(sec.flags_command ?? "").trim();
  return { flagsCommand: cmd || null, thresholds, rollouts: readRollouts(cwd, read) };
}

const parse = (out) => { try { const j = JSON.parse(String(out)); return Array.isArray(j) ? j : []; } catch { return []; } };
const ageDays = (iso, now) => { const t = Date.parse(iso); return Number.isFinite(t) ? Math.max(0, Math.floor((now - t) / DAY)) : null; };
const oldest = (xs) => { const d = xs.filter((x) => x !== null); return d.length ? Math.max(...d) : 0; };
const defaultExec = (cmd) => { const r = spawnSync("sh", ["-c", cmd], { encoding: "utf8", timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }); return { code: r.status ?? 1, stdout: r.stdout ?? "" }; };

/** Each reader returns `{count, oldest_days, items:[string]}` or throws (the caller marks the section unavailable). */
const readers = {
  async exposure({ cfg, io, exec, now }) {
    if (!cfg.flagsCommand) throw new Error("no flags_command declared");
    const r = await exec(cfg.flagsCommand);
    if (r?.code !== 0) throw new Error(`flags_command exit ${r?.code ?? "?"}`);
    let rows;
    try { rows = JSON.parse(String(r.stdout)); } catch { throw new Error("flags_command output is not JSON"); }
    if (!Array.isArray(rows)) throw new Error("flags_command output is not a list");
    const by = new Map(rows.filter((x) => x && x.flag).map((x) => [String(x.flag), x]));
    const introduced = [...by.values()].map((x) => ({ flag: String(x.flag), since: x.since ?? new Date(now).toISOString() }));
    const rep = await dormancyReport({ introduced, flagState: async (f) => by.get(f), now, days: 0, cfg: cfg.rollouts });
    return { count: rep.length, oldest_days: oldest(rep.map((x) => x.days)), items: rep.map((x) => `\`${x.flag}\`: ${x.reason}, ${x.days}d`) };
  },
  async missed({ repo, io, now }) {
    const rows = parse(await io.gh(["issue", "list", "-R", repo, "--state", "all", "--label", OUTCOME_LABELS.missed, "--limit", "100", "--json", "number,title,state,updatedAt"]));
    return { count: rows.length, oldest_days: oldest(rows.map((i) => ageDays(i.updatedAt, now))), items: rows.map((i) => `#${i.number} ${String(i.title ?? "").replace(/\s+/g, " ").slice(0, 100)}`) };
  },
  async repeat({ repo, io, now }) {
    const rows = parse(await io.gh(["issue", "list", "-R", repo, "--state", "open", "--search", `"${CLASS_MARKER}" in:body`, "--limit", "100", "--json", "number,title,body,createdAt"]))
      .filter((i) => String(i.body ?? "").includes(`<!-- ${CLASS_MARKER} -->`));
    return { count: rows.length, oldest_days: oldest(rows.map((i) => ageDays(i.createdAt, now))), items: rows.map((i) => `#${i.number} ${String(i.title ?? "").replace(/\s+/g, " ").slice(0, 100)}`) };
  },
  async asks({ repo, io, now }) {
    const q = await ownerQueue({ io, repo, now: () => now });
    return { count: q.open, oldest_days: q.max_age_days, items: q.items.map((i) => `#${i.issue} ${i.kind}${i.flag ? ` (${i.flag})` : ""}, ${i.age_days ?? "?"}d`) };
  },
};

/** `{[section]: {available, count?, oldest_days?, items?, error?}}`: one adapter failure never touches the other sections. */
export async function collectSections(ctx) {
  const out = {};
  for (const [k, read] of Object.entries(readers)) {
    try { out[k] = { available: true, ...(await read(ctx)) }; } catch (e) { out[k] = { available: false, error: String(e?.message ?? e).slice(0, 160) }; }
  }
  return out;
}

const stateOf = (body) => { try { const s = JSON.parse(STATE_RE.exec(String(body ?? ""))?.[1] ?? "{}"); return { crossed: s.crossed ?? {}, at: s.at ?? null }; } catch { return { crossed: {}, at: null }; } };

export function renderDigest(sections, { day, thresholds = {}, crossed = {}, policy = {}, at }) {
  const parts = [`<!-- ${DIGEST_MARKER} -->`, `<!-- ${DIGEST_MARKER}_STATE ${JSON.stringify({ crossed, at })} -->`, `Outcome-loop digest for ${day} (one issue per repo, updated in place).`, ""];
  for (const [k, s] of Object.entries(SECTIONS)) {
    const sec = sections[k], th = thresholds[k];
    parts.push(`## ${s.title}`);
    if (!sec?.available) { parts.push(`unavailable${sec?.error ? ` (${sec.error})` : ""}`, ""); continue; }
    parts.push(`${sec.count} total, oldest ${sec.oldest_days}d${th ? `; threshold ${th}` : "; threshold off"}${policy[k] ? `; policy issue #${policy[k]}` : ""}`, ...sec.items.slice(0, 50).map((x) => `- ${x}`), ...(sec.items.length > 50 ? [`- +${sec.items.length - 50} more`] : []), "");
  }
  return parts.join("\n").trimEnd() + "\n";
}

const issueNo = (out) => Number(/\/issues\/(\d+)/.exec(String(out))?.[1]) || null;

/**
 * Run the digest. Returns rows `{issue, outcome: digest-created|digest-updated|digest-unchanged|digest-skipped|policy-filed|error, ...}`;
 * never throws. Nothing is written for a repo without `owner_digest`, and a digest already written today is left alone unless `force`.
 */
export async function runDigest({ repo, io, cwd = process.cwd(), config = readDigestConfig(cwd), now = Date.now(), dryRun = false, force = false, exec = io?.exec ?? defaultExec } = {}) {
  if (!config) return [];
  const rows = [];
  try {
    const day = new Date(now).toISOString().slice(0, 10);
    const found = parse(await io.gh(["issue", "list", "-R", repo, "--state", "open", "--search", `"${DIGEST_MARKER}" in:body`, "--limit", "30", "--json", "number,body"]))
      .filter((i) => String(i.body ?? "").includes(`<!-- ${DIGEST_MARKER} -->`)).sort((a, b) => a.number - b.number);
    const hit = found[0] ?? null, prev = stateOf(hit?.body);
    if (hit && !force && prev.at?.slice(0, 10) === day) return [{ issue: hit.number, outcome: "digest-skipped", detail: "already written today" }];
    const sections = await collectSections({ cfg: config, repo, io, exec, now });
    const crossed = { ...prev.crossed }, policy = {};
    for (const k of Object.keys(SECTIONS)) if (typeof crossed[k] === "number") policy[k] = crossed[k];
    const th = config.thresholds ?? {};
    const pending = [];
    for (const [k, s] of Object.entries(SECTIONS)) {
      const sec = sections[k];
      if (!th[k] || !sec.available) continue; // unavailable: keep the last crossing state
      if (sec.count < th[k]) { delete crossed[k]; delete policy[k]; } else if (crossed[k] === undefined) pending.push(k);
    }
    const make = (extra = {}) => renderDigest(sections, { day, thresholds: th, crossed, policy, at: new Date(now).toISOString(), ...extra });
    if (dryRun) return [{ issue: hit?.number ?? null, outcome: "dry-run", detail: `${pending.length} crossing(s)` }];
    let num = hit?.number ?? null;
    if (!num) {
      num = issueNo(await io.gh(["issue", "create", "-R", repo, "--title", "Outcome-loop owner digest", "--body", stampBody(make(), "prodwatch-digest")]));
      rows.push({ issue: num ?? 0, outcome: "digest-created" });
    }
    for (const k of pending) {
      try {
        const marker = `<!-- ${POLICY_MARKER} key=${k} -->`;
        const prior = parse(await io.gh(["issue", "list", "-R", repo, "--state", "open", "--search", `"${POLICY_MARKER}" in:body`, "--limit", "30", "--json", "number,body"]))
          .find((i) => String(i.body ?? "").includes(marker));
        let n = prior?.number ?? null;
        if (!n) {
          const s = SECTIONS[k], sec = sections[k];
          const body = `${marker}\nThe ${s.title.toLowerCase()} count reached ${sec.count} (threshold ${th[k]}, oldest ${sec.oldest_days}d). This is a ${s.policy} problem, not one more symptom.\n\n${sec.items.slice(0, 20).map((x) => `- ${x}`).join("\n")}\n\nDigest: ${num ? `#${num}` : "(pending)"}`;
          n = issueNo(await io.gh(["issue", "create", "-R", repo, "--title", `Policy: ${s.policy} (${sec.count} against threshold ${th[k]})`, "--body", stampBody(body, "prodwatch-digest", { section: k })]));
          rows.push({ issue: n ?? 0, outcome: "policy-filed", section: k });
        }
        if (n) { crossed[k] = n; policy[k] = n; }
      } catch (e) { rows.push({ issue: 0, outcome: "error", detail: `${k}: ${String(e?.message ?? e).slice(0, 140)}` }); }
    }
    if (num) {
      const body = make();
      const stamped = stampBody(body, "prodwatch-digest");
      const same = hit && String(hit.body).replace(ORIGIN_RE, "").trim() === body.trim();
      if (hit && !same) { await io.gh(["issue", "edit", String(num), "-R", repo, "--body", stamped]); rows.push({ issue: num, outcome: "digest-updated" }); }
      else if (hit) rows.push({ issue: num, outcome: "digest-unchanged" });
      else if (pending.some((k) => crossed[k])) await io.gh(["issue", "edit", String(num), "-R", repo, "--body", stamped]); // record the crossings of the first run
    }
  } catch (e) { rows.push({ issue: 0, outcome: "error", detail: String(e?.message ?? e).slice(0, 160) }); }
  return rows;
}
