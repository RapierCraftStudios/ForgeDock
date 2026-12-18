// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #4590: tool state that must never ride a lane branch: the engine's own scratch (.forge-lean/) and tool caches
 * (.eslintcache, *.tsbuildinfo, and a generated next-env.d.ts when the repo ignores it). `info/exclude` only hides untracked
 * files, so a force-added or checkpoint-staged one gets committed and then conflicts in every base merge. This is the
 * deterministic gate: before a push, files the branch ADDED against the merge base are removed from the index (a file the
 * base itself tracks is the repo's own choice and is never touched). Git is injected: `git(args) -> stdout`, throws on failure.
 */
export const LEAN_SCRATCH = ".forge-lean/";
const CACHE_BASENAMES = [/^\.eslintcache$/, /\.tsbuildinfo$/];
const NEXT_ENV = "next-env.d.ts";

/** Lines `forgedock init` adds to a repo's .gitignore (next-env.d.ts only for Next.js repos). */
export const GITIGNORE_LINES = [".forge-lean/", ".eslintcache", "*.tsbuildinfo"];
export const GITIGNORE_NEXT_LINE = NEXT_ENV;

const base = (p) => p.slice(p.lastIndexOf("/") + 1);
/** Deny-listed path? `nextEnvIgnored`: the repo's own .gitignore ignores next-env.d.ts, so a tracked copy is stray. */
export function isToolState(path, { nextEnvIgnored = false } = {}) {
  const p = String(path ?? "").replace(/^\.\//, "");
  if (!p) return false;
  if (p.startsWith(LEAN_SCRATCH) || p === LEAN_SCRATCH.slice(0, -1)) return true;
  const b = base(p);
  return CACHE_BASENAMES.some((re) => re.test(b)) || (nextEnvIgnored && b === NEXT_ENV);
}
export const denied = (paths, opts) => paths.filter((p) => isToolState(p, opts));

const zlist = (out) => String(out ?? "").split("\0").filter(Boolean);
const quiet = async (git, args) => { try { await git(args); return true; } catch { return false; } };

/** The subset of `paths` the repo's .gitignore ignores (`--no-index`: tracked copies count). */
async function ignoredNextEnv(git, paths) {
  const out = [];
  for (const p of paths) if (base(p) === NEXT_ENV && await quiet(git, ["check-ignore", "-q", "--no-index", "--", p])) out.push(p);
  return out;
}

/** Deny-listed paths among `paths`, including next-env.d.ts copies the repo ignores. */
export async function strayPaths(git, paths) {
  const plain = denied(paths);
  const nexts = await ignoredNextEnv(git, paths.filter((p) => !plain.includes(p)));
  return [...plain, ...nexts];
}

/**
 * #6273: generated artifacts that never belong on a lane branch, whether or not the repo ignores them. `__pycache__`, `*.pyc`,
 * `node_modules`, `.pytest_cache` and `*.class` always; `target/` only beside a Cargo.toml; `dist/` and `build/` only when the base
 * tracks nothing under them (a tracked one is the repo's own choice).
 */
const ALWAYS_DIRS = new Set(["__pycache__", "node_modules", ".pytest_cache"]);
const ALWAYS_FILE = /\.(pyc|class)$/;
const CONDITIONAL_DIRS = new Set(["target", "dist", "build"]);

/** For one path: "always" for an unconditional artifact, else the conditional dir prefix ("a/dist/"), else null. */
function artifactKind(path) {
  const p = String(path ?? "").replace(/^\.\//, ""), segs = p.split("/");
  if (ALWAYS_FILE.test(segs[segs.length - 1]) || segs.slice(0, -1).some((s) => ALWAYS_DIRS.has(s))) return "always";
  const i = segs.slice(0, -1).findIndex((s) => CONDITIONAL_DIRS.has(s));
  return i < 0 ? null : segs.slice(0, i + 1).join("/") + "/";
}

/** #6924: files over this never ride a lane branch: GitHub rejects a push holding a blob over 100 MB (GH001). `FORGE_MAX_FILE_BYTES` overrides. */
export const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024;
export function maxFileBytes(env = process.env) {
  const n = Number(env?.FORGE_MAX_FILE_BYTES);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_FILE_BYTES;
}

/** The subset of `paths` whose staged (index) blob is at least `cap` bytes. Never throws. */
async function oversizeStaged(git, paths, cap) {
  const out = [];
  for (const p of paths) {
    try { if (Number(String(await git(["cat-file", "-s", `:${p}`])).trim()) >= cap) out.push(p); } catch { /* not in the index */ }
  }
  return out;
}

/** `{sha, path}` of the blobs in `ref..HEAD` of at least `cap` bytes (rev-list lists all, `blob:limit` omits the large ones). Never throws. */
export async function oversizeBlobs(git, ref, cap) {
  try {
    const list = async (extra) => String(await git(["rev-list", "--objects", ...extra, `${ref}..HEAD`])).split("\n").filter((l) => /^[0-9a-f]{40,64} ./.test(l));
    const small = new Set((await list([`--filter=blob:limit=${cap}`])).map((l) => l.slice(0, l.indexOf(" "))));
    return (await list([])).map((l) => ({ sha: l.slice(0, l.indexOf(" ")), path: l.slice(l.indexOf(" ") + 1) })).filter((b) => !small.has(b.sha) && !b.path.endsWith("/"));
  } catch { return []; }
}

/**
 * #6924: drop oversize blobs from the unpushed commits `ref..HEAD`: the range is squashed into one commit (messages kept) without
 * those paths, so no commit holds the blob. Returns the dropped paths ([] when none or on failure: the branch is left as it was).
 */
export async function dropOversize({ git, base: ref, cap = DEFAULT_MAX_FILE_BYTES, ev = () => {} }) {
  const big = await oversizeBlobs(git, ref, cap);
  if (!big.length) return [];
  const paths = [...new Set(big.map((b) => b.path))];
  try {
    const mb = String(await git(["merge-base", ref, "HEAD"])).trim();
    const msg = String(await git(["log", "--reverse", "--format=%s", `${mb}..HEAD`])).trim().split("\n").filter(Boolean);
    const orig = String(await git(["rev-parse", "HEAD"])).trim();
    try {
      await git(["reset", "--soft", mb]);
      await git(["rm", "--cached", "-r", "-q", "--ignore-unmatch", "--", ...paths]);
      await git(["commit", "--no-verify", "-m", msg[0] ?? "lane work", "-m", `${msg.slice(1).join("\n")}\n\nDropped oversize files (#6924): ${paths.join(", ")}`.trim()]);
    } catch (e) { await git(["reset", "--soft", orig]).catch(() => {}); throw e; }
  } catch (e) { ev({ event: "OVERSIZE_DROP_FAILED", error: String(e?.message ?? e).slice(0, 200) }); return []; }
  ev({ event: "OVERSIZE_STRIPPED", count: paths.length, sample: paths.slice(0, 20), capBytes: cap, at: "push" });
  return paths;
}

const CHECK_IGNORE_CHUNK = 200;
/** The subset of `paths` the repo's ignore rules match (`--no-index`: tracked or staged copies count). Never throws. */
async function ignoredPaths(git, paths) {
  const out = [];
  for (let i = 0; i < paths.length; i += CHECK_IGNORE_CHUNK) {
    try { out.push(...String(await git(["-c", "core.quotepath=off", "check-ignore", "--no-index", "--", ...paths.slice(i, i + CHECK_IGNORE_CHUNK)])).split("\n").filter(Boolean)); } catch { /* exit 1: none ignored */ }
  }
  return out;
}

/**
 * #6273: among `added` (paths new against `ref`), the generated artifacts: `denied` (built-in list) and `ignored` (the repo's own
 * ignore rules match). `keep`: contract deliverables, never stripped.
 */
export async function strayArtifacts(git, ref, added, keep = []) {
  const cands = added.filter((p) => !keep.includes(p) && !isToolState(p));
  const denied = [], rest = [];
  const memo = new Map();
  for (const p of cands) {
    const k = artifactKind(p);
    if (k === "always") { denied.push(p); continue; }
    if (k) {
      if (!memo.has(k)) {
        const dir = k.slice(0, -1), name = base(dir);
        const tracked = zlist(await git(["ls-tree", "-r", "--name-only", "-z", ref, "--", k]).catch(() => "")).length > 0;
        const parent = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/") + 1) : "";
        const cargo = name === "target" && (await quiet(git, ["cat-file", "-e", `${ref}:${parent}Cargo.toml`]) || await quiet(git, ["cat-file", "-e", `HEAD:${parent}Cargo.toml`]));
        memo.set(k, !tracked && (name !== "target" || cargo));
      }
      if (memo.get(k)) { denied.push(p); continue; }
    }
    rest.push(p);
  }
  return { denied, ignored: await ignoredPaths(git, rest) };
}

/** After `git add -A`: unstage deny-listed paths and generated artifacts so a checkpoint never commits them. Returns true when something else is staged. */
export async function unstageToolState(git, { keep = [], ev = () => {}, maxBytes = DEFAULT_MAX_FILE_BYTES } = {}) {
  const staged = zlist(await git(["diff", "--cached", "--name-only", "-z"]));
  const added = zlist(await git(["diff", "--cached", "--diff-filter=A", "--name-only", "-z"]));
  const arts = await strayArtifacts(git, "HEAD", added, keep).catch(() => ({ denied: [], ignored: [] }));
  const big = await oversizeStaged(git, zlist(await git(["diff", "--cached", "--diff-filter=AM", "--name-only", "-z"])), maxBytes); // #6924
  if (big.length) ev({ event: "OVERSIZE_STRIPPED", count: big.length, sample: big.slice(0, 20), capBytes: maxBytes, at: "checkpoint" });
  const stray = [...new Set([...await strayPaths(git, staged), ...arts.denied, ...arts.ignored, ...big])];
  if (stray.length) await git(["reset", "-q", "--", ...stray]);
  const n = arts.denied.length + arts.ignored.length;
  if (n) ev({ event: "ARTIFACTS_STRIPPED", count: n, denied: arts.denied.length, ignored: arts.ignored.length, sample: [...arts.denied, ...arts.ignored].slice(0, 20), at: "checkpoint" });
  return stray.length ? (await git(["diff", "--cached", "--name-only"])).trim() !== "" : staged.length > 0;
}

const REQUIREMENTS_EXPORT = /^requirements([-_.][\w.-]+)?\.txt$/;

/**
 * #4959: `requirements*.txt` files the branch added to a Poetry/uv project (pyproject [tool.poetry], or poetry.lock / uv.lock at
 * the base) that the base does not track and the contract does not list (`keep`): an export generated to run local tests.
 */
export async function strayGenerated(git, ref, added, keep = []) {
  const cands = added.filter((p) => REQUIREMENTS_EXPORT.test(base(p)) && !keep.includes(p));
  if (!cands.length) return [];
  const tracked = zlist(await git(["ls-tree", "-r", "--name-only", "-z", ref]));
  const managed = tracked.some((f) => /(^|\/)(poetry|uv)\.lock$/.test(f))
    || (await Promise.all(tracked.filter((f) => /(^|\/)pyproject\.toml$/.test(f)).map((f) => git(["show", `${ref}:${f}`]).catch(() => "")))).some((t) => /^\[tool\.poetry[\].]/m.test(String(t)));
  return managed ? cands : [];
}

/**
 * Remove from the index (and commit) the deny-listed files this branch added against `base`. Returns the removed paths ([]
 * when the branch is clean). `keep`: contract deliverable paths, never removed as generated files. Never throws: a failure
 * leaves the branch as it was and the push proceeds.
 */
export async function untrackToolState({ git, base: ref, ev = () => {}, keep = [], maxBytes = DEFAULT_MAX_FILE_BYTES }) {
  await dropOversize({ git, base: ref, cap: maxBytes, ev }); // #6924: before anything else moves HEAD
  try {
    const added = zlist(await git(["diff", "--diff-filter=A", "--name-only", "-z", `${ref}...HEAD`]));
    const tool = [...await strayPaths(git, added), ...await strayGenerated(git, ref, added, keep)];
    const arts = await strayArtifacts(git, ref, added.filter((p) => !tool.includes(p)), keep);
    const artifacts = [...new Set([...arts.denied, ...arts.ignored])];
    const stray = [...tool, ...artifacts];
    if (!stray.length) return [];
    await git(["rm", "--cached", "-r", "-q", "--ignore-unmatch", "--", ...stray]);
    await git(["commit", "--no-verify", "-m", "chore: untrack lane tool state (#4590)", "-m", stray.slice(0, 20).join("\n")]);
    if (tool.length) ev({ event: "TOOLSTATE_UNTRACKED", files: tool.slice(0, 20), count: tool.length });
    if (artifacts.length) { // #6273: why the repo's ignore did not keep these out: no .gitignore, a user-level excludesFile, or a force-add
      const excludesFile = String(await git(["config", "--get", "core.excludesFile"]).catch(() => "")).trim() || null;
      ev({ event: "ARTIFACTS_STRIPPED", count: artifacts.length, denied: arts.denied.length, ignored: arts.ignored.length, sample: artifacts.slice(0, 20), excludesFile, hasGitignore: await quiet(git, ["cat-file", "-e", "HEAD:.gitignore"]) });
    }
    return stray;
  } catch (e) {
    ev({ event: "TOOLSTATE_UNTRACK_FAILED", error: String(e?.message ?? e).slice(0, 200) });
    return [];
  }
}

/**
 * #4880: a fresh lane starts with no scratch it did not write. Drops .forge-lean/ from the index (a base that still tracks it)
 * and from disk (`git clean -x`, so no fs delete is needed). Never throws. Returns true when the directory was tracked or present.
 */
export async function clearLaneScratch({ git, fs = {}, cwd }) {
  const dir = `${cwd}/${LEAN_SCRATCH.slice(0, -1)}`;
  let cleared = false;
  try { cleared = String((await git(["ls-files", "--", LEAN_SCRATCH])) ?? "").split("\n").some((f) => isToolState(f.trim())); } catch { /* unreadable index: still clean the disk */ }
  try { if (!cleared && fs.exists) cleared = Boolean(await fs.exists(dir)); } catch { /* best effort */ }
  try { if (cleared) await git(["rm", "-r", "-f", "-q", "--ignore-unmatch", "--", LEAN_SCRATCH]); } catch { /* best effort */ }
  try { if (cleared) await git(["clean", "-f", "-d", "-x", "-q", "--", LEAN_SCRATCH]); } catch { /* best effort */ }
  return cleared;
}

/** The deny-list lines a repo's .gitignore text lacks (append-only; `next`: also next-env.d.ts, for Next.js repos). */
export function gitignoreAdditions(text, { next = false } = {}) {
  const have = new Set(String(text ?? "").split(/\r?\n/).map((l) => l.trim().replace(/^\//, "")));
  return [...GITIGNORE_LINES, ...(next ? [GITIGNORE_NEXT_LINE] : [])].filter((l) => !have.has(l));
}
