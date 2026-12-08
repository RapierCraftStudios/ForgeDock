#!/usr/bin/env node
/**
 * init-detect.mjs — Pure deterministic config detection for ForgeDock.
 *
 * Exports:
 *   detectConfig(cwd)   → Promise<ConfigDraft>  (main deterministic detector)
 *   resolveGitRoot(cwd) → { root, resolved, why }  (git-root resolution,
 *                          reused outside this module by session-start.mjs's
 *                          nudge-tracking path — see forge#1927)
 *
 * Returns a ConfigDraft: a structured object mirroring forge.yaml's required
 * sections (project, paths, branches) where every leaf is:
 *   { value, confidence, source, why }
 *
 * Confidence levels:
 *   "high"   — verified from a concrete, unambiguous source
 *   "medium" — inferred from available signals; likely correct
 *   "low"    — guessed default; no supporting evidence found
 *
 * Contract guarantees:
 *   - Pure: no prompts, no writes; reads only git metadata and the filesystem
 *   - Safe: every try/catch degrades to "low" confidence defaults, never throws
 *   - Isolated: imports only Node builtins (child_process, path)
 *   - Testable: inject `cwd` to point at a fixture repo and assert the draft
 */

import { execFileSync } from "child_process";
import { join, resolve } from "path";
import { readdirSync, existsSync, readFileSync } from "fs";
import { detectOutcomeLoop, outcomeLoopProposalYaml } from "./init-outcome.mjs";

// ---------------------------------------------------------------------------
// Field factory helpers
// ---------------------------------------------------------------------------

/**
 * Create a high-confidence field.
 * @param {string} value
 * @param {string} source
 * @param {string} why
 * @returns {{ value: string, confidence: 'high', source: string, why: string }}
 */
function high(value, source, why) {
  return { value, confidence: "high", source, why };
}

/**
 * Create a medium-confidence field.
 * @param {string} value
 * @param {string} source
 * @param {string} why
 * @returns {{ value: string, confidence: 'medium', source: string, why: string }}
 */
function medium(value, source, why) {
  return { value, confidence: "medium", source, why };
}

/**
 * Create a low-confidence field (default / guessed).
 * @param {string} value
 * @param {string} source
 * @param {string} why
 * @returns {{ value: string, confidence: 'low', source: string, why: string }}
 */
function low(value, source, why) {
  return { value, confidence: "low", source, why };
}

// ---------------------------------------------------------------------------
// Detection helpers — each returns a field object; never throws
// ---------------------------------------------------------------------------

/**
 * Detect GitHub owner and repo from the git remote named "origin".
 *
 * Supports both SSH (git@github.com:owner/repo.git) and HTTPS
 * (https://github.com/owner/repo.git) remote URL formats.
 *
 * Uses execFileSync (no shell) so remote URL content cannot be used for
 * command injection.
 *
 * @param {string} cwd - Absolute path to the repo root to inspect.
 * @returns {{ owner: import('./init-detect.mjs').ConfigField, repo: import('./init-detect.mjs').ConfigField, remoteDetected: boolean }}
 */
function detectRemote(cwd) {
  try {
    const remoteUrl = execFileSync(
      "git",
      ["remote", "get-url", "origin"],
      {
        cwd,
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
        timeout: 5000,
      },
    ).trim();

    // SSH: git@github.com:owner/repo.git
    const sshMatch = remoteUrl.match(/^git@[^:]+:([^/]+)\/(.+?)(?:\.git)?$/);
    // HTTPS: https://github.com/owner/repo.git
    const httpsMatch = remoteUrl.match(
      /^https?:\/\/[^/]+\/([^/]+)\/(.+?)(?:\.git)?$/,
    );

    if (sshMatch) {
      const [, owner, repo] = sshMatch;
      const sourceLabel = "git remote origin (SSH)";
      const why = `Parsed from SSH remote URL: ${remoteUrl}`;
      return {
        owner: high(owner, sourceLabel, why),
        repo: high(repo, sourceLabel, why),
        remoteDetected: true,
      };
    }

    if (httpsMatch) {
      const [, owner, repo] = httpsMatch;
      const sourceLabel = "git remote origin (HTTPS)";
      const why = `Parsed from HTTPS remote URL: ${remoteUrl}`;
      return {
        owner: high(owner, sourceLabel, why),
        repo: high(repo, sourceLabel, why),
        remoteDetected: true,
      };
    }

    // URL not in a recognised format — treat as no remote
  } catch {
    // git not available, not a repo, or no remote named "origin"
  }

  return {
    owner: low("your-github-org", "default placeholder", "No git remote named 'origin' found"),
    repo: low("your-repo-name", "default placeholder", "No git remote named 'origin' found"),
    remoteDetected: false,
  };
}

/**
 * Detect the default branch for the repository.
 *
 * Strategy (first success wins):
 *   1. git symbolic-ref refs/remotes/origin/HEAD  → the authoritative remote default
 *   2. git rev-parse --abbrev-ref HEAD             → the current local branch
 *   3. Fall back to "main" at low confidence
 *
 * @param {string} cwd
 * @returns {{ value: string, confidence: 'high'|'medium'|'low', source: string, why: string }}
 */
function detectDefaultBranch(cwd) {
  // Strategy 1: symbolic ref (authoritative)
  try {
    const headRef = execFileSync(
      "git",
      ["symbolic-ref", "refs/remotes/origin/HEAD"],
      {
        cwd,
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
        timeout: 5000,
      },
    ).trim();
    const branch = headRef.replace(/^refs\/remotes\/origin\//, "");
    if (branch) {
      return high(
        branch,
        "git symbolic-ref refs/remotes/origin/HEAD",
        `Remote HEAD points to ${branch}`,
      );
    }
  } catch {
    // symbolic-ref not set — try next strategy
  }

  // Strategy 2: unborn branch (forge#4173) — a freshly `git init`-ed repo
  // with no commits has no resolvable HEAD commit, so `rev-parse` below
  // fails, but `symbolic-ref --short HEAD` still names the branch the first
  // commit will land on. Prefer it over guessing "main".
  const unborn = detectUnbornBranch(cwd);
  if (unborn) {
    return medium(
      unborn,
      "git symbolic-ref --short HEAD",
      `Repository has no commits yet; HEAD points at unborn branch ${unborn}`,
    );
  }

  // Strategy 3: current local branch
  try {
    const cur = execFileSync(
      "git",
      ["rev-parse", "--abbrev-ref", "HEAD"],
      {
        cwd,
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
        timeout: 5000,
      },
    ).trim();
    if (cur && cur !== "HEAD") {
      return medium(
        cur,
        "git rev-parse --abbrev-ref HEAD",
        `Current local branch is ${cur}; used as default branch estimate`,
      );
    }
  } catch {
    // git unavailable or not a git repo
  }

  // Strategy 4: fall back
  return low("main", "default placeholder", "Could not determine branch from git; defaulting to 'main'");
}

/**
 * Run a read-only git command, returning trimmed stdout or null on failure.
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string|null}
 */
function gitRead(cwd, args) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 5000,
    }).trim();
  } catch {
    return null;
  }
}

/**
 * Return the unborn branch name when `cwd` is a git repo with no commits,
 * else "" (forge#4173). Never throws.
 * @param {string} cwd
 * @returns {string}
 */
function detectUnbornBranch(cwd) {
  if (gitRead(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"])) return "";
  return gitRead(cwd, ["symbolic-ref", "--short", "HEAD"]) || "";
}

/**
 * Detect repository state signals for the repo-setup step (forge#4173):
 * whether `cwd` is inside a git work tree and whether HEAD has any commit.
 * @param {string} cwd
 * @returns {{ isGitRepo: boolean, hasCommits: boolean, unbornBranch: string }}
 */
function detectRepoState(cwd) {
  const isGitRepo = gitRead(cwd, ["rev-parse", "--is-inside-work-tree"]) === "true";
  if (!isGitRepo) return { isGitRepo: false, hasCommits: false, unbornBranch: "" };
  const hasCommits = Boolean(gitRead(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]));
  return { isGitRepo, hasCommits, unbornBranch: hasCommits ? "" : detectUnbornBranch(cwd) };
}

/**
 * Detect the staging branch.
 *
 * Strategy: check whether a remote branch named "staging" exists in the
 * remote listing. Falls back to the default branch at medium confidence
 * when staging is absent (many projects use main as their staging target).
 *
 * @param {string} cwd
 * @param {string} defaultBranch - The already-detected default branch value.
 * @returns {{ value: string, confidence: 'high'|'medium'|'low', source: string, why: string }}
 */
function detectStagingBranch(cwd, defaultBranch) {
  try {
    const remoteBranches = execFileSync(
      "git",
      ["branch", "-r"],
      {
        cwd,
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
        timeout: 5000,
      },
    );
    const branchLines = remoteBranches.split("\n").map((l) => l.trim());
    if (branchLines.some((l) => l === "origin/staging")) {
      return high(
        "staging",
        "git branch -r",
        "Found 'origin/staging' in the remote branch listing",
      );
    }
  } catch {
    // git not available or no remotes
  }

  // No 'origin/staging' found. Deriving a merge target from a failed lookup
  // is not a "likely correct" inference — it's a guess, and `staging` is the
  // single most destructive field to get wrong (it's the fast-lane PR merge
  // target). Flag it "low" so it gets a # TODO comment and the [low] badge
  // instead of silently blending in as if it were verified. <!-- Added: forge#1850 -->
  return low(
    defaultBranch,
    "default placeholder",
    `No 'origin/staging' remote branch found; guessed the default branch '${defaultBranch}' — verify this is actually your staging branch`,
  );
}

/**
 * Resolve the effective git repository root for detection purposes.
 *
 * `execFileSync("git", ...)` already searches UPWARD through parent
 * directories to find a repo root, so a `cwd` nested inside a repo is
 * already handled correctly with no extra code here. The gap this closes is
 * the other direction: `cwd` is a *parent* of the actual repo (a common
 * monorepo-adjacent layout, e.g. `ScraperAPI/` containing the real repo at
 * `ScraperAPI/alterlab/`) — git has no way to discover a repo by looking
 * downward, so every detector below would otherwise degrade straight to
 * placeholders.
 *
 * Never throws; falls back to the original `cwd` unchanged when neither
 * case applies (no repo found at all, or the subdirectory scan is
 * ambiguous — zero or multiple candidates).
 *
 * Exported for reuse outside `detectConfig()` — `bin/hooks/session-start.mjs`
 * uses it to resolve the nudge-tracking key so that a directory which is a
 * parent of the real git repo doesn't collide with sibling projects sharing
 * the same parent. <!-- Added: forge#1927 -->
 *
 * @param {string} cwd
 * @returns {{ root: string, resolved: boolean, why: string }}
 */
export function resolveGitRoot(cwd) {
  // cwd is already inside a repo (possibly nested) — `--show-toplevel` finds
  // the true root regardless of depth. Compare with path.resolve() so a pure
  // separator-style difference (git always emits forward slashes, even on
  // Windows) doesn't get mistaken for an actual resolution.
  try {
    const toplevel = execFileSync(
      "git",
      ["rev-parse", "--show-toplevel"],
      { cwd, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"], timeout: 5000 },
    ).trim();
    if (toplevel) {
      const resolved = resolve(toplevel) !== resolve(cwd);
      return {
        root: resolved ? resolve(toplevel) : cwd,
        resolved,
        why: `'${cwd}' is nested inside a git repository rooted at '${toplevel}'`,
      };
    }
  } catch {
    // Not inside any git repository — try the subdirectory scan below.
  }

  // cwd itself isn't a repo — check whether it holds exactly one immediate
  // subdirectory that is. Ambiguous (0 or 2+) candidates fall through
  // unchanged, preserving the existing placeholder behavior.
  try {
    const entries = readdirSync(cwd, { withFileTypes: true });
    const gitDirs = entries.filter(
      (e) => e.isDirectory() && existsSync(join(cwd, e.name, ".git")),
    );
    if (gitDirs.length === 1) {
      const sub = join(cwd, gitDirs[0].name);
      return {
        root: sub,
        resolved: true,
        why: `'${cwd}' is not a git repository, but its only subdirectory '${gitDirs[0].name}' is — resolved detection to that subdirectory`,
      };
    }
  } catch {
    // cwd unreadable — fall through to the unresolved case.
  }

  return { root: cwd, resolved: false, why: "" };
}

/**
 * Derive a human-readable project name from the repository slug.
 *
 * Splits on hyphens and underscores, title-cases each word.
 * E.g. "my-cool-repo" → "My Cool Repo"
 *
 * @param {string} repoSlug
 * @returns {{ value: string, confidence: 'medium', source: string, why: string }}
 */
function deriveProjectName(repoSlug) {
  const name = repoSlug
    .split(/[-_]/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
  return medium(
    name || repoSlug,
    "derived from repo slug",
    `Title-cased version of repo name '${repoSlug}' (split on hyphens/underscores)`,
  );
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * @typedef {{ value: string, confidence: 'high'|'medium'|'low', source: string, why: string }} ConfigField
 *
 * @typedef {{
 *   project: {
 *     owner: ConfigField,
 *     repo:  ConfigField,
 *     name:  ConfigField,
 *   },
 *   paths: {
 *     root:         ConfigField,
 *     worktreeBase: ConfigField,
 *   },
 *   branches: {
 *     default: ConfigField,
 *     staging: ConfigField,
 *   },
 *   meta: {
 *     remoteDetected: boolean,
 *     isGitRepo:      boolean,  // cwd resolved to a git work tree (forge#4173)
 *     hasCommits:     boolean,  // HEAD resolves to a commit
 *     unbornBranch:   string,   // branch name when the repo has no commits, else ""
 *     stagingMissing: boolean,  // no origin/staging — the setup step may create it
 *   },
 * }} ConfigDraft
 */

/**
 * Run all deterministic detection steps for a repository rooted at `cwd`.
 *
 * Returns a ConfigDraft — never throws. Every field in the draft carries a
 * confidence level so downstream consumers (init-enrich, review-render) can
 * decide how to treat each value.
 *
 * @param {string} [cwd] - Absolute path to the repo root. Defaults to process.cwd().
 * @returns {Promise<ConfigDraft>}
 */
export async function detectConfig(cwd = process.cwd()) {
  // Resolve the effective repo root FIRST — every detector below runs
  // against this, not the raw cwd argument. See resolveGitRoot() docblock.
  const { root: gitRoot, resolved: rootResolved, why: rootWhy } = resolveGitRoot(cwd);

  // Project identity
  const { owner, repo, remoteDetected } = detectRemote(gitRoot);

  // Project name derived from the repo slug
  const name = deriveProjectName(repo.value);

  // Paths — high confidence in the common case (root === cwd, nothing to
  // resolve). When detection had to redirect to a git subdirectory or a
  // parent toplevel, flag it medium confidence with an explanatory `why` so
  // the review screen surfaces the redirection instead of silently adopting it.
  const root = rootResolved
    ? medium(gitRoot, "resolved git repository root", rootWhy)
    : high(cwd, "process.cwd()", "Absolute path passed to detectConfig — the project root");
  const worktreeBase = high(
    join(gitRoot, ".claude", "worktrees"),
    "derived from root",
    `Convention: {root}/.claude/worktrees (root = ${gitRoot})`,
  );

  // Branch detection
  const defaultBranchField = detectDefaultBranch(gitRoot);
  const stagingBranchField = detectStagingBranch(gitRoot, defaultBranchField.value);
  const repoState = detectRepoState(gitRoot);

  return {
    project: { owner, repo, name },
    paths: { root, worktreeBase },
    branches: {
      default: defaultBranchField,
      staging: stagingBranchField,
    },
    meta: {
      remoteDetected,
      ...repoState,
      stagingMissing: stagingBranchField.source !== "git branch -r",
      sandboxes: detectSandboxes(gitRoot),
      ciTiers: detectCiTiers(gitRoot),
      outcomeLoop: detectOutcomeLoop(gitRoot), // #6645: commented rollouts/prod_watch/outcome_evidence/post_deploy proposal
    },
  };
}

// ---------------------------------------------------------------------------
// verify.sandboxes proposal (#5450)
// ---------------------------------------------------------------------------

const COMPOSE_FILES = ["docker-compose.test.yml", "docker-compose.test.yaml", "compose.test.yml", "docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"];
const MIGRATION_DIRS = ["migrations", "db/migrate", "db/migrations", "alembic", "prisma/migrations", "drizzle", "supabase/migrations"];
const TEST_MARKERS = ["pytest.ini", "conftest.py", "tox.ini", "jest.config.js", "jest.config.ts", "vitest.config.ts", "vitest.config.js"];

/** Services (name -> image|null) from a compose file's text; indentation-based, no YAML dependency. */
function composeServices(text) {
  const out = {};
  let inServices = false, cur = null;
  for (const line of String(text).split("\n")) {
    if (/^\S/.test(line)) { inServices = /^services\s*:/.test(line); cur = null; continue; }
    if (!inServices) continue;
    const svc = /^ {1,4}([A-Za-z0-9_.-]+)\s*:\s*$/.exec(line);
    if (svc) { cur = svc[1]; out[cur] = null; continue; }
    const img = /^\s+image\s*:\s*["']?([^\s"']+)/.exec(line);
    if (img && cur) out[cur] = img[1];
  }
  return out;
}

/**
 * Propose `verify.sandboxes` from compose files, migration directories and test markers. Pure over `fs` ({existsSync, readFileSync});
 * returns `{name: "{ image: ... }"}` one-line entries (the forge.yaml form), `{}` when nothing is detected. Postgres/redis
 * services become image entries; other compose services become compose entries that need them; migrations without a compose
 * postgres propose one with a migrate `init` placeholder. A proposal only: init writes it commented.
 */
export function detectSandboxes(cwd, fs = { existsSync, readFileSync }) {
  const out = {};
  const compose = COMPOSE_FILES.find((f) => fs.existsSync(join(cwd, f)));
  const hasMigrations = MIGRATION_DIRS.some((d) => fs.existsSync(join(cwd, d)));
  const hasTests = TEST_MARKERS.some((f) => fs.existsSync(join(cwd, f)));
  if (compose) {
    let svcs = {};
    try { svcs = composeServices(fs.readFileSync(join(cwd, compose), "utf8")); } catch { /* unreadable: no proposal from it */ }
    const infra = [];
    for (const [name, image] of Object.entries(svcs)) {
      const base = String(image ?? "").split(":")[0].split("/").pop();
      if (base === "postgres" || base === "redis") { out[base] = `{ image: ${image} }`; infra.push(base); }
    }
    for (const [name, image] of Object.entries(svcs)) {
      const base = String(image ?? "").split(":")[0].split("/").pop();
      if (base === "postgres" || base === "redis" || !/^[a-z][a-z0-9_-]*$/.test(name)) continue;
      out[name] = `{ compose: ${compose}, service: ${name}${infra.length ? `, needs: [${infra.join(", ")}]` : ""} }`;
    }
  }
  if (hasMigrations && !out.postgres && (hasTests || compose)) out.postgres = '{ image: postgres:16, init: "<your migrate command> $SANDBOX_URL" }';
  else if (hasMigrations && out.postgres && !out.postgres.includes("init:")) out.postgres = out.postgres.replace(/ }$/, ', init: "<your migrate command> $SANDBOX_URL" }');
  if (detectDocker(cwd, fs, compose)) Object.defineProperty(out, "poolDocker", { value: true, enumerable: false }); // #6196: carried to the proposal without becoming a sandbox entry
  return out;
}

// #6196: docker/testcontainers/postgres-image references in test files or compose files => propose the pool repo entry `docker: true`
const DOCKER_REF_RE = /testcontainers|\bdocker(?:-compose)?\s+(?:run|compose|exec)\b|\bpostgres:\d|pgvector\/pgvector|image present locally/i;
const DOCKER_SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "vendor", ".venv", "venv", "__pycache__", "target"]);
const DOCKER_TEST_DIR_RE = /^(?:tests?|__tests__|specs?|e2e|integration|scripts)$/i;
const DOCKER_TEST_FILE_RE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?|(?:^|\/)test_[^/]*\.py|(?:^|\/)conftest\.py|_test\.(?:py|go|rb)|Tests?\.java|\.sh)$/;
/** True when a compose file or a (bounded scan of the repo's) test file references docker, testcontainers or a postgres image. Pure over `fs`; readdirSync is optional. */
export function detectDocker(cwd, fs = { existsSync, readFileSync, readdirSync }, compose = COMPOSE_FILES.find((f) => fs.existsSync(join(cwd, f)))) {
  const read = (f) => { try { return String(fs.readFileSync(f, "utf8")); } catch { return ""; } };
  if (compose && DOCKER_REF_RE.test(read(join(cwd, compose)))) return true;
  if (typeof fs.readdirSync !== "function") return false;
  let budget = 500; // files read
  const walk = (dir, depth, inTests) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    for (const e of ents) {
      if (budget <= 0) return false;
      const full = join(dir, e.name);
      if (e.isDirectory()) { if (depth < 6 && !DOCKER_SKIP_DIRS.has(e.name) && walk(full, depth + 1, inTests || DOCKER_TEST_DIR_RE.test(e.name))) return true; }
      else if ((DOCKER_TEST_FILE_RE.test(e.name) || (inTests && /\.(?:[cm]?[jt]sx?|py|go|rb|sh)$/.test(e.name))) && budget-- > 0 && DOCKER_REF_RE.test(read(full))) return true;
    }
    return false;
  };
  return walk(cwd, 0, false);
}

/** The commented forge.yaml block for a detected proposal; "" when there is none. */
export function sandboxesProposalYaml(sandboxes) {
  const names = Object.keys(sandboxes ?? {});
  const dockerPool = sandboxes?.poolDocker === true
    ? `
# POOL DOCKER (proposed by init): tests reference docker/testcontainers/postgres images. A remote pool lane has no Docker
# daemon unless the pool repo entry enables the dind sidecar (operator-owned pool config, per repo):
#   docker: true
`
    : "";
  if (!names.length) return dockerPool;
  return dockerPool + `
# =============================================================================
# TEST SANDBOXES (proposed by init, uncomment to enable; see docs/CONFIG.md verify.sandboxes)
# =============================================================================
# A lane creates these only when a contract validate entry names them in env.
#
# verify:
#   sandboxes:
${names.map((n) => `#     ${n}: ${sandboxes[n]}`).join("\n")}
`;
}

// ---------------------------------------------------------------------------
// ci.tiers proposal (#6373)
// ---------------------------------------------------------------------------

/** The `on:` block of a workflow file's text (inline or block form); "" when absent. Indentation-based, no YAML dependency. */
function workflowOn(text) {
  const lines = String(text).split("\n");
  const i = lines.findIndex((l) => /^["']?on["']?\s*:/.test(l));
  if (i < 0) return "";
  const out = [lines[i].replace(/^["']?on["']?\s*:/, "")];
  for (const l of lines.slice(i + 1)) { if (/^\S/.test(l) && !/^\s*#/.test(l)) break; out.push(l); }
  return out.join("\n");
}

/**
 * Propose `ci.tiers` from `.github/workflows/*.yml|yaml` triggers. Pure over `fs` ({existsSync, readFileSync, readdirSync}).
 * Returns `{pre_merge?, post_merge?, release?, nightly?}`, each a sorted list of workflow file names; `{}` when none.
 * pull_request -> pre_merge, push (branches) -> post_merge, release trigger or tag push -> release, schedule -> nightly.
 * A proposal only: init writes it commented.
 */
export function detectCiTiers(cwd, fs = { existsSync, readFileSync, readdirSync }) {
  const dir = join(cwd, ".github", "workflows");
  const out = {};
  let names = [];
  try { names = fs.existsSync(dir) ? fs.readdirSync(dir).map((e) => (typeof e === "string" ? e : e.name)) : []; } catch { return out; }
  const add = (tier, f) => { (out[tier] ??= []).push(f); };
  for (const f of names.filter((n) => /\.ya?ml$/.test(n)).sort()) {
    let on = "";
    try { on = workflowOn(fs.readFileSync(join(dir, f), "utf8")); } catch { continue; }
    if (/\bpull_request(_target)?\b/.test(on)) add("pre_merge", f);
    const tagsOnly = /\btags\s*:/.test(on) && !/\bbranches\s*:/.test(on); // a push filtered to tags is a release, not a merge
    if (/\bpush\b/.test(on) && !tagsOnly) add("post_merge", f);
    if (/\brelease\b\s*:|\btags\s*:/.test(on) || /\[[^\]]*\brelease\b[^\]]*\]/.test(on)) add("release", f);
    if (/\bschedule\b/.test(on)) add("nightly", f);
  }
  return out;
}

/** The commented forge.yaml `ci.tiers` block for a detected proposal; "" when there is none. */
export function ciTiersProposalYaml(tiers) {
  const names = ["pre_merge", "post_merge", "release", "nightly"].filter((t) => tiers?.[t]?.length);
  if (!names.length) return "";
  return `
# =============================================================================
# CI TIERS (proposed by init, uncomment to enable; see docs/CONFIG.md ci.tiers)
# =============================================================================
# Workflow files per tier: pre_merge (pull requests), post_merge (pushes), release, nightly (schedules).
#
# ci:
#   tiers:
${names.map((t) => `#     ${t}: [${tiers[t].join(", ")}]`).join("\n")}
`;
}

// ---------------------------------------------------------------------------
// Minimal forge.yaml template builder
// ---------------------------------------------------------------------------

/**
 * Escape a value for embedding inside a YAML double-quoted scalar.
 *
 * Backslash MUST be escaped first to avoid double-escaping an already-escaped
 * quote. This mirrors the escaping applied by the full-config generator in
 * forgedock.mjs and prevents Windows paths (which contain `\`) from corrupting
 * the emitted YAML. (Ref: forge#810 — init() did not escape backslashes.)
 *
 * @param {string} value
 * @returns {string}
 */
function escapeYamlScalar(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Build a minimal forge.yaml document containing ONLY the three required
 * sections — project, paths, branches — with no commented optional blocks.
 *
 * This is the `npx forgedock init --minimal` output. It is intentionally
 * complete enough to pass `npx forgedock doctor` (which requires project,
 * paths, AND branches) and to drive `/work-on` (which needs
 * paths.worktree_base for git worktrees) — while staying ~20 lines instead of
 * the ~200-line full template. Optional sections (repos, project_board,
 * review, verification, …) fall back to sensible defaults and can be added
 * later from forge.yaml.example / docs/CONFIG.md.
 *
 * Pure: returns a string, performs no I/O.
 *
 * @param {object} opts
 * @param {string} opts.projectName - Human-readable project name.
 * @param {string} opts.owner - GitHub org/user that owns the repo.
 * @param {string} opts.repo - Repository name (no owner prefix).
 * @param {string} [opts.description] - One-line project description (omitted if empty).
 * @param {string} opts.root - Absolute path to the project root.
 * @param {string} opts.worktreeBase - Directory where git worktrees are created.
 * @param {string} opts.defaultBranch - Default branch (e.g. main).
 * @param {string} opts.stagingBranch - Staging branch for fast-lane PRs.
 * @returns {string} The minimal forge.yaml content.
 */
export function buildMinimalForgeYaml({
  projectName,
  owner,
  repo,
  description = "",
  root,
  worktreeBase,
  defaultBranch,
  stagingBranch,
  sandboxes = {},
  ciTiers = {},
  outcomeLoop = null,
}) {
  const e = escapeYamlScalar;
  const descLine = description
    ? `\n  description: "${e(description)}"`
    : "";

  return `# forge.yaml — ForgeDock Configuration (minimal)
#
# Generated by: npx forgedock init --minimal
#
# Only project, paths, and branches are required — everything else is optional
# and falls back to sensible defaults. Start here and add sections as you need
# them. See forge.yaml.example and docs/CONFIG.md for the full reference.

# =============================================================================
# PROJECT (REQUIRED)
# =============================================================================

project:
  name: "${e(projectName)}"
  owner: "${e(owner)}"
  repo: "${e(repo)}"${descLine}

# =============================================================================
# PATHS (REQUIRED)
# =============================================================================

paths:
  root: "${e(root)}"
  worktree_base: "${e(worktreeBase)}"

# =============================================================================
# BRANCHES (REQUIRED)
# =============================================================================

branches:
  default: "${e(defaultBranch)}"
  staging: "${e(stagingBranch)}"
  feature_pattern: "milestone/{slug}"
${sandboxesProposalYaml(sandboxes)}${ciTiersProposalYaml(ciTiers)}${outcomeLoopProposalYaml(outcomeLoop)}`;
}
