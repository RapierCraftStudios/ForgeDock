// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * One-shot migration `forgedock followups fold` (#6803, R19 of #6689). Folds every open per-batch tracker
 * (`FORGE:HOST_BATCH` / `FORGE:EXTERNAL_BATCH`) into the living ledger of its category: (a) its unchecked rows are appended with the
 * machine marker `<!-- ledger-key: #<source> R<n> -->`, (b) the tracker is closed not planned with "Rolled into living ledger #N",
 * (c) rows sharing a `<source>#<R>` key are deduped in the ledger. Idempotent: a second run finds no tracker and no duplicate.
 * `gh` is injected (`(args) => stdout`), so the module is pure of the network.
 */
import { stampBody } from "./origin-stamp.mjs";
import { LEDGER_KEY_RE, keyParts } from "./ledger-sweep.mjs";

export const FOLLOWUP_KINDS = {
  host: { tracker: "followup:host", ledger: "ledger:host", marker: "FORGE:HOST_BATCH", title: "host: consolidated host-task ledger (living)", extra: ["host-task"] },
  owner: { tracker: "followup:external", ledger: "ledger:owner", marker: "FORGE:EXTERNAL_BATCH", title: "owner: consolidated external prerequisites ledger (living)", extra: ["needs-human"] },
};
const ROW = /^- \[( |x|X)\] (.*)$/;
const KEY = LEDGER_KEY_RE; // both writers' markers (#6848)
const normText = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Pure: rows of a tracker/ledger body as `{ idx, source, req, key, checked, text, line }`; the source is the `### #<n>` section or the marker. */
export function parseRows(body) {
  const lines = String(body ?? "").split("\n");
  const rows = [];
  let source = null;
  lines.forEach((line, idx) => {
    const h = /^###\s+#(\d+)\b/.exec(line);
    if (h) { source = h[1]; return; }
    const m = ROW.exec(line);
    if (!m) return;
    const mk = KEY.exec(line);
    const text = m[2].replace(KEY, "").trim();
    const code = /^`([^`]*)`/.exec(text)?.[1] ?? text;
    const src = mk ? String(keyParts(mk).source) : source;
    const req = mk ? keyParts(mk).req : /^(R\d+)\b/.exec(code)?.[1] ?? `t:${normText(code)}`;
    rows.push({ idx, source: src, req, key: src ? `#${src} ${req}` : `t:${normText(code)}`, checked: m[1] !== " ", text, line });
  });
  return rows;
}
export const keyMarker = (row) => (row.source ? `<!-- ledger-key: #${row.source} ${row.req} -->` : "");
const withKey = (row) => (KEY.test(row.line) || !row.source ? row.line : `${row.line} ${keyMarker(row)}`);

/** Pure: drops later rows of the same key (a checked row beats an unchecked one); returns `{ body, removed }`. */
export function dedupeRows(body) {
  const lines = String(body ?? "").split("\n");
  const rows = parseRows(body);
  const seen = new Map();
  for (const r of rows) {
    const prev = seen.get(r.key);
    if (!prev) seen.set(r.key, r);
    else if (!prev.checked && r.checked) seen.set(r.key, { ...r, swap: prev.idx });
  }
  const drop = new Set();
  for (const r of rows) { const keep = seen.get(r.key); if (keep.idx !== r.idx) drop.add(r.idx); }
  return { body: lines.filter((_, i) => !drop.has(i)).join("\n"), removed: drop.size };
}

/** Pure: appends the unchecked rows of `trackerBody` that the ledger does not hold yet (by key), under their `### #<source>` section. */
export function foldInto(ledgerBody, trackerBody, fallbackSource) {
  const have = new Set(parseRows(ledgerBody).map((r) => r.key));
  const add = [];
  for (const r of parseRows(trackerBody)) {
    if (r.checked) continue;
    const row = r.source ? r : { ...r, source: fallbackSource, key: `#${fallbackSource} ${r.req}` };
    if (have.has(row.key)) continue;
    have.add(row.key);
    add.push({ source: row.source, line: withKey(row) });
  }
  let lines = String(ledgerBody ?? "").split("\n");
  for (const src of [...new Set(add.map((a) => a.source))]) {
    const mine = add.filter((a) => a.source === src).map((a) => a.line);
    const at = lines.findIndex((l) => new RegExp(`^###\\s+#${src}\\b`).test(l));
    if (at < 0) { lines = [...lines, "", `### #${src}`, ...mine]; continue; }
    let end = at + 1;
    while (end < lines.length && !/^#{1,3}\s/.test(lines[end])) end++;
    while (end > at + 1 && lines[end - 1].trim() === "") end--;
    lines.splice(end, 0, ...mine);
  }
  return { body: lines.join("\n"), added: add.length };
}

const parse = (s) => { try { return JSON.parse(s || "[]"); } catch { return []; } };
const FIELDS = "number,title,body,labels";
const listOpen = (gh, label) => parse(gh(["issue", "list", "--state", "open", "--label", label, "--limit", "200", "--json", FIELDS]));

/**
 * Folds every open tracker of the given kinds. `{ gh, kinds?, dryRun? }` -> `[{ kind, ledger, created, folded: [{ tracker, added }], deduped }]`.
 * The ledger is the lowest open issue labelled `ledger:<kind>`; one is created only when none exists.
 */
export function foldFollowups({ gh, kinds = Object.keys(FOLLOWUP_KINDS), dryRun = false, log = () => {} }) {
  const out = [];
  for (const kind of kinds) {
    const k = FOLLOWUP_KINDS[kind];
    if (!k) throw new Error(`unknown ledger kind: ${kind} (${Object.keys(FOLLOWUP_KINDS).join(", ")})`);
    const ledgers = listOpen(gh, k.ledger).sort((a, b) => a.number - b.number);
    const ledgerNums = new Set(ledgers.map((l) => l.number));
    const trackers = listOpen(gh, k.tracker)
      .filter((t) => !ledgerNums.has(t.number) && String(t.body ?? "").includes(`<!-- ${k.marker}:`))
      .sort((a, b) => a.number - b.number);
    const res = { kind, ledger: ledgers[0]?.number ?? null, created: false, folded: [], deduped: 0 };
    out.push(res);
    let body = ledgers[0]?.body ?? "";
    if (!ledgers[0] && !trackers.length) continue;
    if (!ledgers[0]) {
      body = `## Problem\n\nLiving ledger of the ${kind} follow-ups: ForgeDock only appends; each row carries a \`ledger-key\` marker.\n\n## Acceptance Criteria\n\n<!-- FORGE:DEFERRED_CLASS: ${kind} -->`;
      res.created = true;
      if (!dryRun) {
        for (const l of [k.ledger, ...k.extra]) { try { gh(["label", "create", l, "--color", "BFD4F2", "--description", "Living follow-up ledger. Managed by ForgeDock."]); } catch { /* exists */ } }
        const url = gh(["issue", "create", "--title", k.title, "--body", stampBody(body, "followups-ledger"), ...[k.ledger, ...k.extra].flatMap((l) => ["--label", l])]);
        res.ledger = Number(/(\d+)\s*$/.exec(String(url).trim())?.[1]) || null;
        if (!res.ledger) throw new Error(`could not read the new ${kind} ledger number from: ${url}`);
      }
    }
    let changed = res.created;
    for (const t of trackers) {
      const fb = /FORGE:DEFERRED_FROM:\s*#(\d+)/.exec(t.body)?.[1] ?? String(t.number);
      const f = foldInto(body, t.body, fb);
      body = f.body; changed = changed || f.added > 0;
      res.folded.push({ tracker: t.number, added: f.added });
    }
    const d = dedupeRows(body);
    body = d.body; res.deduped = d.removed; changed = changed || d.removed > 0;
    if (dryRun) { log(`DRY_RUN: ${kind} ledger #${res.ledger ?? "(new)"}: ${res.folded.reduce((n, x) => n + x.added, 0)} row(s) from ${trackers.length} tracker(s), ${d.removed} duplicate(s)`); continue; }
    // Re-read right before the write so a concurrent edit of the ledger is merged, not overwritten.
    if (changed) {
      if (!res.created) {
        const fresh = JSON.parse(gh(["issue", "view", String(res.ledger), "--json", "body"]) || "{}").body ?? "";
        if (fresh !== (ledgers[0]?.body ?? "")) {
          body = fresh;
          for (const t of trackers) body = foldInto(body, t.body, /FORGE:DEFERRED_FROM:\s*#(\d+)/.exec(t.body)?.[1] ?? String(t.number)).body;
          body = dedupeRows(body).body;
        }
      }
      gh(["issue", "edit", String(res.ledger), "--body", body]);
    }
    for (const t of trackers) {
      gh(["issue", "comment", String(t.number), "--body", `Rolled into living ledger #${res.ledger}`]);
      gh(["issue", "close", String(t.number), "--reason", "not planned"]);
    }
  }
  return out;
}

/** `forgedock followups fold [--dry-run] [--kind host|owner]`. */
export async function followupsFromCli(argv, deps = {}) {
  const [sub, ...rest] = argv;
  if (sub !== "fold") throw new Error("usage: forgedock followups fold [--dry-run] [--kind host|owner]");
  let gh = deps.gh;
  if (!gh) { const { execFileSync } = await import("node:child_process"); gh = (a) => execFileSync("gh", a, { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }); }
  const ki = rest.indexOf("--kind");
  const kinds = ki >= 0 && rest[ki + 1] ? [rest[ki + 1]] : undefined;
  const res = foldFollowups({ gh, kinds, dryRun: rest.includes("--dry-run"), log: deps.log ?? ((m) => console.log(m)) });
  for (const r of res) (deps.log ?? console.log)(`${r.kind}: ledger #${r.ledger ?? "-"}${r.created ? " (created)" : ""}; folded ${r.folded.map((f) => `#${f.tracker} (+${f.added})`).join(", ") || "nothing"}; ${r.deduped} duplicate(s) removed`);
  return res;
}
