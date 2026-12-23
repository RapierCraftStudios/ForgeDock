// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `forgedock gc` reaper (#4180). Dry-run by default. It only reclaims what ForgeDock provably owns:
 *   - resources listed in a stale lane ledger (#4179: owner pid dead on this host, or expired on another host), sandboxes
 *     included (#4253: torn down through their provider; `remote` via forge.yaml `execution`, #4254),
 *   - docker containers/volumes labelled `forgedock.owner=1`,
 *   - `lean-*` / `agent-*` dirs under the worktree root and `feat/issue-<n>-lean` branches,
 *   - ForgeDock's own scratch under `~/.forge/tmp` (run dirs with the owner marker, runner scratch `<repoKey>/<issue>`),
 *   - dependency cache snapshots unused for 7 days, dead publishers' tmp dirs and dead locks (#4220, `lean/depcache.mjs`).
 * Everything else is reported, never touched. Unpushed or uncommitted work, protected branches, branches with an open
 * PR and live lanes are always reported instead of reclaimed. Any probe failure degrades to "report", never to a reclaim.
 * All effects go through injected probes (docker, git, gh, /proc, fs, kill) so the planner is testable without a host.
 */
import * as nodeFs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { makeLedger, ledgerRoot as defaultLedgerRoot, LEDGER_TTL_MS } from "./lean/ledger.mjs";
import { makeRunTmp, procsInDir, killLedgerPid } from "./lean/effects.mjs";
import { readBranches } from "./lean/lane.mjs";
import { makeDepCache } from "./lean/depcache.mjs";
import { parseExecution, remoteTransportFor, poolRouterConfig } from "./lean/execution.mjs";
import { parseForgeYaml } from "./forge-utils.mjs";

const pexec = promisify(execFile);
export const GC_TYPES = Object.freeze(["container", "volume", "worktree", "branch", "tmp", "process", "sandbox", "depcache"]);
const SCOPE_OF = { container: "docker", volume: "docker", worktree: "worktrees", branch: "branches", tmp: "tmp", process: "processes", sandbox: "sandboxes", depcache: "deps" };
const TYPE_OF_KIND = { worktree: "worktree", branch: "branch", tmp: "tmp", pid: "process", container: "container", volume: "volume", sandbox: "sandbox" };
export const GC_SCOPES = Object.freeze(["docker", "worktrees", "branches", "tmp", "processes", "sandboxes", "deps"]);
const LANE_BRANCH_RE = /^feat\/issue-(\d+)-lean$/;
const WORKTREE_DIR_RE = /^(lean|agent)-/;
const RUN_OWNER = ".forge-run-owner";

/** "30m", "6h", "2d" (or bare minutes) -> ms. Throws on anything else. */
export function parseDuration(s) {
  const m = /^(\d+(?:\.\d+)?)([mhd]?)$/.exec(String(s ?? "").trim());
  if (!m) throw new Error(`invalid --older-than value: ${s} (use e.g. 30m, 6h, 2d)`);
  return Math.round(Number(m[1]) * { "": 60e3, m: 60e3, h: 3600e3, d: 86400e3 }[m[2]]);
}

export function parseGcArgs(argv = []) {
  let apply = false, dry = false, olderThanMs = LEDGER_TTL_MS, olderThanGiven = false;
  const scopes = new Set();
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    if (a === "--apply") apply = true;
    else if (a === "--dry-run") dry = true;
    else if (a === "--older-than") { if (i + 1 >= argv.length) throw new Error("--older-than needs a value"); olderThanMs = parseDuration(argv[++i]); olderThanGiven = true; }
    else if (a.startsWith("--older-than=")) { olderThanMs = parseDuration(a.slice("--older-than=".length)); olderThanGiven = true; }
    else if (GC_SCOPES.includes(a.slice(2)) && a.startsWith("--")) scopes.add(a.slice(2));
    else throw new Error(`unknown gc argument: ${a}`);
  }
  if (apply && dry) throw new Error("--apply and --dry-run are mutually exclusive");
  return { apply, olderThanMs, olderThanGiven, scopes: scopes.size ? scopes : new Set(GC_SCOPES) };
}

/** forge.yaml `hygiene:` defaults (#4183). TTLs in hours; `max_host_load_ratio` is the near-ceiling trigger for orchestrate GC. */
export const HYGIENE_DEFAULTS = Object.freeze({ container_ttl_hours: 6, worktree_ttl_hours: 24, tmp_ttl_hours: 6, delete_merged_branches: true, max_host_load_ratio: 0.8, auto_gc: true, schedule: "", min_free_gb: 5 });
/** Compose projects a lane starts are named `forgedock-lane-<issue>` (#5421); their containers and volumes are owned by that name. */
export const LANE_COMPOSE_RE = /^forgedock-lane-\d+/;

/** Top-level forge.yaml `hygiene:` block (block form only); each missing or invalid value falls back to its default. */
export function readHygiene(cwd = process.cwd(), { fs = nodeFs } = {}) {
  let h = {};
  try { h = parseForgeYaml(fs.readFileSync(join(cwd, "forge.yaml"), "utf8"))?.hygiene ?? {}; } catch { h = {}; }
  if (!h || typeof h !== "object") h = {};
  const hours = (k) => { const v = h[k], n = Number(v); return v !== undefined && v !== "" && Number.isFinite(n) && n >= 0 ? n : HYGIENE_DEFAULTS[k]; };
  const bool = (k) => { const v = String(h[k] ?? "").trim().toLowerCase(); return v === "true" ? true : v === "false" ? false : HYGIENE_DEFAULTS[k]; };
  const ratio = Number(h.max_host_load_ratio);
  // #5421: `schedule` ("6h", "30m", "2d"; empty/off/invalid = no timer) and the free-disk threshold in GB (0 = off).
  const sched = String(h.schedule ?? "").trim().toLowerCase();
  let schedule = "";
  if (sched && sched !== "off" && sched !== "false") { try { parseDuration(sched); schedule = sched; } catch { schedule = ""; } }
  const gb = Number(h.min_free_gb);
  return {
    schedule, min_free_gb: h.min_free_gb !== undefined && h.min_free_gb !== "" && Number.isFinite(gb) && gb >= 0 ? gb : HYGIENE_DEFAULTS.min_free_gb,
    container_ttl_hours: hours("container_ttl_hours"), worktree_ttl_hours: hours("worktree_ttl_hours"), tmp_ttl_hours: hours("tmp_ttl_hours"),
    delete_merged_branches: bool("delete_merged_branches"), auto_gc: bool("auto_gc"),
    max_host_load_ratio: h.max_host_load_ratio !== undefined && h.max_host_load_ratio !== "" && ratio > 0 && ratio <= 1 ? ratio : HYGIENE_DEFAULTS.max_host_load_ratio,
  };
}

/** Per-type TTL in ms from hygiene settings: containers/volumes, worktrees/branches, tmp/processes. */
export function hygieneTtls(h = HYGIENE_DEFAULTS) {
  const ms = (x) => Math.round(Number(x) * 3600e3);
  const c = ms(h.container_ttl_hours ?? HYGIENE_DEFAULTS.container_ttl_hours), w = ms(h.worktree_ttl_hours ?? HYGIENE_DEFAULTS.worktree_ttl_hours), t = ms(h.tmp_ttl_hours ?? HYGIENE_DEFAULTS.tmp_ttl_hours);
  return { container: c, volume: c, worktree: w, branch: w, tmp: t, process: t };
}

const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code !== "ESRCH"; } };
const ppidFromProc = (pid, procRoot = "/proc") => {
  try { const st = nodeFs.readFileSync(join(procRoot, String(pid), "stat"), "utf8"); return Number(st.slice(st.lastIndexOf(")") + 2).split(" ")[1]) || 0; } catch { return 0; }
};
/** Bytes under `p` (lstat, no symlink following), capped so a huge tree cannot stall the report. null when unreadable. */
export function dirSize(p, { fs = nodeFs, maxEntries = 200000 } = {}) {
  let total = 0, n = 0;
  const walk = (d) => {
    let st; try { st = fs.lstatSync(d); } catch { return; }
    total += st.size; if (++n > maxEntries || !st.isDirectory()) return;
    let names = []; try { names = fs.readdirSync(d); } catch { return; }
    for (const x of names) walk(join(d, x));
  };
  try { fs.lstatSync(p); } catch { return null; }
  walk(p);
  return total;
}

/** Real probes. Every one may be replaced in tests. */
export function makeGcProbes({ cwd = process.cwd(), home = homedir() } = {}) {
  const run = (bin) => async (args, opts = {}) => (await pexec(bin, args, { cwd: opts.cwd ?? cwd, maxBuffer: 64 * 1024 * 1024, timeout: 120000 })).stdout;
  const b = readBranches(cwd);
  return {
    cwd, host: hostname(), fs: nodeFs,
    ledgerRoot: home === homedir() ? defaultLedgerRoot() : join(home, ".forge", "ledger"),
    forgeTmpRoot: join(home, ".forge", "tmp"),
    worktreeRoot: join(cwd, ".claude", "worktrees"),
    legacyWorktreeRoot: join(cwd, ".forge", "worktrees"),
    protectedBranches: ["main", "master", "staging", b.default, b.staging].filter(Boolean),
    alive: pidAlive, ppid: (pid) => ppidFromProc(pid), procsInDir: (d) => procsInDir(d),
    killPid: async (pid, marker) => killLedgerPid(pid, marker),
    docker: run("docker"), git: run("git"), gh: run("gh"),
    dirSize: (p) => dirSize(p),
    depCache: makeDepCache({ exec: async () => "" }), // scan/remove only: never installs
  };
}

const parseLabels = (s) => {
  if (s && typeof s === "object") return s;
  const out = {};
  for (const kv of String(s ?? "").split(",")) { const i = kv.indexOf("="); if (i > 0) out[kv.slice(0, i).trim()] = kv.slice(i + 1).trim(); }
  return out;
};
/** docker's "2026-10-18 10:00:00 +0200 CEST" (or RFC3339) -> ms; NaN when unparseable. */
export const parseDockerTime = (s) => {
  const m = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)(?:\.\d+)? ([+-])(\d\d)(\d\d)/.exec(String(s ?? ""));
  return m ? Date.parse(`${m[1]}T${m[2]}${m[3]}${m[4]}:${m[5]}`) : Date.parse(String(s ?? ""));
};
const parseSize = (s) => {
  const m = /^([\d.]+)\s*([kKMGT]?i?B)/.exec(String(s ?? "").trim());
  if (!m) return null;
  const mult = { B: 1, kB: 1e3, KB: 1e3, KiB: 1024, MB: 1e6, MiB: 1048576, GB: 1e9, GiB: 1073741824, TB: 1e12, TiB: 1099511627776 }[m[2]] ?? 1;
  return Math.round(Number(m[1]) * mult);
};
const jsonLines = (s) => String(s ?? "").split("\n").map((l) => l.trim()).filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
const isInside = (root, p) => { const r = resolve(root), x = resolve(p); return x.startsWith(r + sep); };
const isDirectChild = (root, p) => dirname(resolve(p)) === resolve(root) && !!basename(p);
const errText = (e) => String(e?.stderr || e?.message || e).trim().split("\n")[0].slice(0, 160);

/**
 * Build the gc plan. Returns {items, summary, notes, ledgers}. `items[]`: {type, id, sizeBytes, ageMs, owned, action, reason, ...ctx}.
 * Only items with owned && action === "reclaim" are ever acted on by applyGc.
 */
export async function planGc({ probes, scopes = new Set(GC_SCOPES), olderThanMs = LEDGER_TTL_MS, ttlMs = null, deleteMergedBranches = true, now = Date.now() } = {}) {
  const P = probes, fs = P.fs ?? nodeFs;
  const items = [], notes = [], seen = new Set(), liveIds = new Set(), ledgers = [], liveLaneIssues = new Set();
  const want = (type) => scopes.has(SCOPE_OF[type]);
  const ttl = (type) => (Number.isFinite(ttlMs?.[type]) ? ttlMs[type] : olderThanMs); // forge.yaml hygiene TTLs, else --older-than
  const add = (it) => { const k = `${it.type}:${it.id}`; if (seen.has(k)) return; seen.add(k); items.push(it); };
  const age = (t) => (Number.isFinite(t) ? Math.max(0, now - t) : null);
  const mtime = (p) => { try { return fs.statSync(p).mtimeMs; } catch { return NaN; } };
  const git = (args, cwd) => P.git(args, { cwd: cwd ?? P.cwd });

  /** Uncommitted or unpushed work in a checkout; null when git cannot inspect `dir` as its own top level. */
  const workIn = async (dir) => {
    try {
      const top = String(await git(["rev-parse", "--show-toplevel"], dir)).trim();
      if (!top || resolve(top) !== resolve(dir)) return null; // not its own checkout (git would walk up to the parent repo)
      if (String(await git(["status", "--porcelain"], dir)).trim()) return "uncommitted work";
      if (String(await git(["rev-list", "HEAD", "--not", "--remotes"], dir)).trim()) return "unpushed work";
      return "";
    } catch { return null; }
  };
  const nonEmpty = (d) => { try { return fs.readdirSync(d).length > 0; } catch { return false; } };

  // ---- worktree list (registered dirs and checked-out branches) ----
  let registered = new Set(), checkedOut = new Set(), worktreeListOk = false;
  if (want("worktree") || want("branch")) {
    try {
      let cur = null;
      for (const l of String(await git(["worktree", "list", "--porcelain"])).split("\n")) {
        if (l.startsWith("worktree ")) { cur = l.slice(9); registered.add(resolve(cur)); }
        else if (l.startsWith("branch refs/heads/")) checkedOut.add(l.slice(18));
      }
      worktreeListOk = true;
    } catch (e) { notes.push(`git worktree list failed: ${errText(e)}`); }
  }

  // ---- open PR heads and issue states (branches) ----
  // #7046: asked by exact head name, 50 per GraphQL call, instead of listing every open PR. Never the search index: it lags, and this deletes branches.
  const openHeads = new Map(); // head -> has an open PR
  let headsFailed = false;
  /** Has `b` an open PR? null when unreadable. `also`: names the caller will ask next, read in the same call. Only LANE_BRANCH_RE names enter the query. */
  const hasOpenPr = async (b, also = []) => {
    if (openHeads.has(b)) return openHeads.get(b);
    if (headsFailed) return null;
    const names = [...new Set([b, ...also])].filter((x) => LANE_BRANCH_RE.test(x) && !openHeads.has(x));
    try {
      for (let i = 0; i < names.length; i += 50) {
        const part = names.slice(i, i + 50);
        const q = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${part.map((h, k) => `h${k}:pullRequests(headRefName:${JSON.stringify(h)},states:OPEN,first:1){totalCount}`).join(" ")}}}`;
        const r = JSON.parse(String(await P.gh(["api", "graphql", "-f", `query=${q}`, "-F", "owner={owner}", "-F", "name={repo}"])))?.data?.repository;
        part.forEach((h, k) => {
          const c = r?.[`h${k}`]?.totalCount;
          if (!Number.isInteger(c)) throw new Error(`no answer for ${h}`);
          openHeads.set(h, c > 0);
        });
      }
    } catch (e) { headsFailed = true; notes.push(`open PR lookup failed: ${errText(e)}`); }
    return openHeads.get(b) ?? null;
  };
  const issueStates = new Map();
  const issueState = async (n) => {
    if (issueStates.has(n)) return issueStates.get(n);
    let s;
    try { s = String(JSON.parse(String(await P.gh(["issue", "view", String(n), "--json", "state"]))).state ?? "").toUpperCase() || null; }
    catch (e) { s = /could not resolve|not found|no issue/i.test(errText(e)) ? "INVALID" : null; }
    issueStates.set(n, s);
    return s;
  };
  const isProtected = (b) => (P.protectedBranches ?? ["main", "master", "staging"]).includes(b) || /^milestone\//.test(b) || !LANE_BRANCH_RE.test(b);
  /** Shared branch safety: never protected, never with an open PR, never with local-only commits. Returns a report reason or "". */
  const branchBlock = async (b, { local, also = [] }) => {
    if (isProtected(b)) return "protected branch";
    const open = await hasOpenPr(b, also);
    if (open === null) return "cannot verify open PRs";
    if (open) return "open PR";
    if (local) {
      if (checkedOut.has(b)) return "checked out in a worktree";
      try { if (String(await git(["rev-list", `refs/heads/${b}`, "--not", "--remotes"])).trim()) return "unpushed work"; }
      catch { return "cannot inspect branch"; }
    }
    return "";
  };

  // ---- 1. lane ledgers (#4179) ----
  let batches = [];
  try { batches = fs.readdirSync(P.ledgerRoot); } catch { /* no ledgers */ }
  for (const bdir of batches) {
    let files = [];
    try { files = fs.readdirSync(join(P.ledgerRoot, bdir)).filter((f) => f.endsWith(".json")); } catch { continue; }
    for (const f of files) {
      const path = join(P.ledgerRoot, bdir, f);
      let j; try { j = JSON.parse(fs.readFileSync(path, "utf8")); } catch { notes.push(`unreadable ledger ${path}`); continue; }
      if (!j || !Array.isArray(j.resources)) continue;
      const sameHost = j.host === P.host;
      // A live owner on this host is a running lane, even past `expires` (long CI waits refresh it only on register).
      const stale = sameHost ? !(Number.isSafeInteger(j.pid) && P.alive(j.pid)) : Number(j.expires) < now;
      if (!stale && j.issue != null) liveLaneIssues.add(String(j.issue));
      ledgers.push({ path, batch: j.batch, lane: j.lane, repo: j.repo ?? null, stale });
      for (const r of j.resources) {
        const type = TYPE_OF_KIND[r.kind];
        if (!type) continue;
        const id = String(r.value);
        const provider = r.provider ?? r.handle?.provider ?? null;
        // A container sandbox (#4253) is reaped through its ledger entry, never again by the labelled-container pass.
        if (type === "sandbox" && provider === "container") { liveIds.add(`container:${id}`); seen.add(`container:${id}`); }
        if (!stale) { liveIds.add(`${type}:${type === "worktree" || type === "tmp" ? resolve(id) : id}`); if (want(type)) add({ type, id, sizeBytes: null, ageMs: age(r.registered), owned: true, action: "report", reason: `live lane ${j.lane}`, ledger: path }); continue; }
        if (!want(type)) continue;
        const it = { type, id, sizeBytes: null, ageMs: age(r.registered), owned: true, action: "reclaim", reason: `stale ledger ${j.lane} (owner ${j.pid}@${j.host} gone)`, ledger: path, kind: r.kind, value: r.value, marker: r.marker ?? null };
        if (type === "worktree") {
          it.id = resolve(id);
          it.registered = registered.has(it.id);
          if (fs.existsSync(id)) {
            it.sizeBytes = P.dirSize?.(id) ?? null;
            const w = await workIn(id);
            if ((P.procsInDir?.(id) ?? []).length) { it.action = "report"; it.reason = "live process inside"; }
            else if (w) { it.action = "report"; it.reason = w; }
            else if (w === null && nonEmpty(id)) { it.action = "report"; it.reason = it.registered ? "cannot inspect worktree" : "unpushed work (cannot inspect)"; }
          }
        } else if (type === "branch") {
          it.local = true; it.branch = id;
          let exists = true;
          try { await git(["rev-parse", "--verify", "--quiet", `refs/heads/${id}`]); } catch { exists = false; }
          if (!exists) { it.gone = true; it.reason += ", branch already gone"; }
          else { const why = await branchBlock(id, { local: true }); if (why) { it.action = "report"; it.reason = why; } }
        } else if (type === "tmp") {
          it.id = resolve(id);
          if (!isInside(P.forgeTmpRoot, id)) { it.action = "report"; it.reason = "outside ForgeDock tmp"; }
          else it.sizeBytes = P.dirSize?.(id) ?? null;
        } else if (type === "sandbox") {
          it.provider = provider;
          it.handle = { provider, id, issue: r.handle?.issue ?? j.issue ?? null };
          if (!SANDBOX_TEARDOWN[provider]) { it.action = "report"; it.reason = `unknown sandbox provider ${provider ?? "?"}`; }
        } else if (type === "process") {
          const pid = Number(id);
          if (!sameHost) { it.action = "report"; it.reason = "process on another host"; }
          else if (!Number.isSafeInteger(pid) || pid <= 1) { it.action = "report"; it.reason = "invalid pid"; }
          else if (P.alive(pid) && P.ppid(pid) !== 1) { it.action = "report"; it.reason = "not orphaned (parent alive)"; }
        }
        add(it);
      }
    }
  }

  // ---- 1b. pool sandboxes (#5422): classify stale entries against the router's live list, failing closed ----
  // Same rule as #5496's compose containers: anything tied to a live lane (a live ledger, here by issue) is kept.
  const poolItems = items.filter((i) => i.type === "sandbox" && i.provider === "pool" && i.action === "reclaim");
  if (poolItems.length) {
    let live = null, why = "", diskMb = new Map();
    try {
      const l = await (P.poolInventory ?? (() => remoteTransport(P, true)?.inventory?.()))();
      if (Array.isArray(l)) live = new Map(l.map((x) => [String(x?.id ?? x), x?.issue ?? null])), diskMb = new Map(l.map((x) => [String(x?.id ?? x), x?.disk_used_mb ?? null]));
      else why = "no inventory from the pool router";
    } catch (e) { why = errText(e); }
    if (!live) notes.push(`pool live sandbox list unavailable: ${why}; pool sandboxes left as report`);
    for (const it of poolItems) {
      it.diskUsedMb = diskMb.get(it.id) ?? null; // #5535: null = the agent did not report it (printed as unknown)
      if (!live) { it.action = "report"; it.reason = "pool live list unavailable (cannot verify)"; continue; }
      if (!live.has(it.id)) { it.gone = true; it.reason += ", already gone at the pool router"; continue; }
      const issue = String(live.get(it.id) ?? it.handle?.issue ?? "");
      if (issue && liveLaneIssues.has(issue)) { it.action = "report"; it.reason = `live lane (issue ${issue} has a live ledger)`; }
      else it.reason += ", orphaned at the pool router";
    }
  }

  // ---- 2. docker: labelled forgedock.owner=1 is owned; everything else is "not owned" ----
  if (want("container") || want("volume")) {
    let psOut = null, psErr = null;
    try { psOut = jsonLines(await P.docker(["ps", "-a", "--size", "--no-trunc", "--format", "{{json .}}"])); } catch (e) { psErr = e; }
    // #5496: a lane compose project is live when its issue has a live ledger or any of its containers is running.
    const runningLane = new Set((psOut ?? []).filter((c) => /^running$/i.test(String(c.State ?? "")) || /^up\b/i.test(String(c.Status ?? ""))).map((c) => String(parseLabels(c.Labels)["com.docker.compose.project"] ?? "")));
    const ownedBy = (labels, createdMs, type) => {
      const project = String(labels["com.docker.compose.project"] ?? "");
      const lane = LANE_COMPOSE_RE.test(project); // #5421: lane compose project by name
      if (labels["forgedock.owner"] !== "1" && !lane) return { owned: false, action: "report", reason: "not owned" };
      if (labels["forgedock.owner"] !== "1" && (liveLaneIssues.has(project.match(/^forgedock-lane-(\d+)/)[1]) || runningLane.has(project))) return { owned: true, action: "report", reason: "live lane compose project" };
      let exp = Number(labels["forgedock.expires"]);
      if (Number.isFinite(exp) && exp > 0 && exp < 1e12) exp *= 1000;
      if (Number.isFinite(exp) && exp > 0 && exp < now) return { owned: true, action: "reclaim", reason: "forgedock label, expired" };
      if (Number.isFinite(createdMs) && now - createdMs >= ttl(type)) return { owned: true, action: "reclaim", reason: "forgedock label, older than TTL" };
      return { owned: true, action: "report", reason: "forgedock label, younger than TTL" };
    };
    if (want("container")) {
      try {
        if (psErr) throw psErr;
        for (const c of psOut) {
          const name = String(c.Names ?? c.ID ?? "").split(",")[0];
          if (!name || seen.has(`container:${name}`)) continue;
          if (liveIds.has(`container:${name}`)) continue;
          const created = parseDockerTime(c.CreatedAt);
          add({ type: "container", id: name, sizeBytes: parseSize(c.Size), ageMs: age(created), ...ownedBy(parseLabels(c.Labels), created, "container") });
        }
      } catch (e) { notes.push(`docker containers unavailable: ${errText(e)}`); }
    }
    if (want("volume")) {
      try {
        const vols = jsonLines(await P.docker(["volume", "ls", "--format", "{{json .}}"]));
        const created = new Map();
        const poolCache = (v) => parseLabels(v.Labels)["computeshare.cache"] === "1"; // #5757: pool cache volumes, the agent evicts them
        const labelled = vols.filter((v) => { const l = parseLabels(v.Labels); return l["forgedock.owner"] === "1" || LANE_COMPOSE_RE.test(String(l["com.docker.compose.project"] ?? "")); }).map((v) => v.Name);
        if (labelled.length) {
          try { for (const l of String(await P.docker(["volume", "inspect", "--format", "{{.Name}}\t{{.CreatedAt}}", ...labelled])).split("\n")) { const [n, t] = l.split("\t"); if (n) created.set(n, Date.parse(t)); } }
          catch { /* age unknown: kept unless expired */ }
        }
        for (const v of vols) {
          if (!v.Name || seen.has(`volume:${v.Name}`) || liveIds.has(`volume:${v.Name}`)) continue;
          if (poolCache(v)) { add({ type: "volume", id: v.Name, sizeBytes: null, ageMs: null, owned: false, action: "report", reason: "pool cache volume (computeshare.cache=1); the pool agent evicts it" }); continue; }
          add({ type: "volume", id: v.Name, sizeBytes: null, ageMs: age(created.get(v.Name)), ...ownedBy(parseLabels(v.Labels), created.get(v.Name), "volume") });
        }
      } catch (e) { notes.push(`docker volumes unavailable: ${errText(e)}`); }
    }
  }

  // ---- 3. worktrees: lean-* / agent-* under the worktree root ----
  if (want("worktree") && worktreeListOk) {
    let names = [];
    try { names = fs.readdirSync(P.worktreeRoot); } catch { /* no worktree root */ }
    for (const n of names) {
      const dir = resolve(join(P.worktreeRoot, n));
      if (seen.has(`worktree:${dir}`) || liveIds.has(`worktree:${dir}`)) continue;
      try { if (!fs.lstatSync(dir).isDirectory()) continue; } catch { continue; }
      const reg = registered.has(dir);
      const it = { type: "worktree", id: dir, sizeBytes: P.dirSize?.(dir) ?? null, ageMs: age(mtime(dir)), owned: WORKTREE_DIR_RE.test(n), action: "report", reason: "", registered: reg };
      if (!it.owned) { it.reason = "not a ForgeDock worktree name"; add(it); continue; }
      const procs = P.procsInDir?.(dir) ?? [];
      const w = await workIn(dir);
      if (procs.length) it.reason = "live process inside";
      else if (reg && !(it.ageMs >= ttl("worktree"))) it.reason = "younger than TTL";
      else if (w) it.reason = w;
      else if (w === null && (reg || nonEmpty(dir))) it.reason = reg ? "cannot inspect worktree" : "unpushed work (cannot inspect)";
      else { it.action = "reclaim"; it.reason = reg ? "stale worktree, clean and pushed" : "unregistered leftover dir"; }
      add(it);
    }
  }

  // ---- 3b. legacy <repo>/.forge/worktrees/* (#5421): reported; reclaimed only when clean, HEAD on a remote, no live process ----
  if (want("worktree") && worktreeListOk && P.legacyWorktreeRoot) {
    let names = [];
    try { names = fs.readdirSync(P.legacyWorktreeRoot); } catch { /* no legacy root */ }
    for (const n of names) {
      const dir = resolve(join(P.legacyWorktreeRoot, n));
      if (seen.has(`worktree:${dir}`) || liveIds.has(`worktree:${dir}`)) continue;
      try { if (!fs.lstatSync(dir).isDirectory()) continue; } catch { continue; }
      const reg = registered.has(dir);
      const it = { type: "worktree", id: dir, sizeBytes: P.dirSize?.(dir) ?? null, ageMs: age(mtime(dir)), owned: false, action: "report", reason: "", registered: reg, legacy: true };
      const procs = P.procsInDir?.(dir) ?? [];
      const w = await workIn(dir);
      if (procs.length) it.reason = "legacy orchestrator dir, live process inside";
      else if (w) it.reason = `legacy orchestrator dir, ${w}`;
      else if (w === null) it.reason = "legacy orchestrator dir, cannot inspect";
      else if (!(it.ageMs >= ttl("worktree"))) it.reason = "legacy orchestrator dir, younger than TTL";
      else { it.owned = true; it.action = "reclaim"; it.reason = "legacy orchestrator dir, clean and on a remote"; }
      add(it);
    }
  }

  // ---- 4. branches: feat/issue-<n>-lean, local and origin, abandoned (closed or invalid issue) and older than TTL ----
  if (want("branch")) {
    const scan = async (ref, local, onOrigin = null) => {
      let out = "";
      try { out = String(await git(["for-each-ref", "--format=%(refname:short)%09%(committerdate:unix)", ref])); }
      catch (e) { notes.push(`git for-each-ref ${ref} failed: ${errText(e)}`); return; }
      const lines = out.split("\n").filter(Boolean);
      const also = lines.map((l) => l.split("\t")[0]).map((x) => (local ? x : x.replace(/^origin\//, ""))).filter((x) => local || onOrigin?.has(x));
      for (const line of lines) {
        let [name, ts] = line.split("\t");
        if (!local) { if (!name.startsWith("origin/")) continue; name = name.slice(7); }
        const m = LANE_BRANCH_RE.exec(name);
        if (!m) continue; // never consider non-lane branches (main, staging, milestone/*, user branches)
        const id = local ? name : `origin/${name}`;
        if (seen.has(`branch:${id}`) || liveIds.has(`branch:${name}`)) continue;
        const it = { type: "branch", id, branch: name, local, sizeBytes: null, ageMs: age(Number(ts) * 1000), owned: true, action: "report", reason: "" };
        // #4361: a tracking ref is not origin. Missing on origin = a stale ref, pruned locally (no push, no gh lookups).
        if (!local && originHeads === null) { it.reason = "cannot verify origin"; add(it); continue; }
        if (!local && !originHeads.has(name)) { it.gone = true; it.action = "reclaim"; it.reason = "already gone on origin (stale tracking ref)"; add(it); continue; }
        const why = await branchBlock(name, { local, also });
        if (why) it.reason = why;
        else if (!(it.ageMs >= ttl("branch"))) it.reason = "younger than TTL";
        else {
          const st = await issueState(Number(m[1]));
          if (st === "CLOSED" || st === "INVALID") { it.action = "reclaim"; it.reason = `abandoned (issue #${m[1]} ${st.toLowerCase()})`; }
          else it.reason = st ? `issue #${m[1]} ${st.toLowerCase()}` : "cannot read issue state";
        }
        add(it);
      }
    };
    await scan("refs/heads/", true);
    // #4361: one ls-remote is the truth about origin; the local tracking refs may hold hundreds of long-deleted branches.
    let originHeads = null;
    try {
      originHeads = new Set();
      for (const l of String(await git(["ls-remote", "--heads", "origin"])).split("\n")) { const r = l.split("\t")[1]?.trim(); if (r?.startsWith("refs/heads/")) originHeads.add(r.slice(11)); }
    } catch (e) { originHeads = null; notes.push(`git ls-remote origin failed: ${errText(e)}`); }
    await scan("refs/remotes/origin/", false, originHeads);
  }

  // ---- 5. tmp: ~/.forge/tmp/runs (#4104 rule) and runner scratch ~/.forge/tmp/<repoKey>/<issue> ----
  if (want("tmp")) {
    const root = P.forgeTmpRoot;
    let top = [];
    try { top = fs.readdirSync(root); } catch { /* none */ }
    for (const n of top) {
      const p = join(root, n);
      let st; try { st = fs.lstatSync(p); } catch { continue; }
      if (n === "runs" && st.isDirectory()) {
        let runs = []; try { runs = fs.readdirSync(p); } catch { /* none */ }
        for (const r of runs) {
          const dir = resolve(join(p, r));
          if (seen.has(`tmp:${dir}`) || liveIds.has(`tmp:${dir}`)) continue;
          try { if (!fs.lstatSync(dir).isDirectory()) continue; } catch { continue; }
          const it = { type: "tmp", id: dir, sizeBytes: P.dirSize?.(dir) ?? null, ageMs: null, owned: false, action: "report", reason: "no owner marker", runDir: true };
          try {
            const own = JSON.parse(fs.readFileSync(join(dir, RUN_OWNER), "utf8"));
            it.owned = true; it.ageMs = age(Number(own.created));
            // Same rule as makeRunTmp().prune (#4104): marker, older than the TTL, owner dead on this host.
            if (!(it.ageMs >= ttl("tmp"))) it.reason = "younger than TTL";
            else if (own.host !== P.host) it.reason = "owner on another host";
            else if (Number.isSafeInteger(own.pid) && P.alive(own.pid)) it.reason = "owner alive";
            else { it.action = "reclaim"; it.reason = "stale run tmp, owner dead"; }
          } catch { /* not ours */ }
          add(it);
        }
        continue;
      }
      if (!st.isDirectory()) { add({ type: "tmp", id: resolve(p), sizeBytes: st.size, ageMs: age(st.mtimeMs), owned: false, action: "report", reason: "unrecognised entry" }); continue; }
      let kids = []; try { kids = fs.readdirSync(p); } catch { /* unreadable */ }
      const scratch = kids.length > 0 && kids.every((k) => /^\d+$/.test(k));
      if (!scratch) {
        // #5421: a top-level scratch dir with a run-owner marker follows the run-dir rule (stale, owner dead on this host).
        let own = null; try { own = JSON.parse(fs.readFileSync(join(p, RUN_OWNER), "utf8")); } catch { /* unmarked */ }
        if (own) {
          const dir = resolve(p), it = { type: "tmp", id: dir, sizeBytes: P.dirSize?.(dir) ?? null, ageMs: age(Number(own.created)), owned: true, action: "report", reason: "", runDir: true };
          if (!(it.ageMs >= ttl("tmp"))) it.reason = "younger than TTL";
          else if (own.host !== P.host) it.reason = "owner on another host";
          else if (Number.isSafeInteger(own.pid) && P.alive(own.pid)) it.reason = "owner alive";
          else { it.action = "reclaim"; it.reason = "stale marked scratch, owner dead"; }
          add(it);
          continue;
        }
        add({ type: "tmp", id: resolve(p), sizeBytes: P.dirSize?.(p) ?? null, ageMs: age(st.mtimeMs), owned: false, action: "report", reason: "unrecognised entry" }); continue;
      }
      for (const k of kids) {
        const dir = resolve(join(p, k));
        if (seen.has(`tmp:${dir}`) || liveIds.has(`tmp:${dir}`)) continue;
        const it = { type: "tmp", id: dir, sizeBytes: P.dirSize?.(dir) ?? null, ageMs: age(mtime(dir)), owned: true, action: "report", reason: "" };
        if (!(it.ageMs >= ttl("tmp"))) it.reason = "younger than TTL";
        else if ((P.procsInDir?.(dir) ?? []).length) it.reason = "owner alive (process inside)";
        else { it.action = "reclaim"; it.reason = "stale runner scratch, no live process"; }
        add(it);
      }
    }
  }

  // ---- 6. dependency cache (#4220): its own 7-day snapshot policy; dead publishers' tmp dirs and dead locks ----
  if (want("depcache") && P.depCache?.scan) {
    let entries = [];
    try { entries = P.depCache.scan(); } catch (e) { notes.push(`depcache scan failed: ${errText(e)}`); }
    for (const e of entries) {
      add({ type: "depcache", id: resolve(e.path), sizeBytes: e.kind === "lock" ? null : P.dirSize?.(e.path) ?? null, ageMs: e.ageMs ?? null, owned: true, action: e.locked ? "report" : "reclaim", reason: e.reason, entry: e });
    }
  }

  if (!deleteMergedBranches) {
    for (const it of items) if (it.type === "branch" && it.action === "reclaim") { it.action = "report"; it.reason = "delete_merged_branches: false"; }
  }

  const summary = {};
  for (const t of GC_TYPES) {
    const of = items.filter((i) => i.type === t);
    summary[t] = {
      count: of.length,
      sizeBytes: of.reduce((s, i) => s + (i.sizeBytes ?? 0), 0),
      oldestMs: of.reduce((m, i) => (i.ageMs != null && i.ageMs > m ? i.ageMs : m), 0),
      reclaimable: of.filter((i) => i.owned && i.action === "reclaim").length,
      notOwned: of.filter((i) => !i.owned).length,
    };
  }
  return { items, summary, notes, ledgers, scopes: [...scopes], olderThanMs, ...(ttlMs ? { ttlMs } : {}) };
}

/**
 * forge.yaml `execution` of the checkout and its remote transport (#4254): `P.sandboxTransport` when injected, else the
 * HTTP transport with the credential from the env or keychain. null when unconfigured or refused (never throws).
 */
const remoteTransport = (P, pool = false) => {
  if (P.sandboxTransport) return P.sandboxTransport;
  try {
    const env = P.env ?? process.env;
    let sec; try { sec = parseForgeYaml(nodeFs.readFileSync(join(P.cwd, "forge.yaml"), "utf8"))?.execution; } catch { sec = undefined; }
    const exec = parseExecution(sec && typeof sec === "object" ? sec : {});
    // #5422: `pool` is `remote` with the endpoint and token defaulted to the local router (execution.mjs providerByName).
    if (pool) {
      const endpoint = exec.endpoint ?? poolRouterConfig({ env })?.endpoint;
      return endpoint ? remoteTransportFor({ ...exec, provider: "pool", endpoint }, { env }) : null;
    }
    return remoteTransportFor(exec, { env });
  } catch { return null; }
};

/** Sandbox teardown by provider (#4253, execution.mjs): a container is removed; a local lane is its own process; a remote one is destroyed through its transport. */
const SANDBOX_TEARDOWN = {
  container: async (P, h) => { try { await P.docker(["rm", "-f", h.id]); return true; } catch (e) { return /no such container/i.test(errText(e)); } },
  local: async () => true,
  pool: async (P, h) => { const t = remoteTransport(P, true); if (!t) return false; try { return (await t.destroy(h.id)) !== false; } catch { return false; } }, // #5422: 404 = gone = reclaimed (httpTransport.destroy)
  remote: async (P, h) => { const t = remoteTransport(P); if (!t) return false; try { return (await t.destroy(h.id)) !== false; } catch { return false; } },
};
const defaultSandboxTeardown = (P) => async (provider, handle) => (SANDBOX_TEARDOWN[provider] ? SANDBOX_TEARDOWN[provider](P, handle) : false);

/** Remote branch deletes per `git push` (#4361): one round trip per chunk, not per branch. */
export const GC_PUSH_CHUNK = 50;

/**
 * Reclaim every owned item marked "reclaim"; release ledger entries that were reclaimed. Never touches anything else.
 * With a `deadline` (#4361) items not started by then are returned in `deferred` for a later run.
 */
export async function applyGc(plan, probes, { deadline = null, now = () => Date.now() } = {}) {
  const P = probes, fs = P.fs ?? nodeFs;
  const reclaimed = [], failed = [], deferred = [], remote = [];
  const git = (args) => P.git(args, { cwd: P.cwd });
  const late = () => deadline != null && now() >= deadline;
  let prune = false;
  for (const it of plan.items) {
    if (!(it.owned === true && it.action === "reclaim")) continue;
    if (it.type === "branch" && !it.local) { remote.push(it); continue; }
    if (late()) { deferred.push(it); continue; }
    try {
      switch (it.type) {
        case "container": await P.docker(["rm", "-f", it.id]); break;
        case "volume": await P.docker(["volume", "rm", it.id]); break;
        case "sandbox": if (!it.gone && !(await (P.sandboxTeardown ?? defaultSandboxTeardown(P))(it.provider, it.handle))) throw new Error("sandbox teardown failed"); break;
        case "process": if (P.alive(Number(it.id)) && !(await P.killPid(Number(it.id), it.marker))) throw new Error("kill refused"); break;
        case "tmp":
          if (!isInside(P.forgeTmpRoot, it.id)) throw new Error("outside ForgeDock tmp");
          if (it.runDir) { if (!(await makeRunTmp({ root: dirname(it.id), host: P.host, alive: P.alive }).remove(it.id))) throw new Error("run marker missing"); }
          else fs.rmSync(it.id, { recursive: true, force: true });
          break;
        case "depcache":
          if (!(await P.depCache?.remove?.(it.entry))) throw new Error("locked or outside the dependency cache");
          break;
        case "worktree":
          if (it.registered) await git(["worktree", "remove", "--force", it.id]);
          else if (fs.existsSync(it.id)) {
            if (!isDirectChild(P.worktreeRoot, it.id) && !(it.legacy && P.legacyWorktreeRoot && isDirectChild(P.legacyWorktreeRoot, it.id))) throw new Error("not a direct child of the worktree root");
            fs.rmSync(it.id, { recursive: true, force: true });
          }
          prune = true;
          break;
        case "branch":
          if (it.gone) break;
          await git(["branch", "-D", it.branch]);
          break;
        default: throw new Error(`unknown type ${it.type}`);
      }
      reclaimed.push(it);
      if (it.ledger) {
        const l = plan.ledgers.find((x) => x.path === it.ledger);
        if (l) { const led = makeLedger({ root: dirname(dirname(l.path)), batch: l.batch, lane: l.lane, repo: l.repo, fs }); if (led.path === l.path) led.release(it.kind, it.value); }
      }
    } catch (e) { failed.push({ ...it, error: errText(e) }); }
  }
  // #4361: stale tracking refs are pruned locally; branches still on origin are deleted GC_PUSH_CHUNK per push. A failed
  // chunk is retried one branch at a time so each failure stays attributed to its branch.
  const flush = async (items, cmd) => {
    for (let i = 0; i < items.length; i += GC_PUSH_CHUNK) {
      const chunk = items.slice(i, i + GC_PUSH_CHUNK);
      if (late()) { deferred.push(...chunk); continue; }
      try { await git(cmd(chunk)); reclaimed.push(...chunk); continue; } catch { /* retry singly */ }
      for (const it of chunk) {
        try { await git(cmd([it])); reclaimed.push(it); } catch (e) { failed.push({ ...it, error: errText(e) }); }
      }
    }
  };
  await flush(remote.filter((it) => it.gone), (c) => ["branch", "-r", "-d", ...c.map((it) => `origin/${it.branch}`)]);
  await flush(remote.filter((it) => !it.gone), (c) => ["push", "origin", "--delete", ...c.map((it) => it.branch)]);
  if (prune) { try { await git(["worktree", "prune"]); } catch { /* best effort */ } }
  for (const l of plan.ledgers.filter((x) => x.stale)) {
    const led = makeLedger({ root: dirname(dirname(l.path)), batch: l.batch, lane: l.lane, repo: l.repo, fs }); // #4432: repo-keyed file name
    if (led.path === l.path && led.read() && led.entries().length === 0) led.remove();
  }
  return { reclaimed, failed, deferred };
}

const fmtSize = (b) => (b == null ? "?" : b >= 1073741824 ? `${(b / 1073741824).toFixed(1)}G` : b >= 1048576 ? `${(b / 1048576).toFixed(1)}M` : b >= 1024 ? `${Math.round(b / 1024)}K` : `${b}B`);
const fmtAge = (ms) => (ms == null ? "?" : ms >= 86400e3 ? `${Math.floor(ms / 86400e3)}d` : ms >= 3600e3 ? `${Math.floor(ms / 3600e3)}h` : `${Math.floor(ms / 60e3)}m`);

export function formatGcReport(plan, { applied = null } = {}) {
  const L = [];
  const ttlText = plan.ttlMs ? `TTL docker ${fmtAge(plan.ttlMs.container)}, worktrees ${fmtAge(plan.ttlMs.worktree)}, tmp ${fmtAge(plan.ttlMs.tmp)}` : `older than ${fmtAge(plan.olderThanMs)}`;
  L.push(`forgedock gc ${applied ? "--apply" : "(dry-run)"}: ${ttlText}, scopes ${plan.scopes.join(",")}`);
  L.push(`  ${"type".padEnd(10)} ${"count".padStart(5)} ${"size".padStart(7)} ${"oldest".padStart(6)} ${"reclaimable".padStart(11)} ${"not owned".padStart(9)}`);
  for (const t of GC_TYPES) {
    if (!plan.scopes.includes(SCOPE_OF[t])) continue;
    const s = plan.summary[t];
    L.push(`  ${t.padEnd(10)} ${String(s.count).padStart(5)} ${fmtSize(s.sizeBytes).padStart(7)} ${fmtAge(s.oldestMs).padStart(6)} ${String(s.reclaimable).padStart(11)} ${String(s.notOwned).padStart(9)}`);
  }
  for (const it of plan.items) {
    const tag = !it.owned ? "not owned" : it.action === "reclaim" ? (applied ? (applied.failed.some((f) => f.type === it.type && f.id === it.id) ? "FAILED" : "reclaimed") : "reclaim") : "report";
    const size = it.provider === "pool" ? (Number.isFinite(it.diskUsedMb) ? fmtSize(it.diskUsedMb * 1048576) : "unknown") : fmtSize(it.sizeBytes); // #5535
    L.push(`  ${tag.padEnd(9)} ${it.type.padEnd(9)} ${size.padStart(7)} ${fmtAge(it.ageMs).padStart(5)}  ${it.id}  (${it.reason})`);
  }
  for (const n of plan.notes) L.push(`  note: ${n}`);
  for (const f of applied?.failed ?? []) L.push(`  failed: ${f.type} ${f.id}: ${f.error}`);
  const n = plan.items.filter((i) => i.owned && i.action === "reclaim").length;
  L.push(applied ? `gc: reclaimed ${applied.reclaimed.length} of ${n} item(s)${applied.deferred?.length ? `, ${applied.deferred.length} deferred` : ""}` : `gc: ${n} item(s) reclaimable; run with --apply to reclaim`);
  return L.join("\n") + "\n";
}

/** CLI entry: returns the exit code (0 ok, 1 apply failures, 2 bad flags). */
export async function runGc(argv = [], { probes, hygiene = null, now = Date.now(), out = (s) => process.stdout.write(s), err = (s) => process.stderr.write(s) } = {}) {
  let opts;
  try { opts = parseGcArgs(argv); } catch (e) { err(`gc: ${e.message}\n`); return 2; }
  const P = probes ?? makeGcProbes();
  const h = hygiene ?? readHygiene(P.cwd ?? process.cwd(), { fs: P.fs ?? nodeFs });
  // An explicit --older-than overrides every forge.yaml hygiene TTL.
  const plan = await planGc({ probes: P, scopes: opts.scopes, olderThanMs: opts.olderThanMs, ...(opts.olderThanGiven ? {} : { ttlMs: hygieneTtls(h) }), deleteMergedBranches: h.delete_merged_branches, now });
  if (!opts.apply) { out(formatGcReport(plan)); return 0; }
  const applied = await applyGc(plan, P);
  out(formatGcReport(plan, { applied }));
  return applied.failed.length ? 1 : 0;
}

/**
 * Plan + apply with forge.yaml hygiene settings (orchestrate preflight/admission GC, #4183). Never throws: a failure
 * becomes a note. With `budgetMs` (#4361) apply stops at the deadline; the rest is counted in `deferred` for the next run.
 * Returns {plan, applied, reclaimed, deferred, bytes}.
 */
export async function runOwnedGc({ probes, hygiene = HYGIENE_DEFAULTS, scopes = new Set(GC_SCOPES), now = Date.now(), budgetMs = null, clock = () => Date.now() } = {}) {
  let plan = null, applied = { reclaimed: [], failed: [], deferred: [] };
  const deadline = Number.isFinite(budgetMs) ? clock() + budgetMs : null;
  try {
    plan = await planGc({ probes, scopes, ttlMs: hygieneTtls(hygiene), deleteMergedBranches: hygiene.delete_merged_branches !== false, now });
    applied = await applyGc(plan, probes, { deadline, now: clock });
  } catch (e) {
    plan = plan ?? { items: [], summary: {}, notes: [], ledgers: [], scopes: [...scopes], olderThanMs: LEDGER_TTL_MS };
    plan.notes.push(`gc failed: ${errText(e)}`);
  }
  return { plan, applied, reclaimed: applied.reclaimed.length, deferred: applied.deferred?.length ?? 0, bytes: applied.reclaimed.reduce((s, i) => s + (i.sizeBytes ?? 0), 0) };
}

/**
 * doctor's "Resource hygiene" line (#4183): owned counts/sizes per type, reclaimable count, and unowned items older than
 * their type TTL (reported only, never touched). warn when something is reclaimable (and not applied) or unowned-stale.
 */
export function hygieneCheck(plan, { applied = null, ttlMs = plan?.ttlMs ?? hygieneTtls(), disk = null } = {}) {
  const items = plan?.items ?? [];
  const parts = [];
  for (const t of GC_TYPES) {
    const owned = items.filter((i) => i.type === t && i.owned);
    if (owned.length) parts.push(`${owned.length} ${t}${owned.length === 1 ? "" : "s"} ${fmtSize(owned.reduce((s, i) => s + (i.sizeBytes ?? 0), 0))}`);
  }
  const reclaimable = items.filter((i) => i.owned && i.action === "reclaim").length;
  // Unrelated docker projects (compose etc.) are not ours to nag about (#4962): only ForgeDock-named docker resources count.
  const forgeNamed = (i) => (i.type !== "container" && i.type !== "volume") || /^(forgedock|forge-|fdrsbx)/i.test(String(i.id));
  const stale = items.filter((i) => !i.owned && forgeNamed(i) && i.ageMs != null && i.ageMs >= (ttlMs?.[i.type] ?? LEDGER_TTL_MS)).length;
  const bits = [`owned: ${parts.length ? parts.join(", ") : "none"}`];
  if (applied) bits.push(`reclaimed ${applied.reclaimed.length} of ${reclaimable}${applied.failed.length ? ` (${applied.failed.length} failed)` : ""}${applied.deferred?.length ? ` (${applied.deferred.length} deferred)` : ""}`);
  else bits.push(`${reclaimable} reclaimable`);
  if (stale) bits.push(`${stale} unowned stale (report only)`);
  const pending = applied ? applied.failed.length + (applied.deferred?.length ?? 0) : reclaimable;
  // #5421: free disk below hygiene.min_free_gb warns, with the owned bytes a reclaim would free.
  const ownedBytes = items.filter((i) => i.owned && i.action === "reclaim").reduce((s, i) => s + (i.sizeBytes ?? 0), 0);
  const low = !!disk && Number.isFinite(disk.freeGb) && Number.isFinite(disk.minFreeGb) && disk.minFreeGb > 0 && disk.freeGb < disk.minFreeGb;
  if (low) bits.push(`free disk ${disk.freeGb.toFixed(1)} GB < ${disk.minFreeGb} GB (hygiene.min_free_gb); ${fmtSize(ownedBytes)} owned reclaimable`);
  const status = pending > 0 || stale > 0 || low ? "warn" : "pass";
  let detail = bits.join("; ");
  if (!applied && reclaimable > 0) detail += ". Run: npx forgedock doctor --fix  (or: npx forgedock gc --apply)";
  return { status, detail, reclaimable, stale, lowDisk: low, ownedBytes };
}

/** #5535: doctor's pool agent disk lines. `agents` is [{name, disk_free_gb|null}]; warns when any is below minFreeGb (> 0). */
export function poolDiskCheck(agents, minFreeGb) {
  const low = (a) => Number.isFinite(a.disk_free_gb) && Number.isFinite(minFreeGb) && minFreeGb > 0 && a.disk_free_gb < minFreeGb;
  const detail = agents.map((a) => `${a.name} ${Number.isFinite(a.disk_free_gb) ? `${a.disk_free_gb.toFixed(1)} GB free${low(a) ? ` < ${minFreeGb} GB (hygiene.min_free_gb)` : ""}` : "free disk unknown"}`).join("; ");
  return { status: agents.some(low) ? "warn" : "pass", detail: detail || "no pool agents" };
}
