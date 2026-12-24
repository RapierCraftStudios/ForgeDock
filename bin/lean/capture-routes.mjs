// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #7055: which routes the engine's visual check (`pages.capture`) renders for a diff.
 *  1. every changed page file's own route, and the page beside a changed layout/template that `design.routes` names. These must render;
 *  2. pages a changed shared file reaches: through the import graph, and from a layout to every page below it. A sample, one
 *     page per changed file first, up to `pages.capture_max` routes in all: one that cannot render here is reported, it does not fail the check while another one renders;
 *  3. when a UI file changed but no page is found, the fallback set: "/" plus `pages.capture_routes`.
 * Routes come from Next app-router page files; any other framework gets the fallback set. That set is information for the PR: it is no evidence for a
 * changed page file (#7064), so `shows` names the routes that do render each gated file without a route of its own. Pure: file contents come through `read`.
 */
import { globToRegex } from "../../scripts/ci-local/lib.mjs";
import { designFiles } from "./design-gate.mjs";
import { designOnlyFiles, pageFiles, pageRouteOf, PAGE_RE, routeless, SCOPE_RE } from "./pagegate.mjs";
import { buildGraph } from "./testengine.mjs";

const RENDERS_RE = /\.(?:[cm]?[jt]sx|vue|svelte|astro|css|scss|sass|less)$/i;
const TEST_RE = /(?:^|\/)(?:__tests__|__mocks__|tests?|e2e)\/|\.(?:test|spec|stories)\.[^/]+$/i;
const GENERATED_RE = /(?:^|\/)(?:__generated__|generated)(?:\/|$)/;
const GRAPH_RE = /\.(?:[cm]?[jt]sx?|css|scss|sass|less)$|(?:^|\/)(?:package|[tj]sconfig[^/]*)\.json$/i;
const norm = (p) => String(p ?? "").trim().replace(/^\.\//, "");
const dirOf = (f) => f.slice(0, Math.max(0, f.lastIndexOf("/")));
const some = (globs, f) => (globs ?? []).some((g) => globToRegex(g).test(f));
/** A page that only redirects renders nothing of its own. */
const redirectOnly = (src) => /\b(?:permanentR|r)edirect\s*\(/.test(src) && !/(?:return|=>)\s*\(?\s*</.test(src);
const names = (l, n = 5) => `${l.slice(0, n).join(", ")}${l.length > n ? ` and ${l.length - n} more` : ""}`;

/**
 * @param {{files: string[], cfg: object, design?: object|null, tracked: string[], read: (path: string) => string|null}} p
 *   `files`: changed paths; `cfg`/`design`: parsed forge.yaml `pages`/`design`; `tracked`: the repo's files at the lane head.
 * @returns {{source: "changed"|"affected"|"fallback"|"none", routes: {route: string, why: string, must: boolean}[], dropped: string[], notes: string[], shows: Record<string, string[]>, deleted: string[]}}
 */
export function captureRoutes({ files = [], cfg, design = null, tracked = [], read = () => null }) {
  const changed = [...new Set(files.map(norm).filter(Boolean))], known = new Set(tracked), exists = (f) => !known.size || known.has(f);
  const max = cfg.capture_max ?? 6, listed = [...new Set(["/", ...(cfg.capture_routes ?? [])])], notes = [], picked = new Map();
  const pick = (route, why, must) => { if (!picked.has(route)) picked.set(route, { route, why, must }); };
  const visual = design?.requireVisual ? design : null; // the pages the design gate wants a screenshot of, whatever `pages` says about them

  const gated = new Set(designFiles(changed, visual)), pageLike = [...new Set([...pageFiles(changed, cfg, { readFile: read }), ...designOnlyFiles(changed, cfg), ...gated])];
  const own = pageLike.filter((f) => pageRouteOf(f)), deleted = pageLike.filter((f) => !exists(f)), shows = {};
  const loose = pageLike.filter((f) => !pageRouteOf(f) && !routeless(f) && exists(f)); // gated files whose route is not in their path
  const gone = own.filter((f) => !exists(f)), ungated = changed.filter((f) => PAGE_RE.test(f) && !TEST_RE.test(f) && !own.includes(f));
  for (const f of own) if (exists(f)) pick(pageRouteOf(f), `${f} changed`, true);
  if (deleted.length) notes.push(`deleted: ${names(deleted)} (nothing left to render, so no screenshot applies)`);
  if (ungated.length) notes.push(`not gated by forge.yaml pages/design: ${names(ungated)}`);

  const shared = changed.filter((f) => !PAGE_RE.test(f) && !TEST_RE.test(f) && !GENERATED_RE.test(f) && !some(cfg.generated, f) && !some(cfg.exclude, f) && (RENDERS_RE.test(f) || gated.has(f)));
  let reached = new Map(); // page file -> {dist, why, from}
  if ((shared.length || loose.length) && known.size) {
    const every = tracked.filter((f) => PAGE_RE.test(f) && !TEST_RE.test(f) && !/[(,]/.test(pageRouteOf(f))), pages = every.filter((f) => !some(cfg.exclude, f));
    const { deps } = buildGraph({ files: tracked.filter((f) => GRAPH_RE.test(f) && !TEST_RE.test(f)), read }), rdeps = new Map();
    for (const [from, tos] of deps) for (const to of tos) (rdeps.get(to) ?? rdeps.set(to, []).get(to)).push(from);
    const walk = (starts, among = pages) => {
      const found = new Map(), used = new Set(), seen = new Map(starts.map((f) => [f, { dist: 0, from: f }])), queue = [...starts]; // used: files a found page renders
      const reach = (page, dist, why, via, from) => { used.add(via); if (!(found.get(page)?.dist <= dist)) found.set(page, { dist, why, from }); };
      for (let i = 0; i < queue.length; i++) {
        const f = queue[i], { dist, from } = seen.get(f), scope = SCOPE_RE.exec(f);
        if (PAGE_RE.test(f)) { if (among.includes(f)) reach(f, dist, `imports ${from}`, f, from); continue; }
        if (scope) for (const p of among) if (p.startsWith(`${scope[1]}/`)) reach(p, dist + 2, f === from ? `under ${f}` : `under ${f}, which imports ${from}`, f, from); // + 2: a page that imports a changed file is closer
        for (const up of rdeps.get(f) ?? []) if (!seen.has(up)) { seen.set(up, { dist: dist + 1, from }); queue.push(up); }
      }
      return { found, used };
    };
    const all = walk(shared), used = all.used;
    reached = all.found;
    const showing = (f, among) => [...walk([f], among).found.keys()].filter((p) => !redirectOnly(String(read(p) ?? ""))).map(pageRouteOf);
    for (const f of loose) { shows[f] = showing(f, pages); if (!shows[f].length) shows[f] = showing(f, every); } // one walk per file; a `pages.exclude` page only when nothing else shows it
    const redirects = [...reached.keys()].filter((p) => redirectOnly(String(read(p) ?? "")));
    for (const p of redirects) reached.delete(p);
    if (redirects.length) notes.push(`only redirects: ${names(redirects)}`);
    // the page beside a changed layout is the route the design gate names for it
    for (const f of gated) if (/^(?:layout|template)$/.test(SCOPE_RE.exec(f)?.[2] ?? "")) for (const p of reached.keys()) if (dirOf(p) === dirOf(f)) pick(pageRouteOf(p), `under ${f}`, true);
    for (const f of used) for (const to of deps.get(f) ?? []) used.add(to);
    const lost = shared.filter((f) => !used.has(f) && !shows[f]?.length);
    if (lost.length) notes.push(`no page found through imports: ${names(lost)}`);
  } else if (shared.length) notes.push("the repo's file list is unavailable, so imports were not followed");

  const unknown = loose.filter((f) => !shows[f]?.length);
  if (unknown.length) notes.push(`route unknown, so no engine capture counts for it (needs its own page_gate.screenshots): ${names(unknown)}`);

  const at = (r) => { const i = listed.indexOf(r); return i < 0 ? listed.length : i; };
  const rank = ([p, x]) => { const r = pageRouteOf(p); return [at(r), Number(r.includes("[")), x.dist, r.split("/").filter(Boolean).length]; };
  const sample = [...reached].map((e) => ({ route: pageRouteOf(e[0]), why: e[1].why, from: e[1].from, key: rank(e) })).sort((a, b) => a.key.map((k, i) => k - b.key[i]).find(Boolean) || (a.route < b.route ? -1 : 1)).filter((x) => !picked.has(x.route));
  // #7064: the gates want each of these files on a captured page, so one page per file is never cut by the cap
  for (const f of loose) if (shows[f]?.length && !shows[f].some((r) => picked.has(r))) pick([...shows[f]].sort((a, b) => at(a) - at(b) || Number(a.includes("[")) - Number(b.includes("[")) || (a < b ? -1 : 1))[0], `renders ${f}`, false);
  const dropped = new Set();
  const fill = (l) => { for (const x of l) if (picked.has(x.route)) continue; else if (picked.size < max) pick(x.route, x.why, false); else dropped.add(x.route); };
  const shown = new Set(sample.length ? [...reached].filter(([p]) => picked.has(pageRouteOf(p))).map(([, x]) => x.from) : []);
  fill(sample.filter((x) => !shown.has(x.from) && shown.add(x.from))); // every changed file gets a page before any gets a second
  fill(sample);
  let source = sample.length || [...picked.values()].some((x) => /^(?:under|renders) /.test(x.why)) ? "affected" : picked.size ? "changed" : "none";
  if (!picked.size && (shared.length || gone.length)) { source = "fallback"; fill(listed.map((route) => ({ route, why: "fallback: the affected routes could not be determined" }))); }
  if (!picked.size) notes.push("no changed file renders a page");
  return { source, routes: [...picked.values()], dropped: [...dropped], notes, shows, deleted };
}

/** One line for the lane's decision log: what is captured, why, and what is left out. */
export function captureRoutesNote(s, max) {
  const out = s.routes.length ? [`Visual check routes: ${s.routes.map((r) => `${r.route} (${r.why})`).join("; ")}`] : ["Visual check: no route captured"];
  if (s.dropped.length) out.push(`over pages.capture_max ${max}, not captured: ${names(s.dropped, 10)}`);
  return [...out, ...s.notes].join(". ");
}
